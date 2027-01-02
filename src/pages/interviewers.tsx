import {
  Table,
  Th,
  Tr,
  Td,
  TableContainer,
  Thead,
  Tbody,
  Text,
  Flex,
  Switch,
} from "@chakra-ui/react";
import Loader from "components/Loader";
import trpc, { trpcNext } from "trpc";
import { sectionSpacing } from "theme/metrics";
import { displayName, isPermitted } from "shared/Role";
import { useMyRoles } from "useMe";
import User from "shared/User";
import { InterviewerPreference } from "shared/UserPreference";
import { UserProfile } from "shared/UserProfile";
import { widePage } from "AppPage";
import moment from "moment";
import { optInInterviewerText } from "./preferences/[userId]";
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

export default widePage(() => {
  const { data: stats, refetch } =
    trpcNext.interviews.listInterviewerStats.useQuery();

  return !stats ? (
    <Loader />
  ) : (
    <Flex direction="column" gap={sectionSpacing}>
      <Text>
        <T>以下列表包括所有</T>
        {displayName("Mentor")}
        <T>和在偏好设置中勾选了“</T>
        {optInInterviewerText}
        <T>”的</T>
        {displayName("Volunteer")}。
      </Text>
      <TableContainer>
        <Table size="sm">
          <Thead>
            <Tr>
              <Th>
                <T>避免</T>
              </Th>
              <UserNameAndRoleHeaderCells nameLabel="面试官" />
              <Th>
                <T>面试总量</T>
              </Th>
              <Th>
                <T>一对一学生数</T>
              </Th>
              <Th>
                <T>面试限制</T>
              </Th>
              <UserDemographicsHeaderCells />
              <UserExamHeaderCells secondExamLabel="面试标准评测" />
              <UserContactHeaderCells />
            </Tr>
          </Thead>

          <Tbody>
            {stats
              .sort((a, b) => {
                const diff = a.interviews - b.interviews;
                if (diff !== 0) return diff;
                // Compare ID to semi-randomize the order.
                return a.user.id.localeCompare(b.user.id);
              })
              .map((s) => (
                <Row
                  key={s.user.id}
                  user={s.user}
                  interviews={s.interviews}
                  ongoingRelationalMentorships={s.ongoingRelationalMentorships}
                  preference={s.preference}
                  profile={s.profile}
                  avoid={s.avoid}
                  refetch={refetch}
                />
              ))}
          </Tbody>
        </Table>

        <Text fontSize="sm" color="gray" marginTop={sectionSpacing}>
          <T>共</T> <b>{stats.length}</b> <T>名</T>
        </Text>
      </TableContainer>
    </Flex>
  );
}, "面试官");

function Row({
  user,
  interviews,
  ongoingRelationalMentorships,
  preference,
  profile,
  avoid,
  refetch,
}: {
  user: User;
  interviews: number;
  ongoingRelationalMentorships: number;
  preference: InterviewerPreference;
  profile: UserProfile;
  avoid: boolean;
  refetch: () => void;
}) {
  const myRoles = useMyRoles();
  const canEdit = isPermitted(myRoles, "MentorshipAdmin");

  const limit = preference.limit;

  const saveAvoid = async (avoid: boolean) => {
    await trpc.interviews.avoidAsInterviewer.mutate({
      userId: user.id,
      avoid,
    });
    refetch();
  };

  return (
    <Tr _hover={{ bg: "white" }}>
      {/* 避免 */}
      <Td>
        <Switch
          isChecked={avoid}
          isDisabled={!canEdit}
          onChange={(e) => saveAvoid(e.target.checked)}
        />
      </Td>
      {/* 面试官与角色 */}
      <UserNameAndRoleCells user={user} strikethrough={avoid} />

      {/* 面试总量 */}
      <Td>{interviews}</Td>

      {/* 一对一学生数 */}
      <Td>{ongoingRelationalMentorships}</Td>

      {/* 面试限制 */}
      <Td>
        {limit && (
          <Text as={moment().isAfter(moment(limit.until)) ? "s" : undefined}>
            {/* slice() to trim a full date-time string to just the date string
             */}
            {`${limit.noMoreThan} 直到 ${limit.until.slice(0, 10)}`}
          </Text>
        )}
      </Td>

      {/* 性别与坐标 */}
      <UserDemographicsCells profile={profile} />

      {/* 通讯原则与面试标准评测 */}
      <UserExamCells userId={user.id} secondExamKey="menteeInterviewerExam" />

      {/* 微信与拼音 */}
      <UserContactCells user={user} />
    </Tr>
  );
}
export const getStaticProps = getI18nProps;
