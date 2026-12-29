import { expect } from "chai";
import sinon from "sinon";
import { Transaction } from "sequelize";
import db from "../database/db";
import sequelize from "../database/sequelize";
import * as checkAndDeleteIdTokenModule from "../../api/checkAndDeleteIdToken";
import { validateImpl } from "./ustcStudents";
import User from "../../shared/User";

import { TRPCError } from "@trpc/server";

describe("ustcStudents.validate", () => {
  afterEach(() => {
    sinon.restore();
  });

  it("should validate and update user", async () => {
    const user = await db.User.create({ name: "Test User", roles: [] });

    const checkStub = sinon
      .stub(checkAndDeleteIdTokenModule, "checkAndDeleteIdToken")
      .resolves();

    // Use a real transaction, wait for it to finish, then assert from db.
    await sequelize.transaction(async (transaction) => {
      await validateImpl(
        user,
        "test@mail.ustc.edu.cn",
        "123456",
        transaction,
        "ustc",
      );
    });

    const updatedUser = await db.User.findByPk(user.id);
    expect(updatedUser?.email).to.equal("test@mail.ustc.edu.cn");
    expect(updatedUser?.roles).to.deep.equal(["Mentee"]);
    expect(updatedUser?.menteeStatus).to.equal("现届学子");

    expect(checkStub.callCount).to.equal(1);
    expect(checkStub.firstCall.args[0]).to.equal("email");
    expect(checkStub.firstCall.args[1]).to.equal("test@mail.ustc.edu.cn");
    expect(checkStub.firstCall.args[2]).to.equal("123456");

    await db.User.destroy({ where: { id: user.id } });
  });

  it("should throw error if email does not end with @mail.ustc.edu.cn", async () => {
    const user = await db.User.create({ name: "Test User", roles: [] });

    let error: any;
    try {
      await sequelize.transaction(async (transaction) => {
        await validateImpl(
          user,
          "test@example.com",
          "123456",
          transaction,
          "ustc",
        );
      });
    } catch (e) {
      error = e;
    }

    expect(error).to.be.instanceOf(TRPCError);
    expect(error.message).to.equal("邮箱必须是中科大邮箱。");

    await db.User.destroy({ where: { id: user.id } });
  });

  it("should keep existing menteeStatus if it is already set", async () => {
    const user = await db.User.create({
      name: "Test User",
      roles: [],
      menteeStatus: "活跃校友",
    });

    sinon.stub(checkAndDeleteIdTokenModule, "checkAndDeleteIdToken").resolves();

    await sequelize.transaction(async (transaction) => {
      await validateImpl(
        user,
        "test2@mail.ustc.edu.cn",
        "123456",
        transaction,
        "ustc",
      );
    });

    const updatedUser = await db.User.findByPk(user.id);
    expect(updatedUser?.menteeStatus).to.equal("活跃校友");
    expect(updatedUser?.roles).to.deep.equal(["Mentee"]);
    expect(updatedUser?.email).to.equal("test2@mail.ustc.edu.cn");

    await db.User.destroy({ where: { id: user.id } });
  });

  it("should reject validation when whiteLabel is not ustc", async () => {
    const user = await db.User.create({ name: "Test User", roles: [] });

    let error: unknown;
    try {
      await sequelize.transaction(async (transaction) => {
        await validateImpl(
          user,
          "test3@mail.ustc.edu.cn",
          "123456",
          transaction,
          "yuantu",
        );
      });
    } catch (e) {
      error = e;
    }

    expect(error).to.be.instanceOf(TRPCError);
    void expect(error).to.have.property(
      "message",
      "没有权限访问学生认证 test3@mail.ustc.edu.cn。",
    );

    await db.User.destroy({ where: { id: user.id } });
  });

  it("should reject validation when USTC email is already bound to another user", async () => {
    const email = `dup-${Date.now()}@mail.ustc.edu.cn`;
    const existing = await db.User.create({
      name: "Existing Student",
      email,
      roles: ["Mentee"],
      menteeStatus: "现届学子",
    });
    const user = await db.User.create({ name: "Second User", roles: [] });

    sinon.stub(checkAndDeleteIdTokenModule, "checkAndDeleteIdToken").resolves();

    let error: unknown;
    try {
      await sequelize.transaction(async (transaction) => {
        await validateImpl(user, email, "123456", transaction, "ustc");
      });
    } catch (e) {
      error = e;
    }

    expect(error).to.be.instanceOf(TRPCError);
    void expect(error).to.have.property(
      "message",
      "此邮箱已被其他账号验证。请联系用户管理员。",
    );

    await db.User.destroy({ where: { id: [existing.id, user.id] } });
  });

  describe("with stale session user", () => {
    let transaction: Transaction;

    beforeEach(async () => {
      transaction = await sequelize.transaction();
    });

    afterEach(async () => {
      await transaction.rollback();
    });

    it("preserves DB roles and menteeStatus when me is stale", async () => {
      const dbUser = await db.User.create(
        {
          name: "Test User",
          roles: ["Volunteer"],
          menteeStatus: "活跃校友",
        },
        { transaction },
      );

      const staleMe: User = {
        id: dbUser.id,
        name: dbUser.name,
        url: null,
        roles: [],
        email: null,
        phone: null,
        wechat: null,
        menteeStatus: null,
        pointOfContact: null,
        pointOfContactNote: null,
      };

      sinon
        .stub(checkAndDeleteIdTokenModule, "checkAndDeleteIdToken")
        .resolves();

      await validateImpl(
        staleMe,
        `stale-${Date.now()}@mail.ustc.edu.cn`,
        "123456",
        transaction,
        "ustc",
      );

      const updatedUser = await db.User.findByPk(dbUser.id, { transaction });
      expect(updatedUser?.roles).to.deep.equal(["Volunteer", "Mentee"]);
      expect(updatedUser?.menteeStatus).to.equal("活跃校友");
    });
  });

  describe("case-insensitive email validation", () => {
    let transaction: Transaction;

    beforeEach(async () => {
      transaction = await sequelize.transaction();
    });

    afterEach(async () => {
      sinon.restore();
      await transaction.rollback();
    });

    it("rejects mixed-case duplicate USTC email", async () => {
      const slug = `DupCase-${Date.now()}`;
      const existing = await db.User.create(
        {
          name: "Existing Student",
          email: `${slug.toLowerCase()}@mail.ustc.edu.cn`,
          roles: ["Mentee"],
          menteeStatus: "现届学子",
        },
        { transaction },
      );
      const secondUser = await db.User.create(
        { name: "Second User", roles: [] },
        { transaction },
      );

      sinon
        .stub(checkAndDeleteIdTokenModule, "checkAndDeleteIdToken")
        .resolves();

      let error: unknown;
      try {
        await validateImpl(
          secondUser,
          `${slug}@mail.ustc.edu.cn`,
          "123456",
          transaction,
          "ustc",
        );
      } catch (e) {
        error = e;
      }

      expect(error).to.be.instanceOf(TRPCError);
      void expect(error).to.have.property(
        "message",
        "此邮箱已被其他账号验证。请联系用户管理员。",
      );

      const unchanged = await db.User.findByPk(secondUser.id, { transaction });
      expect(unchanged?.roles).to.deep.equal([]);
      void expect(unchanged?.email).to.be.null;
      void expect(unchanged?.menteeStatus).to.be.null;
      void expect(existing.id).to.be.a("string");
    });

    it("normalizes USTC email to lowercase when validating", async () => {
      const user = await db.User.create(
        { name: "Test User", roles: [] },
        { transaction },
      );
      const mixedEmail = `Upper-${Date.now()}@MAIL.USTC.EDU.CN`;

      sinon
        .stub(checkAndDeleteIdTokenModule, "checkAndDeleteIdToken")
        .resolves();

      await validateImpl(user, mixedEmail, "123456", transaction, "ustc");

      const updatedUser = await db.User.findByPk(user.id, { transaction });
      expect(updatedUser?.email).to.equal(mixedEmail.toLowerCase());
      expect(updatedUser?.roles).to.deep.equal(["Mentee"]);
      expect(updatedUser?.menteeStatus).to.equal("现届学子");
    });
  });
});
