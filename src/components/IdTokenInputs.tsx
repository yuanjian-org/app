import {
  Button,
  FormControl,
  Input,
  InputGroup,
  InputRightElement,
} from "@chakra-ui/react";
import { useEffect, useRef, useState } from "react";
import trpc from "../trpc";
import { isValidEmail } from "shared/strings/isValidEmail";
import { isValidPhone } from "shared/strings/isValidPhone";
import { tokenMinSendIntervalInSeconds, tokenLength } from "shared/token";
import PhoneInput from "./PhoneInput";
import { toast } from "react-toastify";
import { IdType } from "shared/IdType";
import { EmailInput } from "pages/auth/login";
import { useTranslation } from "next-i18next/pages";
import LoginCaptcha, { useAdaptiveCaptcha } from "./LoginCaptcha";
import { isCaptchaErrorMessage } from "shared/captcha";

export type IdTokenInputsState = {
  id: string;
  token: string;
  isValid: boolean;
};

export default function IdTokenInputs({
  idType,
  onStateChange,
  buttonWidth = "120px",
  statusRefreshKey = 0,
}: {
  idType: IdType;
  onStateChange: (state: IdTokenInputsState) => void;
  buttonWidth?: string;
  statusRefreshKey?: number;
}) {
  const { t } = useTranslation("common");
  const [id, setId] = useState("");
  const [token, setToken] = useState("");
  const [countdown, setCountdown] = useState(0);
  const [loading, setLoading] = useState(false);

  const isValidId = (val: string) =>
    idType === "phone" ? isValidPhone(val) : isValidEmail(val);
  const isValidState = (val: string, tok: string) =>
    isValidId(val) && tok.length === tokenLength;

  const hasEnteredToken = token.length > 0;

  const captcha = useAdaptiveCaptcha({
    scope: "otp-send",
    idType,
    id,
    isIdValid: isValidId(id),
    enabled: countdown === 0,
  });
  const { refreshStatus } = captcha;

  const prevRefreshKeyRef = useRef(statusRefreshKey);
  useEffect(() => {
    if (prevRefreshKeyRef.current === statusRefreshKey) {
      return;
    }
    prevRefreshKeyRef.current = statusRefreshKey;
    if (countdown === 0) {
      void refreshStatus();
    }
  }, [countdown, refreshStatus, statusRefreshKey]);

  // Hide the otp-send CAPTCHA whenever any OTP digits are entered so editing
  // an OTP never causes mid-typing layout jumps or dual CAPTCHA widgets.
  const showSendCaptcha =
    countdown === 0 && !hasEnteredToken && captcha.required;
  const canSendToken =
    isValidId(id) &&
    countdown === 0 &&
    (!showSendCaptcha || Boolean(captcha.captchaToken));

  const clearEnteredToken = () => {
    setToken("");
    onStateChange({
      id,
      token: "",
      isValid: false,
    });
  };

  const sendToken = async () => {
    // If OTP digits were already typed and the user clicks resend when
    // otp-send CAPTCHA is required, clear the stale OTP to reveal the single
    // otp-send CAPTCHA widget without firing an unverified RPC.
    if (hasEnteredToken && captcha.required && !captcha.captchaToken) {
      clearEnteredToken();
      return;
    }

    setLoading(true);
    try {
      await trpc.idTokens.send.mutate({
        idType,
        id,
        ...(captcha.captchaToken ? { captchaToken: captcha.captchaToken } : {}),
      });
      toast.success("验证码已发送，请注意查收。");
      captcha.clearAfterSuccess();

      setCountdown(tokenMinSendIntervalInSeconds);

      // Start countdown timer
      const timer = setInterval(() => {
        setCountdown((prev) => {
          if (prev <= 1) {
            clearInterval(timer);
            return 0;
          }
          return prev - 1;
        });
      }, 1000);
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : undefined;
      if (isCaptchaErrorMessage(errMsg)) {
        if (hasEnteredToken) {
          clearEnteredToken();
        }
        await captcha.forceRequire();
      } else {
        await captcha.refreshStatus();
      }
    } finally {
      setLoading(false);
    }
  };

  return (
    <>
      <FormControl>
        {idType === "phone" ? (
          <PhoneInput
            value={id}
            onChange={(v) => {
              const nextId = v.trim();
              setId(nextId);
              onStateChange({
                id: nextId,
                token,
                isValid: isValidState(nextId, token),
              });
            }}
          />
        ) : (
          <EmailInput
            value={id}
            onChange={(v) => {
              const nextId = v.trim();
              setId(nextId);
              onStateChange({
                id: nextId,
                token,
                isValid: isValidState(nextId, token),
              });
            }}
          />
        )}
      </FormControl>
      {showSendCaptcha && (
        <LoginCaptcha
          required={captcha.required}
          challenge={captcha.challenge}
          isVerified={Boolean(captcha.captchaToken)}
          resetKey={captcha.resetKey}
          onVerified={captcha.setCaptchaToken}
          requestFreshChallenge={captcha.requestFreshChallenge}
        />
      )}
      <FormControl>
        <InputGroup>
          <Input
            isRequired={true}
            value={token}
            placeholder={t("验证码")}
            type="text"
            isDisabled={!isValidId(id)}
            onChange={(e) => {
              const nextToken = e.target.value.trim();
              setToken(nextToken);
              onStateChange({
                id,
                token: nextToken,
                isValid: isValidState(id, nextToken),
              });
            }}
          />
          <InputRightElement w={buttonWidth}>
            <Button
              w={buttonWidth}
              isDisabled={!canSendToken}
              onClick={sendToken}
              isLoading={loading}
            >
              {countdown > 0 ? `${countdown}秒后重发` : "发送验证码"}
            </Button>
          </InputRightElement>
        </InputGroup>
      </FormControl>
    </>
  );
}
