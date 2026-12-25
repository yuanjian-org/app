import { expect } from "chai";
import moment from "moment-timezone";
import { AutoTaskId, getTaskMarkdown, Task } from "./Task";
import { examExpiryTimezone } from "./exams";

const shanghai = (isoLocal: string) => moment.tz(isoLocal, examExpiryTimezone);

function makeAutoTask(autoTaskId: AutoTaskId, done = false): Task {
  return {
    id: 1,
    assignee: { id: "u1", name: "Test User", url: null },
    creator: null,
    autoTaskId,
    markdown: null,
    done,
    updatedAt: new Date("2026-09-01T00:00:00Z"),
  };
}

describe("getTaskMarkdown", () => {
  const baseUrl = "https://example.com";

  it("prompts users who have never passed an exam", () => {
    const comms = getTaskMarkdown(makeAutoTask("study-comms"), {}, baseUrl);
    expect(comms).to.include(`${baseUrl}/study/comms`);
    expect(comms).to.include("之后即可访问相关的学生资料");

    const handbook = getTaskMarkdown(
      makeAutoTask("study-handbook"),
      {},
      baseUrl,
    );
    expect(handbook).to.include(`${baseUrl}/study/handbook`);
    expect(handbook).to.include("之后即可访问相关的学生资料");

    const interview = getTaskMarkdown(
      makeAutoTask("study-interview"),
      {},
      baseUrl,
    );
    expect(interview).to.include(`${baseUrl}/study/interview`);
    expect(interview).to.include("之后即可访问相关的面试信息");
  });

  it("matches isExamExpired on the exact Oct 1 Asia/Shanghai boundary", () => {
    const passed = shanghai("2026-01-15 12:00:00").toISOString();
    const state = { menteeInterviewerExam: passed };
    const task = makeAutoTask("study-interview");

    // 1ms before Oct 1 00:00 Asia/Shanghai -> "将于2026年10月1日过期"
    const beforeExpiry = getTaskMarkdown(
      task,
      state,
      baseUrl,
      moment("2026-09-30T15:59:59.999Z"),
    );
    expect(beforeExpiry).to.include("**将于2026年10月1日过期**");
    expect(beforeExpiry).to.include("面试信息");

    // Exactly Oct 1 00:00 Asia/Shanghai -> "已于2026年10月1日过期"
    const atExpiry = getTaskMarkdown(
      task,
      state,
      baseUrl,
      moment("2026-09-30T16:00:00.000Z"),
    );
    expect(atExpiry).to.include("**已于2026年10月1日过期**");
  });

  it("returns generic text when task is done or state is unloaded", () => {
    const doneMd = getTaskMarkdown(
      makeAutoTask("study-interview", true),
      {},
      baseUrl,
    );
    expect(doneMd).to.equal(
      `请完成[面试官自学与评测](${baseUrl}/study/interview)。`,
    );

    const unloadedMd = getTaskMarkdown(
      makeAutoTask("study-interview", false),
      undefined,
      baseUrl,
    );
    expect(unloadedMd).to.equal(
      `请完成[面试官自学与评测](${baseUrl}/study/interview)。`,
    );
  });
});
