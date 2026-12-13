import { randomUUID } from "crypto";
import { expect } from "chai";
import sinon from "sinon";
import { Op, Transaction } from "sequelize";
import { TRPCError } from "@trpc/server";
import db from "./database/db";
import sequelize from "./database/sequelize";
import * as notifyModule from "./notify";
import {
  acquireVerificationCodeSendLocks,
  computeTargetKey,
  defaultVerificationCodeLimits,
  getVerificationCodeLimits,
  lastSiteWideAlertMs,
  reserveVerificationCodeSend,
  siteWideLimitMessage,
  targetLimitMessage,
  verificationCodeIpLimitMessage,
  verificationCodeTooFrequentMessage,
} from "./verificationCodeLimits";

const limitEnvNames = [
  "OTP_TARGET_HOURLY_LIMIT",
  "OTP_TARGET_DAILY_LIMIT",
  "OTP_IP_HOURLY_LIMIT",
  "OTP_IP_DAILY_LIMIT",
  "OTP_INTL_SMS_HOURLY_LIMIT",
  "OTP_INTL_SMS_DAILY_LIMIT",
  "OTP_SMS_HOURLY_LIMIT",
  "OTP_SMS_DAILY_LIMIT",
  "OTP_EMAIL_HOURLY_LIMIT",
  "OTP_EMAIL_DAILY_LIMIT",
] as const;

describe("verificationCodeLimits", function () {
  this.timeout(15000);
  let transaction: Transaction;
  let notifyStub: sinon.SinonStub;
  let savedEnv: Record<string, string | undefined>;
  const committedTargetKeys: string[] = [];

  beforeEach(async () => {
    savedEnv = {};
    for (const key of limitEnvNames) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
    lastSiteWideAlertMs.clear();
    notifyStub = sinon.stub(notifyModule, "notifyRolesIgnoreError");
    transaction = await sequelize.transaction();
  });

  afterEach(async () => {
    await transaction.rollback();
    if (committedTargetKeys.length > 0) {
      await db.VerificationCodeSend.destroy({
        where: { targetKey: { [Op.in]: committedTargetKeys } },
      });
      committedTargetKeys.length = 0;
    }
    for (const key of limitEnvNames) {
      if (savedEnv[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = savedEnv[key];
      }
    }
    lastSiteWideAlertMs.clear();
    sinon.restore();
  });

  function randomIp(): string {
    const a = Math.floor(Math.random() * 250) + 1;
    const b = Math.floor(Math.random() * 250) + 1;
    return `198.18.${a}.${b}`;
  }

  function randomChinaPhone(): string {
    const suffix = String(Math.floor(Math.random() * 1e8)).padStart(8, "0");
    return `+86138${suffix}`;
  }

  async function expectRejected(
    promise: Promise<unknown>,
    expectedMessage: string,
  ): Promise<void> {
    let caught: unknown;
    try {
      await promise;
    } catch (err) {
      caught = err;
    }
    expect(caught).to.be.instanceOf(TRPCError);
    expect((caught as TRPCError).message).to.equal(expectedMessage);
  }

  it("enforces per-target sliding hourly and daily limits", async () => {
    process.env.OTP_TARGET_HOURLY_LIMIT = "2";
    process.env.OTP_TARGET_DAILY_LIMIT = "3";
    const baseMs = Date.now();
    const hourMs = 60 * 60 * 1000;
    const dayMs = 24 * hourMs;
    const email = `Target-${randomUUID()}@Example.com`;

    // Case and whitespace variations map to the same hashed targetKey.
    await reserveVerificationCodeSend({
      idType: "email",
      id: email,
      ip: randomIp(),
      transaction,
      nowMs: baseMs,
    });
    await reserveVerificationCodeSend({
      idType: "email",
      id: `  ${email.toLowerCase()}  `,
      ip: randomIp(),
      transaction,
      nowMs: baseMs + 1000,
    });

    // 3rd request within the hour hits the hourly per-target cap.
    await expectRejected(
      reserveVerificationCodeSend({
        idType: "email",
        id: email.toUpperCase(),
        ip: randomIp(),
        transaction,
        nowMs: baseMs + 2000,
      }),
      targetLimitMessage("email"),
    );
    expect(notifyStub.called).to.equal(false);

    // After 1 hour + 3s, the hourly window clears, allowing the 3rd daily send.
    await reserveVerificationCodeSend({
      idType: "email",
      id: email,
      ip: randomIp(),
      transaction,
      nowMs: baseMs + hourMs + 3000,
    });

    // 4th send within 24h hits the daily per-target cap even 2 hours later.
    await expectRejected(
      reserveVerificationCodeSend({
        idType: "email",
        id: email,
        ip: randomIp(),
        transaction,
        nowMs: baseMs + 3 * hourMs,
      }),
      targetLimitMessage("email"),
    );

    // Once the earliest sends slide past 24 hours, sending succeeds again.
    await reserveVerificationCodeSend({
      idType: "email",
      id: email,
      ip: randomIp(),
      transaction,
      nowMs: baseMs + dayMs + 2000,
    });

    // Verify no plaintext email is stored in VerificationCodeSends.
    const stored = await db.VerificationCodeSend.findOne({
      where: { targetKey: computeTargetKey("email", email) },
      transaction,
    });
    expect(stored?.targetKey).to.not.include("example.com");
    expect(stored?.targetKey).to.have.length(64);
  });

  it("enforces IPv6 /64 per-IP limits per channel", async () => {
    process.env.OTP_IP_HOURLY_LIMIT = "2";
    process.env.OTP_IP_DAILY_LIMIT = "3";
    const baseMs = Date.now();
    const hourMs = 60 * 60 * 1000;
    const prefix = `2001:db8:${Math.floor(Math.random() * 0xffff).toString(
      16,
    )}:42`;

    await reserveVerificationCodeSend({
      idType: "phone",
      id: randomChinaPhone(),
      ip: `${prefix}::1`,
      transaction,
      nowMs: baseMs,
    });
    await reserveVerificationCodeSend({
      idType: "phone",
      id: randomChinaPhone(),
      ip: `${prefix}:dead:beef:1:2`,
      transaction,
      nowMs: baseMs + 1000,
    });

    // Rotating to a 3rd address in the same /64 still hits the SMS IP cap.
    await expectRejected(
      reserveVerificationCodeSend({
        idType: "phone",
        id: randomChinaPhone(),
        ip: `${prefix}:cafe:0:0:3`,
        transaction,
        nowMs: baseMs + 2000,
      }),
      verificationCodeIpLimitMessage,
    );

    // Email verification from the same campus/office IP remains unaffected.
    await reserveVerificationCodeSend({
      idType: "email",
      id: `campus-${randomUUID()}@example.com`,
      ip: `${prefix}::1`,
      transaction,
      nowMs: baseMs + 2000,
    });

    // Daily per-IP cap blocks the 4th SMS send even after the hour slides.
    await reserveVerificationCodeSend({
      idType: "phone",
      id: randomChinaPhone(),
      ip: `${prefix}::9`,
      transaction,
      nowMs: baseMs + hourMs + 5000,
    });
    await expectRejected(
      reserveVerificationCodeSend({
        idType: "phone",
        id: randomChinaPhone(),
        ip: `${prefix}::a`,
        transaction,
        nowMs: baseMs + 2 * hourMs + 10000,
      }),
      verificationCodeIpLimitMessage,
    );
    expect(notifyStub.called).to.equal(false);
  });

  it("caps international SMS while allowing domestic and email", async () => {
    process.env.OTP_INTL_SMS_HOURLY_LIMIT = "2";
    process.env.OTP_INTL_SMS_DAILY_LIMIT = "3";
    const baseMs = Date.now();
    const hourMs = 60 * 60 * 1000;

    await reserveVerificationCodeSend({
      idType: "phone",
      id: "+12025550111",
      ip: randomIp(),
      transaction,
      nowMs: baseMs,
    });
    await reserveVerificationCodeSend({
      idType: "phone",
      id: "+79123456701",
      ip: randomIp(),
      transaction,
      nowMs: baseMs + 1000,
    });

    // 3rd international SMS trips the international ceiling and emails admins.
    await expectRejected(
      reserveVerificationCodeSend({
        idType: "phone",
        id: "+393123456701",
        ip: randomIp(),
        transaction,
        nowMs: baseMs + 2000,
      }),
      siteWideLimitMessage("internationalSms"),
    );
    expect(notifyStub.callCount).to.equal(1);
    expect(notifyStub.firstCall.args[0]).to.deep.equal([
      "SystemAlertSubscriber",
    ]);
    expect(notifyStub.firstCall.args[1]).to.equal(
      "国际短信验证码发送量已达上限",
    );
    expect(notifyStub.firstCall.args[3]).to.deep.equal({ skipSms: true });

    // Repeated hits within the hour do not spam additional admin alerts.
    await expectRejected(
      reserveVerificationCodeSend({
        idType: "phone",
        id: "+12025550199",
        ip: randomIp(),
        transaction,
        nowMs: baseMs + 3000,
      }),
      siteWideLimitMessage("internationalSms"),
    );
    expect(notifyStub.callCount).to.equal(1);

    // Domestic (+86) SMS and email verification codes continue working.
    await reserveVerificationCodeSend({
      idType: "phone",
      id: randomChinaPhone(),
      ip: randomIp(),
      transaction,
      nowMs: baseMs + 4000,
    });
    await reserveVerificationCodeSend({
      idType: "email",
      id: `ok-${randomUUID()}@example.com`,
      ip: randomIp(),
      transaction,
      nowMs: baseMs + 4000,
    });

    // After 1 hour, 1 more international SMS reaches the daily limit of 3, and
    // the next rejection after the 1-hour alert cooldown sends a fresh alert.
    await reserveVerificationCodeSend({
      idType: "phone",
      id: "+12025550122",
      ip: randomIp(),
      transaction,
      nowMs: baseMs + hourMs + 5000,
    });
    await expectRejected(
      reserveVerificationCodeSend({
        idType: "phone",
        id: "+12025550133",
        ip: randomIp(),
        transaction,
        nowMs: baseMs + hourMs + 6000,
      }),
      siteWideLimitMessage("internationalSms"),
    );
    expect(notifyStub.callCount).to.equal(2);
  });

  it("enforces site-wide SMS and email ceilings independently", async () => {
    process.env.OTP_SMS_HOURLY_LIMIT = "2";
    process.env.OTP_EMAIL_HOURLY_LIMIT = "2";
    const baseMs = Date.now();

    for (let i = 0; i < 2; i++) {
      await reserveVerificationCodeSend({
        idType: "phone",
        id: randomChinaPhone(),
        ip: randomIp(),
        transaction,
        nowMs: baseMs + i,
      });
    }

    await expectRejected(
      reserveVerificationCodeSend({
        idType: "phone",
        id: randomChinaPhone(),
        ip: randomIp(),
        transaction,
        nowMs: baseMs + 10,
      }),
      siteWideLimitMessage("sms"),
    );
    expect(notifyStub.callCount).to.equal(1);
    expect(notifyStub.firstCall.args[1]).to.equal("短信验证码发送量已达上限");
    expect(notifyStub.firstCall.args[3]).to.deep.equal({ skipSms: true });

    // Email verification still works up to its own ceiling.
    for (let i = 0; i < 2; i++) {
      await reserveVerificationCodeSend({
        idType: "email",
        id: `mail-${i}-${randomUUID()}@example.com`,
        ip: randomIp(),
        transaction,
        nowMs: baseMs + i,
      });
    }

    await expectRejected(
      reserveVerificationCodeSend({
        idType: "email",
        id: `mail-over-${randomUUID()}@example.com`,
        ip: randomIp(),
        transaction,
        nowMs: baseMs + 20,
      }),
      siteWideLimitMessage("email"),
    );
    expect(notifyStub.callCount).to.equal(2);
    expect(notifyStub.secondCall.args[1]).to.equal("邮件验证码发送量已达上限");
  });

  it("parses env overrides including zero and ignores invalid values", () => {
    expect(getVerificationCodeLimits()).to.deep.equal(
      defaultVerificationCodeLimits,
    );

    process.env.OTP_INTL_SMS_DAILY_LIMIT = "0";
    process.env.OTP_SMS_HOURLY_LIMIT = "invalid";
    process.env.OTP_EMAIL_DAILY_LIMIT = "-5";
    const parsed = getVerificationCodeLimits();
    expect(parsed.internationalSms.day).to.equal(0);
    expect(parsed.sms.hour).to.equal(defaultVerificationCodeLimits.sms.hour);
    expect(parsed.email.day).to.equal(defaultVerificationCodeLimits.email.day);
  });

  it("fails fast on locks and never overshoots site-wide cap", async () => {
    // Release the default test transaction so all 4 pool connections are free.
    await transaction.rollback();
    transaction = await sequelize.transaction();
    await transaction.rollback();

    // 1. Concurrent lock contention on the same IPv6 /64 fails fast.
    const sharedPrefix = `2001:db8:${Math.floor(
      Math.random() * 0xffff,
    ).toString(16)}:99`;
    const txA = await sequelize.transaction();
    const txB = await sequelize.transaction();
    try {
      await acquireVerificationCodeSendLocks({
        idType: "phone",
        id: randomChinaPhone(),
        ip: `${sharedPrefix}::1`,
        transaction: txA,
      });
      await expectRejected(
        acquireVerificationCodeSendLocks({
          idType: "phone",
          id: randomChinaPhone(),
          ip: `${sharedPrefix}::2`,
          transaction: txB,
        }),
        verificationCodeTooFrequentMessage,
      );
    } finally {
      await txA.rollback();
      await txB.rollback();
    }

    // 2. Parallel burst from distinct IPs to distinct targets with cap = 2
    //    allows at most 2 sends even while all transactions remain uncommitted
    //    (simulating slow external SMS HTTP requests in flight).
    process.env.OTP_SMS_HOURLY_LIMIT = "2";
    const openTxs: Transaction[] = [];
    try {
      for (let i = 0; i < 4; i++) {
        openTxs.push(await sequelize.transaction());
      }
      const phones = openTxs.map(() => randomChinaPhone());
      for (const p of phones) {
        committedTargetKeys.push(computeTargetKey("phone", p));
      }

      const results = await Promise.allSettled(
        openTxs.map((tx, idx) =>
          reserveVerificationCodeSend({
            idType: "phone",
            id: phones[idx],
            ip: randomIp(),
            transaction: tx,
          }),
        ),
      );
      const succeeded = results.filter((r) => r.status === "fulfilled");
      const rejected = results.filter((r) => r.status === "rejected");
      expect(succeeded.length).to.equal(2);
      expect(rejected.length).to.equal(2);
    } finally {
      for (const tx of openTxs) {
        await tx.rollback();
      }
    }

    // 3. When limit (7) > maxConcurrentSends (5) and 6 sends are committed
    //    plus 1 uncommitted send is in flight (total 7), another concurrent
    //    request is rejected via extra-slot accounting instead of overshooting.
    process.env.OTP_SMS_HOURLY_LIMIT = "7";
    for (let i = 0; i < 6; i++) {
      const phone = randomChinaPhone();
      const targetKey = computeTargetKey("phone", phone);
      committedTargetKeys.push(targetKey);
      await db.VerificationCodeSend.create({
        channel: "sms",
        international: false,
        targetKey,
        ipKey: randomIp(),
      });
    }
    const txInFlight = await sequelize.transaction();
    const txOverflow = await sequelize.transaction();
    try {
      await reserveVerificationCodeSend({
        idType: "phone",
        id: randomChinaPhone(),
        ip: randomIp(),
        transaction: txInFlight,
      });
      await expectRejected(
        reserveVerificationCodeSend({
          idType: "phone",
          id: randomChinaPhone(),
          ip: randomIp(),
          transaction: txOverflow,
        }),
        siteWideLimitMessage("sms"),
      );
    } finally {
      await txInFlight.rollback();
      await txOverflow.rollback();
    }

    // Re-open `transaction` so afterEach rollback succeeds cleanly.
    transaction = await sequelize.transaction();
  });
});
