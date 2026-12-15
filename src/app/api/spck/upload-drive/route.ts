import { NextResponse } from "next/server";
import { type SpckSessionNumber } from "@/lib/db/sqlite";
import {
  DEFAULT_SPCK_DRIVE_FOLDER_URL,
  SpckDriveUploader,
} from "@/lib/playwright/spck-drive-uploader";
import { validateLocalRequest } from "@/lib/security/local-guard";
import { buildEnrichedClassSpckRecords } from "@/lib/spck/spck-list-helpers";

export async function POST(req: Request) {
  const guard = validateLocalRequest(req);
  if (guard) return guard;

  try {
    const body = await req.json();
    const classId = String(body?.classId || "").trim().toUpperCase();
    const driveFolderUrl =
      String(body?.driveFolderUrl || "").trim() || DEFAULT_SPCK_DRIVE_FOLDER_URL;
    const rawSession = Number(body?.sessionNumber);
    const activeSessionNumber: SpckSessionNumber | undefined =
      rawSession === 12 || rawSession === 13 || rawSession === 14
        ? (rawSession as SpckSessionNumber)
        : undefined;

    // I17: Distinguish omitted studentIds (explicit whole-class upload) from an explicitly
    // passed empty/whitespace/non-array `studentIds` or empty `studentId` (fail closed HTTP 400).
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
              "Danh sách học viên được chọn đang trống (0 học viên hợp lệ). Hệ thống đã chặn tải Google Drive lên toàn lớp.",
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
              "Mã học viên (studentId) đang trống. Hệ thống đã chặn tải Google Drive lên toàn lớp.",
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
          error: "Thiếu mã lớp (classId) khi thực hiện tải SPCK lên Google Drive.",
        },
        { status: 400 }
      );
    }

    const uploadMode = body?.uploadMode === "tree" ? "tree" : "zip_bundle";
    const syncActiveSession =
      body?.syncActiveSession !== undefined
        ? body.syncActiveSession === true
        : body?.syncAllUnverifiedSessions === true;

    // I11: Never fan out `syncActiveSession` into cross-session `syncAllUnverifiedSessions`
    // or call `syncLatestSharedResourcesToSessionDraft` (which copies shared `localFolderPath`
    // and `attachmentsJson` across sessions). `SpckDriveUploader` updates ONLY the target session's
    // `relatedLinksJson` when `syncActiveSession` is true, preserving all other sessions 100%.
    const driveResult = await SpckDriveUploader.uploadClassSpckToGoogleDrive({
      classId,
      driveFolderUrl,
      studentIds,
      uploadMode,
      sessionNumber: activeSessionNumber,
      syncActiveSession,
      forceReupload: body?.forceReupload === true,
    });

    const updatedRecords = buildEnrichedClassSpckRecords(classId, activeSessionNumber);

    return NextResponse.json({
      success: true,
      driveResult,
      records: updatedRecords,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const isClientError =
      message.includes("được miễn") ||
      message.includes("Thiếu mã lớp") ||
      message.includes("không hợp lệ") ||
      message.includes("chưa khớp với thư mục khóa học") ||
      message.includes("Wrong Class Drive Folder") ||
      message.includes("thuộc hoặc chứa mã lớp khác") ||
      message.includes("Ambiguous Drive Folder");
    return NextResponse.json(
      {
        success: false,
        error: message,
      },
      { status: isClientError ? 400 : 500 }
    );
  }
}
