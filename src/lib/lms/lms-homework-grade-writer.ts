import {
  homeworkSubmissionRepo,
  studentRepo,
  scoreMatrixRepo,
  jobLogRepo,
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

interface LiveSubmissionsSnapshot {
  lessons: any[];
  students: any[];
  submissions: any[];
  lessonById: Map<string, any>;
  submissionsById: Map<string, any[]>;
  studentUidByStudentId: Map<string, string>;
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
    }
  } catch (err) {
    if (isQueueStoppedError(err)) throw err;
    primaryErr = err;
  }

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
  };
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

  if (!isLmsApiWriteEnabled(options)) {
    throw new Error("LMS Write API đang tắt — sử dụng Playwright fallback.");
  }

  const isApiReadDisabled =
    String(process.env.MINDX_LMS_API_READ ?? "")
      .trim()
      .toLowerCase() === "false";
  if (isApiReadDisabled && !options.graphqlEndpoint?.trim()) {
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

  const rawActionable = candidates.filter(
    (r) => r.status === "APPROVED" || (r.status === "FAILED" && Boolean(r.contentHash))
  );

  // Batch mode skips cached REDO-locked GRADE submissions up front; live pre-flight also checks fresh LMS status.
  const skippedRedoLockedInBatch: HomeworkSubmissionRecord[] = [];
  const actionable =
    options.submissionId || deferredMatrixError
      ? rawActionable
      : rawActionable.filter((r) => {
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
      skippedRedoLockedCount,
      results: [],
    };
  }

  if (deferredMatrixError) {
    throw new LmsWriteStrictError(deferredMatrixError);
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
    throw new Error(cleanMsg);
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

  const results: GradeWorkerItemResult[] = [];
  let savedCount = 0;
  let verifiedCount = 0;
  let failedCount = 0;
  let anyMutationAttempted = false;

  for (const initialRecord of actionable) {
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

      // Pre-flight live identity & REDO-lock verification on FindStudentSubmissionByClass
      const liveMatches = livePreFlight.submissionsById.get(subId) || [];
      if (liveMatches.length !== 1) {
        throw new Error(
          `[Identity Guard] Không tìm thấy duy nhất 1 bài nộp khớp submissionId='${subId}' trên MindX LMS cho '${fullName}' (tìm thấy ${liveMatches.length}).`
        );
      }
      const liveSub = liveMatches[0];
      const expectedStudentUid =
        matrixStudentUidById.get(stuId) ||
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
        ? livePreFlight.lessonById.get(String(liveSub.lessonId).trim())
        : null;
      if (
        decision === "REDO" &&
        String(liveLesson?.type || "").trim().toUpperCase() === "CHECKPOINT"
      ) {
        throw new Error(
          `Bài kiểm tra Checkpoint của '${fullName}' trên MindX LMS khóa tùy chọn Yêu cầu làm lại (REDO). Chỉ hỗ trợ Chấm điểm (MARK).`
        );
      }

      const liveStatus = String(liveSub.status || "").trim().toUpperCase();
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
        throw new Error(
          `[Read-after-Write] Không đọc lại được FindStudentSubmissionByClass sau khi lưu cho '${fullName}': ${sanitizeErrorMessage(
            rbErr,
            extraSecrets
          )}`
        );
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
    skippedRedoLockedCount,
    results,
  };
}
