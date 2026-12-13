import { z } from "zod";

export const zLimitChannel = z.enum(["sms", "email"]);
export type LimitChannel = z.infer<typeof zLimitChannel>;

export const zLimitWindow = z.enum(["hour", "day", "month"]);
export type LimitWindow = z.infer<typeof zLimitWindow>;

export const zSubMonthLimitWindow = z.enum(["hour", "day"]);
export type SubMonthLimitWindow = z.infer<typeof zSubMonthLimitWindow>;

export const zSiteWideLimitScope = z.enum(["sms", "internationalSms", "email"]);
export type SiteWideLimitScope = z.infer<typeof zSiteWideLimitScope>;

export const zLimitScope = z.enum([
  "sms",
  "internationalSms",
  "email",
  "target",
  "ip",
]);
export type LimitScope = z.infer<typeof zLimitScope>;

export const zVerificationLimitKey = z.discriminatedUnion("scope", [
  z.object({
    scope: z.literal("sms"),
    window: zLimitWindow,
  }),
  z.object({
    scope: z.literal("email"),
    window: zLimitWindow,
  }),
  z.object({
    scope: z.literal("internationalSms"),
    window: zSubMonthLimitWindow,
  }),
  z.object({
    scope: z.literal("target"),
    channel: zLimitChannel,
    subject: z.string().min(1).max(320),
    window: zSubMonthLimitWindow,
  }),
  z.object({
    scope: z.literal("ip"),
    channel: zLimitChannel,
    subject: z.string().min(1).max(128),
    window: zSubMonthLimitWindow,
  }),
]);
export type VerificationLimitKey = z.infer<typeof zVerificationLimitKey>;

export const zWindowUsage = z.object({
  key: zVerificationLimitKey,
  count: z.number(),
  limit: z.number(),
  liftedUntil: z.string().nullable(),
});
export type WindowUsage = z.infer<typeof zWindowUsage>;

export const zVerificationLimitUsage = z.object({
  siteWide: z.array(
    z.object({
      scope: zSiteWideLimitScope,
      hour: zWindowUsage,
      day: zWindowUsage,
      month: zWindowUsage.nullable(),
    }),
  ),
  targets: z.array(
    z.object({
      channel: zLimitChannel,
      target: z.string(),
      userId: z.string().nullable(),
      userName: z.string().nullable(),
      hour: zWindowUsage,
      day: zWindowUsage,
    }),
  ),
  ips: z.array(
    z.object({
      channel: zLimitChannel,
      ip: z.string(),
      hour: zWindowUsage,
      day: zWindowUsage,
    }),
  ),
});
export type VerificationLimitUsage = z.infer<typeof zVerificationLimitUsage>;
