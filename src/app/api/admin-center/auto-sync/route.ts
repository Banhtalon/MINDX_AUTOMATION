import { NextResponse } from "next/server";
import { getDynamicAdminConfig } from "@/lib/config";
import {
  parseJsonPlainObjectBody,
  validateLocalRequest,
} from "@/lib/security/local-guard";
import { sanitizeErrorMessage } from "@/lib/security/secret-redactor";
import {
  AdminAutoSyncValidationError,
  getAdminAutoSyncStatus,
  updateAdminAutoSyncConfig,
} from "@/lib/admin-center/admin-auto-sync-scheduler";

export const dynamic = "force-dynamic";

const CENTER_CODE_REGEX = /^[A-Z0-9_-]{2,32}$/;

function resolveCenterCode(rawCenter: unknown):
  | { ok: true; centerCode: string }
  | { ok: false; response: NextResponse } {
  if (rawCenter !== undefined && rawCenter !== null && typeof rawCenter !== "string") {
    return {
      ok: false,
      response: NextResponse.json(
        {
          success: false,
          code: "INVALID_CENTER_CODE",
          error: "centerCode phải là chuỗi hợp lệ.",
        },
        { status: 400 }
      ),
    };
  }
  const adminCfg = getDynamicAdminConfig();
  const raw = typeof rawCenter === "string" ? rawCenter.trim() : "";
  const candidate = String(raw || adminCfg.adminCenterCode || "205ALHP")
    .trim()
    .toUpperCase();
  if (!candidate || !CENTER_CODE_REGEX.test(candidate)) {
    return {
      ok: false,
      response: NextResponse.json(
        {
          success: false,
          code: "INVALID_CENTER_CODE",
          error: "Mã cơ sở không hợp lệ.",
        },
        { status: 400 }
      ),
    };
  }
  return { ok: true, centerCode: candidate };
}

export async function GET(req: Request) {
  const denied = validateLocalRequest(req);
  if (denied) return denied;

  try {
    const url = new URL(req.url);
    const centerResolved = resolveCenterCode(url.searchParams.get("centerCode"));
    if (!centerResolved.ok) return centerResolved.response;

    const status = getAdminAutoSyncStatus(centerResolved.centerCode);
    return NextResponse.json(
      {
        success: true,
        status,
      },
      {
        status: 200,
        headers: { "Cache-Control": "no-store" },
      }
    );
  } catch (err: unknown) {
    return NextResponse.json(
      {
        success: false,
        error: sanitizeErrorMessage(err),
      },
      { status: 500 }
    );
  }
}

export async function POST(req: Request) {
  const denied = validateLocalRequest(req);
  if (denied) return denied;

  try {
    const parsedBody = await parseJsonPlainObjectBody(req);
    if (!parsedBody.ok) return parsedBody.response;
    const body = parsedBody.body;

    const centerResolved = resolveCenterCode(body.centerCode);
    if (!centerResolved.ok) return centerResolved.response;

    const status = updateAdminAutoSyncConfig(
      {
        enabled: body.enabled,
        times: body.times,
        includeMakeupClasses: body.includeMakeupClasses,
      },
      {
        centerCode: centerResolved.centerCode,
      }
    );

    return NextResponse.json(
      {
        success: true,
        status,
      },
      {
        status: 200,
        headers: { "Cache-Control": "no-store" },
      }
    );
  } catch (err: unknown) {
    if (err instanceof AdminAutoSyncValidationError) {
      return NextResponse.json(
        {
          success: false,
          code: err.code,
          error: err.message,
        },
        { status: 400 }
      );
    }
    return NextResponse.json(
      {
        success: false,
        error: sanitizeErrorMessage(err),
      },
      { status: 500 }
    );
  }
}
