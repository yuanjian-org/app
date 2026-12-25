import axios from "axios";
import crypto from "crypto";
import moment from "moment-timezone";
import { expect } from "chai";
import sinon from "sinon";
import { Op } from "sequelize";
import { DISPLAYED_SUMMARY_KEY } from "../../shared/Summary";
import { AutoTaskId } from "../../shared/Task";
import { examExpiryTimezone } from "../../shared/exams";
import db from "../database/db";
import sequelize from "../database/sequelize";
import meetingSequelize from "../database/meetingSequelize";
import * as tencentMeetingModule from "../TencentMeeting";
import {
  isRawMeetingMinutes,
  migrateDatabase,
  restoreOriginalAiMinutes,
  triggerRestoreOriginalAiMinutesInBackground,
} from "./migration";

const FAST_RESTORE_OPTIONS = {
  minApiIntervalMs: 0,
  retryBaseDelayMs: 0,
};

describe("migration.ts", () => {
  let sequelizeSyncStub: sinon.SinonStub;
  let meetingSequelizeSyncStub: sinon.SinonStub;
  let prevSecretId: string | undefined;
  let prevSecretKey: string | undefined;

  beforeEach(() => {
    prevSecretId = process.env.TM_SECRET_ID;
    prevSecretKey = process.env.TM_SECRET_KEY;
    delete process.env.TM_SECRET_ID;
    delete process.env.TM_SECRET_KEY;
    sequelizeSyncStub = sinon.stub(sequelize, "sync").resolves();
    meetingSequelizeSyncStub = sinon.stub(meetingSequelize, "sync").resolves();
  });

  afterEach(() => {
    if (prevSecretId === undefined) delete process.env.TM_SECRET_ID;
    else process.env.TM_SECRET_ID = prevSecretId;
    if (prevSecretKey === undefined) delete process.env.TM_SECRET_KEY;
    else process.env.TM_SECRET_KEY = prevSecretKey;
    sinon.restore();
  });

  describe("isRawMeetingMinutes", () => {
    it("distinguishes raw Tencent exports from formatted markdown", () => {
      void expect(isRawMeetingMinutes("会议摘要\n\n主题一\n内容")).to.be.true;
      void expect(isRawMeetingMinutes("会议待办\n\n· 待办一")).to.be.true;
      void expect(isRawMeetingMinutes("\uFEFF会议摘要\n\n主题一")).to.be.true;

      void expect(
        isRawMeetingMinutes("发言时长：张三：60%，李四：40%\n### 会议摘要"),
      ).to.be.false;
      void expect(isRawMeetingMinutes("### 会议待办\n\n* 项目")).to.be.false;
      void expect(isRawMeetingMinutes("## 会议待办\n\n* 项目")).to.be.false;
      void expect(isRawMeetingMinutes("# 手写笔记\n\n内容")).to.be.false;
      void expect(isRawMeetingMinutes("")).to.be.false;
    });
  });

  describe("migrateDatabase", () => {
    it("should sync sequelize and meetingSequelize", async () => {
      await migrateDatabase();

      void expect(sequelizeSyncStub.calledOnce).to.be.true;
      void expect(sequelizeSyncStub.calledWith({ alter: { drop: false } })).to
        .be.true;

      void expect(meetingSequelizeSyncStub.calledOnce).to.be.true;
      void expect(
        meetingSequelizeSyncStub.calledWith({ alter: { drop: false } }),
      ).to.be.true;
    });

    it("should rename Displayed Summary key to displayed", async () => {
      expect(DISPLAYED_SUMMARY_KEY).to.equal("displayed");

      const groupId = crypto.randomUUID();
      const plainId = `mig-disp-plain-${crypto.randomUUID()}`;
      const conflictUneditedId = `mig-disp-unedited-${crypto.randomUUID()}`;
      const conflictEditedLegacyId = `mig-disp-legacy-${crypto.randomUUID()}`;
      const conflictBothEditedId = `mig-disp-both-${crypto.randomUUID()}`;
      const transcriptIds = [
        plainId,
        conflictUneditedId,
        conflictEditedLegacyId,
        conflictBothEditedId,
      ];

      await db.Group.create({
        id: groupId,
        name: "Migration Displayed Summary Test Group",
        public: true,
      });

      const now = new Date();
      await db.Transcript.bulkCreate(
        transcriptIds.map((id) => ({
          id,
          groupId,
          startedAt: now,
          endedAt: now,
        })),
      );

      await db.Summary.bulkCreate([
        {
          transcriptId: plainId,
          key: "Displayed Summary",
          markdown: "plain summary",
          initialLength: 13,
          deletedLength: 2,
        },
        {
          transcriptId: plainId,
          key: "ai_ds_minutes",
          markdown: "raw ds minutes",
          initialLength: 14,
          deletedLength: 0,
        },
        {
          transcriptId: conflictUneditedId,
          key: "Displayed Summary",
          markdown: "old unedited",
          initialLength: 12,
          deletedLength: 0,
        },
        {
          transcriptId: conflictUneditedId,
          key: DISPLAYED_SUMMARY_KEY,
          markdown: "new displayed",
          initialLength: 13,
          deletedLength: 0,
        },
        {
          transcriptId: conflictEditedLegacyId,
          key: "Displayed Summary",
          markdown: "edited legacy",
          initialLength: 20,
          deletedLength: 7,
        },
        {
          transcriptId: conflictEditedLegacyId,
          key: DISPLAYED_SUMMARY_KEY,
          markdown: "unedited new",
          initialLength: 12,
          deletedLength: 0,
        },
        {
          transcriptId: conflictBothEditedId,
          key: "Displayed Summary",
          markdown: "older edited",
          initialLength: 15,
          deletedLength: 3,
        },
        {
          transcriptId: conflictBothEditedId,
          key: DISPLAYED_SUMMARY_KEY,
          markdown: "newer edited",
          initialLength: 16,
          deletedLength: 4,
        },
      ]);

      try {
        await migrateDatabase();
        // Run a second time to verify idempotency.
        await migrateDatabase();

        const legacyRows = await db.Summary.findAll({
          where: {
            transcriptId: { [Op.in]: transcriptIds },
            key: "Displayed Summary",
          },
        });
        expect(legacyRows).to.have.lengthOf(0);

        const plainDisplayed = await db.Summary.findOne({
          where: { transcriptId: plainId, key: DISPLAYED_SUMMARY_KEY },
        });
        expect(plainDisplayed?.markdown).to.equal("plain summary");
        expect(plainDisplayed?.initialLength).to.equal(13);
        expect(plainDisplayed?.deletedLength).to.equal(2);

        const siblingDs = await db.Summary.findOne({
          where: { transcriptId: plainId, key: "ai_ds_minutes" },
        });
        expect(siblingDs?.markdown).to.equal("raw ds minutes");

        const conflictUnedited = await db.Summary.findOne({
          where: {
            transcriptId: conflictUneditedId,
            key: DISPLAYED_SUMMARY_KEY,
          },
        });
        expect(conflictUnedited?.markdown).to.equal("new displayed");

        const conflictEditedLegacy = await db.Summary.findOne({
          where: {
            transcriptId: conflictEditedLegacyId,
            key: DISPLAYED_SUMMARY_KEY,
          },
        });
        expect(conflictEditedLegacy?.markdown).to.equal("edited legacy");
        expect(conflictEditedLegacy?.initialLength).to.equal(20);
        expect(conflictEditedLegacy?.deletedLength).to.equal(7);

        const conflictBothEdited = await db.Summary.findOne({
          where: {
            transcriptId: conflictBothEditedId,
            key: DISPLAYED_SUMMARY_KEY,
          },
        });
        expect(conflictBothEdited?.markdown).to.equal("newer edited");
        expect(conflictBothEdited?.deletedLength).to.equal(4);
      } finally {
        await db.Summary.destroy({
          where: { transcriptId: { [Op.in]: transcriptIds } },
        });
        await db.Transcript.destroy({
          where: { id: { [Op.in]: transcriptIds } },
        });
        await db.Group.destroy({ where: { id: groupId } });
      }
    });

    it("completes pending exam auto tasks when recently passed", async () => {
      const shanghai = (isoLocal: string) =>
        moment.tz(isoLocal, examExpiryTimezone);
      const clock = sinon.useFakeTimers({
        now: shanghai("2026-09-15 12:00:00").valueOf(),
        toFake: ["Date"],
      });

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

      // On 2026-09-15:
      // - 2026-09-13 expires 2027-10-01 (valid, not about to expire)
      // - 2026-01-15 expires 2026-10-01 (about to expire within 30 days)
      // - 2025-01-15 expired 2025-10-01 (expired)
      const twoDaysAgo = shanghai("2026-09-13 12:00:00").toISOString();
      const aboutToExpire = shanghai("2026-01-15 12:00:00").toISOString();
      const expired = shanghai("2025-01-15 12:00:00").toISOString();

      const taskIds: number[] = [];
      try {
        await db.User.bulkCreate([
          {
            id: recentUserId,
            email: `migration-exam-recent-${recentUserId}@test.com`,
            name: "Recent Exam User",
            roles: ["Mentor"],
            state: {
              commsExam: twoDaysAgo,
              handbookExam: twoDaysAgo,
              menteeInterviewerExam: twoDaysAgo,
            },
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
            state: {
              commsExam: aboutToExpire,
              handbookExam: expired,
              menteeInterviewerExam: aboutToExpire,
            },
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
        const recentInterview = await db.Task.create({
          assigneeId: recentUserId,
          autoTaskId: "study-interview" as AutoTaskId,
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
        const expiringInterview = await db.Task.create({
          assigneeId: expiringUserId,
          autoTaskId: "study-interview" as AutoTaskId,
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

        taskIds.push(
          recentComms.id,
          recentHandbook.id,
          recentInterview.id,
          recentManual.id,
          mixedComms.id,
          mixedHandbook.id,
          expiringComms.id,
          expiringInterview.id,
          alreadyDoneExpired.id,
          noStateComms.id,
        );

        await migrateDatabase();
        // Verify idempotency on a second run.
        await migrateDatabase();

        const reloadDone = async (id: number) =>
          (await db.Task.findByPk(id))?.done;

        void expect(await reloadDone(recentComms.id)).to.be.true;
        void expect(await reloadDone(recentHandbook.id)).to.be.true;
        void expect(await reloadDone(recentInterview.id)).to.be.true;
        void expect(await reloadDone(mixedComms.id)).to.be.true;
        void expect(await reloadDone(alreadyDoneExpired.id)).to.be.true;

        void expect(await reloadDone(recentManual.id)).to.be.false;
        void expect(await reloadDone(mixedHandbook.id)).to.be.false;
        void expect(await reloadDone(expiringComms.id)).to.be.false;
        void expect(await reloadDone(expiringInterview.id)).to.be.false;
        void expect(await reloadDone(noStateComms.id)).to.be.false;
      } finally {
        clock.restore();
        if (taskIds.length > 0) {
          await db.Task.destroy({ where: { id: taskIds } });
        }
        await db.User.destroy({ where: { id: userIds } });
      }
    });
  });

  describe("restoreOriginalAiMinutes", () => {
    it(
      "re-downloads raw ai_minutes newest-first, preserves displayed and " +
        "already-raw rows, and checks MeetingSlots on meetingSequelize",
      async () => {
        const groupId = crypto.randomUUID();
        const newestFormattedId = `mig-ai-newest-${crypto.randomUUID()}`;
        const olderLegacyId = `mig-ai-legacy-${crypto.randomUUID()}`;
        const handwrittenId = `mig-ai-hand-${crypto.randomUUID()}`;
        const alreadyRawId = `mig-ai-raw-${crypto.randomUUID()}`;
        const expiredId = `mig-ai-expired-${crypto.randomUUID()}`;
        const transcriptIds = [
          newestFormattedId,
          olderLegacyId,
          handwrittenId,
          alreadyRawId,
          expiredId,
        ];

        await db.Group.create({
          id: groupId,
          name: "Migration AI Minutes Restore Test Group",
          public: true,
        });

        const baseTime = new Date("2099-01-10T00:00:00Z").getTime();
        await db.Transcript.bulkCreate([
          {
            id: newestFormattedId,
            groupId,
            startedAt: new Date(baseTime),
            endedAt: new Date(baseTime + 3600_000),
          },
          {
            id: olderLegacyId,
            groupId,
            startedAt: new Date(baseTime - 1 * 86400_000),
            endedAt: new Date(baseTime - 1 * 86400_000 + 3600_000),
          },
          {
            id: handwrittenId,
            groupId,
            startedAt: new Date(baseTime - 2 * 86400_000),
            endedAt: new Date(baseTime - 2 * 86400_000 + 3600_000),
          },
          {
            id: alreadyRawId,
            groupId,
            startedAt: new Date(baseTime - 3 * 86400_000),
            endedAt: new Date(baseTime - 3 * 86400_000 + 3600_000),
          },
          {
            id: expiredId,
            groupId,
            startedAt: new Date(baseTime - 4 * 86400_000),
            endedAt: new Date(baseTime - 4 * 86400_000 + 3600_000),
          },
        ]);

        const existingRaw = "会议摘要\n\n已存在的原始内容";
        const formattedSpeaker =
          "发言时长：张三：60%，李四：40%\n### 会议摘要\n\n**格式化内容**";
        const legacyH2 = "## 会议待办\n\n* 旧格式待办";
        const handwrittenNote = "# 手写笔记\n\n手写内容";
        const expiredFormatted = "### 会议待办\n\n* 已过期会议";

        await db.Summary.bulkCreate([
          {
            transcriptId: newestFormattedId,
            key: "ai_minutes",
            markdown: formattedSpeaker,
            initialLength: formattedSpeaker.length + 20,
            deletedLength: 20,
          },
          {
            transcriptId: newestFormattedId,
            key: DISPLAYED_SUMMARY_KEY,
            markdown: "用户编辑后的展示纪要",
            initialLength: 30,
            deletedLength: 10,
          },
          {
            transcriptId: olderLegacyId,
            key: "ai_minutes",
            markdown: legacyH2,
            initialLength: legacyH2.length,
            deletedLength: 0,
          },
          {
            transcriptId: handwrittenId,
            key: "ai_minutes",
            markdown: handwrittenNote,
            initialLength: handwrittenNote.length,
            deletedLength: 0,
          },
          {
            transcriptId: handwrittenId,
            key: DISPLAYED_SUMMARY_KEY,
            markdown: handwrittenNote,
            initialLength: handwrittenNote.length,
            deletedLength: 0,
          },
          {
            transcriptId: alreadyRawId,
            key: "ai_minutes",
            markdown: existingRaw,
            initialLength: existingRaw.length,
            deletedLength: 0,
          },
          {
            transcriptId: expiredId,
            key: "ai_minutes",
            markdown: expiredFormatted,
            initialLength: expiredFormatted.length,
            deletedLength: 0,
          },
        ]);

        try {
          process.env.TM_SECRET_ID = "test-id";
          process.env.TM_SECRET_KEY = "test-key";

          // Simulate production where MeetingSlots only exists in
          // meetingSequelize, not in sequelize.
          const originalSeqQuery = sequelize.query.bind(sequelize);
          sinon
            .stub(sequelize, "query")
            .callsFake((sql: unknown, options?: unknown) => {
              if (
                typeof sql === "string" &&
                sql.includes("information_schema.tables")
              ) {
                return Promise.resolve([
                  [{ table_name: "Summaries" }, { table_name: "Transcripts" }],
                  undefined,
                ]) as ReturnType<typeof sequelize.query>;
              }
              return originalSeqQuery(
                sql as Parameters<typeof sequelize.query>[0],
                options as Parameters<typeof sequelize.query>[1],
              );
            });

          sinon
            .stub(meetingSequelize, "query")
            .resolves([[{ table_name: "MeetingSlots" }], undefined] as Awaited<
              ReturnType<typeof meetingSequelize.query>
            >);

          sinon
            .stub(tencentMeetingModule, "getTmUserIds")
            .resolves(["h2", "h1"]);

          const callOrder: string[] = [];
          const getAddrsStub = sinon.stub(
            tencentMeetingModule,
            "getKey2FileAddresses",
          );
          getAddrsStub.callsFake((recordFileId, tmUserId) => {
            callOrder.push(`${recordFileId}:${tmUserId}`);
            if (recordFileId === newestFormattedId && tmUserId === "h1") {
              return Promise.resolve({
                ai_minutes: [
                  {
                    file_type: "txt",
                    download_address: "https://example.com/raw-newest.txt",
                  },
                ],
              });
            }
            if (recordFileId === olderLegacyId && tmUserId === "h2") {
              return Promise.resolve({
                ai_minutes: [
                  {
                    file_type: "txt",
                    download_address: "https://example.com/raw-legacy.txt",
                  },
                ],
              });
            }
            if (recordFileId === handwrittenId && tmUserId === "h1") {
              return Promise.resolve({
                ai_minutes: [
                  {
                    file_type: "txt",
                    download_address: "https://example.com/raw-hand.txt",
                  },
                ],
              });
            }
            if (recordFileId === expiredId) {
              return Promise.reject(
                new Error("腾讯会议后台错误：录制文件已经被删除 错误码：4051"),
              );
            }
            return Promise.reject(
              new Error("腾讯会议后台错误：无权限 错误码：9042"),
            );
          });

          const rawNewest = "会议摘要\n\n最新会议原始纪要";
          const rawLegacy = "会议摘要\n\n旧格式会议原始纪要";
          const rawHand = "会议待办\n\n· 原始待办";
          const axiosStub = sinon.stub(axios, "get");
          axiosStub
            .withArgs("https://example.com/raw-newest.txt")
            .resolves({ data: rawNewest });
          axiosStub
            .withArgs("https://example.com/raw-legacy.txt")
            .resolves({ data: rawLegacy });
          axiosStub
            .withArgs("https://example.com/raw-hand.txt")
            .resolves({ data: rawHand });

          const result = await restoreOriginalAiMinutes({
            ...FAST_RESTORE_OPTIONS,
            batchSize: 1,
          });

          expect(result.restored).to.equal(3);
          expect(result.unavailable).to.equal(1);
          expect(result.transientErrors).to.equal(0);
          expect(result.stoppedReason).to.equal("completed");

          // Verify newest-first processing, h1 tried before h2, already-raw
          // skipped, and 4051 short-circuited without trying h2.
          expect(callOrder).to.deep.equal([
            `${newestFormattedId}:h1`,
            `${olderLegacyId}:h1`,
            `${olderLegacyId}:h2`,
            `${handwrittenId}:h1`,
            `${expiredId}:h1`,
          ]);

          const newestRow = await db.Summary.findOne({
            where: { transcriptId: newestFormattedId, key: "ai_minutes" },
          });
          expect(newestRow?.markdown).to.equal(rawNewest);
          expect(newestRow?.initialLength).to.equal(rawNewest.length);
          expect(newestRow?.deletedLength).to.equal(0);

          const newestDisplayed = await db.Summary.findOne({
            where: {
              transcriptId: newestFormattedId,
              key: DISPLAYED_SUMMARY_KEY,
            },
          });
          expect(newestDisplayed?.markdown).to.equal("用户编辑后的展示纪要");
          expect(newestDisplayed?.deletedLength).to.equal(10);

          const legacyRow = await db.Summary.findOne({
            where: { transcriptId: olderLegacyId, key: "ai_minutes" },
          });
          expect(legacyRow?.markdown).to.equal(rawLegacy);

          const handRow = await db.Summary.findOne({
            where: { transcriptId: handwrittenId, key: "ai_minutes" },
          });
          expect(handRow?.markdown).to.equal(rawHand);
          const handDisplayed = await db.Summary.findOne({
            where: {
              transcriptId: handwrittenId,
              key: DISPLAYED_SUMMARY_KEY,
            },
          });
          expect(handDisplayed?.markdown).to.equal(handwrittenNote);

          const rawRow = await db.Summary.findOne({
            where: { transcriptId: alreadyRawId, key: "ai_minutes" },
          });
          expect(rawRow?.markdown).to.equal(existingRaw);

          const expiredRow = await db.Summary.findOne({
            where: { transcriptId: expiredId, key: "ai_minutes" },
          });
          expect(expiredRow?.markdown).to.equal(expiredFormatted);

          // Idempotency: re-running skips already-restored rows and only
          // retries the still-formatted expired row.
          callOrder.length = 0;
          const rerun = await restoreOriginalAiMinutes({
            ...FAST_RESTORE_OPTIONS,
            batchSize: 1,
          });
          expect(rerun.restored).to.equal(0);
          expect(rerun.unavailable).to.equal(1);
          expect(callOrder).to.deep.equal([`${expiredId}:h1`]);
        } finally {
          await db.Summary.destroy({
            where: { transcriptId: { [Op.in]: transcriptIds } },
          });
          await db.Transcript.destroy({
            where: { id: { [Op.in]: transcriptIds } },
          });
          await db.Group.destroy({ where: { id: groupId } });
        }
      },
    );

    it(
      "retries rate limits, stops after consecutive unavailable threshold, " +
        "and stops immediately on daily quota exhaustion",
      async () => {
        const groupId = crypto.randomUUID();
        const t1 = `mig-ai-rl-${crypto.randomUUID()}`;
        const t2 = `mig-ai-miss1-${crypto.randomUUID()}`;
        const t3 = `mig-ai-miss2-${crypto.randomUUID()}`;
        const t4 = `mig-ai-unreached-${crypto.randomUUID()}`;
        const transcriptIds = [t1, t2, t3, t4];

        await db.Group.create({
          id: groupId,
          name: "Migration AI Minutes Rate Limit Test Group",
          public: true,
        });

        const baseTime = new Date("2099-02-10T00:00:00Z").getTime();
        await db.Transcript.bulkCreate(
          transcriptIds.map((id, idx) => ({
            id,
            groupId,
            startedAt: new Date(baseTime - idx * 86400_000),
            endedAt: new Date(baseTime - idx * 86400_000 + 3600_000),
          })),
        );
        await db.Summary.bulkCreate(
          transcriptIds.map((transcriptId) => ({
            transcriptId,
            key: "ai_minutes",
            markdown: "发言时长：A：100%\n### 会议摘要\n\n旧内容",
            initialLength: 24,
            deletedLength: 0,
          })),
        );

        try {
          process.env.TM_SECRET_ID = "test-id";
          process.env.TM_SECRET_KEY = "test-key";
          sinon.stub(tencentMeetingModule, "getTmUserIds").resolves(["h1"]);

          let t1Attempts = 0;
          const getAddrsStub = sinon.stub(
            tencentMeetingModule,
            "getKey2FileAddresses",
          );
          getAddrsStub.callsFake((recordFileId) => {
            if (recordFileId === t1) {
              t1Attempts += 1;
              if (t1Attempts === 1) {
                return Promise.reject(
                  new Error("腾讯会议后台错误：查询过于频繁 错误码：9061"),
                );
              }
              return Promise.resolve({
                ai_minutes: [
                  {
                    file_type: "txt",
                    download_address: "https://example.com/rl-raw.txt",
                  },
                ],
              });
            }
            return Promise.reject(
              new Error("腾讯会议后台错误：录制文件已经被删除 错误码：4051"),
            );
          });

          const rawText = "会议摘要\n\n限频重试后恢复成功";
          sinon
            .stub(axios, "get")
            .withArgs("https://example.com/rl-raw.txt")
            .resolves({ data: rawText });

          const result = await restoreOriginalAiMinutes({
            ...FAST_RESTORE_OPTIONS,
            batchSize: 1,
            maxConsecutiveUnavailable: 2,
          });

          expect(t1Attempts).to.equal(2);
          expect(result.restored).to.equal(1);
          expect(result.unavailable).to.equal(2);
          expect(result.stoppedReason).to.equal("consecutive_unavailable");
          void expect(getAddrsStub.calledWith(t4, "h1")).to.be.false;

          const restoredT1 = await db.Summary.findOne({
            where: { transcriptId: t1, key: "ai_minutes" },
          });
          expect(restoredT1?.markdown).to.equal(rawText);

          // Now verify daily quota exhaustion stops immediately.
          getAddrsStub.resetBehavior();
          getAddrsStub.rejects(
            new Error(
              "腾讯会议后台错误：每天总接口调用次数超过限制 错误码：190311",
            ),
          );

          const quotaResult = await restoreOriginalAiMinutes({
            ...FAST_RESTORE_OPTIONS,
            batchSize: 1,
            maxConsecutiveUnavailable: 10,
          });
          expect(quotaResult.stoppedReason).to.equal("quota_exhausted");
          expect(quotaResult.restored).to.equal(0);
        } finally {
          await db.Summary.destroy({
            where: { transcriptId: { [Op.in]: transcriptIds } },
          });
          await db.Transcript.destroy({
            where: { id: { [Op.in]: transcriptIds } },
          });
          await db.Group.destroy({ where: { id: groupId } });
        }
      },
    );

    it("deduplicates concurrent background restore runs", async () => {
      const groupId = crypto.randomUUID();
      const tid = `mig-ai-bg-${crypto.randomUUID()}`;

      await db.Group.create({
        id: groupId,
        name: "Migration AI Minutes Background Test Group",
        public: true,
      });
      const now = new Date("2099-03-01T00:00:00Z");
      await db.Transcript.create({
        id: tid,
        groupId,
        startedAt: now,
        endedAt: now,
      });
      await db.Summary.create({
        transcriptId: tid,
        key: "ai_minutes",
        markdown: "### 会议摘要\n\n待后台恢复",
        initialLength: 14,
        deletedLength: 0,
      });

      try {
        process.env.TM_SECRET_ID = "test-id";
        process.env.TM_SECRET_KEY = "test-key";
        const getTmUserIdsStub = sinon
          .stub(tencentMeetingModule, "getTmUserIds")
          .resolves(["h1"]);

        let releaseApi!: () => void;
        const apiGate = new Promise<void>((resolve) => {
          releaseApi = resolve;
        });
        sinon
          .stub(tencentMeetingModule, "getKey2FileAddresses")
          .callsFake(async () => {
            await apiGate;
            return {
              ai_minutes: [
                {
                  file_type: "txt",
                  download_address: "https://example.com/bg-raw.txt",
                },
              ],
            };
          });
        const rawBg = "会议摘要\n\n后台恢复成功";
        sinon
          .stub(axios, "get")
          .withArgs("https://example.com/bg-raw.txt")
          .resolves({ data: rawBg });

        const firstRun = triggerRestoreOriginalAiMinutesInBackground({
          ...FAST_RESTORE_OPTIONS,
          batchSize: 1,
        });
        const secondRun = triggerRestoreOriginalAiMinutesInBackground({
          ...FAST_RESTORE_OPTIONS,
          batchSize: 1,
        });
        expect(secondRun).to.equal(firstRun);

        releaseApi();
        const result = await firstRun;
        expect(result?.restored).to.equal(1);
        expect(getTmUserIdsStub.callCount).to.equal(1);

        const row = await db.Summary.findOne({
          where: { transcriptId: tid, key: "ai_minutes" },
        });
        expect(row?.markdown).to.equal(rawBg);
      } finally {
        await db.Summary.destroy({ where: { transcriptId: tid } });
        await db.Transcript.destroy({ where: { id: tid } });
        await db.Group.destroy({ where: { id: groupId } });
      }
    });
  });
});
