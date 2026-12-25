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

    it("should clean up empty AI minutes and disclaimers", async () => {
      const group = await db.Group.create({
        name: `Migration Summary Group ${crypto.randomUUID()}`,
        public: true,
      });
      const silentTranscriptId = `migration-silent-${crypto.randomUUID()}`;
      const realCallTranscriptId = `migration-real-${crypto.randomUUID()}`;
      const dirtyTranscriptId = `migration-dirty-${crypto.randomUUID()}`;
      const cleanTranscriptId = `migration-clean-${crypto.randomUUID()}`;
      const now = new Date();

      await db.Transcript.bulkCreate([
        {
          id: silentTranscriptId,
          groupId: group.id,
          startedAt: now,
          endedAt: now,
        },
        {
          id: realCallTranscriptId,
          groupId: group.id,
          startedAt: now,
          endedAt: now,
        },
        {
          id: dirtyTranscriptId,
          groupId: group.id,
          startedAt: now,
          endedAt: now,
        },
        {
          id: cleanTranscriptId,
          groupId: group.id,
          startedAt: now,
          endedAt: now,
        },
      ]);

      const emptyMarkdown =
        "### 会议待办\n\n\n内容由 AI 生成，仅供参考\n\n\n### 会议摘要";
      const emptyRawMinutes =
        "会议摘要\n\n\n\n会议待办\n\n暂无会议待办\n\n内容由 AI 生成，仅供参考";
      const realTranscriptText = "侯杰(00:00:18): ".repeat(20);
      const dirtyMarkdown =
        "发言时长（分钟)：小明：20\n" +
        "### 会议待办\n\n\n内容由 AI 生成，仅供参考\n\n\n" +
        "### 会议摘要\n\n\n**主题**\n\n讨论了进展。";
      const cleanMarkdown = "简要讨论了学习计划";

      await db.Summary.bulkCreate([
        {
          transcriptId: silentTranscriptId,
          key: AI_MINUTES_SUMMARY_KEY,
          markdown: emptyMarkdown,
          initialLength: emptyMarkdown.length,
          deletedLength: 0,
        },
        {
          transcriptId: silentTranscriptId,
          key: MEETING_SUMMARY_KEY,
          markdown: "noise",
          initialLength: 5,
          deletedLength: 0,
        },
        {
          transcriptId: realCallTranscriptId,
          key: AI_MINUTES_SUMMARY_KEY,
          markdown: emptyMarkdown,
          initialLength: emptyMarkdown.length,
          deletedLength: 0,
        },
        {
          transcriptId: realCallTranscriptId,
          key: AI_DS_MINUTES_KEY,
          markdown: emptyRawMinutes,
          initialLength: emptyRawMinutes.length,
          deletedLength: 0,
        },
        {
          transcriptId: realCallTranscriptId,
          key: AI_MEETING_TRANSCRIPT_KEY,
          markdown: realTranscriptText,
          initialLength: realTranscriptText.length,
          deletedLength: 0,
        },
        {
          transcriptId: dirtyTranscriptId,
          key: AI_MINUTES_SUMMARY_KEY,
          markdown: dirtyMarkdown,
          initialLength: dirtyMarkdown.length,
          deletedLength: 0,
        },
        {
          transcriptId: cleanTranscriptId,
          key: AI_MINUTES_SUMMARY_KEY,
          markdown: cleanMarkdown,
          initialLength: cleanMarkdown.length,
          deletedLength: 0,
        },
      ]);

      try {
        await migrateDatabase();

        // Silent call with no substantial sibling transcript is left untouched.
        const silentTranscript =
          await db.Transcript.findByPk(silentTranscriptId);
        void expect(silentTranscript).to.not.be.null;
        const silentSummaries = await db.Summary.findAll({
          where: { transcriptId: silentTranscriptId },
        });
        expect(silentSummaries).to.have.lengthOf(2);
        const silentAiSummary = silentSummaries.find(
          (s) => s.key === AI_MINUTES_SUMMARY_KEY,
        );
        expect(silentAiSummary?.markdown).to.equal(emptyMarkdown);

        // Real call with substantial AI Transcript preserves the transcript
        // and deletes only the empty AI minutes rows so it can re-sync.
        const preservedTranscript =
          await db.Transcript.findByPk(realCallTranscriptId);
        void expect(preservedTranscript).to.not.be.null;
        const remainingRealSummaries = await db.Summary.findAll({
          where: { transcriptId: realCallTranscriptId },
        });
        expect(remainingRealSummaries.map((s) => s.key)).to.deep.equal([
          AI_MEETING_TRANSCRIPT_KEY,
        ]);
        expect(remainingRealSummaries[0].markdown).to.equal(realTranscriptText);

        // Non-empty AI minutes summary has disclaimer stripped in place.
        const cleanedSummary = await db.Summary.findOne({
          where: {
            transcriptId: dirtyTranscriptId,
            key: AI_MINUTES_SUMMARY_KEY,
          },
        });
        expect(cleanedSummary?.markdown).to.equal(
          "发言时长（分钟)：小明：20\n" +
            "### 会议摘要\n\n\n**主题**\n\n讨论了进展。",
        );

        // Clean short summary is untouched.
        const untouchedSummary = await db.Summary.findOne({
          where: {
            transcriptId: cleanTranscriptId,
            key: AI_MINUTES_SUMMARY_KEY,
          },
        });
        expect(untouchedSummary?.markdown).to.equal(cleanMarkdown);
      } finally {
        const ids = [
          silentTranscriptId,
          realCallTranscriptId,
          dirtyTranscriptId,
          cleanTranscriptId,
        ];
        await db.Summary.destroy({ where: { transcriptId: ids } });
        await db.Transcript.destroy({ where: { id: ids } });
        await db.Group.destroy({ where: { id: group.id } });
      }
    });
  });
});
