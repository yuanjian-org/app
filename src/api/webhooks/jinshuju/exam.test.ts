import { whiteLabel } from "shared/WhiteLabel";
import { expect } from "chai";
import db from "../../database/db";
import sequelize from "../../database/sequelize";
import { Transaction } from "sequelize";
import { AutoTaskId } from "../../../shared/Task";
import submitExam from "./exam";
import { encodeXField } from "../../jinshuju";

describe("exam webhook", () => {
  let userId: string;
  let taskId: number;
  let transaction: Transaction;

  beforeEach(async () => {
    process.env.NEXTAUTH_SECRET = "test-secret";
    transaction = await sequelize.transaction();

    // Create a test user
    await db.User.create(
      {
        email: "test2@example.com",
        name: "Test User",
        roles: [],
      },
      { transaction },
    );

    const user = await db.User.findOne({
      where: { email: "test2@example.com" },
      transaction,
    });
    userId = user!.id;

    // Create a test task for the user
    const task = await db.Task.create(
      {
        assigneeId: userId,
        autoTaskId: "study-comms" as AutoTaskId,
        done: false,
      },
      { transaction },
    );
    taskId = task.id;
  });

  afterEach(async () => {
    // Clean up test data
    if (transaction) await transaction.rollback();
  });

  describe("successful exam submission", () => {
    it("should update user state and mark comms exam task as done", async () => {
      const formEntry = {
        x_field_1: encodeXField(whiteLabel, "tester", userId),
        exam_score: 85,
      };

      await submitExam(formEntry, "commsExam", 80, transaction);

      // Verify user state was updated
      const updatedUser = await db.User.findByPk(userId, { transaction });
      expect(updatedUser?.state?.commsExam).to.be.a("string");
      void expect(new Date(updatedUser!.state!.commsExam!)).to.be.instanceOf(
        Date,
      );

      // Verify task was marked as done
      const updatedTask = await db.Task.findByPk(taskId, { transaction });
      void expect(updatedTask?.done).to.be.true;
    });

    it(
      "should update user state and mark study-interview task as done " +
        "when menteeInterviewerExam passes",
      async () => {
        const interviewTask = await db.Task.create(
          {
            assigneeId: userId,
            autoTaskId: "study-interview",
            done: false,
          },
          { transaction },
        );
        const formEntry = {
          x_field_1: encodeXField(whiteLabel, "tester", userId),
          exam_score: 110,
        };

        await submitExam(formEntry, "menteeInterviewerExam", 110, transaction);

        const updatedUser = await db.User.findByPk(userId, { transaction });
        expect(updatedUser?.state?.menteeInterviewerExam).to.be.a("string");

        const updatedTask = await db.Task.findByPk(interviewTask.id, {
          transaction,
        });
        void expect(updatedTask?.done).to.be.true;

        // The unrelated study-comms task must stay open.
        const commsTask = await db.Task.findByPk(taskId, { transaction });
        void expect(commsTask?.done).to.be.false;
      },
    );
  });
});
