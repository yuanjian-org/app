import { ChangeEvent } from "react";
import { FormControl, FormLabel, Input, Textarea } from "@chakra-ui/react";
import FormHelperTextWithMargin from "./FormHelperTextWithMargin";
import { StringUserProfile, UserProfile } from "shared/UserProfile";
import T from "components/T";

type MenteeProfileFieldConfig = {
  key: keyof StringUserProfile;
  helperText?: string;
  multiline?: boolean;
};

const menteeProfileFields: MenteeProfileFieldConfig[] = [
  { key: "毕业高中" },
  { key: "大学" },
  { key: "就读专业" },
  { key: "大一入读年份" },
  { key: "现就读阶段", helperText: "本科、专科、硕博连读等" },
  {
    key: "自我介绍",
    helperText: "为什么要寻求帮助，未来你会如何回馈他人",
    multiline: true,
  },
];

export default function MenteeProfileFields({
  profile,
  updateProfile,
  showIsRequired,
}: {
  profile: Partial<UserProfile>;
  updateProfile: (k: keyof UserProfile, v: string) => void;
  showIsRequired?: boolean;
}) {
  return (
    <>
      {menteeProfileFields.map(({ key, helperText, multiline }) => {
        const value = profile[key] || "";
        const handleChange = (
          ev: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>,
        ) => updateProfile(key, ev.target.value);

        return (
          <FormControl key={key} isRequired={showIsRequired}>
            <FormLabel>
              <T>{key}</T>
            </FormLabel>
            {helperText && (
              <FormHelperTextWithMargin>
                <T>{helperText}</T>
              </FormHelperTextWithMargin>
            )}
            {multiline ? (
              <Textarea
                bg="white"
                height={140}
                value={value}
                onChange={handleChange}
              />
            ) : (
              <Input bg="white" value={value} onChange={handleChange} />
            )}
          </FormControl>
        );
      })}
    </>
  );
}
