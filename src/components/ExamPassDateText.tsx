import { DateColumn } from "shared/DateColumn";
import { prettifyDate } from "shared/strings/prettifyDate";
import { Text } from "@chakra-ui/react";
import { warningTextColor } from "theme/colors";
import { okTextColor } from "theme/colors";
import { actionRequiredTextColor } from "theme/colors";
import {
  getExamExpiryDate,
  isExamAboutToExpire,
  isExamExpired,
} from "shared/exams";

export default function ExamPassDateText({
  lastPassed,
}: {
  lastPassed: DateColumn | undefined;
}) {
  const expiry = getExamExpiryDate(lastPassed);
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
      {expiry && lastPassed ? prettifyDate(lastPassed) : "尚未通过"}
    </Text>
  );
}
