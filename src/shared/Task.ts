import { z } from "zod";
import { zMinUser } from "./User";
import { DateColumn, zDateColumn } from "./DateColumn";
import {
  ExamStateKey,
  formatExamExpiryDate,
  getExamExpiryDate,
  isExamExpired,
} from "./exams";
import { UserState } from "./UserState";
import invariant from "./invariant";

export const zAutoTaskId = z.enum([
  "study-comms",
  "study-handbook",
  "study-interview",
]);
export type AutoTaskId = z.infer<typeof zAutoTaskId>;

export const examToAutoTaskId: Record<ExamStateKey, AutoTaskId> = {
  commsExam: "study-comms",
  handbookExam: "study-handbook",
  menteeInterviewerExam: "study-interview",
};

export const autoTaskIdToExam: Record<AutoTaskId, ExamStateKey> = {
  "study-comms": "commsExam",
  "study-handbook": "handbookExam",
  "study-interview": "menteeInterviewerExam",
};

/**
 * There are two types of tasks:
 * - Auto tasks: created by the system and assigned to a user.
 * - Manual tasks: created by a user and assigned to either another user or
 *   the same user.
 *
 * The task is an auto task if and only if the creator is null.
 */
export const zTask = z.object({
  id: z.number(),

  assignee: zMinUser,
  creator: zMinUser.nullable(),

  // This field is used only when creator is null.
  autoTaskId: zAutoTaskId.nullable(),

  // This field is used only when creator is not null.
  markdown: z.string().nullable(),

  done: z.boolean(),

  updatedAt: zDateColumn,
});
export type Task = z.infer<typeof zTask>;

/**
 * @param assigneeState undefined if the user state is not loaded in frontend
 */
export function getTaskMarkdown(
  t: Task,
  assigneeState: UserState | undefined,
  baseUrl: string,
  now?: Date | DateColumn,
): string {
  if (t.autoTaskId === null) {
    invariant(t.markdown !== null, "both autoTaskId and markdown are null");
    return t.markdown;
  } else if (
    t.autoTaskId === "study-comms" ||
    t.autoTaskId === "study-handbook" ||
    t.autoTaskId === "study-interview"
  ) {
    const base =
      t.autoTaskId === "study-comms"
        ? `[《学生通讯原则》](${baseUrl}/study/comms)自学与评测`
        : t.autoTaskId === "study-handbook"
          ? `[《社会导师手册》](${baseUrl}/study/handbook)自学与评测`
          : `[面试官自学与评测](${baseUrl}/study/interview)`;
    const resource =
      t.autoTaskId === "study-comms"
        ? "学生资料或面试信息"
        : t.autoTaskId === "study-interview"
          ? "面试信息"
          : "学生资料";
    const examPassedAt = assigneeState?.[autoTaskIdToExam[t.autoTaskId]];
    const expiry = getExamExpiryDate(examPassedAt);

    if (t.done || !assigneeState) {
      return `请完成${base}。`;
    } else if (!expiry) {
      // The user has never passed the exam (or stored pass date is invalid).
      return `请完成${base}，之后即可访问相关的${resource}。`;
    } else {
      // The user has passed the exam, which is about to expire or has expired.
      const expired = isExamExpired(examPassedAt, now);
      return (
        `${base}需每年完成一次。你的上次评测结果**${expired ? "已" : "将"}于` +
        `北京时间${formatExamExpiryDate(expiry)}过期**。` +
        `为确保继续访问${resource}，请尽早完成评测。`
      );
    }
  } else {
    invariant(false, "invalid autoTaskId");
  }
}

export function isAutoTask(task: Task) {
  invariant(
    (task.creator !== null) === (task.autoTaskId === null),
    `creator and autoTaskId: ${task.creator} ${task.autoTaskId}`,
  );
  return task.creator === null;
}
