import { NextResponse } from "next/server";
import { googleFormRepo, toGoogleFormSubmissionDto } from "@/lib/db/sqlite";
import {
  checkOutboundDispatchGuard,
  readDbOutboundWatermarksReadOnly,
  reconcileAndUnlockOutboundDispatch,
} from "@/lib/db/sqlite-backup";
import {
  isGoogleFormReconcileStatus,
  type GoogleFormReconcileStatus,
} from "@/lib/google-form/types";
import {
  parseJsonPlainObjectBody,
  validateLocalRequest,
} from "@/lib/security/local-guard";
import { sanitizeErrorMessage } from "@/lib/security/secret-redactor";

export const dynamic = "force-dynamic";

const NO_STORE_HEADERS = {
  "Cache-Control": "no-store",
};

function normalizeReconcileStatus(raw: unknown): GoogleFormReconcileStatus | null {
  if (typeof raw !== "string") return null;
  const upper = raw.trim().toUpperCase();
  if (isGoogleFormReconcileStatus(upper)) {
    return upper;
  }
  if (upper === "RECONCILED_CONFIRMED_SUBMITTED") {
    return "SUCCESS";
  }
  if (upper === "RECONCILED_NOT_SUBMITTED") {
    return "CANCELLED_NOT_STARTED";
  }
  return null;
}

export async function POST(req: Request) {
  const localErr = validateLocalRequest(req);
  if (localErr) {
    localErr.headers.set("Cache-Control", "no-store");
    return localErr;
  }

  const parsed = await parseJsonPlainObjectBody(req);
  if (!parsed.ok) {
    parsed.response.headers.set("Cache-Control", "no-store");
    return parsed.response;
  }

  const body = parsed.body;

  try {
    const submissionUuid =
      typeof body.submissionUuid === "string" ? body.submissionUuid.trim() : "";
    if (!submissionUuid) {
      return NextResponse.json(
        { success: false, error: "Thiếu submissionUuid cần đối chiếu." },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    const canonicalStatus = normalizeReconcileStatus(body.resolvedStatus);
    if (!canonicalStatus) {
      return NextResponse.json(
        {
          success: false,
          error:
            "resolvedStatus không hợp lệ (chấp nhận: SUCCESS, FAILED, CANCELLED_NOT_STARTED, RECONCILED_CONFIRMED_SUBMITTED, RECONCILED_NOT_SUBMITTED).",
        },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    const note = typeof body.note === "string" ? body.note.trim() : "";
    if (!note) {
      return NextResponse.json(
        {
          success: false,
          error: "Bắt buộc nhập ghi chú đối chiếu thủ công (note).",
        },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    const existing = googleFormRepo.getSubmissionByUuid(submissionUuid);
    if (!existing) {
      return NextResponse.json(
        { success: false, error: `Không tìm thấy bản ghi '${submissionUuid}'.` },
        { status: 404, headers: NO_STORE_HEADERS }
      );
    }
    if (existing.status !== "UNKNOWN") {
      return NextResponse.json(
        {
          success: false,
          error: `Chỉ có thể đối chiếu bản ghi đang ở trạng thái UNKNOWN (hiện tại: ${existing.status}).`,
        },
        { status: 409, headers: NO_STORE_HEADERS }
      );
    }

    // Check guard BEFORE reconciliation so we NEVER unlock a pre-existing restore/missing/corrupt lock.
    const guardBefore = checkOutboundDispatchGuard();
    const wasGuardAllowedBefore =
      guardBefore.allowed &&
      guardBefore.status === "ALLOWED" &&
      guardBefore.state !== null &&
      !guardBefore.state.locked;

    const updated = googleFormRepo.reconcileUnknownSubmission(
      submissionUuid,
      canonicalStatus,
      note
    );

    // When an operator confirms an UNKNOWN row was NOT submitted (`FAILED`/`CANCELLED_NOT_STARTED`),
    // it leaves the `('SUBMITTING','SUCCESS','UNKNOWN')` watermark set; resync ONLY the form watermarks
    // if and only if the guard was already ALLOWED before this explicit manual reconciliation.
    if (wasGuardAllowedBefore && canonicalStatus !== "SUCCESS") {
      const guardAfter = checkOutboundDispatchGuard();
      if (guardAfter.status === "WATERMARK_LAG") {
        const liveWm = readDbOutboundWatermarksReadOnly();
        reconcileAndUnlockOutboundDispatch({
          reconciledBy: "google-form-reconcile",
          confirmReconciled: true,
          watermarks: {
            formSubmissionMaxId: liveWm.formSubmissionMaxId,
            formSubmissionCount: liveWm.formSubmissionCount,
          },
          allowWatermarkRegressionReset: true,
          confirmDbWatermarkReconciliation: true,
          regressionResetReason: `Manual reconcile UNKNOWN -> ${canonicalStatus} (${submissionUuid})`,
        });
      }
    }

    return NextResponse.json(
      {
        success: true,
        submission: toGoogleFormSubmissionDto(updated),
      },
      { headers: NO_STORE_HEADERS }
    );
  } catch (err) {
    return NextResponse.json(
      { success: false, error: sanitizeErrorMessage(err) },
      { status: 400, headers: NO_STORE_HEADERS }
    );
  }
}
