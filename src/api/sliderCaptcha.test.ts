import { expect } from "chai";
import type { IncomingMessage } from "http";
import { TRPCError } from "@trpc/server";
import {
  clearSliderCaptchaCachesForTest,
  consumeSliderCaptchaPassToken,
  createSliderCaptchaChallenge,
  requireSliderCaptchaPassToken,
  sliderCaptchaPassTtlMs,
  verifySliderCaptchaAttempt,
} from "./sliderCaptcha";
import { proberBypassHeaderName, SliderPoint } from "../shared/SliderCaptcha";

function humanPoints(maxOffset: number, durationMs = 360): SliderPoint[] {
  const steps = 12;
  const pts: SliderPoint[] = [{ x: 0, y: 0, t: 0 }];
  for (let i = 1; i <= steps; i++) {
    const ratio = i / steps;
    // Slight ease-out curve
    const eased = 1 - Math.pow(1 - ratio, 2);
    pts.push({
      x: Math.round(maxOffset * eased),
      y: i % 2 === 0 ? 1 : 0,
      t: Math.round(durationMs * ratio),
    });
  }
  return pts;
}

describe("sliderCaptcha", () => {
  let savedNextAuthSecret: string | undefined;
  let savedBypassSecret: string | undefined;

  beforeEach(() => {
    savedNextAuthSecret = process.env.NEXTAUTH_SECRET;
    savedBypassSecret = process.env.PROBER_BYPASS_SECRET;
    process.env.NEXTAUTH_SECRET = "test-slider-captcha-secret-123456";
    delete process.env.PROBER_BYPASS_SECRET;
    clearSliderCaptchaCachesForTest();
  });

  afterEach(() => {
    if (savedNextAuthSecret === undefined) {
      delete process.env.NEXTAUTH_SECRET;
    } else {
      process.env.NEXTAUTH_SECRET = savedNextAuthSecret;
    }
    if (savedBypassSecret === undefined) {
      delete process.env.PROBER_BYPASS_SECRET;
    } else {
      process.env.PROBER_BYPASS_SECRET = savedBypassSecret;
    }
    clearSliderCaptchaCachesForTest();
  });

  it("verifies human trajectory and enforces single-use tokens", async () => {
    const t0 = 1_700_000_000_000;
    const { challengeToken, bypassPassToken } =
      await createSliderCaptchaChallenge(undefined, t0);
    expect(bypassPassToken).to.equal(null);

    // Challenge token cannot be confused with a pass token.
    expect(
      await consumeSliderCaptchaPassToken(challengeToken, t0 + 400),
    ).to.equal(false);

    const passToken = await verifySliderCaptchaAttempt(
      {
        challengeToken,
        maxOffset: 260,
        points: humanPoints(260, 380),
      },
      t0 + 450,
    );

    // Replaying the same challenge must fail.
    let replayErr: unknown;
    try {
      await verifySliderCaptchaAttempt(
        {
          challengeToken,
          maxOffset: 260,
          points: humanPoints(260, 380),
        },
        t0 + 900,
      );
    } catch (err) {
      replayErr = err;
    }
    expect(replayErr).to.be.instanceOf(TRPCError);

    // Pass token succeeds once, then rejects replay.
    await requireSliderCaptchaPassToken(passToken, t0 + 500);
    expect(await consumeSliderCaptchaPassToken(passToken, t0 + 600)).to.equal(
      false,
    );
  });

  it("rejects robotic jumps, instant drags, and expired tokens", async () => {
    const t0 = 1_700_000_000_000;

    // 1. Single teleport jump (> 65% of maxOffset in one step) burns challenge.
    const c1 = await createSliderCaptchaChallenge(undefined, t0);
    let jumpErr: unknown;
    try {
      await verifySliderCaptchaAttempt(
        {
          challengeToken: c1.challengeToken,
          maxOffset: 260,
          points: [
            { x: 0, y: 0, t: 0 },
            { x: 2, y: 0, t: 40 },
            { x: 4, y: 0, t: 80 },
            { x: 6, y: 0, t: 120 },
            { x: 260, y: 0, t: 300 },
          ],
        },
        t0 + 400,
      );
    } catch (err) {
      jumpErr = err;
    }
    expect(jumpErr).to.be.instanceOf(TRPCError);

    // Same challenge cannot be retried after a failed attempt.
    let retryErr: unknown;
    try {
      await verifySliderCaptchaAttempt(
        {
          challengeToken: c1.challengeToken,
          maxOffset: 260,
          points: humanPoints(260, 350),
        },
        t0 + 800,
      );
    } catch (err) {
      retryErr = err;
    }
    expect(retryErr).to.be.instanceOf(TRPCError);

    // 2. Server elapsed time too short (< 120ms).
    const c2 = await createSliderCaptchaChallenge(undefined, t0);
    let fastErr: unknown;
    try {
      await verifySliderCaptchaAttempt(
        {
          challengeToken: c2.challengeToken,
          maxOffset: 260,
          points: humanPoints(260, 300),
        },
        t0 + 50,
      );
    } catch (err) {
      fastErr = err;
    }
    expect(fastErr).to.be.instanceOf(TRPCError);

    // 3. Expired pass token is rejected.
    const c3 = await createSliderCaptchaChallenge(undefined, t0);
    const passToken = await verifySliderCaptchaAttempt(
      {
        challengeToken: c3.challengeToken,
        maxOffset: 260,
        points: humanPoints(260, 350),
      },
      t0 + 400,
    );
    expect(
      await consumeSliderCaptchaPassToken(
        passToken,
        t0 + 400 + sliderCaptchaPassTtlMs + 1,
      ),
    ).to.equal(false);
  });

  it("mints bypass token only when PROBER_BYPASS_SECRET matches", async () => {
    const reqWithHeader = (val?: string) =>
      ({
        headers: val ? { [proberBypassHeaderName]: val } : {},
      }) as IncomingMessage;

    // Disabled when env var is unset.
    const unsetRes = await createSliderCaptchaChallenge(
      reqWithHeader("secret-123"),
    );
    expect(unsetRes.bypassPassToken).to.equal(null);

    process.env.PROBER_BYPASS_SECRET = "secret-123";
    const wrongRes = await createSliderCaptchaChallenge(reqWithHeader("wrong"));
    expect(wrongRes.bypassPassToken).to.equal(null);

    const matchRes = await createSliderCaptchaChallenge(
      reqWithHeader("secret-123"),
    );
    expect(matchRes.bypassPassToken).to.be.a("string");
    expect(
      await consumeSliderCaptchaPassToken(matchRes.bypassPassToken),
    ).to.equal(true);
    // Bypass pass token is still single-use.
    expect(
      await consumeSliderCaptchaPassToken(matchRes.bypassPassToken),
    ).to.equal(false);
  });
});
