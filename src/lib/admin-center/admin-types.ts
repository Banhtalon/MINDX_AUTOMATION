export type AdminBlockType = "CODING" | "ROBOTICS";

export type AdminBtvnSyncStatus =
  | "IDLE"
  | "SYNCING"
  | "VERIFIED"
  | "OUT_OF_SYNC"
  | "NEEDS_ATTENTION"
  | "FAILED";

export type AdminSpckTasksSyncStatus =
  | "IDLE"
  | "SYNCING"
  | "VERIFIED"
  | "MISSING"
  | "INCOMPLETE"
  | "FAILED";

export type AdminTeachingChannelState =
  | "DONE"
  | "IN_WINDOW"
  | "OVERDUE"
  | "UNVERIFIED";

export type AdminTeacherPresenceState =
  | "PRESENT"
  | "ABSENT"
  | "MISSING_STATUS"
  | "MULTI_TEACHER";

export type AdminTeacherIdentityStatus =
  | "VERIFIED_ID"
  | "VERIFIED_USERNAME"
  | "VERIFIED_LINKED_NAME"
  | "NEEDS_FIRST_CONFIRM"
  | "CONFLICT_REVIEW"
  | "UNRESOLVED";

export type AdminBtvnSyncSeverity =
  | "NONE"
  | "EARLY_MONITOR"
  | "OUT_OF_SYNC"
  | "INSUFFICIENT_DATA";

export type AdminReportIssueChannel =
  | "ATTENDANCE"
  | "SUMMARY"
  | "LMS_COMMENT"
  | "NX_ZALO_TEACHING"
  | "NX_LMS"
  | "CHECKPOINT"
  | "BTVN_UNGRADED"
  | "BTVN_SYNC"
  | "SPCK_UPLOAD"
  | "SPCK_COMMENT"
  | "SPCK_TASKS"
  | "MAKEUP_DEBT";

export type AdminTeacherResponsibleRole =
  | "MAIN"
  | "SUBSTITUTE"
  | "TA"
  | "MULTI_TEACHER"
  | "UNASSIGNED";

export interface AdminTeacherIdentityResolution {
  status: AdminTeacherIdentityStatus;
  lmsTeacherId?: string | null;
  username?: string;
  displayName: string;
  exactNameTones: string;
  workEmail?: string;
  hasVerifiedWorkEmail: boolean;
  emailBlockedReason?: string | null;
  candidateTeacherIds?: string[];
  conflictReason?: string | null;
}

export interface AdminTeacherDirectoryStatusDto {
  centerCode: string;
  totalTeachers: number;
  activeTeachers: number;
  directoryComplete: boolean;
  directoryRunId: string | null;
  syncedAt: string | null;
  error?: string | null;
}

export interface AdminTeacherIdentityLinkDto {
  id?: number;
  centerCode: string;
  exactNameTones: string;
  lmsTeacherId: string;
  teacherFullName?: string;
  teacherUsername?: string;
  hasVerifiedWorkEmail?: boolean;
  confirmedBy: string;
  status: "ACTIVE" | "INVALIDATED";
  invalidatedReason: string | null;
  confirmedAt: string;
  updatedAt: string;
}

export interface AdminWeeklyCheckpointAlert {
  milestone: "CP1" | "CP2" | "DEMO";
  sessionNumber: number;
  missingScoreCount: number;
  missingStudentNames?: string[];
  absentMakeupCount?: number;
  absentMakeupStudentNames?: string[];
  isMakeupPendingOnly?: boolean;
  message: string;
  responsibleTeacherName?: string;
  responsibleTeacherId?: string | null;
  responsibleTeacherUsername?: string;
  responsibleTeacherRole?: AdminTeacherResponsibleRole;
  responsibleTeacherPresence?: AdminTeacherPresenceState;
  responsibleTeacherCandidates?: string[];
  isSessionTeacherDifferent?: boolean;
  sanitizedMessage?: string;
}

export interface AdminWeeklyOpsSummary {
  evaluatedSessionNumber: number;
  evaluatedSessionDate: string;
  attendanceStatus: "COMPLETED" | "PARTIAL" | "NOT_MARKED" | "NOT_DUE";
  presentCount: number;
  absentCount: number;
  unmarkedCount: number;
  hasSummaryAndHomework: boolean;
  commentedPresentCount: number;
  missingCommentStudentNames: string[];
  zaloStatus: string;
  zaloDeadline: string;
  isZaloLateOrMissing: boolean;
  lmsCheckStatus: string;
  lmsDeadline: string;
  isLmsLateOrMissing: boolean;
  checkIssueNote: string;
  checkTeacherNote?: string;
  checkpointAlert: AdminWeeklyCheckpointAlert | null;
  evaluatedSessionTeacher?: string;
  isSessionTeacherDifferent?: boolean;
  zaloChannelState?: AdminTeachingChannelState;
  lmsChannelState?: AdminTeachingChannelState;
  bcnbWeekVerified?: boolean;
  bcnbVerifiedAt?: string | null;
  bcnbUnverifiedReason?: string | null;
  evaluatedSessionTeacherId?: string | null;
  evaluatedSessionTeacherUsername?: string;
  evaluatedSessionTeacherRole?: AdminTeacherResponsibleRole;
  evaluatedSessionTeacherPresence?: AdminTeacherPresenceState;
  evaluatedSessionTeacherCandidates?: string[];
  evaluatedSessionTeacherIdentityStatus?: AdminTeacherIdentityStatus;
}

export interface AdminBtvnCodingSummary {
  applicable: boolean;
  latestHomeworkSessionNumber: number;
  submittedCount: number;
  expectedCount: number;
  submissionRatePercent: number;
  lowSubmissionWarning: boolean;
  ungradedCellsCount: number;
  ungradedSessions: number[];
  gradedCellsCount: number;
  redoCellsCount: number;
  notSubmittedCellsCount: number;
  teachingDeclaredBtvnSessions: number[];
  teachingScoredCellsCount: number;
  isOutOfSyncWithTeaching: boolean;
  syncSeverity?: AdminBtvnSyncSeverity;
  expectedCells?: number;
  comparedCells?: number;
  matchedCells?: number;
  missingCells?: number;
  mismatchedCells?: number;
  unmatchedStudents?: number;
  mismatchedSessions?: number[];
  missingSessions?: number[];
  hasInsufficientData?: boolean;
  syncDetailNote?: string;
}

export interface AdminSpckSlotAuditItem {
  sessionNumber: 12 | 13 | 14;
  sessionOccurred: boolean;
  isLegoCluster1314?: boolean;
  requiredCount: number;
  uploadedCount: number;
  commentedCount: number;
  missingUploadStudents: string[];
  missingImageOrLinkStudents: string[];
  missingTeacherCommentStudents: string[];
}

export interface AdminSpckSession14EvalAudit {
  applicable: boolean;
  requiredCount: number;
  requiredCompetencyCount?: number;
  demoScoredCount: number;
  competencyCompleteCount: number;
  mindx3PartCommentCount: number;
  missingEvalStudents: string[];
}

export interface AdminSpckAuditSummary {
  applicable: boolean;
  dataUnavailable?: boolean;
  dataUnavailableReason?: string;
  mediaFieldsUnavailable?: boolean;
  rosterCoverageWarning?: string;
  slots: {
    "12": AdminSpckSlotAuditItem;
    "13": AdminSpckSlotAuditItem;
    "14": AdminSpckSlotAuditItem;
  };
  session14FinalEval: AdminSpckSession14EvalAudit;
  totalMissingUploads: number;
  totalMissingMediaOrLinks: number;
  totalMissingTeacherComments: number;
}

export type AdminSpckTaskStatus =
  | "NOT_ELIGIBLE"
  | "MISSING_PROJECT"
  | "INCOMPLETE_TASKS"
  | "NEEDS_STUDENT_ASSIGN"
  | "READY";

export interface AdminSpckTeachingTasksSummary {
  eligibleGt9: boolean;
  hasProject: boolean;
  projectId: number | null;
  projectName: string;
  startDate: string;
  endDate: string;
  taskCount: number;
  totalWeightPercent: number;
  assignedStudentCount: number;
  averageProgressPercent: number;
  targetProgressPercent: number;
  taskStatus: AdminSpckTaskStatus;
}

export type AdminEarlyWarningType =
  | "CONSECUTIVE_ABSENCE"
  | "CONSECUTIVE_MISSING_BTVN"
  | "LOW_CHECKPOINT_SCORE"
  | "ROSTER_MISMATCH"
  | "MAKEUP_DEBT";

export interface AdminEarlyWarningItem {
  type: AdminEarlyWarningType;
  severity: "HIGH" | "MEDIUM";
  studentName?: string;
  detail: string;
}

export interface AdminClassRowDto {
  classCode: string;
  centerCode: string;
  lmsClassId: string;
  courseName: string;
  blockType: AdminBlockType;
  isMakeupClass: boolean;
  status: string;
  startDate: string;
  endDate: string;
  currentSessionNumber: number;
  currentSessionDate: string;
  timeSlot: string;
  mainTeacher: string;
  assistantTeacher: string;
  specialEvent: string;
  activeStudentCount: number;
  teachingStudentCount: number;
  weeklyOps: AdminWeeklyOpsSummary;
  btvnSummary: AdminBtvnCodingSummary;
  spckAudit: AdminSpckAuditSummary;
  spckTasks: AdminSpckTeachingTasksSummary;
  earlyWarnings: AdminEarlyWarningItem[];
  btvnSyncStatus: AdminBtvnSyncStatus;
  btvnSyncedAt: string | null;
  btvnLastError: string | null;
  spckTasksSyncStatus: AdminSpckTasksSyncStatus;
  spckTasksSyncedAt: string | null;
  spckTasksLastError: string | null;
  lastScannedAt: string | null;
  lastError: string | null;
  lmsCommentsUrl: string;
  lmsHomeworkUrl: string;
  teachingScoreBoardUrl: string;
  teachingStudentsUrl: string;
  teachingProgressUrl: string;
  mainTeacherId?: string | null;
  mainTeacherUsername?: string;
  mainTeacherIdentityStatus?: AdminTeacherIdentityStatus;
  assistantTeacherId?: string | null;
  assistantTeacherUsername?: string;
  teachingInstructorUsername?: string;
  bcnbWeekVerified?: boolean;
}

export interface AdminSnapshotSourceCompleteness {
  lmsClassesComplete: boolean;
  lmsDetailsComplete: boolean;
  teachingScheduleVerified: boolean;
  bcnbCurrentWeekVerified: boolean;
  bcnbPrevWeekVerified: boolean;
  teacherDirectoryComplete: boolean;
  unverifiedChannels?: AdminReportIssueChannel[];
  unverifiedReasons?: string[];
  duplicateClassCodesDetected?: string[];
}

export interface AdminSnapshotIssueItem {
  issueKey: string;
  lmsClassId: string;
  classCode: string;
  blockType: AdminBlockType;
  isMakeupClass: boolean;
  sessionNumber: number;
  channel: AdminReportIssueChannel;
  issueType: string;
  count: number;
  responsibleTeacherId: string | null;
  responsibleTeacherKey: string;
  responsibleTeacherName: string;
  responsibleRole: AdminTeacherResponsibleRole;
  teacherPresenceState?: AdminTeacherPresenceState;
  identityStatus?: AdminTeacherIdentityStatus;
  publicDetail?: string;
  deadlineText?: string;
}

export interface AdminSnapshotClassEntry {
  lmsClassId: string;
  classCode: string;
  courseName: string;
  blockType: AdminBlockType;
  isMakeupClass: boolean;
  status: string;
  currentSessionNumber: number;
  evaluatedSessionNumber: number;
  mainTeacherId: string | null;
  mainTeacherKey: string;
  mainTeacherName: string;
  mainTeacherIdentityStatus?: AdminTeacherIdentityStatus;
  zaloChannelState: AdminTeachingChannelState;
  lmsChannelState: AdminTeachingChannelState;
  bcnbWeekVerified: boolean;
  btvnSyncSeverity?: AdminBtvnSyncSeverity;
  openIssueCount: number;
}

export interface AdminImmutableSnapshotDto {
  snapshotId: string;
  runId: string;
  centerCode: string;
  scanScope: string;
  scanIncludeMakeup: boolean;
  ruleVersion: string;
  finishedAt: string | null;
  createdAt: string;
  bcnbVerifiedAt: string | null;
  sourceCompleteness: AdminSnapshotSourceCompleteness;
  kpis: AdminOverviewKpis;
  items: AdminSnapshotIssueItem[];
  classes: AdminSnapshotClassEntry[];
}

export interface AdminDeltaReassignedTeacherEntry {
  lmsClassId: string;
  classCode: string;
  sessionNumber: number;
  channel: AdminReportIssueChannel;
  issueType: string;
  previousTeacherKey: string;
  previousTeacherName: string;
  currentTeacherKey: string;
  currentTeacherName: string;
  count: number;
}

export interface AdminDeltaUnverifiedSourceChange {
  source: string;
  channel?: AdminReportIssueChannel;
  classCode?: string;
  previousVerified: boolean;
  currentVerified: boolean;
  affectedPreviousIssueCount: number;
  reason: string;
}

export interface AdminDeltaInstructorItem {
  teacherKey: string;
  lmsTeacherId: string | null;
  instructorName: string;
  identityStatus?: AdminTeacherIdentityStatus;
  isNewTeacher: boolean;
  previousIssueCount: number;
  currentIssueCount: number;
  resolvedIssuesCount: number;
  newIssuesCount: number;
  netIssueDelta: number;
  reassignedInCount: number;
  reassignedOutCount: number;
  unverifiedExcludedCount: number;
  byChannelDelta?: Partial<Record<AdminReportIssueChannel, number>>;
}

export interface AdminDeltaReportDto {
  comparable: boolean;
  incomparableReason?: string | null;
  currentSnapshotId: string;
  previousSnapshotId: string | null;
  currentCreatedAt: string;
  previousCreatedAt: string | null;
  centerCode: string;
  ruleVersion: string;
  scanIncludeMakeup: boolean;
  resolvedIssuesCount: number;
  newIssuesCount: number;
  netIssueDelta: number;
  newClasses: string[];
  removedClasses: string[];
  reassignedTeachers: AdminDeltaReassignedTeacherEntry[];
  unverifiedSourceChanges: AdminDeltaUnverifiedSourceChange[];
  byChannelDelta: Partial<Record<AdminReportIssueChannel, number>>;
  byInstructor: AdminDeltaInstructorItem[];
}

export interface AdminInstructorSummaryDto {
  instructorName: string;
  totalClasses: number;
  missingWeeklyOpsClasses: number;
  ungradedBtvnTotal: number;
  missingSpckCommentsTotal: number;
  missingSpckTasksClasses: number;
  makeupDebtCount: number;
  zaloReminderText: string;
  classCodes: string[];
  teacherKey?: string;
  lmsTeacherId?: string | null;
  username?: string;
  exactNameTones?: string;
  identityStatus?: AdminTeacherIdentityStatus;
  identityConflictReason?: string | null;
  candidateTeacherIds?: string[];
  hasVerifiedWorkEmail?: boolean;
  workEmailMasked?: string;
  canSendEmail?: boolean;
  emailBlockedReason?: string | null;
  zaloOverdueClasses?: number;
  lmsOverdueClasses?: number;
  checkpointMissingTotal?: number;
  btvnOutOfSyncClasses?: number;
  totalOpenIssues?: number;
  issueItems?: AdminSnapshotIssueItem[];
  lastRemindedAt?: string | null;
  recentlyReminded24h?: boolean;
  hasUnresolvedEmailAudit?: boolean;
  unresolvedEmailAuditUuid?: string | null;
}

export interface AdminAutoSyncConfigDto {
  enabled: boolean;
  times: string[];
  includeMakeupClasses: boolean;
  timezone?: string;
  updatedAt?: string | null;
}

export type AdminAutoSyncRunStatus =
  | "RUNNING"
  | "COMPLETED"
  | "PARTIAL"
  | "SKIPPED_LOCKED"
  | "SKIPPED_DISABLED"
  | "MISSED"
  | "FAILED";

export interface AdminAutoSyncRunDto {
  id?: number;
  centerCode: string;
  slotKey: string;
  status: AdminAutoSyncRunStatus | string;
  reason: string;
  runId: string | null;
  includeMakeupClasses: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface AdminAutoSyncActiveLockDto {
  lockKey: string;
  ownerId: string;
  ownerPid: number;
  mode: string;
  fencingToken: number;
  acquiredAt: string;
  leaseExpiresAt: string;
  heartbeatAt: string;
}

export interface AdminAutoSyncStatusDto {
  centerCode: string;
  config: AdminAutoSyncConfigDto;
  schedulerRunning: boolean;
  nextScheduledSlotKey: string | null;
  nextScheduledAtIso: string | null;
  activeLock: AdminAutoSyncActiveLockDto | null;
  recentRuns: AdminAutoSyncRunDto[];
}

export type AdminEmailDeliveryStatus =
  | "DRY_RUN"
  | "SENDING"
  | "SENT_SMTP"
  | "PARTIAL"
  | "REJECTED"
  | "FAILED_BEFORE_SEND"
  | "UNKNOWN"
  | "RECONCILED_CONFIRMED_SENT"
  | "RECONCILED_CONFIRMED_NOT_SENT";

export type AdminEmailMode = "dry_run" | "trial" | "official";

export type AdminEmailKind =
  | "TEACHER_SINGLE"
  | "TEACHER_BATCH"
  | "MANAGER_REPORT";

export interface AdminEmailConfigPublicStatusDto {
  hasSmtpConfig: boolean;
  smtpHostMasked: string;
  smtpPort: number;
  smtpTlsMode: "tls" | "starttls" | "disabled";
  hasTrialEmail: boolean;
  trialEmailMasked: string;
  managerAllowlistCount: number;
  managerAllowlistMasked: string[];
  configIssues: string[];
  outboundDispatchGuardLocked?: boolean;
  outboundDispatchGuardStatus?:
    | "ALLOWED"
    | "MISSING"
    | "LOCKED"
    | "CORRUPT"
    | "WATERMARK_LAG"
    | string
    | null;
  outboundDispatchGuardReason?: string | null;
}

export interface AdminEmailAuditSummaryDto {
  id?: number;
  auditUuid: string;
  kind: AdminEmailKind | string;
  batchUuid: string | null;
  centerCode: string;
  snapshotId: string;
  targetKey: string;
  recipientSha256: string;
  previewDigest: string;
  contentSha256: string;
  csvSha256: string | null;
  mode: AdminEmailMode | string;
  deliveryStatus: AdminEmailDeliveryStatus | string;
  acceptedCount: number;
  rejectedCount: number;
  issueCount: number;
  errorMessage: string | null;
  reconciledAt: string | null;
  reconciledBy: string | null;
  reconcileNote: string | null;
  activelySending?: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface AdminEmailIssueLineDto {
  classCode: string;
  sessionNumber: number;
  channel: AdminReportIssueChannel;
  issueType: string;
  count: number;
  summaryText: string;
}

export interface AdminTeacherEmailPreviewDto {
  previewToken: string;
  previewDigest: string;
  expiresAt: string;
  centerCode: string;
  snapshotId: string;
  mode: AdminEmailMode;
  teacherKey: string;
  lmsTeacherId: string | null;
  instructorName: string;
  identityStatus: AdminTeacherIdentityStatus;
  recipientMasked: string;
  recipientSha256: string;
  subject: string;
  textBody: string;
  htmlBody?: string;
  issueCount: number;
  classCodes: string[];
  issues: AdminEmailIssueLineDto[];
  canSend: boolean;
  blockedReason: string | null;
  blockedCode?: string | null;
  lastRemindedAt: string | null;
  recentlyReminded24h: boolean;
  hasUnresolvedAudit: boolean;
  unresolvedAuditUuid: string | null;
  duplicateWindowWarning?: {
    existingAuditUuid: string;
    secondsAgo: number;
  } | null;
}

export interface AdminBatchTeacherEmailPreviewItemDto {
  teacherKey: string;
  lmsTeacherId: string | null;
  instructorName: string;
  identityStatus: AdminTeacherIdentityStatus;
  recipientMasked: string;
  recipientSha256: string;
  subject: string;
  textBody: string;
  issueCount: number;
  classCodes: string[];
  issues: AdminEmailIssueLineDto[];
  eligible: boolean;
  defaultSelected: boolean;
  blockedReason: string | null;
  blockedCode?: string | null;
  lastRemindedAt: string | null;
  recentlyReminded24h: boolean;
  hasUnresolvedAudit: boolean;
  unresolvedAuditUuid: string | null;
}

export interface AdminBatchTeacherEmailPreviewDto {
  previewToken: string;
  previewDigest: string;
  expiresAt: string;
  centerCode: string;
  snapshotId: string;
  mode: AdminEmailMode;
  maxBatchSize: number;
  totalTeachers: number;
  eligibleCount: number;
  blockedCount: number;
  recentlyReminded24hCount: number;
  items: AdminBatchTeacherEmailPreviewItemDto[];
}

export interface AdminManagerEmailPreviewDto {
  previewToken: string;
  previewDigest: string;
  expiresAt: string;
  centerCode: string;
  snapshotId: string;
  mode: AdminEmailMode;
  recipientsMasked: string[];
  recipientCount: number;
  recipientSha256List: string[];
  subject: string;
  textBody: string;
  htmlBody?: string;
  csvFilename: string;
  csvRowCount: number;
  csvSha256: string;
  totalOpenIssues: number;
  affectedClassesCount: number;
  affectedTeachersCount: number;
  canSend: boolean;
  blockedReason: string | null;
  blockedCode?: string | null;
  hasUnresolvedAudit: boolean;
  unresolvedAuditUuid: string | null;
}

export interface AdminEmailSendItemResultDto {
  targetKey: string;
  instructorName?: string;
  recipientMasked: string;
  auditUuid: string | null;
  deliveryStatus: AdminEmailDeliveryStatus | string;
  acceptedCount: number;
  rejectedCount: number;
  skipped?: boolean;
  errorCode?: string | null;
  errorMessage?: string | null;
}

export interface AdminEmailSendResultDto {
  success: boolean;
  mode: AdminEmailMode;
  kind: AdminEmailKind;
  centerCode: string;
  snapshotId: string;
  batchUuid?: string | null;
  auditUuid?: string | null;
  deliveryStatus: AdminEmailDeliveryStatus | string;
  acceptedCount: number;
  rejectedCount: number;
  sentCount?: number;
  failedCount?: number;
  skippedCount?: number;
  unknownCount?: number;
  stoppedEarly?: boolean;
  errorCode?: string | null;
  errorMessage?: string | null;
  items?: AdminEmailSendItemResultDto[];
}

export interface AdminScanProgressState {
  isRunning: boolean;
  runId: string | null;
  scanScope: string | null;
  totalClasses: number;
  scannedClasses: number;
  currentClassCode: string | null;
  stopAfterCurrentRequested: boolean;
  lastError: string | null;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface AdminOverviewKpis {
  totalClasses: number;
  runningClasses: number;
  codingClasses: number;
  roboticsClasses: number;
  weeklyOpsIssuesCount: number;
  codingBtvnIssuesCount: number;
  codingUngradedSubmissionsTotal: number;
  spckAuditIssuesCount: number;
  gt9ClassesTotal: number;
  gt9MissingTasksCount: number;
  earlyWarningsTotal: number;
  rosterMismatchClassesCount: number;
  makeupDebtClassesCount: number;
  zaloOverdueIssuesCount?: number;
  lmsOverdueIssuesCount?: number;
  unverifiedBcnbClassesCount?: number;
  btvnEarlyMonitorClassesCount?: number;
  btvnInsufficientDataClassesCount?: number;
  conflictReviewTeachersCount?: number;
  needsConfirmTeachersCount?: number;
}

export interface AdminCenterOverviewResponse {
  success: boolean;
  centerCode: string;
  hasAdminLmsAuth: boolean;
  adminLmsUsernameMasked: string;
  adminTeachingUsernameMasked: string;
  teachingBaseOrigin: string;
  scanProgress: AdminScanProgressState;
  latestScanRun: {
    runId: string;
    scanScope: string;
    status: string;
    totalClasses: number;
    scannedClasses: number;
    startedAt?: string;
    finishedAt?: string | null;
  } | null;
  kpis: AdminOverviewKpis;
  classes: AdminClassRowDto[];
  instructors: AdminInstructorSummaryDto[];
  campusZaloSummaryText: string;
  makeupRecords: Array<{
    classCode: string;
    studentName: string;
    sessionLabel: string;
    teacher: string;
    status: string;
  }>;
  latestSnapshot?: AdminImmutableSnapshotDto | null;
  deltaReport?: AdminDeltaReportDto | null;
  snapshotStaleAfterMutation?: boolean;
  latestClassUpdatedAt?: string | null;
  directoryStatus?: AdminTeacherDirectoryStatusDto | null;
  teacherIdentityLinks?: AdminTeacherIdentityLinkDto[];
  emailConfigStatus?: AdminEmailConfigPublicStatusDto | null;
  autoSyncStatus?: AdminAutoSyncStatusDto | null;
  unresolvedEmailAudits?: AdminEmailAuditSummaryDto[];
}
