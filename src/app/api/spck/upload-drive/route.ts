import { NextResponse } from "next/server";
import { type SpckSessionNumber } from "@/lib/db/sqlite";
import {
  DEFAULT_SPCK_DRIVE_FOLDER_URL,
  SpckDriveUploader,
} from "@/lib/playwright/spck-drive-uploader";
import { validateLocalRequest } from "@/lib/security/local-guard";
import { buildEnrichedClassSpckRecords } from "@/lib/spck/spck-list-helpers";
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
          error: "Dữ liệu yêu cầu tải Google Drive không hợp lệ.",
        },
        { status: 400 }
      );
    }

    const classId = String(body.classId || "").trim().toUpperCase();
    const driveFolderUrl =
      String(body.driveFolderUrl || "").trim() || DEFAULT_SPCK_DRIVE_FOLDER_URL;

    // J06: Distinguish omitted `sessionNumber` from explicitly passed invalid values
    // (e.g. 15, 0, null, "", "abc", [12]) and reject with HTTP 400 BEFORE creating any Drive job.
    const hasExplicitSessionNumber =
      Object.prototype.hasOwnProperty.call(body, "sessionNumber") &&
      body.sessionNumber !== undefined;
    let activeSessionNumber: SpckSessionNumber | undefined;
    if (hasExplicitSessionNumber) {
      const rawVal = (body as Record<string, unknown>).sessionNumber;
      const isValidNumericSession =
        (typeof rawVal === "number" && Number.isInteger(rawVal)) ||
        (typeof rawVal === "string" && /^\s*(?:12|13|14)\s*$/.test(rawVal));
      const parsedSession = isValidNumericSession ? Number(rawVal) : NaN;
      if (parsedSession !== 12 && parsedSession !== 13 && parsedSession !== 14) {
        return NextResponse.json(
          {
            success: false,
            error: `Số buổi học (sessionNumber) không hợp lệ: '${String(rawVal)}'. Chỉ chấp nhận Buổi 12, 13 hoặc 14.`,
          },
          { status: 400 }
        );
      }
      activeSessionNumber = parsedSession as SpckSessionNumber;
    }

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

    // v3.9.39 Owner policy (Item 03): Disable `uploadMode="tree"` completely BEFORE creating
    // any job or invoking `SpckDriveUploader`. Only `undefined`, `""`, or `"zip_bundle"` are allowed.
    const rawUploadMode = (body as Record<string, unknown>).uploadMode;
    if (
      rawUploadMode !== undefined &&
      rawUploadMode !== "" &&
      rawUploadMode !== "zip_bundle"
    ) {
      return NextResponse.json(
        {
          success: false,
          error:
            "Chế độ tải thư mục rời (uploadMode='tree') đã bị vô hiệu hóa để bảo vệ dữ liệu học viên và tách đúng từng buổi trên Google Drive. Vui lòng sử dụng chế độ gói ZIP chuẩn (zip_bundle).",
        },
        { status: 400 }
      );
    }

    const uploadMode = "zip_bundle" as const;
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
    const message = sanitizeErrorMessage(err);
    const isClientError =
      message.includes("được miễn") ||
      message.includes("Thiếu mã lớp") ||
      message.includes("không hợp lệ") ||
      message.includes("vô hiệu hóa") ||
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
