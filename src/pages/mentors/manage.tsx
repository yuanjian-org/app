import {
  Table,
  Th,
  Tr,
  Td,
  TableContainer,
  Thead,
  Tbody,
  Text,
  Tag,
  Checkbox,
  Box,
  Wrap,
  WrapItem,
  Heading,
  Tooltip,
} from "@chakra-ui/react";
import Loader from "components/Loader";
import { trpcNext } from "trpc";
import { componentSpacing, pageMarginX } from "theme/metrics";
import { isPermitted } from "shared/Role";
import User from "shared/User";
import { UserProfile } from "shared/UserProfile";
import { fullPage } from "AppPage";
import { useState } from "react";
import TruncatedTextWithTooltip from "components/TruncatedTextWithTooltip";
import TopBar, { topBarPaddings } from "components/TopBar";
import { okTextColor, warningTextColor } from "theme/colors";
import { defaultMentorCapacity, MentorPreference } from "shared/UserPreference";
import getI18nProps from "components/getI18nProps";
import T from "components/T";
import {
  UserContactCells,
  UserContactHeaderCells,
  UserDemographicsCells,
  UserDemographicsHeaderCells,
  UserExamCells,
  UserExamHeaderCells,
  UserNameAndRoleCells,
  UserNameAndRoleHeaderCells,
} from "components/UserStatsCells";

const title = "导师档案";

export default fullPage(() => {
  const [showOnlyWithCapacity, setShowOnlyWithCapacity] = useState(false);
  const [showMatchState, setShowMatchState] = useState(false);

  return (
    <>
      <TopBar {...topBarPaddings()}>
        <Wrap spacing={componentSpacing}>
          <WrapItem>
            <Heading size="md">{title}</Heading>
          </WrapItem>
          <WrapItem>
            <Checkbox
              isChecked={showOnlyWithCapacity}
              onChange={(e) => setShowOnlyWithCapacity(e.target.checked)}
            >
              <T>仅显示有剩余容量的一对一导师</T>
            </Checkbox>
          </WrapItem>
          <WrapItem>
            <Checkbox
              isChecked={showMatchState}
              onChange={(e) => setShowMatchState(e.target.checked)}
            >
              <T>显示师生匹配状态</T>
            </Checkbox>
          </WrapItem>
        </Wrap>
      </TopBar>

      <Box mx={pageMarginX} mt={pageMarginX}>
        <Mentors
          showOnlyWithCapacity={showOnlyWithCapacity}
          showMatchState={showMatchState}
        />
      </Box>
    </>
  );
}, title);

function Mentors({
  showOnlyWithCapacity,
  showMatchState,
}: {
  showOnlyWithCapacity: boolean;
  showMatchState: boolean;
}) {
  const { data: stats } = trpcNext.users.listMentorStats.useQuery();

  return !stats ? (
    <Loader />
  ) : (
    <TableContainer>
      <Table size="sm">
        <Thead>
          <Tr>
            <UserNameAndRoleHeaderCells nameLabel="导师" />
            {showMatchState && (
              <Th color="brand.c">
                <T>交流反馈状态</T>
              </Th>
            )}
            <Th>
              <T>学生容量</T>
            </Th>
            <Th>
              <T>学生数量</T>
            </Th>
            <Th>
              <T>剩余容量</T>
            </Th>
            <UserExamHeaderCells secondExamLabel="导师手册评测" />
            <Th>
              <T>已设偏好</T>
            </Th>
            <Th>
              <T>文字偏好</T>
            </Th>
            <UserDemographicsHeaderCells />
            <UserContactHeaderCells />
          </Tr>
        </Thead>

        <Tbody>
          {stats
            .filter(
              (s) =>
                !showOnlyWithCapacity ||
                (cap(s.preference) - s.mentorships > 0 &&
                  !isPermitted(s.user.roles, "TransactionalMentor")),
            )
            .map((s) => (
              <MentorRow
                key={s.user.id}
                user={s.user}
                mentorships={s.mentorships}
                preference={s.preference}
                profile={s.profile}
                showMatchState={showMatchState}
              />
            ))}
          <SumsRow stats={stats} />
        </Tbody>
      </Table>
    </TableContainer>
  );
}

function SumsRow({
  stats,
}: {
  stats: {
    preference: MentorPreference;
    mentorships: number;
  }[];
}) {
  const totalCap = stats.reduce((acc, cur) => acc + cap(cur.preference), 0);
  const totalMentorships = stats.reduce((acc, cur) => acc + cur.mentorships, 0);
  return (
    <Tr>
      {/* 导师 */}
      <SumCell n={stats.length} />
      <Td></Td>
      <Td></Td>
      {/* 学生容量 */}
      <SumCell n={totalCap} />
      {/* 学生数量 */}
      <SumCell n={totalMentorships} />
      {/* 剩余容量 */}
      <SumCell n={totalCap - totalMentorships} />
    </Tr>
  );
}

function SumCell({ n }: { n: number }) {
  return (
    <Td>
      <Text fontSize="sm" color="gray" marginTop={componentSpacing}>
        <b>
          <T>共</T> {n}
        </b>
      </Text>
    </Td>
  );
}

function cap(pref: MentorPreference): number {
  return pref.最多匹配学生 ?? defaultMentorCapacity;
}

function MentorRow({
  user,
  profile,
  preference,
  mentorships,
  showMatchState,
}: {
  user: User;
  mentorships: number;
  preference: MentorPreference;
  profile: UserProfile;
  showMatchState: boolean;
}) {
  const capacity = cap(preference);
  const isDefaultCapacity = preference.最多匹配学生 === undefined;

  return (
    <Tr _hover={{ bg: "white" }}>
      {/* 导师与角色 */}
      <UserNameAndRoleCells user={user} />

      {/* 师生匹配状态 */}
      {showMatchState && <MentorMatchFeedbackStateCell mentorId={user.id} />}

      {/* 学生容量 */}
      <Td>
        {capacity}
        {isDefaultCapacity && `（默认）`}
      </Td>

      {/* 学生数量 */}
      <Td>{mentorships}</Td>

      {/* 剩余容量 */}
      <Td>{capacity - mentorships}</Td>

      {/* 通讯原则与导师手册评测 */}
      <UserExamCells userId={user.id} secondExamKey="handbookExam" />

      {/* 已设偏好 */}
      <Td>
        {preference.学生特质 ? (
          <Tag colorScheme="green">
            <T>是</T>
          </Tag>
        ) : (
          <Tag colorScheme="red">
            <T>否</T>
          </Tag>
        )}
      </Td>

      {/* 文字偏好 */}
      <Td>
        <TruncatedTextWithTooltip text={preference.学生特质?.其他} />
      </Td>

      {/* 性别与坐标 */}
      <UserDemographicsCells profile={profile} />

      {/* 微信与拼音 */}
      <UserContactCells user={user} />
    </Tr>
  );
}

function MentorMatchFeedbackStateCell({ mentorId }: { mentorId: string }) {
  const { data } = trpcNext.matchFeedback.getLastMentorMatchFeedback.useQuery({
    mentorId,
  });

  const total = data?.mentees.length ?? 0;
  const [choices, reasons] = data?.mentees.reduce(
    ([choices, reasons], m) => {
      if (m.choice) choices += 1;
      if (m.reason) reasons += 1;
      return [choices, reasons];
    },
    [0, 0],
  ) ?? [0, 0];

  return (
    <MatchFeedbackStateCell
      loading={data === undefined}
      total={total}
      scores={choices}
      reasons={reasons}
    />
  );
}

export function MatchFeedbackStateCell({
  loading,
  total,
  scores,
  reasons,
}: {
  loading: boolean;
  total: number;
  scores: number;
  reasons: number;
}) {
  return (
    <Td>
      {loading ? (
        <Text />
      ) : total === 0 ? (
        <Text color="gray">
          <T>无反馈表</T>
        </Text>
      ) : (
        <Tooltip label="匹配数量 / 已评分数量 / 评分原因数量">
          <Text color={total == scores ? okTextColor : warningTextColor}>
            {total} / {scores} / {reasons}
          </Text>
        </Tooltip>
      )}
    </Td>
  );
}
export const getStaticProps = getI18nProps;
