import { NextResponse } from "next/server";
import { googleFormRepo } from "@/lib/db/sqlite";
import { recoverOrphanedGoogleFormSubmittingRowsIfIdle } from "@/lib/google-form/form-submitter";
import { validatePeriodKey } from "@/lib/google-form/idempotency";
import {
  detectGoogleFormRosterConflicts,
  fetchLmsActiveStudentsForGoogleForm,
  normalizeGoogleFormClassCodes,
} from "@/lib/google-form/lms-roster-fetcher";
import type { LmsAuthRole } from "@/lib/playwright/auth";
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
    const codesCheck = normalizeGoogleFormClassCodes(body.classCodes);
    if (!codesCheck.ok) {
      return NextResponse.json(
        {
          success: false,
          code: "INVALID_CLASS_CODES",
          error: codesCheck.error,
          invalidCodes: codesCheck.invalidCodes,
        },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    let role: LmsAuthRole = "TEACHER";
    if (body.role !== undefined && body.role !== null && body.role !== "") {
      const upperRole = String(body.role).trim().toUpperCase();
      if (upperRole !== "ADMIN" && upperRole !== "TEACHER") {
        return NextResponse.json(
          {
            success: false,
            code: "INVALID_ROLE",
            error: "Vai trò LMS (role) chỉ chấp nhận 'ADMIN' hoặc 'TEACHER'.",
          },
          { status: 400, headers: NO_STORE_HEADERS }
        );
      }
      role = upperRole;
    }

    const centerCode =
      typeof body.centerCode === "string" && body.centerCode.trim()
        ? body.centerCode.trim().toUpperCase()
        : undefined;

    const centreIds = Array.isArray(body.centreIds)
      ? body.centreIds.map((x) => String(x || "").trim()).filter(Boolean)
      : undefined;

    const fetchRes = await fetchLmsActiveStudentsForGoogleForm({
      classCodes: codesCheck.classCodes,
      role,
      centerCode,
      centreIds,
      httpOnlyNoPlaywright: true,
      allowDirectAuthBootstrap: true,
    });

    if (!fetchRes.ok) {
      let status = 502;
      if (
        fetchRes.code === "INVALID_CLASS_CODES" ||
        fetchRes.code === "INVALID_ROLE" ||
        fetchRes.code === "BATCH_LIMIT_EXCEEDED"
      ) {
        status = 400;
      } else if (fetchRes.code === "CLASS_NOT_FOUND") {
        status = 404;
      } else if (
        fetchRes.code === "DUPLICATE_CLASS_ID" ||
        fetchRes.code === "WRONG_CENTRE"
      ) {
        status = 409;
      }
      return NextResponse.json(
        {
          success: false,
          code: fetchRes.code,
          error: fetchRes.error,
          failedClassCode: fetchRes.failedClassCode,
          duplicateClassIds: fetchRes.duplicateClassIds,
        },
        { status, headers: NO_STORE_HEADERS }
      );
    }

    const activeProfile = googleFormRepo.getActiveProfile();
    const formId =
      typeof body.formId === "string" && body.formId.trim()
        ? body.formId.trim()
        : (activeProfile?.formId ?? "");

    const rawPeriodKey = typeof body.periodKey === "string" ? body.periodKey.trim() : "";
    let validPeriodKey = "";
    let skipDbLookup = true;
    if (rawPeriodKey) {
      const pkCheck = validatePeriodKey(rawPeriodKey);
      if (!pkCheck.ok) {
        return NextResponse.json(
          { success: false, code: "INVALID_PERIOD_KEY", error: pkCheck.error },
          { status: 400, headers: NO_STORE_HEADERS }
        );
      }
      validPeriodKey = pkCheck.periodKey;
      skipDbLookup = !formId;
    }

    if (!skipDbLookup) {
      recoverOrphanedGoogleFormSubmittingRowsIfIdle();
    }

    const conflictCheck = detectGoogleFormRosterConflicts({
      students: fetchRes.students,
      formId: formId || "UNCONFIGURED_FORM",
      periodKey: validPeriodKey || "DRAFT",
      executionMode: "production",
      skipDbLookup,
    });

    if (!conflictCheck.ok) {
      return NextResponse.json(
        {
          success: false,
          code: conflictCheck.code || "CONFLICT_CHECK_FAILED",
          error: conflictCheck.error || "Không kiểm tra được xung đột danh sách học viên.",
        },
        { status: 409, headers: NO_STORE_HEADERS }
      );
    }

    return NextResponse.json(
      {
        success: true,
        role: fetchRes.role,
        students: conflictCheck.resolvedStudents,
        conflicts: conflictCheck.conflicts,
        classSummaries: fetchRes.classSummaries,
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
