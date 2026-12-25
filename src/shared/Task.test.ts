import { expect } from "chai";
import sinon from "sinon";
import { AutoTaskId, getTaskMarkdown, Task } from "./Task";

function makeAutoTask(autoTaskId: AutoTaskId, done = false): Task {
  return {
    id: 1,
    assignee: { id: "u1", name: "Test User", url: null },
    creator: null,
    autoTaskId,
    markdown: null,
    done,
    updatedAt: "2026-09-01T00:00:00Z",
  };
}

describe("getTaskMarkdown", () => {
  const baseUrl = "https://example.com";
  const md = (id: AutoTaskId, state = {}, done = false) =>
    getTaskMarkdown(makeAutoTask(id, done), state, baseUrl);

  it("links each auto task to its study page and resource", () => {
    expect(md("study-comms")).to.include(`${baseUrl}/study/comms`);
    expect(md("study-comms")).to.include("相关的学生资料或面试信息");
    expect(md("study-handbook")).to.include(`${baseUrl}/study/handbook`);
    expect(md("study-handbook")).to.include("相关的学生资料。");
    expect(md("study-interview")).to.include(`${baseUrl}/study/interview`);
    expect(md("study-interview")).to.include("相关的面试信息");
  });

  it("treats invalid pass dates as never passed", () => {
    const text = md("study-comms", { commsExam: "invalid" });
    expect(text).to.not.include("Invalid");
    expect(text).to.include("之后即可访问");
  });

  it("shows the Asia/Shanghai expiry date", () => {
    const clock = sinon.useFakeTimers({
      now: new Date("2026-09-15T12:00:00+08:00"),
      toFake: ["Date"],
    });
    try {
      const state = { menteeInterviewerExam: "2026-01-15T12:00:00+08:00" };
      expect(md("study-interview", state)).to.include(
        "**将于北京时间2026年10月1日过期**",
      );
    } finally {
      clock.restore();
    }
  });

  it("returns generic text when done or state is unloaded", () => {
    const generic = `请完成[面试官自学与评测](${baseUrl}/study/interview)。`;
    expect(md("study-interview", {}, true)).to.equal(generic);
    expect(
      getTaskMarkdown(makeAutoTask("study-interview"), undefined, baseUrl),
    ).to.equal(generic);
  });
});
