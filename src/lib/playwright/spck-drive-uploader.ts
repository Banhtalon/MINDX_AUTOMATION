/**
 * MINDX AUTOMATION BOT - GOOGLE DRIVE SPCK UPLOADER
 * Uploads each student's local SPCK project folder to Google Drive (creating Class folder -> Student folder),
 * retrieves the shareable Google Drive folder link, and automatically attaches it to `relatedLinksJson`
 * in SQLite so `SpckUploader` pushes the link into "Đường dẫn liên quan (Link)" on MindX LMS.
 */

import fs from "node:fs";
import path from "node:path";
import AdmZip from "adm-zip";
import type { Page } from "playwright";
import {
  getDb,
  jobLogRepo,
  runImmediateTransaction,
  spckSessionRepo,
  spckUploadRepo,
  studentRepo,
  type SpckSessionNumber,
  type SpckSessionSubmissionRecord,
  type SpckUploadRecord,
} from "../db/sqlite";
import {
  computeStudentFolderContentDigest,
  isCourseExemptFromSpck,
  MAX_SPCK_RELATED_LINKS,
  type SpckRelatedLink,
} from "../local-files/spck-scanner";
import { taskQueue } from "../queue/task-queue";
import { assertPathAllowed, isPathAllowed } from "../security/path-allowlist";
import { stripVietnameseDiacritics } from "../utils/vietnamese-match";
import { BrowserManager } from "./browser-manager";

export const DEFAULT_SPCK_DRIVE_FOLDER_URL =
  "https://drive.google.com/drive/folders/1Xl8OZ7i1bOKf7000xbUBYLPcxVb2qvRD";

export const CODING_SPCK_ROOT_FOLDER_ID = "1Xl8OZ7i1bOKf7000xbUBYLPcxVb2qvRD";
export const UMBRELLA_SPCK_ROOT_FOLDER_ID = "1HM7clsAO31a_Dp6DLO02vVZf4yt4EMhG";
export const ROBOTICS_SPCK_ROOT_FOLDER_ID = "1AEprw35bOnkwyzBFTbefZd55o3jhkNJz";
export const ROBOTICS_PRE_GROUP_FOLDER_ID = "1JUNLIepSmn3CnH4H_q9x4t4C2UcYyUPD";
export const ROBOTICS_ARM_GROUP_FOLDER_ID = "1WdyZP3dC-RFvo55RRaCkDbs7oQKpQyJQ";
export const ROBOTICS_SEMI_GROUP_FOLDER_ID = "1v8wCz27OsrML0NVyS3Fm-Bhgk8hcAjX8";

const MAX_DRIVE_TREE_DEPTH = 5;
const MAX_DRIVE_FILE_SIZE_BYTES = 150 * 1024 * 1024;

/**
 * Known course subfolders inside ROBOTICS - SPCK (1AEprw35bOnkwyzBFTbefZd55o3jhkNJz)
 */
export const ROBOTICS_SPCK_COURSE_FOLDER_MAP: Record<string, string> = {
  PREB: "1Ao85URmrFagoP9rjCkyKzAbNzM3h3BNv",
  PREA: "1-dctk2OMHrzkDXhMDWlvv-co8CIutGlU",
  PREI: "15-QrDqH29e2Za_81ectjQtDb8CW6XAkV",
  ARMB: "1XSrXqmxnnVAUcEF3LK5LLNZsaFYdwOwO",
  ARMA: "1x83vLG3UmpzmE9XZHbs_J-_FqynMBJ4-",
  ARMI: "1UPm7QOlW4pMYoKP28fXafyx0RMXBTskC",
  SEMIB: "1Vme3gGCjnewL2Oicco6DxW5iAxxVI4MN",
  SEMIA: "1drLxRbR4FsNdlY_LO4RgKlZwCHVFckFQ",
  SEMII: "1WscY0xcX1CIDwS6YSmBB2F7SoKa4-6dy",
  ROB: "1WiM0_kEQ1Lm4rf2vTysb90yQRzWhujs1",
};

/**
 * Known course subfolders inside CODING - SPCK (1Xl8OZ7i1bOKf7000xbUBYLPcxVb2qvRD)
 * and ROBOTICS - SPCK (1AEprw35bOnkwyzBFTbefZd55o3jhkNJz).
 */
export const CODING_SPCK_COURSE_FOLDER_MAP: Record<string, string> = {
  SB: "1eE1jxK8zapOyPoXQrp2ohTsusl6KjnRw",
  SA: "1Xw5vOnx9DahGAz6JpxXrI8P6GWK133Jf",
  SI: "19VhAyGVOSzQqxBLf-I2_zW2WMVaJo6G3",
  GB: "1FhX-OQvpBA0l8rOGUfrLLkvJRfKukyiK",
  GA: "1w3fuW9EFFnWZKm3-JagiSrAGUTO7z3ss",
  GI: "1Of7xLsPbxQ11m2ACwJpOCs0i8oR44JDH",
  GMB: "1FhX-OQvpBA0l8rOGUfrLLkvJRfKukyiK",
  GMA: "1w3fuW9EFFnWZKm3-JagiSrAGUTO7z3ss",
  GMI: "1Of7xLsPbxQ11m2ACwJpOCs0i8oR44JDH",
  PTB: "1Wl1NDkZi1oC7vk8x48c9thgFc2hyhaJQ",
  PTA: "1cGbHFR4WhEhp8p-mH1w9AxZGtY89Tzwe",
  PTI: "1nXdgx_aKh2xR7tG14xe25SX6sZtu_VRt",
  PSI: "1nXdgx_aKh2xR7tG14xe25SX6sZtu_VRt",
  JSB: "1XSEXfILQoIYql5Kv0jQaLPFuXr2cl_E7",
  JSA: "1jEyt4ouY_RmgKPTZDtlc74VnQu9l_Pd4",
  JSI: "19hn6Pl9XCgTgtje_0_Uap0-oJbDfbE7H",
  CSB: "1pPJLd2NLjF5j3MyR8uan5F_1BooUpRUq",
  CSA: "1mpmZ_7DQMR6NcvQJ6Mtp5OIbdmhtYpuh",
  CSI: "1LxUOSsLqXlLI5IHsedt6SZKuoT24-bsH",
  ...ROBOTICS_SPCK_COURSE_FOLDER_MAP,
};

export const SPCK_COURSE_FOLDER_MAP = CODING_SPCK_COURSE_FOLDER_MAP;

const IGNORED_SUBFOLDER_NAMES = new Set([
  "__pycache__",
  "node_modules",
  ".git",
  ".next",
  ".venv",
  "venv",
  "env",
  "build",
  "dist",
  ".idea",
  ".vscode",
  "_spck_app_shots",
  "_spck_owner_uploads",
  "_spck_youtube_frames",
  "_spck_prev_backup",
  "_spck_temp",
  "_synth_assets",
  "_portal_backups",
]);

/**
 * Returns `true` when a subdirectory name belongs to Bot-generated caches/screenshots/staging
 * or local IDE/build/VCS metadata that must NEVER be uploaded to Google Drive.
 */
export function isBotOrSystemIgnoredDriveDir(dirName: string): boolean {
  const lower = String(dirName || "").trim().toLowerCase();
  if (!lower) return true;
  if (lower.startsWith(".")) return true;
  if (IGNORED_SUBFOLDER_NAMES.has(lower)) return true;
  return /^(?:_spck_|_portal_|\.spck_portal_)/i.test(lower);
}

/**
 * Returns `true` when a file name is a Bot-generated artifact (auto-captured screenshots,
 * auto-bundled ZIP/YYZ archives, temporary Demo sheets, portal markers) or OS/IDE junk.
 * Genuine student-created `.zip` files are intentionally preserved.
 */
export function isBotOrSystemIgnoredDriveFile(fileName: string): boolean {
  const lower = String(fileName || "").trim().toLowerCase();
  if (!lower) return true;
  if (lower.startsWith(".") || lower.startsWith("_spck_") || lower.startsWith("_portal_")) {
    return true;
  }
  if (
    lower === "links.txt" ||
    lower === "link.txt" ||
    lower === "desktop.ini" ||
    lower === "thumbs.db" ||
    lower === ".ds_store" ||
    lower === "portal_unconfirmed.json" ||
    lower === "default-spck-thumbnail.png"
  ) {
    return true;
  }
  if (
    lower.endsWith(".pyc") ||
    lower.endsWith(".pyo") ||
    lower.endsWith(".code-workspace") ||
    lower.endsWith(".tmp")
  ) {
    return true;
  }
  if (
    lower.endsWith("_web_package.zip") ||
    lower.endsWith("_app_package.zip") ||
    lower.endsWith("_robotics_package.zip") ||
    lower.endsWith("_gamemaker.yyz") ||
    /^spck_.*_[a-f0-9]{8}\.zip$/i.test(lower) ||
    /_spck_(?:b1[234]|spck)_\d{4}_\d{6}(?:_\d+)?\.zip$/i.test(lower)
  ) {
    return true;
  }
  if (
    /^app_\d+_.*_[a-f0-9]{6}(?:_[a-z0-9]+)?\.(?:png|jpe?g|webp)$/i.test(lower) ||
    /^owner_photo_[a-f0-9]{6,16}\.png$/i.test(lower) ||
    /^yt_frame_\d+.*\.(?:png|jpe?g|webp)$/i.test(lower)
  ) {
    return true;
  }
  if (/^(?:service[-_]?account.*|credentials?|secrets?)\.json$/i.test(lower)) {
    return true;
  }
  if (
    /^_staging_gsheet_.*\.xlsx$/i.test(lower) ||
    /(?:^|[-_\s])bảng chấm điểm buổi (?:demo|cuối kh(?:óa|oá)).*\.xlsx$/i.test(lower)
  ) {
    return true;
  }
  return false;
}

const ROBOTICS_COURSE_PREFIXES = new Set([
  "PREB",
  "PREA",
  "PREI",
  "ARMB",
  "ARMA",
  "ARMI",
  "SEMIB",
  "SEMIA",
  "SEMII",
  "ROB",
]);

export interface SpckDriveStudentResult {
  studentId: string;
  fullName: string;
  status: "SUCCESS" | "FAILED";
  skippedUnchanged?: boolean;
  driveFolderId?: string;
  driveFolderUrl?: string;
  uploadedFilesCount: number;
  zipFileName?: string;
  standaloneMediaCount?: number;
  errorMessage?: string;
}

export interface SpckDriveBatchResult {
  classId: string;
  parentDriveFolderUrl: string;
  classDriveFolderUrl?: string;
  totalRequested: number;
  successCount: number;
  failedCount: number;
  uploadedStudentsCount: number;
  skippedUnchangedCount?: number;
  failedStudentsCount: number;
  results: SpckDriveStudentResult[];
}

export type SpckDriveUploadMode = "zip_bundle" | "tree";

export interface SpckDriveUploadOptions {
  classId: string;
  driveFolderUrl?: string;
  studentIds?: string[];
  uploadMode?: SpckDriveUploadMode;
  sessionNumber?: SpckSessionNumber;
  /** When true (or omitted with sessionNumber on direct calls), updates ONLY the active `sessionNumber` draft's Drive link. Never overwrites other sessions. */
  syncActiveSession?: boolean;
  /** @deprecated Preserved for backwards-compatible callers; when `sessionNumber` is specified, never overwrites other sessions. */
  syncAllUnverifiedSessions?: boolean;
  allowDemoteApprovedSession?: boolean;
  forceReupload?: boolean;
}

function getCurrentDriveStopEpoch(): number {
  const queueEpoch = Number(taskQueue.getStatus().stopEpoch ?? 0);
  const procEpoch =
    typeof (process as any)?.__mindxQueueStopEpoch === "number"
      ? Number((process as any).__mindxQueueStopEpoch)
      : 0;
  return Math.max(queueEpoch, procEpoch);
}

function isEmergencyStopped(startStopEpoch?: number): boolean {
  if (
    taskQueue.getStatus().isStopped ||
    (process as any)?.__mindxQueueStopped === true
  ) {
    return true;
  }
  if (typeof startStopEpoch === "number" && getCurrentDriveStopEpoch() !== startStopEpoch) {
    return true;
  }
  return false;
}

function assertDriveNotStopped(startStopEpoch?: number): void {
  if (isEmergencyStopped(startStopEpoch)) {
    throw new Error("Đã dừng tác vụ Google Drive theo lệnh Dừng khẩn cấp (Stop Bot).");
  }
}

export function extractDriveFolderId(rawUrlOrId: string): string {
  const trimmed = String(rawUrlOrId || "").trim();
  if (!trimmed) return CODING_SPCK_ROOT_FOLDER_ID;
  const match = trimmed.match(/\/folders\/([a-zA-Z0-9_-]{15,60})/);
  if (match && match[1]) {
    return match[1];
  }
  if (/^[a-zA-Z0-9_-]{15,60}$/.test(trimmed)) {
    return trimmed;
  }
  throw new Error(
    `Đường dẫn thư mục Google Drive không hợp lệ: '${trimmed}'. Vui lòng dán link dạng https://drive.google.com/drive/folders/...`
  );
}

// v3.5.5 Owner decision: PTB and CSB do not have final exams/Demo and are exempt from SPCK & Drive auto-prep.
export const SPCK_EXEMPT_COURSES = new Set<string>(["PTB", "CSB"]);
export { isCourseExemptFromSpck };

export function detectCoursePrefixFromClassId(classId: string): string | null {
  const upper = String(classId || "").toUpperCase();
  const prefixes = [
    "SEMII",
    "SEMIA",
    "SEMIB",
    "ARMI",
    "ARMA",
    "ARMB",
    "PREI",
    "PREA",
    "PREB",
    "PTB",
    "PTA",
    "PTI",
    "PSI",
    "JSB",
    "JSA",
    "JSI",
    "CSB",
    "CSA",
    "CSI",
    "ROB",
    "GMB",
    "GMA",
    "GMI",
    "SB",
    "SA",
    "SI",
    "GB",
    "GA",
    "GI",
  ];
  for (const prefix of prefixes) {
    const regex = new RegExp(`(?:^|[-_\\s])${prefix}(?:\\d|$|[-_\\s])`, "i");
    if (regex.test(upper)) {
      return prefix;
    }
  }
  return null;
}

export function isRoboticsCourseClassId(classId: string): boolean {
  const prefix = detectCoursePrefixFromClassId(classId);
  return Boolean(prefix && ROBOTICS_COURSE_PREFIXES.has(prefix));
}

export function resolveCourseSpecificFolderId(classId: string): string | null {
  const prefix = detectCoursePrefixFromClassId(classId);
  if (prefix && CODING_SPCK_COURSE_FOLDER_MAP[prefix]) {
    return CODING_SPCK_COURSE_FOLDER_MAP[prefix];
  }
  return null;
}

const SPCK_ROOT_FOLDER_IDS = new Set([
  CODING_SPCK_ROOT_FOLDER_ID,
  UMBRELLA_SPCK_ROOT_FOLDER_ID,
  ROBOTICS_SPCK_ROOT_FOLDER_ID,
]);

export function isSpckRootFolderId(folderId: string): boolean {
  const cleanId = String(folderId || "").trim();
  return Boolean(cleanId && SPCK_ROOT_FOLDER_IDS.has(cleanId));
}

export function resolveTargetCourseDriveFolderId(
  inputFolderId: string,
  classId: string
): { isAutoRoutedRootOrGroup: boolean; courseFolderId: string | null } {
  const cleanId = String(inputFolderId || "").trim();
  const prefix = detectCoursePrefixFromClassId(classId);

  if (isSpckRootFolderId(cleanId)) {
    return {
      isAutoRoutedRootOrGroup: true,
      courseFolderId: resolveCourseSpecificFolderId(classId),
    };
  }

  if (cleanId === ROBOTICS_PRE_GROUP_FOLDER_ID) {
    return {
      isAutoRoutedRootOrGroup: true,
      courseFolderId:
        prefix && (prefix === "PREB" || prefix === "PREA" || prefix === "PREI")
          ? ROBOTICS_SPCK_COURSE_FOLDER_MAP[prefix]
          : null,
    };
  }
  if (cleanId === ROBOTICS_ARM_GROUP_FOLDER_ID) {
    return {
      isAutoRoutedRootOrGroup: true,
      courseFolderId:
        prefix && (prefix === "ARMB" || prefix === "ARMA" || prefix === "ARMI")
          ? ROBOTICS_SPCK_COURSE_FOLDER_MAP[prefix]
          : null,
    };
  }
  if (cleanId === ROBOTICS_SEMI_GROUP_FOLDER_ID) {
    return {
      isAutoRoutedRootOrGroup: true,
      courseFolderId:
        prefix && (prefix === "SEMIB" || prefix === "SEMIA" || prefix === "SEMII")
          ? ROBOTICS_SPCK_COURSE_FOLDER_MAP[prefix]
          : null,
    };
  }

  return {
    isAutoRoutedRootOrGroup: false,
    courseFolderId: cleanId || null,
  };
}

export function resolveDriveUploadParentOrThrow(
  inputFolderId: string,
  normalizedClassId: string
): {
  coursePrefix: string | null;
  courseOrParentFolderId: string;
  needsFallbackRoboticsFolderCreation: boolean;
} {
  const coursePrefix = detectCoursePrefixFromClassId(normalizedClassId);
  if (
    isCourseExemptFromSpck(normalizedClassId) &&
    isSpckRootFolderId(inputFolderId)
  ) {
    throw new Error(
      `Khóa ${coursePrefix || normalizedClassId} (${normalizedClassId}) không thi cuối khóa nên được miễn nộp SPCK & Google Drive.`
    );
  }

  const isRoboticsClass = Boolean(
    coursePrefix && ROBOTICS_COURSE_PREFIXES.has(coursePrefix)
  );
  const routedDrive = resolveTargetCourseDriveFolderId(
    inputFolderId,
    normalizedClassId
  );
  let courseOrParentFolderId = routedDrive.courseFolderId || inputFolderId;
  let needsFallbackRoboticsFolderCreation = false;

  if (routedDrive.isAutoRoutedRootOrGroup) {
    if (routedDrive.courseFolderId) {
      courseOrParentFolderId = routedDrive.courseFolderId;
    } else if (
      isRoboticsClass &&
      coursePrefix &&
      isSpckRootFolderId(inputFolderId) &&
      !ROBOTICS_SPCK_COURSE_FOLDER_MAP[coursePrefix]
    ) {
      needsFallbackRoboticsFolderCreation = true;
    } else {
      throw new Error(
        `Khóa học '${coursePrefix || normalizedClassId}' của lớp '${normalizedClassId}' chưa khớp với thư mục khóa học cấu hình sẵn trong thư mục gốc/nhóm Google Drive đã chọn. Vui lòng giữ link gốc mặc định hoặc dán trực tiếp link thư mục Google Drive riêng của lớp.`
      );
    }
  }

  return {
    coursePrefix,
    courseOrParentFolderId,
    needsFallbackRoboticsFolderCreation,
  };
}

function normalizeFolderTitle(name: string): string {
  return stripVietnameseDiacritics(String(name || ""))
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function parseJsonArraySafe<T>(raw?: string | null): T[] {
  if (!raw || typeof raw !== "string") return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

const DRIVE_UPLOAD_MINDX_COURSE_CODE_PATTERN =
  "SEMII|SEMIA|SEMIB|ARMI|ARMA|ARMB|PREI|PREA|PREB|PTB|PTA|PTI|PSI|JSB|JSA|JSI|CSB|CSA|CSI|ROB|GMB|GMA|GMI|SB|SA|SI|GB|GA|GI";

/**
 * Normalizes a Google Drive browser tab title into the underlying folder name (uppercased),
 * stripping trailing ` - Google Drive` / ` | Google Drive` suffixes.
 */
export function extractDriveUploadFolderNameFromPageTitle(rawTitle: string): string {
  return String(rawTitle || "")
    .replace(/\s*[-–—|]\s*Google\s*Drive\s*$/i, "")
    .replace(/\s+/g, " ")
    .trim()
    .toUpperCase();
}

/**
 * Detects whether a Google Drive folder page title belongs to or ALSO mentions a DIFFERENT
 * class code (e.g., `VT-C4K-JSA130`, `HN-C4K-JSA13`, `JSA130`, `VT-C4K-JSA13-HB`, or merged
 * titles like `HN-C4K-JSA13 / VT-C4K-JSA13` when targeting `VT-C4K-JSA13`), while allowing
 * generic course/root parent folders (`2. JSA`, `7. JSB`, `CODING - SPCK`, empty).
 */
export function detectForeignClassCodeInDriveUploadFolderTitle(
  rawPageTitle: string,
  classId: string
): string | null {
  const normClass = String(classId || "").replace(/\s+/g, " ").trim().toUpperCase();
  const folderName = extractDriveUploadFolderNameFromPageTitle(rawPageTitle);
  if (!normClass || !folderName) return null;
  if (folderName === normClass) return null;

  const escaped = normClass.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const extendedTokenRe = new RegExp(
    `(?:^|[^A-Z0-9_-])([A-Z0-9_-]*${escaped}[A-Z0-9_-]+|[A-Z0-9_-]+${escaped}[A-Z0-9_-]*)(?=$|[^A-Z0-9_-])`,
    "g"
  );
  for (const extMatch of folderName.matchAll(extendedTokenRe)) {
    if (extMatch[1] && extMatch[1] !== normClass) {
      return extMatch[1];
    }
  }

  const classTokenRe = new RegExp(
    `(?:^|[^A-Z0-9_-])((?:[A-Z0-9]{2,6}-){0,3}(?:${DRIVE_UPLOAD_MINDX_COURSE_CODE_PATTERN})\\d+[A-Z0-9_-]*)(?=$|[^A-Z0-9_-])`,
    "g"
  );
  for (const classMatch of folderName.matchAll(classTokenRe)) {
    if (classMatch[1] && classMatch[1] !== normClass) {
      return classMatch[1];
    }
  }

  return null;
}

/**
 * Matches a Google Drive folder page title against `classId` strictly on whole-token boundaries
 * (no adjacent `[A-Z0-9_-]`) AND requires zero foreign class codes in the same title,
 * ensuring `VT-C4K-JSA13` NEVER matches `VT-C4K-JSA130` or `VT-C4K-JSA13-HB`.
 */
export function doesDriveUploadFolderTitleMatchClassId(
  rawPageTitle: string,
  classId: string
): boolean {
  const normClass = String(classId || "").replace(/\s+/g, " ").trim().toUpperCase();
  const folderName = extractDriveUploadFolderNameFromPageTitle(rawPageTitle);
  if (!normClass || !folderName) return false;
  if (folderName === normClass) return true;
  if (detectForeignClassCodeInDriveUploadFolderTitle(rawPageTitle, normClass)) return false;
  const escaped = normClass.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const wholeTokenRe = new RegExp(`(?:^|[^A-Z0-9_-])${escaped}(?:$|[^A-Z0-9_-])`);
  return wholeTokenRe.test(folderName);
}

function normalizeLocalFolderKey(raw?: string | null): string {
  const trimmed = String(raw || "").trim();
  if (!trimmed) return "";
  try {
    return path.resolve(trimmed).replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  } catch {
    return trimmed.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  }
}

function extractSavedDriveFolderIdsFromLinks(rawLinksJson?: string | null): string[] {
  const links = parseJsonArraySafe<SpckRelatedLink>(rawLinksJson);
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const link of links) {
    const rawUrl = String(link?.url || "").trim();
    if (!rawUrl || !rawUrl.includes("drive.google.com/drive/folders/")) continue;
    try {
      const fid = extractDriveFolderId(rawUrl);
      if (fid && !seen.has(fid)) {
        seen.add(fid);
        ids.push(fid);
      }
    } catch {
      // Ignore malformed Drive URLs
    }
  }
  return ids;
}

export interface SpckSessionDriveUploadedFile {
  id: string;
  name: string;
}

export interface SpckSessionDriveUploadMeta {
  version: 1 | 2;
  classId: string;
  studentId: string;
  sessionNumber: SpckSessionNumber;
  parentDriveFolderId: string;
  classDriveFolderId: string;
  studentDriveFolderId: string;
  targetDriveFolderId: string;
  targetDriveFolderUrl: string;
  uploadedFileIds: string[];
  uploadedFileNames: string[];
  uploadedFiles: SpckSessionDriveUploadedFile[];
  localFolderPath: string;
  folderDigest: string;
  uploadMode: SpckDriveUploadMode;
  uploadedAt: string;
  /** v3.9.40 (L03): Total expected files in this upload batch (1 ZIP + standalone media files). */
  expectedUploadCount?: number;
  /** v3.9.40 (L01/L03): True when any uploaded file hit a same-second filename collision on Drive. */
  hadAmbiguousCollision?: boolean;
  /** v3.9.40 (L03): Expected standalone media filenames uploaded alongside the ZIP bundle. */
  expectedStandaloneMediaNames?: string[];
}

/**
 * v3.9.40 (L02): Builds the exact sanitized student filename prefix used when naming MindX bot
 * SPCK ZIP archives (`<StudentSlug>_SPCK_B<Session>_<MMDD_HHmmss>.zip`).
 */
export function buildStudentDriveZipSlug(fullName: string, studentId?: string): string {
  const rawSlug = stripVietnameseDiacritics(fullName || studentId || "")
    .replace(/[^a-zA-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 40);
  return rawSlug || String(studentId || "Student").replace(/[^a-zA-Z0-9_-]/g, "_");
}

export interface ParsedBotSpckBundleZipName {
  slugLower: string;
  sessionTagLower: string;
  sessionNumber?: SpckSessionNumber;
}

/**
 * v3.9.40 (L02): Parses a genuine MindX bot SPCK ZIP bundle filename into its student slug
 * and optional session number (`12` | `13` | `14`), returning `null` for any non-bot filename.
 */
export function parseBotSpckBundleZipFileName(
  fileName: string
): ParsedBotSpckBundleZipName | null {
  const trimmed = String(fileName || "").trim();
  if (!trimmed) return null;
  const match = trimmed.match(
    /^(.+?)_spck(?:_(b1[234]|spck))?_\d{4}_\d{6}(?:_\d+)?(?:\s*\(\d+\))?\.zip$/i
  );
  if (!match) return null;
  const slugLower = match[1].toLowerCase();
  const sessionTagLower = (match[2] || "").toLowerCase();
  const sessionNumber: SpckSessionNumber | undefined =
    sessionTagLower === "b12"
      ? 12
      : sessionTagLower === "b13"
      ? 13
      : sessionTagLower === "b14"
      ? 14
      : undefined;
  return { slugLower, sessionTagLower, sessionNumber };
}

/**
 * v3.9.39 (Item 01 — drive/legacy): Matches genuine MindX bot SPCK ZIP bundle filenames
 * generated by `prepareStudentZipBundleAndStandaloneMediaForDrive`
 * (e.g. `Nguyen_An_SPCK_B14_1215_170000.zip`, `Nguyen_An_SPCK_B12_1215_170000_2.zip`,
 * `Nguyen_An_SPCK_SPCK_1215_170000.zip`, with optional Google Drive duplicate suffix ` (1)`).
 * Foreign ZIPs such as `ConcurrentPrivate.zip`, `Tai lieu rieng.zip`, or `Old1.zip` return `false`.
 */
export function isBotSpckBundleZipFileName(fileName: string): boolean {
  return parseBotSpckBundleZipFileName(fileName) !== null;
}

/**
 * v3.9.40 (L02/L03): Verifies that `fileName` is a genuine MindX bot SPCK ZIP bundle AND
 * matches `expectedStudentSlugLower` (when provided) AND `expectedSessionNumber` (when both
 * the filename tag and expected session number are present).
 */
export function matchesBotSpckBundleZipForStudentAndSession(
  fileName: string,
  expectedStudentSlugLower?: string,
  expectedSessionNumber?: SpckSessionNumber
): boolean {
  const parsed = parseBotSpckBundleZipFileName(fileName);
  if (!parsed) return false;
  if (expectedStudentSlugLower && parsed.slugLower !== expectedStudentSlugLower) {
    return false;
  }
  if (
    expectedSessionNumber !== undefined &&
    parsed.sessionNumber !== undefined &&
    parsed.sessionNumber !== expectedSessionNumber
  ) {
    return false;
  }
  return true;
}

export function parseSpckSessionDriveUploadMeta(
  raw?: string | null
): SpckSessionDriveUploadMeta | null {
  if (!raw || typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "{}") return null;
  try {
    const parsed = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    let version: 1 | 2;
    if (parsed.version === undefined) {
      version = 1;
    } else if (
      typeof parsed.version === "number" &&
      Number.isInteger(parsed.version) &&
      (parsed.version === 1 || parsed.version === 2)
    ) {
      version = parsed.version;
    } else {
      return null;
    }
    const classId = String(parsed.classId || "").trim().toUpperCase();
    const studentId = String(parsed.studentId || "").trim();
    const sn = Number(parsed.sessionNumber);
    if (!classId || !studentId || (sn !== 12 && sn !== 13 && sn !== 14)) return null;

    const parentDriveFolderId = String(parsed.parentDriveFolderId || "").trim();
    const classDriveFolderId = String(parsed.classDriveFolderId || "").trim();
    const studentDriveFolderId = String(parsed.studentDriveFolderId || "").trim();
    const targetDriveFolderId = String(parsed.targetDriveFolderId || "").trim();
    const targetDriveFolderUrl = String(parsed.targetDriveFolderUrl || "").trim();
    const localFolderPath = String(parsed.localFolderPath || "").trim();
    const folderDigest = String(parsed.folderDigest || "").trim();
    const uploadMode: SpckDriveUploadMode =
      parsed.uploadMode === "tree" ? "tree" : "zip_bundle";
    const uploadedAt = String(parsed.uploadedAt || "").trim();

    if (
      !parentDriveFolderId ||
      !studentDriveFolderId ||
      !targetDriveFolderId ||
      !targetDriveFolderUrl
    ) {
      return null;
    }

    const rawUploadedFileIds = Array.isArray(parsed.uploadedFileIds)
      ? parsed.uploadedFileIds
          .map((x: unknown) => String(x || "").trim())
          .filter(Boolean)
      : [];
    const uploadedFileNames = Array.isArray(parsed.uploadedFileNames)
      ? parsed.uploadedFileNames
          .map((x: unknown) => String(x || "").trim())
          .filter(Boolean)
      : [];

    let uploadedFiles: SpckSessionDriveUploadedFile[] = [];
    if (Array.isArray(parsed.uploadedFiles)) {
      uploadedFiles = parsed.uploadedFiles
        .map((f: unknown) => {
          if (!f || typeof f !== "object") return null;
          const id = String((f as any).id || "").trim();
          const name = String((f as any).name || "").trim();
          return id ? { id, name } : null;
        })
        .filter((x: SpckSessionDriveUploadedFile | null): x is SpckSessionDriveUploadedFile =>
          Boolean(x)
        );
    }
    if (uploadedFiles.length === 0 && rawUploadedFileIds.length > 0) {
      uploadedFiles = rawUploadedFileIds.map((id: string, idx: number) => ({
        id,
        name: uploadedFileNames[idx] || "",
      }));
    }
    const uploadedFileIds = Array.from(
      new Set([...rawUploadedFileIds, ...uploadedFiles.map((f) => f.id).filter(Boolean)])
    );

    const expectedUploadCount =
      typeof parsed.expectedUploadCount === "number" &&
      Number.isInteger(parsed.expectedUploadCount) &&
      parsed.expectedUploadCount >= 0
        ? parsed.expectedUploadCount
        : undefined;
    const hadAmbiguousCollision =
      typeof parsed.hadAmbiguousCollision === "boolean"
        ? parsed.hadAmbiguousCollision
        : undefined;
    const expectedStandaloneMediaNames = Array.isArray(parsed.expectedStandaloneMediaNames)
      ? parsed.expectedStandaloneMediaNames
          .map((x: unknown) => String(x || "").trim())
          .filter(Boolean)
      : undefined;

    const result: SpckSessionDriveUploadMeta = {
      version,
      classId,
      studentId,
      sessionNumber: sn as SpckSessionNumber,
      parentDriveFolderId,
      classDriveFolderId: classDriveFolderId || parentDriveFolderId,
      studentDriveFolderId,
      targetDriveFolderId,
      targetDriveFolderUrl,
      uploadedFileIds,
      uploadedFileNames,
      uploadedFiles,
      localFolderPath,
      folderDigest,
      uploadMode,
      uploadedAt,
    };
    if (expectedUploadCount !== undefined) {
      result.expectedUploadCount = expectedUploadCount;
    }
    if (hadAmbiguousCollision !== undefined) {
      result.hadAmbiguousCollision = hadAmbiguousCollision;
    }
    if (expectedStandaloneMediaNames !== undefined) {
      result.expectedStandaloneMediaNames = expectedStandaloneMediaNames;
    }
    return result;
  } catch {
    return null;
  }
}

/**
 * Extracts explicit SPCK session numbers (`12` | `13` | `14`) referenced in a Google Drive
 * file or folder name (e.g. `Nguyen An - Buoi 14.zip`, `Nguyen_An_SPCK_B12_1215_170000.zip`,
 * `Buổi 13`, `Session 12`), while ignoring course codes such as `JSB14` or `PTB12`.
 */
export function detectSessionNumbersInDriveName(rawName: string): Set<SpckSessionNumber> {
  const found = new Set<SpckSessionNumber>();
  const ascii = stripVietnameseDiacritics(String(rawName || "")).toLowerCase();
  if (!ascii) return found;

  const wordRe = /(?:^|[^a-z0-9])(?:buoi|session|sess)[\s._-]*(1[234])(?=$|[^0-9])/g;
  for (const m of ascii.matchAll(wordRe)) {
    const n = Number(m[1]);
    if (n === 12 || n === 13 || n === 14) found.add(n);
  }

  const shortRe = /(?:^|[^a-z0-9])b(1[234])(?=$|[^a-z0-9])/g;
  for (const m of ascii.matchAll(shortRe)) {
    const n = Number(m[1]);
    if (n === 12 || n === 13 || n === 14) found.add(n);
  }

  // Also detect explicit multi-session lists/ranges like "Buoi 12 + 14", "Buoi 12, 13", "B12-14"
  const chainedRe =
    /(?:^|[^a-z0-9])(?:buoi|session|sess|b)[\s._-]*(1[234](?:\s*[,+&/-]\s*1[234])+)(?=$|[^0-9])/g;
  for (const m of ascii.matchAll(chainedRe)) {
    for (const numMatch of m[1].matchAll(/1[234]/g)) {
      const n = Number(numMatch[0]);
      if (n === 12 || n === 13 || n === 14) found.add(n);
    }
  }

  return found;
}

/**
 * Returns `true` when `folderName` is a dedicated session subfolder for `sessionNumber`
 * (e.g. `Buổi 12`, `Buoi 12`, `Buoi12`, `B12`, `Session 12`) and mentions no other session.
 */
export function isSessionSubfolderNameForSlot(
  folderName: string,
  sessionNumber: SpckSessionNumber
): boolean {
  const norm = normalizeFolderTitle(folderName);
  if (!norm) return false;
  const detected = detectSessionNumbersInDriveName(folderName);
  if (detected.size !== 1 || !detected.has(sessionNumber)) return false;
  return new RegExp(`^(?:buoi|session|sess|b)\\s*${sessionNumber}(?:\\s|$)`).test(norm);
}

export interface SessionDriveCleanupContext {
  currentSessionNumber?: SpckSessionNumber;
  thisSessionOwnedIds: Set<string>;
  thisSessionOwnedNamesLower: Set<string>;
  otherSessionOwnedIds: Set<string>;
  otherSessionOwnedNamesLower: Set<string>;
  newStandaloneMediaNamesLower?: Set<string>;
  /** v3.9.39 (Item 01): Receipt version for THIS session (1 = legacy pre-v3.9.39, 2 = exact-name & collision-guarded). */
  thisSessionReceiptVersion?: 1 | 2;
  /** v3.9.39 (Item 01): Map of Drive file ID -> recorded filename from THIS session's receipt. */
  thisSessionOwnedRecordedNamesById?: Map<string, string>;
  /** v3.9.40 (L02): Expected lowercase sanitized student prefix for bot-generated SPCK ZIPs. */
  expectedStudentSlugLower?: string;
  /** v3.9.40 (L02): Drive file IDs in a legacy v1 receipt flagged as ambiguous (duplicate filename / multi-ZIP collision) and protected from trashing. */
  thisSessionAmbiguousV1Ids?: Set<string>;
}

/**
 * J02 + J04 + K01 + v3.9.39 + v3.9.40 (L02) strict session-scoped & receipt-only Drive cleanup predicate for `zip_bundle` mode:
 * - NEVER trash folders (`Photos`, `Buổi 14`, etc.).
 * - NEVER trash files owned by ANOTHER session (DB metadata) or tagged with ANOTHER session number.
 * - NEVER trash ANY `.zip` file based on filename pattern, filename match, or untagged `.zip` heuristic:
 *   a `.zip` file is trashed ONLY when its exact Google Drive file ID is explicitly recorded in THIS
 *   session's receipt (`ctx.thisSessionOwnedIds.has(item.id)`).
 * - For legacy `version === 1` receipts (pre-v3.9.39, possibly poisoned by concurrent foreign uploads):
 *   * Protect all duplicate-filename / multi-ZIP ambiguous entries (`thisSessionAmbiguousV1Ids`).
 *   * Require BOTH the recorded receipt filename AND live `item.name` to match `matchesBotSpckBundleZipForStudentAndSession`
 *     (genuine bot SPCK ZIP pattern + matching student prefix when known + matching session number when tagged).
 *   * NEVER trash non-ZIP items via Rule 4 from a legacy `version === 1` receipt (`Teacher Notes.xlsx`, unnamed `teacher.pdf`, etc.).
 * - NEVER trash unrelated private files (e.g. `Teacher notes.xlsx`, `Tai lieu rieng.zip`, un-receipted ZIPs, docs, images).
 * - DO trash non-ZIP files explicitly owned by THIS session in `version === 2` receipts, or same-name standalone media replacing our own
 *   (Rule 5 explicitly kept as-is per Owner decision v3.9.39).
 */
export function shouldTrashPreExistingDriveItemForSession(
  item: { id: string; name: string; isFolder: boolean },
  ctx: SessionDriveCleanupContext
): boolean {
  // Rule 0: NEVER trash pre-existing folders (e.g. `Photos`, `Buổi 14`)
  if (item.isFolder) return false;

  const lower = String(item.name || "").trim().toLowerCase();
  if (!lower) return false;

  // Rule 1: Hard protect any item tracked in another session's `driveUploadMetaJson`
  if (ctx.otherSessionOwnedIds.has(item.id)) {
    return false;
  }
  if (
    ctx.otherSessionOwnedNamesLower.has(lower) &&
    !ctx.thisSessionOwnedIds.has(item.id)
  ) {
    return false;
  }

  // Rule 2: Hard protect any file whose name explicitly tags a DIFFERENT session (or ANY session when unscoped)
  const detectedSessions = detectSessionNumbersInDriveName(item.name);
  if (ctx.currentSessionNumber !== undefined) {
    for (const sn of detectedSessions) {
      if (sn !== ctx.currentSessionNumber) {
        return false;
      }
    }
  } else if (detectedSessions.size > 0) {
    return false;
  }

  // Rule 3 (K01 + v3.9.39 Item 01 + v3.9.40 L02 — Receipt-Only ZIP Cleanup + Legacy v1 Guard):
  // NEVER trash ANY `.zip` file by filename pattern, filename match (`thisSessionOwnedNamesLower`),
  // or untagged `.zip` heuristic! Strictly require an explicit Drive file ID receipt saved in THIS
  // session's `driveUploadMetaJson` (`ctx.thisSessionOwnedIds.has(item.id)`).
  // For legacy `version === 1` receipts (written before v3.9.39), additionally protect ambiguous
  // duplicate/multi-ZIP IDs and require BOTH the recorded filename (when present) AND live `item.name`
  // to match a genuine MindX bot SPCK ZIP for this student & session.
  if (lower.endsWith(".zip")) {
    if (!item.id || !ctx.thisSessionOwnedIds.has(item.id)) {
      return false;
    }
    if (ctx.thisSessionReceiptVersion === 1) {
      if (ctx.thisSessionAmbiguousV1Ids?.has(item.id)) {
        return false;
      }
      const recordedName = ctx.thisSessionOwnedRecordedNamesById?.get(item.id);
      if (
        recordedName !== undefined &&
        !matchesBotSpckBundleZipForStudentAndSession(
          recordedName,
          ctx.expectedStudentSlugLower,
          ctx.currentSessionNumber
        )
      ) {
        return false;
      }
      if (
        !matchesBotSpckBundleZipForStudentAndSession(
          item.name,
          ctx.expectedStudentSlugLower,
          ctx.currentSessionNumber
        )
      ) {
        return false;
      }
    }
    return true;
  }

  // Rule 4: Trash non-ZIP items explicitly tracked in THIS session's `driveUploadMetaJson`
  // v3.9.40 (L02 — drive/legacy-doc, drive/legacy-unnamed): NEVER blindly trash non-ZIP items
  // from a legacy `version === 1` receipt (which may have been poisoned with `Teacher Notes.xlsx`
  // or unnamed `teacher.pdf`). Currently-uploaded standalone media is still replaced via Rule 5.
  if (ctx.thisSessionReceiptVersion !== 1) {
    if (Boolean(item.id) && ctx.thisSessionOwnedIds.has(item.id)) {
      return true;
    }
    if (ctx.thisSessionOwnedNamesLower.has(lower)) {
      return true;
    }
  }

  // Rule 5 (Explicitly kept as-is per Owner decision v3.9.39 — Item 03 `media`):
  // Trash pre-existing non-ZIP standalone media file ONLY if it matches a standalone media
  // filename being uploaded right now (e.g. replacing same-name standalone PDF/Slide/Video).
  if (ctx.newStandaloneMediaNamesLower && ctx.newStandaloneMediaNamesLower.size > 0) {
    const stripped = stripDriveDuplicateSuffix(lower);
    if (
      ctx.newStandaloneMediaNamesLower.has(lower) ||
      ctx.newStandaloneMediaNamesLower.has(stripped)
    ) {
      return true;
    }
  }

  // Default: PROTECT all unrelated / private files (e.g. `Teacher notes.xlsx`, `Tai lieu rieng.zip`, docs, sheets, photos)
  return false;
}

export function collectSessionDriveCleanupContext(
  normalizedClassId: string,
  studentId: string,
  currentSessionNumber: SpckSessionNumber | undefined,
  targetDriveFolderId: string,
  studentFullName?: string
): SessionDriveCleanupContext {
  const thisSessionOwnedIds = new Set<string>();
  const thisSessionOwnedNamesLower = new Set<string>();
  const otherSessionOwnedIds = new Set<string>();
  const otherSessionOwnedNamesLower = new Set<string>();
  const thisSessionOwnedRecordedNamesById = new Map<string, string>();
  const thisSessionAmbiguousV1Ids = new Set<string>();
  const expectedStudentSlugLower = studentFullName
    ? buildStudentDriveZipSlug(studentFullName, studentId).toLowerCase()
    : undefined;
  let thisSessionReceiptVersion: 1 | 2 | undefined;

  const allSessions = spckSessionRepo.findByStudent(normalizedClassId, studentId);
  for (const slot of [12, 13, 14] as const) {
    const row = allSessions[String(slot) as "12" | "13" | "14"];
    const meta = parseSpckSessionDriveUploadMeta(row?.driveUploadMetaJson);
    if (!meta) continue;
    const isSameSession = currentSessionNumber !== undefined && slot === currentSessionNumber;
    const isSameTargetFolder = meta.targetDriveFolderId === targetDriveFolderId;

    if (isSameSession) {
      const receiptMatchesOwner =
        meta.classId === normalizedClassId &&
        meta.studentId === studentId &&
        meta.sessionNumber === slot;
      if (isSameTargetFolder && receiptMatchesOwner) {
        thisSessionReceiptVersion = meta.version;
        const recordedNameById = new Map<string, string>();
        for (const f of meta.uploadedFiles) {
          if (f.id) {
            recordedNameById.set(f.id, f.name.trim());
          }
        }
        if (meta.uploadedFileIds.length === meta.uploadedFileNames.length) {
          for (let idx = 0; idx < meta.uploadedFileIds.length; idx++) {
            const id = meta.uploadedFileIds[idx];
            const name = meta.uploadedFileNames[idx]?.trim() || "";
            if (id && name && !recordedNameById.get(id)) {
              recordedNameById.set(id, name);
            }
          }
        }

        const candidateIds = new Set<string>([
          ...meta.uploadedFileIds,
          ...meta.uploadedFiles.map((f) => f.id).filter(Boolean),
        ]);

        if (meta.version === 1) {
          // v3.9.40 (L02 — drive/legacy-pair & #84 Finding #4):
          // (a) Detect duplicate filenames across distinct IDs in a legacy v1 receipt (e.g. a
          //     same-second collision that saved both bot & foreign ZIPs under the exact same name).
          // (b) Detect >1 distinct matching student+session bot ZIP IDs (even with different
          //     timestamps) because a single `zip_bundle` upload only ever creates ONE `.zip`;
          //     if one of the two was deleted on Drive, the lone survivor MUST still be protected!
          //     (Non-matching foreign ZIPs such as `ConcurrentPrivate.zip` or `Other_Student_...zip`
          //     are intentionally NOT counted here.)
          const v1IdsByNormalizedName = new Map<string, Set<string>>();
          const v1MatchingBotZipIds = new Set<string>();
          for (const id of candidateIds) {
            const recName = (recordedNameById.get(id) || "").trim();
            if (!recName) continue;
            const normKey = stripDriveDuplicateSuffix(recName.toLowerCase());
            const idsForName = v1IdsByNormalizedName.get(normKey) || new Set<string>();
            idsForName.add(id);
            v1IdsByNormalizedName.set(normKey, idsForName);

            if (
              recName.toLowerCase().endsWith(".zip") &&
              matchesBotSpckBundleZipForStudentAndSession(
                recName,
                expectedStudentSlugLower,
                currentSessionNumber
              )
            ) {
              v1MatchingBotZipIds.add(id);
            }
          }
          for (const idsForName of v1IdsByNormalizedName.values()) {
            if (idsForName.size > 1) {
              for (const dupId of idsForName) {
                thisSessionAmbiguousV1Ids.add(dupId);
              }
            }
          }
          if (v1MatchingBotZipIds.size > 1) {
            for (const botZipId of v1MatchingBotZipIds) {
              thisSessionAmbiguousV1Ids.add(botZipId);
            }
          }

          for (const id of candidateIds) {
            const recordedName = (recordedNameById.get(id) || "").trim();
            thisSessionOwnedRecordedNamesById.set(id, recordedName);
            if (thisSessionAmbiguousV1Ids.has(id)) {
              continue;
            }
            // Legacy v1 receipt: NEVER trash unnamed entries (`legacy-unnamed`), non-ZIP entries
            // (`legacy-doc`), foreign ZIPs (`ConcurrentPrivate.zip`), or another student's/session's
            // ZIP (`legacy-same`: `Other_Student_SPCK_B14_...zip`).
            if (!recordedName || !recordedName.toLowerCase().endsWith(".zip")) {
              continue;
            }
            if (
              !matchesBotSpckBundleZipForStudentAndSession(
                recordedName,
                expectedStudentSlugLower,
                currentSessionNumber
              )
            ) {
              continue;
            }
            thisSessionOwnedIds.add(id);
            thisSessionOwnedNamesLower.add(recordedName.toLowerCase());
          }
        } else {
          for (const id of candidateIds) {
            const recordedName = (recordedNameById.get(id) || "").trim();
            if (recordedName) {
              thisSessionOwnedRecordedNamesById.set(id, recordedName);
            }
            thisSessionOwnedIds.add(id);
          }
          for (const n of meta.uploadedFileNames) {
            const cleanLower = n.trim().toLowerCase();
            if (cleanLower) {
              thisSessionOwnedNamesLower.add(cleanLower);
            }
          }
        }
      }
    } else {
      for (const id of meta.uploadedFileIds) otherSessionOwnedIds.add(id);
      for (const f of meta.uploadedFiles) {
        if (f.id) otherSessionOwnedIds.add(f.id);
      }
      if (isSameTargetFolder) {
        for (const n of meta.uploadedFileNames) {
          otherSessionOwnedNamesLower.add(n.trim().toLowerCase());
        }
      }
    }
  }

  return {
    currentSessionNumber,
    thisSessionOwnedIds,
    thisSessionOwnedNamesLower,
    otherSessionOwnedIds,
    otherSessionOwnedNamesLower,
    thisSessionReceiptVersion,
    thisSessionOwnedRecordedNamesById,
    expectedStudentSlugLower,
    thisSessionAmbiguousV1Ids,
  };
}

/**
 * Prepares the list of direct files in a directory for upload to Google Drive (no synthetic .zip created).
 */
export function prepareStudentFilesForDriveUpload(
  localFolderPath: string,
  _studentId: string,
  fullName: string
): string[] {
  const safeFolder = assertPathAllowed(localFolderPath);
  if (!fs.existsSync(safeFolder) || !fs.statSync(safeFolder).isDirectory()) {
    throw new Error(`Thư mục SPCK của '${fullName}' không tồn tại: '${localFolderPath}'`);
  }

  const entries = fs
    .readdirSync(safeFolder, { withFileTypes: true })
    .filter((e) => !e.name.startsWith(".") && !e.name.toLowerCase().startsWith("_spck_"))
    .sort((a, b) => a.name.localeCompare(b.name, "en"));

  const filesToUpload: string[] = [];

  for (const entry of entries) {
    if (isBotOrSystemIgnoredDriveFile(entry.name)) {
      continue;
    }
    const fullEntryPath = assertPathAllowed(path.join(safeFolder, entry.name));
    let st: fs.Stats;
    try {
      st = fs.lstatSync(fullEntryPath);
    } catch {
      continue;
    }
    if (st.isSymbolicLink() || !st.isFile()) continue;

    if (st.size > MAX_DRIVE_FILE_SIZE_BYTES) {
      throw new Error(
        `Tệp '${entry.name}' của '${fullName}' vượt quá giới hạn 150MB (${Math.round(
          st.size / (1024 * 1024)
        )}MB).`
      );
    }

    if (st.size > 0) {
      filesToUpload.push(fullEntryPath);
    }
  }

  return filesToUpload;
}

/**
 * Extracts child items (folders and files) strictly belonging to the current Google Drive folder (`parentFolderId`).
 * Ignores breadcrumb links, sidebar items, and ancestor folders.
 */
async function listDriveItemsOnPage(
  page: Page,
  parentFolderId?: string,
  throwOnEvalError = false
): Promise<Array<{ id: string; name: string; isFolder: boolean }>> {
  const results = new Map<string, { id: string; name: string; isFolder: boolean }>();

  try {
    await page
      .evaluate("window.__name = window.__name || function(f){ return f; }")
      .catch(() => {});
    const domItems = await page.evaluate(async (expectedParentId) => {
      const mainEl = document.querySelector('[role="main"]');
      if (!mainEl) return [];

      const scrollable =
        (mainEl.querySelector('[role="grid"]')?.parentElement as HTMLElement | null) ||
        (mainEl as HTMLElement);
      const canScrollGrid = Boolean(
        scrollable &&
          typeof scrollable.scrollTop === "number" &&
          scrollable.clientHeight > 0 &&
          scrollable.scrollHeight > scrollable.clientHeight + 20
      );
      if (scrollable && typeof scrollable.scrollTop === "number") {
        scrollable.scrollTop = 0;
        scrollable.dispatchEvent(new Event("scroll", { bubbles: true }));
      }

      const collected = new Map<string, { id: string; name: string; isFolder: boolean }>();
      const stepPx =
        scrollable && scrollable.clientHeight > 0
          ? Math.max(250, Math.floor(scrollable.clientHeight * 0.8))
          : 250;
      let prevScrollTop = -1;

      for (let pass = 0; pass <= 15; pass++) {
        // Map exact label from inner `<div data-id="...">Name</div>` inside `[role="main"]`
        const exactLabelById = new Map<string, string>();
        const allMainDataIdEls = Array.from(mainEl.querySelectorAll("[data-id]"));
        for (const el of allMainDataIdEls) {
          const id = el.getAttribute("data-id") || "";
          if (!id || id.length < 15 || id === expectedParentId) continue;
          if (el.getAttribute("data-target") === "doc") continue;
          const txt = ((el as HTMLElement).innerText || "").trim();
          if (txt && !txt.includes("\n") && !txt.includes("\t")) {
            exactLabelById.set(id, txt);
          }
        }

        const rowNodes = Array.from(
          mainEl.querySelectorAll('[data-target="doc"][data-id]')
        );
        for (const el of rowNodes) {
          const id = el.getAttribute("data-id") || "";
          if (!id || id.length < 15 || id === "EBS5u" || id === expectedParentId) continue;

          const rawText = (el as HTMLElement).innerText || el.getAttribute("aria-label") || "";
          const tokens = rawText
            .split(/[\r\n\t]+/)
            .map((s) => s.trim())
            .filter(
              (s) =>
                s.length > 0 &&
                s !== "Shared folder" &&
                s !== "Thư mục được chia sẻ" &&
                s !== "Thư mục" &&
                s !== "Folder"
            );
          let firstLine = exactLabelById.get(id) || tokens[0] || "";
          if (firstLine && (firstLine.includes("…") || firstLine.endsWith("..."))) {
            const fullTip = (
              el.getAttribute("data-tooltip") ||
              el.getAttribute("title") ||
              ""
            ).trim();
            if (fullTip && !fullTip.includes("\n")) {
              firstLine = fullTip;
            }
          }

          const html = (el.innerHTML || "").toLowerCase();
          const dataType = (el.getAttribute("data-type") || "").toLowerCase();
          const ariaLabel = (el.getAttribute("aria-label") || "").toLowerCase();
          const knownFileExtRe =
            /\.(?:zip|rar|7z|tar|gz|py|ipynb|ui|qss|html?|css|js|mjs|ts|tsx|jsx|json|xml|csv|txt|md|sql|png|jpe?g|webp|gif|svg|bmp|ico|avif|mp4|webm|mov|avi|mkv|mp3|wav|ogg|m4a|pdf|pptx?|docx?|xlsx?|sb3|yyz|yyp|gml|gmx|apk|rbxl|exe|iqblocks|goblocks|ev3|llsp3|vexblocks|v5blocks)$/i;
          const isExplicitFolderLabel =
            dataType === "folder" ||
            ariaLabel.includes("google drive folder") ||
            ariaLabel.includes("thư mục google drive") ||
            ariaLabel.includes("thư mục được chia sẻ") ||
            ariaLabel.startsWith("thư mục ") ||
            /\bfolder\b/.test(ariaLabel);
          const hasExplicitFileLabel =
            dataType === "file" ||
            (!isExplicitFolderLabel && knownFileExtRe.test(firstLine)) ||
            ariaLabel.includes("tệp") ||
            ariaLabel.includes("file") ||
            ariaLabel.includes("compressed archive") ||
            ariaLabel.includes("kho lưu trữ") ||
            ariaLabel.includes("zip");
          const isFolder =
            !hasExplicitFileLabel &&
            (isExplicitFolderLabel ||
              html.includes("folder") ||
              rawText.includes("Shared folder") ||
              rawText.includes("Thư mục") ||
              ariaLabel.includes("thư mục") ||
              (rawText.includes("—") && !/\.[a-z0-9]{1,8}$/i.test(firstLine)));
          if (firstLine && !collected.has(id)) {
            collected.set(id, { id, name: firstLine, isFolder });
          }
        }

        if (
          !canScrollGrid ||
          !scrollable ||
          pass === 15 ||
          scrollable.scrollTop + scrollable.clientHeight >= scrollable.scrollHeight - 4 ||
          scrollable.scrollTop === prevScrollTop
        ) {
          break;
        }
        prevScrollTop = scrollable.scrollTop;
        scrollable.scrollTop = Math.min(
          scrollable.scrollHeight,
          scrollable.scrollTop + stepPx
        );
        scrollable.dispatchEvent(new Event("scroll", { bubbles: true }));
        await new Promise((r) => setTimeout(r, 80));
      }

      if (canScrollGrid && scrollable) {
        scrollable.scrollTop = 0;
        scrollable.dispatchEvent(new Event("scroll", { bubbles: true }));
      }

      return Array.from(collected.values());
    }, parentFolderId || "");
    for (const item of domItems) {
      results.set(item.id, item);
    }
  } catch (evalErr) {
    if (throwOnEvalError) {
      throw evalErr;
    }
    // Ignore evaluation errors
  }

  return Array.from(results.values());
}

/**
 * Re-lists items in the currently open Drive folder, tolerating a transient navigation/reload
 * (e.g., after an immediate trash click triggers `location.reload()` without a confirm modal).
 */
async function listDriveItemsResilient(
  page: Page,
  parentFolderId?: string,
  startStopEpoch?: number
): Promise<Array<{ id: string; name: string; isFolder: boolean }>> {
  try {
    return await listDriveItemsOnPage(page, parentFolderId, true);
  } catch {
    assertDriveNotStopped(startStopEpoch);
    if (typeof (page as any).waitForLoadState === "function") {
      await page.waitForLoadState("domcontentloaded", { timeout: 5000 }).catch(() => {});
    }
    await page.waitForTimeout(200);
    assertDriveNotStopped(startStopEpoch);
    return await listDriveItemsOnPage(page, parentFolderId, false);
  }
}

function isExactDriveFolderUrl(currentUrl: string, folderId: string): boolean {
  const m = String(currentUrl || "").match(/\/folders\/([^/?#]+)/i);
  return Boolean(m && m[1] === folderId);
}

/**
 * Ensures the Playwright browser is on the exact target Google Drive folder (`folderId`)
 * and logged into a Google account with edit permission (`+ Mới` / `+ New` button visible).
 */
async function ensureGoogleDriveFolderReadyAndAuthenticated(
  page: Page,
  folderId: string,
  startStopEpoch?: number
): Promise<void> {
  assertDriveNotStopped(startStopEpoch);
  const folderUrl = `https://drive.google.com/drive/folders/${folderId}`;
  if (!isExactDriveFolderUrl(page.url(), folderId)) {
    await page.goto(folderUrl, { waitUntil: "domcontentloaded", timeout: 30000 });
    await page.waitForTimeout(2000);
  }

  const newBtnSelector =
    'button[guidedhelpid="new_menu_button"], button[aria-label="Mới"], button[aria-label="New"]';
  const newBtn = page.locator(newBtnSelector).first();

  if (
    isExactDriveFolderUrl(page.url(), folderId) &&
    (await newBtn.isVisible().catch(() => false))
  ) {
    return;
  }

  // Check if user needs to sign into Google
  const signInLink = page
    .locator(
      'a[href*="ServiceLogin"], a:has-text("Đăng nhập"), a:has-text("Sign in"), button:has-text("Đăng nhập"), button:has-text("Sign in")'
    )
    .first();

  if (await signInLink.isVisible().catch(() => false)) {
    await page.bringToFront().catch(() => {});
    await signInLink.click().catch(() => {});
  } else if (!page.url().includes("accounts.google.com")) {
    await page.bringToFront().catch(() => {});
  }

  // Poll up to 180 seconds for the teacher to complete Google Sign-In once in the visible browser window
  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline) {
    assertDriveNotStopped(startStopEpoch);

    const currentUrl = page.url();
    if (
      currentUrl.includes("drive.google.com/drive/") &&
      isExactDriveFolderUrl(currentUrl, folderId) &&
      (await newBtn.isVisible().catch(() => false))
    ) {
      return;
    }

    // If user finished sign-in and landed on My Drive or a different folder instead of `folderId`, redirect back to `folderUrl`
    if (
      currentUrl.includes("drive.google.com/drive/") &&
      !isExactDriveFolderUrl(currentUrl, folderId) &&
      (await newBtn.isVisible().catch(() => false))
    ) {
      await page.goto(folderUrl, { waitUntil: "domcontentloaded", timeout: 30000 });
      await page.waitForTimeout(2000);
      if (
        isExactDriveFolderUrl(page.url(), folderId) &&
        (await newBtn.isVisible().catch(() => false))
      ) {
        return;
      }
    }

    await page.waitForTimeout(1500);
  }

  throw new Error(
    "Chưa phát hiện quyền tạo thư mục trên Google Drive (nút '+ Mới' chưa xuất hiện tại đúng thư mục đích). Vui lòng đăng nhập tài khoản Google có quyền chỉnh sửa thư mục SPCK trên cửa sổ trình duyệt của Bot rồi bấm chạy lại."
  );
}

/**
 * Scrolls the Google Drive `[role="main"]` virtualized list until a target `[data-id]` row is mounted in the DOM.
 */
async function scrollDriveItemIntoDom(page: Page, itemId: string): Promise<void> {
  try {
    await page
      .evaluate("window.__name = window.__name || function(f){ return f; }")
      .catch(() => {});
    await page.evaluate(async (targetId) => {
      const mainEl = document.querySelector('[role="main"]');
      if (!mainEl) return;
      const targetSel = `[data-target="doc"][data-id="${targetId}"]`;
      if (mainEl.querySelector(targetSel)) return;

      const scrollable =
        (mainEl.querySelector('[role="grid"]')?.parentElement as HTMLElement | null) ||
        (mainEl as HTMLElement);
      if (!scrollable || typeof scrollable.scrollTop !== "number") return;
      if (scrollable.scrollHeight <= scrollable.clientHeight + 20) return;

      const stepPx = Math.max(200, Math.floor(scrollable.clientHeight * 0.75));
      scrollable.scrollTop = 0;
      scrollable.dispatchEvent(new Event("scroll", { bubbles: true }));
      await new Promise((r) => setTimeout(r, 60));
      if (mainEl.querySelector(targetSel)) return;

      let steps = 0;
      let prevScrollTop = -1;
      while (
        steps < 25 &&
        scrollable.scrollTop + scrollable.clientHeight < scrollable.scrollHeight - 4 &&
        scrollable.scrollTop !== prevScrollTop
      ) {
        steps += 1;
        prevScrollTop = scrollable.scrollTop;
        scrollable.scrollTop = Math.min(
          scrollable.scrollHeight,
          scrollable.scrollTop + stepPx
        );
        scrollable.dispatchEvent(new Event("scroll", { bubbles: true }));
        await new Promise((r) => setTimeout(r, 80));
        if (mainEl.querySelector(targetSel)) return;
      }
    }, itemId);
  } catch {
    // Ignore evaluation errors
  }
}

export interface ConfirmDriveTrashDialogOptions {
  startStopEpoch?: number;
  assertBeforeConfirm?: () => Promise<void> | void;
}

async function dismissDriveTrashDialogIfPresent(page: Page): Promise<void> {
  const cancelBtn = page
    .locator(
      '[role="dialog"] button:has-text("Hủy"):visible, [role="dialog"] button:has-text("Huỷ"):visible, [role="dialog"] button:has-text("Cancel"):visible, [role="alertdialog"] button:has-text("Hủy"):visible, [role="alertdialog"] button:has-text("Huỷ"):visible, [role="alertdialog"] button:has-text("Cancel"):visible'
    )
    .first();
  if (await cancelBtn.isVisible().catch(() => false)) {
    await cancelBtn.click().catch(() => {});
  }
  await page.keyboard?.press?.("Escape").catch(() => {});
}

/**
 * Dismisses/confirms Google Drive's Shared-Folder trash confirmation modal
 * ("Chuyển vào thùng rác?" / "Move to trash?") if it appears after deleting an item.
 * H13: Re-checks stop state (`isStopped` / `stopEpoch !== startStopEpoch`) and `assertBeforeConfirm`
 * BOTH before `waitForTimeout(350)` AND immediately after `waitForTimeout(350)` right before clicking
 * the Confirm button; if stopped or verification fails, dismisses the dialog cleanly without clicking Confirm.
 */
export async function confirmDriveTrashDialogIfPresent(
  page: Page,
  options?: ConfirmDriveTrashDialogOptions
): Promise<boolean> {
  const verifyBeforeConfirm = async (): Promise<void> => {
    try {
      assertDriveNotStopped(options?.startStopEpoch);
      if (options?.assertBeforeConfirm) {
        await options.assertBeforeConfirm();
      }
      assertDriveNotStopped(options?.startStopEpoch);
    } catch (err) {
      await dismissDriveTrashDialogIfPresent(page);
      throw err;
    }
  };

  await verifyBeforeConfirm();
  await page.waitForTimeout(350);
  const confirmTrashBtn = page
    .locator(
      '[role="dialog"] button:has-text("Chuyển vào thùng rác"):visible, [role="dialog"] button:has-text("Đưa vào thùng rác"):visible, [role="dialog"] button:has-text("Move to trash"):visible, [role="dialog"] button:has-text("Move to bin"):visible, [role="dialog"] button:has-text("Delete forever"):visible, [role="dialog"] button:has-text("Xóa"):visible, [role="alertdialog"] button:has-text("Chuyển vào thùng rác"):visible, [role="alertdialog"] button:has-text("Move to trash"):visible'
    )
    .first();
  if (await confirmTrashBtn.isVisible().catch(() => false)) {
    await verifyBeforeConfirm();
    await confirmTrashBtn.click().catch(() => {});
    await page.waitForTimeout(500);
    return true;
  }
  assertDriveNotStopped(options?.startStopEpoch);
  return false;
}

/**
 * Safely opens Google Drive's "+ Mới" / "+ New" menu and returns the visible target menuitem.
 * Handles the real-world Drive bug where `+ Mới` already has `aria-expanded="true"` and an open
 * `<li role="menuitem">` subtree intercepts pointer clicks on `button[guidedhelpid="new_menu_button"]`.
 * Compatible with minimal Playwright mock locators used in regression unit tests.
 */
export async function openDriveNewMenuAndGetItem(
  page: Page,
  menuItemSelector: string
): Promise<{ menuItem: ReturnType<Page["locator"]>; openedDirectlyFromMenu: boolean }> {
  const rawMenuItem = page.locator(menuItemSelector);
  const menuItem =
    typeof (rawMenuItem as any).first === "function" ? rawMenuItem.first() : rawMenuItem;

  // Case 1: "+ Mới" menu is already open (`aria-expanded="true"`) with our target menuitem visible.
  // Do NOT click `newBtn` again (which would hit pointer interception on `<li role="menuitem">`).
  if (await menuItem.isVisible().catch(() => false)) {
    return { menuItem, openedDirectlyFromMenu: true };
  }

  // Case 2: Another leftover menu (e.g. row context menu) is open — close it first.
  const anyVisibleMenu = page.locator('[role="menu"]:visible, [role="menuitem"]:visible');
  const anyMenuFirst =
    typeof (anyVisibleMenu as any).first === "function"
      ? anyVisibleMenu.first()
      : anyVisibleMenu;
  if (await anyMenuFirst.isVisible().catch(() => false)) {
    await page.keyboard?.press("Escape").catch(() => {});
    await page.waitForTimeout(250);
  }

  const rawNewBtn = page.locator(
    'button[guidedhelpid="new_menu_button"]:visible, button[aria-label="Mới"]:visible, button[aria-label="New"]:visible, [guidedhelpid="new_menu_button"]:visible'
  );
  const newBtn =
    typeof (rawNewBtn as any).first === "function" ? rawNewBtn.first() : rawNewBtn;

  const tryClickNewBtn = async () => {
    try {
      await (newBtn as any).click({ timeout: 5000 });
    } catch {
      if (await menuItem.isVisible().catch(() => false)) {
        return;
      }
      await page.keyboard?.press("Escape").catch(() => {});
      await page.waitForTimeout(250);
      if (await menuItem.isVisible().catch(() => false)) {
        return;
      }
      try {
        await (newBtn as any).click({ timeout: 5000 });
      } catch {
        if (typeof (newBtn as any).evaluate === "function") {
          await (newBtn as any)
            .evaluate((el: unknown) => (el as HTMLElement | null)?.click())
            .catch(() => {});
        }
      }
    }
  };

  await tryClickNewBtn();
  await page.waitForTimeout(450);

  if (!(await menuItem.isVisible().catch(() => false))) {
    await page.keyboard?.press("Escape").catch(() => {});
    await page.waitForTimeout(250);
    await tryClickNewBtn();
    await page.waitForTimeout(450);
  }

  try {
    await menuItem.waitFor({ state: "visible", timeout: 8000 });
  } catch (waitErr) {
    // One last recovery attempt in case Google Drive closed the menu on focus change
    await page.keyboard?.press("Escape").catch(() => {});
    await page.waitForTimeout(250);
    await tryClickNewBtn();
    await menuItem.waitFor({ state: "visible", timeout: 8000 }).catch(() => {
      throw waitErr;
    });
  }

  return { menuItem, openedDirectlyFromMenu: false };
}

export class DriveTrashSkipSignal extends Error {
  readonly reason: "ALREADY_GONE" | "TARGET_CHANGED";
  constructor(reason: "ALREADY_GONE" | "TARGET_CHANGED", message: string) {
    super(message);
    this.name = "DriveTrashSkipSignal";
    this.reason = reason;
  }
}

export interface MoveDriveItemToTrashOptions {
  assertBeforeTrash?: (phase: "before-dispatch" | "before-confirm") => Promise<void> | void;
}

/**
 * Moves an existing file item in the currently open Google Drive folder to trash so an updated local version can replace it cleanly.
 * I13 / I15:
 *  - Runs `assertBeforeTrash("before-dispatch")` right before clicking Trash / pressing Delete,
 *    and `assertBeforeTrash("before-confirm")` inside `confirmDriveTrashDialogIfPresent`.
 *  - NEVER presses `Delete` blindly when `row.click()` fails or `aria-selected="true"` is not confirmed.
 */
export async function moveDriveItemToTrash(
  page: Page,
  itemId: string,
  startStopEpoch?: number,
  options?: MoveDriveItemToTrashOptions
): Promise<boolean> {
  const effectiveStopEpoch = startStopEpoch ?? getCurrentDriveStopEpoch();
  assertDriveNotStopped(effectiveStopEpoch);
  await scrollDriveItemIntoDom(page, itemId);
  const row = page
    .locator(`[role="main"] [data-target="doc"][data-id="${itemId}"]`)
    .first();
  if (typeof (row as any).scrollIntoViewIfNeeded === "function") {
    await row.scrollIntoViewIfNeeded().catch(() => {});
  }
  if (!(await row.isVisible().catch(() => false))) return false;

  const runBeforeDispatchCheck = async (): Promise<"proceed" | "already-gone" | "skip"> => {
    try {
      assertDriveNotStopped(effectiveStopEpoch);
      if (options?.assertBeforeTrash) {
        await options.assertBeforeTrash("before-dispatch");
      }
      assertDriveNotStopped(effectiveStopEpoch);
      return "proceed";
    } catch (err) {
      await page.keyboard?.press?.("Escape").catch(() => {});
      if (err instanceof DriveTrashSkipSignal) {
        return err.reason === "ALREADY_GONE" ? "already-gone" : "skip";
      }
      throw err;
    }
  };

  const confirmAfterDispatch = async (): Promise<boolean> => {
    try {
      await confirmDriveTrashDialogIfPresent(page, {
        startStopEpoch: effectiveStopEpoch,
        assertBeforeConfirm: options?.assertBeforeTrash
          ? () => options.assertBeforeTrash!("before-confirm")
          : undefined,
      });
      return true;
    } catch (err) {
      if (err instanceof DriveTrashSkipSignal) {
        return err.reason === "ALREADY_GONE";
      }
      throw err;
    }
  };

  assertDriveNotStopped(effectiveStopEpoch);
  let rightClickSucceeded = false;
  try {
    await row.click({ button: "right" });
    rightClickSucceeded = true;
  } catch {
    rightClickSucceeded = false;
  }

  if (rightClickSucceeded) {
    await page.waitForTimeout(350);
    const trashMenuItem = page
      .locator(
        '[role="menuitem"]:has-text("Chuyển vào thùng rác"):visible, [role="menuitem"]:has-text("Đưa vào thùng rác"):visible, [role="menuitem"]:has-text("Move to trash"):visible, [role="menuitem"]:has-text("Move to bin"):visible, [role="menuitem"]:has-text("Xóa"):visible, [role="menuitem"]:has-text("Remove"):visible'
      )
      .first();
    if (await trashMenuItem.isVisible().catch(() => false)) {
      const dispatchGate = await runBeforeDispatchCheck();
      if (dispatchGate === "already-gone") return true;
      if (dispatchGate === "skip") return false;

      try {
        await trashMenuItem.click();
      } catch {
        await page.keyboard?.press?.("Escape").catch(() => {});
        return false;
      }
      const confirmedOk = await confirmAfterDispatch();
      await page.waitForTimeout(550);
      return confirmedOk;
    }
  }

  // Fallback Delete-key path: close any open menu, explicitly click the target row,
  // and verify selection (`aria-selected="true"` when DOM/attribute inspection is available)
  // BEFORE EVER dispatching `page.keyboard.press("Delete")`!
  await page.keyboard?.press?.("Escape").catch(() => {});
  await page.waitForTimeout(150);
  assertDriveNotStopped(effectiveStopEpoch);

  try {
    await row.click();
  } catch {
    // I13/I15: Row selection click failed — NEVER fire global Delete blindly!
    return false;
  }
  await page.waitForTimeout(150);
  assertDriveNotStopped(effectiveStopEpoch);

  if (typeof (row as any).evaluate === "function") {
    const selectionConfirmed = await (row as any)
      .evaluate((el: Element, expectedId: string) => {
        const container = el.closest('[role="row"], [role="gridcell"], [data-target="doc"]');
        const selfOrRowSelected =
          el.getAttribute("aria-selected") === "true" ||
          Boolean(container && container.getAttribute("aria-selected") === "true") ||
          Boolean(el.querySelector('[aria-selected="true"]'));
        if (!selfOrRowSelected) return false;
        const mainEl = document.querySelector('[role="main"]');
        if (mainEl) {
          const allSelectedDocs = mainEl.querySelectorAll(
            '[data-target="doc"][data-id][aria-selected="true"]'
          );
          for (let i = 0; i < allSelectedDocs.length; i++) {
            if (allSelectedDocs[i].getAttribute("data-id") !== expectedId) {
              return false;
            }
          }
        }
        return true;
      }, itemId)
      .catch(() => false);
    if (!selectionConfirmed) {
      return false;
    }
  } else if (typeof (row as any).getAttribute === "function") {
    const ariaSelected = await (row as any).getAttribute("aria-selected").catch(() => null);
    if (ariaSelected !== "true") {
      return false;
    }
  }

  const dispatchGate = await runBeforeDispatchCheck();
  if (dispatchGate === "already-gone") return true;
  if (dispatchGate === "skip") return false;

  await page.keyboard?.press?.("Delete").catch(() => {});
  const confirmedOk = await confirmAfterDispatch();
  await page.waitForTimeout(450);
  return confirmedOk;
}

/**
 * Finds an existing subfolder by name inside `parentFolderId`, or creates it on Google Drive and returns its `folderId`.
 * I12: Prefers a saved valid Drive folder ID (`options.preferredFolderIds`) when verified under `parentFolderId`.
 * If multiple candidate folders exist and cannot be uniquely disambiguated via a saved folder ID, FAILS CLOSED
 * instead of silently picking a folder with more files.
 */
async function findOrCreateDriveSubfolder(
  page: Page,
  parentFolderId: string,
  targetFolderName: string,
  startStopEpoch?: number,
  options?: {
    preferredFolderIds?: string[];
    otherStudentNormalizedNames?: Set<string>;
  }
): Promise<string> {
  assertDriveNotStopped(startStopEpoch);
  await ensureGoogleDriveFolderReadyAndAuthenticated(page, parentFolderId, startStopEpoch);

  const existingItems = await listDriveItemsOnPage(page, parentFolderId);
  const normTarget = normalizeFolderTitle(targetFolderName);
  const preferredSet = new Set(
    (options?.preferredFolderIds || [])
      .map((id) => String(id || "").trim())
      .filter((id) => Boolean(id) && id !== parentFolderId)
  );

  const matchingExisting = existingItems.filter(
    (item) => item.isFolder && normalizeFolderTitle(item.name) === normTarget
  );
  const preferredInMatching = matchingExisting.filter((item) => preferredSet.has(item.id));
  const preferredInParent = existingItems.filter(
    (item) => item.isFolder && preferredSet.has(item.id)
  );

  if (preferredInMatching.length === 1) {
    return preferredInMatching[0].id;
  }
  if (preferredInMatching.length > 1) {
    throw new Error(
      `[Ambiguous Drive Folder] Phát hiện ${preferredInMatching.length} thư mục trùng tên '${targetFolderName}' cùng khớp danh sách link Drive đã lưu (${preferredInMatching
        .map((c) => `${c.name} [${c.id}]`)
        .join(", ")}). Đã dừng để tránh ghi đè hoặc xóa nhầm tệp.`
    );
  }
  if (matchingExisting.length > 1) {
    throw new Error(
      `[Ambiguous Drive Folder] Phát hiện ${matchingExisting.length} thư mục trùng tên '${targetFolderName}' trên Google Drive (${matchingExisting
        .map((c) => `${c.name} [${c.id}]`)
        .join(", ")}) và không thể phân biệt duy nhất qua link Drive đã lưu. Đã dừng để tránh tải đè hoặc xóa nhầm tệp — vui lòng xóa bớt thư mục trùng hoặc gắn đúng link thư mục của học viên.`
    );
  }
  if (matchingExisting.length === 1) {
    if (
      preferredInParent.length > 0 &&
      !preferredInParent.some((p) => p.id === matchingExisting[0].id)
    ) {
      throw new Error(
        `[Ambiguous Drive Folder] Link thư mục Drive đã lưu (${preferredInParent
          .map((p) => `${p.name} [${p.id}]`)
          .join(", ")}) mâu thuẫn với thư mục cùng tên '${matchingExisting[0].name}' [${matchingExisting[0].id}] trong cùng thư mục lớp. Đã dừng để tránh ghi nhầm thư mục.`
      );
    }
    return matchingExisting[0].id;
  }

  // `matchingExisting.length === 0`: accept a unique saved folder directly under `parentFolderId`
  // only if its name does not belong to another student in the class.
  if (preferredInParent.length === 1) {
    const savedCand = preferredInParent[0];
    const savedNormName = normalizeFolderTitle(savedCand.name);
    const collidesWithOtherStudent = Boolean(
      savedNormName && options?.otherStudentNormalizedNames?.has(savedNormName)
    );
    if (!collidesWithOtherStudent) {
      return savedCand.id;
    }
  } else if (preferredInParent.length > 1) {
    throw new Error(
      `[Ambiguous Drive Folder] Có ${preferredInParent.length} thư mục khớp link Drive đã lưu (${preferredInParent
        .map((p) => `${p.name} [${p.id}]`)
        .join(", ")}) cho '${targetFolderName}'. Đã dừng để tránh ghi nhầm thư mục.`
    );
  }

  // Dismiss any leftover modal dialog ("Thư mục mới" / "New folder") before opening "+ Mới"
  const newFolderModalLocator = page
    .locator('[role="dialog"]')
    .filter({ hasText: /Thư mục mới|New folder/i });
  if ((await newFolderModalLocator.count()) > 0) {
    await page.keyboard.press("Escape").catch(() => {});
    await page.waitForTimeout(400);
  }

  // Safely open "+ Mới" / "+ New" -> "Thư mục mới" / "New folder" (or fall back to Shift+F shortcut)
  const newFolderMenuSelector =
    '[role="menuitem"]:has-text("Thư mục mới"):visible, [role="menuitem"]:has-text("New folder"):visible';
  try {
    const { menuItem: newFolderMenuItem } = await openDriveNewMenuAndGetItem(
      page,
      newFolderMenuSelector
    );
    await newFolderMenuItem.click();
  } catch {
    await page.keyboard.press("Escape").catch(() => {});
    await page.waitForTimeout(200);
    await page.keyboard.press("Shift+F");
  }

  const activeNewFolderDialog = page
    .locator('[role="dialog"]')
    .filter({ hasText: /Thư mục mới|New folder/i })
    .last();
  await activeNewFolderDialog.waitFor({ state: "visible", timeout: 10000 });

  const dialogInput = activeNewFolderDialog.locator('input[type="text"]').first();
  await dialogInput.waitFor({ state: "visible", timeout: 8000 });
  await dialogInput.click().catch(() => {});
  await dialogInput.fill(targetFolderName);
  await page.waitForTimeout(250);

  const createBtn = activeNewFolderDialog
    .locator(
      'button:has-text("Tạo"), button:has-text("Create"), button[data-id="EBS5u"]'
    )
    .last();
  if (await createBtn.isVisible().catch(() => false)) {
    await createBtn.click();
  } else {
    await dialogInput.press("Enter");
  }

  // Poll up to 15 seconds strictly for the newly created folder matching `targetFolderName` inside `parentFolderId`
  const pollDeadline = Date.now() + 15_000;
  while (Date.now() < pollDeadline) {
    assertDriveNotStopped(startStopEpoch);
    await page.waitForTimeout(900);
    const afterItems = await listDriveItemsOnPage(page, parentFolderId);
    const createdMatches = afterItems.filter(
      (item) =>
        item.id !== parentFolderId &&
        item.isFolder &&
        normalizeFolderTitle(item.name) === normTarget
    );
    if (createdMatches.length === 1) {
      return createdMatches[0].id;
    }
    if (createdMatches.length > 1) {
      throw new Error(
        `[Ambiguous Drive Folder] Phát hiện ${createdMatches.length} thư mục trùng tên '${targetFolderName}' sau khi tạo mới trên Google Drive. Đã dừng để tránh ghi nhầm thư mục.`
      );
    }
  }

  // Reload once if Google Drive UI didn't refresh DOM data-id immediately
  await page.reload({ waitUntil: "domcontentloaded", timeout: 20000 }).catch(() => {});
  await page.waitForTimeout(2500);
  const reloadedItems = await listDriveItemsOnPage(page, parentFolderId);
  const reloadedMatches = reloadedItems.filter(
    (item) =>
      item.id !== parentFolderId &&
      item.isFolder &&
      normalizeFolderTitle(item.name) === normTarget
  );
  if (reloadedMatches.length === 1) {
    return reloadedMatches[0].id;
  }
  if (reloadedMatches.length > 1) {
    throw new Error(
      `[Ambiguous Drive Folder] Phát hiện ${reloadedMatches.length} thư mục trùng tên '${targetFolderName}' sau khi tải lại trang Google Drive. Đã dừng để tránh ghi nhầm thư mục.`
    );
  }

  throw new Error(
    `Không thể xác nhận thư mục '${targetFolderName}' sau khi tạo trên Google Drive.`
  );
}

/**
 * J02: Resolves or creates a dedicated per-session subfolder (`Buổi 12` / `Buổi 13` / `Buổi 14`)
 * inside `studentDriveFolderId` so each session is physically isolated on Google Drive.
 * When the Drive UI does not expose a `"New folder"` / `"Thư mục mới"` menuitem (e.g., minimal
 * test mocks that only render `File upload` + `Move to trash`), cleanly closes any menu and
 * falls back to `studentDriveFolderId` (where strict session-scoped cleanup still protects
 * other sessions and private items 100%).
 */
async function tryResolveOrCreateSessionSubfolder(
  page: Page,
  studentDriveFolderId: string,
  sessionNumber: SpckSessionNumber,
  startStopEpoch?: number,
  options?: {
    preferredSessionFolderIds?: string[];
    assertLiveDbStillValid?: (stage: string) => Promise<void> | void;
  }
): Promise<{
  targetDriveFolderId: string;
  usedSessionSubfolder: boolean;
  sessionFolderName: string;
}> {
  assertDriveNotStopped(startStopEpoch);
  await ensureGoogleDriveFolderReadyAndAuthenticated(page, studentDriveFolderId, startStopEpoch);

  const existingItems = await listDriveItemsOnPage(page, studentDriveFolderId, true);
  const preferredSet = new Set(
    (options?.preferredSessionFolderIds || [])
      .map((id) => String(id || "").trim())
      .filter((id) => Boolean(id) && id !== studentDriveFolderId)
  );

  const matchingExisting = existingItems.filter(
    (item) => item.isFolder && isSessionSubfolderNameForSlot(item.name, sessionNumber)
  );
  if (matchingExisting.length === 1) {
    return {
      targetDriveFolderId: matchingExisting[0].id,
      usedSessionSubfolder: true,
      sessionFolderName: matchingExisting[0].name,
    };
  }
  if (matchingExisting.length > 1) {
    const preferredMatches = matchingExisting.filter((item) => preferredSet.has(item.id));
    if (preferredMatches.length === 1) {
      return {
        targetDriveFolderId: preferredMatches[0].id,
        usedSessionSubfolder: true,
        sessionFolderName: preferredMatches[0].name,
      };
    }
    throw new Error(
      `[Ambiguous Drive Folder] Phát hiện ${matchingExisting.length} thư mục con trùng tên cho Buổi ${sessionNumber} (${matchingExisting
        .map((c) => `${c.name} [${c.id}]`)
        .join(", ")}). Đã dừng để tránh ghi nhầm buổi.`
    );
  }

  // Probe whether the Drive UI supports creating a new subfolder (`Thư mục mới` / `New folder`).
  const newFolderMenuSelector =
    '[role="menuitem"]:has-text("Thư mục mới"):visible, [role="menuitem"]:has-text("New folder"):visible';
  const fileUploadMenuSelector =
    '[role="menuitem"]:has-text("Tải tệp lên"):visible, [role="menuitem"]:has-text("File upload"):visible';
  const newFolderMenuItem = page.locator(newFolderMenuSelector).first();
  const fileUploadMenuItem = page.locator(fileUploadMenuSelector).first();

  let hasNewFolderMenu = await newFolderMenuItem.isVisible().catch(() => false);
  if (!hasNewFolderMenu) {
    const uploadAlreadyVisible = await fileUploadMenuItem.isVisible().catch(() => false);
    if (uploadAlreadyVisible) {
      // Menu/controls are already exposed without a `New folder` option (e.g. minimal mock)
      return {
        targetDriveFolderId: studentDriveFolderId,
        usedSessionSubfolder: false,
        sessionFolderName: "",
      };
    }

    // Close any stray open menu (e.g. row context menu) before clicking `+ Mới` / `+ New`
    const strayMenu = page.locator('[role="menu"]:visible, [role="menuitem"]:visible').first();
    if (await strayMenu.isVisible().catch(() => false)) {
      await page.keyboard?.press?.("Escape").catch(() => {});
      await page.waitForTimeout(200);
    }

    const newBtn = page
      .locator(
        'button[guidedhelpid="new_menu_button"]:visible, button[aria-label="Mới"]:visible, button[aria-label="New"]:visible, [guidedhelpid="new_menu_button"]:visible'
      )
      .first();
    if (await newBtn.isVisible().catch(() => false)) {
      await newBtn.click({ timeout: 2500 }).catch(() => {});
      await page.waitForTimeout(350);
      hasNewFolderMenu = await newFolderMenuItem.isVisible().catch(() => false);
      if (!hasNewFolderMenu && !(await fileUploadMenuItem.isVisible().catch(() => false))) {
        await newFolderMenuItem.waitFor({ state: "visible", timeout: 1000 }).catch(() => {});
        hasNewFolderMenu = await newFolderMenuItem.isVisible().catch(() => false);
      }
    }

    if (!hasNewFolderMenu) {
      await page.keyboard?.press?.("Escape").catch(() => {});
      await page.waitForTimeout(150);
      return {
        targetDriveFolderId: studentDriveFolderId,
        usedSessionSubfolder: false,
        sessionFolderName: "",
      };
    }
  }

  // Drive UI supports creating a subfolder -> create `Buổi <sessionNumber>` cleanly!
  const targetSessionFolderName = `Buổi ${sessionNumber}`;
  const normTarget = normalizeFolderTitle(targetSessionFolderName);
  assertDriveNotStopped(startStopEpoch);
  await options?.assertLiveDbStillValid?.("create-session-folder");

  await newFolderMenuItem.click();
  const activeNewFolderDialog = page
    .locator('[role="dialog"]')
    .filter({ hasText: /Thư mục mới|New folder/i })
    .last();
  await activeNewFolderDialog.waitFor({ state: "visible", timeout: 8000 });

  const dialogInput = activeNewFolderDialog.locator('input[type="text"]').first();
  await dialogInput.waitFor({ state: "visible", timeout: 8000 });
  await dialogInput.click().catch(() => {});
  await dialogInput.fill(targetSessionFolderName);
  await page.waitForTimeout(200);

  assertDriveNotStopped(startStopEpoch);
  await options?.assertLiveDbStillValid?.("create-session-folder-submit");

  const createBtn = activeNewFolderDialog
    .locator('button:has-text("Tạo"), button:has-text("Create"), button[data-id="EBS5u"]')
    .last();
  if (await createBtn.isVisible().catch(() => false)) {
    await createBtn.click();
  } else {
    await dialogInput.press("Enter");
  }

  const pollDeadline = Date.now() + 15_000;
  while (Date.now() < pollDeadline) {
    assertDriveNotStopped(startStopEpoch);
    await page.waitForTimeout(800);
    const afterItems = await listDriveItemsResilient(page, studentDriveFolderId, startStopEpoch);
    const createdMatches = afterItems.filter(
      (item) =>
        item.id !== studentDriveFolderId &&
        item.isFolder &&
        (isSessionSubfolderNameForSlot(item.name, sessionNumber) ||
          normalizeFolderTitle(item.name) === normTarget)
    );
    if (createdMatches.length === 1) {
      return {
        targetDriveFolderId: createdMatches[0].id,
        usedSessionSubfolder: true,
        sessionFolderName: createdMatches[0].name,
      };
    }
    if (createdMatches.length > 1) {
      throw new Error(
        `[Ambiguous Drive Folder] Phát hiện ${createdMatches.length} thư mục '${targetSessionFolderName}' sau khi tạo mới trên Google Drive. Đã dừng để tránh ghi nhầm buổi.`
      );
    }
  }

  await page.reload({ waitUntil: "domcontentloaded", timeout: 20000 }).catch(() => {});
  await page.waitForTimeout(1500);
  const reloadedItems = await listDriveItemsResilient(page, studentDriveFolderId, startStopEpoch);
  const reloadedMatches = reloadedItems.filter(
    (item) =>
      item.id !== studentDriveFolderId &&
      item.isFolder &&
      (isSessionSubfolderNameForSlot(item.name, sessionNumber) ||
        normalizeFolderTitle(item.name) === normTarget)
  );
  if (reloadedMatches.length === 1) {
    return {
      targetDriveFolderId: reloadedMatches[0].id,
      usedSessionSubfolder: true,
      sessionFolderName: reloadedMatches[0].name,
    };
  }

  throw new Error(
    `Không thể xác nhận thư mục buổi '${targetSessionFolderName}' sau khi tạo trên Google Drive.`
  );
}

const DRIVE_UPLOAD_ERROR_SELECTOR =
  '[aria-label*="Tải lên không thành công"]:visible, [aria-label*="Upload failed"]:visible, [role="alert"]:has-text("Tải lên không thành công"):visible, [role="alert"]:has-text("Upload failed"):visible';

const DRIVE_UPLOAD_PROGRESS_SELECTOR =
  '[role="progressbar"]:visible, [aria-label*="Đang tải lên"]:visible, [aria-label*="Uploading"]:visible';

const DRIVE_ACTIVE_DIALOG_SELECTOR = '[role="dialog"]:visible';

const DRIVE_INDICATOR_REGEX_SOURCES = {
  // Active upload state: exclude filename extensions like `uploading.py` via negative lookahead
  activeUpload:
    "(?:đang tải(?:\\s+\\d+\\s*(?:mục|tệp|thư mục|lần)?)?\\s+lên|đang tải lên|đang bắt đầu(?:\\s+tải)?|đang chuẩn bị(?:\\s+tải)?|đang xử lý|đang hoàn tất(?:\\s+quá trình)?|starting upload|preparing upload|finishing upload|(?:^|[\\s:])uploading(?!\\.[a-z0-9]{1,8}\\b)(?:\\s+\\d+|\\s+item|\\s+file|\\.\\.\\.|\\s*$)|còn\\s+\\d+\\s*(?:giây|phút|giờ)|còn chưa đầy|seconds?\\s+left|minutes?\\s+left|hours?\\s+left|less than a minute)",
  completedUpload:
    "(?:đã hoàn tất.*tải lên|hoàn tất.*tải lên|tải lên hoàn tất|tải lên xong|đã tải xong|đã tải(?:\\s+\\d+\\s*(?:mục|tệp|thư mục|lần)?)?\\s+lên|đã tải lên(?:\\s+\\d+|\\s+xong)?|\\b\\d+\\s*(?:mục|tệp|thư mục|lần)\\s+đã\\s+(?:được\\s+)?tải\\s+lên|uploads?\\s+complete|upload\\s+complete|upload\\s+finished|uploaded\\s+\\d+|\\b\\d+\\s+(?:items?|files?|uploads?)\\s+(?:uploaded|complete))",
  failedUpload: "(?:tải lên không thành công|upload failed)",
  cancelButton:
    "(?:hủy tải|huỷ tải|hủy tất cả|huỷ tất cả|cancel upload|cancel all|^(?:hủy|huỷ|cancel)$)",
  duplicateOption:
    "(?:tùy chọn tải lên|upload options|thay thế tệp|replace existing|update existing|cập nhật tệp|giữ cả hai|keep both|keep separate|giữ tất cả)",
  storageQuota:
    "(?:bộ nhớ|storage|get more storage|mua thêm bộ nhớ|đã sử dụng\\s+[\\d.,]+\\s*(?:bytes?|b|kb|mb|gb|tb)|trong tổng số\\s+[\\d.,]+\\s*(?:bytes?|b|kb|mb|gb|tb)|[\\d.,]+\\s*(?:bytes?|b|kb|mb|gb|tb)\\s+(?:đã dùng|đã sử dụng|used)|\\bof\\s+[\\d.,]+\\s*(?:bytes?|b|kb|mb|gb|tb)\\s*used\\b|\\bof\\s+\\d+(?:[.,]\\d+)?\\s*(?:gb|tb|mb)\\b)",
  promoCallout:
    "(?:đã hiểu|got it|không phải bây giờ|not now|để sau|maybe later|bỏ qua|dismiss|tìm hiểu thêm|learn more|dùng thử gemini|try gemini|ask gemini|hỏi gemini|chế độ ngoại tuyến|offline|bật thông báo|desktop notifications|drive cho máy tính|drive for desktop|có gì mới|what's new)",
  modalActionGuard:
    "(?:tải lên|upload|thay thế|replace|giữ cả hai|keep both|thư mục mới|new folder|đổi tên|rename|thùng rác|trash)",
};

/**
 * Checks whether ANY visible element matches `selector` (which already filters by `:visible`),
 * safely handling 0, 1, or multiple simultaneous elements without Playwright strict-mode errors.
 * Fails closed (`inspectionFailed: true`) if locator inspection throws for any reason.
 */
async function hasAnyVisibleDriveElement(
  page: Page,
  selector: string
): Promise<{ visible: boolean; inspectionFailed: boolean }> {
  try {
    const rawLoc = page.locator(selector);
    const firstLoc = typeof rawLoc.first === "function" ? rawLoc.first() : rawLoc;
    const visible = Boolean(await firstLoc.isVisible());
    return { visible, inspectionFailed: false };
  } catch {
    return { visible: false, inspectionFailed: true };
  }
}

/**
 * Filters `[role="progressbar"]` candidates in real Chromium DOM so Google Drive's persistent
 * left-sidebar Storage quota bar, opacity:0/aria-hidden loaders, 100% completed bars, and bars
 * inside completed bottom-right upload trays do not cause false 45s upload timeouts.
 * Falls back to `true` (fail-closed) if `evaluateAll` is unavailable on lightweight unit-test mocks
 * or throws at runtime.
 */
async function hasActiveDriveUploadProgress(page: Page): Promise<boolean> {
  const loc = page.locator(DRIVE_UPLOAD_PROGRESS_SELECTOR);
  if (typeof (loc as any).evaluateAll !== "function") {
    return true;
  }
  try {
    const active = await (loc as any).evaluateAll(
      (els: Element[], rxSrc: typeof DRIVE_INDICATOR_REGEX_SOURCES) => {
        const activeRe = new RegExp(rxSrc.activeUpload, "i");
        const completedRe = new RegExp(rxSrc.completedUpload, "i");
        const cancelRe = new RegExp(rxSrc.cancelButton, "i");
        const quotaRe = new RegExp(rxSrc.storageQuota, "i");

        for (let i = 0; i < els.length; i++) {
          const el = els[i] as HTMLElement | null;
          if (!el || !el.isConnected) continue;

          const rect = el.getBoundingClientRect();
          if (rect.width < 2 || rect.height < 2) continue;

          let hiddenOrZeroOpacity = false;
          let walk: HTMLElement | null = el;
          while (walk && walk !== document.body) {
            if (
              walk.hasAttribute("hidden") ||
              walk.getAttribute("aria-hidden") === "true"
            ) {
              hiddenOrZeroOpacity = true;
              break;
            }
            const cs = window.getComputedStyle(walk);
            if (
              cs.display === "none" ||
              cs.visibility === "hidden" ||
              parseFloat(cs.opacity || "1") === 0
            ) {
              hiddenOrZeroOpacity = true;
              break;
            }
            walk = walk.parentElement;
          }
          if (hiddenOrZeroOpacity) continue;

          if (
            el.closest(
              'nav, [role="navigation"], [role="complementary"], [data-target="sidebar"], aside, header, [guidedhelpid*="storage" i], a[href*="quota"], a[href*="storage"], [aria-label*="Bộ nhớ" i], [aria-label*="Storage" i]'
            )
          ) {
            continue;
          }

          const elLabel = (el.getAttribute("aria-label") || "").trim();
          if (el.closest('[role="main"] [data-id]')) {
            continue;
          }
          if ((el.getAttribute("role") || "").toLowerCase() !== "progressbar") {
            if (!activeRe.test(elLabel) || completedRe.test(elLabel)) {
              continue;
            }
          }
          const insideDialog = el.closest('[role="dialog"]') as HTMLElement | null;

          if (!insideDialog) {
            let isSidebarQuotaBar = quotaRe.test(elLabel);
            let qWalk: HTMLElement | null = el.parentElement;
            let depth = 0;
            while (
              qWalk &&
              qWalk !== document.body &&
              !isSidebarQuotaBar &&
              depth < 10
            ) {
              const qRole = (qWalk.getAttribute("role") || "").toLowerCase();
              if (qRole === "main" || qRole === "dialog") break;
              const qAria = qWalk.getAttribute("aria-label") || "";
              const qText = (qWalk.innerText || "").trim();
              const qCombined = (qAria + " " + qText).replace(/\s+/g, " ").trim();
              if (qCombined.length > 0 && qCombined.length < 800 && quotaRe.test(qCombined)) {
                isSidebarQuotaBar = true;
                break;
              }
              qWalk = qWalk.parentElement;
              depth += 1;
            }
            if (isSidebarQuotaBar) continue;
          }

          const rawNow = el.getAttribute("aria-valuenow");
          const rawMax = el.getAttribute("aria-valuemax");
          if (rawNow !== null && rawNow !== "" && rawMax !== null && rawMax !== "") {
            const nowNum = Number(rawNow);
            const maxNum = Number(rawMax);
            if (Number.isFinite(nowNum) && Number.isFinite(maxNum) && maxNum > 0 && nowNum >= maxNum) {
              continue;
            }
          }

          if (insideDialog) {
            const dlgText = (
              (insideDialog.getAttribute("aria-label") || "") +
              " " +
              (insideDialog.innerText || insideDialog.textContent || "")
            )
              .replace(/\s+/g, " ")
              .trim();

            let dlgHasCancel = false;
            const btns = insideDialog.querySelectorAll('button, [role="button"]');
            for (let b = 0; b < btns.length; b++) {
              const btn = btns[b] as HTMLElement;
              const br = btn.getBoundingClientRect();
              if (br.width < 2 || br.height < 2) continue;
              const bcs = window.getComputedStyle(btn);
              if (
                bcs.display === "none" ||
                bcs.visibility === "hidden" ||
                parseFloat(bcs.opacity || "1") === 0
              ) {
                continue;
              }
              const bLabel = (
                (btn.getAttribute("aria-label") || "") +
                " " +
                (btn.getAttribute("title") || "") +
                " " +
                (btn.innerText || btn.textContent || "")
              )
                .replace(/\s+/g, " ")
                .trim();
              if (bLabel && cancelRe.test(bLabel)) {
                dlgHasCancel = true;
                break;
              }
            }

            if (completedRe.test(dlgText) && !activeRe.test(dlgText) && !dlgHasCancel) {
              continue;
            }
          }

          return true;
        }

        return false;
      },
      DRIVE_INDICATOR_REGEX_SOURCES
    );
    return Boolean(active);
  } catch {
    return true;
  }
}

/**
 * Classifies visible `[role="dialog"]` elements in real Chromium DOM so finished bottom-right
 * upload trays ("Đã hoàn tất 1 lần tải lên" / "1 upload complete") and non-modal promo callouts
 * do not stall uploads, while overwrite/duplicate dialogs and active upload trays remain blocking.
 * Falls back to `true` (fail-closed) for mock locators or evaluation errors.
 */
async function hasBlockingDriveDialog(page: Page): Promise<boolean> {
  const loc = page.locator(DRIVE_ACTIVE_DIALOG_SELECTOR);
  if (typeof (loc as any).evaluateAll !== "function") {
    return true;
  }
  try {
    const blocking = await (loc as any).evaluateAll(
      (dialogs: Element[], rxSrc: typeof DRIVE_INDICATOR_REGEX_SOURCES) => {
        const dupRe = new RegExp(rxSrc.duplicateOption, "i");
        const failedRe = new RegExp(rxSrc.failedUpload, "i");
        const activeRe = new RegExp(rxSrc.activeUpload, "i");
        const completedRe = new RegExp(rxSrc.completedUpload, "i");
        const cancelRe = new RegExp(rxSrc.cancelButton, "i");
        const promoRe = new RegExp(rxSrc.promoCallout, "i");
        const actionGuardRe = new RegExp(rxSrc.modalActionGuard, "i");

        for (let i = 0; i < dialogs.length; i++) {
          const dlg = dialogs[i] as HTMLElement | null;
          if (!dlg || !dlg.isConnected) continue;

          const rect = dlg.getBoundingClientRect();
          if (rect.width < 4 || rect.height < 4) continue;

          let hiddenOrZeroOpacity = false;
          let walk: HTMLElement | null = dlg;
          while (walk && walk !== document.body) {
            if (
              walk.hasAttribute("hidden") ||
              walk.getAttribute("aria-hidden") === "true"
            ) {
              hiddenOrZeroOpacity = true;
              break;
            }
            const cs = window.getComputedStyle(walk);
            if (
              cs.display === "none" ||
              cs.visibility === "hidden" ||
              parseFloat(cs.opacity || "1") === 0
            ) {
              hiddenOrZeroOpacity = true;
              break;
            }
            walk = walk.parentElement;
          }
          if (hiddenOrZeroOpacity) continue;

          const combined = (
            (dlg.getAttribute("aria-label") || "") +
            " " +
            (dlg.getAttribute("data-tooltip") || "") +
            " " +
            (dlg.innerText || dlg.textContent || "")
          )
            .replace(/\s+/g, " ")
            .trim();

          // Priority 1: Duplicate/overwrite resolution dialog or failure tray must always block completion
          if (dupRe.test(combined) || failedRe.test(combined)) {
            return true;
          }

          // Priority 2: Upload manager tray in bottom-right corner
          const hasActiveText = activeRe.test(combined);
          const isCompletedTrayText = completedRe.test(combined);

          let hasCancelBtn = false;
          const btns = dlg.querySelectorAll('button, [role="button"]');
          for (let b = 0; b < btns.length; b++) {
            const btn = btns[b] as HTMLElement;
            const br = btn.getBoundingClientRect();
            if (br.width < 2 || br.height < 2) continue;
            const bcs = window.getComputedStyle(btn);
            if (
              bcs.display === "none" ||
              bcs.visibility === "hidden" ||
              parseFloat(bcs.opacity || "1") === 0
            ) {
              continue;
            }
            const bLabel = (
              (btn.getAttribute("aria-label") || "") +
              " " +
              (btn.getAttribute("title") || "") +
              " " +
              (btn.innerText || btn.textContent || "")
            )
              .replace(/\s+/g, " ")
              .trim();
            if (bLabel && cancelRe.test(bLabel)) {
              hasCancelBtn = true;
              break;
            }
          }

          let hasUnfinishedBar = false;
          const bars = dlg.querySelectorAll('[role="progressbar"]');
          for (let p = 0; p < bars.length; p++) {
            const bar = bars[p] as HTMLElement;
            const pr = bar.getBoundingClientRect();
            if (pr.width < 2 || pr.height < 2) continue;
            const pcs = window.getComputedStyle(bar);
            if (
              pcs.display === "none" ||
              pcs.visibility === "hidden" ||
              parseFloat(pcs.opacity || "1") === 0
            ) {
              continue;
            }
            const rawNow = bar.getAttribute("aria-valuenow");
            const rawMax = bar.getAttribute("aria-valuemax");
            const isComplete100 =
              rawNow !== null &&
              rawNow !== "" &&
              rawMax !== null &&
              rawMax !== "" &&
              Number.isFinite(Number(rawNow)) &&
              Number.isFinite(Number(rawMax)) &&
              Number(rawMax) > 0 &&
              Number(rawNow) >= Number(rawMax);
            if (!isComplete100 && !isCompletedTrayText) {
              hasUnfinishedBar = true;
              break;
            }
          }

          if (hasActiveText || hasCancelBtn || hasUnfinishedBar) {
            return true;
          }
          if (isCompletedTrayText) {
            continue;
          }

          // Priority 3: Skip non-modal Drive feature tips / promo callouts / non-upload side panels
          const isModal = dlg.getAttribute("aria-modal") === "true";
          const hasGuidedHelp =
            dlg.hasAttribute("guidedhelpid") || dlg.querySelector("[guidedhelpid]") !== null;
          if (
            !isModal &&
            (hasGuidedHelp || !actionGuardRe.test(combined) || promoRe.test(combined))
          ) {
            continue;
          }

          // Fail-closed for any modal or upload/action-related visible dialog
          return true;
        }

        return false;
      },
      DRIVE_INDICATOR_REGEX_SOURCES
    );
    return Boolean(blocking);
  } catch {
    return true;
  }
}

/**
 * Clicks the close ("Đóng" / "Close") button on any idle bottom-right Google Drive upload tray
 * so it neither obscures lower file rows nor leaves stale failure trays from an earlier student.
 */
export async function dismissIdleDriveUploadTray(
  page: Page,
  includeFailedIdleTray = false
): Promise<void> {
  try {
    const loc = page.locator(DRIVE_ACTIVE_DIALOG_SELECTOR);
    if (typeof (loc as any).evaluateAll !== "function") {
      return;
    }
    const clickedCount = await (loc as any).evaluateAll(
      (
        dialogs: Element[],
        arg: { rx: typeof DRIVE_INDICATOR_REGEX_SOURCES; includeFailed: boolean }
      ) => {
        const dupRe = new RegExp(arg.rx.duplicateOption, "i");
        const activeRe = new RegExp(arg.rx.activeUpload, "i");
        const completedRe = new RegExp(arg.rx.completedUpload, "i");
        const failedRe = new RegExp(arg.rx.failedUpload, "i");
        const cancelRe = new RegExp(arg.rx.cancelButton, "i");
        const closeRe = /(?:đóng|close|dismiss)/i;
        const nonCloseRe = /(?:thu gọn|minimize|mở rộng|expand|chi tiết|details|hủy|huỷ|cancel)/i;
        let closed = 0;

        for (let i = 0; i < dialogs.length; i++) {
          const dlg = dialogs[i] as HTMLElement | null;
          if (!dlg || !dlg.isConnected) continue;
          if (dlg.getAttribute("aria-modal") === "true") continue;

          const dlgRect = dlg.getBoundingClientRect();
          if (dlgRect.width < 4 || dlgRect.height < 4) continue;

          const combined = (
            (dlg.getAttribute("aria-label") || "") +
            " " +
            (dlg.innerText || dlg.textContent || "")
          )
            .replace(/\s+/g, " ")
            .trim();

          if (!combined || dupRe.test(combined) || activeRe.test(combined)) continue;

          let hasCancelBtn = false;
          const allBtns = dlg.querySelectorAll('button, [role="button"]');
          for (let b = 0; b < allBtns.length; b++) {
            const btn = allBtns[b] as HTMLElement;
            const bLabel = (
              (btn.getAttribute("aria-label") || "") +
              " " +
              (btn.getAttribute("title") || "") +
              " " +
              (btn.getAttribute("data-tooltip") || "") +
              " " +
              (btn.innerText || btn.textContent || "")
            )
              .replace(/\s+/g, " ")
              .trim();
            if (bLabel && cancelRe.test(bLabel)) {
              hasCancelBtn = true;
              break;
            }
          }
          if (hasCancelBtn) continue;

          const matchesIdleTray =
            completedRe.test(combined) || (arg.includeFailed && failedRe.test(combined));
          if (!matchesIdleTray) continue;

          for (let c = 0; c < allBtns.length; c++) {
            const closeBtn = allBtns[c] as HTMLElement;
            const labelledByIds = (closeBtn.getAttribute("aria-labelledby") || "")
              .split(/\s+/)
              .filter(Boolean);
            let labelledByText = "";
            for (let l = 0; l < labelledByIds.length; l++) {
              const refEl = document.getElementById(labelledByIds[l]);
              if (refEl) {
                labelledByText += " " + (refEl.textContent || "");
              }
            }
            const closeAttrLabel = (
              (closeBtn.getAttribute("aria-label") || "") +
              " " +
              (closeBtn.getAttribute("title") || "") +
              " " +
              (closeBtn.getAttribute("data-tooltip") || "") +
              labelledByText
            )
              .replace(/\s+/g, " ")
              .trim();
            if (
              !closeAttrLabel ||
              nonCloseRe.test(closeAttrLabel) ||
              !closeRe.test(closeAttrLabel)
            ) {
              continue;
            }
            const cr = closeBtn.getBoundingClientRect();
            const ccs = window.getComputedStyle(closeBtn);
            if (
              cr.width >= 2 &&
              cr.height >= 2 &&
              ccs.display !== "none" &&
              ccs.visibility !== "hidden" &&
              parseFloat(ccs.opacity || "1") > 0
            ) {
              closeBtn.click();
              closed += 1;
              break;
            }
          }
        }
        return closed;
      },
      { rx: DRIVE_INDICATOR_REGEX_SOURCES, includeFailed: includeFailedIdleTray }
    );
    if (Number(clickedCount) > 0) {
      await page.waitForTimeout(250).catch(() => {});
    }
  } catch {
    // Non-fatal tray dismissal
  }
}

export async function inspectDriveUploadIndicators(
  page: Page
): Promise<{ hasError: boolean; isBusy: boolean }> {
  const errState = await hasAnyVisibleDriveElement(page, DRIVE_UPLOAD_ERROR_SELECTOR);
  if (errState.visible) {
    return { hasError: true, isBusy: false };
  }
  const progressState = await hasAnyVisibleDriveElement(page, DRIVE_UPLOAD_PROGRESS_SELECTOR);
  const dialogState = await hasAnyVisibleDriveElement(page, DRIVE_ACTIVE_DIALOG_SELECTOR);
  const hasRealProgress =
    progressState.visible && !progressState.inspectionFailed
      ? await hasActiveDriveUploadProgress(page)
      : false;
  const hasRealDialog =
    dialogState.visible && !dialogState.inspectionFailed
      ? await hasBlockingDriveDialog(page)
      : false;
  const isBusy =
    errState.inspectionFailed ||
    progressState.inspectionFailed ||
    dialogState.inspectionFailed ||
    hasRealProgress ||
    hasRealDialog;
  return { hasError: false, isBusy };
}

function stripDriveDuplicateSuffix(fileNameLower: string): string {
  return fileNameLower.replace(/\s+\(\d+\)(\.[a-z0-9_-]+)?$/i, "$1");
}

/**
 * Uploads local files into an open Google Drive student folder via "+ Mới" -> "Tải tệp lên".
 * Safety invariant (v3.4.1):
 *   1. NEVER moves any pre-existing file to trash BEFORE new files are uploaded and verified.
 *   2. Pre-existing files (`preExistingFileIds`) are recorded up-front and NEVER mistaken for newly
 *      uploaded files unless either a distinct new Drive item ID appears (`!preExistingFileIds.has(id)`)
 *      or Google Drive's duplicate-replacement dialog was explicitly confirmed and finished uploading.
 *   3. Stale files are trashed ONLY after the upload succeeds (or deferred until the entire directory tree succeeds).
 */
async function renameDriveItemIfNeeded(
  page: Page,
  itemId: string,
  targetCleanName: string
): Promise<void> {
  await scrollDriveItemIntoDom(page, itemId);
  const row = page
    .locator(`[role="main"] [data-target="doc"][data-id="${itemId}"]`)
    .first();
  if (typeof (row as any).scrollIntoViewIfNeeded === "function") {
    await row.scrollIntoViewIfNeeded().catch(() => {});
  }
  if (!(await row.isVisible().catch(() => false))) return;

  await row.click({ button: "right" }).catch(() => {});
  await page.waitForTimeout(350);
  const renameMenuItem = page
    .locator(
      '[role="menuitem"]:has-text("Đổi tên"):visible, [role="menuitem"]:has-text("Rename"):visible'
    )
    .first();
  if (!(await renameMenuItem.isVisible().catch(() => false))) {
    await page.keyboard.press("Escape").catch(() => {});
    return;
  }
  await renameMenuItem.click().catch(() => {});
  await page.waitForTimeout(350);
  const renameInput = page
    .locator('[role="dialog"] input[type="text"]:visible, [role="dialog"] input:visible')
    .first();
  if (!(await renameInput.isVisible().catch(() => false))) {
    await page.keyboard.press("Escape").catch(() => {});
    return;
  }
  await renameInput.fill(targetCleanName);
  await page.waitForTimeout(150);
  const okBtn = page
    .locator(
      '[role="dialog"] button:has-text("OK"):visible, [role="dialog"] button:has-text("Lưu"):visible, [role="dialog"] button:has-text("Save"):visible'
    )
    .last();
  if (await okBtn.isVisible().catch(() => false)) {
    await okBtn.click().catch(() => {});
  } else {
    await renameInput.press("Enter").catch(() => {});
  }
  await page.waitForTimeout(700);
}

/**
 * Computes Google Drive upload confirmation timeout scaled by BOTH file count
 * and total file size (~2.5s per MB), keeping small files at 45s while allowing
 * heavy 70–150 MB `.zip` bundles up to 7 minutes to finish uploading cleanly.
 */
export function computeDriveUploadTimeoutMs(localFilePaths: string[]): number {
  let totalBytes = 0;
  for (const filePath of localFilePaths) {
    try {
      const st = fs.statSync(filePath);
      if (st.isFile() && Number.isFinite(st.size) && st.size > 0) {
        totalBytes += st.size;
      }
    } catch {
      // Ignore stat errors and rely on minimum baseline timeout
    }
  }
  const totalMb = totalBytes / (1024 * 1024);
  const sizeBonusMs = Math.ceil(totalMb * 2_500);
  return Math.min(
    420_000,
    Math.max(45_000, 30_000 + localFilePaths.length * 2_000 + sizeBonusMs)
  );
}

export async function uploadFilesIntoDriveFolder(
  page: Page,
  studentDriveFolderId: string,
  localFilePaths: string[],
  replaceAllStaleFiles = true,
  deferredCleanupOut?: Array<{ folderId: string; itemIds: string[] }>,
  deferredRenameOut?: Array<{
    folderId: string;
    items: Array<{ id: string; cleanName: string }>;
  }>,
  options?: {
    avoidInPlaceReplace?: boolean;
    startStopEpoch?: number;
    uploadedNewItemsOut?: Array<{ id: string; name: string }>;
    ambiguousUploadedNamesOut?: Array<{
      expectedKey: string;
      expectedDisplayName: string;
      candidateIds: string[];
    }>;
    assertLiveDbStillValid?: (stage: string) => Promise<void> | void;
    onWarnLog?: (message: string) => void;
    shouldTrashPreExistingFile?: (item: { id: string; name: string; isFolder: boolean }) => boolean;
  }
): Promise<number> {
  if (localFilePaths.length === 0 && !replaceAllStaleFiles) return 0;
  const startStopEpoch = options?.startStopEpoch ?? getCurrentDriveStopEpoch();
  assertDriveNotStopped(startStopEpoch);

  await ensureGoogleDriveFolderReadyAndAuthenticated(page, studentDriveFolderId, startStopEpoch);
  const existingItems = await listDriveItemsOnPage(page, studentDriveFolderId);
  const preExistingFiles = existingItems.filter((item) => !item.isFolder);
  const preExistingFileIds = new Set(preExistingFiles.map((item) => item.id));
  const preExistingNamesLower = new Set(
    preExistingFiles.map((item) => item.name.toLowerCase())
  );

  const targetLowerNames = new Set(
    localFilePaths.map((p) => path.basename(p).toLowerCase())
  );

  if (localFilePaths.length === 0) {
    const staleIdsWhenEmpty = replaceAllStaleFiles
      ? preExistingFiles
          .filter((item) =>
            options?.shouldTrashPreExistingFile ? options.shouldTrashPreExistingFile(item) : true
          )
          .map((item) => item.id)
      : [];
    if (staleIdsWhenEmpty.length > 0) {
      if (deferredCleanupOut) {
        deferredCleanupOut.push({
          folderId: studentDriveFolderId,
          itemIds: staleIdsWhenEmpty,
        });
      } else {
        for (const oldId of staleIdsWhenEmpty) {
          await moveDriveItemToTrash(page, oldId, startStopEpoch);
        }
        await page.keyboard.press("Escape").catch(() => {});
        await page.waitForTimeout(300);
      }
    }
    return 0;
  }

  assertDriveNotStopped(startStopEpoch);
  await options?.assertLiveDbStillValid?.("pre-filechooser");
  await dismissIdleDriveUploadTray(page, true);

  const fileUploadMenuSelector =
    '[role="menuitem"]:has-text("Tải tệp lên"):visible, [role="menuitem"]:has-text("File upload"):visible';
  const { menuItem: fileUploadMenuItem } = await openDriveNewMenuAndGetItem(
    page,
    fileUploadMenuSelector
  );

  assertDriveNotStopped(startStopEpoch);
  await options?.assertLiveDbStillValid?.("before-filechooser");
  const [fileChooser] = await Promise.all([
    page.waitForEvent("filechooser", { timeout: 12000 }),
    fileUploadMenuItem.click(),
  ]);
  // I23: Re-check stop state IMMEDIATELY before `fileChooser.setFiles` so a stop/resume
  // triggered while opening the file chooser aborts cleanly with 0 uploaded files!
  assertDriveNotStopped(startStopEpoch);
  await options?.assertLiveDbStillValid?.("before-setfiles");
  await fileChooser.setFiles(localFilePaths);

  // Wait for all uploaded files to appear AND finish uploading (no active progressbar/dialog/error)
  // before ever moving obsolete/duplicate items to Trash.
  const expectedBaseNames = localFilePaths.map((p) => path.basename(p).toLowerCase());
  const exactExpectedByLower = new Map<string, string>(
    localFilePaths.map((p) => [path.basename(p).toLowerCase(), path.basename(p)])
  );
  const uploadTimeoutMs = computeDriveUploadTimeoutMs(localFilePaths);
  const uploadDeadline = Date.now() + uploadTimeoutMs;
  const maxPollIterations = Math.max(40, Math.ceil(uploadTimeoutMs / 1000) + 10);
  let pollIterations = 0;
  let verifiedAllPresent = false;
  let sawIncompleteUploadProgress = false;
  let confirmedInPlaceReplace = false;
  let sawKeepBothFallbackModal = false;
  let latestItemsAfterUpload = existingItems;

  const avoidInPlaceReplace = Boolean(options?.avoidInPlaceReplace);

  while (Date.now() < uploadDeadline && pollIterations < maxPollIterations) {
    pollIterations += 1;
    assertDriveNotStopped(startStopEpoch);
    await page.waitForTimeout(1200);

    // In atomic `zip_bundle` mode (`avoidInPlaceReplace: true`), NEVER overwrite an existing Drive file
    // in place before the entire upload batch has completed and verified.
    const replaceExistingOption = page
      .locator(
        '[role="dialog"] [role="radio"]:has-text("Thay thế tệp hiện có"):visible, [role="dialog"] [role="radio"]:has-text("Thay thế tệp đã có"):visible, [role="dialog"] [role="radio"]:has-text("Cập nhật tệp hiện có"):visible, [role="dialog"] [role="radio"]:has-text("Replace existing"):visible, [role="dialog"] [role="radio"]:has-text("Update existing"):visible, [role="dialog"] label:has-text("Thay thế tệp hiện có"):visible, [role="dialog"] label:has-text("Thay thế tệp đã có"):visible, [role="dialog"] label:has-text("Cập nhật tệp hiện có"):visible, [role="dialog"] label:has-text("Replace existing"):visible, [role="dialog"] label:has-text("Update existing"):visible, [role="dialog"] button:has-text("Thay thế tệp hiện có"):visible, [role="dialog"] button:has-text("Thay thế tệp đã có"):visible, [role="dialog"] button:has-text("Replace existing"):visible'
      )
      .first();
    const sawReplaceOption = avoidInPlaceReplace
      ? false
      : await replaceExistingOption.isVisible().catch(() => false);
    if (sawReplaceOption) {
      await replaceExistingOption.click().catch(() => {});
      confirmedInPlaceReplace = true;
      await page.waitForTimeout(200);
      const replaceConfirmBtn = page
        .locator(
          '[role="dialog"] button:has-text("Tải lên"):visible, [role="dialog"] button:has-text("Tiếp tục"):visible, [role="dialog"] button:has-text("Thay thế"):visible, [role="dialog"] button:has-text("Cập nhật"):visible, [role="dialog"] button:has-text("Upload"):visible, [role="dialog"] button:has-text("Continue"):visible, [role="dialog"] button:has-text("Replace"):visible, [role="dialog"] button:has-text("Update"):visible, [role="dialog"] button:has-text("OK"):visible, [role="dialog"] button[data-id="EBS5u"]:visible'
        )
        .last();
      if (await replaceConfirmBtn.isVisible().catch(() => false)) {
        await replaceConfirmBtn.click().catch(() => {});
        await page.waitForTimeout(600);
      }
    } else {
      const keepBothRadio = page
        .locator(
          '[role="dialog"] [role="radio"]:has-text("Giữ cả hai"):visible, [role="dialog"] [role="radio"]:has-text("Keep both"):visible, [role="dialog"] [role="radio"]:has-text("Giữ tất cả"):visible, [role="dialog"] [role="radio"]:has-text("Keep separate"):visible, [role="dialog"] label:has-text("Giữ cả hai"):visible, [role="dialog"] label:has-text("Keep both"):visible'
        )
        .first();
      if (await keepBothRadio.isVisible().catch(() => false)) {
        sawKeepBothFallbackModal = true;
        await keepBothRadio.click().catch(() => {});
        await page.waitForTimeout(200);
        const keepBothConfirmBtn = page
          .locator(
            '[role="dialog"] button:has-text("Tải lên"):visible, [role="dialog"] button:has-text("Tiếp tục"):visible, [role="dialog"] button:has-text("Upload"):visible, [role="dialog"] button:has-text("Continue"):visible, [role="dialog"] button:has-text("OK"):visible, [role="dialog"] button[data-id="EBS5u"]:visible'
          )
          .last();
        if (await keepBothConfirmBtn.isVisible().catch(() => false)) {
          await keepBothConfirmBtn.click().catch(() => {});
          await page.waitForTimeout(600);
        }
      } else if (!avoidInPlaceReplace) {
        const directReplaceConfirmBtn = page
          .locator(
            '[role="dialog"] button:has-text("Thay thế"):visible, [role="dialog"] button:has-text("Replace"):visible, [role="dialog"] button:has-text("Cập nhật"):visible, [role="dialog"] button:has-text("Update"):visible, [role="dialog"] button:has-text("Tiếp tục"):visible, [role="dialog"] button:has-text("Continue"):visible, [role="dialog"] button:has-text("OK"):visible'
          )
          .last();
        if (await directReplaceConfirmBtn.isVisible().catch(() => false)) {
          confirmedInPlaceReplace = true;
          await directReplaceConfirmBtn.click().catch(() => {});
          await page.waitForTimeout(600);
        }
      }
    }

    const preDomIndicators = await inspectDriveUploadIndicators(page);
    if (preDomIndicators.hasError) {
      throw new Error(
        "Google Drive báo lỗi tải tệp lên (Upload failed). Đã hủy dọn dẹp để giữ nguyên 100% bài cũ trên Drive."
      );
    }
    if (preDomIndicators.isBusy) {
      sawIncompleteUploadProgress = true;
      continue;
    }
    sawIncompleteUploadProgress = false;

    const currentItems = await listDriveItemsOnPage(page, studentDriveFolderId);
    latestItemsAfterUpload = currentItems;

    const newItemNormalizedNames = new Set<string>();
    const presentExactNames = new Set<string>();

    for (const item of currentItems) {
      if (item.isFolder) continue;
      const lower = item.name.toLowerCase();
      presentExactNames.add(lower);
      const strippedDup = stripDriveDuplicateSuffix(lower);
      if (!preExistingFileIds.has(item.id)) {
        newItemNormalizedNames.add(lower);
        // Only treat "(1)" as a synthetic Drive duplicate when the student doesn't genuinely have a file named "... (1).ext"
        if (!exactExpectedByLower.has(lower)) {
          newItemNormalizedNames.add(strippedDup);
        }
      }
    }

    const canTrustSameIdReplacement = avoidInPlaceReplace
      ? false
      : confirmedInPlaceReplace || (pollIterations >= 2 && !sawKeepBothFallbackModal);

    const allPresent = expectedBaseNames.every((name) => {
      if (newItemNormalizedNames.has(name)) {
        return true;
      }
      if (preExistingNamesLower.has(name) && presentExactNames.has(name) && canTrustSameIdReplacement) {
        return true;
      }
      return false;
    });

    if (allPresent) {
      // Re-check progress bar, error alerts, AND dialogs once more after reading DOM entries
      // to prevent TOCTOU races and fail closed if multiple elements or inspection errors occur.
      const postDomIndicators = await inspectDriveUploadIndicators(page);
      if (postDomIndicators.hasError) {
        throw new Error(
          "Google Drive báo lỗi tải tệp lên (Upload failed). Đã hủy dọn dẹp để giữ nguyên 100% bài cũ trên Drive."
        );
      }
      if (!postDomIndicators.isBusy) {
        verifiedAllPresent = true;
        break;
      }
      sawIncompleteUploadProgress = true;
    }
  }

  if (!verifiedAllPresent) {
    const integrityNote =
      preExistingFiles.length > 0
        ? "Bài cũ được giữ nguyên."
        : "Vui lòng bấm tải lại Google Drive.";
    const timeoutSec = Math.round(uploadTimeoutMs / 1000);
    throw new Error(
      sawIncompleteUploadProgress
        ? `Không thể xác nhận hoàn tất tải ${localFilePaths.length} tệp mới lên Google Drive (thanh tiến trình vẫn đang chạy hoặc hộp thoại chưa đóng). ${integrityNote}`
        : `Không thể xác nhận đủ ${localFilePaths.length} tệp mới đã tải lên thư mục Google Drive sau ${timeoutSec} giây. ${integrityNote}`
    );
  }

  await dismissIdleDriveUploadTray(page, false);

  // Determine which pre-existing files are now superseded and safe to move to trash.
  // Never trash an in-place replaced file keeping the same ID!
  const newItemsWithDistinctIds = new Set<string>();
  const duplicateNewItemsToRename: Array<{ id: string; cleanName: string }> = [];
  const uploadedNewItems: Array<{ id: string; name: string }> = [];
  const matchedNewItemsByExpectedKey = new Map<
    string,
    Array<{ id: string; name: string; lower: string; stripped: string }>
  >();
  for (const item of latestItemsAfterUpload) {
    if (!item.isFolder && !preExistingFileIds.has(item.id)) {
      const lower = item.name.toLowerCase();
      const stripped = stripDriveDuplicateSuffix(lower);
      newItemsWithDistinctIds.add(lower);
      if (!exactExpectedByLower.has(lower)) {
        newItemsWithDistinctIds.add(stripped);
      }
      const expectedKey = exactExpectedByLower.has(lower)
        ? lower
        : exactExpectedByLower.has(stripped)
        ? stripped
        : null;
      if (expectedKey) {
        const list = matchedNewItemsByExpectedKey.get(expectedKey) || [];
        list.push({ id: item.id, name: item.name, lower, stripped });
        matchedNewItemsByExpectedKey.set(expectedKey, list);
      }
    }
  }
  const ambiguousExpectedKeys = new Set<string>();
  for (const [expectedKey, candidates] of matchedNewItemsByExpectedKey.entries()) {
    if (candidates.length === 1) {
      const only = candidates[0];
      uploadedNewItems.push({ id: only.id, name: only.name });
      if (
        !exactExpectedByLower.has(only.lower) &&
        only.stripped !== only.lower &&
        exactExpectedByLower.has(only.stripped)
      ) {
        duplicateNewItemsToRename.push({
          id: only.id,
          cleanName: exactExpectedByLower.get(only.stripped)!,
        });
      }
    } else if (candidates.length > 1) {
      // v3.9.39 (Item 02 — drive/collision) & v3.9.40 (L01/L03): Multiple new items appeared with
      // the same expected filename during upload (same-second collision with a concurrent foreign
      // upload). Never record ANY of the colliding IDs into `uploadedNewItems` / receipt, and
      // report the collision explicitly so callers fail closed before trashing pre-existing items
      // and never skip-unchanged on incomplete receipts.
      ambiguousExpectedKeys.add(expectedKey);
      const expectedDisplayName = exactExpectedByLower.get(expectedKey) || expectedKey;
      options?.ambiguousUploadedNamesOut?.push({
        expectedKey,
        expectedDisplayName,
        candidateIds: candidates.map((c) => c.id),
      });
      options?.onWarnLog?.(
        `Phát hiện ${candidates.length} tệp mới trùng tên '${expectedDisplayName}' xuất hiện đồng thời trên Google Drive (${candidates
          .map((c) => c.id)
          .join(", ")}) — không ghi nhận các ID bị trùng vào biên nhận để tránh xóa nhầm tệp ngoại lai ở lần tải sau.`
      );
    }
  }
  if (options?.uploadedNewItemsOut) {
    options.uploadedNewItemsOut.push(...uploadedNewItems);
  }

  const preExistingById = new Map(preExistingFiles.map((f) => [f.id, f]));
  const staleOldIds: string[] = [];
  for (const oldFile of preExistingFiles) {
    if (options?.shouldTrashPreExistingFile && !options.shouldTrashPreExistingFile(oldFile)) {
      continue;
    }
    const oldLower = oldFile.name.toLowerCase();
    const oldStripped = stripDriveDuplicateSuffix(oldLower);
    if (ambiguousExpectedKeys.has(oldLower) || ambiguousExpectedKeys.has(oldStripped)) {
      continue;
    }
    const isTargetSameName = targetLowerNames.has(oldLower);
    const isOldDuplicateOfTarget =
      !targetLowerNames.has(oldLower) &&
      oldStripped !== oldLower &&
      targetLowerNames.has(oldStripped);
    if (!isTargetSameName) {
      if (replaceAllStaleFiles || isOldDuplicateOfTarget) {
        staleOldIds.push(oldFile.id);
      }
    } else if (newItemsWithDistinctIds.has(oldLower)) {
      // Only trash the older copy when a distinct new item ID was created alongside it
      staleOldIds.push(oldFile.id);
    }
  }

  if (staleOldIds.length > 0) {
    if (deferredCleanupOut) {
      deferredCleanupOut.push({
        folderId: studentDriveFolderId,
        itemIds: staleOldIds,
      });
    } else {
      await options?.assertLiveDbStillValid?.("direct-cleanup-start");
      for (const oldId of staleOldIds) {
        const expectedOld = preExistingById.get(oldId);
        await moveDriveItemToTrash(page, oldId, startStopEpoch, {
          assertBeforeTrash: async (phase) => {
            assertDriveNotStopped(startStopEpoch);
            await options?.assertLiveDbStillValid?.(`direct-trash-${phase}`);
            const liveItemsNow = await listDriveItemsResilient(
              page,
              studentDriveFolderId,
              startStopEpoch
            );
            assertDriveNotStopped(startStopEpoch);
            // Verify every expected uploaded file is STILL present before trashing old item
            const liveNewNames = new Set<string>();
            for (const it of liveItemsNow) {
              if (!it.isFolder && !preExistingFileIds.has(it.id)) {
                const l = it.name.toLowerCase();
                liveNewNames.add(l);
                if (!exactExpectedByLower.has(l)) {
                  liveNewNames.add(stripDriveDuplicateSuffix(l));
                }
              }
            }
            const allReplacementsPresent = expectedBaseNames.every((name) => {
              if (liveNewNames.has(name)) return true;
              if (
                preExistingNamesLower.has(name) &&
                !avoidInPlaceReplace &&
                liveItemsNow.some((it) => !it.isFolder && it.name.toLowerCase() === name)
              ) {
                return true;
              }
              return false;
            });
            if (!allReplacementsPresent) {
              throw new Error(
                `[New Drive Upload Missing] Tệp mới tải lên không còn tồn tại trong thư mục Google Drive trước bước ${
                  phase === "before-confirm" ? "xác nhận xóa" : "xóa"
                } bản cũ — đã dừng dọn dẹp để bảo vệ bài cũ trên Drive.`
              );
            }
            const liveTarget = liveItemsNow.find((it) => it.id === oldId);
            if (!liveTarget) {
              throw new DriveTrashSkipSignal(
                "ALREADY_GONE",
                `Tệp cũ (${oldId}) không còn trong thư mục Drive trước bước ${phase}.`
              );
            }
            if (
              expectedOld &&
              (liveTarget.isFolder !== expectedOld.isFolder ||
                liveTarget.name.trim().toLowerCase() !== expectedOld.name.trim().toLowerCase())
            ) {
              options?.onWarnLog?.(
                `Bỏ qua đưa tệp cũ (${oldId}) vào Thùng rác vì tên/loại đã đổi từ '${expectedOld.name}' thành '${liveTarget.name}' ngay trước bước ${phase}.`
              );
              throw new DriveTrashSkipSignal(
                "TARGET_CHANGED",
                `Tệp cũ (${oldId}) đã đổi tên/loại từ '${expectedOld.name}' thành '${liveTarget.name}'.`
              );
            }
          },
        });
      }
      await page.keyboard.press("Escape").catch(() => {});
      await page.waitForTimeout(300);
    }
  }

  if (duplicateNewItemsToRename.length > 0) {
    if (deferredRenameOut) {
      deferredRenameOut.push({
        folderId: studentDriveFolderId,
        items: duplicateNewItemsToRename,
      });
    } else if (!deferredCleanupOut) {
      for (const dup of duplicateNewItemsToRename) {
        await renameDriveItemIfNeeded(page, dup.id, dup.cleanName);
      }
    }
  }

  await page.waitForTimeout(800);
  return localFilePaths.length;
}

/**
 * Pre-validates the student's entire local directory tree (allowlist, depth, size, and >0 valid
 * student files excluding Bot artifacts) BEFORE trashing any existing remote Drive contents.
 */
export function validateLocalDriveTreeBeforeUpload(
  localDirPath: string,
  studentId: string,
  fullName: string,
  depth = 0,
  startStopEpoch?: number
): number {
  assertDriveNotStopped(startStopEpoch);
  if (depth > MAX_DRIVE_TREE_DEPTH) {
    throw new Error(
      `Cấu trúc thư mục SPCK của '${fullName}' vượt quá độ sâu cho phép (${MAX_DRIVE_TREE_DEPTH} cấp): '${localDirPath}'.`
    );
  }
  const safeDir = assertPathAllowed(localDirPath);
  const directFiles = prepareStudentFilesForDriveUpload(safeDir, studentId, fullName);
  let totalValid = directFiles.length;

  const entries = fs
    .readdirSync(safeDir, { withFileTypes: true })
    .filter((e) => !e.name.startsWith("."))
    .sort((a, b) => a.name.localeCompare(b.name, "en"));

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (isBotOrSystemIgnoredDriveDir(entry.name)) continue;
    const subLocalPath = assertPathAllowed(path.join(safeDir, entry.name));
    let st: fs.Stats;
    try {
      st = fs.lstatSync(subLocalPath);
    } catch {
      continue;
    }
    if (st.isSymbolicLink()) continue;
    totalValid += validateLocalDriveTreeBeforeUpload(
      subLocalPath,
      studentId,
      fullName,
      depth + 1,
      startStopEpoch
    );
  }

  if (depth === 0 && totalValid === 0) {
    throw new Error(
      `Thư mục SPCK của '${fullName}' không có tệp hợp lệ nào để tải lên Google Drive.`
    );
  }
  return totalValid;
}

/**
 * Moves every existing direct child item (files and old subfolders) inside `targetDriveFolderId`
 * to Google Drive Trash, keeping `targetDriveFolderId` itself (and its share URL) intact.
 */
async function purgeAllItemsInsideDriveFolder(
  page: Page,
  targetDriveFolderId: string,
  startStopEpoch?: number,
  options?: {
    assertLiveDbStillValid?: (stage: string) => Promise<void> | void;
    onWarnLog?: (message: string) => void;
  }
): Promise<number> {
  await options?.assertLiveDbStillValid?.("pre-purge");
  await ensureGoogleDriveFolderReadyAndAuthenticated(page, targetDriveFolderId, startStopEpoch);
  let trashedCount = 0;

  const makePurgeItemGuard = (item: { id: string; name: string; isFolder: boolean }) => async (
    phase: "before-dispatch" | "before-confirm"
  ): Promise<void> => {
    assertDriveNotStopped(startStopEpoch);
    await options?.assertLiveDbStillValid?.(`purge-${phase}`);
    const liveItemsNow = await listDriveItemsResilient(page, targetDriveFolderId, startStopEpoch);
    assertDriveNotStopped(startStopEpoch);
    const liveTarget = liveItemsNow.find((it) => it.id === item.id);
    if (!liveTarget) {
      throw new DriveTrashSkipSignal(
        "ALREADY_GONE",
        `Mục cũ (${item.id}) không còn tồn tại trong thư mục Drive trước bước ${phase}.`
      );
    }
    if (
      liveTarget.isFolder !== item.isFolder ||
      liveTarget.name.trim().toLowerCase() !== item.name.trim().toLowerCase()
    ) {
      options?.onWarnLog?.(
        `Bỏ qua đưa mục cũ (${item.id}) vào Thùng rác vì tên/loại đã đổi từ '${item.name}' thành '${liveTarget.name}' ngay trước bước ${phase}.`
      );
      throw new DriveTrashSkipSignal(
        "TARGET_CHANGED",
        `Mục cũ (${item.id}) đã đổi tên/loại từ '${item.name}' thành '${liveTarget.name}'.`
      );
    }
  };

  for (let pass = 0; pass < 3; pass++) {
    assertDriveNotStopped(startStopEpoch);
    await options?.assertLiveDbStillValid?.("purge-pass");
    const items = await listDriveItemsOnPage(page, targetDriveFolderId);
    if (items.length === 0) {
      return trashedCount;
    }
    for (const item of items) {
      assertDriveNotStopped(startStopEpoch);
      const ok = await moveDriveItemToTrash(page, item.id, startStopEpoch, {
        assertBeforeTrash: makePurgeItemGuard(item),
      });
      if (ok) trashedCount += 1;
    }
    await page.keyboard.press("Escape").catch(() => {});
    await page.waitForTimeout(450);
  }

  let remaining = await listDriveItemsOnPage(page, targetDriveFolderId);
  if (remaining.length > 0) {
    await page.reload({ waitUntil: "domcontentloaded", timeout: 20000 }).catch(() => {});
    await ensureGoogleDriveFolderReadyAndAuthenticated(page, targetDriveFolderId, startStopEpoch);
    remaining = await listDriveItemsOnPage(page, targetDriveFolderId);
    for (const item of remaining) {
      assertDriveNotStopped(startStopEpoch);
      const ok = await moveDriveItemToTrash(page, item.id, startStopEpoch, {
        assertBeforeTrash: makePurgeItemGuard(item),
      });
      if (ok) trashedCount += 1;
    }
    await page.keyboard.press("Escape").catch(() => {});
    await page.waitForTimeout(450);
    remaining = await listDriveItemsOnPage(page, targetDriveFolderId);
  }

  if (remaining.length > 0) {
    throw new Error(
      `Không thể dọn sạch ${remaining.length} tệp/thư mục cũ trong thư mục Google Drive trước khi tải lên (${remaining
        .map((r) => r.name)
        .slice(0, 3)
        .join(", ")}). Đã dừng để tránh trộn lẫn bài cũ và mới.`
    );
  }

  return trashedCount;
}

/**
 * Uploads a student's local directory (including subdirectories like `gui/`, `img/`, `image/`, `src/`)
 * into `targetDriveFolderId` preserving the exact folder structure without creating any synthetic `.zip`.
 * When `options.cleanDestinationBeforeUpload` is true, pre-validates the local tree and moves all old items
 * inside `targetDriveFolderId` to Trash first (preserving `targetDriveFolderId` and its Drive URL).
 * Otherwise preserves upload-first / cleanup-after behavior for direct low-level callers.
 */
export async function uploadStudentDirectoryTreeToDrive(
  page: Page,
  targetDriveFolderId: string,
  localDirPath: string,
  studentId: string,
  fullName: string,
  depth = 0,
  replaceAllStaleFiles = true,
  deferredCleanupAccumulator?: Array<{ folderId: string; itemIds: string[] }>,
  deferredRenameAccumulator?: Array<{
    folderId: string;
    items: Array<{ id: string; cleanName: string }>;
  }>,
  options?: {
    cleanDestinationBeforeUpload?: boolean;
    startStopEpoch?: number;
    assertLiveDbStillValid?: (stage: string) => Promise<void> | void;
    onWarnLog?: (message: string) => void;
  }
): Promise<number> {
  const startStopEpoch = options?.startStopEpoch ?? getCurrentDriveStopEpoch();
  assertDriveNotStopped(startStopEpoch);
  await options?.assertLiveDbStillValid?.("tree-start");
  if (depth > MAX_DRIVE_TREE_DEPTH) {
    throw new Error(
      `Cấu trúc thư mục SPCK của '${fullName}' vượt quá độ sâu cho phép (${MAX_DRIVE_TREE_DEPTH} cấp): '${localDirPath}'.`
    );
  }
  const safeDir = assertPathAllowed(localDirPath);
  const cleanMode = depth === 0 && options?.cleanDestinationBeforeUpload === true;
  if (cleanMode) {
    validateLocalDriveTreeBeforeUpload(safeDir, studentId, fullName, 0, startStopEpoch);
    await purgeAllItemsInsideDriveFolder(page, targetDriveFolderId, startStopEpoch, {
      assertLiveDbStillValid: options?.assertLiveDbStillValid,
      onWarnLog: options?.onWarnLog,
    });
  }

  const effectiveReplaceStale = cleanMode ? false : replaceAllStaleFiles;
  const directFiles = prepareStudentFilesForDriveUpload(safeDir, studentId, fullName);
  const cleanupQueue =
    deferredCleanupAccumulator || ([] as Array<{ folderId: string; itemIds: string[] }>);
  const renameQueue =
    deferredRenameAccumulator ||
    ([] as Array<{ folderId: string; items: Array<{ id: string; cleanName: string }> }>);

  await ensureGoogleDriveFolderReadyAndAuthenticated(page, targetDriveFolderId, startStopEpoch);
  const preTreeItems = await listDriveItemsOnPage(page, targetDriveFolderId);
  const preTreeById = new Map(preTreeItems.map((it) => [it.id, it]));

  let totalUploaded = await uploadFilesIntoDriveFolder(
    page,
    targetDriveFolderId,
    directFiles,
    effectiveReplaceStale,
    cleanupQueue,
    renameQueue,
    {
      startStopEpoch,
      assertLiveDbStillValid: options?.assertLiveDbStillValid,
      onWarnLog: options?.onWarnLog,
    }
  );

  // Recursively recreate non-ignored subdirectories (e.g. `gui`, `img`, `image`, `assets`, `src`)
  const entries = fs
    .readdirSync(safeDir, { withFileTypes: true })
    .filter((e) => !e.name.startsWith("."))
    .sort((a, b) => a.name.localeCompare(b.name, "en"));

  const validSubdirEntries: Array<{ name: string; subLocalPath: string }> = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (isBotOrSystemIgnoredDriveDir(entry.name)) {
      continue;
    }
    const subLocalPath = assertPathAllowed(path.join(safeDir, entry.name));
    let st: fs.Stats;
    try {
      st = fs.lstatSync(subLocalPath);
    } catch {
      continue;
    }
    if (st.isSymbolicLink()) continue;
    validSubdirEntries.push({ name: entry.name, subLocalPath });
  }

  if (effectiveReplaceStale) {
    await ensureGoogleDriveFolderReadyAndAuthenticated(page, targetDriveFolderId, startStopEpoch);
    const existingRemoteItems = await listDriveItemsOnPage(page, targetDriveFolderId);
    const localSubdirNormNames = new Set(
      validSubdirEntries.map((d) => normalizeFolderTitle(d.name))
    );
    const staleSubfolderIds = existingRemoteItems
      .filter(
        (remoteItem) =>
          remoteItem.isFolder &&
          !localSubdirNormNames.has(normalizeFolderTitle(remoteItem.name))
      )
      .map((remoteItem) => remoteItem.id);
    if (staleSubfolderIds.length > 0) {
      cleanupQueue.push({
        folderId: targetDriveFolderId,
        itemIds: staleSubfolderIds,
      });
    }
  }

  for (const subEntry of validSubdirEntries) {
    assertDriveNotStopped(startStopEpoch);
    await options?.assertLiveDbStillValid?.("tree-subdir");
    const subDriveFolderId = await findOrCreateDriveSubfolder(
      page,
      targetDriveFolderId,
      subEntry.name,
      startStopEpoch
    );
    totalUploaded += await uploadStudentDirectoryTreeToDrive(
      page,
      subDriveFolderId,
      subEntry.subLocalPath,
      studentId,
      fullName,
      depth + 1,
      effectiveReplaceStale,
      cleanupQueue,
      renameQueue,
      {
        startStopEpoch,
        assertLiveDbStillValid: options?.assertLiveDbStillValid,
        onWarnLog: options?.onWarnLog,
      }
    );
  }

  if (depth === 0 && totalUploaded === 0) {
    throw new Error(
      `Thư mục SPCK của '${fullName}' không có tệp hợp lệ nào để tải lên Google Drive.`
    );
  }

  if (depth === 0 && cleanupQueue.length > 0) {
    await options?.assertLiveDbStillValid?.("tree-post-upload");
    for (const batch of cleanupQueue) {
      if (batch.itemIds.length === 0) continue;
      await ensureGoogleDriveFolderReadyAndAuthenticated(page, batch.folderId, startStopEpoch);
      const batchPreItems = await listDriveItemsOnPage(page, batch.folderId);
      const batchPreById = new Map(batchPreItems.map((it) => [it.id, it]));
      for (const staleId of batch.itemIds) {
        assertDriveNotStopped(startStopEpoch);
        const expectedOld =
          (batch.folderId === targetDriveFolderId ? preTreeById.get(staleId) : undefined) ||
          batchPreById.get(staleId);
        await moveDriveItemToTrash(page, staleId, startStopEpoch, {
          assertBeforeTrash: async (phase) => {
            assertDriveNotStopped(startStopEpoch);
            await options?.assertLiveDbStillValid?.(`tree-trash-${phase}`);
            const liveNow = await listDriveItemsResilient(page, batch.folderId, startStopEpoch);
            const liveTarget = liveNow.find((it) => it.id === staleId);
            if (!liveTarget) {
              throw new DriveTrashSkipSignal(
                "ALREADY_GONE",
                `Mục cũ (${staleId}) không còn tồn tại trước bước ${phase}.`
              );
            }
            if (
              expectedOld &&
              (liveTarget.isFolder !== expectedOld.isFolder ||
                liveTarget.name.trim().toLowerCase() !== expectedOld.name.trim().toLowerCase())
            ) {
              options?.onWarnLog?.(
                `Bỏ qua đưa mục cũ (${staleId}) vào Thùng rác vì tên/loại đã đổi từ '${expectedOld.name}' thành '${liveTarget.name}'.`
              );
              throw new DriveTrashSkipSignal(
                "TARGET_CHANGED",
                `Mục cũ (${staleId}) đã đổi tên/loại từ '${expectedOld.name}' thành '${liveTarget.name}'.`
              );
            }
          },
        });
      }
      await page.keyboard.press("Escape").catch(() => {});
      await page.waitForTimeout(250);
    }
  }

  if (depth === 0 && renameQueue.length > 0) {
    for (const batch of renameQueue) {
      if (batch.items.length === 0) continue;
      await ensureGoogleDriveFolderReadyAndAuthenticated(page, batch.folderId, startStopEpoch);
      for (const dup of batch.items) {
        assertDriveNotStopped(startStopEpoch);
        await renameDriveItemIfNeeded(page, dup.id, dup.cleanName);
      }
      await page.keyboard.press("Escape").catch(() => {});
      await page.waitForTimeout(250);
    }
  }

  if (depth === 0) {
    assertDriveNotStopped(startStopEpoch);
    await options?.assertLiveDbStillValid?.("tree-final-post-check");
    await ensureGoogleDriveFolderReadyAndAuthenticated(page, targetDriveFolderId, startStopEpoch);
    const finalTreeItems = await listDriveItemsResilient(page, targetDriveFolderId, startStopEpoch);
    if (finalTreeItems.length === 0) {
      throw new Error(
        `[New Drive Upload Missing] Thư mục Google Drive của '${fullName}' bị rỗng ở bước hậu kiểm cuối — chưa ghi nhận thành công.`
      );
    }
  }

  return totalUploaded;
}

const STANDALONE_DRIVE_MEDIA_EXTENSIONS = new Set([
  ".pptx",
  ".ppt",
  ".pdf",
  ".mp4",
  ".mov",
  ".webm",
]);

const MAX_STANDALONE_DRIVE_MEDIA_FILES = 6;

export interface PreparedDriveZipBundle {
  zipFilePath: string;
  zipFileName: string;
  stageDirPath: string;
  archivedFilesCount: number;
  expectedZipEntryNames: string[];
  standaloneMediaPaths: string[];
  uploadFilePaths: string[];
  packagedDigest?: string;
  stagedMediaTempRenames?: Array<{
    tempUploadNameLower: string;
    finalCleanName: string;
  }>;
  cleanup: () => void;
}

function formatDriveZipTimestamp(now = new Date()): string {
  const mm = String(now.getMonth() + 1).padStart(2, "0");
  const dd = String(now.getDate()).padStart(2, "0");
  const hh = String(now.getHours()).padStart(2, "0");
  const mi = String(now.getMinutes()).padStart(2, "0");
  const ss = String(now.getSeconds()).padStart(2, "0");
  return `${mm}${dd}_${hh}${mi}${ss}`;
}

function resolveDriveZipStageBaseDir(safeStudentDir: string): string {
  const envDb = process.env.MINDX_DB_PATH?.trim();
  const envDataDir = process.env.MINDX_DATA_DIR?.trim();
  const isolatedBase = envDb
    ? path.dirname(path.resolve(envDb))
    : envDataDir
    ? path.resolve(envDataDir)
    : "";
  if (isolatedBase) {
    if (isPathAllowed(isolatedBase)) {
      return assertPathAllowed(path.join(isolatedBase, "_drive_zip_stage"));
    }
    return assertPathAllowed(path.join(safeStudentDir, "_spck_temp", "_drive_zip_stage"));
  }
  return assertPathAllowed(path.join(process.cwd(), "temp_submissions", "_drive_zip_stage"));
}

interface CollectedLocalDriveFile {
  absPath: string;
  relPosixPath: string;
  baseName: string;
  extLower: string;
  depth: number;
  size: number;
  mtimeMs: number;
}

function selectStandaloneMediaFromGenuineFiles(
  genuineFiles: CollectedLocalDriveFile[]
): CollectedLocalDriveFile[] {
  const mediaCandidates = genuineFiles
    .filter((f) => STANDALONE_DRIVE_MEDIA_EXTENSIONS.has(f.extLower))
    .sort((a, b) => {
      if (a.depth !== b.depth) return a.depth - b.depth;
      if (b.mtimeMs !== a.mtimeMs) return b.mtimeMs - a.mtimeMs;
      return a.relPosixPath.localeCompare(b.relPosixPath, "en");
    });

  const selected: CollectedLocalDriveFile[] = [];
  const usedStandaloneNamesLower = new Set<string>();
  for (const cand of mediaCandidates) {
    if (selected.length >= MAX_STANDALONE_DRIVE_MEDIA_FILES) break;
    const key = cand.baseName.toLowerCase();
    if (usedStandaloneNamesLower.has(key)) continue;
    usedStandaloneNamesLower.add(key);
    selected.push(cand);
  }
  return selected;
}

/**
 * v3.9.40 (L03): Lists the exact standalone media basenames (`.pptx`, `.ppt`, `.pdf`, `.mp4`,
 * `.mov`, `.webm`) that `prepareStudentZipBundleAndStandaloneMediaForDrive` selects for upload
 * from `localDirPath`. Returns `null` if the directory cannot be safely read.
 */
export function listLocalStandaloneDriveMediaNames(localDirPath: string): string[] | null {
  try {
    const safeRootDir = assertPathAllowed(localDirPath);
    if (!fs.existsSync(safeRootDir) || !fs.statSync(safeRootDir).isDirectory()) {
      return null;
    }

    const genuineFiles: CollectedLocalDriveFile[] = [];
    const walk = (dirPath: string, relPrefix: string, depth: number) => {
      if (depth > MAX_DRIVE_TREE_DEPTH) return;
      const entries = fs
        .readdirSync(dirPath, { withFileTypes: true })
        .filter((e) => !e.name.startsWith("."))
        .sort((a, b) => a.name.localeCompare(b.name, "en"));

      for (const entry of entries) {
        if (entry.isDirectory()) {
          if (isBotOrSystemIgnoredDriveDir(entry.name)) continue;
          const subAbs = assertPathAllowed(path.join(dirPath, entry.name));
          let st: fs.Stats;
          try {
            st = fs.lstatSync(subAbs);
          } catch {
            continue;
          }
          if (st.isSymbolicLink()) continue;
          const nextRel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
          walk(subAbs, nextRel, depth + 1);
          continue;
        }

        if (isBotOrSystemIgnoredDriveFile(entry.name)) continue;
        const fileAbs = assertPathAllowed(path.join(dirPath, entry.name));
        let st: fs.Stats;
        try {
          st = fs.lstatSync(fileAbs);
        } catch {
          continue;
        }
        if (st.isSymbolicLink() || !st.isFile() || st.size <= 0) continue;

        const relPosixPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
        genuineFiles.push({
          absPath: fileAbs,
          relPosixPath,
          baseName: entry.name,
          extLower: path.extname(entry.name).toLowerCase(),
          depth,
          size: st.size,
          mtimeMs: st.mtimeMs || 0,
        });
      }
    };

    walk(safeRootDir, "", 0);
    return selectStandaloneMediaFromGenuineFiles(genuineFiles).map((f) => f.baseName);
  } catch {
    return null;
  }
}

export interface StandaloneMediaReceiptMatchResult {
  matched: boolean;
  matchedByRequiredLower: Map<string, SpckSessionDriveUploadedFile>;
  matchedReceiptIds: string[];
  unmatchedRequiredLower: string[];
}

/**
 * v3.9.41 (P2.1 · L03): Matches required standalone Drive media basenames
 * (`.pptx`, `.ppt`, `.pdf`, `.mp4`, `.mov`, `.webm`) 1-to-1 against distinct non-ZIP
 * receipt entries (`id` consumed AT MOST ONCE):
 * - Pass 1 (Exact name priority): claims the first unconsumed entry with `cand.lower === req`.
 * - Pass 2 (Normalized duplicate-suffix fallback): for still-unmatched `req`, claims the first
 *   unconsumed entry with `cand.stripped === req` ONLY when `cand.lower !== req` and `cand.lower`
 *   was neither claimed as nor reserved for another required file.
 */
export function matchRequiredStandaloneMediaToReceipt(
  requiredMediaNames: Iterable<string>,
  receiptFiles: ReadonlyArray<{ id: string; name: string }>
): StandaloneMediaReceiptMatchResult {
  const requiredList = Array.from(
    new Set(
      Array.from(requiredMediaNames)
        .map((n) => String(n || "").trim().toLowerCase())
        .filter(Boolean)
    )
  );
  const requiredSet = new Set<string>(requiredList);

  const candidates: Array<{
    id: string;
    name: string;
    lower: string;
    stripped: string;
  }> = [];
  const seenIds = new Set<string>();
  for (const f of receiptFiles) {
    const id = String(f?.id || "").trim();
    const rawName = String(f?.name || "").trim();
    const lower = rawName.toLowerCase();
    if (!id || !lower || lower.endsWith(".zip") || seenIds.has(id)) {
      continue;
    }
    seenIds.add(id);
    candidates.push({
      id,
      name: rawName,
      lower,
      stripped: stripDriveDuplicateSuffix(lower),
    });
  }

  const consumedIds = new Set<string>();
  const claimedExactNames = new Set<string>();
  const matchedByRequiredLower = new Map<string, SpckSessionDriveUploadedFile>();
  const remainingAfterPass1: string[] = [];

  for (const req of requiredList) {
    const exactCand = candidates.find((c) => !consumedIds.has(c.id) && c.lower === req);
    if (exactCand) {
      consumedIds.add(exactCand.id);
      claimedExactNames.add(exactCand.lower);
      matchedByRequiredLower.set(req, { id: exactCand.id, name: exactCand.name });
    } else {
      remainingAfterPass1.push(req);
    }
  }

  const unmatchedRequiredLower: string[] = [];
  for (const req of remainingAfterPass1) {
    const fallbackCand = candidates.find(
      (c) =>
        !consumedIds.has(c.id) &&
        c.lower !== req &&
        !claimedExactNames.has(c.lower) &&
        !requiredSet.has(c.lower) &&
        c.stripped === req
    );
    if (fallbackCand) {
      consumedIds.add(fallbackCand.id);
      matchedByRequiredLower.set(req, { id: fallbackCand.id, name: fallbackCand.name });
    } else {
      unmatchedRequiredLower.push(req);
    }
  }

  return {
    matched: unmatchedRequiredLower.length === 0,
    matchedByRequiredLower,
    matchedReceiptIds: Array.from(consumedIds),
    unmatchedRequiredLower,
  };
}

/**
 * Packages a student's SPCK project directory into 1 versioned `.zip` archive
 * (`<StudentSlug>_SPCK_B<Session>_<MMDD_HHmmss>.zip`) plus standalone Slide/Video files
 * (`.pptx`, `.ppt`, `.pdf`, `.mp4`, `.mov`, `.webm`) so Demo judges can preview slides/videos
 * directly on Google Drive without unzipping while keeping code/assets 100% clean and fast.
 */
export function prepareStudentZipBundleAndStandaloneMediaForDrive(
  localDirPath: string,
  studentId: string,
  fullName: string,
  options?: {
    sessionNumber?: number;
    avoidNamesLower?: Set<string>;
  }
): PreparedDriveZipBundle {
  assertDriveNotStopped();
  const safeRootDir = assertPathAllowed(localDirPath);
  validateLocalDriveTreeBeforeUpload(safeRootDir, studentId, fullName, 0);
  const digestBeforePack = computeStudentFolderContentDigest(safeRootDir);

  const genuineFiles: CollectedLocalDriveFile[] = [];
  let totalInputBytes = 0;

  const walk = (dirPath: string, relPrefix: string, depth: number) => {
    if (depth > MAX_DRIVE_TREE_DEPTH) return;
    const entries = fs
      .readdirSync(dirPath, { withFileTypes: true })
      .filter((e) => !e.name.startsWith("."))
      .sort((a, b) => a.name.localeCompare(b.name, "en"));

    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (isBotOrSystemIgnoredDriveDir(entry.name)) continue;
        const subAbs = assertPathAllowed(path.join(dirPath, entry.name));
        let st: fs.Stats;
        try {
          st = fs.lstatSync(subAbs);
        } catch {
          continue;
        }
        if (st.isSymbolicLink()) continue;
        const nextRel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
        walk(subAbs, nextRel, depth + 1);
        continue;
      }

      if (isBotOrSystemIgnoredDriveFile(entry.name)) continue;
      const fileAbs = assertPathAllowed(path.join(dirPath, entry.name));
      let st: fs.Stats;
      try {
        st = fs.lstatSync(fileAbs);
      } catch {
        continue;
      }
      if (st.isSymbolicLink() || !st.isFile() || st.size <= 0) continue;
      if (st.size > MAX_DRIVE_FILE_SIZE_BYTES) {
        throw new Error(
          `Tệp '${entry.name}' của '${fullName}' vượt quá giới hạn 150MB (${Math.round(
            st.size / (1024 * 1024)
          )}MB).`
        );
      }

      totalInputBytes += st.size;
      if (totalInputBytes > MAX_DRIVE_FILE_SIZE_BYTES * 2) {
        throw new Error(
          `Tổng dung lượng dự án SPCK của '${fullName}' vượt quá giới hạn đóng gói 300MB.`
        );
      }

      const relPosixPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      genuineFiles.push({
        absPath: fileAbs,
        relPosixPath,
        baseName: entry.name,
        extLower: path.extname(entry.name).toLowerCase(),
        depth,
        size: st.size,
        mtimeMs: st.mtimeMs || 0,
      });
    }
  };

  walk(safeRootDir, "", 0);

  if (genuineFiles.length === 0) {
    throw new Error(
      `Thư mục SPCK của '${fullName}' không có tệp hợp lệ nào để tải lên Google Drive.`
    );
  }

  // Select standalone Slide (.pptx/.ppt/.pdf) and Video (.mp4/.mov/.webm) files,
  // preferring shallower depth first and newer mtime second, deduplicated by basename.
  const selectedStandaloneMedia = selectStandaloneMediaFromGenuineFiles(genuineFiles);
  const standaloneMediaPaths = selectedStandaloneMedia.map((cand) => cand.absPath);
  const usedStandaloneNamesLower = new Set<string>(
    selectedStandaloneMedia.map((cand) => cand.baseName.toLowerCase())
  );

  const studentSlug = buildStudentDriveZipSlug(fullName, studentId);
  const sessionLabel =
    options?.sessionNumber === 12 ||
    options?.sessionNumber === 13 ||
    options?.sessionNumber === 14
      ? `B${options.sessionNumber}`
      : "SPCK";
  const tsTag = formatDriveZipTimestamp();
  const avoidSet = new Set<string>([
    ...(options?.avoidNamesLower ? Array.from(options.avoidNamesLower) : []),
    ...Array.from(usedStandaloneNamesLower),
  ]);

  let zipFileName = `${studentSlug}_SPCK_${sessionLabel}_${tsTag}.zip`;
  let collisionIdx = 2;
  while (avoidSet.has(zipFileName.toLowerCase())) {
    zipFileName = `${studentSlug}_SPCK_${sessionLabel}_${tsTag}_${collisionIdx}.zip`;
    collisionIdx += 1;
  }

  const stageBaseDir = resolveDriveZipStageBaseDir(safeRootDir);
  const stageRunId = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  const stageDirPath = assertPathAllowed(path.join(stageBaseDir, stageRunId));
  fs.mkdirSync(stageDirPath, { recursive: true });
  const zipFilePath = assertPathAllowed(path.join(stageDirPath, zipFileName));

  const cleanup = () => {
    try {
      if (fs.existsSync(stageDirPath)) {
        fs.rmSync(stageDirPath, { recursive: true, force: true });
      }
      const spckTempParent = path.join(safeRootDir, "_spck_temp");
      if (fs.existsSync(spckTempParent)) {
        const remStage = path.join(spckTempParent, "_drive_zip_stage");
        if (fs.existsSync(remStage) && fs.readdirSync(remStage).length === 0) {
          fs.rmdirSync(remStage);
        }
        if (fs.readdirSync(spckTempParent).length === 0) {
          fs.rmdirSync(spckTempParent);
        }
      }
    } catch {
      // Ignore staging cleanup errors
    }
  };

  try {
    const zip = new AdmZip();
    for (const item of genuineFiles) {
      const zipFolder = path.posix.dirname(item.relPosixPath);
      zip.addLocalFile(
        item.absPath,
        zipFolder === "." ? "" : zipFolder,
        path.posix.basename(item.relPosixPath)
      );
    }
    zip.writeZip(zipFilePath);

    if (!fs.existsSync(zipFilePath)) {
      throw new Error(`Không thể tạo gói nén .zip cho '${fullName}'.`);
    }
    const zipStat = fs.statSync(zipFilePath);
    if (zipStat.size <= 0) {
      throw new Error(`Gói nén .zip của '${fullName}' bị rỗng (0 byte).`);
    }
    if (zipStat.size > MAX_DRIVE_FILE_SIZE_BYTES) {
      throw new Error(
        `Gói nén .zip của '${fullName}' vượt quá giới hạn 150MB (${Math.round(
          zipStat.size / (1024 * 1024)
        )}MB).`
      );
    }

    // I11: Verify packed ZIP entries strictly match genuine files inside `safeRootDir` BEFORE upload.
    const expectedZipEntryNames = genuineFiles
      .map((f) => f.relPosixPath.replace(/\\/g, "/"))
      .sort((a, b) => a.localeCompare(b, "en"));
    const verifiedZip = new AdmZip(zipFilePath);
    const actualZipEntryNames = verifiedZip
      .getEntries()
      .filter((entry) => !entry.isDirectory)
      .map((entry) => String(entry.entryName || "").replace(/\\/g, "/"))
      .sort((a, b) => a.localeCompare(b, "en"));
    const entriesExactMatch =
      actualZipEntryNames.length === expectedZipEntryNames.length &&
      actualZipEntryNames.every((name, idx) => name === expectedZipEntryNames[idx]);
    if (!entriesExactMatch) {
      throw new Error(
        `[ZIP Content Mismatch] Nội dung gói nén '${zipFileName}' không khớp danh sách tệp của thư mục buổi học '${safeRootDir}'. Đã hủy tải lên Google Drive.`
      );
    }
    const normalizedRootPrefix = path.resolve(safeRootDir) + path.sep;
    for (const relEntry of actualZipEntryNames) {
      const resolvedMember = path.resolve(safeRootDir, ...relEntry.split("/"));
      if (
        !resolvedMember.startsWith(normalizedRootPrefix) ||
        !fs.existsSync(resolvedMember)
      ) {
        throw new Error(
          `[ZIP Content Mismatch] Tệp '${relEntry}' trong gói nén '${zipFileName}' không thuộc thư mục buổi học '${safeRootDir}'. Đã hủy tải lên Google Drive.`
        );
      }
    }

    const preExistingAvoidLower = options?.avoidNamesLower || new Set<string>();
    const stagedUploadMediaPaths: string[] = [];
    const stagedMediaTempRenames: Array<{
      tempUploadNameLower: string;
      finalCleanName: string;
    }> = [];
    const reservedUploadNames = new Set<string>([
      ...Array.from(preExistingAvoidLower),
      zipFileName.toLowerCase(),
    ]);

    for (const mediaPath of standaloneMediaPaths) {
      const origBase = path.basename(mediaPath);
      const origLower = origBase.toLowerCase();
      if (!preExistingAvoidLower.has(origLower)) {
        reservedUploadNames.add(origLower);
        stagedUploadMediaPaths.push(mediaPath);
        continue;
      }
      // Pre-existing file with the same name exists on Drive: stage under a distinct temporary
      // filename so Google Drive uploads a brand-new item ID without overwriting the old file!
      const ext = path.extname(origBase);
      const stem = path.basename(origBase, ext);
      let tempName = `${stem}__spck_new_${tsTag}${ext}`;
      let tempIdx = 2;
      while (reservedUploadNames.has(tempName.toLowerCase())) {
        tempName = `${stem}__spck_new_${tsTag}_${tempIdx}${ext}`;
        tempIdx += 1;
      }
      reservedUploadNames.add(tempName.toLowerCase());
      const tempDestPath = assertPathAllowed(path.join(stageDirPath, tempName));
      fs.copyFileSync(mediaPath, tempDestPath);
      stagedUploadMediaPaths.push(tempDestPath);
      stagedMediaTempRenames.push({
        tempUploadNameLower: tempName.toLowerCase(),
        finalCleanName: origBase,
      });
    }

    const digestAfterPack = computeStudentFolderContentDigest(safeRootDir);
    const packagedDigest =
      digestBeforePack.filesCount > 0 &&
      digestBeforePack.digest &&
      digestBeforePack.digest === digestAfterPack.digest
        ? digestBeforePack.digest
        : "";

    return {
      zipFilePath,
      zipFileName,
      stageDirPath,
      archivedFilesCount: genuineFiles.length,
      expectedZipEntryNames,
      standaloneMediaPaths,
      uploadFilePaths: [zipFilePath, ...stagedUploadMediaPaths],
      packagedDigest,
      stagedMediaTempRenames,
      cleanup,
    };
  } catch (err) {
    cleanup();
    throw err;
  }
}

/**
 * "Cách 1" Upload-First Google Drive Bundle Uploader:
 * 1. Validates local folder & packed ZIP entries BEFORE touching Google Drive.
 * 2. Uploads the new versioned `.zip` archive (+ standalone Slide/Video files using collision-free
 *    temporary names when an older file shares the same name) FIRST into `targetDriveFolderId`.
 * 3. Verifies 100% upload completion (no active progress bar, no error alert, all new IDs visible in DOM)
 *    AND verifies local folder SHA-256 digest has NOT changed since packing (J05).
 * 4. ONLY AFTER verified completion AND live Drive+DB+local-digest re-checks before every trash
 *    dispatch/confirm (I13/J05), moves ONLY superseded files belonging to THIS session (never
 *    other sessions' files, never private files, never pre-existing subfolders — J02/J04) to Trash,
 *    followed by a final post-check returning exact live `uploadedDriveItems` (J03).
 */
export async function uploadStudentZipBundleToDrive(
  page: Page,
  targetDriveFolderId: string,
  localDirPath: string,
  studentId: string,
  fullName: string,
  options?: {
    sessionNumber?: number;
    startStopEpoch?: number;
    assertLiveDbStillValid?: (stage: string) => Promise<void> | void;
    onWarnLog?: (message: string) => void;
    sessionCleanupContext?: SessionDriveCleanupContext;
    hasPriorSessionReceipt?: boolean;
  }
): Promise<{
  uploadedFilesCount: number;
  zipFileName: string;
  standaloneMediaCount: number;
  packagedDigest?: string;
  uploadedDriveItems: SpckSessionDriveUploadedFile[];
  expectedUploadCount: number;
  hadAmbiguousCollision: boolean;
  expectedStandaloneMediaNames: string[];
}> {
  const startStopEpoch = options?.startStopEpoch ?? getCurrentDriveStopEpoch();
  assertDriveNotStopped(startStopEpoch);
  await options?.assertLiveDbStillValid?.("zip-pre-upload");
  const safeDir = assertPathAllowed(localDirPath);
  validateLocalDriveTreeBeforeUpload(safeDir, studentId, fullName, 0, startStopEpoch);

  await ensureGoogleDriveFolderReadyAndAuthenticated(page, targetDriveFolderId, startStopEpoch);
  const preExistingItems = await listDriveItemsOnPage(page, targetDriveFolderId, true);
  const preExistingById = new Map(preExistingItems.map((item) => [item.id, item]));
  const preExistingItemIds = new Set(preExistingItems.map((item) => item.id));
  const preExistingNamesLower = new Set(
    preExistingItems.map((item) => item.name.toLowerCase())
  );

  const bundle = prepareStudentZipBundleAndStandaloneMediaForDrive(
    safeDir,
    studentId,
    fullName,
    {
      sessionNumber: options?.sessionNumber,
      avoidNamesLower: preExistingNamesLower,
    }
  );

  const cleanupQueue: Array<{ folderId: string; itemIds: string[] }> = [];
  const renameQueue: Array<{
    folderId: string;
    items: Array<{ id: string; cleanName: string }>;
  }> = [];
  const uploadedNewItems: Array<{ id: string; name: string }> = [];
  const ambiguousUploadedNames: Array<{
    expectedKey: string;
    expectedDisplayName: string;
    candidateIds: string[];
  }> = [];

  try {
    // J05: Fail closed if local files changed even while packing the ZIP bundle.
    if (!bundle.packagedDigest) {
      throw new Error(
        `[Local Folder Modified] Tệp trong thư mục bài làm của '${fullName}' đã thay đổi ngay trong lúc đóng gói — đã hủy tải lên Google Drive để giữ nguyên bài cũ. Vui lòng bấm tải lại để nộp phiên bản mới nhất.`
      );
    }

    const assertLocalFolderUnchangedFromBundle = (stage: string): void => {
      const liveDigestInfo = computeStudentFolderContentDigest(safeDir);
      if (
        !liveDigestInfo.readableDirectory ||
        liveDigestInfo.filesCount <= 0 ||
        !liveDigestInfo.digest ||
        liveDigestInfo.digest !== bundle.packagedDigest
      ) {
        throw new Error(
          `[Local Folder Modified] Tệp trong thư mục bài làm của '${fullName}' đã thay đổi sau khi đóng gói (tại bước '${stage}') — đã dừng trước khi xóa bài cũ trên Google Drive và không gắn link. Vui lòng bấm tải lại Google Drive để nộp phiên bản mới nhất.`
        );
      }
    };

    const assertLiveDbAndLocalValid = async (stage: string): Promise<void> => {
      assertDriveNotStopped(startStopEpoch);
      await options?.assertLiveDbStillValid?.(stage);
      assertLocalFolderUnchangedFromBundle(stage);
    };

    const normalizedSessionSlot: SpckSessionNumber | undefined =
      options?.sessionNumber === 12 ||
      options?.sessionNumber === 13 ||
      options?.sessionNumber === 14
        ? options.sessionNumber
        : undefined;

    const newStandaloneMediaNamesLower = new Set<string>(
      bundle.standaloneMediaPaths.map((p) => path.basename(p).trim().toLowerCase())
    );
    const effectiveCleanupCtx: SessionDriveCleanupContext = options?.sessionCleanupContext
      ? {
          ...options.sessionCleanupContext,
          newStandaloneMediaNamesLower,
        }
      : {
          currentSessionNumber: normalizedSessionSlot,
          thisSessionOwnedIds: new Set<string>(),
          thisSessionOwnedNamesLower: new Set<string>(),
          otherSessionOwnedIds: new Set<string>(),
          otherSessionOwnedNamesLower: new Set<string>(),
          newStandaloneMediaNamesLower,
        };

    // v3.9.40 (L02): Defense-in-depth for legacy `version === 1` receipts — a single `zip_bundle`
    // upload only ever produces ONE `.zip`. If >1 live `.zip` items in `preExistingItems` remain
    // eligible for trashing under a v1 receipt, treat the group as ambiguous and protect ALL of them.
    if (effectiveCleanupCtx.thisSessionReceiptVersion === 1) {
      const liveEligibleV1ZipItems = preExistingItems.filter(
        (it) =>
          !it.isFolder &&
          it.name.trim().toLowerCase().endsWith(".zip") &&
          shouldTrashPreExistingDriveItemForSession(it, effectiveCleanupCtx)
      );
      if (liveEligibleV1ZipItems.length > 1) {
        const ambiguousSet = new Set<string>(effectiveCleanupCtx.thisSessionAmbiguousV1Ids || []);
        for (const it of liveEligibleV1ZipItems) {
          ambiguousSet.add(it.id);
        }
        effectiveCleanupCtx.thisSessionAmbiguousV1Ids = ambiguousSet;
        options?.onWarnLog?.(
          `Biên nhận cũ (v1) của '${fullName}' khớp ${liveEligibleV1ZipItems.length} tệp .zip đang tồn tại trên Google Drive (${liveEligibleV1ZipItems
            .map((it) => `${it.name}#${it.id}`)
            .join(", ")}) — đã bảo vệ toàn bộ tệp .zip cũ để tránh xóa nhầm tệp ngoại lai.`
        );
      }
    }

    await uploadFilesIntoDriveFolder(
      page,
      targetDriveFolderId,
      bundle.uploadFilePaths,
      true,
      cleanupQueue,
      renameQueue,
      {
        avoidInPlaceReplace: true,
        startStopEpoch,
        uploadedNewItemsOut: uploadedNewItems,
        ambiguousUploadedNamesOut: ambiguousUploadedNames,
        assertLiveDbStillValid: assertLiveDbAndLocalValid,
        onWarnLog: options?.onWarnLog,
        shouldTrashPreExistingFile: (oldItem) =>
          shouldTrashPreExistingDriveItemForSession(oldItem, effectiveCleanupCtx),
      }
    );

    // I13 / I16 / J05: Immediately re-check stop state, live DB state, AND local folder SHA-256
    // right after upload and BEFORE touching ANY old item!
    await assertLiveDbAndLocalValid("zip-post-upload");

    const zipNameLower = bundle.zipFileName.toLowerCase();
    const uploadedZipItem = uploadedNewItems.find((it) => {
      const l = it.name.toLowerCase();
      return l === zipNameLower || stripDriveDuplicateSuffix(l) === zipNameLower;
    });
    const ambiguousZipEntry = ambiguousUploadedNames.find((a) => a.expectedKey === zipNameLower);
    const hasAmbiguousZipCollision = Boolean(ambiguousZipEntry);
    const ambiguousMediaByKey = new Map(
      ambiguousUploadedNames
        .filter((a) => a.expectedKey !== zipNameLower)
        .map((a) => [a.expectedKey, a])
    );
    const hasAmbiguousMediaCollision = ambiguousMediaByKey.size > 0;
    const hadAmbiguousCollision = hasAmbiguousZipCollision || hasAmbiguousMediaCollision;

    const hasPreExistingCleanup = cleanupQueue.some((batch) => batch.itemIds.length > 0);
    const hasPriorReceipt = Boolean(
      options?.hasPriorSessionReceipt ||
        effectiveCleanupCtx.thisSessionReceiptVersion !== undefined ||
        effectiveCleanupCtx.thisSessionOwnedIds.size > 0
    );
    const canAllowFirstTurnEmptyFolderCollision =
      hasAmbiguousZipCollision && !hasPreExistingCleanup && !hasPriorReceipt;

    // v3.9.40 (L01 — drive/ambiguous, drive/ambiguous-vanish):
    // Require ONE uniquely confirmed new replacement ZIP ID (`uploadedZipItem`) before trashing
    // ANY pre-existing item or overwriting ANY existing session receipt!
    // Only a first-turn upload into an empty folder with no prior receipt and no cleanup queue
    // (`!hasPreExistingCleanup && !hasPriorReceipt`) may record `uploadedFiles: []` +
    // `hadAmbiguousCollision: true` without adopting any foreign ID.
    if (!uploadedZipItem && !canAllowFirstTurnEmptyFolderCollision) {
      if (hasAmbiguousZipCollision) {
        throw new Error(
          `[Ambiguous Drive Upload] Không thể xác định duy nhất ID tệp ZIP mới '${bundle.zipFileName}' do có tệp trùng tên xuất hiện đồng thời trên Google Drive (${ambiguousZipEntry!.candidateIds.join(
            ", "
          )}) — đã giữ nguyên bài cũ và biên nhận cũ, cần kiểm tra trực tiếp trên Drive.`
        );
      }
      throw new Error(
        `[New Drive Upload Missing] Không thể xác định duy nhất ID tệp ZIP mới '${bundle.zipFileName}' sau khi tải lên Google Drive — đã giữ nguyên bài cũ và biên nhận cũ.`
      );
    }

    const tempToFinalMediaMap = new Map<string, string>(
      (bundle.stagedMediaTempRenames || []).map((r) => [
        r.tempUploadNameLower,
        r.finalCleanName.toLowerCase(),
      ])
    );
    const expectedMediaLowerNames = bundle.uploadFilePaths
      .slice(1)
      .map((p) => path.basename(p).toLowerCase());

    const uploadedMediaItemByExpectedKey = matchRequiredStandaloneMediaToReceipt(
      expectedMediaLowerNames,
      uploadedNewItems
    ).matchedByRequiredLower;

    const ambiguousMediaCleanNamesLower = new Set<string>();
    for (const key of ambiguousMediaByKey.keys()) {
      ambiguousMediaCleanNamesLower.add(key);
      const mappedClean = tempToFinalMediaMap.get(key);
      if (mappedClean) {
        ambiguousMediaCleanNamesLower.add(mappedClean);
      }
    }

    const isExpectedReplacementBundlePresent = (
      liveItems: Array<{ id: string; name: string; isFolder: boolean }>,
      allowFinalCleanMediaNames: boolean,
      allowFirstTurnAmbiguousZip: boolean
    ): boolean => {
      let zipPresent = false;
      if (uploadedZipItem) {
        zipPresent = liveItems.some((item) => {
          if (item.isFolder || preExistingItemIds.has(item.id)) return false;
          if (item.id !== uploadedZipItem.id) return false;
          const l = item.name.toLowerCase();
          return l === zipNameLower || stripDriveDuplicateSuffix(l) === zipNameLower;
        });
      } else if (
        allowFirstTurnAmbiguousZip &&
        ambiguousZipEntry &&
        ambiguousZipEntry.candidateIds.length > 1
      ) {
        // First-turn empty-folder collision only (NEVER allowed during pre-existing trash!):
        // Require EVERY colliding candidate ID to still exist so a vanish-after-collision leaving
        // only a foreign file still fails closed.
        const liveZipIds = new Set(
          liveItems
            .filter((item) => {
              if (item.isFolder || preExistingItemIds.has(item.id)) return false;
              const l = item.name.toLowerCase();
              return l === zipNameLower || stripDriveDuplicateSuffix(l) === zipNameLower;
            })
            .map((item) => item.id)
        );
        zipPresent = ambiguousZipEntry.candidateIds.every((cid) => liveZipIds.has(cid));
      }
      if (!zipPresent) return false;

      for (const mediaNameLower of expectedMediaLowerNames) {
        const finalCleanLower = tempToFinalMediaMap.get(mediaNameLower);
        const uploadedMedia = uploadedMediaItemByExpectedKey.get(mediaNameLower);
        const ambiguousMedia = ambiguousMediaByKey.get(mediaNameLower);
        let mediaPresent = false;
        if (uploadedMedia) {
          mediaPresent = liveItems.some((item) => {
            if (item.isFolder || preExistingItemIds.has(item.id)) return false;
            if (item.id !== uploadedMedia.id) return false;
            const l = item.name.toLowerCase();
            const stripped = stripDriveDuplicateSuffix(l);
            if (l === mediaNameLower || stripped === mediaNameLower) return true;
            if (
              allowFinalCleanMediaNames &&
              finalCleanLower &&
              (l === finalCleanLower || stripped === finalCleanLower)
            ) {
              return true;
            }
            return false;
          });
        } else if (ambiguousMedia && ambiguousMedia.candidateIds.length > 1) {
          const liveMediaIds = new Set(
            liveItems
              .filter((item) => {
                if (item.isFolder || preExistingItemIds.has(item.id)) return false;
                const l = item.name.toLowerCase();
                const stripped = stripDriveDuplicateSuffix(l);
                if (l === mediaNameLower || stripped === mediaNameLower) return true;
                if (
                  allowFinalCleanMediaNames &&
                  finalCleanLower &&
                  (l === finalCleanLower || stripped === finalCleanLower)
                ) {
                  return true;
                }
                return false;
              })
              .map((item) => item.id)
          );
          mediaPresent = ambiguousMedia.candidateIds.every((cid) => liveMediaIds.has(cid));
        }
        if (!mediaPresent) return false;
      }
      return true;
    };

    // J02 / J04 / L01: NEVER trash pre-existing subfolders (e.g. `Photos`, `Buổi 14`)!
    // Only session-scoped files approved by `shouldTrashPreExistingDriveItemForSession` enter `cleanupQueue`,
    // and NEVER enter trash cleanup without a uniquely confirmed `uploadedZipItem`.
    const trashedIds = new Set<string>();
    for (const batch of cleanupQueue) {
      if (batch.itemIds.length === 0) continue;
      if (!uploadedZipItem) {
        throw new Error(
          `[Ambiguous Drive Upload] Không thể xác định duy nhất ID tệp ZIP mới '${bundle.zipFileName}' do có tệp trùng tên xuất hiện đồng thời trên Google Drive — đã giữ nguyên bài cũ và biên nhận cũ, cần kiểm tra trực tiếp trên Drive.`
        );
      }
      await ensureGoogleDriveFolderReadyAndAuthenticated(page, batch.folderId, startStopEpoch);
      for (const staleId of batch.itemIds) {
        if (trashedIds.has(staleId)) continue;
        assertDriveNotStopped(startStopEpoch);
        const expectedOld = preExistingById.get(staleId);
        // Defense-in-depth: double-check cleanup policy and colliding media protection before trashing
        if (
          expectedOld &&
          !shouldTrashPreExistingDriveItemForSession(expectedOld, effectiveCleanupCtx)
        ) {
          continue;
        }
        if (expectedOld && !expectedOld.isFolder) {
          const oldLower = expectedOld.name.trim().toLowerCase();
          if (
            !oldLower.endsWith(".zip") &&
            (ambiguousMediaCleanNamesLower.has(oldLower) ||
              ambiguousMediaCleanNamesLower.has(stripDriveDuplicateSuffix(oldLower)))
          ) {
            continue;
          }
        }
        const ok = await moveDriveItemToTrash(page, staleId, startStopEpoch, {
          assertBeforeTrash: async (phase) => {
            await assertLiveDbAndLocalValid(`zip-trash-${phase}`);
            const curUrl = typeof page.url === "function" ? page.url() : "";
            if (curUrl && !isExactDriveFolderUrl(curUrl, batch.folderId)) {
              throw new Error(
                `[Wrong Drive Folder] Trang Google Drive đã rời khỏi thư mục học viên (${batch.folderId}) trước bước ${
                  phase === "before-confirm" ? "xác nhận xóa" : "xóa"
                } bản cũ.`
              );
            }
            const liveItemsNow = await listDriveItemsResilient(
              page,
              batch.folderId,
              startStopEpoch
            );
            assertDriveNotStopped(startStopEpoch);

            // (a) Verify newly uploaded replacement ZIP (exact unique ID!) & media STILL exist before trashing old item (`drive/vanish`, `drive/ambiguous-vanish`)
            if (!isExpectedReplacementBundlePresent(liveItemsNow, false, false)) {
              throw new Error(
                `[New Drive Upload Missing] Tệp ZIP mới '${bundle.zipFileName}' không còn tồn tại trong thư mục Google Drive trước bước ${
                  phase === "before-confirm" ? "xác nhận xóa" : "xóa"
                } bản cũ — đã dừng dọn dẹp để bảo vệ bài cũ trên Drive.`
              );
            }

            // (b) Verify target old item STILL exists with its exact expected name & kind (`drive/renamed`)
            const liveTarget = liveItemsNow.find((it) => it.id === staleId);
            if (!liveTarget) {
              throw new DriveTrashSkipSignal(
                "ALREADY_GONE",
                `Mục cũ (${staleId}) không còn tồn tại trong thư mục Drive trước bước ${phase}.`
              );
            }
            if (
              expectedOld &&
              (liveTarget.isFolder !== expectedOld.isFolder ||
                liveTarget.name.trim().toLowerCase() !== expectedOld.name.trim().toLowerCase())
            ) {
              options?.onWarnLog?.(
                `Bỏ qua đưa mục cũ (${staleId}) vào Thùng rác vì tên hoặc loại tệp đã đổi từ '${expectedOld.name}' thành '${liveTarget.name}' ngay trước bước ${phase} — giữ nguyên tệp để bảo vệ dữ liệu.`
              );
              throw new DriveTrashSkipSignal(
                "TARGET_CHANGED",
                `Mục cũ (${staleId}) đã đổi tên/loại từ '${expectedOld.name}' thành '${liveTarget.name}' ngay trước thao tác xóa.`
              );
            }
          },
        });
        if (ok) {
          trashedIds.add(staleId);
        }
      }
      await page.keyboard.press("Escape").catch(() => {});
      await page.waitForTimeout(250);
    }

    if (bundle.stagedMediaTempRenames && bundle.stagedMediaTempRenames.length > 0) {
      const postTrashItems = await listDriveItemsResilient(
        page,
        targetDriveFolderId,
        startStopEpoch
      );
      const stagedRenameItems: Array<{ id: string; cleanName: string }> = [];
      for (const pendingRename of bundle.stagedMediaTempRenames) {
        const cleanNameStillOccupied = postTrashItems.some(
          (item) =>
            !item.isFolder &&
            preExistingItemIds.has(item.id) &&
            !trashedIds.has(item.id) &&
            item.name.trim().toLowerCase() === pendingRename.finalCleanName.trim().toLowerCase()
        );
        if (cleanNameStillOccupied) {
          continue;
        }
        const matchedNewCandidates = postTrashItems.filter((item) => {
          if (item.isFolder || preExistingItemIds.has(item.id) || trashedIds.has(item.id)) {
            return false;
          }
          const lower = item.name.toLowerCase();
          return (
            lower === pendingRename.tempUploadNameLower ||
            stripDriveDuplicateSuffix(lower) === pendingRename.tempUploadNameLower
          );
        });
        const matchedNew = matchedNewCandidates.length === 1 ? matchedNewCandidates[0] : undefined;
        if (matchedNew) {
          stagedRenameItems.push({
            id: matchedNew.id,
            cleanName: pendingRename.finalCleanName,
          });
        }
      }
      if (stagedRenameItems.length > 0) {
        renameQueue.push({
          folderId: targetDriveFolderId,
          items: stagedRenameItems,
        });
      }
    }

    for (const batch of renameQueue) {
      if (batch.items.length === 0) continue;
      await ensureGoogleDriveFolderReadyAndAuthenticated(page, batch.folderId, startStopEpoch);
      for (const dup of batch.items) {
        await assertLiveDbAndLocalValid("zip-rename");
        await renameDriveItemIfNeeded(page, dup.id, dup.cleanName);
      }
      await page.keyboard.press("Escape").catch(() => {});
      await page.waitForTimeout(250);
    }

    // I13 / J05 / L01: Final post-check on target Drive folder & local folder digest before returning SUCCESS!
    await assertLiveDbAndLocalValid("zip-final-post-check");
    await ensureGoogleDriveFolderReadyAndAuthenticated(page, targetDriveFolderId, startStopEpoch);
    const finalItems = await listDriveItemsResilient(page, targetDriveFolderId, startStopEpoch);
    assertDriveNotStopped(startStopEpoch);
    if (
      !isExpectedReplacementBundlePresent(
        finalItems,
        true,
        canAllowFirstTurnEmptyFolderCollision
      )
    ) {
      throw new Error(
        `[New Drive Upload Missing] Không xác nhận được tệp ZIP mới '${bundle.zipFileName}' còn tồn tại trong thư mục Google Drive ở bước hậu kiểm cuối — chưa gắn link và chưa ghi nhận thành công.`
      );
    }

    const uploadedNewIdSet = new Set(uploadedNewItems.map((it) => it.id));
    const uploadedDriveItems: SpckSessionDriveUploadedFile[] = finalItems
      .filter((item) => !item.isFolder && uploadedNewIdSet.has(item.id))
      .map((item) => ({ id: item.id, name: item.name }));

    return {
      uploadedFilesCount: bundle.archivedFilesCount,
      zipFileName: bundle.zipFileName,
      standaloneMediaCount: bundle.standaloneMediaPaths.length,
      packagedDigest: bundle.packagedDigest,
      uploadedDriveItems,
      expectedUploadCount: bundle.uploadFilePaths.length,
      hadAmbiguousCollision,
      expectedStandaloneMediaNames: bundle.standaloneMediaPaths.map((p) => path.basename(p)),
    };
  } finally {
    bundle.cleanup();
  }
}

interface DriveUploadTargetItem {
  studentId: string;
  fullName: string;
  localFolderPath: string;
  isConfirmedByTeacher: number;
  relatedLinksJson: string;
  sessionRow?: SpckSessionSubmissionRecord;
  sharedRow?: SpckUploadRecord;
  isSessionFolderDivergentFromShared: boolean;
}

function buildUpdatedDriveLinksJson(
  existingLinksJson: string | null | undefined,
  fullName: string,
  studentDriveUrl: string
): string {
  const existingLinks = parseJsonArraySafe<SpckRelatedLink>(existingLinksJson);
  const nonDriveLinks = existingLinks.filter(
    (l) => !String(l.url || "").includes("drive.google.com/drive/folders/")
  );
  const updatedLinks: SpckRelatedLink[] = [
    { name: `Link Google Drive SPCK (${fullName})`.slice(0, 80), url: studentDriveUrl },
    ...nonDriveLinks,
  ];
  if (updatedLinks.length > MAX_SPCK_RELATED_LINKS) {
    throw new Error(
      `Không thể tự động thêm Link Google Drive cho '${fullName}' vì danh sách Đường dẫn liên quan đã đạt tối đa ${MAX_SPCK_RELATED_LINKS} link trên LMS. Vui lòng xóa bớt 1 link trước.`
    );
  }
  return JSON.stringify(updatedLinks);
}

export class SpckDriveUploader {
  private static shouldSyncTargetSession(options: SpckDriveUploadOptions): boolean {
    if (options.syncActiveSession !== undefined) {
      return options.syncActiveSession === true;
    }
    return Boolean(options.sessionNumber);
  }

  /**
   * I11 / I16 / I17: Resolves the exact list of active target students and their
   * session-scoped source folders/metadata (from `spckSessionRepo` when `sessionNumber`
   * is specified), excluding `isActive === 0` students and treating explicit empty
   * `studentIds` as 0-work.
   */
  private static resolveDriveUploadTargets(
    normalizedClassId: string,
    options: SpckDriveUploadOptions
  ): {
    targets: DriveUploadTargetItem[];
    preRejected: SpckDriveStudentResult[];
    allStudentsInClass: ReturnType<typeof studentRepo.findByClass>;
    allSharedRows: SpckUploadRecord[];
  } {
    // I17: Explicit empty/non-array `studentIds` MUST execute 0 work (never fall back to whole class)
    let explicitRequestedIds: string[] | null = null;
    if (options.studentIds !== undefined) {
      if (!Array.isArray(options.studentIds)) {
        return {
          targets: [],
          preRejected: [],
          allStudentsInClass: [],
          allSharedRows: [],
        };
      }
      explicitRequestedIds = Array.from(
        new Set(options.studentIds.map((id) => String(id ?? "").trim()).filter(Boolean))
      );
      if (explicitRequestedIds.length === 0) {
        return {
          targets: [],
          preRejected: [],
          allStudentsInClass: [],
          allSharedRows: [],
        };
      }
    }

    // I16: Load ALL students (active AND inactive) so we never mistake an inactive student
    // for an unknown student or fall back to `fullName = record.studentId`.
    const allStudentsInClass = studentRepo.findByClass(normalizedClassId, false);
    const allStudentMap = new Map(allStudentsInClass.map((s) => [s.studentId, s]));

    const allSharedRows = spckUploadRepo.findByClass(normalizedClassId);
    const sharedByStudent = new Map(allSharedRows.map((r) => [r.studentId, r]));

    const sessionByStudent = new Map<string, SpckSessionSubmissionRecord>();
    if (options.sessionNumber) {
      const sessionRowsForSlot = getDb()
        .prepare(
          `SELECT * FROM spck_session_submissions WHERE classId = ? AND sessionNumber = ?`
        )
        .all(normalizedClassId, options.sessionNumber) as SpckSessionSubmissionRecord[];
      for (const sr of sessionRowsForSlot) {
        sessionByStudent.set(sr.studentId, sr);
      }
    }

    const candidateIds: string[] = [];
    if (explicitRequestedIds !== null) {
      candidateIds.push(...explicitRequestedIds);
    } else {
      const seen = new Set<string>();
      for (const r of allSharedRows) {
        if (!seen.has(r.studentId)) {
          seen.add(r.studentId);
          candidateIds.push(r.studentId);
        }
      }
      for (const sid of sessionByStudent.keys()) {
        if (!seen.has(sid)) {
          seen.add(sid);
          candidateIds.push(sid);
        }
      }
    }

    const targets: DriveUploadTargetItem[] = [];
    const preRejected: SpckDriveStudentResult[] = [];

    for (const studentId of candidateIds) {
      const stu = allStudentMap.get(studentId);
      const isExplicitlyInactive = Boolean(stu && Number(stu.isActive ?? 1) === 0);
      const isMissingFromRoster = !stu && allStudentsInClass.length > 0;

      if (isExplicitlyInactive || isMissingFromRoster) {
        if (explicitRequestedIds !== null) {
          const displayName = stu?.fullName || studentId;
          preRejected.push({
            studentId,
            fullName: displayName,
            status: "FAILED",
            uploadedFilesCount: 0,
            errorMessage: isExplicitlyInactive
              ? `Học viên '${displayName}' đã ngừng hoạt động (isActive = 0) trong lớp ${normalizedClassId} — đã chặn thao tác Google Drive.`
              : `Học viên '${studentId}' không thuộc danh sách lớp ${normalizedClassId} — đã chặn thao tác Google Drive.`,
          });
        }
        continue;
      }

      const sharedRow = sharedByStudent.get(studentId);
      const sessionRow = options.sessionNumber ? sessionByStudent.get(studentId) : undefined;
      if (!sharedRow && !sessionRow) {
        continue;
      }

      const fullName = stu?.fullName || studentId;
      let localFolderPath = "";
      let isConfirmedByTeacher = 0;
      let relatedLinksJson = "[]";
      let isSessionFolderDivergentFromShared = false;

      if (options.sessionNumber && sessionRow) {
        // I11: Authoritative session draft for the requested sessionNumber
        localFolderPath = String(sessionRow.localFolderPath || "").trim();
        isConfirmedByTeacher = Number(sessionRow.isConfirmedByTeacher ?? 0);
        relatedLinksJson = sessionRow.relatedLinksJson || "[]";
        isSessionFolderDivergentFromShared =
          !sharedRow ||
          normalizeLocalFolderKey(localFolderPath) !==
            normalizeLocalFolderKey(sharedRow.localFolderPath);
      } else if (options.sessionNumber && !sessionRow) {
        const allStuSessions = spckSessionRepo.findByStudent(normalizedClassId, studentId);
        const existingSlots = Object.keys(allStuSessions)
          .map((k) => Number(k))
          .filter((n) => Number.isFinite(n));
        const priorSlots = existingSlots
          .filter((n) => n < options.sessionNumber!)
          .sort((a, b) => b - a);
        const laterSlots = existingSlots.filter((n) => n > options.sessionNumber!);

        if (laterSlots.length > 0 && priorSlots.length === 0) {
          // Never clone backwards from a later session's shared pool (e.g. S14 -> S12)
          localFolderPath = "";
          isConfirmedByTeacher = 0;
          relatedLinksJson = "[]";
          isSessionFolderDivergentFromShared = true;
        } else if (laterSlots.length > 0 && priorSlots.length > 0) {
          const latestPrior =
            allStuSessions[String(priorSlots[0]) as "12" | "13" | "14"];
          localFolderPath = String(latestPrior?.localFolderPath || "").trim();
          isConfirmedByTeacher = Number(latestPrior?.isConfirmedByTeacher ?? 0);
          relatedLinksJson = latestPrior?.relatedLinksJson || "[]";
          isSessionFolderDivergentFromShared =
            !sharedRow ||
            normalizeLocalFolderKey(localFolderPath) !==
              normalizeLocalFolderKey(sharedRow.localFolderPath);
        } else {
          localFolderPath = String(sharedRow?.localFolderPath || "").trim();
          isConfirmedByTeacher = Number(sharedRow?.isConfirmedByTeacher ?? 0);
          relatedLinksJson = sharedRow?.relatedLinksJson || "[]";
          isSessionFolderDivergentFromShared = false;
        }
      } else {
        localFolderPath = String(sharedRow?.localFolderPath || "").trim();
        isConfirmedByTeacher = Number(sharedRow?.isConfirmedByTeacher ?? 0);
        relatedLinksJson = sharedRow?.relatedLinksJson || "[]";
        isSessionFolderDivergentFromShared = false;
      }

      if (explicitRequestedIds === null && !localFolderPath) {
        continue;
      }

      targets.push({
        studentId,
        fullName,
        localFolderPath,
        isConfirmedByTeacher,
        relatedLinksJson,
        sessionRow,
        sharedRow,
        isSessionFolderDivergentFromShared,
      });
    }

    return { targets, preRejected, allStudentsInClass, allSharedRows };
  }

  /**
   * I11 / J03: On live-verified skip-unchanged, ONLY attach the verified Drive link to the active
   * `options.sessionNumber` draft if missing or outdated — NEVER overwrite other sessions'
   * `localFolderPath`, `attachmentsJson`, `relatedLinksJson`, or `draftVersion`.
   */
  private static syncTargetSessionDriveLinkOnFastSkip(
    classId: string,
    target: DriveUploadTargetItem,
    driveFolderUrl: string,
    options: SpckDriveUploadOptions
  ): void {
    if (!options.sessionNumber || !SpckDriveUploader.shouldSyncTargetSession(options)) {
      return;
    }
    try {
      const sessRow = spckSessionRepo.findOne(classId, target.studentId, options.sessionNumber);
      if (
        !sessRow ||
        sessRow.lastVerifiedAt ||
        sessRow.draftStatus === "VERIFIED" ||
        sessRow.draftStatus === "SAVING" ||
        (options.allowDemoteApprovedSession === false && sessRow.draftStatus === "APPROVED")
      ) {
        return;
      }
      if (
        normalizeLocalFolderKey(sessRow.localFolderPath) !==
        normalizeLocalFolderKey(target.localFolderPath)
      ) {
        return;
      }
      const sessLinks = parseJsonArraySafe<SpckRelatedLink>(sessRow.relatedLinksJson);
      const hasExactDriveInSess = sessLinks.some(
        (l) => String(l.url || "").trim() === driveFolderUrl.trim()
      );
      if (!hasExactDriveInSess) {
        const updatedSessLinksJson = buildUpdatedDriveLinksJson(
          sessRow.relatedLinksJson,
          target.fullName,
          driveFolderUrl
        );
        spckSessionRepo.saveSessionDraft({
          classId,
          studentId: target.studentId,
          sessionNumber: options.sessionNumber,
          expectedVersion: sessRow.draftVersion,
          relatedLinksJson: updatedSessLinksJson,
          updateSharedPool: false,
        });
      }
    } catch {
      // Non-fatal fast-skip session link sync
    }
  }

  /**
   * J03: Live-verified skip-unchanged guard.
   * NEVER skips solely from local SQLite cache: requires an exact match across
   * `(classId, studentId, sessionNumber, parentDriveFolderId, classDriveFolderId,
   * studentDriveFolderId, targetDriveFolderId, uploadMode, localFolderPath, folderDigest)`
   * AND performs a live Google Drive read on `targetDriveFolderId` confirming EVERY previously
   * uploaded file for THIS session still exists on Drive!
   * - If any expected remote file is missing -> returns `null` so the caller re-uploads cleanly.
   * - If Google Drive cannot be read/verified -> throws (fails closed, never false `SUCCESS`).
   */
  private static async verifySessionSkipUnchangedOnLiveDrive(params: {
    page: Page;
    normalizedClassId: string;
    target: DriveUploadTargetItem;
    options: SpckDriveUploadOptions;
    inputFolderId: string;
    classDriveFolderId: string;
    studentDriveFolderId: string;
    targetDriveFolderId: string;
    effectiveUploadMode: SpckDriveUploadMode;
    pinnedFolderKey: string;
    preUploadDigestInfo: ReturnType<typeof computeStudentFolderContentDigest>;
    startStopEpoch: number;
    assertLiveDbStillValid: (stage: string) => void;
    onWarnLog: (message: string) => void;
  }): Promise<SpckDriveStudentResult | null> {
    const {
      page,
      normalizedClassId,
      target,
      options,
      inputFolderId,
      classDriveFolderId,
      studentDriveFolderId,
      targetDriveFolderId,
      effectiveUploadMode,
      pinnedFolderKey,
      preUploadDigestInfo,
      startStopEpoch,
      assertLiveDbStillValid,
      onWarnLog,
    } = params;

    if (options.forceReupload === true) return null;
    if (!options.sessionNumber) return null;
    if (!target.localFolderPath || Number(target.isConfirmedByTeacher) !== 1) {
      return null;
    }

    const savedMeta = parseSpckSessionDriveUploadMeta(target.sessionRow?.driveUploadMetaJson);
    if (!savedMeta) return null;

    if (
      savedMeta.classId !== normalizedClassId ||
      savedMeta.studentId !== target.studentId ||
      savedMeta.sessionNumber !== options.sessionNumber ||
      savedMeta.parentDriveFolderId !== inputFolderId ||
      savedMeta.classDriveFolderId !== classDriveFolderId ||
      savedMeta.studentDriveFolderId !== studentDriveFolderId ||
      savedMeta.targetDriveFolderId !== targetDriveFolderId ||
      savedMeta.uploadMode !== effectiveUploadMode ||
      normalizeLocalFolderKey(savedMeta.localFolderPath) !== pinnedFolderKey ||
      savedMeta.uploadedFileIds.length === 0 ||
      savedMeta.uploadedFiles.length === 0
    ) {
      return null;
    }

    // v3.9.40 (L03 — drive/media-collision): NEVER skip when the previous upload had an
    // ambiguous collision or fewer recorded Drive files than expected!
    if (savedMeta.hadAmbiguousCollision === true) {
      return null;
    }
    if (
      typeof savedMeta.expectedUploadCount === "number" &&
      (savedMeta.uploadedFiles.length < savedMeta.expectedUploadCount ||
        savedMeta.uploadedFileIds.length < savedMeta.expectedUploadCount)
    ) {
      return null;
    }
    if (savedMeta.uploadedFiles.length < savedMeta.uploadedFileIds.length) {
      return null;
    }

    // v3.9.40 (L03 — drive/legacy-unnamed): NEVER skip when any receipt entry has an empty filename!
    if (savedMeta.uploadedFiles.some((f) => !f.name || !f.name.trim())) {
      return null;
    }

    const expectedStudentSlugLower = target.fullName
      ? buildStudentDriveZipSlug(target.fullName, target.studentId).toLowerCase()
      : undefined;

    if (effectiveUploadMode === "zip_bundle") {
      const receiptZipFiles = savedMeta.uploadedFiles.filter((f) =>
        f.name.trim().toLowerCase().endsWith(".zip")
      );
      if (receiptZipFiles.length === 0) {
        return null;
      }

      // v3.9.40 (L03 — drive/legacy-private, drive/legacy-unnamed, drive/legacy-good):
      // For legacy `version === 1` receipts, require at least 1 genuine MindX bot-named `.zip`
      // matching this student & session (blocks `ConcurrentPrivate.zip` and another student's ZIP,
      // while allowing `drive/legacy-good` to skip cleanly!).
      if (savedMeta.version === 1) {
        const hasGenuineBotZip = receiptZipFiles.some((f) =>
          matchesBotSpckBundleZipForStudentAndSession(
            f.name,
            expectedStudentSlugLower,
            options.sessionNumber
          )
        );
        if (!hasGenuineBotZip) {
          return null;
        }
      }
    }

    if (
      !preUploadDigestInfo.readableDirectory ||
      preUploadDigestInfo.filesCount <= 0 ||
      !preUploadDigestInfo.digest ||
      savedMeta.folderDigest !== preUploadDigestInfo.digest
    ) {
      return null;
    }

    // v3.9.40 / v3.9.41 (P2.1 · L03 — drive/media-collision & 1-to-1 distinct receipt ID matching):
    // Verify EVERY expected standalone media file (`PPTX/PPT/PDF/MP4/MOV/WEBM`) in the local folder
    // and in `savedMeta.expectedStandaloneMediaNames` maps 1-to-1 to a DISTINCT non-ZIP receipt
    // entry ID (exact name first, normalized duplicate-suffix fallback second) so a single
    // `slide (1).pdf` can NEVER satisfy both `slide.pdf` and `slide (1).pdf`.
    let requiredStandaloneMediaLower: string[] = [];
    let expectedMatchedStandaloneMediaIds = new Set<string>();
    if (effectiveUploadMode === "zip_bundle") {
      const localStandaloneMediaNames = listLocalStandaloneDriveMediaNames(target.localFolderPath);
      if (localStandaloneMediaNames === null) {
        return null;
      }
      requiredStandaloneMediaLower = Array.from(
        new Set<string>([
          ...localStandaloneMediaNames.map((n) => n.trim().toLowerCase()).filter(Boolean),
          ...(savedMeta.expectedStandaloneMediaNames || [])
            .map((n) => n.trim().toLowerCase())
            .filter(Boolean),
        ])
      );
      if (requiredStandaloneMediaLower.length > 0) {
        const receiptMediaMatch = matchRequiredStandaloneMediaToReceipt(
          requiredStandaloneMediaLower,
          savedMeta.uploadedFiles
        );
        if (!receiptMediaMatch.matched) {
          return null;
        }
        expectedMatchedStandaloneMediaIds = new Set<string>(receiptMediaMatch.matchedReceiptIds);
      }
    }

    // Live Google Drive verification (fail-closed if Drive cannot be opened or read)
    assertDriveNotStopped(startStopEpoch);
    await ensureGoogleDriveFolderReadyAndAuthenticated(page, targetDriveFolderId, startStopEpoch);
    const curUrl = typeof page.url === "function" ? page.url() : "";
    if (curUrl && !isExactDriveFolderUrl(curUrl, targetDriveFolderId)) {
      throw new Error(
        `[Drive Unreadable] Không thể mở đúng thư mục Google Drive (${targetDriveFolderId}) để xác minh tệp Buổi ${options.sessionNumber} của '${target.fullName}'.`
      );
    }
    const hasMainContainer = await page
      .evaluate(() => Boolean(document.querySelector('[role="main"]')))
      .catch(() => false);
    if (!hasMainContainer) {
      throw new Error(
        `[Drive Unreadable] Không thể đọc danh sách tệp trong thư mục Google Drive (${targetDriveFolderId}) để xác minh Buổi ${options.sessionNumber} của '${target.fullName}'.`
      );
    }

    const liveItems = await listDriveItemsOnPage(page, targetDriveFolderId, true);
    assertDriveNotStopped(startStopEpoch);

    const allExpectedFilesStillPresent = savedMeta.uploadedFiles.every((exp) =>
      liveItems.some(
        (live) =>
          !live.isFolder &&
          live.id === exp.id &&
          Boolean(exp.name.trim()) &&
          live.name.trim().toLowerCase() === exp.name.trim().toLowerCase()
      )
    );
    const liveMatchedStandaloneMediaOk =
      requiredStandaloneMediaLower.length === 0 ||
      (() => {
        const liveMatchedFiles = liveItems.filter(
          (live) => !live.isFolder && expectedMatchedStandaloneMediaIds.has(live.id)
        );
        if (liveMatchedFiles.length < requiredStandaloneMediaLower.length) {
          return false;
        }
        return matchRequiredStandaloneMediaToReceipt(
          requiredStandaloneMediaLower,
          liveMatchedFiles
        ).matched;
      })();
    if (!allExpectedFilesStillPresent || !liveMatchedStandaloneMediaOk) {
      onWarnLog(
        `Tệp đã tải trước đó cho Buổi ${options.sessionNumber} của '${target.fullName}' không còn đủ trên Google Drive (${targetDriveFolderId}) — sẽ tự động tải lên lại.`
      );
      return null;
    }

    // Re-check live DB & local digest immediately before accepting skip-unchanged
    assertLiveDbStillValid("skip-verify");
    const recheckDigest = computeStudentFolderContentDigest(target.localFolderPath);
    if (
      !recheckDigest.readableDirectory ||
      recheckDigest.filesCount <= 0 ||
      recheckDigest.digest !== savedMeta.folderDigest
    ) {
      return null;
    }

    return {
      studentId: target.studentId,
      fullName: target.fullName,
      status: "SUCCESS",
      skippedUnchanged: true,
      driveFolderId: targetDriveFolderId,
      driveFolderUrl: savedMeta.targetDriveFolderUrl,
      uploadedFilesCount: 0,
    };
  }

  private static readonly DISABLED_TREE_UPLOAD_MODE_ERROR =
    "Chế độ tải thư mục rời (uploadMode='tree') đã bị vô hiệu hóa để bảo vệ dữ liệu học viên và tách đúng từng buổi trên Google Drive. Vui lòng sử dụng chế độ gói ZIP chuẩn (zip_bundle).";

  /**
   * Enqueues the Google Drive SPCK folder creation & upload job on SequentialTaskQueue.
   * J03: Never blindly skips offline from SQLite cache — unchanged-file skipping is always
   * verified live against Google Drive inside `executeDriveUploadJob`.
   */
  public static async uploadClassSpckToGoogleDrive(
    options: SpckDriveUploadOptions
  ): Promise<SpckDriveBatchResult> {
    // v3.9.39 Owner policy (Item 03): Disable `uploadMode="tree"` completely (fail closed
    // before opening Playwright/browser or touching Drive/SQLite).
    if (options.uploadMode !== undefined && options.uploadMode !== "zip_bundle") {
      throw new Error(SpckDriveUploader.DISABLED_TREE_UPLOAD_MODE_ERROR);
    }

    const normalizedClassId = (options.classId || "").trim().toUpperCase();
    if (!normalizedClassId) {
      throw new Error("[SpckDriveUploader] Thiếu mã lớp (classId).");
    }

    // J06 defense-in-depth for direct callers
    if (
      options.sessionNumber !== undefined &&
      options.sessionNumber !== 12 &&
      options.sessionNumber !== 13 &&
      options.sessionNumber !== 14
    ) {
      throw new Error(
        `Số buổi học (sessionNumber) không hợp lệ: '${String(options.sessionNumber)}'. Chỉ chấp nhận Buổi 12, 13 hoặc 14.`
      );
    }

    const rawDriveUrl = (options.driveFolderUrl || DEFAULT_SPCK_DRIVE_FOLDER_URL).trim();
    const inputFolderId = extractDriveFolderId(rawDriveUrl);
    resolveDriveUploadParentOrThrow(inputFolderId, normalizedClassId);

    // I16 & I17: Check resolved targets before enqueueing so explicit empty `studentIds`
    // or all-inactive targets execute 0 browser/Drive ops and 0 DB writes immediately.
    const resolvedPre = SpckDriveUploader.resolveDriveUploadTargets(normalizedClassId, options);
    if (resolvedPre.targets.length === 0) {
      return {
        classId: normalizedClassId,
        parentDriveFolderUrl: rawDriveUrl,
        totalRequested: resolvedPre.preRejected.length,
        successCount: 0,
        failedCount: resolvedPre.preRejected.length,
        uploadedStudentsCount: 0,
        skippedUnchangedCount: 0,
        failedStudentsCount: resolvedPre.preRejected.length,
        results: resolvedPre.preRejected,
      };
    }

    const jobId = `UPLOAD_SPCK_DRIVE_${normalizedClassId}_${Date.now()}`;
    return await taskQueue.enqueue<SpckDriveBatchResult>({
      id: jobId,
      jobType: "UPLOAD_SPCK",
      description: `Tải SPCK lên Google Drive & Gắn Link (${normalizedClassId})`,
      classId: normalizedClassId,
      execute: async () => {
        return await SpckDriveUploader.executeDriveUploadJob(
          { ...options, classId: normalizedClassId },
          jobId
        );
      },
    });
  }

  private static async executeDriveUploadJob(
    options: SpckDriveUploadOptions,
    jobId: string
  ): Promise<SpckDriveBatchResult> {
    if (options.uploadMode !== undefined && options.uploadMode !== "zip_bundle") {
      throw new Error(SpckDriveUploader.DISABLED_TREE_UPLOAD_MODE_ERROR);
    }
    const startStopEpoch = getCurrentDriveStopEpoch();
    assertDriveNotStopped(startStopEpoch);
    const normalizedClassId = options.classId.trim().toUpperCase();
    const rawDriveUrl = (options.driveFolderUrl || DEFAULT_SPCK_DRIVE_FOLDER_URL).trim();
    const inputFolderId = extractDriveFolderId(rawDriveUrl);
    const {
      coursePrefix,
      courseOrParentFolderId: resolvedCourseOrParentFolderId,
      needsFallbackRoboticsFolderCreation,
    } = resolveDriveUploadParentOrThrow(inputFolderId, normalizedClassId);
    let courseOrParentFolderId = resolvedCourseOrParentFolderId;

    const { targets, preRejected, allStudentsInClass, allSharedRows } =
      SpckDriveUploader.resolveDriveUploadTargets(normalizedClassId, options);

    if (targets.length === 0) {
      return {
        classId: normalizedClassId,
        parentDriveFolderUrl: rawDriveUrl,
        totalRequested: preRejected.length,
        successCount: 0,
        failedCount: preRejected.length,
        uploadedStudentsCount: 0,
        skippedUnchangedCount: 0,
        failedStudentsCount: preRejected.length,
        results: preRejected,
      };
    }

    const allStudentMap = new Map(allStudentsInClass.map((s) => [s.studentId, s]));

    // Detect duplicate normalized student names across ALL students in class (active + inactive)
    // to prevent two students from ever sharing one Drive folder.
    const nameOwners = new Map<string, Set<string>>();
    const registerNameCandidate = (stuId: string, name: string) => {
      const norm = normalizeFolderTitle(name || stuId);
      if (!norm) return;
      if (!nameOwners.has(norm)) {
        nameOwners.set(norm, new Set());
      }
      nameOwners.get(norm)!.add(stuId);
    };
    for (const s of allStudentsInClass) {
      registerNameCandidate(s.studentId, s.fullName);
    }
    for (const r of allSharedRows) {
      const s = allStudentMap.get(r.studentId);
      if (s) {
        registerNameCandidate(r.studentId, s.fullName);
      } else if (allStudentsInClass.length === 0) {
        registerNameCandidate(r.studentId, r.studentId);
      }
    }

    let classDriveFolderId = courseOrParentFolderId;
    try {
      const page = await BrowserManager.getInstance().getPage();

      if (needsFallbackRoboticsFolderCreation && coursePrefix) {
        await ensureGoogleDriveFolderReadyAndAuthenticated(
          page,
          ROBOTICS_SPCK_ROOT_FOLDER_ID,
          startStopEpoch
        );
        courseOrParentFolderId = await findOrCreateDriveSubfolder(
          page,
          ROBOTICS_SPCK_ROOT_FOLDER_ID,
          coursePrefix,
          startStopEpoch
        );
      }

      await ensureGoogleDriveFolderReadyAndAuthenticated(
        page,
        courseOrParentFolderId,
        startStopEpoch
      );

      // I12: Strict token-boundary class-code check + foreign-class rejection so e.g.
      // `VT-C4K-JSA130 - Google Drive` NEVER matches `VT-C4K-JSA13`!
      const rawPageTitle = await page.title().catch(() => "");
      const foreignInParent = detectForeignClassCodeInDriveUploadFolderTitle(
        rawPageTitle,
        normalizedClassId
      );
      if (foreignInParent) {
        const cleanParentTitle = extractDriveUploadFolderNameFromPageTitle(rawPageTitle);
        throw new Error(
          `[Wrong Class Drive Folder] Thư mục Google Drive hiện tại ('${cleanParentTitle}') thuộc hoặc chứa mã lớp khác ('${foreignInParent}'), không khớp duy nhất với lớp '${normalizedClassId}'. Đã dừng để tránh tạo, tải đè hoặc xóa nhầm tệp ở lớp khác.`
        );
      }

      classDriveFolderId = courseOrParentFolderId;
      if (!doesDriveUploadFolderTitleMatchClassId(rawPageTitle, normalizedClassId)) {
        classDriveFolderId = await findOrCreateDriveSubfolder(
          page,
          courseOrParentFolderId,
          normalizedClassId,
          startStopEpoch
        );
        await ensureGoogleDriveFolderReadyAndAuthenticated(
          page,
          classDriveFolderId,
          startStopEpoch
        );
        const resolvedClassTitle = await page.title().catch(() => "");
        const foreignInResolved = detectForeignClassCodeInDriveUploadFolderTitle(
          resolvedClassTitle,
          normalizedClassId
        );
        if (foreignInResolved) {
          const cleanResolvedTitle =
            extractDriveUploadFolderNameFromPageTitle(resolvedClassTitle);
          throw new Error(
            `[Wrong Class Drive Folder] Thư mục lớp Google Drive ('${cleanResolvedTitle}') chứa mã lớp khác ('${foreignInResolved}'), không khớp duy nhất với lớp '${normalizedClassId}'. Đã dừng để tránh tải đè hoặc xóa nhầm tệp.`
          );
        }
      }
    } catch (preErr) {
      const preErrMsg = preErr instanceof Error ? preErr.message : String(preErr);
      jobLogRepo.add({
        jobId,
        jobType: "SPCK_DRIVE_UPLOAD",
        classId: normalizedClassId,
        level: "ERROR",
        message: `Lỗi chuẩn bị thư mục Google Drive cho lớp ${normalizedClassId}: ${preErrMsg}`,
      });
      throw preErr;
    }

    const page = await BrowserManager.getInstance().getPage();
    const effectiveUploadMode: SpckDriveUploadMode = "zip_bundle";
    const shouldSyncTargetSession = SpckDriveUploader.shouldSyncTargetSession(options);

    const classDriveFolderUrl = `https://drive.google.com/drive/folders/${classDriveFolderId}`;
    const results: SpckDriveStudentResult[] = [...preRejected];
    let successCount = 0;
    let uploadedStudentsCount = 0;
    let skippedUnchangedCount = 0;
    let failedCount = preRejected.length;

    for (let i = 0; i < targets.length; i++) {
      if (isEmergencyStopped(startStopEpoch)) {
        break;
      }

      const target = targets[i];
      const fullName = target.fullName;

      const pinnedFolderKey = normalizeLocalFolderKey(target.localFolderPath);
      const pinnedSessionRow = target.sessionRow;
      const pinnedSharedRow = target.sharedRow;
      const assertLiveDbStillValid = (stage: string): void => {
        assertDriveNotStopped(startStopEpoch);

        // I16: Re-verify student is STILL active in this class
        if (allStudentsInClass.length > 0) {
          const liveStu = studentRepo.findOne(target.studentId, normalizedClassId);
          if (!liveStu || Number(liveStu.isActive ?? 1) !== 1) {
            throw new Error(
              `[Student Deactivated] Học viên '${fullName}' đã ngừng hoạt động (isActive = 0) trong lớp ${normalizedClassId} tại bước '${stage}' — đã hủy dọn tệp cũ và không gắn link Google Drive.`
            );
          }
        }

        // I13: Re-verify target session row (if sessionNumber specified) is still confirmed,
        // same folder, same draftVersion, and not revoked/edited concurrently.
        if (options.sessionNumber) {
          const liveSess = spckSessionRepo.findOne(
            normalizedClassId,
            target.studentId,
            options.sessionNumber
          );
          if (pinnedSessionRow) {
            if (!liveSess) {
              throw new Error(
                `Bản nháp Buổi ${options.sessionNumber} của '${fullName}' không còn tồn tại tại bước '${stage}' — đã hủy dọn tệp cũ và không gắn link.`
              );
            }
            if (Number(liveSess.isConfirmedByTeacher ?? 0) !== 1) {
              throw new Error(
                `Giáo viên đã bỏ xác nhận ghép thư mục SPCK Buổi ${options.sessionNumber} của '${fullName}' trong lúc tải lên Google Drive — đã hủy dọn tệp cũ và không gắn link.`
              );
            }
            if (normalizeLocalFolderKey(liveSess.localFolderPath) !== pinnedFolderKey) {
              throw new Error(
                `Thư mục SPCK Buổi ${options.sessionNumber} của '${fullName}' đã thay đổi trong lúc tải lên Google Drive — đã hủy dọn tệp cũ và không gắn link.`
              );
            }
            if (Number(liveSess.draftVersion ?? 0) !== Number(pinnedSessionRow.draftVersion ?? 0)) {
              throw new Error(
                `Bản nháp Buổi ${options.sessionNumber} của '${fullName}' đã thay đổi phiên bản (${pinnedSessionRow.draftVersion} -> ${liveSess.draftVersion}) trong lúc tải lên Google Drive — đã hủy dọn tệp cũ và không gắn link.`
              );
            }
            if (
              liveSess.draftStatus === "SAVING" ||
              String(liveSess.draftStatus || "") !== String(pinnedSessionRow.draftStatus || "")
            ) {
              throw new Error(
                `Trạng thái bản nháp Buổi ${options.sessionNumber} của '${fullName}' đã thay đổi (${pinnedSessionRow.draftStatus} -> ${liveSess.draftStatus}) trong lúc tải lên Google Drive — đã hủy dọn tệp cũ và không gắn link.`
              );
            }
          } else if (liveSess) {
            throw new Error(
              `Bản nháp Buổi ${options.sessionNumber} của '${fullName}' vừa được tạo mới đồng thời trong lúc tải lên Google Drive — đã hủy dọn tệp cũ và không gắn link.`
            );
          }
        }

        // Re-verify shared `spck_uploads` row when this upload operates on the shared folder
        if (!target.isSessionFolderDivergentFromShared && pinnedSharedRow) {
          const liveShared = spckUploadRepo.findOne(normalizedClassId, target.studentId);
          if (!liveShared) {
            throw new Error(
              `Bản ghi SPCK của '${fullName}' không còn tồn tại trong lúc tải lên Google Drive — đã hủy dọn tệp cũ và không gắn link.`
            );
          }
          if (Number(liveShared.isConfirmedByTeacher ?? 0) !== 1) {
            throw new Error(
              `Giáo viên đã bỏ xác nhận ghép thư mục SPCK của '${fullName}' trong lúc tải lên Google Drive — đã hủy dọn tệp cũ và không gắn link.`
            );
          }
          if (
            normalizeLocalFolderKey(liveShared.localFolderPath) !==
            normalizeLocalFolderKey(pinnedSharedRow.localFolderPath)
          ) {
            throw new Error(
              `Bản ghi SPCK của '${fullName}' đã thay đổi thư mục trong lúc tải lên Google Drive — đã hủy dọn tệp cũ và không gắn link.`
            );
          }
          if (Number(liveShared.draftSeq ?? 0) !== Number(pinnedSharedRow.draftSeq ?? 0)) {
            throw new Error(
              `Bản ghi SPCK của '${fullName}' đã được cập nhật đồng thời (draftSeq ${pinnedSharedRow.draftSeq} -> ${liveShared.draftSeq}) trong lúc tải lên Google Drive — đã hủy dọn tệp cũ và không gắn link.`
            );
          }
        }
      };

      const logStudentWarn = (warnMessage: string) => {
        try {
          jobLogRepo.add({
            jobId,
            jobType: "SPCK_DRIVE_UPLOAD",
            classId: normalizedClassId,
            studentId: target.studentId,
            level: "WARN",
            message: warnMessage,
          });
        } catch {
          // Best-effort WARN log
        }
      };

      try {
        if (!target.localFolderPath) {
          throw new Error(`Học viên '${fullName}' chưa có đường dẫn thư mục SPCK trên máy.`);
        }
        if (Number(target.isConfirmedByTeacher) !== 1) {
          throw new Error(
            `Học viên '${fullName}' chưa được giáo viên xác nhận ghép thư mục SPCK.`
          );
        }

        assertLiveDbStillValid("pre-student-folder");

        const normName = normalizeFolderTitle(fullName);
        const hasNameCollision = (nameOwners.get(normName)?.size || 0) > 1;
        const targetStudentFolderName = hasNameCollision
          ? `${fullName} (${target.studentId})`
          : fullName;

        // I12 / J03: Extract preferred saved Drive student folder IDs from same-parent metadata & links
        const preferredFolderIdSet = new Set<string>();
        const allStudentSessions = spckSessionRepo.findByStudent(
          normalizedClassId,
          target.studentId
        );
        for (const slot of [12, 13, 14] as const) {
          const meta = parseSpckSessionDriveUploadMeta(
            allStudentSessions[String(slot) as "12" | "13" | "14"]?.driveUploadMetaJson
          );
          if (
            meta &&
            meta.parentDriveFolderId === inputFolderId &&
            meta.classDriveFolderId === classDriveFolderId &&
            meta.studentDriveFolderId
          ) {
            preferredFolderIdSet.add(meta.studentDriveFolderId);
          }
        }
        for (const fid of extractSavedDriveFolderIdsFromLinks(target.relatedLinksJson)) {
          preferredFolderIdSet.add(fid);
        }
        if (
          preferredFolderIdSet.size === 0 &&
          !target.isSessionFolderDivergentFromShared &&
          target.sharedRow?.relatedLinksJson
        ) {
          for (const fid of extractSavedDriveFolderIdsFromLinks(target.sharedRow.relatedLinksJson)) {
            preferredFolderIdSet.add(fid);
          }
        }
        const preferredFolderIds = Array.from(preferredFolderIdSet);

        const otherStudentNormalizedNames = new Set<string>();
        for (const s of allStudentsInClass) {
          if (s.studentId === target.studentId) continue;
          const otherNorm = normalizeFolderTitle(s.fullName);
          if (otherNorm && otherNorm !== normName) {
            otherStudentNormalizedNames.add(otherNorm);
          }
        }

        const studentDriveFolderId = await findOrCreateDriveSubfolder(
          page,
          classDriveFolderId,
          targetStudentFolderName,
          startStopEpoch,
          {
            preferredFolderIds,
            otherStudentNormalizedNames,
          }
        );

        // J02: In `zip_bundle` mode with an explicit `sessionNumber` (12/13/14), resolve or create
        // a dedicated session subfolder (`Buổi 12` / `Buổi 13` / `Buổi 14`) inside `studentDriveFolderId`.
        // Falls back cleanly to `studentDriveFolderId` when the Drive UI has no `New folder` option.
        let targetDriveFolderId = studentDriveFolderId;
        if (effectiveUploadMode === "zip_bundle" && options.sessionNumber) {
          const savedSessMeta = parseSpckSessionDriveUploadMeta(
            target.sessionRow?.driveUploadMetaJson
          );
          const preferredSessionFolderIds =
            savedSessMeta &&
            savedSessMeta.studentDriveFolderId === studentDriveFolderId &&
            savedSessMeta.targetDriveFolderId !== studentDriveFolderId
              ? [savedSessMeta.targetDriveFolderId]
              : [];
          const resolvedSessionSub = await tryResolveOrCreateSessionSubfolder(
            page,
            studentDriveFolderId,
            options.sessionNumber,
            startStopEpoch,
            {
              preferredSessionFolderIds,
              assertLiveDbStillValid,
            }
          );
          targetDriveFolderId = resolvedSessionSub.targetDriveFolderId;
        }

        const preUploadDigestInfo = computeStudentFolderContentDigest(
          target.localFolderPath
        );

        // J03: Live-verified skip-unchanged (ONLY after confirming parent, target folder, digest,
        // and live remote presence of EVERY previously uploaded file for this session on Drive!)
        const liveSkipRes = await SpckDriveUploader.verifySessionSkipUnchangedOnLiveDrive({
          page,
          normalizedClassId,
          target,
          options,
          inputFolderId,
          classDriveFolderId,
          studentDriveFolderId,
          targetDriveFolderId,
          effectiveUploadMode,
          pinnedFolderKey,
          preUploadDigestInfo,
          startStopEpoch,
          assertLiveDbStillValid,
          onWarnLog: logStudentWarn,
        });
        if (liveSkipRes) {
          if (liveSkipRes.driveFolderUrl) {
            SpckDriveUploader.syncTargetSessionDriveLinkOnFastSkip(
              normalizedClassId,
              target,
              liveSkipRes.driveFolderUrl,
              options
            );
          }
          successCount++;
          skippedUnchangedCount++;
          results.push(liveSkipRes);
          continue;
        }

        const priorSessionReceipt = parseSpckSessionDriveUploadMeta(
          target.sessionRow?.driveUploadMetaJson
        );
        const sessionCleanupContext = collectSessionDriveCleanupContext(
          normalizedClassId,
          target.studentId,
          options.sessionNumber,
          targetDriveFolderId,
          fullName
        );
        const zipUploadRes = await uploadStudentZipBundleToDrive(
          page,
          targetDriveFolderId,
          target.localFolderPath,
          target.studentId,
          fullName,
          {
            sessionNumber: options.sessionNumber,
            startStopEpoch,
            assertLiveDbStillValid,
            onWarnLog: logStudentWarn,
            sessionCleanupContext,
            hasPriorSessionReceipt: Boolean(priorSessionReceipt),
          }
        );
        const uploadedFilesCount = zipUploadRes.uploadedFilesCount;
        const zipFileName = zipUploadRes.zipFileName;
        const standaloneMediaCount = zipUploadRes.standaloneMediaCount;
        const packagedDigestFromUpload = zipUploadRes.packagedDigest;
        const uploadedDriveItems: SpckSessionDriveUploadedFile[] =
          zipUploadRes.uploadedDriveItems;

        assertDriveNotStopped(startStopEpoch);
        const targetDriveUrl = `https://drive.google.com/drive/folders/${targetDriveFolderId}`;

        const postUploadDigestInfo = computeStudentFolderContentDigest(
          target.localFolderPath
        );
        const expectedUploadedDigest =
          packagedDigestFromUpload !== undefined
            ? packagedDigestFromUpload
            : (preUploadDigestInfo.filesCount ?? 1) > 0
            ? preUploadDigestInfo.digest
            : "";
        // J05: Fail closed if local files changed before commit — never save Drive link or report SUCCESS for stale content.
        if (
          !expectedUploadedDigest ||
          !postUploadDigestInfo.readableDirectory ||
          postUploadDigestInfo.filesCount <= 0 ||
          postUploadDigestInfo.digest !== expectedUploadedDigest
        ) {
          throw new Error(
            `[Local Folder Modified] Tệp trong thư mục bài làm của '${fullName}' đã thay đổi trong lúc tải lên Google Drive — chưa gắn link và chưa ghi nhận thành công. Vui lòng bấm tải lại để nộp phiên bản mới nhất.`
          );
        }
        const verifiedPreppedDigest = expectedUploadedDigest;

        const serializedDriveUploadMeta = options.sessionNumber
          ? JSON.stringify({
              version: 2,
              classId: normalizedClassId,
              studentId: target.studentId,
              sessionNumber: options.sessionNumber,
              parentDriveFolderId: inputFolderId,
              classDriveFolderId,
              studentDriveFolderId,
              targetDriveFolderId,
              targetDriveFolderUrl: targetDriveUrl,
              uploadedFileIds: uploadedDriveItems.map((it) => it.id),
              uploadedFileNames: uploadedDriveItems.map((it) => it.name),
              uploadedFiles: uploadedDriveItems,
              localFolderPath: target.localFolderPath,
              folderDigest: verifiedPreppedDigest,
              uploadMode: effectiveUploadMode,
              uploadedAt: new Date().toISOString(),
              expectedUploadCount: zipUploadRes.expectedUploadCount,
              hadAmbiguousCollision: zipUploadRes.hadAmbiguousCollision,
              expectedStandaloneMediaNames: zipUploadRes.expectedStandaloneMediaNames,
            } satisfies SpckSessionDriveUploadMeta)
          : undefined;

        // I11 / I13 / I16 / J02 / J03: Commit Drive link & per-session Drive metadata atomically inside BEGIN IMMEDIATE:
        // - Re-verify live student active status, confirmation, folder path, and draftVersion/draftSeq.
        // - Update `spck_uploads` ONLY when this upload matches `spck_uploads.localFolderPath`.
        // - Update ONLY `options.sessionNumber`'s `relatedLinksJson` & `driveUploadMetaJson` — NEVER overwrite other sessions!
        runImmediateTransaction(getDb(), () => {
          assertLiveDbStillValid("commit");

          let nextSharedRecord: SpckUploadRecord | null = null;
          if (!target.isSessionFolderDivergentFromShared) {
            const latestDbRecord = spckUploadRepo.findOne(
              normalizedClassId,
              target.studentId
            );
            if (
              !latestDbRecord ||
              normalizeLocalFolderKey(latestDbRecord.localFolderPath) !== pinnedFolderKey
            ) {
              throw new Error(
                `Bản ghi SPCK của '${fullName}' đã thay đổi thư mục trong lúc tải lên Google Drive. Đã hủy cập nhật link.`
              );
            }
            const updatedSharedLinksJson = buildUpdatedDriveLinksJson(
              latestDbRecord.relatedLinksJson,
              fullName,
              targetDriveUrl
            );
            nextSharedRecord = {
              ...latestDbRecord,
              relatedLinksJson: updatedSharedLinksJson,
              lastPreppedFolderDigest: verifiedPreppedDigest,
              lastDriveUploadedDigest: verifiedPreppedDigest,
            };
          }

          let sessionUpdatePayload: {
            sessionNumber: SpckSessionNumber;
            expectedVersion: number;
            relatedLinksJson: string;
          } | null = null;

          if (options.sessionNumber && shouldSyncTargetSession) {
            const liveSess = spckSessionRepo.findOne(
              normalizedClassId,
              target.studentId,
              options.sessionNumber
            );
            if (
              liveSess &&
              !liveSess.lastVerifiedAt &&
              liveSess.draftStatus !== "VERIFIED" &&
              liveSess.draftStatus !== "SAVING" &&
              !(options.allowDemoteApprovedSession === false && liveSess.draftStatus === "APPROVED")
            ) {
              const updatedSessLinksJson = buildUpdatedDriveLinksJson(
                liveSess.relatedLinksJson,
                fullName,
                targetDriveUrl
              );
              sessionUpdatePayload = {
                sessionNumber: options.sessionNumber,
                expectedVersion: liveSess.draftVersion,
                relatedLinksJson: updatedSessLinksJson,
              };
            }
          }

          if (nextSharedRecord) {
            // Rule 4: Do NOT recompute contentHash here; if relatedLinksJson changed,
            // spckUploadRepo.upsert automatically downgrades APPROVED/VERIFIED -> WAITING_APPROVAL
            spckUploadRepo.upsert(nextSharedRecord);
          }

          if (sessionUpdatePayload) {
            const savedSess = spckSessionRepo.saveSessionDraft({
              classId: normalizedClassId,
              studentId: target.studentId,
              sessionNumber: sessionUpdatePayload.sessionNumber,
              expectedVersion: sessionUpdatePayload.expectedVersion,
              relatedLinksJson: sessionUpdatePayload.relatedLinksJson,
              driveUploadMetaJson: serializedDriveUploadMeta,
              updateSharedPool: false,
            });
            if (savedSess.conflict) {
              throw new Error(
                `Bản nháp Buổi ${sessionUpdatePayload.sessionNumber} của '${fullName}' bị xung đột phiên bản khi gắn link Google Drive — đã hủy cập nhật.`
              );
            }
          } else if (options.sessionNumber && serializedDriveUploadMeta) {
            // Preserve `draftVersion`, `draftStatus`, and `relatedLinksJson` (e.g. `noSync` or
            // already VERIFIED/APPROVED), while still tracking this session's uploaded Drive metadata.
            const existingSessForMeta = spckSessionRepo.findOne(
              normalizedClassId,
              target.studentId,
              options.sessionNumber
            );
            if (existingSessForMeta || shouldSyncTargetSession) {
              spckSessionRepo.updateDriveUploadMeta(
                normalizedClassId,
                target.studentId,
                options.sessionNumber,
                serializedDriveUploadMeta
              );
            }
          } else if (!options.sessionNumber && options.syncAllUnverifiedSessions) {
            // Unscoped call with `syncAllUnverifiedSessions`: ONLY update unverified sessions
            // that point to the SAME folder, and ONLY update `relatedLinksJson`.
            for (const slot of [12, 13, 14] as const) {
              const liveSess = spckSessionRepo.findOne(
                normalizedClassId,
                target.studentId,
                slot
              );
              if (
                !liveSess ||
                liveSess.lastVerifiedAt ||
                liveSess.draftStatus === "VERIFIED" ||
                liveSess.draftStatus === "SAVING" ||
                liveSess.draftStatus === "APPROVED"
              ) {
                continue;
              }
              if (normalizeLocalFolderKey(liveSess.localFolderPath) !== pinnedFolderKey) {
                continue;
              }
              const updatedSlotLinksJson = buildUpdatedDriveLinksJson(
                liveSess.relatedLinksJson,
                fullName,
                targetDriveUrl
              );
              spckSessionRepo.saveSessionDraft({
                classId: normalizedClassId,
                studentId: target.studentId,
                sessionNumber: slot,
                expectedVersion: liveSess.draftVersion,
                relatedLinksJson: updatedSlotLinksJson,
                updateSharedPool: false,
              });
            }
          }
        });

        jobLogRepo.add({
          jobId,
          jobType: "SPCK_DRIVE_UPLOAD",
          classId: normalizedClassId,
          studentId: target.studentId,
          level: "SUCCESS",
          message:
            effectiveUploadMode === "zip_bundle" && zipFileName
              ? `Đã đóng gói '${zipFileName}' (${uploadedFilesCount} file${
                  standaloneMediaCount ? ` + ${standaloneMediaCount} Slide/Video lẻ` : ""
                }) của '${fullName}' lên Google Drive (${targetDriveUrl}) và gắn vào Đường dẫn liên quan.`
              : `Đã tải ${uploadedFilesCount} file SPCK của '${fullName}' lên Google Drive (${targetDriveUrl}) và gắn vào Đường dẫn liên quan.`,
          detailsJson: JSON.stringify({
            studentDriveFolderId,
            targetDriveFolderId,
            targetDriveUrl,
            uploadedFilesCount,
            uploadedFileIds: uploadedDriveItems.map((it) => it.id),
            uploadMode: effectiveUploadMode,
            zipFileName,
            standaloneMediaCount,
          }),
        });

        successCount++;
        uploadedStudentsCount++;
        results.push({
          studentId: target.studentId,
          fullName,
          status: "SUCCESS",
          driveFolderId: targetDriveFolderId,
          driveFolderUrl: targetDriveUrl,
          uploadedFilesCount,
          zipFileName,
          standaloneMediaCount,
        });
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        failedCount++;
        jobLogRepo.add({
          jobId,
          jobType: "SPCK_DRIVE_UPLOAD",
          classId: normalizedClassId,
          studentId: target.studentId,
          level: "ERROR",
          message: `Lỗi tải SPCK của '${fullName}' lên Google Drive: ${errMsg}`,
        });
        results.push({
          studentId: target.studentId,
          fullName,
          status: "FAILED",
          uploadedFilesCount: 0,
          errorMessage: errMsg,
        });
      }
    }

    return {
      classId: normalizedClassId,
      parentDriveFolderUrl: rawDriveUrl,
      classDriveFolderUrl,
      totalRequested: targets.length + preRejected.length,
      successCount,
      failedCount,
      uploadedStudentsCount,
      skippedUnchangedCount,
      failedStudentsCount: failedCount,
      results,
    };
  }
}

const MAX_READONLY_DRIVE_DOWNLOAD_BYTES = 20 * 1024 * 1024;

/**
 * Tier 2 fallback: Lists child folders/files inside a Google Drive folder using the
 * shared Persistent BrowserContext (`./playwright-auth`) via `SequentialTaskQueue`.
 * Does NOT require write permission (`+ Mới`), supporting read-only shared folders.
 */
export async function listDriveFolderItemsReadOnlyViaBrowser(
  folderId: string,
  classId?: string
): Promise<Array<{ id: string; name: string; isFolder: boolean }>> {
  const cleanFolderId = extractDriveFolderId(folderId);
  const normalizedClassId = String(classId || "").trim().toUpperCase() || "SPCK";

  return await taskQueue.enqueue<Array<{ id: string; name: string; isFolder: boolean }>>({
    id: `READ_DRIVE_FOLDER_${cleanFolderId}_${Date.now()}`,
    jobType: "CUSTOM",
    classId: normalizedClassId,
    description: `Đọc danh sách ảnh học viên trên Google Drive (${normalizedClassId})`,
    execute: async () => {
      const startStopEpoch = getCurrentDriveStopEpoch();
      assertDriveNotStopped(startStopEpoch);
      const page = await BrowserManager.getInstance().getPage();
      const folderUrl = `https://drive.google.com/drive/folders/${cleanFolderId}`;
      if (!isExactDriveFolderUrl(page.url(), cleanFolderId)) {
        await page.goto(folderUrl, { waitUntil: "domcontentloaded", timeout: 30000 });
        await page.waitForTimeout(2000);
      }

      const mainLocator = page.locator('[role="main"]').first();
      const signInLink = page
        .locator(
          'a[href*="ServiceLogin"], a:has-text("Đăng nhập"), a:has-text("Sign in"), button:has-text("Đăng nhập"), button:has-text("Sign in")'
        )
        .first();

      const waitDeadline = Date.now() + 180_000;
      let broughtToFront = false;
      while (Date.now() < waitDeadline) {
        assertDriveNotStopped(startStopEpoch);
        const curUrl = page.url();
        if (
          curUrl.includes("drive.google.com/drive/") &&
          isExactDriveFolderUrl(curUrl, cleanFolderId) &&
          (await mainLocator.isVisible().catch(() => false))
        ) {
          // Wait briefly for Drive grid entries to mount
          await page.waitForTimeout(1200);
          assertDriveNotStopped(startStopEpoch);
          return await listDriveItemsOnPage(page, cleanFolderId);
        }

        if (
          curUrl.includes("drive.google.com/drive/") &&
          !isExactDriveFolderUrl(curUrl, cleanFolderId) &&
          (await mainLocator.isVisible().catch(() => false))
        ) {
          await page.goto(folderUrl, { waitUntil: "domcontentloaded", timeout: 30000 });
          await page.waitForTimeout(2000);
          continue;
        }

        const needsSignIn =
          curUrl.includes("accounts.google.com") ||
          (await signInLink.isVisible().catch(() => false));
        if (needsSignIn && !broughtToFront) {
          broughtToFront = true;
          await page.bringToFront().catch(() => {});
          if (await signInLink.isVisible().catch(() => false)) {
            await signInLink.click().catch(() => {});
          }
        }

        await page.waitForTimeout(1200);
      }

      throw new Error(
        `Không thể mở thư mục Google Drive (${cleanFolderId}) trên trình duyệt Bot. Vui lòng kiểm tra quyền truy cập hoặc đăng nhập Google.`
      );
    },
  });
}

function isAllowedGoogleDriveDownloadUrl(
  rawUrl: string,
  allowTestHttpLocalhost = false
): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (allowTestHttpLocalhost) {
      if (
        (parsed.protocol === "http:" || parsed.protocol === "https:") &&
        (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost")
      ) {
        return true;
      }
    }
    if (parsed.protocol !== "https:") {
      return false;
    }
    return /^(?:[a-z0-9-]+\.)*(?:google\.com|googleusercontent\.com|gvt1\.com)$/i.test(
      parsed.hostname
    );
  } catch {
    return false;
  }
}

export async function fetchBoundedGoogleDriveBufferWithCookies(
  initialUrl: string,
  getCookiesForUrl: (url: string) => Promise<Array<{ name: string; value: string }>>,
  options?: {
    maxBytes?: number;
    _allowTestHttpLocalhost?: boolean;
    startStopEpoch?: number;
  }
): Promise<Buffer | null> {
  const startStopEpoch = options?.startStopEpoch ?? getCurrentDriveStopEpoch();
  const maxBytes = options?.maxBytes ?? MAX_READONLY_DRIVE_DOWNLOAD_BYTES;
  const allowLocalTest = options?._allowTestHttpLocalhost === true;
  let currentUrl = initialUrl;

  for (let hop = 0; hop < 6; hop++) {
    assertDriveNotStopped(startStopEpoch);
    if (!isAllowedGoogleDriveDownloadUrl(currentUrl, allowLocalTest)) {
      return null;
    }
    const cookies = await getCookiesForUrl(currentUrl).catch(() => []);
    const cookieHeader = cookies
      .filter((c) => c && c.name)
      .map((c) => `${c.name}=${c.value}`)
      .join("; ");

    const resp = await fetch(currentUrl, {
      redirect: "manual",
      signal: AbortSignal.timeout(25_000),
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
        ...(cookieHeader ? { Cookie: cookieHeader } : {}),
      },
    });

    if (
      resp.status === 301 ||
      resp.status === 302 ||
      resp.status === 303 ||
      resp.status === 307 ||
      resp.status === 308
    ) {
      const location = resp.headers.get("location");
      await resp.body?.cancel().catch(() => {});
      if (!location) return null;
      currentUrl = new URL(location, currentUrl).toString();
      continue;
    }

    if (!resp.ok) {
      await resp.body?.cancel().catch(() => {});
      return null;
    }

    const ctype = String(resp.headers.get("content-type") || "").toLowerCase();
    if (ctype.includes("text/html") || ctype.includes("svg")) {
      await resp.body?.cancel().catch(() => {});
      return null;
    }

    const contentLen = Number(resp.headers.get("content-length") || 0);
    if (Number.isFinite(contentLen) && contentLen > maxBytes) {
      await resp.body?.cancel().catch(() => {});
      return null;
    }

    if (resp.body && typeof resp.body.getReader === "function") {
      const reader = resp.body.getReader();
      const chunks: Buffer[] = [];
      let totalBytes = 0;
      while (true) {
        assertDriveNotStopped(startStopEpoch);
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel().catch(() => {});
          return null;
        }
        chunks.push(Buffer.from(value));
      }
      const buf = Buffer.concat(chunks, totalBytes);
      return buf.length > 32 && buf.length <= maxBytes ? buf : null;
    }

    const arr = await resp.arrayBuffer();
    if (arr.byteLength <= 32 || arr.byteLength > maxBytes) {
      return null;
    }
    return Buffer.from(arr);
  }

  return null;
}

/**
 * Tier 2 fallback: Downloads a file buffer (`<= 20 MB`) from Google Drive using
 * the authenticated Persistent BrowserContext (`./playwright-auth`) via `SequentialTaskQueue`
 * with bounded chunked streaming (never buffers oversized unannounced responses).
 */
export async function downloadDriveFileBufferViaBrowser(
  fileId: string,
  classId?: string
): Promise<Buffer | null> {
  const cleanFileId = String(fileId || "").trim();
  if (!cleanFileId || !/^[a-zA-Z0-9_-]{10,120}$/.test(cleanFileId)) {
    return null;
  }
  const normalizedClassId = String(classId || "").trim().toUpperCase() || "SPCK";

  return await taskQueue.enqueue<Buffer | null>({
    id: `DOWNLOAD_DRIVE_FILE_${cleanFileId}_${Date.now()}`,
    jobType: "CUSTOM",
    classId: normalizedClassId,
    description: `Tải ảnh học viên từ Google Drive (${normalizedClassId})`,
    execute: async () => {
      const startStopEpoch = getCurrentDriveStopEpoch();
      assertDriveNotStopped(startStopEpoch);
      const page = await BrowserManager.getInstance().getPage();
      const candidateUrls = [
        `https://drive.google.com/uc?export=download&id=${encodeURIComponent(cleanFileId)}&confirm=t`,
        `https://lh3.googleusercontent.com/d/${encodeURIComponent(cleanFileId)}=s0`,
      ];
      for (const targetUrl of candidateUrls) {
        assertDriveNotStopped(startStopEpoch);
        try {
          const buf = await fetchBoundedGoogleDriveBufferWithCookies(
            targetUrl,
            (u) => page.context().cookies(u),
            { maxBytes: MAX_READONLY_DRIVE_DOWNLOAD_BYTES, startStopEpoch }
          );
          if (buf) {
            return buf;
          }
        } catch (err) {
          if (isEmergencyStopped(startStopEpoch)) {
            throw err;
          }
          // Try next endpoint
        }
      }
      return null;
    },
  });
}
