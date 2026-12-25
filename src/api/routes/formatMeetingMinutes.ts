const AI_DISCLAIMER_PATTERNS = [
  /（注：文档部分内容可能由\s*AI\s*生成）/g,
  /(?:（)?(?:注：)?(?:以上)?内容由\s*AI\s*生成[，,]?\s*仅供参考。?(?:）)?/g,
];

const EMPTY_SECTION_PLACEHOLDERS = ["暂无会议待办", "暂无会议摘要"];

export const SPEAKER_STATS_PREFIX = /^发言时长（分钟[)）][：:][^\n]*(?:\n|$)/;

const RAW_MINUTES_HEADER = /^(?:会议摘要|会议待办)(?:\r?\n|$)/;
const TODO_BULLET_PREFIX = /^[·*-]\s/;
const GENERIC_AI_DISCLAIMER = /(?:AI\s*生成|仅供参考)/;

function isStandaloneTodoDisclaimer(section: string): boolean {
  return (
    !TODO_BULLET_PREFIX.test(section) && GENERIC_AI_DISCLAIMER.test(section)
  );
}

export function isRawMeetingMinutes(text: string): boolean {
  return RAW_MINUTES_HEADER.test(text.trimStart());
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
