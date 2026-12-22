import { BrowserManager } from "./browser-manager";
import { authService } from "./auth";
import { LmsHelpers } from "./lms-helpers";
import { SELECTORS } from "./selectors";
import { createNetworkInterceptor } from "./network-interceptor";
import {
  homeworkSubmissionRepo,
  studentRepo,
  scoreMatrixRepo,
  jobLogRepo,
  computeSubmissionVersionToken,
  hasVerifiableLmsVersionMeta,
  verifyHomeworkContentIntegrity,
  isRoboticsClassCode,
  type HomeworkSubmissionRecord,
} from "../db/sqlite";
import { getLmsClassIdsMap } from "../db/json-config";
import { normalizeVietnameseName } from "../utils/vietnamese-match";
import {
  getCheckpointStageFromSessionNumber,
  isDedicatedCheckpointColumn,
  resolveTargetMatrixColumn,
  stripMindxUploadTimestampPrefix,
} from "../checkpoint/checkpoint-column-resolver";
import { isQueueStoppedError, lmsHttpClient } from "../lms/lms-http-client";
import {
  isLmsApiWriteEnabled,
  isRecoverableLmsApiWriteError,
} from "../lms/lms-write-client";
import {
  doesNormalizedNoteMatch,
  isAuthorizedManualParseErrorRecord,
  normalizeComparableNoteText,
  normalizePlainEditorText,
  parseFeedbackHtmlToSafeBlocks,
  stripAnsiCodes,
  type SafeNoteRun,
} from "../lms/lms-homework-grade-helpers";
import {
  invalidateStaleApprovedSubmission,
  uploadHomeworkGradesViaApi,
  verifyLiveSubmissionVersionBeforeWrite,
} from "../lms/lms-homework-grade-writer";

export { stripAnsiCodes };

export interface ExpectedHomeworkSaveTarget {
  submissionId: string;
  expectedContentHash: string;
  expectedDraftVersion: number;
  expectedSubmissionVersionToken: string;
}

export function verifyExpectedHomeworkTarget(
  rec: HomeworkSubmissionRecord | undefined,
  expected: ExpectedHomeworkSaveTarget
): string | null {
  if (!rec) {
    return `[Stale Conflict] Không tìm thấy bài nộp '${expected.submissionId}' trong cơ sở dữ liệu cục bộ. Vui lòng tải lại và duyệt lại trước khi đẩy lên LMS.`;
  }
  if (
    rec.status !== "APPROVED" &&
    !(rec.status === "FAILED" && Boolean(rec.contentHash)) &&
    !(rec.status === "PENDING_VERIFICATION" && Boolean(rec.contentHash))
  ) {
    return `[Stale Conflict] Bài nộp '${expected.submissionId}' hiện ở trạng thái '${rec.status}' (không còn khớp bản đã duyệt). Vui lòng tải lại và duyệt lại trước khi đẩy lên LMS.`;
  }
  const actualHash = String(rec.contentHash || "").trim();
  if (!actualHash || actualHash !== expected.expectedContentHash) {
    return `[Stale Conflict] Bản duyệt (contentHash) của bài nộp '${expected.submissionId}' đã thay đổi so với bản bạn vừa duyệt. Đã chặn ghi đè lên LMS (0 mutation) — vui lòng tải lại và duyệt lại.`;
  }
  const actualDraftVer = Number((rec as any)._draftVersion ?? rec.draftVersion ?? 1);
  if (actualDraftVer !== expected.expectedDraftVersion) {
    return `[Stale Conflict] Phiên bản bản nháp (draftVersion) của bài nộp '${expected.submissionId}' đã thay đổi (${expected.expectedDraftVersion} -> ${actualDraftVer}). Đã chặn ghi đè lên LMS (0 mutation) — vui lòng tải lại và duyệt lại.`;
  }
  const actualVersionToken = computeSubmissionVersionToken(rec);
  if (actualVersionToken !== expected.expectedSubmissionVersionToken) {
    return `[Stale Conflict] Phiên bản tệp bài nộp LMS (submissionVersionToken) của '${expected.submissionId}' đã thay đổi so với bản đã duyệt. Đã chặn ghi đè lên LMS (0 mutation) — vui lòng tải lại và duyệt lại.`;
  }
  if (!verifyHomeworkContentIntegrity(rec)) {
    return `[Stale Conflict] Dữ liệu bài nộp '${expected.submissionId}' bị sai lệch tính toàn vẹn (Hash Drift). Đã chặn ghi lên LMS — vui lòng tải lại và duyệt lại.`;
  }
  return null;
}

export interface GradeWorkerOptions {
  classId: string;
  classCode: string;
  sessionId: string;
  lessonId?: string;
  lessonKind?: "CHECKPOINT" | "HOMEWORK";
  submissionId?: string; // Optional: save only 1 specific submission
  submissionIds?: string[]; // Optional: save only specific submissions
  expectedTargets?: ExpectedHomeworkSaveTarget[]; // Optional: strict approved-snapshot binding (v3.9.61 #01)
  verifyOnly?: boolean; // Strictly read-only re-verification for PENDING_VERIFICATION (0 write mutations, 0 Playwright fallback)
  preferApiWrite?: boolean;
  forcePlaywright?: boolean;
  graphqlEndpoint?: string;
  authTokenOverride?: string;
  lmsClassIdOverride?: string;
  markedByOverride?: string;
}

export interface GradeWorkerItemResult {
  submissionId: string;
  studentId: string;
  fullName: string;
  decision: "GRADE" | "REDO";
  effectiveScore: number;
  success: boolean;
  verified: boolean;
  pendingVerification?: boolean;
  aborted?: boolean;
  conflict?: boolean;
  error?: string;
}

export interface GradeWorkerBatchResult {
  classId: string;
  classCode: string;
  sessionId: string;
  totalCandidates: number;
  savedCount: number;
  verifiedCount: number;
  failedCount: number;
  pendingVerificationCount?: number;
  skippedRedoLockedCount?: number;
  aborted?: boolean;
  abortedCount?: number;
  conflict?: boolean;
  conflictedSubmissionId?: string;
  processedSubmissionIds?: string[];
  remainingSubmissionIds?: string[];
  results: GradeWorkerItemResult[];
}

function stripHtmlToComparableText(raw?: string | null): string {
  if (!raw) return "";
  return String(raw)
    .replace(/<\s*br\s*\/?>/gi, "\n")
    .replace(/<\/\s*(p|div|li|tr|h[1-6])\s*>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/\r\n/g, "\n")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export class HomeworkGradeWorker {
  /**
   * Pushes APPROVED homework grades & feedback to MindX LMS Submission Modal
   * and performs strict Network API + Read-after-Write DOM Verification before marking VERIFIED.
   */
  public static async saveApprovedGrades(
    options: GradeWorkerOptions
  ): Promise<GradeWorkerBatchResult> {
    const classId = String(options.classId || "").trim().toUpperCase();
    const classCode = String(options.classCode || "").trim().toUpperCase();
    const sessionId = String(options.sessionId || "").trim();
    const jobId = `grade_worker_${classCode}_${sessionId}_${Date.now()}`;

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
      throw new Error(msg);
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
      throw new Error(msg);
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
      throw new Error(msg);
    }

    const sessionNumber = parseInt(sessionMatch[1], 10);

    // [Audit v3.9.35 I17] Distinguish omitted submissionId/submissionIds (valid batch)
    // from explicitly passed blank/null/whitespace/empty values -> fail closed with 0 writes.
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
        throw new Error(msg);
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
        throw new Error(msg);
      }
      normalizedSubmissionIds = Array.from(
        new Set(options.submissionIds.map((id) => id.trim()))
      );
    }

    // 1. Pre-resolve target matrix column & isolate sibling columns (e.g. Homework 5 vs CP1 sharing _SESS_05)
    let colIndex = Math.max(0, sessionNumber - 1);
    let hasVerifiedLessonMapping = !options.lessonId;
    let expectedLessonId = options.lessonId ? String(options.lessonId).trim() : "";
    let expectedTotalColumns = 0;
    let expectedLmsClassId = "";
    try {
      expectedLmsClassId = String(getLmsClassIdsMap()?.[classCode] || "").trim();
    } catch {}
    let isCheckpointColumn =
      options.lessonKind === "HOMEWORK"
        ? false
        : getCheckpointStageFromSessionNumber(classCode, sessionNumber) !== null;
    const matrixStudentUidById = new Map<string, string>();
    const matrixNormNameCounts = new Map<string, number>();
    const taskIndexBySubmissionId = new Map<string, number>();
    const rawAttachmentsBySubmissionId = new Map<string, string[]>();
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
        expectedTotalColumns = cols.length;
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
            deferredMatrixError = `[Integrity Violation] Cột bài tập '${options.lessonId}' (${actualIsCp ? "CHECKPOINT" : "HOMEWORK"}) không khớp với lessonKind='${options.lessonKind}'.`;
          }
          colIndex = colRes.column.colIndex;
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
          if (r?.isActive !== false && r?.fullName) {
            const nn = normalizeVietnameseName(String(r.fullName));
            if (nn) matrixNormNameCounts.set(nn, (matrixNormNameCounts.get(nn) || 0) + 1);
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
              // Scope dual-task metadata strictly to the target column
              const canTrackTargetRedoLock = !deferredMatrixError && Boolean(resolvedTargetColId);
              if (Array.isArray(cellVal?.practiceTasks) && cellVal.practiceTasks.length > 0) {
                for (const pt of cellVal.practiceTasks) {
                  if (pt?.submissionId) {
                    const sid = String(pt.submissionId).trim();
                    if (typeof pt.taskIndex === "number" && pt.taskIndex >= 1) {
                      taskIndexBySubmissionId.set(sid, pt.taskIndex);
                    }
                    if (Array.isArray(pt.attachments) && pt.attachments.length > 0) {
                      rawAttachmentsBySubmissionId.set(sid, pt.attachments);
                    }
                    if (canTrackTargetRedoLock && pt.status === "REDO_REQUESTED") {
                      redoLockedSubIds.add(sid);
                    }
                  }
                }
              } else if (cellVal?.submissionId) {
                const sid = String(cellVal.submissionId).trim();
                if (Array.isArray(cellVal?.attachments) && cellVal.attachments.length > 0) {
                  rawAttachmentsBySubmissionId.set(sid, cellVal.attachments);
                }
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
          throw new Error(
            `[Integrity Violation] submissionId '${sid}' thuộc cột bài tập khác trên bảng điểm LMS, không khớp cột đang chọn (${expectedLessonId || sessionId}).`
          );
        }
        const one = homeworkSubmissionRepo.findBySubmissionId(sid);
        if (one) {
          if (one.classId !== classId || one.sessionId !== sessionId) {
            throw new Error(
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

    // Defensive scope guard (Finding B): NEVER allow expectedTargets without explicit submissionId/submissionIds
    // or mismatched 1-to-1 scope to silently expand to the whole session!
    if (!options.verifyOnly && expectedTargetBySubId.size > 0) {
      if (!hasExplicitTargetFilter) {
        throw new Error(
          "[Scope Violation] Không được truyền expectedTargets khi thiếu submissionId hoặc submissionIds — đã chặn để không tự động mở rộng ra toàn buổi học (0 mutation)."
        );
      }
      const missingInTargets = explicitRequestedIds.filter((id) => !expectedTargetBySubId.has(id));
      const extraInTargets = Array.from(expectedTargetBySubId.keys()).filter(
        (id) => !explicitRequestedIds.includes(id)
      );
      if (missingInTargets.length > 0 || extraInTargets.length > 0) {
        throw new Error(
          "[Scope Violation] Danh sách expectedTargets không khớp 1-1 với submissionId/submissionIds được yêu cầu (0 mutation)."
        );
      }
    }

    // Pre-batch snapshot binding gate (#01): verify EVERY expectedTarget fresh in SQLite BEFORE any LMS call!
    if (!options.verifyOnly && expectedTargetBySubId.size > 0) {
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
            freshRec && typeof freshRec.teacherOverrideScore === "number" && Number.isFinite(freshRec.teacherOverrideScore)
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
          message: `[Pre-Batch Snapshot Conflict] ${preBatchConflictResults[0].error}`,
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

    const rawActionable = candidates.filter(
      (r) =>
        r.status === "APPROVED" ||
        (r.status === "FAILED" && Boolean(r.contentHash))
    );

    const nonActionableRequestedResults: GradeWorkerItemResult[] =
      hasExplicitTargetFilter && !options.verifyOnly
        ? candidates
            .filter(
              (r) =>
                r.status !== "APPROVED" &&
                !(r.status === "FAILED" && Boolean(r.contentHash)) &&
                !(r.status === "PENDING_VERIFICATION" && Boolean(r.contentHash) && isLmsApiWriteEnabled(options))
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

    // In batch mode (no explicit submissionId), skip submissions that are still locked in REDO on LMS
    // (Not resubmitted) when decision is GRADE, because MindX LMS disables the MARK radio until the
    // student submits a new attempt (RE_SUBMITTED). Single-item push still checks live LMS modal directly.
    const skippedRedoLockedInBatch: HomeworkSubmissionRecord[] = [];
    const actionable =
      hasExplicitTargetFilter || deferredMatrixError
        ? rawActionable
        : rawActionable.filter((r) => {
            const dec: "GRADE" | "REDO" = r.decision === "REDO" ? "REDO" : "GRADE";
            if (dec === "GRADE" && redoLockedSubIds.has(r.submissionId)) {
              skippedRedoLockedInBatch.push(r);
              return false;
            }
            return true;
          });

    if (skippedRedoLockedInBatch.length > 0) {
      jobLogRepo.add({
        jobId,
        jobType: "SAVE_HOMEWORK_GRADES",
        classId,
        sessionId,
        level: "INFO",
        message: `Bỏ qua ${skippedRedoLockedInBatch.length} bài đang bị MindX LMS khóa Chấm điểm (trạng thái Yêu cầu làm lại - chờ học viên nộp lại): ${skippedRedoLockedInBatch
          .map((r) => r.submissionId)
          .join(", ")}.`,
      });
    }

    const hasPendingVerification = candidates.some(
      (r) => r.status === "PENDING_VERIFICATION" && Boolean(r.contentHash)
    );

    const normalizedApiOptions: GradeWorkerOptions = {
      ...options,
      ...(normalizedSubmissionId !== undefined ? { submissionId: normalizedSubmissionId } : {}),
      ...(normalizedSubmissionIds !== undefined ? { submissionIds: normalizedSubmissionIds } : {}),
    };

    // Strictly read-only re-verification mode (P2-04): NEVER sends write mutations and NEVER launches Playwright!
    if (options.verifyOnly) {
      if (!hasPendingVerification) {
        if (missingRequestedResults.length > 0) {
          jobLogRepo.add({
            jobId,
            jobType: "SAVE_HOMEWORK_GRADES",
            classId,
            sessionId,
            level: "ERROR",
            message: `Không tìm thấy ${missingRequestedIds.length} mã bài nộp được chỉ định trong dữ liệu cục bộ của buổi ${sessionId}: ${missingRequestedIds.join(", ")}.`,
          });
        }
        return {
          classId,
          classCode,
          sessionId,
          totalCandidates: candidates.length + missingRequestedResults.length,
          savedCount: 0,
          verifiedCount: 0,
          failedCount: missingRequestedResults.length,
          pendingVerificationCount: 0,
          skippedRedoLockedCount: 0,
          results: missingRequestedResults,
        };
      }
      return await uploadHomeworkGradesViaApi({
        ...normalizedApiOptions,
        verifyOnly: true,
        preferApiWrite: true,
        forcePlaywright: false,
      });
    }

    if (actionable.length === 0) {
      // Read-only re-verification for PENDING_VERIFICATION submissions via API only (never Playwright fallback)
      if (hasPendingVerification && isLmsApiWriteEnabled(options)) {
        return await uploadHomeworkGradesViaApi(normalizedApiOptions);
      }
      if (unresolvedRequestedResults.length > 0) {
        jobLogRepo.add({
          jobId,
          jobType: "SAVE_HOMEWORK_GRADES",
          classId,
          sessionId,
          level: "ERROR",
          message: `Có ${unresolvedRequestedResults.length} bài nộp được chỉ định không đủ điều kiện lưu lên LMS: ${unresolvedRequestedResults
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
            skippedRedoLockedInBatch.length > 0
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
        skippedRedoLockedCount: skippedRedoLockedInBatch.length,
        results: unresolvedRequestedResults,
      };
    }

    // Pure-Node LMS GraphQL Write API first (`MarkStudentSubmission` & `RequestRedoSubmission`)
    // with 2-layer Read-after-Write, CAS guards, and safe Playwright fallback ONLY on pre-mutation setup errors
    if (isLmsApiWriteEnabled(options)) {
      try {
        return await uploadHomeworkGradesViaApi(normalizedApiOptions);
      } catch (apiErr) {
        if (!isRecoverableLmsApiWriteError(apiErr)) {
          const strictMsg = stripAnsiCodes(
            apiErr instanceof Error ? apiErr.message : String(apiErr)
          );
          jobLogRepo.add({
            jobId,
            jobType: "SAVE_HOMEWORK_GRADES",
            classId,
            sessionId,
            level: "ERROR",
            message: `[LMS API Write Error] ${strictMsg}`,
          });
          throw apiErr;
        }
        jobLogRepo.add({
          jobId,
          jobType: "SAVE_HOMEWORK_GRADES",
          classId,
          sessionId,
          level: "WARN",
          message: `[LMS API Write -> Fallback Playwright] ${stripAnsiCodes(
            apiErr instanceof Error ? apiErr.message : String(apiErr)
          )}`,
        });
      }
    }

    const browserManager = BrowserManager.getInstance();
    const page = await browserManager.getPage();
    const interceptor = createNetworkInterceptor(page);

    const results: GradeWorkerItemResult[] = [];
    let savedCount = 0;
    let verifiedCount = 0;
    let failedCount = 0;
    let aborted = false;
    let abortedCount = 0;
    let conflict = false;
    let conflictedSubmissionId: string | undefined;
    const processedSubmissionIds: string[] = [];
    let remainingSubmissionIds: string[] = [];

    try {
      if (deferredMatrixError) {
        throw new Error(deferredMatrixError);
      }
      await authService.ensureAuthenticated("LMS");
      await LmsHelpers.openClassDrawer(page, classCode);
      await LmsHelpers.switchDrawerTab(page, SELECTORS.tabs.grading);
      await interceptor.dismissForbiddenToast();

      const scanLmsTabPanel3Rows = async (
        rootLoc: any
      ): Promise<
        Array<{ idx: number; startText: string; firstLineText: string; cellCount: number }>
      > => {
        if (typeof rootLoc?.evaluate !== "function") return [];
        if (
          typeof rootLoc?.count === "function" &&
          (await rootLoc.count().catch(() => 0)) === 0
        ) {
          return [];
        }
        return rootLoc
          .evaluate(
            (rootEl: Element) => {
              rootEl
                .querySelectorAll("[data-mindx-sub-row-idx]")
                .forEach((el) => el.removeAttribute("data-mindx-sub-row-idx"));
              const expandSel =
                'svg[data-testid="ExpandMoreIcon"], svg[data-testid="ExpandLessIcon"]';
              const candidates = Array.from(rootEl.querySelectorAll("div"));
              const out: Array<{
                idx: number;
                startText: string;
                firstLineText: string;
                cellCount: number;
              }> = [];
              for (const el of candidates) {
                if (
                  el.children.length >= 2 &&
                  Boolean(el.children[0].querySelector(expandSel)) &&
                  !el.children[1].querySelector(expandSel)
                ) {
                  const idx = out.length;
                  el.setAttribute("data-mindx-sub-row-idx", String(idx));
                  const rawStart = (el.children[0].textContent || "").trim();
                  const rawInner =
                    ((el.children[0] as HTMLElement).innerText || rawStart || "").trim();
                  const firstLine =
                    rawInner
                      .split(/\r?\n/)
                      .map((s) => s.trim())
                      .filter(Boolean)[0] || rawStart;
                  out.push({
                    idx,
                    startText: rawStart,
                    firstLineText: firstLine,
                    cellCount: el.children.length,
                  });
                }
              }
              return out;
            },
            undefined,
            { timeout: 1500 }
          )
          .catch(() => []);
      };

      const waitForTabPanel3Ready = async (waitOpts?: {
        maxWaitMs?: number;
        allowTabReload?: boolean;
      }): Promise<void> => {
        const drawerLoc = page
          .locator('div[aria-labelledby="class-detail"], .MuiDrawer-paperAnchorRight')
          .first();
        const panel3Loc = drawerLoc.locator("#tabpanel-3").first();
        const tab3Loc = drawerLoc
          .locator('#tab-3, [role="tab"]:has-text("Submission"), [role="tab"]:has-text("Chấm bài")')
          .first();
        const hasTab3 = (await tab3Loc.count().catch(() => 0)) > 0;
        const maxWaitMs = waitOpts?.maxWaitMs ?? (hasTab3 ? 9000 : 1500);
        const pollMs = 300;
        const startMs = Date.now();
        const deadline = startMs + maxWaitMs;
        let reloadedTabOnce = false;

        for (let tick = 0; tick === 0 || Date.now() < deadline; tick++) {
          if ((process as any).__mindxQueueStopped === true) return;
          const isPanel3Vis = await panel3Loc.isVisible().catch(() => false);
          if (hasTab3) {
            // In tabbed LMS drawer, NEVER fall back to drawerLoc while #tabpanel-3 is hidden,
            // because hidden sibling tabs (#tabpanel-0/#1/#6) contain <table> and ExpandMoreIcon.
            if (isPanel3Vis) {
              const panel3TableCount = await panel3Loc
                .locator("table tbody tr")
                .count()
                .catch(() => 0);
              if (panel3TableCount > 0) return;
              const rowsNow = await scanLmsTabPanel3Rows(panel3Loc);
              if (rowsNow.length > 0) return;
            }
          } else {
            const liveCtx = isPanel3Vis ? panel3Loc : drawerLoc;
            const legacyCount = await liveCtx.locator("table tbody tr").count().catch(() => 0);
            if (legacyCount > 0) return;
            const rowsNow = await scanLmsTabPanel3Rows(liveCtx);
            if (rowsNow.length > 0) return;
          }

          if (
            waitOpts?.allowTabReload &&
            !reloadedTabOnce &&
            hasTab3 &&
            Date.now() - startMs >= 3000
          ) {
            reloadedTabOnce = true;
            await interceptor.dismissForbiddenToast().catch(() => {});
            const tab0Loc = drawerLoc.locator("#tab-0").first();
            if ((await tab0Loc.count().catch(() => 0)) > 0) {
              await tab0Loc.click({ force: true, timeout: 3000 }).catch(() => {});
              await page.waitForTimeout?.(350);
            }
            await tab3Loc.click({ force: true, timeout: 3000 }).catch(() => {});
            await page.waitForTimeout?.(400);
            await interceptor.dismissForbiddenToast().catch(() => {});
            continue;
          }

          const remainingMs = deadline - Date.now();
          if (remainingMs <= 0 || typeof page.waitForTimeout !== "function") return;
          await page.waitForTimeout(Math.min(pollMs, remainingMs));
        }
      };

      // Wait until #tabpanel-3 rows actually finish rendering (prevents Item #1 loading race)
      await waitForTabPanel3Ready({ allowTabReload: true });
      await interceptor.dismissForbiddenToast();

      const activeDbStudents =
        typeof studentRepo?.findByClass === "function"
          ? studentRepo.findByClass(classId, true)
          : [];
      const dbNormNameCounts = new Map<string, number>();
      for (const s of activeDbStudents) {
        const nn = normalizeVietnameseName(String(s.fullName || ""));
        if (nn) dbNormNameCounts.set(nn, (dbNormNameCounts.get(nn) || 0) + 1);
      }

      for (let itemIdx = 0; itemIdx < actionable.length; itemIdx++) {
        const initialRecord = actionable[itemIdx];
        if ((process as any).__mindxQueueStopped === true) {
          aborted = true;
          for (let remIdx = itemIdx; remIdx < actionable.length; remIdx++) {
            const rem = actionable[remIdx];
            const remStu =
              typeof studentRepo?.findOne === "function"
                ? studentRepo.findOne(rem.studentId, classId)
                : undefined;
            const remScore =
              typeof rem.teacherOverrideScore === "number" && Number.isFinite(rem.teacherOverrideScore)
                ? rem.teacherOverrideScore
                : Number(rem.calculatedScore ?? 0);
            abortedCount++;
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
              error: "Đã dừng theo lệnh Stop Bot trước khi đẩy lên LMS.",
            });
          }
          break;
        }
        const subId = initialRecord.submissionId;
        const stuId = initialRecord.studentId;
        const dbStudent =
          typeof studentRepo?.findOne === "function"
            ? studentRepo.findOne(stuId, classId)
            : undefined;
        const fullName = dbStudent?.fullName || stuId;

        // Re-read fresh record from SQLite before starting
        const freshRecordFromDb = homeworkSubmissionRepo.findBySubmissionId(subId);
        const freshRecord = freshRecordFromDb || initialRecord;
        const approvedHash = freshRecord.contentHash || "";
        const effectiveScore =
          typeof freshRecord.teacherOverrideScore === "number" &&
          Number.isFinite(freshRecord.teacherOverrideScore)
            ? freshRecord.teacherOverrideScore
            : Number(freshRecord.calculatedScore ?? 0);
        const decision: "GRADE" | "REDO" = freshRecord.decision === "REDO" ? "REDO" : "GRADE";

        const expectedForSub = expectedTargetBySubId.get(subId);
        if (expectedForSub) {
          const midBatchConflictErr = verifyExpectedHomeworkTarget(freshRecordFromDb, expectedForSub);
          if (midBatchConflictErr) {
            conflict = true;
            conflictedSubmissionId = subId;
            failedCount++;
            results.push({
              submissionId: subId,
              studentId: stuId,
              fullName,
              decision,
              effectiveScore: Number.isFinite(effectiveScore) ? effectiveScore : 0,
              success: false,
              verified: false,
              conflict: true,
              error: midBatchConflictErr,
            });
            for (let remIdx = itemIdx + 1; remIdx < actionable.length; remIdx++) {
              const rem = actionable[remIdx];
              const remStu =
                typeof studentRepo?.findOne === "function"
                  ? studentRepo.findOne(rem.studentId, classId)
                  : undefined;
              aborted = true;
              abortedCount++;
              remainingSubmissionIds.push(rem.submissionId);
              results.push({
                submissionId: rem.submissionId,
                studentId: rem.studentId,
                fullName: remStu?.fullName || rem.studentId,
                decision: rem.decision === "REDO" ? "REDO" : "GRADE",
                effectiveScore:
                  typeof rem.teacherOverrideScore === "number"
                    ? rem.teacherOverrideScore
                    : Number(rem.calculatedScore ?? 0),
                success: false,
                verified: false,
                aborted: true,
                error: `Đã dừng lưu do bài nộp '${subId}' trước đó bị xung đột phiên bản duyệt — vui lòng tải lại và duyệt lại.`,
              });
            }
            break;
          }
        }

        try {
          if (options.lessonId && !hasVerifiedLessonMapping) {
            throw new Error(
              `[Integrity Violation] Không có bảng ánh xạ cột bài tập (scoreMatrix) để xác minh lessonId='${options.lessonId}' thuộc buổi '${sessionId}'. Đã chặn thao tác đoán cột.`
            );
          }

          // Guardrail A: Reject PARSE_ERROR submissions unless explicitly manual-graded & approved by teacher
          if (freshRecord.parseStatus === "PARSE_ERROR") {
            if (!isAuthorizedManualParseErrorRecord(freshRecord, decision)) {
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

          // Guardrail C: Verify contentHash integrity before touching browser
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

          // Guardrail C2 (P1-01 #2 & #3): Require verifiable LMS version metadata before opening modal
          if (!hasVerifiableLmsVersionMeta(freshRecord)) {
            const legacyMsg = `[LMS Version Required] Bài nộp '${subId}' của '${fullName}' thiếu thông tin phiên bản bài nộp LMS (bản duyệt cũ trước khi bật khóa phiên bản). Đã chặn bấm Lưu trên Playwright (0 thao tác ghi) — vui lòng tải lại bài nộp và duyệt lại.`;
            invalidateStaleApprovedSubmission(subId, approvedHash, legacyMsg);
            throw new Error(legacyMsg);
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

          if (isCheckpointColumn && !Number.isInteger(effectiveScore)) {
            throw new Error(
              `Điểm chấm Checkpoint của '${fullName}' trên MindX LMS bắt buộc là số nguyên 0..100 (hiện tại: ${effectiveScore}).`
            );
          }

          const intScore = Math.round(effectiveScore);

          // Ensure no leftover dialog or toast is open before locating student row & target cell on LMS #tabpanel-3
          await LmsHelpers.ensureCleanDialogAndToast(page, interceptor);

          const drawer = page
            .locator('div[aria-labelledby="class-detail"], .MuiDrawer-paperAnchorRight')
            .first();
          const panel3 = drawer.locator("#tabpanel-3").first();
          const hasTab3InDrawer =
            (await drawer
              .locator(
                '#tab-3, [role="tab"]:has-text("Submission"), [role="tab"]:has-text("Chấm bài")'
              )
              .count()
              .catch(() => 0)) > 0;
          const isPanel3VisInitial = await panel3.isVisible().catch(() => false);
          const context = isPanel3VisInitial ? panel3 : drawer;

          // When the real tabbed LMS drawer (#tab-3) is present, NEVER treat hidden <table>
          // elements from sibling tabs (#tabpanel-0/#1/#6) as a legacy grading table.
          const hasLegacyTable = hasTab3InDrawer
            ? isPanel3VisInitial
              ? (await panel3.locator("table tbody tr").count().catch(() => 0)) > 0
              : false
            : (await context.locator("table tbody tr").count().catch(() => 0)) > 0;

          if (!hasLegacyTable) {
            // =========================================================================
            // REAL MINDX LMS #tabpanel-3 DIV GRID + MarkStudentSubmission / RequestRedoSubmission
            // =========================================================================
            if (decision === "GRADE" && !Number.isInteger(effectiveScore)) {
              throw new Error(
                `Điểm chấm của '${fullName}' trên MindX LMS (#tabpanel-3) bắt buộc là số nguyên 0..100 (hiện tại: ${effectiveScore}).`
              );
            }
            if (dbStudent && dbStudent.isActive === 0) {
              throw new Error(
                `Học viên '${fullName}' (${stuId}) không còn ở trạng thái active trong lớp ${classCode}.`
              );
            }

            const targetNormName = normalizeVietnameseName(fullName);
            if (!targetNormName) {
              throw new Error(`Tên học viên '${fullName}' (${stuId}) không hợp lệ để đối chiếu trên LMS.`);
            }

            if (
              (dbNormNameCounts.get(targetNormName) || 0) > 1 ||
              (matrixNormNameCounts.get(targetNormName) || 0) > 1
            ) {
              throw new Error(
                `Phát hiện nhiều học viên trùng tên '${fullName}' trong lớp ${classCode}. Đã chặn tự động chấm trên #tabpanel-3 để tránh nhầm người.`
              );
            }

            const tagAndScanLmsRows = async (): Promise<{
              liveContext: any;
              rows: Array<{ idx: number; startText: string; firstLineText: string; cellCount: number }>;
            }> => {
              const isPanel3VisNow = await panel3.isVisible().catch(() => false);
              if (hasTab3InDrawer && !isPanel3VisNow) {
                return { liveContext: panel3, rows: [] };
              }
              const liveContext = isPanel3VisNow ? panel3 : drawer;
              const rows = await scanLmsTabPanel3Rows(liveContext);
              return { liveContext, rows };
            };

            const matchStudentRows = (
              rows: Array<{ idx: number; startText: string; firstLineText: string; cellCount: number }>
            ) => {
              const exact = rows.filter(
                (r) => normalizeVietnameseName(r.startText) === targetNormName
              );
              if (exact.length > 0) return exact;
              return rows.filter(
                (r) => normalizeVietnameseName(r.firstLineText) === targetNormName
              );
            };

            const dismissLmsToasts = async () => {
              await interceptor.dismissForbiddenToast().catch(() => {});
              try {
                const toastCloseSelector = [
                  '.MuiSnackbar-root button[aria-label*="close" i]',
                  '.MuiSnackbar-root button[title*="close" i]',
                  '.MuiSnackbar-root button:has(svg[data-testid="CloseIcon"])',
                  '.notistack-SnackbarContainer button[aria-label*="close" i]',
                  '.notistack-SnackbarContainer button[title*="close" i]',
                  '.notistack-SnackbarContainer button:has(svg[data-testid="CloseIcon"])',
                  '.SnackbarContainer-root button[aria-label*="close" i]',
                  '.SnackbarContainer-root button[title*="close" i]',
                  '.SnackbarContainer-root button:has(svg[data-testid="CloseIcon"])',
                  '.ant-notification-notice .ant-notification-notice-close',
                ].join(", ");
                for (let attempt = 0; attempt < 5; attempt++) {
                  const closeBtns = page.locator(toastCloseSelector);
                  const cnt = await closeBtns.count().catch(() => 0);
                  if (cnt === 0) break;
                  let clickedOne = false;
                  const maxScan = Math.min(cnt, 5);
                  for (let i = 0; i < maxScan; i++) {
                    const candidate = closeBtns.nth(i);
                    if (await candidate.isVisible().catch(() => false)) {
                      await candidate.click({ force: true, timeout: 1000 }).catch(() => {});
                      clickedOne = true;
                      break;
                    }
                  }
                  if (!clickedOne) break;
                  await page.waitForTimeout?.(100);
                  const nextCnt = await closeBtns.count().catch(() => 0);
                  if (nextCnt >= cnt) break;
                }
              } catch {}
            };

            const centerScrollElement = async (loc: any) => {
              if (typeof loc?.evaluate === "function") {
                await loc
                  .evaluate(
                    (el: Element) => {
                      el.scrollIntoView?.({ block: "center", inline: "center" });
                    },
                    undefined,
                    { timeout: 2000 }
                  )
                  .catch(() => {});
              }
              await loc.scrollIntoViewIfNeeded?.({ timeout: 2000 }).catch(() => {});
            };

            const actionBtnSelector = SELECTORS.grading.lmsTabPanel3.cellActionBtn;

            const locateTargetRowAndCell = async (locateOpts?: {
              allowTabSwitchOnMiss?: boolean;
              errorPrefix?: string;
            }): Promise<{
              row: { idx: number; startText: string; firstLineText: string; cellCount: number };
              rowLocator: any;
              cellLocator: any;
            }> => {
              const errPrefix = locateOpts?.errorPrefix ? `${locateOpts.errorPrefix}: ` : "";
              let scanResult = await tagAndScanLmsRows().catch(() => ({
                liveContext: context,
                rows: [] as Array<{ idx: number; startText: string; firstLineText: string; cellCount: number }>,
              }));
              let matchingRows = matchStudentRows(scanResult.rows);
              if (matchingRows.length === 0 && locateOpts?.allowTabSwitchOnMiss) {
                await LmsHelpers.ensureCleanDialogAndToast(page, interceptor);
                await LmsHelpers.switchDrawerTab(page, SELECTORS.tabs.grading).catch(() => {});
                await waitForTabPanel3Ready({
                  maxWaitMs: hasTab3InDrawer ? 6000 : 1500,
                  allowTabReload: true,
                });
                scanResult = await tagAndScanLmsRows().catch(() => ({
                  liveContext: context,
                  rows: [] as Array<{ idx: number; startText: string; firstLineText: string; cellCount: number }>,
                }));
                matchingRows = matchStudentRows(scanResult.rows);
              }

              if (matchingRows.length === 0) {
                throw new Error(
                  `${errPrefix}Không tìm thấy dòng của học viên '${fullName}' (${stuId}) trên bảng Chấm bài (#tabpanel-3) lớp ${classCode} (đã quét ${scanResult.rows.length} dòng).`
                );
              }
              if (matchingRows.length > 1) {
                throw new Error(
                  `${errPrefix}Phát hiện ${matchingRows.length} dòng trùng tên '${fullName}' trên bảng Chấm bài (#tabpanel-3). Đã chặn thao tác để tránh chấm nhầm!`
                );
              }

              const matchedRow = matchingRows[0];
              if (
                colIndex + 1 >= matchedRow.cellCount ||
                (expectedTotalColumns > 0 && matchedRow.cellCount !== expectedTotalColumns + 1)
              ) {
                throw new Error(
                  `${errPrefix}Số cột trên DOM #tabpanel-3 (${matchedRow.cellCount - 1} cột bài tập) không khớp với bảng điểm lớp ${classCode} (cần truy cập cột index=${colIndex}, tổng=${expectedTotalColumns}). Vui lòng bấm Quét lại điểm LMS.`
                );
              }

              const rowLocator = scanResult.liveContext
                .locator(`[data-mindx-sub-row-idx="${matchedRow.idx}"]`)
                .first();
              const cellLocator = scanResult.liveContext
                .locator(`[data-mindx-sub-row-idx="${matchedRow.idx}"] > div`)
                .nth(colIndex + 1);
              return { row: matchedRow, rowLocator, cellLocator };
            };

            const ensureCellExpanded = async (
              rowLocator: any,
              cellLocator: any,
              expandOpts?: { waitBeforeFirstClickMs?: number }
            ): Promise<number> => {
              let count = await cellLocator.locator(actionBtnSelector).count().catch(() => 0);
              if (count > 0) return count;

              if (expandOpts?.waitBeforeFirstClickMs && expandOpts.waitBeforeFirstClickMs > 0) {
                await page.waitForTimeout?.(expandOpts.waitBeforeFirstClickMs);
                count = await cellLocator.locator(actionBtnSelector).count().catch(() => 0);
                if (count > 0) return count;
              }

              await dismissLmsToasts();
              await centerScrollElement(cellLocator);
              await cellLocator.click({ force: true, timeout: 4500 }).catch(() => {});
              await page.waitForTimeout?.(350);
              count = await cellLocator.locator(actionBtnSelector).count().catch(() => 0);
              if (count > 0) return count;

              // Retry after clearing overlays via row expand chevron (ExpandMoreIcon ONLY) or cell click
              await LmsHelpers.ensureCleanDialogAndToast(page, interceptor);
              await dismissLmsToasts();

              const expandMoreChevron = rowLocator
                .locator("> div")
                .first()
                .locator('svg[data-testid="ExpandMoreIcon"]')
                .first();
              if ((await expandMoreChevron.count().catch(() => 0)) > 0) {
                const isChevronVis = await expandMoreChevron.isVisible().catch(() => false);
                if (isChevronVis) {
                  await centerScrollElement(expandMoreChevron);
                  await expandMoreChevron.click({ force: true, timeout: 3000 }).catch(() => {});
                  await page.waitForTimeout?.(400);
                  count = await cellLocator.locator(actionBtnSelector).count().catch(() => 0);
                  if (count > 0) return count;
                }
              }

              await centerScrollElement(cellLocator);
              await cellLocator.click({ force: true, timeout: 4500 }).catch(() => {});
              await page.waitForTimeout?.(400);
              count = await cellLocator.locator(actionBtnSelector).count().catch(() => 0);
              if (count > 0) return count;

              if (typeof cellLocator?.evaluate === "function") {
                await cellLocator
                  .evaluate(
                    (el: HTMLElement) => {
                      el.click?.();
                    },
                    undefined,
                    { timeout: 3000 }
                  )
                  .catch(() => {});
                await page.waitForTimeout?.(350);
              }
              return await cellLocator.locator(actionBtnSelector).count().catch(() => 0);
            };

            const initialLocated = await locateTargetRowAndCell({ allowTabSwitchOnMiss: true });
            const lmsRowLocator = initialLocated.rowLocator;
            const lmsCell = initialLocated.cellLocator;
            await centerScrollElement(lmsCell);

            const preExpandText = (await lmsCell.innerText().catch(() => ""))
              .replace(/\s+/g, " ")
              .trim();
            if (
              /not\s*submit|chưa\s*nộp(?!\s*lại)|student\s*not\s*submitted|học\s*sinh\s*chưa\s*nộp(?!\s*lại)|no\s*practice|không\s*có\s*bài\s*thực\s*hành/i.test(
                preExpandText
              )
            ) {
              throw new Error(
                `Học viên '${fullName}' chưa nộp bài trên LMS ở cột này ('${preExpandText}').`
              );
            }

            const actionBtnCount = await ensureCellExpanded(lmsRowLocator, lmsCell);
            if (actionBtnCount === 0) {
              const curCellTxt = (await lmsCell.innerText().catch(() => "")).replace(/\s+/g, " ").trim();
              throw new Error(
                `Không tìm thấy nút Chấm bài/Chỉnh sửa (Mark/Update) khả dụng cho '${fullName}' (ô hiện tại: '${curCellTxt}').`
              );
            }

            const expectedTaskIndex = taskIndexBySubmissionId.get(subId);
            const rawTaskAtts = rawAttachmentsBySubmissionId.get(subId) || [];
            const expectedRawBasenames = Array.from(
              new Set(
                rawTaskAtts
                  .map((a) => String(a || "").split("/").pop()?.trim().toLowerCase() || "")
                  .filter(Boolean)
              )
            );
            const expectedFileTokens = Array.from(
              new Set(
                String(freshRecord.originalFileName || "")
                  .split(",")
                  .flatMap((f) => {
                    const base = stripMindxUploadTimestampPrefix(f).trim().toLowerCase();
                    if (!base) return [];
                    try {
                      return [base, decodeURIComponent(base)];
                    } catch {
                      return [base];
                    }
                  })
                  .filter(Boolean)
              )
            );

            const readDialogHrefs = async (dlg: any): Promise<string> => {
              try {
                const hrefs = await dlg.locator("a[href]").evaluateAll((els: Element[]) =>
                  els.map((e) => e.getAttribute("href") || "").filter(Boolean)
                );
                return Array.isArray(hrefs) ? hrefs.join(" ") : "";
              } catch {
                return "";
              }
            };

            const dialogMatchesExpectedTask = (txt: string, hrefs = ""): boolean => {
              const combined = `${txt} ${hrefs}`.toLowerCase();
              let combinedDecoded = combined;
              try {
                combinedDecoded = decodeURIComponent(combined);
              } catch {}
              // If dual-task homework with explicit task index (1 or 2), verify task index label if dialog states one
              if (typeof expectedTaskIndex === "number" && expectedTaskIndex >= 1) {
                const taskNumMatch = combined.match(/(?:practice\s*task|bài\s*thực\s*hành)\s*(?:\(\s*no\.?\s*)?(\d+)/i);
                if (taskNumMatch && Number(taskNumMatch[1]) !== expectedTaskIndex) {
                  return false;
                }
              }
              if (expectedRawBasenames.length > 0) {
                const hasRaw = expectedRawBasenames.some(
                  (tok) => combined.includes(tok) || combinedDecoded.includes(tok)
                );
                if (hasRaw) return true;
                // If the dialog/hrefs contain ANY timestamped upload filename (e.g. 1795613534707-index.html)
                // that did NOT match expectedRawBasenames, this modal belongs to a different attachment/task!
                if (/\b\d{12,14}-[a-z0-9._-]+/i.test(combinedDecoded)) {
                  return false;
                }
              }
              if (expectedFileTokens.length === 0) return true;
              return expectedFileTokens.some(
                (tok) => combined.includes(tok) || combinedDecoded.includes(tok)
              );
            };
            const dialogMatchesExpectedAttachment = dialogMatchesExpectedTask;

            const lmsDialogSelector = SELECTORS.grading.lmsTabPanel3.dialog;
            let lmsDialog = page.locator(lmsDialogSelector).last();

            const openTaskModalResilient = async (
              btnIndex: number,
              initialCell?: any
            ): Promise<any> => {
              const resolveRefreshedButton = async (): Promise<any> => {
                const located = await locateTargetRowAndCell();
                let count = await located.cellLocator.locator(actionBtnSelector).count().catch(() => 0);
                if (count === 0) {
                  count = await ensureCellExpanded(located.rowLocator, located.cellLocator);
                }
                if (count === 0) {
                  throw new Error(
                    `Không tìm thấy nút Chấm bài/Chỉnh sửa (Mark/Update) cho '${fullName}' sau khi mở rộng ô #tabpanel-3.`
                  );
                }
                if (btnIndex < 0 || btnIndex >= count) {
                  throw new Error(
                    `Chỉ số nút bài thực hành (${btnIndex + 1}) vượt quá số nút hiện có (${count}) của '${fullName}' trên #tabpanel-3.`
                  );
                }
                return located.cellLocator.locator(actionBtnSelector).nth(btnIndex);
              };

              let lastErr: unknown = null;

              // Attempt 1: Dismiss toasts + center-scroll + Playwright force click + wait visible (4500ms)
              try {
                if ((process as any).__mindxQueueStopped === true) {
                  throw new Error("QUEUE_STOPPED: Tác vụ đã bị dừng khẩn cấp (Stop Bot).");
                }
                await dismissLmsToasts();
                let btn1: any;
                if (initialCell) {
                  const cnt1 = await initialCell.locator(actionBtnSelector).count().catch(() => 0);
                  if (btnIndex >= 0 && btnIndex < cnt1) {
                    btn1 = initialCell.locator(actionBtnSelector).nth(btnIndex);
                  } else {
                    btn1 = await resolveRefreshedButton();
                  }
                } else {
                  btn1 = await resolveRefreshedButton();
                }
                await centerScrollElement(btn1);
                await btn1.click({ force: true, timeout: 4500 });
                await page.waitForTimeout?.(350);
                const dlg1 = page.locator(lmsDialogSelector).last();
                await dlg1.waitFor({ state: "visible", timeout: 4500 });
                return dlg1;
              } catch (err1: unknown) {
                if (isQueueStoppedError(err1) || (process as any).__mindxQueueStopped === true) {
                  throw err1;
                }
                lastErr = err1;
              }

              // Attempt 2: Clean stale dialog/toasts + re-scan rows & re-expand cell if needed + center-scroll + force click (4500ms)
              try {
                await LmsHelpers.ensureCleanDialogAndToast(page, interceptor);
                await dismissLmsToasts();
                const btn2 = await resolveRefreshedButton();
                await centerScrollElement(btn2);
                await btn2.click({ force: true, timeout: 4500 });
                await page.waitForTimeout?.(350);
                const dlg2 = page.locator(lmsDialogSelector).last();
                await dlg2.waitFor({ state: "visible", timeout: 4500 });
                return dlg2;
              } catch (err2: unknown) {
                if (isQueueStoppedError(err2) || (process as any).__mindxQueueStopped === true) {
                  throw err2;
                }
                lastErr = err2;
              }

              // Attempt 3: Clean stale dialog/toasts + re-locate refreshed button + center-scroll + direct DOM .click() (6000ms)
              try {
                await LmsHelpers.ensureCleanDialogAndToast(page, interceptor);
                await dismissLmsToasts();
                const btn3 = await resolveRefreshedButton();
                await centerScrollElement(btn3);
                if (typeof (btn3 as any).evaluate === "function") {
                  await btn3.evaluate(
                    (el: HTMLElement) => {
                      el.click();
                    },
                    undefined,
                    { timeout: 4500 }
                  );
                } else {
                  await btn3.click({ force: true, timeout: 4500 });
                }
                await page.waitForTimeout?.(350);
                const dlg3 = page.locator(lmsDialogSelector).last();
                await dlg3.waitFor({ state: "visible", timeout: 6000 });
                return dlg3;
              } catch (err3: unknown) {
                if (isQueueStoppedError(err3) || (process as any).__mindxQueueStopped === true) {
                  throw err3;
                }
                lastErr = err3;
              }

              const rawMsg =
                lastErr instanceof Error
                  ? lastErr.message
                  : String(lastErr ?? "Timeout mở modal chấm bài trên LMS");
              throw new Error(stripAnsiCodes(rawMsg).trim());
            };

            const openTaskModalAt = async (btnIndex: number) => {
              lmsDialog = await openTaskModalResilient(btnIndex, lmsCell);
            };

            const preferredBtnIdx =
              typeof expectedTaskIndex === "number" &&
              expectedTaskIndex >= 1 &&
              expectedTaskIndex <= actionBtnCount
                ? expectedTaskIndex - 1
                : 0;
            let selectedBtnIdx = preferredBtnIdx;
            await openTaskModalAt(preferredBtnIdx);
            let lmsDialogText = (await lmsDialog.innerText().catch(() => "")).trim();
            let lmsDialogHrefs = await readDialogHrefs(lmsDialog);

            if (
              actionBtnCount > 1 &&
              !dialogMatchesExpectedAttachment(lmsDialogText, lmsDialogHrefs)
            ) {
              let matchedAlt = false;
              await page.keyboard?.press?.("Escape").catch(() => {});
              await page.waitForTimeout?.(250);
              for (let altIdx = 0; altIdx < actionBtnCount; altIdx++) {
                if (altIdx === preferredBtnIdx) continue;
                await openTaskModalAt(altIdx);
                const altText = (await lmsDialog.innerText().catch(() => "")).trim();
                const altHrefs = await readDialogHrefs(lmsDialog);
                if (dialogMatchesExpectedAttachment(altText, altHrefs)) {
                  selectedBtnIdx = altIdx;
                  lmsDialogText = altText;
                  lmsDialogHrefs = altHrefs;
                  matchedAlt = true;
                  break;
                }
                await page.keyboard?.press?.("Escape").catch(() => {});
                await page.waitForTimeout?.(250);
              }
              if (!matchedAlt) {
                throw new Error(
                  `Không tìm thấy bài thực hành khớp tệp '${freshRecord.originalFileName}' của '${fullName}' trên LMS (#tabpanel-3). Đã hủy thao tác an toàn.`
                );
              }
            }

            if (
              !lmsDialogText ||
              !lmsDialogText.toUpperCase().includes(classCode) ||
              !normalizeVietnameseName(lmsDialogText).includes(targetNormName)
            ) {
              await page.keyboard?.press?.("Escape").catch(() => {});
              throw new Error(
                `Modal chấm bài trên LMS không khớp định danh lớp '${classCode}' và học viên '${fullName}'. Đã đóng modal để tránh chấm nhầm!`
              );
            }

            if (
              expectedFileTokens.length > 0 &&
              /\bsubmission\b|bài\s*nộp/i.test(lmsDialogText) &&
              !/link\s*submission|link\s*bài\s*tập/i.test(lmsDialogText) &&
              !dialogMatchesExpectedAttachment(lmsDialogText, lmsDialogHrefs)
            ) {
              await page.keyboard?.press?.("Escape").catch(() => {});
              throw new Error(
                `Tệp đính kèm trên Modal LMS của '${fullName}' không khớp với tệp đã duyệt ('${freshRecord.originalFileName}'). Đã đóng modal an toàn.`
              );
            }

            const plainNote = normalizeComparableNoteText(freshRecord.feedbackHtml);
            const safeNoteBlocks = parseFeedbackHtmlToSafeBlocks(freshRecord.feedbackHtml);
            if (!plainNote || safeNoteBlocks.length === 0) {
              await page.keyboard?.press?.("Escape").catch(() => {});
              throw new Error(
                `Nội dung nhận xét của '${fullName}' (${subId}) đang trống, không thể lưu lên LMS.`
              );
            }

            // 1. Select MARK vs REDO radio
            const lmsRadioSelector =
              decision === "REDO"
                ? SELECTORS.grading.lmsTabPanel3.radioRedo
                : SELECTORS.grading.lmsTabPanel3.radioMark;
            const lmsRadio = lmsDialog.locator(lmsRadioSelector).first();
            if ((await lmsRadio.count().catch(() => 0)) === 0) {
              await page.keyboard?.press?.("Escape").catch(() => {});
              throw new Error(
                `Không tìm thấy tùy chọn '${decision === "REDO" ? "REDO" : "MARK"}' trên Modal LMS cho '${fullName}'.`
              );
            }
            const isRadioDisabled =
              typeof (lmsRadio as any).isDisabled === "function"
                ? await (lmsRadio as any).isDisabled().catch(() => false)
                : false;
            if (isRadioDisabled) {
              const radioRedoLoc = lmsDialog
                .locator(SELECTORS.grading.lmsTabPanel3.radioRedo)
                .first();
              const isRedoChecked =
                decision === "GRADE" && (await radioRedoLoc.count().catch(() => 0)) > 0
                  ? await radioRedoLoc.isChecked({ timeout: 1500 }).catch(() => false)
                  : false;
              await page.keyboard?.press?.("Escape").catch(() => {});
              if (decision === "GRADE" && isRedoChecked) {
                throw new Error(
                  `Bài của '${fullName}' đang ở trạng thái 'Yêu cầu làm lại (REDO)' trên MindX LMS và học viên chưa nộp lại, nên LMS khóa chức năng Chấm điểm cho đến khi học viên nộp bài mới.`
                );
              }
              throw new Error(
                `Tùy chọn '${decision}' đang bị khóa (disabled) trên Modal LMS cho '${fullName}'.`
              );
            }
            await lmsRadio.click({ force: true });

            // 2. Fill integer score (0..100) when decision === "GRADE"
            if (decision === "GRADE") {
              const lmsScoreInput = lmsDialog
                .locator(SELECTORS.grading.lmsTabPanel3.scoreInput)
                .first();
              if ((await lmsScoreInput.count().catch(() => 0)) === 0) {
                await page.keyboard?.press?.("Escape").catch(() => {});
                throw new Error(
                  `Không tìm thấy ô nhập điểm (Input score) trên Modal LMS cho '${fullName}'.`
                );
              }
              await lmsScoreInput.fill(String(intScore));
              await lmsScoreInput.evaluate((el: HTMLInputElement) => {
                el.dispatchEvent(new Event("blur", { bubbles: true }));
              });
              const currentTypedScore = String(
                await lmsScoreInput.inputValue().catch(() => "")
              ).trim();
              if (currentTypedScore !== String(intScore)) {
                await page.keyboard?.press?.("Escape").catch(() => {});
                throw new Error(
                  `Ô điểm trên Modal LMS ('${currentTypedScore}') không nhận đúng giá trị '${intScore}'.`
                );
              }
            }

            // 3. Populate ReactQuill .ql-editor via safe DOM nodes (zero innerHTML XSS sink)
            const lmsQuill = lmsDialog.locator(SELECTORS.grading.lmsTabPanel3.quillEditor).first();
            if ((await lmsQuill.count().catch(() => 0)) === 0) {
              await page.keyboard?.press?.("Escape").catch(() => {});
              throw new Error(
                `Không tìm thấy ô nhận xét (.ql-editor) trên Modal LMS cho '${fullName}'.`
              );
            }
            await lmsQuill.click({ force: true }).catch(() => {});
            await lmsQuill.evaluate((el: HTMLElement, blocks: SafeNoteRun[][]) => {
              el.replaceChildren();
              el.classList.remove("ql-blank");
              for (const runs of blocks) {
                const pEl = document.createElement("p");
                for (const run of runs) {
                  if (!run.text) continue;
                  let node: Node = document.createTextNode(run.text);
                  if (run.code) {
                    const codeEl = document.createElement("code");
                    codeEl.appendChild(node);
                    node = codeEl;
                  }
                  if (run.italic) {
                    const emEl = document.createElement("em");
                    emEl.appendChild(node);
                    node = emEl;
                  }
                  if (run.bold) {
                    const strongEl = document.createElement("strong");
                    strongEl.appendChild(node);
                    node = strongEl;
                  }
                  pEl.appendChild(node);
                }
                el.appendChild(pEl);
              }
              el.dispatchEvent(new Event("input", { bubbles: true }));
              el.dispatchEvent(new Event("change", { bubbles: true }));
            }, safeNoteBlocks);

            if (typeof page.keyboard?.insertText === "function") {
              await page.keyboard.press("End").catch(() => {});
              await page.keyboard.insertText(" ").catch(() => {});
              await page.keyboard.press("Backspace").catch(() => {});
            }
            await page.waitForTimeout?.(200);

            const preSaveEditorRaw = await lmsQuill.innerText().catch(() => "");
            if (
              !doesNormalizedNoteMatch({
                actualRaw: preSaveEditorRaw,
                expectedHtml: freshRecord.feedbackHtml || "",
                expectedPlainLines: plainNote,
                actualIsPlainEditorText: true,
              })
            ) {
              await page.keyboard?.press?.("Escape").catch(() => {});
              throw new Error(
                `Ô nhận xét (.ql-editor) trên Modal LMS của '${fullName}' không khớp nội dung chuẩn bị lưu.`
              );
            }

            // 4. Pre-Save SQLite CAS Integrity Check immediately before clicking Save
            const preClickRecord = homeworkSubmissionRepo.findBySubmissionId(subId);
            if (
              !preClickRecord ||
              (preClickRecord.status !== "APPROVED" && preClickRecord.status !== "FAILED") ||
              !verifyHomeworkContentIntegrity(preClickRecord) ||
              preClickRecord.contentHash !== approvedHash ||
              (preClickRecord.feedbackHtml ?? "") !== (freshRecord.feedbackHtml ?? "") ||
              (preClickRecord.decision || "GRADE") !== decision ||
              (preClickRecord.teacherOverrideScore ?? preClickRecord.calculatedScore ?? 0) !==
                effectiveScore
            ) {
              await page.keyboard?.press?.("Escape").catch(() => {});
              if (preClickRecord && !verifyHomeworkContentIntegrity(preClickRecord)) {
                homeworkSubmissionRepo.upsert({
                  ...preClickRecord,
                  status: "WAITING_APPROVAL",
                  verifiedAt: null,
                });
              }
              throw new Error(
                `Dữ liệu chấm bài '${subId}' đã bị thay đổi ngay trước khi bấm Save trên LMS. Đã hủy thao tác Lưu và hạ về WAITING_APPROVAL.`
              );
            }

            // 4b. Pre-Save Live LMS Submission Version Verification immediately before clicking Save (P1-01 #3)
            const liveVersionCheckTab3 = await verifyLiveSubmissionVersionBeforeWrite({
              classId,
              classCode,
              sessionId,
              expectedLessonId,
              lmsClassIdOverride: options.lmsClassIdOverride?.trim() || expectedLmsClassId || undefined,
              graphqlEndpoint: options.graphqlEndpoint,
              authTokenOverride: options.authTokenOverride,
              approvedRecord: preClickRecord,
              approvedHash,
              fullName,
              expectedStudentUid: matrixStudentUidById.get(stuId) || "",
            });
            if (!liveVersionCheckTab3.ok) {
              await page.keyboard?.press?.("Escape").catch(() => {});
              throw new Error(
                liveVersionCheckTab3.reason ||
                  `[LMS Version Changed] Không thể xác minh phiên bản bài nộp '${subId}' trên MindX LMS trước khi bấm Save. Đã hủy bấm Lưu an toàn.`
              );
            }

            const lmsSaveBtn = lmsDialog.locator(SELECTORS.grading.lmsTabPanel3.saveButton).first();
            if ((await lmsSaveBtn.count().catch(() => 0)) === 0) {
              await page.keyboard?.press?.("Escape").catch(() => {});
              throw new Error(`Không tìm thấy nút Save trên Modal LMS cho '${fullName}'.`);
            }

            const expectedOpName =
              decision === "REDO" ? "RequestRedoSubmission" : "MarkStudentSubmission";
            const expectedRootField =
              decision === "REDO" ? "requestRedoSubmission" : "markStudentSubmission";
            const expectedStudentUid = String(
              liveVersionCheckTab3.expectedStudentUid ||
                matrixStudentUidById.get(stuId) ||
                ""
            ).trim();

            const lmsRequestPredicate = (postData?: string | null): boolean => {
              if (!postData) return false;
              try {
                const parsed = JSON.parse(postData);
                const opName = String(parsed?.operationName || "").trim();
                const queryStr = String(parsed?.query || "");
                if (
                  opName !== expectedOpName &&
                  !new RegExp(`\\b${expectedRootField}\\b`).test(queryStr)
                ) {
                  return false;
                }
                const payload = parsed?.variables?.payload;
                if (!payload || typeof payload !== "object") return false;
                if (String(payload.id || "").trim() !== subId) return false;
                if (decision === "GRADE") {
                  if (String(payload.score ?? "").trim() !== String(intScore)) {
                    return false;
                  }
                }
                if (
                  !doesNormalizedNoteMatch({
                    actualRaw: String(payload.note || ""),
                    expectedHtml: freshRecord.feedbackHtml || "",
                    expectedPlainLines: plainNote,
                    actualIsPlainEditorText: false,
                  })
                ) {
                  return false;
                }
                return true;
              } catch {
                return false;
              }
            };

            const [lmsApiRes] = await Promise.all([
              interceptor.waitForApiResponse("mindx.edu.vn", {
                method: "POST",
                timeoutMs: 15000,
                requestPredicate: lmsRequestPredicate,
              }),
              lmsSaveBtn.click({ force: true }),
            ]);

            const lmsHttpStatus =
              typeof lmsApiRes?.status === "function" ? lmsApiRes.status() : 200;
            if (lmsHttpStatus !== 200 && lmsHttpStatus !== 201) {
              throw new Error(`API ${expectedOpName} trả về HTTP status ${lmsHttpStatus}.`);
            }

            const lmsResJson =
              typeof lmsApiRes?.json === "function"
                ? await lmsApiRes.json().catch(() => ({}))
                : {};
            if (lmsResJson && Array.isArray(lmsResJson.errors) && lmsResJson.errors.length > 0) {
              throw new Error(
                `GraphQL ${expectedOpName} trả về lỗi: ${
                  lmsResJson.errors[0]?.message || "Unknown GraphQL error"
                }`
              );
            }

            const returnedSub =
              lmsResJson?.data?.studentHomework?.[expectedRootField] ??
              lmsResJson?.data?.[expectedRootField];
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
              if (expectedStudentUid ? retUid !== expectedStudentUid : retUid !== stuId) {
                throw new Error(
                  `GraphQL ${expectedOpName} trả về studentUid '${retUid}' không khớp học viên '${fullName}'.`
                );
              }
            }
            if (returnedSub.classId && expectedLmsClassId) {
              const retCid = String(returnedSub.classId).trim();
              if (retCid !== expectedLmsClassId && retCid.toUpperCase() !== classId) {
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
              if (Number(returnedSub.score) !== intScore) {
                throw new Error(
                  `GraphQL ${expectedOpName} trả về score '${String(returnedSub.score)}' không khớp với '${intScore}'.`
                );
              }
              if (String(returnedSub.status || "").trim().toUpperCase() !== "MARKED") {
                throw new Error(
                  `GraphQL ${expectedOpName} trả về status '${String(returnedSub.status)}' (mong đợi MARKED).`
                );
              }
            } else if (String(returnedSub.status || "").trim().toUpperCase() !== "REDO") {
              throw new Error(
                `GraphQL ${expectedOpName} trả về status '${String(returnedSub.status)}' (mong đợi REDO).`
              );
            }
            if (
              typeof returnedSub.note === "string" &&
              !doesNormalizedNoteMatch({
                actualRaw: returnedSub.note,
                expectedHtml: freshRecord.feedbackHtml || "",
                expectedPlainLines: plainNote,
                actualIsPlainEditorText: false,
              })
            ) {
              throw new Error(
                `GraphQL ${expectedOpName} trả về note không khớp với bản nhận xét đã duyệt.`
              );
            }

            savedCount++;

            // 5. Post-Save SQLite Drift Check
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

            // 6. Read-after-Write DOM Verification (Expanded Cell + Re-opened Modal, with strict GraphQL fallback)
            await lmsDialog.waitFor({ state: "hidden", timeout: 4000 }).catch(() => {});
            await page.waitForTimeout?.(350);
            await LmsHelpers.ensureCleanDialogAndToast(page, interceptor);
            await dismissLmsToasts();

            const locateAndReadVerifyCell = async () => {
              let located = await locateTargetRowAndCell({
                errorPrefix: "Read-after-Write thất bại",
              });
              await centerScrollElement(located.cellLocator);

              // Tolerate momentary React re-render / collapse right after Save (~500ms)
              let btnCount = await located.cellLocator
                .locator(actionBtnSelector)
                .count()
                .catch(() => 0);
              if (btnCount === 0) {
                btnCount = await ensureCellExpanded(located.rowLocator, located.cellLocator, {
                  waitBeforeFirstClickMs: 250,
                });
              }
              if (btnCount === 0) {
                await page.waitForTimeout?.(250);
                located = await locateTargetRowAndCell({
                  errorPrefix: "Read-after-Write thất bại",
                });
                btnCount = await ensureCellExpanded(located.rowLocator, located.cellLocator);
              }
              if (btnCount === 0) {
                const curVerifyTxt = (await located.cellLocator.innerText().catch(() => ""))
                  .replace(/\s+/g, " ")
                  .trim();
                throw new Error(
                  `Read-after-Write thất bại cho '${fullName}': Không tìm thấy nút Update/Mark khả dụng trên #tabpanel-3 sau khi lưu (ô hiện tại: '${curVerifyTxt}').`
                );
              }
              if (selectedBtnIdx < 0 || selectedBtnIdx >= btnCount) {
                throw new Error(
                  `Read-after-Write thất bại cho '${fullName}': Chỉ số bài thực hành (${selectedBtnIdx + 1}) vượt quá số nút hiển thị (${btnCount}) trên #tabpanel-3.`
                );
              }

              const btns = located.cellLocator.locator(actionBtnSelector);
              const btnIdx = selectedBtnIdx;
              let itemScope: any = located.cellLocator;
              if (btnCount > 1) {
                const targetBtn = btns.nth(btnIdx);
                for (const relUp of ["..", "../..", "../../.."]) {
                  const anc = targetBtn.locator(relUp);
                  if ((await anc.count().catch(() => 0)) === 0) continue;
                  const ancBtns = await anc.locator(actionBtnSelector).count().catch(() => 0);
                  const ancText = (await anc.innerText().catch(() => ""))
                    .replace(/\s+/g, " ")
                    .trim();
                  if (
                    ancBtns === 1 &&
                    /\d+\s*\/\s*100|--\s*\/\s*100|redo|làm\s*lại/i.test(ancText)
                  ) {
                    itemScope = anc;
                    break;
                  }
                }
              }

              const cellText = (await itemScope.innerText().catch(() => ""))
                .replace(/\s+/g, " ")
                .trim();
              return { verifyCell: located.cellLocator, verifyBtnIdx: btnIdx, verifyCellText: cellText };
            };

            const isVerifyCellTextMatched = (cellText: string): boolean => {
              if (decision === "REDO") {
                return /redo\s*requested|đã\s*yêu\s*cầu\s*làm\s*lại|làm\s*lại|chưa\s*nộp\s*lại|not\s*resubmitted/i.test(
                  cellText
                );
              }
              const scoreRegex = new RegExp(`(^|[^0-9-])${intScore}\\s*\\/\\s*100([^0-9]|$)`, "i");
              return (
                scoreRegex.test(cellText) &&
                !/--\s*\/\s*100|not\s*submit|chưa\s*nộp/i.test(cellText)
              );
            };

            let verifyState = await locateAndReadVerifyCell();
            if (!isVerifyCellTextMatched(verifyState.verifyCellText)) {
              await page.waitForTimeout?.(350);
              verifyState = await locateAndReadVerifyCell();
            }

            if (!isVerifyCellTextMatched(verifyState.verifyCellText)) {
              if (decision === "REDO") {
                throw new Error(
                  `Read-after-Write thất bại cho '${fullName}': Ô bài nộp đọc lại là '${verifyState.verifyCellText}' (mong đợi Redo Requested).`
                );
              }
              throw new Error(
                `Read-after-Write thất bại cho '${fullName}': Ô điểm trên #tabpanel-3 đọc lại là '${verifyState.verifyCellText}', không khớp '${intScore}/100'.`
              );
            }

            const { verifyCell, verifyBtnIdx } = verifyState;

            // Re-open Update modal (3 resilient attempts) to verify persisted radio, score, and ReactQuill note
            let readbackModal: any = null;
            let modalReopenError: unknown = null;
            try {
              readbackModal = await openTaskModalResilient(verifyBtnIdx, verifyCell);
            } catch (reopenErr: unknown) {
              if (isQueueStoppedError(reopenErr) || (process as any).__mindxQueueStopped === true) {
                throw reopenErr;
              }
              modalReopenError = reopenErr;
            }

            if (readbackModal && !modalReopenError) {
              const readbackModalText = (await readbackModal.innerText().catch(() => "")).trim();
              if (
                !readbackModalText.toUpperCase().includes(classCode) ||
                !normalizeVietnameseName(readbackModalText).includes(targetNormName)
              ) {
                await page.keyboard?.press?.("Escape").catch(() => {});
                throw new Error(
                  `Read-after-Write thất bại: Modal đọc lại không khớp định danh '${classCode}' / '${fullName}'.`
                );
              }

              const readbackRadio = readbackModal.locator(lmsRadioSelector).first();
              if (typeof (readbackRadio as any).isChecked === "function") {
                const checked = await (readbackRadio as any).isChecked().catch(() => false);
                if (!checked) {
                  await page.keyboard?.press?.("Escape").catch(() => {});
                  throw new Error(
                    `Read-after-Write thất bại: Trạng thái lựa chọn (${decision}) trên Modal LMS không được lưu.`
                  );
                }
              }

              if (decision === "GRADE") {
                const readbackScoreInput = readbackModal
                  .locator(SELECTORS.grading.lmsTabPanel3.scoreInput)
                  .first();
                const persistedScore = String(
                  await readbackScoreInput.inputValue().catch(() => "")
                ).trim();
                if (persistedScore !== String(intScore)) {
                  await page.keyboard?.press?.("Escape").catch(() => {});
                  throw new Error(
                    `Read-after-Write thất bại: Điểm lưu trên Modal LMS ('${persistedScore}') không khớp '${intScore}'.`
                  );
                }
              }

              const readbackQuill = readbackModal
                .locator(SELECTORS.grading.lmsTabPanel3.quillEditor)
                .first();
              const persistedNoteRaw = await readbackQuill.innerText().catch(() => "");
              if (
                !doesNormalizedNoteMatch({
                  actualRaw: persistedNoteRaw,
                  expectedHtml: freshRecord.feedbackHtml || "",
                  expectedPlainLines: plainNote,
                  actualIsPlainEditorText: true,
                })
              ) {
                const persistedNote = normalizePlainEditorText(persistedNoteRaw);
                await page.keyboard?.press?.("Escape").catch(() => {});
                throw new Error(
                  `Read-after-Write thất bại: Nhận xét lưu trên Modal LMS ('${persistedNote}') không khớp bản đã duyệt.`
                );
              }

              const exitBtn = readbackModal
                .locator(SELECTORS.grading.lmsTabPanel3.exitButton)
                .first();
              if ((await exitBtn.count().catch(() => 0)) > 0) {
                await exitBtn.click({ force: true }).catch(() => {});
              } else {
                await page.keyboard?.press?.("Escape").catch(() => {});
              }
              await page.waitForTimeout?.(200);
              await LmsHelpers.ensureCleanDialogAndToast(page, interceptor);
            } else {
              // Strict fail-closed Live GraphQL Read-after-Write fallback ONLY after:
              // 1) MarkStudentSubmission/RequestRedoSubmission already returned verified HTTP 200
              // 2) #tabpanel-3 cell already displayed the matching score / Redo Requested
              // 3) All 3 resilient attempts to re-open the Update modal timed out
              await LmsHelpers.ensureCleanDialogAndToast(page, interceptor).catch(() => {});
              const cleanReopenErr = stripAnsiCodes(
                modalReopenError instanceof Error
                  ? modalReopenError.message
                  : String(modalReopenError ?? "Timeout mở lại modal Update")
              ).trim();
              const canUseGqlReadback =
                Boolean(expectedLmsClassId) &&
                String(process.env.MINDX_LMS_API_READ ?? "").trim().toLowerCase() !== "false";

              if (!canUseGqlReadback) {
                throw new Error(
                  `Read-after-Write thất bại: Không mở lại được modal Update của '${fullName}' sau 3 lần thử (${cleanReopenErr}).`
                );
              }

              let subRes: { submissionGqlData: any | null; error?: string };
              try {
                subRes = await lmsHttpClient.findStudentSubmissionByClass(
                  "TEACHER",
                  expectedLmsClassId,
                  { timeoutMs: 12000 }
                );
              } catch (gqlErr: unknown) {
                if (isQueueStoppedError(gqlErr)) throw gqlErr;
                const cleanGqlErr = stripAnsiCodes(
                  gqlErr instanceof Error ? gqlErr.message : String(gqlErr)
                ).trim();
                throw new Error(
                  `Read-after-Write thất bại: Không mở lại được modal Update (${cleanReopenErr}) và kiểm tra GraphQL dự phòng lỗi (${cleanGqlErr}).`
                );
              }

              if (subRes.error) {
                throw new Error(
                  `Read-after-Write thất bại: Không mở lại được modal Update (${cleanReopenErr}) và GraphQL FindStudentSubmissionByClass báo lỗi (${stripAnsiCodes(subRes.error)}).`
                );
              }

              const gqlSubmissions = Array.isArray(subRes.submissionGqlData?.submissions)
                ? subRes.submissionGqlData.submissions
                : null;
              if (!gqlSubmissions) {
                throw new Error(
                  `Read-after-Write thất bại: Không mở lại được modal Update (${cleanReopenErr}) và GraphQL không trả về danh sách submissions hợp lệ.`
                );
              }

              const matchedSubs = gqlSubmissions.filter(
                (s: any) => s && typeof s === "object" && String(s.id || "").trim() === subId
              );
              if (matchedSubs.length !== 1) {
                throw new Error(
                  `Read-after-Write thất bại: Không mở lại được modal Update (${cleanReopenErr}) và GraphQL tìm thấy ${matchedSubs.length} bản ghi khớp submissionId='${subId}'.`
                );
              }

              const persistedSub = matchedSubs[0];
              const effectiveExpectedStudentUid =
                expectedStudentUid ||
                (returnedSub.studentUid ? String(returnedSub.studentUid).trim() : "");

              if (persistedSub.classId && expectedLmsClassId) {
                const retCid = String(persistedSub.classId).trim();
                if (retCid !== expectedLmsClassId && retCid.toUpperCase() !== classId) {
                  throw new Error(
                    `Read-after-Write GraphQL thất bại: classId '${retCid}' không khớp lớp '${classCode}'.`
                  );
                }
              }
              if (persistedSub.studentUid && effectiveExpectedStudentUid) {
                const retUid = String(persistedSub.studentUid).trim();
                if (retUid !== effectiveExpectedStudentUid) {
                  throw new Error(
                    `Read-after-Write GraphQL thất bại: studentUid '${retUid}' không khớp '${effectiveExpectedStudentUid}' của '${fullName}'.`
                  );
                }
              }
              if (persistedSub.lessonId && expectedLessonId) {
                const retLid = String(persistedSub.lessonId).trim();
                if (retLid !== expectedLessonId) {
                  throw new Error(
                    `Read-after-Write GraphQL thất bại: lessonId '${retLid}' không khớp cột '${expectedLessonId}'.`
                  );
                }
              }

              const persistedStatus = String(persistedSub.status || "").trim().toUpperCase();
              if (decision === "GRADE") {
                if (persistedStatus !== "MARKED") {
                  throw new Error(
                    `Read-after-Write GraphQL thất bại cho '${fullName}': status='${persistedStatus}' (mong đợi MARKED).`
                  );
                }
                const rawPersistedScore = persistedSub.score;
                const hasNumericScore =
                  rawPersistedScore !== null &&
                  rawPersistedScore !== undefined &&
                  typeof rawPersistedScore !== "boolean" &&
                  String(rawPersistedScore).trim() !== "" &&
                  Number.isFinite(Number(rawPersistedScore));
                if (!hasNumericScore || Number(rawPersistedScore) !== intScore) {
                  throw new Error(
                    `Read-after-Write GraphQL thất bại cho '${fullName}': score='${String(rawPersistedScore)}' không khớp '${intScore}'.`
                  );
                }
              } else {
                if (persistedStatus !== "REDO") {
                  throw new Error(
                    `Read-after-Write GraphQL thất bại cho '${fullName}': status='${persistedStatus}' (mong đợi REDO).`
                  );
                }
              }

              if (
                typeof persistedSub.note !== "string" ||
                !doesNormalizedNoteMatch({
                  actualRaw: persistedSub.note,
                  expectedHtml: freshRecord.feedbackHtml || "",
                  expectedPlainLines: plainNote,
                  actualIsPlainEditorText: false,
                })
              ) {
                throw new Error(
                  `Read-after-Write GraphQL thất bại cho '${fullName}': Nhận xét lưu trên server LMS không khớp với bản đã duyệt.`
                );
              }

              jobLogRepo.add({
                jobId,
                jobType: "SAVE_HOMEWORK_GRADES",
                classId,
                sessionId,
                studentId: stuId,
                submissionId: subId,
                level: "INFO",
                message: `Read-after-Write: Modal Update không mở lại được sau 3 lần thử (${cleanReopenErr}); đã xác minh thành công qua ô #tabpanel-3 + đọc trực tiếp GraphQL FindStudentSubmissionByClass cho ${fullName} (${
                  decision === "REDO" ? "Làm lại" : `${intScore}/100`
                }, submissionId=${subId}).`,
              });
            }

            // Final Post-Readback Drift & Conditional Verification Check
            const finalRecordLms = homeworkSubmissionRepo.findBySubmissionId(subId);
            if (
              !finalRecordLms ||
              (finalRecordLms.status !== "APPROVED" && finalRecordLms.status !== "FAILED") ||
              !verifyHomeworkContentIntegrity(finalRecordLms) ||
              finalRecordLms.contentHash !== approvedHash
            ) {
              throw new Error(
                `Nội dung bài chấm '${subId}' đã bị chỉnh sửa trong lúc đọc lại DOM (Read-after-Write). Giữ nguyên bản mới để duyệt lại.`
              );
            }

            const verifyUpdateLms = homeworkSubmissionRepo.markVerified(subId, approvedHash);
            if (!verifyUpdateLms || verifyUpdateLms.changes !== 1) {
              throw new Error(
                `Không thể nâng trạng thái VERIFIED cho bài nộp '${subId}' do dữ liệu đã thay đổi.`
              );
            }
            verifiedCount++;
            processedSubmissionIds.push(subId);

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

          const escapedStuId = stuId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
          const escapedSubId = subId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
          const exactIdRegex = new RegExp(`(^|[^a-zA-Z0-9_-])${escapedStuId}([^a-zA-Z0-9_-]|$)`, "i");
          const exactSubIdRegex = new RegExp(`(^|[^a-zA-Z0-9_-])${escapedSubId}([^a-zA-Z0-9_-]|$)`, "i");

          const findTargetCellLocator = async () => {
            const rowItems = context.locator(
              'div:has(> div > svg[data-testid="ExpandMoreIcon"]), div:has(> div > svg[data-testid="ExpandLessIcon"]), table tbody tr'
            );
            const rowCount = await rowItems.count().catch(() => 0);
            for (let r = 0; r < rowCount; r++) {
              const item = rowItems.nth(r);
              const hasDirectTd = (await item.locator("> td").count().catch(() => 0)) > 0;
              const rowContainer = hasDirectTd
                ? item
                : (await item.locator("..").locator("..").count().catch(() => 0)) > 0
                ? item.locator("..").locator("..")
                : item;
              const rowText = (await rowContainer.innerText().catch(() => "")).trim();
              // Strictly require studentId match on the row (never rely on display name alone)
              if (!exactIdRegex.test(rowText)) {
                continue;
              }
              const cells = rowContainer.locator("> div, > td");
              const cellCount = await cells.count().catch(() => 0);
              return colIndex + 1 < cellCount ? cells.nth(colIndex + 1) : cells.last();
            }
            return null;
          };

          let targetCellLocator: any = await findTargetCellLocator();
          if (!targetCellLocator) {
            await LmsHelpers.ensureCleanDialogAndToast(page, interceptor);
            await LmsHelpers.switchDrawerTab(page, SELECTORS.tabs.grading).catch(() => {});
            await page.waitForTimeout?.(400);
            targetCellLocator = await findTargetCellLocator();
          }

          if (!targetCellLocator) {
            throw new Error(
              `Không tìm thấy dòng điểm xác thực của học viên '${fullName}' (${stuId}) trên bảng Chấm bài LMS.`
            );
          }

          await targetCellLocator.scrollIntoViewIfNeeded().catch(() => {});
          await targetCellLocator.click({ force: true });
          await page.waitForTimeout?.(400);

          const modal = page.locator(SELECTORS.grading.modal.container).first();
          try {
            await modal.waitFor({ state: "visible", timeout: 8000 });
          } catch {
            // Self-heal once if the first cell click was swallowed by a toast/scroll animation
            await LmsHelpers.ensureCleanDialogAndToast(page, interceptor);
            await targetCellLocator.scrollIntoViewIfNeeded().catch(() => {});
            await targetCellLocator.click({ force: true });
            await page.waitForTimeout?.(400);
            await modal.waitFor({ state: "visible", timeout: 8000 });
          }

          // Strictly verify modal proves BOTH studentId AND submissionId (reject empty or name-only modal)
          const modalText = (await modal.innerText().catch(() => "")).trim();
          if (
            !modalText ||
            !exactIdRegex.test(modalText) ||
            !exactSubIdRegex.test(modalText)
          ) {
            await page.keyboard?.press?.("Escape").catch(() => {});
            throw new Error(
              `Modal mở ra trên LMS không chứng minh đủ định danh (studentId='${stuId}', submissionId='${subId}'). Đã đóng modal để tránh chấm nhầm người!`
            );
          }

          // Select Radio Button: GRADE ("Chấm điểm") vs REDO ("Yêu cầu học sinh làm lại bài tập")
          const radioSelector =
            decision === "REDO"
              ? SELECTORS.grading.modal.radioRedo
              : SELECTORS.grading.modal.radioGrade;
          const radioLocator = modal.locator(radioSelector).first();
          if ((await radioLocator.count().catch(() => 0)) === 0) {
            await page.keyboard?.press?.("Escape").catch(() => {});
            throw new Error(
              `Không tìm thấy nút chọn trạng thái chấm (${decision}) trên Modal LMS cho bài nộp '${subId}'.`
            );
          }
          await radioLocator.click({ force: true });

          // Fill Score Input when decision === "GRADE"
          if (decision === "GRADE") {
            const scoreInput = modal.locator(SELECTORS.grading.modal.scoreInput).first();
            if ((await scoreInput.count().catch(() => 0)) === 0) {
              await page.keyboard?.press?.("Escape").catch(() => {});
              throw new Error(
                `Không tìm thấy ô nhập điểm (scoreInput) trên Modal LMS cho bài nộp '${subId}'.`
              );
            }
            if (typeof scoreInput.fill === "function") {
              await scoreInput.fill(String(effectiveScore));
            } else {
              await scoreInput.evaluate((el: HTMLInputElement, val: string) => {
                el.value = val;
                el.dispatchEvent(new Event("input", { bubbles: true }));
                el.dispatchEvent(new Event("change", { bubbles: true }));
              }, String(effectiveScore));
            }
          }

          // Fill Rich Text Editor safely via textContent (never innerHTML sink)
          const plainFeedback = stripHtmlToComparableText(freshRecord.feedbackHtml);
          const editor = modal.locator(SELECTORS.grading.modal.richTextEditor).first();
          if (!plainFeedback || (await editor.count().catch(() => 0)) === 0) {
            await page.keyboard?.press?.("Escape").catch(() => {});
            throw new Error(
              `Không tìm thấy ô nhập nhận xét (richTextEditor) trên Modal LMS hoặc nội dung nhận xét trống cho bài nộp '${subId}'.`
            );
          }
          await editor.evaluate((el: HTMLElement, textVal: string) => {
            if ("value" in el) {
              (el as unknown as HTMLTextAreaElement).value = textVal;
            } else {
              el.textContent = textVal;
            }
            el.dispatchEvent(new Event("input", { bubbles: true }));
            el.dispatchEvent(new Event("change", { bubbles: true }));
          }, plainFeedback);

          // Pre-Save Re-Verification: Check SQLite immediately before clicking Save
          const preClickRecord = homeworkSubmissionRepo.findBySubmissionId(subId);
          if (
            !preClickRecord ||
            (preClickRecord.status !== "APPROVED" && preClickRecord.status !== "FAILED") ||
            !verifyHomeworkContentIntegrity(preClickRecord) ||
            preClickRecord.contentHash !== approvedHash ||
            (preClickRecord.feedbackHtml ?? "") !== (freshRecord.feedbackHtml ?? "") ||
            (preClickRecord.decision || "GRADE") !== decision ||
            (preClickRecord.teacherOverrideScore ?? preClickRecord.calculatedScore ?? 0) !==
              effectiveScore
          ) {
            await page.keyboard?.press?.("Escape").catch(() => {});
            if (preClickRecord && !verifyHomeworkContentIntegrity(preClickRecord)) {
              homeworkSubmissionRepo.upsert({
                ...preClickRecord,
                status: "WAITING_APPROVAL",
                verifiedAt: null,
              });
            }
            throw new Error(
              `Dữ liệu chấm bài '${subId}' đã bị thay đổi ngay trước khi bấm Lưu trên LMS. Đã hủy thao tác Lưu và hạ về WAITING_APPROVAL.`
            );
          }

          // Pre-Save Live LMS Submission Version Verification immediately before clicking Save (P1-01 #3)
          const liveVersionCheckLegacy = await verifyLiveSubmissionVersionBeforeWrite({
            classId,
            classCode,
            sessionId,
            expectedLessonId,
            lmsClassIdOverride: options.lmsClassIdOverride?.trim() || expectedLmsClassId || undefined,
            graphqlEndpoint: options.graphqlEndpoint,
            authTokenOverride: options.authTokenOverride,
            approvedRecord: preClickRecord,
            approvedHash,
            fullName,
            expectedStudentUid: matrixStudentUidById.get(stuId) || "",
          });
          if (!liveVersionCheckLegacy.ok) {
            await page.keyboard?.press?.("Escape").catch(() => {});
            throw new Error(
              liveVersionCheckLegacy.reason ||
                `[LMS Version Changed] Không thể xác minh phiên bản bài nộp '${subId}' trên MindX LMS trước khi bấm Lưu. Đã hủy bấm Lưu an toàn.`
            );
          }

          const saveBtn = modal.locator(SELECTORS.grading.modal.saveButton).first();
          if ((await saveBtn.count().catch(() => 0)) === 0) {
            await page.keyboard?.press?.("Escape").catch(() => {});
            throw new Error(`Không tìm thấy nút Lưu (saveButton) trên Modal LMS cho bài nộp '${subId}'.`);
          }

          // Prepare strict Network API predicate for the grading mutation
          let apiPayloadVerified = false;
          let expectedResponseField = "";
          let selectedAlias = "";
          let hasInlineArgs = false;
          const requestPredicate = (postData?: string | null): boolean => {
            if (!postData) return false;
            try {
              const parsed = JSON.parse(postData);
              const opName = String(parsed?.operationName || "").trim();
              const queryStr = String(parsed?.query || "").trim();

              if (!opName || !queryStr) {
                return false;
              }
              if (
                /^(get|list|fetch|find|load|query)/i.test(opName) ||
                /(summary|profile|attachment|detail|lookup|other)/i.test(opName)
              ) {
                return false;
              }
              if (!/(grade|score|submission|homework|evaluate|mark|assess)/i.test(opName)) {
                return false;
              }

              type GqlToken =
                | { kind: "STRING"; value: string }
                | { kind: "NUMBER"; value: number }
                | { kind: "NAME"; value: string }
                | { kind: "SYMBOL"; value: string };

              const lexGql = (q: string): GqlToken[] | null => {
                const tokens: GqlToken[] = [];
                let i = 0;
                while (i < q.length) {
                  if (/[\s,\uFEFF]/.test(q[i])) {
                    i++;
                    continue;
                  }
                  if (q[i] === "#") {
                    while (i < q.length && !/[\r\n]/.test(q[i])) {
                      i++;
                    }
                    continue;
                  }
                  if (q.startsWith('"""', i)) {
                    i += 3;
                    let val = "";
                    let closed = false;
                    while (i < q.length) {
                      if (q.startsWith('\\"""', i)) {
                        val += '"""';
                        i += 4;
                        continue;
                      }
                      if (q.startsWith('"""', i)) {
                        i += 3;
                        closed = true;
                        break;
                      }
                      val += q[i++];
                    }
                    if (!closed) return null;
                    const lines = val.split(/\r\n|[\r\n]/);
                    const indents = lines
                      .slice(1)
                      .filter((s) => /[^ \t]/.test(s))
                      .map((s) => (/^[ \t]*/.exec(s)?.[0] ?? "").length);
                    const commonIndent = indents.length
                      ? Math.min(...indents)
                      : 0;
                    const outLines = lines.map((s, idx) =>
                      idx ? s.slice(commonIndent) : s
                    );
                    while (outLines.length && /^[ \t]*$/.test(outLines[0])) {
                      outLines.shift();
                    }
                    while (
                      outLines.length &&
                      /^[ \t]*$/.test(outLines[outLines.length - 1])
                    ) {
                      outLines.pop();
                    }
                    tokens.push({ kind: "STRING", value: outLines.join("\n") });
                    continue;
                  }
                  if (q[i] === '"') {
                    const start = i++;
                    let closed = false;
                    while (i < q.length) {
                      if (q[i] === "\\") {
                        i += 2;
                        continue;
                      }
                      if (q[i++] === '"') {
                        closed = true;
                        break;
                      }
                    }
                    if (!closed) return null;
                    const rawSlice = q.slice(start, i);
                    let parsedStr: string;
                    try {
                      parsedStr = JSON.parse(rawSlice);
                    } catch {
                      return null;
                    }
                    tokens.push({ kind: "STRING", value: parsedStr });
                    continue;
                  }
                  if (q[i] === "'") {
                    const start = i++;
                    let closed = false;
                    while (i < q.length) {
                      if (q[i] === "\\") {
                        i += 2;
                        continue;
                      }
                      if (q[i++] === "'") {
                        closed = true;
                        break;
                      }
                    }
                    if (!closed) return null;
                    const rawSlice = q
                      .slice(start + 1, i - 1)
                      .replace(/\\(["'\\/bfnrt])/g, "$1");
                    tokens.push({ kind: "STRING", value: rawSlice });
                    continue;
                  }
                  const nameMatch = /^[_A-Za-z][_0-9A-Za-z]*/.exec(q.slice(i));
                  if (nameMatch) {
                    tokens.push({ kind: "NAME", value: nameMatch[0] });
                    i += nameMatch[0].length;
                    continue;
                  }
                  const numMatch =
                    /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(
                      q.slice(i)
                    );
                  if (numMatch) {
                    tokens.push({
                      kind: "NUMBER",
                      value: Number(numMatch[0]),
                    });
                    i += numMatch[0].length;
                    continue;
                  }
                  if ("{}():[]!$=@.|&".includes(q[i])) {
                    tokens.push({ kind: "SYMBOL", value: q[i++] });
                    continue;
                  }
                  return null;
                }
                return tokens;
              };

              const tokens = lexGql(queryStr);
              if (!tokens || tokens.length === 0) {
                return false;
              }

              const ops: Array<{
                type: string;
                name: string;
                hasVarDefs: boolean;
                bodyTokens: GqlToken[];
              }> = [];
              const seenOpNames = new Set<string>();
              let ti = 0;
              while (ti < tokens.length) {
                const opTok = tokens[ti];
                if (
                  opTok.kind !== "NAME" ||
                  !/^(mutation|query|subscription)$/i.test(opTok.value)
                ) {
                  return false;
                }
                const opType = opTok.value.toLowerCase();
                ti++;
                let parsedOpName = "";
                if (tokens[ti]?.kind === "NAME") {
                  parsedOpName = String(tokens[ti].value);
                  if (seenOpNames.has(parsedOpName)) {
                    return false;
                  }
                  seenOpNames.add(parsedOpName);
                  ti++;
                }
                let opHasVarDefs = false;
                if (
                  tokens[ti]?.kind === "SYMBOL" &&
                  tokens[ti].value === "("
                ) {
                  opHasVarDefs = true;
                  ti++;
                  let pDepth = 1;
                  while (ti < tokens.length && pDepth > 0) {
                    if (tokens[ti].kind === "SYMBOL") {
                      if (tokens[ti].value === "(") pDepth++;
                      else if (tokens[ti].value === ")") pDepth--;
                    }
                    ti++;
                  }
                  if (pDepth !== 0) return false;
                }
                while (
                  tokens[ti]?.kind === "SYMBOL" &&
                  tokens[ti].value === "@"
                ) {
                  ti++;
                  if (tokens[ti]?.kind !== "NAME") return false;
                  if (/^(skip|include)$/i.test(String(tokens[ti].value))) return false;
                  ti++;
                  if (
                    tokens[ti]?.kind === "SYMBOL" &&
                    tokens[ti].value === "("
                  ) {
                    ti++;
                    let dDepth = 1;
                    while (ti < tokens.length && dDepth > 0) {
                      if (tokens[ti].kind === "SYMBOL") {
                        if (tokens[ti].value === "(") dDepth++;
                        else if (tokens[ti].value === ")") dDepth--;
                      }
                      ti++;
                    }
                    if (dDepth !== 0) return false;
                  }
                }
                if (
                  tokens[ti]?.kind !== "SYMBOL" ||
                  tokens[ti].value !== "{"
                ) {
                  return false;
                }
                ti++;
                const bodyStart = ti;
                let bDepth = 1;
                while (ti < tokens.length && bDepth > 0) {
                  if (tokens[ti].kind === "SYMBOL") {
                    if (tokens[ti].value === "{") bDepth++;
                    else if (tokens[ti].value === "}") bDepth--;
                  }
                  ti++;
                }
                if (bDepth !== 0) return false;
                const bodyEnd = ti - 1;
                ops.push({
                  type: opType,
                  name: parsedOpName,
                  hasVarDefs: opHasVarDefs,
                  bodyTokens: tokens.slice(bodyStart, bodyEnd),
                });
              }

              if (ops.length === 0) {
                return false;
              }
              const matchingOps = opName
                ? ops.filter((o) => o.name === opName)
                : ops;
              const selectedOp =
                matchingOps.length === 1 ? matchingOps[0] : undefined;
              if (!selectedOp || selectedOp.type !== "mutation") {
                return false;
              }
              const bodyTokens = selectedOp.bodyTokens;
              if (bodyTokens.length === 0) {
                return false;
              }
              for (let idx = 0; idx < bodyTokens.length; idx++) {
                if (
                  bodyTokens[idx].kind === "SYMBOL" &&
                  bodyTokens[idx].value === "@" &&
                  bodyTokens[idx + 1]?.kind === "NAME" &&
                  /^(skip|include)$/i.test(String(bodyTokens[idx + 1].value))
                ) {
                  return false;
                }
              }

              let bi = 0;
              if (bodyTokens[bi]?.kind !== "NAME") {
                return false;
              }
              let aliasName = "";
              let rootFieldName = "";
              if (
                bodyTokens[bi + 1]?.kind === "SYMBOL" &&
                bodyTokens[bi + 1].value === ":"
              ) {
                aliasName = String(bodyTokens[bi].value);
                bi += 2;
                if (bodyTokens[bi]?.kind !== "NAME") {
                  return false;
                }
              }
              rootFieldName = String(bodyTokens[bi].value);
              bi++;
              if (
                !rootFieldName ||
                /^__/.test(rootFieldName) ||
                /(attachment|profile|summary|lookup|upload|delete|preview)/i.test(
                  rootFieldName
                ) ||
                !/(grade|score|mark|evaluate)/i.test(rootFieldName)
              ) {
                return false;
              }

              type GqlArgNode =
                | { kind: "VARIABLE"; name: string }
                | { kind: "OBJECT"; fields: Record<string, GqlArgNode> }
                | { kind: "ARRAY"; items: GqlArgNode[] }
                | { kind: "STRING"; value: string }
                | { kind: "NUMBER"; value: number }
                | { kind: "BOOLEAN"; value: boolean }
                | { kind: "NULL"; value: null }
                | { kind: "ENUM"; value: string };

              const parseArgValue = (): GqlArgNode | null => {
                const tok = bodyTokens[bi];
                if (!tok) return null;
                if (tok.kind === "SYMBOL" && tok.value === "$") {
                  bi++;
                  const vTok = bodyTokens[bi];
                  if (!vTok || vTok.kind !== "NAME") return null;
                  bi++;
                  return { kind: "VARIABLE", name: vTok.value };
                }
                if (tok.kind === "SYMBOL" && tok.value === "{") {
                  bi++;
                  const fields: Record<string, GqlArgNode> = {};
                  while (
                    bi < bodyTokens.length &&
                    !(
                      bodyTokens[bi].kind === "SYMBOL" &&
                      bodyTokens[bi].value === "}"
                    )
                  ) {
                    const kTok = bodyTokens[bi];
                    if (!kTok || kTok.kind !== "NAME") return null;
                    bi++;
                    if (
                      bodyTokens[bi]?.kind !== "SYMBOL" ||
                      bodyTokens[bi].value !== ":"
                    ) {
                      return null;
                    }
                    bi++;
                    if (Object.prototype.hasOwnProperty.call(fields, kTok.value)) {
                      return null;
                    }
                    const childVal = parseArgValue();
                    if (!childVal) return null;
                    fields[kTok.value] = childVal;
                  }
                  if (
                    bodyTokens[bi]?.kind !== "SYMBOL" ||
                    bodyTokens[bi].value !== "}"
                  ) {
                    return null;
                  }
                  bi++;
                  return { kind: "OBJECT", fields };
                }
                if (tok.kind === "SYMBOL" && tok.value === "[") {
                  bi++;
                  const items: GqlArgNode[] = [];
                  while (
                    bi < bodyTokens.length &&
                    !(
                      bodyTokens[bi].kind === "SYMBOL" &&
                      bodyTokens[bi].value === "]"
                    )
                  ) {
                    const itemVal = parseArgValue();
                    if (!itemVal) return null;
                    items.push(itemVal);
                  }
                  if (
                    bodyTokens[bi]?.kind !== "SYMBOL" ||
                    bodyTokens[bi].value !== "]"
                  ) {
                    return null;
                  }
                  bi++;
                  return { kind: "ARRAY", items };
                }
                if (tok.kind === "STRING") {
                  bi++;
                  return { kind: "STRING", value: tok.value };
                }
                if (tok.kind === "NUMBER") {
                  bi++;
                  return { kind: "NUMBER", value: tok.value };
                }
                if (tok.kind === "NAME") {
                  bi++;
                  if (tok.value === "true" || tok.value === "false") {
                    return { kind: "BOOLEAN", value: tok.value === "true" };
                  }
                  if (tok.value === "null") {
                    return { kind: "NULL", value: null };
                  }
                  return { kind: "ENUM", value: tok.value };
                }
                return null;
              };

              let parsedInlineArgs: Record<string, GqlArgNode> | null = null;
              if (
                bodyTokens[bi]?.kind === "SYMBOL" &&
                bodyTokens[bi].value === "("
              ) {
                bi++;
                parsedInlineArgs = {};
                while (
                  bi < bodyTokens.length &&
                  !(
                    bodyTokens[bi].kind === "SYMBOL" &&
                    bodyTokens[bi].value === ")"
                  )
                ) {
                  const argKeyTok = bodyTokens[bi];
                  if (!argKeyTok || argKeyTok.kind !== "NAME") return false;
                  bi++;
                  if (
                    bodyTokens[bi]?.kind !== "SYMBOL" ||
                    bodyTokens[bi].value !== ":"
                  ) {
                    return false;
                  }
                  bi++;
                  if (
                    Object.prototype.hasOwnProperty.call(
                      parsedInlineArgs,
                      argKeyTok.value
                    )
                  ) {
                    return false;
                  }
                  const argVal = parseArgValue();
                  if (!argVal) return false;
                  parsedInlineArgs[argKeyTok.value] = argVal;
                }
                if (
                  bodyTokens[bi]?.kind !== "SYMBOL" ||
                  bodyTokens[bi].value !== ")"
                ) {
                  return false;
                }
                bi++;
              }

              while (
                bodyTokens[bi]?.kind === "SYMBOL" &&
                bodyTokens[bi].value === "@"
              ) {
                bi++;
                if (bodyTokens[bi]?.kind !== "NAME") return false;
                bi++;
                if (
                  bodyTokens[bi]?.kind === "SYMBOL" &&
                  bodyTokens[bi].value === "("
                ) {
                  bi++;
                  let dDepth = 1;
                  while (bi < bodyTokens.length && dDepth > 0) {
                    if (bodyTokens[bi].kind === "SYMBOL") {
                      if (bodyTokens[bi].value === "(") dDepth++;
                      else if (bodyTokens[bi].value === ")") dDepth--;
                    }
                    bi++;
                  }
                  if (dDepth !== 0) return false;
                }
              }

              if (
                bodyTokens[bi]?.kind === "SYMBOL" &&
                bodyTokens[bi].value === "{"
              ) {
                bi++;
                let sDepth = 1;
                while (bi < bodyTokens.length && sDepth > 0) {
                  if (bodyTokens[bi].kind === "SYMBOL") {
                    if (bodyTokens[bi].value === "{") sDepth++;
                    else if (bodyTokens[bi].value === "}") sDepth--;
                  }
                  bi++;
                }
                if (sDepth !== 0) return false;
              }

              if (bi !== bodyTokens.length) {
                return false;
              }

              const vars = parsed?.variables || {};
              let matchedSubId = false;
              let matchedStuId = false;
              let matchedDecisionOrScore = false;
              let matchedFeedback = false;

              const isScalarBusinessKey = (k: string): boolean =>
                k === "classId" ||
                k === "classCode" ||
                k === "sessionId" ||
                k === "submissionId" ||
                k === "id" ||
                k === "_id" ||
                k === "studentId" ||
                k === "studentUid" ||
                k === "score" ||
                k === "decision" ||
                k === "status" ||
                k === "feedback" ||
                k === "comment" ||
                k === "teacherNote" ||
                k === "feedbackHtml";

              const validateFieldPair = (argKey: string, resolvedVal: any): boolean => {
                if (argKey === "classId" || argKey === "classCode") {
                  if (
                    typeof resolvedVal !== "string" ||
                    resolvedVal.trim().toUpperCase() !== classId
                  ) {
                    return false;
                  }
                } else if (argKey === "sessionId") {
                  if (
                    typeof resolvedVal !== "string" ||
                    resolvedVal.trim() !== sessionId
                  ) {
                    return false;
                  }
                } else if (
                  argKey === "submissionId" ||
                  argKey === "id" ||
                  argKey === "_id"
                ) {
                  if (
                    typeof resolvedVal !== "string" ||
                    resolvedVal.trim() !== subId
                  ) {
                    return false;
                  }
                  matchedSubId = true;
                } else if (argKey === "studentId" || argKey === "studentUid") {
                  if (
                    typeof resolvedVal !== "string" ||
                    resolvedVal.trim() !== stuId
                  ) {
                    return false;
                  }
                  matchedStuId = true;
                } else if (argKey === "score") {
                  if (decision === "GRADE") {
                    if (
                      typeof resolvedVal !== "number" ||
                      !Number.isFinite(resolvedVal) ||
                      resolvedVal !== effectiveScore
                    ) {
                      return false;
                    }
                    matchedDecisionOrScore = true;
                  } else if (
                    resolvedVal !== null &&
                    resolvedVal !== undefined &&
                    (typeof resolvedVal !== "number" || !Number.isFinite(resolvedVal))
                  ) {
                    return false;
                  }
                } else if (argKey === "decision" || argKey === "status") {
                  if (typeof resolvedVal !== "string") {
                    return false;
                  }
                  const st = resolvedVal.trim().toUpperCase();
                  if (decision === "REDO") {
                    if (st !== "REDO" && st !== "REDO_REQUESTED") {
                      return false;
                    }
                    matchedDecisionOrScore = true;
                  } else if (st === "REDO" || st === "REDO_REQUESTED" || st !== "GRADE") {
                    return false;
                  }
                } else if (
                  argKey === "feedback" ||
                  argKey === "comment" ||
                  argKey === "teacherNote" ||
                  argKey === "feedbackHtml"
                ) {
                  if (
                    typeof resolvedVal !== "string" ||
                    stripHtmlToComparableText(resolvedVal) !== plainFeedback
                  ) {
                    return false;
                  }
                  matchedFeedback = true;
                }
                return true;
              };

              const validateBoundObject = (obj: any): boolean => {
                if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
                  return false;
                }
                for (const [nestedK, nestedV] of Object.entries(obj)) {
                  if (isScalarBusinessKey(nestedK)) {
                    if (!validateFieldPair(nestedK, nestedV)) {
                      return false;
                    }
                  } else if (nestedV && typeof nestedV === "object") {
                    if (Array.isArray(nestedV) || !validateBoundObject(nestedV)) {
                      return false;
                    }
                  } else if (!validateFieldPair(nestedK, nestedV)) {
                    return false;
                  }
                }
                return true;
              };

              const validateArgNode = (
                argKey: string,
                node: GqlArgNode
              ): boolean => {
                if (node.kind === "ARRAY") {
                  return false;
                }
                if (node.kind === "OBJECT") {
                  if (isScalarBusinessKey(argKey)) {
                    return false;
                  }
                  for (const [childKey, childNode] of Object.entries(
                    node.fields
                  )) {
                    if (!validateArgNode(childKey, childNode)) {
                      return false;
                    }
                  }
                  return true;
                }
                if (node.kind === "VARIABLE") {
                  if (!Object.prototype.hasOwnProperty.call(vars, node.name)) {
                    return false;
                  }
                  const resolvedVal = vars[node.name];
                  if (
                    resolvedVal &&
                    typeof resolvedVal === "object" &&
                    !isScalarBusinessKey(argKey)
                  ) {
                    return validateBoundObject(resolvedVal);
                  }
                  return validateFieldPair(argKey, resolvedVal);
                }
                if (node.kind === "ENUM") {
                  if (
                    argKey !== "decision" &&
                    argKey !== "status" &&
                    isScalarBusinessKey(argKey)
                  ) {
                    return false;
                  }
                  return validateFieldPair(argKey, node.value);
                }
                return validateFieldPair(argKey, node.value);
              };

              if (parsedInlineArgs !== null) {
                for (const [argKey, argNode] of Object.entries(
                  parsedInlineArgs
                )) {
                  if (!validateArgNode(argKey, argNode)) {
                    return false;
                  }
                }
              } else {
                if (selectedOp.hasVarDefs) {
                  return false;
                }
                const roots = [vars, vars.payload, vars.input, vars.data].filter(
                  (x) => x && typeof x === "object"
                );
                for (const obj of roots) {
                  if (!validateBoundObject(obj)) {
                    return false;
                  }
                }
              }

              const ok =
                matchedSubId &&
                matchedStuId &&
                matchedDecisionOrScore &&
                matchedFeedback;
              if (ok) {
                apiPayloadVerified = true;
                expectedResponseField = aliasName || rootFieldName;
                selectedAlias = aliasName;
                hasInlineArgs = parsedInlineArgs !== null;
              }
              return ok;
            } catch {
              return false;
            }
          };

          const [apiResponse] = await Promise.all([
            interceptor.waitForApiResponse("mindx.edu.vn", {
              method: "POST",
              timeoutMs: 12000,
              requestPredicate,
            }),
            saveBtn.click({ force: true }),
          ]);

          const httpStatus =
            typeof apiResponse?.status === "function" ? apiResponse.status() : 200;
          if (httpStatus !== 200 && httpStatus !== 201) {
            throw new Error(`API Lưu điểm trả về HTTP status ${httpStatus}.`);
          }

          const resJson =
            typeof apiResponse?.json === "function"
              ? await apiResponse.json().catch(() => ({}))
              : {};
          if (resJson && Array.isArray(resJson.errors) && resJson.errors.length > 0) {
            throw new Error(
              `GraphQL Lưu điểm trả về lỗi: ${resJson.errors[0]?.message || "Unknown GraphQL error"}`
            );
          }
          if (
            !resJson ||
            typeof resJson.data !== "object" ||
            resJson.data === null ||
            Array.isArray(resJson.data)
          ) {
            throw new Error("GraphQL Lưu điểm thiếu trường data hợp lệ.");
          }
          const dataKeys = Object.keys(resJson.data);
          if (dataKeys.length === 0) {
            throw new Error(
              "GraphQL Lưu điểm trả về data rỗng (mutation bị skip hoặc không thực thi)."
            );
          }
          for (const k of dataKeys) {
            if (selectedAlias) {
              if (k !== selectedAlias) {
                throw new Error(
                  `GraphQL Lưu điểm trả về alias không khớp ('${k}' !== '${selectedAlias}').`
                );
              }
            } else if (expectedResponseField) {
              if (k !== expectedResponseField) {
                throw new Error(
                  `GraphQL Lưu điểm trả về trường gốc không khớp ('${k}' !== '${expectedResponseField}').`
                );
              }
            } else if (!/(grade|score|mark|evaluate)/i.test(k)) {
              throw new Error(
                `GraphQL Lưu điểm trả về trường gốc không hợp lệ ('${k}').`
              );
            }

            const val = resJson.data[k];
            const isValidBool = val === true;
            const isValidObj =
              typeof val === "object" && val !== null && !Array.isArray(val);
            if (!isValidBool && !isValidObj) {
              throw new Error(
                `GraphQL Lưu điểm trả về kết quả không hợp lệ tại trường '${k}'.`
              );
            }
            if (isValidObj) {
              if (Object.keys(val).length === 0) {
                throw new Error(
                  `GraphQL Lưu điểm trả về object rỗng tại trường '${k}'.`
                );
              }
              if ("success" in val && val.success !== true) {
                throw new Error(
                  `GraphQL Lưu điểm trả về success=false tại trường '${k}'.`
                );
              }
              if ("ok" in val && val.ok !== true) {
                throw new Error(
                  `GraphQL Lưu điểm trả về ok=false tại trường '${k}'.`
                );
              }
              if ("error" in val && Boolean(val.error)) {
                throw new Error(
                  `GraphQL Lưu điểm trả về error tại trường '${k}'.`
                );
              }
              const hasPositiveConfirmation =
                val.success === true ||
                val.ok === true ||
                "submissionId" in val ||
                "id" in val ||
                "_id" in val ||
                "studentId" in val ||
                "studentUid" in val ||
                "classId" in val ||
                "classCode" in val ||
                "sessionId" in val ||
                "score" in val ||
                "decision" in val ||
                "status" in val ||
                "feedback" in val ||
                "comment" in val ||
                "teacherNote" in val ||
                "feedbackHtml" in val;
              if (!hasPositiveConfirmation) {
                throw new Error(
                  `GraphQL Lưu điểm trả về object thiếu trường xác nhận hợp lệ tại '${k}'.`
                );
              }
              for (const idKey of ["submissionId", "id", "_id"]) {
                if (idKey in val) {
                  const returnedId = val[idKey];
                  if (typeof returnedId !== "string" || returnedId.trim() !== subId) {
                    throw new Error(
                      `GraphQL Lưu điểm trả về ${idKey} '${String(returnedId)}' không khớp với '${subId}'.`
                    );
                  }
                }
              }
              for (const stuKey of ["studentId", "studentUid"]) {
                if (stuKey in val) {
                  const returnedStudentId = val[stuKey];
                  if (
                    typeof returnedStudentId !== "string" ||
                    returnedStudentId.trim() !== stuId
                  ) {
                    throw new Error(
                      `GraphQL Lưu điểm trả về ${stuKey} '${String(returnedStudentId)}' không khớp với '${stuId}'.`
                    );
                  }
                }
              }
              for (const clsKey of ["classId", "classCode"]) {
                if (clsKey in val) {
                  const returnedClassId = val[clsKey];
                  if (
                    typeof returnedClassId !== "string" ||
                    returnedClassId.trim().toUpperCase() !== classId
                  ) {
                    throw new Error(
                      `GraphQL Lưu điểm trả về ${clsKey} '${String(returnedClassId)}' không khớp với '${classId}'.`
                    );
                  }
                }
              }
              if ("sessionId" in val) {
                const returnedSessionId = val.sessionId;
                if (
                  typeof returnedSessionId !== "string" ||
                  returnedSessionId.trim() !== sessionId
                ) {
                  throw new Error(
                    `GraphQL Lưu điểm trả về sessionId '${String(returnedSessionId)}' không khớp với '${sessionId}'.`
                  );
                }
              }
              if ("score" in val) {
                if (decision === "GRADE") {
                  if (
                    typeof val.score !== "number" ||
                    !Number.isFinite(val.score) ||
                    val.score !== effectiveScore
                  ) {
                    throw new Error(
                      `GraphQL Lưu điểm trả về score '${String(val.score)}' không khớp với '${effectiveScore}'.`
                    );
                  }
                } else if (typeof val.score !== "number" || !Number.isFinite(val.score)) {
                  throw new Error(
                    `GraphQL Lưu điểm trả về score không hợp lệ '${String(val.score)}'.`
                  );
                }
              }
              for (const decKey of ["decision", "status"]) {
                if (decKey in val) {
                  const rawDec = val[decKey];
                  if (typeof rawDec !== "string") {
                    throw new Error(
                      `GraphQL Lưu điểm trả về ${decKey} không phải chuỗi hợp lệ.`
                    );
                  }
                  const retDec = rawDec.trim().toUpperCase();
                  if (decision === "REDO") {
                    if (retDec !== "REDO" && retDec !== "REDO_REQUESTED") {
                      throw new Error(
                        `GraphQL Lưu điểm trả về ${decKey} '${retDec}' không khớp với REDO.`
                      );
                    }
                  } else if (retDec !== "GRADE" && retDec !== "GRADED") {
                    throw new Error(
                      `GraphQL Lưu điểm trả về ${decKey} '${retDec}' không khớp với GRADE.`
                    );
                  }
                }
              }
              for (const fbKey of ["feedback", "comment", "teacherNote", "feedbackHtml"]) {
                if (fbKey in val) {
                  const retFb = val[fbKey];
                  if (
                    typeof retFb !== "string" ||
                    stripHtmlToComparableText(retFb) !== plainFeedback
                  ) {
                    throw new Error(
                      `GraphQL Lưu điểm trả về ${fbKey} không khớp với bản đã duyệt.`
                    );
                  }
                }
              }
            }
          }

          savedCount++;

          // Post-Save Drift Check: Ensure record was not edited in SQLite while network call was in flight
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

          // Read-after-Write DOM Verification on the LMS table cell AND submission modal
          await page.waitForTimeout?.(500);
          const cellReadbackText = (
            await targetCellLocator.innerText().catch(() => "")
          )
            .replace(/\s+/g, " ")
            .trim();

          let isDomVerified = false;
          if (decision === "REDO") {
            isDomVerified = /làm lại|redo/i.test(cellReadbackText);
          } else {
            const expectedScorePattern = new RegExp(
              `(^|[^0-9])${effectiveScore}\\s*\\/\\s*100([^0-9]|$)|(^|[^0-9])${effectiveScore}\\s*đ`,
              "i"
            );
            isDomVerified =
              expectedScorePattern.test(cellReadbackText) &&
              !/chưa chấm|chưa nộp|làm lại/i.test(cellReadbackText);
          }

          if (!isDomVerified) {
            throw new Error(
              `Read-after-Write Verification thất bại cho '${fullName}': Ô điểm trên LMS đọc lại là '${cellReadbackText}', không khớp với kết quả mong đợi (${
                decision === "REDO" ? "Yêu cầu làm lại" : `${effectiveScore}/100`
              }).`
            );
          }

          // Re-open / read back modal to verify identity & feedback persistence
          await targetCellLocator.click({ force: true }).catch(() => {});
          const modalReadbackText = (await modal.innerText().catch(() => "")).trim();
          if (
            !modalReadbackText ||
            !exactIdRegex.test(modalReadbackText) ||
            !exactSubIdRegex.test(modalReadbackText)
          ) {
            await page.keyboard?.press?.("Escape").catch(() => {});
            throw new Error(
              `Read-after-Write Verification thất bại: Modal đọc lại không khớp định danh (${stuId} / ${subId}).`
            );
          }
          const readbackRadioSelector =
            decision === "REDO"
              ? SELECTORS.grading.modal.radioRedo
              : SELECTORS.grading.modal.radioGrade;
          const readbackRadio = modal.locator(readbackRadioSelector).first();
          if (typeof (readbackRadio as any).isChecked === "function") {
            const isRadioChecked = await (readbackRadio as any).isChecked();
            if (!isRadioChecked) {
              await page.keyboard?.press?.("Escape").catch(() => {});
              throw new Error(
                `Read-after-Write Verification thất bại: Trạng thái lựa chọn (${decision}) trên Modal LMS không khớp bản đã duyệt.`
              );
            }
          }

          const readbackEditor = modal.locator(SELECTORS.grading.modal.richTextEditor).first();
          if ((await readbackEditor.count().catch(() => 0)) === 0) {
            await page.keyboard?.press?.("Escape").catch(() => {});
            throw new Error(
              `Read-after-Write Verification thất bại: Không tìm thấy nội dung nhận xét trên Modal LMS.`
            );
          }
          let editorDomText = "";
          try {
            editorDomText = String(await readbackEditor.innerText()).trim();
          } catch (readErr: any) {
            await page.keyboard?.press?.("Escape").catch(() => {});
            throw new Error(
              `Read-after-Write Verification thất bại: Không thể đọc lại nội dung nhận xét trên Modal LMS (${
                stripAnsiCodes(readErr instanceof Error ? readErr.message : String(readErr)).trim()
              }).`
            );
          }
          if (
            (!editorDomText && apiPayloadVerified) ||
            (editorDomText &&
              stripHtmlToComparableText(editorDomText) !== plainFeedback)
          ) {
            await page.keyboard?.press?.("Escape").catch(() => {});
            throw new Error(
              `Read-after-Write Verification thất bại: Nhận xét trên LMS ('${editorDomText}') không khớp với bản đã duyệt.`
            );
          }
          await page.keyboard?.press?.("Escape").catch(() => {});

          // Final Post-Readback Drift & Conditional Verification Check
          const finalRecord = homeworkSubmissionRepo.findBySubmissionId(subId);
          if (
            !finalRecord ||
            (finalRecord.status !== "APPROVED" && finalRecord.status !== "FAILED") ||
            !verifyHomeworkContentIntegrity(finalRecord) ||
            finalRecord.contentHash !== approvedHash
          ) {
            throw new Error(
              `Nội dung bài chấm '${subId}' đã bị chỉnh sửa trong lúc đọc lại DOM (Read-after-Write). Giữ nguyên bản mới để duyệt lại.`
            );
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
            message: `Đã lưu & đối chiếu VERIFIED điểm của ${fullName} (${
              decision === "REDO" ? "Làm lại" : `${effectiveScore}/100`
            }, submissionId=${subId}).`,
          });

          results.push({
            submissionId: subId,
            studentId: stuId,
            fullName,
            decision,
            effectiveScore,
            success: true,
            verified: true,
          });
        } catch (itemErr: any) {
          const stoppedNow =
            isQueueStoppedError(itemErr) || (process as any).__mindxQueueStopped === true;
          failedCount++;
          if (stoppedNow) {
            aborted = true;
            abortedCount++;
            remainingSubmissionIds.push(subId);
          }
          const errMsg = stripAnsiCodes(
            itemErr instanceof Error ? itemErr.message : String(itemErr)
          ).trim();
          const latestAfterErr = homeworkSubmissionRepo.findBySubmissionId(subId);
          if (
            !stoppedNow &&
            latestAfterErr &&
            latestAfterErr.status !== "WAITING_APPROVAL" &&
            latestAfterErr.status !== "PENDING_VERIFICATION" &&
            verifyHomeworkContentIntegrity(latestAfterErr)
          ) {
            homeworkSubmissionRepo.upsert({
              ...latestAfterErr,
              status: "FAILED",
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
            level: stoppedNow ? "WARN" : "ERROR",
            message: stoppedNow
              ? `Đã dừng theo lệnh Stop Bot khi đang xử lý ${fullName} (${subId}): ${errMsg}`
              : `Lỗi lưu điểm của ${fullName} (${subId}): ${errMsg}`,
          });

          results.push({
            submissionId: subId,
            studentId: stuId,
            fullName,
            decision,
            effectiveScore,
            success: false,
            verified: false,
            ...(stoppedNow ? { aborted: true } : {}),
            error: errMsg,
          });

          if (stoppedNow) {
            for (let remIdx = itemIdx + 1; remIdx < actionable.length; remIdx++) {
              const remRec = actionable[remIdx];
              const remStu =
                typeof studentRepo?.findOne === "function"
                  ? studentRepo.findOne(remRec.studentId, classId)
                  : undefined;
              const remScore =
                typeof remRec.teacherOverrideScore === "number" &&
                Number.isFinite(remRec.teacherOverrideScore)
                  ? remRec.teacherOverrideScore
                  : Number(remRec.calculatedScore ?? 0);
              failedCount++;
              abortedCount++;
              remainingSubmissionIds.push(remRec.submissionId);
              results.push({
                submissionId: remRec.submissionId,
                studentId: remRec.studentId,
                fullName: remStu?.fullName || remRec.studentId,
                decision: remRec.decision === "REDO" ? "REDO" : "GRADE",
                effectiveScore: Number.isFinite(remScore) ? remScore : 0,
                success: false,
                verified: false,
                aborted: true,
                error: "Đã dừng theo lệnh Stop Bot trước khi đẩy lên LMS.",
              });
            }
            break;
          }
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
            message: mr.error || `Không tìm thấy bài nộp '${mr.submissionId}'.`,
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
        pendingVerificationCount: 0,
        skippedRedoLockedCount: skippedRedoLockedInBatch.length,
        ...(aborted ? { aborted: true } : {}),
        ...(abortedCount > 0 ? { abortedCount } : {}),
        ...(conflict ? { conflict: true, conflictedSubmissionId } : {}),
        ...(processedSubmissionIds.length > 0 || conflict || aborted
          ? { processedSubmissionIds, remainingSubmissionIds }
          : {}),
        results,
      };
    } catch (err: any) {
      const errMsg = stripAnsiCodes(err instanceof Error ? err.message : String(err)).trim();
      jobLogRepo.add({
        jobId,
        jobType: "SAVE_HOMEWORK_GRADES",
        classId,
        sessionId,
        level: "ERROR",
        message: `Thất bại khi chạy GradeWorker cho lớp ${classCode}: ${errMsg}`,
      });
      if (err instanceof Error) {
        if (err.message !== errMsg) {
          try {
            err.message = errMsg;
          } catch {
            throw new Error(errMsg);
          }
        }
        throw err;
      }
      throw new Error(errMsg);
    }
  }
}
