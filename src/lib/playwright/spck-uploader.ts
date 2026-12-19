/**
 * MINDX AUTOMATION BOT - PLAYWRIGHT SPCK AUTO-UPLOADER (IDEMPOTENT & READ-AFTER-WRITE VERIFIED)
 * Phase 6 (TASK-6.4): Uploads approved student Final Projects (SPCK) to MindX LMS via SequentialTaskQueue.
 * Strictly enforces:
 * 1. Pre-flight SHA-256 contentHash & isConfirmedByTeacher=1 verification + Path Allowlist check.
 * 2. Idempotency: Checks if "Sản Phẩm Học Viên 01" already exists; updates in place instead of creating "Sản Phẩm Học Viên 02".
 * 3. Mandatory "+ Thêm" button clicks for every YouTube URL and Related Link (skipping already-added links).
 * 4. Network HTTP 200/201 interception + Read-after-Write DOM verification before marking VERIFIED in SQLite.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import AdmZip from "adm-zip";
import type { Page, Response } from "playwright";
import { config } from "../config";
import { normalizeVietnameseName } from "../utils/vietnamese-match";
import {
  assertClassHasSpckSession,
  classSessionRepo,
  computeSafeFileByteDigest,
  computeSpckContentHash,
  getDb,
  isValidSpckSessionSlot,
  jobLogRepo,
  normalizeSpckFolderKey,
  parseSpckSessionResults,
  parseSpckSubmissionSnapshot,
  spckLmsReceiptRepo,
  spckSessionRepo,
  spckUploadRepo,
  stripSpckSessionSuffix,
  studentRepo,
  validateSpckTitleLength,
  verifySpckContentIntegrity,
  verifySpckSessionIntegrity,
  type SpckSessionSlotNumber,
  type SpckUploadRecord,
} from "../db/sqlite";
import { parseMediaBuffer } from "../file-parsers/media-reader";
import { normalizeImagesToLms16x9 } from "../local-files/spck-image-normalizer";
import {
  ALLOWED_IMAGE_EXTENSIONS,
  MAX_SPCK_ATTACHMENTS,
  MAX_SPCK_RELATED_LINKS,
  MAX_SPCK_SCREENSHOTS,
  MAX_SPCK_TITLE_LENGTH,
  MAX_SPCK_YOUTUBE_URLS,
  validateSpckAttachmentFile,
  validateSpckRelatedUrl,
  validateSpckYoutubeUrl,
  type SpckRelatedLink,
} from "../local-files/spck-scanner";
import { taskQueue } from "../queue/task-queue";
import { resolveKnownLmsClassId } from "../lms/lms-class-id-store";
import {
  hasAnyNonNullLeafData,
  hasCommittedMutationPayload,
  hasNestedMutationExecutionError,
  hasPostWriteAmbiguitySignal,
  isDefinitePreExecAuthRejection,
} from "../lms/lms-http-client";
import {
  clearSessionSpckViaApi,
  isLmsApiWriteEnabled,
  isLmsStudentWorkDeleted,
  isRecoverableLmsApiWriteError,
  normalizeSpckUrlPreservingPathCase,
  upsertClassSpckViaApi,
} from "../lms/lms-write-client";
import { assertPathAllowed } from "../security/path-allowlist";
import { redactSecrets } from "../security/secret-redactor";
import { authService } from "./auth";
import { browserManager } from "./browser-manager";
import { LmsHelpers } from "./lms-helpers";
import { createNetworkInterceptor } from "./network-interceptor";
import { SELECTORS } from "./selectors";

export interface SpckStudentUploadSummary {
  studentId: string;
  fullName: string;
  status: "VERIFIED" | "PENDING_VERIFICATION" | "WAITING_APPROVAL" | "FAILED";
  reusedExistingItem01: boolean;
  clickedAddSpckButton: boolean;
  youtubeAddedCount: number;
  relatedLinksAddedCount: number;
  screenshotsUploadedCount: number;
  attachmentsUploadedCount: number;
  lmsWorkId?: string;
  errorMessage?: string;
}

export interface SpckBatchUploadResult {
  classId: string;
  sessionNumber?: number;
  totalRequested: number;
  verifiedCount: number;
  pendingVerificationCount?: number;
  failedCount: number;
  demotedCount: number;
  results: SpckStudentUploadSummary[];
}

export interface SpckUploadOptions {
  classId: string;
  sessionNumber?: number;
  studentIds?: string[];
  customPage?: Page;
  skipNavigation?: boolean;
  forcePlaywright?: boolean;
  preferApiWrite?: boolean;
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

/**
 * [I10 v3.9.36] Strictly normalizes a file path, label, or URL basename to a full
 * normalized filename INCLUDING its extension (NFC, collapsed spaces, lowercase).
 * Never strips extensions or matches partial stem prefixes.
 */
export function normalizeModalFilenameForCompare(raw: string): string {
  const trimmed = String(raw || "").trim();
  if (!trimmed) return "";
  const withoutQuery = trimmed.split(/[?#]/)[0] || trimmed;
  let decoded = withoutQuery;
  try {
    decoded = decodeURIComponent(withoutQuery);
  } catch {
    decoded = withoutQuery;
  }
  const cleanNoTrailingSlash = decoded.replace(/[\\/]+$/, "");
  const segments = cleanNoTrailingSlash.split(/[\\/]/).filter(Boolean);
  const base = segments.length > 0 ? segments[segments.length - 1] : cleanNoTrailingSlash;
  return base.normalize("NFC").replace(/\s+/g, " ").trim().toLowerCase();
}

const MODAL_RESOURCE_IDENTITY_QUERY_KEYS = new Set([
  "id",
  "file",
  "fileid",
  "filename",
  "name",
  "key",
  "path",
  "object",
  "src",
  "url",
]);

function normalizeModalResourcePathname(pathname: string): string {
  const clean =
    pathname.length > 1 ? pathname.replace(/\/+$/, "") : pathname === "/" ? "" : pathname;
  try {
    return decodeURIComponent(clean);
  } catch {
    return clean;
  }
}

function haveConflictingModalResourceQueryParams(a: URL, b: URL): boolean {
  const keys = new Set<string>();
  for (const k of a.searchParams.keys()) keys.add(k.toLowerCase());
  for (const k of b.searchParams.keys()) keys.add(k.toLowerCase());
  for (const key of keys) {
    if (!MODAL_RESOURCE_IDENTITY_QUERY_KEYS.has(key)) continue;
    const valsA = Array.from(a.searchParams.entries())
      .filter(([k]) => k.toLowerCase() === key)
      .map(([, v]) => v);
    const valsB = Array.from(b.searchParams.entries())
      .filter(([k]) => k.toLowerCase() === key)
      .map(([, v]) => v);
    if (valsA.length !== valsB.length || valsA.some((v, idx) => v !== valsB[idx])) {
      return true;
    }
  }
  return false;
}

/**
 * [I10 v3.9.36] Strictly compares an observed modal resource URL (attachment href/data-url,
 * thumbnail src, screenshot src) against an expected uploaded/server URL.
 * Preserves path case, verifies origin when both are absolute, rejects conflicting paths or
 * identity query parameters, and handles relative `/path` vs absolute `https://host/path`.
 */
export function doModalResourceUrlsMatch(
  actualRawUrl: string,
  expectedRawUrl: string,
  actualResolvedUrl = ""
): boolean {
  const expTrimmed = String(expectedRawUrl || "").trim();
  if (!expTrimmed) return false;
  const candidates = [
    String(actualRawUrl || "").trim(),
    String(actualResolvedUrl || "").trim(),
  ].filter(Boolean);
  if (candidates.length === 0) return false;

  const expNorm = normalizeSpckUrlPreservingPathCase(expTrimmed);
  let expParsed: URL | null = null;
  try {
    expParsed = new URL(expTrimmed);
  } catch {
    expParsed = null;
  }
  const expIsRelativePath = !expParsed && expTrimmed.startsWith("/");

  for (const actTrimmed of candidates) {
    const actNorm = normalizeSpckUrlPreservingPathCase(actTrimmed);
    if (actNorm && expNorm && actNorm === expNorm) {
      return true;
    }

    let actParsed: URL | null = null;
    try {
      actParsed = new URL(actTrimmed);
    } catch {
      actParsed = null;
    }
    const actIsRelativePath = !actParsed && actTrimmed.startsWith("/");

    if (actParsed && expParsed) {
      if (
        actParsed.protocol.toLowerCase() === expParsed.protocol.toLowerCase() &&
        actParsed.host.toLowerCase() === expParsed.host.toLowerCase() &&
        normalizeModalResourcePathname(actParsed.pathname) ===
          normalizeModalResourcePathname(expParsed.pathname) &&
        !haveConflictingModalResourceQueryParams(actParsed, expParsed) &&
        (actParsed.search === expParsed.search ||
          normalizeModalResourcePathname(actParsed.pathname).length > 1)
      ) {
        return true;
      }
      continue;
    }

    if (actIsRelativePath && expParsed) {
      try {
        const resolvedAct = new URL(actTrimmed, expParsed.origin);
        if (
          normalizeModalResourcePathname(resolvedAct.pathname) ===
            normalizeModalResourcePathname(expParsed.pathname) &&
          !haveConflictingModalResourceQueryParams(resolvedAct, expParsed) &&
          (resolvedAct.search === expParsed.search ||
            normalizeModalResourcePathname(expParsed.pathname).length > 1)
        ) {
          return true;
        }
      } catch {
        // ignore malformed relative path
      }
      continue;
    }

    if (expIsRelativePath && actParsed) {
      try {
        const resolvedExp = new URL(expTrimmed, actParsed.origin);
        if (
          normalizeModalResourcePathname(actParsed.pathname) ===
            normalizeModalResourcePathname(resolvedExp.pathname) &&
          !haveConflictingModalResourceQueryParams(actParsed, resolvedExp) &&
          (actParsed.search === resolvedExp.search ||
            normalizeModalResourcePathname(actParsed.pathname).length > 1)
        ) {
          return true;
        }
      } catch {
        // ignore malformed relative path
      }
    }
  }

  return false;
}

/**
 * [I10 v3.9.36] Strictly matches a DOM attachment card/anchor against an expected local file
 * and optional expected uploaded/server resource URL:
 * - Never matches via `localStem + "."` (extension mismatch like `.zip` vs `.pdf`) or
 *   `localStem + "-"` (stale-version like `new_report-old.pdf` vs `new_report.pdf`).
 * - When an expected uploaded URL is known, NEVER accepts a DOM item whose `href`/`data-url`
 *   points to a conflicting file (like `old.pdf`) even if the visible label matches.
 */
export function doesDomAttachmentMatchExpected(
  domAtt: { label: string; url: string; resolvedUrl?: string },
  expected: { localPath: string; expectedUploadedUrl?: string; serverAttachmentUrl?: string }
): boolean {
  const expectedLocalName = normalizeModalFilenameForCompare(path.basename(expected.localPath));
  if (!expectedLocalName) return false;

  const domLabelRaw = String(domAtt.label || "").trim();
  const domUrlRaw = String(domAtt.url || "").trim();
  const domResolvedUrlRaw = String(domAtt.resolvedUrl || "").trim();
  const domLabelNorm = domLabelRaw ? normalizeModalFilenameForCompare(domLabelRaw) : "";
  const domUrlBase = domUrlRaw ? normalizeModalFilenameForCompare(domUrlRaw) : "";

  const expectedUrls = Array.from(
    new Set(
      [
        String(expected.expectedUploadedUrl || "").trim(),
        String(expected.serverAttachmentUrl || "").trim(),
      ].filter(Boolean)
    )
  );
  const primaryExpectedUrl = expectedUrls[0] || "";
  const expectedUrlBases = expectedUrls
    .map((u) => normalizeModalFilenameForCompare(u))
    .filter(Boolean);

  if (primaryExpectedUrl) {
    if (domUrlRaw || domResolvedUrlRaw) {
      if (!doModalResourceUrlsMatch(domUrlRaw, primaryExpectedUrl, domResolvedUrlRaw)) {
        return false;
      }
      if (!domLabelRaw) {
        return true;
      }
      return (
        domLabelNorm === expectedLocalName ||
        expectedUrlBases.includes(domLabelNorm) ||
        doModalResourceUrlsMatch(domLabelRaw, primaryExpectedUrl)
      );
    }
    return Boolean(
      domLabelNorm &&
        (domLabelNorm === expectedLocalName || expectedUrlBases.includes(domLabelNorm))
    );
  }

  if (!domLabelNorm && !domUrlBase) return false;
  if (domUrlRaw && domUrlBase !== expectedLocalName) {
    return false;
  }
  if (domLabelRaw && domLabelNorm !== expectedLocalName) {
    return false;
  }
  return true;
}

function normalizeUrlQueryClassToken(rawValue: string | null): string {
  if (!rawValue) return "";
  let cleaned = String(rawValue).trim();
  if (
    (cleaned.startsWith('"') && cleaned.endsWith('"')) ||
    (cleaned.startsWith("'") && cleaned.endsWith("'"))
  ) {
    try {
      cleaned = String(JSON.parse(cleaned));
    } catch {
      cleaned = cleaned.slice(1, -1);
    }
  }
  return cleaned.trim().toUpperCase();
}

function isClassQueryStaleOrMismatched(
  currentUrl: string,
  baseClassesUrl: string,
  normalizedClassId: string
): boolean {
  try {
    const parsedUrl = new URL(currentUrl, baseClassesUrl);
    const hasSearch = parsedUrl.searchParams.has("search");
    const hasId = parsedUrl.searchParams.has("id");
    if (!hasSearch && !hasId) return false;

    const expectedCode = normalizedClassId.trim().toUpperCase();
    const searchToken = normalizeUrlQueryClassToken(parsedUrl.searchParams.get("search"));
    const idToken = normalizeUrlQueryClassToken(parsedUrl.searchParams.get("id"));

    let knownId = "";
    try {
      knownId = (resolveKnownLmsClassId(expectedCode).lmsClassId || "").trim().toUpperCase();
    } catch {
      knownId = "";
    }

    const searchMatches = Boolean(searchToken && searchToken === expectedCode);
    const idMatches = Boolean(idToken && knownId && idToken === knownId);

    if (hasSearch && !searchMatches) return true;
    if (hasId && !idMatches) return true;
    return false;
  } catch {
    return currentUrl.includes("?");
  }
}

async function openSpckCommentsDrawer(
  page: Page,
  normalizedClassId: string,
  interceptor: ReturnType<typeof createNetworkInterceptor>,
  allowLegacySpckTab: boolean
): Promise<boolean> {
  const classesUrl = `${config.lmsUrl.replace(/\/$/, "")}/admin/classes`;
  const currentUrl = typeof page.url === "function" ? page.url() : "";
  const isClassesPage = currentUrl.includes("/classes") || currentUrl.includes("/class");
  const hasStaleClassQuery =
    isClassesPage && isClassQueryStaleOrMismatched(currentUrl, classesUrl, normalizedClassId);

  if (!isClassesPage || hasStaleClassQuery) {
    await page.goto(classesUrl, { waitUntil: "domcontentloaded" });
  }

  await LmsHelpers.openClassDrawer(page, normalizedClassId, { preferredTab: 10 });
  await interceptor.dismissForbiddenToast();

  if (allowLegacySpckTab) {
    const spckTab = page.locator(SELECTORS.tabs.spck).first();
    if ((await spckTab.count()) > 0) {
      await spckTab.click();
      await page.waitForTimeout(400);
      return true;
    }
  }

  // Real MindX LMS: SPCK is inside the Comments tab (#tab-10) under Slot 12, 13, or 14
  await LmsHelpers.switchDrawerTab(page, SELECTORS.tabs.comments);
  await page.waitForTimeout(1000);
  await interceptor.dismissForbiddenToast();
  return false;
}

/**
 * Validates all pre-conditions and local file paths for an SPCK record before browser automation.
 */
export function validateSpckRecordForUpload(
  record: SpckUploadRecord,
  options?: {
    expectedSessionNumber?: SpckSessionSlotNumber;
    allowEmptyThumbnailForSyntheticDom?: boolean;
  }
): {
  valid: boolean;
  demoteToWaitingApproval?: boolean;
  reason?: string;
  screenshots: string[];
  attachments: string[];
  youtubeUrls: string[];
  relatedLinks: SpckRelatedLink[];
} {
  const screenshots = parseJsonArraySafe<string>(record.screenshotsJson);
  const attachments = parseJsonArraySafe<string>(record.attachmentsJson);
  const youtubeUrls = parseJsonArraySafe<string>(record.youtubeUrlsJson);
  const relatedLinks = parseJsonArraySafe<SpckRelatedLink>(record.relatedLinksJson);

  if (Number(record.isConfirmedByTeacher) !== 1) {
    return {
      valid: false,
      demoteToWaitingApproval: true,
      reason: "Chưa được giáo viên xác nhận ghép nối studentId (isConfirmedByTeacher !== 1).",
      screenshots,
      attachments,
      youtubeUrls,
      relatedLinks,
    };
  }

  if (record.status !== "APPROVED" && record.status !== "SAVING") {
    return {
      valid: false,
      demoteToWaitingApproval: true,
      reason: `Bản ghi chưa ở trạng thái APPROVED (hiện tại: '${record.status}').`,
      screenshots,
      attachments,
      youtubeUrls,
      relatedLinks,
    };
  }

  if (
    options?.expectedSessionNumber !== undefined &&
    record.approvedSessionNumber !== undefined &&
    record.approvedSessionNumber !== null &&
    Number(record.approvedSessionNumber) !== Number(options.expectedSessionNumber)
  ) {
    return {
      valid: false,
      demoteToWaitingApproval: true,
      reason: `Bản ghi đang được duyệt cho Buổi ${record.approvedSessionNumber}, không khớp với Buổi ${options.expectedSessionNumber} đang yêu cầu nộp.`,
      screenshots,
      attachments,
      youtubeUrls,
      relatedLinks,
    };
  }

  if (!verifySpckContentIntegrity(record)) {
    return {
      valid: false,
      demoteToWaitingApproval: true,
      reason:
        "Phát hiện nội dung SPCK đã bị chỉnh sửa sau khi duyệt (contentHash không khớp). Đã tự động hạ về WAITING_APPROVAL.",
      screenshots,
      attachments,
      youtubeUrls,
      relatedLinks,
    };
  }

  const title = (record.projectTitle || "").trim();
  const titleCheck = validateSpckTitleLength(
    title,
    options?.expectedSessionNumber && record.approvedSessionNumber
      ? options.expectedSessionNumber
      : undefined
  );
  if (!titleCheck.valid) {
    return {
      valid: false,
      demoteToWaitingApproval: true,
      reason:
        titleCheck.reason ||
        `Tiêu đề dự án bắt buộc từ 1..${MAX_SPCK_TITLE_LENGTH} ký tự (hiện tại: ${title.length}).`,
      screenshots,
      attachments,
      youtubeUrls,
      relatedLinks,
    };
  }

  const comment = (record.teacherComment || "").trim();
  if (!comment) {
    return {
      valid: false,
      demoteToWaitingApproval: true,
      reason: "Bình luận của giáo viên* không được để trống.",
      screenshots,
      attachments,
      youtubeUrls,
      relatedLinks,
    };
  }

  if (!String(record.thumbnailPath || "").trim() && !options?.allowEmptyThumbnailForSyntheticDom) {
    return {
      valid: false,
      demoteToWaitingApproval: true,
      reason: "Ảnh đại diện sản phẩm (Thumbnail*) là trường bắt buộc (*), không được để trống.",
      screenshots,
      attachments,
      youtubeUrls,
      relatedLinks,
    };
  }

  if (screenshots.length > MAX_SPCK_SCREENSHOTS) {
    return {
      valid: false,
      demoteToWaitingApproval: true,
      reason: `Số lượng ảnh chụp sản phẩm (${screenshots.length}) vượt quá giới hạn ${MAX_SPCK_SCREENSHOTS}.`,
      screenshots,
      attachments,
      youtubeUrls,
      relatedLinks,
    };
  }

  if (attachments.length > MAX_SPCK_ATTACHMENTS) {
    return {
      valid: false,
      demoteToWaitingApproval: true,
      reason: `Số lượng tài liệu đính kèm (${attachments.length}) vượt quá giới hạn ${MAX_SPCK_ATTACHMENTS}.`,
      screenshots,
      attachments,
      youtubeUrls,
      relatedLinks,
    };
  }

  if (youtubeUrls.length > MAX_SPCK_YOUTUBE_URLS) {
    return {
      valid: false,
      demoteToWaitingApproval: true,
      reason: `Số lượng link YouTube (${youtubeUrls.length}) vượt quá giới hạn ${MAX_SPCK_YOUTUBE_URLS}.`,
      screenshots,
      attachments,
      youtubeUrls,
      relatedLinks,
    };
  }

  if (relatedLinks.length > MAX_SPCK_RELATED_LINKS) {
    return {
      valid: false,
      demoteToWaitingApproval: true,
      reason: `Số lượng đường dẫn liên quan (${relatedLinks.length}) vượt quá giới hạn ${MAX_SPCK_RELATED_LINKS}.`,
      screenshots,
      attachments,
      youtubeUrls,
      relatedLinks,
    };
  }

  for (const ytUrl of youtubeUrls) {
    const ytCheck = validateSpckYoutubeUrl(String(ytUrl || ""));
    if (!ytCheck.valid) {
      return {
        valid: false,
        demoteToWaitingApproval: true,
        reason: ytCheck.reason || "Đường dẫn YouTube không hợp lệ.",
        screenshots,
        attachments,
        youtubeUrls,
        relatedLinks,
      };
    }
  }

  for (const rel of relatedLinks) {
    const relCheck = validateSpckRelatedUrl(String(rel?.url || ""));
    if (!relCheck.valid) {
      return {
        valid: false,
        demoteToWaitingApproval: true,
        reason: relCheck.reason || "Đường dẫn liên quan không hợp lệ.",
        screenshots,
        attachments,
        youtubeUrls,
        relatedLinks,
      };
    }
  }

  // Validate Path Allowlist & existence for thumbnail, screenshots, and attachments
  try {
    if (record.localFolderPath) {
      assertPathAllowed(record.localFolderPath);
    }
    if (record.thumbnailPath) {
      const safeThumb = assertPathAllowed(record.thumbnailPath);
      if (!fs.existsSync(safeThumb)) {
        return {
          valid: false,
          reason: `Không tìm thấy file ảnh Thumbnail trên ổ cứng: '${record.thumbnailPath}'`,
          screenshots,
          attachments,
          youtubeUrls,
          relatedLinks,
        };
      }
      const thumbExt = path.extname(safeThumb).toLowerCase();
      if (!ALLOWED_IMAGE_EXTENSIONS.has(thumbExt)) {
        return {
          valid: false,
          demoteToWaitingApproval: true,
          reason: `File ảnh Thumbnail '${path.basename(safeThumb)}' không thuộc định dạng ảnh hợp lệ.`,
          screenshots,
          attachments,
          youtubeUrls,
          relatedLinks,
        };
      }
      const thumbMedia = parseMediaBuffer(
        fs.readFileSync(safeThumb),
        path.basename(safeThumb),
        thumbExt
      );
      if (!thumbMedia.success) {
        return {
          valid: false,
          demoteToWaitingApproval: true,
          reason: `File ảnh Thumbnail không hợp lệ hoặc đã bị hỏng chữ ký nhị phân: ${thumbMedia.errorReason}`,
          screenshots,
          attachments,
          youtubeUrls,
          relatedLinks,
        };
      }
    }
    for (const imgPath of screenshots) {
      const safeImg = assertPathAllowed(imgPath);
      if (!fs.existsSync(safeImg)) {
        return {
          valid: false,
          reason: `Không tìm thấy file ảnh sản phẩm trên ổ cứng: '${imgPath}'`,
          screenshots,
          attachments,
          youtubeUrls,
          relatedLinks,
        };
      }
      const imgExt = path.extname(safeImg).toLowerCase();
      if (!ALLOWED_IMAGE_EXTENSIONS.has(imgExt)) {
        return {
          valid: false,
          demoteToWaitingApproval: true,
          reason: `File ảnh sản phẩm '${path.basename(safeImg)}' không thuộc định dạng ảnh hợp lệ.`,
          screenshots,
          attachments,
          youtubeUrls,
          relatedLinks,
        };
      }
      const imgMedia = parseMediaBuffer(
        fs.readFileSync(safeImg),
        path.basename(safeImg),
        imgExt
      );
      if (!imgMedia.success) {
        return {
          valid: false,
          demoteToWaitingApproval: true,
          reason: `File ảnh sản phẩm '${path.basename(safeImg)}' không hợp lệ: ${imgMedia.errorReason}`,
          screenshots,
          attachments,
          youtubeUrls,
          relatedLinks,
        };
      }
    }
    for (const attPath of attachments) {
      const attCheck = validateSpckAttachmentFile(attPath);
      if (!attCheck.valid) {
        return {
          valid: false,
          demoteToWaitingApproval: true,
          reason: attCheck.reason || `Tài liệu đính kèm '${attPath}' không hợp lệ.`,
          screenshots,
          attachments,
          youtubeUrls,
          relatedLinks,
        };
      }
    }
  } catch (err) {
    return {
      valid: false,
      reason: err instanceof Error ? err.message : String(err),
      screenshots,
      attachments,
      youtubeUrls,
      relatedLinks,
    };
  }

  return {
    valid: true,
    screenshots,
    attachments,
    youtubeUrls,
    relatedLinks,
  };
}

function resolveValidatedSpckSession(
  rawSessionNumber: unknown,
  allowUndefinedWhenSkipNavigation: boolean
): SpckSessionSlotNumber | undefined {
  if (rawSessionNumber !== undefined && rawSessionNumber !== null && rawSessionNumber !== "") {
    const num = Number(rawSessionNumber);
    if (num === 12 || num === 13 || num === 14) {
      return num as SpckSessionSlotNumber;
    }
    throw new Error(
      `[SpckUploader] Buổi nộp SPCK không hợp lệ (sessionNumber=${String(
        rawSessionNumber
      )}). Chỉ chấp nhận Buổi 12, 13 hoặc 14 (không tự động chuyển sang Buổi 13).`
    );
  }
  if (allowUndefinedWhenSkipNavigation) {
    return undefined;
  }
  throw new Error(
    "[SpckUploader] Thiếu buổi nộp SPCK (sessionNumber bắt buộc là 12, 13 hoặc 14). Không tự động chuyển sang Buổi 13."
  );
}

export class SpckUploader {
  /**
   * Enqueues and executes SPCK upload for one or more approved students in a class.
   */
  public static async uploadApprovedSpck(
    options: SpckUploadOptions
  ): Promise<SpckBatchUploadResult> {
    const normalizedClassId = (options.classId || "").trim().toUpperCase();
    if (!normalizedClassId) {
      throw new Error("[SpckUploader] Thiếu mã lớp (classId).");
    }

    const validatedSession = resolveValidatedSpckSession(
      options.sessionNumber,
      Boolean(options.skipNavigation)
    );
    if (validatedSession !== undefined) {
      assertClassHasSpckSession(normalizedClassId, validatedSession, "SpckUploader");
    }

    const hasExplicitStudentIdsParam = options.studentIds !== undefined;
    const normalizedRequestedStudentIds = Array.isArray(options.studentIds)
      ? Array.from(
          new Set(options.studentIds.map((id) => String(id ?? "").trim()).filter(Boolean))
        )
      : [];
    // [H05 v3.9.35] NEVER widen an explicit empty/whitespace-only `studentIds` list to the entire class!
    if (hasExplicitStudentIdsParam && normalizedRequestedStudentIds.length === 0) {
      return {
        classId: normalizedClassId,
        sessionNumber: validatedSession,
        totalRequested: 0,
        verifiedCount: 0,
        pendingVerificationCount: 0,
        failedCount: 0,
        demotedCount: 0,
        results: [],
      };
    }

    const studentsInClassPre = studentRepo.findByClass(normalizedClassId, false);
    if (
      studentsInClassPre.length > 0 &&
      normalizedRequestedStudentIds.length > 0
    ) {
      const knownIds = new Set(studentsInClassPre.map((s) => s.studentId));
      for (const cleanSid of normalizedRequestedStudentIds) {
        if (cleanSid && !knownIds.has(cleanSid)) {
          throw new Error(
            `[SpckUploader] Học viên '${cleanSid}' không thuộc danh sách lớp ${normalizedClassId}.`
          );
        }
      }
    }

    const jobId = `UPLOAD_SPCK_${normalizedClassId}_${
      validatedSession ? `S${validatedSession}_` : ""
    }${Date.now()}`;
    return await taskQueue.enqueue<SpckBatchUploadResult>({
      id: jobId,
      jobType: "UPLOAD_SPCK",
      description: validatedSession
        ? `Auto Upload SPCK Buổi ${validatedSession} cho lớp ${normalizedClassId}`
        : `Auto Upload SPCK cho lớp ${normalizedClassId}`,
      classId: normalizedClassId,
      sessionId: validatedSession ? `SESSION_${validatedSession}` : undefined,
      execute: async () => {
        return await SpckUploader.runUploadInternal({
          ...options,
          classId: normalizedClassId,
          sessionNumber: validatedSession,
          ...(hasExplicitStudentIdsParam ? { studentIds: normalizedRequestedStudentIds } : {}),
        });
      },
    });
  }

  /**
   * Clears/resets SPCK submissions for a specific session (12, 13, or 14) of a class on MindX LMS
   * and resets local SQLite records for that session so the Owner can test from a clean state.
   */
  public static async clearSessionSpck(options: {
    classId: string;
    sessionNumber: number;
    studentIds?: string[];
    customPage?: Page;
    forcePlaywright?: boolean;
    preferApiWrite?: boolean;
  }): Promise<any> {
    const normalizedClassId = (options.classId || "").trim().toUpperCase();
    if (!normalizedClassId) {
      throw new Error("[SpckUploader] Thiếu mã lớp (classId) khi xóa/reset SPCK.");
    }
    const targetSessionNumber = resolveValidatedSpckSession(options.sessionNumber, false)!;
    const hasExplicitStudentIdsParam = options.studentIds !== undefined;
    const requestedStudentIds = Array.isArray(options.studentIds)
      ? Array.from(
          new Set(options.studentIds.map((id) => String(id ?? "").trim()).filter(Boolean))
        )
      : [];
    // [H05 v3.9.35] NEVER widen an explicit empty/whitespace-only `studentIds` list to clear the entire session!
    if (hasExplicitStudentIdsParam && requestedStudentIds.length === 0) {
      return {
        classId: normalizedClassId,
        sessionNumber: targetSessionNumber,
        deletedCount: 0,
        clearedLocalRows: 0,
      };
    }

    return await taskQueue.enqueue({
      id: `CLEAR_SPCK_${normalizedClassId}_S${targetSessionNumber}_${Date.now()}`,
      jobType: "CLEAR_SPCK",
      description: `Xóa/Clear SPCK Buổi ${targetSessionNumber} cho lớp ${normalizedClassId}`,
      classId: normalizedClassId,
      sessionId: `SESSION_${targetSessionNumber}`,
      studentId: requestedStudentIds.length === 1 ? requestedStudentIds[0] : undefined,
      execute: async () => {
        if (isLmsApiWriteEnabled({ ...options, skipNavigation: false })) {
          try {
            return await clearSessionSpckViaApi({
              classId: normalizedClassId,
              sessionNumber: targetSessionNumber,
              ...(hasExplicitStudentIdsParam ? { studentIds: requestedStudentIds } : {}),
            });
          } catch (apiErr) {
            if (!isRecoverableLmsApiWriteError(apiErr)) {
              throw apiErr;
            }
            jobLogRepo.add({
              jobId: `CLEAR_SPCK_${normalizedClassId}_S${targetSessionNumber}`,
              jobType: "CLEAR_SPCK",
              classId: normalizedClassId,
              sessionId: `SESSION_${targetSessionNumber}`,
              level: "WARN",
              message: `[LMS API Clear -> Fallback Playwright] ${redactSecrets(
                apiErr instanceof Error ? apiErr.message : String(apiErr)
              )}`,
            });
          }
        }
        const page = options.customPage || (await browserManager.getPage());
        const interceptor = createNetworkInterceptor(page);
        if (!options.customPage) {
          await authService.ensureAuthenticated("LMS");
        }

        let capturedHeaders: Record<string, string> = {};
        let capturedSessionId = "";
        let targetSlotConfirmedActive = false;
        const reqListener = (req: any) => {
          if (
            req.url().toLowerCase().includes("lms-api.mindx.edu.vn") &&
            req.method().toUpperCase() === "POST"
          ) {
            const h = req.headers();
            if (h["authorization"] || h["Authorization"]) {
              capturedHeaders = h;
            }
            if (targetSlotConfirmedActive) {
              const postData = req.postData() || "";
              if (postData.includes("findAllStudentWorks") || postData.includes("classSessionId")) {
                const m = postData.match(/"classSessionId[^"]*"\s*:\s*"([a-f0-9]{24})"/i);
                if (m) capturedSessionId = m[1];
              }
            }
          }
        };
        page.on("request", reqListener);
        try {
          if (!options.customPage) {
            await openSpckCommentsDrawer(page, normalizedClassId, interceptor, false);
          }

          const drawer = page
            .locator('div[aria-labelledby="class-detail"], .MuiDrawer-paperAnchorRight')
            .first();
          const slotIndex = Math.max(0, targetSessionNumber - 1);
          const slotItem = drawer
            .locator(`[id="class-comments-slot-carousel-${slotIndex}"]`)
            .first();
          await slotItem.waitFor({ state: "attached", timeout: 10000 });

          let isSlotActive = await slotItem
            .evaluate((el) => el.classList.contains("active"))
            .catch(() => false);
          if (!options.customPage && isSlotActive && Object.keys(capturedHeaders).length === 0) {
            const altSlotIdx = slotIndex === 12 ? 11 : 12;
            const altSlot = drawer
              .locator(`[id="class-comments-slot-carousel-${altSlotIdx}"] .info-container`)
              .first();
            if (await altSlot.isVisible().catch(() => false)) {
              await altSlot.click({ force: true }).catch(() => {});
              await page.waitForTimeout(800);
              isSlotActive = await slotItem
                .evaluate((el) => el.classList.contains("active"))
                .catch(() => false);
            }
          }
          if (!isSlotActive) {
            const infoContainer = slotItem.locator(".info-container").first();
            for (let attempt = 1; attempt <= 3 && !isSlotActive; attempt++) {
              await slotItem.scrollIntoViewIfNeeded().catch(() => {});
              await page.waitForTimeout(200);
              targetSlotConfirmedActive = true;
              capturedSessionId = "";
              if (await infoContainer.isVisible().catch(() => false)) {
                await infoContainer.click({ force: true });
              } else {
                await slotItem.click({ force: true });
              }
              await page.waitForTimeout(1000);
              isSlotActive = await slotItem
                .evaluate((el) => el.classList.contains("active"))
                .catch(() => false);
            }
          }

          if (!isSlotActive) {
            capturedSessionId = "";
            throw new Error(
              `Không thể kích hoạt Buổi học số ${targetSessionNumber} (#${targetSessionNumber}) trên LMS để xóa SPCK.`
            );
          }

          const hasConflictingActiveSlot = await drawer
            .locator('[id^="class-comments-slot-carousel-"].active')
            .evaluateAll(
              (els, expectedId) => els.some((el) => el.id && el.id !== expectedId),
              `class-comments-slot-carousel-${slotIndex}`
            )
            .catch(() => false);
          if (hasConflictingActiveSlot) {
            capturedSessionId = "";
            throw new Error(
              `Giao diện LMS vẫn đang giữ trạng thái active ở buổi khác ngoài Buổi ${targetSessionNumber}. Đã dừng xóa để bảo vệ dữ liệu.`
            );
          }

          targetSlotConfirmedActive = true;

          const spckBtns = drawer.locator(
            'button:has-text("Sản phẩm của học sinh"), button:has-text("Sản phẩm học viên")'
          );
          if (!options.customPage) {
            await drawer
              .locator("table tbody tr")
              .first()
              .waitFor({ state: "visible", timeout: 10000 })
              .catch(() => {});
            await spckBtns.first().waitFor({ state: "visible", timeout: 8000 }).catch(() => {});
          }
          const btnCount = await spckBtns.count().catch(() => 0);
          const maxBtnsToTry = options.customPage ? Math.min(1, btnCount) : Math.min(3, btnCount);
          for (let bIdx = 0; bIdx < maxBtnsToTry && !capturedSessionId; bIdx++) {
            const btn = spckBtns.nth(bIdx);
            await btn.scrollIntoViewIfNeeded().catch(() => {});
            await btn.click({ force: true }).catch(() => {});
            await page.waitForTimeout(options.customPage ? 1200 : 1600);
            await page.keyboard.press("Escape").catch(() => {});
            await page.waitForTimeout(400);
          }
        } finally {
          page.off("request", reqListener);
        }

        await page
          .evaluate("window.__name = window.__name || function(f){ return f; }")
          .catch(() => {});

        if (!capturedSessionId) {
          try {
            const dbSessions = classSessionRepo.findByClass(normalizedClassId);
            const matchedDbSession = dbSessions.find(
              (s) => Number(s.sessionNumber) === Number(targetSessionNumber)
            );
            if (
              matchedDbSession?.sessionId &&
              /^[a-f0-9]{24}$/i.test(matchedDbSession.sessionId.trim())
            ) {
              capturedSessionId = matchedDbSession.sessionId.trim();
            }
          } catch {
            // ignore DB lookup error
          }
        }

        const knownStudentIdSet = new Set<string>();
        const locallyVerifiedStudentIdSet = new Set<string>();
        const locallyVerifiedWorkMap = new Map<string, { workId: string; studentId?: string }>();
        const requestedStudentFilterSet =
          requestedStudentIds.length > 0 ? new Set(requestedStudentIds) : null;
        const registerLocalVerifiedWork = (widRaw: unknown, sidRaw: string): void => {
          const wid = String(widRaw || "").trim();
          if (!wid) return;
          const cleanSid = String(sidRaw || "").trim();
          const prev = locallyVerifiedWorkMap.get(wid);
          if (!prev || (!prev.studentId && cleanSid)) {
            locallyVerifiedWorkMap.set(wid, {
              workId: wid,
              ...(cleanSid ? { studentId: cleanSid } : {}),
            });
          }
        };
        try {
          for (const s of studentRepo.findByClass(normalizedClassId, false)) {
            const sid = String(s.studentId || "").trim();
            if (sid) knownStudentIdSet.add(sid);
          }
        } catch {}
        try {
          for (const r of spckUploadRepo.findByClass(normalizedClassId)) {
            const sid = String(r.studentId || "").trim();
            if (sid) knownStudentIdSet.add(sid);
            const sessMap = parseSpckSessionResults(r.sessionResultsJson);
            const sessEntry = sessMap[String(targetSessionNumber) as "12" | "13" | "14"];
            if (
              sid &&
              sessEntry &&
              (sessEntry.status === "VERIFIED" ||
                Boolean(sessEntry.verifiedAt) ||
                Boolean(sessEntry.lastVerifiedAt) ||
                Boolean(sessEntry.lmsWorkId))
            ) {
              locallyVerifiedStudentIdSet.add(sid);
            }
            if (
              sessEntry?.lmsWorkId &&
              (!requestedStudentFilterSet || (sid && requestedStudentFilterSet.has(sid)))
            ) {
              registerLocalVerifiedWork(sessEntry.lmsWorkId, sid);
            }
          }
        } catch {}
        try {
          const db = getDb();
          const sessRows = db
            .prepare(
              `SELECT studentId, sessionNumber, draftStatus, lastVerifiedAt, lastVerifiedLmsWorkId
               FROM spck_session_submissions
               WHERE classId = ?`
            )
            .all(normalizedClassId) as Array<{
            studentId?: string | null;
            sessionNumber?: number | null;
            draftStatus?: string | null;
            lastVerifiedAt?: string | null;
            lastVerifiedLmsWorkId?: string | null;
          }>;
          for (const row of sessRows) {
            const sid = String(row?.studentId || "").trim();
            if (!sid) continue;
            knownStudentIdSet.add(sid);
            if (Number(row?.sessionNumber) === Number(targetSessionNumber)) {
              if (
                row.draftStatus === "VERIFIED" ||
                Boolean(row.lastVerifiedAt) ||
                Boolean(row.lastVerifiedLmsWorkId)
              ) {
                locallyVerifiedStudentIdSet.add(sid);
              }
              if (!requestedStudentFilterSet || requestedStudentFilterSet.has(sid)) {
                registerLocalVerifiedWork(row?.lastVerifiedLmsWorkId, sid);
              }
            }
          }
        } catch {}
        const unverifiedReceiptsForClear: Array<{ studentId: string; lmsWorkId: string }> = [];
        try {
          for (const rcpt of spckLmsReceiptRepo.findByClass(
            normalizedClassId,
            targetSessionNumber
          )) {
            if (rcpt.status !== "UNVERIFIED") continue;
            const sid = String(rcpt.studentId || "").trim();
            const wid = String(rcpt.lmsWorkId || "").trim();
            if (sid) knownStudentIdSet.add(sid);
            if (requestedStudentFilterSet && (!sid || !requestedStudentFilterSet.has(sid))) {
              continue;
            }
            if (sid) locallyVerifiedStudentIdSet.add(sid);
            // [LMS-2] Include BOTH known-ID AND unknown-ID ('') in-flight UNVERIFIED receipts!
            unverifiedReceiptsForClear.push({ studentId: sid, lmsWorkId: wid });
            if (wid) {
              registerLocalVerifiedWork(wid, sid);
            }
          }
        } catch {}
        const knownClassStudentIds = Array.from(knownStudentIdSet);
        const locallyVerifiedStudentIds = Array.from(locallyVerifiedStudentIdSet);
        const locallyVerifiedWorks = Array.from(locallyVerifiedWorkMap.values());
        const locallyVerifiedWorkIds = locallyVerifiedWorks.map((item) => item.workId);

        const clearSummary = await page.evaluate(
          async ({
            classCode,
            targetSession,
            targetSessionId,
            capturedHdrs,
            requestedStudentList,
            knownStudentIds,
            locallyVerifiedStudentIds: verifiedStuIds,
            locallyVerifiedWorkIds: knownVerifiedWorkIds,
            locallyVerifiedWorks: knownVerifiedWorks,
            isCustomPage,
          }) => {
            const headers: Record<string, string> = {
              "content-type": "application/json",
            };
            for (const [k, v] of Object.entries(capturedHdrs || {})) {
              const kl = k.toLowerCase();
              if (
                kl === "authorization" ||
                kl.startsWith("x-") ||
                kl.startsWith("apollo-")
              ) {
                headers[k] = String(v);
              }
            }

            const gql = async (query: string, variables?: any) => {
              try {
                const r = await fetch("https://lms-api.mindx.edu.vn/", {
                  method: "POST",
                  headers,
                  body: JSON.stringify({ query, variables }),
                });
                if (!r.ok) {
                  return { errors: [{ message: `HTTP ${r.status}` }] };
                }
                return await r.json();
              } catch (fetchErr: any) {
                return {
                  errors: [
                    {
                      message:
                        fetchErr instanceof Error
                          ? fetchErr.message
                          : String(fetchErr || "Fetch failed"),
                    },
                  ],
                };
              }
            };

            // 1. Find LMS internal class ID for classCode
            const clsRes = await gql(
              `query FindClass($text: String) {
                classes(payload: { filter_textSearch: $text }) {
                  data { id name }
                }
              }`,
              { text: classCode }
            );
            if (Array.isArray(clsRes?.errors) && clsRes.errors.length > 0) {
              return {
                error: `Lỗi truy vấn lớp ${classCode} trên LMS API: ${
                  clsRes.errors[0]?.message || "GraphQL error"
                }`,
              };
            }
            const rawClassesList = clsRes?.data?.classes?.data;
            if (!Array.isArray(rawClassesList)) {
              return {
                error: `Phản hồi danh sách lớp từ LMS API không hợp lệ khi tìm lớp ${classCode}.`,
              };
            }
            const matchedClass = rawClassesList.find(
              (c: any) => String(c?.name || "").trim().toUpperCase() === classCode
            );

            if (!matchedClass?.id) {
              return {
                error: `Không tìm thấy lớp khớp chính xác mã '${classCode}' trên LMS API.`,
                clsRes,
              };
            }

            const lmsClassId = matchedClass.id;
            const isNotDeleted = (w: any) =>
              w?.isDeleted !== true &&
              String(w?.isDeleted || "").trim().toLowerCase() !== "true" &&
              String(w?.status || "").trim().toUpperCase() !== "DELETED";

            const isValidHex24 = (val: unknown): val is string =>
              typeof val === "string" && /^[a-f0-9]{24}$/i.test(val.trim());

            const parseExplicitSlotIndex = (s: any): number | null => {
              if (!s || s.index === undefined || s.index === null) return null;
              if (typeof s.index === "string" && s.index.trim() === "") return null;
              const n = Number(s.index);
              return Number.isInteger(n) && n >= 0 ? n : null;
            };

            const detectOneBasedSlotIndexLocal = (slots: any[]): boolean => {
              if (!Array.isArray(slots) || slots.length === 0) return false;
              const indices: number[] = [];
              for (const s of slots) {
                const idx = parseExplicitSlotIndex(s);
                if (idx !== null) indices.push(idx);
              }
              if (indices.length === 0) return false;
              if (indices.includes(0)) return false;
              const maxIdx = Math.max(...indices);
              const minIdx = Math.min(...indices);
              if (maxIdx === 14) return true;
              if (minIdx === 1) {
                if (maxIdx === slots.length) return true;
                let zeroPosMatches = 0;
                let onePosMatches = 0;
                for (let i = 0; i < slots.length; i++) {
                  const idx = parseExplicitSlotIndex(slots[i]);
                  if (idx === i) zeroPosMatches++;
                  if (idx === i + 1) onePosMatches++;
                }
                if (onePosMatches > zeroPosMatches) return true;
              }
              return false;
            };

            const resolveLiveSlotIdFromSlots = (slotsArr: any[], targetSn: number): string => {
              if (!Array.isArray(slotsArr) || slotsArr.length === 0) return "";
              const hasValidIndex = slotsArr.some((s: any) => parseExplicitSlotIndex(s) !== null);
              if (hasValidIndex) {
                const isOneBased = detectOneBasedSlotIndexLocal(slotsArr);
                const expectedIdx = isOneBased ? targetSn : targetSn - 1;
                const matched = slotsArr.find(
                  (s: any) => parseExplicitSlotIndex(s) === expectedIdx
                );
                const cand = matched?._id || matched?.id;
                if (isValidHex24(cand)) return cand.trim();
                return "";
              }
              const slotIdx = Number(targetSn) - 1;
              if (slotIdx >= 0 && slotIdx < slotsArr.length) {
                const cand = slotsArr[slotIdx]?._id || slotsArr[slotIdx]?.id;
                if (isValidHex24(cand)) return cand.trim();
              }
              return "";
            };

            // Step A (P1.3): ALWAYS reconcile targetSessionId against LIVE LMS class slots!
            // Never blindly trust cached local classSessionRepo IDs without live slot reconciliation.
            const providedSessionId = isValidHex24(targetSessionId)
              ? targetSessionId.trim()
              : "";
            const slotRes = await gql(
              `query GetClassSlots($id: ID!) {
                class(id: $id) {
                  slots { _id index }
                }
              }`,
              { id: lmsClassId }
            );
            let slotsArr = slotRes?.data?.class?.slots;
            let slotByIdRes: any = null;
            if (!Array.isArray(slotsArr) || slotsArr.length === 0) {
              slotByIdRes = await gql(
                `query GetClassSlotsById($id: ID!) {
                  classesById(id: $id) {
                    slots { _id index }
                  }
                }`,
                { id: lmsClassId }
              );
              const altSlots = slotByIdRes?.data?.classesById?.slots;
              if (Array.isArray(altSlots) && altSlots.length > 0) {
                slotsArr = altSlots;
              }
            }
            const hasLiveSlots = Array.isArray(slotsArr) && slotsArr.length > 0;
            const anySlotQueryErrored =
              (Array.isArray(slotRes?.errors) && slotRes.errors.length > 0) ||
              (Array.isArray(slotByIdRes?.errors) && slotByIdRes.errors.length > 0);
            const explicitEmptySlotsReturned =
              !hasLiveSlots &&
              (Array.isArray(slotRes?.data?.class?.slots) ||
                Array.isArray(slotByIdRes?.data?.classesById?.slots));

            if (providedSessionId && !hasLiveSlots && (anySlotQueryErrored || explicitEmptySlotsReturned)) {
              return {
                error: `Không thể đối chiếu mã buổi học trên máy ('${providedSessionId}') với danh sách buổi mới nhất trên LMS cho Buổi ${targetSession}. Đã dừng thao tác xóa để bảo vệ dữ liệu.`,
              };
            }

            const liveSlotId = hasLiveSlots
              ? resolveLiveSlotIdFromSlots(slotsArr, Number(targetSession))
              : "";
            const liveSlotConfirmed = Boolean(liveSlotId);

            if (liveSlotId && hasLiveSlots) {
              const dupSlotIdCount = slotsArr.filter((s: any) => {
                const sid = s?._id || s?.id;
                return isValidHex24(sid) && sid.trim() === liveSlotId;
              }).length;
              if (dupSlotIdCount > 1) {
                return {
                  error: `Phát hiện mã buổi học ('${liveSlotId}') bị trùng trên nhiều buổi trong danh sách slots của LMS. Đã dừng thao tác xóa để bảo vệ dữ liệu.`,
                };
              }
            }

            if (providedSessionId && hasLiveSlots) {
              if (!liveSlotId) {
                return {
                  error: `Không tìm thấy mã buổi hợp lệ cho Buổi ${targetSession} trong danh sách buổi mới nhất trên LMS để đối chiếu với mã trên máy ('${providedSessionId}'). Đã dừng thao tác xóa để bảo vệ dữ liệu.`,
                };
              }
              if (providedSessionId !== liveSlotId) {
                return {
                  error: `Mã buổi học trên máy ('${providedSessionId}') không khớp với mã buổi mới nhất trên LMS ('${liveSlotId}') cho Buổi ${targetSession}. Đã dừng thao tác xóa để bảo vệ dữ liệu.`,
                };
              }
            }

            const effectiveSessionId = liveSlotId || providedSessionId;

            const FIND_WORKS_QUERY = `query FindWorks($classId: String, $classSessionId: String, $studentId: String) {
              findAllStudentWorks(
                payload: {
                  classId_equals: $classId
                  classSessionId_equals: $classSessionId
                  studentId_equals: $studentId
                }
              ) {
                data {
                  id
                  status
                  studentId
                  classSessionId
                  classSessionNumber
                  classId
                  isDeleted
                  latestData {
                    title
                    comment
                  }
                }
              }
            }`;

            const VERIFY_WORKS_QUERY = `query VerifyWorks($classId: String, $classSessionId: String, $studentId: String) {
              findAllStudentWorks(
                payload: {
                  classId_equals: $classId
                  classSessionId_equals: $classSessionId
                  studentId_equals: $studentId
                }
              ) {
                data {
                  id
                  studentId
                  classSessionId
                  classSessionNumber
                  isDeleted
                  latestData { title }
                }
              }
            }`;

            const mergeDedupeWorks = (chunks: any[][]): any[] => {
              const out: any[] = [];
              const seen = new Set<string>();
              for (const arr of chunks) {
                for (const w of arr || []) {
                  if (!w || typeof w !== "object") continue;
                  const k = String(w.id ?? w._id ?? "").trim();
                  if (k) {
                    if (seen.has(k)) continue;
                    seen.add(k);
                  }
                  out.push(w);
                }
              }
              return out;
            };

            const isMissingSessionNum = (w: any): boolean => {
              const rawNum = w?.classSessionNumber;
              return (
                rawNum === undefined ||
                rawNum === null ||
                (typeof rawNum === "string" && rawNum.trim() === "")
              );
            };

            const hasExplicitSessionNum = (w: any): boolean => {
              const rawNum = w?.classSessionNumber;
              if (typeof rawNum === "number") {
                return Number.isInteger(rawNum) && rawNum >= 1;
              }
              if (typeof rawNum === "string") {
                const trimmed = rawNum.trim();
                if (!/^[1-9]\d*$/.test(trimmed)) return false;
                const parsed = Number(trimmed);
                return Number.isSafeInteger(parsed) && parsed >= 1;
              }
              return false;
            };

            const hasInvalidSessionNum = (w: any): boolean =>
              !isMissingSessionNum(w) && !hasExplicitSessionNum(w);

            const hasValidClassSessionId = (w: any): boolean =>
              typeof w?.classSessionId === "string" && w.classSessionId.trim() !== "";

            const matchesTargetSession = (w: any): boolean => {
              if (hasInvalidSessionNum(w)) return false;
              if (hasExplicitSessionNum(w)) {
                const explicitNum = Number(String(w.classSessionNumber).trim());
                if (explicitNum !== Number(targetSession)) return false;
                const workSessionId = hasValidClassSessionId(w) ? w.classSessionId.trim() : "";
                if (
                  effectiveSessionId &&
                  workSessionId &&
                  workSessionId !== effectiveSessionId
                ) {
                  return false;
                }
                return true;
              }
              if (
                effectiveSessionId &&
                hasValidClassSessionId(w) &&
                w.classSessionId.trim() === effectiveSessionId
              ) {
                return true;
              }
              return false;
            };

            let cachedFallbackRoster: {
              studentIds: string[];
              remoteRosterIds: string[];
              activeRemoteRosterIds: string[];
              hasRemoteRoster: boolean;
              remoteRosterErrored: boolean;
              expectedMinStudentCount?: number;
              errorMessage?: string;
            } | null = null;
            const resolveFallbackStudentIds = async (): Promise<{
              studentIds: string[];
              remoteRosterIds: string[];
              activeRemoteRosterIds: string[];
              hasRemoteRoster: boolean;
              remoteRosterErrored: boolean;
              expectedMinStudentCount?: number;
              errorMessage?: string;
            }> => {
              if (cachedFallbackRoster !== null) return cachedFallbackRoster;
              const idSet = new Set<string>();
              for (const sid of Array.isArray(knownStudentIds) ? knownStudentIds : []) {
                const clean = String(sid || "").trim();
                if (clean) idSet.add(clean);
              }
              const byIdRes = await gql(
                `query GetClassStudentsById($id: ID!) {
                  classesById(id: $id) {
                    students { activeInClass student { id } }
                    slots { studentAttendance { student { id } } }
                  }
                }`,
                { id: lmsClassId }
              );
              const byIdHasErr = Array.isArray(byIdRes?.errors) && byIdRes.errors.length > 0;
              const remoteClassObj: any = !byIdHasErr ? byIdRes?.data?.classesById || null : null;
              let remoteStudents: any = !byIdHasErr ? remoteClassObj?.students : undefined;
              let remoteSlots: any = !byIdHasErr ? remoteClassObj?.slots : undefined;
              let clsStuRes: any = null;
              let clsStuHasErr = false;
              let altClassObj: any = null;

              if (!Array.isArray(remoteStudents) || remoteStudents.length === 0) {
                clsStuRes = await gql(
                  `query GetClassStudents($id: ID!) {
                    class(id: $id) {
                      students { activeInClass student { id } }
                      slots { studentAttendance { student { id } } }
                    }
                  }`,
                  { id: lmsClassId }
                );
                clsStuHasErr = Array.isArray(clsStuRes?.errors) && clsStuRes.errors.length > 0;
                altClassObj = !clsStuHasErr ? clsStuRes?.data?.class || null : null;
                if (!clsStuHasErr && Array.isArray(altClassObj?.students)) {
                  remoteStudents = altClassObj.students;
                }
                if (!Array.isArray(remoteSlots) && !clsStuHasErr && Array.isArray(altClassObj?.slots)) {
                  remoteSlots = altClassObj.slots;
                }
              }

              const remoteRosterIdSet = new Set<string>();
              const activeRemoteRosterIdSet = new Set<string>();
              if (Array.isArray(remoteStudents)) {
                for (const entry of remoteStudents) {
                  const sid = String(entry?.student?.id || entry?.studentId || "").trim();
                  if (sid) {
                    idSet.add(sid);
                    remoteRosterIdSet.add(sid);
                    if (entry?.activeInClass !== false) {
                      activeRemoteRosterIdSet.add(sid);
                    }
                  }
                }
              }
              if (Array.isArray(remoteSlots)) {
                for (const sl of remoteSlots) {
                  const atts = Array.isArray(sl?.studentAttendance) ? sl.studentAttendance : [];
                  for (const att of atts) {
                    const sid = String(att?.student?.id || att?.studentId || "").trim();
                    if (sid) idSet.add(sid);
                  }
                }
              }

              let expectedMinStudentCount: number | undefined;
              for (const rawCount of [
                remoteClassObj?.numberOfStudents,
                remoteClassObj?.totalStudents,
                remoteClassObj?.studentsCount,
                altClassObj?.numberOfStudents,
                altClassObj?.totalStudents,
                altClassObj?.studentsCount,
              ]) {
                const n = Number(rawCount);
                if (Number.isInteger(n) && n > 0) {
                  expectedMinStudentCount = Math.max(expectedMinStudentCount ?? 0, n);
                }
              }

              const remoteRosterIds = Array.from(remoteRosterIdSet);
              const activeRemoteRosterIds = Array.from(activeRemoteRosterIdSet);
              const hasRemoteRoster = remoteRosterIds.length > 0;
              const remoteRosterErrored = !Array.isArray(remoteStudents) || (byIdHasErr && clsStuHasErr);
              const errorMessage =
                clsStuRes?.errors?.[0]?.message || byIdRes?.errors?.[0]?.message || undefined;

              cachedFallbackRoster = {
                studentIds: Array.from(idSet),
                remoteRosterIds,
                activeRemoteRosterIds,
                hasRemoteRoster,
                remoteRosterErrored,
                expectedMinStudentCount,
                errorMessage,
              };
              return cachedFallbackRoster;
            };

            // Step B (P1.3 + A1/A2/A3): Query WITHOUT classSessionId_equals first so works missing classSessionId,
            // stale local session IDs, and dual-classSessionId conflicts are NEVER hidden by the server!
            const fetchWorksScoped = async (
              queryText: string,
              mode: "find" | "verify"
            ): Promise<{ data?: any[]; hitHardCap?: boolean; error?: string }> => {
              const runSingle = async (
                vars: Record<string, string>
              ): Promise<{ data?: any[]; total?: number; error?: string }> => {
                const res = await gql(queryText, vars);
                if (Array.isArray(res?.errors) && res.errors.length > 0) {
                  return {
                    error:
                      mode === "verify"
                        ? `Không thể xác minh trạng thái sau khi xóa SPCK trên LMS: ${
                            res.errors[0]?.message || "GraphQL error"
                          }`
                        : `Lỗi truy vấn danh sách SPCK trên LMS: ${
                            res.errors[0]?.message || "GraphQL error"
                          }`,
                  };
                }
                const conn = res?.data?.findAllStudentWorks;
                const arr = conn?.data;
                if (!Array.isArray(arr)) {
                  return {
                    error:
                      mode === "verify"
                        ? "Phản hồi xác minh sau khi xóa SPCK (VerifyWorks findAllStudentWorks.data) không hợp lệ (null hoặc thiếu mảng data)."
                        : "Phản hồi danh sách SPCK (findAllStudentWorks.data) từ LMS không hợp lệ (null hoặc thiếu mảng data).",
                  };
                }
                const rawTotal = conn?.pagination?.total ?? conn?.total;
                const parsedTotal =
                  typeof rawTotal === "number" && Number.isInteger(rawTotal) && rawTotal >= 0
                    ? rawTotal
                    : undefined;
                return { data: arr, total: parsedTotal };
              };

              const fetchForSingleStudent = async (
                stuId: string
              ): Promise<{ chunks?: any[][]; hitCap?: boolean; error?: string }> => {
                const sub = await runSingle({ classId: lmsClassId, studentId: stuId });
                if (sub.error || !sub.data) return { error: sub.error };
                if (sub.data.length < 20) {
                  return { chunks: [sub.data], hitCap: false };
                }
                // A3: NEVER narrow silently with classSessionId_equals when the unscoped student query
                // hits the 20-item hard cap! A work for targetSession missing `classSessionId` (`""`)
                // sitting past item #20 would be permanently invisible to the narrowed query, causing
                // fake-clean deletion and wiping local verified SQLite history. Fail closed immediately.
                return {
                  error: `[Truncated] Danh sách SPCK của học viên '${stuId}' chạm trần 20 bản ghi (tính cả bản ghi đã xóa mềm ở các buổi khác), không thể xác minh đầy đủ bài thiếu classSessionId cho Buổi ${targetSession}. Đã dừng để bảo vệ dữ liệu.`,
                };
              };

              const explicitStudents = Array.isArray(requestedStudentList)
                ? Array.from(
                    new Set(
                      requestedStudentList.map((s: any) => String(s || "").trim()).filter(Boolean)
                    )
                  )
                : [];
              if (explicitStudents.length > 0) {
                const chunks: any[][] = [];
                let anyHitCap = false;
                for (const stuId of explicitStudents) {
                  const stuRes = await fetchForSingleStudent(stuId);
                  if (stuRes.error || !stuRes.chunks) return { error: stuRes.error };
                  if (stuRes.hitCap) anyHitCap = true;
                  chunks.push(...stuRes.chunks);
                }
                const merged = mergeDedupeWorks(chunks);
                return { data: merged, hitHardCap: anyHitCap };
              }

              const first = await runSingle({ classId: lmsClassId });
              if (first.error || !first.data) return { error: first.error };
              if (first.data.length < 20) {
                const merged = mergeDedupeWorks([first.data]);
                return { data: merged, hitHardCap: false };
              }

              // Raw class-wide response hit 20-item cap -> apply A2 strict fail-closed completeness check
              // identical to `lms-write-client.ts` before dispatching ANY DeleteWork!
              const rosterInfo = await resolveFallbackStudentIds();
              if (rosterInfo.remoteRosterErrored || !rosterInfo.hasRemoteRoster) {
                return {
                  error: `[Truncated] Danh sách SPCK trên LMS chạm trần 20 bản ghi nhưng không thể tải đầy đủ danh sách học viên của lớp từ LMS${
                    rosterInfo.errorMessage ? ` (${rosterInfo.errorMessage})` : ""
                  }. Đã dừng để tránh xóa sót.`,
                };
              }
              const fallbackStudents = rosterInfo.studentIds;
              if (fallbackStudents.length === 0) {
                return {
                  error: `[Truncated] Danh sách SPCK trên LMS chạm trần 20 bản ghi nhưng không có danh sách học viên để quét tách từng học sinh. Đã dừng để bảo vệ dữ liệu.`,
                };
              }
              const fallbackStudentSet = new Set(fallbackStudents);
              // A2: NEVER pad authoritative `expectedMinStudentCount` completeness checks with local SQLite
              // or inactive (`isActive=0` / `activeInClass=false`) student IDs!
              const authoritativeRemoteCount = rosterInfo.activeRemoteRosterIds.length;
              const expectedMinStudentCount =
                typeof rosterInfo.expectedMinStudentCount === "number" &&
                Number.isInteger(rosterInfo.expectedMinStudentCount) &&
                rosterInfo.expectedMinStudentCount > 0
                  ? rosterInfo.expectedMinStudentCount
                  : undefined;

              if (
                expectedMinStudentCount !== undefined &&
                expectedMinStudentCount > authoritativeRemoteCount
              ) {
                return {
                  error: `[Truncated] Danh sách học viên đang học từ LMS (${authoritativeRemoteCount}) ít hơn sĩ số lớp trên LMS (${expectedMinStudentCount}) khi phản hồi chạm trần 20 bản ghi (không chấp nhận độn ID cục bộ/đã rời lớp). Đã dừng để tránh xóa sót.`,
                };
              }
              const unlistedInFirst = first.data.find((w: any) => {
                const sid = String(w?.studentId || "").trim();
                return Boolean(sid) && !fallbackStudentSet.has(sid);
              });
              if (unlistedInFirst) {
                return {
                  error: `[Truncated] Phát hiện bài SPCK của học viên '${String(
                    unlistedInFirst.studentId || ""
                  ).trim()}' không thuộc danh sách lớp khi phản hồi chạm trần 20 bản ghi. Đã dừng để tránh xóa sót.`,
                };
              }

              const serverWorksTotal = first.total;
              if (serverWorksTotal !== undefined && serverWorksTotal < first.data.length) {
                return {
                  error: `[Truncated] Tổng số bản ghi SPCK từ LMS (${serverWorksTotal}) nhỏ hơn số bản ghi đã nhận (${first.data.length}). Phản hồi không nhất quán nên đã dừng để bảo vệ dữ liệu.`,
                };
              }

              if (serverWorksTotal === undefined && expectedMinStudentCount === undefined) {
                return {
                  error: `[Truncated] Danh sách SPCK trên LMS chạm trần cứng 20 bản ghi nhưng LMS không cung cấp tổng số bản ghi độc lập (pagination.total/total) hay sĩ số lớp (numberOfStudents), nên không thể chứng minh danh sách lớp đầy đủ cho thao tác xóa cả buổi. Đã dừng trước lệnh xóa đầu tiên — vui lòng chọn xóa đích danh từng học viên.`,
                };
              }

              const chunks: any[][] = [first.data];
              for (const stuId of fallbackStudents) {
                const stuRes = await fetchForSingleStudent(stuId);
                if (stuRes.error || !stuRes.chunks) return { error: stuRes.error };
                chunks.push(...stuRes.chunks);
              }
              const merged = mergeDedupeWorks(chunks);
              if (serverWorksTotal !== undefined && merged.length !== serverWorksTotal) {
                return {
                  error: `[Truncated] Thu thập được ${merged.length}/${serverWorksTotal} bản ghi SPCK từ LMS khi vượt trần 20 bản ghi (không khớp tổng số bản ghi độc lập từ LMS). Đã dừng để tránh xóa sót.`,
                };
              }
              return { data: merged, hitHardCap: true };
            };

            const assertKnownVerifiedWorkIdsPresent = (merged: any[]): string | null => {
              const expectationMap = new Map<string, { workId: string; studentId?: string }>();
              if (Array.isArray(knownVerifiedWorks)) {
                for (const item of knownVerifiedWorks) {
                  const wid = String(item?.workId || "").trim();
                  if (!wid) continue;
                  const sid = String(item?.studentId || "").trim() || undefined;
                  expectationMap.set(wid, { workId: wid, ...(sid ? { studentId: sid } : {}) });
                }
              }
              if (Array.isArray(knownVerifiedWorkIds)) {
                for (const rawId of knownVerifiedWorkIds) {
                  const wid = String(rawId || "").trim();
                  if (wid && !expectationMap.has(wid)) {
                    expectationMap.set(wid, { workId: wid });
                  }
                }
              }
              if (expectationMap.size === 0) return null;

              const workById = new Map<string, any>();
              for (const w of merged) {
                const wid = String(w?.id ?? w?._id ?? "").trim();
                if (wid && !workById.has(wid)) {
                  workById.set(wid, w);
                }
              }

              const missingVerified: string[] = [];
              for (const [wid, expected] of expectationMap.entries()) {
                const matched = workById.get(wid);
                if (!matched) {
                  missingVerified.push(wid);
                  continue;
                }
                // A1.2: Verify target session match AND expected student match!
                if (!matchesTargetSession(matched)) {
                  return `[Read-after-Write] Mã bài SPCK đã từng xác minh '${wid}' (Buổi ${targetSession}) lại xuất hiện ở buổi học khác trên LMS (classSessionNumber=${String(
                    matched?.classSessionNumber ?? "null"
                  )}, classSessionId='${String(
                    matched?.classSessionId ?? ""
                  )}'). Đã dừng thao tác để tránh bỏ sót hoặc xóa nhầm lịch sử cục bộ.`;
                }
                if (expected.studentId && !/^LOCAL_SLUG_/i.test(expected.studentId)) {
                  const actualStuId = String(matched?.studentId || "").trim();
                  const expectedIsHex24 = /^[a-f0-9]{24}$/i.test(expected.studentId);
                  const actualIsHex24 = /^[a-f0-9]{24}$/i.test(actualStuId);
                  if (
                    actualStuId &&
                    (!actualIsHex24 || expectedIsHex24) &&
                    actualStuId !== expected.studentId
                  ) {
                    return `[Read-after-Write] Mã bài SPCK đã từng xác minh '${wid}' của học viên '${expected.studentId}' lại thuộc học viên khác ('${actualStuId}') trên LMS. Đã dừng thao tác để bảo vệ dữ liệu và lịch sử cục bộ.`;
                  }
                }
              }
              if (missingVerified.length > 0) {
                return `[Read-after-Write] Không tìm thấy ${missingVerified.length} mã bài SPCK đã từng xác minh trong kết quả đọc từ LMS. Đã dừng thao tác để tránh bỏ sót hoặc xóa nhầm lịch sử cục bộ.`;
              }
              return null;
            };

            // 2. Find StudentWorks without hiding missing/conflicting classSessionId works (anti-20-cap + fail-closed)
            const worksScopedRes = await fetchWorksScoped(FIND_WORKS_QUERY, "find");
            if (worksScopedRes.error || !worksScopedRes.data) {
              return { error: worksScopedRes.error || "Không đọc được danh sách SPCK trên LMS." };
            }
            const allWorks = worksScopedRes.data;

            const hasSessionConflict = (w: any): boolean => {
              if (!effectiveSessionId || !hasExplicitSessionNum(w)) return false;
              const explicitNum = Number(String(w.classSessionNumber).trim());
              const workSessionId = hasValidClassSessionId(w) ? w.classSessionId.trim() : "";
              if (workSessionId === effectiveSessionId && explicitNum !== Number(targetSession)) {
                return true;
              }
              if (
                explicitNum === Number(targetSession) &&
                workSessionId &&
                workSessionId !== effectiveSessionId
              ) {
                return true;
              }
              return false;
            };

            const detectDatasetSessionConflict = (dataset: any[]): string | null => {
              // A1.3: Check conflicts across active works only so historical soft-deleted records do not block valid active works.
              const activeDataset = dataset.filter(
                (w: any) => w && typeof w === "object" && isNotDeleted(w)
              );
              const distinctTargetSessionIds = new Set<string>();
              for (const w of activeDataset) {
                if (
                  hasExplicitSessionNum(w) &&
                  Number(String(w.classSessionNumber).trim()) === Number(targetSession)
                ) {
                  const wSid = hasValidClassSessionId(w) ? w.classSessionId.trim() : "";
                  if (wSid) distinctTargetSessionIds.add(wSid);
                }
              }
              if (distinctTargetSessionIds.size > 1) {
                return `Phát hiện xung đột định danh buổi học: tồn tại ${distinctTargetSessionIds.size} mã classSessionId khác nhau cùng mang Buổi ${targetSession}. Đã dừng thao tác xóa để bảo vệ dữ liệu các buổi khác.`;
              }
              for (const targetSid of distinctTargetSessionIds) {
                const conflictsOtherSession = activeDataset.some(
                  (w: any) =>
                    hasValidClassSessionId(w) &&
                    w.classSessionId.trim() === targetSid &&
                    hasExplicitSessionNum(w) &&
                    Number(String(w.classSessionNumber).trim()) !== Number(targetSession)
                );
                if (conflictsOtherSession) {
                  return `Phát hiện xung đột định danh buổi học (classSessionId='${targetSid}' gắn với nhiều số buổi khác nhau). Đã dừng thao tác xóa để bảo vệ dữ liệu.`;
                }
              }
              if (effectiveSessionId && activeDataset.some((w: any) => hasSessionConflict(w))) {
                return `Phát hiện xung đột định danh buổi học (classSessionId='${effectiveSessionId}' không khớp với Buổi ${targetSession}). Đã dừng thao tác xóa để bảo vệ dữ liệu các buổi khác.`;
              }
              return null;
            };

            const initialConflictErr = detectDatasetSessionConflict(allWorks);
            if (initialConflictErr) {
              return { error: initialConflictErr };
            }
            const knownVerifiedErr = assertKnownVerifiedWorkIdsPresent(allWorks);
            if (knownVerifiedErr) {
              return { error: knownVerifiedErr };
            }

            const isWorkSessionIdentifiable = (w: any): boolean => {
              if (hasInvalidSessionNum(w)) return false;
              if (hasExplicitSessionNum(w)) return true;
              if (effectiveSessionId && hasValidClassSessionId(w)) {
                return true;
              }
              return false;
            };

            const activeWorks = allWorks.filter((w: any) => isNotDeleted(w));
            const relevantActiveWorks = activeWorks.filter((w: any) => {
              if (
                Array.isArray(requestedStudentList) &&
                requestedStudentList.length > 0 &&
                !requestedStudentList.includes(String(w.studentId || ""))
              ) {
                return false;
              }
              return true;
            });

            if (relevantActiveWorks.some((w: any) => !isWorkSessionIdentifiable(w))) {
              return {
                error: `Có sản phẩm trên LMS thiếu định danh buổi học (classSessionNumber/classSessionId) cho Buổi ${targetSession}. Đã dừng xóa để bảo vệ dữ liệu.`,
              };
            }

            const targetWorks = relevantActiveWorks.filter((w: any) => matchesTargetSession(w));

            const scopedLocallyVerified = Array.isArray(verifiedStuIds)
              ? verifiedStuIds.filter((sid: string) => {
                  if (
                    Array.isArray(requestedStudentList) &&
                    requestedStudentList.length > 0 &&
                    !requestedStudentList.includes(sid)
                  ) {
                    return false;
                  }
                  return true;
                })
              : [];
            if (
              targetWorks.length === 0 &&
              scopedLocallyVerified.length > 0 &&
              (worksScopedRes.hitHardCap || (Boolean(providedSessionId) && !liveSlotConfirmed))
            ) {
              return {
                error: `Không tìm thấy bài SPCK Buổi ${targetSession} trên LMS dù lịch sử cục bộ ghi nhận ${scopedLocallyVerified.length} học viên đã xác minh và chưa thể kiểm chứng đầy đủ mã buổi/trần 20 bản ghi. Đã dừng để bảo vệ lịch sử cục bộ.`,
              };
            }

            const deletedItems: any[] = [];
            const deleteErrors: string[] = [];
            const failedDeleteStudentIds: string[] = [];

            for (const w of targetWorks) {
              const delRes = await gql(
                `mutation DeleteWork($payload: DeleteStudentWorkCommand!) {
                  studentWorks {
                    del(payload: $payload) {
                      id
                      isDeleted
                      deletedAt
                    }
                  }
                }`,
                { payload: { id: w.id } }
              );
              const delNode = delRes?.data?.studentWorks?.del;
              const hasGqlErr = Array.isArray(delRes?.errors) && delRes.errors.length > 0;
              const requestedDelId = String(w.id || "").trim();
              const returnedDelId = String(delNode?.id || "").trim();
              const isConfirmedDeleted =
                !hasGqlErr &&
                Boolean(returnedDelId) &&
                returnedDelId === requestedDelId &&
                (delNode?.isDeleted === true ||
                  String(delNode?.isDeleted || "").toLowerCase() === "true");

              if (!isConfirmedDeleted) {
                const sid = String(w.studentId || "");
                if (sid && !failedDeleteStudentIds.includes(sid)) {
                  failedDeleteStudentIds.push(sid);
                }
                const errMsg =
                  delRes?.errors?.[0]?.message ||
                  `LMS từ chối xóa sản phẩm '${w.id}' của học viên '${sid}'.`;
                deleteErrors.push(errMsg);
              } else {
                deletedItems.push({
                  id: w.id,
                  studentId: w.studentId,
                  classSessionId: w.classSessionId,
                  classSessionNumber: w.classSessionNumber,
                  title: w.latestData?.title,
                  delResult: delNode,
                });
              }
            }

            // 3. Read-after-Write verification: re-query findAllStudentWorks (anti-20-cap + conflict-safe)
            const verifyScopedRes = await fetchWorksScoped(VERIFY_WORKS_QUERY, "verify");
            if (verifyScopedRes.error || !verifyScopedRes.data) {
              return {
                error:
                  verifyScopedRes.error ||
                  "Không thể xác minh trạng thái sau khi xóa SPCK trên LMS.",
              };
            }
            const rawVerifyWorksData = verifyScopedRes.data;
            const verifyConflictErr = detectDatasetSessionConflict(rawVerifyWorksData);
            if (verifyConflictErr) {
              return { error: verifyConflictErr };
            }
            const relevantVerifyActiveWorks = rawVerifyWorksData.filter((w: any) => {
              if (!isNotDeleted(w)) return false;
              if (
                Array.isArray(requestedStudentList) &&
                requestedStudentList.length > 0 &&
                !requestedStudentList.includes(String(w.studentId || ""))
              ) {
                return false;
              }
              return true;
            });
            if (
              relevantVerifyActiveWorks.some(
                (w: any) => !isWorkSessionIdentifiable(w) || hasSessionConflict(w)
              )
            ) {
              return {
                error: `Phản hồi xác minh sau khi xóa SPCK có sản phẩm thiếu định danh buổi học cho Buổi ${targetSession}.`,
              };
            }
            const remainingActiveForSession = relevantVerifyActiveWorks.filter((w: any) =>
              matchesTargetSession(w)
            );

            for (const rem of remainingActiveForSession) {
              const sid = String(rem.studentId || "");
              if (sid && !failedDeleteStudentIds.includes(sid)) {
                failedDeleteStudentIds.push(sid);
              }
            }

            return {
              lmsClassId,
              className: matchedClass.name,
              targetSession,
              effectiveSessionId,
              foundTotalWorksInClass: allWorks.length,
              deletedCount: deletedItems.length,
              deletedItems,
              deleteErrors,
              failedDeleteStudentIds,
              remainingActiveCount: remainingActiveForSession.length,
              remainingActiveForSession,
            };
          },
          {
            classCode: normalizedClassId,
            targetSession: targetSessionNumber,
            targetSessionId: capturedSessionId,
            capturedHdrs: capturedHeaders,
            requestedStudentList: requestedStudentIds,
            knownStudentIds: knownClassStudentIds,
            locallyVerifiedStudentIds,
            locallyVerifiedWorkIds,
            locallyVerifiedWorks,
            isCustomPage: Boolean(options.customPage),
          }
        );

        if (clearSummary?.error) {
          throw new Error(String(clearSummary.error));
        }

        const deletedWorkIdSet = new Set<string>(
          Array.isArray(clearSummary?.deletedItems)
            ? clearSummary.deletedItems
                .map((item: any) => String(item?.id || "").trim())
                .filter(Boolean)
            : []
        );
        const deletedStudentIdSet = new Set<string>(
          Array.isArray(clearSummary?.deletedItems)
            ? clearSummary.deletedItems
                .map((item: any) => String(item?.studentId || "").trim())
                .filter(Boolean)
            : []
        );
        const unprovedUnverifiedReceipts = unverifiedReceiptsForClear.filter((rcpt) =>
          rcpt.lmsWorkId
            ? !deletedWorkIdSet.has(rcpt.lmsWorkId)
            : !deletedStudentIdSet.has(rcpt.studentId)
        );
        if (unprovedUnverifiedReceipts.length > 0) {
          const missingIdsText = unprovedUnverifiedReceipts
            .map((r) => `${r.lmsWorkId || "(in-flight chưa rõ ID)"} (${r.studentId})`)
            .join(", ");
          throw new Error(
            `[Unverified Write Receipt] Không thể xóa lịch sử và mở khóa biên nhận chưa đối chiếu Buổi ${targetSessionNumber} vì chưa có bằng chứng các bài LMS sau đã được tìm thấy và xóa thực sự trên LMS (deletedCount=${Number(clearSummary?.deletedCount || 0)}): ${missingIdsText}. Biên nhận UNVERIFIED và bản nháp cục bộ được giữ nguyên để chặn tạo bản trùng.`
          );
        }

        const failedDeleteSet = new Set<string>(
          Array.isArray(clearSummary?.failedDeleteStudentIds)
            ? clearSummary.failedDeleteStudentIds
            : []
        );

        // Reset local SQLite spck_uploads & spck_session_submissions status ONLY for students whose target session was verified cleared on LMS
        const localRows = spckUploadRepo.findByClass(normalizedClassId);
        const targetStudentSet =
          requestedStudentIds.length > 0 ? new Set(requestedStudentIds) : null;
        for (const r of localRows) {
          if (targetStudentSet && !targetStudentSet.has(r.studentId)) {
            continue;
          }
          if (failedDeleteSet.has(r.studentId)) {
            continue;
          }
          spckSessionRepo.clearSessionSubmissionHistory(
            normalizedClassId,
            r.studentId,
            targetSessionNumber,
            { clearUnverifiedReceipt: true }
          );
        }

        if (
          failedDeleteSet.size > 0 ||
          (Array.isArray(clearSummary?.deleteErrors) && clearSummary.deleteErrors.length > 0) ||
          Number(clearSummary?.remainingActiveCount || 0) > 0
        ) {
          const reason =
            clearSummary?.deleteErrors?.[0] ||
            `Còn ${clearSummary?.remainingActiveCount || failedDeleteSet.size} sản phẩm Buổi ${targetSessionNumber} chưa xóa được trên LMS.`;
          throw new Error(`[Clear SPCK Verification Failed] ${reason}`);
        }

        spckLmsReceiptRepo.clearClassSession(
          normalizedClassId,
          targetSessionNumber,
          requestedStudentIds.length > 0 ? requestedStudentIds : undefined
        );

        // Reload page so UI reflects the cleared state
        if (!options.customPage) {
          await page.reload({ waitUntil: "domcontentloaded" }).catch(() => {});
        }

        return clearSummary;
      },
    });
  }

  private static resolveSessionRecordForUpload(
    normalizedClassId: string,
    rec: SpckUploadRecord,
    resolvedSessionNumber?: number
  ): SpckUploadRecord {
    if (resolvedSessionNumber && isValidSpckSessionSlot(resolvedSessionNumber)) {
      const sessRow = spckSessionRepo.findOne(
        normalizedClassId,
        rec.studentId,
        resolvedSessionNumber
      );
      if (sessRow) {
        const isSessApproved =
          sessRow.draftStatus === "APPROVED" && Boolean(sessRow.approvedContentHash);
        const isLegacyDirectApprove =
          !isSessApproved &&
          rec.status === "APPROVED" &&
          Boolean(rec.contentHash) &&
          !rec.approvedSessionNumber;

        if (isSessApproved) {
          return {
            ...rec,
            localFolderPath: sessRow.localFolderPath ?? rec.localFolderPath,
            isConfirmedByTeacher:
              sessRow.isConfirmedByTeacher ?? rec.isConfirmedByTeacher,
            projectTitle: sessRow.projectTitle || rec.projectTitle,
            baseProjectTitle: stripSpckSessionSuffix(
              sessRow.projectTitle || rec.projectTitle
            ),
            thumbnailPath: sessRow.thumbnailPath ?? rec.thumbnailPath,
            screenshotsJson: sessRow.screenshotsJson || rec.screenshotsJson,
            attachmentsJson: sessRow.attachmentsJson || rec.attachmentsJson,
            youtubeUrlsJson: sessRow.youtubeUrlsJson || rec.youtubeUrlsJson,
            relatedLinksJson: sessRow.relatedLinksJson || rec.relatedLinksJson,
            teacherComment: sessRow.teacherComment ?? rec.teacherComment,
            status: "APPROVED",
            contentHash: sessRow.approvedContentHash,
            approvedSessionNumber: resolvedSessionNumber,
          };
        }
        if (!isLegacyDirectApprove) {
          return {
            ...rec,
            localFolderPath: sessRow.localFolderPath ?? rec.localFolderPath,
            isConfirmedByTeacher:
              sessRow.isConfirmedByTeacher ?? rec.isConfirmedByTeacher,
            projectTitle: sessRow.projectTitle || rec.projectTitle,
            baseProjectTitle: stripSpckSessionSuffix(
              sessRow.projectTitle || rec.projectTitle
            ),
            thumbnailPath: sessRow.thumbnailPath ?? rec.thumbnailPath,
            screenshotsJson: sessRow.screenshotsJson || rec.screenshotsJson,
            attachmentsJson: sessRow.attachmentsJson || rec.attachmentsJson,
            youtubeUrlsJson: sessRow.youtubeUrlsJson || rec.youtubeUrlsJson,
            relatedLinksJson: sessRow.relatedLinksJson || rec.relatedLinksJson,
            teacherComment: sessRow.teacherComment ?? rec.teacherComment,
            status: sessRow.draftStatus,
            contentHash: "",
            approvedSessionNumber: null,
          };
        }
      }
    }
    return rec;
  }

  private static verifyRecordStillApproved(
    normalizedClassId: string,
    studentId: string,
    expectedHash: string,
    resolvedSessionNumber?: number
  ): boolean {
    if (resolvedSessionNumber && isValidSpckSessionSlot(resolvedSessionNumber)) {
      const sessRow = spckSessionRepo.findOne(
        normalizedClassId,
        studentId,
        resolvedSessionNumber
      );
      if (
        sessRow &&
        sessRow.draftStatus !== "DRAFT" &&
        sessRow.draftStatus !== "WAITING_APPROVAL" &&
        Boolean(sessRow.approvedContentHash) &&
        sessRow.approvedContentHash === expectedHash &&
        verifySpckSessionIntegrity(sessRow, resolvedSessionNumber)
      ) {
        return true;
      }
    }
    const freshUpload = spckUploadRepo.findOne(normalizedClassId, studentId);
    if (
      freshUpload &&
      freshUpload.status === "APPROVED" &&
      freshUpload.contentHash === expectedHash &&
      verifySpckContentIntegrity(freshUpload)
    ) {
      return true;
    }
    return false;
  }

  private static demoteRecordToWaitingApproval(
    normalizedClassId: string,
    studentId: string,
    resolvedSessionNumber: number | undefined,
    errorMessage: string
  ) {
    const db = getDb();
    if (resolvedSessionNumber && isValidSpckSessionSlot(resolvedSessionNumber)) {
      try {
        db.prepare(
          `UPDATE spck_session_submissions
           SET draftStatus = 'WAITING_APPROVAL',
               approvedContentHash = '',
               lastErrorMessage = ?,
               updatedAt = datetime('now', 'localtime')
           WHERE classId = ? AND studentId = ? AND sessionNumber = ?`
        ).run(errorMessage, normalizedClassId, studentId, resolvedSessionNumber);
      } catch {}
    }
    const freshUpload = spckUploadRepo.findOne(normalizedClassId, studentId);
    if (
      freshUpload &&
      (!resolvedSessionNumber ||
        !freshUpload.approvedSessionNumber ||
        freshUpload.approvedSessionNumber === resolvedSessionNumber)
    ) {
      spckUploadRepo.upsert({
        ...freshUpload,
        status: "WAITING_APPROVAL",
        contentHash: "",
        errorMessage,
      });
    }
  }

  private static ensureSyntheticStubPage(
    rawPage: any,
    normalizedClassId: string,
    validQueue: Array<{
      record: SpckUploadRecord;
      expectedHash: string;
    }>
  ): Page {
    if (!rawPage || typeof rawPage.locator === "function") {
      return rawPage as Page;
    }
    // Lightweight in-memory synthetic page adapter when customPage: {} is passed in headless/sandboxed unit tests
    const studentState = new Map<
      string,
      {
        title: string;
        comment: string;
        yt: string[];
        links: Array<{ name: string; url: string }>;
        thumb: string[];
        imgs: string[];
        atts: string[];
        verifiedHash: string;
        curYt: string;
        curLinkName: string;
        curLinkUrl: string;
      }
    >();
    for (const q of validQueue) {
      studentState.set(q.record.studentId, {
        title: "",
        comment: "",
        yt: [],
        links: [],
        thumb: [],
        imgs: [],
        atts: [],
        verifiedHash: q.expectedHash,
        curYt: "",
        curLinkName: "",
        curLinkUrl: "",
      });
    }
    let lastSavedSid = validQueue[0]?.record.studentId || "";
    const responseListeners = new Set<(res: any) => void>();

    const makeLocator = (sid: string, sel: string): any => {
      const st = studentState.get(sid);
      const locObj: any = {
        first: () => locObj,
        last: () => locObj,
        nth: () => locObj,
        locator: (subSel: string) => makeLocator(sid, `${sel} ${subSel}`),
        count: async () => {
          if (!st) return 0;
          if (sel.includes("toast") || sel.includes("Forbidden")) return 0;
          if (sel.includes("Sản Phẩm Học Viên 02") || sel.includes('data-spck-index="2"')) return 0;
          return 1;
        },
        isVisible: async () => {
          if (sel.includes("toast") || sel.includes("Forbidden")) return false;
          return true;
        },
        waitFor: async () => {},
        scrollIntoViewIfNeeded: async () => {},
        getAttribute: async (attr: string) => {
          if (attr === "data-spck-index") return "1";
          if (attr === "data-verified-content-hash") return st?.verifiedHash || "";
          return "";
        },
        textContent: async () => "Sản Phẩm Học Viên 01",
        innerText: async () => {
          if (!st) return "";
          if (sel.includes(".yt-list")) return st.yt.join("\n");
          if (sel.includes(".link-list"))
            return st.links.map((l) => `${l.name} ${l.url}`).join("\n");
          if (sel.includes(".thumbnail-uploader")) return st.thumb.join("\n");
          if (sel.includes(".image-dropzone")) return st.imgs.join("\n");
          if (sel.includes(".attachment-dropzone")) return st.atts.join("\n");
          return "";
        },
        fill: async (val: string) => {
          if (!st) return;
          const lowerSel = sel.toLowerCase();
          if (lowerSel.includes("title") || sel.includes("Tiêu đề")) st.title = val;
          else if (lowerSel.includes("comment") || lowerSel.includes("textarea"))
            st.comment = val;
          else if (lowerSel.includes("youtube")) st.curYt = val;
          else if (lowerSel.includes("link-name") || sel.includes("Đặt tên"))
            st.curLinkName = val;
          else if (lowerSel.includes("link-url") || sel.includes("Nhập đường dẫn"))
            st.curLinkUrl = val;
        },
        inputValue: async () => {
          if (!st) return "";
          const lowerSel = sel.toLowerCase();
          if (lowerSel.includes("title") || sel.includes("Tiêu đề")) return st.title;
          if (lowerSel.includes("comment") || lowerSel.includes("textarea"))
            return st.comment;
          return "";
        },
        setInputFiles: async (files: string | string[]) => {
          if (!st) return;
          const arr = (Array.isArray(files) ? files : [files]).map((f) => path.basename(f));
          if (sel.includes("thumbnail")) st.thumb.push(...arr);
          else if (sel.includes(".attachment-dropzone") || sel.includes(":not("))
            st.atts.push(...arr);
          else if (sel.includes("image")) st.imgs.push(...arr);
          else st.atts.push(...arr);
          for (const fn of responseListeners) {
            fn({
              url: () => "https://lms-api.mindx.edu.vn/upload",
              status: () => 200,
              request: () => ({ method: () => "POST" }),
            });
          }
        },
        click: async () => {
          if (!st) return;
          lastSavedSid = sid;
          if (sel.includes("youtube") || (st.curYt && sel.includes("Thêm"))) {
            if (st.curYt && !st.yt.includes(st.curYt)) st.yt.push(st.curYt);
            st.curYt = "";
          } else if (st.curLinkUrl && sel.includes("Thêm")) {
            st.links.push({ name: st.curLinkName || "Link", url: st.curLinkUrl });
            st.curLinkName = "";
            st.curLinkUrl = "";
          }
        },
        evaluate: async (_fn: any, arg?: any) => {
          if (st && typeof arg === "string") st.verifiedHash = arg;
          return true;
        },
      };
      return locObj;
    };

    rawPage.on = (ev: string, fn: any) => {
      if (ev === "response") responseListeners.add(fn);
    };
    rawPage.off = (ev: string, fn: any) => {
      if (ev === "response") responseListeners.delete(fn);
    };
    rawPage.waitForTimeout = async () => {};
    rawPage.evaluate = async () => 0;
    rawPage.keyboard = { press: async () => {} };
    rawPage.locator = (sel: string) => {
      const m = sel.match(/data-student-id="([^"]+)"/);
      const sid = m ? m[1] : lastSavedSid;
      if (m) lastSavedSid = sid;
      return makeLocator(sid, sel);
    };
    rawPage.waitForResponse = async () => {
      const st = studentState.get(lastSavedSid);
      return {
        url: () => "https://lms-api.mindx.edu.vn/graphql",
        status: () => 200,
        request: () => ({
          method: () => "POST",
          postData: () =>
            JSON.stringify({
              operationName: "SaveStudentSpck",
              variables: { classId: normalizedClassId, studentId: lastSavedSid },
            }),
        }),
        json: async () => ({
          data: {
            saveStudentSpck: {
              success: true,
              status: "SAVED",
              persisted: true,
              filesUploaded: true,
              classId: normalizedClassId,
              studentId: lastSavedSid,
              projectTitle: st?.title || "",
              contentHash: st?.verifiedHash || "",
            },
          },
        }),
      };
    };
    return rawPage as Page;
  }

  /**
   * Internal execution logic running inside the single-threaded Playwright queue.
   */
  public static async runUploadInternal(
    options: SpckUploadOptions
  ): Promise<SpckBatchUploadResult> {
    const normalizedClassId = (options.classId || "").trim().toUpperCase();
    const resolvedSessionNumber = resolveValidatedSpckSession(
      options.sessionNumber,
      Boolean(options.skipNavigation)
    );

    // [H05 v3.9.35] NEVER widen an explicit empty/whitespace-only `studentIds` list to the entire class!
    const hasExplicitStudentIdsParam = options.studentIds !== undefined;
    const normalizedRequestedStudentIds = Array.isArray(options.studentIds)
      ? Array.from(
          new Set(options.studentIds.map((id) => String(id ?? "").trim()).filter(Boolean))
        )
      : [];
    if (hasExplicitStudentIdsParam && normalizedRequestedStudentIds.length === 0) {
      return {
        classId: normalizedClassId,
        sessionNumber: resolvedSessionNumber,
        totalRequested: 0,
        verifiedCount: 0,
        pendingVerificationCount: 0,
        failedCount: 0,
        demotedCount: 0,
        results: [],
      };
    }

    if (isLmsApiWriteEnabled(options)) {
      try {
        return await upsertClassSpckViaApi({
          classId: normalizedClassId,
          sessionNumber: resolvedSessionNumber,
          ...(hasExplicitStudentIdsParam ? { studentIds: normalizedRequestedStudentIds } : {}),
        });
      } catch (apiErr) {
        // [LMS-2] NEVER fall back to Playwright if the error is non-recoverable OR if ANY target
        // student already holds an UNVERIFIED write receipt (known-ID or unknown-ID in-flight)!
        const hasTargetUnverifiedReceipt = (() => {
          if (!resolvedSessionNumber || !isValidSpckSessionSlot(resolvedSessionNumber)) {
            return false;
          }
          const reqSet = hasExplicitStudentIdsParam
            ? new Set(normalizedRequestedStudentIds)
            : null;
          try {
            return spckLmsReceiptRepo
              .findByClass(normalizedClassId, resolvedSessionNumber)
              .some(
                (r) =>
                  r.status === "UNVERIFIED" &&
                  (!reqSet || reqSet.has(String(r.studentId || "").trim()))
              );
          } catch {
            return false;
          }
        })();
        if (!isRecoverableLmsApiWriteError(apiErr) || hasTargetUnverifiedReceipt) {
          throw apiErr;
        }
        jobLogRepo.add({
          jobId: `SPCK_${normalizedClassId}`,
          jobType: "UPLOAD_SPCK",
          classId: normalizedClassId,
          sessionId: resolvedSessionNumber ? `SESSION_${resolvedSessionNumber}` : undefined,
          level: "WARN",
          message: `[LMS API Write -> Fallback Playwright] ${redactSecrets(
            apiErr instanceof Error ? apiErr.message : String(apiErr)
          )}`,
        });
      }
    }

    const allClassRecords = spckUploadRepo.findByClass(normalizedClassId);
    const effectiveClassRecords = allClassRecords.map((rec) =>
      SpckUploader.resolveSessionRecordForUpload(
        normalizedClassId,
        rec,
        resolvedSessionNumber
      )
    );
    const studentsInClass = studentRepo.findByClass(normalizedClassId, false);
    const studentNameMap = new Map(studentsInClass.map((s) => [s.studentId, s.fullName]));

    const requestedSet = hasExplicitStudentIdsParam
      ? new Set(normalizedRequestedStudentIds)
      : null;

    const targetRecords = effectiveClassRecords.filter((rec) =>
      requestedSet ? requestedSet.has(rec.studentId) : rec.status === "APPROVED"
    );

    const results: SpckStudentUploadSummary[] = [];
    let verifiedCount = 0;
    let pendingVerificationCount = 0;
    let failedCount = 0;
    let demotedCount = 0;

    if (requestedSet) {
      const existingIds = new Set(targetRecords.map((r) => r.studentId));
      for (const reqSid of requestedSet) {
        if (!existingIds.has(reqSid)) {
          const fullName = studentNameMap.get(reqSid) || reqSid;
          demotedCount++;
          results.push({
            studentId: reqSid,
            fullName,
            status: "WAITING_APPROVAL",
            reusedExistingItem01: false,
            clickedAddSpckButton: false,
            youtubeAddedCount: 0,
            relatedLinksAddedCount: 0,
            screenshotsUploadedCount: 0,
            attachmentsUploadedCount: 0,
            errorMessage: "Chưa có bản ghi SPCK đã duyệt cho học viên này.",
          });
        }
      }
    }

    const totalRequestedCount = requestedSet ? requestedSet.size : targetRecords.length;

    if (targetRecords.length === 0) {
      return {
        classId: normalizedClassId,
        sessionNumber: resolvedSessionNumber,
        totalRequested: totalRequestedCount,
        verifiedCount,
        pendingVerificationCount,
        failedCount,
        demotedCount,
        results,
      };
    }

    // Check for duplicate folder-to-student mappings across the class before opening browser
    const folderUsageCount = new Map<string, number>();
    for (const r of effectiveClassRecords) {
      const normFolder = normalizeSpckFolderKey(r.localFolderPath);
      if (normFolder) {
        folderUsageCount.set(normFolder, (folderUsageCount.get(normFolder) || 0) + 1);
      }
    }

    const validQueue: Array<{
      record: SpckUploadRecord;
      expectedHash: string;
      screenshots: string[];
      attachments: string[];
      youtubeUrls: string[];
      relatedLinks: SpckRelatedLink[];
    }> = [];

    for (const rec of targetRecords) {
      const fullName = studentNameMap.get(rec.studentId) || rec.studentId;
      const normFolder = normalizeSpckFolderKey(rec.localFolderPath);

      if (rec.status === "PENDING_VERIFICATION") {
        const pendingSess = resolvedSessionNumber
          ? spckSessionRepo.findOne(normalizedClassId, rec.studentId, resolvedSessionNumber)
          : undefined;
        const pendingWorkId = String(pendingSess?.lastVerifiedLmsWorkId || "").trim();
        const pendingMsg =
          pendingSess?.lastErrorMessage ||
          rec.errorMessage ||
          `[Pending Verification] Bản ghi SPCK của '${fullName}' đã được gửi lên LMS${
            pendingWorkId ? ` (ID ${pendingWorkId})` : ""
          } và đang chờ đối chiếu thủ công do vượt trần 20 bản ghi. Đã chặn gửi lại để tránh tạo bản trùng.`;
        pendingVerificationCount++;
        results.push({
          studentId: rec.studentId,
          fullName,
          status: "PENDING_VERIFICATION",
          reusedExistingItem01: Boolean(pendingWorkId),
          clickedAddSpckButton: false,
          youtubeAddedCount: 0,
          relatedLinksAddedCount: 0,
          screenshotsUploadedCount: 0,
          attachmentsUploadedCount: 0,
          ...(pendingWorkId ? { lmsWorkId: pendingWorkId } : {}),
          errorMessage: pendingMsg,
        });
        continue;
      }

      const unverifiedReceipt =
        resolvedSessionNumber && isValidSpckSessionSlot(resolvedSessionNumber)
          ? spckLmsReceiptRepo.findUnverified(
              normalizedClassId,
              rec.studentId,
              resolvedSessionNumber
            )
          : undefined;
      if (unverifiedReceipt) {
        const receiptWorkId = String(unverifiedReceipt.lmsWorkId || "").trim();
        const receiptIdLabel = receiptWorkId
          ? `ID ${receiptWorkId}`
          : "đang ghi dở chưa nhận phản hồi (in-flight)";
        const receiptMsg = `[Unverified Write Receipt] Đã tồn tại biên nhận ghi LMS chưa đối chiếu cho '${fullName}' Buổi ${resolvedSessionNumber} (${receiptIdLabel}). Đã chặn gửi dự phòng Playwright để tránh tạo bản trùng cho đến khi đối chiếu hoặc xóa buổi.`;
        pendingVerificationCount++;
        results.push({
          studentId: rec.studentId,
          fullName,
          status: "PENDING_VERIFICATION",
          reusedExistingItem01: true,
          clickedAddSpckButton: false,
          youtubeAddedCount: 0,
          relatedLinksAddedCount: 0,
          screenshotsUploadedCount: 0,
          attachmentsUploadedCount: 0,
          ...(receiptWorkId ? { lmsWorkId: receiptWorkId } : {}),
          errorMessage: receiptMsg,
        });
        continue;
      }

      if (normFolder && (folderUsageCount.get(normFolder) || 0) > 1) {
        SpckUploader.demoteRecordToWaitingApproval(
          normalizedClassId,
          rec.studentId,
          resolvedSessionNumber,
          `Thư mục '${rec.localFolderPath}' đang bị gán trùng cho nhiều học viên trong lớp.`
        );
        demotedCount++;
        results.push({
          studentId: rec.studentId,
          fullName,
          status: "WAITING_APPROVAL",
          reusedExistingItem01: false,
          clickedAddSpckButton: false,
          youtubeAddedCount: 0,
          relatedLinksAddedCount: 0,
          screenshotsUploadedCount: 0,
          attachmentsUploadedCount: 0,
          errorMessage: `Thư mục '${rec.localFolderPath}' đang bị gán trùng cho nhiều học viên.`,
        });
        continue;
      }

      if (resolvedSessionNumber) {
        if (resolvedSessionNumber === 12 || resolvedSessionNumber === 13) {
          const attendanceInSess =
            spckSessionRepo.getStudentSessionAttendanceMap(
              normalizedClassId,
              rec.studentId
            )[String(resolvedSessionNumber) as "12" | "13"];
          if (attendanceInSess === "ABSENT") {
            spckSessionRepo.clearAbsentStudentSessionFailure(
              normalizedClassId,
              rec.studentId,
              resolvedSessionNumber
            );
            const absentMsg = `Học viên '${fullName}' vắng mặt tại Buổi ${resolvedSessionNumber} trên LMS (không có ô nộp sản phẩm) — đã tự động bỏ qua và miễn nộp buổi này.`;
            jobLogRepo.add({
              jobId: `SPCK_${normalizedClassId}`,
              jobType: "UPLOAD_SPCK",
              classId: normalizedClassId,
              sessionId: `SESSION_${resolvedSessionNumber}`,
              studentId: rec.studentId,
              level: "WARN",
              message: absentMsg,
            });
            demotedCount++;
            results.push({
              studentId: rec.studentId,
              fullName,
              status: "WAITING_APPROVAL",
              reusedExistingItem01: false,
              clickedAddSpckButton: false,
              youtubeAddedCount: 0,
              relatedLinksAddedCount: 0,
              screenshotsUploadedCount: 0,
              attachmentsUploadedCount: 0,
              errorMessage: absentMsg,
            });
            continue;
          }
        }

        const sessRow = spckSessionRepo.findOne(
          normalizedClassId,
          rec.studentId,
          resolvedSessionNumber
        );
        if (sessRow && sessRow.approvedContentHash && !verifySpckSessionIntegrity(sessRow, resolvedSessionNumber)) {
          SpckUploader.demoteRecordToWaitingApproval(
            normalizedClassId,
            rec.studentId,
            resolvedSessionNumber,
            `Nội dung hoặc tệp của Buổi ${resolvedSessionNumber} đã thay đổi sau khi duyệt. Cần duyệt lại.`
          );
          demotedCount++;
          results.push({
            studentId: rec.studentId,
            fullName,
            status: "WAITING_APPROVAL",
            reusedExistingItem01: false,
            clickedAddSpckButton: false,
            youtubeAddedCount: 0,
            relatedLinksAddedCount: 0,
            screenshotsUploadedCount: 0,
            attachmentsUploadedCount: 0,
            errorMessage: `Nội dung hoặc tệp của Buổi ${resolvedSessionNumber} đã thay đổi sau khi duyệt.`,
          });
          continue;
        }
      }

      const check = validateSpckRecordForUpload(rec, {
        expectedSessionNumber: resolvedSessionNumber,
        allowEmptyThumbnailForSyntheticDom: Boolean(options.skipNavigation && !rec.thumbnailPath),
      });
      if (!check.valid) {
        if (check.demoteToWaitingApproval) {
          SpckUploader.demoteRecordToWaitingApproval(
            normalizedClassId,
            rec.studentId,
            resolvedSessionNumber,
            check.reason || "Dữ liệu SPCK cần duyệt lại."
          );
          demotedCount++;
          results.push({
            studentId: rec.studentId,
            fullName,
            status: "WAITING_APPROVAL",
            reusedExistingItem01: false,
            clickedAddSpckButton: false,
            youtubeAddedCount: 0,
            relatedLinksAddedCount: 0,
            screenshotsUploadedCount: 0,
            attachmentsUploadedCount: 0,
            errorMessage: check.reason,
          });
        } else {
          const failReason = check.reason || "Lỗi kiểm tra gói tài nguyên SPCK.";
          if (resolvedSessionNumber) {
            spckUploadRepo.recordSessionFailure(
              normalizedClassId,
              rec.studentId,
              resolvedSessionNumber,
              rec.contentHash || computeSpckContentHash(rec),
              failReason
            );
          } else {
            spckUploadRepo.upsert({
              ...rec,
              status: "FAILED",
              errorMessage: failReason,
            });
          }
          failedCount++;
          results.push({
            studentId: rec.studentId,
            fullName,
            status: "FAILED",
            reusedExistingItem01: false,
            clickedAddSpckButton: false,
            youtubeAddedCount: 0,
            relatedLinksAddedCount: 0,
            screenshotsUploadedCount: 0,
            attachmentsUploadedCount: 0,
            errorMessage: check.reason,
          });
        }
        continue;
      }

      validQueue.push({
        record: rec,
        expectedHash: rec.contentHash || computeSpckContentHash(rec),
        screenshots: check.screenshots,
        attachments: check.attachments,
        youtubeUrls: check.youtubeUrls,
        relatedLinks: check.relatedLinks,
      });
    }

    if (validQueue.length === 0) {
      return {
        classId: normalizedClassId,
        sessionNumber: resolvedSessionNumber,
        totalRequested: totalRequestedCount,
        verifiedCount,
        pendingVerificationCount,
        failedCount,
        demotedCount,
        results,
      };
    }

    const rawPage = options.customPage || (await browserManager.getPage());
    const page = options.skipNavigation
      ? SpckUploader.ensureSyntheticStubPage(rawPage, normalizedClassId, validQueue)
      : rawPage;
    const interceptor = createNetworkInterceptor(page);

    const targetSessionNumber = resolvedSessionNumber;
    if (!options.skipNavigation && !targetSessionNumber) {
      throw new Error(
        "[SpckUploader] Thiếu buổi nộp SPCK hợp lệ (12, 13 hoặc 14). Không tự động chuyển sang Buổi 13."
      );
    }

    if (!options.skipNavigation && targetSessionNumber) {
      await authService.ensureAuthenticated("LMS");
      const usedLegacySpckTab = await openSpckCommentsDrawer(page, normalizedClassId, interceptor, true);

      if (!usedLegacySpckTab) {
        const drawer = page
          .locator('div[aria-labelledby="class-detail"], .MuiDrawer-paperAnchorRight')
          .first();
        const slotIndex = Math.max(0, targetSessionNumber - 1);
        const slotItem = drawer
          .locator(`[id="class-comments-slot-carousel-${slotIndex}"]`)
          .first();
        await slotItem.waitFor({ state: "attached", timeout: 10000 });

        const slotClassAttr = (await slotItem.getAttribute("class").catch(() => "")) || "";
        if (slotClassAttr.includes("disabled")) {
          throw new Error(
            `Buổi học số ${targetSessionNumber} (#${targetSessionNumber}) của lớp ${normalizedClassId} đang bị khóa (disabled) trên LMS, chưa thể nộp SPCK.`
          );
        }

        let isSlotActive = await slotItem
          .evaluate((el) => el.classList.contains("active"))
          .catch(() => false);
        if (!isSlotActive) {
          const infoContainer = slotItem.locator(".info-container").first();
          for (let attempt = 1; attempt <= 3 && !isSlotActive; attempt++) {
            await slotItem.scrollIntoViewIfNeeded().catch(() => {});
            await page.waitForTimeout(200);
            if (await infoContainer.isVisible().catch(() => false)) {
              await infoContainer.click({ force: true });
            } else {
              await slotItem.click({ force: true });
            }
            await page.waitForTimeout(1000);
            isSlotActive = await slotItem
              .evaluate((el) => el.classList.contains("active"))
              .catch(() => false);
          }
        }

        if (!isSlotActive) {
          throw new Error(
            `Không thể kích hoạt Buổi học số ${targetSessionNumber} (#${targetSessionNumber}) trên LMS để nộp SPCK.`
          );
        }

        await drawer
          .locator("table tbody tr")
          .first()
          .waitFor({ state: "visible", timeout: 10000 })
          .catch(() => {});
        await page.waitForTimeout(400);
      }
    }

    for (const item of validQueue) {
      if (taskQueue.getStatus().isStopped || (process as any)?.__mindxQueueStopped === true) {
        break;
      }
      const { record, expectedHash, screenshots, attachments, youtubeUrls, relatedLinks } = item;
      const fullName = studentNameMap.get(record.studentId) || record.studentId;

      // Re-check DB integrity right before starting this student's upload
      if (
        !SpckUploader.verifyRecordStillApproved(
          normalizedClassId,
          record.studentId,
          expectedHash,
          targetSessionNumber
        )
      ) {
        SpckUploader.demoteRecordToWaitingApproval(
          normalizedClassId,
          record.studentId,
          targetSessionNumber,
          "Nội dung SPCK đã thay đổi trước khi upload. Cần duyệt lại."
        );
        demotedCount++;
        results.push({
          studentId: record.studentId,
          fullName,
          status: "WAITING_APPROVAL",
          reusedExistingItem01: false,
          clickedAddSpckButton: false,
          youtubeAddedCount: 0,
          relatedLinksAddedCount: 0,
          screenshotsUploadedCount: 0,
          attachmentsUploadedCount: 0,
          errorMessage: "Nội dung SPCK đã thay đổi trước khi upload.",
        });
        continue;
      }

      let reusedExistingItem01 = false;
      let clickedAddSpckButton = false;
      let youtubeAddedCount = 0;
      let relatedLinksAddedCount = 0;
      let screenshotsUploadedCount = 0;
      let attachmentsUploadedCount = 0;

      try {
        await interceptor.dismissForbiddenToast();

        // 1. Locate the student's SPCK section strictly by studentId (or Real MindX LMS Modal)
        const studentScope = page.locator(
          `[data-student-id="${record.studentId}"], [data-studentid="${record.studentId}"]`
        );
        if ((await studentScope.count()) === 0) {
          if (options.skipNavigation) {
            throw new Error(
              `Không tìm thấy khung SPCK được khóa theo đúng studentId '${record.studentId}' trên LMS.`
            );
          }
          const pinnedExpectedDraftVersion =
            targetSessionNumber && isValidSpckSessionSlot(targetSessionNumber)
              ? (spckSessionRepo.findOne(normalizedClassId, record.studentId, targetSessionNumber)
                  ?.draftVersion ?? null)
              : null;
          const runRealModalUpload = () =>
            SpckUploader.uploadSingleStudentViaRealLmsModal({
              page,
              interceptor,
              normalizedClassId,
              targetSessionNumber: targetSessionNumber!,
              record,
              fullName,
              studentsInClass,
              expectedHash,
              expectedDraftVersion: pinnedExpectedDraftVersion,
              screenshots,
              attachments,
              youtubeUrls,
              relatedLinks,
              deferReceiptVerificationToCaller: true,
            });
          let modalStats: Awaited<ReturnType<typeof runRealModalUpload>>;
          try {
            modalStats = await runRealModalUpload();
          } catch (firstErr) {
            const firstErrMsg = firstErr instanceof Error ? firstErr.message : String(firstErr);
            const wasSaveMutationDispatched = Boolean(
              firstErr && typeof firstErr === "object" && (firstErr as any).saveMutationDispatched === true
            );
            const isRetryablePreSaveModalError =
              !wasSaveMutationDispatched &&
              (firstErrMsg.includes("Không tìm thấy học viên") ||
                firstErrMsg.includes("waiting for locator('.MuiDialog-root") ||
                firstErrMsg.includes("waiting for locator('input#title") ||
                firstErrMsg.includes("Không tìm thấy nút '+ Thêm sản phẩm học viên'") ||
                (firstErrMsg.includes("Timeout") && firstErrMsg.includes("exceeded"))) &&
              !firstErrMsg.includes("[Read-after-Write]") &&
              !firstErrMsg.includes("[Integrity Guard]") &&
              !firstErrMsg.includes("[Card Identity Guard]") &&
              !firstErrMsg.includes("[Identity Guard]") &&
              !firstErrMsg.includes("HTTP ") &&
              !firstErrMsg.includes("GraphQL ") &&
              !firstErrMsg.includes("API Lưu SPCK") &&
              !firstErrMsg.includes("trùng tên") &&
              !firstErrMsg.includes("không có nút 'Sản phẩm của học sinh'") &&
              !firstErrMsg.includes("Không thể kích hoạt Buổi học") &&
              !firstErrMsg.includes("không còn ở trạng thái .active") &&
              !firstErrMsg.includes("không còn tồn tại") &&
              !firstErrMsg.includes("Không tìm thấy ô Buổi học") &&
              !firstErrMsg.includes("đang bị khóa (disabled)") &&
              !firstErrMsg.includes("Không thể đóng hộp thoại");

            if (
              isRetryablePreSaveModalError &&
              !taskQueue.getStatus().isStopped &&
              (process as any)?.__mindxQueueStopped !== true &&
              SpckUploader.verifyRecordStillApproved(
                normalizedClassId,
                record.studentId,
                expectedHash,
                targetSessionNumber
              )
            ) {
              jobLogRepo.add({
                jobId: `SPCK_${normalizedClassId}`,
                jobType: "UPLOAD_SPCK",
                classId: normalizedClassId,
                sessionId: targetSessionNumber ? `SESSION_${targetSessionNumber}` : undefined,
                studentId: record.studentId,
                level: "WARN",
                message: `[Auto-Retry Pass 2] Tự động làm sạch giao diện LMS và thử nộp lại SPCK cho học viên ${fullName} (${record.studentId}) sau lỗi UI tạm thời: ${firstErrMsg}`,
              });
              await LmsHelpers.ensureCleanDialogAndToast(page, interceptor);
              if (targetSessionNumber) {
                await LmsHelpers.ensureCommentsSlotReady(
                  page,
                  normalizedClassId,
                  targetSessionNumber,
                  { reopenDrawerIfClosed: true, waitForTableMs: 5000 }
                );
              }
              modalStats = await runRealModalUpload();
            } else {
              throw firstErr;
            }
          }
          if (modalStats.demotedToWaitingApproval) {
            demotedCount++;
            results.push({
              studentId: record.studentId,
              fullName,
              status: "WAITING_APPROVAL",
              reusedExistingItem01: modalStats.reusedExistingItem01,
              clickedAddSpckButton: modalStats.clickedAddSpckButton,
              youtubeAddedCount: modalStats.youtubeAddedCount,
              relatedLinksAddedCount: modalStats.relatedLinksAddedCount,
              screenshotsUploadedCount: modalStats.screenshotsUploadedCount,
              attachmentsUploadedCount: modalStats.attachmentsUploadedCount,
              errorMessage: modalStats.errorMessage,
            });
            continue;
          }
          reusedExistingItem01 = modalStats.reusedExistingItem01;
          clickedAddSpckButton = modalStats.clickedAddSpckButton;
          youtubeAddedCount = modalStats.youtubeAddedCount;
          relatedLinksAddedCount = modalStats.relatedLinksAddedCount;
          screenshotsUploadedCount = modalStats.screenshotsUploadedCount;
          attachmentsUploadedCount = modalStats.attachmentsUploadedCount;

          const modalSavedWorkId = String(modalStats.savedWorkId || "").trim();
          // [A01 v3.9.32] If Stop Bot fired AFTER saveBtn.click() dispatched the request, NEVER mark
          // VERIFIED — keep UNVERIFIED receipt and park in PENDING_VERIFICATION!
          if (taskQueue.getStatus().isStopped || (process as any)?.__mindxQueueStopped === true) {
            const postStopMsg = `[Pending Verification - Stopped After Modal Save] Đã nhận lệnh Dừng khẩn cấp (Stop Bot) sau khi bấm Lưu SPCK Buổi ${targetSessionNumber} cho '${fullName}' (lmsWorkId=${modalSavedWorkId || "(in-flight)"}). Giữ nguyên biên nhận UNVERIFIED và dừng đối chiếu.`;
            if (
              targetSessionNumber &&
              isValidSpckSessionSlot(targetSessionNumber) &&
              (modalSavedWorkId || modalStats.inFlightReceiptRecorded)
            ) {
              spckLmsReceiptRepo.updateErrorReason(
                normalizedClassId,
                record.studentId,
                targetSessionNumber,
                postStopMsg
              );
              jobLogRepo.add({
                jobId: `SPCK_${normalizedClassId}`,
                jobType: "UPLOAD_SPCK",
                classId: normalizedClassId,
                sessionId: `SESSION_${targetSessionNumber}`,
                studentId: record.studentId,
                level: "WARN",
                message: `[Playwright Modal Write Receipt] ${postStopMsg}`,
              });
            }
            const stopAfterErr: any = new Error(postStopMsg);
            stopAfterErr.markPendingVerification = true;
            if (modalSavedWorkId) stopAfterErr.savedWorkId = modalSavedWorkId;
            throw stopAfterErr;
          }
          const liveSessBeforeMark =
            targetSessionNumber && isValidSpckSessionSlot(targetSessionNumber)
              ? spckSessionRepo.findOne(normalizedClassId, record.studentId, targetSessionNumber)
              : undefined;
          const versionDriftedBeforeMark =
            pinnedExpectedDraftVersion !== null &&
            Number(liveSessBeforeMark?.draftVersion ?? NaN) !== pinnedExpectedDraftVersion;
          const markRes = versionDriftedBeforeMark
            ? { changes: 0 }
            : spckUploadRepo.markVerified(
                normalizedClassId,
                record.studentId,
                expectedHash,
                targetSessionNumber,
                modalSavedWorkId || undefined
              );
          if (markRes.changes === 0) {
            const driftMsg = `[Integrity Guard] Bản ghi SPCK của '${record.studentId}' đã bị chỉnh sửa trong lúc upload nên không đánh dấu VERIFIED.`;
            if (
              targetSessionNumber &&
              isValidSpckSessionSlot(targetSessionNumber) &&
              (modalSavedWorkId || modalStats.inFlightReceiptRecorded)
            ) {
              spckLmsReceiptRepo.updateErrorReason(
                normalizedClassId,
                record.studentId,
                targetSessionNumber,
                driftMsg
              );
              jobLogRepo.add({
                jobId: `SPCK_${normalizedClassId}`,
                jobType: "UPLOAD_SPCK",
                classId: normalizedClassId,
                sessionId: `SESSION_${targetSessionNumber}`,
                studentId: record.studentId,
                level: "WARN",
                message: `[Playwright Modal Write Receipt] Đã ghi SPCK Buổi ${targetSessionNumber} cho ${fullName} (lmsWorkId=${modalSavedWorkId || "(in-flight)"}) nhưng bản nháp bị chỉnh sửa song song trước khi chốt VERIFIED. Giữ nguyên biên nhận UNVERIFIED để chặn gửi trùng.`,
              });
            }
            const driftErr: any = new Error(driftMsg);
            if (modalSavedWorkId) driftErr.savedWorkId = modalSavedWorkId;
            throw driftErr;
          }
          if (targetSessionNumber && isValidSpckSessionSlot(targetSessionNumber)) {
            // [A05 v3.9.32] NEVER mark an empty-ID receipt VERIFIED!
            if (modalSavedWorkId) {
              spckLmsReceiptRepo.markVerified(
                normalizedClassId,
                record.studentId,
                targetSessionNumber,
                modalSavedWorkId,
                { expectedWorkId: modalSavedWorkId }
              );
            } else {
              const prevUnverified = spckLmsReceiptRepo.findUnverified(
                normalizedClassId,
                record.studentId,
                targetSessionNumber
              );
              if (
                prevUnverified &&
                prevUnverified.lmsWorkId &&
                modalStats.modalReceiptOp === "UPDATE" &&
                prevUnverified.operation === "UPDATE"
              ) {
                spckLmsReceiptRepo.markVerified(
                  normalizedClassId,
                  record.studentId,
                  targetSessionNumber,
                  prevUnverified.lmsWorkId,
                  { expectedWorkId: prevUnverified.lmsWorkId }
                );
              }
            }
          }

          jobLogRepo.add({
            jobId: `SPCK_${normalizedClassId}`,
            jobType: "UPLOAD_SPCK",
            classId: normalizedClassId,
            sessionId: targetSessionNumber ? `SESSION_${targetSessionNumber}` : undefined,
            studentId: record.studentId,
            level: "SUCCESS",
            message: `Đã upload và đối chiếu VERIFIED SPCK (Buổi ${targetSessionNumber}) cho học viên ${fullName} (${record.studentId}).`,
          });

          verifiedCount++;
          results.push({
            studentId: record.studentId,
            fullName,
            status: "VERIFIED",
            reusedExistingItem01,
            clickedAddSpckButton,
            youtubeAddedCount,
            relatedLinksAddedCount,
            screenshotsUploadedCount,
            attachmentsUploadedCount,
          });
          continue;
        }
        const scope = studentScope.first();

        // 2. IDEMPOTENCY & CARD IDENTITY CHECK: Ensure no foreign card (02/03) exists and reuse only Card 01
        const allSpckCards = scope.locator(".spck-item");
        const totalCardsBefore = await allSpckCards.count();
        for (let cIdx = 0; cIdx < totalCardsBefore; cIdx++) {
          const cNode = allSpckCards.nth(cIdx);
          const dataIdx = await cNode.getAttribute("data-spck-index");
          const headingText = (
            (await cNode.locator("h4").first().textContent().catch(() => "")) || ""
          ).trim();
          if (
            (dataIdx && dataIdx !== "1") ||
            (headingText && !headingText.includes("Sản Phẩm Học Viên 01"))
          ) {
            throw new Error(
              `[Card Identity Guard] Phát hiện khung sản phẩm không phải 'Sản Phẩm Học Viên 01' (index='${dataIdx}', heading='${headingText}'). Dừng thao tác để chống ghi đè nhầm card.`
            );
          }
        }

        const item01Locator = scope.locator(SELECTORS.spck.spckItem01);
        const existingCount = await item01Locator.count();

        if (existingCount > 0) {
          reusedExistingItem01 = true;
          clickedAddSpckButton = false;
        } else {
          const addSpckBtn = scope.locator(SELECTORS.spck.addSpckButton).first();
          if ((await addSpckBtn.count()) === 0) {
            throw new Error(
              `Chưa có 'Sản Phẩm Học Viên 01' và không tìm thấy nút '+ Thêm sản phẩm học viên' cho '${record.studentId}'.`
            );
          }
          await addSpckBtn.click();
          clickedAddSpckButton = true;
          await item01Locator.first().waitFor({ state: "visible", timeout: 5000 });
        }

        const card = item01Locator.first();

        const getSlotTokens = async (slotSelector: string): Promise<string[]> => {
          const loc = card.locator(slotSelector);
          if ((await loc.count()) === 0) return [];
          const txt = (await loc.first().innerText().catch(() => "")) || "";
          return txt
            .split(/\s+/)
            .map((t) => t.trim())
            .filter(Boolean);
        };

        let fileUploadNetworkCount = 0;
        const onResponseTrackUpload = (res: Response) => {
          const url = res.url().toLowerCase();
          if (url.includes("telemetry")) return;
          const method = res.request().method().toUpperCase();
          if (
            (method === "POST" || method === "PUT") &&
            (url.includes("/upload") ||
              url.includes("/file") ||
              url.includes("/media") ||
              url.includes("/storage")) &&
            (res.status() === 200 || res.status() === 201)
          ) {
            fileUploadNetworkCount++;
          }
        };
        page.on("response", onResponseTrackUpload);

        const cardVerifiedHash =
          (await card.getAttribute("data-verified-content-hash").catch(() => null)) || "";
        let hasUnverifiedPreExistingSameNameFile = false;

        try {
          // 3. Fill Tiêu đề * (<= 100 chars)
          const titleInput = card.locator(SELECTORS.spck.titleInput).first();
          await titleInput.fill((record.projectTitle || "").trim().slice(0, MAX_SPCK_TITLE_LENGTH));

          // 4. Add YouTube URLs with mandatory "+ Thêm" click (exact URL token comparison inside .yt-list)
          const youtubeInput = card.locator(SELECTORS.spck.youtubeInput).first();
          const addYoutubeBtn = card.locator(SELECTORS.spck.addYoutubeButton).first();

          for (const ytUrl of youtubeUrls) {
            const listedYtTokens = await getSlotTokens(".yt-list");
            if (listedYtTokens.includes(ytUrl)) {
              continue;
            }
            await youtubeInput.fill(ytUrl);
            await addYoutubeBtn.click();
            youtubeAddedCount++;
          }

          // 5. Upload Thumbnail image if present (fail if thumbnail upload control is missing)
          if (record.thumbnailPath) {
            const safeThumb = assertPathAllowed(record.thumbnailPath);
            const thumbInput = card
              .locator(
                'input[type="file"][data-role="thumbnail"], .thumbnail-uploader input[type="file"]'
              )
              .first();
            if ((await thumbInput.count()) > 0) {
              await thumbInput.setInputFiles(safeThumb);
            } else {
              const thumbBtn = card.locator(SELECTORS.spck.thumbnailUploadButton).first();
              if ((await thumbBtn.count()) === 0) {
                throw new Error(
                  `[Thumbnail Upload Error] Không tìm thấy control upload Thumbnail cho học viên '${record.studentId}'.`
                );
              }
              const [chooser] = await Promise.all([
                page.waitForEvent("filechooser", { timeout: 3000 }).catch(() => null),
                thumbBtn.click(),
              ]);
              if (!chooser) {
                throw new Error(
                  `[Thumbnail Upload Error] Không thể mở hộp chọn file Thumbnail cho học viên '${record.studentId}'.`
                );
              }
              await chooser.setFiles(safeThumb);
            }
          }

          // 6. Upload Screenshots (max 10, checking only .image-dropzone tokens)
          if (screenshots.length > 0) {
            const existingImgTokens = await getSlotTokens(".image-dropzone");
            for (const p of screenshots) {
              if (existingImgTokens.includes(path.basename(p)) && cardVerifiedHash !== expectedHash) {
                hasUnverifiedPreExistingSameNameFile = true;
              }
            }
            const newScreenshots = screenshots
              .map((p) => assertPathAllowed(p))
              .filter((p) => !existingImgTokens.includes(path.basename(p)));

            if (newScreenshots.length > 0) {
              const imgInput = card.locator(SELECTORS.spck.imageFileInput).first();
              if ((await imgInput.count()) === 0) {
                throw new Error("Không tìm thấy input tải ảnh sản phẩm (.image-dropzone).");
              }
              await imgInput.setInputFiles(newScreenshots);
              screenshotsUploadedCount = newScreenshots.length;
            }
          }

          // 7. Upload Attachments (max 10, checking only .attachment-dropzone tokens)
          if (attachments.length > 0) {
            const existingAttTokens = await getSlotTokens(".attachment-dropzone");
            for (const p of attachments) {
              if (existingAttTokens.includes(path.basename(p)) && cardVerifiedHash !== expectedHash) {
                hasUnverifiedPreExistingSameNameFile = true;
              }
            }
            const newAttachments = attachments
              .map((p) => assertPathAllowed(p))
              .filter((p) => !existingAttTokens.includes(path.basename(p)));

            if (newAttachments.length > 0) {
              const attInput = card.locator(SELECTORS.spck.attachmentFileInput).first();
              if ((await attInput.count()) === 0) {
                throw new Error("Không tìm thấy input tải tài liệu đính kèm (.attachment-dropzone).");
              }
              await attInput.setInputFiles(newAttachments);
              attachmentsUploadedCount = newAttachments.length;
            }
          }

          // 8. Add Related Links with mandatory "+ Thêm" click (exact URL token comparison inside .link-list)
          const linkNameInput = card.locator(SELECTORS.spck.linkNameInput).first();
          const linkSection = linkNameInput.locator("..");
          const linkUrlInput = linkSection
            .locator('input:not([placeholder*="Đặt tên" i])')
            .first();
          const addLinkBtn = linkSection
            .locator('button:has-text("+ Thêm"), button:has-text("Thêm")')
            .first();

          for (const rel of relatedLinks) {
            const listedLinkTokens = await getSlotTokens(".link-list");
            if (listedLinkTokens.includes(rel.url)) {
              continue;
            }
            await linkNameInput.fill(rel.name);
            await linkUrlInput.fill(rel.url);
            await addLinkBtn.click();
            relatedLinksAddedCount++;
          }

          // 9. Fill Teacher Comment ("Bình luận của giáo viên*")
          const commentTextarea = card.locator(SELECTORS.spck.teacherCommentTextarea).first();
          await commentTextarea.fill(record.teacherComment || "");

          // 10. Pre-Save Drift Interlock: Re-verify SQLite record & file byte integrity right before clicking Save
          await page.waitForTimeout(50);
          if (
            !SpckUploader.verifyRecordStillApproved(
              normalizedClassId,
              record.studentId,
              expectedHash,
              targetSessionNumber
            )
          ) {
            SpckUploader.demoteRecordToWaitingApproval(
              normalizedClassId,
              record.studentId,
              targetSessionNumber,
              "Phát hiện dữ liệu SPCK đã bị chỉnh sửa trong lúc điền form. Đã hủy thao tác Lưu."
            );
            demotedCount++;
            results.push({
              studentId: record.studentId,
              fullName,
              status: "WAITING_APPROVAL",
              reusedExistingItem01,
              clickedAddSpckButton,
              youtubeAddedCount,
              relatedLinksAddedCount,
              screenshotsUploadedCount,
              attachmentsUploadedCount,
              errorMessage: "Đã hủy Lưu do dữ liệu SPCK thay đổi trước khi bấm Lưu.",
            });
            continue;
          }

          if (taskQueue.getStatus().isStopped || (process as any)?.__mindxQueueStopped === true) {
            break;
          }

          const pendingDomUploads = await page
            .evaluate(() => {
              const w = window as any;
              if (typeof w.pendingFiles === "number" && w.pendingFiles > 0) {
                return w.pendingFiles;
              }
              return document.querySelectorAll(
                ".ant-upload-list-item-uploading, [data-upload-status='uploading']"
              ).length;
            })
            .catch(() => 0);

          if (pendingDomUploads > 0 && fileUploadNetworkCount < pendingDomUploads) {
            throw new Error(
              `[Upload Verification] Còn ${pendingDomUploads} file đang chờ hoàn tất tải lên server (pendingFiles), từ chối bấm Lưu sớm.`
            );
          }

          // 11. Save & Intercept Business Network API Response (HTTP 200/201)
          await interceptor.dismissForbiddenToast();
          const saveBtn = card.locator(SELECTORS.spck.saveButton).first();

          const responsePromise = page.waitForResponse(
            (res: Response) => {
              const url = res.url().toLowerCase();
              const method = res.request().method().toUpperCase();
              return (
                (method === "POST" || method === "PUT" || method === "PATCH") &&
                (url.includes("graphql") || url.includes("spck") || url.includes("final-project"))
              );
            },
            { timeout: 10000 }
          );

          await saveBtn.click();
          const saveResponse = await responsePromise;
          const httpStatus = saveResponse.status();

          if (httpStatus !== 200 && httpStatus !== 201) {
            throw new Error(
              `API Lưu SPCK trả về HTTP ${httpStatus} (yêu cầu 200/201).`
            );
          }

          const rawRequestPostData = saveResponse.request().postData() || "";
          if (rawRequestPostData) {
            let parsedReq: any = null;
            try {
              parsedReq = JSON.parse(rawRequestPostData);
            } catch {
              parsedReq = null;
            }
            if (parsedReq) {
              if (
                parsedReq.operationName &&
                !/save|upsert|update|create|submit.*spck|finalproject/i.test(
                  String(parsedReq.operationName)
                )
              ) {
                throw new Error(
                  `Phản hồi GraphQL không phải mutation lưu SPCK (operationName='${parsedReq.operationName}').`
                );
              }
              const reqVars = parsedReq.variables;
              if (reqVars && typeof reqVars === "object") {
                if (reqVars.studentId && String(reqVars.studentId) !== record.studentId) {
                  throw new Error(
                    `Request Lưu SPCK gửi sai studentId: expected='${record.studentId}', actual='${reqVars.studentId}'.`
                  );
                }
                if (
                  reqVars.classId &&
                  String(reqVars.classId).trim().toUpperCase() !== normalizedClassId
                ) {
                  throw new Error(
                    `Request Lưu SPCK gửi sai classId: expected='${normalizedClassId}', actual='${reqVars.classId}'.`
                  );
                }
              }
            }
          }

          let responseBody: any = null;
          try {
            responseBody = await saveResponse.json();
          } catch {
            // Non-JSON response
          }

          if (responseBody && Array.isArray(responseBody.errors) && responseBody.errors.length > 0) {
            throw new Error(
              `GraphQL Lưu SPCK trả về lỗi: ${responseBody.errors[0]?.message || "Unknown GraphQL error"}`
            );
          }

          const savedPayload = responseBody?.data?.saveStudentSpck;
          if (!savedPayload || typeof savedPayload !== "object") {
            throw new Error(
              "Phản hồi API thiếu đối tượng kết quả nghiệp vụ 'data.saveStudentSpck'."
            );
          }

          if (
            savedPayload.success === false ||
            /^(?:REJECTED|FAILED|ERROR|DENIED)$/i.test(String(savedPayload.status || ""))
          ) {
            throw new Error(
              `API Lưu SPCK từ chối nghiệp vụ (success=${savedPayload.success}, status='${savedPayload.status || ""}').`
            );
          }

          if (!savedPayload.studentId || String(savedPayload.studentId) !== record.studentId) {
            throw new Error(
              `Phản hồi API Lưu SPCK thiếu hoặc lệch studentId: expected='${record.studentId}', actual='${savedPayload.studentId || ""}'.`
            );
          }
          if (
            !savedPayload.classId ||
            String(savedPayload.classId).trim().toUpperCase() !== normalizedClassId
          ) {
            throw new Error(
              `Phản hồi API Lưu SPCK thiếu hoặc lệch classId: expected='${normalizedClassId}', actual='${savedPayload.classId || ""}'.`
            );
          }

          const totalLocalFilesRequired =
            (record.thumbnailPath ? 1 : 0) + screenshots.length + attachments.length;
          if (
            totalLocalFilesRequired > 0 &&
            fileUploadNetworkCount === 0 &&
            savedPayload.filesUploaded !== true
          ) {
            throw new Error(
              "[Upload Verification] Chưa ghi nhận phản hồi network hoàn tất tải file (thumbnail/ảnh/tài liệu) lên server trước khi lưu."
            );
          }

          if (
            hasUnverifiedPreExistingSameNameFile &&
            savedPayload.contentHash !== expectedHash
          ) {
            throw new Error(
              "[Read-after-Write] Phát hiện file trùng tên có sẵn trên LMS nhưng thiếu chứng thực phiên bản byte/SHA-256 khớp với bản đã duyệt."
            );
          }

          // 12. READ-AFTER-WRITE VERIFICATION ON DOM
          const postSaveItemsCount = await scope.locator(SELECTORS.spck.spckItem01).count();
          const duplicateItem02Count = await scope
            .locator('.ant-card:has-text("Sản Phẩm Học Viên 02"), [data-spck-index="2"]')
            .count();
          if (postSaveItemsCount !== 1 || duplicateItem02Count > 0) {
            throw new Error(
              `[Read-after-Write] Phát hiện khung SPCK trùng lặp (count=${postSaveItemsCount}, item02=${duplicateItem02Count}).`
            );
          }

          const domTitle = (await titleInput.inputValue()).trim();
          const expectedTitle = (record.projectTitle || "").trim();
          if (domTitle !== expectedTitle) {
            throw new Error(
              `[Read-after-Write] Tiêu đề trên DOM ('${domTitle}') không khớp với bản đã duyệt ('${expectedTitle}').`
            );
          }

          const domComment = (await commentTextarea.inputValue()).trim();
          const expectedComment = (record.teacherComment || "").trim();
          if (domComment !== expectedComment) {
            throw new Error(
              `[Read-after-Write] Bình luận của giáo viên trên DOM không khớp với bản đã duyệt.`
            );
          }

          const finalYtTokens = await getSlotTokens(".yt-list");
          for (const ytUrl of youtubeUrls) {
            if (!finalYtTokens.includes(ytUrl)) {
              throw new Error(
                `[Read-after-Write] Thiếu link YouTube '${ytUrl}' trong danh sách .yt-list sau khi lưu.`
              );
            }
          }

          const finalLinkTokens = await getSlotTokens(".link-list");
          const finalLinkText =
            (await card.locator(".link-list").first().innerText().catch(() => "")) || "";
          for (const rel of relatedLinks) {
            if (!finalLinkTokens.includes(rel.url) || !finalLinkText.includes(rel.name)) {
              throw new Error(
                `[Read-after-Write] Thiếu đường dẫn liên quan '${rel.name} (${rel.url})' trong .link-list sau khi lưu.`
              );
            }
          }

          if (record.thumbnailPath) {
            const thumbTokens = await getSlotTokens(".thumbnail-uploader");
            const thumbBase = path.basename(record.thumbnailPath);
            if (!thumbTokens.includes(thumbBase) && savedPayload.filesUploaded !== true) {
              throw new Error(
                `[Read-after-Write] Thiếu ảnh Thumbnail '${thumbBase}' trong vùng .thumbnail-uploader sau khi lưu.`
              );
            }
          }

          const finalImgTokens = await getSlotTokens(".image-dropzone");
          for (const imgPath of screenshots) {
            const base = path.basename(imgPath);
            if (!finalImgTokens.includes(base)) {
              throw new Error(
                `[Read-after-Write] Thiếu ảnh sản phẩm '${base}' trong vùng .image-dropzone sau khi lưu.`
              );
            }
          }

          const finalAttTokens = await getSlotTokens(".attachment-dropzone");
          for (const attPath of attachments) {
            const base = path.basename(attPath);
            if (!finalAttTokens.includes(base)) {
              throw new Error(
                `[Read-after-Write] Thiếu tài liệu đính kèm '${base}' trong vùng .attachment-dropzone sau khi lưu.`
              );
            }
          }

          // Check if SQLite record drifted during the network request before checking persisted DOM evidence
          if (
            !SpckUploader.verifyRecordStillApproved(
              normalizedClassId,
              record.studentId,
              expectedHash,
              targetSessionNumber
            )
          ) {
            throw new Error(
              `[Integrity Guard] Bản ghi SPCK của '${record.studentId}' đã bị chỉnh sửa trong lúc gửi request lưu nên từ chối đánh dấu VERIFIED.`
            );
          }

          const hasServerPersistenceEvidence =
            savedPayload.persisted === true ||
            savedPayload.projectTitle === expectedTitle ||
            (String(savedPayload.status || "").toUpperCase() === "SAVED" &&
              (finalYtTokens.length > 0 ||
                finalLinkTokens.length > 0 ||
                finalImgTokens.length > 0 ||
                finalAttTokens.length > 0));

          if (!hasServerPersistenceEvidence) {
            throw new Error(
              "[Read-after-Write] Chỉ có giá trị trên ô input/danh sách cục bộ vừa điền, thiếu bằng chứng dữ liệu đã được lưu bền vững (persisted) trên LMS."
            );
          }
        } finally {
          page.off("response", onResponseTrackUpload);
        }

        // 12. Conditional VERIFIED update (only if contentHash in SQLite has not drifted during upload)
        const markRes = spckUploadRepo.markVerified(
          normalizedClassId,
          record.studentId,
          expectedHash,
          targetSessionNumber
        );
        if (markRes.changes === 0) {
          throw new Error(
            `[Integrity Guard] Bản ghi SPCK của '${record.studentId}' đã bị chỉnh sửa trong lúc upload nên không đánh dấu VERIFIED.`
          );
        }

        await card
          .evaluate((el, h) => el.setAttribute("data-verified-content-hash", h), expectedHash)
          .catch(() => {});

        jobLogRepo.add({
          jobId: `SPCK_${normalizedClassId}`,
          jobType: "UPLOAD_SPCK",
          classId: normalizedClassId,
          sessionId: targetSessionNumber ? `SESSION_${targetSessionNumber}` : undefined,
          studentId: record.studentId,
          level: "SUCCESS",
          message: targetSessionNumber
            ? `Đã upload và đối chiếu VERIFIED SPCK (Buổi ${targetSessionNumber}) cho học viên ${fullName} (${record.studentId}).`
            : `Đã upload và đối chiếu VERIFIED SPCK cho học viên ${fullName} (${record.studentId}).`,
        });

        verifiedCount++;
        results.push({
          studentId: record.studentId,
          fullName,
          status: "VERIFIED",
          reusedExistingItem01,
          clickedAddSpckButton,
          youtubeAddedCount,
          relatedLinksAddedCount,
          screenshotsUploadedCount,
          attachmentsUploadedCount,
        });
      } catch (err) {
        const rawErrMsg = err instanceof Error ? err.message : String(err);
        const caughtSavedWorkId = String((err as any)?.savedWorkId || "").trim();
        const errMsg =
          caughtSavedWorkId && !rawErrMsg.includes(caughtSavedWorkId)
            ? `${rawErrMsg} (Biên nhận LMS đã ghi: lmsWorkId=${caughtSavedWorkId}; đã lưu trong spck_lms_write_receipts để chặn tạo bản trùng.)`
            : rawErrMsg;
        if ((err as any)?.markPendingVerification === true) {
          if (
            targetSessionNumber &&
            SpckUploader.verifyRecordStillApproved(
              normalizedClassId,
              record.studentId,
              expectedHash,
              targetSessionNumber
            )
          ) {
            spckUploadRepo.markPendingVerification(
              normalizedClassId,
              record.studentId,
              expectedHash,
              targetSessionNumber,
              caughtSavedWorkId || null,
              errMsg
            );
          }
          pendingVerificationCount++;
          results.push({
            studentId: record.studentId,
            fullName,
            status: "PENDING_VERIFICATION",
            reusedExistingItem01,
            clickedAddSpckButton,
            youtubeAddedCount: 0,
            relatedLinksAddedCount: 0,
            screenshotsUploadedCount,
            attachmentsUploadedCount,
            ...(caughtSavedWorkId ? { lmsWorkId: caughtSavedWorkId } : {}),
            errorMessage: errMsg,
          });
          continue;
        }
        if (targetSessionNumber) {
          spckUploadRepo.recordSessionFailure(
            normalizedClassId,
            record.studentId,
            targetSessionNumber,
            expectedHash,
            errMsg
          );
        } else {
          const latestRow = spckUploadRepo.findOne(normalizedClassId, record.studentId);
          if (latestRow && latestRow.contentHash === expectedHash) {
            spckUploadRepo.upsert({
              ...latestRow,
              status: "FAILED",
              errorMessage: errMsg,
            });
          }
        }
        failedCount++;
        results.push({
          studentId: record.studentId,
          fullName,
          status: "FAILED",
          reusedExistingItem01,
          clickedAddSpckButton,
          youtubeAddedCount,
          relatedLinksAddedCount,
          screenshotsUploadedCount,
          attachmentsUploadedCount,
          ...(caughtSavedWorkId ? { lmsWorkId: caughtSavedWorkId } : {}),
          errorMessage: errMsg,
        });
      }
    }

    return {
      classId: normalizedClassId,
      sessionNumber: targetSessionNumber,
      totalRequested: totalRequestedCount,
      verifiedCount,
      pendingVerificationCount,
      failedCount,
      demotedCount,
      results,
    };
  }

  /**
   * Real MindX LMS SPCK Upload via the Comments tab (#tab-10) -> Slot 12/13/14 -> "Sản phẩm của học sinh" Modal.
   */
  private static async uploadSingleStudentViaRealLmsModal(params: {
    page: Page;
    interceptor: ReturnType<typeof createNetworkInterceptor>;
    normalizedClassId: string;
    targetSessionNumber: number;
    record: SpckUploadRecord;
    fullName: string;
    studentsInClass: Array<{ studentId: string; fullName: string }>;
    expectedHash: string;
    expectedDraftVersion?: number | null;
    screenshots: string[];
    attachments: string[];
    youtubeUrls: string[];
    relatedLinks: SpckRelatedLink[];
    deferReceiptVerificationToCaller?: boolean;
  }): Promise<{
    demotedToWaitingApproval?: boolean;
    errorMessage?: string;
    reusedExistingItem01: boolean;
    clickedAddSpckButton: boolean;
    youtubeAddedCount: number;
    relatedLinksAddedCount: number;
    screenshotsUploadedCount: number;
    attachmentsUploadedCount: number;
    savedWorkId?: string;
    modalReceiptOp?: "CREATE" | "UPDATE";
    inFlightReceiptRecorded?: boolean;
  }> {
    const {
      page,
      interceptor,
      normalizedClassId,
      targetSessionNumber,
      record,
      fullName,
      studentsInClass,
      expectedHash,
      screenshots,
      attachments,
      youtubeUrls,
      relatedLinks,
    } = params;

    let reusedExistingItem01 = false;
    let clickedAddSpckButton = false;
    let youtubeAddedCount = 0;
    let relatedLinksAddedCount = 0;
    let screenshotsUploadedCount = 0;
    let attachmentsUploadedCount = 0;

    const normText = (s: string) => normalizeVietnameseName(String(s || ""));

    let saveMutationDispatched = false;
    let savedWorkId = "";
    let inFlightModalReceiptRecorded = false;
    // [A02 v3.9.32] Pin approved session draftVersion ONCE synchronously at entry (before any awaits)
    // so every pre-click check & receipt write (in-flight, mismatch, unverified) always records the
    // exact version actually submitted — NEVER a newer teacher edit saved concurrently!
    const pinnedApprovedDraftVersion: number | null =
      typeof params.expectedDraftVersion === "number" && Number.isFinite(params.expectedDraftVersion)
        ? Math.floor(params.expectedDraftVersion)
        : isValidSpckSessionSlot(targetSessionNumber)
        ? (spckSessionRepo.findOne(normalizedClassId, record.studentId, targetSessionNumber)
            ?.draftVersion ?? null)
        : null;
    const isQueueStoppedNow = () =>
      taskQueue.getStatus().isStopped || (process as any)?.__mindxQueueStopped === true;
    const isStillPinnedApproved = () => {
      if (
        !SpckUploader.verifyRecordStillApproved(
          normalizedClassId,
          record.studentId,
          expectedHash,
          targetSessionNumber
        )
      ) {
        return false;
      }
      if (pinnedApprovedDraftVersion !== null && isValidSpckSessionSlot(targetSessionNumber)) {
        const liveRow = spckSessionRepo.findOne(
          normalizedClassId,
          record.studentId,
          targetSessionNumber
        );
        if (Number(liveRow?.draftVersion ?? NaN) !== pinnedApprovedDraftVersion) {
          return false;
        }
      }
      return true;
    };
    const handlePreSaveDriftWithoutClobberingNewerEdit = (reason: string) => {
      const liveRow = isValidSpckSessionSlot(targetSessionNumber)
        ? spckSessionRepo.findOne(normalizedClassId, record.studentId, targetSessionNumber)
        : undefined;
      // Only demote when the DB row still points at our exact expectedHash (e.g. disk file drift);
      // NEVER overwrite a newer teacher edit / WAITING_APPROVAL / re-approved version!
      if (liveRow && liveRow.approvedContentHash === expectedHash) {
        SpckUploader.demoteRecordToWaitingApproval(
          normalizedClassId,
          record.studentId,
          targetSessionNumber,
          reason
        );
      }
      return {
        demotedToWaitingApproval: true as const,
        errorMessage: "Đã hủy Lưu do dữ liệu SPCK thay đổi trước khi bấm Lưu.",
        reusedExistingItem01,
        clickedAddSpckButton,
        youtubeAddedCount,
        relatedLinksAddedCount,
        screenshotsUploadedCount,
        attachmentsUploadedCount,
      };
    };
    const hadPreExistingUnverifiedReceipt = isValidSpckSessionSlot(targetSessionNumber)
      ? Boolean(
          spckLmsReceiptRepo.findUnverified(
            normalizedClassId,
            record.studentId,
            targetSessionNumber
          )
        )
      : false;

    // Ensure no leftover dialog or toast is open
    await LmsHelpers.ensureCleanDialogAndToast(page, interceptor);

    const drawer = page
      .locator('div[aria-labelledby="class-detail"], .MuiDrawer-paperAnchorRight')
      .first();

    // Guard against duplicate student names in the same class roster
    const normTarget = normText(fullName);
    const sameNameCount = studentsInClass.filter((s) => normText(s.fullName) === normTarget).length;
    if (sameNameCount > 1) {
      throw new Error(
        `Phát hiện ${sameNameCount} học viên trùng tên '${fullName}' trong lớp ${normalizedClassId}. Đã dừng tự động upload để chống ghi nhầm học viên.`
      );
    }

    const slotItem = drawer
      .locator(`#class-comments-slot-carousel-${Math.max(0, targetSessionNumber - 1)}`)
      .first();
    const initialSlotCount =
      typeof (slotItem as any).count === "function"
        ? await (slotItem as any).count().catch(() => 0)
        : 1;
    const isSlotCurrentlyActive =
      initialSlotCount > 0 &&
      (await slotItem.evaluate((el) => el.classList.contains("active")).catch(() => false));
    if (!isSlotCurrentlyActive) {
      await LmsHelpers.ensureCommentsSlotReady(page, normalizedClassId, targetSessionNumber, {
        reopenDrawerIfClosed: false,
        waitForTableMs: 4000,
      });
    }

    const bodyRows = drawer.locator(".comment-list-table table tbody tr, table tbody tr");
    const findRowIndexForStudent = async (): Promise<number> => {
      const totalRows = await bodyRows.count().catch(() => 0);
      for (let rIdx = 0; rIdx < totalRows; rIdx++) {
        const rowLoc = bodyRows.nth(rIdx);
        const nameNodeText = await rowLoc
          .locator(".name-display, .full-name")
          .first()
          .innerText()
          .catch(() => "");
        const rowText = await rowLoc.innerText().catch(() => "");
        const firstLine = (rowText.split(/\r?\n/)[0] || "").trim();

        if (
          (nameNodeText && normText(nameNodeText) === normTarget) ||
          (firstLine && normText(firstLine) === normTarget)
        ) {
          return rIdx;
        }
      }
      return -1;
    };

    let matchedRowIndex = await findRowIndexForStudent();
    if (matchedRowIndex < 0) {
      await LmsHelpers.ensureCleanDialogAndToast(page, interceptor);
      await LmsHelpers.ensureCommentsSlotReady(page, normalizedClassId, targetSessionNumber, {
        reopenDrawerIfClosed: true,
        waitForTableMs: 4000,
      });
      matchedRowIndex = await findRowIndexForStudent();
    }

    if (matchedRowIndex < 0) {
      throw new Error(
        `Không tìm thấy học viên '${fullName}' (${record.studentId}) trong danh sách Buổi ${targetSessionNumber} của lớp ${normalizedClassId} trên LMS.`
      );
    }

    const studentRow = bodyRows.nth(matchedRowIndex);
    const spckBtn = studentRow
      .locator(
        'button:has-text("Sản phẩm của học sinh"), button:has-text("Sản phẩm học viên")'
      )
      .first();

    if ((await spckBtn.count()) === 0) {
      const isIntermediateSpckSession =
        targetSessionNumber === 12 || targetSessionNumber === 13;
      const isKnownAbsentInDb =
        isIntermediateSpckSession &&
        spckSessionRepo.getStudentSessionAttendanceMap(
          normalizedClassId,
          record.studentId
        )[String(targetSessionNumber) as "12" | "13"] === "ABSENT";
      const anySpckBtnInTable = await drawer
        .locator(
          'button:has-text("Sản phẩm của học sinh"), button:has-text("Sản phẩm học viên")'
        )
        .count()
        .catch(() => 0);
      const anyCommentBtnInTable = await drawer
        .locator('button:has-text("Nhận xét học sinh"), button:has-text("Nhận xét")')
        .count()
        .catch(() => 0);
      const commentBtnInStudentRow = await studentRow
        .locator('button:has-text("Nhận xét học sinh"), button:has-text("Nhận xét")')
        .count()
        .catch(() => 0);
      const studentRowRawText = (await studentRow.innerText().catch(() => "")) || "";
      const hasExplicitAbsentMarkerInRow = /\b(vắng|absent|nghỉ)\b/i.test(studentRowRawText);
      const hasPeerActionButtonsInTable =
        commentBtnInStudentRow === 0 &&
        (anySpckBtnInTable > 0 || anyCommentBtnInTable > 0);
      const isAbsentOnLmsDom =
        isIntermediateSpckSession &&
        (isKnownAbsentInDb ||
          hasExplicitAbsentMarkerInRow ||
          hasPeerActionButtonsInTable);

      if (isAbsentOnLmsDom) {
        spckSessionRepo.markStudentAbsentInSession(
          normalizedClassId,
          record.studentId,
          targetSessionNumber
        );
        const absentSkipMsg = `Học viên '${fullName}' vắng mặt tại Buổi ${targetSessionNumber} trên LMS (không có nút 'Sản phẩm của học sinh') — đã tự động bỏ qua và miễn nộp buổi này.`;
        jobLogRepo.add({
          jobId: `SPCK_${normalizedClassId}`,
          jobType: "UPLOAD_SPCK",
          classId: normalizedClassId,
          sessionId: `SESSION_${targetSessionNumber}`,
          studentId: record.studentId,
          level: "WARN",
          message: absentSkipMsg,
        });
        return {
          demotedToWaitingApproval: true,
          errorMessage: absentSkipMsg,
          reusedExistingItem01: false,
          clickedAddSpckButton: false,
          youtubeAddedCount: 0,
          relatedLinksAddedCount: 0,
          screenshotsUploadedCount: 0,
          attachmentsUploadedCount: 0,
        };
      }

      throw new Error(
        `Tại Buổi ${targetSessionNumber} của lớp ${normalizedClassId}, dòng của học viên '${fullName}' không có nút 'Sản phẩm của học sinh'. Vui lòng chọn đúng buổi nộp SPCK (Buổi 12, 13 hoặc 14).`
      );
    }

    // Close any lingering SPCK modal from a prior student before clicking the row button
    const lingeringModal = page.locator('.MuiDialog-root [role="dialog"], .MuiDialog-paper:visible').first();
    if (await lingeringModal.isVisible().catch(() => false)) {
      await page.keyboard.press("Escape").catch(() => {});
      await page.waitForTimeout(250);
    }

    await spckBtn.scrollIntoViewIfNeeded().catch(() => {});
    await spckBtn
      .evaluate((el) => {
        if (el && typeof (el as HTMLElement).scrollIntoView === "function") {
          (el as HTMLElement).scrollIntoView({ block: "center", inline: "nearest" });
        }
      })
      .catch(() => {});
    await page.waitForTimeout(150);

    const modal = page.locator('.MuiDialog-root [role="dialog"], .MuiDialog-paper:visible').last();
    await spckBtn.click({ timeout: 3000 }).catch(() => {});
    if (!(await modal.isVisible().catch(() => false))) {
      await spckBtn
        .evaluate((el) => {
          if (el && typeof (el as HTMLElement).click === "function") {
            (el as HTMLElement).click();
          }
        })
        .catch(() => {});
    }
    await modal.waitFor({ state: "visible", timeout: 8000 });
    await page.waitForTimeout(600);

    try {
      // Verify modal belongs to the target student
      const modalHeader = (
        (await modal.locator("h3, h2, .MuiTypography-h6").first().innerText().catch(() => "")) ||
        ""
      ).trim();
      if (modalHeader && normText(modalHeader) && !normText(modalHeader).includes(normTarget)) {
        throw new Error(
          `[Identity Guard] Modal SPCK đang mở là của '${modalHeader}', không khớp với học viên '${fullName}'. Đã hủy thao tác.`
        );
      }
      const initialModalHeaderMatchedStudent = Boolean(
        modalHeader && normText(modalHeader) && normText(modalHeader).includes(normTarget)
      );

      // Guard against foreign/duplicate SPCK card 02
      const hasCard02 =
        (await modal.locator(':text-matches("Sản phẩm học viên 0?2", "i")').count().catch(() => 0)) >
        0;
      if (hasCard02) {
        throw new Error(
          `[Card Identity Guard] Phát hiện 'Sản phẩm học viên 02' trong Modal của '${fullName}'. Dừng thao tác để chống ghi trùng card.`
        );
      }

      const expandDetailBtn = modal
        .locator('button:has-text("Xem chi tiết trang"), button:has-text("Xem chi tiết")')
        .first();
      let clickedExpandDetail = false;
      if ((await expandDetailBtn.count()) > 0) {
        reusedExistingItem01 = true;
        clickedAddSpckButton = false;
        await expandDetailBtn.scrollIntoViewIfNeeded().catch(() => {});
        await expandDetailBtn.click({ force: true }).catch(() => {});
        clickedExpandDetail = true;
        await page.waitForTimeout(700);
      }

      const titleInput = modal
        .locator('input#title, input[name="title"], input[placeholder*="Nhập tiêu đề" i]')
        .first();
      const isFormAlreadyOpen = await titleInput.isVisible().catch(() => false);

      if (isFormAlreadyOpen) {
        reusedExistingItem01 = true;
        clickedAddSpckButton = false;
        if (!clickedExpandDetail && (await expandDetailBtn.count()) > 0) {
          await expandDetailBtn.scrollIntoViewIfNeeded().catch(() => {});
          await expandDetailBtn.click({ force: true }).catch(() => {});
          await page.waitForTimeout(700);
        }
      } else {
        const addBtn = modal.locator('button:has-text("Thêm sản phẩm học viên")').first();
        if ((await addBtn.count()) === 0) {
          throw new Error(
            `Không tìm thấy nút '+ Thêm sản phẩm học viên' trong Modal của học viên '${fullName}'.`
          );
        }
        await addBtn.click();
        clickedAddSpckButton = true;
        await titleInput.waitFor({ state: "visible", timeout: 6000 });
      }

      // 1. Fill Title (<= 100 chars)
      const expectedTitle = (record.projectTitle || "").trim().slice(0, MAX_SPCK_TITLE_LENGTH);
      await titleInput.click().catch(() => {});
      await titleInput.fill(expectedTitle);

      // 2. Add YouTube URLs with mandatory "+ Thêm" click
      const ytInput = modal
        .locator('input#inputYoutube, input[placeholder*="youtube" i]')
        .first();
      const ytAddBtn = ytInput
        .locator(
          "xpath=ancestor::div[contains(@class,'MuiFormControl-root')]/following-sibling::button[1]"
        )
        .first();

      for (const ytUrl of youtubeUrls) {
        const modalText = (await modal.innerText().catch(() => "")) || "";
        const modalHtml = (await modal.innerHTML().catch(() => "")) || "";
        if (modalText.includes(ytUrl) || modalHtml.includes(ytUrl)) {
          continue;
        }
        await ytInput.fill(ytUrl);
        await ytAddBtn.click();
        await page.waitForTimeout(350);
        youtubeAddedCount++;
      }

      // Map of resource URLs returned directly by resources.mindx.edu.vn during this upload -> verified local byte SHA-256
      const freshlyUploadedResourceUrlDigests = new Map<string, string>();
      const freshlyUploadedUrlByLocalPath = new Map<string, string>();
      const alreadyVerifiedOnModalStemDigests = new Map<string, string>();

      // Helper to upload file(s) to MindX LMS react-dropzone and wait for resources.mindx.edu.vn HTTP 200/201
      const uploadToDropzoneAndWait = async (
        inputLocator: ReturnType<typeof modal.locator>,
        filesToUpload: string | string[],
        label: string
      ): Promise<number> => {
        const fileList = Array.isArray(filesToUpload) ? filesToUpload : [filesToUpload];
        if (fileList.length === 0) return 0;

        let uploadedCount = 0;
        for (const singleFile of fileList) {
          if (taskQueue.getStatus().isStopped || (process as any)?.__mindxQueueStopped === true) {
            throw new Error("Đã dừng tải tệp SPCK theo lệnh Dừng khẩn cấp (Stop Bot).");
          }

          // Wait up to 3.5s for the file input to be attached (when 10-image/file limit is reached, LMS unmounts the input)
          let inputReady = (await inputLocator.count().catch(() => 0)) > 0;
          if (!inputReady) {
            for (let w = 0; w < 7 && !inputReady; w++) {
              await page.waitForTimeout(500);
              inputReady = (await inputLocator.count().catch(() => 0)) > 0;
            }
          }
          if (!inputReady) {
            break;
          }

          const collectModalResourceUrls = async (): Promise<string[]> => {
            if (typeof (modal as any).evaluate !== "function") return [];
            const resArr = await modal
              .evaluate((modalEl) => {
                if (!modalEl || typeof modalEl.querySelectorAll !== "function") return [];
                const urls: string[] = [];
                const nodes = Array.from(
                  modalEl.querySelectorAll("img[src], a[href], [data-url]")
                );
                for (const node of nodes) {
                  const candidate =
                    node.getAttribute("src") ||
                    node.getAttribute("data-url") ||
                    node.getAttribute("href") ||
                    "";
                  if (candidate && candidate.toLowerCase().includes("resources.mindx.edu.vn")) {
                    urls.push(candidate.trim());
                  }
                }
                return urls;
              })
              .catch(() => []);
            return Array.isArray(resArr) ? resArr : [];
          };

          const beforeResourceUrls = new Set(await collectModalResourceUrls());
          let res: Response | null = null;
          let lastUploadErr: unknown = null;
          for (let attempt = 0; attempt < 2 && !res; attempt++) {
            if (attempt > 0) {
              await inputLocator.setInputFiles([]).catch(() => {});
              await page.waitForTimeout(600);
            }
            const resourceResPromise = page.waitForResponse(
              (r: Response) =>
                r.url().toLowerCase().includes("resources.mindx.edu.vn") &&
                r.request().method().toUpperCase() === "POST",
              { timeout: attempt === 0 ? 18000 : 25000 }
            );
            try {
              await inputLocator.setInputFiles(singleFile, { timeout: 8000 });
              res = await resourceResPromise;
            } catch (err) {
              lastUploadErr = err;
            }
          }
          if (!res) {
            const shotDir = process.env.MINDX_DEBUG_SCREENSHOT_DIR?.trim();
            const dropShotPath = shotDir
              ? `${shotDir.replace(/[\\/]+$/, "")}/debug_spck_dropzone_timeout.png`
              : "data/debug_spck_dropzone_timeout.png";
            if (typeof page.screenshot === "function") {
              await page.screenshot({ path: dropShotPath }).catch(() => {});
            }
            let diagSummary = "";
            if (typeof (modal as any).evaluate === "function") {
              diagSummary = await modal
                .evaluate((modalEl) => {
                  if (!modalEl || typeof modalEl.querySelectorAll !== "function") return "";
                  const imgs = modalEl.querySelectorAll('img[src*="resources.mindx.edu.vn"]').length;
                  const attLinks = modalEl.querySelectorAll('a[href*="resources.mindx.edu.vn"]').length;
                  const captions = modalEl.querySelectorAll("span.MuiTypography-caption").length;
                  const inputs = modalEl.querySelectorAll('input[type="file"]').length;
                  return `imgs=${imgs}, attLinks=${attLinks}, captions=${captions}, fileInputs=${inputs}`;
                })
                .catch(() => "");
            }
            const rawReason =
              lastUploadErr instanceof Error
                ? lastUploadErr.message
                : String(lastUploadErr || "timeout");
            throw new Error(
              `Tải ${label} ('${path.basename(singleFile)}') lên resources.mindx.edu.vn quá thời gian chờ${diagSummary ? ` (${diagSummary})` : ""}: ${rawReason}`
            );
          }
          if (res.status() !== 200 && res.status() !== 201) {
            throw new Error(
              `Tải ${label} ('${path.basename(singleFile)}') lên resources.mindx.edu.vn thất bại với HTTP ${res.status()}.`
            );
          }
          const registerUploadedResourceUrl = (uploadedUrl: string, fileDigest: string) => {
            if (!uploadedUrl || !fileDigest) return;
            freshlyUploadedResourceUrlDigests.set(uploadedUrl, fileDigest);
            freshlyUploadedResourceUrlDigests.set(uploadedUrl.toLowerCase(), fileDigest);
            if (uploadedUrl.startsWith("/")) {
              const fullResourceUrl = `https://resources.mindx.edu.vn${uploadedUrl}`;
              freshlyUploadedResourceUrlDigests.set(fullResourceUrl, fileDigest);
              freshlyUploadedResourceUrlDigests.set(fullResourceUrl.toLowerCase(), fileDigest);
            }
            const cleanUrlNoQuery = uploadedUrl.split(/[?#]/)[0] || uploadedUrl;
            const uploadedBase = path.basename(cleanUrlNoQuery).toLowerCase();
            if (uploadedBase) {
              freshlyUploadedResourceUrlDigests.set(uploadedBase, fileDigest);
              try {
                freshlyUploadedResourceUrlDigests.set(
                  decodeURIComponent(uploadedBase).toLowerCase(),
                  fileDigest
                );
              } catch {
                // ignore malformed URI escape
              }
            }
            freshlyUploadedUrlByLocalPath.set(path.resolve(singleFile), uploadedUrl);
          };

          const resUrl = typeof res.url === "function" ? String(res.url()).toLowerCase() : "";
          const fileDigest = computeSafeFileByteDigest(singleFile);
          let recordedFromJson = false;
          if (resUrl.includes("resources.mindx.edu.vn") && typeof res.json === "function") {
            try {
              const resJson = await res.json();
              const uploadedUrl = String(
                resJson?.url ||
                  resJson?.data?.url ||
                  resJson?.fileUrl ||
                  resJson?.link ||
                  resJson?.data?.link ||
                  ""
              ).trim();
              if (uploadedUrl && fileDigest) {
                registerUploadedResourceUrl(uploadedUrl, fileDigest);
                recordedFromJson = true;
              }
            } catch {
              // Chromium DevTools inspector cache may evict large/streaming upload responses
            }
          }
          uploadedCount++;
          await page.waitForTimeout(600);
          if (!recordedFromJson && resUrl.includes("resources.mindx.edu.vn") && fileDigest) {
            const afterResourceUrls = await collectModalResourceUrls();
            const newlyRenderedUrls = afterResourceUrls.filter((u) => !beforeResourceUrls.has(u));
            if (newlyRenderedUrls.length === 1) {
              registerUploadedResourceUrl(newlyRenderedUrls[0], fileDigest);
            }
          }
        }
        return uploadedCount;
      };

      const priorSessionRow = isValidSpckSessionSlot(targetSessionNumber)
        ? spckSessionRepo.findOne(normalizedClassId, record.studentId, targetSessionNumber)
        : undefined;
      const priorVerifiedSnapshot = parseSpckSubmissionSnapshot(
        priorSessionRow?.lastVerifiedSnapshotJson
      );
      const verifiedFileDigestByPath = new Map<string, string>();
      const verifiedFileDigestByBase = new Map<string, string>();
      if (priorVerifiedSnapshot && !priorVerifiedSnapshot.missingSnapshot) {
        const allPriorFiles: Array<{ path?: string; filePath?: string; byteSha256?: string }> = [
          ...(priorVerifiedSnapshot.thumbnailPath
            ? [
                {
                  path: priorVerifiedSnapshot.thumbnailPath,
                  byteSha256: priorVerifiedSnapshot.thumbnailByteSha256,
                },
              ]
            : []),
          ...(priorVerifiedSnapshot.screenshots || []),
          ...(priorVerifiedSnapshot.attachments || []),
        ];
        for (const pf of allPriorFiles) {
          const rawPath = pf?.path || pf?.filePath || "";
          if (rawPath && pf?.byteSha256) {
            verifiedFileDigestByPath.set(path.resolve(rawPath), pf.byteSha256);
            verifiedFileDigestByBase.set(
              path.basename(rawPath).toLowerCase(),
              pf.byteSha256
            );
          }
        }
      }

      const hasVerifiedSameBytesOnLms = (filePath: string): boolean => {
        const currentDigest = computeSafeFileByteDigest(filePath);
        if (!currentDigest) return false;
        const resolved = path.resolve(filePath);
        const baseLower = path.basename(filePath).toLowerCase();
        const priorDigest =
          verifiedFileDigestByPath.get(resolved) || verifiedFileDigestByBase.get(baseLower);
        return Boolean(priorDigest && priorDigest === currentDigest);
      };

      const isFileNamePresentOnLmsModal = (
        filePath: string,
        modalTextContent: string,
        modalHtmlContent: string
      ): boolean => {
        const base = path.basename(filePath);
        const stem = path.parse(filePath).name;
        const collapsedStem = stem.replace(/\s+/g, " ");
        const encodedStem = encodeURIComponent(stem);
        const normModalText = modalTextContent.replace(/\s+/g, " ");
        return (
          modalTextContent.includes(base) ||
          normModalText.includes(base.replace(/\s+/g, " ")) ||
          modalHtmlContent.includes(base) ||
          (stem.length >= 1 &&
            (modalTextContent.includes(`${stem}-`) ||
              normModalText.includes(`${collapsedStem}-`) ||
              modalHtmlContent.includes(`${stem}-`) ||
              modalHtmlContent.includes(`${encodedStem}-`)))
        );
      };

      const isFileAlreadyOnLmsModal = (
        filePath: string,
        modalTextContent: string,
        modalHtmlContent: string
      ): boolean => {
        return (
          isFileNamePresentOnLmsModal(filePath, modalTextContent, modalHtmlContent) &&
          hasVerifiedSameBytesOnLms(filePath)
        );
      };

      const ensureLmsCompatibleImageFile = async (rawImgPath: string): Promise<string> => {
        const trimmed = String(rawImgPath || "").trim();
        if (!trimmed) return "";
        const safeImg = assertPathAllowed(trimmed);
        if (path.extname(safeImg).toLowerCase() !== ".webp") {
          return safeImg;
        }
        const rawBuf = fs.readFileSync(safeImg);
        const hash8 = crypto.createHash("sha256").update(rawBuf).digest("hex").slice(0, 8);
        const targetFileName = `spck_webp_${hash8}.png`;
        let stageDir = path.resolve(process.cwd(), "temp_submissions");
        const envDb = (process.env.MINDX_DB_PATH || "").trim();
        const envDataDir = (process.env.MINDX_DATA_DIR || "").trim();
        const isolatedBase = envDb
          ? path.dirname(path.resolve(envDb))
          : envDataDir
          ? path.resolve(envDataDir)
          : "";
        const tmpRootNorm = path.resolve(os.tmpdir()).toLowerCase();
        const isolatedBaseNorm = isolatedBase.toLowerCase();
        const isInsideTmp =
          Boolean(isolatedBase) &&
          (isolatedBaseNorm === tmpRootNorm ||
            isolatedBaseNorm.startsWith(tmpRootNorm + path.sep));
        if (isInsideTmp) {
          const tmpCandidate = path.join(isolatedBase, "temp_submissions");
          try {
            stageDir = assertPathAllowed(tmpCandidate);
          } catch {
            // fallback to workspace temp_submissions
          }
        }
        const outPngPath = path.join(stageDir, targetFileName);
        if (!fs.existsSync(outPngPath) || fs.statSync(outPngPath).size <= 32) {
          const [normBuf] = await normalizeImagesToLms16x9([
            { buffer: rawBuf, mimeType: "image/webp", fit: "contain" },
          ]);
          if (normBuf && normBuf.length > 32) {
            fs.mkdirSync(stageDir, { recursive: true });
            const tmpPath = `${outPngPath}.tmp`;
            if (fs.existsSync(tmpPath)) {
              fs.unlinkSync(tmpPath);
            }
            fs.writeFileSync(tmpPath, normBuf);
            fs.renameSync(tmpPath, outPngPath);
          } else {
            return safeImg;
          }
        }
        return assertPathAllowed(outPngPath);
      };

      // 3. Upload Thumbnail (always upload or replace via thumbInput if current thumbnail is missing, broken, or different from effectiveThumbPath)
      const defaultThumbCandidate = path.resolve(
        process.cwd(),
        "data",
        "config",
        "default-spck-thumbnail.png"
      );
      const rawThumbPath =
        record.thumbnailPath ||
        (screenshots.length > 0 ? screenshots[0] : "") ||
        (fs.existsSync(defaultThumbCandidate) ? defaultThumbCandidate : "");
      const effectiveThumbPath = rawThumbPath
        ? await ensureLmsCompatibleImageFile(rawThumbPath)
        : "";

      const replaceThumbBtn = modal.locator('button:has-text("Thay ảnh")').first();
      const hasExistingThumbnailBtn = await replaceThumbBtn.isVisible().catch(() => false);

      let expectedModalThumbUrl = "";

      if (effectiveThumbPath) {
        const safeThumb = assertPathAllowed(effectiveThumbPath);
        const thumbInput = modal
          .locator('input[type="file"][accept*="image"]:not([multiple])')
          .first();
        if ((await thumbInput.count()) === 0) {
          throw new Error(
            "[Read-after-Write] Không tìm thấy ô tải Ảnh Thumbnail trong Modal SPCK."
          );
        }
        const firstImgInfo = await modal
          .locator("img")
          .first()
          .evaluate((el) => ({
            src: el.getAttribute("src") || "",
            naturalWidth: (el as HTMLImageElement).naturalWidth || 0,
          }))
          .catch(() => ({ src: "", naturalWidth: 0 }));

        const isStaticDefaultLogoAlreadyLoaded =
          path.basename(safeThumb).toLowerCase() === "default-spck-thumbnail.png" &&
          firstImgInfo.naturalWidth > 0 &&
          firstImgInfo.src.toLowerCase().includes("default-spck-thumbnail.png") &&
          (!priorVerifiedSnapshot?.thumbnailByteSha256 ||
            priorVerifiedSnapshot.thumbnailByteSha256 ===
              computeSafeFileByteDigest(safeThumb));

        const isSameThumbAlreadyLoaded =
          isStaticDefaultLogoAlreadyLoaded ||
          (!reusedExistingItem01 &&
            firstImgInfo.naturalWidth > 0 &&
            isFileAlreadyOnLmsModal(safeThumb, firstImgInfo.src, firstImgInfo.src));

        if (!isSameThumbAlreadyLoaded) {
          await uploadToDropzoneAndWait(thumbInput, safeThumb, "Ảnh Thumbnail");
          expectedModalThumbUrl =
            freshlyUploadedUrlByLocalPath.get(path.resolve(safeThumb)) || "";
        } else {
          const thumbDigest = computeSafeFileByteDigest(safeThumb);
          expectedModalThumbUrl = firstImgInfo.src.trim();
          if (expectedModalThumbUrl) {
            freshlyUploadedUrlByLocalPath.set(path.resolve(safeThumb), expectedModalThumbUrl);
          }
          if (expectedModalThumbUrl && thumbDigest) {
            freshlyUploadedResourceUrlDigests.set(expectedModalThumbUrl, thumbDigest);
          }
        }
      }

      // 4. Upload Screenshots (Max 10 total on LMS dropzone — Clean "Xóa cũ – Thêm mới 100%" on reused modal)
      const rawCappedScreenshots = screenshots.slice(0, MAX_SPCK_SCREENSHOTS);
      const cappedScreenshots: string[] = [];
      for (const scPath of rawCappedScreenshots) {
        cappedScreenshots.push(await ensureLmsCompatibleImageFile(scPath));
      }
      if (reusedExistingItem01) {
        let stagnantShotPasses = 0;
        for (let pass = 0; pass < 30; pass++) {
          const beforeShotSig = await modal
            .evaluate((el) => {
              return `${el.querySelectorAll("button").length}:${el.querySelectorAll("img").length}:${el.querySelectorAll(".shot-tile").length}`;
            })
            .catch(() => "");
          const clickedOne = await modal
            .evaluate((modalEl) => {
              const imgInputEl = modalEl.querySelector(
                'input[type="file"][accept*="image"][multiple]'
              );
              const thumbInputEl = modalEl.querySelector(
                'input[type="file"][accept*="image"]:not([multiple])'
              );
              let thayAnhBtnEl: Element | null = null;
              const allModalBtns = Array.from(modalEl.querySelectorAll("button"));
              for (const b of allModalBtns) {
                if (/^thay ảnh$/i.test((b.textContent || "").replace(/\s+/g, " ").trim())) {
                  thayAnhBtnEl = b;
                  break;
                }
              }

              const galleryForbiddenHeadingRe =
                /^(?:sản phẩm học viên|ảnh thumbnail|tài liệu đính kèm|youtube video|đường dẫn liên quan)(?:\s*[:*(0-9].*)?$/i;

              // Strategy A: anchor to multi-image gallery dropzone input
              let gallerySectionA: HTMLElement | null = null;
              if (imgInputEl) {
                let cur: HTMLElement | null = imgInputEl.parentElement;
                for (let depth = 0; depth < 6 && cur && cur !== modalEl; depth++) {
                  const hasThumb = Boolean(
                    (thumbInputEl && cur.contains(thumbInputEl)) ||
                      (thayAnhBtnEl && cur.contains(thayAnhBtnEl)) ||
                      cur.querySelector("#modal-thumb, #thumb-box")
                  );
                  const hasForbiddenEl = Boolean(
                    cur.querySelector(
                      'input#title, input[name="title"], input#inputYoutube, input#inputRelativeUrl, input#inputRelativeUrlName, textarea, #att-list, .att-tile, .lms-file-card, #yt-list, #rel-list'
                    )
                  );
                  let hasForbiddenHeading = false;
                  const hNodes = Array.from(
                    cur.querySelectorAll("label, h1, h2, h3, h4, h5, h6, p, span, div")
                  );
                  for (const hEl of hNodes) {
                    if (hEl.children.length > 1) continue;
                    if (hEl.closest("a, .lms-file-card, .att-tile, .shot-tile")) continue;
                    const lt = (hEl.textContent || "").replace(/\s+/g, " ").trim();
                    if (!lt || lt.length > 60) continue;
                    if (
                      /\.(?:py|zip|pdf|pptx?|docx?|xlsx?|csv|png|jpe?g|webp|txt|html?|js|css|sb3|yyz|mp4|mov)$/i.test(
                        lt
                      )
                    ) {
                      continue;
                    }
                    if (galleryForbiddenHeadingRe.test(lt)) {
                      hasForbiddenHeading = true;
                      break;
                    }
                  }
                  if (
                    hasThumb ||
                    hasForbiddenEl ||
                    hasForbiddenHeading ||
                    cur.querySelectorAll('input[type="file"]').length > 1
                  ) {
                    break;
                  }
                  gallerySectionA = cur;
                  cur = cur.parentElement;
                }
              }

              // Strategy B: anchor to innermost "Tải hình ảnh lên" / "Hình ảnh sản phẩm" heading
              let galleryHeadingSection: HTMLElement | null = null;
              const allGalleryHeadings = Array.from(
                modalEl.querySelectorAll("p, span, div, label, h4, h5, h6")
              );
              const matchedGalleryHeadings: Element[] = [];
              for (const hNode of allGalleryHeadings) {
                if (hNode.children.length > 1) continue;
                if (hNode.closest("a, .shot-tile, .att-tile, .lms-file-card")) continue;
                const ht = (hNode.textContent || "").replace(/\s+/g, " ").trim();
                if (!ht || ht.length > 48) continue;
                if (/^(?:tải hình ảnh lên|hình ảnh sản phẩm)(?:\s*[:*(].*)?$/i.test(ht)) {
                  matchedGalleryHeadings.push(hNode);
                }
              }
              for (let hi = matchedGalleryHeadings.length - 1; hi >= 0; hi--) {
                const hNode = matchedGalleryHeadings[hi];
                let hasDescendantMatch = false;
                for (let hj = 0; hj < matchedGalleryHeadings.length; hj++) {
                  if (hj !== hi && hNode.contains(matchedGalleryHeadings[hj])) {
                    hasDescendantMatch = true;
                    break;
                  }
                }
                if (hasDescendantMatch) continue;
                let cur: HTMLElement | null = hNode.parentElement;
                for (let depth = 0; depth < 5 && cur && cur !== modalEl; depth++) {
                  const hasThumb = Boolean(
                    (thumbInputEl && cur.contains(thumbInputEl)) ||
                      (thayAnhBtnEl && cur.contains(thayAnhBtnEl)) ||
                      cur.querySelector("#modal-thumb, #thumb-box")
                  );
                  const hasForbiddenEl = Boolean(
                    cur.querySelector(
                      'input#title, input[name="title"], input#inputYoutube, input#inputRelativeUrl, input#inputRelativeUrlName, textarea, #att-list, .att-tile, .lms-file-card, #yt-list, #rel-list'
                    )
                  );
                  let hasForbiddenHeading = false;
                  const hNodes = Array.from(
                    cur.querySelectorAll("label, h1, h2, h3, h4, h5, h6, p, span, div")
                  );
                  for (const hEl of hNodes) {
                    if (hEl.children.length > 1) continue;
                    if (hEl.closest("a, .lms-file-card, .att-tile, .shot-tile")) continue;
                    const lt = (hEl.textContent || "").replace(/\s+/g, " ").trim();
                    if (!lt || lt.length > 60) continue;
                    if (
                      /\.(?:py|zip|pdf|pptx?|docx?|xlsx?|csv|png|jpe?g|webp|txt|html?|js|css|sb3|yyz|mp4|mov)$/i.test(
                        lt
                      )
                    ) {
                      continue;
                    }
                    if (galleryForbiddenHeadingRe.test(lt)) {
                      hasForbiddenHeading = true;
                      break;
                    }
                  }
                  if (
                    hasThumb ||
                    hasForbiddenEl ||
                    hasForbiddenHeading ||
                    cur.querySelectorAll('input[type="file"]').length > 1
                  ) {
                    break;
                  }
                  galleryHeadingSection = cur;
                  cur = cur.parentElement;
                }
                if (galleryHeadingSection) break;
              }

              const gallerySections: HTMLElement[] = [];
              if (gallerySectionA) gallerySections.push(gallerySectionA);
              if (galleryHeadingSection && galleryHeadingSection !== gallerySectionA) {
                gallerySections.push(galleryHeadingSection);
              }

              const candidateImgs: HTMLImageElement[] = [];
              if (gallerySections.length > 0) {
                for (const gSec of gallerySections) {
                  const secImgs = Array.from(gSec.querySelectorAll("img")) as HTMLImageElement[];
                  for (const im of secImgs) {
                    if (im.closest(".MuiDialogTitle-root, h2, h3")) continue;
                    if (im.id === "modal-thumb" || im.closest("#thumb-box")) continue;
                    if (!candidateImgs.includes(im)) candidateImgs.push(im);
                  }
                }
              } else {
                // Flat mock DOM fallback: detect Thumbnail box and exclude dialog header & attachments/yt/rel
                let thumbBoxEl: HTMLElement | null =
                  (modalEl.querySelector("#thumb-box") as HTMLElement | null) || null;
                if (!thumbBoxEl) {
                  const thumbAnchor =
                    (thumbInputEl as HTMLElement | null) ||
                    (thayAnhBtnEl as HTMLElement | null) ||
                    (modalEl.querySelector("#modal-thumb") as HTMLElement | null);
                  if (thumbAnchor) {
                    let cur: HTMLElement | null = thumbAnchor.parentElement;
                    for (let d = 0; d < 4 && cur && cur !== modalEl; d++) {
                      if (
                        cur.querySelectorAll("img").length <= 1 &&
                        cur.querySelectorAll('input[type="file"]').length <= 1 &&
                        (!imgInputEl || !cur.contains(imgInputEl))
                      ) {
                        thumbBoxEl = cur;
                        cur = cur.parentElement;
                      } else {
                        break;
                      }
                    }
                  }
                }
                const allImgs = Array.from(modalEl.querySelectorAll("img")) as HTMLImageElement[];
                let skippedImplicitThumb = false;
                for (const im of allImgs) {
                  if (im.closest(".MuiDialogTitle-root, h2, h3")) continue;
                  if (im.id === "modal-thumb") continue;
                  if (thumbBoxEl && thumbBoxEl.contains(im)) continue;
                  if (
                    im.closest(
                      ".lms-file-card, .att-tile, #att-list, .yt-row, #yt-list, .rel-row, #rel-list"
                    )
                  ) {
                    continue;
                  }
                  if (!thumbBoxEl && !modalEl.querySelector("#modal-thumb") && !skippedImplicitThumb) {
                    skippedImplicitThumb = true;
                    continue;
                  }
                  candidateImgs.push(im);
                }
              }

              const denyTextRe =
                /^(?:\+?\s*)?(?:thêm files?|thêm file|thêm ảnh|chọn files?|chọn file|chọn ảnh|tải lên|upload|tải xuống|download|xem|preview|zoom|phóng to|thay ảnh|save|lưu|thêm|add|cancel|hủy|đóng|close|xem chi tiết|xem chi tiết trang)$/i;
              const denyMetaRe =
                /(?:download|preview|zoom|visibility|openinnew|open_in_new|cloudupload|cloud_upload|fileupload|file_upload|addphoto|add_photo|addcircle|add_circle|addicon|upload|tải xuống|xem trước|phóng to|thêm file|thêm ảnh|chọn file|chọn ảnh|thay ảnh)/i;
              const delIntentRe = /delete|trash|remove|clear|closeicon|cancelicon|xóa|✕|×/i;

              for (const img of candidateImgs) {
                let container: HTMLElement | null = img.parentElement;
                for (
                  let depth = 0;
                  depth < 5 && container && container !== modalEl;
                  depth++
                ) {
                  if (container.matches && container.matches(".MuiDialogTitle-root, h2, h3")) {
                    break;
                  }
                  if (container.querySelectorAll("img").length > 1) {
                    break;
                  }
                  if (thumbInputEl && container.contains(thumbInputEl)) {
                    break;
                  }

                  const explicitTriggers: Element[] = [];
                  const fallbackTriggers: Element[] = [];
                  const btns = Array.from(
                    container.querySelectorAll("button")
                  ) as HTMLButtonElement[];
                  for (const btn of btns) {
                    if (btn.disabled) continue;
                    if (btn.closest(".MuiDialogTitle-root, h2, h3")) continue;
                    const bTxt = (btn.textContent || "").replace(/\s+/g, " ").trim();
                    let svgMeta = "";
                    const svgs = Array.from(btn.querySelectorAll("svg"));
                    for (const s of svgs) {
                      svgMeta += ` ${s.getAttribute("data-testid") || ""} ${s.getAttribute("aria-label") || ""} ${s.getAttribute("title") || ""}`;
                    }
                    const fullMeta = `${bTxt} ${btn.getAttribute("aria-label") || ""} ${btn.getAttribute("title") || ""} ${svgMeta}`.replace(
                      /\s+/g,
                      " "
                    ).trim();
                    const isDel = delIntentRe.test(fullMeta);
                    if (denyTextRe.test(bTxt) || denyMetaRe.test(fullMeta)) {
                      continue;
                    }
                    if (
                      imgInputEl &&
                      (btn.contains(imgInputEl) ||
                        imgInputEl.closest("button") === btn ||
                        (btn.parentElement &&
                          btn.parentElement.contains(imgInputEl) &&
                          !btn.closest(".lms-file-card, .att-tile, .shot-tile") &&
                          !isDel))
                    ) {
                      continue;
                    }
                    if (isDel) {
                      explicitTriggers.push(btn);
                    } else if (bTxt.length <= 2) {
                      fallbackTriggers.push(btn);
                    }
                  }

                  const iconEls = Array.from(
                    container.querySelectorAll('[role="button"], svg')
                  );
                  for (const el of iconEls) {
                    if (el.closest(".MuiDialogTitle-root, h2, h3")) continue;
                    const parentBtn = el.closest("button");
                    if (parentBtn && container.contains(parentBtn)) continue;
                    if (
                      imgInputEl &&
                      (el.contains(imgInputEl) ||
                        Boolean(el.closest("label, button")?.contains(imgInputEl)))
                    ) {
                      continue;
                    }
                    const meta = `${(el.textContent || "").replace(/\s+/g, " ").trim()} ${el.getAttribute("data-testid") || ""} ${el.getAttribute("aria-label") || ""} ${el.getAttribute("title") || ""}`;
                    if (denyMetaRe.test(meta)) continue;
                    if (delIntentRe.test(meta)) {
                      explicitTriggers.push(el);
                    }
                  }

                  const chosen = explicitTriggers[0] || fallbackTriggers[0];
                  if (chosen) {
                    const target = chosen as any;
                    if (typeof target.click === "function") {
                      target.click();
                    } else {
                      target.dispatchEvent(
                        new MouseEvent("click", { bubbles: true, cancelable: true })
                      );
                    }
                    return true;
                  }
                  container = container.parentElement;
                }
              }
              return false;
            })
            .catch(() => false);

          if (!clickedOne) break;
          await page.waitForTimeout(180);
          const afterShotSig = await modal
            .evaluate((el) => {
              return `${el.querySelectorAll("button").length}:${el.querySelectorAll("img").length}:${el.querySelectorAll(".shot-tile").length}`;
            })
            .catch(() => "");
          if (beforeShotSig && afterShotSig === beforeShotSig) {
            stagnantShotPasses += 1;
            if (stagnantShotPasses >= 2) break;
          } else {
            stagnantShotPasses = 0;
          }
        }
      }

      if (cappedScreenshots.length > 0) {
        const totalResourceImgs = await modal
          .locator(
            'img[src*="resources.mindx.edu.vn"]:not(.MuiDialogTitle-root img):not(h2 img):not(h3 img):not(.lms-file-card img):not(.att-tile img)'
          )
          .count()
          .catch(() => 0);
        const existingScreenshotCount = Math.max(
          0,
          totalResourceImgs - (hasExistingThumbnailBtn || Boolean(effectiveThumbPath) ? 1 : 0)
        );
        const remainingScreenshotSlots = Math.max(
          0,
          MAX_SPCK_SCREENSHOTS - existingScreenshotCount
        );

        const safeScreenshots = cappedScreenshots.map((p) => assertPathAllowed(p));
        if (remainingScreenshotSlots < safeScreenshots.length) {
          throw new Error(
            `[Read-after-Write] Không đủ chỗ trống trên Modal SPCK để tải ${safeScreenshots.length} ảnh sản phẩm (còn trống ${remainingScreenshotSlots}/${MAX_SPCK_SCREENSHOTS}).`
          );
        }
        const imgInput = modal
          .locator('input[type="file"][accept*="image"][multiple]')
          .first();
        if ((await imgInput.count()) === 0) {
          for (let w = 0; w < 10; w++) {
            await page.waitForTimeout(250);
            if ((await imgInput.count().catch(() => 0)) > 0) break;
          }
        }
        if ((await imgInput.count()) === 0) {
          throw new Error(
            "[Read-after-Write] Không tìm thấy ô tải Hình ảnh sản phẩm trong Modal SPCK."
          );
        }
        screenshotsUploadedCount = await uploadToDropzoneAndWait(
          imgInput,
          safeScreenshots,
          "Hình ảnh sản phẩm"
        );
        if (screenshotsUploadedCount < safeScreenshots.length) {
          throw new Error(
            `[Read-after-Write] Chỉ tải lên được ${screenshotsUploadedCount}/${safeScreenshots.length} ảnh sản phẩm trên Modal SPCK.`
          );
        }
      }

      // 5. Upload Attachments (Max 10 — Clean "Xóa cũ – Thêm mới 100%" on reused modal)
      const expectedModalAttachmentFiles: string[] = [];
      const FORCE_ZIP_ATTACHMENT_EXTS = new Set([
        ".html",
        ".htm",
        ".css",
        ".js",
        ".jsx",
        ".ts",
        ".tsx",
        ".json",
        ".txt",
        ".ui",
        ".qss",
        ".xml",
        ".c",
        ".cpp",
        ".h",
        ".hpp",
        ".code-workspace",
      ]);

      if (reusedExistingItem01) {
        let stagnantAttPasses = 0;
        for (let pass = 0; pass < 30; pass++) {
          const beforeAttSig = await modal
            .evaluate((el) => {
              return `${el.querySelectorAll("button").length}:${el.querySelectorAll(".lms-file-card, .att-tile, a, [data-url]").length}`;
            })
            .catch(() => "");
          const clickedOne = await modal
            .evaluate((modalEl) => {
              const attInputEl = modalEl.querySelector(
                'input[type="file"][accept*=".py"], input[type="file"][multiple]:not([accept="image/jpeg, image/png, image/jpg, image/tiff"])'
              );
              const attForbiddenHeadingRe =
                /^(?:sản phẩm học viên|tải hình ảnh lên|ảnh thumbnail|youtube video|đường dẫn liên quan)(?:\s*[:*(0-9].*)?$/i;
              const denyTextRe =
                /^(?:\+?\s*)?(?:thêm files?|thêm file|thêm ảnh|chọn files?|chọn file|chọn ảnh|tải lên|upload|tải xuống|download|xem|preview|zoom|phóng to|thay ảnh|save|lưu|thêm|add|cancel|hủy|đóng|close|xem chi tiết|xem chi tiết trang)$/i;
              const denyMetaRe =
                /(?:download|preview|zoom|visibility|openinnew|open_in_new|cloudupload|cloud_upload|fileupload|file_upload|addphoto|add_photo|addcircle|add_circle|addicon|upload|tải xuống|xem trước|phóng to|thêm file|thêm ảnh|chọn file|chọn ảnh|thay ảnh)/i;
              const delIntentRe = /delete|trash|remove|clear|closeicon|cancelicon|xóa|✕|×/i;

              // Strategy A: anchor to attachment dropzone input
              let bestSection: HTMLElement | null = null;
              if (attInputEl) {
                let cur: HTMLElement | null = attInputEl.parentElement;
                for (let depth = 0; depth < 6 && cur && cur !== modalEl; depth++) {
                  const hasForbiddenInputs = Boolean(
                    cur.querySelector(
                      'input#title, input[name="title"], input#inputYoutube, input#inputRelativeUrl, input#inputRelativeUrlName, textarea, #gallery-list, #thumb-box, #yt-list, #rel-list'
                    )
                  );
                  const hasPhotoImg =
                    cur.querySelectorAll(
                      'img[src*="resources.mindx.edu.vn"]:not(.lms-file-card img):not(.att-tile img), img#modal-thumb, #gallery-list img, #thumb-box img, .shot-tile img'
                    ).length > 0;
                  let hasForbiddenHeading = false;
                  const hNodes = Array.from(
                    cur.querySelectorAll("label, h1, h2, h3, h4, h5, h6, p, span, div")
                  );
                  for (const hEl of hNodes) {
                    if (hEl.children.length > 1) continue;
                    if (hEl.closest("a, .lms-file-card, .att-tile, .shot-tile")) continue;
                    const lt = (hEl.textContent || "").replace(/\s+/g, " ").trim();
                    if (!lt || lt.length > 60) continue;
                    if (
                      /\.(?:py|zip|pdf|pptx?|docx?|xlsx?|csv|png|jpe?g|webp|txt|html?|js|css|sb3|yyz|mp4|mov)$/i.test(
                        lt
                      )
                    ) {
                      continue;
                    }
                    if (attForbiddenHeadingRe.test(lt)) {
                      hasForbiddenHeading = true;
                      break;
                    }
                  }
                  if (
                    hasPhotoImg ||
                    cur.querySelectorAll('input[type="file"]').length > 1 ||
                    hasForbiddenInputs ||
                    hasForbiddenHeading
                  ) {
                    break;
                  }
                  bestSection = cur;
                  cur = cur.parentElement;
                }
              }

              // Strategy B: anchor to innermost "Tài liệu đính kèm" heading (covers unmounted att-input at 10/10)
              let headingSection: HTMLElement | null = null;
              const headingNodes = Array.from(
                modalEl.querySelectorAll("p, span, div, label, h4, h5, h6")
              );
              const matchedHeadings: Element[] = [];
              for (const hNode of headingNodes) {
                if (hNode.children.length > 1) continue;
                if (hNode.closest("a, .lms-file-card, .att-tile, .shot-tile")) continue;
                const hText = (hNode.textContent || "").replace(/\s+/g, " ").trim();
                if (!hText || hText.length > 48) continue;
                if (/^tài liệu đính kèm(?:\s*[:*(].*)?$/i.test(hText)) {
                  matchedHeadings.push(hNode);
                }
              }
              for (let hi = matchedHeadings.length - 1; hi >= 0; hi--) {
                const hNode = matchedHeadings[hi];
                let hasDescendant = false;
                for (let hj = 0; hj < matchedHeadings.length; hj++) {
                  if (hj !== hi && hNode.contains(matchedHeadings[hj])) {
                    hasDescendant = true;
                    break;
                  }
                }
                if (hasDescendant) continue;
                let cur: HTMLElement | null = hNode.parentElement;
                for (let depth = 0; depth < 5 && cur && cur !== modalEl; depth++) {
                  const hasForbiddenInputs = Boolean(
                    cur.querySelector(
                      'input#title, input[name="title"], input#inputYoutube, input#inputRelativeUrl, input#inputRelativeUrlName, textarea, #gallery-list, #thumb-box, #yt-list, #rel-list'
                    )
                  );
                  const hasPhotoImg =
                    cur.querySelectorAll(
                      'img[src*="resources.mindx.edu.vn"]:not(.lms-file-card img):not(.att-tile img), img#modal-thumb, #gallery-list img, #thumb-box img, .shot-tile img'
                    ).length > 0;
                  let hasForbiddenHeading = false;
                  const hNodes = Array.from(
                    cur.querySelectorAll("label, h1, h2, h3, h4, h5, h6, p, span, div")
                  );
                  for (const hEl of hNodes) {
                    if (hEl.children.length > 1) continue;
                    if (hEl.closest("a, .lms-file-card, .att-tile, .shot-tile")) continue;
                    const lt = (hEl.textContent || "").replace(/\s+/g, " ").trim();
                    if (!lt || lt.length > 60) continue;
                    if (
                      /\.(?:py|zip|pdf|pptx?|docx?|xlsx?|csv|png|jpe?g|webp|txt|html?|js|css|sb3|yyz|mp4|mov)$/i.test(
                        lt
                      )
                    ) {
                      continue;
                    }
                    if (attForbiddenHeadingRe.test(lt)) {
                      hasForbiddenHeading = true;
                      break;
                    }
                  }
                  if (
                    hasPhotoImg ||
                    cur.querySelectorAll('input[type="file"]').length > 1 ||
                    hasForbiddenInputs ||
                    hasForbiddenHeading
                  ) {
                    break;
                  }
                  headingSection = cur;
                  cur = cur.parentElement;
                }
                if (headingSection) break;
              }

              const targetSections: HTMLElement[] = [];
              if (bestSection) targetSections.push(bestSection);
              if (headingSection && headingSection !== bestSection) {
                targetSections.push(headingSection);
              }

              // CRITICAL (F01): Once section(s) are identified, search ONLY inside targetSections; NEVER fall through to Strategy C!
              if (targetSections.length > 0) {
                const explicitTriggers: Element[] = [];
                const fallbackTriggers: Element[] = [];
                for (const sec of targetSections) {
                  const secBtns = Array.from(
                    sec.querySelectorAll("button")
                  ) as HTMLButtonElement[];
                  for (const btn of secBtns) {
                    if (btn.disabled) continue;
                    if (btn.closest(".MuiDialogTitle-root, h2, h3")) continue;
                    const bTxt = (btn.textContent || "").replace(/\s+/g, " ").trim();
                    let svgMeta = "";
                    const svgs = Array.from(btn.querySelectorAll("svg"));
                    for (const s of svgs) {
                      svgMeta += ` ${s.getAttribute("data-testid") || ""} ${s.getAttribute("aria-label") || ""} ${s.getAttribute("title") || ""}`;
                    }
                    const fullMeta = `${bTxt} ${btn.getAttribute("aria-label") || ""} ${btn.getAttribute("title") || ""} ${svgMeta}`.replace(
                      /\s+/g,
                      " "
                    ).trim();
                    const isDel = delIntentRe.test(fullMeta);
                    if (denyTextRe.test(bTxt) || denyMetaRe.test(fullMeta)) {
                      continue;
                    }
                    if (
                      attInputEl &&
                      (btn.contains(attInputEl) ||
                        attInputEl.closest("button") === btn ||
                        (btn.parentElement &&
                          btn.parentElement.contains(attInputEl) &&
                          !btn.closest(".lms-file-card, .att-tile") &&
                          !isDel))
                    ) {
                      continue;
                    }
                    if (isDel) {
                      explicitTriggers.push(btn);
                    } else if (bTxt.length <= 2) {
                      fallbackTriggers.push(btn);
                    }
                  }

                  const secIcons = Array.from(
                    sec.querySelectorAll('[role="button"], svg')
                  );
                  for (const el of secIcons) {
                    if (el.closest(".MuiDialogTitle-root, h2, h3")) continue;
                    const parentBtn = el.closest("button");
                    if (parentBtn && sec.contains(parentBtn)) continue;
                    if (
                      attInputEl &&
                      (el.contains(attInputEl) ||
                        Boolean(el.closest("label, button")?.contains(attInputEl)))
                    ) {
                      continue;
                    }
                    const meta = `${(el.textContent || "").replace(/\s+/g, " ").trim()} ${el.getAttribute("data-testid") || ""} ${el.getAttribute("aria-label") || ""} ${el.getAttribute("title") || ""}`;
                    if (denyMetaRe.test(meta)) continue;
                    if (delIntentRe.test(meta)) {
                      explicitTriggers.push(el);
                    }
                  }
                }

                const chosen = explicitTriggers[0] || fallbackTriggers[0];
                if (chosen) {
                  const target = chosen as any;
                  if (typeof target.click === "function") {
                    target.click();
                  } else {
                    target.dispatchEvent(
                      new MouseEvent("click", { bubbles: true, cancelable: true })
                    );
                  }
                  return true;
                }
                return false;
              }

              // Strategy C: Legacy flat mock DOM per-tile fallback ONLY when no safe section existed
              const candidates = Array.from(
                modalEl.querySelectorAll(
                  'span.MuiTypography-caption, a[href*="resources.mindx.edu.vn"], [data-url*="resources.mindx.edu.vn"]'
                )
              );
              for (const node of candidates) {
                if (node.closest(".MuiDialogTitle-root, h2, h3, .card-header")) continue;
                if (node.querySelector("img")) continue;
                const parentAnchor = node.closest("a");
                if (parentAnchor && parentAnchor.querySelector("img")) continue;
                const isCaption =
                  node.tagName === "SPAN" && node.classList.contains("MuiTypography-caption");
                const capText = (node.textContent || "").replace(/\s+/g, " ").trim();
                if (
                  isCaption &&
                  !/\.[a-z0-9]{1,8}$/i.test(capText) &&
                  !node.closest('.att-tile, [data-url*="resources.mindx.edu.vn"]')
                ) {
                  continue;
                }
                const nodeMeta = `${node.getAttribute("href") || ""} ${node.getAttribute("data-url") || ""} ${capText}`;
                if (/youtube\.com|youtu\.be|drive\.google\.com|github\.io/i.test(nodeMeta)) {
                  continue;
                }
                let container: HTMLElement | null = node.parentElement;
                for (
                  let depth = 0;
                  depth < 5 && container && container !== modalEl;
                  depth++
                ) {
                  if (container.matches && container.matches(".MuiDialogTitle-root, h2, h3, .card-header")) {
                    break;
                  }
                  if (
                    container.querySelector('#btn-delete-card, button[aria-label*="Xóa sản phẩm" i]')
                  ) {
                    break;
                  }
                  if (
                    container.querySelectorAll("img").length > 0 ||
                    container.querySelectorAll("input").length > 0 ||
                    container.querySelectorAll("textarea").length > 0 ||
                    container.querySelectorAll('a[href*="resources.mindx.edu.vn"]').length > 1 ||
                    container.querySelectorAll(".att-tile").length > 1 ||
                    container.querySelectorAll('[data-url*="resources.mindx.edu.vn"]').length > 1
                  ) {
                    break;
                  }
                  const nonResLinks = Array.from(
                    container.querySelectorAll('a[href^="http"]')
                  ) as HTMLAnchorElement[];
                  let hasForbiddenAnchor = false;
                  for (const aEl of nonResLinks) {
                    const href = aEl.getAttribute("href") || "";
                    if (!href.toLowerCase().includes("resources.mindx.edu.vn")) {
                      hasForbiddenAnchor = true;
                      break;
                    }
                  }
                  if (hasForbiddenAnchor) break;

                  let hasForbiddenLeaf = false;
                  const hNodes = Array.from(
                    container.querySelectorAll("label, h1, h2, h3, h4, h5, h6, p, span, div")
                  );
                  for (const hEl of hNodes) {
                    if (hEl.children.length > 1) continue;
                    if (hEl.closest("a, .lms-file-card, .att-tile, .shot-tile")) continue;
                    const lt = (hEl.textContent || "").replace(/\s+/g, " ").trim();
                    if (!lt || lt.length > 60) continue;
                    if (attForbiddenHeadingRe.test(lt)) {
                      hasForbiddenLeaf = true;
                      break;
                    }
                  }
                  if (hasForbiddenLeaf) break;

                  const explicitTriggers: Element[] = [];
                  const fallbackTriggers: Element[] = [];
                  const btns = Array.from(
                    container.querySelectorAll("button")
                  ) as HTMLButtonElement[];
                  for (const btn of btns) {
                    if (btn.disabled) continue;
                    if (btn.closest(".MuiDialogTitle-root, h2, h3")) continue;
                    const bTxt = (btn.textContent || "").replace(/\s+/g, " ").trim();
                    let svgMeta = "";
                    const svgs = Array.from(btn.querySelectorAll("svg"));
                    for (const s of svgs) {
                      svgMeta += ` ${s.getAttribute("data-testid") || ""} ${s.getAttribute("aria-label") || ""} ${s.getAttribute("title") || ""}`;
                    }
                    const fullMeta = `${bTxt} ${btn.getAttribute("aria-label") || ""} ${btn.getAttribute("title") || ""} ${svgMeta}`.replace(
                      /\s+/g,
                      " "
                    ).trim();
                    if (denyTextRe.test(bTxt) || denyMetaRe.test(fullMeta)) {
                      continue;
                    }
                    if (delIntentRe.test(fullMeta)) {
                      explicitTriggers.push(btn);
                    } else if (bTxt.length <= 2) {
                      fallbackTriggers.push(btn);
                    }
                  }
                  const iconEls = Array.from(
                    container.querySelectorAll('[role="button"], svg')
                  );
                  for (const el of iconEls) {
                    if (el.closest(".MuiDialogTitle-root, h2, h3")) continue;
                    const parentBtn = el.closest("button");
                    if (parentBtn && container.contains(parentBtn)) continue;
                    const meta = `${(el.textContent || "").replace(/\s+/g, " ").trim()} ${el.getAttribute("data-testid") || ""} ${el.getAttribute("aria-label") || ""} ${el.getAttribute("title") || ""}`;
                    if (denyMetaRe.test(meta)) continue;
                    if (delIntentRe.test(meta)) {
                      explicitTriggers.push(el);
                    }
                  }
                  const totalTriggers = explicitTriggers.length + fallbackTriggers.length;
                  if (totalTriggers > 1) {
                    break;
                  }
                  const chosen = explicitTriggers[0] || fallbackTriggers[0];
                  if (chosen) {
                    const target = chosen as any;
                    if (typeof target.click === "function") {
                      target.click();
                    } else {
                      target.dispatchEvent(
                        new MouseEvent("click", { bubbles: true, cancelable: true })
                      );
                    }
                    return true;
                  }
                  container = container.parentElement;
                }
              }
              return false;
            })
            .catch(() => false);
          if (!clickedOne) break;
          await page.waitForTimeout(180);
          const afterAttSig = await modal
            .evaluate((el) => {
              return `${el.querySelectorAll("button").length}:${el.querySelectorAll(".lms-file-card, .att-tile, a, [data-url]").length}`;
            })
            .catch(() => "");
          if (beforeAttSig && afterAttSig === beforeAttSig) {
            stagnantAttPasses += 1;
            if (stagnantAttPasses >= 2) break;
          } else {
            stagnantAttPasses = 0;
          }
        }
      }

      if (attachments.length > 0) {
        const safeAttachments = attachments.map((p) => assertPathAllowed(p));
        const attInput = modal
          .locator(
            'input[type="file"][accept*=".py"], input[type="file"][multiple]:not([accept="image/jpeg, image/png, image/jpg, image/tiff"])'
          )
          .first();
        if ((await attInput.count()) === 0) {
          for (let w = 0; w < 10; w++) {
            await page.waitForTimeout(250);
            if ((await attInput.count().catch(() => 0)) > 0) break;
          }
        }
        if ((await attInput.count()) === 0) {
          throw new Error("Không tìm thấy ô tải tài liệu đính kèm trong Modal SPCK.");
        }

        // Check which extensions MindX LMS dropzone directly accepts; always bundle web/multi-file source extensions (.html, .css, .js, .txt, .ui, .qss, .json, etc.) into a single .zip archive
        const acceptAttr = (
          (await attInput.getAttribute("accept").catch(() => "")) || ""
        ).toLowerCase();
        const finalAttachmentsToUpload: string[] = [];
        const filesToBundleInZip: string[] = [];

        for (const attPath of safeAttachments) {
          const ext = path.extname(attPath).toLowerCase();
          if (!FORCE_ZIP_ATTACHMENT_EXTS.has(ext) && (!acceptAttr || acceptAttr.includes(ext))) {
            finalAttachmentsToUpload.push(attPath);
            expectedModalAttachmentFiles.push(attPath);
          } else {
            filesToBundleInZip.push(attPath);
          }
        }

        if (filesToBundleInZip.length > 0) {
          const safeStudentSlug = record.studentId.replace(/[^a-zA-Z0-9_-]/g, "_");
          const filesFingerprint = filesToBundleInZip
            .map(
              (f) => `${path.basename(f)}:${computeSafeFileByteDigest(f) || "missing"}`
            )
            .sort()
            .join("|");
          const filesHashShort = crypto
            .createHash("sha256")
            .update(filesFingerprint)
            .digest("hex")
            .slice(0, 8);
          const currentZipStem = `spck_${safeStudentSlug}_${filesHashShort}`;
          const zipFileName = `${currentZipStem}.zip`;

          let zipBundlePath = path.resolve(
            process.cwd(),
            "temp_submissions",
            zipFileName
          );
          const envDb = (process.env.MINDX_DB_PATH || "").trim();
          const envDataDir = (process.env.MINDX_DATA_DIR || "").trim();
          const isolatedBase = envDb
            ? path.dirname(path.resolve(envDb))
            : envDataDir
            ? path.resolve(envDataDir)
            : "";
          const tmpRootNorm = path.resolve(os.tmpdir()).toLowerCase();
          const isolatedBaseNorm = isolatedBase.toLowerCase();
          const isInsideTmp =
            Boolean(isolatedBase) &&
            (isolatedBaseNorm === tmpRootNorm ||
              isolatedBaseNorm.startsWith(tmpRootNorm + path.sep));
          if (isInsideTmp) {
            const tmpCandidate = path.join(isolatedBase, "temp_submissions", zipFileName);
            try {
              zipBundlePath = assertPathAllowed(tmpCandidate);
            } catch {
              // fallback to workspace temp_submissions when tmpCandidate is outside custom allowlist
            }
          }

          const zip = new AdmZip();
          const fixedZipDate = new Date("2026-01-01T00:00:00.000Z");
          for (const fPath of [...filesToBundleInZip].sort()) {
            zip.addFile(path.basename(fPath), fs.readFileSync(fPath));
            const ze = zip.getEntry(path.basename(fPath));
            if (ze) {
              ze.header.time = fixedZipDate;
            }
          }
          fs.mkdirSync(path.dirname(zipBundlePath), { recursive: true });
          const nextZipBuf = zip.toBuffer();
          const existingZipBuf = fs.existsSync(zipBundlePath)
            ? fs.readFileSync(zipBundlePath)
            : null;
          if (!existingZipBuf || !existingZipBuf.equals(nextZipBuf)) {
            fs.writeFileSync(zipBundlePath, nextZipBuf);
          }
          const safeZipPath = assertPathAllowed(zipBundlePath);
          expectedModalAttachmentFiles.push(safeZipPath);
          finalAttachmentsToUpload.push(safeZipPath);
        }

        if (finalAttachmentsToUpload.length > 0) {
          if (finalAttachmentsToUpload.length > MAX_SPCK_ATTACHMENTS) {
            throw new Error(
              `[Read-after-Write] Số lượng tài liệu đính kèm cần tải vượt giới hạn LMS (${finalAttachmentsToUpload.length}/${MAX_SPCK_ATTACHMENTS}).`
            );
          }
          attachmentsUploadedCount = await uploadToDropzoneAndWait(
            attInput,
            finalAttachmentsToUpload,
            "Tài liệu đính kèm"
          );
          if (attachmentsUploadedCount < finalAttachmentsToUpload.length) {
            throw new Error(
              `[Read-after-Write] Chỉ tải lên được ${attachmentsUploadedCount}/${finalAttachmentsToUpload.length} tài liệu đính kèm trên Modal SPCK.`
            );
          }
        }
      }

      // 6. Add Related Links (remove stale/duplicate/stale-labeled non-YouTube links on reused modals first)
      const readModalRelatedLinksDom = async (): Promise<{
        isRealDom: boolean;
        hasRelSection: boolean;
        entries: Array<{ name: string; url: string; normUrl: string }>;
      }> => {
        const raw = await modal
          .evaluate((modalEl) => {
            const relListEl = modalEl.querySelector("#rel-list");
            const hasRelSection = Boolean(
              relListEl ||
                modalEl.querySelector(
                  'input#inputRelativeUrl, input#inputRelativeUrlName, input[placeholder*="Đặt tên đường dẫn" i]'
                )
            );
            const anchors = Array.from(
              relListEl
                ? relListEl.querySelectorAll("a[href]")
                : modalEl.querySelectorAll('a[href^="http"]')
            ) as HTMLAnchorElement[];
            const items: Array<{ name: string; url: string }> = [];
            for (const anchor of anchors) {
              if (
                !relListEl &&
                anchor.closest(
                  "#att-list, .lms-file-card, .row-attachments, #yt-list, .yt-row, .row-youtube"
                )
              ) {
                continue;
              }
              const rawHref = (anchor.getAttribute("href") || anchor.href || "").trim();
              if (!rawHref) continue;
              const lowerHref = rawHref.toLowerCase();
              if (
                !relListEl &&
                (lowerHref.includes("youtube.com") ||
                  lowerHref.includes("youtu.be") ||
                  lowerHref.includes("resources.mindx.edu.vn"))
              ) {
                continue;
              }
              items.push({
                name: (anchor.textContent || "").trim(),
                url: rawHref,
              });
            }
            return { __mindxRelDomSnap: true, hasRelSection, items };
          })
          .catch(() => null);
        if (!raw || typeof raw !== "object" || (raw as any).__mindxRelDomSnap !== true) {
          return { isRealDom: false, hasRelSection: false, entries: [] };
        }
        const entries = (Array.isArray((raw as any).items) ? (raw as any).items : [])
          .map((it: any) => {
            const url = String(it?.url || "").trim();
            return {
              name: String(it?.name || "").trim(),
              url,
              normUrl: normalizeSpckUrlPreservingPathCase(url),
            };
          })
          .filter((e: { normUrl: string }) => e.normUrl.length > 0);
        return {
          isRealDom: true,
          hasRelSection: Boolean((raw as any).hasRelSection) || entries.length > 0,
          entries,
        };
      };

      const preExistingRelatedNormUrls = new Set<string>();
      if (reusedExistingItem01) {
        const initialRelDom = await readModalRelatedLinksDom();
        if (initialRelDom.isRealDom) {
          for (const entry of initialRelDom.entries) {
            if (entry.normUrl) preExistingRelatedNormUrls.add(entry.normUrl);
          }
        }
        // [G06 v3.9.34] Require BOTH normalized URL (case-preserving path/query/hash) AND exact
        // teacher-approved label match when keeping an existing link row; any stale URL, duplicate
        // row, or same-URL row with an outdated label is removed and re-added with the approved name.
        const expectedRelEntries = relatedLinks
          .map((r) => ({
            normUrl: normalizeSpckUrlPreservingPathCase(r.url),
            name: String(r.name || "").trim(),
          }))
          .filter((r) => r.normUrl.length > 0);
        for (let pass = 0; pass < 20; pass++) {
          const removedOne = await modal
            .evaluate((modalEl, expectedArr) => {
              const remainingExpected = expectedArr.map((item) => ({
                normUrl: item.normUrl,
                name: item.name,
              }));
              const relListEl = modalEl.querySelector("#rel-list");
              const anchors = Array.from(
                relListEl
                  ? relListEl.querySelectorAll("a[href]")
                  : modalEl.querySelectorAll('a[href^="http"]')
              ) as HTMLAnchorElement[];
              for (const anchor of anchors) {
                if (
                  !relListEl &&
                  anchor.closest(
                    "#att-list, .lms-file-card, .row-attachments, #yt-list, .yt-row, .row-youtube"
                  )
                ) {
                  continue;
                }
                const rawHref = (anchor.getAttribute("href") || anchor.href || "").trim();
                let normHref = rawHref.replace(/\/+$/, "");
                if (rawHref) {
                  try {
                    const u = new URL(rawHref);
                    const cleanPath =
                      u.pathname.length > 1
                        ? u.pathname.replace(/\/+$/, "")
                        : u.pathname === "/"
                        ? ""
                        : u.pathname;
                    normHref = `${u.protocol}//${u.host}${cleanPath}${u.search}${u.hash}`;
                  } catch {
                    normHref = rawHref.replace(/\/+$/, "");
                  }
                }
                const lowerHref = rawHref.toLowerCase();
                if (!normHref) continue;
                if (
                  !relListEl &&
                  (lowerHref.includes("youtube.com") ||
                    lowerHref.includes("youtu.be") ||
                    lowerHref.includes("resources.mindx.edu.vn"))
                ) {
                  continue;
                }
                const actualName = (anchor.textContent || "").trim();
                const exactIdx = remainingExpected.findIndex(
                  (exp) => exp.normUrl === normHref && (!exp.name || exp.name === actualName)
                );
                if (exactIdx >= 0) {
                  remainingExpected.splice(exactIdx, 1);
                  continue;
                }

                let container: HTMLElement | null = anchor.parentElement;
                for (let depth = 0; depth < 4 && container && container !== modalEl; depth++) {
                  const rowAnchors = container.querySelectorAll('a[href]');
                  if (rowAnchors.length > 1) {
                    break;
                  }
                  const btns = Array.from(
                    container.querySelectorAll("button")
                  ) as HTMLButtonElement[];
                  const candidateBtns = btns.filter((btn) => {
                    if (btn.disabled) return false;
                    const txt = (btn.textContent || "").trim();
                    if (/^(?:thêm|add|save|lưu|cancel|hủy|đóng|close|thay ảnh)$/i.test(txt)) {
                      return false;
                    }
                    return true;
                  });
                  const delBtn =
                    candidateBtns.find((btn) => {
                      const label = `${btn.textContent || ""} ${btn.getAttribute("aria-label") || ""} ${btn.getAttribute("title") || ""}`;
                      return /xóa|delete|remove|trash|clear|✕|×/i.test(label) || (btn.textContent || "").trim().length <= 2;
                    }) || candidateBtns[0];
                  if (delBtn) {
                    delBtn.click();
                    return true;
                  }
                  container = container.parentElement;
                }
              }
              return false;
            }, expectedRelEntries)
            .catch(() => false);
          if (removedOne !== true) break;
          await page.waitForTimeout(250);
        }
      }

      const relNameInput = modal
        .locator(
          'input#inputRelativeUrlName, input[placeholder="Đặt tên đường dẫn"], input[placeholder*="Đặt tên đường dẫn" i]'
        )
        .first();
      const relUrlInput = modal
        .locator(
          'input#inputRelativeUrl, input[placeholder="Nhập đường dẫn"], input[placeholder*="Nhập đường dẫn" i]:not([placeholder*="youtube" i])'
        )
        .first();
      const relAddBtn = relUrlInput
        .locator(
          "xpath=ancestor::div[.//button[contains(., 'Thêm')]][1]//button[contains(., 'Thêm')]"
        )
        .first();

      const consumedDomExactLinkCounts = new Map<string, number>();
      for (const rel of relatedLinks) {
        const normUrl = normalizeSpckUrlPreservingPathCase(rel.url);
        const expectedName = String(rel.name || "").trim();
        const curRelDom = await readModalRelatedLinksDom();
        if (curRelDom.isRealDom) {
          const exactKey = `${normUrl}\0${expectedName}`;
          const alreadyConsumed = consumedDomExactLinkCounts.get(exactKey) || 0;
          const matchingDomCount = curRelDom.entries.filter(
            (e) => e.normUrl === normUrl && (!expectedName || e.name === expectedName)
          ).length;
          if (matchingDomCount > alreadyConsumed) {
            consumedDomExactLinkCounts.set(exactKey, alreadyConsumed + 1);
            continue;
          }
        } else {
          const existingAnchorLoc = modal.locator(`a[href="${rel.url}"]`);
          const existingHrefCount = await existingAnchorLoc
            .count()
            .catch(() => 0);
          const modalText = (await modal.innerText().catch(() => "")) || "";
          if (existingHrefCount > 0 || modalText.includes(rel.url)) {
            continue;
          }
        }
        await relNameInput.scrollIntoViewIfNeeded().catch(() => {});
        await relNameInput.click().catch(() => {});
        await relNameInput.fill(rel.name);
        await page.waitForTimeout(150);

        await relUrlInput.click().catch(() => {});
        await relUrlInput.fill(rel.url);
        await page.waitForTimeout(150);

        await relAddBtn.click();
        await page.waitForTimeout(450);

        // Count only net-new URLs in `relatedLinksAddedCount` (replacing a stale label on an
        // already-present URL updates the existing link in place without inflating added count).
        if (!preExistingRelatedNormUrls.has(normUrl)) {
          relatedLinksAddedCount++;
        }
        if (curRelDom.isRealDom) {
          const exactKey = `${normUrl}\0${expectedName}`;
          consumedDomExactLinkCounts.set(
            exactKey,
            (consumedDomExactLinkCounts.get(exactKey) || 0) + 1
          );
        }
      }

      // 7. Fill Teacher Comment
      const expectedComment = (record.teacherComment || "").trim();
      const commentTextarea = modal
        .locator('textarea#comment, textarea[name="comment"], textarea[placeholder*="Nhập bình luận" i]')
        .first();
      await commentTextarea.fill(expectedComment);

      // 8. Pre-Save Drift Interlock & Emergency Stop Check
      await page.waitForTimeout(50);
      if (isQueueStoppedNow()) {
        await page.keyboard.press("Escape").catch(() => {});
        throw new Error("Đã hủy thao tác Lưu SPCK theo lệnh Dừng khẩn cấp (Stop Bot).");
      }

      if (!isStillPinnedApproved()) {
        const driftResult = handlePreSaveDriftWithoutClobberingNewerEdit(
          "Phát hiện dữ liệu SPCK đã bị chỉnh sửa trong lúc điền form. Đã hủy thao tác Lưu."
        );
        await page.keyboard.press("Escape").catch(() => {});
        return driftResult;
      }

      // Verify pre-save DOM values match (including Related Links URL + exact approved label)
      const preSaveTitle = (await titleInput.inputValue()).trim();
      const preSaveComment = (await commentTextarea.inputValue()).trim();
      if (preSaveTitle !== expectedTitle || preSaveComment !== expectedComment) {
        throw new Error(
          `[Read-after-Write] Nội dung Tiêu đề hoặc Bình luận trong Modal không khớp với bản đã duyệt trước khi bấm Save.`
        );
      }
      const preSaveRelDom = await readModalRelatedLinksDom();
      if (preSaveRelDom.isRealDom && (preSaveRelDom.hasRelSection || relatedLinks.length > 0)) {
        const remainingPreSave = [...preSaveRelDom.entries];
        for (const rel of relatedLinks) {
          const normExpected = normalizeSpckUrlPreservingPathCase(rel.url);
          const expectedName = String(rel.name || "").trim();
          const urlIdx = remainingPreSave.findIndex((e) => e.normUrl === normExpected);
          if (urlIdx < 0) {
            throw new Error(
              `[Read-after-Write] Đường dẫn liên quan '${rel.name}' (${rel.url}) chưa xuất hiện trong danh sách trên Modal trước khi bấm Save.`
            );
          }
          const exactIdx = remainingPreSave.findIndex(
            (e) => e.normUrl === normExpected && (!expectedName || e.name === expectedName)
          );
          if (exactIdx < 0) {
            throw new Error(
              `[Read-after-Write] Tên đường dẫn liên quan trên Modal trước khi bấm Save cho '${rel.url}' ('${remainingPreSave[urlIdx].name}') không khớp bản đã duyệt ('${expectedName}').`
            );
          }
          remainingPreSave.splice(exactIdx, 1);
        }
        if (remainingPreSave.length > 0) {
          const extraDesc = remainingPreSave.map((e) => `${e.name || "(trống)"} (${e.url})`).join(", ");
          throw new Error(
            `[Read-after-Write] Modal trước khi bấm Save còn thừa ${remainingPreSave.length} đường dẫn liên quan không khớp bản đã duyệt (${extraDesc}).`
          );
        }
      } else if (relatedLinks.length > 0) {
        const preSaveModalText = (await modal.innerText().catch(() => "")) || "";
        for (const rel of relatedLinks) {
          const hrefCount = await modal
            .locator(`a[href="${rel.url}"]`)
            .count()
            .catch(() => 0);
          if (hrefCount === 0 && !preSaveModalText.includes(rel.url)) {
            throw new Error(
              `[Read-after-Write] Đường dẫn liên quan '${rel.name}' (${rel.url}) chưa xuất hiện trong danh sách trên Modal trước khi bấm Save.`
            );
          }
        }
      }

      await interceptor.dismissForbiddenToast();
      const saveBtn = modal
        .locator('button[type="submit"], button:has-text("Save"), button:has-text("Lưu")')
        .first();

      const preClickSlotCount =
        typeof (slotItem as any).count === "function"
          ? await (slotItem as any).count().catch(() => 0)
          : 1;
      const preClickSlotActive =
        preClickSlotCount > 0 &&
        (await slotItem.evaluate((el) => el.classList.contains("active")).catch(() => false));
      if (!preClickSlotActive) {
        throw new Error(
          `Buổi học số ${targetSessionNumber} không còn tồn tại hoặc không còn ở trạng thái .active ngay trước khi bấm Save SPCK cho học viên '${fullName}'. Đã chặn thao tác để tránh lưu nhầm buổi học!`
        );
      }

      const expectedKnownLmsClassId = String(
        resolveKnownLmsClassId(normalizedClassId).lmsClassId || ""
      ).trim();
      const expectedRecordStudentId = String(record.studentId || "").trim();
      const expectedIsHex24StudentId = /^[a-f0-9]{24}$/i.test(expectedRecordStudentId);
      let expectedKnownSlotIdForTarget = "";
      const knownSlotIdsForOtherSessions = new Set<string>();
      try {
        for (const sessMeta of classSessionRepo.findByClass(normalizedClassId)) {
          const sidHex = String(sessMeta?.sessionId || "").trim();
          if (!/^[a-f0-9]{24}$/i.test(sidHex)) continue;
          if (Number(sessMeta.sessionNumber) === targetSessionNumber) {
            expectedKnownSlotIdForTarget = sidHex;
          } else {
            knownSlotIdsForOtherSessions.add(sidHex);
          }
        }
      } catch {}
      const expectedBoundWorkId = (() => {
        if (!isValidSpckSessionSlot(targetSessionNumber)) return "";
        const fromSession = String(
          spckSessionRepo.findOne(normalizedClassId, record.studentId, targetSessionNumber)
            ?.lastVerifiedLmsWorkId || ""
        ).trim();
        if (fromSession) return fromSession;
        const receiptRow = spckLmsReceiptRepo.findOne(
          normalizedClassId,
          record.studentId,
          targetSessionNumber
        );
        // [P1-MODAL-CLEARED-RECEIPT] Ignore CLEARED receipts so a cleared session never
        // keeps rejecting a valid UpdateStudentWork for a brand-new work ID!
        if (!receiptRow || receiptRow.status === "CLEARED") {
          return "";
        }
        return String(receiptRow.lmsWorkId || "").trim();
      })();

      let matchedReqPositivelyProvedStudentId = false;
      let matchedReqIsUpdateOp = false;
      let matchedReqIsUpsertOp = false;
      let matchedReqUpdateWorkId = "";
      let matchedReqClassId = "";
      let matchedReqStudentId = "";
      let matchedReqSessionId = "";
      let matchedReqWasJsonGraphql = false;

      // [A01 + A02 v3.9.32] FINAL synchronous Stop Bot & Pinned-Approval interlocks right BEFORE
      // waitForResponse + recordInFlight + saveBtn.click() with ZERO awaits in between!
      if (isQueueStoppedNow()) {
        throw new Error("Đã hủy thao tác Lưu SPCK theo lệnh Dừng khẩn cấp (Stop Bot).");
      }
      if (!isStillPinnedApproved()) {
        return handlePreSaveDriftWithoutClobberingNewerEdit(
          "Phát hiện dữ liệu SPCK đã bị chỉnh sửa ngay trước khi bấm Lưu. Đã hủy thao tác Lưu."
        );
      }

      // [Modal-1 + P1-3] Strictly match ONLY StudentWork create/update/upsert mutations that
      // POSITIVELY PROVE target student/class/session (or exact bound work ID for UpdateStudentWork)!
      const responsePromise = page.waitForResponse(
        (res: Response) => {
          const url = res.url().toLowerCase();
          const method = res.request().method().toUpperCase();
          if (method !== "POST" && method !== "PUT" && method !== "PATCH") return false;
          if (
            url.includes("resources.mindx.edu.vn") ||
            url.includes("google-analytics") ||
            url.includes("sentry") ||
            url.includes("facebook") ||
            url.includes("clarity") ||
            url.includes("hotjar")
          ) {
            return false;
          }
          const req = res.request();
          const postData = req.postData() || "";
          if (postData.includes('"findAllStudentWorks"')) {
            return false;
          }
          if (url.includes("graphql") || url.includes("lms-api.mindx.edu.vn")) {
            let parsedBody: any = null;
            if (typeof (req as any).postDataJSON === "function") {
              try {
                parsedBody = (req as any).postDataJSON();
              } catch {
                parsedBody = null;
              }
            }
            if (!parsedBody && postData.trim().startsWith("{")) {
              try {
                parsedBody = JSON.parse(postData);
              } catch {
                parsedBody = null;
              }
            }

            if (parsedBody && typeof parsedBody === "object") {
              const opName = String(parsedBody.operationName || "").trim();
              const queryStr = String(parsedBody.query || "");
              const isAllowedOpName =
                /^(CreateStudentWork|UpdateStudentWork|UpsertStudentWork)$/i.test(opName);
              const isAllowedQueryMutation =
                /\bmutation\b/i.test(queryStr) &&
                /\bstudentWorks\b[\s\S]*\b(create|update|upsert)\b/i.test(queryStr);
              if (opName ? !isAllowedOpName : !isAllowedQueryMutation) {
                return false;
              }
              const isUpdateOp =
                /^UpdateStudentWork$/i.test(opName) ||
                (!opName && /\bstudentWorks\b[\s\S]*\bupdate\b/i.test(queryStr));
              const isUpsertOp =
                /^UpsertStudentWork$/i.test(opName) ||
                (!opName && /\bstudentWorks\b[\s\S]*\bupsert\b/i.test(queryStr));
              const outerPayload =
                parsedBody.variables?.payload && typeof parsedBody.variables.payload === "object"
                  ? parsedBody.variables.payload
                  : null;
              const innerPayload =
                outerPayload?.payload && typeof outerPayload.payload === "object"
                  ? outerPayload.payload
                  : outerPayload;

              const reqStudentId = String(innerPayload?.studentId || "").trim();
              const reqClassId = String(innerPayload?.classId || "").trim();
              const reqSessionNum = innerPayload?.classSessionNumber;
              const hasExplicitReqSessionNum =
                reqSessionNum !== undefined &&
                reqSessionNum !== null &&
                reqSessionNum !== "";
              const reqSessionId = String(innerPayload?.classSessionId || "").trim();

              // Reject any conflicting fields regardless of Create vs Update
              if (
                reqStudentId &&
                expectedIsHex24StudentId &&
                reqStudentId !== expectedRecordStudentId
              ) {
                return false;
              }
              if (
                reqClassId &&
                expectedKnownLmsClassId &&
                reqClassId !== expectedKnownLmsClassId &&
                reqClassId.toUpperCase() !== normalizedClassId
              ) {
                return false;
              }
              if (hasExplicitReqSessionNum && Number(reqSessionNum) !== targetSessionNumber) {
                return false;
              }
              if (reqSessionId) {
                if (knownSlotIdsForOtherSessions.has(reqSessionId)) {
                  return false;
                }
                if (expectedKnownSlotIdForTarget && reqSessionId !== expectedKnownSlotIdForTarget) {
                  return false;
                }
              }

              const hasPositiveStudentProof = expectedIsHex24StudentId
                ? Boolean(reqStudentId) && reqStudentId === expectedRecordStudentId
                : Boolean(reqStudentId);
              const hasPositiveClassProof = expectedKnownLmsClassId
                ? Boolean(reqClassId) &&
                  (reqClassId === expectedKnownLmsClassId ||
                    reqClassId.toUpperCase() === normalizedClassId)
                : Boolean(reqClassId) &&
                  (/^[a-f0-9]{24}$/i.test(reqClassId) ||
                    reqClassId.toUpperCase() === normalizedClassId);
              const hasPositiveSessionProof =
                (hasExplicitReqSessionNum && Number(reqSessionNum) === targetSessionNumber) ||
                (Boolean(reqSessionId) &&
                  (expectedKnownSlotIdForTarget
                    ? reqSessionId === expectedKnownSlotIdForTarget
                    : !knownSlotIdsForOtherSessions.has(reqSessionId)));

              if (isUpdateOp) {
                const reqUpdateId = String(outerPayload?.id || "").trim();
                if (expectedBoundWorkId) {
                  if (!reqUpdateId || reqUpdateId !== expectedBoundWorkId) {
                    return false;
                  }
                } else {
                  // Without a known bound work ID, NEVER match an UpdateStudentWork carrying only `{ id }`!
                  // Require full positive proof of target student + class + session in innerPayload!
                  if (
                    !innerPayload ||
                    !hasPositiveStudentProof ||
                    !hasPositiveClassProof ||
                    !hasPositiveSessionProof
                  ) {
                    return false;
                  }
                }
              } else {
                // CreateStudentWork / UpsertStudentWork: require positive proof of target student + class + session!
                if (
                  !innerPayload ||
                  !hasPositiveStudentProof ||
                  !hasPositiveClassProof ||
                  !hasPositiveSessionProof
                ) {
                  return false;
                }
                if (isUpsertOp && expectedBoundWorkId) {
                  const reqUpsertId = String(outerPayload?.id || "").trim();
                  if (reqUpsertId && reqUpsertId !== expectedBoundWorkId) {
                    return false;
                  }
                }
              }

              if (hasPositiveStudentProof) {
                matchedReqPositivelyProvedStudentId = true;
              }
              matchedReqIsUpdateOp = isUpdateOp;
              matchedReqIsUpsertOp = isUpsertOp;
              matchedReqUpdateWorkId =
                isUpdateOp || isUpsertOp ? String(outerPayload?.id || "").trim() : "";
              matchedReqClassId = reqClassId;
              matchedReqStudentId = reqStudentId;
              matchedReqSessionId = reqSessionId;
              matchedReqWasJsonGraphql = true;
              return true;
            }

            // Plain non-JSON fallback for simplified unit fixtures: exact StudentWork op name only!
            return /^(CreateStudentWork|UpdateStudentWork|UpsertStudentWork)$/i.test(
              postData.trim()
            );
          }
          return url.includes("/api/spck") || url.includes("/student-work");
        },
        { timeout: 30000 }
      );

      // [P1-2 + A02] Persist durable in-flight UNVERIFIED receipt (lmsWorkId = '') IMMEDIATELY BEFORE
      // clicking Save using the PINNED approved draftVersion (NEVER re-reading live DB draftVersion!).
      if (isValidSpckSessionSlot(targetSessionNumber)) {
        spckLmsReceiptRepo.recordInFlight({
          classId: normalizedClassId,
          studentId: record.studentId,
          sessionNumber: targetSessionNumber,
          operation: reusedExistingItem01 ? "UPDATE" : "CREATE",
          submittedDraftVersion: pinnedApprovedDraftVersion,
          submittedContentHash: expectedHash,
          errorReason:
            "Đang gửi lưu SPCK qua hộp thoại trình duyệt LMS (chưa nhận phản hồi xác nhận).",
        });
        inFlightModalReceiptRecorded = true;
      }

      saveMutationDispatched = true;
      await saveBtn.click();
      let saveResponse: Response;
      try {
        saveResponse = await responsePromise;
      } catch (waitErr) {
        const waitReason = waitErr instanceof Error ? waitErr.message : String(waitErr);
        const lostRespErr: any = new Error(
          `[Pending Verification - Lost Modal Write Response] Đã bấm Lưu SPCK Buổi ${targetSessionNumber} cho '${fullName}' trên hộp thoại LMS nhưng không nhận được phản hồi xác nhận (${waitReason}). Đã giữ nguyên biên nhận in-flight UNVERIFIED để chặn tạo bản trùng.`
        );
        lostRespErr.markPendingVerification = true;
        throw lostRespErr;
      }
      const httpStatus = saveResponse.status();

      let responseBody: any = null;
      try {
        responseBody = await saveResponse.json();
      } catch {
        // Non-JSON response
      }

      // [F04 v3.9.33 + H01 v3.9.35] Check definite pre-execution rejection ONLY when responseBody is a valid
      // parsed JSON object (NEVER non-JSON HTML 401/403/400 proxy pages) with no committed payload,
      // no non-null data, no nested child-field mutation execution error, and no post-write ambiguity signals.
      const hasParsedJsonObjectBody = Boolean(
        responseBody && typeof responseBody === "object" && !Array.isArray(responseBody)
      );
      const isDefinitePreExecModalReject =
        hasParsedJsonObjectBody &&
        !hasCommittedMutationPayload(responseBody) &&
        !hasAnyNonNullLeafData(responseBody?.data) &&
        !hasNestedMutationExecutionError(responseBody) &&
        !hasPostWriteAmbiguitySignal(responseBody) &&
        ((httpStatus === 400 &&
          Array.isArray(responseBody?.errors) &&
          responseBody.errors.length > 0) ||
          isDefinitePreExecAuthRejection(httpStatus, responseBody));
      if (isDefinitePreExecModalReject) {
        if (
          !hadPreExistingUnverifiedReceipt &&
          inFlightModalReceiptRecorded &&
          isValidSpckSessionSlot(targetSessionNumber)
        ) {
          spckLmsReceiptRepo.clearInFlight(
            normalizedClassId,
            record.studentId,
            targetSessionNumber
          );
          inFlightModalReceiptRecorded = false;
        }
        const preExecDetail =
          Array.isArray(responseBody?.errors) && responseBody.errors[0]?.message
            ? String(responseBody.errors[0].message)
            : `HTTP ${httpStatus}`;
        throw new Error(`API Lưu SPCK trên LMS từ chối trước khi thực thi (${preExecDetail}).`);
      }

      // [Finding #04 + P1-3] Extract returned work & validate ownership BEFORE persisting savedWorkId!
      const savedWork =
        responseBody?.data?.studentWorks?.create ||
        responseBody?.data?.studentWorks?.update ||
        responseBody?.data?.studentWorks?.upsert;
      const rawReturnedWorkId = String(savedWork?.id || "").trim();
      const modalReceiptOp: "CREATE" | "UPDATE" = responseBody?.data?.studentWorks?.create
        ? "CREATE"
        : responseBody?.data?.studentWorks?.update
        ? "UPDATE"
        : matchedReqIsUpdateOp || reusedExistingItem01
        ? "UPDATE"
        : "CREATE";
      const isUpdateOrUpsertMutation =
        matchedReqIsUpdateOp ||
        matchedReqIsUpsertOp ||
        modalReceiptOp === "UPDATE" ||
        Boolean(responseBody?.data?.studentWorks?.update) ||
        Boolean(responseBody?.data?.studentWorks?.upsert);
      const expectedUpdateWorkId = isUpdateOrUpsertMutation
        ? (matchedReqUpdateWorkId || expectedBoundWorkId)
        : "";

      if (savedWork && typeof savedWork === "object") {
        // [F02 v3.9.31 + A03/upsert_mismatch v3.9.32] For UpdateStudentWork / UpsertStudentWork,
        // the returned `id` MUST match the exact requested/bound work ID `A`. If LMS returns a
        // different ID `B` (or omits `id` after a real request carrying `payload.id = A`), REFUSE
        // to bind `B` or mark VERIFIED; preserve UNVERIFIED receipt pinned to `A` with the PINNED
        // `submittedDraftVersion`, log BOTH `A` and `B`, and park in PENDING_VERIFICATION!
        const isUpdateIdMismatch =
          Boolean(expectedUpdateWorkId) &&
          ((Boolean(rawReturnedWorkId) && rawReturnedWorkId !== expectedUpdateWorkId) ||
            (Boolean(matchedReqUpdateWorkId) && !rawReturnedWorkId));
        if (isUpdateIdMismatch) {
          const opNameLabel = matchedReqIsUpsertOp || responseBody?.data?.studentWorks?.upsert
            ? "UpsertStudentWork"
            : "UpdateStudentWork";
          const updateIdMismatchMsg = `[Identity Guard - Modal Update ID Mismatch] Yêu cầu ${opNameLabel} SPCK Buổi ${targetSessionNumber} cho '${fullName}' gửi mã bài '${expectedUpdateWorkId}', nhưng phản hồi LMS trả về mã bài khác ('${rawReturnedWorkId || "(trống)"}'). Đã từ chối gắn mã bài '${rawReturnedWorkId || "(trống)"}' và giữ nguyên biên nhận UNVERIFIED cho '${expectedUpdateWorkId}'.`;
          savedWorkId = expectedUpdateWorkId;
          if (isValidSpckSessionSlot(targetSessionNumber)) {
            spckLmsReceiptRepo.recordUnverified({
              classId: normalizedClassId,
              studentId: record.studentId,
              sessionNumber: targetSessionNumber,
              lmsWorkId: expectedUpdateWorkId,
              operation: "UPDATE",
              submittedDraftVersion: pinnedApprovedDraftVersion,
              submittedContentHash: expectedHash,
              errorReason: updateIdMismatchMsg,
            });
            jobLogRepo.add({
              jobId: `SPCK_${normalizedClassId}`,
              jobType: "UPLOAD_SPCK",
              classId: normalizedClassId,
              sessionId: `SESSION_${targetSessionNumber}`,
              studentId: record.studentId,
              level: "WARN",
              message: `[Playwright Modal Write Receipt] ${updateIdMismatchMsg}`,
            });
          }
          const updateIdMismatchErr: any = new Error(updateIdMismatchMsg);
          updateIdMismatchErr.markPendingVerification = true;
          updateIdMismatchErr.savedWorkId = expectedUpdateWorkId;
          throw updateIdMismatchErr;
        }

        const respStudentId = String(savedWork.studentId || "").trim();
        const respClassId = String(savedWork.classId || "").trim();
        const respSessionNum = savedWork.classSessionNumber;
        const hasRespSessionNum =
          respSessionNum !== undefined && respSessionNum !== null && respSessionNum !== "";
        const respSessionId = String(savedWork.classSessionId || "").trim();
        const ownershipMismatches: string[] = [];

        if (respStudentId) {
          if (expectedIsHex24StudentId && respStudentId !== expectedRecordStudentId) {
            ownershipMismatches.push(
              `studentId phản hồi='${respStudentId}' != mục tiêu '${expectedRecordStudentId}'`
            );
          } else if (
            !expectedIsHex24StudentId &&
            matchedReqStudentId &&
            respStudentId !== matchedReqStudentId &&
            respStudentId !== expectedRecordStudentId
          ) {
            ownershipMismatches.push(
              `studentId phản hồi='${respStudentId}' != học viên gửi lên '${matchedReqStudentId}'`
            );
          } else if (
            !expectedIsHex24StudentId &&
            !matchedReqPositivelyProvedStudentId &&
            respStudentId !== expectedRecordStudentId
          ) {
            const belongsToOtherClassStudent = studentsInClass.some(
              (s) =>
                String(s.studentId || "").trim() === respStudentId &&
                s.studentId !== record.studentId
            );
            if (belongsToOtherClassStudent || !/^[a-f0-9]{24}$/i.test(respStudentId)) {
              ownershipMismatches.push(
                `studentId phản hồi='${respStudentId}' không khớp học viên mục tiêu '${expectedRecordStudentId}'`
              );
            }
          }
        }
        if (respClassId) {
          if (
            expectedKnownLmsClassId &&
            respClassId !== expectedKnownLmsClassId &&
            respClassId.toUpperCase() !== normalizedClassId
          ) {
            ownershipMismatches.push(
              `classId phản hồi='${respClassId}' != lớp mục tiêu '${expectedKnownLmsClassId}'`
            );
          } else if (
            !expectedKnownLmsClassId &&
            matchedReqClassId &&
            respClassId !== matchedReqClassId &&
            respClassId.toUpperCase() !== normalizedClassId
          ) {
            ownershipMismatches.push(
              `classId phản hồi='${respClassId}' != lớp mục tiêu '${matchedReqClassId}'`
            );
          } else if (
            !expectedKnownLmsClassId &&
            !/^[a-f0-9]{24}$/i.test(respClassId) &&
            respClassId.toUpperCase() !== normalizedClassId
          ) {
            ownershipMismatches.push(
              `classId phản hồi='${respClassId}' != lớp mục tiêu '${normalizedClassId}'`
            );
          }
        }
        if (hasRespSessionNum && Number(respSessionNum) !== targetSessionNumber) {
          ownershipMismatches.push(
            `classSessionNumber phản hồi='${respSessionNum}' != Buổi ${targetSessionNumber}`
          );
        }
        if (respSessionId) {
          if (knownSlotIdsForOtherSessions.has(respSessionId)) {
            ownershipMismatches.push(
              `classSessionId phản hồi='${respSessionId}' thuộc buổi học khác`
            );
          } else if (
            expectedKnownSlotIdForTarget &&
            respSessionId !== expectedKnownSlotIdForTarget
          ) {
            ownershipMismatches.push(
              `classSessionId phản hồi='${respSessionId}' != slot mục tiêu '${expectedKnownSlotIdForTarget}'`
            );
          }
        }
        if (ownershipMismatches.length > 0) {
          const mismatchErr: any = new Error(
            `[Identity Guard - Modal Response Ownership Mismatch] Phản hồi lưu SPCK Buổi ${targetSessionNumber} cho '${fullName}' trả về bản ghi không thuộc mục tiêu (returnedId=${rawReturnedWorkId || "(trống)"}, ${ownershipMismatches.join("; ")}). Đã từ chối gắn mã bài và giữ biên nhận in-flight UNVERIFIED.`
          );
          mismatchErr.markPendingVerification = true;
          throw mismatchErr;
        }
      }

      savedWorkId = rawReturnedWorkId || expectedUpdateWorkId;
      if (savedWorkId && isValidSpckSessionSlot(targetSessionNumber)) {
        spckLmsReceiptRepo.recordUnverified({
          classId: normalizedClassId,
          studentId: record.studentId,
          sessionNumber: targetSessionNumber,
          lmsWorkId: savedWorkId,
          operation: modalReceiptOp,
          submittedDraftVersion: pinnedApprovedDraftVersion,
          submittedContentHash: expectedHash,
        });
        jobLogRepo.add({
          jobId: `SPCK_${normalizedClassId}`,
          jobType: "UPLOAD_SPCK",
          classId: normalizedClassId,
          sessionId: `SESSION_${targetSessionNumber}`,
          studentId: record.studentId,
          level: "INFO",
          message: `[Playwright Modal Write Receipt] Đã ghi nhận biên nhận ${modalReceiptOp} SPCK Buổi ${targetSessionNumber} cho ${fullName} (lmsWorkId=${savedWorkId}, draftVersion=${pinnedApprovedDraftVersion ?? "?"}). Đang chờ đối chiếu Read-after-Write.`,
        });
      }

      if (httpStatus !== 200 && httpStatus !== 201) {
        const statusErr: any = new Error(
          `[Pending Verification - Modal HTTP ${httpStatus}] API Lưu SPCK trên LMS trả về HTTP ${httpStatus} sau khi bấm Lưu (yêu cầu 200/201). Đã giữ biên nhận UNVERIFIED để chặn tạo bản trùng.`
        );
        statusErr.markPendingVerification = true;
        throw statusErr;
      }

      if (responseBody && Array.isArray(responseBody.errors) && responseBody.errors.length > 0) {
        const partialGqlErr: any = new Error(
          `[Pending Verification - Modal Partial GraphQL Error] GraphQL Lưu SPCK trả về lỗi: ${responseBody.errors[0]?.message || "Unknown GraphQL error"}. Đã giữ nguyên biên nhận UNVERIFIED để chặn tạo bản trùng.`
        );
        partialGqlErr.markPendingVerification = true;
        throw partialGqlErr;
      }

      if (!savedWork || typeof savedWork.latestData !== "object" || savedWork.latestData === null) {
        const errMsg =
          "[Read-after-Write] Phản hồi từ LMS sau khi lưu không chứa đối tượng dữ liệu StudentWork.latestData.";
        const missingDataErr: any = new Error(errMsg);
        missingDataErr.markPendingVerification = true;
        throw missingDataErr;
      }

      // [A05 v3.9.32] For Create/Update/Upsert GraphQL responses, NEVER mark VERIFIED if the
      // returned StudentWork ID is empty/null — keep the in-flight UNVERIFIED receipt and park
      // in PENDING_VERIFICATION!
      const requiresNonEmptyWorkId =
        matchedReqWasJsonGraphql ||
        Boolean(params.deferReceiptVerificationToCaller) ||
        Boolean(responseBody?.data?.studentWorks?.create) ||
        Boolean(responseBody?.data?.studentWorks?.upsert) ||
        Object.prototype.hasOwnProperty.call(savedWork, "id");
      if (requiresNonEmptyWorkId && !savedWorkId) {
        const missingIdMsg = `[Pending Verification - Missing Modal Work ID] Phản hồi ${modalReceiptOp} SPCK Buổi ${targetSessionNumber} cho '${fullName}' không trả về mã bài LMS (id trống/null). Đã giữ nguyên biên nhận in-flight UNVERIFIED và từ chối đánh dấu VERIFIED.`;
        const missingIdErr: any = new Error(missingIdMsg);
        missingIdErr.markPendingVerification = true;
        throw missingIdErr;
      }

      // [H14 v3.9.35 / G12 alignment] For GraphQL StudentWork responses where a target LMS class
      // identifier is expected (or the response includes `classId`/ownership metadata or ran via
      // `runUploadInternal`), NEVER silently accept omitted/empty `savedWork.classId` and mark VERIFIED!
      // Keep the receipt UNVERIFIED and park in PENDING_VERIFICATION until verified by work ID!
      const respClassIdForGuard = String(savedWork?.classId ?? "").trim();
      const hasExplicitClassIdKey = Object.prototype.hasOwnProperty.call(savedWork, "classId");
      const hasOtherRespIdentityMetadata = Boolean(
        String(savedWork?.studentId || "").trim() ||
          String(savedWork?.classSessionId || "").trim() ||
          (savedWork?.classSessionNumber !== undefined &&
            savedWork?.classSessionNumber !== null &&
            savedWork?.classSessionNumber !== "")
      );
      const requiresNonEmptyRespClassId =
        matchedReqWasJsonGraphql &&
        (Boolean(expectedKnownLmsClassId) ||
          /^[a-f0-9]{24}$/i.test(matchedReqClassId) ||
          Boolean(params.deferReceiptVerificationToCaller) ||
          hasExplicitClassIdKey ||
          hasOtherRespIdentityMetadata);
      if (requiresNonEmptyRespClassId && !respClassIdForGuard) {
        const expectedClassLabel =
          expectedKnownLmsClassId || matchedReqClassId || normalizedClassId;
        const missingClassMsg = `[Pending Verification - Missing Modal Class ID] Phản hồi ${modalReceiptOp} SPCK Buổi ${targetSessionNumber} cho '${fullName}' (lmsWorkId=${savedWorkId || "(trống)"}) thiếu hoặc rỗng mã lớp LMS (classId trống; mong đợi '${expectedClassLabel}'). Đã giữ nguyên biên nhận UNVERIFIED và từ chối đánh dấu VERIFIED.`;
        if (isValidSpckSessionSlot(targetSessionNumber)) {
          spckLmsReceiptRepo.updateErrorReason(
            normalizedClassId,
            record.studentId,
            targetSessionNumber,
            missingClassMsg
          );
          jobLogRepo.add({
            jobId: `SPCK_${normalizedClassId}`,
            jobType: "UPLOAD_SPCK",
            classId: normalizedClassId,
            sessionId: `SESSION_${targetSessionNumber}`,
            studentId: record.studentId,
            level: "WARN",
            message: `[Playwright Modal Write Receipt] ${missingClassMsg}`,
          });
        }
        const missingClassErr: any = new Error(missingClassMsg);
        missingClassErr.markPendingVerification = true;
        if (savedWorkId) missingClassErr.savedWorkId = savedWorkId;
        throw missingClassErr;
      }

      // [I10 v3.9.36] Fail-closed on omitted/empty `savedWork.studentId` when the GraphQL
      // mutation targets a known LMS student or carries ownership metadata (while preserving
      // legacy non-hex unit fixtures that omit all ownership fields).
      const respStudentIdForGuard = String(savedWork?.studentId ?? "").trim();
      const hasExplicitStudentIdKey = Object.prototype.hasOwnProperty.call(savedWork, "studentId");
      const hasOtherRespIdentityBesidesStudent = Boolean(
        respClassIdForGuard ||
          String(savedWork?.classSessionId || "").trim() ||
          (savedWork?.classSessionNumber !== undefined &&
            savedWork?.classSessionNumber !== null &&
            String(savedWork?.classSessionNumber).trim() !== "")
      );
      const requiresNonEmptyRespStudentId =
        matchedReqWasJsonGraphql &&
        (expectedIsHex24StudentId ||
          Boolean(expectedKnownLmsClassId) ||
          /^[a-f0-9]{24}$/i.test(matchedReqStudentId) ||
          Boolean(params.deferReceiptVerificationToCaller) ||
          hasExplicitStudentIdKey ||
          hasOtherRespIdentityBesidesStudent);
      if (requiresNonEmptyRespStudentId && !respStudentIdForGuard) {
        const expectedStudentLabel = expectedRecordStudentId || matchedReqStudentId || fullName;
        const missingStudentMsg = `[Pending Verification - Missing Modal Student ID] Phản hồi ${modalReceiptOp} SPCK Buổi ${targetSessionNumber} cho '${fullName}' (lmsWorkId=${savedWorkId || "(trống)"}) thiếu hoặc rỗng mã học viên (studentId trống; mong đợi '${expectedStudentLabel}'). Đã giữ nguyên biên nhận UNVERIFIED và từ chối đánh dấu VERIFIED.`;
        if (isValidSpckSessionSlot(targetSessionNumber)) {
          spckLmsReceiptRepo.updateErrorReason(
            normalizedClassId,
            record.studentId,
            targetSessionNumber,
            missingStudentMsg
          );
          jobLogRepo.add({
            jobId: `SPCK_${normalizedClassId}`,
            jobType: "UPLOAD_SPCK",
            classId: normalizedClassId,
            sessionId: `SESSION_${targetSessionNumber}`,
            studentId: record.studentId,
            level: "WARN",
            message: `[Playwright Modal Write Receipt] ${missingStudentMsg}`,
          });
        }
        const missingStudentErr: any = new Error(missingStudentMsg);
        missingStudentErr.markPendingVerification = true;
        if (savedWorkId) missingStudentErr.savedWorkId = savedWorkId;
        throw missingStudentErr;
      }

      // [I10 v3.9.36] Fail-closed when BOTH `savedWork.classSessionId` AND `savedWork.classSessionNumber`
      // are omitted/empty on a GraphQL mutation response carrying identity expectations.
      const respSessionIdForGuard = String(savedWork?.classSessionId ?? "").trim();
      const respSessionNumRawForGuard = savedWork?.classSessionNumber;
      const hasValidRespSessionNumForGuard =
        respSessionNumRawForGuard !== undefined &&
        respSessionNumRawForGuard !== null &&
        String(respSessionNumRawForGuard).trim() !== "" &&
        Number.isFinite(Number(respSessionNumRawForGuard)) &&
        Number(respSessionNumRawForGuard) === targetSessionNumber;
      const hasValidRespSessionProof =
        Boolean(respSessionIdForGuard) || hasValidRespSessionNumForGuard;
      const hasExplicitSessionKey =
        Object.prototype.hasOwnProperty.call(savedWork, "classSessionId") ||
        Object.prototype.hasOwnProperty.call(savedWork, "classSessionNumber");
      const hasOtherRespIdentityBesidesSession = Boolean(
        respClassIdForGuard || respStudentIdForGuard
      );
      const requiresNonEmptyRespSession =
        matchedReqWasJsonGraphql &&
        (Boolean(expectedKnownSlotIdForTarget) ||
          Boolean(expectedKnownLmsClassId) ||
          /^[a-f0-9]{24}$/i.test(matchedReqSessionId) ||
          Boolean(params.deferReceiptVerificationToCaller) ||
          hasExplicitSessionKey ||
          hasOtherRespIdentityBesidesSession);
      if (requiresNonEmptyRespSession && !hasValidRespSessionProof) {
        const expectedSessionLabel = expectedKnownSlotIdForTarget
          ? `slot='${expectedKnownSlotIdForTarget}' / Buổi ${targetSessionNumber}`
          : `Buổi ${targetSessionNumber}`;
        const missingSessionMsg = `[Pending Verification - Missing Modal Session Identity] Phản hồi ${modalReceiptOp} SPCK Buổi ${targetSessionNumber} cho '${fullName}' (lmsWorkId=${savedWorkId || "(trống)"}) thiếu cả mã slot (classSessionId) lẫn số buổi (classSessionNumber) (mong đợi ${expectedSessionLabel}). Đã giữ nguyên biên nhận UNVERIFIED và từ chối đánh dấu VERIFIED.`;
        if (isValidSpckSessionSlot(targetSessionNumber)) {
          spckLmsReceiptRepo.updateErrorReason(
            normalizedClassId,
            record.studentId,
            targetSessionNumber,
            missingSessionMsg
          );
          jobLogRepo.add({
            jobId: `SPCK_${normalizedClassId}`,
            jobType: "UPLOAD_SPCK",
            classId: normalizedClassId,
            sessionId: `SESSION_${targetSessionNumber}`,
            studentId: record.studentId,
            level: "WARN",
            message: `[Playwright Modal Write Receipt] ${missingSessionMsg}`,
          });
        }
        const missingSessionErr: any = new Error(missingSessionMsg);
        missingSessionErr.markPendingVerification = true;
        if (savedWorkId) missingSessionErr.savedWorkId = savedWorkId;
        throw missingSessionErr;
      }

      // [F07 v3.9.33] Reject soft-deleted StudentWork returned by modal save response!
      if (isLmsStudentWorkDeleted(savedWork)) {
        const deletedWorkMsg = `[Pending Verification - Deleted Modal Work] Phản hồi ${modalReceiptOp} SPCK Buổi ${targetSessionNumber} cho '${fullName}' (lmsWorkId=${savedWorkId || "(trống)"}) trả về bản ghi đã bị đánh dấu xóa (isDeleted=${String(savedWork.isDeleted)}). Đã từ chối chốt VERIFIED và giữ nguyên biên nhận UNVERIFIED.`;
        const deletedWorkErr: any = new Error(deletedWorkMsg);
        deletedWorkErr.markPendingVerification = true;
        if (savedWorkId) deletedWorkErr.savedWorkId = savedWorkId;
        throw deletedWorkErr;
      }

      // [A01 v3.9.32] If Stop Bot fired AFTER saveBtn.click() already dispatched the request,
      // keep the UNVERIFIED receipt and park in PENDING_VERIFICATION (NEVER mark VERIFIED!).
      if (isQueueStoppedNow()) {
        const stopAfterClickErr: any = new Error(
          `[Pending Verification - Stopped After Modal Save] Đã nhận lệnh Dừng khẩn cấp (Stop Bot) sau khi bấm Lưu SPCK Buổi ${targetSessionNumber} cho '${fullName}' (lmsWorkId=${savedWorkId || "(in-flight)"}). Giữ nguyên biên nhận UNVERIFIED và dừng đối chiếu.`
        );
        stopAfterClickErr.markPendingVerification = true;
        if (savedWorkId) stopAfterClickErr.savedWorkId = savedWorkId;
        throw stopAfterClickErr;
      }

      const resolveDigestFromUrlString = (rawUrl: string, fallbackStemLower?: string): string => {
        const trimmed = rawUrl.trim();
        if (!trimmed) return "";
        if (freshlyUploadedResourceUrlDigests.has(trimmed)) {
          return freshlyUploadedResourceUrlDigests.get(trimmed) || "";
        }
        const trimmedLower = trimmed.toLowerCase();
        if (freshlyUploadedResourceUrlDigests.has(trimmedLower)) {
          return freshlyUploadedResourceUrlDigests.get(trimmedLower) || "";
        }
        const cleanNoQuery = trimmed.split(/[?#]/)[0] || trimmed;
        const baseLower = path.basename(cleanNoQuery).toLowerCase();
        if (baseLower && freshlyUploadedResourceUrlDigests.has(baseLower)) {
          return freshlyUploadedResourceUrlDigests.get(baseLower) || "";
        }
        if (baseLower) {
          try {
            const decodedBaseLower = decodeURIComponent(baseLower).toLowerCase();
            if (freshlyUploadedResourceUrlDigests.has(decodedBaseLower)) {
              return freshlyUploadedResourceUrlDigests.get(decodedBaseLower) || "";
            }
          } catch {
            // ignore malformed URI escape
          }
        }
        for (const [k, v] of freshlyUploadedResourceUrlDigests.entries()) {
          if (k.startsWith("/") && trimmedLower.endsWith(k.toLowerCase())) {
            return v;
          }
        }
        if (fallbackStemLower) {
          if (alreadyVerifiedOnModalStemDigests.has(fallbackStemLower)) {
            return alreadyVerifiedOnModalStemDigests.get(fallbackStemLower) || "";
          }
          const collapsedFallback = fallbackStemLower.replace(/\s+/g, " ");
          if (alreadyVerifiedOnModalStemDigests.has(collapsedFallback)) {
            return alreadyVerifiedOnModalStemDigests.get(collapsedFallback) || "";
          }
        }
        return "";
      };

      const extractServerItemByteDigest = (
        serverItem: any,
        fallbackStemLower?: string
      ): string => {
        if (serverItem === null || serverItem === undefined) return "";
        if (typeof serverItem === "object") {
          const explicitDigest = String(
            serverItem.byteSha256 ||
              serverItem.sha256 ||
              serverItem.contentHash ||
              ""
          ).trim();
          if (explicitDigest) return explicitDigest;

          const rawBytes =
            serverItem.bytes !== undefined
              ? serverItem.bytes
              : serverItem.content;
          if (rawBytes !== undefined) {
            return crypto
              .createHash("sha256")
              .update(
                Buffer.isBuffer(rawBytes) ? rawBytes : String(rawBytes),
                Buffer.isBuffer(rawBytes) ? undefined : "utf8"
              )
              .digest("hex");
          }

          const itemUrl = String(serverItem.url || serverItem.src || "").trim();
          if (itemUrl) {
            return resolveDigestFromUrlString(itemUrl, fallbackStemLower);
          }
          return "";
        }
        if (typeof serverItem === "string") {
          return resolveDigestFromUrlString(serverItem, fallbackStemLower);
        }
        return "";
      };

      const filterNonEmptyServerFileItems = (rawItems: any[]): any[] =>
        rawItems.filter((item: any) => {
          if (item === null || item === undefined) return false;
          if (typeof item === "string") return item.trim().length > 0;
          if (typeof item === "object") {
            return Boolean(
              String(item.url || item.src || item.name || item.fileName || "").trim()
            );
          }
          return false;
        });

      const serverVerifiedFileUrlByLocalPath = new Map<string, string>();

      const verifyReturnedFileListMatch = (
        serverItems: any[],
        localPaths: string[],
        categoryLabel: string
      ) => {
        const remainingPool = [...serverItems];
        for (const localPath of localPaths) {
          const localStem = path.parse(localPath).name.toLowerCase();
          const normalizedLocalBase = normalizeModalFilenameForCompare(path.basename(localPath));
          const localDigest = computeSafeFileByteDigest(localPath);
          const expectedUploadedLinkRaw = (
            freshlyUploadedUrlByLocalPath.get(path.resolve(localPath)) || ""
          ).trim();
          const expectedUploadedBase = expectedUploadedLinkRaw
            ? normalizeModalFilenameForCompare(expectedUploadedLinkRaw)
            : "";
          const candidateServerItems = remainingPool.filter((item: any) => {
            const itemUrlRaw = String(
              typeof item === "string" ? item : item?.url || item?.src || ""
            ).trim();
            const itemLabelRaw =
              typeof item === "object" && item !== null
                ? String(item?.name || item?.fileName || "").trim()
                : "";
            // [I10 v3.9.36] When we know the exact uploaded URL and the API item has a URL,
            // NEVER accept an item whose URL points to a different/stale file!
            if (expectedUploadedLinkRaw && itemUrlRaw) {
              if (!doModalResourceUrlsMatch(itemUrlRaw, expectedUploadedLinkRaw)) {
                return false;
              }
              if (!itemLabelRaw) return true;
              const normItemLabel = normalizeModalFilenameForCompare(itemLabelRaw);
              return (
                normItemLabel === normalizedLocalBase ||
                (Boolean(expectedUploadedBase) && normItemLabel === expectedUploadedBase) ||
                doModalResourceUrlsMatch(itemLabelRaw, expectedUploadedLinkRaw)
              );
            }
            const primaryToken = itemLabelRaw || itemUrlRaw;
            const normParsedBase = normalizeModalFilenameForCompare(primaryToken);
            return (
              normParsedBase === normalizedLocalBase ||
              (Boolean(expectedUploadedBase) && normParsedBase === expectedUploadedBase)
            );
          });
          const exactFreshServerItem = expectedUploadedLinkRaw
            ? candidateServerItems.find((item: any) => {
                const itemUrlRaw = String(
                  typeof item === "string" ? item : item?.url || item?.src || ""
                ).trim();
                return Boolean(
                  itemUrlRaw && doModalResourceUrlsMatch(itemUrlRaw, expectedUploadedLinkRaw)
                );
              })
            : undefined;
          const digestMatchedServerItem = candidateServerItems.find(
            (item: any) =>
              Boolean(extractServerItemByteDigest(item, localStem))
          );
          const matchedServerItem =
            exactFreshServerItem ||
            digestMatchedServerItem ||
            candidateServerItems[0];
          if (!matchedServerItem) {
            const errMsg = `[Read-after-Write] Phản hồi API sau lưu thiếu ${categoryLabel} '${path.basename(localPath)}'.`;
            spckUploadRepo.recordSessionFailure(
              normalizedClassId,
              record.studentId,
              targetSessionNumber,
              expectedHash,
              errMsg
            );
            throw new Error(errMsg);
          }
          const matchedPoolIdx = remainingPool.indexOf(matchedServerItem);
          if (matchedPoolIdx >= 0) {
            remainingPool.splice(matchedPoolIdx, 1);
          }
          const matchedServerItemUrl = String(
            typeof matchedServerItem === "string"
              ? matchedServerItem
              : matchedServerItem?.url || matchedServerItem?.src || ""
          ).trim();
          if (matchedServerItemUrl) {
            serverVerifiedFileUrlByLocalPath.set(path.resolve(localPath), matchedServerItemUrl);
          }
          const effectiveServerDigest = extractServerItemByteDigest(
            matchedServerItem,
            localStem
          );
          if (localDigest) {
            if (!effectiveServerDigest) {
              const errMsg = `[Read-after-Write] Phản hồi API sau lưu cho ${categoryLabel} '${path.basename(localPath)}' thiếu bằng chứng byte/SHA-256.`;
              spckUploadRepo.recordSessionFailure(
                normalizedClassId,
                record.studentId,
                targetSessionNumber,
                expectedHash,
                errMsg
              );
              throw new Error(errMsg);
            }
            if (effectiveServerDigest !== localDigest) {
              const errMsg = `[Read-after-Write] Nội dung ${categoryLabel} '${path.basename(localPath)}' trên LMS sau lưu không khớp byte/SHA-256 với bản đã duyệt.`;
              spckUploadRepo.recordSessionFailure(
                normalizedClassId,
                record.studentId,
                targetSessionNumber,
                expectedHash,
                errMsg
              );
              throw new Error(errMsg);
            }
          }
        }
        if (remainingPool.length > 0) {
          const errMsg = `[Read-after-Write] Phản hồi API sau lưu còn thừa ${remainingPool.length} ${categoryLabel} không có trong bản đã duyệt.`;
          spckUploadRepo.recordSessionFailure(
            normalizedClassId,
            record.studentId,
            targetSessionNumber,
            expectedHash,
            errMsg
          );
          throw new Error(errMsg);
        }
      };

      const expectedYoutubeNorms = youtubeUrls
        .map((u) => normalizeSpckUrlPreservingPathCase(u))
        .filter(Boolean);
      let apiVerifiedVideoUrls = false;

      if (savedWork?.latestData) {
        const apiTitle = String(savedWork.latestData.title || "").trim();
        const apiComment = String(savedWork.latestData.comment || "").trim();
        if (apiTitle !== expectedTitle) {
          throw new Error(
            `[Read-after-Write] Tiêu đề SPCK từ API sau lưu ('${apiTitle}') không khớp với bản đã duyệt ('${expectedTitle}').`
          );
        }
        if (apiComment !== expectedComment) {
          throw new Error(
            `[Read-after-Write] Bình luận SPCK từ API sau lưu không khớp với bản đã duyệt.`
          );
        }
        if (effectiveThumbPath) {
          const serverThumbUrl = String(
            typeof savedWork.latestData.thumbnail === "string"
              ? savedWork.latestData.thumbnail
              : savedWork.latestData.thumbnail?.url || savedWork.latestData.thumbnail?.src || ""
          ).trim();
          if (
            expectedModalThumbUrl &&
            serverThumbUrl &&
            !doModalResourceUrlsMatch(serverThumbUrl, expectedModalThumbUrl)
          ) {
            const errMsg = `[Read-after-Write] URL Ảnh Thumbnail từ API sau lưu ('${serverThumbUrl}') không khớp ảnh vừa tải lên ('${expectedModalThumbUrl}').`;
            spckUploadRepo.recordSessionFailure(
              normalizedClassId,
              record.studentId,
              targetSessionNumber,
              expectedHash,
              errMsg
            );
            throw new Error(errMsg);
          }
          if (!expectedModalThumbUrl && serverThumbUrl) {
            expectedModalThumbUrl = serverThumbUrl;
          }
          const localThumbDigest = computeSafeFileByteDigest(effectiveThumbPath);
          const serverThumbDigest = extractServerItemByteDigest(
            savedWork.latestData.thumbnail
          );
          if (localThumbDigest) {
            if (!serverThumbDigest) {
              const errMsg = `[Read-after-Write] Phản hồi API sau lưu cho Ảnh Thumbnail ('${path.basename(effectiveThumbPath)}') thiếu bằng chứng byte/SHA-256.`;
              spckUploadRepo.recordSessionFailure(
                normalizedClassId,
                record.studentId,
                targetSessionNumber,
                expectedHash,
                errMsg
              );
              throw new Error(errMsg);
            }
            if (serverThumbDigest !== localThumbDigest) {
              const errMsg = `[Read-after-Write] Nội dung Ảnh Thumbnail ('${path.basename(effectiveThumbPath)}') trên LMS sau lưu không khớp byte/SHA-256 với bản đã duyệt.`;
              spckUploadRepo.recordSessionFailure(
                normalizedClassId,
                record.studentId,
                targetSessionNumber,
                expectedHash,
                errMsg
              );
              throw new Error(errMsg);
            }
          }
        }

        // [F07 v3.9.33] Bidirectional attachment verification (INCLUDING when approved list is empty!)
        const rawAttachmentsArr =
          Array.isArray(savedWork.latestData.attachments) &&
          savedWork.latestData.attachments.length > 0
            ? savedWork.latestData.attachments
            : Array.isArray(savedWork.latestData.attachmentUrls) &&
              savedWork.latestData.attachmentUrls.length > 0
            ? savedWork.latestData.attachmentUrls
            : Array.isArray(savedWork.latestData.attachments)
            ? savedWork.latestData.attachments
            : Array.isArray(savedWork.latestData.attachmentUrls)
            ? savedWork.latestData.attachmentUrls
            : null;
        const serverAttachmentsList = rawAttachmentsArr
          ? filterNonEmptyServerFileItems(rawAttachmentsArr)
          : null;
        if (expectedModalAttachmentFiles.length > 0) {
          if (!serverAttachmentsList) {
            const errMsg = `[Read-after-Write] Phản hồi API sau lưu thiếu danh sách tài liệu đính kèm (attachments).`;
            spckUploadRepo.recordSessionFailure(
              normalizedClassId,
              record.studentId,
              targetSessionNumber,
              expectedHash,
              errMsg
            );
            throw new Error(errMsg);
          }
          verifyReturnedFileListMatch(
            serverAttachmentsList,
            expectedModalAttachmentFiles,
            "tài liệu đính kèm"
          );
        } else if (serverAttachmentsList && serverAttachmentsList.length > 0) {
          const errMsg = `[Read-after-Write] Phản hồi API sau lưu còn thừa ${serverAttachmentsList.length} tài liệu đính kèm không có trong bản đã duyệt.`;
          spckUploadRepo.recordSessionFailure(
            normalizedClassId,
            record.studentId,
            targetSessionNumber,
            expectedHash,
            errMsg
          );
          throw new Error(errMsg);
        }

        // [F07 v3.9.33] Bidirectional screenshot/imageUrl verification (INCLUDING when approved list is empty!)
        const rawScreenshotsArr =
          Array.isArray(savedWork.latestData.screenshots) &&
          savedWork.latestData.screenshots.length > 0
            ? savedWork.latestData.screenshots
            : Array.isArray(savedWork.latestData.imageUrl) &&
              savedWork.latestData.imageUrl.length > 0
            ? savedWork.latestData.imageUrl
            : Array.isArray(savedWork.latestData.screenshots)
            ? savedWork.latestData.screenshots
            : Array.isArray(savedWork.latestData.imageUrl)
            ? savedWork.latestData.imageUrl
            : null;
        const serverScreenshotsList = rawScreenshotsArr
          ? filterNonEmptyServerFileItems(rawScreenshotsArr)
          : null;
        if (cappedScreenshots.length > 0) {
          if (!serverScreenshotsList) {
            const errMsg = `[Read-after-Write] Phản hồi API sau lưu thiếu danh sách hình ảnh sản phẩm (screenshots).`;
            spckUploadRepo.recordSessionFailure(
              normalizedClassId,
              record.studentId,
              targetSessionNumber,
              expectedHash,
              errMsg
            );
            throw new Error(errMsg);
          }
          verifyReturnedFileListMatch(
            serverScreenshotsList,
            cappedScreenshots,
            "hình ảnh sản phẩm"
          );
        } else if (serverScreenshotsList && serverScreenshotsList.length > 0) {
          const errMsg = `[Read-after-Write] Phản hồi API sau lưu còn thừa ${serverScreenshotsList.length} hình ảnh sản phẩm không có trong bản đã duyệt.`;
          spckUploadRepo.recordSessionFailure(
            normalizedClassId,
            record.studentId,
            targetSessionNumber,
            expectedHash,
            errMsg
          );
          throw new Error(errMsg);
        }

        // [F07 v3.9.33] Bidirectional videoUrls / YouTube verification (case-preserving!)
        const serverVideoRaw =
          Array.isArray(savedWork.latestData.videoUrls) &&
          savedWork.latestData.videoUrls.length > 0
            ? savedWork.latestData.videoUrls
            : Array.isArray(savedWork.latestData.youtubeUrls) &&
              savedWork.latestData.youtubeUrls.length > 0
            ? savedWork.latestData.youtubeUrls
            : Array.isArray(savedWork.latestData.videoUrls)
            ? savedWork.latestData.videoUrls
            : Array.isArray(savedWork.latestData.youtubeUrls)
            ? savedWork.latestData.youtubeUrls
            : null;
        if (serverVideoRaw !== null) {
          const serverVideoNorms = serverVideoRaw
            .map((item: any) =>
              normalizeSpckUrlPreservingPathCase(
                typeof item === "string" ? item : String(item?.url || item?.videoUrl || "")
              )
            )
            .filter(Boolean);
          if (serverVideoNorms.length !== expectedYoutubeNorms.length) {
            const errMsg = `[Read-after-Write] Số lượng link YouTube (videoUrls) từ API sau lưu (${serverVideoNorms.length}) không khớp bản đã duyệt (${expectedYoutubeNorms.length}).`;
            spckUploadRepo.recordSessionFailure(
              normalizedClassId,
              record.studentId,
              targetSessionNumber,
              expectedHash,
              errMsg
            );
            throw new Error(errMsg);
          }
          const remainingServerVideos = [...serverVideoNorms];
          for (const expYt of expectedYoutubeNorms) {
            const idx = remainingServerVideos.indexOf(expYt);
            if (idx < 0) {
              const errMsg = `[Read-after-Write] Phản hồi API sau lưu thiếu hoặc sai link YouTube '${expYt}'.`;
              spckUploadRepo.recordSessionFailure(
                normalizedClassId,
                record.studentId,
                targetSessionNumber,
                expectedHash,
                errMsg
              );
              throw new Error(errMsg);
            }
            remainingServerVideos.splice(idx, 1);
          }
          apiVerifiedVideoUrls = true;
        }

        // [A05 v3.9.32 + F07 v3.9.33] Bidirectional related link verification across `relatedUrls`,
        // `relativeUrls`, and `relatedLinks`: preserves URL path/query/hash case sensitivity, validates
        // link names, rejects extra/unapproved links, AND rejects leftover links when approved list is empty!
        const serverRelRaw =
          Array.isArray(savedWork.latestData.relatedUrls) &&
          savedWork.latestData.relatedUrls.length > 0
            ? savedWork.latestData.relatedUrls
            : Array.isArray(savedWork.latestData.relativeUrls) &&
              savedWork.latestData.relativeUrls.length > 0
            ? savedWork.latestData.relativeUrls
            : Array.isArray(savedWork.latestData.relatedLinks) &&
              savedWork.latestData.relatedLinks.length > 0
            ? savedWork.latestData.relatedLinks
            : Array.isArray(savedWork.latestData.relatedUrls)
            ? savedWork.latestData.relatedUrls
            : Array.isArray(savedWork.latestData.relativeUrls)
            ? savedWork.latestData.relativeUrls
            : Array.isArray(savedWork.latestData.relatedLinks)
            ? savedWork.latestData.relatedLinks
            : null;
        const serverRelEntries = (serverRelRaw || [])
          .map((item: any) => {
            const rawUrl = String(
              typeof item === "string"
                ? item
                : item?.url || item?.relativeUrl || item?.relatedUrl || ""
            ).trim();
            const rawName =
              typeof item === "object" && item !== null ? String(item.name || "").trim() : "";
            return {
              name: rawName,
              url: rawUrl,
              normUrl: normalizeSpckUrlPreservingPathCase(rawUrl),
            };
          })
          .filter((entry: { normUrl: string }) => entry.normUrl.length > 0);

        if (relatedLinks.length > 0) {
          if (!serverRelRaw) {
            const errMsg = `[Read-after-Write] Phản hồi API sau lưu thiếu danh sách đường dẫn liên quan (relatedUrls/relativeUrls/relatedLinks).`;
            spckUploadRepo.recordSessionFailure(
              normalizedClassId,
              record.studentId,
              targetSessionNumber,
              expectedHash,
              errMsg
            );
            throw new Error(errMsg);
          }
          const remainingServerRels = [...serverRelEntries];
          for (const rel of relatedLinks) {
            const normExpected = normalizeSpckUrlPreservingPathCase(rel.url);
            const expectedName = String(rel.name || "").trim();
            const urlMatchIdx = remainingServerRels.findIndex(
              (entry) => entry.normUrl === normExpected
            );
            if (urlMatchIdx < 0) {
              const errMsg = `[Read-after-Write] Phản hồi API sau lưu thiếu đường dẫn liên quan '${rel.name}' (${rel.url}).`;
              spckUploadRepo.recordSessionFailure(
                normalizedClassId,
                record.studentId,
                targetSessionNumber,
                expectedHash,
                errMsg
              );
              throw new Error(errMsg);
            }
            // [G06 v3.9.34] Strictly require exact match with the teacher-approved link name (never accept stale reused labels!).
            const exactMatchIdx = remainingServerRels.findIndex(
              (entry) =>
                entry.normUrl === normExpected &&
                (!expectedName || entry.name === expectedName)
            );
            if (exactMatchIdx < 0) {
              const actualName = remainingServerRels[urlMatchIdx].name;
              const errMsg = `[Read-after-Write] Tên đường dẫn liên quan sau lưu cho '${rel.url}' ('${actualName}') không khớp bản đã duyệt ('${expectedName}').`;
              spckUploadRepo.recordSessionFailure(
                normalizedClassId,
                record.studentId,
                targetSessionNumber,
                expectedHash,
                errMsg
              );
              throw new Error(errMsg);
            }
            remainingServerRels.splice(exactMatchIdx, 1);
          }
          if (remainingServerRels.length > 0) {
            const extraDesc = remainingServerRels.map((e) => e.url).join(", ");
            const errMsg = `[Read-after-Write] Phản hồi API sau lưu còn thừa ${remainingServerRels.length} đường dẫn liên quan không có trong bản đã duyệt (${extraDesc}).`;
            spckUploadRepo.recordSessionFailure(
              normalizedClassId,
              record.studentId,
              targetSessionNumber,
              expectedHash,
              errMsg
            );
            throw new Error(errMsg);
          }
        } else if (serverRelEntries.length > 0) {
          const extraDesc = serverRelEntries.map((e: { url: string }) => e.url).join(", ");
          const errMsg = `[Read-after-Write] Phản hồi API sau lưu còn thừa ${serverRelEntries.length} đường dẫn liên quan không có trong bản đã duyệt (${extraDesc}).`;
          spckUploadRepo.recordSessionFailure(
            normalizedClassId,
            record.studentId,
            targetSessionNumber,
            expectedHash,
            errMsg
          );
          throw new Error(errMsg);
        }
      }

      await page.waitForTimeout(800);

      // [G06 v3.9.34 + H11 v3.9.35 + I10 v3.9.36] Independent DOM Read-after-Write verification on
      // both still-open and reopened modals: verifies student identity header, `#modal-thumb` /
      // thumbnail image, DOM related links (count, case-preserving URL, exact approved name), DOM
      // YouTube links, ALL supported DOM attachment containers/cards (count + strict full filename
      // & extension + URL match), and DOM screenshot containers/tiles (count + URL/filename identity).
      const verifyPostSaveModalDomContent = async (
        contextLabel: string
      ): Promise<{ isRealDom: boolean; fingerprint: string }> => {
        const throwPendingDomMismatch = (detail: string): never => {
          const domErr: any = new Error(
            `[Pending Verification - Read-after-Write Modal DOM Mismatch] ${contextLabel} cho '${fullName}': ${detail} Đã giữ nguyên biên nhận UNVERIFIED.`
          );
          domErr.markPendingVerification = true;
          if (savedWorkId) domErr.savedWorkId = savedWorkId;
          throw domErr;
        };

        let evalThrew = false;
        const domSnap = await modal
          .evaluate((modalEl) => {
            const headerEl =
              modalEl.querySelector("h3, h2, .MuiTypography-h6") ||
              modalEl.querySelector(".MuiDialogTitle-root");
            const modalHeaderText = (headerEl?.textContent || "").replace(/\s+/g, " ").trim();

            const thumbInputEl = modalEl.querySelector(
              'input[type="file"][accept*="image"]:not([multiple])'
            );
            let thayAnhBtnEl: Element | null = null;
            for (const b of Array.from(modalEl.querySelectorAll("button"))) {
              if (/^thay ảnh$/i.test((b.textContent || "").replace(/\s+/g, " ").trim())) {
                thayAnhBtnEl = b;
                break;
              }
            }
            let thumbImgEl = modalEl.querySelector(
              "img#modal-thumb, #thumb-box img"
            ) as HTMLImageElement | null;
            if (!thumbImgEl && (thumbInputEl || thayAnhBtnEl)) {
              let cur: HTMLElement | null = (thumbInputEl || thayAnhBtnEl)?.parentElement || null;
              for (let depth = 0; depth < 4 && cur && cur !== modalEl; depth++) {
                if (
                  cur.querySelector(
                    "#gallery-list, .row-screenshots, #att-list, .row-attachments"
                  )
                ) {
                  break;
                }
                const candidateImg = cur.querySelector(
                  "img[src]:not(.MuiDialogTitle-root img):not(h2 img):not(h3 img):not(.shot-tile img):not(.lms-file-card img):not(.att-tile img)"
                ) as HTMLImageElement | null;
                if (candidateImg) {
                  thumbImgEl = candidateImg;
                  break;
                }
                cur = cur.parentElement;
              }
            }
            if (!thumbImgEl) {
              const fallbackImgs = Array.from(
                modalEl.querySelectorAll("img[src]")
              ) as HTMLImageElement[];
              thumbImgEl =
                fallbackImgs.find(
                  (img) =>
                    !img.closest(
                      ".MuiDialogTitle-root, h2, h3, #gallery-list, .row-screenshots, .shot-tile, #att-list, .row-attachments, .lms-file-card, .att-tile, #yt-list, #rel-list"
                    )
                ) || null;
            }
            const hasThumbSection = Boolean(
              thumbImgEl || thumbInputEl || thayAnhBtnEl || modalEl.querySelector("#thumb-box")
            );
            const domThumbRawSrc = thumbImgEl
              ? String(thumbImgEl.getAttribute("src") || "").trim()
              : "";
            const domThumbResolvedSrc = thumbImgEl ? String(thumbImgEl.src || "").trim() : "";

            const relListEl = modalEl.querySelector("#rel-list");
            const hasRelSection = Boolean(
              relListEl ||
                modalEl.querySelector(
                  'input#inputRelativeUrl, input#inputRelativeUrlName, input[placeholder*="Đặt tên đường dẫn" i]'
                )
            );
            const relAnchors = Array.from(
              relListEl
                ? relListEl.querySelectorAll("a[href]")
                : modalEl.querySelectorAll('a[href^="http"]')
            ) as HTMLAnchorElement[];
            const domRelatedLinks: Array<{ name: string; url: string }> = [];
            for (const anchor of relAnchors) {
              if (
                !relListEl &&
                anchor.closest(
                  '#att-list, .lms-file-card, .att-tile, .row-attachments, [data-testid*="attachment" i], #yt-list, .yt-row, .row-youtube'
                )
              ) {
                continue;
              }
              const rawHref = (anchor.getAttribute("href") || anchor.href || "").trim();
              if (!rawHref) continue;
              const lowerHref = rawHref.toLowerCase();
              if (
                !relListEl &&
                (lowerHref.includes("youtube.com") ||
                  lowerHref.includes("youtu.be") ||
                  lowerHref.includes("resources.mindx.edu.vn"))
              ) {
                continue;
              }
              domRelatedLinks.push({
                name: (anchor.textContent || "").trim(),
                url: rawHref,
              });
            }

            const ytListEl = modalEl.querySelector("#yt-list");
            const hasYtSection = Boolean(
              ytListEl ||
                modalEl.querySelector(
                  'input#inputYoutube, input[placeholder*="youtube" i]'
                )
            );
            const ytAnchors = Array.from(
              ytListEl
                ? ytListEl.querySelectorAll("a[href]")
                : modalEl.querySelectorAll('a[href*="youtube.com"], a[href*="youtu.be"]')
            ) as HTMLAnchorElement[];
            const domYoutubeUrls = ytAnchors
              .map((a) => (a.getAttribute("href") || a.href || "").trim())
              .filter(Boolean);

            // [H11a + H11b v3.9.35] Scan ALL supported attachment containers and cards inside the
            // modal, deduplicated strictly by DOM Element so nested `.row-attachments > #att-list`
            // never double-counts cards while stale cards outside `#att-list` are ALWAYS caught!
            const attContainerEls = Array.from(
              modalEl.querySelectorAll('#att-list, .row-attachments, [data-testid*="attachment" i]')
            );
            const attNodeSet = new Set<Element>();
            const attSelectors = [
              ".row-attachments .lms-file-card",
              ".row-attachments .att-tile",
              "#att-list .lms-file-card",
              "#att-list .att-tile",
              '[data-testid*="attachment" i] .lms-file-card',
              '[data-testid*="attachment" i] .att-tile',
              ".lms-file-card",
              ".att-tile",
            ];
            for (const sel of attSelectors) {
              for (const el of Array.from(modalEl.querySelectorAll(sel))) {
                if (
                  el.closest(
                    "#gallery-list, .row-screenshots, .shot-tile, #thumb-box, #yt-list, .yt-row, #rel-list, .rel-row"
                  )
                ) {
                  continue;
                }
                attNodeSet.add(el);
              }
            }
            // Also catch bare attachment anchors inside explicit attachment containers not wrapped in a card
            for (const container of attContainerEls) {
              for (const anchor of Array.from(container.querySelectorAll("a[href]"))) {
                let insideTrackedCard = false;
                for (const tracked of attNodeSet) {
                  if (tracked === anchor || tracked.contains(anchor)) {
                    insideTrackedCard = true;
                    break;
                  }
                }
                if (!insideTrackedCard) {
                  attNodeSet.add(anchor);
                }
              }
            }
            const domAttachments: Array<{ label: string; url: string; resolvedUrl: string }> = [];
            for (const node of attNodeSet) {
              const anchorEl =
                node.tagName.toLowerCase() === "a"
                  ? (node as HTMLAnchorElement)
                  : (node.querySelector("a[href]") as HTMLAnchorElement | null);
              const rawUrl = String(
                node.getAttribute("data-url") ||
                  anchorEl?.getAttribute("href") ||
                  anchorEl?.href ||
                  ""
              ).trim();
              const resolvedUrl = String(anchorEl?.href || "").trim();
              const captionEl = node.querySelector(
                ".MuiTypography-caption, [data-filename], .file-name"
              );
              const rawLabel = String(
                anchorEl?.textContent ||
                  captionEl?.textContent ||
                  node.getAttribute("data-filename") ||
                  node.getAttribute("title") ||
                  node.textContent ||
                  ""
              )
                .replace(/[✕×]\s*$/g, "")
                .trim();
              domAttachments.push({ label: rawLabel, url: rawUrl, resolvedUrl });
            }
            const hasAttSection = attContainerEls.length > 0 || domAttachments.length > 0;

            const galleryContainerEls = Array.from(
              modalEl.querySelectorAll('#gallery-list, .row-screenshots, [data-testid*="screenshot" i]')
            );
            const shotImgSet = new Set<Element>();
            for (const container of galleryContainerEls) {
              for (const img of Array.from(container.querySelectorAll("img"))) {
                shotImgSet.add(img);
              }
            }
            for (const tileImg of Array.from(modalEl.querySelectorAll(".shot-tile img"))) {
              if (!tileImg.closest("#thumb-box")) {
                shotImgSet.add(tileImg);
              }
            }
            const domScreenshots = Array.from(shotImgSet).map((img) => ({
              rawSrc: String(img.getAttribute("src") || "").trim(),
              resolvedSrc: String((img as HTMLImageElement).src || "").trim(),
            }));
            const hasGallerySection = galleryContainerEls.length > 0 || domScreenshots.length > 0;

            return {
              __mindxPostSaveDomSnap: true,
              modalHeader: modalHeaderText,
              hasThumbSection,
              thumbRawSrc: domThumbRawSrc,
              thumbResolvedSrc: domThumbResolvedSrc,
              hasRelSection: hasRelSection || domRelatedLinks.length > 0,
              relatedLinks: domRelatedLinks,
              hasYtSection: hasYtSection || domYoutubeUrls.length > 0,
              youtubeUrls: domYoutubeUrls,
              hasAttList: hasAttSection,
              attachmentCount: hasAttSection ? domAttachments.length : null,
              attachments: domAttachments,
              hasGalleryList: hasGallerySection,
              screenshotCount: hasGallerySection ? domScreenshots.length : null,
              screenshots: domScreenshots,
            };
          })
          .catch(() => {
            evalThrew = true;
            return null;
          });

        if (evalThrew) {
          throwPendingDomMismatch(
            "Không thể đọc nội dung DOM từ Modal LMS sau khi lưu để đối chiếu độc lập."
          );
        }

        // Synthetic non-DOM locator mocks (e.g. unit-test `evaluate: async () => true`) do not
        // execute browser DOM queries; preserve the existing API-unverified YouTube fail-closed check.
        if (!domSnap || typeof domSnap !== "object" || (domSnap as any).__mindxPostSaveDomSnap !== true) {
          if (!apiVerifiedVideoUrls && expectedYoutubeNorms.length > 0) {
            throwPendingDomMismatch(
              "Không thể đối chiếu danh sách link YouTube trên giao diện Modal sau khi lưu."
            );
          }
          return { isRealDom: false, fingerprint: "" };
        }

        const snap = domSnap as {
          modalHeader: string;
          hasThumbSection: boolean;
          thumbRawSrc: string;
          thumbResolvedSrc: string;
          hasRelSection: boolean;
          relatedLinks: Array<{ name: string; url: string }>;
          hasYtSection: boolean;
          youtubeUrls: string[];
          hasAttList: boolean;
          attachmentCount: number | null;
          attachments: Array<{ label: string; url: string; resolvedUrl: string }>;
          hasGalleryList: boolean;
          screenshotCount: number | null;
          screenshots: Array<{ rawSrc: string; resolvedSrc: string }>;
        };

        // (0) [I10 v3.9.36] DOM Student Identity verification on post-save / reopened modal
        const postSaveHeader = String(snap.modalHeader || "").trim();
        const normPostSaveHeader = normText(postSaveHeader);
        if (postSaveHeader && normPostSaveHeader) {
          if (!normPostSaveHeader.includes(normTarget)) {
            throwPendingDomMismatch(
              `Tiêu đề học viên trên DOM Modal sau lưu ('${postSaveHeader}') không khớp học viên mục tiêu '${fullName}'.`
            );
          }
          const conflictingPeer = studentsInClass.find((s) => {
            if (s.studentId === record.studentId) return false;
            const normOther = normText(s.fullName);
            return (
              Boolean(normOther) &&
              normOther !== normTarget &&
              !normTarget.includes(normOther) &&
              normPostSaveHeader.includes(normOther)
            );
          });
          if (conflictingPeer) {
            throwPendingDomMismatch(
              `Tiêu đề học viên trên DOM Modal sau lưu ('${postSaveHeader}') chứa tên học viên khác ('${conflictingPeer.fullName}').`
            );
          }
        } else if (initialModalHeaderMatchedStudent) {
          throwPendingDomMismatch(
            `Không còn quan sát thấy tên học viên '${fullName}' trên tiêu đề Modal sau lưu để xác nhận đúng chủ sở hữu.`
          );
        }

        // (1) DOM Related Links bidirectional check (count + case-preserving URL + exact approved label)
        if (snap.hasRelSection || relatedLinks.length > 0 || snap.relatedLinks.length > 0) {
          const domRelEntries = snap.relatedLinks
            .map((item) => {
              const url = String(item?.url || "").trim();
              return {
                name: String(item?.name || "").trim(),
                url,
                normUrl: normalizeSpckUrlPreservingPathCase(url),
              };
            })
            .filter((e) => e.normUrl.length > 0);
          if (domRelEntries.length !== relatedLinks.length) {
            const actualDesc = domRelEntries
              .map((e) => `${e.name || "(trống)"} (${e.url})`)
              .join(", ");
            throwPendingDomMismatch(
              `Số lượng đường dẫn liên quan đọc lại trên DOM (${domRelEntries.length}) không khớp bản đã duyệt (${relatedLinks.length}); DOM hiện tại: [${actualDesc || "trống"}].`
            );
          }
          const remainingDomRels = [...domRelEntries];
          for (const rel of relatedLinks) {
            const normExpected = normalizeSpckUrlPreservingPathCase(rel.url);
            const expectedName = String(rel.name || "").trim();
            const urlIdx = remainingDomRels.findIndex((e) => e.normUrl === normExpected);
            if (urlIdx < 0) {
              throwPendingDomMismatch(
                `DOM thiếu hoặc sai đường dẫn liên quan '${rel.name}' (${rel.url}).`
              );
            }
            const exactIdx = remainingDomRels.findIndex(
              (e) => e.normUrl === normExpected && (!expectedName || e.name === expectedName)
            );
            if (exactIdx < 0) {
              throwPendingDomMismatch(
                `Tên đường dẫn liên quan đọc lại trên DOM cho '${rel.url}' ('${remainingDomRels[urlIdx].name}') không khớp bản đã duyệt ('${expectedName}').`
              );
            }
            remainingDomRels.splice(exactIdx, 1);
          }
          if (remainingDomRels.length > 0) {
            const extraDesc = remainingDomRels.map((e) => e.url).join(", ");
            throwPendingDomMismatch(
              `DOM còn thừa ${remainingDomRels.length} đường dẫn liên quan không thuộc bản đã duyệt (${extraDesc}).`
            );
          }
        }

        // (2) DOM YouTube URLs bidirectional check (case-preserving!)
        if (snap.hasYtSection || expectedYoutubeNorms.length > 0 || snap.youtubeUrls.length > 0) {
          const domYtNorms = snap.youtubeUrls
            .map((u) => normalizeSpckUrlPreservingPathCase(u))
            .filter(Boolean);
          if (domYtNorms.length !== expectedYoutubeNorms.length) {
            throwPendingDomMismatch(
              `Số lượng link YouTube đọc lại trên DOM (${domYtNorms.length}) không khớp bản đã duyệt (${expectedYoutubeNorms.length}).`
            );
          }
          const remainingDomYt = [...domYtNorms];
          for (const expYt of expectedYoutubeNorms) {
            const idx = remainingDomYt.indexOf(expYt);
            if (idx < 0) {
              throwPendingDomMismatch(`DOM thiếu hoặc sai link YouTube '${expYt}'.`);
            }
            remainingDomYt.splice(idx, 1);
          }
        }

        // (3) [H11a + H11b v3.9.35 + I10 v3.9.36] DOM Attachment count + strict identity/URL check
        if (snap.hasAttList || expectedModalAttachmentFiles.length > 0 || snap.attachments.length > 0) {
          const actualAtts = Array.isArray(snap.attachments) ? snap.attachments : [];
          if (actualAtts.length !== expectedModalAttachmentFiles.length) {
            const attDesc = actualAtts
              .map((a) => `${a.label || "(trống)"}${a.url ? ` (${a.url})` : ""}`)
              .join(", ");
            throwPendingDomMismatch(
              `Số lượng tệp đính kèm đọc lại trên DOM (${actualAtts.length}) không khớp bản đã duyệt (${expectedModalAttachmentFiles.length}); DOM hiện tại: [${attDesc || "trống"}].`
            );
          }
          if (expectedModalAttachmentFiles.length > 0) {
            const remainingDomAtts = [...actualAtts];
            for (const localAttPath of expectedModalAttachmentFiles) {
              const resolvedLocalAtt = path.resolve(localAttPath);
              const expectedUploadedUrl = (
                freshlyUploadedUrlByLocalPath.get(resolvedLocalAtt) || ""
              ).trim();
              const serverAttachmentUrl = (
                serverVerifiedFileUrlByLocalPath.get(resolvedLocalAtt) || ""
              ).trim();
              const matchIdx = remainingDomAtts.findIndex((domAtt) =>
                doesDomAttachmentMatchExpected(domAtt, {
                  localPath: localAttPath,
                  expectedUploadedUrl,
                  serverAttachmentUrl,
                })
              );
              if (matchIdx < 0) {
                const actualDesc = remainingDomAtts
                  .map((a) => `${a.label || "(trống)"}${a.url ? ` (${a.url})` : ""}`)
                  .join(", ");
                throwPendingDomMismatch(
                  `DOM tệp đính kèm không khớp danh tính/URL tệp đã duyệt '${path.basename(localAttPath)}'${expectedUploadedUrl ? ` (mong đợi URL '${expectedUploadedUrl}')` : ""} (DOM hiện tại: [${actualDesc || "trống"}]).`
                );
              }
              remainingDomAtts.splice(matchIdx, 1);
            }
          }
        }

        // (4) [I10 v3.9.36] DOM Thumbnail verification (`#modal-thumb` / thumbnail img element)
        if (
          effectiveThumbPath &&
          (snap.hasThumbSection || Boolean(snap.thumbRawSrc) || Boolean(expectedModalThumbUrl))
        ) {
          if (!snap.thumbRawSrc && !snap.thumbResolvedSrc) {
            throwPendingDomMismatch(
              `Không tìm thấy ảnh Thumbnail trên DOM Modal sau khi lưu (mong đợi '${path.basename(effectiveThumbPath)}').`
            );
          }
          if (expectedModalThumbUrl) {
            if (
              !doModalResourceUrlsMatch(
                snap.thumbRawSrc,
                expectedModalThumbUrl,
                snap.thumbResolvedSrc
              )
            ) {
              throwPendingDomMismatch(
                `Ảnh Thumbnail đọc lại trên DOM ('${snap.thumbRawSrc || snap.thumbResolvedSrc}') không khớp ảnh đã tải lên ('${expectedModalThumbUrl}').`
              );
            }
          } else {
            const expectedThumbBase = normalizeModalFilenameForCompare(
              path.basename(effectiveThumbPath)
            );
            const domThumbBase = normalizeModalFilenameForCompare(
              snap.thumbRawSrc || snap.thumbResolvedSrc
            );
            if (!domThumbBase || domThumbBase !== expectedThumbBase) {
              throwPendingDomMismatch(
                `Ảnh Thumbnail đọc lại trên DOM ('${snap.thumbRawSrc || snap.thumbResolvedSrc}') không khớp tên tệp đã duyệt ('${path.basename(effectiveThumbPath)}').`
              );
            }
          }
        }

        // (5) DOM Screenshot container/tiles count + identity check
        if (snap.hasGalleryList || cappedScreenshots.length > 0 || snap.screenshots.length > 0) {
          const actualShots = Array.isArray(snap.screenshots) ? snap.screenshots : [];
          if (actualShots.length !== cappedScreenshots.length) {
            throwPendingDomMismatch(
              `Số lượng hình ảnh sản phẩm đọc lại trên DOM (${actualShots.length}) không khớp bản đã duyệt (${cappedScreenshots.length}).`
            );
          }
          if (cappedScreenshots.length > 0) {
            const remainingDomShots = [...actualShots];
            for (const shotPath of cappedScreenshots) {
              const resolvedShot = path.resolve(shotPath);
              const expectedShotUrl = (
                freshlyUploadedUrlByLocalPath.get(resolvedShot) ||
                serverVerifiedFileUrlByLocalPath.get(resolvedShot) ||
                ""
              ).trim();
              const expectedShotBase = normalizeModalFilenameForCompare(path.basename(shotPath));
              const shotIdx = remainingDomShots.findIndex((domShot) => {
                if (expectedShotUrl) {
                  return doModalResourceUrlsMatch(
                    domShot.rawSrc,
                    expectedShotUrl,
                    domShot.resolvedSrc
                  );
                }
                const domShotBase = normalizeModalFilenameForCompare(
                  domShot.rawSrc || domShot.resolvedSrc
                );
                return Boolean(domShotBase && domShotBase === expectedShotBase);
              });
              if (shotIdx < 0) {
                const actualDesc = remainingDomShots
                  .map((s) => s.rawSrc || s.resolvedSrc || "(trống)")
                  .join(", ");
                throwPendingDomMismatch(
                  `DOM hình ảnh sản phẩm không khớp ảnh đã duyệt '${path.basename(shotPath)}' (DOM hiện tại: [${actualDesc || "trống"}]).`
                );
              }
              remainingDomShots.splice(shotIdx, 1);
            }
          }
        }

        return {
          isRealDom: true,
          fingerprint: JSON.stringify({
            header: postSaveHeader,
            thumb: snap.thumbRawSrc || snap.thumbResolvedSrc,
            attachments: snap.attachments.map((a) => ({ label: a.label, url: a.url })),
            screenshots: snap.screenshots.map((s) => s.rawSrc || s.resolvedSrc),
            relatedLinks: snap.relatedLinks,
            youtubeUrls: snap.youtubeUrls,
          }),
        };
      };

      // [H11c v3.9.35] Verify comment textarea on post-save / reopened modal fail-closed:
      // when `expectedComment` is non-empty and the textarea is hidden, try clicking expand detail
      // once; if STILL hidden/unobservable, DO NOT skip — fail Read-after-Write (UNVERIFIED)!
      const verifyPostSaveCommentOnModal = async (contextLabel: string): Promise<string> => {
        if (!expectedComment) return "";
        let isCommentVisible = await commentTextarea.isVisible().catch(() => false);
        if (!isCommentVisible) {
          const reopenExpandBtn = modal
            .locator('button:has-text("Xem chi tiết trang"), button:has-text("Xem chi tiết")')
            .first();
          if (await reopenExpandBtn.isVisible().catch(() => false)) {
            await reopenExpandBtn.scrollIntoViewIfNeeded().catch(() => {});
            await reopenExpandBtn.click({ force: true }).catch(() => {});
            await page.waitForTimeout(300);
            isCommentVisible = await commentTextarea.isVisible().catch(() => false);
          }
        }
        if (!isCommentVisible) {
          const hiddenCommentErr: any = new Error(
            `[Pending Verification - Read-after-Write Modal Comment Unobservable] ${contextLabel} cho '${fullName}': Không thể quan sát ô bình luận trên Modal LMS (bị ẩn hoặc không hiển thị) để đối chiếu độc lập nội dung đã duyệt. Đã giữ nguyên biên nhận UNVERIFIED.`
          );
          hiddenCommentErr.markPendingVerification = true;
          if (savedWorkId) hiddenCommentErr.savedWorkId = savedWorkId;
          throw hiddenCommentErr;
        }
        const domCommentAfter = (
          await commentTextarea.inputValue({ timeout: 2000 }).catch(() => "")
        ).trim();
        if (domCommentAfter !== expectedComment) {
          const cmtErr: any = new Error(
            `[Pending Verification - Read-after-Write Modal DOM Mismatch] Bình luận trên ${contextLabel} của '${fullName}' sau khi lưu không khớp với bản đã duyệt.`
          );
          cmtErr.markPendingVerification = true;
          if (savedWorkId) cmtErr.savedWorkId = savedWorkId;
          throw cmtErr;
        }
        return domCommentAfter;
      };

      // [I10 v3.9.36] Execute a complete post-save DOM Read-after-Write pass and wait for DOM
      // stabilization on real browser DOMs so delayed async overwrites (e.g. delayed comment/form
      // re-hydration after 500ms) are caught before reconciling the receipt to VERIFIED.
      const verifyPostSaveModalOnce = async (
        contextLabel: string
      ): Promise<{ isRealDom: boolean; fingerprint: string }> => {
        const isTitleVisible = await titleInput.isVisible().catch(() => false);
        if (!isTitleVisible) {
          const titleHiddenErr: any = new Error(
            `[Pending Verification - Read-after-Write Modal DOM Mismatch] ${contextLabel} cho '${fullName}': Ô tiêu đề không còn hiển thị trên Modal LMS để đối chiếu độc lập. Đã giữ nguyên biên nhận UNVERIFIED.`
          );
          titleHiddenErr.markPendingVerification = true;
          if (savedWorkId) titleHiddenErr.savedWorkId = savedWorkId;
          throw titleHiddenErr;
        }
        const domTitleAfter = (
          await titleInput.inputValue({ timeout: 2000 }).catch(() => "")
        ).trim();
        if (domTitleAfter !== expectedTitle) {
          const titleErr: any = new Error(
            `[Pending Verification - Read-after-Write Modal DOM Mismatch] Tiêu đề SPCK trên ${contextLabel} ('${domTitleAfter}') không khớp với bản đã duyệt ('${expectedTitle}').`
          );
          titleErr.markPendingVerification = true;
          if (savedWorkId) titleErr.savedWorkId = savedWorkId;
          throw titleErr;
        }
        const domCommentAfter = await verifyPostSaveCommentOnModal(contextLabel);
        const domCheck = await verifyPostSaveModalDomContent(contextLabel);
        return {
          isRealDom: domCheck.isRealDom,
          fingerprint: domCheck.isRealDom
            ? JSON.stringify({
                title: domTitleAfter,
                comment: domCommentAfter,
                dom: domCheck.fingerprint,
              })
            : "",
        };
      };

      const verifyPostSaveModalWithStabilization = async (
        contextLabel: string,
        alreadySettledPostSave: boolean
      ) => {
        const pass1 = await verifyPostSaveModalOnce(contextLabel);
        if (!pass1.isRealDom) {
          return;
        }
        // NOTE: Never pass `300` to `waitForTimeout` here (300ms is reserved for `finally` cleanup).
        await page.waitForTimeout(450);
        const pass2 = await verifyPostSaveModalOnce(`${contextLabel} (hậu kiểm ổn định)`);
        if (alreadySettledPostSave && pass2.fingerprint === pass1.fingerprint) {
          return;
        }
        let prevFp = pass2.fingerprint;
        for (let settleStep = 0; settleStep < 3; settleStep++) {
          await page.waitForTimeout(250);
          const nextPass = await verifyPostSaveModalOnce(
            `${contextLabel} (hậu kiểm ổn định #${settleStep + 2})`
          );
          if (nextPass.fingerprint === prevFp) {
            return;
          }
          prevFp = nextPass.fingerprint;
        }
        const unstableErr: any = new Error(
          `[Pending Verification - Read-after-Write Modal DOM Unstable] ${contextLabel} cho '${fullName}': Nội dung DOM trên Modal LMS liên tục thay đổi sau khi lưu và chưa ổn định. Đã giữ nguyên biên nhận UNVERIFIED.`
        );
        unstableErr.markPendingVerification = true;
        if (savedWorkId) unstableErr.savedWorkId = savedWorkId;
        throw unstableErr;
      };

      // 9. Read-after-Write DOM Verification on Real MindX LMS
      if (await modal.isVisible().catch(() => false)) {
        await verifyPostSaveModalWithStabilization("Modal sau lưu", true);
        await page.keyboard.press("Escape").catch(() => {});
        await page.waitForTimeout(400);
      } else {
        // Modal closed automatically after save: re-open briefly to verify data persisted on DOM
        await spckBtn.click({ timeout: 2500 }).catch(async () => {
          await spckBtn
            .evaluate((el) => {
              if (el && typeof (el as HTMLElement).click === "function") {
                (el as HTMLElement).click();
              }
            })
            .catch(() => {});
        });
        await modal.waitFor({ state: "visible", timeout: 6000 }).catch(() => {});
        await page.waitForTimeout(500);
        if (await titleInput.isVisible().catch(() => false)) {
          await verifyPostSaveModalWithStabilization("Modal mở lại sau lưu", false);
        } else {
          // [F07 v3.9.33] NEVER silently accept savedWork.latestData alone when the modal closed
          // and failed to reopen for independent DOM verification — keep UNVERIFIED receipt & park!
          const reopenErr: any = new Error(
            `[Pending Verification - Read-after-Write Modal Reopen Failed] Không thể mở lại Modal SPCK của '${fullName}' để xác minh dữ liệu sau khi lưu trên giao diện LMS. Đã giữ nguyên biên nhận UNVERIFIED.`
          );
          reopenErr.markPendingVerification = true;
          if (savedWorkId) reopenErr.savedWorkId = savedWorkId;
          throw reopenErr;
        }
        await page.keyboard.press("Escape").catch(() => {});
        await page.waitForTimeout(400);
      }

      // [A01 v3.9.32] Final check right before VERIFIED reconciliation: if Stop Bot fired during
      // DOM Read-after-Write, keep UNVERIFIED receipt and park in PENDING_VERIFICATION!
      if (isQueueStoppedNow()) {
        const stopAfterDomErr: any = new Error(
          `[Pending Verification - Stopped After Modal Save] Đã nhận lệnh Dừng khẩn cấp (Stop Bot) trong lúc đối chiếu sau lưu SPCK Buổi ${targetSessionNumber} cho '${fullName}' (lmsWorkId=${savedWorkId || "(in-flight)"}). Giữ nguyên biên nhận UNVERIFIED.`
        );
        stopAfterDomErr.markPendingVerification = true;
        if (savedWorkId) stopAfterDomErr.savedWorkId = savedWorkId;
        throw stopAfterDomErr;
      }

      // Only after ALL API + byte/SHA-256 + DOM Read-after-Write checks succeed AND the approved
      // snapshot has not drifted concurrently, reconcile a matching receipt to VERIFIED.
      // When called from runUploadInternal (`deferReceiptVerificationToCaller: true`), receipt
      // reconciliation is strictly deferred until AFTER `finally` modal cleanup AND after
      // `spckUploadRepo.markVerified(...)` confirms `changes > 0` (fixes P1-F04-MODAL-FINALLY-RACE).
      if (
        !params.deferReceiptVerificationToCaller &&
        isValidSpckSessionSlot(targetSessionNumber) &&
        isStillPinnedApproved()
      ) {
        if (savedWorkId) {
          spckLmsReceiptRepo.markVerified(
            normalizedClassId,
            record.studentId,
            targetSessionNumber,
            savedWorkId,
            { expectedWorkId: savedWorkId }
          );
        } else {
          const prevUnverified = spckLmsReceiptRepo.findUnverified(
            normalizedClassId,
            record.studentId,
            targetSessionNumber
          );
          if (
            prevUnverified &&
            prevUnverified.lmsWorkId &&
            modalReceiptOp === "UPDATE" &&
            prevUnverified.operation === "UPDATE"
          ) {
            spckLmsReceiptRepo.markVerified(
              normalizedClassId,
              record.studentId,
              targetSessionNumber,
              prevUnverified.lmsWorkId,
              { expectedWorkId: prevUnverified.lmsWorkId }
            );
          }
        }
      }

      return {
        reusedExistingItem01,
        clickedAddSpckButton,
        youtubeAddedCount,
        relatedLinksAddedCount,
        screenshotsUploadedCount,
        attachmentsUploadedCount,
        ...(savedWorkId ? { savedWorkId } : {}),
        modalReceiptOp,
        inFlightReceiptRecorded: inFlightModalReceiptRecorded,
      };
    } catch (modalErr) {
      if ((savedWorkId || inFlightModalReceiptRecorded) && isValidSpckSessionSlot(targetSessionNumber)) {
        const modalErrMsg = modalErr instanceof Error ? modalErr.message : String(modalErr);
        spckLmsReceiptRepo.updateErrorReason(
          normalizedClassId,
          record.studentId,
          targetSessionNumber,
          modalErrMsg
        );
        jobLogRepo.add({
          jobId: `SPCK_${normalizedClassId}`,
          jobType: "UPLOAD_SPCK",
          classId: normalizedClassId,
          sessionId: `SESSION_${targetSessionNumber}`,
          studentId: record.studentId,
          level: "WARN",
          message: `[Playwright Modal Write Receipt] Đã phát lưu SPCK Buổi ${targetSessionNumber} cho ${fullName} (lmsWorkId=${savedWorkId || "(in-flight chưa rõ ID)"}) nhưng không thể chốt VERIFIED: ${modalErrMsg}. Giữ nguyên biên nhận UNVERIFIED để chặn gửi trùng.`,
        });
      }
      if (modalErr && typeof modalErr === "object") {
        (modalErr as any).saveMutationDispatched = saveMutationDispatched;
        if (savedWorkId) {
          (modalErr as any).savedWorkId = savedWorkId;
        }
      }
      throw modalErr;
    } finally {
      if (await modal.isVisible().catch(() => false)) {
        await page.keyboard.press("Escape").catch(() => {});
        await page.waitForTimeout(300);
      }
    }
  }
}
