/**
 * MINDX AUTOMATION BOT - LOCAL GAMEMAKER OPERAGX (.ZIP) PACKAGER
 * Compiles student GameMaker projects (.yyz / .yyp) into GX.games-ready
 * OperaGXPackage_Zip bundles locally using installed GameMaker Igor.exe (VM mode),
 * with automatic silent-WAV repair on an isolated os.tmpdir() copy (never mutating student files).
 */

import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import AdmZip from "adm-zip";
import { resolveConfigDir } from "../db/json-config";
import { taskQueue } from "../queue/task-queue";
import { assertPathAllowed } from "../security/path-allowlist";
import { redactSecrets } from "../security/secret-redactor";

const GM_GUEST_ACCESS_KEY = "09bdd0bc8c2f6cce3391a16679ede918";
const GUEST_LICENSE_RENEW_THRESHOLD_MS = 7 * 24 * 60 * 60 * 1000;

const MAX_STAGE_ENTRIES = 6000;
const MAX_SINGLE_STAGE_ENTRY_BYTES = 150 * 1024 * 1024;
const MAX_TOTAL_STAGE_UNCOMPRESSED_BYTES = 900 * 1024 * 1024;
const MAX_OUTPUT_BUNDLE_BYTES = 1024 * 1024 * 1024; // 1 GB GX.games cap
const DEFAULT_COMPILE_TIMEOUT_MS = 180_000;
const DEFAULT_LICENSE_TIMEOUT_MS = 30_000;

const SKIP_STAGE_DIRS = new Set([
  ".git",
  ".svn",
  ".hg",
  ".vscode",
  ".idea",
  "node_modules",
  "__pycache__",
  ".venv",
  "venv",
  "dist",
  "build",
  "_spck_app_shots",
  "_spck_owner_uploads",
  "_spck_youtube_frames",
  "_spck_prev_backup",
  "_spck_temp",
  "_portal_backups",
]);

const DRAFT_DIR_REGEX = /^(draf|draft|drafts|backup|backups|old|temp|tmp|archive)$/i;

export interface GameMakerToolchainInfo {
  installed: boolean;
  runtimeVersion: string;
  runtimeDir: string;
  igorPath: string;
  projectToolPath: string;
  prefabsDir: string;
  reason?: string;
}

export interface StudentGameMakerSource {
  kind: "yyz" | "yyp";
  fullPath: string;
  relPath: string;
  depth: number;
  inDraft: boolean;
  mtimeMs: number;
  sizeBytes: number;
}

export interface PackagedGameMakerBundle {
  zipBuffer: Buffer;
  zipFileName: string;
  zipSizeBytes: number;
  sourceRelPath: string;
  patchedSoundsCount: number;
  patchedSoundNames: string[];
  compileMs: number;
}

function isEmergencyStopped(): boolean {
  return (
    taskQueue.getStatus().isStopped ||
    (process as unknown as { __mindxQueueStopped?: boolean })?.__mindxQueueStopped === true
  );
}

function assertNotEmergencyStopped(): void {
  if (isEmergencyStopped()) {
    throw new Error("Đã dừng đóng gói GameMaker theo lệnh Dừng khẩn cấp (Stop Bot).");
  }
}

function assertInsideTempDir(baseDir: string, targetPath: string): string {
  const realBase = fs.existsSync(baseDir) ? fs.realpathSync(baseDir) : path.resolve(baseDir);
  const resolvedTarget = path.resolve(targetPath);
  const normBase = process.platform === "win32" ? realBase.toLowerCase() : realBase;
  const normTarget = process.platform === "win32" ? resolvedTarget.toLowerCase() : resolvedTarget;
  const sep = process.platform === "win32" ? path.sep.toLowerCase() : path.sep;
  if (normTarget !== normBase && !normTarget.startsWith(normBase + sep)) {
    throw new Error(
      `[Security Exception] Đường dẫn giải nén '${targetPath}' thoát khỏi thư mục tạm cho phép.`
    );
  }
  return resolvedTarget;
}

function compareSemverDesc(a: string, b: string): number {
  const pa = a.replace(/^runtime-/i, "").split(".").map((n) => parseInt(n, 10) || 0);
  const pb = b.replace(/^runtime-/i, "").split(".").map((n) => parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const diff = (pb[i] ?? 0) - (pa[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return b.localeCompare(a, "en");
}

function findProjectToolInBaseDir(gmDataDir: string): string {
  const pluginsDir = path.join(gmDataDir, "Plugins");
  const direct = path.join(
    pluginsDir,
    "@gm-tools-project-tool-win-x64",
    "ProjectTool.exe"
  );
  if (fs.existsSync(direct)) return direct;
  if (!fs.existsSync(pluginsDir)) return "";
  try {
    for (const entry of fs.readdirSync(pluginsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const cand = path.join(pluginsDir, entry.name, "ProjectTool.exe");
      if (fs.existsSync(cand)) return cand;
    }
  } catch {
    // ignore scan errors
  }
  return "";
}

function resolveIgorInRuntimeDir(runtimeDir: string): string {
  const winIgor = path.join(runtimeDir, "bin", "igor", "windows", "x64", "Igor.exe");
  if (fs.existsSync(winIgor)) return winIgor;
  const altWinIgor = path.join(runtimeDir, "bin", "igor", "windows", "Igor.exe");
  if (fs.existsSync(altWinIgor)) return altWinIgor;
  const unixIgor = path.join(runtimeDir, "bin", "igor", "linux", "x64", "Igor");
  if (fs.existsSync(unixIgor)) return unixIgor;
  return "";
}

function isValidOperaGxRuntimeDir(runtimeDir: string): boolean {
  if (!runtimeDir || !fs.existsSync(runtimeDir)) return false;
  const wasmRunner = path.join(runtimeDir, "operagx", "runner.wasm");
  const igor = resolveIgorInRuntimeDir(runtimeDir);
  return fs.existsSync(wasmRunner) && Boolean(igor);
}

/**
 * Auto-detects installed GameMaker runtime with OperaGX module and Igor.exe.
 * Supports optional env overrides (`GAMEMAKER_RUNTIME_DIR`, `GAMEMAKER_IGOR_PATH`,
 * `GAMEMAKER_PROJECT_TOOL_PATH`, `GAMEMAKER_PREFABS_DIR`).
 */
export function detectLocalGameMakerToolchain(): GameMakerToolchainInfo {
  const envRuntimeDir = String(process.env.GAMEMAKER_RUNTIME_DIR || "").trim();
  const envIgorPath = String(process.env.GAMEMAKER_IGOR_PATH || "").trim();
  const envProjectTool = String(process.env.GAMEMAKER_PROJECT_TOOL_PATH || "").trim();
  const envPrefabsDir = String(process.env.GAMEMAKER_PREFABS_DIR || "").trim();

  if (envRuntimeDir) {
    const resolvedRt = path.resolve(envRuntimeDir);
    const igorPath = envIgorPath
      ? path.resolve(envIgorPath)
      : resolveIgorInRuntimeDir(resolvedRt);
    const hasWasm = fs.existsSync(path.join(resolvedRt, "operagx", "runner.wasm"));
    if (fs.existsSync(resolvedRt) && hasWasm && igorPath && fs.existsSync(igorPath)) {
      return {
        installed: true,
        runtimeVersion: path.basename(resolvedRt).replace(/^runtime-/i, ""),
        runtimeDir: resolvedRt,
        igorPath,
        projectToolPath: envProjectTool && fs.existsSync(envProjectTool) ? path.resolve(envProjectTool) : "",
        prefabsDir: envPrefabsDir && fs.existsSync(envPrefabsDir) ? path.resolve(envPrefabsDir) : "",
      };
    }
    return {
      installed: false,
      runtimeVersion: "",
      runtimeDir: resolvedRt,
      igorPath: igorPath || "",
      projectToolPath: "",
      prefabsDir: "",
      reason: "Thư mục GAMEMAKER_RUNTIME_DIR không chứa đầy đủ module operagx và Igor.exe.",
    };
  }

  const programDataRoot =
    process.platform === "win32"
      ? process.env.ProgramData || "C:\\ProgramData"
      : "";

  const gmBaseCandidates: string[] = [];
  if (programDataRoot && fs.existsSync(programDataRoot)) {
    const lts2026 = path.join(programDataRoot, "GameMakerStudio2-LTS2026");
    if (fs.existsSync(lts2026)) {
      gmBaseCandidates.push(lts2026);
    }
    try {
      const entries = fs.readdirSync(programDataRoot, { withFileTypes: true });
      for (const e of entries) {
        if (!e.isDirectory()) continue;
        if (/^GameMakerStudio2/i.test(e.name)) {
          const full = path.join(programDataRoot, e.name);
          if (!gmBaseCandidates.some((c) => c.toLowerCase() === full.toLowerCase())) {
            gmBaseCandidates.push(full);
          }
        }
      }
    } catch {
      // ignore ProgramData scan error
    }
  }

  for (const baseDir of gmBaseCandidates) {
    const runtimesRoot = path.join(baseDir, "Cache", "runtimes");
    if (!fs.existsSync(runtimesRoot)) continue;

    const candidateDirs: string[] = [];
    const runtimeJsonPath = path.join(baseDir, "runtime.json");
    if (fs.existsSync(runtimeJsonPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(runtimeJsonPath, "utf-8")) as Record<
          string,
          string
        >;
        const activeVer = String(parsed?.active || "").trim();
        if (activeVer) {
          const rawEntry = String(parsed[activeVer] || "").split("&")[0].trim();
          const activeDir = rawEntry
            ? path.resolve(rawEntry)
            : path.join(runtimesRoot, `runtime-${activeVer}`);
          if (fs.existsSync(activeDir)) {
            candidateDirs.push(activeDir);
          }
        }
      } catch {
        // fallback to directory listing
      }
    }

    try {
      const subDirs = fs
        .readdirSync(runtimesRoot, { withFileTypes: true })
        .filter((e) => e.isDirectory() && /^runtime-/i.test(e.name))
        .map((e) => e.name)
        .sort(compareSemverDesc);
      for (const name of subDirs) {
        const full = path.join(runtimesRoot, name);
        if (!candidateDirs.some((c) => c.toLowerCase() === full.toLowerCase())) {
          candidateDirs.push(full);
        }
      }
    } catch {
      // ignore
    }

    for (const rtDir of candidateDirs) {
      if (isValidOperaGxRuntimeDir(rtDir)) {
        const igorPath = envIgorPath
          ? path.resolve(envIgorPath)
          : resolveIgorInRuntimeDir(rtDir);
        const projectToolPath =
          envProjectTool && fs.existsSync(envProjectTool)
            ? path.resolve(envProjectTool)
            : findProjectToolInBaseDir(baseDir);
        const prefabsCand =
          envPrefabsDir && fs.existsSync(envPrefabsDir)
            ? path.resolve(envPrefabsDir)
            : path.join(baseDir, "Prefabs");
        return {
          installed: true,
          runtimeVersion: path.basename(rtDir).replace(/^runtime-/i, ""),
          runtimeDir: rtDir,
          igorPath,
          projectToolPath,
          prefabsDir: fs.existsSync(prefabsCand) ? prefabsCand : "",
        };
      }
    }
  }

  return {
    installed: false,
    runtimeVersion: "",
    runtimeDir: "",
    igorPath: "",
    projectToolPath: "",
    prefabsDir: "",
    reason:
      "Chưa tìm thấy GameMaker Runtime có module OperaGX (Igor.exe) trên máy tính. Vui lòng cài đặt GameMaker (VD: GameMaker LTS 2026) trước khi đóng gói lên GX.games.",
  };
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
    // process may have already exited
  }
}

function parseIgorJsonErrors(rawOutput: string): string[] {
  const messages: string[] = [];
  for (const line of String(rawOutput || "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    try {
      const parsed = JSON.parse(trimmed) as {
        errors?: Array<{ source?: string; message?: string }>;
      };
      if (Array.isArray(parsed?.errors)) {
        for (const err of parsed.errors) {
          const msg = String(err?.message || "").trim();
          if (msg) {
            messages.push(
              msg.replace(/\\n/g, " ").replace(/\\t/g, " ").replace(/\s+/g, " ").trim()
            );
          }
        }
      }
    } catch {
      // ignore non-json lines
    }
  }
  return messages;
}

function extractReadableIgorFailure(stdout: string, stderr: string, exitCode: number | null): string {
  const combined = `${stdout || ""}\n${stderr || ""}`;
  const errorLines: string[] = [];

  for (const line of combined.split(/\r?\n/)) {
    const t = line.trim();
    if (
      /^Error\s*:/i.test(t) ||
      /Compile Errors/i.test(t) ||
      /Syntax Error/i.test(t) ||
      /Failed to convert/i.test(t) ||
      /Unhandled exception/i.test(t)
    ) {
      errorLines.push(t);
    }
  }

  const jsonErrors = parseIgorJsonErrors(stderr);
  const picked = errorLines.length > 0 ? errorLines.slice(0, 3) : jsonErrors.slice(0, 2);

  if (picked.length > 0) {
    const detail = redactSecrets(picked.join(" | ")).slice(0, 420);
    return `Lỗi biên dịch GameMaker sang chuẩn GX.games: ${detail}`;
  }

  const tail = redactSecrets(combined.trim().slice(-320).replace(/\s+/g, " "));
  return `Biên dịch GameMaker thất bại (mã thoát ${exitCode ?? "?"})${tail ? `: ${tail}` : "."}`;
}

async function runProcessWithAbort(
  exePath: string,
  args: string[],
  timeoutMs: number
): Promise<{ exitCode: number | null; stdout: string; stderr: string }> {
  assertNotEmergencyStopped();
  return new Promise((resolve, reject) => {
    const child = spawn(exePath, args, {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });

    let stdout = "";
    let stderr = "";
    let settled = false;

    const cleanupTimers = () => {
      clearInterval(abortInterval);
      clearTimeout(timeoutHandle);
    };

    child.stdout?.on("data", (chunk: Buffer | string) => {
      stdout += String(chunk);
      if (stdout.length > 256_000) {
        stdout = stdout.slice(-256_000);
      }
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      stderr += String(chunk);
      if (stderr.length > 256_000) {
        stderr = stderr.slice(-256_000);
      }
    });

    const abortInterval = setInterval(() => {
      if (isEmergencyStopped() && !settled) {
        settled = true;
        cleanupTimers();
        killProcessTree(child.pid);
        reject(new Error("Đã dừng đóng gói GameMaker theo lệnh Dừng khẩn cấp (Stop Bot)."));
      }
    }, 500);
    abortInterval.unref?.();

    const timeoutHandle = setTimeout(() => {
      if (!settled) {
        settled = true;
        cleanupTimers();
        killProcessTree(child.pid);
        reject(
          new Error(
            `Quá thời gian biên dịch GameMaker (${Math.round(timeoutMs / 1000)}s). Dự án quá nặng hoặc bị treo trong lúc đóng gói.`
          )
        );
      }
    }, timeoutMs);
    timeoutHandle.unref?.();

    child.on("error", (err) => {
      if (!settled) {
        settled = true;
        cleanupTimers();
        reject(err);
      }
    });

    child.on("close", (code) => {
      if (!settled) {
        settled = true;
        cleanupTimers();
        resolve({ exitCode: code, stdout, stderr });
      }
    });
  });
}

function isGuestLicenseStillFresh(licenseXml: string): boolean {
  const m = /<key>expiry_date<\/key>\s*<string>([^<]+)<\/string>/i.exec(licenseXml);
  if (!m?.[1]) return false;
  const expiry = new Date(m[1]);
  if (Number.isNaN(expiry.getTime())) return false;
  return expiry.getTime() - Date.now() > GUEST_LICENSE_RENEW_THRESHOLD_MS;
}

/**
 * Ensures a free YoYoGames guest license plist exists inside `resolveConfigDir()`
 * (isolated automatically when `MINDX_CONFIG_DIR` / `MINDX_DATA_DIR` is set).
 */
export async function ensureGuestLicenseFile(igorPath: string): Promise<string> {
  const configDir = assertPathAllowed(resolveConfigDir());
  if (!fs.existsSync(configDir)) {
    fs.mkdirSync(configDir, { recursive: true });
  }
  const licensePath = assertPathAllowed(path.join(configDir, "gxgames_guest_licence.plist"));

  if (fs.existsSync(licensePath)) {
    try {
      const content = fs.readFileSync(licensePath, "utf-8");
      if (content.trim().length > 50 && isGuestLicenseStillFresh(content)) {
        return licensePath;
      }
    } catch {
      // renew below
    }
  }

  const res = await runProcessWithAbort(
    igorPath,
    ["Runtime", "FetchLicense", `-ak=${GM_GUEST_ACCESS_KEY}`, `-of=${licensePath}`],
    DEFAULT_LICENSE_TIMEOUT_MS
  );

  if (res.exitCode !== 0 || !fs.existsSync(licensePath)) {
    throw new Error(
      `Không thể lấy khóa khách miễn phí của GameMaker để biên dịch (${extractReadableIgorFailure(
        res.stdout,
        res.stderr,
        res.exitCode
      )}).`
    );
  }

  return licensePath;
}

/**
 * Selects the primary GameMaker source (`.yyz` preferred over `.yyp`) inside a student's local SPCK folder.
 * Excludes bot-generated `*_gamemaker.yyz` bundles and ignores symlinks.
 */
export function selectStudentGameMakerSource(
  studentLocalFolder: string
): StudentGameMakerSource | null {
  const safeRoot = assertPathAllowed(studentLocalFolder);
  if (!fs.existsSync(safeRoot) || !fs.statSync(safeRoot).isDirectory()) {
    return null;
  }

  const yyzList: StudentGameMakerSource[] = [];
  const yypList: StudentGameMakerSource[] = [];

  const walk = (currentDir: string, depth: number, inDraft: boolean) => {
    if (depth > 2) return;
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(currentDir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      const lowerName = entry.name.toLowerCase();
      if (
        !entry.name ||
        entry.name.startsWith(".") ||
        lowerName.startsWith("_spck_") ||
        lowerName.startsWith("_portal_") ||
        SKIP_STAGE_DIRS.has(lowerName)
      ) {
        continue;
      }

      const fullPath = path.join(currentDir, entry.name);
      let lst: fs.Stats;
      try {
        lst = fs.lstatSync(fullPath);
      } catch {
        continue;
      }
      if (lst.isSymbolicLink()) continue;

      if (lst.isDirectory()) {
        walk(fullPath, depth + 1, inDraft || DRAFT_DIR_REGEX.test(entry.name));
      } else if (lst.isFile()) {
        const relPath = path.relative(safeRoot, fullPath);
        if (lowerName.endsWith(".yyz") && !lowerName.endsWith("_gamemaker.yyz")) {
          yyzList.push({
            kind: "yyz",
            fullPath,
            relPath,
            depth,
            inDraft,
            mtimeMs: lst.mtimeMs || 0,
            sizeBytes: lst.size || 0,
          });
        } else if (lowerName.endsWith(".yyp")) {
          yypList.push({
            kind: "yyp",
            fullPath,
            relPath,
            depth,
            inDraft,
            mtimeMs: lst.mtimeMs || 0,
            sizeBytes: lst.size || 0,
          });
        }
      }
    }
  };

  walk(safeRoot, 0, false);

  const pickBest = (list: StudentGameMakerSource[]): StudentGameMakerSource | null => {
    if (list.length === 0) return null;
    const nonDraft = list.filter((item) => !item.inDraft);
    const pool = nonDraft.length > 0 ? nonDraft : list;
    pool.sort(
      (a, b) =>
        a.depth - b.depth ||
        b.mtimeMs - a.mtimeMs ||
        a.relPath.localeCompare(b.relPath, "en", { numeric: true })
    );
    return pool[0] || null;
  };

  return pickBest(yyzList) || pickBest(yypList);
}

/**
 * Generates a minimal valid 0.05s silent PCM WAV file (22050Hz, 16-bit mono, ~2.2 KB).
 */
export function buildSilentWavBuffer(): Buffer {
  const sampleRate = 22050;
  const numSamples = 1102;
  const dataSize = numSamples * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write("RIFF", 0, 4, "ascii");
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write("WAVE", 8, 4, "ascii");
  buf.write("fmt ", 12, 4, "ascii");
  buf.writeUInt32LE(16, 16); // PCM chunk size
  buf.writeUInt16LE(1, 20); // PCM format
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28); // byte rate
  buf.writeUInt16LE(2, 32); // block align
  buf.writeUInt16LE(16, 34); // bits per sample
  buf.write("data", 36, 4, "ascii");
  buf.writeUInt32LE(dataSize, 40);
  // Remaining bytes are zeroed (silent PCM samples)
  return buf;
}

/**
 * Repairs empty or missing `soundFile` references inside `sounds/**\/*.yy`
 * strictly within the extracted temp directory so GMAssetCompiler never fails
 * on empty student Sound assets, without modifying any original student file.
 */
export function repairMissingSoundFilesInTempProject(tempProjectDir: string): {
  patchedCount: number;
  patchedNames: string[];
} {
  const soundsDir = path.join(tempProjectDir, "sounds");
  if (!fs.existsSync(soundsDir) || !fs.statSync(soundsDir).isDirectory()) {
    return { patchedCount: 0, patchedNames: [] };
  }

  let patchedCount = 0;
  const patchedNames: string[] = [];
  const silentWav = buildSilentWavBuffer();

  const walk = (dir: string, depth: number) => {
    if (depth > 4) return;
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      let lst: fs.Stats;
      try {
        lst = fs.lstatSync(fullPath);
      } catch {
        continue;
      }
      if (lst.isSymbolicLink()) continue;

      if (lst.isDirectory()) {
        walk(fullPath, depth + 1);
      } else if (lst.isFile() && entry.name.toLowerCase().endsWith(".yy")) {
        try {
          const raw = fs.readFileSync(fullPath, "utf-8");
          const match = /"soundFile"\s*:\s*"([^"]*)"/.exec(raw);
          if (!match) continue;
          const soundFile = match[1].trim();
          const targetAudioPath = soundFile ? path.join(dir, soundFile) : "";
          const audioExists = Boolean(
            targetAudioPath &&
              fs.existsSync(targetAudioPath) &&
              fs.statSync(targetAudioPath).isFile() &&
              fs.statSync(targetAudioPath).size > 0
          );
          if (!audioExists) {
            const stem = path.parse(entry.name).name;
            const wavName = `${stem}.wav`;
            const wavPath = assertInsideTempDir(tempProjectDir, path.join(dir, wavName));
            fs.writeFileSync(wavPath, silentWav);
            const updatedRaw = raw.replace(
              /"soundFile"\s*:\s*"[^"]*"/,
              `"soundFile":"${wavName}"`
            );
            fs.writeFileSync(fullPath, updatedRaw, "utf-8");
            patchedCount++;
            patchedNames.push(stem);
          }
        } catch {
          // ignore malformed .yy so compiler reports original error
        }
      }
    }
  };

  walk(soundsDir, 0);
  return { patchedCount, patchedNames };
}

function findFirstYypInDir(dir: string, depth = 0): string | null {
  if (depth > 3) return null;
  let entries: fs.Dirent[] = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const entry of entries) {
    if (entry.isFile() && entry.name.toLowerCase().endsWith(".yyp")) {
      return path.join(dir, entry.name);
    }
  }
  for (const entry of entries) {
    if (entry.isDirectory() && !entry.name.startsWith(".")) {
      const full = path.join(dir, entry.name);
      if (fs.lstatSync(full).isSymbolicLink()) continue;
      const found = findFirstYypInDir(full, depth + 1);
      if (found) return found;
    }
  }
  return null;
}

/**
 * Safely extracts a `.yyz` archive or copies a `.yyp` project folder into `tempSrcDir`,
 * guarding against Zip Slip, symlinks, and zip bombs.
 */
export function extractOrStageGameMakerProject(
  source: StudentGameMakerSource,
  tempSrcDir: string
): { yypPath: string; projectRootDir: string } {
  const safeSourcePath = assertPathAllowed(source.fullPath);
  const srcStat = fs.lstatSync(safeSourcePath);
  if (srcStat.isSymbolicLink()) {
    throw new Error("[Security Exception] Không chấp nhận symlink làm tệp dự án GameMaker.");
  }

  fs.mkdirSync(tempSrcDir, { recursive: true });

  if (source.kind === "yyz") {
    const zip = new AdmZip(safeSourcePath);
    const entries = zip.getEntries();
    if (entries.length > MAX_STAGE_ENTRIES) {
      throw new Error(
        `Tệp .yyz chứa quá nhiều tệp (${entries.length} > ${MAX_STAGE_ENTRIES}).`
      );
    }

    let totalUncompressed = 0;
    for (const entry of entries) {
      const rawName = String(entry.entryName || "").replace(/\\/g, "/");
      if (!rawName || rawName.startsWith("/") || /^[a-zA-Z]:/.test(rawName)) {
        throw new Error(
          `[Security Exception] Đường dẫn trong .yyz không hợp lệ (Zip Slip): '${rawName}'.`
        );
      }
      const segments = rawName.split("/").filter(Boolean);
      if (segments.some((seg) => seg === ".." || seg === ".")) {
        throw new Error(
          `[Security Exception] Phát hiện đường dẫn vượt cấp '..' trong tệp .yyz: '${rawName}'.`
        );
      }
      // Reject Unix symlink entries (externalAttr mode 0120000)
      const unixMode = (entry.header.attr >>> 16) & 0o170000;
      if (unixMode === 0o120000) {
        throw new Error(
          `[Security Exception] Tệp .yyz chứa symlink không an toàn: '${rawName}'.`
        );
      }

      const destPath = assertInsideTempDir(tempSrcDir, path.join(tempSrcDir, ...segments));
      if (entry.isDirectory) {
        fs.mkdirSync(destPath, { recursive: true });
        continue;
      }

      const declaredSize = Math.max(0, Number(entry.header.size || 0));
      if (declaredSize > MAX_SINGLE_STAGE_ENTRY_BYTES) {
        throw new Error(
          `Tệp '${rawName}' trong .yyz vượt quá giới hạn kích thước đơn tệp (150 MB).`
        );
      }
      const data = entry.getData();
      if (data.length > MAX_SINGLE_STAGE_ENTRY_BYTES) {
        throw new Error(
          `Tệp '${rawName}' trong .yyz vượt quá giới hạn kích thước đơn tệp (150 MB).`
        );
      }
      totalUncompressed += data.length;
      if (totalUncompressed > MAX_TOTAL_STAGE_UNCOMPRESSED_BYTES) {
        throw new Error(
          `Tổng dung lượng giải nén .yyz vượt quá giới hạn an toàn (${Math.round(
            MAX_TOTAL_STAGE_UNCOMPRESSED_BYTES / (1024 * 1024)
          )} MB).`
        );
      }

      fs.mkdirSync(path.dirname(destPath), { recursive: true });
      fs.writeFileSync(destPath, data);
    }
  } else {
    const projectParent = assertPathAllowed(path.dirname(safeSourcePath));
    let copiedFiles = 0;
    let totalBytes = 0;

    const copyRecursive = (srcDir: string, dstDir: string, depth: number) => {
      if (depth > 16) return;
      fs.mkdirSync(dstDir, { recursive: true });
      for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
        const lower = entry.name.toLowerCase();
        if (
          entry.name.startsWith(".") ||
          lower.startsWith("_spck_") ||
          lower.startsWith("_portal_") ||
          SKIP_STAGE_DIRS.has(lower)
        ) {
          continue;
        }
        const sFull = assertPathAllowed(path.join(srcDir, entry.name));
        const st = fs.lstatSync(sFull);
        if (st.isSymbolicLink()) {
          throw new Error(
            `[Security Exception] Phát hiện symlink không an toàn trong thư mục GameMaker: '${entry.name}'.`
          );
        }
        const dFull = assertInsideTempDir(tempSrcDir, path.join(dstDir, entry.name));
        if (st.isDirectory()) {
          copyRecursive(sFull, dFull, depth + 1);
        } else if (st.isFile()) {
          copiedFiles++;
          if (copiedFiles > MAX_STAGE_ENTRIES) {
            throw new Error(`Thư mục GameMaker vượt quá ${MAX_STAGE_ENTRIES} tệp.`);
          }
          if (st.size > MAX_SINGLE_STAGE_ENTRY_BYTES) {
            throw new Error(`Tệp '${entry.name}' vượt quá giới hạn 150 MB.`);
          }
          totalBytes += st.size;
          if (totalBytes > MAX_TOTAL_STAGE_UNCOMPRESSED_BYTES) {
            throw new Error(`Tổng dung lượng dự án vượt quá giới hạn an toàn 900 MB.`);
          }
          fs.copyFileSync(sFull, dFull);
        }
      }
    };

    copyRecursive(projectParent, tempSrcDir, 0);
  }

  const yypPath = findFirstYypInDir(tempSrcDir);
  if (!yypPath) {
    throw new Error(
      `Không tìm thấy tệp dự án .yyp hợp lệ bên trong '${source.relPath}'.`
    );
  }

  return { yypPath, projectRootDir: path.dirname(yypPath) };
}

/**
 * Compiles a student's GameMaker folder (`.yyz` or `.yyp`) into a GX.games-ready
 * `OperaGXPackage_Zip` buffer in an isolated `os.tmpdir()` workspace.
 */
export async function packageGameMakerToOperaGxZip(options: {
  studentFolderPath: string;
  timeoutMs?: number;
}): Promise<PackagedGameMakerBundle> {
  assertNotEmergencyStopped();
  const safeStudentFolder = assertPathAllowed(options.studentFolderPath);
  const source = selectStudentGameMakerSource(safeStudentFolder);
  if (!source) {
    throw new Error(
      "Thư mục học viên không có tệp GameMaker (.yyz hoặc .yyp) để đóng gói lên GX.games."
    );
  }

  const toolchain = detectLocalGameMakerToolchain();
  if (!toolchain.installed || !toolchain.igorPath || !toolchain.runtimeDir) {
    throw new Error(
      toolchain.reason ||
        "Chưa tìm thấy GameMaker Runtime (Igor.exe + module OperaGX) trên máy tính."
    );
  }

  const licensePath = await ensureGuestLicenseFile(toolchain.igorPath);
  const tempWorkDir = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-gx-build-"));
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

    const safeStem = path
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

    const res = await runProcessWithAbort(
      toolchain.igorPath,
      igorArgs,
      options.timeoutMs ?? DEFAULT_COMPILE_TIMEOUT_MS
    );

    if (res.exitCode !== 0 || !fs.existsSync(outZipPath)) {
      throw new Error(extractReadableIgorFailure(res.stdout, res.stderr, res.exitCode));
    }

    const zipStat = fs.statSync(outZipPath);
    if (zipStat.size <= 0) {
      throw new Error("Tệp gói GX.games tạo ra bị rỗng (0 byte).");
    }
    if (zipStat.size > MAX_OUTPUT_BUNDLE_BYTES) {
      throw new Error(
        `Gói game sau biên dịch (${(zipStat.size / (1024 * 1024)).toFixed(
          1
        )} MB) vượt quá giới hạn 1 GB của GX.games.`
      );
    }

    const zipBuffer = fs.readFileSync(outZipPath);
    const outZipCheck = new AdmZip(zipBuffer);
    const hasIndexHtml = outZipCheck
      .getEntries()
      .some((e) => e.entryName.replace(/\\/g, "/").toLowerCase() === "index.html");
    if (!hasIndexHtml) {
      throw new Error("Gói game GX.games thiếu tệp index.html ở thư mục gốc.");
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
      // ignore temp cleanup failure
    }
  }
}
