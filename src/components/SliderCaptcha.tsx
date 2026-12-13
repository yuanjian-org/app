import { CheckIcon, ChevronRightIcon, WarningIcon } from "@chakra-ui/icons";
import { Box, Flex, Spinner, Text } from "@chakra-ui/react";
import React, { useCallback, useEffect, useRef, useState } from "react";
import { SliderPoint } from "shared/SliderCaptcha";
import trpc from "trpc";
import T from "./T";

type SliderStatus = "loading" | "ready" | "verifying" | "verified" | "error";

type ActiveDrag = {
  pointerId: number;
  startX: number;
  startY: number;
  startMs: number;
  maxOffset: number;
  points: SliderPoint[];
};

const trackHeightPx = 40;
const handleWidthPx = 44;
const passExpiryRefreshMs = 110 * 1000;

export default function SliderCaptcha({
  onVerified,
  isDisabled = false,
}: {
  onVerified: (captchaToken: string | null) => void;
  isDisabled?: boolean;
}) {
  const trackRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<ActiveDrag | null>(null);
  const mountedRef = useRef(true);
  const onVerifiedRef = useRef(onVerified);
  onVerifiedRef.current = onVerified;

  const [status, setStatus] = useState<SliderStatus>("loading");
  const [challengeToken, setChallengeToken] = useState<string | null>(null);
  const [offsetX, setOffsetX] = useState(0);
  const [dragging, setDragging] = useState(false);

  const loadChallenge = useCallback(async () => {
    setStatus("loading");
    setChallengeToken(null);
    setOffsetX(0);
    onVerifiedRef.current(null);
    try {
      const res = await trpc.idTokens.createCaptchaChallenge.mutate();
      if (!mountedRef.current) return;
      setChallengeToken(res.challengeToken);
      if (res.bypassPassToken) {
        setStatus("verified");
        onVerifiedRef.current(res.bypassPassToken);
      } else {
        setStatus("ready");
      }
    } catch {
      if (!mountedRef.current) return;
      setStatus("error");
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    void loadChallenge();
    return () => {
      mountedRef.current = false;
    };
  }, [loadChallenge]);

  useEffect(() => {
    if (status !== "verified") return;
    const timer = setTimeout(() => {
      if (mountedRef.current) {
        void loadChallenge();
      }
    }, passExpiryRefreshMs);
    return () => clearTimeout(timer);
  }, [status, loadChallenge]);

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (isDisabled || status !== "ready" || !challengeToken) return;
    if (e.pointerType === "mouse" && e.button !== 0) return;

    const trackWidth = trackRef.current?.clientWidth ?? 300;
    const maxOffset = Math.max(80, trackWidth - handleWidthPx);
    e.currentTarget.setPointerCapture?.(e.pointerId);
    dragRef.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      startMs: performance.now(),
      maxOffset,
      points: [{ x: 0, y: 0, t: 0 }],
    };
    setDragging(true);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;

    const clampedX = Math.min(
      Math.max(0, e.clientX - drag.startX),
      drag.maxOffset,
    );
    const dy = Math.round(e.clientY - drag.startY);
    const dt = Math.round(performance.now() - drag.startMs);
    setOffsetX(clampedX);

    const last = drag.points[drag.points.length - 1];
    if (
      drag.points.length < 299 &&
      (dt - last.t >= 12 || clampedX >= drag.maxOffset)
    ) {
      drag.points.push({ x: Math.round(clampedX), y: dy, t: dt });
    }
  };

  const finishDrag = async (
    e: React.PointerEvent<HTMLDivElement>,
    canceled: boolean,
  ) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    dragRef.current = null;
    e.currentTarget.releasePointerCapture?.(e.pointerId);
    setDragging(false);

    const finalX = Math.min(
      Math.max(0, e.clientX - drag.startX),
      drag.maxOffset,
    );
    if (canceled || finalX < drag.maxOffset * 0.96 || !challengeToken) {
      setOffsetX(0);
      return;
    }

    const last = drag.points[drag.points.length - 1];
    const finalT = Math.max(
      last.t,
      Math.round(performance.now() - drag.startMs),
    );
    drag.points.push({
      x: Math.round(drag.maxOffset),
      y: Math.round(e.clientY - drag.startY),
      t: finalT,
    });

    setOffsetX(drag.maxOffset);
    setStatus("verifying");
    try {
      const res = await trpc.idTokens.verifyCaptcha.mutate({
        challengeToken,
        maxOffset: Math.round(drag.maxOffset),
        points: drag.points,
      });
      if (!mountedRef.current) return;
      setStatus("verified");
      onVerifiedRef.current(res.captchaToken);
    } catch {
      if (!mountedRef.current) return;
      setStatus("error");
      onVerifiedRef.current(null);
      setTimeout(() => {
        if (mountedRef.current) {
          void loadChallenge();
        }
      }, 700);
    }
  };

  const isVerified = status === "verified";
  const isError = status === "error";
  const canDrag = !isDisabled && status === "ready" && Boolean(challengeToken);

  return (
    <Box
      ref={trackRef}
      data-testid="slider-captcha"
      data-status={status}
      position="relative"
      w="full"
      h={`${trackHeightPx}px`}
      borderRadius="md"
      borderWidth="1px"
      borderColor={isVerified ? "green.400" : isError ? "red.400" : "gray.300"}
      bg={isVerified ? "green.50" : isError ? "red.50" : "gray.100"}
      overflow="hidden"
      userSelect="none"
      opacity={isDisabled && !isVerified ? 0.6 : 1}
      onClick={() => {
        if (isError && !isDisabled) {
          void loadChallenge();
        }
      }}
    >
      <Box
        position="absolute"
        top={0}
        left={0}
        bottom={0}
        w={
          isVerified
            ? "100%"
            : `${offsetX > 0 ? offsetX + handleWidthPx / 2 : 0}px`
        }
        bg={isVerified ? "green.100" : isError ? "red.100" : "green.100"}
        transition={dragging ? "none" : "width 0.2s ease"}
      />

      <Flex
        position="absolute"
        inset={0}
        align="center"
        justify="center"
        pointerEvents="none"
        px={`${handleWidthPx + 4}px`}
      >
        <Text
          fontSize="sm"
          fontWeight={isVerified ? "medium" : "normal"}
          color={isVerified ? "green.700" : isError ? "red.600" : "gray.600"}
          noOfLines={1}
        >
          {status === "loading" ? (
            <T>正在加载安全验证...</T>
          ) : status === "verifying" ? (
            <T>验证中...</T>
          ) : isVerified ? (
            <T>验证通过</T>
          ) : isError ? (
            <T>验证失败，请重试</T>
          ) : (
            <T>请按住滑块，拖动到最右边</T>
          )}
        </Text>
      </Flex>

      <Flex
        role="slider"
        aria-label="滑块安全验证"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={isVerified ? 100 : 0}
        position="absolute"
        top={0}
        bottom={0}
        left={isVerified ? "auto" : `${offsetX}px`}
        right={isVerified ? 0 : "auto"}
        w={`${handleWidthPx}px`}
        align="center"
        justify="center"
        bg={isVerified ? "green.500" : isError ? "red.500" : "white"}
        color={isVerified || isError ? "white" : "gray.600"}
        borderRightWidth={isVerified ? 0 : "1px"}
        borderLeftWidth={isVerified ? "1px" : 0}
        borderColor={
          isVerified ? "green.500" : isError ? "red.400" : "gray.300"
        }
        boxShadow="xs"
        cursor={canDrag ? (dragging ? "grabbing" : "grab") : "default"}
        style={{ touchAction: "none" }}
        transition={dragging ? "none" : "left 0.2s ease"}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={(e) => void finishDrag(e, false)}
        onPointerCancel={(e) => void finishDrag(e, true)}
      >
        {status === "loading" || status === "verifying" ? (
          <Spinner size="xs" />
        ) : isVerified ? (
          <CheckIcon boxSize={3.5} />
        ) : isError ? (
          <WarningIcon boxSize={3.5} />
        ) : (
          <Flex align="center">
            <ChevronRightIcon boxSize={4} mr="-8px" />
            <ChevronRightIcon boxSize={4} />
          </Flex>
        )}
      </Flex>
    </Box>
  );
}
