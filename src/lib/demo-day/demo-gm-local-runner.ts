/**
 * MINDX AUTOMATION BOT - DEMO DAY OFFLINE GAMEMAKER WASM RUNNER
 * Compiles student GameMaker projects (`.yyz` / `.yyp`) locally into OperaGX WASM bundles
 * via `packageGameMakerToOperaGxZip` (Igor.exe), safely extracts them into an isolated
 * `os.tmpdir()/mindx-demo-gm-wasm/<hash>/` cache (zero mutations to student folders),
 * and serves them through the loopback COOP/COEP preview server (`/gm/<token>/index.html`).
 */

import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import AdmZip from "adm-zip";
import {
  detectLocalGameMakerToolchain,
  ensureGuestLicenseFile,
  extractOrStageGameMakerProject,
  packageGameMakerToOperaGxZip,
  repairMissingSoundFilesInTempProject,
  selectStudentGameMakerSource,
  type GameMakerToolchainInfo,
  type PackagedGameMakerBundle,
  type StudentGameMakerSource,
} from "../gxgames/gamemaker-packager";
import { isSensitiveSecretFile } from "../local-files/spck-scanner";
import { taskQueue } from "../queue/task-queue";
import { assertPathAllowed } from "../security/path-allowlist";
import { redactSecrets } from "../security/secret-redactor";
import { resolveSafeStudentFile } from "./demo-day-launcher";
import { ensureGameMakerWasmPreviewUrl } from "./demo-web-preview-server";

export const GM_WASM_CACHE_ROOT = path.join(os.tmpdir(), "mindx-demo-gm-wasm");

const MAX_WASM_ZIP_ENTRIES = 6000;
const MAX_WASM_SINGLE_ENTRY_BYTES = 250 * 1024 * 1024;
const MAX_WASM_TOTAL_UNCOMPRESSED_BYTES = 900 * 1024 * 1024;
const MAX_WASM_COMPRESSION_RATIO = 100;
const DEFAULT_LOCAL_WASM_TIMEOUT_MS = 180_000;

const MAX_FULL_CONTENT_HASH_BYTES = 16 * 1024 * 1024; // 16 MB full SHA-256 cap
const MAX_GM_CODE_FULL_HASH_BYTES = 64 * 1024 * 1024;
const LARGE_FILE_SAMPLE_BYTES = 64 * 1024; // 64 KB head/mid/tail sampling for >16 MB assets
const MAX_YYP_FINGERPRINT_DEPTH = 16;
const MAX_YYP_FINGERPRINT_FILES = 12_000;

const SKIP_YYP_FINGERPRINT_DIRS = new Set([
  ".git",
  ".svn",
  ".hg",
  ".vscode",
  ".idea",
  ".next",
  ".venv",
  "venv",
  "node_modules",
  "__pycache__",
  "__macosx",
  ".gmcache",
  "_spck_app_shots",
  "_spck_owner_uploads",
  "_spck_youtube_frames",
  "_spck_prev_backup",
  "_spck_temp",
  "_portal_backups",
]);

// Root-only build/temp/cache directories skipped ONLY at project root (`depth === 0`)
// so nested GameMaker asset directories (e.g. `sprites/cache/frame.png`, `objects/build/`,
// `datafiles/temp/`) are consistently fingerprinted and staged across packager, WASM, and IDE.
const ROOT_ONLY_SKIP_YYP_DIRS = new Set([
  "cache",
  "dist",
  "build",
  "temp",
  "tmp",
]);

const SKIP_YYP_FINGERPRINT_FILES = new Set([
  ".ds_store",
  "thumbs.db",
  "desktop.ini",
]);

export function shouldSkipGameMakerProjectDir(name: string, depth: number): boolean {
  if (!name || name.startsWith(".")) return true;
  const lower = name.toLowerCase();
  return (
    lower.startsWith("_spck_") ||
    lower.startsWith("_portal_") ||
    SKIP_YYP_FINGERPRINT_DIRS.has(lower) ||
    (depth === 0 && ROOT_ONLY_SKIP_YYP_DIRS.has(lower))
  );
}

export function shouldSkipGameMakerProjectFile(name: string): boolean {
  if (!name || name.startsWith(".")) return true;
  const lower = name.toLowerCase();
  return SKIP_YYP_FINGERPRINT_FILES.has(lower) || isSensitiveSecretFile(lower);
}

export interface GameMakerSourceFingerprint {
  kind: "yyz" | "yyp";
  fingerprint: string;
  fileCount: number;
  totalBytes: number;
}

export interface GameMakerWasmCacheLookupParams {
  classId: string;
  studentId: string;
  studentRootDir: string;
  relPath: string;
}

export interface BuildGameMakerLocalWasmParams extends GameMakerWasmCacheLookupParams {
  timeoutMs?: number;
}

export interface BuildGameMakerLocalWasmResult {
  wasmDir: string;
  previewUrl: string;
  reusedCache: boolean;
  patchedSoundsCount: number;
  compileMs: number;
}

interface WasmReadyMeta {
  sourcePath?: string;
  sourceKind?: "yyz" | "yyp";
  sourceFingerprint?: string;
  fileCount?: number;
  size?: number;
  mtimeMs?: number;
  patchedSoundsCount?: number;
  compiledAt?: string;
}

const g = globalThis as unknown as {
  __mindxDemoGmWasmInFlight?: Map<string, Promise<BuildGameMakerLocalWasmResult>>;
};

function getInFlightMap(): Map<string, Promise<BuildGameMakerLocalWasmResult>> {
  if (!g.__mindxDemoGmWasmInFlight) {
    g.__mindxDemoGmWasmInFlight = new Map();
  }
  return g.__mindxDemoGmWasmInFlight;
}

function normalizePathKey(p: string): string {
  return process.platform === "win32" ? p.toLowerCase() : p;
}

function isSameFilePath(a: string | undefined | null, b: string | undefined | null): boolean {
  if (!a || !b) return false;
  try {
    const realA = fs.realpathSync(a);
    const realB = fs.realpathSync(b);
    return normalizePathKey(realA) === normalizePathKey(realB);
  } catch {
    return normalizePathKey(path.resolve(a)) === normalizePathKey(path.resolve(b));
  }
}

function hashFileContentSync(
  filePath: string,
  size: number,
  mtimeMs: number,
  extLower: string
): string {
  const isGmCodeText = extLower === ".yyp" || extLower === ".yy" || extLower === ".gml";
  const fullHashLimit = isGmCodeText ? MAX_GM_CODE_FULL_HASH_BYTES : MAX_FULL_CONTENT_HASH_BYTES;

  if (size <= fullHashLimit) {
    const hash = crypto.createHash("sha256");
    if (size <= 1024 * 1024) {
      hash.update(fs.readFileSync(filePath));
    } else {
      const fd = fs.openSync(filePath, "r");
      try {
        const chunk = Buffer.allocUnsafe(64 * 1024);
        let bytesRead = 0;
        while ((bytesRead = fs.readSync(fd, chunk, 0, chunk.length, null)) > 0) {
          hash.update(bytesRead === chunk.length ? chunk : chunk.subarray(0, bytesRead));
        }
      } finally {
        fs.closeSync(fd);
      }
    }
    return `full:${hash.digest("hex")}`;
  }

  // Fast bounded sampling for very large binary assets (>16 MB): head + middle + tail + size + mtime
  const hash = crypto.createHash("sha256");
  hash.update(`sampled\0${size}\0${Math.trunc(mtimeMs)}\0`);
  const fd = fs.openSync(filePath, "r");
  try {
    const sampleBuf = Buffer.allocUnsafe(LARGE_FILE_SAMPLE_BYTES);
    const offsets = [
      0,
      Math.max(0, Math.floor((size - LARGE_FILE_SAMPLE_BYTES) / 2)),
      Math.max(0, size - LARGE_FILE_SAMPLE_BYTES),
    ];
    for (const pos of offsets) {
      const len = Math.min(LARGE_FILE_SAMPLE_BYTES, Math.max(0, size - pos));
      if (len <= 0) continue;
      const readLen = fs.readSync(fd, sampleBuf, 0, len, pos);
      if (readLen > 0) {
        hash.update(readLen === sampleBuf.length ? sampleBuf : sampleBuf.subarray(0, readLen));
      }
    }
  } finally {
    fs.closeSync(fd);
  }
  return `sampled:${size}:${Math.trunc(mtimeMs)}:${hash.digest("hex")}`;
}

/**
 * Computes a deterministic source fingerprint for a GameMaker `.yyz` archive or `.yyp` project tree.
 * - For `.yyz`: hashes file content (or fast head/mid/tail + size + mtime for >16 MB archives).
 * - For `.yyp`: recursively walks the `.yyp` project directory (skipping symlinks/junctions and
 *   non-source cache/temp/VCS dirs) and hashes `.yyp`, `.yy`, `.gml`, and all project assets
 *   (sprites, sounds, rooms, scripts, datafiles, etc.) by relative path, size, and SHA-256 content
 *   so even same-length, same-millisecond edits reliably invalidate stale WASM cache entries.
 */
export function computeGameMakerSourceFingerprint(
  safeFile: string
): GameMakerSourceFingerprint {
  const allowedFile = assertPathAllowed(safeFile);
  const srcStat = fs.lstatSync(allowedFile);
  if (srcStat.isSymbolicLink() || !srcStat.isFile()) {
    throw new Error("[Security Exception] Tệp dự án GameMaker không hợp lệ hoặc là symlink.");
  }

  const ext = path.extname(allowedFile).toLowerCase();
  if (ext === ".yyz") {
    const fileSig = hashFileContentSync(allowedFile, srcStat.size, srcStat.mtimeMs, ext);
    const digest = crypto
      .createHash("sha256")
      .update(`yyz-v1\0${srcStat.size}\0${fileSig}`)
      .digest("hex");
    return {
      kind: "yyz",
      fingerprint: `yyz:${digest}`,
      fileCount: 1,
      totalBytes: srcStat.size,
    };
  }

  if (ext !== ".yyp") {
    throw new Error("Tệp không phải dự án GameMaker (.yyz hoặc .yyp).");
  }

  const projectDir = assertPathAllowed(path.dirname(allowedFile));
  const dirStat = fs.lstatSync(projectDir);
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw new Error("[Security Exception] Thư mục dự án .yyp không hợp lệ hoặc là symlink.");
  }

  const collected: Array<{
    relPath: string;
    fullPath: string;
    size: number;
    mtimeMs: number;
    extLower: string;
  }> = [];

  const walk = (currentDir: string, relPrefix: string, depth: number) => {
    if (depth > MAX_YYP_FINGERPRINT_DEPTH) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(currentDir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      const name = entry.name;
      if (!name || name.startsWith(".")) continue;
      const fullPath = path.join(currentDir, name);

      let lst: fs.Stats;
      try {
        lst = fs.lstatSync(fullPath);
      } catch {
        continue;
      }
      if (lst.isSymbolicLink()) continue;

      if (lst.isDirectory()) {
        if (shouldSkipGameMakerProjectDir(name, depth)) {
          continue;
        }
        const nextPrefix = relPrefix ? `${relPrefix}/${name}` : name;
        walk(fullPath, nextPrefix, depth + 1);
      } else if (lst.isFile()) {
        if (shouldSkipGameMakerProjectFile(name)) continue;
        if (collected.length >= MAX_YYP_FINGERPRINT_FILES) {
          throw new Error(
            `Thư mục dự án GameMaker vượt quá giới hạn ${MAX_YYP_FINGERPRINT_FILES} tệp.`
          );
        }
        const relPath = relPrefix ? `${relPrefix}/${name}` : name;
        collected.push({
          relPath,
          fullPath,
          size: lst.size,
          mtimeMs: lst.mtimeMs,
          extLower: path.extname(name).toLowerCase(),
        });
      }
    }
  };

  walk(projectDir, "", 0);
  collected.sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));

  const treeHasher = crypto.createHash("sha256");
  treeHasher.update(`yyp-tree-v1\0${path.basename(allowedFile)}\n`);
  let totalBytes = 0;
  for (const item of collected) {
    const fileSig = hashFileContentSync(
      item.fullPath,
      item.size,
      item.mtimeMs,
      item.extLower
    );
    treeHasher.update(`F\0${item.relPath}\0${item.size}\0${fileSig}\n`);
    totalBytes += item.size;
  }

  return {
    kind: "yyp",
    fingerprint: `yyp:${treeHasher.digest("hex")}`,
    fileCount: collected.length,
    totalBytes,
  };
}

export function computeGameMakerWasmCacheKey(
  classId: string,
  studentId: string,
  safeFile: string,
  sourceFingerprint: string
): string {
  return crypto
    .createHash("sha256")
    .update(`${classId.toUpperCase()}|${studentId}|${safeFile}|${sourceFingerprint}`)
    .digest("hex")
    .slice(0, 16);
}

function isEmergencyStopped(): boolean {
  return (
    taskQueue.getStatus().isStopped ||
    (process as unknown as { __mindxQueueStopped?: boolean })?.__mindxQueueStopped === true
  );
}

function killProcessTree(pid: number | undefined): void {
  if (!pid || pid <= 0) return;
  try {
    if (process.platform === "win32") {
      execFileSync("taskkill", ["/T", "/F", "/PID", String(pid)], {
        stdio: "ignore",
        windowsHide: true,
      });
    } else {
      process.kill(pid, "SIGKILL");
    }
  } catch {
    // Process may have already exited
  }
}

function readValidWasmCacheEntry(
  cacheKey: string,
  safeFile: string,
  stat: fs.Stats,
  sourceFp: GameMakerSourceFingerprint
): { wasmDir: string; patchedSoundsCount: number } | null {
  const wasmDir = path.join(GM_WASM_CACHE_ROOT, cacheKey);
  const readyPath = path.join(wasmDir, ".ready.json");
  if (!fs.existsSync(readyPath)) return null;

  try {
    const dirStat = fs.lstatSync(wasmDir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return null;

    const readyStat = fs.lstatSync(readyPath);
    if (readyStat.isSymbolicLink() || !readyStat.isFile()) return null;

    const meta = JSON.parse(fs.readFileSync(readyPath, "utf8")) as WasmReadyMeta;
    if (
      meta.sourcePath !== safeFile ||
      meta.sourceKind !== sourceFp.kind ||
      !meta.sourceFingerprint ||
      meta.sourceFingerprint !== sourceFp.fingerprint ||
      (sourceFp.kind === "yyz" && meta.size !== stat.size)
    ) {
      return null;
    }

    const indexHtmlPath = path.join(wasmDir, "index.html");
    const indexStat = fs.lstatSync(indexHtmlPath);
    if (indexStat.isSymbolicLink() || !indexStat.isFile() || indexStat.size <= 0) {
      return null;
    }

    const realCacheRoot = fs.realpathSync(GM_WASM_CACHE_ROOT);
    const realWasmDir = fs.realpathSync(wasmDir);
    const normRoot = normalizePathKey(realCacheRoot);
    const normDir = normalizePathKey(realWasmDir);
    const prefix = normRoot.endsWith(path.sep) ? normRoot : normRoot + path.sep;
    if (!normDir.startsWith(prefix)) {
      return null;
    }

    return {
      wasmDir: realWasmDir,
      patchedSoundsCount: Math.max(0, Number(meta.patchedSoundsCount || 0)),
    };
  } catch {
    return null;
  }
}

/**
 * Synchronous check for an already-compiled GameMaker WASM cache directory
 * inside `os.tmpdir()/mindx-demo-gm-wasm/<sha256-16>/` matching `sourcePath + sourceFingerprint`
 * (full project-tree fingerprint for `.yyp` projects, content fingerprint for `.yyz`)
 * and containing a valid `index.html`.
 */
export function getCachedGameMakerWasmDir(
  params: GameMakerWasmCacheLookupParams
): string | null {
  let safeFile: string;
  let stat: fs.Stats;
  let sourceFp: GameMakerSourceFingerprint;
  try {
    safeFile = resolveSafeStudentFile(params.studentRootDir, params.relPath);
    const ext = path.extname(safeFile).toLowerCase();
    if (ext !== ".yyz" && ext !== ".yyp") return null;
    stat = fs.statSync(safeFile);
    sourceFp = computeGameMakerSourceFingerprint(safeFile);
  } catch {
    return null;
  }

  const cacheKey = computeGameMakerWasmCacheKey(
    params.classId,
    params.studentId,
    safeFile,
    sourceFp.fingerprint
  );
  const hit = readValidWasmCacheEntry(cacheKey, safeFile, stat, sourceFp);
  return hit ? hit.wasmDir : null;
}

/**
 * Exposes local GameMaker OperaGX toolchain detection for Demo Day pre-flight checks.
 */
export function getLocalGameMakerWasmToolchainInfo(): GameMakerToolchainInfo {
  return detectLocalGameMakerToolchain();
}

/**
 * Safely extracts an OperaGX WASM `.zip` buffer into `targetDir` with full Zip Slip,
 * symlink, sensitive-file, entry-count, compression-ratio, and inflated-byte guards.
 */
function extractOperaGxZipBufferSafe(zipBuffer: Buffer, targetDir: string): void {
  const zip = new AdmZip(zipBuffer);
  const entries = zip.getEntries();
  if (entries.length === 0) {
    throw new Error("Gói biên dịch GameMaker WASM bị rỗng.");
  }
  if (entries.length > MAX_WASM_ZIP_ENTRIES) {
    throw new Error(
      `Gói biên dịch GameMaker WASM chứa quá nhiều tệp (${entries.length} > ${MAX_WASM_ZIP_ENTRIES}).`
    );
  }

  let declaredTotal = 0;
  for (const entry of entries) {
    const rawName = String(entry.entryName || "").replace(/\\/g, "/");
    if (
      !rawName ||
      rawName.includes("\0") ||
      rawName.startsWith("/") ||
      /^[a-z]:/i.test(rawName)
    ) {
      throw new Error(
        `[Security Exception] Đường dẫn không hợp lệ trong gói GameMaker WASM (Zip Slip): '${rawName}'.`
      );
    }
    const segs = rawName.split("/").filter(Boolean);
    if (segs.some((seg) => seg === "." || seg === "..")) {
      throw new Error(
        `[Security Exception] Phát hiện đường dẫn vượt cấp '..' trong gói GameMaker WASM: '${rawName}'.`
      );
    }

    const unixMode = (entry.header.attr >>> 16) & 0o170000;
    if (unixMode === 0o120000) {
      throw new Error(
        `[Security Exception] Gói GameMaker WASM chứa symlink không an toàn: '${rawName}'.`
      );
    }

    if (entry.isDirectory) continue;

    const baseLower = segs[segs.length - 1].toLowerCase();
    if (isSensitiveSecretFile(baseLower)) {
      throw new Error(
        `[Security Exception] Chặn tệp nhạy cảm trong gói GameMaker WASM: '${rawName}'.`
      );
    }

    const declaredSize = Number(entry.header?.size ?? 0);
    const compressedSize = Number(entry.header?.compressedSize ?? 0);
    if (
      !Number.isFinite(declaredSize) ||
      declaredSize < 0 ||
      declaredSize > MAX_WASM_SINGLE_ENTRY_BYTES
    ) {
      throw new Error(`Tệp '${rawName}' trong gói GameMaker WASM vượt quá giới hạn 250 MB.`);
    }
    declaredTotal += declaredSize;
    if (declaredTotal > MAX_WASM_TOTAL_UNCOMPRESSED_BYTES) {
      throw new Error("Tổng dung lượng giải nén GameMaker WASM vượt quá giới hạn 900 MB.");
    }
    if (
      declaredSize > 5 * 1024 * 1024 &&
      compressedSize > 0 &&
      declaredSize / compressedSize > MAX_WASM_COMPRESSION_RATIO
    ) {
      throw new Error("Phát hiện tỷ lệ nén bất thường trong gói GameMaker WASM.");
    }
  }

  fs.mkdirSync(targetDir, { recursive: true });
  const realTargetDir = fs.realpathSync(targetDir);
  const normTargetPrefix = normalizePathKey(realTargetDir).endsWith(path.sep)
    ? normalizePathKey(realTargetDir)
    : normalizePathKey(realTargetDir) + path.sep;

  let actualTotalBytes = 0;
  for (const entry of entries) {
    const segs = String(entry.entryName || "")
      .replace(/\\/g, "/")
      .split("/")
      .filter(Boolean);
    if (segs.length === 0) continue;

    const destPath = path.resolve(realTargetDir, ...segs);
    const normDest = normalizePathKey(destPath);
    if (!normDest.startsWith(normTargetPrefix)) {
      throw new Error(
        `[Security Exception] Đường dẫn giải nén '${entry.entryName}' thoát khỏi thư mục cache WASM.`
      );
    }

    if (entry.isDirectory) {
      fs.mkdirSync(destPath, { recursive: true });
      continue;
    }

    const remainingBudget = MAX_WASM_TOTAL_UNCOMPRESSED_BYTES - actualTotalBytes;
    const entryCap = Math.min(remainingBudget, MAX_WASM_SINGLE_ENTRY_BYTES);
    if (entryCap <= 0) {
      throw new Error("Dung lượng giải nén GameMaker WASM vượt quá giới hạn 900 MB.");
    }

    let data: Buffer;
    const method = Number(entry.header?.method ?? 0);
    if (method === 0) {
      const raw = entry.getCompressedData();
      if (raw.length > entryCap) {
        throw new Error("Dung lượng giải nén GameMaker WASM vượt quá giới hạn an toàn.");
      }
      data = raw;
    } else if (method === 8) {
      const compressed = entry.getCompressedData();
      try {
        data = zlib.inflateRawSync(compressed, { maxOutputLength: entryCap });
      } catch {
        throw new Error("Dung lượng giải nén GameMaker WASM vượt quá giới hạn an toàn.");
      }
    } else {
      data = entry.getData();
      if (data.length > entryCap) {
        throw new Error("Dung lượng giải nén GameMaker WASM vượt quá giới hạn an toàn.");
      }
    }

    actualTotalBytes += data.length;
    if (actualTotalBytes > MAX_WASM_TOTAL_UNCOMPRESSED_BYTES) {
      throw new Error("Tổng dung lượng giải nén GameMaker WASM vượt quá giới hạn 900 MB.");
    }

    fs.mkdirSync(path.dirname(destPath), { recursive: true });
    fs.writeFileSync(destPath, data);
  }

  const indexHtmlPath = path.join(realTargetDir, "index.html");
  if (!fs.existsSync(indexHtmlPath) || !fs.statSync(indexHtmlPath).isFile()) {
    throw new Error("Gói biên dịch GameMaker WASM không có tệp index.html ở thư mục gốc.");
  }
}

/**
 * Fallback compiler for the rare case where a teacher explicitly chooses a secondary `.yyz` or `.yyp`
 * in the same folder that `selectStudentGameMakerSource()` would not select by default.
 * Reuses all packager primitives (`detectLocalGameMakerToolchain`, `ensureGuestLicenseFile`,
 * `extractOrStageGameMakerProject`, `repairMissingSoundFilesInTempProject`) on an isolated temp dir.
 */
async function compileSpecificGameMakerSourceToZip(params: {
  safeRoot: string;
  safeFile: string;
  relPath: string;
  stat: fs.Stats;
  timeoutMs: number;
}): Promise<PackagedGameMakerBundle> {
  if (isEmergencyStopped()) {
    throw new Error("Đã dừng biên dịch GameMaker theo lệnh Dừng khẩn cấp (Stop Bot).");
  }

  const toolchain = detectLocalGameMakerToolchain();
  if (!toolchain.installed || !toolchain.igorPath || !toolchain.runtimeDir) {
    throw new Error(
      toolchain.reason ||
        "Chưa tìm thấy GameMaker Runtime (Igor.exe + module OperaGX) trên máy tính."
    );
  }

  const licensePath = await ensureGuestLicenseFile(toolchain.igorPath);
  const ext = path.extname(params.safeFile).toLowerCase();
  const source: StudentGameMakerSource = {
    kind: ext === ".yyz" ? "yyz" : "yyp",
    fullPath: params.safeFile,
    relPath: params.relPath,
    depth: params.relPath.replace(/\\/g, "/").split("/").length - 1,
    inDraft: false,
    mtimeMs: params.stat.mtimeMs || 0,
    sizeBytes: params.stat.size || 0,
  };

  const tempWorkDir = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-demo-gm-build-"));
  const startedAt = Date.now();

  try {
    const tempSrcDir = path.join(tempWorkDir, "src");
    const tempCacheDir = path.join(tempWorkDir, "cache");
    const tempOutDir = path.join(tempWorkDir, "out");
    fs.mkdirSync(tempSrcDir, { recursive: true });
    fs.mkdirSync(path.join(tempCacheDir, "output"), { recursive: true });
    fs.mkdirSync(tempOutDir, { recursive: true });

    const { yypPath, projectRootDir } = extractOrStageGameMakerProject(source, tempSrcDir);
    const soundRepair = repairMissingSoundFilesInTempProject(projectRootDir);

    const safeStem =
      path
        .parse(yypPath)
        .name.replace(/[^a-zA-Z0-9_-]/g, "_")
        .slice(0, 48) || "game";
    const outZipPath = path.join(tempOutDir, `${safeStem}.zip`);
    const outWinPath = path.join(tempCacheDir, "output", `${safeStem}.win`);

    const igorArgs = [
      "-rp",
      toolchain.runtimeDir,
      "-cache",
      tempCacheDir,
      "-project",
      yypPath,
      "-runtime",
      "VM",
      "-of",
      outWinPath,
      "-lf",
      licensePath,
      ...(toolchain.prefabsDir ? ["-prefabs", toolchain.prefabsDir] : []),
      ...(toolchain.projectToolPath ? ["-projectool", toolchain.projectToolPath] : []),
      "-jsonErrors",
      "-tf",
      outZipPath,
      "-packagetype",
      "OperaGXPackage_Zip",
      "--",
      "operagx",
      "Package",
    ];

    const res = await new Promise<{ exitCode: number | null; stdout: string; stderr: string }>(
      (resolve, reject) => {
        const child = spawn(toolchain.igorPath, igorArgs, {
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
          shell: false,
        });

        let stdout = "";
        let stderr = "";
        let settled = false;

        const cleanup = () => {
          clearInterval(abortTimer);
          clearTimeout(timeoutTimer);
        };

        child.stdout?.on("data", (c: Buffer | string) => {
          stdout += String(c);
          if (stdout.length > 256_000) stdout = stdout.slice(-256_000);
        });
        child.stderr?.on("data", (c: Buffer | string) => {
          stderr += String(c);
          if (stderr.length > 256_000) stderr = stderr.slice(-256_000);
        });

        const abortTimer = setInterval(() => {
          if (isEmergencyStopped() && !settled) {
            settled = true;
            cleanup();
            killProcessTree(child.pid);
            reject(new Error("Đã dừng biên dịch GameMaker theo lệnh Dừng khẩn cấp (Stop Bot)."));
          }
        }, 500);
        abortTimer.unref?.();

        const timeoutTimer = setTimeout(() => {
          if (!settled) {
            settled = true;
            cleanup();
            killProcessTree(child.pid);
            reject(
              new Error(
                `Quá thời gian biên dịch GameMaker (${Math.round(params.timeoutMs / 1000)}s).`
              )
            );
          }
        }, params.timeoutMs);
        timeoutTimer.unref?.();

        child.once("error", (err) => {
          if (!settled) {
            settled = true;
            cleanup();
            reject(err);
          }
        });
        child.once("close", (code) => {
          if (!settled) {
            settled = true;
            cleanup();
            resolve({ exitCode: code, stdout, stderr });
          }
        });
      }
    );

    if (res.exitCode !== 0 || !fs.existsSync(outZipPath)) {
      const tail = redactSecrets(`${res.stdout}\n${res.stderr}`.trim().slice(-320).replace(/\s+/g, " "));
      throw new Error(
        `Biên dịch GameMaker sang WASM thất bại (mã thoát ${res.exitCode ?? "?"})${tail ? `: ${tail}` : "."}`
      );
    }

    const zipBuffer = fs.readFileSync(outZipPath);
    if (zipBuffer.length <= 0) {
      throw new Error("Tệp gói GameMaker WASM tạo ra bị rỗng (0 byte).");
    }

    return {
      zipBuffer,
      zipFileName: `${safeStem}.zip`,
      zipSizeBytes: zipBuffer.length,
      sourceRelPath: source.relPath,
      patchedSoundsCount: soundRepair.patchedCount,
      patchedSoundNames: soundRepair.patchedNames,
      compileMs: Date.now() - startedAt,
    };
  } finally {
    try {
      fs.rmSync(tempWorkDir, { recursive: true, force: true });
    } catch {
      // Ignore temp cleanup failure
    }
  }
}

/**
 * Returns a loopback COOP/COEP preview URL for a student's GameMaker project (`.yyz` / `.yyp`),
 * reusing the cached WASM build in `os.tmpdir()/mindx-demo-gm-wasm/<hash>/` when unchanged,
 * or compiling locally via `Igor.exe` (`packageGameMakerToOperaGxZip`) on cache miss.
 */
export async function buildOrGetGameMakerLocalWasm(
  params: BuildGameMakerLocalWasmParams
): Promise<BuildGameMakerLocalWasmResult> {
  const safeFile = resolveSafeStudentFile(params.studentRootDir, params.relPath);
  const ext = path.extname(safeFile).toLowerCase();
  if (ext !== ".yyz" && ext !== ".yyp") {
    throw new Error("Tệp không phải dự án GameMaker (.yyz hoặc .yyp).");
  }

  const stat = fs.statSync(safeFile);
  const sourceFp = computeGameMakerSourceFingerprint(safeFile);
  const cacheKey = computeGameMakerWasmCacheKey(
    params.classId,
    params.studentId,
    safeFile,
    sourceFp.fingerprint
  );

  // Fast cache hit path
  const hit = readValidWasmCacheEntry(cacheKey, safeFile, stat, sourceFp);
  if (hit) {
    const previewUrl = await ensureGameMakerWasmPreviewUrl(hit.wasmDir);
    return {
      wasmDir: hit.wasmDir,
      previewUrl,
      reusedCache: true,
      patchedSoundsCount: hit.patchedSoundsCount,
      compileMs: 0,
    };
  }

  // Deduplicate concurrent compiles for the exact same student project
  const inFlight = getInFlightMap();
  const existingBuild = inFlight.get(cacheKey);
  if (existingBuild) {
    return existingBuild;
  }

  const buildPromise = (async (): Promise<BuildGameMakerLocalWasmResult> => {
    const toolchain = detectLocalGameMakerToolchain();
    if (!toolchain.installed || !toolchain.igorPath || !toolchain.runtimeDir) {
      throw new Error(
        toolchain.reason ||
          "Chưa tìm thấy GameMaker Runtime (Igor.exe + module OperaGX) trên máy tính."
      );
    }

    const safeRoot = assertPathAllowed(params.studentRootDir);
    const timeoutMs = params.timeoutMs ?? DEFAULT_LOCAL_WASM_TIMEOUT_MS;

    // Prefer calling packageGameMakerToOperaGxZip directly when its source selection matches safeFile
    const rootSelected = selectStudentGameMakerSource(safeRoot);
    const parentDir = path.dirname(safeFile);
    let bundle: PackagedGameMakerBundle;

    if (rootSelected && isSameFilePath(rootSelected.fullPath, safeFile)) {
      bundle = await packageGameMakerToOperaGxZip({
        studentFolderPath: safeRoot,
        timeoutMs,
      });
    } else if (
      normalizePathKey(path.resolve(parentDir)) !== normalizePathKey(path.resolve(safeRoot)) &&
      isSameFilePath(selectStudentGameMakerSource(parentDir)?.fullPath, safeFile)
    ) {
      bundle = await packageGameMakerToOperaGxZip({
        studentFolderPath: parentDir,
        timeoutMs,
      });
    } else {
      bundle = await compileSpecificGameMakerSourceToZip({
        safeRoot,
        safeFile,
        relPath: params.relPath,
        stat,
        timeoutMs,
      });
    }

    fs.mkdirSync(GM_WASM_CACHE_ROOT, { recursive: true });
    const wasmDir = path.join(GM_WASM_CACHE_ROOT, cacheKey);
    const readyPath = path.join(wasmDir, ".ready.json");

    fs.rmSync(wasmDir, { recursive: true, force: true });
    fs.mkdirSync(wasmDir, { recursive: true });

    try {
      extractOperaGxZipBufferSafe(bundle.zipBuffer, wasmDir);
      fs.writeFileSync(
        readyPath,
        JSON.stringify({
          sourcePath: safeFile,
          sourceKind: sourceFp.kind,
          sourceFingerprint: sourceFp.fingerprint,
          fileCount: sourceFp.fileCount,
          size: stat.size,
          mtimeMs: stat.mtimeMs,
          patchedSoundsCount: bundle.patchedSoundsCount,
          compiledAt: new Date().toISOString(),
        }),
        "utf8"
      );

      const realWasmDir = fs.realpathSync(wasmDir);
      const previewUrl = await ensureGameMakerWasmPreviewUrl(realWasmDir);
      return {
        wasmDir: realWasmDir,
        previewUrl,
        reusedCache: false,
        patchedSoundsCount: bundle.patchedSoundsCount,
        compileMs: bundle.compileMs,
      };
    } catch (err) {
      try {
        fs.rmSync(wasmDir, { recursive: true, force: true });
      } catch {
        // Ignore cleanup error
      }
      throw err;
    }
  })();

  inFlight.set(cacheKey, buildPromise);
  try {
    return await buildPromise;
  } finally {
    inFlight.delete(cacheKey);
  }
}
