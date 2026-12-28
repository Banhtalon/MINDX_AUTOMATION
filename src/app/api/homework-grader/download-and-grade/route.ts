import { NextResponse } from "next/server";
import { validateLocalRequest } from "@/lib/security/local-guard";
import { taskQueue } from "@/lib/queue/task-queue";
import {
  SubmissionDownloader,
  type DownloadSubmissionsBatchResult,
} from "@/lib/playwright/download-submissions";
import {
  HomeworkAiGrader,
  normalizeHomeworkGradingMode,
  type HomeworkGradeCandidateInput,
  type HomeworkGradeItemResult,
  type HomeworkGradingMode,
} from "@/lib/gemini/homework-grader";
import {
  homeworkSubmissionRepo,
  scoreMatrixRepo,
  studentRepo,
  classSessionRepo,
  isRoboticsClassCode,
} from "@/lib/db/sqlite";
import {
  ConfigFileCorruptError,
  getGradingRubrics,
  findLessonInSyllabus,
  type GradingRubric,
} from "@/lib/db/json-config";
import {
  getCheckpointStageFromSessionNumber,
  isDedicatedCheckpointColumn,
  resolveRubricForTarget,
  resolveTargetMatrixColumn,
  validateRubricMatchesTarget,
} from "@/lib/checkpoint/checkpoint-column-resolver";
import { sanitizeErrorMessage } from "@/lib/security/secret-redactor";

function validateRubricScale100(rubric: GradingRubric): { ok: true } | { ok: false; error: string } {
  if (!Array.isArray(rubric.criteria) || rubric.criteria.length === 0) {
    return {
      ok: false,
      error: "Chưa chọn hoặc chưa cấu hình Barem chấm điểm (Rubric) cho buổi học này.",
    };
  }
  for (const rawCriterion of rubric.criteria as unknown[]) {
    const maxPts =
      rawCriterion && typeof rawCriterion === "object"
        ? (rawCriterion as { maxPoints?: unknown }).maxPoints
        : undefined;
    if (typeof maxPts !== "number" || !Number.isFinite(maxPts) || maxPts <= 0) {
      return {
        ok: false,
        error: `Barem chấm điểm '${rubric.rubricId || ""}' có tiêu chí với điểm tối đa không hợp lệ.`,
      };
    }
  }
  const criteriaSum =
    Math.round(
      rubric.criteria.reduce((sum, c) => sum + Number(c.maxPoints), 0) * 100
    ) / 100;
  const hasNumericTotalMax =
    rubric.maxTotalScore !== undefined && rubric.maxTotalScore !== null;
  const declaredMax = hasNumericTotalMax ? Number(rubric.maxTotalScore) : criteriaSum;
  if (
    !Number.isFinite(declaredMax) ||
    Math.abs(criteriaSum - 100) > 0.01 ||
    Math.abs(declaredMax - 100) > 0.01
  ) {
    return {
      ok: false,
      error: `Barem chấm điểm '${rubric.rubricId || ""}' có thang điểm ${criteriaSum || declaredMax}/100, không khớp thang điểm 100 chuẩn của LMS. Vui lòng cập nhật barem về thang 100 trước khi chấm.`,
    };
  }
  return { ok: true };
}

export async function POST(req: Request) {
  const guard = validateLocalRequest(req);
  if (guard) return guard;

  try {
    const body = await req.json();
    const classId = String(body.classId || "").trim().toUpperCase();
    const classCode = String(body.classCode || classId).trim().toUpperCase();
    const sessionId = String(body.sessionId || "").trim();
    const lessonId = body.lessonId ? String(body.lessonId).trim() : undefined;
    const rawKind =
      body.lessonKind !== undefined && body.lessonKind !== null
        ? String(body.lessonKind).trim().toUpperCase()
        : "";
    if (rawKind && rawKind !== "CHECKPOINT" && rawKind !== "HOMEWORK") {
      return NextResponse.json(
        {
          success: false,
          error: `Loại bài chấm (lessonKind='${body.lessonKind}') không hợp lệ. Chỉ chấp nhận 'CHECKPOINT' hoặc 'HOMEWORK'.`,
        },
        { status: 400 }
      );
    }
    const lessonKind: "CHECKPOINT" | "HOMEWORK" | undefined =
      rawKind === "CHECKPOINT" || rawKind === "HOMEWORK" ? rawKind : undefined;
    const studentId = body.studentId ? String(body.studentId).trim() : undefined;
    const submissionId = body.submissionId ? String(body.submissionId).trim() : undefined;
    const skipDownload = Boolean(body.skipDownload);
    const skipAi = Boolean(body.skipAi);
    const gradingMode: HomeworkGradingMode = normalizeHomeworkGradingMode(body.gradingMode);

    if (!classId || !sessionId || classId !== classCode) {
      return NextResponse.json(
        {
          success: false,
          error: "Thiếu hoặc không khớp mã lớp (classId/classCode) và mã buổi học (sessionId).",
        },
        { status: 400 }
      );
    }

    if (isRoboticsClassCode(classCode)) {
      return NextResponse.json(
        {
          success: false,
          error:
            "Lớp Robotics kiểm tra trên giấy (không nộp/chấm bài trên Tab Chấm bài LMS). Giáo viên tự nhập điểm trực tiếp.",
        },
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

    const inspectMatrixColumnScope = (targetLessonId?: string): {
      ok: true;
      columnLessonKind?: "CHECKPOINT" | "HOMEWORK";
      otherColSubIds: Set<string>;
    } | {
      ok: false;
      error: string;
    } => {
      const otherColSubIds = new Set<string>();
      const cachedMatrix = scoreMatrixRepo.findByClass(classId)?.matrix;
      if (!cachedMatrix || !Array.isArray(cachedMatrix.columns)) {
        return { ok: true, otherColSubIds };
      }
      const colRes = resolveTargetMatrixColumn(
        cachedMatrix.columns,
        classCode,
        sessionNumber,
        targetLessonId,
        lessonKind
      );
      if (colRes.mismatchError) {
        // Only fail-closed when the target lessonId actually exists in cachedMatrix and
        // contradicts the requested session ([Integrity Violation]). Do NOT block grading
        // with 400 merely because a stale score_matrix_cache lacks a newly added lessonId.
        if (colRes.mismatchError.includes("[Integrity Violation]")) {
          return { ok: false, error: colRes.mismatchError };
        }
        return { ok: true, otherColSubIds };
      }
      if (!colRes.column) {
        return { ok: true, otherColSubIds };
      }
      const columnLessonKind: "CHECKPOINT" | "HOMEWORK" = isDedicatedCheckpointColumn(
        colRes.column
      )
        ? "CHECKPOINT"
        : "HOMEWORK";
      if (lessonKind && lessonKind !== columnLessonKind) {
        return {
          ok: false,
          error: `[Integrity Violation] Cột bài tập '${
            colRes.column.title || colRes.column.columnId
          }' thuộc loại '${columnLessonKind}', không khớp với lessonKind='${lessonKind}'.`,
        };
      }
      for (const col of cachedMatrix.columns) {
        if (col.columnId === colRes.column.columnId) continue;
        for (const row of cachedMatrix.rows || []) {
          const otherCell = row.cells?.[col.columnId];
          if (!otherCell) continue;
          if (otherCell.submissionId) otherColSubIds.add(String(otherCell.submissionId));
          if (Array.isArray(otherCell.practiceTasks)) {
            for (const pt of otherCell.practiceTasks) {
              if (pt?.submissionId) otherColSubIds.add(String(pt.submissionId));
            }
          }
        }
      }
      return { ok: true, columnLessonKind, otherColSubIds };
    };

    const resolveAndValidateTargetRubric = (
      effectiveLessonKind?: "CHECKPOINT" | "HOMEWORK"
    ): { ok: true; rubric: GradingRubric } | { ok: false; error: string } => {
      const requestedRubricId =
        body.rubricId !== undefined && body.rubricId !== null
          ? String(body.rubricId).trim()
          : "";
      const hasClientRubric = body.rubric !== undefined && body.rubric !== null;

      let resolvedRubric: GradingRubric | null = null;

      if (hasClientRubric) {
        if (typeof body.rubric !== "object" || Array.isArray(body.rubric)) {
          return {
            ok: false,
            error: "Barem chấm điểm (rubric) gửi lên không đúng định dạng đối tượng.",
          };
        }
        const clientRubric = body.rubric as GradingRubric;
        const clientRubricId = String(clientRubric.rubricId || "").trim();
        if (requestedRubricId && clientRubricId && requestedRubricId !== clientRubricId) {
          return {
            ok: false,
            error: `Mã Barem gửi kèm ('${requestedRubricId}') không khớp với rubric.rubricId ('${clientRubricId}').`,
          };
        }

        const scopeCheck = validateRubricMatchesTarget(clientRubric, {
          classCode,
          sessionNumber,
          lessonKind: effectiveLessonKind,
        });
        if (!scopeCheck.valid) {
          return {
            ok: false,
            error:
              scopeCheck.reason ||
              "Barem chấm điểm gửi lên không khớp lớp, buổi học hoặc loại bài chấm.",
          };
        }

        const clientScaleCheck = validateRubricScale100(clientRubric);
        if (!clientScaleCheck.ok) {
          return clientScaleCheck;
        }

        // Prevent spoofing an existing stored rubricId (e.g. CHECKPOINT PTI_SESSION_05) with a forged lessonKind
        const idToCheck = clientRubricId || requestedRubricId;
        if (idToCheck) {
          const allRubrics = getGradingRubrics();
          const storedById = allRubrics.find(
            (r) => r.rubricId.toUpperCase() === idToCheck.toUpperCase()
          );
          if (storedById) {
            const storedScopeCheck = validateRubricMatchesTarget(storedById, {
              classCode,
              sessionNumber,
              lessonKind: effectiveLessonKind,
            });
            if (!storedScopeCheck.valid) {
              return {
                ok: false,
                error: `Barem '${idToCheck}' trong hệ thống thuộc phạm vi khác (${
                  storedScopeCheck.reason || "không khớp mục tiêu chấm"
                }). Không được phép chấm chéo phạm vi.`,
              };
            }
          }
        }

        resolvedRubric = clientRubric;
      } else {
        const allRubrics = getGradingRubrics();
        const matched = resolveRubricForTarget(allRubrics, {
          classCode,
          sessionNumber,
          rubricId: requestedRubricId || undefined,
          lessonKind: effectiveLessonKind,
        });
        if (!matched) {
          return {
            ok: false,
            error: requestedRubricId
              ? `Mã Barem '${requestedRubricId}' không tồn tại hoặc không khớp với lớp '${classCode}', Buổi ${sessionNumber}${
                  effectiveLessonKind ? ` (${effectiveLessonKind})` : ""
                }.`
              : "Chưa chọn hoặc chưa cấu hình Barem chấm điểm (Rubric) cho buổi học này.",
          };
        }
        const scaleCheck = validateRubricScale100(matched);
        if (!scaleCheck.ok) {
          return scaleCheck;
        }
        resolvedRubric = matched;
      }

      return { ok: true, rubric: resolvedRubric };
    };

    // Fail-closed pre-download check (when AI grading is enabled): reject mismatched
    // lesson/rubric scope BEFORE spending Playwright/LMS download work.
    if (!skipAi) {
      const preCol = inspectMatrixColumnScope(lessonId);
      if (!preCol.ok) {
        return NextResponse.json({ success: false, error: preCol.error }, { status: 400 });
      }
      const preLessonKind: "CHECKPOINT" | "HOMEWORK" | undefined =
        preCol.columnLessonKind ||
        lessonKind ||
        (skipDownload
          ? getCheckpointStageFromSessionNumber(classCode, sessionNumber) !== null
            ? "CHECKPOINT"
            : "HOMEWORK"
          : undefined);
      const preRubricCheck = resolveAndValidateTargetRubric(preLessonKind);
      if (!preRubricCheck.ok) {
        return NextResponse.json(
          { success: false, error: preRubricCheck.error },
          { status: 400 }
        );
      }
    }

    // 1. Download & Parse submissions via SequentialTaskQueue unless skipDownload is requested
    let downloadResult: DownloadSubmissionsBatchResult | null = null;
    if (!skipDownload) {
      downloadResult = await taskQueue.enqueue({
        id: `download_subs_${classCode}_${sessionId}_${Date.now()}`,
        jobType: "GRADE_HOMEWORK",
        description: `Tải file bài nộp lớp ${classCode} (${sessionId}) từ LMS`,
        classId,
        sessionId,
        execute: async () => {
          return SubmissionDownloader.downloadLessonSubmissions({
            classId,
            classCode,
            sessionId,
            lessonId,
            lessonKind,
            sessionNumber,
            studentId,
            submissionId,
          });
        },
      });

      if (!downloadResult || !downloadResult.success) {
        const firstItemErr = downloadResult?.items?.find((it) => !it.success && it.error)?.error;
        const baseErr =
          downloadResult?.error ||
          `Tải bài nộp thất bại (${downloadResult?.failedCount || 0} bài lỗi)${
            firstItemErr ? `. Chi tiết: ${firstItemErr}` : ""
          }. Đã dừng chấm AI để tránh chấm nhầm dữ liệu cũ.`;
        return NextResponse.json(
          {
            success: false,
            error: baseErr,
            data: {
              downloadResult,
              gradeResults: [],
            },
          },
          { status: 502 }
        );
      }
    }

    // 2. If skipAi is true, return after download & parse
    if (skipAi) {
      return NextResponse.json({
        success: true,
        data: {
          downloadResult,
          gradeResults: [],
        },
      });
    }

    // 3. Authoritative post-download scope + GradingRubric validation (strictly separating Homework 5/9 from Checkpoint CP1/CP2)
    const effectiveLessonId = lessonId || downloadResult?.lessonId || undefined;
    const postCol = inspectMatrixColumnScope(effectiveLessonId);
    if (!postCol.ok) {
      return NextResponse.json(
        { success: false, error: postCol.error },
        { status: 400 }
      );
    }
    const effectiveLessonKind: "CHECKPOINT" | "HOMEWORK" =
      postCol.columnLessonKind ||
      lessonKind ||
      (getCheckpointStageFromSessionNumber(classCode, sessionNumber) !== null
        ? "CHECKPOINT"
        : "HOMEWORK");
    const isCheckpointColumn = effectiveLessonKind === "CHECKPOINT";
    const otherColSubIds = postCol.otherColSubIds;

    const rubricCheck = resolveAndValidateTargetRubric(effectiveLessonKind);
    if (!rubricCheck.ok) {
      return NextResponse.json(
        { success: false, error: rubricCheck.error },
        { status: 400 }
      );
    }
    const rubric = rubricCheck.rubric;

    const isQueueStopped = () =>
      Boolean(
        taskQueue &&
          typeof (taskQueue as any).getStatus === "function" &&
          (taskQueue as any).getStatus()?.isStopped
      );

    if (isQueueStopped()) {
      return NextResponse.json(
        {
          success: false,
          stopped: true,
          error: "TASK_CANCELLED: Hàng đợi đang ở trạng thái Dừng khẩn cấp (Stop Bot).",
          data: {
            downloadResult,
            gradeResults: [],
            rubricUsed: rubric,
          },
        },
        { status: 409 }
      );
    }

    // 4. Build candidate list from SQLite homework_submissions for (classId, sessionId)
    const dbRecords = homeworkSubmissionRepo.findBySession(classId, sessionId);
    const dbStudents = studentRepo.findByClass(classId, false);
    const studentMap = new Map(dbStudents.map((s) => [s.studentId, s]));

    const downloadedSubIds =
      !skipDownload && downloadResult
        ? new Set(
            (downloadResult.items || [])
              .filter((item) => item.success && item.submissionId)
              .map((item) => item.submissionId)
          )
        : null;

    const targetRecords = dbRecords.filter((r) => {
      if (otherColSubIds.has(r.submissionId)) return false;
      if (submissionId && r.submissionId !== submissionId) return false;
      if (studentId && r.studentId !== studentId) return false;
      if (
        !studentId &&
        !submissionId &&
        (r.status === "APPROVED" ||
          r.status === "VERIFIED" ||
          r.status === "PENDING_VERIFICATION")
      ) {
        return false;
      }
      if (downloadedSubIds && !downloadedSubIds.has(r.submissionId)) return false;
      return true;
    });

    const candidates: HomeworkGradeCandidateInput[] = targetRecords.map((rec) => {
      const st = studentMap.get(rec.studentId);
      return {
        classId,
        classCode,
        sessionId,
        studentId: rec.studentId,
        fullName: st?.fullName || rec.studentId,
        submissionId: rec.submissionId,
        originalFileName: rec.originalFileName,
        localFilePath: rec.localFilePath,
      };
    });

    const syllabusLesson = findLessonInSyllabus(classCode, sessionNumber);
    const dbSessions = classSessionRepo.findByClass(classId);
    const matchedDbSession = dbSessions.find((s) => s.sessionId === sessionId);

    const gradeResults: HomeworkGradeItemResult[] =
      candidates.length > 0
        ? await HomeworkAiGrader.gradeBatchSubmissions(candidates, rubric, {
            sessionTopic:
              matchedDbSession?.topic || syllabusLesson?.topic || rubric.assignmentTitle,
            learnedConcepts: syllabusLesson?.keyKnowledge,
            isCheckpoint: isCheckpointColumn,
            gradingMode,
            shouldStop: isQueueStopped,
          })
        : [];

    if (isQueueStopped()) {
      return NextResponse.json(
        {
          success: false,
          stopped: true,
          error:
            "TASK_CANCELLED: Đã dừng lượt chấm bài AI theo lệnh Dừng khẩn cấp (Stop Bot).",
          data: {
            downloadResult,
            gradeResults,
            rubricUsed: rubric,
          },
        },
        { status: 409 }
      );
    }

    return NextResponse.json({
      success: true,
      data: {
        downloadResult,
        gradeResults,
        rubricUsed: rubric,
        gradingMode,
      },
    });
  } catch (err: any) {
    if (err instanceof ConfigFileCorruptError) {
      return NextResponse.json(
        {
          success: false,
          code: "CONFIG_FILE_CORRUPT",
          fileName: err.fileName,
          error: sanitizeErrorMessage(err),
        },
        { status: 500 }
      );
    }
    return NextResponse.json(
      { success: false, error: sanitizeErrorMessage(err) },
      { status: 500 }
    );
  }
}
