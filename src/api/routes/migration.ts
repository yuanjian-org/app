import moment from "moment";
import { Op } from "sequelize";
import { Sequelize } from "sequelize-typescript";
import { isExamAboutToExpire } from "../../shared/exams";
import { AutoTaskId } from "../../shared/Task";
import { UserState } from "../../shared/UserState";
import db from "../database/db";
import sequelize from "../database/sequelize";
import meetingSequelize from "../database/meetingSequelize";
import { procedure, router } from "../trpc";
import { authIntegration } from "../auth";
import { DISPLAYED_SUMMARY_KEY } from "../../shared/Summary";
import sleep from "../../shared/sleep";
import { getKey2FileAddresses, getTmUserIds } from "../TencentMeeting";
import { downloadUrl } from "./summaries";

const LEGACY_DISPLAYED_SUMMARY_KEY = "Displayed Summary";
const AI_MINUTES_KEY = "ai_minutes";
const RAW_MINUTES_HEADER = /^\uFEFF?(?:会议摘要|会议待办)(?:\r?\n|$)/;

// Tencent Meeting OpenAPI defaults to 300 req/min (~5 req/s) per enterprise.
// Pace calls at 4 req/s and back off if Tencent still reports rate limiting.
const DEFAULT_MIN_API_INTERVAL_MS = 250;
const DEFAULT_RETRY_BASE_DELAY_MS = 2_000;
const DEFAULT_MAX_RATE_LIMIT_RETRIES = 5;
const DEFAULT_MAX_DOWNLOAD_RETRIES = 2;
const DEFAULT_BATCH_SIZE = 5;
// Stop after ~1 month of consecutive unavailable recordings (newest first).
const DEFAULT_MAX_CONSECUTIVE_UNAVAILABLE = 50;
const PROGRESS_LOG_INTERVAL = 50;

const DAILY_QUOTA_ERROR_PATTERN = /\b(?:190311|190312)\b|每天.*超过限制/;
const RATE_LIMIT_ERROR_PATTERN = new RegExp(
  [
    "\\b(?:9061|190310|429)\\b",
    "限频",
    "过于频繁",
    "每分钟.*超过限制",
    "请求重放错误",
    "ETIMEDOUT",
    "ECONNRESET",
    "EAI_AGAIN",
  ].join("|"),
);
const RECORDING_DELETED_ERROR_PATTERN =
  /\b4051\b|录制文件.*(?:已被删除|已删除|不存在)/;

export interface MigrateDatabaseOptions {
  runRestoreInBackground?: boolean;
}

export interface RestoreAiMinutesOptions {
  minApiIntervalMs?: number;
  retryBaseDelayMs?: number;
  maxRateLimitRetries?: number;
  maxDownloadRetries?: number;
  batchSize?: number;
  maxConsecutiveUnavailable?: number;
}

export interface RestoreAiMinutesResult {
  totalCandidates: number;
  restored: number;
  unavailable: number;
  transientErrors: number;
  stoppedReason: "completed" | "consecutive_unavailable" | "quota_exhausted";
}

type SingleRestoreOutcome =
  | "restored"
  | "unavailable"
  | "transient_error"
  | "quota_exhausted";

let activeAiMinutesRestore: Promise<RestoreAiMinutesResult | null> | null =
  null;

type ExamAutoTaskStateKey = keyof Pick<
  UserState,
  "commsExam" | "handbookExam" | "menteeInterviewerExam"
>;

const AUTO_TASK_EXAM_FIELD: Record<AutoTaskId, ExamAutoTaskStateKey> = {
  "study-comms": "commsExam",
  "study-handbook": "handbookExam",
  "study-interview": "menteeInterviewerExam",
};

export default router({
  // TODO: Should we require an Admin auth token separate from integration
  // token?
  migrateDatabase: procedure
    .use(authIntegration())
    .mutation(
      async () => await migrateDatabase({ runRestoreInBackground: true }),
    ),
});

export async function migrateDatabase(options: MigrateDatabaseOptions = {}) {
  await migrateSchema();
  await sequelize.sync({ alter: { drop: false } });
  await meetingSequelize.sync({ alter: { drop: false } });
  await migrateData(options);
}

async function migrateSchema() {
  console.log("Migrating DB schema...");

  await Promise.resolve();
}

async function migrateData(options: MigrateDatabaseOptions) {
  console.log("Migrating DB data...");

  await renameDisplayedSummaryKey();
  await completePassedExamAutoTasks();
  if (options.runRestoreInBackground) {
    void triggerRestoreOriginalAiMinutesInBackground();
  } else {
    await restoreOriginalAiMinutes();
  }
}

async function hasTables(
  names: string[],
  dbInstance: Sequelize = sequelize,
): Promise<boolean> {
  const [rows] = await dbInstance.query(`
    SELECT table_name
    FROM information_schema.tables
    WHERE table_schema = 'public';
  `);
  const tables = (rows as Array<{ table_name: string }>).map(
    (r) => r.table_name,
  );
  return names.every((name) => tables.includes(name));
}

export function isRawMeetingMinutes(text: string): boolean {
  return RAW_MINUTES_HEADER.test(text.trimStart());
}

/**
 * Starts `restoreOriginalAiMinutes` in the background (deduplicated per
 * process) so HTTP deploy migrations stay well under nginx's 60s timeout while
 * the container finishes restoring all supported past meetings.
 */
export function triggerRestoreOriginalAiMinutesInBackground(
  options?: RestoreAiMinutesOptions,
): Promise<RestoreAiMinutesResult | null> {
  if (activeAiMinutesRestore) {
    console.log(
      "Raw ai_minutes restore is already running in background; skipping.",
    );
    return activeAiMinutesRestore;
  }

  activeAiMinutesRestore = restoreOriginalAiMinutes(options)
    .catch((err) => {
      console.error("Failed to restore raw ai_minutes in background:", err);
      return null;
    })
    .finally(() => {
      activeAiMinutesRestore = null;
    });
  return activeAiMinutesRestore;
}

function createApiPacer(minIntervalMs: number) {
  let nextAllowedAt = 0;
  let chain: Promise<void> = Promise.resolve();

  const waitTurn = async () => {
    if (minIntervalMs <= 0) {
      return;
    }
    const ticket = chain.then(async () => {
      const waitMs = Math.max(0, nextAllowedAt - Date.now());
      if (waitMs > 0) {
        await sleep(waitMs);
      }
      nextAllowedAt = Math.max(nextAllowedAt, Date.now()) + minIntervalMs;
    });
    chain = ticket.catch(() => undefined);
    await ticket;
  };

  const backoff = (delayMs: number) => {
    if (delayMs > 0) {
      nextAllowedAt = Math.max(nextAllowedAt, Date.now() + delayMs);
    }
  };

  return { waitTurn, backoff };
}

function getErrorMessage(err: unknown): string {
  if (err instanceof Error) {
    return err.message;
  }
  return String(err);
}

/**
 * Re-downloads original raw `ai_minutes` content from Tencent Meeting API for
 * `"ai_minutes"` rows that currently store formatted content, processing
 * newest meetings first across as many past meetings as Tencent API supports.
 */
export async function restoreOriginalAiMinutes(
  options: RestoreAiMinutesOptions = {},
): Promise<RestoreAiMinutesResult> {
  const emptyResult: RestoreAiMinutesResult = {
    totalCandidates: 0,
    restored: 0,
    unavailable: 0,
    transientErrors: 0,
    stoppedReason: "completed",
  };

  if (!process.env.TM_SECRET_ID || !process.env.TM_SECRET_KEY) {
    return emptyResult;
  }
  if (
    !(await hasTables(["Summaries", "Transcripts"], sequelize)) ||
    !(await hasTables(["MeetingSlots"], meetingSequelize))
  ) {
    return emptyResult;
  }

  const tmUserIds = [...(await getTmUserIds())].sort();
  if (tmUserIds.length === 0) {
    return emptyResult;
  }

  const rows = await db.Summary.findAll({
    where: {
      key: AI_MINUTES_KEY,
      [Op.not]: {
        [Op.or]: [
          { markdown: { [Op.like]: "会议摘要%" } },
          { markdown: { [Op.like]: "会议待办%" } },
        ],
      },
    },
    include: [
      {
        model: db.Transcript,
        attributes: ["startedAt"],
        required: true,
      },
    ],
    attributes: ["transcriptId", "markdown"],
    order: [[{ model: db.Transcript, as: "transcript" }, "startedAt", "DESC"]],
  });

  const formattedRows = rows.filter((r) => !isRawMeetingMinutes(r.markdown));
  if (formattedRows.length === 0) {
    return emptyResult;
  }

  const minApiIntervalMs =
    options.minApiIntervalMs ?? DEFAULT_MIN_API_INTERVAL_MS;
  const retryBaseDelayMs =
    options.retryBaseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS;
  const maxRateLimitRetries =
    options.maxRateLimitRetries ?? DEFAULT_MAX_RATE_LIMIT_RETRIES;
  const maxDownloadRetries =
    options.maxDownloadRetries ?? DEFAULT_MAX_DOWNLOAD_RETRIES;
  const batchSize = Math.max(1, options.batchSize ?? DEFAULT_BATCH_SIZE);
  const maxConsecutiveUnavailable =
    options.maxConsecutiveUnavailable ?? DEFAULT_MAX_CONSECUTIVE_UNAVAILABLE;

  console.log(
    `Restoring raw ${AI_MINUTES_KEY} for up to ${formattedRows.length} ` +
      "transcript(s)...",
  );

  const pacer = createApiPacer(minApiIntervalMs);
  const tmUserHits = new Map<string, number>(tmUserIds.map((id) => [id, 0]));
  const getOrderedTmUserIds = () =>
    [...tmUserIds].sort(
      (a, b) => (tmUserHits.get(b) ?? 0) - (tmUserHits.get(a) ?? 0),
    );

  let restored = 0;
  let unavailable = 0;
  let transientErrors = 0;
  let consecutiveUnavailable = 0;
  let processed = 0;
  let stoppedReason: RestoreAiMinutesResult["stoppedReason"] = "completed";

  for (let i = 0; i < formattedRows.length; i += batchSize) {
    if (consecutiveUnavailable >= maxConsecutiveUnavailable) {
      stoppedReason = "consecutive_unavailable";
      break;
    }

    const batch = formattedRows.slice(i, i + batchSize);
    const orderedUsers = getOrderedTmUserIds();
    const outcomes = await Promise.all(
      batch.map((row) =>
        restoreSingleAiMinutes({
          transcriptId: row.transcriptId,
          tmUserIds: orderedUsers,
          tmUserHits,
          pacer,
          retryBaseDelayMs,
          maxRateLimitRetries,
          maxDownloadRetries,
        }),
      ),
    );

    let quotaExhausted = false;
    for (const outcome of outcomes) {
      processed += 1;
      if (outcome === "restored") {
        restored += 1;
        consecutiveUnavailable = 0;
      } else if (outcome === "unavailable") {
        unavailable += 1;
        consecutiveUnavailable += 1;
      } else if (outcome === "transient_error") {
        transientErrors += 1;
      } else if (outcome === "quota_exhausted") {
        quotaExhausted = true;
      }
    }

    if (
      processed % PROGRESS_LOG_INTERVAL < batch.length &&
      processed < formattedRows.length
    ) {
      console.log(
        `Raw ${AI_MINUTES_KEY} restore progress: ` +
          `${processed}/${formattedRows.length} ` +
          `(restored=${restored}, unavailable=${unavailable}, ` +
          `transientErrors=${transientErrors})`,
      );
    }

    if (quotaExhausted) {
      stoppedReason = "quota_exhausted";
      console.warn(
        `Stopping raw ${AI_MINUTES_KEY} restore: Tencent daily API quota ` +
          "exhausted.",
      );
      break;
    }
  }

  console.log(
    `Finished restoring raw ${AI_MINUTES_KEY}: ` +
      `restored=${restored}, unavailable=${unavailable}, ` +
      `transientErrors=${transientErrors}, ` +
      `remaining=${formattedRows.length - processed}, ` +
      `stoppedReason=${stoppedReason}.`,
  );

  return {
    totalCandidates: formattedRows.length,
    restored,
    unavailable,
    transientErrors,
    stoppedReason,
  };
}

async function downloadWithRetry(
  url: string,
  retryBaseDelayMs: number,
  maxRetries: number,
): Promise<unknown> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await downloadUrl(url);
    } catch (err) {
      if (attempt >= maxRetries) {
        throw err;
      }
      if (retryBaseDelayMs > 0) {
        await sleep(retryBaseDelayMs * 2 ** attempt);
      }
    }
  }
}

async function restoreSingleAiMinutes({
  transcriptId,
  tmUserIds,
  tmUserHits,
  pacer,
  retryBaseDelayMs,
  maxRateLimitRetries,
  maxDownloadRetries,
}: {
  transcriptId: string;
  tmUserIds: string[];
  tmUserHits: Map<string, number>;
  pacer: ReturnType<typeof createApiPacer>;
  retryBaseDelayMs: number;
  maxRateLimitRetries: number;
  maxDownloadRetries: number;
}): Promise<SingleRestoreOutcome> {
  for (const tmUserId of tmUserIds) {
    let addrs: Awaited<ReturnType<typeof getKey2FileAddresses>> | null = null;

    for (let attempt = 0; ; attempt++) {
      await pacer.waitTurn();
      try {
        addrs = await getKey2FileAddresses(transcriptId, tmUserId);
        break;
      } catch (err) {
        const msg = getErrorMessage(err);
        if (DAILY_QUOTA_ERROR_PATTERN.test(msg)) {
          return "quota_exhausted";
        }
        if (RATE_LIMIT_ERROR_PATTERN.test(msg)) {
          if (attempt < maxRateLimitRetries) {
            const delayMs = retryBaseDelayMs * 2 ** attempt;
            pacer.backoff(delayMs);
            if (delayMs > 0) {
              await sleep(delayMs);
            }
            continue;
          }
          return "transient_error";
        }
        if (RECORDING_DELETED_ERROR_PATTERN.test(msg)) {
          return "unavailable";
        }
        break;
      }
    }

    if (!addrs) {
      continue;
    }

    tmUserHits.set(tmUserId, (tmUserHits.get(tmUserId) ?? 0) + 1);
    const txt = addrs.ai_minutes?.find((a) => a.file_type === "txt");
    if (!txt) {
      return "unavailable";
    }

    let raw: unknown;
    try {
      raw = await downloadWithRetry(
        txt.download_address,
        retryBaseDelayMs,
        maxDownloadRetries,
      );
    } catch (err) {
      console.warn(
        `Failed to download raw ${AI_MINUTES_KEY} for ` +
          `${transcriptId}: ${getErrorMessage(err)}`,
      );
      return "transient_error";
    }

    if (typeof raw !== "string" || !isRawMeetingMinutes(raw)) {
      console.warn(
        `Unexpected raw ${AI_MINUTES_KEY} payload for ${transcriptId}: ` +
          `${typeof raw === "string" ? raw.slice(0, 60) : typeof raw}`,
      );
      return "unavailable";
    }

    await db.Summary.update(
      { markdown: raw, initialLength: raw.length, deletedLength: 0 },
      { where: { transcriptId, key: AI_MINUTES_KEY } },
    );
    return "restored";
  }

  return "unavailable";
}

/**
 * Renames legacy `"Displayed Summary"` rows in `"Summaries"` to
 * `DISPLAYED_SUMMARY_KEY` (`"displayed"`).
 */
async function renameDisplayedSummaryKey() {
  if (!(await hasTables(["Summaries"]))) {
    return;
  }

  const replacements = {
    oldKey: LEGACY_DISPLAYED_SUMMARY_KEY,
    newKey: DISPLAYED_SUMMARY_KEY,
  };

  await sequelize.transaction(async (transaction) => {
    // If an unedited new row was created before migration ran, prefer an
    // edited legacy row so user redactions are not lost.
    await sequelize.query(
      `
        DELETE FROM "Summaries" existing
        WHERE existing."key" = :newKey
          AND existing."deletedLength" = 0
          AND EXISTS (
            SELECT 1 FROM "Summaries" legacy
            WHERE legacy."transcriptId" = existing."transcriptId"
              AND legacy."key" = :oldKey
              AND legacy."deletedLength" > 0
          );
      `,
      { replacements, transaction },
    );

    await sequelize.query(
      `
        UPDATE "Summaries" s
        SET "key" = :newKey
        WHERE s."key" = :oldKey
          AND NOT EXISTS (
            SELECT 1 FROM "Summaries" existing
            WHERE existing."transcriptId" = s."transcriptId"
              AND existing."key" = :newKey
          );
      `,
      { replacements, transaction },
    );

    await sequelize.query(
      `
        DELETE FROM "Summaries" s
        WHERE s."key" = :oldKey
          AND EXISTS (
            SELECT 1 FROM "Summaries" existing
            WHERE existing."transcriptId" = s."transcriptId"
              AND existing."key" = :newKey
          );
      `,
      { replacements, transaction },
    );
  });
}

/**
 * Marks pending exam deadline auto tasks (`study-comms`, `study-handbook`,
 * `study-interview`) as complete when the assignee's `user.state` shows the
 * corresponding exam was passed recently (neither expired nor about to expire).
 */
export async function completePassedExamAutoTasks() {
  if (!(await hasTables(["Tasks", "users"]))) {
    return;
  }

  const autoTaskIds = Object.keys(AUTO_TASK_EXAM_FIELD) as AutoTaskId[];

  await sequelize.transaction(async (transaction) => {
    const pendingTasks = await db.Task.findAll({
      where: {
        done: false,
        creatorId: null,
        autoTaskId: { [Op.in]: autoTaskIds },
      },
      attributes: ["id", "autoTaskId"],
      include: [
        {
          association: "assignee",
          attributes: ["id", "state"],
          required: true,
        },
      ],
      transaction,
    });

    const taskIdsToComplete: number[] = [];
    for (const task of pendingTasks) {
      if (!task.autoTaskId || !(task.autoTaskId in AUTO_TASK_EXAM_FIELD)) {
        continue;
      }
      const examField = AUTO_TASK_EXAM_FIELD[task.autoTaskId as AutoTaskId];
      const examPassedAt = task.assignee.state?.[examField];
      if (
        examPassedAt &&
        moment(examPassedAt).isValid() &&
        !isExamAboutToExpire(examPassedAt)
      ) {
        taskIdsToComplete.push(task.id);
      }
    }

    if (taskIdsToComplete.length > 0) {
      console.log(
        `Marking ${taskIdsToComplete.length} passed exam auto task(s) ` +
          "as complete...",
      );
      await db.Task.update(
        { done: true },
        { where: { id: { [Op.in]: taskIdsToComplete } }, transaction },
      );
    }
  });
}
