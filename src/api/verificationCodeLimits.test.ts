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
  getVerificationCodeLimitUsage,
  lastSiteWideAlertMs,
  normalizeTarget,
  reserveVerificationCodeSend,
  setVerificationCodeLimitLift,
  siteWideLimitMessage,
  targetLimitMessage,
  verificationCodeIpLimitMessage,
  verificationCodeLimits,
  verificationCodeTooFrequentMessage,
} from "./verificationCodeLimits";
import {
  VerificationLimitKey,
  zVerificationLimitKey,
} from "../shared/VerificationCodeLimit";

describe("verificationCodeLimits", function () {
  this.timeout(15000);
  let transaction: Transaction;
  let notifyStub: sinon.SinonStub;
  const committedTargets: string[] = [];

  beforeEach(async () => {
    lastSiteWideAlertMs.clear();
    notifyStub = sinon.stub(notifyModule, "notifyRolesIgnoreError");
    transaction = await sequelize.transaction();
  });

  afterEach(async () => {
    await transaction.rollback();
    if (committedTargets.length > 0) {
      await db.VerificationCodeSend.destroy({
        where: { target: { [Op.in]: committedTargets } },
      });
      committedTargets.length = 0;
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

  it("enforces per-target hourly, daily, and monthly limits", async () => {
    const baseMs = Date.now();
    const hourMs = 60 * 60 * 1000;
    const dayMs = 24 * hourMs;
    const rawEmail = `Target-${randomUUID()}@Example.com`;
    const normalizedEmail = normalizeTarget("email", rawEmail);
    const {
      hour: hourMax,
      day: dayMax,
      month: monthMax,
    } = verificationCodeLimits.perTarget;
    expect(monthMax).to.equal(20);

    for (let i = 0; i < hourMax; i++) {
      await reserveVerificationCodeSend({
        idType: "email",
        id: i % 2 === 0 ? rawEmail : `  ${normalizedEmail}  `,
        ip: randomIp(),
        transaction,
        nowMs: baseMs + i * 100,
      });
    }

    // Next request within the hour hits the hourly per-target cap.
    await expectRejected(
      reserveVerificationCodeSend({
        idType: "email",
        id: rawEmail.toUpperCase(),
        ip: randomIp(),
        transaction,
        nowMs: baseMs + 5000,
      }),
      targetLimitMessage("email"),
    );
    expect(notifyStub.called).to.equal(false);

    // After 1 hour slides past, remaining daily allowance is accepted.
    for (let i = hourMax; i < dayMax; i++) {
      await reserveVerificationCodeSend({
        idType: "email",
        id: rawEmail,
        ip: randomIp(),
        transaction,
        nowMs: baseMs + 2 * hourMs + i * 100,
      });
    }

    // Daily per-target cap blocks further sends even 4 hours later.
    await expectRejected(
      reserveVerificationCodeSend({
        idType: "email",
        id: rawEmail,
        ip: randomIp(),
        transaction,
        nowMs: baseMs + 4 * hourMs,
      }),
      targetLimitMessage("email"),
    );

    // Seed up to monthMax (20) at +2 days, then verify monthly cap at +4 days.
    await db.VerificationCodeSend.bulkCreate(
      Array.from({ length: monthMax - dayMax }, (_, i) => ({
        channel: "email",
        international: false,
        target: normalizedEmail,
        ip: randomIp(),
        createdAt: new Date(baseMs + 2 * dayMs + i),
      })),
      { transaction },
    );
    await expectRejected(
      reserveVerificationCodeSend({
        idType: "email",
        id: rawEmail,
        ip: randomIp(),
        transaction,
        nowMs: baseMs + 4 * dayMs,
      }),
      targetLimitMessage("email"),
    );

    // Once the earliest sends slide past 30 days, sending succeeds again.
    await reserveVerificationCodeSend({
      idType: "email",
      id: rawEmail,
      ip: randomIp(),
      transaction,
      nowMs: baseMs + 30 * dayMs + 5000,
    });

    // Verify plain-text normalized email is stored in VerificationCodeSends.
    const stored = await db.VerificationCodeSend.findOne({
      where: { target: normalizedEmail },
      transaction,
    });
    expect(stored?.target).to.equal(normalizedEmail);
  });

  it("enforces IPv6 /64 per-IP limits per channel", async () => {
    const baseMs = Date.now();
    const hourMs = 60 * 60 * 1000;
    const dayMs = 24 * hourMs;
    const prefix = `2001:db8:${Math.floor(Math.random() * 0xffff).toString(
      16,
    )}:42`;
    const ipBucket = `${prefix}::/64`;
    const {
      hour: hourMax,
      day: dayMax,
      month: monthMax,
    } = verificationCodeLimits.perIp;
    expect(monthMax).to.equal(100);

    await db.VerificationCodeSend.bulkCreate(
      Array.from({ length: hourMax - 1 }, (_, i) => ({
        channel: "sms",
        international: false,
        target: randomChinaPhone(),
        ip: ipBucket,
        createdAt: new Date(baseMs + i),
      })),
      { transaction },
    );

    // Final allowed SMS send within the hour from another host in the /64.
    await reserveVerificationCodeSend({
      idType: "phone",
      id: randomChinaPhone(),
      ip: `${prefix}:dead:beef:1:2`,
      transaction,
      nowMs: baseMs + 1000,
    });

    // Rotating to a 3rd address in the same /64 hits the SMS IP hourly cap.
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

    // Seed up to dayMax across earlier hours and verify daily per-IP cap.
    await db.VerificationCodeSend.bulkCreate(
      Array.from({ length: dayMax - hourMax }, (_, i) => ({
        channel: "sms",
        international: false,
        target: randomChinaPhone(),
        ip: ipBucket,
        createdAt: new Date(baseMs + 2 * hourMs + i),
      })),
      { transaction },
    );
    await expectRejected(
      reserveVerificationCodeSend({
        idType: "phone",
        id: randomChinaPhone(),
        ip: `${prefix}::a`,
        transaction,
        nowMs: baseMs + 4 * hourMs,
      }),
      verificationCodeIpLimitMessage,
    );

    // Seed up to monthMax (100) at +2 days and verify monthly per-IP cap.
    await db.VerificationCodeSend.bulkCreate(
      Array.from({ length: monthMax - dayMax }, (_, i) => ({
        channel: "sms",
        international: false,
        target: randomChinaPhone(),
        ip: ipBucket,
        createdAt: new Date(baseMs + 2 * dayMs + i),
      })),
      { transaction },
    );
    await expectRejected(
      reserveVerificationCodeSend({
        idType: "phone",
        id: randomChinaPhone(),
        ip: `${prefix}::b`,
        transaction,
        nowMs: baseMs + 4 * dayMs,
      }),
      verificationCodeIpLimitMessage,
    );
    expect(notifyStub.called).to.equal(false);
  });

  it("caps international SMS while allowing domestic and email", async () => {
    const baseMs = Date.now();
    const hourMs = 60 * 60 * 1000;
    const dayMs = 24 * hourMs;
    const {
      hour: hourMax,
      day: dayMax,
      month: monthMax,
    } = verificationCodeLimits.internationalSms;
    expect(monthMax).to.equal(50);

    await db.VerificationCodeSend.bulkCreate(
      Array.from({ length: hourMax - 1 }, (_, i) => ({
        channel: "sms",
        international: true,
        target: `+1202555${String(1000 + i)}`,
        ip: randomIp(),
        createdAt: new Date(baseMs + i),
      })),
      { transaction },
    );

    await reserveVerificationCodeSend({
      idType: "phone",
      id: "+79123456701",
      ip: randomIp(),
      transaction,
      nowMs: baseMs + 1000,
    });

    // Exceeding the international SMS ceiling alerts SystemAlertSubscriber.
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
    expect(notifyStub.firstCall.args).to.have.length(3);
    expect(notifyStub.firstCall.args[0]).to.deep.equal([
      "SystemAlertSubscriber",
    ]);
    expect(notifyStub.firstCall.args[1]).to.equal(
      "国际短信验证码发送量已达上限",
    );
    expect(notifyStub.firstCall.args[2]).to.include(
      "每小时 10 条，每天 30 条，每月 50 条",
    );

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

    // Daily international ceiling triggers a fresh alert after 1 hour passes.
    await db.VerificationCodeSend.bulkCreate(
      Array.from({ length: dayMax - hourMax }, (_, i) => ({
        channel: "sms",
        international: true,
        target: `+1202556${String(1000 + i)}`,
        ip: randomIp(),
        createdAt: new Date(baseMs + 2 * hourMs + i),
      })),
      { transaction },
    );
    await expectRejected(
      reserveVerificationCodeSend({
        idType: "phone",
        id: "+12025550133",
        ip: randomIp(),
        transaction,
        nowMs: baseMs + 4 * hourMs,
      }),
      siteWideLimitMessage("internationalSms"),
    );
    expect(notifyStub.callCount).to.equal(2);

    // Monthly international ceiling (50/month) blocks after 24h window clears.
    await db.VerificationCodeSend.bulkCreate(
      Array.from({ length: monthMax - dayMax }, (_, i) => ({
        channel: "sms",
        international: true,
        target: `+1202557${String(1000 + i)}`,
        ip: randomIp(),
        createdAt: new Date(baseMs + 2 * dayMs + i),
      })),
      { transaction },
    );
    await expectRejected(
      reserveVerificationCodeSend({
        idType: "phone",
        id: "+12025550177",
        ip: randomIp(),
        transaction,
        nowMs: baseMs + 4 * dayMs,
      }),
      siteWideLimitMessage("internationalSms"),
    );
    expect(notifyStub.callCount).to.equal(3);
  });

  it("enforces 100/hr, 200/day, 300/month SMS and email limits", async () => {
    expect(verificationCodeLimits.sms).to.deep.equal({
      hour: 100,
      day: 200,
      month: 300,
    });
    expect(verificationCodeLimits.email).to.deep.equal({
      hour: 100,
      day: 200,
      month: 300,
    });
    const baseMs = Date.now();
    const hourMs = 60 * 60 * 1000;
    const dayMs = 24 * hourMs;

    // 1. Hourly ceiling (100/hour) for SMS.
    await db.VerificationCodeSend.bulkCreate(
      Array.from({ length: verificationCodeLimits.sms.hour }, (_, i) => ({
        channel: "sms",
        international: false,
        target: randomChinaPhone(),
        ip: randomIp(),
        createdAt: new Date(baseMs + i),
      })),
      { transaction },
    );

    await expectRejected(
      reserveVerificationCodeSend({
        idType: "phone",
        id: randomChinaPhone(),
        ip: randomIp(),
        transaction,
        nowMs: baseMs + 1000,
      }),
      siteWideLimitMessage("sms"),
    );
    expect(notifyStub.callCount).to.equal(1);
    expect(notifyStub.firstCall.args[1]).to.equal("短信验证码发送量已达上限");
    expect(notifyStub.firstCall.args[2]).to.include(
      "每小时 100 条，每天 200 条，每月 300 条",
    );

    // Email verification still works up to its own 100/hr ceiling.
    await db.VerificationCodeSend.bulkCreate(
      Array.from({ length: verificationCodeLimits.email.hour - 1 }, (_, i) => ({
        channel: "email",
        international: false,
        target: `mail-${i}-${randomUUID()}@example.com`,
        ip: randomIp(),
        createdAt: new Date(baseMs + i),
      })),
      { transaction },
    );
    await reserveVerificationCodeSend({
      idType: "email",
      id: `mail-last-${randomUUID()}@example.com`,
      ip: randomIp(),
      transaction,
      nowMs: baseMs + 1500,
    });
    await expectRejected(
      reserveVerificationCodeSend({
        idType: "email",
        id: `mail-over-${randomUUID()}@example.com`,
        ip: randomIp(),
        transaction,
        nowMs: baseMs + 2000,
      }),
      siteWideLimitMessage("email"),
    );
    expect(notifyStub.callCount).to.equal(2);
    expect(notifyStub.secondCall.args[1]).to.equal("邮件验证码发送量已达上限");

    // 2. Daily ceiling (200/day): add 100 more SMS sends 2 hours later, then
    //    verify at +4h (0 in the last hour, 200 in the last 24 hours).
    await db.VerificationCodeSend.bulkCreate(
      Array.from({ length: 100 }, (_, i) => ({
        channel: "sms",
        international: false,
        target: randomChinaPhone(),
        ip: randomIp(),
        createdAt: new Date(baseMs + 2 * hourMs + i),
      })),
      { transaction },
    );
    await expectRejected(
      reserveVerificationCodeSend({
        idType: "phone",
        id: randomChinaPhone(),
        ip: randomIp(),
        transaction,
        nowMs: baseMs + 4 * hourMs,
      }),
      siteWideLimitMessage("sms"),
    );

    // 3. Monthly ceiling (300/month): add 100 more SMS sends at +3 days, then
    //    verify at +5 days (0 in the last 24h, 300 in the last 30 days).
    await db.VerificationCodeSend.bulkCreate(
      Array.from({ length: 100 }, (_, i) => ({
        channel: "sms",
        international: false,
        target: randomChinaPhone(),
        ip: randomIp(),
        createdAt: new Date(baseMs + 3 * dayMs + i),
      })),
      { transaction },
    );
    await expectRejected(
      reserveVerificationCodeSend({
        idType: "phone",
        id: randomChinaPhone(),
        ip: randomIp(),
        transaction,
        nowMs: baseMs + 5 * dayMs,
      }),
      siteWideLimitMessage("sms"),
    );

    // Once the earliest 100 sends slide past 30 days, sending succeeds again.
    await reserveVerificationCodeSend({
      idType: "phone",
      id: randomChinaPhone(),
      ip: randomIp(),
      transaction,
      nowMs: baseMs + 30 * dayMs + 5000,
    });
  });

  it("fails fast on locks and never overshoots site-wide cap", async () => {
    // Release the default test transaction so pool connections are free.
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

    // 2. When 99 SMS sends are committed and 1 uncommitted send is in flight
    //    (total 100 === sms.hour), a concurrent request is rejected via
    //    extra-slot accounting instead of overshooting the 100/hr ceiling.
    const seedRows = Array.from(
      { length: verificationCodeLimits.sms.hour - 1 },
      () => {
        const target = randomChinaPhone();
        committedTargets.push(target);
        return {
          channel: "sms",
          international: false,
          target,
          ip: randomIp(),
        };
      },
    );
    await db.VerificationCodeSend.bulkCreate(seedRows);

    const txInFlight = await sequelize.transaction();
    const txOverflow = await sequelize.transaction();
    try {
      const inFlightPhone = randomChinaPhone();
      committedTargets.push(inFlightPhone);
      await reserveVerificationCodeSend({
        idType: "phone",
        id: inFlightPhone,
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

  it("lifts limits temporarily and auto-restores after window", async () => {
    const baseMs = Date.now();
    const hourMs = 60 * 60 * 1000;
    const dayMs = 24 * hourMs;
    const monthMs = 30 * dayMs;

    // 1. Per-target hourly limit: lift for 1h, auto-restored at baseMs + 1h.
    const phone = randomChinaPhone();
    for (let i = 0; i < verificationCodeLimits.perTarget.hour; i++) {
      await reserveVerificationCodeSend({
        idType: "phone",
        id: phone,
        ip: randomIp(),
        nowMs: baseMs + i,
        transaction,
      });
    }
    await expectRejected(
      reserveVerificationCodeSend({
        idType: "phone",
        id: phone,
        ip: randomIp(),
        nowMs: baseMs + 100,
        transaction,
      }),
      targetLimitMessage("phone"),
    );

    await setVerificationCodeLimitLift({
      key: {
        scope: "target",
        channel: "sms",
        subject: phone,
        window: "hour",
      },
      lifted: true,
      nowMs: baseMs + 200,
      transaction,
    });
    await reserveVerificationCodeSend({
      idType: "phone",
      id: phone,
      ip: randomIp(),
      nowMs: baseMs + 300,
      transaction,
    });

    for (let i = 0; i < verificationCodeLimits.perTarget.hour; i++) {
      await db.VerificationCodeSend.create(
        {
          channel: "sms",
          international: false,
          target: phone,
          ip: randomIp(),
          createdAt: new Date(baseMs + hourMs - 1000 + i),
        },
        { transaction },
      );
    }
    await expectRejected(
      reserveVerificationCodeSend({
        idType: "phone",
        id: phone,
        ip: randomIp(),
        nowMs: baseMs + 200 + hourMs,
        transaction,
      }),
      targetLimitMessage("phone"),
    );

    // 2. Per-IP IPv6 /64 daily limit: lift for 24h and restore manually.
    const ipv6Prefix = `2001:db8:${Math.floor(Math.random() * 0xfff).toString(
      16,
    )}:77`;
    const ipv6Bucket = `${ipv6Prefix}::/64`;
    const ipLiftKey: VerificationLimitKey = {
      scope: "ip",
      channel: "email",
      subject: ipv6Bucket,
      window: "day",
    };
    await db.VerificationCodeSend.bulkCreate(
      Array.from({ length: verificationCodeLimits.perIp.day }, (_, i) => ({
        channel: "email",
        international: false,
        target: `u${i}-${randomUUID()}@example.com`,
        ip: ipv6Bucket,
        createdAt: new Date(baseMs - 2 * hourMs + i),
      })),
      { transaction },
    );
    await expectRejected(
      reserveVerificationCodeSend({
        idType: "email",
        id: `next-${randomUUID()}@example.com`,
        ip: `${ipv6Prefix}::9`,
        nowMs: baseMs,
        transaction,
      }),
      verificationCodeIpLimitMessage,
    );
    await setVerificationCodeLimitLift({
      key: ipLiftKey,
      lifted: true,
      nowMs: baseMs,
      transaction,
    });
    await reserveVerificationCodeSend({
      idType: "email",
      id: `ok-${randomUUID()}@example.com`,
      ip: `${ipv6Prefix}::9`,
      nowMs: baseMs + 1000,
      transaction,
    });
    await setVerificationCodeLimitLift({
      key: ipLiftKey,
      lifted: false,
      nowMs: baseMs + 2000,
      transaction,
    });
    await expectRejected(
      reserveVerificationCodeSend({
        idType: "email",
        id: `blocked-${randomUUID()}@example.com`,
        ip: `${ipv6Prefix}::9`,
        nowMs: baseMs + 3000,
        transaction,
      }),
      verificationCodeIpLimitMessage,
    );

    // 3. Site-wide monthly email limit: lift expires after 30 days.
    await db.VerificationCodeSend.bulkCreate(
      Array.from({ length: verificationCodeLimits.email.month }, (_, i) => ({
        channel: "email",
        international: false,
        target: `m${i}-${randomUUID()}@example.com`,
        ip: randomIp(),
        createdAt: new Date(baseMs - 5 * dayMs + i),
      })),
      { transaction },
    );
    await expectRejected(
      reserveVerificationCodeSend({
        idType: "email",
        id: `m-over-${randomUUID()}@example.com`,
        ip: randomIp(),
        nowMs: baseMs,
        transaction,
      }),
      siteWideLimitMessage("email"),
    );
    await setVerificationCodeLimitLift({
      key: { scope: "email", window: "month" },
      lifted: true,
      nowMs: baseMs,
      transaction,
    });
    await reserveVerificationCodeSend({
      idType: "email",
      id: `m-lifted-${randomUUID()}@example.com`,
      ip: randomIp(),
      nowMs: baseMs + 1000,
      transaction,
    });
    // Add fresh rows within 30d of (baseMs + monthMs) and verify auto-restore.
    await db.VerificationCodeSend.bulkCreate(
      Array.from({ length: verificationCodeLimits.email.month }, (_, i) => ({
        channel: "email",
        international: false,
        target: `m2-${i}-${randomUUID()}@example.com`,
        ip: randomIp(),
        createdAt: new Date(baseMs + monthMs - dayMs + i),
      })),
      { transaction },
    );
    await expectRejected(
      reserveVerificationCodeSend({
        idType: "email",
        id: `m-expired-${randomUUID()}@example.com`,
        ip: randomIp(),
        nowMs: baseMs + monthMs,
        transaction,
      }),
      siteWideLimitMessage("email"),
    );

    // 4. Monthly window is valid across all scopes; malformed keys fail.
    expect(
      zVerificationLimitKey.safeParse({
        scope: "internationalSms",
        window: "month",
      }).success,
    ).to.equal(true);
    expect(
      zVerificationLimitKey.safeParse({
        scope: "target",
        channel: "sms",
        subject: phone,
        window: "month",
      }).success,
    ).to.equal(true);
    expect(
      zVerificationLimitKey.safeParse({
        scope: "target",
        channel: "sms",
        subject: "",
        window: "month",
      }).success,
    ).to.equal(false);
  });

  it("reports usage, matched users, and active lifts", async () => {
    const baseMs = Date.now();
    const dayMs = 24 * 60 * 60 * 1000;
    const userPhone = randomChinaPhone();
    const zeroLiftPhone = randomChinaPhone();
    const ip = randomIp();
    const user = await db.User.create(
      {
        name: "测试用户",
        phone: userPhone,
        email: `AdminView-${randomUUID()}@Example.com`,
      },
      { transaction },
    );

    await db.VerificationCodeSend.create(
      {
        channel: "sms",
        international: false,
        target: userPhone,
        ip,
        createdAt: new Date(baseMs - 3 * dayMs),
      },
      { transaction },
    );
    await reserveVerificationCodeSend({
      idType: "phone",
      id: userPhone,
      ip,
      nowMs: baseMs - 1000,
      transaction,
    });
    await reserveVerificationCodeSend({
      idType: "email",
      id: user.email!,
      ip,
      nowMs: baseMs - 500,
      transaction,
    });
    await setVerificationCodeLimitLift({
      key: {
        scope: "target",
        channel: "sms",
        subject: zeroLiftPhone,
        window: "month",
      },
      lifted: true,
      nowMs: baseMs,
      transaction,
    });

    const usage = await getVerificationCodeLimitUsage({
      nowMs: baseMs,
      transaction,
    });
    const smsSite = usage.siteWide.find((s) => s.scope === "sms")!;
    expect(smsSite.hour.count).to.be.at.least(1);
    expect(smsSite.hour.limit).to.equal(verificationCodeLimits.sms.hour);

    const intlSite = usage.siteWide.find(
      (s) => s.scope === "internationalSms",
    )!;
    expect(intlSite.month.limit).to.equal(50);

    const smsTarget = usage.targets.find(
      (t) => t.channel === "sms" && t.target === userPhone,
    );
    expect(smsTarget?.userId).to.equal(user.id);
    expect(smsTarget?.userName).to.equal("测试用户");
    expect(smsTarget?.hour.count).to.equal(1);
    expect(smsTarget?.month.count).to.equal(2);
    expect(smsTarget?.month.limit).to.equal(20);

    const emailTarget = usage.targets.find(
      (t) => t.channel === "email" && t.target === user.email!.toLowerCase(),
    );
    expect(emailTarget?.userId).to.equal(user.id);

    const liftedTarget = usage.targets.find(
      (t) => t.channel === "sms" && t.target === zeroLiftPhone,
    );
    expect(liftedTarget?.month.count).to.equal(0);
    expect(liftedTarget?.month.liftedUntil).to.be.a("string");

    const smsIp = usage.ips.find((r) => r.channel === "sms" && r.ip === ip);
    expect(smsIp?.hour.count).to.equal(1);
    expect(smsIp?.month.count).to.equal(2);
    expect(smsIp?.month.limit).to.equal(100);
  });
});
