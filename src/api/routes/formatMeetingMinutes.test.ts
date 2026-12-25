import { expect } from "chai";
import formatMeetingMinutes, {
  formatAiMinutesSummary,
  formatSpeakerStats,
} from "./formatMeetingMinutes";

describe("formatMeetingMinutes", () => {
  it("should format overview, topic headings, bullets, and todos", () => {
    const input = `会议摘要

本次会议围绕职业规划与考研准备展开探讨。


• 考研规划与就业形势

 - 考研目标与分数线：计划于明年参加考研，复试线约360分。

 - 就业市场评估：当前就业市场岗位减少，建议提前规划。


会议待办

· **反馈考研成绩**：明年考研成绩公布后同步导师
· **坚持写日记**：记录每日想法并定期复盘

内容由 AI 生成，仅供参考

`;

    const expected = `### 会议待办


* **反馈考研成绩**：明年考研成绩公布后同步导师
* **坚持写日记**：记录每日想法并定期复盘


### 会议摘要


本次会议围绕职业规划与考研准备展开探讨。


**考研规划与就业形势**


- 考研目标与分数线：计划于明年参加考研，复试线约360分。


- 就业市场评估：当前就业市场岗位减少，建议提前规划。`;

    expect(formatMeetingMinutes(input)).is.equal(expected);
  });

  it("should omit empty todo heading when todos are absent", () => {
    const input =
      "会议摘要\r\n\r\n" +
      "本次交流围绕职业发展与学习规划展开。\r\n\r\n\r\n" +
      "• 个人认知提升\r\n\r\n" +
      " - 建立支持团队：不能仅凭技术实力单打独斗。\r\n\r\n\r\n" +
      "会议待办\r\n\r\n" +
      "暂无会议待办\r\n\r\n" +
      "内容由 AI 生成，仅供参考\r\n";

    const expected = `### 会议摘要


本次交流围绕职业发展与学习规划展开。


**个人认知提升**


- 建立支持团队：不能仅凭技术实力单打独斗。`;

    expect(formatMeetingMinutes(input)).is.equal(expected);
  });

  it("should strip legacy AI disclaimer", () => {
    const input = `会议摘要

本次会议讨论了实习进展。

（注：文档部分内容可能由 AI 生成）`;

    const expected = `### 会议摘要


本次会议讨论了实习进展。`;

    expect(formatMeetingMinutes(input)).is.equal(expected);
  });

  it("should return empty string for empty sections and disclaimers", () => {
    const inputs = [
      "",
      "会议摘要",
      "会议摘要\n\n\n\n会议待办\n\n暂无会议待办\n\n" +
        "（注：文档部分内容可能由 AI 生成）",
      "会议摘要\n\n\n\n会议待办\n\n暂无会议待办\n\n" +
        "内容由 AI 生成，仅供参考\n",
      "会议摘要\n\n\n\n会议待办\n\n暂无会议待办\n\n" +
        "本纪要由腾讯元宝 AI 生成",
    ];
    for (const input of inputs) {
      expect(formatMeetingMinutes(input)).is.equal("");
    }
  });
});

describe("formatSpeakerStats", () => {
  it("should return empty string for empty or zero-total stats", () => {
    expect(formatSpeakerStats([])).to.equal("");
    expect(
      formatSpeakerStats([
        { speakerName: "小明", totalTime: 0 },
        { speakerName: "小红", totalTime: 0 },
      ]),
    ).to.equal("");
  });

  it("should sort percentages descending without mutating input", () => {
    const stats = [
      { speakerName: "Bob", totalTime: 60000 },
      { speakerName: "Alice", totalTime: 120000 },
    ];
    expect(formatSpeakerStats(stats)).to.equal(
      "发言时长：Alice：67%，Bob：33%\n",
    );
    expect(stats[0].speakerName).to.equal("Bob");
  });

  it("should keep percentages summing to 100% on half-way ties", () => {
    expect(
      formatSpeakerStats([
        { speakerName: "A", totalTime: 21 },
        { speakerName: "B", totalTime: 19 },
      ]),
    ).to.equal("发言时长：A：53%，B：47%\n");
    expect(
      formatSpeakerStats([
        { speakerName: "小明", totalTime: 10 },
        { speakerName: "小红", totalTime: 0 },
      ]),
    ).to.equal("发言时长：小明：100%，小红：0%\n");
  });
});

describe("formatAiMinutesSummary", () => {
  it("should return null if summary is empty", () => {
    void expect(formatAiMinutesSummary("", [])).to.be.null;
    const disclaimerOnly =
      "会议摘要\n\n\n\n会议待办\n\n暂无会议待办\n\n" +
      "内容由 AI 生成，仅供参考";
    void expect(
      formatAiMinutesSummary(disclaimerOnly, [
        { speakerName: "Speaker 1", totalTime: 1 },
      ]),
    ).to.be.null;
  });

  it("should prepend speaker stats to formatted minutes", () => {
    const summary = "会议摘要\n\nSome important points.";
    const res = formatAiMinutesSummary(summary, [
      { speakerName: "Speaker 1", totalTime: 600000 },
      { speakerName: "Speaker 2", totalTime: 400000 },
    ]);
    void expect(res).to.not.be.null;
    expect(res).to.include("发言时长：Speaker 1：60%，Speaker 2：40%\n");
    expect(res).to.include("Some important points.");
  });
});
