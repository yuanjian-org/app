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

  it("ignores secondary mouse buttons and resets on pointercancel", () => {
    const tokens: Array<string | undefined> = [];

    const { getByTestId, queryByTestId } = rtl.render(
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

    const trigger = getByTestId("login-captcha-trigger");
    rtl.fireEvent.click(trigger, { button: 2 });
    rtl.fireEvent.pointerDown(trigger, {
      pointerType: "mouse",
      button: 2,
      clientX: 10,
    });
    expect(tokens).to.deep.equal([]);

    rtl.fireEvent.pointerDown(trigger, {
      pointerType: "touch",
      button: 0,
      clientX: 10,
    });
    rtl.fireEvent.pointerMove(trigger, { clientX: 50 });
    rtl.fireEvent.pointerCancel(trigger);

    expect(queryByTestId("login-captcha-verified")).to.equal(null);
    expect(tokens).to.deep.equal([]);
  });

  it("upgrades preloaded challenge when id escalates difficulty", async () => {
    const lowChallenge: CaptchaChallenge = {
      ...sampleChallenge,
      challengeToken: "low.sig",
      difficulty: 6,
    };
    const highChallenge: CaptchaChallenge = {
      ...sampleChallenge,
      challengeToken: "high.sig",
      difficulty: 9,
    };

    const queryStatus = ({ id }: { id: string | null }) => {
      if (!id) {
        return Promise.resolve({ required: true, challenge: lowChallenge });
      }
      return Promise.resolve({ required: true, challenge: highChallenge });
    };

    function HookHarness() {
      const [email, setEmail] = React.useState("");
      const captcha = mod.useAdaptiveCaptcha({
        scope: "auth",
        idType: "email",
        id: email,
        isIdValid: email.includes("@"),
        queryStatus,
      });
      return React.createElement(
        chakra.ChakraProvider,
        null,
        React.createElement("input", {
          "aria-label": "email",
          value: email,
          onChange: (e: React.ChangeEvent<HTMLInputElement>) =>
            setEmail(e.target.value),
        }),
        React.createElement(
          "div",
          { "data-testid": "token-state" },
          captcha.captchaToken ?? "none",
        ),
        React.createElement(mod.default, {
          required: captcha.required,
          challenge: captcha.challenge,
          resetKey: captcha.resetKey,
          onVerified: captcha.setCaptchaToken,
          requestFreshChallenge: captcha.requestFreshChallenge,
        }),
      );
    }

    const { findByTestId, getByLabelText, getByTestId } = rtl.render(
      React.createElement(HookHarness),
    );

    const trigger = await findByTestId("login-captcha-trigger");
    rtl.fireEvent.click(trigger);
    await findByTestId("login-captcha-verified");
    expect(
      getByTestId("token-state").textContent?.startsWith("low.sig."),
    ).to.equal(true);

    // Entering an escalated target email must invalidate the solved low token
    // and reset the widget with the higher-difficulty challenge.
    rtl.fireEvent.change(getByLabelText("email"), {
      target: { value: "escalated@example.com" },
    });

    const resetTrigger = await findByTestId("login-captcha-trigger");
    expect(getByTestId("token-state").textContent).to.equal("none");

    rtl.fireEvent.click(resetTrigger);
    await findByTestId("login-captcha-verified");
    expect(
      getByTestId("token-state").textContent?.startsWith("high.sig."),
    ).to.equal(true);
  });

  it("keeps solved token across expired prop and status polls", async () => {
    const expiredChallenge: CaptchaChallenge = {
      ...sampleChallenge,
      challengeToken: "expired.sig",
      expiresAt: Date.now() - 1000,
    };
    const freshChallenge: CaptchaChallenge = {
      ...sampleChallenge,
      challengeToken: "fresh.sig",
      difficulty: 6,
      expiresAt: Date.now() + 5 * 60 * 1000,
    };

    const queryStatus = () =>
      Promise.resolve({ required: true, challenge: freshChallenge });
    const createChallenge = () => Promise.resolve(freshChallenge);

    function RaceHarness() {
      const [pollTick, setPollTick] = React.useState(0);
      const captcha = mod.useAdaptiveCaptcha({
        scope: "auth",
        idType: "email",
        id: pollTick > 0 ? "same@example.com" : "",
        isIdValid: pollTick > 0,
        queryStatus,
        createChallenge,
      });
      return React.createElement(
        chakra.ChakraProvider,
        null,
        React.createElement(
          "button",
          {
            type: "button",
            "aria-label": "trigger-poll",
            onClick: () => setPollTick((n) => n + 1),
          },
          "poll",
        ),
        React.createElement(
          "div",
          { "data-testid": "race-token" },
          captcha.captchaToken ?? "none",
        ),
        React.createElement(mod.default, {
          required: true,
          challenge: captcha.challenge ?? expiredChallenge,
          resetKey: captcha.resetKey,
          onVerified: captcha.setCaptchaToken,
          requestFreshChallenge: captcha.requestFreshChallenge,
        }),
      );
    }

    const { findByTestId, getByLabelText, getByTestId } = rtl.render(
      React.createElement(RaceHarness),
    );

    // Click immediately while challenge prop is still `expiredChallenge`:
    // requestFreshChallenge fetches `freshChallenge`, and solvedExpiresAt must
    // use `freshChallenge.expiresAt` rather than expiring immediately.
    rtl.fireEvent.click(getByTestId("login-captcha-trigger"));
    await findByTestId("login-captcha-verified");
    const solvedTok = getByTestId("race-token").textContent;
    expect(solvedTok?.startsWith("fresh.sig.")).to.equal(true);

    // Passive same-difficulty getStatus poll must preserve the solved token.
    rtl.fireEvent.click(getByLabelText("trigger-poll"));
    await new Promise((r) => setTimeout(r, 260));
    expect(getByTestId("race-token").textContent).to.equal(solvedTok);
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

  it("preserves verified UI across remount and expires in hook", async () => {
    // Mint expiresAt dynamically on each status/challenge fetch so the 200ms
    // initial status debounce does not consume the token's remaining lifetime.
    const mintShortChallenge = (): CaptchaChallenge => ({
      ...sampleChallenge,
      challengeToken: "short.sig",
      difficulty: 6,
      expiresAt: Date.now() + 2250,
    });

    const seenIds: Array<string | null> = [];
    const queryStatus = ({ id }: { id: string | null }) => {
      seenIds.push(id);
      return Promise.resolve({
        required: true,
        challenge: mintShortChallenge(),
      });
    };
    const createChallenge = () => Promise.resolve(mintShortChallenge());

    function RemountHarness() {
      const [showWidget, setShowWidget] = React.useState(true);
      const [currentId, setCurrentId] = React.useState("remount@example.com");
      const captcha = mod.useAdaptiveCaptcha({
        scope: "auth",
        idType: "email",
        id: currentId,
        isIdValid: true,
        queryStatus,
        createChallenge,
      });
      return React.createElement(
        chakra.ChakraProvider,
        null,
        React.createElement(
          "button",
          {
            type: "button",
            "aria-label": "toggle-mount",
            onClick: () => setShowWidget((v) => !v),
          },
          "toggle",
        ),
        React.createElement(
          "button",
          {
            type: "button",
            "aria-label": "set-oversized-id",
            onClick: () => setCurrentId(`${"a".repeat(350)}@example.com`),
          },
          "oversize",
        ),
        React.createElement(
          "div",
          { "data-testid": "hook-token" },
          captcha.captchaToken ?? "none",
        ),
        showWidget
          ? React.createElement(mod.default, {
              required: captcha.required,
              challenge: captcha.challenge,
              isVerified: Boolean(captcha.captchaToken),
              resetKey: captcha.resetKey,
              onVerified: captcha.setCaptchaToken,
              requestFreshChallenge: captcha.requestFreshChallenge,
            })
          : null,
      );
    }

    const { findByTestId, getByLabelText, getByTestId, queryByTestId } =
      rtl.render(React.createElement(RemountHarness));

    const trigger = await findByTestId("login-captcha-trigger");
    rtl.fireEvent.click(trigger);
    await findByTestId("login-captcha-verified");
    expect(
      getByTestId("hook-token").textContent?.startsWith("short.sig."),
    ).to.equal(true);

    // Unmount and immediately remount while ~250ms remain before pre-expiry:
    // widget must render as verified.
    rtl.fireEvent.click(getByLabelText("toggle-mount"));
    expect(queryByTestId("login-captcha-verified")).to.equal(null);
    rtl.fireEvent.click(getByLabelText("toggle-mount"));
    expect(queryByTestId("login-captcha-verified")).to.not.equal(null);

    // Unmount again and let the controller's pre-expiry timer fire while the
    // widget is unmounted: token must clear and remount back in idle state.
    rtl.fireEvent.click(getByLabelText("toggle-mount"));
    await rtl.act(async () => {
      await new Promise((r) => setTimeout(r, 340));
    });
    expect(getByTestId("hook-token").textContent).to.equal("none");

    rtl.fireEvent.click(getByLabelText("toggle-mount"));
    expect(queryByTestId("login-captcha-trigger")).to.not.equal(null);

    // Oversized >320-char email must clamp to id: null during status polling.
    rtl.fireEvent.click(getByLabelText("set-oversized-id"));
    await rtl.act(async () => {
      await new Promise((r) => setTimeout(r, 260));
    });
    expect(seenIds[seenIds.length - 1]).to.equal(null);
  });
});
