import { randomUUID } from "crypto";
import { expect } from "chai";
import { TRPCError } from "@trpc/server";
import { Op } from "sequelize";
import db from "./database/db";
import captchaRouter from "./routes/captcha";
import { purgeOldData } from "./routes/purgeOldData";
import {
  authIpHardLimit,
  authTooFrequentMessage,
  baseCaptchaDifficulty,
  captchaWindowMs,
  clearTargetAuthFailures,
  computeCaptchaDifficulty,
  createCaptchaChallenge,
  enforceCaptchaIfRequired,
  escalatedCaptchaDifficulty,
  getCaptchaRequirement,
  maxCaptchaDifficulty,
  normalizeIp,
  recordAuthFailure,
  recordOtpSendAttempt,
  reservePasswordLockoutSlot,
  verifyAndConsumeCaptchaToken,
} from "./captcha";
import {
  captchaInvalidMessage,
  captchaRequiredMessage,
  isCaptchaErrorMessage,
  solveCaptchaChallenge,
} from "shared/captcha";

/**
 * Mirrors how the id-password provider records a wrong password: reserve a
 * password-lockout slot (after CAPTCHA), then record the auth failure.
 */
async function recordWrongPassword(params: {
  ip?: string;
  idType: "email" | "phone";
  id: string;
  nowMs?: number;
}): Promise<void> {
  await reservePasswordLockoutSlot({
    idType: params.idType,
    id: params.id,
    captchaVerified: true,
    nowMs: params.nowMs,
  });
  await recordAuthFailure(params);
}

describe("api/captcha", function () {
  this.timeout(15000);
  const createdKeys: string[] = [];
  const createdChallengeIds: string[] = [];

  afterEach(async () => {
    if (createdKeys.length > 0) {
      await db.LoginAttempt.destroy({
        where: { key: { [Op.in]: createdKeys } },
      });
      createdKeys.length = 0;
    }
    if (createdChallengeIds.length > 0) {
      await db.UsedCaptchaChallenge.destroy({
        where: { challengeId: { [Op.in]: createdChallengeIds } },
      });
      createdChallengeIds.length = 0;
    }
  });

  it("requires CAPTCHA after 1 failure and escalates PoW at 3", async () => {
    const email = `Captcha-Test-${randomUUID()}@Example.com`;
    const normalizedEmail = email.toLowerCase();
    const ip = `203.0.113.${Math.floor(Math.random() * 200) + 10}`;
    createdKeys.push(
      `auth:ip:${ip}`,
      `auth:id:email:${normalizedEmail}`,
      `pwd-lockout:id:email:${normalizedEmail}`,
    );

    const initial = await getCaptchaRequirement({
      scope: "auth",
      idType: "email",
      id: normalizedEmail,
    });
    expect(initial.required).to.equal(false);
    expect(initial.targetPasswordFailures).to.equal(0);

    // 1st password failure triggers base PoW CAPTCHA and increments lockout.
    await recordWrongPassword({ ip, idType: "email", id: email });
    const afterFirst = await getCaptchaRequirement({
      scope: "auth",
      idType: "email",
      id: email.toUpperCase(),
    });
    expect(afterFirst.required).to.equal(true);
    expect(afterFirst.difficulty).to.equal(baseCaptchaDifficulty);
    expect(afterFirst.targetPasswordFailures).to.equal(1);

    // Non-password OTP failure increments auth count without password lockout.
    await recordAuthFailure({ ip, idType: "email", id: normalizedEmail });
    const afterSecond = await getCaptchaRequirement({
      scope: "auth",
      idType: "email",
      id: normalizedEmail,
    });
    expect(afterSecond.required).to.equal(true);
    expect(afterSecond.difficulty).to.equal(baseCaptchaDifficulty);
    expect(afterSecond.targetPasswordFailures).to.equal(1);

    // IP alone also triggers CAPTCHA for a completely different target ID
    // (credential stuffing protection).
    const otherAccountReq = await getCaptchaRequirement({
      scope: "auth",
      ip,
      idType: "email",
      id: `other-${randomUUID()}@example.com`,
    });
    expect(otherAccountReq.required).to.equal(true);
    expect(otherAccountReq.targetPasswordFailures).to.equal(0);

    // 3rd failure escalates to harder PoW difficulty.
    await recordWrongPassword({ ip, idType: "email", id: normalizedEmail });
    const escalated = await getCaptchaRequirement({
      scope: "auth",
      ip,
      idType: "email",
      id: normalizedEmail,
    });
    expect(escalated.required).to.equal(true);
    expect(escalated.difficulty).to.equal(escalatedCaptchaDifficulty);
    expect(escalated.targetPasswordFailures).to.equal(2);
  });

  it("clears target failures and lockout without resetting IP", async () => {
    const email = `target-${randomUUID()}@example.com`;
    const ip = `198.51.100.${Math.floor(Math.random() * 200) + 10}`;
    createdKeys.push(
      `auth:ip:${ip}`,
      `auth:id:email:${email}`,
      `pwd-lockout:id:email:${email}`,
    );

    await recordWrongPassword({ ip, idType: "email", id: email });
    await clearTargetAuthFailures("email", email);

    // Target account from a clean IP has both CAPTCHA and lockout cleared.
    const cleanIpReq = await getCaptchaRequirement({
      scope: "auth",
      idType: "email",
      id: email,
    });
    expect(cleanIpReq.required).to.equal(false);
    expect(cleanIpReq.targetPasswordFailures).to.equal(0);

    // Same IP targeting another account still requires CAPTCHA.
    const sameIpReq = await getCaptchaRequirement({
      scope: "auth",
      ip,
      idType: "email",
      id: `victim-${randomUUID()}@example.com`,
    });
    expect(sameIpReq.required).to.equal(true);
  });

  it("ignores oversized target IDs without overflowing DB index", async () => {
    const hugeId = `${"a".repeat(5000)}@example.com`;
    const ip = `198.51.100.${Math.floor(Math.random() * 200) + 10}`;
    createdKeys.push(`auth:ip:${ip}`);

    await recordWrongPassword({ ip, idType: "email", id: hugeId });
    const req = await getCaptchaRequirement({
      scope: "auth",
      ip,
      idType: "email",
      id: hugeId,
    });
    expect(req.required).to.equal(true);
    expect(req.targetPasswordFailures).to.equal(0);
  });

  it("expires failure window and resets counter", async () => {
    const email = `window-${randomUUID()}@example.com`;
    createdKeys.push(`auth:id:email:${email}`, `pwd-lockout:id:email:${email}`);
    const t0 = Date.now() - captchaWindowMs - 1000;

    for (let i = 0; i < 4; i++) {
      await recordWrongPassword({ idType: "email", id: email, nowMs: t0 });
    }

    const afterExpiry = await getCaptchaRequirement({
      scope: "auth",
      idType: "email",
      id: email,
    });
    expect(afterExpiry.required).to.equal(false);
    expect(afterExpiry.targetPasswordFailures).to.equal(0);

    // First failure in a new window resets count to 1 (base PoW, not 5).
    await recordWrongPassword({ idType: "email", id: email });
    const firstInNewWindow = await getCaptchaRequirement({
      scope: "auth",
      idType: "email",
      id: email,
    });
    expect(firstInNewWindow.required).to.equal(true);
    expect(firstInNewWindow.difficulty).to.equal(baseCaptchaDifficulty);
    expect(firstInNewWindow.targetPasswordFailures).to.equal(1);
  });

  it("requires otp-send CAPTCHA after 2 OTP sends", async () => {
    const randDigits = String(Math.floor(Math.random() * 1e8)).padStart(8, "0");
    const phone = `+86138${randDigits}`;
    const ip = `192.0.2.${Math.floor(Math.random() * 200) + 10}`;
    createdKeys.push(`otp-send:ip:${ip}`, `otp-send:id:phone:${phone}`);

    await recordOtpSendAttempt({ ip, idType: "phone", id: phone });
    const afterFirst = await getCaptchaRequirement({
      scope: "otp-send",
      ip,
      idType: "phone",
      id: phone,
    });
    expect(afterFirst.required).to.equal(false);

    await recordOtpSendAttempt({ ip, idType: "phone", id: phone });
    const afterSecond = await getCaptchaRequirement({
      scope: "otp-send",
      ip,
      idType: "phone",
      id: phone,
    });
    expect(afterSecond.required).to.equal(true);
  });

  it("verifies PoW token once and blocks concurrent replay", async () => {
    const challenge = createCaptchaChallenge(baseCaptchaDifficulty);
    const challengeId = challenge.challengeToken.split(".")[0];
    createdChallengeIds.push(challengeId);

    const solvedToken = await solveCaptchaChallenge(challenge);

    // Concurrent verification of the exact same single-use token must allow
    // only one caller to succeed.
    const results = await Promise.allSettled([
      verifyAndConsumeCaptchaToken(solvedToken),
      verifyAndConsumeCaptchaToken(solvedToken),
    ]);
    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter(
      (r): r is PromiseRejectedResult => r.status === "rejected",
    );

    expect(fulfilled.length).to.equal(1);
    expect(rejected.length).to.equal(1);
    expect(rejected[0].reason).to.be.instanceOf(TRPCError);
    expect((rejected[0].reason as TRPCError).message).to.equal(
      captchaInvalidMessage,
    );
  });

  it("rejects missing, tampered, expired, and weak tokens", async () => {
    try {
      await verifyAndConsumeCaptchaToken(undefined);
      expect.fail("Expected missing token to throw");
    } catch (err) {
      expect((err as TRPCError).message).to.equal(captchaRequiredMessage);
    }

    const challenge = createCaptchaChallenge(baseCaptchaDifficulty);
    const solved = await solveCaptchaChallenge(challenge);

    // Tampered signature
    const parts = solved.split(".");
    const tamperedSig = (parts[5][0] === "A" ? "B" : "A") + parts[5].slice(1);
    const tamperedToken = [...parts.slice(0, 5), tamperedSig, parts[6]].join(
      ".",
    );
    try {
      await verifyAndConsumeCaptchaToken(tamperedToken);
      expect.fail("Expected tampered signature to throw");
    } catch (err) {
      expect((err as TRPCError).message).to.equal(captchaInvalidMessage);
    }

    // Expired token
    try {
      await verifyAndConsumeCaptchaToken(solved, {
        nowMs: challenge.expiresAt + 1,
      });
      expect.fail("Expected expired token to throw");
    } catch (err) {
      expect((err as TRPCError).message).to.equal(captchaInvalidMessage);
    }

    // Under-difficulty token when escalated difficulty is required
    try {
      await verifyAndConsumeCaptchaToken(solved, {
        minDifficulty: escalatedCaptchaDifficulty,
      });
      expect.fail("Expected under-difficulty token to throw");
    } catch (err) {
      expect((err as TRPCError).message).to.equal(captchaInvalidMessage);
    }
  });

  it("serves captcha.createChallenge at the required difficulty", async () => {
    const email = `route-${randomUUID()}@example.com`;
    const ip = `203.0.113.${Math.floor(Math.random() * 200) + 10}`;
    createdKeys.push(`auth:ip:${ip}`, `auth:id:email:${email}`);

    const caller = captchaRouter.createCaller({
      req: {
        headers: { "x-forwarded-for": ip },
        connection: { remoteAddress: "127.0.0.1" },
      },
      res: {},
    } as never);

    await recordAuthFailure({ ip, idType: "email", id: email });
    const baseChallenge = await caller.createChallenge({
      scope: "auth",
      idType: "email",
      id: email,
    });
    expect(baseChallenge.difficulty).to.equal(baseCaptchaDifficulty);

    // Two more failures reach 3 total and escalate PoW difficulty.
    await recordAuthFailure({ ip, idType: "email", id: email });
    await recordAuthFailure({ ip, idType: "email", id: email });

    const freshChallenge = await caller.createChallenge({
      scope: "auth",
      idType: "email",
      id: email,
    });
    expect(freshChallenge.difficulty).to.equal(escalatedCaptchaDifficulty);
    const freshId = freshChallenge.challengeToken.split(".")[0];
    createdChallengeIds.push(freshId);

    const solved = await solveCaptchaChallenge(freshChallenge);
    await enforceCaptchaIfRequired(
      { scope: "auth", ip, idType: "email", id: email },
      solved,
    );
  });

  it("purges expired challenges and stale LoginAttempt rows", async () => {
    const staleKey = `auth:id:email:stale-${randomUUID()}@example.com`;
    const freshKey = `auth:id:email:fresh-${randomUUID()}@example.com`;
    const expiredChallengeId = randomUUID();
    const activeChallengeId = randomUUID();
    createdKeys.push(staleKey, freshKey);
    createdChallengeIds.push(expiredChallengeId, activeChallengeId);

    const now = Date.now();
    // Recently updated, but its counting window ended over an hour ago, so it
    // no longer affects CAPTCHA decisions and must be purged.
    await db.LoginAttempt.create({
      key: staleKey,
      count: 4,
      windowStartedAt: new Date(now - captchaWindowMs - 2 * 3600000),
    });

    await db.LoginAttempt.create({
      key: freshKey,
      count: 2,
      windowStartedAt: new Date(now),
    });

    await db.UsedCaptchaChallenge.create({
      challengeId: expiredChallengeId,
      expiresAt: new Date(now - 60000),
    });
    await db.UsedCaptchaChallenge.create({
      challengeId: activeChallengeId,
      expiresAt: new Date(now + 60000),
    });

    await purgeOldData();

    const remainingStale = await db.LoginAttempt.findOne({
      where: { key: staleKey },
    });
    const remainingFresh = await db.LoginAttempt.findOne({
      where: { key: freshKey },
    });
    const remainingExpired = await db.UsedCaptchaChallenge.findOne({
      where: { challengeId: expiredChallengeId },
    });
    const remainingActive = await db.UsedCaptchaChallenge.findOne({
      where: { challengeId: activeChallengeId },
    });

    expect(remainingStale).to.equal(null);
    expect(remainingFresh).to.not.equal(null);
    expect(remainingExpired).to.equal(null);
    expect(remainingActive).to.not.equal(null);
  });

  it("scales PoW difficulty progressively up to the ceiling", () => {
    expect(computeCaptchaDifficulty(0)).to.equal(baseCaptchaDifficulty);
    expect(computeCaptchaDifficulty(2)).to.equal(baseCaptchaDifficulty);
    expect(computeCaptchaDifficulty(3)).to.equal(escalatedCaptchaDifficulty);
    expect(computeCaptchaDifficulty(5)).to.equal(escalatedCaptchaDifficulty);
    expect(computeCaptchaDifficulty(6)).to.equal(
      escalatedCaptchaDifficulty + 1,
    );
    expect(computeCaptchaDifficulty(6)).to.equal(maxCaptchaDifficulty);
    expect(computeCaptchaDifficulty(10000)).to.equal(maxCaptchaDifficulty);
  });

  it("caps IP-driven difficulty but escalates target-driven", async () => {
    const ip = `198.18.${Math.floor(Math.random() * 250)}.${
      Math.floor(Math.random() * 250) + 1
    }`;
    const email = `progressive-${randomUUID()}@example.com`;
    createdKeys.push(`auth:ip:${ip}`, `auth:id:email:${email}`);

    // Many failures behind a shared IP (e.g. campus NAT) for other IDs.
    for (let i = 0; i < 12; i++) {
      await recordAuthFailure({ ip });
    }
    const ipOnly = await getCaptchaRequirement({
      scope: "auth",
      ip,
      idType: "email",
      id: email,
    });
    expect(ipOnly.required).to.equal(true);
    expect(ipOnly.difficulty).to.equal(escalatedCaptchaDifficulty);

    // Repeated failures against the target ID escalate to the ceiling.
    for (let i = 0; i < 6; i++) {
      await recordAuthFailure({ idType: "email", id: email });
    }
    const targeted = await getCaptchaRequirement({
      scope: "auth",
      ip,
      idType: "email",
      id: email,
    });
    expect(targeted.difficulty).to.equal(maxCaptchaDifficulty);
  });

  it("does not raise difficulty from OTP send counts", async () => {
    const ip = `198.18.${Math.floor(Math.random() * 250)}.${
      Math.floor(Math.random() * 250) + 1
    }`;
    const phone = `+86137${String(Math.floor(Math.random() * 1e8)).padStart(
      8,
      "0",
    )}`;
    createdKeys.push(`otp-send:ip:${ip}`, `otp-send:id:phone:${phone}`);
    for (let i = 0; i < 6; i++) {
      await recordOtpSendAttempt({ ip, idType: "phone", id: phone });
    }
    const requirement = await getCaptchaRequirement({
      scope: "otp-send",
      ip,
      idType: "phone",
      id: phone,
    });
    expect(requirement.required).to.equal(true);
    expect(requirement.difficulty).to.equal(baseCaptchaDifficulty);
  });

  it("rejects tokens above the maximum difficulty", async () => {
    const challenge = createCaptchaChallenge(maxCaptchaDifficulty + 1);
    let err: Error | undefined;
    try {
      await verifyAndConsumeCaptchaToken(`${challenge.challengeToken}.0`);
    } catch (e) {
      err = e as Error;
    }
    expect(err?.message).to.equal(captchaInvalidMessage);
  });

  it("canonicalizes IPs into rate-limiting buckets", () => {
    expect(normalizeIp(" 203.0.113.7 ")).to.equal("203.0.113.7");
    expect(normalizeIp("::ffff:203.0.113.7")).to.equal("203.0.113.7");
    expect(normalizeIp("::FFFF:cb00:7107")).to.equal("203.0.113.7");
    expect(normalizeIp("2001:db8:1:2:3:4:5:6")).to.equal("2001:db8:1:2::/64");
    expect(normalizeIp("2001:DB8:1:2::abcd")).to.equal("2001:db8:1:2::/64");
    expect(normalizeIp("2001:db8::1")).to.equal("2001:db8:0:0::/64");
    expect(normalizeIp("fe80::1%eth0")).to.equal("fe80:0:0:0::/64");
    expect(normalizeIp("64:ff9b::198.51.100.1")).to.equal("64:ff9b:0:0::/64");
    expect(normalizeIp("unknown")).to.equal("unknown");
    expect(normalizeIp("   ")).to.equal(undefined);
    expect(normalizeIp(undefined)).to.equal(undefined);
  });

  it("shares IP counters across a single IPv6 /64", async () => {
    const prefix = `2001:db8:${Math.floor(Math.random() * 0xffff).toString(
      16,
    )}:1`;
    createdKeys.push(`auth:ip:${prefix}::/64`);
    await recordAuthFailure({ ip: `${prefix}::1` });
    const rotated = await getCaptchaRequirement({
      scope: "auth",
      ip: `${prefix}:dead:beef:0:2`,
    });
    expect(rotated.required).to.equal(true);
  });

  it("enforces the opt-in per-IP cap even with a valid token", async () => {
    const ip = `198.18.${Math.floor(Math.random() * 250)}.${
      Math.floor(Math.random() * 250) + 1
    }`;
    const key = `auth:ip:${ip}`;
    createdKeys.push(key);
    await recordAuthFailure({ ip });
    await db.LoginAttempt.update(
      { count: authIpHardLimit },
      { where: { key } },
    );

    const ctx = { scope: "auth" as const, ip, enforceIpHardLimit: true };
    const { difficulty } = await getCaptchaRequirement(ctx);
    const challenge = createCaptchaChallenge(difficulty);
    createdChallengeIds.push(challenge.challengeToken.split(".")[0]);
    const solved = await solveCaptchaChallenge(challenge);

    let err: Error | undefined;
    try {
      await enforceCaptchaIfRequired(ctx, solved);
    } catch (e) {
      err = e as Error;
    }
    expect(err?.message).to.equal(authTooFrequentMessage);
    expect(isCaptchaErrorMessage(authTooFrequentMessage)).to.equal(false);

    // Just below the cap, the same (still unconsumed) token is accepted.
    await db.LoginAttempt.update(
      { count: authIpHardLimit - 1 },
      { where: { key } },
    );
    const result = await enforceCaptchaIfRequired(ctx, solved);
    expect(result.captchaVerified).to.equal(true);

    // The cap is opt-in (password login only); other auth callers proceed.
    await db.LoginAttempt.update(
      { count: authIpHardLimit },
      { where: { key } },
    );
    const otherChallenge = createCaptchaChallenge(difficulty);
    createdChallengeIds.push(otherChallenge.challengeToken.split(".")[0]);
    const other = await enforceCaptchaIfRequired(
      { scope: "auth", ip },
      await solveCaptchaChallenge(otherChallenge),
    );
    expect(other.captchaVerified).to.equal(true);
  });
});
