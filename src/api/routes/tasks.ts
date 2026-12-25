import { procedure, router } from "../trpc";
import { authUser } from "../auth";
import { z } from "zod";
import db from "../database/db";
import {
  AutoTaskId,
  autoTasks,
  isAutoTask,
  Task,
  zAutoTaskId,
  zTask,
} from "../../shared/Task";
import {
  taskAttributes,
  taskInclude,
} from "../database/models/attributesAndIncludes";
import {
  generalBadRequestError,
  noPermissionError,
  notFoundError,
} from "../errors";
import sequelize from "../database/sequelize";
import { zDateColumn } from "../../shared/DateColumn";
import moment from "moment";
import { Op, Transaction } from "sequelize";
import { isExamAboutToExpire } from "../../shared/exams";
import { features } from "../../shared/Features";
import { UserState } from "../../shared/UserState";
import { scheduleNotificationBeforeSavingData } from "./scheduledNotifications";
import { whereMentorshipIsOngoing } from "./mentorships";
import { isCandidatePending, mentorInterviewActiveDays } from "./interviews";
import { isPermittedtoAccessMentee, isPermittedtoAccessMentor } from "./users";
import { isPermitted } from "../../shared/Role";
import User from "../../shared/User";

async function isPermittedToAssignTask(
  me: User,
  assigneeId: string,
  transaction?: Transaction,
): Promise<boolean> {
  return (
    assigneeId === me.id ||
    isPermitted(me.roles, "MentorshipAdmin") ||
    (await isPermittedtoAccessMentee(me, assigneeId, transaction)) ||
    (await isPermittedtoAccessMentor(me, assigneeId, transaction))
  );
}

export async function listImpl(
  me: User,
  assigneeIds: string[],
  includeTasksCreatedByMe: boolean,
  includeDoneTasks: boolean,
  transaction?: Transaction,
): Promise<Task[]> {
  for (const assigneeId of assigneeIds) {
    if (
      assigneeId !== me.id &&
      // For mentors, only mentorship managers can see their tasks.
      !isPermitted(me.roles, "MentorshipAdmin") &&
      // For mentees, only mentorship managers and mentors can see their
      // tasks.
      !(await isPermittedtoAccessMentee(me, assigneeId, transaction))
    ) {
      throw noPermissionError("待办事项");
    }
  }

  return (
    await db.Task.findAll({
      where: {
        [Op.or]: [
          ...assigneeIds.map((assigneeId) => ({ assigneeId })),
          ...(includeTasksCreatedByMe ? [{ creatorId: me.id }] : []),
        ],
        ...(!includeDoneTasks && { done: false }),
      },
      attributes: taskAttributes,
      include: taskInclude,
      transaction,
    })
  ).map((n) => castTask(n));
}

const list = procedure
  .use(authUser())
  .input(
    z.object({
      assigneeIds: z.array(z.string().uuid()),
      includeTasksCreatedByMe: z.boolean(),
      includeDoneTasks: z.boolean(),
    }),
  )
  .output(z.array(zTask))
  .query(
    async ({
      ctx: { me },
      input: { assigneeIds, includeTasksCreatedByMe, includeDoneTasks },
    }) => {
      return await sequelize.transaction(async (transaction) => {
        return await listImpl(
          me,
          assigneeIds,
          includeTasksCreatedByMe,
          includeDoneTasks,
          transaction,
        );
      });
    },
  );

/**
 * We need this pseudo function because id and updatedAt are defined as an
 * optional field in the model but required by the zod type.
 */
export function castTask(n: unknown): Task {
  return zTask.parse(n);
}

export async function createImpl(
  me: User,
  assigneeId: string,
  markdown: string,
  transaction: Transaction,
): Promise<void> {
  if (markdown.trim().length === 0) {
    throw generalBadRequestError("待办事项不能为空。");
  }

  if (!(await isPermittedToAssignTask(me, assigneeId, transaction))) {
    throw noPermissionError("待办事项");
  }

  // Must schedule before saving data. See the callee's comment.
  await scheduleNotificationBeforeSavingData("Task", assigneeId, transaction);

  await db.Task.create(
    {
      creatorId: me.id,
      assigneeId,
      markdown: markdown.trim(),
      done: false,
    },
    { transaction },
  );
}

const create = procedure
  .use(authUser())
  .input(
    z.object({
      assigneeId: z.string().uuid(),
      markdown: z.string(),
    }),
  )
  .mutation(async ({ ctx: { me }, input: { assigneeId, markdown } }) => {
    await sequelize.transaction(async (transaction) => {
      await createImpl(me, assigneeId, markdown, transaction);
    });
  });

export async function updateImpl(
  me: User,
  id: number,
  assigneeId: string,
  markdown: string,
  transaction: Transaction,
): Promise<void> {
  if (markdown.trim().length === 0) {
    throw generalBadRequestError("待办事项不能为空。");
  }

  const taskRow = await db.Task.findByPk(id, {
    attributes: taskAttributes,
    include: taskInclude,
    transaction,
  });
  const task = taskRow ? castTask(taskRow) : null;
  checkForUpdate(task, me);

  if (assigneeId !== task.assignee.id) {
    // Only the creator or a MentorshipAdmin may reassign a task to another
    // user, and only to an assignee they are permitted to assign tasks to.
    if (
      task.creator?.id !== me.id &&
      !isPermitted(me.roles, "MentorshipAdmin")
    ) {
      throw noPermissionError("待办事项");
    }
    if (!(await isPermittedToAssignTask(me, assigneeId, transaction))) {
      throw noPermissionError("待办事项");
    }
  }

  // Must schedule before saving data. See the callee's comment.
  await scheduleNotificationBeforeSavingData("Task", assigneeId, transaction);

  await db.Task.update(
    {
      assigneeId,
      markdown: markdown.trim(),
    },
    {
      where: { id },
      transaction,
    },
  );
}

const update = procedure
  .use(authUser())
  .input(
    z.object({
      id: z.number().int(),
      assigneeId: z.string().uuid(),
      markdown: z.string(),
    }),
  )
  .mutation(async ({ ctx: { me }, input: { id, assigneeId, markdown } }) => {
    await sequelize.transaction(async (transaction) => {
      await updateImpl(me, id, assigneeId, markdown, transaction);
    });
  });

export async function updateDoneImpl(
  me: User,
  id: number,
  done: boolean,
  transaction: Transaction,
): Promise<void> {
  const taskRow = await db.Task.findByPk(id, {
    attributes: taskAttributes,
    include: taskInclude,
    transaction,
  });
  const task = taskRow ? castTask(taskRow) : null;
  checkForUpdate(task, me);
  await db.Task.update(
    { done },
    {
      where: { id },
      transaction,
    },
  );
}

const updateDone = procedure
  .use(authUser())
  .input(
    z.object({
      id: z.number().int(),
      done: z.boolean(),
    }),
  )
  .mutation(async ({ ctx: { me }, input: { id, done } }) => {
    await sequelize.transaction(async (transaction) => {
      await updateDoneImpl(me, id, done, transaction);
    });
  });

function checkForUpdate(task: Task | null, me: User): asserts task is Task {
  if (!task) throw notFoundError("待办事项");

  if (
    isAutoTask(task) ||
    (task.assignee.id !== me.id && task.creator?.id !== me.id)
  ) {
    throw noPermissionError("待办事项");
  }
}

export async function getLastTasksUpdatedAtImpl(
  me: User,
  transaction?: Transaction,
): Promise<Date> {
  const ret = await db.Task.max("updatedAt", {
    where: {
      assigneeId: me.id,
      creatorId: isAutoTaskOrCreatorIsOther(me.id),
      done: false,
    },
    transaction,
  });
  return (ret as Date | null) ?? moment(0).toDate();
}

/**
 * @return excludes tasks that are done or created by the current user.
 */
const getLastTasksUpdatedAt = procedure
  .use(authUser())
  .output(zDateColumn)
  .query(async ({ ctx: { me } }) => {
    return await sequelize.transaction(async (transaction) => {
      return await getLastTasksUpdatedAtImpl(me, transaction);
    });
  });

export function isAutoTaskOrCreatorIsOther(assigneeId: string) {
  return { [Op.or]: [{ [Op.eq]: null }, { [Op.ne]: assigneeId }] };
}

export default router({
  list,
  create,
  update,
  updateDone,
  getLastTasksUpdatedAt,
});

/**
 * Opens exam auto tasks for users who need them, and closes pending ones that
 * are no longer needed (exam passed, user out of scope, or exams disabled).
 * - study-comms: mentors of ongoing mentorships and active interviewers
 * - study-handbook: mentors of ongoing relational mentorships
 * - study-interview: active interviewers
 */
export async function createAutoTasks(transaction: Transaction) {
  const scope: Record<AutoTaskId, Set<string>> = {
    "study-comms": new Set(),
    "study-handbook": new Set(),
    "study-interview": new Set(),
  };
  const states = new Map<string, UserState | null>();

  if (features.exams) {
    const mentorships = await db.Mentorship.findAll({
      where: whereMentorshipIsOngoing(),
      attributes: ["transactional"],
      include: [{ association: "mentor", attributes: ["id", "state"] }],
      transaction,
    });
    for (const { mentor, transactional } of mentorships) {
      states.set(mentor.id, mentor.state);
      scope["study-comms"].add(mentor.id);
      if (!transactional) scope["study-handbook"].add(mentor.id);
    }

    if (features.interviews) {
      for (const u of await findActiveInterviewers(transaction)) {
        states.set(u.id, u.state);
        scope["study-comms"].add(u.id);
        scope["study-interview"].add(u.id);
      }
    }
  }

  for (const autoTaskId of zAutoTaskId.options) {
    const { exam } = autoTasks[autoTaskId];
    const assigneeIds = [...scope[autoTaskId]].filter((id) =>
      isExamAboutToExpire(states.get(id)?.[exam]),
    );

    await db.Task.update(
      { done: true },
      {
        where: {
          autoTaskId,
          creatorId: null,
          done: false,
          // Op.notIn with an empty array matches nothing, so omit it.
          ...(assigneeIds.length > 0 && {
            assigneeId: { [Op.notIn]: assigneeIds },
          }),
        },
        transaction,
      },
    );

    for (const id of assigneeIds) {
      await createAutoTask(id, autoTaskId, transaction);
    }
  }
}

async function findActiveInterviewers(transaction: Transaction) {
  const interviews = await db.Interview.findAll({
    // Pre-filter in SQL; isCandidatePending() below has the final say.
    where: {
      [Op.or]: [
        { type: "MenteeInterview", "$interviewee.menteeStatus$": null },
        {
          type: "MentorInterview",
          createdAt: {
            [Op.gt]: moment()
              .subtract(mentorInterviewActiveDays, "days")
              .toDate(),
          },
        },
      ],
    },
    attributes: ["id", "type", "createdAt"],
    include: [
      {
        association: "interviewee",
        attributes: ["roles", "menteeStatus", "volunteerApplication"],
        required: true,
      },
      {
        association: "feedbacks",
        attributes: ["id"],
        include: [
          {
            association: "interviewer",
            attributes: ["id", "state"],
            required: true,
          },
        ],
      },
    ],
    transaction,
  });

  return interviews
    .filter((i) => isCandidatePending(i.type, i.interviewee, [i.createdAt]))
    .flatMap((i) => i.feedbacks.map((f) => f.interviewer));
}

export async function createAutoTask(
  assigneeId: string,
  autoTaskId: AutoTaskId,
  transaction: Transaction,
) {
  const task = await db.Task.findOne({
    where: { assigneeId, autoTaskId },
    attributes: ["id", "done"],
    transaction,
  });

  // Do nothing if the task is already created and pending.
  if (task && !task.done) {
    console.log(`AutoTask ${autoTaskId} for ${assigneeId} is already created`);
    return;
  }

  console.log(`creating AutoTask ${autoTaskId} for user ${assigneeId}`);

  // Must schedule before saving data. See the callee's comment.
  await scheduleNotificationBeforeSavingData("Task", assigneeId, transaction);

  // Sequelize's upsert() doesn't work because it can't deal with the id column.
  if (task) {
    await task.update({ done: false }, { transaction });
  } else {
    await db.Task.create(
      {
        assigneeId,
        autoTaskId,
        done: false,
      },
      { transaction },
    );
  }
}
