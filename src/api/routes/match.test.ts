import { expect } from "chai";
import { IncomingMessage, ServerResponse } from "http";
import { TRPCError } from "@trpc/server";
import { Session } from "next-auth";
import * as nextAuthNext from "next-auth/next";
import { Transaction } from "sequelize";
import sinon from "sinon";
import db from "api/database/db";
import sequelize from "api/database/sequelize";
import { menteeSourceField } from "shared/applicationFields";
import Role from "shared/Role";
import matchRouter, {
  applyInitialSolverOutputImpl,
  createRelationalMentorships,
} from "./match";
import { createMentorship } from "./mentorships";
import { v4 as uuidv4 } from "uuid";

describe("match.ts", () => {
  describe("applyInitialSolverOutputImpl", () => {
    let transaction: Transaction;

    beforeEach(async () => {
      transaction = await sequelize.transaction();
    });

    afterEach(async () => {
      await transaction?.rollback();
    });

    async function createUser(
      options: {
        name?: string;
        roles?: Role[];
        menteeStatus?: "现届学子" | null;
        menteeApplication?: Record<string, unknown> | null;
        pointOfContactId?: string | null;
      } = {},
    ) {
      return await db.User.create(
        {
          id: uuidv4(),
          email: `match-${uuidv4()}@example.com`,
          name: options.name ?? "Test User",
          roles: options.roles ?? [],
          menteeStatus: options.menteeStatus ?? null,
          menteeApplication: options.menteeApplication ?? null,
          pointOfContactId: options.pointOfContactId ?? null,
        },
        { transaction },
      );
    }

    it("should create transactional mentorship and match feedback successfully", async () => {
      // Create test users
      const mentee = await db.User.create(
        {
          id: uuidv4(),
          email: `mentee-${uuidv4()}@example.com`,
          name: "Test Mentee",
          role: "User",
          menteeStatus: "现届学子",
          menteeApplication: { source: "test" },
        },
        { transaction },
      );

      const mentor1 = await db.User.create(
        {
          id: uuidv4(),
          email: `mentor1-${uuidv4()}@example.com`,
          name: "Test Mentor 1",
          role: "User",
        },
        { transaction },
      );

      const mentor2 = await db.User.create(
        {
          id: uuidv4(),
          email: `mentor2-${uuidv4()}@example.com`,
          name: "Test Mentor 2",
          role: "User",
        },
        { transaction },
      );

      // The output format is mentee_id,mentor_id1,mentor_id2...
      const output = `${mentee.id},${mentor1.id},${mentor2.id}`;

      // Call the function
      const result = await applyInitialSolverOutputImpl(
        { output, dryrun: false },
        transaction,
      );

      // Assert the return value
      expect(result.length).to.equal(1);
      expect(result[0].mentee.id).to.equal(mentee.id);
      expect(result[0].nonPreferredMentors).to.have.lengthOf(2);
      const returnedMentorIds = result[0].nonPreferredMentors.map((m) => m.id);
      expect(returnedMentorIds).to.include(mentor1.id);
      expect(returnedMentorIds).to.include(mentor2.id);

      // Assert database state: Mentorships
      const mentorships = await db.Mentorship.findAll({
        where: { menteeId: mentee.id },
        transaction,
      });
      expect(mentorships).to.have.lengthOf(2);
      const mentorshipMentorIds = mentorships.map((m) => m.mentorId);
      expect(mentorshipMentorIds).to.include(mentor1.id);
      expect(mentorshipMentorIds).to.include(mentor2.id);
      for (const m of mentorships) {
        expect(m.transactional).to.equal(true);
      }

      // Assert database state: MatchFeedback for Mentee
      const menteeFeedback = await db.MatchFeedback.findOne({
        where: { userId: mentee.id },
        transaction,
      });
      expect(menteeFeedback).to.not.equal(null);
      expect(menteeFeedback!.feedback.type).to.equal("Mentee");
      expect(menteeFeedback!.feedback.mentors).to.deep.equal([
        { id: mentor1.id },
        { id: mentor2.id },
      ]);

      // Assert database state: MatchFeedback for Mentors
      const mentor1Feedback = await db.MatchFeedback.findOne({
        where: { userId: mentor1.id },
        transaction,
      });
      expect(mentor1Feedback).to.not.equal(null);
      expect(mentor1Feedback!.feedback.type).to.equal("Mentor");
      expect(mentor1Feedback!.feedback.mentees).to.deep.equal([
        { id: mentee.id },
      ]);

      const mentor2Feedback = await db.MatchFeedback.findOne({
        where: { userId: mentor2.id },
        transaction,
      });
      expect(mentor2Feedback).to.not.equal(null);
      expect(mentor2Feedback!.feedback.type).to.equal("Mentor");
      expect(mentor2Feedback!.feedback.mentees).to.deep.equal([
        { id: mentee.id },
      ]);
    });

    it("updates existing transactional mentorship in transaction", async () => {
      const mentee = await db.User.create(
        {
          id: uuidv4(),
          email: `mentee-${uuidv4()}@example.com`,
          name: "Test Mentee",
          menteeStatus: "现届学子",
        },
        { transaction },
      );

      const mentor = await db.User.create(
        {
          id: uuidv4(),
          email: `mentor-${uuidv4()}@example.com`,
          name: "Test Mentor",
        },
        { transaction },
      );

      const oldEndsAt = new Date("2025-01-01T00:00:00.000Z").toISOString();
      await createMentorship(
        mentor.id,
        mentee.id,
        true,
        oldEndsAt,
        transaction,
      );

      await applyInitialSolverOutputImpl(
        { output: `${mentee.id},${mentor.id}`, dryrun: false },
        transaction,
      );

      const mentorship = await db.Mentorship.findOne({
        where: { mentorId: mentor.id, menteeId: mentee.id },
        transaction,
      });
      expect(mentorship).to.not.equal(null);
      expect(mentorship!.transactional).to.equal(true);
      expect(new Date(mentorship!.endsAt!).getTime()).to.be.greaterThan(
        new Date(oldEndsAt).getTime(),
      );
    });

    it("rejects converting relational mentorship in transaction", async () => {
      const mentee = await db.User.create(
        {
          id: uuidv4(),
          email: `mentee-${uuidv4()}@example.com`,
          name: "Test Mentee",
          menteeStatus: "现届学子",
        },
        { transaction },
      );

      const mentor = await db.User.create(
        {
          id: uuidv4(),
          email: `mentor-${uuidv4()}@example.com`,
          name: "Test Mentor",
        },
        { transaction },
      );

      await createMentorship(mentor.id, mentee.id, false, null, transaction);

      let thrown: Error | null = null;
      try {
        await applyInitialSolverOutputImpl(
          { output: `${mentee.id},${mentor.id}`, dryrun: false },
          transaction,
        );
      } catch (err) {
        thrown = err as Error;
      }
      expect(thrown).to.not.equal(null);
      expect(thrown!.message).to.include("一对一导师不能转换成不定期导师");
    });

    it("returns solution without DB writes when dryrun is true", async () => {
      const poc = await createUser({ name: "Test POC" });
      const mentee = await createUser({
        name: "Dryrun Mentee",
        menteeStatus: "现届学子",
        pointOfContactId: poc.id,
        menteeApplication: { [menteeSourceField]: "高校合作" },
      });
      const mentor1 = await createUser({ name: "Mentor 1" });
      const mentor2 = await createUser({ name: "Mentor 2" });

      // Existing relational mentorship must stay untouched in dryrun mode.
      await createMentorship(mentor1.id, mentee.id, false, null, transaction);

      const result = await applyInitialSolverOutputImpl(
        { output: `${mentee.id},${mentor1.id},${mentor2.id}`, dryrun: true },
        transaction,
      );

      expect(result).to.have.lengthOf(1);
      expect(result[0].mentee.id).to.equal(mentee.id);
      expect(result[0].pointOfContact?.id).to.equal(poc.id);
      expect(result[0].source).to.equal("高校合作");
      expect(result[0].preferredMentors).to.deep.equal([]);
      expect(result[0].excludedPreferredMentors).to.deep.equal([]);
      expect(result[0].nonPreferredMentors.map((m) => m.id)).to.have.members([
        mentor1.id,
        mentor2.id,
      ]);

      const mentorships = await db.Mentorship.findAll({
        where: { menteeId: mentee.id },
        transaction,
      });
      expect(mentorships).to.have.lengthOf(1);
      expect(mentorships[0].mentorId).to.equal(mentor1.id);
      expect(mentorships[0].transactional).to.equal(false);

      const feedbacks = await db.MatchFeedback.findAll({
        where: { userId: [mentee.id, mentor1.id, mentor2.id] },
        transaction,
      });
      expect(feedbacks).to.have.lengthOf(0);
    });

    it("classifies mentors using latest finalized batch", async () => {
      const mentee = await createUser({ menteeStatus: "现届学子" });
      const preferredMatched = await createUser({ name: "Pref Matched" });
      const preferredExcluded = await createUser({ name: "Pref Excluded" });
      const nonPreferred = await createUser({ name: "Non Preferred" });
      const stalePreferred = await createUser({ name: "Stale Preferred" });

      const earlierBatch = await db.MentorSelectionBatch.create(
        {
          userId: mentee.id,
          finalizedAt: new Date("2025-01-01T00:00:00.000Z"),
        },
        { transaction },
      );
      await db.MentorSelection.create(
        {
          batchId: earlierBatch.id,
          mentorId: stalePreferred.id,
          order: 1,
          reason: "earlier choice",
        },
        { transaction },
      );

      const latestBatch = await db.MentorSelectionBatch.create(
        {
          userId: mentee.id,
          finalizedAt: new Date("2025-02-01T00:00:00.000Z"),
        },
        { transaction },
      );
      await db.MentorSelection.bulkCreate(
        [
          {
            batchId: latestBatch.id,
            mentorId: preferredMatched.id,
            order: 1,
            reason: "top choice",
          },
          {
            batchId: latestBatch.id,
            mentorId: preferredExcluded.id,
            order: 2,
            reason: "second choice",
          },
        ],
        { transaction },
      );

      // Unfinalized draft batch must not override the latest finalized batch.
      const draftBatch = await db.MentorSelectionBatch.create(
        { userId: mentee.id, finalizedAt: null },
        { transaction },
      );
      await db.MentorSelection.create(
        {
          batchId: draftBatch.id,
          mentorId: nonPreferred.id,
          order: 1,
          reason: "draft choice",
        },
        { transaction },
      );

      const output = `${mentee.id},${preferredMatched.id},${nonPreferred.id}`;
      const result = await applyInitialSolverOutputImpl(
        { output, dryrun: true },
        transaction,
      );

      expect(result).to.have.lengthOf(1);
      expect(result[0].pointOfContact).to.equal(null);
      expect(result[0].source).to.equal(null);
      expect(result[0].preferredMentors.map((m) => m.id)).to.deep.equal([
        preferredMatched.id,
      ]);
      expect(result[0].excludedPreferredMentors.map((m) => m.id)).to.deep.equal(
        [preferredExcluded.id],
      );
      expect(result[0].nonPreferredMentors.map((m) => m.id)).to.deep.equal([
        nonPreferred.id,
      ]);
    });

    it("ignores unfinalized-only mentor selection batch", async () => {
      const mentee = await createUser({ menteeStatus: "现届学子" });
      const mentor = await createUser({ name: "Draft Mentor" });

      const draftBatch = await db.MentorSelectionBatch.create(
        { userId: mentee.id, finalizedAt: null },
        { transaction },
      );
      await db.MentorSelection.create(
        {
          batchId: draftBatch.id,
          mentorId: mentor.id,
          order: 1,
          reason: "unfinalized",
        },
        { transaction },
      );

      const result = await applyInitialSolverOutputImpl(
        { output: `${mentee.id},${mentor.id}`, dryrun: true },
        transaction,
      );

      expect(result[0].preferredMentors).to.deep.equal([]);
      expect(result[0].excludedPreferredMentors).to.deep.equal([]);
      expect(result[0].nonPreferredMentors.map((m) => m.id)).to.deep.equal([
        mentor.id,
      ]);
    });

    it("handles blank lines, multiple mentees, and shared mentors", async () => {
      const mentee1 = await createUser({
        name: "Mentee 1",
        menteeStatus: "现届学子",
      });
      const mentee2 = await createUser({
        name: "Mentee 2",
        menteeStatus: "现届学子",
      });
      const sharedMentor = await createUser({ name: "Shared Mentor" });
      const mentor2 = await createUser({ name: "Mentor 2" });

      const output = [
        "",
        `${mentee1.id},${sharedMentor.id}`,
        "   ",
        `${mentee2.id},${sharedMentor.id},${mentor2.id}`,
        "",
      ].join("\n");

      const result = await applyInitialSolverOutputImpl(
        { output, dryrun: false },
        transaction,
      );

      expect(result).to.have.lengthOf(2);
      expect(result.map((r) => r.mentee.id)).to.have.members([
        mentee1.id,
        mentee2.id,
      ]);

      const sharedMentorships = await db.Mentorship.findAll({
        where: { mentorId: sharedMentor.id },
        transaction,
      });
      expect(sharedMentorships).to.have.lengthOf(2);
      expect(sharedMentorships.map((m) => m.menteeId)).to.have.members([
        mentee1.id,
        mentee2.id,
      ]);

      const sharedFeedback = await db.MatchFeedback.findOne({
        where: { userId: sharedMentor.id },
        transaction,
      });
      expect(sharedFeedback).to.not.equal(null);
      expect(sharedFeedback!.feedback.type).to.equal("Mentor");
      if (sharedFeedback!.feedback.type === "Mentor") {
        expect(sharedFeedback!.feedback.mentees).to.have.deep.members([
          { id: mentee1.id },
          { id: mentee2.id },
        ]);
      }

      const mentor2Feedback = await db.MatchFeedback.findOne({
        where: { userId: mentor2.id },
        transaction,
      });
      expect(mentor2Feedback).to.not.equal(null);
      expect(mentor2Feedback!.feedback.type).to.equal("Mentor");
      if (mentor2Feedback!.feedback.type === "Mentor") {
        expect(mentor2Feedback!.feedback.mentees).to.deep.equal([
          { id: mentee2.id },
        ]);
      }
    });

    it("throws NOT_FOUND when mentee does not exist", async () => {
      const mentor = await createUser();
      const missingMenteeId = uuidv4();

      let thrown: TRPCError | null = null;
      try {
        await applyInitialSolverOutputImpl(
          { output: `${missingMenteeId},${mentor.id}`, dryrun: true },
          transaction,
        );
      } catch (err: unknown) {
        thrown = err as TRPCError;
      }
      expect(thrown).to.be.instanceOf(TRPCError);
      expect(thrown!.code).to.equal("NOT_FOUND");
      expect(thrown!.message).to.include("学生");
    });

    it("throws NOT_FOUND when mentor does not exist", async () => {
      const mentee = await createUser({ menteeStatus: "现届学子" });
      const missingMentorId = uuidv4();

      let thrown: TRPCError | null = null;
      try {
        await applyInitialSolverOutputImpl(
          { output: `${mentee.id},${missingMentorId}`, dryrun: true },
          transaction,
        );
      } catch (err: unknown) {
        thrown = err as TRPCError;
      }
      expect(thrown).to.be.instanceOf(TRPCError);
      expect(thrown!.code).to.equal("NOT_FOUND");
      expect(thrown!.message).to.include("导师");
    });

    it("rejects duplicate mentee entries in solver output", async () => {
      const mentee = await createUser({ menteeStatus: "现届学子" });
      const mentor1 = await createUser();
      const mentor2 = await createUser();

      let thrown: Error | null = null;
      try {
        await applyInitialSolverOutputImpl(
          {
            output: `${mentee.id},${mentor1.id}\n${mentee.id},${mentor2.id}`,
            dryrun: true,
          },
          transaction,
        );
      } catch (err: unknown) {
        thrown = err as Error;
      }
      expect(thrown).to.not.equal(null);
      expect(thrown!.message).to.include("Mentee already exists");
    });
  });

  describe("applyInitialSolverOutput", () => {
    let transaction: Transaction;
    let sessionStub: sinon.SinonStub;

    beforeEach(async () => {
      transaction = await sequelize.transaction();
      sinon.stub(sequelize, "transaction").callsFake(async (cb) => {
        return await cb(transaction);
      });
      sessionStub = sinon.stub(nextAuthNext, "getServerSession");
    });

    afterEach(async () => {
      sinon.restore();
      await transaction?.rollback();
    });

    async function setSessionUser(userId: string) {
      const user = await db.User.findByPk(userId, { transaction });
      if (!user) throw new Error(`Test user ${userId} not found`);
      const session: Session = {
        expires: new Date(Date.now() + 60_000).toISOString(),
        me: user,
        impersonated: undefined,
      };
      sessionStub.resolves(session);
    }

    function callApply(output: string, dryrun: boolean) {
      const caller = matchRouter.createCaller({
        req: { headers: {} } as IncomingMessage,
        res: {} as ServerResponse,
      });
      return caller.applyInitialSolverOutput({ output, dryrun });
    }

    it("rejects unauthenticated requests", async () => {
      sessionStub.resolves(null);
      let thrown: TRPCError | null = null;
      try {
        await callApply(`${uuidv4()},${uuidv4()}`, true);
      } catch (err: unknown) {
        thrown = err as TRPCError;
      }
      expect(thrown).to.be.instanceOf(TRPCError);
      expect(thrown!.code).to.equal("UNAUTHORIZED");
    });

    it("rejects non-MentorshipAdmin users", async () => {
      const mentor = await db.User.create(
        {
          id: uuidv4(),
          email: `nonadmin-${uuidv4()}@example.com`,
          name: "Non Admin",
          roles: ["Mentor"],
        },
        { transaction },
      );
      await setSessionUser(mentor.id);

      let thrown: TRPCError | null = null;
      try {
        await callApply(`${uuidv4()},${uuidv4()}`, true);
      } catch (err: unknown) {
        thrown = err as TRPCError;
      }
      expect(thrown).to.be.instanceOf(TRPCError);
      expect(thrown!.code).to.equal("FORBIDDEN");
    });

    it("allows MentorshipAdmin and validates output schema", async () => {
      const admin = await db.User.create(
        {
          id: uuidv4(),
          email: `admin-${uuidv4()}@example.com`,
          name: "Admin",
          roles: ["MentorshipAdmin"],
        },
        { transaction },
      );
      const mentee = await db.User.create(
        {
          id: uuidv4(),
          email: `mentee-${uuidv4()}@example.com`,
          name: "Route Mentee",
          menteeStatus: "现届学子",
        },
        { transaction },
      );
      const mentor = await db.User.create(
        {
          id: uuidv4(),
          email: `mentor-${uuidv4()}@example.com`,
          name: "Route Mentor",
        },
        { transaction },
      );

      await setSessionUser(admin.id);
      const result = await callApply(`${mentee.id},${mentor.id}`, false);

      expect(result).to.have.lengthOf(1);
      expect(result[0].mentee.id).to.equal(mentee.id);
      expect(result[0].nonPreferredMentors.map((m) => m.id)).to.deep.equal([
        mentor.id,
      ]);

      const mentorship = await db.Mentorship.findOne({
        where: { mentorId: mentor.id, menteeId: mentee.id },
        transaction,
      });
      expect(mentorship).to.not.equal(null);
      expect(mentorship!.transactional).to.equal(true);
    });
  });

  describe("createRelationalMentorships", () => {
    let transaction: Transaction;

    beforeEach(async () => {
      transaction = await sequelize.transaction();
    });

    afterEach(async () => {
      await transaction.rollback();
    });

    it("upgrades transactional mentorship to relational in tx", async () => {
      const mentee = await db.User.create(
        {
          id: uuidv4(),
          email: `mentee-${uuidv4()}@example.com`,
          name: "Test Mentee",
          menteeStatus: "现届学子",
        },
        { transaction },
      );

      const mentor = await db.User.create(
        {
          id: uuidv4(),
          email: `mentor-${uuidv4()}@example.com`,
          name: "Test Mentor",
        },
        { transaction },
      );

      const endsAt = new Date("2025-01-01T00:00:00.000Z").toISOString();
      await createMentorship(mentor.id, mentee.id, true, endsAt, transaction);

      await createRelationalMentorships(
        { [mentor.id]: [mentee.id] },
        transaction,
      );

      const mentorship = await db.Mentorship.findOne({
        where: { mentorId: mentor.id, menteeId: mentee.id },
        transaction,
      });
      expect(mentorship).to.not.equal(null);
      expect(mentorship!.transactional).to.equal(false);
      expect(mentorship!.endsAt).to.equal(null);
    });
  });
});
