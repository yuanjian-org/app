import { expect } from "chai";
import sinon from "sinon";
import { hash } from "bcryptjs";
import { randomUUID } from "crypto";
import providers from "./providers";
import db from "../database/db";
import sequelize from "../database/sequelize";
import * as checkAndDeleteIdTokenModule from "../checkAndDeleteIdToken";
import * as isDevModule from "shared/isDev";
import * as whiteLabelModule from "shared/WhiteLabel";
import { CredentialsConfig } from "next-auth/providers/credentials";
import {
  clearSliderCaptchaCachesForTest,
  mintSliderCaptchaPassToken,
} from "../sliderCaptcha";
import { sliderCaptchaErrorCode } from "shared/SliderCaptcha";

describe("Auth Providers", () => {
  let idPasswordProvider: CredentialsConfig<any>;
  let idTokenProvider: CredentialsConfig<any>;
  let savedNextAuthSecret: string | undefined;

  before(() => {
    savedNextAuthSecret = process.env.NEXTAUTH_SECRET;
    process.env.NEXTAUTH_SECRET =
      process.env.NEXTAUTH_SECRET || "test-providers-secret-123456";
    idPasswordProvider = providers.find(
      (p) => p.id === "id-password",
    ) as CredentialsConfig<any>;
    idTokenProvider = providers.find(
      (p) => p.id === "id-token",
    ) as CredentialsConfig<any>;
  });

  after(() => {
    if (savedNextAuthSecret === undefined) {
      delete process.env.NEXTAUTH_SECRET;
    } else {
      process.env.NEXTAUTH_SECRET = savedNextAuthSecret;
    }
  });

  afterEach(() => {
    clearSliderCaptchaCachesForTest();
    sinon.restore();
  });

  describe("id-password provider", () => {
    it("should authorize successfully with correct credentials", async () => {
      let errorCaught: any = null;

      try {
        await sequelize.transaction(async (transaction) => {
          const password = "mysecretpassword";
          const hashedPassword = await hash(password, 10);

          const testEmail = `${randomUUID()}@example.com`;

          const user = await db.User.create(
            {
              email: testEmail,
              name: "Password User",
              password: hashedPassword,
              roles: [],
            },
            { transaction },
          );

          // We need to bypass the transaction isolation for the authorize method
          // which doesn't take a transaction parameter and creates its own or uses default connection.
          // Since authorize reads directly from db without transaction, we must commit to read,
          // OR we can mock db.User.findOne to use the transaction.
          // Let's mock db.User.findOne to inject the transaction so we can rollback later.
          sinon.stub(db.User, "findOne").callsFake((options: any) => {
            return (db.User.findOne as any).wrappedMethod.call(db.User, {
              ...options,
              transaction,
            });
          });

          const result = await idPasswordProvider.authorize!(
            {
              idType: "email",
              id: testEmail,
              password: "mysecretpassword",
              captchaToken: await mintSliderCaptchaPassToken(),
            },
            {} as any,
          );

          expect(result).to.not.equal(null);
          expect(result?.id).to.equal(user.id);

          throw new Error("ROLLBACK_FOR_TEST");
        });
      } catch (e: any) {
        errorCaught = e;
      }

      if (errorCaught?.message !== "ROLLBACK_FOR_TEST") {
        console.error(errorCaught);
      }
      expect(errorCaught?.message).to.equal("ROLLBACK_FOR_TEST");
    });

    it("should fail authorization with incorrect password", async () => {
      let errorCaught: any = null;

      try {
        await sequelize.transaction(async (transaction) => {
          const password = "mysecretpassword";
          const hashedPassword = await hash(password, 10);

          const testEmailWrong = `${randomUUID()}@example.com`;

          await db.User.create(
            {
              email: testEmailWrong,
              name: "Password Wrong User",
              password: hashedPassword,
              roles: [],
            },
            { transaction },
          );

          sinon.stub(db.User, "findOne").callsFake((options: any) => {
            return (db.User.findOne as any).wrappedMethod.call(db.User, {
              ...options,
              transaction,
            });
          });

          const result = await idPasswordProvider.authorize!(
            {
              idType: "email",
              id: testEmailWrong,
              password: "wrongpassword",
              captchaToken: await mintSliderCaptchaPassToken(),
            },
            {} as any,
          );

          expect(result).to.equal(null);

          throw new Error("ROLLBACK_FOR_TEST");
        });
      } catch (e: any) {
        errorCaught = e;
      }

      if (errorCaught?.message !== "ROLLBACK_FOR_TEST") {
        console.error(errorCaught);
      }
      expect(errorCaught?.message).to.equal("ROLLBACK_FOR_TEST");
    });

    it("should fail authorization if user does not exist", async () => {
      sinon.stub(db.User, "findOne").resolves(null);

      const result = await idPasswordProvider.authorize!(
        {
          idType: "email",
          id: "non-existent@example.com",
          password: "password",
          captchaToken: await mintSliderCaptchaPassToken(),
        },
        {} as any,
      );

      expect(result).to.equal(null);
    });

    it("should fail authorization if user has a privileged role", async () => {
      const transaction = await sequelize.transaction();
      try {
        const password = "mysecretpassword";
        const hashedPassword = await hash(password, 10);
        const testEmail = `${randomUUID()}@example.com`;

        await db.User.create(
          {
            email: testEmail,
            name: "Privileged Password User",
            password: hashedPassword,
            roles: ["UserAdmin"],
          },
          { transaction },
        );

        const origFindOne = db.User.findOne.bind(db.User);
        sinon.stub(db.User, "findOne").callsFake((options) => {
          return origFindOne({
            ...options,
            transaction,
          });
        });

        const result = await idPasswordProvider.authorize!(
          {
            idType: "email",
            id: testEmail,
            password,
            captchaToken: await mintSliderCaptchaPassToken(),
          },
          {} as never,
        );

        expect(result).to.equal(null);
      } finally {
        await transaction.rollback();
      }
    });

    it("should allow privileged user password login on demo site", async () => {
      sinon.stub(whiteLabelModule, "whiteLabel").value("demo");
      const password = "mysecretpassword";
      const hashedPassword = await hash(password, 10);
      const testEmail = `${randomUUID()}@example.com`;

      // Create a real user in the database and clean up in finally.
      const user = await db.User.create({
        email: testEmail,
        name: "Demo Privileged User",
        password: hashedPassword,
        roles: ["UserAdmin"],
      });

      try {
        const result = await idPasswordProvider.authorize!(
          {
            idType: "email",
            id: testEmail,
            password,
            captchaToken: await mintSliderCaptchaPassToken(),
          },
          {} as never,
        );

        expect(result).to.not.equal(null);
        expect(result?.id).to.equal(user.id);
      } finally {
        await db.User.destroy({ where: { id: user.id } });
      }
    });

    it("should allow privileged user password login in local dev", async () => {
      sinon.stub(isDevModule, "isDev").returns(true);
      const password = "mysecretpassword";
      const hashedPassword = await hash(password, 10);
      const testEmail = `${randomUUID()}@example.com`;

      // Create a real user in the database and clean up in finally.
      const user = await db.User.create({
        email: testEmail,
        name: "Dev Privileged User",
        password: hashedPassword,
        roles: ["UserAdmin"],
      });

      try {
        const result = await idPasswordProvider.authorize!(
          {
            idType: "email",
            id: testEmail,
            password,
            captchaToken: await mintSliderCaptchaPassToken(),
          },
          {} as never,
        );

        expect(result).to.not.equal(null);
        expect(result?.id).to.equal(user.id);
      } finally {
        await db.User.destroy({ where: { id: user.id } });
      }
    });

    it("should lock out password login after 10 failed attempts", async () => {
      const password = "mysecretpassword";
      const hashedPassword = await hash(password, 10);
      const testEmail = `${randomUUID()}@example.com`;

      const user = await db.User.create({
        email: testEmail,
        name: "Lockout Password User",
        password: hashedPassword,
        roles: [],
      });

      try {
        for (let i = 0; i < 10; i++) {
          const failed = await idPasswordProvider.authorize!(
            {
              idType: "email",
              id: testEmail,
              password: "wrongpassword",
              captchaToken: await mintSliderCaptchaPassToken(),
            },
            {} as never,
          );
          expect(failed).to.equal(null);
        }

        // 11th attempt with the correct password must be rejected while locked
        const lockedResult = await idPasswordProvider.authorize!(
          {
            idType: "email",
            id: testEmail,
            password,
            captchaToken: await mintSliderCaptchaPassToken(),
          },
          {} as never,
        );
        expect(lockedResult).to.equal(null);
      } finally {
        await db.User.destroy({ where: { id: user.id } });
      }
    });

    it("rejects non-string id arrays and invalid types", async () => {
      const password = "mysecretpassword";
      const hashedPassword = await hash(password, 10);
      const testEmail = `${randomUUID()}@example.com`;

      const user = await db.User.create({
        email: testEmail,
        name: "Array Id User",
        password: hashedPassword,
        roles: [],
      });

      try {
        const arrayIdResult = await idPasswordProvider.authorize!(
          {
            idType: "email",
            id: [testEmail, "nonce"] as unknown as string,
            password,
          },
          {} as never,
        );
        expect(arrayIdResult).to.equal(null);

        const badTypeResult = await idPasswordProvider.authorize!(
          {
            idType: "invalid",
            id: testEmail,
            password,
          },
          {} as never,
        );
        expect(badTypeResult).to.equal(null);

        const nonStringPassword = await idPasswordProvider.authorize!(
          {
            idType: "email",
            id: testEmail,
            password: [password] as unknown as string,
          },
          {} as never,
        );
        expect(nonStringPassword).to.equal(null);
      } finally {
        await db.User.destroy({ where: { id: user.id } });
      }
    });

    it("rejects missing or replayed slider CAPTCHA tokens", async () => {
      const findOneSpy = sinon.stub(db.User, "findOne").resolves(null);

      let missingErr: unknown;
      try {
        await idPasswordProvider.authorize!(
          {
            idType: "email",
            id: "user@example.com",
            password: "mysecretpassword",
          },
          {} as never,
        );
      } catch (err) {
        missingErr = err;
      }
      expect((missingErr as Error)?.message).to.equal(sliderCaptchaErrorCode);
      expect(findOneSpy.called).to.equal(false);

      const token = await mintSliderCaptchaPassToken();
      await idPasswordProvider.authorize!(
        {
          idType: "email",
          id: "user@example.com",
          password: "mysecretpassword",
          captchaToken: token,
        },
        {} as never,
      );
      expect(findOneSpy.callCount).to.equal(1);

      let replayErr: unknown;
      try {
        await idPasswordProvider.authorize!(
          {
            idType: "email",
            id: "user@example.com",
            password: "mysecretpassword",
            captchaToken: token,
          },
          {} as never,
        );
      } catch (err) {
        replayErr = err;
      }
      expect((replayErr as Error)?.message).to.equal(sliderCaptchaErrorCode);
      expect(findOneSpy.callCount).to.equal(1);
    });
  });

  describe("id-token provider", () => {
    it("should return an existing user if one exists for the token", async () => {
      let errorCaught: any = null;

      try {
        await sequelize.transaction(async (transaction) => {
          const testPhone = randomUUID();

          const user = await db.User.create(
            {
              phone: testPhone,
              name: "Token User",
              roles: [],
            },
            { transaction },
          );

          const checkStub = sinon
            .stub(checkAndDeleteIdTokenModule, "checkAndDeleteIdToken")
            .resolves();

          // Force sequelize.transaction in authorize to run in our current transaction
          sinon
            .stub(sequelize, "transaction")
            .callsFake(async (callback: any) => {
              return await callback(transaction);
            });

          const result = await idTokenProvider.authorize!(
            {
              idType: "phone",
              id: testPhone,
              token: "123456",
            },
            {} as any,
          );

          expect(result).to.not.equal(null);
          expect(result?.id).to.equal(user.id);
          expect(checkStub.callCount).to.equal(1);

          throw new Error("ROLLBACK_FOR_TEST");
        });
      } catch (e: any) {
        errorCaught = e;
      }

      if (errorCaught?.message !== "ROLLBACK_FOR_TEST") {
        console.error(errorCaught);
      }
      expect(errorCaught?.message).to.equal("ROLLBACK_FOR_TEST");
    });

    it("should create and return a new user if one does not exist for the token", async () => {
      let errorCaught: any = null;

      try {
        await sequelize.transaction(async (transaction) => {
          const checkStub = sinon
            .stub(checkAndDeleteIdTokenModule, "checkAndDeleteIdToken")
            .resolves();

          sinon
            .stub(sequelize, "transaction")
            .callsFake(async (callback: any) => {
              return await callback(transaction);
            });

          const testNewUserEmail = `new-user-token-${randomUUID()}@example.com`;

          const result = await idTokenProvider.authorize!(
            {
              idType: "email",
              id: testNewUserEmail,
              token: "123456",
            },
            {} as any,
          );

          expect(result).to.not.equal(null);
          expect(result?.email).to.equal(testNewUserEmail);
          expect(checkStub.callCount).to.equal(1);

          const createdUser = await db.User.findByPk(result?.id, {
            transaction,
          });
          expect(createdUser).to.not.equal(null);

          throw new Error("ROLLBACK_FOR_TEST");
        });
      } catch (e: any) {
        errorCaught = e;
      }

      if (errorCaught?.message !== "ROLLBACK_FOR_TEST") {
        console.error(errorCaught);
      }
      expect(errorCaught?.message).to.equal("ROLLBACK_FOR_TEST");
    });

    it("rejects array id and invalid types against real DB rows", async () => {
      const victimEmail = `victim-${randomUUID()}@example.com`;
      const attackerEmail = `attacker-${randomUUID()}@example.com`;
      const otpToken = "654321";

      const victim = await db.User.create({
        email: victimEmail,
        name: "Victim Admin",
        roles: ["UserAdmin"],
      });
      await db.IdToken.create({
        email: attackerEmail,
        token: otpToken,
        ip: "127.0.0.1",
      });

      try {
        const arrayIdResult = await idTokenProvider.authorize!(
          {
            idType: "email",
            id: [victimEmail, attackerEmail] as unknown as string,
            token: otpToken,
          },
          {} as never,
        );
        expect(arrayIdResult).to.equal(null);

        const remainingToken = await db.IdToken.findOne({
          where: { email: attackerEmail },
        });
        expect(remainingToken).to.not.equal(null);

        const badTypeResult = await idTokenProvider.authorize!(
          {
            idType: "invalid",
            id: attackerEmail,
            token: otpToken,
          },
          {} as never,
        );
        expect(badTypeResult).to.equal(null);

        const nonStringToken = await idTokenProvider.authorize!(
          {
            idType: "email",
            id: attackerEmail,
            token: [otpToken] as unknown as string,
          },
          {} as never,
        );
        expect(nonStringToken).to.equal(null);
      } finally {
        await db.IdToken.destroy({ where: { email: attackerEmail } });
        await db.User.destroy({ where: { id: victim.id } });
      }
    });
  });
});
