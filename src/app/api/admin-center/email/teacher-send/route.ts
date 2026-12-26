import { NextResponse } from "next/server";
import {
  resolveAdminEmailCenterCode,
  sendTeacherReminderEmail,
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
    body.recipientEmail !== undefined ||
    body.to !== undefined ||
    body.email !== undefined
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

  if (typeof body.teacherKey !== "string" || !body.teacherKey.trim()) {
    return NextResponse.json(
      {
        success: false,
        code: "MISSING_TEACHER_KEY",
        errorCode: "MISSING_TEACHER_KEY",
        error: "Thiếu teacherKey (mã giáo viên) hợp lệ.",
      },
      { status: 400, headers: NO_STORE_HEADERS }
    );
  }

  if (typeof body.previewToken !== "string" || !body.previewToken.trim()) {
    return NextResponse.json(
      {
        success: false,
        code: "PREVIEW_TOKEN_INVALID",
        errorCode: "PREVIEW_TOKEN_INVALID",
        error: "Thiếu mã xác nhận bản xem trước (previewToken).",
      },
      { status: 400, headers: NO_STORE_HEADERS }
    );
  }

  if (
    typeof body.expectedPreviewDigest !== "string" ||
    !body.expectedPreviewDigest.trim()
  ) {
    return NextResponse.json(
      {
        success: false,
        code: "PREVIEW_TOKEN_INVALID",
        errorCode: "PREVIEW_TOKEN_INVALID",
        error: "Thiếu mã đối chiếu nội dung (expectedPreviewDigest).",
      },
      { status: 400, headers: NO_STORE_HEADERS }
    );
  }

  if (body.confirmSend !== true) {
    return NextResponse.json(
      {
        success: false,
        code: "EMAIL_CONFIRMATION_REQUIRED",
        errorCode: "EMAIL_CONFIRMATION_REQUIRED",
        error: "Cần xác nhận xem trước (confirmSend=true) trước khi gửi email.",
      },
      { status: 400, headers: NO_STORE_HEADERS }
    );
  }

  if (
    body.confirmDuplicate !== undefined &&
    typeof body.confirmDuplicate !== "boolean"
  ) {
    return NextResponse.json(
      {
        success: false,
        code: "INVALID_CONFIRM_DUPLICATE",
        errorCode: "INVALID_CONFIRM_DUPLICATE",
        error: "confirmDuplicate phải là giá trị boolean.",
      },
      { status: 400, headers: NO_STORE_HEADERS }
    );
  }

  let mode: AdminEmailMode | undefined;
  if (body.mode !== undefined && body.mode !== null) {
    if (body.mode !== "official" && body.mode !== "dry_run") {
      return NextResponse.json(
        {
          success: false,
          code: "INVALID_EMAIL_MODE",
          errorCode: "INVALID_EMAIL_MODE",
          error: "mode cho nhắc giáo viên chỉ hỗ trợ 'official' hoặc 'dry_run'.",
        },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }
    mode = body.mode;
  }

  try {
    const centerCode = resolveAdminEmailCenterCode(body.centerCode);
    const result = await sendTeacherReminderEmail({
      centerCode,
      teacherKey: body.teacherKey.trim(),
      previewToken: body.previewToken.trim(),
      expectedPreviewDigest: body.expectedPreviewDigest.trim(),
      confirmSend: true,
      confirmDuplicate: body.confirmDuplicate === true,
      mode,
    });

    const httpStatus =
      result.deliveryStatus === "SENT_SMTP" || result.deliveryStatus === "DRY_RUN"
        ? 200
        : result.deliveryStatus === "PARTIAL"
        ? 207
        : 502;

    return NextResponse.json(
      {
        success: result.success,
        result,
        ...(result.errorCode
          ? { code: result.errorCode, errorCode: result.errorCode }
          : {}),
        ...(result.errorMessage ? { error: result.errorMessage } : {}),
      },
      { status: httpStatus, headers: NO_STORE_HEADERS }
    );
  } catch (err) {
    const mapped = toAdminEmailErrorResponsePayload(err);
    return NextResponse.json(mapped.body, {
      status: mapped.status,
      headers: NO_STORE_HEADERS,
    });
  }
}
