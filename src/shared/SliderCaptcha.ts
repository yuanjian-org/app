import { z } from "zod";

export const sliderCaptchaErrorCode = "SliderCaptchaInvalid";
export const proberBypassHeaderName = "x-prober-bypass-secret";

export const zSliderPoint = z.object({
  x: z.number().finite(),
  y: z.number().finite(),
  t: z.number().finite(),
});
export type SliderPoint = z.infer<typeof zSliderPoint>;

export const zSliderCaptchaAttempt = z.object({
  challengeToken: z.string().min(1).max(2048),
  maxOffset: z.number().min(80).max(1200),
  points: z.array(zSliderPoint).min(5).max(300),
});
export type SliderCaptchaAttempt = z.infer<typeof zSliderCaptchaAttempt>;

// Note: API output schemas use .nullable() rather than .optional() per
// docs/CodingStyle.md.
export const zSliderCaptchaChallengeOutput = z.object({
  challengeToken: z.string(),
  bypassPassToken: z.string().nullable(),
});
export type SliderCaptchaChallengeOutput = z.infer<
  typeof zSliderCaptchaChallengeOutput
>;

export const zSliderCaptchaVerifyOutput = z.object({
  captchaToken: z.string(),
});
export type SliderCaptchaVerifyOutput = z.infer<
  typeof zSliderCaptchaVerifyOutput
>;
