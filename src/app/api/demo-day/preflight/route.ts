import path from "node:path";
import { NextResponse } from "next/server";
import { stageZipArchiveToTemp } from "@/lib/demo-day/demo-archive-stager";
import {
  DemoDayClassNotFoundError,
  inspectClassDemoDayState,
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
import {
  getActiveGxGamesSecretValues,
  readStoredGxGamesAuth,
} from "@/lib/gxgames/gxgames-auth";
import { SpckGxGamesDeployer } from "@/lib/gxgames/spck-gxgames-deployer";
import { isGameMakerGxTrack } from "@/lib/local-files/spck-scanner";
import {
  getQueueStopEpoch as getCurrentStopEpoch,
  isQueueEmergencyStopped as isEmergencyStopped,
} from "@/lib/queue/task-queue";
import {
  parseJsonPlainObjectBody,
  validateLocalRequest,
} from "@/lib/security/local-guard";
import { redactSecrets, sanitizeErrorMessage } from "@/lib/security/secret-redactor";

function emergencyStopResponse() {
  return NextResponse.json(
    {
      success: false,
      aborted: true,
      error: "Đã dừng tác vụ theo lệnh Dừng khẩn cấp (Stop Bot).",
    },
    { status: 409 }
  );
}

async function yieldBetweenPrepItems(
  startStopEpoch: number,
  hasMoreItems: boolean
): Promise<boolean> {
  await new Promise<void>((resolve) => setImmediate(resolve));
  if (isEmergencyStopped(startStopEpoch)) return true;
  if (hasMoreItems) {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    await new Promise<void>((resolve) => setImmediate(resolve));
    if (isEmergencyStopped(startStopEpoch)) return true;
  }
  return false;
}

function findGameMakerArchiveRelPath(
  entryOptions: Array<{ value: string; label: string; kind: string }>,
  primaryGameMakerRelPath?: string,
  primaryProductRelPath?: string,
  localFallbackRelPath?: string
): string | null {
  // Always prioritize the canonical primary GameMaker source (which already respects
  // any explicit teacher `.yyp`/`.yyz` override and never degrades to a cached backup).
  for (const cand of [primaryProductRelPath, primaryGameMakerRelPath, localFallbackRelPath]) {
    if (cand) {
      const ext = path.extname(cand).toLowerCase();
      if (ext === ".yyp" || ext === ".yyz") return cand;
    }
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
      const startStopEpoch = getCurrentStopEpoch();
      if (isEmergencyStopped(startStopEpoch)) {
        return NextResponse.json(
          {
            success: false,
            aborted: true,
            error: "Đã dừng chuẩn bị lớp theo lệnh Dừng khẩn cấp (Stop Bot).",
            message: "⚠️ Đã dừng chuẩn bị lớp theo lệnh Dừng khẩn cấp (Stop Bot).",
            builtWasmCount: 0,
            reusedWasmCount: 0,
            unpackedZipCount: 0,
            convertedSlidesCount: 0,
            errors: [],
          },
          { status: 409 }
        );
      }
      const targets = await resolveStudentDemoLaunchTargets(classId);
      if (isEmergencyStopped(startStopEpoch)) {
        return NextResponse.json(
          {
            success: false,
            aborted: true,
            error: "Đã dừng chuẩn bị lớp theo lệnh Dừng khẩn cấp (Stop Bot).",
            message: "⚠️ Đã dừng chuẩn bị lớp theo lệnh Dừng khẩn cấp (Stop Bot).",
            builtWasmCount: 0,
            reusedWasmCount: 0,
            unpackedZipCount: 0,
            convertedSlidesCount: 0,
            errors: [],
          },
          { status: 409 }
        );
      }
      const gmToolchain = getLocalGameMakerWasmToolchainInfo();
      const officeTools = detectLocalSlideOfficeTools();

      let builtWasmCount = 0;
      let reusedWasmCount = 0;
      let unpackedZipCount = 0;
      let convertedSlidesCount = 0;
      let aborted = false;
      const errors: Array<{ studentId: string; fullName: string; error: string }> = [];

      for (let i = 0; i < targets.length; i++) {
        const t = targets[i];
        if (isEmergencyStopped(startStopEpoch)) {
          aborted = true;
          break;
        }
        if (t.item.excluded || !t.studentRootDir) continue;
        let didSyncWork = false;

        // 1. Pre-build GameMaker Offline WASM cache
        if (gmToolchain.installed && t.item.hasGameMakerArchive) {
          const gmRel = findGameMakerArchiveRelPath(
            t.item.entryOptions,
            t.primaryGameMakerRelPath,
            t.item.product.relPath,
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
                error: sanitizeErrorMessage(
                  err instanceof Error ? err : "Lỗi biên dịch GameMaker WASM",
                  getActiveGxGamesSecretValues()
                ),
              });
            }
          }
        }

        if (isEmergencyStopped(startStopEpoch)) {
          aborted = true;
          break;
        }

        // 2. Pre-unpack student .zip archives (for Web / Python zip submissions)
        if (t.scannedZipRelPaths.length > 0 && t.needsZipUnpack) {
          didSyncWork = true;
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
              error: sanitizeErrorMessage(
                err instanceof Error ? err : "Lỗi giải nén gói .zip",
                getActiveGxGamesSecretValues()
              ),
            });
          }
        }

        if (didSyncWork && (await yieldBetweenPrepItems(startStopEpoch, true))) {
          aborted = true;
          break;
        } else if (!didSyncWork && isEmergencyStopped(startStopEpoch)) {
          aborted = true;
          break;
        }

        // 3. Pre-convert local .pptx slides to cached PDF when LibreOffice is available
        if (
          officeTools.libreOfficeExe &&
          t.item.slide.kind === "LOCAL_PPTX" &&
          t.item.slide.relPath
        ) {
          didSyncWork = true;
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
              error: sanitizeErrorMessage(
                err instanceof Error ? err : "Lỗi chuyển đổi Slide sang PDF",
                getActiveGxGamesSecretValues()
              ),
            });
          }
        }

        if (await yieldBetweenPrepItems(startStopEpoch, i < targets.length - 1)) {
          aborted = true;
          break;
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

      return NextResponse.json(
        {
          success: errors.length === 0 && !aborted,
          ...(aborted
            ? {
                aborted: true,
                error: "Đã dừng chuẩn bị lớp theo lệnh Dừng khẩn cấp (Stop Bot).",
              }
            : {}),
          builtWasmCount,
          reusedWasmCount,
          unpackedZipCount,
          convertedSlidesCount,
          errors,
          message: summary,
        },
        { status: aborted ? 409 : 200 }
      );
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

    if (action === "QUICK_REFRESH_STUDENT") {
      const startStopEpoch = getCurrentStopEpoch();
      if (isEmergencyStopped(startStopEpoch)) {
        return emergencyStopResponse();
      }

      const studentId = String(body.studentId || "").trim();
      const targets = await resolveStudentDemoLaunchTargets(classId);
      if (isEmergencyStopped(startStopEpoch)) {
        return emergencyStopResponse();
      }
      const target = targets.find((t) => t.studentId === studentId);
      if (!studentId || !target) {
        return NextResponse.json(
          { success: false, error: "Không tìm thấy học sinh trong lớp." },
          { status: 404 }
        );
      }

      const syncGxGames = body.syncGxGames !== false;
      const gmToolchain = getLocalGameMakerWasmToolchainInfo();
      const officeTools = detectLocalSlideOfficeTools();

      let gxGamesUpdated = false;
      let gxGamesUnchanged = false;
      let gxGamesVersion: string | undefined;
      let gxGamesFallbackNote = "";
      let localWasmUpdated = false;
      let localWasmReady = false;
      let zipUnpacked = false;
      let zipError = "";
      let convertedSlide = false;
      let missingPackages: string[] = [];
      let syntaxErrorsCount = 0;

      // 1. GameMaker: prioritize pushing fresh update to GX.games (same link), fallback to local Offline WASM
      if (target.studentRootDir && target.item.hasGameMakerArchive) {
        const gmRel = findGameMakerArchiveRelPath(
          target.item.entryOptions,
          target.primaryGameMakerRelPath,
          target.item.product.relPath,
          target.item.localFallbackProduct?.relPath
        );
        const storedGxAuth = isGameMakerGxTrack(classId) ? readStoredGxGamesAuth() : null;
        const canDeployGx = Boolean(
          syncGxGames &&
            isGameMakerGxTrack(classId) &&
            storedGxAuth?.selectedStudioId &&
            (storedGxAuth.accessToken || storedGxAuth.refreshToken)
        );

        let shouldBuildLocalWasm = !canDeployGx;
        if (canDeployGx && storedGxAuth?.selectedStudioId) {
          if (isEmergencyStopped(startStopEpoch)) {
            return emergencyStopResponse();
          }
          try {
            const batch = await SpckGxGamesDeployer.deployClassGameMakerToGxGames({
              classId,
              studioId: storedGxAuth.selectedStudioId,
              studentIds: [studentId],
              syncAllUnverifiedSessions: true,
              expectedStopEpoch: startStopEpoch,
              ...(gmRel ? { sourceRelPathOverride: gmRel } : {}),
            });
            if (batch.abortedByEmergencyStop || isEmergencyStopped(startStopEpoch)) {
              return emergencyStopResponse();
            }
            const stuRes = batch.results.find((r) => r.studentId === studentId);
            if (stuRes?.status === "SUCCESS") {
              gxGamesVersion = stuRes.version;
              if (stuRes.skippedUnchanged) {
                gxGamesUnchanged = true;
              } else {
                gxGamesUpdated = true;
              }
            } else {
              gxGamesFallbackNote = redactSecrets(
                stuRes?.errorMessage || "Không đẩy được GX.games",
                getActiveGxGamesSecretValues()
              );
              shouldBuildLocalWasm = true;
            }
          } catch (err: unknown) {
            if (isEmergencyStopped(startStopEpoch)) {
              return emergencyStopResponse();
            }
            gxGamesFallbackNote = redactSecrets(
              err instanceof Error ? err.message : "Không kết nối được GX.games",
              getActiveGxGamesSecretValues()
            );
            shouldBuildLocalWasm = true;
          }
        }

        if (isEmergencyStopped(startStopEpoch)) {
          return emergencyStopResponse();
        }

        if (shouldBuildLocalWasm && gmRel && gmToolchain.installed) {
          try {
            const wasmRes = await buildOrGetGameMakerLocalWasm({
              classId,
              studentId,
              studentRootDir: target.studentRootDir,
              relPath: gmRel,
            });
            localWasmReady = true;
            localWasmUpdated = !wasmRes.reusedCache;
          } catch (err: unknown) {
            if (!gxGamesFallbackNote) {
              gxGamesFallbackNote = redactSecrets(
                err instanceof Error ? err.message : "Lỗi build Offline WASM",
                getActiveGxGamesSecretValues()
              );
            }
          }
        }
      }

      if (isEmergencyStopped(startStopEpoch)) {
        return NextResponse.json(
          {
            success: false,
            error: "Đã dừng tác vụ theo lệnh Dừng khẩn cấp (Stop Bot).",
          },
          { status: 409 }
        );
      }

      // 2. Web / Python .zip archive re-staging (auto-invalidates cache when size/mtimeMs changes)
      if (target.studentRootDir && target.scannedZipRelPaths.length > 0) {
        try {
          const staged = stageZipArchiveToTemp({
            classId,
            studentId,
            studentRootDir: target.studentRootDir,
            relPath: target.scannedZipRelPaths[0],
          });
          zipUnpacked = !staged.reusedCache;
        } catch (err: unknown) {
          zipError = redactSecrets(
            err instanceof Error ? err.message : "Lỗi giải nén gói .zip mới",
            getActiveGxGamesSecretValues()
          );
        }
      }

      if (isEmergencyStopped(startStopEpoch)) {
        return NextResponse.json(
          {
            success: false,
            error: "Đã dừng tác vụ theo lệnh Dừng khẩn cấp (Stop Bot).",
          },
          { status: 409 }
        );
      }

      // 3. Local .pptx slide cache refresh (when LibreOffice is installed)
      if (
        target.studentRootDir &&
        officeTools.libreOfficeExe &&
        target.item.slide.kind === "LOCAL_PPTX" &&
        target.item.slide.relPath
      ) {
        try {
          const safeSlidePath = resolveSafeStudentFile(
            target.studentRootDir,
            target.item.slide.relPath
          );
          const conv = convertPptxToCachedPdfIfPossible(safeSlidePath);
          if (conv && !conv.reusedCache) {
            convertedSlide = true;
          }
        } catch {
          // Non-fatal slide conversion error
        }
      }

      if (isEmergencyStopped(startStopEpoch)) {
        return emergencyStopResponse();
      }

      // 4. Python quick syntax & import check
      if (
        target.studentRootDir &&
        (target.hasPyFiles || target.trackCategory === "PYTHON")
      ) {
        try {
          const scan = scanStudentPythonImports(target.studentRootDir);
          missingPackages = scan.missingAllowlistedPackages;
          syntaxErrorsCount = scan.syntaxErrors.length;
        } catch {
          // Non-fatal scan error
        }
      }

      if (isEmergencyStopped(startStopEpoch)) {
        return emergencyStopResponse();
      }

      const updatedState = await inspectClassDemoDayState(classId);

      if (isEmergencyStopped(startStopEpoch)) {
        return emergencyStopResponse();
      }

      const summaryParts: string[] = [];
      if (gxGamesUpdated) {
        summaryParts.push(
          `đẩy GX.games mới${gxGamesVersion ? ` v${gxGamesVersion}` : ""}`
        );
      } else if (gxGamesUnchanged) {
        summaryParts.push("GX.games đã là bản mới nhất");
      }
      if (localWasmUpdated) {
        summaryParts.push("build mới bản chạy từ máy");
      } else if (localWasmReady) {
        summaryParts.push("bản chạy từ máy đã sẵn sàng");
      }
      if (zipUnpacked) {
        summaryParts.push("giải nén gói .zip mới");
      }
      if (convertedSlide) {
        summaryParts.push("làm mới Slide PDF");
      }
      if (missingPackages.length > 0) {
        summaryParts.push(`thiếu ${missingPackages.join(", ")}`);
      }
      if (syntaxErrorsCount > 0) {
        summaryParts.push(`${syntaxErrorsCount} lỗi cú pháp Python`);
      }

      const combinedWarning = [gxGamesFallbackNote, zipError].filter(Boolean).join(" • ");
      const message = zipError
        ? `⚠️ ${target.fullName}: ${zipError}`
        : summaryParts.length > 0
          ? `✓ ${target.fullName}: ${summaryParts.join(" • ")}`
          : combinedWarning
            ? `⚠️ ${target.fullName}: ${combinedWarning}`
            : `✓ Đã quét mới bài của ${target.fullName}`;

      return NextResponse.json({
        success: !zipError,
        gxGamesUpdated,
        gxGamesUnchanged,
        localWasmUpdated,
        localWasmReady,
        zipUnpacked,
        convertedSlide,
        missingPackages,
        syntaxErrorsCount,
        ...(combinedWarning ? { warning: combinedWarning } : {}),
        ...(zipError ? { error: zipError } : {}),
        message,
        updatedState,
      });
    }

    return NextResponse.json(
      { success: false, error: `Hành động '${action}' không hợp lệ.` },
      { status: 400 }
    );
  } catch (err: unknown) {
    if (err instanceof DemoDayClassNotFoundError) {
      return NextResponse.json(
        {
          success: false,
          error: sanitizeErrorMessage(err, getActiveGxGamesSecretValues()),
        },
        { status: 404 }
      );
    }
    const message = sanitizeErrorMessage(
      err instanceof Error ? err : "Lỗi kiểm tra / chuẩn bị lớp Demo Day.",
      getActiveGxGamesSecretValues()
    );
    return NextResponse.json(
      { success: false, error: message },
      { status: 500 }
    );
  }
}
