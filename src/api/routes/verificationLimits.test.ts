import { randomUUID } from "crypto";
import { expect } from "chai";
import sinon from "sinon";
import * as nextAuthNext from "next-auth/next";
import { Transaction } from "sequelize";
import { TRPCError } from "@trpc/server";
import db from "../database/db";
import sequelize from "../database/sequelize";
import * as notifyModule from "../notify";
import verificationLimitsRouter, {
  searchUsersForLimitImpl,
} from "./verificationLimits";
import {
  getVerificationCodeLimitDashboard,
  lastSiteWideAlertMs,
  liftVerificationCodeLimit,
  reserveVerificationCodeSend,
  restoreVerificationCodeLimit,
  siteWideLimitMessage,
  targetLimitMessage,
  verificationCodeIpLimitMessage,
} from "../verificationCodeLimits";
import {
  verificationCodeLimits,
  verificationLimitWindowMs,
  zVerificationLimitDashboard,
} from "shared/VerificationCodeLimits";

describe("api/routes/verificationLimits", function () {
  this.timeout(15000);
  let transaction: Transaction;
  let notifyStub: sinon.SinonStub;

  beforeEach(async () => {
    lastSiteWideAlertMs.clear();
    notifyStub = sinon.stub(notifyModule, "notifyRolesIgnoreError");
    transaction = await sequelize.transaction();
  });

  afterEach(async () => {
    await transaction.rollback();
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
    return `+86137${suffix}`;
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

  it("lifts per-target limits and auto-restores on expiry", async () => {
    const baseMs = Date.now();
    const hourMs = verificationLimitWindowMs.hour;
    const dayMs = verificationLimitWindowMs.day;
    const email = `Lift-${randomUUID()}@Example.com`;

    for (let i = 0; i < verificationCodeLimits.perTarget.hour; i++) {
      await reserveVerificationCodeSend({
        idType: "email",
        id: email,
        ip: randomIp(),
        transaction,
        nowMs: baseMs + i * 10,
      });
    }

    await expectRejected(
      reserveVerificationCodeSend({
        idType: "email",
        id: email,
        ip: randomIp(),
        transaction,
        nowMs: baseMs + 500,
      }),
      targetLimitMessage("email"),
    );

    // Lift the 1-hour limit at t = baseMs + 1000; expires at +1h + 1000ms.
    const liftedHour = await liftVerificationCodeLimit({
      input: {
        scope: "target",
        channel: "email",
        subject: `  ${email}  `,
        window: "hour",
      },
      transaction,
      nowMs: baseMs + 1000,
    });
    expect(liftedHour.subject).to.equal(email.toLowerCase());
    expect(liftedHour.expiresAt.getTime()).to.equal(baseMs + 1000 + hourMs);

    // While lifted, 5 more sends in the hour succeed (reaching 10/day).
    for (let i = 0; i < 5; i++) {
      await reserveVerificationCodeSend({
        idType: "email",
        id: email,
        ip: randomIp(),
        transaction,
        nowMs: baseMs + 30 * 60 * 1000 + i * 10,
      });
    }

    // 24-hour per-target limit (10/day) stays active until lifted.
    await expectRejected(
      reserveVerificationCodeSend({
        idType: "email",
        id: email,
        ip: randomIp(),
        transaction,
        nowMs: baseMs + 35 * 60 * 1000,
      }),
      targetLimitMessage("email"),
    );

    // Lift the 24-hour limit too; send at +40m succeeds (6 in hour).
    const liftDayAt = baseMs + 36 * 60 * 1000;
    const liftedDay = await liftVerificationCodeLimit({
      input: {
        scope: "target",
        channel: "email",
        subject: email,
        window: "day",
      },
      transaction,
      nowMs: liftDayAt,
    });
    expect(liftedDay.expiresAt.getTime()).to.equal(liftDayAt + dayMs);

    await reserveVerificationCodeSend({
      idType: "email",
      id: email,
      ip: randomIp(),
      transaction,
      nowMs: baseMs + 40 * 60 * 1000,
    });

    // At baseMs + 1000 + hourMs, the 1-hour lift automatically expires!
    // There are 6 sends between +30m and +40m (within the last 60m), so the
    // automatically restored 5/hour limit blocks again.
    await expectRejected(
      reserveVerificationCodeSend({
        idType: "email",
        id: email,
        ip: randomIp(),
        transaction,
        nowMs: baseMs + 1000 + hourMs,
      }),
      targetLimitMessage("email"),
    );

    // At liftDayAt + dayMs, the 24-hour lift also automatically expires.
    await db.VerificationCodeSend.bulkCreate(
      Array.from({ length: verificationCodeLimits.perTarget.day }, (_, i) => ({
        channel: "email",
        international: false,
        target: email.toLowerCase(),
        ip: randomIp(),
        createdAt: new Date(liftDayAt + dayMs - 3 * hourMs + i),
      })),
      { transaction },
    );
    await expectRejected(
      reserveVerificationCodeSend({
        idType: "email",
        id: email,
        ip: randomIp(),
        transaction,
        nowMs: liftDayAt + dayMs,
      }),
      targetLimitMessage("email"),
    );
  });

  it("lifts IPv6 /64 per-IP limits per channel and auto-restores", async () => {
    const baseMs = Date.now();
    const hourMs = verificationLimitWindowMs.hour;
    const prefix = `2001:db8:${Math.floor(Math.random() * 0xffff).toString(
      16,
    )}:77`;
    const ipBucket = `${prefix}::/64`;

    await db.VerificationCodeSend.bulkCreate(
      Array.from({ length: verificationCodeLimits.perIp.hour }, (_, i) => ({
        channel: "sms",
        international: false,
        target: randomChinaPhone(),
        ip: ipBucket,
        createdAt: new Date(baseMs + 40 * 60 * 1000 + i),
      })),
      { transaction },
    );

    const liftAt = baseMs + 45 * 60 * 1000;
    const lifted = await liftVerificationCodeLimit({
      input: {
        scope: "ip",
        channel: "sms",
        subject: `${prefix.toUpperCase()}::ABCD`,
        window: "hour",
      },
      transaction,
      nowMs: liftAt,
    });
    expect(lifted.subject).to.equal(ipBucket);

    // Any host in the /64 can send SMS while lifted.
    await reserveVerificationCodeSend({
      idType: "phone",
      id: randomChinaPhone(),
      ip: `${prefix}:1111:2222:3333:4444`,
      transaction,
      nowMs: liftAt + 1000,
    });

    // Once 1 hour elapses after liftAt, all 21 sends at +40m..+45m? Wait:
    // at liftAt + hourMs (= baseMs + 105m), sends at +40m aged past 60m, so
    // check auto-restore at liftAt + hourMs with 20 sends at liftAt + 50m!
    await db.VerificationCodeSend.bulkCreate(
      Array.from({ length: verificationCodeLimits.perIp.hour }, (_, i) => ({
        channel: "sms",
        international: false,
        target: randomChinaPhone(),
        ip: ipBucket,
        createdAt: new Date(liftAt + 50 * 60 * 1000 + i),
      })),
      { transaction },
    );
    await expectRejected(
      reserveVerificationCodeSend({
        idType: "phone",
        id: randomChinaPhone(),
        ip: `${prefix}::9`,
        transaction,
        nowMs: liftAt + hourMs,
      }),
      verificationCodeIpLimitMessage,
    );
  });

  it("lifts site-wide monthly limit and supports restore", async () => {
    const baseMs = Date.now();
    const dayMs = verificationLimitWindowMs.day;
    const monthMs = verificationLimitWindowMs.month;

    // Seed 300 SMS sends spread across earlier days (0 in the last 24h).
    for (const offsetDays of [10, 6, 3]) {
      await db.VerificationCodeSend.bulkCreate(
        Array.from({ length: 100 }, (_, i) => ({
          channel: "sms",
          international: false,
          target: randomChinaPhone(),
          ip: randomIp(),
          createdAt: new Date(baseMs - offsetDays * dayMs + i),
        })),
        { transaction },
      );
    }

    await expectRejected(
      reserveVerificationCodeSend({
        idType: "phone",
        id: randomChinaPhone(),
        ip: randomIp(),
        transaction,
        nowMs: baseMs,
      }),
      siteWideLimitMessage("sms"),
    );
    expect(notifyStub.callCount).to.equal(1);

    const lifted = await liftVerificationCodeLimit({
      input: {
        scope: "sms",
        channel: "sms",
        subject: "",
        window: "month",
      },
      transaction,
      nowMs: baseMs,
    });
    expect(lifted.expiresAt.getTime()).to.equal(baseMs + monthMs);

    // Succeeds while monthly limit is lifted.
    await reserveVerificationCodeSend({
      idType: "phone",
      id: randomChinaPhone(),
      ip: randomIp(),
      transaction,
      nowMs: baseMs + 1000,
    });

    // Early manual restore immediately re-enables the monthly ceiling and
    // resets the alert cooldown.
    await restoreVerificationCodeLimit({
      input: {
        scope: "sms",
        channel: "sms",
        subject: "",
        window: "month",
      },
      transaction,
    });
    await expectRejected(
      reserveVerificationCodeSend({
        idType: "phone",
        id: randomChinaPhone(),
        ip: randomIp(),
        transaction,
        nowMs: baseMs + 2000,
      }),
      siteWideLimitMessage("sms"),
    );
    expect(notifyStub.callCount).to.equal(2);

    // Re-lift and verify automatic restoration after 30 days.
    await liftVerificationCodeLimit({
      input: {
        scope: "sms",
        channel: "sms",
        subject: "",
        window: "month",
      },
      transaction,
      nowMs: baseMs + 3000,
    });
    await db.VerificationCodeSend.bulkCreate(
      Array.from({ length: 300 }, (_, i) => ({
        channel: "sms",
        international: false,
        target: randomChinaPhone(),
        ip: randomIp(),
        createdAt: new Date(baseMs + 25 * dayMs + i),
      })),
      { transaction },
    );
    await expectRejected(
      reserveVerificationCodeSend({
        idType: "phone",
        id: randomChinaPhone(),
        ip: randomIp(),
        transaction,
        nowMs: baseMs + 3000 + monthMs,
      }),
      siteWideLimitMessage("sms"),
    );
  });

  it("validates lift inputs across scopes and channels", async () => {
    await expectRejected(
      liftVerificationCodeLimit({
        input: {
          scope: "internationalSms",
          channel: "sms",
          subject: "",
          window: "month",
        },
        transaction,
      }),
      "该配额级别不支持此时间周期。",
    );
    await expectRejected(
      liftVerificationCodeLimit({
        input: {
          scope: "sms",
          channel: "email",
          subject: "",
          window: "hour",
        },
        transaction,
      }),
      "渠道与配额级别不匹配。",
    );
    await expectRejected(
      liftVerificationCodeLimit({
        input: {
          scope: "target",
          channel: "sms",
          subject: "not-a-phone",
          window: "hour",
        },
        transaction,
      }),
      "请输入有效的手机号码。",
    );
    await expectRejected(
      liftVerificationCodeLimit({
        input: {
          scope: "target",
          channel: "email",
          subject: "not-an-email",
          window: "hour",
        },
        transaction,
      }),
      "请输入有效的邮箱地址。",
    );
    await expectRejected(
      liftVerificationCodeLimit({
        input: {
          scope: "ip",
          channel: "sms",
          subject: "bad-ip",
          window: "hour",
        },
        transaction,
      }),
      "请输入有效的 IPv4 或 IPv6 地址。",
    );
  });

  it("builds dashboard with user matching and search", async () => {
    const baseMs = Date.now();
    const phone = randomChinaPhone();
    const email = `dash-${randomUUID()}@example.com`;
    const preLiftedEmail = `prelifted-${randomUUID()}@example.com`;
    const ip = randomIp();
    const preLiftedIp = randomIp();

    const user = await db.User.create(
      {
        name: "配额测试员",
        pinyin: "peieceshiyuan",
        phone,
        email,
        roles: ["Mentee"],
      },
      { transaction },
    );

    // 5 SMS sends to user's phone from `ip` (hits 5/hour perTarget cap).
    await db.VerificationCodeSend.bulkCreate(
      Array.from({ length: 5 }, (_, i) => ({
        channel: "sms",
        international: false,
        target: phone,
        ip,
        createdAt: new Date(baseMs - 1000 + i),
      })),
      { transaction },
    );
    // 1 international SMS from the same IP (2nd distinct target for `ip`).
    await db.VerificationCodeSend.create(
      {
        channel: "sms",
        international: true,
        target: "+12025550177",
        ip,
        createdAt: new Date(baseMs - 500),
      },
      { transaction },
    );

    // Pre-lift a zero-send target and zero-send IP; both must appear.
    await liftVerificationCodeLimit({
      input: {
        scope: "target",
        channel: "email",
        subject: preLiftedEmail,
        window: "hour",
      },
      liftedByUserId: user.id,
      transaction,
      nowMs: baseMs,
    });
    await liftVerificationCodeLimit({
      input: {
        scope: "ip",
        channel: "email",
        subject: preLiftedIp,
        window: "day",
      },
      liftedByUserId: user.id,
      transaction,
      nowMs: baseMs,
    });

    const dashboard = await getVerificationCodeLimitDashboard({
      nowMs: baseMs,
      transaction,
    });
    // Ensure output strictly conforms to the nullable Zod schema.
    expect(() => zVerificationLimitDashboard.parse(dashboard)).to.not.throw();

    const smsSummary = dashboard.siteWide.find((s) => s.scope === "sms")!;
    const intlSummary = dashboard.siteWide.find(
      (s) => s.scope === "internationalSms",
    )!;
    expect(smsSummary.hour.count).to.be.at.least(6);
    expect(intlSummary.hour.count).to.be.at.least(1);
    expect(intlSummary.month).to.equal(null);

    const matchedTarget = dashboard.targets.find(
      (t) => t.channel === "sms" && t.target === phone,
    );
    expect(matchedTarget?.user).to.deep.equal({
      id: user.id,
      name: "配额测试员",
    });
    expect(matchedTarget?.hour.count).to.equal(5);

    const preLiftedTargetRow = dashboard.targets.find(
      (t) => t.channel === "email" && t.target === preLiftedEmail,
    );
    expect(preLiftedTargetRow?.hour.count).to.equal(0);
    expect(preLiftedTargetRow?.hour.liftedUntil).to.be.a("string");

    const ipRow = dashboard.ips.find((r) => r.channel === "sms" && r.ip === ip);
    expect(ipRow?.distinctTargets).to.equal(2);
    expect(ipRow?.hour.count).to.equal(6);

    const preLiftedIpRow = dashboard.ips.find(
      (r) => r.channel === "email" && r.ip === preLiftedIp,
    );
    expect(preLiftedIpRow?.day.liftedUntil).to.be.a("string");

    // Search finds the Mentee by name, phone, and email, and escapes `%`.
    const byName = await searchUsersForLimitImpl("配额测试员", transaction);
    expect(byName.some((u) => u.id === user.id)).to.equal(true);
    const byPhone = await searchUsersForLimitImpl(phone.slice(-6), transaction);
    expect(byPhone.some((u) => u.id === user.id)).to.equal(true);
    const wildcard = await searchUsersForLimitImpl("100%_none", transaction);
    expect(wildcard).to.deep.equal([]);
  });

  it("restricts router to UserAdmin and MentorshipAdmin", async () => {
    const sessionStub = sinon.stub(nextAuthNext, "getServerSession");
    const dummyCtx = {
      req: { headers: {} },
      res: { getHeader: () => undefined, setHeader: () => undefined },
    } as unknown as Parameters<typeof verificationLimitsRouter.createCaller>[0];
    const caller = verificationLimitsRouter.createCaller(dummyCtx);

    sessionStub.resolves({
      expires: new Date(Date.now() + 60000).toISOString(),
      me: {
        id: randomUUID(),
        name: "Mentee Only",
        roles: ["Mentee"],
        email: null,
        phone: null,
        wechat: null,
        url: null,
        menteeStatus: null,
        pointOfContact: null,
        pointOfContactNote: null,
      },
      impersonated: false,
    });

    let forbidden: unknown;
    try {
      await caller.getDashboard();
    } catch (err) {
      forbidden = err;
    }
    expect(forbidden).to.be.instanceOf(TRPCError);
    expect((forbidden as TRPCError).code).to.equal("FORBIDDEN");

    sessionStub.resolves({
      expires: new Date(Date.now() + 60000).toISOString(),
      me: {
        id: randomUUID(),
        name: "User Admin",
        roles: ["UserAdmin"],
        email: null,
        phone: null,
        wechat: null,
        url: null,
        menteeStatus: null,
        pointOfContact: null,
        pointOfContactNote: null,
      },
      impersonated: false,
    });
    const result = await caller.getDashboard();
    expect(result.siteWide).to.have.length(3);
  });
});
