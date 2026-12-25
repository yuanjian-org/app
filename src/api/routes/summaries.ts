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
  MeetingRecord,
  getTmUserIds,
} from "../TencentMeeting";
import {
  groupAttributes,
  groupInclude,
  summaryAttributes,
} from "../database/models/attributesAndIncludes";
import { computeDeletion, Summary, zSummary } from "../../shared/Summary";
import { SpeakerStats } from "../TencentMeeting";
import { generalBadRequestError, notFoundError } from "../errors";
import { checkPermissionForGroupHistory } from "./groups";
import axios from "axios";
import formatMeetingMinutes, {
  formatDsMeetingMinutes,
} from "./formatMeetingMinutes";
import { Op, Transaction } from "sequelize";
import moment from "moment";
import sequelize from "../database/sequelize";
import User from "shared/User";
import invariant from "shared/invariant";
import pLimit from "p-limit";

export const AI_MINUTES_SUMMARY_KEY = "智能纪要";
export const AI_MEETING_TRANSCRIPT_KEY = "AI Transcript";
export const MEETING_SUMMARY_KEY = "Meeting Summary";
export const AI_TOPIC_MINUTES_KEY = "AI Topic Minutes";
export const AI_SPEAKER_MINUTES_KEY = "AI Speaker Minutes";
export const AI_DS_MINUTES_KEY = "AI DS Minutes";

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
    where: { transcriptId, key: AI_MINUTES_SUMMARY_KEY },
    attributes: summaryAttributes,
    transaction,
  });

  // If no AI minutes summary is found, return a dummy summary.
  const dummyMarkdown = "无会议纪要";
  return s
    ? [s]
    : [
        {
          transcriptId,
          key: "dummySummaryKey",
          markdown: dummyMarkdown,
          initialLength: dummyMarkdown.length,
          deletedLength: 0,
        },
      ];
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
  update,
  listDeleted,
});

/**
 * Download summaries from Tencent Meeting and save them locally.
 */
// Max concurrent DB/network operations to avoid overwhelming
// the Postgres connection pool.
const DB_CONCURRENCY = 20;

// Wait at least 2 hours after a meeting ends before falling back to
// `ai_ds_minutes` when `ai_minutes` is still empty, so we don't lock in
// `ai_ds_minutes` while `ai_minutes` is merely still generating.
const AI_DS_FALLBACK_DELAY_MS = 2 * 60 * 60 * 1000;

// Look back up to 120 days when backfilling existing transcripts that have a
// real transcript saved but are missing `智能纪要` (e.g. after cleaning up
// premature empty placeholders outside the 7-day `listRecords` window).
const BACKFILL_LOOKBACK_DAYS = 120;
const SUBSTANTIAL_TRANSCRIPT_MIN_LENGTH = 100;

export async function downloadSummaries() {
  const descs = await findMissingSummaries();
  await backfillMissingAiMinutesSummaries(descs);
  const limit = pLimit(DB_CONCURRENCY);
  await Promise.all(
    descs.map((desc) =>
      limit(async () => {
        // processRecord() / backfill should have already handled AI minutes
        // summary.
        invariant(
          desc.key != AI_MINUTES_SUMMARY_KEY,
          `Key must not be AI minutes summary for` + ` ${desc.transcriptId}.`,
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
 * Formats `ai_ds_minutes` with speaker stats as a fallback when `ai_minutes`
 * is permanently empty.
 *
 * @returns null if the summary is empty.
 */
export function formatAiDsMinutesSummary(
  summary: string,
  speakerStats: SpeakerStats,
): string | null {
  const minutes = formatDsMeetingMinutes(summary);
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
  key2addrs: Awaited<ReturnType<typeof getKey2FileAddresses>>;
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

  // Prefetch AI minutes summary so that we can test and ignore transcripts
  // that have empty AI minutes (either still generating or no meaningful
  // content was recorded).
  let desc = newDesc(key2addrs.ai_minutes, AI_MINUTES_SUMMARY_KEY);
  let formatted: string | null = null;
  if (desc) {
    console.log(`Downloading ${logIds(desc.key)}`);
    const summary = await downloadUrl(desc.url);
    formatted = formatAiMinutesSummary(summary, desc.speakerStats);
  }

  // If `ai_minutes` is still empty long after the meeting ended, fall back to
  // `ai_ds_minutes` when Tencent generated one (e.g. when `ai_minutes` was
  // permanently empty for a real call).
  if (!formatted && Date.now() - endedAt >= AI_DS_FALLBACK_DELAY_MS) {
    const dsDesc = newDesc(key2addrs.ai_ds_minutes, AI_MINUTES_SUMMARY_KEY);
    if (dsDesc) {
      console.log(`Falling back to ai_ds_minutes for ${logIds(dsDesc.key)}`);
      const dsSummary = await downloadUrl(dsDesc.url);
      formatted = formatAiDsMinutesSummary(dsSummary, dsDesc.speakerStats);
      if (formatted) {
        desc = dsDesc;
      }
    }
  }

  if (!desc || !formatted) {
    console.log(
      `Empty AI minutes summary for ${logIds(AI_MINUTES_SUMMARY_KEY)}`,
    );
    return;
  }
  await saveSummaryIfNotExist(desc, formatted);

  /**
   * Enqueue download of remaining summaries. These files are saved but
   * inaccessible to users. Note that even if the AI minutes summary is already
   * saved, other summaries may still be missing. It may happen if the process
   * was aborted after AI minutes summary was saved.
   */
  const push = async (addrs: FileAddresses, key: string) => {
    const siblingDesc = newDesc(addrs, key);
    if (siblingDesc && !(await hasSummary(transcriptId, key))) {
      console.log(`Pushing ${logIds(key)}`);
      descs.push(siblingDesc);
    }
  };

  await push(key2addrs.meeting_summary, MEETING_SUMMARY_KEY);
  await push(key2addrs.ai_topic_minutes, AI_TOPIC_MINUTES_KEY);
  await push(key2addrs.ai_speaker_minutes, AI_SPEAKER_MINUTES_KEY);
  await push(key2addrs.ai_ds_minutes, AI_DS_MINUTES_KEY);
  await push(key2addrs.ai_meeting_transcripts, AI_MEETING_TRANSCRIPT_KEY);
}

/**
 * Recovers missing `智能纪要` (and any missing sibling AI minutes) for existing
 * transcripts that already have a substantial transcript saved, querying
 * Tencent Meeting directly by `record_file_id` so recordings older than the
 * 7-day `listRecords()` window can also be restored.
 */
export async function backfillMissingAiMinutesSummaries(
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
            `AND s."key" = ${sequelize.escape(AI_MINUTES_SUMMARY_KEY)}` +
            `)`,
        ),
        sequelize.literal(
          `EXISTS (` +
            `SELECT 1 FROM "Summaries" s ` +
            `WHERE s."transcriptId" = "Transcript"."id" ` +
            `AND s."key" IN (` +
            `${sequelize.escape(AI_MEETING_TRANSCRIPT_KEY)}, ` +
            `${sequelize.escape(MEETING_SUMMARY_KEY)}` +
            `) AND length(s."markdown") > ` +
            `${SUBSTANTIAL_TRANSCRIPT_MIN_LENGTH}` +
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
    `Backfilling ${transcripts.length} transcript(s) missing AI minutes...`,
  );

  const limit = pLimit(DB_CONCURRENCY);
  await Promise.all(
    transcripts.map((t) =>
      limit(async () => {
        for (const tmUserId of tmUserIds) {
          let key2addrs: Awaited<ReturnType<typeof getKey2FileAddresses>>;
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
