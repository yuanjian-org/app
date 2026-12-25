import { expect } from "chai";
import formatMeetingMinutes, {
  cleanFormattedAiMinutes,
  formatDsMeetingMinutes,
} from "./formatMeetingMinutes";

describe("formatMeetingMinutes", () => {
  it("should produce expected output", () => {
    const input = `会议摘要

研究生毕业准备与实验室生活分享
这段内容主要讲述了一个人在实验室忙碌的生活。

植物实验室工作者的辛劳与压力
主要讲述了同学面临的压力和疲惫。

会议待办

· 了解并了解其他实验室的薪资发放情况
· 积累精神财富以备将来使用

（注：文档部分内容可能由 AI 生成）

`;

    const expeted = `### 会议待办


* 了解并了解其他实验室的薪资发放情况
* 积累精神财富以备将来使用


### 会议摘要


**研究生毕业准备与实验室生活分享**

这段内容主要讲述了一个人在实验室忙碌的生活。


**植物实验室工作者的辛劳与压力**

主要讲述了同学面临的压力和疲惫。`;

    expect(formatMeetingMinutes(input)).is.equal(expeted);
  });

  it("should allow missing todos", () => {
    const input = `会议摘要

研究生毕业准备与实验室生活分享
这段内容主要讲述了一个人在实验室忙碌的生活。`;

    const expeted = `### 会议摘要


**研究生毕业准备与实验室生活分享**

这段内容主要讲述了一个人在实验室忙碌的生活。`;

    expect(formatMeetingMinutes(input)).is.equal(expeted);
  });

  it("should handle empty sections", () => {
    const input = `会议摘要



会议待办

暂无会议待办

（注：文档部分内容可能由 AI 生成）`;

    const expeted = ``;

    expect(formatMeetingMinutes(input)).is.equal(expeted);
  });

  it("should handle empty minutes", () => {
    const input = ``;
    const expected = ``;
    expect(formatMeetingMinutes(input)).is.equal(expected);
  });

  it("should handle missing todos and empty summary", () => {
    const input = `会议摘要`;
    const expected = ``;
    expect(formatMeetingMinutes(input)).is.equal(expected);
  });

  it("should return empty string for new AI disclaimer when empty", () => {
    const input = `会议摘要



会议待办

暂无会议待办

内容由 AI 生成，仅供参考
`;

    expect(formatMeetingMinutes(input)).is.equal("");
  });

  it("should strip new AI disclaimer and omit empty todo heading", () => {
    const input =
      "会议摘要\r\n\r\n" +
      "职业规划讨论\r\n" +
      "讨论了秋招准备。\r\n\r\n" +
      "会议待办\r\n\r\n" +
      "暂无会议待办\r\n\r\n" +
      "内容由 AI 生成，仅供参考\r\n";

    const expected = `### 会议摘要


**职业规划讨论**

讨论了秋招准备。`;

    expect(formatMeetingMinutes(input)).is.equal(expected);
  });

  it("should strip new AI disclaimer from non-empty todos", () => {
    const input = `会议摘要

职业规划讨论
讨论了秋招准备。

会议待办

· 准备简历

内容由AI生成，仅供参考。`;

    const expected = `### 会议待办


* 准备简历


### 会议摘要


**职业规划讨论**

讨论了秋招准备。`;

    expect(formatMeetingMinutes(input)).is.equal(expected);
  });
  it("should ignore future standalone AI disclaimers in todo section", () => {
    const input = `会议摘要



会议待办

暂无会议待办

本纪要由腾讯元宝 AI 生成`;

    expect(formatMeetingMinutes(input)).is.equal("");
  });
});

describe("cleanFormattedAiMinutes", () => {
  it("should return empty string for disclaimer-only formatted minutes", () => {
    const input = `### 会议待办


内容由 AI 生成，仅供参考


### 会议摘要`;

    expect(cleanFormattedAiMinutes(input)).is.equal("");
  });

  it("should return empty for speaker stats and disclaimer only", () => {
    const input =
      "发言时长（分钟)：小明：1\n" +
      "### 会议待办\n\n\n" +
      "内容由 AI 生成，仅供参考\n\n\n" +
      "### 会议摘要";

    expect(cleanFormattedAiMinutes(input)).is.equal("");
  });

  it("should return empty string for bolded disclaimer under summary", () => {
    const input = `### 会议摘要


**内容由 AI 生成，仅供参考**`;

    expect(cleanFormattedAiMinutes(input)).is.equal("");
  });

  it("should strip disclaimer while preserving todos and summary", () => {
    const input = `发言时长（分钟)：小明：30
### 会议待办


* 准备简历


内容由 AI 生成，仅供参考


### 会议摘要


**职业规划**

讨论了秋招计划。`;

    const expected = `发言时长（分钟)：小明：30
### 会议待办


* 准备简历


### 会议摘要


**职业规划**

讨论了秋招计划。`;

    expect(cleanFormattedAiMinutes(input)).is.equal(expected);
  });

  it("should strip disclaimer and empty todo heading with summary", () => {
    const input = `发言时长（分钟)：小明：30
### 会议待办


内容由 AI 生成，仅供参考


### 会议摘要


**职业规划**

讨论了秋招计划。`;

    const expected = `发言时长（分钟)：小明：30
### 会议摘要


**职业规划**

讨论了秋招计划。`;

    expect(cleanFormattedAiMinutes(input)).is.equal(expected);
  });

  it("should leave clean summaries untouched", () => {
    const input = "简要讨论了学习计划";
    expect(cleanFormattedAiMinutes(input)).is.equal(input);
  });
});

describe("formatDsMeetingMinutes", () => {
  it("should format overview, topic headings, and bullet points", () => {
    const input = `会议摘要

本次交流围绕职业发展与学习规划展开。


• 个人认知提升与职场建议

 - 建立支持团队：不能仅凭技术实力单打独斗。

 - 学习向上管理：提升职场沟通效率。


会议待办

暂无会议待办

内容由 AI 生成，仅供参考`;

    const expected = `### 会议摘要


本次交流围绕职业发展与学习规划展开。


**个人认知提升与职场建议**


- 建立支持团队：不能仅凭技术实力单打独斗。


- 学习向上管理：提升职场沟通效率。`;

    expect(formatDsMeetingMinutes(input)).is.equal(expected);
  });

  it("should format todos and summary together", () => {
    const input = `会议摘要

本次会议讨论了考研规划。


• 考研目标

 - 目标分数线约360分。


会议待办

· **反馈考研成绩**：明年成绩公布后同步导师

内容由 AI 生成，仅供参考`;

    const expected = `### 会议待办


* **反馈考研成绩**：明年成绩公布后同步导师


### 会议摘要


本次会议讨论了考研规划。


**考研目标**


- 目标分数线约360分。`;

    expect(formatDsMeetingMinutes(input)).is.equal(expected);
  });

  it("should return empty string for disclaimer-only ds minutes", () => {
    const input =
      "会议摘要\n\n\n\n会议待办\n\n暂无会议待办\n\n内容由 AI 生成，仅供参考";
    expect(formatDsMeetingMinutes(input)).is.equal("");
  });
});
