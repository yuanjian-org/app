import { expect } from "chai";
import sinon from "sinon";
import {
  formatExamExpiryDate,
  getExamExpiryDate,
  isExamExpired,
  isExamAboutToExpire,
  calculateExamsRequired,
  ExamStateKey,
} from "./exams";
import { UserState } from "./UserState";

/** Parses a local Asia/Shanghai time like "2026-10-01T00:00:00". */
const sh = (local: string) => new Date(`${local}+08:00`);

describe("getExamExpiryDate", () => {
  it("returns null for missing or invalid dates", () => {
    void expect(getExamExpiryDate(undefined)).to.be.null;
    void expect(getExamExpiryDate("")).to.be.null;
    void expect(getExamExpiryDate("invalid")).to.be.null;
  });

  // [last passed, expected expiry], both in Asia/Shanghai.
  const cases: [string, string][] = [
    // At least 180 days before Oct 1: expires the same year.
    ["2026-01-15T12:00:00", "2026-10-01T00:00:00"],
    ["2026-04-04T00:00:00", "2026-10-01T00:00:00"], // exactly 180 days
    // Less than 180 days before Oct 1: rolls to the next year.
    ["2026-04-04T00:00:01", "2027-10-01T00:00:00"],
    ["2026-09-15T12:00:00", "2027-10-01T00:00:00"],
    // On or after Oct 1: the next year, never two years later.
    ["2026-10-01T00:00:00", "2027-10-01T00:00:00"],
    ["2026-12-25T12:00:00", "2027-10-01T00:00:00"],
    // Leap years.
    ["2027-10-01T00:00:00", "2028-10-01T00:00:00"],
    ["2028-02-29T12:00:00", "2028-10-01T00:00:00"],
    ["2028-04-04T00:00:01", "2029-10-01T00:00:00"],
  ];
  for (const [passed, expiry] of cases) {
    it(`${passed} expires at ${expiry}`, () => {
      expect(getExamExpiryDate(sh(passed).toISOString())?.getTime()).to.equal(
        sh(expiry).getTime(),
      );
    });
  }
});

describe("formatExamExpiryDate", () => {
  it("formats in Asia/Shanghai regardless of local timezone", () => {
    expect(formatExamExpiryDate(new Date("2026-09-30T16:00:00Z"))).to.equal(
      "2026年10月1日",
    );
  });
});

describe("isExamExpired and isExamAboutToExpire", () => {
  // Expires 2026-10-01 00:00 Asia/Shanghai (2026-09-30T16:00:00Z).
  const passed = sh("2026-01-15T12:00:00").toISOString();

  it("treat missing or invalid dates as expired", () => {
    for (const d of [undefined, "", "invalid"]) {
      void expect(isExamExpired(d)).to.be.true;
      void expect(isExamAboutToExpire(d)).to.be.true;
    }
  });

  it("expire at Oct 1 00:00 Asia/Shanghai", () => {
    const at = (iso: string) => isExamExpired(passed, new Date(iso));
    void expect(at("2026-09-30T15:59:59.999Z")).to.be.false;
    void expect(at("2026-09-30T16:00:00.000Z")).to.be.true;
  });

  it("are about to expire from Sep 1 00:00 Asia/Shanghai", () => {
    const at = (iso: string) => isExamAboutToExpire(passed, new Date(iso));
    void expect(at("2026-08-31T15:59:59.999Z")).to.be.false;
    void expect(at("2026-08-31T16:00:00.000Z")).to.be.true;
    void expect(at("2026-10-10T00:00:00.000Z")).to.be.true;
  });
});

describe("calculateExamsRequired", () => {
  let clock: sinon.SinonFakeTimers;
  beforeEach(() => {
    clock = sinon.useFakeTimers({
      now: sh("2026-10-05T12:00:00"),
      toFake: ["Date"],
    });
  });
  afterEach(() => clock.restore());

  const all = (d: string) => ({
    commsExam: d,
    menteeInterviewerExam: d,
    handbookExam: d,
  });

  it("returns undefined for all if state is undefined", () => {
    expect(
      calculateExamsRequired({ state: undefined, features: { exams: true } }),
    ).to.deep.equal({
      commsExamRequired: undefined,
      interviewExamRequired: undefined,
      handbookExamRequired: undefined,
    });
  });

  it("returns false for all if exams feature is disabled", () => {
    expect(
      calculateExamsRequired({ state: {}, features: { exams: false } }),
    ).to.deep.equal({
      commsExamRequired: false,
      interviewExamRequired: false,
      handbookExamRequired: false,
    });
  });

  it("applies the same Oct 1 rule to all three exams", () => {
    const required = (state: Pick<UserState, ExamStateKey>) =>
      Object.values(
        calculateExamsRequired({ state, features: { exams: true } }),
      );

    expect(required({})).to.deep.equal([true, true, true]);
    // Expired on 2026-10-01.
    expect(
      required(all(sh("2026-03-01T12:00:00").toISOString())),
    ).to.deep.equal([true, true, true]);
    // Valid until 2027-10-01.
    expect(
      required(all(sh("2026-05-01T12:00:00").toISOString())),
    ).to.deep.equal([false, false, false]);
  });
});
