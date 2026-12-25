import { DateColumn } from "shared/DateColumn";
import { prettifyDate } from "shared/strings/prettifyDate";
import { Text } from "@chakra-ui/react";
import { warningTextColor } from "theme/colors";
import { okTextColor } from "theme/colors";
import { actionRequiredTextColor } from "theme/colors";
import { isExamExpired, isExamAboutToExpire } from "shared/exams";

export default function ExamPassDateText({
  lastPassed,
}: {
  lastPassed: DateColumn | undefined;
}) {
  return (
    <Text
      color={
        isExamExpired(lastPassed)
          ? actionRequiredTextColor
          : isExamAboutToExpire(lastPassed)
            ? warningTextColor
            : okTextColor
      }
    >
      {lastPassed ? prettifyDate(lastPassed) : "尚未通过"}
    </Text>
  );
}
