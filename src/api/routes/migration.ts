import { Op } from "sequelize";
import db from "../database/db";
import sequelize from "../database/sequelize";
import meetingSequelize from "../database/meetingSequelize";
import { procedure, router } from "../trpc";
import { authIntegration } from "../auth";
import formatMeetingMinutes, {
  cleanFormattedAiMinutes,
} from "./formatMeetingMinutes";
import {
  AI_DS_MINUTES_KEY,
  AI_MINUTES_SUMMARY_KEY,
  AI_SPEAKER_MINUTES_KEY,
  AI_TOPIC_MINUTES_KEY,
} from "./summaries";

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
  await cleanupEmptyAiMinutesSummaries();
}

const RAW_AI_MINUTES_KEYS = new Set([
  AI_DS_MINUTES_KEY,
  AI_SPEAKER_MINUTES_KEY,
  AI_TOPIC_MINUTES_KEY,
]);

// Threshold above which a non-AI-minutes sibling (e.g. AI Transcript or
// Meeting Summary) is considered a real recorded call rather than mic noise.
const SUBSTANTIAL_TRANSCRIPT_MIN_LENGTH = 100;

/**
 * Cleans up AI meeting minutes summaries affected by Tencent Meeting's updated
 * AI disclaimer:
 * - For real calls that still have substantial sibling transcripts (e.g.
 *   AI Transcript / Meeting Summary), preserves the transcript and deletes only
 *   the empty AI minutes rows so recent calls can be re-synced automatically.
 * - For silent/short calls with no substantial sibling transcripts, deletes the
 *   transcript and all of its summaries.
 * - For non-empty AI minutes summaries, strips leftover AI disclaimers.
 */
async function cleanupEmptyAiMinutesSummaries() {
  const [results] = await sequelize.query(`
    SELECT table_name
    FROM information_schema.tables
    WHERE table_name IN ('Summaries', 'Transcripts');
  `);
  const tables = (
    results as Array<{ table_name?: string; TABLE_NAME?: string }>
  ).map((r) => r.table_name || r.TABLE_NAME);

  if (!tables.includes("Summaries") || !tables.includes("Transcripts")) {
    return;
  }

  const summaries = await db.Summary.findAll({
    where: {
      key: AI_MINUTES_SUMMARY_KEY,
      [Op.or]: [
        { markdown: { [Op.like]: "%AI%生成%" } },
        sequelize.where(sequelize.fn("length", sequelize.col("markdown")), {
          [Op.lt]: 200,
        }),
      ],
    },
    attributes: ["transcriptId", "markdown"],
  });

  const emptyAiTranscriptIds: string[] = [];
  const summariesToUpdate: Array<{ transcriptId: string; markdown: string }> =
    [];

  for (const summary of summaries) {
    const cleaned = cleanFormattedAiMinutes(summary.markdown);
    if (cleaned.length === 0) {
      emptyAiTranscriptIds.push(summary.transcriptId);
    } else if (cleaned !== summary.markdown) {
      summariesToUpdate.push({
        transcriptId: summary.transcriptId,
        markdown: cleaned,
      });
    }
  }

  if (emptyAiTranscriptIds.length === 0 && summariesToUpdate.length === 0) {
    return;
  }

  const transcriptsToDelete: string[] = [];
  const summaryRowsToDelete: Array<{ transcriptId: string; key: string }> = [];

  if (emptyAiTranscriptIds.length > 0) {
    const allSiblings = await db.Summary.findAll({
      where: { transcriptId: { [Op.in]: emptyAiTranscriptIds } },
      attributes: ["transcriptId", "key", "markdown"],
    });
    const siblingsByTranscript = new Map<
      string,
      Array<{ key: string; markdown: string }>
    >();
    for (const row of allSiblings) {
      const list = siblingsByTranscript.get(row.transcriptId) ?? [];
      list.push({ key: row.key, markdown: row.markdown });
      siblingsByTranscript.set(row.transcriptId, list);
    }

    for (const transcriptId of emptyAiTranscriptIds) {
      const rows = siblingsByTranscript.get(transcriptId) ?? [];
      const hasSubstantialSibling = rows.some((row) => {
        if (row.key === AI_MINUTES_SUMMARY_KEY) return false;
        if (RAW_AI_MINUTES_KEYS.has(row.key)) {
          return formatMeetingMinutes(row.markdown).length > 0;
        }
        return row.markdown.trim().length > SUBSTANTIAL_TRANSCRIPT_MIN_LENGTH;
      });

      if (!hasSubstantialSibling) {
        transcriptsToDelete.push(transcriptId);
        continue;
      }

      // Preserve the Transcript and its substantial sibling transcripts; delete
      // only the empty AI minutes rows so syncMeetings can re-fetch them.
      for (const row of rows) {
        const isEmptyRow =
          row.key === AI_MINUTES_SUMMARY_KEY ||
          (RAW_AI_MINUTES_KEYS.has(row.key) &&
            formatMeetingMinutes(row.markdown).length === 0) ||
          row.markdown.trim().length === 0;
        if (isEmptyRow) {
          summaryRowsToDelete.push({ transcriptId, key: row.key });
        }
      }
    }
  }

  await sequelize.transaction(async (transaction) => {
    if (transcriptsToDelete.length > 0) {
      await db.Summary.destroy({
        where: { transcriptId: { [Op.in]: transcriptsToDelete } },
        transaction,
      });
      await db.Transcript.destroy({
        where: { id: { [Op.in]: transcriptsToDelete } },
        transaction,
      });
    }

    for (const { transcriptId, key } of summaryRowsToDelete) {
      await db.Summary.destroy({
        where: { transcriptId, key },
        transaction,
      });
    }

    for (const { transcriptId, markdown } of summariesToUpdate) {
      await db.Summary.update(
        { markdown },
        {
          where: { transcriptId, key: AI_MINUTES_SUMMARY_KEY },
          transaction,
        },
      );
    }
  });
}

/**
 * Copies legacy ShudongUpvotes rows into ShudongReactions with emoji '👍',
 * then drops the obsolete ShudongUpvotes table and ShudongPosts.upvoteCount
 * column once ShudongReactions exists.
 */
async function migrateShudongUpvotes() {
  const [results] = await sequelize.query(`
    SELECT table_name
    FROM information_schema.tables
    WHERE table_name IN ('ShudongUpvotes', 'ShudongReactions');
  `);
  const tables = (
    results as Array<{ table_name?: string; TABLE_NAME?: string }>
  ).map((r) => r.table_name || r.TABLE_NAME);

  if (!tables.includes("ShudongReactions")) {
    return;
  }

  if (tables.includes("ShudongUpvotes")) {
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
