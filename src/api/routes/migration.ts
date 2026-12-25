import moment from "moment";
import { Op } from "sequelize";
import { isExamAboutToExpire } from "../../shared/exams";
import { AutoTaskId } from "../../shared/Task";
import { UserState } from "../../shared/UserState";
import db from "../database/db";
import sequelize from "../database/sequelize";
import meetingSequelize from "../database/meetingSequelize";
import { procedure, router } from "../trpc";
import { authIntegration } from "../auth";
import {
  getKey2FileAddresses,
  getTmUserIds,
  Key2FileAddresses,
} from "../TencentMeeting";
import formatMeetingMinutes, {
  convertSpeakerStatsToPercentages,
  isRawMeetingMinutes,
  SPEAKER_STATS_PREFIX,
} from "./formatMeetingMinutes";
import { DISPLAYED_SUMMARY_KEY, downloadUrl } from "./summaries";

export default router({
  // TODO: Should we require an Admin auth token separate from integration
  // token?
  migrateDatabase: procedure
    .use(authIntegration())
    .mutation(async () => await migrateDatabase()),
});

export async function migrateDatabase() {
  await migrateSchema();
  await sequelize.sync({ alter: { drop: false } });
  await meetingSequelize.sync({ alter: { drop: false } });
  await migrateData();
}

async function migrateSchema() {
  console.log("Migrating DB schema...");

  // Change MentorBookings topic and notes columns from VARCHAR(255) to TEXT to
  // support values longer than 255 characters.
  await sequelize.query(`
    ALTER TABLE IF EXISTS "MentorBookings"
      ALTER COLUMN "topic" TYPE TEXT,
      ALTER COLUMN "notes" TYPE TEXT;
  `);
}

async function migrateData() {
  console.log("Migrating DB data...");

  await migrateShudongUpvotes();
  await renameLegacySummaryKeys();
  await migrateDisplayedSummaries();
  await migrateSpeakerStatsToPercentages();
  await completePassedExamAutoTasks();
  await restoreOriginalAiMinutes();
}

type ExamAutoTaskStateKey = keyof Pick<UserState, "commsExam" | "handbookExam">;

const AUTO_TASK_EXAM_FIELD: Record<AutoTaskId, ExamAutoTaskStateKey> = {
  "study-comms": "commsExam",
  "study-handbook": "handbookExam",
};

const LEGACY_SUMMARY_KEY_RENAMES: ReadonlyArray<
  readonly [string, keyof Key2FileAddresses]
> = [
  ["智能纪要", "ai_minutes"],
  ["AI Transcript", "ai_meeting_transcripts"],
  ["Meeting Summary", "meeting_summary"],
  ["AI Topic Minutes", "ai_topic_minutes"],
  ["AI Speaker Minutes", "ai_speaker_minutes"],
  ["AI DS Minutes", "ai_ds_minutes"],
];

// Keep HTTP deploy migrations comfortably under nginx's 60s proxy timeout.
const RESTORE_TIME_BUDGET_MS = 40_000;
const RESTORE_BATCH_SIZE = 10;
const MAX_CONSECUTIVE_FAILURES = 20;
const SPEAKER_STATS_UPDATE_BATCH_SIZE = 500;

async function hasTables(names: string[]): Promise<boolean> {
  const [results] = await sequelize.query(
    `
      SELECT table_name
      FROM information_schema.tables
      WHERE table_name IN (:names);
    `,
    { replacements: { names } },
  );
  const tables = (
    results as Array<{ table_name?: string; TABLE_NAME?: string }>
  ).map((r) => r.table_name || r.TABLE_NAME);
  return names.every((name) => tables.includes(name));
}

/**
 * Renames legacy summary keys in `"Summaries"` to their original Tencent
 * Meeting API field names (e.g. `"AI DS Minutes"` -> `"ai_ds_minutes"`).
 */
async function renameLegacySummaryKeys() {
  if (!(await hasTables(["Summaries"]))) {
    return;
  }

  await sequelize.transaction(async (transaction) => {
    for (const [oldKey, newKey] of LEGACY_SUMMARY_KEY_RENAMES) {
      await sequelize.query(
        `
          UPDATE "Summaries" s
          SET "key" = :newKey
          WHERE s."key" = :oldKey
            AND NOT EXISTS (
              SELECT 1 FROM "Summaries" existing
              WHERE existing."transcriptId" = s."transcriptId"
                AND existing."key" = :newKey
            );
        `,
        { replacements: { oldKey, newKey }, transaction },
      );
      await sequelize.query(
        `
          DELETE FROM "Summaries" s
          WHERE s."key" = :oldKey
            AND EXISTS (
              SELECT 1 FROM "Summaries" existing
              WHERE existing."transcriptId" = s."transcriptId"
                AND existing."key" = :newKey
            );
        `,
        { replacements: { oldKey, newKey }, transaction },
      );
    }
  });
}

/**
 * Populates `DISPLAYED_SUMMARY_KEY` while leaving all Tencent archival keys
 * untouched:
 * 1. Copies `"ai_minutes"` as-is for transcripts without `"ai_ds_minutes"`, or
 *    where a user previously edited/redacted `"ai_minutes"`
 *    (`deletedLength > 0`).
 * 2. Formats non-empty `"ai_ds_minutes"` rows into `DISPLAYED_SUMMARY_KEY`
 *    (preserving any speaker stats prefix from sibling `"ai_minutes"` rows).
 */
async function migrateDisplayedSummaries() {
  if (!(await hasTables(["Summaries", "Transcripts"]))) {
    return;
  }

  // 1. Copy `"ai_minutes"` as-is when `"ai_ds_minutes"` is absent or when the
  //    user previously edited `"ai_minutes"`.
  await sequelize.query(
    `
      INSERT INTO "Summaries" (
        "transcriptId", "key", "markdown", "initialLength", "deletedLength",
        "createdAt", "updatedAt"
      )
      SELECT
        s."transcriptId", :displayedKey, s."markdown", s."initialLength",
        s."deletedLength", s."createdAt", s."updatedAt"
      FROM "Summaries" s
      WHERE s."key" = 'ai_minutes'
        AND (
          s."deletedLength" > 0
          OR NOT EXISTS (
            SELECT 1 FROM "Summaries" ds
            WHERE ds."transcriptId" = s."transcriptId"
              AND ds."key" = 'ai_ds_minutes'
          )
        )
      ON CONFLICT ("transcriptId", "key") DO NOTHING;
    `,
    { replacements: { displayedKey: DISPLAYED_SUMMARY_KEY } },
  );

  // 2. Format `"ai_ds_minutes"` rows into `DISPLAYED_SUMMARY_KEY`.
  const dsRows = await db.Summary.findAll({
    where: {
      key: "ai_ds_minutes",
      [Op.and]: sequelize.literal(
        `NOT EXISTS (` +
          `SELECT 1 FROM "Summaries" d ` +
          `WHERE d."transcriptId" = "Summary"."transcriptId" ` +
          `AND d."key" = ${sequelize.escape(DISPLAYED_SUMMARY_KEY)}` +
          `)`,
      ),
    },
    attributes: ["transcriptId", "markdown"],
  });

  if (dsRows.length === 0) {
    return;
  }

  const aiSiblings = await db.Summary.findAll({
    where: {
      transcriptId: { [Op.in]: dsRows.map((r) => r.transcriptId) },
      key: "ai_minutes",
    },
    attributes: ["transcriptId", "markdown"],
  });
  const speakerPrefixByTranscript = new Map<string, string>();
  for (const s of aiSiblings) {
    const match = s.markdown.match(SPEAKER_STATS_PREFIX);
    if (match) {
      const converted = convertSpeakerStatsToPercentages(match[0]);
      if (converted) {
        speakerPrefixByTranscript.set(s.transcriptId, converted);
      }
    }
  }

  const toCreate: Array<{
    transcriptId: string;
    key: string;
    markdown: string;
    initialLength: number;
    deletedLength: number;
  }> = [];

  for (const row of dsRows) {
    const formatted = formatMeetingMinutes(row.markdown);
    if (formatted.length === 0) {
      continue;
    }
    const speakerPrefix = speakerPrefixByTranscript.get(row.transcriptId) ?? "";
    const markdown = speakerPrefix + formatted;
    toCreate.push({
      transcriptId: row.transcriptId,
      key: DISPLAYED_SUMMARY_KEY,
      markdown,
      initialLength: markdown.length,
      deletedLength: 0,
    });
  }

  if (toCreate.length > 0) {
    await db.Summary.bulkCreate(toCreate, { ignoreDuplicates: true });
  }
}

/**
 * Backfills all `"Summaries"` rows that still have a legacy minute-based
 * `发言时长（分钟)` line, deriving integer percentages from the proportions of
 * existing speaker durations.
 */
export async function migrateSpeakerStatsToPercentages() {
  if (!(await hasTables(["Summaries"]))) {
    return;
  }

  const rows = await db.Summary.findAll({
    where: {
      markdown: { [Op.like]: "%发言时长%分钟%" },
    },
    attributes: [
      "transcriptId",
      "key",
      "markdown",
      "initialLength",
      "deletedLength",
    ],
  });

  const updates: Array<{
    transcriptId: string;
    key: string;
    markdown: string;
    initialLength: number;
  }> = [];

  for (const row of rows) {
    const converted = convertSpeakerStatsToPercentages(row.markdown);
    if (converted === row.markdown) {
      continue;
    }
    const delta = converted.length - row.markdown.length;
    const initialLength =
      row.deletedLength === 0
        ? converted.length
        : Math.max(1, row.initialLength + delta);
    updates.push({
      transcriptId: row.transcriptId,
      key: row.key,
      markdown: converted,
      initialLength,
    });
  }

  if (updates.length === 0) {
    return;
  }

  console.log(
    `Migrating speaker stats to percentages for ${updates.length} ` +
      "summary row(s)...",
  );

  await sequelize.transaction(async (transaction) => {
    for (let i = 0; i < updates.length; i += SPEAKER_STATS_UPDATE_BATCH_SIZE) {
      const batch = updates.slice(i, i + SPEAKER_STATS_UPDATE_BATCH_SIZE);
      await sequelize.query(
        `
          UPDATE "Summaries" AS s
          SET
            "markdown" = u."markdown",
            "initialLength" = u."initialLength",
            "updatedAt" = NOW()
          FROM jsonb_to_recordset(CAST(:updates AS jsonb)) AS u(
            "transcriptId" TEXT,
            "key" TEXT,
            "markdown" TEXT,
            "initialLength" INTEGER
          )
          WHERE s."transcriptId" = u."transcriptId"
            AND s."key" = u."key";
        `,
        {
          replacements: { updates: JSON.stringify(batch) },
          transaction,
        },
      );
    }
  });
}

/**
 * Restores original raw `ai_minutes` content from Tencent Meeting API for
 * `"ai_minutes"` rows that still hold formatted markdown, newest first, within
 * a bounded time budget. When a transcript is also missing `"ai_ds_minutes"`
 * and Tencent has `ai_ds_minutes` available, archives the raw `ai_ds_minutes`
 * and upgrades unedited (`deletedLength = 0`) `DISPLAYED_SUMMARY_KEY` rows to
 * the formatted DS summary.
 */
export async function restoreOriginalAiMinutes() {
  if (!process.env.TM_SECRET_ID || !process.env.TM_SECRET_KEY) {
    return;
  }
  if (!(await hasTables(["Summaries", "Transcripts", "MeetingSlots"]))) {
    return;
  }

  const tmUserIds = await getTmUserIds();
  if (tmUserIds.length === 0) {
    return;
  }

  const rows = await db.Summary.findAll({
    where: {
      key: "ai_minutes",
      [Op.not]: {
        [Op.or]: [
          { markdown: { [Op.like]: "会议摘要%" } },
          { markdown: { [Op.like]: "会议待办%" } },
        ],
      },
    },
    include: [
      {
        model: db.Transcript,
        attributes: ["startedAt"],
        required: true,
      },
    ],
    attributes: ["transcriptId", "markdown"],
    order: [[{ model: db.Transcript, as: "transcript" }, "startedAt", "DESC"]],
  });

  const formattedRows = rows.filter((r) => !isRawMeetingMinutes(r.markdown));
  if (formattedRows.length === 0) {
    return;
  }

  const existingDsRows = await db.Summary.findAll({
    where: {
      transcriptId: { [Op.in]: formattedRows.map((r) => r.transcriptId) },
      key: "ai_ds_minutes",
    },
    attributes: ["transcriptId"],
  });
  const existingDsIds = new Set(existingDsRows.map((r) => r.transcriptId));

  console.log(
    `Restoring raw ai_minutes for up to ${formattedRows.length} ` +
      "transcript(s)...",
  );

  const deadline = Date.now() + RESTORE_TIME_BUDGET_MS;
  let consecutiveFailures = 0;

  for (let i = 0; i < formattedRows.length; i += RESTORE_BATCH_SIZE) {
    if (
      Date.now() >= deadline ||
      consecutiveFailures >= MAX_CONSECUTIVE_FAILURES
    ) {
      break;
    }

    const batch = formattedRows.slice(i, i + RESTORE_BATCH_SIZE);
    const outcomes = await Promise.all(
      batch.map((row) =>
        restoreSingleAiMinutes(
          row.transcriptId,
          row.markdown,
          existingDsIds.has(row.transcriptId),
          tmUserIds,
        ),
      ),
    );
    for (const ok of outcomes) {
      consecutiveFailures = ok ? 0 : consecutiveFailures + 1;
    }
  }
}

async function restoreSingleAiMinutes(
  transcriptId: string,
  previousFormattedAi: string,
  hasDsMinutes: boolean,
  tmUserIds: string[],
): Promise<boolean> {
  for (const tmUserId of tmUserIds) {
    try {
      const addrs = await getKey2FileAddresses(transcriptId, tmUserId);
      const txt = addrs.ai_minutes?.find((a) => a.file_type === "txt");
      if (!txt) {
        return false;
      }
      const raw = await downloadUrl(txt.download_address);
      if (typeof raw !== "string" || !isRawMeetingMinutes(raw)) {
        return false;
      }
      await db.Summary.update(
        { markdown: raw, initialLength: raw.length, deletedLength: 0 },
        { where: { transcriptId, key: "ai_minutes" } },
      );

      // Archive missing raw `"ai_ds_minutes"` using the same API response
      // and upgrade unedited `DISPLAYED_SUMMARY_KEY` to formatted DS minutes.
      if (!hasDsMinutes) {
        const dsTxt = addrs.ai_ds_minutes?.find((a) => a.file_type === "txt");
        if (dsTxt) {
          const rawDs = await downloadUrl(dsTxt.download_address);
          if (typeof rawDs === "string" && isRawMeetingMinutes(rawDs)) {
            await db.Summary.findOrCreate({
              where: { transcriptId, key: "ai_ds_minutes" },
              defaults: {
                markdown: rawDs,
                initialLength: rawDs.length,
                deletedLength: 0,
              },
            });
            const formattedDs = formatMeetingMinutes(rawDs);
            if (formattedDs.length > 0) {
              const speakerPrefix = convertSpeakerStatsToPercentages(
                previousFormattedAi.match(SPEAKER_STATS_PREFIX)?.[0] ?? "",
              );
              const displayed = speakerPrefix + formattedDs;
              await db.Summary.update(
                { markdown: displayed, initialLength: displayed.length },
                {
                  where: {
                    transcriptId,
                    key: DISPLAYED_SUMMARY_KEY,
                    deletedLength: 0,
                  },
                },
              );
            }
          }
        }
      }
      return true;
    } catch {
      continue;
    }
  }
  return false;
}

/**
 * Copies legacy ShudongUpvotes rows into ShudongReactions with emoji '👍',
 * then drops the obsolete ShudongUpvotes table and ShudongPosts.upvoteCount
 * column once ShudongReactions exists.
 */
async function migrateShudongUpvotes() {
  if (!(await hasTables(["ShudongReactions"]))) {
    return;
  }

  if (await hasTables(["ShudongUpvotes"])) {
    await sequelize.query(`
      INSERT INTO "ShudongReactions" (
        "postId", "userId", "emoji", "createdAt", "updatedAt"
      )
      SELECT "postId", "userId", '👍', "createdAt", "updatedAt"
      FROM "ShudongUpvotes"
      ON CONFLICT ("postId", "userId", "emoji") DO NOTHING;
    `);
    await sequelize.query(`DROP TABLE IF EXISTS "ShudongUpvotes";`);
  }

  await sequelize.query(`
    ALTER TABLE IF EXISTS "ShudongPosts"
      DROP COLUMN IF EXISTS "upvoteCount";
  `);
}

/**
 * Marks pending exam deadline auto tasks (`study-comms`, `study-handbook`) as
 * complete when the assignee's `user.state` shows the corresponding exam was
 * passed recently (neither expired nor about to expire), repairing tasks left
 * open during the Pipedream webhook outage.
 */
export async function completePassedExamAutoTasks() {
  if (!(await hasTables(["Tasks", "users"]))) {
    return;
  }

  const autoTaskIds = Object.keys(AUTO_TASK_EXAM_FIELD) as AutoTaskId[];

  await sequelize.transaction(async (transaction) => {
    const pendingTasks = await db.Task.findAll({
      where: {
        done: false,
        creatorId: null,
        autoTaskId: { [Op.in]: autoTaskIds },
      },
      attributes: ["id", "autoTaskId"],
      include: [
        {
          association: "assignee",
          attributes: ["id", "state"],
          required: true,
        },
      ],
      transaction,
    });

    const taskIdsToComplete: number[] = [];
    for (const task of pendingTasks) {
      if (!task.autoTaskId || !(task.autoTaskId in AUTO_TASK_EXAM_FIELD)) {
        continue;
      }
      const examField = AUTO_TASK_EXAM_FIELD[task.autoTaskId as AutoTaskId];
      const examPassedAt = task.assignee.state?.[examField];
      if (
        examPassedAt &&
        moment(examPassedAt).isValid() &&
        !isExamAboutToExpire(examPassedAt)
      ) {
        taskIdsToComplete.push(task.id);
      }
    }

    if (taskIdsToComplete.length > 0) {
      console.log(
        `Marking ${taskIdsToComplete.length} passed exam auto task(s) ` +
          "as complete...",
      );
      await db.Task.update(
        { done: true },
        { where: { id: { [Op.in]: taskIdsToComplete } }, transaction },
      );
    }
  });
}
