import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ChakraProvider } from "@chakra-ui/react";
import { I18nextProvider } from "react-i18next";
import i18next from "i18next";
import { JSDOM } from "jsdom";
import { expect } from "chai";
import theme from "theme";
import MenteeProfileFields from "components/MenteeProfileFields";
import { UserProfile } from "shared/UserProfile";

async function renderFields(
  profile: Partial<UserProfile>,
  showIsRequired?: boolean,
): Promise<Document> {
  const i18n = i18next.createInstance();
  await i18n.init({
    lng: "zh",
    fallbackLng: false,
    ns: ["common"],
    defaultNS: "common",
    resources: { zh: { common: {} } },
    interpolation: { escapeValue: false },
    initImmediate: false,
  });

  const fields = React.createElement(MenteeProfileFields, {
    profile,
    updateProfile: () => undefined,
    showIsRequired,
  });
  const themed = React.createElement(ChakraProvider, { theme }, fields);
  const element = React.createElement(I18nextProvider, { i18n }, themed);
  const html = renderToStaticMarkup(element);
  return new JSDOM(html).window.document;
}

describe("MenteeProfileFields", () => {
  it("renders all six fields with values and helper text", async () => {
    const doc = await renderFields(
      {
        毕业高中: "测试高中",
        大学: "测试大学",
        就读专业: "计算机科学",
        大一入读年份: "2023",
        现就读阶段: "本科",
        自我介绍: "大家好",
      },
      true,
    );

    const labels = Array.from(doc.querySelectorAll("label")).map((el) =>
      el.firstChild?.textContent?.trim(),
    );
    expect(labels).to.deep.equal([
      "毕业高中",
      "大学",
      "就读专业",
      "大一入读年份",
      "现就读阶段",
      "自我介绍",
    ]);
    expect(
      doc.querySelectorAll(".chakra-form__required-indicator"),
    ).to.have.lengthOf(6);

    const helperTexts = Array.from(
      doc.querySelectorAll(".chakra-form__helper-text"),
    ).map((el) => el.textContent?.trim());
    expect(helperTexts).to.deep.equal([
      "本科、专科、硕博连读等",
      "为什么要寻求帮助，未来你会如何回馈他人",
    ]);

    const inputs = Array.from(doc.querySelectorAll("input"));
    expect(inputs.map((i) => i.value)).to.deep.equal([
      "测试高中",
      "测试大学",
      "计算机科学",
      "2023",
      "本科",
    ]);
    for (const input of inputs) {
      expect(input.required).to.equal(true);
    }

    const textareas = Array.from(doc.querySelectorAll("textarea"));
    expect(textareas).to.have.lengthOf(1);
    expect(textareas[0].value).to.equal("大家好");
    expect(textareas[0].required).to.equal(true);
  });

  it("omits required attribute and defaults empty values when unset", async () => {
    const doc = await renderFields({});

    const inputs = Array.from(doc.querySelectorAll("input"));
    expect(inputs).to.have.lengthOf(5);
    for (const input of inputs) {
      expect(input.value).to.equal("");
      expect(input.required).to.equal(false);
    }

    const textarea = doc.querySelector("textarea");
    expect(textarea?.value).to.equal("");
    expect(textarea?.required).to.equal(false);
  });
});
