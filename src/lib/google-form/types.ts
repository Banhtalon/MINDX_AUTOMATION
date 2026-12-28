/**
 * Shared domain types & constants for `/google-form` (Đợt 3A / 3B).
 * Strictly zero Node.js runtime imports so both server modules and `'use client'` UI can import safely.
 */

export const MAX_GOOGLE_FORM_STUDENTS_PER_BATCH = 200;

export const GOOGLE_FORM_DEFAULT_PROFILE_KEY = "default";
export const GOOGLE_FORM_DEFAULT_PROFILE_LABEL = "Biểu mẫu hành chính MindX";
export const GOOGLE_FORM_DEFAULT_STUDENT_NAME_QUESTION = "Tên của em là?";
export const GOOGLE_FORM_DEFAULT_CLASS_CODE_QUESTION = "Mã lớp của em là?";
export const GOOGLE_FORM_DEFAULT_CAMPUS_AUTO_MAP_JSON =
  '{"VT":"Vũng Tàu - 205A Lê Hồng Phong"}';

export const GOOGLE_FORM_EXECUTION_MODES = [
  "local_simulation",
  "form_dry_run",
  "production",
] as const;

export type GoogleFormExecutionMode = (typeof GOOGLE_FORM_EXECUTION_MODES)[number];

export const GOOGLE_FORM_FIELD_TYPES = ["text", "radio", "select"] as const;

export type GoogleFormFieldType = (typeof GOOGLE_FORM_FIELD_TYPES)[number];

export const GOOGLE_FORM_SUBMISSION_STATUSES = [
  "PENDING",
  "SUBMITTING",
  "SUCCESS",
  "FAILED",
  "UNKNOWN",
  "CANCELLED_NOT_STARTED",
  "SIMULATED",
  "DRY_RUN_OK",
] as const;

export type GoogleFormSubmissionStatus = (typeof GOOGLE_FORM_SUBMISSION_STATUSES)[number];

export const GOOGLE_FORM_RECONCILE_STATUSES = [
  "SUCCESS",
  "FAILED",
  "CANCELLED_NOT_STARTED",
] as const;

export type GoogleFormReconcileStatus = (typeof GOOGLE_FORM_RECONCILE_STATUSES)[number];

export const GOOGLE_FORM_BATCH_STATUSES = [
  "APPROVED",
  "RUNNING",
  "COMPLETED",
  "PARTIAL",
  "FAILED",
  "CANCELLED",
] as const;

export type GoogleFormBatchStatus = (typeof GOOGLE_FORM_BATCH_STATUSES)[number];

/**
 * Statuses locked by SQLite partial unique index `uq_google_form_sub_active_lock`
 * across `(executionMode, formId, periodKey, obligationClassId, lmsStudentId)`.
 */
export const LOCKED_GOOGLE_FORM_SUBMISSION_STATUSES: ReadonlySet<GoogleFormSubmissionStatus> =
  new Set<GoogleFormSubmissionStatus>(["SUBMITTING", "SUCCESS", "UNKNOWN"]);

export const IN_FLIGHT_GOOGLE_FORM_SUBMISSION_STATUSES: ReadonlySet<GoogleFormSubmissionStatus> =
  new Set<GoogleFormSubmissionStatus>(["PENDING", "SUBMITTING"]);

export function isGoogleFormExecutionMode(value: unknown): value is GoogleFormExecutionMode {
  return (
    typeof value === "string" &&
    (GOOGLE_FORM_EXECUTION_MODES as readonly string[]).includes(value)
  );
}

export function isGoogleFormFieldType(value: unknown): value is GoogleFormFieldType {
  return (
    typeof value === "string" &&
    (GOOGLE_FORM_FIELD_TYPES as readonly string[]).includes(value)
  );
}

export function isGoogleFormSubmissionStatus(value: unknown): value is GoogleFormSubmissionStatus {
  return (
    typeof value === "string" &&
    (GOOGLE_FORM_SUBMISSION_STATUSES as readonly string[]).includes(value)
  );
}

export function isGoogleFormReconcileStatus(value: unknown): value is GoogleFormReconcileStatus {
  return (
    typeof value === "string" &&
    (GOOGLE_FORM_RECONCILE_STATUSES as readonly string[]).includes(value)
  );
}

export function isGoogleFormBatchStatus(value: unknown): value is GoogleFormBatchStatus {
  return (
    typeof value === "string" &&
    (GOOGLE_FORM_BATCH_STATUSES as readonly string[]).includes(value)
  );
}

export type GoogleFormObligationResolutionKind =
  | "INDEPENDENT_COURSES"
  | "SHARED_MAKEUP_OBLIGATION";

export interface GoogleFormObligationResolution {
  lmsStudentId: string;
  resolutionKind: GoogleFormObligationResolutionKind;
  /**
   * Required when `resolutionKind === "SHARED_MAKEUP_OBLIGATION"`: the canonical primary class ID
   * that owns the single obligation across main + makeup (`-HB`) enrollments.
   */
  obligationClassId?: string;
  /** Distinct `actualClassId`s explicitly covered by this teacher confirmation */
  actualClassIds: string[];
  note?: string;
}

export interface GoogleFormProfileDto {
  id: number;
  profileKey: string;
  label: string;
  formId: string;
  formUrl: string;
  configVersion: number;
  studentNameQuestion: string;
  classCodeQuestion: string;
  campusAutoMap: Record<string, string>;
  campusAutoMapJson: string;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface GoogleFormMappingDto {
  id: number;
  profileId: number;
  configVersion: number;
  question: string;
  fieldType: GoogleFormFieldType;
  value: string;
  sortOrder: number;
  createdAt: string;
  updatedAt: string;
}

export interface GoogleFormMappingInput {
  question: string;
  fieldType: GoogleFormFieldType;
  value: string;
  sortOrder?: number;
}

export interface GoogleFormRosterStudent {
  lmsStudentId: string;
  studentName: string;
  actualClassId: string;
  actualClassCode: string;
  obligationClassId: string;
  courseId?: string;
  courseName?: string;
  centreId?: string;
  centreCode?: string;
  campusValue?: string;
  activeInClass: boolean;
  isMakeupClass?: boolean;
  customAnswers?: Record<string, string>;
  lockedStatus?: GoogleFormSubmissionStatus | null;
  lockedSubmissionUuid?: string | null;
  lockedBatchId?: string | null;
  hasSameNameCollision?: boolean;
  hasCrossClassOverlap?: boolean;
}

export type GoogleFormConflictKind =
  | "SAME_STUDENT_MULTI_CLASS"
  | "SAME_NAME_DIFFERENT_STUDENT"
  | "ALREADY_LOCKED_SUBMISSION"
  | "DUPLICATE_OBLIGATION_IN_BATCH";

export interface GoogleFormOverlapClassRef {
  actualClassId: string;
  actualClassCode: string;
  obligationClassId: string;
  source: "CURRENT_BATCH" | "EXISTING_SUBMISSION";
  submissionUuid?: string;
  batchId?: string;
  status?: GoogleFormSubmissionStatus;
  hiddenAt?: string | null;
}

export interface GoogleFormOverlapConflict {
  conflictKey: string;
  kind: GoogleFormConflictKind;
  severity: "BLOCKING" | "WARNING";
  lmsStudentId?: string;
  lmsStudentIds?: string[];
  studentName: string;
  formId: string;
  periodKey: string;
  classes: GoogleFormOverlapClassRef[];
  resolved: boolean;
  resolutionKind?: GoogleFormObligationResolutionKind;
  resolvedObligationClassId?: string;
  message: string;
}

export interface GoogleFormBatchDto {
  batchId: string;
  profileId: number;
  formId: string;
  formUrl: string;
  configVersion: number;
  periodKey: string;
  executionMode: GoogleFormExecutionMode;
  approvedSnapshotHash: string;
  approvedPayloadJson: string;
  status: GoogleFormBatchStatus;
  totalRows: number;
  completedRows: number;
  startedAt: string | null;
  finishedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface GoogleFormSubmissionDto {
  id: number;
  submissionUuid: string;
  batchId: string;
  executionMode: GoogleFormExecutionMode;
  formId: string;
  periodKey: string;
  actualClassId: string;
  actualClassCode: string;
  obligationClassId: string;
  lmsStudentId: string;
  studentName: string;
  status: GoogleFormSubmissionStatus;
  httpStatus: number | null;
  confirmationMatched: boolean;
  message: string;
  screenshotPath: string | null;
  hiddenAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface GoogleFormApprovedRowSnapshotInput {
  actualClassId: string;
  actualClassCode: string;
  obligationClassId: string;
  lmsStudentId: string;
  studentName: string;
  campusValue?: string;
  answers?: Record<string, string>;
}

export interface GoogleFormApprovedBatchSnapshotInput {
  profileId: number;
  profileKey?: string;
  formId: string;
  formUrl: string;
  configVersion: number;
  periodKey: string;
  executionMode: GoogleFormExecutionMode;
  studentNameQuestion: string;
  classCodeQuestion: string;
  campusAutoMap?: Record<string, string>;
  mappings: GoogleFormMappingInput[];
  rows: GoogleFormApprovedRowSnapshotInput[];
  obligationResolutions?: GoogleFormObligationResolution[];
}

export type ParseGoogleFormUrlErrorCode =
  | "EMPTY_URL"
  | "INVALID_URL"
  | "UNSUPPORTED_PROTOCOL"
  | "UNSUPPORTED_HOST"
  | "UNSUPPORTED_PATH"
  | "INVALID_FORM_ID"
  | "UNSAFE_URL_PARAMETERS";

export type ParseGoogleFormUrlResult =
  | {
      ok: true;
      formId: string;
      canonicalUrl: string;
      isLocalTestOrigin: boolean;
      isPublishedForm: boolean;
    }
  | {
      ok: false;
      code: ParseGoogleFormUrlErrorCode;
      error: string;
    };

export type ValidatePeriodKeyResult =
  | {
      ok: true;
      periodKey: string;
    }
  | {
      ok: false;
      error: string;
    };

export type GoogleFormSuggestedQuestionRole =
  | "studentName"
  | "classCode"
  | "campus"
  | null;

export interface GoogleFormInspectedQuestionDto {
  question: string;
  fieldType: GoogleFormFieldType | "unsupported";
  supported: boolean;
  rawTypeCode?: number;
  required: boolean;
  options: string[];
  suggestedRole: GoogleFormSuggestedQuestionRole;
}

export interface GoogleFormInspectResultDto {
  formUrl: string;
  formId: string;
  title: string;
  questions: GoogleFormInspectedQuestionDto[];
  suggestedStudentNameQuestion: string | null;
  suggestedClassCodeQuestion: string | null;
  suggestedCampusQuestion: string | null;
  resolvedFromShortLink: boolean;
  source: "html_payload" | "html_dom";
}

export interface GoogleFormSuggestedClassDto {
  classCode: string;
  className?: string;
  courseName?: string;
  teacherRole?: string;
  isSubstitute?: boolean;
  isMakeup?: boolean;
  studentCount?: number;
}

export interface GoogleFormTeacherClassGroupDto {
  teacherName: string;
  classCodes: string[];
}
