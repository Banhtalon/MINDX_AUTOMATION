/**
 * MINDX AUTOMATION BOT - SPCK LOCAL DIRECTORY SCANNER & VALIDATOR
 * Phase 6 (TASK-6.2): Scans local SPCK class/student folders under Path Allowlist protection,
 * classifies Thumbnail, Screenshots (max 10), Attachments (max 10), Youtube URLs (max 5),
 * Related Links (max 5), and enforces projectTitle <= 100 chars.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import AdmZip from "adm-zip";
import {
  isDefaultSpckProductTitle,
  isRoboticsClassCode,
  normalizeSpckFolderKey,
  spckUploadRepo,
  stripSpckSessionSuffix,
} from "../db/sqlite";
import {
  ZIP_MAX_FILE_COUNT,
  ZIP_MAX_SINGLE_FILE_BYTES,
  ZIP_MAX_TOTAL_UNCOMPRESSED_BYTES,
  parseZipArchiveBuffer,
} from "../file-parsers/archive-reader";
import { parseGameMakerBuffer, parseScratchSb3Buffer } from "../file-parsers/game-reader";
import { parseMediaBuffer } from "../file-parsers/media-reader";
import {
  DEFAULT_SPCK_BASE_DIR,
  assertPathAllowed,
  isPathAllowed,
  registerTeacherSelectedDirectory,
  resolveDefaultSpckBaseDir,
} from "../security/path-allowlist";

const scannerRequire = createRequire(import.meta.url);
const acornScanner = scannerRequire("next/dist/compiled/acorn") as {
  tokenizer: (
    input: string,
    options?: { ecmaVersion?: number | "latest"; sourceType?: "module" | "script" }
  ) => Iterable<{
    type: { label: string };
    value?: unknown;
    start: number;
    end: number;
  }>;
};
import {
  findProjectHtmlFiles,
  findProjectUiFiles,
  isOwnerUploadImageActive,
  readActiveGdriveThumbNameFromOwnerDir,
  renderPyQtUiScreenshotsAsync,
  renderPyQtUiScreenshotsSync,
} from "./spck-app-screenshotter";
import {
  findProjectGameFiles,
  renderGameArchiveScreenshotsAsync,
  renderGameArchiveScreenshotsSync,
} from "./spck-game-screenshotter";
import {
  captureStreamlitAppScreenshotsAsync,
  findProjectStreamlitFiles,
} from "./spck-streamlit-screenshotter";
import { taskQueue } from "../queue/task-queue";
import {
  normalizeImagesToLms16x9,
  normalizeImagesToLms16x9Sync,
} from "./spck-image-normalizer";
import {
  FolderStudentMatchResult,
  StudentCandidate,
  calculateNameSimilarity,
  extractFolderNameVariants,
  matchFoldersToStudents,
  normalizeVietnameseName,
  stripVietnameseDiacritics,
} from "../utils/vietnamese-match";

export { DEFAULT_SPCK_BASE_DIR, resolveDefaultSpckBaseDir };
export const LEGACY_SPCK_BASE_DIRS = ["F:\\MINDX_SPCK_FINAL"];
export const MAX_SPCK_TITLE_LENGTH = 100;
export const MAX_SPCK_SCREENSHOTS = 10;
export const MAX_SPCK_ATTACHMENTS = 10;
export const MAX_SPCK_BUNDLE_ZIP_FILES = 600;
export const MAX_SPCK_YOUTUBE_URLS = 5;
export const MAX_SPCK_RELATED_LINKS = 5;

const SPCK_PREFIX_TOKENS = new Set([
  "VT",
  "HN",
  "HCM",
  "SG",
  "DN",
  "HP",
  "CT",
  "BH",
  "BD",
  "NT",
  "C4K",
  "ROB",
  "C4T",
  "KID",
  "KIDS",
  "TEENS",
  "ONLINE",
  "ONL",
]);

/**
 * Extracts normalized folder code candidates from an LMS classId.
 * E.g. "VT-JSB16" -> { shortCode: "JSB16", tailCode: "JSB16", fullCode: "VT-JSB16" }
 *      "VT-C4K-GA38" -> { shortCode: "GA38", tailCode: "GA38", fullCode: "VT-C4K-GA38" }
 *      "VT-CSA04-HB" -> { shortCode: "CSA04", tailCode: "CSA04-HB", fullCode: "VT-CSA04-HB" }
 */
export function extractSpckClassFolderCode(classId: string): {
  shortCode: string;
  tailCode: string;
  fullCode: string;
} {
  const fullCode = String(classId || "")
    .trim()
    .toUpperCase()
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, "-");
  if (!fullCode) {
    return { shortCode: "", tailCode: "", fullCode: "" };
  }

  const tokens = fullCode.split(/[-_\s]+/).filter(Boolean);
  const courseIdx = tokens.findIndex(
    (tok) => !SPCK_PREFIX_TOKENS.has(tok) && /^[A-Z]{2,8}\d{1,4}[A-Z]?$/i.test(tok)
  );
  if (courseIdx >= 0) {
    const shortCode = tokens[courseIdx];
    const tailCode = tokens.slice(courseIdx).join("-");
    return { shortCode, tailCode, fullCode };
  }

  const lastToken = tokens[tokens.length - 1] || fullCode;
  return { shortCode: lastToken, tailCode: lastToken, fullCode };
}

function isSyntheticTestClassCode(classId: string): boolean {
  const upper = String(classId || "").trim().toUpperCase();
  return /^(TEST|S5A|S5B|V270|V272)_/.test(upper);
}

/**
 * Courses `PTB` and `CSB` do not have a Final Project (SPCK) exam or Demo session.
 */
export function isCourseExemptFromSpck(classId?: string | null): boolean {
  const upper = String(classId || "").trim().toUpperCase();
  if (!upper) return false;
  return /(?:^|[-_\s])(PTB|CSB)(?:\d|$|[-_\s])/i.test(upper);
}

/**
 * Tracks eligible for automatic GitHub Pages live Web deployment when `.html` files exist:
 * Web (`JSB`, `JSA`, `JSI`) and Computer Science (`CSA`, `CSI`).
 * Explicitly excludes `PTB`, `CSB`, `PTA`, `PTI`, GameMaker (`GB/GA/GI/GMB/GMA/GMI`), Scratch (`SB/SA/SI`), and Robotics.
 */
export function isWebOrCsGithubTrack(
  classId?: string | null,
  courseName?: string | null
): boolean {
  const upperId = String(classId || "").trim().toUpperCase();
  if (isCourseExemptFromSpck(upperId)) return false;
  if (/(?:^|[-_\s])(JSB|JSA|JSI|CSA|CSI)(?:\d|$|[-_\s])/i.test(upperId)) {
    return true;
  }
  if (
    /(?:^|[-_\s])(PTB|PTA|PTI|CSB|GB|GA|GI|GMB|GMA|GMI|SB|SA|SI|ROB|VEX|PREB|PREA|PREI|ARMB|ARMA|ARMI|SEMIB|SEMIA|SEMII)(?:\d|$|[-_\s])/i.test(
      upperId
    )
  ) {
    return false;
  }
  const cname = String(courseName || "").trim();
  if (!cname) return false;
  return /\b(?:web\b|html\b|javascript\b|jsb|jsa|jsi|csa|csi|computer\s+science\s*-\s*(?:advanced|intensive))\b/i.test(
    cname
  );
}

/**
 * Tracks eligible for standalone GameMaker GX.games publishing (`GB`, `GA`, `GI` ONLY).
 * Explicitly excludes `GMB`/`GMA`/`GMI`, Web (`JSB`/`JSA`/`JSI`), CS (`CSB`/`CSA`/`CSI`),
 * App (`PTB`/`PTA`/`PTI`), Scratch (`SB`/`SA`/`SI`), and all Robotics tracks.
 */
export function isGameMakerGxTrack(
  classId?: string | null,
  courseName?: string | null
): boolean {
  const upperId = String(classId || "").trim().toUpperCase();
  if (isCourseExemptFromSpck(upperId)) return false;
  if (/(?:^|[-_\s])(GB|GA|GI)(?:\d|$|[-_\s])/i.test(upperId)) {
    return true;
  }
  if (
    /(?:^|[-_\s])(PTB|PTA|PTI|CSB|CSA|CSI|JSB|JSA|JSI|GMB|GMA|GMI|SB|SA|SI|ROB|VEX|PREB|PREA|PREI|ARMB|ARMA|ARMI|SEMIB|SEMIA|SEMII)(?:\d|$|[-_\s])/i.test(
      upperId
    )
  ) {
    return false;
  }
  const cname = String(courseName || "").trim();
  if (!cname) return false;
  if (/\b(?:gmb|gma|gmi|scratch|robotics|vex|lego|microbit|web\s*developer|app\s*producer|computer\s*scientist)\b/i.test(cname)) {
    return false;
  }
  if (/\b(?:gb|ga|gi)\b/i.test(cname)) {
    return true;
  }
  return /\bgame\s*creator\b/i.test(cname) && /\bgamemaker\b/i.test(cname);
}

const DIGEST_EXCLUDED_DIR_NAMES = new Set([
  ".git",
  ".svn",
  ".hg",
  ".vscode",
  ".idea",
  "node_modules",
  "__pycache__",
  "venv",
  ".venv",
  "env",
  ".next",
  "dist",
  "build",
  "out",
]);

const DIGEST_EXCLUDED_FILE_NAMES = new Set([
  "_spck_links.txt",
  "links.txt",
  "youtube.txt",
  "thumbs.db",
  "desktop.ini",
  ".ds_store",
]);

const EMPTY_STUDENT_FOLDER_DIGEST = crypto
  .createHash("sha256")
  .update("__EMPTY_SPCK_STUDENT_FOLDER_V1__")
  .digest("hex");

/**
 * Computes a deterministic SHA-256 fingerprint across all genuine student files inside `studentFolderPath`
 * (excluding Bot `_spck_*` / `_portal_*` folders, bundled `*_package.zip`, `node_modules`, `.venv`, etc.)
 * so Buổi 12 -> 13 -> 14 scans accurately detect when a student updated or deleted ANY file at ANY depth.
 */
export function computeStudentFolderContentDigest(studentFolderPath: string): {
  digest: string;
  filesCount: number;
  latestFileMtimeMs: number;
  hasHtmlFiles: boolean;
  readableDirectory: boolean;
} {
  const trimmed = String(studentFolderPath || "").trim();
  if (!trimmed) {
    return {
      digest: "",
      filesCount: 0,
      latestFileMtimeMs: 0,
      hasHtmlFiles: false,
      readableDirectory: false,
    };
  }
  let safeRoot = "";
  try {
    safeRoot = assertPathAllowed(trimmed);
    if (!fs.existsSync(safeRoot) || !fs.statSync(safeRoot).isDirectory()) {
      return {
        digest: "",
        filesCount: 0,
        latestFileMtimeMs: 0,
        hasHtmlFiles: false,
        readableDirectory: false,
      };
    }
  } catch {
    return {
      digest: "",
      filesCount: 0,
      latestFileMtimeMs: 0,
      hasHtmlFiles: false,
      readableDirectory: false,
    };
  }

  const fileFingerprints: string[] = [];
  let latestFileMtimeMs = 0;
  let hasHtmlFiles = false;

  const walk = (dir: string, depth: number) => {
    if (depth > 24 || fileFingerprints.length >= 2500) return;
    let entries: fs.Dirent[] = [];
    try {
      entries = fs
        .readdirSync(dir, { withFileTypes: true })
        .sort((a, b) => a.name.localeCompare(b.name, "en"));
    } catch {
      return;
    }
    for (const entry of entries) {
      if (fileFingerprints.length >= 2500) break;
      const name = entry.name;
      if (!name || name.startsWith(".")) continue;
      const lower = name.toLowerCase();
      if (
        lower.startsWith("_spck_") ||
        lower.startsWith("_portal_") ||
        DIGEST_EXCLUDED_DIR_NAMES.has(lower)
      ) {
        continue;
      }
      let fullPath = "";
      try {
        fullPath = assertPathAllowed(path.join(dir, name));
      } catch {
        continue;
      }
      let st: fs.Stats;
      try {
        st = fs.lstatSync(fullPath);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        walk(fullPath, depth + 1);
      } else if (st.isFile()) {
        if (
          DIGEST_EXCLUDED_FILE_NAMES.has(lower) ||
          /_(?:web|app|robotics)_package\.zip$/i.test(lower) ||
          /_gamemaker\.yyz$/i.test(lower)
        ) {
          continue;
        }
        const relPosix = path.relative(safeRoot, fullPath).split(path.sep).join("/");
        if (!relPosix || relPosix.startsWith("..")) continue;
        if (lower.endsWith(".html") || lower.endsWith(".htm")) {
          hasHtmlFiles = true;
        }
        if (st.mtimeMs > latestFileMtimeMs) {
          latestFileMtimeMs = st.mtimeMs;
        }
        let contentHash = "";
        try {
          if (st.size <= 25 * 1024 * 1024) {
            contentHash = crypto
              .createHash("sha256")
              .update(fs.readFileSync(fullPath))
              .digest("hex");
          } else {
            contentHash = `LARGE_${st.size}_${Math.trunc(st.mtimeMs)}`;
          }
        } catch {
          contentHash = `ERR_${st.size}_${Math.trunc(st.mtimeMs)}`;
        }
        fileFingerprints.push(`${relPosix}|${st.size}|${contentHash}`);
      }
    }
  };

  walk(safeRoot, 0);
  if (fileFingerprints.length === 0) {
    return {
      digest: EMPTY_STUDENT_FOLDER_DIGEST,
      filesCount: 0,
      latestFileMtimeMs: 0,
      hasHtmlFiles: false,
      readableDirectory: true,
    };
  }
  fileFingerprints.sort((a, b) => a.localeCompare(b, "en"));
  const digest = crypto
    .createHash("sha256")
    .update(fileFingerprints.join("\n"))
    .digest("hex");
  return {
    digest,
    filesCount: fileFingerprints.length,
    latestFileMtimeMs,
    hasHtmlFiles,
    readableDirectory: true,
  };
}

/**
 * Resolves the default SPCK folder for a class inside `D:\MINDX DATA\MINDX_SPCK_FINAL` (or isolated test root).
 * - If a matching subfolder already exists in `D:\MINDX DATA\MINDX_SPCK_FINAL` (case-insensitive match on
 *   shortCode like `JSB16`, `jsb15`, `GA38`, `PTA12` or fullCode like `VT-JSB16`), selects that exact folder.
 * - If it does not exist yet and `createIfMissing !== false`, automatically creates `D:\MINDX DATA\MINDX_SPCK_FINAL\<shortCode>`
 *   and registers it in the Path Allowlist.
 */
export function resolveDefaultSpckClassFolder(
  classId: string,
  options?: { createIfMissing?: boolean; baseDir?: string }
): string {
  const { shortCode, tailCode, fullCode } = extractSpckClassFolderCode(classId);
  if (!fullCode) return "";

  const createIfMissing = options?.createIfMissing !== false;
  let baseRoot = options?.baseDir ? path.resolve(options.baseDir) : "";
  if (!baseRoot) {
    const envDb = (process.env.MINDX_DB_PATH || "").trim();
    const envDataDir = (process.env.MINDX_DATA_DIR || "").trim();
    if (envDb || envDataDir || isSyntheticTestClassCode(fullCode)) {
      baseRoot = envDb
        ? path.join(path.dirname(path.resolve(envDb)), "spck_root")
        : envDataDir
        ? path.join(path.resolve(envDataDir), "spck_root")
        : path.join(os.tmpdir(), "mindx_spck_test_root");
    } else {
      baseRoot = resolveDefaultSpckBaseDir();
    }
  }

  try {
    if (!fs.existsSync(baseRoot) && createIfMissing) {
      fs.mkdirSync(baseRoot, { recursive: true });
    }
  } catch {
    // Fallback if drive letter does not exist on non-F: environment
    baseRoot = path.resolve(process.cwd(), "data", "spck_root");
    if (!fs.existsSync(baseRoot) && createIfMissing) {
      fs.mkdirSync(baseRoot, { recursive: true });
    }
  }

  const candidateNames = Array.from(
    new Set([shortCode, tailCode, fullCode].filter(Boolean))
  );

  let resolvedDir = "";
  try {
    if (fs.existsSync(baseRoot)) {
      const entries = fs.readdirSync(baseRoot, { withFileTypes: true });
      for (const cand of candidateNames) {
        const match = entries.find(
          (e) => e.isDirectory() && e.name.toLowerCase() === cand.toLowerCase()
        );
        if (match) {
          resolvedDir = path.join(baseRoot, match.name);
          break;
        }
      }
    }
  } catch {
    // Ignore read error
  }

  if (!resolvedDir) {
    resolvedDir = path.join(baseRoot, shortCode || fullCode);
    if (createIfMissing && !fs.existsSync(resolvedDir)) {
      try {
        fs.mkdirSync(resolvedDir, { recursive: true });
      } catch {
        // Ignore mkdir error
      }
    }
  }

  if (fs.existsSync(resolvedDir)) {
    try {
      return registerTeacherSelectedDirectory(resolvedDir);
    } catch {
      return resolvedDir;
    }
  }
  return resolvedDir;
}

/**
 * Normalizes a teacher/UI supplied `candidateFolderPath` for `classId`:
 * If `candidateFolderPath` is empty, points to `process.cwd()`, points to `D:\MINDX DATA\MINDX_SPCK_FINAL`
 * (or legacy `F:\MINDX_SPCK_FINAL`) root without a class subfolder, points to legacy `data/spck/...`,
 * or points to another class's subfolder inside `D:\MINDX DATA\MINDX_SPCK_FINAL`, automatically resolves to
 * `D:\MINDX DATA\MINDX_SPCK_FINAL\<Mã-Lớp>`.
 */
export function resolveTargetSpckClassFolder(
  classId: string,
  candidateFolderPath?: string,
  options?: { baseDir?: string }
): string {
  const defaultClassDir = resolveDefaultSpckClassFolder(classId, {
    createIfMissing: true,
    baseDir: options?.baseDir,
  });
  const rawCandidate = String(candidateFolderPath || "").trim();
  if (!rawCandidate) {
    return defaultClassDir;
  }

  const resolvedCandidate = path.resolve(rawCandidate);
  const normCandidate = normalizeSpckFolderKey(resolvedCandidate);
  const normWorkspace = normalizeSpckFolderKey(process.cwd());
  const normDefaultBase = normalizeSpckFolderKey(resolveDefaultSpckBaseDir());
  const normFallbackDefaultBase = normalizeSpckFolderKey(DEFAULT_SPCK_BASE_DIR);
  const normLegacyBases = LEGACY_SPCK_BASE_DIRS.map((b) => normalizeSpckFolderKey(b));
  const normActiveBase = defaultClassDir
    ? normalizeSpckFolderKey(path.dirname(defaultClassDir))
    : normDefaultBase;
  const normLegacyDataSpck = normalizeSpckFolderKey(
    path.resolve(process.cwd(), "data", "spck")
  );

  if (
    normCandidate === normWorkspace ||
    normCandidate === normDefaultBase ||
    normCandidate === normFallbackDefaultBase ||
    normCandidate === normActiveBase ||
    normLegacyBases.includes(normCandidate) ||
    normCandidate === normLegacyDataSpck ||
    normCandidate.startsWith(normLegacyDataSpck + "/")
  ) {
    return defaultClassDir || resolvedCandidate;
  }

  // If candidate points under a removed legacy root (e.g. F:\MINDX_SPCK_FINAL\CSI02), redirect to the active class folder
  const candidateParentNorm = normalizeSpckFolderKey(path.dirname(resolvedCandidate));
  if (
    defaultClassDir &&
    normLegacyBases.includes(candidateParentNorm) &&
    !fs.existsSync(resolvedCandidate)
  ) {
    return defaultClassDir;
  }

  // If candidate is a direct child of D:\MINDX DATA\MINDX_SPCK_FINAL (or active baseRoot) for a different class, switch to current class folder
  if (
    defaultClassDir &&
    (candidateParentNorm === normDefaultBase ||
      candidateParentNorm === normFallbackDefaultBase ||
      candidateParentNorm === normActiveBase)
  ) {
    const { shortCode, tailCode, fullCode } = extractSpckClassFolderCode(classId);
    const baseNameLower = path.basename(resolvedCandidate).toLowerCase();
    const validClassNames = new Set(
      [
        shortCode.toLowerCase(),
        tailCode.toLowerCase(),
        fullCode.toLowerCase(),
        path.basename(defaultClassDir).toLowerCase(),
      ].filter(Boolean)
    );
    if (!validClassNames.has(baseNameLower)) {
      return defaultClassDir;
    }
  }

  return resolvedCandidate;
}

/**
 * Resolves a student's subfolder inside `classRootDir` (`D:\MINDX DATA\MINDX_SPCK_FINAL\<Mã-Lớp>`):
 * Reuses an existing subfolder if its diacritic-stripped normalized name matches `studentFullName`
 * (e.g. `Duong Dang Khôi` matches `Dương Đăng Khôi`), or returns `<classRootDir>/<studentFullName>`.
 */
export function resolveStudentFolderInsideClassRoot(
  classRootDir: string,
  studentFullName: string,
  fallbackStudentId: string,
  otherStudentFolderPaths: string[] = []
): string {
  const resolvedRoot = path.resolve(classRootDir);
  const otherNormSet = new Set(
    otherStudentFolderPaths.filter(Boolean).map((p) => normalizeSpckFolderKey(p))
  );
  const normTargetName = stripVietnameseDiacritics(studentFullName || fallbackStudentId)
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  if (normTargetName && fs.existsSync(resolvedRoot)) {
    try {
      const subdirs = fs
        .readdirSync(resolvedRoot, { withFileTypes: true })
        .filter(
          (d) =>
            d.isDirectory() &&
            !d.name.startsWith(".") &&
            !d.name.toLowerCase().startsWith("_spck_")
        );
      for (const sub of subdirs) {
        const subPath = path.join(resolvedRoot, sub.name);
        if (otherNormSet.has(normalizeSpckFolderKey(subPath))) continue;
        const normSub = stripVietnameseDiacritics(sub.name)
          .toLowerCase()
          .replace(/[^a-z0-9\s]/g, " ")
          .replace(/\s+/g, " ")
          .trim();
        if (normSub && normSub === normTargetName) {
          return subPath;
        }
      }
    } catch {
      // Ignore read errors
    }
  }

  const cleanName =
    String(studentFullName || fallbackStudentId)
      .replace(/[<>:"/\\|?*\x00-\x1F]/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .replace(/\.+$/, "")
      .trim() || fallbackStudentId;

  let candidatePath = path.join(resolvedRoot, cleanName);
  if (otherNormSet.has(normalizeSpckFolderKey(candidatePath))) {
    candidatePath = path.join(
      resolvedRoot,
      `${cleanName}_${String(fallbackStudentId).slice(-4)}`
    );
  }
  return candidatePath;
}

export const ALLOWED_IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp"]);

export const ALLOWED_ATTACHMENT_EXTENSIONS = new Set([
  ".py",
  ".ipynb",
  ".ui",
  ".qss",
  ".zip",
  ".sb3",
  ".yyz",
  ".gml",
  ".yy",
  ".html",
  ".htm",
  ".css",
  ".js",
  ".mjs",
  ".pptx",
  ".pdf",
  ".docx",
  ".txt",
  ".text",
  ".md",
  ".csv",
  ".xml",
  ".sql",
  ".json",
  ".iqblocks",
  ".goblocks",
  ".vexblocks",
  ".v5blocks",
  ".v5python",
  ".ino",
  ".c",
  ".cpp",
  ".h",
]);

const TEXT_ATTACHMENT_EXTENSIONS = new Set([
  ".py",
  ".ipynb",
  ".ui",
  ".qss",
  ".gml",
  ".yy",
  ".html",
  ".htm",
  ".css",
  ".js",
  ".mjs",
  ".txt",
  ".text",
  ".md",
  ".csv",
  ".xml",
  ".sql",
  ".json",
  ".v5python",
  ".ino",
  ".c",
  ".cpp",
  ".h",
]);

const ROBOTICS_NATIVE_BLOCK_EXTENSIONS = new Set([
  ".iqblocks",
  ".goblocks",
  ".vexblocks",
  ".v5blocks",
]);

export const ROBOTICS_RAW_EXTENSIONS = new Set([
  ".ev3",
  ".llsp",
  ".llsp3",
  ".lms",
  ".rbf",
  ".rbt",
  ".io",
  ".lxf",
  ".ldr",
  ".mpd",
  ".stl",
  ".obj",
  ".hex",
  ".uf2",
  ".mblock",
  ".vex",
]);

const DETERMINISTIC_ZIP_TIMESTAMP = new Date("2026-01-01T00:00:00.000Z");

/**
 * Writes a deterministic `.zip` archive (sorted entries + fixed entry header timestamp)
 * so repeated folder scans do not change the `.zip` file's SHA-256 when source files are unchanged.
 */
export function writeDeterministicZipFile(
  bundleZipPath: string,
  entries: Array<{ entryName: string; data: Buffer }>
): void {
  const sortedEntries = [...entries].sort((a, b) =>
    a.entryName.localeCompare(b.entryName, "en")
  );
  const zip = new AdmZip();
  for (const item of sortedEntries) {
    zip.addFile(item.entryName, item.data);
  }
  for (const zipEntry of zip.getEntries()) {
    zipEntry.header.time = DETERMINISTIC_ZIP_TIMESTAMP;
  }
  const nextZipBuffer = zip.toBuffer();
  if (fs.existsSync(bundleZipPath)) {
    try {
      const existingBuf = fs.readFileSync(bundleZipPath);
      if (existingBuf.equals(nextZipBuffer)) {
        return;
      }
    } catch {
      // Rewrite below if unreadable
    }
  }
  fs.writeFileSync(bundleZipPath, nextZipBuffer);
}

export const ROBOTICS_ZIP_CONTAINER_EXTENSIONS = new Set([
  ".ev3",
  ".llsp",
  ".llsp3",
  ".io",
  ".lxf",
  ".mblock",
]);

export type SpckRelatedLinkCategory = "LIVE_PRODUCT" | "SOURCE_DOWNLOAD" | "OTHER_DOC";

export interface SpckRelatedLink {
  name: string;
  url: string;
  category?: SpckRelatedLinkCategory;
  categoryLabel?: string;
}

export type SpckThumbnailSourceType =
  | "TEACHER_UPLOADED"
  | "PRODUCT_IMAGE"
  | "APP_SCREENSHOT"
  | "RECONSTRUCTED_APP_SHOT"
  | "DEFAULT_MINDX_LOGO";

export interface SpckThumbnailInspection {
  thumbnailPath: string;
  sourceType: SpckThumbnailSourceType;
  isDefaultMindxLogo: boolean;
  badgeLabel: string;
  width: number | null;
  height: number | null;
  aspectRatio: number | null;
  is16By9: boolean;
  aspectRatioLabel: string;
  qualityWarning: string | null;
}

export function classifySpckRelatedLink(link: {
  name?: string | null;
  url?: string | null;
}): {
  category: SpckRelatedLinkCategory;
  categoryLabel: string;
} {
  const urlStr = String(link?.url || "").trim().toLowerCase();
  const nameStr = stripVietnameseDiacritics(String(link?.name || "").trim()).toLowerCase();

  if (
    /\.github\.io\b|\.vercel\.app\b|\.netlify\.app\b|\.pages\.dev\b|\.web\.app\b|\.firebaseapp\.com\b|scratch\.mit\.edu\/projects\/|replit\.com\/|repl\.co\b|codepen\.io\/|itch\.io\/|gx\.games\/|makecode\.com\/|tinkercad\.com\/|figma\.com\/proto/i.test(
      urlStr
    ) ||
    /(?:chay\s*thu|live\s*demo|web\s*demo|su\s*dung\s*san\s*pham|trai\s*nghiem|choi\s*thu|choi\s*game)/i.test(
      nameStr
    )
  ) {
    return {
      category: "LIVE_PRODUCT",
      categoryLabel: "Chạy thử sản phẩm",
    };
  }

  if (
    /drive\.google\.com\/|github\.com\/|gitlab\.com\/|dropbox\.com\/|onedrive\.live\.com\/|1drv\.ms\/|mega\.nz\//i.test(
      urlStr
    ) ||
    /(?:ma\s*nguon|source\s*code|tai\s*xuong|download|google\s*drive|thu\s*muc\s*drive)/i.test(
      nameStr
    )
  ) {
    return {
      category: "SOURCE_DOWNLOAD",
      categoryLabel: "Mã nguồn/Tải xuống",
    };
  }

  return {
    category: "OTHER_DOC",
    categoryLabel: "Tài liệu khác",
  };
}

export function extractImageDimensionsFromBuffer(
  buf: Buffer,
  ext: string
): { width: number; height: number } | null {
  if (!buf || buf.length < 24) return null;
  const lowerExt = (ext || "").toLowerCase();

  // PNG
  if (
    lowerExt === ".png" ||
    (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47)
  ) {
    if (buf.length >= 24) {
      const width = buf.readUInt32BE(16);
      const height = buf.readUInt32BE(20);
      if (width > 0 && height > 0) return { width, height };
    }
  }

  // JPEG
  if (lowerExt === ".jpg" || lowerExt === ".jpeg" || (buf[0] === 0xff && buf[1] === 0xd8)) {
    let offset = 2;
    while (offset + 9 < buf.length) {
      if (buf[offset] !== 0xff) {
        offset++;
        continue;
      }
      const marker = buf[offset + 1];
      if (marker === 0xff) {
        offset++;
        continue;
      }
      if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
        offset += 2;
        continue;
      }
      if (offset + 4 > buf.length) break;
      const segLen = buf.readUInt16BE(offset + 2);
      if (segLen < 2) break;
      const isSof =
        marker >= 0xc0 &&
        marker <= 0xcf &&
        marker !== 0xc4 &&
        marker !== 0xc8 &&
        marker !== 0xcc;
      if (isSof && offset + 9 <= buf.length) {
        const height = buf.readUInt16BE(offset + 5);
        const width = buf.readUInt16BE(offset + 7);
        if (width > 0 && height > 0) return { width, height };
      }
      offset += 2 + segLen;
    }
  }

  // WebP
  if (
    lowerExt === ".webp" ||
    (buf.length >= 30 &&
      buf.toString("ascii", 0, 4) === "RIFF" &&
      buf.toString("ascii", 8, 12) === "WEBP")
  ) {
    const chunkType = buf.toString("ascii", 12, 16);
    if (chunkType === "VP8 " && buf.length >= 30) {
      const width = buf.readUInt16LE(26) & 0x3fff;
      const height = buf.readUInt16LE(28) & 0x3fff;
      if (width > 0 && height > 0) return { width, height };
    } else if (chunkType === "VP8L" && buf.length >= 25) {
      const b0 = buf[21];
      const b1 = buf[22];
      const b2 = buf[23];
      const b3 = buf[24];
      const width = 1 + (((b1 & 0x3f) << 8) | b0);
      const height = 1 + (((b3 & 0x0f) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6));
      if (width > 0 && height > 0) return { width, height };
    } else if (chunkType === "VP8X" && buf.length >= 30) {
      const width = 1 + buf.readUIntLE(24, 3);
      const height = 1 + buf.readUIntLE(27, 3);
      if (width > 0 && height > 0) return { width, height };
    }
  }

  return null;
}

export function inspectSpckThumbnail(rawThumbnailPath?: string | null): SpckThumbnailInspection {
  const trimmed = String(rawThumbnailPath || "").trim();
  const defaultLogoPath = path.resolve(process.cwd(), "data", "config", "default-spck-thumbnail.png");

  const isDefaultLogo =
    !trimmed ||
    path.basename(trimmed).toLowerCase() === "default-spck-thumbnail.png" ||
    path.resolve(trimmed).toLowerCase() === defaultLogoPath.toLowerCase();

  if (isDefaultLogo) {
    return {
      thumbnailPath: trimmed || defaultLogoPath,
      sourceType: "DEFAULT_MINDX_LOGO",
      isDefaultMindxLogo: true,
      badgeLabel: "Ảnh mặc định — nên bổ sung ảnh sản phẩm",
      width: null,
      height: null,
      aspectRatio: null,
      is16By9: false,
      aspectRatioLabel: "Logo mặc định",
      qualityWarning: "Ảnh mặc định — nên bổ sung ảnh sản phẩm",
    };
  }

  let sourceType: SpckThumbnailSourceType = "PRODUCT_IMAGE";
  const isDriveStudentPhoto = /[\\/]_spck_owner_uploads[\\/]thumb_gdrive_/i.test(trimmed);
  if (/[\\/]_spck_owner_uploads[\\/]/i.test(trimmed)) {
    sourceType = "TEACHER_UPLOADED";
  } else if (/[\\/]_spck_app_shots[\\/]/i.test(trimmed)) {
    const baseLower = path.basename(trimmed).toLowerCase();
    if (/(?:synthetic|reconstruct|fallback|phuc[_-]?dung)/i.test(baseLower)) {
      sourceType = "RECONSTRUCTED_APP_SHOT";
    } else {
      sourceType = "APP_SCREENSHOT";
    }
  }

  let width: number | null = null;
  let height: number | null = null;
  try {
    const safe = assertPathAllowed(trimmed);
    if (fs.existsSync(safe) && fs.statSync(safe).isFile()) {
      const buf = fs.readFileSync(safe);
      const dims = extractImageDimensionsFromBuffer(buf, path.extname(safe));
      if (dims) {
        width = dims.width;
        height = dims.height;
      }
    }
  } catch {}

  const aspectRatio = width && height ? width / height : null;
  const is16By9 = aspectRatio !== null ? Math.abs(aspectRatio - 16 / 9) <= 0.16 : false;
  const is4By3 = aspectRatio !== null ? Math.abs(aspectRatio - 4 / 3) <= 0.1 : false;
  const aspectRatioLabel =
    width && height
      ? is16By9
        ? `16:9 (${width}×${height})`
        : is4By3
        ? `4:3 (${width}×${height})`
        : `${width}×${height}`
      : "Chưa rõ kích thước";

  if (isDriveStudentPhoto) {
    return {
      thumbnailPath: trimmed,
      sourceType,
      isDefaultMindxLogo: false,
      badgeLabel:
        width && height ? `Ảnh HV từ Drive (${width}×${height})` : "Ảnh HV từ Drive",
      width,
      height,
      aspectRatio,
      is16By9,
      aspectRatioLabel,
      qualityWarning: null,
    };
  }

  const warnings: string[] = [];
  if (sourceType === "RECONSTRUCTED_APP_SHOT") {
    warnings.push("Ảnh giao diện phục dựng");
  }
  if (aspectRatio !== null && !is16By9) {
    warnings.push(`Khác tỷ lệ 16:9 (${width}×${height})`);
  }

  return {
    thumbnailPath: trimmed,
    sourceType,
    isDefaultMindxLogo: false,
    badgeLabel: is16By9
      ? `Ảnh sản phẩm 16:9 (${width}×${height})`
      : warnings.length > 0
      ? warnings.join(" • ")
      : aspectRatioLabel,
    width,
    height,
    aspectRatio,
    is16By9,
    aspectRatioLabel,
    qualityWarning: warnings.length > 0 ? warnings.join(" • ") : null,
  };
}

export function validateSpckResourceLimits(params: {
  screenshots?: unknown[];
  attachments?: unknown[];
  youtubeUrls?: unknown[];
  relatedLinks?: unknown[];
}): { valid: boolean; reason?: string } {
  if (Array.isArray(params.screenshots) && params.screenshots.length > MAX_SPCK_SCREENSHOTS) {
    return {
      valid: false,
      reason: `Số lượng ảnh sản phẩm vượt quá giới hạn LMS (${params.screenshots.length}/${MAX_SPCK_SCREENSHOTS} ảnh). Vui lòng bỏ bớt thay vì cắt tự động.`,
    };
  }
  if (Array.isArray(params.attachments) && params.attachments.length > MAX_SPCK_ATTACHMENTS) {
    return {
      valid: false,
      reason: `Số lượng tài liệu đính kèm vượt quá giới hạn LMS (${params.attachments.length}/${MAX_SPCK_ATTACHMENTS} tệp). Vui lòng bỏ bớt hoặc gom vào file .zip.`,
    };
  }
  if (Array.isArray(params.youtubeUrls) && params.youtubeUrls.length > MAX_SPCK_YOUTUBE_URLS) {
    return {
      valid: false,
      reason: `Số lượng link YouTube vượt quá giới hạn LMS (${params.youtubeUrls.length}/${MAX_SPCK_YOUTUBE_URLS} link).`,
    };
  }
  if (Array.isArray(params.relatedLinks) && params.relatedLinks.length > MAX_SPCK_RELATED_LINKS) {
    return {
      valid: false,
      reason: `Số lượng đường dẫn liên quan vượt quá giới hạn LMS (${params.relatedLinks.length}/${MAX_SPCK_RELATED_LINKS} link).`,
    };
  }
  return { valid: true };
}

export interface ParsedLinksFileResult {
  customTitle?: string;
  youtubeUrls: string[];
  relatedLinks: SpckRelatedLink[];
  allYoutubeUrls?: string[];
  allRelatedLinks?: SpckRelatedLink[];
  warnings: string[];
}

export type SpckPackageThumbnailSource =
  | "OWNER_UPLOAD"
  | "OWNER_ROOT_PHOTO"
  | "AUTO_IMAGE"
  | "DEFAULT_LOGO";

export interface StudentSpckPackage {
  folderName: string;
  folderPath: string;
  projectTitle: string;
  rawProjectTitle?: string;
  thumbnailPath: string;
  thumbnailInspection?: SpckThumbnailInspection;
  /** Where the chosen Thumbnail comes from (Owner photos always win over auto screenshots). */
  thumbnailSource?: SpckPackageThumbnailSource;
  /** All Owner-provided photos found (owner uploads + unreferenced root photos), in priority order. */
  ownerPhotos?: string[];
  screenshots: string[];
  attachments: string[];
  youtubeUrls: string[];
  relatedLinks: SpckRelatedLink[];
  allScreenshots?: string[];
  allAttachments?: string[];
  allYoutubeUrls?: string[];
  allRelatedLinks?: SpckRelatedLink[];
  warnings: string[];
}

export interface ScannedClassSpckItem {
  folderName: string;
  folderPath: string;
  match: FolderStudentMatchResult;
  packageData: StudentSpckPackage;
}

export interface ScanClassSpckDirectoryResult {
  classId: string;
  rootFolderPath: string;
  scannedAt: string;
  totalFolders: number;
  items: ScannedClassSpckItem[];
}

export function getDefaultMindxLogoThumbnailPath(): string {
  return path.resolve(process.cwd(), "data", "config", "default-spck-thumbnail.png");
}

export const DEFAULT_SPCK_THUMBNAIL_PATH = getDefaultMindxLogoThumbnailPath();

/**
 * Normalizes project title whitespace and falls back to `SPCK <Name>` when empty.
 * Does NOT silently slice titles > 100 chars so `validateSpckTitleLength` can reject over-limit titles explicitly.
 */
export function sanitizeSpckTitle(rawTitle: string, fallbackName: string): string {
  const cleaned = (rawTitle || "").replace(/\s+/g, " ").trim();
  const base = cleaned || `SPCK ${(fallbackName || "Học Viên").replace(/\s+/g, " ").trim()}`;
  return base;
}

/**
 * Checks whether a hostname belongs to YouTube.
 */
export function isYoutubeHostname(hostname: string): boolean {
  const host = (hostname || "").toLowerCase().replace(/^www\./, "");
  return (
    host === "youtube.com" ||
    host === "m.youtube.com" ||
    host === "youtu.be" ||
    host === "studio.youtube.com" ||
    host.endsWith(".youtube.com")
  );
}

/**
 * Validates that a YouTube URL uses HTTP(S) and a valid YouTube hostname.
 */
export function validateSpckYoutubeUrl(rawUrl: string): {
  valid: boolean;
  normalizedUrl?: string;
  reason?: string;
} {
  const trimmed = String(rawUrl || "").trim();
  if (!trimmed) {
    return { valid: false, reason: "Đường dẫn YouTube rỗng." };
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return {
        valid: false,
        reason: `Đường dẫn YouTube '${trimmed}' sử dụng giao thức không hợp lệ (${parsed.protocol}). Chỉ chấp nhận http/https.`,
      };
    }
    if (!isYoutubeHostname(parsed.hostname)) {
      return {
        valid: false,
        reason: `Đường dẫn '${trimmed}' không thuộc tên miền YouTube hợp lệ.`,
      };
    }
    return { valid: true, normalizedUrl: parsed.toString() };
  } catch {
    return {
      valid: false,
      reason: `Đường dẫn YouTube '${trimmed}' không phải URL hợp lệ.`,
    };
  }
}

/**
 * Validates that a Related Link URL uses HTTP(S).
 */
export function validateSpckRelatedUrl(rawUrl: string): {
  valid: boolean;
  normalizedUrl?: string;
  reason?: string;
} {
  const trimmed = String(rawUrl || "").trim();
  if (!trimmed) {
    return { valid: false, reason: "Đường dẫn liên quan rỗng." };
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return {
        valid: false,
        reason: `Đường dẫn liên quan '${trimmed}' sử dụng giao thức không hợp lệ (${parsed.protocol}). Chỉ chấp nhận http/https.`,
      };
    }
    return { valid: true, normalizedUrl: parsed.toString() };
  } catch {
    return {
      valid: false,
      reason: `Đường dẫn liên quan '${trimmed}' không phải URL hợp lệ.`,
    };
  }
}

/**
 * Validates that an attachment file is in ALLOWED_ATTACHMENT_EXTENSIONS and has valid binary/package structure.
 */
export function validateSpckAttachmentFile(fullEntryPath: string): {
  valid: boolean;
  reason?: string;
} {
  const safePath = assertPathAllowed(fullEntryPath);
  if (!fs.existsSync(safePath)) {
    return { valid: false, reason: `Không tìm thấy tài liệu đính kèm trên ổ cứng: '${fullEntryPath}'` };
  }
  let lstat: fs.Stats;
  try {
    lstat = fs.lstatSync(safePath);
  } catch {
    return { valid: false, reason: `Không thể đọc thuộc tính file đính kèm: '${fullEntryPath}'` };
  }
  if (lstat.isSymbolicLink() || !lstat.isFile()) {
    return { valid: false, reason: `Tài liệu đính kèm '${path.basename(safePath)}' không phải là file hợp lệ.` };
  }
  if (lstat.size === 0) {
    return { valid: false, reason: `Tài liệu đính kèm '${path.basename(safePath)}' rỗng (0 bytes) nên bị bỏ qua.` };
  }
  const fileName = path.basename(safePath);
  const ext = path.extname(fileName).toLowerCase();
  if (!ALLOWED_ATTACHMENT_EXTENSIONS.has(ext)) {
    return {
      valid: false,
      reason: `File '${fileName}' có phần mở rộng '${ext}' không nằm trong danh mục hỗ trợ của LMS.`,
    };
  }

  const buf = fs.readFileSync(safePath);
  if (TEXT_ATTACHMENT_EXTENSIONS.has(ext)) {
    if (buf.includes(0x00)) {
      return {
        valid: false,
        reason: `File mã nguồn '${fileName}' chứa dữ liệu nhị phân không hợp lệ (null byte) nên bị loại bỏ.`,
      };
    }
    const textContent = buf.toString("utf8").replace(/^\uFEFF/, "");
    if (textContent.trim().length === 0) {
      return {
        valid: false,
        reason: `Tài liệu đính kèm '${fileName}' chỉ chứa khoảng trắng nên bị bỏ qua.`,
      };
    }
  }
  if (ROBOTICS_NATIVE_BLOCK_EXTENSIONS.has(ext)) {
    const hasZipMagic =
      buf.length >= 4 &&
      buf[0] === 0x50 &&
      buf[1] === 0x4b &&
      buf[2] === 0x03 &&
      buf[3] === 0x04;
    if (hasZipMagic) {
      const zipCheck = parseZipArchiveBuffer(buf, fileName);
      if (!zipCheck.success) {
        return {
          valid: false,
          reason: `File Robotics '${fileName}' bị hỏng cấu trúc nén: ${zipCheck.errorReason || "PARSE_ERROR"}`,
        };
      }
    } else if (buf.includes(0x00) || buf.toString("utf8").trim().length === 0) {
      return {
        valid: false,
        reason: `File Robotics '${fileName}' rỗng hoặc không đúng định dạng.`,
      };
    }
  } else if (ext === ".pdf") {
    const pdfCheck = parseMediaBuffer(buf, fileName, ext);
    if (!pdfCheck.success) {
      return {
        valid: false,
        reason: `Tài liệu PDF '${fileName}' bị hỏng cấu trúc nên bị loại bỏ: ${pdfCheck.errorReason || "PARSE_ERROR"}`,
      };
    }
  } else if (ext === ".zip") {
    const zipCheck = parseZipArchiveBuffer(buf, fileName);
    if (!zipCheck.success) {
      return {
        valid: false,
        reason: `Gói nén ZIP '${fileName}' bị hỏng cấu trúc: ${zipCheck.errorReason || "PARSE_ERROR"}`,
      };
    }
  } else if (ext === ".sb3") {
    const sb3Check = parseScratchSb3Buffer(buf, fileName);
    if (!sb3Check.success) {
      return {
        valid: false,
        reason: `Gói Scratch '${fileName}' bị hỏng cấu trúc: ${sb3Check.errorReason || "PARSE_ERROR"}`,
      };
    }
  } else if (ext === ".yyz") {
    const yyzCheck = parseGameMakerBuffer(buf, fileName, ".yyz");
    if (!yyzCheck.success) {
      return {
        valid: false,
        reason: `Gói GameMaker '${fileName}' bị hỏng cấu trúc: ${yyzCheck.errorReason || "PARSE_ERROR"}`,
      };
    }
  } else if (ext === ".docx" || ext === ".pptx") {
    const hasZipSignature =
      buf.length >= 4 &&
      buf[0] === 0x50 &&
      buf[1] === 0x4b &&
      buf[2] === 0x03 &&
      buf[3] === 0x04;
    if (!hasZipSignature) {
      return {
        valid: false,
        reason: `Tài liệu Office '${fileName}' thiếu chữ ký gói OpenXML (PK\\x03\\x04).`,
      };
    }
    try {
      const zip = new AdmZip(buf);
      const entries = zip.getEntries().map((e) => e.entryName.replace(/\\/g, "/"));
      const hasContentTypes = entries.includes("[Content_Types].xml");
      const expectedPrefix = ext === ".docx" ? "word/" : "ppt/";
      const hasMainFolder = entries.some((name) => name.startsWith(expectedPrefix));
      if (!hasContentTypes || !hasMainFolder) {
        return {
          valid: false,
          reason: `Tài liệu Office '${fileName}' thiếu cấu trúc '${expectedPrefix}' hoặc '[Content_Types].xml'.`,
        };
      }
    } catch (err) {
      return {
        valid: false,
        reason: `Tài liệu Office '${fileName}' không thể giải nén OpenXML: ${
          err instanceof Error ? err.message : String(err)
        }`,
      };
    }
  }

  return { valid: true };
}

/**
 * Parses the content of a `links.txt` file into YouTube URLs (max 5) and Related Links (max 5).
 */
export function parseLinksTxtContent(rawText: string): ParsedLinksFileResult {
  const youtubeUrls: string[] = [];
  const relatedLinks: SpckRelatedLink[] = [];
  const allYoutubeUrls: string[] = [];
  const allRelatedLinks: SpckRelatedLink[] = [];
  const warnings: string[] = [];
  let customTitle: string | undefined;

  const seenYoutube = new Set<string>();
  const seenRelated = new Set<string>();

  const lines = (rawText || "").split(/\r?\n/);

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line || line.startsWith("#") || line.startsWith("//")) {
      continue;
    }

    // Optional custom title directive: "Title: ..." or "Tiêu đề: ..."
    const titleMatch = line.match(/^(?:title|tieu\s*de|tiêu\s*đề)\s*:\s*(.+)$/i);
    if (titleMatch && ! /^https?:\/\//i.test(titleMatch[1].trim())) {
      customTitle = titleMatch[1].trim();
      continue;
    }

    // Markdown link [Label](https://...)
    let explicitLabel = "";
    let candidateUrl = line;

    const mdMatch = line.match(/^\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)$/i);
    if (mdMatch) {
      explicitLabel = mdMatch[1].trim();
      candidateUrl = mdMatch[2].trim();
    } else if (line.includes("|")) {
      const parts = line.split("|");
      const lastPart = parts[parts.length - 1].trim();
      if (/^https?:\/\//i.test(lastPart)) {
        explicitLabel = parts.slice(0, -1).join("|").trim();
        candidateUrl = lastPart;
      }
    } else {
      const colonUrlMatch = line.match(/^([^:]+):\s*(https?:\/\/\S+)$/i);
      if (colonUrlMatch && !/^https?$/i.test(colonUrlMatch[1].trim())) {
        explicitLabel = colonUrlMatch[1].trim();
        candidateUrl = colonUrlMatch[2].trim();
      }
    }

    let parsedUrl: URL;
    try {
      parsedUrl = new URL(candidateUrl);
      if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
        warnings.push(`Dòng ${i + 1} trong links.txt có giao thức không hợp lệ: '${line}'`);
        continue;
      }
    } catch {
      warnings.push(`Dòng ${i + 1} trong links.txt không phải URL hợp lệ: '${line}'`);
      continue;
    }

    const normalizedHref = parsedUrl.toString();

    if (isYoutubeHostname(parsedUrl.hostname)) {
      if (seenYoutube.has(normalizedHref)) continue;
      seenYoutube.add(normalizedHref);
      allYoutubeUrls.push(normalizedHref);
      if (youtubeUrls.length >= MAX_SPCK_YOUTUBE_URLS) {
        warnings.push(
          `Vượt quá giới hạn ${MAX_SPCK_YOUTUBE_URLS} link YouTube trên LMS. Đã bỏ qua: ${normalizedHref}`
        );
        continue;
      }
      youtubeUrls.push(normalizedHref);
    } else {
      if (seenRelated.has(normalizedHref)) continue;
      seenRelated.add(normalizedHref);
      const cleanHost = parsedUrl.hostname.replace(/^www\./i, "");
      const linkName = (explicitLabel || `Link dự án (${cleanHost})`).slice(0, 80).trim();
      const finalName = linkName || "Link sản phẩm";
      const cls = classifySpckRelatedLink({ name: finalName, url: normalizedHref });
      const relItem: SpckRelatedLink = {
        name: finalName,
        url: normalizedHref,
        category: cls.category,
        categoryLabel: cls.categoryLabel,
      };
      allRelatedLinks.push(relItem);
      if (relatedLinks.length >= MAX_SPCK_RELATED_LINKS) {
        warnings.push(
          `Vượt quá giới hạn ${MAX_SPCK_RELATED_LINKS} đường dẫn liên quan trên LMS. Đã bỏ qua: ${normalizedHref}`
        );
        continue;
      }
      relatedLinks.push(relItem);
    }
  }

  return {
    customTitle,
    youtubeUrls,
    relatedLinks,
    allYoutubeUrls,
    allRelatedLinks,
    warnings,
  };
}

/**
 * Validates a raw Robotics model/code file before packaging it into a ZIP archive.
 */
export function validateRoboticsRawFile(fullEntryPath: string): {
  valid: boolean;
  reason?: string;
} {
  const safePath = assertPathAllowed(fullEntryPath);
  if (!fs.existsSync(safePath)) {
    return { valid: false, reason: `Không tìm thấy file Robotics: '${fullEntryPath}'` };
  }
  let lstat: fs.Stats;
  try {
    lstat = fs.lstatSync(safePath);
  } catch {
    return { valid: false, reason: `Không thể đọc thuộc tính file Robotics: '${fullEntryPath}'` };
  }
  const fileName = path.basename(safePath);
  if (lstat.isSymbolicLink() || !lstat.isFile()) {
    return { valid: false, reason: `File Robotics '${fileName}' không phải là file hợp lệ.` };
  }
  if (lstat.size === 0) {
    return { valid: false, reason: `File Robotics '${fileName}' rỗng (0 bytes) nên bị loại bỏ.` };
  }
  const ext = path.extname(fileName).toLowerCase();
  const buf = fs.readFileSync(safePath);

  if (ROBOTICS_ZIP_CONTAINER_EXTENSIONS.has(ext)) {
    const hasZipMagic =
      buf.length >= 4 &&
      buf[0] === 0x50 &&
      buf[1] === 0x4b &&
      buf[2] === 0x03 &&
      buf[3] === 0x04;
    if (!hasZipMagic) {
      return {
        valid: false,
        reason: `File Robotics '${fileName}' (${ext}) thiếu chữ ký gói nén hợp lệ (PK\\x03\\x04) nên bị loại bỏ.`,
      };
    }
    try {
      const zip = new AdmZip(buf);
      const entries = zip.getEntries();
      if (!entries || entries.length === 0) {
        return {
          valid: false,
          reason: `File Robotics '${fileName}' (${ext}) có gói nén rỗng nên bị loại bỏ.`,
        };
      }
    } catch (err) {
      return {
        valid: false,
        reason: `File Robotics '${fileName}' (${ext}) bị hỏng cấu trúc gói nén: ${
          err instanceof Error ? err.message : String(err)
        }`,
      };
    }
  } else if (ext === ".ino" || ext === ".hex" || ext === ".ldr" || ext === ".mpd" || ext === ".v5python") {
    const textSample = buf.toString("utf-8").trim();
    if (!textSample || buf.includes(0x00)) {
      return {
        valid: false,
        reason: `File Robotics '${fileName}' (${ext}) bị hỏng hoặc chứa dữ liệu nhị phân không hợp lệ.`,
      };
    }
  }

  return { valid: true };
}

/**
 * Checks whether a filename indicates a dedicated thumbnail/cover image.
 */
function isThumbnailFilename(fileName: string): boolean {
  const baseName = stripVietnameseDiacritics(path.parse(fileName).name);
  return /(?:^|[^a-z0-9])(?:thumb|thumbnail|bia|cover|anh\s*bia)(?:$|[^a-z0-9])/i.test(baseName) ||
    baseName.includes("thumb") ||
    baseName.includes("bia") ||
    baseName.includes("cover");
}

function isExplicitProductScreenshotFilename(fileName: string): boolean {
  const baseName = stripVietnameseDiacritics(path.parse(fileName).name);
  return /^(?:screenshots?|anh[\s_-]*chup|man[\s_-]*hinh)(?:$|[\s_-]*\d+)/i.test(baseName);
}

/** Filenames that typically belong to photos the Owner/teacher took (presentation, demo, class photos). */
const OWNER_PHOTO_NAME_REGEX =
  /(thumb|thumbnail|bia|cover|demo|thuyet\s*trinh|trinh\s*bay|hoc\s*vien|hocvien|student|photo|img[_-]?\d|dsc|pxl|chup|poster|banner|san\s*pham|sanpham|spck)/i;
/**
 * Strong evidence of an Owner photo (class presentation / camera file names / explicit thumbnail).
 * Generic design words like `banner`, `poster`, `photo`, `cover` are NOT enough when the project
 * has Python/JS code that may build asset names dynamically (V272-R2-02).
 */
const STRONG_OWNER_PHOTO_NAME_REGEX =
  /(demo|demo[\s_-]*day|presentation|thuyet[\s_-]*trinh|trinh[\s_-]*bay|hoc[\s_-]*vien|ca[\s_-]*nhan|chan[\s_-]*dung|thumb|thumbnail|anh[\s_-]*bia|anh[\s_-]*lop|chup|img[_-]?\d{3,}|dsc[_-]?\d|pxl[_-]?\d)/i;
const GENERIC_ROOT_ASSET_STEM_REGEX =
  /^(?:images?|img|bg|background|banner|logo|icons?|avatar|buttons?|btn|cards?|items?|food|drinks?|games?|sprites?|tiles?|walls?|players?|enemy|enemies|bullets?|coins?|hearts?|stars?|menu|home|login|logon|register|regiter|signup|untitled|\d{1,6})$/i;
const CAMERA_OR_PHONE_PHOTO_STEM_REGEX =
  /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?:[_-\s]*\(\d+\))?|\d{10,}[_-]\d+|z\d{8,}|20\d{6}[_-]\d{4,}|img[_-]?\d{3,}|dsc[_-]?\d+|pxl[_-]?\d+|whatsapp\s*image.*|screenshot)/i;

const OWNER_PHOTO_CODE_REFERENCE_EXTS = new Set([
  ".html",
  ".htm",
  ".css",
  ".js",
  ".mjs",
  ".jsx",
  ".ts",
  ".tsx",
  ".py",
  ".ui",
  ".qss",
  ".json",
  ".ipynb",
]);

export function isExplicitOwnerPhotoFilename(fileName: string): boolean {
  const asciiStem = stripVietnameseDiacritics(path.parse(String(fileName || "")).name).trim();
  if (!asciiStem) return false;
  return (
    isThumbnailFilename(fileName) ||
    /(demo|demo[\s_-]*day|presentation|thuyet[\s_-]*trinh|trinh[\s_-]*bay|hoc[\s_-]*vien|ca[\s_-]*nhan|chan[\s_-]*dung|anh[\s_-]*bia|anh[\s_-]*lop)/i.test(
      asciiStem
    )
  );
}

function collectRootPhotoCandidates(
  studentDir: string,
  includeAiVisionLargeUnreferenced: boolean
): string[] {
  let safeStudentDir: string;
  try {
    safeStudentDir = assertPathAllowed(studentDir);
  } catch {
    return [];
  }
  let rootEntries: fs.Dirent[] = [];
  try {
    rootEntries = fs.readdirSync(safeStudentDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const rootImages = rootEntries.filter(
    (e) =>
      e.isFile() &&
      !e.name.startsWith(".") &&
      ALLOWED_IMAGE_EXTENSIONS.has(path.extname(e.name).toLowerCase())
  );
  if (rootImages.length === 0) return [];

  const textChunks: string[] = [];
  const dynamicCodeChunks: string[] = [];
  let hasDynamicCode = false;
  const collectCodeText = (dir: string, depth: number) => {
    if (depth > 3) return;
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (
        entry.name.startsWith(".") ||
        entry.name.startsWith("_spck") ||
        entry.name === "node_modules" ||
        entry.name === "__pycache__" ||
        entry.name === "venv" ||
        entry.name === ".venv"
      ) {
        continue;
      }
      const fp = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        collectCodeText(fp, depth + 1);
      } else if (
        entry.isFile() &&
        OWNER_PHOTO_CODE_REFERENCE_EXTS.has(path.extname(entry.name).toLowerCase())
      ) {
        try {
          if (fs.statSync(fp).size > 3 * 1024 * 1024) continue;
          const raw = fs.readFileSync(fp, "utf8");
          const rawLower = raw.toLowerCase();
          if (/\.(py|js|mjs|jsx|ts|tsx|ipynb)$/i.test(entry.name)) {
            hasDynamicCode = true;
            let folded = rawLower;
            for (let i = 0; i < 4; i++) {
              const next = folded.replace(
                /(["'`])([^"'`\r\n]*)\1\s*\+\s*(["'`])([^"'`\r\n]*)\3/g,
                "$1$2$4$1"
              );
              if (next === folded) break;
              folded = next;
            }
            dynamicCodeChunks.push(rawLower, folded);
            textChunks.push(folded);
          }
          textChunks.push(rawLower);
          try {
            textChunks.push(decodeURIComponent(raw).toLowerCase());
          } catch {
            // ignore malformed URI sequences
          }
        } catch {
          // ignore unreadable code file
        }
      }
    }
  };
  collectCodeText(safeStudentDir, 0);
  const combinedSourceText = textChunks.join("\n");
  const dynamicCodeText = dynamicCodeChunks.join("\n");

  const candidates: Array<{
    fullPath: string;
    isExplicitThumb: boolean;
    isOwnerLikeName: boolean;
    isLandscape: boolean;
    area: number;
    name: string;
  }> = [];

  const isRootImageReferencedByCode = (imgName: string): boolean => {
    const baseLower = imgName.toLowerCase();
    if (combinedSourceText && combinedSourceText.includes(baseLower)) return true;
    const stemLower = path.parse(imgName).name.toLowerCase();
    if (stemLower.length >= 2 && dynamicCodeText) {
      const escapedStem = stemLower.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      if (new RegExp(`["'\`/\\\\]${escapedStem}["'\`]`).test(dynamicCodeText)) return true;
    }
    return false;
  };

  let referencedRootImageCount = 0;
  for (const imgEntry of rootImages) {
    if (isRootImageReferencedByCode(imgEntry.name)) {
      referencedRootImageCount++;
    }
  }

  for (const imgEntry of rootImages) {
    if (isRootImageReferencedByCode(imgEntry.name)) continue;
    const fullPath = path.join(safeStudentDir, imgEntry.name);
    try {
      const buf = fs.readFileSync(fullPath);
      const ext = path.extname(imgEntry.name).toLowerCase();
      if (!parseMediaBuffer(buf, imgEntry.name, ext).success) continue;
      const dims = extractImageDimensionsFromBuffer(buf, ext);
      if (dims && (dims.width < 200 || dims.height < 200)) continue;
      const asciiStem = stripVietnameseDiacritics(path.parse(imgEntry.name).name).trim();
      if (GENERIC_ROOT_ASSET_STEM_REGEX.test(asciiStem)) continue;
      const isExplicitThumb = isThumbnailFilename(imgEntry.name);
      const isOwnerLikeName = OWNER_PHOTO_NAME_REGEX.test(asciiStem);
      const isStrongOwnerName =
        STRONG_OWNER_PHOTO_NAME_REGEX.test(asciiStem) ||
        CAMERA_OR_PHONE_PHOTO_STEM_REGEX.test(asciiStem);
      const isLikelyAssetPrefix =
        /^(?:bg|background|sprite|tile|icon|logo|banner|avatar|card|btn|button)[_-]/i.test(
          asciiStem
        );
      const isCameraLikePhoto =
        (ext === ".jpg" || ext === ".jpeg" || ext === ".webp") &&
        Boolean(dims && dims.width >= 800 && dims.height >= 450) &&
        (referencedRootImageCount <= 1 || isStrongOwnerName) &&
        !isLikelyAssetPrefix;
      const isLargeAiVisionCandidate =
        includeAiVisionLargeUnreferenced &&
        Boolean(dims && dims.width >= 600 && dims.height >= 340) &&
        !isLikelyAssetPrefix;
      // When the project has code that may load images dynamically (Python / JavaScript) or stores
      // multiple referenced assets in the root directory, an unreferenced root image needs STRONG
      // evidence that it was added by the Owner (V272-R2-02) unless specifically inspected by AI Vision.
      const hasStrongOwnerEvidence =
        isStrongOwnerName || isCameraLikePhoto || isLargeAiVisionCandidate;
      if ((hasDynamicCode || referencedRootImageCount >= 2) && !hasStrongOwnerEvidence) continue;
      candidates.push({
        fullPath,
        isExplicitThumb,
        isOwnerLikeName,
        isLandscape: Boolean(dims && dims.width >= dims.height),
        area: dims ? dims.width * dims.height : 0,
        name: imgEntry.name,
      });
    } catch {
      // ignore unreadable image
    }
  }

  candidates.sort((a, b) => {
    if (a.isExplicitThumb !== b.isExplicitThumb) return a.isExplicitThumb ? -1 : 1;
    if (a.isOwnerLikeName !== b.isOwnerLikeName) return a.isOwnerLikeName ? -1 : 1;
    if (a.isLandscape !== b.isLandscape) return a.isLandscape ? -1 : 1;
    if (a.area !== b.area) return b.area - a.area;
    return a.name.localeCompare(b.name, "en");
  });

  return candidates.map((c) => c.fullPath);
}

/**
 * Finds photos the Owner placed DIRECTLY in the root of a student's SPCK folder (e.g. a class
 * presentation photo `Demo.png`, a cover image, a photo of the student with the product) that are
 * NOT used as assets inside the student's own code (`.html/.css/.js/.py/.ui/.qss/...`).
 *
 * Sorted by priority: explicit thumbnail/cover names → owner-like photo names → larger images first.
 * Tiny icons (< 200px on any side) and corrupted images are ignored.
 */
export function findOwnerProvidedRootPhotos(studentDir: string): string[] {
  return collectRootPhotoCandidates(studentDir, false);
}

/**
 * Lists unreferenced root photos suitable for AI Vision personal/Demo-Day verification.
 */
export function listPotentialPersonalRootPhotoCandidates(studentDir: string): string[] {
  return collectRootPhotoCandidates(studentDir, true);
}

export function isOwnerPhotoTranscodeFilename(fileName: string): boolean {
  return /^owner_photo_[a-f0-9]{6,16}\.png$/i.test(String(fileName || "").trim());
}

export function isSensitiveSecretFile(fileName: string, rawBuf?: Buffer): boolean {
  const lower = String(fileName || "").trim().toLowerCase();
  if (!lower) return false;
  if (
    lower === ".env" ||
    lower.startsWith(".env.") ||
    lower === ".npmrc" ||
    lower === ".netrc" ||
    lower === ".pypirc" ||
    lower === ".htpasswd" ||
    lower === ".git-credentials"
  ) {
    return true;
  }
  if (
    /\.(?:pem|key|pfx|p12|jks|keystore|kdbx|ovpn)$/i.test(lower) ||
    /^id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?$/i.test(lower)
  ) {
    return true;
  }
  if (
    /^(?:credentials?|secrets?|tokens?|service[-_]?account.*|firebase[-_]?adminsdk.*)\.json$/i.test(
      lower
    )
  ) {
    return true;
  }
  if (rawBuf && rawBuf.length > 0 && rawBuf.length <= 64 * 1024) {
    try {
      const txt = rawBuf.toString("utf8");
      if (/-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/.test(txt)) {
        return true;
      }
      if (
        lower.endsWith(".json") &&
        ((/"private_key"\s*:/i.test(txt) && /"client_email"\s*:/i.test(txt)) ||
          /"(?:client_secret|gemini_api_key|lms_password|teaching_password|refresh_token)"\s*:/i.test(
            txt
          ))
      ) {
        return true;
      }
    } catch {}
  }
  return false;
}

function registerOwnerPhotoInActiveManifest(shotsDir: string, fileName: string): void {
  try {
    const manifestPath = assertPathAllowed(path.join(shotsDir, ".active_shots.json"));
    if (!fs.existsSync(manifestPath) || !fs.statSync(manifestPath).isFile()) {
      return;
    }
    const parsed = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as {
      version?: number;
      updatedAt?: string;
      files?: unknown[];
    };
    if (!Array.isArray(parsed?.files)) {
      return;
    }
    const list = parsed.files.map((f) => String(f || "").trim()).filter(Boolean);
    if (!list.some((f) => f.toLowerCase() === fileName.toLowerCase())) {
      list.push(fileName);
      list.sort((a, b) => a.localeCompare(b, "en"));
      fs.writeFileSync(
        manifestPath,
        JSON.stringify(
          {
            version: parsed.version || 1,
            updatedAt: new Date().toISOString(),
            files: list,
          },
          null,
          2
        ),
        "utf8"
      );
    }
  } catch {
    // Non-fatal
  }
}

export function resolveWebpOwnerPhotoTargetPath(
  webpPath: string,
  studentFolderPath: string
): { safeWebpPath: string; shotsDir: string; targetFileName: string; targetPngPath: string; buf: Buffer } {
  const safeWebpPath = assertPathAllowed(webpPath);
  const safeStudentDir = assertPathAllowed(studentFolderPath);
  const buf = fs.readFileSync(safeWebpPath);
  const hash8 = crypto.createHash("sha256").update(buf).digest("hex").slice(0, 8);
  const shotsDir = assertPathAllowed(path.join(safeStudentDir, "_spck_app_shots"));
  const targetFileName = `owner_photo_${hash8}.png`;
  const targetPngPath = assertPathAllowed(path.join(shotsDir, targetFileName));
  return { safeWebpPath, shotsDir, targetFileName, targetPngPath, buf };
}

export function transcodeWebpOwnerPhotoToPngSync(
  imgPath: string,
  studentFolderPath: string,
  skipSyncNormalize = false
): string {
  if (!imgPath || path.extname(imgPath).toLowerCase() !== ".webp") {
    return imgPath;
  }
  try {
    const { shotsDir, targetFileName, targetPngPath, buf } = resolveWebpOwnerPhotoTargetPath(
      imgPath,
      studentFolderPath
    );
    if (
      fs.existsSync(targetPngPath) &&
      !fs.lstatSync(targetPngPath).isSymbolicLink() &&
      fs.statSync(targetPngPath).size > 32
    ) {
      registerOwnerPhotoInActiveManifest(shotsDir, targetFileName);
      return targetPngPath;
    }
    if (skipSyncNormalize) {
      return imgPath;
    }
    const [normBuf] = normalizeImagesToLms16x9Sync([
      { buffer: buf, mimeType: "image/webp", fit: "contain" },
    ]);
    if (normBuf && normBuf.length > 32) {
      fs.mkdirSync(shotsDir, { recursive: true });
      const tmpPath = `${targetPngPath}.tmp`;
      if (fs.lstatSync(tmpPath, { throwIfNoEntry: false })) {
        fs.unlinkSync(tmpPath);
      }
      fs.writeFileSync(tmpPath, normBuf);
      fs.renameSync(tmpPath, targetPngPath);
      registerOwnerPhotoInActiveManifest(shotsDir, targetFileName);
      return targetPngPath;
    }
  } catch {
    // Fallback to original path on non-fatal conversion error
  }
  return imgPath;
}

export async function transcodeWebpOwnerPhotoToPngAsync(
  imgPath: string,
  studentFolderPath: string
): Promise<string> {
  if (!imgPath || path.extname(imgPath).toLowerCase() !== ".webp") {
    return imgPath;
  }
  try {
    const { shotsDir, targetFileName, targetPngPath, buf } = resolveWebpOwnerPhotoTargetPath(
      imgPath,
      studentFolderPath
    );
    if (
      fs.existsSync(targetPngPath) &&
      !fs.lstatSync(targetPngPath).isSymbolicLink() &&
      fs.statSync(targetPngPath).size > 32
    ) {
      registerOwnerPhotoInActiveManifest(shotsDir, targetFileName);
      return targetPngPath;
    }
    const [normBuf] = await normalizeImagesToLms16x9([
      { buffer: buf, mimeType: "image/webp", fit: "contain" },
    ]);
    if (normBuf && normBuf.length > 32) {
      fs.mkdirSync(shotsDir, { recursive: true });
      const tmpPath = `${targetPngPath}.tmp`;
      if (fs.lstatSync(tmpPath, { throwIfNoEntry: false })) {
        fs.unlinkSync(tmpPath);
      }
      fs.writeFileSync(tmpPath, normBuf);
      fs.renameSync(tmpPath, targetPngPath);
      registerOwnerPhotoInActiveManifest(shotsDir, targetFileName);
      return targetPngPath;
    }
  } catch {
    // Fallback to original path on non-fatal conversion error
  }
  return imgPath;
}

async function ensureWebpOwnerPhotosTranscodedAsync(safeFolderPath: string): Promise<void> {
  if (taskQueue.getStatus().isStopped) return;
  try {
    const candidates = new Set<string>();
    for (const rp of findOwnerProvidedRootPhotos(safeFolderPath)) {
      if (path.extname(rp).toLowerCase() === ".webp") {
        candidates.add(rp);
      }
    }
    const ownerDir = path.join(safeFolderPath, "_spck_owner_uploads");
    if (fs.existsSync(ownerDir) && fs.statSync(ownerDir).isDirectory()) {
      for (const f of fs.readdirSync(ownerDir)) {
        if (path.extname(f).toLowerCase() === ".webp") {
          candidates.add(path.join(ownerDir, f));
        }
      }
    }
    for (const cand of candidates) {
      if (taskQueue.getStatus().isStopped) break;
      await transcodeWebpOwnerPhotoToPngAsync(cand, safeFolderPath);
    }
  } catch {
    // Non-fatal
  }
}

export const LMS_SAFE_ARCHIVE_UPLOAD_MAX_BYTES = 20 * 1024 * 1024; // 20 MB safe ceiling for resources.mindx.edu.vn (prevents HTTP 413)
export const LMS_TRIMMED_ARCHIVE_TARGET_BYTES = 18 * 1024 * 1024; // 18 MB target budget for trimmed LMS upload ZIP

const OVERSIZED_TRIM_MEDIA_EXTS = new Set([
  ".mp3",
  ".wav",
  ".ogg",
  ".flac",
  ".m4a",
  ".aac",
  ".mp4",
  ".webm",
  ".mov",
  ".avi",
  ".mkv",
]);

const OVERSIZED_TRIM_IMAGE_EXTS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".bmp",
  ".gif",
  ".tga",
  ".tiff",
]);

const FORBIDDEN_ARCHIVE_EXECUTABLE_EXTS = new Set([
  ".exe",
  ".bat",
  ".cmd",
  ".msi",
  ".ps1",
  ".vbs",
  ".scr",
  ".com",
  ".dll",
  ".pif",
  ".jar",
]);

function resolveTempSubmissionsTrimRoot(): string {
  const envDb = process.env.MINDX_DB_PATH?.trim();
  const envDataDir = process.env.MINDX_DATA_DIR?.trim();
  const isolatedBase = envDb
    ? path.dirname(path.resolve(envDb))
    : envDataDir
    ? path.resolve(envDataDir)
    : "";
  if (isolatedBase) {
    const isolatedTempSub = path.join(isolatedBase, "temp_submissions");
    if (isPathAllowed(isolatedTempSub)) {
      fs.mkdirSync(isolatedTempSub, { recursive: true });
      return assertPathAllowed(isolatedTempSub);
    }
  }
  const workspaceTempSub = path.resolve(process.cwd(), "temp_submissions");
  fs.mkdirSync(workspaceTempSub, { recursive: true });
  return assertPathAllowed(workspaceTempSub);
}

/**
 * When a genuine GameMaker `.yyz` or `.zip` project either fails `validateSpckAttachmentFile`
 * (e.g. audio/video > 15 MB, > 600 files, > 50 MB uncompressed) OR exceeds MindX LMS CDN's
 * safe upload ceiling (`LMS_SAFE_ARCHIVE_UPLOAD_MAX_BYTES = 20 MB`, which causes HTTP 413),
 * builds a trimmed LMS `.zip` at `temp_submissions/spck_lms_trim_<slug>_<hash8>.zip`:
 * - Always keeps 100% of code/project structure (`.yyp`, `.yy`, `.gml`, `.py`, `.ui`, `.html`, `.css`, `.js`, etc.).
 * - Tier 1: Drops GameMaker duplicate editor `sprites/<name>/layers/*` copies (zero visual loss).
 * - Tier 2: Drops oversized/excess audio & video assets (`.mp3`, `.wav`, `.mp4`, ...).
 * - Tier 3: If still > 18 MB, keeps the 1st representative frame of every `sprites/<name>/` folder
 *   and trims excess secondary animation frames (then largest images if still > 18 MB).
 * The original `.yyz`/`.zip` in the student's folder stays 100% intact for Google Drive & Demo Day!
 */
export function buildTrimmedLmsZipForOversizedArchive(
  archiveFullPath: string,
  studentIdentifier: string
): { zipPath: string; trimmedZipPath: string; droppedMediaEntries: string[] } | null {
  try {
    const safeArchivePath = assertPathAllowed(archiveFullPath);
    const st = fs.lstatSync(safeArchivePath);
    if (st.isSymbolicLink() || !st.isFile() || st.size === 0 || st.size > 512 * 1024 * 1024) {
      return null;
    }
    const archiveExt = path.extname(safeArchivePath).toLowerCase();
    if (archiveExt !== ".yyz" && archiveExt !== ".zip") {
      return null;
    }
    const rawBuf = fs.readFileSync(safeArchivePath);
    if (
      rawBuf.length < 4 ||
      rawBuf[0] !== 0x50 ||
      rawBuf[1] !== 0x4b ||
      rawBuf[2] !== 0x03 ||
      rawBuf[3] !== 0x04
    ) {
      return null;
    }

    const zip = new AdmZip(rawBuf);
    const rawEntries = zip.getEntries();
    if (!rawEntries || rawEntries.length === 0 || rawEntries.length > 5000) {
      return null;
    }

    const needsDiskSizeTrim = st.size > LMS_SAFE_ARCHIVE_UPLOAD_MAX_BYTES;
    const droppedMediaEntries: string[] = [];
    const skippedHiddenOrSecretEntries: string[] = [];
    const candidateFiles: Array<{
      normPath: string;
      ext: string;
      isMedia: boolean;
      isImage: boolean;
      isSpriteLayerDuplicate: boolean;
      spriteFolderKey: string | null;
      declaredSize: number;
      entry: AdmZip.IZipEntry;
    }> = [];
    let hasYyp = false;

    for (const entry of rawEntries) {
      const rawName = String(entry.entryName || "");
      const unified = rawName.replace(/\\/g, "/");
      if (
        unified.startsWith("/") ||
        /^[a-zA-Z]:/.test(unified) ||
        unified.includes("\0") ||
        /(^|\/)\.\.(\/|$)/.test(unified)
      ) {
        return null;
      }
      const unixMode = (Number(entry.header?.attr ?? 0) >>> 16) & 0o170000;
      if (unixMode === 0o120000) {
        return null;
      }
      const parts = unified.split("/").filter(Boolean);
      if (parts.length === 0 || parts.length > 10) {
        if (parts.length > 10) return null;
        continue;
      }
      if (entry.isDirectory) continue;

      const baseLower = parts[parts.length - 1].toLowerCase();
      if (
        baseLower === ".ds_store" ||
        baseLower === "thumbs.db" ||
        baseLower === "desktop.ini" ||
        isSensitiveSecretFile(baseLower) ||
        parts.some((seg) => seg.startsWith("."))
      ) {
        skippedHiddenOrSecretEntries.push(parts.join("/"));
        continue;
      }
      const ext = path.extname(baseLower).toLowerCase();
      if (FORBIDDEN_ARCHIVE_EXECUTABLE_EXTS.has(ext)) {
        return null;
      }
      const declaredSize = Number(entry.header?.size ?? 0);
      if (declaredSize < 0) return null;

      const isMedia = OVERSIZED_TRIM_MEDIA_EXTS.has(ext);
      const isImage = OVERSIZED_TRIM_IMAGE_EXTS.has(ext);
      if (declaredSize > ZIP_MAX_SINGLE_FILE_BYTES) {
        if (isMedia || isImage) {
          droppedMediaEntries.push(parts.join("/"));
          continue;
        }
        return null;
      }
      if (ext === ".yyp") hasYyp = true;

      const normPath = parts.join("/");
      const lowerParts = parts.map((p) => p.toLowerCase());
      const spritesSegIdx = lowerParts.indexOf("sprites");
      const isSpriteLayerDuplicate =
        spritesSegIdx >= 0 && lowerParts.indexOf("layers", spritesSegIdx + 1) > spritesSegIdx;
      const spriteFolderKey =
        isImage &&
        !isSpriteLayerDuplicate &&
        spritesSegIdx >= 0 &&
        parts.length >= spritesSegIdx + 3
          ? lowerParts.slice(0, spritesSegIdx + 2).join("/")
          : null;

      candidateFiles.push({
        normPath,
        ext,
        isMedia,
        isImage,
        isSpriteLayerDuplicate,
        spriteFolderKey,
        declaredSize,
        entry,
      });
    }

    if (archiveExt === ".yyz" && !hasYyp) {
      return null;
    }

    const SAFE_TOTAL_CAP = Math.min(
      LMS_TRIMMED_ARCHIVE_TARGET_BYTES,
      ZIP_MAX_TOTAL_UNCOMPRESSED_BYTES - 1024 * 1024
    );

    let filteredCandidates = candidateFiles;
    let projectedBytes = filteredCandidates.reduce((acc, c) => acc + c.declaredSize, 0);

    // Tier 1: Drop duplicate GameMaker sprite editor layers (`sprites/*/layers/*`) whenever file count or size exceeds LMS budget
    if (
      filteredCandidates.length > ZIP_MAX_FILE_COUNT - 5 ||
      projectedBytes > SAFE_TOTAL_CAP ||
      needsDiskSizeTrim
    ) {
      const kept: typeof filteredCandidates = [];
      for (const c of filteredCandidates) {
        if (c.isSpriteLayerDuplicate) {
          droppedMediaEntries.push(c.normPath);
          projectedBytes -= c.declaredSize;
        } else {
          kept.push(c);
        }
      }
      filteredCandidates = kept;
    }

    // Tier 2: Drop remaining audio/video media descending by size if still above SAFE_TOTAL_CAP
    if (projectedBytes > SAFE_TOTAL_CAP) {
      const mediaDescending = filteredCandidates
        .filter((c) => c.isMedia)
        .sort((a, b) => b.declaredSize - a.declaredSize);
      const dropSet = new Set<string>();
      for (const m of mediaDescending) {
        if (projectedBytes <= SAFE_TOTAL_CAP) break;
        dropSet.add(m.normPath);
        droppedMediaEntries.push(m.normPath);
        projectedBytes -= m.declaredSize;
      }
      if (dropSet.size > 0) {
        filteredCandidates = filteredCandidates.filter((c) => !dropSet.has(c.normPath));
      }
    }

    // Tier 3: If still above SAFE_TOTAL_CAP or ZIP_MAX_FILE_COUNT, thin redundant sprite animation frames
    // while preserving the 1st representative frame of every sprite folder, then largest remaining images.
    if (projectedBytes > SAFE_TOTAL_CAP || filteredCandidates.length > ZIP_MAX_FILE_COUNT) {
      const primaryFramePaths = new Set<string>();
      const spriteGroups = new Map<string, string[]>();
      for (const c of filteredCandidates) {
        if (c.spriteFolderKey) {
          const list = spriteGroups.get(c.spriteFolderKey) || [];
          list.push(c.normPath);
          spriteGroups.set(c.spriteFolderKey, list);
        }
      }
      for (const paths of spriteGroups.values()) {
        paths.sort((a, b) => a.localeCompare(b, "en"));
        if (paths.length > 0) primaryFramePaths.add(paths[0]);
      }

      const dropSet = new Set<string>();
      // 3a. Secondary animation frames (frames 2..N of each sprite) first
      const secondarySpriteFrames = filteredCandidates
        .filter((c) => c.spriteFolderKey !== null && !primaryFramePaths.has(c.normPath))
        .sort((a, b) => b.declaredSize - a.declaredSize || a.normPath.localeCompare(b.normPath, "en"));
      for (const frame of secondarySpriteFrames) {
        if (
          projectedBytes <= SAFE_TOTAL_CAP &&
          filteredCandidates.length - dropSet.size <= ZIP_MAX_FILE_COUNT
        ) {
          break;
        }
        dropSet.add(frame.normPath);
        droppedMediaEntries.push(frame.normPath);
        projectedBytes -= frame.declaredSize;
      }

      // 3b. Remaining heavy images (outside sprites/ or primary sprite frames if still over cap)
      if (
        projectedBytes > SAFE_TOTAL_CAP ||
        filteredCandidates.length - dropSet.size > ZIP_MAX_FILE_COUNT
      ) {
        const remainingImages = filteredCandidates
          .filter((c) => c.isImage && !dropSet.has(c.normPath))
          .sort((a, b) => b.declaredSize - a.declaredSize || a.normPath.localeCompare(b.normPath, "en"));
        for (const img of remainingImages) {
          if (
            projectedBytes <= SAFE_TOTAL_CAP &&
            filteredCandidates.length - dropSet.size <= ZIP_MAX_FILE_COUNT
          ) {
            break;
          }
          dropSet.add(img.normPath);
          droppedMediaEntries.push(img.normPath);
          projectedBytes -= img.declaredSize;
        }
      }

      if (dropSet.size > 0) {
        filteredCandidates = filteredCandidates.filter((c) => !dropSet.has(c.normPath));
      }
    }

    if (filteredCandidates.length > ZIP_MAX_FILE_COUNT) {
      return null;
    }

    if (
      droppedMediaEntries.length === 0 &&
      !(needsDiskSizeTrim && skippedHiddenOrSecretEntries.length > 0)
    ) {
      return null;
    }

    const outEntries: Array<{ entryName: string; data: Buffer }> = [];
    let actualTotalBytes = 0;

    for (const item of filteredCandidates) {
      let data = item.entry.getData();
      if (data.length > ZIP_MAX_SINGLE_FILE_BYTES) {
        if (item.isMedia || item.isImage) {
          droppedMediaEntries.push(item.normPath);
          continue;
        }
        return null;
      }
      if (isSensitiveSecretFile(path.basename(item.normPath), data)) {
        continue;
      }
      if (TEXT_ATTACHMENT_EXTENSIONS.has(item.ext) || item.ext === ".yyp") {
        if (data.includes(0x00)) {
          return null;
        }
        const trimmedTxt = data.toString("utf8").replace(/^\uFEFF/, "").trim();
        if (trimmedTxt.length === 0) {
          if (item.ext === ".gml") {
            data = Buffer.from("// Empty GML script\n", "utf8");
          } else {
            continue;
          }
        }
      }
      if (actualTotalBytes + data.length > SAFE_TOTAL_CAP) {
        if (item.isMedia || item.isImage) {
          droppedMediaEntries.push(item.normPath);
          continue;
        }
        return null;
      }
      outEntries.push({ entryName: item.normPath, data });
      actualTotalBytes += data.length;
    }

    if (outEntries.length === 0) {
      return null;
    }

    const hash8 = crypto
      .createHash("sha256")
      .update(`v2|${path.basename(safeArchivePath)}|${st.size}|${Math.trunc(st.mtimeMs)}`)
      .digest("hex")
      .slice(0, 8);
    const safeSlug =
      stripVietnameseDiacritics(studentIdentifier || "student")
        .replace(/[^a-zA-Z0-9_-]+/g, "_")
        .replace(/^_+|_+$/g, "")
        .slice(0, 40) || "student";

    const trimDir = resolveTempSubmissionsTrimRoot();
    const outZipPath = assertPathAllowed(
      path.join(trimDir, `spck_lms_trim_${safeSlug}_${hash8}.zip`)
    );
    writeDeterministicZipFile(outZipPath, outEntries);

    const outStat = fs.statSync(outZipPath);
    const check = validateSpckAttachmentFile(outZipPath);
    if (!check.valid || outStat.size > LMS_SAFE_ARCHIVE_UPLOAD_MAX_BYTES) {
      try {
        if (fs.existsSync(outZipPath)) fs.unlinkSync(outZipPath);
      } catch {}
      return null;
    }

    const combinedDropped =
      droppedMediaEntries.length > 0 ? droppedMediaEntries : skippedHiddenOrSecretEntries;
    return {
      zipPath: outZipPath,
      trimmedZipPath: outZipPath,
      droppedMediaEntries: Array.from(new Set(combinedDropped)),
    };
  } catch {
    return null;
  }
}

const GENERIC_TOPIC_TITLES_NORM = new Set([
  "document",
  "index",
  "home",
  "homepage",
  "trang chu",
  "website",
  "web",
  "my website",
  "my app",
  "my game",
  "my project",
  "new project",
  "new game",
  "untitled",
  "noname",
  "no name",
  "vite app",
  "vite react",
  "react app",
  "streamlit",
  "mainwindow",
  "form",
  "dialog",
  "widget",
  "frame",
  "project",
  "project1",
  "game",
  "game1",
  "blank project",
  "blank game",
  "empty project",
  "empty game",
  "scratch",
  "scratch project",
  "gamemaker",
  "game maker",
  "gml",
  "main",
  "app",
  "run",
  "test",
  "demo",
  "sample",
  "template",
  "fix",
  "final",
  "backup",
  "copy",
  "ban sao",
  "bai lam",
  "bai tap",
  "bai thi",
  "bai nop",
  "nop bai",
  "bt1",
  "bt2",
  "spck",
  "cuoi khoa",
  "san pham",
  "du an",
  "san pham cuoi khoa",
  "du an cuoi khoa",
  "final project",
  "login",
  "register",
  "signup",
  "signin",
]);

const MINDX_CLASS_CODE_TOPIC_REGEX =
  /^(?:vt\s*)?(?:c4k\s*|rob\s*|kind\s*)?(?:sb|sa|si|gb|ga|gi|ptb|pta|pti|jsb|jsa|jsi|csb|csa|csi|preb|prea|prei|armb|arma|armi|semib|semia|semii|rob4|rob6|kiro|rbt)[-\s]?\d{1,3}(?:[-\s]?[a-z0-9]{1,4})?$/i;

const GENERIC_FILLER_TOPIC_TOKENS = new Set([
  "spck",
  "cuoi",
  "khoa",
  "san",
  "pham",
  "du",
  "an",
  "lam",
  "nop",
  "thi",
  "tap",
  "thuyet",
  "trinh",
  "yyz",
  "yyp",
  "sb3",
  "gml",
  "gamemaker",
  "scratch",
  "python",
  "web",
  "game",
  "project",
  "blank",
  "empty",
  "new",
  "my",
  "final",
  "demo",
  "test",
  "fix",
  "copy",
  "backup",
  "sample",
  "template",
  "untitled",
  "b12",
  "b13",
  "b14",
  "gd1",
  "gd2",
  "buoi",
  "giai",
  "doan",
  "c4k",
  "vt",
  "rob",
]);

const LOWERCASE_TITLE_MINOR_WORDS = new Set([
  "vs",
  "of",
  "the",
  "and",
  "in",
  "on",
  "at",
  "to",
  "for",
  "by",
  "và",
  "của",
  "trong",
  "trên",
  "cho",
  "với",
]);

function smartTitleCaseIfAllLower(text: string): string {
  const trimmed = text.trim();
  if (!trimmed || trimmed !== trimmed.toLowerCase()) return trimmed;
  if (!/\s/.test(trimmed)) return trimmed;
  return trimmed
    .split(/\s+/)
    .map((word, idx) => {
      if (idx > 0 && LOWERCASE_TITLE_MINOR_WORDS.has(word)) {
        return word;
      }
      return word.charAt(0).toUpperCase() + word.slice(1);
    })
    .join(" ");
}

function isStudentNameOrFillerOnlyTopic(
  cleaned: string,
  norm: string,
  studentDisplayName?: string,
  classId?: string
): boolean {
  const compactNorm = norm.replace(/[^a-z0-9]/g, "");
  if (!compactNorm) return true;

  if (MINDX_CLASS_CODE_TOPIC_REGEX.test(norm)) {
    return true;
  }

  if (classId && classId.trim()) {
    const normClass = normalizeVietnameseName(classId);
    const compactClass = normClass.replace(/[^a-z0-9]/g, "");
    const shortClass = compactClass.replace(/^vt(?:c4k|rob|kind)?/, "");
    if (
      compactNorm === compactClass ||
      (shortClass.length >= 3 && compactNorm === shortClass)
    ) {
      return true;
    }
  }

  const stuTokens = studentDisplayName?.trim()
    ? normalizeVietnameseName(studentDisplayName).split(/\s+/).filter(Boolean)
    : [];

  if (stuTokens.length > 0) {
    const fullCompact = stuTokens.join("");
    const lastTwo = stuTokens.length >= 2 ? stuTokens.slice(-2).join("") : "";
    const lastTwoRev =
      stuTokens.length >= 2 ? [stuTokens[stuTokens.length - 1], stuTokens[stuTokens.length - 2]].join("") : "";
    const firstTwo = stuTokens.length >= 2 ? stuTokens.slice(0, 2).join("") : "";
    const lastOne = stuTokens[stuTokens.length - 1];
    const studentCompactForms = [fullCompact, lastTwo, lastTwoRev, firstTwo, lastOne].filter(
      (f) => f.length >= 3
    );

    const compactNoTrailingDigits = compactNorm.replace(/\d+$/, "");
    for (const form of studentCompactForms) {
      if (
        compactNorm === form ||
        compactNoTrailingDigits === form ||
        compactNorm === `spck${form}` ||
        compactNoTrailingDigits === `spck${form}`
      ) {
        return true;
      }
    }
  }

  // Reject single all-lowercase unspaced personal slang/greeting handles (e.g. `hiitsme`, `imkhoa`, `asdfgh`)
  // while keeping real single-word games/apps (`hi-tech`, `hitman`, `highway`, `hillclimb`, `hiepsi`, `imposter`, `hellokitty`, `HiepSiNganHa`, `Snake`, `Tetris`)
  if (
    !/\s/.test(cleaned) &&
    cleaned === cleaned.toLowerCase() &&
    /^[a-z0-9_-]+$/.test(cleaned)
  ) {
    const isExplicitSlangHandle =
      /^(?:hi+itsme\d*|hiits[a-z0-9_-]*|itsme\d*|iam[a-z0-9_-]{2,}|mynameis[a-z0-9_-]*|asdf[a-z0-9_-]*|qwer[a-z0-9_-]*|zxcv[a-z0-9_-]*|abc\d*|xyz\d*|noname\d*|noone\d*)$/i.test(
        cleaned
      );
    const isGreetingPlusStudentName =
      stuTokens.length > 0 &&
      stuTokens.some(
        (tok) =>
          tok.length >= 3 &&
          new RegExp(`^(?:hi+|hey|hello|im|iam|its|by|from|me|my)${tok}\\d*$`, "i").test(cleaned)
      );
    if (isExplicitSlangHandle || isGreetingPlusStudentName) {
      return true;
    }
  }

  // Check if removing filler/class-code/student-name/small-index tokens leaves 0 meaningful topic words
  const tokens = norm.split(/\s+/).filter(Boolean);
  const stuTokenSet = new Set(stuTokens);
  const stuLastTwo = stuTokens.length >= 2 ? stuTokens.slice(-2).join("") : "";
  const stuFull = stuTokens.join("");
  const nonNumericMeaningfulTokens = tokens.filter((tok, idx) => {
    if (!tok) return false;
    if (/^\d+$/.test(tok)) return false;
    // Treat `bai` as filler only when paired with `tap`/`lam`/`thi`/`nop` or small digits (`bai 1`) — NOT `Game Bài`!
    if (tok === "bai") {
      const nextTok = tokens[idx + 1] || "";
      const prevTok = idx > 0 ? tokens[idx - 1] : "";
      if (
        /^(?:tap|lam|thi|nop|\d{1,2})$/.test(nextTok) ||
        prevTok === "nop" ||
        tokens.length === 1
      ) {
        return false;
      }
      return true;
    }
    if (GENERIC_FILLER_TOPIC_TOKENS.has(tok)) return false;
    if (MINDX_CLASS_CODE_TOPIC_REGEX.test(tok)) return false;
    if (stuTokenSet.has(tok)) return false;
    const tokCompact = tok.replace(/[^a-z0-9]/g, "");
    if (tokCompact && (tokCompact === stuFull || (stuLastTwo && tokCompact === stuLastTwo))) {
      return false;
    }
    if (/^(?:v|ver|b|gd)\d+$/i.test(tok)) return false;
    return true;
  });

  if (nonNumericMeaningfulTokens.length > 0) {
    return false;
  }

  // Only allow 3-4 digit iconic game numbers (e.g. `Game 2048`, `Game 1945`, `Trò chơi 1942`)
  // when EVERY non-numeric token is strictly a pure game label (`game`/`tro`/`choi`) —
  // never when paired with student name, class code, or assignment/tool filler (`cuối khóa thuận GML 6767`, `SPCK 2026`).
  const nonNumericTokens = tokens.filter((tok) => tok && !/^\d+$/.test(tok));
  const hasIconicGameNumber = tokens.some(
    (tok) => /^\d+$/.test(tok) && tok.length >= 3 && tok.length <= 4
  );
  if (
    hasIconicGameNumber &&
    tokens.length >= 2 &&
    nonNumericTokens.length > 0 &&
    nonNumericTokens.every((tok) => tok === "game" || tok === "tro" || tok === "choi")
  ) {
    return false;
  }

  return true;
}

function cleanCandidateTopicTitle(
  rawTopic: string,
  studentDisplayName?: string,
  classId?: string,
  options?: { maxLength?: number }
): string {
  let cleaned = String(rawTopic || "")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/[_]+/g, " ")
    .replace(/\b(?:giai\s*đoạn\s*[12]|gđ\s*[12]|buổi\s*(?:12|13|14))\b/giu, " ")
    .replace(/^(?:spck|sản\s*phẩm\s*cuối\s*khóa|dự\s*án\s*cuối\s*khóa|final\s*project)\s*[-:–—|]?\s*/iu, "")
    .replace(/\s*\(\d+\)\s*$/iu, "")
    .replace(/(?:\s+|[-–—|]\s*)(?:spck|final|demo|fix|backup|v\d+|copy)\s*$/iu, "")
    .replace(/\s*\(\d+\)\s*$/iu, "")
    .replace(/(?:\s+|[-–—|]\s*)(?:spck|final|demo|fix|backup|v\d+|copy)\s*$/iu, "")
    .replace(/\s+/g, " ")
    .trim();

  if (studentDisplayName && studentDisplayName.trim()) {
    const escapedStu = studentDisplayName.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    cleaned = cleaned
      .replace(new RegExp(`\\s*[-–—|:]\\s*${escapedStu}\\s*$`, "iu"), "")
      .replace(new RegExp(`^${escapedStu}\\s*[-–—|:]\\s*`, "iu"), "")
      .trim();
  }

  const maxLen = options?.maxLength ?? 90;
  if (cleaned.length < 3 || cleaned.length > maxLen) return "";
  if (/^\d+$/.test(cleaned)) return "";

  const norm = normalizeVietnameseName(cleaned);
  if (!norm || GENERIC_TOPIC_TITLES_NORM.has(norm)) return "";
  if (
    /^(?:blank|empty|new|my|temp|test|demo|sample|untitled|copy)\s*(?:game|project|app|web|site|file|level|map|room|world)?\s*\d{0,2}$/i.test(
      norm
    )
  ) {
    return "";
  }
  if (/^(?:room|rm|r|obj|o|spr|s|scr|bt|bai|project|game|app|web|spck|gml|fix|final)\s*\d{0,2}$/i.test(norm)) {
    return "";
  }

  if (studentDisplayName && studentDisplayName.trim()) {
    const normStu = normalizeVietnameseName(studentDisplayName);
    if (normStu && (norm === normStu || norm === `spck ${normStu}`)) {
      return "";
    }
  }

  if (isStudentNameOrFillerOnlyTopic(cleaned, norm, studentDisplayName, classId)) {
    return "";
  }

  return smartTitleCaseIfAllLower(cleaned);
}

/**
 * Detects whether a stored SPCK title is empty, default (`SPCK <Name>`), or contains a junk/weak
 * filename-derived topic (`BLANK GAME5`, `GI-34`, `tanphat`, `cuối khóa thuận GML 67`, `hiitsme`)
 * that should be replaced by a proper project title (e.g. via AI Vision + code summary).
 */
export function isWeakOrJunkSpckTopic(
  rawTitle: string,
  studentDisplayName?: string,
  classId?: string
): boolean {
  let base = String(rawTitle || "")
    .replace(/\s*(?:—|–|-|\|)\s*Buổi\s*(?:12|13|14)(?:\s*\((?:GĐ\s*[12]|Giai\s+đoạn\s*[12])\))?\s*$/gi, "")
    .replace(/\s*\(Buổi\s*(?:12|13|14)(?:\s*-\s*(?:GĐ\s*[12]|Giai\s+đoạn\s*[12]))?\)\s*$/gi, "")
    .replace(/\s*(?:—|–|-|\|)?\s*\(?(?:GĐ\s*[12]|Giai\s+đoạn\s*[12])\)?/gi, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!base) return true;

  if (studentDisplayName && studentDisplayName.trim()) {
    const escapedStu = studentDisplayName.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    base = base
      .replace(new RegExp(`\\s*[-–—|:]\\s*${escapedStu}\\s*$`, "iu"), "")
      .replace(new RegExp(`^${escapedStu}\\s*[-–—|:]\\s*`, "iu"), "")
      .trim();
  }

  return cleanCandidateTopicTitle(base, studentDisplayName, classId, { maxLength: 200 }) === "";
}

/**
 * Strips the SPCK session suffix (`— Buổi 12/13/14 (GĐ1/GĐ2)`) and the student's own
 * trailing/leading `- <Full Name>` (accent- & case-insensitive, up to 2 passes) so UI inputs
 * and class-wide summaries display only the clean project topic without duplicating the student's name.
 */
export function stripOwnStudentNameFromSpckTitle(
  rawTitle: string,
  studentDisplayName?: string
): string {
  let current = stripSpckSessionSuffix(String(rawTitle || "").trim())
    .replace(/\s+/g, " ")
    .trim();
  if (!current) return "";

  const cleanName = String(studentDisplayName || "").replace(/\s+/g, " ").trim();
  if (!cleanName) return current;

  const normFull = normalizeVietnameseName(cleanName);
  const nameTokens = normFull.split(/\s+/).filter(Boolean);
  const candidateNorms = new Set<string>();
  if (normFull) candidateNorms.add(normFull);
  if (nameTokens.length >= 3) {
    candidateNorms.add(nameTokens.slice(-2).join(" "));
  }
  if (candidateNorms.size === 0) return current;

  for (let pass = 0; pass < 2; pass++) {
    let changed = false;
    const trailMatch = /^(.*?)\s*[-–—|:]\s*([^-–—|:]+)$/.exec(current);
    if (trailMatch) {
      const head = trailMatch[1].trim();
      const tailNorm = normalizeVietnameseName(trailMatch[2]);
      if (head && tailNorm && candidateNorms.has(tailNorm)) {
        current = head;
        changed = true;
      }
    }
    const leadMatch = /^([^-–—|:]+)\s*[-–—|:]\s*(.+)$/.exec(current);
    if (leadMatch) {
      const leadNorm = normalizeVietnameseName(leadMatch[1]);
      const rest = leadMatch[2].trim();
      if (rest && leadNorm && candidateNorms.has(leadNorm)) {
        current = rest;
        changed = true;
      }
    }
    if (!changed) break;
  }

  return current.trim();
}

/**
 * Detects whether a project title accidentally contains ANOTHER classmate's full name
 * (e.g. `"plants vs zombie demo - Lê Thế Khải - Nguyễn Hoàng Nhật Vũ"` saved under Nhật Vũ
 * due to form bleed on a shared browser). Returns the matched classmate's name, or `null` if clean.
 */
export function detectForeignClassmateNameInSpckTitle(
  rawTitle: string,
  ownFullName: string,
  classPeerFullNames: string[]
): string | null {
  const withoutOwn = stripOwnStudentNameFromSpckTitle(rawTitle, ownFullName);
  const normTitle = normalizeVietnameseName(withoutOwn);
  if (!normTitle || !Array.isArray(classPeerFullNames) || classPeerFullNames.length === 0) {
    return null;
  }

  const normOwn = normalizeVietnameseName(ownFullName || "");
  const paddedOwn = normOwn ? ` ${normOwn} ` : "";
  const paddedTitle = ` ${normTitle} `;

  for (const peer of classPeerFullNames) {
    const cleanPeer = String(peer || "").replace(/\s+/g, " ").trim();
    if (!cleanPeer) continue;
    const normPeer = normalizeVietnameseName(cleanPeer);
    if (!normPeer || normPeer === normOwn) continue;
    const peerTokens = normPeer.split(/\s+/).filter(Boolean);
    // Require >= 2 words and >= 5 chars to avoid false positives on short common single words
    if (peerTokens.length < 2 || normPeer.length < 5) continue;
    if (paddedOwn && paddedOwn.includes(` ${normPeer} `)) continue;
    if (paddedTitle.includes(` ${normPeer} `)) {
      return cleanPeer;
    }
  }

  return null;
}

function polishTopicTitleCasingForDisplay(rawTopic: string): string {
  const trimmed = String(rawTopic || "").replace(/\s+/g, " ").trim();
  if (!trimmed) return "";

  const afterAllLower = smartTitleCaseIfAllLower(trimmed);
  // For short pure-ASCII English game titles like `"Platformer run"` where the first word is capitalized
  // but subsequent words are all lowercase, polish non-minor words to Title Case while preserving intentional
  // camelCase/PascalCase (`MidNight`, `GameMaker`, `PyQt6`, `2D`).
  if (/^[\x20-\x7E]+$/.test(afterAllLower)) {
    const words = afterAllLower.split(/\s+/);
    if (words.length >= 2 && words.length <= 4) {
      return words
        .map((word, idx) => {
          if (idx > 0 && LOWERCASE_TITLE_MINOR_WORDS.has(word.toLowerCase())) {
            return word.toLowerCase();
          }
          if (/^[a-z][a-z0-9'-]*$/.test(word)) {
            return word.charAt(0).toUpperCase() + word.slice(1);
          }
          return word;
        })
        .join(" ");
    }
  }
  return afterAllLower;
}

/**
 * Produces a parent-ready project topic name for class-wide Session 14 Honor Summaries:
 * - Blocks titles contaminated with another classmate's full name (`detectForeignClassmateNameInSpckTitle`)
 * - Strips session suffix & student's own trailing `- <Full Name>` (never repeats student name twice)
 * - Strips redundant trailing `demo` / `final` / `fix` / `backup` / `(1)` noise
 * - Filters out default (`SPCK <Name>`) and junk filenames (`cuối khóa thuận GML 6767`, `BLANK GAME5`, ...)
 * - Polishes capitalization cleanly (`plants vs zombie demo` -> `Plants vs Zombie`, `Platformer run` -> `Platformer Run`).
 * Returns `""` when no clean topic exists so callers omit the project name instead of showing raw junk.
 */
export function formatSpckTopicForSummaryDisplay(
  rawTitle: string,
  studentDisplayName?: string,
  classId?: string,
  classPeerFullNames?: string[]
): string {
  const input = String(rawTitle || "").trim();
  if (!input) return "";

  if (
    Array.isArray(classPeerFullNames) &&
    classPeerFullNames.length > 0 &&
    detectForeignClassmateNameInSpckTitle(input, studentDisplayName || "", classPeerFullNames)
  ) {
    return "";
  }

  let cleaned = stripOwnStudentNameFromSpckTitle(input, studentDisplayName)
    .replace(/^(?:Dự\s+án|Đề\s+tài|Sản\s+phẩm\s+cuối\s+khóa|SPCK)\s*[:\-–—]\s*/giu, "")
    .replace(/\s*\(\d+\)\s*$/iu, "")
    .replace(/(?:\s+|[-–—|]\s*)(?:spck|final|demo|fix|backup|v\d+|copy)\s*$/iu, "")
    .replace(/\s*\(\d+\)\s*$/iu, "")
    .replace(/(?:\s+|[-–—|]\s*)(?:spck|final|demo|fix|backup|v\d+|copy)\s*$/iu, "")
    .replace(/[.!?]+$/g, "")
    .replace(/\s+/g, " ")
    .trim();

  if (!cleaned) return "";
  if (isDefaultSpckProductTitle(cleaned, studentDisplayName)) return "";
  if (isWeakOrJunkSpckTopic(cleaned, studentDisplayName, classId)) return "";

  return polishTopicTitleCasingForDisplay(cleaned);
}

/**
 * Formats a clean Model C SPCK title: `<Tên sản phẩm> - <Họ Tên>` (no `— Buổi 12/13 (GĐ1)` or `(GĐ2)` suffix),
 * guaranteed `<= 100` characters.
 */
export function formatModelCSpckTitle(
  topicTitle: string,
  studentDisplayName: string
): string {
  const cleanName = String(studentDisplayName || "").replace(/\s+/g, " ").trim() || "Học viên";
  const escapedStu = cleanName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  let cleanTopic = String(topicTitle || "")
    .replace(/\s*(?:—|–|-|\|)\s*Buổi\s*(?:12|13|14)(?:\s*\((?:GĐ\s*[12]|Giai\s+đoạn\s*[12])\))?\s*$/gi, "")
    .replace(/\s*\(Buổi\s*(?:12|13|14)(?:\s*-\s*(?:GĐ\s*[12]|Giai\s+đoạn\s*[12]))?\)\s*$/gi, "")
    .replace(/\s*(?:—|–|-|\|)?\s*\(?(?:GĐ\s*[12]|Giai\s+đoạn\s*[12])\)?/gi, "")
    .replace(/^(?:Dự\s+án|Đề\s+tài|Sản\s+phẩm\s+cuối\s+khóa|SPCK)\s*[:\-–—]\s*/giu, "")
    .replace(new RegExp(`\\s*[-–—|:]\\s*${escapedStu}\\s*$`, "iu"), "")
    .replace(new RegExp(`^${escapedStu}\\s*[-–—|:]\\s*`, "iu"), "")
    .replace(/[.!?]+$/g, "")
    .replace(/\s+/g, " ")
    .trim();

  if (!cleanTopic) {
    return sanitizeSpckTitle(`SPCK ${cleanName}`, cleanName);
  }

  const suffix = ` - ${cleanName}`;
  const maxTopicLen = Math.max(1, MAX_SPCK_TITLE_LENGTH - suffix.length);
  if (cleanTopic.length > maxTopicLen) {
    const sliced = cleanTopic.slice(0, maxTopicLen);
    const lastSpace = sliced.lastIndexOf(" ");
    cleanTopic = (lastSpace >= 10 ? sliced.slice(0, lastSpace) : sliced).trim();
  }

  const combined = `${cleanTopic}${suffix}`;
  const finalFitted =
    combined.length <= MAX_SPCK_TITLE_LENGTH
      ? combined
      : combined.slice(0, MAX_SPCK_TITLE_LENGTH).trim();
  return sanitizeSpckTitle(finalFitted, cleanName);
}

/**
 * Extracts a meaningful real project topic title from a student's local SPCK folder:
 * 1. HTML `<title>` or `<h1>` (preferring `index.html` / `home.html` / `trangchu.html`)
 * 2. GameMaker `.yyp` project name (loose or inside `.yyz`), `.yyz` filename, or custom Room name
 * 3. Python App / CS `.ui` `windowTitle`, Streamlit `page_title`/`st.title`, Pygame `set_caption`, Tkinter `title`, `.ipynb` `# Heading`, or descriptive `.py`/`.ipynb` filename
 * 4. Scratch `.sb3` filename
 * Returns `""` if only generic/junk names (`index.html` `"Document"`, `BLANK GAME5`, `GI-34`, `tanphat`, `main.py`, etc.) exist.
 */
export function extractRealProjectTopicTitle(
  studentFolderPath: string,
  studentDisplayName?: string,
  classId?: string
): string {
  const trimmed = String(studentFolderPath || "").trim();
  if (!trimmed) return "";
  let safeRoot = "";
  try {
    safeRoot = assertPathAllowed(trimmed);
    if (!fs.existsSync(safeRoot) || !fs.statSync(safeRoot).isDirectory()) {
      return "";
    }
  } catch {
    return "";
  }

  const htmlFiles: string[] = [];
  const yypFiles: string[] = [];
  const yyzFiles: string[] = [];
  const uiFiles: string[] = [];
  const pyFiles: string[] = [];
  const ipynbFiles: string[] = [];
  const sb3Files: string[] = [];

  const walk = (dir: string, depth: number) => {
    if (depth > 3) return;
    let items: fs.Dirent[] = [];
    try {
      items = fs
        .readdirSync(dir, { withFileTypes: true })
        .sort((a, b) => a.name.localeCompare(b.name, "en"));
    } catch {
      return;
    }
    for (const entry of items) {
      if (entry.name.startsWith(".")) continue;
      const lower = entry.name.toLowerCase();
      if (
        lower.startsWith("_spck_") ||
        lower.startsWith("_portal_") ||
        DIGEST_EXCLUDED_DIR_NAMES.has(lower)
      ) {
        continue;
      }
      let full = "";
      try {
        full = assertPathAllowed(path.join(dir, entry.name));
        const st = fs.lstatSync(full);
        if (st.isSymbolicLink()) continue;
        if (st.isDirectory()) {
          walk(full, depth + 1);
        } else if (st.isFile()) {
          const ext = path.extname(lower);
          if (ext === ".html" || ext === ".htm") htmlFiles.push(full);
          else if (ext === ".yyp") yypFiles.push(full);
          else if (ext === ".yyz" && !lower.endsWith("_gamemaker.yyz")) yyzFiles.push(full);
          else if (ext === ".ui") uiFiles.push(full);
          else if (ext === ".py") pyFiles.push(full);
          else if (ext === ".ipynb") ipynbFiles.push(full);
          else if (ext === ".sb3") sb3Files.push(full);
        }
      } catch {
        continue;
      }
    }
  };
  walk(safeRoot, 0);

  // 1. HTML <title> / <h1>
  if (htmlFiles.length > 0) {
    htmlFiles.sort((a, b) => {
      const rank = (p: string) => {
        const bName = path.basename(p).toLowerCase();
        if (bName === "index.html" || bName === "index.htm") return 0;
        if (bName === "home.html" || bName === "trangchu.html") return 1;
        return 2;
      };
      return rank(a) - rank(b);
    });
    for (const hf of htmlFiles.slice(0, 5)) {
      try {
        const html = fs.readFileSync(hf, "utf8").slice(0, 64000);
        const titleMatch = html.match(/<title\b[^>]*>([\s\S]{1,150}?)<\/title>/i);
        if (titleMatch) {
          const cand = cleanCandidateTopicTitle(titleMatch[1], studentDisplayName, classId);
          if (cand) return cand;
        }
        const h1Match = html.match(/<h1\b[^>]*>([\s\S]{1,150}?)<\/h1>/i);
        if (h1Match) {
          const cand = cleanCandidateTopicTitle(h1Match[1], studentDisplayName, classId);
          if (cand) return cand;
        }
      } catch {}
    }
  }

  // 2. GameMaker (.yyp / .yyz / room)
  for (const yp of yypFiles) {
    const cand = cleanCandidateTopicTitle(path.basename(yp, path.extname(yp)), studentDisplayName, classId);
    if (cand) return cand;
  }
  if (yyzFiles.length > 0) {
    yyzFiles.sort((a, b) => {
      try {
        return fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs;
      } catch {
        return 0;
      }
    });
    for (const yz of yyzFiles.slice(0, 2)) {
      try {
        const st = fs.statSync(yz);
        if (st.size <= 512 * 1024 * 1024) {
          const z = new AdmZip(fs.readFileSync(yz));
          const entries = z.getEntries();
          const yypEntry = entries.find((e) => e.entryName.toLowerCase().endsWith(".yyp"));
          if (yypEntry) {
            const stem = path.basename(yypEntry.entryName, path.extname(yypEntry.entryName));
            const cand = cleanCandidateTopicTitle(stem, studentDisplayName, classId);
            if (cand) return cand;
          }
          for (const e of entries) {
            const normE = e.entryName.replace(/\\/g, "/");
            const rmMatch = normE.match(/^rooms\/([^/]+)\/\1\.yy$/i);
            if (rmMatch) {
              const roomCand = cleanCandidateTopicTitle(rmMatch[1], studentDisplayName, classId);
              if (roomCand) return roomCand;
            }
          }
        }
      } catch {}
      const stemCand = cleanCandidateTopicTitle(
        path.basename(yz, path.extname(yz)),
        studentDisplayName,
        classId
      );
      if (stemCand) return stemCand;
    }
  }

  // 3. Python / PyQt / Streamlit / Pygame / Jupyter
  for (const uf of uiFiles.slice(0, 6)) {
    try {
      const uiXml = fs.readFileSync(uf, "utf8").slice(0, 32000);
      const wtMatch = uiXml.match(
        /<property\s+name="windowTitle"[^>]*>\s*<string>([^<]{1,120})<\/string>/i
      );
      if (wtMatch) {
        const cand = cleanCandidateTopicTitle(wtMatch[1], studentDisplayName, classId);
        if (cand) return cand;
      }
    } catch {}
  }
  for (const pf of pyFiles.slice(0, 6)) {
    try {
      const pyCode = fs.readFileSync(pf, "utf8").slice(0, 48000);
      const patterns = [
        /page_title\s*=\s*["']([^"'\r\n]{3,100})["']/i,
        /\bst\.title\s*\(\s*["']([^"'\r\n]{3,100})["']/i,
        /\bsetWindowTitle\s*\(\s*["']([^"'\r\n]{3,100})["']/i,
        /\bset_caption\s*\(\s*["']([^"'\r\n]{3,100})["']/i,
        /\.title\s*\(\s*["']([^"'\r\n]{3,100})["']\s*\)/i,
      ];
      for (const pat of patterns) {
        const m = pyCode.match(pat);
        if (m) {
          const cand = cleanCandidateTopicTitle(m[1], studentDisplayName, classId);
          if (cand) return cand;
        }
      }
    } catch {}
  }
  for (const nb of ipynbFiles.slice(0, 3)) {
    try {
      const nbObj = JSON.parse(fs.readFileSync(nb, "utf8"));
      if (Array.isArray(nbObj?.cells)) {
        for (const cell of nbObj.cells.slice(0, 5)) {
          if (cell?.cell_type === "markdown") {
            const src = Array.isArray(cell.source) ? cell.source.join("") : String(cell.source || "");
            const hMatch = src.match(/^\s*#\s+([^\r\n]{3,100})/m);
            if (hMatch) {
              const cand = cleanCandidateTopicTitle(hMatch[1], studentDisplayName, classId);
              if (cand) return cand;
            }
          }
        }
      }
    } catch {}
    const nbStem = cleanCandidateTopicTitle(
      path.basename(nb, path.extname(nb)),
      studentDisplayName,
      classId
    );
    if (nbStem) return nbStem;
  }
  for (const pf of pyFiles.slice(0, 4)) {
    const pyStem = cleanCandidateTopicTitle(
      path.basename(pf, path.extname(pf)),
      studentDisplayName,
      classId
    );
    if (pyStem) return pyStem;
  }

  // 4. Scratch (.sb3)
  for (const sb of sb3Files.slice(0, 2)) {
    const sbStem = cleanCandidateTopicTitle(
      path.basename(sb, path.extname(sb)),
      studentDisplayName,
      classId
    );
    if (sbStem) return sbStem;
  }

  return "";
}

/**
 * Formats Model C title `<Tên Đề Tài> - <Họ Tên>` safely within `<= 100` characters
 * (no `— Buổi 12/13 (GĐ1)` suffix).
 * Falls back to `SPCK <Họ Tên>` when no distinct project topic title is detected.
 */
export function buildAutoSuggestedSpckBaseTitle(
  studentFolderPath: string,
  studentDisplayName: string,
  classId?: string
): string {
  const cleanName = String(studentDisplayName || "").replace(/\s+/g, " ").trim() || "Học viên";
  const topic = extractRealProjectTopicTitle(studentFolderPath, cleanName, classId);
  if (!topic) {
    return sanitizeSpckTitle(`SPCK ${cleanName}`, cleanName);
  }
  return formatModelCSpckTitle(topic, cleanName);
}

export interface InspectedProjectCodeSignals {
  fileExtensions: string[];
  slideCount: number;
  hasFlexOrGridCss: boolean;
  hasNavLinks: boolean;
  hasEventBinding: boolean;
  hasDomUpdate: boolean;
  hasJsInteraction: boolean;
  hasFirebaseCode: boolean;
  hasRoboticsCode: boolean;
  hasPandasOrCsvCode: boolean;
  hasDataVisualizationCode: boolean;
  hasMlOrAiModelCode: boolean;
  hasStreamlitCode: boolean;
  hasPythonOopOrFunctions: boolean;
  hasJupyterNotebook: boolean;
  hasPyQtUiCode: boolean;
  hasSignalSlotBinding: boolean;
  hasJsonStorageCode: boolean;
  hasGameMakerProject: boolean;
  hasGmlScripts: boolean;
  hasScratchProject: boolean;
}

/**
 * Inspects verified source files in `studentFolderPath` and `attachments` across all MindX tracks
 * (`WEB`, `COMPUTER_SCIENCE` `CSA`/`CSI`/`CSB`, `PYTHON_APP`, `GAMEMAKER`, `SCRATCH`, `ROBOTICS`)
 * to produce strictly factual code-evidence flags for `suggestSpckQuickTagsFromProject`.
 */
export function inspectStudentProjectCodeSignals(
  studentFolderPath?: string | null,
  attachments: string[] = []
): InspectedProjectCodeSignals {
  const inspectedSourcePaths: string[] = [...(attachments || [])].filter(Boolean);

  if (studentFolderPath && String(studentFolderPath).trim()) {
    try {
      const safeDir = assertPathAllowed(studentFolderPath);
      if (fs.existsSync(safeDir) && fs.statSync(safeDir).isDirectory()) {
        const walkSources = (curDir: string, depth: number) => {
          if (depth > 3 || inspectedSourcePaths.length >= 100) return;
          let dirEntries: fs.Dirent[] = [];
          try {
            dirEntries = fs.readdirSync(curDir, { withFileTypes: true });
          } catch {
            return;
          }
          for (const de of dirEntries) {
            if (inspectedSourcePaths.length >= 100) break;
            if (de.name.startsWith(".")) continue;
            const lowerDe = de.name.toLowerCase();
            if (
              lowerDe.startsWith("_spck_") ||
              lowerDe.startsWith("_portal_") ||
              DIGEST_EXCLUDED_DIR_NAMES.has(lowerDe) ||
              lowerDe.endsWith("_web_package.zip") ||
              lowerDe.endsWith("_app_package.zip") ||
              lowerDe.endsWith("_robotics_package.zip") ||
              lowerDe.endsWith("_gamemaker.yyz")
            ) {
              continue;
            }
            let fullDe = "";
            try {
              fullDe = assertPathAllowed(path.join(curDir, de.name));
              const st = fs.lstatSync(fullDe);
              if (st.isSymbolicLink()) continue;
              if (st.isDirectory()) {
                walkSources(fullDe, depth + 1);
              } else if (
                st.isFile() &&
                /\.(?:html?|css|m?js|py|ui|qss|ipynb|json|csv|gml|yy|yyp|yyz|sb3|pptx|pdf)$/i.test(
                  lowerDe
                )
              ) {
                if (!inspectedSourcePaths.includes(fullDe)) {
                  inspectedSourcePaths.push(fullDe);
                }
              }
            } catch {}
          }
        };
        walkSources(safeDir, 0);
      }
    } catch {}
  }

  const fileExts = Array.from(
    new Set(inspectedSourcePaths.map((p) => path.extname(p).toLowerCase()).filter(Boolean))
  );

  let hasFlexOrGridCss = false;
  let hasNavLinks = false;
  let hasEventBinding = false;
  let hasDomUpdate = false;
  let hasFirebaseCode = false;
  let hasPandasOrCsvCode = false;
  let hasDataVisualizationCode = false;
  let hasMlOrAiModelCode = false;
  let hasStreamlitCode = false;
  let hasPythonOopOrFunctions = false;
  let hasJupyterNotebook = false;
  let hasPyQtUiCode = false;
  let hasSignalSlotBinding = false;
  let hasJsonStorageCode = false;
  let hasGameMakerProject = false;
  let hasGmlScripts = false;
  let hasScratchProject = false;

  const hasRoboticsCode =
    (attachments || []).some((p) => {
      const lowerP = String(p || "").toLowerCase();
      return (
        lowerP.endsWith("_robotics_package.zip") ||
        /\.(?:iqblocks|goblocks|vexblocks|v5blocks|v5python|ino|ev3|llsp3?)$/i.test(lowerP)
      );
    }) ||
    inspectedSourcePaths.some((p) =>
      /\.(?:iqblocks|goblocks|vexblocks|v5blocks|v5python|ino|ev3|llsp3?)$/i.test(String(p || ""))
    );

  const stripCssCommentsAndStrings = (cssCode: string) =>
    cssCode.replace(
      /\/\*[\s\S]*?\*\/|("(?:\\[\s\S]|[^"\\\r\n])*"|'(?:\\[\s\S]|[^'\\\r\n])*')/g,
      (_match, strLiteral) => (strLiteral ? '""' : " ")
    );

  const analyzeJsCodeSyntax = (
    code: string,
    sourceType: "script" | "module" = "script"
  ): { executableJs: string; importSpecifiers: string[] } => {
    const importSpecifiers: string[] = [];
    let out = "";
    let prevEnd = 0;
    let prevTok: { label: string; value?: unknown } | null = null;
    let prevPrevTok: { label: string; value?: unknown } | null = null;
    let prevPrevPrevTok: { label: string; value?: unknown } | null = null;
    let inImportOrExportStmt = false;
    let braceDepthInImport = 0;

    try {
      for (const tok of acornScanner.tokenizer(code, {
        ecmaVersion: "latest",
        sourceType,
      })) {
        if (tok.start > prevEnd) {
          out += code.slice(prevEnd, tok.start).includes("\n") ? "\n" : " ";
        }
        const label = tok.type.label;
        if ((label === "import" || label === "export") && prevTok?.label !== ".") {
          inImportOrExportStmt = true;
          braceDepthInImport = 0;
        } else if (inImportOrExportStmt) {
          if (label === "{") {
            braceDepthInImport++;
            if (braceDepthInImport > 1) inImportOrExportStmt = false;
          } else if (label === "}") {
            braceDepthInImport = Math.max(0, braceDepthInImport - 1);
          } else if (braceDepthInImport === 0) {
            const isValidHeaderToken = label === "*" || label === "," || label === "name";
            if (!isValidHeaderToken && label !== "string") {
              inImportOrExportStmt = false;
            }
          }
        }

        if (label === "string") {
          const isStaticImport =
            (prevTok?.label === "import" && prevPrevTok?.label !== ".") ||
            (inImportOrExportStmt &&
              braceDepthInImport === 0 &&
              prevTok?.label === "name" &&
              prevTok?.value === "from");
          const isDynamicImportOrRequire =
            prevTok?.label === "(" &&
            prevPrevPrevTok?.label !== "." &&
            prevPrevPrevTok?.label !== "function" &&
            (prevPrevTok?.label === "import" ||
              (prevPrevTok?.label === "name" && prevPrevTok?.value === "require"));
          if (
            (isStaticImport || isDynamicImportOrRequire) &&
            typeof tok.value === "string" &&
            tok.value
          ) {
            importSpecifiers.push(tok.value);
          }
          if (braceDepthInImport === 0) {
            inImportOrExportStmt = false;
          }
          out += '""';
        } else if (label === "template") {
          // omit raw template text
        } else if (label === "regexp") {
          out += "/_/";
        } else if (label === "eof") {
          return { executableJs: out, importSpecifiers };
        } else {
          out += code.slice(tok.start, tok.end);
        }

        prevEnd = tok.end;
        prevPrevPrevTok = prevPrevTok;
        prevPrevTok = prevTok;
        prevTok = { label, value: tok.value };
      }
      return { executableJs: out, importSpecifiers };
    } catch {
      return { executableJs: out, importSpecifiers };
    }
  };

  const inspectJsSyntax = (jsSource: string, sourceType: "script" | "module" = "script") => {
    const { executableJs: syntaxOnly, importSpecifiers } = analyzeJsCodeSyntax(
      jsSource,
      sourceType
    );
    if (/\baddEventListener\s*\(|\bon(?:click|submit|change|input)\s*=/i.test(syntaxOnly)) {
      hasEventBinding = true;
    }
    if (
      /\.(?:textContent|innerHTML|innerText)\s*=|\b(?:createElement|appendChild|removeChild|replaceChildren)\s*\(/i.test(
        syntaxOnly
      )
    ) {
      hasDomUpdate = true;
    }
    if (
      importSpecifiers.some((spec) => /(?:firebase|firestore)/i.test(spec)) ||
      /\b(?:initializeApp|getFirestore|getAuth|getDatabase|signInWithEmailAndPassword|createUserWithEmailAndPassword|signInWithPopup|onAuthStateChanged|collection|addDoc|getDocs|getDoc|setDoc|updateDoc|deleteDoc|onSnapshot)\s*\(|\bfirebase\s*\.\s*(?:initializeApp|auth|firestore|database)\s*\(/.test(
        syntaxOnly
      )
    ) {
      hasFirebaseCode = true;
    }
  };

  const inspectPythonSource = (pyCode: string) => {
    if (/\bpandas\b|\bread_csv\s*\(|\bread_excel\s*\(|\bDataFrame\b/i.test(pyCode)) {
      hasPandasOrCsvCode = true;
    }
    if (/\b(?:matplotlib|seaborn|plotly|pyplot|plt\.|sns\.|px\.)/i.test(pyCode)) {
      hasDataVisualizationCode = true;
    }
    if (
      /\b(?:sklearn|scikit|train_test_split|RandomForest|LinearRegression|LogisticRegression|DecisionTree|KNeighbors|KMeans|SVC|XGB|LGBM|tensorflow|keras|torch|cv2|mediapipe|ultralytics|YOLO|genai|openai)\b/i.test(
        pyCode
      )
    ) {
      hasMlOrAiModelCode = true;
    }
    if (/\bstreamlit\b|\bst\.(?:title|header|sidebar|columns|tabs|dataframe|plotly_chart|pyplot|button|selectbox|file_uploader)\b/i.test(pyCode)) {
      hasStreamlitCode = true;
    }
    if (/^\s*(?:class|def)\s+[A-Za-z_][A-Za-z0-9_]*\s*[:(]/m.test(pyCode)) {
      hasPythonOopOrFunctions = true;
    }
    if (/\b(?:PyQt6|PyQt5|PySide6|uic\.loadUi|QMainWindow|QWidget|QDialog)\b/i.test(pyCode)) {
      hasPyQtUiCode = true;
    }
    if (/\.connect\s*\(|\bpyqtSignal\b/i.test(pyCode)) {
      hasSignalSlotBinding = true;
    }
    if (/\bjson\.(?:load|loads|dump|dumps)\s*\(/i.test(pyCode)) {
      hasJsonStorageCode = true;
    }
  };

  for (const attPath of inspectedSourcePaths) {
    const lowerAtt = String(attPath || "").toLowerCase();
    try {
      const safeAtt = assertPathAllowed(attPath);
      if (!fs.existsSync(safeAtt) || fs.lstatSync(safeAtt).isSymbolicLink()) continue;

      if (lowerAtt.endsWith(".html") || lowerAtt.endsWith(".htm")) {
        const rawHtml = fs
          .readFileSync(safeAtt, "utf-8")
          .slice(0, 100000)
          .replace(/<!--[\s\S]*?-->/g, " ");
        const htmlInlineStyles: string[] = [];
        const htmlInlineScripts: Array<{ body: string; sourceType: "script" | "module" }> = [];
        const htmlMarkupParts: string[] = [];
        let lastHtmlIdx = 0;

        for (const blockMatch of rawHtml.matchAll(
          /<script\b([^>]*)>([\s\S]*?)<\/script>|<style\b([^>]*)>([\s\S]*?)<\/style>/gi
        )) {
          const matchStart = blockMatch.index ?? 0;
          if (matchStart > lastHtmlIdx) {
            htmlMarkupParts.push(rawHtml.slice(lastHtmlIdx, matchStart));
          }
          lastHtmlIdx = matchStart + blockMatch[0].length;
          if (blockMatch[1] !== undefined || blockMatch[2] !== undefined) {
            const scriptAttrs = blockMatch[1] || "";
            const scriptBody = blockMatch[2] || "";
            const isModuleScript = /\btype\s*=\s*(?:["']\s*module\s*["']|module\b)/i.test(
              scriptAttrs
            );
            if (/\bsrc\s*=\s*["'][^"']*(?:firebase|firestore)[^"']*["']/i.test(scriptAttrs)) {
              hasFirebaseCode = true;
            }
            if (scriptBody.trim()) {
              htmlInlineScripts.push({
                body: scriptBody,
                sourceType: isModuleScript ? "module" : "script",
              });
            }
          } else {
            const styleBody = blockMatch[4] || "";
            if (styleBody.trim()) {
              htmlInlineStyles.push(styleBody);
            }
          }
        }
        if (lastHtmlIdx < rawHtml.length) {
          htmlMarkupParts.push(rawHtml.slice(lastHtmlIdx));
        }
        const markupOnly = htmlMarkupParts.join(" ");

        for (const styleBlock of htmlInlineStyles) {
          const cleanStyle = stripCssCommentsAndStrings(styleBlock);
          if (/display\s*:\s*(?:inline-)?(?:flex|grid)/i.test(cleanStyle)) {
            hasFlexOrGridCss = true;
          }
        }
        if (
          /<[a-z0-9]+\b[^>]*\bstyle\s*=\s*["'][^"']*display\s*:\s*(?:inline-)?(?:flex|grid)[^"']*["']/i.test(
            markupOnly
          ) ||
          /<[a-z0-9]+\b[^>]*\bclass\s*=\s*["'][^"']*\bd-(?:inline-)?(?:flex|grid)\b[^"']*["']/i.test(
            markupOnly
          )
        ) {
          hasFlexOrGridCss = true;
        }
        if (/<nav\b[^>]*>(?:(?!<\/nav>)[\s\S])*?<a\b/i.test(markupOnly)) {
          hasNavLinks = true;
        }
        if (/<[a-z0-9]+\b[^>]*\bon(?:click|submit|change|input)\s*=/i.test(markupOnly)) {
          hasEventBinding = true;
        }
        for (const inlineScript of htmlInlineScripts) {
          inspectJsSyntax(inlineScript.body, inlineScript.sourceType);
        }
      } else if (lowerAtt.endsWith(".css")) {
        const rawCss = stripCssCommentsAndStrings(
          fs.readFileSync(safeAtt, "utf-8").slice(0, 100000)
        );
        if (/display\s*:\s*(?:inline-)?(?:flex|grid)/i.test(rawCss)) {
          hasFlexOrGridCss = true;
        }
      } else if (lowerAtt.endsWith(".js") || lowerAtt.endsWith(".mjs")) {
        inspectJsSyntax(
          fs.readFileSync(safeAtt, "utf-8").slice(0, 100000),
          lowerAtt.endsWith(".mjs") ? "module" : "script"
        );
      } else if (lowerAtt.endsWith(".py")) {
        inspectPythonSource(fs.readFileSync(safeAtt, "utf-8").slice(0, 100000));
      } else if (lowerAtt.endsWith(".ipynb")) {
        const rawNb = fs.readFileSync(safeAtt, "utf-8").slice(0, 300000);
        const nbJson = JSON.parse(rawNb);
        if (Array.isArray(nbJson?.cells) && nbJson.cells.length > 0) {
          hasJupyterNotebook = true;
          const codeCells = nbJson.cells
            .filter((c: any) => c?.cell_type === "code")
            .map((c: any) => (Array.isArray(c.source) ? c.source.join("") : String(c.source || "")))
            .join("\n");
          if (codeCells.trim()) {
            inspectPythonSource(codeCells.slice(0, 120000));
          }
        }
      } else if (lowerAtt.endsWith(".ui")) {
        const rawUi = fs.readFileSync(safeAtt, "utf-8").slice(0, 64000);
        if (/<ui\b/i.test(rawUi) && /<widget\b/i.test(rawUi)) {
          hasPyQtUiCode = true;
        }
      } else if (lowerAtt.endsWith(".csv")) {
        const st = fs.statSync(safeAtt);
        if (st.size > 10) {
          hasPandasOrCsvCode = true;
        }
      } else if (lowerAtt.endsWith(".yyp")) {
        hasGameMakerProject = true;
      } else if (lowerAtt.endsWith(".gml")) {
        const gmlTxt = fs.readFileSync(safeAtt, "utf-8").trim();
        if (gmlTxt.length > 0) {
          hasGmlScripts = true;
        }
      } else if (lowerAtt.endsWith(".yyz") || /[\\/]spck_lms_trim_[^\\/]+\.zip$/i.test(lowerAtt)) {
        const st = fs.statSync(safeAtt);
        if (st.size > 0 && st.size <= 512 * 1024 * 1024) {
          const z = new AdmZip(fs.readFileSync(safeAtt));
          const entries = z.getEntries();
          if (entries.some((e) => e.entryName.toLowerCase().endsWith(".yyp"))) {
            hasGameMakerProject = true;
          }
          if (entries.some((e) => e.entryName.toLowerCase().endsWith(".gml") && (e.header?.size || 0) > 0)) {
            hasGmlScripts = true;
          }
        }
      } else if (lowerAtt.endsWith(".sb3")) {
        const sbCheck = parseScratchSb3Buffer(fs.readFileSync(safeAtt), path.basename(safeAtt));
        if (sbCheck.success) {
          hasScratchProject = true;
        }
      }
    } catch {}
  }

  return {
    fileExtensions: fileExts,
    slideCount: inspectedSourcePaths.filter((p) => /\.(?:pptx|pdf)$/i.test(p)).length,
    hasFlexOrGridCss,
    hasNavLinks,
    hasEventBinding,
    hasDomUpdate,
    hasJsInteraction: hasEventBinding && hasDomUpdate,
    hasFirebaseCode,
    hasRoboticsCode,
    hasPandasOrCsvCode,
    hasDataVisualizationCode,
    hasMlOrAiModelCode,
    hasStreamlitCode,
    hasPythonOopOrFunctions,
    hasJupyterNotebook,
    hasPyQtUiCode,
    hasSignalSlotBinding,
    hasJsonStorageCode,
    hasGameMakerProject,
    hasGmlScripts,
    hasScratchProject,
  };
}

/**
 * Scans a single student's SPCK folder and classifies all resources safely.
 */
export function scanStudentSpckFolder(
  studentFolderPath: string,
  preferredStudentName?: string,
  options?: {
    classId?: string;
    isRobotics?: boolean;
    skipSyncAutoRender?: boolean;
    skipSyncImageNormalize?: boolean;
    preferDefaultLogoWhenNoOwnerPhoto?: boolean;
  }
): StudentSpckPackage {
  const safeFolderPath = assertPathAllowed(studentFolderPath);
  const folderStat = fs.lstatSync(safeFolderPath);
  if (folderStat.isSymbolicLink() || !folderStat.isDirectory()) {
    throw new Error(`[SpckScanner] Đường dẫn '${studentFolderPath}' không phải là thư mục hợp lệ.`);
  }

  const folderName = path.basename(safeFolderPath);
  const warnings: string[] = [];

  const entries = fs
    .readdirSync(safeFolderPath, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name, "en"));

  const validImages: Array<{
    fileName: string;
    fullPath: string;
    isThumbCandidate: boolean;
    is16By9: boolean;
    aspectDiffFrom16By9: number;
    isReconstructedAppShot: boolean;
  }> = [];
  const validAttachments: string[] = [];
  const validRoboticsRawFiles: string[] = [];
  let youtubeUrls: string[] = [];
  let relatedLinks: SpckRelatedLink[] = [];
  let allYoutubeUrls: string[] = [];
  let allRelatedLinks: SpckRelatedLink[] = [];
  let customTitleFromLinks: string | undefined;

  // Detect Web (.html/.htm) and App/Code/Game (.py/.ui/.qss/.ipynb/.cs/.cpp/.java/.yyz/.sb3/...) project structure
  // in root or subfolders up to depth 3 so project asset images (icons, banners, avatars, buttons in img/Image/Icon/...)
  // are not misclassified as LMS product screenshots, and multi-file/subfolder code can be bundled into a .zip.
  const webHtmlFiles: string[] = [];
  const webSourceFiles: Array<{ fullPath: string; relPosix: string }> = [];
  const appCodePrimaryFiles: string[] = [];
  const appSourceFiles: Array<{ fullPath: string; relPosix: string }> = [];
  const appResourceAssets: Array<{ fullPath: string; relPosix: string; size: number; depth: number }> = [];
  const gameMakerYypFiles: string[] = [];
  let hasRawYyzArchive = false;
  let hasSubfolderWebCode = false;
  let hasSubfolderAppCode = false;
  const WEB_SOURCE_BUNDLE_EXTS = new Set([
    ".html",
    ".htm",
    ".css",
    ".js",
    ".mjs",
    ".json",
    ".txt",
    ".text",
    ".md",
    ".csv",
    ".xml",
  ]);
  const APP_PRIMARY_CODE_EXTS = new Set([
    ".py",
    ".ui",
    ".qss",
    ".ipynb",
    ".cs",
    ".cpp",
    ".c",
    ".java",
    ".lua",
    ".gmx",
    ".yyz",
    ".yyp",
    ".gml",
    ".yy",
    ".sb3",
    ".rbxl",
  ]);
  const APP_SOURCE_BUNDLE_EXTS = new Set([
    ".py",
    ".ui",
    ".qss",
    ".ipynb",
    ".cs",
    ".cpp",
    ".c",
    ".h",
    ".hpp",
    ".java",
    ".lua",
    ".yyp",
    ".gml",
    ".yy",
    ".json",
    ".txt",
    ".text",
    ".md",
    ".csv",
    ".xml",
    ".sql",
  ]);
  const APP_ASSET_BUNDLE_EXTS = new Set([
    ".png",
    ".jpg",
    ".jpeg",
    ".webp",
    ".gif",
    ".svg",
    ".ico",
    ".bmp",
    ".jfif",
    ".avif",
    ".qrc",
    ".db",
    ".sqlite",
    ".sqlite3",
    ".ttf",
    ".otf",
    ".woff",
    ".woff2",
    ".eot",
    ".mp3",
    ".wav",
    ".ogg",
    ".mp4",
    ".webm",
  ]);
  const walkWebProject = (curDir: string, depth: number) => {
    if (depth > 3) return;
    let dirItems: fs.Dirent[] = [];
    try {
      dirItems = fs
        .readdirSync(curDir, { withFileTypes: true })
        .sort((a, b) => a.name.localeCompare(b.name, "en"));
    } catch {
      return;
    }
    for (const item of dirItems) {
      if (item.name.startsWith(".")) continue;
      const lower = item.name.toLowerCase();
      if (
        lower.startsWith("_spck_") ||
        lower === "__pycache__" ||
        lower === "node_modules" ||
        lower === ".git" ||
        lower === ".venv" ||
        lower === "venv" ||
        lower === "build" ||
        lower === "dist"
      ) {
        continue;
      }
      let fullItemPath: string;
      try {
        fullItemPath = assertPathAllowed(path.join(curDir, item.name));
        const st = fs.lstatSync(fullItemPath);
        if (st.isSymbolicLink()) continue;
        if (st.isDirectory()) {
          walkWebProject(fullItemPath, depth + 1);
        } else if (st.isFile()) {
          if (
            lower === "links.txt" ||
            lower === "link.txt" ||
            lower.endsWith("_robotics_package.zip") ||
            lower.endsWith("_web_package.zip") ||
            lower.endsWith("_app_package.zip") ||
            lower.endsWith("_gamemaker.yyz") ||
            isSensitiveSecretFile(item.name)
          ) {
            continue;
          }
          const itemExt = path.extname(lower);
          if (itemExt === ".yyp") {
            gameMakerYypFiles.push(fullItemPath);
          } else if (itemExt === ".yyz") {
            hasRawYyzArchive = true;
          }
          if (itemExt === ".html" || itemExt === ".htm") {
            webHtmlFiles.push(fullItemPath);
            if (depth >= 1) hasSubfolderWebCode = true;
          } else if (depth >= 1 && WEB_SOURCE_BUNDLE_EXTS.has(itemExt)) {
            hasSubfolderWebCode = true;
          }
          if (APP_PRIMARY_CODE_EXTS.has(itemExt)) {
            appCodePrimaryFiles.push(fullItemPath);
            if (depth >= 1) hasSubfolderAppCode = true;
          }
          if (
            (WEB_SOURCE_BUNDLE_EXTS.has(itemExt) || APP_SOURCE_BUNDLE_EXTS.has(itemExt)) &&
            st.size > 0
          ) {
            if (st.size <= 15 * 1024 * 1024) {
              const rawBuf = fs.readFileSync(fullItemPath);
              if (itemExt === ".json" && isSensitiveSecretFile(item.name, rawBuf)) {
                warnings.push(
                  `Đã loại bỏ tệp chứa khóa bí mật '${item.name}' khỏi gói đóng gói để đảm bảo bảo mật.`
                );
                continue;
              }
              if (!rawBuf.includes(0x00)) {
                const textContent = rawBuf.toString("utf8").replace(/^\uFEFF/, "");
                if (textContent.trim().length > 0) {
                  const relPosix = path
                    .relative(safeFolderPath, fullItemPath)
                    .split(path.sep)
                    .join("/");
                  if (relPosix && !relPosix.startsWith("..")) {
                    if (WEB_SOURCE_BUNDLE_EXTS.has(itemExt)) {
                      webSourceFiles.push({ fullPath: fullItemPath, relPosix });
                    }
                    if (APP_SOURCE_BUNDLE_EXTS.has(itemExt)) {
                      appSourceFiles.push({ fullPath: fullItemPath, relPosix });
                    }
                  }
                }
              }
            } else {
              warnings.push(
                `File mã nguồn '${item.name}' vượt quá giới hạn 15MB cho 1 tệp trong gói nén ZIP nên không tự động đóng gói.`
              );
            }
          } else if (APP_ASSET_BUNDLE_EXTS.has(itemExt) && st.size > 0) {
            if (st.size <= 15 * 1024 * 1024) {
              const relPosix = path
                .relative(safeFolderPath, fullItemPath)
                .split(path.sep)
                .join("/");
              if (relPosix && !relPosix.startsWith("..")) {
                appResourceAssets.push({
                  fullPath: fullItemPath,
                  relPosix,
                  size: st.size,
                  depth,
                });
              }
            } else {
              warnings.push(
                `Tài nguyên dự án '${item.name}' vượt quá giới hạn 15MB cho 1 tệp trong gói nén ZIP nên không tự động đóng gói.`
              );
            }
          }
        }
      } catch {
        continue;
      }
    }
  };
  walkWebProject(safeFolderPath, 0);
  const sortBundleSources = (list: Array<{ fullPath: string; relPosix: string }>) => {
    list.sort((a, b) => {
      const aDepth = a.relPosix.split("/").length - 1;
      const bDepth = b.relPosix.split("/").length - 1;
      if (aDepth !== bDepth) return aDepth - bDepth;
      const aPrimary = /\.(?:html?|css|js|mjs|py|ui|qss|ipynb)$/i.test(a.relPosix) ? 0 : 1;
      const bPrimary = /\.(?:html?|css|js|mjs|py|ui|qss|ipynb)$/i.test(b.relPosix) ? 0 : 1;
      if (aPrimary !== bPrimary) return aPrimary - bPrimary;
      return a.relPosix.localeCompare(b.relPosix, "en");
    });
  };
  sortBundleSources(webSourceFiles);
  sortBundleSources(appSourceFiles);
  const hasWebProjectHtmlFiles = webHtmlFiles.length > 0;
  const hasUnpackedGameMakerProject = !hasRawYyzArchive && gameMakerYypFiles.length > 0;
  const hasAppProjectCodeFiles = appCodePrimaryFiles.length > 0;
  const hasCodeOrUiProjectFiles = hasWebProjectHtmlFiles || hasAppProjectCodeFiles;
  const allRawYyzFiles = appCodePrimaryFiles
    .filter((p) => p.toLowerCase().endsWith(".yyz"))
    .sort((a, b) => {
      try {
        const diff = fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs;
        if (Math.abs(diff) > 1) return diff;
      } catch {}
      return path.basename(b).localeCompare(path.basename(a), "en");
    });
  const primaryNewestYyzPath = allRawYyzFiles[0] || "";
  const primaryNewestYyzKey = primaryNewestYyzPath
    ? path.resolve(primaryNewestYyzPath).toLowerCase()
    : "";
  const trimmedSourceArchiveKeys = new Set<string>();
  let processedPrimaryYyz = false;
  const ownerRootPhotoPaths = findOwnerProvidedRootPhotos(safeFolderPath);
  const ownerRootPhotoKeySet = new Set(
    ownerRootPhotoPaths.map((p) => path.resolve(p).toLowerCase())
  );

  const pushValidatedImage = (fileName: string, fullPath: string, buf: Buffer, ext: string) => {
    const dims = extractImageDimensionsFromBuffer(buf, ext);
    const ratio = dims && dims.height > 0 ? dims.width / dims.height : null;
    const diff = ratio !== null ? Math.abs(ratio - 16 / 9) : 999;
    const is16By9 = diff <= 0.16;
    const isReconstructedAppShot =
      /[\\/]_spck_app_shots[\\/]/i.test(fullPath) &&
      /(?:synthetic|reconstruct|fallback|phuc[_-]?dung)/i.test(fileName);
    validImages.push({
      fileName,
      fullPath,
      isThumbCandidate: isThumbnailFilename(fileName),
      is16By9,
      aspectDiffFrom16By9: diff,
      isReconstructedAppShot,
    });
  };

  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    const fullEntryPath = assertPathAllowed(path.join(safeFolderPath, entry.name));

    let lstat: fs.Stats;
    try {
      lstat = fs.lstatSync(fullEntryPath);
    } catch {
      continue;
    }

    if (lstat.isSymbolicLink()) {
      warnings.push(`Đã bỏ qua symbolic link không an toàn: '${entry.name}'`);
      continue;
    }

    if (lstat.isDirectory()) {
      const lowerDir = entry.name.toLowerCase();
      if (
        lowerDir === "__pycache__" ||
        lowerDir === "node_modules" ||
        lowerDir === ".git" ||
        lowerDir === ".venv" ||
        lowerDir === "venv" ||
        lowerDir === "build" ||
        lowerDir === "dist"
      ) {
        continue;
      }
      // In a Web (.html/.htm) or App/Code (.py/.ui/.qss/.ipynb/...) project, subfolders other than _spck_*
      // (such as img/, Image/, images/, Icon/, assets/, GUI/) contain project resource assets, not LMS product screenshots.
      const isSpckManagedImageDir =
        lowerDir === "_spck_app_shots" ||
        lowerDir === "_spck_owner_uploads" ||
        lowerDir === "_spck_youtube_frames";
      if (
        (lowerDir.startsWith("_spck_") && !isSpckManagedImageDir) ||
        (hasCodeOrUiProjectFiles && !isSpckManagedImageDir)
      ) {
        continue;
      }
      try {
        let subEntries = fs
          .readdirSync(fullEntryPath, { withFileTypes: true })
          .sort((a, b) => a.name.localeCompare(b.name, "en"));
        if (lowerDir === "_spck_app_shots") {
          let activeShotNamesLower: Set<string> | null = null;
          try {
            const manifestPath = assertPathAllowed(path.join(fullEntryPath, ".active_shots.json"));
            if (fs.existsSync(manifestPath) && fs.statSync(manifestPath).isFile()) {
              const parsedManifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as {
                files?: unknown[];
              };
              if (Array.isArray(parsedManifest?.files)) {
                activeShotNamesLower = new Set(
                  parsedManifest.files
                    .map((n) => String(n || "").trim().toLowerCase())
                    .filter(Boolean)
                );
              }
            }
          } catch {
            activeShotNamesLower = null;
          }
          if (activeShotNamesLower !== null) {
            subEntries = subEntries.filter(
              (se) => !se.name.startsWith(".") && activeShotNamesLower!.has(se.name.toLowerCase())
            );
          }
          const bySlotKey = new Map<string, { entry: fs.Dirent; mtimeMs: number }>();
          for (const se of subEntries) {
            if (se.name.startsWith(".")) continue;
            const slotMatch = se.name.match(/^(app_\d+_.*?)_[0-9a-f]{6}(?:_[a-z0-9]{4,10})?\.png$/i);
            const slotKey = slotMatch ? slotMatch[1].toLowerCase() : se.name.toLowerCase();
            let mtimeMs = 0;
            try {
              mtimeMs = fs.statSync(path.join(fullEntryPath, se.name)).mtimeMs;
            } catch {
              mtimeMs = 0;
            }
            const prev = bySlotKey.get(slotKey);
            if (
              !prev ||
              mtimeMs > prev.mtimeMs ||
              (mtimeMs === prev.mtimeMs && se.name > prev.entry.name)
            ) {
              bySlotKey.set(slotKey, { entry: se, mtimeMs });
            }
          }
          subEntries = Array.from(bySlotKey.values())
            .map((v) => v.entry)
            .sort((a, b) => a.name.localeCompare(b.name, "en"));
          const non16x9ShotJobs: Array<{ path: string; ext: string; buffer: Buffer }> = [];
          for (const subEntry of subEntries) {
            if (subEntry.name.startsWith(".")) continue;
            const subPath = assertPathAllowed(path.join(fullEntryPath, subEntry.name));
            const subStat = fs.lstatSync(subPath);
            if (subStat.isSymbolicLink() || !subStat.isFile()) continue;
            const subExt = path.extname(subEntry.name).toLowerCase();
            if (!ALLOWED_IMAGE_EXTENSIONS.has(subExt)) continue;
            try {
              const buf = fs.readFileSync(subPath);
              const dims = extractImageDimensionsFromBuffer(buf, subExt);
              if (
                dims &&
                dims.width > 0 &&
                dims.height > 0 &&
                Math.abs(dims.width / dims.height - 16 / 9) > 0.05
              ) {
                non16x9ShotJobs.push({ path: subPath, ext: subExt, buffer: buf });
              }
            } catch {}
          }
          if (!options?.skipSyncImageNormalize && non16x9ShotJobs.length > 0) {
            const normBufs = normalizeImagesToLms16x9Sync(
              non16x9ShotJobs.map((j) => ({ buffer: j.buffer, fit: "contain" }))
            );
            let renamedAny = false;
            for (let i = 0; i < non16x9ShotJobs.length; i++) {
              const nb = normBufs[i];
              const job = non16x9ShotJobs[i];
              if (nb && nb.length > 0) {
                try {
                  if (fs.lstatSync(job.path, { throwIfNoEntry: false })?.isSymbolicLink()) continue;
                  const targetPngPath =
                    job.ext === ".png"
                      ? job.path
                      : assertPathAllowed(
                          path.join(
                            fullEntryPath,
                            `${path.basename(job.path, job.ext)}.png`
                          )
                        );
                  if (fs.lstatSync(targetPngPath, { throwIfNoEntry: false })?.isSymbolicLink()) {
                    continue;
                  }
                  const tmpPngPath = `${targetPngPath}.tmp`;
                  if (fs.lstatSync(tmpPngPath, { throwIfNoEntry: false })) {
                    fs.unlinkSync(tmpPngPath);
                  }
                  fs.writeFileSync(tmpPngPath, nb);
                  fs.renameSync(tmpPngPath, targetPngPath);
                  if (job.ext !== ".png" && targetPngPath !== job.path) {
                    fs.unlinkSync(job.path);
                    renamedAny = true;
                  }
                } catch {}
              }
            }
            if (renamedAny) {
              subEntries = fs
                .readdirSync(fullEntryPath, { withFileTypes: true })
                .sort((a, b) => a.name.localeCompare(b.name, "en"));
            }
          }
        }
        for (const subEntry of subEntries) {
          if (subEntry.name.startsWith(".")) continue;
          if (lowerDir === "_spck_app_shots" && isOwnerPhotoTranscodeFilename(subEntry.name)) {
            continue;
          }
          if (
            lowerDir === "_spck_owner_uploads" &&
            !isOwnerUploadImageActive(fullEntryPath, subEntry.name)
          ) {
            continue;
          }
          const subPath = assertPathAllowed(path.join(fullEntryPath, subEntry.name));
          const subStat = fs.lstatSync(subPath);
          if (subStat.isSymbolicLink() || !subStat.isFile()) continue;
          const subExt = path.extname(subEntry.name).toLowerCase();
          if (ALLOWED_IMAGE_EXTENSIONS.has(subExt)) {
            const buf = fs.readFileSync(subPath);
            const mediaCheck = parseMediaBuffer(buf, subEntry.name, subExt);
            if (mediaCheck.success) {
              pushValidatedImage(subEntry.name, subPath, buf, subExt);
            }
          }
        }
      } catch {
        // Ignore unreadable subfolder
      }
      continue;
    }

    if (!lstat.isFile()) {
      continue;
    }

    const lowerName = entry.name.toLowerCase();
    const ext = path.extname(lowerName);

    // Skip previously auto-generated robotics/web/app/gamemaker bundle or IDE/OS metadata files during re-scan
    if (
      lowerName.endsWith("_robotics_package.zip") ||
      lowerName.endsWith("_web_package.zip") ||
      lowerName.endsWith("_app_package.zip") ||
      lowerName.endsWith("_gamemaker.yyz") ||
      lowerName.endsWith(".code-workspace") ||
      lowerName === "desktop.ini" ||
      lowerName === "thumbs.db"
    ) {
      continue;
    }

    // 1. Check if this is links.txt
    if (lowerName === "links.txt" || lowerName === "link.txt") {
      if (lstat.size > 256 * 1024) {
        warnings.push(`File '${entry.name}' vượt quá 256KB nên bị bỏ qua.`);
        continue;
      }
      const rawContent = fs.readFileSync(fullEntryPath, "utf-8");
      const parsedLinks = parseLinksTxtContent(rawContent);
      youtubeUrls = parsedLinks.youtubeUrls;
      relatedLinks = parsedLinks.relatedLinks;
      allYoutubeUrls = parsedLinks.allYoutubeUrls || parsedLinks.youtubeUrls;
      allRelatedLinks = parsedLinks.allRelatedLinks || parsedLinks.relatedLinks;
      if (parsedLinks.customTitle) {
        customTitleFromLinks = parsedLinks.customTitle;
      }
      warnings.push(...parsedLinks.warnings);
      continue;
    }

    // 2. Check if this is an image (.png, .jpg, .jpeg, .webp)
    if (ALLOWED_IMAGE_EXTENSIONS.has(ext)) {
      const buf = fs.readFileSync(fullEntryPath);
      const mediaCheck = parseMediaBuffer(buf, entry.name, ext);
      if (!mediaCheck.success) {
        // Check if this is a student web/app asset image whose magic bytes belong to another valid image format (.webp/.jpg/.png)
        const isOtherValidImageFormat =
          parseMediaBuffer(buf, entry.name, ".webp").success ||
          parseMediaBuffer(buf, entry.name, ".jpg").success ||
          parseMediaBuffer(buf, entry.name, ".png").success;
        const hasCapturedOrWebAppContext =
          hasCodeOrUiProjectFiles ||
          entries.some(
            (e) =>
              e.name.toLowerCase() === "_spck_app_shots" ||
              /\.(?:html?|ui|py)$/i.test(e.name)
          );
        if (isOtherValidImageFormat && hasCapturedOrWebAppContext) {
          continue;
        }
        warnings.push(
          `Ảnh '${entry.name}' bị hỏng hoặc sai định dạng nên bị loại bỏ: ${mediaCheck.errorReason || "PARSE_ERROR"}`
        );
        continue;
      }
      // In a Web (.html/.htm) or App/Code (.py/.ui/...) project, root images that are neither Owner-provided photos
      // nor explicit thumbnails/screenshots (e.g. Icon.png, Matrix.png, logo.png) are project assets and not LMS product screenshots.
      if (
        hasCodeOrUiProjectFiles &&
        !ownerRootPhotoKeySet.has(path.resolve(fullEntryPath).toLowerCase()) &&
        !isThumbnailFilename(entry.name) &&
        !isExplicitProductScreenshotFilename(entry.name)
      ) {
        continue;
      }
      pushValidatedImage(entry.name, fullEntryPath, buf, ext);
      continue;
    }

    // 3. Check if this is an allowed project attachment
    if (ALLOWED_ATTACHMENT_EXTENSIONS.has(ext)) {
      if (ext === ".yyz") {
        const entryKey = path.resolve(fullEntryPath).toLowerCase();
        if (allRawYyzFiles.length > 1 && primaryNewestYyzKey && entryKey !== primaryNewestYyzKey) {
          warnings.push(
            `Đã ưu tiên giữ bản GameMaker mới nhất '${path.basename(primaryNewestYyzPath)}' và bỏ qua bản cũ trùng lặp '${entry.name}' cho LMS.`
          );
          continue;
        }
        processedPrimaryYyz = true;
      }

      let secretCheckBuf: Buffer | undefined;
      if (ext === ".json" && lstat.size > 0 && lstat.size <= 64 * 1024) {
        try {
          secretCheckBuf = fs.readFileSync(fullEntryPath);
        } catch {}
      }
      if (isSensitiveSecretFile(entry.name, secretCheckBuf)) {
        warnings.push(
          `Đã loại bỏ tệp chứa khóa bí mật '${entry.name}' khỏi danh sách đính kèm để đảm bảo bảo mật.`
        );
        continue;
      }
      const attValidation = validateSpckAttachmentFile(fullEntryPath);
      const needsSizeTrimForLms =
        (ext === ".yyz" || ext === ".zip") && lstat.size > LMS_SAFE_ARCHIVE_UPLOAD_MAX_BYTES;
      if (!attValidation.valid || needsSizeTrimForLms) {
        if (ext === ".yyz" || ext === ".zip") {
          const trimmedRes = buildTrimmedLmsZipForOversizedArchive(
            fullEntryPath,
            preferredStudentName || folderName
          );
          if (trimmedRes) {
            validAttachments.push(trimmedRes.zipPath);
            trimmedSourceArchiveKeys.add(path.resolve(fullEntryPath).toLowerCase());
            const origMb = (lstat.size / (1024 * 1024)).toFixed(1);
            const trimMb = (fs.statSync(trimmedRes.zipPath).size / (1024 * 1024)).toFixed(1);
            warnings.push(
              `Đã tự động tạo gói rút gọn cho LMS '${path.basename(trimmedRes.zipPath)}' (${trimMb} MB thay vì ${origMb} MB, lược bỏ ${trimmedRes.droppedMediaEntries.length} tệp media/ảnh phụ; bản gốc '${entry.name}' vẫn giữ 100% cho Google Drive).`
            );
            continue;
          }
        }
        if (!attValidation.valid) {
          warnings.push(
            attValidation.reason ||
              `Tài liệu đính kèm '${entry.name}' bị hỏng cấu trúc nên bị loại bỏ.`
          );
          continue;
        }
      }
      validAttachments.push(fullEntryPath);
      continue;
    }

    // 4. Check if this is a Robotics model/code file (.ev3, .llsp3, .io, .lxf, .ino, .hex, .uf2, .mblock, etc.)
    if (ROBOTICS_RAW_EXTENSIONS.has(ext)) {
      const robCheck = validateRoboticsRawFile(fullEntryPath);
      if (!robCheck.valid) {
        warnings.push(
          robCheck.reason || `File Robotics '${entry.name}' không hợp lệ nên bị loại bỏ.`
        );
        continue;
      }
      validRoboticsRawFiles.push(fullEntryPath);
      continue;
    }

    if (
      hasCodeOrUiProjectFiles &&
      (/\.(?:jfif|svg|ico|gif|bmp|avif|qrc|db|sqlite3?|woff2?|ttf|otf|eot|mp3|wav|ogg|mp4|webm|yyp|resource_order|bat|cmd|sh|rules|lock)$/i.test(
        lowerName
      ) ||
        lowerName === "firestore.rules")
    ) {
      continue;
    }

    warnings.push(`Đã bỏ qua file không thuộc danh mục hỗ trợ SPCK: '${entry.name}'`);
  }

  // Handle `.yyz` located inside a subfolder when no root `.yyz` was processed yet
  if (!processedPrimaryYyz && primaryNewestYyzPath) {
    const subYyzCheck = validateSpckAttachmentFile(primaryNewestYyzPath);
    let subYyzSize = 0;
    try {
      subYyzSize = fs.lstatSync(primaryNewestYyzPath).size;
    } catch {}
    const needsSubTrim = subYyzSize > LMS_SAFE_ARCHIVE_UPLOAD_MAX_BYTES;
    if (subYyzCheck.valid && !needsSubTrim) {
      validAttachments.unshift(primaryNewestYyzPath);
    } else {
      const trimmedSub = buildTrimmedLmsZipForOversizedArchive(
        primaryNewestYyzPath,
        preferredStudentName || folderName
      );
      if (trimmedSub) {
        validAttachments.unshift(trimmedSub.zipPath);
        trimmedSourceArchiveKeys.add(path.resolve(primaryNewestYyzPath).toLowerCase());
        const origMb = (subYyzSize / (1024 * 1024)).toFixed(1);
        const trimMb = (fs.statSync(trimmedSub.zipPath).size / (1024 * 1024)).toFixed(1);
        warnings.push(
          `Đã tự động tạo gói rút gọn cho LMS '${path.basename(trimmedSub.zipPath)}' (${trimMb} MB thay vì ${origMb} MB) từ '${path.basename(primaryNewestYyzPath)}' (lược bỏ ${trimmedSub.droppedMediaEntries.length} tệp media/ảnh phụ; bản gốc vẫn giữ 100% cho Google Drive).`
        );
      } else if (subYyzCheck.valid) {
        validAttachments.unshift(primaryNewestYyzPath);
      } else if (subYyzCheck.reason) {
        warnings.push(subYyzCheck.reason);
      }
    }
  }

  const safeSlugForBundle =
    stripVietnameseDiacritics(folderName)
      .replace(/[^a-zA-Z0-9_-]+/g, "_")
      .replace(/^_+|_+$/g, "") || "student";

  const isNonAssetRootPhoto = (fullPath: string, depth: number) =>
    depth === 0 &&
    (ownerRootPhotoKeySet.has(path.resolve(fullPath).toLowerCase()) ||
      isThumbnailFilename(path.basename(fullPath)) ||
      isExplicitProductScreenshotFilename(path.basename(fullPath)));

  const nonOwnerAppAssets = appResourceAssets.filter(
    (asset) => !isNonAssetRootPhoto(asset.fullPath, asset.depth)
  );
  const hasSubfolderAppAssets = nonOwnerAppAssets.some((asset) => asset.depth >= 1);
  const hasUiWithRootAssets =
    appSourceFiles.some((f) => f.fullPath.toLowerCase().endsWith(".ui")) &&
    nonOwnerAppAssets.length > 0;

  // Package unpacked GameMaker Studio 2 (.yyp) project into a standard <safeSlug>_gamemaker.yyz archive
  if (hasUnpackedGameMakerProject) {
    try {
      const gmProjectRoot = path.dirname(gameMakerYypFiles[0]);
      const gmZipEntries: Array<{ entryName: string; data: Buffer }> = [];
      let totalGmBytes = 0;
      const GM_BUNDLE_EXTS = new Set([
        ".yyp",
        ".yy",
        ".gml",
        ".png",
        ".jpg",
        ".jpeg",
        ".webp",
        ".wav",
        ".mp3",
        ".ogg",
        ".txt",
        ".json",
      ]);
      const walkGmDir = (curDir: string, depth: number) => {
        if (depth > 6 || gmZipEntries.length >= 1500) return;
        let items: fs.Dirent[] = [];
        try {
          items = fs
            .readdirSync(curDir, { withFileTypes: true })
            .sort((a, b) => a.name.localeCompare(b.name, "en"));
        } catch {
          return;
        }
        for (const item of items) {
          if (gmZipEntries.length >= 1500) break;
          if (item.name.startsWith(".")) continue;
          const lower = item.name.toLowerCase();
          if (
            lower.startsWith("_spck_") ||
            lower === ".git" ||
            lower === "node_modules" ||
            lower === "__pycache__" ||
            lower.endsWith("_gamemaker.yyz")
          ) {
            continue;
          }
          const fullItemPath = assertPathAllowed(path.join(curDir, item.name));
          const st = fs.lstatSync(fullItemPath);
          if (st.isSymbolicLink()) continue;
          const relPosix = path
            .relative(gmProjectRoot, fullItemPath)
            .split(path.sep)
            .join("/");
          if (!relPosix || relPosix.startsWith("..")) continue;
          if (st.isDirectory()) {
            // Skip duplicate sprite layer PNG folders (sprites/<name>/layers/...)
            if (relPosix.toLowerCase().startsWith("sprites/") && lower === "layers") {
              continue;
            }
            walkGmDir(fullItemPath, depth + 1);
          } else if (st.isFile()) {
            const ext = path.extname(lower);
            if (!GM_BUNDLE_EXTS.has(ext)) continue;
            if (st.size > 15 * 1024 * 1024) continue;
            if (st.size === 0 && ext !== ".gml") continue;
            if (totalGmBytes + st.size > 45 * 1024 * 1024) continue;
            const buf = fs.readFileSync(fullItemPath);
            gmZipEntries.push({ entryName: relPosix, data: buf });
            totalGmBytes += buf.length;
          }
        }
      };
      walkGmDir(gmProjectRoot, 0);
      if (gmZipEntries.length > 0) {
        const gmBundlePath = assertPathAllowed(
          path.join(safeFolderPath, `${safeSlugForBundle}_gamemaker.yyz`)
        );
        writeDeterministicZipFile(gmBundlePath, gmZipEntries);
        const yyzCheck = validateSpckAttachmentFile(gmBundlePath);
        if (yyzCheck.valid) {
          const filteredAttachments = validAttachments.filter(
            (attPath) => !/\.(?:yy|gml)$/i.test(attPath)
          );
          validAttachments.length = 0;
          validAttachments.push(gmBundlePath, ...filteredAttachments);
        } else {
          warnings.push(yyzCheck.reason || "Không thể xác thực gói GameMaker (.yyz) vừa đóng gói.");
        }
      }
    } catch (err) {
      warnings.push(
        `Lỗi khi đóng gói dự án GameMaker (.yyp): ${err instanceof Error ? err.message : String(err)}`
      );
    }
  } else {
    try {
      const staleGmYyz = assertPathAllowed(
        path.join(safeFolderPath, `${safeSlugForBundle}_gamemaker.yyz`)
      );
      if (fs.existsSync(staleGmYyz) && !fs.lstatSync(staleGmYyz).isSymbolicLink()) {
        fs.unlinkSync(staleGmYyz);
      }
    } catch {}
  }

  // Package multi-file / subfolder Web source files (.html/.htm/.css/.js/.mjs/...) into a single .zip attachment
  // when the student's Web project exceeds the 10-file LMS attachment limit or organizes code in subfolders.
  if (
    hasWebProjectHtmlFiles &&
    webSourceFiles.length > 0 &&
    (validAttachments.length > MAX_SPCK_ATTACHMENTS ||
      webSourceFiles.length > MAX_SPCK_ATTACHMENTS ||
      hasSubfolderWebCode)
  ) {
    try {
      const zipEntries: Array<{ entryName: string; data: Buffer }> = [];
      const bundledWebSourcePathKeys = new Set<string>();
      const skippedWebBundleFileNames: string[] = [];
      let totalWebZipBytes = 0;
      for (const webFile of webSourceFiles) {
        if (zipEntries.length >= MAX_SPCK_BUNDLE_ZIP_FILES) {
          skippedWebBundleFileNames.push(webFile.relPosix);
          continue;
        }
        const buf = fs.readFileSync(webFile.fullPath);
        if (totalWebZipBytes + buf.length > 45 * 1024 * 1024) {
          skippedWebBundleFileNames.push(webFile.relPosix);
          continue;
        }
        zipEntries.push({ entryName: webFile.relPosix, data: buf });
        bundledWebSourcePathKeys.add(path.resolve(webFile.fullPath).toLowerCase());
        totalWebZipBytes += buf.length;
      }
      for (const assetFile of nonOwnerAppAssets) {
        if (zipEntries.length >= MAX_SPCK_BUNDLE_ZIP_FILES) {
          skippedWebBundleFileNames.push(assetFile.relPosix);
          continue;
        }
        if (totalWebZipBytes + assetFile.size > 45 * 1024 * 1024) {
          skippedWebBundleFileNames.push(assetFile.relPosix);
          continue;
        }
        const buf = fs.readFileSync(assetFile.fullPath);
        zipEntries.push({ entryName: assetFile.relPosix, data: buf });
        totalWebZipBytes += buf.length;
      }
      const bundleZipPath = assertPathAllowed(
        path.join(safeFolderPath, `${safeSlugForBundle}_web_package.zip`)
      );
      writeDeterministicZipFile(bundleZipPath, zipEntries);
      const zipCheck = validateSpckAttachmentFile(bundleZipPath);
      if (zipCheck.valid) {
        const unbundledAttachments = validAttachments.filter(
          (attPath) => !bundledWebSourcePathKeys.has(path.resolve(attPath).toLowerCase())
        );
        validAttachments.length = 0;
        validAttachments.push(bundleZipPath, ...unbundledAttachments);
        if (skippedWebBundleFileNames.length > 0) {
          warnings.push(
            `Gói nén '${path.basename(bundleZipPath)}' đã đạt giới hạn an toàn (${MAX_SPCK_BUNDLE_ZIP_FILES} tệp / 45MB), không thể gộp thêm ${skippedWebBundleFileNames.length} tệp (${skippedWebBundleFileNames.slice(0, 5).join(", ")}${skippedWebBundleFileNames.length > 5 ? "..." : ""}).`
          );
        }
      } else {
        warnings.push(zipCheck.reason || "Không thể xác thực gói ZIP Web vừa đóng gói.");
      }
    } catch (err) {
      warnings.push(
        `Lỗi khi đóng gói ZIP cho mã nguồn Web: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  } else {
    try {
      const staleWebZip = assertPathAllowed(
        path.join(safeFolderPath, `${safeSlugForBundle}_web_package.zip`)
      );
      if (fs.existsSync(staleWebZip) && !fs.lstatSync(staleWebZip).isSymbolicLink()) {
        fs.unlinkSync(staleWebZip);
      }
    } catch {}
  }

  // Package multi-file / subfolder App/Code source files (.py/.ui/.qss/.ipynb/...) and project assets (img/, Image/, Icon/...)
  // into a single .zip attachment when the student's App/Code project exceeds the 10-file LMS attachment limit or organizes code/UI/assets in subfolders.
  const hasAppUiOrQssFiles = appSourceFiles.some((f) => /\.(?:ui|qss)$/i.test(f.fullPath));
  if (
    !hasWebProjectHtmlFiles &&
    !hasUnpackedGameMakerProject &&
    !hasRawYyzArchive &&
    hasAppProjectCodeFiles &&
    appSourceFiles.length > 0 &&
    ((hasAppUiOrQssFiles &&
      (validAttachments.length > MAX_SPCK_ATTACHMENTS ||
        appSourceFiles.length > MAX_SPCK_ATTACHMENTS)) ||
      hasSubfolderAppCode ||
      hasSubfolderAppAssets ||
      hasUiWithRootAssets)
  ) {
    try {
      const zipEntries: Array<{ entryName: string; data: Buffer }> = [];
      const bundledSourcePathKeys = new Set<string>();
      const skippedBundleFileNames: string[] = [];
      let totalZipBytes = 0;
      for (const appFile of appSourceFiles) {
        if (zipEntries.length >= MAX_SPCK_BUNDLE_ZIP_FILES) {
          skippedBundleFileNames.push(appFile.relPosix);
          continue;
        }
        const buf = fs.readFileSync(appFile.fullPath);
        if (totalZipBytes + buf.length > 45 * 1024 * 1024) {
          skippedBundleFileNames.push(appFile.relPosix);
          continue;
        }
        zipEntries.push({ entryName: appFile.relPosix, data: buf });
        bundledSourcePathKeys.add(path.resolve(appFile.fullPath).toLowerCase());
        totalZipBytes += buf.length;
      }
      for (const assetFile of nonOwnerAppAssets) {
        if (zipEntries.length >= MAX_SPCK_BUNDLE_ZIP_FILES) {
          skippedBundleFileNames.push(assetFile.relPosix);
          continue;
        }
        if (totalZipBytes + assetFile.size > 45 * 1024 * 1024) {
          skippedBundleFileNames.push(assetFile.relPosix);
          continue;
        }
        const buf = fs.readFileSync(assetFile.fullPath);
        zipEntries.push({ entryName: assetFile.relPosix, data: buf });
        totalZipBytes += buf.length;
      }
      const bundleZipPath = assertPathAllowed(
        path.join(safeFolderPath, `${safeSlugForBundle}_app_package.zip`)
      );
      writeDeterministicZipFile(bundleZipPath, zipEntries);
      const zipCheck = validateSpckAttachmentFile(bundleZipPath);
      if (zipCheck.valid) {
        const unbundledAttachments = validAttachments.filter(
          (attPath) => !bundledSourcePathKeys.has(path.resolve(attPath).toLowerCase())
        );
        validAttachments.length = 0;
        validAttachments.push(bundleZipPath, ...unbundledAttachments);
        if (skippedBundleFileNames.length > 0) {
          warnings.push(
            `Gói nén '${path.basename(bundleZipPath)}' đã đạt giới hạn an toàn (${MAX_SPCK_BUNDLE_ZIP_FILES} tệp / 45MB), không thể gộp thêm ${skippedBundleFileNames.length} tệp (${skippedBundleFileNames.slice(0, 5).join(", ")}${skippedBundleFileNames.length > 5 ? "..." : ""}).`
          );
        }
      } else {
        warnings.push(zipCheck.reason || "Không thể xác thực gói ZIP App vừa đóng gói.");
      }
    } catch (err) {
      warnings.push(
        `Lỗi khi đóng gói ZIP cho mã nguồn App: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  } else {
    try {
      const staleAppZip = assertPathAllowed(
        path.join(safeFolderPath, `${safeSlugForBundle}_app_package.zip`)
      );
      if (fs.existsSync(staleAppZip) && !fs.lstatSync(staleAppZip).isSymbolicLink()) {
        fs.unlinkSync(staleAppZip);
      }
    } catch {}
  }

  // Package valid raw Robotics files into a lossless .zip attachment ONLY if raw Robotics code/model files exist (T14).
  // When a Robotics student folder only contains photos provided by the Owner, do NOT create a .zip bundle.
  if (validRoboticsRawFiles.length > 0) {
    try {
      const zipEntries = validRoboticsRawFiles.map((robPath) => ({
        entryName: path.basename(robPath),
        data: fs.readFileSync(robPath),
      }));
      const bundleZipPath = assertPathAllowed(
        path.join(safeFolderPath, `${safeSlugForBundle}_robotics_package.zip`)
      );
      writeDeterministicZipFile(bundleZipPath, zipEntries);
      const zipCheck = validateSpckAttachmentFile(bundleZipPath);
      if (zipCheck.valid) {
        validAttachments.push(bundleZipPath);
      } else {
        warnings.push(zipCheck.reason || "Không thể xác thực gói ZIP Robotics vừa đóng gói.");
      }
    } catch (err) {
      warnings.push(
        `Lỗi khi đóng gói ZIP cho file Robotics: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  } else {
    try {
      const staleRobZip = assertPathAllowed(
        path.join(safeFolderPath, `${safeSlugForBundle}_robotics_package.zip`)
      );
      if (fs.existsSync(staleRobZip) && !fs.lstatSync(staleRobZip).isSymbolicLink()) {
        fs.unlinkSync(staleRobZip);
      }
    } catch {}
  }

  const isRoboticsTrack =
    Boolean(options?.isRobotics) ||
    (Boolean(options?.classId) && isRoboticsClassCode(options!.classId!)) ||
    validRoboticsRawFiles.length > 0 ||
    validAttachments.some((p) =>
      /\.(?:iqblocks|goblocks|vexblocks|v5blocks|v5python|ev3|llsp3?)$/i.test(String(p || "")) ||
      String(p || "").toLowerCase().endsWith("_robotics_package.zip")
    );

  // Auto-render PyQt6 (.ui) app windows, GameMaker (.yyz/.yyp) / Scratch (.sb3) room/stage screenshots,
  // or pure-Python GUI/Streamlit app preview into _spck_app_shots when the student folder has no existing product images yet.
  // Skip app/game screenshot auto-render for Robotics classes.
  if (!isRoboticsTrack && !options?.skipSyncAutoRender && validImages.length === 0) {
    const uiRelList = findProjectUiFiles(safeFolderPath);
    if (uiRelList.length > 0) {
      try {
        const autoOutDir = assertPathAllowed(path.join(safeFolderPath, "_spck_app_shots"));
        const renderedUiShots = renderPyQtUiScreenshotsSync({
          studentDir: safeFolderPath,
          uiFiles: uiRelList,
          outDir: autoOutDir,
          maxShots: MAX_SPCK_SCREENSHOTS + 1,
        });
        for (const shot of renderedUiShots) {
          if (!shot?.filePath || !fs.existsSync(shot.filePath)) continue;
          const shotPath = assertPathAllowed(shot.filePath);
          const shotName = path.basename(shotPath);
          const shotExt = path.extname(shotName).toLowerCase();
          const buf = fs.readFileSync(shotPath);
          const mediaCheck = parseMediaBuffer(buf, shotName, shotExt);
          if (mediaCheck.success) {
            pushValidatedImage(shotName, shotPath, buf, shotExt);
          }
        }
      } catch {
        // Ignore auto-render errors during scan; teacher can still upload or capture manually
      }
    }
  }
  if (!isRoboticsTrack && !options?.skipSyncAutoRender && validImages.length === 0) {
    const allGameFiles = findProjectGameFiles(safeFolderPath);
    const validAttKeySet = new Set(validAttachments.map((p) => path.resolve(p).toLowerCase()));
    const isSafeValidatedGameSource = (rel: string): boolean => {
      try {
        const full = assertPathAllowed(path.join(safeFolderPath, rel));
        if (rel.toLowerCase().endsWith(".yyp")) {
          return hasUnpackedGameMakerProject;
        }
        const resolvedLower = path.resolve(full).toLowerCase();
        if (validAttKeySet.has(resolvedLower) || trimmedSourceArchiveKeys.has(resolvedLower)) {
          return true;
        }
        return validateSpckAttachmentFile(full).valid;
      } catch {
        return false;
      }
    };
    const yyzRelList = allGameFiles.yyzFiles.filter(isSafeValidatedGameSource);
    const sb3RelList = allGameFiles.sb3Files.filter(isSafeValidatedGameSource);
    if (yyzRelList.length > 0 || sb3RelList.length > 0) {
      try {
        const autoOutDir = assertPathAllowed(path.join(safeFolderPath, "_spck_app_shots"));
        const renderedShots = renderGameArchiveScreenshotsSync({
          studentDir: safeFolderPath,
          yyzFiles: yyzRelList,
          sb3Files: sb3RelList,
          outDir: autoOutDir,
          maxShots: MAX_SPCK_SCREENSHOTS + 1,
        });
        for (const shot of renderedShots) {
          if (!shot?.filePath || !fs.existsSync(shot.filePath)) continue;
          const shotPath = assertPathAllowed(shot.filePath);
          const shotName = path.basename(shotPath);
          const shotExt = path.extname(shotName).toLowerCase();
          const buf = fs.readFileSync(shotPath);
          const mediaCheck = parseMediaBuffer(buf, shotName, shotExt);
          if (mediaCheck.success) {
            pushValidatedImage(shotName, shotPath, buf, shotExt);
          }
        }
      } catch {
        // Ignore auto-render errors during scan; teacher can still upload or capture manually
      }
    }
  }

  // Classify Thumbnail (*) and Screenshots (max 10)
  // Priority:
  // 0. Owner-provided photos (`_spck_owner_uploads/thumb_*`, other owner uploads, or unreferenced root photos like `Demo.png`)
  // 1. Explicit thumbnail filename (thumb, bia, cover) — preferring 16:9 and non-reconstructed images
  // 2. Real product / teacher-uploaded / real app screenshot images — preferring 16:9 closest aspect ratio
  // 3. Reconstructed app screenshot (_spck_app_shots synthetic)
  // 4. Default MindX Logo fallback
  // V272-F06: YouTube presentation frames (Robotics) are NEVER Thumbnail candidates — they only go
  // into the gallery. Thumbnail falls back to Owner photos or the MindX logo.
  const youtubeFrameImages = validImages.filter((img) =>
    /[\\/]_spck_youtube_frames[\\/]/i.test(img.fullPath)
  );
  const thumbPoolImages = validImages.filter((img) => !youtubeFrameImages.includes(img));
  const capturedOrOwnerImages = thumbPoolImages.filter(
    (img) =>
      /[\\/](?:_spck_app_shots|_spck_owner_uploads)[\\/]/i.test(img.fullPath) &&
      !img.isReconstructedAppShot
  );
  const nonReconstructedImages = thumbPoolImages.filter((img) => !img.isReconstructedAppShot);
  const effectiveImages =
    capturedOrOwnerImages.length > 0
      ? capturedOrOwnerImages
      : nonReconstructedImages.length > 0
      ? nonReconstructedImages
      : thumbPoolImages;

  const sortBy16By9Preference = <
    T extends { is16By9: boolean; aspectDiffFrom16By9: number; fileName: string }
  >(
    list: T[]
  ): T[] => {
    return [...list].sort((a, b) => {
      if (a.is16By9 !== b.is16By9) return a.is16By9 ? -1 : 1;
      if (Math.abs(a.aspectDiffFrom16By9 - b.aspectDiffFrom16By9) > 0.05) {
        return a.aspectDiffFrom16By9 - b.aspectDiffFrom16By9;
      }
      return a.fileName.localeCompare(b.fileName, "en");
    });
  };

  let thumbnailPath = "";
  let thumbnailSource: SpckPackageThumbnailSource = "AUTO_IMAGE";
  let screenshotCandidates: string[] = [];

  // OWNER PRIORITY RULE (v2.7.2): photos provided by the Owner always win the Thumbnail slot:
  //   (a) `_spck_owner_uploads/thumb_*` → (b) other `_spck_owner_uploads/*` →
  //   (c) photos placed directly in the student's root folder that are NOT used by the student's code
  //       (e.g. `Demo.png`, presentation photo, cover image).
  // Auto-captured App/Web screenshots are then placed in the bottom gallery.
  const samePath = (a: string, b: string) =>
    path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
  const ownerUploadImages = validImages.filter((img) =>
    /[\\/]_spck_owner_uploads[\\/]/i.test(img.fullPath)
  );
  const ownerRootImages = ownerRootPhotoPaths
    .map((p) => validImages.find((img) => samePath(img.fullPath, p)))
    .filter((img): img is (typeof validImages)[number] => Boolean(img));
  const ownerUploadsDirPath = path.join(safeFolderPath, "_spck_owner_uploads");
  const activeGdriveThumbName = fs.existsSync(ownerUploadsDirPath)
    ? readActiveGdriveThumbNameFromOwnerDir(ownerUploadsDirPath)
    : null;
  const activeGdriveThumbImg = activeGdriveThumbName
    ? ownerUploadImages.find(
        (img) => img.fileName.toLowerCase() === activeGdriveThumbName.toLowerCase()
      )
    : undefined;
  const explicitOwnerUploadThumb = ownerUploadImages.find((img) =>
    /^thumb_/i.test(img.fileName)
  );
  const chosenOwnerThumb =
    activeGdriveThumbImg || explicitOwnerUploadThumb || ownerUploadImages[0] || ownerRootImages[0];

  const explicitThumbCandidates = sortBy16By9Preference(
    effectiveImages.filter((img) => img.isThumbCandidate)
  );
  const explicitThumb = explicitThumbCandidates[0];
  const studentDisplayTarget = (preferredStudentName || folderName || "").trim();
  const isStudentPortraitFilename = (fileName: string): boolean => {
    const stem = path.parse(fileName).name;
    const normStem = stripVietnameseDiacritics(stem).toLowerCase().trim();
    if (!normStem) return false;
    if (
      /^(?:avatar|chan[\s_-]*dung|anh[\s_-]*(?:hv|hoc[\s_-]*vien)|portrait)(?:$|[\s_-])/i.test(
        normStem
      )
    ) {
      return true;
    }
    if (studentDisplayTarget) {
      const sim = calculateNameSimilarity(stem, studentDisplayTarget);
      if (sim >= 0.8) return true;
    }
    return false;
  };
  function isOwnerThumbPortrait(fn: string): boolean {
    return Boolean(
      activeGdriveThumbName && fn.toLowerCase() === activeGdriveThumbName.toLowerCase()
    );
  }
  const isOwnerThumbFile = (fn: string): boolean =>
    isOwnerThumbPortrait(fn) ||
    /^thumb_/i.test(fn) ||
    isStudentPortraitFilename(fn) ||
    !/^owner_/i.test(fn);

  const roboticsPortraitImg = isRoboticsTrack
    ? ownerUploadImages.find((img) => isOwnerThumbPortrait(img.fileName)) ||
      activeGdriveThumbImg ||
      explicitOwnerUploadThumb ||
      ownerUploadImages.find((img) => isOwnerThumbFile(img.fileName)) ||
      thumbPoolImages.find((img) => isStudentPortraitFilename(img.fileName)) ||
      explicitThumb
    : undefined;

  if (isRoboticsTrack) {
    // Robotics rule (1A): Student portrait/owner thumb goes strictly to Thumbnail * (fallback: MindX logo),
    // remaining photos (including teacher-uploaded `_spck_owner_uploads/owner_*` robot photos) go to gallery
    // (0 robot photos is 100% valid, NEVER duplicate portrait into gallery).
    const defaultMindxLogoPath = path.resolve(
      process.cwd(),
      "data",
      "config",
      "default-spck-thumbnail.png"
    );
    if (roboticsPortraitImg) {
      thumbnailPath = roboticsPortraitImg.fullPath;
      thumbnailSource = ownerUploadImages.includes(roboticsPortraitImg)
        ? "OWNER_UPLOAD"
        : "OWNER_ROOT_PHOTO";
    } else {
      if (fs.existsSync(defaultMindxLogoPath)) {
        thumbnailPath = defaultMindxLogoPath;
      }
      thumbnailSource = "DEFAULT_LOGO";
    }
    const ownerGalleryRobotUploads = ownerUploadImages.filter(
      (img) => !isOwnerThumbFile(img.fileName)
    );
    const orderedRobotShots: string[] = [];
    for (const img of [...ownerGalleryRobotUploads, ...ownerRootImages, ...thumbPoolImages]) {
      if (roboticsPortraitImg && samePath(img.fullPath, roboticsPortraitImg.fullPath)) continue;
      if (
        isOwnerThumbFile(img.fileName) &&
        /[\\/]_spck_owner_uploads[\\/]/i.test(img.fullPath)
      ) {
        continue;
      }
      if (orderedRobotShots.some((p) => samePath(p, img.fullPath))) continue;
      orderedRobotShots.push(img.fullPath);
    }
    screenshotCandidates = orderedRobotShots;
  } else if (chosenOwnerThumb) {
    thumbnailPath = chosenOwnerThumb.fullPath;
    thumbnailSource = ownerUploadImages.includes(chosenOwnerThumb)
      ? "OWNER_UPLOAD"
      : "OWNER_ROOT_PHOTO";
    const ownerFirst = [...ownerUploadImages, ...ownerRootImages];
    const capturedShots = validImages.filter(
      (img) =>
        /[\\/]_spck_app_shots[\\/]/i.test(img.fullPath) && !img.isReconstructedAppShot
    );
    const restPool =
      capturedShots.length > 0 || ownerUploadImages.length > 0 ? capturedShots : validImages;
    const ordered: string[] = [];
    for (const img of [...ownerFirst, ...restPool]) {
      if (samePath(img.fullPath, chosenOwnerThumb.fullPath)) continue;
      if (ordered.some((p) => samePath(p, img.fullPath))) continue;
      ordered.push(img.fullPath);
    }
    screenshotCandidates =
      ordered.length > 0 || youtubeFrameImages.length > 0
        ? ordered
        : [chosenOwnerThumb.fullPath];
  } else if (options?.preferDefaultLogoWhenNoOwnerPhoto) {
    const defaultMindxLogoPath = path.resolve(
      process.cwd(),
      "data",
      "config",
      "default-spck-thumbnail.png"
    );
    if (fs.existsSync(defaultMindxLogoPath)) {
      thumbnailPath = defaultMindxLogoPath;
    }
    thumbnailSource = "DEFAULT_LOGO";
    const poolForGallery = sortBy16By9Preference(
      capturedOrOwnerImages.length > 0 ? effectiveImages : validImages
    );
    screenshotCandidates = poolForGallery.map((img) => img.fullPath);
    if (screenshotCandidates.length === 0) {
      warnings.push(
        "Chưa có ảnh sản phẩm trong thư mục (đã tự động lấy ảnh Logo MindX làm Thumbnail mặc định)."
      );
    }
  } else if (explicitThumb) {
    thumbnailPath = explicitThumb.fullPath;
    const poolForGallery =
      capturedOrOwnerImages.length > 0 ? effectiveImages : validImages;
    const otherImages = poolForGallery.filter(
      (img) => img.fullPath !== explicitThumb.fullPath
    );
    screenshotCandidates =
      otherImages.length > 0
        ? otherImages.map((img) => img.fullPath)
        : [explicitThumb.fullPath];
  } else if (effectiveImages.length > 0) {
    const preferredOrder = sortBy16By9Preference(effectiveImages);
    const chosenThumb = preferredOrder[0];
    thumbnailPath = chosenThumb.fullPath;
    const poolForGallery =
      capturedOrOwnerImages.length > 0 ? effectiveImages : validImages;
    const restImages = poolForGallery
      .filter((img) => img.fullPath !== chosenThumb.fullPath)
      .map((img) => img.fullPath);
    screenshotCandidates =
      restImages.length > 0 ? restImages : [chosenThumb.fullPath];
  } else {
    const defaultMindxLogoPath = path.resolve(
      process.cwd(),
      "data",
      "config",
      "default-spck-thumbnail.png"
    );
    if (fs.existsSync(defaultMindxLogoPath)) {
      thumbnailPath = defaultMindxLogoPath;
    }
    thumbnailSource = "DEFAULT_LOGO";
    warnings.push(
      "Chưa có ảnh sản phẩm trong thư mục (đã tự động lấy ảnh Logo MindX làm Thumbnail mặc định)."
    );
  }

  // YouTube presentation frames always stay in the gallery (never as Thumbnail)
  for (const frame of youtubeFrameImages) {
    if (samePath(frame.fullPath, thumbnailPath)) continue;
    if (screenshotCandidates.some((p) => samePath(p, frame.fullPath))) continue;
    screenshotCandidates.push(frame.fullPath);
  }
  // Bot-generated supplementary screenshots (`_spck_app_shots` and `_spck_youtube_frames`) only fill
  // remaining gallery slots up to MAX_SPCK_SCREENSHOTS (10), while Owner/user photos are never silently sliced.
  if (screenshotCandidates.length > MAX_SPCK_SCREENSHOTS) {
    const isBotGeneratedShot = (p: string) =>
      /[\\/](?:_spck_app_shots|_spck_youtube_frames)[\\/]/i.test(p);
    const nonBotShots = screenshotCandidates.filter((p) => !isBotGeneratedShot(p));
    const botShots = screenshotCandidates.filter((p) => isBotGeneratedShot(p));
    if (botShots.length > 0) {
      const remainingSlots = Math.max(0, MAX_SPCK_SCREENSHOTS - nonBotShots.length);
      screenshotCandidates = [...nonBotShots, ...botShots.slice(0, remainingSlots)];
    }
  }
  const skipSyncNorm = Boolean(options?.skipSyncImageNormalize);
  if (thumbnailPath && path.extname(thumbnailPath).toLowerCase() === ".webp") {
    thumbnailPath = transcodeWebpOwnerPhotoToPngSync(thumbnailPath, safeFolderPath, skipSyncNorm);
  }
  const transcodedCandidates: string[] = [];
  for (const cand of screenshotCandidates) {
    const resolvedCand =
      path.extname(cand).toLowerCase() === ".webp"
        ? transcodeWebpOwnerPhotoToPngSync(cand, safeFolderPath, skipSyncNorm)
        : cand;
    if (!transcodedCandidates.some((p) => samePath(p, resolvedCand))) {
      transcodedCandidates.push(resolvedCand);
    }
  }
  screenshotCandidates = transcodedCandidates;

  const ownerPhotos = [...ownerUploadImages, ...ownerRootImages].map((img) =>
    path.extname(img.fullPath).toLowerCase() === ".webp"
      ? transcodeWebpOwnerPhotoToPngSync(img.fullPath, safeFolderPath, skipSyncNorm)
      : img.fullPath
  );

  if (screenshotCandidates.length > MAX_SPCK_SCREENSHOTS) {
    warnings.push(
      `Thư mục có ${screenshotCandidates.length} ảnh, vượt giới hạn ${MAX_SPCK_SCREENSHOTS} ảnh của LMS. Đã giữ lại ${MAX_SPCK_SCREENSHOTS} ảnh đầu tiên.`
    );
  }
  const screenshots = screenshotCandidates.slice(0, MAX_SPCK_SCREENSHOTS);

  if (validAttachments.length > MAX_SPCK_ATTACHMENTS) {
    warnings.push(
      `Thư mục có ${validAttachments.length} tài liệu đính kèm, vượt giới hạn ${MAX_SPCK_ATTACHMENTS} file của LMS. Đã giữ lại ${MAX_SPCK_ATTACHMENTS} file đầu tiên.`
    );
  }
  const attachments = validAttachments.slice(0, MAX_SPCK_ATTACHMENTS);

  const displayName = (preferredStudentName || folderName).trim();
  const hasRealLinksTitle =
    Boolean(customTitleFromLinks) &&
    !isWeakOrJunkSpckTopic(customTitleFromLinks || "", displayName, options?.classId);
  const rawProjectTitle = hasRealLinksTitle
    ? sanitizeSpckTitle(customTitleFromLinks!, displayName)
    : buildAutoSuggestedSpckBaseTitle(safeFolderPath, displayName, options?.classId);
  const projectTitle = rawProjectTitle;
  const thumbnailInspection = inspectSpckThumbnail(thumbnailPath);

  return {
    folderName,
    folderPath: safeFolderPath,
    projectTitle,
    rawProjectTitle,
    thumbnailPath,
    thumbnailInspection,
    thumbnailSource,
    ownerPhotos,
    screenshots,
    attachments,
    youtubeUrls,
    relatedLinks,
    allScreenshots: screenshotCandidates,
    allAttachments: validAttachments,
    allYoutubeUrls,
    allRelatedLinks,
    warnings,
  };
}

/**
 * Infers a candidate student from high-signal UI/code titles inside a folder when the
 * folder itself has a generic name (e.g., "bai thuyet tring" containing "MINH HYPERCAR CLUB").
 * Always requires manual teacher confirmation (`autoConfirmed: false`).
 */
function inferStudentFromFolderCodeHints(
  folderPath: string,
  unmatchedStudents: StudentCandidate[],
  allStudents: StudentCandidate[]
): StudentCandidate | null {
  if (unmatchedStudents.length === 0) return null;

  const titleHints: string[] = [];
  const inspectedFiles: string[] = [];

  const collectCodeFiles = (dir: string, depth: number) => {
    if (depth > 3 || inspectedFiles.length >= 25) return;
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (inspectedFiles.length >= 25) break;
      const name = entry.name;
      if (name.startsWith(".") || name.startsWith("_spck_")) continue;
      const fullPath = path.join(dir, name);
      if (entry.isDirectory()) {
        const lower = name.toLowerCase();
        if (lower === "node_modules" || lower === "__pycache__" || lower === "venv" || lower === ".venv") {
          continue;
        }
        collectCodeFiles(fullPath, depth + 1);
      } else if (entry.isFile()) {
        const ext = path.extname(name).toLowerCase();
        if (ext === ".ui" || ext === ".py" || ext === ".html" || ext === ".htm") {
          inspectedFiles.push(fullPath);
        }
      }
    }
  };

  collectCodeFiles(folderPath, 0);
  if (inspectedFiles.length === 0) return null;

  for (const filePath of inspectedFiles) {
    let raw = "";
    try {
      raw = fs.readFileSync(filePath, "utf-8").slice(0, 60000);
    } catch {
      continue;
    }
    const ext = path.extname(filePath).toLowerCase();
    if (ext === ".ui") {
      for (const m of raw.matchAll(/<class>\s*([^<]{2,80})\s*<\/class>/gi)) {
        const camelSplit = (m[1] || "").replace(/([a-z])([A-Z])/g, "$1 $2");
        titleHints.push(camelSplit);
      }
      for (const m of raw.matchAll(
        /<property\s+name="windowTitle">\s*<string[^>]*>([^<]{2,120})<\/string>/gi
      )) {
        titleHints.push(m[1] || "");
      }
      let textCount = 0;
      for (const m of raw.matchAll(
        /<property\s+name="text">\s*<string[^>]*>([^<]{2,90})<\/string>/gi
      )) {
        titleHints.push(m[1] || "");
        textCount++;
        if (textCount >= 4) break;
      }
    } else if (ext === ".py") {
      for (const m of raw.matchAll(/setWindowTitle\s*\(\s*["']([^"']{2,120})["']\s*\)/gi)) {
        titleHints.push(m[1] || "");
      }
      const headLines = raw.split(/\r?\n/).slice(0, 10);
      for (const line of headLines) {
        if (/^\s*#/.test(line)) {
          titleHints.push(line.replace(/^\s*#+/, ""));
        }
      }
    } else if (ext === ".html" || ext === ".htm") {
      for (const m of raw.matchAll(/<(?:title|h1)\b[^>]*>([^<]{2,120})<\/(?:title|h1)>/gi)) {
        titleHints.push(m[1] || "");
      }
    }
  }

  const normalizedHints = titleHints
    .map((h) => normalizeVietnameseName(h))
    .filter((h) => h.length >= 2);
  if (normalizedHints.length === 0) return null;

  // 1. Check multi-token full name or (middle + given) suffix match among unmatched students
  const phraseMatches = unmatchedStudents.filter((stu) => {
    const stuNorm = normalizeVietnameseName(stu.fullName);
    const stuTokens = stuNorm.split(" ").filter(Boolean);
    if (stuTokens.length < 2) return false;
    const lastTwo = stuTokens.slice(-2).join(" ");
    return normalizedHints.some(
      (hint) =>
        ` ${hint} `.includes(` ${stuNorm} `) ||
        (lastTwo.length >= 5 && ` ${hint} `.includes(` ${lastTwo} `))
    );
  });
  if (phraseMatches.length === 1) {
    return phraseMatches[0];
  }

  // 2. Check unique given-name token in class appearing in window/class/heading titles
  const classGivenNameCounts = new Map<string, number>();
  for (const stu of allStudents) {
    const tokens = normalizeVietnameseName(stu.fullName).split(" ").filter(Boolean);
    const given = tokens[tokens.length - 1] || "";
    if (given.length >= 2) {
      classGivenNameCounts.set(given, (classGivenNameCounts.get(given) || 0) + 1);
    }
  }

  const hintTokenSet = new Set<string>();
  for (const hint of normalizedHints) {
    for (const tok of hint.split(" ")) {
      if (tok.length >= 2) hintTokenSet.add(tok);
    }
  }

  const givenMatches = unmatchedStudents.filter((stu) => {
    const tokens = normalizeVietnameseName(stu.fullName).split(" ").filter(Boolean);
    const given = tokens[tokens.length - 1] || "";
    if (given.length < 2) return false;
    if ((classGivenNameCounts.get(given) || 0) !== 1) return false;
    return hintTokenSet.has(given);
  });

  if (givenMatches.length === 1) {
    return givenMatches[0];
  }

  return null;
}

function isSampleOrTemplateFolderName(folderName: string): boolean {
  const ascii = stripVietnameseDiacritics(folderName).toLowerCase();
  return /(?:^|[^a-z0-9])(?:samples?|templates?|bai[\s_-]*mau|bo[\s_-]*khung|code[\s_-]*mau)(?:$|[^a-z0-9])/i.test(
    ascii
  );
}

const NON_STUDENT_SUBFOLDER_NAMES = new Set([
  "node_modules",
  "__pycache__",
  "venv",
  ".venv",
  "build",
  "dist",
  "img",
  "imgs",
  "image",
  "images",
  "icon",
  "icons",
  "assets",
  "asset",
  "static",
  "public",
  "css",
  "js",
  "style",
  "styles",
  "scripts",
  "script",
  "src",
  "gui",
  "ui",
  "data",
  "db",
  "fonts",
  "font",
  "audio",
  "sound",
  "sounds",
  "media",
  "sprites",
  "objects",
  "rooms",
  "options",
]);

function inferStudentFromSingleNestedChildFolder(
  folderPath: string,
  unmatchedStudents: StudentCandidate[]
): { student: StudentCandidate; childFolderName: string; score: number } | null {
  if (unmatchedStudents.length === 0) return null;
  let entries: fs.Dirent[] = [];
  try {
    entries = fs.readdirSync(folderPath, { withFileTypes: true });
  } catch {
    return null;
  }
  const childDirs = entries.filter((e) => {
    if (!e.isDirectory() || e.name.startsWith(".")) return false;
    const lower = e.name.toLowerCase();
    if (lower.startsWith("_spck_") || NON_STUDENT_SUBFOLDER_NAMES.has(lower)) return false;
    if (isSampleOrTemplateFolderName(e.name)) return false;
    return true;
  });
  if (childDirs.length !== 1) return null;
  const childName = childDirs[0].name;
  const scored = unmatchedStudents
    .map((stu) => ({
      student: stu,
      score: calculateNameSimilarity(childName, stu.fullName),
    }))
    .filter((item) => item.score >= 0.7)
    .sort((a, b) => b.score - a.score);
  if (
    scored.length >= 1 &&
    (scored.length === 1 || scored[0].score - scored[1].score >= 0.05)
  ) {
    return {
      student: scored[0].student,
      childFolderName: childName,
      score: scored[0].score,
    };
  }
  return null;
}

/**
 * Scans the entire class SPCK root directory, matches each student subfolder against LMS student records,
 * and returns a structured list ready for the Mapping Table and SQLite persistence.
 */
export function scanClassSpckDirectory(
  classId: string,
  rootFolderPath: string,
  students: StudentCandidate[],
  options?: {
    skipSyncAutoRender?: boolean;
    skipSyncImageNormalize?: boolean;
    preferDefaultLogoWhenNoOwnerPhoto?: boolean;
  }
): ScanClassSpckDirectoryResult {
  const normalizedClassId = (classId || "").trim().toUpperCase();
  if (!normalizedClassId) {
    throw new Error("[SpckScanner] Thiếu mã lớp (classId).");
  }

  const safeRootPath = assertPathAllowed(rootFolderPath);
  if (!fs.existsSync(safeRootPath)) {
    throw new Error(`[SpckScanner] Thư mục gốc SPCK không tồn tại: '${rootFolderPath}'`);
  }

  const rootStat = fs.lstatSync(safeRootPath);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error(`[SpckScanner] Đường dẫn '${rootFolderPath}' không phải là thư mục hợp lệ.`);
  }

  const dirEntries = fs
    .readdirSync(safeRootPath, { withFileTypes: true })
    .filter((entry) => !entry.name.startsWith("."))
    .sort((a, b) => a.name.localeCompare(b.name, "en"));

  const subfolders: Array<{ folderName: string; folderPath: string }> = [];
  for (const entry of dirEntries) {
    const childPath = assertPathAllowed(path.join(safeRootPath, entry.name));
    try {
      const st = fs.lstatSync(childPath);
      if (!st.isSymbolicLink() && st.isDirectory()) {
        subfolders.push({
          folderName: entry.name,
          folderPath: childPath,
        });
      }
    } catch {
      // Ignore unreadable entries
    }
  }

  const studentMap = new Map(students.map((s) => [s.studentId, s]));
  const existingClassRecords = spckUploadRepo.findByClass(normalizedClassId);
  const confirmedOwnerByFolder = new Map<string, string>();
  const confirmedFolderByStudent = new Map<string, string>();
  const detachedStudents = new Set<string>();

  for (const rec of existingClassRecords) {
    const normFolder = normalizeSpckFolderKey(rec.localFolderPath);
    let existingDirStillExists = false;
    if (rec.localFolderPath) {
      try {
        existingDirStillExists =
          fs.existsSync(rec.localFolderPath) &&
          fs.statSync(rec.localFolderPath).isDirectory();
      } catch {
        existingDirStillExists = false;
      }
    }
    if (
      Number(rec.isConfirmedByTeacher) === 1 &&
      normFolder &&
      existingDirStillExists &&
      rec.studentId
    ) {
      confirmedOwnerByFolder.set(normFolder, rec.studentId);
      confirmedFolderByStudent.set(rec.studentId, normFolder);
    } else if (!normFolder && Number(rec.isConfirmedByTeacher) === 0 && rec.studentId) {
      detachedStudents.add(rec.studentId);
    }
  }

  const rawMatchResults = matchFoldersToStudents(subfolders, students);
  const preliminaryResults: FolderStudentMatchResult[] = rawMatchResults.map((rawMatch) => {
    const normFolder = normalizeSpckFolderKey(rawMatch.folderPath);
    const confirmedOwnerId = confirmedOwnerByFolder.get(normFolder);
    if (confirmedOwnerId && studentMap.has(confirmedOwnerId)) {
      const ownerStu = studentMap.get(confirmedOwnerId)!;
      return {
        ...rawMatch,
        suggestedStudentId: ownerStu.studentId,
        suggestedStudentName: ownerStu.fullName,
        matchScore: 1.0,
        autoConfirmed: true,
        requiresManualConfirmation: false,
        hasFolderCollision: false,
        warningReasons: [],
      };
    }

    if (rawMatch.suggestedStudentId) {
      const suggestedId = rawMatch.suggestedStudentId;
      const existingConfirmedFolder = confirmedFolderByStudent.get(suggestedId);
      if (
        (existingConfirmedFolder && existingConfirmedFolder !== normFolder) ||
        detachedStudents.has(suggestedId)
      ) {
        return {
          ...rawMatch,
          autoConfirmed: false,
          requiresManualConfirmation: true,
          hasFolderCollision: true,
        };
      }
    }

    return rawMatch;
  });

  const claimedStudentIds = new Set<string>();
  for (const m of preliminaryResults) {
    if (m.suggestedStudentId) claimedStudentIds.add(m.suggestedStudentId);
  }
  for (const confirmedId of confirmedFolderByStudent.keys()) {
    claimedStudentIds.add(confirmedId);
  }

  const afterCodeHintResults: FolderStudentMatchResult[] = preliminaryResults.map((match) => {
    if (match.suggestedStudentId || isSampleOrTemplateFolderName(match.folderName)) {
      return match;
    }
    const unmatchedCandidates = students.filter(
      (s) => !claimedStudentIds.has(s.studentId) && !detachedStudents.has(s.studentId)
    );
    const nestedChildMatch = inferStudentFromSingleNestedChildFolder(
      match.folderPath,
      unmatchedCandidates
    );
    if (nestedChildMatch) {
      claimedStudentIds.add(nestedChildMatch.student.studentId);
      return {
        ...match,
        suggestedStudentId: nestedChildMatch.student.studentId,
        suggestedStudentName: nestedChildMatch.student.fullName,
        matchScore: nestedChildMatch.score,
        autoConfirmed: false,
        requiresManualConfirmation: true,
        warningReasons: [
          `Gợi ý học viên từ tên thư mục con bên trong ('${nestedChildMatch.childFolderName}')`,
        ],
      };
    }

    const inferredStu = inferStudentFromFolderCodeHints(
      match.folderPath,
      unmatchedCandidates,
      students
    );
    if (!inferredStu) return match;

    claimedStudentIds.add(inferredStu.studentId);
    return {
      ...match,
      suggestedStudentId: inferredStu.studentId,
      suggestedStudentName: inferredStu.fullName,
      matchScore: 0.68,
      autoConfirmed: false,
      requiresManualConfirmation: true,
      warningReasons: [
        "Gợi ý học viên từ tiêu đề giao diện bên trong dự án (tên thư mục chung chung)",
      ],
    };
  });

  const remainingUnmatchedFolders = afterCodeHintResults.filter(
    (m) => !m.suggestedStudentId && !isSampleOrTemplateFolderName(m.folderName)
  );
  const remainingUnmatchedStudents = students.filter(
    (s) => !claimedStudentIds.has(s.studentId) && !detachedStudents.has(s.studentId)
  );
  const matchResults: FolderStudentMatchResult[] =
    remainingUnmatchedFolders.length === 1 &&
    remainingUnmatchedStudents.length === 1 &&
    Boolean(extractFolderNameVariants(remainingUnmatchedFolders[0].folderName).isGenericOnly)
      ? afterCodeHintResults.map((match) => {
          if (match.suggestedStudentId || isSampleOrTemplateFolderName(match.folderName)) {
            return match;
          }
          const lastStu = remainingUnmatchedStudents[0];
          return {
            ...match,
            suggestedStudentId: lastStu.studentId,
            suggestedStudentName: lastStu.fullName,
            matchScore: 0.6,
            autoConfirmed: false,
            requiresManualConfirmation: true,
            warningReasons: [
              "Gợi ý học viên còn lại duy nhất trong lớp (tên thư mục chung chung, cần giáo viên xác nhận)",
            ],
          };
        })
      : afterCodeHintResults;

  const isClassRobotics = isRoboticsClassCode(normalizedClassId);
  const items: ScannedClassSpckItem[] = matchResults.map((match) => {
    const matchedStudent = match.suggestedStudentId
      ? studentMap.get(match.suggestedStudentId)
      : undefined;
    const packageData = scanStudentSpckFolder(
      match.folderPath,
      matchedStudent?.fullName || match.folderName,
      {
        ...options,
        classId: normalizedClassId,
        isRobotics: isClassRobotics,
      }
    );
    return {
      folderName: match.folderName,
      folderPath: match.folderPath,
      match,
      packageData,
    };
  });

  return {
    classId: normalizedClassId,
    rootFolderPath: safeRootPath,
    scannedAt: new Date().toISOString(),
    totalFolders: items.length,
    items,
  };
}

async function normalizeStudentAppShotsFolderAsync(safeFolderPath: string): Promise<void> {
  if (taskQueue.getStatus().isStopped) return;
  try {
    const appShotsDir = assertPathAllowed(path.join(safeFolderPath, "_spck_app_shots"));
    if (!fs.existsSync(appShotsDir)) return;
    const dirStat = fs.lstatSync(appShotsDir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return;

    const rawSubEntries = fs
      .readdirSync(appShotsDir, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name, "en"));
    const bySlotKey = new Map<string, { entry: fs.Dirent; mtimeMs: number }>();
    for (const se of rawSubEntries) {
      if (se.name.startsWith(".")) continue;
      const slotMatch = se.name.match(/^(app_\d+_.*?)_[0-9a-f]{6}(?:_[a-z0-9]{4,10})?\.png$/i);
      const slotKey = slotMatch ? slotMatch[1].toLowerCase() : se.name.toLowerCase();
      let mtimeMs = 0;
      try {
        mtimeMs = fs.statSync(path.join(appShotsDir, se.name)).mtimeMs;
      } catch {
        mtimeMs = 0;
      }
      const prev = bySlotKey.get(slotKey);
      if (
        !prev ||
        mtimeMs > prev.mtimeMs ||
        (mtimeMs === prev.mtimeMs && se.name > prev.entry.name)
      ) {
        bySlotKey.set(slotKey, { entry: se, mtimeMs });
      }
    }

    const subEntries = Array.from(bySlotKey.values())
      .map((v) => v.entry)
      .sort((a, b) => a.name.localeCompare(b.name, "en"));

    const non16x9ShotJobs: Array<{ path: string; ext: string; buffer: Buffer }> = [];
    for (const subEntry of subEntries) {
      if (subEntry.name.startsWith(".")) continue;
      const subPath = assertPathAllowed(path.join(appShotsDir, subEntry.name));
      const subStat = fs.lstatSync(subPath);
      if (subStat.isSymbolicLink() || !subStat.isFile()) continue;
      const subExt = path.extname(subEntry.name).toLowerCase();
      if (!ALLOWED_IMAGE_EXTENSIONS.has(subExt)) continue;
      try {
        const buf = fs.readFileSync(subPath);
        const dims = extractImageDimensionsFromBuffer(buf, subExt);
        if (
          dims &&
          dims.width > 0 &&
          dims.height > 0 &&
          Math.abs(dims.width / dims.height - 16 / 9) > 0.05
        ) {
          non16x9ShotJobs.push({ path: subPath, ext: subExt, buffer: buf });
        }
      } catch {}
    }

    if (non16x9ShotJobs.length === 0 || taskQueue.getStatus().isStopped) {
      return;
    }

    const normBufs = await normalizeImagesToLms16x9(
      non16x9ShotJobs.map((j) => ({ buffer: j.buffer, fit: "contain" }))
    );

    for (let i = 0; i < non16x9ShotJobs.length; i++) {
      const nb = normBufs[i];
      const job = non16x9ShotJobs[i];
      if (!nb || nb.length === 0) continue;
      try {
        if (fs.lstatSync(job.path, { throwIfNoEntry: false })?.isSymbolicLink()) continue;
        const targetPngPath =
          job.ext === ".png"
            ? job.path
            : assertPathAllowed(
                path.join(appShotsDir, `${path.basename(job.path, job.ext)}.png`)
              );
        if (fs.lstatSync(targetPngPath, { throwIfNoEntry: false })?.isSymbolicLink()) {
          continue;
        }
        const tmpPngPath = `${targetPngPath}.tmp`;
        if (fs.lstatSync(tmpPngPath, { throwIfNoEntry: false })) {
          fs.unlinkSync(tmpPngPath);
        }
        fs.writeFileSync(tmpPngPath, nb);
        fs.renameSync(tmpPngPath, targetPngPath);
        if (job.ext !== ".png" && targetPngPath !== job.path) {
          fs.unlinkSync(job.path);
        }
      } catch {}
    }
  } catch {
    // Ignore non-fatal normalization errors during async scan
  }
}

/**
 * Non-blocking async variant of `scanStudentSpckFolder`: performs fast filesystem validation
 * without blocking the Node.js Event Loop on Python subprocess rendering (`renderPyQtUiScreenshotsAsync`,
 * `renderGameArchiveScreenshotsAsync`, or legacy `_spck_app_shots` JPEG normalization), supporting
 * timeout and Emergency Stop.
 */
export async function scanStudentSpckFolderAsync(
  studentFolderPath: string,
  preferredStudentName?: string,
  options?: {
    classId?: string;
    isRobotics?: boolean;
    preferDefaultLogoWhenNoOwnerPhoto?: boolean;
    /** Explicit opt-in for executing Streamlit `app.py` during teacher scans (kept false on Student Portal uploads). */
    allowStreamlitAutoRender?: boolean;
  }
): Promise<StudentSpckPackage> {
  const safeFolderPath = assertPathAllowed(studentFolderPath);
  await normalizeStudentAppShotsFolderAsync(safeFolderPath);
  await ensureWebpOwnerPhotosTranscodedAsync(safeFolderPath);

  const initial = scanStudentSpckFolder(safeFolderPath, preferredStudentName, {
    classId: options?.classId,
    isRobotics: options?.isRobotics,
    skipSyncAutoRender: true,
    skipSyncImageNormalize: true,
    preferDefaultLogoWhenNoOwnerPhoto: options?.preferDefaultLogoWhenNoOwnerPhoto,
  });

  const isRoboticsTrack =
    Boolean(options?.isRobotics) ||
    (Boolean(options?.classId) && isRoboticsClassCode(options!.classId!));

  const hasExistingRealOrRenderedShots =
    isRoboticsTrack ||
    (initial.allScreenshots?.length ?? initial.screenshots.length) > 0 ||
    (Boolean(initial.thumbnailPath) &&
      path.resolve(initial.thumbnailPath) !== path.resolve(DEFAULT_SPCK_THUMBNAIL_PATH));

  if (hasExistingRealOrRenderedShots || taskQueue.getStatus().isStopped) {
    return initial;
  }

  let renderedAny = false;
  const uiRelList = findProjectUiFiles(safeFolderPath);
  if (uiRelList.length > 0 && !taskQueue.getStatus().isStopped) {
    try {
      const autoOutDir = assertPathAllowed(path.join(safeFolderPath, "_spck_app_shots"));
      const renderedUiShots = await renderPyQtUiScreenshotsAsync({
        studentDir: safeFolderPath,
        uiFiles: uiRelList,
        outDir: autoOutDir,
        maxShots: MAX_SPCK_SCREENSHOTS + 1,
      });
      if (renderedUiShots.some((s) => Boolean(s?.filePath) && fs.existsSync(s.filePath))) {
        renderedAny = true;
      }
    } catch {
      // Ignore auto-render errors during scan; teacher can still upload or capture manually
    }
  }

  if (!renderedAny && !taskQueue.getStatus().isStopped) {
    const allGameFiles = findProjectGameFiles(safeFolderPath);
    const validAttKeySet = new Set(
      (initial.allAttachments || initial.attachments).map((p) => path.resolve(p).toLowerCase())
    );
    const hasTrimmedLmsArchive = (initial.allAttachments || initial.attachments).some((p) =>
      /[\\/]spck_lms_trim_[^\\/]+\.zip$/i.test(p)
    );
    let hasUnpackedYyp = false;
    try {
      const topEntries = fs.readdirSync(safeFolderPath, { withFileTypes: true });
      hasUnpackedYyp = topEntries.some(
        (d) => d.isFile() && d.name.toLowerCase().endsWith(".yyp")
      );
    } catch {}

    const isSafeValidatedGameSource = (rel: string): boolean => {
      try {
        const full = assertPathAllowed(path.join(safeFolderPath, rel));
        if (rel.toLowerCase().endsWith(".yyp")) {
          return hasUnpackedYyp;
        }
        if (validAttKeySet.has(path.resolve(full).toLowerCase())) {
          return true;
        }
        if (rel.toLowerCase().endsWith(".yyz") && hasTrimmedLmsArchive) {
          return true;
        }
        return validateSpckAttachmentFile(full).valid;
      } catch {
        return false;
      }
    };

    const yyzRelList = allGameFiles.yyzFiles.filter(isSafeValidatedGameSource);
    const sb3RelList = allGameFiles.sb3Files.filter(isSafeValidatedGameSource);
    if (yyzRelList.length > 0 || sb3RelList.length > 0) {
      try {
        const autoOutDir = assertPathAllowed(path.join(safeFolderPath, "_spck_app_shots"));
        const renderedGameShots = await renderGameArchiveScreenshotsAsync({
          studentDir: safeFolderPath,
          yyzFiles: yyzRelList,
          sb3Files: sb3RelList,
          outDir: autoOutDir,
          maxShots: MAX_SPCK_SCREENSHOTS + 1,
        });
        if (renderedGameShots.some((s) => Boolean(s?.filePath) && fs.existsSync(s.filePath))) {
          renderedAny = true;
        }
      } catch {
        // Ignore auto-render errors during scan; teacher can still upload or capture manually
      }
    }
  }

  if (
    options?.allowStreamlitAutoRender === true &&
    !renderedAny &&
    findProjectHtmlFiles(safeFolderPath).length === 0 &&
    !taskQueue.getStatus().isStopped
  ) {
    const streamlitFiles = findProjectStreamlitFiles(safeFolderPath);
    if (streamlitFiles.length > 0) {
      try {
        const autoOutDir = assertPathAllowed(path.join(safeFolderPath, "_spck_app_shots"));
        const renderedStreamlitShots = await captureStreamlitAppScreenshotsAsync({
          studentDir: safeFolderPath,
          streamlitFiles,
          outDir: autoOutDir,
          maxShots: 4,
        });
        if (
          renderedStreamlitShots.items.some(
            (s) => Boolean(s?.filePath) && fs.existsSync(s.filePath)
          )
        ) {
          renderedAny = true;
        }
      } catch {
        // Ignore auto-render errors during scan; teacher can still upload or capture manually
      }
    }
  }

  if (!renderedAny) {
    return initial;
  }

  // Clear stale empty/outdated `_spck_app_shots/.active_shots.json` so newly auto-rendered PNGs are discovered cleanly.
  try {
    const manifestPath = assertPathAllowed(
      path.join(safeFolderPath, "_spck_app_shots", ".active_shots.json")
    );
    const lst = fs.lstatSync(manifestPath, { throwIfNoEntry: false });
    if (lst && !lst.isSymbolicLink() && lst.isFile()) {
      fs.unlinkSync(manifestPath);
    }
  } catch {
    // ignore stale manifest cleanup failure
  }

  await normalizeStudentAppShotsFolderAsync(safeFolderPath);
  return scanStudentSpckFolder(safeFolderPath, preferredStudentName, {
    skipSyncAutoRender: true,
    skipSyncImageNormalize: true,
    preferDefaultLogoWhenNoOwnerPhoto: options?.preferDefaultLogoWhenNoOwnerPhoto,
  });
}

/**
 * Non-blocking async variant of `scanClassSpckDirectory` used by API routes so PyQt/GameMaker
 * screenshot rendering and legacy `_spck_app_shots` JPEG normalization never block the Node.js Event Loop.
 */
export async function scanClassSpckDirectoryAsync(
  classId: string,
  rootFolderPath: string,
  students: StudentCandidate[],
  options?: { preferDefaultLogoWhenNoOwnerPhoto?: boolean }
): Promise<ScanClassSpckDirectoryResult> {
  const safeRootPath = assertPathAllowed(rootFolderPath);
  if (fs.existsSync(safeRootPath)) {
    try {
      const rootStat = fs.lstatSync(safeRootPath);
      if (!rootStat.isSymbolicLink() && rootStat.isDirectory()) {
        const subDirs = fs
          .readdirSync(safeRootPath, { withFileTypes: true })
          .filter((d) => {
            if (d.name.startsWith(".")) return false;
            const lower = d.name.toLowerCase();
            if (lower.startsWith("_spck_") || NON_STUDENT_SUBFOLDER_NAMES.has(lower)) return false;
            try {
              const full = assertPathAllowed(path.join(safeRootPath, d.name));
              const st = fs.lstatSync(full);
              return !st.isSymbolicLink() && st.isDirectory();
            } catch {
              return false;
            }
          })
          .sort((a, b) => a.name.localeCompare(b.name, "en"));

        for (const sub of subDirs) {
          if (taskQueue.getStatus().isStopped) break;
          const fullSubPath = assertPathAllowed(path.join(safeRootPath, sub.name));
          await normalizeStudentAppShotsFolderAsync(fullSubPath);
          await ensureWebpOwnerPhotosTranscodedAsync(fullSubPath);
        }
      }
    } catch {
      // Let scanClassSpckDirectory throw structured validation errors if rootFolderPath is invalid
    }
  }

  const fastResult = scanClassSpckDirectory(classId, rootFolderPath, students, {
    skipSyncAutoRender: true,
    skipSyncImageNormalize: true,
    preferDefaultLogoWhenNoOwnerPhoto: options?.preferDefaultLogoWhenNoOwnerPhoto,
  });

  const studentMap = new Map(students.map((s) => [s.studentId, s]));
  for (const item of fastResult.items) {
    if (taskQueue.getStatus().isStopped) {
      break;
    }
    const hasShots =
      (item.packageData.allScreenshots?.length ?? item.packageData.screenshots.length) > 0 ||
      (Boolean(item.packageData.thumbnailPath) &&
        path.resolve(item.packageData.thumbnailPath) !==
          path.resolve(DEFAULT_SPCK_THUMBNAIL_PATH));
    if (!hasShots) {
      const matchedStudent = item.match.suggestedStudentId
        ? studentMap.get(item.match.suggestedStudentId)
        : undefined;
      item.packageData = await scanStudentSpckFolderAsync(
        item.folderPath,
        matchedStudent?.fullName || item.folderName,
        {
          classId,
          isRobotics: isRoboticsClassCode(classId),
          preferDefaultLogoWhenNoOwnerPhoto: options?.preferDefaultLogoWhenNoOwnerPhoto,
          allowStreamlitAutoRender: true,
        }
      );
    }
  }

  return fastResult;
}
