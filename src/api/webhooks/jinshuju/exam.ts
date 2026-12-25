import { whiteLabel } from "shared/WhiteLabel";
import { validateAndDecodeXField } from "../../jinshuju";
import db from "../../database/db";
import moment from "moment";
import { notFoundError } from "../../errors";
import { ExamStateKey } from "shared/exams";
import { examToAutoTaskId } from "shared/Task";
import { Transaction } from "sequelize";

export default async function submit(
  formEntry: Record<string, any>,
  exam: ExamStateKey,
  passingScore: number,
  transaction: Transaction,
) {
  const [userId] = validateAndDecodeXField(whiteLabel, formEntry);

  const score = formEntry.exam_score;
  if (score < passingScore) {
    console.log(`Exam not passed for ${userId}: ${score} < ${passingScore}.`);
    return;
  }

  const u = await db.User.findByPk(userId, {
    attributes: ["id", "state"],
    transaction,
  });
  if (!u) throw notFoundError("用户", userId);

  // Update user state
  await u.update(
    {
      state: {
        ...u.state,
        [exam]: moment().toISOString(),
      },
    },
    { transaction },
  );

  // Update task state
  const autoTaskId = examToAutoTaskId(exam);
  if (autoTaskId) {
    await db.Task.update(
      {
        done: true,
      },
      { where: { assigneeId: userId, autoTaskId }, transaction },
    );
  }
}
