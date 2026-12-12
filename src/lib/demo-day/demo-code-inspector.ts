/**
 * MINDX AUTOMATION BOT - DEMO DAY READ-ONLY PROJECT CODE INSPECTOR
 * Safely reads student source code for Demo Day judges across all MindX tracks:
 * - GameMaker (`.yyz` / `.yyp`): extracts `.gml` Scripts & Objects in memory (zero disk mutation)
 * - Web / Python / CS: scans local student folders or cached `.zip` archives
 * - Scratch: returns Scratch Online `/editor` or local `.sb3` TurboWarp Editor URL
 * - Robotics: lists `.iqblocks`/`.v5blocks`/`.llsp3` & reads `.py` if present
 *
 * Security (2-layer projector protection):
 * 1. Blocks sensitive secret files (`.env*`, credentials, keys, Firebase admin SDK, symlinks, traversal)
 * 2. Redacts active secrets + hardcoded API key literals before returning code to browser
 */

import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import AdmZip from "adm-zip";
import { isSensitiveSecretFile } from "../local-files/spck-scanner";
import { assertPathAllowed } from "../security/path-allowlist";
import { redactSecrets } from "../security/secret-redactor";
import { stageZipArchiveToTemp, ZIP_STAGE_CACHE_ROOT } from "./demo-archive-stager";
import {
  buildScratchEditorUrl,
  parseDemoEntryOption,
  type DemoCodeFileItem,
  type DemoCodeLanguage,
  type DemoDayStudentItem,
  type DemoProjectCodePayload,
  type DemoTrackCategory,
} from "./demo-day-helpers";
import {
  resolveGameMakerExecutable,
  resolveSafeStudentFile,
  resolveVsCodeExecutable,
} from "./demo-day-launcher";
import { ensureStudentFilePreviewUrl } from "./demo-web-preview-server";

const MAX_CODE_FILES = 60;
const MAX_SINGLE_FILE_BYTES = 128 * 1024; // 128 KB per file
const MAX_TOTAL_CODE_BYTES = 1200 * 1024; // 1.2 MB total payload
const MAX_YYZ_COMPRESSED_BYTES = 250 * 1024 * 1024; // 250 MB compressed .yyz cap
const MAX_FALLBACK_INFLATE_BYTES = 2 * 1024 * 1024; // 2 MB cap for oversized GML truncation
const MAX_FAILED_INFLATES = 10;
const MAX_ARCHIVE_ENTRIES = 6000;
const MAX_SCAN_DEPTH = 4;

const SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  ".svn",
  ".hg",
  ".vscode",
  ".idea",
  "__pycache__",
  "__macosx",
  "venv",
  ".venv",
  "env",
  ".next",
  "dist",
  "build",
  "out",
  "coverage",
  "_spck_app_shots",
  "_spck_owner_uploads",
  "_spck_youtube_frames",
  "_spck_prev_backup",
  "_portal_backups",
]);

const SKIP_NOISY_FILES = new Set([
  "package-lock.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  "bun.lockb",
  "links.txt",
  "youtube.txt",
]);

const CODE_EXT_TO_LANG: Record<string, DemoCodeLanguage> = {
  ".gml": "gml",
  ".py": "python",
  ".html": "html",
  ".htm": "html",
  ".css": "css",
  ".js": "javascript",
  ".mjs": "javascript",
  ".cjs": "javascript",
  ".jsx": "javascript",
  ".ts": "typescript",
  ".tsx": "typescript",
  ".json": "json",
  ".sql": "sql",
};

const ROBOTICS_BLOCK_EXTS = new Set([".iqblocks", ".v5blocks", ".llsp3", ".lmsp"]);

const EXTRA_SENSITIVE_NAME_RE =
  /(?:^\.env(?:\.|$)|(?:^|[._-])(?:secret|secrets|credential|credentials|private[-_]?key|service[-_]?account|firebase[-_]?adminsdk|id_rsa|id_ed25519)(?:[._-]|$)|\.(?:pem|key|pfx|p12|jks|keystore|kdbx|ovpn)$)/i;

function normalizePathKey(p: string): string {
  return process.platform === "win32" ? p.toLowerCase() : p;
}

function isSensitiveCodePath(relPath: string, sampleBuf?: Buffer): boolean {
  const segs = relPath.replace(/\\/g, "/").split("/").filter(Boolean);
  for (const seg of segs) {
    const lower = seg.toLowerCase();
    if (EXTRA_SENSITIVE_NAME_RE.test(lower)) return true;
  }
  const baseName = segs[segs.length - 1] || relPath;
  if (isSensitiveSecretFile(baseName, sampleBuf)) return true;
  if (sampleBuf && sampleBuf.length > 64 * 1024) {
    try {
      const txt = sampleBuf.toString("utf8");
      if (/-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/.test(txt)) {
        return true;
      }
    } catch {
      // ignore decode error
    }
  }
  return false;
}

/**
 * Redacts configured environment secrets and common student-hardcoded API keys
 * (OpenAI/Gemini/Groq/GitHub/Slack/HuggingFace/Firebase/PEM/SMTP/Bot tokens) for safe projector display.
 */
export function sanitizeCodeForProjector(rawText: string): string {
  if (!rawText) return "";
  let text = redactSecrets(rawText);

  text = text
    .replace(
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
      "[ĐÃ ẨN KHÓA RIÊNG TƯ PEM]"
    )
    .replace(
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*$/g,
      "[ĐÃ ẨN KHÓA RIÊNG TƯ PEM]"
    )
    .replace(/\b(?:sk-proj-|sk-ant-|sk-)[A-Za-z0-9_-]{18,}\b/g, "[ĐÃ ẨN KHÓA BÍ MẬT]")
    .replace(/\bgsk_[A-Za-z0-9_-]{18,}\b/g, "[ĐÃ ẨN KHÓA BÍ MẬT]")
    .replace(/\b(?:ghp_|gho_|ghu_|ghs_|github_pat_)[A-Za-z0-9_]{18,}\b/g, "[ĐÃ ẨN KHÓA BÍ MẬT]")
    .replace(/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, "[ĐÃ ẨN KHÓA BÍ MẬT]")
    .replace(/\bhf_[A-Za-z0-9]{18,}\b/g, "[ĐÃ ẨN KHÓA BÍ MẬT]")
    .replace(
      /(\b(?:api_?key|gemini_?api_?key|openai_?api_?key|groq_?api_?key|secret_?key|client_?secret|private_?key|access_?token|auth_?token|bot_?token|firebase_?api_?key|db_?password|app_?password|email_?password|smtp_?password|mail_?password)\b\s*[:=]\s*["'`])([^"'`\r\n]{10,})(["'`])/gi,
      (_m, prefix: string, val: string, quote: string) => {
        if (/^(?:your[_-]|example|placeholder|test|dummy|changeme|xxx|\[)/i.test(val.trim())) {
          return `${prefix}${val}${quote}`;
        }
        return `${prefix}[ĐÃ ẨN KHÓA BÍ MẬT]${quote}`;
      }
    )
    .replace(
      /(["'](?:apiKey|api_key|secretKey|secret_key|private_key|client_secret|accessToken|access_token|botToken|bot_token|password|email_password|emailPassword|smtp_password|authToken)["']\s*:\s*["'])([^"'\r\n]{10,})(["'])/gi,
      (_m, prefix: string, val: string, quote: string) => {
        if (/^(?:your[_-]|example|placeholder|test|dummy|changeme|xxx|\[)/i.test(val.trim())) {
          return `${prefix}${val}${quote}`;
        }
        return `${prefix}[ĐÃ ẨN KHÓA BÍ MẬT]${quote}`;
      }
    );

  return text;
}

function isLikelyBinaryBuffer(buf: Buffer): boolean {
  const len = Math.min(buf.length, 4096);
  for (let i = 0; i < len; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

function decodeBoundedCodeBuffer(
  rawBuf: Buffer,
  byteCap: number
): { content: string; truncated: boolean; lineCount: number } {
  const truncated = rawBuf.length > byteCap;
  const slice = truncated ? rawBuf.subarray(0, byteCap) : rawBuf;
  let text = slice.toString("utf8").replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  text = sanitizeCodeForProjector(text);
  if (truncated) {
    text = `${text}\n\n// ... (Tệp quá dài — đã rút gọn để hiển thị mượt trên máy chiếu)`;
  }
  const lineCount = text ? text.split("\n").length : 0;
  return { content: text, truncated, lineCount };
}

function inflateZipEntryBoundedForCode(entry: AdmZip.IZipEntry, maxBytes: number): Buffer {
  const method = Number(entry.header?.method ?? 0);
  if (method === 0) {
    const raw = entry.getCompressedData();
    return raw.length > maxBytes ? raw.subarray(0, maxBytes + 1) : raw;
  }
  if (method === 8) {
    const compressed = entry.getCompressedData();
    if (compressed.length > MAX_FALLBACK_INFLATE_BYTES) {
      throw new Error("Tệp trong gói nén vượt quá giới hạn đọc an toàn.");
    }
    try {
      return zlib.inflateRawSync(compressed, { maxOutputLength: maxBytes + 1 });
    } catch {
      const full = zlib.inflateRawSync(compressed, {
        maxOutputLength: MAX_FALLBACK_INFLATE_BYTES,
      });
      return full.subarray(0, maxBytes + 1);
    }
  }
  throw new Error(`Phương thức nén không được hỗ trợ (${method}) trong gói dự án.`);
}

function formatGmlDisplayMeta(rawPosixPath: string): {
  displayPath: string;
  groupLabel: string;
  priority: number;
} {
  const clean = rawPosixPath.replace(/\\/g, "/").replace(/^\/+/, "");
  const segs = clean.split("/").filter(Boolean);
  const scriptsIdx = segs.findIndex((s) => s.toLowerCase() === "scripts");
  const objectsIdx = segs.findIndex((s) => s.toLowerCase() === "objects");

  if (scriptsIdx >= 0) {
    const tail = segs.slice(scriptsIdx + 1);
    const fileName = tail[tail.length - 1] || clean;
    const scriptName = tail.length >= 2 ? tail[0] : fileName;
    const display =
      tail.length >= 2 &&
      tail[0].toLowerCase() === path.posix.parse(fileName).name.toLowerCase()
        ? `Scripts / ${fileName}`
        : `Scripts / ${scriptName} / ${fileName}`;
    return { displayPath: display, groupLabel: "Scripts", priority: 10 };
  }

  if (objectsIdx >= 0) {
    const tail = segs.slice(objectsIdx + 1);
    const objName = tail[0] || "Object";
    const eventFile = tail[tail.length - 1] || clean;
    const lowerObj = objName.toLowerCase();
    const isHero =
      lowerObj.includes("player") ||
      lowerObj.includes("hero") ||
      lowerObj.includes("main") ||
      lowerObj.includes("game") ||
      lowerObj.includes("start") ||
      lowerObj.includes("controller");
    return {
      displayPath: `Objects / ${objName} / ${eventFile}`,
      groupLabel: "Objects",
      priority: isHero ? 20 : 40,
    };
  }

  return {
    displayPath: segs.slice(-2).join(" / "),
    groupLabel: "GML",
    priority: 60,
  };
}

function rankLocalCodeFile(relPath: string, language: DemoCodeLanguage): number {
  const lower = relPath.toLowerCase();
  const base = path.posix.basename(lower);
  const depth = Math.max(0, relPath.split("/").length - 1);
  let score = depth * 10;

  if (language === "python") {
    if (base === "main.py") score -= 100;
    else if (base === "app.py" || base === "streamlit_app.py" || base === "server.py" || base === "run.py") score -= 85;
    else if (base === "spck.py" || base === "game.py" || base === "index.py") score -= 70;
    else if (base.startsWith("ui_") || base.endsWith("_ui.py") || base === "__init__.py") score += 60;
    else score -= 30;
  } else if (language === "html") {
    if (base === "index.html" || base === "index.htm") score -= 95;
    else score -= 40;
  } else if (language === "javascript" || language === "typescript") {
    if (base === "main.js" || base === "app.js" || base === "script.js" || base === "index.js") score -= 75;
    else score -= 45;
  } else if (language === "css") {
    score -= 25;
  } else if (language === "json") {
    score += 35;
  }
  return score;
}

function isTrivialEmptyGml(content: string): boolean {
  const stripped = content
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith("///"));
  return stripped.length === 0;
}

function readGmlFromYyzArchive(yyzAbsPath: string): {
  files: DemoCodeFileItem[];
  hiddenSensitiveCount: number;
  truncatedFilesCount: number;
} {
  const yyzStat = fs.lstatSync(yyzAbsPath);
  if (yyzStat.isSymbolicLink() || !yyzStat.isFile()) {
    throw new Error("Tệp GameMaker .yyz không hợp lệ hoặc là symlink.");
  }
  if (yyzStat.size > MAX_YYZ_COMPRESSED_BYTES) {
    throw new Error("Dung lượng gói GameMaker .yyz vượt quá giới hạn đọc an toàn (250 MB).");
  }

  const zip = new AdmZip(yyzAbsPath);
  const entries = zip.getEntries();
  if (entries.length > MAX_ARCHIVE_ENTRIES) {
    throw new Error(
      `Gói GameMaker chứa quá nhiều tệp (${entries.length} > ${MAX_ARCHIVE_ENTRIES}).`
    );
  }

  let hiddenSensitiveCount = 0;
  let truncatedFilesCount = 0;

  interface CandidateGml {
    entry: AdmZip.IZipEntry;
    relPosix: string;
    displayPath: string;
    groupLabel: string;
    priority: number;
  }

  const candidates: CandidateGml[] = [];

  for (const entry of entries) {
    if (entry.isDirectory) continue;
    const rawName = String(entry.entryName || "").replace(/\\/g, "/");
    if (!rawName || rawName.includes("\0") || rawName.startsWith("/") || /^[a-z]:/i.test(rawName)) {
      continue;
    }
    const segs = rawName.split("/").filter(Boolean);
    if (segs.length === 0 || segs.some((s) => s === "." || s === "..")) {
      continue;
    }
    const unixMode = (Number(entry.header?.attr ?? 0) >>> 16) & 0o170000;
    if (unixMode === 0o120000) continue;

    if (isSensitiveCodePath(rawName)) {
      hiddenSensitiveCount++;
      continue;
    }

    if (!rawName.toLowerCase().endsWith(".gml")) continue;
    const meta = formatGmlDisplayMeta(rawName);
    candidates.push({
      entry,
      relPosix: segs.join("/"),
      ...meta,
    });
  }

  candidates.sort(
    (a, b) =>
      a.priority - b.priority ||
      a.displayPath.localeCompare(b.displayPath, "en", { numeric: true })
  );

  const files: DemoCodeFileItem[] = [];
  let totalBytes = 0;
  let failedInflates = 0;

  for (const cand of candidates) {
    if (files.length >= MAX_CODE_FILES || totalBytes >= MAX_TOTAL_CODE_BYTES) {
      truncatedFilesCount++;
      continue;
    }
    if (failedInflates >= MAX_FAILED_INFLATES) {
      truncatedFilesCount++;
      continue;
    }
    try {
      const remaining = Math.min(MAX_SINGLE_FILE_BYTES, MAX_TOTAL_CODE_BYTES - totalBytes);
      if (remaining <= 0) {
        truncatedFilesCount++;
        continue;
      }
      const buf = inflateZipEntryBoundedForCode(cand.entry, remaining);
      if (isLikelyBinaryBuffer(buf)) continue;
      if (isSensitiveCodePath(cand.relPosix, buf)) {
        hiddenSensitiveCount++;
        continue;
      }
      const decoded = decodeBoundedCodeBuffer(buf, remaining);
      if (isTrivialEmptyGml(decoded.content)) continue;
      totalBytes += Buffer.byteLength(decoded.content, "utf8");
      files.push({
        id: `gml:${cand.relPosix}`,
        displayPath: cand.displayPath,
        groupLabel: cand.groupLabel,
        language: "gml",
        lineCount: decoded.lineCount,
        truncated: decoded.truncated,
        content: decoded.content,
      });
    } catch {
      failedInflates++;
    }
  }

  return { files, hiddenSensitiveCount, truncatedFilesCount };
}

function scanCodeFilesFromDirectory(
  rootDir: string,
  options: { gmlOnly?: boolean; verifyInZipStageRoot?: boolean }
): {
  files: DemoCodeFileItem[];
  roboticsFiles: string[];
  hiddenSensitiveCount: number;
  truncatedFilesCount: number;
} {
  const rootStat = fs.lstatSync(rootDir);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error("Thư mục mã nguồn không hợp lệ hoặc là symlink.");
  }
  const realRoot = fs.realpathSync(rootDir);
  if (options.verifyInZipStageRoot) {
    const realStageRoot = fs.realpathSync(ZIP_STAGE_CACHE_ROOT);
    const normStage = normalizePathKey(realStageRoot);
    const normRoot = normalizePathKey(realRoot);
    const prefix = normStage.endsWith(path.sep) ? normStage : normStage + path.sep;
    if (!normRoot.startsWith(prefix)) {
      throw new Error("Thư mục mã nguồn tạm nằm ngoài vùng an toàn.");
    }
  } else {
    assertPathAllowed(rootDir);
    assertPathAllowed(realRoot);
  }

  let hiddenSensitiveCount = 0;
  let truncatedFilesCount = 0;
  const roboticsFiles: string[] = [];

  interface ScannedCandidate {
    absPath: string;
    relPosix: string;
    displayPath: string;
    groupLabel: string;
    language: DemoCodeLanguage;
    rank: number;
  }

  const candidates: ScannedCandidate[] = [];

  const walk = (dir: string, depth: number) => {
    if (depth > MAX_SCAN_DEPTH) return;
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      const name = entry.name;
      const lower = name.toLowerCase();
      const fullPath = path.join(dir, name);
      const relPosix = path.relative(realRoot, fullPath).replace(/\\/g, "/");

      let st: fs.Stats;
      try {
        st = fs.lstatSync(fullPath);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) continue;

      if (st.isDirectory()) {
        if (
          name.startsWith(".") ||
          lower.startsWith("_spck_") ||
          lower.startsWith("_portal_") ||
          SKIP_DIRS.has(lower)
        ) {
          continue;
        }
        walk(fullPath, depth + 1);
        continue;
      }

      if (!st.isFile()) continue;

      // Always check sensitive secret files BEFORE filtering dotfiles (so `.env` is counted & hidden!)
      if (isSensitiveCodePath(relPosix)) {
        hiddenSensitiveCount++;
        continue;
      }

      if (
        name.startsWith(".") ||
        name.startsWith("~$") ||
        SKIP_NOISY_FILES.has(lower) ||
        lower.endsWith(".min.js") ||
        lower.endsWith(".min.css")
      ) {
        continue;
      }

      const ext = path.extname(lower);
      if (ROBOTICS_BLOCK_EXTS.has(ext)) {
        roboticsFiles.push(relPosix);
        continue;
      }

      if (options.gmlOnly && ext !== ".gml") continue;

      const lang = CODE_EXT_TO_LANG[ext];
      if (!lang) continue;

      if (lang === "gml") {
        const meta = formatGmlDisplayMeta(relPosix);
        candidates.push({
          absPath: fullPath,
          relPosix,
          displayPath: meta.displayPath,
          groupLabel: meta.groupLabel,
          language: "gml",
          rank: meta.priority,
        });
      } else {
        const groupLabel =
          lang === "python"
            ? "Python"
            : lang === "html" || lang === "css" || lang === "javascript" || lang === "typescript"
              ? "Web"
              : lang === "sql"
                ? "SQL"
                : "Dữ liệu";
        candidates.push({
          absPath: fullPath,
          relPosix,
          displayPath: relPosix,
          groupLabel,
          language: lang,
          rank: rankLocalCodeFile(relPosix, lang),
        });
      }
    }
  };

  walk(realRoot, 0);

  candidates.sort(
    (a, b) =>
      a.rank - b.rank ||
      a.displayPath.localeCompare(b.displayPath, "en", { numeric: true })
  );

  const files: DemoCodeFileItem[] = [];
  let totalBytes = 0;

  for (const cand of candidates) {
    if (files.length >= MAX_CODE_FILES || totalBytes >= MAX_TOTAL_CODE_BYTES) {
      truncatedFilesCount++;
      continue;
    }
    try {
      const remaining = Math.min(MAX_SINGLE_FILE_BYTES, MAX_TOTAL_CODE_BYTES - totalBytes);
      if (remaining <= 0) {
        truncatedFilesCount++;
        continue;
      }
      const fd = fs.openSync(cand.absPath, "r");
      let buf: Buffer;
      try {
        const stat = fs.fstatSync(fd);
        const readSize = Math.min(stat.size, remaining + 1);
        buf = Buffer.alloc(readSize);
        if (readSize > 0) {
          fs.readSync(fd, buf, 0, readSize, 0);
        }
      } finally {
        fs.closeSync(fd);
      }

      if (isLikelyBinaryBuffer(buf)) continue;
      if (isSensitiveCodePath(cand.relPosix, buf)) {
        hiddenSensitiveCount++;
        continue;
      }

      const decoded = decodeBoundedCodeBuffer(buf, remaining);
      if (cand.language === "gml" && isTrivialEmptyGml(decoded.content)) {
        continue;
      }
      totalBytes += Buffer.byteLength(decoded.content, "utf8");
      files.push({
        id: `file:${cand.relPosix}`,
        displayPath: cand.displayPath,
        groupLabel: cand.groupLabel,
        language: cand.language,
        lineCount: decoded.lineCount,
        truncated: decoded.truncated,
        content: decoded.content,
      });
    } catch {
      // Skip unreadable file cleanly
    }
  }

  return { files, roboticsFiles, hiddenSensitiveCount, truncatedFilesCount };
}

function findGameMakerSourceRelPath(item: DemoDayStudentItem): string | null {
  const candidates: Array<string | undefined> = [
    item.localFallbackProduct?.relPath,
    item.product.relPath,
  ];
  for (const opt of item.entryOptions) {
    if (
      opt.kind === "GAMEMAKER_YYP" ||
      opt.kind === "GAMEMAKER_YYZ" ||
      opt.kind === "GAMEMAKER_LOCAL_WASM"
    ) {
      const parsed = parseDemoEntryOption(opt.value);
      if (parsed?.type === "file") candidates.push(parsed.target);
    }
  }
  for (const rel of candidates) {
    if (!rel) continue;
    const ext = path.extname(rel).toLowerCase();
    if (ext === ".yyz" || ext === ".yyp") return rel;
  }
  return null;
}

async function resolveScratchEditorForStudent(
  studentRootDir: string,
  item: DemoDayStudentItem
): Promise<string | undefined> {
  // Prefer online Scratch project editor
  const urlCandidates: Array<string | undefined> = [item.product.url];
  for (const opt of item.entryOptions) {
    if (opt.kind === "SCRATCH_ONLINE") {
      const parsed = parseDemoEntryOption(opt.value);
      if (parsed?.type === "url") urlCandidates.push(parsed.target);
    }
  }
  for (const rawUrl of urlCandidates) {
    if (!rawUrl) continue;
    const editorUrl = buildScratchEditorUrl(rawUrl);
    if (editorUrl) return editorUrl;
  }

  // Fallback to local .sb3 opened in TurboWarp Editor
  const sb3Candidates: Array<string | undefined> = [
    item.localFallbackProduct?.kind === "SCRATCH_SB3"
      ? item.localFallbackProduct.relPath
      : undefined,
    item.product.kind === "SCRATCH_SB3" ? item.product.relPath : undefined,
  ];
  for (const opt of item.entryOptions) {
    if (opt.kind === "SCRATCH_SB3") {
      const parsed = parseDemoEntryOption(opt.value);
      if (parsed?.type === "file") sb3Candidates.push(parsed.target);
    }
  }
  for (const rel of sb3Candidates) {
    if (!rel || !studentRootDir) continue;
    try {
      resolveSafeStudentFile(studentRootDir, rel);
      const sb3Url = await ensureStudentFilePreviewUrl(studentRootDir, rel);
      return `https://turbowarp.org/editor?project_url=${encodeURIComponent(sb3Url)}`;
    } catch {
      // Try next candidate
    }
  }

  return undefined;
}

export async function inspectStudentProjectCode(params: {
  classId: string;
  studentId: string;
  studentRootDir: string;
  trackCategory: DemoTrackCategory;
  scannedZipRelPaths: string[];
  item: DemoDayStudentItem;
}): Promise<DemoProjectCodePayload> {
  const {
    classId,
    studentId,
    studentRootDir,
    trackCategory,
    scannedZipRelPaths,
    item,
  } = params;

  let hasFolder = false;
  if (studentRootDir) {
    try {
      const rootSt = fs.lstatSync(studentRootDir);
      if (rootSt.isSymbolicLink()) {
        throw new Error("Từ chối đọc mã nguồn từ thư mục symlink/junction.");
      }
      hasFolder = rootSt.isDirectory();
    } catch (err) {
      if (err instanceof Error && /symlink|junction/i.test(err.message)) {
        throw err;
      }
      hasFolder = false;
    }
  }
  const vsCodeAvailable = Boolean(resolveVsCodeExecutable());
  const gmIdeAvailable = Boolean(
    item.hasGameMakerArchive && resolveGameMakerExecutable()
  );
  const scratchEditorUrl = await resolveScratchEditorForStudent(studentRootDir, item);

  // 1. Scratch track: direct block editor
  if (trackCategory === "SCRATCH" && scratchEditorUrl) {
    return {
      sourceKind: "SCRATCH",
      summaryLabel: "Dự án Scratch (xem khối lệnh trực tiếp)",
      hiddenSensitiveCount: 0,
      truncatedFilesCount: 0,
      files: [],
      externalTools: {
        canOpenVsCode: false,
        canOpenGameMakerIde: false,
        canOpenFolder: hasFolder,
        scratchEditorUrl,
      },
    };
  }

  // 2. GameMaker track (`.yyz` / `.yyp`): extract GML scripts & objects
  const gmRel = findGameMakerSourceRelPath(item);
  if (hasFolder && gmRel) {
    const safeGmFile = resolveSafeStudentFile(studentRootDir, gmRel);
    const ext = path.extname(safeGmFile).toLowerCase();
    const res =
      ext === ".yyz"
        ? readGmlFromYyzArchive(safeGmFile)
        : scanCodeFilesFromDirectory(path.dirname(safeGmFile), { gmlOnly: true });

    return {
      sourceKind: "GAMEMAKER_ARCHIVE",
      summaryLabel:
        res.files.length > 0
          ? `${res.files.length} tệp mã nguồn GML`
          : "Dự án GameMaker (chưa có mã GML chữ — có thể dùng Kéo-thả DnD)",
      hiddenSensitiveCount: res.hiddenSensitiveCount,
      truncatedFilesCount: res.truncatedFilesCount,
      files: res.files,
      externalTools: {
        canOpenVsCode: false,
        canOpenGameMakerIde: gmIdeAvailable || Boolean(gmRel),
        canOpenFolder: hasFolder,
      },
    };
  }

  // 3. Local folder scan (Web / Python / CS / Robotics)
  if (hasFolder) {
    const localScan = scanCodeFilesFromDirectory(studentRootDir, {});
    if (localScan.files.length > 0) {
      return {
        sourceKind: "LOCAL_FOLDER",
        summaryLabel: `${localScan.files.length} tệp mã nguồn`,
        hiddenSensitiveCount: localScan.hiddenSensitiveCount,
        truncatedFilesCount: localScan.truncatedFilesCount,
        files: localScan.files,
        externalTools: {
          canOpenVsCode: vsCodeAvailable,
          canOpenGameMakerIde: gmIdeAvailable,
          canOpenFolder: true,
          ...(scratchEditorUrl ? { scratchEditorUrl } : {}),
          ...(trackCategory === "ROBOTICS" || localScan.roboticsFiles.length > 0
            ? { roboticsWebUrl: "https://codeiq.vex.com/" }
            : {}),
        },
      };
    }

    // 4. Zip fallback (when student submitted a `.zip` containing Web or Python code)
    if (scannedZipRelPaths.length > 0) {
      try {
        const staged = stageZipArchiveToTemp({
          classId,
          studentId,
          studentRootDir,
          relPath: scannedZipRelPaths[0],
        });
        const zipScan = scanCodeFilesFromDirectory(staged.stagedDir, {
          verifyInZipStageRoot: true,
        });
        if (zipScan.files.length > 0) {
          return {
            sourceKind: "ZIP_ARCHIVE",
            summaryLabel: `${zipScan.files.length} tệp mã nguồn (từ gói nén)`,
            hiddenSensitiveCount:
              localScan.hiddenSensitiveCount + zipScan.hiddenSensitiveCount,
            truncatedFilesCount: zipScan.truncatedFilesCount,
            files: zipScan.files,
            externalTools: {
              canOpenVsCode: vsCodeAvailable,
              canOpenGameMakerIde: false,
              canOpenFolder: true,
            },
          };
        }
      } catch {
        // Non-fatal: fall through to Robotics / Empty state
      }
    }

    // 5. Robotics blocks (`.iqblocks` / `.v5blocks` / `.llsp3`)
    if (trackCategory === "ROBOTICS" || localScan.roboticsFiles.length > 0) {
      const blockSummaryLines =
        localScan.roboticsFiles.length > 0
          ? localScan.roboticsFiles.map((f, i) => `${i + 1}. ${f}`).join("\n")
          : "Chưa tìm thấy tệp lập trình khối (.iqblocks / .v5blocks) trong thư mục.";
      const pseudoFiles: DemoCodeFileItem[] =
        localScan.roboticsFiles.length > 0
          ? [
              {
                id: "robotics:manifest",
                displayPath: "Danh sách tệp lập trình Robot",
                groupLabel: "Robotics",
                language: "text",
                lineCount: localScan.roboticsFiles.length + 3,
                truncated: false,
                content:
                  `Các tệp chương trình lập trình khối của học viên:\n\n${blockSummaryLines}\n\n` +
                  `Bấm "📂 Mở thư mục" để mở nhanh tệp trên máy hoặc "🤖 VEXcode Web" để tải tệp lên xem các khối lệnh.`,
              },
            ]
          : [];
      return {
        sourceKind: "ROBOTICS",
        summaryLabel:
          localScan.roboticsFiles.length > 0
            ? `${localScan.roboticsFiles.length} tệp lập trình Robot`
            : "Dự án Robotics",
        hiddenSensitiveCount: localScan.hiddenSensitiveCount,
        truncatedFilesCount: 0,
        files: pseudoFiles,
        externalTools: {
          canOpenVsCode: false,
          canOpenGameMakerIde: false,
          canOpenFolder: true,
          roboticsWebUrl: "https://codeiq.vex.com/",
        },
      };
    }

    return {
      sourceKind: "EMPTY",
      summaryLabel: "Chưa có tệp mã nguồn văn bản",
      hiddenSensitiveCount: localScan.hiddenSensitiveCount,
      truncatedFilesCount: 0,
      files: [],
      externalTools: {
        canOpenVsCode: vsCodeAvailable,
        canOpenGameMakerIde: gmIdeAvailable,
        canOpenFolder: true,
        ...(scratchEditorUrl ? { scratchEditorUrl } : {}),
      },
    };
  }

  return {
    sourceKind: scratchEditorUrl ? "SCRATCH" : "EMPTY",
    summaryLabel: scratchEditorUrl
      ? "Dự án Scratch (xem khối lệnh trực tiếp)"
      : "Chưa tìm thấy thư mục mã nguồn của học sinh",
    hiddenSensitiveCount: 0,
    truncatedFilesCount: 0,
    files: [],
    externalTools: {
      canOpenVsCode: false,
      canOpenGameMakerIde: false,
      canOpenFolder: false,
      ...(scratchEditorUrl ? { scratchEditorUrl } : {}),
    },
  };
}
