import type { IncomingMessage, ServerResponse } from "http";
import db from "../database/db";
import sequelize from "../database/sequelize";
import idTokensRouter, {
  resetPasswordImpl,
  updateMyPhoneAndPreference,
  sendImpl,
  setPhoneImpl,
} from "./idTokens";
import { Op, Transaction } from "sequelize";
import { expect } from "chai";
import * as smsModule from "../sms";
import * as emailModule from "../../api/email";
import * as tokenModule from "../../shared/token";
import * as nextAuthNext from "next-auth/next";
import type { Session } from "next-auth";
import sinon from "sinon";
import moment from "moment";
import { TRPCError } from "@trpc/server";
import * as isDevModule from "shared/isDev";
import {
  targetLimitMessage,
  verificationCodeLimits,
} from "../verificationCodeLimits";
import {
  clearSliderCaptchaCachesForTest,
  mintSliderCaptchaPassToken,
  sliderCaptchaRequiredMessage,
} from "../sliderCaptcha";

describe("sendImpl", () => {
  let transaction: Transaction;
  let smsStub: sinon.SinonStub;
  let emailStub: sinon.SinonStub;

  beforeEach(async () => {
    transaction = await sequelize.transaction();
    smsStub = sinon.stub(smsModule, "sms").resolves();
    emailStub = sinon.stub(emailModule, "email").resolves();
    sinon.stub(tokenModule, "generateToken").resolves(123456);
  });

  afterEach(async () => {
    await transaction.rollback();
    sinon.restore();
  });

  it("should throw error for invalid email format", async () => {
    try {
      await sendImpl("email", "invalid-email-string", "127.0.0.1", transaction);
      expect.fail("Expected error to be thrown");
    } catch (error: any) {
      void expect(error).to.be.instanceOf(TRPCError);
      void expect(error.message).to.include("请输入有效的邮箱地址");
    }
  });

  it("should throw error for invalid phone format", async () => {
    try {
      await sendImpl("phone", "+86123", "127.0.0.1", transaction);
      expect.fail("Expected error to be thrown");
    } catch (error: any) {
      void expect(error).to.be.instanceOf(TRPCError);
      void expect(error.message).to.include("请输入有效的手机号码");
    }
  });

  it("should throw error for unsupported phone regions", async () => {
    try {
      await sendImpl("phone", "+441234567890", "127.0.0.1", transaction);
      expect.fail("Expected error to be thrown");
    } catch (error: any) {
      void expect(error).to.be.instanceOf(TRPCError);
      void expect(error.message).to.include("目前尚不支持您所在地区的手机号");
    }
  });

  it("should send SMS for supported Russian phone number", async () => {
    const phone = "+79123456789";
    await sendImpl("phone", phone, "127.0.0.1", transaction);

    const tokenRecord = await db.IdToken.findOne({
      where: { phone, ip: "127.0.0.1" },
      transaction,
    });
    void expect(tokenRecord).to.not.be.null;
    void expect(smsStub.calledOnce).to.be.true;
  });

  it("should send SMS for supported China phone number", async () => {
    const phone = "+8613800138000";
    await sendImpl("phone", phone, "127.0.0.1", transaction);

    const tokenRecord = await db.IdToken.findOne({
      where: { phone, ip: "127.0.0.1" },
      transaction,
    });

    void expect(tokenRecord).to.not.be.null;
    void expect(tokenRecord!.token).to.equal("123456");
    void expect(smsStub.calledOnce).to.be.true;
    void expect(smsStub.firstCall.args[2][0].to).to.equal(phone);
  });

  it("should send SMS for supported US phone number", async () => {
    const phone = "+12025550171";
    await sendImpl("phone", phone, "127.0.0.1", transaction);

    const tokenRecord = await db.IdToken.findOne({
      where: { phone, ip: "127.0.0.1" },
      transaction,
    });

    void expect(tokenRecord).to.not.be.null;
    void expect(smsStub.calledOnce).to.be.true;
    void expect(smsStub.firstCall.args[2][0].to).to.equal(phone);
  });

  it("should send SMS for supported Italy phone number", async () => {
    const phone = "+393123456789";
    await sendImpl("phone", phone, "127.0.0.1", transaction);

    const tokenRecord = await db.IdToken.findOne({
      where: { phone, ip: "127.0.0.1" },
      transaction,
    });

    void expect(tokenRecord).to.not.be.null;
    void expect(smsStub.calledOnce).to.be.true;
    void expect(smsStub.firstCall.args[2][0].to).to.equal(phone);
  });

  it("should send email for email idType", async () => {
    const userEmail = "test@example.com";
    await sendImpl("email", userEmail, "127.0.0.1", transaction);

    const tokenRecord = await db.IdToken.findOne({
      where: { email: userEmail, ip: "127.0.0.1" },
      transaction,
    });

    void expect(tokenRecord).to.not.be.null;
    void expect(tokenRecord!.token).to.equal("123456");
    void expect(emailStub.calledOnce).to.be.true;
    void expect(emailStub.firstCall.args[0][0]).to.equal(userEmail);
  });

  it("should throw rate limit error if requested too frequently", async () => {
    const phone = "+8613800138000";
    const ip = "127.0.0.1";

    // Create a recent token record
    await db.IdToken.create(
      { ip, phone, token: "654321", updatedAt: new Date() },
      { transaction },
    );

    try {
      await sendImpl("phone", phone, ip, transaction);
      expect.fail("Expected error to be thrown");
    } catch (error: any) {
      void expect(error).to.be.instanceOf(TRPCError);
      void expect(error.message).to.include("验证码发送过于频繁，请稍后再试");
    }
  });

  it("should throw rate limit error if requested too frequently by target phone (even from different IP)", async () => {
    const phone = "+8613800138000";
    const ip1 = "127.0.0.1";
    const ip2 = "127.0.0.2";

    // Create a recent token record for ip1 and phone
    await db.IdToken.create(
      { ip: ip1, phone, token: "654321", updatedAt: new Date() },
      { transaction },
    );

    try {
      // Requesting for same phone from different IP
      await sendImpl("phone", phone, ip2, transaction);
      expect.fail("Expected error to be thrown");
    } catch (error: any) {
      void expect(error).to.be.instanceOf(TRPCError);
      void expect(error.message).to.include("验证码发送过于频繁，请稍后再试");
    }
  });

  it("should throw rate limit error if requested too frequently by IP (even for different phone)", async () => {
    const phone1 = "+8613800138000";
    const phone2 = "+8613800138001";
    const ip = "127.0.0.1";

    // Create a recent token record for ip and phone1
    await db.IdToken.create(
      { ip, phone: phone1, token: "654321", updatedAt: new Date() },
      { transaction },
    );

    try {
      // Requesting for different phone from same IP
      await sendImpl("phone", phone2, ip, transaction);
      expect.fail("Expected error to be thrown");
    } catch (error: any) {
      void expect(error).to.be.instanceOf(TRPCError);
      void expect(error.message).to.include("验证码发送过于频繁，请稍后再试");
    }
  });

  it("should succeed if rate limit is passed", async () => {
    const phone = "+8613800138000";
    const ip = "127.0.0.1";

    // Create an old token record (older than min send interval, e.g.,
    // 65 seconds ago)
    await db.IdToken.create(
      {
        ip,
        phone,
        token: "654321",
      },
      { transaction },
    );

    // Sequelize automatically updates updatedAt on creation, so we need to
    // manually update it here
    // But silent: true will not skip timestamp updates if they are globally
    // defined. Instead use direct query
    await sequelize.query(
      `UPDATE "IdTokens" SET "updatedAt" = :updatedAt WHERE ip = :ip AND phone = :phone AND token = :token`,
      {
        replacements: {
          updatedAt: moment().subtract(65, "seconds").toDate(),
          ip,
          phone,
          token: "654321",
        },
        transaction,
      },
    );

    await sendImpl("phone", phone, ip, transaction);

    const tokenRecord = await db.IdToken.findOne({
      where: { phone, ip },
      transaction,
    });

    void expect(tokenRecord).to.not.be.null;
    void expect(tokenRecord!.token).to.equal("123456");
    void expect(smsStub.calledOnce).to.be.true;
  });

  it("shares 30s cooldown across IPv6 /64 without wasting quota", async () => {
    const phone1 = "+8613900139001";
    const phone2 = "+8613900139002";
    const ip1 = "2001:db8:77:88::1";
    const ip2 = "2001:db8:77:88:dead:beef:0:2";
    const ipBucket = "2001:db8:77:88::/64";

    await sendImpl("phone", phone1, ip1, transaction);

    let cooldownErr: Error | undefined;
    try {
      await sendImpl("phone", phone2, ip2, transaction);
    } catch (err) {
      cooldownErr = err as Error;
    }
    expect(cooldownErr?.message).to.include("验证码发送过于频繁");

    const recorded = await db.VerificationCodeSend.count({
      where: { ip: ipBucket },
      transaction,
    });
    expect(recorded).to.equal(1);
  });

  it("limits user verifications without blocking system notify()", async () => {
    const phone = "+8613912345678";
    const mail = "quota-user@example.com";
    const user = await db.User.create(
      {
        phone,
        email: mail,
        name: "Quota User",
        roles: ["Mentee"],
      },
      { transaction },
    );

    // Outbound system notifications do not count toward verification limits.
    const templates = {
      email: "E_114706970517",
      domesticSms: "JCGmM2",
      internationalSms: "2VFsY",
    };
    notifyModule.clearNotificationDedupeCache();
    await notifyModule.notify(
      "基础",
      [user.id],
      templates,
      { subject: "系统通知", content: "测试内容" },
      transaction,
    );

    const hourlyMax = verificationCodeLimits.perTarget.hour;
    for (let i = 0; i < hourlyMax; i++) {
      await sendImpl("phone", phone, `198.18.10.${i + 1}`, transaction);
      await sendImpl("email", mail, `198.18.20.${i + 1}`, transaction);
      await sequelize.query(
        `UPDATE "IdTokens" SET "updatedAt" = :past ` +
          `WHERE phone = :phone OR email = :mail`,
        {
          replacements: {
            past: moment().subtract(65, "seconds").toDate(),
            phone,
            mail,
          },
          transaction,
        },
      );
    }

    // Next user-initiated verification code for phone and email is blocked.
    for (const [idType, id] of [
      ["phone", phone],
      ["email", mail],
    ] as const) {
      let err: Error | undefined;
      try {
        await sendImpl(idType, id, "198.18.30.99", transaction);
      } catch (e) {
        err = e as Error;
      }
      expect(err?.message).to.equal(targetLimitMessage(idType));
    }

    // Outbound system SMS and email still go through without restriction.
    smsStub.resetHistory();
    emailStub.resetHistory();
    notifyModule.clearNotificationDedupeCache();
    await notifyModule.notify(
      "基础",
      [user.id],
      templates,
      { subject: "匹配成功通知", content: "导师已确认" },
      transaction,
    );
    expect(smsStub.calledOnce).to.equal(true);
    expect(emailStub.calledOnce).to.equal(true);
  });

  it("rolls back quota reservation when SMS dispatch fails", async () => {
    const phone = "+8613987654321";
    smsStub.rejects(new Error("Submail failure"));

    let dispatchErr: Error | undefined;
    try {
      await sequelize.transaction(async (tx) => {
        await sendImpl("phone", phone, "198.18.99.1", tx);
      });
    } catch (err) {
      dispatchErr = err as Error;
    }
    expect(dispatchErr?.message).to.equal("Submail failure");

    const count = await db.VerificationCodeSend.count({
      where: { target: phone },
    });
    expect(count).to.equal(0);
  });
});

describe("setPhoneImpl", () => {
  let transaction: Transaction;
  const token = "123456";
  const phone = "+8613800138000";

  beforeEach(async () => {
    transaction = await sequelize.transaction();
    await db.IdToken.create({ ip: "127.0.0.1", phone, token });
  });

  afterEach(async () => {
    await transaction.rollback();
    await db.IdToken.destroy({ where: { phone } });
    sinon.restore();
  });

  it("should update phone when existing user is not found", async () => {
    const me = await db.User.create({ name: "me user" }, { transaction });

    await setPhoneImpl(phone, token, me, transaction);

    await me.reload({ transaction });
    void expect(me.phone).to.equal(phone);
  });

  it("should throw error when existing user is found and current user already has phone", async () => {
    await db.User.create({ phone, name: "existing user" }, { transaction });
    const me = await db.User.create(
      { phone: "+8613900139000", name: "me user" },
      { transaction },
    );

    try {
      await setPhoneImpl(phone, token, me, transaction);
      expect.fail("Expected error to be thrown");
    } catch (error: any) {
      void expect(error).to.be.instanceOf(TRPCError);
      void expect(error.message).to.include("手机号已经被使用。");
    }
  });

  it("should merge accounts when existing user is found and current user has NO phone (all fields present)", async () => {
    const existingUser = await db.User.create(
      { phone, name: "existing user" },
      { transaction },
    );
    const me = await db.User.create(
      {
        name: "me user",
        email: "me@example.com",
        wechatUnionId: "wechat-id-123",
        password: "hashed-password",
      },
      { transaction },
    );

    await setPhoneImpl(phone, token, me, transaction);

    await me.reload({ transaction });
    void expect(me.email).to.be.null;
    void expect(me.wechatUnionId).to.be.null;
    void expect(me.password).to.be.null;
    void expect(me.mergedTo).to.equal(existingUser.id);

    await existingUser.reload({ transaction });
    void expect(existingUser.email).to.equal("me@example.com");
    void expect(existingUser.wechatUnionId).to.equal("wechat-id-123");
    void expect(existingUser.password).to.equal("hashed-password");
  });

  it("should merge accounts when existing user is found and current user has NO phone (some fields missing)", async () => {
    const existingUser = await db.User.create(
      {
        phone,
        name: "existing user",
        email: "existing@example.com",
        wechatUnionId: "existing-wechat",
        password: "existing-password",
      },
      { transaction },
    );
    const me = await db.User.create({ name: "me user" }, { transaction });

    await setPhoneImpl(phone, token, me, transaction);

    await me.reload({ transaction });
    void expect(me.email).to.be.null;
    void expect(me.wechatUnionId).to.be.null;
    void expect(me.password).to.be.null;
    void expect(me.mergedTo).to.equal(existingUser.id);

    await existingUser.reload({ transaction });
    // existing user keeps its own fields if `me` doesn't have them
    void expect(existingUser.email).to.equal("existing@example.com");
    void expect(existingUser.wechatUnionId).to.equal("existing-wechat");
    void expect(existingUser.password).to.equal("existing-password");
  });

  it("should not copy password when merging into a privileged user", async () => {
    const existingUser = await db.User.create(
      {
        phone,
        name: "privileged existing user",
        roles: ["UserAdmin"],
        password: "old-privileged-password",
      },
      { transaction },
    );
    const me = await db.User.create(
      {
        name: "me user",
        email: "me-priv@example.com",
        password: "new-hashed-password",
      },
      { transaction },
    );

    await setPhoneImpl(phone, token, me, transaction);

    await existingUser.reload({ transaction });
    void expect(existingUser.email).to.equal("me-priv@example.com");
    void expect(existingUser.password).to.be.null;
  });

  it("should copy password on privileged merge in local dev", async () => {
    sinon.stub(isDevModule, "isDev").returns(true);
    const existingUser = await db.User.create(
      {
        phone,
        name: "privileged existing user",
        roles: ["UserAdmin"],
        password: "old-privileged-password",
      },
      { transaction },
    );
    const me = await db.User.create(
      {
        name: "me user",
        email: "me-priv@example.com",
        password: "new-hashed-password",
      },
      { transaction },
    );

    await setPhoneImpl(phone, token, me, transaction);

    await existingUser.reload({ transaction });
    void expect(existingUser.email).to.equal("me-priv@example.com");
    void expect(existingUser.password).to.equal("new-hashed-password");
  });

  it("should retain privileged password on merge in local dev", async () => {
    sinon.stub(isDevModule, "isDev").returns(true);
    const existingUser = await db.User.create(
      {
        phone,
        name: "privileged existing user",
        roles: ["UserAdmin"],
        password: "old-privileged-password",
      },
      { transaction },
    );
    const me = await db.User.create(
      {
        name: "me user",
        email: "me-priv-retain@example.com",
      },
      { transaction },
    );

    await setPhoneImpl(phone, token, me, transaction);

    await existingUser.reload({ transaction });
    void expect(existingUser.email).to.equal("me-priv-retain@example.com");
    void expect(existingUser.password).to.equal("old-privileged-password");
  });
});

describe("resetPasswordImpl", () => {
  const testPhone = "+8613800138000";
  const testEmail = "test@example.com";
  const hashedPassword = "abcdef";
  const testToken = "test-token-123";
  let transaction: Transaction;

  // Helper function to create a test user
  async function createTestUser(
    idType: string,
    id: string,
    roles: string[] = [],
  ) {
    const userData = idType === "phone" ? { phone: id } : { email: id };
    return await db.User.create(
      {
        ...userData,
        name: "Test User",
        roles,
      },
      { transaction },
    );
  }

  // Helper function to create a test ID token
  async function createTestIdToken(idType: string, id: string, token: string) {
    const tokenData = idType === "phone" ? { phone: id } : { email: id };
    return await db.IdToken.create({
      ...tokenData,
      token,
      ip: "127.0.0.1",
    });
  }

  beforeEach(async () => {
    transaction = await sequelize.transaction();
  });

  afterEach(async () => {
    await transaction.rollback();
    await db.IdToken.destroy({
      where: { [Op.or]: [{ phone: testPhone }, { email: testEmail }] },
    });
    sinon.restore();
  });

  describe("phone number password reset", () => {
    it("should throw error for invalid phone format", async () => {
      try {
        await resetPasswordImpl(
          "phone",
          "invalid-phone",
          testToken,
          hashedPassword,
          transaction,
        );
        expect.fail("Expected error to be thrown");
      } catch (error: any) {
        void expect(error).to.be.instanceOf(Error);
        void expect(error.message).to.include("请输入有效的手机号码");
      }
    });

    it("should create new user if user does not exist", async () => {
      await createTestIdToken("phone", testPhone, testToken);

      await resetPasswordImpl(
        "phone",
        testPhone,
        testToken,
        hashedPassword,
        transaction,
      );

      const user = await db.User.findOne({
        where: { phone: testPhone },
        transaction,
      });
      void expect(user).to.not.be.null;
      void expect(user!.phone).to.equal(testPhone);
      void expect(user!.password).to.not.be.null;

      // Verify password is stored as provided (already hashed)
      void expect(user!.password).to.equal(hashedPassword);
    });

    it("should update existing user password", async () => {
      const user = await createTestUser("phone", testPhone);
      await createTestIdToken("phone", testPhone, testToken);

      await resetPasswordImpl(
        "phone",
        testPhone,
        testToken,
        hashedPassword,
        transaction,
      );

      await user.reload({ transaction });
      void expect(user.password).to.not.be.null;

      // Verify password is stored as provided (already hashed)
      void expect(user.password).to.equal(hashedPassword);
    });
  });

  describe("email password reset", () => {
    it("should throw error for invalid email format", async () => {
      try {
        await resetPasswordImpl(
          "email",
          "invalid-email-format",
          testToken,
          hashedPassword,
          transaction,
        );
        expect.fail("Expected error to be thrown");
      } catch (error: any) {
        void expect(error).to.be.instanceOf(Error);
        void expect(error.message).to.include("请输入有效的邮箱地址");
      }
    });

    it("should create new user if user does not exist", async () => {
      await createTestIdToken("email", testEmail, testToken);

      await resetPasswordImpl(
        "email",
        testEmail,
        testToken,
        hashedPassword,
        transaction,
      );

      const user = await db.User.findOne({
        where: { email: testEmail },
        transaction,
      });
      void expect(user).to.not.be.null;
      void expect(user!.email).to.equal(testEmail);
      void expect(user!.password).to.not.be.null;

      // Verify password is stored as provided (already hashed)
      void expect(user!.password).to.equal(hashedPassword);
    });

    it("should update existing user password", async () => {
      const user = await createTestUser("email", testEmail);
      await createTestIdToken("email", testEmail, testToken);

      await resetPasswordImpl(
        "email",
        testEmail,
        testToken,
        hashedPassword,
        transaction,
      );

      await user.reload({ transaction });
      void expect(user.password).to.not.be.null;

      // Verify password is stored as provided (already hashed)
      void expect(user.password).to.equal(hashedPassword);
    });
  });

  describe("privileged user restrictions", () => {
    it("should throw error for UserAdmin role", async () => {
      await createTestUser("phone", testPhone, ["UserAdmin"]);
      await createTestIdToken("phone", testPhone, testToken);

      try {
        await resetPasswordImpl(
          "phone",
          testPhone,
          testToken,
          hashedPassword,
          transaction,
        );
        expect.fail("Expected error to be thrown");
      } catch (error: any) {
        void expect(error).to.be.instanceOf(Error);
        void expect(error.message).to.include("特权用户禁止使用密码登录");
      }
    });

    it("should throw error for GroupAdmin role", async () => {
      await createTestUser("phone", testPhone, ["GroupAdmin"]);
      await createTestIdToken("phone", testPhone, testToken);

      try {
        await resetPasswordImpl(
          "phone",
          testPhone,
          testToken,
          hashedPassword,
          transaction,
        );
        expect.fail("Expected error to be thrown");
      } catch (error: any) {
        void expect(error).to.be.instanceOf(Error);
        void expect(error.message).to.include("特权用户禁止使用密码登录");
      }
    });

    it("should allow privileged user password reset in local dev", async () => {
      sinon.stub(isDevModule, "isDev").returns(true);
      const user = await createTestUser("phone", testPhone, ["UserAdmin"]);
      await createTestIdToken("phone", testPhone, testToken);

      await resetPasswordImpl(
        "phone",
        testPhone,
        testToken,
        hashedPassword,
        transaction,
      );

      await user.reload({ transaction });
      void expect(user.password).to.equal(hashedPassword);
    });
  });

  describe("token validation and cleanup", () => {
    it("should throw error for invalid token", async () => {
      await createTestIdToken("phone", testPhone, "different-token");

      try {
        await resetPasswordImpl(
          "phone",
          testPhone,
          testToken,
          hashedPassword,
          transaction,
        );
        expect.fail("Expected error to be thrown");
      } catch (error: any) {
        void expect(error).to.be.instanceOf(Error);
        void expect(error.message).to.include("手机验证码错误");
      }
    });

    it("should throw error for non-existent token", async () => {
      try {
        await resetPasswordImpl(
          "phone",
          testPhone,
          testToken,
          hashedPassword,
          transaction,
        );
        expect.fail("Expected error to be thrown");
      } catch (error: any) {
        void expect(error).to.be.instanceOf(Error);
        void expect(error.message).to.include("手机验证码错误");
      }
    });

    it("should increment failedAttempts on incorrect token", async () => {
      await createTestIdToken("phone", testPhone, "correct-token");

      try {
        await sequelize.transaction(async (tx) => {
          await resetPasswordImpl(
            "phone",
            testPhone,
            "wrong-token",
            hashedPassword,
            tx,
          );
        });
        expect.fail("Expected error to be thrown");
      } catch (error: any) {
        void expect(error.message).to.include("手机验证码错误");
      }

      const tokenRecord = await db.IdToken.findOne({
        where: { phone: testPhone },
      });
      void expect(tokenRecord!.failedAttempts).to.equal(1);
    });

    it("should lock out token after 5 failures and keep rate limit", async () => {
      await createTestIdToken("phone", testPhone, "correct-token");

      // 4 failed attempts
      for (let i = 0; i < 4; i++) {
        try {
          await sequelize.transaction(async (tx) => {
            await resetPasswordImpl(
              "phone",
              testPhone,
              "wrong-token",
              hashedPassword,
              tx,
            );
          });
        } catch (error: any) {
          void expect(error.message).to.equal("手机验证码错误。");
        }
      }

      // 5th failed attempt locks out the token without deleting the row
      try {
        await sequelize.transaction(async (tx) => {
          await resetPasswordImpl(
            "phone",
            testPhone,
            "wrong-token",
            hashedPassword,
            tx,
          );
        });
        expect.fail("Expected error to be thrown");
      } catch (error: any) {
        void expect(error.message).to.include("手机验证码错误次数过多");
      }

      const tokenRecord = await db.IdToken.findOne({
        where: { phone: testPhone },
      });
      void expect(tokenRecord).to.not.be.null;
      void expect(tokenRecord!.failedAttempts).to.equal(5);

      // 6th attempt even with the correct token must still be rejected
      try {
        await sequelize.transaction(async (tx) => {
          await resetPasswordImpl(
            "phone",
            testPhone,
            "correct-token",
            hashedPassword,
            tx,
          );
        });
        expect.fail("Expected error to be thrown");
      } catch (error: any) {
        void expect(error.message).to.include("手机验证码错误次数过多");
      }

      // Immediately calling sendImpl must still be blocked by the rate limit
      try {
        await sendImpl("phone", testPhone, "127.0.0.1", transaction);
        expect.fail("Expected rate limit error to be thrown");
      } catch (error: any) {
        void expect(error.message).to.include("验证码发送过于频繁，请稍后再试");
      }
    });

    it("should delete token after successful reset", async () => {
      await createTestIdToken("phone", testPhone, testToken);

      await resetPasswordImpl(
        "phone",
        testPhone,
        testToken,
        hashedPassword,
        transaction,
      );

      const token = await db.IdToken.findOne({
        where: { phone: testPhone, token: testToken },
      });
      void expect(token).to.be.null;
    });

    it("should throw error for email with invalid token", async () => {
      await createTestIdToken("email", testEmail, "different-token");

      try {
        await resetPasswordImpl(
          "email",
          testEmail,
          testToken,
          hashedPassword,
          transaction,
        );
        expect.fail("Expected error to be thrown");
      } catch (error: any) {
        void expect(error).to.be.instanceOf(Error);
        void expect(error.message).to.include("邮箱验证码错误");
      }
    });
  });

  describe("transaction handling", () => {
    it("should rollback on error", async () => {
      // Create a user with privileged role to trigger error
      await createTestUser("phone", testPhone, ["UserAdmin"]);
      await createTestIdToken("phone", testPhone, testToken);

      try {
        await resetPasswordImpl(
          "phone",
          testPhone,
          testToken,
          hashedPassword,
          transaction,
        );
        expect.fail("Expected error to be thrown");
      } catch {
        // Expected error
      }
    });
  });
});

import * as notifyModule from "../../api/notify";
import * as checkAndDeleteIdTokenModule from "../../api/checkAndDeleteIdToken";
import { setEmailImpl } from "./idTokens";

describe("setEmailImpl", () => {
  let transaction: Transaction;

  async function createTestUser(email: string | null = null) {
    const userData = email ? { email } : {};
    return await db.User.create(
      {
        ...userData,
        name: "Test User",
      },
      { transaction },
    );
  }

  beforeEach(async () => {
    transaction = await sequelize.transaction();
  });

  afterEach(async () => {
    await transaction.rollback();
    sinon.restore();
  });

  it("should set email for the current user when no existing user has this email", async () => {
    const myUser = await createTestUser();

    let checkStub = checkAndDeleteIdTokenModule.checkAndDeleteIdToken;
    if (checkStub.restore) checkStub.restore();
    checkStub = sinon
      .stub(checkAndDeleteIdTokenModule, "checkAndDeleteIdToken")
      .resolves();

    const notifyStub = sinon
      .stub(notifyModule, "notifyRolesIgnoreError")
      .resolves();

    await setEmailImpl(myUser.id, "new@example.com", "123456", transaction);

    await myUser.reload({ transaction });
    expect(myUser.email).to.equal("new@example.com");

    expect(checkStub.callCount).to.equal(1);
    expect(checkStub.firstCall.args[0]).to.equal("email");
    expect(checkStub.firstCall.args[1]).to.equal("new@example.com");
    expect(checkStub.firstCall.args[2]).to.equal("123456");

    expect(notifyStub.callCount).to.equal(0);
  });

  it("should remove email from existing user and notify when another user has this email", async () => {
    const existingUser = await createTestUser("shared@example.com");
    const myUser = await createTestUser();

    let checkStub = checkAndDeleteIdTokenModule.checkAndDeleteIdToken;
    if (checkStub.restore) checkStub.restore();
    checkStub = sinon
      .stub(checkAndDeleteIdTokenModule, "checkAndDeleteIdToken")
      .resolves();

    const notifyStub = sinon
      .stub(notifyModule, "notifyRolesIgnoreError")
      .resolves();

    await setEmailImpl(myUser.id, "shared@example.com", "123456", transaction);

    await myUser.reload({ transaction });
    expect(myUser.email).to.equal("shared@example.com");

    await existingUser.reload({ transaction });
    void expect(existingUser.email).to.be.null;

    expect(checkStub.callCount).to.equal(1);

    expect(notifyStub.callCount).to.equal(1);
    expect(notifyStub.firstCall.args[0]).to.deep.equal([
      "SystemAlertSubscriber",
    ]);
    expect(notifyStub.firstCall.args[1]).to.equal("邮箱转移通知");
    expect(notifyStub.firstCall.args[2]).to.include(myUser.id);
    expect(notifyStub.firstCall.args[2]).to.include("shared@example.com");
    expect(notifyStub.firstCall.args[2]).to.include(existingUser.id);
  });
});

describe("updateMyPhoneAndPreference", () => {
  const chinaPhone = "+8613800138000";
  const nonChinaPhone = "+12345678901";
  let transaction: Transaction;

  // Helper function to create a test user
  async function createTestUser(
    phone: string | null = null,
    preference: any = null,
  ) {
    const userData = phone ? { phone } : {};
    return await db.User.create(
      {
        ...userData,
        name: "Test User",
        preference,
      },
      { transaction },
    );
  }

  beforeEach(async () => {
    transaction = await sequelize.transaction();
  });

  afterEach(async () => {
    await transaction.rollback();
    sinon.restore();
  });

  it("should update phone for China phone numbers without disabling SMS", async () => {
    const user = await createTestUser(null, { smsDisabled: [] });

    // Function should update phone but not disable SMS
    await updateMyPhoneAndPreference(user.id, null, chinaPhone, transaction);

    await user.reload({ transaction });
    void expect(user.phone).to.equal(chinaPhone);
    void expect(user.preference?.smsDisabled).to.deep.equal([]);
  });

  it("should update phone when user already has phone number without disabling SMS", async () => {
    const user = await createTestUser("+12345678901", {
      smsDisabled: [],
    });

    // Function should update phone but not disable SMS
    await updateMyPhoneAndPreference(
      user.id,
      "+12345678901",
      nonChinaPhone,
      transaction,
    );

    await user.reload({ transaction });
    void expect(user.phone).to.equal(nonChinaPhone);
    void expect(user.preference?.smsDisabled).to.deep.equal([]);
  });

  it("should update phone to China number when user already has phone without disabling SMS", async () => {
    const user = await createTestUser("+12345678901", {
      smsDisabled: [],
    });

    // Function should update phone but not disable SMS
    await updateMyPhoneAndPreference(
      user.id,
      "+12345678901",
      chinaPhone,
      transaction,
    );

    await user.reload({ transaction });
    void expect(user.phone).to.equal(chinaPhone);
    void expect(user.preference?.smsDisabled).to.deep.equal([]);
  });

  it("should disable SMS for non-China phone with no existing phone", async () => {
    const user = await createTestUser(null, { smsDisabled: [] });

    await updateMyPhoneAndPreference(user.id, null, nonChinaPhone, transaction);

    await user.reload({ transaction });
    void expect(user.phone).to.equal(nonChinaPhone);
    void expect(user.preference?.smsDisabled).to.include("基础");
  });

  it("should preserve existing smsDisabled preferences", async () => {
    const existingPreferences = { smsDisabled: ["点赞", "待办事项"] };
    const user = await createTestUser(null, existingPreferences);

    await updateMyPhoneAndPreference(user.id, null, nonChinaPhone, transaction);

    await user.reload({ transaction });
    void expect(user.phone).to.equal(nonChinaPhone);
    void expect(user.preference?.smsDisabled).to.include("基础");
    void expect(user.preference?.smsDisabled).to.include("点赞");
    void expect(user.preference?.smsDisabled).to.include("待办事项");
  });

  it("should handle user with no existing preferences", async () => {
    const user = await createTestUser(null, null);

    await updateMyPhoneAndPreference(user.id, null, nonChinaPhone, transaction);

    await user.reload({ transaction });
    void expect(user.phone).to.equal(nonChinaPhone);
    void expect(user.preference?.smsDisabled).to.deep.equal(["基础"]);
  });
});

describe("idTokens limit admin endpoints", () => {
  const testKey = { scope: "sms", window: "hour" } as const;

  afterEach(async () => {
    sinon.restore();
    await db.VerificationCodeLimitLift.destroy({
      where: { scope: "sms", channel: "sms", subject: "", window: "hour" },
    });
  });

  function makeCaller() {
    return idTokensRouter.createCaller({
      req: { headers: {} } as IncomingMessage,
      res: {} as ServerResponse,
    });
  }

  it("allows only UserAdmin and forbids MentorshipAdmin", async () => {
    const sessionStub = sinon.stub(nextAuthNext, "getServerSession");
    sessionStub.resolves({
      expires: new Date(Date.now() + 60000).toISOString(),
      me: { id: "u1", roles: ["MentorshipAdmin"] },
    } as Session);

    const caller = makeCaller();
    for (const action of [
      () => caller.getLimits(),
      () => caller.setLimitLift({ key: testKey, lifted: true }),
    ]) {
      let forbiddenErr: unknown;
      try {
        await action();
      } catch (err) {
        forbiddenErr = err;
      }
      expect(forbiddenErr).to.be.instanceOf(TRPCError);
      expect((forbiddenErr as TRPCError).code).to.equal("FORBIDDEN");
    }

    sessionStub.resolves({
      expires: new Date(Date.now() + 60000).toISOString(),
      me: { id: "admin1", roles: ["UserAdmin"] },
    } as Session);

    await caller.setLimitLift({ key: testKey, lifted: true });
    const lifted = await caller.getLimits();
    const smsRow = lifted.siteWide.find((s) => s.scope === "sms")!;
    expect(smsRow.hour.key).to.deep.equal(testKey);
    expect(smsRow.hour.liftedUntil).to.be.a("string");

    await caller.setLimitLift({ key: testKey, lifted: false });
    const restored = await caller.getLimits();
    const restoredSms = restored.siteWide.find((s) => s.scope === "sms")!;
    expect(restoredSms.hour.liftedUntil).to.equal(null);
  });
});

describe("idTokens.send slider CAPTCHA enforcement", () => {
  let savedNextAuthSecret: string | undefined;
  const createdEmails: string[] = [];

  beforeEach(() => {
    savedNextAuthSecret = process.env.NEXTAUTH_SECRET;
    process.env.NEXTAUTH_SECRET =
      process.env.NEXTAUTH_SECRET || "test-idtokens-captcha-secret";
    clearSliderCaptchaCachesForTest();
    sinon.stub(emailModule, "email").resolves();
    sinon.stub(tokenModule, "generateToken").resolves(123456);
  });

  afterEach(async () => {
    clearSliderCaptchaCachesForTest();
    sinon.restore();
    if (savedNextAuthSecret === undefined) {
      delete process.env.NEXTAUTH_SECRET;
    } else {
      process.env.NEXTAUTH_SECRET = savedNextAuthSecret;
    }
    if (createdEmails.length > 0) {
      await db.IdToken.destroy({
        where: { email: { [Op.in]: createdEmails } },
      });
      await db.VerificationCodeSend.destroy({
        where: { target: { [Op.in]: createdEmails } },
      });
      createdEmails.length = 0;
    }
  });

  function makeCaller(remoteIp: string) {
    return idTokensRouter.createCaller({
      req: {
        headers: {},
        connection: { remoteAddress: remoteIp },
      } as unknown as IncomingMessage,
      res: {} as ServerResponse,
    });
  }

  it("requires CAPTCHA when unauthenticated and skips if authed", async () => {
    const sessionStub = sinon.stub(nextAuthNext, "getServerSession");
    sessionStub.resolves(null);

    const email1 = `captcha-unauth-${Date.now()}@example.com`;
    createdEmails.push(email1);

    const caller1 = makeCaller("198.51.100.41");
    let missingErr: unknown;
    try {
      await caller1.send({ idType: "email", id: email1 });
    } catch (err) {
      missingErr = err;
    }
    expect(missingErr).to.be.instanceOf(TRPCError);
    expect((missingErr as TRPCError).message).to.equal(
      sliderCaptchaRequiredMessage,
    );

    const passToken = await mintSliderCaptchaPassToken();
    await caller1.send({
      idType: "email",
      id: email1,
      captchaToken: passToken,
    });

    // Replaying the consumed pass token must be rejected.
    const email2 = `captcha-replay-${Date.now()}@example.com`;
    createdEmails.push(email2);
    const caller2 = makeCaller("198.51.100.42");
    let replayErr: unknown;
    try {
      await caller2.send({
        idType: "email",
        id: email2,
        captchaToken: passToken,
      });
    } catch (err) {
      replayErr = err;
    }
    expect(replayErr).to.be.instanceOf(TRPCError);
    expect((replayErr as TRPCError).message).to.equal(
      sliderCaptchaRequiredMessage,
    );

    // Logged-in user binding email post-login does not require CAPTCHA.
    sessionStub.resolves({
      expires: new Date(Date.now() + 60000).toISOString(),
      me: { id: "u1", roles: ["Mentee"] },
    } as Session);
    const email3 = `captcha-authed-${Date.now()}@example.com`;
    createdEmails.push(email3);
    const caller3 = makeCaller("198.51.100.43");
    await caller3.send({ idType: "email", id: email3 });
  });
});
