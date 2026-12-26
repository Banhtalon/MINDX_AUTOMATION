import { NextResponse } from "next/server";
import {
  reconcileAdminEmailAudit,
  resolveAdminEmailCenterCode,
  toAdminEmailAuditSummaryDto,
  toAdminEmailErrorResponsePayload,
} from "@/lib/admin-center/admin-email-service";
import { adminCenterRepo } from "@/lib/db/sqlite";
import {
  parseJsonPlainObjectBody,
  validateLocalRequest,
} from "@/lib/security/local-guard";

export const dynamic = "force-dynamic";

const NO_STORE_HEADERS = { "Cache-Control": "no-store" };

export async function GET(req: Request) {
  const denied = validateLocalRequest(req);
  if (denied) return denied;

  try {
    const url = new URL(req.url);
    const centerCode = resolveAdminEmailCenterCode(
      url.searchParams.get("centerCode")
    );
    const unresolvedAudits = adminCenterRepo
      .listUnresolvedEmailAudits(centerCode)
      .map(toAdminEmailAuditSummaryDto);
    const recentAudits = adminCenterRepo
      .listEmailAuditLogs(centerCode, 30)
      .map(toAdminEmailAuditSummaryDto);

    return NextResponse.json(
      {
        success: true,
        centerCode,
        unresolvedAudits,
        recentAudits,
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

export async function POST(req: Request) {
  const denied = validateLocalRequest(req);
  if (denied) return denied;

  const parsed = await parseJsonPlainObjectBody(req);
  if (!parsed.ok) return parsed.response;
  const body = parsed.body;

  if (typeof body.auditUuid !== "string" || !body.auditUuid.trim()) {
    return NextResponse.json(
      {
        success: false,
        code: "MISSING_AUDIT_UUID",
        errorCode: "MISSING_AUDIT_UUID",
        error: "Thiếu mã bản ghi cần đối chiếu (auditUuid).",
      },
      { status: 400, headers: NO_STORE_HEADERS }
    );
  }

  if (
    typeof body.resolvedStatus !== "string" ||
    !body.resolvedStatus.trim()
  ) {
    return NextResponse.json(
      {
        success: false,
        code: "INVALID_RECONCILE_STATUS",
        errorCode: "INVALID_RECONCILE_STATUS",
        error: "Thiếu trạng thái đối chiếu (resolvedStatus).",
      },
      { status: 400, headers: NO_STORE_HEADERS }
    );
  }

  const normalizedStatus = body.resolvedStatus.trim().toUpperCase();
  if (
    normalizedStatus !== "RECONCILED_CONFIRMED_SENT" &&
    normalizedStatus !== "RECONCILED_CONFIRMED_NOT_SENT" &&
    normalizedStatus !== "RECONCILED_NOT_SENT"
  ) {
    return NextResponse.json(
      {
        success: false,
        code: "INVALID_RECONCILE_STATUS",
        errorCode: "INVALID_RECONCILE_STATUS",
        error:
          "resolvedStatus chỉ chấp nhận RECONCILED_CONFIRMED_SENT hoặc RECONCILED_CONFIRMED_NOT_SENT / RECONCILED_NOT_SENT.",
      },
      { status: 400, headers: NO_STORE_HEADERS }
    );
  }

  if (
    typeof body.reconcileNote !== "string" ||
    !body.reconcileNote.trim()
  ) {
    return NextResponse.json(
      {
        success: false,
        code: "MISSING_RECONCILE_NOTE",
        errorCode: "MISSING_RECONCILE_NOTE",
        error: "Vui lòng nhập ghi chú đối chiếu bắt buộc (reconcileNote).",
      },
      { status: 400, headers: NO_STORE_HEADERS }
    );
  }

  if (
    body.reconciledBy !== undefined &&
    body.reconciledBy !== null &&
    typeof body.reconciledBy !== "string"
  ) {
    return NextResponse.json(
      {
        success: false,
        code: "INVALID_RECONCILED_BY",
        errorCode: "INVALID_RECONCILED_BY",
        error: "reconciledBy phải là chuỗi hợp lệ.",
      },
      { status: 400, headers: NO_STORE_HEADERS }
    );
  }

  if (
    body.acceptedCount !== undefined &&
    (typeof body.acceptedCount !== "number" ||
      !Number.isInteger(body.acceptedCount) ||
      body.acceptedCount < 0)
  ) {
    return NextResponse.json(
      {
        success: false,
        code: "INVALID_ACCEPTED_COUNT",
        errorCode: "INVALID_ACCEPTED_COUNT",
        error: "acceptedCount phải là số nguyên không âm.",
      },
      { status: 400, headers: NO_STORE_HEADERS }
    );
  }

  if (
    body.rejectedCount !== undefined &&
    (typeof body.rejectedCount !== "number" ||
      !Number.isInteger(body.rejectedCount) ||
      body.rejectedCount < 0)
  ) {
    return NextResponse.json(
      {
        success: false,
        code: "INVALID_REJECTED_COUNT",
        errorCode: "INVALID_REJECTED_COUNT",
        error: "rejectedCount phải là số nguyên không âm.",
      },
      { status: 400, headers: NO_STORE_HEADERS }
    );
  }

  try {
    const audit = reconcileAdminEmailAudit({
      auditUuid: body.auditUuid.trim(),
      resolvedStatus: normalizedStatus,
      reconcileNote: body.reconcileNote.trim(),
      reconciledBy:
        typeof body.reconciledBy === "string" && body.reconciledBy.trim()
          ? body.reconciledBy.trim()
          : undefined,
      acceptedCount: body.acceptedCount,
      rejectedCount: body.rejectedCount,
    });

    return NextResponse.json(
      { success: true, audit },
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
