import { trpcNext } from "trpc";
import { Flex, Link } from "@chakra-ui/react";
import { maxTextWidth } from "theme/metrics";
import invariant from "shared/invariant";
import { paragraphSpacing } from "theme/metrics";
import { useMemo } from "react";
import NextLink from "next/link";
import { calculateExamsRequired } from "shared/exams";
import { features } from "shared/Features";
import T from "components/T";

export function useExamsRequired() {
  const { data: state } = trpcNext.users.getUserState.useQuery();
  return useMemo(
    () =>
      calculateExamsRequired({
        state,
        features,
      }),
    [state],
  );
}

export function ExamsRequired({
  interviewExamRequired,
  commsExamRequired,
  handbookExamRequired,
  actionText = "即可看到面试信息",
  roleText = "面试官",
}: {
  interviewExamRequired?: boolean;
  commsExamRequired?: boolean;
  handbookExamRequired?: boolean;
  actionText?: string;
  roleText?: string;
}) {
  invariant(
    commsExamRequired || interviewExamRequired || handbookExamRequired,
    "需要完成评测",
  );

  const links = [];
  if (commsExamRequired) {
    links.push(
      <Link as={NextLink} href="/study/comms" key="comms">
        <T>《学生通信原则》自学与评测</T>
      </Link>,
    );
  }
  if (interviewExamRequired) {
    links.push(
      <Link as={NextLink} href="/study/interview" key="interview">
        <T>面试官自学与评测</T>
      </Link>,
    );
  }
  if (handbookExamRequired) {
    links.push(
      <Link as={NextLink} href="/study/handbook" key="handbook">
        <T>《社会导师手册》自学与评测</T>
      </Link>,
    );
  }

  return (
    <Flex direction="column" gap={paragraphSpacing} maxW={maxTextWidth}>
      <p>
        <T>请首先完成</T>
        {links.map((link, index) => (
          <span key={link.key}>
            {index > 0 && " 以及 "}
            {link}
          </span>
        ))}
        ，{actionText}。
      </p>

      <p>
        <T>我们邀请</T>
        {roleText}
        <T>每两年重新评测一次，感谢你的理解与支持。</T>
      </p>

      {interviewExamRequired && (
        <p>
          导师面试与学生面试的原则一致，因此导师和学生面试官使用同一套测试题目。
        </p>
      )}
    </Flex>
  );
}
