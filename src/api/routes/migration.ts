import { Op } from "sequelize";
import db from "../database/db";
import sequelize from "../database/sequelize";
import meetingSequelize from "../database/meetingSequelize";
import { procedure, router } from "../trpc";
import { authIntegration } from "../auth";
import { cleanFormattedAiMinutes } from "./formatMeetingMinutes";
import { AI_MINUTES_SUMMARY_KEY } from "./summaries";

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

/**
 * Deletes AI meeting minutes summaries (and their transcripts and sibling
 * summaries) that became effectively empty once Tencent Meeting's AI
 * disclaimer is stripped, and removes leftover AI disclaimers from non-empty
 * summaries.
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

  const emptyTranscriptIds: string[] = [];
  const summariesToUpdate: Array<{ transcriptId: string; markdown: string }> =
    [];

  for (const summary of summaries) {
    const cleaned = cleanFormattedAiMinutes(summary.markdown);
    if (cleaned.length === 0) {
      emptyTranscriptIds.push(summary.transcriptId);
    } else if (cleaned !== summary.markdown) {
      summariesToUpdate.push({
        transcriptId: summary.transcriptId,
        markdown: cleaned,
      });
    }
  }

  if (emptyTranscriptIds.length === 0 && summariesToUpdate.length === 0) {
    return;
  }

  await sequelize.transaction(async (transaction) => {
    if (emptyTranscriptIds.length > 0) {
      await db.Summary.destroy({
        where: { transcriptId: { [Op.in]: emptyTranscriptIds } },
        transaction,
      });
      await db.Transcript.destroy({
        where: { id: { [Op.in]: emptyTranscriptIds } },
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
