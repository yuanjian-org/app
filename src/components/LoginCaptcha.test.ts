import path from "path";
import { createRequire } from "module";
import React from "react";
import { expect } from "chai";
import { CaptchaChallenge, solveCaptchaChallenge } from "shared/captcha";

type LoginCaptchaMod = typeof import("./LoginCaptcha");

const cjsRequire = createRequire(
  path.join(process.cwd(), "src/components/LoginCaptcha.test.ts"),
);

describe("LoginCaptcha component", () => {
  let mod: LoginCaptchaMod;
  let rtl: typeof import("@testing-library/react");
  let chakra: typeof import("@chakra-ui/react");
  let cleanupJsdom: (() => void) | undefined;

  const sampleChallenge: CaptchaChallenge = {
    challengeToken: "header.sig",
    salt: "0123456789abcdef0123456789abcdef",
    difficulty: 8,
    expiresAt: Date.now() + 5 * 60 * 1000,
  };

  before(function () {
    this.timeout(10000);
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

    mod = cjsRequire("./LoginCaptcha");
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

  it("renders nothing when required is false", () => {
    const { queryByTestId } = rtl.render(
      React.createElement(
        chakra.ChakraProvider,
        null,
        React.createElement(mod.default, {
          required: false,
          challenge: null,
          onVerified: () => undefined,
          requestFreshChallenge: () => Promise.resolve(sampleChallenge),
        }),
      ),
    );

    expect(queryByTestId("login-captcha-trigger")).to.equal(null);
    expect(queryByTestId("login-captcha-verified")).to.equal(null);
  });

  it("verifies on single click and allows re-verification", async () => {
    const tokens: Array<string | undefined> = [];
    let freshRequests = 0;

    const { getByTestId, findByTestId, getByLabelText } = rtl.render(
      React.createElement(
        chakra.ChakraProvider,
        null,
        React.createElement(mod.default, {
          required: true,
          challenge: sampleChallenge,
          onVerified: (tok) => {
            tokens.push(tok);
          },
          requestFreshChallenge: () => {
            freshRequests += 1;
            return Promise.resolve({
              ...sampleChallenge,
              challengeToken: `fresh-${freshRequests}.sig`,
            });
          },
          solveFn: solveCaptchaChallenge,
        }),
      ),
    );

    const trigger = getByTestId("login-captcha-trigger");
    rtl.fireEvent.click(trigger);

    await findByTestId("login-captcha-verified");
    const lastToken = tokens[tokens.length - 1];
    expect(typeof lastToken).to.equal("string");
    expect(lastToken!.startsWith("header.sig.")).to.equal(true);

    // Clicking refresh fetches a brand new challenge and solves it.
    const refreshBtn = getByLabelText("重新验证");
    rtl.fireEvent.click(refreshBtn);

    await findByTestId("login-captcha-verified");
    expect(freshRequests).to.equal(1);
    expect(tokens[tokens.length - 1]!.startsWith("fresh-1.sig.")).to.equal(
      true,
    );
  });

  it("blocks verification when the honeypot field is filled", async () => {
    const tokens: Array<string | undefined> = [];

    const { container, getByTestId, queryByTestId } = rtl.render(
      React.createElement(
        chakra.ChakraProvider,
        null,
        React.createElement(mod.default, {
          required: true,
          challenge: sampleChallenge,
          onVerified: (tok) => {
            tokens.push(tok);
          },
          requestFreshChallenge: () => Promise.resolve(sampleChallenge),
        }),
      ),
    );

    const honeypotInput = container.querySelector(
      'input[name="captcha_hp_field"]',
    ) as HTMLInputElement;
    expect(honeypotInput).to.not.equal(null);

    rtl.fireEvent.change(honeypotInput, {
      target: { value: "http://spam-bot.example" },
    });

    await rtl.act(async () => {
      rtl.fireEvent.click(getByTestId("login-captcha-trigger"));
      await new Promise((r) => setTimeout(r, 30));
    });

    expect(queryByTestId("login-captcha-verified")).to.equal(null);
    expect(tokens).to.deep.equal([]);
  });
});
