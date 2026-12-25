import { DISPLAYED_SUMMARY_KEY, Summary } from "shared/Summary";

export const SUMMARY_SWITCHER_HOLD_KEY = "Alt";

export function isArchivedSummaryKey(key: string | null | undefined): boolean {
  return Boolean(key && key !== DISPLAYED_SUMMARY_KEY);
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
): Summary | null {
  if (!summaries) {
    return null;
  }
  const displayed = summaries[0] ?? null;
  if (!isUserAdmin || !isArchivedSummaryKey(requestedKey)) {
    return displayed;
  }
  const match = archivedSummaries?.find((s) => s.key === requestedKey);
  return match ?? displayed;
}
