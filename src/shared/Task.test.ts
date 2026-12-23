import { expect } from "chai";
import moment from "moment";
import { defaultExamExpiryDays } from "./exams";
import { prettifyDate } from "./strings/prettifyDate";
import { getTaskMarkdown, Task } from "./Task";

function makeAutoTask(autoTaskId: "study-comms" | "study-handbook"): Task {
  return {
    id: 1,
    assignee: {
      id: "00000000-0000-0000-0000-000000000001",
      name: "Test Mentor",
      url: null,
    },
    creator: null,
    autoTaskId,
    markdown: null,
    done: false,
    updatedAt: new Date().toISOString(),
  };
}

describe("getTaskMarkdown", () => {
  const baseUrl = "https://example.com";

  it("shows 2-year upcoming expiry message for expiring exam", () => {
    const passedAt = moment()
      .subtract(defaultExamExpiryDays - 10, "days")
      .toISOString();
    const expectedExpiry = prettifyDate(
      moment(passedAt).add(defaultExamExpiryDays, "days").toDate(),
    );

    const md = getTaskMarkdown(
      makeAutoTask("study-comms"),
      { commsExam: passedAt },
      baseUrl,
    );

    expect(md).to.include("需每两年完成一次");
    expect(md).to.include(`**将于${expectedExpiry}过期**`);
  });

  it("shows 2-year past expiry message for expired exam", () => {
    const passedAt = moment()
      .subtract(defaultExamExpiryDays + 10, "days")
      .toISOString();
    const expectedExpiry = prettifyDate(
      moment(passedAt).add(defaultExamExpiryDays, "days").toDate(),
    );

    const md = getTaskMarkdown(
      makeAutoTask("study-handbook"),
      { handbookExam: passedAt },
      baseUrl,
    );

    expect(md).to.include("需每两年完成一次");
    expect(md).to.include(`**已于${expectedExpiry}过期**`);
  });
});
