import {
  Button,
  FormControl,
  Input,
  InputGroup,
  InputRightElement,
} from "@chakra-ui/react";
import { useRef, useState } from "react";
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

export type IdTokenInputsState = {
  id: string;
  token: string;
  isValid: boolean;
};

export default function IdTokenInputs({
  idType,
  onStateChange,
  buttonWidth = "120px",
}: {
  idType: IdType;
  onStateChange: (state: IdTokenInputsState) => void;
  buttonWidth?: string;
}) {
  const { t } = useTranslation("common");
  const [id, setId] = useState("");
  const [token, setToken] = useState("");
  const [countdown, setCountdown] = useState(0);
  const [loading, setLoading] = useState(false);
  const sendingRef = useRef(false);
  const captcha = useAdaptiveCaptcha({ scope: "otp-send", idType, id });

  const sendToken = async () => {
    if (sendingRef.current) return;
    sendingRef.current = true;
    setLoading(true);
    try {
      await captcha.run((captchaToken) =>
        trpc.idTokens.send.mutate({
          idType,
          id,
          ...(captchaToken ? { captchaToken } : {}),
        }),
      );
      toast.success("验证码已发送，请注意查收。");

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
    } finally {
      sendingRef.current = false;
      setLoading(false);
    }
  };

  const isValidId = (id: string) =>
    idType === "phone" ? isValidPhone(id) : isValidEmail(id);
  const isValidState = (id: string, token: string) =>
    isValidId(id) && token.length === tokenLength;

  return (
    <>
      <FormControl>
        {idType === "phone" ? (
          <PhoneInput
            value={id}
            onChange={(v) => {
              const id = v.trim();
              setId(id);
              onStateChange({
                id,
                token,
                isValid: isValidState(id, token),
              });
            }}
          />
        ) : (
          <EmailInput
            value={id}
            onChange={(v) => {
              const id = v.trim();
              setId(id);
              onStateChange({
                id,
                token,
                isValid: isValidState(id, token),
              });
            }}
          />
        )}
      </FormControl>
      <LoginCaptcha status={captcha.status} />
      <FormControl>
        <InputGroup>
          <Input
            isRequired={true}
            value={token}
            placeholder={t("验证码")}
            type="text"
            isDisabled={!isValidId(id)}
            onChange={(e) => {
              const token = e.target.value.trim();
              setToken(token);
              onStateChange({
                id,
                token,
                isValid: isValidState(id, token),
              });
            }}
          />
          <InputRightElement w={buttonWidth}>
            <Button
              w={buttonWidth}
              isDisabled={!isValidId(id) || countdown > 0}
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
