import { NextResponse } from "next/server";
import {
  googleFormRepo,
  toGoogleFormBatchDto,
  toGoogleFormSubmissionDto,
} from "@/lib/db/sqlite";
import { recoverOrphanedGoogleFormSubmittingRowsIfIdle } from "@/lib/google-form/form-submitter";
import {
  isGoogleFormExecutionMode,
  isGoogleFormSubmissionStatus,
  type GoogleFormExecutionMode,
  type GoogleFormSubmissionStatus,
} from "@/lib/google-form/types";
import { validateLocalRequest } from "@/lib/security/local-guard";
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
    const rawLimit = url.searchParams.get("limit")?.trim();
    let limit = 200;
    if (rawLimit) {
      const parsedLimit = Number(rawLimit);
      if (!Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 1000) {
        return NextResponse.json(
          { success: false, error: "Tham số limit phải là số nguyên từ 1 đến 1000." },
          { status: 400, headers: NO_STORE_HEADERS }
        );
      }
      limit = parsedLimit;
    }

    const rawMode = url.searchParams.get("executionMode")?.trim() || undefined;
    let executionMode: GoogleFormExecutionMode | undefined;
    if (rawMode) {
      if (!isGoogleFormExecutionMode(rawMode)) {
        return NextResponse.json(
          { success: false, error: `executionMode không hợp lệ: '${rawMode}'.` },
          { status: 400, headers: NO_STORE_HEADERS }
        );
      }
      executionMode = rawMode;
    }

    const rawStatus = url.searchParams.get("status")?.trim() || undefined;
    let status: GoogleFormSubmissionStatus | undefined;
    if (rawStatus) {
      if (!isGoogleFormSubmissionStatus(rawStatus)) {
        return NextResponse.json(
          { success: false, error: `status không hợp lệ: '${rawStatus}'.` },
          { status: 400, headers: NO_STORE_HEADERS }
        );
      }
      status = rawStatus;
    }

    const formId = url.searchParams.get("formId")?.trim() || undefined;
    const periodKey = url.searchParams.get("periodKey")?.trim().toUpperCase() || undefined;
    const includeHidden = url.searchParams.get("includeHidden") === "1";

    const submissions = googleFormRepo
      .listSubmissions({
        limit,
        executionMode,
        status,
        formId,
        periodKey,
        includeHidden,
        order: "desc",
      })
      .map(toGoogleFormSubmissionDto);

    const batches = googleFormRepo
      .listBatches({
        limit: Math.min(100, limit),
        executionMode,
        formId,
        periodKey,
      })
      .map(toGoogleFormBatchDto);

    // Always include hidden UNKNOWN rows so operators can never lose sight of locked unknown rows
    const unresolvedUnknowns = googleFormRepo
      .listSubmissions({
        status: "UNKNOWN",
        includeHidden: true,
        limit: 200,
        order: "desc",
      })
      .map(toGoogleFormSubmissionDto);

    return NextResponse.json(
      {
        success: true,
        submissions,
        batches,
        unresolvedUnknowns,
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

export async function DELETE(req: Request) {
  const localErr = validateLocalRequest(req);
  if (localErr) {
    localErr.headers.set("Cache-Control", "no-store");
    return localErr;
  }

  try {
    const url = new URL(req.url);
    const rawMode = url.searchParams.get("executionMode")?.trim() || undefined;
    let executionMode: GoogleFormExecutionMode | undefined;
    if (rawMode) {
      if (!isGoogleFormExecutionMode(rawMode)) {
        return NextResponse.json(
          { success: false, error: `executionMode không hợp lệ: '${rawMode}'.` },
          { status: 400, headers: NO_STORE_HEADERS }
        );
      }
      executionMode = rawMode;
    }

    const formId = url.searchParams.get("formId")?.trim() || undefined;
    const periodKey = url.searchParams.get("periodKey")?.trim().toUpperCase() || undefined;

    // Soft-hide ONLY (`hiddenAt = datetime('now','localtime')`) — NEVER deletes production locks!
    const hiddenCount = googleFormRepo.hideVisibleHistory({
      executionMode,
      formId,
      periodKey,
    });

    return NextResponse.json(
      {
        success: true,
        hiddenCount,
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
