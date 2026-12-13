import { Op, QueryTypes, Transaction, UniqueConstraintError } from "sequelize";
import db from "./database/db";
import sequelize from "./database/sequelize";
import { generalBadRequestError } from "./errors";
import { isValidIpBucket, normalizeIp } from "./ip";
import { notifyRolesIgnoreError } from "./notify";
import getBaseUrl from "../shared/getBaseUrl";
import { IdType } from "../shared/IdType";
import { chinaPhonePrefix } from "../shared/strings/chinaPhonePrefix";
import { isValidEmail } from "../shared/strings/isValidEmail";
import { isValidPhone } from "../shared/strings/isValidPhone";
import {
  IpLimitUsage,
  SiteWideLimitScope,
  SiteWideLimitUsage,
  SlidingWindowLimit,
  TargetLimitUsage,
  TargetLimitUser,
  VerificationLimitChannel,
  VerificationLimitDashboard,
  VerificationLimitMutationInput,
  VerificationLimitScope,
  VerificationLimitWindow,
  VerificationWindowUsage,
  isWindowSupportedForScope,
  verificationCodeLimits,
  verificationLimitWindowMs,
} from "../shared/VerificationCodeLimits";

export { verificationCodeLimits };
export type SiteWideScope = SiteWideLimitScope;

export const verificationCodeTooFrequentMessage =
  "验证码发送过于频繁，请稍后再试。";
export const verificationCodeIpLimitMessage =
  "您所在网络的验证码请求过多，请稍后再试。";

export function targetLimitMessage(idType: IdType): string {
  const label = idType === "phone" ? "手机号" : "邮箱";
  return `该${label}的验证码发送次数已达上限，请稍后再试。`;
}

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

const hourMs = verificationLimitWindowMs.hour;
const dayMs = verificationLimitWindowMs.day;
const monthMs = verificationLimitWindowMs.month;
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

function alertSiteWideLimit(scope: SiteWideScope, nowMs: number) {
  const last = lastSiteWideAlertMs.get(scope);
  if (last !== undefined && nowMs - last < alertIntervalMs) return;
  lastSiteWideAlertMs.set(scope, nowMs);

  const limit: SlidingWindowLimit = verificationCodeLimits[scope];
  const name = siteWideScopeNames[scope];
  const quotaDesc =
    `每小时 ${limit.hour} 条，每天 ${limit.day} 条` +
    (limit.month !== undefined ? `，每月 ${limit.month} 条` : "");
  const adminUrl = `${getBaseUrl()}/verification-limits`;
  notifyRolesIgnoreError(
    ["SystemAlertSubscriber"],
    `${name}验证码发送量已达上限`,
    `${name}验证码发送量已达上限（${quotaDesc}），新的${name}验证码请求将被` +
      `拒绝，直至用量回落。请检查是否存在恶意请求，或前往 ${adminUrl} ` +
      "查看配额并临时解除限制。",
  );
}

export function isInternationalPhone(phone: string): boolean {
  return !phone.startsWith(chinaPhonePrefix);
}

export function normalizeTarget(idType: IdType, id: string): string {
  return idType === "email" ? id.trim().toLowerCase() : id.trim();
}

function liftMapKey(
  scope: VerificationLimitScope,
  channel: VerificationLimitChannel,
  subject: string,
  window: VerificationLimitWindow,
): string {
  return `${scope}|${channel}|${subject}|${window}`;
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
  const target = normalizeTarget(idType, id);
  const ipKey = normalizeIp(ip);
  const lockKeys = [
    `verification-code:target:${idType}:${target}`,
    ...(ipKey ? [`verification-code:ip:${ipKey}`] : []),
  ].sort();

  for (const key of lockKeys) {
    if (!(await tryAcquireLock(key, transaction))) {
      throw generalBadRequestError(verificationCodeTooFrequentMessage);
    }
  }
}

async function acquireInflightSlot(
  scope: SiteWideScope,
  transaction: Transaction,
): Promise<number> {
  const totalSlots = maxConcurrentSends[scope];
  for (let slot = 0; slot < totalSlots; slot++) {
    const key = `verification-code:inflight:${scope}:${slot}`;
    if (await tryAcquireLock(key, transaction)) {
      return slot;
    }
  }
  throw generalBadRequestError(siteWideLimitMessage(scope));
}

async function loadSendActiveLiftSet({
  channel,
  international,
  target,
  ipKey,
  nowMs,
  transaction,
}: {
  channel: VerificationLimitChannel;
  international: boolean;
  target: string;
  ipKey: string | null;
  nowMs: number;
  transaction: Transaction;
}): Promise<Set<string>> {
  const clauses: Record<string, string>[] = [
    { scope: channel, subject: "" },
    { scope: "target", subject: target },
  ];
  if (international) {
    clauses.push({ scope: "internationalSms", subject: "" });
  }
  if (ipKey) {
    clauses.push({ scope: "ip", subject: ipKey });
  }

  const rows = await db.VerificationCodeLimitLift.findAll({
    where: {
      channel,
      expiresAt: { [Op.gt]: new Date(nowMs) },
      [Op.or]: clauses,
    },
    attributes: ["scope", "window"],
    transaction,
  });
  return new Set(rows.map((r) => `${r.scope}|${r.window}`));
}

/**
 * Enforces a site-wide limit without blocking or overshooting. Any window with
 * an active temporary admin lift contributes Infinity to remaining allowance
 * until its lift expires.
 */
async function enforceSiteWideLimit({
  scope,
  hourCount,
  dayCount,
  monthCount,
  liftedSet,
  heldSlot,
  nowMs,
  transaction,
}: {
  scope: SiteWideScope;
  hourCount: number;
  dayCount: number;
  monthCount: number;
  liftedSet: Set<string>;
  heldSlot: number;
  nowMs: number;
  transaction: Transaction;
}): Promise<void> {
  const limit: SlidingWindowLimit = verificationCodeLimits[scope];
  const isWindowLifted = (w: VerificationLimitWindow) =>
    liftedSet.has(`${scope}|${w}`);
  const remaining = Math.min(
    isWindowLifted("hour") ? Infinity : limit.hour - hourCount,
    isWindowLifted("day") ? Infinity : limit.day - dayCount,
    limit.month !== undefined && !isWindowLifted("month")
      ? limit.month - monthCount
      : Infinity,
  );
  if (remaining <= 0) {
    alertSiteWideLimit(scope, nowMs);
    throw generalBadRequestError(siteWideLimitMessage(scope));
  }

  const totalSlots = maxConcurrentSends[scope];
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
    alertSiteWideLimit(scope, nowMs);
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
  channelMonth: number;
};

/**
 * Checks all verification code send limits (honoring any non-expired temporary
 * admin lifts) and, if none is exceeded, records the send in the caller's
 * transaction.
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
  const channel: VerificationLimitChannel =
    idType === "phone" ? "sms" : "email";
  const international = idType === "phone" && isInternationalPhone(id);
  const target = normalizeTarget(idType, id);
  const ipKey = normalizeIp(ip) ?? null;

  await acquireVerificationCodeSendLocks({ idType, id, ip, transaction });
  const channelSlot = await acquireInflightSlot(channel, transaction);
  const intlSlot = international
    ? await acquireInflightSlot("internationalSms", transaction)
    : -1;

  const liftedSet = await loadSendActiveLiftSet({
    channel,
    international,
    target,
    ipKey,
    nowMs,
    transaction,
  });
  const [raw] = await sequelize.query<Record<keyof Counts, string>>(
    `
    SELECT
      COUNT(*) FILTER (WHERE "target" = :target
        AND "createdAt" > :hourAgo) AS "targetHour",
      COUNT(*) FILTER (WHERE "target" = :target
        AND "createdAt" > :dayAgo) AS "targetDay",
      COUNT(*) FILTER (WHERE "ip" = :ipKey
        AND "createdAt" > :hourAgo) AS "ipHour",
      COUNT(*) FILTER (WHERE "ip" = :ipKey
        AND "createdAt" > :dayAgo) AS "ipDay",
      COUNT(*) FILTER (WHERE "international"
        AND "createdAt" > :hourAgo) AS "internationalHour",
      COUNT(*) FILTER (WHERE "international"
        AND "createdAt" > :dayAgo) AS "internationalDay",
      COUNT(*) FILTER (WHERE "createdAt" > :hourAgo) AS "channelHour",
      COUNT(*) FILTER (WHERE "createdAt" > :dayAgo) AS "channelDay",
      COUNT(*) AS "channelMonth"
    FROM "VerificationCodeSends"
    WHERE "channel" = :channel AND "createdAt" > :monthAgo
    `,
    {
      replacements: {
        target,
        ipKey,
        channel,
        hourAgo: new Date(nowMs - hourMs),
        dayAgo: new Date(nowMs - dayMs),
        monthAgo: new Date(nowMs - monthMs),
      },
      type: QueryTypes.SELECT,
      transaction,
    },
  );
  const c = Object.fromEntries(
    Object.entries(raw).map(([k, v]) => [k, Number(v)]),
  ) as Counts;

  const exceedsScoped = (
    scope: "target" | "ip",
    hour: number,
    day: number,
    limit: SlidingWindowLimit,
  ) =>
    (!liftedSet.has(`${scope}|hour`) && hour >= limit.hour) ||
    (!liftedSet.has(`${scope}|day`) && day >= limit.day);

  if (
    exceedsScoped(
      "target",
      c.targetHour,
      c.targetDay,
      verificationCodeLimits.perTarget,
    )
  ) {
    throw generalBadRequestError(targetLimitMessage(idType));
  }
  if (
    ipKey &&
    exceedsScoped("ip", c.ipHour, c.ipDay, verificationCodeLimits.perIp)
  ) {
    throw generalBadRequestError(verificationCodeIpLimitMessage);
  }
  if (international) {
    await enforceSiteWideLimit({
      scope: "internationalSms",
      hourCount: c.internationalHour,
      dayCount: c.internationalDay,
      monthCount: 0,
      liftedSet,
      heldSlot: intlSlot,
      nowMs,
      transaction,
    });
  }
  await enforceSiteWideLimit({
    scope: channel,
    hourCount: c.channelHour,
    dayCount: c.channelDay,
    monthCount: c.channelMonth,
    liftedSet,
    heldSlot: channelSlot,
    nowMs,
    transaction,
  });

  await db.VerificationCodeSend.create(
    {
      channel,
      international,
      target,
      ip: ipKey,
      createdAt: new Date(nowMs),
    },
    { transaction },
  );
}

function canonicalizeLimitInput(input: VerificationLimitMutationInput): {
  scope: VerificationLimitScope;
  channel: VerificationLimitChannel;
  subject: string;
  window: VerificationLimitWindow;
} {
  const { scope, channel, subject, window } = input;
  if (!isWindowSupportedForScope(scope, window)) {
    throw generalBadRequestError("该配额级别不支持此时间周期。");
  }

  if (scope === "sms" || scope === "internationalSms") {
    if (channel !== "sms") {
      throw generalBadRequestError("渠道与配额级别不匹配。");
    }
    return { scope, channel: "sms", subject: "", window };
  }
  if (scope === "email") {
    if (channel !== "email") {
      throw generalBadRequestError("渠道与配额级别不匹配。");
    }
    return { scope, channel: "email", subject: "", window };
  }
  if (scope === "target") {
    const trimmed = subject.trim();
    if (channel === "sms") {
      if (!isValidPhone(trimmed)) {
        throw generalBadRequestError("请输入有效的手机号码。");
      }
      return {
        scope,
        channel,
        subject: normalizeTarget("phone", trimmed),
        window,
      };
    }
    if (!isValidEmail(trimmed)) {
      throw generalBadRequestError("请输入有效的邮箱地址。");
    }
    return {
      scope,
      channel,
      subject: normalizeTarget("email", trimmed),
      window,
    };
  }

  if (!isValidIpBucket(subject)) {
    throw generalBadRequestError("请输入有效的 IPv4 或 IPv6 地址。");
  }
  return { scope: "ip", channel, subject: normalizeIp(subject)!, window };
}

/**
 * Temporarily lifts a specific verification code limit for the exact duration
 * associated with that limit's window (1 hour, 24 hours, or 30 days), after
 * which it automatically expires and restores enforcement.
 */
export async function liftVerificationCodeLimit({
  input,
  liftedByUserId = null,
  transaction,
  nowMs = Date.now(),
}: {
  input: VerificationLimitMutationInput;
  liftedByUserId?: string | null;
  transaction: Transaction;
  nowMs?: number;
}): Promise<{ expiresAt: Date; subject: string }> {
  const canonical = canonicalizeLimitInput(input);
  const expiresAt = new Date(
    nowMs + verificationLimitWindowMs[canonical.window],
  );
  const where = {
    scope: canonical.scope,
    channel: canonical.channel,
    subject: canonical.subject,
    window: canonical.window,
  };

  const existing = await db.VerificationCodeLimitLift.findOne({
    where,
    transaction,
    lock: transaction.LOCK.UPDATE,
  });
  if (existing) {
    await existing.update({ expiresAt, liftedByUserId }, { transaction });
    return { expiresAt, subject: canonical.subject };
  }

  try {
    await db.VerificationCodeLimitLift.create(
      { ...where, expiresAt, liftedByUserId },
      { transaction },
    );
  } catch (err) {
    if (err instanceof UniqueConstraintError) {
      await db.VerificationCodeLimitLift.update(
        { expiresAt, liftedByUserId },
        { where, transaction },
      );
    } else {
      throw err;
    }
  }
  return { expiresAt, subject: canonical.subject };
}

/**
 * Immediately restores a previously lifted verification code limit before its
 * scheduled expiration time.
 */
export async function restoreVerificationCodeLimit({
  input,
  transaction,
}: {
  input: VerificationLimitMutationInput;
  transaction: Transaction;
}): Promise<void> {
  const canonical = canonicalizeLimitInput(input);
  await db.VerificationCodeLimitLift.destroy({
    where: {
      scope: canonical.scope,
      channel: canonical.channel,
      subject: canonical.subject,
      window: canonical.window,
    },
    transaction,
  });
  if (
    canonical.scope === "sms" ||
    canonical.scope === "internationalSms" ||
    canonical.scope === "email"
  ) {
    lastSiteWideAlertMs.delete(canonical.scope);
  }
}

function isWindowBlocked(usage: VerificationWindowUsage): boolean {
  return usage.liftedUntil === null && usage.count >= usage.limit;
}

function rowPriority(
  hour: VerificationWindowUsage,
  day: VerificationWindowUsage,
): number {
  if (isWindowBlocked(hour) || isWindowBlocked(day)) {
    return 0;
  }
  if (hour.liftedUntil !== null || day.liftedUntil !== null) {
    return 1;
  }
  return 2;
}

type SiteWideCountsRow = {
  smsHour: string;
  smsDay: string;
  smsMonth: string;
  intlHour: string;
  intlDay: string;
  emailHour: string;
  emailDay: string;
  emailMonth: string;
};

type TargetCountsRow = {
  channel: VerificationLimitChannel;
  target: string;
  hourCount: string;
  dayCount: string;
  lastSentAt: Date | string;
};

type IpCountsRow = {
  channel: VerificationLimitChannel;
  ip: string;
  distinctTargets: string;
  hourCount: string;
  dayCount: string;
  lastSentAt: Date | string;
};

async function lookupUsersForTargets(
  smsPhones: string[],
  emails: string[],
  transaction?: Transaction,
): Promise<{
  byPhone: Map<string, TargetLimitUser>;
  byEmail: Map<string, TargetLimitUser>;
}> {
  const byPhone = new Map<string, TargetLimitUser>();
  const byEmail = new Map<string, TargetLimitUser>();
  if (smsPhones.length === 0 && emails.length === 0) {
    return { byPhone, byEmail };
  }

  const orClauses = [
    ...(smsPhones.length > 0 ? [{ phone: { [Op.in]: smsPhones } }] : []),
    ...(emails.length > 0
      ? [
          sequelize.where(sequelize.fn("LOWER", sequelize.col("email")), {
            [Op.in]: emails,
          }),
        ]
      : []),
  ];

  const users = await db.User.findAll({
    where: {
      mergedTo: null,
      [Op.or]: orClauses,
    },
    attributes: ["id", "name", "phone", "email"],
    transaction,
  });

  for (const u of users) {
    const summary: TargetLimitUser = { id: u.id, name: u.name };
    if (u.phone) {
      byPhone.set(u.phone, summary);
    }
    if (u.email) {
      byEmail.set(u.email.toLowerCase(), summary);
    }
  }
  return { byPhone, byEmail };
}

/**
 * Builds a complete snapshot of verification code limit usage and active
 * temporary lifts across site-wide, per-user/target, and per-IP levels.
 */
export async function getVerificationCodeLimitDashboard({
  nowMs = Date.now(),
  transaction,
}: {
  nowMs?: number;
  transaction?: Transaction;
} = {}): Promise<VerificationLimitDashboard> {
  const now = new Date(nowMs);
  const replacements = {
    hourAgo: new Date(nowMs - hourMs),
    dayAgo: new Date(nowMs - dayMs),
    monthAgo: new Date(nowMs - monthMs),
  };

  const [siteRaw] = await sequelize.query<SiteWideCountsRow>(
    `
    SELECT
      COUNT(*) FILTER (WHERE "channel" = 'sms'
        AND "createdAt" > :hourAgo) AS "smsHour",
      COUNT(*) FILTER (WHERE "channel" = 'sms'
        AND "createdAt" > :dayAgo) AS "smsDay",
      COUNT(*) FILTER (WHERE "channel" = 'sms') AS "smsMonth",
      COUNT(*) FILTER (WHERE "channel" = 'sms' AND "international"
        AND "createdAt" > :hourAgo) AS "intlHour",
      COUNT(*) FILTER (WHERE "channel" = 'sms' AND "international"
        AND "createdAt" > :dayAgo) AS "intlDay",
      COUNT(*) FILTER (WHERE "channel" = 'email'
        AND "createdAt" > :hourAgo) AS "emailHour",
      COUNT(*) FILTER (WHERE "channel" = 'email'
        AND "createdAt" > :dayAgo) AS "emailDay",
      COUNT(*) FILTER (WHERE "channel" = 'email') AS "emailMonth"
    FROM "VerificationCodeSends"
    WHERE "createdAt" > :monthAgo
    `,
    { replacements, type: QueryTypes.SELECT, transaction },
  );
  const activeLiftRows = await db.VerificationCodeLimitLift.findAll({
    where: { expiresAt: { [Op.gt]: now } },
    transaction,
  });
  const targetRows = await sequelize.query<TargetCountsRow>(
    `
    SELECT
      "channel",
      "target",
      COUNT(*) FILTER (WHERE "createdAt" > :hourAgo) AS "hourCount",
      COUNT(*) AS "dayCount",
      MAX("createdAt") AS "lastSentAt"
    FROM "VerificationCodeSends"
    WHERE "createdAt" > :dayAgo
    GROUP BY "channel", "target"
    ORDER BY "dayCount" DESC, "hourCount" DESC, "lastSentAt" DESC
    LIMIT 500
    `,
    { replacements, type: QueryTypes.SELECT, transaction },
  );
  const ipRows = await sequelize.query<IpCountsRow>(
    `
    SELECT
      "channel",
      "ip",
      COUNT(DISTINCT "target") AS "distinctTargets",
      COUNT(*) FILTER (WHERE "createdAt" > :hourAgo) AS "hourCount",
      COUNT(*) AS "dayCount",
      MAX("createdAt") AS "lastSentAt"
    FROM "VerificationCodeSends"
    WHERE "ip" IS NOT NULL AND "createdAt" > :dayAgo
    GROUP BY "channel", "ip"
    ORDER BY "dayCount" DESC, "hourCount" DESC, "lastSentAt" DESC
    LIMIT 500
    `,
    { replacements, type: QueryTypes.SELECT, transaction },
  );

  const lifts = new Map<string, string>();
  for (const row of activeLiftRows) {
    lifts.set(
      liftMapKey(
        row.scope as VerificationLimitScope,
        row.channel as VerificationLimitChannel,
        row.subject,
        row.window as VerificationLimitWindow,
      ),
      row.expiresAt.toISOString(),
    );
  }

  const buildWindow = (
    scope: VerificationLimitScope,
    channel: VerificationLimitChannel,
    subject: string,
    window: VerificationLimitWindow,
    count: number,
    limit: number,
  ): VerificationWindowUsage => ({
    count,
    limit,
    liftedUntil: lifts.get(liftMapKey(scope, channel, subject, window)) ?? null,
  });

  const siteWide: SiteWideLimitUsage[] = [
    {
      scope: "sms",
      hour: buildWindow(
        "sms",
        "sms",
        "",
        "hour",
        Number(siteRaw.smsHour),
        verificationCodeLimits.sms.hour,
      ),
      day: buildWindow(
        "sms",
        "sms",
        "",
        "day",
        Number(siteRaw.smsDay),
        verificationCodeLimits.sms.day,
      ),
      month: buildWindow(
        "sms",
        "sms",
        "",
        "month",
        Number(siteRaw.smsMonth),
        verificationCodeLimits.sms.month,
      ),
    },
    {
      scope: "internationalSms",
      hour: buildWindow(
        "internationalSms",
        "sms",
        "",
        "hour",
        Number(siteRaw.intlHour),
        verificationCodeLimits.internationalSms.hour,
      ),
      day: buildWindow(
        "internationalSms",
        "sms",
        "",
        "day",
        Number(siteRaw.intlDay),
        verificationCodeLimits.internationalSms.day,
      ),
      month: null,
    },
    {
      scope: "email",
      hour: buildWindow(
        "email",
        "email",
        "",
        "hour",
        Number(siteRaw.emailHour),
        verificationCodeLimits.email.hour,
      ),
      day: buildWindow(
        "email",
        "email",
        "",
        "day",
        Number(siteRaw.emailDay),
        verificationCodeLimits.email.day,
      ),
      month: buildWindow(
        "email",
        "email",
        "",
        "month",
        Number(siteRaw.emailMonth),
        verificationCodeLimits.email.month,
      ),
    },
  ];

  // Merge active target lifts that have zero sends in the last 24 hours.
  const targetMap = new Map<
    string,
    {
      channel: VerificationLimitChannel;
      target: string;
      hourCount: number;
      dayCount: number;
      lastSentAt: string | null;
    }
  >();
  for (const r of targetRows) {
    targetMap.set(`${r.channel}|${r.target}`, {
      channel: r.channel,
      target: r.target,
      hourCount: Number(r.hourCount),
      dayCount: Number(r.dayCount),
      lastSentAt: new Date(r.lastSentAt).toISOString(),
    });
  }
  for (const r of activeLiftRows) {
    if (r.scope !== "target") continue;
    const channel = r.channel as VerificationLimitChannel;
    const key = `${channel}|${r.subject}`;
    if (!targetMap.has(key)) {
      targetMap.set(key, {
        channel,
        target: r.subject,
        hourCount: 0,
        dayCount: 0,
        lastSentAt: null,
      });
    }
  }

  const smsPhones: string[] = [];
  const emailTargets: string[] = [];
  for (const entry of targetMap.values()) {
    if (entry.channel === "sms") smsPhones.push(entry.target);
    else emailTargets.push(entry.target);
  }
  const { byPhone, byEmail } = await lookupUsersForTargets(
    smsPhones,
    emailTargets,
    transaction,
  );

  const targets: TargetLimitUsage[] = Array.from(targetMap.values()).map(
    (entry) => ({
      channel: entry.channel,
      target: entry.target,
      user:
        entry.channel === "sms"
          ? (byPhone.get(entry.target) ?? null)
          : (byEmail.get(entry.target) ?? null),
      lastSentAt: entry.lastSentAt,
      hour: buildWindow(
        "target",
        entry.channel,
        entry.target,
        "hour",
        entry.hourCount,
        verificationCodeLimits.perTarget.hour,
      ),
      day: buildWindow(
        "target",
        entry.channel,
        entry.target,
        "day",
        entry.dayCount,
        verificationCodeLimits.perTarget.day,
      ),
    }),
  );
  targets.sort((a, b) => {
    const pDiff = rowPriority(a.hour, a.day) - rowPriority(b.hour, b.day);
    if (pDiff !== 0) return pDiff;
    if (b.day.count !== a.day.count) return b.day.count - a.day.count;
    return b.hour.count - a.hour.count;
  });

  // Merge active IP lifts that have zero sends in the last 24 hours.
  const ipMap = new Map<
    string,
    {
      channel: VerificationLimitChannel;
      ip: string;
      distinctTargets: number;
      hourCount: number;
      dayCount: number;
      lastSentAt: string | null;
    }
  >();
  for (const r of ipRows) {
    ipMap.set(`${r.channel}|${r.ip}`, {
      channel: r.channel,
      ip: r.ip,
      distinctTargets: Number(r.distinctTargets),
      hourCount: Number(r.hourCount),
      dayCount: Number(r.dayCount),
      lastSentAt: new Date(r.lastSentAt).toISOString(),
    });
  }
  for (const r of activeLiftRows) {
    if (r.scope !== "ip") continue;
    const channel = r.channel as VerificationLimitChannel;
    const key = `${channel}|${r.subject}`;
    if (!ipMap.has(key)) {
      ipMap.set(key, {
        channel,
        ip: r.subject,
        distinctTargets: 0,
        hourCount: 0,
        dayCount: 0,
        lastSentAt: null,
      });
    }
  }

  const ips: IpLimitUsage[] = Array.from(ipMap.values()).map((entry) => ({
    channel: entry.channel,
    ip: entry.ip,
    distinctTargets: entry.distinctTargets,
    lastSentAt: entry.lastSentAt,
    hour: buildWindow(
      "ip",
      entry.channel,
      entry.ip,
      "hour",
      entry.hourCount,
      verificationCodeLimits.perIp.hour,
    ),
    day: buildWindow(
      "ip",
      entry.channel,
      entry.ip,
      "day",
      entry.dayCount,
      verificationCodeLimits.perIp.day,
    ),
  }));
  ips.sort((a, b) => {
    const pDiff = rowPriority(a.hour, a.day) - rowPriority(b.hour, b.day);
    if (pDiff !== 0) return pDiff;
    if (b.day.count !== a.day.count) return b.day.count - a.day.count;
    return b.hour.count - a.hour.count;
  });

  return {
    generatedAt: now.toISOString(),
    siteWide,
    targets,
    ips,
  };
}
