import { DateColumn } from "./DateColumn";
import { Features } from "./Features";

export type ExamStateKey =
  | "commsExam"
  | "handbookExam"
  | "menteeInterviewerExam";

// Asia/Shanghai has been a fixed UTC+08:00 offset with no DST since 1991.
// Using fixed-offset UTC arithmetic avoids pulling moment-timezone's tzdata
// into client bundles.
export const examExpiryTimezone = "Asia/Shanghai";
const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

// Minimum validity period (in days) before an exam can expire on an Oct 1
// boundary. Passing within 180 days before Oct 1 rolls expiry to the next
// year's Oct 1, giving 6-18 months of validity.
export const examMinValidityDays = 180;

// Trigger "about to expire" warnings 30 days before expiry (Sep 1 00:00
// Asia/Shanghai).
export const examAboutToExpireDays = 30;

function toEpochMs(d: Date | DateColumn): number {
  return d instanceof Date ? d.getTime() : new Date(d).getTime();
}

/**
 * Returns the expiry instant for an exam passed at `lastPassed`: the first
 * Oct 1 00:00 Asia/Shanghai that is at least `examMinValidityDays` (180 days)
 * after `lastPassed`. Returns `null` if `lastPassed` is missing or invalid.
 */
export function getExamExpiryDate(
  lastPassed: Date | DateColumn | undefined,
): Date | null {
  if (!lastPassed) return null;
  const passedMs = toEpochMs(lastPassed);
  if (Number.isNaN(passedMs)) return null;

  const minExpiryMs = passedMs + examMinValidityDays * DAY_MS;
  const minExpiryShanghaiYear = new Date(
    minExpiryMs + SHANGHAI_OFFSET_MS,
  ).getUTCFullYear();
  const oct1SameYearMs =
    Date.UTC(minExpiryShanghaiYear, 9, 1) - SHANGHAI_OFFSET_MS;
  const expiryMs =
    minExpiryMs > oct1SameYearMs
      ? Date.UTC(minExpiryShanghaiYear + 1, 9, 1) - SHANGHAI_OFFSET_MS
      : oct1SameYearMs;
  return new Date(expiryMs);
}

/**
 * Formats an expiry instant as `YYYY年M月D日` in Asia/Shanghai (UTC+8).
 */
export function formatExamExpiryDate(expiry: Date): string {
  const shanghai = new Date(expiry.getTime() + SHANGHAI_OFFSET_MS);
  return (
    `${shanghai.getUTCFullYear()}年` +
    `${shanghai.getUTCMonth() + 1}月` +
    `${shanghai.getUTCDate()}日`
  );
}

/**
 * @param lastPassed Assume the exam is expired if undefined or invalid
 */
export function isExamExpired(
  lastPassed: Date | DateColumn | undefined,
  now: Date | DateColumn = new Date(),
): boolean {
  const expiry = getExamExpiryDate(lastPassed);
  if (!expiry) return true;
  return toEpochMs(now) >= expiry.getTime();
}

/**
 * @param lastPassed Assume the exam is expired if undefined or invalid
 * @returns Whether the exam is about to expire or already expired
 */
export function isExamAboutToExpire(
  lastPassed: Date | DateColumn | undefined,
  now: Date | DateColumn = new Date(),
): boolean {
  const expiry = getExamExpiryDate(lastPassed);
  if (!expiry) return true;
  const warningStartMs = expiry.getTime() - examAboutToExpireDays * DAY_MS;
  return toEpochMs(now) >= warningStartMs;
}

export function calculateExamsRequired({
  state,
  features,
  now,
}: {
  state?: {
    commsExam?: Date | DateColumn;
    menteeInterviewerExam?: Date | DateColumn;
    handbookExam?: Date | DateColumn;
  };
  features: Features;
  now?: Date | DateColumn;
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
    commsExamRequired: isExamExpired(state.commsExam, now),
    interviewExamRequired: isExamExpired(state.menteeInterviewerExam, now),
    handbookExamRequired: isExamExpired(state.handbookExam, now),
  };
}
