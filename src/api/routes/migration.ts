import { Op } from "sequelize";
import db from "../database/db";
import sequelize from "../database/sequelize";
import meetingSequelize from "../database/meetingSequelize";
import { procedure, router } from "../trpc";
import { authIntegration } from "../auth";
import { getKey2FileAddresses, getTmUserIds } from "../TencentMeeting";
import formatMeetingMinutes, {
  isRawMeetingMinutes,
  SPEAKER_STATS_PREFIX,
} from "./formatMeetingMinutes";
import {
  AI_DS_MINUTES_KEY,
  AI_MINUTES_SUMMARY_KEY,
  DISPLAYED_SUMMARY_KEY,
  downloadUrl,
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
  await migrateDisplayedSummaries();
  await restoreOriginalAiMinutes();
}

// Keep HTTP deploy migrations comfortably under nginx's 60s proxy timeout.
const RESTORE_TIME_BUDGET_MS = 40_000;
const RESTORE_BATCH_SIZE = 10;
const MAX_CONSECUTIVE_FAILURES = 20;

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
 * Populates `DISPLAYED_SUMMARY_KEY` while leaving all Tencent archival keys
 * (`AI_DS_MINUTES_KEY`, `AI_MINUTES_SUMMARY_KEY`, etc.) untouched:
 * 1. Copies `AI_MINUTES_SUMMARY_KEY` as-is for transcripts without
 *    `AI_DS_MINUTES_KEY`, or where a user previously edited/redacted
 *    `AI_MINUTES_SUMMARY_KEY` (`deletedLength > 0`).
 * 2. Formats non-empty `AI_DS_MINUTES_KEY` rows into `DISPLAYED_SUMMARY_KEY`
 *    (preserving any speaker stats prefix from sibling `AI_MINUTES_SUMMARY_KEY`
 *    rows).
 */
async function migrateDisplayedSummaries() {
  if (!(await hasTables(["Summaries", "Transcripts"]))) {
    return;
  }

  // 1. Copy `AI_MINUTES_SUMMARY_KEY` as-is when `AI_DS_MINUTES_KEY` is absent
  //    or when the user previously edited `AI_MINUTES_SUMMARY_KEY`.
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
      WHERE s."key" = :aiKey
        AND (
          s."deletedLength" > 0
          OR NOT EXISTS (
            SELECT 1 FROM "Summaries" ds
            WHERE ds."transcriptId" = s."transcriptId"
              AND ds."key" = :dsKey
          )
        )
      ON CONFLICT ("transcriptId", "key") DO NOTHING;
    `,
    {
      replacements: {
        displayedKey: DISPLAYED_SUMMARY_KEY,
        aiKey: AI_MINUTES_SUMMARY_KEY,
        dsKey: AI_DS_MINUTES_KEY,
      },
    },
  );

  // 2. Format `AI_DS_MINUTES_KEY` rows into `DISPLAYED_SUMMARY_KEY`.
  const dsRows = await db.Summary.findAll({
    where: {
      key: AI_DS_MINUTES_KEY,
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
      key: AI_MINUTES_SUMMARY_KEY,
    },
    attributes: ["transcriptId", "markdown"],
  });
  const speakerPrefixByTranscript = new Map<string, string>();
  for (const s of aiSiblings) {
    const match = s.markdown.match(SPEAKER_STATS_PREFIX);
    if (match) {
      speakerPrefixByTranscript.set(s.transcriptId, match[0]);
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
 * Restores original raw `ai_minutes` content from Tencent Meeting API for
 * `AI_MINUTES_SUMMARY_KEY` rows that still hold formatted markdown, newest
 * first, within a bounded time budget. When a transcript is also missing
 * `AI_DS_MINUTES_KEY` and Tencent has `ai_ds_minutes` available, archives the
 * raw `ai_ds_minutes` and upgrades unedited (`deletedLength = 0`)
 * `DISPLAYED_SUMMARY_KEY` rows to the formatted DS summary.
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
      key: AI_MINUTES_SUMMARY_KEY,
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
      key: AI_DS_MINUTES_KEY,
    },
    attributes: ["transcriptId"],
  });
  const existingDsIds = new Set(existingDsRows.map((r) => r.transcriptId));

  console.log(
    `Restoring raw ${AI_MINUTES_SUMMARY_KEY} for up to ` +
      `${formattedRows.length} transcript(s)...`,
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
        { where: { transcriptId, key: AI_MINUTES_SUMMARY_KEY } },
      );

      // Archive missing raw `AI_DS_MINUTES_KEY` using the same API response
      // and upgrade unedited `DISPLAYED_SUMMARY_KEY` to formatted DS minutes.
      if (!hasDsMinutes) {
        const dsTxt = addrs.ai_ds_minutes?.find((a) => a.file_type === "txt");
        if (dsTxt) {
          const rawDs = await downloadUrl(dsTxt.download_address);
          if (typeof rawDs === "string" && isRawMeetingMinutes(rawDs)) {
            await db.Summary.findOrCreate({
              where: { transcriptId, key: AI_DS_MINUTES_KEY },
              defaults: {
                markdown: rawDs,
                initialLength: rawDs.length,
                deletedLength: 0,
              },
            });
            const formattedDs = formatMeetingMinutes(rawDs);
            if (formattedDs.length > 0) {
              const speakerPrefix =
                previousFormattedAi.match(SPEAKER_STATS_PREFIX)?.[0] ?? "";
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
