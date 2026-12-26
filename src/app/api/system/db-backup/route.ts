import fs from "node:fs";
import path from "node:path";
import { NextResponse } from "next/server";
import {
  checkOutboundDispatchGuard,
  createHotSqliteBackup,
  listSqliteBackups,
  MAX_BACKUP_RETENTION_KEEP,
  MIN_BACKUP_RETENTION_KEEP,
  resolveActiveDbPath,
  runSqliteRestoreDrill,
} from "@/lib/db/sqlite-backup";
import {
  parseJsonPlainObjectBody,
  validateLocalRequest,
} from "@/lib/security/local-guard";
import { sanitizeErrorMessage } from "@/lib/security/secret-redactor";

export const dynamic = "force-dynamic";

const NO_STORE_HEADERS = {
  "Cache-Control": "no-store",
};

function getDbStatusSummary(): { dbExists: boolean; dbFileName: string; dbSizeBytes: number } {
  const dbPath = resolveActiveDbPath();
  const dbFileName = path.basename(dbPath);
  try {
    const lstat = fs.lstatSync(dbPath);
    if (lstat.isFile() && !lstat.isSymbolicLink()) {
      return { dbExists: true, dbFileName, dbSizeBytes: lstat.size };
    }
  } catch {
    // DB file does not exist yet
  }
  return { dbExists: false, dbFileName, dbSizeBytes: 0 };
}

function toPublicGuardPayload() {
  const check = checkOutboundDispatchGuard();
  return {
    allowed: check.allowed,
    status: check.status,
    reason: check.reason,
    locked: check.state?.locked ?? check.status !== "ALLOWED",
    lockReason: check.state?.lockReason ?? null,
    lockedAt: check.state?.lockedAt ?? null,
    restoredFromBackup: check.state?.restoredFromBackup ?? null,
    reconciledAt: check.state?.reconciledAt ?? null,
    reconciledBy: check.state?.reconciledBy ?? null,
    updatedAt: check.state?.updatedAt ?? null,
    watermarks: check.state?.watermarks ?? null,
    dbWatermarks: check.dbWatermarks,
    lagDetails: check.lagDetails,
  };
}

export async function GET(req: Request) {
  const localErr = validateLocalRequest(req);
  if (localErr) return localErr;

  try {
    const dbStatus = getDbStatusSummary();
    const backups = listSqliteBackups();
    const guard = toPublicGuardPayload();

    return NextResponse.json(
      {
        success: true,
        ...dbStatus,
        backupCount: backups.length,
        validBackupCount: backups.filter((b) => b.valid).length,
        backups,
        guard,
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

export async function POST(req: Request) {
  const localErr = validateLocalRequest(req);
  if (localErr) return localErr;

  const parsed = await parseJsonPlainObjectBody(req);
  if (!parsed.ok) return parsed.response;

  const body = parsed.body;
  const action = typeof body.action === "string" ? body.action.trim().toUpperCase() : "";

  try {
    if (action === "CREATE") {
      let keep: number | undefined;
      if (body.keep !== undefined) {
        if (
          typeof body.keep !== "number" ||
          !Number.isInteger(body.keep) ||
          body.keep < MIN_BACKUP_RETENTION_KEEP ||
          body.keep > MAX_BACKUP_RETENTION_KEEP
        ) {
          return NextResponse.json(
            {
              success: false,
              error: `Tham số keep phải là số nguyên từ ${MIN_BACKUP_RETENTION_KEEP} đến ${MAX_BACKUP_RETENTION_KEEP}.`,
            },
            { status: 400, headers: NO_STORE_HEADERS }
          );
        }
        keep = body.keep;
      }

      let label: string | undefined;
      if (body.label !== undefined) {
        if (typeof body.label !== "string" || body.label.trim().length > 32) {
          return NextResponse.json(
            {
              success: false,
              error: "Tham số label phải là chuỗi tối đa 32 ký tự.",
            },
            { status: 400, headers: NO_STORE_HEADERS }
          );
        }
        label = body.label.trim() || undefined;
      }

      const dbStatus = getDbStatusSummary();
      if (!dbStatus.dbExists) {
        return NextResponse.json(
          {
            success: false,
            error: `Chưa có tệp cơ sở dữ liệu (${dbStatus.dbFileName}) để sao lưu.`,
          },
          { status: 404, headers: NO_STORE_HEADERS }
        );
      }

      const created = await createHotSqliteBackup({ keep, label });
      const backups = listSqliteBackups();
      const guard = toPublicGuardPayload();

      return NextResponse.json(
        {
          success: true,
          action: "CREATE",
          message: `Đã sao lưu & kiểm định toàn vẹn thành công (${created.fileName} — ${created.metadata.tableCount} bảng, ${created.metadata.totalRows} dòng).`,
          backup: created.metadata,
          prunedFiles: created.prunedFiles,
          ...getDbStatusSummary(),
          backupCount: backups.length,
          validBackupCount: backups.filter((b) => b.valid).length,
          backups,
          guard,
        },
        { headers: NO_STORE_HEADERS }
      );
    }

    if (action === "RESTORE_DRILL") {
      let targetFileName: string | null = null;
      if (body.fileName !== undefined) {
        if (typeof body.fileName !== "string" || !body.fileName.trim()) {
          return NextResponse.json(
            {
              success: false,
              error: "Tham số fileName phải là chuỗi tên tệp sao lưu hợp lệ.",
            },
            { status: 400, headers: NO_STORE_HEADERS }
          );
        }
        targetFileName = body.fileName;
      } else {
        const latestValid = listSqliteBackups().find((b) => b.valid);
        if (!latestValid) {
          return NextResponse.json(
            {
              success: false,
              error: "Chưa có bản sao lưu hợp lệ nào để kiểm tra khôi phục.",
            },
            { status: 404, headers: NO_STORE_HEADERS }
          );
        }
        targetFileName = latestValid.fileName;
      }

      const drill = await runSqliteRestoreDrill(targetFileName);
      if (!drill.ok) {
        const statusCode =
          drill.errorCode === "INVALID_FILENAME" || drill.errorCode === "SYMLINK_REJECTED"
            ? 400
            : drill.errorCode === "FILE_NOT_FOUND"
              ? 404
              : 422;
        return NextResponse.json(
          {
            success: false,
            action: "RESTORE_DRILL",
            error: drill.error || "Kiểm tra khôi phục thất bại.",
            errorCode: drill.errorCode,
            drill,
          },
          { status: statusCode, headers: NO_STORE_HEADERS }
        );
      }

      return NextResponse.json(
        {
          success: true,
          action: "RESTORE_DRILL",
          message: `Diễn tập khôi phục thành công (${drill.fileName}): SHA-256 khớp, toàn vẹn OK, ${drill.tableCount} bảng / ${drill.totalRows} dòng (không ảnh hưởng DB chính).`,
          drill,
        },
        { headers: NO_STORE_HEADERS }
      );
    }

    return NextResponse.json(
      {
        success: false,
        error: "Hành động không hợp lệ. Chỉ hỗ trợ action: 'CREATE' hoặc 'RESTORE_DRILL'.",
      },
      { status: 400, headers: NO_STORE_HEADERS }
    );
  } catch (err) {
    const safeMsg = sanitizeErrorMessage(err);
    const statusCode = safeMsg.includes("[Security Exception]") ? 403 : 500;
    return NextResponse.json(
      {
        success: false,
        error: safeMsg,
      },
      { status: statusCode, headers: NO_STORE_HEADERS }
    );
  }
}
