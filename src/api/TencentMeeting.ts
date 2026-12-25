import crypto from "crypto";
import qs from "qs";
import https from "https";
import http from "http";
import z from "zod";
import { internalServerError } from "./errors";
import MeetingSlot from "./database/models/MeetingSlot";

const LOG_HEADER = "[TecentMeeting]";

export async function getTmUserIds(): Promise<string[]> {
  const slots = await MeetingSlot.findAll({
    attributes: ["tmUserId"],
  });
  return slots.map((s) => s.tmUserId);
}

const splitFirst = (s: string, separator: string) => {
  const idx = s.indexOf(separator);
  if (idx < 0) return [s];
  return [s.slice(0, idx), s.slice(idx + separator.length)];
};

const requestWithBody = (
  body: string,
  options: {
    host: string;
    port: string;
    protocol: string;
    path: string;
    method: "GET" | "POST" | "PUT";
    headers: Record<string, string>;
  },
) => {
  return new Promise<string>((resolve, reject) => {
    const callback = function (response: any) {
      let str = "";
      response.on("data", function (chunk: any) {
        str += chunk;
      });
      response.on("end", function () {
        resolve(str);
      });
    };

    const req = (options.protocol === "https:" ? https : http).request(
      options,
      callback,
    );
    req.on("error", (e: Error) => {
      reject(e);
    });
    req.write(body);
    req.end();
  });
};

const sign = (
  secretId: string,
  secretKey: string,
  httpMethod: string,
  headerNonce: number,
  headerTimestamp: number,
  requestUri: string,
  requestBody: string,
) => {
  const tobeSigned =
    `${httpMethod}\nX-TC-Key=${secretId}` +
    `&X-TC-Nonce=${headerNonce}&X-TC-Timestamp=${headerTimestamp}` +
    `\n${requestUri}\n${requestBody}`;
  const signature = crypto
    .createHmac("sha256", secretKey)
    .update(tobeSigned)
    .digest("hex");
  return Buffer.from(signature, "utf8").toString("base64");
};

/**
 * TODO: rewrite using `axios` and remove `requestWithBody`
 */
const tmRequest = async (
  method: "GET" | "POST" | "PUT",
  requestUri: string,
  query: Record<string, string | number>,
  body: Record<string, any> = {},
) => {
  const now = Math.floor(Date.now() / 1000);
  const hasQuery = Object.keys(query).length > 0;
  const pathWithQuery =
    requestUri + (hasQuery ? `?${qs.stringify(query)}` : "");

  // authentication docs location
  // https://cloud.tencent.com/document/product/1095/42413
  const url = "https://api.meeting.qq.com" + pathWithQuery;
  // Use maximum uint32 (4294967295) for nonce range to prevent collisions
  // which cause 500 "请求重放错误" (Request replay error) from Tencent Meeting API
  // within a 5-minute window for identical nonces and timestamps.
  const nonce = crypto.randomInt(0, 4294967295);
  const bodyText = method === "GET" ? "" : JSON.stringify(body);

  const signature = sign(
    process.env.TM_SECRET_ID || "",
    process.env.TM_SECRET_KEY || "",
    method,
    nonce,
    now,
    pathWithQuery,
    bodyText,
  );

  const headers = {
    // "Accept": "*/*",
    // "Accept-Encoding": "gzip, deflate",
    "Content-Type": "application/json",
    "X-TC-Key": process.env.TM_SECRET_ID || "",
    AppId: process.env.TM_ENTERPRISE_ID || "",
    SdkId: process.env.TM_APP_ID || "",
    "X-TC-Timestamp": "" + now,
    "X-TC-Nonce": "" + nonce,
    "X-TC-Signature": signature,
    "X-TC-Registered": "1",
  };

  const [protocol, rest] = splitFirst(url, "//");
  const [base, path] = splitFirst(rest, "/");
  const [host, _port] = splitFirst(base, ":");

  const port = _port ?? (protocol === "http:" ? "80" : "443");

  const res = JSON.parse(
    await requestWithBody(bodyText, {
      host,
      port,
      path: "/" + path,
      protocol,
      method,
      headers,
    }),
  );

  if ("error_info" in res) {
    const e = res.error_info;
    throw internalServerError(
      `腾讯会议后台错误：${e.message}` +
        ` 错误码：${e.new_error_code}` +
        (e.error_code !== e.new_error_code
          ? `（旧错误码：${e.error_code}）`
          : ""),
    );
  }
  return res;
};

const defaultInstanceId = "1";

/**
 * https://cloud.tencent.com/document/product/1095/42417
 */
export async function createRecurringMeeting(
  tmUserId: string,
  subject: string,
  startTimeSecond: number,
  endTimeSecond: number,
) {
  console.log(
    LOG_HEADER,
    `createRecurringMeeting('${subject}',
    ${startTimeSecond}, ${endTimeSecond})`,
  );

  const res = await tmRequest(
    "POST",
    "/v1/meetings",
    {},
    {
      userid: tmUserId,
      instanceid: defaultInstanceId,
      subject,
      start_time: startTimeSecond.toString(),
      end_time: endTimeSecond.toString(),
      type: 0,
      meeting_type: 1,
      recurring_rule: {
        recurring_type: 4,
        until_type: 1,
        until_count: 50,
      },
    },
  );

  return z
    .object({
      meeting_info_list: z.array(
        z.object({
          meeting_id: z.string(),
          join_url: z.string().url(),
        }),
      ),
    })
    .parse(res);
}

/**
 * https://cloud.tencent.com/document/product/1095/42424
 */
export async function updateMeeting(
  meetingId: string,
  tmUserId: string,
  subject: string,
) {
  console.log(LOG_HEADER, `updateMeeting('${meetingId}', '${subject}')`);

  await tmRequest(
    "PUT",
    `/v1/meetings/${meetingId}`,
    {},
    {
      userid: tmUserId,
      instanceid: defaultInstanceId,
      subject,
    },
  );
}

/**
 * https://cloud.tencent.com/document/product/1095/93432
 */
export async function getMeeting(meetingId: string, tmUserId: string) {
  console.log(LOG_HEADER, "getMeeting()");
  return z
    .object({
      meeting_info_list: z.array(
        z.object({
          subject: z.string(),
          meeting_id: z.string(),
          meeting_code: z.string(),
          status: z.string(),
          //type: 0,
          join_url: z.string(),
          start_time: z.string(),
          end_time: z.string(),
        }),
      ),
    })
    .parse(
      await tmRequest("GET", "/v1/meetings/" + meetingId, {
        userid: tmUserId,
        instanceid: defaultInstanceId,
      }),
    ).meeting_info_list[0];
}

const zMeetingRecord = z.object({
  meeting_id: z.string(),
  meeting_record_id: z.string(), // needed for script download
  state: z.number(), // 3 - ready for download
  record_files: z
    .array(
      z.object({
        record_file_id: z.string(),
        record_start_time: z.number(),
        record_end_time: z.number(),
      }),
    )
    .optional(),
});
export type MeetingRecord = z.infer<typeof zMeetingRecord>;

/**
 * List all meeting recordings in the last N days. The max allowed date range is
 * 31 days (https://cloud.tencent.com/document/product/1095/51189) but we assume
 * our max service downtime will not exceed 7 days. Setting the range too large
 * may cause us hitting TM's rate limit.
 */
const queryRangeInDays = 7;

/**
 * https://cloud.tencent.com/document/product/1095/51189
 */
export async function listRecords(tmUserId: string): Promise<MeetingRecord[]> {
  console.log(LOG_HEADER, "listRecords()");
  const zRes = z.object({
    total_count: z.number(),
    total_page: z.number(),
    record_meetings: z.array(zMeetingRecord).optional(),
  });

  let ret: MeetingRecord[] = [];
  let page = 1;
  while (true) {
    const res = zRes.parse(
      await tmRequest("GET", "/v1/records", {
        userid: tmUserId,
        start_time: JSON.stringify(
          Math.trunc(Date.now() / 1000 - queryRangeInDays * 24 * 3600),
        ),
        end_time: JSON.stringify(Math.trunc(Date.now() / 1000)),
        page_size: 20, // max page size
        page,
      }),
    );
    ret = ret.concat(res.record_meetings || []);
    if (page >= res.total_page) break;
    page++;
  }
  return ret;
}

const zOptionalFileAddresses = z
  .array(
    z.object({
      download_address: z.string().url(),
      file_type: z.string(),
    }),
  )
  .optional();
export type FileAddresses = z.infer<typeof zOptionalFileAddresses>;

const zKey2FileAddresses = z.object({
  // Formatted into DISPLAYED_SUMMARY_KEY and also archived raw.
  ai_ds_minutes: zOptionalFileAddresses,

  // Remaining Tencent exports archived raw in the Summaries table.
  ai_minutes: zOptionalFileAddresses,
  ai_meeting_transcripts: zOptionalFileAddresses,
  meeting_summary: zOptionalFileAddresses,
  ai_topic_minutes: zOptionalFileAddresses,
  ai_speaker_minutes: zOptionalFileAddresses,
});
export type Key2FileAddresses = z.infer<typeof zKey2FileAddresses>;
export const KEY2_FILE_ADDRESSES_KEYS = Object.keys(
  zKey2FileAddresses.shape,
) as ReadonlyArray<keyof Key2FileAddresses>;

export function getTxtDownloadUrl(addrs: FileAddresses): string | null {
  return (
    addrs?.find((addr) => addr.file_type === "txt")?.download_address ?? null
  );
}

/**
 * Get record file download URLs given a meeting record id retrieved from
 * listRecords().
 *
 * https://cloud.tencent.com/document/product/1095/51180
 */
export async function getKey2FileAddresses(
  recordFileId: string,
  tmUserId: string,
): Promise<Key2FileAddresses> {
  console.log(LOG_HEADER, `getFileAddresses("${recordFileId}")`);

  return zKey2FileAddresses.parse(
    await tmRequest("GET", `/v1/addresses/${recordFileId}`, {
      userid: tmUserId,
    }),
  );
}

export type SpeakerStats = {
  speakerName: string;
  // Raw speaking duration from Tencent Meeting (in milliseconds).
  totalTime: number;
}[];

// https://cloud.tencent.com/document/product/1095/105659
export async function getSpeakerStats(
  recordFileId: string,
  tmUserId: string,
): Promise<SpeakerStats> {
  console.log(LOG_HEADER, `getSpeakerStats("${recordFileId}")`);

  const zRes = z.object({
    speaker_list: z
      .array(
        z.object({
          speaker_name: z.string(),
          total_time: z.number(),
        }),
      )
      .optional(),
  });

  const res = zRes.parse(
    await tmRequest("GET", `/v1/smart/speakers`, {
      record_file_id: recordFileId,
      operator_id_type: 1,
      operator_id: tmUserId,
      page_size: 50,
      page: 1,
    }),
  );

  const stats: SpeakerStats = [];
  for (const speaker of res.speaker_list || []) {
    stats.push({
      speakerName: decodeBase64(speaker.speaker_name),
      totalTime: speaker.total_time,
    });
  }

  return stats;
}

function decodeBase64(base64: string): string {
  return Buffer.from(base64, "base64").toString("utf-8");
}

/**
 * Uncomment this line to debug. Command:
 *
 *  $ npx ts-node src/api/TencentMeeting.ts
 */

// void getFileAddresses("1984469546266210305", "h1").then((res) => {
//   console.log(res);
// });
