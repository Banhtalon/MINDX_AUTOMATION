/**
 * MINDX AUTOMATION BOT - GOOGLE DRIVE STUDENT DEMO PHOTO THUMBNAIL SYNC (v3.6.3)
 * Scans a shared Google Drive root folder (containing class subfolders -> student photos),
 * matches the active class & student roster safely, downloads/caches valid student photos into
 * `<studentFolder>/_spck_owner_uploads/thumb_gdrive_<fileId><ext>`, and falls back strictly
 * to the default MindX Logo (`data/config/default-spck-thumbnail.png`) when no photo is found.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  findAllOtherSpckFolderOwnersInClass,
  findSpckFolderOwnersAtSession,
  getDb,
  normalizeSpckFolderKey,
  runImmediateTransaction,
  spckSessionRepo,
  spckUploadRepo,
  studentRepo,
  type SpckSessionSlotNumber,
  type SpckUploadRecord,
} from "../db/sqlite";
import { parseMediaBuffer } from "../file-parsers/media-reader";
import {
  DEFAULT_SPCK_THUMBNAIL_PATH,
  MAX_SPCK_SCREENSHOTS,
  extractSpckClassFolderCode,
  resolveDefaultSpckClassFolder,
  resolveStudentFolderInsideClassRoot,
} from "../local-files/spck-scanner";
import {
  downloadDriveFileBufferViaBrowser,
  extractDriveFolderId,
  isRoboticsCourseClassId,
  listDriveFolderItemsReadOnlyViaBrowser,
} from "../playwright/spck-drive-uploader";
import { taskQueue } from "../queue/task-queue";
import { assertPathAllowed } from "../security/path-allowlist";
import {
  type StudentCandidate,
  normalizeVietnameseName,
  normalizeVietnameseNamePreserveTones,
  stripVietnameseDiacritics,
} from "../utils/vietnamese-match";

export const DEFAULT_SPCK_STUDENT_THUMBNAIL_DRIVE_URL =
  "https://drive.google.com/drive/folders/1FmMyv6YkfeJ6mCgSs1_gDxZGyUI3pXvs";

export const DEFAULT_SPCK_STUDENT_THUMBNAIL_FOLDER_ID =
  "1FmMyv6YkfeJ6mCgSs1_gDxZGyUI3pXvs";

export const ACTIVE_GDRIVE_THUMB_MANIFEST = ".active_gdrive_thumb.json";
export const MAX_DRIVE_THUMBNAIL_BYTES = 20 * 1024 * 1024;
const OWNER_UPLOADS_DIR_NAME = "_spck_owner_uploads";
const VALID_DRIVE_IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp"]);

export interface DriveEntryItem {
  id: string;
  name: string;
  isFolder: boolean;
}

export interface DriveThumbTestProvider {
  listFolder: (folderId: string) => Promise<DriveEntryItem[] | null>;
  downloadFile: (fileId: string) => Promise<Buffer | null>;
}

export interface DrivePhotoStudentMatchResult {
  matchedByStudentId: Map<
    string,
    {
      file: DriveEntryItem;
      tier: "PASS_1A_TONED" | "PASS_1B_ASCII" | "PASS_1C_SINGLE" | "PASS_2_UNIQUE_GIVEN";
      score: number;
      matchWarning?: string;
    }
  >;
  unmatchedFiles: DriveEntryItem[];
  ambiguousWarnings: string[];
  ambiguousReasonByStudentId: Map<string, string>;
  inactiveClaimedFiles: Array<{ fileName: string; studentName: string }>;
}

export interface StudentDriveThumbSyncItemResult {
  studentId: string;
  fullName: string;
  status: "APPLIED_DRIVE" | "CACHED_DRIVE" | "FALLBACK_MINDX_LOGO" | "KEPT_MANUAL_OWNER" | "SKIPPED" | "FAILED";
  thumbnailPath: string;
  matchedFileName?: string;
  driveFileId?: string;
  matchTier?: string;
  matchWarning?: string;
  errorMessage?: string;
}

export interface ClassDriveThumbSyncResult {
  classId: string;
  driveFolderUrl: string;
  driveFolderId: string;
  classSubfolderFound: boolean;
  classSubfolderId?: string;
  classSubfolderName?: string;
  totalProcessed: number;
  matchedFromDriveCount: number;
  downloadedCount: number;
  reusedCachedCount: number;
  fallbackLogoCount: number;
  keptManualOwnerCount: number;
  failedCount: number;
  warnings: string[];
  results: StudentDriveThumbSyncItemResult[];
}

export interface ActiveGdriveThumbManifest {
  version: number;
  status: "ACTIVE" | "NONE";
  activeFileName: string | null;
  fileId?: string;
  sourceFileName?: string;
  updatedAt: string;
}

class DriveThumbStoppedError extends Error {
  readonly isDriveThumbStopped = true;
  constructor(
    message = "Đã dừng đồng bộ ảnh bìa Google Drive theo lệnh Dừng khẩn cấp (Stop Bot)."
  ) {
    super(message);
    this.name = "DriveThumbStoppedError";
  }
}

function isDriveThumbStoppedError(err: unknown): boolean {
  return (
    err instanceof DriveThumbStoppedError ||
    Boolean(
      err &&
        typeof err === "object" &&
        (err as { isDriveThumbStopped?: boolean }).isDriveThumbStopped === true
    )
  );
}

function getCurrentDriveStopEpoch(): number {
  const queueEpoch = Number(taskQueue.getStatus().stopEpoch ?? 0);
  const procEpoch = (process as unknown as { __mindxQueueStopEpoch?: number })
    ?.__mindxQueueStopEpoch;
  if (typeof procEpoch === "number" && Number.isFinite(procEpoch)) {
    return Math.max(queueEpoch, procEpoch);
  }
  return queueEpoch;
}

function assertDriveThumbNotStopped(expectedStopEpoch?: number): void {
  const status = taskQueue.getStatus();
  const procStopped =
    (process as unknown as { __mindxQueueStopped?: boolean })?.__mindxQueueStopped === true;
  const epochChanged =
    typeof expectedStopEpoch === "number" &&
    getCurrentDriveStopEpoch() !== expectedStopEpoch;
  if (status.isStopped || procStopped || epochChanged) {
    throw new DriveThumbStoppedError();
  }
}

const HTML_NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  agrave: "à",
  aacute: "á",
  acirc: "â",
  atilde: "ã",
  egrave: "è",
  eacute: "é",
  ecirc: "ê",
  igrave: "ì",
  iacute: "í",
  ograve: "ò",
  oacute: "ó",
  ocirc: "ô",
  otilde: "õ",
  ugrave: "ù",
  uacute: "ú",
  yacute: "ý",
  Agrave: "À",
  Aacute: "Á",
  Acirc: "Â",
  Atilde: "Ã",
  Egrave: "È",
  Eacute: "É",
  Ecirc: "Ê",
  Igrave: "Ì",
  Iacute: "Í",
  Ograve: "Ò",
  Oacute: "Ó",
  Ocirc: "Ô",
  Otilde: "Õ",
  Ugrave: "Ù",
  Uacute: "Ú",
  Yacute: "Ý",
};

export function decodeHtmlEntities(input: string): string {
  return String(input || "")
    .replace(/&([a-zA-Z]+);/g, (full, name) =>
      name in HTML_NAMED_ENTITIES ? HTML_NAMED_ENTITIES[name] : full
    )
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const cp = Number.parseInt(hex, 16);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : "";
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      const cp = Number.parseInt(dec, 10);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : "";
    });
}

/**
 * Parses Google Drive's `embeddedfolderview?id=<ID>#list` HTML into structured items.
 * Returns:
 * - `DriveEntryItem[]` (including empty `[]`) when the folder is publicly readable (`class="flip-entries"` exists)
 * - `null` when Google Drive returns a login wall, error page, or unexpected HTML (triggers Tier 2 browser fallback).
 */
export function parseDriveEmbeddedFolderHtml(html: string): DriveEntryItem[] | null {
  const raw = String(html || "");
  if (
    !raw ||
    !/class=["'](?:[^"']*\s)?flip-entries(?:\s[^"']*)?["']/i.test(raw)
  ) {
    return null;
  }

  const items: DriveEntryItem[] = [];
  const seenIds = new Set<string>();
  const entryStartRegex =
    /<div\b(?=[^>]*\bclass=["'](?:[^"']*\s)?flip-entry(?:\s[^"']*)?["'])(?=[^>]*\bid=["']entry-([a-zA-Z0-9_-]{10,120})["'])[^>]*>/gi;
  const entryStarts = Array.from(raw.matchAll(entryStartRegex));

  for (let i = 0; i < entryStarts.length; i++) {
    const m = entryStarts[i];
    const id = String(m[1] || "").trim();
    const blockStart = (m.index ?? 0) + m[0].length;
    const blockEnd =
      i + 1 < entryStarts.length
        ? entryStarts[i + 1].index ?? raw.length
        : raw.length;
    const block = raw.slice(blockStart, blockEnd);
    if (!id || seenIds.has(id)) continue;

    const titleMatch = block.match(
      /<div\b[^>]*\bclass=["'](?:[^"']*\s)?flip-entry-title(?:\s[^"']*)?["'][^>]*>([\s\S]*?)<\/div>/i
    );
    const rawTitle = titleMatch ? titleMatch[1].replace(/<[^>]+>/g, "") : "";
    const name = decodeHtmlEntities(rawTitle).trim();
    if (!name) continue;

    const isFolderHref =
      new RegExp(`drive\\.google\\.com\\/drive\\/(?:u\\/\\d+\\/)?folders\\/${id}`, "i").test(
        block
      ) || /aria-label=["'][^"']*(?:Folder|Thư mục)[^"']*["']/i.test(block);
    const isFileHref = new RegExp(`drive\\.google\\.com\\/file\\/d\\/${id}`, "i").test(block);
    const isFolder = isFolderHref && !isFileHref;

    seenIds.add(id);
    items.push({ id, name, isFolder });
  }

  return items;
}

export async function listPublicDriveFolderHttp(folderId: string): Promise<DriveEntryItem[] | null> {
  const cleanId = extractDriveFolderId(folderId);
  const url = `https://drive.google.com/embeddedfolderview?id=${encodeURIComponent(cleanId)}#list`;
  try {
    const resp = await fetch(url, {
      redirect: "follow",
      signal: AbortSignal.timeout(15_000),
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
      },
    });
    if (!resp.ok) return null;
    const html = await resp.text();
    if (
      resp.url.includes("accounts.google.com") ||
      /<title>\s*(?:Sign in|Đăng nhập)/i.test(html)
    ) {
      return null;
    }
    return parseDriveEmbeddedFolderHtml(html);
  } catch {
    return null;
  }
}

export function detectImageExtensionFromMagicBytes(buf: Buffer): ".png" | ".jpg" | ".webp" | null {
  if (!buf || buf.length < 16) return null;
  if (
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return ".png";
  }
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return ".jpg";
  }
  if (
    buf.toString("ascii", 0, 4) === "RIFF" &&
    buf.toString("ascii", 8, 12) === "WEBP"
  ) {
    return ".webp";
  }
  return null;
}

export function validateDownloadedDriveImageBuffer(
  buf: Buffer,
  fileName: string
): { valid: boolean; detectedExt?: ".png" | ".jpg" | ".webp"; reason?: string } {
  if (!buf || buf.length <= 32) {
    return { valid: false, reason: "Tệp ảnh tải về rỗng hoặc quá nhỏ." };
  }
  if (buf.length > MAX_DRIVE_THUMBNAIL_BYTES) {
    return { valid: false, reason: "Tệp ảnh vượt quá giới hạn 20MB." };
  }
  const detectedExt = detectImageExtensionFromMagicBytes(buf);
  if (!detectedExt) {
    return {
      valid: false,
      reason: `Tệp '${fileName}' không có chữ ký nhị phân ảnh hợp lệ (.png/.jpg/.webp).`,
    };
  }
  const mediaCheck = parseMediaBuffer(buf, `${path.parse(fileName).name}${detectedExt}`, detectedExt);
  if (!mediaCheck.success) {
    return {
      valid: false,
      reason: `Tệp ảnh '${fileName}' bị hỏng cấu trúc (${mediaCheck.errorReason || "PARSE_ERROR"}).`,
    };
  }
  return { valid: true, detectedExt };
}

export async function downloadPublicDriveImageHttp(fileId: string): Promise<Buffer | null> {
  const cleanFileId = String(fileId || "").trim();
  if (!cleanFileId || !/^[a-zA-Z0-9_-]{10,120}$/.test(cleanFileId)) {
    return null;
  }
  const candidateUrls = [
    `https://drive.google.com/uc?export=download&id=${encodeURIComponent(cleanFileId)}&confirm=t`,
    `https://lh3.googleusercontent.com/d/${encodeURIComponent(cleanFileId)}=s0`,
  ];

  for (const url of candidateUrls) {
    try {
      const resp = await fetch(url, {
        redirect: "follow",
        signal: AbortSignal.timeout(25_000),
        headers: {
          "User-Agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
        },
      });
      if (!resp.ok) {
        await resp.body?.cancel().catch(() => {});
        continue;
      }
      const contentType = String(resp.headers.get("content-type") || "").toLowerCase();
      if (contentType.includes("text/html") || contentType.includes("svg")) {
        await resp.body?.cancel().catch(() => {});
        continue;
      }
      const contentLengthHeader = Number(resp.headers.get("content-length") || 0);
      if (
        Number.isFinite(contentLengthHeader) &&
        contentLengthHeader > MAX_DRIVE_THUMBNAIL_BYTES
      ) {
        await resp.body?.cancel().catch(() => {});
        continue;
      }

      let buf: Buffer | null = null;
      if (resp.body && typeof resp.body.getReader === "function") {
        const reader = resp.body.getReader();
        const chunks: Buffer[] = [];
        let totalBytes = 0;
        let exceeded = false;
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value || value.byteLength === 0) continue;
          totalBytes += value.byteLength;
          if (totalBytes > MAX_DRIVE_THUMBNAIL_BYTES) {
            exceeded = true;
            await reader.cancel().catch(() => {});
            break;
          }
          chunks.push(Buffer.from(value));
        }
        if (exceeded) continue;
        buf = Buffer.concat(chunks, totalBytes);
      } else {
        const arr = await resp.arrayBuffer();
        if (arr.byteLength > MAX_DRIVE_THUMBNAIL_BYTES) continue;
        buf = Buffer.from(arr);
      }

      if (buf && buf.length > 32 && buf.length <= MAX_DRIVE_THUMBNAIL_BYTES) {
        if (detectImageExtensionFromMagicBytes(buf)) {
          return buf;
        }
      }
    } catch {
      // Try next URL
    }
  }
  return null;
}

const DRIVE_PROGRAM_TRACK_TOKENS = new Set([
  "C4K",
  "ROB",
  "C4T",
  "KID",
  "KIDS",
  "TEENS",
  "STEM",
  "STEAM",
]);

const DRIVE_KNOWN_CAMPUS_TOKENS = new Set([
  "VT",
  "VTA",
  "VTU",
  "HN",
  "HNI",
  "HCM",
  "TPHCM",
  "SG",
  "DN",
  "DNG",
  "HP",
  "HPG",
  "CT",
  "CTO",
  "BH",
  "BD",
  "NT",
  "NTR",
  "HUE",
  "QN",
  "TH",
  "NA",
  "DL",
  "BMT",
  "BN",
  "BG",
  "HD",
  "NB",
  "ND",
  "TB",
  "VP",
  "TN",
  "PT",
  "KH",
  "BR",
  "LA",
  "TG",
  "VL",
  "AG",
  "KG",
  "CM",
  "GL",
  "LD",
  "BP",
  "ONL",
  "ONLINE",
]);

const DRIVE_NON_CAMPUS_DESCRIPTOR_TOKENS = new Set([
  "LOP",
  "CLASS",
  "ANH",
  "HINH",
  "SPCK",
  "DEMO",
  "DAY",
  "HOC",
  "VIEN",
  "SINH",
  "HV",
  "HS",
  "BIA",
  "POSTER",
  "PHOTO",
  "THUMB",
  "THUMBNAIL",
  "KHOA",
  "THU",
  "MUC",
  "FOLDER",
  "NHOM",
  "TEAM",
  "TEST",
  "NEW",
  "OLD",
  "COPY",
  "FINAL",
  "BACKUP",
  "BAK",
  "TMP",
  "TEMP",
  "NAM",
  "THANG",
  "BUOI",
  "KHOI",
  "DOT",
  "CA",
  "CHIEU",
  "SANG",
  "TOI",
  "MINDX",
  "CO",
  "SO",
  "QUAN",
  "TECH",
  "SCHOOL",
  "ACADEMY",
  "CN",
  "CHU",
  "NHAT",
  "NGAY",
  "TUAN",
  "CUOI",
  "SAN",
  "PHAM",
  "CHUONG",
  "TRINH",
  "LAP",
  "ROBOTICS",
  "CODING",
  "GAME",
  "WEB",
  "AI",
  "PYTHON",
  "SCRATCH",
  "PROJECT",
  "ARCHIVE",
  "DATA",
  "FILE",
  "FILES",
  "IMG",
  "IMAGE",
  "IMAGES",
  "PIC",
  "PICS",
  "AVATAR",
  "COVER",
  "BANNER",
  "PROFILE",
  "THAY",
  "GV",
  "TA",
  "MENTOR",
  "MR",
  "MS",
  "MRS",
  "MISS",
  "PHONG",
  "ROOM",
]);

const DRIVE_COHORT_VARIANT_SUFFIX_TOKENS = new Set([
  "HB",
  "HYBRID",
  "ON",
  "ONL",
  "ONLINE",
  "OFF",
  "OFFLINE",
  "VIP",
  "PRO",
  "PLUS",
  "ADV",
  "ADVANCED",
  "INT",
  "INTENSIVE",
  "BAS",
  "BASIC",
  "1V1",
  "1K1",
  "1ON1",
  "PREM",
  "PREMIUM",
  "STD",
  "STANDARD",
  "REG",
  "REGULAR",
  "EXT",
  "EXTRA",
  "SPEC",
  "SPECIAL",
  "BL",
  "BILINGUAL",
  "EN",
  "ENG",
  "ENGLISH",
]);

const DRIVE_STRONG_COHORT_VARIANT_TOKENS = new Set([
  "HB",
  "HYBRID",
  "ONL",
  "ONLINE",
  "OFF",
  "OFFLINE",
  "VIP",
  "PRO",
  "1V1",
  "1K1",
  "1ON1",
  "INTENSIVE",
  "BILINGUAL",
  "ADVANCED",
  "PREMIUM",
]);

function normalizeDriveClassFolderCode(rawName: string): {
  upperAscii: string;
  hyphenCode: string;
  tokens: string[];
} {
  let clean = stripVietnameseDiacritics(String(rawName || ""))
    .toUpperCase()
    .trim();
  clean = clean.replace(/^(?:LOP|CLASS)\s*[-_:]*\s*/i, "");
  const hyphenCode = clean
    .replace(/[^A-Z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  const tokens = hyphenCode.split("-").filter(Boolean);
  return { upperAscii: clean, hyphenCode, tokens };
}

const DRIVE_CAMPUS_TOKEN_REGEX = /^[A-Z][A-Z0-9]{1,5}$/;
const DRIVE_ALPHANUMERIC_DISTRICT_CAMPUS_REGEX =
  /^(?:Q|D|CS|HN|HCM|SG|VT|DN|HP|CT|BT|TD|CG|TX|DD|HK|BD|BH|GV|TB|TP|PN|LB|HM|HBT|NTL|BTL|HD|NT|DL|QN|TH|BR|HNI|DNG|HPG|CTO)\d{1,2}$/;
const DRIVE_NON_COURSE_DESCRIPTOR_WITH_NUM_REGEX =
  /^(?:BUOI|NHOM|DOT|KHOA|THANG|NAM|CA|SPCK|DEMO|LOP|CLASS|TEAM|PART|PHAN|TUAN|NGAY|HK|KY|VER|REV|COPY|TEST|HV|HS)\d+$/;

function escapeDriveRegexLiteral(input: string): string {
  return input.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isExplicitMindxCampusToken(token: string): boolean {
  if (!token) return false;
  if (DRIVE_PROGRAM_TRACK_TOKENS.has(token)) return false;
  if (DRIVE_NON_CAMPUS_DESCRIPTOR_TOKENS.has(token)) return false;
  return (
    DRIVE_KNOWN_CAMPUS_TOKENS.has(token) ||
    DRIVE_ALPHANUMERIC_DISTRICT_CAMPUS_REGEX.test(token)
  );
}

function isPlausibleCampusToken(token: string): boolean {
  if (!token) return false;
  if (DRIVE_PROGRAM_TRACK_TOKENS.has(token)) return false;
  if (DRIVE_NON_CAMPUS_DESCRIPTOR_TOKENS.has(token)) return false;
  return (
    DRIVE_KNOWN_CAMPUS_TOKENS.has(token) ||
    DRIVE_CAMPUS_TOKEN_REGEX.test(token)
  );
}

function parseDriveClassCodeParts(classId: string): {
  fullCode: string;
  tailCode: string;
  shortCode: string;
  campus: string | null;
  track: string | null;
  suffixTokens: string[];
  allTokens: string[];
} {
  const base = extractSpckClassFolderCode(classId);
  const { hyphenCode, tokens } = normalizeDriveClassFolderCode(classId);
  const fullCode = hyphenCode || base.fullCode;
  if (!fullCode) {
    return {
      fullCode: "",
      tailCode: "",
      shortCode: "",
      campus: null,
      track: null,
      suffixTokens: [],
      allTokens: [],
    };
  }

  // Case 1: Explicit track token present (e.g. `VT-C4K-GI31`, `Q7-C4K-GI31`, `HN1-C4K-GI31`,
  // `HCM2-ROB-ARMB13`, `CS2-C4K-CSA04-HB`, `C4K-GI30`, `VT-C4K-V3928-F07`).
  const trackIdx = tokens.findIndex((tok) => DRIVE_PROGRAM_TRACK_TOKENS.has(tok));
  if (trackIdx >= 0 && trackIdx + 1 < tokens.length) {
    const track = tokens[trackIdx];
    const campusCand = trackIdx > 0 ? tokens[0] : "";
    const campus =
      campusCand && isPlausibleCampusToken(campusCand) ? campusCand : null;
    const courseTokens = tokens.slice(trackIdx + 1);
    const shortCode = courseTokens[0] || base.shortCode;
    const tailCode = courseTokens.join("-") || base.tailCode;
    const suffixTokens = courseTokens.slice(1);
    return { fullCode, tailCode, shortCode, campus, track, suffixTokens, allTokens: tokens };
  }

  // Case 2: No explicit track token, leading campus prefix before a course code token
  // (e.g. `VT-JSB16`, `Q7-JSB16`, `HN1-JSB16`, `D7-CSA04-HB`, `BT1-GI31`, `TD2-GI31`).
  if (
    tokens.length >= 2 &&
    isPlausibleCampusToken(tokens[0]) &&
    /^[A-Z]{2,8}\d{1,4}[A-Z]?$/.test(tokens[1])
  ) {
    const campus = tokens[0];
    const courseTokens = tokens.slice(1);
    const shortCode = courseTokens[0];
    const tailCode = courseTokens.join("-");
    const suffixTokens = courseTokens.slice(1);
    return { fullCode, tailCode, shortCode, campus, track: null, suffixTokens, allTokens: tokens };
  }

  // Case 3: Fallback to `extractSpckClassFolderCode`
  const shortNorm = base.shortCode
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .split("-")[0];
  const courseIdx = shortNorm ? tokens.indexOf(shortNorm) : -1;
  const prefixTokens = courseIdx > 0 ? tokens.slice(0, courseIdx) : [];
  const suffixTokens = courseIdx >= 0 ? tokens.slice(courseIdx + 1) : [];
  const track =
    prefixTokens.find((tok) => DRIVE_PROGRAM_TRACK_TOKENS.has(tok)) || null;
  const firstTok = prefixTokens[0] || "";
  const campus = firstTok && isPlausibleCampusToken(firstTok) ? firstTok : null;
  return {
    fullCode,
    tailCode: base.tailCode,
    shortCode: base.shortCode,
    campus,
    track,
    suffixTokens,
    allTokens: tokens,
  };
}

function detectDriveFolderConflictsAroundMatch(params: {
  upperAscii: string;
  folderTokens: string[];
  matchStartIdx: number;
  targetTokens: string[];
  classCampus: string | null;
  classTrack: string | null;
  shortCode: string;
  classSuffixTokens: Set<string>;
  classAllTokens: Set<string>;
}): {
  hasCampusConflict: boolean;
  hasTrackConflict: boolean;
  hasCohortSuffixConflict: boolean;
  hasForeignClassConflict: boolean;
} {
  const {
    upperAscii,
    folderTokens,
    matchStartIdx,
    targetTokens,
    classCampus,
    classTrack,
    shortCode,
    classSuffixTokens,
    classAllTokens,
  } = params;
  const matchEndIdx = matchStartIdx + targetTokens.length;
  const beforeTokens = folderTokens.slice(0, matchStartIdx);
  const afterTokens = folderTokens.slice(matchEndIdx);

  let hasCampusConflict = false;
  let hasTrackConflict = false;
  let hasCohortSuffixConflict = false;
  let hasForeignClassConflict = false;

  const inspectSegmentForGlobalConflicts = (segment: string[]) => {
    for (let i = 0; i < segment.length; i++) {
      const tok = segment[i];
      const nextTok = segment[i + 1] || "";
      const nextNextTok = segment[i + 2] || "";

      // Catch split campus notations like `Q.7`, `Quận 7`, `D.7`, `CS 2`, `Cơ sở 2`
      if (
        (tok === "Q" || tok === "D" || tok === "CS" || tok === "QUAN") &&
        /^\d{1,2}$/.test(nextTok)
      ) {
        const composed = `${tok === "QUAN" ? "Q" : tok}${nextTok}`;
        if (classCampus && composed !== classCampus) {
          hasCampusConflict = true;
        }
        i += 1;
        continue;
      }
      if (tok === "CO" && nextTok === "SO" && /^\d{1,2}$/.test(nextNextTok)) {
        const composed = `CS${nextNextTok}`;
        if (classCampus && composed !== classCampus) {
          hasCampusConflict = true;
        }
        i += 2;
        continue;
      }

      if (DRIVE_PROGRAM_TRACK_TOKENS.has(tok)) {
        if (classTrack && tok !== classTrack) {
          hasTrackConflict = true;
        }
        continue;
      }

      if (isExplicitMindxCampusToken(tok)) {
        if (classCampus && tok !== classCampus) {
          hasCampusConflict = true;
        }
        continue;
      }

      if (DRIVE_STRONG_COHORT_VARIANT_TOKENS.has(tok) && !classSuffixTokens.has(tok)) {
        hasCohortSuffixConflict = true;
        continue;
      }

      if (DRIVE_NON_CAMPUS_DESCRIPTOR_TOKENS.has(tok)) {
        continue;
      }

      // Catch merged/multi-class folders carrying a SECOND distinct MindX course code
      // (e.g. `VT-C4K-GI38 & VT-C4K-GI39`, `GI38 / JSB16`)
      if (
        /^[A-Z]{2,8}\d{1,4}[A-Z]?$/.test(tok) &&
        !DRIVE_COHORT_VARIANT_SUFFIX_TOKENS.has(tok) &&
        !DRIVE_NON_COURSE_DESCRIPTOR_WITH_NUM_REGEX.test(tok) &&
        tok !== shortCode &&
        !classAllTokens.has(tok)
      ) {
        hasForeignClassConflict = true;
      }
    }
  };

  // Scan ALL tokens both BEFORE and AFTER the matched class code
  inspectSegmentForGlobalConflicts(beforeTokens);
  inspectSegmentForGlobalConflicts(afterTokens);

  // Structural unknown-campus prefix check BEFORE match (e.g. `XY-C4K-GI31`, `Lớp XY-GI31`,
  // `XY - Lớp GI31`, `XY GI31`), skipping tracks & descriptor words like `Lớp`/`Class`.
  if (matchStartIdx > 0) {
    let idx = matchStartIdx - 1;
    let seenTrackBefore = false;
    let seenDescriptorBefore = false;
    while (idx >= 0) {
      const tok = folderTokens[idx];
      if (DRIVE_PROGRAM_TRACK_TOKENS.has(tok)) {
        seenTrackBefore = true;
        idx--;
        continue;
      }
      if (DRIVE_NON_CAMPUS_DESCRIPTOR_TOKENS.has(tok)) {
        seenDescriptorBefore = true;
        idx--;
        continue;
      }
      break;
    }
    if (idx >= 0) {
      const cand = folderTokens[idx];
      if (cand && isPlausibleCampusToken(cand) && !isExplicitMindxCampusToken(cand)) {
        const isTightPairFolder =
          idx === 0 && folderTokens.length === matchEndIdx;
        const firstMatchedTok = targetTokens[0] || "";
        const isDirectlyHyphenAttachedBefore =
          Boolean(firstMatchedTok) &&
          new RegExp(
            `(?:^|[^A-Z0-9])${escapeDriveRegexLiteral(cand)}[-_]${escapeDriveRegexLiteral(
              firstMatchedTok
            )}(?:$|[^A-Z0-9])`
          ).test(upperAscii);
        const isLeadingBeforeDescriptor =
          idx === 0 && seenDescriptorBefore && /^[A-Z]{2,4}\d{0,2}$/.test(cand);
        if (
          seenTrackBefore ||
          isTightPairFolder ||
          isDirectlyHyphenAttachedBefore ||
          isLeadingBeforeDescriptor
        ) {
          if (classCampus && cand !== classCampus) {
            hasCampusConflict = true;
          }
        }
      }
    }
  }

  // Cohort / track variant suffix guard AFTER match:
  // Reject attached cohort suffixes like `VT-C4K-GI33-HB`, `GI33-HB`, `GI33-ON`, `GI33-OFF`,
  // `GI33-VIP`, `GI33-PRO`, `GI33-A` as well as trailing cohort tokens like `GI33 (HB)` / `GI33 - HB`
  // whenever `classId` does not itself carry that suffix!
  if (afterTokens.length > 0) {
    const afterFirst = afterTokens[0];
    const lastMatchedTok = targetTokens[targetTokens.length - 1] || "";
    const isDirectlyHyphenAttachedAfter =
      Boolean(lastMatchedTok) &&
      new RegExp(
        `(?:^|[^A-Z0-9])${escapeDriveRegexLiteral(lastMatchedTok)}[-_]${escapeDriveRegexLiteral(
          afterFirst
        )}(?:$|[^A-Z0-9])`
      ).test(upperAscii);

    if (isDirectlyHyphenAttachedAfter) {
      const isBenignAttachedSuffix =
        DRIVE_NON_CAMPUS_DESCRIPTOR_TOKENS.has(afterFirst) ||
        /^(?:19|20)\d{2}$/.test(afterFirst) ||
        (Boolean(classCampus) && afterFirst === classCampus) ||
        classSuffixTokens.has(afterFirst);
      if (!isBenignAttachedSuffix) {
        if (isExplicitMindxCampusToken(afterFirst)) {
          if (classCampus && afterFirst !== classCampus) {
            hasCampusConflict = true;
          }
        } else {
          hasCohortSuffixConflict = true;
        }
      }
    } else if (
      DRIVE_COHORT_VARIANT_SUFFIX_TOKENS.has(afterFirst) &&
      !classSuffixTokens.has(afterFirst) &&
      !(afterFirst === "ON" && afterTokens[1] === "TAP")
    ) {
      hasCohortSuffixConflict = true;
    }

    for (let i = 1; i < afterTokens.length; i++) {
      const tok = afterTokens[i];
      if (
        DRIVE_STRONG_COHORT_VARIANT_TOKENS.has(tok) &&
        !classSuffixTokens.has(tok)
      ) {
        hasCohortSuffixConflict = true;
      }
    }
  }

  // Symmetric check: if `classId` carries explicit cohort suffix(es) (e.g. `VT-C4K-CSA04-HB`)
  // and the folder explicitly specifies the full campus prefix WITHOUT those suffix tokens
  // (e.g. `VT-C4K-CSA04`), reject so the `-HB` class does not silently grab the base class folder.
  if (classSuffixTokens.size > 0 && classCampus && beforeTokens.includes(classCampus)) {
    const targetTokenSet = new Set(targetTokens);
    const allTokensAfterStart = new Set(folderTokens.slice(matchStartIdx));
    for (const reqSuffix of classSuffixTokens) {
      if (!targetTokenSet.has(reqSuffix) && !allTokensAfterStart.has(reqSuffix)) {
        hasCohortSuffixConflict = true;
      }
    }
  }

  return {
    hasCampusConflict,
    hasTrackConflict,
    hasCohortSuffixConflict,
    hasForeignClassConflict,
  };
}

export interface DriveClassSubfolderResolution {
  status: "MATCHED" | "NOT_FOUND" | "AMBIGUOUS";
  folder: DriveEntryItem | null;
  candidates: DriveEntryItem[];
  rejectedOtherCampusFolders: DriveEntryItem[];
  rejectedIncompatibleFolders?: DriveEntryItem[];
}

/**
 * Resolves a Google Drive class subfolder for `classId` with strict campus, track,
 * cohort-suffix, token-boundary, and ambiguity enforcement (`F09` / `G09`).
 * - Scans ALL tokens BEFORE and AFTER the matched class code: rejects any conflicting campus
 *   anywhere in the folder name (`HN-C4K-GI31`, `Q7-C4K-GI36`, `Q7 - Lớp GI37`, `GI34 - Q7`,
 *   `C4K-GI35 - HN`, `GI38 (HCM2)`, `CS2`, `D7`, `BT1`, `TD2`, etc.).
 * - Rejects cohort/variant suffixes not present in `classId` (`VT-C4K-GI33-HB`, `-ON`, `-OFF`,
 *   `-VIP`, `-PRO`) and merged multi-class folders.
 * - Still allows valid unprefixed short/descriptive names (`GI30`, `C4K-GI30`,
 *   `Lớp GI30 - Demo Day`, `2026 - C4K-GI30`, `1. GI30`).
 * - Explicitly distinguishes `AMBIGUOUS` (2+ matching folders) from `NOT_FOUND`.
 */
export function resolveDriveClassSubfolder(
  classId: string,
  subfolders: DriveEntryItem[]
): DriveClassSubfolderResolution {
  const {
    shortCode,
    tailCode,
    fullCode,
    campus: classCampus,
    track: classTrack,
    suffixTokens,
    allTokens,
  } = parseDriveClassCodeParts(classId);
  if (!fullCode) {
    return {
      status: "NOT_FOUND",
      folder: null,
      candidates: [],
      rejectedOtherCampusFolders: [],
      rejectedIncompatibleFolders: [],
    };
  }

  const classSuffixTokens = new Set(suffixTokens);
  const classAllTokens = new Set(allTokens);

  const seenFolderIds = new Set<string>();
  const onlyFolders: DriveEntryItem[] = [];
  for (const item of subfolders || []) {
    if (!item || !item.isFolder || !item.name) continue;
    const dedupeKey = item.id ? `id:${item.id}` : `name:${item.name}`;
    if (seenFolderIds.has(dedupeKey)) continue;
    seenFolderIds.add(dedupeKey);
    onlyFolders.push(item);
  }
  if (onlyFolders.length === 0) {
    return {
      status: "NOT_FOUND",
      folder: null,
      candidates: [],
      rejectedOtherCampusFolders: [],
      rejectedIncompatibleFolders: [],
    };
  }

  const normalizedFolders = onlyFolders.map((item) => ({
    item,
    ...normalizeDriveClassFolderCode(item.name),
  }));

  const exactCandidates = Array.from(
    new Set(
      [fullCode, tailCode, shortCode]
        .map((c) =>
          c
            .toUpperCase()
            .replace(/[^A-Z0-9]+/g, "-")
            .replace(/^-+|-+$/g, "")
        )
        .filter(Boolean)
    )
  );

  const rejectedOtherCampusMap = new Map<string, DriveEntryItem>();
  const rejectedIncompatibleMap = new Map<string, DriveEntryItem>();

  // Tier 1: Exact normalized code match (`fullCode` -> `tailCode` -> `shortCode`)
  for (const targetCode of exactCandidates) {
    const exactMatches = normalizedFolders.filter(
      (f) => f.hyphenCode === targetCode
    );
    if (exactMatches.length === 1) {
      return {
        status: "MATCHED",
        folder: exactMatches[0].item,
        candidates: [exactMatches[0].item],
        rejectedOtherCampusFolders: Array.from(rejectedOtherCampusMap.values()),
        rejectedIncompatibleFolders: Array.from(rejectedIncompatibleMap.values()),
      };
    }
    if (exactMatches.length > 1) {
      return {
        status: "AMBIGUOUS",
        folder: null,
        candidates: exactMatches.map((m) => m.item),
        rejectedOtherCampusFolders: Array.from(rejectedOtherCampusMap.values()),
        rejectedIncompatibleFolders: Array.from(rejectedIncompatibleMap.values()),
      };
    }
  }

  // Tier 2: Whole-token boundary match (e.g. "Lớp GA38 - Demo Day", "C4K-GI30")
  // Reject any candidate carrying a conflicting campus (before OR after match), conflicting track,
  // extra cohort/variant suffix (`-HB`, `-ON`, `-OFF`, `-VIP`, `-PRO`), or foreign class code.
  for (const targetCode of exactCandidates) {
    const targetTokens = targetCode.split("-").filter(Boolean);
    if (targetTokens.length === 0) continue;

    const tokenBoundaryMatches = normalizedFolders.filter((f) => {
      if (f.tokens.length < targetTokens.length) return false;
      const matchIndices: number[] = [];
      for (let i = 0; i <= f.tokens.length - targetTokens.length; i++) {
        let allEq = true;
        for (let j = 0; j < targetTokens.length; j++) {
          if (f.tokens[i + j] !== targetTokens[j]) {
            allEq = false;
            break;
          }
        }
        if (allEq) matchIndices.push(i);
      }
      if (matchIndices.length === 0) return false;

      let hasCampusConflict = false;
      let hasOtherConflict = false;
      for (const startIdx of matchIndices) {
        const conflicts = detectDriveFolderConflictsAroundMatch({
          upperAscii: f.upperAscii,
          folderTokens: f.tokens,
          matchStartIdx: startIdx,
          targetTokens,
          classCampus,
          classTrack,
          shortCode,
          classSuffixTokens,
          classAllTokens,
        });
        if (conflicts.hasCampusConflict) {
          hasCampusConflict = true;
        }
        if (
          conflicts.hasTrackConflict ||
          conflicts.hasCohortSuffixConflict ||
          conflicts.hasForeignClassConflict
        ) {
          hasOtherConflict = true;
        }
      }
      if (hasCampusConflict) {
        rejectedOtherCampusMap.set(f.item.id || f.item.name, f.item);
        return false;
      }
      if (hasOtherConflict) {
        rejectedIncompatibleMap.set(f.item.id || f.item.name, f.item);
        return false;
      }
      return true;
    });

    if (tokenBoundaryMatches.length === 1) {
      return {
        status: "MATCHED",
        folder: tokenBoundaryMatches[0].item,
        candidates: [tokenBoundaryMatches[0].item],
        rejectedOtherCampusFolders: Array.from(rejectedOtherCampusMap.values()),
        rejectedIncompatibleFolders: Array.from(rejectedIncompatibleMap.values()),
      };
    }
    if (tokenBoundaryMatches.length > 1) {
      return {
        status: "AMBIGUOUS",
        folder: null,
        candidates: tokenBoundaryMatches.map((m) => m.item),
        rejectedOtherCampusFolders: Array.from(rejectedOtherCampusMap.values()),
        rejectedIncompatibleFolders: Array.from(rejectedIncompatibleMap.values()),
      };
    }
  }

  return {
    status: "NOT_FOUND",
    folder: null,
    candidates: [],
    rejectedOtherCampusFolders: Array.from(rejectedOtherCampusMap.values()),
    rejectedIncompatibleFolders: Array.from(rejectedIncompatibleMap.values()),
  };
}

/**
 * Matches a Google Drive subfolder to `classId` using strict token/code boundaries.
 * Prevents cross-class and cross-campus collisions such as `JSB15` vs `JSB16`,
 * `ARMA13` vs `ARMI13`, `PTA12` vs `PTI12`, or `VT-C4K-GI31` vs `HN-C4K-GI31`.
 */
export function matchDriveClassSubfolder(
  classId: string,
  subfolders: DriveEntryItem[]
): DriveEntryItem | null {
  return resolveDriveClassSubfolder(classId, subfolders).folder;
}

/**
 * Cleans a student photo filename on Google Drive into a clean person-name stem
 * while carefully preserving Vietnamese diacritics (e.g. removing `"ảnh"` only with
 * the `ả` diacritic or `"anh bia"`/`"anh hoc vien"` so `"Thế Anh"` is never truncated).
 */
export function cleanDrivePhotoStem(fileName: string, classId?: string): string {
  const ext = path.extname(String(fileName || ""));
  let stem = (ext ? fileName.slice(0, -ext.length) : String(fileName || ""))
    .normalize("NFC")
    .trim();

  // Strip Google Drive duplicate copy suffixes, versioning, separators, and leading sequence indices
  stem = stem
    .replace(/\s*\(\d+\)\s*$/u, "")
    .replace(/[-_|]+/g, " ")
    .replace(/(?:\s+(?:copy|final|edited|edit|ok|v\d+))+$/iu, "")
    .replace(/^\d{1,3}\s*[.\s]+\s*/u, "")
    .replace(/\s+/g, " ")
    .trim();

  // Strip explicit class code prefixes/suffixes
  if (classId) {
    const { shortCode, tailCode, fullCode } = extractSpckClassFolderCode(classId);
    const codeVariants = Array.from(new Set([fullCode, tailCode, shortCode].filter(Boolean))).sort(
      (a, b) => b.length - a.length
    );
    for (const code of codeVariants) {
      const escaped = code.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/-/g, "[-_\\s]*");
      stem = stem
        .replace(new RegExp(`^(?:l[ớo]p\\s*)?${escaped}(?:\\s*[:]\\s*|\\s+|$)`, "iu"), " ")
        .replace(new RegExp(`(?:^|\\s+|\\s*[:]\\s*)(?:l[ớo]p\\s*)?${escaped}$`, "iu"), " ");
    }
  }

  // Strip Vietnamese/English photo label keywords WITHOUT using ASCII `\b` (which breaks on diacritics)
  // and WITHOUT stripping given name "Anh" (only "ảnh" with diacritic `ả` or multi-word phrases).
  const keywordPattern =
    "(?:ảnh\\s*bìa|anh\\s*bia|ảnh\\s*đại\\s*diện|anh\\s*dai\\s*dien|ảnh\\s*học\\s*viên|anh\\s*hoc\\s*vien|ảnh\\s*học\\s*sinh|anh\\s*hoc\\s*sinh|ảnh\\s*cá\\s*nhân|anh\\s*ca\\s*nhan|học\\s*viên|hoc\\s*vien|học\\s*sinh|hoc\\s*sinh|demo\\s*day|thumbnail|thumb|spck|poster|demo|ảnh|lớp|lop|class)";
  const keywordRegex = new RegExp(`(?:^|\\s)${keywordPattern}(?=\\s|$)`, "giu");
  for (let pass = 0; pass < 3; pass++) {
    const next = stem.replace(keywordRegex, " ").replace(/\s+/g, " ").trim();
    if (next === stem) break;
    stem = next;
  }

  return stem;
}

function scoreNameTokenMatch(queryTokens: string[], fullTokens: string[]): number {
  if (queryTokens.length === 0 || fullTokens.length === 0) return 0;

  if (
    queryTokens.length === fullTokens.length &&
    queryTokens.every((t, idx) => t === fullTokens[idx])
  ) {
    return 100;
  }

  if (queryTokens.length >= 2 && queryTokens.length < fullTokens.length) {
    const suffix = fullTokens.slice(-queryTokens.length);
    if (queryTokens.every((t, idx) => t === suffix[idx])) {
      return 96 + Math.min(queryTokens.length, 3);
    }
  }

  // Ordered subsequence ending at the exact last token (given name)
  if (
    queryTokens.length >= 2 &&
    queryTokens[queryTokens.length - 1] === fullTokens[fullTokens.length - 1]
  ) {
    let qIdx = 0;
    for (let fIdx = 0; fIdx < fullTokens.length && qIdx < queryTokens.length; fIdx++) {
      if (fullTokens[fIdx] === queryTokens[qIdx]) {
        qIdx++;
      }
    }
    if (qIdx === queryTokens.length) {
      return 92;
    }
  }

  return 0;
}

/**
 * Matches Google Drive image files to a class's complete student roster (including inactive students,
 * so photos belonging to inactive students never mis-assign to active students sharing a given name).
 */
export function matchDrivePhotosToStudents(
  files: DriveEntryItem[],
  allClassStudents: StudentCandidate[],
  classId?: string
): DrivePhotoStudentMatchResult {
  const seenImageIds = new Set<string>();
  const imageFiles = (files || [])
    .filter((f) => {
      if (!f || f.isFolder || !f.id || !f.name) return false;
      if (seenImageIds.has(f.id)) return false;
      if (f.name.startsWith(".")) return false;
      if (f.name.toLowerCase() === "default-spck-thumbnail.png") return false;
      const ext = path.extname(f.name).toLowerCase();
      if (!VALID_DRIVE_IMAGE_EXTS.has(ext)) return false;
      seenImageIds.add(f.id);
      return true;
    })
    .sort(
      (a, b) =>
        a.name.localeCompare(b.name, "en") || a.id.localeCompare(b.id, "en")
    );

  const preparedStudents = (allClassStudents || [])
    .map((stu) => {
      const tonedTokens = normalizeVietnameseNamePreserveTones(stu.fullName)
        .split(" ")
        .filter(Boolean);
      const asciiTokens = normalizeVietnameseName(stu.fullName)
        .split(" ")
        .filter(Boolean);
      return {
        stu,
        isActive: stu.isActive !== 0,
        tonedTokens,
        asciiTokens,
        tonedGiven: tonedTokens[tonedTokens.length - 1] || "",
        asciiGiven: asciiTokens[asciiTokens.length - 1] || "",
      };
    })
    .filter((s) => s.tonedTokens.length > 0 && s.asciiTokens.length > 0);

  const tonedGivenCount = new Map<string, number>();
  const asciiGivenCount = new Map<string, number>();
  for (const s of preparedStudents) {
    tonedGivenCount.set(s.tonedGiven, (tonedGivenCount.get(s.tonedGiven) || 0) + 1);
    asciiGivenCount.set(s.asciiGiven, (asciiGivenCount.get(s.asciiGiven) || 0) + 1);
  }

  const preparedFiles = imageFiles.map((file) => {
    const cleaned = cleanDrivePhotoStem(file.name, classId);
    const tonedTokens = normalizeVietnameseNamePreserveTones(cleaned)
      .split(" ")
      .filter(Boolean);
    const asciiTokens = normalizeVietnameseName(cleaned).split(" ").filter(Boolean);
    return {
      file,
      cleaned,
      tonedTokens,
      asciiTokens,
      tonedGiven: tonedTokens[tonedTokens.length - 1] || "",
      asciiGiven: asciiTokens[asciiTokens.length - 1] || "",
    };
  });

  const matchedByStudentId: DrivePhotoStudentMatchResult["matchedByStudentId"] = new Map();
  const claimedStudentIds = new Set<string>();
  const claimedFileIds = new Set<string>();
  const ambiguousWarnings: string[] = [];
  const ambiguousReasonByStudentId = new Map<string, string>();
  const multiStudentAmbiguousByStuId = new Map<string, string>();
  const inactiveClaimedFiles: Array<{ fileName: string; studentName: string }> = [];

  const recordMatch = (
    stuEntry: (typeof preparedStudents)[number],
    file: DriveEntryItem,
    tier: "PASS_1A_TONED" | "PASS_1B_ASCII" | "PASS_1C_SINGLE" | "PASS_2_UNIQUE_GIVEN",
    score: number,
    matchWarning?: string
  ) => {
    claimedStudentIds.add(stuEntry.stu.studentId);
    claimedFileIds.add(file.id);
    if (stuEntry.isActive) {
      matchedByStudentId.set(stuEntry.stu.studentId, {
        file,
        tier,
        score,
        matchWarning,
      });
    } else {
      inactiveClaimedFiles.push({
        fileName: file.name,
        studentName: stuEntry.stu.fullName,
      });
    }
  };

  const recordAmbiguousFilesForStudent = (
    stuEntry: (typeof preparedStudents)[number],
    tiedFiles: DriveEntryItem[]
  ) => {
    const sid = stuEntry.stu.studentId;
    const sortedFiles = [...tiedFiles].sort(
      (a, b) => a.name.localeCompare(b.name, "en") || a.id.localeCompare(b.id, "en")
    );
    const fileDesc = sortedFiles
      .map((f) => `'${f.name}' (ID: ${f.id})`)
      .join(", ");
    const reason = `Có ${sortedFiles.length} tệp ảnh Drive cùng khớp học viên '${stuEntry.stu.fullName}' (${fileDesc}) nên bỏ qua không tự ghép để tránh chọn nhầm.`;
    if (stuEntry.isActive) {
      ambiguousWarnings.push(reason);
      ambiguousReasonByStudentId.set(sid, reason);
    }
    claimedStudentIds.add(sid);
    for (const f of sortedFiles) {
      claimedFileIds.add(f.id);
    }
  };

  // Pass 1A: Exact / ordered suffix toned Vietnamese match (>= 2 tokens)
  const pass1aCandidates: Array<{
    pf: (typeof preparedFiles)[number];
    stuEntry: (typeof preparedStudents)[number];
    score: number;
  }> = [];

  for (const pf of preparedFiles) {
    if (pf.tonedTokens.length < 2) continue;
    const scored = preparedStudents
      .map((stuEntry) => ({
        stuEntry,
        score: scoreNameTokenMatch(pf.tonedTokens, stuEntry.tonedTokens),
      }))
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score);

    if (scored.length === 0) continue;
    const topScore = scored[0].score;
    const tiedTop = scored.filter((x) => x.score === topScore);
    if (tiedTop.length > 1) {
      const warnMsg = `Ảnh '${pf.file.name}' khớp trùng nhiều học viên (${tiedTop
        .map((t) => t.stuEntry.stu.fullName)
        .join(", ")}) nên bỏ qua không tự ghép.`;
      ambiguousWarnings.push(warnMsg);
      for (const t of tiedTop) {
        if (!multiStudentAmbiguousByStuId.has(t.stuEntry.stu.studentId)) {
          multiStudentAmbiguousByStuId.set(t.stuEntry.stu.studentId, warnMsg);
        }
      }
      claimedFileIds.add(pf.file.id);
      continue;
    }
    pass1aCandidates.push({ pf, stuEntry: tiedTop[0].stuEntry, score: topScore });
  }

  // [F09 dupe-1/dupe-2] Group Pass 1A candidates by student: NEVER pick whichever duplicate Drive
  // file happened to appear first when 2+ distinct files tie for the same student's top score!
  const pass1aByStudent = new Map<string, typeof pass1aCandidates>();
  for (const cand of pass1aCandidates) {
    const sid = cand.stuEntry.stu.studentId;
    let list = pass1aByStudent.get(sid);
    if (!list) {
      list = [];
      pass1aByStudent.set(sid, list);
    }
    list.push(cand);
  }
  for (const [sid, cands] of pass1aByStudent.entries()) {
    if (claimedStudentIds.has(sid)) continue;
    const available = cands.filter((c) => !claimedFileIds.has(c.pf.file.id));
    if (available.length === 0) continue;
    available.sort(
      (a, b) =>
        b.score - a.score ||
        a.pf.file.name.localeCompare(b.pf.file.name, "en") ||
        a.pf.file.id.localeCompare(b.pf.file.id, "en")
    );
    const topScore = available[0].score;
    const tiedTopFiles = available.filter((c) => c.score === topScore);
    if (tiedTopFiles.length > 1) {
      recordAmbiguousFilesForStudent(
        tiedTopFiles[0].stuEntry,
        tiedTopFiles.map((c) => c.pf.file)
      );
      continue;
    }
    const winner = tiedTopFiles[0];
    recordMatch(winner.stuEntry, winner.pf.file, "PASS_1A_TONED", winner.score);
  }

  // Pass 1B: ASCII unaccented multi-token match (>= 2 tokens), checking ambiguity against ALL students
  // AND rejecting equal-top-score duplicate files for the same student.
  const pass1bCandidates: Array<{
    pf: (typeof preparedFiles)[number];
    stuEntry: (typeof preparedStudents)[number];
    score: number;
  }> = [];

  for (const pf of preparedFiles) {
    if (claimedFileIds.has(pf.file.id) || pf.asciiTokens.length < 2) continue;
    const scoredAll = preparedStudents
      .map((stuEntry) => ({
        stuEntry,
        score: scoreNameTokenMatch(pf.asciiTokens, stuEntry.asciiTokens),
      }))
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score);

    if (scoredAll.length === 0) continue;
    const topScore = scoredAll[0].score;
    const tiedTop = scoredAll.filter((x) => x.score === topScore);
    if (tiedTop.length > 1) {
      const warnMsg = `Ảnh không dấu '${pf.file.name}' có thể thuộc nhiều học viên (${tiedTop
        .map((t) => t.stuEntry.stu.fullName)
        .join(", ")}) nên giữ nguyên ảnh hiện tại để tránh nhầm.`;
      ambiguousWarnings.push(warnMsg);
      for (const t of tiedTop) {
        if (!multiStudentAmbiguousByStuId.has(t.stuEntry.stu.studentId)) {
          multiStudentAmbiguousByStuId.set(t.stuEntry.stu.studentId, warnMsg);
        }
      }
      claimedFileIds.add(pf.file.id);
      continue;
    }
    const target = tiedTop[0].stuEntry;
    if (!claimedStudentIds.has(target.stu.studentId)) {
      pass1bCandidates.push({ pf, stuEntry: target, score: topScore });
    }
  }

  const pass1bByStudent = new Map<string, typeof pass1bCandidates>();
  for (const cand of pass1bCandidates) {
    const sid = cand.stuEntry.stu.studentId;
    let list = pass1bByStudent.get(sid);
    if (!list) {
      list = [];
      pass1bByStudent.set(sid, list);
    }
    list.push(cand);
  }
  for (const [sid, cands] of pass1bByStudent.entries()) {
    if (claimedStudentIds.has(sid)) continue;
    const available = cands.filter((c) => !claimedFileIds.has(c.pf.file.id));
    if (available.length === 0) continue;
    available.sort(
      (a, b) =>
        b.score - a.score ||
        a.pf.file.name.localeCompare(b.pf.file.name, "en") ||
        a.pf.file.id.localeCompare(b.pf.file.id, "en")
    );
    const topScore = available[0].score;
    const tiedTopFiles = available.filter((c) => c.score === topScore);
    if (tiedTopFiles.length > 1) {
      recordAmbiguousFilesForStudent(
        tiedTopFiles[0].stuEntry,
        tiedTopFiles.map((c) => c.pf.file)
      );
      continue;
    }
    const winner = tiedTopFiles[0];
    recordMatch(winner.stuEntry, winner.pf.file, "PASS_1B_ASCII", winner.score);
  }

  // Pass 1C: Single-token filename (e.g. "Khang.png") ONLY when given name is unique across the entire class
  const remainingSingleFiles = preparedFiles.filter(
    (pf) => !claimedFileIds.has(pf.file.id) && pf.tonedTokens.length === 1
  );
  for (const pf of remainingSingleFiles) {
    if (claimedFileIds.has(pf.file.id)) continue;
    const tonedMatches = preparedStudents.filter((s) => s.tonedGiven === pf.tonedGiven);
    if (tonedMatches.length === 1) {
      const target = tonedMatches[0];
      if (claimedStudentIds.has(target.stu.studentId)) continue;
      const sameGivenFiles = remainingSingleFiles.filter(
        (other) => !claimedFileIds.has(other.file.id) && other.tonedGiven === pf.tonedGiven
      );
      if (sameGivenFiles.length === 1) {
        recordMatch(target, pf.file, "PASS_1C_SINGLE", 88);
      } else if (sameGivenFiles.length > 1) {
        recordAmbiguousFilesForStudent(
          target,
          sameGivenFiles.map((x) => x.file)
        );
      }
      continue;
    }
    if (tonedMatches.length === 0) {
      const asciiMatches = preparedStudents.filter((s) => s.asciiGiven === pf.asciiGiven);
      if (asciiMatches.length === 1) {
        const target = asciiMatches[0];
        if (claimedStudentIds.has(target.stu.studentId)) continue;
        const sameAsciiFiles = remainingSingleFiles.filter(
          (other) => !claimedFileIds.has(other.file.id) && other.asciiGiven === pf.asciiGiven
        );
        if (sameAsciiFiles.length === 1) {
          recordMatch(target, pf.file, "PASS_1C_SINGLE", 85);
        } else if (sameAsciiFiles.length > 1) {
          recordAmbiguousFilesForStudent(
            target,
            sameAsciiFiles.map((x) => x.file)
          );
        }
      }
    }
  }

  // Pass 2: Different middle name, unique toned given name across ENTIRE class (active + inactive)
  // e.g. "Tuấn Kiệt.png" -> "Nguyễn Trần Gia Kiệt" when class has only 1 "Kiệt".
  const remainingMultiFiles = preparedFiles.filter(
    (pf) => !claimedFileIds.has(pf.file.id) && pf.tonedTokens.length >= 2
  );
  for (const pf of remainingMultiFiles) {
    if (claimedFileIds.has(pf.file.id)) continue;
    if (!pf.tonedGiven) continue;
    if ((tonedGivenCount.get(pf.tonedGiven) || 0) !== 1) continue;

    const target = preparedStudents.find(
      (s) => s.tonedGiven === pf.tonedGiven && !claimedStudentIds.has(s.stu.studentId)
    );
    if (!target) continue;

    const sameGivenRemaining = remainingMultiFiles.filter(
      (other) => !claimedFileIds.has(other.file.id) && other.tonedGiven === pf.tonedGiven
    );
    if (sameGivenRemaining.length > 1) {
      recordAmbiguousFilesForStudent(
        target,
        sameGivenRemaining.map((x) => x.file)
      );
      continue;
    }
    if (sameGivenRemaining.length !== 1) continue;

    const displayGiven =
      target.stu.fullName.trim().split(/\s+/).pop() || pf.tonedGiven;
    const matchWarning = `Ảnh '${pf.file.name}' trên Drive khác tên đệm nhưng trùng tên chính duy nhất '${displayGiven}' trong lớp (${target.stu.fullName}).`;
    recordMatch(target, pf.file, "PASS_2_UNIQUE_GIVEN", 75, matchWarning);
  }

  for (const [sid, warnMsg] of multiStudentAmbiguousByStuId.entries()) {
    if (!matchedByStudentId.has(sid) && !ambiguousReasonByStudentId.has(sid)) {
      ambiguousReasonByStudentId.set(sid, warnMsg);
    }
  }

  const unmatchedFiles = imageFiles.filter((f) => !claimedFileIds.has(f.id));
  return {
    matchedByStudentId,
    unmatchedFiles,
    ambiguousWarnings,
    ambiguousReasonByStudentId,
    inactiveClaimedFiles,
  };
}

/**
 * Rejects symlink/junction directories even when the resolved target falls under
 * an allowed local root (preventing cross-student folder redirection).
 */
export function assertSafeRealDirectory(
  dirPath: string,
  expectedParentRealDir?: string
): string {
  const safe = assertPathAllowed(dirPath);
  const lst = fs.lstatSync(safe, { throwIfNoEntry: false });
  if (lst) {
    if (lst.isSymbolicLink()) {
      throw new Error(
        `[Security] Từ chối thư mục liên kết (symlink/junction): ${safe}`
      );
    }
    if (!lst.isDirectory()) {
      throw new Error(`Đường dẫn không phải thư mục hợp lệ: ${safe}`);
    }
    const real = assertPathAllowed(fs.realpathSync(safe));
    if (expectedParentRealDir) {
      const parentReal = fs.realpathSync(expectedParentRealDir);
      const cmpReal = process.platform === "win32" ? real.toLowerCase() : real;
      const cmpParent =
        process.platform === "win32" ? parentReal.toLowerCase() : parentReal;
      const prefix = cmpParent.endsWith(path.sep)
        ? cmpParent
        : `${cmpParent}${path.sep}`;
      if (!cmpReal.startsWith(prefix)) {
        throw new Error(
          `[Security] Thư mục '${safe}' trỏ ra ngoài thư mục học viên '${expectedParentRealDir}'.`
        );
      }
    }
    return real;
  }
  return safe;
}

export function readActiveGdriveThumbManifest(ownerDir: string): ActiveGdriveThumbManifest | null {
  try {
    const safeOwnerDir = assertPathAllowed(ownerDir);
    const ownerStat = fs.lstatSync(safeOwnerDir, { throwIfNoEntry: false });
    if (!ownerStat || ownerStat.isSymbolicLink() || !ownerStat.isDirectory()) {
      return null;
    }
    const manifestPath = assertPathAllowed(path.join(safeOwnerDir, ACTIVE_GDRIVE_THUMB_MANIFEST));
    if (!fs.existsSync(manifestPath) || fs.lstatSync(manifestPath).isSymbolicLink()) {
      return null;
    }
    const raw = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as ActiveGdriveThumbManifest;
    if (!raw || (raw.status !== "ACTIVE" && raw.status !== "NONE")) {
      return null;
    }
    return raw;
  } catch {
    return null;
  }
}

export function writeActiveGdriveThumbManifest(
  ownerDir: string,
  manifest: ActiveGdriveThumbManifest,
  expectedParentRealDir?: string
): void {
  const safeOwnerDir = assertSafeRealDirectory(ownerDir, expectedParentRealDir);
  if (!fs.existsSync(safeOwnerDir)) {
    fs.mkdirSync(safeOwnerDir, { recursive: true });
    assertSafeRealDirectory(safeOwnerDir, expectedParentRealDir);
  }
  const manifestPath = assertPathAllowed(path.join(safeOwnerDir, ACTIVE_GDRIVE_THUMB_MANIFEST));
  if (fs.lstatSync(manifestPath, { throwIfNoEntry: false })?.isSymbolicLink()) {
    fs.unlinkSync(manifestPath);
  }
  const tmpPath = `${manifestPath}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(manifest, null, 2), "utf8");
  fs.renameSync(tmpPath, manifestPath);
}

/**
 * Collects all thumbnail/screenshot paths currently referenced by frozen/verified snapshots
 * (or approved/saving drafts of OTHER sessions) so cleanup never causes `VERIFIED_FILE_DRIFT`.
 */
export function collectProtectedThumbPathsForStudent(params: {
  classId: string;
  studentId: string;
  targetSessionNumber?: SpckSessionSlotNumber;
  forceOverwriteSessionNumber?: SpckSessionSlotNumber;
  protectAllCurrentReferences?: boolean;
}): Set<string> {
  const protectedLower = new Set<string>();
  const addPath = (rawPath: unknown) => {
    let p = "";
    if (typeof rawPath === "string") {
      p = rawPath.trim();
    } else if (
      rawPath &&
      typeof rawPath === "object" &&
      typeof (rawPath as { path?: unknown }).path === "string"
    ) {
      p = (rawPath as { path: string }).path.trim();
    }
    if (!p) return;
    try {
      protectedLower.add(path.resolve(p).toLowerCase());
    } catch {}
  };
  const addJsonPathList = (rawJson: unknown) => {
    if (!rawJson || typeof rawJson !== "string") return;
    try {
      const arr = JSON.parse(rawJson);
      if (Array.isArray(arr)) {
        for (const item of arr) addPath(item);
      }
    } catch {}
  };
  const addSnapshotPaths = (rawSnap: unknown) => {
    if (!rawSnap || typeof rawSnap !== "string" || rawSnap.trim() === "{}") return;
    try {
      const snap = JSON.parse(rawSnap) as {
        thumbnailPath?: unknown;
        screenshots?: unknown[];
      };
      addPath(snap?.thumbnailPath);
      if (Array.isArray(snap?.screenshots)) {
        for (const sp of snap.screenshots) addPath(sp);
      }
    } catch {}
  };

  const db = getDb();
  const normClassId = String(params.classId || "").trim().toUpperCase();
  const normStuId = String(params.studentId || "").trim();
  if (!normClassId || !normStuId) return protectedLower;

  const sessRows = db
    .prepare(
      `SELECT sessionNumber, draftStatus, lastVerifiedAt, thumbnailPath, screenshotsJson, approvedSnapshotJson, lastVerifiedSnapshotJson
       FROM spck_session_submissions
       WHERE classId = ? AND studentId = ?`
    )
    .all(normClassId, normStuId) as Array<{
    sessionNumber: number;
    draftStatus?: string | null;
    lastVerifiedAt?: string | null;
    thumbnailPath?: string | null;
    screenshotsJson?: string | null;
    approvedSnapshotJson?: string | null;
    lastVerifiedSnapshotJson?: string | null;
  }>;

  const activeTargetSessionNum =
    params.targetSessionNumber ?? params.forceOverwriteSessionNumber;
  // [F06] When no target sessionNumber is specified (unscoped sync), EVERY existing session row's
  // thumbnail/screenshots MUST be protected against in-place overwrite on disk so same-fileId forced
  // redownload writes a versioned filename instead of clobbering another session's referenced file!
  const isUnscopedSessionSync = !activeTargetSessionNum;

  for (const sr of sessRows) {
    // Always protect every path inside frozen verified/approved snapshots across all sessions
    addSnapshotPaths(sr.approvedSnapshotJson);
    addSnapshotPaths(sr.lastVerifiedSnapshotJson);

    const status = String(sr.draftStatus || "").toUpperCase();
    // [P1-5 + F06] ALWAYS protect thumbnail/screenshots referenced by ANY OTHER session of this student
    // (or EVERY session when unscoped), AND protect all PENDING_VERIFICATION / SAVING / APPROVED /
    // VERIFIED / lastVerifiedAt rows, AND on post-commit cleanup protect EVERY path still referenced in DB!
    const isOtherSession =
      Boolean(activeTargetSessionNum) &&
      Number(sr.sessionNumber) !== Number(activeTargetSessionNum);
    const isHardProtectedStatus =
      Boolean(sr.lastVerifiedAt) ||
      status === "SAVING" ||
      status === "VERIFIED" ||
      status === "PENDING_VERIFICATION";
    const isBeingForceOverwritten =
      Boolean(params.forceOverwriteSessionNumber) &&
      Number(sr.sessionNumber) === Number(params.forceOverwriteSessionNumber) &&
      !sr.lastVerifiedAt &&
      status !== "SAVING" &&
      status !== "PENDING_VERIFICATION";
    const isProtectedApproved = status === "APPROVED" && !isBeingForceOverwritten;
    if (
      params.protectAllCurrentReferences === true ||
      isUnscopedSessionSync ||
      isOtherSession ||
      isHardProtectedStatus ||
      isProtectedApproved
    ) {
      addPath(sr.thumbnailPath);
      addJsonPathList(sr.screenshotsJson);
    }
  }

  // [P1-5] On post-commit cleanup, also protect any path still referenced on the student's spck_uploads row.
  if (params.protectAllCurrentReferences === true) {
    const stuUpload = db
      .prepare(
        `SELECT thumbnailPath, screenshotsJson
         FROM spck_uploads
         WHERE classId = ? AND studentId = ?`
      )
      .get(normClassId, normStuId) as
      | { thumbnailPath?: string | null; screenshotsJson?: string | null }
      | undefined;
    if (stuUpload) {
      addPath(stuUpload.thumbnailPath);
      addJsonPathList(stuUpload.screenshotsJson);
    }
  }

  return protectedLower;
}

/**
 * [Drive-1 + P1-5] Collects protected thumbnail/screenshot paths across ALL students in `classId`
 * (every student's active spck_uploads/session thumbnails plus all frozen/verified/approved snapshots)
 * so Drive thumbnail cleanup NEVER deletes another student's or another session's active/verified image on disk.
 */
function collectProtectedThumbPathsForClass(params: {
  classId: string;
  studentId?: string;
  targetSessionNumber?: SpckSessionSlotNumber;
  forceOverwriteSessionNumber?: SpckSessionSlotNumber;
  protectAllCurrentReferences?: boolean;
}): Set<string> {
  const protectedLower = params.studentId
    ? collectProtectedThumbPathsForStudent({
        classId: params.classId,
        studentId: params.studentId,
        targetSessionNumber: params.targetSessionNumber,
        forceOverwriteSessionNumber: params.forceOverwriteSessionNumber,
        protectAllCurrentReferences: params.protectAllCurrentReferences,
      })
    : new Set<string>();

  const addPath = (p: unknown) => {
    const trimmed = String(p || "").trim();
    if (!trimmed) return;
    try {
      protectedLower.add(path.resolve(trimmed).toLowerCase());
    } catch {}
  };
  const addJsonPathList = (raw: unknown) => {
    if (typeof raw !== "string" || !raw.trim()) return;
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        for (const item of parsed) addPath(item);
      }
    } catch {}
  };
  const addSnapshotPaths = (raw: unknown) => {
    if (typeof raw !== "string" || !raw.trim()) return;
    try {
      const snap = JSON.parse(raw) as {
        thumbnailPath?: unknown;
        screenshots?: unknown[];
      };
      addPath(snap?.thumbnailPath);
      if (Array.isArray(snap?.screenshots)) {
        for (const sp of snap.screenshots) addPath(sp);
      }
    } catch {}
  };

  const db = getDb();
  const normClassId = String(params.classId || "").trim().toUpperCase();
  const normStuId = String(params.studentId || "").trim();
  if (!normClassId) return protectedLower;

  const otherUploads = db
    .prepare(
      `SELECT studentId, thumbnailPath, screenshotsJson
       FROM spck_uploads
       WHERE classId = ?`
    )
    .all(normClassId) as Array<{
    studentId: string;
    thumbnailPath?: string | null;
    screenshotsJson?: string | null;
  }>;
  for (const r of otherUploads) {
    if (normStuId && r.studentId === normStuId) continue;
    addPath(r.thumbnailPath);
    addJsonPathList(r.screenshotsJson);
  }

  const otherSessions = db
    .prepare(
      `SELECT studentId, thumbnailPath, screenshotsJson, approvedSnapshotJson, lastVerifiedSnapshotJson
       FROM spck_session_submissions
       WHERE classId = ?`
    )
    .all(normClassId) as Array<{
    studentId: string;
    thumbnailPath?: string | null;
    screenshotsJson?: string | null;
    approvedSnapshotJson?: string | null;
    lastVerifiedSnapshotJson?: string | null;
  }>;
  for (const sr of otherSessions) {
    if (normStuId && sr.studentId === normStuId) continue;
    addPath(sr.thumbnailPath);
    addJsonPathList(sr.screenshotsJson);
    addSnapshotPaths(sr.approvedSnapshotJson);
    addSnapshotPaths(sr.lastVerifiedSnapshotJson);
  }

  return protectedLower;
}

function cleanupObsoleteGdriveThumbFiles(
  ownerDir: string,
  activeFileName: string | null,
  protectedPathsLower: Set<string>,
  expectedParentRealDir?: string
): boolean {
  const safeOwnerDir = assertSafeRealDirectory(ownerDir, expectedParentRealDir);
  if (!fs.existsSync(safeOwnerDir)) return false;
  let keptProtectedLegacy = false;
  const activeLower = activeFileName ? activeFileName.toLowerCase() : "";

  for (const entryName of fs.readdirSync(safeOwnerDir)) {
    const lower = entryName.toLowerCase();
    if (!lower.startsWith("thumb_gdrive_")) continue;
    if (activeLower && lower === activeLower) continue;

    const fullPath = assertPathAllowed(path.join(safeOwnerDir, entryName));
    const resolvedLower = path.resolve(fullPath).toLowerCase();
    if (protectedPathsLower.has(resolvedLower)) {
      keptProtectedLegacy = true;
      continue;
    }
    try {
      if (!fs.lstatSync(fullPath).isSymbolicLink()) {
        fs.unlinkSync(fullPath);
      }
    } catch {
      keptProtectedLegacy = true;
    }
  }

  return keptProtectedLegacy;
}

/**
 * Deactivates any previously cached/downloaded Google Drive thumbnail for a student
 * (for example when the teacher manually uploads a replacement thumbnail).
 * Files referenced by frozen/verified snapshots are retained on disk and marked
 * inactive via `.active_gdrive_thumb.json` (`status: "NONE"`).
 */
export function deactivateGdriveThumbnailForStudent(params: {
  classId: string;
  studentId: string;
  ownerDir: string;
  expectedParentRealDir?: string;
  forceOverwriteSessionNumber?: SpckSessionSlotNumber;
}): void {
  const safeOwnerDir = assertSafeRealDirectory(
    params.ownerDir,
    params.expectedParentRealDir
  );
  if (!fs.existsSync(safeOwnerDir)) return;
  const protectedPathsLower = collectProtectedThumbPathsForClass({
    classId: params.classId,
    studentId: params.studentId,
    targetSessionNumber: params.forceOverwriteSessionNumber,
    forceOverwriteSessionNumber: params.forceOverwriteSessionNumber,
  });
  const keptLegacy = cleanupObsoleteGdriveThumbFiles(
    safeOwnerDir,
    null,
    protectedPathsLower,
    params.expectedParentRealDir
  );
  if (keptLegacy) {
    writeActiveGdriveThumbManifest(
      safeOwnerDir,
      {
        version: 1,
        status: "NONE",
        activeFileName: null,
        updatedAt: new Date().toISOString(),
      },
      params.expectedParentRealDir
    );
  } else {
    const manifestPath = assertPathAllowed(
      path.join(safeOwnerDir, ACTIVE_GDRIVE_THUMB_MANIFEST)
    );
    try {
      if (
        fs.existsSync(manifestPath) &&
        !fs.lstatSync(manifestPath).isSymbolicLink()
      ) {
        fs.unlinkSync(manifestPath);
      }
    } catch {}
  }
}

function findManualLocalOwnerThumbnail(
  ownerDir: string,
  expectedParentRealDir?: string
): string | null {
  const safeOwnerDir = assertSafeRealDirectory(ownerDir, expectedParentRealDir);
  if (!fs.existsSync(safeOwnerDir) || !fs.statSync(safeOwnerDir).isDirectory()) {
    return null;
  }
  const files = fs
    .readdirSync(safeOwnerDir)
    .filter((f) => {
      const lower = f.toLowerCase();
      if (lower.startsWith(".") || lower.startsWith("thumb_gdrive_")) return false;
      if (!VALID_DRIVE_IMAGE_EXTS.has(path.extname(lower))) return false;
      try {
        const st = fs.lstatSync(path.join(safeOwnerDir, f));
        return !st.isSymbolicLink() && st.isFile();
      } catch {
        return false;
      }
    })
    .sort((a, b) => a.localeCompare(b, "en"));
  const explicitThumb = files.find((f) => /^thumb_/i.test(f));
  const picked = explicitThumb || files[0];
  return picked ? assertPathAllowed(path.join(safeOwnerDir, picked)) : null;
}

function parseScreenshotsArraySafe(rawJson?: string | null): string[] {
  if (!rawJson) return [];
  try {
    const parsed = JSON.parse(rawJson);
    return Array.isArray(parsed)
      ? parsed.map((p) => String(p || "").trim()).filter(Boolean)
      : [];
  } catch {
    return [];
  }
}

function computeNextGalleryAfterThumbnailChange(params: {
  oldThumbnailPath?: string | null;
  newThumbnailPath: string;
  currentScreenshotsJson?: string | null;
}): string[] {
  const samePath = (a: string, b: string) =>
    path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();

  let gallery = parseScreenshotsArraySafe(params.currentScreenshotsJson).filter((p) => {
    if (!p) return false;
    if (samePath(p, params.newThumbnailPath)) return false;
    if (/[\\/]_spck_owner_uploads[\\/]thumb_gdrive_/i.test(p)) return false;
    try {
      return fs.existsSync(p);
    } catch {
      return false;
    }
  });

  const prevThumb = String(params.oldThumbnailPath || "").trim();
  if (
    prevThumb &&
    !samePath(prevThumb, params.newThumbnailPath) &&
    /[\\/]_spck_app_shots[\\/]/i.test(prevThumb) &&
    !gallery.some((g) => samePath(g, prevThumb)) &&
    fs.existsSync(prevThumb)
  ) {
    gallery = [prevThumb, ...gallery];
  }

  if (gallery.length > MAX_SPCK_SCREENSHOTS) {
    gallery = gallery.slice(0, MAX_SPCK_SCREENSHOTS);
  }
  return gallery;
}

async function listDriveFolderWithFallback(
  folderId: string,
  classId: string,
  testProvider?: DriveThumbTestProvider
): Promise<DriveEntryItem[]> {
  if (testProvider) {
    const res = await testProvider.listFolder(folderId);
    if (res === null) {
      throw new Error(`Không thể đọc danh sách Google Drive (${folderId}).`);
    }
    return res;
  }

  const tier1 = await listPublicDriveFolderHttp(folderId);
  if (tier1 !== null) {
    return tier1;
  }

  if (process.env.MINDX_DISABLE_BROWSER_EXPORT_FALLBACK === "1") {
    throw new Error(
      `Không thể đọc thư mục Google Drive công khai (${folderId}) trong chế độ kiểm thử.`
    );
  }

  const tier2 = await listDriveFolderItemsReadOnlyViaBrowser(folderId, classId);
  return tier2;
}

async function downloadDriveFileWithFallback(
  fileId: string,
  classId: string,
  testProvider?: DriveThumbTestProvider
): Promise<Buffer> {
  if (testProvider) {
    const buf = await testProvider.downloadFile(fileId);
    if (!buf) {
      throw new Error(`Không thể tải tệp ảnh Drive (${fileId}).`);
    }
    return buf;
  }

  const tier1Buf = await downloadPublicDriveImageHttp(fileId);
  if (tier1Buf) {
    return tier1Buf;
  }

  if (process.env.MINDX_DISABLE_BROWSER_EXPORT_FALLBACK === "1") {
    throw new Error(`Không thể tải tệp ảnh Drive (${fileId}) ở chế độ HTTP công khai.`);
  }

  const tier2Buf = await downloadDriveFileBufferViaBrowser(fileId, classId);
  if (tier2Buf) {
    return tier2Buf;
  }

  throw new Error(
    `Không thể tải tệp ảnh từ Google Drive (ID: ${fileId}). Vui lòng kiểm tra quyền chia sẻ hoặc đăng nhập Google.`
  );
}

function applyDriveThumbnailDbUpdate(params: {
  classId: string;
  row: SpckUploadRecord;
  resolvedThumb: string;
  nextGallery: string[];
  newLocalFolderPath?: string;
  sessionNumber?: SpckSessionSlotNumber;
  allowDemote: boolean;
  forceOverwriteVerifiedSession?: boolean;
  expectedTargetSessionVersion?: number | null;
  expectedTargetSessionStatus?: string | null;
}): void {
  const nextScreensJson = JSON.stringify(params.nextGallery);
  const sharedChanged =
    params.row.thumbnailPath !== params.resolvedThumb ||
    (params.row.screenshotsJson || "[]") !== nextScreensJson ||
    Boolean(params.newLocalFolderPath && !params.row.localFolderPath);

  const nextFolderForCheck = params.newLocalFolderPath || params.row.localFolderPath || "";
  const nextFolderKeyForCheck = normalizeSpckFolderKey(nextFolderForCheck);
  const existingFolderKeyForCheck = normalizeSpckFolderKey(params.row.localFolderPath);
  const sessionsMap = spckSessionRepo.findByStudent(params.classId, params.row.studentId);
  const anyUnverifiedSessionNeedsSync = ([12, 13, 14] as const).some((slotNum) => {
    const s = sessionsMap[String(slotNum) as "12" | "13" | "14"];
    if (!s) return false;
    if (
      s.lastVerifiedAt ||
      s.draftStatus === "APPROVED" ||
      s.draftStatus === "VERIFIED" ||
      s.draftStatus === "SAVING" ||
      s.draftStatus === "PENDING_VERIFICATION"
    ) {
      return false;
    }
    const isTargetSlot =
      Boolean(params.sessionNumber) && slotNum === params.sessionNumber;
    const sessFolderKey = normalizeSpckFolderKey(s.localFolderPath);
    const eligible = isTargetSlot
      ? (!sessFolderKey && !nextFolderKeyForCheck) ||
        (Boolean(nextFolderKeyForCheck) && sessFolderKey === nextFolderKeyForCheck) ||
        (!sessFolderKey && !existingFolderKeyForCheck && Boolean(nextFolderKeyForCheck))
      : Boolean(nextFolderKeyForCheck) &&
        Boolean(sessFolderKey) &&
        sessFolderKey === nextFolderKeyForCheck;
    if (!eligible) return false;
    // [A08] Protect valid non-default thumbnails on non-target sessions (both targeted & unscoped sync!)
    if (!isTargetSlot) {
      const thumbTrimmed = String(s.thumbnailPath || "").trim();
      const hasOwnValidNonDefaultThumb =
        Boolean(thumbTrimmed) &&
        path.basename(thumbTrimmed).toLowerCase() !== "default-spck-thumbnail.png" &&
        fs.existsSync(thumbTrimmed);
      if (hasOwnValidNonDefaultThumb) {
        return false;
      }
    }
    // [A07] Compare against THIS session's own computed gallery, never spck_uploads's gallery!
    const slotNextScreensJson = JSON.stringify(
      computeNextGalleryAfterThumbnailChange({
        oldThumbnailPath: s.thumbnailPath,
        newThumbnailPath: params.resolvedThumb,
        currentScreenshotsJson: s.screenshotsJson,
      })
    );
    return (
      s.thumbnailPath !== params.resolvedThumb ||
      (s.screenshotsJson || "[]") !== slotNextScreensJson
    );
  });

  const targetSlot = params.sessionNumber
    ? sessionsMap[String(params.sessionNumber) as "12" | "13" | "14"]
    : undefined;
  const targetIsAlreadyVerified = Boolean(
    targetSlot && (targetSlot.lastVerifiedAt || targetSlot.draftStatus === "VERIFIED")
  );
  const targetSlotNextScreensJson = targetSlot
    ? JSON.stringify(
        computeNextGalleryAfterThumbnailChange({
          oldThumbnailPath: targetSlot.thumbnailPath,
          newThumbnailPath: params.resolvedThumb,
          currentScreenshotsJson: targetSlot.screenshotsJson,
        })
      )
    : "[]";
  const targetSessionNeedsForceSync = Boolean(
    params.sessionNumber &&
      params.allowDemote &&
      targetSlot &&
      targetSlot.draftStatus !== "SAVING" &&
      targetSlot.draftStatus !== "PENDING_VERIFICATION" &&
      (!targetIsAlreadyVerified || params.forceOverwriteVerifiedSession === true) &&
      (targetSlot.thumbnailPath !== params.resolvedThumb ||
        (targetSlot.screenshotsJson || "[]") !== targetSlotNextScreensJson)
  );

  if (!sharedChanged && !anyUnverifiedSessionNeedsSync && !targetSessionNeedsForceSync) {
    return;
  }

  // [Drive-2 + Drive-3 + P1-DRIVE2-SAME-FOLDER-DRIFT + F05] Preserve empty expectedFolderPath ("")
  // AND guard draftSeq/thumbnailPath/isConfirmedByTeacher + target session version/status so
  // mid-flight teacher edits/approvals are never overwritten!
  const upd = spckUploadRepo.updateSharedResources({
    classId: params.classId,
    studentId: params.row.studentId,
    expectedFolderPath: params.row.localFolderPath ?? "",
    expectedDraftSeq:
      typeof params.row.draftSeq === "number" ? params.row.draftSeq : undefined,
    expectedThumbnailPath: params.row.thumbnailPath ?? "",
    expectedIsConfirmedByTeacher:
      typeof params.row.isConfirmedByTeacher === "number"
        ? params.row.isConfirmedByTeacher
        : undefined,
    expectedTargetSessionVersion: params.expectedTargetSessionVersion,
    expectedTargetSessionStatus: params.expectedTargetSessionStatus,
    localFolderPath: params.newLocalFolderPath ?? (params.row.localFolderPath || undefined),
    thumbnailPath: params.resolvedThumb,
    screenshotsJson: nextScreensJson,
    syncSessionNumber: params.sessionNumber,
    forceSyncTargetSession: targetSessionNeedsForceSync,
    syncAllUnverifiedSessions: true,
    syncThumbnailOnly: true,
  });
  if (!upd.updated) {
    throw new Error(upd.reason || "Không thể cập nhật Thumbnail vào CSDL.");
  }
}

type PreNetworkSessionSnap = {
  sessionNumber: number;
  draftVersion: number;
  draftStatus: string;
  approvedContentHash: string;
  thumbnailPath: string;
  screenshotsJson: string;
  localFolderPath: string;
  isDraftInitialized: number;
  lastVerifiedAt: string | null;
};

type SeededRoboticsRecordInfo = {
  classId: string;
  studentId: string;
  seededDir: string;
  dirCreatedBySeed: boolean;
  postSeedUploadSnapshot: SpckUploadRecord;
  postSeedSessions: Map<number, PreNetworkSessionSnap>;
};

/**
 * [H12c] Atomically rolls back a newly seeded Robotics `spck_uploads` row (and removes the
 * newly created empty student directory) when this sync fails or aborts before committing —
 * STRICTLY ONLY if zero concurrent teacher edits occurred on `spck_uploads`,
 * `spck_session_submissions`, or `spck_lms_write_receipts`.
 */
function rollbackUntouchedSeededRoboticsStudent(seedInfo: SeededRoboticsRecordInfo): boolean {
  let deletedRow = false;
  try {
    const db = getDb();
    deletedRow = runImmediateTransaction(db, () => {
      const liveUpload = spckUploadRepo.findOne(seedInfo.classId, seedInfo.studentId);
      if (!liveUpload) return false;

      const snap = seedInfo.postSeedUploadSnapshot;
      const uploadMutated =
        (snap.id !== undefined && liveUpload.id !== snap.id) ||
        normalizeSpckFolderKey(liveUpload.localFolderPath) !==
          normalizeSpckFolderKey(snap.localFolderPath) ||
        Number(liveUpload.matchScore ?? 0) !== Number(snap.matchScore ?? 0) ||
        Number(liveUpload.isConfirmedByTeacher ?? 0) !== Number(snap.isConfirmedByTeacher ?? 0) ||
        String(liveUpload.projectTitle ?? "") !== String(snap.projectTitle ?? "") ||
        String(liveUpload.baseProjectTitle ?? "") !== String(snap.baseProjectTitle ?? "") ||
        normalizeSpckFolderKey(liveUpload.thumbnailPath) !==
          normalizeSpckFolderKey(snap.thumbnailPath) ||
        String(liveUpload.screenshotsJson ?? "[]") !== String(snap.screenshotsJson ?? "[]") ||
        String(liveUpload.attachmentsJson ?? "[]") !== String(snap.attachmentsJson ?? "[]") ||
        String(liveUpload.youtubeUrlsJson ?? "[]") !== String(snap.youtubeUrlsJson ?? "[]") ||
        String(liveUpload.relatedLinksJson ?? "[]") !== String(snap.relatedLinksJson ?? "[]") ||
        String(liveUpload.teacherComment ?? "") !== String(snap.teacherComment ?? "") ||
        String(liveUpload.contentHash ?? "") !== String(snap.contentHash ?? "") ||
        String(liveUpload.status ?? "") !== String(snap.status ?? "") ||
        (liveUpload.verifiedAt ?? null) !== (snap.verifiedAt ?? null) ||
        (liveUpload.errorMessage ?? null) !== (snap.errorMessage ?? null) ||
        Number(liveUpload.draftSeq ?? 0) !== Number(snap.draftSeq ?? 0) ||
        String(liveUpload.sessionResultsJson ?? "{}") !== String(snap.sessionResultsJson ?? "{}") ||
        Number(liveUpload.hasLegacyUnknownSessionHistory ?? 0) !==
          Number(snap.hasLegacyUnknownSessionHistory ?? 0) ||
        String(liveUpload.legacyHistoryMetaJson ?? "{}") !==
          String(snap.legacyHistoryMetaJson ?? "{}") ||
        Number(liveUpload.historyCorrupted ?? 0) !== Number(snap.historyCorrupted ?? 0) ||
        (liveUpload.historyCorruptedReason ?? null) !== (snap.historyCorruptedReason ?? null) ||
        (liveUpload.approvedSessionNumber ?? null) !== (snap.approvedSessionNumber ?? null) ||
        Number(liveUpload.pendingPortalConfirmation ?? 0) !==
          Number(snap.pendingPortalConfirmation ?? 0) ||
        String(liveUpload.lastPreppedFolderDigest ?? "") !==
          String(snap.lastPreppedFolderDigest ?? "") ||
        String(liveUpload.lastDriveUploadedDigest ?? "") !==
          String(snap.lastDriveUploadedDigest ?? "") ||
        String(liveUpload.lastWebDeployedDigest ?? "") !==
          String(snap.lastWebDeployedDigest ?? "") ||
        String(liveUpload.lastGxGamesDeployedDigest ?? "") !==
          String(snap.lastGxGamesDeployedDigest ?? "") ||
        String(liveUpload.gxGamesGameId ?? "") !== String(snap.gxGamesGameId ?? "") ||
        String(liveUpload.gxGamesStudioId ?? "") !== String(snap.gxGamesStudioId ?? "") ||
        String(liveUpload.gxGamesLastVersion ?? "") !== String(snap.gxGamesLastVersion ?? "");
      if (uploadMutated) {
        return false;
      }

      const liveSessRows = db
        .prepare(
          `SELECT sessionNumber, draftVersion, draftStatus, approvedContentHash, thumbnailPath, screenshotsJson, localFolderPath, isDraftInitialized, lastVerifiedAt
           FROM spck_session_submissions
           WHERE classId = ? AND studentId = ?`
        )
        .all(seedInfo.classId, seedInfo.studentId) as PreNetworkSessionSnap[];
      if (liveSessRows.length !== seedInfo.postSeedSessions.size) {
        return false;
      }
      for (const liveS of liveSessRows) {
        const preS = seedInfo.postSeedSessions.get(Number(liveS.sessionNumber));
        if (!preS) return false;
        if (
          Number(liveS.draftVersion ?? 0) !== preS.draftVersion ||
          String(liveS.draftStatus || "") !== preS.draftStatus ||
          String(liveS.approvedContentHash || "") !== preS.approvedContentHash ||
          normalizeSpckFolderKey(liveS.thumbnailPath) !==
            normalizeSpckFolderKey(preS.thumbnailPath) ||
          String(liveS.screenshotsJson || "[]") !== preS.screenshotsJson ||
          normalizeSpckFolderKey(liveS.localFolderPath) !==
            normalizeSpckFolderKey(preS.localFolderPath) ||
          Number(liveS.isDraftInitialized ?? 0) !== preS.isDraftInitialized ||
          (liveS.lastVerifiedAt ? String(liveS.lastVerifiedAt) : null) !== preS.lastVerifiedAt
        ) {
          return false;
        }
      }

      const receiptRow = db
        .prepare(
          `SELECT COUNT(*) AS cnt FROM spck_lms_write_receipts WHERE classId = ? AND studentId = ?`
        )
        .get(seedInfo.classId, seedInfo.studentId) as { cnt?: number } | undefined;
      if (Number(receiptRow?.cnt ?? 0) > 0) {
        return false;
      }

      const delRes = db
        .prepare(`DELETE FROM spck_uploads WHERE classId = ? AND studentId = ?`)
        .run(seedInfo.classId, seedInfo.studentId);
      return Number(delRes.changes ?? 0) > 0;
    });
  } catch {
    return false;
  }

  if (deletedRow && seedInfo.dirCreatedBySeed) {
    try {
      const safeDir = assertPathAllowed(seedInfo.seededDir);
      const st = fs.lstatSync(safeDir, { throwIfNoEntry: false });
      if (st && !st.isSymbolicLink() && st.isDirectory()) {
        const subOwner = path.join(safeDir, OWNER_UPLOADS_DIR_NAME);
        const subSt = fs.lstatSync(subOwner, { throwIfNoEntry: false });
        if (subSt && !subSt.isSymbolicLink() && subSt.isDirectory()) {
          if (fs.readdirSync(subOwner).length === 0) {
            fs.rmdirSync(subOwner);
          }
        }
        if (fs.readdirSync(safeDir).length === 0) {
          fs.rmdirSync(safeDir);
        }
      }
    } catch {}
  }

  return deletedRow;
}

const classDriveSyncTailByClassId = new Map<string, Promise<unknown>>();

export async function syncClassStudentThumbnailsFromGoogleDrive(options: {
  classId: string;
  driveFolderUrl?: string;
  studentIds?: string[];
  sessionNumber?: SpckSessionSlotNumber;
  allowDemoteApprovedSession?: boolean;
  forceOverwriteVerifiedSession?: boolean;
  forceRedownload?: boolean;
  seedMissingActiveStudents?: boolean;
  _testDriveProvider?: DriveThumbTestProvider;
}): Promise<ClassDriveThumbSyncResult> {
  const startStopEpoch = getCurrentDriveStopEpoch();
  assertDriveThumbNotStopped(startStopEpoch);
  const lockKey = String(options.classId || "").trim().toUpperCase() || "__DEFAULT__";
  const prevTail = classDriveSyncTailByClassId.get(lockKey) || Promise.resolve();
  let nextResult!: Promise<ClassDriveThumbSyncResult>;
  nextResult = prevTail
    .catch(() => {})
    .then(async () => {
      const uncommittedSeededRoboticsByStudentId = new Map<string, SeededRoboticsRecordInfo>();
      try {
        return await syncClassStudentThumbnailsFromGoogleDriveInternal(
          options,
          startStopEpoch,
          uncommittedSeededRoboticsByStudentId
        );
      } finally {
        for (const seedInfo of Array.from(uncommittedSeededRoboticsByStudentId.values())) {
          uncommittedSeededRoboticsByStudentId.delete(seedInfo.studentId);
          rollbackUntouchedSeededRoboticsStudent(seedInfo);
        }
      }
    });
  const settledMarker = nextResult.then(
    () => undefined,
    () => undefined
  );
  classDriveSyncTailByClassId.set(lockKey, settledMarker);
  settledMarker.finally(() => {
    if (classDriveSyncTailByClassId.get(lockKey) === settledMarker) {
      classDriveSyncTailByClassId.delete(lockKey);
    }
  });
  return nextResult;
}

async function syncClassStudentThumbnailsFromGoogleDriveInternal(
  options: {
    classId: string;
    driveFolderUrl?: string;
    studentIds?: string[];
    sessionNumber?: SpckSessionSlotNumber;
    allowDemoteApprovedSession?: boolean;
    forceOverwriteVerifiedSession?: boolean;
    forceRedownload?: boolean;
    seedMissingActiveStudents?: boolean;
    _testDriveProvider?: DriveThumbTestProvider;
  },
  startStopEpoch: number,
  uncommittedSeededRoboticsByStudentId: Map<string, SeededRoboticsRecordInfo>
): Promise<ClassDriveThumbSyncResult> {
  assertDriveThumbNotStopped(startStopEpoch);
  const normalizedClassId = String(options.classId || "").trim().toUpperCase();
  if (!normalizedClassId) {
    throw new Error("Thiếu mã lớp (classId) khi đồng bộ ảnh bìa từ Google Drive.");
  }

  const effectiveUrl =
    String(options.driveFolderUrl || "").trim() || DEFAULT_SPCK_STUDENT_THUMBNAIL_DRIVE_URL;
  const rootDriveFolderId = extractDriveFolderId(effectiveUrl);
  const allowDemote = options.allowDemoteApprovedSession !== false;
  const forceRedownload = options.forceRedownload === true;

  // [P1-7 Ca 1 + F05] Capture pre-network DB snapshot (BOTH spck_uploads AND spck_session_submissions)
  // IMMEDIATELY at entry BEFORE any Drive folder listing `await` so concurrent teacher inserts, edits,
  // or approvals made while `listDriveFolderWithFallback` or `downloadFile` is in flight are always
  // detected and never overwritten!
  const preNetworkRowsByStudentId = new Map<string, SpckUploadRecord>(
    spckUploadRepo.findByClass(normalizedClassId).map((r) => [r.studentId, r])
  );
  const preNetworkSessionsByStudentId = new Map<string, Map<number, PreNetworkSessionSnap>>();
  {
    const preSessRows = getDb()
      .prepare(
        `SELECT studentId, sessionNumber, draftVersion, draftStatus, approvedContentHash, thumbnailPath, screenshotsJson, localFolderPath, isDraftInitialized, lastVerifiedAt
         FROM spck_session_submissions
         WHERE classId = ?`
      )
      .all(normalizedClassId) as Array<PreNetworkSessionSnap & { studentId: string }>;
    for (const sr of preSessRows) {
      let stuMap = preNetworkSessionsByStudentId.get(sr.studentId);
      if (!stuMap) {
        stuMap = new Map<number, PreNetworkSessionSnap>();
        preNetworkSessionsByStudentId.set(sr.studentId, stuMap);
      }
      stuMap.set(Number(sr.sessionNumber), {
        sessionNumber: Number(sr.sessionNumber),
        draftVersion: Number(sr.draftVersion ?? 0),
        draftStatus: String(sr.draftStatus || ""),
        approvedContentHash: String(sr.approvedContentHash || ""),
        thumbnailPath: String(sr.thumbnailPath || ""),
        screenshotsJson: String(sr.screenshotsJson || "[]"),
        localFolderPath: String(sr.localFolderPath || ""),
        isDraftInitialized: Number(sr.isDraftInitialized ?? 0),
        lastVerifiedAt: sr.lastVerifiedAt ? String(sr.lastVerifiedAt) : null,
      });
    }
  }

  // Step 1: Read root Drive folder & locate matching class subfolder BEFORE changing any local files/DB
  const rootEntries = await listDriveFolderWithFallback(
    rootDriveFolderId,
    normalizedClassId,
    options._testDriveProvider
  );
  assertDriveThumbNotStopped(startStopEpoch);

  const classFolderResolution = resolveDriveClassSubfolder(normalizedClassId, rootEntries);
  let matchedClassFolder: DriveEntryItem | null = classFolderResolution.folder;
  let classFolderFiles: DriveEntryItem[] = [];
  let abortReasonForMissingOrAmbiguousClassFolder: string | null = null;
  let resolvedFromRootFolder = false;

  if (classFolderResolution.status === "AMBIGUOUS") {
    const candidateSummary = classFolderResolution.candidates
      .map((c) => `'${c.name}' (ID: ${c.id})`)
      .join(", ");
    abortReasonForMissingOrAmbiguousClassFolder =
      `Tìm thấy ${classFolderResolution.candidates.length} thư mục lớp trùng khớp '${normalizedClassId}' trên Google Drive (${candidateSummary}). Đã dừng đồng bộ để giữ nguyên ảnh bìa, trạng thái duyệt và tệp hiện tại — vui lòng chọn hoặc dọn đúng 1 thư mục lớp.`;
  } else if (matchedClassFolder) {
    resolvedFromRootFolder = Boolean(
      classFolderResolution.status === "MATCHED" &&
        matchedClassFolder.id !== rootDriveFolderId
    );
    classFolderFiles = await listDriveFolderWithFallback(
      matchedClassFolder.id,
      normalizedClassId,
      options._testDriveProvider
    );
    assertDriveThumbNotStopped(startStopEpoch);
  } else {
    // Allow teacher to paste a direct class subfolder URL containing student images
    const rootHasSubfolders = rootEntries.some((e) => Boolean(e && e.isFolder));
    const rootHasStudentImages = rootEntries.some(
      (e) => !e.isFolder && VALID_DRIVE_IMAGE_EXTS.has(path.extname(e.name).toLowerCase())
    );
    if (rootHasStudentImages && rootDriveFolderId !== DEFAULT_SPCK_STUDENT_THUMBNAIL_FOLDER_ID) {
      matchedClassFolder = {
        id: rootDriveFolderId,
        name: normalizedClassId,
        isFolder: true,
      };
      classFolderFiles = rootEntries;
    } else if (classFolderResolution.rejectedOtherCampusFolders.length > 0) {
      const rejectedNames = classFolderResolution.rejectedOtherCampusFolders
        .map((c) => `'${c.name}'`)
        .join(", ");
      abortReasonForMissingOrAmbiguousClassFolder =
        `Không tìm thấy thư mục lớp '${normalizedClassId}' trên Google Drive (đã từ chối thư mục khác cơ sở: ${rejectedNames}). Đã giữ nguyên ảnh bìa, trạng thái duyệt và tệp hiện tại.`;
    } else if ((classFolderResolution.rejectedIncompatibleFolders?.length ?? 0) > 0) {
      const rejectedNames = (classFolderResolution.rejectedIncompatibleFolders || [])
        .map((c) => `'${c.name}'`)
        .join(", ");
      abortReasonForMissingOrAmbiguousClassFolder =
        `Không tìm thấy thư mục lớp '${normalizedClassId}' trên Google Drive (đã từ chối thư mục khác hậu tố/hệ/lớp: ${rejectedNames}). Đã giữ nguyên ảnh bìa, trạng thái duyệt và tệp hiện tại.`;
    } else if (
      rootDriveFolderId === DEFAULT_SPCK_STUDENT_THUMBNAIL_FOLDER_ID ||
      rootHasSubfolders
    ) {
      const { shortCode } = extractSpckClassFolderCode(normalizedClassId);
      abortReasonForMissingOrAmbiguousClassFolder =
        `Chưa tìm thấy thư mục lớp '${shortCode || normalizedClassId}' trên Google Drive Ảnh Học Viên. Đã bỏ qua để giữ nguyên ảnh bìa và trạng thái hiện tại của học viên.`;
    }
  }

  // [H08] When the class subfolder was resolved from `rootDriveFolderId`, re-list the parent
  // root folder and re-run `resolveDriveClassSubfolder` before any DB commit or disk write to
  // verify the folder is still uniquely matched under root with the exact same ID, name, campus,
  // and cohort suffix (aborting if renamed to another class/campus/suffix, duplicated, or removed).
  const assertLiveResolvedClassSubfolderStillValid = async (): Promise<void> => {
    if (!resolvedFromRootFolder || !matchedClassFolder?.id) return;
    assertDriveThumbNotStopped(startStopEpoch);
    const freshRootEntries = await listDriveFolderWithFallback(
      rootDriveFolderId,
      normalizedClassId,
      options._testDriveProvider
    );
    assertDriveThumbNotStopped(startStopEpoch);
    const freshClassFolderResolution = resolveDriveClassSubfolder(
      normalizedClassId,
      freshRootEntries
    );
    if (
      freshClassFolderResolution.status !== "MATCHED" ||
      !freshClassFolderResolution.folder ||
      freshClassFolderResolution.folder.id !== matchedClassFolder.id ||
      freshClassFolderResolution.folder.name !== matchedClassFolder.name
    ) {
      const detail =
        freshClassFolderResolution.status === "AMBIGUOUS"
          ? `phát sinh ${freshClassFolderResolution.candidates.length} thư mục lớp trùng khớp (${freshClassFolderResolution.candidates.map((c) => `'${c.name}'`).join(", ")})`
          : freshClassFolderResolution.folder
            ? `thư mục khớp đổi sang '${freshClassFolderResolution.folder.name}' (ID: ${freshClassFolderResolution.folder.id})`
            : `thư mục '${matchedClassFolder.name}' (ID: ${matchedClassFolder.id}) không còn nằm hợp lệ trong thư mục gốc hoặc đã đổi tên sang lớp/cơ sở khác`;
      throw new Error(
        `Thư mục lớp '${matchedClassFolder.name}' trên Google Drive vừa thay đổi trong lúc đồng bộ (${detail}; đã hủy ghi tệp và giữ nguyên ảnh bìa hiện tại).`
      );
    }
  };

  // [F04] Load FULL class roster (both active AND inactive: onlyActive = false) so inactive students
  // claim their own photos and NEVER let an inactive student's photo steal an active classmate's slot!
  const allClassStudents = studentRepo.findByClass(normalizedClassId, false);
  const activeStudents = allClassStudents.filter((s) => s.isActive !== 0);
  const studentMap = new Map(allClassStudents.map((s) => [s.studentId, s]));
  const targetIdSet =
    options.studentIds && options.studentIds.length > 0
      ? new Set(options.studentIds.map((s) => String(s || "").trim()).filter(Boolean))
      : null;

  const matchResult = matchDrivePhotosToStudents(
    classFolderFiles,
    allClassStudents,
    normalizedClassId
  );

  // [F12 robotics-subset + G14 incremental Robotics seeding + H12]
  // Seed ANY missing active Robotics student who:
  // 1) does NOT already have a row in `spck_uploads` (so prior/concurrent rows are never overwritten),
  // 2) is inside `targetIdSet` (when `options.studentIds` is provided), AND
  // 3) has a unique photo match in `matchResult.matchedByStudentId` (never seeding unmatched/ambiguous students).
  // Capture the exact post-seed DB snapshot (both `spck_uploads` AND `spck_session_submissions`)
  // immediately BEFORE any async download so concurrent session saves (`H12b`/`H12a`) are detected
  // and untouched seeded rows are rolled back cleanly on abort/failure (`H12c`)!
  const seededStudentIdsByThisSync = new Set<string>();
  if (
    !abortReasonForMissingOrAmbiguousClassFolder &&
    options.seedMissingActiveStudents &&
    isRoboticsCourseClassId(normalizedClassId) &&
    activeStudents.length > 0
  ) {
    assertDriveThumbNotStopped(startStopEpoch);
    const seedDb = getDb();
    const existingUploadStudentIds = new Set(
      spckUploadRepo.findByClass(normalizedClassId).map((r) => r.studentId)
    );
    const safeClassSlug = normalizedClassId.replace(/[^A-Za-z0-9_-]+/g, "_");
    for (const stu of activeStudents) {
      assertDriveThumbNotStopped(startStopEpoch);
      if (existingUploadStudentIds.has(stu.studentId)) continue;
      if (targetIdSet && !targetIdSet.has(stu.studentId)) continue;
      if (!matchResult.matchedByStudentId.has(stu.studentId)) continue;
      const safeStuSlug = stu.studentId.replace(/[^A-Za-z0-9_-]+/g, "_") || "student";
      let stuDir = assertPathAllowed(
        path.resolve(process.cwd(), "data", "spck_youtube", safeClassSlug, safeStuSlug)
      );
      if (findAllOtherSpckFolderOwnersInClass(normalizedClassId, stu.studentId, stuDir).length > 0) {
        let suffix = 2;
        while (
          findAllOtherSpckFolderOwnersInClass(normalizedClassId, stu.studentId, stuDir).length > 0 &&
          suffix <= 100
        ) {
          stuDir = assertPathAllowed(
            path.resolve(
              process.cwd(),
              "data",
              "spck_youtube",
              safeClassSlug,
              `${safeStuSlug}_${suffix}`
            )
          );
          suffix++;
        }
      }
      const dirExistedBeforeSeed = fs.existsSync(stuDir);
      fs.mkdirSync(stuDir, { recursive: true });
      const seededSnapshot = runImmediateTransaction(seedDb, () => {
        const liveStuNow = studentRepo.findOne(stu.studentId, normalizedClassId);
        if (!liveStuNow || Number(liveStuNow.isActive) === 0) {
          return null;
        }
        if (spckUploadRepo.findOne(normalizedClassId, stu.studentId)) {
          return null;
        }
        const liveSessionsNow = spckSessionRepo.findByStudent(normalizedClassId, stu.studentId);
        const preExistingStuSessions = preNetworkSessionsByStudentId.get(stu.studentId);
        const hasNewSessionDuringList = ([12, 13, 14] as const).some((sn) => {
          const liveS = liveSessionsNow[String(sn) as "12" | "13" | "14"];
          return Boolean(liveS) && !preExistingStuSessions?.has(sn);
        });
        if (hasNewSessionDuringList) {
          return null;
        }
        if (findAllOtherSpckFolderOwnersInClass(normalizedClassId, stu.studentId, stuDir).length > 0) {
          return null;
        }
        spckUploadRepo.upsert({
          classId: normalizedClassId,
          studentId: stu.studentId,
          localFolderPath: stuDir,
          matchScore: 1,
          isConfirmedByTeacher: 1,
          projectTitle: `SPCK ${stu.fullName}`,
          baseProjectTitle: `SPCK ${stu.fullName}`,
          thumbnailPath: DEFAULT_SPCK_THUMBNAIL_PATH,
          screenshotsJson: "[]",
          attachmentsJson: "[]",
          youtubeUrlsJson: "[]",
          relatedLinksJson: "[]",
          teacherComment: "",
          contentHash: "",
          status: "DRAFT",
        });
        const postSeedRow = spckUploadRepo.findOne(normalizedClassId, stu.studentId);
        if (!postSeedRow) {
          return null;
        }
        const postSeedSessions = new Map<number, PreNetworkSessionSnap>();
        for (const sn of [12, 13, 14] as const) {
          const sr = liveSessionsNow[String(sn) as "12" | "13" | "14"];
          if (sr) {
            postSeedSessions.set(sn, {
              sessionNumber: sn,
              draftVersion: Number(sr.draftVersion ?? 0),
              draftStatus: String(sr.draftStatus || ""),
              approvedContentHash: String(sr.approvedContentHash || ""),
              thumbnailPath: String(sr.thumbnailPath || ""),
              screenshotsJson: String(sr.screenshotsJson || "[]"),
              localFolderPath: String(sr.localFolderPath || ""),
              isDraftInitialized: Number(sr.isDraftInitialized ?? 0),
              lastVerifiedAt: sr.lastVerifiedAt ? String(sr.lastVerifiedAt) : null,
            });
          }
        }
        return { postSeedRow, postSeedSessions };
      });
      if (!seededSnapshot) {
        if (!dirExistedBeforeSeed) {
          try {
            if (fs.existsSync(stuDir) && fs.readdirSync(stuDir).length === 0) {
              fs.rmdirSync(stuDir);
            }
          } catch {}
        }
        continue;
      }
      preNetworkRowsByStudentId.set(stu.studentId, seededSnapshot.postSeedRow);
      preNetworkSessionsByStudentId.set(stu.studentId, seededSnapshot.postSeedSessions);
      uncommittedSeededRoboticsByStudentId.set(stu.studentId, {
        classId: normalizedClassId,
        studentId: stu.studentId,
        seededDir: stuDir,
        dirCreatedBySeed: !dirExistedBeforeSeed,
        postSeedUploadSnapshot: seededSnapshot.postSeedRow,
        postSeedSessions: seededSnapshot.postSeedSessions,
      });
      existingUploadStudentIds.add(stu.studentId);
      seededStudentIdsByThisSync.add(stu.studentId);
    }
  }

  const allDbRows = spckUploadRepo.findByClass(normalizedClassId);
  // [A09] Keep full roster (active + inactive) for name-collision disambiguation (`F04`),
  // folder-ownership maps, and protected-path cleanup, while excluding inactive students
  // (`isActive === 0`) from write targets so their thumbnails, statuses, draftVersions,
  // manifests, and files on disk remain 100% untouched!
  const isInactiveStudentId = (sid: string): boolean => {
    const stuInfo = studentMap.get(sid);
    return Boolean(stuInfo && Number(stuInfo.isActive) === 0);
  };
  const targetRows = targetIdSet
    ? allDbRows.filter((r) => targetIdSet.has(r.studentId) && !isInactiveStudentId(r.studentId))
    : allDbRows.filter((r) => !isInactiveStudentId(r.studentId));

  const warnings: string[] = [...matchResult.ambiguousWarnings];
  if (abortReasonForMissingOrAmbiguousClassFolder) {
    warnings.push(abortReasonForMissingOrAmbiguousClassFolder);
    const skippedResults: StudentDriveThumbSyncItemResult[] = targetRows.map((rawRow) => {
      const stu = studentMap.get(rawRow.studentId);
      const fullName = stu?.fullName || rawRow.studentId;
      const preSess =
        options.sessionNumber !== undefined
          ? preNetworkSessionsByStudentId.get(rawRow.studentId)?.get(options.sessionNumber)
          : undefined;
      return {
        studentId: rawRow.studentId,
        fullName,
        status: "SKIPPED",
        thumbnailPath:
          preSess?.thumbnailPath || rawRow.thumbnailPath || DEFAULT_SPCK_THUMBNAIL_PATH,
        errorMessage: abortReasonForMissingOrAmbiguousClassFolder!,
      };
    });
    return {
      classId: normalizedClassId,
      driveFolderUrl: effectiveUrl,
      driveFolderId: rootDriveFolderId,
      classSubfolderFound: false,
      classSubfolderId: undefined,
      classSubfolderName: undefined,
      totalProcessed: targetRows.length,
      matchedFromDriveCount: 0,
      downloadedCount: 0,
      reusedCachedCount: 0,
      fallbackLogoCount: 0,
      keptManualOwnerCount: 0,
      failedCount: 0,
      warnings: Array.from(new Set(warnings)),
      results: skippedResults,
    };
  }
  if (!matchedClassFolder) {
    const { shortCode } = extractSpckClassFolderCode(normalizedClassId);
    warnings.push(
      `Chưa tìm thấy thư mục lớp '${shortCode || normalizedClassId}' trên Google Drive Ảnh Học Viên (đã dùng Logo MindX dự phòng cho các bạn chưa có ảnh riêng).`
    );
  }

  const results: StudentDriveThumbSyncItemResult[] = [];
  let matchedFromDriveCount = 0;
  let downloadedCount = 0;
  let reusedCachedCount = 0;
  let fallbackLogoCount = 0;
  let keptManualOwnerCount = 0;
  let failedCount = 0;

  // [Finding #07] Precompute class-wide folder ownership ONCE in O(N) across BOTH
  // `spck_uploads` AND `spck_session_submissions` so a student without a folder NEVER claims
  // another student's folder (e.g. A owns a folder whose name matches B's fullName) and a
  // pre-existing duplicate folder never silently writes into another student's directory on disk.
  const db = getDb();
  const normFolderKeyCache = new Map<string, string>();
  const getCachedFolderKey = (rawPath?: string | null): string => {
    const trimmed = String(rawPath || "").trim();
    if (!trimmed) return "";
    let cached = normFolderKeyCache.get(trimmed);
    if (cached === undefined) {
      cached = normalizeSpckFolderKey(trimmed);
      normFolderKeyCache.set(trimmed, cached);
    }
    return cached;
  };
  const ownedFolderPathsByStudent = new Map<string, Set<string>>();
  const folderOwnersByKey = new Map<string, Set<string>>();
  const uploadFolderOwnersByKey = new Map<string, Set<string>>();
  const registerFolderOwnership = (
    sid: string,
    rawPath: string | null | undefined,
    isSharedUploadRow: boolean
  ) => {
    const cleanSid = String(sid || "").trim();
    const trimmed = String(rawPath || "").trim();
    const key = getCachedFolderKey(trimmed);
    if (!cleanSid || !trimmed || !key) return;
    let pathsSet = ownedFolderPathsByStudent.get(cleanSid);
    if (!pathsSet) {
      pathsSet = new Set<string>();
      ownedFolderPathsByStudent.set(cleanSid, pathsSet);
    }
    pathsSet.add(trimmed);
    let ownersSet = folderOwnersByKey.get(key);
    if (!ownersSet) {
      ownersSet = new Set<string>();
      folderOwnersByKey.set(key, ownersSet);
    }
    ownersSet.add(cleanSid);
    if (isSharedUploadRow) {
      let uploadOwnersSet = uploadFolderOwnersByKey.get(key);
      if (!uploadOwnersSet) {
        uploadOwnersSet = new Set<string>();
        uploadFolderOwnersByKey.set(key, uploadOwnersSet);
      }
      uploadOwnersSet.add(cleanSid);
    }
  };
  for (const r of allDbRows) {
    registerFolderOwnership(r.studentId, r.localFolderPath, true);
  }
  const allClassSessionFolders = db
    .prepare(
      `SELECT studentId, localFolderPath
       FROM spck_session_submissions
       WHERE classId = ? AND TRIM(COALESCE(localFolderPath, '')) != ''`
    )
    .all(normalizedClassId) as Array<{ studentId: string; localFolderPath: string }>;
  for (const sRow of allClassSessionFolders) {
    registerFolderOwnership(sRow.studentId, sRow.localFolderPath, false);
  }

  let didAsyncDriveIoAfterStep1 = false;

  for (const rawRow of targetRows) {
    assertDriveThumbNotStopped(startStopEpoch);
    const stu = studentMap.get(rawRow.studentId);
    const fullName = stu?.fullName || rawRow.studentId;
    let driveMatch = matchResult.matchedByStudentId.get(rawRow.studentId);
    let ambiguousPhotoReason = matchResult.ambiguousReasonByStudentId.get(rawRow.studentId);
    let didLiveRootCheckForUnmatched = false;
    let latestLiveDriveFilesForStudent = classFolderFiles;
    const preNetworkRow = preNetworkRowsByStudentId.get(rawRow.studentId);
    const preNetworkStuSessions = preNetworkSessionsByStudentId.get(rawRow.studentId);
    const preNetworkTargetSess =
      options.sessionNumber !== undefined
        ? preNetworkStuSessions?.get(options.sessionNumber) ?? null
        : undefined;
    const row = preNetworkRow ?? rawRow;
    const hasSessionDriftedSinceEntry = (): boolean => {
      const liveMap = spckSessionRepo.findByStudent(normalizedClassId, row.studentId);
      for (const sn of [12, 13, 14] as const) {
        const preS = preNetworkStuSessions?.get(sn);
        const liveS = liveMap[String(sn) as "12" | "13" | "14"];
        if (!preS && !liveS) continue;
        if (!preS || !liveS) return true;
        if (
          Number(liveS.draftVersion ?? 0) !== preS.draftVersion ||
          String(liveS.draftStatus || "") !== preS.draftStatus ||
          String(liveS.approvedContentHash || "") !== preS.approvedContentHash ||
          normalizeSpckFolderKey(liveS.thumbnailPath) !==
            normalizeSpckFolderKey(preS.thumbnailPath) ||
          normalizeSpckFolderKey(liveS.localFolderPath) !==
            normalizeSpckFolderKey(preS.localFolderPath)
        ) {
          return true;
        }
      }
      return false;
    };
    const expectedTargetSessionVersionForDb =
      options.sessionNumber !== undefined
        ? preNetworkTargetSess
          ? preNetworkTargetSess.draftVersion
          : null
        : undefined;
    const expectedTargetSessionStatusForDb =
      options.sessionNumber !== undefined && preNetworkTargetSess
        ? preNetworkTargetSess.draftStatus
        : undefined;
    const protectedPathsLower = collectProtectedThumbPathsForStudent({
      classId: normalizedClassId,
      studentId: row.studentId,
      targetSessionNumber: options.sessionNumber,
      forceOverwriteSessionNumber: allowDemote ? options.sessionNumber : undefined,
    });

    try {
      // [P1-7 Ca 1 + F05 + H12] Reject immediately if a brand-new record was created by teacher during
      // `listFolder` (`listInsert`) OR if existing/post-seed shared/session state drifted before download!
      if (!preNetworkRow && !seededStudentIdsByThisSync.has(rawRow.studentId)) {
        throw new Error(
          "Bản ghi SPCK của học viên vừa được giáo viên tạo mới trong lúc đọc danh sách thư mục Google Drive (đã hủy đồng bộ để giữ nguyên lựa chọn của giáo viên)."
        );
      }
      if (preNetworkRow) {
        const liveRowBeforeDownload = spckUploadRepo.findOne(
          normalizedClassId,
          rawRow.studentId
        );
        const driftedDuringListing =
          !liveRowBeforeDownload ||
          normalizeSpckFolderKey(liveRowBeforeDownload.localFolderPath) !==
            normalizeSpckFolderKey(preNetworkRow.localFolderPath) ||
          (typeof preNetworkRow.draftSeq === "number" &&
            Number(liveRowBeforeDownload.draftSeq ?? 0) !== Number(preNetworkRow.draftSeq)) ||
          normalizeSpckFolderKey(liveRowBeforeDownload.thumbnailPath) !==
            normalizeSpckFolderKey(preNetworkRow.thumbnailPath) ||
          (typeof preNetworkRow.isConfirmedByTeacher === "number" &&
            Number(liveRowBeforeDownload.isConfirmedByTeacher ?? 0) !==
              Number(preNetworkRow.isConfirmedByTeacher)) ||
          hasSessionDriftedSinceEntry();
        if (driftedDuringListing) {
          throw new Error(
            "Bản ghi SPCK của học viên (thư mục/ảnh bìa/xác nhận/trạng thái duyệt) đã được giáo viên cập nhật trong lúc đọc danh sách thư mục Google Drive (đã hủy đồng bộ để giữ nguyên lựa chọn của giáo viên)."
          );
        }
      }
      // [A11] When a specific sessionNumber is targeted, verify target-session lock & folder
      // consistency BEFORE downloading, touching disk, or mutating spck_uploads!
      if (options.sessionNumber !== undefined && preNetworkTargetSess) {
        if (
          preNetworkTargetSess.draftStatus === "SAVING" ||
          preNetworkTargetSess.draftStatus === "PENDING_VERIFICATION"
        ) {
          const skipReason = `Buổi ${options.sessionNumber} đang ở trạng thái ${preNetworkTargetSess.draftStatus}; đã bỏ qua đồng bộ ảnh bìa để giữ nguyên bản đang nộp/chờ đối chiếu.`;
          warnings.push(`[${fullName}] ${skipReason}`);
          results.push({
            studentId: row.studentId,
            fullName,
            status: "SKIPPED",
            thumbnailPath:
              preNetworkTargetSess.thumbnailPath ||
              row.thumbnailPath ||
              DEFAULT_SPCK_THUMBNAIL_PATH,
            matchedFileName: driveMatch?.file.name,
            driveFileId: driveMatch?.file.id,
            matchTier: driveMatch?.tier,
            errorMessage: skipReason,
          });
          continue;
        }
        const targetIsVerifiedNow = Boolean(
          preNetworkTargetSess.lastVerifiedAt ||
            preNetworkTargetSess.draftStatus === "VERIFIED"
        );
        const targetBlockedByLock =
          (targetIsVerifiedNow &&
            (!allowDemote || options.forceOverwriteVerifiedSession !== true)) ||
          (preNetworkTargetSess.draftStatus === "APPROVED" && !allowDemote);
        if (targetBlockedByLock) {
          const skipReason = targetIsVerifiedNow
            ? `Buổi ${options.sessionNumber} đã xác minh trên LMS (VERIFIED); đã bỏ qua đồng bộ ảnh bìa.`
            : `Buổi ${options.sessionNumber} đã được duyệt (APPROVED); đã bỏ qua đồng bộ ảnh bìa.`;
          warnings.push(`[${fullName}] ${skipReason}`);
          results.push({
            studentId: row.studentId,
            fullName,
            status: "SKIPPED",
            thumbnailPath:
              preNetworkTargetSess.thumbnailPath ||
              row.thumbnailPath ||
              DEFAULT_SPCK_THUMBNAIL_PATH,
            matchedFileName: driveMatch?.file.name,
            driveFileId: driveMatch?.file.id,
            matchTier: driveMatch?.tier,
            errorMessage: skipReason,
          });
          continue;
        }
        const targetSessFolderKey = normalizeSpckFolderKey(
          preNetworkTargetSess.localFolderPath
        );
        const sharedFolderKeyNow = normalizeSpckFolderKey(row.localFolderPath);
        const targetFolderConflictsWithShared = Boolean(
          preNetworkTargetSess.isDraftInitialized === 1 &&
            (Boolean(targetSessFolderKey) || Boolean(sharedFolderKeyNow)) &&
            targetSessFolderKey !== sharedFolderKeyNow
        );
        if (targetFolderConflictsWithShared) {
          const skipReason = `Buổi ${options.sessionNumber} đang gắn thư mục riêng khác với thư mục chung của học viên (xung đột thư mục giữa các buổi); đã bỏ qua đồng bộ ảnh bìa để giữ nguyên dữ liệu hai buổi.`;
          warnings.push(`[${fullName}] ${skipReason}`);
          results.push({
            studentId: row.studentId,
            fullName,
            status: "SKIPPED",
            thumbnailPath:
              preNetworkTargetSess.thumbnailPath ||
              row.thumbnailPath ||
              DEFAULT_SPCK_THUMBNAIL_PATH,
            matchedFileName: driveMatch?.file.name,
            driveFileId: driveMatch?.file.id,
            matchTier: driveMatch?.tier,
            errorMessage: skipReason,
          });
          continue;
        }
      } else if (options.sessionNumber !== undefined && !preNetworkTargetSess) {
        // [F12 s12-before-s14] If target session (e.g. S12) has NOT been initialized yet while a
        // later session (e.g. S14) already exists, opening S12 later will NOT inherit backwards
        // from `spck_uploads`. Skip BEFORE downloading or touching `spck_uploads` so we never
        // falsely report `APPLIED_DRIVE` or disturb Session 14!
        const existingLaterSessions = preNetworkStuSessions
          ? Array.from(preNetworkStuSessions.keys())
              .filter((sn) => sn > options.sessionNumber!)
              .sort((a, b) => a - b)
          : [];
        if (existingLaterSessions.length > 0) {
          const skipReason = `Buổi ${options.sessionNumber} chưa được khởi tạo nháp trong khi đã có dữ liệu buổi sau (Buổi ${existingLaterSessions.join(", ")}); đã bỏ qua đồng bộ ảnh bìa trước khi tải để tránh báo áp dụng ảo và bảo toàn buổi sau.`;
          warnings.push(`[${fullName}] ${skipReason}`);
          results.push({
            studentId: row.studentId,
            fullName,
            status: "SKIPPED",
            thumbnailPath: row.thumbnailPath || DEFAULT_SPCK_THUMBNAIL_PATH,
            matchedFileName: driveMatch?.file.name,
            driveFileId: driveMatch?.file.id,
            matchTier: driveMatch?.tier,
            errorMessage: skipReason,
          });
          continue;
        }
      }

      // [I14] Before falling back to default MindX logo (which replaces & deletes `thumb_gdrive_*`
      // on disk) when a student had neither a unique match nor ambiguity in Step 1, re-list the
      // live Google Drive folder and re-run `matchDrivePhotosToStudents` against the live full
      // roster so late-uploaded unique photos (`photo/late`) are applied and late-uploaded
      // duplicate/ambiguous photos (`photo/ambiguous`) skip safely preserving the existing thumbnail!
      if (!driveMatch && !ambiguousPhotoReason) {
        const refreshFolderId =
          matchedClassFolder?.id ||
          (!resolvedFromRootFolder && rootDriveFolderId !== DEFAULT_SPCK_STUDENT_THUMBNAIL_FOLDER_ID
            ? rootDriveFolderId
            : "");
        if (refreshFolderId) {
          assertDriveThumbNotStopped(startStopEpoch);
          didAsyncDriveIoAfterStep1 = true;
          if (resolvedFromRootFolder) {
            await assertLiveResolvedClassSubfolderStillValid();
            didLiveRootCheckForUnmatched = true;
          }
          assertDriveThumbNotStopped(startStopEpoch);
          const freshClassFolderFiles = await listDriveFolderWithFallback(
            refreshFolderId,
            normalizedClassId,
            options._testDriveProvider
          );
          assertDriveThumbNotStopped(startStopEpoch);
          const liveAllClassStudentsForRefresh = studentRepo.findByClass(normalizedClassId, false);
          if (studentMap.has(row.studentId)) {
            const liveRefreshStu = liveAllClassStudentsForRefresh.find(
              (s) => s.studentId === row.studentId
            );
            if (!liveRefreshStu || Number(liveRefreshStu.isActive) === 0) {
              throw new Error(
                `Học viên '${fullName}' (${row.studentId}) đã nghỉ học hoặc không còn trong danh sách lớp hoạt động (đã hủy đồng bộ ảnh bìa).`
              );
            }
            if (String(liveRefreshStu.fullName || "").trim() !== String(fullName || "").trim()) {
              throw new Error(
                `Họ tên học viên '${fullName}' (${row.studentId}) vừa thay đổi thành '${liveRefreshStu.fullName}' trong lúc kiểm tra lại Google Drive (đã hủy đồng bộ ảnh bìa).`
              );
            }
          }
          if (!matchedClassFolder && refreshFolderId === rootDriveFolderId) {
            const hasLateImagesInDirectRoot = freshClassFolderFiles.some(
              (e) =>
                e &&
                !e.isFolder &&
                VALID_DRIVE_IMAGE_EXTS.has(path.extname(e.name).toLowerCase())
            );
            if (hasLateImagesInDirectRoot) {
              matchedClassFolder = {
                id: rootDriveFolderId,
                name: normalizedClassId,
                isFolder: true,
              };
            }
          }
          latestLiveDriveFilesForStudent = freshClassFolderFiles;
          const liveUnmatchedReMatch = matchDrivePhotosToStudents(
            freshClassFolderFiles,
            liveAllClassStudentsForRefresh,
            normalizedClassId
          );
          driveMatch = liveUnmatchedReMatch.matchedByStudentId.get(row.studentId);
          ambiguousPhotoReason = liveUnmatchedReMatch.ambiguousReasonByStudentId.get(row.studentId);
          if (!driveMatch && ambiguousPhotoReason && !warnings.includes(ambiguousPhotoReason)) {
            warnings.push(ambiguousPhotoReason);
          }
          if (preNetworkRow) {
            const liveRowAfterUnmatchedRelist = spckUploadRepo.findOne(
              normalizedClassId,
              row.studentId
            );
            const driftedDuringUnmatchedRelist =
              !liveRowAfterUnmatchedRelist ||
              normalizeSpckFolderKey(liveRowAfterUnmatchedRelist.localFolderPath) !==
                normalizeSpckFolderKey(preNetworkRow.localFolderPath) ||
              (typeof preNetworkRow.draftSeq === "number" &&
                Number(liveRowAfterUnmatchedRelist.draftSeq ?? 0) !==
                  Number(preNetworkRow.draftSeq)) ||
              normalizeSpckFolderKey(liveRowAfterUnmatchedRelist.thumbnailPath) !==
                normalizeSpckFolderKey(preNetworkRow.thumbnailPath) ||
              (typeof preNetworkRow.isConfirmedByTeacher === "number" &&
                Number(liveRowAfterUnmatchedRelist.isConfirmedByTeacher ?? 0) !==
                  Number(preNetworkRow.isConfirmedByTeacher)) ||
              hasSessionDriftedSinceEntry();
            if (driftedDuringUnmatchedRelist) {
              throw new Error(
                "Bản ghi SPCK của học viên (thư mục/ảnh bìa/xác nhận/trạng thái duyệt) đã được giáo viên cập nhật trong lúc kiểm tra lại thư mục Google Drive (đã hủy đồng bộ để giữ nguyên lựa chọn của giáo viên)."
              );
            }
          }
        }
      }

      // [F09 dupe-1/dupe-2 + I14] If Drive photo matching for this student was AMBIGUOUS (e.g. 2+
      // equal-score duplicate files on Drive — either initially or discovered on live re-list),
      // skip cleanly BEFORE downloading or overwriting their existing thumbnail / draftVersion!
      if (!driveMatch && ambiguousPhotoReason) {
        results.push({
          studentId: row.studentId,
          fullName,
          status: "SKIPPED",
          thumbnailPath:
            preNetworkTargetSess?.thumbnailPath ||
            row.thumbnailPath ||
            DEFAULT_SPCK_THUMBNAIL_PATH,
          errorMessage: ambiguousPhotoReason,
        });
        continue;
      }

      let studentFolder = String(row.localFolderPath || "").trim();
      const isFolderOwnedByOtherAnySession = (candidatePath: string): boolean => {
        const key = getCachedFolderKey(candidatePath);
        if (!key) return false;
        const cachedOwners = folderOwnersByKey.get(key);
        if (cachedOwners && Array.from(cachedOwners).some((oid) => oid !== row.studentId)) {
          return true;
        }
        return (
          findAllOtherSpckFolderOwnersInClass(
            normalizedClassId,
            row.studentId,
            candidatePath
          ).length > 0
        );
      };
      if (!studentFolder && driveMatch) {
        const defaultRoot = resolveDefaultSpckClassFolder(normalizedClassId, {
          createIfMissing: true,
        });
        assertSafeRealDirectory(defaultRoot);
        const otherStudentFolderPaths: string[] = [];
        for (const [ownerSid, pathsSet] of ownedFolderPathsByStudent.entries()) {
          if (ownerSid === row.studentId) continue;
          for (const p of pathsSet) otherStudentFolderPaths.push(p);
        }
        studentFolder = resolveStudentFolderInsideClassRoot(
          defaultRoot,
          fullName,
          row.studentId,
          otherStudentFolderPaths
        );
        if (isFolderOwnedByOtherAnySession(studentFolder)) {
          const safeSidSlug =
            String(row.studentId || "")
              .replace(/[^A-Za-z0-9_-]+/g, "_")
              .replace(/^_+|_+$/g, "") || "student";
          const cleanBaseName =
            String(fullName || row.studentId)
              .replace(/[<>:"/\\|?*\x00-\x1F]/g, " ")
              .replace(/\s+/g, " ")
              .trim()
              .replace(/\.+$/, "")
              .trim() || safeSidSlug;
          let uniqueCandidate = path.join(defaultRoot, `${cleanBaseName}_${safeSidSlug}`);
          let suffix = 2;
          while (isFolderOwnedByOtherAnySession(uniqueCandidate) && suffix <= 100) {
            uniqueCandidate = path.join(
              defaultRoot,
              `${cleanBaseName}_${safeSidSlug}_${suffix}`
            );
            suffix++;
          }
          if (isFolderOwnedByOtherAnySession(uniqueCandidate)) {
            throw new Error(
              `Không thể tạo thư mục riêng không trùng chủ sở hữu cho học viên '${fullName}' (${row.studentId}).`
            );
          }
          studentFolder = uniqueCandidate;
        }
        assertSafeRealDirectory(studentFolder, defaultRoot);
        if (!fs.existsSync(studentFolder)) {
          fs.mkdirSync(assertPathAllowed(studentFolder), { recursive: true });
        }
      } else if (studentFolder) {
        // Guard against writing Drive thumbnails into a pre-existing conflicting folder owned by
        // another student in `spck_uploads` or at the target `options.sessionNumber`.
        const key = getCachedFolderKey(studentFolder);
        const otherUploadOwners = key
          ? Array.from(uploadFolderOwnersByKey.get(key) || []).filter(
              (oid) => oid !== row.studentId
            )
          : [];
        const otherTargetSessionOwners =
          options.sessionNumber && key
            ? findSpckFolderOwnersAtSession(
                normalizedClassId,
                options.sessionNumber,
                studentFolder
              ).filter((oid) => oid !== row.studentId)
            : [];
        const conflictingIds = Array.from(
          new Set([...otherUploadOwners, ...otherTargetSessionOwners])
        ).sort();
        if (conflictingIds.length > 0) {
          const ownerLabels = conflictingIds
            .map((oid) => {
              const name = studentMap.get(oid)?.fullName || "";
              return name && name !== oid ? `${name} (${oid})` : oid;
            })
            .join(", ");
          throw new Error(
            `Thư mục '${studentFolder}' đang bị trùng chủ sở hữu với học viên khác (${ownerLabels}). Đã hủy đồng bộ ảnh bìa để tránh ghi đè chéo thư mục.`
          );
        }
      }
      const safeStudentFolder = studentFolder
        ? assertSafeRealDirectory(studentFolder)
        : "";
      const ownerDir = safeStudentFolder
        ? assertSafeRealDirectory(
            path.join(safeStudentFolder, OWNER_UPLOADS_DIR_NAME),
            safeStudentFolder
          )
        : "";

      if (driveMatch && ownerDir) {
        matchedFromDriveCount++;
        const safeFileId = driveMatch.file.id.replace(/[^a-zA-Z0-9_-]/g, "");
        if (!safeFileId) {
          throw new Error(`Mã tệp Google Drive không hợp lệ cho '${driveMatch.file.name}'.`);
        }

        const existingExtCandidates = [".png", ".jpg", ".webp"];
        let cachedPath = "";
        if (!forceRedownload && fs.existsSync(ownerDir)) {
          const activeManifest = readActiveGdriveThumbManifest(ownerDir);
          if (
            activeManifest?.status === "ACTIVE" &&
            activeManifest.fileId === driveMatch.file.id &&
            activeManifest.activeFileName
          ) {
            const manifestTarget = assertPathAllowed(
              path.join(ownerDir, path.basename(activeManifest.activeFileName))
            );
            try {
              const st = fs.lstatSync(manifestTarget);
              if (!st.isSymbolicLink() && st.isFile() && st.size > 32) {
                const buf = fs.readFileSync(manifestTarget);
                if (
                  validateDownloadedDriveImageBuffer(
                    buf,
                    activeManifest.activeFileName
                  ).valid
                ) {
                  cachedPath = manifestTarget;
                }
              }
            } catch {}
          }
          if (!cachedPath) {
            for (const candExt of existingExtCandidates) {
              const candidateName = `thumb_gdrive_${safeFileId}${candExt}`;
              const candidateFull = assertPathAllowed(path.join(ownerDir, candidateName));
              try {
                const st = fs.lstatSync(candidateFull);
                if (!st.isSymbolicLink() && st.isFile() && st.size > 32) {
                  const buf = fs.readFileSync(candidateFull);
                  if (validateDownloadedDriveImageBuffer(buf, candidateName).valid) {
                    cachedPath = candidateFull;
                    break;
                  }
                }
              } catch {}
            }
          }
        }

        let latestVerifiedDriveFiles = latestLiveDriveFilesForStudent;
        let didLiveDriveRelist = false;
        const activeDriveMatch = driveMatch;
        const assertLiveStudentActiveAndUniqueMatch = async (opts?: {
          relistDriveFolder?: boolean;
        }): Promise<void> => {
          assertDriveThumbNotStopped(startStopEpoch);
          let liveAllClassStudents = studentRepo.findByClass(normalizedClassId, false);
          let liveStu = liveAllClassStudents.find((s) => s.studentId === row.studentId);
          if (!liveStu || Number(liveStu.isActive) === 0) {
            throw new Error(
              `Học viên '${fullName}' (${row.studentId}) đã nghỉ học hoặc không còn trong danh sách lớp hoạt động (đã hủy ghi tệp và giữ nguyên ảnh bìa hiện tại).`
            );
          }
          if (String(liveStu.fullName || "").trim() !== String(fullName || "").trim()) {
            throw new Error(
              `Họ tên học viên '${fullName}' (${row.studentId}) vừa thay đổi thành '${liveStu.fullName}' trong lúc đồng bộ ảnh bìa (đã hủy ghi tệp và giữ nguyên ảnh bìa hiện tại).`
            );
          }

          if (opts?.relistDriveFolder) {
            if (!matchedClassFolder?.id) {
              throw new Error(
                `Không xác định được thư mục lớp Google Drive khi đối chiếu lại trước lúc lưu ảnh bìa cho '${fullName}'.`
              );
            }
            didAsyncDriveIoAfterStep1 = true;
            if (resolvedFromRootFolder) {
              await assertLiveResolvedClassSubfolderStillValid();
            }
            assertDriveThumbNotStopped(startStopEpoch);
            const freshClassFolderFiles = await listDriveFolderWithFallback(
              matchedClassFolder.id,
              normalizedClassId,
              options._testDriveProvider
            );
            assertDriveThumbNotStopped(startStopEpoch);
            liveAllClassStudents = studentRepo.findByClass(normalizedClassId, false);
            liveStu = liveAllClassStudents.find((s) => s.studentId === row.studentId);
            if (!liveStu || Number(liveStu.isActive) === 0) {
              throw new Error(
                `Học viên '${fullName}' (${row.studentId}) đã nghỉ học hoặc không còn trong danh sách lớp hoạt động (đã hủy ghi tệp và giữ nguyên ảnh bìa hiện tại).`
              );
            }
            if (String(liveStu.fullName || "").trim() !== String(fullName || "").trim()) {
              throw new Error(
                `Họ tên học viên '${fullName}' (${row.studentId}) vừa thay đổi thành '${liveStu.fullName}' trong lúc kiểm tra lại Google Drive (đã hủy ghi tệp và giữ nguyên ảnh bìa hiện tại).`
              );
            }
            latestVerifiedDriveFiles = freshClassFolderFiles;
            didLiveDriveRelist = true;
          }

          const freshFile = latestVerifiedDriveFiles.find(
            (f) => f && !f.isFolder && f.id === activeDriveMatch.file.id
          );
          if (!freshFile) {
            throw new Error(
              `Tệp ảnh '${activeDriveMatch.file.name}' (ID: ${activeDriveMatch.file.id}) không còn tồn tại trong thư mục Google Drive của lớp (đã hủy ghi tệp và giữ nguyên ảnh bìa hiện tại).`
            );
          }
          if (freshFile.name !== activeDriveMatch.file.name) {
            throw new Error(
              `Tệp ảnh Google Drive (ID: ${activeDriveMatch.file.id}) vừa đổi tên từ '${activeDriveMatch.file.name}' sang '${freshFile.name}' trong lúc tải ảnh bìa (đã hủy ghi tệp và giữ nguyên ảnh bìa hiện tại).`
            );
          }

          const liveMatchResult = matchDrivePhotosToStudents(
            latestVerifiedDriveFiles,
            liveAllClassStudents,
            normalizedClassId
          );
          const liveAmbigReason = liveMatchResult.ambiguousReasonByStudentId.get(row.studentId);
          const liveDriveMatch = liveMatchResult.matchedByStudentId.get(row.studentId);
          if (
            liveAmbigReason ||
            !liveDriveMatch ||
            liveDriveMatch.file.id !== activeDriveMatch.file.id ||
            liveDriveMatch.file.name !== activeDriveMatch.file.name ||
            liveDriveMatch.tier !== activeDriveMatch.tier
          ) {
            throw new Error(
              liveAmbigReason ||
                `Danh sách tệp Google Drive hoặc danh sách học viên lớp vừa thay đổi trong lúc tải ảnh bìa khiến ảnh '${activeDriveMatch.file.name}' không còn khớp duy nhất với '${fullName}' (đã hủy ghi tệp và giữ nguyên ảnh bìa hiện tại).`
            );
          }
        };

        let finalDriveThumbPath = cachedPath;
        let usedCache = Boolean(cachedPath);
        let downloadedBufToWrite: Buffer | null = null;
        let shouldWriteDownloadedBuf = false;

        if (!finalDriveThumbPath) {
          assertDriveThumbNotStopped(startStopEpoch);
          didAsyncDriveIoAfterStep1 = true;
          const buf = await downloadDriveFileWithFallback(
            driveMatch.file.id,
            normalizedClassId,
            options._testDriveProvider
          );
          // [F10 + G09 + G10 + H08] Immediately after async download completes and BEFORE any DB/disk write:
          // verify Stop Bot / stopEpoch did not change, student is still active with same fullName,
          // re-list `rootDriveFolderId` (when resolved from root) to verify class subfolder ID/name/campus/suffix,
          // AND re-list the live Google Drive class folder to verify file ID, filename & unique match!
          await assertLiveStudentActiveAndUniqueMatch({ relistDriveFolder: true });
          const check = validateDownloadedDriveImageBuffer(buf, driveMatch.file.name);
          if (!check.valid || !check.detectedExt) {
            throw new Error(check.reason || "Ảnh tải từ Google Drive không hợp lệ.");
          }

          // [Drive-1 + Drive-2 + P1-DRIVE2-SAME-FOLDER-DRIFT] Immediately after async download
          // completes, re-verify student folder/draftSeq/thumbnail/confirmation freshness AND
          // class-wide folder ownership BEFORE touching `ownerDir`, writing any file, modifying
          // `.active_gdrive_thumb.json`, or deleting any obsolete Drive thumbnails!
          const freshRowAfterDownload = spckUploadRepo.findOne(
            normalizedClassId,
            row.studentId
          );
          const hasMidDownloadStudentDrift =
            !freshRowAfterDownload ||
            normalizeSpckFolderKey(freshRowAfterDownload.localFolderPath) !==
              normalizeSpckFolderKey(row.localFolderPath || "") ||
            (typeof row.draftSeq === "number" &&
              Number(freshRowAfterDownload.draftSeq ?? 0) !== Number(row.draftSeq)) ||
            normalizeSpckFolderKey(freshRowAfterDownload.thumbnailPath) !==
              normalizeSpckFolderKey(row.thumbnailPath || "") ||
            (typeof row.isConfirmedByTeacher === "number" &&
              Number(freshRowAfterDownload.isConfirmedByTeacher ?? 0) !==
                Number(row.isConfirmedByTeacher)) ||
            hasSessionDriftedSinceEntry();
          if (hasMidDownloadStudentDrift) {
            throw new Error(
              "Bản ghi SPCK của học viên (thư mục/ảnh bìa/xác nhận/trạng thái duyệt) đã được giáo viên cập nhật trong lúc tải ảnh bìa từ Google Drive (đã hủy ghi tệp và giữ nguyên lựa chọn của giáo viên)."
            );
          }
          if (!row.localFolderPath) {
            const liveOtherOwners = findAllOtherSpckFolderOwnersInClass(
              normalizedClassId,
              row.studentId,
              safeStudentFolder
            );
            if (liveOtherOwners.length > 0) {
              throw new Error(
                `Thư mục '${safeStudentFolder}' vừa được gán cho học viên khác trong lúc tải ảnh bìa (${liveOtherOwners.join(", ")}). Đã hủy ghi đĩa và giữ nguyên ảnh bìa hiện tại.`
              );
            }
          } else {
            const liveOtherUploads = db
              .prepare(
                `SELECT studentId, localFolderPath
                 FROM spck_uploads
                 WHERE classId = ? AND studentId != ? AND TRIM(COALESCE(localFolderPath, '')) != ''`
              )
              .all(normalizedClassId, row.studentId) as Array<{
              studentId: string;
              localFolderPath: string;
            }>;
            const targetKeyNow = normalizeSpckFolderKey(safeStudentFolder);
            const liveConflicting = new Set<string>(
              liveOtherUploads
                .filter((u) => normalizeSpckFolderKey(u.localFolderPath) === targetKeyNow)
                .map((u) => u.studentId)
            );
            if (options.sessionNumber) {
              for (const oid of findSpckFolderOwnersAtSession(
                normalizedClassId,
                options.sessionNumber,
                safeStudentFolder
              )) {
                if (oid !== row.studentId) liveConflicting.add(oid);
              }
            }
            if (liveConflicting.size > 0) {
              throw new Error(
                `Thư mục '${safeStudentFolder}' vừa phát sinh trùng chủ sở hữu (${Array.from(liveConflicting).sort().join(", ")}). Đã hủy ghi đĩa để tránh ảnh hưởng học viên khác.`
              );
            }
          }

          if (fs.existsSync(ownerDir)) {
            assertSafeRealDirectory(ownerDir, safeStudentFolder);
          }

          const liveProtectedPathsLower = collectProtectedThumbPathsForClass({
            classId: normalizedClassId,
            studentId: row.studentId,
            targetSessionNumber: options.sessionNumber,
            forceOverwriteSessionNumber: allowDemote ? options.sessionNumber : undefined,
          });
          const newSha256 = crypto.createHash("sha256").update(buf).digest("hex");
          const sha8 = newSha256.slice(0, 8);
          const baseName = `thumb_gdrive_${safeFileId}${check.detectedExt}`;
          let candidateWritePath = assertPathAllowed(path.join(ownerDir, baseName));

          // Never overwrite a frozen/protected snapshot or another student's referenced file on disk.
          const isProtectedAndDifferent = (targetPath: string): "REUSE" | "COLLISION" | "WRITE" => {
            const lower = path.resolve(targetPath).toLowerCase();
            if (!liveProtectedPathsLower.has(lower)) {
              return "WRITE";
            }
            const st = fs.lstatSync(targetPath, { throwIfNoEntry: false });
            if (st && !st.isSymbolicLink() && st.isFile()) {
              const existingSha = crypto
                .createHash("sha256")
                .update(fs.readFileSync(targetPath))
                .digest("hex");
              return existingSha === newSha256 ? "REUSE" : "COLLISION";
            }
            return "WRITE";
          };

          let disposition = isProtectedAndDifferent(candidateWritePath);
          if (disposition === "COLLISION") {
            const fallbackSuffixes = [
              sha8,
              newSha256.slice(0, 16),
              newSha256.slice(0, 32),
              `${sha8}_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`,
            ];
            for (const suffix of fallbackSuffixes) {
              const altName = `thumb_gdrive_${safeFileId}_${suffix}${check.detectedExt}`;
              const altPath = assertPathAllowed(path.join(ownerDir, altName));
              const altDisp = isProtectedAndDifferent(altPath);
              if (altDisp !== "COLLISION") {
                candidateWritePath = altPath;
                disposition = altDisp;
                break;
              }
            }
          }

          finalDriveThumbPath = candidateWritePath;
          if (
            disposition === "COLLISION" ||
            (disposition !== "REUSE" &&
              liveProtectedPathsLower.has(path.resolve(finalDriveThumbPath).toLowerCase()))
          ) {
            throw new Error(
              `[Security] Không thể ghi đè tệp ảnh bìa đang được khóa trong lịch sử đã nộp: ${finalDriveThumbPath}`
            );
          }

          downloadedBufToWrite = buf;
          shouldWriteDownloadedBuf = disposition !== "REUSE";
          usedCache = false;
        } else {
          // [F10 + G09 + G10] Even when reusing a local cached file, re-verify Stop Bot / stopEpoch,
          // live active student, live Drive folder listing, and DB freshness BEFORE capturing snapshots & committing!
          await assertLiveStudentActiveAndUniqueMatch({ relistDriveFolder: true });
          const freshRowAfterCachedRelist = spckUploadRepo.findOne(
            normalizedClassId,
            row.studentId
          );
          const hasCachedRelistDrift =
            !freshRowAfterCachedRelist ||
            normalizeSpckFolderKey(freshRowAfterCachedRelist.localFolderPath) !==
              normalizeSpckFolderKey(row.localFolderPath || "") ||
            (typeof row.draftSeq === "number" &&
              Number(freshRowAfterCachedRelist.draftSeq ?? 0) !== Number(row.draftSeq)) ||
            normalizeSpckFolderKey(freshRowAfterCachedRelist.thumbnailPath) !==
              normalizeSpckFolderKey(row.thumbnailPath || "") ||
            (typeof row.isConfirmedByTeacher === "number" &&
              Number(freshRowAfterCachedRelist.isConfirmedByTeacher ?? 0) !==
                Number(row.isConfirmedByTeacher)) ||
            hasSessionDriftedSinceEntry();
          if (hasCachedRelistDrift) {
            throw new Error(
              "Bản ghi SPCK của học viên đã được giáo viên cập nhật trong lúc kiểm tra lại Google Drive (đã hủy đồng bộ để giữ nguyên lựa chọn của giáo viên)."
            );
          }
        }

        // [P1-6 + P1-DRIVE1-DB-BEFORE-DISK] Pre-check target image path & capture exact snapshots
        // of SQLite state, prior image bytes (if same-filename overwrite), and prior manifest bytes
        // BEFORE DB commit. Wrap BOTH image write AND manifest write inside a single atomic rollback
        // `try/catch` (BEFORE `cleanupObsoleteGdriveThumbFiles`) so ANY failure rolls back DB, image,
        // and manifest completely!
        const manifestPathForCommit = assertPathAllowed(
          path.join(ownerDir, ACTIVE_GDRIVE_THUMB_MANIFEST)
        );
        if (shouldWriteDownloadedBuf && downloadedBufToWrite) {
          const existingTargetStat = fs.lstatSync(finalDriveThumbPath, {
            throwIfNoEntry: false,
          });
          if (
            existingTargetStat &&
            !existingTargetStat.isSymbolicLink() &&
            !existingTargetStat.isFile()
          ) {
            throw new Error(
              `Đường dẫn ảnh bìa đích không phải tệp hợp lệ (bị chặn bởi thư mục/thiết bị): ${finalDriveThumbPath}`
            );
          }
          if (fs.lstatSync(ownerDir, { throwIfNoEntry: false })) {
            assertSafeRealDirectory(ownerDir, safeStudentFolder);
          }
        }
        const existingManifestStat = fs.lstatSync(manifestPathForCommit, {
          throwIfNoEntry: false,
        });
        if (
          existingManifestStat &&
          !existingManifestStat.isSymbolicLink() &&
          !existingManifestStat.isFile()
        ) {
          throw new Error(
            `Đường dẫn manifest ảnh bìa không phải tệp hợp lệ: ${manifestPathForCommit}`
          );
        }

        const nextGallery = computeNextGalleryAfterThumbnailChange({
          oldThumbnailPath: row.thumbnailPath,
          newThumbnailPath: finalDriveThumbPath,
          currentScreenshotsJson: row.screenshotsJson,
        });

        const priorUploadSnapshot = db
          .prepare(
            `SELECT localFolderPath, thumbnailPath, screenshotsJson, draftSeq, status, contentHash, approvedSessionNumber, updatedAt
             FROM spck_uploads
             WHERE classId = ? AND studentId = ?`
          )
          .get(normalizedClassId, row.studentId) as
          | {
              localFolderPath?: string | null;
              thumbnailPath?: string | null;
              screenshotsJson?: string | null;
              draftSeq?: number | null;
              status?: string | null;
              contentHash?: string | null;
              approvedSessionNumber?: number | null;
              updatedAt?: string | null;
            }
          | undefined;
        const priorSessionSnapshots = ([12, 13, 14] as const)
          .map((sn) => spckSessionRepo.findOne(normalizedClassId, row.studentId, sn))
          .filter((s): s is NonNullable<typeof s> => Boolean(s));
        const priorImageBytes: Buffer | null =
          shouldWriteDownloadedBuf &&
          fs.lstatSync(finalDriveThumbPath, { throwIfNoEntry: false })?.isFile()
            ? fs.readFileSync(finalDriveThumbPath)
            : null;
        const priorManifestBytes: Buffer | null = existingManifestStat?.isFile()
          ? fs.readFileSync(manifestPathForCommit)
          : null;

        const rollbackDbSnapshotOnDiskError = () => {
          try {
            const runRollback = db.transaction(() => {
              if (priorUploadSnapshot) {
                db.prepare(
                  `UPDATE spck_uploads
                   SET localFolderPath = ?,
                       thumbnailPath = ?,
                       screenshotsJson = ?,
                       draftSeq = ?,
                       status = ?,
                       contentHash = ?,
                       approvedSessionNumber = ?,
                       updatedAt = ?
                   WHERE classId = ? AND studentId = ?`
                ).run(
                  priorUploadSnapshot.localFolderPath ?? "",
                  priorUploadSnapshot.thumbnailPath ?? "",
                  priorUploadSnapshot.screenshotsJson ?? "[]",
                  priorUploadSnapshot.draftSeq ?? 0,
                  priorUploadSnapshot.status ?? "DRAFT",
                  priorUploadSnapshot.contentHash ?? "",
                  priorUploadSnapshot.approvedSessionNumber ?? null,
                  priorUploadSnapshot.updatedAt ?? new Date().toISOString(),
                  normalizedClassId,
                  row.studentId
                );
              }
              for (const ps of priorSessionSnapshots) {
                db.prepare(
                  `UPDATE spck_session_submissions
                   SET thumbnailPath = ?,
                       screenshotsJson = ?,
                       draftVersion = ?,
                       draftStatus = ?,
                       approvedContentHash = ?,
                       approvedSnapshotJson = ?,
                       approvedAt = ?,
                       updatedAt = ?
                   WHERE classId = ? AND studentId = ? AND sessionNumber = ?`
                ).run(
                  ps.thumbnailPath ?? "",
                  ps.screenshotsJson ?? "[]",
                  ps.draftVersion,
                  ps.draftStatus,
                  ps.approvedContentHash ?? "",
                  ps.approvedSnapshotJson ?? "{}",
                  ps.approvedAt ?? null,
                  ps.updatedAt ?? new Date().toISOString(),
                  normalizedClassId,
                  row.studentId,
                  ps.sessionNumber
                );
              }
            });
            if (typeof (runRollback as unknown as { immediate?: () => void }).immediate === "function") {
              (runRollback as unknown as { immediate: () => void }).immediate();
            } else {
              runRollback();
            }
          } catch {}
        };

        // [Drive-1 + Drive-2 + P1-6 + F10] Re-verify Stop Bot, live active student & unique match,
        // then commit atomic DB transaction FIRST (verifying expectedFolderPath, expectedDraftSeq/
        // thumbnail/confirmation, and class-wide folder ownership inside BEGIN IMMEDIATE).
        // ONLY AFTER DB succeeds do we materialize the new image file AND write `.active_gdrive_thumb.json`
        // inside one atomic rollback block; cleanup runs ONLY after DB + image + manifest all succeed!
        await assertLiveStudentActiveAndUniqueMatch({
          relistDriveFolder: !didLiveDriveRelist,
        });
        assertDriveThumbNotStopped(startStopEpoch);
        if (hasSessionDriftedSinceEntry()) {
          throw new Error(
            "Bản nháp theo buổi của học viên đã được giáo viên cập nhật trong lúc đồng bộ ảnh bìa (đã hủy ghi để giữ nguyên lựa chọn của giáo viên)."
          );
        }
        applyDriveThumbnailDbUpdate({
          classId: normalizedClassId,
          row,
          resolvedThumb: finalDriveThumbPath,
          nextGallery,
          newLocalFolderPath: row.localFolderPath ? undefined : safeStudentFolder,
          sessionNumber: options.sessionNumber,
          allowDemote,
          forceOverwriteVerifiedSession: options.forceOverwriteVerifiedSession === true,
          expectedTargetSessionVersion: expectedTargetSessionVersionForDb,
          expectedTargetSessionStatus: expectedTargetSessionStatusForDb,
        });

        const imgTmpPath = `${finalDriveThumbPath}.tmp`;
        const manifestTmpPath = `${manifestPathForCommit}.tmp`;
        const activeFileName = path.basename(finalDriveThumbPath);
        let imageMaterialized = false;
        let manifestTouched = false;
        try {
          if (shouldWriteDownloadedBuf && downloadedBufToWrite) {
            if (!fs.existsSync(ownerDir)) {
              fs.mkdirSync(ownerDir, { recursive: true });
            }
            assertSafeRealDirectory(ownerDir, safeStudentFolder);
            const targetStatNow = fs.lstatSync(finalDriveThumbPath, {
              throwIfNoEntry: false,
            });
            if (targetStatNow?.isSymbolicLink()) {
              fs.unlinkSync(finalDriveThumbPath);
            } else if (targetStatNow && !targetStatNow.isFile()) {
              throw new Error(
                `Đường dẫn ảnh bìa đích không phải tệp hợp lệ: ${finalDriveThumbPath}`
              );
            }
            const imgTmpStat = fs.lstatSync(imgTmpPath, { throwIfNoEntry: false });
            if (imgTmpStat && (imgTmpStat.isFile() || imgTmpStat.isSymbolicLink())) {
              fs.unlinkSync(imgTmpPath);
            }
            fs.writeFileSync(imgTmpPath, downloadedBufToWrite);
            fs.renameSync(imgTmpPath, finalDriveThumbPath);
            imageMaterialized = true;
            const finalStat = fs.lstatSync(finalDriveThumbPath, { throwIfNoEntry: false });
            if (!finalStat || finalStat.isSymbolicLink() || !finalStat.isFile()) {
              throw new Error(
                `Không xác nhận được tệp ảnh bìa sau khi ghi xuống ổ đĩa: ${finalDriveThumbPath}`
              );
            }
          }

          manifestTouched = true;
          writeActiveGdriveThumbManifest(
            ownerDir,
            {
              version: 1,
              status: "ACTIVE",
              activeFileName,
              fileId: driveMatch.file.id,
              sourceFileName: driveMatch.file.name,
              updatedAt: new Date().toISOString(),
            },
            safeStudentFolder
          );
        } catch (diskCommitErr) {
          try {
            const st = fs.lstatSync(imgTmpPath, { throwIfNoEntry: false });
            if (st && (st.isFile() || st.isSymbolicLink())) {
              fs.unlinkSync(imgTmpPath);
            }
          } catch {}
          try {
            const st = fs.lstatSync(manifestTmpPath, { throwIfNoEntry: false });
            if (st && (st.isFile() || st.isSymbolicLink())) {
              fs.unlinkSync(manifestTmpPath);
            }
          } catch {}
          if (imageMaterialized) {
            try {
              if (priorImageBytes !== null) {
                fs.writeFileSync(finalDriveThumbPath, priorImageBytes);
              } else if (fs.lstatSync(finalDriveThumbPath, { throwIfNoEntry: false })?.isFile()) {
                fs.unlinkSync(finalDriveThumbPath);
              }
            } catch {}
          }
          if (manifestTouched) {
            try {
              if (priorManifestBytes !== null) {
                fs.writeFileSync(manifestPathForCommit, priorManifestBytes);
              } else if (
                fs.lstatSync(manifestPathForCommit, { throwIfNoEntry: false })?.isFile()
              ) {
                fs.unlinkSync(manifestPathForCommit);
              }
            } catch {}
          }
          rollbackDbSnapshotOnDiskError();
          throw diskCommitErr;
        }

        // DB + image + ACTIVE manifest committed cleanly: this seeded Robotics student is now committed.
        uncommittedSeededRoboticsByStudentId.delete(row.studentId);

        // [P1-5 + A10] Post-commit cleanup runs best-effort AFTER DB + new image + ACTIVE manifest
        // have already committed cleanly. A cleanup I/O error (e.g. EIO on readdirSync) MUST NOT
        // jump to the outer catch and falsely report `FAILED` + old thumbnail path!
        let cleanupWarning: string | undefined;
        try {
          const postCommitProtectedPathsLower = collectProtectedThumbPathsForClass({
            classId: normalizedClassId,
            studentId: row.studentId,
            targetSessionNumber: options.sessionNumber,
            forceOverwriteSessionNumber: allowDemote ? options.sessionNumber : undefined,
            protectAllCurrentReferences: true,
          });
          cleanupObsoleteGdriveThumbFiles(
            ownerDir,
            activeFileName,
            postCommitProtectedPathsLower,
            safeStudentFolder
          );
        } catch (cleanupErr) {
          const cleanupMsg =
            cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr);
          cleanupWarning = `Đã áp dụng ảnh bìa mới nhưng chưa dọn được tệp ảnh Drive cũ (${cleanupMsg}).`;
          warnings.push(`[${fullName}] ${cleanupWarning}`);
        }

        if (!row.localFolderPath && safeStudentFolder) {
          registerFolderOwnership(row.studentId, safeStudentFolder, true);
        }
        if (usedCache) {
          reusedCachedCount++;
        } else {
          downloadedCount++;
        }

        if (driveMatch.matchWarning) {
          warnings.push(driveMatch.matchWarning);
        }
        const combinedMatchWarning = [driveMatch.matchWarning, cleanupWarning]
          .filter(Boolean)
          .join(" | ") || undefined;

        results.push({
          studentId: row.studentId,
          fullName,
          status: usedCache ? "CACHED_DRIVE" : "APPLIED_DRIVE",
          thumbnailPath: finalDriveThumbPath,
          matchedFileName: driveMatch.file.name,
          driveFileId: driveMatch.file.id,
          matchTier: driveMatch.tier,
          matchWarning: combinedMatchWarning,
        });
      } else {
        // No matching Drive photo for this student: capture DB + manifest snapshots first,
        // commit DB update, update manifest inside rollback block, then run cleanup ONLY after
        // DB + manifest succeed!
        const manualOwnerThumb = ownerDir
          ? findManualLocalOwnerThumbnail(ownerDir, safeStudentFolder)
          : null;
        const resolvedThumb = manualOwnerThumb || DEFAULT_SPCK_THUMBNAIL_PATH;
        const nextGallery = computeNextGalleryAfterThumbnailChange({
          oldThumbnailPath: row.thumbnailPath,
          newThumbnailPath: resolvedThumb,
          currentScreenshotsJson: row.screenshotsJson,
        });

        const priorElseUploadSnapshot = db
          .prepare(
            `SELECT localFolderPath, thumbnailPath, screenshotsJson, draftSeq, status, contentHash, approvedSessionNumber, updatedAt
             FROM spck_uploads
             WHERE classId = ? AND studentId = ?`
          )
          .get(normalizedClassId, row.studentId) as
          | {
              localFolderPath?: string | null;
              thumbnailPath?: string | null;
              screenshotsJson?: string | null;
              draftSeq?: number | null;
              status?: string | null;
              contentHash?: string | null;
              approvedSessionNumber?: number | null;
              updatedAt?: string | null;
            }
          | undefined;
        const priorElseSessionSnapshots = ([12, 13, 14] as const)
          .map((sn) => spckSessionRepo.findOne(normalizedClassId, row.studentId, sn))
          .filter((s): s is NonNullable<typeof s> => Boolean(s));
        const elseManifestPath =
          ownerDir && fs.existsSync(ownerDir)
            ? assertPathAllowed(path.join(ownerDir, ACTIVE_GDRIVE_THUMB_MANIFEST))
            : "";
        const priorElseManifestBytes: Buffer | null =
          elseManifestPath &&
          fs.lstatSync(elseManifestPath, { throwIfNoEntry: false })?.isFile()
            ? fs.readFileSync(elseManifestPath)
            : null;

        const rollbackElseDbSnapshot = () => {
          try {
            const runRb = db.transaction(() => {
              if (priorElseUploadSnapshot) {
                db.prepare(
                  `UPDATE spck_uploads
                   SET localFolderPath = ?,
                       thumbnailPath = ?,
                       screenshotsJson = ?,
                       draftSeq = ?,
                       status = ?,
                       contentHash = ?,
                       approvedSessionNumber = ?,
                       updatedAt = ?
                   WHERE classId = ? AND studentId = ?`
                ).run(
                  priorElseUploadSnapshot.localFolderPath ?? "",
                  priorElseUploadSnapshot.thumbnailPath ?? "",
                  priorElseUploadSnapshot.screenshotsJson ?? "[]",
                  priorElseUploadSnapshot.draftSeq ?? 0,
                  priorElseUploadSnapshot.status ?? "DRAFT",
                  priorElseUploadSnapshot.contentHash ?? "",
                  priorElseUploadSnapshot.approvedSessionNumber ?? null,
                  priorElseUploadSnapshot.updatedAt ?? new Date().toISOString(),
                  normalizedClassId,
                  row.studentId
                );
              }
              for (const ps of priorElseSessionSnapshots) {
                db.prepare(
                  `UPDATE spck_session_submissions
                   SET thumbnailPath = ?,
                       screenshotsJson = ?,
                       draftVersion = ?,
                       draftStatus = ?,
                       approvedContentHash = ?,
                       approvedSnapshotJson = ?,
                       approvedAt = ?,
                       updatedAt = ?
                   WHERE classId = ? AND studentId = ? AND sessionNumber = ?`
                ).run(
                  ps.thumbnailPath ?? "",
                  ps.screenshotsJson ?? "[]",
                  ps.draftVersion,
                  ps.draftStatus,
                  ps.approvedContentHash ?? "",
                  ps.approvedSnapshotJson ?? "{}",
                  ps.approvedAt ?? null,
                  ps.updatedAt ?? new Date().toISOString(),
                  normalizedClassId,
                  row.studentId,
                  ps.sessionNumber
                );
              }
            });
            if (typeof (runRb as unknown as { immediate?: () => void }).immediate === "function") {
              (runRb as unknown as { immediate: () => void }).immediate();
            } else {
              runRb();
            }
          } catch {}
        };

        assertDriveThumbNotStopped(startStopEpoch);
        if (
          resolvedFromRootFolder &&
          didAsyncDriveIoAfterStep1 &&
          !didLiveRootCheckForUnmatched
        ) {
          await assertLiveResolvedClassSubfolderStillValid();
        }
        assertDriveThumbNotStopped(startStopEpoch);
        if (studentMap.has(row.studentId)) {
          const liveElseStu = studentRepo.findOne(row.studentId, normalizedClassId);
          if (!liveElseStu || Number(liveElseStu.isActive) === 0) {
            throw new Error(
              `Học viên '${fullName}' (${row.studentId}) đã nghỉ học hoặc không còn trong danh sách lớp hoạt động (đã hủy cập nhật ảnh bìa dự phòng).`
            );
          }
        }
        if (hasSessionDriftedSinceEntry()) {
          throw new Error(
            "Bản nháp theo buổi của học viên đã được giáo viên cập nhật trong lúc đồng bộ ảnh bìa (đã hủy cập nhật ảnh bìa dự phòng)."
          );
        }
        applyDriveThumbnailDbUpdate({
          classId: normalizedClassId,
          row,
          resolvedThumb,
          nextGallery,
          sessionNumber: options.sessionNumber,
          allowDemote,
          forceOverwriteVerifiedSession: options.forceOverwriteVerifiedSession === true,
          expectedTargetSessionVersion: expectedTargetSessionVersionForDb,
          expectedTargetSessionStatus: expectedTargetSessionStatusForDb,
        });

        // [F09 + A10] Two-phase no-Drive-match commit:
        // Phase 1 (mandatory, atomic rollback — ZERO `thumb_gdrive_*` files deleted yet!):
        //   Inspect directory & write mandatory `NONE` manifest whenever ANY `thumb_gdrive_*` file
        //   exists (or unlink manifest when none exist). Any I/O error here (e.g. EIO on readdirSync
        //   or manifest renameSync in `CLEANDUAL`) rolls back SQLite + manifest with ALL old files
        //   100% intact on disk!
        // Phase 2 (post-commit best-effort cleanup — NEVER rolls back committed DB + NONE manifest):
        //   Remove unprotected `thumb_gdrive_*` files; if ALL were removed cleanly, unlink the
        //   now-unneeded `NONE` manifest best-effort, otherwise keep `NONE` manifest on disk.
        let elseCleanupWarning: string | undefined;
        if (ownerDir && fs.existsSync(ownerDir)) {
          const elseManifestTmp = `${elseManifestPath}.tmp`;
          let elseManifestTouched = false;
          let postCommitProtectedPathsLower = new Set<string>();
          let hasAnyLegacyThumb = false;
          try {
            postCommitProtectedPathsLower = collectProtectedThumbPathsForClass({
              classId: normalizedClassId,
              studentId: row.studentId,
              targetSessionNumber: options.sessionNumber,
              forceOverwriteSessionNumber: allowDemote ? options.sessionNumber : undefined,
              protectAllCurrentReferences: true,
            });
            const safeOwnerDirForElse = assertSafeRealDirectory(ownerDir, safeStudentFolder);
            hasAnyLegacyThumb = fs
              .readdirSync(safeOwnerDirForElse)
              .some((entryName) => entryName.toLowerCase().startsWith("thumb_gdrive_"));

            if (hasAnyLegacyThumb) {
              elseManifestTouched = true;
              writeActiveGdriveThumbManifest(
                ownerDir,
                {
                  version: 1,
                  status: "NONE",
                  activeFileName: null,
                  updatedAt: new Date().toISOString(),
                },
                safeStudentFolder
              );
            } else if (elseManifestPath) {
              const st = fs.lstatSync(elseManifestPath, { throwIfNoEntry: false });
              if (st && !st.isSymbolicLink() && st.isFile()) {
                elseManifestTouched = true;
                fs.unlinkSync(elseManifestPath);
              }
            }
          } catch (elseDiskErr) {
            try {
              if (elseManifestTmp) {
                const st = fs.lstatSync(elseManifestTmp, { throwIfNoEntry: false });
                if (st && (st.isFile() || st.isSymbolicLink())) {
                  fs.unlinkSync(elseManifestTmp);
                }
              }
            } catch {}
            if (elseManifestTouched) {
              try {
                if (elseManifestPath) {
                  if (priorElseManifestBytes !== null) {
                    fs.writeFileSync(elseManifestPath, priorElseManifestBytes);
                  } else if (fs.lstatSync(elseManifestPath, { throwIfNoEntry: false })?.isFile()) {
                    fs.unlinkSync(elseManifestPath);
                  }
                }
              } catch {}
            }
            rollbackElseDbSnapshot();
            throw elseDiskErr;
          }

          if (hasAnyLegacyThumb) {
            try {
              const keptLegacy = cleanupObsoleteGdriveThumbFiles(
                ownerDir,
                null,
                postCommitProtectedPathsLower,
                safeStudentFolder
              );
              if (!keptLegacy && elseManifestPath) {
                try {
                  const st = fs.lstatSync(elseManifestPath, { throwIfNoEntry: false });
                  if (st && !st.isSymbolicLink() && st.isFile()) {
                    fs.unlinkSync(elseManifestPath);
                  }
                } catch {}
              }
            } catch (cleanupErr) {
              const cleanupMsg =
                cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr);
              elseCleanupWarning = `Đã cập nhật ảnh bìa dự phòng nhưng chưa dọn được tệp ảnh Drive cũ (${cleanupMsg}).`;
              warnings.push(`[${fullName}] ${elseCleanupWarning}`);
            }
          }
        }

        uncommittedSeededRoboticsByStudentId.delete(row.studentId);

        if (manualOwnerThumb) {
          keptManualOwnerCount++;
        } else {
          fallbackLogoCount++;
        }

        results.push({
          studentId: row.studentId,
          fullName,
          status: manualOwnerThumb ? "KEPT_MANUAL_OWNER" : "FALLBACK_MINDX_LOGO",
          thumbnailPath: resolvedThumb,
          ...(elseCleanupWarning ? { matchWarning: elseCleanupWarning } : {}),
        });
      }
    } catch (err) {
      const pendingSeed = uncommittedSeededRoboticsByStudentId.get(row.studentId);
      if (pendingSeed) {
        uncommittedSeededRoboticsByStudentId.delete(row.studentId);
        rollbackUntouchedSeededRoboticsStudent(pendingSeed);
      }
      if (isDriveThumbStoppedError(err)) {
        throw err;
      }
      failedCount++;
      results.push({
        studentId: row.studentId,
        fullName,
        status: "FAILED",
        thumbnailPath: row.thumbnailPath || DEFAULT_SPCK_THUMBNAIL_PATH,
        matchedFileName: driveMatch?.file.name,
        driveFileId: driveMatch?.file.id,
        errorMessage: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return {
    classId: normalizedClassId,
    driveFolderUrl: effectiveUrl,
    driveFolderId: rootDriveFolderId,
    classSubfolderFound: Boolean(matchedClassFolder),
    classSubfolderId: matchedClassFolder?.id,
    classSubfolderName: matchedClassFolder?.name,
    totalProcessed: targetRows.length,
    matchedFromDriveCount,
    downloadedCount,
    reusedCachedCount,
    fallbackLogoCount,
    keptManualOwnerCount,
    failedCount,
    warnings: Array.from(new Set(warnings)),
    results,
  };
}
