import { z } from "zod";

export const zLimitChannel = z.enum(["sms", "email"]);
export type LimitChannel = z.infer<typeof zLimitChannel>;

export const limitWindows = ["hour", "day", "month"] as const;
export const zLimitWindow = z.enum(limitWindows);
export type LimitWindow = z.infer<typeof zLimitWindow>;

export const siteWideLimitScopes = [
  "sms",
  "internationalSms",
  "email",
] as const;
export const zSiteWideLimitScope = z.enum(siteWideLimitScopes);
export type SiteWideLimitScope = z.infer<typeof zSiteWideLimitScope>;

export const zLimitScope = z.enum([...siteWideLimitScopes, "target", "ip"]);
export type LimitScope = z.infer<typeof zLimitScope>;

export const zVerificationLimitKey = z.union([
  z.object({
    scope: zSiteWideLimitScope,
    window: zLimitWindow,
  }),
  z.object({
    scope: z.enum(["target", "ip"]),
    channel: zLimitChannel,
    subject: z.string().min(1).max(320),
    window: zLimitWindow,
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

export const zRowWindows = z.object({
  hour: zWindowUsage,
  day: zWindowUsage,
  month: zWindowUsage,
});
export type RowWindows = z.infer<typeof zRowWindows>;

export const zVerificationLimitUsage = z.object({
  siteWide: z.array(zRowWindows.extend({ scope: zSiteWideLimitScope })),
  targets: z.array(
    zRowWindows.extend({
      channel: zLimitChannel,
      target: z.string(),
      userId: z.string().nullable(),
      userName: z.string().nullable(),
    }),
  ),
  ips: z.array(
    zRowWindows.extend({
      channel: zLimitChannel,
      ip: z.string(),
    }),
  ),
});
export type VerificationLimitUsage = z.infer<typeof zVerificationLimitUsage>;
