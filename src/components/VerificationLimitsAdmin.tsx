import { RepeatIcon } from "@chakra-ui/icons";
import {
  Badge,
  Box,
  Button,
  Divider,
  Flex,
  Heading,
  HStack,
  Input,
  Link,
  Progress,
  Select,
  SimpleGrid,
  Stack,
  Table,
  TableContainer,
  Tag,
  Tbody,
  Td,
  Text,
  Th,
  Thead,
  Tooltip,
  Tr,
  VStack,
  Wrap,
  WrapItem,
} from "@chakra-ui/react";
import moment from "moment";
import NextLink from "next/link";
import React, { useMemo, useState } from "react";
import { toast } from "react-toastify";
import { formatUserName } from "shared/strings/formatUserName";
import {
  IpLimitUsage,
  SearchedUserForLimit,
  SiteWideLimitScope,
  SiteWideLimitUsage,
  TargetLimitUsage,
  VerificationLimitChannel,
  VerificationLimitDashboard,
  VerificationLimitMutationInput,
  VerificationLimitScope,
  VerificationLimitWindow,
  VerificationWindowUsage,
} from "shared/VerificationCodeLimits";
import { componentSpacing, sectionSpacing } from "theme/metrics";
import PageBreadcrumb from "./PageBreadcrumb";
import T from "./T";

type StatusFilter = "all" | "blocked" | "lifted";
type ChannelFilter = "all" | VerificationLimitChannel;

const siteWideTitles: Record<SiteWideLimitScope, string> = {
  sms: "短信验证码（全站）",
  internationalSms: "国际短信验证码（全站）",
  email: "邮件验证码（全站）",
};

const windowLabels: Record<VerificationLimitWindow, string> = {
  hour: "1小时",
  day: "24小时",
  month: "30天",
};

const windowRestoreHints: Record<VerificationLimitWindow, string> = {
  hour: "1 小时后自动恢复",
  day: "24 小时后自动恢复",
  month: "30 天后自动恢复",
};

export function computeEffectiveStatus(
  windows: Array<VerificationWindowUsage | null>,
): "normal" | "blocked" | "lifted" {
  const active = windows.filter(
    (w): w is VerificationWindowUsage => w !== null,
  );
  if (active.some((w) => w.liftedUntil === null && w.count >= w.limit)) {
    return "blocked";
  }
  if (active.some((w) => w.liftedUntil !== null)) {
    return "lifted";
  }
  return "normal";
}

export function formatRemainingTime(
  liftedUntil: string,
  nowMs: number = Date.now(),
): string {
  const diffMs = Math.max(0, new Date(liftedUntil).getTime() - nowMs);
  const mins = Math.ceil(diffMs / 60000);
  if (mins < 60) {
    return `${mins} 分钟后恢复`;
  }
  const hours = Math.round((diffMs / 3600000) * 10) / 10;
  if (hours < 48) {
    return `${hours} 小时后恢复`;
  }
  const days = Math.round((diffMs / 86400000) * 10) / 10;
  return `${days} 天后恢复`;
}

function StatusBadge({ status }: { status: "normal" | "blocked" | "lifted" }) {
  if (status === "blocked") {
    return (
      <Badge colorScheme="red">
        <T>已达上限</T>
      </Badge>
    );
  }
  if (status === "lifted") {
    return (
      <Badge colorScheme="blue">
        <T>已临时解除</T>
      </Badge>
    );
  }
  return (
    <Badge colorScheme="green">
      <T>正常</T>
    </Badge>
  );
}

function ChannelTag({ channel }: { channel: VerificationLimitChannel }) {
  return (
    <Tag size="sm" colorScheme={channel === "sms" ? "purple" : "teal"}>
      <T>{channel === "sms" ? "短信" : "邮件"}</T>
    </Tag>
  );
}

function actionKey(input: VerificationLimitMutationInput): string {
  return `${input.scope}|${input.channel}|${input.subject}|${input.window}`;
}

function WindowActionCell({
  usage,
  input,
  busyKey,
  onLift,
  onRestore,
}: {
  usage: VerificationWindowUsage;
  input: VerificationLimitMutationInput;
  busyKey: string | null;
  onLift: (input: VerificationLimitMutationInput) => Promise<void>;
  onRestore: (input: VerificationLimitMutationInput) => Promise<void>;
}) {
  const key = actionKey(input);
  const isBusy = busyKey === key;
  const isLifted = usage.liftedUntil !== null;
  const isFull = usage.count >= usage.limit;

  return (
    <VStack align="start" spacing={1}>
      <HStack spacing={2}>
        <Text
          fontWeight="semibold"
          color={isLifted ? "blue.600" : isFull ? "red.600" : "gray.800"}
        >
          {usage.count} / {usage.limit}
        </Text>
        {isLifted ? (
          <Button
            size="xs"
            variant="outline"
            colorScheme="blue"
            isLoading={isBusy}
            onClick={() => void onRestore(input)}
          >
            <T>恢复限制</T>
          </Button>
        ) : (
          <Tooltip label={windowRestoreHints[input.window]}>
            <Button
              size="xs"
              variant={isFull ? "solid" : "outline"}
              colorScheme={isFull ? "red" : "gray"}
              isLoading={isBusy}
              onClick={() => void onLift(input)}
            >
              <T>临时解除</T>
            </Button>
          </Tooltip>
        )}
      </HStack>
      {usage.liftedUntil && (
        <Text fontSize="xs" color="blue.600">
          {formatRemainingTime(usage.liftedUntil)}（
          {moment(usage.liftedUntil).format("MM-DD HH:mm")}）
        </Text>
      )}
    </VStack>
  );
}

function SiteWideCard({
  item,
  busyKey,
  onLift,
  onRestore,
}: {
  item: SiteWideLimitUsage;
  busyKey: string | null;
  onLift: (input: VerificationLimitMutationInput) => Promise<void>;
  onRestore: (input: VerificationLimitMutationInput) => Promise<void>;
}) {
  const channel: VerificationLimitChannel =
    item.scope === "email" ? "email" : "sms";
  const status = computeEffectiveStatus([item.hour, item.day, item.month]);
  const windows: Array<{
    window: VerificationLimitWindow;
    usage: VerificationWindowUsage;
  }> = [
    { window: "hour", usage: item.hour },
    { window: "day", usage: item.day },
    ...(item.month ? [{ window: "month" as const, usage: item.month }] : []),
  ];

  return (
    <Box
      borderWidth="1px"
      borderRadius="md"
      p={4}
      bg="white"
      data-testid={`sitewide-card-${item.scope}`}
    >
      <Flex justify="space-between" align="center" mb={3}>
        <Heading size="sm">
          <T>{siteWideTitles[item.scope]}</T>
        </Heading>
        <StatusBadge status={status} />
      </Flex>
      <VStack align="stretch" spacing={3}>
        {windows.map(({ window, usage }) => {
          const pct =
            usage.limit > 0
              ? Math.min(100, Math.round((usage.count / usage.limit) * 100))
              : 100;
          const isLifted = usage.liftedUntil !== null;
          const scheme = isLifted
            ? "blue"
            : usage.count >= usage.limit
              ? "red"
              : pct >= 80
                ? "orange"
                : "green";
          const input: VerificationLimitMutationInput = {
            scope: item.scope as VerificationLimitScope,
            channel,
            subject: "",
            window,
          };
          return (
            <Box key={window}>
              <Flex justify="space-between" align="center" mb={1}>
                <Text fontSize="sm" color="gray.600">
                  <T>{windowLabels[window]}</T>
                </Text>
                <WindowActionCell
                  usage={usage}
                  input={input}
                  busyKey={busyKey}
                  onLift={onLift}
                  onRestore={onRestore}
                />
              </Flex>
              <Progress
                value={pct}
                size="xs"
                colorScheme={scheme}
                borderRadius="sm"
              />
            </Box>
          );
        })}
      </VStack>
    </Box>
  );
}

export type VerificationLimitsAdminProps = {
  dashboard: VerificationLimitDashboard;
  searchedUsers?: SearchedUserForLimit[];
  userSearchQuery: string;
  onUserSearchQueryChange: (q: string) => void;
  isRefreshing?: boolean;
  onRefresh: () => void;
  onLift: (input: VerificationLimitMutationInput) => Promise<void>;
  onRestore: (input: VerificationLimitMutationInput) => Promise<void>;
};

export default function VerificationLimitsAdmin({
  dashboard,
  searchedUsers = [],
  userSearchQuery,
  onUserSearchQueryChange,
  isRefreshing = false,
  onRefresh,
  onLift,
  onRestore,
}: VerificationLimitsAdminProps) {
  const [busyKey, setBusyKey] = useState<string | null>(null);

  const [targetChannelFilter, setTargetChannelFilter] =
    useState<ChannelFilter>("all");
  const [targetStatusFilter, setTargetStatusFilter] =
    useState<StatusFilter>("all");
  const [manualTargetChannel, setManualTargetChannel] =
    useState<VerificationLimitChannel>("sms");
  const [manualTargetValue, setManualTargetValue] = useState("");
  const [manualTargetWindow, setManualTargetWindow] = useState<"hour" | "day">(
    "hour",
  );

  const [ipSearch, setIpSearch] = useState("");
  const [ipChannelFilter, setIpChannelFilter] = useState<ChannelFilter>("all");
  const [ipStatusFilter, setIpStatusFilter] = useState<StatusFilter>("all");
  const [manualIpChannel, setManualIpChannel] =
    useState<VerificationLimitChannel>("sms");
  const [manualIpValue, setManualIpValue] = useState("");
  const [manualIpWindow, setManualIpWindow] = useState<"hour" | "day">("hour");

  const handleLift = async (input: VerificationLimitMutationInput) => {
    const key = actionKey(input);
    setBusyKey(key);
    try {
      await onLift(input);
      toast.success(`已临时解除限制（${windowRestoreHints[input.window]}）`);
    } finally {
      setBusyKey(null);
    }
  };

  const handleRestore = async (input: VerificationLimitMutationInput) => {
    const key = actionKey(input);
    setBusyKey(key);
    try {
      await onRestore(input);
      toast.success("已恢复配额限制");
    } finally {
      setBusyKey(null);
    }
  };

  const filteredTargets = useMemo(() => {
    const q = userSearchQuery.trim().toLowerCase();
    return dashboard.targets.filter((row: TargetLimitUsage) => {
      if (
        targetChannelFilter !== "all" &&
        row.channel !== targetChannelFilter
      ) {
        return false;
      }
      const status = computeEffectiveStatus([row.hour, row.day]);
      if (targetStatusFilter !== "all" && status !== targetStatusFilter) {
        return false;
      }
      if (!q) return true;
      const nameMatch = (row.user?.name ?? "").toLowerCase().includes(q);
      return nameMatch || row.target.toLowerCase().includes(q);
    });
  }, [
    dashboard.targets,
    userSearchQuery,
    targetChannelFilter,
    targetStatusFilter,
  ]);

  const filteredIps = useMemo(() => {
    const q = ipSearch.trim().toLowerCase();
    return dashboard.ips.filter((row: IpLimitUsage) => {
      if (ipChannelFilter !== "all" && row.channel !== ipChannelFilter) {
        return false;
      }
      const status = computeEffectiveStatus([row.hour, row.day]);
      if (ipStatusFilter !== "all" && status !== ipStatusFilter) {
        return false;
      }
      return !q || row.ip.toLowerCase().includes(q);
    });
  }, [dashboard.ips, ipSearch, ipChannelFilter, ipStatusFilter]);

  const submitManualTargetLift = async () => {
    const trimmed = manualTargetValue.trim();
    if (!trimmed) return;
    await handleLift({
      scope: "target",
      channel: manualTargetChannel,
      subject: trimmed,
      window: manualTargetWindow,
    });
    setManualTargetValue("");
  };

  const submitManualIpLift = async () => {
    const trimmed = manualIpValue.trim();
    if (!trimmed) return;
    await handleLift({
      scope: "ip",
      channel: manualIpChannel,
      subject: trimmed,
      window: manualIpWindow,
    });
    setManualIpValue("");
  };

  return (
    <VStack align="stretch" spacing={sectionSpacing} pb={sectionSpacing}>
      <Flex justify="space-between" align="center" wrap="wrap" gap={2}>
        <PageBreadcrumb current="验证码配额" mb={0} />
        <HStack spacing={3}>
          <Text fontSize="sm" color="gray.500">
            <T>更新于</T> {moment(dashboard.generatedAt).format("HH:mm:ss")}
          </Text>
          <Button
            size="sm"
            leftIcon={<RepeatIcon />}
            onClick={onRefresh}
            isLoading={isRefreshing}
          >
            <T>刷新</T>
          </Button>
        </HStack>
      </Flex>

      <Text fontSize="sm" color="gray.600">
        <T>展示用户主动触发的验证码配额用量（系统通知不受此限制）。</T>
        <T>临时解除任意限额后，系统会在对应时间窗口结束后自动恢复限制。</T>
      </Text>

      <Box>
        <Heading size="md" mb={componentSpacing}>
          <T>全站配额概览</T>
        </Heading>
        <SimpleGrid columns={{ base: 1, lg: 3 }} spacing={componentSpacing}>
          {dashboard.siteWide.map((item) => (
            <SiteWideCard
              key={item.scope}
              item={item}
              busyKey={busyKey}
              onLift={handleLift}
              onRestore={handleRestore}
            />
          ))}
        </SimpleGrid>
      </Box>

      <Divider />

      <Box>
        <Heading size="md" mb={componentSpacing}>
          <T>按用户（手机号 / 邮箱）配额</T>
        </Heading>
        <Stack direction={{ base: "column", md: "row" }} spacing={3} mb={3}>
          <Input
            maxW={{ md: "320px" }}
            placeholder="搜索姓名、手机号或邮箱..."
            value={userSearchQuery}
            onChange={(e) => onUserSearchQueryChange(e.target.value)}
            data-testid="target-search-input"
          />
          <Select
            maxW={{ md: "150px" }}
            value={targetChannelFilter}
            onChange={(e) =>
              setTargetChannelFilter(e.target.value as ChannelFilter)
            }
          >
            <option value="all">全部渠道</option>
            <option value="sms">短信</option>
            <option value="email">邮件</option>
          </Select>
          <Select
            maxW={{ md: "160px" }}
            value={targetStatusFilter}
            onChange={(e) =>
              setTargetStatusFilter(e.target.value as StatusFilter)
            }
          >
            <option value="all">全部状态</option>
            <option value="blocked">已达上限</option>
            <option value="lifted">已临时解除</option>
          </Select>
        </Stack>

        {searchedUsers.length > 0 && (
          <Box
            borderWidth="1px"
            borderRadius="md"
            p={3}
            mb={3}
            bg="gray.50"
            data-testid="searched-users-box"
          >
            <Text fontSize="xs" color="gray.600" mb={2}>
              <T>匹配的注册用户（可直接为其手机号或邮箱临时解除限制）：</T>
            </Text>
            <VStack align="stretch" spacing={2}>
              {searchedUsers.map((u) => (
                <Wrap key={u.id} align="center" spacing={2}>
                  <WrapItem>
                    <Link
                      as={NextLink}
                      href={`/profiles/${u.id}`}
                      fontWeight="semibold"
                    >
                      {formatUserName(u.name)}
                    </Link>
                  </WrapItem>
                  {u.phone && (
                    <WrapItem>
                      <HStack spacing={1}>
                        <Text fontSize="sm" fontFamily="monospace">
                          {u.phone}
                        </Text>
                        <Button
                          size="xs"
                          variant="outline"
                          onClick={() =>
                            void handleLift({
                              scope: "target",
                              channel: "sms",
                              subject: u.phone!,
                              window: "hour",
                            })
                          }
                        >
                          <T>解除短信 1小时</T>
                        </Button>
                        <Button
                          size="xs"
                          variant="outline"
                          onClick={() =>
                            void handleLift({
                              scope: "target",
                              channel: "sms",
                              subject: u.phone!,
                              window: "day",
                            })
                          }
                        >
                          <T>解除短信 24小时</T>
                        </Button>
                      </HStack>
                    </WrapItem>
                  )}
                  {u.email && (
                    <WrapItem>
                      <HStack spacing={1}>
                        <Text fontSize="sm" fontFamily="monospace">
                          {u.email}
                        </Text>
                        <Button
                          size="xs"
                          variant="outline"
                          onClick={() =>
                            void handleLift({
                              scope: "target",
                              channel: "email",
                              subject: u.email!,
                              window: "hour",
                            })
                          }
                        >
                          <T>解除邮件 1小时</T>
                        </Button>
                        <Button
                          size="xs"
                          variant="outline"
                          onClick={() =>
                            void handleLift({
                              scope: "target",
                              channel: "email",
                              subject: u.email!,
                              window: "day",
                            })
                          }
                        >
                          <T>解除邮件 24小时</T>
                        </Button>
                      </HStack>
                    </WrapItem>
                  )}
                </Wrap>
              ))}
            </VStack>
          </Box>
        )}

        <Stack
          direction={{ base: "column", md: "row" }}
          spacing={2}
          mb={3}
          align={{ md: "center" }}
        >
          <Text fontSize="sm" color="gray.600" whiteSpace="nowrap">
            <T>指定手机号/邮箱临时解除：</T>
          </Text>
          <Select
            size="sm"
            maxW={{ md: "110px" }}
            value={manualTargetChannel}
            onChange={(e) =>
              setManualTargetChannel(e.target.value as VerificationLimitChannel)
            }
          >
            <option value="sms">短信</option>
            <option value="email">邮件</option>
          </Select>
          <Input
            size="sm"
            maxW={{ md: "260px" }}
            placeholder={
              manualTargetChannel === "sms"
                ? "+8613800138000"
                : "user@example.com"
            }
            value={manualTargetValue}
            onChange={(e) => setManualTargetValue(e.target.value)}
            data-testid="manual-target-input"
          />
          <Select
            size="sm"
            maxW={{ md: "120px" }}
            value={manualTargetWindow}
            onChange={(e) =>
              setManualTargetWindow(e.target.value as "hour" | "day")
            }
          >
            <option value="hour">1小时</option>
            <option value="day">24小时</option>
          </Select>
          <Button
            size="sm"
            variant="brand"
            isDisabled={!manualTargetValue.trim()}
            onClick={() => void submitManualTargetLift()}
            data-testid="manual-target-submit"
          >
            <T>临时解除</T>
          </Button>
        </Stack>

        <TableContainer borderWidth="1px" borderRadius="md" bg="white">
          <Table size="sm">
            <Thead>
              <Tr>
                <Th>
                  <T>用户</T>
                </Th>
                <Th>
                  <T>渠道</T>
                </Th>
                <Th>
                  <T>手机号 / 邮箱</T>
                </Th>
                <Th>
                  <T>状态</T>
                </Th>
                <Th>
                  <T>1小时限额</T>
                </Th>
                <Th>
                  <T>24小时限额</T>
                </Th>
                <Th>
                  <T>最近发送</T>
                </Th>
              </Tr>
            </Thead>
            <Tbody>
              {filteredTargets.length === 0 ? (
                <Tr>
                  <Td colSpan={7} textAlign="center" py={6} color="gray.500">
                    <T>过去 24 小时内暂无记录</T>
                  </Td>
                </Tr>
              ) : (
                filteredTargets.map((row) => {
                  const status = computeEffectiveStatus([row.hour, row.day]);
                  return (
                    <Tr
                      key={`${row.channel}:${row.target}`}
                      data-testid={`target-row-${row.channel}-${row.target}`}
                    >
                      <Td>
                        {row.user ? (
                          <Link
                            as={NextLink}
                            href={`/profiles/${row.user.id}`}
                            fontWeight="medium"
                          >
                            {formatUserName(row.user.name)}
                          </Link>
                        ) : (
                          <Tag size="sm" colorScheme="gray">
                            <T>未注册</T>
                          </Tag>
                        )}
                      </Td>
                      <Td>
                        <ChannelTag channel={row.channel} />
                      </Td>
                      <Td fontFamily="monospace">{row.target}</Td>
                      <Td>
                        <StatusBadge status={status} />
                      </Td>
                      <Td>
                        <WindowActionCell
                          usage={row.hour}
                          input={{
                            scope: "target",
                            channel: row.channel,
                            subject: row.target,
                            window: "hour",
                          }}
                          busyKey={busyKey}
                          onLift={handleLift}
                          onRestore={handleRestore}
                        />
                      </Td>
                      <Td>
                        <WindowActionCell
                          usage={row.day}
                          input={{
                            scope: "target",
                            channel: row.channel,
                            subject: row.target,
                            window: "day",
                          }}
                          busyKey={busyKey}
                          onLift={handleLift}
                          onRestore={handleRestore}
                        />
                      </Td>
                      <Td color="gray.600">
                        {row.lastSentAt
                          ? moment(row.lastSentAt).format("MM-DD HH:mm:ss")
                          : "-"}
                      </Td>
                    </Tr>
                  );
                })
              )}
            </Tbody>
          </Table>
        </TableContainer>
      </Box>

      <Divider />

      <Box>
        <Heading size="md" mb={componentSpacing}>
          <T>按 IP 地址配额</T>
        </Heading>
        <Stack direction={{ base: "column", md: "row" }} spacing={3} mb={3}>
          <Input
            maxW={{ md: "320px" }}
            placeholder="搜索 IP 或 IPv6 /64 网段..."
            value={ipSearch}
            onChange={(e) => setIpSearch(e.target.value)}
            data-testid="ip-search-input"
          />
          <Select
            maxW={{ md: "150px" }}
            value={ipChannelFilter}
            onChange={(e) =>
              setIpChannelFilter(e.target.value as ChannelFilter)
            }
          >
            <option value="all">全部渠道</option>
            <option value="sms">短信</option>
            <option value="email">邮件</option>
          </Select>
          <Select
            maxW={{ md: "160px" }}
            value={ipStatusFilter}
            onChange={(e) => setIpStatusFilter(e.target.value as StatusFilter)}
          >
            <option value="all">全部状态</option>
            <option value="blocked">已达上限</option>
            <option value="lifted">已临时解除</option>
          </Select>
        </Stack>

        <Stack
          direction={{ base: "column", md: "row" }}
          spacing={2}
          mb={3}
          align={{ md: "center" }}
        >
          <Text fontSize="sm" color="gray.600" whiteSpace="nowrap">
            <T>指定 IP 临时解除：</T>
          </Text>
          <Select
            size="sm"
            maxW={{ md: "110px" }}
            value={manualIpChannel}
            onChange={(e) =>
              setManualIpChannel(e.target.value as VerificationLimitChannel)
            }
          >
            <option value="sms">短信</option>
            <option value="email">邮件</option>
          </Select>
          <Input
            size="sm"
            maxW={{ md: "260px" }}
            placeholder="203.0.113.7 或 2001:db8:1:2::1"
            value={manualIpValue}
            onChange={(e) => setManualIpValue(e.target.value)}
            data-testid="manual-ip-input"
          />
          <Select
            size="sm"
            maxW={{ md: "120px" }}
            value={manualIpWindow}
            onChange={(e) =>
              setManualIpWindow(e.target.value as "hour" | "day")
            }
          >
            <option value="hour">1小时</option>
            <option value="day">24小时</option>
          </Select>
          <Button
            size="sm"
            variant="brand"
            isDisabled={!manualIpValue.trim()}
            onClick={() => void submitManualIpLift()}
            data-testid="manual-ip-submit"
          >
            <T>临时解除</T>
          </Button>
        </Stack>

        <TableContainer borderWidth="1px" borderRadius="md" bg="white">
          <Table size="sm">
            <Thead>
              <Tr>
                <Th>
                  <T>渠道</T>
                </Th>
                <Th>
                  <T>IP / 网段</T>
                </Th>
                <Th>
                  <T>24h 关联目标数</T>
                </Th>
                <Th>
                  <T>状态</T>
                </Th>
                <Th>
                  <T>1小时限额</T>
                </Th>
                <Th>
                  <T>24小时限额</T>
                </Th>
                <Th>
                  <T>最近发送</T>
                </Th>
              </Tr>
            </Thead>
            <Tbody>
              {filteredIps.length === 0 ? (
                <Tr>
                  <Td colSpan={7} textAlign="center" py={6} color="gray.500">
                    <T>过去 24 小时内暂无记录</T>
                  </Td>
                </Tr>
              ) : (
                filteredIps.map((row) => {
                  const status = computeEffectiveStatus([row.hour, row.day]);
                  return (
                    <Tr
                      key={`${row.channel}:${row.ip}`}
                      data-testid={`ip-row-${row.channel}-${row.ip}`}
                    >
                      <Td>
                        <ChannelTag channel={row.channel} />
                      </Td>
                      <Td fontFamily="monospace">{row.ip}</Td>
                      <Td>{row.distinctTargets}</Td>
                      <Td>
                        <StatusBadge status={status} />
                      </Td>
                      <Td>
                        <WindowActionCell
                          usage={row.hour}
                          input={{
                            scope: "ip",
                            channel: row.channel,
                            subject: row.ip,
                            window: "hour",
                          }}
                          busyKey={busyKey}
                          onLift={handleLift}
                          onRestore={handleRestore}
                        />
                      </Td>
                      <Td>
                        <WindowActionCell
                          usage={row.day}
                          input={{
                            scope: "ip",
                            channel: row.channel,
                            subject: row.ip,
                            window: "day",
                          }}
                          busyKey={busyKey}
                          onLift={handleLift}
                          onRestore={handleRestore}
                        />
                      </Td>
                      <Td color="gray.600">
                        {row.lastSentAt
                          ? moment(row.lastSentAt).format("MM-DD HH:mm:ss")
                          : "-"}
                      </Td>
                    </Tr>
                  );
                })
              )}
            </Tbody>
          </Table>
        </TableContainer>
      </Box>
    </VStack>
  );
}
