import { Op } from "sequelize";
import db from "../database/db";
import sequelize from "../database/sequelize";
import meetingSequelize from "../database/meetingSequelize";
import { procedure, router } from "../trpc";
import { authIntegration } from "../auth";
import formatMeetingMinutes, {
  isRawMeetingMinutes,
  SPEAKER_STATS_PREFIX,
} from "./formatMeetingMinutes";
import {
  AI_DS_MINUTES_KEY,
  AI_MEETING_TRANSCRIPT_KEY,
  AI_MINUTES_SUMMARY_KEY,
  MEETING_SUMMARY_KEY,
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
  await migrateAiDsMinutesSummaries();
}

const SUBSTANTIAL_TRANSCRIPT_MIN_LENGTH = 100;

/**
 * Migrates displayed meeting summaries to `AI_DS_MINUTES_KEY`:
 * 1. For transcripts that have `AI_MINUTES_SUMMARY_KEY` but no
 *    `AI_DS_MINUTES_KEY`, renames the key to `AI_DS_MINUTES_KEY`.
 * 2. For raw `AI_DS_MINUTES_KEY` rows, formats them into markdown (preserving
 *    any speaker stats prefix from a sibling `AI_MINUTES_SUMMARY_KEY` row).
 *    If a raw row is an empty placeholder on a real call with a substantial
 *    transcript, deletes it so `syncMeetings` can re-download it from Tencent;
 *    silent/short calls are left untouched.
 */
async function migrateAiDsMinutesSummaries() {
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

  // 1. Migrate legacy `AI_MINUTES_SUMMARY_KEY` rows when `AI_DS_MINUTES_KEY`
  //    is absent (e.g. older recordings before Tencent added `ai_ds_minutes`).
  await sequelize.query(
    `
      UPDATE "Summaries" s
      SET "key" = :dsKey
      WHERE s."key" = :oldKey
        AND NOT EXISTS (
          SELECT 1 FROM "Summaries" ds
          WHERE ds."transcriptId" = s."transcriptId"
            AND ds."key" = :dsKey
        );
    `,
    {
      replacements: {
        dsKey: AI_DS_MINUTES_KEY,
        oldKey: AI_MINUTES_SUMMARY_KEY,
      },
    },
  );

  // 2. Format any raw `AI_DS_MINUTES_KEY` rows in place.
  const rawCandidates = await db.Summary.findAll({
    where: {
      key: AI_DS_MINUTES_KEY,
      [Op.or]: [
        { markdown: { [Op.like]: "会议摘要%" } },
        { markdown: { [Op.like]: "会议待办%" } },
      ],
    },
    attributes: ["transcriptId", "markdown", "deletedLength"],
  });

  const rawRows = rawCandidates.filter((r) => isRawMeetingMinutes(r.markdown));
  if (rawRows.length === 0) {
    return;
  }

  const transcriptIds = rawRows.map((r) => r.transcriptId);
  const siblings = await db.Summary.findAll({
    where: {
      transcriptId: { [Op.in]: transcriptIds },
      key: {
        [Op.in]: [
          AI_MINUTES_SUMMARY_KEY,
          AI_MEETING_TRANSCRIPT_KEY,
          MEETING_SUMMARY_KEY,
        ],
      },
    },
    attributes: ["transcriptId", "key", "markdown"],
  });

  const speakerPrefixByTranscript = new Map<string, string>();
  const hasRealTranscript = new Set<string>();
  for (const s of siblings) {
    if (s.key === AI_MINUTES_SUMMARY_KEY) {
      const match = s.markdown.match(SPEAKER_STATS_PREFIX);
      if (match) {
        speakerPrefixByTranscript.set(s.transcriptId, match[0]);
      }
    } else if (s.markdown.trim().length > SUBSTANTIAL_TRANSCRIPT_MIN_LENGTH) {
      hasRealTranscript.add(s.transcriptId);
    }
  }

  const rowsToUpdate: Array<{
    transcriptId: string;
    markdown: string;
    updateInitialLength: boolean;
  }> = [];
  const emptyRealTranscriptIds: string[] = [];

  for (const row of rawRows) {
    const formatted = formatMeetingMinutes(row.markdown);
    if (formatted.length === 0) {
      if (hasRealTranscript.has(row.transcriptId)) {
        emptyRealTranscriptIds.push(row.transcriptId);
      }
      continue;
    }

    const speakerPrefix = speakerPrefixByTranscript.get(row.transcriptId) ?? "";
    rowsToUpdate.push({
      transcriptId: row.transcriptId,
      markdown: speakerPrefix + formatted,
      updateInitialLength: row.deletedLength === 0,
    });
  }

  if (rowsToUpdate.length === 0 && emptyRealTranscriptIds.length === 0) {
    return;
  }

  await sequelize.transaction(async (transaction) => {
    for (const {
      transcriptId,
      markdown,
      updateInitialLength,
    } of rowsToUpdate) {
      await db.Summary.update(
        updateInitialLength
          ? { markdown, initialLength: markdown.length }
          : { markdown },
        {
          where: { transcriptId, key: AI_DS_MINUTES_KEY },
          transaction,
        },
      );
    }

    if (emptyRealTranscriptIds.length > 0) {
      await db.Summary.destroy({
        where: {
          transcriptId: { [Op.in]: emptyRealTranscriptIds },
          key: AI_DS_MINUTES_KEY,
        },
        transaction,
      });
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
