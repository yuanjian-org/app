import { DateColumn } from "./DateColumn";
import moment, { Moment } from "moment-timezone";
import { Features } from "./Features";

export const examExpiryTimezone = "Asia/Shanghai";

// Minimum validity period (in days) before an exam can expire on an Oct 1
// boundary. Passing within 180 days before Oct 1 rolls expiry to the next
// year's Oct 1, giving 6-18 months of validity.
export const examMinValidityDays = 180;

// Trigger "about to expire" warnings 30 days before expiry (Sep 1 00:00
// Asia/Shanghai).
export const examAboutToExpireDays = 30;

/**
 * Returns the expiry instant for an exam passed at `lastPassed`: the first
 * Oct 1 00:00 Asia/Shanghai that is at least `examMinValidityDays` (180 days)
 * after `lastPassed`.
 */
export function getExamExpiryDate(lastPassed: DateColumn): Moment {
  const minExpiry = moment
    .tz(lastPassed, examExpiryTimezone)
    .add(examMinValidityDays, "days");
  const oct1SameYear = moment.tz(
    { year: minExpiry.year(), month: 9, day: 1 },
    examExpiryTimezone,
  );
  return minExpiry.isAfter(oct1SameYear)
    ? oct1SameYear.add(1, "year")
    : oct1SameYear;
}

/**
 * @param lastPassed Assume the exam is expired if undefined
 */
export function isExamExpired(
  lastPassed: DateColumn | undefined,
  now: DateColumn | Moment = moment(),
): boolean {
  if (!lastPassed) return true;
  return moment(now).isSameOrAfter(getExamExpiryDate(lastPassed));
}

/**
 * @param lastPassed Assume the exam is expired if undefined
 * @returns Whether the exam is about to expire or already expired
 */
export function isExamAboutToExpire(
  lastPassed: DateColumn | undefined,
  now: DateColumn | Moment = moment(),
): boolean {
  if (!lastPassed) return true;
  const warningStart = getExamExpiryDate(lastPassed).subtract(
    examAboutToExpireDays,
    "days",
  );
  return moment(now).isSameOrAfter(warningStart);
}

export function calculateExamsRequired({
  state,
  features,
  now,
}: {
  state?: {
    commsExam?: DateColumn;
    menteeInterviewerExam?: DateColumn;
    handbookExam?: DateColumn;
  };
  features: Features;
  now?: DateColumn | Moment;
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
