import { NextResponse } from "next/server";
import { getDynamicAdminConfig } from "@/lib/config";
import { adminCenterRepo } from "@/lib/db/sqlite";
import { validateLocalRequest } from "@/lib/security/local-guard";
import { sanitizeErrorMessage } from "@/lib/security/secret-redactor";
import {
  buildAdminSnapshotCsv,
  parseSnapshotRecordToDto,
} from "@/lib/admin-center/admin-report-builder";

export const dynamic = "force-dynamic";

const CENTER_CODE_REGEX = /^[A-Z0-9_-]{2,32}$/;

function resolveCenterCode(rawParam: string | null): {
  ok: true;
  centerCode: string;
} | {
  ok: false;
  response: NextResponse;
} {
  const adminCfg = getDynamicAdminConfig();
  const candidate = String(
    rawParam && rawParam.trim() ? rawParam : adminCfg.adminCenterCode || "205ALHP"
  )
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

function parseOptionalBooleanParam(
  raw: string | null,
  paramName: string
):
  | { ok: true; value: boolean | undefined }
  | { ok: false; response: NextResponse } {
  if (raw === null || raw.trim() === "") {
    return { ok: true, value: undefined };
  }
  const normalized = raw.trim().toLowerCase();
  if (normalized === "true" || normalized === "1") {
    return { ok: true, value: true };
  }
  if (normalized === "false" || normalized === "0") {
    return { ok: true, value: false };
  }
  return {
    ok: false,
    response: NextResponse.json(
      {
        success: false,
        code: "INVALID_INCLUDE_MAKEUP",
        error: `Tham số ${paramName} phải là true/false hoặc 1/0.`,
      },
      { status: 400 }
    ),
  };
}

export async function GET(req: Request) {
  const denied = validateLocalRequest(req);
  if (denied) return denied;

  try {
    const url = new URL(req.url);
    const snapshotIdParam = String(
      url.searchParams.get("snapshotId") || ""
    ).trim();
    const rawCenterParam = url.searchParams.get("centerCode");
    const centerResolved = resolveCenterCode(rawCenterParam);
    if (!centerResolved.ok) return centerResolved.response;

    const rawViewIncludeMakeup = url.searchParams.get("viewIncludeMakeup");
    const rawLegacyIncludeMakeup = url.searchParams.get("includeMakeup");
    const viewParamParsed =
      rawViewIncludeMakeup !== null
        ? parseOptionalBooleanParam(rawViewIncludeMakeup, "viewIncludeMakeup")
        : parseOptionalBooleanParam(rawLegacyIncludeMakeup, "includeMakeup");
    if (!viewParamParsed.ok) return viewParamParsed.response;
    const viewIncludeMakeup = viewParamParsed.value ?? true;

    // P2-1: Always export from explicit snapshotId (preferred) or the true latest snapshot for centerCode;
    // NEVER downgrade to a stale scanIncludeMakeup=false snapshot or 404 when the UI hides -HB rows.
    const record = snapshotIdParam
      ? adminCenterRepo.getScanSnapshotById(snapshotIdParam)
      : adminCenterRepo.getLatestScanSnapshot(centerResolved.centerCode);

    if (
      !record ||
      (snapshotIdParam &&
        rawCenterParam &&
        rawCenterParam.trim() &&
        String(record.centerCode || "").trim().toUpperCase() !==
          centerResolved.centerCode)
    ) {
      return NextResponse.json(
        {
          success: false,
          code: "NO_SNAPSHOT_AVAILABLE",
          error:
            "Chưa có bản chụp quét hoàn tất nào cho cơ sở này để xuất CSV. Vui lòng chạy quét đầy đủ trước.",
        },
        {
          status: 404,
          headers: { "Cache-Control": "no-store" },
        }
      );
    }

    const snapshotDto = parseSnapshotRecordToDto(record);
    if (!snapshotDto) {
      return NextResponse.json(
        {
          success: false,
          code: "NO_SNAPSHOT_AVAILABLE",
          error:
            "Bản chụp quét không hợp lệ hoặc bị hỏng dữ liệu, không thể xuất CSV.",
        },
        {
          status: 404,
          headers: { "Cache-Control": "no-store" },
        }
      );
    }

    // Apply view-level makeup filter without mutating the immutable snapshot:
    // hide -HB makeup class items (isMakeupClass === true) while preserving MAKEUP_DEBT on regular classes.
    const exportSnapshot = viewIncludeMakeup
      ? snapshotDto
      : (() => {
          const makeupClassKeys = new Set<string>();
          for (const cls of snapshotDto.classes || []) {
            if (!cls.isMakeupClass) continue;
            if (cls.lmsClassId) makeupClassKeys.add(String(cls.lmsClassId).trim());
            if (cls.classCode) {
              makeupClassKeys.add(String(cls.classCode).trim().toUpperCase());
            }
          }
          const filteredItems = (snapshotDto.items || []).filter((item) => {
            if (item.isMakeupClass) return false;
            const idKey = String(item.lmsClassId || "").trim();
            const codeKey = String(item.classCode || "")
              .trim()
              .toUpperCase();
            if (idKey && makeupClassKeys.has(idKey)) return false;
            if (codeKey && makeupClassKeys.has(codeKey)) return false;
            return true;
          });
          return {
            ...snapshotDto,
            items: filteredItems,
          };
        })();

    const { filename, contentUtf8Bom, rowCount } =
      buildAdminSnapshotCsv(exportSnapshot);
    const safeFilename = filename.replace(/[^A-Za-z0-9._-]/g, "_");

    return new NextResponse(contentUtf8Bom, {
      status: 200,
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="${safeFilename}"`,
        "Cache-Control": "no-store, no-cache, must-revalidate",
        "X-Content-Type-Options": "nosniff",
        "X-Admin-Snapshot-Id": snapshotDto.snapshotId,
        "X-Admin-Csv-Row-Count": String(rowCount),
        "X-Admin-View-Include-Makeup": viewIncludeMakeup ? "true" : "false",
      },
    });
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
