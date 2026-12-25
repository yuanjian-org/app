import invariant from "shared/invariant";
import {
  DISPLAYED_SUMMARY_KEY,
  DUMMY_SUMMARY_KEY,
  Summary,
} from "shared/Summary";

export const SUMMARY_SWITCHER_HOLD_KEY = "Alt";

export function isArchivedSummaryKey(key: string | null | undefined): boolean {
  return Boolean(
    key && key !== DISPLAYED_SUMMARY_KEY && key !== DUMMY_SUMMARY_KEY,
  );
}

export function shouldActivateSummarySwitcherKey(
  e: Pick<KeyboardEvent, "key" | "ctrlKey" | "metaKey" | "shiftKey" | "target">,
): boolean {
  if (
    e.key !== SUMMARY_SWITCHER_HOLD_KEY ||
    e.ctrlKey ||
    e.metaKey ||
    e.shiftKey
  ) {
    return false;
  }
  const target = e.target as HTMLElement | null;
  if (
    target &&
    (target.tagName === "INPUT" ||
      target.tagName === "TEXTAREA" ||
      target.isContentEditable)
  ) {
    return false;
  }
  return true;
}

export function selectDisplayedSummary(
  summaries: Summary[] | undefined,
  archivedSummaries: Summary[] | undefined,
  requestedKey: string,
  isUserAdmin: boolean,
): { availableSummaries: Summary[] | null; summary: Summary | null } {
  if (!summaries) {
    return { availableSummaries: null, summary: null };
  }
  // Every transcript should have at least one summary
  invariant(summaries.length, "No summaries");
  const availableSummaries =
    isUserAdmin && archivedSummaries
      ? [...summaries, ...archivedSummaries]
      : summaries;
  if (!isUserAdmin || !requestedKey) {
    return { availableSummaries, summary: availableSummaries[0] };
  }
  const match = availableSummaries.find((s) => s.key === requestedKey);
  return { availableSummaries, summary: match ?? availableSummaries[0] };
}
