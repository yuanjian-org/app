const AI_DISCLAIMER_PATTERNS = [
  /（注：文档部分内容可能由\s*AI\s*生成）/g,
  /(?:（)?(?:注：)?(?:以上)?内容由\s*AI\s*生成[，,]?\s*仅供参考。?(?:）)?/g,
];

const BOLD_AI_DISCLAIMER_PATTERNS = AI_DISCLAIMER_PATTERNS.map(
  (pattern) => new RegExp(`\\*\\*${pattern.source}\\*\\*`, "g"),
);

const EMPTY_SECTION_PLACEHOLDERS = ["暂无会议待办", "暂无会议摘要"];

const SPEAKER_STATS_PREFIX = /^发言时长（分钟[)）][：:][^\n]*(?:\n|$)/;

const TODO_BULLET_PREFIX = /^[·*-]\s/;
const GENERIC_AI_DISCLAIMER = /(?:AI\s*生成|仅供参考)/;

function isStandaloneTodoDisclaimer(section: string): boolean {
  return (
    !TODO_BULLET_PREFIX.test(section) && GENERIC_AI_DISCLAIMER.test(section)
  );
}

export function stripAiDisclaimers(text: string): string {
  let result = text;
  for (const pattern of AI_DISCLAIMER_PATTERNS) {
    result = result.replace(pattern, "");
  }
  return result;
}

function extractMinutesSections(minutes: string): {
  summary: string[];
  todo: string[];
} {
  let cleaned = stripAiDisclaimers(minutes.replace(/\r\n?/g, "\n"));
  for (const placeholder of EMPTY_SECTION_PLACEHOLDERS) {
    cleaned = cleaned.replaceAll(placeholder, "");
  }

  const sections = cleaned
    .split(/\n{2,}/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);

  const summaryStart = sections[0]?.startsWith("会议摘要") ? 1 : 0;
  const todoIndex = sections.findIndex((s) => s.startsWith("会议待办"));

  if (todoIndex >= 0) {
    return {
      summary: sections.slice(summaryStart, todoIndex),
      todo: sections
        .slice(todoIndex + 1)
        .filter((s) => !isStandaloneTodoDisclaimer(s)),
    };
  }
  return {
    summary: sections.slice(summaryStart),
    todo: [],
  };
}

function joinFormattedSections(
  todo: string[],
  summary: string[],
  formatSummary: (section: string) => string,
): string {
  const formatted: string[] = [];
  if (todo.length > 0) {
    formatted.push("### 会议待办", ...todo.map((s) => formatTodoItem(s)));
  }
  if (summary.length > 0) {
    formatted.push("### 会议摘要", ...summary.map((s) => formatSummary(s)));
  }
  return formatted.join("\n\n\n");
}

/**
 * @returns An empty string if there is no meeting minutes or TODOs.
 */
export default function formatMeetingMinutes(minutes: string): string {
  const { summary, todo } = extractMinutesSections(minutes);
  return joinFormattedSections(todo, summary, formatSummaryBlock);
}

/**
 * Formats Tencent Meeting's `ai_ds_minutes` export as a fallback when
 * `ai_minutes` is permanently empty.
 *
 * @returns An empty string if there is no meeting minutes or TODOs.
 */
export function formatDsMeetingMinutes(minutes: string): string {
  const { summary, todo } = extractMinutesSections(minutes);
  return joinFormattedSections(todo, summary, formatDsSummaryBlock);
}

/**
 * Strips leftover AI disclaimers from an already-formatted AI minutes summary.
 *
 * @returns An empty string if no actual summary or TODO content remains.
 */
export function cleanFormattedAiMinutes(markdown: string): string {
  const normalized = markdown.replace(/\r\n?/g, "\n");
  const speakerMatch = normalized.match(SPEAKER_STATS_PREFIX);
  const speakerPrefix = speakerMatch ? speakerMatch[0] : "";
  const body = normalized.slice(speakerPrefix.length);

  let cleanedBody = body;
  for (const pattern of BOLD_AI_DISCLAIMER_PATTERNS) {
    cleanedBody = cleanedBody.replace(pattern, "");
  }
  cleanedBody = stripAiDisclaimers(cleanedBody);
  for (const placeholder of EMPTY_SECTION_PLACEHOLDERS) {
    cleanedBody = cleanedBody.replaceAll(placeholder, "");
  }

  const remaining = cleanedBody
    .replace(/^###\s*(?:会议待办|会议摘要)\s*$/gm, "")
    .trim();
  if (remaining.length === 0) {
    return "";
  }

  if (cleanedBody === body) {
    return markdown;
  }

  cleanedBody = cleanedBody
    .replace(/\n{4,}/g, "\n\n\n")
    .replace(/^### 会议待办\s*(?=### 会议摘要)/m, "")
    .replace(/\s*### 会议摘要\s*$/, "")
    .trim();

  return speakerPrefix + cleanedBody;
}

function formatTodoItem(section: string): string {
  return section.replaceAll("· ", "* ");
}

function formatSummaryBlock(section: string): string {
  const lines = section.split("\n");
  return [`**${lines[0]}**`, ...lines.slice(1)].join("\n\n");
}

function formatDsSummaryBlock(section: string): string {
  if (section.startsWith("• ")) {
    return `**${section.slice(2).trim()}**`;
  }
  if (section.startsWith("- ") || section.startsWith("* ")) {
    return section;
  }
  if (section.includes("\n")) {
    return formatSummaryBlock(section);
  }
  return section;
}
