import { NextResponse } from "next/server";
import {
  buildBatchTeacherEmailPreview,
  resolveAdminEmailCenterCode,
  toAdminEmailErrorResponsePayload,
} from "@/lib/admin-center/admin-email-service";
import type { AdminEmailMode } from "@/lib/admin-center/admin-types";
import {
  parseJsonPlainObjectBody,
  validateLocalRequest,
} from "@/lib/security/local-guard";

export const dynamic = "force-dynamic";

const NO_STORE_HEADERS = { "Cache-Control": "no-store" };

export async function POST(req: Request) {
  const denied = validateLocalRequest(req);
  if (denied) return denied;

  const parsed = await parseJsonPlainObjectBody(req);
  if (!parsed.ok) return parsed.response;
  const body = parsed.body;

  if (
    body.recipientEmails !== undefined ||
    body.recipients !== undefined ||
    body.to !== undefined
  ) {
    return NextResponse.json(
      {
        success: false,
        code: "CLIENT_RECIPIENT_EMAIL_FORBIDDEN",
        errorCode: "CLIENT_RECIPIENT_EMAIL_FORBIDDEN",
        error:
          "Không chấp nhận địa chỉ email giáo viên từ client — hệ thống chỉ tra cứu email công việc đã xác minh từ danh bạ MindX LMS.",
      },
      { status: 400, headers: NO_STORE_HEADERS }
    );
  }

  let teacherKeys: string[] | undefined;
  if (body.teacherKeys !== undefined && body.teacherKeys !== null) {
    if (
      !Array.isArray(body.teacherKeys) ||
      !body.teacherKeys.every((item) => typeof item === "string")
    ) {
      return NextResponse.json(
        {
          success: false,
          code: "INVALID_TEACHER_SELECTION",
          errorCode: "INVALID_TEACHER_SELECTION",
          error: "teacherKeys phải là mảng chuỗi hợp lệ.",
        },
        { status: 422, headers: NO_STORE_HEADERS }
      );
    }
    teacherKeys = body.teacherKeys;
  }

  if (
    body.snapshotId !== undefined &&
    body.snapshotId !== null &&
    typeof body.snapshotId !== "string"
  ) {
    return NextResponse.json(
      {
        success: false,
        code: "INVALID_SNAPSHOT_ID",
        errorCode: "INVALID_SNAPSHOT_ID",
        error: "snapshotId phải là chuỗi hợp lệ.",
      },
      { status: 400, headers: NO_STORE_HEADERS }
    );
  }

  let mode: AdminEmailMode = "official";
  if (body.mode !== undefined && body.mode !== null) {
    if (body.mode !== "official" && body.mode !== "dry_run") {
      return NextResponse.json(
        {
          success: false,
          code: "INVALID_EMAIL_MODE",
          errorCode: "INVALID_EMAIL_MODE",
          error: "mode cho gửi hàng loạt chỉ hỗ trợ 'official' hoặc 'dry_run'.",
        },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }
    mode = body.mode;
  }

  try {
    const centerCode = resolveAdminEmailCenterCode(body.centerCode);
    const preview = buildBatchTeacherEmailPreview({
      centerCode,
      teacherKeys,
      snapshotId:
        typeof body.snapshotId === "string" && body.snapshotId.trim()
          ? body.snapshotId.trim()
          : undefined,
      mode,
    });

    return NextResponse.json(
      { success: true, preview },
      { status: 200, headers: NO_STORE_HEADERS }
    );
  } catch (err) {
    const mapped = toAdminEmailErrorResponsePayload(err);
    return NextResponse.json(mapped.body, {
      status: mapped.status,
      headers: NO_STORE_HEADERS,
    });
  }
}
