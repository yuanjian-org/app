import { WarningIcon } from "@chakra-ui/icons";
import { Box, HStack, Spinner, Text } from "@chakra-ui/react";
import React, { useCallback, useRef, useState } from "react";
import trpc from "../trpc";
import { IdType } from "shared/IdType";
import {
  CaptchaChallenge,
  CaptchaScope,
  isCaptchaErrorMessage,
  maxTargetIdLength,
  solveCaptchaChallenge,
} from "shared/captcha";
import T from "./T";

export type CaptchaSolveStatus = "idle" | "solving" | "error";

export type CreateCaptchaChallenge = (input: {
  scope: CaptchaScope;
  idType: IdType | null;
  id: string | null;
}) => Promise<CaptchaChallenge>;

const defaultCreateChallenge: CreateCaptchaChallenge = (input) =>
  trpc.captcha.createChallenge.mutate(input);

/**
 * Max CAPTCHA solves per submission. The second solve covers the rare case
 * where the required difficulty rises between issuing and submitting.
 */
export const maxCaptchaSolvesPerRun = 2;

export type AdaptiveCaptcha = {
  status: CaptchaSolveStatus;
  /**
   * Runs `attempt`, passing a solved CAPTCHA token when one is needed. The
   * first attempt goes without a token (keeping first-try logins free of any
   * CAPTCHA work) unless the server already demanded one in this session. If
   * the server responds that CAPTCHA is required or invalid, either by
   * throwing or via a result matched by `isCaptchaResult`, a fresh
   * Proof-of-Work challenge is solved automatically and the attempt retried.
   */
  run: <R>(
    attempt: (captchaToken: string | undefined) => Promise<R>,
    isCaptchaResult?: (result: R) => boolean,
  ) => Promise<R>;
};

type AttemptOutcome<R> =
  | { threw: false; result: R; isCaptchaFailure: boolean }
  | { threw: true; error: unknown; isCaptchaFailure: boolean };

/**
 * Adaptive, low-friction CAPTCHA. Humans never interact with it: when the
 * server requires CAPTCHA, a server-signed SHA-256 Proof-of-Work challenge is
 * solved in the background on submit, and <LoginCaptcha /> only reports
 * progress.
 */
export function useAdaptiveCaptcha({
  scope,
  idType,
  id,
  createChallenge = defaultCreateChallenge,
  solveFn = solveCaptchaChallenge,
}: {
  scope: CaptchaScope;
  idType: IdType;
  id: string;
  createChallenge?: CreateCaptchaChallenge;
  solveFn?: typeof solveCaptchaChallenge;
}): AdaptiveCaptcha {
  const [status, setStatus] = useState<CaptchaSolveStatus>("idle");

  // Once the server has demanded CAPTCHA, solve upfront on later submissions
  // to skip a wasted round trip.
  const knownRequiredRef = useRef(false);

  const latestInputRef = useRef({ scope, idType, id });
  latestInputRef.current = { scope, idType, id };

  const solve = useCallback(async (): Promise<string> => {
    const input = latestInputRef.current;
    const trimmedId = input.id.trim();
    setStatus("solving");
    try {
      const challenge = await createChallenge({
        scope: input.scope,
        idType: input.idType,
        id:
          trimmedId && trimmedId.length <= maxTargetIdLength ? trimmedId : null,
      });
      const token = await solveFn(challenge);
      setStatus("idle");
      return token;
    } catch (err) {
      setStatus("error");
      throw err;
    }
  }, [createChallenge, solveFn]);

  const run = useCallback(
    async <R,>(
      attempt: (captchaToken: string | undefined) => Promise<R>,
      isCaptchaResult?: (result: R) => boolean,
    ): Promise<R> => {
      let solves = 0;
      let token: string | undefined;
      setStatus("idle");
      if (knownRequiredRef.current) {
        solves += 1;
        token = await solve();
      }

      while (true) {
        let outcome: AttemptOutcome<R>;
        try {
          const result = await attempt(token);
          outcome = {
            threw: false,
            result,
            isCaptchaFailure: isCaptchaResult?.(result) ?? false,
          };
        } catch (error) {
          outcome = {
            threw: true,
            error,
            isCaptchaFailure: isCaptchaErrorMessage(
              error instanceof Error ? error.message : undefined,
            ),
          };
        }

        if (outcome.isCaptchaFailure) {
          knownRequiredRef.current = true;
        }
        if (!outcome.isCaptchaFailure || solves >= maxCaptchaSolvesPerRun) {
          if (outcome.isCaptchaFailure) {
            setStatus("error");
          }
          if (outcome.threw) {
            throw outcome.error;
          }
          return outcome.result;
        }

        solves += 1;
        token = await solve();
      }
    },
    [solve],
  );

  return { status, run };
}

// Keeps the live region mounted (so screen readers announce changes) without
// taking up layout space while idle.
const visuallyHidden: React.CSSProperties = {
  position: "absolute",
  width: "1px",
  height: "1px",
  margin: "-1px",
  padding: 0,
  overflow: "hidden",
  clip: "rect(0, 0, 0, 0)",
  whiteSpace: "nowrap",
  border: 0,
};

/**
 * Passive status indicator for useAdaptiveCaptcha(). It has no interactive
 * elements, so keyboard focus never moves, and progress is announced through
 * a polite live region.
 */
export default function LoginCaptcha({
  status,
}: {
  status: CaptchaSolveStatus;
}) {
  return (
    <Box
      w="full"
      role="status"
      aria-live="polite"
      aria-busy={status === "solving"}
      data-testid="login-captcha-status"
      style={status === "idle" ? visuallyHidden : undefined}
    >
      {status === "solving" ? (
        <HStack spacing={2}>
          <Spinner size="sm" color="gray.500" />
          <Text fontSize="sm" color="gray.600">
            <T>正在进行安全验证...</T>
          </Text>
        </HStack>
      ) : status === "error" ? (
        <HStack spacing={2}>
          <WarningIcon color="red.500" />
          <Text fontSize="sm" color="red.600">
            <T>安全验证失败，请重试。</T>
          </Text>
        </HStack>
      ) : null}
    </Box>
  );
}
