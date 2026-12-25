import { hasSummary, saveSummaryIfNotExist } from "./saveSummary";

import { procedure, router } from "../trpc";
import { authUser } from "../auth";
import { z } from "zod";
import db from "../database/db";
import {
  getKey2FileAddresses,
  listRecords,
  getSpeakerStats,
  FileAddresses,
  KEY2_FILE_ADDRESSES_KEYS,
  Key2FileAddresses,
  MeetingRecord,
  SpeakerStats,
  getTmUserIds,
} from "../TencentMeeting";
import {
  groupAttributes,
  groupInclude,
  summaryAttributes,
} from "../database/models/attributesAndIncludes";
import {
  computeDeletion,
  DISPLAYED_SUMMARY_KEY,
  DUMMY_SUMMARY_KEY,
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
import formatMeetingMinutes from "./formatMeetingMinutes";
import { Op, Transaction } from "sequelize";
import moment from "moment";
import sequelize from "../database/sequelize";
import User from "shared/User";
import { isPermitted } from "../../shared/Role";
import invariant from "shared/invariant";
import pLimit from "p-limit";

export { DISPLAYED_SUMMARY_KEY };

export interface SummaryDescriptor {
  groupId: string;
  transcriptId: string;
  key: string;
  startedAt: number;
  endedAt: number;
  url: string;
  speakerStats: SpeakerStats;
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

  // If no displayed summary is found, return a dummy summary.
  const dummyMarkdown = "无会议纪要";
  return s
    ? [s]
    : [
        {
          transcriptId,
          key: DUMMY_SUMMARY_KEY,
          markdown: dummyMarkdown,
          initialLength: dummyMarkdown.length,
          deletedLength: 0,
        },
      ];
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

/**
 * Download summaries from Tencent Meeting and save them locally.
 */
// Max concurrent DB/network operations to avoid overwhelming
// the Postgres connection pool.
const DB_CONCURRENCY = 20;

// Look back up to 120 days when backfilling existing transcripts that have a
// real transcript saved but are missing `DISPLAYED_SUMMARY_KEY` (e.g. outside
// the 7-day `listRecords` window).
const BACKFILL_LOOKBACK_DAYS = 120;
const SUBSTANTIAL_TRANSCRIPT_MIN_LENGTH = 100;

export async function downloadSummaries() {
  const descs = await findMissingSummaries();
  await backfillMissingDisplayedSummaries(descs);
  const limit = pLimit(DB_CONCURRENCY);
  await Promise.all(
    descs.map((desc) =>
      limit(async () => {
        // processRecordFile() handles DISPLAYED_SUMMARY_KEY and raw
        // ai_ds_minutes directly.
        invariant(
          desc.key != DISPLAYED_SUMMARY_KEY,
          `Key must not be displayed summary for ${desc.transcriptId}.`,
        );
        console.log(
          `Downloading transcript ${desc.transcriptId}` + ` key ${desc.key}...`,
        );
        await saveSummaryIfNotExist(desc, await downloadUrl(desc.url));
      }),
    ),
  );
}

export async function downloadUrl(url: string) {
  return (await axios.get(url)).data;
}

/**
 * @returns null if the summary is empty.
 */
export function formatAiMinutesSummary(
  summary: string,
  speakerStats: SpeakerStats,
): string | null {
  const minutes = formatMeetingMinutes(summary);
  return minutes.length == 0
    ? null
    : formatSpeakerStats(speakerStats) + minutes;
}

/**
 * Returns summaries that 1) were created in the last 31 days (max query
 * range allowed by Tencent), and 2) don't exist locally.
 *
 * Note: URLs returned from Tencent API are valid only for a short period of time.
 */
export async function findMissingSummaries(): Promise<SummaryDescriptor[]> {
  console.log("findMissingSummaries()...");
  const descs: SummaryDescriptor[] = [];
  for (const tmUserId of await getTmUserIds()) {
    await findMissingSummariesforTmUser(tmUserId, descs);
  }
  return descs;
}

export async function findMissingSummariesforTmUser(
  tmUserId: string,
  descs: SummaryDescriptor[],
) {
  const limit = pLimit(DB_CONCURRENCY);
  await Promise.all(
    (await listRecords(tmUserId))
      // Only interested in meetings that are ready to download.
      .filter((record) => record.state === 3)
      .map((record) => limit(() => processRecord(record, tmUserId, descs))),
  );
}

export async function processRecord(
  record: MeetingRecord,
  tmUserId: string,
  descs: SummaryDescriptor[],
) {
  if (!record.record_files) return;

  // Have start and end times cover all record files.
  let startedAt = Number.MAX_VALUE;
  let endedAt = Number.MIN_VALUE;
  for (const file of record.record_files) {
    startedAt = Math.min(startedAt, file.record_start_time);
    endedAt = Math.max(endedAt, file.record_end_time);
  }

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
     * method doesn't guarantee accuracy. It is better than nothing never
     * the less.
     *
     * Note: We don't look at entries with null endedBefore only for
     * simplicity.
     */
    where: {
      [Op.and]: [
        { meetingId: record.meeting_id },
        { createdAt: { [Op.lte]: new Date(startedAt) } },
        { endedBefore: { [Op.gte]: new Date(endedAt) } },
      ],
    },
    attributes: ["groupId"],
  });

  if (!history) {
    console.log(
      `History not found for meeting_id ${record.meeting_id} ` +
        `record_id ${record.meeting_record_id}`,
    );
    return;
  }

  const fileLimit = pLimit(DB_CONCURRENCY);
  await Promise.all(
    record.record_files.map((file) =>
      fileLimit(async () => {
        const transcriptId = file.record_file_id;
        const speakerStats = await getSpeakerStats(
          file.record_file_id,
          tmUserId,
        );
        const key2addrs = await getKey2FileAddresses(
          file.record_file_id,
          tmUserId,
        );

        await processRecordFile({
          groupId: history.groupId,
          transcriptId,
          startedAt,
          endedAt,
          speakerStats,
          key2addrs,
          descs,
          logPrefix: `record_id ${record.meeting_record_id} `,
        });
      }),
    ),
  );
}

async function processRecordFile({
  groupId,
  transcriptId,
  startedAt,
  endedAt,
  speakerStats,
  key2addrs,
  descs,
  logPrefix,
}: {
  groupId: string;
  transcriptId: string;
  startedAt: number;
  endedAt: number;
  speakerStats: SpeakerStats;
  key2addrs: Key2FileAddresses;
  descs: SummaryDescriptor[];
  logPrefix: string;
}) {
  const logIds = (key: string) =>
    `${logPrefix}transcript/record_file_id ${transcriptId} key ${key}`;

  // @returns null if no valid addresses are found.
  const newDesc = (addrs: FileAddresses, key: string) => {
    if (!addrs) return null;
    const ret: SummaryDescriptor[] = addrs
      .filter((addr) => addr.file_type == "txt")
      .map((addr) => ({
        groupId,
        transcriptId,
        key,
        speakerStats,
        url: addr.download_address,
        startedAt,
        endedAt,
      }));
    if (ret.length == 0) {
      console.log(
        `No valid addresses for ${logIds(key)} (which is unexpected).`,
      );
      return null;
    } else {
      return ret[0];
    }
  };

  // Prefetch raw ai_ds_minutes so we can ignore recordings whose AI minutes
  // are still generating or empty, then store the formatted summary under
  // DISPLAYED_SUMMARY_KEY and the raw original under "ai_ds_minutes".
  const rawDsDesc = newDesc(key2addrs.ai_ds_minutes, "ai_ds_minutes");
  if (!rawDsDesc) return;
  console.log(`Downloading ${logIds(rawDsDesc.key)}`);
  const rawDsMinutes = await downloadUrl(rawDsDesc.url);
  const formatted = formatAiMinutesSummary(rawDsMinutes, speakerStats);
  if (!formatted) {
    console.log(`Empty AI DS minutes summary for ${logIds(rawDsDesc.key)}`);
    return;
  }
  await saveSummaryIfNotExist(
    { ...rawDsDesc, key: DISPLAYED_SUMMARY_KEY },
    formatted,
  );
  await saveSummaryIfNotExist(rawDsDesc, rawDsMinutes);

  // Enqueue remaining raw Tencent exports for archival using their API field
  // names directly as summary keys.
  for (const [key, addrs] of Object.entries(key2addrs)) {
    if (key === "ai_ds_minutes") continue;
    const siblingDesc = newDesc(addrs, key);
    if (siblingDesc && !(await hasSummary(transcriptId, key))) {
      console.log(`Pushing ${logIds(key)}`);
      descs.push(siblingDesc);
    }
  }
}

/**
 * Recovers missing `DISPLAYED_SUMMARY_KEY` summaries (and any missing raw
 * sibling files) for existing transcripts that already have a substantial
 * transcript saved, querying Tencent Meeting directly by `record_file_id` so
 * recordings older than the 7-day `listRecords()` window can also be restored.
 */
export async function backfillMissingDisplayedSummaries(
  descs: SummaryDescriptor[],
  transaction?: Transaction,
) {
  const cutoff = new Date(Date.now() - BACKFILL_LOOKBACK_DAYS * 86400000);
  const transcripts = await db.Transcript.findAll({
    where: {
      startedAt: { [Op.gte]: cutoff },
      [Op.and]: [
        sequelize.literal(
          `NOT EXISTS (` +
            `SELECT 1 FROM "Summaries" s ` +
            `WHERE s."transcriptId" = "Transcript"."id" ` +
            `AND s."key" = ${sequelize.escape(DISPLAYED_SUMMARY_KEY)}` +
            `)`,
        ),
        sequelize.literal(
          `EXISTS (` +
            `SELECT 1 FROM "Summaries" s ` +
            `WHERE s."transcriptId" = "Transcript"."id" ` +
            `AND s."key" IN ('ai_meeting_transcripts', 'meeting_summary') ` +
            `AND length(s."markdown") > ${SUBSTANTIAL_TRANSCRIPT_MIN_LENGTH}` +
            `)`,
        ),
      ],
    },
    attributes: ["id", "groupId", "startedAt", "endedAt"],
    transaction,
  });

  if (transcripts.length === 0) {
    return;
  }

  const tmUserIds = await getTmUserIds();
  if (tmUserIds.length === 0) {
    return;
  }

  console.log(
    `Backfilling ${transcripts.length} transcript(s) missing summaries...`,
  );

  const limit = pLimit(DB_CONCURRENCY);
  await Promise.all(
    transcripts.map((t) =>
      limit(async () => {
        for (const tmUserId of tmUserIds) {
          let key2addrs: Key2FileAddresses;
          try {
            key2addrs = await getKey2FileAddresses(t.id, tmUserId);
          } catch {
            continue;
          }

          const speakerStats = await getSpeakerStats(t.id, tmUserId);
          await processRecordFile({
            groupId: t.groupId,
            transcriptId: t.id,
            startedAt: new Date(t.startedAt).getTime(),
            endedAt: new Date(t.endedAt).getTime(),
            speakerStats,
            key2addrs,
            descs,
            logPrefix: "backfill ",
          });
          return;
        }

        console.log(
          `Backfill: transcript ${t.id} not accessible under any tmUserId.`,
        );
      }),
    ),
  );
}

function formatSpeakerStats(stats: SpeakerStats): string {
  if (stats.length == 0) return "";
  stats.sort((a, b) => b.totalTime - a.totalTime);
  return (
    "发言时长（分钟)：" +
    stats.map((s) => `${s.speakerName}：${s.totalTime}`).join("，") +
    "\n"
  );
}
