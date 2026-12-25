import type { SpeakerStats } from "../TencentMeeting";

const AI_DISCLAIMER_PATTERNS = [
  /（注：文档部分内容可能由\s*AI\s*生成）/g,
  /(?:（)?(?:注：)?(?:以上)?内容由\s*AI\s*生成[，,]?\s*仅供参考。?(?:）)?/g,
];

const EMPTY_SECTION_PLACEHOLDERS = ["暂无会议待办", "暂无会议摘要"];

const TODO_BULLET_PREFIX = /^[·*-]\s/;
const GENERIC_AI_DISCLAIMER = /(?:AI\s*生成|仅供参考)/;

function computeSpeakerPercentages(durations: number[]): number[] {
  const total = durations.reduce((sum, d) => sum + d, 0);
  if (total <= 0) {
    return [];
  }

  const exact = durations.map((d) => (d / total) * 100);
  const percentages = exact.map((e) => Math.floor(e));
  const remaining = 100 - percentages.reduce((sum, p) => sum + p, 0);

  const indices = exact.map((_, i) => i);
  indices.sort((a, b) => {
    const remDiff = exact[b] - percentages[b] - (exact[a] - percentages[a]);
    if (Math.abs(remDiff) > 1e-9) {
      return remDiff;
    }
    return a - b;
  });

  for (let i = 0; i < remaining; i++) {
    percentages[indices[i]] += 1;
  }
  return percentages;
}

/**
 * Formats speaker durations as integer percentages sorted descending.
 * Returns an empty string when there are no speakers or total duration is 0.
 */
export function formatSpeakerStats(stats: SpeakerStats): string {
  const valid = stats.filter(
    (s) => Number.isFinite(s.totalTime) && s.totalTime >= 0,
  );
  if (valid.length === 0) {
    return "";
  }

  const sorted = [...valid].sort((a, b) => b.totalTime - a.totalTime);
  const percentages = computeSpeakerPercentages(sorted.map((s) => s.totalTime));
  if (percentages.length === 0) {
    return "";
  }

  return (
    "发言时长：" +
    sorted.map((s, i) => `${s.speakerName}：${percentages[i]}%`).join("，") +
    "\n"
  );
}

function isStandaloneTodoDisclaimer(section: string): boolean {
  return (
    !TODO_BULLET_PREFIX.test(section) && GENERIC_AI_DISCLAIMER.test(section)
  );
}

/**
 * Formats Tencent Meeting's `ai_ds_minutes` text export into markdown.
 *
 * @returns An empty string if there is no meeting summary or TODOs.
 */
export default function formatMeetingMinutes(minutes: string): string {
  let cleaned = minutes.replace(/\r\n?/g, "\n");
  for (const pattern of AI_DISCLAIMER_PATTERNS) {
    cleaned = cleaned.replace(pattern, "");
  }
  for (const placeholder of EMPTY_SECTION_PLACEHOLDERS) {
    cleaned = cleaned.replaceAll(placeholder, "");
  }

  const sections = cleaned
    .split(/\n{2,}/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);

  const summaryStart = sections[0]?.startsWith("会议摘要") ? 1 : 0;
  const todoIndex = sections.findIndex((s) => s.startsWith("会议待办"));

  const summary =
    todoIndex >= 0
      ? sections.slice(summaryStart, todoIndex)
      : sections.slice(summaryStart);
  const todo =
    todoIndex >= 0
      ? sections
          .slice(todoIndex + 1)
          .filter((s) => !isStandaloneTodoDisclaimer(s))
      : [];

  const formatted: string[] = [];
  if (todo.length > 0) {
    formatted.push("### 会议待办", ...todo.map((s) => formatTodoItem(s)));
  }
  if (summary.length > 0) {
    formatted.push(
      "### 会议摘要",
      ...summary.map((s) => formatDsSummaryBlock(s)),
    );
  }

  return formatted.join("\n\n\n");
}

function formatTodoItem(section: string): string {
  return section.replaceAll("· ", "* ");
}

function formatDsSummaryBlock(section: string): string {
  return section.startsWith("• ") ? `**${section.slice(2).trim()}**` : section;
}

/**
 * Formats raw AI meeting minutes with speaker stats prepended.
 *
 * @returns null if the formatted minutes are empty.
 */
export function formatAiMinutesSummary(
  summary: string,
  speakerStats: SpeakerStats,
): string | null {
  const minutes = formatMeetingMinutes(summary);
  return minutes.length === 0
    ? null
    : formatSpeakerStats(speakerStats) + minutes;
}
