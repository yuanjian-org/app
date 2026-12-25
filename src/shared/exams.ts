import { DateColumn } from "./DateColumn";
import { Features } from "./Features";
import { UserState } from "./UserState";
import { getTimestamp } from "./strings/getTimestamp";

export type ExamStateKey =
  | "commsExam"
  | "handbookExam"
  | "menteeInterviewerExam";

// Asia/Shanghai has been a fixed UTC+08:00 offset with no DST since 1991.
// Fixed-offset arithmetic avoids shipping moment-timezone data to clients.
const shanghaiOffsetMs = 8 * 60 * 60 * 1000;
const dayMs = 24 * 60 * 60 * 1000;

// An exam expires on the first Oct 1 (Asia/Shanghai) at least this many days
// after the last pass, giving 6-18 months of validity.
const minValidityDays = 180;

// Exams are "about to expire" this many days before expiry (Sep 1).
const aboutToExpireDays = 30;

/** Oct 1 00:00 Asia/Shanghai of the given year, in epoch ms. */
function oct1(year: number): number {
  return Date.UTC(year, 9, 1) - shanghaiOffsetMs;
}

/**
 * @returns the first Oct 1 00:00 Asia/Shanghai that is at least 180 days after
 * `lastPassed`, or null if `lastPassed` is missing or invalid.
 */
export function getExamExpiryDate(
  lastPassed: DateColumn | undefined,
): Date | null {
  if (!lastPassed) return null;
  const minExpiry = getTimestamp(lastPassed) + minValidityDays * dayMs;
  if (Number.isNaN(minExpiry)) return null;
  const year = new Date(minExpiry + shanghaiOffsetMs).getUTCFullYear();
  return new Date(minExpiry > oct1(year) ? oct1(year + 1) : oct1(year));
}

/** Formats a date as `YYYY年M月D日` in Asia/Shanghai. */
export function formatExamExpiryDate(expiry: Date): string {
  const d = new Date(expiry.getTime() + shanghaiOffsetMs);
  return `${d.getUTCFullYear()}年${d.getUTCMonth() + 1}月${d.getUTCDate()}日`;
}

/**
 * @param lastPassed Treated as expired if missing or invalid.
 */
export function isExamExpired(
  lastPassed: DateColumn | undefined,
  now: Date = new Date(),
): boolean {
  const expiry = getExamExpiryDate(lastPassed);
  return !expiry || now.getTime() >= expiry.getTime();
}

/**
 * @param lastPassed Treated as expired if missing or invalid.
 * @returns Whether the exam is about to expire or already expired.
 */
export function isExamAboutToExpire(
  lastPassed: DateColumn | undefined,
  now: Date = new Date(),
): boolean {
  return isExamExpired(
    lastPassed,
    new Date(now.getTime() + aboutToExpireDays * dayMs),
  );
}

export function calculateExamsRequired({
  state,
  features,
}: {
  state?: Pick<UserState, ExamStateKey>;
  features: Features;
}) {
  if (state === undefined) {
    return {
      commsExamRequired: undefined,
      interviewExamRequired: undefined,
      handbookExamRequired: undefined,
    };
  }
  if (!features.exams) {
    return {
      commsExamRequired: false,
      interviewExamRequired: false,
      handbookExamRequired: false,
    };
  }

  return {
    commsExamRequired: isExamExpired(state.commsExam),
    interviewExamRequired: isExamExpired(state.menteeInterviewerExam),
    handbookExamRequired: isExamExpired(state.handbookExam),
  };
}
