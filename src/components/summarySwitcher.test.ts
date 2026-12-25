import { expect } from "chai";
import {
  isArchivedSummaryKey,
  selectDisplayedSummary,
  shouldActivateSummarySwitcherKey,
  SUMMARY_SWITCHER_HOLD_KEY,
} from "components/summarySwitcher";
import { DISPLAYED_SUMMARY_KEY, Summary } from "shared/Summary";

function makeSummary(key: string): Summary {
  const markdown = `content for ${key}`;
  return {
    transcriptId: "t-1",
    key,
    markdown,
    initialLength: markdown.length,
    deletedLength: 0,
  };
}

describe("summarySwitcher helpers", () => {
  describe("isArchivedSummaryKey", () => {
    it("returns false for displayed or empty keys", () => {
      void expect(isArchivedSummaryKey(DISPLAYED_SUMMARY_KEY)).to.be.false;
      void expect(isArchivedSummaryKey("")).to.be.false;
      void expect(isArchivedSummaryKey(null)).to.be.false;
      void expect(isArchivedSummaryKey(undefined)).to.be.false;
    });

    it("returns true for archived Key2FileAddresses keys", () => {
      void expect(isArchivedSummaryKey("ai_ds_minutes")).to.be.true;
      void expect(isArchivedSummaryKey("ai_minutes")).to.be.true;
      void expect(isArchivedSummaryKey("ai_meeting_transcripts")).to.be.true;
    });
  });

  describe("shouldActivateSummarySwitcherKey", () => {
    const baseEvent = {
      key: SUMMARY_SWITCHER_HOLD_KEY,
      ctrlKey: false,
      metaKey: false,
      shiftKey: false,
      target: { tagName: "BODY", isContentEditable: false } as HTMLElement,
    };

    it("activates on bare Alt key outside editable inputs", () => {
      void expect(shouldActivateSummarySwitcherKey(baseEvent)).to.be.true;
    });

    it("ignores other keys or chorded modifier combinations", () => {
      void expect(
        shouldActivateSummarySwitcherKey({ ...baseEvent, key: "Shift" }),
      ).to.be.false;
      void expect(
        shouldActivateSummarySwitcherKey({ ...baseEvent, metaKey: true }),
      ).to.be.false;
      void expect(
        shouldActivateSummarySwitcherKey({ ...baseEvent, ctrlKey: true }),
      ).to.be.false;
      void expect(
        shouldActivateSummarySwitcherKey({ ...baseEvent, shiftKey: true }),
      ).to.be.false;
    });

    it("ignores Alt when focus is inside an editable element", () => {
      void expect(
        shouldActivateSummarySwitcherKey({
          ...baseEvent,
          target: { tagName: "INPUT", isContentEditable: false } as HTMLElement,
        }),
      ).to.be.false;
      void expect(
        shouldActivateSummarySwitcherKey({
          ...baseEvent,
          target: {
            tagName: "TEXTAREA",
            isContentEditable: false,
          } as HTMLElement,
        }),
      ).to.be.false;
      void expect(
        shouldActivateSummarySwitcherKey({
          ...baseEvent,
          target: { tagName: "DIV", isContentEditable: true } as HTMLElement,
        }),
      ).to.be.false;
    });
  });

  describe("selectDisplayedSummary", () => {
    const displayed = makeSummary(DISPLAYED_SUMMARY_KEY);
    const aiDs = makeSummary("ai_ds_minutes");
    const aiMinutes = makeSummary("ai_minutes");

    it("returns null while summaries are loading", () => {
      const summary = selectDisplayedSummary(
        undefined,
        [aiDs],
        "ai_ds_minutes",
        true,
      );
      void expect(summary).to.be.null;
    });

    it("ignores archived summaries and requestedKey for non-UserAdmin", () => {
      const summary = selectDisplayedSummary(
        [displayed],
        [aiDs, aiMinutes],
        "ai_minutes",
        false,
      );
      expect(summary?.key).to.equal(DISPLAYED_SUMMARY_KEY);
    });

    it("selects requested archived summary for UserAdmin", () => {
      const summary = selectDisplayedSummary(
        [displayed],
        [aiDs, aiMinutes],
        "ai_minutes",
        true,
      );
      expect(summary?.key).to.equal("ai_minutes");
    });

    it("falls back to displayed summary when requestedKey is missing", () => {
      const summary = selectDisplayedSummary(
        [displayed],
        [aiDs],
        "ai_meeting_transcripts",
        true,
      );
      expect(summary?.key).to.equal(DISPLAYED_SUMMARY_KEY);
    });

    it("returns null when no displayed summary exists", () => {
      void expect(selectDisplayedSummary([], [aiDs], "", false)).to.be.null;
      void expect(selectDisplayedSummary([], [aiDs], "", true)).to.be.null;
      void expect(selectDisplayedSummary([], [aiDs], "ai_minutes", true)).to.be
        .null;
    });

    it("selects requested archived summary when displayed is empty", () => {
      const summary = selectDisplayedSummary(
        [],
        [aiDs, aiMinutes],
        "ai_minutes",
        true,
      );
      expect(summary?.key).to.equal("ai_minutes");
    });
  });
});
