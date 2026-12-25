import sequelize from "../database/sequelize";
import meetingSequelize from "../database/meetingSequelize";
import { procedure, router } from "../trpc";
import { authIntegration } from "../auth";
import { DISPLAYED_SUMMARY_KEY } from "../../shared/Summary";

const LEGACY_DISPLAYED_SUMMARY_KEY = "Displayed Summary";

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

  await Promise.resolve();
}

async function migrateData() {
  console.log("Migrating DB data...");

  await renameDisplayedSummaryKey();
}

async function hasTables(names: string[]): Promise<boolean> {
  const [rows] = await sequelize.query(`
    SELECT table_name
    FROM information_schema.tables
    WHERE table_schema = 'public';
  `);
  const tables = (rows as Array<{ table_name: string }>).map(
    (r) => r.table_name,
  );
  return names.every((name) => tables.includes(name));
}

/**
 * Renames legacy `"Displayed Summary"` rows in `"Summaries"` to
 * `DISPLAYED_SUMMARY_KEY` (`"displayed"`).
 */
async function renameDisplayedSummaryKey() {
  if (!(await hasTables(["Summaries"]))) {
    return;
  }

  const replacements = {
    oldKey: LEGACY_DISPLAYED_SUMMARY_KEY,
    newKey: DISPLAYED_SUMMARY_KEY,
  };

  await sequelize.transaction(async (transaction) => {
    // If an unedited new row was created before migration ran, prefer an
    // edited legacy row so user redactions are not lost.
    await sequelize.query(
      `
        DELETE FROM "Summaries" existing
        WHERE existing."key" = :newKey
          AND existing."deletedLength" = 0
          AND EXISTS (
            SELECT 1 FROM "Summaries" legacy
            WHERE legacy."transcriptId" = existing."transcriptId"
              AND legacy."key" = :oldKey
              AND legacy."deletedLength" > 0
          );
      `,
      { replacements, transaction },
    );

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
      { replacements, transaction },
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
      { replacements, transaction },
    );
  });
}
