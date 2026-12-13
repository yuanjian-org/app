// @i18n-ignore-file
import {
  Button,
  Heading,
  HStack,
  Link,
  Table,
  TableContainer,
  Tbody,
  Td,
  Text,
  Th,
  Thead,
  Tr,
  VStack,
} from "@chakra-ui/react";
import { widePage } from "AppPage";
import getI18nProps from "components/getI18nProps";
import Loader from "components/Loader";
import PageBreadcrumb from "components/PageBreadcrumb";
import _ from "lodash";
import moment from "moment";
import NextLink from "next/link";
import { useState } from "react";
import { formatUserName } from "shared/strings/formatUserName";
import {
  VerificationLimitKey,
  WindowUsage,
} from "shared/VerificationCodeLimit";
import { componentSpacing, sectionSpacing } from "theme/metrics";
import trpc, { trpcNext } from "trpc";

const scopeLabels = {
  sms: "短信",
  internationalSms: "国际短信",
  email: "邮件",
} as const;

function WindowCell({
  w,
  busyKey,
  onToggle,
}: {
  w: WindowUsage | null;
  busyKey: VerificationLimitKey | null;
  onToggle: (key: VerificationLimitKey, lifted: boolean) => void;
}) {
  if (!w) return <Td color="gray.400">—</Td>;
  const blocked = !w.liftedUntil && w.count >= w.limit;
  return (
    <Td>
      <HStack spacing={2}>
        <Text
          fontWeight={blocked ? "bold" : undefined}
          color={w.liftedUntil ? "blue.600" : blocked ? "red.600" : undefined}
        >
          {w.count} / {w.limit}
        </Text>
        <Button
          size="xs"
          variant={blocked ? "solid" : "outline"}
          colorScheme={w.liftedUntil ? "blue" : blocked ? "red" : "gray"}
          isLoading={_.isEqual(busyKey, w.key)}
          onClick={() => onToggle(w.key, !w.liftedUntil)}
        >
          {w.liftedUntil
            ? `恢复（至 ${moment(w.liftedUntil).format("MM-DD HH:mm")}）`
            : "解除"}
        </Button>
      </HStack>
    </Td>
  );
}

export default widePage(() => {
  const { data, isFetching, refetch } = trpcNext.idTokens.getLimits.useQuery();
  const [busyKey, setBusyKey] = useState<VerificationLimitKey | null>(null);

  if (!data) return <Loader />;

  const toggle = async (key: VerificationLimitKey, lifted: boolean) => {
    setBusyKey(key);
    try {
      await trpc.idTokens.setLimitLift.mutate({ key, lifted });
      await refetch();
    } finally {
      setBusyKey(null);
    }
  };

  return (
    <VStack align="start" spacing={sectionSpacing} width="full">
      <VStack align="start" spacing={componentSpacing} width="full">
        <HStack justify="space-between" width="full">
          <PageBreadcrumb current="验证码配额" />
          <Button
            size="sm"
            isLoading={isFetching}
            onClick={() => void refetch()}
          >
            刷新
          </Button>
        </HStack>
        <Text fontSize="sm" color="gray.600">
          点击“解除”可临时解除对应配额限制，并在该限制对应的时间周期（1 小时 /
          24 小时 / 30 天）结束后自动恢复。
        </Text>
      </VStack>

      <VStack align="start" spacing={componentSpacing} width="full">
        <Heading size="md">全站配额</Heading>
        <TableContainer width="full">
          <Table size="sm">
            <Thead>
              <Tr>
                <Th>级别</Th>
                <Th>1 小时</Th>
                <Th>24 小时</Th>
                <Th>30 天</Th>
              </Tr>
            </Thead>
            <Tbody>
              {data.siteWide.map((s) => (
                <Tr key={s.scope}>
                  <Td fontWeight="medium">{scopeLabels[s.scope]}</Td>
                  <WindowCell
                    w={s.hour}
                    busyKey={busyKey}
                    onToggle={(k, l) => void toggle(k, l)}
                  />
                  <WindowCell
                    w={s.day}
                    busyKey={busyKey}
                    onToggle={(k, l) => void toggle(k, l)}
                  />
                  <WindowCell
                    w={s.month}
                    busyKey={busyKey}
                    onToggle={(k, l) => void toggle(k, l)}
                  />
                </Tr>
              ))}
            </Tbody>
          </Table>
        </TableContainer>
      </VStack>

      <VStack align="start" spacing={componentSpacing} width="full">
        <Heading size="md">用户 / 目标配额（近 24 小时）</Heading>
        {data.targets.length === 0 ? (
          <Text fontSize="sm" color="gray.500">
            暂无记录
          </Text>
        ) : (
          <TableContainer width="full">
            <Table size="sm">
              <Thead>
                <Tr>
                  <Th>渠道</Th>
                  <Th>用户 / 目标</Th>
                  <Th>1 小时</Th>
                  <Th>24 小时</Th>
                </Tr>
              </Thead>
              <Tbody>
                {data.targets.map((t) => (
                  <Tr key={`${t.channel}:${t.target}`}>
                    <Td>{scopeLabels[t.channel]}</Td>
                    <Td>
                      {t.userId ? (
                        <>
                          <Link
                            as={NextLink}
                            href={`/users/${t.userId}`}
                            fontWeight="medium"
                          >
                            {formatUserName(t.userName)}
                          </Link>{" "}
                          <Text as="span" color="gray.600" fontFamily="mono">
                            ({t.target})
                          </Text>
                        </>
                      ) : (
                        <Text fontFamily="mono">{t.target}</Text>
                      )}
                    </Td>
                    <WindowCell
                      w={t.hour}
                      busyKey={busyKey}
                      onToggle={(k, l) => void toggle(k, l)}
                    />
                    <WindowCell
                      w={t.day}
                      busyKey={busyKey}
                      onToggle={(k, l) => void toggle(k, l)}
                    />
                  </Tr>
                ))}
              </Tbody>
            </Table>
          </TableContainer>
        )}
      </VStack>

      <VStack align="start" spacing={componentSpacing} width="full">
        <Heading size="md">IP 配额（近 24 小时）</Heading>
        {data.ips.length === 0 ? (
          <Text fontSize="sm" color="gray.500">
            暂无记录
          </Text>
        ) : (
          <TableContainer width="full">
            <Table size="sm">
              <Thead>
                <Tr>
                  <Th>渠道</Th>
                  <Th>IP</Th>
                  <Th>1 小时</Th>
                  <Th>24 小时</Th>
                </Tr>
              </Thead>
              <Tbody>
                {data.ips.map((r) => (
                  <Tr key={`${r.channel}:${r.ip}`}>
                    <Td>{scopeLabels[r.channel]}</Td>
                    <Td fontFamily="mono">{r.ip}</Td>
                    <WindowCell
                      w={r.hour}
                      busyKey={busyKey}
                      onToggle={(k, l) => void toggle(k, l)}
                    />
                    <WindowCell
                      w={r.day}
                      busyKey={busyKey}
                      onToggle={(k, l) => void toggle(k, l)}
                    />
                  </Tr>
                ))}
              </Tbody>
            </Table>
          </TableContainer>
        )}
      </VStack>
    </VStack>
  );
}, "验证码配额");

export const getStaticProps = getI18nProps;
