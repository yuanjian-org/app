import { expect } from "chai";
import {
  isExamExpired,
  isExamAboutToExpire,
  defaultExamExpiryDays,
  calculateExamsRequired,
  interviewExamExpiryDays,
} from "./exams";

describe("Exams Requirements", () => {
  it("should use 2-year expiry durations", () => {
    expect(defaultExamExpiryDays).to.equal(730);
    expect(interviewExamExpiryDays).to.equal(665);
  });

  describe("isExamExpired", () => {
    it("should return true if lastPassed is undefined", () => {
      const result = isExamExpired(undefined);
      void expect(result).to.be.true;
    });

    it("should return true if lastPassed is strictly older than expiryDays", () => {
      // Create a date that is (defaultExamExpiryDays + 1) days ago.
      // Use absolute epoch math to avoid timezone/DST flakiness.
      const daysAgo = defaultExamExpiryDays + 1;
      const lastPassed = new Date(
        Date.now() - daysAgo * 86400000,
      ).toISOString();
      const result = isExamExpired(lastPassed);
      void expect(result).to.be.true;
    });

    it("should return false if lastPassed is newer than expiryDays", () => {
      const daysAgo = defaultExamExpiryDays - 1;
      const lastPassed = new Date(
        Date.now() - daysAgo * 86400000,
      ).toISOString();
      const result = isExamExpired(lastPassed);
      void expect(result).to.be.false;
    });

    it("should work correctly with custom expiryDays", () => {
      const customExpiryDays = 300;

      const expiredDate = new Date(
        Date.now() - (customExpiryDays + 1) * 86400000,
      ).toISOString();
      void expect(isExamExpired(expiredDate, customExpiryDays)).to.be.true;

      const validDate = new Date(
        Date.now() - (customExpiryDays - 1) * 86400000,
      ).toISOString();
      void expect(isExamExpired(validDate, customExpiryDays)).to.be.false;
    });
  });

  describe("isExamAboutToExpire", () => {
    it("should return true if lastPassed is undefined", () => {
      const result = isExamAboutToExpire(undefined);
      void expect(result).to.be.true;
    });

    it("should return true if lastPassed is within the 30-day about to expire window", () => {
      // If defaultExamExpiryDays is 730, the window is 700 to 730.
      const daysAgo = defaultExamExpiryDays - 15; // e.g. 715 days ago
      const lastPassed = new Date(
        Date.now() - daysAgo * 86400000,
      ).toISOString();
      const result = isExamAboutToExpire(lastPassed);
      void expect(result).to.be.true;
    });

    it("should return false if lastPassed is not about to expire (safely valid)", () => {
      const daysAgo = defaultExamExpiryDays - 40; // e.g. 690 days ago
      const lastPassed = new Date(
        Date.now() - daysAgo * 86400000,
      ).toISOString();
      const result = isExamAboutToExpire(lastPassed);
      void expect(result).to.be.false;
    });

    it("should return true if the exam has already expired", () => {
      const daysAgo = defaultExamExpiryDays + 10; // e.g. 740 days ago
      const lastPassed = new Date(
        Date.now() - daysAgo * 86400000,
      ).toISOString();
      const result = isExamAboutToExpire(lastPassed);
      void expect(result).to.be.true;
    });
  });
});

describe("calculateExamsRequired", () => {
  it("should return undefined for all if state is undefined", () => {
    // Tests that if state is undefined, we return undefined regardless
    // of whether the exams feature is enabled.
    const res1 = calculateExamsRequired({
      state: undefined,
      features: { exams: true },
    });
    void expect(res1.commsExamRequired).to.be.undefined;
    void expect(res1.interviewExamRequired).to.be.undefined;
    void expect(res1.handbookExamRequired).to.be.undefined;
  });

  it("should return false for all if exams feature is disabled", () => {
    // When features.exams is false, we should not require any exams.
    const res1 = calculateExamsRequired({
      state: {},
      features: { exams: false },
    });
    void expect(res1.commsExamRequired).to.be.false;
    void expect(res1.interviewExamRequired).to.be.false;
    void expect(res1.handbookExamRequired).to.be.false;
  });

  it("should require exams if state is empty and exams enabled", () => {
    // If exams feature is active and user state is empty, they must pass.
    const res = calculateExamsRequired({
      state: {},
      features: { exams: true },
    });
    void expect(res.commsExamRequired).to.be.true;
    void expect(res.interviewExamRequired).to.be.true;
    void expect(res.handbookExamRequired).to.be.true;
  });

  it("should not require exams if passed recently and exams enabled", () => {
    // If all exams were passed within their respective validity window,
    // none of them should be marked as required.
    const res = calculateExamsRequired({
      state: {
        commsExam: new Date(Date.now() - 400 * 86400000).toISOString(),
        menteeInterviewerExam: new Date(
          Date.now() - 400 * 86400000,
        ).toISOString(),
        handbookExam: new Date(Date.now() - 400 * 86400000).toISOString(),
      },
      features: { exams: true },
    });
    void expect(res.commsExamRequired).to.be.false;
    void expect(res.interviewExamRequired).to.be.false;
    void expect(res.handbookExamRequired).to.be.false;
  });

  it("should require comms/handbook exams after default expiry days", () => {
    // If comms and handbook exams are expired, they should be required.
    const res = calculateExamsRequired({
      state: {
        commsExam: new Date(
          Date.now() - (defaultExamExpiryDays + 1) * 86400000,
        ).toISOString(),
        menteeInterviewerExam: new Date(
          Date.now() - 100 * 86400000,
        ).toISOString(),
        handbookExam: new Date(
          Date.now() - (defaultExamExpiryDays + 1) * 86400000,
        ).toISOString(),
      },
      features: { exams: true },
    });
    void expect(res.commsExamRequired).to.be.true;
    void expect(res.interviewExamRequired).to.be.false;
    void expect(res.handbookExamRequired).to.be.true;
  });

  it("should require interview exam after interview expiry days", () => {
    // If the interviewer exam has expired, it should be required.
    const res = calculateExamsRequired({
      state: {
        commsExam: new Date(Date.now() - 100 * 86400000).toISOString(),
        menteeInterviewerExam: new Date(
          Date.now() - (interviewExamExpiryDays + 1) * 86400000,
        ).toISOString(),
        handbookExam: new Date(Date.now() - 100 * 86400000).toISOString(),
      },
      features: { exams: true },
    });
    void expect(res.commsExamRequired).to.be.false;
    void expect(res.interviewExamRequired).to.be.true;
    void expect(res.handbookExamRequired).to.be.false;
  });
});
