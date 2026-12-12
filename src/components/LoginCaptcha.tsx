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
  maxTargetIdLength,
  solveCaptchaChallenge,
} from "shared/captcha";
import T from "./T";

export type OnCaptchaVerified = (
  captchaToken: string | undefined,
  solvedChallenge?: CaptchaChallenge,
) => void;

export type AdaptiveCaptchaController = {
  required: boolean;
  challenge: CaptchaChallenge | null;
  captchaToken: string | undefined;
  resetKey: number;
  setCaptchaToken: OnCaptchaVerified;
  requestFreshChallenge: () => Promise<CaptchaChallenge>;
  refreshStatus: () => Promise<void>;
  forceRequire: () => Promise<void>;
  clearAfterSuccess: () => void;
};

const defaultQueryStatus: typeof trpc.captcha.getStatus.query = (input) =>
  trpc.captcha.getStatus.query(input);

const defaultCreateChallenge: typeof trpc.captcha.createChallenge.mutate = (
  input,
) => trpc.captcha.createChallenge.mutate(input);

type SolvedTokenMeta = {
  token: string;
  difficulty: number;
  expiresAt: number;
};

export function useAdaptiveCaptcha({
  scope,
  idType,
  id,
  isIdValid,
  enabled = true,
  queryStatus = defaultQueryStatus,
  createChallenge = defaultCreateChallenge,
}: {
  scope: CaptchaScope;
  idType: IdType;
  id: string;
  isIdValid: boolean;
  enabled?: boolean;
  queryStatus?: typeof trpc.captcha.getStatus.query;
  createChallenge?: typeof trpc.captcha.createChallenge.mutate;
}): AdaptiveCaptchaController {
  const [required, setRequired] = useState(false);
  const [challenge, setChallenge] = useState<CaptchaChallenge | null>(null);
  const [captchaToken, setCaptchaTokenState] = useState<string | undefined>();
  const [solvedExpiresAt, setSolvedExpiresAt] = useState<number | null>(null);
  const [resetKey, setResetKey] = useState(0);

  const trimmedId = id.trim();
  const targetId =
    isIdValid && trimmedId.length <= maxTargetIdLength ? trimmedId : null;
  const contextKey = `${scope}:${idType}:${targetId ?? ""}`;

  const contextKeyRef = useRef(contextKey);
  contextKeyRef.current = contextKey;

  const challengeRef = useRef<CaptchaChallenge | null>(null);
  const solvedMetaRef = useRef<SolvedTokenMeta | null>(null);
  const latestQueryId = useRef(0);

  const updateChallenge = useCallback((next: CaptchaChallenge | null) => {
    challengeRef.current = next;
    setChallenge(next);
  }, []);

  const clearSolvedToken = useCallback(() => {
    solvedMetaRef.current = null;
    setCaptchaTokenState(undefined);
    setSolvedExpiresAt(null);
  }, []);

  const setCaptchaToken: OnCaptchaVerified = useCallback(
    (nextToken, solvedChallenge) => {
      if (!nextToken) {
        clearSolvedToken();
        return;
      }
      setCaptchaTokenState(nextToken);
      const active = solvedChallenge ?? challengeRef.current;
      if (solvedChallenge) {
        updateChallenge(solvedChallenge);
      }
      const expiresAt = active?.expiresAt ?? 0;
      solvedMetaRef.current = {
        token: nextToken,
        difficulty: active?.difficulty ?? 0,
        expiresAt,
      };
      setSolvedExpiresAt(expiresAt > 0 ? expiresAt : null);
    },
    [clearSolvedToken, updateChallenge],
  );

  // Expire solved token in the controller before server TTL elapses, even if
  // <LoginCaptcha /> is temporarily unmounted by its parent form.
  useEffect(() => {
    if (!captchaToken || solvedExpiresAt === null) {
      return;
    }
    const remainingMs = Math.max(0, solvedExpiresAt - Date.now() - 2000);
    const timer = setTimeout(() => {
      clearSolvedToken();
      setResetKey((k) => k + 1);
    }, remainingMs);
    return () => clearTimeout(timer);
  }, [captchaToken, clearSolvedToken, solvedExpiresAt]);

  const fetchStatus = useCallback(
    async (forceResetToken: boolean) => {
      const reqId = ++latestQueryId.current;
      if (forceResetToken) {
        clearSolvedToken();
      }
      try {
        const status = await queryStatus({
          scope,
          idType,
          id: targetId,
        });
        if (reqId !== latestQueryId.current) {
          return;
        }
        setRequired(status.required);
        if (!status.required) {
          updateChallenge(null);
          clearSolvedToken();
          return;
        }

        const now = Date.now();
        const requiredDifficulty = status.challenge?.difficulty ?? 0;
        const solved = solvedMetaRef.current;
        const hasValidSolvedToken =
          !forceResetToken &&
          solved !== null &&
          now < solved.expiresAt - 5000 &&
          solved.difficulty >= requiredDifficulty;

        if (hasValidSolvedToken) {
          return;
        }

        if (solved !== null) {
          clearSolvedToken();
          updateChallenge(status.challenge);
          setResetKey((k) => k + 1);
          return;
        }

        const prev = challengeRef.current;
        const shouldReplaceChallenge =
          forceResetToken ||
          !prev ||
          now >= prev.expiresAt - 5000 ||
          requiredDifficulty > prev.difficulty;

        if (shouldReplaceChallenge) {
          updateChallenge(status.challenge);
          if (
            forceResetToken ||
            (prev !== null && requiredDifficulty > prev.difficulty)
          ) {
            setResetKey((k) => k + 1);
          }
        }
      } catch {
        // Ignore transient network lookup errors on passive status checks;
        // server-side enforcement remains authoritative.
      }
    },
    [clearSolvedToken, queryStatus, scope, idType, targetId, updateChallenge],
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
      const startedContextKey = contextKeyRef.current;
      latestQueryId.current += 1;
      clearSolvedToken();
      const next = await createChallenge({
        scope,
        idType,
        id: targetId,
      });
      if (contextKeyRef.current === startedContextKey) {
        updateChallenge(next);
      }
      return next;
    }, [
      clearSolvedToken,
      createChallenge,
      scope,
      idType,
      targetId,
      updateChallenge,
    ]);

  const refreshStatus = useCallback(async () => {
    await fetchStatus(true);
  }, [fetchStatus]);

  const forceRequire = useCallback(async () => {
    const reqId = ++latestQueryId.current;
    setRequired(true);
    clearSolvedToken();
    try {
      const next = await createChallenge({
        scope,
        idType,
        id: targetId,
      });
      if (reqId !== latestQueryId.current) {
        return;
      }
      updateChallenge(next);
    } catch {
      if (reqId !== latestQueryId.current) {
        return;
      }
      updateChallenge(null);
    }
    setResetKey((k) => k + 1);
  }, [
    clearSolvedToken,
    createChallenge,
    scope,
    idType,
    targetId,
    updateChallenge,
  ]);

  const clearAfterSuccess = useCallback(() => {
    latestQueryId.current += 1;
    setRequired(false);
    updateChallenge(null);
    clearSolvedToken();
  }, [clearSolvedToken, updateChallenge]);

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
  isVerified?: boolean;
  resetKey?: number;
  onVerified: OnCaptchaVerified;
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
  isVerified,
  resetKey = 0,
  onVerified,
  requestFreshChallenge,
  solveFn = solveCaptchaChallenge,
}: LoginCaptchaProps) {
  const { t } = useTranslation("common");
  const [status, setStatus] = useState<WidgetStatus>(
    isVerified ? "verified" : "idle",
  );
  const [solvedExpiresAt, setSolvedExpiresAt] = useState<number | null>(null);
  const [honeypot, setHoneypot] = useState("");
  const [dragOffsetPx, setDragOffsetPx] = useState(0);

  const effectiveStatus: WidgetStatus =
    isVerified !== undefined
      ? status === "solving"
        ? "solving"
        : isVerified
          ? "verified"
          : status === "error"
            ? "error"
            : "idle"
      : status;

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
  const prevResetKeyRef = useRef(resetKey);

  useEffect(() => {
    if (!required || prevResetKeyRef.current !== resetKey) {
      prevResetKeyRef.current = resetKey;
      abortSolveRef.current = true;
      activeRunIdRef.current += 1;
      setStatus("idle");
      setSolvedExpiresAt(null);
      setDragOffsetPx(0);
    }
  }, [resetKey, required]);

  useEffect(() => {
    return () => {
      abortSolveRef.current = true;
    };
  }, []);

  const triggerVerify = useCallback(
    async (forceRefreshChallenge: boolean = false) => {
      if (effectiveStatus === "solving") {
        return;
      }
      // Honeypot filled by automated form-filler bots.
      if (honeypot.length > 0) {
        return;
      }

      const runId = ++activeRunIdRef.current;
      abortSolveRef.current = false;
      setStatus("solving");
      setSolvedExpiresAt(null);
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

        setSolvedExpiresAt(activeChallenge.expiresAt);
        setStatus("verified");
        setDragOffsetPx(0);
        onVerified(solution, activeChallenge);
      } catch {
        if (runId !== activeRunIdRef.current) {
          return;
        }
        setSolvedExpiresAt(null);
        setStatus("error");
        setDragOffsetPx(0);
        onVerified(undefined);
      }
    },
    [
      challenge,
      effectiveStatus,
      honeypot,
      onVerified,
      requestFreshChallenge,
      solveFn,
    ],
  );

  // Fallback TTL expiry for uncontrolled standalone <LoginCaptcha /> usage when
  // `isVerified` is not managed by `useAdaptiveCaptcha`.
  useEffect(() => {
    if (
      isVerified !== undefined ||
      status !== "verified" ||
      solvedExpiresAt === null
    ) {
      return;
    }
    const remainingMs = Math.max(0, solvedExpiresAt - Date.now() - 2000);
    const timer = setTimeout(() => {
      setStatus("idle");
      setSolvedExpiresAt(null);
      onVerified(undefined);
    }, remainingMs);
    return () => clearTimeout(timer);
  }, [isVerified, status, solvedExpiresAt, onVerified]);

  if (!required) {
    return null;
  }

  const handlePointerDown = (ev: React.PointerEvent<HTMLDivElement>) => {
    if (ev.pointerType === "mouse" && ev.button !== 0) {
      return;
    }
    if (effectiveStatus === "solving" || effectiveStatus === "verified") {
      return;
    }
    const rawWidth = trackRef.current?.getBoundingClientRect().width ?? 0;
    const trackWidth = rawWidth > 0 ? rawWidth : 300;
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
    if (!drag.active || effectiveStatus !== "idle") {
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
    if (effectiveStatus === "idle" || effectiveStatus === "error") {
      void triggerVerify(effectiveStatus === "error");
    }
  };

  const handlePointerCancel = () => {
    dragStateRef.current.active = false;
    setDragOffsetPx(0);
  };

  const handleClick = (ev: React.MouseEvent<HTMLDivElement>) => {
    if (ev.button !== 0) {
      return;
    }
    if (effectiveStatus === "idle") {
      void triggerVerify(false);
    } else if (effectiveStatus === "error") {
      void triggerVerify(true);
    }
  };

  const handleKeyDown = (ev: React.KeyboardEvent<HTMLDivElement>) => {
    if (ev.key === "Enter" || ev.key === " ") {
      ev.preventDefault();
      if (effectiveStatus === "idle") {
        void triggerVerify(false);
      } else if (effectiveStatus === "error") {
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

      {effectiveStatus === "verified" ? (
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
      ) : effectiveStatus === "solving" ? (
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
          borderColor={effectiveStatus === "error" ? "red.300" : "gray.200"}
          bg={effectiveStatus === "error" ? "red.50" : "gray.50"}
          _hover={{
            borderColor: effectiveStatus === "error" ? "red.400" : "blue.300",
          }}
          style={{ touchAction: "pan-y" }}
          onClick={handleClick}
          onKeyDown={handleKeyDown}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerCancel={handlePointerCancel}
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
            borderColor={effectiveStatus === "error" ? "red.300" : "gray.300"}
            bg="white"
            boxShadow="xs"
            zIndex={1}
            style={{ transform: `translateX(${dragOffsetPx}px)` }}
          >
            {effectiveStatus === "error" ? (
              <WarningIcon color="red.500" boxSize={3.5} />
            ) : (
              <ArrowForwardIcon color="gray.600" boxSize={4} />
            )}
          </Flex>

          <Flex flex={1} justify="center" pr={4} zIndex={1}>
            <Text
              fontSize="sm"
              color={effectiveStatus === "error" ? "red.600" : "gray.600"}
            >
              {effectiveStatus === "error" ? (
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
