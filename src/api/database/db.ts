/**
 * TODO move rename folder `database` to `db`, rename this file to `db/index.ts`.
 * Register all the models in this file.
 */
import User from "./models/User";
import Group from "./models/Group";
import GroupUser from "./models/GroupUser";
import Transcript from "./models/Transcript";
import Summary from "./models/Summary";
import Mentorship from "./models/Mentorship";
import Assessment from "./models/Assessment";
import Interview from "./models/Interview";
import InterviewFeedback from "./models/InterviewFeedback";
import Calibration from "./models/Calibration";
import InterviewFeedbackUpdateAttempt from "./models/InterviewFeedbackUpdateAttempt";
import ChatRoom from "./models/ChatRoom";
import ChatMessage from "./models/ChatMessage";
import LandmarkAssessment from "./models/map/LandmarkAssessment";
import MentorBooking from "./models/MentorBooking";
import ScheduledNotification from "./models/ScheduledNotification";
import EventLog from "./models/EventLog";
import Kudos from "./models/Kudos";
import LastReadChatRoom from "./models/LastReadChatRoom";
import DraftMessage from "./models/DraftMessage";
import ShudongPost from "./models/ShudongPost";
import ShudongReaction from "./models/ShudongReaction";
import ShudongSubscription from "./models/ShudongSubscription";
import MentorSelection from "./models/MentorSelection";
import MentorSelectionBatch from "./models/MentorSelectionBatch";
import Task from "./models/Task";
import MeetingHistory from "./models/MeetingHistory";
import MatchFeedback from "./models/MatchFeedback";
import GlobalConfig from "./models/GlobalConfig";
import DeletedSummary from "./models/DeletedSummary";
import PearlStudent from "./models/PearlStudent";
import IdToken from "./models/IdToken";
import VerificationCodeSend from "./models/VerificationCodeSend";
import VerificationCodeLimitLift from "./models/VerificationCodeLimitLift";
import Org from "./models/Org";
import OrgMentor from "./models/OrgMentor";
import OrgOwner from "./models/OrgOwner";
import Project from "./models/Project";
import ProjectApplication from "./models/ProjectApplication";

const db = {
  Org,
  OrgMentor,
  OrgOwner,
  Project,
  ProjectApplication,
  Mentorship,
  User,
  Group,
  GroupUser,
  Transcript,
  Summary,
  MeetingHistory,
  Assessment,
  Interview,
  InterviewFeedback,
  InterviewFeedbackUpdateAttempt,
  Calibration,
  ChatRoom,
  ChatMessage,
  LandmarkAssessment,
  MentorBooking,
  ScheduledNotification,
  EventLog,
  Kudos,
  LastReadChatRoom,
  DraftMessage,
  ShudongPost,
  ShudongReaction,
  ShudongSubscription,
  MentorSelection,
  MentorSelectionBatch,
  Task,
  MatchFeedback,
  GlobalConfig,
  DeletedSummary,
  PearlStudent,
  IdToken,
  VerificationCodeSend,
  VerificationCodeLimitLift,
};

export default db;
