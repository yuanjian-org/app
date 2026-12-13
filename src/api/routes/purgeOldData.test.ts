import { expect } from "chai";
import { Transaction } from "sequelize";
import db from "../database/db";
import sequelize from "../database/sequelize";
import { purgeOldData } from "./purgeOldData";

describe("purgeOldData", () => {
  let transaction: Transaction;

  beforeEach(async () => {
    transaction = await sequelize.transaction();
  });

  afterEach(async () => {
    await transaction.rollback();
  });

  it("should purge old EventLog, InterviewFeedbackUpdateAttempt, and MeetingHistory records", async () => {
    const now = Date.now();
    const oneDay = 86400000;

    const oldEventLogDate = new Date(now - 366 * oneDay); // Older than 365 days
    const newEventLogDate = new Date(now - 10 * oneDay);

    const oldInterviewAttemptDate = new Date(now - 31 * oneDay); // Older than 30 days
    const newInterviewAttemptDate = new Date(now - 10 * oneDay);

    const oldMeetingHistoryDate = new Date(now - 61 * oneDay); // Older than 60 days
    const newMeetingHistoryDate = new Date(now - 10 * oneDay);

    // Create EventLog records
    await db.EventLog.create(
      {
        userId: null,
        data: {
          type: "MeetingCreation",
          tmUserId: "test1",
          meetingId: "test1",
          meetingLink: "https://test.com",
        },
      },
      { transaction },
    );
    const oldEventLog = await db.EventLog.findOne({
      transaction,
      order: [["id", "DESC"]],
    });
    await sequelize.query(
      `UPDATE "EventLogs" SET "updatedAt" = ? WHERE id = ?`,
      {
        replacements: [oldEventLogDate, oldEventLog!.id],
        transaction,
      },
    );

    await db.EventLog.create(
      {
        userId: null,
        data: {
          type: "MeetingCreation",
          tmUserId: "test2",
          meetingId: "test2",
          meetingLink: "https://test.com",
        },
      },
      { transaction },
    );
    const newEventLog = await db.EventLog.findOne({
      transaction,
      order: [["id", "DESC"]],
    });
    await sequelize.query(
      `UPDATE "EventLogs" SET "updatedAt" = ? WHERE id = ?`,
      {
        replacements: [newEventLogDate, newEventLog!.id],
        transaction,
      },
    );

    // Create InterviewFeedbackUpdateAttempt records
    await db.InterviewFeedbackUpdateAttempt.create(
      {
        intervieweeId: `test-interviewee-old-${Date.now()}`,
        interviewType: "MenteeInterview",
      },
      { transaction },
    );
    const oldAttempt = await db.InterviewFeedbackUpdateAttempt.findOne({
      transaction,
      order: [["id", "DESC"]],
    });
    await sequelize.query(
      `UPDATE "InterviewFeedbackUpdateAttempts" SET "updatedAt" = ? WHERE id = ?`,
      {
        replacements: [oldInterviewAttemptDate, oldAttempt!.id],
        transaction,
      },
    );

    await db.InterviewFeedbackUpdateAttempt.create(
      {
        intervieweeId: `test-interviewee-new-${Date.now()}`,
        interviewType: "MenteeInterview",
      },
      { transaction },
    );
    const newAttempt = await db.InterviewFeedbackUpdateAttempt.findOne({
      transaction,
      order: [["id", "DESC"]],
    });
    await sequelize.query(
      `UPDATE "InterviewFeedbackUpdateAttempts" SET "updatedAt" = ? WHERE id = ?`,
      {
        replacements: [newInterviewAttemptDate, newAttempt!.id],
        transaction,
      },
    );

    // Create MeetingHistory records
    const testGroup = await db.Group.create(
      { name: "Test Group", public: true },
      { transaction },
    );

    await db.MeetingHistory.create(
      {
        meetingId: `test-meeting-old-${Date.now()}`,
        groupId: testGroup.id,
        subject: "test",
        state: 1,
        startTime: new Date(),
        endTime: new Date(),
      },
      { transaction },
    );
    const oldMeeting = await db.MeetingHistory.findOne({
      transaction,
      order: [["id", "DESC"]],
    });
    await sequelize.query(
      `UPDATE "MeetingHistories" SET "updatedAt" = ? WHERE id = ?`,
      {
        replacements: [oldMeetingHistoryDate, oldMeeting!.id],
        transaction,
      },
    );

    await db.MeetingHistory.create(
      {
        meetingId: `test-meeting-new-${Date.now()}`,
        groupId: testGroup.id,
        subject: "test",
        state: 1,
        startTime: new Date(),
        endTime: new Date(),
      },
      { transaction },
    );
    const newMeeting = await db.MeetingHistory.findOne({
      transaction,
      order: [["id", "DESC"]],
    });
    await sequelize.query(
      `UPDATE "MeetingHistories" SET "updatedAt" = ? WHERE id = ?`,
      {
        replacements: [newMeetingHistoryDate, newMeeting!.id],
        transaction,
      },
    );

    // Call purgeOldData
    await purgeOldData(transaction);

    // Verify EventLogs
    const eventLogs = await db.EventLog.findAll({
      where: { id: [oldEventLog!.id, newEventLog!.id] },
      transaction,
    });
    expect(eventLogs.length).to.equal(1);
    expect(eventLogs[0].id).to.equal(newEventLog!.id);

    // Verify InterviewFeedbackUpdateAttempts
    const attempts = await db.InterviewFeedbackUpdateAttempt.findAll({
      where: { id: [oldAttempt!.id, newAttempt!.id] },
      transaction,
    });
    expect(attempts.length).to.equal(1);
    expect(attempts[0].id).to.equal(newAttempt!.id);

    // Verify MeetingHistories
    const meetings = await db.MeetingHistory.findAll({
      where: { id: [oldMeeting!.id, newMeeting!.id] },
      transaction,
    });
    expect(meetings.length).to.equal(1);
    expect(meetings[0].id).to.equal(newMeeting!.id);
  });

  it("purges VerificationCodeSend rows older than 32 days", async () => {
    const now = Date.now();
    const oneDay = 86400000;

    const oldSend = await db.VerificationCodeSend.create(
      {
        channel: "sms",
        international: false,
        target: "+8613800138001",
        ip: "203.0.113.1",
        createdAt: new Date(now - 33 * oneDay),
      },
      { transaction },
    );
    const withinMonthSend = await db.VerificationCodeSend.create(
      {
        channel: "sms",
        international: false,
        target: "+8613800138002",
        ip: "203.0.113.1",
        createdAt: new Date(now - 20 * oneDay),
      },
      { transaction },
    );

    await purgeOldData(transaction);

    const remaining = await db.VerificationCodeSend.findAll({
      where: { id: [oldSend.id, withinMonthSend.id] },
      transaction,
    });
    expect(remaining.map((r) => r.id)).to.deep.equal([withinMonthSend.id]);
  });

  it("purges only expired VerificationCodeLimitLift rows", async () => {
    const now = Date.now();
    await db.VerificationCodeLimitLift.bulkCreate(
      [
        {
          scope: "sms",
          channel: "sms",
          subject: "",
          window: "hour",
          expiresAt: new Date(now - 1000),
        },
        {
          scope: "email",
          channel: "email",
          subject: "",
          window: "hour",
          expiresAt: new Date(now + 60000),
        },
      ],
      { transaction },
    );

    await purgeOldData(transaction);

    const remaining = await db.VerificationCodeLimitLift.findAll({
      where: { scope: ["sms", "email"], subject: "", window: "hour" },
      transaction,
    });
    expect(remaining.map((r) => r.scope)).to.deep.equal(["email"]);
  });
});
