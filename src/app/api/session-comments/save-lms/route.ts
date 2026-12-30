import { NextResponse } from "next/server";
import { validateLocalRequest } from "@/lib/security/local-guard";
import { taskQueue } from "@/lib/queue/task-queue";
import { CommentSaver } from "@/lib/playwright/save-comments";
import {
  detectUnverifiedSyllabusPayloadLeak,
  getClassSyllabusOverrides,
  getCoursesSyllabus,
} from "@/lib/db/json-config";
import type {
  CheckpointScoreConflictDetail,
  ConfirmOverwriteCheckpointSnapshot,
} from "@/lib/checkpoint/checkpoint-competency";
import { sanitizeErrorMessage } from "@/lib/security/secret-redactor";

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

    const hasExplicitConfirmIds =
      Object.prototype.hasOwnProperty.call(body, "confirmOverwriteCheckpointStudentIds") &&
      body.confirmOverwriteCheckpointStudentIds !== undefined;
    let confirmOverwriteCheckpointStudentIds: string[] | undefined;
    if (hasExplicitConfirmIds) {
      if (
        !Array.isArray(body.confirmOverwriteCheckpointStudentIds) ||
        body.confirmOverwriteCheckpointStudentIds.length === 0 ||
        body.confirmOverwriteCheckpointStudentIds.some(
          (id: unknown) => typeof id !== "string" || id.trim().length === 0
        )
      ) {
        return NextResponse.json(
          {
            success: false,
            error:
              "Danh sách xác nhận ghi đè điểm Checkpoint (confirmOverwriteCheckpointStudentIds) không hợp lệ hoặc đang rỗng.",
          },
          { status: 400 }
        );
      }
      confirmOverwriteCheckpointStudentIds = Array.from(
        new Set(body.confirmOverwriteCheckpointStudentIds.map((id: string) => id.trim()))
      );
    }

    const hasExplicitConfirmSnapshots =
      Object.prototype.hasOwnProperty.call(body, "confirmOverwriteCheckpointSnapshots") &&
      body.confirmOverwriteCheckpointSnapshots !== undefined;
    let confirmOverwriteCheckpointSnapshots:
      | Record<string, ConfirmOverwriteCheckpointSnapshot>
      | undefined;
    if (hasExplicitConfirmSnapshots) {
      if (!confirmOverwriteCheckpointStudentIds) {
        return NextResponse.json(
          {
            success: false,
            error:
              "Không được truyền confirmOverwriteCheckpointSnapshots khi thiếu confirmOverwriteCheckpointStudentIds.",
          },
          { status: 400 }
        );
      }
      const rawMap = body.confirmOverwriteCheckpointSnapshots;
      if (!rawMap || typeof rawMap !== "object" || Array.isArray(rawMap)) {
        return NextResponse.json(
          {
            success: false,
            error:
              "Bản chụp điểm xác nhận ghi đè (confirmOverwriteCheckpointSnapshots) phải là đối tượng JSON hợp lệ.",
          },
          { status: 400 }
        );
      }
      const entries = Object.entries(rawMap);
      if (entries.length === 0) {
        return NextResponse.json(
          {
            success: false,
            error:
              "Bản chụp điểm xác nhận ghi đè (confirmOverwriteCheckpointSnapshots) không được để rỗng.",
          },
          { status: 400 }
        );
      }
      const parsedMap: Record<string, ConfirmOverwriteCheckpointSnapshot> = {};
      const isValidNullableScore5 = (v: unknown): v is number | null =>
        v === null || (typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 5);
      const isValidRequiredScore5 = (v: unknown): v is number =>
        typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 5;
      for (const [rawKey, rawVal] of entries) {
        const cleanKey = rawKey.trim();
        if (
          !cleanKey ||
          !rawVal ||
          typeof rawVal !== "object" ||
          Array.isArray(rawVal)
        ) {
          return NextResponse.json(
            {
              success: false,
              error: `Bản chụp điểm xác nhận ghi đè của học viên '${rawKey}' không hợp lệ.`,
            },
            { status: 400 }
          );
        }
        const snap = rawVal as Record<string, unknown>;
        if (
          !isValidNullableScore5(snap.liveTheoryScore) ||
          !isValidNullableScore5(snap.livePracticeScore) ||
          !isValidRequiredScore5(snap.localTheoryScore) ||
          !isValidRequiredScore5(snap.localPracticeScore)
        ) {
          return NextResponse.json(
            {
              success: false,
              error: `Điểm trong bản chụp xác nhận ghi đè của học viên '${cleanKey}' phải nằm trong thang 0..5 hợp lệ (localTheoryScore và localPracticeScore bắt buộc là số).`,
            },
            { status: 400 }
          );
        }
        parsedMap[cleanKey] = {
          liveTheoryScore: snap.liveTheoryScore,
          livePracticeScore: snap.livePracticeScore,
          localTheoryScore: snap.localTheoryScore,
          localPracticeScore: snap.localPracticeScore,
        };
      }
      confirmOverwriteCheckpointSnapshots = parsedMap;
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

    // Fail-closed guard: NEVER push unverified PENDING_VERIFICATION syllabus content to LMS slot Summary/Homework
    const hasOutgoingSlotMeta =
      (typeof topic === "string" && topic.trim().length > 0) ||
      (Array.isArray(keyKnowledge) && keyKnowledge.some((k: unknown) => String(k || "").trim().length > 0)) ||
      (typeof homeworkBrief === "string" && homeworkBrief.trim().length > 0);
    if (hasOutgoingSlotMeta) {
      const sessNumMatch = sessionId.match(/(?:_SESS_|_S|#|BUOI_|SESSION_)0*(\d+)$/i);
      const parsedSessNum = sessNumMatch ? parseInt(sessNumMatch[1], 10) : 0;
      if (parsedSessNum > 0) {
        const syllabusList =
          typeof getCoursesSyllabus === "function" ? getCoursesSyllabus() : [];
        const classOverrides =
          typeof getClassSyllabusOverrides === "function" ? getClassSyllabusOverrides() : {};
        const leakCheck = detectUnverifiedSyllabusPayloadLeak({
          classCode,
          sessionNumber: parsedSessNum,
          topic: typeof topic === "string" ? topic : undefined,
          keyKnowledge: Array.isArray(keyKnowledge)
            ? keyKnowledge.map((k: unknown) => String(k || ""))
            : undefined,
          homeworkBrief: typeof homeworkBrief === "string" ? homeworkBrief : undefined,
          syllabusList,
          classOverrides,
        });
        if (leakCheck.blocked) {
          return NextResponse.json(
            {
              success: false,
              code: "UNVERIFIED_SYLLABUS_CONTENT_BLOCKED",
              matchedFields: leakCheck.matchedFields,
              error: leakCheck.reason,
            },
            { status: 400 }
          );
        }
      }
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
          ...(confirmOverwriteCheckpointStudentIds !== undefined
            ? { confirmOverwriteCheckpointStudentIds }
            : {}),
          ...(confirmOverwriteCheckpointSnapshots !== undefined
            ? { confirmOverwriteCheckpointSnapshots }
            : {}),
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
    const checkpointScoreConflicts =
      Array.isArray(result.checkpointScoreConflicts) && result.checkpointScoreConflicts.length > 0
        ? result.checkpointScoreConflicts
        : (result.results || [])
            .map((r) => r.checkpointScoreConflict)
            .filter((c): c is CheckpointScoreConflictDetail => Boolean(c));

    return NextResponse.json({
      success: !hasFailures,
      ...(firstFailureError ? { error: firstFailureError } : {}),
      ...(checkpointScoreConflicts.length > 0 ? { checkpointScoreConflicts } : {}),
      data: result,
    });
  } catch (err: any) {
    return NextResponse.json(
      { success: false, error: sanitizeErrorMessage(err) },
      { status: 500 }
    );
  }
}
