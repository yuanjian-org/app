import { expect } from "chai";
import sinon from "sinon";
import { hash } from "bcryptjs";
import { randomUUID } from "crypto";
import { Op } from "sequelize";
import providers, { getProviders } from "./providers";
import db from "../database/db";
import sequelize from "../database/sequelize";
import * as checkAndDeleteIdTokenModule from "../checkAndDeleteIdToken";
import * as isDevModule from "shared/isDev";
import * as whiteLabelModule from "shared/WhiteLabel";
import { CredentialsConfig } from "next-auth/providers/credentials";
import {
  authIpHardLimit,
  createCaptchaChallenge,
  escalatedCaptchaDifficulty,
  getCaptchaRequirement,
  recordAuthFailure,
} from "../captcha";
import {
  authTooFrequentMessage,
  captchaInvalidMessage,
  captchaRequiredMessage,
  solveCaptchaChallenge,
} from "shared/captcha";

describe("Auth Providers", function () {
  this.timeout(30000);
  let idPasswordProvider: CredentialsConfig<Record<string, never>>;
  let idTokenProvider: CredentialsConfig<Record<string, never>>;
  const cleanupAttemptKeys: string[] = [];
  const cleanupChallengeIds: string[] = [];

  async function mintSolvedCaptchaToken(idType: "email" | "phone", id: string) {
    const req = await getCaptchaRequirement({ scope: "auth", idType, id });
    const challenge = createCaptchaChallenge(req.difficulty);
    cleanupChallengeIds.push(challenge.challengeToken.split(".")[0]);
    return await solveCaptchaChallenge(challenge, { chunkSize: 65536 });
  }

  before(() => {
    idPasswordProvider = providers.find(
      (p) => p.id === "id-password",
    ) as CredentialsConfig<Record<string, never>>;
    idTokenProvider = providers.find(
      (p) => p.id === "id-token",
    ) as CredentialsConfig<Record<string, never>>;
  });

  afterEach(async () => {
    sinon.restore();
    await db.LoginAttempt.destroy({
      where: {
        key: {
          [Op.in]: [
            "auth:id:email:non-existent@example.com",
            "pwd-lockout:id:email:non-existent@example.com",
            ...cleanupAttemptKeys,
          ],
        },
      },
    });
    cleanupAttemptKeys.length = 0;
    if (cleanupChallengeIds.length > 0) {
      await db.UsedCaptchaChallenge.destroy({
        where: { challengeId: { [Op.in]: cleanupChallengeIds } },
      });
      cleanupChallengeIds.length = 0;
    }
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
          cleanupAttemptKeys.push(
            `auth:id:email:${testEmailWrong}`,
            `pwd-lockout:id:email:${testEmailWrong}`,
          );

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
        cleanupAttemptKeys.push(
          `auth:id:email:${testEmail}`,
          `pwd-lockout:id:email:${testEmail}`,
        );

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
          },
          {} as never,
        );

        expect(result).to.not.equal(null);
        expect(result?.id).to.equal(user.id);
      } finally {
        await db.User.destroy({ where: { id: user.id } });
      }
    });

    it("locks out password login after 10 failures with CAPTCHAs", async () => {
      const password = "mysecretpassword";
      const hashedPassword = await hash(password, 10);
      const testEmail = `${randomUUID()}@example.com`;
      cleanupAttemptKeys.push(
        `auth:id:email:${testEmail}`,
        `pwd-lockout:id:email:${testEmail}`,
      );

      const user = await db.User.create({
        email: testEmail,
        name: "Lockout Password User",
        password: hashedPassword,
        roles: [],
      });

      try {
        for (let i = 0; i < 10; i++) {
          const captchaToken =
            i >= 1
              ? await mintSolvedCaptchaToken("email", testEmail)
              : undefined;
          const failed = await idPasswordProvider.authorize!(
            {
              idType: "email",
              id: testEmail,
              password: "wrongpassword",
              ...(captchaToken ? { captchaToken } : {}),
            },
            {} as never,
          );
          expect(failed).to.equal(null);
        }

        // 11th attempt with the correct password and valid CAPTCHA must still
        // be rejected while the unified LoginAttempt lockout is active.
        const eleventhCaptcha = await mintSolvedCaptchaToken(
          "email",
          testEmail,
        );
        const lockedResult = await idPasswordProvider.authorize!(
          {
            idType: "email",
            id: testEmail,
            password,
            captchaToken: eleventhCaptcha,
          },
          {} as never,
        );
        expect(lockedResult).to.equal(null);
      } finally {
        await db.User.destroy({ where: { id: user.id } });
      }
    });

    it("does not lock out password login after bogus OTP probes", async () => {
      const password = "mysecretpassword";
      const hashedPassword = await hash(password, 10);
      const victimEmail = `${randomUUID()}@example.com`;
      const attackerIp = `198.51.100.${Math.floor(Math.random() * 200) + 10}`;
      cleanupAttemptKeys.push(
        `auth:ip:${attackerIp}`,
        `auth:id:email:${victimEmail}`,
        `pwd-lockout:id:email:${victimEmail}`,
      );

      const victim = await db.User.create({
        email: victimEmail,
        name: "Victim Password User",
        password: hashedPassword,
        roles: [],
      });

      try {
        for (let i = 0; i < 12; i++) {
          try {
            await checkAndDeleteIdTokenModule.checkAndDeleteIdToken(
              "email",
              victimEmail,
              "000000",
              { ip: attackerIp },
            );
          } catch {
            // Expected invalid OTP error
          }
        }

        // Victim logging in with password from their own clean IP succeeds
        // without lockout or CAPTCHA friction.
        const result = await idPasswordProvider.authorize!(
          {
            idType: "email",
            id: victimEmail,
            password,
          },
          {} as never,
        );
        expect(result?.id).to.equal(victim.id);
      } finally {
        await db.User.destroy({ where: { id: victim.id } });
      }
    });

    it("requires CAPTCHA after 1 failure and burns token once", async () => {
      const password = "mysecretpassword";
      const hashedPassword = await hash(password, 10);
      const testEmail = `${randomUUID()}@example.com`;
      cleanupAttemptKeys.push(
        `auth:id:email:${testEmail}`,
        `pwd-lockout:id:email:${testEmail}`,
      );

      const user = await db.User.create({
        email: testEmail,
        name: "Adaptive Captcha User",
        password: hashedPassword,
        roles: [],
      });

      try {
        // 1st wrong attempt reaches password check without CAPTCHA.
        const firstRes = await idPasswordProvider.authorize!(
          {
            idType: "email",
            id: testEmail,
            password: "wrongpassword",
          },
          {} as never,
        );
        expect(firstRes).to.equal(null);

        // 2nd attempt without CAPTCHA must throw even with the right password.
        let missingErr: Error | undefined;
        try {
          await idPasswordProvider.authorize!(
            {
              idType: "email",
              id: testEmail,
              password,
            },
            {} as never,
          );
        } catch (e) {
          missingErr = e as Error;
        }
        expect(missingErr?.message).to.equal(captchaRequiredMessage);

        // Wrong password with a valid CAPTCHA consumes that token permanently.
        const usedOnWrongAttempt = await mintSolvedCaptchaToken(
          "email",
          testEmail,
        );
        const wrongWithCaptcha = await idPasswordProvider.authorize!(
          {
            idType: "email",
            id: testEmail,
            password: "still-wrong-password",
            captchaToken: usedOnWrongAttempt,
          },
          {} as never,
        );
        expect(wrongWithCaptcha).to.equal(null);

        // Replaying the same CAPTCHA token must be rejected.
        let replayErr: Error | undefined;
        try {
          await idPasswordProvider.authorize!(
            {
              idType: "email",
              id: testEmail,
              password,
              captchaToken: usedOnWrongAttempt,
            },
            {} as never,
          );
        } catch (e) {
          replayErr = e as Error;
        }
        expect(replayErr?.message).to.equal(captchaInvalidMessage);

        // Fresh solved CAPTCHA + right password succeeds and clears flag.
        const freshCaptcha = await mintSolvedCaptchaToken("email", testEmail);
        const authorized = await idPasswordProvider.authorize!(
          {
            idType: "email",
            id: testEmail,
            password,
            captchaToken: freshCaptcha,
          },
          {} as never,
        );
        expect(authorized?.id).to.equal(user.id);

        // Next login for this account requires no CAPTCHA.
        const nextLogin = await idPasswordProvider.authorize!(
          {
            idType: "email",
            id: testEmail,
            password,
          },
          {} as never,
        );
        expect(nextLogin?.id).to.equal(user.id);
      } finally {
        await db.User.destroy({ where: { id: user.id } });
      }
    });

    it("enforces IP CAPTCHA against credential stuffing", async () => {
      const botIp = `203.0.113.${Math.floor(Math.random() * 200) + 10}`;
      cleanupAttemptKeys.push(`auth:ip:${botIp}`);

      const reqAwareProviders = getProviders({
        headers: { "x-forwarded-for": botIp },
        connection: { remoteAddress: "127.0.0.1" },
      });
      const reqAwarePasswordProvider = reqAwareProviders.find(
        (p) => p.id === "id-password",
      ) as CredentialsConfig<Record<string, never>>;

      const firstSprayed = `sprayed-0-${randomUUID()}@example.com`;
      cleanupAttemptKeys.push(
        `auth:id:email:${firstSprayed}`,
        `pwd-lockout:id:email:${firstSprayed}`,
      );
      const res = await reqAwarePasswordProvider.authorize!(
        {
          idType: "email",
          id: firstSprayed,
          password: "wrongpassword",
        },
        {} as never,
      );
      expect(res).to.equal(null);

      // Oversized 5KB id returns null cleanly without throwing B-tree SQL error
      const hugeRes = await reqAwarePasswordProvider.authorize!(
        {
          idType: "email",
          id: `${"z".repeat(5000)}@example.com`,
          password: "wrongpassword",
        },
        {} as never,
      );
      expect(hugeRes).to.equal(null);

      const secondSprayed = `sprayed-1-${randomUUID()}@example.com`;
      cleanupAttemptKeys.push(
        `auth:id:email:${secondSprayed}`,
        `pwd-lockout:id:email:${secondSprayed}`,
      );
      let ipCaptchaErr: Error | undefined;
      try {
        await reqAwarePasswordProvider.authorize!(
          {
            idType: "email",
            id: secondSprayed,
            password: "wrongpassword",
          },
          {} as never,
        );
      } catch (e) {
        ipCaptchaErr = e as Error;
      }
      expect(ipCaptchaErr?.message).to.equal(captchaRequiredMessage);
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

    it("caps concurrent pre-solved CAPTCHA burst at 10 checks", async () => {
      const password = "mysecretpassword";
      const hashedPassword = await hash(password, 10);
      const testEmail = `${randomUUID()}@example.com`;
      cleanupAttemptKeys.push(
        `auth:id:email:${testEmail}`,
        `pwd-lockout:id:email:${testEmail}`,
      );

      const user = await db.User.create({
        email: testEmail,
        name: "Concurrent Lockout User",
        password: hashedPassword,
        roles: [],
      });

      try {
        // Pre-solve 14 escalated single-use CAPTCHAs offline and fire them all
        // concurrently in a single parallel burst.
        const tokens: string[] = [];
        for (let i = 0; i < 14; i++) {
          const challenge = createCaptchaChallenge(escalatedCaptchaDifficulty);
          cleanupChallengeIds.push(challenge.challengeToken.split(".")[0]);
          tokens.push(
            await solveCaptchaChallenge(challenge, { chunkSize: 65536 }),
          );
        }

        const findOneSpy = sinon.spy(db.User, "findOne");
        const results = await Promise.all(
          tokens.map(
            async (captchaToken, idx) =>
              await idPasswordProvider.authorize!(
                {
                  idType: "email",
                  id: testEmail,
                  password: `wrong-guess-${idx}`,
                  captchaToken,
                },
                {} as never,
              ),
          ),
        );

        for (const r of results) {
          expect(r).to.equal(null);
        }
        expect(findOneSpy.callCount).to.equal(10);

        // Immediate follow-up with the real password must remain locked out,
        // even with a CAPTCHA solved at the (progressively higher) difficulty
        // now required.
        const { difficulty } = await getCaptchaRequirement({
          scope: "auth",
          idType: "email",
          id: testEmail,
        });
        expect(difficulty).to.be.greaterThan(escalatedCaptchaDifficulty);
        const extraChallenge = createCaptchaChallenge(difficulty);
        cleanupChallengeIds.push(extraChallenge.challengeToken.split(".")[0]);
        const extraToken = await solveCaptchaChallenge(extraChallenge, {
          chunkSize: 65536,
        });
        const locked = await idPasswordProvider.authorize!(
          {
            idType: "email",
            id: testEmail,
            password,
            captchaToken: extraToken,
          },
          {} as never,
        );
        expect(locked).to.equal(null);
      } finally {
        await db.User.destroy({ where: { id: user.id } });
      }
    });

    it("blocks clean-IP zero-CAPTCHA burst while allowing NAT", async () => {
      const natIp = `198.51.100.${Math.floor(Math.random() * 200) + 10}`;
      const botIp = `203.0.113.${Math.floor(Math.random() * 200) + 10}`;
      const password = "mysecretpassword";
      const hashedPassword = await hash(password, 10);
      const emailA = `nat-a-${randomUUID()}@example.com`;
      const emailB = `nat-b-${randomUUID()}@example.com`;
      cleanupAttemptKeys.push(
        `auth:ip:${natIp}`,
        `auth:ip:${botIp}`,
        `auth:id:email:${emailA}`,
        `pwd-lockout:id:email:${emailA}`,
        `auth:id:email:${emailB}`,
        `pwd-lockout:id:email:${emailB}`,
      );

      const userA = await db.User.create({
        email: emailA,
        name: "NAT User A",
        password: hashedPassword,
        roles: [],
      });
      const userB = await db.User.create({
        email: emailB,
        name: "NAT User B",
        password: hashedPassword,
        roles: [],
      });

      try {
        // Two legitimate users on the same shared NAT IP succeed concurrently
        // without triggering false CAPTCHAs.
        const natProvider = getProviders({
          headers: { "x-forwarded-for": natIp },
          connection: { remoteAddress: "127.0.0.1" },
        }).find((p) => p.id === "id-password") as CredentialsConfig<
          Record<string, never>
        >;

        const [resA, resB] = await Promise.all(
          [emailA, emailB].map(
            async (id) =>
              await natProvider.authorize!(
                { idType: "email", id, password },
                {} as never,
              ),
          ),
        );
        expect(resA?.id).to.equal(userA.id);
        expect(resB?.id).to.equal(userB.id);

        // A credential-stuffing bot blasting 6 concurrent unverified requests
        // from one clean IP tests at most 1 password before CAPTCHA activates.
        const botProvider = getProviders({
          headers: { "x-forwarded-for": botIp },
          connection: { remoteAddress: "127.0.0.1" },
        }).find((p) => p.id === "id-password") as CredentialsConfig<
          Record<string, never>
        >;

        const targets = Array.from({ length: 6 }, (_, idx) => {
          const email = `burst-${idx}-${randomUUID()}@example.com`;
          cleanupAttemptKeys.push(
            `auth:id:email:${email}`,
            `pwd-lockout:id:email:${email}`,
          );
          return email;
        });

        const outcomes = await Promise.allSettled(
          targets.map(
            async (email) =>
              await botProvider.authorize!(
                { idType: "email", id: email, password: "wrong-password" },
                {} as never,
              ),
          ),
        );
        const nullReturns = outcomes.filter(
          (o) => o.status === "fulfilled" && o.value === null,
        );
        const captchaRejections = outcomes.filter(
          (o): o is PromiseRejectedResult =>
            o.status === "rejected" &&
            (o.reason as Error).message === captchaRequiredMessage,
        );
        expect(nullReturns.length).to.equal(1);
        expect(captchaRejections.length).to.equal(5);
      } finally {
        await db.User.destroy({
          where: { id: { [Op.in]: [userA.id, userB.id] } },
        });
      }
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

    it("requires CAPTCHA after 1 failed OTP login attempt", async () => {
      const targetEmail = `otp-captcha-${randomUUID()}@example.com`;
      cleanupAttemptKeys.push(`auth:id:email:${targetEmail}`);
      await db.IdToken.create({
        email: targetEmail,
        token: "654321",
        ip: "127.0.0.1",
      });

      let createdUserId: string | undefined;
      try {
        let otpErr: Error | undefined;
        try {
          await idTokenProvider.authorize!(
            {
              idType: "email",
              id: targetEmail,
              token: "000000",
            },
            {} as never,
          );
        } catch (e) {
          otpErr = e as Error;
        }
        expect(otpErr?.message).to.include("验证码错误");

        // 2nd attempt without CAPTCHA must be blocked before OTP verification
        let captchaErr: Error | undefined;
        try {
          await idTokenProvider.authorize!(
            {
              idType: "email",
              id: targetEmail,
              token: "654321",
            },
            {} as never,
          );
        } catch (e) {
          captchaErr = e as Error;
        }
        expect(captchaErr?.message).to.equal(captchaRequiredMessage);

        // Providing a valid solved CAPTCHA + valid OTP succeeds
        const solvedCaptcha = await mintSolvedCaptchaToken(
          "email",
          targetEmail,
        );
        const user = await idTokenProvider.authorize!(
          {
            idType: "email",
            id: targetEmail,
            token: "654321",
            captchaToken: solvedCaptcha,
          },
          {} as never,
        );
        expect(user).to.not.equal(null);
        createdUserId = user?.id;
      } finally {
        await db.IdToken.destroy({ where: { email: targetEmail } });
        if (createdUserId) {
          await db.User.destroy({ where: { id: createdUserId } });
        }
      }
    });
  });

  describe("per-IP hard cap", () => {
    function randomTestIp() {
      const octet = () => Math.floor(Math.random() * 250) + 1;
      return `198.18.${octet()}.${octet()}`;
    }

    function credentialProvidersForIp(ip: string) {
      const list = getProviders({
        headers: { "x-forwarded-for": ip },
        connection: { remoteAddress: "127.0.0.1" },
      });
      const find = (id: string) =>
        list.find((p) => p.id === id) as CredentialsConfig<
          Record<string, never>
        >;
      return { password: find("id-password"), token: find("id-token") };
    }

    async function solveFor(ip: string, id: string) {
      const req = await getCaptchaRequirement({
        scope: "auth",
        ip,
        idType: "email",
        id,
      });
      const challenge = createCaptchaChallenge(req.difficulty);
      cleanupChallengeIds.push(challenge.challengeToken.split(".")[0]);
      return await solveCaptchaChallenge(challenge, { chunkSize: 65536 });
    }

    it("does not count malformed credentials toward the IP", async () => {
      const ip = randomTestIp();
      const key = `auth:ip:${ip}`;
      cleanupAttemptKeys.push(key);
      const { password, token } = credentialProvidersForIp(ip);

      for (const provider of [password, token]) {
        const res = await provider.authorize!(
          {
            idType: "email",
            id: `${"z".repeat(5000)}@example.com`,
            password: "",
            token: "",
          },
          {} as never,
        );
        expect(res).to.equal(null);
      }
      expect(await db.LoginAttempt.findOne({ where: { key } })).to.equal(null);
    });

    it("blocks password login, but not OTP login, at the cap", async () => {
      const ip = randomTestIp();
      const key = `auth:ip:${ip}`;
      const email = `ip-cap-${randomUUID()}@example.com`;
      cleanupAttemptKeys.push(
        key,
        `auth:id:email:${email}`,
        `pwd-lockout:id:email:${email}`,
      );
      await recordAuthFailure({ ip });
      await db.LoginAttempt.update(
        { count: authIpHardLimit },
        { where: { key } },
      );
      const providersForIp = credentialProvidersForIp(ip);

      const password = "mysecretpassword";
      const user = await db.User.create({
        email,
        name: "IP Cap User",
        password: await hash(password, 10),
        roles: [],
      });

      try {
        // Even a correct password with a solved CAPTCHA is rejected.
        let err: Error | undefined;
        try {
          await providersForIp.password.authorize!(
            {
              idType: "email",
              id: email,
              password,
              captchaToken: await solveFor(ip, email),
            },
            {} as never,
          );
        } catch (e) {
          err = e as Error;
        }
        expect(err?.message).to.equal(authTooFrequentMessage);

        // OTP login is already bounded per OTP, so users behind the same IP
        // can still sign in.
        await db.IdToken.create({ email, token: "654321", ip: "127.0.0.1" });
        const otpUser = await providersForIp.token.authorize!(
          {
            idType: "email",
            id: email,
            token: "654321",
            captchaToken: await solveFor(ip, email),
          },
          {} as never,
        );
        expect(otpUser?.id).to.equal(user.id);
      } finally {
        await db.IdToken.destroy({ where: { email } });
        await db.User.destroy({ where: { id: user.id } });
      }
    });
  });
});
