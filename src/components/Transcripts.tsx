import {
  CardBody,
  Select,
  Button,
  Spacer,
  Flex,
  Text,
  Heading,
  CardHeader,
} from "@chakra-ui/react";
import { trpcNext } from "../trpc";
import { Transcript } from "../shared/Transcript";
import { useRouter } from "next/router";
import invariant from "shared/invariant";
import { diffInMinutes } from "shared/strings/diffInMinutes";
import { prettifyDate } from "shared/strings/prettifyDate";
import { prettifyDuration } from "shared/strings/prettifyDuration";
import { parseQueryString } from "shared/strings/parseQueryString";
import Loader from "components/Loader";
import { ChevronLeftIcon, ChevronRightIcon } from "@chakra-ui/icons";
import { breakpoint } from "theme/breakpoints";
import { componentSpacing, sectionSpacing } from "theme/metrics";
import replaceUrlParam from "shared/replaceUrlParam";
import MarkdownStyler from "./MarkdownStyler";
import { Group, isPermittedToAccessGroupHistory } from "shared/Group";
import { isPermitted } from "shared/Role";
import useMe from "useMe";
import { ResponsiveCard } from "./ResponsiveCard";
import { MdEdit } from "react-icons/md";
import { useEffect, useState } from "react";
import { DISPLAYED_SUMMARY_KEY, Summary } from "shared/Summary";
import SummaryEditor from "./SummaryEditor";
import T from "components/T";
import {
  isArchivedSummaryKey,
  selectDisplayedSummary,
  shouldActivateSummarySwitcherKey,
  SUMMARY_SWITCHER_HOLD_KEY,
} from "./summarySwitcher";

function useAltKeyHeld(enabled: boolean): boolean {
  const [held, setHeld] = useState(false);

  useEffect(() => {
    if (!enabled) {
      setHeld(false);
      return;
    }

    const onKeyDown = (e: KeyboardEvent) => {
      if (shouldActivateSummarySwitcherKey(e)) {
        setHeld(true);
      }
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.key === SUMMARY_SWITCHER_HOLD_KEY || !e.altKey) {
        setHeld(false);
      }
    };
    const onBlur = () => setHeld(false);
    const onVisibilityChange = () => {
      if (document.hidden) setHeld(false);
    };

    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("blur", onBlur);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("blur", onBlur);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [enabled]);

  return held;
}

export default function Transcripts({ group }: { group: Group }) {
  const me = useMe();
  const isUserAdmin = isPermitted(me.roles, "UserAdmin");
  const [currentSummary, setCurrentSummary] = useState<Summary | null>(null);
  const [editing, setEditing] = useState(false);

  if (!isPermittedToAccessGroupHistory(me, group)) {
    return (
      <Text color="gray">
        <T>您没有访问会议摘要的权限。</T>
      </Text>
    );
  } else {
    const canEdit =
      currentSummary !== null && currentSummary.key === DISPLAYED_SUMMARY_KEY;
    return (
      <ResponsiveCard>
        <CardHeader>
          <Flex justify="space-between">
            <Heading size="sm">
              <T>智能会议纪要</T>
            </Heading>

            {canEdit && (
              <Button
                size="sm"
                leftIcon={<MdEdit />}
                onClick={() => setEditing(true)}
              >
                <T>编辑</T>
              </Button>
            )}

            {editing && canEdit && currentSummary && (
              <SummaryEditor
                summary={currentSummary}
                onClose={() => setEditing(false)}
              />
            )}
          </Flex>
        </CardHeader>
        <CardBody>
          <PermittedTranscripts
            groupId={group.id}
            isUserAdmin={isUserAdmin}
            setCurrentSummary={setCurrentSummary}
          />
        </CardBody>
      </ResponsiveCard>
    );
  }
}

function PermittedTranscripts({
  groupId,
  isUserAdmin,
  setCurrentSummary,
}: {
  groupId: string;
  isUserAdmin: boolean;
  setCurrentSummary: (s: Summary | null) => void;
}) {
  const { data } = trpcNext.transcripts.list.useQuery({ groupId });

  // Make a shadow copy
  const sorted = [...(data ?? [])];
  // Sort by reverse chronological order
  sorted.sort((t1, t2) => diffInMinutes(t1.startedAt, t2.startedAt));

  return !data ? (
    <Loader />
  ) : sorted.length ? (
    <LoadedTranscripts
      transcripts={sorted}
      isUserAdmin={isUserAdmin}
      setCurrentSummary={setCurrentSummary}
    />
  ) : (
    <Text color="gray">会议纪要将在会议结束后一小时内显示在这里。</Text>
  );
}

function LoadedTranscripts({
  transcripts,
  isUserAdmin,
  setCurrentSummary,
}: {
  transcripts: Transcript[];
  isUserAdmin: boolean;
  setCurrentSummary: (s: Summary | null) => void;
}) {
  // Guaranteed by the caller
  invariant(transcripts.length, "No transcripts");

  const router = useRouter();
  const isAltHeld = useAltKeyHeld(isUserAdmin);
  const [selectFocused, setSelectFocused] = useState(false);

  const getTranscriptAndIndex = () => {
    const id = parseQueryString(router, "transcriptId");
    for (let i = 0; i < transcripts.length; i++) {
      if (transcripts[i].id == id) {
        return { transcript: transcripts[i], transcriptIndex: i };
      }
    }
    return { transcript: transcripts[0], transcriptIndex: 0 };
  };
  const { transcript, transcriptIndex } = getTranscriptAndIndex();

  const requestedKey = parseQueryString(router, "summaryKey") ?? "";
  const isRequestingArchived =
    isUserAdmin && isArchivedSummaryKey(requestedKey);
  const shouldFetchArchived =
    isUserAdmin && (isAltHeld || selectFocused || isRequestingArchived);

  const { data: summaries } = trpcNext.summaries.list.useQuery(transcript.id);
  const { data: archivedSummaries, isFetching: isFetchingArchived } =
    trpcNext.summaries.listArchived.useQuery(transcript.id, {
      enabled: shouldFetchArchived,
    });

  const summary = selectDisplayedSummary(
    summaries,
    archivedSummaries,
    requestedKey,
    isUserAdmin,
  );
  const waitingForArchived =
    isRequestingArchived &&
    archivedSummaries === undefined &&
    isFetchingArchived;
  const isViewingArchived = isUserAdmin && isArchivedSummaryKey(summary?.key);
  const showSummarySwitcher =
    isUserAdmin && (isAltHeld || selectFocused || isViewingArchived);

  useEffect(() => {
    setCurrentSummary(waitingForArchived ? null : summary);
  }, [setCurrentSummary, summary, waitingForArchived]);

  const handleSummaryKeyChange = (nextKey: string) => {
    if (!isArchivedSummaryKey(nextKey)) {
      const query = { ...router.query };
      delete query.summaryKey;
      void router.replace({ pathname: router.pathname, query });
    } else {
      void replaceUrlParam(router, "summaryKey", nextKey);
    }
  };

  return (
    <Flex direction="column" gap={sectionSpacing}>
      <Flex gap={componentSpacing}>
        <Button
          variant="ghost"
          leftIcon={<ChevronLeftIcon />}
          isDisabled={transcriptIndex == transcripts.length - 1}
          onClick={() =>
            replaceUrlParam(
              router,
              "transcriptId",
              transcripts[transcriptIndex + 1].id,
            )
          }
        >
          <T>前一次</T>
        </Button>

        <Spacer />

        <Flex
          direction={{ base: "column", [breakpoint]: "row" }}
          gap={componentSpacing}
        >
          <Select
            value={transcript.id}
            maxWidth="300px"
            onChange={(ev) =>
              replaceUrlParam(router, "transcriptId", ev.target.value)
            }
          >
            {transcripts.map((t, idx) => (
              <option key={t.id} value={t.id}>
                {prettifyDate(t.startedAt)}，
                {prettifyDuration(t.startedAt, t.endedAt)}
                {!idx ? "（最近通话）" : ""}
              </option>
            ))}
          </Select>

          {showSummarySwitcher && summaries && (
            <Select
              value={summary?.key ?? DISPLAYED_SUMMARY_KEY}
              maxWidth="240px"
              onFocus={() => setSelectFocused(true)}
              onBlur={() => setSelectFocused(false)}
              onKeyDown={(ev) => {
                if (ev.key === "Escape") {
                  ev.currentTarget.blur();
                }
              }}
              onChange={(ev) => {
                const nextKey = ev.target.value;
                ev.currentTarget.blur();
                handleSummaryKeyChange(nextKey);
              }}
            >
              <option value={DISPLAYED_SUMMARY_KEY}>
                {summaries.length
                  ? DISPLAYED_SUMMARY_KEY
                  : `${DISPLAYED_SUMMARY_KEY} (empty)`}
              </option>
              {archivedSummaries?.map((s) => (
                <option key={s.key} value={s.key}>
                  {s.key}
                </option>
              ))}
              {isFetchingArchived && archivedSummaries === undefined && (
                <option disabled value="">
                  ...
                </option>
              )}
            </Select>
          )}
        </Flex>

        <Spacer />

        <Button
          variant="ghost"
          rightIcon={<ChevronRightIcon />}
          isDisabled={transcriptIndex == 0}
          onClick={() =>
            replaceUrlParam(
              router,
              "transcriptId",
              transcripts[transcriptIndex - 1].id,
            )
          }
        >
          <T>后一次</T>
        </Button>
      </Flex>

      {!summaries || waitingForArchived ? (
        <Loader />
      ) : summary ? (
        <MarkdownStyler content={summary.markdown} />
      ) : (
        <Text color="gray">
          <T>无会议纪要</T>
        </Text>
      )}
    </Flex>
  );
}
