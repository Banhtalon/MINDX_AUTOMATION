import { NextResponse } from "next/server";
import {
  buildManagerReportEmailPreview,
  resolveAdminEmailCenterCode,
  toAdminEmailErrorResponsePayload,
} from "@/lib/admin-center/admin-email-service";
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

  const rawMode =
    typeof body.mode === "string" ? body.mode.trim().toLowerCase() : "";
  if (rawMode !== "trial" && rawMode !== "official") {
    return NextResponse.json(
      {
        success: false,
        code: "INVALID_RECIPIENT_MODE",
        errorCode: "INVALID_RECIPIENT_MODE",
        error:
          "mode cho Báo cáo Quản lý phải là 'trial' (thử nghiệm) hoặc 'official' (chính thức).",
      },
      { status: 422, headers: NO_STORE_HEADERS }
    );
  }

  let recipients: string[] | undefined;
  if (body.recipients !== undefined) {
    if (
      !Array.isArray(body.recipients) ||
      !body.recipients.every((item) => typeof item === "string")
    ) {
      return NextResponse.json(
        {
          success: false,
          code: "INVALID_EMAIL_RECIPIENTS",
          errorCode: "INVALID_EMAIL_RECIPIENTS",
          error: "recipients phải là mảng địa chỉ email chuỗi hợp lệ.",
        },
        { status: 422, headers: NO_STORE_HEADERS }
      );
    }
    recipients = body.recipients;
  }

  let recipientSha256List: string[] | undefined;
  if (body.recipientSha256List !== undefined) {
    if (
      !Array.isArray(body.recipientSha256List) ||
      !body.recipientSha256List.every((item) => typeof item === "string")
    ) {
      return NextResponse.json(
        {
          success: false,
          code: "INVALID_EMAIL_RECIPIENTS",
          errorCode: "INVALID_EMAIL_RECIPIENTS",
          error: "recipientSha256List phải là mảng chuỗi SHA-256 hợp lệ.",
        },
        { status: 422, headers: NO_STORE_HEADERS }
      );
    }
    recipientSha256List = body.recipientSha256List;
  }

  let recipientIndices: number[] | undefined;
  if (body.recipientIndices !== undefined) {
    if (
      !Array.isArray(body.recipientIndices) ||
      !body.recipientIndices.every(
        (item) => typeof item === "number" && Number.isInteger(item)
      )
    ) {
      return NextResponse.json(
        {
          success: false,
          code: "INVALID_EMAIL_RECIPIENTS",
          errorCode: "INVALID_EMAIL_RECIPIENTS",
          error: "recipientIndices phải là mảng số nguyên hợp lệ.",
        },
        { status: 422, headers: NO_STORE_HEADERS }
      );
    }
    recipientIndices = body.recipientIndices;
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

  if (
    body.viewIncludeMakeup !== undefined &&
    typeof body.viewIncludeMakeup !== "boolean"
  ) {
    return NextResponse.json(
      {
        success: false,
        code: "INVALID_VIEW_INCLUDE_MAKEUP",
        errorCode: "INVALID_VIEW_INCLUDE_MAKEUP",
        error: "viewIncludeMakeup phải là boolean.",
      },
      { status: 400, headers: NO_STORE_HEADERS }
    );
  }

  if (body.onlyIssues !== undefined && typeof body.onlyIssues !== "boolean") {
    return NextResponse.json(
      {
        success: false,
        code: "INVALID_ONLY_ISSUES",
        errorCode: "INVALID_ONLY_ISSUES",
        error: "onlyIssues phải là boolean.",
      },
      { status: 400, headers: NO_STORE_HEADERS }
    );
  }

  try {
    const centerCode = resolveAdminEmailCenterCode(body.centerCode);
    const preview = buildManagerReportEmailPreview({
      centerCode,
      mode: rawMode,
      recipients,
      recipientSha256List,
      recipientIndices,
      snapshotId:
        typeof body.snapshotId === "string" && body.snapshotId.trim()
          ? body.snapshotId.trim()
          : undefined,
      viewIncludeMakeup: body.viewIncludeMakeup,
      onlyIssues: body.onlyIssues,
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
