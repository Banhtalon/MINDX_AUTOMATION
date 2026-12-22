import fs from "node:fs";
import { NextResponse } from "next/server";
import { validateLocalRequest } from "@/lib/security/local-guard";
import {
  checkClientSubmissionVersionConflict,
  computeLmsAttachmentsFingerprint,
  computeSubmissionVersionToken,
  getDb,
  homeworkSubmissionRepo,
  studentRepo,
  scoreMatrixRepo,
  isRoboticsClassCode,
  normalizeLmsAttachmentsFingerprint,
  normalizeLmsSubmissionStatus,
  normalizeLmsSubmittedAt,
  normalizeLmsSubmittedCount,
  verifyHomeworkContentIntegrity,
  type HomeworkSubmissionRecord,
} from "@/lib/db/sqlite";
import { parseSubmissionFile } from "@/lib/file-parsers";
import {
  auditCriterionGrades,
  calculateTotalScoreFromCriteria,
} from "@/lib/gemini/score-auditor";
import { sanitizeFeedbackHtml } from "@/lib/gemini/homework-grader";
import { isManualTeacherCriteriaArray } from "@/lib/lms/lms-homework-grade-helpers";
import { assertPathAllowed } from "@/lib/security/path-allowlist";
import {
  classifySubmissionAttachments,
  getCheckpointStageFromSessionNumber,
  isDedicatedCheckpointColumn,
  resolveCheckpointColumnStage,
  resolveTargetMatrixColumn,
  stripMindxUploadTimestampPrefix,
} from "@/lib/checkpoint/checkpoint-column-resolver";
import { sanitizeErrorMessage } from "@/lib/security/secret-redactor";

function resolveIsCheckpointForRequest(params: {
  classId: string;
  sessionNumber: number;
  lessonId?: string;
  lessonKind?: "CHECKPOINT" | "HOMEWORK";
  submissionId?: string;
}): { isCheckpoint: boolean; conflictError?: string } {
  try {
    const cachedMatrix = scoreMatrixRepo.findByClass(params.classId)?.matrix;
    if (cachedMatrix && Array.isArray(cachedMatrix.columns)) {
      let resolvedColumnId: string | null = null;
      let resolvedIsCheckpoint: boolean | null = null;

      // 1. Check authoritative lessonId column first (do NOT early-return before Step 2 checks submissionId)
      if (params.lessonId) {
        const matched = cachedMatrix.columns.find(
          (c: any) =>
            String(c?.lessonId || "") === params.lessonId ||
            String(c?.columnId || "") === params.lessonId
        );
        if (matched) {
          const actualCp = isDedicatedCheckpointColumn(matched);
          if (
            (params.lessonKind === "HOMEWORK" && actualCp) ||
            (params.lessonKind === "CHECKPOINT" && !actualCp)
          ) {
            return {
              isCheckpoint: actualCp,
              conflictError: `[Integrity Violation] Cột bài tập '${params.lessonId}' (${actualCp ? "CHECKPOINT" : "HOMEWORK"}) không khớp với lessonKind='${params.lessonKind}'.`,
            };
          }
          resolvedColumnId = String(matched.columnId || "");
          resolvedIsCheckpoint = actualCp;
        }
      }

      // 2. Always check owning column of explicit submissionId to block cross-column writes/REDO
      if (params.submissionId) {
        for (const col of cachedMatrix.columns) {
          let ownsSub = false;
          for (const row of cachedMatrix.rows || []) {
            const cell = row.cells?.[col.columnId];
            if (!cell) continue;
            if (String(cell.submissionId || "") === params.submissionId) {
              ownsSub = true;
              break;
            }
            if (
              Array.isArray(cell.practiceTasks) &&
              cell.practiceTasks.some(
                (pt: any) => String(pt?.submissionId || "") === params.submissionId
              )
            ) {
              ownsSub = true;
              break;
            }
          }
          if (ownsSub) {
            const ownerIsCp = isDedicatedCheckpointColumn(col);
            if (resolvedColumnId && String(col.columnId || "") !== resolvedColumnId) {
              return {
                isCheckpoint: ownerIsCp,
                conflictError: `[Integrity Violation] Bài nộp '${params.submissionId}' thuộc cột '${col.title}' (${col.columnId}), không thuộc cột đang chọn ('${params.lessonId}').`,
              };
            }
            if (params.lessonKind === "HOMEWORK" && ownerIsCp) {
              return {
                isCheckpoint: true,
                conflictError: `[Integrity Violation] Bài nộp '${params.submissionId}' thuộc cột Checkpoint ('${col.title}'), không khớp lessonKind='HOMEWORK'.`,
              };
            }
            if (params.lessonKind === "CHECKPOINT" && !ownerIsCp) {
              return {
                isCheckpoint: false,
                conflictError: `[Integrity Violation] Bài nộp '${params.submissionId}' thuộc cột BTVN ('${col.title}'), không khớp lessonKind='CHECKPOINT'.`,
              };
            }
            return { isCheckpoint: ownerIsCp };
          }
        }
      }

      if (resolvedIsCheckpoint !== null) {
        return { isCheckpoint: resolvedIsCheckpoint };
      }
    }
  } catch {}

  if (params.lessonKind === "HOMEWORK") return { isCheckpoint: false };
  if (params.lessonKind === "CHECKPOINT") return { isCheckpoint: true };
  return {
    isCheckpoint:
      params.sessionNumber > 0 &&
      getCheckpointStageFromSessionNumber(params.classId, params.sessionNumber) !== null,
  };
}

export async function GET(req: Request) {
  const guard = validateLocalRequest(req);
  if (guard) return guard;

  try {
    const url = new URL(req.url);
    const classId = (url.searchParams.get("classId") || "").trim().toUpperCase();
    const sessionId = (url.searchParams.get("sessionId") || "").trim();
    const lessonIdParam = (url.searchParams.get("lessonId") || "").trim();
    const rawKindParam = (url.searchParams.get("lessonKind") || "").trim().toUpperCase();
    const lessonKindParam: "CHECKPOINT" | "HOMEWORK" | undefined =
      rawKindParam === "CHECKPOINT" || rawKindParam === "HOMEWORK" ? rawKindParam : undefined;

    if (!classId || !sessionId) {
      return NextResponse.json(
        { success: false, error: "Thiếu classId hoặc sessionId." },
        { status: 400 }
      );
    }

    const escapedClassId = classId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const sessionMatch = sessionId.match(new RegExp(`^${escapedClassId}_SESS_(\\d+)$`, "i"));
    if (!sessionMatch) {
      return NextResponse.json(
        {
          success: false,
          error: `Mã buổi học '${sessionId}' không thuộc lớp '${classId}'.`,
        },
        { status: 400 }
      );
    }
    const sessionNumber = parseInt(sessionMatch[1], 10);

    const dbStudents = studentRepo.findByClass(classId, false);
    const studentMap = new Map(dbStudents.map((s) => [s.studentId, s]));

    const existingRecords = homeworkSubmissionRepo.findBySession(classId, sessionId);
    const bySubId = new Map<string, HomeworkSubmissionRecord>();
    for (const rec of existingRecords) {
      bySubId.set(rec.submissionId, rec);
    }

    // Merge un-downloaded submissions & full class roster status from cached score matrix if present
    const cachedMatrix = scoreMatrixRepo.findByClass(classId)?.matrix;
    const quizScoreByStudentId = new Map<string, number | null>();
    const lmsCellStatusByStudentId = new Map<string, string>();
    const lmsCellStatusBySubId = new Map<string, string>();
    const taskMetaBySubId = new Map<string, { taskIndex: number; taskLabel: string }>();
    const otherColSubmissionIds = new Set<string>();
    const absentOrUnsubmittedStudents: Array<{
      studentId: string;
      fullName: string;
      isActive: boolean;
      quizScore: number | null;
    }> = [];
    const availableColumns: Array<{
      columnId: string;
      lessonId: string;
      title: string;
      sessionNumber: number;
      lessonType: string;
      isCheckpoint: boolean;
      cpStage: 1 | 2 | null;
      submittedCount: number;
      ungradedCount: number;
      gradedCount: number;
    }> = [];
    let resolvedColumnInfo: {
      columnId: string;
      lessonId: string;
      title: string;
      isCheckpoint: boolean;
    } | null = null;

    if (cachedMatrix && Array.isArray(cachedMatrix.columns) && Array.isArray(cachedMatrix.rows)) {
      for (const col of cachedMatrix.columns) {
        const isCp = isDedicatedCheckpointColumn(col);
        let submittedCount = 0;
        let ungradedCount = 0;
        let gradedCount = 0;
        for (const row of cachedMatrix.rows) {
          const st = studentMap.get(row.studentId);
          const isActive = st ? Boolean(st.isActive) : Boolean(row.isActive ?? true);
          if (!isActive) continue;
          const cell = row.cells?.[col.columnId];
          if (!cell || cell.status === "NOT_SUBMITTED") continue;
          submittedCount++;
          if (cell.status === "SUBMITTED_UNGRADED" || cell.status === "REDO_REQUESTED") {
            ungradedCount++;
          } else if (cell.status === "GRADED") {
            gradedCount++;
          }
        }
        availableColumns.push({
          columnId: String(col.columnId),
          lessonId: String(col.lessonId || col.columnId),
          title: String(col.title || `Buổi ${col.sessionNumber}`),
          sessionNumber: Number(col.sessionNumber) || 1,
          lessonType: String(col.lessonType || (isCp ? "CHECKPOINT" : "REVIEW_AND_PRACTICE")),
          isCheckpoint: isCp,
          cpStage: isCp ? resolveCheckpointColumnStage(col) : null,
          submittedCount,
          ungradedCount,
          gradedCount,
        });
      }

      const colRes = resolveTargetMatrixColumn(
        cachedMatrix.columns,
        classId,
        sessionNumber,
        lessonIdParam || undefined,
        lessonKindParam
      );
      if (colRes.mismatchError) {
        return NextResponse.json(
          {
            success: false,
            error: colRes.mismatchError,
          },
          { status: 400 }
        );
      }
      const targetCol = colRes.column;

      if (targetCol) {
        // Collect submissionIds that belong strictly to OTHER columns so Homework 5 & CP1 never mix
        for (const col of cachedMatrix.columns) {
          if (col.columnId === targetCol.columnId) continue;
          for (const row of cachedMatrix.rows) {
            const otherCell = row.cells?.[col.columnId];
            if (!otherCell) continue;
            if (otherCell.submissionId) otherColSubmissionIds.add(String(otherCell.submissionId));
            if (Array.isArray(otherCell.practiceTasks)) {
              for (const pt of otherCell.practiceTasks) {
                if (pt?.submissionId) otherColSubmissionIds.add(String(pt.submissionId));
              }
            }
          }
        }
        for (const otherSubId of otherColSubmissionIds) {
          bySubId.delete(otherSubId);
        }

        resolvedColumnInfo = {
          columnId: String(targetCol.columnId),
          lessonId: String(targetCol.lessonId || targetCol.columnId),
          title: String(targetCol.title || `Buổi ${sessionNumber}`),
          isCheckpoint: isDedicatedCheckpointColumn(targetCol),
        };
        for (const row of cachedMatrix.rows) {
          const cell = row.cells?.[targetCol.columnId];
          const qScore =
            typeof cell?.quizScore === "number" && Number.isFinite(cell.quizScore)
              ? cell.quizScore
              : null;
          quizScoreByStudentId.set(row.studentId, qScore);
          lmsCellStatusByStudentId.set(row.studentId, cell?.status || "NOT_SUBMITTED");

          const taskEntries =
            cell && Array.isArray(cell.practiceTasks) && cell.practiceTasks.length > 0
              ? cell.practiceTasks
              : cell && cell.submissionId
              ? [
                  {
                    submissionId: String(cell.submissionId),
                    category: "PRACTICE_TASK1",
                    taskIndex: 1,
                    status: cell.status,
                    score: cell.score,
                    attachments: Array.isArray(cell.attachments) ? cell.attachments : [],
                    teacherNote: cell.teacherNote || "",
                    submittedAt: cell.submittedAt || "",
                  },
                ]
              : [];

          const submittedTasks = taskEntries.filter(
            (t: any) => t && t.submissionId && t.status !== "NOT_SUBMITTED"
          );

          if (!cell || submittedTasks.length === 0) {
            const st = studentMap.get(row.studentId);
            const isActive = st ? Boolean(st.isActive) : Boolean(row.isActive ?? true);
            if (isActive) {
              absentOrUnsubmittedStudents.push({
                studentId: row.studentId,
                fullName: st?.fullName || row.fullName || row.studentId,
                isActive,
                quizScore: qScore,
              });
            }
            continue;
          }

          const isMultiTaskLesson = taskEntries.length > 1;
          for (const task of submittedTasks) {
            const subId = String(task.submissionId);
            lmsCellStatusBySubId.set(subId, task.status || cell.status || "SUBMITTED_UNGRADED");
            if (isMultiTaskLesson) {
              taskMetaBySubId.set(subId, {
                taskIndex: task.taskIndex || 1,
                taskLabel: `Bài TH ${task.taskIndex || 1}`,
              });
            }
            if (!bySubId.has(subId)) {
              const classified = classifySubmissionAttachments(task.attachments);
              const fName =
                classified.cleanAttachments.length > 0
                  ? classified.cleanAttachments
                      .map((a) => stripMindxUploadTimestampPrefix(a))
                      .join(", ")
                  : "";
              bySubId.set(subId, {
                classId,
                sessionId,
                studentId: row.studentId,
                submissionId: subId,
                originalFileName: fName,
                localFilePath: "",
                fileHash: "",
                parseStatus: classified.isDatasetOnlyMistake ? "PARSE_ERROR" : "PENDING",
                parseErrorReason: classified.isDatasetOnlyMistake
                  ? `[MISSING_CODE_FILE] Học viên chỉ nộp tệp dữ liệu ('${fName}'), thiếu tệp bài làm/mã nguồn (.ipynb, .py...). Vui lòng kiểm tra lại với học viên trước khi chấm điểm.`
                  : null,
                criteriaGradesJson: "[]",
                calculatedScore: typeof task.score === "number" ? task.score : 0,
                teacherOverrideScore: null,
                decision: task.status === "REDO_REQUESTED" ? "REDO" : "GRADE",
                feedbackHtml: task.teacherNote || "",
                contentHash: "",
                status: task.status === "GRADED" ? "VERIFIED" : "PENDING",
                verifiedAt: null,
                errorMessage: null,
                lmsSubmittedCount: normalizeLmsSubmittedCount(
                  (task as any).submittedCount ?? (cell as any).submittedCount
                ),
                lmsSubmittedAt: normalizeLmsSubmittedAt(
                  (task as any).submittedAt ?? (cell as any).submittedAt
                ),
                lmsAttachmentsFingerprint: computeLmsAttachmentsFingerprint(task.attachments),
                lmsSubmissionStatus: normalizeLmsSubmissionStatus(
                  (task as any).rawLmsStatus ?? (cell as any).rawLmsStatus
                ),
              });
            }
          }
        }
      }
    }

    const items = Array.from(bySubId.values()).map((rec) => {
      const st = studentMap.get(rec.studentId);
      let criteriaGrades: any[] = [];
      try {
        criteriaGrades = JSON.parse(rec.criteriaGradesJson || "[]");
      } catch {}

      let codePreview = "";
      let subjectType = "UNKNOWN";
      if (rec.localFilePath) {
        try {
          const safePath = assertPathAllowed(rec.localFilePath);
          if (fs.existsSync(safePath)) {
            const parsed = parseSubmissionFile(safePath);
            subjectType = parsed.subjectType;
            codePreview = parsed.extractedText.slice(0, 12000);
          }
        } catch {}
      }

      const taskMeta = taskMetaBySubId.get(rec.submissionId);
      const normCount = normalizeLmsSubmittedCount(rec.lmsSubmittedCount);
      const normAt = normalizeLmsSubmittedAt(rec.lmsSubmittedAt);
      const normFp = normalizeLmsAttachmentsFingerprint(rec.lmsAttachmentsFingerprint);
      const normLmsStatus = normalizeLmsSubmissionStatus(rec.lmsSubmissionStatus);
      return {
        ...rec,
        lmsSubmittedCount: normCount,
        lmsSubmittedAt: normAt,
        lmsAttachmentsFingerprint: normFp,
        lmsSubmissionStatus: normLmsStatus,
        draftVersion: Number((rec as any)._draftVersion ?? rec.draftVersion ?? 1),
        draftSeq: Number((rec as any)._draftSeq ?? (rec as any).draftSeq ?? 0),
        submissionVersionToken: computeSubmissionVersionToken({
          fileHash: rec.fileHash,
          lmsSubmittedCount: normCount,
          lmsSubmittedAt: normAt,
          lmsAttachmentsFingerprint: normFp,
        }),
        fullName: st?.fullName || rec.studentId,
        isActive: st ? Boolean(st.isActive) : true,
        quizScore: quizScoreByStudentId.get(rec.studentId) ?? null,
        lmsCellStatus:
          lmsCellStatusBySubId.get(rec.submissionId) ??
          lmsCellStatusByStudentId.get(rec.studentId) ??
          null,
        taskIndex: taskMeta?.taskIndex ?? 1,
        taskLabel: taskMeta?.taskLabel ?? "",
        criteriaGrades,
        codePreview,
        subjectType,
      };
    });

    return NextResponse.json({
      success: true,
      data: {
        classId,
        sessionId,
        sessionNumber,
        columnInfo: resolvedColumnInfo,
        availableColumns,
        submissions: items,
        absentOrUnsubmittedStudents,
      },
    });
  } catch (err: any) {
    return NextResponse.json(
      { success: false, error: sanitizeErrorMessage(err) },
      { status: 500 }
    );
  }
}

export async function POST(req: Request) {
  const guard = validateLocalRequest(req);
  if (guard) return guard;

  try {
    const body = await req.json();
    const classId = String(body.classId || "").trim().toUpperCase();
    const sessionId = String(body.sessionId || "").trim();
    const studentId = String(body.studentId || "").trim();
    const submissionId = String(body.submissionId || "").trim();

    if (!classId || !sessionId || !studentId || !submissionId) {
      return NextResponse.json(
        {
          success: false,
          error: "Thiếu bộ định danh bắt buộc (classId, sessionId, studentId, submissionId).",
        },
        { status: 400 }
      );
    }

    if (isRoboticsClassCode(classId)) {
      return NextResponse.json(
        {
          success: false,
          error:
            "Lớp Robotics kiểm tra trên giấy, không sử dụng luồng lưu nháp Tab Chấm bài LMS.",
        },
        { status: 400 }
      );
    }

    const postSessMatch = sessionId.match(/_SESS_0*(\d+)$/i);
    const postSessNum = postSessMatch ? parseInt(postSessMatch[1], 10) : 0;
    const rawPostKind = String(body.lessonKind || "").trim().toUpperCase();
    const postLessonKind: "CHECKPOINT" | "HOMEWORK" | undefined =
      rawPostKind === "CHECKPOINT" || rawPostKind === "HOMEWORK" ? rawPostKind : undefined;
    const postLessonId = body.lessonId ? String(body.lessonId).trim() : undefined;
    const cpCheck = resolveIsCheckpointForRequest({
      classId,
      sessionNumber: postSessNum,
      lessonId: postLessonId,
      lessonKind: postLessonKind,
      submissionId,
    });
    if (cpCheck.conflictError) {
      return NextResponse.json(
        { success: false, error: cpCheck.conflictError },
        { status: 400 }
      );
    }
    const isCheckpointSession = cpCheck.isCheckpoint;

    if (isCheckpointSession && body.decision === "REDO") {
      return NextResponse.json(
        {
          success: false,
          error:
            "Bài kiểm tra Checkpoint trên MindX LMS khóa tùy chọn Yêu cầu làm lại (REDO).",
        },
        { status: 400 }
      );
    }

    if (
      body.status === "APPROVED" ||
      body.status === "VERIFIED" ||
      body.status === "PENDING_VERIFICATION"
    ) {
      return NextResponse.json(
        {
          success: false,
          error:
            "Không thể đặt trạng thái APPROVED/VERIFIED/PENDING_VERIFICATION qua API lưu nháp. Vui lòng gọi API /approve.",
        },
        { status: 400 }
      );
    }

    const txResult = getDb()
      .transaction(() => {
        const existing = homeworkSubmissionRepo.findBySubmissionId(submissionId);
        const currentDraftVersion = Number(
          (existing as any)?._draftVersion ?? existing?.draftVersion ?? 1
        );
        const expectedDraftVersion =
          typeof body.expectedDraftVersion === "number" &&
          Number.isFinite(body.expectedDraftVersion)
            ? Math.floor(body.expectedDraftVersion)
            : undefined;
        const incomingClientSessionId =
          typeof body.clientSessionId === "string" ? body.clientSessionId.trim() : "";

        if (existing) {
          if (
            existing.classId !== classId ||
            existing.sessionId !== sessionId ||
            existing.studentId !== studentId
          ) {
            return {
              httpStatus: 400,
              payload: {
                success: false,
                error: `[Integrity Violation] submissionId '${submissionId}' không khớp bộ định danh (${classId}, ${sessionId}, ${studentId}).`,
              },
            };
          }
          if (existing.parseStatus === "PARSE_ERROR" && body.decision === "REDO") {
            return {
              httpStatus: 400,
              payload: {
                success: false,
                error:
                  "Bài nộp đang ở trạng thái lỗi đọc tệp (PARSE_ERROR) — cấm tự chọn Yêu cầu làm lại (REDO). Vui lòng mở tệp kiểm tra thủ công.",
              },
            };
          }

          // P1-01 #1: Atomically reject stale tab draft saves against a newer/different submission version
          const versionConflict = checkClientSubmissionVersionConflict(existing, body);
          if (versionConflict) {
            return {
              httpStatus: 409,
              payload: {
                success: false,
                error: versionConflict,
              },
            };
          }

          // P1-01 CAS: Atomically reject stale tab/session edits using SQLite draftVersion
          if (
            expectedDraftVersion !== undefined &&
            expectedDraftVersion !== currentDraftVersion
          ) {
            return {
              httpStatus: 409,
              payload: {
                success: false,
                conflict: true,
                currentDraftVersion,
                error: `[Stale Conflict] Điểm/nhận xét bài nộp đã được cập nhật ở tab hoặc phiên khác (version hiện tại: ${currentDraftVersion}). Vui lòng tải lại trước khi lưu.`,
              },
            };
          }
        }

        const effectiveDraftDecision: "GRADE" | "REDO" =
          body.decision === "REDO"
            ? "REDO"
            : body.decision === "GRADE"
            ? "GRADE"
            : existing?.decision || "GRADE";

        let teacherOverrideScore: number | null =
          existing?.teacherOverrideScore !== undefined ? existing.teacherOverrideScore : null;
        if ("teacherOverrideScore" in body) {
          if (body.teacherOverrideScore === null || body.teacherOverrideScore === "") {
            teacherOverrideScore = null;
          } else {
            const num =
              typeof body.teacherOverrideScore === "boolean"
                ? Number.NaN
                : Number(body.teacherOverrideScore);
            if (!Number.isFinite(num) || num < 0 || num > 100) {
              return {
                httpStatus: 400,
                payload: { success: false, error: "Điểm chỉnh sửa phải nằm trong khoảng 0 - 100." },
              };
            }
            if ((isCheckpointSession || effectiveDraftDecision === "GRADE") && !Number.isInteger(num)) {
              return {
                httpStatus: 400,
                payload: {
                  success: false,
                  error: "Điểm chấm trên MindX LMS bắt buộc là số nguyên từ 0 đến 100.",
                },
              };
            }
            teacherOverrideScore =
              effectiveDraftDecision === "GRADE" || isCheckpointSession
                ? num
                : Math.round(num * 100) / 100;
          }
        }

        let existingCriteria: any[] = [];
        try {
          const parsed = JSON.parse(existing?.criteriaGradesJson || "[]");
          existingCriteria = Array.isArray(parsed) ? parsed : [];
        } catch {
          existingCriteria = [];
        }

        let criteriaGradesJson = existing?.criteriaGradesJson || "[]";
        let calculatedScore = existing?.calculatedScore ?? 0;

        if (Array.isArray(body.criteriaGrades)) {
          const isBodyEmpty = body.criteriaGrades.length === 0;
          const isExistingEmpty = existingCriteria.length === 0;
          const isExistingManual = isManualTeacherCriteriaArray(existingCriteria);
          const isBodyManual = isManualTeacherCriteriaArray(body.criteriaGrades);

          if (isBodyEmpty && (isExistingEmpty || isExistingManual)) {
            // Case A: Allow saving direct manual draft without failing ScoreAuditor
            criteriaGradesJson = isExistingEmpty ? "[]" : existing?.criteriaGradesJson || "[]";
            calculatedScore = existing?.calculatedScore ?? 0;
          } else if (isBodyManual && isExistingManual) {
            // Case B: Keep/update manual teacher marker cleanly (sync earnedPoints to teacherOverrideScore if provided)
            const existingMarker = existingCriteria[0];
            const syncedEarned =
              typeof teacherOverrideScore === "number" && Number.isFinite(teacherOverrideScore)
                ? teacherOverrideScore
                : Number.isFinite(Number(existingMarker?.earnedPoints))
                ? Number(existingMarker.earnedPoints)
                : existing?.calculatedScore ?? 0;
            const updatedMarker = {
              ...existingMarker,
              earnedPoints: syncedEarned,
            };
            criteriaGradesJson = JSON.stringify([updatedMarker]);
            calculatedScore = syncedEarned;
          } else {
            // Case C: Non-empty rubric criteria, or attempt to wipe existing rubric criteria -> strict ScoreAuditor
            const rubricSource =
              Array.isArray(body.rubric?.criteria) && body.rubric.criteria.length > 0
                ? body.rubric.criteria
                : isExistingManual
                ? []
                : existingCriteria;
            if (rubricSource.length === 0) {
              return {
                httpStatus: 400,
                payload: {
                  success: false,
                  error:
                    "Không thể cập nhật điểm tiêu chí khi bài nộp chưa có Barem khóa trong cơ sở dữ liệu.",
                },
              };
            }
            const lockedCriteria = rubricSource.map((c: any) => ({
              criterionId: String(c?.criterionId || "").trim(),
              name: String(c?.criterionName || c?.name || c?.criterionId || "").trim(),
              maxPoints: Number(c?.maxPoints),
              description: String(c?.description || ""),
              expectedSnippetOrConcept: String(c?.expectedSnippetOrConcept || ""),
            }));
            const maxSum = lockedCriteria.reduce(
              (s: number, c: any) => s + (Number.isFinite(c.maxPoints) ? c.maxPoints : 0),
              0
            );
            const auditRes = auditCriterionGrades(body.criteriaGrades, {
              criteria: lockedCriteria,
              maxTotalScore: maxSum > 0 ? maxSum : 100,
            });
            if (!auditRes.valid) {
              return {
                httpStatus: 400,
                payload: { success: false, error: auditRes.errors.join(" | ") },
              };
            }
            criteriaGradesJson = JSON.stringify(auditRes.auditedCriteria);
            calculatedScore = auditRes.calculatedScore;
          }
        } else if (
          isManualTeacherCriteriaArray(existingCriteria) &&
          typeof teacherOverrideScore === "number" &&
          Number.isFinite(teacherOverrideScore)
        ) {
          const existingMarker = existingCriteria[0];
          const updatedMarker = {
            ...existingMarker,
            earnedPoints: teacherOverrideScore,
          };
          criteriaGradesJson = JSON.stringify([updatedMarker]);
          calculatedScore = teacherOverrideScore;
        } else if (typeof body.calculatedScore === "number" && Number.isFinite(body.calculatedScore)) {
          if (body.calculatedScore < 0 || body.calculatedScore > 100) {
            return {
              httpStatus: 400,
              payload: { success: false, error: "Điểm số phải nằm trong khoảng 0 - 100." },
            };
          }
          if (
            (isCheckpointSession || effectiveDraftDecision === "GRADE") &&
            !Number.isInteger(body.calculatedScore)
          ) {
            return {
              httpStatus: 400,
              payload: {
                success: false,
                error: "Điểm chấm trên MindX LMS bắt buộc là số nguyên từ 0 đến 100.",
              },
            };
          }
          calculatedScore = body.calculatedScore;
        }

        const decision: "GRADE" | "REDO" = effectiveDraftDecision;

        const feedbackHtml =
          typeof body.feedbackHtml === "string"
            ? sanitizeFeedbackHtml(body.feedbackHtml)
            : existing?.feedbackHtml ?? "";

        // P2-04 #1: Protect intact PENDING_VERIFICATION lock against no-op edits (space add/delete)
        // AND block mutating locked PENDING_VERIFICATION rows until read-only re-verification completes!
        if (
          existing &&
          existing.status === "PENDING_VERIFICATION" &&
          verifyHomeworkContentIntegrity(existing)
        ) {
          const normPlainText = (raw: string) =>
            String(raw || "")
              .replace(/<\s*br\s*\/?>/gi, "\n")
              .replace(/<\/\s*(p|div|li|h[1-6])\s*>/gi, "\n")
              .replace(/<[^>]+>/g, " ")
              .replace(/&nbsp;/gi, " ")
              .replace(/\s+/g, " ")
              .trim();
          const existingCleanFb = sanitizeFeedbackHtml(existing.feedbackHtml || "");
          const incomingCleanFb = sanitizeFeedbackHtml(feedbackHtml || "");
          const sameEffectiveFeedback =
            incomingCleanFb === existingCleanFb ||
            normPlainText(incomingCleanFb) === normPlainText(existingCleanFb);
          const sameEffectiveScore =
            (teacherOverrideScore ?? null) === (existing.teacherOverrideScore ?? null) &&
            calculatedScore === (existing.calculatedScore ?? 0);
          const sameEffectiveDecision = decision === (existing.decision || "GRADE");
          const sameEffectiveCriteria =
            criteriaGradesJson === (existing.criteriaGradesJson ?? "[]");

          if (
            sameEffectiveFeedback &&
            sameEffectiveScore &&
            sameEffectiveDecision &&
            sameEffectiveCriteria
          ) {
            return {
              httpStatus: 200,
              payload: {
                success: true,
                preservedPendingVerification: true,
                data: {
                  ...existing,
                  draftVersion: currentDraftVersion,
                  draftSeq: Number((existing as any)._draftSeq ?? 0),
                  submissionVersionToken: computeSubmissionVersionToken(existing),
                },
              },
            };
          }

          return {
            httpStatus: 409,
            payload: {
              success: false,
              error:
                "[Pending Verification] Bài nộp đã gửi điểm lên LMS và đang chờ đối chiếu chỉ-đọc (PENDING_VERIFICATION). Vui lòng chạy '🔍 Đối chiếu LMS' trước khi chỉnh sửa để tránh gửi trùng lệnh chấm điểm.",
            },
          };
        }

        // Per-field sequence check persisted in SQLite metadata (survives route reload & prevents cross-field loss)
        let nextDraftSeq = (existing as any)?._draftSeq ?? 0;
        let fieldSeqMap: Record<string, number | string> = {};
        try {
          const parsedMap = JSON.parse((existing as any)?._fieldSeqJson || "{}");
          if (parsedMap && typeof parsedMap === "object" && !Array.isArray(parsedMap)) {
            fieldSeqMap = parsedMap;
          }
        } catch {
          fieldSeqMap = {};
        }
        const storedClientSessionId =
          typeof fieldSeqMap.__clientSessionId === "string"
            ? fieldSeqMap.__clientSessionId.trim()
            : "";

        const isCrossClientSession = Boolean(
          existing &&
            incomingClientSessionId &&
            storedClientSessionId &&
            incomingClientSessionId !== storedClientSessionId
        );
        if (isCrossClientSession) {
          // MANDATORY P1-01: NEVER reset draftSeq / fieldSeqMap just because clientSessionId changed!
          // Require explicit matching expectedDraftVersion proving the caller read the latest SQLite draftVersion.
          if (
            expectedDraftVersion === undefined ||
            expectedDraftVersion !== currentDraftVersion
          ) {
            return {
              httpStatus: 409,
              payload: {
                success: false,
                conflict: true,
                currentDraftVersion,
                error: `[Stale Conflict] Điểm/nhận xét bài nộp đã được cập nhật ở tab hoặc phiên khác (version hiện tại: ${currentDraftVersion}). Vui lòng tải lại trước khi lưu.`,
              },
            };
          }
          fieldSeqMap = { __clientSessionId: incomingClientSessionId };
        }

        if (typeof body.draftSeq === "number" && Number.isFinite(body.draftSeq)) {
          const touchedFields: string[] = [];
          if (Array.isArray(body.criteriaGrades) || typeof body.calculatedScore === "number") {
            touchedFields.push("criteriaGrades");
          }
          if ("teacherOverrideScore" in body) {
            touchedFields.push("teacherOverrideScore");
          }
          if ("decision" in body) {
            touchedFields.push("decision");
          }
          if (typeof body.feedbackHtml === "string") {
            touchedFields.push("feedbackHtml");
          }
          if (touchedFields.length === 0) {
            touchedFields.push("_default");
          }

          if (isCrossClientSession) {
            // Verified expectedDraftVersion === currentDraftVersion above
            for (const f of touchedFields) {
              fieldSeqMap[f] = body.draftSeq;
            }
            nextDraftSeq = body.draftSeq;
          } else if (
            incomingClientSessionId &&
            !storedClientSessionId &&
            expectedDraftVersion !== undefined &&
            expectedDraftVersion === currentDraftVersion
          ) {
            // First save from new UI on a legacy row without __clientSessionId (verified against currentDraftVersion)
            fieldSeqMap = { __clientSessionId: incomingClientSessionId };
            for (const f of touchedFields) {
              fieldSeqMap[f] = body.draftSeq;
            }
            nextDraftSeq = body.draftSeq;
          } else {
            for (const f of touchedFields) {
              const rawPrev = fieldSeqMap[f];
              const prevFieldSeq =
                typeof rawPrev === "number" && Number.isFinite(rawPrev) ? rawPrev : 0;
              if (body.draftSeq <= prevFieldSeq) {
                return {
                  httpStatus: 409,
                  payload: {
                    success: false,
                    staleIgnored: true,
                    currentDraftVersion,
                    error:
                      "[Stale Conflict] Yêu cầu lưu nháp cũ đến sau bản mới hơn đã bị bỏ qua để tránh ghi đè.",
                  },
                };
              }
            }

            if (incomingClientSessionId) {
              fieldSeqMap.__clientSessionId = incomingClientSessionId;
            }
            for (const f of touchedFields) {
              fieldSeqMap[f] = body.draftSeq;
            }
            nextDraftSeq = Math.max(nextDraftSeq, body.draftSeq);
          }
        } else if (incomingClientSessionId && !storedClientSessionId) {
          fieldSeqMap.__clientSessionId = incomingClientSessionId;
        }

        const hasVerifiedFile = Boolean(
          existing && existing.parseStatus === "PARSED" && String(existing.fileHash || "").trim()
        );
        const parseStatus =
          existing?.parseStatus === "PARSE_ERROR"
            ? "PARSE_ERROR"
            : hasVerifiedFile
            ? "PARSED"
            : "PENDING";

        let parsedFinalCriteria: any[] = [];
        try {
          const p = JSON.parse(criteriaGradesJson || "[]");
          parsedFinalCriteria = Array.isArray(p) ? p : [];
        } catch {
          parsedFinalCriteria = [];
        }
        const hasRealAiCriteria =
          parsedFinalCriteria.length > 0 && !isManualTeacherCriteriaArray(parsedFinalCriteria);
        const feedbackPlainText = feedbackHtml
          .replace(/<[^>]+>/g, " ")
          .replace(/&nbsp;/gi, " ")
          .replace(/\s+/g, " ")
          .trim();
        const hasCompleteManualDraft =
          typeof teacherOverrideScore === "number" &&
          Number.isFinite(teacherOverrideScore) &&
          feedbackPlainText.length > 0;
        const wasApprovedOrVerified =
          existing?.status === "APPROVED" || existing?.status === "VERIFIED";

        const nextStatus: HomeworkSubmissionRecord["status"] = !hasVerifiedFile
          ? "PENDING"
          : hasRealAiCriteria || hasCompleteManualDraft || wasApprovedOrVerified
          ? "WAITING_APPROVAL"
          : "PENDING";

        const updatedRecord: HomeworkSubmissionRecord = {
          classId,
          sessionId,
          studentId,
          submissionId,
          originalFileName: existing?.originalFileName ?? body.originalFileName ?? "",
          localFilePath: existing?.localFilePath ?? "",
          fileHash: existing?.fileHash ?? "",
          parseStatus,
          parseErrorReason: existing?.parseErrorReason ?? null,
          criteriaGradesJson,
          calculatedScore,
          teacherOverrideScore,
          decision,
          feedbackHtml,
          contentHash: "",
          status: nextStatus,
          verifiedAt: null,
          errorMessage: null,
          lmsSubmittedCount: existing
            ? normalizeLmsSubmittedCount(existing.lmsSubmittedCount)
            : normalizeLmsSubmittedCount(body.lmsSubmittedCount),
          lmsSubmittedAt: existing
            ? normalizeLmsSubmittedAt(existing.lmsSubmittedAt)
            : normalizeLmsSubmittedAt(body.lmsSubmittedAt),
          lmsAttachmentsFingerprint: existing
            ? normalizeLmsAttachmentsFingerprint(existing.lmsAttachmentsFingerprint)
            : normalizeLmsAttachmentsFingerprint(body.lmsAttachmentsFingerprint),
          lmsSubmissionStatus: existing
            ? normalizeLmsSubmissionStatus(existing.lmsSubmissionStatus)
            : normalizeLmsSubmissionStatus(body.lmsSubmissionStatus),
        };

        homeworkSubmissionRepo.upsert({
          ...updatedRecord,
          _freshlyReviewed: true,
          _draftSeq: nextDraftSeq,
          _fieldSeqJson: JSON.stringify(fieldSeqMap),
        } as any);
        const saved = homeworkSubmissionRepo.findBySubmissionId(submissionId);

        return {
          httpStatus: 200,
          payload: {
            success: true,
            data: saved
              ? {
                  ...saved,
                  draftVersion: Number((saved as any)._draftVersion ?? saved.draftVersion ?? 1),
                  draftSeq: Number((saved as any)._draftSeq ?? 0),
                  submissionVersionToken: computeSubmissionVersionToken(saved),
                }
              : saved,
          },
        };
      })
      .immediate();

    return NextResponse.json(txResult.payload, { status: txResult.httpStatus });
  } catch (err: any) {
    return NextResponse.json(
      { success: false, error: sanitizeErrorMessage(err) },
      { status: 500 }
    );
  }
}
