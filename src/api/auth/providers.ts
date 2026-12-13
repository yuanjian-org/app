import { NextAuthOptions } from "next-auth";
import { compare } from "bcryptjs";
import db from "../database/db";
import sequelize from "../database/sequelize";
import {
  userAttributes,
  userInclude,
} from "../database/models/attributesAndIncludes";
import { checkAndDeleteIdToken } from "../checkAndDeleteIdToken";
import { IdType } from "shared/IdType";
import { isPasswordProhibited } from "shared/Role";
import { whiteLabel } from "shared/WhiteLabel";
import WeChatProvider from "./WeChatProvider";
import YuantuSsoProvider from "./YuantuSsoProvider";
import { RequestWithIpInfo, resolveClientIp } from "../ip";
import {
  authAccountLockoutThreshold,
  clearTargetAuthFailures,
  enforceCaptchaIfRequired,
  maxTargetIdLength,
  recordAuthFailure,
  reservePasswordLockoutSlot,
  withUnverifiedAuthGate,
} from "../captcha";

// Precomputed bcrypt hash (cost 10) used when a user does not exist or has no
// password set, preventing timing-based user enumeration.
const dummyPasswordHash =
  "$2a$10$N9qo8uLOickgx2ZMRZoMyeIjZAgcfl7p92ldGxad68LJZdL17lhWy";

const maxPasswordInputLength = 1024;
const maxOtpInputLength = 64;

function isValidIdType(value: unknown): value is IdType {
  return value === "phone" || value === "email";
}

function isBoundedNonEmptyString(
  value: unknown,
  maxLen: number,
): value is string {
  return (
    typeof value === "string" && value.length > 0 && value.length <= maxLen
  );
}

function isBoundedTrimmedString(
  value: unknown,
  maxLen: number,
): value is string {
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    value.length <= maxLen
  );
}

export function getProviders(
  outerReq?: RequestWithIpInfo,
): NextAuthOptions["providers"] {
  const providerList: NextAuthOptions["providers"] = [
    {
      id: "id-password",
      name: "手机/邮箱密码登录",
      type: "credentials",
      // We don't use this field but it's required by NextAuth.
      credentials: {},

      async authorize(credentials, internalReq) {
        // NextAuth forwards raw req.body (which can contain JSON arrays/objects
        // or repeated form parameters). Strictly validate runtime types and
        // bounds before passing values into Sequelize or lockout keys.
        const raw = credentials as Record<string, unknown> | undefined;
        const idType = raw?.idType;
        const id = raw?.id;
        const password = raw?.password;
        const captchaToken =
          typeof raw?.captchaToken === "string" ? raw.captchaToken : undefined;
        const clientIp =
          resolveClientIp(outerReq) ??
          resolveClientIp(internalReq as RequestWithIpInfo | undefined);

        if (
          !isValidIdType(idType) ||
          !isBoundedTrimmedString(id, maxTargetIdLength) ||
          !isBoundedNonEmptyString(password, maxPasswordInputLength)
        ) {
          // Not counted as a failure: malformed input cannot guess anything,
          // and counting it before CAPTCHA enforcement would let anyone
          // inflate the IP counter for free.
          return null;
        }

        return await withUnverifiedAuthGate(
          { ip: clientIp, idType, id, captchaToken },
          async () => {
            const { captchaVerified } = await enforceCaptchaIfRequired(
              {
                scope: "auth",
                ip: clientIp,
                idType,
                id,
                enforceIpHardLimit: true,
              },
              captchaToken,
            );
            const { attemptCount, lockedOut } =
              await reservePasswordLockoutSlot({
                idType,
                id,
                captchaVerified,
              });

            const idField = idType === "phone" ? "phone" : "email";
            const rateLimitKey = `${idField}:${id}`;

            if (lockedOut) {
              console.error(
                `Password login locked out after ` +
                  `${authAccountLockoutThreshold} failed attempts for ` +
                  `${rateLimitKey}`,
              );
              await recordAuthFailure({ ip: clientIp, idType, id });
              await compare(password, dummyPasswordHash);
              return null;
            }

            const user = await db.User.findOne({
              where: { [idField]: id },
              attributes: [...userAttributes, "password"],
              include: userInclude,
            });
            // Privileged users are prohibited from logging in with a password,
            // except on the demo site or in local development.
            const canUsePassword =
              Boolean(user && user.password) &&
              (whiteLabel === "demo" || !isPasswordProhibited(user!.roles));
            const targetHash =
              canUsePassword && user?.password
                ? user.password
                : dummyPasswordHash;
            const match = await compare(password, targetHash);

            if (!canUsePassword || !match) {
              await recordAuthFailure({ ip: clientIp, idType, id });
              if (attemptCount >= authAccountLockoutThreshold) {
                console.error(
                  `Password login reached ${authAccountLockoutThreshold} ` +
                    `failed attempts for ${rateLimitKey}`,
                );
              }
              return null;
            }

            await clearTargetAuthFailures(idType, id);
            return user;
          },
        );
      },
    },

    {
      id: "id-token",
      name: "手机/邮箱验证码登录",
      type: "credentials",
      // We don't use this field but it's required by NextAuth.
      credentials: {},

      async authorize(credentials, internalReq) {
        // Strictly validate runtime types and bounds to prevent Sequelize from
        // compiling arrays into `IN (...)` or overflowing index keys.
        const raw = credentials as Record<string, unknown> | undefined;
        const idType = raw?.idType;
        const id = raw?.id;
        const token = raw?.token;
        const captchaToken =
          typeof raw?.captchaToken === "string" ? raw.captchaToken : undefined;
        const clientIp =
          resolveClientIp(outerReq) ??
          resolveClientIp(internalReq as RequestWithIpInfo | undefined);

        if (
          !isValidIdType(idType) ||
          !isBoundedTrimmedString(id, maxTargetIdLength) ||
          !isBoundedTrimmedString(token, maxOtpInputLength)
        ) {
          // Not counted as a failure: malformed input cannot guess anything,
          // and counting it before CAPTCHA enforcement would let anyone
          // inflate the IP counter for free.
          return null;
        }

        return await withUnverifiedAuthGate(
          { ip: clientIp, idType, id, captchaToken },
          async () => {
            await enforceCaptchaIfRequired(
              { scope: "auth", ip: clientIp, idType, id },
              captchaToken,
            );

            const idField = idType === "phone" ? "phone" : "email";
            await checkAndDeleteIdToken(idType, id, token, { ip: clientIp });

            return await sequelize.transaction(async (transaction) => {
              let u = await db.User.findOne({
                where: { [idField]: id },
                attributes: userAttributes,
                include: userInclude,
                transaction,
              });
              if (!u) {
                u = await db.User.create({ [idField]: id }, { transaction });
              }
              return u;
            });
          },
        );
      },
    },

    WeChatProvider({
      id: "embedded-wechat-qr",
      name: "嵌入式微信扫码登陆",

      /**
       * This line is necessary because the current QR code login does not
       * follow the full next-auth auth flow, and the backend does not
       * generate a state. Removing this would cause the check to fail
       * preventing login.
       *
       * We do manual checks in the signIn callback handler below.
       */
      checks: ["none"],

      clientId: process.env.AUTH_WECHAT_QR_APP_ID!,
      clientSecret: process.env.AUTH_WECHAT_QR_APP_SECRET!,
      platformType: "WebsiteApp",
    }),

    WeChatProvider({
      id: "wechat-qr",
      name: "微信扫码登陆",
      clientId: process.env.AUTH_WECHAT_QR_APP_ID!,
      clientSecret: process.env.AUTH_WECHAT_QR_APP_SECRET!,
      platformType: "WebsiteApp",
    }),

    WeChatProvider({
      id: "wechat",
      name: "微信内登陆",
      clientId: process.env.AUTH_WECHAT_APP_ID!,
      clientSecret: process.env.AUTH_WECHAT_APP_SECRET!,
      platformType: "OfficialAccount",
    }),
  ];

  // Remove trailing slash
  const yuantuSsoIssuer = process.env.AUTH_YUANTU_SSO_ISSUER?.replace(
    /\/+$/,
    "",
  );

  if (
    process.env.AUTH_YUANTU_SSO_CLIENT_ID &&
    process.env.AUTH_YUANTU_SSO_CLIENT_SECRET &&
    yuantuSsoIssuer
  ) {
    providerList.push(
      YuantuSsoProvider({
        clientId: process.env.AUTH_YUANTU_SSO_CLIENT_ID,
        clientSecret: process.env.AUTH_YUANTU_SSO_CLIENT_SECRET,
        issuer: yuantuSsoIssuer,
      }),
    );
  }

  return providerList;
}

const providers = getProviders();

export default providers;
