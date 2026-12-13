import path from "path";
import { createRequire } from "module";
import React from "react";
import { expect } from "chai";
import {
  CaptchaChallenge,
  captchaInvalidMessage,
  captchaRequiredMessage,
  isCaptchaErrorMessage,
  solveCaptchaChallenge,
  verifyProofOfWork,
} from "shared/captcha";
import type { AdaptiveCaptcha, CreateCaptchaChallenge } from "./LoginCaptcha";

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

  type CreateChallengeInput = Parameters<CreateCaptchaChallenge>[0];
  type SolveInput = Pick<
    CaptchaChallenge,
    "challengeToken" | "salt" | "difficulty"
  >;

  function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((r) => {
      resolve = r;
    });
    return { promise, resolve };
  }

  function renderHarness(opts?: {
    createChallenge?: CreateCaptchaChallenge;
    solveFn?: (challenge: SolveInput) => Promise<string>;
  }) {
    const challengeInputs: CreateChallengeInput[] = [];
    const solved: SolveInput[] = [];
    const createChallenge: CreateCaptchaChallenge =
      opts?.createChallenge ??
      ((input) => {
        challengeInputs.push(input);
        return Promise.resolve({
          ...sampleChallenge,
          challengeToken: `challenge-${challengeInputs.length}.sig`,
        });
      });
    const solveFn =
      opts?.solveFn ??
      ((challenge: SolveInput) => {
        solved.push(challenge);
        return Promise.resolve(`${challenge.challengeToken}.nonce`);
      });

    const harness: { captcha?: AdaptiveCaptcha } = {};
    function Harness() {
      const captcha = mod.useAdaptiveCaptcha({
        scope: "auth",
        idType: "email",
        id: " user@example.com ",
        createChallenge,
        solveFn,
      });
      harness.captcha = captcha;
      return React.createElement(mod.default, { status: captcha.status });
    }
    const view = rtl.render(
      React.createElement(
        chakra.ChakraProvider,
        null,
        React.createElement(Harness),
      ),
    );
    const run = <R>(
      attempt: (token: string | undefined) => Promise<R>,
      isCaptchaResult?: (result: R) => boolean,
    ): Promise<R> => {
      if (!harness.captcha) throw new Error("harness not rendered");
      return harness.captcha.run(attempt, isCaptchaResult);
    };
    const statusEl = () => view.getByTestId("login-captcha-status");
    return { run, statusEl, challengeInputs, solved };
  }

  it("sends the first attempt without any CAPTCHA work", async () => {
    const { run, statusEl, challengeInputs } = renderHarness();
    const tokens: Array<string | undefined> = [];
    let result = "";
    await rtl.act(async () => {
      result = await run((token) => {
        tokens.push(token);
        return Promise.resolve("ok");
      });
    });

    expect(result).to.equal("ok");
    expect(tokens).to.deep.equal([undefined]);
    expect(challengeInputs).to.have.length(0);
    const el = statusEl();
    expect(el.getAttribute("role")).to.equal("status");
    expect(el.getAttribute("aria-busy")).to.equal("false");
    expect(el.textContent).to.equal("");
    expect(el.style.position).to.equal("absolute");
  });

  it("solves and retries on thrown errors, then solves upfront", async () => {
    const { run, challengeInputs } = renderHarness();
    const tokens: Array<string | undefined> = [];
    await rtl.act(async () => {
      await run((token) => {
        tokens.push(token);
        return token
          ? Promise.resolve("ok")
          : Promise.reject(new Error(captchaRequiredMessage));
      });
    });

    expect(tokens).to.deep.equal([undefined, "challenge-1.sig.nonce"]);
    expect(challengeInputs).to.deep.equal([
      { scope: "auth", idType: "email", id: "user@example.com" },
    ]);

    // The server already demanded CAPTCHA, so skip the wasted round trip.
    await rtl.act(async () => {
      await run((token) => {
        tokens.push(token);
        return Promise.resolve("ok");
      });
    });
    expect(tokens[2]).to.equal("challenge-2.sig.nonce");
  });

  it("retries when a result indicates a CAPTCHA failure", async () => {
    const { run } = renderHarness();
    const tokens: Array<string | undefined> = [];
    let result: { error: string | null } | undefined;
    await rtl.act(async () => {
      result = await run(
        (token) => {
          tokens.push(token);
          return Promise.resolve({
            error: token ? null : captchaInvalidMessage,
          });
        },
        (r) => isCaptchaErrorMessage(r.error),
      );
    });

    expect(result).to.deep.equal({ error: null });
    expect(tokens).to.deep.equal([undefined, "challenge-1.sig.nonce"]);
  });

  it("stops after the max number of solves and reports an error", async () => {
    const { run, statusEl, solved } = renderHarness();
    let attempts = 0;
    let result: { error: string } | undefined;
    await rtl.act(async () => {
      result = await run(
        () => {
          attempts += 1;
          return Promise.resolve({ error: captchaRequiredMessage });
        },
        (r) => isCaptchaErrorMessage(r.error),
      );
    });

    expect(result).to.deep.equal({ error: captchaRequiredMessage });
    expect(solved).to.have.length(mod.maxCaptchaSolvesPerRun);
    expect(attempts).to.equal(mod.maxCaptchaSolvesPerRun + 1);
    expect(statusEl().textContent).to.contain("安全验证失败，请重试。");

    // Thrown CAPTCHA errors are rethrown once solves are exhausted.
    let err: unknown;
    await rtl.act(async () => {
      try {
        await run(() => Promise.reject(new Error(captchaRequiredMessage)));
      } catch (e) {
        err = e;
      }
    });
    expect((err as Error).message).to.equal(captchaRequiredMessage);
  });

  it("does not retry non-CAPTCHA errors", async () => {
    const { run, statusEl, challengeInputs } = renderHarness();
    let err: unknown;
    await rtl.act(async () => {
      try {
        await run(() => Promise.reject(new Error("密码错误")));
      } catch (e) {
        err = e;
      }
    });
    expect((err as Error).message).to.equal("密码错误");
    expect(challengeInputs).to.have.length(0);
    expect(statusEl().textContent).to.equal("");
  });

  it("reports an error when the challenge cannot be fetched", async () => {
    const { run, statusEl } = renderHarness({
      createChallenge: () => Promise.reject(new Error("network down")),
    });
    let err: unknown;
    await rtl.act(async () => {
      try {
        await run((token) =>
          token
            ? Promise.resolve("ok")
            : Promise.reject(new Error(captchaRequiredMessage)),
        );
      } catch (e) {
        err = e;
      }
    });
    expect((err as Error).message).to.equal("network down");
    expect(statusEl().textContent).to.contain("安全验证失败，请重试。");
  });

  it("shows a busy live region while solving", async () => {
    const pendingSolve = deferred<string>();
    const { run, statusEl } = renderHarness({
      solveFn: () => pendingSolve.promise,
    });

    const running = run((token) =>
      token
        ? Promise.resolve("ok")
        : Promise.reject(new Error(captchaRequiredMessage)),
    );
    await rtl.waitFor(() => {
      expect(statusEl().getAttribute("aria-busy")).to.equal("true");
    });
    expect(statusEl().textContent).to.contain("正在进行安全验证...");
    expect(statusEl().style.position).to.equal("");

    let result = "";
    await rtl.act(async () => {
      pendingSolve.resolve("solved-token");
      result = await running;
    });
    expect(result).to.equal("ok");
    expect(statusEl().getAttribute("aria-busy")).to.equal("false");
    expect(statusEl().textContent).to.equal("");
  });

  it("solves real Proof-of-Work challenges by default", async () => {
    const { run } = renderHarness({ solveFn: solveCaptchaChallenge });
    const tokens: Array<string | undefined> = [];
    await rtl.act(async () => {
      await run((token) => {
        tokens.push(token);
        return token
          ? Promise.resolve("ok")
          : Promise.reject(new Error(captchaRequiredMessage));
      });
    });
    const token = tokens[1];
    expect(token?.startsWith("challenge-1.sig.")).to.equal(true);
    const nonce = token!.split(".").pop()!;
    expect(
      verifyProofOfWork(
        sampleChallenge.salt,
        nonce,
        sampleChallenge.difficulty,
      ),
    ).to.equal(true);
  });
});
