import z from "zod";
import { zDateColumn } from "./DateColumn";
import { zMinUser } from "./User";

/**
 * When the optional fields are not provided, it means the user has not yet
 * provided feedback for the corresponding mentor or mentee.
 */

export const zMenteeMatchFeedback = z.object({
  type: z.literal("Mentee"),
  mentors: z.array(
    z.object({
      id: z.string().uuid(),
      score: z.number().min(1).max(5).optional(),
      reason: z.string().optional(),

      // For frontend display only
      user: zMinUser.optional(),
    }),
  ),
});
export type MenteeMatchFeedback = z.infer<typeof zMenteeMatchFeedback>;

export const mentorMatchFeedbackChoices = [
  "Prefer",
  "Avoid",
  "Neutral",
] as const;
export const zMentorMatchFeedbackChoice = z.enum(mentorMatchFeedbackChoices);
export type MentorMatchFeedbackChoice = z.infer<
  typeof zMentorMatchFeedbackChoice
>;

export const zMentorMatchFeedback = z.object({
  type: z.literal("Mentor"),
  mentees: z.array(
    z.object({
      id: z.string().uuid(),
      choice: zMentorMatchFeedbackChoice.optional(),
      reason: z.string().optional(),

      // For frontend display only
      user: zMinUser.optional(),
    }),
  ),
});
export type MentorMatchFeedback = z.infer<typeof zMentorMatchFeedback>;

export const zMatchFeedback = z.discriminatedUnion("type", [
  zMenteeMatchFeedback,
  zMentorMatchFeedback,
]);
export type MatchFeedback = z.infer<typeof zMatchFeedback>;

export const zMatchFeedbackAndCreatedAt = z.object({
  feedback: zMatchFeedback,
  createdAt: zDateColumn,
});
export type MatchFeedbackAndCreatedAt = z.infer<
  typeof zMatchFeedbackAndCreatedAt
>;
