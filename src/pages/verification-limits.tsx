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
import React, { useState } from "react";
import { formatUserName } from "shared/strings/formatUserName";
import {
  limitWindows,
  RowWindows,
  VerificationLimitKey,
} from "shared/VerificationCodeLimit";
import { componentSpacing, sectionSpacing } from "theme/metrics";
import trpc, { trpcNext } from "trpc";

const scopeLabels = {
  sms: "短信",
  internationalSms: "国际短信",
  email: "邮件",
} as const;

function WindowCells({
  row,
  busyKey,
  onToggle,
}: {
  row: RowWindows;
  busyKey: VerificationLimitKey | null;
  onToggle: (key: VerificationLimitKey, lifted: boolean) => void;
}) {
  return (
    <>
      {limitWindows.map((winName) => {
        const w = row[winName];
        const blocked = !w.liftedUntil && w.count >= w.limit;
        return (
          <Td key={winName}>
            <HStack spacing={2}>
              <Text
                fontWeight={blocked ? "bold" : undefined}
                color={
                  w.liftedUntil ? "blue.600" : blocked ? "red.600" : undefined
                }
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
      })}
    </>
  );
}

function LimitSection({
  title,
  headers,
  isEmpty,
  children,
}: {
  title: string;
  headers: string[];
  isEmpty?: boolean;
  children: React.ReactNode;
}) {
  return (
    <VStack align="start" spacing={componentSpacing} width="full">
      <Heading size="md">{title}</Heading>
      {isEmpty ? (
        <Text fontSize="sm" color="gray.500">
          暂无记录
        </Text>
      ) : (
        <TableContainer width="full">
          <Table size="sm">
            <Thead>
              <Tr>
                {headers.map((h) => (
                  <Th key={h}>{h}</Th>
                ))}
                <Th>1 小时</Th>
                <Th>24 小时</Th>
                <Th>30 天</Th>
              </Tr>
            </Thead>
            <Tbody>{children}</Tbody>
          </Table>
        </TableContainer>
      )}
    </VStack>
  );
}

export default widePage(() => {
  const { data, isFetching, refetch } = trpcNext.idTokens.getLimits.useQuery();
  const [busyKey, setBusyKey] = useState<VerificationLimitKey | null>(null);

  if (!data) return <Loader />;

  const toggle = (key: VerificationLimitKey, lifted: boolean) => {
    setBusyKey(key);
    void trpc.idTokens.setLimitLift
      .mutate({ key, lifted })
      .then(() => refetch())
      .finally(() => setBusyKey(null));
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

      <LimitSection title="全站配额" headers={["级别"]}>
        {data.siteWide.map((s) => (
          <Tr key={s.scope}>
            <Td fontWeight="medium">{scopeLabels[s.scope]}</Td>
            <WindowCells row={s} busyKey={busyKey} onToggle={toggle} />
          </Tr>
        ))}
      </LimitSection>

      <LimitSection
        title="用户 / 目标配额（近 30 天）"
        headers={["渠道", "用户 / 目标"]}
        isEmpty={data.targets.length === 0}
      >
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
            <WindowCells row={t} busyKey={busyKey} onToggle={toggle} />
          </Tr>
        ))}
      </LimitSection>

      <LimitSection
        title="IP 配额（近 30 天）"
        headers={["渠道", "IP"]}
        isEmpty={data.ips.length === 0}
      >
        {data.ips.map((r) => (
          <Tr key={`${r.channel}:${r.ip}`}>
            <Td>{scopeLabels[r.channel]}</Td>
            <Td fontFamily="mono">{r.ip}</Td>
            <WindowCells row={r} busyKey={busyKey} onToggle={toggle} />
          </Tr>
        ))}
      </LimitSection>
    </VStack>
  );
}, "验证码配额");

export const getStaticProps = getI18nProps;
