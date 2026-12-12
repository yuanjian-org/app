import {
  ArrowForwardIcon,
  CheckCircleIcon,
  RepeatIcon,
  WarningIcon,
} from "@chakra-ui/icons";
import { Box, Flex, HStack, IconButton, Spinner, Text } from "@chakra-ui/react";
import React, { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "next-i18next/pages";
import trpc from "../trpc";
import { IdType } from "shared/IdType";
import {
  CaptchaChallenge,
  CaptchaScope,
  solveCaptchaChallenge,
} from "shared/captcha";
import T from "./T";

export type AdaptiveCaptchaController = {
  required: boolean;
  challenge: CaptchaChallenge | null;
  captchaToken: string | undefined;
  resetKey: number;
  setCaptchaToken: (token: string | undefined) => void;
  requestFreshChallenge: () => Promise<CaptchaChallenge>;
  refreshStatus: () => Promise<void>;
  forceRequire: () => Promise<void>;
  clearAfterSuccess: () => void;
};

export function useAdaptiveCaptcha({
  scope,
  idType,
  id,
  isIdValid,
  enabled = true,
}: {
  scope: CaptchaScope;
  idType: IdType;
  id: string;
  isIdValid: boolean;
  enabled?: boolean;
}): AdaptiveCaptchaController {
  const [required, setRequired] = useState(false);
  const [challenge, setChallenge] = useState<CaptchaChallenge | null>(null);
  const [captchaToken, setCaptchaToken] = useState<string | undefined>();
  const [resetKey, setResetKey] = useState(0);

  const latestQueryId = useRef(0);
  const targetId = isIdValid ? id.trim() : null;

  const fetchStatus = useCallback(
    async (forceResetToken: boolean) => {
      const reqId = ++latestQueryId.current;
      if (forceResetToken) {
        setCaptchaToken(undefined);
      }
      try {
        const status = await trpc.captcha.getStatus.query({
          scope,
          idType,
          id: targetId,
        });
        if (reqId !== latestQueryId.current) {
          return;
        }
        setRequired(status.required);
        if (!status.required) {
          setChallenge(null);
          setCaptchaToken(undefined);
        } else if (forceResetToken) {
          setChallenge(status.challenge);
          setResetKey((k) => k + 1);
        } else {
          setChallenge((prev) => prev ?? status.challenge);
        }
      } catch {
        // Ignore transient network lookup errors on passive status checks;
        // server-side enforcement remains authoritative.
      }
    },
    [scope, idType, targetId],
  );

  useEffect(() => {
    if (!enabled) {
      return;
    }
    const timer = setTimeout(() => {
      void fetchStatus(false);
    }, 200);
    return () => clearTimeout(timer);
  }, [enabled, fetchStatus]);

  const requestFreshChallenge =
    useCallback(async (): Promise<CaptchaChallenge> => {
      setCaptchaToken(undefined);
      const next = await trpc.captcha.createChallenge.mutate({
        scope,
        idType,
        id: targetId,
      });
      setChallenge(next);
      return next;
    }, [scope, idType, targetId]);

  const refreshStatus = useCallback(async () => {
    await fetchStatus(true);
  }, [fetchStatus]);

  const forceRequire = useCallback(async () => {
    setRequired(true);
    setCaptchaToken(undefined);
    try {
      const next = await trpc.captcha.createChallenge.mutate({
        scope,
        idType,
        id: targetId,
      });
      setChallenge(next);
    } catch {
      setChallenge(null);
    }
    setResetKey((k) => k + 1);
  }, [scope, idType, targetId]);

  const clearAfterSuccess = useCallback(() => {
    setRequired(false);
    setChallenge(null);
    setCaptchaToken(undefined);
  }, []);

  return {
    required,
    challenge,
    captchaToken,
    resetKey,
    setCaptchaToken,
    requestFreshChallenge,
    refreshStatus,
    forceRequire,
    clearAfterSuccess,
  };
}

export type LoginCaptchaProps = {
  required: boolean;
  challenge: CaptchaChallenge | null;
  resetKey?: number;
  onVerified: (captchaToken: string | undefined) => void;
  requestFreshChallenge: () => Promise<CaptchaChallenge>;
  solveFn?: typeof solveCaptchaChallenge;
};

type WidgetStatus = "idle" | "solving" | "verified" | "error";

const thumbWidthPx = 38;
const trackHeightPx = 42;
const slideThresholdRatio = 0.6;

/**
 * Low-friction human verification control. Supports both a single click/tap
 * (or keyboard Enter/Space) and a smooth drag-to-slide gesture while solving a
 * server-signed SHA-256 Proof-of-Work challenge in the background.
 */
export default function LoginCaptcha({
  required,
  challenge,
  resetKey = 0,
  onVerified,
  requestFreshChallenge,
  solveFn = solveCaptchaChallenge,
}: LoginCaptchaProps) {
  const { t } = useTranslation("common");
  const [status, setStatus] = useState<WidgetStatus>("idle");
  const [honeypot, setHoneypot] = useState("");
  const [dragOffsetPx, setDragOffsetPx] = useState(0);

  const trackRef = useRef<HTMLDivElement | null>(null);
  const dragStateRef = useRef<{
    active: boolean;
    startX: number;
    maxOffset: number;
    moved: boolean;
  }>({
    active: false,
    startX: 0,
    maxOffset: 0,
    moved: false,
  });
  const abortSolveRef = useRef(false);
  const activeRunIdRef = useRef(0);

  useEffect(() => {
    abortSolveRef.current = true;
    activeRunIdRef.current += 1;
    setStatus("idle");
    setDragOffsetPx(0);
  }, [resetKey, required]);

  useEffect(() => {
    return () => {
      abortSolveRef.current = true;
    };
  }, []);

  const triggerVerify = useCallback(
    async (forceRefreshChallenge: boolean = false) => {
      if (status === "solving") {
        return;
      }
      // Honeypot filled by automated form-filler bots.
      if (honeypot.length > 0) {
        return;
      }

      const runId = ++activeRunIdRef.current;
      abortSolveRef.current = false;
      setStatus("solving");
      onVerified(undefined);

      try {
        let activeChallenge = challenge;
        if (
          forceRefreshChallenge ||
          !activeChallenge ||
          Date.now() >= activeChallenge.expiresAt - 5000
        ) {
          activeChallenge = await requestFreshChallenge();
        }
        if (runId !== activeRunIdRef.current) {
          return;
        }

        const solution = await solveFn(activeChallenge, {
          shouldAbort: () =>
            abortSolveRef.current || runId !== activeRunIdRef.current,
        });
        if (runId !== activeRunIdRef.current) {
          return;
        }

        setStatus("verified");
        setDragOffsetPx(0);
        onVerified(solution);
      } catch {
        if (runId !== activeRunIdRef.current) {
          return;
        }
        setStatus("error");
        setDragOffsetPx(0);
        onVerified(undefined);
      }
    },
    [challenge, honeypot, onVerified, requestFreshChallenge, solveFn, status],
  );

  // Automatically expire solved token in the UI before its server TTL elapses.
  useEffect(() => {
    if (status !== "verified" || !challenge) {
      return;
    }
    const remainingMs = Math.max(0, challenge.expiresAt - Date.now() - 2000);
    const timer = setTimeout(() => {
      setStatus("idle");
      onVerified(undefined);
    }, remainingMs);
    return () => clearTimeout(timer);
  }, [status, challenge, onVerified]);

  if (!required) {
    return null;
  }

  const handlePointerDown = (ev: React.PointerEvent<HTMLDivElement>) => {
    if (status === "solving" || status === "verified") {
      return;
    }
    const trackWidth = trackRef.current?.getBoundingClientRect().width ?? 300;
    const maxOffset = Math.max(40, trackWidth - thumbWidthPx - 8);
    dragStateRef.current = {
      active: true,
      startX: ev.clientX,
      maxOffset,
      moved: false,
    };
    if (typeof ev.currentTarget.setPointerCapture === "function") {
      try {
        ev.currentTarget.setPointerCapture(ev.pointerId);
      } catch {
        // Ignore in synthetic test environments without pointer capture.
      }
    }
  };

  const handlePointerMove = (ev: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragStateRef.current;
    if (!drag.active || status !== "idle") {
      return;
    }
    const delta = ev.clientX - drag.startX;
    if (Math.abs(delta) > 6) {
      drag.moved = true;
    }
    const clamped = Math.min(Math.max(0, delta), drag.maxOffset);
    setDragOffsetPx(clamped);
    if (clamped >= drag.maxOffset * slideThresholdRatio) {
      drag.active = false;
      void triggerVerify(false);
    }
  };

  const handlePointerUp = () => {
    const drag = dragStateRef.current;
    if (!drag.active) {
      return;
    }
    drag.active = false;
    setDragOffsetPx(0);
    // Low-friction fallback: any intentional tap or partial slide triggers PoW
    // verification rather than forcing pixel-accurate dragging.
    if (status === "idle" || status === "error") {
      void triggerVerify(status === "error");
    }
  };

  const handleClick = () => {
    if (status === "idle") {
      void triggerVerify(false);
    } else if (status === "error") {
      void triggerVerify(true);
    }
  };

  const handleKeyDown = (ev: React.KeyboardEvent<HTMLDivElement>) => {
    if (ev.key === "Enter" || ev.key === " ") {
      ev.preventDefault();
      if (status === "idle") {
        void triggerVerify(false);
      } else if (status === "error") {
        void triggerVerify(true);
      }
    }
  };

  return (
    <Box w="full" position="relative">
      <input
        type="text"
        name="captcha_hp_field"
        tabIndex={-1}
        autoComplete="off"
        aria-hidden="true"
        value={honeypot}
        onChange={(ev) => setHoneypot(ev.target.value)}
        style={{
          position: "absolute",
          opacity: 0,
          height: 0,
          width: 0,
          pointerEvents: "none",
        }}
      />

      {status === "verified" ? (
        <Flex
          w="full"
          h={`${trackHeightPx}px`}
          px={3}
          align="center"
          justify="space-between"
          borderWidth="1px"
          borderRadius="md"
          borderColor="green.300"
          bg="green.50"
          data-testid="login-captcha-verified"
        >
          <HStack spacing={2}>
            <CheckCircleIcon color="green.500" />
            <Text fontSize="sm" color="green.700" fontWeight="medium">
              <T>安全验证已通过</T>
            </Text>
          </HStack>
          <IconButton
            aria-label={t("重新验证")}
            icon={<RepeatIcon />}
            size="xs"
            variant="ghost"
            colorScheme="green"
            onClick={() => {
              void triggerVerify(true);
            }}
          />
        </Flex>
      ) : status === "solving" ? (
        <Flex
          w="full"
          h={`${trackHeightPx}px`}
          px={3}
          align="center"
          justify="center"
          borderWidth="1px"
          borderRadius="md"
          borderColor="blue.200"
          bg="blue.50"
          data-testid="login-captcha-solving"
        >
          <HStack spacing={2}>
            <Spinner size="sm" color="blue.500" />
            <Text fontSize="sm" color="blue.700">
              <T>正在进行安全验证...</T>
            </Text>
          </HStack>
        </Flex>
      ) : (
        <Flex
          ref={trackRef}
          role="button"
          tabIndex={0}
          aria-label={t("点击或滑动完成安全验证")}
          data-testid="login-captcha-trigger"
          w="full"
          h={`${trackHeightPx}px`}
          px={1}
          align="center"
          position="relative"
          overflow="hidden"
          userSelect="none"
          cursor="pointer"
          borderWidth="1px"
          borderRadius="md"
          borderColor={status === "error" ? "red.300" : "gray.200"}
          bg={status === "error" ? "red.50" : "gray.50"}
          _hover={{
            borderColor: status === "error" ? "red.400" : "blue.300",
          }}
          onClick={handleClick}
          onKeyDown={handleKeyDown}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
        >
          {dragOffsetPx > 0 && (
            <Box
              position="absolute"
              left={0}
              top={0}
              bottom={0}
              w={`${dragOffsetPx + thumbWidthPx / 2}px`}
              bg="blue.100"
              pointerEvents="none"
            />
          )}

          <Flex
            w={`${thumbWidthPx}px`}
            h={`${trackHeightPx - 8}px`}
            align="center"
            justify="center"
            borderRadius="sm"
            borderWidth="1px"
            borderColor={status === "error" ? "red.300" : "gray.300"}
            bg="white"
            boxShadow="xs"
            zIndex={1}
            style={{ transform: `translateX(${dragOffsetPx}px)` }}
          >
            {status === "error" ? (
              <WarningIcon color="red.500" boxSize={3.5} />
            ) : (
              <ArrowForwardIcon color="gray.600" boxSize={4} />
            )}
          </Flex>

          <Flex flex={1} justify="center" pr={4} zIndex={1}>
            <Text
              fontSize="sm"
              color={status === "error" ? "red.600" : "gray.600"}
            >
              {status === "error" ? (
                <T>安全验证加载失败，点击重试</T>
              ) : (
                <T>点击或滑动完成安全验证</T>
              )}
            </Text>
          </Flex>
        </Flex>
      )}
    </Box>
  );
}
