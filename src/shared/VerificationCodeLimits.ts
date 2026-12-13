import { z } from "zod";
import Role from "./Role";

export const verificationLimitAdminRoles: Role[] = [
  "UserAdmin",
  "MentorshipAdmin",
];

export type SlidingWindowLimit = {
  hour: number;
  day: number;
  month?: number;
};

/**
 * Limits on user-initiated verification code (OTP) sends, protecting the SMS
 * and email quotas from being exhausted by attackers. Outbound system
 * notifications are neither limited nor counted. Windows are sliding: "hour"
 * is the last 60 minutes, "day" is the last 24 hours, and "month" is the last
 * 30 days.
 */
export const verificationCodeLimits = {
  // Per phone number or email address. Stops flooding a single victim.
  perTarget: { hour: 5, day: 10 },
  // Per client IP (IPv6 bucketed by /64), tracked independently for SMS and
  // email so shared campus or office NATs are tolerated and email traffic
  // cannot block SMS verification (or vice versa).
  perIp: { hour: 20, day: 50 },
  // Site-wide, for SMS to non-China numbers, which cost more and are a
  // common target of SMS pumping fraud.
  internationalSms: { hour: 10, day: 30 },
  // Site-wide, per channel. Bounds the worst-case cost of a distributed
  // attack using many IPs and many phone numbers or addresses.
  sms: { hour: 100, day: 200, month: 300 },
  email: { hour: 100, day: 200, month: 300 },
} as const;

export const zVerificationLimitChannel = z.enum(["sms", "email"]);
export type VerificationLimitChannel = z.infer<
  typeof zVerificationLimitChannel
>;

export const zSiteWideLimitScope = z.enum(["sms", "internationalSms", "email"]);
export type SiteWideLimitScope = z.infer<typeof zSiteWideLimitScope>;

export const zVerificationLimitScope = z.enum([
  "sms",
  "internationalSms",
  "email",
  "target",
  "ip",
]);
export type VerificationLimitScope = z.infer<typeof zVerificationLimitScope>;

export const zVerificationLimitWindow = z.enum(["hour", "day", "month"]);
export type VerificationLimitWindow = z.infer<typeof zVerificationLimitWindow>;

const hourMs = 60 * 60 * 1000;
const dayMs = 24 * hourMs;
const monthMs = 30 * dayMs;

/**
 * Duration of each limit window. Temporarily lifting a limit lifts it for
 * exactly this duration, after which the limit is automatically restored.
 */
export const verificationLimitWindowMs: Record<
  VerificationLimitWindow,
  number
> = {
  hour: hourMs,
  day: dayMs,
  month: monthMs,
};

export function isWindowSupportedForScope(
  scope: VerificationLimitScope,
  window: VerificationLimitWindow,
): boolean {
  if (window === "month") {
    return scope === "sms" || scope === "email";
  }
  return true;
}

// Note: Zod schemas returned by API routes use .nullable() rather than
// .optional() per docs/CodingStyle.md.
export const zVerificationWindowUsage = z.object({
  count: z.number(),
  limit: z.number(),
  liftedUntil: z.string().nullable(),
});
export type VerificationWindowUsage = z.infer<typeof zVerificationWindowUsage>;

export const zSiteWideLimitUsage = z.object({
  scope: zSiteWideLimitScope,
  hour: zVerificationWindowUsage,
  day: zVerificationWindowUsage,
  month: zVerificationWindowUsage.nullable(),
});
export type SiteWideLimitUsage = z.infer<typeof zSiteWideLimitUsage>;

export const zTargetLimitUser = z.object({
  id: z.string(),
  name: z.string().nullable(),
});
export type TargetLimitUser = z.infer<typeof zTargetLimitUser>;

export const zTargetLimitUsage = z.object({
  channel: zVerificationLimitChannel,
  target: z.string(),
  user: zTargetLimitUser.nullable(),
  lastSentAt: z.string().nullable(),
  hour: zVerificationWindowUsage,
  day: zVerificationWindowUsage,
});
export type TargetLimitUsage = z.infer<typeof zTargetLimitUsage>;

export const zIpLimitUsage = z.object({
  channel: zVerificationLimitChannel,
  ip: z.string(),
  distinctTargets: z.number(),
  lastSentAt: z.string().nullable(),
  hour: zVerificationWindowUsage,
  day: zVerificationWindowUsage,
});
export type IpLimitUsage = z.infer<typeof zIpLimitUsage>;

export const zVerificationLimitDashboard = z.object({
  generatedAt: z.string(),
  siteWide: z.array(zSiteWideLimitUsage),
  targets: z.array(zTargetLimitUsage),
  ips: z.array(zIpLimitUsage),
});
export type VerificationLimitDashboard = z.infer<
  typeof zVerificationLimitDashboard
>;

export const zVerificationLimitMutationInput = z.object({
  scope: zVerificationLimitScope,
  channel: zVerificationLimitChannel,
  subject: z.string(),
  window: zVerificationLimitWindow,
});
export type VerificationLimitMutationInput = z.infer<
  typeof zVerificationLimitMutationInput
>;

export const zSearchedUserForLimit = z.object({
  id: z.string(),
  name: z.string().nullable(),
  phone: z.string().nullable(),
  email: z.string().nullable(),
});
export type SearchedUserForLimit = z.infer<typeof zSearchedUserForLimit>;
