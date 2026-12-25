import { z } from "zod";
import { zMinUser } from "./User";
import { zDateColumn } from "./DateColumn";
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

/**
 * Per auto task: the exam that completes it, the study page path, the task
 * title, and the resource that requires the exam.
 */
export const autoTasks: Record<
  AutoTaskId,
  { exam: ExamStateKey; path: string; title: string; resource: string }
> = {
  "study-comms": {
    exam: "commsExam",
    path: "/study/comms",
    title: "《学生通讯原则》自学与评测",
    resource: "学生资料或面试信息",
  },
  "study-handbook": {
    exam: "handbookExam",
    path: "/study/handbook",
    title: "《社会导师手册》自学与评测",
    resource: "学生资料",
  },
  "study-interview": {
    exam: "menteeInterviewerExam",
    path: "/study/interview",
    title: "面试官自学与评测",
    resource: "面试信息",
  },
};

export function examToAutoTaskId(exam: ExamStateKey): AutoTaskId {
  const id = zAutoTaskId.options.find((id) => autoTasks[id].exam === exam);
  invariant(id, `no auto task for exam ${exam}`);
  return id;
}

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
): string {
  if (t.autoTaskId === null) {
    invariant(t.markdown !== null, "both autoTaskId and markdown are null");
    return t.markdown;
  }

  const { exam, path, title, resource } = autoTasks[t.autoTaskId];
  const base = `[${title}](${baseUrl}${path})`;
  const examPassedAt = assigneeState?.[exam];
  const expiry = getExamExpiryDate(examPassedAt);

  if (t.done || !assigneeState) {
    return `请完成${base}。`;
  } else if (!expiry) {
    // The user has never passed the exam (or the pass date is invalid).
    return `请完成${base}，之后即可访问相关的${resource}。`;
  } else {
    // The exam is about to expire or has expired.
    const verb = isExamExpired(examPassedAt) ? "已" : "将";
    return (
      `${base}需每年完成一次。你的上次评测结果**${verb}于` +
      `北京时间${formatExamExpiryDate(expiry)}过期**。` +
      `为确保继续访问${resource}，请尽早完成评测。`
    );
  }
}

export function isAutoTask(task: Task) {
  invariant(
    (task.creator !== null) === (task.autoTaskId === null),
    `creator and autoTaskId: ${task.creator} ${task.autoTaskId}`,
  );
  return task.creator === null;
}
