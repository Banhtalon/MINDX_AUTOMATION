import { NextResponse } from "next/server";
import {
  recoverOrphanedGoogleFormSubmittingRowsIfIdle,
  simulateGoogleFormBatch,
} from "@/lib/google-form/form-submitter";
import {
  isGoogleFormExecutionMode,
  type GoogleFormExecutionMode,
  type GoogleFormObligationResolution,
  type GoogleFormRosterStudent,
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
    let profileId: number | undefined;
    if (body.profileId !== undefined && body.profileId !== null) {
      if (
        typeof body.profileId !== "number" ||
        !Number.isInteger(body.profileId) ||
        body.profileId < 1
      ) {
        return NextResponse.json(
          { success: false, error: "profileId phải là số nguyên dương hợp lệ." },
          { status: 400, headers: NO_STORE_HEADERS }
        );
      }
      profileId = body.profileId;
    }

    let executionMode: GoogleFormExecutionMode = "local_simulation";
    if (body.executionMode !== undefined && body.executionMode !== null && body.executionMode !== "") {
      if (!isGoogleFormExecutionMode(body.executionMode)) {
        return NextResponse.json(
          {
            success: false,
            error: "executionMode phải là local_simulation, form_dry_run hoặc production.",
          },
          { status: 400, headers: NO_STORE_HEADERS }
        );
      }
      executionMode = body.executionMode;
    }

    if (typeof body.periodKey !== "string" || !body.periodKey.trim()) {
      return NextResponse.json(
        { success: false, error: "Thiếu mã kỳ nộp (periodKey)." },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    if (!Array.isArray(body.students)) {
      return NextResponse.json(
        { success: false, error: "Trường students phải là mảng danh sách học viên." },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    recoverOrphanedGoogleFormSubmittingRowsIfIdle();
    const sim = simulateGoogleFormBatch({
      profileId,
      executionMode,
      periodKey: body.periodKey,
      students: body.students as Array<Partial<GoogleFormRosterStudent>>,
      obligationResolutions: body.obligationResolutions as
        | GoogleFormObligationResolution[]
        | undefined,
      allowLocalTestOrigin: process.env.MINDX_GOOGLE_FORM_ALLOW_LOCAL_TEST === "1",
    });

    if (!sim.ok) {
      return NextResponse.json(
        {
          success: false,
          code: sim.code,
          error: sim.error,
        },
        { status: sim.httpStatus, headers: NO_STORE_HEADERS }
      );
    }

    return NextResponse.json(
      {
        success: true,
        executionMode: sim.executionMode,
        profile: sim.profile,
        periodKey: sim.periodKey,
        canApprove: sim.canApprove,
        approvedSnapshotHash: sim.approvedSnapshotHash,
        conflicts: sim.conflicts,
        previewRows: sim.previewRows,
        outboundGuardAllowed: sim.outboundGuardAllowed,
        outboundGuardStatus: sim.outboundGuardStatus,
        outboundGuardReason: sim.outboundGuardReason,
        ...(sim.urlError ? { urlError: sim.urlError } : {}),
      },
      { headers: NO_STORE_HEADERS }
    );
  } catch (err) {
    return NextResponse.json(
      {
        success: false,
        error: sanitizeErrorMessage(err),
      },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
