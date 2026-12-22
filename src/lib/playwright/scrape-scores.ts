import type { Locator } from "playwright";
import { BrowserManager } from "./browser-manager";
import { authService } from "./auth";
import { LmsHelpers } from "./lms-helpers";
import { SELECTORS } from "./selectors";
import { createNetworkInterceptor } from "./network-interceptor";
import {
  normalizeVietnameseName as _normalizeVietnameseName,
  normalizeVietnameseNamePreserveTones as _normalizeVietnameseNamePreserveTones,
} from "../utils/vietnamese-match";
const sharedNormViName = typeof _normalizeVietnameseName === "function" ? _normalizeVietnameseName : (console as any).__mindxVietnameseMatch?.normalizeVietnameseName;
const sharedNormViPreserveTones: (s: string) => string =
  typeof _normalizeVietnameseNamePreserveTones === "function"
    ? _normalizeVietnameseNamePreserveTones
    : (s: string) =>
        String(s || "")
          .normalize("NFC")
          .trim()
          .toLowerCase()
          .replace(/\s+/g, " ");
import {
  studentRepo,
  jobLogRepo,
  scoreMatrixRepo,
  session14EvalRepo,
  sessionFeedbackRepo,
  reportCardRepo,
  isLegoRoboticsClassCode,
  isRoboticsClassCode,
  getDb,
  type StudentRecord,
  type SpckSession14EvaluationRecord,
  type SessionFeedbackRecord,
} from "../db/sqlite";
import {
  parseCheckpointDataJson as _parseCheckpointDataJsonSc,
  reconcileCheckpointTestScores as _reconcileCheckpointTestScoresSc,
} from "../checkpoint/checkpoint-competency";
import {
  isLmsApiReadEnabled as _isLmsApiReadEnabledSc,
  isLmsAuthFailureError as _isLmsAuthFailureErrorSc,
  isLmsTokenBootstrapRequiredError as _isLmsTokenBootstrapRequiredErrorSc,
  isLmsTransientAuthError as _isLmsTransientAuthErrorSc,
  isQueueStoppedError as _isQueueStoppedErrorSc,
  lmsHttpClient as _lmsHttpClientSc,
} from "../lms/lms-http-client";
import { redactSecrets as _redactSecretsSc } from "../security/secret-redactor";
import { ensureQueueNotStopped as _ensureQueueNotStoppedSc } from "../teaching/teaching-http-client";
import { resolveKnownLmsClassId as _resolveKnownLmsClassIdSc } from "../lms/lms-class-id-store";
import { saveLmsClassIdMapping as _saveLmsClassIdMappingSc } from "../db/json-config";
import {
  isValidLmsClassCode as _isValidLmsClassCodeSc,
  isValidLmsClassObjectId as _isValidLmsClassObjectIdSc,
} from "../lms/lms-class-url";
import {
  round2,
  normalizeScoreToScale5,
  computeCheckpointStage,
  computeFinalStage,
  type ClassReportCardLmsSnapshot,
  type ReportCardBtvnSessionMeta,
  type StudentBtvnSessionRaw,
  type StudentReportCardSnapshotItem,
  type StudentStageRawScores,
} from "../report-card/report-card-calculator";
import {
  isConfirmedUnsubmittedInProgress as _isConfirmedUnsubmittedInProgressSc,
} from "../report-card/homework-completion-helpers";

export type ScoreCellStatus =
  | "GRADED"
  | "SUBMITTED_UNGRADED"
  | "NOT_SUBMITTED"
  | "REDO_REQUESTED";

export type ScoreCellObservationKind =
  | "EXPLICIT_NOT_SUBMITTED"
  | "EMPTY_CELL"
  | "UNRECOGNIZED_TEXT"
  | "EXPLICIT_STATUS"
  | "INFERRED_FROM_REPORT_CARD";

export interface ScoreColumnInfo {
  colIndex: number;
  columnId: string;
  lessonId?: string;
  title: string;
  sessionNumber: number;
  lessonType?: string;
}

export interface PracticeTaskSubmissionSummary {
  submissionId: string;
  category: string;
  taskIndex?: number;
  status: ScoreCellStatus;
  score: number | null;
  attachments: string[];
  teacherNote: string;
  submittedAt: string;
  submittedCount?: number | null;
  rawLmsStatus?: string;
}

export interface StudentScoreCell {
  columnId: string;
  lessonId?: string;
  sessionNumber: number;
  status: ScoreCellStatus;
  score: number | null; // Practice / main score (strictly preserves 0 when 0/100)
  practiceTask1Score?: number | null;
  practiceTask2Score?: number | null;
  quizScore?: number | null; // Optional Quiz score on Denise/LMS
  maxScore: number;
  submissionId?: string | null;
  attachments?: string[];
  practiceTasks?: PracticeTaskSubmissionSummary[];
  teacherNote?: string;
  submittedAt?: string;
  submittedCount?: number | null;
  rawLmsStatus?: string;
  gradedCountText?: string; // e.g., "1/1", "1/2", "2/2" or "0/1"
  observationKind?: ScoreCellObservationKind;
  expectedPracticeTaskCount?: number;
  hasQuizTask?: boolean;
  needsReviewReason?: string;
  rawText: string;
}

export interface StudentScoreRow {
  studentId: string;
  studentUid?: string;
  fullName: string;
  isActive: boolean;
  cells: Record<string, StudentScoreCell>;
  averageScore: number | null;
  averageQuizScore?: number | null;
  gradedCount: number;
  submittedUngradedCount: number;
  notSubmittedCount: number;
  redoCount: number;
}

export interface ClassScoreMatrixResult {
  success: boolean;
  classId: string;
  classCode: string;
  lmsClassId?: string;
  columns: ScoreColumnInfo[];
  rows: StudentScoreRow[];
  summary: {
    totalStudents: number;
    totalColumns: number;
    gradedCells: number;
    submittedUngradedCells: number;
    notSubmittedCells: number;
    redoCells: number;
    zeroScoreCells: number;
  };
  reportCardSnapshot?: ClassReportCardLmsSnapshot;
  scrapedAt: string;
  error?: string;
  isTransientAuthError?: boolean;
}

export type FastPureApiScrapeResult =
  | {
      handled: true;
      result: ClassScoreMatrixResult;
      authError?: undefined;
      transientAuthError?: undefined;
    }
  | {
      handled: true;
      authError: string;
      transientAuthError?: undefined;
      result?: ClassScoreMatrixResult;
    }
  | {
      handled: true;
      transientAuthError: string;
      authError?: undefined;
      result?: ClassScoreMatrixResult;
    }
  | { handled: false; reason?: string };

export interface ExtractReportCardSnapshotParams {
  classId: string;
  classCode: string;
  lmsClassId?: string;
  isRobotics?: boolean;
  submissionGqlData?: any;
  classByIdGqlData?: any;
  existingStudents?: StudentRecord[];
  session14Evals?: SpckSession14EvaluationRecord[];
  checkpointFeedbacks?: SessionFeedbackRecord[];
  fallbackMatrix?: {
    columns: ScoreColumnInfo[];
    rows: StudentScoreRow[];
  };
  includeCheckpointSessionBtvn?: boolean;
  scrapedAt?: string;
}

export function isLmsSubmittedStatus(rawStatus: unknown): boolean {
  const st = String(rawStatus || "").trim().toUpperCase();
  return st === "SUBMITTED" || st === "RE_SUBMITTED" || st === "RESUBMITTED";
}

function isExplicitLmsNotSubmittedStatus(rawStatus: unknown): boolean {
  const st = String(rawStatus || "").trim().toUpperCase();
  return (
    st === "NOT_SUBMITTED" ||
    st === "UNSUBMITTED" ||
    st === "NO_SUBMISSION" ||
    st === "ASSIGNED" ||
    st === "NEW"
  );
}

function safeIsConfirmedUnsubmittedInProgress(item: {
  rawLmsStatus?: string | null;
  status?: string | null;
  submittedCount?: number | null;
  submittedAt?: string | null;
  attachments?: string[];
}): boolean {
  if (typeof _isConfirmedUnsubmittedInProgressSc === "function") {
    return _isConfirmedUnsubmittedInProgressSc(item);
  }
  const raw = String(
    item.rawLmsStatus !== undefined && item.rawLmsStatus !== null
      ? item.rawLmsStatus
      : item.status || ""
  )
    .trim()
    .toUpperCase();
  if (raw !== "IN_PROGRESS") return false;
  const hasAtt = Array.isArray(item.attachments) && item.attachments.filter(Boolean).length > 0;
  const hasAt = Boolean(String(item.submittedAt || "").trim());
  if (hasAtt || hasAt) return false;
  return (
    typeof item.submittedCount === "number" &&
    Number.isInteger(item.submittedCount) &&
    item.submittedCount === 0
  );
}

function getPracticeSubmissionDistinctKey(sub: any, fallbackIdx: number): string {
  const rawCat = String(sub?.category || "").trim().toUpperCase();
  if (rawCat && /(\d+)$/.test(rawCat)) {
    return rawCat;
  }
  if (rawCat && rawCat !== "PRACTICE") {
    return rawCat;
  }
  const subId = String(sub?.id || "").trim();
  if (subId) {
    return `ID:${subId}`;
  }
  return `ANON_${fallbackIdx}`;
}

function safeRound2Val(val: number): number {
  if (typeof round2 === "function") {
    return round2(val);
  }
  if (typeof val !== "number" || !Number.isFinite(val) || val === 0) return 0;
  const sign = val < 0 ? -1 : 1;
  const absClean = Number(Math.abs(val).toFixed(10));
  const rounded = Number(`${Math.round(Number(`${absClean}e2`))}e-2`);
  return sign * (rounded === 0 ? 0 : rounded);
}

function safeNormToScale5(rawScore: number | null | undefined, maxScore = 100): number | null {
  if (typeof normalizeScoreToScale5 === "function") {
    return normalizeScoreToScale5(rawScore, maxScore);
  }
  if (
    rawScore === null ||
    rawScore === undefined ||
    typeof rawScore !== "number" ||
    !Number.isFinite(rawScore)
  ) {
    return null;
  }
  const safeMax =
    typeof maxScore === "number" && Number.isFinite(maxScore) && maxScore > 0 ? maxScore : 100;
  const clamped = Math.max(0, Math.min(safeMax, rawScore));
  return safeRound2Val((clamped / safeMax) * 5);
}

function safeCheckIsRobotics(classCode: string): boolean {
  if (typeof isRoboticsClassCode === "function") {
    return isRoboticsClassCode(classCode);
  }
  const upper = String(classCode || "").trim().toUpperCase();
  return /\bROB(?:OTICS)?\b|(?:-|_)ROB|[A-Z]*ROB\d/i.test(upper);
}

function normalizeStudentNameKey(s: string): string {
  return sharedNormViName(String(s || ""));
}

function normalizeLookupId(id: string | null | undefined): string {
  const trimmed = String(id || "").trim();
  return /^[a-f0-9]{24}$/i.test(trimmed) ? trimmed.toLowerCase() : trimmed;
}

function getEffectiveBoundLmsId(st: StudentRecord | null | undefined): string {
  if (!st) return "";
  const lmsId = normalizeLookupId(st.lmsStudentId);
  if (lmsId) return lmsId;
  const stuId = String(st.studentId || "").trim();
  return /^[a-f0-9]{24}$/i.test(stuId) ? stuId.toLowerCase() : "";
}

/**
 * Filters out deactivated legacy unbound `STU_*` student rows that have been superseded
 * by a bound/24-hex canonical LMS student record sharing the exact same tone-preserving Vietnamese name.
 * Preserves active unbound `STU_*` rows, unmatched inactive `STU_*` rows, bound `STU_*` rows,
 * tone-distinct departed classmates (e.g. "Nguyễn Hòa" vs "Nguyễn Hoa"),
 * and all distinct 24-hex homonym classmates.
 */
export function filterSupersededLegacyUnboundStudents(
  existingStudents: StudentRecord[]
): StudentRecord[] {
  if (!Array.isArray(existingStudents) || existingStudents.length === 0) {
    return [];
  }
  const boundCanonicalNormNames = new Set<string>();
  for (const st of existingStudents) {
    if (!st) continue;
    const stuId = String(st.studentId || "").trim();
    const lmsId = String(st.lmsStudentId || "").trim();
    const isCanonicalOrBound = Boolean(lmsId) || /^[a-f0-9]{24}$/i.test(stuId);
    if (!isCanonicalOrBound) continue;
    const norm = sharedNormViPreserveTones(st.fullName);
    if (norm) boundCanonicalNormNames.add(norm);
  }
  if (boundCanonicalNormNames.size === 0) {
    return existingStudents;
  }
  return existingStudents.filter((st) => {
    if (!st) return false;
    const stuId = String(st.studentId || "").trim();
    const lmsId = String(st.lmsStudentId || "").trim();
    const isInactive = Number(st.isActive ?? 1) === 0;
    const isLegacyUnboundStu = /^STU_/i.test(stuId) && !lmsId;
    if (!isInactive || !isLegacyUnboundStu) return true;
    const norm = sharedNormViPreserveTones(st.fullName);
    return !norm || !boundCanonicalNormNames.has(norm);
  });
}

const safeParseCpDataSc =
  typeof _parseCheckpointDataJsonSc === "function"
    ? _parseCheckpointDataJsonSc
    : () => null;

const safeReconcileCpScoresSc =
  typeof _reconcileCheckpointTestScoresSc === "function"
    ? _reconcileCheckpointTestScoresSc
    : (params: {
        slotTheory: number | null | undefined;
        slotPractice: number | null | undefined;
        subTheory: number | null | undefined;
        subPractice: number | null | undefined;
        subPracticeStatus?: string | null;
        subPracticeHasAttachments?: boolean;
        manualTheory?: number | null;
        manualPractice?: number | null;
        userEditedTheory?: boolean;
        userEditedPractice?: boolean;
      }) => {
        const normOpt = (v: unknown): number | null => {
          if (v === null || v === undefined || typeof v === "boolean" || v === "") return null;
          const n = Number(v);
          if (!Number.isFinite(n) || n < 0) return null;
          return Math.round(Math.max(0, Math.min(5, n)) * 100) / 100;
        };
        const slotLt = normOpt(params.slotTheory);
        const slotTh = normOpt(params.slotPractice);
        const subLt = normOpt(params.subTheory);
        const subTh = normOpt(params.subPractice);
        const manualLt = normOpt(params.manualTheory);
        const manualTh = normOpt(params.manualPractice);
        let theoryScore: number | null = null;
        if (params.userEditedTheory && manualLt !== null) theoryScore = manualLt;
        else if (slotLt !== null && slotLt > 0) theoryScore = slotLt;
        else if (subLt !== null && subLt > 0) theoryScore = subLt;
        else if (slotLt === 0) theoryScore = 0;
        else if (subLt === 0) theoryScore = 0;

        const stUp = String(params.subPracticeStatus || "").trim().toUpperCase();
        const waitingSub =
          subTh === null &&
          (stUp === "SUBMITTED_UNGRADED" || stUp === "REDO_REQUESTED") &&
          Boolean(params.subPracticeHasAttachments);
        let practiceScore: number | null = null;
        let hasUngradedPractice = false;
        if (params.userEditedPractice && manualTh !== null) practiceScore = manualTh;
        else if (slotTh !== null && slotTh > 0) practiceScore = slotTh;
        else if (subTh !== null && subTh > 0) practiceScore = subTh;
        else if (waitingSub) {
          practiceScore = null;
          hasUngradedPractice = true;
        } else if (slotTh === 0) practiceScore = 0;
        else if (subTh === 0) practiceScore = 0;
        return { theoryScore, practiceScore, hasUngradedPractice };
      };

const safeIsLmsApiReadSc =
  typeof _isLmsApiReadEnabledSc === "function" ? _isLmsApiReadEnabledSc : () => false;
const safeIsQueueStoppedSc =
  typeof _isQueueStoppedErrorSc === "function"
    ? _isQueueStoppedErrorSc
    : (e: unknown) => /QUEUE_STOPPED/i.test(e instanceof Error ? e.message : String(e ?? ""));
const safeIsLmsTokenBootstrapRequiredSc =
  typeof _isLmsTokenBootstrapRequiredErrorSc === "function"
    ? _isLmsTokenBootstrapRequiredErrorSc
    : (e: unknown) =>
        (e instanceof Error ? e.message : String(e ?? "")).includes("[Token Bootstrap Required]");
const safeIsLmsAuthFailureSc =
  typeof _isLmsAuthFailureErrorSc === "function"
    ? _isLmsAuthFailureErrorSc
    : (e: unknown) => {
        if (!e || safeIsQueueStoppedSc(e) || safeIsLmsTokenBootstrapRequiredSc(e)) {
          return false;
        }
        return /\[Auth Error\]|\[Auth Role Mismatch\]|\[Auth Restore Error\]|USER_DISABLED|MFA_REQUIRED|CAPTCHA_REQUIRED|wrongLoginCredentials|INVALID_LOGIN_CREDENTIALS|Chưa cấu hình tài khoản|Sai tài khoản hoặc mật khẩu|Không thể xác thực LMS|Lỗi đăng nhập LMS|Đã gửi form đăng nhập\s+(?:LMS|TEACHING)\s+nhưng chưa phát hiện phiên thành công|yêu cầu xác thực 2 lớp/i.test(
          e instanceof Error ? e.message : String(e ?? "")
        );
      };
const safeIsLmsTransientAuthErrorSc =
  typeof _isLmsTransientAuthErrorSc === "function"
    ? _isLmsTransientAuthErrorSc
    : (e: unknown) =>
        Boolean(
          e &&
            typeof e === "object" &&
            ((e as any).isTransientDirectAuthError === true ||
              (e as any).isTransientRefreshError === true)
        );
const safeEnsureQueueNotStoppedSc =
  typeof _ensureQueueNotStoppedSc === "function" ? _ensureQueueNotStoppedSc : () => {};
const safeRedactSecretsSc =
  typeof _redactSecretsSc === "function"
    ? _redactSecretsSc
    : (v: unknown) => (v instanceof Error ? v.message : String(v ?? ""));
const safeResolveKnownLmsClassIdSc =
  typeof _resolveKnownLmsClassIdSc === "function"
    ? _resolveKnownLmsClassIdSc
    : () => ({ lmsClassId: null, source: "NONE" as const });
const safeSaveLmsClassIdMappingSc =
  typeof _saveLmsClassIdMappingSc === "function" ? _saveLmsClassIdMappingSc : () => {};
const safeIsValidLmsClassCodeSc =
  typeof _isValidLmsClassCodeSc === "function"
    ? _isValidLmsClassCodeSc
    : (raw: unknown) => /^[A-Z0-9][A-Z0-9_-]{1,63}$/.test(String(raw ?? "").trim().toUpperCase());
const safeIsValidLmsClassObjectIdSc =
  typeof _isValidLmsClassObjectIdSc === "function"
    ? _isValidLmsClassObjectIdSc
    : (raw: unknown) => /^[a-zA-Z0-9_-]{8,64}$/.test(String(raw ?? "").trim());

function stripHtmlTagsClean(raw?: string | null): string {
  if (!raw) return "";
  return String(raw)
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function isPracticeSubmissionItem(sub: any): boolean {
  if (!sub || typeof sub !== "object") return false;
  const cat = String(sub.category || "").toUpperCase();
  const tp = String(sub.type || "").toUpperCase();
  const subTp = String(sub.submissionType || "").toUpperCase();
  if (cat === "QUIZ" || tp === "QUIZ" || subTp === "QUIZ") return false;
  return (
    cat === "PRACTICE_TASK1" ||
    cat === "PRACTICE_TASK2" ||
    cat.startsWith("PRACTICE") ||
    cat.startsWith("TASK") ||
    tp === "UPLOAD_FILE" ||
    tp === "SCRATCH" ||
    subTp === "PRACTICE"
  );
}

function sortPracticeSubmissions(subs: any[]): any[] {
  return [...subs].sort((a, b) => {
    const catA = String(a?.category || "").toUpperCase();
    const catB = String(b?.category || "").toUpperCase();
    const rankA = catA === "PRACTICE_TASK1" ? 1 : catA === "PRACTICE_TASK2" ? 2 : 3;
    const rankB = catB === "PRACTICE_TASK1" ? 1 : catB === "PRACTICE_TASK2" ? 2 : 3;
    if (rankA !== rankB) return rankA - rankB;
    return String(a?.id || "").localeCompare(String(b?.id || ""));
  });
}

function normalizeStageScoreToScale5(val: unknown): number | null {
  if (val === null || val === undefined || typeof val === "boolean" || String(val).trim() === "") {
    return null;
  }
  const num = Number(val);
  if (!Number.isFinite(num) || num < 0) return null;
  if (num > 5) {
    return safeNormToScale5(num, 100);
  }
  return safeRound2Val(Math.max(0, Math.min(5, num)));
}

function isDedicatedCheckpointLesson(
  lessonType: string | null | undefined,
  title: string | null | undefined,
  opts?: { strictStartCheckpoint?: boolean }
): boolean {
  const typeUpper = String(lessonType || "").trim().toUpperCase();
  if (typeUpper === "CHECKPOINT") return true;
  const titleStr = String(title || "").trim().normalize("NFC");
  if (!titleStr || /^(?:homework|bài\s*tập|btvn|hw\s*\d+)(?:\b|\d)/i.test(titleStr)) {
    return false;
  }
  const titleRe = opts?.strictStartCheckpoint
    ? /(?:bài\s*kiểm\s*tra|kiểm\s*tra\s*định\s*kỳ|^check\s*[-_]?\s*point\b|^checkpoint\b|\bcp\s*[-_#]?\s*0?[12]\b)/i
    : /(?:bài\s*kiểm\s*tra|kiểm\s*tra\s*định\s*kỳ|check\s*[-_]?\s*point|checkpoint|\bcp\s*[-_#]?\s*0?[12]\b)/i;
  return titleRe.test(titleStr);
}

function resolveCheckpointLessonStage(lesson: {
  id: string;
  title: string;
  displayOrder?: number;
}): 1 | 2 | null {
  const titleStr = String(lesson.title || "").trim();
  const idStr = String(lesson.id || "").trim();
  const combined = `${titleStr} ${idStr}`.trim();

  if (
    /(?:checkpoint|check\s*[-_]?\s*point|cp|lần|định\s*kỳ(?:\s*lần)?)\s*[-_#]?\s*0?2\b/i.test(
      combined
    ) ||
    /(?:buổi|bài|session|slot|lesson)\s*0?(?:8|9)\b/i.test(titleStr)
  ) {
    return 2;
  }
  if (
    /(?:checkpoint|check\s*[-_]?\s*point|cp|lần|định\s*kỳ(?:\s*lần)?)\s*[-_#]?\s*0?1\b/i.test(
      combined
    ) ||
    /(?:buổi|bài|session|slot|lesson)\s*0?(?:4|5)\b/i.test(titleStr)
  ) {
    return 1;
  }
  return null;
}

export class ScoreScraper {
  private static async fetchScorePayloadsViaApi(
    classCode: string,
    isRobotics: boolean,
    options?: { noPlaywrightBootstrap?: boolean }
  ): Promise<{
    lmsClassId: string;
    classByIdGqlData: any;
    submissionGqlData: any;
  }> {
    safeEnsureQueueNotStoppedSc();
    if (
      typeof _lmsHttpClientSc?.getClassById !== "function" ||
      typeof _lmsHttpClientSc?.findClassByCode !== "function"
    ) {
      throw new Error("Bộ kết nối LMS API chưa sẵn sàng.");
    }

    const apiCallOpts = options?.noPlaywrightBootstrap
      ? { noPlaywrightBootstrap: true as const }
      : undefined;

    const callGetClassById = (id: string) =>
      apiCallOpts
        ? _lmsHttpClientSc.getClassById("TEACHER", id, apiCallOpts)
        : _lmsHttpClientSc.getClassById("TEACHER", id);

    const callFindSubmissionsByClass = (id: string) =>
      apiCallOpts
        ? _lmsHttpClientSc.findStudentSubmissionByClass("TEACHER", id, apiCallOpts)
        : _lmsHttpClientSc.findStudentSubmissionByClass("TEACHER", id);

    const callFindClassByCode = () =>
      apiCallOpts
        ? _lmsHttpClientSc.findClassByCode("TEACHER", classCode, undefined, apiCallOpts)
        : _lmsHttpClientSc.findClassByCode("TEACHER", classCode);

    const validateSubmissionPayload = (
      subRes: { submissionGqlData: any | null; error?: string } | null | undefined,
      expectedClassId: string
    ): any => {
      if (!subRes?.submissionGqlData) {
        throw new Error(
          subRes?.error ||
            `Không tải được FindStudentSubmissionByClass qua API cho lớp ${classCode}.`
        );
      }
      const gqlPayload = subRes.submissionGqlData;
      const subClassCode = String(
        gqlPayload?.classCode || gqlPayload?.class?.code || gqlPayload?.class?.name || ""
      )
        .trim()
        .toUpperCase();
      const subClassId = String(gqlPayload?.classId || gqlPayload?.class?.id || "").trim();
      if (
        (subClassCode && subClassCode !== classCode) ||
        (subClassId && subClassId !== expectedClassId && subClassId.toUpperCase() !== classCode)
      ) {
        throw new Error(
          `Dữ liệu FindStudentSubmissionByClass trả về thuộc lớp khác ('${subClassId || subClassCode}' !== '${expectedClassId}').`
        );
      }
      if (Array.isArray(gqlPayload?.submissions)) {
        const mismatchSub = gqlPayload.submissions.find((s: any) => {
          const cid = String(s?.classId || "").trim();
          return Boolean(cid) && cid !== expectedClassId && cid.toUpperCase() !== classCode;
        });
        if (mismatchSub) {
          throw new Error(
            `Phát hiện bài nộp thuộc lớp khác ('${mismatchSub.classId}' !== '${expectedClassId}') trong FindStudentSubmissionByClass.`
          );
        }
      }
      return gqlPayload;
    };

    const rethrowPriorityFailure = (
      outcomes: Array<PromiseSettledResult<any>>
    ): void => {
      for (const o of outcomes) {
        if (o.status === "rejected" && safeIsQueueStoppedSc(o.reason)) {
          throw o.reason;
        }
      }
      for (const o of outcomes) {
        if (
          o.status === "rejected" &&
          (safeIsLmsAuthFailureSc(o.reason) ||
            safeIsLmsTransientAuthErrorSc(o.reason) ||
            safeIsLmsTokenBootstrapRequiredSc(o.reason))
        ) {
          throw o.reason;
        }
      }
    };

    let targetLmsId = "";
    const cached = safeResolveKnownLmsClassIdSc(classCode);
    if (
      cached.lmsClassId &&
      safeIsValidLmsClassObjectIdSc(cached.lmsClassId) &&
      cached.lmsClassId.toUpperCase() !== classCode
    ) {
      targetLmsId = cached.lmsClassId;
    }

    let classByIdGqlData: any = null;
    let prefetchedSubOutcome: PromiseSettledResult<{
      submissionGqlData: any | null;
      error?: string;
    }> | null = null;
    let prefetchedForLmsId = "";

    if (targetLmsId) {
      if (!isRobotics && typeof _lmsHttpClientSc.findStudentSubmissionByClass === "function") {
        // Fire GetClassById and FindStudentSubmissionByClass concurrently to halve pure-API latency!
        const [classOutcome, subOutcome] = await Promise.allSettled([
          callGetClassById(targetLmsId),
          callFindSubmissionsByClass(targetLmsId),
        ]);
        rethrowPriorityFailure([classOutcome, subOutcome]);
        if (classOutcome.status === "rejected") {
          throw classOutcome.reason;
        }
        const byCached = classOutcome.value;
        const cachedCode = String(
          byCached.clsPayload?.name || byCached.clsPayload?.code || byCached.clsPayload?.classCode || ""
        )
          .trim()
          .toUpperCase();
        if (byCached.clsPayload && (!cachedCode || cachedCode === classCode)) {
          classByIdGqlData = byCached.clsPayload;
          prefetchedSubOutcome = subOutcome;
          prefetchedForLmsId = targetLmsId;
        }
        // If cached targetLmsId pointed to a stale/different classCode, discard BOTH payloads
        // cleanly and fall back to findClassByCode below.
      } else {
        const byCached = await callGetClassById(targetLmsId);
        const cachedCode = String(
          byCached.clsPayload?.name || byCached.clsPayload?.code || byCached.clsPayload?.classCode || ""
        )
          .trim()
          .toUpperCase();
        if (byCached.clsPayload && (!cachedCode || cachedCode === classCode)) {
          classByIdGqlData = byCached.clsPayload;
        }
      }
    }

    if (!classByIdGqlData) {
      const foundCls = await callFindClassByCode();
      const foundId = String(foundCls?.id ?? foundCls?._id ?? "").trim();
      if (!foundId) {
        throw new Error(`Không tìm thấy lớp ${classCode} qua API LMS.`);
      }
      if (!isRobotics && typeof _lmsHttpClientSc.findStudentSubmissionByClass === "function") {
        const [classOutcome, subOutcome] = await Promise.allSettled([
          callGetClassById(foundId),
          callFindSubmissionsByClass(foundId),
        ]);
        rethrowPriorityFailure([classOutcome, subOutcome]);
        if (classOutcome.status === "rejected") {
          throw classOutcome.reason;
        }
        const byFound = classOutcome.value;
        if (!byFound.clsPayload) {
          throw new Error(byFound.error || `Không tải được GetClassById cho lớp ${classCode}.`);
        }
        classByIdGqlData = byFound.clsPayload;
        targetLmsId = foundId;
        prefetchedSubOutcome = subOutcome;
        prefetchedForLmsId = foundId;
      } else {
        const byFound = await callGetClassById(foundId);
        if (!byFound.clsPayload) {
          throw new Error(byFound.error || `Không tải được GetClassById cho lớp ${classCode}.`);
        }
        classByIdGqlData = byFound.clsPayload;
        targetLmsId = foundId;
      }
    }

    const payloadCode = String(
      classByIdGqlData?.name || classByIdGqlData?.code || classByIdGqlData?.classCode || ""
    )
      .trim()
      .toUpperCase();
    if (payloadCode && payloadCode !== classCode) {
      throw new Error(
        `Dữ liệu GetClassById trả về thuộc lớp khác ('${payloadCode}' !== '${classCode}').`
      );
    }

    const resolvedId = String(
      classByIdGqlData?.id ?? classByIdGqlData?._id ?? targetLmsId ?? ""
    ).trim();
    if (!resolvedId) {
      throw new Error(`Thiếu ID lớp LMS cho ${classCode} từ GetClassById.`);
    }

    let submissionGqlData: any = null;
    if (!isRobotics) {
      if (prefetchedSubOutcome && prefetchedForLmsId === resolvedId) {
        if (prefetchedSubOutcome.status === "rejected") {
          throw prefetchedSubOutcome.reason;
        }
        submissionGqlData = validateSubmissionPayload(prefetchedSubOutcome.value, resolvedId);
      } else {
        const subRes = await callFindSubmissionsByClass(resolvedId);
        submissionGqlData = validateSubmissionPayload(subRes, resolvedId);
      }
    }

    if (
      safeIsValidLmsClassCodeSc(classCode) &&
      !/^(TEST|AUDIT|R\d+|CLASS_|SYNTH)/i.test(classCode) &&
      safeIsValidLmsClassObjectIdSc(resolvedId) &&
      resolvedId.toUpperCase() !== classCode
    ) {
      try {
        safeSaveLmsClassIdMappingSc(classCode, resolvedId);
      } catch {}
    }

    return {
      lmsClassId: resolvedId,
      classByIdGqlData,
      submissionGqlData,
    };
  }

  /**
   * Lightweight pure-Node HTTP fast path (0 Playwright, 0 taskQueue wait) for callers like BTVN lookup:
   * - Checks `isLmsApiReadEnabled()` and `lmsHttpClient.hasCachedOrRefreshableToken("TEACHER")` first.
   * - If ready, executes `scrapeClassScores(classCode, { apiOnly: true, noPlaywrightBootstrap: true })`.
   * - Returns `{ handled: true, result }` on success, `{ handled: true, authError }` on explicit LMS
   *   auth failure, or `{ handled: false }` when callers should enqueue a full browser-capable scrape.
   */
  public static async tryFastPureApiScrapeClassScores(
    rawClassCode: string
  ): Promise<FastPureApiScrapeResult> {
    safeEnsureQueueNotStoppedSc();
    if (!safeIsLmsApiReadSc()) {
      return { handled: false, reason: "LMS_API_READ_DISABLED" };
    }
    if (
      typeof _lmsHttpClientSc?.hasCachedOrRefreshableToken !== "function" ||
      !_lmsHttpClientSc.hasCachedOrRefreshableToken("TEACHER")
    ) {
      return { handled: false, reason: "NO_CACHED_TOKEN" };
    }

    const res = await this.scrapeClassScores(rawClassCode, {
      apiOnly: true,
      noPlaywrightBootstrap: true,
    });
    if (res.success) {
      return { handled: true, result: res };
    }
    if (res.error && safeIsQueueStoppedSc(res.error)) {
      throw new Error(res.error);
    }
    if (res.isTransientAuthError || (res.error && safeIsLmsTransientAuthErrorSc(res.error))) {
      return {
        handled: true,
        transientAuthError: res.error || "Lỗi kết nối xác thực LMS tạm thời (429/5xx/mạng).",
        result: res,
      };
    }
    if (res.error && safeIsLmsAuthFailureSc(res.error)) {
      return { handled: true, authError: res.error, result: res };
    }
    return { handled: false, reason: res.error || "API_FALLBACK_REQUIRED" };
  }

  /**
   * Scrapes the entire Homework / Submission score matrix AND the Teaching Report Card snapshot
   * (BTVN, Check-point 1, Check-point 2, Final DEMO) for a class on MindX LMS.
   * - Coding classes: Captures `GetClassById` + `FindStudentSubmissionByClass` (#tab-3), supporting dual practice tasks (`PRACTICE_TASK1` + `PRACTICE_TASK2`).
   * - Robotics classes (`VT-ROB-...`): Automatically skips `#tab-3 Chấm bài` (no BTVN) and extracts CP1 (Buổi 4), CP2 (Buổi 8), and Final DEMO (Buổi 14) from `GetClassById.slots` + `spck_session14_evaluations`.
   */
  public static async scrapeClassScores(
    rawClassCode: string,
    options?: {
      forcePlaywright?: boolean;
      apiOnly?: boolean;
      noPlaywrightBootstrap?: boolean;
      skipPersistence?: boolean;
    }
  ): Promise<ClassScoreMatrixResult> {
    const classCode = rawClassCode.trim().toUpperCase();
    const classId = classCode;
    const isRobotics = safeCheckIsRobotics(classCode);
    const skipPersistence = options?.skipPersistence === true;
    const jobId = `scrape_scores_${classCode}_${Date.now()}`;

    if (!skipPersistence) {
      jobLogRepo.add({
        jobId,
        jobType: "SCRAPE_SCORES",
        classId,
        level: "INFO",
        message: isRobotics
          ? `Bắt đầu thu thập điểm tổng kết (CP1 Buổi 4, CP2 Buổi 8, Final Buổi 14) cho lớp Robotics ${classCode} từ LMS...`
          : `Bắt đầu cào bảng điểm toàn khóa (BTVN, CP1, CP2, Final) cho lớp ${classCode} từ LMS...`,
      });
    }

    try {
      let submissionGqlData: any = null;
      let classByIdGqlData: any = null;
      let lmsClassId: string | undefined;
      let isDrawerDomVerified = false;
      let domPageForFallback: any = null;
      let sourceLabel: string | undefined;
      let usedApiFastPath = false;
      let lastApiErrMsg = "";
      let apiWarnLogged = false;

      if (safeIsLmsApiReadSc({ forcePlaywright: options?.forcePlaywright })) {
        try {
          const apiData = options?.noPlaywrightBootstrap
            ? await this.fetchScorePayloadsViaApi(classCode, isRobotics, {
                noPlaywrightBootstrap: true,
              })
            : await this.fetchScorePayloadsViaApi(classCode, isRobotics);
          lmsClassId = apiData.lmsClassId;
          classByIdGqlData = apiData.classByIdGqlData;
          submissionGqlData = apiData.submissionGqlData;
          sourceLabel = "API thuần";
          usedApiFastPath = true;
        } catch (apiErr: any) {
          if (
            safeIsQueueStoppedSc(apiErr) ||
            safeIsLmsAuthFailureSc(apiErr) ||
            safeIsLmsTransientAuthErrorSc(apiErr)
          ) {
            throw apiErr;
          }
          lastApiErrMsg = safeRedactSecretsSc(apiErr);
          apiWarnLogged = true;
          if (!skipPersistence) {
            jobLogRepo.add({
              jobId,
              jobType: "SCRAPE_SCORES",
              classId,
              level: "WARN",
              message:
                options?.apiOnly === true
                  ? `Đọc bảng điểm lớp ${classCode} qua API thuần chưa thành công (${lastApiErrMsg}). Bỏ qua mở trình duyệt Playwright vì đang chạy chế độ chỉ-API (apiOnly).`
                  : `Đọc bảng điểm lớp ${classCode} qua API thuần chưa thành công (${lastApiErrMsg}). Chuyển sang Playwright dự phòng...`,
            });
          }
        }
      }

      if (!usedApiFastPath) {
        if (options?.apiOnly === true) {
          const skipReason =
            lastApiErrMsg ||
            "Chế độ chỉ-API (apiOnly) không cho phép khởi chạy trình duyệt Playwright dự phòng.";
          if (!apiWarnLogged && !skipPersistence) {
            jobLogRepo.add({
              jobId,
              jobType: "SCRAPE_SCORES",
              classId,
              level: "WARN",
              message: `Bỏ qua làm mới bảng điểm lớp ${classCode} bằng Playwright do đang ở chế độ chỉ-API (apiOnly): ${skipReason}`,
            });
          }
          return {
            success: false,
            classId,
            classCode,
            columns: [],
            rows: [],
            summary: {
              totalStudents: 0,
              totalColumns: 0,
              gradedCells: 0,
              submittedUngradedCells: 0,
              notSubmittedCells: 0,
              redoCells: 0,
              zeroScoreCells: 0,
            },
            scrapedAt: new Date().toISOString(),
            error: skipReason,
          };
        }
        const browserManager = BrowserManager.getInstance();
        const page = await browserManager.getPage();
        const interceptor = createNetworkInterceptor(page);
        domPageForFallback = page;

        // 1. Ensure authenticated on MindX LMS
        await authService.ensureAuthenticated("LMS");

        let gqlInterceptError: string | null = null;
        let classByIdInterceptError: string | null = null;
        let classByIdResponseSeen = false;
      let capturePhase: "IDLE" | "DRAWER_OPENING" | "GRADING_TAB" = "IDLE";
      const freshClassByIdRequests = new Set<any>();
      const freshSubmissionRequests = new Set<any>();
      const pendingClassByIdTasks = new Set<Promise<void>>();
      const pendingSubmissionTasks = new Set<Promise<void>>();

      const onRequest = (req: any) => {
        if (capturePhase === "IDLE") return;
        try {
          if (typeof req?.method === "function" && req.method() !== "POST") return;
          const reqBody = req?.postDataJSON?.();
          const opName = reqBody?.operationName;
          if (opName === "GetClassById") {
            freshClassByIdRequests.add(req);
          } else if (opName === "FindStudentSubmissionByClass" && capturePhase === "GRADING_TAB") {
            freshSubmissionRequests.add(req);
          }
        } catch {}
      };

      const onResponse = async (res: any) => {
        if (capturePhase === "IDLE") return;
        if (res.url().includes("mindx.edu.vn") && res.request().method() === "POST") {
          const reqObj = res.request();
          let reqBody: any;
          try {
            reqBody = reqObj.postDataJSON();
          } catch {
            return;
          }
          const opName = reqBody?.operationName;

          if (opName === "GetClassById") {
            if (!freshClassByIdRequests.has(reqObj)) {
              return;
            }
            classByIdResponseSeen = true;
            const task = (async () => {
              try {
                const status = typeof res.status === "function" ? res.status() : 200;
                if (status !== 200 && status !== 201) {
                  classByIdInterceptError = `API GetClassById trả về mã lỗi HTTP ${status}`;
                  return;
                }
                const reqVarId = String(
                  reqBody?.variables?.id || reqBody?.variables?.classId || ""
                ).trim();
                const resJson = await res.json();
                if (resJson && Array.isArray(resJson.errors) && resJson.errors.length > 0) {
                  classByIdInterceptError = `GraphQL GetClassById trả về lỗi: ${
                    resJson.errors[0]?.message || "Unknown error"
                  }`;
                  return;
                }
                const clsPayload =
                  resJson?.data?.classesById ||
                  resJson?.data?.class ||
                  resJson?.data?.getClassById;
                if (!clsPayload || typeof clsPayload !== "object") {
                  classByIdInterceptError =
                    "Phản hồi GetClassById không chứa dữ liệu lớp học hợp lệ.";
                  return;
                }
                const payloadClassId = String(clsPayload.id || "").trim();
                if (reqVarId && payloadClassId && reqVarId !== payloadClassId) {
                  classByIdInterceptError = `Dữ liệu GetClassById có ID phản hồi ('${payloadClassId}') không khớp với ID yêu cầu ('${reqVarId}').`;
                  return;
                }
                const clsPayloadCode = String(
                  clsPayload.name || clsPayload.code || clsPayload.classCode || ""
                )
                  .trim()
                  .toUpperCase();
                const isCodeVerified =
                  clsPayloadCode === classCode ||
                  (!clsPayloadCode &&
                    Boolean(payloadClassId) &&
                    payloadClassId.toUpperCase() === classCode);

                if (!isCodeVerified) {
                  classByIdInterceptError = `Dữ liệu GetClassById trả về thuộc lớp khác hoặc thiếu mã lớp xác thực ('${
                    clsPayloadCode || payloadClassId || "unknown"
                  }' !== '${classCode}')`;
                  return;
                }
                if (lmsClassId && payloadClassId && payloadClassId !== lmsClassId) {
                  classByIdInterceptError = `Xung đột định danh lớp LMS giữa các phản hồi ('${payloadClassId}' !== '${lmsClassId}')`;
                  return;
                }
                classByIdGqlData = clsPayload;
                lmsClassId = payloadClassId || reqVarId || lmsClassId;
                classByIdInterceptError = null;
              } catch (err: any) {
                classByIdInterceptError =
                  err instanceof Error
                    ? err.message
                    : "Lỗi phân tích phản hồi GetClassById từ LMS.";
              }
            })();
            pendingClassByIdTasks.add(task);
            try {
              await task;
            } finally {
              pendingClassByIdTasks.delete(task);
            }
            return;
          }

          if (opName === "FindStudentSubmissionByClass") {
            if (capturePhase !== "GRADING_TAB") return;
            if (!freshSubmissionRequests.has(reqObj)) {
              return;
            }
            const task = (async () => {
              try {
                const status = typeof res.status === "function" ? res.status() : 200;
                if (status !== 200 && status !== 201) {
                  gqlInterceptError = `API FindStudentSubmissionByClass trả về mã lỗi HTTP ${status}`;
                  return;
                }

                const reqClassId = String(reqBody?.variables?.payload?.classId || "").trim();
                const resJson = await res.json();
                if (resJson && Array.isArray(resJson.errors) && resJson.errors.length > 0) {
                  gqlInterceptError = `GraphQL FindStudentSubmissionByClass trả về lỗi: ${
                    resJson.errors[0]?.message || "Unknown error"
                  }`;
                  return;
                }

                const gqlPayload = resJson?.data?.findStudentSubmissionByClass;
                const payloadClassCode = String(
                  gqlPayload?.classCode ||
                    gqlPayload?.class?.code ||
                    gqlPayload?.class?.name ||
                    ""
                )
                  .trim()
                  .toUpperCase();
                const payloadClassId = String(
                  gqlPayload?.classId || gqlPayload?.class?.id || ""
                ).trim();

                // S2-02: If an authoritative lmsClassId was already established by GetClassById,
                // strictly enforce that reqClassId (and payloadClassId if present) matches it!
                const conflictsWithEstablishedLmsId =
                  Boolean(lmsClassId) &&
                  ((Boolean(reqClassId) &&
                    reqClassId !== lmsClassId &&
                    reqClassId.toUpperCase() !== classCode) ||
                    (Boolean(payloadClassId) &&
                      payloadClassId !== lmsClassId &&
                      payloadClassId.toUpperCase() !== classCode));

                const isClassVerified =
                  !conflictsWithEstablishedLmsId &&
                  (lmsClassId
                    ? reqClassId === lmsClassId || reqClassId.toUpperCase() === classCode
                    : reqClassId.toUpperCase() === classCode ||
                      (Boolean(payloadClassCode) && payloadClassCode === classCode));

                if (
                  !reqClassId ||
                  !isClassVerified ||
                  (payloadClassCode && payloadClassCode !== classCode)
                ) {
                  gqlInterceptError = `Dữ liệu FindStudentSubmissionByClass trả về thuộc lớp khác hoặc chưa xác thực định danh lớp ('${reqClassId}' !== '${
                    lmsClassId || classCode
                  }')`;
                  return;
                }

                if (gqlPayload) {
                  lmsClassId = lmsClassId || payloadClassId || reqClassId;
                  submissionGqlData = gqlPayload;
                  gqlInterceptError = null;
                }
              } catch (err: any) {
                gqlInterceptError =
                  err instanceof Error
                    ? err.message
                    : "Lỗi phân tích phản hồi FindStudentSubmissionByClass từ LMS.";
              }
            })();
            pendingSubmissionTasks.add(task);
            try {
              await task;
            } finally {
              pendingSubmissionTasks.delete(task);
            }
          }
        }
      };

      // Attach request & response listeners BEFORE opening class drawer so fresh requests are bound
      page.on("request", onRequest);
      page.on("response", onResponse);

      try {
        // On a real Playwright page, if a class drawer is already open before we start, close it first so openClassDrawer fires GetClassById fresh
        const isRealBrowserPage =
          typeof (page as any).url === "function" &&
          typeof (page as any).keyboard?.press === "function";
        if (isRealBrowserPage) {
          const preExistingDrawer = page
            .locator('div[aria-labelledby="class-detail"], .MuiDrawer-paperAnchorRight')
            .first();
          if (await preExistingDrawer.isVisible().catch(() => false)) {
            const backBtn = preExistingDrawer.locator('button:has-text("Back")').first();
            if (await backBtn.isVisible().catch(() => false)) {
              await backBtn.click({ force: true }).catch(() => {});
            } else {
              await (page as any).keyboard.press("Escape").catch(() => {});
            }
            await page.waitForTimeout(400);
          }
        }

        // 2. Open target class Drawer
        capturePhase = "DRAWER_OPENING";
        await LmsHelpers.openClassDrawer(page, classCode);

        const drawer = page
          .locator('div[aria-labelledby="class-detail"], .MuiDrawer-paperAnchorRight')
          .first();
        const drawerText = await drawer.innerText().catch(() => "");
        const escapedCode = classCode.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const drawerCodeRegex = new RegExp(`(^|[^a-zA-Z0-9_-])${escapedCode}([^a-zA-Z0-9_-]|$)`, "i");
        isDrawerDomVerified = Boolean(drawerText && drawerCodeRegex.test(drawerText));

        if (isRobotics) {
          // Robotics classes do NOT have Homework (#tab-3 Chấm bài); only wait for GetClassById
          if (!skipPersistence) {
            jobLogRepo.add({
              jobId,
              jobType: "SCRAPE_SCORES",
              classId,
              level: "INFO",
              message: `Lớp Robotics ${classCode}: Bỏ qua tab Chấm bài (#tab-3), đang thu thập điểm CP1 (Buổi 4), CP2 (Buổi 8), Final (Buổi 14) từ phần Nhận xét...`,
            });
          }
          for (
            let tick = 0;
            tick < 20 &&
            ((!classByIdGqlData && !classByIdInterceptError) ||
              pendingClassByIdTasks.size > 0);
            tick++
          ) {
            await page.waitForTimeout(300);
          }
          if (pendingClassByIdTasks.size > 0) {
            classByIdInterceptError = `Quá thời gian chờ tải dữ liệu GetClassById cho lớp Robotics ${classCode}.`;
          }
        } else {
          // 3. Intercept FindStudentSubmissionByClass GraphQL response when switching to Submission (#tab-3)
          if (!skipPersistence) {
            jobLogRepo.add({
              jobId,
              jobType: "SCRAPE_SCORES",
              classId,
              level: "INFO",
              message: `Đang mở tab Chấm bài / Submission (#tab-3) của lớp ${classCode} và thu thập dữ liệu điểm...`,
            });
          }

          const tab3 = drawer
            .locator('#tab-3, [role="tab"]:has-text("Submission"), [role="tab"]:has-text("Chấm bài")')
            .first();

          // If tab-3 is already selected, switch briefly to tab-0 and back so FindStudentSubmissionByClass fires fresh
          const isAlreadySelected =
            (await tab3.getAttribute("aria-selected").catch(() => "false")) === "true";

          if (isAlreadySelected) {
            const tab0 = drawer.locator("#tab-0").first();
            if ((await tab0.count().catch(() => 0)) > 0) {
              await tab0.click({ force: true }).catch(() => {});
              await page.waitForTimeout(500);
            }
          }

          capturePhase = "GRADING_TAB";
          if ((await tab3.count().catch(() => 0)) > 0) {
            await tab3.scrollIntoViewIfNeeded().catch(() => {});
            await tab3.click({ force: true });
          } else {
            await LmsHelpers.switchDrawerTab(page, SELECTORS.tabs.grading);
          }

          // Wait up to 6s for FindStudentSubmissionByClass AND GetClassById response to finish parsing
          const requireClassByIdForCoding =
            classByIdResponseSeen ||
            (typeof reportCardRepo !== "undefined" && Boolean(reportCardRepo));
          for (
            let tick = 0;
            tick < 20 &&
            ((!submissionGqlData && !gqlInterceptError) ||
              pendingSubmissionTasks.size > 0 ||
              (requireClassByIdForCoding &&
                !classByIdGqlData &&
                !classByIdInterceptError) ||
              pendingClassByIdTasks.size > 0);
            tick++
          ) {
            await page.waitForTimeout(300);
          }
          if (pendingClassByIdTasks.size > 0) {
            classByIdInterceptError = `Quá thời gian chờ tải dữ liệu GetClassById hoàn tất cho lớp ${classCode}.`;
          }
          if (pendingSubmissionTasks.size > 0) {
            gqlInterceptError = `Quá thời gian chờ tải dữ liệu FindStudentSubmissionByClass hoàn tất cho lớp ${classCode}.`;
          }
        }
      } finally {
        page.off("request", onRequest);
        page.off("response", onResponse);
      }

      if (classByIdInterceptError) {
        throw new Error(classByIdInterceptError);
      }
      if (isRobotics && !classByIdGqlData) {
        throw new Error(
          `Không thu thập được dữ liệu GetClassById từ LMS cho lớp Robotics ${classCode}. Đã giữ nguyên dữ liệu cũ.`
        );
      }
      if (
        !isRobotics &&
        !classByIdGqlData &&
        (classByIdResponseSeen ||
          (typeof reportCardRepo !== "undefined" && Boolean(reportCardRepo)))
      ) {
        throw new Error(
          `Không thu thập được dữ liệu GetClassById hoàn chỉnh từ LMS cho lớp ${classCode}. Đã giữ nguyên dữ liệu cũ.`
        );
      }
      if (!isRobotics && gqlInterceptError && !submissionGqlData) {
        throw new Error(gqlInterceptError);
      }

      // Also guard against overwriting an existing report card's CP1/CP2/Final scores when GetClassById was not captured
      if (
        !isRobotics &&
        !classByIdGqlData &&
        typeof reportCardRepo !== "undefined" &&
        reportCardRepo &&
        typeof reportCardRepo.findOne === "function"
      ) {
        const existingRc = reportCardRepo.findOne(classId);
        if (existingRc && existingRc.lmsSnapshotJson) {
          try {
            const parsedPrev = JSON.parse(existingRc.lmsSnapshotJson);
            const hadPriorStageScore =
              Array.isArray(parsedPrev?.students) &&
              parsedPrev.students.some((s: any) => {
                const stg = s?.stageScores;
                return (
                  stg &&
                  (stg.cp1Theory !== null ||
                    stg.cp1Practice !== null ||
                    stg.cp1Competency !== null ||
                    stg.cp2Theory !== null ||
                    stg.cp2Practice !== null ||
                    stg.cp2Competency !== null ||
                    stg.finalProduct !== null ||
                    stg.finalCompetency !== null)
                );
              });
            if (hadPriorStageScore) {
              throw new Error(
                `Không thu thập được dữ liệu GetClassById (CP1/CP2/Final) từ LMS cho lớp ${classCode}. Đã giữ nguyên phiếu điểm hiện có.`
              );
            }
          } catch (e: any) {
            if (e instanceof Error && e.message.includes("GetClassById")) {
              throw e;
            }
          }
        }
      }

        await interceptor.dismissForbiddenToast();
      }

      return await this.processAndPersistScrapedGqlData({
        jobId,
        classId,
        classCode,
        isRobotics,
        lmsClassId,
        classByIdGqlData,
        submissionGqlData,
        isDrawerDomVerified,
        page: domPageForFallback,
        sourceLabel,
        skipPersistence,
      });
    } catch (err: any) {
      const errMsg = safeRedactSecretsSc(err instanceof Error ? err.message : String(err));
      const isTransientAuth = safeIsLmsTransientAuthErrorSc(err);
      if (!skipPersistence) {
        jobLogRepo.add({
          jobId,
          jobType: "SCRAPE_SCORES",
          classId,
          level: "ERROR",
          message: `Lỗi khi cào bảng điểm lớp ${classCode}: ${errMsg}`,
        });
      }
      return {
        success: false,
        classId,
        classCode,
        columns: [],
        rows: [],
        summary: {
          totalStudents: 0,
          totalColumns: 0,
          gradedCells: 0,
          submittedUngradedCells: 0,
          notSubmittedCells: 0,
          redoCells: 0,
          zeroScoreCells: 0,
        },
        scrapedAt: new Date().toISOString(),
        error: errMsg,
        ...(isTransientAuth ? { isTransientAuthError: true } : {}),
      };
    }
  }

  public static buildQuickMatrixFromSubmissionGql(params: {
    classId: string;
    classCode: string;
    lmsClassId?: string;
    submissionGqlData: any;
    classByIdGqlData?: any;
  }): Promise<ClassScoreMatrixResult> {
    return this.processAndPersistScrapedGqlData({
      jobId: `quick_matrix_${params.classCode}_${Date.now()}`,
      classId: params.classId,
      classCode: params.classCode,
      isRobotics: false,
      lmsClassId: params.lmsClassId,
      classByIdGqlData: params.classByIdGqlData ?? null,
      submissionGqlData: params.submissionGqlData,
      isDrawerDomVerified: false,
      skipPersistence: true,
    });
  }

  private static async processAndPersistScrapedGqlData(params: {
    jobId: string;
    classId: string;
    classCode: string;
    isRobotics: boolean;
    lmsClassId?: string;
    classByIdGqlData: any;
    submissionGqlData: any;
    isDrawerDomVerified: boolean;
    page?: any;
    sourceLabel?: string;
    skipPersistence?: boolean;
  }): Promise<ClassScoreMatrixResult> {
    const {
      jobId,
      classId,
      classCode,
      isRobotics,
      lmsClassId,
      classByIdGqlData,
      submissionGqlData,
      isDrawerDomVerified,
      page,
      sourceLabel,
      skipPersistence,
    } = params;

    // Load existing students from SQLite for safe ID resolution
    // Filter out deactivated legacy unbound `STU_*` rows superseded by bound/24-hex records
    const rawExistingStudents = studentRepo.findByClass(classId, false) || [];
    const existingStudents = filterSupersededLegacyUnboundStudents(rawExistingStudents);
      const normalizeName = normalizeStudentNameKey;

      const studentByIdMap = new Map<string, StudentRecord>();
      const studentByNameMap = new Map<string, StudentRecord>();
      const existingNameCounts = new Map<string, number>();
      const existingLmsIdCounts = new Map<string, number>();

      // Pass 1: direct studentId + counts (case-insensitive for 24-hex ObjectIds)
      for (const st of existingStudents) {
        studentByIdMap.set(normalizeLookupId(st.studentId), st);
        const boundLmsId = normalizeLookupId(st.lmsStudentId);
        if (boundLmsId) {
          existingLmsIdCounts.set(boundLmsId, (existingLmsIdCounts.get(boundLmsId) || 0) + 1);
        }
        const norm = normalizeName(st.fullName);
        existingNameCounts.set(norm, (existingNameCounts.get(norm) || 0) + 1);
        studentByNameMap.set(norm, st);
      }
      // Pass 2: unique immutable lmsStudentId alias (order-invariant; never overwrites direct studentId)
      for (const st of existingStudents) {
        const boundLmsId = normalizeLookupId(st.lmsStudentId);
        if (
          boundLmsId &&
          existingLmsIdCounts.get(boundLmsId) === 1 &&
          !studentByIdMap.has(boundLmsId)
        ) {
          studentByIdMap.set(boundLmsId, st);
        }
      }

      // Build CRM student map from GetClassById if available
      const crmStudentById = new Map<string, { id: string; fullName: string; activeInClass: boolean }>();
      const crmStudentByNormName = new Map<string, { id: string; fullName: string; activeInClass: boolean }>();
      const crmNameCounts = new Map<string, number>();
      if (classByIdGqlData && Array.isArray(classByIdGqlData.students)) {
        for (const cs of classByIdGqlData.students) {
          const crmId = String(cs?.student?.id || "").trim();
          const crmName = String(cs?.student?.fullName || "").trim();
          const activeInClass = cs?.activeInClass !== false;
          if (crmId && crmName) {
            const norm = normalizeName(crmName);
            const entry = { id: crmId, fullName: crmName, activeInClass };
            crmStudentById.set(normalizeLookupId(crmId), entry);
            crmNameCounts.set(norm, (crmNameCounts.get(norm) || 0) + 1);
            crmStudentByNormName.set(norm, entry);
          }
        }
      }

      let columns: ScoreColumnInfo[] = [];
      let rows: StudentScoreRow[] = [];

      const session14Evals: SpckSession14EvaluationRecord[] =
        typeof session14EvalRepo !== "undefined" &&
        session14EvalRepo &&
        typeof session14EvalRepo.findByClass === "function"
          ? session14EvalRepo.findByClass(classId)
          : [];

      if (isRobotics) {
        const robSnapshot = this.extractReportCardSnapshotFromGql({
          classId,
          classCode,
          lmsClassId,
          isRobotics: true,
          classByIdGqlData,
          existingStudents: rawExistingStudents,
          session14Evals,
        });

        if (robSnapshot.students.length === 0) {
          throw new Error(
            `Không thu thập được danh sách học viên hoặc điểm đánh giá từ LMS cho lớp Robotics ${classCode}.`
          );
        }

        columns = [
          {
            colIndex: 0,
            columnId: "ROB_CP1_S04",
            lessonId: "ROB_CP1_S04",
            title: "Checkpoint 1 (Buổi 4)",
            sessionNumber: 4,
            lessonType: "CHECKPOINT",
          },
          {
            colIndex: 1,
            columnId: "ROB_CP2_S08",
            lessonId: "ROB_CP2_S08",
            title: "Checkpoint 2 (Buổi 8)",
            sessionNumber: 8,
            lessonType: "CHECKPOINT",
          },
          {
            colIndex: 2,
            columnId: "ROB_FINAL_S14",
            lessonId: "ROB_FINAL_S14",
            title: "Tổng kết Cuối khóa (Buổi 14)",
            sessionNumber: 14,
            lessonType: "FINAL_DEMO",
          },
        ];

        rows = robSnapshot.students.map((stu) => {
          const cp1Calc =
            typeof computeCheckpointStage === "function"
              ? computeCheckpointStage(
                  stu.stageScores.cp1Theory,
                  stu.stageScores.cp1Practice,
                  stu.stageScores.cp1Competency
                )
              : { total: stu.stageScores.cp1Practice };
          const cp2Calc =
            typeof computeCheckpointStage === "function"
              ? computeCheckpointStage(
                  stu.stageScores.cp2Theory,
                  stu.stageScores.cp2Practice,
                  stu.stageScores.cp2Competency
                )
              : { total: stu.stageScores.cp2Practice };
          const finalCalc =
            typeof computeFinalStage === "function"
              ? computeFinalStage(stu.stageScores.finalProduct, stu.stageScores.finalCompetency)
              : { total: stu.stageScores.finalProduct };

          const makeStageCell = (
            colId: string,
            sessionNumber: number,
            totalScale5: number | null,
            quizScale5: number | null
          ): StudentScoreCell => {
            const isGraded = typeof totalScale5 === "number" && Number.isFinite(totalScale5);
            const score100 = isGraded ? safeRound2Val(totalScale5 * 20) : null;
            const quiz100 =
              typeof quizScale5 === "number" && Number.isFinite(quizScale5)
                ? safeRound2Val(quizScale5 * 20)
                : null;
            return {
              columnId: colId,
              lessonId: colId,
              sessionNumber,
              status: isGraded ? "GRADED" : "NOT_SUBMITTED",
              score: score100,
              quizScore: quiz100,
              maxScore: 100,
              gradedCountText: isGraded ? "1/1" : undefined,
              observationKind: isGraded ? "EXPLICIT_STATUS" : "EMPTY_CELL",
              rawText: isGraded ? `Đã chấm (${score100}/100)` : "Chưa chấm",
            };
          };

          const cells: Record<string, StudentScoreCell> = {
            ROB_CP1_S04: makeStageCell("ROB_CP1_S04", 4, cp1Calc.total, stu.stageScores.cp1Theory),
            ROB_CP2_S08: makeStageCell("ROB_CP2_S08", 8, cp2Calc.total, stu.stageScores.cp2Theory),
            ROB_FINAL_S14: makeStageCell("ROB_FINAL_S14", 14, finalCalc.total, null),
          };

          let gradedSum = 0;
          let gradedCount = 0;
          let notSubmittedCount = 0;
          for (const c of Object.values(cells)) {
            if (c.status === "GRADED" && typeof c.score === "number") {
              gradedSum += c.score;
              gradedCount++;
            } else {
              notSubmittedCount++;
            }
          }

          return {
            studentId: stu.studentId,
            studentUid: stu.studentUid,
            fullName: stu.fullName,
            isActive: stu.isActive,
            cells,
            averageScore: gradedCount > 0 ? Math.round((gradedSum / gradedCount) * 10) / 10 : null,
            averageQuizScore: null,
            gradedCount,
            submittedUngradedCount: 0,
            notSubmittedCount,
            redoCount: 0,
          };
        });
      } else if (
        submissionGqlData &&
        Array.isArray(submissionGqlData.lessons) &&
        submissionGqlData.lessons.length > 0 &&
        Array.isArray(submissionGqlData.students) &&
        submissionGqlData.students.length > 0
      ) {
        // Parse directly from verified FindStudentSubmissionByClass GraphQL payload
        const sortedLessons = [...submissionGqlData.lessons].sort(
          (a: any, b: any) => (a.displayOrder ?? 0) - (b.displayOrder ?? 0)
        );

        columns = sortedLessons.map((lesson: any, idx: number) => {
          const sourceTitle = String(lesson.name || lesson.title || "").trim();
          const rawTitle = sourceTitle || `Buổi ${idx + 1}`;
          const lessonType = String(lesson.type || "REVIEW_AND_PRACTICE").trim();
          const isCpLesson = isDedicatedCheckpointLesson(lessonType, sourceTitle, {
            strictStartCheckpoint: true,
          });
          let sessionNumber: number;
          if (isCpLesson) {
            const stage = resolveCheckpointLessonStage({
              id: String(lesson.id || ""),
              title: sourceTitle,
              displayOrder:
                typeof lesson.displayOrder === "number" ? lesson.displayOrder : undefined,
            });
            sessionNumber = stage === 2 ? (isRobotics ? 8 : 9) : stage === 1 ? (isRobotics ? 4 : 5) : idx + 1;
          } else {
            const numMatch =
              sourceTitle.match(/(?:homework|bài|buổi|session|slot|lần)\s*(\d+)/i) ||
              sourceTitle.match(/(\d+)/);
            sessionNumber = numMatch ? parseInt(numMatch[1], 10) : idx + 1;
          }
          return {
            colIndex: idx,
            columnId: String(lesson.id),
            lessonId: String(lesson.id),
            title: rawTitle,
            sessionNumber,
            lessonType: isCpLesson ? "CHECKPOINT" : lessonType,
          };
        });

        if (!Array.isArray(submissionGqlData.submissions)) {
          throw new Error(
            `Dữ liệu GraphQL FindStudentSubmissionByClass thiếu danh sách bài nộp hợp lệ (submissions không phải mảng).`
          );
        }
        const allSubmissions: any[] = submissionGqlData.submissions;
        const gqlStudents: any[] = [...submissionGqlData.students];

        const expectedGqlTotal = Number(
          submissionGqlData.total ??
            submissionGqlData.totalStudents ??
            submissionGqlData.pagination?.total ??
            0
        );
        if (expectedGqlTotal > 0 && gqlStudents.length !== expectedGqlTotal) {
          throw new Error(
            `Dữ liệu GraphQL FindStudentSubmissionByClass chưa đầy đủ (${gqlStudents.length}/${expectedGqlTotal} học viên).`
          );
        }

        // S2-06: Reconcile roster across FindStudentSubmissionByClass.students, GetClassById.students (CRM), and SQLite existingStudents.
        // Preserve distinct CRM IDs even when full names coincide!
        const presentIds = new Set<string>();
        const presentCrmIds = new Set<string>();
        const presentNormNamesWithoutCrm = new Set<string>();

        for (const gs of gqlStudents) {
          const sid1 = normalizeLookupId(gs.studentUid);
          const sid2 = normalizeLookupId(gs.id);
          const normDisp = normalizeName(String(gs.displayName || ""));
          if (sid1) presentIds.add(sid1);
          if (sid2) {
            presentIds.add(sid2);
            if (crmStudentById.has(sid2)) {
              presentCrmIds.add(sid2);
            }
          }
          if (!sid2 || !crmStudentById.has(sid2)) {
            if (normDisp) presentNormNamesWithoutCrm.add(normDisp);
          }
        }

        // 1) Append active CRM students from GetClassById who have no Denise submission account yet
        if (crmStudentById.size > 0) {
          for (const crmInfo of crmStudentById.values()) {
            const crmKey = normalizeLookupId(crmInfo.id);
            const normCrm = normalizeName(crmInfo.fullName);
            const nameCandidate =
              existingNameCounts.get(normCrm) === 1 && (crmNameCounts.get(normCrm) || 0) <= 1
                ? studentByNameMap.get(normCrm)
                : undefined;
            const nameCandidateBound = getEffectiveBoundLmsId(nameCandidate);
            const matchedLocal =
              studentByIdMap.get(crmKey) ||
              (nameCandidate && (!nameCandidateBound || nameCandidateBound === crmKey)
                ? nameCandidate
                : undefined);

            if (!crmInfo.activeInClass && !matchedLocal) continue;

            const alreadyByCrmId =
              presentCrmIds.has(crmKey) ||
              presentIds.has(crmKey) ||
              (matchedLocal ? presentIds.has(normalizeLookupId(matchedLocal.studentId)) : false);
            const alreadyByUniqueUnbridgedName =
              (crmNameCounts.get(normCrm) || 0) <= 1 &&
              presentNormNamesWithoutCrm.has(normCrm);

            if (!alreadyByCrmId && !alreadyByUniqueUnbridgedName) {
              const uidToUse = matchedLocal?.studentId || crmInfo.id;
              presentCrmIds.add(crmKey);
              presentIds.add(crmKey);
              presentIds.add(normalizeLookupId(uidToUse));
              gqlStudents.push({
                id: crmInfo.id,
                studentUid: uidToUse,
                displayName: matchedLocal?.fullName || crmInfo.fullName,
              });
            }
          }
        }

        // 2) Append synced SQLite students (e.g. inactive students when Drawer DOM or CRM roster is verified)
        const expectedActiveCount = existingStudents.filter((s) => s.isActive === 1).length;
        const hasVerifiedClassRoster = crmStudentById.size > 0;
        if (
          (isDrawerDomVerified || hasVerifiedClassRoster) &&
          expectedActiveCount > 0 &&
          (gqlStudents.length >= expectedActiveCount || hasVerifiedClassRoster) &&
          gqlStudents.length < existingStudents.length
        ) {
          const allPresentNormNames = new Set<string>();
          for (const gs of gqlStudents) {
            const crmId = normalizeLookupId(gs.id);
            const crmInfo = crmId ? crmStudentById.get(crmId) : undefined;
            allPresentNormNames.add(
              normalizeName(String(crmInfo?.fullName || gs.displayName || ""))
            );
          }

          for (const st of existingStudents) {
            const normSt = normalizeName(st.fullName);
            const stKey = normalizeLookupId(st.studentId);
            const boundLmsKey = getEffectiveBoundLmsId(st);
            const rawBoundLmsId = String(st.lmsStudentId || "").trim();
            const isVerifiedInClassById =
              crmStudentById.has(stKey) ||
              (boundLmsKey ? crmStudentById.has(boundLmsKey) : false) ||
              crmStudentByNormName.has(normSt);
            if (
              (st.isActive === 0 || (hasVerifiedClassRoster && isVerifiedInClassById)) &&
              !presentIds.has(stKey) &&
              !(boundLmsKey && (presentIds.has(boundLmsKey) || presentCrmIds.has(boundLmsKey))) &&
              !(!boundLmsKey && existingNameCounts.get(normSt) === 1 && allPresentNormNames.has(normSt))
            ) {
              const directCrm =
                (boundLmsKey ? crmStudentById.get(boundLmsKey) : undefined) ||
                crmStudentById.get(stKey);
              const byNameCrm =
                !directCrm &&
                !boundLmsKey &&
                existingNameCounts.get(normSt) === 1 &&
                (crmNameCounts.get(normSt) || 0) === 1
                  ? crmStudentByNormName.get(normSt)
                  : undefined;
              const crmInfo =
                (directCrm && !presentCrmIds.has(normalizeLookupId(directCrm.id)) ? directCrm : undefined) ||
                (byNameCrm && !presentCrmIds.has(normalizeLookupId(byNameCrm.id)) ? byNameCrm : undefined);
              if (crmInfo) {
                presentCrmIds.add(normalizeLookupId(crmInfo.id));
              }
              presentIds.add(stKey);
              if (boundLmsKey) presentIds.add(boundLmsKey);
              allPresentNormNames.add(normSt);
              gqlStudents.push({
                id: crmInfo?.id || rawBoundLmsId || st.studentId,
                studentUid: st.studentId,
                displayName: st.fullName,
              });
            }
          }
        }

        const expectedRosterCount = existingStudents.length;
        if (!skipPersistence && expectedRosterCount > 0 && gqlStudents.length < expectedRosterCount) {
          throw new Error(
            `Dữ liệu GraphQL trả về số học viên (${gqlStudents.length}) ít hơn danh sách học viên đã đồng bộ của lớp (${expectedRosterCount}).`
          );
        }

        // Count duplicate names inside the GraphQL student list to prevent merging two students with the same name
        const gqlNameCounts = new Map<string, number>();
        for (const gqlSt of gqlStudents) {
          const norm = normalizeName(String(gqlSt.displayName || ""));
          gqlNameCounts.set(norm, (gqlNameCounts.get(norm) || 0) + 1);
        }

        // Pre-collect directly claimed CRM IDs so unmatched/inactive rows never steal another row's CRM record by name
        const claimedCrmIds = new Set<string>();
        for (const gqlSt of gqlStudents) {
          const cKey = normalizeLookupId(gqlSt.id);
          const sKey = normalizeLookupId(gqlSt.studentUid || gqlSt.id);
          if (cKey && crmStudentById.has(cKey)) claimedCrmIds.add(cKey);
          if (sKey && crmStudentById.has(sKey)) claimedCrmIds.add(sKey);
        }

        // B2 (v3.9.44): Build active student UID set (prioritizing live CRM activeInClass over stale local DB)
        // so inactive-only submissions never fabricate active-class practice assignment.
        const activeStudentUidSet = new Set<string>();
        for (const gqlSt of gqlStudents) {
          const cId = String(gqlSt.id || "").trim();
          const sUid = String(gqlSt.studentUid || gqlSt.id || "").trim();
          const cKey = normalizeLookupId(cId);
          const sKey = normalizeLookupId(sUid);
          const disp = String(gqlSt.displayName || "").trim();
          const normDisp = normalizeName(disp);
          const crmInfo =
            (cKey ? crmStudentById.get(cKey) : undefined) ||
            (sKey ? crmStudentById.get(sKey) : undefined);
          let matchedLocal =
            (sKey ? studentByIdMap.get(sKey) : undefined) ||
            (cKey ? studentByIdMap.get(cKey) : undefined);
          if (!matchedLocal && crmInfo) {
            const normCrm = normalizeName(crmInfo.fullName);
            if (existingNameCounts.get(normCrm) === 1 && (crmNameCounts.get(normCrm) || 0) <= 1) {
              const cand = studentByNameMap.get(normCrm);
              const candBound = getEffectiveBoundLmsId(cand);
              if (cand && (!candBound || candBound === normalizeLookupId(crmInfo.id))) {
                matchedLocal = cand;
              }
            }
          }
          if (
            !matchedLocal &&
            !crmInfo &&
            gqlNameCounts.get(normDisp) === 1 &&
            existingNameCounts.get(normDisp) === 1
          ) {
            matchedLocal = studentByNameMap.get(normDisp);
          }
          const matchedNorm = matchedLocal ? normalizeName(matchedLocal.fullName) : "";
          const matchedLocalBoundKey = getEffectiveBoundLmsId(matchedLocal);
          const matchedLocalLmsKey = normalizeLookupId(matchedLocal?.lmsStudentId);
          const byNameCrmLocal =
            !matchedLocalBoundKey &&
            matchedNorm &&
            existingNameCounts.get(matchedNorm) === 1 &&
            crmNameCounts.get(matchedNorm) === 1
              ? crmStudentByNormName.get(matchedNorm)
              : undefined;
          const resolvedCrm =
            crmInfo ||
            (matchedLocalLmsKey ? crmStudentById.get(matchedLocalLmsKey) : undefined) ||
            (matchedLocal?.studentId ? crmStudentById.get(normalizeLookupId(matchedLocal.studentId)) : undefined) ||
            (byNameCrmLocal && !claimedCrmIds.has(normalizeLookupId(byNameCrmLocal.id))
              ? byNameCrmLocal
              : undefined);
          const isStActive = resolvedCrm
            ? resolvedCrm.activeInClass
            : matchedLocal
            ? matchedLocal.isActive !== 0
            : true;
          if (isStActive) {
            if (sUid) activeStudentUidSet.add(sUid);
            if (cId) activeStudentUidSet.add(cId);
          }
        }

        const colExpectedPracticeTasks = new Map<string, number>();
        const colExpectedActivePracticeTasks = new Map<string, number>();
        const colHasActivePracticeSubmission = new Map<string, boolean>();
        const colHasQuizTask = new Map<string, boolean>();
        const colHasActiveQuizTask = new Map<string, boolean>();
        const colHasAnySubmission = new Map<string, boolean>();
        for (const col of columns) {
          const colSubs = allSubmissions.filter(
            (sub) => String(sub?.lessonId || "") === col.columnId
          );
          colHasAnySubmission.set(col.columnId, colSubs.length > 0);
          const hasQuiz = colSubs.some(
            (sub) =>
              sub?.category === "QUIZ" ||
              sub?.type === "QUIZ" ||
              sub?.submissionType === "QUIZ"
          );
          colHasQuizTask.set(col.columnId, hasQuiz);
          const hasActiveQuiz = colSubs.some((sub) => {
            const isQ =
              sub?.category === "QUIZ" ||
              sub?.type === "QUIZ" ||
              sub?.submissionType === "QUIZ";
            if (!isQ) return false;
            const suid = String(sub?.studentUid || "").trim();
            return Boolean(suid && activeStudentUidSet.has(suid));
          });
          colHasActiveQuizTask.set(col.columnId, hasActiveQuiz);

          const practiceKeysByStudent = new Map<string, Set<string>>();
          const activePracticeKeysByStudent = new Map<string, Set<string>>();
          const distinctPracticeCategories = new Set<string>();
          const distinctActivePracticeCategories = new Set<string>();
          let hasActivePractice = false;

          for (let subIdx = 0; subIdx < colSubs.length; subIdx++) {
            const sub = colSubs[subIdx];
            if (!isPracticeSubmissionItem(sub)) continue;
            const suid = String(sub?.studentUid || "").trim();
            const distinctKey = getPracticeSubmissionDistinctKey(sub, subIdx);
            const rawCat = String(sub?.category || "").trim().toUpperCase();
            if (suid) {
              let stuKeys = practiceKeysByStudent.get(suid);
              if (!stuKeys) {
                stuKeys = new Set<string>();
                practiceKeysByStudent.set(suid, stuKeys);
              }
              stuKeys.add(distinctKey);
            }
            if (rawCat) distinctPracticeCategories.add(rawCat);

            if (suid && activeStudentUidSet.has(suid)) {
              hasActivePractice = true;
              let activeStuKeys = activePracticeKeysByStudent.get(suid);
              if (!activeStuKeys) {
                activeStuKeys = new Set<string>();
                activePracticeKeysByStudent.set(suid, activeStuKeys);
              }
              activeStuKeys.add(distinctKey);
              if (rawCat) distinctActivePracticeCategories.add(rawCat);
            }
          }

          colHasActivePracticeSubmission.set(col.columnId, hasActivePractice);

          let maxPracticeForStudent = 0;
          for (const keySet of practiceKeysByStudent.values()) {
            if (keySet.size > maxPracticeForStudent) maxPracticeForStudent = keySet.size;
          }
          const expectedCount = Math.max(maxPracticeForStudent, distinctPracticeCategories.size);
          if (expectedCount > 0) {
            colExpectedPracticeTasks.set(col.columnId, expectedCount);
          }

          let maxActivePracticeForStudent = 0;
          for (const keySet of activePracticeKeysByStudent.values()) {
            if (keySet.size > maxActivePracticeForStudent) {
              maxActivePracticeForStudent = keySet.size;
            }
          }
          const expectedActiveCount = Math.max(
            maxActivePracticeForStudent,
            distinctActivePracticeCategories.size
          );
          if (expectedActiveCount > 0) {
            colExpectedActivePracticeTasks.set(col.columnId, expectedActiveCount);
          }
        }

        const usedStudentIds = new Set<string>();

        rows = gqlStudents.map((gqlSt: any, sIdx: number) => {
          const displayName = String(gqlSt.displayName || `Học viên ${sIdx + 1}`).trim();
          const crmId = String(gqlSt.id || "").trim();
          const studentUid = String(gqlSt.studentUid || gqlSt.id || "").trim();
          const normName = normalizeName(displayName);
          const crmKey = normalizeLookupId(crmId);
          const studentUidKey = normalizeLookupId(studentUid);
          const crmStudent =
            (crmKey ? crmStudentById.get(crmKey) : undefined) ||
            (studentUidKey ? crmStudentById.get(studentUidKey) : undefined);
          const normCrmName = crmStudent ? normalizeName(crmStudent.fullName) : "";

          // 1. Prefer exact local ID match (case-insensitive for 24-hex ObjectIds)
          let matchedStudent =
            (studentUidKey ? studentByIdMap.get(studentUidKey) : undefined) ||
            (crmKey ? studentByIdMap.get(crmKey) : undefined);

          // 2. S2-05: Prefer verified GetClassById CRM student ID -> canonical fullName bridge OVER mutable displayName!
          if (!matchedStudent && crmStudent && normCrmName) {
            if (
              existingNameCounts.get(normCrmName) === 1 &&
              (crmNameCounts.get(normCrmName) || 0) <= 1
            ) {
              const candidate = studentByNameMap.get(normCrmName);
              const candBound = getEffectiveBoundLmsId(candidate);
              if (
                candidate &&
                !usedStudentIds.has(normalizeLookupId(candidate.studentId)) &&
                (!candBound || candBound === crmKey || candBound === normalizeLookupId(crmStudent.id))
              ) {
                matchedStudent = candidate;
              }
            } else if (
              existingStudents.length > 0 &&
              ((existingNameCounts.get(normCrmName) || 0) > 1 ||
                (crmNameCounts.get(normCrmName) || 0) > 1)
            ) {
              throw new Error(
                `Xung đột định danh học viên: Có nhiều học viên trùng tên '${crmStudent.fullName}' trong danh sách lớp '${classCode}', không thể ánh xạ tự động.`
              );
            }
          }

          // 3. Only fall back to mutable displayName when no CRM identity exists (!crmStudent) and name is strictly unique in BOTH GraphQL and SQLite
          if (
            !matchedStudent &&
            !crmStudent &&
            gqlNameCounts.get(normName) === 1 &&
            existingNameCounts.get(normName) === 1
          ) {
            const candidate = studentByNameMap.get(normName);
            if (candidate && !usedStudentIds.has(normalizeLookupId(candidate.studentId))) {
              matchedStudent = candidate;
            }
          }

          const isVerifiedNewActiveCrmStudent =
            Boolean(crmStudent && crmStudent.activeInClass) &&
            !existingNameCounts.has(normCrmName);

          if (existingStudents.length > 0 && !matchedStudent && !isVerifiedNewActiveCrmStudent) {
            throw new Error(
              `Dữ liệu bảng điểm không khớp hoặc mơ hồ với danh sách lớp '${classCode}': Không thể ánh xạ duy nhất học viên '${displayName}' (${studentUid || "không rõ mã"}) với danh sách lớp đã đồng bộ.`
            );
          }

          if (!matchedStudent && !studentUid && (gqlNameCounts.get(normName) || 0) > 1) {
            throw new Error(
              `Xung đột định danh học viên: Có nhiều học viên trùng tên '${displayName}' nhưng thiếu mã định danh (studentUid) trên LMS.`
            );
          }

          const resolvedFullName = (
            matchedStudent?.fullName ||
            crmStudent?.fullName ||
            displayName
          ).trim();
          const normSlug = normalizeName(resolvedFullName)
            .replace(/[^a-z0-9]+/g, "_")
            .replace(/^_+|_+$/g, "");
          const studentId =
            matchedStudent?.studentId ||
            studentUid ||
            crmId ||
            (normSlug ? `STU_${classId}_${normSlug.toUpperCase()}` : `STU_${classId}_${sIdx + 1}`);

          const studentIdKey = normalizeLookupId(studentId);
          if (usedStudentIds.has(studentIdKey)) {
            throw new Error(
              `Xung đột định danh học viên: Mã '${studentId}' bị trùng lặp cho học viên '${displayName}'.`
            );
          }
          usedStudentIds.add(studentIdKey);

          // B1 (v3.9.44): Live CRM activeInClass from GetClassById is source of truth (L12)
          // over stale local DB `matchedStudent.isActive`!
          const matchedNormName = matchedStudent ? normalizeName(matchedStudent.fullName) : "";
          const matchedBoundKey = getEffectiveBoundLmsId(matchedStudent);
          const matchedLmsKey = normalizeLookupId(matchedStudent?.lmsStudentId);
          const byNameCrmMatched =
            !matchedBoundKey &&
            matchedNormName &&
            existingNameCounts.get(matchedNormName) === 1 &&
            crmNameCounts.get(matchedNormName) === 1
              ? crmStudentByNormName.get(matchedNormName)
              : undefined;
          const resolvedCrmStudent =
            crmStudent ||
            (matchedLmsKey
              ? crmStudentById.get(matchedLmsKey)
              : undefined) ||
            (matchedStudent?.studentId
              ? crmStudentById.get(normalizeLookupId(matchedStudent.studentId))
              : undefined) ||
            (byNameCrmMatched && !claimedCrmIds.has(normalizeLookupId(byNameCrmMatched.id))
              ? byNameCrmMatched
              : undefined);
          const isActive = resolvedCrmStudent
            ? resolvedCrmStudent.activeInClass
            : matchedStudent
            ? Boolean(matchedStudent.isActive)
            : true;

          const cells: Record<string, StudentScoreCell> = {};
          let gradedSum = 0;
          let gradedCount = 0;
          let quizSum = 0;
          let quizCount = 0;
          let submittedUngradedCount = 0;
          let notSubmittedCount = 0;
          let redoCount = 0;

          for (const col of columns) {
            const stuLessonSubs = allSubmissions.filter(
              (sub) =>
                String(sub.studentUid) === studentUid &&
                String(sub.lessonId) === col.columnId
            );

            const practiceSubs = sortPracticeSubmissions(
              stuLessonSubs.filter(isPracticeSubmissionItem)
            );
            const practiceSub = practiceSubs[0];
            const quizSub = stuLessonSubs.find(
              (sub) =>
                sub.category === "QUIZ" ||
                sub.type === "QUIZ" ||
                sub.submissionType === "QUIZ"
            );

            if (quizSub) {
              const qStatus = String(quizSub.status || "").toUpperCase();
              if (
                qStatus === "MARKED" &&
                (typeof quizSub.score !== "number" || Number.isNaN(quizSub.score))
              ) {
                throw new Error(
                  `Dữ liệu điểm Quiz không hợp lệ trên LMS: Bài Quiz của '${displayName}' (${col.title}) có trạng thái MARKED nhưng thiếu điểm số hợp lệ (score=${quizSub.score}).`
                );
              }
            }

            const quizScoreVal =
              quizSub &&
              (String(quizSub.status || "").toUpperCase() === "MARKED" ||
                (isLmsSubmittedStatus(quizSub.status) && (quizSub.submittedCount ?? 0) > 0)) &&
              typeof quizSub.score === "number" &&
              !Number.isNaN(quizSub.score)
                ? quizSub.score
                : null;

            if (typeof quizScoreVal === "number") {
              quizSum += quizScoreVal;
              quizCount++;
            }

            let status: ScoreCellStatus = "NOT_SUBMITTED";
            let score: number | null = null;
            let practiceTask1Score: number | null | undefined = undefined;
            let practiceTask2Score: number | null | undefined = undefined;
            let gradedCountText: string | undefined;
            let rawText = "Chưa nộp";

            if (practiceSubs.length > 0) {
              const distinctTaskKeys = new Set<string>();
              const markedTaskKeys = new Set<string>();
              for (let pIdx = 0; pIdx < practiceSubs.length; pIdx++) {
                distinctTaskKeys.add(getPracticeSubmissionDistinctKey(practiceSubs[pIdx], pIdx));
              }
              const totalTasks = distinctTaskKeys.size || practiceSubs.length;
              const markedPracticeSubs: any[] = [];
              let hasRedo = false;
              let hasSubmittedUngraded = false;

              for (let pIdx = 0; pIdx < practiceSubs.length; pIdx++) {
                const pSub = practiceSubs[pIdx];
                const pStatus = String(pSub.status || "").toUpperCase();
                const hasAttachments =
                  Array.isArray(pSub.content?.attachments) &&
                  pSub.content.attachments.filter(Boolean).length > 0;
                const isSubmitted =
                  (pSub.submittedCount ?? 0) > 0 ||
                  Boolean(String(pSub.submittedAt || "").trim()) ||
                  hasAttachments;

                if (pStatus === "MARKED") {
                  if (typeof pSub.score !== "number" || Number.isNaN(pSub.score)) {
                    throw new Error(
                      `Dữ liệu điểm không hợp lệ trên LMS: Bài nộp của '${displayName}' (${col.title}) có trạng thái MARKED nhưng thiếu điểm số hợp lệ (score=${pSub.score}).`
                    );
                  }
                  markedPracticeSubs.push(pSub);
                  markedTaskKeys.add(getPracticeSubmissionDistinctKey(pSub, pIdx));
                  const pCat = String(pSub.category || "").toUpperCase();
                  if (pCat === "PRACTICE_TASK2" || (pIdx === 1 && practiceTask2Score === undefined)) {
                    practiceTask2Score = pSub.score;
                  } else if (practiceTask1Score === undefined) {
                    practiceTask1Score = pSub.score;
                  }
                } else if (pStatus === "REDO") {
                  hasRedo = true;
                } else if (
                  isLmsSubmittedStatus(pStatus) ||
                  (pStatus === "IN_PROGRESS" && isSubmitted)
                ) {
                  hasSubmittedUngraded = true;
                }
              }

              if (markedPracticeSubs.length > 0) {
                status = "GRADED";
                const sumMarked = markedPracticeSubs.reduce(
                  (acc, item) => acc + Number(item.score),
                  0
                );
                score = safeRound2Val(sumMarked / markedPracticeSubs.length);
                gradedCountText = `${Math.min(markedTaskKeys.size, totalTasks)}/${totalTasks}`;
                rawText = `Đã chấm (${score}/100)`;
              } else if (hasRedo) {
                status = "REDO_REQUESTED";
                score =
                  typeof practiceSub?.score === "number" ? practiceSub.score : null;
                gradedCountText = `0/${totalTasks}`;
                rawText = "Yêu cầu làm lại";
              } else if (hasSubmittedUngraded) {
                status = "SUBMITTED_UNGRADED";
                score = null;
                gradedCountText = `0/${totalTasks}`;
                rawText = `Chưa chấm (0/${totalTasks})`;
              } else {
                status = "NOT_SUBMITTED";
                score = null;
                rawText = "Chưa nộp";
              }
            }
            // Note: Quiz score is strictly kept in quizScore (never copied into practice `score` or practice `averageScore`)

            const mergedAttachments: string[] = [];
            const mergedNotes: string[] = [];
            const practiceTasks: PracticeTaskSubmissionSummary[] = [];
            const distinctStudentPracticeKeys = new Set<string>();
            let hasExplicitNotSubmittedTask = false;
            let hasInProgressUnverifiedTask = false;
            let hasUnknownOrConflictingTaskStatus = false;

            for (let pIdx = 0; pIdx < practiceSubs.length; pIdx++) {
              const pSub = practiceSubs[pIdx];
              distinctStudentPracticeKeys.add(getPracticeSubmissionDistinctKey(pSub, pIdx));
              const taskAttachments: string[] = [];
              if (Array.isArray(pSub?.content?.attachments)) {
                for (const att of pSub.content.attachments) {
                  if (att && !taskAttachments.includes(att)) {
                    taskAttachments.push(att);
                  }
                  if (att && !mergedAttachments.includes(att)) {
                    mergedAttachments.push(att);
                  }
                }
              }
              const taskNote = pSub?.note && String(pSub.note).trim() ? String(pSub.note).trim() : "";
              if (taskNote) {
                mergedNotes.push(taskNote);
              }
              if (pSub && typeof pSub === "object") {
                const pStatus = String(pSub.status || "").trim().toUpperCase();
                const isTaskSubmitted =
                  (pSub.submittedCount ?? 0) > 0 ||
                  Boolean(String(pSub.submittedAt || "").trim()) ||
                  taskAttachments.length > 0;
                const rawSubmittedCount =
                  typeof pSub.submittedCount === "number" &&
                  Number.isInteger(pSub.submittedCount) &&
                  pSub.submittedCount >= 0
                    ? pSub.submittedCount
                    : null;
                let taskStatus: ScoreCellStatus = "NOT_SUBMITTED";
                let taskScore: number | null = null;
                let effectiveRawLmsStatus = pStatus;

                if (pStatus === "MARKED") {
                  taskStatus = "GRADED";
                  taskScore = typeof pSub.score === "number" ? pSub.score : null;
                } else if (pStatus === "REDO") {
                  taskStatus = "REDO_REQUESTED";
                  taskScore = typeof pSub.score === "number" ? pSub.score : null;
                } else if (
                  isLmsSubmittedStatus(pStatus) ||
                  (pStatus === "IN_PROGRESS" && isTaskSubmitted)
                ) {
                  taskStatus = "SUBMITTED_UNGRADED";
                } else if (pStatus === "IN_PROGRESS") {
                  if (
                    safeIsConfirmedUnsubmittedInProgress({
                      rawLmsStatus: pStatus,
                      submittedCount: rawSubmittedCount,
                      submittedAt: String(pSub.submittedAt || ""),
                      attachments: taskAttachments,
                    })
                  ) {
                    hasExplicitNotSubmittedTask = true;
                  } else {
                    hasInProgressUnverifiedTask = true;
                  }
                } else if (isExplicitLmsNotSubmittedStatus(pStatus)) {
                  if (isTaskSubmitted) {
                    hasUnknownOrConflictingTaskStatus = true;
                  } else {
                    hasExplicitNotSubmittedTask = true;
                  }
                } else {
                  // B2 (v3.9.44): Missing (`""` / null) or unrecognized LMS status (e.g. `"PENDING"`)
                  // MUST NOT be treated as explicit NOT_SUBMITTED!
                  effectiveRawLmsStatus = pStatus || "MISSING_STATUS";
                  hasUnknownOrConflictingTaskStatus = true;
                }

                // B4 (v3.9.44): Only assign positive taskIndex when category explicitly carries a number;
                // never fabricate `PRACTICE_TASK1` / `taskIndex: 1` for unnumbered or null categories.
                const rawCat = String(pSub.category || "").trim().toUpperCase();
                const catNumMatch = rawCat ? rawCat.match(/(\d+)$/) : null;
                const parsedTaskIndex = catNumMatch ? parseInt(catNumMatch[1], 10) : NaN;
                const taskIndex =
                  Number.isInteger(parsedTaskIndex) && parsedTaskIndex > 0
                    ? parsedTaskIndex
                    : undefined;
                practiceTasks.push({
                  submissionId: pSub.id ? String(pSub.id) : `${col.columnId}_task_${pIdx + 1}`,
                  category: rawCat || "",
                  ...(taskIndex !== undefined ? { taskIndex } : {}),
                  status: taskStatus,
                  score: taskScore,
                  attachments: taskAttachments,
                  teacherNote: taskNote,
                  submittedAt: String(pSub.submittedAt || ""),
                  ...(rawSubmittedCount !== null ? { submittedCount: rawSubmittedCount } : {}),
                  ...(effectiveRawLmsStatus ? { rawLmsStatus: effectiveRawLmsStatus } : {}),
                });
              }
            }

            const primarySubmittedCount =
              typeof practiceSub?.submittedCount === "number" &&
              Number.isInteger(practiceSub.submittedCount) &&
              practiceSub.submittedCount >= 0
                ? practiceSub.submittedCount
                : null;
            const primaryRawLmsStatus = practiceSub
              ? String(practiceSub.status || "").trim().toUpperCase() ||
                (hasUnknownOrConflictingTaskStatus ? "MISSING_STATUS" : "")
              : "";
            const studentLessonIds = Array.isArray(gqlSt?.lessonIds)
              ? gqlSt.lessonIds.map((idVal: unknown) => String(idVal || "").trim())
              : [];
            const colExpectedPracticeCount = isActive
              ? colExpectedActivePracticeTasks.get(col.columnId) ||
                (studentLessonIds.includes(col.columnId)
                  ? colExpectedPracticeTasks.get(col.columnId) || 0
                  : 0)
              : colExpectedPracticeTasks.get(col.columnId) || 0;
            const expectedPracticeTaskCount = Math.max(
              distinctStudentPracticeKeys.size,
              colExpectedPracticeCount
            );
            const hasQuizTask =
              Boolean(quizSub) ||
              Boolean(
                isActive
                  ? colHasActiveQuizTask.get(col.columnId)
                  : colHasQuizTask.get(col.columnId)
              );
            const isExplicitlyAssignedInApi = isActive
              ? colExpectedPracticeCount > 0 &&
                (Boolean(colHasActivePracticeSubmission.get(col.columnId)) ||
                  studentLessonIds.includes(col.columnId))
              : colExpectedPracticeCount > 0 &&
                (Boolean(colHasAnySubmission.get(col.columnId)) ||
                  studentLessonIds.includes(col.columnId));

            let observationKind: ScoreCellObservationKind;
            let cellNeedsReviewReason: string | undefined;
            if (practiceSubs.length > 0) {
              if (hasUnknownOrConflictingTaskStatus) {
                observationKind = "UNRECOGNIZED_TEXT";
                cellNeedsReviewReason = "UNKNOWN_OR_CONFLICTING_SUBMISSION_STATUS";
              } else if (status === "NOT_SUBMITTED") {
                if (hasInProgressUnverifiedTask && !hasExplicitNotSubmittedTask) {
                  observationKind = "EXPLICIT_STATUS";
                } else if (hasExplicitNotSubmittedTask) {
                  observationKind = "EXPLICIT_NOT_SUBMITTED";
                } else {
                  observationKind = "UNRECOGNIZED_TEXT";
                  cellNeedsReviewReason = "UNKNOWN_OR_CONFLICTING_SUBMISSION_STATUS";
                }
              } else {
                observationKind = "EXPLICIT_STATUS";
              }
            } else {
              observationKind = isExplicitlyAssignedInApi
                ? "EXPLICIT_NOT_SUBMITTED"
                : "EMPTY_CELL";
            }

            const cell: StudentScoreCell = {
              columnId: col.columnId,
              lessonId: col.lessonId,
              sessionNumber: col.sessionNumber,
              status,
              score,
              ...(practiceTask1Score !== undefined ? { practiceTask1Score } : {}),
              ...(practiceTask2Score !== undefined ? { practiceTask2Score } : {}),
              quizScore: quizScoreVal,
              maxScore: 100,
              submissionId: practiceSub?.id ? String(practiceSub.id) : null,
              attachments: mergedAttachments,
              ...(practiceTasks.length > 0 ? { practiceTasks } : {}),
              teacherNote: mergedNotes.join("\n"),
              submittedAt: practiceSub?.submittedAt || "",
              ...(primarySubmittedCount !== null ? { submittedCount: primarySubmittedCount } : {}),
              ...(primaryRawLmsStatus ? { rawLmsStatus: primaryRawLmsStatus } : {}),
              gradedCountText,
              observationKind,
              ...(expectedPracticeTaskCount > 0 ? { expectedPracticeTaskCount } : {}),
              hasQuizTask,
              ...(cellNeedsReviewReason ? { needsReviewReason: cellNeedsReviewReason } : {}),
              rawText,
            };

            cells[col.columnId] = cell;

            if (status === "GRADED" && typeof score === "number") {
              gradedSum += score;
              gradedCount++;
            } else if (status === "SUBMITTED_UNGRADED") {
              submittedUngradedCount++;
            } else if (status === "REDO_REQUESTED") {
              redoCount++;
            } else {
              notSubmittedCount++;
            }
          }

          const averageScore =
            gradedCount > 0 ? Math.round((gradedSum / gradedCount) * 10) / 10 : null;
          const averageQuizScore =
            quizCount > 0 ? Math.round((quizSum / quizCount) * 10) / 10 : null;

          return {
            studentId,
            studentUid,
            fullName: resolvedFullName,
            isActive,
            cells,
            averageScore,
            averageQuizScore,
            gradedCount,
            submittedUngradedCount,
            notSubmittedCount,
            redoCount,
          };
        });
      } else {
        if (!page) {
          throw new Error(
            `Không có dữ liệu bảng điểm API và không có trình duyệt DOM cho lớp ${classCode}.`
          );
        }
        // Fallback: Scrape from DOM grid inside #tabpanel-3 if GraphQL payload was not captured
        const drawer = page
          .locator('div[aria-labelledby="class-detail"], .MuiDrawer-paperAnchorRight')
          .first();
        const panel3 = drawer.locator("#tabpanel-3").first();
        const context: Locator = (await panel3.isVisible().catch(() => false)) ? panel3 : drawer;
        const domResult = await this.scrapeFromDomGrid(
          context,
          classId,
          studentByNameMap,
          existingNameCounts,
          normalizeName,
          existingStudents.length
        );
        columns = domResult.columns;
        rows = domResult.rows;
      }

      // Strict Completeness Check: Never report success or overwrite cache with an empty or partial roster matrix
      if (columns.length === 0 || rows.length === 0) {
        throw new Error(
          `Không thu thập được dữ liệu bảng điểm hợp lệ cho lớp ${classCode} (${rows.length} học viên, ${columns.length} cột bài tập). Đã giữ nguyên cache cũ.`
        );
      }

      if (!skipPersistence && existingStudents.length > 0) {
        const mappedIds = new Set(rows.map((r) => r.studentId));
        const missingStudents = existingStudents.filter((s) => !mappedIds.has(s.studentId));
        if (rows.length < existingStudents.length || missingStudents.length > 0) {
          throw new Error(
            `Bảng điểm thu thập cho lớp ${classCode} thiếu học viên so với danh sách lớp đã đồng bộ (${rows.length}/${existingStudents.length} học viên). Đã giữ nguyên cache cũ.`
          );
        }
      }

      // Compute summary metrics
      let gradedCells = 0;
      let submittedUngradedCells = 0;
      let notSubmittedCells = 0;
      let redoCells = 0;
      let zeroScoreCells = 0;

      for (const r of rows) {
        for (const cell of Object.values(r.cells)) {
          if (cell.status === "GRADED") {
            gradedCells++;
            if (cell.score === 0) zeroScoreCells++;
          } else if (cell.status === "SUBMITTED_UNGRADED") {
            submittedUngradedCells++;
          } else if (cell.status === "REDO_REQUESTED") {
            redoCells++;
          } else {
            notSubmittedCells++;
          }
        }
      }

      const scrapedAt = new Date().toISOString();
      const reportCardSnapshot = skipPersistence
        ? undefined
        : this.extractReportCardSnapshotFromGql({
            classId,
            classCode,
            lmsClassId,
            isRobotics,
            submissionGqlData,
            classByIdGqlData,
            existingStudents: rawExistingStudents,
            session14Evals,
            fallbackMatrix: { columns, rows },
            scrapedAt,
          });

      const result: ClassScoreMatrixResult = {
        success: true,
        classId,
        classCode,
        lmsClassId,
        columns,
        rows,
        summary: {
          totalStudents: rows.length,
          totalColumns: columns.length,
          gradedCells,
          submittedUngradedCells,
          notSubmittedCells,
          redoCells,
          zeroScoreCells,
        },
        ...(reportCardSnapshot ? { reportCardSnapshot } : {}),
        scrapedAt,
      };

      if (!skipPersistence) {
        // S2-03: Persist both the Teaching Report Card snapshot and Score Matrix cache atomically.
        // Never swallow errors from reportCardRepo.saveLmsSnapshot!
        const persistBoth = () => {
          if (
            typeof reportCardRepo !== "undefined" &&
            reportCardRepo &&
            typeof reportCardRepo.saveLmsSnapshot === "function" &&
            reportCardSnapshot
          ) {
            reportCardRepo.saveLmsSnapshot(classId, reportCardSnapshot);
          }

          if (scoreMatrixRepo && typeof scoreMatrixRepo.save === "function") {
            scoreMatrixRepo.save(classId, result);
          } else {
            const db = getDb();
            db.prepare(`
              INSERT INTO score_matrix_cache (classId, matrixJson, updatedAt)
              VALUES (?, ?, datetime('now', 'localtime'))
              ON CONFLICT(classId) DO UPDATE SET
                matrixJson = excluded.matrixJson,
                updatedAt = datetime('now', 'localtime')
            `).run(classId, JSON.stringify(result));
          }
        };

        if (typeof getDb === "function") {
          const dbInstance = getDb();
          if (dbInstance && typeof dbInstance.transaction === "function") {
            dbInstance.transaction(persistBoth)();
          } else {
            persistBoth();
          }
        } else {
          persistBoth();
        }

        jobLogRepo.add({
          jobId,
          jobType: "SCRAPE_SCORES",
          classId,
          level: "SUCCESS",
          message: `Đã cào thành công bảng điểm lớp ${classCode}${
            sourceLabel ? ` (${sourceLabel})` : ""
          }: ${rows.length} học viên x ${columns.length} cột bài tập (${gradedCells} đã chấm, ${submittedUngradedCells} chờ chấm, ${redoCells} làm lại, ${notSubmittedCells} chưa nộp).`,
        });
      }

      return result;
  }

  /**
   * Deterministically extracts a complete `ClassReportCardLmsSnapshot` from MindX LMS
   * `FindStudentSubmissionByClass` + `GetClassById` GraphQL payloads + SQLite `spck_session14_evaluations`.
   */
  public static extractReportCardSnapshotFromGql(
    params: ExtractReportCardSnapshotParams
  ): ClassReportCardLmsSnapshot {
    const cleanClassId = String(params.classId || params.classCode || "")
      .trim()
      .toUpperCase();
    const cleanClassCode = String(params.classCode || cleanClassId)
      .trim()
      .toUpperCase();
    const isRobotics =
      typeof params.isRobotics === "boolean"
        ? params.isRobotics
        : safeCheckIsRobotics(cleanClassCode);
    const scrapedAt = params.scrapedAt || new Date().toISOString();

    const submissionGql = params.submissionGqlData;
    const classByIdGql = params.classByIdGqlData;
    const rawExistingStudents = Array.isArray(params.existingStudents)
      ? params.existingStudents
      : [];
    const existingStudents = filterSupersededLegacyUnboundStudents(rawExistingStudents);
    const session14Evals = Array.isArray(params.session14Evals)
      ? params.session14Evals
      : [];

    // 1. Build CRM student lookup maps from GetClassById
    const crmById = new Map<string, { id: string; fullName: string; activeInClass: boolean }>();
    const crmByNormName = new Map<string, { id: string; fullName: string; activeInClass: boolean }>();
    const crmNameCounts = new Map<string, number>();

    if (classByIdGql && Array.isArray(classByIdGql.students)) {
      for (const cs of classByIdGql.students) {
        const id = String(cs?.student?.id || "").trim();
        const fullName = String(cs?.student?.fullName || "").trim();
        const activeInClass = cs?.activeInClass !== false;
        if (id && fullName) {
          const norm = normalizeStudentNameKey(fullName);
          crmById.set(normalizeLookupId(id), { id, fullName, activeInClass });
          crmNameCounts.set(norm, (crmNameCounts.get(norm) || 0) + 1);
          crmByNormName.set(norm, { id, fullName, activeInClass });
        }
      }
    }
    if (classByIdGql && Array.isArray(classByIdGql.slots)) {
      for (const slot of classByIdGql.slots) {
        for (const att of slot?.studentAttendance || []) {
          const id = String(att?.student?.id || "").trim();
          const fullName = String(att?.student?.fullName || "").trim();
          if (id && fullName && !crmById.has(normalizeLookupId(id))) {
            const norm = normalizeStudentNameKey(fullName);
            crmById.set(normalizeLookupId(id), { id, fullName, activeInClass: true });
            crmNameCounts.set(norm, (crmNameCounts.get(norm) || 0) + 1);
            if (!crmByNormName.has(norm)) {
              crmByNormName.set(norm, { id, fullName, activeInClass: true });
            }
          }
        }
      }
    }

    // 2. Build existing SQLite student lookup maps (order-invariant: direct studentId first, then unique lmsStudentId)
    const rawExistingById = new Map<string, StudentRecord>();
    for (const st of rawExistingStudents) {
      rawExistingById.set(st.studentId, st);
    }
    const existingById = new Map<string, StudentRecord>();
    const existingByNormName = new Map<string, StudentRecord>();
    const existingNameCounts = new Map<string, number>();
    const existingLmsIdCounts = new Map<string, number>();
    for (const st of existingStudents) {
      existingById.set(normalizeLookupId(st.studentId), st);
      const boundLmsId = normalizeLookupId(st.lmsStudentId);
      if (boundLmsId) {
        existingLmsIdCounts.set(boundLmsId, (existingLmsIdCounts.get(boundLmsId) || 0) + 1);
      }
      const norm = normalizeStudentNameKey(st.fullName);
      existingNameCounts.set(norm, (existingNameCounts.get(norm) || 0) + 1);
      existingByNormName.set(norm, st);
    }
    for (const st of existingStudents) {
      const boundLmsId = normalizeLookupId(st.lmsStudentId);
      if (
        boundLmsId &&
        existingLmsIdCounts.get(boundLmsId) === 1 &&
        !existingById.has(boundLmsId)
      ) {
        existingById.set(boundLmsId, st);
      }
    }

    // 2b. S2-04: Build lookup maps for fallbackMatrix.rows so DOM BTVN cells attach to ANY candidate source
    const fallbackRowById = new Map<string, StudentScoreRow>();
    const fallbackRowByNormName = new Map<string, StudentScoreRow>();
    const fallbackNameCounts = new Map<string, number>();
    if (params.fallbackMatrix && Array.isArray(params.fallbackMatrix.rows)) {
      for (const r of params.fallbackMatrix.rows) {
        if (r?.studentId) fallbackRowById.set(String(r.studentId).trim(), r);
        if (r?.studentUid) fallbackRowById.set(String(r.studentUid).trim(), r);
        const norm = normalizeStudentNameKey(r?.fullName || "");
        if (norm) {
          fallbackNameCounts.set(norm, (fallbackNameCounts.get(norm) || 0) + 1);
          fallbackRowByNormName.set(norm, r);
        }
      }
    }

    // 3. Separate BTVN lessons vs CHECKPOINT lessons from FindStudentSubmissionByClass
    const btvnSessions: ReportCardBtvnSessionMeta[] = [];
    let cp1FallbackLessonId: string | undefined;
    let cp1FallbackIsExplicitType = false;
    let cp2FallbackLessonId: string | undefined;
    let cp2FallbackIsExplicitType = false;
    const allSubmissions: any[] = Array.isArray(submissionGql?.submissions)
      ? submissionGql.submissions
      : [];

    if (!isRobotics) {
      if (Array.isArray(submissionGql?.lessons) && submissionGql.lessons.length > 0) {
        const sortedLessons = [...submissionGql.lessons].sort(
          (a: any, b: any) => (a.displayOrder ?? 0) - (b.displayOrder ?? 0)
        );
        const seenSessionNums = new Set<number>();

        for (let idx = 0; idx < sortedLessons.length; idx++) {
          const lesson = sortedLessons[idx];
          const lessonId = String(lesson.id || "").trim();
          const sourceTitle = String(lesson.name || lesson.title || "").trim();
          const rawTitle = sourceTitle || `Buổi ${idx + 1}`;
          const lessonType = String(lesson.type || "").trim().toUpperCase();
          const isExplicitCheckpointType = lessonType === "CHECKPOINT";
          const isDedicatedCheckpoint = isDedicatedCheckpointLesson(lessonType, sourceTitle);

          if (isDedicatedCheckpoint) {
            // S2-07: Resolve CP1 vs CP2 explicitly by original source lesson/session identity ONLY (never generated Buổi ${idx + 1})!
            const stage = resolveCheckpointLessonStage({
              id: lessonId,
              title: sourceTitle,
              displayOrder:
                typeof lesson.displayOrder === "number" && Number.isFinite(lesson.displayOrder)
                  ? lesson.displayOrder
                  : undefined,
            });
            if (
              stage === 1 &&
              lessonId &&
              (!cp1FallbackLessonId || (isExplicitCheckpointType && !cp1FallbackIsExplicitType))
            ) {
              cp1FallbackLessonId = lessonId;
              cp1FallbackIsExplicitType = isExplicitCheckpointType;
            } else if (
              stage === 2 &&
              lessonId &&
              (!cp2FallbackLessonId || (isExplicitCheckpointType && !cp2FallbackIsExplicitType))
            ) {
              cp2FallbackLessonId = lessonId;
              cp2FallbackIsExplicitType = isExplicitCheckpointType;
            }
            continue;
          }

          const numMatch =
            sourceTitle.match(/(?:homework|bài|buổi|session|slot|lần)\s*(\d+)/i) ||
            sourceTitle.match(/(\d+)/);
          const sessionNumber = numMatch ? parseInt(numMatch[1], 10) : idx + 1;

          // S2-09: Always exclude Checkpoint-session homeworks (Buổi 5 & Buổi 9) regardless of payload lesson count
          if (
            !params.includeCheckpointSessionBtvn &&
            (sessionNumber === 5 || sessionNumber === 9)
          ) {
            continue;
          }
          if (seenSessionNums.has(sessionNumber)) continue;
          seenSessionNums.add(sessionNumber);

          const lessonSubs = allSubmissions.filter(
            (s) => String(s?.lessonId || "") === lessonId
          );
          const hasQuizSub = lessonSubs.some(
            (s) =>
              s?.category === "QUIZ" ||
              s?.type === "QUIZ" ||
              s?.submissionType === "QUIZ"
          );
          const practiceSubs = lessonSubs.filter(isPracticeSubmissionItem);
          const hasTask2 = practiceSubs.some(
            (s) => String(s?.category || "").toUpperCase() === "PRACTICE_TASK2"
          );

          btvnSessions.push({
            sessionNumber,
            title: rawTitle,
            lessonId,
            hasTheory: lessonSubs.length > 0 ? hasQuizSub : true,
            hasPractice: lessonSubs.length > 0 ? practiceSubs.length > 0 : true,
            practiceTaskCount: hasTask2 ? 2 : 1,
            maxTheoryScore: 100,
            maxPracticeScore: 100,
          });
        }
      } else if (
        params.fallbackMatrix &&
        Array.isArray(params.fallbackMatrix.columns) &&
        params.fallbackMatrix.columns.length > 0
      ) {
        const seenSessionNums = new Set<number>();
        for (const col of params.fallbackMatrix.columns) {
          const isDedicatedCheckpoint = isDedicatedCheckpointLesson(col.lessonType, col.title);
          if (isDedicatedCheckpoint) continue;
          // S2-09: Always exclude Checkpoint-session homeworks (Buổi 5 & Buổi 9) regardless of column count
          if (
            !params.includeCheckpointSessionBtvn &&
            (col.sessionNumber === 5 || col.sessionNumber === 9)
          ) {
            continue;
          }
          if (seenSessionNums.has(col.sessionNumber)) continue;
          seenSessionNums.add(col.sessionNumber);

          btvnSessions.push({
            sessionNumber: col.sessionNumber,
            title: col.title,
            lessonId: col.lessonId || col.columnId,
            hasTheory: true,
            hasPractice: true,
            practiceTaskCount: 1,
            maxTheoryScore: 100,
            maxPracticeScore: 100,
          });
        }
      }
      btvnSessions.sort((a, b) => a.sessionNumber - b.sessionNumber);
    }

    // 4. Helper to extract Checkpoint stage (LT, TH, NL, note) from a GetClassById slot
    const slots: any[] = Array.isArray(classByIdGql?.slots) ? classByIdGql.slots : [];
    const findSlotByZeroIndex = (zeroIdx: number): any => {
      const byIndexField = slots.find((s) => Number(s?.index) === zeroIdx);
      return byIndexField || slots[zeroIdx] || null;
    };

    const isLegoRobotics = isLegoRoboticsClassCode(
      cleanClassCode,
      String(classByIdGql?.course?.name || "")
    );
    const cp1Slot = findSlotByZeroIndex(isRobotics && !isLegoRobotics ? 3 : 4); // LEGO/Coding: Buổi 5 (idx 4), VEX Robotics: Buổi 4 (idx 3)
    const cp2Slot = findSlotByZeroIndex(isRobotics && !isLegoRobotics ? 7 : 8); // LEGO/Coding: Buổi 9 (idx 8), VEX Robotics: Buổi 8 (idx 7)
    const finalSlot = findSlotByZeroIndex(13); // Buổi 14 (idx 13)

    const findAttendanceForStudent = (
      slotObj: any,
      idsToMatch: string[],
      normFullName: string
    ): any => {
      const attList: any[] = Array.isArray(slotObj?.studentAttendance)
        ? slotObj.studentAttendance
        : [];
      if (attList.length === 0) return null;

      const cleanIds = idsToMatch.map((x) => String(x || "").trim()).filter(Boolean);
      for (const att of attList) {
        const attStuId = String(att?.student?.id || att?.studentId || "").trim();
        if (attStuId && cleanIds.includes(attStuId)) {
          return att;
        }
      }

      if (normFullName && (crmNameCounts.get(normFullName) || 0) <= 1) {
        const nameMatches = attList.filter(
          (att) => normalizeStudentNameKey(att?.student?.fullName || "") === normFullName
        );
        if (nameMatches.length === 1) {
          return nameMatches[0];
        }
      }
      return null;
    };

    const parseSlotCheckpointScores = (
      att: any
    ): {
      theory: number | null;
      practice: number | null;
      competency: number | null;
      note: string;
    } => {
      if (!att || typeof att !== "object") {
        return { theory: null, practice: null, competency: null, note: "" };
      }
      const areas: any[] = Array.isArray(att.commentByAreas) ? att.commentByAreas : [];
      const rateGrades = areas
        .filter(
          (a) =>
            String(a?.type || "").toUpperCase() === "RATE" &&
            typeof a?.grade === "number" &&
            Number.isFinite(a.grade) &&
            a.grade > 0 &&
            a.grade <= 5
        )
        .map((a) => Number(a.grade));

      const competency =
        rateGrades.length > 0
          ? safeRound2Val(rateGrades.reduce((sum, g) => sum + g, 0) / rateGrades.length)
          : null;

      const cpArea = areas.find(
        (a) => String(a?.type || "").toUpperCase() === "CHECKPOINT" || Boolean(a?.checkpoint)
      );
      let theory: number | null = null;
      let practice: number | null = null;

      if (cpArea?.checkpoint && typeof cpArea.checkpoint === "object") {
        const rawLt = cpArea.checkpoint.checkpointScore;
        const rawTh = cpArea.checkpoint.practiceScore;
        const hasScoredQuestion =
          Array.isArray(cpArea.checkpoint.checkpointQuestions) &&
          cpArea.checkpoint.checkpointQuestions.some((q: any) => q?.result === true);
        const hasTextScore = /Điểm\s*(?:thực\s*hành|trắc\s*nghiệm)/i.test(
          String(cpArea.content || "")
        );
        const isGradedSlot =
          (typeof rawLt === "number" && rawLt > 0) ||
          (typeof rawTh === "number" && rawTh > 0) ||
          competency !== null ||
          hasScoredQuestion ||
          hasTextScore;

        if (isGradedSlot) {
          theory = normalizeStageScoreToScale5(rawLt);
          practice = normalizeStageScoreToScale5(rawTh);
        }
      } else if (cpArea?.content) {
        const thMatch = String(cpArea.content).match(
          /Điểm\s*thực\s*hành\s*:\s*(\d+(?:[.,]\d+)?)/i
        );
        const ltMatch = String(cpArea.content).match(
          /Điểm\s*(?:trắc\s*nghiệm|lý\s*thuyết)\s*:\s*(\d+(?:[.,]\d+)?)/i
        );
        if (thMatch) {
          practice = normalizeStageScoreToScale5(thMatch[1].replace(",", "."));
        }
        if (ltMatch) {
          theory = normalizeStageScoreToScale5(ltMatch[1].replace(",", "."));
        }
      }

      const contentArea = areas.find(
        (a) => String(a?.type || "").toUpperCase() === "CONTENT" && a?.content
      );
      const note = stripHtmlTagsClean(contentArea?.content || att.comment || "");

      return { theory, practice, competency, note };
    };

    const parseFallbackCheckpointFromSubmissions = (
      checkpointLessonId: string | undefined,
      studentUid: string
    ): {
      theory: number | null;
      practice: number | null;
      practiceStatus: string | null;
      practiceHasAttachments: boolean;
    } => {
      if (!checkpointLessonId || !studentUid || allSubmissions.length === 0) {
        return {
          theory: null,
          practice: null,
          practiceStatus: null,
          practiceHasAttachments: false,
        };
      }
      const subs = allSubmissions.filter(
        (s) =>
          String(s?.lessonId || "") === checkpointLessonId &&
          String(s?.studentUid || "") === studentUid
      );
      if (subs.length === 0) {
        return {
          theory: null,
          practice: null,
          practiceStatus: null,
          practiceHasAttachments: false,
        };
      }

      const quizSub = subs.find(
        (s) =>
          s?.category === "QUIZ" || s?.type === "QUIZ" || s?.submissionType === "QUIZ"
      );
      let theory: number | null = null;
      if (
        quizSub &&
        (String(quizSub.status || "").toUpperCase() === "MARKED" ||
          (isLmsSubmittedStatus(quizSub.status) &&
            (quizSub.submittedCount ?? 0) > 0)) &&
        typeof quizSub.score === "number" &&
        Number.isFinite(quizSub.score)
      ) {
        theory = safeNormToScale5(quizSub.score, 100);
      }

      const practiceSubs = sortPracticeSubmissions(subs.filter(isPracticeSubmissionItem));
      const markedPractice = practiceSubs.filter(
        (s) =>
          String(s?.status || "").toUpperCase() === "MARKED" &&
          typeof s?.score === "number" &&
          Number.isFinite(s.score)
      );
      let practice: number | null = null;
      let practiceStatus: string | null = null;
      let practiceHasAttachments = false;
      if (practiceSubs.length > 0) {
        let hasRedo = false;
        let hasSubmittedUngraded = false;
        for (const pSub of practiceSubs) {
          const pStatus = String(pSub?.status || "").toUpperCase();
          const hasAtts =
            Array.isArray(pSub?.content?.attachments) && pSub.content.attachments.length > 0;
          const hasSubmittedTime = Boolean(String(pSub?.submittedAt || "").trim());
          if (hasAtts || hasSubmittedTime) {
            practiceHasAttachments = true;
          }
          const isSubmitted = (pSub?.submittedCount ?? 0) > 0 || hasSubmittedTime || hasAtts;
          if (pStatus === "REDO") hasRedo = true;
          else if (
            isLmsSubmittedStatus(pStatus) ||
            (pStatus === "IN_PROGRESS" && isSubmitted)
          ) {
            hasSubmittedUngraded = true;
          }
        }
        if (markedPractice.length > 0) {
          const avgRaw =
            markedPractice.reduce((acc, s) => acc + Number(s.score), 0) /
            markedPractice.length;
          practice = safeNormToScale5(avgRaw, 100);
          practiceStatus = "GRADED";
        } else if (hasRedo) {
          practiceStatus = "REDO_REQUESTED";
        } else if (hasSubmittedUngraded) {
          practiceStatus = "SUBMITTED_UNGRADED";
        } else {
          practiceStatus = "NOT_SUBMITTED";
        }
      }

      return { theory, practice, practiceStatus, practiceHasAttachments };
    };

    const parseSlotFinalDemoScores = (
      att: any
    ): { product: number | null; competency: number | null; note: string } => {
      if (!att || typeof att !== "object") {
        return { product: null, competency: null, note: "" };
      }
      const areas: any[] = Array.isArray(att.commentByAreas) ? att.commentByAreas : [];
      const rateGrades = areas
        .filter(
          (a) =>
            String(a?.type || "").toUpperCase() === "RATE" &&
            typeof a?.grade === "number" &&
            Number.isFinite(a.grade) &&
            a.grade > 0 &&
            a.grade <= 5
        )
        .map((a) => Number(a.grade));
      const competency =
        rateGrades.length > 0
          ? safeRound2Val(rateGrades.reduce((sum, g) => sum + g, 0) / rateGrades.length)
          : null;

      const contentAreas = areas
        .filter((a) => String(a?.type || "").toUpperCase() === "CONTENT" && a?.content)
        .map((a) => stripHtmlTagsClean(a.content))
        .filter(Boolean);
      const note = contentAreas.join(" | ") || stripHtmlTagsClean(att.comment || "");

      const parseExplicitDemoQuestionScore = (q: any): number | null => {
        if (!q || typeof q !== "object") return null;
        const rawVal = q.score ?? q.grade ?? q.point;
        if (
          rawVal === null ||
          rawVal === undefined ||
          typeof rawVal === "boolean" ||
          (typeof rawVal === "string" && rawVal.trim() === "")
        ) {
          return null;
        }
        const num = Number(rawVal);
        return Number.isFinite(num) && num >= 0 ? num : null;
      };

      let product: number | null = null;
      for (const area of areas) {
        if (Array.isArray(area?.demoQuestions) && area.demoQuestions.length > 0) {
          const validDemoScores = area.demoQuestions
            .map(parseExplicitDemoQuestionScore)
            .filter((n: number | null): n is number => n !== null);
          const hasPositive = validDemoScores.some((n: number) => n > 0);
          // S2-08 & R2-01: Distinguish ungraded/blank default fields from completed all-zero DEMO grading using DEMO/competency completion evidence (never general CONTENT notes)
          const isExplicitZeroDemo =
            validDemoScores.length > 0 &&
            validDemoScores.length === area.demoQuestions.length &&
            (competency !== null ||
              area?.isGraded === true ||
              area?.completed === true ||
              String(area?.status || "").toUpperCase() === "GRADED" ||
              String(area?.status || "").toUpperCase() === "MARKED" ||
              String(area?.status || "").toUpperCase() === "COMPLETED" ||
              /Điểm\s*Demo/i.test(String(area?.content || att?.comment || "")) ||
              area.demoQuestions.some(
                (q: any) =>
                  q?.isGraded === true ||
                  q?.result === true ||
                  q?.completed === true ||
                  String(q?.status || "").toUpperCase() === "GRADED" ||
                  String(q?.status || "").toUpperCase() === "MARKED" ||
                  String(q?.status || "").toUpperCase() === "COMPLETED"
              ));

          if (hasPositive || isExplicitZeroDemo) {
            const sumDemo = validDemoScores.reduce((s: number, n: number) => s + n, 0);
            product = normalizeStageScoreToScale5(sumDemo);
            break;
          }
        }
        if (
          String(area?.type || "").toUpperCase() === "DEMO" ||
          Boolean(area?.courseProcessDemoId)
        ) {
          const rawAreaGrade = area?.grade;
          const hasExplicitAreaGrade =
            typeof rawAreaGrade === "number" &&
            Number.isFinite(rawAreaGrade) &&
            (rawAreaGrade > 0 ||
              (rawAreaGrade === 0 &&
                (competency !== null ||
                  area?.isGraded === true ||
                  /Điểm\s*Demo/i.test(String(area?.content || att?.comment || "")))));
          const candidate =
            area?.checkpoint?.practiceScore ??
            area?.checkpoint?.checkpointScore ??
            (hasExplicitAreaGrade ? rawAreaGrade : null);
          const norm = normalizeStageScoreToScale5(candidate);
          if (norm !== null) {
            product = norm;
            break;
          }
        }
      }

      if (product === null) {
        const combinedText = [
          att.comment || "",
          ...areas.map((a) => String(a?.content || "")),
        ].join("\n");
        const demoMatch = combinedText.match(/Điểm\s*Demo\s*:\s*(\d+(?:[.,]\d+)?)/i);
        if (demoMatch) {
          product = normalizeStageScoreToScale5(demoMatch[1].replace(",", "."));
        }
      }

      return { product, competency, note };
    };

    // 5. Build canonical student roster across all sources
    interface CandidateStudentIdentity {
      studentId: string;
      studentUid?: string;
      crmStudentId?: string;
      fullName: string;
      isActive: boolean;
      fallbackRow?: StudentScoreRow;
    }

    const candidates: CandidateStudentIdentity[] = [];
    const seenStudentIds = new Set<string>();
    const seenCrmIds = new Set<string>();
    const seenNormNames = new Set<string>();
    const seenNormNamesWithoutCrm = new Set<string>();

    const resolveFallbackRowForCandidate = (
      cand: CandidateStudentIdentity
    ): StudentScoreRow | undefined => {
      if (cand.fallbackRow) return cand.fallbackRow;
      if (fallbackRowById.size === 0 && fallbackRowByNormName.size === 0) return undefined;
      const byId =
        fallbackRowById.get(cand.studentId) ||
        (cand.crmStudentId ? fallbackRowById.get(cand.crmStudentId) : undefined) ||
        (cand.studentUid ? fallbackRowById.get(cand.studentUid) : undefined);
      if (byId) return byId;
      const norm = normalizeStudentNameKey(cand.fullName);
      if (norm && fallbackNameCounts.get(norm) === 1) {
        return fallbackRowByNormName.get(norm);
      }
      return undefined;
    };

    const registerCandidate = (cand: CandidateStudentIdentity) => {
      const sidKey = normalizeLookupId(cand.studentId);
      if (!sidKey || seenStudentIds.has(sidKey)) return;
      seenStudentIds.add(sidKey);
      if (cand.crmStudentId) {
        seenCrmIds.add(normalizeLookupId(cand.crmStudentId));
      }
      const norm = normalizeStudentNameKey(cand.fullName);
      if (norm) {
        seenNormNames.add(norm);
        if (!cand.crmStudentId) {
          seenNormNamesWithoutCrm.add(norm);
        }
      }
      // S2-04: Always attach matching DOM fallbackRow regardless of which branch created the candidate!
      cand.fallbackRow = resolveFallbackRowForCandidate(cand);
      candidates.push(cand);
    };

    if (
      !isRobotics &&
      Array.isArray(submissionGql?.students) &&
      submissionGql.students.length > 0
    ) {
      const gqlList: any[] = submissionGql.students;
      const gqlNameCounts = new Map<string, number>();
      for (const gs of gqlList) {
        const norm = normalizeStudentNameKey(gs?.displayName || "");
        gqlNameCounts.set(norm, (gqlNameCounts.get(norm) || 0) + 1);
      }

      for (let idx = 0; idx < gqlList.length; idx++) {
        const gs = gqlList[idx];
        const crmId = String(gs?.id || "").trim();
        const studentUid = String(gs?.studentUid || gs?.id || "").trim();
        const rawDisplayName = String(gs?.displayName || `Học viên ${idx + 1}`).trim();
        const normDisplay = normalizeStudentNameKey(rawDisplayName);
        const crmKey = normalizeLookupId(crmId);
        const studentUidKey = normalizeLookupId(studentUid);
        const crmInfo = crmKey ? crmById.get(crmKey) : undefined;
        const normCrm = crmInfo ? normalizeStudentNameKey(crmInfo.fullName) : "";

        // 1. Direct ID match (case-insensitive for 24-hex ObjectIds)
        let matchedExisting =
          (studentUidKey ? existingById.get(studentUidKey) : undefined) ||
          (crmKey ? existingById.get(crmKey) : undefined);

        // 2. S2-05: Prefer verified CRM ID -> canonical fullName bridge OVER mutable displayName!
        if (!matchedExisting && crmInfo && normCrm) {
          if (
            existingNameCounts.get(normCrm) === 1 &&
            (crmNameCounts.get(normCrm) || 0) <= 1
          ) {
            const candidate = existingByNormName.get(normCrm);
            const candBound = getEffectiveBoundLmsId(candidate);
            if (
              candidate &&
              !seenStudentIds.has(normalizeLookupId(candidate.studentId)) &&
              (!candBound || candBound === crmKey || candBound === normalizeLookupId(crmInfo.id))
            ) {
              matchedExisting = candidate;
            }
          } else if (
            existingStudents.length > 0 &&
            ((existingNameCounts.get(normCrm) || 0) > 1 ||
              ((crmNameCounts.get(normCrm) || 0) > 1 &&
                (existingNameCounts.get(normCrm) || 0) >= 1))
          ) {
            throw new Error(
              `Xung đột định danh học viên: Có nhiều học viên trùng tên '${crmInfo.fullName}' trong danh sách lớp '${cleanClassCode}', không thể ánh xạ tự động.`
            );
          }
        }

        // 3. Only use mutable displayName when no verified CRM record exists (!crmInfo) and name is strictly unique
        if (
          !matchedExisting &&
          !crmInfo &&
          gqlNameCounts.get(normDisplay) === 1 &&
          existingNameCounts.get(normDisplay) === 1
        ) {
          const candidate = existingByNormName.get(normDisplay);
          if (candidate && !seenStudentIds.has(normalizeLookupId(candidate.studentId))) {
            matchedExisting = candidate;
          }
        }

        const fullName = (
          matchedExisting?.fullName ||
          crmInfo?.fullName ||
          rawDisplayName
        ).trim();
        const normSlug = normalizeStudentNameKey(fullName)
          .replace(/[^a-z0-9]+/g, "_")
          .replace(/^_+|_+$/g, "");
        const studentId =
          matchedExisting?.studentId ||
          studentUid ||
          crmId ||
          (normSlug ? `STU_${cleanClassId}_${normSlug.toUpperCase()}` : `STU_${cleanClassId}_${idx + 1}`);
        const isActive = crmInfo
          ? crmInfo.activeInClass
          : matchedExisting
          ? Boolean(matchedExisting.isActive)
          : true;

        registerCandidate({
          studentId,
          studentUid: studentUid || undefined,
          crmStudentId: crmId || crmInfo?.id || undefined,
          fullName,
          isActive,
        });
      }

      // S2-06: Append active/synced students present in GetClassById or existingStudents who were absent from submissionGql.students.
      // Never skip a distinct CRM ID merely because another pupil has the same normalized name!
      if (crmById.size > 0) {
        for (const crmInfo of crmById.values()) {
          const normCrm = normalizeStudentNameKey(crmInfo.fullName);
          const crmKey = normalizeLookupId(crmInfo.id);
          if (seenCrmIds.has(crmKey) || seenStudentIds.has(crmKey)) continue;
          if (
            (crmNameCounts.get(normCrm) || 0) <= 1 &&
            seenNormNamesWithoutCrm.has(normCrm)
          ) {
            const existingCand = candidates.find(
              (c) => !c.crmStudentId && normalizeStudentNameKey(c.fullName) === normCrm
            );
            if (existingCand) {
              existingCand.crmStudentId = crmInfo.id;
              seenCrmIds.add(crmKey);
            }
            continue;
          }
          const matchedById = existingById.get(crmKey);
          if (
            !matchedById &&
            existingStudents.length > 0 &&
            ((existingNameCounts.get(normCrm) || 0) > 1 ||
              ((crmNameCounts.get(normCrm) || 0) > 1 &&
                (existingNameCounts.get(normCrm) || 0) >= 1))
          ) {
            throw new Error(
              `Xung đột định danh học viên: Có nhiều học viên trùng tên '${crmInfo.fullName}' trong danh sách lớp '${cleanClassCode}', không thể ánh xạ tự động.`
            );
          }
          const nameCandidate =
            existingNameCounts.get(normCrm) === 1 && (crmNameCounts.get(normCrm) || 0) <= 1
              ? existingByNormName.get(normCrm)
              : undefined;
          const nameCandBound = getEffectiveBoundLmsId(nameCandidate);
          const matchedExisting =
            matchedById ||
            (nameCandidate && (!nameCandBound || nameCandBound === crmKey)
              ? nameCandidate
              : undefined);
          if (!crmInfo.activeInClass && !matchedExisting) continue;
          const studentId =
            matchedExisting && !seenStudentIds.has(normalizeLookupId(matchedExisting.studentId))
              ? matchedExisting.studentId
              : crmInfo.id;
          const isActive = crmInfo.activeInClass;
          registerCandidate({
            studentId,
            studentUid: studentId,
            crmStudentId: crmInfo.id,
            fullName: (matchedExisting?.fullName || crmInfo.fullName).trim(),
            isActive,
          });
        }
      }
      for (const st of existingStudents) {
        const normSt = normalizeStudentNameKey(st.fullName);
        const stKey = normalizeLookupId(st.studentId);
        const boundLmsKey = getEffectiveBoundLmsId(st);
        if (seenStudentIds.has(stKey)) continue;
        if (boundLmsKey && (seenCrmIds.has(boundLmsKey) || seenStudentIds.has(boundLmsKey))) continue;
        if (!boundLmsKey && existingNameCounts.get(normSt) === 1 && seenNormNames.has(normSt)) continue;
        const directCrm =
          (boundLmsKey ? crmById.get(boundLmsKey) : undefined) ||
          crmById.get(stKey);
        const byNameCrm =
          !directCrm &&
          !boundLmsKey &&
          existingNameCounts.get(normSt) === 1 &&
          (crmNameCounts.get(normSt) || 0) === 1
            ? crmByNormName.get(normSt)
            : undefined;
        const crmInfo =
          (directCrm && !seenCrmIds.has(normalizeLookupId(directCrm.id)) ? directCrm : undefined) ||
          (byNameCrm && !seenCrmIds.has(normalizeLookupId(byNameCrm.id)) ? byNameCrm : undefined);
        registerCandidate({
          studentId: st.studentId,
          studentUid: st.studentId,
          crmStudentId: crmInfo?.id,
          fullName: st.fullName.trim(),
          isActive: crmInfo ? crmInfo.activeInClass : Boolean(st.isActive),
        });
      }
    } else if (crmById.size > 0) {
      // Robotics classes or classes with GetClassById roster
      for (const crmInfo of crmById.values()) {
        const crmKey = normalizeLookupId(crmInfo.id);
        const normCrm = normalizeStudentNameKey(crmInfo.fullName);
        const matchedById = existingById.get(crmKey);
        if (
          !matchedById &&
          existingStudents.length > 0 &&
          ((existingNameCounts.get(normCrm) || 0) > 1 ||
            ((crmNameCounts.get(normCrm) || 0) > 1 &&
              (existingNameCounts.get(normCrm) || 0) >= 1))
        ) {
          throw new Error(
            `Xung đột định danh học viên: Có nhiều học viên trùng tên '${crmInfo.fullName}' trong danh sách lớp '${cleanClassCode}', không thể ánh xạ tự động.`
          );
        }
        const nameCandidate =
          existingNameCounts.get(normCrm) === 1 && (crmNameCounts.get(normCrm) || 0) <= 1
            ? existingByNormName.get(normCrm)
            : undefined;
        const nameCandBound = getEffectiveBoundLmsId(nameCandidate);
        const matchedExisting =
          matchedById ||
          (nameCandidate && (!nameCandBound || nameCandBound === crmKey)
            ? nameCandidate
            : undefined);
        const studentId =
          matchedExisting && !seenStudentIds.has(normalizeLookupId(matchedExisting.studentId))
            ? matchedExisting.studentId
            : crmInfo.id;
        const isActive = crmInfo.activeInClass;
        registerCandidate({
          studentId,
          studentUid: studentId,
          crmStudentId: crmInfo.id,
          fullName: (matchedExisting?.fullName || crmInfo.fullName).trim(),
          isActive,
        });
      }
      for (const st of existingStudents) {
        const normSt = normalizeStudentNameKey(st.fullName);
        const stKey = normalizeLookupId(st.studentId);
        const boundLmsKey = getEffectiveBoundLmsId(st);
        if (seenStudentIds.has(stKey)) continue;
        if (boundLmsKey && (seenCrmIds.has(boundLmsKey) || seenStudentIds.has(boundLmsKey))) continue;
        if (!boundLmsKey && existingNameCounts.get(normSt) === 1 && seenNormNames.has(normSt)) continue;
        registerCandidate({
          studentId: st.studentId,
          studentUid: st.studentId,
          fullName: st.fullName.trim(),
          isActive: Boolean(st.isActive),
        });
      }
    } else if (
      !isRobotics &&
      params.fallbackMatrix &&
      Array.isArray(params.fallbackMatrix.rows) &&
      params.fallbackMatrix.rows.length > 0
    ) {
      for (const row of params.fallbackMatrix.rows) {
        const norm = normalizeStudentNameKey(row.fullName);
        const crmInfo =
          crmById.get(normalizeLookupId(row.studentId)) ||
          (row.studentUid ? crmById.get(normalizeLookupId(row.studentUid)) : undefined) ||
          (crmNameCounts.get(norm) === 1 ? crmByNormName.get(norm) : undefined);
        registerCandidate({
          studentId: row.studentId,
          studentUid: row.studentUid || row.studentId,
          crmStudentId: crmInfo?.id,
          fullName: row.fullName.trim(),
          isActive: row.isActive,
          fallbackRow: row,
        });
      }
    } else if (!isRobotics && existingStudents.length > 0) {
      // S2-01: Never manufacture a Robotics roster from existingStudents alone when GetClassById failed or is missing!
      for (const st of existingStudents) {
        registerCandidate({
          studentId: st.studentId,
          studentUid: st.studentId,
          fullName: st.fullName.trim(),
          isActive: Boolean(st.isActive),
        });
      }
    }

    // 6. Map Session 14 Evaluations by studentId and normalized slug/name
    const evalByStudentId = new Map<string, SpckSession14EvaluationRecord>();
    const evalByNormName = new Map<string, SpckSession14EvaluationRecord>();
    for (const ev of session14Evals) {
      const sid = String(ev?.studentId || "").trim();
      if (!sid) continue;
      evalByStudentId.set(sid, ev);
      const matchedSt = rawExistingById.get(sid);
      if (matchedSt) {
        evalByNormName.set(normalizeStudentNameKey(matchedSt.fullName), ev);
      }
    }

    const findSession14EvalForStudent = (
      cand: CandidateStudentIdentity
    ): SpckSession14EvaluationRecord | undefined => {
      const direct =
        evalByStudentId.get(cand.studentId) ||
        (cand.crmStudentId ? evalByStudentId.get(cand.crmStudentId) : undefined) ||
        (cand.studentUid ? evalByStudentId.get(cand.studentUid) : undefined);
      if (direct) return direct;

      const normName = normalizeStudentNameKey(cand.fullName);
      if (normName && evalByNormName.has(normName)) {
        return evalByNormName.get(normName);
      }

      const expectedSlugId = `STU_${cleanClassId}_${normName
        .replace(/[^a-z0-9]+/g, "_")
        .replace(/^_+|_+$/g, "")
        .toUpperCase()}`;
      return evalByStudentId.get(expectedSlugId);
    };

    const cp1SessionNum = isRobotics ? 4 : 5;
    const cp2SessionNum = isRobotics ? 8 : 9;
    const cpManualByStudentStage = new Map<
      string,
      {
        userEditedTheory: boolean;
        userEditedPractice: boolean;
        theoryScore: number | null;
        practiceScore: number | null;
      }
    >();
    try {
      const fbRows = Array.isArray(params.checkpointFeedbacks)
        ? params.checkpointFeedbacks
        : typeof sessionFeedbackRepo !== "undefined" &&
            sessionFeedbackRepo &&
            typeof sessionFeedbackRepo.findByClass === "function"
          ? sessionFeedbackRepo.findByClass(cleanClassId)
          : [];
      for (const fb of fbRows) {
        const sMatch = String(fb?.sessionId || "").match(/(?:^|[_-])SESS(?:ION)?[_-]?0*(\d+)$/i);
        const sNum = sMatch ? Number(sMatch[1]) : 0;
        const cpStageNum = sNum === cp1SessionNum ? 1 : sNum === cp2SessionNum ? 2 : 0;
        if (!cpStageNum) continue;
        const parsedCp = safeParseCpDataSc(fb?.checkpointDataJson);
        if (!parsedCp || (!parsedCp.userEditedTheory && !parsedCp.userEditedPractice)) continue;
        const sid = String(fb?.studentId || "").trim();
        if (!sid) continue;
        cpManualByStudentStage.set(`${cpStageNum}:${sid}`, {
          userEditedTheory: Boolean(parsedCp.userEditedTheory),
          userEditedPractice: Boolean(parsedCp.userEditedPractice),
          theoryScore: parsedCp.theoryScore ?? null,
          practiceScore: parsedCp.practiceScore ?? null,
        });
      }
    } catch {}

    const findManualCheckpointForStudent = (
      cpStageNum: 1 | 2,
      cand: CandidateStudentIdentity
    ) => {
      const normName = normalizeStudentNameKey(cand.fullName);
      const expectedSlugId = `STU_${cleanClassId}_${normName
        .replace(/[^a-z0-9]+/g, "_")
        .replace(/^_+|_+$/g, "")
        .toUpperCase()}`;
      return (
        cpManualByStudentStage.get(`${cpStageNum}:${cand.studentId}`) ||
        (cand.crmStudentId
          ? cpManualByStudentStage.get(`${cpStageNum}:${cand.crmStudentId}`)
          : undefined) ||
        (cand.studentUid
          ? cpManualByStudentStage.get(`${cpStageNum}:${cand.studentUid}`)
          : undefined) ||
        cpManualByStudentStage.get(`${cpStageNum}:${expectedSlugId}`)
      );
    };

    // 7. Build each student's snapshot item
    const students: StudentReportCardSnapshotItem[] = candidates.map((cand) => {
      const btvnScores: Record<number, StudentBtvnSessionRaw> = {};

      if (!isRobotics && btvnSessions.length > 0) {
        for (const sess of btvnSessions) {
          const sNum = sess.sessionNumber;
          if (allSubmissions.length > 0 && sess.lessonId && cand.studentUid) {
            const stuSubs = allSubmissions.filter(
              (s) =>
                String(s?.lessonId || "") === sess.lessonId &&
                String(s?.studentUid || "") === cand.studentUid
            );
            const quizSub = stuSubs.find(
              (s) =>
                s?.category === "QUIZ" ||
                s?.type === "QUIZ" ||
                s?.submissionType === "QUIZ"
            );
            const practiceSubs = sortPracticeSubmissions(
              stuSubs.filter(isPracticeSubmissionItem)
            );

            const theoryRaw =
              quizSub &&
              (String(quizSub.status || "").toUpperCase() === "MARKED" ||
                (isLmsSubmittedStatus(quizSub.status) &&
                  (quizSub.submittedCount ?? 0) > 0)) &&
              typeof quizSub.score === "number" &&
              Number.isFinite(quizSub.score)
                ? safeRound2Val(quizSub.score)
                : null;

            let practiceTask1Raw: number | null = null;
            let practiceTask2Raw: number | null = null;
            const markedPracticeScores: number[] = [];
            const practiceNotes: string[] = [];

            for (let pIdx = 0; pIdx < practiceSubs.length; pIdx++) {
              const pSub = practiceSubs[pIdx];
              const pStatus = String(pSub?.status || "").toUpperCase();
              const pCat = String(pSub?.category || "").toUpperCase();
              if (
                pStatus === "MARKED" &&
                typeof pSub?.score === "number" &&
                Number.isFinite(pSub.score)
              ) {
                const sc = safeRound2Val(pSub.score);
                markedPracticeScores.push(sc);
                if (pCat === "PRACTICE_TASK2" || (pIdx === 1 && practiceTask2Raw === null)) {
                  practiceTask2Raw = sc;
                } else if (practiceTask1Raw === null) {
                  practiceTask1Raw = sc;
                }
              }
              if (pSub?.note && String(pSub.note).trim()) {
                practiceNotes.push(stripHtmlTagsClean(pSub.note));
              }
            }

            const practiceRaw =
              markedPracticeScores.length > 0
                ? safeRound2Val(
                    markedPracticeScores.reduce((acc, v) => acc + v, 0) /
                      markedPracticeScores.length
                  )
                : null;

            btvnScores[sNum] = {
              sessionNumber: sNum,
              theoryRaw,
              theoryMax: sess.maxTheoryScore || 100,
              theoryNote: stripHtmlTagsClean(quizSub?.note || ""),
              practiceRaw,
              practiceMax: sess.maxPracticeScore || 100,
              practiceTask1Raw,
              practiceTask2Raw,
              practiceNote: practiceNotes.join(" | "),
            };
          } else if (cand.fallbackRow) {
            const cell =
              (sess.lessonId ? cand.fallbackRow.cells[sess.lessonId] : undefined) ||
              Object.values(cand.fallbackRow.cells).find((c) => c.sessionNumber === sNum);
            const theoryRaw =
              cell && typeof cell.quizScore === "number" && Number.isFinite(cell.quizScore)
                ? safeRound2Val(cell.quizScore)
                : null;
            const practiceRaw =
              cell &&
              cell.status === "GRADED" &&
              typeof cell.score === "number" &&
              Number.isFinite(cell.score)
                ? safeRound2Val(cell.score)
                : null;

            btvnScores[sNum] = {
              sessionNumber: sNum,
              theoryRaw,
              theoryMax: cell?.maxScore || 100,
              theoryNote: "",
              practiceRaw,
              practiceMax: cell?.maxScore || 100,
              practiceTask1Raw:
                typeof cell?.practiceTask1Score === "number"
                  ? cell.practiceTask1Score
                  : practiceRaw,
              practiceTask2Raw:
                typeof cell?.practiceTask2Score === "number"
                  ? cell.practiceTask2Score
                  : null,
              practiceNote: stripHtmlTagsClean(cell?.teacherNote || ""),
            };
          }
        }
      }

      // Stage scores: CP1, CP2, Final DEMO
      const idsForSlotLookup = [
        cand.crmStudentId || "",
        cand.studentId || "",
        cand.studentUid || "",
      ].filter(Boolean);
      const normFullName = normalizeStudentNameKey(cand.fullName);

      const cp1Att = findAttendanceForStudent(cp1Slot, idsForSlotLookup, normFullName);
      const cp1SlotParsed = parseSlotCheckpointScores(cp1Att);
      const cp1Fallback =
        !isRobotics && cand.studentUid
          ? parseFallbackCheckpointFromSubmissions(cp1FallbackLessonId, cand.studentUid)
          : {
              theory: null,
              practice: null,
              practiceStatus: null,
              practiceHasAttachments: false,
            };
      const cp1Manual = findManualCheckpointForStudent(1, cand);
      const cp1Reconciled = safeReconcileCpScoresSc({
        slotTheory: cp1SlotParsed.theory,
        slotPractice: cp1SlotParsed.practice,
        subTheory: cp1Fallback.theory,
        subPractice: cp1Fallback.practice,
        subPracticeStatus: cp1Fallback.practiceStatus,
        subPracticeHasAttachments: cp1Fallback.practiceHasAttachments,
        manualTheory: cp1Manual?.theoryScore ?? null,
        manualPractice: cp1Manual?.practiceScore ?? null,
        userEditedTheory: Boolean(cp1Manual?.userEditedTheory),
        userEditedPractice: Boolean(cp1Manual?.userEditedPractice),
      });

      const cp2Att = findAttendanceForStudent(cp2Slot, idsForSlotLookup, normFullName);
      const cp2SlotParsed = parseSlotCheckpointScores(cp2Att);
      const cp2Fallback =
        !isRobotics && cand.studentUid
          ? parseFallbackCheckpointFromSubmissions(cp2FallbackLessonId, cand.studentUid)
          : {
              theory: null,
              practice: null,
              practiceStatus: null,
              practiceHasAttachments: false,
            };
      const cp2Manual = findManualCheckpointForStudent(2, cand);
      const cp2Reconciled = safeReconcileCpScoresSc({
        slotTheory: cp2SlotParsed.theory,
        slotPractice: cp2SlotParsed.practice,
        subTheory: cp2Fallback.theory,
        subPractice: cp2Fallback.practice,
        subPracticeStatus: cp2Fallback.practiceStatus,
        subPracticeHasAttachments: cp2Fallback.practiceHasAttachments,
        manualTheory: cp2Manual?.theoryScore ?? null,
        manualPractice: cp2Manual?.practiceScore ?? null,
        userEditedTheory: Boolean(cp2Manual?.userEditedTheory),
        userEditedPractice: Boolean(cp2Manual?.userEditedPractice),
      });

      const finalAtt = findAttendanceForStudent(finalSlot, idsForSlotLookup, normFullName);
      const finalSlotParsed = parseSlotFinalDemoScores(finalAtt);
      const s14Eval = findSession14EvalForStudent(cand);

      let finalProduct = finalSlotParsed.product;
      let finalCompetency = finalSlotParsed.competency;
      let finalNote = finalSlotParsed.note;

      if (s14Eval) {
        const hasEvaluatedS14 =
          (typeof s14Eval.demoTotalScore === "number" && s14Eval.demoTotalScore > 0) ||
          s14Eval.status === "APPROVED" ||
          s14Eval.status === "VERIFIED" ||
          Boolean(String(s14Eval.learnedFromMindx || "").trim());

        if (
          hasEvaluatedS14 &&
          typeof s14Eval.demoTotalScore === "number" &&
          Number.isFinite(s14Eval.demoTotalScore) &&
          s14Eval.demoTotalScore >= 0
        ) {
          finalProduct = safeRound2Val(Math.max(0, Math.min(5, s14Eval.demoTotalScore)));
        }
        if (
          hasEvaluatedS14 &&
          typeof s14Eval.competencyTotalScore === "number" &&
          Number.isFinite(s14Eval.competencyTotalScore) &&
          s14Eval.competencyTotalScore > 0
        ) {
          finalCompetency = safeRound2Val(
            Math.max(0, Math.min(5, s14Eval.competencyTotalScore))
          );
        }
        if (!finalNote && s14Eval.learnedFromMindx) {
          finalNote = stripHtmlTagsClean(s14Eval.learnedFromMindx);
        }
      }

      const stageScores: StudentStageRawScores = {
        cp1Theory: cp1Reconciled.theoryScore,
        cp1Practice: cp1Reconciled.practiceScore,
        cp1Competency: cp1SlotParsed.competency,
        cp1Note: cp1SlotParsed.note,
        cp2Theory: cp2Reconciled.theoryScore,
        cp2Practice: cp2Reconciled.practiceScore,
        cp2Competency: cp2SlotParsed.competency,
        cp2Note: cp2SlotParsed.note,
        finalProduct,
        finalCompetency,
        finalNote,
      };

      return {
        studentId: cand.studentId,
        studentUid: cand.studentUid,
        ...(cand.crmStudentId ? { crmStudentId: cand.crmStudentId } : {}),
        fullName: cand.fullName,
        isActive: cand.isActive,
        btvnScores,
        stageScores,
      };
    });

    return {
      classId: cleanClassId,
      classCode: cleanClassCode,
      lmsClassId: params.lmsClassId || (classByIdGql?.id ? String(classByIdGql.id).trim() : undefined),
      isRobotics,
      btvnSessions,
      students,
      scrapedAt,
    };
  }

  /**
   * Fallback DOM scraper for the CSS Grid layout inside #tabpanel-3 on MindX LMS.
   * Supports multi-page traversal when pagination controls are present.
   */
  private static async scrapeFromDomGrid(
    context: Locator,
    classId: string,
    studentByNameMap: Map<string, StudentRecord>,
    existingNameCounts: Map<string, number>,
    normalizeName: (s: string) => string,
    expectedMinActiveStudents = 0
  ): Promise<{ columns: ScoreColumnInfo[]; rows: StudentScoreRow[] }> {
    const columns: ScoreColumnInfo[] = [];
    const rows: StudentScoreRow[] = [];
    const usedStudentIds = new Set<string>();

    // Ensure maximum rows per page is selected if pagination dropdown exists
    const pageSizeSelect = context
      .locator('.MuiTablePagination-select, select[aria-label*="rows per page" i]')
      .first();
    if ((await pageSizeSelect.count().catch(() => 0)) > 0) {
      await pageSizeSelect.click({ force: true }).catch(() => {});
      const opt100 = context.page?.().locator('li[role="option"]:has-text("100"), .ant-select-item-option:has-text("100")').first();
      if (opt100 && (await opt100.count().catch(() => 0)) > 0) {
        await opt100.click({ force: true }).catch(() => {});
      }
    }

    // Read expected total rows from pagination label if present (e.g., "1-7 trong 7" or "1–20 of 25")
    let expectedPaginationTotal = 0;
    const paginationLabel = context
      .locator('.MuiTablePagination-displayedRows, .ant-pagination-total-text')
      .first();
    if ((await paginationLabel.count().catch(() => 0)) > 0) {
      const labelText = (await paginationLabel.innerText().catch(() => "")).trim();
      const totalMatch = labelText.match(/(?:trong|of|\/)\s*(\d+)/i);
      if (totalMatch) {
        expectedPaginationTotal = parseInt(totalMatch[1], 10);
      }
    }

    // Scroll horizontally across the grid container first so all column headers/cells mount in DOM
    await context
      .evaluate?.((el: HTMLElement) => {
        const scrollables = Array.from(el.querySelectorAll<HTMLElement>("*")).filter(
          (node) => node.scrollWidth > node.clientWidth + 20
        );
        for (const sc of scrollables) {
          sc.scrollLeft = sc.scrollWidth;
          sc.scrollLeft = 0;
        }
      })
      .catch(() => {});

    const headerItems = context.locator('div:has(> div:has-text("Homework")) > div');
    const headerCount = await headerItems.count().catch(() => 0);

    for (let c = 1; c < headerCount; c++) {
      const rawTitle = (await headerItems.nth(c).innerText().catch(() => "")).replace(/\s+/g, " ").trim();
      const numMatch = rawTitle.match(/(\d+)/);
      const sessionNumber = numMatch ? parseInt(numMatch[1], 10) : c;
      columns.push({
        colIndex: c,
        columnId: `HW_${String(sessionNumber).padStart(2, "0")}_C${c}`,
        title: rawTitle || `Buổi ${sessionNumber}`,
        sessionNumber,
      });
    }

    let hasNextPage = true;
    let pageNum = 1;
    let globalRowIdx = 0;
    const maxPages = 50;

    while (hasNextPage && pageNum <= maxPages) {
      const rowItems = context.locator('div:has(> div > svg[data-testid="ExpandMoreIcon"])');
      const rowCount = await rowItems.count().catch(() => 0);
      if (pageNum > 1 && rowCount === 0) {
        throw new Error(
          `Phân trang bảng điểm DOM của lớp ${classId} bị trống tại trang ${pageNum} khi chuyển trang, chưa thu thập đủ toàn bộ học viên.`
        );
      }
      let firstRowNameOnPage = "";

      for (let r = 0; r < rowCount; r++) {
        const rowContainer = rowItems.nth(r).locator("..").locator("..");
        const childDivs = rowContainer.locator("> div");
        const divCount = await childDivs.count().catch(() => 0);
        if (divCount === 0) continue;

        if (divCount - 1 < columns.length) {
          throw new Error(
            `Dòng học viên thứ ${globalRowIdx + 1} trên DOM thiếu cột bài tập (${divCount - 1}/${columns.length} cột).`
          );
        }

        globalRowIdx++;
        const fullName =
          (await childDivs.nth(0).innerText().catch(() => "")).trim() ||
          `Học viên ${globalRowIdx}`;
        if (!firstRowNameOnPage) {
          firstRowNameOnPage = fullName;
        }
        const normName = normalizeName(fullName);

        let matchedStudent: StudentRecord | undefined;
        if (existingNameCounts.get(normName) === 1) {
          const candidate = studentByNameMap.get(normName);
          if (candidate && !usedStudentIds.has(candidate.studentId)) {
            matchedStudent = candidate;
          }
        }

        if (existingNameCounts.size > 0 && !matchedStudent) {
          throw new Error(
            `Dữ liệu bảng điểm DOM không khớp hoặc mơ hồ với danh sách lớp '${classId}': Không thể xác thực định danh duy nhất cho học viên '${fullName}'.`
          );
        }

        const normSlug = normName.replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
        const fallbackId = normSlug
          ? `STU_${classId}_${normSlug.toUpperCase()}`
          : `STU_${classId}_${globalRowIdx}`;
        const studentId = matchedStudent?.studentId || fallbackId;

        if (usedStudentIds.has(studentId)) {
          throw new Error(
            `Phát hiện dòng học viên trùng lặp hoặc phân trang DOM bị kẹt tại trang ${pageNum} cho học viên '${fullName}' (${studentId}).`
          );
        }
        usedStudentIds.add(studentId);
        const isActive = matchedStudent ? Boolean(matchedStudent.isActive) : true;

        const cells: Record<string, StudentScoreCell> = {};
        let gradedSum = 0;
        let gradedCount = 0;
        let quizSum = 0;
        let quizCount = 0;
        let submittedUngradedCount = 0;
        let notSubmittedCount = 0;
        let redoCount = 0;

        for (const col of columns) {
          if (col.colIndex >= divCount) continue;
          const rawText = (await childDivs.nth(col.colIndex).innerText().catch(() => ""))
            .replace(/\s+/g, " ")
            .trim();
          const parsed = this.parseScoreCell(rawText, col.columnId, col.sessionNumber);
          cells[col.columnId] = parsed;

          if (typeof parsed.quizScore === "number" && !Number.isNaN(parsed.quizScore)) {
            quizSum += parsed.quizScore;
            quizCount++;
          }

          if (parsed.status === "GRADED" && typeof parsed.score === "number") {
            gradedSum += parsed.score;
            gradedCount++;
          } else if (parsed.status === "SUBMITTED_UNGRADED") {
            submittedUngradedCount++;
          } else if (parsed.status === "REDO_REQUESTED") {
            redoCount++;
          } else {
            notSubmittedCount++;
          }
        }

        const averageScore =
          gradedCount > 0 ? Math.round((gradedSum / gradedCount) * 10) / 10 : null;
        const averageQuizScore =
          quizCount > 0 ? Math.round((quizSum / quizCount) * 10) / 10 : null;
        rows.push({
          studentId,
          fullName: matchedStudent?.fullName || fullName,
          isActive,
          cells,
          averageScore,
          averageQuizScore,
          gradedCount,
          submittedUngradedCount,
          notSubmittedCount,
          redoCount,
        });
      }

      const nextBtn = context
        .locator(
          'button[aria-label*="next page" i], .MuiTablePagination-actions button:last-child, .ant-pagination-next:not(.ant-pagination-disabled)'
        )
        .first();
      const hasNext = (await nextBtn.count().catch(() => 0)) > 0;
      const isVisible = hasNext && (await nextBtn.isVisible().catch(() => false));
      const isEnabled = hasNext && (await nextBtn.isEnabled().catch(() => false));
      const isAriaDisabled =
        hasNext &&
        ((await nextBtn.getAttribute("aria-disabled").catch(() => null)) === "true");

      if (isVisible && isEnabled && !isAriaDisabled) {
        await nextBtn.click({ force: true }).catch(() => {});
        if (firstRowNameOnPage) {
          for (let waitStep = 0; waitStep < 100; waitStep++) {
            const nextRowItems = context.locator(
              'div:has(> div > svg[data-testid="ExpandMoreIcon"])'
            );
            const nextCount = await nextRowItems.count().catch(() => 0);
            if (nextCount > 0) {
              const nextFirstDivs = nextRowItems
                .nth(0)
                .locator("..")
                .locator("..")
                .locator("> div");
              const nextFirstName = (
                (await nextFirstDivs.nth(0).innerText().catch(() => "")) || ""
              ).trim();
              if (nextFirstName && nextFirstName !== firstRowNameOnPage) {
                break;
              }
            }
            await new Promise((resolve) => setTimeout(resolve, 15));
          }
        }
        pageNum++;
      } else {
        hasNextPage = false;
      }
    }

    if (hasNextPage) {
      throw new Error(
        `Phân trang bảng điểm DOM của lớp ${classId} vượt quá giới hạn an toàn (${maxPages} trang), chưa thu thập đủ toàn bộ học viên.`
      );
    }

    if (expectedPaginationTotal > 0 && rows.length !== expectedPaginationTotal) {
      throw new Error(
        `Cào bảng điểm DOM chưa đủ tổng số học viên trên phân trang (${rows.length}/${expectedPaginationTotal}).`
      );
    }

    const minExpectedRosterRows = Math.max(expectedMinActiveStudents, studentByNameMap.size);
    if (minExpectedRosterRows > 0 && rows.length < minExpectedRosterRows) {
      throw new Error(
        `Cào bảng điểm DOM trả về ít học viên (${rows.length}) hơn danh sách học viên của lớp (${minExpectedRosterRows}).`
      );
    }

    return { columns, rows };
  }

  /**
   * Parses raw cell text from MindX LMS Submission table into one of 4 strict states:
   * GRADED (including 0/100), SUBMITTED_UNGRADED, NOT_SUBMITTED, REDO_REQUESTED.
   * Strictly separates submission ratio (e.g. (0/1), (1/1)) from score (e.g. 0/100, (0/100)),
   * and throws if a cell is marked GRADED without a valid numeric score.
   */
  public static parseScoreCell(
    rawText: string,
    columnId: string,
    sessionNumber: number
  ): StudentScoreCell {
    const rawClean = rawText.replace(/\s+/g, " ").trim();

    // Extract optional Quiz score (e.g. "Quiz: 90/100" or "(Quiz: 85)") so it never pollutes practice score
    let quizScore: number | null | undefined = undefined;
    const quizRegex = /\(?\bquiz\s*[:\-]?\s*(\d+(?:\.\d+)?)\s*(?:\/\s*(?:100|10))?\s*\)?/i;
    const quizMatch = rawClean.match(quizRegex);
    if (quizMatch) {
      quizScore = parseFloat(quizMatch[1]);
    } else if (/\bquiz\b/i.test(rawClean)) {
      const lowerRaw = rawClean.toLowerCase();
      if (
        lowerRaw.includes("đã chấm") ||
        lowerRaw.includes("marked") ||
        lowerRaw.includes("graded")
      ) {
        throw new Error(
          `Dữ liệu điểm Quiz không hợp lệ: Ô điểm '${rawClean}' có trạng thái Quiz Đã chấm nhưng thiếu điểm số cụ thể.`
        );
      }
    }

    const clean = quizMatch
      ? rawClean.replace(quizRegex, " ").replace(/\s+/g, " ").trim()
      : rawClean;
    const lower = clean.toLowerCase();
    const hasQuizTask = quizScore !== undefined || /\bquiz\b/i.test(rawClean);

    // 1a. EMPTY_CELL (empty string, dash placeholder, or Quiz-only cell with blank practice part)
    if (!clean || clean === "-" || clean === "--" || clean === "—" || clean === "–") {
      return {
        columnId,
        sessionNumber,
        status: "NOT_SUBMITTED",
        score: null,
        ...(quizScore !== undefined ? { quizScore } : {}),
        ...(hasQuizTask ? { hasQuizTask: true } : {}),
        observationKind: "EMPTY_CELL",
        maxScore: 100,
        rawText: rawClean,
      };
    }

    // 1b. EXPLICIT_NOT_SUBMITTED
    if (
      (lower.includes("chưa nộp") && !lower.includes("chưa nộp lại")) ||
      lower.includes("not submitted") ||
      lower.includes("no submission") ||
      lower.includes("unsubmitted")
    ) {
      return {
        columnId,
        sessionNumber,
        status: "NOT_SUBMITTED",
        score: null,
        ...(quizScore !== undefined ? { quizScore } : {}),
        ...(hasQuizTask ? { hasQuizTask: true } : {}),
        observationKind: "EXPLICIT_NOT_SUBMITTED",
        maxScore: 100,
        rawText: rawClean,
      };
    }

    // 2. REDO_REQUESTED
    if (
      lower.includes("làm lại") ||
      lower.includes("redo") ||
      lower.includes("chưa nộp lại") ||
      /(?:yêu cầu|cần|đề nghị)[^.\n]*nộp lại/.test(lower) ||
      lower.includes("not resubmitted") ||
      lower.includes("not re-submitted") ||
      lower.includes("not re_submitted") ||
      (/\bre[-_]?submit\b/.test(lower) && !/\bre[-_]?submitted\b/.test(lower))
    ) {
      return {
        columnId,
        sessionNumber,
        status: "REDO_REQUESTED",
        score: null,
        ...(quizScore !== undefined ? { quizScore } : {}),
        ...(hasQuizTask ? { hasQuizTask: true } : {}),
        observationKind: "EXPLICIT_STATUS",
        maxScore: 100,
        rawText: rawClean,
      };
    }

    // Extract submission count ratio only when denominator is 1..9 (e.g. (0/1), (1/1)), NEVER (0/100)
    const submissionRatioMatch = clean.match(/\((\d+)\s*\/\s*([1-9])\)/);
    const gradedRatioText = submissionRatioMatch
      ? `${submissionRatioMatch[1]}/${submissionRatioMatch[2]}`
      : undefined;
    const textWithoutSubmissionRatio = clean.replace(/\(\d+\s*\/\s*[1-9]\)/g, " ");

    // 3. SUBMITTED_UNGRADED (explicit "chưa chấm" / "ungraded" / "đã nộp" / "submitted" / "resubmitted" / "nộp lại" or submission ratio (0/1))
    if (
      lower.includes("chưa chấm") ||
      lower.includes("ungraded") ||
      lower.includes("not marked") ||
      lower.includes("unmarked") ||
      lower.includes("đã nộp") ||
      /\bsubmitted\b/.test(lower) ||
      /\bre[-_]?submitted\b/.test(lower) ||
      lower.includes("nộp lại") ||
      (submissionRatioMatch &&
        parseInt(submissionRatioMatch[1], 10) === 0 &&
        parseInt(submissionRatioMatch[2], 10) > 0 &&
        !lower.includes("đã chấm") &&
        !lower.includes("marked") &&
        !lower.includes("graded"))
    ) {
      return {
        columnId,
        sessionNumber,
        status: "SUBMITTED_UNGRADED",
        score: null,
        ...(quizScore !== undefined ? { quizScore } : {}),
        ...(hasQuizTask ? { hasQuizTask: true } : {}),
        observationKind: "EXPLICIT_STATUS",
        maxScore: 100,
        gradedCountText: gradedRatioText,
        rawText: rawClean,
      };
    }

    // 4. GRADED with explicit score fraction X/100 or (X/100)
    const scoreFractionMatch = textWithoutSubmissionRatio.match(
      /\(?\b(\d+(?:\.\d+)?)\s*\/\s*(100|10)\b\)?/
    );
    if (scoreFractionMatch) {
      return {
        columnId,
        sessionNumber,
        status: "GRADED",
        score: parseFloat(scoreFractionMatch[1]),
        ...(quizScore !== undefined ? { quizScore } : {}),
        ...(hasQuizTask ? { hasQuizTask: true } : {}),
        observationKind: "EXPLICIT_STATUS",
        maxScore: parseFloat(scoreFractionMatch[2]),
        gradedCountText: gradedRatioText,
        rawText: rawClean,
      };
    }

    // 5. Explicitly says "Đã chấm" / "Marked" / "Graded" or ratio (1/1)
    if (
      lower.includes("đã chấm") ||
      lower.includes("marked") ||
      lower.includes("graded") ||
      (submissionRatioMatch && parseInt(submissionRatioMatch[1], 10) > 0)
    ) {
      const standaloneScore = textWithoutSubmissionRatio.match(/\b(\d{1,3}(?:\.\d+)?)\b/);
      if (!standaloneScore) {
        throw new Error(
          `Dữ liệu điểm không hợp lệ: Ô điểm '${rawClean}' có trạng thái Đã chấm nhưng thiếu điểm số cụ thể.`
        );
      }
      return {
        columnId,
        sessionNumber,
        status: "GRADED",
        score: parseFloat(standaloneScore[1]),
        ...(quizScore !== undefined ? { quizScore } : {}),
        ...(hasQuizTask ? { hasQuizTask: true } : {}),
        observationKind: "EXPLICIT_STATUS",
        maxScore: 100,
        gradedCountText: gradedRatioText,
        rawText: rawClean,
      };
    }

    // 6. UNRECOGNIZED_TEXT (e.g. "Đang tải…", "Loading...", transient UI text):
    // NEVER classify unrecognized DOM strings as SUBMITTED_UNGRADED!
    return {
      columnId,
      sessionNumber,
      status: "NOT_SUBMITTED",
      score: null,
      ...(quizScore !== undefined ? { quizScore } : {}),
      ...(hasQuizTask ? { hasQuizTask: true } : {}),
      observationKind: "UNRECOGNIZED_TEXT",
      maxScore: 100,
      rawText: rawClean,
    };
  }
}
