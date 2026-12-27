import { NextResponse } from "next/server";
import {
  requestStopAdminEmailBatch,
  resolveAdminEmailCenterCode,
  sendBatchTeacherReminderEmails,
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

  // Support explicit mid-batch operator stop action (`{ action: "STOP", batchUuid }`)
  if (
    typeof body.action === "string" &&
    body.action.trim().toUpperCase() === "STOP"
  ) {
    if (
      typeof body.batchUuid !== "string" ||
      !body.batchUuid.trim() ||
      body.batchUuid.trim().length > 128
    ) {
      return NextResponse.json(
        {
          success: false,
          code: "MISSING_BATCH_UUID",
          errorCode: "MISSING_BATCH_UUID",
          error: "Thiếu hoặc sai định dạng batchUuid để dừng đợt gửi hàng loạt.",
        },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }
    const cleanBatchUuid = body.batchUuid.trim();
    requestStopAdminEmailBatch(cleanBatchUuid);
    return NextResponse.json(
      {
        success: true,
        stopped: true,
        batchUuid: cleanBatchUuid,
      },
      { status: 200, headers: NO_STORE_HEADERS }
    );
  }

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

  if (typeof body.previewToken !== "string" || !body.previewToken.trim()) {
    return NextResponse.json(
      {
        success: false,
        code: "PREVIEW_TOKEN_INVALID",
        errorCode: "PREVIEW_TOKEN_INVALID",
        error: "Thiếu mã xác nhận bản xem trước hàng loạt (previewToken).",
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
        error: "Thiếu mã đối chiếu nội dung hàng loạt (expectedPreviewDigest).",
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
        error: "Cần xác nhận xem trước (confirmSend=true) trước khi gửi hàng loạt.",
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
          error: "mode cho gửi hàng loạt chỉ hỗ trợ 'official' hoặc 'dry_run'.",
        },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }
    mode = body.mode;
  }

  let callerBatchUuid: string | undefined;
  if (body.batchUuid !== undefined && body.batchUuid !== null) {
    if (typeof body.batchUuid !== "string" || body.batchUuid.trim().length > 128) {
      return NextResponse.json(
        {
          success: false,
          code: "INVALID_BATCH_UUID",
          errorCode: "INVALID_BATCH_UUID",
          error: "batchUuid phải là chuỗi hợp lệ (tối đa 128 ký tự).",
        },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }
    if (body.batchUuid.trim()) {
      callerBatchUuid = body.batchUuid.trim();
    }
  }

  try {
    const centerCode = resolveAdminEmailCenterCode(body.centerCode);
    const result = await sendBatchTeacherReminderEmails({
      centerCode,
      teacherKeys: body.teacherKeys,
      previewToken: body.previewToken.trim(),
      expectedPreviewDigest: body.expectedPreviewDigest.trim(),
      confirmSend: true,
      confirmDuplicate: body.confirmDuplicate === true,
      mode,
      batchUuid: callerBatchUuid,
      abortSignal: req.signal,
    });

    return NextResponse.json(
      {
        success: result.success,
        result,
        ...(result.errorCode
          ? { code: result.errorCode, errorCode: result.errorCode }
          : {}),
        ...(result.errorMessage ? { error: result.errorMessage } : {}),
      },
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
