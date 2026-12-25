import { DateColumn } from "shared/DateColumn";
import { prettifyDate } from "shared/strings/prettifyDate";
import { Text } from "@chakra-ui/react";
import { warningTextColor } from "theme/colors";
import { okTextColor } from "theme/colors";
import { actionRequiredTextColor } from "theme/colors";
import {
  getExamExpiryDate,
  isExamExpired,
  isExamAboutToExpire,
} from "shared/exams";

export default function ExamPassDateText({
  lastPassed,
}: {
  lastPassed: DateColumn | undefined;
}) {
  const validPass = lastPassed && getExamExpiryDate(lastPassed) !== null;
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
      {validPass ? prettifyDate(lastPassed) : "尚未通过"}
    </Text>
  );
}
