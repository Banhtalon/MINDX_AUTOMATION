import { NextResponse } from "next/server";
import {
  assertClassHasSpckSession,
  studentRepo,
} from "@/lib/db/sqlite";
import { SpckUploader } from "@/lib/playwright/spck-uploader";
import { validateLocalRequest } from "@/lib/security/local-guard";
import { buildEnrichedClassSpckRecords } from "@/lib/spck/spck-list-helpers";
import { sanitizeErrorMessage } from "@/lib/security/secret-redactor";

export async function POST(req: Request) {
  const guard = validateLocalRequest(req);
  if (guard) return guard;

  try {
    const body = await req.json();
    const classId = String(body?.classId || "").trim().toUpperCase();
    const hasExplicitStudentIds = body?.studentIds !== undefined;
    const hasExplicitStudentId = body?.studentId !== undefined;
    let studentIds: string[] | undefined;

    if (hasExplicitStudentIds) {
      if (!Array.isArray(body.studentIds)) {
        return NextResponse.json(
          {
            success: false,
            error: "Tham số danh sách học viên (studentIds) không hợp lệ (phải là mảng).",
          },
          { status: 400 }
        );
      }
      const cleanedIds: string[] = Array.from(
        new Set<string>(
          body.studentIds.map((id: unknown) => String(id ?? "").trim()).filter(Boolean)
        )
      );
      if (cleanedIds.length === 0) {
        return NextResponse.json(
          {
            success: false,
            error:
              "Danh sách học viên được chọn đang trống (0 học viên hợp lệ). Hệ thống đã chặn thao tác trên toàn buổi học.",
          },
          { status: 400 }
        );
      }
      studentIds = cleanedIds;
    } else if (hasExplicitStudentId) {
      const cleanedSingleId = String(body.studentId ?? "").trim();
      if (!cleanedSingleId) {
        return NextResponse.json(
          {
            success: false,
            error:
              "Mã học viên (studentId) đang trống. Hệ thống đã chặn thao tác trên toàn buổi học.",
          },
          { status: 400 }
        );
      }
      studentIds = [cleanedSingleId];
    }

    if (!classId) {
      return NextResponse.json(
        {
          success: false,
          error: "Thiếu mã lớp (classId) khi thực hiện Upload SPCK lên LMS.",
        },
        { status: 400 }
      );
    }

    let sessionNumber: 12 | 13 | 14;
    try {
      const stageInfo = assertClassHasSpckSession(classId, body?.sessionNumber);
      sessionNumber = stageInfo.sessionNumber;
    } catch (sessionErr) {
      return NextResponse.json(
        {
          success: false,
          error:
            sanitizeErrorMessage(sessionErr instanceof Error ? sessionErr : "Buổi nộp SPCK không hợp lệ hoặc chưa được chọn."),
        },
        { status: 400 }
      );
    }

    if (studentIds && studentIds.length > 0) {
      for (const sid of studentIds) {
        const stu = studentRepo.findOne(sid, classId);
        if (!stu) {
          return NextResponse.json(
            {
              success: false,
              error: `Học viên '${sid}' không thuộc lớp '${classId}'. Hệ thống đã chặn thao tác nộp bài.`,
            },
            { status: 400 }
          );
        }
      }
    }

    if (String(body?.action || "").toLowerCase() === "clear") {
      const clearResult = await SpckUploader.clearSessionSpck({
        classId,
        sessionNumber,
        studentIds,
      });
      const failedItems: Array<{ status?: string; errorMessage?: string }> = Array.isArray(
        clearResult?.results
      )
        ? clearResult.results.filter((r: any) => r?.status === "FAILED")
        : [];
      const clearSuccess = !Boolean(clearResult?.aborted) && failedItems.length === 0;
      const clearError = clearSuccess
        ? undefined
        : String(
            clearResult?.abortedReason ||
              failedItems[0]?.errorMessage ||
              "Không thể xóa SPCK trên LMS cho toàn bộ học viên đã chọn."
          );
      return NextResponse.json({
        success: clearSuccess,
        ...(clearError ? { error: clearError } : {}),
        clearResult,
        records: buildEnrichedClassSpckRecords(classId, sessionNumber),
      });
    }

    const uploadResult = await SpckUploader.uploadApprovedSpck({
      classId,
      sessionNumber,
      studentIds,
    });

    const updatedRecords = buildEnrichedClassSpckRecords(classId, sessionNumber);
    const failedUploadItems: Array<{ status?: string; errorMessage?: string }> = Array.isArray(
      uploadResult?.results
    )
      ? uploadResult.results.filter((r: any) => r?.status === "FAILED")
      : [];
    const uploadSuccess =
      Number(uploadResult?.failedCount || 0) === 0 && failedUploadItems.length === 0;
    const uploadError = uploadSuccess
      ? undefined
      : String(
          failedUploadItems[0]?.errorMessage ||
            "Không thể nộp SPCK lên LMS cho toàn bộ học viên đã chọn."
        );

    return NextResponse.json({
      success: uploadSuccess,
      ...(uploadError ? { error: uploadError } : {}),
      uploadResult,
      records: updatedRecords,
    });
  } catch (err) {
    const message = sanitizeErrorMessage(err);
    const isClientErr =
      message.includes("Buổi nộp SPCK") ||
      message.includes("không tồn tại trong danh sách buổi học") ||
      message.includes("không thuộc lớp");
    return NextResponse.json(
      {
        success: false,
        error: message,
      },
      { status: isClientErr ? 400 : 500 }
    );
  }
}
