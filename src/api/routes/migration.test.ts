import axios from "axios";
import crypto from "crypto";
import moment from "moment";
import { expect } from "chai";
import sinon from "sinon";
import { AutoTaskId } from "../../shared/Task";
import db from "../database/db";
import sequelize from "../database/sequelize";
import meetingSequelize from "../database/meetingSequelize";
import * as tencentMeetingModule from "../TencentMeeting";
import {
  migrateDatabase,
  migrateSpeakerStatsToPercentages,
  restoreOriginalAiMinutes,
} from "./migration";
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
          "发言时长：小明：57%，小红：43%\n" +
            "### 会议摘要\n\n\n本次会议讨论了进展。\n\n\n" +
            "**核心议题**\n\n\n- 推进实验。",
        );
        const untouchedRawDs = await db.Summary.findOne({
          where: { transcriptId: rawDsTranscriptId, key: "ai_ds_minutes" },
        });
        expect(untouchedRawDs?.markdown).to.equal(rawDsMarkdown);

        // 1b. Edited ai_minutes (deletedLength > 0) is preserved even when
        //     ai_ds_minutes exists, with speaker stats backfilled to %.
        const displayedEdited = await db.Summary.findOne({
          where: {
            transcriptId: editedTranscriptId,
            key: DISPLAYED_SUMMARY_KEY,
          },
        });
        expect(displayedEdited?.markdown).to.equal(
          "发言时长：小明：100%\n### 会议摘要\n\n用户脱敏后的内容。",
        );
        expect(displayedEdited?.deletedLength).to.equal(12);

        // 2. Legacy meeting without ai_ds_minutes copies ai_minutes and
        //    backfills speaker stats to percentages.
        const displayedLegacy = await db.Summary.findOne({
          where: {
            transcriptId: legacyTranscriptId,
            key: DISPLAYED_SUMMARY_KEY,
          },
        });
        expect(displayedLegacy?.markdown).to.equal(
          "发言时长：张三：100%\n### 会议摘要\n\n**历史会议**\n\n内容。",
        );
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
          "发言时长：张三：100%\n" +
            "### 会议摘要\n\n\n补抓的 DS 摘要。\n\n\n" +
            "**补抓议题**\n\n\n- 补抓要点。",
        );

        // Expired legacy ai_minutes remains intact (already backfilled to %),
        // and its DISPLAYED_SUMMARY_KEY copy is untouched.
        const stillLegacy = await db.Summary.findOne({
          where: { transcriptId: legacyTranscriptId, key: "ai_minutes" },
        });
        expect(stillLegacy?.markdown).to.equal(
          "发言时长：张三：100%\n### 会议摘要\n\n**历史会议**\n\n内容。",
        );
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

    it("backfills legacy speaker stats in minutes to percentages", async () => {
      const group = await db.Group.create({
        name: `Migration Speaker Stats Group ${crypto.randomUUID()}`,
        public: true,
      });
      const idStandard = `mig-sp-std-${crypto.randomUUID()}`;
      const idOlder = `mig-sp-old-${crypto.randomUUID()}`;
      const idZero = `mig-sp-zero-${crypto.randomUUID()}`;
      const idAlreadyPct = `mig-sp-pct-${crypto.randomUUID()}`;
      const now = new Date();

      await db.Transcript.bulkCreate([
        { id: idStandard, groupId: group.id, startedAt: now, endedAt: now },
        { id: idOlder, groupId: group.id, startedAt: now, endedAt: now },
        { id: idZero, groupId: group.id, startedAt: now, endedAt: now },
        { id: idAlreadyPct, groupId: group.id, startedAt: now, endedAt: now },
      ]);

      const standardMd =
        "发言时长（分钟)：导师：24，学生：30\n### 会议摘要\n\n内容";
      const olderMd =
        "*发言时长统计（分钟)* : 张三：20，李四：10\n### 会议摘要\n\n旧版";
      const zeroMd = "发言时长（分钟)：小明：0，小红：0\n### 会议摘要\n\n短会";
      const pctMd = "发言时长：小明：60%，小红：40%\n### 会议摘要\n\n已迁移";

      await db.Summary.bulkCreate([
        {
          transcriptId: idStandard,
          key: DISPLAYED_SUMMARY_KEY,
          markdown: standardMd,
          initialLength: standardMd.length + 10,
          deletedLength: 10,
        },
        {
          transcriptId: idOlder,
          key: DISPLAYED_SUMMARY_KEY,
          markdown: olderMd,
          initialLength: olderMd.length,
          deletedLength: 0,
        },
        {
          transcriptId: idZero,
          key: DISPLAYED_SUMMARY_KEY,
          markdown: zeroMd,
          initialLength: zeroMd.length,
          deletedLength: 0,
        },
        {
          transcriptId: idAlreadyPct,
          key: DISPLAYED_SUMMARY_KEY,
          markdown: pctMd,
          initialLength: pctMd.length,
          deletedLength: 0,
        },
      ]);

      try {
        await migrateSpeakerStatsToPercentages();

        const standard = await db.Summary.findOne({
          where: { transcriptId: idStandard, key: DISPLAYED_SUMMARY_KEY },
        });
        const expectedStandard =
          "发言时长：学生：56%，导师：44%\n### 会议摘要\n\n内容";
        expect(standard?.markdown).to.equal(expectedStandard);
        expect(standard?.initialLength).to.equal(expectedStandard.length + 10);
        expect(standard?.deletedLength).to.equal(10);

        const older = await db.Summary.findOne({
          where: { transcriptId: idOlder, key: DISPLAYED_SUMMARY_KEY },
        });
        const expectedOlder =
          "发言时长：张三：67%，李四：33%\n### 会议摘要\n\n旧版";
        expect(older?.markdown).to.equal(expectedOlder);
        expect(older?.initialLength).to.equal(expectedOlder.length);

        const zero = await db.Summary.findOne({
          where: { transcriptId: idZero, key: DISPLAYED_SUMMARY_KEY },
        });
        const expectedZero = "### 会议摘要\n\n短会";
        expect(zero?.markdown).to.equal(expectedZero);
        expect(zero?.initialLength).to.equal(expectedZero.length);

        const alreadyPct = await db.Summary.findOne({
          where: { transcriptId: idAlreadyPct, key: DISPLAYED_SUMMARY_KEY },
        });
        expect(alreadyPct?.markdown).to.equal(pctMd);

        // Re-running is idempotent.
        await migrateSpeakerStatsToPercentages();
        const standardAfterRerun = await db.Summary.findOne({
          where: { transcriptId: idStandard, key: DISPLAYED_SUMMARY_KEY },
        });
        expect(standardAfterRerun?.markdown).to.equal(expectedStandard);
        expect(standardAfterRerun?.initialLength).to.equal(
          expectedStandard.length + 10,
        );
      } finally {
        const ids = [idStandard, idOlder, idZero, idAlreadyPct];
        await db.Summary.destroy({ where: { transcriptId: ids } });
        await db.Transcript.destroy({ where: { id: ids } });
        await db.Group.destroy({ where: { id: group.id } });
      }
    });

    it("completes pending exam auto tasks when recently passed", async () => {
      const recentUserId = crypto.randomUUID();
      const mixedUserId = crypto.randomUUID();
      const expiringUserId = crypto.randomUUID();
      const noStateUserId = crypto.randomUUID();
      const creatorUserId = crypto.randomUUID();
      const userIds = [
        recentUserId,
        mixedUserId,
        expiringUserId,
        noStateUserId,
        creatorUserId,
      ];

      const twoDaysAgo = moment().subtract(2, "days").toISOString();
      const aboutToExpire = moment().subtract(356, "days").toISOString();
      const expired = moment().subtract(370, "days").toISOString();

      await db.User.bulkCreate([
        {
          id: recentUserId,
          email: `migration-exam-recent-${recentUserId}@test.com`,
          name: "Recent Exam User",
          roles: ["Mentor"],
          state: { commsExam: twoDaysAgo, handbookExam: twoDaysAgo },
        },
        {
          id: mixedUserId,
          email: `migration-exam-mixed-${mixedUserId}@test.com`,
          name: "Mixed Exam User",
          roles: ["Mentor"],
          state: { commsExam: twoDaysAgo, handbookExam: expired },
        },
        {
          id: expiringUserId,
          email: `migration-exam-expiring-${expiringUserId}@test.com`,
          name: "Expiring Exam User",
          roles: ["Mentor"],
          state: { commsExam: aboutToExpire, handbookExam: expired },
        },
        {
          id: noStateUserId,
          email: `migration-exam-nostate-${noStateUserId}@test.com`,
          name: "No State User",
          roles: ["Mentor"],
          state: null,
        },
        {
          id: creatorUserId,
          email: `migration-exam-creator-${creatorUserId}@test.com`,
          name: "Task Creator",
          roles: ["Mentor"],
        },
      ]);

      const recentComms = await db.Task.create({
        assigneeId: recentUserId,
        autoTaskId: "study-comms" as AutoTaskId,
        done: false,
      });
      const recentHandbook = await db.Task.create({
        assigneeId: recentUserId,
        autoTaskId: "study-handbook" as AutoTaskId,
        done: false,
      });
      const recentManual = await db.Task.create({
        assigneeId: recentUserId,
        creatorId: creatorUserId,
        markdown: "Manual task should stay open",
        done: false,
      });
      const mixedComms = await db.Task.create({
        assigneeId: mixedUserId,
        autoTaskId: "study-comms" as AutoTaskId,
        done: false,
      });
      const mixedHandbook = await db.Task.create({
        assigneeId: mixedUserId,
        autoTaskId: "study-handbook" as AutoTaskId,
        done: false,
      });
      const expiringComms = await db.Task.create({
        assigneeId: expiringUserId,
        autoTaskId: "study-comms" as AutoTaskId,
        done: false,
      });
      const alreadyDoneExpired = await db.Task.create({
        assigneeId: expiringUserId,
        autoTaskId: "study-handbook" as AutoTaskId,
        done: true,
      });
      const noStateComms = await db.Task.create({
        assigneeId: noStateUserId,
        autoTaskId: "study-comms" as AutoTaskId,
        done: false,
      });

      const taskIds = [
        recentComms.id,
        recentHandbook.id,
        recentManual.id,
        mixedComms.id,
        mixedHandbook.id,
        expiringComms.id,
        alreadyDoneExpired.id,
        noStateComms.id,
      ];

      try {
        await migrateDatabase();
        // Verify idempotency on a second run.
        await migrateDatabase();

        const reloadDone = async (id: number) =>
          (await db.Task.findByPk(id))?.done;

        void expect(await reloadDone(recentComms.id)).to.be.true;
        void expect(await reloadDone(recentHandbook.id)).to.be.true;
        void expect(await reloadDone(mixedComms.id)).to.be.true;
        void expect(await reloadDone(alreadyDoneExpired.id)).to.be.true;

        void expect(await reloadDone(recentManual.id)).to.be.false;
        void expect(await reloadDone(mixedHandbook.id)).to.be.false;
        void expect(await reloadDone(expiringComms.id)).to.be.false;
        void expect(await reloadDone(noStateComms.id)).to.be.false;
      } finally {
        await db.Task.destroy({ where: { id: taskIds } });
        await db.User.destroy({ where: { id: userIds } });
      }
    });
  });
});
