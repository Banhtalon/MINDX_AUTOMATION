import {
  homeworkSubmissionRepo,
  studentRepo,
  scoreMatrixRepo,
  jobLogRepo,
  computeLmsAttachmentsFingerprint,
  computeSubmissionVersionToken,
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
import {
  redactSecrets,
  sanitizeErrorMessage as redactErrorMessage,
} from "../security/secret-redactor";
import {
  LMS_FIND_STUDENT_SUBMISSION_BY_CLASS_LEGACY_QUERY,
  LMS_FIND_STUDENT_SUBMISSION_BY_CLASS_LEGACY_WITH_NOTE_QUERY,
  LMS_FIND_STUDENT_SUBMISSION_BY_CLASS_QUERY,
  LMS_MARK_STUDENT_SUBMISSION_MUTATION,
  LMS_REQUEST_REDO_SUBMISSION_MUTATION,
} from "./lms-graphql-queries";
import {
  isLmsAuthFailureError,
  isLmsTransientAuthError,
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
import {
  verifyExpectedHomeworkTarget,
  type ExpectedHomeworkSaveTarget,
  type GradeWorkerBatchResult,
  type GradeWorkerItemResult,
  type GradeWorkerOptions,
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
  studentUidsByStudentId: Map<string, Set<string>>;
  studentIdsByStudentUid: Map<string, Set<string>>;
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

function isDefinitePreExecHomeworkMutationRejection(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as Record<string, any>;
  if (
    e.hasData ||
    e.partialData !== undefined ||
    e.hasNestedExecutionError ||
    e.hasPostWriteAmbiguity
  ) {
    return false;
  }
  const status = typeof e.httpStatus === "number" ? e.httpStatus : undefined;
  if (status !== undefined && (status >= 500 || status < 200)) {
    return false;
  }
  if (e.preExecAuthRejected === true) {
    return true;
  }
  if (isSchemaMismatchFallbackError(err)) {
    return true;
  }
  const msg = err instanceof Error ? err.message : String(err || "");
  if (
    e.isJsonGraphqlError === true &&
    (status === undefined || status === 200 || status === 400 || status === 404 || status === 405) &&
    /Variable\s+["'`]\$?payload|got invalid value|Submission not found|not found|Cannot query field|Unknown type|Unknown argument/i.test(
      msg
    )
  ) {
    return true;
  }
  return false;
}

const HEX_24_OBJECT_ID_RE = /^[0-9a-f]{24}$/i;

function normalizeLmsRosterStudentId(rawId: unknown): string {
  const trimmed = String(rawId ?? "").trim();
  return HEX_24_OBJECT_ID_RE.test(trimmed) ? trimmed.toLowerCase() : trimmed;
}

function resolveBoundLmsStudentIdForHomework(params: {
  stuId: string;
  classId: string;
  fullName: string;
  studentRecord?: { studentId?: string; lmsStudentId?: string | null } | null;
}): { ok: true; boundLmsStudentId: string } | { ok: false; reason: string } {
  const cleanStuId = String(params.stuId || "").trim();
  const cleanClassId = String(params.classId || "").trim().toUpperCase();
  const storedLmsId = String(params.studentRecord?.lmsStudentId || "").trim();

  if (storedLmsId && !HEX_24_OBJECT_ID_RE.test(storedLmsId)) {
    return {
      ok: false,
      reason: `[Identity Guard] Mã học viên LMS cố định '${storedLmsId}' của '${params.fullName}' (${cleanStuId}) không đúng định dạng ObjectId 24-hex hợp lệ. Đã chặn ghi điểm.`,
    };
  }
  if (
    HEX_24_OBJECT_ID_RE.test(cleanStuId) &&
    storedLmsId &&
    storedLmsId.toLowerCase() !== cleanStuId.toLowerCase()
  ) {
    return {
      ok: false,
      reason: `[Identity Guard] Xung đột mã cục bộ 24-hex '${cleanStuId}' với mã LMS cố định '${storedLmsId}' của '${params.fullName}'. Đã chặn ghi điểm.`,
    };
  }

  const boundLmsStudentId = storedLmsId
    ? storedLmsId.toLowerCase()
    : HEX_24_OBJECT_ID_RE.test(cleanStuId)
      ? cleanStuId.toLowerCase()
      : "";

  if (
    boundLmsStudentId &&
    cleanClassId &&
    typeof studentRepo?.findByClass === "function"
  ) {
    const classStudents = studentRepo.findByClass(cleanClassId, false) || [];
    const duplicateLocalOwners: string[] = [];
    for (const s of classStudents) {
      const otherStuId = String(s?.studentId || "").trim();
      if (!otherStuId || otherStuId === cleanStuId) continue;
      const otherStored = String(s?.lmsStudentId || "").trim();
      const otherBound = otherStored
        ? normalizeLmsRosterStudentId(otherStored)
        : HEX_24_OBJECT_ID_RE.test(otherStuId)
          ? otherStuId.toLowerCase()
          : "";
      if (otherBound && otherBound === boundLmsStudentId) {
        duplicateLocalOwners.push(otherStuId);
      }
    }
    if (duplicateLocalOwners.length > 0) {
      return {
        ok: false,
        reason: `[Identity Guard] Mã học viên LMS cố định '${boundLmsStudentId}' của '${params.fullName}' (${cleanStuId}) đang bị gắn trùng cho hồ sơ cục bộ khác trong lớp ${cleanClassId} (${duplicateLocalOwners.join(
          ", "
        )}). Đã chặn ghi điểm.`,
      };
    }
  }

  return { ok: true, boundLmsStudentId };
}

function resolveVerifiedExpectedStudentUid(params: {
  stuId: string;
  boundLmsStudentId?: string | null;
  fullName: string;
  cachedUid?: string | null;
  liveSnap: LiveSubmissionsSnapshot;
  preFlightSnap?: LiveSubmissionsSnapshot | null;
}): { ok: true; expectedStudentUid: string } | { ok: false; reason: string } {
  const stuId = String(params.stuId || "").trim();
  const boundLmsId = normalizeLmsRosterStudentId(params.boundLmsStudentId || "");
  const cachedUid = String(params.cachedUid || "").trim();
  // Live LMS FindStudentSubmissionByClass.students[].id is the 24-hex CRM/LMS ObjectId,
  // while local SQLite students.studentId may be a synthetic STU_<CLASS>_<SLUG> key bound via lmsStudentId.
  const rosterId = boundLmsId || normalizeLmsRosterStudentId(stuId);
  const rosterIdLabel =
    boundLmsId && boundLmsId !== stuId ? `${stuId}, lmsStudentId=${boundLmsId}` : stuId;

  const hasHexLiveRoster = params.liveSnap.students.some((st) =>
    HEX_24_OBJECT_ID_RE.test(String(st?.id ?? "").trim())
  );
  const hasHexPreFlightRoster = Boolean(
    params.preFlightSnap?.students.some((st) =>
      HEX_24_OBJECT_ID_RE.test(String(st?.id ?? "").trim())
    )
  );

  // Forward uniqueness check: ensure rosterId does NOT map to multiple distinct studentUids on live or pre-flight roster
  const liveUidsForStudent = params.liveSnap.studentUidsByStudentId.get(rosterId);
  if (liveUidsForStudent && liveUidsForStudent.size > 1) {
    return {
      ok: false,
      reason: `[Identity Guard] Xung đột danh sách học viên trên LMS trực tiếp (Duplicate Roster): học viên '${params.fullName}' (${rosterIdLabel}) ánh xạ tới nhiều studentUid khác nhau (${Array.from(
        liveUidsForStudent
      ).join(", ")}). Đã chặn ghi điểm.`,
    };
  }
  const preFlightUidsForStudent = params.preFlightSnap?.studentUidsByStudentId.get(rosterId);
  if (preFlightUidsForStudent && preFlightUidsForStudent.size > 1) {
    return {
      ok: false,
      reason: `[Identity Guard] Xung đột danh sách học viên tiền kiểm (Duplicate Roster): học viên '${params.fullName}' (${rosterIdLabel}) ánh xạ tới nhiều studentUid khác nhau (${Array.from(
        preFlightUidsForStudent
      ).join(", ")}). Đã chặn ghi điểm.`,
    };
  }

  const liveRosterUid = String(params.liveSnap.studentUidByStudentId.get(rosterId) || "").trim();
  const preFlightRosterUid = String(
    params.preFlightSnap?.studentUidByStudentId.get(rosterId) || ""
  ).trim();

  // [J01 P1 v3.9.37 + v3.9.55] Unbound synthetic STU_* row absent from a live 24-hex LMS roster
  // MUST NEVER fall back to cachedUid (blocks bypass even when student was dropped from liveSnap.students).
  if (
    !boundLmsId &&
    /^STU_/i.test(stuId) &&
    ((hasHexLiveRoster && !liveRosterUid) || (hasHexPreFlightRoster && !preFlightRosterUid))
  ) {
    return {
      ok: false,
      reason: `[Identity Guard] Hồ sơ cục bộ '${stuId}' ('${params.fullName}') chưa được gắn mã LMS cố định (lmsStudentId) trên lớp có danh sách LMS 24-hex. Đã chặn ghi điểm — vui lòng bấm 'Đồng bộ lớp' để cập nhật mã học viên LMS rồi thử lại.`,
    };
  }

  // Fail closed when a bound 24-hex LMS student is missing from a live 24-hex class roster
  if (boundLmsId && hasHexLiveRoster && !liveRosterUid) {
    return {
      ok: false,
      reason: `[Identity Guard] Mã học viên LMS cố định '${boundLmsId}' ('${params.fullName}', mã cục bộ '${stuId}') không còn xuất hiện trong danh sách lớp trực tiếp trên LMS. Đã chặn ghi điểm — vui lòng đồng bộ lại danh sách lớp.`,
    };
  }
  if (boundLmsId && hasHexPreFlightRoster && !preFlightRosterUid) {
    return {
      ok: false,
      reason: `[Identity Guard] Mã học viên LMS cố định '${boundLmsId}' ('${params.fullName}', mã cục bộ '${stuId}') không xuất hiện trong danh sách lớp tiền kiểm trên LMS. Đã chặn ghi điểm — vui lòng đồng bộ lại danh sách lớp.`,
    };
  }

  if (cachedUid && liveRosterUid && cachedUid !== liveRosterUid) {
    return {
      ok: false,
      reason: `[Identity Guard] Xung đột danh sách học viên (Roster Drift): bảng điểm cache ánh xạ '${params.fullName}' (${rosterIdLabel}) -> studentUid='${cachedUid}', nhưng danh sách LMS trực tiếp trả về studentUid='${liveRosterUid}'. Đã chặn ghi điểm để đối soát lại danh sách lớp.`,
    };
  }
  if (preFlightRosterUid && liveRosterUid && preFlightRosterUid !== liveRosterUid) {
    return {
      ok: false,
      reason: `[Identity Guard] Danh sách học viên thay đổi giữa chừng cho '${params.fullName}' (${rosterIdLabel}): studentUid đổi từ '${preFlightRosterUid}' sang '${liveRosterUid}'. Đã chặn ghi điểm.`,
    };
  }
  if (cachedUid && preFlightRosterUid && cachedUid !== preFlightRosterUid) {
    return {
      ok: false,
      reason: `[Identity Guard] Xung đột danh sách học viên (Roster Drift): bảng điểm cache ánh xạ '${params.fullName}' (${rosterIdLabel}) -> studentUid='${cachedUid}', nhưng danh sách LMS trả về studentUid='${preFlightRosterUid}'. Đã chặn ghi điểm.`,
    };
  }

  const expectedStudentUid = liveRosterUid || cachedUid || preFlightRosterUid;
  if (!expectedStudentUid) {
    return {
      ok: false,
      reason: `[Identity Guard] Không xác định được studentUid hợp lệ cho học viên '${params.fullName}' (${rosterIdLabel}) từ danh sách lớp LMS hoặc bảng điểm cache. Đã chặn ghi điểm an toàn.`,
    };
  }

  // Defense-in-depth: if local stuId differs from boundLmsId and also appears in roster with a conflicting UID, fail closed
  if (boundLmsId && stuId && stuId !== boundLmsId) {
    const liveLocalUids = params.liveSnap.studentUidsByStudentId.get(stuId);
    if (liveLocalUids && Array.from(liveLocalUids).some((uid) => uid !== expectedStudentUid)) {
      return {
        ok: false,
        reason: `[Identity Guard] Xung đột danh sách học viên trên LMS trực tiếp: mã cục bộ '${stuId}' ánh xạ tới studentUid (${Array.from(
          liveLocalUids
        ).join(", ")}) khác với studentUid='${expectedStudentUid}' của mã LMS '${boundLmsId}'. Đã chặn ghi điểm.`,
      };
    }
    const preLocalUids = params.preFlightSnap?.studentUidsByStudentId.get(stuId);
    if (preLocalUids && Array.from(preLocalUids).some((uid) => uid !== expectedStudentUid)) {
      return {
        ok: false,
        reason: `[Identity Guard] Xung đột danh sách học viên tiền kiểm: mã cục bộ '${stuId}' ánh xạ tới studentUid (${Array.from(
          preLocalUids
        ).join(", ")}) khác với studentUid='${expectedStudentUid}' của mã LMS '${boundLmsId}'. Đã chặn ghi điểm.`,
      };
    }
  }

  // Reverse uniqueness check on BOTH liveSnap and preFlightSnap:
  // ensure no OTHER LMS student ID claims expectedStudentUid (1-to-1 bijection)
  const formatForeignOwnerError = (stageLabel: string, foreignOwners: string[]): string => {
    if (
      !boundLmsId &&
      /^STU_/i.test(stuId) &&
      foreignOwners.length === 1 &&
      HEX_24_OBJECT_ID_RE.test(foreignOwners[0])
    ) {
      return `[Identity Guard] Hồ sơ cục bộ '${stuId}' ('${params.fullName}') chưa được gắn mã LMS cố định (lmsStudentId), nên chưa thể đối chiếu an toàn với mã LMS '${foreignOwners[0]}' (studentUid='${expectedStudentUid}'). Đã chặn ghi điểm — vui lòng bấm 'Đồng bộ lớp' để cập nhật mã học viên LMS rồi thử lại.`;
    }
    return `[Identity Guard] Xung đột ánh xạ học viên trên danh sách LMS ${stageLabel}: studentUid='${expectedStudentUid}' được gán cho học viên khác (${foreignOwners.join(
      ", "
    )}), không khớp duy nhất với '${rosterIdLabel}' ('${params.fullName}'). Đã chặn ghi điểm.`;
  };

  const liveOwnersOfUid = params.liveSnap.studentIdsByStudentUid.get(expectedStudentUid);
  if (liveOwnersOfUid) {
    const foreignLiveOwners = Array.from(liveOwnersOfUid).filter((id) => id !== rosterId);
    if (foreignLiveOwners.length > 0) {
      return {
        ok: false,
        reason: formatForeignOwnerError("trực tiếp", foreignLiveOwners),
      };
    }
  }
  const preFlightOwnersOfUid =
    params.preFlightSnap?.studentIdsByStudentUid.get(expectedStudentUid);
  if (preFlightOwnersOfUid) {
    const foreignPreOwners = Array.from(preFlightOwnersOfUid).filter((id) => id !== rosterId);
    if (foreignPreOwners.length > 0) {
      return {
        ok: false,
        reason: formatForeignOwnerError("tiền kiểm", foreignPreOwners),
      };
    }
  }

  return { ok: true, expectedStudentUid };
}

function sanitizeErrorMessage(err: unknown, extraSecrets: string[]): string {
  const raw = err instanceof Error ? err.message : String(err ?? "Unknown error");
  return redactErrorMessage(stripAnsiCodes(raw), extraSecrets).trim();
}

function checkLiveStudentActiveInSqlite(params: {
  stuId: string;
  classId: string;
  classCode: string;
  fullName: string;
  hadInitialStudentRow: boolean;
}): { ok: true } | { ok: false; reason: string } {
  const liveStu =
    typeof studentRepo?.findOne === "function"
      ? studentRepo.findOne(params.stuId, params.classId)
      : undefined;
  if (
    liveStu &&
    liveStu.classId &&
    String(liveStu.classId).trim().toUpperCase() !== params.classId
  ) {
    return {
      ok: false,
      reason: `[Integrity Violation] Học viên '${params.stuId}' không thuộc lớp '${params.classId}'.`,
    };
  }
  if (liveStu && liveStu.isActive === 0) {
    return {
      ok: false,
      reason: `[Student Inactive] Học viên '${params.fullName}' (${params.stuId}) đã chuyển sang trạng thái nghỉ học (inactive) trong lớp ${params.classCode}.`,
    };
  }
  if (params.hadInitialStudentRow && !liveStu) {
    return {
      ok: false,
      reason: `[Student Missing] Hồ sơ học viên '${params.fullName}' (${params.stuId}) không còn tồn tại trong lớp ${params.classCode}.`,
    };
  }
  return { ok: true };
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
    if (
      isQueueStoppedError(err) ||
      isLmsAuthFailureError(err) ||
      isLmsTransientAuthError(err)
    ) {
      throw err;
    }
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
      if (
        isQueueStoppedError(legacyNoteErr) ||
        isLmsAuthFailureError(legacyNoteErr) ||
        isLmsTransientAuthError(legacyNoteErr)
      ) {
        throw legacyNoteErr;
      }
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
      if (
        isQueueStoppedError(legacyErr) ||
        isLmsAuthFailureError(legacyErr) ||
        isLmsTransientAuthError(legacyErr)
      ) {
        throw legacyErr;
      }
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
  const studentUidsByStudentId = new Map<string, Set<string>>();
  const studentIdsByStudentUid = new Map<string, Set<string>>();
  for (const st of students) {
    const sid = normalizeLmsRosterStudentId(st?.id);
    const uid = String(st?.studentUid ?? "").trim();
    if (sid && uid) {
      let uids = studentUidsByStudentId.get(sid);
      if (!uids) {
        uids = new Set<string>();
        studentUidsByStudentId.set(sid, uids);
      }
      uids.add(uid);

      let sids = studentIdsByStudentUid.get(uid);
      if (!sids) {
        sids = new Set<string>();
        studentIdsByStudentUid.set(uid, sids);
      }
      sids.add(sid);

      if (uids.size === 1) {
        studentUidByStudentId.set(sid, uid);
      } else {
        studentUidByStudentId.delete(sid);
      }
    }
  }

  return {
    lessons,
    students,
    submissions,
    lessonById,
    submissionsById,
    studentUidByStudentId,
    studentUidsByStudentId,
    studentIdsByStudentUid,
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
  expectedStudentUid?: string;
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

  const liveStudent =
    typeof studentRepo?.findOne === "function"
      ? studentRepo.findOne(stuId, classId)
      : undefined;
  if (
    liveStudent &&
    liveStudent.classId &&
    String(liveStudent.classId).trim().toUpperCase() !== classId
  ) {
    return {
      ok: false,
      invalidated: false,
      reason: `[Integrity Violation] Học viên '${stuId}' không thuộc lớp '${classId}'.`,
    };
  }
  if (liveStudent && liveStudent.isActive === 0) {
    return {
      ok: false,
      invalidated: false,
      reason: `[Student Inactive] Học viên '${params.fullName}' (${stuId}) đã chuyển sang trạng thái nghỉ học (inactive) trong lớp ${classCode}. Đã hủy thao tác chấm bài.`,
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
  const boundLmsRes = resolveBoundLmsStudentIdForHomework({
    stuId,
    classId,
    fullName: params.fullName,
    studentRecord: liveStudent,
  });
  if (!boundLmsRes.ok) {
    return {
      ok: false,
      invalidated: false,
      reason: boundLmsRes.reason,
    };
  }
  const uidResolution = resolveVerifiedExpectedStudentUid({
    stuId,
    boundLmsStudentId: boundLmsRes.boundLmsStudentId,
    fullName: params.fullName,
    cachedUid: params.expectedStudentUid,
    liveSnap,
  });
  if (!uidResolution.ok) {
    return {
      ok: false,
      invalidated: false,
      reason: uidResolution.reason,
    };
  }
  const expectedStudentUid = uidResolution.expectedStudentUid;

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
  const expectedLessonIdClean = String(params.expectedLessonId || "").trim();
  const hasOwnLessonIdProp = Object.prototype.hasOwnProperty.call(liveSub, "lessonId");
  if (expectedLessonIdClean || hasOwnLessonIdProp) {
    const liveLid = String(liveSub.lessonId ?? "").trim();
    if (!liveLid) {
      return {
        ok: false,
        invalidated: false,
        reason: `[Identity Guard] Bài nộp '${subId}' của '${params.fullName}' trên MindX LMS thiếu trường lessonId — đã chặn lưu điểm.`,
      };
    }
    if (expectedLessonIdClean && liveLid !== expectedLessonIdClean) {
      return {
        ok: false,
        invalidated: false,
        reason: `[Identity Guard] Bài nộp '${subId}' trên LMS thuộc cột lessonId='${liveLid}', không khớp cột '${expectedLessonIdClean}'.`,
      };
    }
  }
  const liveUid = String(liveSub.studentUid ?? "").trim();
  if (!liveUid) {
    return {
      ok: false,
      invalidated: false,
      reason: `[Identity Guard] Bài nộp '${subId}' của '${params.fullName}' trên MindX LMS thiếu trường studentUid — đã chặn lưu điểm.`,
    };
  }
  if (liveUid !== expectedStudentUid) {
    return {
      ok: false,
      invalidated: false,
      reason: `[Identity Guard] Bài nộp '${subId}' trên LMS thuộc studentUid='${liveUid}', không khớp học viên '${params.fullName}' (${expectedStudentUid}).`,
    };
  }

  const liveStatus = String(liveSub.status || "").trim().toUpperCase();
  if (!liveStatus || liveStatus === "NOT_SUBMITTED") {
    return {
      ok: false,
      invalidated: false,
      reason: `[Identity Guard] Bài nộp '${subId}' của '${params.fullName}' đang có trạng thái '${liveStatus || "TRỐNG"}' trên LMS — đã hủy lưu điểm.`,
    };
  }

  if (liveStatus === "MARKED") {
    const recDecision: "GRADE" | "REDO" =
      params.approvedRecord.decision === "REDO" ? "REDO" : "GRADE";
    const recEffectiveScore =
      typeof params.approvedRecord.teacherOverrideScore === "number" &&
      Number.isFinite(params.approvedRecord.teacherOverrideScore)
        ? params.approvedRecord.teacherOverrideScore
        : Number(params.approvedRecord.calculatedScore ?? 0);
    const recIntScore = Math.round(recEffectiveScore);
    const recRendered = renderSafeFeedbackHtmlForLms(params.approvedRecord.feedbackHtml);
    const noteReadable = isNoteReadableOnSnapshot(liveSnap, liveSub);
    const noteMatches =
      noteReadable &&
      typeof liveSub.note === "string" &&
      doesNormalizedNoteMatch({
        actualRaw: liveSub.note,
        expectedHtml: params.approvedRecord.feedbackHtml || "",
        expectedPlainLines: recRendered.plainLines,
        actualIsPlainEditorText: false,
      });
    const scoreMatches =
      recDecision === "GRADE" && isStrictNumericScoreEqual(liveSub.score, recIntScore);
    if (!scoreMatches || (noteReadable && !noteMatches)) {
      return {
        ok: false,
        invalidated: false,
        reason: `[LMS Conflict - Already Graded] Bài nộp '${subId}' của '${params.fullName}' đã được chấm trên MindX LMS (MARKED, score=${String(
          liveSub.score
        )}) khác với bản duyệt (${
          recDecision === "GRADE" ? `${recIntScore}/100` : "REDO"
        }). Đã hủy bấm Lưu để bảo toàn điểm hiện có trên LMS.`,
      };
    }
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

  return { ok: true, liveSub, expectedStudentUid };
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

  // [Audit v3.9.35 I17] Distinguish omitted submissionId/submissionIds (valid batch)
  // from explicitly provided blank/null/whitespace/empty values -> fail closed with 0 writes.
  const hasExplicitSubmissionId =
    Object.prototype.hasOwnProperty.call(options, "submissionId") &&
    options.submissionId !== undefined;
  let normalizedSubmissionId: string | undefined;
  if (hasExplicitSubmissionId) {
    if (
      typeof options.submissionId !== "string" ||
      options.submissionId.trim().length === 0
    ) {
      const msg =
        "[HomeworkGradeWorker] submissionId được truyền nhưng rỗng/không hợp lệ — đã chặn để tránh tự động mở rộng thành chấm hàng loạt.";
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
    normalizedSubmissionId = options.submissionId.trim();
  }

  const hasExplicitSubmissionIds =
    Object.prototype.hasOwnProperty.call(options, "submissionIds") &&
    options.submissionIds !== undefined;
  let normalizedSubmissionIds: string[] | undefined;
  if (hasExplicitSubmissionIds) {
    if (
      !Array.isArray(options.submissionIds) ||
      options.submissionIds.length === 0 ||
      options.submissionIds.some(
        (id: unknown) => typeof id !== "string" || id.trim().length === 0
      )
    ) {
      const msg =
        "[HomeworkGradeWorker] submissionIds được truyền nhưng rỗng/không hợp lệ — đã chặn để tránh tự động mở rộng thành chấm hàng loạt.";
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
    normalizedSubmissionIds = Array.from(
      new Set(options.submissionIds.map((id) => id.trim()))
    );
  }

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
  const missingRequestedIds: string[] = [];
  const hasExplicitTargetFilter = Boolean(
    normalizedSubmissionId || normalizedSubmissionIds
  );
  const explicitRequestedIds: string[] = hasExplicitTargetFilter
    ? Array.from(
        new Set([
          ...(normalizedSubmissionId ? [normalizedSubmissionId] : []),
          ...(normalizedSubmissionIds || []),
        ])
      )
    : [];
  if (hasExplicitTargetFilter) {
    for (const sid of explicitRequestedIds) {
      if (otherColSubIds.has(sid)) {
        throw new LmsWriteStrictError(
          `[Integrity Violation] submissionId '${sid}' thuộc cột bài tập khác trên bảng điểm LMS, không khớp cột đang chọn (${
            expectedLessonId || sessionId
          }).`
        );
      }
      const one = homeworkSubmissionRepo.findBySubmissionId(sid);
      if (one) {
        if (one.classId !== classId || one.sessionId !== sessionId) {
          throw new LmsWriteStrictError(
            `[Integrity Violation] submissionId '${sid}' thuộc (${one.classId}, ${one.sessionId}), không thuộc (${classId}, ${sessionId}).`
          );
        }
        candidates.push(one);
      } else {
        missingRequestedIds.push(sid);
      }
    }
  } else {
    candidates = homeworkSubmissionRepo
      .findBySession(classId, sessionId)
      .filter((r) => !otherColSubIds.has(r.submissionId));
  }

  const missingRequestedResults: GradeWorkerItemResult[] = missingRequestedIds.map(
    (missingId) => ({
      submissionId: missingId,
      studentId: "",
      fullName: missingId,
      decision: "GRADE",
      effectiveScore: 0,
      success: false,
      verified: false,
      error: `Không tìm thấy bài nộp '${missingId}' trong dữ liệu chấm bài cục bộ của buổi học ${sessionId}.`,
    })
  );

  const expectedTargetBySubId = new Map<string, ExpectedHomeworkSaveTarget>();
  if (Array.isArray(options.expectedTargets)) {
    for (const et of options.expectedTargets) {
      if (et && typeof et.submissionId === "string" && et.submissionId.trim()) {
        expectedTargetBySubId.set(et.submissionId.trim(), {
          submissionId: et.submissionId.trim(),
          expectedContentHash: String(et.expectedContentHash || "").trim(),
          expectedDraftVersion: Math.floor(Number(et.expectedDraftVersion)),
          expectedSubmissionVersionToken: String(et.expectedSubmissionVersionToken || "").trim(),
        });
      }
    }
  }

  // Defensive scope guard (Finding B): NEVER silently expand expectedTargets to whole session!
  if (!isVerifyOnly && expectedTargetBySubId.size > 0) {
    if (!hasExplicitTargetFilter) {
      throw new LmsWriteStrictError(
        "[Scope Violation] Không được truyền expectedTargets khi thiếu submissionId hoặc submissionIds — đã chặn để không tự động mở rộng ra toàn buổi học (0 mutation)."
      );
    }
    const missingInTargets = explicitRequestedIds.filter((id) => !expectedTargetBySubId.has(id));
    const extraInTargets = Array.from(expectedTargetBySubId.keys()).filter(
      (id) => !explicitRequestedIds.includes(id)
    );
    if (missingInTargets.length > 0 || extraInTargets.length > 0) {
      throw new LmsWriteStrictError(
        "[Scope Violation] Danh sách expectedTargets không khớp 1-1 với submissionId/submissionIds được yêu cầu (0 mutation)."
      );
    }
  }

  // Pre-batch snapshot binding gate (#01): check EVERY expectedTarget against fresh SQLite BEFORE any LMS query/mutation!
  if (!isVerifyOnly && expectedTargetBySubId.size > 0) {
    const preBatchConflictResults: GradeWorkerItemResult[] = [];
    let firstConflictedId: string | undefined;
    for (const [sid, expected] of expectedTargetBySubId.entries()) {
      const freshRec = homeworkSubmissionRepo.findBySubmissionId(sid);
      const mismatchErr = verifyExpectedHomeworkTarget(freshRec, expected);
      if (mismatchErr) {
        if (!firstConflictedId) firstConflictedId = sid;
        const dbStu =
          freshRec && typeof studentRepo?.findOne === "function"
            ? studentRepo.findOne(freshRec.studentId, classId)
            : undefined;
        const effScore =
          freshRec &&
          typeof freshRec.teacherOverrideScore === "number" &&
          Number.isFinite(freshRec.teacherOverrideScore)
            ? freshRec.teacherOverrideScore
            : Number(freshRec?.calculatedScore ?? 0);
        preBatchConflictResults.push({
          submissionId: sid,
          studentId: freshRec?.studentId || "",
          fullName: dbStu?.fullName || freshRec?.studentId || sid,
          decision: freshRec?.decision === "REDO" ? "REDO" : "GRADE",
          effectiveScore: Number.isFinite(effScore) ? effScore : 0,
          success: false,
          verified: false,
          conflict: true,
          error: mismatchErr,
        });
      }
    }
    if (preBatchConflictResults.length > 0) {
      const remainingIds = Array.from(expectedTargetBySubId.keys()).filter(
        (sid) => !preBatchConflictResults.some((r) => r.submissionId === sid)
      );
      for (const remId of remainingIds) {
        const remRec = homeworkSubmissionRepo.findBySubmissionId(remId);
        const remStu =
          remRec && typeof studentRepo?.findOne === "function"
            ? studentRepo.findOne(remRec.studentId, classId)
            : undefined;
        preBatchConflictResults.push({
          submissionId: remId,
          studentId: remRec?.studentId || "",
          fullName: remStu?.fullName || remRec?.studentId || remId,
          decision: remRec?.decision === "REDO" ? "REDO" : "GRADE",
          effectiveScore:
            remRec && typeof remRec.teacherOverrideScore === "number"
              ? remRec.teacherOverrideScore
              : Number(remRec?.calculatedScore ?? 0),
          success: false,
          verified: false,
          aborted: true,
          error: `Đã dừng trước khi đẩy lên LMS (0 mutation) do bài nộp '${firstConflictedId}' bị xung đột phiên bản duyệt.`,
        });
      }
      jobLogRepo.add({
        jobId,
        jobType: "SAVE_HOMEWORK_GRADES",
        classId,
        sessionId,
        submissionId: firstConflictedId,
        level: "WARN",
        message: `[LMS API Write] [Pre-Batch Snapshot Conflict] ${preBatchConflictResults[0].error}`,
      });
      return {
        classId,
        classCode,
        sessionId,
        totalCandidates: expectedTargetBySubId.size,
        savedCount: 0,
        verifiedCount: 0,
        failedCount: preBatchConflictResults.filter((r) => r.conflict).length,
        pendingVerificationCount: 0,
        skippedRedoLockedCount: 0,
        aborted: remainingIds.length > 0,
        abortedCount: remainingIds.length,
        conflict: true,
        conflictedSubmissionId: firstConflictedId,
        processedSubmissionIds: [],
        remainingSubmissionIds: remainingIds,
        results: preBatchConflictResults,
      };
    }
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

  const nonActionableRequestedResults: GradeWorkerItemResult[] =
    hasExplicitTargetFilter && !isVerifyOnly
      ? candidates
          .filter(
            (r) =>
              r.status !== "APPROVED" &&
              !(r.status === "FAILED" && Boolean(r.contentHash)) &&
              !(r.status === "PENDING_VERIFICATION" && Boolean(r.contentHash))
          )
          .map((r) => {
            const stu =
              typeof studentRepo?.findOne === "function"
                ? studentRepo.findOne(r.studentId, classId)
                : undefined;
            const effScore =
              typeof r.teacherOverrideScore === "number" && Number.isFinite(r.teacherOverrideScore)
                ? r.teacherOverrideScore
                : Number(r.calculatedScore ?? 0);
            return {
              submissionId: r.submissionId,
              studentId: r.studentId,
              fullName: stu?.fullName || r.studentId,
              decision: r.decision === "REDO" ? "REDO" : "GRADE",
              effectiveScore: Number.isFinite(effScore) ? effScore : 0,
              success: false,
              verified: false,
              error: `Bài nộp '${r.submissionId}' hiện ở trạng thái '${r.status}' (chưa được duyệt hoặc thiếu mã băm duyệt) — không thể đẩy lên LMS.`,
            };
          })
      : [];
  const unresolvedRequestedResults = [
    ...missingRequestedResults,
    ...nonActionableRequestedResults,
  ];

  // Batch mode skips cached REDO-locked GRADE submissions up front; live pre-flight also checks fresh LMS status.
  // PENDING_VERIFICATION items are never skipped here because they only perform read-only re-verification.
  const skippedRedoLockedInBatch: HomeworkSubmissionRecord[] = [];
  const actionable =
    hasExplicitTargetFilter || deferredMatrixError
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
    if (unresolvedRequestedResults.length > 0) {
      jobLogRepo.add({
        jobId,
        jobType: "SAVE_HOMEWORK_GRADES",
        classId,
        sessionId,
        level: "ERROR",
        message: `[LMS API Write] Có ${unresolvedRequestedResults.length} bài nộp được chỉ định không đủ điều kiện lưu lên LMS: ${unresolvedRequestedResults
          .map((r) => `${r.submissionId} (${r.error})`)
          .join("; ")}.`,
      });
    } else {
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
    }
    return {
      classId,
      classCode,
      sessionId,
      totalCandidates: candidates.length + missingRequestedResults.length,
      savedCount: 0,
      verifiedCount: 0,
      failedCount: unresolvedRequestedResults.length,
      pendingVerificationCount: 0,
      skippedRedoLockedCount,
      results: unresolvedRequestedResults,
    };
  }

  if (deferredMatrixError) {
    throw new LmsWriteStrictError(deferredMatrixError);
  }

  // Pre-flight batch validation across ALL non-PENDING_VERIFICATION actionable rows BEFORE 1st mutation (#06)
  // Guarantees a batch like [valid, 80.5] or [valid, inactive] fails closed with 0 LMS writes!
  if (!isVerifyOnly) {
    const preFlightFailures: GradeWorkerItemResult[] = [];
    const preFlightFailedIds = new Set<string>();
    let preFlightHadConflict = false;
    let preFlightFirstConflictId: string | undefined;

    for (const item of actionable) {
      const fresh = homeworkSubmissionRepo.findBySubmissionId(item.submissionId) || item;
      if (fresh.status === "PENDING_VERIFICATION") continue;

      const subId = fresh.submissionId;
      const stuId = fresh.studentId;
      const dbStu =
        typeof studentRepo?.findOne === "function"
          ? studentRepo.findOne(stuId, classId)
          : undefined;
      const fullName = dbStu?.fullName || stuId;
      const decision: "GRADE" | "REDO" = fresh.decision === "REDO" ? "REDO" : "GRADE";
      const effScore =
        typeof fresh.teacherOverrideScore === "number" &&
        Number.isFinite(fresh.teacherOverrideScore)
          ? fresh.teacherOverrideScore
          : Number(fresh.calculatedScore ?? 0);

      let errMsg: string | null = null;
      let isConflict = false;

      if (fresh.parseStatus === "PARSE_ERROR" && !isAuthorizedManualParseErrorRecord(fresh, decision)) {
        errMsg = `Bài nộp '${subId}' đang ở trạng thái PARSE_ERROR, cấm tự động ghi điểm hoặc yêu cầu làm lại lên LMS.`;
      } else if (
        dbStu &&
        dbStu.classId &&
        String(dbStu.classId).trim().toUpperCase() !== classId
      ) {
        errMsg = `[Integrity Violation] Học viên '${stuId}' không thuộc lớp '${classId}'.`;
      } else if (dbStu && dbStu.isActive === 0) {
        errMsg = `Học viên '${fullName}' (${stuId}) không còn ở trạng thái active trong lớp ${classCode}.`;
      } else if (!verifyHomeworkContentIntegrity(fresh)) {
        homeworkSubmissionRepo.upsert({
          ...fresh,
          status: "WAITING_APPROVAL",
          verifiedAt: null,
          errorMessage:
            "Nội dung điểm hoặc nhận xét đã thay đổi sau khi duyệt (Hash Drift). Vui lòng duyệt lại.",
        });
        errMsg = `Nội dung chấm bài '${subId}' của '${fullName}' đã bị chỉnh sửa sau khi duyệt (Hash Drift). Đã hạ về WAITING_APPROVAL.`;
      } else if (!Number.isFinite(effScore) || effScore < 0 || effScore > 100) {
        errMsg = `Điểm số của '${fullName}' (${effScore}) không hợp lệ (ngoài khoảng 0-100).`;
      } else if (decision === "GRADE" && !Number.isInteger(effScore)) {
        errMsg = `Điểm chấm của '${fullName}' trên MindX LMS bắt buộc là số nguyên 0..100 (hiện tại: ${effScore}).`;
      } else if (isCheckpointColumn && decision === "REDO") {
        errMsg = `Bài kiểm tra Checkpoint của '${fullName}' trên MindX LMS khóa tùy chọn Yêu cầu làm lại (REDO). Chỉ hỗ trợ Chấm điểm (MARK).`;
      } else {
        const expected = expectedTargetBySubId.get(subId);
        if (expected) {
          const targetMismatch = verifyExpectedHomeworkTarget(fresh, expected);
          if (targetMismatch) {
            errMsg = targetMismatch;
            isConflict = true;
          }
        }
      }

      if (errMsg) {
        preFlightFailedIds.add(subId);
        if (isConflict) {
          preFlightHadConflict = true;
          if (!preFlightFirstConflictId) preFlightFirstConflictId = subId;
        }
        jobLogRepo.add({
          jobId,
          jobType: "SAVE_HOMEWORK_GRADES",
          classId,
          sessionId,
          studentId: stuId,
          submissionId: subId,
          level: "ERROR",
          message: `[LMS API Write] [Pre-Flight Validation] ${errMsg}`,
        });
        preFlightFailures.push({
          submissionId: subId,
          studentId: stuId,
          fullName,
          decision,
          effectiveScore: Number.isFinite(effScore) ? effScore : 0,
          success: false,
          verified: false,
          ...(isConflict ? { conflict: true } : {}),
          error: errMsg,
        });
      }
    }

    if (preFlightFailures.length > 0) {
      const heldBackResults: GradeWorkerItemResult[] = [];
      const remainingIds: string[] = [];
      for (const item of actionable) {
        if (preFlightFailedIds.has(item.submissionId)) continue;
        const dbStu =
          typeof studentRepo?.findOne === "function"
            ? studentRepo.findOne(item.studentId, classId)
            : undefined;
        const effScore =
          typeof item.teacherOverrideScore === "number" &&
          Number.isFinite(item.teacherOverrideScore)
            ? item.teacherOverrideScore
            : Number(item.calculatedScore ?? 0);
        remainingIds.push(item.submissionId);
        heldBackResults.push({
          submissionId: item.submissionId,
          studentId: item.studentId,
          fullName: dbStu?.fullName || item.studentId,
          decision: item.decision === "REDO" ? "REDO" : "GRADE",
          effectiveScore: Number.isFinite(effScore) ? effScore : 0,
          success: false,
          verified: false,
          aborted: true,
          error: `Đã chặn toàn lô trước khi gửi lệnh lên LMS (0 mutation) vì có ${preFlightFailures.length} bài không hợp lệ trong lô.`,
        });
      }
      const allResults = [
        ...preFlightFailures,
        ...heldBackResults,
        ...unresolvedRequestedResults,
      ];
      return {
        classId,
        classCode,
        sessionId,
        totalCandidates: candidates.length + missingRequestedResults.length,
        savedCount: 0,
        verifiedCount: 0,
        failedCount: preFlightFailures.length + unresolvedRequestedResults.length,
        pendingVerificationCount: 0,
        skippedRedoLockedCount,
        ...(heldBackResults.length > 0
          ? { aborted: true, abortedCount: heldBackResults.length }
          : {}),
        ...(preFlightHadConflict
          ? { conflict: true, conflictedSubmissionId: preFlightFirstConflictId }
          : {}),
        processedSubmissionIds: [],
        remainingSubmissionIds: remainingIds,
        results: allResults,
      };
    }
  }

  let markedBy = options.markedByOverride?.trim() || "";
  if (!markedBy && !options.authTokenOverride?.trim()) {
    try {
      const tokRec = await lmsHttpClient.getValidTokenRecord("TEACHER");
      if (tokRec?.userId && String(tokRec.userId).trim()) {
        markedBy = String(tokRec.userId).trim();
      }
    } catch (tokErr) {
      if (
        isQueueStoppedError(tokErr) ||
        isLmsAuthFailureError(tokErr) ||
        isLmsTransientAuthError(tokErr)
      ) {
        throw tokErr;
      }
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
    if (
      isQueueStoppedError(setupErr) ||
      isLmsAuthFailureError(setupErr) ||
      isLmsTransientAuthError(setupErr)
    ) {
      throw setupErr;
    }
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
  let aborted = false;
  let abortedCount = 0;
  let conflict = false;
  let conflictedSubmissionId: string | undefined;
  const processedSubmissionIds: string[] = [];
  const remainingSubmissionIds: string[] = [];

  const pushAbortedRemainingItems = (startIdx: number, reasonText: string) => {
    for (let remIdx = startIdx; remIdx < actionable.length; remIdx++) {
      const rem = actionable[remIdx];
      const remStu =
        typeof studentRepo?.findOne === "function"
          ? studentRepo.findOne(rem.studentId, classId)
          : undefined;
      const remScore =
        typeof rem.teacherOverrideScore === "number" && Number.isFinite(rem.teacherOverrideScore)
          ? rem.teacherOverrideScore
          : Number(rem.calculatedScore ?? 0);
      aborted = true;
      abortedCount++;
      failedCount++;
      remainingSubmissionIds.push(rem.submissionId);
      results.push({
        submissionId: rem.submissionId,
        studentId: rem.studentId,
        fullName: remStu?.fullName || rem.studentId,
        decision: rem.decision === "REDO" ? "REDO" : "GRADE",
        effectiveScore: Number.isFinite(remScore) ? remScore : 0,
        success: false,
        verified: false,
        aborted: true,
        error: reasonText,
      });
    }
  };

  for (let itemIdx = 0; itemIdx < actionable.length; itemIdx++) {
    const initialRecord = actionable[itemIdx];
    if ((process as any).__mindxQueueStopped === true) {
      pushAbortedRemainingItems(itemIdx, "Đã dừng theo lệnh Stop Bot trước khi đẩy lên LMS.");
      break;
    }

    const subId = initialRecord.submissionId;
    const stuId = initialRecord.studentId;
    const dbStudent =
      typeof studentRepo?.findOne === "function"
        ? studentRepo.findOne(stuId, classId)
        : undefined;
    const fullName = dbStudent?.fullName || stuId;

    const freshRecordFromDb = homeworkSubmissionRepo.findBySubmissionId(subId);
    const expectedForLoopStart = expectedTargetBySubId.get(subId);
    // Finding C: Check approved snapshot binding at the VERY TOP of each iteration BEFORE Guardrail C
    // so mid-batch revert to WAITING_APPROVAL (or re-approval to another score) aborts remaining items immediately!
    if (!isVerifyOnly && expectedForLoopStart) {
      const loopStartTargetErr = verifyExpectedHomeworkTarget(
        freshRecordFromDb,
        expectedForLoopStart
      );
      if (loopStartTargetErr) {
        conflict = true;
        conflictedSubmissionId = subId;
        failedCount++;
        const loopEffScore =
          freshRecordFromDb &&
          typeof freshRecordFromDb.teacherOverrideScore === "number" &&
          Number.isFinite(freshRecordFromDb.teacherOverrideScore)
            ? freshRecordFromDb.teacherOverrideScore
            : Number(freshRecordFromDb?.calculatedScore ?? initialRecord.calculatedScore ?? 0);
        jobLogRepo.add({
          jobId,
          jobType: "SAVE_HOMEWORK_GRADES",
          classId,
          sessionId,
          studentId: stuId,
          submissionId: subId,
          level: "WARN",
          message: `[LMS API Write] [Per-Item Snapshot Conflict] ${loopStartTargetErr}`,
        });
        results.push({
          submissionId: subId,
          studentId: stuId,
          fullName,
          decision:
            (freshRecordFromDb?.decision || initialRecord.decision) === "REDO" ? "REDO" : "GRADE",
          effectiveScore: Number.isFinite(loopEffScore) ? loopEffScore : 0,
          success: false,
          verified: false,
          conflict: true,
          error: loopStartTargetErr,
        });
        pushAbortedRemainingItems(
          itemIdx + 1,
          `Đã dừng lưu do phát hiện xung đột phiên bản duyệt ở bài nộp '${subId}' trước đó — vui lòng tải lại và duyệt lại.`
        );
        break;
      }
    }

    const freshRecord = freshRecordFromDb || initialRecord;
    const isReadOnlyReverify = freshRecord.status === "PENDING_VERIFICATION";
    const approvedHash = freshRecord.contentHash || "";
    const effectiveScore =
      typeof freshRecord.teacherOverrideScore === "number" &&
      Number.isFinite(freshRecord.teacherOverrideScore)
        ? freshRecord.teacherOverrideScore
        : Number(freshRecord.calculatedScore ?? 0);
    const decision: "GRADE" | "REDO" = freshRecord.decision === "REDO" ? "REDO" : "GRADE";
    let ambiguousMutationFailure = false;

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
      if (!isReadOnlyReverify && dbStudent && dbStudent.isActive === 0) {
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
      if (decision === "GRADE" && !Number.isInteger(effectiveScore)) {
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
      const liveDbStudent =
        typeof studentRepo?.findOne === "function"
          ? studentRepo.findOne(stuId, classId)
          : dbStudent;
      const boundLmsRes = resolveBoundLmsStudentIdForHomework({
        stuId,
        classId,
        fullName,
        studentRecord: liveDbStudent,
      });
      if (!boundLmsRes.ok) {
        throw new Error(boundLmsRes.reason);
      }
      const boundLmsStudentId = boundLmsRes.boundLmsStudentId;
      const uidResolution = resolveVerifiedExpectedStudentUid({
        stuId,
        boundLmsStudentId,
        fullName,
        cachedUid:
          matrixStudentUidById.get(stuId) ||
          (boundLmsStudentId ? matrixStudentUidById.get(boundLmsStudentId) : undefined),
        liveSnap: liveItemSnap,
        preFlightSnap: livePreFlight,
      });
      if (!uidResolution.ok) {
        throw new Error(uidResolution.reason);
      }
      const expectedStudentUid = uidResolution.expectedStudentUid;

      if (liveSub.classId && resolvedLmsClassId) {
        const liveCid = String(liveSub.classId).trim();
        if (liveCid !== resolvedLmsClassId && liveCid.toUpperCase() !== classId) {
          throw new Error(
            `[Identity Guard] Bài nộp '${subId}' trên LMS thuộc classId='${liveCid}', không khớp lớp '${classCode}'.`
          );
        }
      }
      const liveLid = String(liveSub.lessonId ?? "").trim();
      if (!liveLid) {
        throw new Error(
          `[Identity Guard] Bài nộp '${subId}' của '${fullName}' trên MindX LMS thiếu trường lessonId — đã chặn lưu điểm.`
        );
      }
      if (expectedLessonId && liveLid !== expectedLessonId) {
        throw new Error(
          `[Identity Guard] Bài nộp '${subId}' trên LMS thuộc cột lessonId='${liveLid}', không khớp cột '${expectedLessonId}'.`
        );
      }
      const liveUid = String(liveSub.studentUid ?? "").trim();
      if (!liveUid) {
        throw new Error(
          `[Identity Guard] Bài nộp '${subId}' của '${fullName}' trên MindX LMS thiếu trường studentUid — đã chặn lưu điểm.`
        );
      }
      if (liveUid !== expectedStudentUid) {
        throw new Error(
          `[Identity Guard] Bài nộp '${subId}' trên LMS thuộc studentUid='${liveUid}', không khớp học viên '${fullName}' (${expectedStudentUid}).`
        );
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

        const liveStuReverify = checkLiveStudentActiveInSqlite({
          stuId,
          classId,
          classCode,
          fullName,
          hadInitialStudentRow: Boolean(dbStudent),
        });
        if (!liveStuReverify.ok) {
          const inactiveReverifyMsg = `[Reconciliation Required] ${liveStuReverify.reason} Không đánh dấu VERIFIED khi đối chiếu chỉ-đọc — giữ trạng thái PENDING_VERIFICATION để giáo viên kiểm tra thủ công trên LMS.`;
          homeworkSubmissionRepo.upsert({
            ...reverifyFinal,
            status: "PENDING_VERIFICATION",
            contentHash: approvedHash,
            verifiedAt: null,
            errorMessage: inactiveReverifyMsg,
          });
          failedCount++;
          pendingVerificationCount++;
          jobLogRepo.add({
            jobId,
            jobType: "SAVE_HOMEWORK_GRADES",
            classId,
            sessionId,
            studentId: stuId,
            submissionId: subId,
            level: "WARN",
            message: `[LMS API Write] ${inactiveReverifyMsg}`,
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
            error: inactiveReverifyMsg,
          });
          continue;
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

      // [Audit v3.9.35 I18] Pre-flight check when submission is ALREADY MARKED on LMS:
      // - If live score + note ALREADY match the approved grade/note -> verify cleanly WITHOUT sending a duplicate MarkStudentSubmission!
      // - If live score or note DIFFERS (e.g. teacher manually edited 90 -> 46, or already-graded with different score/note) ->
      //   STOP with conflict, preserve live LMS score, send 0 MarkStudentSubmission mutations!
      if (liveStatus === "MARKED") {
        const liveScoreMatchesApproved =
          decision === "GRADE" && isStrictNumericScoreEqual(liveSub.score, intScore);
        const liveNoteReadable = isNoteReadableOnSnapshot(liveItemSnap, liveSub);
        const liveNoteMatchesApproved =
          liveNoteReadable &&
          typeof liveSub.note === "string" &&
          doesNormalizedNoteMatch({
            actualRaw: liveSub.note,
            expectedHtml: freshRecord.feedbackHtml || "",
            expectedPlainLines: rendered.plainLines,
            actualIsPlainEditorText: false,
          });

        if (liveScoreMatchesApproved && liveNoteReadable && liveNoteMatchesApproved) {
          const liveStuAlreadyMarked = checkLiveStudentActiveInSqlite({
            stuId,
            classId,
            classCode,
            fullName,
            hadInitialStudentRow: Boolean(dbStudent),
          });
          if (!liveStuAlreadyMarked.ok) {
            throw new Error(
              `${liveStuAlreadyMarked.reason} Không đánh dấu VERIFIED cho bài nộp '${subId}'.`
            );
          }
          const alreadyMatchRecord = homeworkSubmissionRepo.findBySubmissionId(subId);
          if (
            !alreadyMatchRecord ||
            (alreadyMatchRecord.status !== "APPROVED" && alreadyMatchRecord.status !== "FAILED") ||
            !verifyHomeworkContentIntegrity(alreadyMatchRecord) ||
            alreadyMatchRecord.contentHash !== approvedHash
          ) {
            throw new Error(
              `Nội dung bài chấm '${subId}' đã bị chỉnh sửa trong lúc đối chiếu điểm đã lưu trên LMS. Giữ nguyên bản mới để duyệt lại.`
            );
          }
          const alreadyVerifyUpdate = homeworkSubmissionRepo.markVerified(subId, approvedHash);
          if (!alreadyVerifyUpdate || alreadyVerifyUpdate.changes !== 1) {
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
            message: `[LMS API Write] Bài nộp '${subId}' của ${fullName} đã khớp sẵn điểm (${intScore}/100) & nhận xét trên LMS — nâng VERIFIED chỉ-đọc (0 mutation trùng).`,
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

        if (liveScoreMatchesApproved && !liveNoteReadable) {
          const alreadyPendingMsg = `[Unverified Readback] Bài nộp '${subId}' của '${fullName}' đã ở trạng thái MARKED (${intScore}/100) trên LMS nhưng truy vấn (${liveItemSnap.queryVariant}) không đọc được nhận xét (note). Đã chuyển sang PENDING_VERIFICATION và chặn gửi lại mutation trùng.`;
          const curForAlreadyPending = homeworkSubmissionRepo.findBySubmissionId(subId);
          if (
            curForAlreadyPending &&
            (curForAlreadyPending.status === "APPROVED" ||
              curForAlreadyPending.status === "FAILED") &&
            verifyHomeworkContentIntegrity(curForAlreadyPending) &&
            curForAlreadyPending.contentHash === approvedHash
          ) {
            homeworkSubmissionRepo.upsert({
              ...curForAlreadyPending,
              status: "PENDING_VERIFICATION",
              contentHash: approvedHash,
              verifiedAt: null,
              errorMessage: alreadyPendingMsg,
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
            message: `[LMS API Write] ${alreadyPendingMsg}`,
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
            error: alreadyPendingMsg,
          });
          continue;
        }

        const alreadyGradedConflictMsg = `[LMS Conflict - Already Graded] Bài nộp '${subId}' của '${fullName}' đã được chấm trên MindX LMS (MARKED, điểm hiện tại=${String(
          liveSub.score
        )}) khác với bản duyệt cục bộ (${
          decision === "GRADE" ? `${intScore}/100` : "REDO"
        }). Đã dừng lưu (0 mutation) để bảo toàn điểm trên LMS — vui lòng tải lại và kiểm tra trước khi chấm đè.`;
        const curOnConflict = homeworkSubmissionRepo.findBySubmissionId(subId);
        if (
          curOnConflict &&
          (curOnConflict.status === "APPROVED" || curOnConflict.status === "FAILED") &&
          curOnConflict.contentHash === approvedHash
        ) {
          homeworkSubmissionRepo.upsert({
            ...curOnConflict,
            status: "WAITING_APPROVAL",
            contentHash: "",
            verifiedAt: null,
            errorMessage: alreadyGradedConflictMsg,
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
          message: `[LMS API Write] ${alreadyGradedConflictMsg}`,
        });
        results.push({
          submissionId: subId,
          studentId: stuId,
          fullName,
          decision,
          effectiveScore: intScore,
          success: false,
          verified: false,
          error: alreadyGradedConflictMsg,
        });
        continue;
      }

      // Live REDO-lock handling (parity with MindX LMS Modal disabled MARK radio)
      if (liveStatus === "REDO" && decision === "GRADE") {
        if (!hasExplicitTargetFilter) {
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

      // [v3.9.61 #02] Pre-write REDO idempotency: when LMS ALREADY shows REDO on the exact same
      // submission version (no drift) and the normalized note ALREADY matches, verify read-only
      // WITHOUT sending a duplicate RequestRedoSubmission mutation!
      if (liveStatus === "REDO" && decision === "REDO") {
        const liveNoteReadable = isNoteReadableOnSnapshot(liveItemSnap, liveSub);
        const liveNoteMatchesApproved =
          liveNoteReadable &&
          typeof liveSub.note === "string" &&
          doesNormalizedNoteMatch({
            actualRaw: liveSub.note,
            expectedHtml: freshRecord.feedbackHtml || "",
            expectedPlainLines: rendered.plainLines,
            actualIsPlainEditorText: false,
          });
        if (liveNoteReadable && liveNoteMatchesApproved) {
          const liveStuAlreadyRedo = checkLiveStudentActiveInSqlite({
            stuId,
            classId,
            classCode,
            fullName,
            hadInitialStudentRow: Boolean(dbStudent),
          });
          if (!liveStuAlreadyRedo.ok) {
            const inactiveRedoMsg = `[Reconciliation Required] Bài nộp '${subId}' của '${fullName}' đã ở trạng thái REDO khớp nhận xét trên LMS nhưng ${liveStuAlreadyRedo.reason} Đã khóa PENDING_VERIFICATION (giữ mã băm, 0 mutation trùng).`;
            const curRedoInactive = homeworkSubmissionRepo.findBySubmissionId(subId);
            if (
              curRedoInactive &&
              (curRedoInactive.status === "APPROVED" || curRedoInactive.status === "FAILED") &&
              verifyHomeworkContentIntegrity(curRedoInactive) &&
              curRedoInactive.contentHash === approvedHash
            ) {
              homeworkSubmissionRepo.upsert({
                ...curRedoInactive,
                status: "PENDING_VERIFICATION",
                contentHash: approvedHash,
                verifiedAt: null,
                errorMessage: inactiveRedoMsg,
              });
            }
            failedCount++;
            pendingVerificationCount++;
            jobLogRepo.add({
              jobId,
              jobType: "SAVE_HOMEWORK_GRADES",
              classId,
              sessionId,
              studentId: stuId,
              submissionId: subId,
              level: "WARN",
              message: `[LMS API Write] ${inactiveRedoMsg}`,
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
              error: inactiveRedoMsg,
            });
            continue;
          }
          const alreadyRedoRecord = homeworkSubmissionRepo.findBySubmissionId(subId);
          if (
            !alreadyRedoRecord ||
            (alreadyRedoRecord.status !== "APPROVED" && alreadyRedoRecord.status !== "FAILED") ||
            !verifyHomeworkContentIntegrity(alreadyRedoRecord) ||
            alreadyRedoRecord.contentHash !== approvedHash
          ) {
            throw new Error(
              `Nội dung bài chấm '${subId}' đã bị chỉnh sửa trong lúc đối chiếu trạng thái REDO trên LMS. Giữ nguyên bản mới để duyệt lại.`
            );
          }
          const expectedForAlreadyRedo = expectedTargetBySubId.get(subId);
          if (expectedForAlreadyRedo) {
            const redoTargetMismatch = verifyExpectedHomeworkTarget(
              alreadyRedoRecord,
              expectedForAlreadyRedo
            );
            if (redoTargetMismatch) {
              conflict = true;
              conflictedSubmissionId = subId;
              failedCount++;
              results.push({
                submissionId: subId,
                studentId: stuId,
                fullName,
                decision,
                effectiveScore: intScore,
                success: false,
                verified: false,
                conflict: true,
                error: redoTargetMismatch,
              });
              pushAbortedRemainingItems(
                itemIdx + 1,
                `Đã dừng lưu do bài nộp '${subId}' trước đó bị xung đột phiên bản duyệt — vui lòng tải lại và duyệt lại.`
              );
              break;
            }
          }
          const alreadyRedoVerify = homeworkSubmissionRepo.markVerified(subId, approvedHash);
          if (!alreadyRedoVerify || alreadyRedoVerify.changes !== 1) {
            throw new Error(
              `Không thể nâng trạng thái VERIFIED cho bài nộp '${subId}' do dữ liệu đã thay đổi.`
            );
          }
          verifiedCount++;
          processedSubmissionIds.push(subId);
          jobLogRepo.add({
            jobId,
            jobType: "SAVE_HOMEWORK_GRADES",
            classId,
            sessionId,
            studentId: stuId,
            submissionId: subId,
            level: "SUCCESS",
            message: `[LMS API Write] Bài nộp '${subId}' của ${fullName} đã ở trạng thái REDO khớp nhận xét trên LMS (cùng phiên bản nộp) — nâng VERIFIED chỉ-đọc (0 mutation RequestRedoSubmission trùng).`,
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
      const liveStuPreMutation = checkLiveStudentActiveInSqlite({
        stuId,
        classId,
        classCode,
        fullName,
        hadInitialStudentRow: Boolean(dbStudent),
      });
      if (!liveStuPreMutation.ok) {
        throw new Error(
          `${liveStuPreMutation.reason} Đã chặn gửi điểm lên LMS ngay trước khi phát lệnh (0 mutation).`
        );
      }
      const preMutStudent =
        typeof studentRepo?.findOne === "function"
          ? studentRepo.findOne(stuId, classId)
          : liveDbStudent;
      const preMutBoundRes = resolveBoundLmsStudentIdForHomework({
        stuId,
        classId,
        fullName,
        studentRecord: preMutStudent,
      });
      if (!preMutBoundRes.ok) {
        throw new Error(
          `${preMutBoundRes.reason} Đã chặn gửi điểm lên LMS ngay trước khi phát lệnh (0 mutation).`
        );
      }
      if (preMutBoundRes.boundLmsStudentId !== boundLmsStudentId) {
        throw new Error(
          `[Identity Guard] Mã học viên LMS cố định của '${fullName}' (${stuId}) thay đổi ngay trước khi gửi lệnh ('${boundLmsStudentId}' -> '${preMutBoundRes.boundLmsStudentId}'). Đã chặn gửi điểm (0 mutation).`
        );
      }

      const preSaveRecord = homeworkSubmissionRepo.findBySubmissionId(subId);
      const expectedForPreMut = expectedTargetBySubId.get(subId);
      if (expectedForPreMut) {
        const midBatchTargetErr = verifyExpectedHomeworkTarget(preSaveRecord, expectedForPreMut);
        if (midBatchTargetErr) {
          conflict = true;
          conflictedSubmissionId = subId;
          failedCount++;
          jobLogRepo.add({
            jobId,
            jobType: "SAVE_HOMEWORK_GRADES",
            classId,
            sessionId,
            studentId: stuId,
            submissionId: subId,
            level: "WARN",
            message: `[LMS API Write] [Per-Item Snapshot Conflict] ${midBatchTargetErr}`,
          });
          results.push({
            submissionId: subId,
            studentId: stuId,
            fullName,
            decision,
            effectiveScore: intScore,
            success: false,
            verified: false,
            conflict: true,
            error: midBatchTargetErr,
          });
          pushAbortedRemainingItems(
            itemIdx + 1,
            `Đã dừng lưu do phát hiện xung đột phiên bản duyệt ở bài nộp '${subId}' trước đó — vui lòng tải lại và duyệt lại.`
          );
          break;
        }
      }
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
        if (isQueueStoppedError(mutErr)) {
          ambiguousMutationFailure = true;
          throw mutErr;
        }
        // ONLY fall back to Playwright when zero mutations have succeeded AND server explicitly rejected schema/404/405
        if (isFirstMutationAttempt && isSchemaMismatchFallbackError(mutErr)) {
          throw new Error(
            `[Schema Fallback] ${sanitizeErrorMessage(mutErr, extraSecrets)}`
          );
        }
        if (!isDefinitePreExecHomeworkMutationRejection(mutErr)) {
          ambiguousMutationFailure = true;
        }
        throw mutErr;
      }

      // Layer 1 Verification: Mutation Response
      const returnedSub =
        mutData?.studentHomework?.[expectedRootField] ?? mutData?.[expectedRootField];
      if (!returnedSub || typeof returnedSub !== "object") {
        ambiguousMutationFailure = true;
        throw new Error(
          `GraphQL ${expectedOpName} thiếu dữ liệu xác nhận tại studentHomework.${expectedRootField}.`
        );
      }
      if (String(returnedSub.id || "").trim() !== subId) {
        throw new Error(
          `GraphQL ${expectedOpName} trả về id '${String(returnedSub.id)}' không khớp với '${subId}'.`
        );
      }
      const retUid = String(returnedSub.studentUid ?? "").trim();
      if (!retUid) {
        throw new Error(
          `GraphQL ${expectedOpName} thiếu trường studentUid trên phản hồi xác nhận cho '${fullName}'.`
        );
      }
      if (retUid !== expectedStudentUid) {
        throw new Error(
          `GraphQL ${expectedOpName} trả về studentUid '${retUid}' không khớp học viên '${fullName}' (${expectedStudentUid}).`
        );
      }
      if (returnedSub.classId && resolvedLmsClassId) {
        const retCid = String(returnedSub.classId).trim();
        if (retCid !== resolvedLmsClassId && retCid.toUpperCase() !== classId) {
          throw new Error(
            `GraphQL ${expectedOpName} trả về classId '${retCid}' không khớp lớp '${classCode}'.`
          );
        }
      }
      const retLid = String(returnedSub.lessonId ?? "").trim();
      if (!retLid) {
        throw new Error(
          `GraphQL ${expectedOpName} thiếu trường lessonId trên phản hồi xác nhận cho '${fullName}'.`
        );
      }
      if (expectedLessonId && retLid !== expectedLessonId) {
        throw new Error(
          `GraphQL ${expectedOpName} trả về lessonId '${retLid}' không khớp cột '${expectedLessonId}'.`
        );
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
        if (isQueueStoppedError(rbErr)) {
          ambiguousMutationFailure = true;
          throw rbErr;
        }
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
      const rbStudent =
        typeof studentRepo?.findOne === "function"
          ? studentRepo.findOne(stuId, classId)
          : dbStudent;
      const rbBoundRes = resolveBoundLmsStudentIdForHomework({
        stuId,
        classId,
        fullName,
        studentRecord: rbStudent,
      });
      const rbUidResolution =
        rbBoundRes.ok && rbBoundRes.boundLmsStudentId === boundLmsStudentId
          ? resolveVerifiedExpectedStudentUid({
              stuId,
              boundLmsStudentId: rbBoundRes.boundLmsStudentId,
              fullName,
              cachedUid: expectedStudentUid,
              liveSnap: readbackSnap,
              preFlightSnap: liveItemSnap,
            })
          : null;
      if (
        !rbBoundRes.ok ||
        rbBoundRes.boundLmsStudentId !== boundLmsStudentId ||
        !rbUidResolution ||
        !rbUidResolution.ok
      ) {
        const identityDriftDetail = !rbBoundRes.ok
          ? rbBoundRes.reason
          : rbBoundRes.boundLmsStudentId !== boundLmsStudentId
            ? `[Identity Guard] Mã học viên LMS cố định của '${fullName}' (${stuId}) bị thay đổi trong lúc lưu ('${boundLmsStudentId}' -> '${rbBoundRes.boundLmsStudentId}').`
            : rbUidResolution && !rbUidResolution.ok
              ? rbUidResolution.reason
              : `[Identity Guard] Không thể xác minh danh tính học viên '${fullName}' (${stuId}) khi đọc lại.`;
        const postWriteIdDriftMsg = `[Reconciliation Required] Lệnh chấm bài (${
          decision === "REDO" ? "Làm lại" : `${intScore}/100`
        }) đã được gửi lên LMS trước khi phát hiện ${identityDriftDetail} trong lúc đối chiếu Read-after-Write. Đã KHÔNG đánh dấu VERIFIED và khóa tự động gửi lại — giáo viên vui lòng đối soát thủ công trên LMS.`;
        const curForIdDrift = homeworkSubmissionRepo.findBySubmissionId(subId);
        if (
          curForIdDrift &&
          (curForIdDrift.status === "APPROVED" || curForIdDrift.status === "FAILED") &&
          curForIdDrift.contentHash === approvedHash
        ) {
          homeworkSubmissionRepo.upsert({
            ...curForIdDrift,
            status: "FAILED",
            contentHash: "",
            verifiedAt: null,
            errorMessage: postWriteIdDriftMsg,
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
          message: `[LMS API Write] ${postWriteIdDriftMsg}`,
        });
        results.push({
          submissionId: subId,
          studentId: stuId,
          fullName,
          decision,
          effectiveScore: intScore,
          success: false,
          verified: false,
          error: postWriteIdDriftMsg,
        });
        continue;
      }
      const effectiveExpectedStudentUid = rbUidResolution.expectedStudentUid;

      if (persistedSub.classId && resolvedLmsClassId) {
        const retCid = String(persistedSub.classId).trim();
        if (retCid !== resolvedLmsClassId && retCid.toUpperCase() !== classId) {
          throw new Error(
            `[Read-after-Write] classId '${retCid}' không khớp lớp '${classCode}'.`
          );
        }
      }
      const persistedUid = String(persistedSub.studentUid ?? "").trim();
      if (!persistedUid) {
        throw new Error(
          `[Read-after-Write] Bài nộp '${subId}' của '${fullName}' thiếu trường studentUid trên phản hồi đọc lại.`
        );
      }
      if (persistedUid !== effectiveExpectedStudentUid) {
        throw new Error(
          `[Read-after-Write] studentUid '${persistedUid}' không khớp '${effectiveExpectedStudentUid}' của '${fullName}'.`
        );
      }
      const persistedLid = String(persistedSub.lessonId ?? "").trim();
      if (!persistedLid) {
        throw new Error(
          `[Read-after-Write] Bài nộp '${subId}' của '${fullName}' thiếu trường lessonId trên phản hồi đọc lại.`
        );
      }
      if (expectedLessonId && persistedLid !== expectedLessonId) {
        throw new Error(
          `[Read-after-Write] lessonId '${persistedLid}' không khớp cột '${expectedLessonId}'.`
        );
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

      const liveStuPostWrite = checkLiveStudentActiveInSqlite({
        stuId,
        classId,
        classCode,
        fullName,
        hadInitialStudentRow: Boolean(dbStudent),
      });
      if (!liveStuPostWrite.ok) {
        const postWriteReconcileMsg = `[Reconciliation Required] Lệnh chấm bài (${
          decision === "REDO" ? "Làm lại" : `${intScore}/100`
        }) đã được gửi lên LMS trước khi phát hiện ${
          liveStuPostWrite.reason
        } trong lúc đối chiếu Read-after-Write. Đã chuyển sang PENDING_VERIFICATION (giữ nguyên mã băm) để chặn tự động gửi lại — giáo viên vui lòng đối soát chỉ-đọc trên LMS.`;
        homeworkSubmissionRepo.upsert({
          ...finalRecord,
          status: "PENDING_VERIFICATION",
          contentHash: approvedHash,
          verifiedAt: null,
          errorMessage: postWriteReconcileMsg,
        });
        failedCount++;
        pendingVerificationCount++;
        jobLogRepo.add({
          jobId,
          jobType: "SAVE_HOMEWORK_GRADES",
          classId,
          sessionId,
          studentId: stuId,
          submissionId: subId,
          level: "WARN",
          message: `[LMS API Write] ${postWriteReconcileMsg}`,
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
          error: postWriteReconcileMsg,
        });
        continue;
      }

      const verifyUpdate = homeworkSubmissionRepo.markVerified(subId, approvedHash);
      if (!verifyUpdate || verifyUpdate.changes !== 1) {
        throw new Error(
          `Không thể nâng trạng thái VERIFIED cho bài nộp '${subId}' do dữ liệu đã thay đổi.`
        );
      }
      verifiedCount++;
      processedSubmissionIds.push(subId);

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
        aborted = true;
        if (ambiguousMutationFailure) {
          const stopPendingMsg =
            "[Unverified Write] Đã dừng tác vụ ngay sau khi gửi lệnh chấm điểm lên LMS — chuyển sang PENDING_VERIFICATION để đối chiếu chỉ-đọc trước khi gửi lại.";
          const curOnStop = homeworkSubmissionRepo.findBySubmissionId(subId);
          if (
            curOnStop &&
            (curOnStop.status === "APPROVED" || curOnStop.status === "FAILED") &&
            verifyHomeworkContentIntegrity(curOnStop) &&
            curOnStop.contentHash === approvedHash
          ) {
            homeworkSubmissionRepo.upsert({
              ...curOnStop,
              status: "PENDING_VERIFICATION",
              contentHash: approvedHash,
              verifiedAt: null,
              errorMessage: stopPendingMsg,
            });
          }
          pendingVerificationCount++;
          results.push({
            submissionId: subId,
            studentId: stuId,
            fullName,
            decision,
            effectiveScore: Math.round(effectiveScore),
            success: false,
            verified: false,
            pendingVerification: true,
            aborted: true,
            error: stopPendingMsg,
          });
          pushAbortedRemainingItems(
            itemIdx + 1,
            "Đã dừng theo lệnh Stop Bot trước khi đẩy lên LMS."
          );
        } else {
          pushAbortedRemainingItems(
            itemIdx,
            "Đã dừng theo lệnh Stop Bot trước khi đẩy lên LMS."
          );
        }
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
      if (ambiguousMutationFailure) {
        const pendingErrMsg = `[Unverified Write] Lệnh chấm bài đã gửi lên LMS cho '${fullName}' (${subId}) nhưng phản hồi không rõ kết quả (${errMsg}). Đã chuyển sang PENDING_VERIFICATION để chặn gửi đè trùng; lần chạy sau sẽ tự đối chiếu chỉ-đọc trạng thái/điểm thực tế trên LMS.`;
        if (
          currentInDb &&
          (currentInDb.status === "APPROVED" || currentInDb.status === "FAILED") &&
          verifyHomeworkContentIntegrity(currentInDb) &&
          currentInDb.contentHash === approvedHash
        ) {
          homeworkSubmissionRepo.upsert({
            ...currentInDb,
            status: "PENDING_VERIFICATION",
            contentHash: approvedHash,
            verifiedAt: null,
            errorMessage: pendingErrMsg,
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
          message: `[LMS API Write] ${pendingErrMsg}`,
        });
        results.push({
          submissionId: subId,
          studentId: stuId,
          fullName,
          decision,
          effectiveScore: Math.round(effectiveScore),
          success: false,
          verified: false,
          pendingVerification: true,
          error: pendingErrMsg,
        });
        continue;
      }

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

  if (unresolvedRequestedResults.length > 0) {
    for (const mr of unresolvedRequestedResults) {
      jobLogRepo.add({
        jobId,
        jobType: "SAVE_HOMEWORK_GRADES",
        classId,
        sessionId,
        submissionId: mr.submissionId,
        level: "ERROR",
        message: `[LMS API Write] ${mr.error || `Không tìm thấy bài nộp '${mr.submissionId}'.`}`,
      });
    }
    results.push(...unresolvedRequestedResults);
    failedCount += unresolvedRequestedResults.length;
  }

  return {
    classId,
    classCode,
    sessionId,
    totalCandidates: candidates.length + missingRequestedResults.length,
    savedCount,
    verifiedCount,
    failedCount,
    pendingVerificationCount,
    skippedRedoLockedCount,
    ...(aborted ? { aborted: true } : {}),
    ...(abortedCount > 0 ? { abortedCount } : {}),
    ...(conflict ? { conflict: true, conflictedSubmissionId } : {}),
    ...(processedSubmissionIds.length > 0 || conflict || aborted
      ? { processedSubmissionIds, remainingSubmissionIds }
      : {}),
    results,
  };
}
