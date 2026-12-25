import { expect } from "chai";
import moment from "moment-timezone";
import {
  examExpiryTimezone,
  getExamExpiryDate,
  isExamExpired,
  isExamAboutToExpire,
  calculateExamsRequired,
} from "./exams";

const shanghai = (isoLocal: string) => moment.tz(isoLocal, examExpiryTimezone);

describe("Exams Requirements", () => {
  describe("getExamExpiryDate", () => {
    it("expires on same-year Oct 1 if passed at least 180 days before", () => {
      // 2026-04-04 00:00 + 180 days = 2026-10-01 00:00 exactly.
      expect(
        getExamExpiryDate(shanghai("2026-04-04 00:00:00").toDate()).valueOf(),
      ).to.equal(shanghai("2026-10-01 00:00:00").valueOf());

      expect(
        getExamExpiryDate(shanghai("2026-01-15 12:00:00").toDate()).valueOf(),
      ).to.equal(shanghai("2026-10-01 00:00:00").valueOf());
    });

    it("rolls to next-year Oct 1 if passed <180d before Oct 1", () => {
      // 1 second after the 180-day cutoff rolls to 2027-10-01.
      expect(
        getExamExpiryDate(shanghai("2026-04-04 00:00:01").toDate()).valueOf(),
      ).to.equal(shanghai("2027-10-01 00:00:00").valueOf());

      expect(
        getExamExpiryDate(shanghai("2026-07-15 12:00:00").toDate()).valueOf(),
      ).to.equal(shanghai("2027-10-01 00:00:00").valueOf());

      expect(
        getExamExpiryDate(shanghai("2026-09-15 12:00:00").toDate()).valueOf(),
      ).to.equal(shanghai("2027-10-01 00:00:00").valueOf());
    });

    it("expires next-year Oct 1 on/after Oct 1 (no 2-year skip)", () => {
      expect(
        getExamExpiryDate(shanghai("2026-10-01 00:00:00").toDate()).valueOf(),
      ).to.equal(shanghai("2027-10-01 00:00:00").valueOf());

      expect(
        getExamExpiryDate(shanghai("2026-10-02 12:00:00").toDate()).valueOf(),
      ).to.equal(shanghai("2027-10-01 00:00:00").valueOf());

      expect(
        getExamExpiryDate(shanghai("2026-12-25 12:00:00").toDate()).valueOf(),
      ).to.equal(shanghai("2027-10-01 00:00:00").valueOf());
    });

    it("handles leap years accurately", () => {
      expect(
        getExamExpiryDate(shanghai("2028-04-04 00:00:00").toDate()).valueOf(),
      ).to.equal(shanghai("2028-10-01 00:00:00").valueOf());

      expect(
        getExamExpiryDate(shanghai("2028-04-04 00:00:01").toDate()).valueOf(),
      ).to.equal(shanghai("2029-10-01 00:00:00").valueOf());
    });
  });

  describe("isExamExpired", () => {
    it("should return true if lastPassed is undefined", () => {
      void expect(isExamExpired(undefined)).to.be.true;
    });

    it("enforces [Oct 1 Y, Oct 1 Y+1) boundary in Asia/Shanghai", () => {
      const passed = shanghai("2026-01-15 12:00:00").toISOString();

      // 1ms before 2026-10-01 00:00 Asia/Shanghai (2026-09-30 15:59:59.999Z)
      const justBefore = moment("2026-09-30T15:59:59.999Z");
      void expect(isExamExpired(passed, justBefore)).to.be.false;

      // Exactly 2026-10-01 00:00 Asia/Shanghai (2026-09-30 16:00:00.000Z)
      const exactExpiry = moment("2026-09-30T16:00:00.000Z");
      void expect(isExamExpired(passed, exactExpiry)).to.be.true;

      const afterExpiry = shanghai("2026-12-25 12:00:00");
      void expect(isExamExpired(passed, afterExpiry)).to.be.true;
    });

    it("keeps passes within 180d before Oct 1 valid until next year", () => {
      const passedInSep = shanghai("2026-09-15 12:00:00").toISOString();
      void expect(isExamExpired(passedInSep, shanghai("2026-10-01 00:00:00")))
        .to.be.false;
      void expect(isExamExpired(passedInSep, shanghai("2027-09-30 23:59:59")))
        .to.be.false;
      void expect(isExamExpired(passedInSep, shanghai("2027-10-01 00:00:00")))
        .to.be.true;
    });
  });

  describe("isExamAboutToExpire", () => {
    it("should return true if lastPassed is undefined", () => {
      void expect(isExamAboutToExpire(undefined)).to.be.true;
    });

    it("triggers 30 days before Oct 1 (Sep 1 00:00 Asia/Shanghai)", () => {
      const passed = shanghai("2026-01-15 12:00:00").toISOString();

      // 1ms before 2026-09-01 00:00 Asia/Shanghai (2026-08-31 15:59:59.999Z)
      const justBeforeWarning = moment("2026-08-31T15:59:59.999Z");
      void expect(isExamAboutToExpire(passed, justBeforeWarning)).to.be.false;

      // Exactly 2026-09-01 00:00 Asia/Shanghai (2026-08-31 16:00:00.000Z)
      const exactWarning = moment("2026-08-31T16:00:00.000Z");
      void expect(isExamAboutToExpire(passed, exactWarning)).to.be.true;

      // Mid-September (still not expired, but about to expire)
      const midSep = shanghai("2026-09-15 12:00:00");
      void expect(isExamExpired(passed, midSep)).to.be.false;
      void expect(isExamAboutToExpire(passed, midSep)).to.be.true;

      // After Oct 1 (expired)
      const afterOct1 = shanghai("2026-10-10 12:00:00");
      void expect(isExamAboutToExpire(passed, afterOct1)).to.be.true;
    });
  });
});

describe("calculateExamsRequired", () => {
  const now = shanghai("2026-10-05 12:00:00");

  it("should return undefined for all if state is undefined", () => {
    const res = calculateExamsRequired({
      state: undefined,
      features: { exams: true },
      now,
    });
    void expect(res.commsExamRequired).to.be.undefined;
    void expect(res.interviewExamRequired).to.be.undefined;
    void expect(res.handbookExamRequired).to.be.undefined;
  });

  it("should return false for all if exams feature is disabled", () => {
    const res = calculateExamsRequired({
      state: {},
      features: { exams: false },
      now,
    });
    void expect(res.commsExamRequired).to.be.false;
    void expect(res.interviewExamRequired).to.be.false;
    void expect(res.handbookExamRequired).to.be.false;
  });

  it("should require exams if state is empty and exams enabled", () => {
    const res = calculateExamsRequired({
      state: {},
      features: { exams: true },
      now,
    });
    void expect(res.commsExamRequired).to.be.true;
    void expect(res.interviewExamRequired).to.be.true;
    void expect(res.handbookExamRequired).to.be.true;
  });

  it("uses the same Oct 1 expiry rule for all three exams", () => {
    const validPass = shanghai("2026-05-01 12:00:00").toISOString();
    const expiredPass = shanghai("2026-03-01 12:00:00").toISOString();

    // All valid (passed after Apr 4 -> expire 2027-10-01)
    const allValid = calculateExamsRequired({
      state: {
        commsExam: validPass,
        menteeInterviewerExam: validPass,
        handbookExam: validPass,
      },
      features: { exams: true },
      now,
    });
    void expect(allValid.commsExamRequired).to.be.false;
    void expect(allValid.interviewExamRequired).to.be.false;
    void expect(allValid.handbookExamRequired).to.be.false;

    // All expired (passed before Apr 4 -> expired 2026-10-01)
    const allExpired = calculateExamsRequired({
      state: {
        commsExam: expiredPass,
        menteeInterviewerExam: expiredPass,
        handbookExam: expiredPass,
      },
      features: { exams: true },
      now,
    });
    void expect(allExpired.commsExamRequired).to.be.true;
    void expect(allExpired.interviewExamRequired).to.be.true;
    void expect(allExpired.handbookExamRequired).to.be.true;
  });

  it("keeps interview exam valid past 300 days until Oct 1", () => {
    // Passed 2025-11-01 -> expires 2026-10-01 (334 days later, > 300 days).
    const passedNov = shanghai("2025-11-01 12:00:00").toISOString();
    const after310Days = shanghai("2026-09-07 12:00:00");
    const res = calculateExamsRequired({
      state: {
        commsExam: passedNov,
        menteeInterviewerExam: passedNov,
        handbookExam: passedNov,
      },
      features: { exams: true },
      now: after310Days,
    });
    void expect(res.commsExamRequired).to.be.false;
    void expect(res.interviewExamRequired).to.be.false;
    void expect(res.handbookExamRequired).to.be.false;
  });
});
