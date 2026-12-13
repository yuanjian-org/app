import crypto from "crypto";
import type { IncomingMessage } from "http";
import { LRUCache } from "lru-cache";
import { z } from "zod";
import { generalBadRequestError } from "./errors";
import { decryptPayload, encryptPayload } from "./oauth2/utils";
import {
  proberBypassHeaderName,
  SliderCaptchaAttempt,
  SliderCaptchaChallengeOutput,
  SliderPoint,
  zSliderCaptchaAttempt,
} from "../shared/SliderCaptcha";

export const sliderCaptchaRequiredMessage = "请先完成滑块验证。";
export const sliderCaptchaFailedMessage = "滑块验证未通过，请重试。";

const challengeTtlMs = 5 * 60 * 1000;
export const sliderCaptchaPassTtlMs = 2 * 60 * 1000;
const minServerElapsedMs = 120;
const minDragDurationMs = 120;
const maxDragDurationMs = 30 * 1000;

const zChallengePayload = z.object({
  type: z.literal("slider_captcha_challenge"),
  jti: z.string().uuid(),
  iatMs: z.number(),
  expMs: z.number(),
});

const zPassPayload = z.object({
  type: z.literal("slider_captcha_pass"),
  jti: z.string().uuid(),
  expMs: z.number(),
});

const usedChallengeJtis = new LRUCache<string, true>({
  max: 50000,
  ttl: challengeTtlMs,
});

const usedPassJtis = new LRUCache<string, true>({
  max: 50000,
  ttl: sliderCaptchaPassTtlMs,
});

export function clearSliderCaptchaCachesForTest(): void {
  usedChallengeJtis.clear();
  usedPassJtis.clear();
}

export function isValidProberBypass(req?: IncomingMessage): boolean {
  const expected = process.env.PROBER_BYPASS_SECRET;
  if (!expected || !req) {
    return false;
  }
  const rawHeader = req.headers[proberBypassHeaderName];
  const candidate = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
  if (!candidate) {
    return false;
  }
  const candidateBuf = Buffer.from(candidate);
  const expectedBuf = Buffer.from(expected);
  return (
    candidateBuf.length === expectedBuf.length &&
    crypto.timingSafeEqual(candidateBuf, expectedBuf)
  );
}

export async function mintSliderCaptchaPassToken(
  nowMs: number = Date.now(),
): Promise<string> {
  return await encryptPayload({
    type: "slider_captcha_pass",
    jti: crypto.randomUUID(),
    expMs: nowMs + sliderCaptchaPassTtlMs,
  });
}

export async function createSliderCaptchaChallenge(
  req?: IncomingMessage,
  nowMs: number = Date.now(),
): Promise<SliderCaptchaChallengeOutput> {
  const challengeToken = await encryptPayload({
    type: "slider_captcha_challenge",
    jti: crypto.randomUUID(),
    iatMs: nowMs,
    expMs: nowMs + challengeTtlMs,
  });
  const bypassPassToken = isValidProberBypass(req)
    ? await mintSliderCaptchaPassToken(nowMs)
    : null;
  return { challengeToken, bypassPassToken };
}

function isHumanLikeTrajectory(
  points: SliderPoint[],
  maxOffset: number,
): boolean {
  const first = points[0];
  const last = points[points.length - 1];
  if (first.x !== 0 || first.t !== 0) {
    return false;
  }
  if (last.t < minDragDurationMs || last.t > maxDragDurationMs) {
    return false;
  }
  if (last.x < maxOffset * 0.96 || last.x > maxOffset + 2) {
    return false;
  }

  let positiveSteps = 0;
  for (let i = 1; i < points.length; i++) {
    const prev = points[i - 1];
    const curr = points[i];
    if (curr.t < prev.t) {
      return false;
    }
    if (curr.x < -2 || curr.x > maxOffset + 2) {
      return false;
    }
    const dx = curr.x - prev.x;
    // Reject single-frame teleport jumps or huge backward snaps.
    if (dx > maxOffset * 0.65 || dx < -maxOffset * 0.35) {
      return false;
    }
    if (dx > 0) {
      positiveSteps += 1;
    }
  }
  return positiveSteps >= 4;
}

export async function verifySliderCaptchaAttempt(
  rawAttempt: SliderCaptchaAttempt,
  nowMs: number = Date.now(),
): Promise<string> {
  const parsedAttempt = zSliderCaptchaAttempt.safeParse(rawAttempt);
  if (!parsedAttempt.success) {
    throw generalBadRequestError(sliderCaptchaFailedMessage);
  }
  const { challengeToken, maxOffset, points } = parsedAttempt.data;

  let rawPayload: unknown;
  try {
    rawPayload = await decryptPayload(challengeToken);
  } catch {
    throw generalBadRequestError(sliderCaptchaFailedMessage);
  }

  const parsedChallenge = zChallengePayload.safeParse(rawPayload);
  if (!parsedChallenge.success) {
    throw generalBadRequestError(sliderCaptchaFailedMessage);
  }
  const challenge = parsedChallenge.data;

  // Always burn the challenge JTI on first use so trajectories cannot be
  // brute-forced against a single challenge.
  if (usedChallengeJtis.has(challenge.jti)) {
    throw generalBadRequestError(sliderCaptchaFailedMessage);
  }
  usedChallengeJtis.set(challenge.jti, true);

  if (
    nowMs > challenge.expMs ||
    nowMs - challenge.iatMs < minServerElapsedMs ||
    !isHumanLikeTrajectory(points, maxOffset)
  ) {
    throw generalBadRequestError(sliderCaptchaFailedMessage);
  }

  return await mintSliderCaptchaPassToken(nowMs);
}

export async function consumeSliderCaptchaPassToken(
  token: unknown,
  nowMs: number = Date.now(),
): Promise<boolean> {
  if (typeof token !== "string" || token.length === 0 || token.length > 2048) {
    return false;
  }
  let rawPayload: unknown;
  try {
    rawPayload = await decryptPayload(token);
  } catch {
    return false;
  }
  const parsed = zPassPayload.safeParse(rawPayload);
  if (!parsed.success) {
    return false;
  }
  const pass = parsed.data;
  if (nowMs > pass.expMs || usedPassJtis.has(pass.jti)) {
    return false;
  }
  usedPassJtis.set(pass.jti, true);
  return true;
}

export async function requireSliderCaptchaPassToken(
  token: unknown,
  nowMs: number = Date.now(),
): Promise<void> {
  if (!(await consumeSliderCaptchaPassToken(token, nowMs))) {
    throw generalBadRequestError(sliderCaptchaRequiredMessage);
  }
}
