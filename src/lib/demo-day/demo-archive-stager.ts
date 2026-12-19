/**
 * MINDX AUTOMATION BOT - DEMO DAY SAFE ZIP ARCHIVE STAGER
 * Safely stages student `.zip` archives into `os.tmpdir()/mindx-demo-zip-stage/<sha256-16>/`
 * with `.ready.json` caching and strict Zip Slip, symlink, sensitive-file, and Zip-Bomb guards.
 * Never mutates the original student SPCK folder or `data/`.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import AdmZip from "adm-zip";
import { isSensitiveSecretFile } from "../local-files/spck-scanner";
import { assertPathAllowed } from "../security/path-allowlist";

export const ZIP_STAGE_CACHE_ROOT = path.join(os.tmpdir(), "mindx-demo-zip-stage");

const MAX_ZIP_COMPRESSED_BYTES = 300 * 1024 * 1024; // 300 MB
const MAX_ZIP_ENTRIES = 5000;
const MAX_ZIP_SINGLE_ENTRY_BYTES = 100 * 1024 * 1024; // 100 MB
const MAX_ZIP_TOTAL_UNCOMPRESSED_BYTES = 300 * 1024 * 1024; // 300 MB
const MAX_ZIP_COMPRESSION_RATIO = 100;
const RATIO_CHECK_MIN_UNCOMPRESSED_BYTES = 1 * 1024 * 1024; // 1 MB

const SKIP_ARCHIVE_SEGMENTS = new Set([
  "__macosx",
  ".git",
  "node_modules",
  ".venv",
  "venv",
]);

export function normalizePathKey(p: string): string {
  return process.platform === "win32" ? p.toLowerCase() : p;
}

function isZipEntrySymlink(entry: AdmZip.IZipEntry): boolean {
  const externalAttr = Number(entry.header?.attr ?? 0);
  const unixMode = (externalAttr >>> 16) & 0o170000;
  return unixMode === 0o120000;
}

/**
 * Strictly validates that `relPath` resolves to a regular `.zip` file strictly contained
 * inside `studentRootDir` (and inside `ALLOWED_LOCAL_DIRS`), rejecting symlinks, junctions,
 * path traversal, and sensitive secret files.
 */
function resolveSafeStudentZipFile(studentRootDir: string, relPath: string): string {
  const rawRoot = String(studentRootDir || "").trim();
  const rawRel = String(relPath || "").trim();

  if (!rawRoot || !rawRel) {
    throw new Error("Thiếu đường dẫn thư mục học sinh hoặc tệp nén .zip.");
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
    throw new Error("Đường dẫn tệp nén rỗng.");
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
      throw new Error(`Không tìm thấy tệp nén '${rawRel}'.`);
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
    throw new Error(`'${rawRel}' không phải là tệp nén hợp lệ.`);
  }

  assertPathAllowed(current);
  const realTarget = fs.realpathSync(current);
  const normRoot = normalizePathKey(realRoot);
  const normTarget = normalizePathKey(realTarget);
  const rootPrefix = normRoot.endsWith(path.sep) ? normRoot : normRoot + path.sep;
  if (!normTarget.startsWith(rootPrefix)) {
    throw new Error("Đường dẫn tệp nén vượt ra ngoài thư mục của học sinh.");
  }

  const baseName = path.basename(realTarget);
  if (isSensitiveSecretFile(baseName)) {
    throw new Error(`Tệp '${baseName}' bị chặn vì là tệp nhạy cảm.`);
  }
  if (path.extname(baseName).toLowerCase() !== ".zip") {
    throw new Error("Chỉ hỗ trợ giải nén tệp định dạng .zip.");
  }

  return realTarget;
}

function inflateZipEntryBounded(
  entry: AdmZip.IZipEntry,
  entryCap: number
): { data: Buffer; compressedBytes: number } {
  const method = Number(entry.header?.method ?? 0);
  if (method === 0) {
    const raw = entry.getCompressedData();
    if (raw.length > entryCap) {
      throw new Error("Dung lượng giải nén tệp .zip vượt quá giới hạn an toàn (300 MB).");
    }
    return { data: raw, compressedBytes: raw.length };
  }
  if (method === 8) {
    const compressed = entry.getCompressedData();
    try {
      const data = zlib.inflateRawSync(compressed, { maxOutputLength: entryCap });
      return { data, compressedBytes: compressed.length };
    } catch {
      throw new Error("Dung lượng giải nén tệp .zip vượt quá giới hạn an toàn (300 MB).");
    }
  }

  const compressed = entry.getCompressedData();
  const data = entry.getData();
  if (data.length > entryCap) {
    throw new Error("Dung lượng giải nén tệp .zip vượt quá giới hạn an toàn (300 MB).");
  }
  return { data, compressedBytes: compressed.length };
}

/**
 * Safely extracts a student `.zip` archive into `os.tmpdir()/mindx-demo-zip-stage/<sha256-16>/`
 * with `.ready.json` cache keyed on `sourcePath + size + mtimeMs`.
 */
export function stageZipArchiveToTemp(params: {
  classId: string;
  studentId: string;
  studentRootDir: string;
  relPath: string;
}): { stagedDir: string; reusedCache: boolean; extractedFiles: string[] } {
  const safeFile = resolveSafeStudentZipFile(params.studentRootDir, params.relPath);
  const stat = fs.statSync(safeFile);

  if (stat.size > MAX_ZIP_COMPRESSED_BYTES) {
    throw new Error("Dung lượng tệp nén .zip vượt quá giới hạn an toàn (300 MB).");
  }

  const stageKey = crypto
    .createHash("sha256")
    .update(`${String(params.classId || "").toUpperCase()}|${params.studentId}|${safeFile}`)
    .digest("hex")
    .slice(0, 16);

  const stagedDir = path.join(ZIP_STAGE_CACHE_ROOT, stageKey);
  const readyMarkerPath = path.join(stagedDir, ".ready.json");

  if (fs.existsSync(readyMarkerPath)) {
    try {
      const dirStat = fs.lstatSync(stagedDir);
      if (!dirStat.isSymbolicLink() && dirStat.isDirectory()) {
        const meta = JSON.parse(fs.readFileSync(readyMarkerPath, "utf8")) as {
          sourcePath?: string;
          size?: number;
          mtimeMs?: number;
          extractedFiles?: unknown;
        };
        if (
          meta.sourcePath === safeFile &&
          meta.size === stat.size &&
          meta.mtimeMs === stat.mtimeMs &&
          Array.isArray(meta.extractedFiles)
        ) {
          const cachedFiles = meta.extractedFiles.filter(
            (item): item is string => typeof item === "string" && item.length > 0
          );
          const firstExists =
            cachedFiles.length === 0 ||
            fs.existsSync(path.join(stagedDir, ...cachedFiles[0].split("/")));
          if (firstExists) {
            return {
              stagedDir,
              reusedCache: true,
              extractedFiles: cachedFiles,
            };
          }
        }
      }
    } catch {
      // Cache invalid — rebuild below
    }
  }

  // Pass 1: Validate archive headers strictly BEFORE touching disk
  const zip = new AdmZip(safeFile);
  const entries = zip.getEntries();
  if (entries.length > MAX_ZIP_ENTRIES) {
    throw new Error(
      `Gói .zip chứa quá nhiều tệp (${entries.length} > ${MAX_ZIP_ENTRIES}) vượt giới hạn an toàn.`
    );
  }

  interface CandidateEntry {
    entry: AdmZip.IZipEntry;
    segs: string[];
    relPosix: string;
  }

  const candidates: CandidateEntry[] = [];
  let declaredTotalBytes = 0;

  for (const entry of entries) {
    const rawName = String(entry.entryName || "").replace(/\\/g, "/");
    if (
      !rawName ||
      rawName.includes("\0") ||
      rawName.startsWith("/") ||
      /^[a-z]:/i.test(rawName)
    ) {
      throw new Error(`Phát hiện đường dẫn không hợp lệ bên trong .zip: '${rawName}'.`);
    }

    const segs = rawName.split("/").filter(Boolean);
    if (segs.some((s) => s === "." || s === "..")) {
      throw new Error(`Phát hiện đường dẫn thoát thư mục bên trong .zip: '${rawName}'.`);
    }

    if (segs.length === 0) continue;

    // Skip noisy/dependency folders (still checked for Zip Slip above!)
    if (segs.some((s) => SKIP_ARCHIVE_SEGMENTS.has(s.toLowerCase()))) {
      continue;
    }

    if (isZipEntrySymlink(entry)) {
      throw new Error(`Từ chối symlink bên trong tệp nén .zip: '${rawName}'.`);
    }

    if (entry.isDirectory) continue;

    // Block sensitive secret files by filename/segment so they are never extracted
    if (segs.some((s) => isSensitiveSecretFile(s))) {
      continue;
    }

    const declaredSize = Number(entry.header?.size ?? 0);
    const compressedSize = Number(entry.header?.compressedSize ?? 0);
    const method = Number(entry.header?.method ?? 0);

    if (
      !Number.isFinite(declaredSize) ||
      declaredSize < 0 ||
      declaredSize > MAX_ZIP_SINGLE_ENTRY_BYTES
    ) {
      throw new Error("Một tệp bên trong .zip vượt quá giới hạn an toàn 100 MB.");
    }
    declaredTotalBytes += declaredSize;
    if (declaredTotalBytes > MAX_ZIP_TOTAL_UNCOMPRESSED_BYTES) {
      throw new Error("Tổng dung lượng khai báo trong .zip vượt quá giới hạn an toàn 300 MB.");
    }
    if (
      declaredSize > RATIO_CHECK_MIN_UNCOMPRESSED_BYTES &&
      ((compressedSize > 0 && declaredSize / compressedSize > MAX_ZIP_COMPRESSION_RATIO) ||
        (method !== 0 && compressedSize <= 0))
    ) {
      throw new Error("Phát hiện tệp nén có tỷ lệ nén bất thường bên trong .zip.");
    }

    candidates.push({
      entry,
      segs,
      relPosix: segs.join("/"),
    });
  }

  // Pass 2: Extract cleanly into isolated temp directory with bounded inflation
  fs.rmSync(stagedDir, { recursive: true, force: true });
  fs.mkdirSync(stagedDir, { recursive: true });

  try {
    const realStageDir = fs.realpathSync(stagedDir);
    const normStageDir = normalizePathKey(realStageDir);
    const normStagePrefix = normStageDir.endsWith(path.sep)
      ? normStageDir
      : normStageDir + path.sep;

    let totalBytes = 0;
    const extractedFiles: string[] = [];

    for (const item of candidates) {
      const remainingBudget = MAX_ZIP_TOTAL_UNCOMPRESSED_BYTES - totalBytes;
      const entryCap = Math.min(remainingBudget, MAX_ZIP_SINGLE_ENTRY_BYTES);
      if (entryCap <= 0) {
        throw new Error("Dung lượng giải nén tệp .zip vượt quá giới hạn an toàn 300 MB.");
      }

      const { data, compressedBytes } = inflateZipEntryBounded(item.entry, entryCap);

      if (
        data.length > RATIO_CHECK_MIN_UNCOMPRESSED_BYTES &&
        compressedBytes > 0 &&
        data.length / compressedBytes > MAX_ZIP_COMPRESSION_RATIO
      ) {
        throw new Error("Phát hiện tệp nén có tỷ lệ nén bất thường bên trong .zip.");
      }

      totalBytes += data.length;
      if (totalBytes > MAX_ZIP_TOTAL_UNCOMPRESSED_BYTES) {
        throw new Error("Dung lượng giải nén tệp .zip vượt quá giới hạn an toàn 300 MB.");
      }

      // Content-level check for sensitive secret files (<= 64 KB)
      const baseName = item.segs[item.segs.length - 1];
      if (
        isSensitiveSecretFile(
          baseName,
          data.length <= 64 * 1024 ? data : undefined
        )
      ) {
        continue;
      }

      const destPath = path.resolve(realStageDir, ...item.segs);
      const normDest = normalizePathKey(destPath);
      if (!normDest.startsWith(normStagePrefix)) {
        throw new Error("Đường dẫn giải nén thoát khỏi vùng tạm cho phép.");
      }

      fs.mkdirSync(path.dirname(destPath), { recursive: true });
      fs.writeFileSync(destPath, data);
      extractedFiles.push(item.relPosix);
    }

    fs.writeFileSync(
      readyMarkerPath,
      JSON.stringify({
        sourcePath: safeFile,
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        extractedFiles,
      }),
      "utf8"
    );

    return {
      stagedDir: realStageDir,
      reusedCache: false,
      extractedFiles,
    };
  } catch (err) {
    fs.rmSync(stagedDir, { recursive: true, force: true });
    throw err;
  }
}
