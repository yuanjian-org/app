import crypto from "crypto";
import { QueryTypes, Transaction } from "sequelize";
import db from "./database/db";
import sequelize from "./database/sequelize";
import { generalBadRequestError } from "./errors";
import { normalizeIp } from "./ip";
import { notifyRolesIgnoreError } from "./notify";
import { IdType } from "../shared/IdType";
import { chinaPhonePrefix } from "../shared/strings/chinaPhonePrefix";

export type SlidingWindowLimit = {
  hour: number;
  day: number;
};

export type VerificationCodeLimits = {
  perTarget: SlidingWindowLimit;
  perIp: SlidingWindowLimit;
  internationalSms: SlidingWindowLimit;
  sms: SlidingWindowLimit;
  email: SlidingWindowLimit;
};

/**
 * Default limits on user-initiated verification code (OTP) sends, protecting
 * the SMS and email quotas from being exhausted by attackers. Outbound system
 * notifications are neither limited nor counted. Windows are sliding: "hour"
 * is the last 60 minutes and "day" is the last 24 hours.
 *
 * Each limit can be overridden at runtime via OTP_*_HOURLY_LIMIT and
 * OTP_*_DAILY_LIMIT environment variables without redeploying.
 */
export const defaultVerificationCodeLimits: VerificationCodeLimits = {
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
  sms: { hour: 200, day: 1000 },
  email: { hour: 300, day: 1500 },
};

function parseLimitEnv(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw || !/^\d+$/.test(raw)) {
    return fallback;
  }
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) ? parsed : fallback;
}

export function getVerificationCodeLimits(): VerificationCodeLimits {
  const d = defaultVerificationCodeLimits;
  return {
    perTarget: {
      hour: parseLimitEnv("OTP_TARGET_HOURLY_LIMIT", d.perTarget.hour),
      day: parseLimitEnv("OTP_TARGET_DAILY_LIMIT", d.perTarget.day),
    },
    perIp: {
      hour: parseLimitEnv("OTP_IP_HOURLY_LIMIT", d.perIp.hour),
      day: parseLimitEnv("OTP_IP_DAILY_LIMIT", d.perIp.day),
    },
    internationalSms: {
      hour: parseLimitEnv("OTP_INTL_SMS_HOURLY_LIMIT", d.internationalSms.hour),
      day: parseLimitEnv("OTP_INTL_SMS_DAILY_LIMIT", d.internationalSms.day),
    },
    sms: {
      hour: parseLimitEnv("OTP_SMS_HOURLY_LIMIT", d.sms.hour),
      day: parseLimitEnv("OTP_SMS_DAILY_LIMIT", d.sms.day),
    },
    email: {
      hour: parseLimitEnv("OTP_EMAIL_HOURLY_LIMIT", d.email.hour),
      day: parseLimitEnv("OTP_EMAIL_DAILY_LIMIT", d.email.day),
    },
  };
}

export const verificationCodeTooFrequentMessage =
  "验证码发送过于频繁，请稍后再试。";
export const verificationCodeIpLimitMessage =
  "您所在网络的验证码请求过多，请稍后再试。";

export function targetLimitMessage(idType: IdType): string {
  const label = idType === "phone" ? "手机号" : "邮箱";
  return `该${label}的验证码发送次数已达上限，请稍后再试。`;
}

export type SiteWideScope = "sms" | "internationalSms" | "email";

const siteWideScopeNames: Record<SiteWideScope, string> = {
  sms: "短信",
  internationalSms: "国际短信",
  email: "邮件",
};

export function siteWideLimitMessage(scope: SiteWideScope): string {
  const alt = scope === "email" ? "手机号、微信" : "邮箱、微信";
  return (
    `${siteWideScopeNames[scope]}验证码暂时不可用，请稍后再试，` +
    `或使用${alt}登录。`
  );
}

const hourMs = 60 * 60 * 1000;
const dayMs = 24 * hourMs;
const alertIntervalMs = hourMs;

/**
 * Max concurrent external verification sends per site-wide scope. Kept small
 * and non-blocking so a proxy flood cannot tie up pooled DB connections during
 * external HTTP calls, and so in-flight sends can be accounted for near the
 * quota boundary without overshooting the ceiling.
 */
const maxConcurrentSends: Record<SiteWideScope, number> = {
  sms: 5,
  internationalSms: 2,
  email: 5,
};

/**
 * Last alert time per site-wide scope. Kept in memory, so each server
 * instance alerts at most once per alertIntervalMs per scope. Exported for
 * tests.
 */
export const lastSiteWideAlertMs = new Map<SiteWideScope, number>();

function alertSiteWideLimit(
  scope: SiteWideScope,
  limit: SlidingWindowLimit,
  nowMs: number,
) {
  const last = lastSiteWideAlertMs.get(scope);
  if (last !== undefined && nowMs - last < alertIntervalMs) return;
  lastSiteWideAlertMs.set(scope, nowMs);

  const name = siteWideScopeNames[scope];
  // Email admins only (skipSms: true) so alerting never consumes SMS quota.
  notifyRolesIgnoreError(
    ["SystemAlertSubscriber"],
    `${name}验证码发送量已达上限`,
    `${name}验证码发送量已达上限（每小时 ${limit.hour} 条，每天 ` +
      `${limit.day} 条），新的${name}验证码请求将被拒绝，直至用量回落。` +
      "请检查是否存在恶意请求。",
    { skipSms: true },
  );
}

export function isInternationalPhone(phone: string): boolean {
  return !phone.startsWith(chinaPhonePrefix);
}

export function computeTargetKey(idType: IdType, id: string): string {
  const normalized = idType === "email" ? id.trim().toLowerCase() : id.trim();
  return crypto
    .createHash("sha256")
    .update(`${idType}:${normalized}`)
    .digest("hex");
}

async function tryAcquireLock(
  key: string,
  transaction: Transaction,
): Promise<boolean> {
  const [row] = await sequelize.query<{ locked: boolean }>(
    `SELECT pg_try_advisory_xact_lock(hashtextextended(:key, 0)) AS locked`,
    { replacements: { key }, type: QueryTypes.SELECT, transaction },
  );
  return Boolean(row?.locked);
}

/**
 * Acquires non-blocking transaction-scoped advisory locks for the target
 * recipient and normalized client IP bucket so concurrent requests sharing an
 * IP or target fail fast before querying or writing token state.
 */
export async function acquireVerificationCodeSendLocks({
  idType,
  id,
  ip,
  transaction,
}: {
  idType: IdType;
  id: string;
  ip: string | undefined;
  transaction: Transaction;
}): Promise<void> {
  const targetKey = computeTargetKey(idType, id);
  const ipKey = normalizeIp(ip);
  const lockKeys = [
    `verification-code:target:${targetKey}`,
    ...(ipKey ? [`verification-code:ip:${ipKey}`] : []),
  ].sort();

  for (const key of lockKeys) {
    if (!(await tryAcquireLock(key, transaction))) {
      throw generalBadRequestError(verificationCodeTooFrequentMessage);
    }
  }
}

function effectiveSlotCount(
  scope: SiteWideScope,
  limit: SlidingWindowLimit,
): number {
  const minWindow = Math.min(limit.hour, limit.day);
  return Math.min(maxConcurrentSends[scope], Math.max(1, minWindow));
}

async function acquireInflightSlot(
  scope: SiteWideScope,
  limit: SlidingWindowLimit,
  nowMs: number,
  transaction: Transaction,
): Promise<number> {
  if (limit.hour <= 0 || limit.day <= 0) {
    alertSiteWideLimit(scope, limit, nowMs);
    throw generalBadRequestError(siteWideLimitMessage(scope));
  }
  const totalSlots = effectiveSlotCount(scope, limit);
  for (let slot = 0; slot < totalSlots; slot++) {
    const key = `verification-code:inflight:${scope}:${slot}`;
    if (await tryAcquireLock(key, transaction)) {
      return slot;
    }
  }
  if (totalSlots >= Math.min(limit.hour, limit.day)) {
    alertSiteWideLimit(scope, limit, nowMs);
  }
  throw generalBadRequestError(siteWideLimitMessage(scope));
}

/**
 * Enforces a site-wide limit without blocking or overshooting. When fewer than
 * totalSlots sends remain before the ceiling, this transaction locks
 * (totalSlots - remaining) additional slots so committed plus in-flight sends
 * can never exceed the ceiling.
 */
async function enforceSiteWideLimit({
  scope,
  hourCount,
  dayCount,
  limit,
  heldSlot,
  nowMs,
  transaction,
}: {
  scope: SiteWideScope;
  hourCount: number;
  dayCount: number;
  limit: SlidingWindowLimit;
  heldSlot: number;
  nowMs: number;
  transaction: Transaction;
}): Promise<void> {
  const remaining = Math.min(limit.hour - hourCount, limit.day - dayCount);
  if (remaining <= 0) {
    alertSiteWideLimit(scope, limit, nowMs);
    throw generalBadRequestError(siteWideLimitMessage(scope));
  }

  const totalSlots = effectiveSlotCount(scope, limit);
  if (remaining >= totalSlots) {
    return;
  }

  const neededExtra = totalSlots - remaining;
  let extraAcquired = 0;
  for (let slot = 0; slot < totalSlots && extraAcquired < neededExtra; slot++) {
    if (slot === heldSlot) continue;
    const key = `verification-code:inflight:${scope}:${slot}`;
    if (await tryAcquireLock(key, transaction)) {
      extraAcquired += 1;
    }
  }
  if (extraAcquired < neededExtra) {
    alertSiteWideLimit(scope, limit, nowMs);
    throw generalBadRequestError(siteWideLimitMessage(scope));
  }
}

type Counts = {
  targetHour: number;
  targetDay: number;
  ipHour: number;
  ipDay: number;
  internationalHour: number;
  internationalDay: number;
  channelHour: number;
  channelDay: number;
};

/**
 * Checks all verification code send limits and, if none is exceeded, records
 * the send in the caller's transaction. Must be called after input validation
 * and the 30-second cooldown (so rejected requests consume no quota) and
 * before dispatching the SMS or email (so a failed dispatch that rolls back
 * the transaction does not consume quota).
 */
export async function reserveVerificationCodeSend({
  idType,
  id,
  ip,
  transaction,
  nowMs = Date.now(),
}: {
  idType: IdType;
  id: string;
  ip: string | undefined;
  transaction: Transaction;
  nowMs?: number;
}): Promise<void> {
  const channel = idType === "phone" ? "sms" : "email";
  const international = idType === "phone" && isInternationalPhone(id);
  const targetKey = computeTargetKey(idType, id);
  const ipKey = normalizeIp(ip) ?? null;

  const limits = getVerificationCodeLimits();
  await acquireVerificationCodeSendLocks({ idType, id, ip, transaction });
  const channelSlot = await acquireInflightSlot(
    channel,
    limits[channel],
    nowMs,
    transaction,
  );
  const intlSlot = international
    ? await acquireInflightSlot(
        "internationalSms",
        limits.internationalSms,
        nowMs,
        transaction,
      )
    : -1;

  const [raw] = await sequelize.query<Record<keyof Counts, string>>(
    `
    SELECT
      COUNT(*) FILTER (WHERE "targetKey" = :targetKey
        AND "createdAt" > :hourAgo) AS "targetHour",
      COUNT(*) FILTER (WHERE "targetKey" = :targetKey) AS "targetDay",
      COUNT(*) FILTER (WHERE "ipKey" = :ipKey
        AND "createdAt" > :hourAgo) AS "ipHour",
      COUNT(*) FILTER (WHERE "ipKey" = :ipKey) AS "ipDay",
      COUNT(*) FILTER (WHERE "international"
        AND "createdAt" > :hourAgo) AS "internationalHour",
      COUNT(*) FILTER (WHERE "international") AS "internationalDay",
      COUNT(*) FILTER (WHERE "createdAt" > :hourAgo) AS "channelHour",
      COUNT(*) AS "channelDay"
    FROM "VerificationCodeSends"
    WHERE "channel" = :channel AND "createdAt" > :dayAgo
    `,
    {
      replacements: {
        targetKey,
        ipKey,
        channel,
        hourAgo: new Date(nowMs - hourMs),
        dayAgo: new Date(nowMs - dayMs),
      },
      type: QueryTypes.SELECT,
      transaction,
    },
  );
  const c = Object.fromEntries(
    Object.entries(raw).map(([k, v]) => [k, Number(v)]),
  ) as Counts;

  const exceeds = (hour: number, day: number, limit: SlidingWindowLimit) =>
    hour >= limit.hour || day >= limit.day;

  if (exceeds(c.targetHour, c.targetDay, limits.perTarget)) {
    throw generalBadRequestError(targetLimitMessage(idType));
  }
  if (ipKey && exceeds(c.ipHour, c.ipDay, limits.perIp)) {
    throw generalBadRequestError(verificationCodeIpLimitMessage);
  }
  if (international) {
    await enforceSiteWideLimit({
      scope: "internationalSms",
      hourCount: c.internationalHour,
      dayCount: c.internationalDay,
      limit: limits.internationalSms,
      heldSlot: intlSlot,
      nowMs,
      transaction,
    });
  }
  await enforceSiteWideLimit({
    scope: channel,
    hourCount: c.channelHour,
    dayCount: c.channelDay,
    limit: limits[channel],
    heldSlot: channelSlot,
    nowMs,
    transaction,
  });

  await db.VerificationCodeSend.create(
    {
      channel,
      international,
      targetKey,
      ipKey,
      createdAt: new Date(nowMs),
    },
    { transaction },
  );
}
