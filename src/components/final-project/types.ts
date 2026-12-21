"use client";

export interface ClassOption {
  classId: string;
  className: string;
  currentSessionNumber?: number;
  maxSessionNumber?: number;
  spckSessions?: number[];
  status?: string;
  session14Date?: string;
  isSubstitute?: boolean;
  isTransferredOut?: boolean;
  substituteSource?: "AUTO" | "MANUAL";
  substituteMainTeacher?: string;
  substituteSessions?: number[];
  needsSync?: boolean;
}

export interface SelectedClassMetaUI {
  isSubstitute: boolean;
  isTransferredOut?: boolean;
  substituteMainTeacher?: string;
  substituteSessions?: number[];
  needsSync?: boolean;
  status?: string;
}

export interface StudentOption {
  studentId: string;
  classId: string;
  fullName: string;
  isActive: number;
  attendanceStatus?: string | null;
  sessionAttendance?: Partial<Record<"12" | "13" | "14", string>>;
}

export interface RelatedLinkItem {
  name: string;
  url: string;
  category?: "LIVE_PRODUCT" | "SOURCE_DOWNLOAD" | "OTHER_DOC";
}

export interface SpckVerifiedSnapshotUI {
  sessionNumber: 12 | 13 | 14;
  stageNumber: 1 | 2;
  stageLabel: string;
  capturedAt: string;
  contentHash: string;
  lmsWorkId?: string | null;
  projectTitle: string;
  baseProjectTitle: string;
  thumbnailPath: string;
  thumbnailSha256: string | null;
  screenshots: Array<{ path: string; sha256: string | null }>;
  attachments: Array<{ path: string; sha256: string | null }>;
  youtubeUrls: string[];
  relatedLinks: RelatedLinkItem[];
  teacherComment: string;
  teacherNote?: string;
}

export interface SpckSessionSlotSummaryUI {
  sessionNumber: 12 | 13 | 14;
  stageLabel: string;
  displayState:
    | "VERIFIED"
    | "VERIFIED_WITH_UNSUBMITTED_EDITS"
    | "VERIFIED_FILE_DRIFT"
    | "FAILED_AFTER_VERIFIED"
    | "FAILED"
    | "ABSENT_EXEMPT"
    | "UNKNOWN_LEGACY"
    | "CORRUPTED"
    | "NOT_SUBMITTED";
  badgeLabel: string;
  attendanceStatus?: "PRESENT" | "ABSENT" | null;
  draftVersion: number;
  hasUnsubmittedChanges?: boolean;
  hasUnsubmittedDraftChanges?: boolean;
  hasNewerSharedResources?: boolean;
  hasFileDriftAfterVerified?: boolean;
  hasFileDrift?: boolean;
  driftedFiles: string[];
  lastAttemptStatus: string | null;
  lastAttemptAt: string | null;
  lastErrorMessage: string | null;
  lastVerifiedAt: string | null;
  lastVerifiedContentHash: string;
  lastVerifiedSnapshot: SpckVerifiedSnapshotUI | null;
  lmsWorkId: string | null;
}

export interface SpckStudentSessionHistorySummaryUI {
  classId: string;
  studentId: string;
  hasLegacyUnknownSessionHistory: boolean;
  legacyNote: string | null;
  historyCorrupted: boolean;
  historyCorruptedReason: string | null;
  sessions: Record<"12" | "13" | "14", SpckSessionSlotSummaryUI>;
}

export interface ThumbnailInspectionUI {
  exists: boolean;
  isDefaultMindxLogo: boolean;
  isAppGeneratedShot: boolean;
  isOwnerUploaded: boolean;
  width: number | null;
  height: number | null;
  is16By9: boolean;
  aspectRatioLabel: string;
  badgeLabel: string;
  previewDataUrl?: string;
}

export interface SpckSessionSubmissionResultUI {
  sessionNumber: 12 | 13 | 14;
  status: "VERIFIED" | "FAILED";
  submittedContentHash?: string;
  verifiedAt?: string | null;
  lastVerifiedContentHash?: string;
  lastVerifiedAt?: string | null;
  errorMessage?: string | null;
  lastVerifiedSnapshot?: SpckVerifiedSnapshotUI | null;
}

export type SpckSessionResultsMapUI = Partial<
  Record<"12" | "13" | "14", SpckSessionSubmissionResultUI>
>;

export interface SpckTeachingProgressPushResultUI {
  classId?: string;
  sessionNumber?: 12 | 13 | 14;
  status: "IDLE" | "RUNNING" | "SUCCESS" | "WARNING";
  targetPercent: number | null;
  updatedCount?: number | null;
  message?: string | null;
}

export interface SpckReportCardChainResultUI {
  classId?: string;
  status: "IDLE" | "RUNNING" | "SUCCESS" | "WARNING";
  syncedScoreCount?: number | null;
  matchedStudentCount?: number | null;
  skippedStudentCount?: number | null;
  warningMessage?: string | null;
}

export interface SpckBatchSubmissionSummaryUI {
  classId?: string;
  sessionNumber: 12 | 13 | 14;
  completedAt: string;
  totalSelected: number;
  verifiedItems: Array<{ studentId: string; studentName: string }>;
  failedItems: Array<{ studentId: string; studentName: string; reason: string }>;
  skippedItems: Array<{ studentId: string; studentName: string; reason: string }>;
  retryStudentIds: string[];
  teachingProgressResult?: SpckTeachingProgressPushResultUI | null;
  reportCardResult?: SpckReportCardChainResultUI | null;
}

export interface SpckRecordRow {
  classId: string;
  studentId: string;
  localFolderPath: string;
  matchScore: number;
  isConfirmedByTeacher: number;
  projectTitle: string;
  baseProjectTitle?: string;
  thumbnailPath: string;
  screenshotsJson: string;
  attachmentsJson: string;
  youtubeUrlsJson: string;
  relatedLinksJson: string;
  teacherComment: string;
  teacherNote?: string;
  quickTagsJson?: string;
  contentHash: string;
  status:
    | "INSUFFICIENT_INFO"
    | "DRAFT"
    | "WAITING_APPROVAL"
    | "APPROVED"
    | "SAVING"
    | "VERIFIED"
    | "FAILED";
  verifiedAt?: string | null;
  errorMessage?: string | null;
  sessionResultsJson?: string | null;
  draftVersion?: number;
  activeSessionNumber?: 12 | 13 | 14;
  hasNewerSharedResources?: boolean;
  isDefaultProductTitle?: boolean;
  thumbnailInspection?: ThumbnailInspectionUI;
  sessionHistory?: SpckStudentSessionHistorySummaryUI;
  hasPortalBackup?: boolean;
  lastPreppedFolderDigest?: string;
  reviewedFileHashes?: Record<string, string>;
}

export interface ScannedFolderUIItem {
  folderName: string;
  folderPath: string;
  assignedStudentId: string;
  matchScore: number;
  requiresManualConfirmation: boolean;
  isConfirmedByTeacher: boolean;
  warningReasons: string[];
  projectTitle: string;
  baseProjectTitle?: string;
  thumbnailPath: string;
  screenshots: string[];
  attachments: string[];
  youtubeUrlsText: string;
  relatedLinksText: string;
  quickTags: string[];
  teacherNote: string;
  includePresentation: boolean;
  teacherComment: string;
  contentHash: string;
  status: SpckRecordRow["status"];
  verifiedAt?: string | null;
  errorMessage?: string | null;
  sessionResults?: SpckSessionResultsMapUI;
  sessionHistory?: SpckStudentSessionHistorySummaryUI;
  draftVersion?: number;
  hasNewerSharedResources?: boolean;
  isDefaultProductTitle?: boolean;
  thumbnailInspection?: ThumbnailInspectionUI;
  folderContentDigest?: string;
  folderContentChanged?: boolean;
  hasHtmlFiles?: boolean;
  hasPortalBackup?: boolean;
  reviewedFileHashes?: Record<string, string>;
  sourceClassId?: string;
  sourceSessionNumber?: 12 | 13 | 14;
  isDirty?: boolean;
  hasVersionConflict?: boolean;
  conflictServerVersion?: number | null;
  conflictMessage?: string | null;
}

export interface Session14CompetencyScoresUI {
  knowledgeInClass: number;
  knowledgeSelfStudy: number;
  skillCommunication: number;
  skillComputerUse: number;
  skillProblemSolving: number;
  skillCreativity: number;
  skillComputational: number;
  attitudeHomework: number;
  attitudeInClass: number;
}

export interface Session14DemoScoresUI {
  algorithm: number;
  creativity: number;
  communication: number;
  problemSolving: number;
  computerSkills: number;
}

export interface Session14EvalItemUI {
  classId: string;
  studentId: string;
  fullName: string;
  competencyScores: Session14CompetencyScoresUI;
  competencyTotalScore: number;
  demoScores: Session14DemoScoresUI;
  demoTotalScore: number;
  demoRawTotalScore?: number;
  demoRawScore3dp?: number;
  demoSourcePath: string;
  demoJudgeNote: string;
  learnedFromMindx: string;
  suggestionsFromMindx: string;
  futureDirection: string;
  awardRanking?: string;
  awardRankGrade?: number | null;
  effectiveAwardRankGrade?: number;
  awardRank?: string | number | null;
  awardLabel?: string;
  awardBadge?: string;
  awardTier?: string;
  demoAwardRank?: string;
  competencySource?: string;
  quickTags: string[];
  teacherNote: string;
  draftVersion: number;
  status:
    | "DRAFT"
    | "WAITING_APPROVAL"
    | "APPROVED"
    | "VERIFIED"
    | "FAILED"
    | "INSUFFICIENT_INFO";
  contentHash: string;
  verifiedAt?: string | null;
  errorMessage?: string | null;
  hasVersionConflict?: boolean;
  conflictServerVersion?: number | null;
  conflictMessage?: string | null;
}

export interface SpckBannerMessageUI {
  type: "info" | "success" | "warning" | "error";
  text: string;
}

export interface YoutubeImportReportUI {
  playlists: Array<{ playlistTitle: string; videoCount: number; error?: string }>;
  totalVideos: number;
  appliedCount: number;
  results: Array<{
    videoId: string;
    url: string;
    videoTitle: string;
    extractedName: string;
    studentId: string;
    fullName: string;
    status: string;
    applied: boolean;
    frames: string[];
    thumbnailIsOwnerPhoto?: boolean;
    message?: string;
  }>;
  studentsWithoutVideo: Array<{ studentId: string; fullName: string }>;
  invalidLines: string[];
}

export interface StudentPortalSubmissionUI {
  studentId: string;
  fullName: string;
  filesCount: number;
  driveStatus: string;
  driveFolderUrl?: string;
  driveError?: string;
  submittedAt: string;
}

export interface SpckSlotDisplayUI {
  state:
    | "VERIFIED_CURRENT"
    | "VERIFIED_DRAFT_CHANGED"
    | "VERIFIED_FILE_DRIFT"
    | "FAILED"
    | "ABSENT_EXEMPT"
    | "UNKNOWN_LEGACY"
    | "CORRUPTED"
    | "NOT_SUBMITTED";
  tone: "emerald" | "teal" | "rose" | "amber" | "slate";
  label: string;
  detail: string;
  subLabel?: string;
  verifiedAt?: string | null;
  errorMessage?: string | null;
  hasVerifiedEvidence?: boolean;
  snapshot?: SpckVerifiedSnapshotUI | null;
  driftedFiles?: string[];
  legacyNote?: string | null;
  corruptedReason?: string | null;
}

export interface SpckRowReadinessSummaryUI {
  ready: boolean;
  missingItems: string[];
  missingReasons: string[];
  reusedAssetsNotes: string[];
  isDefaultTitle: boolean;
  isDefaultThumb: boolean;
  thumbName: string;
  thumbAspect: string;
  thumbBadgeLabel: string;
  hasDriveLink: boolean;
  hasLiveWebLink: boolean;
  hasSlideResource: boolean;
  hasDirectUseLink: boolean;
  hasSourceStorageLink: boolean;
  hasYoutubeLink: boolean;
  classifiedLinks: Array<{
    name: string;
    url: string;
    category: "DIRECT_PRODUCT_USE" | "SOURCE_OR_FILE_STORAGE" | "OTHER_DOC";
    categoryLabel: string;
  }>;
}

export interface SnapshotModalDataUI {
  studentName: string;
  studentId: string;
  sessionNumber: 12 | 13 | 14;
  slot: SpckSlotDisplayUI;
}

export {
  COMPETENCY_ITEMS_LEGO_UI,
  COMPETENCY_ITEMS_UI,
  DEFAULT_SPCK_TAGS,
  DEMO_SCORE_ITEMS_LEGO_ROBOTICS_UI,
  DEMO_SCORE_ITEMS_ROBOTICS_UI,
  DEMO_SCORE_ITEMS_UI,
  getCompetencyItemsForClassUi,
  isLegoRoboticsClassUi,
  SESSION14_SPCK_TAGS,
} from "@/lib/spck/spck-ui-helpers";

export interface GxGamesStudioOptionUI {
  studioId: string;
  name: string;
}

export interface GxGamesAuthStatusUI {
  authenticated: boolean;
  profileName?: string;
  selectedStudioId?: string;
  selectedStudioName?: string;
  studios: GxGamesStudioOptionUI[];
  loginInProgress?: boolean;
  runtimeInstalled: boolean;
  runtimeVersion?: string;
  runtimeError?: string;
}

export type SpckToolErrorKey =
  | "ai"
  | "thumb_drive"
  | "drive"
  | "web"
  | "gxgames"
  | "screenshot"
  | "youtube"
  | "s14_ai";

export type SpckToolErrorMapUI = Record<
  string,
  Partial<Record<SpckToolErrorKey, string>>
>;

export interface Session14ComboStatusUI {
  classId?: string;
  running: boolean;
  currentPhase:
    | "idle"
    | "spck"
    | "eval"
    | "teaching_progress"
    | "report_card"
    | "done";
  spckSummary: SpckBatchSubmissionSummaryUI | null;
  evalVerifiedCount: number;
  evalVerifiedStudentIds?: string[];
  evalFailedCount: number;
  evalRetryStudentIds: string[];
  evalErrorMessage: string | null;
  classSummaryVerified?: boolean;
  teachingProgressResult?: SpckTeachingProgressPushResultUI | null;
  reportCardResult?: SpckReportCardChainResultUI | null;
}

export interface GenerateSpckAiOptions {
  allowOverwriteVerified?: boolean;
  allowedOverwriteStudentIds?: string[];
  targetStudentIds?: string[];
  targetRowKeys?: string[];
  skipConfirm?: boolean;
  silentBanner?: boolean;
}

export interface GenerateSpckAiSummary {
  totalTargeted: number;
  successCount: number;
  skippedVerifiedCount: number;
  staleConflictCount: number;
  insufficientCount: number;
  failedCount: number;
  bannerType: "success" | "warning" | "error";
  bannerText: string;
  abortedAllVerified?: boolean;
}

export interface GenerateSession14EvalAiOptions {
  allowOverwriteVerified?: boolean;
  allowedOverwriteStudentIds?: string[];
  skipConfirm?: boolean;
  silentBanner?: boolean;
}

export interface GenerateSession14EvalAiSummary {
  totalTargeted: number;
  okCount: number;
  skippedVerifiedCount: number;
  conflictCount: number;
  insufficientCount: number;
  errorCount: number;
  bannerType: "success" | "warning" | "error";
  bannerText: string;
  abortedAllVerified?: boolean;
}
