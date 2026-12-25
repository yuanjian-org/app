import { expect } from "chai";
import {
  formatExamExpiryDate,
  getExamExpiryDate,
  isExamExpired,
  isExamAboutToExpire,
  calculateExamsRequired,
} from "./exams";

const shanghai = (isoLocal: string) => new Date(`${isoLocal}+08:00`);

describe("Exams Requirements", () => {
  describe("getExamExpiryDate", () => {
    it("returns null for undefined, empty, or malformed dates", () => {
      void expect(getExamExpiryDate(undefined)).to.be.null;
      void expect(getExamExpiryDate("")).to.be.null;
      void expect(getExamExpiryDate("invalid-date")).to.be.null;
    });

    it("expires on same-year Oct 1 if passed at least 180 days before", () => {
      // 2026-04-04 00:00 + 180 days = 2026-10-01 00:00 exactly.
      expect(
        getExamExpiryDate(shanghai("2026-04-04T00:00:00"))?.getTime(),
      ).to.equal(shanghai("2026-10-01T00:00:00").getTime());

      expect(
        getExamExpiryDate(shanghai("2026-01-15T12:00:00"))?.getTime(),
      ).to.equal(shanghai("2026-10-01T00:00:00").getTime());
    });

    it("rolls to next-year Oct 1 if passed <180d before Oct 1", () => {
      // 1 second after the 180-day cutoff rolls to 2027-10-01.
      expect(
        getExamExpiryDate(shanghai("2026-04-04T00:00:01"))?.getTime(),
      ).to.equal(shanghai("2027-10-01T00:00:00").getTime());

      expect(
        getExamExpiryDate(shanghai("2026-07-15T12:00:00"))?.getTime(),
      ).to.equal(shanghai("2027-10-01T00:00:00").getTime());

      expect(
        getExamExpiryDate(shanghai("2026-09-15T12:00:00"))?.getTime(),
      ).to.equal(shanghai("2027-10-01T00:00:00").getTime());
    });

    it("expires next-year Oct 1 on/after Oct 1 (no 2-year skip)", () => {
      expect(
        getExamExpiryDate(shanghai("2026-10-01T00:00:00"))?.getTime(),
      ).to.equal(shanghai("2027-10-01T00:00:00").getTime());

      expect(
        getExamExpiryDate(shanghai("2026-10-02T12:00:00"))?.getTime(),
      ).to.equal(shanghai("2027-10-01T00:00:00").getTime());

      expect(
        getExamExpiryDate(shanghai("2026-12-25T12:00:00"))?.getTime(),
      ).to.equal(shanghai("2027-10-01T00:00:00").getTime());
    });

    it("handles leap years accurately including Feb 29 crossings", () => {
      expect(
        getExamExpiryDate(shanghai("2027-10-01T00:00:00"))?.getTime(),
      ).to.equal(shanghai("2028-10-01T00:00:00").getTime());

      expect(
        getExamExpiryDate(shanghai("2028-02-29T12:00:00"))?.getTime(),
      ).to.equal(shanghai("2028-10-01T00:00:00").getTime());

      expect(
        getExamExpiryDate(shanghai("2028-04-04T00:00:00"))?.getTime(),
      ).to.equal(shanghai("2028-10-01T00:00:00").getTime());

      expect(
        getExamExpiryDate(shanghai("2028-04-04T00:00:01"))?.getTime(),
      ).to.equal(shanghai("2029-10-01T00:00:00").getTime());
    });
  });

  describe("formatExamExpiryDate", () => {
    it("formats Oct 1 00:00 Asia/Shanghai as 10月1日 regardless of TZ", () => {
      // 2026-09-30T16:00:00.000Z is 2026-10-01 00:00:00 Asia/Shanghai.
      expect(
        formatExamExpiryDate(new Date("2026-09-30T16:00:00.000Z")),
      ).to.equal("2026年10月1日");
    });
  });

  describe("isExamExpired", () => {
    it("fails closed for undefined, empty, or malformed dates", () => {
      void expect(isExamExpired(undefined)).to.be.true;
      void expect(isExamExpired("")).to.be.true;
      void expect(isExamExpired("invalid-date")).to.be.true;
    });

    it("enforces [Oct 1 Y, Oct 1 Y+1) boundary in Asia/Shanghai", () => {
      const passed = shanghai("2026-01-15T12:00:00").toISOString();

      // 1ms before 2026-10-01 00:00 Asia/Shanghai (2026-09-30 15:59:59.999Z)
      const justBefore = new Date("2026-09-30T15:59:59.999Z");
      void expect(isExamExpired(passed, justBefore)).to.be.false;

      // Exactly 2026-10-01 00:00 Asia/Shanghai (2026-09-30 16:00:00.000Z)
      const exactExpiry = new Date("2026-09-30T16:00:00.000Z");
      void expect(isExamExpired(passed, exactExpiry)).to.be.true;

      const afterExpiry = shanghai("2026-12-25T12:00:00");
      void expect(isExamExpired(passed, afterExpiry)).to.be.true;
    });

    it("keeps passes within 180d before Oct 1 valid until next year", () => {
      const passedInSep = shanghai("2026-09-15T12:00:00").toISOString();
      void expect(isExamExpired(passedInSep, shanghai("2026-10-01T00:00:00")))
        .to.be.false;
      void expect(isExamExpired(passedInSep, shanghai("2027-09-30T23:59:59")))
        .to.be.false;
      void expect(isExamExpired(passedInSep, shanghai("2027-10-01T00:00:00")))
        .to.be.true;
    });
  });

  describe("isExamAboutToExpire", () => {
    it("fails closed for undefined, empty, or malformed dates", () => {
      void expect(isExamAboutToExpire(undefined)).to.be.true;
      void expect(isExamAboutToExpire("")).to.be.true;
      void expect(isExamAboutToExpire("invalid-date")).to.be.true;
    });

    it("triggers 30 days before Oct 1 (Sep 1 00:00 Asia/Shanghai)", () => {
      const passed = shanghai("2026-01-15T12:00:00").toISOString();

      // 1ms before 2026-09-01 00:00 Asia/Shanghai (2026-08-31 15:59:59.999Z)
      const justBeforeWarning = new Date("2026-08-31T15:59:59.999Z");
      void expect(isExamAboutToExpire(passed, justBeforeWarning)).to.be.false;

      // Exactly 2026-09-01 00:00 Asia/Shanghai (2026-08-31 16:00:00.000Z)
      const exactWarning = new Date("2026-08-31T16:00:00.000Z");
      void expect(isExamAboutToExpire(passed, exactWarning)).to.be.true;

      // Mid-September (still not expired, but about to expire)
      const midSep = shanghai("2026-09-15T12:00:00");
      void expect(isExamExpired(passed, midSep)).to.be.false;
      void expect(isExamAboutToExpire(passed, midSep)).to.be.true;

      // After Oct 1 (expired)
      const afterOct1 = shanghai("2026-10-10T12:00:00");
      void expect(isExamAboutToExpire(passed, afterOct1)).to.be.true;
    });
  });
});

describe("calculateExamsRequired", () => {
  const now = shanghai("2026-10-05T12:00:00");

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
    const validPass = shanghai("2026-05-01T12:00:00").toISOString();
    const expiredPass = shanghai("2026-03-01T12:00:00").toISOString();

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
    const passedNov = shanghai("2025-11-01T12:00:00").toISOString();
    const after310Days = shanghai("2026-09-07T12:00:00");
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
