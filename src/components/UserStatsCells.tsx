import { Link, Tag, Td, Text, Th } from "@chakra-ui/react";
import { ChevronRightIcon } from "@chakra-ui/icons";
import NextLink from "next/link";
import { trpcNext } from "trpc";
import Role, { displayName, isPermitted } from "shared/Role";
import User, { getUserUrl } from "shared/User";
import { UserProfile } from "shared/UserProfile";
import { formatUserName } from "shared/strings/formatUserName";
import { toPinyin } from "shared/strings/toPinyin";
import ExamPassDateText from "components/ExamPassDateText";
import TruncatedTextWithTooltip from "components/TruncatedTextWithTooltip";
import T from "components/T";

const roleTagColors: { role: Role; color: string }[] = [
  { role: "TransactionalMentor", color: "red" },
  { role: "SeniorMentor", color: "blue" },
  { role: "Mentor", color: "teal" },
  { role: "Volunteer", color: "orange" },
];

/**
 * Renders the highest-priority role badge for a user in staff stats tables.
 */
export function RoleTag({ roles }: { roles: Role[] }) {
  const match = roleTagColors.find(({ role }) => isPermitted(roles, role));
  return (
    match && <Tag colorScheme={match.color}>{displayName(match.role)}</Tag>
  );
}

/**
 * Renders header cells for the user name and role columns.
 */
export function UserNameAndRoleHeaderCells({
  nameLabel,
}: {
  nameLabel: string;
}) {
  return (
    <>
      <Th>
        <T>{nameLabel}</T>
      </Th>
      <Th>
        <T>角色</T>
      </Th>
    </>
  );
}

/**
 * Renders the user profile link cell and role tag cell.
 */
export function UserNameAndRoleCells({
  user,
  strikethrough,
}: {
  user: User;
  strikethrough?: boolean;
}) {
  return (
    <>
      <Td>
        <Link as={NextLink} href={getUserUrl(user)}>
          <Text
            as="span"
            style={
              strikethrough
                ? { textDecoration: "line-through", color: "gray" }
                : { fontWeight: "bold" }
            }
          >
            {formatUserName(user.name)} <ChevronRightIcon />
          </Text>
        </Link>
      </Td>
      <Td>
        <RoleTag roles={user.roles} />
      </Td>
    </>
  );
}

/**
 * Renders header cells for the comms exam and role-specific exam columns.
 */
export function UserExamHeaderCells({
  secondExamLabel,
}: {
  secondExamLabel: string;
}) {
  return (
    <>
      <Th>
        <T>通讯原则评测</T>
      </Th>
      <Th>
        <T>{secondExamLabel}</T>
      </Th>
    </>
  );
}

/**
 * Fetches user state and renders exam pass date cells for comms and a second
 * exam.
 */
export function UserExamCells({
  userId,
  secondExamKey,
}: {
  userId: string;
  secondExamKey: "handbookExam" | "menteeInterviewerExam";
}) {
  const { data: state } = trpcNext.users.getUserState.useQuery({
    userId,
  });

  return (
    <>
      <Td>{state && <ExamPassDateText lastPassed={state.commsExam} />}</Td>
      <Td>{state && <ExamPassDateText lastPassed={state[secondExamKey]} />}</Td>
    </>
  );
}

/**
 * Renders header cells for gender and location columns.
 */
export function UserDemographicsHeaderCells() {
  return (
    <>
      <Th>
        <T>性别</T>
      </Th>
      <Th>
        <T>坐标</T>
      </Th>
    </>
  );
}

/**
 * Renders gender and location cells from a user's profile.
 */
export function UserDemographicsCells({ profile }: { profile: UserProfile }) {
  return (
    <>
      <Td>{profile.性别}</Td>
      <Td>
        <TruncatedTextWithTooltip text={profile.现居住地} />
      </Td>
    </>
  );
}

/**
 * Renders header cells for WeChat ID and pinyin search columns.
 */
export function UserContactHeaderCells() {
  return (
    <>
      <Th>
        <T>微信</T>
      </Th>
      <Th>
        <T>拼音（便于查找）</T>
      </Th>
    </>
  );
}

/**
 * Renders WeChat ID and pinyin search cells for a user.
 */
export function UserContactCells({ user }: { user: User }) {
  return (
    <>
      <Td>{user.wechat}</Td>
      <Td translate="no" className="notranslate">
        {toPinyin(user.name ?? "")}
      </Td>
    </>
  );
}
