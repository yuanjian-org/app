import {
  CardBody,
  Heading,
  TableContainer,
  Table,
  Thead,
  Tbody,
  Th,
  Tr,
  VStack,
  Text,
  Td,
  Radio,
  WrapItem,
  Wrap,
  Textarea,
  RadioGroup,
} from "@chakra-ui/react";
import { ResponsiveCard } from "components/ResponsiveCard";
import Loader from "components/Loader";
import PageBreadcrumb from "components/PageBreadcrumb";
import {
  MatchFeedback,
  MenteeMatchFeedback,
  MentorMatchFeedback,
  MentorMatchFeedbackChoice,
  mentorMatchFeedbackChoices,
} from "shared/MatchFeedback";
import { compareDate } from "shared/strings/compareDate";
import { prettifyDate } from "shared/strings/prettifyDate";
import { sectionSpacing } from "theme/metrics";
import trpc, { trpcNext } from "trpc";
import invariant from "shared/invariant";
import { MenteeLink, UserLink } from "components/UserChip";
import { SmallGrayText } from "components/SmallGrayText";
import { ReactNode, useEffect, useState } from "react";
import { MinUser } from "shared/User";
import Autosaver from "components/Autosaver";
import moment from "moment";
import { actionRequiredTextColor } from "theme/colors";
import getI18nProps from "components/getI18nProps";
import T from "components/T";

const title = "初次交流反馈";

export default function Page() {
  const { data } = trpcNext.matchFeedback.list.useQuery();
  const {
    editable,
    until,
    isLoading: isLoadingEditable,
  } = useMatchFeedbackEditableUntil();

  const [editableFeedback, setEditableFeedback] = useState<MatchFeedback>();
  useEffect(() => {
    // Do not set editable if it is already set, so new data does not override
    // it when reloaded. It can happen if, say, the user switches browser pages.
    if (editableFeedback) return;

    if (!isLoadingEditable && editable && data && data.length > 0) {
      setEditableFeedback(data[0].feedback);
    }
  }, [editableFeedback, data, isLoadingEditable, editable]);

  const save = async (data: MatchFeedback) => {
    await trpc.matchFeedback.updateLast.mutate(data);
  };

  return (
    <>
      <PageBreadcrumb current={title} />

      <VStack align="start" spacing={sectionSpacing} w="full">
        {!data || isLoadingEditable ? (
          <Loader />
        ) : data.length === 0 ? (
          <Text>
            <T>没有需要填写的反馈表。</T>
          </Text>
        ) : (
          data
            // Place the latest feedback at the top
            .sort((a, b) => compareDate(b.createdAt, a.createdAt))
            .map((fnc, idx) => {
              const f =
                idx == 0 && editableFeedback ? editableFeedback : fnc.feedback;
              const update =
                idx == 0 && editableFeedback ? setEditableFeedback : undefined;

              return (
                <>
                  {idx == 0 && !editable && (
                    <Text>
                      <T>反馈表已于</T> {until}
                      <T>关闭。</T>
                    </Text>
                  )}

                  {idx == 1 && (
                    <Heading size="md" my={sectionSpacing}>
                      <T>历史记录</T>
                    </Heading>
                  )}

                  {f.type == "Mentee" ? (
                    <MenteeFeedback
                      f={f as MenteeMatchFeedback}
                      update={update}
                    />
                  ) : (
                    <MentorFeedback
                      f={f as MentorMatchFeedback}
                      update={update}
                    />
                  )}
                </>
              );
            })
        )}
      </VStack>

      {editableFeedback && <Autosaver data={editableFeedback} onSave={save} />}
    </>
  );
}
Page.title = title;

function LargeTh({ children }: { children: ReactNode }) {
  return <Th fontSize="md">{children}</Th>;
}

function useMatchFeedbackEditableUntil() {
  const { data, isLoading } = trpcNext.globalConfigs.get.useQuery();

  const editable =
    data?.matchFeedbackEditableUntil !== undefined &&
    moment(data.matchFeedbackEditableUntil).isAfter(moment());
  const until =
    data?.matchFeedbackEditableUntil &&
    prettifyDate(data.matchFeedbackEditableUntil);

  return { editable, until, isLoading };
}

function FeedbackCard({
  editable,
  children,
}: {
  editable: boolean;
  children: ReactNode;
}) {
  const { until } = useMatchFeedbackEditableUntil();

  return (
    <ResponsiveCard w="full">
      <CardBody>
        <VStack align="start" spacing={sectionSpacing} w="full">
          {!editable && children}

          {editable && (
            <>
              <Text>
                {until && (
                  <>
                    <T>⚠️ 反馈表将于</T>{" "}
                    <Text
                      color={actionRequiredTextColor}
                      fontWeight="bold"
                      as="span"
                    >
                      {until}
                    </Text>{" "}
                    <T>自动关闭，请务必在此前完成反馈。</T>
                  </>
                )}
                建议在每次交流后第一时间内记录感受。反馈信息可以反复修改和补充。
              </Text>

              {children}

              <SmallGrayText>
                <T>系统会自动保存填写的内容。</T>
              </SmallGrayText>
            </>
          )}
        </VStack>
      </CardBody>
    </ResponsiveCard>
  );
}

type FeedbackRowItem = {
  id: string;
  user?: MinUser;
  reason?: string;
};

type RatingOption = {
  value: string;
  label: ReactNode;
};

function updateFeedbackItems<T extends { id: string }>(
  items: T[],
  updatedItem: T,
): T[] {
  // Maintain the order of the original list so the UI stays stable.
  return items.map((item) => (item.id === updatedItem.id ? updatedItem : item));
}

function FeedbackTable<Item extends FeedbackRowItem>({
  items,
  notice,
  userHeader,
  ratingHeader,
  reasonHeader,
  renderUserLink,
  ratingOptions,
  getRatingValue,
  setRatingValue,
  onUpdateItems,
}: {
  items: Item[];
  notice?: ReactNode;
  userHeader: ReactNode;
  ratingHeader: ReactNode;
  reasonHeader: ReactNode;
  renderUserLink: (user: MinUser) => ReactNode;
  ratingOptions: readonly RatingOption[];
  getRatingValue: (item: Item) => string;
  setRatingValue: (item: Item, value: string) => Item;
  onUpdateItems?: (items: Item[]) => void;
}) {
  const updateRow = onUpdateItems
    ? (updatedItem: Item) =>
        onUpdateItems(updateFeedbackItems(items, updatedItem))
    : undefined;

  return (
    <FeedbackCard editable={!!onUpdateItems}>
      {notice}
      <TableContainer w="full">
        <Table variant="unstyled">
          <Thead>
            <Tr>
              <LargeTh>{userHeader}</LargeTh>
              <LargeTh>{ratingHeader}</LargeTh>
              <LargeTh>{reasonHeader}</LargeTh>
            </Tr>
          </Thead>
          <Tbody>
            {items.map((item, idx) => (
              <FeedbackRow
                key={idx}
                item={item}
                renderUserLink={renderUserLink}
                ratingOptions={ratingOptions}
                ratingValue={getRatingValue(item)}
                onRatingChange={
                  updateRow
                    ? (value) => updateRow(setRatingValue(item, value))
                    : undefined
                }
                onReasonChange={
                  updateRow
                    ? (reason) => updateRow({ ...item, reason })
                    : undefined
                }
              />
            ))}
          </Tbody>
        </Table>
      </TableContainer>
    </FeedbackCard>
  );
}

function FeedbackRow<Item extends FeedbackRowItem>({
  item,
  renderUserLink,
  ratingOptions,
  ratingValue,
  onRatingChange,
  onReasonChange,
}: {
  item: Item;
  renderUserLink: (user: MinUser) => ReactNode;
  ratingOptions: readonly RatingOption[];
  ratingValue: string;
  onRatingChange?: (value: string) => void;
  onReasonChange?: (reason: string) => void;
}) {
  invariant(item.user, "expect user");
  const isReadOnly = !onRatingChange && !onReasonChange;
  return (
    <Tr>
      <Td>{renderUserLink(item.user)}</Td>
      <Td>
        <RadioGroup value={ratingValue} onChange={onRatingChange}>
          <Wrap>
            {ratingOptions.map((option) => (
              <WrapItem key={option.value}>
                <Radio value={option.value} isReadOnly={isReadOnly}>
                  {option.label}
                </Radio>
              </WrapItem>
            ))}
          </Wrap>
        </RadioGroup>
      </Td>
      <Td>
        <Textarea
          value={item.reason ?? ""}
          isReadOnly={isReadOnly}
          // Ensure good look on mobile
          minW="300px"
          onChange={(e) =>
            onReasonChange ? onReasonChange(e.target.value) : undefined
          }
        />
      </Td>
    </Tr>
  );
}

const menteeRatingOptions: RatingOption[] = [1, 2, 3, 4, 5].map((score) => ({
  value: score.toString(),
  label: score,
}));

function MenteeFeedback({
  f,
  update,
}: {
  f: MenteeMatchFeedback;
  update?: (f: MatchFeedback) => void;
}) {
  invariant(f.type == "Mentee", "expect Mentee feedback");
  return (
    <FeedbackTable
      items={f.mentors}
      notice={
        update && (
          <>
            <Text>
              <b>
                <T>务必跟随心里最真实的想法打分</T>
              </b>
              <T>，打分会直接影响匹配结果。</T>
            </Text>
            <Text>
              <b>
                <T>无须担心隐私</T>
              </b>
              ：导师无法看到你的反馈，所有反馈数据将由中立的专员统一分析，请放心填写。
            </Text>
          </>
        )
      }
      userHeader={<T>导师</T>}
      ratingHeader={
        <>
          <T>打分</T>
          <br />
          <Text as="span" fontSize="xs">
            <T>1：不想匹配</T>
            <br />
            <T>5：很想匹配</T>
          </Text>
        </>
      }
      reasonHeader={<T>打分的原因</T>}
      renderUserLink={(user) => <UserLink user={user} />}
      ratingOptions={menteeRatingOptions}
      getRatingValue={(item) => item.score?.toString() ?? "0"}
      setRatingValue={(item, value) => ({
        ...item,
        score: parseInt(value, 10),
      })}
      onUpdateItems={
        update ? (mentors) => update({ ...f, mentors }) : undefined
      }
    />
  );
}

const mentorChoiceLabels: Record<MentorMatchFeedbackChoice, string> = {
  Prefer: "特别喜欢",
  Avoid: "希望避免",
  Neutral: "都不是",
};

const mentorRatingOptions: RatingOption[] = mentorMatchFeedbackChoices.map(
  (choice) => ({
    value: choice,
    label: mentorChoiceLabels[choice],
  }),
);

function MentorFeedback({
  f,
  update,
}: {
  f: MentorMatchFeedback;
  update?: (f: MatchFeedback) => void;
}) {
  invariant(f.type == "Mentor", "expect Mentor feedback");
  return (
    <FeedbackTable
      items={f.mentees}
      userHeader={<T>学生</T>}
      ratingHeader={<T>评价</T>}
      reasonHeader={<T>如果是“特别喜欢”，原因是什么？</T>}
      renderUserLink={(user) => <MenteeLink user={user} />}
      ratingOptions={mentorRatingOptions}
      getRatingValue={(item) => item.choice ?? ""}
      setRatingValue={(item, value) => ({
        ...item,
        choice: value as MentorMatchFeedbackChoice,
      })}
      onUpdateItems={
        update ? (mentees) => update({ ...f, mentees }) : undefined
      }
    />
  );
}
export const getStaticProps = getI18nProps;
