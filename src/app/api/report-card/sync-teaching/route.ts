import { NextRequest, NextResponse } from "next/server";
import {
  getSubstituteClassMeta,
  isClassOwnershipUnverifiedForActiveAccount,
} from "@/lib/classes/substitute-classes";
import { parseStrictPositiveIntInput } from "@/lib/playwright/teaching-project-service";
import { TeachingReportCardSyncService } from "@/lib/playwright/teaching-report-card-sync";
import { validateLocalRequest } from "@/lib/security/local-guard";
import { sanitizeErrorMessage } from "@/lib/security/secret-redactor";

export async function POST(request: NextRequest) {
  const guardError = validateLocalRequest(request);
  if (guardError) return guardError;

  let body: Record<string, any>;
  try {
    const parsed = await request.json();
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return NextResponse.json(
        {
          success: false,
          error: "Dữ liệu gửi lên phải là một đối tượng JSON hợp lệ.",
        },
        { status: 400 }
      );
    }
    body = parsed as Record<string, any>;
  } catch {
    return NextResponse.json(
      {
        success: false,
        error: "Cú pháp JSON trong yêu cầu không hợp lệ.",
      },
      { status: 400 }
    );
  }

  try {
    const rawClassId =
      body?.classId !== undefined && body?.classId !== null
        ? String(body.classId).trim().toUpperCase()
        : "";
    const rawClassCode =
      body?.classCode !== undefined && body?.classCode !== null
        ? String(body.classCode).trim().toUpperCase()
        : "";

    if (rawClassId && rawClassCode && rawClassId !== rawClassCode) {
      return NextResponse.json(
        {
          success: false,
          error: `Mã lớp classId (${rawClassId}) và classCode (${rawClassCode}) không đồng nhất.`,
        },
        { status: 400 }
      );
    }

    const classId = rawClassId || rawClassCode;
    if (!classId) {
      return NextResponse.json(
        { success: false, error: "Thiếu mã lớp (classId / classCode)." },
        { status: 400 }
      );
    }

    const expectedVersion = parseStrictPositiveIntInput(body?.expectedVersion);
    if (expectedVersion === null) {
      return NextResponse.json(
        {
          success: false,
          error: "Thiếu phiên bản bản nháp hợp lệ (expectedVersion).",
        },
        { status: 400 }
      );
    }

    const substituteMeta = getSubstituteClassMeta(classId);
    if (substituteMeta?.isSubstitute || substituteMeta?.isTransferredOut) {
      return NextResponse.json(
        {
          success: false,
          classId,
          classCode: rawClassCode || classId,
          error: substituteMeta?.isTransferredOut
            ? `Lớp ${classId} đã chuyển giao sang giáo viên khác — khóa đồng bộ Phiếu điểm lên Teaching để tránh ghi đè dữ liệu của giáo viên mới.`
            : "Lớp dạy thay chỉ thực hiện trên MindX LMS — chặn ghi đè Phiếu điểm Teaching của giáo viên chính.",
        },
        { status: 403 }
      );
    }

    const ownershipCheck = isClassOwnershipUnverifiedForActiveAccount(classId);
    if (ownershipCheck.unverified) {
      return NextResponse.json(
        {
          success: false,
          code: ownershipCheck.reason,
          classId,
          classCode: rawClassCode || classId,
          error:
            ownershipCheck.guidance ||
            `Tài khoản hiện tại chưa được xác minh quyền phụ trách lớp ${classId} từ MindX LMS — khóa đồng bộ Phiếu điểm lên Teaching để tránh ghi đè dữ liệu của giáo viên khác.`,
        },
        { status: 403 }
      );
    }

    const syncRes = await TeachingReportCardSyncService.syncReportCardToTeaching(
      classId,
      {
        classCode: rawClassCode || classId,
        expectedVersion,
      }
    );

    if (!syncRes.success) {
      const status =
        syncRes.statusCode || (syncRes.conflict ? 409 : 400);
      return NextResponse.json(
        {
          success: false,
          ...(syncRes.code ? { code: syncRes.code } : {}),
          conflict: syncRes.conflict,
          ...(syncRes.stale ? { stale: true } : {}),
          ...(syncRes.staleness ? { staleness: syncRes.staleness } : {}),
          currentVersion: syncRes.currentVersion,
          classId: syncRes.classId,
          classCode: syncRes.classCode,
          error: syncRes.error,
          record: syncRes.record,
          reportCard: syncRes.reportCard,
        },
        { status }
      );
    }

    return NextResponse.json({
      success: true,
      classId: syncRes.classId,
      classCode: syncRes.classCode,
      syncedScoreCount: syncRes.syncedScoreCount,
      declaredExerciseCount: syncRes.declaredExerciseCount,
      matchedStudentCount: syncRes.matchedStudentCount,
      skippedStudentCount: syncRes.skippedStudentCount,
      skippedStudents: syncRes.skippedStudents,
      ...(syncRes.warning ? { warning: syncRes.warning } : {}),
      record: syncRes.record,
      reportCard: syncRes.reportCard,
    });
  } catch (err: any) {
    return NextResponse.json(
      {
        success: false,
        error: sanitizeErrorMessage(err),
      },
      { status: 500 }
    );
  }
}
