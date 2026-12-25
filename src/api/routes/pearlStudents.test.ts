import { expect } from "chai";
import sinon from "sinon";
import db from "../database/db";
import sequelize from "../database/sequelize";
import { Transaction } from "sequelize";
import {
  clearPearlValidationFailedAttemptsForTest,
  validateImpl,
} from "./pearlStudents";
import * as nextAuthModule from "../../pages/api/auth/[...nextauth]";
import User from "../../shared/User";
import { menteeSourceField } from "../../shared/applicationFields";
import { displayName } from "../../shared/Role";

describe("pearlStudents API routes", () => {
  describe("validateImpl", () => {
    let transaction: Transaction;
    let testUser: any;

    beforeEach(async () => {
      clearPearlValidationFailedAttemptsForTest();
      transaction = await sequelize.transaction();
      testUser = await db.User.create(
        {
          email: "test@example.com",
          name: "Old Name",
          roles: [],
          likes: 0,
          kudos: 0,
          menteeApplication: {},
        },
        { transaction },
      );
      await db.PearlStudent.create(
        {
          pearlId: "P123",
          name: "Test Pearl",
          lowerCaseNationalIdLastFour: "1234",
        },
        { transaction },
      );
    });

    afterEach(async () => {
      sinon.restore();
      clearPearlValidationFailedAttemptsForTest();
      if (transaction) await transaction.rollback();
    });

    it("should successfully validate a matching pearl student and update user fields", async () => {
      await validateImpl(
        testUser,
        "Test Pearl",
        "P123",
        "1234",
        "wechat123",
        transaction,
      );
      const student = await db.PearlStudent.findOne({
        where: { pearlId: "P123" },
        transaction,
      });
      expect(student!.userId).to.equal(testUser.id);
      const user = await db.User.findByPk(testUser.id, { transaction });
      expect(user!.roles).to.include("Mentee");
      expect(user!.name).to.equal("Test Pearl");
      expect(user!.wechat).to.equal("wechat123");
      expect(user!.menteeApplication[menteeSourceField]).to.equal(
        "珍珠生：P123",
      );
    });

    it("should throw error if student details do not match", async () => {
      try {
        await validateImpl(
          testUser,
          "Wrong Name",
          "P123",
          "1234",
          "wechat123",
          transaction,
        );
        expect.fail("Should have thrown error");
      } catch (e: any) {
        expect(e.message).to.equal("珍珠生信息不匹配。");
      }
    });

    it("should throw error if pearl student is already verified", async () => {
      const dummyUser = await db.User.create(
        {
          email: "dummy@example.com",
          name: "Dummy",
          roles: [],
          likes: 0,
          kudos: 0,
          menteeApplication: {},
        },
        { transaction },
      );
      await db.PearlStudent.update(
        { userId: dummyUser.id },
        { where: { pearlId: "P123" }, transaction },
      );
      try {
        await validateImpl(
          testUser,
          "Test Pearl",
          "P123",
          "1234",
          "wechat123",
          transaction,
        );
        expect.fail("Should have thrown error");
      } catch (e: any) {
        expect(e.message).to.equal(
          "此珍珠生号已被验证。请联系" + displayName("UserAdmin") + "。",
        );
      }
    });

    it("should reject claiming a second pearl student identity", async () => {
      await db.PearlStudent.create(
        {
          pearlId: "P456",
          name: "Second Pearl",
          lowerCaseNationalIdLastFour: "5678",
        },
        { transaction },
      );

      await validateImpl(
        testUser,
        "Test Pearl",
        "P123",
        "1234",
        "wechat123",
        transaction,
      );

      try {
        await validateImpl(
          testUser,
          "Second Pearl",
          "P456",
          "5678",
          "wechat123",
          transaction,
        );
        expect.fail("Should have thrown error");
      } catch (e: any) {
        expect(e.message).to.equal("您已验证过珍珠生身份。");
      }
    });

    it("should lock out after 10 failed validation attempts", async () => {
      for (let i = 0; i < 10; i++) {
        try {
          await validateImpl(
            testUser,
            "Test Pearl",
            "P123",
            "0000",
            "wechat123",
            transaction,
          );
          expect.fail("Should have thrown error");
        } catch (e: any) {
          expect(e.message).to.equal("珍珠生信息不匹配。");
        }
      }

      // 11th attempt even with correct details must be rate-limited
      try {
        await validateImpl(
          testUser,
          "Test Pearl",
          "P123",
          "1234",
          "wechat123",
          transaction,
        );
        expect.fail("Should have thrown rate limit error");
      } catch (e: any) {
        expect(e.message).to.equal("验证尝试次数过多，请稍后再试。");
      }
    });

    it("preserves DB roles and menteeStatus when me is stale", async () => {
      await testUser.update(
        {
          roles: ["Volunteer"],
          menteeStatus: "活跃校友",
        },
        { transaction },
      );

      const staleMe: User = {
        id: testUser.id,
        name: testUser.name,
        url: null,
        roles: [],
        email: testUser.email,
        phone: null,
        wechat: null,
        menteeStatus: null,
        pointOfContact: null,
        pointOfContactNote: null,
      };
      const invalidateSpy = sinon.spy(nextAuthModule, "invalidateUserCache");

      await validateImpl(
        staleMe,
        "Test Pearl",
        "P123",
        "1234",
        "wechat123",
        transaction,
      );

      const updated = await db.User.findByPk(testUser.id, { transaction });
      expect(updated?.roles).to.deep.equal(["Volunteer", "Mentee"]);
      expect(updated?.menteeStatus).to.equal("活跃校友");
      expect(invalidateSpy.callCount).to.equal(0);
    });
  });
});
