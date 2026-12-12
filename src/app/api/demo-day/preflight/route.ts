import path from "node:path";
import { NextResponse } from "next/server";
import { stageZipArchiveToTemp } from "@/lib/demo-day/demo-archive-stager";
import {
  DemoDayClassNotFoundError,
  resolveStudentDemoLaunchTargets,
} from "@/lib/demo-day/demo-day-inspector";
import { resolveSafeStudentFile } from "@/lib/demo-day/demo-day-launcher";
import {
  buildOrGetGameMakerLocalWasm,
  getLocalGameMakerWasmToolchainInfo,
} from "@/lib/demo-day/demo-gm-local-runner";
import {
  convertPptxToCachedPdfIfPossible,
  detectLocalSlideOfficeTools,
} from "@/lib/demo-day/demo-pptx-parser";
import {
  getDemoPythonEnvironmentStatus,
  installAllowedDemoPythonPackages,
  scanStudentPythonImports,
} from "@/lib/demo-day/demo-python-runner";
import { taskQueue } from "@/lib/queue/task-queue";
import {
  parseJsonPlainObjectBody,
  validateLocalRequest,
} from "@/lib/security/local-guard";

function isEmergencyStopped(): boolean {
  return (
    taskQueue.getStatus().isStopped ||
    (process as unknown as { __mindxQueueStopped?: boolean })?.__mindxQueueStopped === true
  );
}

function findGameMakerArchiveRelPath(
  entryOptions: Array<{ value: string; label: string; kind: string }>,
  localFallbackRelPath?: string
): string | null {
  if (localFallbackRelPath) {
    const ext = path.extname(localFallbackRelPath).toLowerCase();
    if (ext === ".yyp" || ext === ".yyz") return localFallbackRelPath;
  }
  const opt = entryOptions.find(
    (o) =>
      o.kind === "GAMEMAKER_YYP" ||
      o.kind === "GAMEMAKER_YYZ" ||
      o.kind === "GAMEMAKER_LOCAL_WASM"
  );
  if (!opt) return null;
  const rel = opt.value.startsWith("file:") ? opt.value.slice(5) : opt.label;
  const ext = path.extname(rel).toLowerCase();
  return ext === ".yyp" || ext === ".yyz" ? rel : null;
}

export async function POST(req: Request) {
  const guard = validateLocalRequest(req);
  if (guard) return guard;

  const parsedBody = await parseJsonPlainObjectBody(req);
  if (!parsedBody.ok) return parsedBody.response;

  try {
    const body = parsedBody.body;
    const action = String(body.action || "").trim().toUpperCase();
    const classId = String(body.classId || "").trim().toUpperCase();

    if (!/^[A-Z0-9][A-Z0-9_-]{1,63}$/.test(classId)) {
      return NextResponse.json(
        { success: false, error: "Thiếu hoặc sai định dạng mã lớp (classId)." },
        { status: 400 }
      );
    }

    if (action === "CHECK_CLASS") {
      const targets = await resolveStudentDemoLaunchTargets(classId);
      const gmToolchain = getLocalGameMakerWasmToolchainInfo();
      const pyEnv = getDemoPythonEnvironmentStatus();
      const officeTools = detectLocalSlideOfficeTools();
      const officeSlideEngine: "libreoffice" | "powerpoint" | "builtin" =
        officeTools.libreOfficeExe
          ? "libreoffice"
          : officeTools.powerPointExe
            ? "powerpoint"
            : "builtin";

      const classMissingPkgs = new Set<string>();
      const students: Array<{
        studentId: string;
        fullName: string;
        hasSlide: boolean;
        hasProduct: boolean;
        hasLocalWasmCache: boolean;
        needsZipUnpack: boolean;
        missingPackages: string[];
        syntaxErrorsCount: number;
        ready: boolean;
        note?: string;
      }> = [];

      let readyCount = 0;

      for (const t of targets) {
        const hasSlide = t.item.slide.kind !== "MISSING";
        const hasProduct = t.item.product.kind !== "MISSING";
        const hasLocalWasmCache = Boolean(t.item.hasLocalGameMakerWasmCache);
        const needsZipUnpack = Boolean(t.needsZipUnpack);

        let missingPackages: string[] = [];
        let syntaxErrorsCount = 0;

        if (t.studentRootDir && (t.hasPyFiles || t.trackCategory === "PYTHON")) {
          try {
            const scan = scanStudentPythonImports(t.studentRootDir);
            missingPackages = scan.missingAllowlistedPackages;
            syntaxErrorsCount = scan.syntaxErrors.length;
            for (const pkg of missingPackages) {
              classMissingPkgs.add(pkg);
            }
          } catch {
            // Non-fatal scan error on individual folder
          }
        }

        const ready =
          hasProduct && missingPackages.length === 0 && syntaxErrorsCount === 0;
        if (ready && !t.item.excluded) {
          readyCount++;
        }

        const notes: string[] = [];
        if (!hasProduct) notes.push("Thiếu sản phẩm");
        if (!hasSlide) notes.push("Thiếu Slide");
        if (missingPackages.length > 0) {
          notes.push(`Thiếu thư viện: ${missingPackages.join(", ")}`);
        }
        if (syntaxErrorsCount > 0) {
          notes.push(`${syntaxErrorsCount} lỗi cú pháp Python`);
        }
        if (needsZipUnpack) {
          notes.push("Chưa giải nén sẵn gói .zip");
        }

        students.push({
          studentId: t.studentId,
          fullName: t.fullName,
          hasSlide,
          hasProduct,
          hasLocalWasmCache,
          needsZipUnpack,
          missingPackages,
          syntaxErrorsCount,
          ready,
          ...(notes.length > 0 ? { note: notes.join(" • ") } : {}),
        });
      }

      const missingAllowlistedPackages = Array.from(classMissingPkgs).sort((a, b) =>
        a.localeCompare(b, "en", { sensitivity: "base" })
      );
      const presentCount = targets.filter((t) => !t.item.excluded).length;

      return NextResponse.json({
        success: true,
        env: {
          gmInstalled: Boolean(gmToolchain.installed),
          ...(gmToolchain.runtimeVersion
            ? { gmRuntimeVersion: gmToolchain.runtimeVersion }
            : {}),
          pythonVenvExists: Boolean(pyEnv.venvExists),
          officeSlideEngine,
        },
        missingAllowlistedPackages,
        students,
        message:
          missingAllowlistedPackages.length > 0
            ? `Đã kiểm tra ${presentCount} HV (${readyCount} sẵn sàng) • Thiếu ${missingAllowlistedPackages.length} thư viện Python`
            : `✓ Đã kiểm tra lớp: ${readyCount}/${presentCount} học viên sẵn sàng Demo`,
      });
    }

    if (action === "PREP_CLASS_ALL") {
      const targets = await resolveStudentDemoLaunchTargets(classId);
      const gmToolchain = getLocalGameMakerWasmToolchainInfo();
      const officeTools = detectLocalSlideOfficeTools();

      let builtWasmCount = 0;
      let reusedWasmCount = 0;
      let unpackedZipCount = 0;
      let convertedSlidesCount = 0;
      let aborted = false;
      const errors: Array<{ studentId: string; fullName: string; error: string }> = [];

      for (const t of targets) {
        if (isEmergencyStopped()) {
          aborted = true;
          break;
        }
        if (t.item.excluded || !t.studentRootDir) continue;

        // 1. Pre-build GameMaker Offline WASM cache
        if (gmToolchain.installed && t.item.hasGameMakerArchive) {
          const gmRel = findGameMakerArchiveRelPath(
            t.item.entryOptions,
            t.item.localFallbackProduct?.relPath
          );
          if (gmRel) {
            try {
              const res = await buildOrGetGameMakerLocalWasm({
                classId,
                studentId: t.studentId,
                studentRootDir: t.studentRootDir,
                relPath: gmRel,
              });
              if (res.reusedCache) reusedWasmCount++;
              else builtWasmCount++;
            } catch (err: unknown) {
              errors.push({
                studentId: t.studentId,
                fullName: t.fullName,
                error:
                  err instanceof Error
                    ? err.message
                    : "Lỗi biên dịch GameMaker WASM",
              });
            }
          }
        }

        if (isEmergencyStopped()) {
          aborted = true;
          break;
        }

        // 2. Pre-unpack student .zip archives (for Web / Python zip submissions)
        if (t.scannedZipRelPaths.length > 0 && t.needsZipUnpack) {
          try {
            stageZipArchiveToTemp({
              classId,
              studentId: t.studentId,
              studentRootDir: t.studentRootDir,
              relPath: t.scannedZipRelPaths[0],
            });
            unpackedZipCount++;
          } catch (err: unknown) {
            errors.push({
              studentId: t.studentId,
              fullName: t.fullName,
              error:
                err instanceof Error ? err.message : "Lỗi giải nén gói .zip",
            });
          }
        }

        if (isEmergencyStopped()) {
          aborted = true;
          break;
        }

        // 3. Pre-convert local .pptx slides to cached PDF when LibreOffice is available
        if (
          officeTools.libreOfficeExe &&
          t.item.slide.kind === "LOCAL_PPTX" &&
          t.item.slide.relPath
        ) {
          try {
            const safeSlidePath = resolveSafeStudentFile(
              t.studentRootDir,
              t.item.slide.relPath
            );
            const converted = convertPptxToCachedPdfIfPossible(safeSlidePath);
            if (converted) {
              convertedSlidesCount++;
            }
          } catch (err: unknown) {
            errors.push({
              studentId: t.studentId,
              fullName: t.fullName,
              error:
                err instanceof Error ? err.message : "Lỗi chuyển đổi Slide sang PDF",
            });
          }
        }
      }

      const parts: string[] = [];
      if (builtWasmCount > 0) parts.push(`build mới ${builtWasmCount} game WASM`);
      if (reusedWasmCount > 0) parts.push(`dùng cache ${reusedWasmCount} game`);
      if (unpackedZipCount > 0) parts.push(`giải nén ${unpackedZipCount} gói .zip`);
      if (convertedSlidesCount > 0) parts.push(`chuyển ${convertedSlidesCount} Slide PDF`);

      const summary = aborted
        ? "⚠️ Đã dừng chuẩn bị lớp theo lệnh Dừng khẩn cấp (Stop Bot)."
        : parts.length > 0
          ? `✓ Đã chuẩn bị lớp: ${parts.join(", ")}`
          : "✓ Không có hạng mục nào cần biên dịch/giải nén thêm.";

      return NextResponse.json({
        success: errors.length === 0 && !aborted,
        builtWasmCount,
        reusedWasmCount,
        unpackedZipCount,
        convertedSlidesCount,
        errors,
        message: summary,
      });
    }

    if (action === "INSTALL_PYTHON_DEPS") {
      if (!Array.isArray(body.packages)) {
        return NextResponse.json(
          { success: false, error: "Danh sách gói 'packages' phải là một mảng chuỗi." },
          { status: 400 }
        );
      }

      const packages = body.packages
        .filter((p): p is string => typeof p === "string")
        .map((p) => p.trim())
        .filter(Boolean);

      if (packages.length === 0) {
        return NextResponse.json(
          { success: false, error: "Danh sách thư viện Python cần cài đặt đang rỗng." },
          { status: 400 }
        );
      }

      const res = await installAllowedDemoPythonPackages(packages);
      const status = res.ok
        ? 200
        : res.rejected.length > 0 && res.installed.length === 0
          ? 400
          : 422;

      return NextResponse.json(
        {
          success: res.ok,
          installed: res.installed,
          rejected: res.rejected,
          message: res.message || "",
          ...(res.error ? { error: res.error } : {}),
        },
        { status }
      );
    }

    return NextResponse.json(
      { success: false, error: `Hành động '${action}' không hợp lệ.` },
      { status: 400 }
    );
  } catch (err: unknown) {
    if (err instanceof DemoDayClassNotFoundError) {
      return NextResponse.json(
        { success: false, error: err.message },
        { status: 404 }
      );
    }
    const message =
      err instanceof Error ? err.message : "Lỗi kiểm tra / chuẩn bị lớp Demo Day.";
    return NextResponse.json(
      { success: false, error: message },
      { status: 500 }
    );
  }
}
