import { procedure, router } from "../trpc";
import { authUser } from "../auth";
import { z } from "zod";
import db from "../database/db";
import {
  getKey2FileAddresses,
  getSpeakerStats,
  getTmUserIds,
  getTxtDownloadUrl,
  KEY2_FILE_ADDRESSES_KEYS,
  Key2FileAddresses,
  listRecords,
  MeetingRecord,
} from "../TencentMeeting";
import {
  groupAttributes,
  groupInclude,
  summaryAttributes,
} from "../database/models/attributesAndIncludes";
import {
  computeDeletion,
  DISPLAYED_SUMMARY_KEY,
  Summary,
  zSummary,
} from "../../shared/Summary";
import {
  generalBadRequestError,
  noPermissionError,
  notFoundError,
} from "../errors";
import { checkPermissionForGroupHistory } from "./groups";
import axios from "axios";
import formatMeetingMinutes, {
  formatSpeakerStats,
} from "./formatMeetingMinutes";
import { Op, Transaction } from "sequelize";
import moment from "moment";
import sequelize from "../database/sequelize";
import User from "shared/User";
import { isPermitted } from "../../shared/Role";
import invariant from "../../shared/invariant";
import { isProd } from "../../shared/isProd";
import pLimit from "p-limit";

export { DISPLAYED_SUMMARY_KEY };

export interface TranscriptMetadata {
  transcriptId: string;
  groupId: string;
  startedAt: number;
  endedAt: number;
}

export interface SummaryDraft {
  key: string;
  markdown: string;
}

/**
 * Verifies that the transcript exists and the user is permitted to access its
 * group's history.
 */
async function checkTranscriptPermission(
  me: User,
  transcriptId: string,
  transaction?: Transaction,
) {
  const t = await db.Transcript.findByPk(transcriptId, {
    attributes: ["id"],
    include: [
      {
        model: db.Group,
        attributes: groupAttributes,
        include: groupInclude,
      },
    ],
    transaction,
  });

  if (!t) throw notFoundError("会议纪要", transcriptId);

  // Users must be permitted to access the group's history to view or update
  // its summaries.
  checkPermissionForGroupHistory(me, t.group);
}

const list = procedure
  .use(authUser())
  .input(z.string())
  .output(z.array(zSummary))
  .query(async ({ ctx: { me }, input: transcriptId }) => {
    return await listImpl(me, transcriptId);
  });

export async function listImpl(
  me: User,
  transcriptId: string,
  transaction?: Transaction,
): Promise<Summary[]> {
  await checkTranscriptPermission(me, transcriptId, transaction);

  const s = await db.Summary.findOne({
    where: { transcriptId, key: DISPLAYED_SUMMARY_KEY },
    attributes: summaryAttributes,
    transaction,
  });

  return s ? [s] : [];
}

const listArchived = procedure
  .use(authUser("UserAdmin"))
  .input(z.string())
  .output(z.array(zSummary))
  .query(async ({ ctx: { me }, input: transcriptId }) => {
    return await listArchivedImpl(me, transcriptId);
  });

export async function listArchivedImpl(
  me: User,
  transcriptId: string,
  transaction?: Transaction,
): Promise<Summary[]> {
  if (!isPermitted(me.roles, "UserAdmin")) {
    throw noPermissionError("会议纪要", transcriptId);
  }
  await checkTranscriptPermission(me, transcriptId, transaction);

  const rows = await db.Summary.findAll({
    where: {
      transcriptId,
      key: { [Op.in]: [...KEY2_FILE_ADDRESSES_KEYS] },
    },
    attributes: summaryAttributes,
    transaction,
  });

  const order = new Map<string, number>(
    KEY2_FILE_ADDRESSES_KEYS.map((key, idx) => [key, idx]),
  );
  rows.sort(
    (a, b) => (order.get(a.key) ?? Infinity) - (order.get(b.key) ?? Infinity),
  );
  return rows;
}

const update = procedure
  .use(authUser())
  .input(
    z.object({
      transcriptId: z.string(),
      key: z.string(),
      markdown: z.string(),
    }),
  )
  .mutation(async ({ ctx: { me }, input: { transcriptId, key, markdown } }) => {
    return await sequelize.transaction(async (transaction) => {
      await updateImpl(me, transcriptId, key, markdown, transaction);
    });
  });

export async function updateImpl(
  me: User,
  transcriptId: string,
  key: string,
  markdown: string,
  transaction: Transaction,
) {
  await checkTranscriptPermission(me, transcriptId, transaction);

  const s = await db.Summary.findOne({
    where: { transcriptId, key },
    attributes: summaryAttributes,
    transaction,
  });
  if (!s) throw notFoundError("会议纪要", `${transcriptId}, ${key}`);

  const { deleted, totalDeletedLength, allowed } = computeDeletion(s, markdown);
  if (!allowed) throw generalBadRequestError(`累计删除字数过多。`);

  s.markdown = markdown;
  s.deletedLength = totalDeletedLength;
  await s.save({ transaction });

  // Use a fixed date to avoid deanonymization.
  const fixed = new Date("2000-01-01");
  await db.DeletedSummary.bulkCreate(
    deleted.map((d) => ({
      text: d,
      createdAt: fixed,
      updatedAt: fixed,
    })),
    { transaction },
  );
}

const listDeleted = procedure
  .use(authUser("MentorshipAdmin"))
  .output(
    z.array(
      z.object({
        id: z.number(),
        text: z.string(),
      }),
    ),
  )
  .query(async () => {
    return (
      await db.DeletedSummary.findAll({
        attributes: ["id", "text"],
      })
    ).map((d) => ({
      id: d.id,
      text: d.text,
    }));
  });

export default router({
  list,
  listArchived,
  update,
  listDeleted,
});

// Max concurrent DB/network operations to avoid overwhelming
// the Postgres connection pool.
const DB_CONCURRENCY = 20;

const ALL_SUMMARY_KEYS: ReadonlyArray<string> = [
  DISPLAYED_SUMMARY_KEY,
  ...KEY2_FILE_ADDRESSES_KEYS,
];

export async function saveSummariesIfNotExist(
  { transcriptId, groupId, startedAt, endedAt }: TranscriptMetadata,
  summaries: ReadonlyArray<SummaryDraft>,
  transaction?: Transaction,
) {
  if (summaries.length === 0) return;

  const run = async (t: Transaction) => {
    await db.Transcript.upsert(
      {
        id: transcriptId,
        groupId,
        startedAt,
        endedAt,
      },
      { transaction: t },
    );

    for (const { key, markdown } of summaries) {
      console.log(`Save transcript ${transcriptId} key ${key}`);
      // Do NOT use `upsert` because user may have edited the summary after it
      // is first created. Use `findOrCreate` to avoid races when the summary
      // is already created.
      const [, created] = await db.Summary.findOrCreate({
        where: { transcriptId, key },
        defaults: {
          markdown,
          initialLength: markdown.length,
          deletedLength: 0,
        },
        transaction: t,
      });

      if (!created) {
        console.log(
          `Summary ${transcriptId} key ${key} already exists and will be ` +
            "ignored.",
        );
      }
    }
  };

  if (transaction) {
    await run(transaction);
  } else {
    await sequelize.transaction(run);
  }
}

function redactUrl(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return url.split(/[?#]/)[0];
  }
}

export async function downloadUrl(url: string): Promise<string> {
  // Rely on Axios's default JSON parsing so unexpected HTTP 200 JSON error
  // payloads fail the string check instead of being stored as markdown.
  const { data } = await axios.get<unknown>(url);
  if (typeof data !== "string") {
    throw new Error(
      `Expected string response from ${redactUrl(url)}, got ${typeof data}`,
    );
  }
  return data;
}

function assertNoTransactionInProd(transaction?: Transaction) {
  invariant(
    !isProd() || !transaction,
    "transaction must not be provided in production during summary downloads.",
  );
}

/**
 * Download missing summaries from Tencent Meeting and save them locally.
 */
export async function downloadSummaries(transaction?: Transaction) {
  assertNoTransactionInProd(transaction);
  console.log("downloadSummaries()...");
  // Sequelize transactions share a single DB connection; avoid concurrent
  // queries/savepoints when a caller supplies a shared transaction.
  const limit = pLimit(transaction ? 1 : DB_CONCURRENCY);
  const errors: unknown[] = [];

  for (const tmUserId of await getTmUserIds()) {
    let records: MeetingRecord[];
    try {
      records = await listRecords(tmUserId);
    } catch (err) {
      console.error(`Failed to list records for tmUserId ${tmUserId}:`, err);
      errors.push(err);
      continue;
    }

    const readyRecords = records.filter(
      // Only interested in meetings that are ready to download.
      (record) => record.state === 3 && Boolean(record.record_files?.length),
    );
    const results = await Promise.allSettled(
      readyRecords.map((record) =>
        limit(() => processRecord(record, tmUserId, transaction)),
      ),
    );
    for (const [idx, result] of results.entries()) {
      if (result.status === "rejected") {
        const record = readyRecords[idx];
        console.error(
          `Failed to process meeting_id ${record.meeting_id} ` +
            `record_id ${record.meeting_record_id} for tmUserId ${tmUserId}:`,
          result.reason,
        );
        errors.push(result.reason);
      }
    }
  }

  if (errors.length > 0) {
    throw new Error(
      `Failed to download summaries (${errors.length} error(s)): ${errors[0]}`,
      { cause: errors[0] },
    );
  }
}

export async function processRecord(
  record: MeetingRecord,
  tmUserId: string,
  transaction?: Transaction,
) {
  assertNoTransactionInProd(transaction);
  if (!record.record_files?.length) return;

  // Have start and end times cover all record files.
  const startedAt = Math.min(
    ...record.record_files.map((file) => file.record_start_time),
  );
  const endedAt = Math.max(
    ...record.record_files.map((file) => file.record_end_time),
  );

  console.log(
    "Processing meeting_id",
    record.meeting_id,
    "record_id",
    record.meeting_record_id,
    "mins",
    moment(endedAt).diff(moment(startedAt), "minutes"),
    "start",
    moment(startedAt).utcOffset(8).format(),
    "end",
    moment(endedAt).utcOffset(8).format(),
  );

  const history = await db.MeetingHistory.findOne({
    /**
     * We are only interested in records that fall into the time range
     * [meeting start time, meeting end time upper bound]. `createdAt`
     * indicates meeting start time.
     *
     * This is needed to exclude records that are accidentally created
     * outside of the platform. For example, one may copy the Tencent
     * meeting URL and reuse it later, bypassing the platform.
     *
     * Since we don't know the exact end time of meetings, this filtering
     * method doesn't guarantee accuracy. It is better than nothing
     * nevertheless.
     *
     * Note: We don't look at entries with null endedBefore only for
     * simplicity.
     */
    where: {
      meetingId: record.meeting_id,
      createdAt: { [Op.lte]: new Date(startedAt) },
      endedBefore: { [Op.gte]: new Date(endedAt) },
    },
    attributes: ["groupId"],
    transaction,
  });

  if (!history) {
    console.log(
      `History not found for meeting_id ${record.meeting_id} ` +
        `record_id ${record.meeting_record_id}`,
    );
    return;
  }

  const fileErrors: unknown[] = [];
  for (const file of record.record_files) {
    try {
      await processRecordFile({
        groupId: history.groupId,
        meetingRecordId: record.meeting_record_id,
        transcriptId: file.record_file_id,
        startedAt,
        endedAt,
        tmUserId,
        transaction,
      });
    } catch (err) {
      console.error(
        `Failed to process record_id ${record.meeting_record_id} ` +
          `record_file_id ${file.record_file_id}:`,
        err,
      );
      fileErrors.push(err);
    }
  }

  if (fileErrors.length > 0) {
    throw new Error(
      `Failed to process ${fileErrors.length} file(s) for ` +
        `record_id ${record.meeting_record_id}: ${fileErrors[0]}`,
      { cause: fileErrors[0] },
    );
  }
}

async function processRecordFile({
  groupId,
  meetingRecordId,
  transcriptId,
  startedAt,
  endedAt,
  tmUserId,
  transaction,
}: TranscriptMetadata & {
  meetingRecordId: string;
  tmUserId: string;
  transaction?: Transaction;
}) {
  assertNoTransactionInProd(transaction);
  const existingKeys = new Set(
    (
      await db.Summary.findAll({
        where: { transcriptId },
        attributes: ["key"],
        transaction,
      })
    ).map((s) => s.key),
  );
  if (ALL_SUMMARY_KEYS.every((key) => existingKeys.has(key))) {
    return;
  }

  const logIds = (key: string) =>
    `record_id ${meetingRecordId} transcript/record_file_id ` +
    `${transcriptId} key ${key}`;

  const key2addrs = await getKey2FileAddresses(transcriptId, tmUserId);
  const resolveTxtUrl = (key: keyof Key2FileAddresses): string | null => {
    const addrs = key2addrs[key];
    const url = getTxtDownloadUrl(addrs);
    if (!url && addrs) {
      console.log(
        `No valid addresses for ${logIds(key)} (which is unexpected).`,
      );
    }
    return url;
  };

  const summariesToSave: SummaryDraft[] = [];

  // When the displayed summary is missing, prefetch raw ai_ds_minutes first
  // so we ignore recordings whose AI minutes are still generating or empty,
  // then store the formatted summary under DISPLAYED_SUMMARY_KEY and archive
  // the raw export under "ai_ds_minutes".
  if (!existingKeys.has(DISPLAYED_SUMMARY_KEY)) {
    const rawDsUrl = resolveTxtUrl("ai_ds_minutes");
    if (!rawDsUrl) return;

    console.log(`Downloading ${logIds("ai_ds_minutes")}`);
    const rawDsMinutes = await downloadUrl(rawDsUrl);
    const minutes = formatMeetingMinutes(rawDsMinutes);
    if (minutes.length === 0) {
      console.log(`Empty AI DS minutes summary for ${logIds("ai_ds_minutes")}`);
      return;
    }

    const speakerStats = await getSpeakerStats(transcriptId, tmUserId);
    summariesToSave.push({
      key: DISPLAYED_SUMMARY_KEY,
      markdown: formatSpeakerStats(speakerStats) + minutes,
    });
    if (!existingKeys.has("ai_ds_minutes")) {
      summariesToSave.push({ key: "ai_ds_minutes", markdown: rawDsMinutes });
    }
    existingKeys.add("ai_ds_minutes");
  }

  // Download remaining missing raw Tencent exports using their API field names
  // directly as summary keys. Catch per-export failures so the displayed
  // summary and all succeeding exports are still persisted before rethrowing.
  const downloadErrors: unknown[] = [];
  for (const key of KEY2_FILE_ADDRESSES_KEYS) {
    if (existingKeys.has(key)) continue;
    const url = resolveTxtUrl(key);
    if (!url) continue;
    console.log(`Downloading ${logIds(key)}`);
    try {
      const markdown = await downloadUrl(url);
      if (
        key === "ai_ds_minutes" &&
        formatMeetingMinutes(markdown).length === 0
      ) {
        console.log(`Empty AI DS minutes summary for ${logIds(key)}`);
        continue;
      }
      summariesToSave.push({ key, markdown });
    } catch (err) {
      console.warn(`Failed to download ${logIds(key)}:`, err);
      downloadErrors.push(err);
    }
  }

  await saveSummariesIfNotExist(
    { transcriptId, groupId, startedAt, endedAt },
    summariesToSave,
    transaction,
  );

  if (downloadErrors.length > 0) {
    throw new Error(
      `Failed to download ${downloadErrors.length} export(s) for ` +
        `transcript ${transcriptId}: ${downloadErrors[0]}`,
      { cause: downloadErrors[0] },
    );
  }
}
