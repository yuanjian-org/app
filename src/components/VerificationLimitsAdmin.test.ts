import path from "path";
import { createRequire } from "module";
import React from "react";
import { expect } from "chai";
import type {
  VerificationLimitDashboard,
  VerificationLimitMutationInput,
} from "shared/VerificationCodeLimits";

type AdminMod = typeof import("./VerificationLimitsAdmin");

const cjsRequire = createRequire(
  path.join(process.cwd(), "src/components/VerificationLimitsAdmin.test.ts"),
);

describe("VerificationLimitsAdmin component", function () {
  this.timeout(10000);
  let mod: AdminMod;
  let rtl: typeof import("@testing-library/react");
  let chakra: typeof import("@chakra-ui/react");
  let cleanupJsdom: (() => void) | undefined;

  before(() => {
    const globalObj = globalThis as Record<string, unknown>;
    delete globalObj.document;
    delete globalObj.window;

    const globalJsdom = cjsRequire(
      "global-jsdom",
    ) as typeof import("global-jsdom");
    cleanupJsdom = globalJsdom();

    for (const key of Object.keys(cjsRequire.cache)) {
      const normalized = key.replace(/\\/g, "/");
      if (
        normalized.includes("/node_modules/react-dom/") ||
        normalized.includes("/node_modules/react-focus-lock/") ||
        normalized.includes("/node_modules/@testing-library/") ||
        normalized.includes("/node_modules/@chakra-ui/") ||
        normalized.includes("/node_modules/@emotion/") ||
        normalized.includes("/node_modules/framer-motion/") ||
        (normalized.includes("/src/components/") &&
          !normalized.endsWith(".test.ts"))
      ) {
        delete cjsRequire.cache[key];
      }
    }

    mod = cjsRequire("./VerificationLimitsAdmin");
    rtl = cjsRequire("@testing-library/react");
    chakra = cjsRequire("@chakra-ui/react");
  });

  afterEach(() => {
    rtl.cleanup();
  });

  after(() => {
    if (typeof window !== "undefined") {
      window.close();
    }
    cleanupJsdom?.();
    const globalObj = globalThis as Record<string, unknown>;
    delete globalObj.document;
    delete globalObj.window;
  });

  function sampleDashboard(): VerificationLimitDashboard {
    const now = Date.now();
    const liftedUntil = new Date(now + 45 * 60 * 1000).toISOString();
    return {
      generatedAt: new Date(now).toISOString(),
      siteWide: [
        {
          scope: "sms",
          hour: { count: 100, limit: 100, liftedUntil: null },
          day: { count: 140, limit: 200, liftedUntil: null },
          month: { count: 210, limit: 300, liftedUntil: null },
        },
        {
          scope: "internationalSms",
          hour: { count: 2, limit: 10, liftedUntil: null },
          day: { count: 5, limit: 30, liftedUntil: null },
          month: null,
        },
        {
          scope: "email",
          hour: { count: 15, limit: 100, liftedUntil },
          day: { count: 40, limit: 200, liftedUntil: null },
          month: { count: 80, limit: 300, liftedUntil: null },
        },
      ],
      targets: [
        {
          channel: "sms",
          target: "+8613800138000",
          user: { id: "u-1", name: "张三" },
          lastSentAt: new Date(now - 60000).toISOString(),
          hour: { count: 5, limit: 5, liftedUntil: null },
          day: { count: 6, limit: 10, liftedUntil: null },
        },
        {
          channel: "email",
          target: "guest@example.com",
          user: null,
          lastSentAt: new Date(now - 120000).toISOString(),
          hour: { count: 1, limit: 5, liftedUntil },
          day: { count: 1, limit: 10, liftedUntil: null },
        },
      ],
      ips: [
        {
          channel: "sms",
          ip: "2001:db8:1:2::/64",
          distinctTargets: 4,
          lastSentAt: new Date(now - 30000).toISOString(),
          hour: { count: 20, limit: 20, liftedUntil: null },
          day: { count: 25, limit: 50, liftedUntil: null },
        },
      ],
    };
  }

  it("computes effective status and remaining time labels", () => {
    const now = Date.now();
    const future = new Date(now + 30 * 60 * 1000).toISOString();
    expect(
      mod.computeEffectiveStatus([
        { count: 5, limit: 5, liftedUntil: null },
        { count: 5, limit: 10, liftedUntil: null },
      ]),
    ).to.equal("blocked");
    expect(
      mod.computeEffectiveStatus([
        { count: 5, limit: 5, liftedUntil: future },
        { count: 5, limit: 10, liftedUntil: null },
      ]),
    ).to.equal("lifted");
    expect(
      mod.computeEffectiveStatus([
        { count: 2, limit: 5, liftedUntil: null },
        null,
      ]),
    ).to.equal("normal");
    expect(mod.formatRemainingTime(future, now)).to.equal("30 分钟后恢复");
  });

  it("renders all levels and triggers lift and restore callbacks", async () => {
    const lifts: VerificationLimitMutationInput[] = [];
    const restores: VerificationLimitMutationInput[] = [];
    let query = "";

    const view = rtl.render(
      React.createElement(
        chakra.ChakraProvider,
        null,
        React.createElement(mod.default, {
          dashboard: sampleDashboard(),
          searchedUsers: [
            {
              id: "u-2",
              name: "李四",
              phone: "+8613900139000",
              email: "lisi@example.com",
            },
          ],
          userSearchQuery: query,
          onUserSearchQueryChange: (next) => {
            query = next;
          },
          onRefresh: () => undefined,
          onLift: (input) => {
            lifts.push(input);
            return Promise.resolve();
          },
          onRestore: (input) => {
            restores.push(input);
            return Promise.resolve();
          },
        }),
      ),
    );

    const smsCard = view.getByTestId("sitewide-card-sms");
    expect(smsCard.textContent).to.include("100 / 100");
    expect(smsCard.textContent).to.include("140 / 200");
    expect(smsCard.textContent).to.include("210 / 300");

    // Click the first "临时解除" button in the SMS site-wide card (1h window).
    const smsLiftButtons = rtl.within(smsCard).getAllByText("临时解除");
    rtl.fireEvent.click(smsLiftButtons[0]);
    await rtl.waitFor(() => {
      expect(lifts).to.have.length(1);
    });
    expect(lifts[0]).to.deep.equal({
      scope: "sms",
      channel: "sms",
      subject: "",
      window: "hour",
    });

    // Click "恢复限制" in the email site-wide card (1h window is lifted).
    const emailCard = view.getByTestId("sitewide-card-email");
    const restoreBtn = rtl.within(emailCard).getByText("恢复限制");
    rtl.fireEvent.click(restoreBtn);
    await rtl.waitFor(() => {
      expect(restores).to.have.length(1);
    });
    expect(restores[0]).to.deep.equal({
      scope: "email",
      channel: "email",
      subject: "",
      window: "hour",
    });

    // Per-user row renders user name and lifts per-target limit.
    const zhangRow = view.getByTestId("target-row-sms-+8613800138000");
    expect(zhangRow.textContent).to.include("张三");
    const zhangLiftBtns = rtl.within(zhangRow).getAllByText("临时解除");
    rtl.fireEvent.click(zhangLiftBtns[0]);
    await rtl.waitFor(() => {
      expect(lifts).to.have.length(2);
    });
    expect(lifts[1]).to.deep.equal({
      scope: "target",
      channel: "sms",
      subject: "+8613800138000",
      window: "hour",
    });

    // Searched registered user quick-lift button works.
    const searchedBox = view.getByTestId("searched-users-box");
    rtl.fireEvent.click(rtl.within(searchedBox).getByText("解除邮件 24小时"));
    await rtl.waitFor(() => {
      expect(lifts).to.have.length(3);
    });
    expect(lifts[2]).to.deep.equal({
      scope: "target",
      channel: "email",
      subject: "lisi@example.com",
      window: "day",
    });

    // Per-IP row renders distinct target count and manual IP lift submits.
    const ipRow = view.getByTestId("ip-row-sms-2001:db8:1:2::/64");
    expect(ipRow.textContent).to.include("4");
    rtl.fireEvent.change(view.getByTestId("manual-ip-input"), {
      target: { value: "203.0.113.42" },
    });
    rtl.fireEvent.click(view.getByTestId("manual-ip-submit"));
    await rtl.waitFor(() => {
      expect(lifts).to.have.length(4);
    });
    expect(lifts[3]).to.deep.equal({
      scope: "ip",
      channel: "sms",
      subject: "203.0.113.42",
      window: "hour",
    });
  });
});
