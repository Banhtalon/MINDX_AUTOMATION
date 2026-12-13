import {
  homeworkSubmissionRepo,
  studentRepo,
  scoreMatrixRepo,
  jobLogRepo,
  computeLmsAttachmentsFingerprint,
  hasVerifiableLmsVersionMeta,
  isResubmissionStatusTransition,
  normalizeLmsAttachmentsFingerprint,
  normalizeLmsSubmissionStatus,
  normalizeLmsSubmittedAt,
  normalizeLmsSubmittedCount,
  verifyHomeworkContentIntegrity,
  isRoboticsClassCode,
  type HomeworkSubmissionRecord,
} from "../db/sqlite";
import { getLmsClassIdsMap } from "../db/json-config";
import {
  getCheckpointStageFromSessionNumber,
  isDedicatedCheckpointColumn,
  resolveTargetMatrixColumn,
} from "../checkpoint/checkpoint-column-resolver";
import { redactSecrets } from "../security/secret-redactor";
import {
  LMS_FIND_STUDENT_SUBMISSION_BY_CLASS_LEGACY_QUERY,
  LMS_FIND_STUDENT_SUBMISSION_BY_CLASS_LEGACY_WITH_NOTE_QUERY,
  LMS_FIND_STUDENT_SUBMISSION_BY_CLASS_QUERY,
  LMS_MARK_STUDENT_SUBMISSION_MUTATION,
  LMS_REQUEST_REDO_SUBMISSION_MUTATION,
} from "./lms-graphql-queries";
import {
  isQueueStoppedError,
  lmsHttpClient,
} from "./lms-http-client";
import { config } from "../config";
import {
  isLmsApiWriteEnabled,
  LmsWriteStrictError,
  resolveTargetLmsClassId,
  runLmsWriteGql,
} from "./lms-write-client";
import {
  doesNormalizedNoteMatch,
  isAuthorizedManualParseErrorRecord,
  renderSafeFeedbackHtmlForLms,
  stripAnsiCodes,
} from "./lms-homework-grade-helpers";
import type {
  GradeWorkerBatchResult,
  GradeWorkerItemResult,
  GradeWorkerOptions,
} from "../playwright/grade-worker";

export interface UploadHomeworkGradesApiOptions extends GradeWorkerOptions {
  preferApiWrite?: boolean;
  forcePlaywright?: boolean;
  graphqlEndpoint?: string;
  authTokenOverride?: string;
  lmsClassIdOverride?: string;
  markedByOverride?: string;
}

type SubmissionQueryVariant = "PRIMARY" | "LEGACY_WITH_NOTE" | "LEGACY_NO_NOTE";

interface LiveSubmissionsSnapshot {
  lessons: any[];
  students: any[];
  submissions: any[];
  lessonById: Map<string, any>;
  submissionsById: Map<string, any[]>;
  studentUidByStudentId: Map<string, string>;
  queryVariant: SubmissionQueryVariant;
  noteFieldQueried: boolean;
}

interface LiveVersionCheckResult {
  drifted: boolean;
  reasons: string[];
}

function isNoteReadableOnSnapshot(snap: LiveSubmissionsSnapshot, sub: any): boolean {
  if (!snap.noteFieldQueried) return false;
  if (!sub || typeof sub !== "object") return false;
  return Object.prototype.hasOwnProperty.call(sub, "note") && sub.note !== undefined;
}

export function detectLiveSubmissionVersionDrift(params: {
  approvedRecord: HomeworkSubmissionRecord;
  liveSub: any;
  preFlightSub?: any | null;
  checkMidBatchAgainstPreFlight?: boolean;
}): LiveVersionCheckResult {
  const { approvedRecord, liveSub, preFlightSub, checkMidBatchAgainstPreFlight } = params;
  const reasons: string[] = [];

  const liveCount = normalizeLmsSubmittedCount(liveSub?.submittedCount);
  const liveAt = normalizeLmsSubmittedAt(liveSub?.submittedAt);
  const liveFp = computeLmsAttachmentsFingerprint(liveSub?.content?.attachments);
  const liveStatus = normalizeLmsSubmissionStatus(liveSub?.status);

  const approvedCount = normalizeLmsSubmittedCount(approvedRecord.lmsSubmittedCount);
  const approvedAt = normalizeLmsSubmittedAt(approvedRecord.lmsSubmittedAt);
  const approvedFp = normalizeLmsAttachmentsFingerprint(approvedRecord.lmsAttachmentsFingerprint);
  const approvedStatus = normalizeLmsSubmissionStatus(approvedRecord.lmsSubmissionStatus);

  if (approvedCount !== null && (liveCount === null || liveCount !== approvedCount)) {
    reasons.push(`số lần nộp thay đổi (${approvedCount} -> ${liveCount ?? "không rõ"})`);
  }
  if (approvedAt !== null && (liveAt === null || liveAt !== approvedAt)) {
    reasons.push(`thời điểm nộp thay đổi (${approvedAt} -> ${liveAt ?? "không rõ"})`);
  }
  if (approvedFp !== null && (liveFp === null || liveFp !== approvedFp)) {
    reasons.push("tệp đính kèm trên LMS đã thay đổi");
  }
  if (isResubmissionStatusTransition(approvedStatus, liveStatus)) {
    reasons.push(`trạng thái bài nộp đổi từ ${approvedStatus} sang ${liveStatus}`);
  }

  // Catch mid-batch resubmissions against earlier pre-flight snapshot
  if (checkMidBatchAgainstPreFlight && preFlightSub && typeof preFlightSub === "object") {
    const preCount = normalizeLmsSubmittedCount(preFlightSub.submittedCount);
    const preAt = normalizeLmsSubmittedAt(preFlightSub.submittedAt);
    const preFp = computeLmsAttachmentsFingerprint(preFlightSub.content?.attachments);
    const preStatus = normalizeLmsSubmissionStatus(preFlightSub.status);

    if (preCount !== null && liveCount !== preCount) {
      reasons.push(`số lần nộp thay đổi giữa chừng (${preCount} -> ${liveCount ?? "không rõ"})`);
    }
    if (preAt !== null && liveAt !== preAt) {
      reasons.push("thời điểm nộp thay đổi giữa chừng trên LMS");
    }
    if (preFp !== null && liveFp !== preFp) {
      reasons.push("tệp đính kèm thay đổi giữa chừng trên LMS");
    }
    if (isResubmissionStatusTransition(preStatus, liveStatus)) {
      reasons.push(`trạng thái thay đổi giữa chừng (${preStatus} -> ${liveStatus ?? "không rõ"})`);
    }
  }

  return {
    drifted: reasons.length > 0,
    reasons: Array.from(new Set(reasons)),
  };
}

function detectReadbackVersionDrift(params: {
  expectedCount: number | null;
  expectedAt: string | null;
  expectedFp: string | null;
  persistedSub: any;
}): LiveVersionCheckResult {
  const { expectedCount, expectedAt, expectedFp, persistedSub } = params;
  const reasons: string[] = [];

  const persistedCount = normalizeLmsSubmittedCount(persistedSub?.submittedCount);
  const persistedAt = normalizeLmsSubmittedAt(persistedSub?.submittedAt);
  const persistedFp = computeLmsAttachmentsFingerprint(persistedSub?.content?.attachments);

  if (expectedCount !== null && persistedCount !== null && persistedCount !== expectedCount) {
    reasons.push(`số lần nộp đổi trong lúc lưu (${expectedCount} -> ${persistedCount})`);
  }
  if (expectedAt !== null && persistedAt !== null && persistedAt !== expectedAt) {
    reasons.push(`thời điểm nộp đổi trong lúc lưu (${expectedAt} -> ${persistedAt})`);
  }
  if (expectedFp !== null && persistedFp !== null && persistedFp !== expectedFp) {
    reasons.push("tệp đính kèm đổi trong lúc lưu trên LMS");
  }

  return {
    drifted: reasons.length > 0,
    reasons,
  };
}

export function invalidateStaleApprovedSubmission(subId: string, expectedHash: string, reason: string) {
  const cur = homeworkSubmissionRepo.findBySubmissionId(subId);
  if (
    cur &&
    (cur.status === "APPROVED" || cur.status === "FAILED" || cur.status === "PENDING_VERIFICATION") &&
    cur.contentHash === expectedHash
  ) {
    homeworkSubmissionRepo.upsert({
      ...cur,
      parseStatus: "PENDING",
      status: "PENDING",
      contentHash: "",
      verifiedAt: null,
      errorMessage: reason,
    });
  }
}

function isStrictNumericScoreEqual(rawScore: unknown, expectedInt: number): boolean {
  if (
    rawScore === null ||
    rawScore === undefined ||
    typeof rawScore === "boolean"
  ) {
    return false;
  }
  const strVal = String(rawScore).trim();
  if (!strVal) return false;
  const numVal = Number(strVal);
  return Number.isFinite(numVal) && numVal === expectedInt;
}

function isSchemaMismatchFallbackError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err || "");
  return /Cannot query field|Unknown type|Unknown argument|Field\s+["'`]?[a-zA-Z0-9_]+["'`]?\s+is not defined|trả về HTTP (?:404|405)\b/i.test(
    msg
  );
}

function sanitizeErrorMessage(err: unknown, extraSecrets: string[]): string {
  const raw = err instanceof Error ? err.message : String(err || "Unknown error");
  return redactSecrets(stripAnsiCodes(raw), extraSecrets).trim();
}

async function fetchLiveSubmissionsForGrading(params: {
  lmsClassId: string;
  graphqlEndpoint?: string;
  authTokenOverride?: string;
  timeoutMs?: number;
}): Promise<LiveSubmissionsSnapshot> {
  let payload: any = null;
  let primaryErr: unknown = null;
  let queryVariant: SubmissionQueryVariant = "PRIMARY";
  let noteFieldQueried = true;

  try {
    const data = await runLmsWriteGql<any>({
      query: LMS_FIND_STUDENT_SUBMISSION_BY_CLASS_QUERY,
      variables: { payload: { classId: params.lmsClassId } },
      operationName: "FindStudentSubmissionByClass",
      graphqlEndpoint: params.graphqlEndpoint,
      authTokenOverride: params.authTokenOverride,
      timeoutMs: params.timeoutMs ?? 15000,
    });
    if (data?.findStudentSubmissionByClass) {
      payload = data.findStudentSubmissionByClass;
      queryVariant = "PRIMARY";
      noteFieldQueried = true;
    }
  } catch (err) {
    if (isQueueStoppedError(err)) throw err;
    primaryErr = err;
  }

  // Fallback Tier 1: Legacy signature WITH `note` (attempts to keep note readable whenever supported)
  if (!payload) {
    try {
      const legacyNoteData = await runLmsWriteGql<any>({
        query: LMS_FIND_STUDENT_SUBMISSION_BY_CLASS_LEGACY_WITH_NOTE_QUERY,
        variables: { classId: params.lmsClassId },
        operationName: "FindStudentSubmissionByClassLegacyWithNote",
        graphqlEndpoint: params.graphqlEndpoint,
        authTokenOverride: params.authTokenOverride,
        timeoutMs: params.timeoutMs ?? 15000,
      });
      if (legacyNoteData?.findStudentSubmissionByClass) {
        payload = legacyNoteData.findStudentSubmissionByClass;
        queryVariant = "LEGACY_WITH_NOTE";
        noteFieldQueried = true;
      }
    } catch (legacyNoteErr) {
      if (isQueueStoppedError(legacyNoteErr)) throw legacyNoteErr;
      if (!primaryErr) primaryErr = legacyNoteErr;
    }
  }

  // Fallback Tier 2: Schema-safe Legacy signature WITHOUT `note` (for servers lacking `note` field)
  if (!payload) {
    try {
      const legacyData = await runLmsWriteGql<any>({
        query: LMS_FIND_STUDENT_SUBMISSION_BY_CLASS_LEGACY_QUERY,
        variables: { classId: params.lmsClassId },
        operationName: "FindStudentSubmissionByClassLegacy",
        graphqlEndpoint: params.graphqlEndpoint,
        authTokenOverride: params.authTokenOverride,
        timeoutMs: params.timeoutMs ?? 15000,
      });
      if (legacyData?.findStudentSubmissionByClass) {
        payload = legacyData.findStudentSubmissionByClass;
        queryVariant = "LEGACY_NO_NOTE";
        noteFieldQueried = false;
      }
    } catch (legacyErr) {
      if (isQueueStoppedError(legacyErr)) throw legacyErr;
      if (!primaryErr) primaryErr = legacyErr;
    }
  }

  if (!payload || !Array.isArray(payload.submissions)) {
    throw primaryErr instanceof Error
      ? primaryErr
      : new Error("GraphQL FindStudentSubmissionByClass không trả về danh sách submissions hợp lệ.");
  }

  const lessons = Array.isArray(payload.lessons) ? payload.lessons : [];
  const students = Array.isArray(payload.students) ? payload.students : [];
  const submissions = payload.submissions;

  const lessonById = new Map<string, any>();
  for (const les of lessons) {
    const lid = String(les?.id ?? "").trim();
    if (lid) lessonById.set(lid, les);
  }

  const submissionsById = new Map<string, any[]>();
  for (const sub of submissions) {
    if (!sub || typeof sub !== "object") continue;
    const sid = String(sub.id ?? "").trim();
    if (!sid) continue;
    const arr = submissionsById.get(sid) || [];
    arr.push(sub);
    submissionsById.set(sid, arr);
  }

  const studentUidByStudentId = new Map<string, string>();
  for (const st of students) {
    const sid = String(st?.id ?? "").trim();
    const uid = String(st?.studentUid ?? "").trim();
    if (sid && uid) {
      studentUidByStudentId.set(sid, uid);
    }
  }

  return {
    lessons,
    students,
    submissions,
    lessonById,
    submissionsById,
    studentUidByStudentId,
    queryVariant,
    noteFieldQueried,
  };
}

export interface VerifyLiveSubmissionVersionParams {
  classId: string;
  classCode: string;
  sessionId: string;
  expectedLessonId?: string;
  lmsClassIdOverride?: string;
  graphqlEndpoint?: string;
  authTokenOverride?: string;
  approvedRecord: HomeworkSubmissionRecord;
  approvedHash: string;
  fullName: string;
  expectedStudentUid?: string;
  timeoutMs?: number;
}

export interface VerifyLiveSubmissionVersionResult {
  ok: boolean;
  reason?: string;
  invalidated?: boolean;
  liveSub?: any;
}

/**
 * Shared fail-closed live LMS submission version verifier used by BOTH the GraphQL write
 * engine AND Playwright fallback branches immediately before clicking Save (P1-01 #2 & #3).
 *
 * Enforces:
 * 1. Approved row MUST carry verifiable LMS version metadata (`lmsSubmittedCount` / `At` / `Fp`).
 *    Legacy unversioned rows fail closed (invalidated to PENDING, 0 saves/mutations).
 * 2. Fresh live `FindStudentSubmissionByClass` fetch MUST succeed and locate unique matching submission.
 * 3. Live submission identity & version fields MUST match the approved snapshot without drift.
 */
export async function verifyLiveSubmissionVersionBeforeWrite(
  params: VerifyLiveSubmissionVersionParams
): Promise<VerifyLiveSubmissionVersionResult> {
  const classId = String(params.classId || "").trim().toUpperCase();
  const classCode = String(params.classCode || classId).trim().toUpperCase();
  const subId = params.approvedRecord.submissionId;
  const stuId = params.approvedRecord.studentId;
  const extraSecrets: string[] = [];
  if (params.authTokenOverride?.trim()) {
    extraSecrets.push(params.authTokenOverride.trim());
  }
  if (config?.lmsPassword) {
    extraSecrets.push(config.lmsPassword);
  }

  if (!hasVerifiableLmsVersionMeta(params.approvedRecord)) {
    const legacyMsg = `[LMS Version Required] Bài nộp '${subId}' của '${params.fullName}' thiếu thông tin phiên bản bài nộp LMS (bản duyệt cũ trước khi bật khóa phiên bản). Đã chặn lưu điểm để tránh ghi đè lên bài nộp mới — vui lòng tải lại bài nộp và duyệt lại.`;
    invalidateStaleApprovedSubmission(subId, params.approvedHash, legacyMsg);
    return { ok: false, invalidated: true, reason: legacyMsg };
  }

  let resolvedLmsClassId = "";
  let liveSnap: LiveSubmissionsSnapshot;
  try {
    resolvedLmsClassId = await resolveTargetLmsClassId({
      classId,
      lmsClassIdOverride: params.lmsClassIdOverride?.trim() || undefined,
      graphqlEndpoint: params.graphqlEndpoint,
      authTokenOverride: params.authTokenOverride,
    });
    liveSnap = await fetchLiveSubmissionsForGrading({
      lmsClassId: resolvedLmsClassId,
      graphqlEndpoint: params.graphqlEndpoint,
      authTokenOverride: params.authTokenOverride,
      timeoutMs: params.timeoutMs ?? 12000,
    });
  } catch (err) {
    if (isQueueStoppedError(err)) throw err;
    const cleanMsg = sanitizeErrorMessage(err, extraSecrets);
    return {
      ok: false,
      invalidated: false,
      reason: `[LMS Version Check Failed] Không thể đối chiếu phiên bản bài nộp trực tiếp trên MindX LMS trước khi lưu cho '${params.fullName}' (${subId}): ${cleanMsg}. Đã hủy bấm Lưu an toàn để tránh chấm nhầm phiên bản cũ.`,
    };
  }

  const liveMatches = liveSnap.submissionsById.get(subId) || [];
  if (liveMatches.length !== 1) {
    return {
      ok: false,
      invalidated: false,
      reason: `[Identity Guard] Không tìm thấy duy nhất 1 bài nộp khớp submissionId='${subId}' trên MindX LMS cho '${params.fullName}' (tìm thấy ${liveMatches.length}).`,
    };
  }
  const liveSub = liveMatches[0];
  const expectedStudentUid =
    params.expectedStudentUid?.trim() ||
    liveSnap.studentUidByStudentId.get(stuId) ||
    "";

  if (liveSub.classId && resolvedLmsClassId) {
    const liveCid = String(liveSub.classId).trim();
    if (liveCid !== resolvedLmsClassId && liveCid.toUpperCase() !== classId) {
      return {
        ok: false,
        invalidated: false,
        reason: `[Identity Guard] Bài nộp '${subId}' trên LMS thuộc classId='${liveCid}', không khớp lớp '${classCode}'.`,
      };
    }
  }
  if (liveSub.lessonId && params.expectedLessonId) {
    const liveLid = String(liveSub.lessonId).trim();
    if (liveLid !== params.expectedLessonId) {
      return {
        ok: false,
        invalidated: false,
        reason: `[Identity Guard] Bài nộp '${subId}' trên LMS thuộc cột lessonId='${liveLid}', không khớp cột '${params.expectedLessonId}'.`,
      };
    }
  }
  if (liveSub.studentUid && expectedStudentUid) {
    const liveUid = String(liveSub.studentUid).trim();
    if (liveUid !== expectedStudentUid && liveUid !== stuId) {
      return {
        ok: false,
        invalidated: false,
        reason: `[Identity Guard] Bài nộp '${subId}' trên LMS thuộc studentUid='${liveUid}', không khớp học viên '${params.fullName}'.`,
      };
    }
  }

  const liveStatus = String(liveSub.status || "").trim().toUpperCase();
  if (!liveStatus || liveStatus === "NOT_SUBMITTED") {
    return {
      ok: false,
      invalidated: false,
      reason: `[Identity Guard] Bài nộp '${subId}' của '${params.fullName}' đang có trạng thái '${liveStatus || "TRỐNG"}' trên LMS — đã hủy lưu điểm.`,
    };
  }

  const versionDrift = detectLiveSubmissionVersionDrift({
    approvedRecord: params.approvedRecord,
    liveSub,
  });
  if (versionDrift.drifted) {
    const staleVersionMsg = `[LMS Version Changed] Bài nộp '${subId}' của '${params.fullName}' đã thay đổi phiên bản trên MindX LMS (${versionDrift.reasons.join(
      "; "
    )}). Đã chặn lưu điểm bản cũ — vui lòng tải lại bài nộp mới, chấm lại và duyệt lại.`;
    invalidateStaleApprovedSubmission(subId, params.approvedHash, staleVersionMsg);
    return { ok: false, invalidated: true, reason: staleVersionMsg };
  }

  return { ok: true, liveSub };
}

/**
 * Pure-Node MindX LMS GraphQL Write Engine for Homework & Checkpoint Grading
 * (`MarkStudentSubmission` & `RequestRedoSubmission`), with:
 * - Pre-flight live `FindStudentSubmissionByClass` identity & REDO-lock verification
 * - Strict 3-point SQLite CAS hash drift guards (pre-mutation, post-save, post-readback)
 * - 2-layer Read-after-Write verification (mutation response + independent live query)
 * - Safe Playwright fallback ONLY on pre-mutation setup/transport/schema errors
 */
export async function uploadHomeworkGradesViaApi(
  options: UploadHomeworkGradesApiOptions
): Promise<GradeWorkerBatchResult> {
  const classId = String(options.classId || "").trim().toUpperCase();
  const classCode = String(options.classCode || "").trim().toUpperCase();
  const sessionId = String(options.sessionId || "").trim();
  const jobId = `grade_worker_api_${classCode}_${sessionId}_${Date.now()}`;

  const extraSecrets: string[] = [];
  if (options.authTokenOverride?.trim()) {
    extraSecrets.push(options.authTokenOverride.trim());
  }
  if (config?.lmsPassword) {
    extraSecrets.push(config.lmsPassword);
  }

  if (!classId || !classCode || classId !== classCode) {
    const msg = `[HomeworkGradeWorker] Mã định danh lớp (classId='${classId}') không khớp với mã lớp LMS (classCode='${classCode}'). Đã chặn thao tác.`;
    jobLogRepo.add({
      jobId,
      jobType: "SAVE_HOMEWORK_GRADES",
      classId,
      sessionId,
      level: "ERROR",
      message: msg,
    });
    throw new LmsWriteStrictError(msg);
  }

  if (isRoboticsClassCode(classCode)) {
    const msg = `[HomeworkGradeWorker] Lớp Robotics (${classCode}) kiểm tra trên giấy, không đẩy điểm qua Tab Chấm bài (#tab-3) trên LMS.`;
    jobLogRepo.add({
      jobId,
      jobType: "SAVE_HOMEWORK_GRADES",
      classId,
      sessionId,
      level: "ERROR",
      message: msg,
    });
    throw new LmsWriteStrictError(msg);
  }

  const escapedClassId = classId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const exactSessionRegex = new RegExp(`^${escapedClassId}_SESS_(\\d+)$`, "i");
  const sessionMatch = sessionId.match(exactSessionRegex);
  if (!sessionMatch) {
    const msg = `[HomeworkGradeWorker] Mã buổi học '${sessionId}' không thuộc đúng lớp '${classId}' (Yêu cầu ${classId}_SESS_XX).`;
    jobLogRepo.add({
      jobId,
      jobType: "SAVE_HOMEWORK_GRADES",
      classId,
      sessionId,
      level: "ERROR",
      message: msg,
    });
    throw new LmsWriteStrictError(msg);
  }

  const isVerifyOnly = Boolean(options.verifyOnly);

  if (!isVerifyOnly && !isLmsApiWriteEnabled(options)) {
    throw new Error("LMS Write API đang tắt — sử dụng Playwright fallback.");
  }

  const isApiReadDisabled =
    String(process.env.MINDX_LMS_API_READ ?? "")
      .trim()
      .toLowerCase() === "false";
  if (isApiReadDisabled && !options.graphqlEndpoint?.trim()) {
    if (isVerifyOnly) {
      throw new LmsWriteStrictError(
        "[Read-after-Write] Không thể đối chiếu chỉ-đọc (verifyOnly) khi MINDX_LMS_API_READ=false."
      );
    }
    throw new Error(
      "LMS API Read đang tắt (MINDX_LMS_API_READ=false) — sử dụng Playwright fallback để đối chiếu Read-after-Write DOM."
    );
  }

  const sessionNumber = parseInt(sessionMatch[1], 10);

  // 1. Pre-resolve target matrix column & isolate sibling columns (e.g. Homework 5 vs CP1)
  let hasVerifiedLessonMapping = !options.lessonId;
  let expectedLessonId = options.lessonId ? String(options.lessonId).trim() : "";
  let expectedLmsClassId = "";
  try {
    expectedLmsClassId = String(getLmsClassIdsMap()?.[classCode] || "").trim();
  } catch {}
  let isCheckpointColumn =
    options.lessonKind === "HOMEWORK"
      ? false
      : getCheckpointStageFromSessionNumber(classCode, sessionNumber) !== null;
  const matrixStudentUidById = new Map<string, string>();
  const redoLockedSubIds = new Set<string>();
  const otherColSubIds = new Set<string>();
  let deferredMatrixError: string | null = null;

  if (typeof scoreMatrixRepo?.findByClass === "function") {
    const cached = scoreMatrixRepo.findByClass(classId);
    if (cached?.matrix?.lmsClassId) {
      expectedLmsClassId = String(cached.matrix.lmsClassId).trim() || expectedLmsClassId;
    }
    const cols = cached?.matrix?.columns;
    let resolvedTargetColId: string | null = null;
    if (Array.isArray(cols) && cols.length > 0) {
      const colRes = resolveTargetMatrixColumn(
        cols,
        classCode,
        sessionNumber,
        options.lessonId,
        options.lessonKind
      );
      if (colRes.mismatchError) {
        deferredMatrixError = `[Integrity Violation] ${colRes.mismatchError}`;
      } else if (!colRes.column) {
        deferredMatrixError = `[HomeworkGradeWorker] Không tìm thấy cột bài tập của Buổi ${sessionNumber} trên bảng điểm LMS lớp ${classCode}.`;
      } else {
        const actualIsCp = isDedicatedCheckpointColumn(colRes.column);
        if (
          options.lessonId &&
          ((options.lessonKind === "HOMEWORK" && actualIsCp) ||
            (options.lessonKind === "CHECKPOINT" && !actualIsCp))
        ) {
          deferredMatrixError = `[Integrity Violation] Cột bài tập '${options.lessonId}' (${
            actualIsCp ? "CHECKPOINT" : "HOMEWORK"
          }) không khớp với lessonKind='${options.lessonKind}'.`;
        }
        resolvedTargetColId = String(colRes.column.columnId || "");
        expectedLessonId = String(colRes.column.lessonId || colRes.column.columnId || "").trim();
        isCheckpointColumn = actualIsCp;
        hasVerifiedLessonMapping = true;
      }
    }

    const rows = cached?.matrix?.rows;
    if (Array.isArray(rows)) {
      for (const r of rows) {
        if (r?.studentId && r?.studentUid) {
          matrixStudentUidById.set(String(r.studentId), String(r.studentUid));
        }
        if (r?.cells && typeof r.cells === "object") {
          for (const [cellColId, cellVal] of Object.entries<any>(r.cells)) {
            const isOtherCol = Boolean(resolvedTargetColId && cellColId !== resolvedTargetColId);
            if (isOtherCol) {
              if (cellVal?.submissionId) otherColSubIds.add(String(cellVal.submissionId).trim());
              if (Array.isArray(cellVal?.practiceTasks)) {
                for (const pt of cellVal.practiceTasks) {
                  if (pt?.submissionId) otherColSubIds.add(String(pt.submissionId).trim());
                }
              }
              continue;
            }
            const canTrackTargetRedoLock = !deferredMatrixError && Boolean(resolvedTargetColId);
            if (Array.isArray(cellVal?.practiceTasks) && cellVal.practiceTasks.length > 0) {
              for (const pt of cellVal.practiceTasks) {
                if (pt?.submissionId) {
                  const sid = String(pt.submissionId).trim();
                  if (canTrackTargetRedoLock && pt.status === "REDO_REQUESTED") {
                    redoLockedSubIds.add(sid);
                  }
                }
              }
            } else if (cellVal?.submissionId) {
              const sid = String(cellVal.submissionId).trim();
              if (canTrackTargetRedoLock && cellVal.status === "REDO_REQUESTED") {
                redoLockedSubIds.add(sid);
              }
            }
          }
        }
      }
    }
  }

  // 2. Load candidate submissions from SQLite (isolated strictly to target column)
  let candidates: HomeworkSubmissionRecord[] = [];
  if (options.submissionId) {
    if (otherColSubIds.has(options.submissionId)) {
      throw new LmsWriteStrictError(
        `[Integrity Violation] submissionId '${options.submissionId}' thuộc cột bài tập khác trên bảng điểm LMS, không khớp cột đang chọn (${
          expectedLessonId || sessionId
        }).`
      );
    }
    const one = homeworkSubmissionRepo.findBySubmissionId(options.submissionId);
    if (one) {
      if (one.classId !== classId || one.sessionId !== sessionId) {
        throw new LmsWriteStrictError(
          `[Integrity Violation] submissionId '${options.submissionId}' thuộc (${one.classId}, ${one.sessionId}), không thuộc (${classId}, ${sessionId}).`
        );
      }
      candidates = [one];
    }
  } else {
    candidates = homeworkSubmissionRepo
      .findBySession(classId, sessionId)
      .filter((r) => !otherColSubIds.has(r.submissionId));
  }

  const rawActionable = isVerifyOnly
    ? candidates.filter(
        (r) => r.status === "PENDING_VERIFICATION" && Boolean(r.contentHash)
      )
    : candidates.filter(
        (r) =>
          r.status === "APPROVED" ||
          (r.status === "FAILED" && Boolean(r.contentHash)) ||
          (r.status === "PENDING_VERIFICATION" && Boolean(r.contentHash))
      );

  // Batch mode skips cached REDO-locked GRADE submissions up front; live pre-flight also checks fresh LMS status.
  // PENDING_VERIFICATION items are never skipped here because they only perform read-only re-verification.
  const skippedRedoLockedInBatch: HomeworkSubmissionRecord[] = [];
  const actionable =
    options.submissionId || deferredMatrixError
      ? rawActionable
      : rawActionable.filter((r) => {
          if (r.status === "PENDING_VERIFICATION") {
            return true;
          }
          const dec: "GRADE" | "REDO" = r.decision === "REDO" ? "REDO" : "GRADE";
          if (dec === "GRADE" && redoLockedSubIds.has(r.submissionId)) {
            skippedRedoLockedInBatch.push(r);
            return false;
          }
          return true;
        });

  let skippedRedoLockedCount = skippedRedoLockedInBatch.length;

  if (skippedRedoLockedInBatch.length > 0) {
    jobLogRepo.add({
      jobId,
      jobType: "SAVE_HOMEWORK_GRADES",
      classId,
      sessionId,
      level: "INFO",
      message: `[LMS API Write] Bỏ qua ${skippedRedoLockedInBatch.length} bài đang bị MindX LMS khóa Chấm điểm (trạng thái Yêu cầu làm lại - chờ học viên nộp lại): ${skippedRedoLockedInBatch
        .map((r) => r.submissionId)
        .join(", ")}.`,
    });
  }

  if (actionable.length === 0) {
    jobLogRepo.add({
      jobId,
      jobType: "SAVE_HOMEWORK_GRADES",
      classId,
      sessionId,
      level: "WARN",
      message:
        skippedRedoLockedCount > 0
          ? `Các bài chờ lưu đều đang bị MindX LMS khóa Chấm điểm vì ở trạng thái Yêu cầu làm lại (chờ học viên nộp lại).`
          : "Không có bài nộp nào ở trạng thái ĐÃ DUYỆT (APPROVED) để lưu điểm lên LMS.",
    });
    return {
      classId,
      classCode,
      sessionId,
      totalCandidates: candidates.length,
      savedCount: 0,
      verifiedCount: 0,
      failedCount: 0,
      pendingVerificationCount: 0,
      skippedRedoLockedCount,
      results: [],
    };
  }

  if (deferredMatrixError) {
    throw new LmsWriteStrictError(deferredMatrixError);
  }

  let markedBy = options.markedByOverride?.trim() || "";
  if (!markedBy && !options.authTokenOverride?.trim()) {
    try {
      const tokRec = await lmsHttpClient.getValidTokenRecord("TEACHER");
      if (tokRec?.userId && String(tokRec.userId).trim()) {
        markedBy = String(tokRec.userId).trim();
      }
    } catch {
      // Optional field on MarkStudentSubmissionCommand — safe to omit if unavailable
    }
  }

  // 3. Pre-flight live setup (recoverable BEFORE any mutation is attempted)
  let resolvedLmsClassId = "";
  let livePreFlight: LiveSubmissionsSnapshot;
  try {
    resolvedLmsClassId = await resolveTargetLmsClassId({
      classId,
      lmsClassIdOverride: options.lmsClassIdOverride?.trim() || expectedLmsClassId || undefined,
      graphqlEndpoint: options.graphqlEndpoint,
      authTokenOverride: options.authTokenOverride,
    });
    livePreFlight = await fetchLiveSubmissionsForGrading({
      lmsClassId: resolvedLmsClassId,
      graphqlEndpoint: options.graphqlEndpoint,
      authTokenOverride: options.authTokenOverride,
      timeoutMs: 15000,
    });
  } catch (setupErr) {
    if (isQueueStoppedError(setupErr)) throw setupErr;
    const cleanMsg = sanitizeErrorMessage(setupErr, extraSecrets);
    const hasOnlyPendingVerification =
      isVerifyOnly || actionable.every((r) => r.status === "PENDING_VERIFICATION");
    if (hasOnlyPendingVerification) {
      throw new LmsWriteStrictError(
        `[Read-after-Write] Không đọc lại được LMS để xác thực các bài đang chờ đối chiếu (PENDING_VERIFICATION): ${cleanMsg}`
      );
    }
    throw new Error(cleanMsg);
  }

  const results: GradeWorkerItemResult[] = [];
  let savedCount = 0;
  let verifiedCount = 0;
  let failedCount = 0;
  let pendingVerificationCount = 0;
  let anyMutationAttempted = false;

  for (let itemIdx = 0; itemIdx < actionable.length; itemIdx++) {
    const initialRecord = actionable[itemIdx];
    if ((process as any).__mindxQueueStopped === true) {
      break;
    }

    const subId = initialRecord.submissionId;
    const stuId = initialRecord.studentId;
    const dbStudent =
      typeof studentRepo?.findOne === "function"
        ? studentRepo.findOne(stuId, classId)
        : undefined;
    const fullName = dbStudent?.fullName || stuId;

    const freshRecord = homeworkSubmissionRepo.findBySubmissionId(subId) || initialRecord;
    const isReadOnlyReverify = freshRecord.status === "PENDING_VERIFICATION";
    const approvedHash = freshRecord.contentHash || "";
    const effectiveScore =
      typeof freshRecord.teacherOverrideScore === "number" &&
      Number.isFinite(freshRecord.teacherOverrideScore)
        ? freshRecord.teacherOverrideScore
        : Number(freshRecord.calculatedScore ?? 0);
    const decision: "GRADE" | "REDO" = freshRecord.decision === "REDO" ? "REDO" : "GRADE";

    try {
      if (options.lessonId && !hasVerifiedLessonMapping) {
        throw new Error(
          `[Integrity Violation] Không có bảng ánh xạ cột bài tập (scoreMatrix) để xác minh lessonId='${options.lessonId}' thuộc buổi '${sessionId}'. Đã chặn thao tác đoán cột.`
        );
      }

      // Guardrail A: Reject PARSE_ERROR unless explicitly authorized manual teacher grade
      if (freshRecord.parseStatus === "PARSE_ERROR") {
        const manualCheckRecord = isReadOnlyReverify
          ? { ...freshRecord, status: "APPROVED" as const }
          : freshRecord;
        if (!isAuthorizedManualParseErrorRecord(manualCheckRecord, decision)) {
          throw new Error(
            `Bài nộp '${subId}' đang ở trạng thái PARSE_ERROR, cấm tự động ghi điểm hoặc yêu cầu làm lại lên LMS.`
          );
        }
      }

      // Guardrail B: Verify student belongs to class & is active
      if (
        dbStudent &&
        dbStudent.classId &&
        String(dbStudent.classId).trim().toUpperCase() !== classId
      ) {
        throw new Error(
          `[Integrity Violation] Học viên '${stuId}' không thuộc lớp '${classId}'.`
        );
      }
      if (dbStudent && dbStudent.isActive === 0) {
        throw new Error(
          `Học viên '${fullName}' (${stuId}) không còn ở trạng thái active trong lớp ${classCode}.`
        );
      }

      // Guardrail C: Verify contentHash integrity before touching LMS
      if (!verifyHomeworkContentIntegrity(freshRecord)) {
        homeworkSubmissionRepo.upsert({
          ...freshRecord,
          status: "WAITING_APPROVAL",
          verifiedAt: null,
          errorMessage:
            "Nội dung điểm hoặc nhận xét đã thay đổi sau khi duyệt (Hash Drift). Vui lòng duyệt lại.",
        });
        throw new Error(
          `Nội dung chấm bài '${subId}' của '${fullName}' đã bị chỉnh sửa sau khi duyệt (Hash Drift). Đã hạ về WAITING_APPROVAL.`
        );
      }

      if (!Number.isFinite(effectiveScore) || effectiveScore < 0 || effectiveScore > 100) {
        throw new Error(
          `Điểm số của '${fullName}' (${effectiveScore}) không hợp lệ (ngoài khoảng 0-100).`
        );
      }
      if (!Number.isInteger(effectiveScore)) {
        throw new Error(
          `Điểm chấm của '${fullName}' trên MindX LMS bắt buộc là số nguyên 0..100 (hiện tại: ${effectiveScore}).`
        );
      }
      if (isCheckpointColumn && decision === "REDO") {
        throw new Error(
          `Bài kiểm tra Checkpoint của '${fullName}' trên MindX LMS khóa tùy chọn Yêu cầu làm lại (REDO). Chỉ hỗ trợ Chấm điểm (MARK).`
        );
      }

      const intScore = Math.round(effectiveScore);
      const rendered = renderSafeFeedbackHtmlForLms(freshRecord.feedbackHtml);
      if (!rendered.html || !rendered.plainLines) {
        throw new Error(
          `Nhận xét đã duyệt của '${fullName}' đang trống hoặc không hợp lệ — không thể lưu lên LMS.`
        );
      }

      // Guardrail D0 (P1-01 #2): Fail closed on legacy unversioned APPROVED rows lacking
      // verifiable LMS version metadata (`lmsSubmittedCount`/`At`/`Fp`) before sending any mutation!
      if (!isReadOnlyReverify && !hasVerifiableLmsVersionMeta(freshRecord)) {
        const missingVersionMsg = `[LMS Version Required] Bài nộp '${subId}' của '${fullName}' thiếu thông tin phiên bản bài nộp LMS (bản duyệt cũ trước khi bật khóa phiên bản). Đã chặn gửi điểm (0 mutation) để tránh ghi đè lên bài nộp mới — vui lòng tải lại bài nộp và duyệt lại trước khi đẩy lên LMS.`;
        invalidateStaleApprovedSubmission(subId, approvedHash, missingVersionMsg);
        failedCount++;
        jobLogRepo.add({
          jobId,
          jobType: "SAVE_HOMEWORK_GRADES",
          classId,
          sessionId,
          studentId: stuId,
          submissionId: subId,
          level: "WARN",
          message: `[LMS API Write] ${missingVersionMsg}`,
        });
        results.push({
          submissionId: subId,
          studentId: stuId,
          fullName,
          decision,
          effectiveScore: intScore,
          success: false,
          verified: false,
          error: missingVersionMsg,
        });
        continue;
      }

      // Per-item fresh live query immediately before writing each submission (prevents mid-batch stale grading)
      const liveItemSnap =
        itemIdx === 0
          ? livePreFlight
          : await fetchLiveSubmissionsForGrading({
              lmsClassId: resolvedLmsClassId,
              graphqlEndpoint: options.graphqlEndpoint,
              authTokenOverride: options.authTokenOverride,
              timeoutMs: 15000,
            });

      // Pre-flight live identity, submission-version, & REDO-lock verification on FindStudentSubmissionByClass
      const liveMatches = liveItemSnap.submissionsById.get(subId) || [];
      if (liveMatches.length !== 1) {
        throw new Error(
          `[Identity Guard] Không tìm thấy duy nhất 1 bài nộp khớp submissionId='${subId}' trên MindX LMS cho '${fullName}' (tìm thấy ${liveMatches.length}).`
        );
      }
      const liveSub = liveMatches[0];
      const preFlightMatches = livePreFlight.submissionsById.get(subId) || [];
      const preFlightSub = preFlightMatches.length === 1 ? preFlightMatches[0] : null;
      const expectedStudentUid =
        matrixStudentUidById.get(stuId) ||
        liveItemSnap.studentUidByStudentId.get(stuId) ||
        livePreFlight.studentUidByStudentId.get(stuId) ||
        "";

      if (liveSub.classId && resolvedLmsClassId) {
        const liveCid = String(liveSub.classId).trim();
        if (liveCid !== resolvedLmsClassId && liveCid.toUpperCase() !== classId) {
          throw new Error(
            `[Identity Guard] Bài nộp '${subId}' trên LMS thuộc classId='${liveCid}', không khớp lớp '${classCode}'.`
          );
        }
      }
      if (liveSub.lessonId && expectedLessonId) {
        const liveLid = String(liveSub.lessonId).trim();
        if (liveLid !== expectedLessonId) {
          throw new Error(
            `[Identity Guard] Bài nộp '${subId}' trên LMS thuộc cột lessonId='${liveLid}', không khớp cột '${expectedLessonId}'.`
          );
        }
      }
      if (liveSub.studentUid && expectedStudentUid) {
        const liveUid = String(liveSub.studentUid).trim();
        if (liveUid !== expectedStudentUid && liveUid !== stuId) {
          throw new Error(
            `[Identity Guard] Bài nộp '${subId}' trên LMS thuộc studentUid='${liveUid}', không khớp học viên '${fullName}'.`
          );
        }
      }

      // Defense-in-depth Checkpoint REDO block using live lesson.type from LMS
      const liveLesson = liveSub.lessonId
        ? liveItemSnap.lessonById.get(String(liveSub.lessonId).trim())
        : null;
      if (
        decision === "REDO" &&
        String(liveLesson?.type || "").trim().toUpperCase() === "CHECKPOINT"
      ) {
        throw new Error(
          `Bài kiểm tra Checkpoint của '${fullName}' trên MindX LMS khóa tùy chọn Yêu cầu làm lại (REDO). Chỉ hỗ trợ Chấm điểm (MARK).`
        );
      }

      // Guardrail D (P1-01): Verify live LMS submission version matches the approved snapshot
      // (blocks grading stale work when student resubmitted before batch OR mid-batch with same submissionId)
      const versionDrift = detectLiveSubmissionVersionDrift({
        approvedRecord: freshRecord,
        liveSub,
        preFlightSub,
        checkMidBatchAgainstPreFlight: itemIdx > 0 && !isReadOnlyReverify,
      });
      if (versionDrift.drifted) {
        const staleVersionMsg = `[LMS Version Changed] Bài nộp '${subId}' của '${fullName}' đã thay đổi phiên bản trên MindX LMS (${versionDrift.reasons.join(
          "; "
        )}). Đã chặn gửi điểm bản cũ — vui lòng tải lại bài nộp mới, chấm lại và duyệt lại.`;
        invalidateStaleApprovedSubmission(subId, approvedHash, staleVersionMsg);
        failedCount++;
        jobLogRepo.add({
          jobId,
          jobType: "SAVE_HOMEWORK_GRADES",
          classId,
          sessionId,
          studentId: stuId,
          submissionId: subId,
          level: "WARN",
          message: `[LMS API Write] ${staleVersionMsg}`,
        });
        results.push({
          submissionId: subId,
          studentId: stuId,
          fullName,
          decision,
          effectiveScore: intScore,
          success: false,
          verified: false,
          error: staleVersionMsg,
        });
        continue;
      }

      const liveStatus = String(liveSub.status || "").trim().toUpperCase();

      // Dedicated Read-Only Re-Verification path for PENDING_VERIFICATION (P2-04):
      // NEVER dispatches a duplicate MarkStudentSubmission / RequestRedoSubmission mutation!
      if (isReadOnlyReverify) {
        const serverMatchesDecisionAndScore =
          decision === "GRADE"
            ? liveStatus === "MARKED" && isStrictNumericScoreEqual(liveSub.score, intScore)
            : liveStatus === "REDO";

        if (!serverMatchesDecisionAndScore) {
          const mismatchMsg = `[Unverified Readback] Bài nộp '${subId}' của '${fullName}' đang chờ xác thực lại (read-only) nhưng trạng thái/điểm trên LMS (${liveStatus}, score=${String(
            liveSub.score
          )}) không khớp bản đã gửi (${
            decision === "GRADE" ? `MARKED/${intScore}` : "REDO"
          }). Đã chặn tự động gửi lại mutation — vui lòng kiểm tra trực tiếp trên LMS và duyệt lại nếu cần.`;
          const cur = homeworkSubmissionRepo.findBySubmissionId(subId);
          if (cur && cur.status === "PENDING_VERIFICATION" && cur.contentHash === approvedHash) {
            homeworkSubmissionRepo.upsert({
              ...cur,
              status: "WAITING_APPROVAL",
              contentHash: "",
              verifiedAt: null,
              errorMessage: mismatchMsg,
            });
          }
          failedCount++;
          jobLogRepo.add({
            jobId,
            jobType: "SAVE_HOMEWORK_GRADES",
            classId,
            sessionId,
            studentId: stuId,
            submissionId: subId,
            level: "WARN",
            message: `[LMS API Write] ${mismatchMsg}`,
          });
          results.push({
            submissionId: subId,
            studentId: stuId,
            fullName,
            decision,
            effectiveScore: intScore,
            success: false,
            verified: false,
            error: mismatchMsg,
          });
          continue;
        }

        if (!isNoteReadableOnSnapshot(liveItemSnap, liveSub)) {
          const stillUnreadableMsg = `[Unverified Readback] Đã xác nhận LMS đang lưu ${
            decision === "GRADE" ? `MARKED (${intScore}/100)` : "REDO"
          } cho '${fullName}' (${subId}), nhưng truy vấn fallback (${
            liveItemSnap.queryVariant
          }) vẫn không đọc được trường nhận xét (note). Giữ trạng thái PENDING_VERIFICATION và chặn gửi lại mutation chấm điểm.`;
          const cur = homeworkSubmissionRepo.findBySubmissionId(subId);
          if (cur && cur.status === "PENDING_VERIFICATION" && cur.contentHash === approvedHash) {
            homeworkSubmissionRepo.upsert({
              ...cur,
              status: "PENDING_VERIFICATION",
              contentHash: approvedHash,
              verifiedAt: null,
              errorMessage: stillUnreadableMsg,
            });
          }
          pendingVerificationCount++;
          jobLogRepo.add({
            jobId,
            jobType: "SAVE_HOMEWORK_GRADES",
            classId,
            sessionId,
            studentId: stuId,
            submissionId: subId,
            level: "WARN",
            message: `[LMS API Write] ${stillUnreadableMsg}`,
          });
          results.push({
            submissionId: subId,
            studentId: stuId,
            fullName,
            decision,
            effectiveScore: intScore,
            success: false,
            verified: false,
            pendingVerification: true,
            error: stillUnreadableMsg,
          });
          continue;
        }

        if (
          typeof liveSub.note !== "string" ||
          !doesNormalizedNoteMatch({
            actualRaw: liveSub.note,
            expectedHtml: freshRecord.feedbackHtml || "",
            expectedPlainLines: rendered.plainLines,
            actualIsPlainEditorText: false,
          })
        ) {
          const noteDriftMsg = `[Unverified Readback] Đọc lại nhận xét trên LMS cho '${fullName}' (${subId}) không khớp bản đã duyệt. Đã chặn tự động gửi lại mutation và hạ về WAITING_APPROVAL để giáo viên kiểm tra.`;
          const cur = homeworkSubmissionRepo.findBySubmissionId(subId);
          if (cur && cur.status === "PENDING_VERIFICATION" && cur.contentHash === approvedHash) {
            homeworkSubmissionRepo.upsert({
              ...cur,
              status: "WAITING_APPROVAL",
              contentHash: "",
              verifiedAt: null,
              errorMessage: noteDriftMsg,
            });
          }
          failedCount++;
          jobLogRepo.add({
            jobId,
            jobType: "SAVE_HOMEWORK_GRADES",
            classId,
            sessionId,
            studentId: stuId,
            submissionId: subId,
            level: "WARN",
            message: `[LMS API Write] ${noteDriftMsg}`,
          });
          results.push({
            submissionId: subId,
            studentId: stuId,
            fullName,
            decision,
            effectiveScore: intScore,
            success: false,
            verified: false,
            error: noteDriftMsg,
          });
          continue;
        }

        const reverifyFinal = homeworkSubmissionRepo.findBySubmissionId(subId);
        if (
          !reverifyFinal ||
          reverifyFinal.status !== "PENDING_VERIFICATION" ||
          !verifyHomeworkContentIntegrity(reverifyFinal) ||
          reverifyFinal.contentHash !== approvedHash
        ) {
          throw new Error(
            `Nội dung bài chấm '${subId}' đã bị chỉnh sửa trong lúc đối chiếu lại (read-only). Giữ nguyên bản mới để duyệt lại.`
          );
        }

        const reverifyUpdate = homeworkSubmissionRepo.markVerified(subId, approvedHash);
        if (!reverifyUpdate || reverifyUpdate.changes !== 1) {
          throw new Error(
            `Không thể nâng trạng thái VERIFIED cho bài nộp '${subId}' do dữ liệu đã thay đổi.`
          );
        }
        verifiedCount++;
        jobLogRepo.add({
          jobId,
          jobType: "SAVE_HOMEWORK_GRADES",
          classId,
          sessionId,
          studentId: stuId,
          submissionId: subId,
          level: "SUCCESS",
          message: `[LMS API Write] Đã đối chiếu chỉ-đọc (read-only) thành công & nâng VERIFIED cho ${fullName} (${
            decision === "REDO" ? "Làm lại" : `${intScore}/100`
          }, submissionId=${subId}, 0 mutation trùng).`,
        });
        results.push({
          submissionId: subId,
          studentId: stuId,
          fullName,
          decision,
          effectiveScore: intScore,
          success: true,
          verified: true,
        });
        continue;
      }

      if (!liveStatus || liveStatus === "NOT_SUBMITTED") {
        throw new Error(
          `[Identity Guard] Bài nộp '${subId}' của '${fullName}' đang có trạng thái '${
            liveStatus || "TRỐNG"
          }' trên LMS — không thể ghi điểm.`
        );
      }

      // Live REDO-lock handling (parity with MindX LMS Modal disabled MARK radio)
      if (liveStatus === "REDO" && decision === "GRADE") {
        if (!options.submissionId) {
          skippedRedoLockedCount++;
          jobLogRepo.add({
            jobId,
            jobType: "SAVE_HOMEWORK_GRADES",
            classId,
            sessionId,
            studentId: stuId,
            submissionId: subId,
            level: "INFO",
            message: `[LMS API Write] Bỏ qua bài của ${fullName} (${subId}) đang bị MindX LMS khóa Chấm điểm (trạng thái REDO — chờ học viên nộp lại).`,
          });
          continue;
        }
        throw new Error(
          `Bài nộp của '${fullName}' đang bị MindX LMS khóa Chấm điểm (trạng thái Yêu cầu làm lại — chờ học viên nộp lại). Chỉ có thể bấm Chấm điểm sau khi học viên nộp lại bài (RE_SUBMITTED), hoặc giữ lựa chọn Yêu cầu làm lại để cập nhật ghi chú.`
        );
      }

      // Pre-write `note` readability guard (P2-04): confirm `note` can be read back BEFORE sending a write mutation
      if (!isNoteReadableOnSnapshot(liveItemSnap, liveSub)) {
        const preWriteNoNoteMsg = `Truy vấn FindStudentSubmissionByClass (${liveItemSnap.queryVariant}) không hỗ trợ đọc trường nhận xét (note) cho '${fullName}' (${subId}) — đã chặn ghi điểm trước khi gửi mutation vì không thể xác thực Read-after-Write nhận xét.`;
        if (!anyMutationAttempted && savedCount === 0) {
          throw new Error(`[Schema Fallback] ${preWriteNoNoteMsg}`);
        }
        throw new Error(`[Read-after-Write] ${preWriteNoNoteMsg}`);
      }

      const expectedReadbackCount =
        normalizeLmsSubmittedCount(freshRecord.lmsSubmittedCount) ??
        normalizeLmsSubmittedCount(liveSub.submittedCount);
      const expectedReadbackAt =
        normalizeLmsSubmittedAt(freshRecord.lmsSubmittedAt) ??
        normalizeLmsSubmittedAt(liveSub.submittedAt);
      const expectedReadbackFp =
        normalizeLmsAttachmentsFingerprint(freshRecord.lmsAttachmentsFingerprint) ??
        computeLmsAttachmentsFingerprint(liveSub.content?.attachments);

      // Pre-Mutation SQLite CAS Check immediately before sending GraphQL mutation
      const preSaveRecord = homeworkSubmissionRepo.findBySubmissionId(subId);
      if (
        !preSaveRecord ||
        (preSaveRecord.status !== "APPROVED" && preSaveRecord.status !== "FAILED") ||
        !verifyHomeworkContentIntegrity(preSaveRecord) ||
        preSaveRecord.contentHash !== approvedHash ||
        (preSaveRecord.feedbackHtml ?? "") !== (freshRecord.feedbackHtml ?? "") ||
        (preSaveRecord.decision || "GRADE") !== decision ||
        (preSaveRecord.teacherOverrideScore ?? preSaveRecord.calculatedScore ?? 0) !==
          effectiveScore
      ) {
        if (preSaveRecord && !verifyHomeworkContentIntegrity(preSaveRecord)) {
          homeworkSubmissionRepo.upsert({
            ...preSaveRecord,
            status: "WAITING_APPROVAL",
            verifiedAt: null,
          });
        }
        throw new Error(
          `Dữ liệu chấm bài '${subId}' đã bị thay đổi ngay trước khi gửi API lên LMS. Đã hủy thao tác Lưu và hạ về WAITING_APPROVAL.`
        );
      }

      // 4. Execute Direct MindX LMS GraphQL Mutation
      if (isVerifyOnly) {
        throw new Error(
          `[Read-Only Guard] Không thể gửi mutation chấm điểm cho '${subId}' khi đang ở chế độ đối chiếu chỉ-đọc (verifyOnly).`
        );
      }
      const isFirstMutationAttempt = !anyMutationAttempted && savedCount === 0;
      anyMutationAttempted = true;

      const expectedOpName =
        decision === "REDO" ? "RequestRedoSubmission" : "MarkStudentSubmission";
      const expectedRootField =
        decision === "REDO" ? "requestRedoSubmission" : "markStudentSubmission";

      let mutData: any;
      try {
        if (decision === "GRADE") {
          const payload: Record<string, string> = {
            id: subId,
            score: String(intScore),
            note: rendered.html,
          };
          if (markedBy) {
            payload.markedBy = markedBy;
          }
          mutData = await runLmsWriteGql<any>({
            query: LMS_MARK_STUDENT_SUBMISSION_MUTATION,
            variables: { payload },
            operationName: expectedOpName,
            graphqlEndpoint: options.graphqlEndpoint,
            authTokenOverride: options.authTokenOverride,
            timeoutMs: 15000,
          });
        } else {
          mutData = await runLmsWriteGql<any>({
            query: LMS_REQUEST_REDO_SUBMISSION_MUTATION,
            variables: {
              payload: {
                id: subId,
                note: rendered.html,
              },
            },
            operationName: expectedOpName,
            graphqlEndpoint: options.graphqlEndpoint,
            authTokenOverride: options.authTokenOverride,
            timeoutMs: 15000,
          });
        }
      } catch (mutErr) {
        if (isQueueStoppedError(mutErr)) throw mutErr;
        // ONLY fall back to Playwright when zero mutations have succeeded AND server explicitly rejected schema/404/405
        if (isFirstMutationAttempt && isSchemaMismatchFallbackError(mutErr)) {
          throw new Error(
            `[Schema Fallback] ${sanitizeErrorMessage(mutErr, extraSecrets)}`
          );
        }
        throw mutErr;
      }

      // Layer 1 Verification: Mutation Response
      const returnedSub =
        mutData?.studentHomework?.[expectedRootField] ?? mutData?.[expectedRootField];
      if (!returnedSub || typeof returnedSub !== "object") {
        throw new Error(
          `GraphQL ${expectedOpName} thiếu dữ liệu xác nhận tại studentHomework.${expectedRootField}.`
        );
      }
      if (String(returnedSub.id || "").trim() !== subId) {
        throw new Error(
          `GraphQL ${expectedOpName} trả về id '${String(returnedSub.id)}' không khớp với '${subId}'.`
        );
      }
      if (returnedSub.studentUid) {
        const retUid = String(returnedSub.studentUid).trim();
        const effectiveUid =
          expectedStudentUid || (liveSub.studentUid ? String(liveSub.studentUid).trim() : "");
        if (retUid !== stuId && (!effectiveUid || retUid !== effectiveUid)) {
          throw new Error(
            `GraphQL ${expectedOpName} trả về studentUid '${retUid}' không khớp học viên '${fullName}'.`
          );
        }
      }
      if (returnedSub.classId && resolvedLmsClassId) {
        const retCid = String(returnedSub.classId).trim();
        if (retCid !== resolvedLmsClassId && retCid.toUpperCase() !== classId) {
          throw new Error(
            `GraphQL ${expectedOpName} trả về classId '${retCid}' không khớp lớp '${classCode}'.`
          );
        }
      }
      if (returnedSub.lessonId && expectedLessonId) {
        const retLid = String(returnedSub.lessonId).trim();
        if (retLid !== expectedLessonId) {
          throw new Error(
            `GraphQL ${expectedOpName} trả về lessonId '${retLid}' không khớp cột '${expectedLessonId}'.`
          );
        }
      }
      if (decision === "GRADE") {
        if (!isStrictNumericScoreEqual(returnedSub.score, intScore)) {
          throw new Error(
            `GraphQL ${expectedOpName} trả về score '${String(
              returnedSub.score
            )}' không khớp với '${intScore}'.`
          );
        }
        if (String(returnedSub.status || "").trim().toUpperCase() !== "MARKED") {
          throw new Error(
            `GraphQL ${expectedOpName} trả về status '${String(
              returnedSub.status
            )}' (mong đợi MARKED).`
          );
        }
      } else if (String(returnedSub.status || "").trim().toUpperCase() !== "REDO") {
        throw new Error(
          `GraphQL ${expectedOpName} trả về status '${String(
            returnedSub.status
          )}' (mong đợi REDO).`
        );
      }
      if (
        typeof returnedSub.note === "string" &&
        !doesNormalizedNoteMatch({
          actualRaw: returnedSub.note,
          expectedHtml: freshRecord.feedbackHtml || "",
          expectedPlainLines: rendered.plainLines,
          actualIsPlainEditorText: false,
        })
      ) {
        throw new Error(
          `GraphQL ${expectedOpName} trả về note không khớp với bản nhận xét đã duyệt.`
        );
      }

      const returnedSubmittedCount = normalizeLmsSubmittedCount(returnedSub.submittedCount);
      if (
        expectedReadbackCount !== null &&
        returnedSubmittedCount !== null &&
        returnedSubmittedCount !== expectedReadbackCount
      ) {
        const mutDriftMsg = `[LMS Version Changed] Phản hồi ${expectedOpName} của '${fullName}' (${subId}) trả về submittedCount=${returnedSubmittedCount} khác bản đã duyệt (${expectedReadbackCount}). Không đánh dấu VERIFIED — vui lòng tải lại và kiểm tra bài nộp mới.`;
        invalidateStaleApprovedSubmission(subId, approvedHash, mutDriftMsg);
        failedCount++;
        jobLogRepo.add({
          jobId,
          jobType: "SAVE_HOMEWORK_GRADES",
          classId,
          sessionId,
          studentId: stuId,
          submissionId: subId,
          level: "WARN",
          message: `[LMS API Write] ${mutDriftMsg}`,
        });
        results.push({
          submissionId: subId,
          studentId: stuId,
          fullName,
          decision,
          effectiveScore: intScore,
          success: false,
          verified: false,
          error: mutDriftMsg,
        });
        continue;
      }

      savedCount++;

      // 5. Post-Save SQLite CAS Drift Check
      const postSaveRecord = homeworkSubmissionRepo.findBySubmissionId(subId);
      if (
        !postSaveRecord ||
        !verifyHomeworkContentIntegrity(postSaveRecord) ||
        postSaveRecord.contentHash !== approvedHash ||
        (postSaveRecord.feedbackHtml ?? "") !== (freshRecord.feedbackHtml ?? "") ||
        (postSaveRecord.decision || "GRADE") !== decision ||
        (postSaveRecord.teacherOverrideScore ?? postSaveRecord.calculatedScore ?? 0) !==
          effectiveScore
      ) {
        if (postSaveRecord) {
          homeworkSubmissionRepo.upsert({
            ...postSaveRecord,
            status: "WAITING_APPROVAL",
            verifiedAt: null,
          });
        }
        throw new Error(
          `Nội dung bài chấm '${subId}' bị chỉnh sửa trong lúc đang lưu lên LMS. Không đánh dấu VERIFIED.`
        );
      }

      // 6. Layer 2 Independent Server Read-after-Write Verification (`FindStudentSubmissionByClass`)
      let readbackSnap: LiveSubmissionsSnapshot;
      try {
        readbackSnap = await fetchLiveSubmissionsForGrading({
          lmsClassId: resolvedLmsClassId,
          graphqlEndpoint: options.graphqlEndpoint,
          authTokenOverride: options.authTokenOverride,
          timeoutMs: 12000,
        });
      } catch (rbErr) {
        if (isQueueStoppedError(rbErr)) throw rbErr;
        // Mutation already succeeded & passed Layer 1 verification -> park in PENDING_VERIFICATION
        // so retries run read-only re-verification instead of blindly resending MarkStudentSubmission!
        const rbErrMsg = `[Unverified Readback] Đã gửi ${expectedOpName} thành công lên LMS cho '${fullName}' (${subId}) nhưng không đọc lại được FindStudentSubmissionByClass để xác thực cuối (${sanitizeErrorMessage(
          rbErr,
          extraSecrets
        )}). Đã chuyển sang PENDING_VERIFICATION (chặn tự động gửi lại mutation; lần chạy sau sẽ chỉ đọc lại để xác thực).`;
        const curAfterRbErr = homeworkSubmissionRepo.findBySubmissionId(subId);
        if (
          curAfterRbErr &&
          (curAfterRbErr.status === "APPROVED" || curAfterRbErr.status === "FAILED") &&
          verifyHomeworkContentIntegrity(curAfterRbErr) &&
          curAfterRbErr.contentHash === approvedHash
        ) {
          homeworkSubmissionRepo.upsert({
            ...curAfterRbErr,
            status: "PENDING_VERIFICATION",
            contentHash: approvedHash,
            verifiedAt: null,
            errorMessage: rbErrMsg,
          });
        }
        pendingVerificationCount++;
        jobLogRepo.add({
          jobId,
          jobType: "SAVE_HOMEWORK_GRADES",
          classId,
          sessionId,
          studentId: stuId,
          submissionId: subId,
          level: "WARN",
          message: `[LMS API Write] ${rbErrMsg}`,
        });
        results.push({
          submissionId: subId,
          studentId: stuId,
          fullName,
          decision,
          effectiveScore: intScore,
          success: false,
          verified: false,
          pendingVerification: true,
          error: rbErrMsg,
        });
        continue;
      }

      const rbMatches = readbackSnap.submissionsById.get(subId) || [];
      if (rbMatches.length !== 1) {
        throw new Error(
          `[Read-after-Write] GraphQL tìm thấy ${rbMatches.length} bản ghi khớp submissionId='${subId}' cho '${fullName}'.`
        );
      }
      const persistedSub = rbMatches[0];
      const effectiveExpectedStudentUid =
        expectedStudentUid ||
        (returnedSub.studentUid ? String(returnedSub.studentUid).trim() : "") ||
        (liveSub.studentUid ? String(liveSub.studentUid).trim() : "");

      if (persistedSub.classId && resolvedLmsClassId) {
        const retCid = String(persistedSub.classId).trim();
        if (retCid !== resolvedLmsClassId && retCid.toUpperCase() !== classId) {
          throw new Error(
            `[Read-after-Write] classId '${retCid}' không khớp lớp '${classCode}'.`
          );
        }
      }
      if (persistedSub.studentUid && effectiveExpectedStudentUid) {
        const retUid = String(persistedSub.studentUid).trim();
        if (retUid !== effectiveExpectedStudentUid && retUid !== stuId) {
          throw new Error(
            `[Read-after-Write] studentUid '${retUid}' không khớp '${effectiveExpectedStudentUid}' của '${fullName}'.`
          );
        }
      }
      if (persistedSub.lessonId && expectedLessonId) {
        const retLid = String(persistedSub.lessonId).trim();
        if (retLid !== expectedLessonId) {
          throw new Error(
            `[Read-after-Write] lessonId '${retLid}' không khớp cột '${expectedLessonId}'.`
          );
        }
      }

      // Check version consistency on Read-after-Write when version fields are available (P1-01)
      const rbVersionDrift = detectReadbackVersionDrift({
        expectedCount: expectedReadbackCount,
        expectedAt: expectedReadbackAt,
        expectedFp: expectedReadbackFp,
        persistedSub,
      });
      if (rbVersionDrift.drifted) {
        const rbDriftMsg = `[LMS Version Changed] Bài nộp '${subId}' của '${fullName}' thay đổi phiên bản ngay trong lúc đối chiếu Read-after-Write (${rbVersionDrift.reasons.join(
          "; "
        )}). Không đánh dấu VERIFIED — vui lòng tải lại bài nộp mới và duyệt lại.`;
        invalidateStaleApprovedSubmission(subId, approvedHash, rbDriftMsg);
        failedCount++;
        jobLogRepo.add({
          jobId,
          jobType: "SAVE_HOMEWORK_GRADES",
          classId,
          sessionId,
          studentId: stuId,
          submissionId: subId,
          level: "WARN",
          message: `[LMS API Write] ${rbDriftMsg}`,
        });
        results.push({
          submissionId: subId,
          studentId: stuId,
          fullName,
          decision,
          effectiveScore: intScore,
          success: false,
          verified: false,
          error: rbDriftMsg,
        });
        continue;
      }

      const persistedStatus = String(persistedSub.status || "").trim().toUpperCase();
      if (decision === "GRADE") {
        if (persistedStatus !== "MARKED") {
          throw new Error(
            `[Read-after-Write] Trạng thái sau lưu của '${fullName}' là '${persistedStatus}' (mong đợi MARKED).`
          );
        }
        if (!isStrictNumericScoreEqual(persistedSub.score, intScore)) {
          throw new Error(
            `[Read-after-Write] Điểm sau lưu của '${fullName}' là '${String(
              persistedSub.score
            )}' không khớp '${intScore}'.`
          );
        }
      } else if (persistedStatus !== "REDO") {
        throw new Error(
          `[Read-after-Write] Trạng thái sau lưu của '${fullName}' là '${persistedStatus}' (mong đợi REDO).`
        );
      }

      // P2-04: If Layer 2 readback used legacy fallback without `note` after LMS confirmed MARKED/REDO,
      // NEVER store auto-retryable FAILED (which would re-send MarkStudentSubmission!).
      // Mark PENDING_VERIFICATION so future runs block duplicate writes and run read-only re-verification.
      if (!isNoteReadableOnSnapshot(readbackSnap, persistedSub)) {
        const pendingVerifyMsg = `[Unverified Readback] LMS đã xác nhận lưu ${
          decision === "GRADE" ? `MARKED (${intScore}/100)` : "REDO"
        } cho '${fullName}' (${subId}), nhưng truy vấn đối chiếu Read-after-Write fallback (${
          readbackSnap.queryVariant
        }) không trả về trường nhận xét (note). Đã lưu trạng thái PENDING_VERIFICATION để chặn gửi lại mutation trùng; lần chạy sau sẽ ưu tiên chỉ-đọc (read-only) để xác thực VERIFIED.`;

        const curForPending = homeworkSubmissionRepo.findBySubmissionId(subId);
        if (
          !curForPending ||
          (curForPending.status !== "APPROVED" && curForPending.status !== "FAILED") ||
          !verifyHomeworkContentIntegrity(curForPending) ||
          curForPending.contentHash !== approvedHash
        ) {
          if (curForPending && !verifyHomeworkContentIntegrity(curForPending)) {
            homeworkSubmissionRepo.upsert({
              ...curForPending,
              status: "WAITING_APPROVAL",
              verifiedAt: null,
            });
          }
          throw new Error(
            `Nội dung bài chấm '${subId}' đã bị chỉnh sửa trong lúc đối chiếu Read-after-Write. Giữ nguyên bản mới để duyệt lại.`
          );
        }

        homeworkSubmissionRepo.upsert({
          ...curForPending,
          status: "PENDING_VERIFICATION",
          contentHash: approvedHash,
          verifiedAt: null,
          errorMessage: pendingVerifyMsg,
        });
        pendingVerificationCount++;
        jobLogRepo.add({
          jobId,
          jobType: "SAVE_HOMEWORK_GRADES",
          classId,
          sessionId,
          studentId: stuId,
          submissionId: subId,
          level: "WARN",
          message: `[LMS API Write] ${pendingVerifyMsg}`,
        });
        results.push({
          submissionId: subId,
          studentId: stuId,
          fullName,
          decision,
          effectiveScore: intScore,
          success: false,
          verified: false,
          pendingVerification: true,
          error: pendingVerifyMsg,
        });
        continue;
      }

      if (
        typeof persistedSub.note !== "string" ||
        !doesNormalizedNoteMatch({
          actualRaw: persistedSub.note,
          expectedHtml: freshRecord.feedbackHtml || "",
          expectedPlainLines: rendered.plainLines,
          actualIsPlainEditorText: false,
        })
      ) {
        throw new Error(
          `[Read-after-Write] Nhận xét lưu trên server LMS của '${fullName}' không khớp với bản đã duyệt.`
        );
      }

      // 7. Final Post-Readback SQLite Drift & Conditional Verification Check
      const finalRecord = homeworkSubmissionRepo.findBySubmissionId(subId);
      if (
        !finalRecord ||
        (finalRecord.status !== "APPROVED" && finalRecord.status !== "FAILED") ||
        !verifyHomeworkContentIntegrity(finalRecord) ||
        finalRecord.contentHash !== approvedHash
      ) {
        if (finalRecord && !verifyHomeworkContentIntegrity(finalRecord)) {
          homeworkSubmissionRepo.upsert({
            ...finalRecord,
            status: "WAITING_APPROVAL",
            verifiedAt: null,
          });
        }
        throw new Error(
          `Nội dung bài chấm '${subId}' đã bị chỉnh sửa trong lúc đối chiếu Read-after-Write. Giữ nguyên bản mới để duyệt lại.`
        );
      }

      const verifyUpdate = homeworkSubmissionRepo.markVerified(subId, approvedHash);
      if (!verifyUpdate || verifyUpdate.changes !== 1) {
        throw new Error(
          `Không thể nâng trạng thái VERIFIED cho bài nộp '${subId}' do dữ liệu đã thay đổi.`
        );
      }
      verifiedCount++;

      jobLogRepo.add({
        jobId,
        jobType: "SAVE_HOMEWORK_GRADES",
        classId,
        sessionId,
        studentId: stuId,
        submissionId: subId,
        level: "SUCCESS",
        message: `[LMS API Write] Đã lưu & đối chiếu Read-after-Write VERIFIED điểm của ${fullName} (${
          decision === "REDO" ? "Làm lại" : `${intScore}/100`
        }, submissionId=${subId}).`,
      });

      results.push({
        submissionId: subId,
        studentId: stuId,
        fullName,
        decision,
        effectiveScore: intScore,
        success: true,
        verified: true,
      });
    } catch (itemErr) {
      if (isQueueStoppedError(itemErr)) {
        break;
      }
      if (
        itemErr instanceof Error &&
        itemErr.message.startsWith("[Schema Fallback]") &&
        savedCount === 0
      ) {
        // Propagate recoverable schema error before any mutation succeeded -> triggers Playwright fallback
        throw itemErr;
      }

      failedCount++;
      const errMsg = sanitizeErrorMessage(itemErr, extraSecrets);
      const currentInDb = homeworkSubmissionRepo.findBySubmissionId(subId);
      if (
        currentInDb &&
        (currentInDb.status === "APPROVED" || currentInDb.status === "FAILED") &&
        currentInDb.contentHash === approvedHash
      ) {
        homeworkSubmissionRepo.upsert({
          ...currentInDb,
          status: "FAILED",
          verifiedAt: null,
          errorMessage: errMsg,
        });
      }

      jobLogRepo.add({
        jobId,
        jobType: "SAVE_HOMEWORK_GRADES",
        classId,
        sessionId,
        studentId: stuId,
        submissionId: subId,
        level: "ERROR",
        message: `[LMS API Write] Lưu điểm thất bại cho ${fullName} (${subId}): ${errMsg}`,
      });

      results.push({
        submissionId: subId,
        studentId: stuId,
        fullName,
        decision,
        effectiveScore: Math.round(effectiveScore),
        success: false,
        verified: false,
        error: errMsg,
      });
    }
  }

  return {
    classId,
    classCode,
    sessionId,
    totalCandidates: candidates.length,
    savedCount,
    verifiedCount,
    failedCount,
    pendingVerificationCount,
    skippedRedoLockedCount,
    results,
  };
}
