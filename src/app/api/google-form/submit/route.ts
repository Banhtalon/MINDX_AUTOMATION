import { NextResponse } from "next/server";
import {
  googleFormRepo,
  toGoogleFormBatchDto,
  toGoogleFormSubmissionDto,
} from "@/lib/db/sqlite";
import {
  recoverOrphanedGoogleFormSubmittingRowsIfIdle,
  submitGoogleFormBatch,
} from "@/lib/google-form/form-submitter";
import {
  isGoogleFormExecutionMode,
  MAX_GOOGLE_FORM_STUDENTS_PER_BATCH,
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

export async function GET(req: Request) {
  const localErr = validateLocalRequest(req);
  if (localErr) {
    localErr.headers.set("Cache-Control", "no-store");
    return localErr;
  }

  try {
    recoverOrphanedGoogleFormSubmittingRowsIfIdle();
    const url = new URL(req.url);
    const batchId = url.searchParams.get("batchId")?.trim() || "";
    if (!batchId) {
      return NextResponse.json(
        { success: false, error: "Thiếu tham số truy vấn ?batchId=..." },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    const batch = googleFormRepo.getBatch(batchId);
    if (!batch) {
      return NextResponse.json(
        { success: false, error: `Không tìm thấy lô nộp Form '${batchId}'.` },
        { status: 404, headers: NO_STORE_HEADERS }
      );
    }

    const submissions = googleFormRepo
      .listSubmissions({
        batchId,
        includeHidden: true,
        limit: MAX_GOOGLE_FORM_STUDENTS_PER_BATCH + 50,
        order: "asc",
      })
      .map(toGoogleFormSubmissionDto);

    return NextResponse.json(
      {
        success: true,
        batch: toGoogleFormBatchDto(batch),
        submissions,
      },
      { headers: NO_STORE_HEADERS }
    );
  } catch (err) {
    return NextResponse.json(
      { success: false, error: sanitizeErrorMessage(err) },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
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
    if (!isGoogleFormExecutionMode(body.executionMode)) {
      return NextResponse.json(
        {
          success: false,
          code: "INVALID_INPUT",
          error:
            "executionMode bắt buộc là một trong: local_simulation, form_dry_run, production.",
        },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    let profileId: number | undefined;
    if (body.profileId !== undefined && body.profileId !== null) {
      if (
        typeof body.profileId !== "number" ||
        !Number.isInteger(body.profileId) ||
        body.profileId < 1
      ) {
        return NextResponse.json(
          { success: false, code: "INVALID_INPUT", error: "profileId phải là số nguyên dương." },
          { status: 400, headers: NO_STORE_HEADERS }
        );
      }
      profileId = body.profileId;
    }

    if (typeof body.periodKey !== "string" || !body.periodKey.trim()) {
      return NextResponse.json(
        { success: false, code: "INVALID_INPUT", error: "Thiếu mã kỳ nộp (periodKey)." },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    if (!Array.isArray(body.students)) {
      return NextResponse.json(
        { success: false, code: "INVALID_INPUT", error: "students phải là mảng học viên." },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    if (body.confirmApproval !== undefined && typeof body.confirmApproval !== "boolean") {
      return NextResponse.json(
        { success: false, code: "INVALID_INPUT", error: "confirmApproval phải là boolean." },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    recoverOrphanedGoogleFormSubmittingRowsIfIdle();
    const result = await submitGoogleFormBatch({
      executionMode: body.executionMode,
      profileId,
      periodKey: body.periodKey,
      students: body.students as Array<Partial<GoogleFormRosterStudent>>,
      obligationResolutions: body.obligationResolutions as
        | GoogleFormObligationResolution[]
        | undefined,
      expectedApprovedSnapshotHash:
        typeof body.expectedApprovedSnapshotHash === "string"
          ? body.expectedApprovedSnapshotHash
          : undefined,
      requestIdempotencyKey:
        typeof body.requestIdempotencyKey === "string"
          ? body.requestIdempotencyKey
          : undefined,
      confirmApproval: body.confirmApproval === true,
      allowLocalTestOrigin: process.env.MINDX_GOOGLE_FORM_ALLOW_LOCAL_TEST === "1",
      waitForCompletion: body.waitForCompletion === true,
    });

    if (!result.ok) {
      return NextResponse.json(
        {
          success: false,
          code: result.code,
          error: result.error,
          ...(result.conflicts ? { conflicts: result.conflicts } : {}),
          ...(result.guardStatus ? { guardStatus: result.guardStatus } : {}),
          ...(result.existingBatchId ? { existingBatchId: result.existingBatchId } : {}),
        },
        { status: result.httpStatus, headers: NO_STORE_HEADERS }
      );
    }

    return NextResponse.json(
      {
        success: true,
        batch: result.batch,
        submissions: result.submissions,
        replayed: result.replayed,
        queued: result.queued,
      },
      { headers: NO_STORE_HEADERS }
    );
  } catch (err) {
    return NextResponse.json(
      { success: false, error: sanitizeErrorMessage(err) },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
