import axios from "axios";
import crypto from "crypto";
import { expect } from "chai";
import sinon from "sinon";
import db from "../database/db";
import sequelize from "../database/sequelize";
import meetingSequelize from "../database/meetingSequelize";
import * as tencentMeetingModule from "../TencentMeeting";
import { migrateDatabase, restoreOriginalAiMinutes } from "./migration";
import { DISPLAYED_SUMMARY_KEY } from "./summaries";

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

    it("migrates displayed summaries and restores raw AI minutes", async () => {
      const group = await db.Group.create({
        name: `Migration Summary Group ${crypto.randomUUID()}`,
        public: true,
      });
      const rawDsTranscriptId = `migration-raw-ds-${crypto.randomUUID()}`;
      const editedTranscriptId = `migration-edited-${crypto.randomUUID()}`;
      const legacyDownloadId = `migration-legacy-dl-${crypto.randomUUID()}`;
      const legacyTranscriptId = `migration-legacy-${crypto.randomUUID()}`;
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
          id: editedTranscriptId,
          groupId: group.id,
          startedAt: new Date(now.getTime() - 500),
          endedAt: now,
        },
        {
          id: legacyDownloadId,
          groupId: group.id,
          startedAt: new Date(now.getTime() - 750),
          endedAt: now,
        },
        {
          id: legacyTranscriptId,
          groupId: group.id,
          startedAt: new Date(now.getTime() - 1000),
          endedAt: now,
        },
        {
          id: silentTranscriptId,
          groupId: group.id,
          startedAt: new Date(now.getTime() - 2000),
          endedAt: now,
        },
      ]);

      const rawDsMarkdown =
        "会议摘要\n\n本次会议讨论了进展。\n\n\n" +
        "• 核心议题\n\n - 推进实验。\n\n\n" +
        "会议待办\n\n暂无会议待办\n\n内容由 AI 生成，仅供参考";
      const siblingAiMarkdown =
        "发言时长（分钟)：小明：20，小红：15\n### 会议摘要\n\n旧摘要";
      const editedAiMarkdown =
        "发言时长（分钟)：小明：20\n### 会议摘要\n\n用户脱敏后的内容。";
      const legacyFormattedMarkdown =
        "发言时长（分钟)：张三：30\n### 会议摘要\n\n**历史会议**\n\n内容。";
      const emptyRawDsMarkdown =
        "会议摘要\n\n\n\n会议待办\n\n暂无会议待办\n\n内容由 AI 生成，仅供参考";

      await db.Summary.bulkCreate([
        {
          transcriptId: rawDsTranscriptId,
          key: "AI DS Minutes",
          markdown: rawDsMarkdown,
          initialLength: rawDsMarkdown.length,
          deletedLength: 0,
        },
        {
          transcriptId: rawDsTranscriptId,
          key: "智能纪要",
          markdown: siblingAiMarkdown,
          initialLength: siblingAiMarkdown.length,
          deletedLength: 0,
        },
        {
          transcriptId: editedTranscriptId,
          key: "AI DS Minutes",
          markdown: rawDsMarkdown,
          initialLength: rawDsMarkdown.length,
          deletedLength: 0,
        },
        {
          transcriptId: editedTranscriptId,
          key: "智能纪要",
          markdown: editedAiMarkdown,
          initialLength: editedAiMarkdown.length + 12,
          deletedLength: 12,
        },
        {
          transcriptId: legacyDownloadId,
          key: "智能纪要",
          markdown: legacyFormattedMarkdown,
          initialLength: legacyFormattedMarkdown.length,
          deletedLength: 0,
        },
        {
          transcriptId: legacyTranscriptId,
          key: "智能纪要",
          markdown: legacyFormattedMarkdown,
          initialLength: legacyFormattedMarkdown.length,
          deletedLength: 5,
        },
        {
          transcriptId: silentTranscriptId,
          key: "AI DS Minutes",
          markdown: emptyRawDsMarkdown,
          initialLength: emptyRawDsMarkdown.length,
          deletedLength: 0,
        },
        {
          transcriptId: silentTranscriptId,
          key: "Meeting Summary",
          markdown: "noise",
          initialLength: 5,
          deletedLength: 0,
        },
      ]);

      const prevSecretId = process.env.TM_SECRET_ID;
      const prevSecretKey = process.env.TM_SECRET_KEY;

      try {
        // Without TM credentials, migration populates DISPLAYED_SUMMARY_KEY
        // cleanly without touching raw archival keys.
        delete process.env.TM_SECRET_ID;
        delete process.env.TM_SECRET_KEY;
        await migrateDatabase();

        // 1. Legacy keys renamed to Tencent API field names; displayed summary
        //    formatted from ai_ds_minutes with speaker stats, while raw
        //    ai_ds_minutes stays unmodified.
        const displayedFromDs = await db.Summary.findOne({
          where: {
            transcriptId: rawDsTranscriptId,
            key: DISPLAYED_SUMMARY_KEY,
          },
        });
        expect(displayedFromDs?.markdown).to.equal(
          "发言时长（分钟)：小明：20，小红：15\n" +
            "### 会议摘要\n\n\n本次会议讨论了进展。\n\n\n" +
            "**核心议题**\n\n\n- 推进实验。",
        );
        const untouchedRawDs = await db.Summary.findOne({
          where: { transcriptId: rawDsTranscriptId, key: "ai_ds_minutes" },
        });
        expect(untouchedRawDs?.markdown).to.equal(rawDsMarkdown);

        // 1b. Edited ai_minutes (deletedLength > 0) is preserved as-is even
        //     when ai_ds_minutes exists.
        const displayedEdited = await db.Summary.findOne({
          where: {
            transcriptId: editedTranscriptId,
            key: DISPLAYED_SUMMARY_KEY,
          },
        });
        expect(displayedEdited?.markdown).to.equal(editedAiMarkdown);
        expect(displayedEdited?.deletedLength).to.equal(12);

        // 2. Legacy meeting without ai_ds_minutes copies ai_minutes as-is.
        const displayedLegacy = await db.Summary.findOne({
          where: {
            transcriptId: legacyTranscriptId,
            key: DISPLAYED_SUMMARY_KEY,
          },
        });
        expect(displayedLegacy?.markdown).to.equal(legacyFormattedMarkdown);
        expect(displayedLegacy?.deletedLength).to.equal(5);

        // 3. Silent call left untouched (no DISPLAYED_SUMMARY_KEY created),
        //    with its keys renamed to Tencent API field names.
        const silentDisplayed = await db.Summary.findOne({
          where: {
            transcriptId: silentTranscriptId,
            key: DISPLAYED_SUMMARY_KEY,
          },
        });
        void expect(silentDisplayed).to.be.null;
        const silentDs = await db.Summary.findOne({
          where: { transcriptId: silentTranscriptId, key: "ai_ds_minutes" },
        });
        expect(silentDs?.markdown).to.equal(emptyRawDsMarkdown);
        const silentMeetingSummary = await db.Summary.findOne({
          where: { transcriptId: silentTranscriptId, key: "meeting_summary" },
        });
        expect(silentMeetingSummary?.markdown).to.equal("noise");

        // 4. Restore raw ai_minutes from Tencent API while leaving
        //    DISPLAYED_SUMMARY_KEY intact.
        process.env.TM_SECRET_ID = "test-id";
        process.env.TM_SECRET_KEY = "test-key";
        sinon.stub(tencentMeetingModule, "getTmUserIds").resolves(["h1"]);
        const getAddrsStub = sinon.stub(
          tencentMeetingModule,
          "getKey2FileAddresses",
        );
        getAddrsStub.withArgs(rawDsTranscriptId, "h1").resolves({
          ai_minutes: [
            { file_type: "txt", download_address: "http://example.com/raw1" },
          ],
        });
        getAddrsStub.withArgs(legacyDownloadId, "h1").resolves({
          ai_minutes: [
            { file_type: "txt", download_address: "http://example.com/raw2" },
          ],
          ai_ds_minutes: [
            { file_type: "txt", download_address: "http://example.com/ds2" },
          ],
        });
        getAddrsStub
          .withArgs(editedTranscriptId, "h1")
          .rejects(new Error("expired"));
        getAddrsStub
          .withArgs(legacyTranscriptId, "h1")
          .rejects(new Error("expired"));

        const restoredRawAi = "会议摘要\n\n原始标题\n原始正文。";
        const downloadedRawDs =
          "会议摘要\n\n补抓的 DS 摘要。\n\n\n" +
          "• 补抓议题\n\n - 补抓要点。\n\n\n" +
          "会议待办\n\n暂无会议待办\n\n内容由 AI 生成，仅供参考";
        const axiosStub = sinon.stub(axios, "get");
        axiosStub
          .withArgs("http://example.com/raw1")
          .resolves({ data: restoredRawAi });
        axiosStub
          .withArgs("http://example.com/raw2")
          .resolves({ data: restoredRawAi });
        axiosStub
          .withArgs("http://example.com/ds2")
          .resolves({ data: downloadedRawDs });

        await restoreOriginalAiMinutes();

        const restoredAi = await db.Summary.findOne({
          where: { transcriptId: rawDsTranscriptId, key: "ai_minutes" },
        });
        expect(restoredAi?.markdown).to.equal(restoredRawAi);

        // Legacy unedited call without ai_ds_minutes archives raw DS minutes
        // and upgrades DISPLAYED_SUMMARY_KEY with speaker stats.
        const archivedDs = await db.Summary.findOne({
          where: { transcriptId: legacyDownloadId, key: "ai_ds_minutes" },
        });
        expect(archivedDs?.markdown).to.equal(downloadedRawDs);
        const upgradedDisplayed = await db.Summary.findOne({
          where: {
            transcriptId: legacyDownloadId,
            key: DISPLAYED_SUMMARY_KEY,
          },
        });
        expect(upgradedDisplayed?.markdown).to.equal(
          "发言时长（分钟)：张三：30\n" +
            "### 会议摘要\n\n\n补抓的 DS 摘要。\n\n\n" +
            "**补抓议题**\n\n\n- 补抓要点。",
        );

        // Expired legacy ai_minutes remains intact, and its
        // DISPLAYED_SUMMARY_KEY copy is untouched.
        const stillLegacy = await db.Summary.findOne({
          where: { transcriptId: legacyTranscriptId, key: "ai_minutes" },
        });
        expect(stillLegacy?.markdown).to.equal(legacyFormattedMarkdown);
      } finally {
        if (prevSecretId === undefined) delete process.env.TM_SECRET_ID;
        else process.env.TM_SECRET_ID = prevSecretId;
        if (prevSecretKey === undefined) delete process.env.TM_SECRET_KEY;
        else process.env.TM_SECRET_KEY = prevSecretKey;

        const ids = [
          rawDsTranscriptId,
          editedTranscriptId,
          legacyDownloadId,
          legacyTranscriptId,
          silentTranscriptId,
        ];
        await db.Summary.destroy({ where: { transcriptId: ids } });
        await db.Transcript.destroy({ where: { id: ids } });
        await db.Group.destroy({ where: { id: group.id } });
      }
    });

    it("renames legacy Displayed Summary key to displayed", async () => {
      const group = await db.Group.create({
        name: `Migration Rename Group ${crypto.randomUUID()}`,
        public: true,
      });
      const renamedId = `migration-rename-${crypto.randomUUID()}`;
      const duplicateId = `migration-dup-${crypto.randomUUID()}`;
      const now = new Date();

      await db.Transcript.bulkCreate([
        { id: renamedId, groupId: group.id, startedAt: now, endedAt: now },
        { id: duplicateId, groupId: group.id, startedAt: now, endedAt: now },
      ]);

      await db.Summary.bulkCreate([
        {
          transcriptId: renamedId,
          key: "Displayed Summary",
          markdown: "### 会议摘要\n\n已编辑内容",
          initialLength: 30,
          deletedLength: 7,
        },
        {
          transcriptId: duplicateId,
          key: "Displayed Summary",
          markdown: "old duplicate",
          initialLength: 13,
          deletedLength: 0,
        },
        {
          transcriptId: duplicateId,
          key: DISPLAYED_SUMMARY_KEY,
          markdown: "canonical displayed",
          initialLength: 19,
          deletedLength: 0,
        },
      ]);

      const prevSecretId = process.env.TM_SECRET_ID;
      const prevSecretKey = process.env.TM_SECRET_KEY;

      try {
        delete process.env.TM_SECRET_ID;
        delete process.env.TM_SECRET_KEY;
        await migrateDatabase();

        const renamed = await db.Summary.findOne({
          where: { transcriptId: renamedId, key: "displayed" },
        });
        expect(renamed?.markdown).to.equal("### 会议摘要\n\n已编辑内容");
        expect(renamed?.initialLength).to.equal(30);
        expect(renamed?.deletedLength).to.equal(7);

        const oldKeyRow = await db.Summary.findOne({
          where: { transcriptId: renamedId, key: "Displayed Summary" },
        });
        void expect(oldKeyRow).to.be.null;

        const deduped = await db.Summary.findOne({
          where: { transcriptId: duplicateId, key: "displayed" },
        });
        expect(deduped?.markdown).to.equal("canonical displayed");

        const removedDup = await db.Summary.findOne({
          where: { transcriptId: duplicateId, key: "Displayed Summary" },
        });
        void expect(removedDup).to.be.null;
      } finally {
        if (prevSecretId === undefined) delete process.env.TM_SECRET_ID;
        else process.env.TM_SECRET_ID = prevSecretId;
        if (prevSecretKey === undefined) delete process.env.TM_SECRET_KEY;
        else process.env.TM_SECRET_KEY = prevSecretKey;

        const ids = [renamedId, duplicateId];
        await db.Summary.destroy({ where: { transcriptId: ids } });
        await db.Transcript.destroy({ where: { id: ids } });
        await db.Group.destroy({ where: { id: group.id } });
      }
    });
  });
});
