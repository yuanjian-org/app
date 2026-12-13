import { Op, QueryTypes, Transaction } from "sequelize";
import db from "./database/db";
import sequelize from "./database/sequelize";
import { generalBadRequestError } from "./errors";
import { normalizeIp } from "./ip";
import { notifyRolesIgnoreError } from "./notify";
import getBaseUrl from "../shared/getBaseUrl";
import { IdType } from "../shared/IdType";
import { chinaPhonePrefix } from "../shared/strings/chinaPhonePrefix";
import {
  LimitChannel,
  LimitScope,
  LimitWindow,
  SiteWideLimitScope,
  VerificationLimitKey,
  VerificationLimitUsage,
  WindowUsage,
  zVerificationLimitKey,
} from "../shared/VerificationCodeLimit";

type SlidingWindowLimit = {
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

export const verificationCodeTooFrequentMessage =
  "验证码发送过于频繁，请稍后再试。";
export const verificationCodeIpLimitMessage =
  "您所在网络的验证码请求过多，请稍后再试。";

export function targetLimitMessage(idType: IdType): string {
  const label = idType === "phone" ? "手机号" : "邮箱";
  return `该${label}的验证码发送次数已达上限，请稍后再试。`;
}

export type SiteWideScope = SiteWideLimitScope;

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
const monthMs = 30 * dayMs;
const alertIntervalMs = hourMs;

const windowDurationsMs: Record<LimitWindow, number> = {
  hour: hourMs,
  day: dayMs,
  month: monthMs,
};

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

/**
 * Enforces a site-wide limit without blocking or overshooting. When fewer than
 * maxConcurrentSends[scope] sends remain before the ceiling, this transaction
 * locks (maxConcurrentSends[scope] - remaining) additional slots so committed
 * plus in-flight sends can never exceed the ceiling.
 */
async function enforceSiteWideLimit({
  scope,
  hourCount,
  dayCount,
  monthCount,
  isLifted,
  heldSlot,
  nowMs,
  transaction,
}: {
  scope: SiteWideScope;
  hourCount: number;
  dayCount: number;
  monthCount: number;
  isLifted: (scope: LimitScope, window: LimitWindow) => boolean;
  heldSlot: number;
  nowMs: number;
  transaction: Transaction;
}): Promise<void> {
  const limit: SlidingWindowLimit = verificationCodeLimits[scope];
  const remaining = Math.min(
    isLifted(scope, "hour") ? Infinity : limit.hour - hourCount,
    isLifted(scope, "day") ? Infinity : limit.day - dayCount,
    limit.month !== undefined && !isLifted(scope, "month")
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
 * Checks all verification code send limits (skipping any non-expired temporary
 * admin lifts) and, if none is exceeded, records the send in the caller's
 * transaction. Must be called after input validation and the 30-second cooldown
 * and before dispatching the SMS or email.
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
  const channel: LimitChannel = idType === "phone" ? "sms" : "email";
  const international = idType === "phone" && isInternationalPhone(id);
  const target = normalizeTarget(idType, id);
  const ipKey = normalizeIp(ip) ?? null;

  await acquireVerificationCodeSendLocks({ idType, id, ip, transaction });
  const channelSlot = await acquireInflightSlot(channel, transaction);
  const intlSlot = international
    ? await acquireInflightSlot("internationalSms", transaction)
    : -1;

  const liftRows = await db.VerificationCodeLimitLift.findAll({
    attributes: ["scope", "window"],
    where: {
      channel,
      expiresAt: { [Op.gt]: new Date(nowMs) },
      [Op.or]: [
        { scope: channel, subject: "" },
        ...(international
          ? [{ scope: "internationalSms" as const, subject: "" }]
          : []),
        { scope: "target" as const, subject: target },
        ...(ipKey ? [{ scope: "ip" as const, subject: ipKey }] : []),
      ],
    },
    transaction,
  });
  const isLifted = (scope: LimitScope, window: LimitWindow) =>
    liftRows.some((r) => r.scope === scope && r.window === window);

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

  const exceeds = (
    scope: "target" | "ip",
    hour: number,
    day: number,
    limit: SlidingWindowLimit,
  ) =>
    (!isLifted(scope, "hour") && hour >= limit.hour) ||
    (!isLifted(scope, "day") && day >= limit.day);

  if (
    exceeds(
      "target",
      c.targetHour,
      c.targetDay,
      verificationCodeLimits.perTarget,
    )
  ) {
    throw generalBadRequestError(targetLimitMessage(idType));
  }
  if (ipKey && exceeds("ip", c.ipHour, c.ipDay, verificationCodeLimits.perIp)) {
    throw generalBadRequestError(verificationCodeIpLimitMessage);
  }
  if (international) {
    await enforceSiteWideLimit({
      scope: "internationalSms",
      hourCount: c.internationalHour,
      dayCount: c.internationalDay,
      monthCount: 0,
      isLifted,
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
    isLifted,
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

type LiftRowKey = {
  scope: LimitScope;
  channel: LimitChannel;
  subject: string;
  window: LimitWindow;
};

function toLiftRowKey(key: VerificationLimitKey): LiftRowKey {
  switch (key.scope) {
    case "sms":
    case "internationalSms":
      return {
        scope: key.scope,
        channel: "sms",
        subject: "",
        window: key.window,
      };
    case "email":
      return {
        scope: "email",
        channel: "email",
        subject: "",
        window: key.window,
      };
    case "target":
    case "ip":
      return {
        scope: key.scope,
        channel: key.channel,
        subject: key.subject,
        window: key.window,
      };
  }
}

/**
 * Temporarily lifts a limit for its window duration (1h, 24h, or 30d), or
 * immediately restores it when `lifted` is false.
 */
export async function setVerificationCodeLimitLift({
  key,
  lifted,
  nowMs = Date.now(),
  transaction,
}: {
  key: VerificationLimitKey;
  lifted: boolean;
  nowMs?: number;
  transaction?: Transaction;
}): Promise<void> {
  const parsed = zVerificationLimitKey.safeParse(key);
  if (!parsed.success) {
    throw generalBadRequestError("无效的配额项。");
  }
  const validKey = parsed.data;
  const rowKey = toLiftRowKey(validKey);
  if (lifted) {
    const expiresAt = new Date(nowMs + windowDurationsMs[validKey.window]);
    await db.VerificationCodeLimitLift.upsert(
      { ...rowKey, expiresAt },
      { transaction },
    );
  } else {
    await db.VerificationCodeLimitLift.destroy({
      where: rowKey,
      transaction,
    });
    if (
      validKey.scope === "sms" ||
      validKey.scope === "internationalSms" ||
      validKey.scope === "email"
    ) {
      lastSiteWideAlertMs.delete(validKey.scope);
    }
  }
}

/**
 * Returns current usage and active temporary lifts across site-wide,
 * per-user/target, and per-IP verification code limits.
 */
export async function getVerificationCodeLimitUsage({
  nowMs = Date.now(),
  transaction,
}: {
  nowMs?: number;
  transaction?: Transaction;
} = {}): Promise<VerificationLimitUsage> {
  const replacements = {
    hourAgo: new Date(nowMs - hourMs),
    dayAgo: new Date(nowMs - dayMs),
    monthAgo: new Date(nowMs - monthMs),
  };

  const liftRows = await db.VerificationCodeLimitLift.findAll({
    where: { expiresAt: { [Op.gt]: new Date(nowMs) } },
    transaction,
  });

  const [site] = await sequelize.query<Record<string, string>>(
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

  const targetRows = await sequelize.query<{
    channel: LimitChannel;
    target: string;
    hourCount: string;
    dayCount: string;
  }>(
    `
    SELECT
      "channel",
      "target",
      COUNT(*) FILTER (WHERE "createdAt" > :hourAgo) AS "hourCount",
      COUNT(*) AS "dayCount"
    FROM "VerificationCodeSends"
    WHERE "createdAt" > :dayAgo
    GROUP BY "channel", "target"
    ORDER BY "dayCount" DESC, "hourCount" DESC
    LIMIT 200
    `,
    { replacements, type: QueryTypes.SELECT, transaction },
  );

  const ipRows = await sequelize.query<{
    channel: LimitChannel;
    ip: string;
    hourCount: string;
    dayCount: string;
  }>(
    `
    SELECT
      "channel",
      "ip",
      COUNT(*) FILTER (WHERE "createdAt" > :hourAgo) AS "hourCount",
      COUNT(*) AS "dayCount"
    FROM "VerificationCodeSends"
    WHERE "ip" IS NOT NULL AND "createdAt" > :dayAgo
    GROUP BY "channel", "ip"
    ORDER BY "dayCount" DESC, "hourCount" DESC
    LIMIT 200
    `,
    { replacements, type: QueryTypes.SELECT, transaction },
  );

  const targetsList = targetRows.map((r) => ({
    channel: r.channel,
    target: r.target,
    hour: Number(r.hourCount),
    day: Number(r.dayCount),
  }));
  const ipsList = ipRows.map((r) => ({
    channel: r.channel,
    ip: r.ip,
    hour: Number(r.hourCount),
    day: Number(r.dayCount),
  }));

  for (const r of liftRows) {
    if (
      r.scope === "target" &&
      !targetsList.some(
        (t) => t.channel === r.channel && t.target === r.subject,
      )
    ) {
      targetsList.push({
        channel: r.channel,
        target: r.subject,
        hour: 0,
        day: 0,
      });
    } else if (
      r.scope === "ip" &&
      !ipsList.some((x) => x.channel === r.channel && x.ip === r.subject)
    ) {
      ipsList.push({ channel: r.channel, ip: r.subject, hour: 0, day: 0 });
    }
  }

  const phones = targetsList
    .filter((t) => t.channel === "sms")
    .map((t) => t.target);
  const emails = targetsList
    .filter((t) => t.channel === "email")
    .map((t) => t.target);
  const matchedUsers: {
    id: string;
    name: string | null;
    phone: string | null;
    email: string | null;
  }[] =
    phones.length === 0 && emails.length === 0
      ? []
      : await db.User.findAll({
          attributes: ["id", "name", "phone", "email"],
          where: {
            mergedTo: null,
            [Op.or]: [
              ...(phones.length > 0 ? [{ phone: { [Op.in]: phones } }] : []),
              ...(emails.length > 0
                ? [
                    sequelize.where(
                      sequelize.fn("LOWER", sequelize.col("email")),
                      { [Op.in]: emails },
                    ),
                  ]
                : []),
            ],
          },
          transaction,
        });

  const findUser = (channel: LimitChannel, target: string) =>
    channel === "sms"
      ? matchedUsers.find((u) => u.phone === target)
      : matchedUsers.find((u) => u.email?.toLowerCase() === target);

  const findLiftedUntil = (key: VerificationLimitKey): string | null => {
    const k = toLiftRowKey(key);
    const match = liftRows.find(
      (r) =>
        r.scope === k.scope &&
        r.channel === k.channel &&
        r.subject === k.subject &&
        r.window === k.window,
    );
    return match ? match.expiresAt.toISOString() : null;
  };

  const win = (
    key: VerificationLimitKey,
    count: number,
    limit: number,
  ): WindowUsage => ({
    key,
    count,
    limit,
    liftedUntil: findLiftedUntil(key),
  });
  const rank = (row: { hour: WindowUsage; day: WindowUsage }) =>
    (!row.hour.liftedUntil && row.hour.count >= row.hour.limit) ||
    (!row.day.liftedUntil && row.day.count >= row.day.limit)
      ? 0
      : row.hour.liftedUntil || row.day.liftedUntil
        ? 1
        : 2;
  const sortRows = <T extends { hour: WindowUsage; day: WindowUsage }>(
    rows: T[],
  ) =>
    rows.sort(
      (a, b) =>
        rank(a) - rank(b) ||
        b.day.count - a.day.count ||
        b.hour.count - a.hour.count,
    );

  const L = verificationCodeLimits;
  return {
    siteWide: [
      {
        scope: "sms",
        hour: win(
          { scope: "sms", window: "hour" },
          Number(site.smsHour),
          L.sms.hour,
        ),
        day: win(
          { scope: "sms", window: "day" },
          Number(site.smsDay),
          L.sms.day,
        ),
        month: win(
          { scope: "sms", window: "month" },
          Number(site.smsMonth),
          L.sms.month,
        ),
      },
      {
        scope: "internationalSms",
        hour: win(
          { scope: "internationalSms", window: "hour" },
          Number(site.intlHour),
          L.internationalSms.hour,
        ),
        day: win(
          { scope: "internationalSms", window: "day" },
          Number(site.intlDay),
          L.internationalSms.day,
        ),
        month: null,
      },
      {
        scope: "email",
        hour: win(
          { scope: "email", window: "hour" },
          Number(site.emailHour),
          L.email.hour,
        ),
        day: win(
          { scope: "email", window: "day" },
          Number(site.emailDay),
          L.email.day,
        ),
        month: win(
          { scope: "email", window: "month" },
          Number(site.emailMonth),
          L.email.month,
        ),
      },
    ],
    targets: sortRows(
      targetsList.map((t) => {
        const u = findUser(t.channel, t.target);
        return {
          channel: t.channel,
          target: t.target,
          userId: u?.id ?? null,
          userName: u?.name ?? null,
          hour: win(
            {
              scope: "target",
              channel: t.channel,
              subject: t.target,
              window: "hour",
            },
            t.hour,
            L.perTarget.hour,
          ),
          day: win(
            {
              scope: "target",
              channel: t.channel,
              subject: t.target,
              window: "day",
            },
            t.day,
            L.perTarget.day,
          ),
        };
      }),
    ),
    ips: sortRows(
      ipsList.map((r) => ({
        channel: r.channel,
        ip: r.ip,
        hour: win(
          { scope: "ip", channel: r.channel, subject: r.ip, window: "hour" },
          r.hour,
          L.perIp.hour,
        ),
        day: win(
          { scope: "ip", channel: r.channel, subject: r.ip, window: "day" },
          r.day,
          L.perIp.day,
        ),
      })),
    ),
  };
}
