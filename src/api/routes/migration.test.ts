import crypto from "crypto";
import { expect } from "chai";
import sinon from "sinon";
import db from "../database/db";
import sequelize from "../database/sequelize";
import meetingSequelize from "../database/meetingSequelize";
import { migrateDatabase } from "./migration";
import {
  AI_DS_MINUTES_KEY,
  AI_MEETING_TRANSCRIPT_KEY,
  AI_MINUTES_SUMMARY_KEY,
  MEETING_SUMMARY_KEY,
} from "./summaries";

describe("migration.ts", () => {
  let sequelizeSyncStub: sinon.SinonStub;
  let meetingSequelizeSyncStub: sinon.SinonStub;

  beforeEach(() => {
    sequelizeSyncStub = sinon.stub(sequelize, "sync").resolves();
    meetingSequelizeSyncStub = sinon.stub(meetingSequelize, "sync").resolves();
  });

  afterEach(() => {
    sinon.restore();
  });

  describe("migrateDatabase", () => {
    it("should migrate MentorBookings and sync dbs", async () => {
      // Simulate pre-migration state where topic and notes were VARCHAR(255).
      await sequelize.query(`
        ALTER TABLE "MentorBookings"
          ALTER COLUMN "topic" TYPE VARCHAR(255),
          ALTER COLUMN "notes" TYPE VARCHAR(255);
      `);

      await migrateDatabase();

      const [columns] = await sequelize.query(`
        SELECT column_name, data_type
        FROM information_schema.columns
        WHERE table_name = 'MentorBookings'
          AND column_name IN ('topic', 'notes');
      `);
      const typedColumns = columns as Array<{
        column_name: string;
        data_type: string;
      }>;
      expect(typedColumns).to.have.lengthOf(2);
      for (const col of typedColumns) {
        expect(col.data_type).to.equal("text");
      }

      void expect(sequelizeSyncStub.calledOnce).to.be.true;
      void expect(sequelizeSyncStub.calledWith({ alter: { drop: false } })).to
        .be.true;

      void expect(meetingSequelizeSyncStub.calledOnce).to.be.true;
      void expect(
        meetingSequelizeSyncStub.calledWith({ alter: { drop: false } }),
      ).to.be.true;
    });

    it("should migrate ShudongUpvotes into ShudongReactions", async () => {
      const userId = crypto.randomUUID();
      const postId = crypto.randomUUID();
      await db.User.create({
        id: userId,
        email: `migration-shudong-${userId}@test.com`,
        name: "Migration Test User",
        roles: ["Mentor"],
      });
      await db.ShudongPost.create({
        id: postId,
        authorId: userId,
        markdown: "Legacy upvote post",
        isAnonymous: false,
      });

      try {
        await sequelize.query(`
          ALTER TABLE "ShudongPosts"
            ADD COLUMN IF NOT EXISTS "upvoteCount" INTEGER NOT NULL DEFAULT 0;
        `);
        await sequelize.query(`
          CREATE TABLE IF NOT EXISTS "ShudongUpvotes" (
            "id" SERIAL PRIMARY KEY,
            "postId" UUID NOT NULL REFERENCES "ShudongPosts" ("id"),
            "userId" UUID NOT NULL REFERENCES "users" ("id"),
            "createdAt" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT NOW()
          );
        `);
        await sequelize.query(
          `
            INSERT INTO "ShudongUpvotes" ("postId", "userId")
            VALUES (:postId, :userId);
          `,
          { replacements: { postId, userId } },
        );

        await migrateDatabase();

        const migrated = await db.ShudongReaction.findOne({
          where: { postId, userId, emoji: "👍" },
        });
        void expect(migrated).to.not.be.null;

        const [tableRows] = await sequelize.query(`
          SELECT table_name
          FROM information_schema.tables
          WHERE table_name = 'ShudongUpvotes';
        `);
        expect(tableRows).to.have.lengthOf(0);

        const [colRows] = await sequelize.query(`
          SELECT column_name
          FROM information_schema.columns
          WHERE table_name = 'ShudongPosts'
            AND column_name = 'upvoteCount';
        `);
        expect(colRows).to.have.lengthOf(0);
      } finally {
        await sequelize.query(`DROP TABLE IF EXISTS "ShudongUpvotes";`);
        await db.ShudongReaction.destroy({ where: { postId, userId } });
        await db.ShudongPost.destroy({ where: { id: postId } });
        await db.User.destroy({ where: { id: userId } });
      }
    });

    it("should migrate AI DS minutes and legacy summary keys", async () => {
      const group = await db.Group.create({
        name: `Migration Summary Group ${crypto.randomUUID()}`,
        public: true,
      });
      const rawDsTranscriptId = `migration-raw-ds-${crypto.randomUUID()}`;
      const legacyTranscriptId = `migration-legacy-${crypto.randomUUID()}`;
      const emptyRealId = `migration-empty-real-${crypto.randomUUID()}`;
      const silentTranscriptId = `migration-silent-${crypto.randomUUID()}`;
      const now = new Date();

      await db.Transcript.bulkCreate([
        {
          id: rawDsTranscriptId,
          groupId: group.id,
          startedAt: now,
          endedAt: now,
        },
        {
          id: legacyTranscriptId,
          groupId: group.id,
          startedAt: now,
          endedAt: now,
        },
        {
          id: emptyRealId,
          groupId: group.id,
          startedAt: now,
          endedAt: now,
        },
        {
          id: silentTranscriptId,
          groupId: group.id,
          startedAt: now,
          endedAt: now,
        },
      ]);

      const rawDsMarkdown =
        "会议摘要\n\n本次会议讨论了进展。\n\n\n" +
        "• 核心议题\n\n - 推进实验。\n\n\n" +
        "会议待办\n\n暂无会议待办\n\n内容由 AI 生成，仅供参考";
      const siblingAiMarkdown =
        "发言时长（分钟)：小明：20，小红：15\n### 会议摘要\n\n旧摘要";
      const legacyFormattedMarkdown =
        "发言时长（分钟)：张三：30\n### 会议摘要\n\n**历史会议**\n\n内容。";
      const emptyRawDsMarkdown =
        "会议摘要\n\n\n\n会议待办\n\n暂无会议待办\n\n内容由 AI 生成，仅供参考";
      const realTranscriptText = "侯杰(00:00:18): ".repeat(20);

      await db.Summary.bulkCreate([
        {
          transcriptId: rawDsTranscriptId,
          key: AI_DS_MINUTES_KEY,
          markdown: rawDsMarkdown,
          initialLength: rawDsMarkdown.length,
          deletedLength: 0,
        },
        {
          transcriptId: rawDsTranscriptId,
          key: AI_MINUTES_SUMMARY_KEY,
          markdown: siblingAiMarkdown,
          initialLength: siblingAiMarkdown.length,
          deletedLength: 0,
        },
        {
          transcriptId: legacyTranscriptId,
          key: AI_MINUTES_SUMMARY_KEY,
          markdown: legacyFormattedMarkdown,
          initialLength: legacyFormattedMarkdown.length,
          deletedLength: 0,
        },
        {
          transcriptId: emptyRealId,
          key: AI_DS_MINUTES_KEY,
          markdown: emptyRawDsMarkdown,
          initialLength: emptyRawDsMarkdown.length,
          deletedLength: 0,
        },
        {
          transcriptId: emptyRealId,
          key: AI_MEETING_TRANSCRIPT_KEY,
          markdown: realTranscriptText,
          initialLength: realTranscriptText.length,
          deletedLength: 0,
        },
        {
          transcriptId: silentTranscriptId,
          key: AI_DS_MINUTES_KEY,
          markdown: emptyRawDsMarkdown,
          initialLength: emptyRawDsMarkdown.length,
          deletedLength: 0,
        },
        {
          transcriptId: silentTranscriptId,
          key: MEETING_SUMMARY_KEY,
          markdown: "noise",
          initialLength: 5,
          deletedLength: 0,
        },
      ]);

      try {
        await migrateDatabase();

        // 1. Raw AI DS Minutes formatted with speaker stats preserved.
        const formattedDs = await db.Summary.findOne({
          where: { transcriptId: rawDsTranscriptId, key: AI_DS_MINUTES_KEY },
        });
        expect(formattedDs?.markdown).to.equal(
          "发言时长（分钟)：小明：20，小红：15\n" +
            "### 会议摘要\n\n\n本次会议讨论了进展。\n\n\n" +
            "**核心议题**\n\n\n- 推进实验。",
        );
        expect(formattedDs?.initialLength).to.equal(
          formattedDs?.markdown.length,
        );

        // 2. Legacy AI_MINUTES_SUMMARY_KEY renamed to AI_DS_MINUTES_KEY.
        const migratedLegacy = await db.Summary.findOne({
          where: { transcriptId: legacyTranscriptId, key: AI_DS_MINUTES_KEY },
        });
        expect(migratedLegacy?.markdown).to.equal(legacyFormattedMarkdown);
        const oldLegacyKey = await db.Summary.findOne({
          where: {
            transcriptId: legacyTranscriptId,
            key: AI_MINUTES_SUMMARY_KEY,
          },
        });
        void expect(oldLegacyKey).to.be.null;

        // 3. Empty raw AI DS Minutes on real call deleted for backfill,
        //    while Transcript and AI Transcript are preserved.
        const emptyRealDs = await db.Summary.findOne({
          where: {
            transcriptId: emptyRealId,
            key: AI_DS_MINUTES_KEY,
          },
        });
        void expect(emptyRealDs).to.be.null;
        const keptRealTranscript = await db.Summary.findOne({
          where: {
            transcriptId: emptyRealId,
            key: AI_MEETING_TRANSCRIPT_KEY,
          },
        });
        expect(keptRealTranscript?.markdown).to.equal(realTranscriptText);

        // 4. Silent/short call left untouched.
        const silentDs = await db.Summary.findOne({
          where: { transcriptId: silentTranscriptId, key: AI_DS_MINUTES_KEY },
        });
        expect(silentDs?.markdown).to.equal(emptyRawDsMarkdown);

        // 5. Idempotency: re-running migrateDatabase keeps results unchanged.
        await migrateDatabase();
        const formattedDsAfterRerun = await db.Summary.findOne({
          where: { transcriptId: rawDsTranscriptId, key: AI_DS_MINUTES_KEY },
        });
        expect(formattedDsAfterRerun?.markdown).to.equal(formattedDs?.markdown);
      } finally {
        const ids = [
          rawDsTranscriptId,
          legacyTranscriptId,
          emptyRealId,
          silentTranscriptId,
        ];
        await db.Summary.destroy({ where: { transcriptId: ids } });
        await db.Transcript.destroy({ where: { id: ids } });
        await db.Group.destroy({ where: { id: group.id } });
      }
    });
  });
});
