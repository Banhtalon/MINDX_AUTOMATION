import { NextResponse } from "next/server";
import { validateLocalRequest } from "@/lib/security/local-guard";
import { taskQueue } from "@/lib/queue/task-queue";
import { CommentSaver } from "@/lib/playwright/save-comments";

export async function POST(req: Request) {
  const guard = validateLocalRequest(req);
  if (guard) return guard;

  try {
    const body = await req.json();
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return NextResponse.json(
        { success: false, error: "Dữ liệu yêu cầu không hợp lệ (cần đối tượng JSON)." },
        { status: 400 }
      );
    }

    const classId = typeof body.classId === "string" ? body.classId.trim() : "";
    const classCode = typeof body.classCode === "string" ? body.classCode.trim() : "";
    const sessionId = typeof body.sessionId === "string" ? body.sessionId.trim() : "";
    const { topic, keyKnowledge, homeworkBrief } = body;

    if (!classId || !classCode || !sessionId) {
      return NextResponse.json(
        { success: false, error: "Thiếu classId, classCode hoặc sessionId." },
        { status: 400 }
      );
    }

    const hasExplicitStudentId =
      Object.prototype.hasOwnProperty.call(body, "studentId") && body.studentId !== undefined;
    let studentId: string | undefined;
    if (hasExplicitStudentId) {
      if (typeof body.studentId !== "string" || body.studentId.trim().length === 0) {
        return NextResponse.json(
          {
            success: false,
            error:
              "Mã học viên (studentId) không hợp lệ hoặc bị rỗng. Vui lòng truyền mã học viên cụ thể hoặc bỏ hẳn trường studentId để lưu hàng loạt cả buổi.",
          },
          { status: 400 }
        );
      }
      studentId = body.studentId.trim();
    }

    const hasExplicitStudentIds =
      Object.prototype.hasOwnProperty.call(body, "studentIds") && body.studentIds !== undefined;
    let studentIds: string[] | undefined;
    if (hasExplicitStudentIds) {
      if (
        !Array.isArray(body.studentIds) ||
        body.studentIds.length === 0 ||
        body.studentIds.some(
          (id: unknown) => typeof id !== "string" || id.trim().length === 0
        )
      ) {
        return NextResponse.json(
          {
            success: false,
            error:
              "Danh sách mã học viên (studentIds) không hợp lệ hoặc đang rỗng. Đã chặn thao tác để tránh tự động mở rộng sang gửi cả buổi.",
          },
          { status: 400 }
        );
      }
      studentIds = Array.from(new Set(body.studentIds.map((id: string) => id.trim())));
    }

    if (/(?:_SESS_|_S|#|BUOI_|SESSION_)14$/i.test(sessionId)) {
      return NextResponse.json(
        {
          success: false,
          error:
            "Buổi 14 (Tổng kết cuối khóa, Điểm Demo & Thư từ MindX) có cấu trúc Học bạ riêng trên LMS và không dùng luồng nhận xét buổi học thường kỳ. Vui lòng chuyển sang Màn hình 3 — Sản phẩm cuối khóa (Tab SPCK — Buổi 14) để thực hiện.",
        },
        { status: 400 }
      );
    }

    const taskLabel = studentId
      ? `Lưu thử nhận xét học viên ${studentId} lên LMS`
      : studentIds
      ? `Lưu nhận xét ${studentIds.length} học viên đã chọn lớp ${classCode} lên LMS`
      : `Lưu hàng loạt nhận xét lớp ${classCode} lên LMS`;

    const result = await taskQueue.enqueue({
      id: `save_lms_${Date.now()}`,
      jobType: "SAVE_COMMENTS",
      description: taskLabel,
      classId,
      sessionId,
      studentId,
      execute: async () => {
        return CommentSaver.saveComments({
          classId,
          classCode,
          sessionId,
          ...(studentId !== undefined ? { studentId } : {}),
          ...(studentIds !== undefined ? { studentIds } : {}),
          topic: typeof topic === "string" ? topic : undefined,
          keyKnowledge: Array.isArray(keyKnowledge) ? keyKnowledge : undefined,
          homeworkBrief: typeof homeworkBrief === "string" ? homeworkBrief : undefined,
        });
      },
    });

    const failedCount = Number(result.failedCount || 0);
    const metaFailed = Boolean(result.metaFailed);
    const hasFailures = failedCount > 0 || metaFailed;
    const firstFailureError = hasFailures
      ? result.results?.find((r) => !r.success && r.error)?.error ||
        result.metaError ||
        `Lưu nhận xét lên LMS gặp ${failedCount} lỗi (đã xác thực ${result.verifiedCount}/${result.totalCandidates} học viên).`
      : undefined;

    return NextResponse.json({
      success: !hasFailures,
      ...(firstFailureError ? { error: firstFailureError } : {}),
      data: result,
    });
  } catch (err: any) {
    return NextResponse.json(
      { success: false, error: err instanceof Error ? err.message : String(err) },
      { status: 500 }
    );
  }
}
