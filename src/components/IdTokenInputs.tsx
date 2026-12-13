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
import SliderCaptcha from "./SliderCaptcha";
import { toast } from "react-toastify";
import { IdType } from "shared/IdType";
import { EmailInput } from "pages/auth/login";
import { useTranslation } from "next-i18next/pages";

export type IdTokenInputsState = {
  id: string;
  token: string;
  isValid: boolean;
};

export default function IdTokenInputs({
  idType,
  onStateChange,
  buttonWidth = "120px",
  requireCaptcha = false,
}: {
  idType: IdType;
  onStateChange: (state: IdTokenInputsState) => void;
  buttonWidth?: string;
  requireCaptcha?: boolean;
}) {
  const { t } = useTranslation("common");
  const [id, setId] = useState("");
  const [token, setToken] = useState("");
  const [countdown, setCountdown] = useState(0);
  const [loading, setLoading] = useState(false);
  const [captchaToken, setCaptchaToken] = useState<string | null>(null);
  const [captchaResetKey, setCaptchaResetKey] = useState(0);
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current) {
        clearInterval(timerRef.current);
      }
    };
  }, []);

  const resetCaptcha = () => {
    setCaptchaToken(null);
    setCaptchaResetKey((k) => k + 1);
  };

  const sendToken = async () => {
    setLoading(true);
    try {
      await trpc.idTokens.send.mutate({
        idType,
        id,
        ...(requireCaptcha ? { captchaToken } : {}),
      });
      toast.success("验证码已发送，请注意查收。");

      setCaptchaToken(null);
      setCountdown(tokenMinSendIntervalInSeconds);

      if (timerRef.current) {
        clearInterval(timerRef.current);
      }
      timerRef.current = setInterval(() => {
        setCountdown((prev) => {
          if (prev <= 1) {
            if (timerRef.current) {
              clearInterval(timerRef.current);
              timerRef.current = null;
            }
            if (requireCaptcha) {
              setCaptchaResetKey((k) => k + 1);
            }
            return 0;
          }
          return prev - 1;
        });
      }, 1000);
    } catch {
      if (requireCaptcha) {
        resetCaptcha();
      }
    } finally {
      setLoading(false);
    }
  };

  const isValidId = (val: string) =>
    idType === "phone" ? isValidPhone(val) : isValidEmail(val);
  const isValidState = (idVal: string, tokenVal: string) =>
    isValidId(idVal) && tokenVal.length === tokenLength;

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
      {requireCaptcha && countdown === 0 && (
        <FormControl>
          <SliderCaptcha
            key={captchaResetKey}
            onVerified={setCaptchaToken}
            isDisabled={loading}
          />
        </FormControl>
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
              isDisabled={
                !isValidId(id) ||
                countdown > 0 ||
                (requireCaptcha && !captchaToken)
              }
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
