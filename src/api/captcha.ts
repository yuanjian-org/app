import crypto from "crypto";
import net from "net";
import { Op, Transaction, UniqueConstraintError } from "sequelize";
import db from "./database/db";
import sequelize from "./database/sequelize";
import { generalBadRequestError, internalServerError } from "./errors";
import { IdType } from "shared/IdType";
import {
  CaptchaChallenge,
  CaptchaScope,
  authTooFrequentMessage,
  captchaInvalidMessage,
  captchaRequiredMessage,
  countLeadingZeroBits,
  maxTargetIdLength,
} from "shared/captcha";

export { authTooFrequentMessage, maxTargetIdLength };
/**
 * Failures within the window before CAPTCHA is required. This intentionally
 * applies to the client IP as well as the target ID: one failure behind a
 * shared NAT requires CAPTCHA for everyone on that IP for the window. This is
 * acceptable because the client solves it automatically and invisibly.
 */
export const authCaptchaThreshold = 1;
export const otpSendCaptchaThreshold = 2;
export const captchaEscalationThreshold = 3;
export const authAccountLockoutThreshold = 10;
/**
 * Hard cap on auth failures per (bucketed) IP per window, after which password
 * login is rejected regardless of CAPTCHA, to bound credential stuffing across
 * many accounts. High enough to tolerate typos from many users behind a shared
 * NAT. Only failures recorded after CAPTCHA enforcement count toward it.
 */
export const authIpHardLimit = 100;
export const captchaWindowMs = 15 * 60 * 1000;
export const captchaChallengeTtlMs = 5 * 60 * 1000;
export const baseCaptchaDifficulty = 15;
export const escalatedCaptchaDifficulty = 17;
/**
 * Upper bound for progressive difficulty (about 262k expected hashes, i.e.
 * roughly 0.5-2 seconds for the in-browser solver on typical devices).
 * Proof-of-Work is a cost multiplier for scripted attackers, not a human
 * check: native code solves even this ceiling quickly. Per-account lockout
 * (authAccountLockoutThreshold) remains the hard limit on password guessing.
 */
export const maxCaptchaDifficulty = 18;
const maxIpLength = 128;

export type CaptchaCheckContext = {
  scope: CaptchaScope;
  ip?: string;
  idType?: IdType;
  id?: string;
  transaction?: Transaction;
  nowMs?: number;
  /**
   * Reject outright once the IP reaches authIpHardLimit. Only password login
   * sets this: credential stuffing is a password threat, while OTP login and
   * password reset are already bounded per OTP and by send limits.
   */
  enforceIpHardLimit?: boolean;
};

function getCaptchaSecret(): string {
  const secret = process.env.NEXTAUTH_SECRET;
  if (!secret) {
    throw internalServerError("NEXTAUTH_SECRET 未配置。");
  }
  return `yuanjian-login-captcha-v1:${secret}`;
}

/**
 * Expands an IPv6 address (without zone ID) into 8 hextets, or returns
 * undefined if it cannot be parsed.
 */
function expandIpv6(addr: string): number[] | undefined {
  let text = addr;
  const tail: number[] = [];
  const lastColon = text.lastIndexOf(":");
  const maybeV4 = text.slice(lastColon + 1);
  if (net.isIPv4(maybeV4)) {
    const o = maybeV4.split(".").map(Number);
    tail.push((o[0] << 8) | o[1], (o[2] << 8) | o[3]);
    text = text.slice(0, lastColon + 1) + "0";
  }
  const halves = text.split("::");
  if (halves.length > 2) {
    return undefined;
  }
  const parse = (h: string) =>
    h === "" ? [] : h.split(":").map((x) => parseInt(x, 16));
  const head = parse(halves[0]);
  const rest = halves.length === 2 ? parse(halves[1]) : [];
  if (tail.length > 0) {
    // Replace the "0" placeholder with the two IPv4-derived hextets.
    (halves.length === 2 ? rest : head).pop();
  }
  const fill = 8 - head.length - rest.length - tail.length;
  if (fill < 0 || (halves.length === 1 && fill !== 0)) {
    return undefined;
  }
  const out = [...head, ...new Array<number>(fill).fill(0), ...rest, ...tail];
  return out.every((x) => Number.isInteger(x) && x >= 0 && x <= 0xffff)
    ? out
    : undefined;
}

/**
 * Canonicalizes a client IP into a rate-limiting bucket. IPv4-mapped IPv6
 * addresses collapse to plain IPv4, and IPv6 addresses are bucketed by /64
 * because a single client typically controls an entire /64 prefix and could
 * otherwise rotate addresses for fresh counters.
 */
export function normalizeIp(ip: string | undefined): string | undefined {
  const trimmed = ip?.trim();
  if (!trimmed || trimmed.length > maxIpLength) {
    return undefined;
  }
  const addr = trimmed.split("%")[0].toLowerCase();
  if (net.isIPv4(addr)) {
    return addr;
  }
  if (!net.isIPv6(addr)) {
    return trimmed;
  }
  const hextets = expandIpv6(addr);
  if (!hextets) {
    return trimmed;
  }
  const isV4Mapped =
    hextets.slice(0, 5).every((x) => x === 0) && hextets[5] === 0xffff;
  if (isV4Mapped) {
    return [
      hextets[6] >> 8,
      hextets[6] & 0xff,
      hextets[7] >> 8,
      hextets[7] & 0xff,
    ].join(".");
  }
  const prefix = hextets
    .slice(0, 4)
    .map((x) => x.toString(16))
    .join(":");
  return `${prefix}::/64`;
}

function normalizeTargetId(idType: IdType, id: string): string | undefined {
  const trimmed = id.trim();
  if (!trimmed || trimmed.length > maxTargetIdLength) {
    return undefined;
  }
  return idType === "email" ? trimmed.toLowerCase() : trimmed;
}

function buildAuthKeys(params: {
  ip?: string;
  idType?: IdType;
  id?: string;
}): string[] {
  const keys: string[] = [];
  const cleanIp = normalizeIp(params.ip);
  if (cleanIp) {
    keys.push(`auth:ip:${cleanIp}`);
  }
  if (params.idType && params.id) {
    const cleanId = normalizeTargetId(params.idType, params.id);
    if (cleanId) {
      keys.push(`auth:id:${params.idType}:${cleanId}`);
    }
  }
  return keys;
}

function buildPasswordLockoutKey(
  idType: IdType,
  id: string,
): string | undefined {
  const cleanId = normalizeTargetId(idType, id);
  return cleanId ? `pwd-lockout:id:${idType}:${cleanId}` : undefined;
}

function buildOtpSendKeys(params: {
  ip?: string;
  idType?: IdType;
  id?: string;
}): string[] {
  const keys: string[] = [];
  const cleanIp = normalizeIp(params.ip);
  if (cleanIp) {
    keys.push(`otp-send:ip:${cleanIp}`);
  }
  if (params.idType && params.id) {
    const cleanId = normalizeTargetId(params.idType, params.id);
    if (cleanId) {
      keys.push(`otp-send:id:${params.idType}:${cleanId}`);
    }
  }
  return keys;
}

async function incrementAttemptKeys(
  keys: string[],
  options?: { transaction?: Transaction; nowMs?: number },
): Promise<void> {
  if (keys.length === 0) {
    return;
  }
  const nowMs = options?.nowMs ?? Date.now();
  const now = new Date(nowMs);
  const windowCutoff = new Date(nowMs - captchaWindowMs);

  for (const key of keys) {
    await sequelize.query(
      `
      INSERT INTO "LoginAttempts" (
        "key", "count", "windowStartedAt", "createdAt", "updatedAt"
      )
      VALUES (:key, 1, :now, :now, :now)
      ON CONFLICT ("key") DO UPDATE
      SET
        "count" = CASE
          WHEN "LoginAttempts"."windowStartedAt" <= :windowCutoff THEN 1
          ELSE "LoginAttempts"."count" + 1
        END,
        "windowStartedAt" = CASE
          WHEN "LoginAttempts"."windowStartedAt" <= :windowCutoff THEN :now
          ELSE "LoginAttempts"."windowStartedAt"
        END,
        "updatedAt" = :now;
      `,
      {
        replacements: { key, now, windowCutoff },
        transaction: options?.transaction,
      },
    );
  }
}

export async function recordAuthFailure(params: {
  ip?: string;
  idType?: IdType;
  id?: string;
  transaction?: Transaction;
  nowMs?: number;
}): Promise<void> {
  const keys = buildAuthKeys(params);
  await incrementAttemptKeys(keys, {
    transaction: params.transaction,
    nowMs: params.nowMs,
  });
}

export async function recordOtpSendAttempt(params: {
  ip?: string;
  idType: IdType;
  id: string;
  transaction?: Transaction;
  nowMs?: number;
}): Promise<void> {
  const keys = buildOtpSendKeys(params);
  await incrementAttemptKeys(keys, {
    transaction: params.transaction,
    nowMs: params.nowMs,
  });
}

/**
 * Clears target-account failure and password-lockout tracking after successful
 * authentication. Client IP counts are intentionally not cleared so an attacker
 * cannot reset IP-level credential-stuffing protection via their own account.
 */
export async function clearTargetAuthFailures(
  idType: IdType,
  id: string,
  transaction?: Transaction,
): Promise<void> {
  const cleanId = normalizeTargetId(idType, id);
  if (!cleanId) {
    return;
  }
  await db.LoginAttempt.destroy({
    where: {
      key: {
        [Op.in]: [
          `auth:id:${idType}:${cleanId}`,
          `pwd-lockout:id:${idType}:${cleanId}`,
        ],
      },
    },
    transaction,
  });
}

export const otpSendTooFrequentMessage = "验证码发送过于频繁，请稍后再试。";

/**
 * Takes non-blocking transaction-scoped advisory locks for the IP and target
 * OTP-send keys. Concurrent requests sharing either key fail fast instead of
 * waiting, so a burst cannot pin pooled DB connections while the lock holder
 * performs further queries or the outbound SMS/email call. This matches the
 * send cooldown, which already rejects a second send from the same IP or to
 * the same target.
 */
export async function acquireOtpSendLocks(params: {
  ip?: string;
  idType: IdType;
  id: string;
  transaction: Transaction;
}): Promise<void> {
  const lockKeys = [...new Set(buildOtpSendKeys(params))].sort();
  for (const key of lockKeys) {
    const [rows] = (await sequelize.query(
      `SELECT pg_try_advisory_xact_lock(
        hashtext('yuanjian-otp-send'),
        hashtext(:key)
      ) AS "locked";`,
      {
        replacements: { key },
        transaction: params.transaction,
      },
    )) as [Array<{ locked: boolean }>, unknown];
    if (!rows[0]?.locked) {
      throw generalBadRequestError(otpSendTooFrequentMessage);
    }
  }
}

export async function reservePasswordLockoutSlot(params: {
  idType: IdType;
  id: string;
  captchaVerified: boolean;
  nowMs?: number;
}): Promise<{ attemptCount: number; lockedOut: boolean }> {
  const lockoutKey = buildPasswordLockoutKey(params.idType, params.id);
  if (!lockoutKey) {
    return { attemptCount: 0, lockedOut: false };
  }
  const nowMs = params.nowMs ?? Date.now();
  const now = new Date(nowMs);
  const windowCutoff = new Date(nowMs - captchaWindowMs);
  const allowIncrement = params.captchaVerified ? 1 : 0;

  const [rows] = (await sequelize.query(
    `
    INSERT INTO "LoginAttempts" (
      "key", "count", "windowStartedAt", "createdAt", "updatedAt"
    )
    VALUES (:key, 1, :now, :now, :now)
    ON CONFLICT ("key") DO UPDATE
    SET
      "count" = CASE
        WHEN "LoginAttempts"."windowStartedAt" <= :windowCutoff THEN 1
        ELSE "LoginAttempts"."count" + 1
      END,
      "windowStartedAt" = CASE
        WHEN "LoginAttempts"."windowStartedAt" <= :windowCutoff THEN :now
        ELSE "LoginAttempts"."windowStartedAt"
      END,
      "updatedAt" = :now
    WHERE
      :allowIncrement = 1
      OR "LoginAttempts"."windowStartedAt" <= :windowCutoff
      OR "LoginAttempts"."count" < :authCaptchaThreshold
    RETURNING "count";
    `,
    {
      replacements: {
        key: lockoutKey,
        now,
        windowCutoff,
        allowIncrement,
        authCaptchaThreshold,
      },
    },
  )) as [Array<{ count: number }>, unknown];

  if (rows.length === 0) {
    throw generalBadRequestError(captchaRequiredMessage);
  }
  const attemptCount = Number(rows[0].count);
  return {
    attemptCount,
    lockedOut: attemptCount > authAccountLockoutThreshold,
  };
}

export async function getCaptchaRequirement(ctx: CaptchaCheckContext): Promise<{
  required: boolean;
  difficulty: number;
  targetPasswordFailures: number;
  ipAuthCount: number;
}> {
  const nowMs = ctx.nowMs ?? Date.now();
  const windowStartCutoff = new Date(nowMs - captchaWindowMs);

  const authKeys = buildAuthKeys(ctx);
  const otpKeys = ctx.scope === "otp-send" ? buildOtpSendKeys(ctx) : [];
  const lockoutKey =
    ctx.scope === "auth" && ctx.idType && ctx.id
      ? buildPasswordLockoutKey(ctx.idType, ctx.id)
      : undefined;
  const allKeys = [
    ...authKeys,
    ...otpKeys,
    ...(lockoutKey ? [lockoutKey] : []),
  ];

  if (allKeys.length === 0) {
    return {
      required: false,
      difficulty: baseCaptchaDifficulty,
      targetPasswordFailures: 0,
      ipAuthCount: 0,
    };
  }

  const rows = await db.LoginAttempt.findAll({
    where: {
      key: { [Op.in]: allKeys },
      windowStartedAt: { [Op.gt]: windowStartCutoff },
    },
    attributes: ["key", "count"],
    transaction: ctx.transaction,
  });

  let ipAuthCount = 0;
  let targetAuthCount = 0;
  let maxOtpCount = 0;
  let targetPasswordFailures = 0;
  for (const row of rows) {
    if (row.key.startsWith("otp-send:")) {
      maxOtpCount = Math.max(maxOtpCount, row.count);
    } else if (row.key.startsWith("pwd-lockout:")) {
      targetPasswordFailures = row.count;
    } else if (row.key.startsWith("auth:ip:")) {
      ipAuthCount = row.count;
    } else {
      targetAuthCount = row.count;
    }
  }

  const maxAuthCount = Math.max(ipAuthCount, targetAuthCount);
  const targetCount =
    ctx.scope === "auth"
      ? Math.max(targetAuthCount, targetPasswordFailures)
      : targetAuthCount;
  const required =
    ctx.scope === "otp-send"
      ? maxOtpCount >= otpSendCaptchaThreshold ||
        maxAuthCount >= authCaptchaThreshold
      : Math.max(ipAuthCount, targetCount) >= authCaptchaThreshold;

  // Difficulty escalates progressively only with failures against the target
  // ID. IP-driven escalation is capped at escalatedCaptchaDifficulty so users
  // behind a busy shared NAT (campus, office, CGNAT) are not pushed to the
  // ceiling by other people's typos. OTP send counts (mostly successful
  // sends) never raise difficulty; the send cooldown already throttles them.
  const difficulty = Math.max(
    Math.min(escalatedCaptchaDifficulty, computeCaptchaDifficulty(ipAuthCount)),
    computeCaptchaDifficulty(targetCount),
  );

  return { required, difficulty, targetPasswordFailures, ipAuthCount };
}

/**
 * Base difficulty below the escalation threshold, then escalated difficulty
 * plus one bit per doubling of the failure count, capped at
 * maxCaptchaDifficulty. E.g. 2 → 15, 3 → 17, 6+ → 18.
 */
export function computeCaptchaDifficulty(peakCount: number): number {
  if (peakCount < captchaEscalationThreshold) {
    return baseCaptchaDifficulty;
  }
  const doublings = Math.floor(
    Math.log2(peakCount / captchaEscalationThreshold),
  );
  return Math.min(maxCaptchaDifficulty, escalatedCaptchaDifficulty + doublings);
}

function signChallengePayload(payload: string): string {
  return crypto
    .createHmac("sha256", getCaptchaSecret())
    .update(payload)
    .digest("base64url");
}

export function createCaptchaChallenge(
  difficulty: number = baseCaptchaDifficulty,
  nowMs: number = Date.now(),
): CaptchaChallenge {
  const challengeId = crypto.randomUUID();
  const salt = crypto.randomBytes(16).toString("hex");
  const issuedAt = Math.floor(nowMs);
  const expiresAt = issuedAt + captchaChallengeTtlMs;
  const payload = [challengeId, salt, difficulty, issuedAt, expiresAt].join(
    ".",
  );
  const signature = signChallengePayload(payload);

  return {
    challengeToken: `${payload}.${signature}`,
    salt,
    difficulty,
    expiresAt,
  };
}

export async function verifyAndConsumeCaptchaToken(
  captchaToken: unknown,
  options?: {
    minDifficulty?: number;
    nowMs?: number;
    transaction?: Transaction;
  },
): Promise<void> {
  if (typeof captchaToken !== "string" || captchaToken.trim().length === 0) {
    throw generalBadRequestError(captchaRequiredMessage);
  }
  if (captchaToken.length > 512) {
    throw generalBadRequestError(captchaInvalidMessage);
  }

  const parts = captchaToken.split(".");
  if (parts.length !== 7) {
    throw generalBadRequestError(captchaInvalidMessage);
  }

  const [
    challengeId,
    salt,
    difficultyStr,
    issuedAtStr,
    expiresAtStr,
    signature,
    nonce,
  ] = parts;

  if (
    !/^[0-9a-f-]{36}$/i.test(challengeId) ||
    !/^[0-9a-f]{32}$/.test(salt) ||
    !/^\d{1,2}$/.test(difficultyStr) ||
    !/^\d{1,15}$/.test(issuedAtStr) ||
    !/^\d{1,15}$/.test(expiresAtStr) ||
    !/^[A-Za-z0-9_-]{43}$/.test(signature) ||
    !/^\d{1,20}$/.test(nonce)
  ) {
    throw generalBadRequestError(captchaInvalidMessage);
  }

  const difficulty = Number(difficultyStr);
  const minDifficulty = options?.minDifficulty ?? baseCaptchaDifficulty;
  if (difficulty < minDifficulty || difficulty > maxCaptchaDifficulty) {
    throw generalBadRequestError(captchaInvalidMessage);
  }

  const payload = [
    challengeId,
    salt,
    difficultyStr,
    issuedAtStr,
    expiresAtStr,
  ].join(".");
  const expectedSignature = signChallengePayload(payload);
  const sigBuf = Buffer.from(signature);
  const expectedBuf = Buffer.from(expectedSignature);
  if (
    sigBuf.length !== expectedBuf.length ||
    !crypto.timingSafeEqual(sigBuf, expectedBuf)
  ) {
    throw generalBadRequestError(captchaInvalidMessage);
  }

  const nowMs = options?.nowMs ?? Date.now();
  const issuedAt = Number(issuedAtStr);
  const expiresAt = Number(expiresAtStr);
  if (nowMs > expiresAt || issuedAt > nowMs + 5000) {
    throw generalBadRequestError(captchaInvalidMessage);
  }

  const digest = crypto
    .createHash("sha256")
    .update(`${salt}:${nonce}`)
    .digest();
  if (countLeadingZeroBits(digest) < difficulty) {
    throw generalBadRequestError(captchaInvalidMessage);
  }

  try {
    // Use the caller's transaction (if any) so the insert does not need a
    // second pooled connection, and so a rolled-back request (e.g. a failed
    // SMS send) does not burn the user's CAPTCHA token.
    await db.UsedCaptchaChallenge.create(
      { challengeId, expiresAt: new Date(expiresAt) },
      { transaction: options?.transaction },
    );
  } catch (err) {
    if (err instanceof UniqueConstraintError) {
      throw generalBadRequestError(captchaInvalidMessage);
    }
    throw err;
  }
}

function hasNonEmptyCaptchaToken(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

export async function enforceCaptchaIfRequired(
  ctx: CaptchaCheckContext,
  captchaToken: unknown,
): Promise<{
  captchaVerified: boolean;
  targetPasswordFailures: number;
}> {
  const requirement = await getCaptchaRequirement(ctx);
  // Checked before the token so a solved CAPTCHA cannot bypass the cap.
  if (ctx.enforceIpHardLimit && requirement.ipAuthCount >= authIpHardLimit) {
    throw generalBadRequestError(authTooFrequentMessage);
  }
  const shouldVerify =
    requirement.required || hasNonEmptyCaptchaToken(captchaToken);
  if (shouldVerify) {
    await verifyAndConsumeCaptchaToken(captchaToken, {
      minDifficulty: requirement.difficulty,
      nowMs: ctx.nowMs,
      transaction: ctx.transaction,
    });
  }
  return {
    captchaVerified: shouldVerify,
    targetPasswordFailures: requirement.targetPasswordFailures,
  };
}

type UnverifiedQueueEntry = {
  tail: Promise<void>;
  activeCount: number;
};

const unverifiedAuthQueues = new Map<string, UnverifiedQueueEntry>();
const maxUnverifiedQueueDepth = 4;

/**
 * Serializes concurrent unverified (zero-CAPTCHA) auth attempts per normalized
 * IP and target identifier so a parallel burst from a clean IP cannot test
 * multiple passwords or OTPs before the first failure activates CAPTCHA, while
 * allowing legitimate concurrent users behind a shared NAT IP to succeed.
 *
 * This gate is best-effort and per process: bursts spread across multiple
 * server instances are not serialized. Hard guarantees come from DB-atomic
 * checks instead: reservePasswordLockoutSlot for passwords and
 * IdToken.failedAttempts for OTPs. Saturating the queue for an IP or target
 * ID makes requests on that key (including other users behind the same IP)
 * fail with captchaRequiredMessage; clients then solve the CAPTCHA
 * automatically and retry, so this never blocks humans.
 */
export async function withUnverifiedAuthGate<T>(
  params: {
    ip?: string;
    idType?: IdType;
    id?: string;
    captchaToken?: unknown;
  },
  fn: () => Promise<T>,
): Promise<T> {
  if (hasNonEmptyCaptchaToken(params.captchaToken)) {
    return await fn();
  }
  const lockKeys = [...new Set(buildAuthKeys(params))].sort();
  if (lockKeys.length === 0) {
    return await fn();
  }

  for (const key of lockKeys) {
    const entry = unverifiedAuthQueues.get(key);
    if (entry && entry.activeCount >= maxUnverifiedQueueDepth) {
      throw generalBadRequestError(captchaRequiredMessage);
    }
  }

  const releases: Array<() => void> = [];
  const waits: Array<Promise<void>> = [];
  for (const key of lockKeys) {
    let entry = unverifiedAuthQueues.get(key);
    if (!entry) {
      entry = { tail: Promise.resolve(), activeCount: 0 };
      unverifiedAuthQueues.set(key, entry);
    }
    const prevTail = entry.tail;
    let releaseCurrent!: () => void;
    const currentDone = new Promise<void>((resolve) => {
      releaseCurrent = resolve;
    });
    entry.tail = prevTail.then(() => currentDone);
    entry.activeCount += 1;
    const targetEntry = entry;
    waits.push(prevTail);
    releases.push(() => {
      targetEntry.activeCount -= 1;
      if (
        targetEntry.activeCount <= 0 &&
        unverifiedAuthQueues.get(key) === targetEntry
      ) {
        unverifiedAuthQueues.delete(key);
      }
      releaseCurrent();
    });
  }

  try {
    await Promise.all(waits);
    return await fn();
  } finally {
    for (let i = releases.length - 1; i >= 0; i--) {
      releases[i]();
    }
  }
}
