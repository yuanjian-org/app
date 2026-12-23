import { expect } from "chai";
import crypto from "crypto";
import { IncomingMessage, ServerResponse } from "http";
import { TRPCError } from "@trpc/server";
import { Session } from "next-auth";
import * as nextAuthNext from "next-auth/next";
import { Transaction } from "sequelize";
import sinon from "sinon";
import Role from "../../shared/Role";
import { Feedback } from "../../shared/InterviewFeedback";
import { InterviewType } from "../../shared/InterviewType";
import calibrationsRouter, {
  getCalibrationAndCheckPermissionSafe,
} from "./calibrations";
import db from "../database/db";
import sequelize from "../database/sequelize";

describe("getCalibrationAndCheckPermissionSafe", () => {
  let transaction: Transaction;
  let participant: any;
  let nonParticipant: any;
  let calibrationId: string;
  let inactiveCalibrationId: string;
  let interviewId: string;

  beforeEach(async () => {
    transaction = await sequelize.transaction();

    // Create participant (interviewer)
    participant = await db.User.create(
      {
        email: "participant@test.com",
        name: "Test Participant",
      },
      { transaction },
    );

    // Create non-participant
    nonParticipant = await db.User.create(
      {
        email: "nonparticipant@test.com",
        name: "Test Non-Participant",
      },
      { transaction },
    );

    // Create active calibration
    const activeCalibration = await db.Calibration.create(
      {
        type: "MenteeInterview",
        name: "Test Active Calibration",
        active: true,
      },
      { transaction },
    );
    calibrationId = activeCalibration.id;

    // Create inactive calibration
    const inactiveCalibration = await db.Calibration.create(
      {
        type: "MenteeInterview",
        name: "Test Inactive Calibration",
        active: false,
      },
      { transaction },
    );
    inactiveCalibrationId = inactiveCalibration.id;

    // Create an interview in the active calibration with the participant
    const interview = await db.Interview.create(
      {
        type: "MenteeInterview",
        calibrationId: calibrationId,
        intervieweeId: nonParticipant.id,
      },
      { transaction },
    );
    interviewId = interview.id;

    // Create interview feedback to link participant as interviewer
    await db.InterviewFeedback.create(
      {
        interviewId: interviewId,
        interviewerId: participant.id,
      },
      { transaction },
    );
  });

  afterEach(async () => {
    await transaction.rollback();
  });

  it("should allow participants access to active calibrations they are part of", async () => {
    const calibration = await getCalibrationAndCheckPermissionSafe(
      participant,
      calibrationId,
      transaction,
    );
    void expect(calibration).to.not.be.null;
    void expect(calibration?.id).to.equal(calibrationId);
    void expect(calibration?.active).to.be.true;
  });

  it("should disallow participants access to inactive calibrations", async () => {
    const calibration = await getCalibrationAndCheckPermissionSafe(
      participant,
      inactiveCalibrationId,
      transaction,
    );
    void expect(calibration).to.be.null;
  });

  it("should disallow non-participants access to calibrations", async () => {
    // Test access to active calibration
    const activeCalibration = await getCalibrationAndCheckPermissionSafe(
      nonParticipant,
      calibrationId,
      transaction,
    );
    void expect(activeCalibration).to.be.null;

    // Test access to inactive calibration
    const inactiveCalibration = await getCalibrationAndCheckPermissionSafe(
      nonParticipant,
      inactiveCalibrationId,
      transaction,
    );
    void expect(inactiveCalibration).to.be.null;
  });
});

describe("getInterviews", () => {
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

  async function createUser(name: string, roles: Role[] = []): Promise<string> {
    const user = await db.User.create(
      {
        email: `calibrations-${crypto.randomUUID()}@test.com`,
        name,
        roles,
      },
      { transaction },
    );
    return user.id;
  }

  async function createCalibration(options: {
    type?: InterviewType;
    active: boolean;
    managerId?: string | null;
  }): Promise<string> {
    const calibration = await db.Calibration.create(
      {
        type: options.type ?? "MenteeInterview",
        name: `讨论-${crypto.randomUUID()}`,
        active: options.active,
        managerId: options.managerId ?? null,
      },
      { transaction },
    );
    return calibration.id;
  }

  async function createInterviewWithFeedbacks(options: {
    type?: InterviewType;
    calibrationId: string | null;
    intervieweeId: string;
    interviewerIds: string[];
    decision?: Feedback | null;
  }): Promise<string> {
    const interview = await db.Interview.create(
      {
        type: options.type ?? "MenteeInterview",
        calibrationId: options.calibrationId,
        intervieweeId: options.intervieweeId,
        decision: options.decision ?? null,
      },
      { transaction },
    );
    await db.InterviewFeedback.bulkCreate(
      options.interviewerIds.map((interviewerId) => ({
        interviewId: interview.id,
        interviewerId,
      })),
      { transaction },
    );
    return interview.id;
  }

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

  function callGetInterviews(calibrationId: string) {
    const caller = calibrationsRouter.createCaller({
      req: { headers: {} } as IncomingMessage,
      res: {} as ServerResponse,
    });
    return caller.getInterviews(calibrationId);
  }

  async function expectTrpcError(
    fn: () => Promise<unknown>,
    code: TRPCError["code"],
    messageSubstr?: string,
  ) {
    try {
      await fn();
      expect.fail(`Expected TRPCError with code ${code}`);
    } catch (err: unknown) {
      expect(err).to.be.instanceOf(TRPCError);
      const trpcErr = err as TRPCError;
      expect(trpcErr.code).to.equal(code);
      if (messageSubstr) {
        expect(trpcErr.message).to.include(messageSubstr);
      }
    }
  }

  it("rejects unauthenticated requests", async () => {
    sessionStub.resolves(null);
    await expectTrpcError(
      () => callGetInterviews(crypto.randomUUID()),
      "UNAUTHORIZED",
    );
  });

  it("throws notFoundError when calibration does not exist", async () => {
    const adminId = await createUser("Admin", ["MentorshipAdmin"]);
    await setSessionUser(adminId);

    const missingId = crypto.randomUUID();
    await expectTrpcError(
      () => callGetInterviews(missingId),
      "NOT_FOUND",
      `面试讨论 ${missingId}`,
    );
  });

  it("allows MentorshipAdmin and scopes interviews to calibration", async () => {
    const adminId = await createUser("Admin", ["MentorshipAdmin"]);
    const managerId = await createUser("Manager");
    const targetCalId = await createCalibration({
      active: true,
      managerId,
    });
    const otherCalId = await createCalibration({ active: true });

    const interviewee1 = await createUser("Candidate 1");
    const interviewee2 = await createUser("Candidate 2");
    const interviewer1 = await createUser("Interviewer 1");
    const interviewer2 = await createUser("Interviewer 2");

    const decision: Feedback = {
      dimensions: [{ name: "总评", score: 5, comment: "强烈推荐" }],
    };

    const interview1Id = await createInterviewWithFeedbacks({
      calibrationId: targetCalId,
      intervieweeId: interviewee1,
      interviewerIds: [interviewer1, interviewer2],
      decision,
    });
    const interview2Id = await createInterviewWithFeedbacks({
      calibrationId: targetCalId,
      intervieweeId: interviewee2,
      interviewerIds: [interviewer1],
    });
    // Interviews in other calibrations or without calibration are excluded.
    await createInterviewWithFeedbacks({
      calibrationId: otherCalId,
      intervieweeId: await createUser("Other Candidate"),
      interviewerIds: [interviewer1],
    });
    await createInterviewWithFeedbacks({
      calibrationId: null,
      intervieweeId: await createUser("Uncalibrated Candidate"),
      interviewerIds: [interviewer1],
    });

    await setSessionUser(adminId);
    const interviews = await callGetInterviews(targetCalId);

    expect(interviews.map((i) => i.id)).to.have.members([
      interview1Id,
      interview2Id,
    ]);

    const first = interviews.find((i) => i.id === interview1Id);
    expect(first?.interviewee.id).to.equal(interviewee1);
    expect(first?.decision).to.deep.equal(decision);
    expect(first?.calibration?.id).to.equal(targetCalId);
    expect(first?.calibration?.manager?.id).to.equal(managerId);
    expect(first?.feedbacks.map((f) => f.interviewer.id)).to.have.members([
      interviewer1,
      interviewer2,
    ]);

    const second = interviews.find((i) => i.id === interview2Id);
    void expect(second?.decision).to.be.null;
    expect(second?.feedbacks).to.have.lengthOf(1);
  });

  it("allows MentorshipAdmin on inactive and empty calibrations", async () => {
    const adminId = await createUser("Admin", ["MentorshipAdmin"]);
    const calId = await createCalibration({
      type: "MentorInterview",
      active: false,
    });

    await setSessionUser(adminId);
    const empty = await callGetInterviews(calId);
    expect(empty).to.deep.equal([]);

    const interviewId = await createInterviewWithFeedbacks({
      type: "MentorInterview",
      calibrationId: calId,
      intervieweeId: await createUser("Mentor Candidate"),
      interviewerIds: [await createUser("Interviewer")],
    });

    const populated = await callGetInterviews(calId);
    expect(populated.map((i) => i.id)).to.deep.equal([interviewId]);
    expect(populated[0].type).to.equal("MentorInterview");
  });

  it("allows active calibration participant to see peer interviews", async () => {
    const calId = await createCalibration({ active: true });
    const participantId = await createUser("Participant");
    const peerInterviewerId = await createUser("Peer Interviewer");

    const ownInterviewId = await createInterviewWithFeedbacks({
      calibrationId: calId,
      intervieweeId: await createUser("Candidate A"),
      interviewerIds: [participantId],
    });
    const peerInterviewId = await createInterviewWithFeedbacks({
      calibrationId: calId,
      intervieweeId: await createUser("Candidate B"),
      interviewerIds: [peerInterviewerId],
    });

    await setSessionUser(participantId);
    const interviews = await callGetInterviews(calId);

    expect(interviews.map((i) => i.id)).to.have.members([
      ownInterviewId,
      peerInterviewId,
    ]);
  });

  it("denies participant when calibration is inactive", async () => {
    const calId = await createCalibration({ active: false });
    const participantId = await createUser("Participant");
    await createInterviewWithFeedbacks({
      calibrationId: calId,
      intervieweeId: await createUser("Candidate"),
      interviewerIds: [participantId],
    });

    await setSessionUser(participantId);
    await expectTrpcError(
      () => callGetInterviews(calId),
      "FORBIDDEN",
      "没有权限访问",
    );
  });

  it("denies participant from a different active calibration", async () => {
    const targetCalId = await createCalibration({ active: true });
    const otherCalId = await createCalibration({ active: true });
    const otherParticipantId = await createUser("Other Participant");

    await createInterviewWithFeedbacks({
      calibrationId: targetCalId,
      intervieweeId: await createUser("Target Candidate"),
      interviewerIds: [await createUser("Target Interviewer")],
    });
    await createInterviewWithFeedbacks({
      calibrationId: otherCalId,
      intervieweeId: await createUser("Other Candidate"),
      interviewerIds: [otherParticipantId],
    });

    await setSessionUser(otherParticipantId);
    await expectTrpcError(
      () => callGetInterviews(targetCalId),
      "FORBIDDEN",
      "没有权限访问",
    );
  });

  it("denies operator, manager, interviewee, and stranger", async () => {
    const managerId = await createUser("Manager");
    const calId = await createCalibration({
      active: true,
      managerId,
    });
    const intervieweeId = await createUser("Candidate");
    const interviewerId = await createUser("Interviewer");
    await createInterviewWithFeedbacks({
      calibrationId: calId,
      intervieweeId,
      interviewerIds: [interviewerId],
    });

    const operatorId = await createUser("Operator", ["MentorshipOperator"]);
    const strangerId = await createUser("Stranger", ["Mentor"]);

    for (const userId of [operatorId, managerId, intervieweeId, strangerId]) {
      await setSessionUser(userId);
      await expectTrpcError(
        () => callGetInterviews(calId),
        "FORBIDDEN",
        "没有权限访问",
      );
    }
  });
});
