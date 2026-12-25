import crypto from "crypto";
import { expect } from "chai";
import sinon from "sinon";
import { Op } from "sequelize";
import { DISPLAYED_SUMMARY_KEY } from "../../shared/Summary";
import db from "../database/db";
import sequelize from "../database/sequelize";
import meetingSequelize from "../database/meetingSequelize";
import { migrateDatabase } from "./migration";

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
  });
});
