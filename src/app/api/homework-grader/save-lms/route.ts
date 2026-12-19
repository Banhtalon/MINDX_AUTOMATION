import { NextResponse } from "next/server";
import { validateLocalRequest } from "@/lib/security/local-guard";
import { taskQueue } from "@/lib/queue/task-queue";
import { HomeworkGradeWorker } from "@/lib/playwright/grade-worker";
import { ScoreScraper } from "@/lib/playwright/scrape-scores";
import { isRoboticsClassCode } from "@/lib/db/sqlite";
import { sanitizeErrorMessage } from "@/lib/security/secret-redactor";

export async function POST(req: Request) {
  const guard = validateLocalRequest(req);
  if (guard) return guard;

  try {
    const body = await req.json();
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return NextResponse.json(
        {
          success: false,
          error: "Dữ liệu yêu cầu không hợp lệ (cần đối tượng JSON).",
        },
        { status: 400 }
      );
    }

    const classId = String(body.classId || "").trim().toUpperCase();
    const classCode = String(body.classCode || classId).trim().toUpperCase();
    const sessionId = String(body.sessionId || "").trim();
    const lessonId = body.lessonId ? String(body.lessonId).trim() : undefined;
    const rawKind = String(body.lessonKind || "").trim().toUpperCase();
    const lessonKind: "CHECKPOINT" | "HOMEWORK" | undefined =
      rawKind === "CHECKPOINT" || rawKind === "HOMEWORK" ? rawKind : undefined;

    const hasExplicitSubmissionId =
      Object.prototype.hasOwnProperty.call(body, "submissionId") && body.submissionId !== undefined;
    let submissionId: string | undefined;
    if (hasExplicitSubmissionId) {
      if (typeof body.submissionId !== "string" || body.submissionId.trim().length === 0) {
        return NextResponse.json(
          {
            success: false,
            error:
              "Mã bài nộp (submissionId) không hợp lệ hoặc bị rỗng. Vui lòng truyền mã bài nộp cụ thể hoặc bỏ hẳn trường submissionId để lưu hàng loạt.",
          },
          { status: 400 }
        );
      }
      submissionId = body.submissionId.trim();
    }

    const hasExplicitSubmissionIds =
      Object.prototype.hasOwnProperty.call(body, "submissionIds") &&
      body.submissionIds !== undefined;
    let submissionIds: string[] | undefined;
    if (hasExplicitSubmissionIds) {
      if (
        !Array.isArray(body.submissionIds) ||
        body.submissionIds.length === 0 ||
        body.submissionIds.some(
          (id: unknown) => typeof id !== "string" || id.trim().length === 0
        )
      ) {
        return NextResponse.json(
          {
            success: false,
            error:
              "Danh sách mã bài nộp (submissionIds) không hợp lệ hoặc đang rỗng. Đã chặn thao tác để tránh tự động mở rộng sang chấm hàng loạt.",
          },
          { status: 400 }
        );
      }
      submissionIds = Array.from(
        new Set(body.submissionIds.map((id: string) => id.trim()))
      );
    }

    const verifyOnly = Boolean(body.verifyOnly);

    if (!classId || !classCode || classId !== classCode || !sessionId) {
      return NextResponse.json(
        {
          success: false,
          error: "Thiếu hoặc xung đột mã định danh lớp (classId/classCode) và buổi học (sessionId).",
        },
        { status: 400 }
      );
    }

    if (isRoboticsClassCode(classCode)) {
      return NextResponse.json(
        {
          success: false,
          error:
            "Lớp Robotics kiểm tra trên giấy (không đẩy điểm qua Tab Chấm bài LMS). Giáo viên tự nhập điểm trực tiếp.",
        },
        { status: 400 }
      );
    }

    const result = await taskQueue.enqueue({
      id: `save_homework_grades_${classCode}_${sessionId}_${Date.now()}`,
      jobType: "GRADE_HOMEWORK",
      description: verifyOnly
        ? submissionId
          ? `Đối chiếu chỉ-đọc bài nộp ${submissionId} (${classCode}) trên LMS`
          : `Đối chiếu chỉ-đọc các bài chờ xác thực lớp ${classCode} (${sessionId}) trên LMS`
        : submissionId
        ? `Lưu điểm & nhận xét bài nộp ${submissionId} (${classCode}) lên LMS`
        : `Lưu hàng loạt điểm & nhận xét bài nộp lớp ${classCode} (${sessionId}) lên LMS`,
      classId,
      sessionId,
      execute: async () => {
        const gradeRes = await HomeworkGradeWorker.saveApprovedGrades({
          classId,
          classCode,
          sessionId,
          lessonId,
          lessonKind,
          ...(submissionId !== undefined ? { submissionId } : {}),
          ...(submissionIds !== undefined ? { submissionIds } : {}),
          verifyOnly,
        });
        if (gradeRes.verifiedCount > 0 && body.refreshScores !== false) {
          await ScoreScraper.scrapeClassScores(
            classCode,
            verifyOnly ? { apiOnly: true } : undefined
          ).catch(() => null);
        }
        return gradeRes;
      },
    });

    const firstFailedError =
      result.failedCount > 0
        ? result.results.find((r) => !r.success && r.error)?.error ||
          `Có ${result.failedCount} bài nộp lưu điểm lên LMS thất bại.`
        : undefined;

    return NextResponse.json({
      success: result.failedCount === 0,
      ...(firstFailedError ? { error: firstFailedError } : {}),
      data: result,
    });
  } catch (err: any) {
    return NextResponse.json(
      { success: false, error: sanitizeErrorMessage(err) },
      { status: 500 }
    );
  }
}
