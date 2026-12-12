import { whiteLabel } from "shared/WhiteLabel";
import {
  Button,
  InputGroup,
  InputLeftElement,
  Input,
  VStack,
  TabList,
  Tab,
  Tabs,
  TabPanels,
  TabPanel,
  Text,
  Link,
  InputGroupProps,
  HStack,
  UnorderedList,
  ListItem,
  Flex,
  Spacer,
} from "@chakra-ui/react";
import { EmailIcon, LockIcon, ViewIcon, ViewOffIcon } from "@chakra-ui/icons";
import { InputRightElement, IconButton } from "@chakra-ui/react";
import { signIn } from "next-auth/react";
import { useEffect, useState } from "react";
import { useRouter } from "next/router";
import { GetServerSideProps } from "next";
import { isValidEmail } from "shared/strings/isValidEmail";
import { isValidPassword } from "shared/strings/isValidPassword";
import { isValidPhone } from "shared/strings/isValidPhone";
import { parseQueryString } from "shared/strings/parseQueryString";
import { passwordMinLength } from "shared/strings/passwordMinLength";
import { toast } from "react-toastify";
import EmbeddedWeChatQRLogin from "components/EmbeddedWeChatQRLogin";
import { componentSpacing, sectionSpacing } from "theme/metrics";
import PageBreadcrumb from "components/PageBreadcrumb";
import { publicUrlPrefix } from "publicUrl";
import { IoLogoWechat } from "react-icons/io5";
import { SmallGrayText } from "components/SmallGrayText";
import invariant from "shared/invariant";
import ContactCustomerService from "components/ContactCustomerService";
import IdTokenInputs, { IdTokenInputsState } from "components/IdTokenInputs";
import { IdType } from "shared/IdType";
import PhoneInput from "components/PhoneInput";
import trpc from "trpc";
import DynamicLogo from "components/DynamicLogo";
import Footer from "components/Footer";
import { breakpoint } from "theme/breakpoints";
import PageLoader from "components/PageLoader";
import { loginCallbackUrl } from "shared/loginUrl";

import T from "components/T";
import getI18nProps from "components/getI18nProps";
import LoginCaptcha, { useAdaptiveCaptcha } from "components/LoginCaptcha";
import { isCaptchaErrorMessage } from "shared/captcha";

function useCallbackUrl() {
  const router = useRouter();
  return loginCallbackUrl(router);
}

type ServerSideProps = {
  wechatQRAppId: string;
  ssoEnabled: boolean;
};

/**
 * Use `?callbackUrl=...` in the URL to specify the URL to redirect to after
 * logging in.
 */
export default function Page({ wechatQRAppId, ssoEnabled }: ServerSideProps) {
  const callbackUrl = useCallbackUrl();
  const router = useRouter();
  const [err, setErr] = useState<string | undefined>();

  useEffect(() => {
    if (ssoEnabled) {
      const errStr = parseQueryString(router, "error");
      if (errStr) {
        setErr(errStr);
        window.alert(formatSignInError(errStr));
        void router.push("/");
      } else {
        void signIn("yuantu-sso", { callbackUrl });
      }
    }
  }, [ssoEnabled, callbackUrl, router]);

  if (ssoEnabled) {
    return err ? null : <PageLoader loadingText="正在登录..." />;
  } else {
    return <LocalSignIn wechatQRAppId={wechatQRAppId} />;
  }
}

function formatSignInError(err: unknown) {
  console.log("Error during sign-in", err);
  return `糟糕，登录时发生系统错误，请联系客服：${String(err)}`;
}

function toastSignInError(err: unknown) {
  toast.error(formatSignInError(err));
}

function LocalSignIn({ wechatQRAppId }: { wechatQRAppId: string }) {
  const router = useRouter();
  const isDemo = whiteLabel === "demo";

  // Show the error passed in by next-auth.js if any.
  useEffect(() => {
    const err = parseQueryString(router, "error");
    // See https://next-auth.js.org/configuration/pages#error-page
    if (err) toastSignInError(err);
  }, [router]);

  // https://lzl124631x.github.io/2016/04/08/check-wechat-user-agent.html
  const isMobileBrowser = /Mobile/i.test(navigator.userAgent);
  const isWechatBrowser = /MicroMessenger/i.test(navigator.userAgent);

  const wechatTab = {
    name: "微信",
    panel: (
      <TabPanel key="微信">
        {isDemo ? (
          <Text color="gray.500" textAlign="center" my={sectionSpacing}>
            <T>微信登录在演示模式中不可用</T>
          </Text>
        ) : (
          <>
            {/* Only WeChat browser supports logging in with WeChat accounts.
             * See
              docs/WeChat.md for more information. */}
            {isWechatBrowser ? (
              <WechatAccountPanel />
            ) : (
              <WechatQRPanel wechatQRAppId={wechatQRAppId} />
            )}
          </>
        )}
      </TabPanel>
    ),
  };
  const phoneTab = {
    name: "手机",
    panel: (
      <TabPanel px={0} key="手机">
        <IdAuthPanel idType="phone" />
      </TabPanel>
    ),
  };
  const emailTab = {
    name: "邮箱",
    panel: (
      <TabPanel px={0} key="邮箱">
        <IdAuthPanel idType="email" isDemo={isDemo} />
      </TabPanel>
    ),
  };

  const tabs = isDemo
    ? [emailTab, phoneTab, wechatTab]
    : [wechatTab, phoneTab, emailTab];

  return (
    <Flex direction="column" alignItems="center" minHeight="100vh">
      <VStack
        align="left"
        spacing={componentSpacing}
        w={350}
        mt={{ base: 10, [breakpoint]: 40 }}
      >
        <DynamicLogo height={60} />

        <PageBreadcrumb
          current="登录"
          parents={[{ name: "首页", link: publicUrlPrefix }]}
        />

        <Tabs
          isFitted
          isLazy
          // size="sm"
          // If the user is on mobile and not using WeChat browser, show the
          // verification code tab as default, because the only WeChat option on
          // non-WeChat mobile browser is QR code which is often impossible to
          // scan.
          defaultIndex={
            isDemo ? 0 : isMobileBrowser && !isWechatBrowser ? 1 : 0
          }
        >
          <TabList>
            {tabs.map((t) => (
              <Tab key={t.name}>{t.name}</Tab>
            ))}
          </TabList>

          <TabPanels>{tabs.map((t) => t.panel)}</TabPanels>
        </Tabs>

        <HStack justify="center" spacing={2}>
          <ContactCustomerService prefix="若登录遇到问题，" />
        </HStack>
      </VStack>
      <Spacer />
      <Footer />
    </Flex>
  );
}

function IdAuthPanel({ idType, isDemo }: { idType: IdType; isDemo?: boolean }) {
  return (
    <Tabs
      variant="enclosed-colored"
      isFitted
      isLazy
      size="sm"
      defaultIndex={isDemo ? 1 : 0}
    >
      <TabList mt={componentSpacing}>
        <Tab>
          <T>验证码</T>
        </Tab>
        <Tab>
          <T>密码</T>
        </Tab>
      </TabList>
      <TabPanels>
        <TabPanel>
          <IdTokenPanel idType={idType} />
        </TabPanel>
        <TabPanel>
          <IdPasswordPanel idType={idType} />
        </TabPanel>
      </TabPanels>
    </Tabs>
  );
}

function WechatQRPanel({ wechatQRAppId }: { wechatQRAppId: string }) {
  const callbackUrl = useCallbackUrl();
  return (
    <VStack spacing={componentSpacing}>
      <Text fontSize="sm" color="gray">
        <T>若二维码无法加载，</T>
        <Link onClick={() => signIn("wechat-qr", { callbackUrl })}>
          <T>点击此处</T>
        </Link>
      </Text>
      <EmbeddedWeChatQRLogin appid={wechatQRAppId} callbackUrl={callbackUrl} />
    </VStack>
  );
}

function WechatAccountPanel() {
  const callbackUrl = useCallbackUrl();

  return (
    <VStack spacing={componentSpacing}>
      <Button
        width="full"
        mt={sectionSpacing}
        leftIcon={<IoLogoWechat />}
        onClick={() => signIn("wechat", { callbackUrl })}
        bg="#07C160"
        color="white"
        _hover={{ bg: "#06AE56" }}
      >
        <T>微信登录</T>
      </Button>
    </VStack>
  );
}

function IdPasswordPanel({ idType }: { idType: IdType }) {
  const callbackUrl = useCallbackUrl();

  const [id, setId] = useState<string>("");
  const [reset, setReset] = useState<boolean>(false);
  const [resetState, setResetState] = useState<IdTokenInputsState>();
  const [otpRefreshKey, setOtpRefreshKey] = useState(0);
  const [password, setPassword] = useState<string>("");
  const [isLoading, setIsLoading] = useState<boolean>(false);

  const isIdFormatValid = (val: string) =>
    idType === "email" ? isValidEmail(val) : isValidPhone(val);

  const activeId = reset ? (resetState?.id ?? "") : id;
  const isActiveIdValid = isIdFormatValid(activeId);
  const hasResetToken = (resetState?.token.length ?? 0) > 0;
  const isAuthCaptchaEligible = !reset || (hasResetToken && isActiveIdValid);
  const captcha = useAdaptiveCaptcha({
    scope: "auth",
    idType,
    id: activeId,
    isIdValid: isActiveIdValid,
    enabled: isAuthCaptchaEligible,
  });

  const showAuthCaptcha = isAuthCaptchaEligible && captcha.required;
  const isValidCredentials =
    isValidPassword(password) &&
    (reset ? !!resetState?.isValid : isIdFormatValid(id));
  const isValidInput =
    isValidCredentials && (!showAuthCaptcha || Boolean(captcha.captchaToken));

  const submit = async () => {
    setIsLoading(true);
    try {
      if (reset) await doReset();
      else await doSignIn();
    } finally {
      setIsLoading(false);
    }
  };

  const doReset = async () => {
    invariant(resetState?.isValid, "resetState is invalid");
    try {
      await trpc.idTokens.resetPassword.mutate({
        idType,
        id: resetState.id,
        token: resetState.token,
        password,
        ...(captcha.captchaToken ? { captchaToken: captcha.captchaToken } : {}),
      });
      setId(resetState.id);
      setReset(false);
      setResetState(undefined);
      setPassword("");
      await captcha.refreshStatus();
      toast.success("密码重置成功，请使用新密码登录。");
    } catch (err) {
      setOtpRefreshKey((k) => k + 1);
      const errMsg = err instanceof Error ? err.message : undefined;
      if (isCaptchaErrorMessage(errMsg)) {
        await captcha.forceRequire();
      } else {
        await captcha.refreshStatus();
      }
    }
  };

  const doSignIn = async () => {
    try {
      const res = await signIn("id-password", {
        idType,
        id,
        password,
        ...(captcha.captchaToken ? { captchaToken: captcha.captchaToken } : {}),
        callbackUrl,
        // Display errors on the same page
        redirect: false,
      });
      if (!res || res.error) {
        console.log("Login failed. res:", res);
        if (res?.error === "CredentialsSignin") {
          toast.error(
            idType === "phone"
              ? "登录失败，请检查手机号和密码。"
              : "登录失败，请检查邮箱和密码。",
          );
          await captcha.refreshStatus();
        } else if (res && isCaptchaErrorMessage(res.error)) {
          toast.error(res.error);
          await captcha.forceRequire();
        } else {
          toastSignInError(res?.error);
          await captcha.refreshStatus();
        }
      } else {
        // Redirect manually as we disabled next-auth redirect above.
        if (callbackUrl !== "/") window.location.href = callbackUrl;
      }
    } catch (err) {
      toastSignInError(err);
      await captcha.refreshStatus();
    }
  };

  return (
    <VStack spacing={sectionSpacing} my={sectionSpacing}>
      {reset ? (
        <IdTokenInputs
          idType={idType}
          onStateChange={setResetState}
          statusRefreshKey={otpRefreshKey}
        />
      ) : idType === "email" ? (
        <EmailInput value={id} onChange={setId} />
      ) : (
        <PhoneInput value={id} onChange={setId} />
      )}

      {reset && (
        <SmallGrayText>
          <T>密码长度至少</T>
          {passwordMinLength}
          <T>位。强烈建议：</T>
          <UnorderedList>
            <ListItem>
              <T>不要重复使用其他网站或应用的密码。</T>
            </ListItem>
            <ListItem>使用密码工具生成并保存密码。不要试图记忆。</ListItem>
          </UnorderedList>
        </SmallGrayText>
      )}

      <PasswordInput
        placeholder={reset ? "设置密码" : "密码"}
        password={password}
        setPassword={setPassword}
        isValidInput={isValidInput}
        submit={submit}
      />

      {showAuthCaptcha && (
        <LoginCaptcha
          required={captcha.required}
          challenge={captcha.challenge}
          isVerified={Boolean(captcha.captchaToken)}
          resetKey={captcha.resetKey}
          onVerified={captcha.setCaptchaToken}
          requestFreshChallenge={captcha.requestFreshChallenge}
        />
      )}

      <HStack w="full" spacing={4}>
        <Link
          w="50%"
          onClick={() => {
            setReset(!reset);
            setResetState(undefined);
            setPassword("");
          }}
        >
          {reset ? "‹ 返回" : "注册或重置密码"}
        </Link>
        <Button
          w="50%"
          variant="brand"
          isDisabled={!isValidInput}
          isLoading={isLoading}
          onClick={submit}
        >
          {reset ? "确认" : "登录"}
        </Button>
      </HStack>
    </VStack>
  );
}

export function EmailInput({
  value,
  onChange,
  submit,
  isDisabled,
  autoFocus,
}: {
  value: string;
  onChange: (value: string) => void;
  submit?: () => void | Promise<void>;
  isDisabled?: boolean;
  autoFocus?: boolean;
}) {
  return (
    <InputGroup>
      <InputLeftElement pointerEvents="none">
        <EmailIcon color={inputIconColor} />
      </InputLeftElement>
      <Input
        type="email"
        name="email"
        placeholder={"邮箱"}
        isDisabled={isDisabled}
        autoFocus={autoFocus}
        value={value}
        onChange={(ev) => onChange(ev.target.value)}
        onKeyDown={async (ev) => {
          if (submit && ev.key == "Enter" && isValidEmail(value)) {
            await submit();
          }
        }}
      />
    </InputGroup>
  );
}

export function PasswordInput({
  password,
  setPassword,
  isValidInput,
  submit,
  autoFocus,
  placeholder,
  ...inputGroupProps
}: {
  password: string;
  setPassword: (password: string) => void;
  isValidInput: boolean;
  submit: () => void | Promise<void>;
  autoFocus?: boolean;
  placeholder?: string;
} & InputGroupProps) {
  const [show, setShow] = useState(false);
  const handleClick = () => setShow(!show);

  return (
    <InputGroup {...inputGroupProps}>
      <InputLeftElement pointerEvents="none">
        <LockIcon color={inputIconColor} />
      </InputLeftElement>
      <Input
        type={show ? "text" : "password"}
        name="password"
        placeholder={placeholder ?? "密码"}
        autoFocus={autoFocus}
        value={password}
        onChange={(ev) => setPassword(ev.target.value)}
        onKeyDown={async (ev) => {
          if (ev.key == "Enter" && isValidInput) await submit();
        }}
      />
      <InputRightElement width="3rem">
        <IconButton
          aria-label={show ? "隐藏密码" : "显示密码"}
          h="1.75rem"
          size="sm"
          onClick={handleClick}
          variant="ghost"
          icon={show ? <ViewOffIcon /> : <ViewIcon />}
        />
      </InputRightElement>
    </InputGroup>
  );
}

const inputIconColor = "gray.400";

function IdTokenPanel({ idType }: { idType: IdType }) {
  const callbackUrl = useCallbackUrl();

  const [state, setState] = useState<IdTokenInputsState>();
  const [otpRefreshKey, setOtpRefreshKey] = useState(0);
  const [isLoading, setIsLoading] = useState<boolean>(false);

  const currentId = state?.id ?? "";
  const isCurrentIdValid =
    idType === "phone" ? isValidPhone(currentId) : isValidEmail(currentId);

  const hasEnteredToken = (state?.token.length ?? 0) > 0;
  const isTokenComplete = Boolean(state?.isValid);
  const isAuthCaptchaEligible = hasEnteredToken && isCurrentIdValid;
  const captcha = useAdaptiveCaptcha({
    scope: "auth",
    idType,
    id: currentId,
    isIdValid: isCurrentIdValid,
    enabled: isAuthCaptchaEligible,
  });

  const showAuthCaptcha = isAuthCaptchaEligible && captcha.required;
  const canSubmit =
    isTokenComplete && (!showAuthCaptcha || Boolean(captcha.captchaToken));

  const submit = async () => {
    invariant(state?.isValid, "state is invalid");
    setIsLoading(true);
    try {
      const res = await signIn("id-token", {
        idType,
        id: state.id,
        token: state.token,
        ...(captcha.captchaToken ? { captchaToken: captcha.captchaToken } : {}),
        callbackUrl,
        // Display errors on the same page
        redirect: false,
      });
      if (!res || res.error) {
        console.log("Login failed. res:", res);
        setOtpRefreshKey((k) => k + 1);
        if (res?.error === "CredentialsSignin") {
          toast.error(
            `登录失败，请检查${idType === "phone" ? "手机号" : "邮箱"}和验证码。`,
          );
          await captcha.refreshStatus();
        } else if (res && isCaptchaErrorMessage(res.error)) {
          toast.error(res.error);
          await captcha.forceRequire();
        } else {
          toastSignInError(res?.error);
          await captcha.refreshStatus();
        }
      } else {
        // Redirect manually as we disabled next-auth redirect above.
        if (callbackUrl !== "/") window.location.href = callbackUrl;
      }
    } catch (err) {
      setOtpRefreshKey((k) => k + 1);
      toastSignInError(err);
      await captcha.refreshStatus();
    } finally {
      setIsLoading(false);
    }
  };

  return (
    <>
      <VStack spacing={sectionSpacing} my={sectionSpacing}>
        <IdTokenInputs
          idType={idType}
          onStateChange={setState}
          statusRefreshKey={otpRefreshKey}
        />
        {showAuthCaptcha && (
          <LoginCaptcha
            required={captcha.required}
            challenge={captcha.challenge}
            isVerified={Boolean(captcha.captchaToken)}
            resetKey={captcha.resetKey}
            onVerified={captcha.setCaptchaToken}
            requestFreshChallenge={captcha.requestFreshChallenge}
          />
        )}
        <Button
          variant="brand"
          width="full"
          isDisabled={!canSubmit}
          isLoading={isLoading}
          onClick={submit}
        >
          <T>登录 / 注册</T>
        </Button>
      </VStack>
    </>
  );
}

export const getServerSideProps: GetServerSideProps<ServerSideProps> = async ({
  locale,
}) => {
  const i18nProps = await getI18nProps({ locale: locale ?? "zh" });
  return {
    props: {
      wechatQRAppId: process.env.AUTH_WECHAT_QR_APP_ID ?? "",
      ssoEnabled: !!process.env.AUTH_YUANTU_SSO_CLIENT_ID,
      ...i18nProps.props,
    },
  };
};
