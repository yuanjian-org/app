import { procedure, router } from "../trpc";
import { z } from "zod";
import db from "../database/db";
import { Op, Transaction } from "sequelize";
import { ip, authUser } from "../auth";
import { chinaPhonePrefix } from "../../shared/strings/chinaPhonePrefix";
import { isValidEmail } from "../../shared/strings/isValidEmail";
import { isValidPassword } from "../../shared/strings/isValidPassword";
import { isValidPhone } from "../../shared/strings/isValidPhone";
import { toChineseNumber } from "../../shared/strings/toChineseNumber";
import { hash } from "bcryptjs";
import { generalBadRequestError } from "../errors";
import sequelize from "../database/sequelize";
import {
  authOptions,
  invalidateUserCache,
} from "../../pages/api/auth/[...nextauth]";
import { getServerSession } from "next-auth/next";
import {
  tokenMaxAgeInMins,
  tokenMinSendIntervalInSeconds,
  generateToken,
} from "../../shared/token";
import { idTokenInternationalSmsTemplateId, sms } from "../sms";
import moment from "moment";
import invariant from "../../shared/invariant";
import { IdType, zIdType } from "../../shared/IdType";
import getBaseUrl from "../../shared/getBaseUrl";
import { email } from "../../api/email";
import { checkAndDeleteIdToken } from "../../api/checkAndDeleteIdToken";
import _ from "lodash";
import { isPasswordProhibited } from "shared/Role";
import { normalizeIp } from "../ip";
import {
  acquireVerificationCodeSendLocks,
  getVerificationCodeLimitUsage,
  reserveVerificationCodeSend,
  setVerificationCodeLimitLift,
} from "../verificationCodeLimits";
import {
  zVerificationLimitKey,
  zVerificationLimitUsage,
} from "../../shared/VerificationCodeLimit";
import {
  createSliderCaptchaChallenge,
  requireSliderCaptchaPassToken,
  verifySliderCaptchaAttempt,
} from "../sliderCaptcha";
import {
  zSliderCaptchaAttempt,
  zSliderCaptchaChallengeOutput,
  zSliderCaptchaVerifyOutput,
} from "../../shared/SliderCaptcha";

export async function sendImpl(
  idType: IdType,
  id: string,
  ip: string | undefined,
  transaction: Transaction,
) {
  // Security input validation: prevent invalid/malformed email or phone from
  // polluting the database or sending unnecessary external SMS/email requests.
  if (idType === "phone") {
    if (!isValidPhone(id)) {
      throw generalBadRequestError("请输入有效的手机号码。");
    }
    if (
      !id.startsWith(chinaPhonePrefix) &&
      !id.startsWith("+1") &&
      !id.startsWith("+39") &&
      !id.startsWith("+7")
    ) {
      throw generalBadRequestError(
        "目前尚不支持您所在地区的手机号。如需使用，请联系客服。",
      );
    }
  } else if (idType === "email") {
    if (!isValidEmail(id)) {
      throw generalBadRequestError("请输入有效的邮箱地址。");
    }
  }

  const normalizedIp = normalizeIp(ip);
  await acquireVerificationCodeSendLocks({
    idType,
    id,
    ip: normalizedIp,
    transaction,
  });

  const idField = idType === "phone" ? "phone" : "email";
  const cooldownConditions: Record<string, string>[] = [{ [idField]: id }];
  if (normalizedIp) {
    cooldownConditions.push({ ip: normalizedIp });
  }
  /**
   * Rate limit by either client IP bucket or the target phone/email.
   * Note that once the user successfully consumes a token, this short cooldown
   * is reset, while hourly and daily quotas remain enforced below.
   */
  const last = await db.IdToken.findOne({
    where: {
      [Op.or]: cooldownConditions,
    },
    attributes: ["updatedAt"],
    order: [["updatedAt", "DESC"]],
    transaction,
  });
  if (
    last &&
    moment().diff(last.updatedAt, "seconds") < tokenMinSendIntervalInSeconds
  ) {
    throw generalBadRequestError("验证码发送过于频繁，请稍后再试。");
  }

  await reserveVerificationCodeSend({
    idType,
    id,
    ip: normalizedIp,
    transaction,
  });

  const token = await generateToken();
  const existingToken = await db.IdToken.findOne({
    where: { [idField]: id },
    transaction,
  });
  if (existingToken) {
    await existingToken.destroy({ transaction });
  }
  await db.IdToken.create(
    { ip: normalizedIp ?? "", [idField]: id, token, failedAttempts: 0 },
    { transaction },
  );

  if (idType === "phone") {
    await sms("yaD264", idTokenInternationalSmsTemplateId, [
      {
        to: id,
        vars: {
          token: token.toString(),
          tokenMaxAgeInMins: toChineseNumber(tokenMaxAgeInMins),
        },
      },
    ]);
  } else {
    await email(
      [id],
      "E_114709011649",
      {
        token,
        tokenMaxAgeInMins: toChineseNumber(tokenMaxAgeInMins),
      },
      getBaseUrl(),
    );
  }
}

/**
 * Send verfication token to the specified phone or email.
 */
const send = procedure
  .use(ip())
  .input(
    z.object({
      idType: zIdType,
      id: z.string(),
      captchaToken: z.string().nullable().optional(),
    }),
  )
  .mutation(async ({ input: { idType, id, captchaToken }, ctx }) => {
    const session = await getServerSession(
      ctx.req,
      ctx.res,
      authOptions(ctx.req),
    );
    if (!session) {
      await requireSliderCaptchaPassToken(captchaToken);
    }
    await sequelize.transaction(async (transaction) => {
      await sendImpl(idType, id, ctx.ip, transaction);
    });
  });

import User from "../../shared/User";
import { notifyRolesIgnoreError } from "api/notify";

export async function setPhoneImpl(
  phone: string,
  token: string,
  me: User,
  transaction: Transaction,
) {
  await checkAndDeleteIdToken("phone", phone, token);

  const existing = await db.User.findOne({
    attributes: ["id", "roles"],
    where: { phone, id: { [Op.ne]: me.id } },
    transaction,
  });

  if (!existing) {
    await updateMyPhoneAndPreference(me.id, me.phone, phone, transaction);
    invalidateUserCache(me.id);
  } else {
    if (me.phone) {
      // If the current user already has a phone number, account merge would
      // cause data loss or inconsistency if we don't carefully merge all
      // the data associated with the two accounts. So we disallow it.
      // Note that the user's new phone number may be the same as their
      // existing number. We throw the same error in this case.
      throw generalBadRequestError("手机号已经被使用。");
    } else {
      // Merge accounts.
      //
      // Overwrite email and wechat of `existing`. These fields are used by
      // next-auth for user authentication.
      //
      // Ignore other data associated with the current user. This is because
      // the user is expected to set the phone number during initial setup.
      // At this stage, no useful data has been provided.
      //
      // A: Why the `mergeTo` field? Why not delete the current user right
      //    away?
      // Q: The current user's id is encoded in the JWT token. The backend
      //    cannot initiate an immediate update to the JWT token. Deleting
      //    the current user would cause the system unable to find the user
      //    in the session and in turn the user to be immediately logged
      //    out. See the `session` callback in [...nextauth].ts. Instead of
      //    disrupting the user experience during the initial setup, we
      //    periodically garbage collect merged users, forcing them to
      //    re-login at a much later time.

      // Get user password. A user may have a password prior to setting up
      // an account. Also get fresh email and wechatUnionId becaue why not.
      const me2 = await db.User.findByPk(me.id, {
        attributes: ["id", "email", "wechatUnionId", "password"],
        transaction,
      });
      invariant(me2, "User not found");
      const email = me2.email;
      const wechatUnionId = me2.wechatUnionId;
      const password = me2.password;

      await me2.update(
        {
          email: null,
          wechatUnionId: null,
          password: null,
          resetToken: null,
          resetTokenExpiresAt: null,
          mergedTo: existing.id,
        },
        { transaction },
      );
      await existing.update(
        {
          ...(email && { email }),
          ...(wechatUnionId && { wechatUnionId }),
          // Privileged users must not retain or receive a password hash
          // outside local development.
          ...(isPasswordProhibited(existing.roles)
            ? { password: null }
            : password && { password }),
        },
        { transaction },
      );
      invalidateUserCache(me.id);
      invalidateUserCache(existing.id);
    }
  }
}

/**
 * The frontend should call `update` in `useSession()` to update the session as
 * soon as this route returns, because this route may merge the current user
 * with another user.
 */
const setPhone = procedure
  .use(authUser())
  .input(
    z.object({
      phone: z.string(),
      token: z.string(),
    }),
  )
  .mutation(async ({ input: { phone, token }, ctx: { me } }) => {
    await sequelize.transaction(async (transaction) => {
      await setPhoneImpl(phone, token, me, transaction);
    });
  });

export async function updateMyPhoneAndPreference(
  myId: string,
  oldPhone: string | null,
  phone: string,
  transaction: Transaction,
) {
  // Disable SMS notifications by default for non-Chinese phone numbers becuase
  // people outside mainland China are more likely to use email as their primary
  // communication channel.
  //
  // If the user already has a phone number, do not disable SMS notifications
  // to maintain the existing behavior.
  if (phone.startsWith(chinaPhonePrefix) || oldPhone) {
    await db.User.update({ phone }, { where: { id: myId }, transaction });
  } else {
    const me = await db.User.findByPk(myId, {
      attributes: ["id", "preference"],
      transaction,
    });
    invariant(me, `User not found: ${myId}`);
    const smsDisabled = _.union(me.preference?.smsDisabled ?? [], ["基础"]);

    await me.update(
      { phone, preference: { ...me.preference, smsDisabled } },
      { transaction },
    );
  }
}

const resetPassword = procedure
  .input(
    z.object({
      idType: zIdType,
      id: z.string(),
      token: z.string(),
      password: z.string(),
    }),
  )
  .mutation(async ({ input: { idType, id, token, password } }) => {
    if (!isValidPassword(password)) {
      throw generalBadRequestError("密码不合要求。");
    }
    // Keep this slow function outside the transaction.
    const hashed = await hash(password, 10);

    await sequelize.transaction(async (transaction) => {
      await resetPasswordImpl(idType, id, token, hashed, transaction);
    });
  });

export async function resetPasswordImpl(
  idType: IdType,
  id: string,
  token: string,
  hashedPassword: string,
  transaction: Transaction,
) {
  if (idType === "phone") {
    if (!isValidPhone(id)) {
      throw generalBadRequestError("请输入有效的手机号码。");
    }
  } else if (idType === "email") {
    if (!isValidEmail(id)) {
      throw generalBadRequestError("请输入有效的邮箱地址。");
    }
  }

  const idField = idType === "phone" ? "phone" : "email";

  await checkAndDeleteIdToken(idType, id, token);
  let user = await db.User.findOne({
    where: { [idField]: id },
    attributes: ["id", "roles"],
    transaction,
  });

  if (user) {
    if (isPasswordProhibited(user.roles)) {
      throw generalBadRequestError("特权用户禁止使用密码登录。");
    }
  } else {
    user = await db.User.create({ [idField]: id }, { transaction });
  }

  await user.update({ password: hashedPassword }, { transaction });
}

const setEmail = procedure
  .use(authUser())
  .input(
    z.object({
      email: z.string(),
      token: z.string(),
    }),
  )
  .mutation(async ({ input: { email, token }, ctx: { me } }) => {
    await sequelize.transaction(async (transaction) => {
      await setEmailImpl(me.id, email, token, transaction);
    });

    invalidateUserCache(me.id);
  });

export async function setEmailImpl(
  myId: string,
  email: string,
  token: string,
  transaction: Transaction,
) {
  await checkAndDeleteIdToken("email", email, token);

  const existing = await db.User.findOne({
    attributes: ["id"],
    where: { email, id: { [Op.ne]: myId } },
    transaction,
  });

  if (existing) {
    // Remove email from existing user and assign it to the current user.
    await existing.update({ email: null }, { transaction });

    notifyRolesIgnoreError(
      ["SystemAlertSubscriber"],
      "邮箱转移通知",
      `用户 ${myId} 将邮箱 ${email} 从用户 ${existing.id} 转移`,
    );
  }

  await db.User.update({ email }, { where: { id: myId }, transaction });
}

const getLimits = procedure
  .use(authUser("UserAdmin"))
  .output(zVerificationLimitUsage)
  .query(async () => {
    return await getVerificationCodeLimitUsage();
  });

const setLimitLift = procedure
  .use(authUser("UserAdmin"))
  .input(z.object({ key: zVerificationLimitKey, lifted: z.boolean() }))
  .mutation(async ({ input }) => {
    await setVerificationCodeLimitLift(input);
  });

const createCaptchaChallenge = procedure
  .output(zSliderCaptchaChallengeOutput)
  .mutation(async ({ ctx }) => {
    return await createSliderCaptchaChallenge(ctx.req);
  });

const verifyCaptcha = procedure
  .input(zSliderCaptchaAttempt)
  .output(zSliderCaptchaVerifyOutput)
  .mutation(async ({ input }) => {
    const captchaToken = await verifySliderCaptchaAttempt(input);
    return { captchaToken };
  });

export default router({
  send,
  setPhone,
  setEmail,
  resetPassword,
  getLimits,
  setLimitLift,
  createCaptchaChallenge,
  verifyCaptcha,
});
