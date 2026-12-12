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
import { LRUCache } from "lru-cache";
import { RequestWithIpInfo, resolveClientIp } from "../ip";
import {
  clearTargetAuthFailures,
  enforceCaptchaIfRequired,
  recordAuthFailure,
} from "../captcha";

// Precomputed bcrypt hash (cost 10) used when a user does not exist or has no
// password set, preventing timing-based user enumeration.
const dummyPasswordHash =
  "$2a$10$N9qo8uLOickgx2ZMRZoMyeIjZAgcfl7p92ldGxad68LJZdL17lhWy";

const passwordMaxFailedAttempts = 10;
const passwordLockoutMs = 15 * 60 * 1000;
const passwordFailedAttempts = new LRUCache<
  string,
  { count: number; firstFailedAt: number }
>({
  max: 50000,
  ttl: passwordLockoutMs,
});

export function clearPasswordFailedAttemptsForTest() {
  passwordFailedAttempts.clear();
}

function isValidIdType(value: unknown): value is IdType {
  return value === "phone" || value === "email";
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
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
        // or repeated form parameters). Strictly validate runtime types before
        // passing values into Sequelize `where` clauses or lockout keys.
        const raw = credentials as Record<string, unknown> | undefined;
        const idType = raw?.idType;
        const id = raw?.id;
        const password = raw?.password;
        const captchaToken =
          typeof raw?.captchaToken === "string" ? raw.captchaToken : undefined;
        if (
          !isValidIdType(idType) ||
          !isNonEmptyString(id) ||
          !isNonEmptyString(password)
        ) {
          return null;
        }

        const clientIp =
          resolveClientIp(outerReq) ??
          resolveClientIp(internalReq as RequestWithIpInfo | undefined);

        await enforceCaptchaIfRequired(
          { scope: "auth", ip: clientIp, idType, id },
          captchaToken,
        );

        const idField = idType === "phone" ? "phone" : "email";
        const rateLimitKey = `${idField}:${id}`;
        const now = Date.now();
        const attemptInfo = passwordFailedAttempts.get(rateLimitKey);
        const isLockedOut =
          attemptInfo !== undefined &&
          now - attemptInfo.firstFailedAt < passwordLockoutMs &&
          attemptInfo.count >= passwordMaxFailedAttempts;

        if (isLockedOut) {
          console.error(
            `Password login locked out after ${passwordMaxFailedAttempts} ` +
              `failed attempts for ${rateLimitKey}`,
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
          canUsePassword && user?.password ? user.password : dummyPasswordHash;
        const match = await compare(password, targetHash);

        if (!canUsePassword || !match) {
          await recordAuthFailure({ ip: clientIp, idType, id });
          const prev = passwordFailedAttempts.get(rateLimitKey);
          if (!prev || now - prev.firstFailedAt >= passwordLockoutMs) {
            passwordFailedAttempts.set(rateLimitKey, {
              count: 1,
              firstFailedAt: now,
            });
          } else {
            prev.count += 1;
            if (prev.count >= passwordMaxFailedAttempts) {
              console.error(
                `Password login reached ${passwordMaxFailedAttempts} ` +
                  `failed attempts for ${rateLimitKey}`,
              );
            }
          }
          return null;
        }

        passwordFailedAttempts.delete(rateLimitKey);
        await clearTargetAuthFailures(idType, id);
        return user;
      },
    },

    {
      id: "id-token",
      name: "手机/邮箱验证码登录",
      type: "credentials",
      // We don't use this field but it's required by NextAuth.
      credentials: {},

      async authorize(credentials, internalReq) {
        // Strictly validate runtime types to prevent Sequelize from compiling
        // array values into `IN (...)` queries across different users/tokens.
        const raw = credentials as Record<string, unknown> | undefined;
        const idType = raw?.idType;
        const id = raw?.id;
        const token = raw?.token;
        const captchaToken =
          typeof raw?.captchaToken === "string" ? raw.captchaToken : undefined;
        if (
          !isValidIdType(idType) ||
          !isNonEmptyString(id) ||
          !isNonEmptyString(token)
        ) {
          return null;
        }

        const clientIp =
          resolveClientIp(outerReq) ??
          resolveClientIp(internalReq as RequestWithIpInfo | undefined);

        await enforceCaptchaIfRequired(
          { scope: "auth", ip: clientIp, idType, id },
          captchaToken,
        );

        const idField = idType === "phone" ? "phone" : "email";
        try {
          await checkAndDeleteIdToken(idType, id, token);
        } catch (err) {
          await recordAuthFailure({ ip: clientIp, idType, id });
          throw err;
        }

        await clearTargetAuthFailures(idType, id);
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
