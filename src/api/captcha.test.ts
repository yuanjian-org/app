import { randomUUID } from "crypto";
import { expect } from "chai";
import { TRPCError } from "@trpc/server";
import { Op } from "sequelize";
import db from "./database/db";
import captchaRouter from "./routes/captcha";
import { purgeOldData } from "./routes/purgeOldData";
import {
  baseCaptchaDifficulty,
  captchaWindowMs,
  clearTargetAuthFailures,
  createCaptchaChallenge,
  enforceCaptchaIfRequired,
  escalatedCaptchaDifficulty,
  getCaptchaRequirement,
  recordAuthFailure,
  recordOtpSendAttempt,
  verifyAndConsumeCaptchaToken,
} from "./captcha";
import {
  captchaInvalidMessage,
  captchaRequiredMessage,
  solveCaptchaChallenge,
} from "shared/captcha";

describe("api/captcha", function () {
  this.timeout(10000);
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

  it("requires CAPTCHA after 3 failures and escalates at 8", async () => {
    const email = `Captcha-Test-${randomUUID()}@Example.com`;
    const normalizedEmail = email.toLowerCase();
    const ip = `203.0.113.${Math.floor(Math.random() * 200) + 10}`;
    createdKeys.push(`auth:ip:${ip}`, `auth:id:email:${normalizedEmail}`);

    for (let i = 0; i < 2; i++) {
      await recordAuthFailure({ ip, idType: "email", id: email });
      const req = await getCaptchaRequirement({
        scope: "auth",
        idType: "email",
        id: normalizedEmail,
      });
      expect(req.required).to.equal(false);
    }

    await recordAuthFailure({ ip, idType: "email", id: normalizedEmail });
    const thirdReq = await getCaptchaRequirement({
      scope: "auth",
      idType: "email",
      id: email.toUpperCase(),
    });
    expect(thirdReq.required).to.equal(true);
    expect(thirdReq.difficulty).to.equal(baseCaptchaDifficulty);

    // IP alone must also trigger CAPTCHA for a completely different target ID
    // (credential stuffing protection).
    const otherAccountReq = await getCaptchaRequirement({
      scope: "auth",
      ip,
      idType: "email",
      id: `other-${randomUUID()}@example.com`,
    });
    expect(otherAccountReq.required).to.equal(true);

    for (let i = 3; i < 8; i++) {
      await recordAuthFailure({ ip });
    }
    const escalated = await getCaptchaRequirement({ scope: "auth", ip });
    expect(escalated.required).to.equal(true);
    expect(escalated.difficulty).to.equal(escalatedCaptchaDifficulty);
  });

  it("clears target account failures without resetting IP", async () => {
    const email = `target-${randomUUID()}@example.com`;
    const ip = `198.51.100.${Math.floor(Math.random() * 200) + 10}`;
    createdKeys.push(`auth:ip:${ip}`, `auth:id:email:${email}`);

    for (let i = 0; i < 3; i++) {
      await recordAuthFailure({ ip, idType: "email", id: email });
    }

    await clearTargetAuthFailures("email", email);

    // Target account from a clean IP no longer requires CAPTCHA.
    const cleanIpReq = await getCaptchaRequirement({
      scope: "auth",
      idType: "email",
      id: email,
    });
    expect(cleanIpReq.required).to.equal(false);

    // Same IP targeting another account still requires CAPTCHA.
    const sameIpReq = await getCaptchaRequirement({
      scope: "auth",
      ip,
      idType: "email",
      id: `victim-${randomUUID()}@example.com`,
    });
    expect(sameIpReq.required).to.equal(true);
  });

  it("expires failure window and resets counter", async () => {
    const email = `window-${randomUUID()}@example.com`;
    createdKeys.push(`auth:id:email:${email}`);
    const t0 = Date.now() - captchaWindowMs - 1000;

    for (let i = 0; i < 4; i++) {
      await recordAuthFailure({ idType: "email", id: email, nowMs: t0 });
    }

    const afterExpiry = await getCaptchaRequirement({
      scope: "auth",
      idType: "email",
      id: email,
    });
    expect(afterExpiry.required).to.equal(false);

    // First failure in a new window resets count to 1 rather than 5.
    await recordAuthFailure({ idType: "email", id: email });
    const firstInNewWindow = await getCaptchaRequirement({
      scope: "auth",
      idType: "email",
      id: email,
    });
    expect(firstInNewWindow.required).to.equal(false);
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

  it("serves captcha.getStatus and captcha.createChallenge", async () => {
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

    const initial = await caller.getStatus({
      scope: "auth",
      idType: "email",
      id: email,
    });
    expect(initial.required).to.equal(false);
    expect(initial.challenge).to.equal(null);

    for (let i = 0; i < 3; i++) {
      await recordAuthFailure({ ip, idType: "email", id: email });
    }

    const active = await caller.getStatus({
      scope: "auth",
      idType: "email",
      id: email,
    });
    expect(active.required).to.equal(true);
    expect(active.challenge).to.not.equal(null);

    const freshChallenge = await caller.createChallenge({
      scope: "auth",
      idType: "email",
      id: email,
    });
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
    await db.LoginAttempt.create({
      key: staleKey,
      count: 4,
      windowStartedAt: new Date(now - 10 * 86400000),
    });
    await db.LoginAttempt.sequelize!.query(
      `UPDATE "LoginAttempts" SET "updatedAt" = :oldDate WHERE "key" = :key`,
      {
        replacements: {
          oldDate: new Date(now - 10 * 86400000),
          key: staleKey,
        },
      },
    );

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
});
