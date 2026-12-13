import consoleStamp from "console-stamp";
import { router } from "./trpc";
import users from "./routes/users";
import meetings from "./routes/meetings";
import groups from "./routes/groups";
import transcripts from "./routes/transcripts";
import summaries from "./routes/summaries";
import cron from "./routes/cron";
import mentorships from "./routes/mentorships";
import assessments from "./routes/assessments";
import webhooks from "./webhooks";
import interviews from "./routes/interviews";
import interviewFeedbacks from "./routes/interviewFeedbacks";
import calibrations from "./routes/calibrations";
import chat from "./routes/chats";
import match from "./routes/match";
import migration from "./routes/migration";
import map from "./routes/map";
import mentorBookings from "./routes/mentorBookings";
import kudos from "./routes/kudos";
import mentorSelections from "./routes/mentorSelections";
import tasks from "./routes/tasks";
import matchFeedback from "./routes/matchFeedback";
import globalConfigs from "./routes/globalConfigs";
import pearlStudents from "./routes/pearlStudents";
import ustcStudents from "./routes/ustcStudents";
import idTokens from "./routes/idTokens";
import menteeData from "./routes/menteeData";
import orgs from "./routes/orgs";
import projects from "./routes/projects";
import projectApplications from "./routes/projectApplications";
import shudong from "./routes/shudong";
import verificationLimits from "./routes/verificationLimits";

// Initialize console-stamp to add timestamps to all console logs
consoleStamp(console, {
  format: ":date(yy-mm-dd HH:MM:ss.l)",
});

export const apiRouter = router({
  users,
  groups,
  meetings,
  transcripts,
  summaries,
  cron,
  mentorships,
  assessments,
  webhooks,
  interviews,
  interviewFeedbacks,
  calibrations,
  chat,
  match,
  map,
  migration,
  mentorBookings,
  kudos,
  mentorSelections,
  tasks,
  matchFeedback,
  globalConfigs,
  pearlStudents,
  ustcStudents,
  idTokens,
  menteeData,
  orgs,
  projects,
  projectApplications,
  shudong,
  verificationLimits,
});

export type ApiRouter = typeof apiRouter;
