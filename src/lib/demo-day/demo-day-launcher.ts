/**
 * MINDX AUTOMATION BOT - DEMO DAY SAFE LOCAL LAUNCHER & GAMEMAKER STAGER
 * Strictly validates containment inside an allowlisted student SPCK folder (no symlinks,
 * no traversal, no forbidden executables) before launching Python (4-mode smart runner),
 * GameMaker (Offline OperaGX WASM -> IDE fallback), Web/Zip archives, Scratch TurboWarp,
 * or local Slide files (PDF inline / LibreOffice PDF / PowerPoint / Built-in PPTX viewer).
 */

import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import AdmZip from "adm-zip";
import { isSensitiveSecretFile } from "../local-files/spck-scanner";
import { detectCoursePrefixFromClassId } from "../playwright/spck-drive-uploader";
import { assertPathAllowed } from "../security/path-allowlist";
import { stageZipArchiveToTemp } from "./demo-archive-stager";
import type { PptxViewerPayload } from "./demo-day-helpers";
import {
  buildOrGetGameMakerLocalWasm,
  computeGameMakerSourceFingerprint,
  shouldSkipGameMakerProjectDir,
  shouldSkipGameMakerProjectFile,
} from "./demo-gm-local-runner";
import {
  convertPptxToCachedPdfIfPossible,
  detectLocalSlideOfficeTools,
  parsePptxForBrowserViewer,
} from "./demo-pptx-parser";
import {
  classifyPythonFile,
  launchPythonSmart,
} from "./demo-python-runner";
import {
  ensureLocalSlidePdfPreviewUrl,
  ensureStagedZipWebPreviewUrl,
  ensureStudentFilePreviewUrl,
  ensureStudentWebPreviewUrl,
} from "./demo-web-preview-server";

export const ALLOWED_LOCAL_SLIDE_EXTS = new Set([".pptx", ".ppt", ".pdf"]);
export const ALLOWED_LAUNCH_PRODUCT_EXTS = new Set([
  ".py",
  ".html",
  ".htm",
  ".yyp",
  ".yyz",
  ".exe",
  ".sb3",
  ".zip",
  ".mp4",
  ".webm",
  ".mov",
]);

const MAX_GAMEMAKER_COMPRESSED_BYTES = 250 * 1024 * 1024;
const MAX_GAMEMAKER_ARCHIVE_BYTES = 600 * 1024 * 1024;
const MAX_GAMEMAKER_SINGLE_ENTRY_BYTES = 200 * 1024 * 1024;
const MAX_GAMEMAKER_ARCHIVE_ENTRIES = 8000;
const MAX_GAMEMAKER_COMPRESSION_RATIO = 100;
const DUPLICATE_LAUNCH_COOLDOWN_MS = 1800;
const DRAFT_DIR_REGEX = /^(draf|draft|drafts|backup|backups|old|temp|tmp|archive)$/i;

interface ActiveDemoProcInfo {
  pid: number;
  classId: string;
  studentId: string;
  fileName: string;
  startedAtMs: number;
}

export interface DryRunLaunchRecord {
  timestamp: string;
  action: string;
  classId: string;
  studentId: string;
  filePath: string;
  stagedYypPath?: string;
  reusedCache?: boolean;
}

export interface DemoLaunchResult {
  ok: boolean;
  message?: string;
  error?: string;
  debounced?: boolean;
  dryRun?: boolean;
  pid?: number;
  openUrl?: string;
  stagedYypPath?: string;
  reusedCache?: boolean;
  useBuiltinPptxViewer?: boolean;
  payload?: PptxViewerPayload;
  activeProcessCount: number;
}

const g = globalThis as unknown as {
  __mindxDemoActiveProcs?: Map<number, ActiveDemoProcInfo>;
  __mindxDemoLaunchCooldowns?: Map<string, number>;
  __mindxDemoDryRunLog?: DryRunLaunchRecord[];
  __mindxDemoGameMakerExe?: string | null;
  __mindxDemoVsCodeExe?: string | null;
};

function getActiveProcsMap(): Map<number, ActiveDemoProcInfo> {
  if (!g.__mindxDemoActiveProcs) {
    g.__mindxDemoActiveProcs = new Map();
  }
  return g.__mindxDemoActiveProcs;
}

function getCooldownMap(): Map<string, number> {
  if (!g.__mindxDemoLaunchCooldowns) {
    g.__mindxDemoLaunchCooldowns = new Map();
  }
  return g.__mindxDemoLaunchCooldowns;
}

export function getDryRunLaunchLog(): DryRunLaunchRecord[] {
  if (!g.__mindxDemoDryRunLog) {
    g.__mindxDemoDryRunLog = [];
  }
  return [...g.__mindxDemoDryRunLog];
}

export function clearDryRunLaunchLog(): void {
  g.__mindxDemoDryRunLog = [];
  getCooldownMap().clear();
}

function pushDryRunRecord(rec: DryRunLaunchRecord): void {
  if (!g.__mindxDemoDryRunLog) {
    g.__mindxDemoDryRunLog = [];
  }
  g.__mindxDemoDryRunLog.push(rec);
  if (g.__mindxDemoDryRunLog.length > 100) {
    g.__mindxDemoDryRunLog.shift();
  }
}

function isDryRunMode(): boolean {
  return process.env.MINDX_DEMO_LAUNCH_DRY_RUN === "1";
}

function allowPythonInDryRun(): boolean {
  return process.env.MINDX_DEMO_ALLOW_PYTHON_IN_DRY_RUN === "1";
}

function normalizePathKey(p: string): string {
  return process.platform === "win32" ? p.toLowerCase() : p;
}

/**
 * Strictly validates that `relPath` points to an existing regular file strictly contained
 * inside `studentRootDir` (and inside `ALLOWED_LOCAL_DIRS`), with zero symlinks or junctions
 * anywhere along the chain.
 */
export function resolveSafeStudentFile(
  studentRootDir: string,
  relPath: string
): string {
  const rawRoot = String(studentRootDir || "").trim();
  const rawRel = String(relPath || "").trim();

  if (!rawRoot || !rawRel) {
    throw new Error("Thiếu đường dẫn thư mục hoặc tệp sản phẩm.");
  }
  if (rawRoot.includes("\0") || rawRel.includes("\0")) {
    throw new Error("Đường dẫn chứa ký tự null không hợp lệ.");
  }
  if (/^[a-z]:/i.test(rawRel) || rawRel.startsWith("/") || rawRel.startsWith("\\")) {
    throw new Error("Chỉ chấp nhận đường dẫn tương đối bên trong thư mục học sinh.");
  }

  const safeRoot = assertPathAllowed(rawRoot);
  let rootStat: fs.Stats;
  try {
    rootStat = fs.lstatSync(safeRoot);
  } catch {
    throw new Error("Không tìm thấy thư mục bài làm của học sinh.");
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error("Thư mục học sinh không hợp lệ hoặc là symlink.");
  }
  const realRoot = fs.realpathSync(safeRoot);

  const segs = rawRel
    .replace(/\\/g, "/")
    .split("/")
    .filter((s) => s.length > 0);
  if (segs.length === 0) {
    throw new Error("Đường dẫn tệp rỗng.");
  }
  for (const seg of segs) {
    if (seg === "." || seg === ".." || seg.includes("\0")) {
      throw new Error(`Đường dẫn không hợp lệ ('${seg}').`);
    }
    if (isSensitiveSecretFile(seg)) {
      throw new Error(`Bị chặn mở tệp nhạy cảm '${seg}'.`);
    }
  }

  let current = safeRoot;
  for (let i = 0; i < segs.length; i++) {
    current = path.join(current, segs[i]);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(current);
    } catch {
      throw new Error(`Không tìm thấy tệp '${rawRel}'.`);
    }
    if (st.isSymbolicLink()) {
      throw new Error(`Từ chối mở symlink/junction '${segs[i]}'.`);
    }
    if (i < segs.length - 1 && !st.isDirectory()) {
      throw new Error(`Đường dẫn thư mục không hợp lệ tại '${segs[i]}'.`);
    }
  }

  const finalStat = fs.lstatSync(current);
  if (!finalStat.isFile()) {
    throw new Error(`'${rawRel}' không phải là tệp hợp lệ.`);
  }

  assertPathAllowed(current);
  const realTarget = fs.realpathSync(current);
  const normRoot = normalizePathKey(realRoot);
  const normTarget = normalizePathKey(realTarget);
  const rootPrefix = normRoot.endsWith(path.sep) ? normRoot : normRoot + path.sep;
  if (!normTarget.startsWith(rootPrefix)) {
    throw new Error("Đường dẫn tệp vượt ra ngoài thư mục của học sinh.");
  }

  const baseLower = path.basename(realTarget).toLowerCase();
  const sampleBuf = finalStat.size <= 64 * 1024 ? fs.readFileSync(realTarget) : undefined;
  if (isSensitiveSecretFile(baseLower, sampleBuf)) {
    throw new Error(`Tệp '${path.basename(realTarget)}' bị chặn vì chứa thông tin nhạy cảm.`);
  }

  return realTarget;
}

function checkAndRecordCooldown(
  classId: string,
  studentId: string,
  action: string
): boolean {
  const key = `${classId.toUpperCase()}::${studentId}::${action}`;
  const now = Date.now();
  const prev = getCooldownMap().get(key) || 0;
  if (now - prev < DUPLICATE_LAUNCH_COOLDOWN_MS) {
    return true;
  }
  getCooldownMap().set(key, now);
  return false;
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function getActiveDemoProcessCount(): number {
  const map = getActiveProcsMap();
  for (const [pid] of map) {
    if (!isPidAlive(pid)) {
      map.delete(pid);
    }
  }
  return map.size;
}

export function stopActiveDemoProcesses(): {
  stoppedCount: number;
  activeProcessCount: number;
} {
  const map = getActiveProcsMap();
  let stoppedCount = 0;
  for (const [pid] of map) {
    try {
      if (isPidAlive(pid)) {
        if (process.platform === "win32") {
          spawnSync("taskkill", ["/F", "/T", "/PID", String(pid)], {
            stdio: "ignore",
            windowsHide: true,
            shell: false,
          });
        } else {
          process.kill(pid, "SIGKILL");
        }
        stoppedCount++;
      }
    } catch {
      // Ignore already exited processes
    } finally {
      map.delete(pid);
    }
  }
  return {
    stoppedCount,
    activeProcessCount: getActiveDemoProcessCount(),
  };
}

export function resolveGameMakerExecutable(): string | null {
  if (g.__mindxDemoGameMakerExe !== undefined) {
    return g.__mindxDemoGameMakerExe;
  }

  if (process.platform === "win32") {
    const regKeys = [
      "HKLM\\Software\\Classes\\GMS2-LTS2026_Project\\shell\\open\\command",
      "HKCU\\Software\\Classes\\GMS2-LTS2026_Project\\shell\\open\\command",
      "HKLM\\Software\\Classes\\GameMakerStudio2_Project\\shell\\open\\command",
    ];
    for (const key of regKeys) {
      try {
        const res = spawnSync("reg", ["query", key, "/ve"], {
          encoding: "utf8",
          windowsHide: true,
          shell: false,
          timeout: 3000,
        });
        if (res.status === 0 && res.stdout) {
          const match = res.stdout.match(/"([^"]+GameMaker[^"]*\.exe)"/i);
          if (match && fs.existsSync(match[1])) {
            g.__mindxDemoGameMakerExe = match[1];
            return match[1];
          }
        }
      } catch {
        // Continue fallback
      }
    }

    const fallbackPaths = [
      "E:\\SOFT\\GameMaker-LTS2026\\GameMaker-LTS2026.exe",
      "C:\\Program Files\\GameMaker\\GameMaker.exe",
      "C:\\Program Files\\GameMaker Studio 2\\GameMakerStudio.exe",
      path.join(
        process.env.LOCALAPPDATA || "",
        "GameMakerStudio2",
        "GameMakerStudio.exe"
      ),
    ];
    for (const cand of fallbackPaths) {
      if (cand && fs.existsSync(cand)) {
        g.__mindxDemoGameMakerExe = cand;
        return cand;
      }
    }
  }

  g.__mindxDemoGameMakerExe = null;
  return null;
}

export function resolveVsCodeExecutable(): string | null {
  if (g.__mindxDemoVsCodeExe !== undefined) {
    if (!g.__mindxDemoVsCodeExe || fs.existsSync(g.__mindxDemoVsCodeExe)) {
      return g.__mindxDemoVsCodeExe;
    }
    g.__mindxDemoVsCodeExe = undefined;
  }

  if (process.platform === "win32") {
    const candidates = [
      path.join(
        process.env.LOCALAPPDATA || "",
        "Programs",
        "Microsoft VS Code",
        "Code.exe"
      ),
      "C:\\Program Files\\Microsoft VS Code\\Code.exe",
      "C:\\Program Files (x86)\\Microsoft VS Code\\Code.exe",
    ];
    for (const cand of candidates) {
      if (cand && fs.existsSync(cand)) {
        g.__mindxDemoVsCodeExe = cand;
        return cand;
      }
    }

    try {
      const res = spawnSync("where", ["code.exe"], {
        encoding: "utf8",
        windowsHide: true,
        shell: false,
        timeout: 3000,
      });
      if (res.status === 0 && res.stdout) {
        const firstLine = res.stdout
          .split(/\r?\n/)
          .map((l) => l.trim())
          .find((l) => l.toLowerCase().endsWith(".exe") && fs.existsSync(l));
        if (firstLine) {
          g.__mindxDemoVsCodeExe = firstLine;
          return firstLine;
        }
      }
    } catch {
      // Ignore PATH probe error
    }
  } else {
    try {
      const res = spawnSync("which", ["code"], {
        encoding: "utf8",
        shell: false,
        timeout: 3000,
      });
      if (res.status === 0 && res.stdout) {
        const firstLine = res.stdout.split(/\r?\n/)[0]?.trim();
        if (firstLine && fs.existsSync(firstLine)) {
          g.__mindxDemoVsCodeExe = firstLine;
          return firstLine;
        }
      }
    } catch {
      // Ignore PATH probe error
    }
  }

  g.__mindxDemoVsCodeExe = null;
  return null;
}

function resolveSafeStudentDirectoryStrict(studentRootDir: string): string {
  const rawRoot = String(studentRootDir || "").trim();
  if (!rawRoot || rawRoot.includes("\0")) {
    throw new Error("Thiếu đường dẫn thư mục bài làm của học sinh.");
  }
  const safeRoot = assertPathAllowed(rawRoot);
  let rootStat: fs.Stats;
  try {
    rootStat = fs.lstatSync(safeRoot);
  } catch {
    throw new Error("Không tìm thấy thư mục bài làm của học sinh.");
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error("Thư mục học sinh không hợp lệ hoặc là symlink.");
  }
  return fs.realpathSync(safeRoot);
}

export function openProjectInVsCode(params: {
  classId: string;
  studentId: string;
  studentRootDir: string;
  entryRelPath?: string;
  strictEntryRelPath?: boolean;
  stagedZipRelPath?: string;
}): DemoLaunchResult {
  const safeRoot = resolveSafeStudentDirectoryStrict(params.studentRootDir);
  let openDir = safeRoot;
  let openFile: string | undefined;

  if (params.strictEntryRelPath && params.entryRelPath) {
    // Explicit caller-supplied relPath MUST fail-closed on traversal / symlink / sensitive file
    openFile = resolveSafeStudentFile(safeRoot, params.entryRelPath);
  }

  if (params.stagedZipRelPath) {
    const staged = stageZipArchiveToTemp({
      classId: params.classId,
      studentId: params.studentId,
      studentRootDir: safeRoot,
      relPath: params.stagedZipRelPath,
    });
    openDir = staged.stagedDir;
  } else if (!params.strictEntryRelPath && params.entryRelPath) {
    try {
      openFile = resolveSafeStudentFile(safeRoot, params.entryRelPath);
    } catch {
      openFile = undefined;
    }
  }

  if (checkAndRecordCooldown(params.classId, params.studentId, "OPEN_CODE_VSCODE")) {
    return {
      ok: true,
      debounced: true,
      message: "✓ Đang mở VS Code",
      activeProcessCount: getActiveDemoProcessCount(),
    };
  }

  if (isDryRunMode()) {
    pushDryRunRecord({
      timestamp: new Date().toISOString(),
      action: "OPEN_CODE_VSCODE",
      classId: params.classId,
      studentId: params.studentId,
      filePath: openFile || openDir,
    });
    return {
      ok: true,
      dryRun: true,
      message: "✓ Đã mở dự án bằng VS Code",
      activeProcessCount: getActiveDemoProcessCount(),
    };
  }

  const vsCodeExe = resolveVsCodeExecutable();
  if (!vsCodeExe) {
    return {
      ok: false,
      error: "Không tìm thấy phần mềm VS Code trên máy. Thầy có thể xem code trực tiếp trên trình duyệt hoặc bấm Mở thư mục.",
      activeProcessCount: getActiveDemoProcessCount(),
    };
  }

  const args = ["--new-window", openDir];
  if (openFile) {
    args.push(openFile);
  }
  const child = spawn(vsCodeExe, args, {
    cwd: openDir,
    env: buildSanitizedChildEnv(),
    detached: true,
    stdio: "ignore",
    windowsHide: false,
    shell: false,
  });
  child.on("error", () => {
    // Prevent unhandled 'error' event from crashing Next.js if Code.exe moves/disappears
    g.__mindxDemoVsCodeExe = undefined;
  });
  child.unref();

  return {
    ok: true,
    message: "✓ Đã mở dự án bằng VS Code",
    activeProcessCount: getActiveDemoProcessCount(),
  };
}

export function openStudentFolderInExplorer(params: {
  classId: string;
  studentId: string;
  studentRootDir: string;
}): DemoLaunchResult {
  const safeDir = resolveSafeStudentDirectoryStrict(params.studentRootDir);

  if (checkAndRecordCooldown(params.classId, params.studentId, "OPEN_STUDENT_FOLDER")) {
    return {
      ok: true,
      debounced: true,
      message: "✓ Đang mở thư mục",
      activeProcessCount: getActiveDemoProcessCount(),
    };
  }

  if (isDryRunMode()) {
    pushDryRunRecord({
      timestamp: new Date().toISOString(),
      action: "OPEN_STUDENT_FOLDER",
      classId: params.classId,
      studentId: params.studentId,
      filePath: safeDir,
    });
    return {
      ok: true,
      dryRun: true,
      message: "✓ Đã mở thư mục bài làm",
      activeProcessCount: getActiveDemoProcessCount(),
    };
  }

  if (process.platform === "win32") {
    const child = spawn("explorer.exe", [safeDir], {
      env: buildSanitizedChildEnv(),
      detached: true,
      stdio: "ignore",
      windowsHide: false,
      shell: false,
    });
    child.on("error", () => {
      // Prevent unhandled async spawn error from crashing server process
    });
    child.unref();
  } else {
    spawnWindowsShellOpen(safeDir);
  }

  return {
    ok: true,
    message: "✓ Đã mở thư mục bài làm",
    activeProcessCount: getActiveDemoProcessCount(),
  };
}

const MAX_COPY_PROJECT_DEPTH = 16;

function copyProjectTreeSafe(srcDir: string, destDir: string, depth = 0): void {
  if (depth > MAX_COPY_PROJECT_DEPTH) return;
  fs.mkdirSync(destDir, { recursive: true });
  const entries = fs.readdirSync(srcDir, { withFileTypes: true });
  for (const entry of entries) {
    const name = entry.name;
    if (!name || name.startsWith(".")) continue;
    const srcChild = path.join(srcDir, name);
    const destChild = path.join(destDir, name);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(srcChild);
    } catch {
      continue;
    }
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) {
      if (shouldSkipGameMakerProjectDir(name, depth)) continue;
      copyProjectTreeSafe(srcChild, destChild, depth + 1);
    } else if (st.isFile()) {
      if (shouldSkipGameMakerProjectFile(name)) continue;
      fs.copyFileSync(srcChild, destChild);
    }
  }
}

function findShallowestYypInsideDir(rootDir: string): string | null {
  const found: Array<{ filePath: string; depth: number }> = [];
  const walk = (dir: string, depth: number) => {
    if (depth > 4) return;
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full, depth + 1);
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith(".yyp")) {
        found.push({ filePath: full, depth });
      }
    }
  };
  walk(rootDir, 0);
  if (found.length === 0) return null;
  found.sort((a, b) => a.depth - b.depth || a.filePath.localeCompare(b.filePath, "en"));
  return found[0].filePath;
}

/**
 * Unpacks a student GameMaker `.yyz` archive (or copies a `.yyp` folder) strictly inside
 * `os.tmpdir()/mindx-demo-gm-stage/` so the original student SPCK folder is never mutated.
 */
export function stageGameMakerProjectToTemp(params: {
  classId: string;
  studentId: string;
  studentRootDir: string;
  relPath: string;
}): { stagedYypPath: string; reusedCache: boolean } {
  const safeFile = resolveSafeStudentFile(params.studentRootDir, params.relPath);
  const ext = path.extname(safeFile).toLowerCase();
  if (ext !== ".yyz" && ext !== ".yyp") {
    throw new Error("Tệp không phải dự án GameMaker (.yyz hoặc .yyp).");
  }

  const stat = fs.statSync(safeFile);
  if (ext === ".yyz" && stat.size > MAX_GAMEMAKER_COMPRESSED_BYTES) {
    throw new Error("Dung lượng tệp nén .yyz vượt quá giới hạn an toàn (250 MB).");
  }
  const sourceFp = computeGameMakerSourceFingerprint(safeFile);
  const stageKey = crypto
    .createHash("sha256")
    .update(`${params.classId.toUpperCase()}|${params.studentId}|${safeFile}`)
    .digest("hex")
    .slice(0, 16);

  const stageBase = path.join(os.tmpdir(), "mindx-demo-gm-stage");
  const stageDir = path.join(stageBase, stageKey);
  const readyMarkerPath = path.join(stageDir, ".ready.json");

  if (fs.existsSync(readyMarkerPath)) {
    try {
      const dirStat = fs.lstatSync(stageDir);
      const readyStat = fs.lstatSync(readyMarkerPath);
      if (
        !dirStat.isSymbolicLink() &&
        dirStat.isDirectory() &&
        !readyStat.isSymbolicLink() &&
        readyStat.isFile()
      ) {
        const meta = JSON.parse(fs.readFileSync(readyMarkerPath, "utf8")) as {
          sourcePath?: string;
          sourceKind?: "yyz" | "yyp";
          sourceFingerprint?: string;
          fileCount?: number;
          size?: number;
          mtimeMs?: number;
          stagedYypPath?: string;
        };
        if (
          meta.sourcePath === safeFile &&
          meta.sourceKind === sourceFp.kind &&
          typeof meta.sourceFingerprint === "string" &&
          meta.sourceFingerprint.length > 0 &&
          meta.sourceFingerprint === sourceFp.fingerprint &&
          (sourceFp.kind !== "yyz" || meta.size === stat.size) &&
          typeof meta.stagedYypPath === "string" &&
          meta.stagedYypPath.length > 0 &&
          fs.existsSync(meta.stagedYypPath)
        ) {
          const yypStat = fs.lstatSync(meta.stagedYypPath);
          const realStageDir = fs.realpathSync(stageDir);
          const realStagedYyp = fs.realpathSync(meta.stagedYypPath);
          const normStage = normalizePathKey(realStageDir);
          const stagePrefix = normStage.endsWith(path.sep) ? normStage : normStage + path.sep;
          if (
            !yypStat.isSymbolicLink() &&
            yypStat.isFile() &&
            normalizePathKey(realStagedYyp).startsWith(stagePrefix)
          ) {
            return { stagedYypPath: realStagedYyp, reusedCache: true };
          }
        }
      }
    } catch {
      // Rebuild stage below
    }
  }

  fs.rmSync(stageDir, { recursive: true, force: true });
  fs.mkdirSync(stageDir, { recursive: true });

  try {
    let stagedYypPath = "";
    if (ext === ".yyz") {
      if (stat.size > MAX_GAMEMAKER_COMPRESSED_BYTES) {
        throw new Error("Dung lượng tệp nén .yyz vượt quá giới hạn an toàn (250 MB).");
      }

      const zip = new AdmZip(safeFile);
      const entries = zip.getEntries();
      if (entries.length > MAX_GAMEMAKER_ARCHIVE_ENTRIES) {
        throw new Error("Gói .yyz chứa quá nhiều tệp vượt giới hạn an toàn.");
      }

      let declaredTotalBytes = 0;
      for (const entry of entries) {
        const rawName = String(entry.entryName || "").replace(/\\/g, "/");
        if (!rawName || rawName.includes("\0") || rawName.startsWith("/") || /^[a-z]:/i.test(rawName)) {
          throw new Error(`Phát hiện đường dẫn không hợp lệ bên trong .yyz: '${rawName}'.`);
        }
        const segs = rawName.split("/").filter(Boolean);
        if (segs.some((s) => s === "." || s === "..")) {
          throw new Error(`Phát hiện đường dẫn thoát thư mục bên trong .yyz: '${rawName}'.`);
        }
        if (entry.isDirectory) continue;

        const declaredSize = Number(entry.header?.size ?? 0);
        const compressedSize = Number(entry.header?.compressedSize ?? 0);
        if (!Number.isFinite(declaredSize) || declaredSize < 0 || declaredSize > MAX_GAMEMAKER_SINGLE_ENTRY_BYTES) {
          throw new Error("Một tệp bên trong .yyz vượt quá giới hạn 200 MB.");
        }
        declaredTotalBytes += declaredSize;
        if (declaredTotalBytes > MAX_GAMEMAKER_ARCHIVE_BYTES) {
          throw new Error("Tổng dung lượng khai báo trong .yyz vượt quá 600 MB.");
        }
        if (
          declaredSize > 5 * 1024 * 1024 &&
          compressedSize > 0 &&
          declaredSize / compressedSize > MAX_GAMEMAKER_COMPRESSION_RATIO
        ) {
          throw new Error("Phát hiện tệp nén có tỷ lệ nén bất thường bên trong .yyz.");
        }
      }

      let totalBytes = 0;
      const realStageDir = fs.realpathSync(stageDir);
      const normStagePrefix = normalizePathKey(realStageDir).endsWith(path.sep)
        ? normalizePathKey(realStageDir)
        : normalizePathKey(realStageDir) + path.sep;

      for (const entry of entries) {
        if (entry.isDirectory) continue;
        const segs = String(entry.entryName || "")
          .replace(/\\/g, "/")
          .split("/")
          .filter(Boolean);

        const remainingBudget = MAX_GAMEMAKER_ARCHIVE_BYTES - totalBytes;
        const entryCap = Math.min(remainingBudget, MAX_GAMEMAKER_SINGLE_ENTRY_BYTES);
        if (entryCap <= 0) {
          throw new Error("Dung lượng giải nén .yyz vượt quá 600 MB.");
        }

        let data: Buffer;
        const method = Number(entry.header?.method ?? 0);
        if (method === 0) {
          const raw = entry.getCompressedData();
          if (raw.length > entryCap) {
            throw new Error("Dung lượng giải nén .yyz vượt quá 600 MB.");
          }
          data = raw;
        } else if (method === 8) {
          const compressed = entry.getCompressedData();
          try {
            data = zlib.inflateRawSync(compressed, { maxOutputLength: entryCap });
          } catch {
            throw new Error("Dung lượng giải nén .yyz vượt quá giới hạn an toàn (600 MB).");
          }
        } else {
          data = entry.getData();
          if (data.length > entryCap) {
            throw new Error("Dung lượng giải nén .yyz vượt quá 600 MB.");
          }
        }

        totalBytes += data.length;
        if (totalBytes > MAX_GAMEMAKER_ARCHIVE_BYTES) {
          throw new Error("Dung lượng giải nén .yyz vượt quá 600 MB.");
        }

        const destPath = path.resolve(realStageDir, ...segs);
        const normDest = normalizePathKey(destPath);
        if (!normDest.startsWith(normStagePrefix)) {
          throw new Error("Đường dẫn giải nén thoát khỏi vùng tạm cho phép.");
        }
        fs.mkdirSync(path.dirname(destPath), { recursive: true });
        fs.writeFileSync(destPath, data);
      }
      stagedYypPath = findShallowestYypInsideDir(stageDir) || "";
      if (!stagedYypPath) {
        throw new Error("Không tìm thấy tệp .yyp bên trong gói GameMaker .yyz.");
      }
    } else {
      const projectDir = path.dirname(safeFile);
      copyProjectTreeSafe(projectDir, stageDir, 0);
      stagedYypPath = path.join(stageDir, path.basename(safeFile));
      if (!fs.existsSync(stagedYypPath)) {
        stagedYypPath = findShallowestYypInsideDir(stageDir) || "";
      }
      if (!stagedYypPath) {
        throw new Error("Không sao chép được tệp .yyp sang thư mục tạm.");
      }
    }

    const resolvedStagedYypPath = fs.realpathSync(stagedYypPath);
    fs.writeFileSync(
      readyMarkerPath,
      JSON.stringify({
        sourcePath: safeFile,
        sourceKind: sourceFp.kind,
        sourceFingerprint: sourceFp.fingerprint,
        fileCount: sourceFp.fileCount,
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        stagedYypPath: resolvedStagedYypPath,
      }),
      "utf8"
    );

    return { stagedYypPath: resolvedStagedYypPath, reusedCache: false };
  } catch (err) {
    fs.rmSync(stageDir, { recursive: true, force: true });
    throw err;
  }
}

const FORBIDDEN_CHILD_ENV_REGEX =
  /(?:PASSWORD|PASS|SECRET|TOKEN|API_KEY|PRIVATE_KEY|COOKIE|AUTH|CREDENTIAL|TEACHING|LMS|GEMINI|GITHUB|OPENAI|ANTHROPIC|GOOGLE_API)/i;

function buildSanitizedChildEnv(
  extraEnv?: Record<string, string>
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    NODE_ENV:
      process.env.NODE_ENV === "development" || process.env.NODE_ENV === "test"
        ? process.env.NODE_ENV
        : "production",
    PYTHONUTF8: "1",
    PYTHONIOENCODING: "utf-8",
    PYTHONDONTWRITEBYTECODE: "1",
  };
  for (const [k, v] of Object.entries(process.env)) {
    if (k === "NODE_ENV" || typeof v !== "string" || FORBIDDEN_CHILD_ENV_REGEX.test(k)) {
      continue;
    }
    env[k] = v;
  }
  if (extraEnv) {
    for (const [k, v] of Object.entries(extraEnv)) {
      if (!FORBIDDEN_CHILD_ENV_REGEX.test(k)) {
        env[k] = v;
      }
    }
  }
  return env;
}

function spawnWindowsShellOpen(targetPath: string): void {
  if (process.platform !== "win32") {
    throw new Error("Mở tệp trực tiếp chỉ hỗ trợ trên Windows.");
  }
  const child = spawn(
    "powershell.exe",
    [
      "-NoProfile",
      "-NonInteractive",
      "-WindowStyle",
      "Hidden",
      "-Command",
      "Start-Process -LiteralPath $env:MINDX_LAUNCH_TARGET",
    ],
    {
      env: buildSanitizedChildEnv({
        MINDX_LAUNCH_TARGET: targetPath,
      }),
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      shell: false,
    }
  );
  child.unref();
}

function pickBestHtmlInList(extractedFiles: string[]): string | null {
  const htmls = extractedFiles
    .filter((f) => {
      const ext = path.posix.extname(f).toLowerCase();
      return ext === ".html" || ext === ".htm";
    })
    .map((relPath) => {
      const segs = relPath.split("/").filter(Boolean);
      const depth = Math.max(0, segs.length - 1);
      const inDraft = segs.some((s) => DRAFT_DIR_REGEX.test(s));
      const baseLower = path.posix.basename(relPath).toLowerCase();
      let rank = (inDraft ? 100 : 0) + depth * 20;
      if (baseLower === "index.html" || baseLower === "index.htm") rank += 0;
      else if (baseLower === "home.html" || baseLower === "trangchu.html" || baseLower === "main.html") rank += 5;
      else if (baseLower.includes("404")) rank += 60;
      else rank += 15;
      return { relPath, rank };
    })
    .sort((a, b) => a.rank - b.rank || a.relPath.localeCompare(b.relPath, "en", { numeric: true }));
  return htmls[0]?.relPath || null;
}

function pickBestPyInList(stagedDir: string, extractedFiles: string[]): string | null {
  const pys = extractedFiles
    .filter((f) => path.posix.extname(f).toLowerCase() === ".py")
    .map((relPath) => {
      const segs = relPath.split("/").filter(Boolean);
      const depth = Math.max(0, segs.length - 1);
      const inDraft = segs.some((s) => DRAFT_DIR_REGEX.test(s));
      const baseLower = path.posix.basename(relPath).toLowerCase();
      let score = (inDraft ? -50 : 0) - depth * 12;
      if (baseLower === "main.py") score += 120;
      else if (baseLower === "app.py" || baseLower === "run.py" || baseLower === "spck.py" || baseLower === "streamlit_app.py") score += 100;
      else if (baseLower === "server.py" || baseLower === "api.py") score += 85;
      else if (baseLower === "__init__.py" || baseLower.startsWith("test_")) score -= 80;
      try {
        const content = fs.readFileSync(path.join(stagedDir, ...segs), "utf8").slice(0, 16384);
        if (/\bstreamlit\b/.test(content)) score += 65;
        if (/\bFastAPI\s*\(|\bFlask\s*\(|\buvicorn\.run\s*\(/.test(content)) score += 55;
        if (/\bQApplication\s*\(/.test(content)) score += 60;
        if (/if\s+__name__\s*==\s*['"]__main__['"]/.test(content)) score += 35;
      } catch {
        // Ignore read error
      }
      return { relPath, score };
    })
    .sort((a, b) => b.score - a.score || a.relPath.localeCompare(b.relPath, "en", { numeric: true }));
  return pys[0]?.relPath || null;
}

/**
 * Validates and parses a student `.pptx` slide deck for the built-in browser slide viewer.
 */
export function openPptxForViewer(params: {
  studentRootDir: string;
  relPath: string;
}): PptxViewerPayload {
  const safeFile = resolveSafeStudentFile(params.studentRootDir, params.relPath);
  const ext = path.extname(safeFile).toLowerCase();
  if (ext === ".ppt") {
    throw new Error(
      "Trình xem tích hợp chỉ hỗ trợ định dạng .pptx (tệp .ppt cũ cần PowerPoint hoặc LibreOffice)."
    );
  }
  if (ext !== ".pptx") {
    throw new Error("Chỉ hỗ trợ đọc Slide định dạng .pptx.");
  }
  return parsePptxForBrowserViewer(safeFile);
}

export async function launchLocalSlideFile(params: {
  classId: string;
  studentId: string;
  studentRootDir: string;
  relPath: string;
}): Promise<DemoLaunchResult> {
  const safeFile = resolveSafeStudentFile(params.studentRootDir, params.relPath);
  const ext = path.extname(safeFile).toLowerCase();
  if (!ALLOWED_LOCAL_SLIDE_EXTS.has(ext)) {
    throw new Error("Chỉ hỗ trợ mở tệp Slide .pptx, .ppt hoặc .pdf.");
  }

  const fileName = path.basename(safeFile);
  if (isDryRunMode()) {
    if (checkAndRecordCooldown(params.classId, params.studentId, "OPEN_SLIDE")) {
      return {
        ok: true,
        debounced: true,
        message: "✓ Đang mở Slide",
        activeProcessCount: getActiveDemoProcessCount(),
      };
    }
    pushDryRunRecord({
      timestamp: new Date().toISOString(),
      action: "OPEN_SLIDE",
      classId: params.classId,
      studentId: params.studentId,
      filePath: safeFile,
    });
    return {
      ok: true,
      dryRun: true,
      message: `✓ Đã mở ${fileName}`,
      activeProcessCount: getActiveDemoProcessCount(),
    };
  }

  // 1. Local PDF -> serve inline via loopback preview server
  if (ext === ".pdf") {
    const openUrl = await ensureLocalSlidePdfPreviewUrl(safeFile);
    return {
      ok: true,
      openUrl,
      message: "✓ Đã mở Slide PDF",
      activeProcessCount: getActiveDemoProcessCount(),
    };
  }

  // 2. Local .pptx / .ppt: LibreOffice PDF -> PowerPoint slideshow -> Built-in PPTX browser viewer
  const tools = detectLocalSlideOfficeTools();
  if (tools.libreOfficeExe) {
    const converted = convertPptxToCachedPdfIfPossible(safeFile);
    if (converted) {
      const openUrl = await ensureLocalSlidePdfPreviewUrl(converted.pdfPath);
      return {
        ok: true,
        openUrl,
        reusedCache: converted.reusedCache,
        message: "✓ Đã mở Slide PDF",
        activeProcessCount: getActiveDemoProcessCount(),
      };
    }
  }

  if (tools.powerPointExe) {
    if (checkAndRecordCooldown(params.classId, params.studentId, "OPEN_SLIDE")) {
      return {
        ok: true,
        debounced: true,
        message: "✓ Đang mở Slide",
        activeProcessCount: getActiveDemoProcessCount(),
      };
    }
    const child = spawn(tools.powerPointExe, ["/S", safeFile], {
      cwd: path.dirname(safeFile),
      env: buildSanitizedChildEnv(),
      detached: true,
      stdio: "ignore",
      windowsHide: false,
      shell: false,
    });
    child.unref();
    return {
      ok: true,
      message: "✓ Đã bật trình chiếu PowerPoint",
      activeProcessCount: getActiveDemoProcessCount(),
    };
  }

  if (ext === ".pptx") {
    const payload = parsePptxForBrowserViewer(safeFile);
    return {
      ok: true,
      useBuiltinPptxViewer: true,
      payload,
      message: "✓ Đã mở Slide tích hợp",
      activeProcessCount: getActiveDemoProcessCount(),
    };
  }

  if (checkAndRecordCooldown(params.classId, params.studentId, "OPEN_SLIDE")) {
    return {
      ok: true,
      debounced: true,
      message: "✓ Đang mở Slide",
      activeProcessCount: getActiveDemoProcessCount(),
    };
  }
  spawnWindowsShellOpen(safeFile);
  return {
    ok: true,
    message: `✓ Đã mở ${fileName}`,
    activeProcessCount: getActiveDemoProcessCount(),
  };
}

export async function launchLocalProductFile(params: {
  classId: string;
  studentId: string;
  studentRootDir: string;
  relPath: string;
  isTest?: boolean;
  preferLocalWasm?: boolean;
  forceIde?: boolean;
  coursePrefix?: string | null;
}): Promise<DemoLaunchResult> {
  const safeFile = resolveSafeStudentFile(params.studentRootDir, params.relPath);
  const ext = path.extname(safeFile).toLowerCase();
  if (!ALLOWED_LAUNCH_PRODUCT_EXTS.has(ext)) {
    throw new Error(`Định dạng tệp '${ext || "(không có đuôi)"}' không được phép chạy trực tiếp.`);
  }

  const fileName = path.basename(safeFile);
  if (ext === ".exe" && /^(unins|setup|install|vcredist|dxsetup)/i.test(fileName)) {
    throw new Error(`Tệp '${fileName}' bị chặn vì không phải tệp game của học sinh.`);
  }

  const actionKey = params.isTest ? "TEST_PRODUCT" : "LAUNCH_PRODUCT";
  if (checkAndRecordCooldown(params.classId, params.studentId, actionKey)) {
    return {
      ok: true,
      debounced: true,
      message: "✓ Đang mở sản phẩm",
      activeProcessCount: getActiveDemoProcessCount(),
    };
  }

  const resolvedPrefix =
    params.coursePrefix !== undefined
      ? params.coursePrefix
      : detectCoursePrefixFromClassId(params.classId);

  if (ext === ".html" || ext === ".htm") {
    const openUrl = await ensureStudentWebPreviewUrl(params.studentRootDir, params.relPath);
    return {
      ok: true,
      openUrl,
      message: "✓ Đã mở Web",
      activeProcessCount: getActiveDemoProcessCount(),
    };
  }

  if (ext === ".py") {
    const pyKind = classifyPythonFile(safeFile, resolvedPrefix);
    const res = await launchPythonSmart({
      classId: params.classId,
      studentId: params.studentId,
      safeFile,
      kind: pyKind,
      registerProcess: (pid, regFileName) => {
        getActiveProcsMap().set(pid, {
          pid,
          classId: params.classId.toUpperCase(),
          studentId: params.studentId,
          fileName: regFileName,
          startedAtMs: Date.now(),
        });
      },
      unregisterProcess: (pid) => {
        getActiveProcsMap().delete(pid);
      },
      stopPrevious: () => {
        stopActiveDemoProcesses();
      },
      getActiveCount: getActiveDemoProcessCount,
      dryRun: isDryRunMode(),
      allowPythonInDryRun: allowPythonInDryRun(),
    });

    if (res.dryRun) {
      pushDryRunRecord({
        timestamp: new Date().toISOString(),
        action: "LAUNCH_PYTHON",
        classId: params.classId,
        studentId: params.studentId,
        filePath: safeFile,
      });
    }

    return {
      ok: res.ok,
      message: res.message,
      error: res.error,
      openUrl: res.openUrl,
      pid: res.pid,
      dryRun: res.dryRun,
      activeProcessCount: res.activeProcessCount,
    };
  }

  if (ext === ".yyz" || ext === ".yyp") {
    // Preserve exact dry-run staging behavior for isolated tests
    if (isDryRunMode()) {
      const staged = stageGameMakerProjectToTemp({
        classId: params.classId,
        studentId: params.studentId,
        studentRootDir: params.studentRootDir,
        relPath: params.relPath,
      });
      pushDryRunRecord({
        timestamp: new Date().toISOString(),
        action: "LAUNCH_GAMEMAKER",
        classId: params.classId,
        studentId: params.studentId,
        filePath: safeFile,
        stagedYypPath: staged.stagedYypPath,
        reusedCache: staged.reusedCache,
      });
      return {
        ok: true,
        dryRun: true,
        stagedYypPath: staged.stagedYypPath,
        reusedCache: staged.reusedCache,
        message: "✓ Đã mở GameMaker (bấm F5 để chơi)",
        activeProcessCount: getActiveDemoProcessCount(),
      };
    }

    const shouldTryWasm = !params.forceIde && params.preferLocalWasm !== false;
    let wasmFallbackNote = "";
    if (shouldTryWasm) {
      try {
        const wasmRes = await buildOrGetGameMakerLocalWasm({
          classId: params.classId,
          studentId: params.studentId,
          studentRootDir: params.studentRootDir,
          relPath: params.relPath,
        });
        return {
          ok: true,
          openUrl: wasmRes.previewUrl,
          reusedCache: wasmRes.reusedCache,
          message: wasmRes.reusedCache
            ? "✓ Mở game Offline (từ cache)"
            : "✓ Đã build & mở game Offline",
          activeProcessCount: getActiveDemoProcessCount(),
        };
      } catch (err: unknown) {
        wasmFallbackNote =
          err instanceof Error && err.message
            ? err.message.slice(0, 120)
            : "Build WASM không khả dụng";
      }
    }

    const staged = stageGameMakerProjectToTemp({
      classId: params.classId,
      studentId: params.studentId,
      studentRootDir: params.studentRootDir,
      relPath: params.relPath,
    });

    const gmExe = resolveGameMakerExecutable();
    if (gmExe) {
      const child = spawn(gmExe, [staged.stagedYypPath], {
        cwd: path.dirname(staged.stagedYypPath),
        env: buildSanitizedChildEnv(),
        detached: true,
        stdio: "ignore",
        windowsHide: false,
        shell: false,
      });
      child.unref();
    } else {
      spawnWindowsShellOpen(staged.stagedYypPath);
    }

    return {
      ok: true,
      stagedYypPath: staged.stagedYypPath,
      reusedCache: staged.reusedCache,
      message: wasmFallbackNote
        ? `⚠️ Đã chuyển sang mở GameMaker IDE (bấm F5 để chơi) — ${wasmFallbackNote}`
        : "✓ Đã mở GameMaker (bấm F5 để chơi)",
      activeProcessCount: getActiveDemoProcessCount(),
    };
  }

  if (ext === ".zip") {
    const staged = stageZipArchiveToTemp({
      classId: params.classId,
      studentId: params.studentId,
      studentRootDir: params.studentRootDir,
      relPath: params.relPath,
    });

    const bestHtml = pickBestHtmlInList(staged.extractedFiles);
    const bestPy = pickBestPyInList(staged.stagedDir, staged.extractedFiles);
    const isWebTrack = /^(JSB|JSA|JSI|WEB)/i.test(String(resolvedPrefix || ""));
    const chooseHtml = isWebTrack ? Boolean(bestHtml) : !bestPy && Boolean(bestHtml);

    if (chooseHtml && bestHtml) {
      const openUrl = await ensureStagedZipWebPreviewUrl(staged.stagedDir, bestHtml);
      if (isDryRunMode()) {
        pushDryRunRecord({
          timestamp: new Date().toISOString(),
          action: "LAUNCH_ZIP_WEB",
          classId: params.classId,
          studentId: params.studentId,
          filePath: safeFile,
          reusedCache: staged.reusedCache,
        });
      }
      return {
        ok: true,
        openUrl,
        reusedCache: staged.reusedCache,
        ...(isDryRunMode() ? { dryRun: true } : {}),
        message: "✓ Đã giải nén & mở Web",
        activeProcessCount: getActiveDemoProcessCount(),
      };
    }

    if (bestPy) {
      const stagedPyFile = path.resolve(staged.stagedDir, ...bestPy.split("/"));
      const pyKind = classifyPythonFile(stagedPyFile, resolvedPrefix);
      const res = await launchPythonSmart({
        classId: params.classId,
        studentId: params.studentId,
        safeFile: stagedPyFile,
        kind: pyKind,
        registerProcess: (pid, regFileName) => {
          getActiveProcsMap().set(pid, {
            pid,
            classId: params.classId.toUpperCase(),
            studentId: params.studentId,
            fileName: regFileName,
            startedAtMs: Date.now(),
          });
        },
        unregisterProcess: (pid) => {
          getActiveProcsMap().delete(pid);
        },
        stopPrevious: () => {
          stopActiveDemoProcesses();
        },
        getActiveCount: getActiveDemoProcessCount,
        dryRun: isDryRunMode(),
        allowPythonInDryRun: allowPythonInDryRun(),
      });
      if (res.dryRun) {
        pushDryRunRecord({
          timestamp: new Date().toISOString(),
          action: "LAUNCH_PYTHON",
          classId: params.classId,
          studentId: params.studentId,
          filePath: stagedPyFile,
          reusedCache: staged.reusedCache,
        });
      }
      return {
        ok: res.ok,
        message: res.message,
        error: res.error,
        openUrl: res.openUrl,
        pid: res.pid,
        dryRun: res.dryRun,
        reusedCache: staged.reusedCache,
        activeProcessCount: res.activeProcessCount,
      };
    }

    return {
      ok: false,
      error: "Gói .zip không chứa tệp .html hoặc .py hợp lệ để khởi chạy.",
      activeProcessCount: getActiveDemoProcessCount(),
    };
  }

  if (ext === ".sb3") {
    const sb3Url = await ensureStudentFilePreviewUrl(params.studentRootDir, params.relPath);
    const openUrl = `https://turbowarp.org/fullscreen?project_url=${encodeURIComponent(sb3Url)}`;
    if (isDryRunMode()) {
      pushDryRunRecord({
        timestamp: new Date().toISOString(),
        action: "LAUNCH_SCRATCH",
        classId: params.classId,
        studentId: params.studentId,
        filePath: safeFile,
      });
      return {
        ok: true,
        dryRun: true,
        openUrl,
        message: "✓ Đã mở Scratch trên trình duyệt",
        activeProcessCount: getActiveDemoProcessCount(),
      };
    }
    return {
      ok: true,
      openUrl,
      message: "✓ Đã mở Scratch trên trình duyệt",
      activeProcessCount: getActiveDemoProcessCount(),
    };
  }

  if (ext === ".exe") {
    stopActiveDemoProcesses();
    if (isDryRunMode()) {
      pushDryRunRecord({
        timestamp: new Date().toISOString(),
        action: "LAUNCH_EXE",
        classId: params.classId,
        studentId: params.studentId,
        filePath: safeFile,
      });
      return {
        ok: true,
        dryRun: true,
        message: `✓ Đã mở ${fileName}`,
        activeProcessCount: getActiveDemoProcessCount(),
      };
    }

    const child = spawn(safeFile, [], {
      cwd: path.dirname(safeFile),
      env: buildSanitizedChildEnv(),
      detached: true,
      stdio: "ignore",
      windowsHide: false,
      shell: false,
    });
    if (child.pid) {
      getActiveProcsMap().set(child.pid, {
        pid: child.pid,
        classId: params.classId.toUpperCase(),
        studentId: params.studentId,
        fileName,
        startedAtMs: Date.now(),
      });
    }
    child.unref();

    return {
      ok: true,
      pid: child.pid,
      message: `✓ Đã mở ${fileName}`,
      activeProcessCount: getActiveDemoProcessCount(),
    };
  }

  // Fallback for local video (.mp4, .webm, .mov)
  if (isDryRunMode()) {
    pushDryRunRecord({
      timestamp: new Date().toISOString(),
      action: "LAUNCH_OTHER",
      classId: params.classId,
      studentId: params.studentId,
      filePath: safeFile,
    });
    return {
      ok: true,
      dryRun: true,
      message: `✓ Đã mở ${fileName}`,
      activeProcessCount: getActiveDemoProcessCount(),
    };
  }

  spawnWindowsShellOpen(safeFile);
  return {
    ok: true,
    message: `✓ Đã mở ${fileName}`,
    activeProcessCount: getActiveDemoProcessCount(),
  };
}
