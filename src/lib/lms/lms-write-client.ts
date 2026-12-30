/**
 * MINDX AUTOMATION BOT - PURE-NODE LMS WRITE API OVERWRITE ENGINE (v3.8.9 — Phase 2A)
 *
 * Replaces fragile Playwright drawer/dropzone/modal DOM automation with direct
 * MindX Resource Upload (`POST https://resources.mindx.edu.vn/api/v1/resources`) +
 * MindX LMS GraphQL mutations (`CreateStudentWork`, `UpdateStudentWork`,
 * `DeleteStudentWork`, `UpdateSlotComment`, `CreateStudentLetters`, `UpdateStudentLetters`)
 * enforced with:
 * 1. SHA-256 -> Remote URL SQLite deduplication cache (`lmsResourceCacheRepo`).
 * 2. Exact Session 12/13/14 overwrite semantics (update Item 01 in place, prune duplicate Item 02+).
 * 3. Path Allowlist, pre-write CAS hash checks, and mandatory Read-after-Write GraphQL verification.
 * 4. Two-layer safety kill-switch (`MINDX_LMS_API_WRITE=false` + Playwright fallback on transport failures).
 */

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import AdmZip from "adm-zip";
import { getDynamicLmsApiWriteEnvValue } from "../config";
import {
  ConfigFileCorruptError,
  detectUnverifiedSyllabusPayloadLeak,
  getClassSyllabusOverrides,
  getCoursesSyllabus,
  isSyllabusContentPendingVerification,
  resolveCourseSyllabusForClass,
} from "../db/json-config";
import { resolveSession14ClassSummaryUploadScope } from "../spck/session14-summary-scope";
import { escapeHtmlText, parseJsonArraySafe } from "../spck/spck-ui-helpers";
import {
  decodeHtmlEntitiesSinglePass,
  normalizeLmsCommentHtmlForCompare,
  normalizePlainTextForEval,
  normalizeRawPlainTextForEval,
  stripHtmlTagsToPlainText,
} from "./html-text-normalizer";
export {
  decodeHtmlEntitiesSinglePass,
  normalizeLmsCommentHtmlForCompare,
  normalizePlainTextForEval,
  normalizeRawPlainTextForEval,
  stripHtmlTagsToPlainText,
};
import {
  COMPETENCY_AREA_SPECS,
  LEGO_COMPETENCY_AREA_SPECS,
  clampCompetencyRating,
  getCompetencyKeysForClassPure,
  isLegoRoboticsClassCodePure,
  matchesCompetencyAreaIdPure,
  parseCompetencyScoresForClassPure,
  parseCompetencyScoresPure,
  type CompetencyScores,
} from "../checkpoint/competency-specs";
import {
  DEFAULT_CHECKPOINT_AREA_ID,
  DEFAULT_CHECKPOINT_THEORY_QUESTIONS,
  computeTheoryScoreFromQuestionResults,
  formatCheckpointScoreDisplay,
  hasMatchingCheckpointLmsCompetency,
  isCheckpointScoreEquivalentToLiveLms,
  mapTheoryScoreToQuestionResults,
  normalizeCheckpointAutoScaleTo5,
  parseCheckpointDataJson,
  resolveCheckpointStageForSession,
  sanitizeTheoryQuestionResults,
  type CheckpointScoreConflictDetail,
  type ConfirmOverwriteCheckpointSnapshot,
} from "../checkpoint/checkpoint-competency";
import {
  assertClassHasSpckSession,
  buildEnrichedSession14EvalList,
  calculateSha256,
  computeSafeFileByteDigest,
  computeSession14EvalHash,
  computeSpckContentHash,
  extractCheckpointCoreSnapshotHash,
  formatRoboticsAwardRankingHtmlForLms,
  getDb,
  getSession14DemoLimitsForClass,
  isLegoRoboticsClassCode,
  isRoboticsClassCode,
  isValidSpckSessionSlot,
  jobLogRepo,
  lmsResourceCacheRepo,
  normalizeSpckFolderKey,
  parseSession14CompetencyScores,
  parseSession14DemoScores,
  resolveRoboticsAwardRankGrade,
  SESSION14_COMPETENCY_KEYS,
  session14ClassSummaryRepo,
  session14EvalRepo,
  sessionFeedbackRepo,
  spckLmsReceiptRepo,
  spckSessionRepo,
  spckUploadRepo,
  stripSpckSessionSuffix,
  studentRepo,
  syncVerifiedCheckpointToReportCardSnapshot,
  validateSpckTitleLength,
  verifyCheckpointSnapshotHash,
  verifyContentIntegrity,
  verifySession14EvalIntegrity,
  verifySpckContentIntegrity,
  verifySpckSessionIntegrity,
  type SessionFeedbackRecord,
  type SpckSession14CompetencyScores,
  type SpckSession14DemoScores,
  type SpckSessionSlotNumber,
  type SpckUploadRecord,
} from "../db/sqlite";
import { parseMediaBuffer } from "../file-parsers/media-reader";
import { getEffectiveClassSession14Summary } from "../local-files/spck-demo-score-reader";
import { normalizeImagesToLms16x9 } from "../local-files/spck-image-normalizer";
import {
  ALLOWED_IMAGE_EXTENSIONS,
  LMS_SAFE_ARCHIVE_UPLOAD_MAX_BYTES,
  MAX_SPCK_ATTACHMENTS,
  MAX_SPCK_RELATED_LINKS,
  MAX_SPCK_SCREENSHOTS,
  MAX_SPCK_TITLE_LENGTH,
  MAX_SPCK_YOUTUBE_URLS,
  buildTrimmedLmsZipForOversizedArchive,
  validateSpckAttachmentFile,
  validateSpckRelatedUrl,
  validateSpckYoutubeUrl,
  type SpckRelatedLink,
} from "../local-files/spck-scanner";
import { assertPathAllowed } from "../security/path-allowlist";
import { redactSecrets } from "../security/secret-redactor";
import { ensureQueueNotStopped } from "../teaching/teaching-http-client";
import { normalizeVietnameseName } from "../utils/vietnamese-match";
import { resolveKnownLmsClassId } from "./lms-class-id-store";
import {
  LMS_CREATE_STUDENT_LETTERS_MUTATION,
  LMS_CREATE_STUDENT_WORK_MUTATION,
  LMS_DELETE_STUDENT_WORK_MUTATION,
  LMS_EMAIL_TEMPLATES_QUERY,
  LMS_FIND_ALL_STUDENT_WORKS_FULL_QUERY,
  LMS_FIND_ONE_STUDENT_LETTER_QUERY,
  LMS_GET_CLASSES_MINIMAL_QUERY,
  LMS_GET_CLASS_BY_ID_QUERY,
  LMS_GET_CLASS_BY_ID_SAFE_QUERY,
  LMS_GET_CLASS_WRITE_CONTEXT_QUERY,
  LMS_GET_CLASS_WRITE_CONTEXT_SAFE_QUERY,
  LMS_UPDATE_SLOT_COMMENT_MUTATION,
  LMS_UPDATE_STUDENT_LETTERS_MUTATION,
  LMS_UPDATE_STUDENT_WORK_MUTATION,
} from "./lms-graphql-queries";
import {
  assertMatchingLmsClassPayload,
  isAdminSpckExemptClass,
} from "../admin-center/admin-lms-scanner";
import {
  DEFAULT_MINDX_LMS_API_URL,
  LMS_STUDENT_WORKS_HARD_CAP,
  hasAnyNonNullLeafData,
  hasCommittedMutationPayload,
  hasNestedMutationExecutionError,
  hasPostWriteAmbiguitySignal,
  isDefinitePreExecAuthRejection,
  isGraphqlMutationQuery,
  isLmsAuthFailureError,
  isLmsTransientAuthError,
  isQueueStoppedError,
  lmsHttpClient,
  mindxNodeHttpRequest,
} from "./lms-http-client";
import type {
  SpckBatchUploadResult,
  SpckStudentUploadSummary,
} from "../playwright/spck-uploader";
import type {
  Session14EvalStudentUploadResult,
  UploadSession14EvalSummary,
} from "../playwright/session14-eval-uploader";
import type {
  SaveCommentItemResult,
  SaveCommentsBatchResult,
} from "../playwright/save-comments";

export const DEFAULT_MINDX_RESOURCE_UPLOAD_URL =
  "https://resources.mindx.edu.vn/api/v1/resources";

export const DEFAULT_MINDX_GENERAL_CONTENT_AREA_ID = "67b54307f79c7bc326e017ff";

const CODING_FORCE_ZIP_ATTACHMENT_EXTS = new Set([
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

const ROBOTICS_FORCE_ZIP_ATTACHMENT_EXTS = new Set([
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
  ".code-workspace",
]);

const MIME_BY_EXT: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".bmp": "image/bmp",
  ".pdf": "application/pdf",
  ".zip": "application/zip",
  ".py": "text/x-python",
  ".ipynb": "application/json",
  ".sb3": "application/octet-stream",
  ".yyz": "application/octet-stream",
  ".iqblocks": "application/octet-stream",
  ".goblocks": "application/octet-stream",
  ".vexblocks": "application/octet-stream",
  ".v5blocks": "application/octet-stream",
  ".v5python": "text/x-python",
  ".ino": "text/plain",
  ".c": "text/plain",
  ".cpp": "text/plain",
  ".h": "text/plain",
  ".hpp": "text/plain",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".ppt": "application/vnd.ms-powerpoint",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".doc": "application/msword",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".csv": "text/csv",
};

/**
 * Error indicating a non-recoverable validation, allowlist, CAS drift, max-cap,
 * or Read-after-Write verification failure that MUST NOT silently fall back to Playwright.
 */
export class LmsWriteStrictError extends Error {
  public readonly isStrictWriteError = true;
  public readonly isHardCapTruncation: boolean;
  public readonly errorCode?: string;
  public readonly checkpointScoreConflict?: CheckpointScoreConflictDetail;
  constructor(
    message: string,
    opts?: {
      isHardCapTruncation?: boolean;
      errorCode?: string;
      checkpointScoreConflict?: CheckpointScoreConflictDetail;
    }
  ) {
    super(message);
    this.name = "LmsWriteStrictError";
    this.isHardCapTruncation = Boolean(opts?.isHardCapTruncation);
    this.errorCode = opts?.errorCode;
    this.checkpointScoreConflict = opts?.checkpointScoreConflict;
  }
}

export function isRecoverableLmsApiWriteError(err: unknown): boolean {
  if (!err) return true;
  if (
    isQueueStoppedError(err) ||
    isLmsAuthFailureError(err) ||
    isLmsTransientAuthError(err)
  ) {
    return false;
  }
  if (err instanceof LmsWriteStrictError || (err as any)?.isStrictWriteError === true) {
    return false;
  }
  if (
    (typeof ConfigFileCorruptError === "function" && err instanceof ConfigFileCorruptError) ||
    (err as any)?.name === "ConfigFileCorruptError"
  ) {
    return false;
  }
  const msg = err instanceof Error ? err.message : String(err);
  if (
    /\[(Read-after-Write|Integrity Guard|Identity Guard|Path Allowlist|CAS|Score Cap|LMS Class Mismatch)\]/i.test(
      msg
    ) ||
    /ALLOWLIST|vượt quá trần tối đa|vượt giới hạn LMS|đã bị chỉnh sửa|không thuộc danh sách/i.test(
      msg
    )
  ) {
    return false;
  }
  return true;
}

/**
 * Checks whether pure-Node LMS Write API is active.
 * Always honors explicit `MINDX_LMS_API_WRITE` (`true`/`false`), disables during
 * legacy Playwright customPage/skipNavigation DOM tests unless `preferApiWrite=true`,
 * and auto-disables in offline test runs unless explicitly enabled.
 */
export function isLmsApiWriteEnabled(options?: {
  forcePlaywright?: boolean;
  customPage?: unknown;
  skipNavigation?: boolean;
  preferApiWrite?: boolean;
}): boolean {
  if (options?.forcePlaywright) return false;
  if ((options?.customPage || options?.skipNavigation) && !options?.preferApiWrite) {
    return false;
  }

  const raw = getDynamicLmsApiWriteEnvValue();
  if (raw !== undefined && String(raw).trim() !== "") {
    const trimmed = String(raw).trim().toLowerCase();
    if (/^(?:false|0|off|no)$/.test(trimmed)) return false;
    if (/^(?:true|1|on|yes)$/.test(trimmed)) return true;
  }

  if (options?.preferApiWrite) {
    return true;
  }

  if (
    process.env.NODE_ENV === "test" ||
    Boolean(process.env.MINDX_DB_PATH?.trim()) ||
    Boolean(process.env.MINDX_DATA_DIR?.trim()) ||
    Boolean(process.env.MINDX_ROLE_STATE_DIR?.trim())
  ) {
    return false;
  }
  return true;
}

function resolveResourceEndpoint(explicitEndpoint?: string): string {
  return (
    explicitEndpoint?.trim() ||
    process.env.MINDX_LMS_RESOURCE_UPLOAD_URL?.trim() ||
    DEFAULT_MINDX_RESOURCE_UPLOAD_URL
  );
}

function resolveGraphqlEndpoint(explicitEndpoint?: string): string {
  return (
    explicitEndpoint?.trim() ||
    process.env.MINDX_LMS_API_URL?.trim() ||
    DEFAULT_MINDX_LMS_API_URL
  );
}

function sanitizeMultipartFilename(rawName: string): string {
  return String(rawName || "file.bin")
    .replace(/["\r\n\\/]/g, "_")
    .trim() || "file.bin";
}

function buildMultipartFormBody(params: {
  fieldName: string;
  fileName: string;
  mimeType: string;
  fileBytes: Buffer;
}): { boundary: string; body: Buffer } {
  const boundary = `----MindXBotBoundary${crypto.randomBytes(12).toString("hex")}`;
  const headerPart = Buffer.from(
    `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="${params.fieldName}"; filename="${sanitizeMultipartFilename(
        params.fileName
      )}"\r\n` +
      `Content-Type: ${params.mimeType}\r\n\r\n`,
    "utf8"
  );
  const footerPart = Buffer.from(`\r\n--${boundary}--\r\n`, "utf8");
  return {
    boundary,
    body: Buffer.concat([headerPart, params.fileBytes, footerPart]),
  };
}

/**
 * Uploads a local allowlisted file to `https://resources.mindx.edu.vn/api/v1/resources`
 * via pure-Node `multipart/form-data` (`field="files"`), backed by SQLite SHA-256 URL cache.
 */
export async function uploadFileToMindxResources(
  localFilePath: string,
  options?: {
    uploadEndpoint?: string;
    authTokenOverride?: string;
    bypassCache?: boolean;
    timeoutMs?: number;
  }
): Promise<{ url: string; sha256: string; fileSize: number; fromCache: boolean }> {
  ensureQueueNotStopped();
  const safePath = assertPathAllowed(localFilePath);
  if (!fs.existsSync(safePath)) {
    throw new LmsWriteStrictError(
      `[Path Allowlist] Không tìm thấy tệp trên ổ cứng để tải lên LMS: '${safePath}'`
    );
  }

  const fileBytes = fs.readFileSync(safePath);
  const sha256 = crypto.createHash("sha256").update(fileBytes).digest("hex");
  const fileSize = fileBytes.byteLength;
  const ext = path.extname(safePath).toLowerCase();
  const endpoint = resolveResourceEndpoint(options?.uploadEndpoint);
  const endpointOrigin = new URL(endpoint).origin;

  if (!options?.bypassCache) {
    const cachedUrl = lmsResourceCacheRepo.get(
      sha256,
      fileSize,
      ext,
      `${endpointOrigin}/`
    );
    if (cachedUrl) {
      return { url: cachedUrl, sha256, fileSize, fromCache: true };
    }
  }

  const mimeType = MIME_BY_EXT[ext] || "application/octet-stream";
  const { boundary, body } = buildMultipartFormBody({
    fieldName: "files",
    fileName: path.basename(safePath),
    mimeType,
    fileBytes,
  });

  const executeUpload = async (token: string) =>
    await mindxNodeHttpRequest({
      url: endpoint,
      method: "POST",
      headers: {
        "Content-Type": `multipart/form-data; boundary=${boundary}`,
        "Content-Length": String(body.byteLength),
        Accept: "application/json",
        authorization: token,
        Origin: "https://lms.mindx.edu.vn",
        Referer: "https://lms.mindx.edu.vn/",
      },
      body,
      timeoutMs: options?.timeoutMs ?? 60000,
    });

  let token = options?.authTokenOverride?.trim() || "";
  if (!token) {
    token = (await lmsHttpClient.getValidTokenRecord("TEACHER")).idToken;
  }

  let resp = await executeUpload(token);
  if ((resp.status === 401 || resp.status === 403) && !options?.authTokenOverride) {
    const refreshed = await lmsHttpClient.getValidTokenRecord("TEACHER", {
      forceRefresh: true,
    });
    token = refreshed.idToken;
    resp = await executeUpload(token);
  }

  if (resp.status === 413) {
    const sizeMb = (fileSize / (1024 * 1024)).toFixed(1);
    throw new LmsWriteStrictError(
      redactSecrets(
        `[LMS Payload Too Large] Tệp '${path.basename(safePath)}' (${sizeMb} MB) vượt giới hạn tải lên của MindX LMS (HTTP 413). Hãy nén nhẹ hơn dưới 20 MB hoặc bấm Đồng bộ lại để Bot tự tạo gói rút gọn cho LMS.`,
        [token]
      )
    );
  }

  if (resp.status < 200 || resp.status >= 300) {
    throw new Error(
      redactSecrets(
        `Tải tệp '${path.basename(safePath)}' lên MindX Resources thất bại với HTTP ${resp.status}.`,
        [token]
      )
    );
  }

  let parsed: any = null;
  try {
    parsed = JSON.parse(resp.body.toString("utf8"));
  } catch {
    parsed = null;
  }

  const firstArrayItem = Array.isArray(parsed) ? parsed[0] : Array.isArray(parsed?.data) ? parsed.data[0] : null;
  const rawLink = String(
    parsed?.link ||
      parsed?.url ||
      parsed?.fileUrl ||
      parsed?.data?.link ||
      parsed?.data?.url ||
      firstArrayItem?.link ||
      firstArrayItem?.url ||
      ""
  ).trim();

  if (!rawLink) {
    throw new Error(
      `API Resources MindX không trả về link tệp hợp lệ cho '${path.basename(safePath)}'.`
    );
  }

  const finalUrl = /^https?:\/\//i.test(rawLink)
    ? rawLink
    : `${endpointOrigin}${rawLink.startsWith("/") ? rawLink : `/${rawLink}`}`;

  lmsResourceCacheRepo.set(sha256, fileSize, ext, finalUrl);
  return { url: finalUrl, sha256, fileSize, fromCache: false };
}

function normalizeEndpointUrl(url: string): string {
  return String(url || "").trim().replace(/\/+$/, "").toLowerCase();
}

export async function runLmsWriteGql<T = any>(params: {
  query: string;
  variables?: Record<string, unknown>;
  operationName: string;
  graphqlEndpoint?: string;
  authTokenOverride?: string;
  timeoutMs?: number;
  beforeDispatch?: () => void;
  onBeforeTransportSend?: () => void;
}): Promise<T> {
  ensureQueueNotStopped();
  const customEndpoint = params.graphqlEndpoint?.trim() || process.env.MINDX_LMS_API_URL?.trim();
  const endpoint = resolveGraphqlEndpoint(customEndpoint);
  const isCustomNonDefaultEndpoint =
    Boolean(customEndpoint) &&
    normalizeEndpointUrl(endpoint) !== normalizeEndpointUrl(DEFAULT_MINDX_LMS_API_URL);

  if (!isCustomNonDefaultEndpoint && !params.authTokenOverride) {
    const res = await lmsHttpClient.gql<T>({
      role: "TEACHER",
      query: params.query,
      variables: params.variables,
      operationName: params.operationName,
      timeoutMs: params.timeoutMs,
      beforeDispatch: params.beforeDispatch,
      onBeforeTransportSend: params.onBeforeTransportSend,
    });
    if (Array.isArray(res.errors) && res.errors.length > 0) {
      const err: any = new Error(
        String(res.errors[0]?.message || `GraphQL ${params.operationName} error`)
      );
      err.httpStatus = res.status;
      err.hasData = hasAnyNonNullLeafData(res.data);
      err.isJsonGraphqlError = true;
      const parsedPayload =
        res.rawJson && typeof res.rawJson === "object"
          ? res.rawJson
          : { data: res.data, errors: res.errors };
      if (hasNestedMutationExecutionError(parsedPayload)) {
        err.hasNestedExecutionError = true;
      }
      if (hasPostWriteAmbiguitySignal(parsedPayload)) {
        err.hasPostWriteAmbiguity = true;
      }
      if (isDefinitePreExecAuthRejection(res.status, parsedPayload)) {
        err.preExecAuthRejected = true;
      }
      if (res.data !== undefined && res.data !== null) {
        err.partialData = res.data;
      }
      throw err;
    }
    if (res.status < 200 || res.status >= 300 || !res.data) {
      const err: any = new Error(
        `GraphQL ${params.operationName} trả về HTTP ${res.status} hoặc thiếu dữ liệu.`
      );
      err.httpStatus = res.status;
      err.hasData = hasAnyNonNullLeafData(res.data);
      if (res.data !== undefined && res.data !== null) {
        err.partialData = res.data;
      }
      const parsedPayload =
        res.rawJson && typeof res.rawJson === "object"
          ? res.rawJson
          : { data: res.data, errors: res.errors };
      if (hasNestedMutationExecutionError(parsedPayload)) {
        err.hasNestedExecutionError = true;
      }
      if (hasPostWriteAmbiguitySignal(parsedPayload)) {
        err.hasPostWriteAmbiguity = true;
      }
      if (isDefinitePreExecAuthRejection(res.status, parsedPayload)) {
        err.preExecAuthRejected = true;
      }
      throw err;
    }
    return res.data;
  }

  const executeDirectGql = async (tokenStr: string) => {
    if (params.beforeDispatch) {
      params.beforeDispatch();
    }
    return await mindxNodeHttpRequest({
      url: endpoint,
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        authorization: tokenStr,
        "Content-Language": "vi",
      },
      body: JSON.stringify({
        query: params.query,
        ...(params.variables !== undefined ? { variables: params.variables } : {}),
        operationName: params.operationName,
      }),
      timeoutMs: params.timeoutMs ?? 25000,
      beforeDispatch: params.beforeDispatch,
      onBeforeTransportSend: params.onBeforeTransportSend,
    });
  };

  let token =
    params.authTokenOverride?.trim() ||
    (await lmsHttpClient.getValidTokenRecord("TEACHER")).idToken;
  let resp = await executeDirectGql(token);
  let parsed: any = null;
  try {
    parsed = JSON.parse(resp.body.toString("utf8"));
  } catch {
    parsed = null;
  }
  const isDirectMutation = isGraphqlMutationQuery(params.query);
  const firstDirectWasPreExecAuth = isDefinitePreExecAuthRejection(resp.status, parsed);
  // [A04 v3.9.32 + F04 v3.9.33] For direct-endpoint mutations, ONLY retry token refresh on HTTP 401/403
  // when `isDefinitePreExecAuthRejection` proves the mutation did NOT execute on the server (requires
  // parsed JSON auth/permission rejection with no data/nested path/mixed non-auth errors; NEVER HTML!).
  if (
    (resp.status === 401 || resp.status === 403) &&
    !params.authTokenOverride &&
    (isDirectMutation ? firstDirectWasPreExecAuth : !hasCommittedMutationPayload(parsed))
  ) {
    try {
      token = (await lmsHttpClient.getValidTokenRecord("TEACHER", { forceRefresh: true })).idToken;
    } catch (refreshErr) {
      if (firstDirectWasPreExecAuth && refreshErr && typeof refreshErr === "object") {
        (refreshErr as any).preExecAuthRejected = true;
        (refreshErr as any).httpStatus = resp.status;
        (refreshErr as any).hasData = false;
      }
      throw refreshErr;
    }
    resp = await executeDirectGql(token);
    parsed = null;
    try {
      parsed = JSON.parse(resp.body.toString("utf8"));
    } catch {
      parsed = null;
    }
  }

  if (Array.isArray(parsed?.errors) && parsed.errors.length > 0) {
    const err: any = new Error(
      redactSecrets(
        String(parsed.errors[0]?.message || `GraphQL ${params.operationName} error`),
        [token]
      )
    );
    err.httpStatus = resp.status;
    err.hasData = hasAnyNonNullLeafData(parsed?.data);
    err.isJsonGraphqlError = true;
    if (hasNestedMutationExecutionError(parsed)) {
      err.hasNestedExecutionError = true;
    }
    if (hasPostWriteAmbiguitySignal(parsed)) {
      err.hasPostWriteAmbiguity = true;
    }
    if (isDefinitePreExecAuthRejection(resp.status, parsed)) {
      err.preExecAuthRejected = true;
    }
    if (parsed?.data !== undefined && parsed?.data !== null) {
      err.partialData = parsed.data;
    }
    throw err;
  }
  if (resp.status < 200 || resp.status >= 300 || !parsed?.data) {
    const err: any = new Error(
      redactSecrets(
        `GraphQL ${params.operationName} trả về HTTP ${resp.status}.`,
        [token]
      )
    );
    err.httpStatus = resp.status;
    err.hasData = hasAnyNonNullLeafData(parsed?.data);
    if (parsed?.data !== undefined && parsed?.data !== null) {
      err.partialData = parsed.data;
    }
    if (hasNestedMutationExecutionError(parsed)) {
      err.hasNestedExecutionError = true;
    }
    if (hasPostWriteAmbiguitySignal(parsed)) {
      err.hasPostWriteAmbiguity = true;
    }
    if (isDefinitePreExecAuthRejection(resp.status, parsed)) {
      err.preExecAuthRejected = true;
    }
    throw err;
  }
  return parsed.data as T;
}

export async function resolveTargetLmsClassId(params: {
  classId: string;
  lmsClassIdOverride?: string;
  graphqlEndpoint?: string;
  authTokenOverride?: string;
}): Promise<string> {
  if (params.lmsClassIdOverride?.trim()) {
    return params.lmsClassIdOverride.trim();
  }
  const known = resolveKnownLmsClassId(params.classId);
  if (known.lmsClassId) {
    return known.lmsClassId;
  }

  const normalized = params.classId.trim().toUpperCase();
  const searchCandidates = [
    normalized,
    normalized.replace(/^VT-(?:C4K-|ROB-|KIND-)?/i, ""),
  ].filter(Boolean);

  for (const term of searchCandidates) {
    const data = await runLmsWriteGql<any>({
      query: LMS_GET_CLASSES_MINIMAL_QUERY,
      variables: {
        payload: {
          filter_textSearch: term,
          pageIndex: 0,
          itemsPerPage: 20,
        },
      },
      operationName: "LmsGetClassesMinimal",
      graphqlEndpoint: params.graphqlEndpoint,
      authTokenOverride: params.authTokenOverride,
    });
    const list = Array.isArray(data?.classes?.data) ? data.classes.data : [];
    const exact = list.find(
      (c: any) => String(c?.name || "").trim().toUpperCase() === normalized
    );
    if (exact?.id) return String(exact.id);
    const suffixMatch = list.find((c: any) => {
      const cName = String(c?.name || "").trim().toUpperCase();
      return cName && normalized.endsWith(cName);
    });
    if (suffixMatch?.id) return String(suffixMatch.id);
  }

  throw new Error(
    `Không tìm thấy ID lớp MindX LMS cho '${params.classId}'. Vui lòng đồng bộ lớp từ LMS trước.`
  );
}

async function fetchClassWriteContext(params: {
  classId: string;
  lmsClassId: string;
  graphqlEndpoint?: string;
  authTokenOverride?: string;
}): Promise<any> {
  let classDoc: any = null;
  const queries: Array<{ query: string; operationName: string }> = [
    { query: LMS_GET_CLASS_WRITE_CONTEXT_QUERY, operationName: "GetClassWriteContext" },
    { query: LMS_GET_CLASS_WRITE_CONTEXT_SAFE_QUERY, operationName: "GetClassWriteContextSafe" },
    { query: LMS_GET_CLASS_BY_ID_QUERY, operationName: "GetClassById" },
    { query: LMS_GET_CLASS_BY_ID_SAFE_QUERY, operationName: "GetClassByIdSafe" },
  ];
  let lastErr: unknown = null;
  for (const q of queries) {
    try {
      const data = await runLmsWriteGql<any>({
        query: q.query,
        variables: { id: params.lmsClassId },
        operationName: q.operationName,
        graphqlEndpoint: params.graphqlEndpoint,
        authTokenOverride: params.authTokenOverride,
      });
      if (data?.classesById) {
        classDoc = data.classesById;
        break;
      }
    } catch (err) {
      if (
        isQueueStoppedError(err) ||
        isLmsAuthFailureError(err) ||
        isLmsTransientAuthError(err)
      ) {
        throw err;
      }
      lastErr = err;
    }
  }

  if (!classDoc) {
    if (lastErr instanceof Error) throw lastErr;
    throw new Error(
      `Không tải được dữ liệu lớp ${params.classId} (${params.lmsClassId}) từ MindX LMS API.`
    );
  }
  try {
    assertMatchingLmsClassPayload(classDoc, params.classId, params.lmsClassId);
  } catch (err) {
    if (err instanceof LmsWriteStrictError) throw err;
    throw new LmsWriteStrictError(err instanceof Error ? err.message : String(err));
  }
  return classDoc;
}

function parseExplicitLmsSlotIndex(slot: any): number | null {
  if (!slot || slot.index === undefined || slot.index === null) return null;
  if (typeof slot.index === "string" && slot.index.trim() === "") return null;
  const n = Number(slot.index);
  return Number.isInteger(n) && n >= 0 ? n : null;
}

function detectOneBasedLmsSlotIndex(slots: any[]): boolean {
  if (!Array.isArray(slots) || slots.length === 0) return false;
  const indices: number[] = [];
  for (const s of slots) {
    const idx = parseExplicitLmsSlotIndex(s);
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
      const idx = parseExplicitLmsSlotIndex(slots[i]);
      if (idx === i) zeroPosMatches++;
      if (idx === i + 1) onePosMatches++;
    }
    if (onePosMatches > zeroPosMatches) return true;
  }
  return false;
}

function findSlotBySessionNumber(classDoc: any, sessionNumber: number): any {
  const slots = Array.isArray(classDoc?.slots) ? classDoc.slots : [];
  // Detect 1-based vs 0-based `index` (supports 12/13/14-slot & sparse classes identically to Admin Center)
  const isOneBased = detectOneBasedLmsSlotIndex(slots);
  const targetIndex = isOneBased ? sessionNumber : sessionNumber - 1;
  // [P1.3 · L11 v3.9.41] Enforce strict uniqueness on targetIndex so duplicate slots on LMS
  // (in any ordering, 0-based or 1-based, full or sparse) ALWAYS fail closed with [Identity Guard].
  const matchingSlots = slots.filter(
    (s: any) => parseExplicitLmsSlotIndex(s) === targetIndex
  );
  if (matchingSlots.length > 1) {
    const matchingIds = matchingSlots
      .map((s: any) => String(s?._id || s?.id || "").trim() || "(không mã)")
      .join(", ");
    throw new LmsWriteStrictError(
      `[Identity Guard] Phát hiện ${matchingSlots.length} buổi học trùng chỉ số Buổi #${sessionNumber} trên LMS (${matchingIds}). Đã chặn thao tác để tránh ghi nhầm buổi.`
    );
  }
  const byIndex = matchingSlots[0];
  if (byIndex?._id) return byIndex;
  const hasExplicitIndices = slots.some((s: any) => parseExplicitLmsSlotIndex(s) !== null);
  if (!hasExplicitIndices) {
    const fallback = slots[sessionNumber - 1];
    if (fallback?._id) return fallback;
  }
  throw new Error(
    `Không tìm thấy Buổi #${sessionNumber} trong danh sách slots của lớp trên LMS.`
  );
}

function resolveLmsStudentIdForRecord(
  localStudentId: string,
  fullName: string,
  classDoc: any,
  slot?: any,
  classId?: string
): string {
  const cleanLocal = String(localStudentId || "").trim();
  const normalizedClassId = String(classId || "").trim().toUpperCase();
  const roster = Array.isArray(classDoc?.students) ? classDoc.students : [];
  const slotAttend = Array.isArray(slot?.studentAttendance) ? slot.studentAttendance : [];

  const hasLiveLmsId = (targetId: string): boolean => {
    if (!targetId) return false;
    for (const entry of roster) {
      if (String(entry?.student?.id || "").trim() === targetId) return true;
    }
    for (const att of slotAttend) {
      if (String(att?.student?.id || "").trim() === targetId) return true;
    }
    return false;
  };

  let storedBoundLmsId = "";
  const otherBoundLmsIds = new Set<string>();
  if (normalizedClassId) {
    try {
      const localRecord =
        typeof studentRepo?.findOne === "function"
          ? studentRepo.findOne(cleanLocal, normalizedClassId)
          : undefined;
      storedBoundLmsId = String(localRecord?.lmsStudentId || "").trim();
      if (typeof studentRepo?.findByClass === "function") {
        for (const s of studentRepo.findByClass(normalizedClassId, false) || []) {
          if (String(s.studentId || "").trim() === cleanLocal) continue;
          const otherBound =
            String(s.lmsStudentId || "").trim() ||
            (/^[a-f0-9]{24}$/i.test(String(s.studentId || "").trim())
              ? String(s.studentId).trim()
              : "");
          if (otherBound) otherBoundLmsIds.add(otherBound);
        }
      }
    } catch {}
  }

  const boundLmsId =
    storedBoundLmsId || (/^[a-f0-9]{24}$/i.test(cleanLocal) ? cleanLocal : "");

  // [I01 v3.9.36 + J01 v3.9.37] Once a record holds a bound LMS ID (stored in `students.lmsStudentId`
  // or a 24-hex ObjectId `studentId`), STRICTLY require THAT exact LMS ID to exist in the live
  // class roster / slot attendance — NEVER fall back to same-name matching!
  if (boundLmsId) {
    if (hasLiveLmsId(boundLmsId)) {
      return boundLmsId;
    }
    throw new LmsWriteStrictError(
      `[Identity Guard] Mã học viên LMS cố định '${boundLmsId}' ('${fullName}', mã cục bộ '${cleanLocal}') không còn xuất hiện trong danh sách lớp/buổi hiện tại trên LMS. Đã dừng ghi/xóa — vui lòng đồng bộ lại danh sách lớp và duyệt lại.`
    );
  }

  if (cleanLocal && hasLiveLmsId(cleanLocal)) {
    return cleanLocal;
  }

  const targetNorm = normalizeVietnameseName(fullName);
  if (!targetNorm) {
    throw new LmsWriteStrictError(
      `[Identity Guard] Không xác định được ID học viên trên LMS cho '${fullName}' (${cleanLocal}).`
    );
  }

  const candidates = new Map<string, string>();
  for (const entry of roster) {
    const sid = String(entry?.student?.id || "").trim();
    const sName = String(entry?.student?.fullName || "").trim();
    if (sid && normalizeVietnameseName(sName) === targetNorm) {
      candidates.set(sid, sName);
    }
  }
  for (const att of slotAttend) {
    const sid = String(att?.student?.id || "").trim();
    const sName = String(att?.student?.fullName || "").trim();
    if (sid && normalizeVietnameseName(sName) === targetNorm) {
      candidates.set(sid, sName);
    }
  }

  if (candidates.size === 1) {
    const matchedSid = Array.from(candidates.keys())[0];
    if (otherBoundLmsIds.has(matchedSid)) {
      throw new LmsWriteStrictError(
        `[Identity Guard] Mã LMS '${matchedSid}' của học viên '${fullName}' đã được gắn cố định cho một hồ sơ khác trong lớp ${normalizedClassId}. Đã chặn ghi/xóa theo tên trùng.`
      );
    }
    // [J01 P1 v3.9.37] A pre-v3.9.37 unbound `STU_*` row (`!boundLmsId`) cannot prove ownership of
    // a real 24-hex LMS ObjectId by name alone — refuse write/clear until synced & re-approved.
    if (/^STU_/i.test(cleanLocal) && /^[a-f0-9]{24}$/i.test(matchedSid)) {
      throw new LmsWriteStrictError(
        `[Identity Guard] Hồ sơ cục bộ '${cleanLocal}' ('${fullName}') chưa được gắn mã LMS cố định nên không thể đối chiếu an toàn với mã LMS '${matchedSid}' chỉ theo họ tên. Đã dừng ghi/xóa — vui lòng đồng bộ lại danh sách lớp và duyệt lại.`
      );
    }
    return matchedSid;
  }
  if (candidates.size > 1) {
    throw new LmsWriteStrictError(
      `[Identity Guard] Có nhiều học viên trùng tên '${fullName}' trên LMS nên từ chối ghi API tự động.`
    );
  }
  throw new LmsWriteStrictError(
    `[Identity Guard] Học viên '${fullName}' (${cleanLocal}) không có trong danh sách lớp trên LMS.`
  );
}

function assertStudentActiveInLiveClassRoster(
  lmsStudentId: string,
  fullName: string,
  classDoc: any,
  actionLabel: string
): void {
  const cleanId = String(lmsStudentId || "").trim();
  if (!cleanId) {
    throw new LmsWriteStrictError(
      `[Active Guard] Thiếu mã học viên LMS hợp lệ cho '${fullName}'. Đã chặn ${actionLabel}.`
    );
  }
  const roster = Array.isArray(classDoc?.students) ? classDoc.students : [];
  const matchedEntries = roster.filter(
    (entry: any) => String(entry?.student?.id || "").trim() === cleanId
  );
  if (matchedEntries.length === 0) {
    throw new LmsWriteStrictError(
      `[Active Guard] Học viên '${fullName}' (${cleanId}) không còn nằm trong danh sách lớp hiện tại trên LMS (classDoc.students). Đã chặn ${actionLabel}.`
    );
  }
  if (matchedEntries.some((entry: any) => entry?.activeInClass === false)) {
    throw new LmsWriteStrictError(
      `[Active Guard] Học viên '${fullName}' (${cleanId}) đang ở trạng thái ngừng hoạt động hoặc có bản ghi trạng thái mâu thuẫn trên LMS (activeInClass = false). Đã chặn ${actionLabel}.`
    );
  }
  if (matchedEntries.length !== 1) {
    throw new LmsWriteStrictError(
      `[Active Guard] Phát hiện ${matchedEntries.length} bản ghi trùng mã '${cleanId}' cho học viên '${fullName}' trong danh sách lớp hiện tại trên LMS. Đã chặn ${actionLabel}.`
    );
  }
}

function resolveSpckStagingDir(): string {
  const envDb = (process.env.MINDX_DB_PATH || "").trim();
  const envDataDir = (process.env.MINDX_DATA_DIR || "").trim();
  const isolatedBaseDir = envDb
    ? path.dirname(path.resolve(envDb))
    : envDataDir
    ? path.resolve(envDataDir)
    : "";
  const tmpRootNorm = path.resolve(os.tmpdir()).toLowerCase();
  const isolatedBaseNorm = isolatedBaseDir.toLowerCase();
  const isInsideTmp =
    Boolean(isolatedBaseDir) &&
    (isolatedBaseNorm === tmpRootNorm ||
      isolatedBaseNorm.startsWith(tmpRootNorm + path.sep));
  if (isInsideTmp) {
    const candidate = path.join(isolatedBaseDir, "temp_submissions");
    try {
      return assertPathAllowed(candidate);
    } catch {
      // Fallback to workspace temp_submissions
    }
  }
  return assertPathAllowed(path.resolve(process.cwd(), "temp_submissions"));
}

async function normalizeImageForLmsApi(rawPath: string): Promise<string> {
  const safeImg = assertPathAllowed(rawPath);
  const ext = path.extname(safeImg).toLowerCase();
  const needsWebpConversion = ext === ".webp";
  if (!needsWebpConversion) {
    return safeImg;
  }
  const rawBuf = fs.readFileSync(safeImg);
  const hash12 = crypto.createHash("sha256").update(rawBuf).digest("hex").slice(0, 12);
  const stageDir = resolveSpckStagingDir();
  const stem = path
    .basename(safeImg, ext)
    .replace(/[^a-zA-Z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 48);
  const outPngPath = path.join(stageDir, `${stem || "spck_img"}_${hash12}.png`);
  if (!fs.existsSync(outPngPath) || fs.statSync(outPngPath).size <= 32) {
    const [normBuf] = await normalizeImagesToLms16x9([
      { buffer: rawBuf, mimeType: "image/webp", fit: "contain" },
    ]);
    if (normBuf && normBuf.length > 32) {
      fs.mkdirSync(stageDir, { recursive: true });
      const tmpPath = `${outPngPath}.tmp`;
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      fs.writeFileSync(tmpPath, normBuf);
      fs.renameSync(tmpPath, outPngPath);
      return assertPathAllowed(outPngPath);
    }
  } else {
    return assertPathAllowed(outPngPath);
  }
  return safeImg;
}

function prepareAttachmentsForApiUpload(params: {
  classId: string;
  studentId: string;
  attachments: string[];
}): string[] {
  const isRobotics = isRoboticsClassCode(params.classId);
  const forceZipExts = isRobotics
    ? ROBOTICS_FORCE_ZIP_ATTACHMENT_EXTS
    : CODING_FORCE_ZIP_ATTACHMENT_EXTS;

  const directFiles: string[] = [];
  const bundleFiles: string[] = [];
  for (const rawPath of params.attachments) {
    let safePath = assertPathAllowed(rawPath);
    const ext = path.extname(safePath).toLowerCase();
    // Auto-trim oversized or media-heavy `.yyz`/`.zip` (> 20 MB or failing size/count validation) for LMS CDN upload
    if (ext === ".yyz" || ext === ".zip") {
      try {
        const fStat = fs.lstatSync(safePath);
        const needsTrim =
          fStat.isFile() &&
          !fStat.isSymbolicLink() &&
          (fStat.size > LMS_SAFE_ARCHIVE_UPLOAD_MAX_BYTES ||
            !validateSpckAttachmentFile(safePath).valid);
        if (needsTrim) {
          const trimmed = buildTrimmedLmsZipForOversizedArchive(safePath, params.studentId);
          if (trimmed?.zipPath) {
            safePath = assertPathAllowed(trimmed.zipPath);
          } else {
            const sizeMb = (fStat.size / (1024 * 1024)).toFixed(1);
            throw new LmsWriteStrictError(
              `[LMS Payload Too Large] Tệp '${path.basename(safePath)}' (${sizeMb} MB) vượt giới hạn 20 MB của MindX LMS và không thể tự rút gọn thêm. Bản gốc vẫn giữ nguyên trên Google Drive.`
            );
          }
        }
      } catch (err) {
        if (err instanceof LmsWriteStrictError) throw err;
      }
    }
    const effectiveExt = path.extname(safePath).toLowerCase();
    if (forceZipExts.has(effectiveExt)) {
      bundleFiles.push(safePath);
    } else {
      directFiles.push(safePath);
    }
  }

  // If direct + 1 bundle fits or multiple attachments push count > MAX_SPCK_ATTACHMENTS, pack overflow into zip
  const roomForDirect = bundleFiles.length > 0 ? MAX_SPCK_ATTACHMENTS - 1 : MAX_SPCK_ATTACHMENTS;
  if (directFiles.length > roomForDirect) {
    const overflow = directFiles.splice(roomForDirect);
    bundleFiles.push(...overflow);
  }

  const finalFiles = [...directFiles];
  if (bundleFiles.length > 0) {
    const safeSlug = params.studentId.replace(/[^a-zA-Z0-9_-]/g, "_");
    const fp = bundleFiles
      .map((f) => `${path.basename(f)}:${computeSafeFileByteDigest(f) || "missing"}`)
      .sort()
      .join("|");
    const hashShort = crypto.createHash("sha256").update(fp).digest("hex").slice(0, 8);
    const zipPath = path.join(resolveSpckStagingDir(), `spck_${safeSlug}_${hashShort}.zip`);
    const zip = new AdmZip();
    const fixedDate = new Date("2026-01-01T00:00:00.000Z");
    for (const fPath of [...bundleFiles].sort()) {
      zip.addFile(path.basename(fPath), fs.readFileSync(fPath));
      const ze = zip.getEntry(path.basename(fPath));
      if (ze) ze.header.time = fixedDate;
    }
    fs.mkdirSync(path.dirname(zipPath), { recursive: true });
    const nextBuf = zip.toBuffer();
    const prevBuf = fs.existsSync(zipPath) ? fs.readFileSync(zipPath) : null;
    if (!prevBuf || !prevBuf.equals(nextBuf)) {
      fs.writeFileSync(zipPath, nextBuf);
    }
    finalFiles.push(assertPathAllowed(zipPath));
  }

  if (finalFiles.length > MAX_SPCK_ATTACHMENTS) {
    throw new LmsWriteStrictError(
      `[Read-after-Write] Số lượng tài liệu đính kèm vượt giới hạn LMS (${finalFiles.length}/${MAX_SPCK_ATTACHMENTS}).`
    );
  }
  return finalFiles;
}

function validateSpckRecordForApiUpload(
  record: SpckUploadRecord,
  expectedSessionNumber?: SpckSessionSlotNumber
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
    expectedSessionNumber !== undefined &&
    record.approvedSessionNumber !== undefined &&
    record.approvedSessionNumber !== null &&
    Number(record.approvedSessionNumber) !== Number(expectedSessionNumber)
  ) {
    return {
      valid: false,
      demoteToWaitingApproval: true,
      reason: `Bản ghi đang được duyệt cho Buổi ${record.approvedSessionNumber}, không khớp Buổi ${expectedSessionNumber}.`,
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
      reason: "Phát hiện nội dung SPCK đã bị chỉnh sửa sau khi duyệt (Hash Drift).",
      screenshots,
      attachments,
      youtubeUrls,
      relatedLinks,
    };
  }

  const title = (record.projectTitle || "").trim();
  const titleCheck = validateSpckTitleLength(
    title,
    expectedSessionNumber && record.approvedSessionNumber ? expectedSessionNumber : undefined
  );
  if (!titleCheck.valid) {
    return {
      valid: false,
      demoteToWaitingApproval: true,
      reason: titleCheck.reason || `Tiêu đề dự án phải từ 1..${MAX_SPCK_TITLE_LENGTH} ký tự.`,
      screenshots,
      attachments,
      youtubeUrls,
      relatedLinks,
    };
  }
  if (!(record.teacherComment || "").trim()) {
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
  if (
    screenshots.length > MAX_SPCK_SCREENSHOTS ||
    attachments.length > MAX_SPCK_ATTACHMENTS ||
    youtubeUrls.length > MAX_SPCK_YOUTUBE_URLS ||
    relatedLinks.length > MAX_SPCK_RELATED_LINKS
  ) {
    return {
      valid: false,
      demoteToWaitingApproval: true,
      reason: "Số lượng tệp/liên kết SPCK vượt quá giới hạn tối đa của MindX LMS (10).",
      screenshots,
      attachments,
      youtubeUrls,
      relatedLinks,
    };
  }
  for (const ytUrl of youtubeUrls) {
    const res = validateSpckYoutubeUrl(String(ytUrl || ""));
    if (!res.valid) {
      return {
        valid: false,
        demoteToWaitingApproval: true,
        reason: res.reason || "Đường dẫn YouTube không hợp lệ.",
        screenshots,
        attachments,
        youtubeUrls,
        relatedLinks,
      };
    }
  }
  for (const rel of relatedLinks) {
    const res = validateSpckRelatedUrl(String(rel?.url || ""));
    if (!res.valid) {
      return {
        valid: false,
        demoteToWaitingApproval: true,
        reason: res.reason || "Đường dẫn liên quan không hợp lệ.",
        screenshots,
        attachments,
        youtubeUrls,
        relatedLinks,
      };
    }
  }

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
      const ext = path.extname(safeThumb).toLowerCase();
      if (!ALLOWED_IMAGE_EXTENSIONS.has(ext)) {
        return {
          valid: false,
          demoteToWaitingApproval: true,
          reason: `Ảnh Thumbnail '${path.basename(safeThumb)}' không thuộc định dạng ảnh hợp lệ.`,
          screenshots,
          attachments,
          youtubeUrls,
          relatedLinks,
        };
      }
      const parsed = parseMediaBuffer(fs.readFileSync(safeThumb), path.basename(safeThumb), ext);
      if (!parsed.success) {
        return {
          valid: false,
          demoteToWaitingApproval: true,
          reason: `Ảnh Thumbnail bị hỏng chữ ký nhị phân: ${parsed.errorReason}`,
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
          reason: `Không tìm thấy ảnh sản phẩm trên ổ cứng: '${imgPath}'`,
          screenshots,
          attachments,
          youtubeUrls,
          relatedLinks,
        };
      }
      const ext = path.extname(safeImg).toLowerCase();
      if (!ALLOWED_IMAGE_EXTENSIONS.has(ext)) {
        return {
          valid: false,
          demoteToWaitingApproval: true,
          reason: `Ảnh sản phẩm '${path.basename(safeImg)}' không thuộc định dạng ảnh hợp lệ.`,
          screenshots,
          attachments,
          youtubeUrls,
          relatedLinks,
        };
      }
      const parsed = parseMediaBuffer(fs.readFileSync(safeImg), path.basename(safeImg), ext);
      if (!parsed.success) {
        return {
          valid: false,
          demoteToWaitingApproval: true,
          reason: `Ảnh sản phẩm '${path.basename(safeImg)}' không hợp lệ: ${parsed.errorReason}`,
          screenshots,
          attachments,
          youtubeUrls,
          relatedLinks,
        };
      }
    }
    for (const attPath of attachments) {
      const check = validateSpckAttachmentFile(attPath);
      if (!check.valid) {
        // F03: Allow upload-time auto-rescue for legacy `.zip`/`.yyz` failing only because of size/media/file-count limits
        const ext = path.extname(attPath).toLowerCase();
        const rescued =
          (ext === ".zip" || ext === ".yyz") &&
          buildTrimmedLmsZipForOversizedArchive(attPath, record.studentId);
        if (!rescued) {
          return {
            valid: false,
            demoteToWaitingApproval: true,
            reason: check.reason || `Tệp đính kèm '${attPath}' không hợp lệ.`,
            screenshots,
            attachments,
            youtubeUrls,
            relatedLinks,
          };
        }
      }
    }
  } catch (secErr) {
    return {
      valid: false,
      reason: secErr instanceof Error ? secErr.message : String(secErr),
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

interface NormalizedLatestData {
  title: string;
  thumbnail: string;
  videoUrls: string[];
  imageUrl: string[];
  attachmentUrls: string[];
  relatedUrls: Array<{ name: string; url: string }>;
  comment: string;
  rejectReason: string;
}

/**
 * MindX LMS GraphQL defines `StudentWork.isDeleted` as a `String` scalar (`"false"` / `"true"`),
 * while offline mocks may use boolean `false` / `true`. Never check `!w?.isDeleted` directly
 * because `!"false"` evaluates to `false` in JavaScript.
 */
export function isLmsStudentWorkDeleted(work: any): boolean {
  if (!work || typeof work !== "object") return true;
  if (work.isDeleted === true) return true;
  const rawDel = String(work.isDeleted ?? "")
    .trim()
    .toLowerCase();
  if (rawDel === "true" || rawDel === "1") return true;
  if (String(work.status || "").trim().toUpperCase() === "DELETED") return true;
  return false;
}

function describeStudentWorkReadConflict(prev: any, curr: any): string[] {
  const diffs: string[] = [];
  const prevDeleted = isLmsStudentWorkDeleted(prev);
  const currDeleted = isLmsStudentWorkDeleted(curr);
  if (prevDeleted !== currDeleted) {
    diffs.push(`isDeleted=${String(prev?.isDeleted)} -> ${String(curr?.isDeleted)}`);
  }
  const prevStatus = String(prev?.status || "").trim().toUpperCase();
  const currStatus = String(curr?.status || "").trim().toUpperCase();
  if (prevStatus !== currStatus) {
    diffs.push(`status='${prevStatus}' -> '${currStatus}'`);
  }
  const normVer = (v: any): string | null =>
    v !== undefined && v !== null && String(v).trim() !== "" ? String(v).trim() : null;
  const prevVer = normVer(prev?.version);
  const currVer = normVer(curr?.version);
  if (prevVer !== currVer) {
    diffs.push(`version='${prevVer ?? "(trống)"}' -> '${currVer ?? "(trống)"}'`);
  }
  const prevStudent = String(prev?.studentId || "").trim();
  const currStudent = String(curr?.studentId || "").trim();
  if (prevStudent !== currStudent) {
    diffs.push(`studentId='${prevStudent}' -> '${currStudent}'`);
  }
  const prevClass = String(prev?.classId || "").trim();
  const currClass = String(curr?.classId || "").trim();
  if (prevClass !== currClass) {
    diffs.push(`classId='${prevClass}' -> '${currClass}'`);
  }
  const prevSlot = String(prev?.classSessionId || "").trim();
  const currSlot = String(curr?.classSessionId || "").trim();
  if (prevSlot !== currSlot) {
    diffs.push(`classSessionId='${prevSlot}' -> '${currSlot}'`);
  }
  const prevSessNum = parseExplicitWorkSessionNumber(prev);
  const currSessNum = parseExplicitWorkSessionNumber(curr);
  if (
    prevSessNum !== currSessNum ||
    hasInvalidWorkSessionNumber(prev) !== hasInvalidWorkSessionNumber(curr)
  ) {
    diffs.push(
      `classSessionNumber=${String(prev?.classSessionNumber ?? "null")} -> ${String(
        curr?.classSessionNumber ?? "null"
      )}`
    );
  }
  const prevNorm = normalizeLatestDataForCompare(prev?.latestData);
  const currNorm = normalizeLatestDataForCompare(curr?.latestData);
  if (!isLatestDataEquivalent(prevNorm, currNorm) || prevNorm.rejectReason !== currNorm.rejectReason) {
    diffs.push(
      `latestData(title='${prevNorm.title}' -> '${currNorm.title}', rejectReason='${prevNorm.rejectReason}' -> '${currNorm.rejectReason}')`
    );
  }
  return diffs;
}

function mergeDedupeStudentWorksById(lists: any[][]): any[] {
  const merged: any[] = [];
  const seenById = new Map<string, any>();
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const w of list) {
      if (!w || typeof w !== "object") continue;
      const idKey = String(w.id ?? w._id ?? "").trim();
      if (idKey) {
        const prev = seenById.get(idKey);
        if (prev) {
          // [I07 v3.9.36] NEVER silently let stale read #1 win when a second read returns
          // conflicting state for the same work ID! Fail closed as an explicit conflict.
          const diffs = describeStudentWorkReadConflict(prev, w);
          if (diffs.length > 0) {
            throw new LmsWriteStrictError(
              `[Read-after-Write Conflict] Hai lượt đọc FindAllStudentWorks từ LMS trả về dữ liệu mâu thuẫn cho cùng mã bài '${idKey}' (${diffs.join(
                "; "
              )}). Đã dừng thao tác để tránh xóa nhầm hoặc xác minh sai.`
            );
          }
          continue;
        }
        seenById.set(idKey, w);
      }
      merged.push(w);
    }
  }
  return merged;
}

function collectClassDocLmsStudentIds(classDoc: any, slot?: any): string[] {
  const idSet = new Set<string>();
  const roster: any[] = Array.isArray(classDoc?.students) ? classDoc.students : [];
  for (const entry of roster) {
    const sid = String(entry?.student?.id || entry?.studentId || entry?.id || "").trim();
    if (sid) idSet.add(sid);
  }
  const slotAtt: any[] = Array.isArray(slot?.studentAttendance) ? slot.studentAttendance : [];
  for (const att of slotAtt) {
    const sid = String(att?.student?.id || att?.studentId || "").trim();
    if (sid) idSet.add(sid);
  }
  const allSlots: any[] = Array.isArray(classDoc?.slots) ? classDoc.slots : [];
  for (const s of allSlots) {
    const atts: any[] = Array.isArray(s?.studentAttendance) ? s.studentAttendance : [];
    for (const att of atts) {
      const sid = String(att?.student?.id || att?.studentId || "").trim();
      if (sid) idSet.add(sid);
    }
  }
  return Array.from(idSet);
}

function parseExplicitWorkSessionNumber(w: any): number | null {
  const rawNum = w?.classSessionNumber;
  if (rawNum === undefined || rawNum === null) return null;
  if (typeof rawNum === "number") {
    return Number.isInteger(rawNum) && rawNum >= 1 ? rawNum : null;
  }
  if (typeof rawNum === "string") {
    const trimmed = rawNum.trim();
    if (!/^[1-9]\d*$/.test(trimmed)) return null;
    const parsed = Number(trimmed);
    return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : null;
  }
  return null;
}

function hasInvalidWorkSessionNumber(w: any): boolean {
  const rawNum = w?.classSessionNumber;
  const isMissing =
    rawNum === undefined ||
    rawNum === null ||
    (typeof rawNum === "string" && rawNum.trim() === "");
  return !isMissing && parseExplicitWorkSessionNumber(w) === null;
}

function doesWorkMatchExpectedClassId(w: any, expectedLmsClassId?: string): boolean {
  const expected = String(expectedLmsClassId || "").trim();
  if (!expected) return true;
  const actual = String(w?.classId || "").trim();
  // [G12 v3.9.34] Fail closed when expectedLmsClassId is known but work.classId is missing/empty.
  if (!actual) return false;
  return actual === expected;
}

function describeMutatedWorkIdentityMismatches(
  w: any,
  expected: {
    lmsClassId: string;
    lmsStudentId: string;
    targetSessionNumber: SpckSessionSlotNumber;
    slotId: string;
  }
): string[] {
  const issues: string[] = [];
  if (!w || typeof w !== "object") return issues;
  if (isLmsStudentWorkDeleted(w)) {
    issues.push(`isDeleted=${String(w.isDeleted)}`);
  }
  const actualClassId = String(w.classId || "").trim();
  if (expected.lmsClassId && (!actualClassId || actualClassId !== expected.lmsClassId)) {
    issues.push(`classId='${actualClassId || "(trống)"}' != '${expected.lmsClassId}'`);
  }
  const actualStudentId = String(w.studentId || "").trim();
  if (expected.lmsStudentId && (!actualStudentId || actualStudentId !== expected.lmsStudentId)) {
    issues.push(`studentId='${actualStudentId || "(trống)"}' != '${expected.lmsStudentId}'`);
  }
  if (hasInvalidWorkSessionNumber(w)) {
    issues.push(`classSessionNumber='${String(w.classSessionNumber)}' không hợp lệ`);
  } else {
    const hasSessionMeta =
      Boolean(String(w.classSessionId || "").trim()) ||
      parseExplicitWorkSessionNumber(w) !== null;
    if (
      hasSessionMeta &&
      !doesWorkMatchTargetSpckSession(w, expected.targetSessionNumber, expected.slotId)
    ) {
      issues.push(
        `session(num=${String(w.classSessionNumber ?? "null")}, id='${String(
          w.classSessionId ?? ""
        )}') != Buổi ${expected.targetSessionNumber} ('${expected.slotId}')`
      );
    }
  }
  return issues;
}

function assertNoSpckSessionWorkConflicts(params: {
  works: any[];
  targetSessionNumber: SpckSessionSlotNumber;
  slotId: string;
  targetStudentIds?: Set<string> | null;
  expectedLmsClassId?: string;
}): void {
  const cleanSlotId = String(params.slotId || "").trim();
  const cleanExpectedClassId = String(params.expectedLmsClassId || "").trim();
  const targetSn = Number(params.targetSessionNumber);
  // A1.3: Enforce strict session-identity & class-identity conflict checks across ALL active works only;
  // historical soft-deleted records with stale/conflicting session metadata must not block valid active works.
  const relevant = params.works.filter((w: any) => {
    if (!w || typeof w !== "object") return false;
    if (isLmsStudentWorkDeleted(w)) return false;
    if (params.targetStudentIds && params.targetStudentIds.size > 0) {
      return params.targetStudentIds.has(String(w.studentId || "").trim());
    }
    return true;
  });

  const distinctTargetSessionIds = new Set<string>();
  for (const w of relevant) {
    const workClassId = String(w?.classId || "").trim();
    if (cleanExpectedClassId && (!workClassId || workClassId !== cleanExpectedClassId)) {
      throw new LmsWriteStrictError(
        !workClassId
          ? `[Read-after-Write] Sản phẩm '${String(
              w?.id || ""
            )}' thiếu mã lớp LMS (classId trống; mong đợi '${cleanExpectedClassId}'). Đã dừng thao tác để bảo vệ dữ liệu.`
          : `[Read-after-Write] Sản phẩm '${String(
              w?.id || ""
            )}' mang mã lớp LMS ('${workClassId}') không khớp lớp mục tiêu ('${cleanExpectedClassId}'). Đã dừng thao tác để bảo vệ dữ liệu.`
      );
    }

    const workSid = String(w?.classSessionId || "").trim();
    const explicitSn = parseExplicitWorkSessionNumber(w);

    if (hasInvalidWorkSessionNumber(w)) {
      throw new LmsWriteStrictError(
        `[Read-after-Write] Sản phẩm '${String(w?.id || "")}' có classSessionNumber không hợp lệ ('${String(
          w?.classSessionNumber
        )}'). Đã dừng thao tác để bảo vệ dữ liệu.`
      );
    }

    if (explicitSn !== null) {
      if (cleanSlotId && workSid === cleanSlotId && explicitSn !== targetSn) {
        throw new LmsWriteStrictError(
          `[Read-after-Write] Phát hiện xung đột định danh buổi học trên sản phẩm '${String(
            w?.id || ""
          )}': classSessionId='${workSid}' thuộc Buổi ${targetSn} nhưng classSessionNumber=${explicitSn}. Đã dừng để bảo vệ dữ liệu.`
        );
      }
      if (explicitSn === targetSn && cleanSlotId && workSid && workSid !== cleanSlotId) {
        throw new LmsWriteStrictError(
          `[Read-after-Write] Phát hiện xung đột định danh buổi học trên sản phẩm '${String(
            w?.id || ""
          )}': classSessionNumber=${targetSn} nhưng classSessionId='${workSid}' khác mã buổi '${cleanSlotId}'. Đã dừng để bảo vệ dữ liệu.`
        );
      }
      if (explicitSn === targetSn && workSid) {
        distinctTargetSessionIds.add(workSid);
      }
    } else if (!workSid) {
      throw new LmsWriteStrictError(
        `[Read-after-Write] Sản phẩm '${String(
          w?.id || ""
        )}' thiếu cả classSessionNumber lẫn classSessionId cho Buổi ${targetSn}. Đã dừng để bảo vệ dữ liệu.`
      );
    }
  }

  if (distinctTargetSessionIds.size > 1) {
    throw new LmsWriteStrictError(
      `[Read-after-Write] Phát hiện ${distinctTargetSessionIds.size} mã classSessionId khác nhau cùng gắn với Buổi ${targetSn}. Đã dừng để bảo vệ dữ liệu.`
    );
  }
}

function doesWorkMatchTargetSpckSession(
  w: any,
  targetSessionNumber: SpckSessionSlotNumber,
  slotId: string
): boolean {
  if (!w || typeof w !== "object") return false;
  if (hasInvalidWorkSessionNumber(w)) return false;
  const cleanSlotId = String(slotId || "").trim();
  const targetSn = Number(targetSessionNumber);
  const workSid = String(w?.classSessionId || "").trim();
  const explicitSn = parseExplicitWorkSessionNumber(w);

  if (explicitSn !== null) {
    if (explicitSn !== targetSn) return false;
    if (cleanSlotId && workSid && workSid !== cleanSlotId) return false;
    return true;
  }
  return Boolean(cleanSlotId && workSid === cleanSlotId);
}

export interface KnownVerifiedSpckWorkExpectation {
  workId: string;
  studentId?: string;
}

function collectClearSessionStudentContext(params: {
  normalizedClassId: string;
  targetSessionNumber: SpckSessionSlotNumber;
  classDoc: any;
  slot?: any;
  filterStudentIds?: string[];
}): {
  remoteRosterIds: string[];
  activeRemoteRosterIds: string[];
  mergedFallbackStudentIds: string[];
  hasRemoteRoster: boolean;
  localSyncedStudentCount: number;
  expectedMinStudentCount?: number;
  knownVerifiedWorkIds: string[];
  knownVerifiedWorks: KnownVerifiedSpckWorkExpectation[];
  unverifiedReceipts: Array<{ studentId: string; lmsWorkId: string }>;
} {
  const remoteRosterSet = new Set<string>();
  const activeRemoteRosterSet = new Set<string>();
  const rosterArr: any[] = Array.isArray(params.classDoc?.students)
    ? params.classDoc.students
    : [];
  for (const entry of rosterArr) {
    const sid = String(entry?.student?.id || entry?.studentId || entry?.id || "").trim();
    if (!sid) continue;
    remoteRosterSet.add(sid);
    if (entry?.activeInClass !== false) {
      activeRemoteRosterSet.add(sid);
    }
  }

  const classDocLmsIds = collectClassDocLmsStudentIds(params.classDoc, params.slot);
  const classDocLmsIdSet = new Set<string>(classDocLmsIds);
  const allRemoteAreHex24 =
    remoteRosterSet.size > 0 &&
    Array.from(remoteRosterSet).every((id) => /^[a-f0-9]{24}$/i.test(id));

  const mergedSet = new Set<string>(classDocLmsIds);
  const localSyncedSet = new Set<string>();
  const localNameByStudentId = new Map<string, string>();
  const localBoundLmsIdByStudentId = new Map<string, string>();
  const filterSet =
    Array.isArray(params.filterStudentIds) && params.filterStudentIds.length > 0
      ? new Set(params.filterStudentIds.map((s) => String(s || "").trim()).filter(Boolean))
      : null;

  try {
    for (const s of studentRepo.findByClass(params.normalizedClassId, false)) {
      const sid = String(s.studentId || "").trim();
      if (sid) {
        mergedSet.add(sid);
        localSyncedSet.add(sid);
        if (s.fullName) localNameByStudentId.set(sid, s.fullName);
        const boundLmsId = String(s.lmsStudentId || "").trim();
        if (boundLmsId) {
          localBoundLmsIdByStudentId.set(sid, boundLmsId);
          mergedSet.add(boundLmsId);
        }
      }
    }
  } catch {}

  const resolveExpectedLmsStudentIdForVerifiedWork = (localSid: string): string | undefined => {
    const clean = String(localSid || "").trim();
    if (!clean) return undefined;
    const storedBound = localBoundLmsIdByStudentId.get(clean);
    if (storedBound) return storedBound;
    if (classDocLmsIdSet.has(clean)) return clean;
    if (/^[a-f0-9]{24}$/i.test(clean)) return clean;
    try {
      const fullName = localNameByStudentId.get(clean);
      if (fullName) {
        return resolveLmsStudentIdForRecord(
          clean,
          fullName,
          params.classDoc,
          params.slot,
          params.normalizedClassId
        );
      }
    } catch {}
    if (!allRemoteAreHex24 && !/^LOCAL_SLUG_/i.test(clean)) {
      return clean;
    }
    return undefined;
  };

  const verifiedWorkMap = new Map<string, KnownVerifiedSpckWorkExpectation>();
  const registerVerifiedWork = (widRaw: unknown, localSid: string): void => {
    const wid = String(widRaw || "").trim();
    if (!wid) return;
    const expectedSid = resolveExpectedLmsStudentIdForVerifiedWork(localSid);
    const prev = verifiedWorkMap.get(wid);
    if (!prev || (!prev.studentId && expectedSid)) {
      verifiedWorkMap.set(wid, {
        workId: wid,
        ...(expectedSid ? { studentId: expectedSid } : {}),
      });
    }
  };

  try {
    for (const r of spckUploadRepo.findByClass(params.normalizedClassId)) {
      const sid = String(r.studentId || "").trim();
      if (sid) mergedSet.add(sid);
      if (filterSet && (!sid || !filterSet.has(sid))) continue;
      if (r.sessionResultsJson) {
        try {
          const parsed = JSON.parse(r.sessionResultsJson);
          const sessEntry = parsed?.[String(params.targetSessionNumber)];
          registerVerifiedWork(sessEntry?.lmsWorkId, sid);
        } catch {}
      }
    }
  } catch {}

  try {
    const db = getDb();
    const sessRows = db
      .prepare(
        `SELECT studentId, sessionNumber, lastVerifiedLmsWorkId
         FROM spck_session_submissions
         WHERE classId = ?`
      )
      .all(params.normalizedClassId) as Array<{
      studentId?: string | null;
      sessionNumber?: number | null;
      lastVerifiedLmsWorkId?: string | null;
    }>;
    for (const row of sessRows) {
      const sid = String(row?.studentId || "").trim();
      if (sid) mergedSet.add(sid);
      if (Number(row?.sessionNumber) === Number(params.targetSessionNumber)) {
        if (filterSet && (!sid || !filterSet.has(sid))) continue;
        registerVerifiedWork(row?.lastVerifiedLmsWorkId, sid);
      }
    }
  } catch {}

  const unverifiedReceipts: Array<{ studentId: string; lmsWorkId: string }> = [];
  try {
    for (const rcpt of spckLmsReceiptRepo.findByClass(
      params.normalizedClassId,
      params.targetSessionNumber
    )) {
      if (rcpt.status !== "UNVERIFIED") continue;
      const sid = String(rcpt.studentId || "").trim();
      const wid = String(rcpt.lmsWorkId || "").trim();
      if (sid) mergedSet.add(sid);
      if (filterSet && (!sid || !filterSet.has(sid))) continue;
      // [LMS-2] Include BOTH known-ID AND unknown-ID ('') in-flight UNVERIFIED receipts so
      // clearing 0 works NEVER unlocks an unknown-ID in-flight receipt!
      unverifiedReceipts.push({ studentId: sid, lmsWorkId: wid });
      if (wid) {
        registerVerifiedWork(wid, sid);
      }
    }
  } catch {}

  let expectedMinStudentCount: number | undefined;
  for (const rawCount of [
    params.classDoc?.numberOfStudents,
    params.classDoc?.totalStudents,
    params.classDoc?.studentsCount,
  ]) {
    const n = Number(rawCount);
    if (Number.isInteger(n) && n > 0) {
      expectedMinStudentCount = Math.max(expectedMinStudentCount ?? 0, n);
    }
  }

  const knownVerifiedWorks = Array.from(verifiedWorkMap.values());
  return {
    remoteRosterIds: Array.from(remoteRosterSet),
    activeRemoteRosterIds: Array.from(activeRemoteRosterSet),
    mergedFallbackStudentIds: Array.from(mergedSet),
    hasRemoteRoster: remoteRosterSet.size > 0,
    localSyncedStudentCount: localSyncedSet.size,
    expectedMinStudentCount,
    knownVerifiedWorkIds: knownVerifiedWorks.map((item) => item.workId),
    knownVerifiedWorks,
    unverifiedReceipts,
  };
}

/**
 * Fetches `StudentWork` rows via `LMS_FIND_ALL_STUDENT_WORKS_FULL_QUERY` without hiding
 * works missing `classSessionId` or conflicting `classSessionNumber` vs `classSessionId`,
 * while bypassing MindX LMS's hard 20-item server cap and failing closed on truncation or unverified rosters.
 */
export async function fetchStudentWorksScoped(params: {
  lmsClassId: string;
  slotId?: string;
  targetSessionNumber?: SpckSessionSlotNumber;
  studentId?: string;
  studentIds?: string[];
  fallbackClassStudentIds?: string[];
  requireTrustedRosterOnCap?: boolean;
  hasRemoteRoster?: boolean;
  remoteRosterIds?: string[];
  activeRemoteRosterIds?: string[];
  remoteRosterCount?: number;
  localSyncedStudentCount?: number;
  expectedMinStudentCount?: number;
  knownVerifiedWorkIds?: string[];
  knownVerifiedWorks?: KnownVerifiedSpckWorkExpectation[];
  graphqlEndpoint?: string;
  authTokenOverride?: string;
}): Promise<any[]> {
  const cleanClassId = String(params.lmsClassId || "").trim();
  const cleanSlotId = String(params.slotId || "").trim();
  const cleanStudentId = String(params.studentId || "").trim();

  const assertLeafNotTruncated = (raw: any[], scopeLabel: string): void => {
    if (raw.length >= LMS_STUDENT_WORKS_HARD_CAP) {
      throw new LmsWriteStrictError(
        `[Read-after-Write] Phản hồi findAllStudentWorks (${scopeLabel}) chạm trần cứng ${LMS_STUDENT_WORKS_HARD_CAP} bản ghi (tính cả bản ghi đã xóa mềm), không thể xác minh đầy đủ dữ liệu SPCK trên LMS.`,
        { isHardCapTruncation: true }
      );
    }
  };

  const assertKnownVerifiedWorkIdsPresent = (merged: any[]): void => {
    const expectationMap = new Map<string, KnownVerifiedSpckWorkExpectation>();
    for (const item of params.knownVerifiedWorks || []) {
      const wid = String(item?.workId || "").trim();
      if (!wid) continue;
      const sid = String(item?.studentId || "").trim() || undefined;
      expectationMap.set(wid, { workId: wid, ...(sid ? { studentId: sid } : {}) });
    }
    for (const rawId of params.knownVerifiedWorkIds || []) {
      const wid = String(rawId || "").trim();
      if (wid && !expectationMap.has(wid)) {
        expectationMap.set(wid, { workId: wid });
      }
    }
    if (expectationMap.size === 0) return;

    const workById = new Map<string, any>();
    for (const w of merged) {
      const wid = String(w?.id ?? w?._id ?? "").trim();
      if (wid && !workById.has(wid)) {
        workById.set(wid, w);
      }
    }

    const missingIds: string[] = [];
    for (const [wid, expected] of expectationMap.entries()) {
      const matched = workById.get(wid);
      if (!matched) {
        missingIds.push(wid);
        continue;
      }
      // A1.2 + F05 + G12: Verify the locally verified lmsWorkId actually belongs to the target class, session & expected student!
      const actualClassId = String(matched?.classId || "").trim();
      if (cleanClassId && (!actualClassId || actualClassId !== cleanClassId)) {
        throw new LmsWriteStrictError(
          !actualClassId
            ? `[Read-after-Write] Mã bài SPCK đã từng xác minh '${wid}' thiếu mã lớp LMS (classId trống; mong đợi '${cleanClassId}'). Đã dừng thao tác để bảo vệ dữ liệu và lịch sử cục bộ.`
            : `[Read-after-Write] Mã bài SPCK đã từng xác minh '${wid}' mang mã lớp LMS ('${actualClassId}') khác với lớp mục tiêu ('${cleanClassId}'). Đã dừng thao tác để bảo vệ dữ liệu và lịch sử cục bộ.`
        );
      }
      if (
        params.targetSessionNumber !== undefined &&
        !doesWorkMatchTargetSpckSession(matched, params.targetSessionNumber, cleanSlotId)
      ) {
        throw new LmsWriteStrictError(
          `[Read-after-Write] Mã bài SPCK đã từng xác minh '${wid}' (Buổi ${params.targetSessionNumber}) lại xuất hiện ở buổi học khác trên LMS (classSessionNumber=${String(
            matched?.classSessionNumber ?? "null"
          )}, classSessionId='${String(
            matched?.classSessionId ?? ""
          )}'). Đã dừng thao tác để tránh bỏ sót hoặc xóa nhầm lịch sử cục bộ.`
        );
      }
      if (expected.studentId) {
        const actualStuId = String(matched?.studentId || "").trim();
        if (actualStuId !== expected.studentId) {
          throw new LmsWriteStrictError(
            `[Read-after-Write] Mã bài SPCK đã từng xác minh '${wid}' của học viên '${expected.studentId}' lại thuộc học viên khác ('${actualStuId}') trên LMS. Đã dừng thao tác để bảo vệ dữ liệu và lịch sử cục bộ.`
          );
        }
      }
    }

    if (missingIds.length > 0) {
      throw new LmsWriteStrictError(
        `[Read-after-Write] Không tìm thấy ${missingIds.length} mã bài SPCK đã từng xác minh/ghi biên nhận (${missingIds.join(", ")}) trong kết quả đọc từ LMS. Đã dừng thao tác để tránh bỏ sót hoặc xóa nhầm lịch sử cục bộ.`
      );
    }
  };

  const runScopedQuery = async (scope: {
    classSessionId?: string;
    studentId?: string;
  }): Promise<{ list: any[]; total?: number }> => {
    ensureQueueNotStopped();
    const variables: Record<string, string> = { classId: cleanClassId };
    if (scope.classSessionId) variables.classSessionId = scope.classSessionId;
    if (scope.studentId) variables.studentId = scope.studentId;

    const data = await runLmsWriteGql<any>({
      query: LMS_FIND_ALL_STUDENT_WORKS_FULL_QUERY,
      variables,
      operationName: "FindAllStudentWorks",
      graphqlEndpoint: params.graphqlEndpoint,
      authTokenOverride: params.authTokenOverride,
    });
    const conn = data?.findAllStudentWorks;
    const list = conn?.data;
    if (!Array.isArray(list)) {
      throw new Error(
        "Phản hồi danh sách SPCK (findAllStudentWorks.data) từ LMS không hợp lệ (không phải mảng)."
      );
    }
    const rawTotal = conn?.pagination?.total ?? conn?.total;
    const parsedTotal =
      typeof rawTotal === "number" && Number.isInteger(rawTotal) && rawTotal >= 0
        ? rawTotal
        : undefined;
    return { list, total: parsedTotal };
  };

  const fetchSingleStudentComplete = async (sid: string): Promise<any[][]> => {
    // A1: Always query WITHOUT classSessionId first so works missing classSessionId
    // (or having conflicting classSessionId/classSessionNumber) are NEVER hidden by the server!
    // Never narrow to classSessionId when unscoped hits >= 20 because missing-classSessionId works could sit past #20.
    const unscopedRes = await runScopedQuery({ studentId: sid });
    assertLeafNotTruncated(unscopedRes.list, `studentId=${sid}`);
    const out: any[][] = [unscopedRes.list];
    if (cleanSlotId) {
      const slotRes = await runScopedQuery({ classSessionId: cleanSlotId, studentId: sid });
      assertLeafNotTruncated(slotRes.list, `slotId=${cleanSlotId},studentId=${sid}`);
      // [I07 v3.9.36] Also verify set-level consistency between the unscoped read and slot-scoped read:
      // an active work pinned to `cleanSlotId` disappearing from `slotRes` (or appearing only in `slotRes`)
      // proves concurrent mutation between the two sequential reads.
      const unscopedIds = new Set<string>(
        unscopedRes.list
          .map((w: any) => String(w?.id ?? w?._id ?? "").trim())
          .filter(Boolean)
      );
      const slotIds = new Set<string>(
        slotRes.list
          .map((w: any) => String(w?.id ?? w?._id ?? "").trim())
          .filter(Boolean)
      );
      for (const w of unscopedRes.list) {
        const wid = String(w?.id ?? w?._id ?? "").trim();
        if (
          wid &&
          !isLmsStudentWorkDeleted(w) &&
          String(w?.classSessionId || "").trim() === cleanSlotId &&
          !slotIds.has(wid)
        ) {
          throw new LmsWriteStrictError(
            `[Read-after-Write Conflict] Bản ghi SPCK '${wid}' xuất hiện ở lượt đọc toàn lớp nhưng biến mất ở lượt đọc theo buổi '${cleanSlotId}'. Đã dừng thao tác để bảo vệ dữ liệu.`
          );
        }
      }
      for (const w of slotRes.list) {
        const wid = String(w?.id ?? w?._id ?? "").trim();
        if (wid && !isLmsStudentWorkDeleted(w) && !unscopedIds.has(wid)) {
          throw new LmsWriteStrictError(
            `[Read-after-Write Conflict] Bản ghi SPCK '${wid}' chỉ xuất hiện ở lượt đọc theo buổi '${cleanSlotId}' mà không có ở lượt đọc toàn lớp trước đó. Đã dừng thao tác để bảo vệ dữ liệu.`
          );
        }
      }
      out.push(slotRes.list);
    }
    return out;
  };

  if (cleanStudentId) {
    const chunks = await fetchSingleStudentComplete(cleanStudentId);
    const merged = mergeDedupeStudentWorksById(chunks);
    assertKnownVerifiedWorkIdsPresent(merged);
    return merged;
  }

  const explicitTargets = Array.from(
    new Set((params.studentIds || []).map((s) => String(s || "").trim()).filter(Boolean))
  );
  if (explicitTargets.length > 0) {
    const chunks: any[][] = [];
    for (const sid of explicitTargets) {
      const stuChunks = await fetchSingleStudentComplete(sid);
      chunks.push(...stuChunks);
    }
    const merged = mergeDedupeStudentWorksById(chunks);
    assertKnownVerifiedWorkIdsPresent(merged);
    return merged;
  }

  // Whole-session mode: query class-wide WITHOUT classSessionId first (A1) so missing-classSessionId
  // works and session conflicts are ALWAYS visible when total class works < 20!
  const initialRes = await runScopedQuery({});
  const initialRaw = initialRes.list;
  if (initialRaw.length < LMS_STUDENT_WORKS_HARD_CAP) {
    const merged = mergeDedupeStudentWorksById([initialRaw]);
    assertKnownVerifiedWorkIdsPresent(merged);
    return merged;
  }

  const fallbackStudents = Array.from(
    new Set(
      (params.fallbackClassStudentIds || []).map((s) => String(s || "").trim()).filter(Boolean)
    )
  );
  if (fallbackStudents.length === 0) {
    throw new LmsWriteStrictError(
      `[Read-after-Write] Danh sách SPCK trên LMS chạm trần cứng ${LMS_STUDENT_WORKS_HARD_CAP} bản ghi nhưng không có danh sách học viên để quét tách từng học sinh. Đã dừng để bảo vệ dữ liệu.`
    );
  }
  if (params.requireTrustedRosterOnCap && params.hasRemoteRoster === false) {
    throw new LmsWriteStrictError(
      `[Read-after-Write] Danh sách SPCK trên LMS chạm trần cứng ${LMS_STUDENT_WORKS_HARD_CAP} bản ghi nhưng danh sách học viên của lớp trên LMS đang trống. Đã dừng để tránh xóa sót.`
    );
  }

  const fallbackStudentSet = new Set(fallbackStudents);
  const remoteRosterIds = Array.from(
    new Set((params.remoteRosterIds || []).map((s) => String(s || "").trim()).filter(Boolean))
  );
  // A2: NEVER pad authoritative `expectedMinStudentCount` completeness checks with local SQLite
  // or inactive (`isActive=0` / `activeInClass=false`) student IDs!
  // Compare `expectedMinStudentCount` strictly against authoritative active remote LMS roster IDs.
  const authoritativeRemoteRosterIds =
    params.activeRemoteRosterIds !== undefined
      ? Array.from(
          new Set(
            params.activeRemoteRosterIds.map((s) => String(s || "").trim()).filter(Boolean)
          )
        )
      : remoteRosterIds;
  const authoritativeRemoteCount = authoritativeRemoteRosterIds.length;
  const expectedMinStudentCount =
    typeof params.expectedMinStudentCount === "number" &&
    Number.isInteger(params.expectedMinStudentCount) &&
    params.expectedMinStudentCount > 0
      ? params.expectedMinStudentCount
      : undefined;

  if (
    expectedMinStudentCount !== undefined &&
    expectedMinStudentCount > authoritativeRemoteCount
  ) {
    throw new LmsWriteStrictError(
      `[Read-after-Write] Danh sách học viên đang học từ LMS (${authoritativeRemoteCount}) ít hơn sĩ số lớp trên LMS (${expectedMinStudentCount}) khi phản hồi chạm trần ${LMS_STUDENT_WORKS_HARD_CAP} bản ghi (không chấp nhận độn ID cục bộ/đã rời lớp). Đã dừng để tránh xóa sót.`,
      { isHardCapTruncation: true }
    );
  }

  const unlistedStudentInInitial = initialRaw.find((w: any) => {
    const widStu = String(w?.studentId || "").trim();
    return Boolean(widStu) && !fallbackStudentSet.has(widStu);
  });
  if (unlistedStudentInInitial) {
    throw new LmsWriteStrictError(
      `[Read-after-Write] Phát hiện bài SPCK của học viên '${String(
        unlistedStudentInInitial.studentId || ""
      ).trim()}' không nằm trong danh sách lớp/SQLite khi phản hồi chạm trần ${LMS_STUDENT_WORKS_HARD_CAP} bản ghi. Danh sách lớp chưa đầy đủ nên đã dừng để tránh xóa sót.`
    );
  }

  const serverWorksTotal = initialRes.total;
  if (serverWorksTotal !== undefined && serverWorksTotal < initialRaw.length) {
    throw new LmsWriteStrictError(
      `[Read-after-Write] Tổng số bản ghi SPCK từ LMS (${serverWorksTotal}) nhỏ hơn số bản ghi đã nhận (${initialRaw.length}). Phản hồi không nhất quán nên đã dừng để bảo vệ dữ liệu.`
    );
  }

  // A2 Strict Fail-Closed Policy: When whole-session delete hits the 20-item hard cap,
  // NEVER infer roster completeness from local SQLite counts alone. Proceed ONLY when LMS
  // supplies an authoritative independent completeness count (`pagination.total`/`total` OR
  // class `numberOfStudents`/`totalStudents`/`studentsCount`).
  if (
    params.requireTrustedRosterOnCap &&
    serverWorksTotal === undefined &&
    expectedMinStudentCount === undefined
  ) {
    throw new LmsWriteStrictError(
      `[Read-after-Write] Danh sách SPCK trên LMS chạm trần cứng ${LMS_STUDENT_WORKS_HARD_CAP} bản ghi nhưng LMS không cung cấp tổng số bản ghi độc lập (pagination.total/total) hay sĩ số lớp (numberOfStudents), nên không thể chứng minh danh sách lớp đầy đủ cho thao tác xóa cả buổi. Đã dừng trước lệnh xóa đầu tiên — vui lòng chọn xóa đích danh từng học viên.`
    );
  }

  const chunks: any[][] = [initialRaw];
  for (const sid of fallbackStudents) {
    const rawRes = await runScopedQuery({ studentId: sid });
    assertLeafNotTruncated(rawRes.list, `studentId=${sid}`);
    chunks.push(rawRes.list);
  }
  const merged = mergeDedupeStudentWorksById(chunks);

  if (serverWorksTotal !== undefined && merged.length !== serverWorksTotal) {
    throw new LmsWriteStrictError(
      `[Read-after-Write] Thu thập được ${merged.length}/${serverWorksTotal} bản ghi SPCK từ LMS khi vượt trần ${LMS_STUDENT_WORKS_HARD_CAP} bản ghi (không khớp tổng số bản ghi độc lập từ LMS). Đã dừng để tránh xóa sót.`
    );
  }

  assertKnownVerifiedWorkIdsPresent(merged);
  return merged;
}

function resolveClassCourseProcess(classDoc: any): any {
  return (
    classDoc?.courseProcess ||
    (Array.isArray(classDoc?.courseProcesses)
      ? classDoc.courseProcesses[0]
      : classDoc?.courseProcesses) ||
    classDoc?.course?.courseProcess ||
    null
  );
}

function buildDemoAreaSummaryHtml(
  areaName: string,
  demoTotal: number,
  demoQuestions: Array<{ title: string; score: number }>
): string {
  const safeTitle = escapeHtmlText(String(areaName || "Demo2024").trim());
  const itemsHtml = demoQuestions
    .map((q) => `<li>${escapeHtmlText(String(q.title || "").trim())}: ${Number(q.score || 0)} điểm</li>`)
    .join("");
  return `<div><p><strong>${safeTitle}:</strong><strong style='color: rgb(226, 80, 65)'> ${demoTotal} điểm</strong></p><ul>${itemsHtml}</ul></div>`;
}

function resolveRateSampleContent(
  rates: Array<{ value?: number; commentSamples?: string[] }> | undefined,
  rating: number
): string {
  if (!Array.isArray(rates)) return "";
  const matched = rates.find((r) => Number(r?.value) === rating)?.commentSamples;
  if (!Array.isArray(matched) || matched.length === 0) return "";
  return matched
    .map((s) => String(s || "").trim())
    .filter(Boolean)
    .join("\n");
}

/**
 * Builds a clean, always non-empty composite HTML summary for Session 14 `studentComment.content`
 * matching MindX LMS UI's rendered Session 14 structure (Điểm Demo + Điểm năng lực + Robotics Award).
 */
function buildSession14CompositeCommentHtml(params: {
  demoHtml?: string;
  rateEntries: Array<{
    sectionTitle: string;
    areaName: string;
    grade: number;
    content?: string;
  }>;
  awardSectionTitle?: string;
  awardHtml?: string;
  fallbackComment?: string;
}): string {
  const parts: string[] = [];
  const cleanDemo = String(params.demoHtml || "").trim();
  if (cleanDemo) {
    parts.push(`<p><strong>Điểm Demo</strong></p>${cleanDemo}`);
  }
  if (params.rateEntries.length > 0) {
    parts.push(`<p><strong>Điểm năng lực</strong></p>`);
    const grouped = new Map<
      string,
      Array<{ areaName: string; grade: number; content?: string }>
    >();
    for (const entry of params.rateEntries) {
      const sec = String(entry.sectionTitle || "ĐÁNH GIÁ NĂNG LỰC").trim() || "ĐÁNH GIÁ NĂNG LỰC";
      const list = grouped.get(sec) || [];
      list.push({ areaName: entry.areaName, grade: entry.grade, content: entry.content });
      grouped.set(sec, list);
    }
    for (const [secTitle, items] of grouped.entries()) {
      const liHtml = items
        .map((it) => {
          const safeName = escapeHtmlText(it.areaName || "Tiêu chí năng lực");
          const sampleText = String(it.content || "").trim();
          const sampleHtml = sampleText
            ? `<p>${escapeHtmlText(sampleText).replace(/\r?\n/g, "<br/>")}</p>`
            : "";
          return `<li><p><strong>${safeName}:</strong> ${it.grade}/5</p>${sampleHtml}</li>`;
        })
        .join("");
      parts.push(`<p><strong>${escapeHtmlText(secTitle)}</strong></p><ul>${liHtml}</ul>`);
    }
  }
  const cleanAward = String(params.awardHtml || "").trim();
  if (cleanAward) {
    const secTitle = String(params.awardSectionTitle || "XẾP HẠNG GIẢI CỦA HỌC VIÊN").trim();
    parts.push(`<p><strong>${escapeHtmlText(secTitle)}</strong></p><div>${cleanAward}</div>`);
  }
  if (parts.length > 0) {
    return `<div style="list-style-type:circle">${parts.join("")}</div>`;
  }
  const existing = String(params.fallbackComment || "").trim();
  return existing || "<p>Đánh giá cuối khóa Buổi 14</p>";
}

function resolveGivenNameForStudentLetter(fullName: string): string {
  const tokens = String(fullName || "")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (tokens.length === 0) return "";
  return tokens[tokens.length - 1];
}

function normalizeLatestDataForCompare(raw: any): NormalizedLatestData {
  const rels = Array.isArray(raw?.relatedUrls)
    ? raw.relatedUrls
    : Array.isArray(raw?.relatedLinks)
    ? raw.relatedLinks
    : [];
  return {
    title: String(raw?.title || "").trim(),
    thumbnail: String(raw?.thumbnail || "").trim(),
    videoUrls: Array.isArray(raw?.videoUrls)
      ? raw.videoUrls.map((u: any) => String(u || "").trim()).filter(Boolean)
      : [],
    imageUrl: Array.isArray(raw?.imageUrl)
      ? raw.imageUrl.map((u: any) => String(u || "").trim()).filter(Boolean)
      : [],
    attachmentUrls: Array.isArray(raw?.attachmentUrls)
      ? raw.attachmentUrls.map((u: any) => String(u || "").trim()).filter(Boolean)
      : [],
    relatedUrls: rels
      .map((r: any) => ({
        name: String(r?.name || "").trim(),
        url: String(r?.url || "").trim(),
      }))
      .filter((r: any) => r.url.length > 0),
    comment: String(raw?.comment || "").trim(),
    rejectReason: String(raw?.rejectReason || "").trim(),
  };
}

/**
 * [F07 v3.9.33] Normalizes a URL for Read-after-Write equivalence checks while STRICTLY preserving
 * case sensitivity of path, query string, and fragment (only scheme and hostname are lowercased
 * per RFC 3986, and trailing slashes on pathname are stripped without touching case).
 */
export function normalizeSpckUrlPreservingPathCase(raw: string): string {
  const trimmed = String(raw || "").trim();
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    const cleanPath =
      parsed.pathname.length > 1
        ? parsed.pathname.replace(/\/+$/, "")
        : parsed.pathname === "/"
        ? ""
        : parsed.pathname;
    return `${parsed.protocol}//${parsed.host}${cleanPath}${parsed.search}${parsed.hash}`;
  } catch {
    return trimmed.replace(/\/+$/, "");
  }
}

function isLatestDataEquivalent(a: NormalizedLatestData, b: NormalizedLatestData): boolean {
  if (a.title !== b.title || a.comment !== b.comment || a.thumbnail !== b.thumbnail) {
    return false;
  }
  if (
    a.videoUrls.length !== b.videoUrls.length ||
    a.imageUrl.length !== b.imageUrl.length ||
    a.attachmentUrls.length !== b.attachmentUrls.length ||
    a.relatedUrls.length !== b.relatedUrls.length
  ) {
    return false;
  }
  for (let i = 0; i < a.videoUrls.length; i++) {
    if (
      normalizeSpckUrlPreservingPathCase(a.videoUrls[i]) !==
      normalizeSpckUrlPreservingPathCase(b.videoUrls[i])
    ) {
      return false;
    }
  }
  for (let i = 0; i < a.imageUrl.length; i++) {
    if (a.imageUrl[i] !== b.imageUrl[i]) return false;
  }
  for (let i = 0; i < a.attachmentUrls.length; i++) {
    if (a.attachmentUrls[i] !== b.attachmentUrls[i]) return false;
  }
  for (let i = 0; i < a.relatedUrls.length; i++) {
    const normA = normalizeSpckUrlPreservingPathCase(a.relatedUrls[i].url);
    const normB = normalizeSpckUrlPreservingPathCase(b.relatedUrls[i].url);
    if (a.relatedUrls[i].name !== b.relatedUrls[i].name || normA !== normB) {
      return false;
    }
  }
  return true;
}

function resolveSessionRecordForApiUpload(
  classId: string,
  baseRecord: SpckUploadRecord,
  sessionNumber?: SpckSessionSlotNumber
): { record: SpckUploadRecord; expectedSessionDraftVersion?: number } {
  if (sessionNumber && isValidSpckSessionSlot(sessionNumber)) {
    const sessRow = spckSessionRepo.findOne(classId, baseRecord.studentId, sessionNumber);
    if (sessRow) {
      const isSessApproved =
        sessRow.draftStatus === "APPROVED" && Boolean(sessRow.approvedContentHash);
      const isLegacyDirectApprove =
        !isSessApproved &&
        baseRecord.status === "APPROVED" &&
        Boolean(baseRecord.contentHash) &&
        !baseRecord.approvedSessionNumber;

      if (isSessApproved) {
        return {
          record: {
            ...baseRecord,
            localFolderPath: sessRow.localFolderPath ?? baseRecord.localFolderPath,
            isConfirmedByTeacher:
              sessRow.isConfirmedByTeacher ?? baseRecord.isConfirmedByTeacher,
            projectTitle: sessRow.projectTitle || baseRecord.projectTitle,
            baseProjectTitle: stripSpckSessionSuffix(
              sessRow.projectTitle || baseRecord.projectTitle
            ),
            thumbnailPath: sessRow.thumbnailPath ?? baseRecord.thumbnailPath,
            screenshotsJson: sessRow.screenshotsJson || baseRecord.screenshotsJson,
            attachmentsJson: sessRow.attachmentsJson || baseRecord.attachmentsJson,
            youtubeUrlsJson: sessRow.youtubeUrlsJson || baseRecord.youtubeUrlsJson,
            relatedLinksJson: sessRow.relatedLinksJson || baseRecord.relatedLinksJson,
            teacherComment: sessRow.teacherComment ?? baseRecord.teacherComment,
            status: "APPROVED",
            contentHash: sessRow.approvedContentHash,
            approvedSessionNumber: sessionNumber,
          },
          expectedSessionDraftVersion: sessRow.draftVersion,
        };
      }
      if (!isLegacyDirectApprove) {
        return {
          record: {
            ...baseRecord,
            localFolderPath: sessRow.localFolderPath ?? baseRecord.localFolderPath,
            isConfirmedByTeacher:
              sessRow.isConfirmedByTeacher ?? baseRecord.isConfirmedByTeacher,
            projectTitle: sessRow.projectTitle || baseRecord.projectTitle,
            baseProjectTitle: stripSpckSessionSuffix(
              sessRow.projectTitle || baseRecord.projectTitle
            ),
            thumbnailPath: sessRow.thumbnailPath ?? baseRecord.thumbnailPath,
            screenshotsJson: sessRow.screenshotsJson || baseRecord.screenshotsJson,
            attachmentsJson: sessRow.attachmentsJson || baseRecord.attachmentsJson,
            youtubeUrlsJson: sessRow.youtubeUrlsJson || baseRecord.youtubeUrlsJson,
            relatedLinksJson: sessRow.relatedLinksJson || baseRecord.relatedLinksJson,
            teacherComment: sessRow.teacherComment ?? baseRecord.teacherComment,
            status: sessRow.draftStatus,
            contentHash: "",
            approvedSessionNumber: null,
          },
          expectedSessionDraftVersion: sessRow.draftVersion,
        };
      }
    }
  }
  return { record: baseRecord };
}

function resolveCurrentVerifiedRecord(
  classId: string,
  studentId: string,
  expectedHash: string,
  sessionNumber: SpckSessionSlotNumber,
  expectedSessionDraftVersion?: number
): boolean {
  const sess = spckSessionRepo.findOne(classId, studentId, sessionNumber);
  if (expectedSessionDraftVersion !== undefined) {
    if (!sess) return false;
    if (sess.draftStatus !== "APPROVED" && sess.draftStatus !== "SAVING") {
      return false;
    }
    if (sess.draftVersion !== expectedSessionDraftVersion) {
      return false;
    }
    if (!sess.approvedContentHash || sess.approvedContentHash !== expectedHash) {
      return false;
    }
    return verifySpckSessionIntegrity(sess, sessionNumber);
  }

  if (
    sess &&
    (sess.draftStatus === "APPROVED" || sess.draftStatus === "SAVING") &&
    Boolean(sess.approvedContentHash) &&
    sess.approvedContentHash === expectedHash &&
    verifySpckSessionIntegrity(sess, sessionNumber)
  ) {
    return true;
  }

  const rec = spckUploadRepo.findOne(classId, studentId);
  if (
    sess &&
    !(
      rec &&
      (rec.status === "APPROVED" || rec.status === "SAVING") &&
      rec.contentHash === expectedHash &&
      !rec.approvedSessionNumber
    )
  ) {
    return false;
  }

  if (
    rec &&
    (rec.status === "APPROVED" || rec.status === "SAVING") &&
    rec.contentHash === expectedHash &&
    verifySpckContentIntegrity(rec) &&
    (!rec.approvedSessionNumber || rec.approvedSessionNumber === sessionNumber)
  ) {
    return true;
  }
  return false;
}

function demoteApiRecordToWaitingApproval(
  normalizedClassId: string,
  studentId: string,
  resolvedSessionNumber: number | undefined,
  errorMessage: string
): void {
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

/**
 * [LMS-4 + P2-1] Shared verification for `DeleteStudentWork` GraphQL responses.
 * Requires the returned `studentWorks.del.id` to exactly equal `requestedId` and rejects any
 * explicit non-true `isDeleted` value.
 */
function verifyDeleteStudentWorkResponse(
  delRes: any,
  requestedId: string
):
  | { ok: true; deletedId: string }
  | { ok: false; returnedDelId: string; isDeletedRaw: string } {
  const delNode = delRes?.studentWorks?.del;
  const returnedDelId = String(delNode?.id || "").trim();
  const isDeletedExplicitlyFalse =
    delNode?.isDeleted !== undefined &&
    delNode?.isDeleted !== null &&
    delNode.isDeleted !== true &&
    String(delNode.isDeleted).toLowerCase() !== "true";
  if (!returnedDelId || returnedDelId !== requestedId || isDeletedExplicitlyFalse) {
    return {
      ok: false,
      returnedDelId,
      isDeletedRaw: String(delNode?.isDeleted ?? ""),
    };
  }
  return { ok: true, deletedId: returnedDelId };
}

/**
 * Uploads approved SPCK items for Sessions 12, 13, or 14 via pure-Node GraphQL + `/api/v1/resources`
 * with exact Item 01 overwrite semantics, Item 02+ duplicate cleanup, and Read-after-Write verification.
 */
export async function upsertClassSpckViaApi(options: {
  classId: string;
  sessionNumber?: number;
  studentIds?: string[];
  lmsClassIdOverride?: string;
  graphqlEndpoint?: string;
  uploadEndpoint?: string;
  authTokenOverride?: string;
}): Promise<SpckBatchUploadResult> {
  const normalizedClassId = String(options.classId || "").trim().toUpperCase();
  const targetSessionNumber: SpckSessionSlotNumber = isValidSpckSessionSlot(
    options.sessionNumber
  )
    ? (Number(options.sessionNumber) as SpckSessionSlotNumber)
    : 14;
  assertClassHasSpckSession(normalizedClassId, targetSessionNumber, "upsertClassSpckViaApi");

  const allClassRecords = spckUploadRepo.findByClass(normalizedClassId);
  const resolvedItems = allClassRecords.map((rec) =>
    resolveSessionRecordForApiUpload(normalizedClassId, rec, targetSessionNumber)
  );
  const effectiveRecords = resolvedItems.map((it) => it.record);
  const expectedVersionByStudent = new Map<string, number | undefined>(
    resolvedItems.map((it) => [it.record.studentId, it.expectedSessionDraftVersion])
  );
  const studentsInClass = studentRepo.findByClass(normalizedClassId, false);
  const studentByIdMap = new Map(studentsInClass.map((s) => [s.studentId, s]));
  const studentNameMap = new Map(studentsInClass.map((s) => [s.studentId, s.fullName]));

  // [H05 v3.9.35] NEVER widen an explicit empty/whitespace-only `studentIds` filter to the whole session!
  const hasExplicitStudentIdsParam = options.studentIds !== undefined;
  const normalizedRequestedStudentIds = Array.isArray(options.studentIds)
    ? Array.from(
        new Set(options.studentIds.map((id) => String(id ?? "").trim()).filter(Boolean))
      )
    : [];
  if (hasExplicitStudentIdsParam && normalizedRequestedStudentIds.length === 0) {
    return {
      classId: normalizedClassId,
      sessionNumber: targetSessionNumber,
      totalRequested: 0,
      verifiedCount: 0,
      pendingVerificationCount: 0,
      failedCount: 0,
      demotedCount: 0,
      results: [],
    };
  }

  const requestedSet = hasExplicitStudentIdsParam
    ? new Set(normalizedRequestedStudentIds)
    : null;

  const targetRecords = effectiveRecords.filter((rec) => {
    if (requestedSet) return requestedSet.has(rec.studentId);
    const stu = studentByIdMap.get(rec.studentId);
    if (stu && Number(stu.isActive ?? 1) === 0) return false;
    return rec.status === "APPROVED";
  });

  const results: SpckStudentUploadSummary[] = [];
  let verifiedCount = 0;
  let pendingVerificationCount = 0;
  let failedCount = 0;
  let demotedCount = 0;

  if (requestedSet) {
    const existingIds = new Set(targetRecords.map((r) => r.studentId));
    for (const reqSid of requestedSet) {
      if (!existingIds.has(reqSid)) {
        demotedCount++;
        results.push({
          studentId: reqSid,
          fullName: studentNameMap.get(reqSid) || reqSid,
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
      sessionNumber: targetSessionNumber,
      totalRequested: totalRequestedCount,
      verifiedCount,
      pendingVerificationCount,
      failedCount,
      demotedCount,
      results,
    };
  }

  const folderUsageCount = new Map<string, number>();
  for (const r of effectiveRecords) {
    const normFolder = normalizeSpckFolderKey(r.localFolderPath);
    if (normFolder) {
      folderUsageCount.set(normFolder, (folderUsageCount.get(normFolder) || 0) + 1);
    }
  }

  const validQueue: Array<{
    record: SpckUploadRecord;
    expectedHash: string;
    expectedSessionDraftVersion?: number;
    screenshots: string[];
    attachments: string[];
    youtubeUrls: string[];
    relatedLinks: SpckRelatedLink[];
  }> = [];

  for (const rec of targetRecords) {
    const stuMeta = studentByIdMap.get(rec.studentId);
    const fullName = stuMeta?.fullName || rec.studentId;
    const normFolder = normalizeSpckFolderKey(rec.localFolderPath);

    // [I16 v3.9.36] Reject students marked inactive locally (`isActive === 0`) before any LMS write.
    if (stuMeta && Number(stuMeta.isActive ?? 1) === 0) {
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
        errorMessage: `[Active Guard] Học viên '${fullName}' đã ngừng hoạt động cục bộ (isActive = 0). Đã chặn ghi SPCK lên LMS.`,
      });
      continue;
    }

    if (normFolder && (folderUsageCount.get(normFolder) || 0) > 1) {
      demoteApiRecordToWaitingApproval(
        normalizedClassId,
        rec.studentId,
        targetSessionNumber,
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

    if (targetSessionNumber === 12 || targetSessionNumber === 13) {
      const attStatus =
        spckSessionRepo.getStudentSessionAttendanceMap(normalizedClassId, rec.studentId)[
          String(targetSessionNumber) as "12" | "13"
        ];
      if (attStatus === "ABSENT") {
        spckSessionRepo.clearAbsentStudentSessionFailure(
          normalizedClassId,
          rec.studentId,
          targetSessionNumber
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
          errorMessage: `Học viên '${fullName}' vắng mặt tại Buổi ${targetSessionNumber} trên LMS — đã bỏ qua.`,
        });
        continue;
      }
    }

    if (rec.status === "PENDING_VERIFICATION") {
      const pendingSess = spckSessionRepo.findOne(
        normalizedClassId,
        rec.studentId,
        targetSessionNumber
      );
      const pendingWorkId = String(pendingSess?.lastVerifiedLmsWorkId || "").trim();
      const pendingMsg =
        pendingSess?.lastErrorMessage ||
        rec.errorMessage ||
        `[Pending Verification] Bản ghi SPCK Buổi ${targetSessionNumber} của '${fullName}' đã được gửi lên LMS${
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

    const check = validateSpckRecordForApiUpload(rec, targetSessionNumber);
    if (!check.valid) {
      if (check.demoteToWaitingApproval) {
        demoteApiRecordToWaitingApproval(
          normalizedClassId,
          rec.studentId,
          targetSessionNumber,
          check.reason || "Cần giáo viên duyệt lại trước khi upload."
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
      expectedSessionDraftVersion: expectedVersionByStudent.get(rec.studentId),
      screenshots: check.screenshots,
      attachments: check.attachments,
      youtubeUrls: check.youtubeUrls,
      relatedLinks: check.relatedLinks,
    });
  }

  if (validQueue.length === 0) {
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

  // Resolve remote LMS class & slot context (transport errors here fall back safely to Playwright)
  const lmsClassId = await resolveTargetLmsClassId({
    classId: normalizedClassId,
    lmsClassIdOverride: options.lmsClassIdOverride,
    graphqlEndpoint: options.graphqlEndpoint,
    authTokenOverride: options.authTokenOverride,
  });
  let classDoc = await fetchClassWriteContext({
    classId: normalizedClassId,
    lmsClassId,
    graphqlEndpoint: options.graphqlEndpoint,
    authTokenOverride: options.authTokenOverride,
  });
  let slot = findSlotBySessionNumber(classDoc, targetSessionNumber);
  const initialSlotId = String(slot?._id || "").trim();
  if (!initialSlotId) {
    throw new LmsWriteStrictError(
      `[Identity Guard] Buổi #${targetSessionNumber} của lớp ${normalizedClassId} không có mã slotId hợp lệ trên LMS.`
    );
  }
  let slotId = initialSlotId;

  let anyMutationDispatched = false;

  const defaultThumbPath = path.resolve(
    process.cwd(),
    "data",
    "config",
    "default-spck-thumbnail.png"
  );

  for (let queueIdx = 0; queueIdx < validQueue.length; queueIdx++) {
    const item = validQueue[queueIdx];
    ensureQueueNotStopped();
    const {
      record,
      expectedHash,
      expectedSessionDraftVersion,
      screenshots,
      attachments,
      youtubeUrls,
      relatedLinks,
    } = item;
    const fullName = studentNameMap.get(record.studentId) || record.studentId;

    if (
      !resolveCurrentVerifiedRecord(
        normalizedClassId,
        record.studentId,
        expectedHash,
        targetSessionNumber,
        expectedSessionDraftVersion
      )
    ) {
      // Never call unguarded demoteApiRecordToWaitingApproval on integrity drift:
      // SQLite may already hold a NEWER teacher edit or re-approved version (e.g. v3 APPROVED)
      // saved during resolveTargetLmsClassId/fetchClassWriteContext or earlier students in the batch.
      failedCount++;
      results.push({
        studentId: record.studentId,
        fullName,
        status: "FAILED",
        reusedExistingItem01: false,
        clickedAddSpckButton: false,
        youtubeAddedCount: 0,
        relatedLinksAddedCount: 0,
        screenshotsUploadedCount: 0,
        attachmentsUploadedCount: 0,
        errorMessage: `[Integrity Guard] Bản ghi SPCK của '${fullName}' đã bị chỉnh sửa hoặc duyệt lại trước khi upload nên đã dừng ghi API.`,
      });
      continue;
    }

    let reusedExistingItem01 = false;
    let clickedAddSpckButton = false;
    let screenshotsUploadedCount = 0;
    let attachmentsUploadedCount = 0;
    let mutatedWork: any = null;
    let mutatedWorkId = "";
    let anyStudentMutationDispatched = false;
    let recordedUnverifiedReceipt = false;
    let inFlightDispatchedForStudent = false;

    try {
      const liveStuLocal = studentRepo.findOne(record.studentId, normalizedClassId);
      if (liveStuLocal && Number(liveStuLocal.isActive ?? 1) === 0) {
        throw new LmsWriteStrictError(
          `[Active Guard] Học viên '${fullName}' đã ngừng hoạt động cục bộ (isActive = 0). Đã chặn ghi SPCK lên LMS.`
        );
      }
      // [v3.9.39 Audit Item 10 — lms/batch] Re-verify live LMS roster & slot identity before subsequent
      // students in a multi-student batch so mid-batch deactivation/removal is blocked with 0 writes.
      if (queueIdx > 0 || anyMutationDispatched) {
        const refreshedClassDoc = await fetchClassWriteContext({
          classId: normalizedClassId,
          lmsClassId,
          graphqlEndpoint: options.graphqlEndpoint,
          authTokenOverride: options.authTokenOverride,
        });
        const refreshedSlot = findSlotBySessionNumber(refreshedClassDoc, targetSessionNumber);
        const refreshedSlotId = String(refreshedSlot?._id || "").trim();
        if (!refreshedSlotId || refreshedSlotId !== initialSlotId) {
          throw new LmsWriteStrictError(
            `[Identity Guard] Mã buổi học (slotId) đọc lại trước khi ghi SPCK cho '${fullName}' ('${
              refreshedSlotId || "(trống)"
            }') không khớp mã buổi ban đầu ('${initialSlotId}').`
          );
        }
        classDoc = refreshedClassDoc;
        slot = refreshedSlot;
        slotId = refreshedSlotId;
      }
      const lmsStudentId = resolveLmsStudentIdForRecord(
        record.studentId,
        fullName,
        classDoc,
        slot,
        normalizedClassId
      );
      assertStudentActiveInLiveClassRoster(
        lmsStudentId,
        fullName,
        classDoc,
        "ghi SPCK lên LMS"
      );

      // Prepare & upload Thumbnail*
      const rawThumbPath =
        record.thumbnailPath ||
        (screenshots.length > 0 ? screenshots[0] : "") ||
        (fs.existsSync(defaultThumbPath) ? defaultThumbPath : "");
      if (!rawThumbPath) {
        throw new LmsWriteStrictError(
          `[Path Allowlist] Thiếu ảnh Thumbnail mặc định cho học viên '${fullName}'.`
        );
      }
      const normThumbPath = await normalizeImageForLmsApi(rawThumbPath);
      const thumbRes = await uploadFileToMindxResources(normThumbPath, {
        uploadEndpoint: options.uploadEndpoint,
        authTokenOverride: options.authTokenOverride,
      });

      // Prepare & upload Screenshots (0..10; 0 photos is valid for Robotics!)
      const screenshotUrls: string[] = [];
      for (const rawShot of screenshots) {
        const normShot = await normalizeImageForLmsApi(rawShot);
        const up = await uploadFileToMindxResources(normShot, {
          uploadEndpoint: options.uploadEndpoint,
          authTokenOverride: options.authTokenOverride,
        });
        screenshotUrls.push(up.url);
        screenshotsUploadedCount++;
      }

      // Prepare & upload Attachments (0..10)
      const preparedAttachments = prepareAttachmentsForApiUpload({
        classId: normalizedClassId,
        studentId: record.studentId,
        attachments,
      });
      const attachmentUrls: string[] = [];
      for (const attPath of preparedAttachments) {
        const up = await uploadFileToMindxResources(attPath, {
          uploadEndpoint: options.uploadEndpoint,
          authTokenOverride: options.authTokenOverride,
        });
        attachmentUrls.push(up.url);
        attachmentsUploadedCount++;
      }

      const expectedTitle = (record.projectTitle || "").trim().slice(0, MAX_SPCK_TITLE_LENGTH);
      const expectedComment = (record.teacherComment || "").trim();
      const latestData = {
        title: expectedTitle,
        thumbnail: thumbRes.url,
        videoUrls: [...youtubeUrls],
        imageUrl: screenshotUrls,
        attachmentUrls,
        relatedUrls: relatedLinks.map((r) => ({ name: r.name, url: r.url })),
        comment: expectedComment,
        rejectReason: "",
      };
      const expectedNorm = normalizeLatestDataForCompare(latestData);

      const assertStillApprovedForWrite = (stageLabel: string): void => {
        const liveStuCheck = studentRepo.findOne(record.studentId, normalizedClassId);
        if (liveStuCheck && Number(liveStuCheck.isActive ?? 1) === 0) {
          throw new LmsWriteStrictError(
            `[Active Guard] Học viên '${fullName}' đã bị chuyển ngừng hoạt động (isActive = 0) ${stageLabel} nên đã dừng ghi API.`
          );
        }
        if (
          !resolveCurrentVerifiedRecord(
            normalizedClassId,
            record.studentId,
            expectedHash,
            targetSessionNumber,
            expectedSessionDraftVersion
          )
        ) {
          throw new LmsWriteStrictError(
            `[Integrity Guard] Bản ghi SPCK của '${fullName}' đã bị chỉnh sửa hoặc duyệt lại ${stageLabel} nên đã dừng ghi API.`
          );
        }
      };

      // Pre-fetch CAS check before querying LMS works
      assertStillApprovedForWrite("ngay trước khi đọc danh sách bài trên LMS");

      // [R4] Check durable write receipt BEFORE creating/updating so an unverified prior write
      // (even across app restarts & re-approvals) NEVER triggers a blind duplicate CreateStudentWork.
      const existingUnverifiedReceipt = spckLmsReceiptRepo.findUnverified(
        normalizedClassId,
        record.studentId,
        targetSessionNumber
      );

      // Query strictly scoped to (classId, classSessionId, studentId) so MindX LMS's 20-item hard cap
      // never hides an existing work (prevents duplicate CreateStudentWork on retry).
      let scopedInitialWorks: any[];
      try {
        scopedInitialWorks = await fetchStudentWorksScoped({
          lmsClassId,
          slotId,
          studentId: lmsStudentId,
          graphqlEndpoint: options.graphqlEndpoint,
          authTokenOverride: options.authTokenOverride,
        });
      } catch (initialReadErr) {
        if (isQueueStoppedError(initialReadErr)) {
          throw initialReadErr;
        }
        if (existingUnverifiedReceipt) {
          const receiptWorkId = String(existingUnverifiedReceipt.lmsWorkId || "").trim();
          const receiptIdLabel = receiptWorkId
            ? `ID ${receiptWorkId}`
            : "đang ghi dở chưa nhận phản hồi (in-flight)";
          const readReason = redactSecrets(
            initialReadErr instanceof Error ? initialReadErr.message : String(initialReadErr)
          );
          const receiptBlockMsg = `[Unverified Write Receipt] Đã tồn tại biên nhận ghi LMS chưa đối chiếu cho '${fullName}' Buổi ${targetSessionNumber} (${receiptIdLabel}), nhưng bước đọc danh sách LMS trước khi gửi gặp lỗi (${readReason}). Đã chặn gửi lại để tránh tạo bản trùng cho đến khi đối chiếu hoặc xóa buổi.`;
          spckLmsReceiptRepo.updateErrorReason(
            normalizedClassId,
            record.studentId,
            targetSessionNumber,
            receiptBlockMsg
          );
          jobLogRepo.add({
            jobId: `SPCK_${normalizedClassId}`,
            jobType: "UPLOAD_SPCK",
            classId: normalizedClassId,
            sessionId: `SESSION_${targetSessionNumber}`,
            studentId: record.studentId,
            level: "WARN",
            message: `[LMS API Write] ${receiptBlockMsg}`,
          });
          pendingVerificationCount++;
          results.push({
            studentId: record.studentId,
            fullName,
            status: "PENDING_VERIFICATION",
            reusedExistingItem01: true,
            clickedAddSpckButton: false,
            youtubeAddedCount: 0,
            relatedLinksAddedCount: 0,
            screenshotsUploadedCount,
            attachmentsUploadedCount,
            ...(receiptWorkId ? { lmsWorkId: receiptWorkId } : {}),
            errorMessage: receiptBlockMsg,
          });
          continue;
        }
        throw initialReadErr;
      }

      // Mandatory post-fetch CAS check immediately after awaiting fetchStudentWorksScoped (closes P1.2 race window)
      assertStillApprovedForWrite("trong lúc chờ đọc danh sách bài trên LMS");

      assertNoSpckSessionWorkConflicts({
        works: scopedInitialWorks,
        targetSessionNumber,
        slotId,
        targetStudentIds: new Set([lmsStudentId]),
        expectedLmsClassId: lmsClassId,
      });

      const activeForStudentSession = scopedInitialWorks
        .filter(
          (w: any) =>
            String(w?.studentId || "").trim() === lmsStudentId &&
            doesWorkMatchExpectedClassId(w, lmsClassId) &&
            doesWorkMatchTargetSpckSession(w, targetSessionNumber, slotId) &&
            !isLmsStudentWorkDeleted(w)
        )
        .sort((a: any, b: any) => Number(a?.displayOrder ?? 0) - Number(b?.displayOrder ?? 0));

      if (existingUnverifiedReceipt) {
        const receiptWorkId = String(existingUnverifiedReceipt.lmsWorkId || "").trim();
        const matchedSoleLiveReceiptWork = receiptWorkId
          ? activeForStudentSession.length === 1 &&
            String(activeForStudentSession[0]?.id || "").trim() === receiptWorkId
          : activeForStudentSession.length === 1 &&
            Boolean(String(activeForStudentSession[0]?.id || "").trim());
        if (!matchedSoleLiveReceiptWork) {
          const receiptIdLabel = receiptWorkId
            ? `ID ${receiptWorkId}`
            : "đang ghi dở chưa nhận phản hồi (in-flight)";
          const receiptBlockMsg = `[Unverified Write Receipt] Đã tồn tại biên nhận ghi LMS chưa đối chiếu cho '${fullName}' Buổi ${targetSessionNumber} (${receiptIdLabel}), nhưng danh sách đọc từ LMS không khớp duy nhất bài đã gửi (thực tế thấy ${activeForStudentSession.length} bài hoạt động). Đã chặn gửi lại để tránh tạo bản trùng cho đến khi đối chiếu hoặc xóa buổi.`;
          spckLmsReceiptRepo.updateErrorReason(
            normalizedClassId,
            record.studentId,
            targetSessionNumber,
            receiptBlockMsg
          );
          jobLogRepo.add({
            jobId: `SPCK_${normalizedClassId}`,
            jobType: "UPLOAD_SPCK",
            classId: normalizedClassId,
            sessionId: `SESSION_${targetSessionNumber}`,
            studentId: record.studentId,
            level: "WARN",
            message: `[LMS API Write] ${receiptBlockMsg}`,
          });
          pendingVerificationCount++;
          results.push({
            studentId: record.studentId,
            fullName,
            status: "PENDING_VERIFICATION",
            reusedExistingItem01: true,
            clickedAddSpckButton: false,
            youtubeAddedCount: 0,
            relatedLinksAddedCount: 0,
            screenshotsUploadedCount,
            attachmentsUploadedCount,
            ...(receiptWorkId ? { lmsWorkId: receiptWorkId } : {}),
            errorMessage: receiptBlockMsg,
          });
          continue;
        }
      }

      // [L11 v3.9.40 + P1.3 v3.9.41] Final live pre-write roster & slot verification for EVERY
      // student (including student 0) in multi-student batches (immediately after media uploads &
      // FindAllStudentWorks, right before CreateStudentWork / UpdateStudentWork) so deactivation/
      // removal/duplicate/slot-swap/duplicate-slot during uploads or list queries is blocked with
      // 0 writes, while preserving exactly 1 GetClassWriteContext call on 1-student batches.
      if (validQueue.length > 1 || anyMutationDispatched) {
        const preWriteClassDoc = await fetchClassWriteContext({
          classId: normalizedClassId,
          lmsClassId,
          graphqlEndpoint: options.graphqlEndpoint,
          authTokenOverride: options.authTokenOverride,
        });
        const preWriteSlot = findSlotBySessionNumber(preWriteClassDoc, targetSessionNumber);
        const preWriteSlotId = String(preWriteSlot?._id || "").trim();
        if (!preWriteSlotId || preWriteSlotId !== initialSlotId) {
          throw new LmsWriteStrictError(
            `[Identity Guard] Mã buổi học (slotId) đọc lại ngay trước khi ghi SPCK cho '${fullName}' ('${
              preWriteSlotId || "(trống)"
            }') không khớp mã buổi ban đầu ('${initialSlotId}').`
          );
        }
        const preWriteLmsStudentId = resolveLmsStudentIdForRecord(
          record.studentId,
          fullName,
          preWriteClassDoc,
          preWriteSlot,
          normalizedClassId
        );
        if (preWriteLmsStudentId !== lmsStudentId) {
          throw new LmsWriteStrictError(
            `[Identity Guard] Mã học viên LMS của '${fullName}' đã thay đổi ngay trước khi ghi SPCK ('${lmsStudentId}' -> '${preWriteLmsStudentId}'). Đã chặn ghi SPCK lên LMS.`
          );
        }
        assertStudentActiveInLiveClassRoster(
          preWriteLmsStudentId,
          fullName,
          preWriteClassDoc,
          "ghi SPCK lên LMS"
        );
        classDoc = preWriteClassDoc;
        slot = preWriteSlot;
        slotId = preWriteSlotId;
      }

      const primaryWork = activeForStudentSession[0];
      const duplicateWorks = activeForStudentSession.slice(1);
      // [G05 v3.9.34] Immutable snapshot of every candidate duplicate work BEFORE UpdateStudentWork,
      // so pre-delete readback can prove each duplicate is still untouched on the same class/student/session/version/content.
      const duplicateWorkSnapshots = duplicateWorks
        .map((dup: any) => {
          const id = String(dup?.id || "").trim();
          if (!id) return null;
          const rawVersion = dup?.version;
          const versionStr =
            rawVersion !== undefined &&
            rawVersion !== null &&
            String(rawVersion).trim() !== ""
              ? String(rawVersion).trim()
              : null;
          return {
            id,
            classId: String(dup?.classId || "").trim(),
            studentId: String(dup?.studentId || "").trim(),
            classSessionId: String(dup?.classSessionId || "").trim(),
            classSessionNumber: parseExplicitWorkSessionNumber(dup),
            versionStr,
            normalizedLatestData: normalizeLatestDataForCompare(dup?.latestData),
          };
        })
        .filter((item): item is NonNullable<typeof item> => item !== null);
      const alreadyMatchesSingleWork =
        Boolean(primaryWork) &&
        duplicateWorks.length === 0 &&
        doesWorkMatchExpectedClassId(primaryWork, lmsClassId) &&
        String(primaryWork?.classSessionId || "").trim() === slotId &&
        isLatestDataEquivalent(normalizeLatestDataForCompare(primaryWork?.latestData), expectedNorm);

      if (alreadyMatchesSingleWork) {
        reusedExistingItem01 = true;
        clickedAddSpckButton = false;
        mutatedWork = primaryWork;
        mutatedWorkId = String(primaryWork?.id || "").trim();
      } else if (primaryWork?.id) {
        reusedExistingItem01 = true;
        clickedAddSpckButton = false;
        assertStillApprovedForWrite("ngay trước lệnh cập nhật SPCK (UpdateStudentWork)");
        const requestedUpdateWorkId = String(primaryWork.id || "").trim();
        let updateRes: any;
        let partialUpdateError: unknown = null;
        let partialUpdateReturnedId = "";
        try {
          updateRes = await runLmsWriteGql<any>({
            query: LMS_UPDATE_STUDENT_WORK_MUTATION,
            variables: {
              payload: {
                id: requestedUpdateWorkId,
                payload: {
                  classId: lmsClassId,
                  classSessionId: slotId,
                  studentId: lmsStudentId,
                  displayOrder: 0,
                  latestData,
                },
              },
            },
            operationName: "UpdateStudentWork",
            graphqlEndpoint: options.graphqlEndpoint,
            authTokenOverride: options.authTokenOverride,
            beforeDispatch: () =>
              assertStillApprovedForWrite("ngay trước khi phát yêu cầu HTTP (UpdateStudentWork)"),
            onBeforeTransportSend: () => {
              spckLmsReceiptRepo.recordInFlight({
                classId: normalizedClassId,
                studentId: record.studentId,
                sessionNumber: targetSessionNumber,
                operation: "UPDATE",
                submittedDraftVersion: expectedSessionDraftVersion ?? null,
                submittedContentHash: expectedHash,
                errorReason: `[In-Flight Write Receipt] Đang gửi lệnh UpdateStudentWork lên LMS cho '${fullName}' Buổi ${targetSessionNumber}.`,
              });
              anyMutationDispatched = true;
              anyStudentMutationDispatched = true;
              recordedUnverifiedReceipt = true;
              inFlightDispatchedForStudent = true;
            },
          });
        } catch (updateErr) {
          const partialUpd = (updateErr as any)?.partialData?.studentWorks?.update;
          const partialUpdId = String(partialUpd?.id || "").trim();
          if (partialUpdId) {
            mutatedWork = partialUpd;
            // [A03 v3.9.32] NEVER bind a mismatched returned work ID `B` onto receipt/session!
            // Always pin the receipt to `requestedUpdateWorkId` (`A`) when `B !== A`.
            partialUpdateReturnedId = partialUpdId;
            mutatedWorkId =
              requestedUpdateWorkId && partialUpdId !== requestedUpdateWorkId
                ? requestedUpdateWorkId
                : partialUpdId;
            anyMutationDispatched = true;
            anyStudentMutationDispatched = true;
            partialUpdateError = updateErr;
          } else {
            const isDefinitePreExecRejection =
              (((updateErr as any)?.httpStatus === 400 &&
                (updateErr as any)?.isJsonGraphqlError === true &&
                (updateErr as any)?.hasData === false &&
                !(updateErr as any)?.hasNestedExecutionError) ||
                (updateErr as any)?.preExecAuthRejected === true) &&
              !(updateErr as any)?.hasPostWriteAmbiguity;
            if (isDefinitePreExecRejection && inFlightDispatchedForStudent && !existingUnverifiedReceipt) {
              spckLmsReceiptRepo.clearInFlight(
                normalizedClassId,
                record.studentId,
                targetSessionNumber
              );
              inFlightDispatchedForStudent = false;
              recordedUnverifiedReceipt = false;
            }
            throw updateErr;
          }
        }
        if (partialUpdateError) {
          const partialReason = redactSecrets(
            partialUpdateError instanceof Error
              ? partialUpdateError.message
              : String(partialUpdateError)
          );
          const hasPartialIdMismatch = Boolean(
            requestedUpdateWorkId &&
              partialUpdateReturnedId &&
              partialUpdateReturnedId !== requestedUpdateWorkId
          );
          const pinnedReceiptWorkId = hasPartialIdMismatch
            ? requestedUpdateWorkId
            : mutatedWorkId;
          const pendingMsg = hasPartialIdMismatch
            ? `[Pending Verification - Update ID Mismatch] Yêu cầu UpdateStudentWork SPCK Buổi ${targetSessionNumber} cho '${fullName}' gửi mã bài '${requestedUpdateWorkId}', nhưng phản hồi kèm lỗi (${partialReason}) lại trả về mã bài khác ('${partialUpdateReturnedId}'). Đã từ chối gắn '${partialUpdateReturnedId}', giữ nguyên biên nhận UNVERIFIED cho '${requestedUpdateWorkId}' và chặn xóa bản trùng.`
            : `[Pending Verification - Partial GraphQL Error] Phản hồi UpdateStudentWork cho '${fullName}' Buổi ${targetSessionNumber} trả kèm lỗi (${partialReason}) nhưng vẫn trả về mã bài LMS (ID ${pinnedReceiptWorkId}). Đã lưu biên nhận UNVERIFIED và chặn gửi lại để tránh ghi trùng.`;
          spckLmsReceiptRepo.recordUnverified({
            classId: normalizedClassId,
            studentId: record.studentId,
            sessionNumber: targetSessionNumber,
            lmsWorkId: pinnedReceiptWorkId,
            operation: "UPDATE",
            submittedDraftVersion: expectedSessionDraftVersion ?? null,
            submittedContentHash: expectedHash,
            errorReason: pendingMsg,
          });
          recordedUnverifiedReceipt = true;
          jobLogRepo.add({
            jobId: `SPCK_${normalizedClassId}`,
            jobType: "UPLOAD_SPCK",
            classId: normalizedClassId,
            sessionId: `SESSION_${targetSessionNumber}`,
            studentId: record.studentId,
            level: "WARN",
            message: `[LMS API Write Receipt] ${pendingMsg}`,
          });
          if (
            resolveCurrentVerifiedRecord(
              normalizedClassId,
              record.studentId,
              expectedHash,
              targetSessionNumber,
              expectedSessionDraftVersion
            )
          ) {
            spckUploadRepo.markPendingVerification(
              normalizedClassId,
              record.studentId,
              expectedHash,
              targetSessionNumber,
              pinnedReceiptWorkId,
              pendingMsg
            );
          }
          pendingVerificationCount++;
          results.push({
            studentId: record.studentId,
            fullName,
            status: "PENDING_VERIFICATION",
            reusedExistingItem01,
            clickedAddSpckButton,
            youtubeAddedCount: youtubeUrls.length,
            relatedLinksAddedCount: relatedLinks.length,
            screenshotsUploadedCount,
            attachmentsUploadedCount,
            lmsWorkId: pinnedReceiptWorkId,
            errorMessage: pendingMsg,
          });
          continue;
        }
        mutatedWork = updateRes?.studentWorks?.update || null;
        const returnedUpdateWorkId = String(mutatedWork?.id || "").trim();
        anyMutationDispatched = true;
        anyStudentMutationDispatched = true;
        // [A03 v3.9.32] Validate UpdateStudentWork returned ID BEFORE recording any receipt,
        // running duplicateWorks deletions, or entering Read-after-Write verification!
        // Reject BOTH mismatched ID (`B !== A`) AND missing/null update response (`!mutatedWork || !returnedUpdateWorkId`).
        if (
          requestedUpdateWorkId &&
          (!mutatedWork || !returnedUpdateWorkId || returnedUpdateWorkId !== requestedUpdateWorkId)
        ) {
          const updateIdMismatchMsg = `[Pending Verification - Update ID Mismatch] Yêu cầu UpdateStudentWork SPCK Buổi ${targetSessionNumber} cho '${fullName}' gửi mã bài '${requestedUpdateWorkId}', nhưng phản hồi LMS trả về mã bài không khớp ('${returnedUpdateWorkId || "(trống)"}'). Đã từ chối gắn '${returnedUpdateWorkId || "(trống)"}', chặn xóa bản trùng (0 DeleteStudentWork) và giữ nguyên biên nhận UNVERIFIED cho '${requestedUpdateWorkId}'.`;
          mutatedWorkId = requestedUpdateWorkId;
          spckLmsReceiptRepo.recordUnverified({
            classId: normalizedClassId,
            studentId: record.studentId,
            sessionNumber: targetSessionNumber,
            lmsWorkId: requestedUpdateWorkId,
            operation: "UPDATE",
            submittedDraftVersion: expectedSessionDraftVersion ?? null,
            submittedContentHash: expectedHash,
            errorReason: updateIdMismatchMsg,
          });
          recordedUnverifiedReceipt = true;
          jobLogRepo.add({
            jobId: `SPCK_${normalizedClassId}`,
            jobType: "UPLOAD_SPCK",
            classId: normalizedClassId,
            sessionId: `SESSION_${targetSessionNumber}`,
            studentId: record.studentId,
            level: "WARN",
            message: `[LMS API Write Receipt] ${updateIdMismatchMsg}`,
          });
          if (
            resolveCurrentVerifiedRecord(
              normalizedClassId,
              record.studentId,
              expectedHash,
              targetSessionNumber,
              expectedSessionDraftVersion
            )
          ) {
            spckUploadRepo.markPendingVerification(
              normalizedClassId,
              record.studentId,
              expectedHash,
              targetSessionNumber,
              requestedUpdateWorkId,
              updateIdMismatchMsg
            );
          }
          pendingVerificationCount++;
          results.push({
            studentId: record.studentId,
            fullName,
            status: "PENDING_VERIFICATION",
            reusedExistingItem01,
            clickedAddSpckButton,
            youtubeAddedCount: youtubeUrls.length,
            relatedLinksAddedCount: relatedLinks.length,
            screenshotsUploadedCount,
            attachmentsUploadedCount,
            lmsWorkId: requestedUpdateWorkId,
            errorMessage: updateIdMismatchMsg,
          });
          continue;
        }

        // [F05 + F06 v3.9.33] Validate returned `mutatedWork` ownership/class/session/deleted metadata
        // BEFORE deleting any `duplicateWorks` or proceeding to VERIFIED!
        const updateIdentityMismatches = describeMutatedWorkIdentityMismatches(mutatedWork, {
          lmsClassId,
          lmsStudentId,
          targetSessionNumber,
          slotId,
        });
        if (updateIdentityMismatches.length > 0) {
          const identityMismatchMsg = `[Pending Verification - Update Identity Mismatch] Phản hồi UpdateStudentWork SPCK Buổi ${targetSessionNumber} cho '${fullName}' (lmsWorkId=${requestedUpdateWorkId}) trả về thông tin định danh không khớp (${updateIdentityMismatches.join("; ")}). Đã chặn xóa bản trùng (0 DeleteStudentWork) và giữ nguyên biên nhận UNVERIFIED cho '${requestedUpdateWorkId}'.`;
          mutatedWorkId = requestedUpdateWorkId;
          spckLmsReceiptRepo.recordUnverified({
            classId: normalizedClassId,
            studentId: record.studentId,
            sessionNumber: targetSessionNumber,
            lmsWorkId: requestedUpdateWorkId,
            operation: "UPDATE",
            submittedDraftVersion: expectedSessionDraftVersion ?? null,
            submittedContentHash: expectedHash,
            errorReason: identityMismatchMsg,
          });
          recordedUnverifiedReceipt = true;
          jobLogRepo.add({
            jobId: `SPCK_${normalizedClassId}`,
            jobType: "UPLOAD_SPCK",
            classId: normalizedClassId,
            sessionId: `SESSION_${targetSessionNumber}`,
            studentId: record.studentId,
            level: "WARN",
            message: `[LMS API Write Receipt] ${identityMismatchMsg}`,
          });
          if (
            resolveCurrentVerifiedRecord(
              normalizedClassId,
              record.studentId,
              expectedHash,
              targetSessionNumber,
              expectedSessionDraftVersion
            )
          ) {
            spckUploadRepo.markPendingVerification(
              normalizedClassId,
              record.studentId,
              expectedHash,
              targetSessionNumber,
              requestedUpdateWorkId,
              identityMismatchMsg
            );
          }
          pendingVerificationCount++;
          results.push({
            studentId: record.studentId,
            fullName,
            status: "PENDING_VERIFICATION",
            reusedExistingItem01,
            clickedAddSpckButton,
            youtubeAddedCount: youtubeUrls.length,
            relatedLinksAddedCount: relatedLinks.length,
            screenshotsUploadedCount,
            attachmentsUploadedCount,
            lmsWorkId: requestedUpdateWorkId,
            errorMessage: identityMismatchMsg,
          });
          continue;
        }

        mutatedWorkId = returnedUpdateWorkId || requestedUpdateWorkId;
        if (mutatedWorkId) {
          spckLmsReceiptRepo.recordUnverified({
            classId: normalizedClassId,
            studentId: record.studentId,
            sessionNumber: targetSessionNumber,
            lmsWorkId: mutatedWorkId,
            operation: "UPDATE",
            submittedDraftVersion: expectedSessionDraftVersion ?? null,
            submittedContentHash: expectedHash,
          });
          recordedUnverifiedReceipt = true;
          jobLogRepo.add({
            jobId: `SPCK_${normalizedClassId}`,
            jobType: "UPLOAD_SPCK",
            classId: normalizedClassId,
            sessionId: `SESSION_${targetSessionNumber}`,
            studentId: record.studentId,
            level: "INFO",
            message: `[LMS API Write Receipt] Đã ghi nhận biên nhận UPDATE SPCK Buổi ${targetSessionNumber} cho ${fullName} (lmsWorkId=${mutatedWorkId}, draftVersion=${expectedSessionDraftVersion ?? "?"}). Đang chờ đối chiếu Read-after-Write.`,
          });
        }

        // [F06 v3.9.33 + G05 v3.9.34 + H02 v3.9.35] When duplicate works exist, NEVER delete ANY
        // duplicate until BOTH the mutation response AND a FRESH Read-after-Write immediately BEFORE
        // EACH `DeleteStudentWork` confirm primary work A (exists, non-deleted, classId/studentId/
        // session/workId, exact `expectedNorm`, stable version) AND EVERY remaining candidate duplicate
        // (exists, non-deleted, classId/studentId/session, unchanged `version` & `latestData` vs initial
        // snapshot) AND no unexpected new active works appeared!
        if (duplicateWorks.length > 0) {
          let dupAbortMsg = "";
          if (
            mutatedWork?.latestData &&
            !isLatestDataEquivalent(
              normalizeLatestDataForCompare(mutatedWork.latestData),
              expectedNorm
            )
          ) {
            dupAbortMsg = `[Pending Verification - Pre-Delete Update Content Mismatch] Phản hồi UpdateStudentWork SPCK Buổi ${targetSessionNumber} cho '${fullName}' (lmsWorkId=${mutatedWorkId}) trả về nội dung không khớp bản đã duyệt. Đã chặn xóa ${duplicateWorks.length} bản trùng (0 DeleteStudentWork) và giữ nguyên biên nhận UNVERIFIED.`;
          }

          let expectedPrimaryVersionStr: string | null =
            mutatedWork?.version !== undefined &&
            mutatedWork?.version !== null &&
            String(mutatedWork.version).trim() !== ""
              ? String(mutatedWork.version).trim()
              : null;

          const deletedDuplicateIds = new Set<string>();

          const verifyFreshStateBeforeDuplicateDelete = async (
            targetDupId: string
          ): Promise<string> => {
            let preDeleteWorks: any[] | null = null;
            try {
              preDeleteWorks = await fetchStudentWorksScoped({
                lmsClassId,
                slotId,
                studentId: lmsStudentId,
                graphqlEndpoint: options.graphqlEndpoint,
                authTokenOverride: options.authTokenOverride,
              });
            } catch (preDelReadErr) {
              if (isQueueStoppedError(preDelReadErr)) {
                throw preDelReadErr;
              }
              const preDelReason = redactSecrets(
                preDelReadErr instanceof Error
                  ? preDelReadErr.message
                  : String(preDelReadErr)
              );
              return `[Pending Verification - Pre-Delete Readback Failed] Không thể đọc đối chiếu bản chính '${mutatedWorkId}' trước khi xóa bản trùng '${targetDupId}' cho '${fullName}' Buổi ${targetSessionNumber} (${preDelReason}). Đã dừng xóa bản trùng (đã xóa ${deletedDuplicateIds.size}/${duplicateWorkSnapshots.length}) và giữ nguyên biên nhận UNVERIFIED.`;
            }

            const wrongClassBeforeDel = preDeleteWorks.find(
              (w: any) =>
                w &&
                typeof w === "object" &&
                !isLmsStudentWorkDeleted(w) &&
                (String(w.studentId || "").trim() === lmsStudentId ||
                  (mutatedWorkId && String(w.id || "").trim() === mutatedWorkId)) &&
                !doesWorkMatchExpectedClassId(w, lmsClassId)
            );
            if (wrongClassBeforeDel) {
              const actualPreDelClassId = String(wrongClassBeforeDel.classId || "").trim();
              return `[Pending Verification - Pre-Delete Class Mismatch] Đọc đối chiếu trước khi xóa bản trùng '${targetDupId}' cho '${fullName}' Buổi ${targetSessionNumber} phát hiện sản phẩm '${String(
                wrongClassBeforeDel.id || "(trống)"
              )}' có mã lớp LMS không khớp ('${actualPreDelClassId || "(trống)"}' != '${lmsClassId}'). Đã dừng xóa bản trùng và giữ nguyên biên nhận UNVERIFIED.`;
            }

            try {
              assertNoSpckSessionWorkConflicts({
                works: preDeleteWorks,
                targetSessionNumber,
                slotId,
                targetStudentIds: new Set([lmsStudentId]),
                expectedLmsClassId: lmsClassId,
              });
            } catch (conflictErr) {
              return `[Pending Verification - Pre-Delete Conflict] ${
                conflictErr instanceof Error ? conflictErr.message : String(conflictErr)
              } Đã dừng xóa bản trùng '${targetDupId}' và giữ nguyên biên nhận UNVERIFIED.`;
            }

            const preDeleteActive = preDeleteWorks.filter(
              (w: any) =>
                String(w?.studentId || "").trim() === lmsStudentId &&
                doesWorkMatchExpectedClassId(w, lmsClassId) &&
                doesWorkMatchTargetSpckSession(w, targetSessionNumber, slotId) &&
                !isLmsStudentWorkDeleted(w)
            );
            const verifiedPrimaryReadback = preDeleteActive.find(
              (w: any) => String(w?.id || "").trim() === mutatedWorkId
            );
            if (!verifiedPrimaryReadback) {
              const seenIds = preDeleteActive
                .map((w: any) => String(w?.id || "(trống)").trim())
                .join(", ");
              return `[Pending Verification - Pre-Delete Primary ID Mismatch] Bước đọc đối chiếu trước khi xóa bản trùng '${targetDupId}' cho '${fullName}' Buổi ${targetSessionNumber} không tìm thấy bản chính '${mutatedWorkId}' (các mã đọc được: ${seenIds || "(trống)"}). Đã dừng xóa bản trùng và giữ nguyên biên nhận UNVERIFIED cho '${mutatedWorkId}'.`;
            }

            const primaryRawVer = verifiedPrimaryReadback?.version;
            const primaryLiveVerStr =
              primaryRawVer !== undefined &&
              primaryRawVer !== null &&
              String(primaryRawVer).trim() !== ""
                ? String(primaryRawVer).trim()
                : null;
            if (expectedPrimaryVersionStr === null && primaryLiveVerStr !== null) {
              expectedPrimaryVersionStr = primaryLiveVerStr;
            } else if (
              expectedPrimaryVersionStr !== null &&
              primaryLiveVerStr !== expectedPrimaryVersionStr
            ) {
              return `[Pending Verification - Pre-Delete Primary Version Drift] Bản chính '${mutatedWorkId}' của '${fullName}' Buổi ${targetSessionNumber} vừa thay đổi phiên bản trên LMS (version '${expectedPrimaryVersionStr}' -> '${
                primaryLiveVerStr ?? "(trống)"
              }') trước khi xóa bản trùng '${targetDupId}'. Đã dừng xóa bản trùng và giữ nguyên biên nhận UNVERIFIED.`;
            }

            const primaryActualNorm = normalizeLatestDataForCompare(
              verifiedPrimaryReadback.latestData
            );
            if (!isLatestDataEquivalent(primaryActualNorm, expectedNorm)) {
              return `[Pending Verification - Pre-Delete Primary Content Mismatch] Nội dung bản chính '${mutatedWorkId}' đọc lại từ LMS cho '${fullName}' Buổi ${targetSessionNumber} không khớp 100% với bản đã duyệt trước khi xóa bản trùng '${targetDupId}'. Đã dừng xóa bản trùng và giữ nguyên biên nhận UNVERIFIED.`;
            }

            const preDeleteById = new Map<string, any>();
            for (const w of preDeleteWorks) {
              const wid = String(w?.id || "").trim();
              if (wid && !preDeleteById.has(wid)) {
                preDeleteById.set(wid, w);
              }
            }

            // Re-verify already-deleted duplicates have not reappeared as active
            for (const doneDupId of deletedDuplicateIds) {
              const maybeReappeared = preDeleteById.get(doneDupId);
              if (maybeReappeared && !isLmsStudentWorkDeleted(maybeReappeared)) {
                return `[Pending Verification - Pre-Delete Duplicate Drift] Bản trùng đã xóa '${doneDupId}' xuất hiện lại ở trạng thái hoạt động trước khi xóa bản trùng '${targetDupId}'. Đã dừng xóa bản trùng và giữ nguyên biên nhận UNVERIFIED.`;
              }
            }

            // [G05 + H02] Re-verify EVERY remaining not-yet-deleted candidate duplicate against
            // this fresh readback BEFORE issuing `DeleteStudentWork(targetDupId)`!
            for (const remSnap of duplicateWorkSnapshots) {
              if (!remSnap.id || remSnap.id === mutatedWorkId || deletedDuplicateIds.has(remSnap.id)) {
                continue;
              }
              const liveDup = preDeleteById.get(remSnap.id);
              if (!liveDup) {
                return `[Pending Verification - Pre-Delete Duplicate Drift] Bản trùng '${remSnap.id}' của '${fullName}' Buổi ${targetSessionNumber} không còn xuất hiện trong kết quả đọc đối chiếu mới nhất (có thể đã đổi học viên, đổi lớp hoặc bị thay đổi đồng thời). Đã dừng xóa bản trùng '${targetDupId}' và giữ nguyên biên nhận UNVERIFIED.`;
              }
              if (isLmsStudentWorkDeleted(liveDup)) {
                return `[Pending Verification - Pre-Delete Duplicate Drift] Bản trùng '${remSnap.id}' của '${fullName}' Buổi ${targetSessionNumber} đã chuyển trạng thái xóa mềm (isDeleted=${String(
                  liveDup.isDeleted
                )}). Đã dừng xóa bản trùng '${targetDupId}' và giữ nguyên biên nhận UNVERIFIED.`;
              }
              const liveDupClassId = String(liveDup.classId || "").trim();
              if (!doesWorkMatchExpectedClassId(liveDup, lmsClassId)) {
                return `[Pending Verification - Pre-Delete Duplicate Drift] Bản trùng '${remSnap.id}' của '${fullName}' Buổi ${targetSessionNumber} có mã lớp LMS không khớp ('${
                  liveDupClassId || "(trống)"
                }' != '${lmsClassId}'). Đã dừng xóa bản trùng '${targetDupId}' và giữ nguyên biên nhận UNVERIFIED.`;
              }
              const liveDupStudentId = String(liveDup.studentId || "").trim();
              if (liveDupStudentId !== lmsStudentId) {
                return `[Pending Verification - Pre-Delete Duplicate Drift] Bản trùng '${remSnap.id}' đã đổi chủ sở hữu học viên ('${
                  liveDupStudentId || "(trống)"
                }' != '${lmsStudentId}'). Đã dừng xóa bản trùng '${targetDupId}' và giữ nguyên biên nhận UNVERIFIED.`;
              }
              if (!doesWorkMatchTargetSpckSession(liveDup, targetSessionNumber, slotId)) {
                return `[Pending Verification - Pre-Delete Duplicate Drift] Bản trùng '${remSnap.id}' của '${fullName}' không còn thuộc Buổi ${targetSessionNumber} (hiện tại: classSessionNumber=${String(
                  liveDup.classSessionNumber ?? "null"
                )}, classSessionId='${String(
                  liveDup.classSessionId ?? ""
                )}'). Đã dừng xóa bản trùng '${targetDupId}' và giữ nguyên biên nhận UNVERIFIED.`;
              }
              const liveRawVer = liveDup?.version;
              const liveVersionStr =
                liveRawVer !== undefined &&
                liveRawVer !== null &&
                String(liveRawVer).trim() !== ""
                  ? String(liveRawVer).trim()
                  : null;
              if (
                (remSnap.versionStr !== null && liveVersionStr !== remSnap.versionStr) ||
                (remSnap.versionStr === null && liveVersionStr !== null)
              ) {
                return `[Pending Verification - Pre-Delete Duplicate Drift] Bản trùng '${remSnap.id}' của '${fullName}' Buổi ${targetSessionNumber} vừa thay đổi phiên bản trên LMS (version '${
                  remSnap.versionStr ?? "(trống)"
                }' -> '${
                  liveVersionStr ?? "(trống)"
                }'). Đã dừng xóa bản trùng '${targetDupId}' và giữ nguyên biên nhận UNVERIFIED.`;
              }
              const liveDupNorm = normalizeLatestDataForCompare(liveDup.latestData);
              if (
                !isLatestDataEquivalent(liveDupNorm, remSnap.normalizedLatestData) ||
                liveDupNorm.rejectReason !== remSnap.normalizedLatestData.rejectReason
              ) {
                return `[Pending Verification - Pre-Delete Duplicate Drift] Nội dung bản trùng '${remSnap.id}' của '${fullName}' Buổi ${targetSessionNumber} vừa bị thay đổi trên LMS (tiêu đề '${remSnap.normalizedLatestData.title}' -> '${liveDupNorm.title}'). Đã dừng xóa bản trùng '${targetDupId}' và giữ nguyên biên nhận UNVERIFIED.`;
              }
            }

            const expectedActiveIdSet = new Set<string>([
              mutatedWorkId,
              ...duplicateWorkSnapshots
                .filter((s) => s.id && s.id !== mutatedWorkId && !deletedDuplicateIds.has(s.id))
                .map((s) => s.id),
            ]);
            const unexpectedNewActive = preDeleteActive.filter((w: any) => {
              const wid = String(w?.id || "").trim();
              return !wid || !expectedActiveIdSet.has(wid);
            });
            if (unexpectedNewActive.length > 0) {
              const extraIds = unexpectedNewActive
                .map((w: any) => String(w?.id || "(trống)").trim())
                .join(", ");
              return `[Pending Verification - Pre-Delete Duplicate Drift] Phát hiện thêm ${unexpectedNewActive.length} bản ghi SPCK mới (${extraIds}) trên Buổi ${targetSessionNumber} cho '${fullName}' trước khi xóa bản trùng '${targetDupId}'. Đã dừng xóa bản trùng và giữ nguyên biên nhận UNVERIFIED.`;
            }

            return "";
          };

          if (!dupAbortMsg) {
            for (const dupSnap of duplicateWorkSnapshots) {
              const requestedDupId = dupSnap.id;
              if (!requestedDupId || requestedDupId === mutatedWorkId) {
                continue;
              }
              assertStillApprovedForWrite(
                "ngay trước bước đọc đối chiếu và dọn bản ghi SPCK trùng (DeleteStudentWork)"
              );
              const stepBlockMsg = await verifyFreshStateBeforeDuplicateDelete(requestedDupId);
              if (stepBlockMsg) {
                dupAbortMsg = stepBlockMsg;
                break;
              }
              assertStillApprovedForWrite("ngay trước lệnh dọn bản ghi SPCK trùng (DeleteStudentWork)");
              const dupDelRes = await runLmsWriteGql<any>({
                query: LMS_DELETE_STUDENT_WORK_MUTATION,
                variables: { payload: { id: requestedDupId } },
                operationName: "DeleteStudentWork",
                graphqlEndpoint: options.graphqlEndpoint,
                authTokenOverride: options.authTokenOverride,
                beforeDispatch: () =>
                  assertStillApprovedForWrite(
                    "ngay trước khi phát yêu cầu HTTP (DeleteStudentWork)"
                  ),
              });
              const dupDelCheck = verifyDeleteStudentWorkResponse(dupDelRes, requestedDupId);
              if (!dupDelCheck.ok) {
                dupAbortMsg = `[Pending Verification - Duplicate Cleanup Mismatch] Đã cập nhật SPCK Buổi ${targetSessionNumber} cho '${fullName}' (lmsWorkId=${mutatedWorkId}), nhưng lệnh dọn bản trùng DeleteStudentWork('${requestedDupId}') không xác nhận đúng mã (phản hồi del.id='${dupDelCheck.returnedDelId || "(trống)"}', isDeleted='${dupDelCheck.isDeletedRaw}'). Giữ nguyên biên nhận UNVERIFIED và chặn đánh dấu VERIFIED.`;
                break;
              }
              deletedDuplicateIds.add(requestedDupId);
            }
          }

          if (dupAbortMsg) {
            spckLmsReceiptRepo.updateErrorReason(
              normalizedClassId,
              record.studentId,
              targetSessionNumber,
              dupAbortMsg
            );
            jobLogRepo.add({
              jobId: `SPCK_${normalizedClassId}`,
              jobType: "UPLOAD_SPCK",
              classId: normalizedClassId,
              sessionId: `SESSION_${targetSessionNumber}`,
              studentId: record.studentId,
              level: "WARN",
              message: `[LMS API Write Receipt] ${dupAbortMsg}`,
            });
            if (
              resolveCurrentVerifiedRecord(
                normalizedClassId,
                record.studentId,
                expectedHash,
                targetSessionNumber,
                expectedSessionDraftVersion
              )
            ) {
              spckUploadRepo.markPendingVerification(
                normalizedClassId,
                record.studentId,
                expectedHash,
                targetSessionNumber,
                mutatedWorkId || null,
                dupAbortMsg
              );
            }
            pendingVerificationCount++;
            results.push({
              studentId: record.studentId,
              fullName,
              status: "PENDING_VERIFICATION",
              reusedExistingItem01,
              clickedAddSpckButton,
              youtubeAddedCount: youtubeUrls.length,
              relatedLinksAddedCount: relatedLinks.length,
              screenshotsUploadedCount,
              attachmentsUploadedCount,
              ...(mutatedWorkId ? { lmsWorkId: mutatedWorkId } : {}),
              errorMessage: dupAbortMsg,
            });
            continue;
          }
        }
      } else {
        reusedExistingItem01 = false;
        clickedAddSpckButton = true;
        assertStillApprovedForWrite("ngay trước lệnh tạo mới SPCK (CreateStudentWork)");
        let createRes: any;
        let partialCreateError: unknown = null;
        try {
          createRes = await runLmsWriteGql<any>({
            query: LMS_CREATE_STUDENT_WORK_MUTATION,
            variables: {
              payload: {
                classId: lmsClassId,
                classSessionId: slotId,
                classSessionNumber: targetSessionNumber,
                studentId: lmsStudentId,
                displayOrder: 0,
                latestData,
              },
            },
            operationName: "CreateStudentWork",
            graphqlEndpoint: options.graphqlEndpoint,
            authTokenOverride: options.authTokenOverride,
            beforeDispatch: () =>
              assertStillApprovedForWrite("ngay trước khi phát yêu cầu HTTP (CreateStudentWork)"),
            onBeforeTransportSend: () => {
              spckLmsReceiptRepo.recordInFlight({
                classId: normalizedClassId,
                studentId: record.studentId,
                sessionNumber: targetSessionNumber,
                operation: "CREATE",
                submittedDraftVersion: expectedSessionDraftVersion ?? null,
                submittedContentHash: expectedHash,
                errorReason: `[In-Flight Write Receipt] Đang gửi lệnh CreateStudentWork lên LMS cho '${fullName}' Buổi ${targetSessionNumber}.`,
              });
              anyMutationDispatched = true;
              anyStudentMutationDispatched = true;
              recordedUnverifiedReceipt = true;
              inFlightDispatchedForStudent = true;
            },
          });
        } catch (createErr) {
          const partialCreated = (createErr as any)?.partialData?.studentWorks?.create;
          const partialCreatedId = String(partialCreated?.id || "").trim();
          if (partialCreatedId) {
            mutatedWork = partialCreated;
            mutatedWorkId = partialCreatedId;
            anyMutationDispatched = true;
            anyStudentMutationDispatched = true;
            partialCreateError = createErr;
          } else {
            const isDefinitePreExecRejection =
              (((createErr as any)?.httpStatus === 400 &&
                (createErr as any)?.isJsonGraphqlError === true &&
                (createErr as any)?.hasData === false &&
                !(createErr as any)?.hasNestedExecutionError) ||
                (createErr as any)?.preExecAuthRejected === true) &&
              !(createErr as any)?.hasPostWriteAmbiguity;
            if (isDefinitePreExecRejection && inFlightDispatchedForStudent && !existingUnverifiedReceipt) {
              spckLmsReceiptRepo.clearInFlight(
                normalizedClassId,
                record.studentId,
                targetSessionNumber
              );
              inFlightDispatchedForStudent = false;
              recordedUnverifiedReceipt = false;
            }
            throw createErr;
          }
        }
        if (partialCreateError) {
          const partialReason = redactSecrets(
            partialCreateError instanceof Error
              ? partialCreateError.message
              : String(partialCreateError)
          );
          const pendingMsg = `[Pending Verification - Partial GraphQL Error] Phản hồi CreateStudentWork cho '${fullName}' Buổi ${targetSessionNumber} trả kèm lỗi (${partialReason}) nhưng vẫn trả về mã bài LMS (ID ${mutatedWorkId}). Đã lưu biên nhận UNVERIFIED và chặn gửi lại để tránh tạo bản trùng.`;
          spckLmsReceiptRepo.recordUnverified({
            classId: normalizedClassId,
            studentId: record.studentId,
            sessionNumber: targetSessionNumber,
            lmsWorkId: mutatedWorkId,
            operation: "CREATE",
            submittedDraftVersion: expectedSessionDraftVersion ?? null,
            submittedContentHash: expectedHash,
            errorReason: pendingMsg,
          });
          recordedUnverifiedReceipt = true;
          jobLogRepo.add({
            jobId: `SPCK_${normalizedClassId}`,
            jobType: "UPLOAD_SPCK",
            classId: normalizedClassId,
            sessionId: `SESSION_${targetSessionNumber}`,
            studentId: record.studentId,
            level: "WARN",
            message: `[LMS API Write Receipt] ${pendingMsg}`,
          });
          if (
            resolveCurrentVerifiedRecord(
              normalizedClassId,
              record.studentId,
              expectedHash,
              targetSessionNumber,
              expectedSessionDraftVersion
            )
          ) {
            spckUploadRepo.markPendingVerification(
              normalizedClassId,
              record.studentId,
              expectedHash,
              targetSessionNumber,
              mutatedWorkId,
              pendingMsg
            );
          }
          pendingVerificationCount++;
          results.push({
            studentId: record.studentId,
            fullName,
            status: "PENDING_VERIFICATION",
            reusedExistingItem01,
            clickedAddSpckButton,
            youtubeAddedCount: youtubeUrls.length,
            relatedLinksAddedCount: relatedLinks.length,
            screenshotsUploadedCount,
            attachmentsUploadedCount,
            lmsWorkId: mutatedWorkId,
            errorMessage: pendingMsg,
          });
          continue;
        }
        mutatedWork = createRes?.studentWorks?.create || null;
        mutatedWorkId = String(mutatedWork?.id || "").trim();
        anyMutationDispatched = true;
        anyStudentMutationDispatched = true;
        if (!mutatedWorkId) {
          const missingCreateIdMsg = `[Pending Verification - Missing Created Work ID] Phản hồi CreateStudentWork SPCK Buổi ${targetSessionNumber} cho '${fullName}' không trả về mã bài LMS (id trống/null). Đã giữ nguyên biên nhận in-flight UNVERIFIED và từ chối đánh dấu VERIFIED.`;
          spckLmsReceiptRepo.updateErrorReason(
            normalizedClassId,
            record.studentId,
            targetSessionNumber,
            missingCreateIdMsg
          );
          jobLogRepo.add({
            jobId: `SPCK_${normalizedClassId}`,
            jobType: "UPLOAD_SPCK",
            classId: normalizedClassId,
            sessionId: `SESSION_${targetSessionNumber}`,
            studentId: record.studentId,
            level: "WARN",
            message: `[LMS API Write Receipt] ${missingCreateIdMsg}`,
          });
          if (
            resolveCurrentVerifiedRecord(
              normalizedClassId,
              record.studentId,
              expectedHash,
              targetSessionNumber,
              expectedSessionDraftVersion
            )
          ) {
            spckUploadRepo.markPendingVerification(
              normalizedClassId,
              record.studentId,
              expectedHash,
              targetSessionNumber,
              null,
              missingCreateIdMsg
            );
          }
          pendingVerificationCount++;
          results.push({
            studentId: record.studentId,
            fullName,
            status: "PENDING_VERIFICATION",
            reusedExistingItem01,
            clickedAddSpckButton,
            youtubeAddedCount: youtubeUrls.length,
            relatedLinksAddedCount: relatedLinks.length,
            screenshotsUploadedCount,
            attachmentsUploadedCount,
            errorMessage: missingCreateIdMsg,
          });
          continue;
        }
        // [F05 v3.9.33] Validate CreateStudentWork returned work identity (classId/studentId/session/deleted)
        // BEFORE binding the returned work ID onto receipt/session!
        const createIdentityMismatches = describeMutatedWorkIdentityMismatches(mutatedWork, {
          lmsClassId,
          lmsStudentId,
          targetSessionNumber,
          slotId,
        });
        if (createIdentityMismatches.length > 0) {
          const createIdMismatchMsg = `[Pending Verification - Create Identity Mismatch] Phản hồi CreateStudentWork SPCK Buổi ${targetSessionNumber} cho '${fullName}' trả về bản ghi '${mutatedWorkId}' không khớp định danh mục tiêu (${createIdentityMismatches.join("; ")}). Đã từ chối gắn mã bài và giữ nguyên biên nhận in-flight UNVERIFIED.`;
          spckLmsReceiptRepo.updateErrorReason(
            normalizedClassId,
            record.studentId,
            targetSessionNumber,
            createIdMismatchMsg
          );
          jobLogRepo.add({
            jobId: `SPCK_${normalizedClassId}`,
            jobType: "UPLOAD_SPCK",
            classId: normalizedClassId,
            sessionId: `SESSION_${targetSessionNumber}`,
            studentId: record.studentId,
            level: "WARN",
            message: `[LMS API Write Receipt] ${createIdMismatchMsg}`,
          });
          if (
            resolveCurrentVerifiedRecord(
              normalizedClassId,
              record.studentId,
              expectedHash,
              targetSessionNumber,
              expectedSessionDraftVersion
            )
          ) {
            spckUploadRepo.markPendingVerification(
              normalizedClassId,
              record.studentId,
              expectedHash,
              targetSessionNumber,
              null,
              createIdMismatchMsg
            );
          }
          pendingVerificationCount++;
          results.push({
            studentId: record.studentId,
            fullName,
            status: "PENDING_VERIFICATION",
            reusedExistingItem01,
            clickedAddSpckButton,
            youtubeAddedCount: youtubeUrls.length,
            relatedLinksAddedCount: relatedLinks.length,
            screenshotsUploadedCount,
            attachmentsUploadedCount,
            errorMessage: createIdMismatchMsg,
          });
          continue;
        }
        if (mutatedWorkId) {
          spckLmsReceiptRepo.recordUnverified({
            classId: normalizedClassId,
            studentId: record.studentId,
            sessionNumber: targetSessionNumber,
            lmsWorkId: mutatedWorkId,
            operation: "CREATE",
            submittedDraftVersion: expectedSessionDraftVersion ?? null,
            submittedContentHash: expectedHash,
          });
          recordedUnverifiedReceipt = true;
          jobLogRepo.add({
            jobId: `SPCK_${normalizedClassId}`,
            jobType: "UPLOAD_SPCK",
            classId: normalizedClassId,
            sessionId: `SESSION_${targetSessionNumber}`,
            studentId: record.studentId,
            level: "INFO",
            message: `[LMS API Write Receipt] Đã ghi nhận biên nhận CREATE SPCK Buổi ${targetSessionNumber} cho ${fullName} (lmsWorkId=${mutatedWorkId}, draftVersion=${expectedSessionDraftVersion ?? "?"}). Đang chờ đối chiếu Read-after-Write.`,
          });
        }
      }

      // Mandatory Read-after-Write GraphQL Verification (includes unscoped student check + conflict detection)
      const hasConfirmedMutationPayload = Boolean(
        anyStudentMutationDispatched &&
          mutatedWorkId &&
          (!mutatedWork?.latestData ||
            isLatestDataEquivalent(
              normalizeLatestDataForCompare(mutatedWork.latestData),
              expectedNorm
            ))
      );

      let scopedVerifyWorks: any[] | null = null;
      let verifyCapError: LmsWriteStrictError | null = null;
      let unscopedReadError: unknown = null;
      try {
        scopedVerifyWorks = await fetchStudentWorksScoped({
          lmsClassId,
          slotId,
          studentId: lmsStudentId,
          graphqlEndpoint: options.graphqlEndpoint,
          authTokenOverride: options.authTokenOverride,
        });
      } catch (verifyErr) {
        if (isQueueStoppedError(verifyErr)) {
          throw verifyErr;
        }
        const isCapStrict =
          anyStudentMutationDispatched &&
          verifyErr instanceof LmsWriteStrictError &&
          verifyErr.isHardCapTruncation;
        const isOtherStrictError =
          verifyErr instanceof LmsWriteStrictError && !verifyErr.isHardCapTruncation;
        if (isCapStrict) {
          verifyCapError = verifyErr;
        } else if (!isOtherStrictError && hasConfirmedMutationPayload) {
          // B6: Mutation ALREADY committed on LMS with confirmed `mutatedWorkId`, and only post-write
          // readback hit a network/GraphQL/payload error — fall through to targeted verification / PENDING_VERIFICATION
          // instead of recording `FAILED` and losing `mutatedWorkId`.
          unscopedReadError = verifyErr;
        } else {
          throw verifyErr;
        }
      }

      if ((verifyCapError || unscopedReadError) && anyStudentMutationDispatched) {
        // A1.1 + B6: Write succeeded on LMS, but full unscoped Read-after-Write could not complete
        // (20-item hard cap OR transient GraphQL/network read error). Attempt targeted slot-scoped read
        // verification; NEVER fake VERIFIED and NEVER lose `mutatedWorkId` on a read error — persist
        // PENDING_VERIFICATION (while still throwing strict FAILED on genuine ID/content/count mismatches).
        let confirmedWorkId = "";
        let slotVerifiedOnTarget = false;
        let slotReadFallbackReason = "";

        try {
          const slotVerifyData = await runLmsWriteGql<any>({
            query: LMS_FIND_ALL_STUDENT_WORKS_FULL_QUERY,
            variables: {
              classId: lmsClassId,
              classSessionId: slotId,
              studentId: lmsStudentId,
            },
            operationName: "FindAllStudentWorks",
            graphqlEndpoint: options.graphqlEndpoint,
            authTokenOverride: options.authTokenOverride,
          });
          const slotVerifyRaw = slotVerifyData?.findAllStudentWorks?.data;
          if (!Array.isArray(slotVerifyRaw)) {
            if (hasConfirmedMutationPayload) {
              confirmedWorkId = mutatedWorkId;
              slotReadFallbackReason = "Phản hồi đối chiếu theo buổi không hợp lệ (không phải mảng).";
            } else {
              throw new LmsWriteStrictError(
                `[Read-after-Write] Phản hồi đối chiếu theo buổi sau khi ghi SPCK cho '${fullName}' không hợp lệ.`
              );
            }
          } else if (slotVerifyRaw.length < LMS_STUDENT_WORKS_HARD_CAP) {
            assertNoSpckSessionWorkConflicts({
              works: slotVerifyRaw,
              targetSessionNumber,
              slotId,
              targetStudentIds: new Set([lmsStudentId]),
              expectedLmsClassId: lmsClassId,
            });
            const slotActive = slotVerifyRaw.filter(
              (w: any) =>
                String(w?.studentId || "").trim() === lmsStudentId &&
                doesWorkMatchExpectedClassId(w, lmsClassId) &&
                doesWorkMatchTargetSpckSession(w, targetSessionNumber, slotId) &&
                !isLmsStudentWorkDeleted(w)
            );
            if (slotActive.length !== 1) {
              throw new LmsWriteStrictError(
                `[Read-after-Write] Đối chiếu theo Buổi ${targetSessionNumber} sau khi ghi cho '${fullName}' mong đợi 1 bài hoạt động, thực tế có ${slotActive.length}.`
              );
            }
            const slotWorkId = String(slotActive[0]?.id || "").trim();
            if (mutatedWorkId && slotWorkId && slotWorkId !== mutatedWorkId) {
              throw new LmsWriteStrictError(
                `[Read-after-Write] Mã bài đọc lại theo Buổi ${targetSessionNumber} ('${slotWorkId}') không khớp mã bài vừa ghi ('${mutatedWorkId}') cho '${fullName}'.`
              );
            }
            const slotActualNorm = normalizeLatestDataForCompare(slotActive[0]?.latestData);
            if (!isLatestDataEquivalent(slotActualNorm, expectedNorm)) {
              throw new LmsWriteStrictError(
                `[Read-after-Write] Dữ liệu SPCK đọc lại theo Buổi ${targetSessionNumber} của '${fullName}' không khớp 100% với bản đã duyệt.`
              );
            }
            confirmedWorkId = slotWorkId || mutatedWorkId;
            slotVerifiedOnTarget = true;
          } else if (hasConfirmedMutationPayload) {
            confirmedWorkId = mutatedWorkId;
          } else {
            throw verifyCapError || unscopedReadError;
          }
        } catch (slotReadErr) {
          if (isQueueStoppedError(slotReadErr)) {
            throw slotReadErr;
          }
          // Preserve strict failures for genuine Read-after-Write mismatches (count/ID/content/conflict)
          if (
            slotReadErr instanceof LmsWriteStrictError &&
            !slotReadErr.isHardCapTruncation
          ) {
            throw slotReadErr;
          }
          if (!hasConfirmedMutationPayload) {
            throw slotReadErr;
          }
          confirmedWorkId = mutatedWorkId;
          slotReadFallbackReason =
            slotReadErr instanceof Error ? slotReadErr.message : String(slotReadErr);
        }

        assertStillApprovedForWrite("ngay trước khi đánh dấu PENDING_VERIFICATION");
        const unscopedReason = unscopedReadError
          ? redactSecrets(
              unscopedReadError instanceof Error
                ? unscopedReadError.message
                : String(unscopedReadError)
            )
          : "";
        const slotReason = slotReadFallbackReason ? redactSecrets(slotReadFallbackReason) : "";
        let pendingMsg: string;
        if (slotReason) {
          pendingMsg = `[Pending Verification] Đã gửi SPCK Buổi ${targetSessionNumber} lên LMS thành công${
            confirmedWorkId ? ` (ID ${confirmedWorkId})` : ""
          }, nhưng bước đọc đối chiếu sau ghi gặp lỗi (${slotReason}). Cần đối chiếu thủ công trên LMS trước khi gửi lại để tránh tạo bản trùng.`;
        } else if (unscopedReason) {
          pendingMsg = `[Pending Verification] Đã gửi SPCK Buổi ${targetSessionNumber} lên LMS${
            confirmedWorkId ? ` (ID ${confirmedWorkId})` : ""
          }${
            slotVerifiedOnTarget ? " và khớp nội dung trên buổi đích" : ""
          }, nhưng đọc đối chiếu toàn khóa gặp lỗi (${unscopedReason}). Cần đối chiếu thủ công trên LMS.`;
        } else {
          pendingMsg = `[Pending Verification] Đã gửi SPCK Buổi ${targetSessionNumber} lên LMS${
            confirmedWorkId ? ` (ID ${confirmedWorkId})` : ""
          }${
            slotVerifiedOnTarget ? " và khớp nội dung trên buổi đích" : ""
          }, nhưng cần đối chiếu thủ công do vượt trần ${LMS_STUDENT_WORKS_HARD_CAP} bản ghi (không thể quét toàn khóa để loại trừ bản trùng thiếu classSessionId).`;
        }

        const markPendingRes = spckUploadRepo.markPendingVerification(
          normalizedClassId,
          record.studentId,
          expectedHash,
          targetSessionNumber,
          confirmedWorkId || null,
          pendingMsg
        );
        if (markPendingRes.changes === 0) {
          throw new LmsWriteStrictError(
            `[Integrity Guard] Bản ghi SPCK của '${record.studentId}' đã bị chỉnh sửa trong lúc ghi API nên không đánh dấu PENDING_VERIFICATION.`
          );
        }
        if (confirmedWorkId) {
          spckLmsReceiptRepo.updateErrorReason(
            normalizedClassId,
            record.studentId,
            targetSessionNumber,
            pendingMsg
          );
        }

        jobLogRepo.add({
          jobId: `SPCK_${normalizedClassId}`,
          jobType: "UPLOAD_SPCK",
          classId: normalizedClassId,
          sessionId: `SESSION_${targetSessionNumber}`,
          studentId: record.studentId,
          level: "WARN",
          message: `[LMS API Write] ${pendingMsg}`,
        });

        pendingVerificationCount++;
        results.push({
          studentId: record.studentId,
          fullName,
          status: "PENDING_VERIFICATION",
          reusedExistingItem01,
          clickedAddSpckButton,
          youtubeAddedCount: youtubeUrls.length,
          relatedLinksAddedCount: relatedLinks.length,
          screenshotsUploadedCount,
          attachmentsUploadedCount,
          ...(confirmedWorkId ? { lmsWorkId: confirmedWorkId } : {}),
          errorMessage: pendingMsg,
        });
        continue;
      }

      // [F05 v3.9.33 + G12 v3.9.34] Post-write Read-after-Write missing or mismatched classId MUST
      // park in PENDING_VERIFICATION and preserve the UNVERIFIED receipt (NEVER mark VERIFIED!).
      if (anyStudentMutationDispatched) {
        const readbackWrongClassWork = (scopedVerifyWorks || []).find(
          (w: any) =>
            w &&
            typeof w === "object" &&
            !isLmsStudentWorkDeleted(w) &&
            (String(w.studentId || "").trim() === lmsStudentId ||
              (mutatedWorkId && String(w.id || "").trim() === mutatedWorkId)) &&
            !doesWorkMatchExpectedClassId(w, lmsClassId)
        );
        if (readbackWrongClassWork) {
          const actualReadClassId = String(readbackWrongClassWork.classId || "").trim();
          const classMismatchMsg = `[Pending Verification - Readback Class Mismatch] Đã ghi SPCK Buổi ${targetSessionNumber} cho '${fullName}'${
            mutatedWorkId ? ` (lmsWorkId=${mutatedWorkId})` : ""
          }, nhưng bước đọc đối chiếu Read-after-Write trả về bản ghi '${String(
            readbackWrongClassWork.id || "(trống)"
          )}' ${
            actualReadClassId
              ? `mang mã lớp LMS khác ('${actualReadClassId}' != '${lmsClassId}')`
              : `thiếu mã lớp LMS (classId trống; mong đợi '${lmsClassId}')`
          }. Giữ nguyên biên nhận UNVERIFIED và từ chối chốt VERIFIED.`;
          spckLmsReceiptRepo.updateErrorReason(
            normalizedClassId,
            record.studentId,
            targetSessionNumber,
            classMismatchMsg
          );
          jobLogRepo.add({
            jobId: `SPCK_${normalizedClassId}`,
            jobType: "UPLOAD_SPCK",
            classId: normalizedClassId,
            sessionId: `SESSION_${targetSessionNumber}`,
            studentId: record.studentId,
            level: "WARN",
            message: `[LMS API Write Receipt] ${classMismatchMsg}`,
          });
          if (
            resolveCurrentVerifiedRecord(
              normalizedClassId,
              record.studentId,
              expectedHash,
              targetSessionNumber,
              expectedSessionDraftVersion
            )
          ) {
            spckUploadRepo.markPendingVerification(
              normalizedClassId,
              record.studentId,
              expectedHash,
              targetSessionNumber,
              mutatedWorkId || null,
              classMismatchMsg
            );
          }
          pendingVerificationCount++;
          results.push({
            studentId: record.studentId,
            fullName,
            status: "PENDING_VERIFICATION",
            reusedExistingItem01,
            clickedAddSpckButton,
            youtubeAddedCount: youtubeUrls.length,
            relatedLinksAddedCount: relatedLinks.length,
            screenshotsUploadedCount,
            attachmentsUploadedCount,
            ...(mutatedWorkId ? { lmsWorkId: mutatedWorkId } : {}),
            errorMessage: classMismatchMsg,
          });
          continue;
        }
      }

      assertNoSpckSessionWorkConflicts({
        works: scopedVerifyWorks!,
        targetSessionNumber,
        slotId,
        targetStudentIds: new Set([lmsStudentId]),
        expectedLmsClassId: lmsClassId,
      });
      const verifiedWorks = scopedVerifyWorks!.filter(
        (w: any) =>
          String(w?.studentId || "").trim() === lmsStudentId &&
          doesWorkMatchExpectedClassId(w, lmsClassId) &&
          doesWorkMatchTargetSpckSession(w, targetSessionNumber, slotId) &&
          !isLmsStudentWorkDeleted(w)
      );

      if (verifiedWorks.length !== 1) {
        throw new LmsWriteStrictError(
          `[Read-after-Write] Mong đợi đúng 1 bản ghi SPCK trên Buổi ${targetSessionNumber} cho '${fullName}', thực tế trên LMS có ${verifiedWorks.length}.`
        );
      }
      const verifiedWorkId = String(verifiedWorks[0]?.id || "").trim();
      const actualNorm = normalizeLatestDataForCompare(verifiedWorks[0]?.latestData);
      const contentMatches = isLatestDataEquivalent(actualNorm, expectedNorm);

      // [Finding #03 + LMS-3] Check ID mismatch FIRST (even when content also differs!):
      // NEVER mark VERIFIED and NEVER overwrite receipt A with a different ID B!
      if (mutatedWorkId && verifiedWorkId !== mutatedWorkId) {
        const contentMismatchNote = contentMatches
          ? ""
          : " (đồng thời nội dung đọc lại cũng khác với bản đã duyệt)";
        const idMismatchMsg = `[Pending Verification - ID Mismatch] Đã ghi SPCK Buổi ${targetSessionNumber} cho '${fullName}' với mã bài LMS '${mutatedWorkId}', nhưng bước đọc đối chiếu Read-after-Write trả về mã bài khác ('${verifiedWorkId || "(trống)"}')${contentMismatchNote}. Giữ nguyên biên nhận UNVERIFIED cho '${mutatedWorkId}' (không ghi đè bằng '${verifiedWorkId || "(trống)"}') và chặn gửi lại để tránh tạo bản trùng.`;
        spckLmsReceiptRepo.updateErrorReason(
          normalizedClassId,
          record.studentId,
          targetSessionNumber,
          idMismatchMsg
        );
        jobLogRepo.add({
          jobId: `SPCK_${normalizedClassId}`,
          jobType: "UPLOAD_SPCK",
          classId: normalizedClassId,
          sessionId: `SESSION_${targetSessionNumber}`,
          studentId: record.studentId,
          level: "WARN",
          message: `[LMS API Write Receipt] ${idMismatchMsg}`,
        });
        if (
          resolveCurrentVerifiedRecord(
            normalizedClassId,
            record.studentId,
            expectedHash,
            targetSessionNumber,
            expectedSessionDraftVersion
          )
        ) {
          spckUploadRepo.markPendingVerification(
            normalizedClassId,
            record.studentId,
            expectedHash,
            targetSessionNumber,
            mutatedWorkId,
            idMismatchMsg
          );
        }
        pendingVerificationCount++;
        results.push({
          studentId: record.studentId,
          fullName,
          status: "PENDING_VERIFICATION",
          reusedExistingItem01,
          clickedAddSpckButton,
          youtubeAddedCount: youtubeUrls.length,
          relatedLinksAddedCount: relatedLinks.length,
          screenshotsUploadedCount,
          attachmentsUploadedCount,
          lmsWorkId: mutatedWorkId,
          errorMessage: idMismatchMsg,
        });
        continue;
      }

      if (!contentMatches) {
        throw new LmsWriteStrictError(
          `[Read-after-Write] Dữ liệu SPCK đọc lại từ API LMS của '${fullName}' không khớp 100% với bản đã duyệt.`
        );
      }

      assertStillApprovedForWrite("ngay trước khi đánh dấu VERIFIED");
      const markRes = spckUploadRepo.markVerified(
        normalizedClassId,
        record.studentId,
        expectedHash,
        targetSessionNumber,
        verifiedWorkId
      );
      if (markRes.changes === 0) {
        throw new LmsWriteStrictError(
          `[Integrity Guard] Bản ghi SPCK của '${record.studentId}' đã bị chỉnh sửa trong lúc ghi API nên không đánh dấu VERIFIED.`
        );
      }

      spckLmsReceiptRepo.markVerified(
        normalizedClassId,
        record.studentId,
        targetSessionNumber,
        verifiedWorkId || mutatedWorkId || "",
        { expectedWorkId: mutatedWorkId || undefined }
      );

      jobLogRepo.add({
        jobId: `SPCK_${normalizedClassId}`,
        jobType: "UPLOAD_SPCK",
        classId: normalizedClassId,
        sessionId: `SESSION_${targetSessionNumber}`,
        studentId: record.studentId,
        level: "SUCCESS",
        message: `[LMS API Write] Đã ghi & đối chiếu Read-after-Write VERIFIED SPCK (Buổi ${targetSessionNumber}) cho ${fullName}.`,
      });

      verifiedCount++;
      results.push({
        studentId: record.studentId,
        fullName,
        status: "VERIFIED",
        reusedExistingItem01,
        clickedAddSpckButton,
        youtubeAddedCount: youtubeUrls.length,
        relatedLinksAddedCount: relatedLinks.length,
        screenshotsUploadedCount,
        attachmentsUploadedCount,
      });
    } catch (err) {
      if (
        !anyMutationDispatched &&
        verifiedCount === 0 &&
        pendingVerificationCount === 0 &&
        isRecoverableLmsApiWriteError(err)
      ) {
        throw err;
      }
      const errMsg = err instanceof Error ? err.message : String(err);
      const isIntegrityDriftError =
        (err instanceof LmsWriteStrictError || (err as any)?.isStrictWriteError === true) &&
        /\[Integrity Guard\]/i.test(errMsg);
      const finalErrMsg =
        anyStudentMutationDispatched && mutatedWorkId && !errMsg.includes(mutatedWorkId)
          ? `${errMsg} (Biên nhận LMS đã ghi: lmsWorkId=${mutatedWorkId}; đã lưu trong spck_lms_write_receipts để chặn tạo bản trùng.)`
          : errMsg;

      if (inFlightDispatchedForStudent && !mutatedWorkId) {
        const opLabel = reusedExistingItem01 ? "UpdateStudentWork" : "CreateStudentWork";
        const inFlightErrMsg = `[Pending Verification - Lost Write Response] Đã phát yêu cầu ${opLabel} SPCK Buổi ${targetSessionNumber} cho '${fullName}' lên LMS nhưng mất phản hồi hoặc lỗi máy chủ (${errMsg}). Đã giữ nguyên biên nhận UNVERIFIED và chặn fallback/gửi lại để tránh tạo bản trùng.`;
        spckLmsReceiptRepo.updateErrorReason(
          normalizedClassId,
          record.studentId,
          targetSessionNumber,
          inFlightErrMsg
        );
        jobLogRepo.add({
          jobId: `SPCK_${normalizedClassId}`,
          jobType: "UPLOAD_SPCK",
          classId: normalizedClassId,
          sessionId: `SESSION_${targetSessionNumber}`,
          studentId: record.studentId,
          level: "WARN",
          message: `[LMS API Write Receipt] ${inFlightErrMsg}`,
        });
        if (
          !isIntegrityDriftError &&
          resolveCurrentVerifiedRecord(
            normalizedClassId,
            record.studentId,
            expectedHash,
            targetSessionNumber,
            expectedSessionDraftVersion
          )
        ) {
          spckUploadRepo.markPendingVerification(
            normalizedClassId,
            record.studentId,
            expectedHash,
            targetSessionNumber,
            null,
            inFlightErrMsg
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
          errorMessage: inFlightErrMsg,
        });
        continue;
      }

      if (anyStudentMutationDispatched && mutatedWorkId) {
        if (!recordedUnverifiedReceipt) {
          spckLmsReceiptRepo.recordUnverified({
            classId: normalizedClassId,
            studentId: record.studentId,
            sessionNumber: targetSessionNumber,
            lmsWorkId: mutatedWorkId,
            operation: reusedExistingItem01 ? "UPDATE" : "CREATE",
            submittedDraftVersion: expectedSessionDraftVersion ?? null,
            submittedContentHash: expectedHash,
            errorReason: finalErrMsg,
          });
        } else {
          spckLmsReceiptRepo.updateErrorReason(
            normalizedClassId,
            record.studentId,
            targetSessionNumber,
            finalErrMsg
          );
        }
        jobLogRepo.add({
          jobId: `SPCK_${normalizedClassId}`,
          jobType: "UPLOAD_SPCK",
          classId: normalizedClassId,
          sessionId: `SESSION_${targetSessionNumber}`,
          studentId: record.studentId,
          level: "WARN",
          message: `[LMS API Write Receipt] Đã ghi SPCK Buổi ${targetSessionNumber} cho ${fullName} (lmsWorkId=${mutatedWorkId}) nhưng hậu kiểm/CAS dừng lại: ${errMsg}. Giữ nguyên nháp hiện tại và giữ biên nhận UNVERIFIED.`,
        });
      }

      if (
        !isIntegrityDriftError &&
        resolveCurrentVerifiedRecord(
          normalizedClassId,
          record.studentId,
          expectedHash,
          targetSessionNumber,
          expectedSessionDraftVersion
        )
      ) {
        spckUploadRepo.recordSessionFailure(
          normalizedClassId,
          record.studentId,
          targetSessionNumber,
          expectedHash,
          finalErrMsg
        );
      }
      failedCount++;
      results.push({
        studentId: record.studentId,
        fullName,
        status: "FAILED",
        reusedExistingItem01,
        clickedAddSpckButton,
        youtubeAddedCount: 0,
        relatedLinksAddedCount: 0,
        screenshotsUploadedCount,
        attachmentsUploadedCount,
        ...(anyStudentMutationDispatched && mutatedWorkId ? { lmsWorkId: mutatedWorkId } : {}),
        errorMessage: finalErrMsg,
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
 * Deletes active `StudentWork` entries strictly for the target session (`12|13|14`)
 * via `DeleteStudentWork`, verifies `0` remaining works via Read-after-Write GraphQL,
 * and clears SQLite session history while leaving other sessions untouched.
 */
export async function clearSessionSpckViaApi(options: {
  classId: string;
  sessionNumber: number;
  studentIds?: string[];
  lmsClassIdOverride?: string;
  graphqlEndpoint?: string;
  authTokenOverride?: string;
}): Promise<{
  classId: string;
  sessionNumber: SpckSessionSlotNumber;
  deletedCount: number;
  clearedLocalRows: number;
  aborted?: boolean;
  abortedReason?: string;
  deletedWorkIds?: string[];
  remainingCount?: number;
  remainingWorkIds?: string[];
  results?: Array<{
    studentId: string;
    fullName: string;
    status: "CLEARED" | "FAILED";
    errorMessage?: string;
  }>;
}> {
  const normalizedClassId = String(options.classId || "").trim().toUpperCase();
  if (!isValidSpckSessionSlot(options.sessionNumber)) {
    throw new LmsWriteStrictError(
      `Buổi '${options.sessionNumber}' không phải buổi nộp SPCK hợp lệ (12, 13, 14).`
    );
  }
  const targetSessionNumber = Number(options.sessionNumber) as SpckSessionSlotNumber;
  // [H05 v3.9.35] NEVER widen an explicit empty/whitespace-only `studentIds` filter to delete the whole session!
  const hasExplicitStudentIdsParam = options.studentIds !== undefined;
  const requestedStudentIds = Array.isArray(options.studentIds)
    ? Array.from(
        new Set(options.studentIds.map((id) => String(id ?? "").trim()).filter(Boolean))
      )
    : [];
  if (hasExplicitStudentIdsParam && requestedStudentIds.length === 0) {
    return {
      classId: normalizedClassId,
      sessionNumber: targetSessionNumber,
      deletedCount: 0,
      clearedLocalRows: 0,
    };
  }

  const lmsClassId = await resolveTargetLmsClassId({
    classId: normalizedClassId,
    lmsClassIdOverride: options.lmsClassIdOverride,
    graphqlEndpoint: options.graphqlEndpoint,
    authTokenOverride: options.authTokenOverride,
  });
  const classDoc = await fetchClassWriteContext({
    classId: normalizedClassId,
    lmsClassId,
    graphqlEndpoint: options.graphqlEndpoint,
    authTokenOverride: options.authTokenOverride,
  });
  const slot = findSlotBySessionNumber(classDoc, targetSessionNumber);
  const slotId = String(slot._id);

  const roster = studentRepo.findByClass(normalizedClassId, false);
  const rosterMap = new Map(roster.map((s) => [s.studentId, s.fullName]));

  // [I01 v3.9.36] Resolve each explicitly requested student ID safely (fail-closed per student
  // when a stable 24-hex ObjectId is missing from the live class/session roster — NEVER fall back
  // to deleting a same-name classmate's work!).
  const clearResults: Array<{
    studentId: string;
    fullName: string;
    status: "CLEARED" | "FAILED";
    errorMessage?: string;
  }> = [];
  const validRequestedStudentIds: string[] = [];
  let targetLmsStudentSet: Set<string> | null = null;

  if (requestedStudentIds.length > 0) {
    targetLmsStudentSet = new Set<string>();
    for (const sid of requestedStudentIds) {
      const fullName = rosterMap.get(sid) || sid;
      try {
        const resolvedLmsSid = resolveLmsStudentIdForRecord(
          sid,
          fullName,
          classDoc,
          slot,
          normalizedClassId
        );
        targetLmsStudentSet.add(resolvedLmsSid);
        validRequestedStudentIds.push(sid);
      } catch (idErr) {
        const errMsg = idErr instanceof Error ? idErr.message : String(idErr);
        clearResults.push({
          studentId: sid,
          fullName,
          status: "FAILED",
          errorMessage: errMsg,
        });
        jobLogRepo.add({
          jobId: `CLEAR_SPCK_${normalizedClassId}`,
          jobType: "CLEAR_SPCK",
          classId: normalizedClassId,
          sessionId: `SESSION_${targetSessionNumber}`,
          studentId: sid,
          level: "WARN",
          message: `[LMS API Clear - Identity Guard] ${errMsg}`,
        });
      }
    }
    if (validRequestedStudentIds.length === 0) {
      return {
        classId: normalizedClassId,
        sessionNumber: targetSessionNumber,
        deletedCount: 0,
        clearedLocalRows: 0,
        aborted: true,
        abortedReason: clearResults[0]?.errorMessage || "Không xác định được học viên hợp lệ để xóa.",
        deletedWorkIds: [],
        remainingCount: 0,
        remainingWorkIds: [],
        results: clearResults,
      };
    }
  }

  const effectiveFilterStudentIds =
    requestedStudentIds.length > 0 ? validRequestedStudentIds : undefined;

  // [I08 v3.9.36] Snapshot local SQLite draft versions/hashes BEFORE dispatching any DeleteStudentWork
  // so a concurrent re-approval on another tab is NEVER downgraded to WAITING_APPROVAL!
  const localRowsBeforeClear = spckUploadRepo.findByClass(normalizedClassId);
  const localSnapshotTargetIds = new Set<string>();
  if (effectiveFilterStudentIds && effectiveFilterStudentIds.length > 0) {
    for (const sid of effectiveFilterStudentIds) localSnapshotTargetIds.add(sid);
  } else {
    for (const r of localRowsBeforeClear) localSnapshotTargetIds.add(r.studentId);
    for (const s of roster) localSnapshotTargetIds.add(s.studentId);
  }
  const localPreClearSnapshots = new Map<
    string,
    {
      existed: boolean;
      draftVersion?: number;
      approvedContentHash?: string;
      draftStatus?: string;
    }
  >();
  for (const sid of localSnapshotTargetIds) {
    const sess = spckSessionRepo.findOne(normalizedClassId, sid, targetSessionNumber);
    localPreClearSnapshots.set(sid, {
      existed: Boolean(sess),
      draftVersion: sess?.draftVersion,
      approvedContentHash: sess?.approvedContentHash ?? "",
      draftStatus: sess?.draftStatus,
    });
  }

  const clearStudentContext = collectClearSessionStudentContext({
    normalizedClassId,
    targetSessionNumber,
    classDoc,
    slot,
    filterStudentIds: effectiveFilterStudentIds,
  });
  const fallbackClassStudentIds = clearStudentContext.mergedFallbackStudentIds;
  const explicitTargetStudentIds = targetLmsStudentSet ? Array.from(targetLmsStudentSet) : undefined;

  const scopedWorksBeforeDelete = await fetchStudentWorksScoped({
    lmsClassId,
    slotId,
    targetSessionNumber,
    studentIds: explicitTargetStudentIds,
    fallbackClassStudentIds,
    requireTrustedRosterOnCap: !explicitTargetStudentIds,
    hasRemoteRoster: clearStudentContext.hasRemoteRoster,
    remoteRosterIds: clearStudentContext.remoteRosterIds,
    activeRemoteRosterIds: clearStudentContext.activeRemoteRosterIds,
    remoteRosterCount: clearStudentContext.remoteRosterIds.length,
    localSyncedStudentCount: clearStudentContext.localSyncedStudentCount,
    expectedMinStudentCount: clearStudentContext.expectedMinStudentCount,
    knownVerifiedWorkIds: clearStudentContext.knownVerifiedWorkIds,
    knownVerifiedWorks: clearStudentContext.knownVerifiedWorks,
    graphqlEndpoint: options.graphqlEndpoint,
    authTokenOverride: options.authTokenOverride,
  });

  assertNoSpckSessionWorkConflicts({
    works: scopedWorksBeforeDelete,
    targetSessionNumber,
    slotId,
    targetStudentIds: targetLmsStudentSet,
    expectedLmsClassId: lmsClassId,
  });

  const toDelete = scopedWorksBeforeDelete.filter((w: any) => {
    if (!doesWorkMatchExpectedClassId(w, lmsClassId)) return false;
    if (!doesWorkMatchTargetSpckSession(w, targetSessionNumber, slotId)) return false;
    if (isLmsStudentWorkDeleted(w)) return false;
    if (targetLmsStudentSet && !targetLmsStudentSet.has(String(w?.studentId || "").trim())) {
      return false;
    }
    return Boolean(w?.id);
  });

  // [I08 v3.9.36] Capture immutable snapshots of every candidate work BEFORE any DeleteStudentWork
  // so we can re-fetch and prove each work is unchanged immediately BEFORE EACH delete.
  const clearWorkSnapshots = toDelete.map((w: any) => {
    const rawVer = w?.version;
    const versionStr =
      rawVer !== undefined && rawVer !== null && String(rawVer).trim() !== ""
        ? String(rawVer).trim()
        : null;
    return {
      id: String(w.id || "").trim(),
      classId: String(w.classId || "").trim(),
      studentId: String(w.studentId || "").trim(),
      classSessionId: String(w.classSessionId || "").trim(),
      classSessionNumber: parseExplicitWorkSessionNumber(w),
      versionStr,
      status: String(w.status || "").trim().toUpperCase(),
      normalizedLatestData: normalizeLatestDataForCompare(w.latestData),
    };
  });

  const deletedWorkIdSet = new Set<string>();
  const deletedStudentIdSet = new Set<string>();
  let confirmedDeletedCount = 0;

  const verifyFreshStateBeforeManualDelete = async (
    targetSnap: (typeof clearWorkSnapshots)[number]
  ): Promise<string> => {
    if (!targetSnap.studentId) {
      return `[Clear Drift Guard] Bản ghi '${targetSnap.id}' thiếu studentId trước khi xóa. Đã dừng xóa các bản còn lại.`;
    }
    let preDelWorks: any[];
    try {
      preDelWorks = await fetchStudentWorksScoped({
        lmsClassId,
        slotId,
        studentId: targetSnap.studentId,
        graphqlEndpoint: options.graphqlEndpoint,
        authTokenOverride: options.authTokenOverride,
      });
    } catch (preReadErr) {
      if (isQueueStoppedError(preReadErr)) {
        throw preReadErr;
      }
      const reason = redactSecrets(
        preReadErr instanceof Error ? preReadErr.message : String(preReadErr)
      );
      return `[Clear Drift Guard] Không thể đọc đối chiếu bản ghi '${targetSnap.id}' trước khi xóa (${reason}). Đã dừng xóa các bản còn lại (đã xóa ${confirmedDeletedCount}/${clearWorkSnapshots.length}).`;
    }

    const wrongClassWork = preDelWorks.find(
      (w: any) =>
        w &&
        typeof w === "object" &&
        !isLmsStudentWorkDeleted(w) &&
        (String(w.studentId || "").trim() === targetSnap.studentId ||
          String(w.id || "").trim() === targetSnap.id) &&
        !doesWorkMatchExpectedClassId(w, lmsClassId)
    );
    if (wrongClassWork) {
      return `[Clear Drift Guard] Bản ghi '${String(wrongClassWork.id || "(trống)")}' có mã lớp LMS không khớp ('${String(
        wrongClassWork.classId || "(trống)"
      )}' != '${lmsClassId}') trước khi xóa '${targetSnap.id}'. Đã dừng xóa các bản còn lại.`;
    }

    try {
      assertNoSpckSessionWorkConflicts({
        works: preDelWorks,
        targetSessionNumber,
        slotId,
        targetStudentIds: new Set([targetSnap.studentId]),
        expectedLmsClassId: lmsClassId,
      });
    } catch (conflictErr) {
      return `[Clear Drift Guard] ${
        conflictErr instanceof Error ? conflictErr.message : String(conflictErr)
      } Đã dừng xóa '${targetSnap.id}' và các bản còn lại.`;
    }

    const preDelById = new Map<string, any>();
    for (const w of preDelWorks) {
      const wid = String(w?.id || "").trim();
      if (wid && !preDelById.has(wid)) {
        preDelById.set(wid, w);
      }
    }

    // Ensure already-deleted works for this student did not reappear as active
    for (const doneSnap of clearWorkSnapshots) {
      if (doneSnap.studentId !== targetSnap.studentId || !deletedWorkIdSet.has(doneSnap.id)) {
        continue;
      }
      const maybeReappeared = preDelById.get(doneSnap.id);
      if (maybeReappeared && !isLmsStudentWorkDeleted(maybeReappeared)) {
        return `[Clear Drift Guard] Bản ghi đã xóa '${doneSnap.id}' xuất hiện lại ở trạng thái hoạt động trước khi xóa '${targetSnap.id}'. Đã dừng xóa các bản còn lại.`;
      }
    }

    // Verify targetSnap AND every remaining not-yet-deleted snapshot for this student
    const remainingForStudent = clearWorkSnapshots.filter(
      (s) => s.studentId === targetSnap.studentId && !deletedWorkIdSet.has(s.id)
    );
    for (const remSnap of remainingForStudent) {
      const liveWork = preDelById.get(remSnap.id);
      if (!liveWork) {
        return `[Clear Drift Guard] Bản ghi '${remSnap.id}' không còn thuộc học viên '${remSnap.studentId}' trong kết quả đọc mới nhất (có thể đã đổi chủ sở hữu hoặc bị xóa ngoài luồng). Đã dừng xóa '${targetSnap.id}' và giữ nguyên phần còn lại.`;
      }
      if (isLmsStudentWorkDeleted(liveWork)) {
        return `[Clear Drift Guard] Bản ghi '${remSnap.id}' đã chuyển sang trạng thái xóa mềm (isDeleted=${String(
          liveWork.isDeleted
        )}) trước khi xóa '${targetSnap.id}'. Đã dừng xóa các bản còn lại.`;
      }
      if (!doesWorkMatchExpectedClassId(liveWork, lmsClassId)) {
        return `[Clear Drift Guard] Bản ghi '${remSnap.id}' đổi mã lớp LMS ('${String(
          liveWork.classId || "(trống)"
        )}' != '${lmsClassId}') trước khi xóa '${targetSnap.id}'. Đã dừng xóa các bản còn lại.`;
      }
      const liveSid = String(liveWork.studentId || "").trim();
      if (liveSid !== remSnap.studentId) {
        return `[Clear Drift Guard] Bản ghi '${remSnap.id}' đã đổi chủ sở hữu học viên ('${liveSid}' != '${remSnap.studentId}') trước khi xóa '${targetSnap.id}'. Đã dừng xóa các bản còn lại.`;
      }
      if (
        !doesWorkMatchTargetSpckSession(liveWork, targetSessionNumber, slotId) ||
        String(liveWork.classSessionId || "").trim() !== remSnap.classSessionId ||
        parseExplicitWorkSessionNumber(liveWork) !== remSnap.classSessionNumber
      ) {
        return `[Clear Drift Guard] Bản ghi '${remSnap.id}' đã chuyển sang buổi khác (classSessionNumber=${String(
          liveWork.classSessionNumber ?? "null"
        )}, classSessionId='${String(
          liveWork.classSessionId ?? ""
        )}') trước khi xóa '${targetSnap.id}'. Đã dừng xóa các bản còn lại.`;
      }
      const liveRawVer = liveWork?.version;
      const liveVerStr =
        liveRawVer !== undefined &&
        liveRawVer !== null &&
        String(liveRawVer).trim() !== ""
          ? String(liveRawVer).trim()
          : null;
      if (liveVerStr !== remSnap.versionStr) {
        return `[Clear Drift Guard] Bản ghi '${remSnap.id}' vừa thay đổi phiên bản trên LMS (version '${
          remSnap.versionStr ?? "(trống)"
        }' -> '${liveVerStr ?? "(trống)"}') trước khi xóa '${targetSnap.id}'. Đã dừng xóa các bản còn lại.`;
      }
      const liveStatus = String(liveWork.status || "").trim().toUpperCase();
      if (liveStatus !== remSnap.status) {
        return `[Clear Drift Guard] Bản ghi '${remSnap.id}' đổi trạng thái ('${remSnap.status}' -> '${liveStatus}') trước khi xóa '${targetSnap.id}'. Đã dừng xóa các bản còn lại.`;
      }
      const liveNorm = normalizeLatestDataForCompare(liveWork.latestData);
      if (
        !isLatestDataEquivalent(liveNorm, remSnap.normalizedLatestData) ||
        liveNorm.rejectReason !== remSnap.normalizedLatestData.rejectReason
      ) {
        return `[Clear Drift Guard] Nội dung bản ghi '${remSnap.id}' vừa bị sửa trên LMS (tiêu đề '${remSnap.normalizedLatestData.title}' -> '${liveNorm.title}') trước khi xóa '${targetSnap.id}'. Đã dừng xóa các bản còn lại.`;
      }
    }

    const expectedActiveForStudent = new Set<string>(remainingForStudent.map((s) => s.id));
    const unexpectedNewActive = preDelWorks.filter((w: any) => {
      if (
        String(w?.studentId || "").trim() !== targetSnap.studentId ||
        !doesWorkMatchExpectedClassId(w, lmsClassId) ||
        !doesWorkMatchTargetSpckSession(w, targetSessionNumber, slotId) ||
        isLmsStudentWorkDeleted(w)
      ) {
        return false;
      }
      const wid = String(w?.id || "").trim();
      return !wid || !expectedActiveForStudent.has(wid);
    });
    if (unexpectedNewActive.length > 0) {
      const extraIds = unexpectedNewActive
        .map((w: any) => String(w?.id || "(trống)").trim())
        .join(", ");
      return `[Clear Drift Guard] Phát hiện thêm ${unexpectedNewActive.length} bản ghi SPCK mới (${extraIds}) trên Buổi ${targetSessionNumber} trước khi xóa '${targetSnap.id}'. Đã dừng xóa các bản còn lại.`;
    }

    return "";
  };

  for (let idx = 0; idx < clearWorkSnapshots.length; idx++) {
    const snap = clearWorkSnapshots[idx];
    const requestedId = snap.id;
    // [I08 v3.9.36] Re-fetch and verify live snapshot immediately BEFORE EACH DeleteStudentWork
    // (including idx === 0) so any drift between initial scan and delete aborts remaining deletes.
    const driftMsg = await verifyFreshStateBeforeManualDelete(snap);
    if (driftMsg) {
      jobLogRepo.add({
        jobId: `CLEAR_SPCK_${normalizedClassId}`,
        jobType: "CLEAR_SPCK",
        classId: normalizedClassId,
        sessionId: `SESSION_${targetSessionNumber}`,
        studentId: snap.studentId,
        level: "WARN",
        message: `[LMS API Clear] ${driftMsg}`,
      });
      const remainingWorkIds = clearWorkSnapshots
        .slice(idx)
        .map((s) => s.id)
        .filter((id) => !deletedWorkIdSet.has(id));
      return {
        classId: normalizedClassId,
        sessionNumber: targetSessionNumber,
        deletedCount: confirmedDeletedCount,
        clearedLocalRows: 0,
        aborted: true,
        abortedReason: driftMsg,
        deletedWorkIds: Array.from(deletedWorkIdSet),
        remainingCount: remainingWorkIds.length,
        remainingWorkIds,
        ...(clearResults.length > 0 ? { results: clearResults } : {}),
      };
    }

    const delRes = await runLmsWriteGql<any>({
      query: LMS_DELETE_STUDENT_WORK_MUTATION,
      variables: { payload: { id: requestedId } },
      operationName: "DeleteStudentWork",
      graphqlEndpoint: options.graphqlEndpoint,
      authTokenOverride: options.authTokenOverride,
    });
    // [LMS-4 + P2-1] Verify LMS actually confirmed deleting the exact requested work ID (never assume success on wrong/empty del.id!).
    const delCheck = verifyDeleteStudentWorkResponse(delRes, requestedId);
    if (!delCheck.ok) {
      throw new LmsWriteStrictError(
        `[Delete Verification Failed] LMS không xác nhận xóa đúng mã bài SPCK '${requestedId}' (phản hồi del.id='${delCheck.returnedDelId || "(trống)"}', isDeleted='${delCheck.isDeletedRaw}'). Biên nhận UNVERIFIED và lịch sử cục bộ được giữ nguyên.`
      );
    }
    deletedWorkIdSet.add(requestedId);
    if (snap.studentId) deletedStudentIdSet.add(snap.studentId);
    confirmedDeletedCount++;
  }

  // [Finding #02 + LMS-2 + LMS-4] Clearing 0 works (or failing to actually find & confirm-delete an UNVERIFIED receipt's work)
  // MUST NOT unlock the UNVERIFIED receipt or wipe local history!
  const unprovedUnverifiedReceipts = clearStudentContext.unverifiedReceipts.filter((rcpt) => {
    if (rcpt.lmsWorkId) {
      return !deletedWorkIdSet.has(rcpt.lmsWorkId);
    }
    // Unknown-ID in-flight receipt: require at least 1 confirmed deleted active work for this student on target session!
    if (deletedStudentIdSet.has(rcpt.studentId)) {
      return false;
    }
    try {
      const mappedLmsSid = resolveLmsStudentIdForRecord(
        rcpt.studentId,
        rosterMap.get(rcpt.studentId) || rcpt.studentId,
        classDoc,
        slot,
        normalizedClassId
      );
      return !deletedStudentIdSet.has(mappedLmsSid);
    } catch {
      return true;
    }
  });
  if (unprovedUnverifiedReceipts.length > 0) {
    const missingIdsText = unprovedUnverifiedReceipts
      .map((r) => `${r.lmsWorkId || "(in-flight chưa rõ ID)"} (${r.studentId})`)
      .join(", ");
    throw new LmsWriteStrictError(
      `[Unverified Write Receipt] Không thể xóa lịch sử và mở khóa biên nhận chưa đối chiếu Buổi ${targetSessionNumber} vì chưa có bằng chứng các bài LMS sau đã được tìm thấy và xóa thực sự trên LMS (deletedCount=${confirmedDeletedCount}): ${missingIdsText}. Biên nhận UNVERIFIED và bản nháp cục bộ được giữ nguyên để chặn tạo bản trùng.`
    );
  }

  // Read-after-Write GraphQL check: 0 active works remaining on target session for target scope
  const scopedWorksAfterDelete = await fetchStudentWorksScoped({
    lmsClassId,
    slotId,
    targetSessionNumber,
    studentIds: explicitTargetStudentIds,
    fallbackClassStudentIds,
    requireTrustedRosterOnCap: !explicitTargetStudentIds,
    hasRemoteRoster: clearStudentContext.hasRemoteRoster,
    remoteRosterIds: clearStudentContext.remoteRosterIds,
    activeRemoteRosterIds: clearStudentContext.activeRemoteRosterIds,
    remoteRosterCount: clearStudentContext.remoteRosterIds.length,
    localSyncedStudentCount: clearStudentContext.localSyncedStudentCount,
    expectedMinStudentCount: clearStudentContext.expectedMinStudentCount,
    graphqlEndpoint: options.graphqlEndpoint,
    authTokenOverride: options.authTokenOverride,
  });
  assertNoSpckSessionWorkConflicts({
    works: scopedWorksAfterDelete,
    targetSessionNumber,
    slotId,
    targetStudentIds: targetLmsStudentSet,
    expectedLmsClassId: lmsClassId,
  });
  const remaining = scopedWorksAfterDelete.filter((w: any) => {
    if (!doesWorkMatchExpectedClassId(w, lmsClassId)) return false;
    if (!doesWorkMatchTargetSpckSession(w, targetSessionNumber, slotId)) return false;
    if (isLmsStudentWorkDeleted(w)) return false;
    if (targetLmsStudentSet && !targetLmsStudentSet.has(String(w?.studentId || "").trim())) {
      return false;
    }
    return true;
  });

  if (remaining.length > 0) {
    throw new LmsWriteStrictError(
      `[Read-after-Write] Vẫn còn ${remaining.length} bản ghi SPCK trên Buổi ${targetSessionNumber} sau khi xóa.`
    );
  }

  const localRows = spckUploadRepo.findByClass(normalizedClassId);
  const targetStudentSet =
    effectiveFilterStudentIds && effectiveFilterStudentIds.length > 0
      ? new Set(effectiveFilterStudentIds)
      : null;
  const studentIdsToClearLocal = new Set<string>();
  for (const r of localRows) {
    if (targetStudentSet && !targetStudentSet.has(r.studentId)) {
      continue;
    }
    studentIdsToClearLocal.add(r.studentId);
  }
  if (effectiveFilterStudentIds && effectiveFilterStudentIds.length > 0) {
    for (const reqSid of effectiveFilterStudentIds) {
      studentIdsToClearLocal.add(reqSid);
    }
  }

  let clearedLocalRows = 0;
  const clearedLocalStudentIds: string[] = [];
  let anySkippedConcurrentLocal = false;
  for (const sid of studentIdsToClearLocal) {
    const preSnap = localPreClearSnapshots.get(sid);
    const casOpts = preSnap
      ? preSnap.existed
        ? {
            expectedDraftVersion: preSnap.draftVersion,
            expectedApprovedContentHash: preSnap.approvedContentHash,
            expectedDraftStatus: preSnap.draftStatus,
          }
        : { expectRowMissing: true }
      : { expectRowMissing: true };
    const clearRes = spckSessionRepo.clearSessionSubmissionHistory(
      normalizedClassId,
      sid,
      targetSessionNumber,
      {
        clearUnverifiedReceipt: true,
        ...casOpts,
      }
    );
    if (clearRes.cleared) {
      clearedLocalRows++;
      clearedLocalStudentIds.push(sid);
    } else if (clearRes.skippedDueToConcurrentChange) {
      anySkippedConcurrentLocal = true;
      // Only clear stale receipts whose version/workId belonged to the deleted snapshot (never a newer draft!)
      const existingRcpt = spckLmsReceiptRepo.findOne(normalizedClassId, sid, targetSessionNumber);
      if (
        existingRcpt &&
        ((existingRcpt.lmsWorkId && deletedWorkIdSet.has(existingRcpt.lmsWorkId)) ||
          (preSnap?.draftVersion !== undefined &&
            existingRcpt.submittedDraftVersion === preSnap.draftVersion))
      ) {
        spckLmsReceiptRepo.clearSession(normalizedClassId, sid, targetSessionNumber, {
          preserveUnverified: false,
        });
      }
    }
  }
  if (!anySkippedConcurrentLocal) {
    spckLmsReceiptRepo.clearClassSession(
      normalizedClassId,
      targetSessionNumber,
      effectiveFilterStudentIds && effectiveFilterStudentIds.length > 0
        ? effectiveFilterStudentIds
        : undefined
    );
  } else if (clearedLocalStudentIds.length > 0) {
    spckLmsReceiptRepo.clearClassSession(
      normalizedClassId,
      targetSessionNumber,
      clearedLocalStudentIds
    );
  }

  return {
    classId: normalizedClassId,
    sessionNumber: targetSessionNumber,
    deletedCount: confirmedDeletedCount,
    clearedLocalRows,
    aborted: clearResults.length > 0,
    deletedWorkIds: Array.from(deletedWorkIdSet),
    remainingCount: 0,
    remainingWorkIds: [],
    ...(clearResults.length > 0 ? { results: clearResults } : {}),
  };
}

function markdownToSimpleLetterHtml(rawText: string): string {
  const lines = String(rawText || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) return "";
  return lines
    .map((line) => {
      const escaped = escapeHtmlText(line).replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>");
      return `<p>${escaped}</p>`;
    })
    .join("");
}

function mapDemoDetailTitleToKey(
  title: string,
  fallbackIdx: number,
  isRobotics: boolean = false,
  isLego: boolean = false
): keyof SpckSession14DemoScores {
  const norm = normalizeVietnameseName(title);
  if (norm.includes("thuat toan") || norm.includes("tu duy may tinh")) return "algorithm";
  if (norm.includes("sang tao")) return "creativity";
  if (norm.includes("giao tiep") || norm.includes("hop tac") || norm.includes("thuyet trinh")) {
    return "communication";
  }
  if (norm.includes("giai quyet van de")) return "problemSolving";
  if (
    norm.includes("su dung may tinh") ||
    norm.includes("ky nang may tinh") ||
    norm.includes("cong nghe")
  ) {
    return "computerSkills";
  }
  const order: Array<keyof SpckSession14DemoScores> =
    isRobotics && !isLego
      ? ["algorithm", "creativity", "communication", "computerSkills", "problemSolving"]
      : ["algorithm", "creativity", "communication", "problemSolving", "computerSkills"];
  return order[fallbackIdx % order.length];
}

function matchCompetencyKeyForArea(
  areaId: string,
  areaName: string
): keyof CompetencyScores | null {
  const cleanId = String(areaId || "").trim().toLowerCase();
  if (cleanId) {
    const legoMatch = LEGO_COMPETENCY_AREA_SPECS.find((s) => s.commentAreaId === cleanId);
    if (legoMatch) {
      return legoMatch.key;
    }
  }
  for (const spec of COMPETENCY_AREA_SPECS) {
    if (matchesCompetencyAreaIdPure(spec, areaId)) {
      return spec.key;
    }
  }
  const norm = normalizeVietnameseName(areaName);
  if (norm) {
    for (const spec of COMPETENCY_AREA_SPECS) {
      if (spec.keywordsNorm.some((kw) => norm.includes(kw))) {
        return spec.key;
      }
    }
    // Check additional Robotics/LEGO phrasing
    if (
      norm.includes("cong cu") ||
      norm.includes("cong nghe") ||
      norm.includes("lap trinh robot") ||
      norm.includes("may tinh")
    ) {
      return "skillComputerUse";
    }
  }
  return null;
}

function renderStudentLetterHtml(params: {
  sourceContent?: string | null;
  existingMacros?: Array<{ key?: string; value?: string }>;
  learnedFromMindx: string;
  suggestionsFromMindx: string;
  futureDirection: string;
  fullName: string;
  className: string;
  courseName?: string;
}): {
  html: string;
  sourceContent: string;
  macros: Array<{ key: string; value: string }>;
} {
  const learnedHtml = markdownToSimpleLetterHtml(params.learnedFromMindx);
  const suggestionsHtml = markdownToSimpleLetterHtml(params.suggestionsFromMindx);
  const futureHtml = markdownToSimpleLetterHtml(params.futureDirection);

  const rawSource = String(params.sourceContent || "").trim();
  const givenName = resolveGivenNameForStudentLetter(params.fullName) || params.fullName;
  const resolvedCourseName = String(params.courseName || params.className || "").trim();
  const macroMap = new Map<string, string>();
  for (const m of params.existingMacros || []) {
    const k = String(m?.key || "").trim();
    if (k) macroMap.set(k, String(m?.value || ""));
  }
  if (!String(macroMap.get("@studentFullName") || "").trim() && params.fullName) {
    macroMap.set("@studentFullName", escapeHtmlText(params.fullName));
  }
  if (!String(macroMap.get("@studentName") || "").trim() && givenName) {
    macroMap.set("@studentName", escapeHtmlText(givenName));
  }
  if (!String(macroMap.get("@courseName") || "").trim() && resolvedCourseName) {
    macroMap.set("@courseName", escapeHtmlText(resolvedCourseName));
  }
  if (
    !String(macroMap.get("@className") || "").trim() &&
    params.className &&
    /@className|\{\{?\s*class_name\s*\}?\}/i.test(rawSource)
  ) {
    macroMap.set("@className", escapeHtmlText(params.className));
  }
  macroMap.set("@learnedFromMindx", learnedHtml);
  macroMap.set("@suggestionsFromMindx", suggestionsHtml);
  macroMap.set("@futureDirection", futureHtml);
  const macros = Array.from(macroMap.entries()).map(([key, value]) => ({ key, value }));

  if (!rawSource) {
    return {
      sourceContent: rawSource,
      macros,
      html: `<div><h3>Learned From Mindx</h3>${learnedHtml}<h3>Suggestions From Mindx</h3>${suggestionsHtml}<h3>Future Direction</h3>${futureHtml}</div>`,
    };
  }

  const safeStudentFullName = escapeHtmlText(params.fullName);
  const safeStudentName = escapeHtmlText(givenName);
  const safeClassName = escapeHtmlText(params.className);
  const safeCourseName = escapeHtmlText(resolvedCourseName);

  // Replace extra custom existing macros on the template FIRST (before injecting 3 letter bodies)
  let templateWithExtraMacros = rawSource;
  for (const [k, v] of macroMap.entries()) {
    if (
      k !== "@learnedFromMindx" &&
      k !== "@suggestionsFromMindx" &&
      k !== "@futureDirection" &&
      k !== "@studentFullName" &&
      k !== "@studentName" &&
      k !== "@courseName" &&
      k !== "@className" &&
      v
    ) {
      templateWithExtraMacros = templateWithExtraMacros.split(k).join(v);
    }
  }

  // Single-pass token replacement so literal `{student_name}` / `{class_name}` inside teacher
  // letter bodies is never re-substituted or duplicated by `missingParts`.
  let rendered = templateWithExtraMacros.replace(
    /@learnedFromMindx\b|\{\{\s*learned_from_mindx\s*\}\}|\{\s*learned_from_mindx\s*\}|@suggestionsFromMindx\b|\{\{\s*suggestions_from_mindx\s*\}\}|\{\s*suggestions_from_mindx\s*\}|@futureDirection\b|\{\{\s*future_direction\s*\}\}|\{\s*future_direction\s*\}|@studentFullName\b|\{\{\s*student_full_name\s*\}\}|\{\s*student_full_name\s*\}|@studentName\b|\{\{\s*student_name\s*\}\}|\{\s*student_name\s*\}|@courseName\b|\{\{\s*course_name\s*\}\}|\{\s*course_name\s*\}|@className\b|\{\{\s*class_name\s*\}\}|\{\s*class_name\s*\}/gi,
    (match) => {
      const mLower = match.toLowerCase();
      if (mLower.includes("learned")) return learnedHtml;
      if (mLower.includes("suggestion")) return suggestionsHtml;
      if (mLower.includes("future")) return futureHtml;
      if (mLower.includes("full_name") || mLower.includes("fullname")) return safeStudentFullName;
      if (mLower.includes("student")) return safeStudentName;
      if (mLower.includes("course")) return safeCourseName;
      if (mLower.includes("class")) return safeClassName;
      return match;
    }
  );

  // Ensure all 3 sections appear in rendered HTML if template used unknown placeholder names
  const plainCheck = normalizePlainTextForEval(rendered);
  const missingParts: string[] = [];
  if (!plainCheck.includes(normalizeRawPlainTextForEval(params.learnedFromMindx))) {
    missingParts.push(learnedHtml);
  }
  if (!plainCheck.includes(normalizeRawPlainTextForEval(params.suggestionsFromMindx))) {
    missingParts.push(suggestionsHtml);
  }
  if (!plainCheck.includes(normalizeRawPlainTextForEval(params.futureDirection))) {
    missingParts.push(futureHtml);
  }
  if (missingParts.length > 0) {
    rendered = `${rendered}${missingParts.join("")}`;
  }

  return {
    sourceContent: rawSource,
    macros,
    html: rendered,
  };
}

/**
 * Pure-Node Session 14 Column 2 & StudentLetter upload engine (`UpdateSlotComment` + `studentLetters`)
 * for both Coding and Robotics (including `Demo2024 | ROB`, dynamic 9 `[ROB-ĐNL]` IDs,
 * numeric + HTML Robotics award ranking `665e8440181e0e47f6c654c1`, `APPROVED` letter lock guard,
 * and mandatory Read-after-Write GraphQL verification).
 */
export async function uploadSession14EvalViaApi(options: {
  classId: string;
  studentIds?: string[];
  classSummaryHtml?: string;
  uploadClassSummary?: boolean;
  skipUnapproved?: boolean;
  lmsClassIdOverride?: string;
  graphqlEndpoint?: string;
  authTokenOverride?: string;
}): Promise<UploadSession14EvalSummary & { warnings?: string[] }> {
  const normalizedClassId = String(options.classId || "").trim().toUpperCase();
  if (!normalizedClassId) {
    throw new LmsWriteStrictError("Thiếu mã lớp (classId) khi đẩy đánh giá Buổi 14.");
  }

  const hasExplicitStudentIdsParam = options.studentIds !== undefined;
  const normalizedRequestedStudentIdSet = new Set(
    Array.isArray(options.studentIds)
      ? options.studentIds.map((id) => String(id ?? "").trim()).filter(Boolean)
      : []
  );
  // [P2-H05-S14-EVAL-EMPTY-IDS] NEVER fire UpdateSlotComment or widen to whole class when
  // `studentIds` is explicitly passed as empty/whitespace-only (`[]`, `["  "]`)!
  if (hasExplicitStudentIdsParam && normalizedRequestedStudentIdSet.size === 0) {
    return {
      classId: normalizedClassId,
      totalRequested: 0,
      verifiedCount: 0,
      failedCount: 0,
      demotedCount: 0,
      skippedCount: 0,
      results: [],
      warnings: [],
    };
  }

  const jobId = `job_s14_eval_api_${Date.now()}`;
  const roster = studentRepo.findByClass(normalizedClassId, false);
  const studentMap = new Map(roster.map((s) => [s.studentId, s]));

  const allEvalRows = session14EvalRepo.findByClass(normalizedClassId);
  const targetRows = hasExplicitStudentIdsParam
    ? allEvalRows.filter((r) => normalizedRequestedStudentIdSet.has(r.studentId))
    : allEvalRows.filter((r) => {
        const stu = studentMap.get(r.studentId);
        return Number(stu?.isActive ?? 1) !== 0 && r.status === "APPROVED";
      });

  const explicitSummaryHtml =
    typeof options.classSummaryHtml === "string" ? options.classSummaryHtml.trim() : "";
  // [I17 v3.9.36 + L07 v3.9.40] Share the exact Session 14 Class Summary scope decision helper
  // with Playwright fallback (`session14-eval-uploader.ts`), preserving N1 while blocking
  // `uploadClassSummary === false` (even with HTML) and zero-matched explicit `studentIds`.
  const shouldUploadClassSummary = resolveSession14ClassSummaryUploadScope({
    uploadClassSummary: options.uploadClassSummary,
    explicitSummaryHtml,
    hasExplicitStudentIdsParam,
    targetRowsCount: targetRows.length,
    isLiveLms: true,
  });

  const summary: UploadSession14EvalSummary & { warnings?: string[] } = {
    classId: normalizedClassId,
    totalRequested: targetRows.length,
    verifiedCount: 0,
    failedCount: 0,
    demotedCount: 0,
    skippedCount: 0,
    results: [],
    warnings: [],
  };

  if (targetRows.length === 0 && !shouldUploadClassSummary) {
    return summary;
  }

  const lmsClassId = await resolveTargetLmsClassId({
    classId: normalizedClassId,
    lmsClassIdOverride: options.lmsClassIdOverride,
    graphqlEndpoint: options.graphqlEndpoint,
    authTokenOverride: options.authTokenOverride,
  });
  let classDoc = await fetchClassWriteContext({
    classId: normalizedClassId,
    lmsClassId,
    graphqlEndpoint: options.graphqlEndpoint,
    authTokenOverride: options.authTokenOverride,
  });
  const slot14 = findSlotBySessionNumber(classDoc, 14);
  const slot14Id = String(slot14._id);
  let classSiteId = String(classDoc?.centre?.id || "").trim() || undefined;
  let courseProcess = resolveClassCourseProcess(classDoc);
  let courseProcessId =
    String(classDoc?.courseProcessId || courseProcess?.id || courseProcess?._id || "").trim() ||
    undefined;

  // Step A: Upload & Verify Slot 14 Summary
  if (shouldUploadClassSummary) {
    const initialSummaryRec = session14ClassSummaryRepo.findOne(normalizedClassId);
    let resolvedSummaryHtml = explicitSummaryHtml;
    let summaryRecForPin = initialSummaryRec;
    if (!resolvedSummaryHtml) {
      const effective = getEffectiveClassSession14Summary(normalizedClassId);
      if (
        options.uploadClassSummary === true ||
        effective.classSummary.status !== "VERIFIED"
      ) {
        resolvedSummaryHtml = String(effective.classSummary.summaryHtml || "").trim();
        summaryRecForPin = session14ClassSummaryRepo.findOne(normalizedClassId);
      }
    }

    if (!resolvedSummaryHtml) {
      summary.classSummaryVerified = false;
      summary.classSummaryStatus = "SKIPPED";
    } else {
      const resolvedSummaryHash = calculateSha256(resolvedSummaryHtml);
      const pinnedSummaryVersion = summaryRecForPin?.draftVersion;
      let staleSummaryStartReason = "";

      // [I04 v3.9.36] Compare explicit HTML against current approved/saved SQLite draft BEFORE writing!
      if (explicitSummaryHtml && summaryRecForPin) {
        const liveHtml = String(summaryRecForPin.summaryHtml || "").trim();
        const liveHash = liveHtml ? calculateSha256(liveHtml) : "";
        const storedHash = String(summaryRecForPin.contentHash || "").trim();
        if (
          (liveHash && liveHash !== resolvedSummaryHash) ||
          (storedHash && storedHash !== resolvedSummaryHash)
        ) {
          staleSummaryStartReason = `[Integrity Guard] Nội dung Tổng kết Buổi 14 gửi lên đã cũ so với bản mới nhất trong SQLite (v${
            summaryRecForPin.draftVersion ?? 1
          }). Đã chặn ghi LMS để bảo toàn bản mới.`;
        }
      }

      if (staleSummaryStartReason) {
        summary.classSummaryVerified = false;
        summary.classSummaryStatus = "FAILED";
        summary.classSummaryError = staleSummaryStartReason;
      } else {
        const summaryCasOpts = {
          expectedContentHash: resolvedSummaryHash,
          ...(pinnedSummaryVersion !== undefined
            ? { expectedDraftVersion: pinnedSummaryVersion }
            : {}),
        };
        const assertSummaryStillPinned = (): void => {
          const liveSum = session14ClassSummaryRepo.findOne(normalizedClassId);
          if (summaryRecForPin) {
            if (!liveSum) {
              throw new LmsWriteStrictError(
                `[Integrity Guard] Bản nháp Tổng kết Buổi 14 của lớp '${normalizedClassId}' không còn tồn tại trước khi ghi LMS.`
              );
            }
            const liveHtml = String(liveSum.summaryHtml || "").trim();
            const liveHash = liveHtml ? calculateSha256(liveHtml) : "";
            const storedHash = String(liveSum.contentHash || "").trim();
            if (
              liveHash !== resolvedSummaryHash ||
              (storedHash && storedHash !== resolvedSummaryHash) ||
              (pinnedSummaryVersion !== undefined &&
                Number(liveSum.draftVersion ?? 1) !== Number(pinnedSummaryVersion))
            ) {
              throw new LmsWriteStrictError(
                `[Integrity Guard] Tổng kết Buổi 14 của lớp '${normalizedClassId}' đã thay đổi đồng thời trước khi ghi LMS.`
              );
            }
          } else if (liveSum) {
            const liveHtml = String(liveSum.summaryHtml || "").trim();
            const liveHash = liveHtml ? calculateSha256(liveHtml) : "";
            if (liveHash && liveHash !== resolvedSummaryHash) {
              throw new LmsWriteStrictError(
                `[Integrity Guard] Tổng kết Buổi 14 của lớp '${normalizedClassId}' vừa có bản nháp mới khác nội dung trước khi ghi LMS.`
              );
            }
          }
        };

        let summaryMutated = false;
        try {
          assertSummaryStillPinned();
          // MindX LMS rejects `UpdateSlotComment` with "homework cannot be empty" when `homework: ""` is sent.
          // Only include `homework` when the slot already has non-empty homework text.
          const existingHomework = String(slot14.homework || "").trim();
          await runLmsWriteGql<any>({
            query: LMS_UPDATE_SLOT_COMMENT_MUTATION,
            variables: {
              payload: {
                classId: lmsClassId,
                slotId: slot14Id,
                ...(classSiteId ? { classSiteId } : {}),
                sessionNumber: 14,
                summary: resolvedSummaryHtml,
                ...(existingHomework ? { homework: existingHomework } : {}),
                ...(courseProcessId ? { courseProcessId } : {}),
              },
            },
            operationName: "UpdateSlotComment",
            graphqlEndpoint: options.graphqlEndpoint,
            authTokenOverride: options.authTokenOverride,
            beforeDispatch: assertSummaryStillPinned,
          });
          summaryMutated = true;

          // Read-after-Write verification for Slot 14 Summary
          classDoc = await fetchClassWriteContext({
            classId: normalizedClassId,
            lmsClassId,
            graphqlEndpoint: options.graphqlEndpoint,
            authTokenOverride: options.authTokenOverride,
          });
          classSiteId = String(classDoc?.centre?.id || "").trim() || classSiteId;
          courseProcess = resolveClassCourseProcess(classDoc);
          courseProcessId =
            String(classDoc?.courseProcessId || courseProcess?.id || courseProcess?._id || "").trim() ||
            courseProcessId;
          const reopenedSlot14 = findSlotBySessionNumber(classDoc, 14);
          if (String(reopenedSlot14?._id || "").trim() !== slot14Id) {
            throw new LmsWriteStrictError(
              `[Read-after-Write] Mã buổi 14 đọc lại từ LMS ('${String(
                reopenedSlot14?._id || "(trống)"
              )}') không khớp mã buổi đã ghi ('${slot14Id}').`
            );
          }
          const expectedPlain = normalizePlainTextForEval(resolvedSummaryHtml);
          const actualPlain = normalizePlainTextForEval(String(reopenedSlot14?.summary || ""));
          if (!expectedPlain || actualPlain !== expectedPlain) {
            throw new LmsWriteStrictError(
              `[Read-after-Write] Nội dung Summary Buổi 14 đọc lại từ LMS không khớp chính xác 100% với bản đã duyệt.`
            );
          }

          session14ClassSummaryRepo.markVerified(
            normalizedClassId,
            resolvedSummaryHtml,
            summaryCasOpts
          );
          summary.classSummaryVerified = true;
          summary.classSummaryStatus = "VERIFIED";
        } catch (sumErr) {
          if (!summaryMutated && isRecoverableLmsApiWriteError(sumErr)) {
            throw sumErr;
          }
          const sumMsg = sumErr instanceof Error ? sumErr.message : String(sumErr);
          session14ClassSummaryRepo.markFailed(normalizedClassId, sumMsg, summaryCasOpts);
          summary.classSummaryVerified = false;
          summary.classSummaryStatus = "FAILED";
          summary.classSummaryError = sumMsg;
        }
      }
    }
  }

  if (targetRows.length === 0) {
    return summary;
  }

  // Lazy-load default StudentLetter email template once per batch if any student needs creation.
  // Live MindX LMS `EmailTemplateQuery` supports `systemCode_eq` (NOT `type_in`).
  // Fail-closed: on unfiltered fallback queries, NEVER accept an unrelated template (e.g. ResetPassword).
  let cachedDefaultTemplate: { id: string; content: string } | null = null;
  const getDefaultStudentLetterTemplate = async () => {
    if (cachedDefaultTemplate) return cachedDefaultTemplate;
    const candidatePayloads: Array<{
      payload: Record<string, unknown>;
      filteredBySystemCode: boolean;
    }> = [
      {
        payload: { systemCode_eq: "StudentLetter", isActive_eq: true, pageIndex: 0, itemsPerPage: 20 },
        filteredBySystemCode: true,
      },
      {
        payload: { systemCode_eq: "StudentLetter", pageIndex: 0, itemsPerPage: 20 },
        filteredBySystemCode: true,
      },
      {
        payload: { pageIndex: 0, itemsPerPage: 50 },
        filteredBySystemCode: false,
      },
    ];
    for (const candidate of candidatePayloads) {
      try {
        const tplRes = await runLmsWriteGql<any>({
          query: LMS_EMAIL_TEMPLATES_QUERY,
          variables: { payload: candidate.payload },
          operationName: "GetEmailTemplates",
          graphqlEndpoint: options.graphqlEndpoint,
          authTokenOverride: options.authTokenOverride,
        });
        const list = Array.isArray(tplRes?.emailTemplates?.data)
          ? tplRes.emailTemplates.data
          : [];
        const explicitMatch =
          list.find(
            (t: any) =>
              t?.isActive !== false &&
              /^student.?letter$/i.test(String(t?.systemCode || "").trim())
          ) ||
          list.find(
            (t: any) =>
              t?.isActive !== false &&
              /student.?letter|thư từ mindx/i.test(
                `${String(t?.systemCode || "")} ${String(t?.name || "")}`
              )
          );
        const filteredFallbackMatch = candidate.filteredBySystemCode
          ? list.find((t: any) => {
              if (t?.isActive === false) return false;
              const sc = String(t?.systemCode || "").trim();
              return !sc || /^student.?letter$/i.test(sc);
            }) || null
          : null;
        const matchedTpl = explicitMatch || filteredFallbackMatch;
        if (matchedTpl?.id) {
          cachedDefaultTemplate = {
            id: String(matchedTpl.id),
            content: String(matchedTpl.content || ""),
          };
          break;
        }
      } catch (tplErr) {
        if (
          isQueueStoppedError(tplErr) ||
          isLmsAuthFailureError(tplErr) ||
          isLmsTransientAuthError(tplErr)
        ) {
          throw tplErr;
        }
        // Try next candidate query payload
      }
    }
    return cachedDefaultTemplate;
  };

  // Precompute active-only dense ranking & attendance-aware grade info identical to UI `buildEnrichedSession14EvalList`
  const enrichedList = buildEnrichedSession14EvalList(normalizedClassId);
  const enrichedByStudent = new Map(enrichedList.map((it) => [it.studentId, it]));

  const isLego = isLegoRoboticsClassCode(normalizedClassId, String(classDoc?.course?.name || ""));
  const isRobotics = isRoboticsClassCode(normalizedClassId) || isLego;
  const isSpckExempt = isAdminSpckExemptClass(
    normalizedClassId,
    String(classDoc?.course?.name || "")
  );
  const limits = getSession14DemoLimitsForClass(normalizedClassId);
  let anyStudentEvalMutated = false;
  let needsClassDocRefreshForNextEval = false;

  for (const row of targetRows) {
    ensureQueueNotStopped();
    const stu = studentMap.get(row.studentId);
    const fullName = stu?.fullName || row.studentId;

    if (stu && Number(stu.isActive ?? 1) === 0) {
      summary.skippedCount++;
      summary.results.push({
        studentId: row.studentId,
        fullName,
        status: "SKIPPED",
        errorMessage: "Bỏ qua học viên đã nghỉ/bảo lưu (isActive = 0).",
      });
      continue;
    }

    const freshRow = session14EvalRepo.findOne(normalizedClassId, row.studentId);
    if (!freshRow || freshRow.status !== "APPROVED") {
      if (options.skipUnapproved || freshRow?.status === "VERIFIED") {
        summary.skippedCount++;
        summary.results.push({
          studentId: row.studentId,
          fullName,
          status: "SKIPPED",
          errorMessage:
            freshRow?.status === "VERIFIED"
              ? "Học viên đã nộp xác thực (VERIFIED) trước đó."
              : "Bỏ qua học viên chưa bấm Duyệt (APPROVED).",
        });
        continue;
      }
      session14EvalRepo.demoteToWaitingApproval(
        normalizedClassId,
        row.studentId,
        "Chưa được bấm Duyệt (APPROVED) trước khi đẩy lên LMS."
      );
      summary.demotedCount++;
      summary.results.push({
        studentId: row.studentId,
        fullName,
        status: "DEMOTED_DRIFT",
        errorMessage: "Bản ghi chưa ở trạng thái APPROVED. Đã chuyển về WAITING_APPROVAL.",
      });
      continue;
    }

    if (!verifySession14EvalIntegrity(freshRow)) {
      session14EvalRepo.demoteToWaitingApproval(
        normalizedClassId,
        row.studentId,
        "Phát hiện nội dung đánh giá Buổi 14 bị thay đổi sau khi duyệt (Hash Drift)."
      );
      summary.demotedCount++;
      summary.results.push({
        studentId: row.studentId,
        fullName,
        status: "DEMOTED_DRIFT",
        errorMessage: "Nội dung đã thay đổi sau khi duyệt (Hash Drift). Vui lòng duyệt lại.",
      });
      continue;
    }

    const expectedHash = freshRow.contentHash;
    const pinnedEvalDraftVersion = freshRow.draftVersion;

    try {
      if (needsClassDocRefreshForNextEval) {
        const refreshedEvalDoc = await fetchClassWriteContext({
          classId: normalizedClassId,
          lmsClassId,
          graphqlEndpoint: options.graphqlEndpoint,
          authTokenOverride: options.authTokenOverride,
        });
        const refreshedEvalSlot14 = findSlotBySessionNumber(refreshedEvalDoc, 14);
        const refreshedEvalSlot14Id = String(refreshedEvalSlot14?._id || "").trim();
        if (!refreshedEvalSlot14Id || refreshedEvalSlot14Id !== slot14Id) {
          throw new LmsWriteStrictError(
            `[Identity Guard] Mã buổi 14 đọc lại trước khi ghi đánh giá cho '${fullName}' ('${
              refreshedEvalSlot14Id || "(trống)"
            }') không khớp mã buổi ban đầu ('${slot14Id}').`
          );
        }
        classDoc = refreshedEvalDoc;
        classSiteId = String(classDoc?.centre?.id || "").trim() || classSiteId;
        courseProcess = resolveClassCourseProcess(classDoc);
        courseProcessId =
          String(classDoc?.courseProcessId || courseProcess?.id || courseProcess?._id || "").trim() ||
          courseProcessId;
        needsClassDocRefreshForNextEval = false;
      }
      const currentSlot14 = findSlotBySessionNumber(classDoc, 14);
      const lmsStudentId = resolveLmsStudentIdForRecord(
        row.studentId,
        fullName,
        classDoc,
        currentSlot14,
        normalizedClassId
      );
      assertStudentActiveInLiveClassRoster(
        lmsStudentId,
        fullName,
        classDoc,
        "ghi đánh giá Buổi 14"
      );
      const preAttMatches = (currentSlot14?.studentAttendance || []).filter(
        (a: any) => String(a?.student?.id || "").trim() === lmsStudentId
      );
      if (preAttMatches.length !== 1 || !preAttMatches[0]?._id) {
        throw new LmsWriteStrictError(
          preAttMatches.length > 1
            ? `[Identity Guard] Phát hiện ${preAttMatches.length} bản ghi điểm danh trùng nhau tại Buổi 14 cho học viên '${fullName}' (${lmsStudentId}). Đã chặn ghi đánh giá Buổi 14.`
            : `[Identity Guard] Không tìm thấy studentAttendanceId tại Buổi 14 cho học viên '${fullName}'.`
        );
      }
      const stuAtt = preAttMatches[0];

      const compScores = parseSession14CompetencyScores(freshRow.competencyJson);
      const demoScores = parseSession14DemoScores(freshRow.demoScoresJson, normalizedClassId);
      const demoTotal =
        Math.round(
          (demoScores.algorithm +
            demoScores.creativity +
            demoScores.communication +
            demoScores.problemSolving +
            demoScores.computerSkills) *
            100
        ) / 100;

      // Build `byAreas` dynamically from `courseProcess.finalSession` -> fallback `stuAtt.commentByAreas` -> defaults
      const byAreas: Array<Record<string, unknown>> = [];
      const enrichedStu = enrichedByStudent.get(row.studentId);
      const isStuAbsentS14 =
        /ABSENT|OFF|VANG/i.test(String(stuAtt?.status || "")) ||
        Boolean(enrichedStu?.isAbsent);

      // 1) DEMO Area (`demoQuestions`) — skip when class is SPCK-exempt (`PTB`/`CSB`) and LMS has no DEMO area
      const cpDemoArea = Array.isArray(courseProcess?.finalSession?.demoScore?.commentAreas)
        ? courseProcess.finalSession.demoScore.commentAreas[0]
        : null;
      const existingDemoArea = Array.isArray(stuAtt?.commentByAreas)
        ? stuAtt.commentByAreas.find((a: any) => String(a?.type || "").toUpperCase() === "DEMO")
        : null;
      const includeDemoArea = !isSpckExempt || Boolean(cpDemoArea || existingDemoArea);
      let demoAreaHtml = "";
      let demoQuestionsPayload: Array<{
        courseProcessDemoDetailId?: string;
        title: string;
        result: boolean;
        score: number;
        maxScore: number;
      }> = [];

      if (includeDemoArea) {
        const demoCommentAreaId = String(
          cpDemoArea?.id ||
            existingDemoArea?.commentAreaId ||
            (isLego
              ? "683e8936dd5f276209a4af26"
              : isRobotics
              ? "66c810fc6ae1a9fab63875fd"
              : "665e88ae181e0e47f6c65642")
        );
        const courseProcessDemoId = String(
          courseProcess?.finalSession?.demoScore?.id ||
            existingDemoArea?.courseProcessDemoId ||
            ""
        ).trim();

        const liveCpDemoItems = Array.isArray(cpDemoArea?.demo)
          ? cpDemoArea.demo
          : Array.isArray(cpDemoArea?.demoDetails)
          ? cpDemoArea.demoDetails
          : [];

        const rawDemoDetails: Array<{ id: string; title: string; maxScore: number }> =
          liveCpDemoItems.length >= 5
            ? liveCpDemoItems.map((d: any) => ({
                id: String(d.id || ""),
                title: String(d.title || ""),
                maxScore: Number(d.maxScore ?? d.score ?? 0),
              }))
            : Array.isArray(existingDemoArea?.demoQuestions) &&
                existingDemoArea.demoQuestions.length >= 5
            ? existingDemoArea.demoQuestions.map((q: any) => ({
                id: String(q.courseProcessDemoDetailId || ""),
                title: String(q.title || ""),
                maxScore: Number(q.maxScore || 0),
              }))
            : [
                { id: "demo_algo", title: "Tư duy máy tính, tư duy thuật toán", maxScore: limits.algorithm },
                { id: "demo_crea", title: isLego ? "Tư duy sáng tạo mô hình" : "Tư duy sáng tạo", maxScore: limits.creativity },
                { id: "demo_comm", title: "Kỹ năng giao tiếp, hợp tác", maxScore: limits.communication },
                { id: "demo_prob", title: "Kỹ năng giải quyết vấn đề", maxScore: limits.problemSolving },
                { id: "demo_comp", title: isLego ? "Kỹ năng sử dụng công nghệ" : "Kỹ năng sử dụng máy tính", maxScore: limits.computerSkills },
              ];

        demoQuestionsPayload = rawDemoDetails.slice(0, 5).map((det, idx) => {
          const key = mapDemoDetailTitleToKey(det.title, idx, isRobotics, isLego);
          const scoreVal = Number(demoScores[key] || 0);
          const cap = det.maxScore > 0 ? det.maxScore : Number(limits[key] || 5);
          if (scoreVal > cap + 1e-6) {
            throw new LmsWriteStrictError(
              `[Score Cap] Điểm Demo '${det.title}' (${scoreVal}) vượt quá trần tối đa trên LMS (${cap}) cho '${fullName}'.`
            );
          }
          return {
            ...(det.id ? { courseProcessDemoDetailId: det.id } : {}),
            title: det.title,
            // MindX LMS GraphQL schema defines `DemoQuestionsInput.result` as `Boolean` (live LMS stores `false`).
            result: false,
            score: scoreVal,
            maxScore: cap,
          };
        });

        const demoAreaName = String(
          cpDemoArea?.name || (isRobotics ? "Demo2024 | ROB" : "Demo2024")
        ).trim();
        demoAreaHtml = buildDemoAreaSummaryHtml(demoAreaName, demoTotal, demoQuestionsPayload);
        byAreas.push({
          commentAreaId: demoCommentAreaId,
          type: "DEMO",
          grade: demoTotal,
          content: demoAreaHtml,
          ...(courseProcessDemoId ? { courseProcessDemoId } : {}),
          demoQuestions: demoQuestionsPayload,
        });
      }

      // 2) [ĐNL] RATE Areas (7 areas for LEGO RBT 4+/6+, 9 areas for Coding & VEX Robotics)
      const finalEvalEntries = Array.isArray(courseProcess?.finalSession?.finalEvaluations)
        ? courseProcess.finalSession.finalEvaluations
        : [];
      const flattenedCpAreas: Array<{
        id: string;
        name: string;
        type: string;
        finalEvalId?: string;
        finalEvalTitle?: string;
        rates?: Array<{ value?: number; commentSamples?: string[] }>;
      }> = [];
      for (const fe of finalEvalEntries) {
        const areas = Array.isArray(fe?.commentAreas) ? fe.commentAreas : [];
        for (const ca of areas) {
          flattenedCpAreas.push({
            id: String(ca?.id || ""),
            name: String(ca?.name || ""),
            type: String(ca?.type || "").toUpperCase(),
            finalEvalId: fe?.id ? String(fe.id) : undefined,
            finalEvalTitle: fe?.title ? String(fe.title) : undefined,
            rates: Array.isArray(ca?.rates) ? ca.rates : undefined,
          });
        }
      }

      const minRateAreas = isLego ? 7 : 9;
      const rateAreasSource: Array<{
        id: string;
        name: string;
        type: string;
        finalEvalId?: string;
        finalEvalTitle?: string;
        rates?: Array<{ value?: number; commentSamples?: string[] }>;
      }> =
        flattenedCpAreas.filter((a) => a.type === "RATE").length >= minRateAreas
          ? flattenedCpAreas.filter((a) => a.type === "RATE")
          : Array.isArray(stuAtt?.commentByAreas) &&
            stuAtt.commentByAreas.filter((a: any) => String(a?.type || "").toUpperCase() === "RATE")
              .length >= minRateAreas
          ? stuAtt.commentByAreas
              .filter((a: any) => String(a?.type || "").toUpperCase() === "RATE")
              .map((a: any) => ({
                id: String(a.commentAreaId || ""),
                name: "",
                type: "RATE",
                finalEvalId: a.courseProcessFinalEvaluationId,
                finalEvalTitle: a.courseProcessFinalEvaluationTitle,
              }))
          : isLego
          ? LEGO_COMPETENCY_AREA_SPECS.map((s) => ({
              id: s.commentAreaId,
              name: s.labelVi,
              type: "RATE",
              finalEvalTitle: s.finalEvalTitle,
            }))
          : COMPETENCY_AREA_SPECS.map((s) => ({
              id:
                isRobotics &&
                !isLego &&
                Array.isArray(s.aliasCommentAreaIds) &&
                s.aliasCommentAreaIds.length > 0
                  ? s.aliasCommentAreaIds[0]
                  : s.commentAreaId,
              name: isRobotics && s.roboticsLabelVi ? s.roboticsLabelVi : s.labelVi,
              type: "RATE",
            }));

      const usedCompKeys = new Set<keyof CompetencyScores>();
      const fallbackRateOrder: Array<keyof CompetencyScores> = isLego
        ? LEGO_COMPETENCY_AREA_SPECS.map((s) => s.key)
        : [...SESSION14_COMPETENCY_KEYS];
      const expectedRateChecks: Array<{ areaId: string; grade: number; key: keyof CompetencyScores }> = [];
      const s14RateEntriesForComposite: Array<{
        sectionTitle: string;
        areaName: string;
        grade: number;
        content?: string;
      }> = [];
      for (let idx = 0; idx < rateAreasSource.length; idx++) {
        const area = rateAreasSource[idx];
        let matchedKey = matchCompetencyKeyForArea(area.id, area.name);
        if (!matchedKey || usedCompKeys.has(matchedKey)) {
          const fallbackKey =
            fallbackRateOrder.find((k) => !usedCompKeys.has(k)) ||
            fallbackRateOrder[idx % fallbackRateOrder.length];
          matchedKey = fallbackKey;
        }
        usedCompKeys.add(matchedKey);
        const rating = Math.min(5, Math.max(1, Math.round(Number(compScores[matchedKey]) || 4)));
        const rateContent = resolveRateSampleContent(area.rates, rating);
        const fallbackSpec = isLego
          ? LEGO_COMPETENCY_AREA_SPECS.find((s) => s.key === matchedKey)
          : COMPETENCY_AREA_SPECS.find((s) => s.key === matchedKey);
        const displayAreaName =
          String(area.name || "").trim() ||
          (fallbackSpec
            ? "roboticsLabelVi" in fallbackSpec && isRobotics && fallbackSpec.roboticsLabelVi
              ? fallbackSpec.roboticsLabelVi
              : fallbackSpec.labelVi
            : String(matchedKey));
        s14RateEntriesForComposite.push({
          sectionTitle: String(area.finalEvalTitle || "ĐÁNH GIÁ NĂNG LỰC").trim(),
          areaName: displayAreaName,
          grade: rating,
          ...(rateContent ? { content: rateContent } : {}),
        });
        expectedRateChecks.push({ areaId: area.id, grade: rating, key: matchedKey });
        byAreas.push({
          commentAreaId: area.id,
          type: "RATE",
          grade: rating,
          ...(rateContent ? { content: rateContent } : {}),
          ...(area.finalEvalId ? { courseProcessFinalEvaluationId: area.finalEvalId } : {}),
          ...(area.finalEvalTitle
            ? { courseProcessFinalEvaluationTitle: area.finalEvalTitle }
            : {}),
        });
      }

      // 3) Robotics "Xếp hạng học viên trên lớp" (`665e8440181e0e47f6c654c1` or LEGO `67b54307f79c7bc326e017ff`, type: "CONTENT")
      // NEVER touch Coding CONTENT areas with Robotics criteria/maxes (e.g. 1.25 / "Robot")
      const contentAreaFromCp = flattenedCpAreas.find(
        (a) =>
          a.id === "665e8440181e0e47f6c654c1" ||
          (isLego && (a.id === "67b54307f79c7bc326e017ff" || /đánh giá chung/i.test(a.name))) ||
          /xếp hạng/i.test(a.name) ||
          (isRobotics && a.type === "CONTENT")
      );
      const existingContentArea = Array.isArray(stuAtt?.commentByAreas)
        ? stuAtt.commentByAreas.find(
            (a: any) =>
              String(a?.commentAreaId || "") === "665e8440181e0e47f6c654c1" ||
              (isLego && String(a?.commentAreaId || "") === "67b54307f79c7bc326e017ff") ||
              (isRobotics && String(a?.type || "").toUpperCase() === "CONTENT")
          )
        : null;
      const cleanAwardRanking = String(freshRow.awardRanking || "").trim();
      const shouldEmitRoboticsAwardArea = isRobotics;
      const shouldEmitExplicitCodingAwardArea =
        !isRobotics &&
        cleanAwardRanking.length > 0 &&
        Boolean(contentAreaFromCp || existingContentArea);

      let expectedAwardAreaId = "";
      let expectedAwardGrade = 0;
      let expectedAwardHtml = "";

      if (shouldEmitRoboticsAwardArea) {
        expectedAwardAreaId = String(
          contentAreaFromCp?.id ||
            existingContentArea?.commentAreaId ||
            (isLego ? "67b54307f79c7bc326e017ff" : "665e8440181e0e47f6c654c1")
        );
        expectedAwardGrade =
          freshRow.awardRankGrade !== undefined && freshRow.awardRankGrade !== null
            ? Math.min(5, Math.max(0, Math.round(Number(freshRow.awardRankGrade))))
            : resolveRoboticsAwardRankGrade({
                manualGrade: freshRow.awardRankGrade ?? null,
                isAbsent: isStuAbsentS14,
                awardRank: enrichedStu?.awardRank ?? null,
                demoTotalScore: demoTotal,
                awardRankingText: cleanAwardRanking || enrichedStu?.awardLabel || "",
              });
        expectedAwardHtml = formatRoboticsAwardRankingHtmlForLms({
          classId: normalizedClassId,
          awardRanking: cleanAwardRanking,
          demoScores,
          demoTotalScore: demoTotal,
          demoJudgeNote: freshRow.demoJudgeNote || "",
          awardLabel: enrichedStu?.awardLabel || "",
        });
        if (expectedAwardHtml.trim().length > 0) {
          byAreas.push({
            commentAreaId: expectedAwardAreaId,
            type: "CONTENT",
            grade: expectedAwardGrade,
            content: expectedAwardHtml,
            ...(contentAreaFromCp?.finalEvalId
              ? { courseProcessFinalEvaluationId: contentAreaFromCp.finalEvalId }
              : {}),
            ...(contentAreaFromCp?.finalEvalTitle
              ? { courseProcessFinalEvaluationTitle: contentAreaFromCp.finalEvalTitle }
              : {}),
          });
        } else {
          // Absent Robotics student (empty award/demo/note): never emit CONTENT area with content: ""
          expectedAwardAreaId = "";
        }
      } else if (shouldEmitExplicitCodingAwardArea) {
        expectedAwardAreaId = String(
          contentAreaFromCp?.id || existingContentArea?.commentAreaId
        );
        expectedAwardGrade =
          freshRow.awardRankGrade !== undefined && freshRow.awardRankGrade !== null
            ? Math.min(5, Math.max(0, Math.round(Number(freshRow.awardRankGrade))))
            : Number(existingContentArea?.grade ?? 0);
        expectedAwardHtml = `<p>${escapeHtmlText(cleanAwardRanking)}</p>`;
        byAreas.push({
          commentAreaId: expectedAwardAreaId,
          type: "CONTENT",
          grade: expectedAwardGrade,
          content: expectedAwardHtml,
          ...(contentAreaFromCp?.finalEvalId
            ? { courseProcessFinalEvaluationId: contentAreaFromCp.finalEvalId }
            : {}),
          ...(contentAreaFromCp?.finalEvalTitle
            ? { courseProcessFinalEvaluationTitle: contentAreaFromCp.finalEvalTitle }
            : {}),
        });
      }

      const assertEvalStillPinnedApproved = (stageLabel: string): void => {
        const liveStuCheck = studentRepo.findOne(row.studentId, normalizedClassId);
        if (liveStuCheck && Number(liveStuCheck.isActive ?? 1) === 0) {
          throw new LmsWriteStrictError(
            `[Active Guard] Học viên '${fullName}' đã bị chuyển ngừng hoạt động (isActive = 0) ${stageLabel}.`
          );
        }
        const latestCheck = session14EvalRepo.findOne(normalizedClassId, row.studentId);
        if (
          !latestCheck ||
          latestCheck.status !== "APPROVED" ||
          Number(latestCheck.draftVersion) !== Number(pinnedEvalDraftVersion) ||
          computeSession14EvalHash(latestCheck) !== expectedHash
        ) {
          throw new LmsWriteStrictError(
            `[Integrity Guard] Bản ghi Buổi 14 của '${fullName}' đã thay đổi ${stageLabel}.`
          );
        }
      };

      // Re-verify CAS version & hash right before mutating LMS
      assertEvalStillPinnedApproved("trước khi ghi điểm/nhận xét Buổi 14");

      const session14CompositeCommentHtml = buildSession14CompositeCommentHtml({
        demoHtml: demoAreaHtml,
        rateEntries: s14RateEntriesForComposite,
        awardSectionTitle:
          contentAreaFromCp?.finalEvalTitle ||
          contentAreaFromCp?.name ||
          "XẾP HẠNG GIẢI CỦA HỌC VIÊN",
        awardHtml: expectedAwardHtml,
        fallbackComment: String(stuAtt.comment || ""),
      });

      // Mutate Slot Comment (`UpdateSlotComment`)
      await runLmsWriteGql<any>({
        query: LMS_UPDATE_SLOT_COMMENT_MUTATION,
        variables: {
          payload: {
            classId: lmsClassId,
            slotId: slot14Id,
            ...(classSiteId ? { classSiteId } : {}),
            sessionNumber: 14,
            ...(courseProcessId ? { courseProcessId } : {}),
            studentComment: {
              studentAttendanceId: String(stuAtt._id),
              studentId: lmsStudentId,
              content: session14CompositeCommentHtml,
              byAreas,
            },
          },
        },
        operationName: "UpdateSlotComment",
        graphqlEndpoint: options.graphqlEndpoint,
        authTokenOverride: options.authTokenOverride,
        beforeDispatch: () =>
          assertEvalStillPinnedApproved("ngay trước khi phát yêu cầu UpdateSlotComment"),
      });
      anyStudentEvalMutated = true;
      needsClassDocRefreshForNextEval = true;

      // Step B2: `studentLetters` (with APPROVED lock guard).
      // Live MindX LMS `FindOneByCriteria` returns GraphQL error `{ message: "Not found" }`
      // when a student does not have a StudentLetter yet -> treat cleanly as `null` so CreateStudentLetters runs.
      let existingLetter: any = null;
      try {
        const existingLetterRes = await runLmsWriteGql<any>({
          query: LMS_FIND_ONE_STUDENT_LETTER_QUERY,
          variables: {
            payload: {
              classId_equals: lmsClassId,
              studentId_equals: lmsStudentId,
            },
          },
          operationName: "FindOneByCriteria",
          graphqlEndpoint: options.graphqlEndpoint,
          authTokenOverride: options.authTokenOverride,
        });
        existingLetter = existingLetterRes?.findOneByCriteria || null;
      } catch (lookupErr) {
        const lookupMsg = lookupErr instanceof Error ? lookupErr.message : String(lookupErr);
        if (/\bnot\s*found\b/i.test(lookupMsg)) {
          existingLetter = null;
        } else {
          throw lookupErr;
        }
      }

      // [I05 v3.9.36] Strictly verify StudentLetter identity `{id, studentId, classId}` returned
      // by `FindOneByCriteria` BEFORE honoring APPROVED lock or dispatching `UpdateStudentLetters`!
      if (existingLetter) {
        const existingLetterId = String(existingLetter?.id || "").trim();
        const existingLetterStudentId = String(existingLetter?.studentId || "").trim();
        const existingLetterClassId = String(existingLetter?.classId || "").trim();
        if (
          !existingLetterId ||
          !existingLetterStudentId ||
          existingLetterStudentId !== lmsStudentId ||
          !existingLetterClassId ||
          existingLetterClassId !== lmsClassId
        ) {
          throw new LmsWriteStrictError(
            `[Identity Guard] Thư StudentLetter tra cứu từ LMS không khớp học viên/lớp mục tiêu (id='${existingLetterId || "(trống)"}', studentId='${existingLetterStudentId || "(trống)"}' != '${lmsStudentId}', classId='${existingLetterClassId || "(trống)"}' != '${lmsClassId}'). Đã chặn UpdateStudentLetters.`
          );
        }
      }

      const existingLetterStatus = String(existingLetter?.status || "").toUpperCase();
      let letterLockedApproved = false;
      let expectedWrittenLetterId = "";
      let expectedRenderedLetterPlain = "";

      if (existingLetter && existingLetterStatus === "APPROVED") {
        letterLockedApproved = true;
        const warnMsg = `Thư StudentLetter của '${fullName}' đang ở trạng thái APPROVED đã khóa bởi quản lý — giữ nguyên thư cũ, chỉ cập nhật & xác minh bảng ĐNL/Demo.`;
        summary.warnings!.push(warnMsg);
        jobLogRepo.add({
          jobId,
          jobType: "UPLOAD_SESSION14_EVAL",
          classId: normalizedClassId,
          sessionId: `${normalizedClassId}_SESS_14_EVAL`,
          studentId: row.studentId,
          level: "WARN",
          message: warnMsg,
        });
      } else {
        const existingSourceContent = String(existingLetter?.sourceContent || "").trim();
        const defaultTpl =
          !existingSourceContent || !existingLetter?.emailTemplateId
            ? await getDefaultStudentLetterTemplate()
            : null;
        const resolvedSourceContent = existingSourceContent || defaultTpl?.content || "";
        const emailTemplateId = String(
          existingLetter?.emailTemplateId || defaultTpl?.id || ""
        ).trim();
        if (!emailTemplateId && !existingLetter?.id) {
          throw new Error(
            `Không lấy được EmailTemplateId StudentLetter từ LMS API cho '${fullName}'.`
          );
        }

        // [I05 v3.9.36] Re-check approved draftVersion & hash right after async letter/template lookup
        // and immediately before mutating StudentLetters so stale content is NEVER sent!
        assertEvalStillPinnedApproved("trong lúc tra cứu Thư từ MindX trước khi gửi thư");

        const letterRendered = renderStudentLetterHtml({
          sourceContent: resolvedSourceContent,
          existingMacros: Array.isArray(existingLetter?.macros) ? existingLetter.macros : [],
          learnedFromMindx: freshRow.learnedFromMindx,
          suggestionsFromMindx: freshRow.suggestionsFromMindx,
          futureDirection: freshRow.futureDirection,
          fullName,
          className: String(classDoc?.name || normalizedClassId),
          courseName: String(classDoc?.course?.name || classDoc?.name || normalizedClassId),
        });
        expectedRenderedLetterPlain = normalizePlainTextForEval(letterRendered.html);

        if (existingLetter?.id) {
          expectedWrittenLetterId = String(existingLetter.id).trim();
          const updLetterRes = await runLmsWriteGql<any>({
            query: LMS_UPDATE_STUDENT_LETTERS_MUTATION,
            variables: {
              payload: {
                id: expectedWrittenLetterId,
                ...(emailTemplateId ? { emailTemplateId } : {}),
                sourceContent: letterRendered.sourceContent,
                content: letterRendered.html,
                macros: letterRendered.macros,
              },
            },
            operationName: "UpdateStudentLetters",
            graphqlEndpoint: options.graphqlEndpoint,
            authTokenOverride: options.authTokenOverride,
            beforeDispatch: () =>
              assertEvalStillPinnedApproved("ngay trước khi phát yêu cầu UpdateStudentLetters"),
          });
          const returnedUpdLetterId = String(
            updLetterRes?.studentLetters?.update?.id || ""
          ).trim();
          if (returnedUpdLetterId && returnedUpdLetterId !== expectedWrittenLetterId) {
            throw new LmsWriteStrictError(
              `[Read-after-Write] Phản hồi UpdateStudentLetters trả về mã thư '${returnedUpdLetterId}' không khớp mã thư mục tiêu '${expectedWrittenLetterId}' cho '${fullName}'.`
            );
          }
        } else {
          const createLetterRes = await runLmsWriteGql<any>({
            query: LMS_CREATE_STUDENT_LETTERS_MUTATION,
            variables: {
              payload: {
                studentId: lmsStudentId,
                classId: lmsClassId,
                emailTemplateId,
                sourceContent: letterRendered.sourceContent,
                content: letterRendered.html,
                macros: letterRendered.macros,
              },
            },
            operationName: "CreateStudentLetters",
            graphqlEndpoint: options.graphqlEndpoint,
            authTokenOverride: options.authTokenOverride,
            beforeDispatch: () =>
              assertEvalStillPinnedApproved("ngay trước khi phát yêu cầu CreateStudentLetters"),
          });
          expectedWrittenLetterId = String(
            createLetterRes?.studentLetters?.create?.id || ""
          ).trim();
        }
      }

      // Mandatory Read-after-Write GraphQL Verification
      classDoc = await fetchClassWriteContext({
        classId: normalizedClassId,
        lmsClassId,
        graphqlEndpoint: options.graphqlEndpoint,
        authTokenOverride: options.authTokenOverride,
      });
      classSiteId = String(classDoc?.centre?.id || "").trim() || classSiteId;
      courseProcess = resolveClassCourseProcess(classDoc);
      courseProcessId =
        String(classDoc?.courseProcessId || courseProcess?.id || courseProcess?._id || "").trim() ||
        courseProcessId;
      needsClassDocRefreshForNextEval = false;
      assertStudentActiveInLiveClassRoster(
        lmsStudentId,
        fullName,
        classDoc,
        "xác minh đánh giá Buổi 14"
      );
      const verifiedSlot14 = findSlotBySessionNumber(classDoc, 14);
      // [I06 v3.9.36] Verify exact slot14._id and exact stuAtt._id on Read-after-Write!
      if (String(verifiedSlot14?._id || "").trim() !== slot14Id) {
        throw new LmsWriteStrictError(
          `[Read-after-Write] Mã buổi 14 đọc lại từ LMS ('${String(
            verifiedSlot14?._id || "(trống)"
          )}') không khớp mã buổi đã ghi ('${slot14Id}') cho '${fullName}'.`
        );
      }
      const verifiedStuAttMatches = (verifiedSlot14?.studentAttendance || []).filter(
        (a: any) => String(a?.student?.id || "").trim() === lmsStudentId
      );
      if (verifiedStuAttMatches.length !== 1) {
        throw new LmsWriteStrictError(
          `[Read-after-Write] Mong đợi đúng 1 bản ghi điểm danh Buổi 14 cho '${fullName}' (${lmsStudentId}), nhưng đọc lại thấy ${verifiedStuAttMatches.length} bản ghi.`
        );
      }
      const verifiedStuAtt = verifiedStuAttMatches[0];
      if (
        !verifiedStuAtt?._id ||
        String(verifiedStuAtt._id).trim() !== String(stuAtt._id).trim()
      ) {
        throw new LmsWriteStrictError(
          `[Read-after-Write] Mã điểm danh studentAttendanceId đọc lại từ LMS ('${String(
            verifiedStuAtt?._id || "(trống)"
          )}') không khớp bản ghi đã gửi ('${String(stuAtt._id)}') cho '${fullName}'.`
        );
      }
      const expectedCompositeCommentPlain = normalizePlainTextForEval(
        session14CompositeCommentHtml
      );
      const actualCompositeCommentPlain = normalizePlainTextForEval(
        String(verifiedStuAtt?.comment || "")
      );
      if (
        expectedCompositeCommentPlain &&
        actualCompositeCommentPlain !== expectedCompositeCommentPlain
      ) {
        throw new LmsWriteStrictError(
          `[Read-after-Write] Nội dung nhận xét tổng hợp Buổi 14 đọc lại từ LMS không khớp bản đã gửi cho '${fullName}'.`
        );
      }
      const verifiedAreas: any[] = Array.isArray(verifiedStuAtt?.commentByAreas)
        ? verifiedStuAtt.commentByAreas
        : [];

      // Verify 5 Demo scores + total Demo grade (only when DEMO area is applicable on LMS)
      if (includeDemoArea) {
        // [J13 v3.9.37] Require exact 1 DEMO area (reject missing or duplicate/extra DEMO areas)
        const verifiedDemoAreas = verifiedAreas.filter(
          (a) => a && typeof a === "object" && String(a?.type || "").toUpperCase() === "DEMO"
        );
        if (verifiedDemoAreas.length !== 1) {
          throw new LmsWriteStrictError(
            `[Read-after-Write] Mong đợi đúng 1 vùng điểm Demo trên LMS cho '${fullName}', nhưng đọc lại thấy ${verifiedDemoAreas.length} vùng DEMO.`
          );
        }
        const verifiedDemoArea = verifiedDemoAreas[0];
        // [I06 v3.9.36] Verify verifiedDemoArea.grade matches expected demoTotal (respecting 2dp/Float32 rounding)
        const rawDemoGrade = verifiedDemoArea?.grade;
        const hasValidDemoGrade =
          rawDemoGrade !== null &&
          rawDemoGrade !== undefined &&
          typeof rawDemoGrade !== "boolean" &&
          String(rawDemoGrade).trim() !== "" &&
          Number.isFinite(Number(rawDemoGrade));
        if (!hasValidDemoGrade || Math.abs(Number(rawDemoGrade) - Number(demoTotal)) > 0.011) {
          throw new LmsWriteStrictError(
            `[Read-after-Write] Tổng điểm Demo đọc lại từ LMS (${String(
              rawDemoGrade ?? "(trống)"
            )}) không khớp tổng điểm đã duyệt (${demoTotal}) cho '${fullName}'.`
          );
        }

        const verifiedDemoQs: any[] = Array.isArray(verifiedDemoArea?.demoQuestions)
          ? verifiedDemoArea.demoQuestions
          : [];
        // [J13 v3.9.37] Require exact length (5) with 0 extras/duplicates!
        if (verifiedDemoQs.length !== demoQuestionsPayload.length) {
          throw new LmsWriteStrictError(
            `[Read-after-Write] Điểm Demo đọc lại từ LMS không đúng số tiêu chí (${verifiedDemoQs.length}/${demoQuestionsPayload.length}) cho '${fullName}'.`
          );
        }
        // [I06 v3.9.36 + J13 v3.9.37] Match all 5 demoQuestions strictly & uniquely by `courseProcessDemoDetailId` (or title)
        const matchedDemoIndices = new Set<number>();
        for (let i = 0; i < demoQuestionsPayload.length; i++) {
          const expQ = demoQuestionsPayload[i];
          const expDetailId = String(expQ.courseProcessDemoDetailId || "").trim();
          const candidateIndices: number[] = [];
          for (let qIdx = 0; qIdx < verifiedDemoQs.length; qIdx++) {
            const q = verifiedDemoQs[qIdx];
            const isMatch = expDetailId
              ? String(q?.courseProcessDemoDetailId || "").trim() === expDetailId
              : normalizeVietnameseName(String(q?.title || "")) ===
                normalizeVietnameseName(expQ.title);
            if (isMatch) candidateIndices.push(qIdx);
          }
          if (candidateIndices.length !== 1 || matchedDemoIndices.has(candidateIndices[0])) {
            throw new LmsWriteStrictError(
              `[Read-after-Write] Tiêu chí điểm Demo '${expQ.title}'${
                expDetailId ? ` (id=${expDetailId})` : ""
              } đọc lại có ${candidateIndices.length} bản ghi khớp (yêu cầu duy nhất 1) cho '${fullName}'.`
            );
          }
          const matchedIdx = candidateIndices[0];
          matchedDemoIndices.add(matchedIdx);
          const actQ = verifiedDemoQs[matchedIdx];
          const rawScore = actQ?.score;
          const hasValidNumericScore =
            rawScore !== null &&
            rawScore !== undefined &&
            typeof rawScore !== "boolean" &&
            String(rawScore).trim() !== "" &&
            Number.isFinite(Number(rawScore));
          if (!hasValidNumericScore || Math.abs(Number(rawScore) - Number(expQ.score)) > 1e-4) {
            throw new LmsWriteStrictError(
              `[Read-after-Write] Điểm Demo '${expQ.title}'${
                expDetailId ? ` (id=${expDetailId})` : ""
              } đọc lại (${actQ?.score ?? "không hợp lệ"}) không khớp bản đã duyệt (${expQ.score}) cho '${fullName}'.`
            );
          }
        }
        if (matchedDemoIndices.size !== verifiedDemoQs.length) {
          throw new LmsWriteStrictError(
            `[Read-after-Write] Phát hiện tiêu chí điểm Demo dư thừa hoặc trùng lặp trên LMS cho '${fullName}'.`
          );
        }
      }

      // [J13 v3.9.37] Verify 9 [ĐNL] ratings with strict type === "RATE" and zero duplicate commentAreaIds
      const verifiedRateAreas = verifiedAreas.filter(
        (a) => a && typeof a === "object" && String(a?.type || "").toUpperCase() === "RATE"
      );
      const rateAreaIdCounts = new Map<string, number>();
      for (const ra of verifiedRateAreas) {
        const aid = String(ra?.commentAreaId || "").trim();
        if (aid) {
          rateAreaIdCounts.set(aid, (rateAreaIdCounts.get(aid) || 0) + 1);
        }
      }
      for (const [aid, cnt] of rateAreaIdCounts.entries()) {
        if (cnt > 1) {
          throw new LmsWriteStrictError(
            `[Read-after-Write] Phát hiện ${cnt} vùng điểm năng lực RATE trùng mã '${aid}' trên LMS cho '${fullName}'.`
          );
        }
      }

      for (const chk of expectedRateChecks) {
        const cleanAreaId = String(chk.areaId || "").trim();
        const matchingRates = verifiedRateAreas.filter(
          (a) => String(a?.commentAreaId || "").trim() === cleanAreaId
        );
        if (matchingRates.length !== 1) {
          throw new LmsWriteStrictError(
            `[Read-after-Write] Điểm năng lực [ĐNL] (${chk.key}=${chk.grade}) mong đợi đúng 1 vùng loại RATE (id=${cleanAreaId}) nhưng đọc lại thấy ${matchingRates.length} vùng trên LMS cho '${fullName}'.`
          );
        }
        const actArea = matchingRates[0];
        const rawRateGrade = actArea?.grade;
        const hasValidRate =
          rawRateGrade !== null &&
          rawRateGrade !== undefined &&
          typeof rawRateGrade !== "boolean" &&
          String(rawRateGrade).trim() !== "" &&
          Number.isFinite(Number(rawRateGrade));
        if (!hasValidRate || Number(rawRateGrade) !== chk.grade) {
          throw new LmsWriteStrictError(
            `[Read-after-Write] Điểm năng lực [ĐNL] (${chk.key}=${chk.grade}) chưa khớp trên LMS cho '${fullName}'.`
          );
        }
      }

      // Verify Robotics award area (`grade` + `content`)
      if (expectedAwardAreaId) {
        const actAward = verifiedAreas.find(
          (a) =>
            String(a?.commentAreaId || "") === expectedAwardAreaId ||
            String(a?.type || "").toUpperCase() === "CONTENT"
        );
        const rawAwardGrade = actAward?.grade;
        const hasValidAwardGrade =
          rawAwardGrade !== null &&
          rawAwardGrade !== undefined &&
          typeof rawAwardGrade !== "boolean" &&
          String(rawAwardGrade).trim() !== "" &&
          Number.isFinite(Number(rawAwardGrade));
        if (!actAward || !hasValidAwardGrade || Number(rawAwardGrade) !== expectedAwardGrade) {
          throw new LmsWriteStrictError(
            `[Read-after-Write] Số thứ hạng Robotics (${expectedAwardGrade}) đọc lại từ LMS không khớp cho '${fullName}'.`
          );
        }
        const expAwardPlain = normalizePlainTextForEval(expectedAwardHtml);
        const actAwardPlain = normalizePlainTextForEval(String(actAward.content || ""));
        if (expAwardPlain && actAwardPlain !== expAwardPlain) {
          throw new LmsWriteStrictError(
            `[Read-after-Write] Nội dung nhận xét Demo Robotics đọc lại từ LMS không khớp cho '${fullName}'.`
          );
        }
      }

      // Verify StudentLetter unless locked as APPROVED
      if (!letterLockedApproved) {
        const verifiedLetterRes = await runLmsWriteGql<any>({
          query: LMS_FIND_ONE_STUDENT_LETTER_QUERY,
          variables: {
            payload: {
              classId_equals: lmsClassId,
              studentId_equals: lmsStudentId,
            },
          },
          operationName: "FindOneByCriteria",
          graphqlEndpoint: options.graphqlEndpoint,
          authTokenOverride: options.authTokenOverride,
        });
        const vLetter = verifiedLetterRes?.findOneByCriteria;
        // [I05 v3.9.36] Strictly verify readback letter identity `{id, studentId, classId}`
        // AND verify the final rendered `vLetter.content` (NEVER pass wrong `content` via `OR macroVals`!).
        const vLetterId = String(vLetter?.id || "").trim();
        const vLetterStudentId = String(vLetter?.studentId || "").trim();
        const vLetterClassId = String(vLetter?.classId || "").trim();
        if (
          !vLetter ||
          !vLetterId ||
          (expectedWrittenLetterId && vLetterId !== expectedWrittenLetterId) ||
          !vLetterStudentId ||
          vLetterStudentId !== lmsStudentId ||
          !vLetterClassId ||
          vLetterClassId !== lmsClassId
        ) {
          throw new LmsWriteStrictError(
            `[Read-after-Write] Định danh Thư từ MindX đọc lại từ LMS không khớp học viên/lớp mục tiêu (id='${vLetterId || "(trống)"}' expected '${expectedWrittenLetterId || "(bất kỳ)"}', studentId='${vLetterStudentId || "(trống)"}' != '${lmsStudentId}', classId='${vLetterClassId || "(trống)"}' != '${lmsClassId}') cho '${fullName}'.`
          );
        }
        const vPlain = normalizePlainTextForEval(String(vLetter?.content || ""));
        const checkRenderedPart = (expectedText: string) => {
          const expPlain = normalizeRawPlainTextForEval(expectedText);
          if (!expPlain) return true;
          return vPlain.includes(expPlain);
        };
        if (
          !vPlain ||
          (expectedRenderedLetterPlain && vPlain !== expectedRenderedLetterPlain) ||
          !checkRenderedPart(freshRow.learnedFromMindx) ||
          !checkRenderedPart(freshRow.suggestionsFromMindx) ||
          !checkRenderedPart(freshRow.futureDirection)
        ) {
          throw new LmsWriteStrictError(
            `[Read-after-Write] Nội dung hiển thị (content) Thư từ MindX đọc lại từ LMS không khớp 100% cho '${fullName}'.`
          );
        }
      }

      const verifiedRecord = session14EvalRepo.markVerified(
        normalizedClassId,
        row.studentId,
        expectedHash
      );
      summary.verifiedCount++;
      summary.results.push({
        studentId: row.studentId,
        fullName,
        status: "VERIFIED",
        verifiedAt: verifiedRecord.verifiedAt || new Date().toISOString(),
        ...(letterLockedApproved
          ? { errorMessage: "Thư quản lý đã khóa APPROVED — đã lưu & xác minh bảng điểm ĐNL/Demo." }
          : {}),
      });

      jobLogRepo.add({
        jobId,
        jobType: "UPLOAD_SESSION14_EVAL",
        classId: normalizedClassId,
        sessionId: `${normalizedClassId}_SESS_14_EVAL`,
        studentId: row.studentId,
        level: "SUCCESS",
        message: `[LMS API Write] Đã lưu & xác minh Read-after-Write đánh giá Buổi 14 cho ${fullName}.`,
      });
    } catch (err) {
      if (!anyStudentEvalMutated && summary.verifiedCount === 0 && isRecoverableLmsApiWriteError(err)) {
        throw err;
      }
      const errMsg = err instanceof Error ? err.message : String(err);
      session14EvalRepo.markFailed(normalizedClassId, row.studentId, errMsg, {
        expectedHash,
        expectedDraftVersion: pinnedEvalDraftVersion,
      });
      summary.failedCount++;
      summary.results.push({
        studentId: row.studentId,
        fullName,
        status: "FAILED",
        errorMessage: errMsg,
      });
      jobLogRepo.add({
        jobId,
        jobType: "UPLOAD_SESSION14_EVAL",
        classId: normalizedClassId,
        sessionId: `${normalizedClassId}_SESS_14_EVAL`,
        studentId: row.studentId,
        level: "ERROR",
        message: `[LMS API Write] Lỗi lưu đánh giá Buổi 14 cho ${fullName}: ${errMsg}`,
      });
    }
  }

  return summary;
}

export interface UploadSessionCommentsApiOptions {
  classId: string;
  classCode?: string;
  sessionId: string;
  studentId?: string;
  topic?: string;
  keyKnowledge?: string[];
  homeworkBrief?: string;
  syncSlotMeta?: boolean;
  forcePlaywright?: boolean;
  customPage?: unknown;
  skipNavigation?: boolean;
  preferApiWrite?: boolean;
  lmsClassIdOverride?: string;
  graphqlEndpoint?: string;
  authTokenOverride?: string;
  confirmOverwriteCheckpointStudentIds?: string[];
  confirmOverwriteCheckpointSnapshots?: Record<string, ConfirmOverwriteCheckpointSnapshot>;
}

interface ResolvedCheckpointQuestionSpec {
  id: string;
  title: string;
  grade: number;
}

interface ResolvedCourseProcessCheckpointSpec {
  hasSchemaCheckpointArea: boolean;
  commentAreaId: string;
  questions: ResolvedCheckpointQuestionSpec[];
}

function resolveCourseProcessCheckpointAreaSpec(
  classDoc: any,
  sessionNumber: number,
  existingCheckpointArea?: any
): ResolvedCourseProcessCheckpointSpec {
  const courseProcess = resolveClassCourseProcess(classDoc);
  const cpSessions = Array.isArray(courseProcess?.checkpointSessions)
    ? courseProcess.checkpointSessions
    : [];
  const exactCpSession = cpSessions.find((cs: any) => Number(cs?.session) === sessionNumber);
  const schemaCpArea =
    exactCpSession?.checkpointCommentArea &&
    typeof exactCpSession.checkpointCommentArea === "object"
      ? exactCpSession.checkpointCommentArea
      : null;

  const hasSchemaCheckpointArea = Boolean(schemaCpArea || existingCheckpointArea);
  const commentAreaId =
    String(
      existingCheckpointArea?.commentAreaId ||
        schemaCpArea?.id ||
        schemaCpArea?._id ||
        DEFAULT_CHECKPOINT_AREA_ID
    ).trim() || DEFAULT_CHECKPOINT_AREA_ID;

  let questions: ResolvedCheckpointQuestionSpec[] = [];

  // 1. Dynamic questions from courseProcess.checkpointSessions[session===N].checkpointCommentArea.checkpoint.questions
  const rawSchemaQs = Array.isArray(schemaCpArea?.checkpoint?.questions)
    ? schemaCpArea.checkpoint.questions
    : [];
  if (rawSchemaQs.length > 0) {
    const parsedSchemaQs: ResolvedCheckpointQuestionSpec[] = [];
    let validSchema = true;
    for (let i = 0; i < rawSchemaQs.length; i++) {
      const q = rawSchemaQs[i];
      const qId = String(q?.id || q?._id || "").trim();
      const qGrade = Number(q?.grade);
      if (!qId || !Number.isFinite(qGrade) || qGrade <= 0) {
        validSchema = false;
        break;
      }
      parsedSchemaQs.push({
        id: qId,
        title: String(q?.question ?? q?.title ?? `${i + 1}. `),
        grade: qGrade,
      });
    }
    if (validSchema && parsedSchemaQs.length > 0) {
      questions = parsedSchemaQs;
    }
  }

  // 2. Fallback to existing LMS area.checkpoint.checkpointQuestions
  if (questions.length === 0) {
    const rawExistingQs = Array.isArray(existingCheckpointArea?.checkpoint?.checkpointQuestions)
      ? existingCheckpointArea.checkpoint.checkpointQuestions
      : [];
    if (rawExistingQs.length > 0) {
      const parsedExistingQs: ResolvedCheckpointQuestionSpec[] = [];
      let validExisting = true;
      for (let i = 0; i < rawExistingQs.length; i++) {
        const q = rawExistingQs[i];
        const qId = String(q?.id || q?._id || "").trim();
        const qScore = Number(q?.score);
        if (!qId || !Number.isFinite(qScore) || qScore <= 0) {
          validExisting = false;
          break;
        }
        parsedExistingQs.push({
          id: qId,
          title: String(q?.title ?? `${i + 1}. `),
          grade: qScore,
        });
      }
      if (validExisting && parsedExistingQs.length > 0) {
        questions = parsedExistingQs;
      }
    }
  }

  // 3. Final fallback to verified MindX [ĐNL2024] Checkpoint 10 questions (10 x 0.5)
  if (questions.length === 0) {
    questions = DEFAULT_CHECKPOINT_THEORY_QUESTIONS.map((q) => ({ ...q }));
  }

  return {
    hasSchemaCheckpointArea,
    commentAreaId,
    questions,
  };
}

const DEFAULT_CHECKPOINT_EVALUATION_RANKS: ReadonlyArray<{
  minScore: number;
  maxScore: number;
  rank: string;
}> = [
  { minScore: 0, maxScore: 2.49, rank: "D" },
  { minScore: 2.5, maxScore: 3.99, rank: "C" },
  { minScore: 4, maxScore: 4.49, rank: "B" },
  { minScore: 4.5, maxScore: 5, rank: "A" },
];

export function computeCheckpointTotalScoreAndRank(params: {
  practiceScore: number | null;
  checkpointScore: number | null;
  activeRateGrades: readonly number[];
  courseProcess?: any;
}): { totalScore?: number; rank?: string } {
  const { practiceScore, checkpointScore, activeRateGrades, courseProcess } = params;
  if (
    typeof practiceScore !== "number" ||
    !Number.isFinite(practiceScore) ||
    typeof checkpointScore !== "number" ||
    !Number.isFinite(checkpointScore) ||
    !Array.isArray(activeRateGrades) ||
    activeRateGrades.length === 0
  ) {
    return {};
  }
  const validGrades = activeRateGrades.filter((g) => typeof g === "number" && Number.isFinite(g));
  if (validGrades.length !== activeRateGrades.length || validGrades.length === 0) {
    return {};
  }

  const avgRate = validGrades.reduce((sum, g) => sum + g, 0) / validGrades.length;
  const totalScore = Number(
    ((practiceScore * 0.5 + checkpointScore * 0.5) * 0.4 + avgRate * 0.6).toFixed(2)
  );

  const cfgRank = courseProcess?.configEvaluationRank;
  if (cfgRank && cfgRank.isCalculate === false) {
    return { totalScore };
  }

  const rawRanks = Array.isArray(cfgRank?.evaluationRanks) ? cfgRank.evaluationRanks : [];
  const parsedRanks: Array<{ minScore: number; maxScore: number; rank: string }> = [];
  for (const r of rawRanks) {
    const minS = Number(r?.minScore);
    const maxS = Number(r?.maxScore);
    const rankStr = String(r?.rank || "").trim();
    if (Number.isFinite(minS) && Number.isFinite(maxS) && rankStr) {
      parsedRanks.push({ minScore: minS, maxScore: maxS, rank: rankStr });
    }
  }
  const rankTable = parsedRanks.length > 0 ? parsedRanks : DEFAULT_CHECKPOINT_EVALUATION_RANKS;
  const matched = rankTable.find(
    (r) => totalScore >= r.minScore - 1e-9 && totalScore <= r.maxScore + 1e-9
  );
  return {
    totalScore,
    ...(matched ? { rank: matched.rank } : {}),
  };
}

function doesConfirmOverwriteSnapshotMatch(params: {
  snapshot?: ConfirmOverwriteCheckpointSnapshot;
  liveLt: number | null;
  liveTh: number | null;
  localLt: number;
  localTh: number;
}): boolean {
  const { snapshot, liveLt, liveTh, localLt, localTh } = params;
  if (!snapshot || typeof snapshot !== "object") return false;
  const liveLtMatch =
    snapshot.liveTheoryScore === null
      ? liveLt === null
      : typeof snapshot.liveTheoryScore === "number" &&
        Number.isFinite(snapshot.liveTheoryScore) &&
        liveLt !== null &&
        Math.abs(snapshot.liveTheoryScore - liveLt) <= 0.011;
  const liveThMatch =
    snapshot.livePracticeScore === null
      ? liveTh === null
      : typeof snapshot.livePracticeScore === "number" &&
        Number.isFinite(snapshot.livePracticeScore) &&
        liveTh !== null &&
        Math.abs(snapshot.livePracticeScore - liveTh) <= 0.011;
  const localLtMatch =
    typeof snapshot.localTheoryScore === "number" &&
    Number.isFinite(snapshot.localTheoryScore) &&
    Math.abs(snapshot.localTheoryScore - localLt) <= 0.011;
  const localThMatch =
    typeof snapshot.localPracticeScore === "number" &&
    Number.isFinite(snapshot.localPracticeScore) &&
    Math.abs(snapshot.localPracticeScore - localTh) <= 0.011;
  return liveLtMatch && liveThMatch && localLtMatch && localThMatch;
}

function stripLeadingStudentHeaderForLmsComment(rawText: string): string {
  return String(rawText || "").replace(
    /^\s*\*\*[^*\n]+\*\*\s*\r?\n+(?=\s*[-•*]\s*\*\*Điểm mạnh)/i,
    ""
  );
}

function normalizeLmsCommentForCompare(raw: string): string {
  return normalizeLmsCommentHtmlForCompare(raw);
}

function normalizeExpectedCommentVariants(commentText: string): {
  rawNorm: string;
  plainNorm: string;
} {
  const rawNorm = commentText
    .replace(/[\u200B\uFEFF]/g, "")
    .normalize("NFC")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^-\s*(?:Đánh giá chung|General assessment|Nhận xét chung)\s*:\s*/i, "")
    .trim();
  const plainNorm = normalizeRawPlainTextForEval(commentText)
    .replace(/^-\s*(?:Đánh giá chung|General assessment|Nhận xét chung)\s*:\s*/i, "")
    .trim();
  return { rawNorm, plainNorm };
}

function cloneAreaForUpdateSlotComment(area: any): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (area.commentAreaId !== undefined && area.commentAreaId !== null) {
    out.commentAreaId = String(area.commentAreaId);
  }
  if (area.type !== undefined && area.type !== null) {
    out.type = String(area.type);
  }
  if (area.grade !== undefined && area.grade !== null) {
    out.grade = Number(area.grade);
  }
  if (area.content !== undefined && area.content !== null) {
    const contentStr = String(area.content);
    if (contentStr.trim().length > 0) {
      out.content = contentStr;
    }
  }
  if (area.courseProcessDemoId) {
    out.courseProcessDemoId = String(area.courseProcessDemoId);
  }
  if (area.courseProcessFinalEvaluationId) {
    out.courseProcessFinalEvaluationId = String(area.courseProcessFinalEvaluationId);
  }
  if (area.courseProcessFinalEvaluationTitle) {
    out.courseProcessFinalEvaluationTitle = String(area.courseProcessFinalEvaluationTitle);
  }
  if (area.courseProcessCheckpointEvaluationId) {
    out.courseProcessCheckpointEvaluationId = String(area.courseProcessCheckpointEvaluationId);
  }
  if (area.courseProcessCheckpointEvaluationTitle) {
    out.courseProcessCheckpointEvaluationTitle = String(
      area.courseProcessCheckpointEvaluationTitle
    );
  }
  if (area.checkpoint && typeof area.checkpoint === "object") {
    const cpOut: Record<string, unknown> = {};
    if (area.checkpoint.checkpointScore !== undefined) {
      cpOut.checkpointScore = area.checkpoint.checkpointScore;
    }
    if (area.checkpoint.practiceScore !== undefined) {
      cpOut.practiceScore = area.checkpoint.practiceScore;
    }
    if (Array.isArray(area.checkpoint.checkpointQuestions)) {
      cpOut.checkpointQuestions = area.checkpoint.checkpointQuestions.map((q: any) => {
        const qOut: Record<string, unknown> = {};
        if (q?.id !== undefined) qOut.id = q.id;
        if (q?.title !== undefined) qOut.title = q.title;
        if (q?.result !== undefined) qOut.result = q.result;
        if (q?.score !== undefined) qOut.score = q.score;
        return qOut;
      });
    }
    out.checkpoint = cpOut;
  }
  if (Array.isArray(area.demoQuestions)) {
    out.demoQuestions = area.demoQuestions.map((dq: any) => {
      const dqOut: Record<string, unknown> = {};
      if (dq?.courseProcessDemoDetailId !== undefined) {
        dqOut.courseProcessDemoDetailId = dq.courseProcessDemoDetailId;
      }
      if (dq?.title !== undefined) dqOut.title = dq.title;
      if (dq?.result !== undefined) dqOut.result = dq.result;
      if (dq?.score !== undefined) dqOut.score = dq.score;
      if (dq?.maxScore !== undefined) dqOut.maxScore = dq.maxScore;
      return dqOut;
    });
  }
  return out;
}

interface CourseAreaMeta {
  id: string;
  name: string;
  type: string;
  evalId?: string;
  evalTitle?: string;
  rates?: Array<{ value?: number; commentSamples?: string[] }>;
  source: "checkpoint-exact" | "checkpoint" | "specific-exact" | "default" | "final";
}

const COURSE_AREA_META_PRIORITY: Record<CourseAreaMeta["source"], number> = {
  default: 0,
  final: 1,
  "specific-exact": 2,
  checkpoint: 3,
  "checkpoint-exact": 4,
};

function collectCourseProcessAreaMetaMap(
  classDoc: any,
  sessionNumber?: number
): Map<string, CourseAreaMeta> {
  const map = new Map<string, CourseAreaMeta>();
  const processes = classDoc?.courseProcess
    ? [classDoc.courseProcess]
    : Array.isArray(classDoc?.courseProcesses)
      ? classDoc.courseProcesses
      : classDoc?.courseProcesses
        ? [classDoc.courseProcesses]
        : classDoc?.course?.courseProcess
          ? [classDoc.course.courseProcess]
          : [];

  const registerArea = (entry: CourseAreaMeta) => {
    const key = entry.id.toLowerCase();
    const prev = map.get(key);
    if (prev) {
      const prevPri = COURSE_AREA_META_PRIORITY[prev.source];
      const nextPri = COURSE_AREA_META_PRIORITY[entry.source];
      if (nextPri < prevPri) return;
      if (nextPri === prevPri && entry.source !== "checkpoint-exact") return;
    }
    const resolvedRates =
      Array.isArray(entry.rates) && entry.rates.length > 0 ? entry.rates : prev?.rates;
    map.set(key, {
      ...entry,
      ...(resolvedRates ? { rates: resolvedRates } : {}),
    });
  };

  const registerEvalList = (evalList: any[], source: CourseAreaMeta["source"]) => {
    for (const ev of evalList) {
      const evalId = ev?.id ? String(ev.id) : undefined;
      const evalTitle = ev?.title ? String(ev.title) : undefined;
      const areas = Array.isArray(ev?.commentAreas) ? ev.commentAreas : [];
      for (const ca of areas) {
        const id = String(ca?.id || ca?._id || "").trim();
        if (!id) continue;
        registerArea({
          id,
          name: String(ca?.name || ca?.title || ""),
          type: String(ca?.type || "").toUpperCase(),
          evalId,
          evalTitle,
          rates: Array.isArray(ca?.rates) ? ca.rates : undefined,
          source,
        });
      }
    }
  };

  for (const cp of processes) {
    if (!cp || typeof cp !== "object") continue;
    if (Array.isArray(cp?.defaultCommentAreas)) {
      for (const da of cp.defaultCommentAreas) {
        const id = String(da?.id || da?._id || "").trim();
        if (!id) continue;
        registerArea({
          id,
          name: String(da?.name || da?.title || ""),
          type: String(da?.type || "").toUpperCase(),
          rates: Array.isArray(da?.rates) ? da.rates : undefined,
          source: "default",
        });
      }
    }
    if (Array.isArray(cp?.specificSessions) && sessionNumber !== undefined) {
      for (const ss of cp.specificSessions) {
        if (Number(ss?.session) !== sessionNumber) continue;
        const ssAreas = Array.isArray(ss?.commentAreas) ? ss.commentAreas : [];
        for (const sa of ssAreas) {
          const id = String(sa?.id || sa?._id || "").trim();
          if (!id) continue;
          registerArea({
            id,
            name: String(sa?.name || sa?.title || ""),
            type: String(sa?.type || "").toUpperCase(),
            rates: Array.isArray(sa?.rates) ? sa.rates : undefined,
            source: "specific-exact",
          });
        }
      }
    }
    if (Array.isArray(cp?.finalSession?.finalEvaluations)) {
      registerEvalList(cp.finalSession.finalEvaluations, "final");
    }
    if (Array.isArray(cp?.checkpointEvaluations)) {
      registerEvalList(cp.checkpointEvaluations, "checkpoint-exact");
    }
    if (Array.isArray(cp?.checkpointSessions)) {
      // Prioritize checkpointSessions matching the target sessionNumber so CP2 never overwrites CP1 evalIds
      const orderedSessions =
        sessionNumber !== undefined
          ? [
              ...cp.checkpointSessions.filter((cs: any) => Number(cs?.session) === sessionNumber),
              ...cp.checkpointSessions.filter((cs: any) => Number(cs?.session) !== sessionNumber),
            ]
          : cp.checkpointSessions;
      for (const cs of orderedSessions) {
        const isExactSession =
          sessionNumber === undefined || Number(cs?.session) === sessionNumber;
        const cpSource: CourseAreaMeta["source"] = isExactSession
          ? "checkpoint-exact"
          : "checkpoint";
        if (Array.isArray(cs?.evaluations)) {
          registerEvalList(cs.evaluations, cpSource);
        }
        if (Array.isArray(cs?.otherComments)) {
          for (const oc of cs.otherComments) {
            const id = String(oc?.id || oc?._id || "").trim();
            if (!id) continue;
            registerArea({
              id,
              name: String(oc?.name || oc?.title || ""),
              type: String(oc?.type || "").toUpperCase(),
              rates: Array.isArray(oc?.rates) ? oc.rates : undefined,
              source: cpSource,
            });
          }
        }
      }
    }
    if (Array.isArray(cp?.checkpoints)) {
      for (const ck of cp.checkpoints) {
        if (Array.isArray(ck?.checkpointEvaluations)) {
          registerEvalList(ck.checkpointEvaluations, "checkpoint");
        }
        if (Array.isArray(ck?.evaluations)) {
          registerEvalList(ck.evaluations, "checkpoint");
        }
      }
    }
  }
  return map;
}

function resolveCheckpointRateAreaMeta(params: {
  spec: (typeof COMPETENCY_AREA_SPECS)[number] | (typeof LEGO_COMPETENCY_AREA_SPECS)[number];
  courseAreaMetaMap: Map<string, CourseAreaMeta>;
  isRoboticsClass: boolean;
  isLegoClass: boolean;
  usedAreaIds: Set<string>;
}): CourseAreaMeta | undefined {
  const { spec, courseAreaMetaMap, isRoboticsClass, isLegoClass, usedAreaIds } = params;
  const aliases: string[] =
    "aliasCommentAreaIds" in spec && Array.isArray(spec.aliasCommentAreaIds)
      ? [...spec.aliasCommentAreaIds]
      : [];
  // For VEX Robotics (non-LEGO), prefer alias [ROB-ĐNL] IDs before Coding IDs in the same priority tier.
  const candidateIds =
    isRoboticsClass && !isLegoClass && aliases.length > 0
      ? [...aliases, spec.commentAreaId]
      : [spec.commentAreaId, ...aliases];

  const isEligible = (
    m: CourseAreaMeta | undefined,
    tier: CourseAreaMeta["source"]
  ): m is CourseAreaMeta =>
    Boolean(
      m && m.source === tier && m.type === "RATE" && !usedAreaIds.has(m.id.toLowerCase())
    );

  const tiers: Array<CourseAreaMeta["source"]> = [
    "checkpoint-exact",
    "checkpoint",
    "specific-exact",
    "final",
    "default",
  ];
  for (const tier of tiers) {
    for (const cid of candidateIds) {
      const hit = courseAreaMetaMap.get(cid.toLowerCase());
      if (isEligible(hit, tier)) return hit;
    }
    for (const meta of courseAreaMetaMap.values()) {
      if (!isEligible(meta, tier)) continue;
      if (matchCompetencyKeyForArea(meta.id, meta.name) === spec.key) {
        return meta;
      }
    }
  }
  return undefined;
}

interface RequiredCheckpointOtherRateSpec {
  id: string;
  name: string;
  rates: Array<{ value: number; sampleContent: string }>;
  singleRate: { value: number; sampleContent: string } | null;
}

function resolveRequiredCheckpointOtherRateAreas(params: {
  courseProcess: any;
  sessionNumber: number;
  activeKeySet: Set<keyof CompetencyScores>;
}): RequiredCheckpointOtherRateSpec[] {
  const { courseProcess, sessionNumber, activeKeySet } = params;
  if (!courseProcess || typeof courseProcess !== "object") return [];

  const requiredTreeAreaIds = new Set<string>();
  if (Array.isArray(courseProcess.checkpointGradeTrees)) {
    const matchedTrees = courseProcess.checkpointGradeTrees.filter(
      (t: any) => Number(t?.slot) === sessionNumber
    );
    for (const tree of matchedTrees) {
      for (const cat of Array.isArray(tree?.categories) ? tree.categories : []) {
        for (const item of Array.isArray(cat?.items) ? cat.items : []) {
          if (item?.required === true && !item?.scorePart) {
            const aid = String(item?.commentAreaId || "").trim().toLowerCase();
            if (aid) requiredTreeAreaIds.add(aid);
          }
        }
      }
    }
  }

  const cpSessions: any[] = Array.isArray(courseProcess.checkpointSessions)
    ? courseProcess.checkpointSessions
    : [];
  const exactSession =
    cpSessions.find((cs: any) => Number(cs?.session) === sessionNumber) || cpSessions[0];
  const otherComments: any[] = Array.isArray(exactSession?.otherComments)
    ? exactSession.otherComments
    : [];

  const seenIds = new Set<string>();
  const out: RequiredCheckpointOtherRateSpec[] = [];
  for (const oc of otherComments) {
    if (!oc || typeof oc !== "object") continue;
    const id = String(oc.id || oc._id || "").trim();
    const idLower = id.toLowerCase();
    if (!id || seenIds.has(idLower)) continue;
    const typeUpper = String(oc.type || "").trim().toUpperCase();
    if (typeUpper !== "RATE") continue;
    const name = String(oc.name || oc.title || "").trim();
    const matchedCompKey = matchCompetencyKeyForArea(id, name);
    if (matchedCompKey && activeKeySet.has(matchedCompKey)) continue;

    const isRequired = requiredTreeAreaIds.has(idLower) || oc.isRequired === true;
    if (!isRequired) continue;

    seenIds.add(idLower);
    const rateByVal = new Map<number, { value: number; sampleContent: string }>();
    if (Array.isArray(oc.rates)) {
      for (const r of oc.rates) {
        if (!r || typeof r !== "object") continue;
        const rawVal = r.value;
        if (
          rawVal === null ||
          rawVal === undefined ||
          typeof rawVal === "boolean" ||
          String(rawVal).trim() === ""
        ) {
          continue;
        }
        const numVal = Number(rawVal);
        if (!Number.isFinite(numVal)) continue;
        if (!rateByVal.has(numVal)) {
          const sample =
            Array.isArray(r.commentSamples) && typeof r.commentSamples[0] === "string"
              ? r.commentSamples[0]
              : "";
          rateByVal.set(numVal, { value: numVal, sampleContent: sample });
        }
      }
    }
    const rates = Array.from(rateByVal.values());
    out.push({
      id,
      name,
      rates,
      singleRate: rates.length === 1 ? rates[0] : null,
    });
  }
  return out;
}

const GENERAL_ASSESSMENT_NAME_REGEX =
  /đánh giá chung|nhận xét chung|general\s*(?:assessment|comment)/i;

function resolveRegularGeneralContentAreaId(params: {
  classDoc: any;
  sessionNumber: number;
  targetSlot: any;
  courseAreaMetaMap: Map<string, CourseAreaMeta>;
  isLegoClass?: boolean;
  allowUnlabeledSibling?: boolean;
}): string {
  const {
    classDoc,
    sessionNumber,
    targetSlot,
    courseAreaMetaMap,
    isLegoClass = false,
    allowUnlabeledSibling = true,
  } = params;
  const courseProcess = resolveClassCourseProcess(classDoc);

  const pickFromAreaList = (areas: any[] | undefined): string => {
    if (!Array.isArray(areas) || areas.length === 0) return "";
    const contentList = areas.filter(
      (a) =>
        a &&
        typeof a === "object" &&
        String(a?.type || "").toUpperCase() === "CONTENT" &&
        String(a?.id || a?._id || a?.commentAreaId || "").trim().length > 0
    );
    if (contentList.length === 0) return "";
    const byName = contentList.find((a) =>
      GENERAL_ASSESSMENT_NAME_REGEX.test(String(a?.name || a?.title || ""))
    );
    if (byName) return String(byName.id || byName._id || byName.commentAreaId).trim();
    const nonCompNote = contentList.find(
      (a) => !isExplicitCompetencyNoteContentArea(a, courseAreaMetaMap)
    );
    if (nonCompNote) {
      return String(nonCompNote.id || nonCompNote._id || nonCompNote.commentAreaId).trim();
    }
    return "";
  };

  // (1) specificSessions matching exact sessionNumber
  if (Array.isArray(courseProcess?.specificSessions)) {
    for (const ss of courseProcess.specificSessions) {
      if (Number(ss?.session) !== sessionNumber) continue;
      const hit = pickFromAreaList(ss?.commentAreas);
      if (hit) return hit;
    }
  }

  // (2) defaultCommentAreas on courseProcess
  const defaultHit = pickFromAreaList(courseProcess?.defaultCommentAreas);
  if (defaultHit) return defaultHit;

  // (3) courseAreaMetaMap tiers
  const tiers: Array<CourseAreaMeta["source"]> = [
    "specific-exact",
    "default",
    "checkpoint-exact",
    "checkpoint",
    "final",
  ];
  for (const tier of tiers) {
    for (const meta of courseAreaMetaMap.values()) {
      if (
        meta.source === tier &&
        meta.type === "CONTENT" &&
        GENERAL_ASSESSMENT_NAME_REGEX.test(meta.name) &&
        meta.id.trim().length > 0
      ) {
        return meta.id.trim();
      }
    }
  }

  // (4) Sibling student attendance in targetSlot, then other regular slots (0..12, non-checkpoint)
  const pickFromSlotAttendances = (slotObj: any): string => {
    const attendances = Array.isArray(slotObj?.studentAttendance)
      ? slotObj.studentAttendance
      : [];
    for (const att of attendances) {
      const attAreas = Array.isArray(att?.commentByAreas) ? att.commentByAreas : [];
      const generalHit = attAreas.find(
        (a: any) =>
          String(a?.type || "").toUpperCase() === "CONTENT" &&
          String(a?.commentAreaId || "").trim().length > 0 &&
          isGeneralAssessmentArea(a, courseAreaMetaMap, isLegoClass)
      );
      if (generalHit) return String(generalHit.commentAreaId).trim();
      if (allowUnlabeledSibling) {
        const nonCompHit = attAreas.find(
          (a: any) =>
            String(a?.type || "").toUpperCase() === "CONTENT" &&
            String(a?.commentAreaId || "").trim().length > 0 &&
            !isExplicitCompetencyNoteContentArea(a, courseAreaMetaMap)
        );
        if (nonCompHit) return String(nonCompHit.commentAreaId).trim();
      }
    }
    return "";
  };

  const sameSlotSibling = pickFromSlotAttendances(targetSlot);
  if (sameSlotSibling) return sameSlotSibling;

  if (allowUnlabeledSibling) {
    const allSlots = Array.isArray(classDoc?.slots) ? classDoc.slots : [];
    for (const sl of allSlots) {
      if (!sl || sl === targetSlot) continue;
      const slIdx = Number(sl?.index);
      if (Number.isFinite(slIdx) && (slIdx < 0 || slIdx > 12)) continue;
      if (slotHasCheckpointOrCompetencyAreas(sl)) continue;
      const otherSlotHit = pickFromSlotAttendances(sl);
      if (otherSlotHit) return otherSlotHit;
    }
  }

  // (5) Canonical MindX LMS default "Đánh giá chung" CONTENT area ID
  return DEFAULT_MINDX_GENERAL_CONTENT_AREA_ID;
}

function slotHasCheckpointOrCompetencyAreas(slot: any): boolean {
  const attendances = Array.isArray(slot?.studentAttendance) ? slot.studentAttendance : [];
  return attendances.some(
    (att: any) =>
      Array.isArray(att?.commentByAreas) &&
      att.commentByAreas.some((a: any) => {
        const t = String(a?.type || "").toUpperCase();
        return t === "CHECKPOINT" || t === "NUMBER" || t === "RATE" || Boolean(a?.checkpoint);
      })
  );
}

function isCheckpointAreaPayloadIncomplete(area: any): boolean {
  if (String(area?.type || "").toUpperCase() !== "CHECKPOINT") return false;
  const cpObj = area?.checkpoint;
  if (!cpObj || typeof cpObj !== "object") return true;
  const questions = cpObj.checkpointQuestions;
  if (Array.isArray(questions) && questions.length > 0) {
    return questions.some(
      (q: any) =>
        !q ||
        typeof q !== "object" ||
        q.id === undefined ||
        q.title === undefined ||
        q.score === undefined
    );
  }
  return false;
}

function getAreaCombinedTitle(
  area: any,
  metaMap: Map<string, { id: string; name: string; type: string; evalId?: string; evalTitle?: string }>,
  includeEvalTitle = true
): string {
  const areaId = String(area?.commentAreaId || area?.id || "").trim().toLowerCase();
  const meta = areaId ? metaMap.get(areaId) : undefined;
  return [
    area?.title,
    area?.name,
    area?.commentArea?.name,
    area?.commentArea?.title,
    ...(includeEvalTitle
      ? [area?.courseProcessCheckpointEvaluationTitle, area?.courseProcessFinalEvaluationTitle]
      : []),
    meta?.name,
  ]
    .filter(Boolean)
    .join(" ");
}

function isGeneralAssessmentArea(
  area: any,
  metaMap: Map<string, { id: string; name: string; type: string; evalId?: string; evalTitle?: string }>,
  isLegoClass: boolean
): boolean {
  const areaId = String(area?.commentAreaId || area?.id || "").trim().toLowerCase();
  if (isLegoClass && areaId === "67b54307f79c7bc326e017ff") return true;
  if (areaId && /(?:danh_gia_chung|general_comment|general_assessment)/i.test(areaId)) {
    return true;
  }
  const combinedTitle = getAreaCombinedTitle(area, metaMap, true);
  return /đánh giá chung|nhận xét chung|general\s*(?:assessment|comment)/i.test(combinedTitle);
}

function isExplicitCompetencyNoteContentArea(
  area: any,
  metaMap: Map<string, { id: string; name: string; type: string; evalId?: string; evalTitle?: string }>
): boolean {
  const areaId = String(area?.commentAreaId || area?.id || "").trim().toLowerCase();
  if (areaId && /(?:comp_note|competency_note|nhan_xet_nang_luc)/i.test(areaId)) {
    return true;
  }
  // Exclude parent section title (LMS attaches "Đánh giá năng lực" to general assessment too)
  const ownTitle = getAreaCombinedTitle(area, metaMap, false);
  if (matchCompetencyKeyForArea(areaId, ownTitle) !== null) {
    return true;
  }
  return /nhận xét năng lực|chi tiết năng lực|competency\s*(?:note|detail|comment)|\[(?:rob-)?đnl\]/i.test(
    ownTitle
  );
}

function canonicalJsonSort(val: unknown): unknown {
  if (Array.isArray(val)) return val.map(canonicalJsonSort);
  if (val && typeof val === "object") {
    const sorted: Record<string, unknown> = {};
    for (const k of Object.keys(val as Record<string, unknown>).sort()) {
      sorted[k] = canonicalJsonSort((val as Record<string, unknown>)[k]);
    }
    return sorted;
  }
  return val;
}

function buildPreservedAreaFingerprint(area: any): string {
  return JSON.stringify(canonicalJsonSort(cloneAreaForUpdateSlotComment(area)));
}

function applyEnrichedRosterToClassDoc(baseClassDoc: any, enrichedClassDoc: any): any {
  if (!enrichedClassDoc || typeof enrichedClassDoc !== "object") return baseClassDoc;
  if (!Array.isArray(enrichedClassDoc.students)) return baseClassDoc;
  return {
    ...baseClassDoc,
    students: enrichedClassDoc.students,
  };
}

function mergeEnrichedCommentByAreas(origAreas: any[], fullAreas: any[]): any[] {
  if (!Array.isArray(origAreas) || origAreas.length === 0) return fullAreas;
  const hasStrictOrigArea = origAreas.some((orig) => {
    const t = String(orig?.type || "").trim().toUpperCase();
    return isCheckpointAreaPayloadIncomplete(orig) || t === "CHECKPOINT" || t === "NUMBER";
  });
  if (!Array.isArray(fullAreas) || fullAreas.length === 0) {
    if (hasStrictOrigArea) {
      throw new LmsWriteStrictError(
        `[Identity Guard] Phản hồi làm giàu Checkpoint trả về commentByAreas rỗng không khớp với vùng điểm gốc.`
      );
    }
    return origAreas;
  }

  // [K07 v3.9.38] Strict unique (commentAreaId, type) matching ONLY — NO positional fallback!
  const fullIndicesByKey = new Map<string, number[]>();
  for (let i = 0; i < fullAreas.length; i++) {
    const fa = fullAreas[i];
    const fId = String(fa?.commentAreaId || fa?.id || "").trim();
    const fType = String(fa?.type || "").trim().toUpperCase();
    if (fId && fType) {
      const key = `${fId}::${fType}`;
      const list = fullIndicesByKey.get(key) || [];
      list.push(i);
      fullIndicesByKey.set(key, list);
    }
  }

  const usedFullIndices = new Set<number>();
  const merged = origAreas.map((orig) => {
    const oId = String(orig?.commentAreaId || orig?.id || "").trim();
    const oType = String(orig?.type || "").trim().toUpperCase();
    const isStrictArea =
      isCheckpointAreaPayloadIncomplete(orig) || oType === "CHECKPOINT" || oType === "NUMBER";

    if (!oId || !oType) {
      if (isStrictArea) {
        throw new LmsWriteStrictError(
          `[Identity Guard] Vùng điểm Checkpoint/NUMBER gốc thiếu commentAreaId ('${oId}') hoặc type ('${oType}') nên không thể ghép chi tiết an toàn.`
        );
      }
      return orig;
    }

    const key = `${oId}::${oType}`;
    const matchedIndices = fullIndicesByKey.get(key) || [];
    if (matchedIndices.length > 1) {
      throw new LmsWriteStrictError(
        `[Identity Guard] Phản hồi làm giàu Checkpoint chứa ${matchedIndices.length} vùng trùng lặp (${oType} '${oId}'). Đã chặn ghép nhầm dữ liệu.`
      );
    }
    if (matchedIndices.length === 0) {
      if (isStrictArea) {
        throw new LmsWriteStrictError(
          `[Identity Guard] Không tìm thấy vùng khớp chính xác (${oType} '${oId}') trong phản hồi làm giàu chi tiết Checkpoint từ LMS. Đã chặn ghép theo vị trí.`
        );
      }
      return orig;
    }

    const matchIdx = matchedIndices[0];
    if (usedFullIndices.has(matchIdx)) {
      throw new LmsWriteStrictError(
        `[Identity Guard] Phát hiện vùng trùng lặp trong dữ liệu gốc (${oType} '${oId}') khi làm giàu chi tiết Checkpoint.`
      );
    }
    usedFullIndices.add(matchIdx);
    const full = fullAreas[matchIdx];
    const origCheckpointComplete =
      oType === "CHECKPOINT" && !isCheckpointAreaPayloadIncomplete(orig);
    const fullCheckpointIncomplete =
      oType === "CHECKPOINT" && isCheckpointAreaPayloadIncomplete(full);
    const combined: Record<string, unknown> = { ...orig };
    for (const [k, v] of Object.entries(full || {})) {
      if (v !== undefined && v !== null) {
        if (k === "checkpoint" && origCheckpointComplete && fullCheckpointIncomplete) {
          if (
            typeof v === "object" &&
            combined.checkpoint &&
            typeof combined.checkpoint === "object"
          ) {
            const origCpObj = combined.checkpoint as Record<string, unknown>;
            const fullCpObj = v as Record<string, unknown>;
            const mergedCp: Record<string, unknown> = { ...origCpObj };
            if (Object.prototype.hasOwnProperty.call(fullCpObj, "checkpointScore")) {
              mergedCp.checkpointScore = fullCpObj.checkpointScore;
            }
            if (Object.prototype.hasOwnProperty.call(fullCpObj, "practiceScore")) {
              mergedCp.practiceScore = fullCpObj.practiceScore;
            }
            combined.checkpoint = mergedCp;
          }
          continue;
        }
        combined[k] = v;
      }
    }
    // [P2 v3.9.38 K07/K08-NUMBER-CLEAR-ON-ENRICH] Propagate explicit `null` clear on NUMBER/CHECKPOINT
    // score fields from the fresher enrichment response so cleared live scores are NEVER overwritten
    // with stale pre-enrichment scores from GetClassWriteContext!
    if (
      oType === "NUMBER" &&
      full &&
      typeof full === "object" &&
      Object.prototype.hasOwnProperty.call(full, "grade") &&
      full.grade === null
    ) {
      combined.grade = null;
    }
    if (
      oType === "CHECKPOINT" &&
      full &&
      typeof full === "object" &&
      Object.prototype.hasOwnProperty.call(full, "checkpoint") &&
      full.checkpoint === null
    ) {
      combined.checkpoint = null;
    }
    if (
      oType === "CHECKPOINT" &&
      full &&
      typeof full === "object" &&
      Object.prototype.hasOwnProperty.call(full, "content") &&
      full.content === null
    ) {
      combined.content = null;
    }
    return combined;
  });

  for (let i = 0; i < fullAreas.length; i++) {
    if (usedFullIndices.has(i)) continue;
    const extra = fullAreas[i];
    const extraType = String(extra?.type || "").trim().toUpperCase();
    if (extraType === "CHECKPOINT" || extraType === "NUMBER" || Boolean(extra?.checkpoint)) {
      throw new LmsWriteStrictError(
        `[Identity Guard] Phản hồi làm giàu Checkpoint chứa vùng điểm lạ (${extraType || "CHECKPOINT"} '${String(
          extra?.commentAreaId || extra?.id || "(trống)"
        )}') không khớp với bản ghi gốc.`
      );
    }
    merged.push(extra);
  }
  return merged;
}

async function enrichCheckpointSlotDetailsIfNeeded(params: {
  classId: string;
  lmsClassId: string;
  sessionNumber: number;
  slot: any;
  graphqlEndpoint?: string;
  authTokenOverride?: string;
}): Promise<{ slot: any; latestClassDoc: any | null; observedClassDocs: any[] }> {
  const attendances = Array.isArray(params.slot?.studentAttendance)
    ? params.slot.studentAttendance
    : [];
  const attNeedsEnrichment = (att: any): boolean =>
    Array.isArray(att?.commentByAreas) &&
    att.commentByAreas.some((a: any) => {
      const t = String(a?.type || "").toUpperCase();
      return (
        isCheckpointAreaPayloadIncomplete(a) ||
        ((t === "CHECKPOINT" || t === "RATE" || t === "NUMBER") &&
          a?.courseProcessCheckpointEvaluationId === undefined)
      );
    });
  const slotStillNeedsEnrichment = (): boolean => attendances.some(attNeedsEnrichment);
  if (!slotStillNeedsEnrichment()) {
    return { slot: params.slot, latestClassDoc: null, observedClassDocs: [] };
  }

  const expectedSlotId = String(params.slot?._id || "").trim();
  const enrichQueries: Array<{ query: string; operationName: string }> = [
    { query: LMS_GET_CLASS_BY_ID_QUERY, operationName: "GetClassById" },
    { query: LMS_GET_CLASS_BY_ID_SAFE_QUERY, operationName: "GetClassByIdSafe" },
  ];

  let latestClassDoc: any | null = null;
  const observedClassDocs: any[] = [];

  for (const eq of enrichQueries) {
    if (!slotStillNeedsEnrichment()) break;
    try {
      const fullData = await runLmsWriteGql<any>({
        query: eq.query,
        variables: { id: params.lmsClassId },
        operationName: eq.operationName,
        graphqlEndpoint: params.graphqlEndpoint,
        authTokenOverride: params.authTokenOverride,
      });
      const fullClassDoc = fullData?.classesById;
      if (!fullClassDoc) continue;
      assertMatchingLmsClassPayload(fullClassDoc, params.classId, params.lmsClassId);
      latestClassDoc = fullClassDoc;
      observedClassDocs.push(fullClassDoc);

      const fullSlot = findSlotBySessionNumber(fullClassDoc, params.sessionNumber);
      // [K07 v3.9.38] Strict slot._id identity check before trusting any attendance/area data
      const fullSlotId = String(fullSlot?._id || "").trim();
      if (!expectedSlotId || !fullSlotId || fullSlotId !== expectedSlotId) {
        throw new LmsWriteStrictError(
          `[Identity Guard] Mã buổi học (slotId) từ ${eq.operationName} ('${
            fullSlotId || "(trống)"
          }') không khớp mã buổi gốc ('${expectedSlotId || "(trống)"}') khi làm giàu chi tiết Checkpoint.`
        );
      }
      if (!Array.isArray(fullSlot?.studentAttendance)) {
        throw new LmsWriteStrictError(
          `[Identity Guard] Phản hồi ${eq.operationName} thiếu danh sách điểm danh studentAttendance cho buổi '${expectedSlotId}'.`
        );
      }

      // [K07 v3.9.38] Collect ALL attendance rows by student.id and _id (NEVER overwrite with Map.set)
      const fullAttsByStuId = new Map<string, any[]>();
      const fullAttsByAttId = new Map<string, any[]>();
      for (const fAtt of fullSlot.studentAttendance) {
        const fSid = String(fAtt?.student?.id || "").trim();
        const fAid = String(fAtt?._id || "").trim();
        if (fSid) {
          const list = fullAttsByStuId.get(fSid) || [];
          list.push(fAtt);
          fullAttsByStuId.set(fSid, list);
        }
        if (fAid) {
          const list = fullAttsByAttId.get(fAid) || [];
          list.push(fAtt);
          fullAttsByAttId.set(fAid, list);
        }
      }

      for (const att of attendances) {
        if (!attNeedsEnrichment(att)) continue;
        const sid = String(att?.student?.id || "").trim();
        const attId = String(att?._id || "").trim();
        if (!sid || !attId) {
          throw new LmsWriteStrictError(
            `[Identity Guard] Bản ghi điểm danh gốc khi làm giàu Checkpoint (${eq.operationName}) thiếu studentId ('${sid}') hoặc studentAttendanceId ('${attId}').`
          );
        }
        const matchesBySid = fullAttsByStuId.get(sid) || [];
        const matchesByAid = fullAttsByAttId.get(attId) || [];
        if (matchesBySid.length !== 1) {
          throw new LmsWriteStrictError(
            `[Identity Guard] Làm giàu Checkpoint (${eq.operationName}) mong đợi đúng 1 bản ghi điểm danh cho studentId '${sid}', nhưng nhận được ${matchesBySid.length}.`
          );
        }
        if (matchesByAid.length !== 1) {
          throw new LmsWriteStrictError(
            `[Identity Guard] Làm giàu Checkpoint (${eq.operationName}) mong đợi đúng 1 bản ghi điểm danh cho studentAttendanceId '${attId}', nhưng nhận được ${matchesByAid.length}.`
          );
        }
        if (matchesBySid[0] !== matchesByAid[0]) {
          throw new LmsWriteStrictError(
            `[Identity Guard] Làm giàu Checkpoint (${eq.operationName}) phát hiện mâu thuẫn định danh giữa studentId '${sid}' và studentAttendanceId '${attId}'.`
          );
        }
        const matched = matchesBySid[0];
        if (
          String(matched?._id || "").trim() !== attId ||
          String(matched?.student?.id || "").trim() !== sid
        ) {
          throw new LmsWriteStrictError(
            `[Identity Guard] Làm giàu Checkpoint (${eq.operationName}) trả về bản ghi không khớp chính xác (${sid} / ${attId}).`
          );
        }
        if (!Array.isArray(matched.commentByAreas)) {
          throw new LmsWriteStrictError(
            `[Identity Guard] Làm giàu Checkpoint (${eq.operationName}) thiếu mảng commentByAreas cho studentId '${sid}'.`
          );
        }
        att.commentByAreas = mergeEnrichedCommentByAreas(
          att.commentByAreas,
          matched.commentByAreas
        );
      }
    } catch (err) {
      if (err instanceof LmsWriteStrictError || !isRecoverableLmsApiWriteError(err)) {
        throw err;
      }
    }
  }
  return { slot: params.slot, latestClassDoc, observedClassDocs };
}

function isConfigFileCorruptErrorWrite(err: unknown): boolean {
  return Boolean(
    (typeof ConfigFileCorruptError === "function" && err instanceof ConfigFileCorruptError) ||
      (err && typeof err === "object" && (err as { name?: unknown }).name === "ConfigFileCorruptError")
  );
}

function getSafeSyllabusListWrite() {
  try {
    return typeof getCoursesSyllabus === "function" ? getCoursesSyllabus() || [] : [];
  } catch {
    return [];
  }
}

function getStrictSyllabusConfigForOutgoingMetaWrite(): {
  syllabusList: ReturnType<typeof getCoursesSyllabus>;
  classOverrides: Record<string, string>;
} {
  let syllabusList: ReturnType<typeof getCoursesSyllabus> = [];
  if (typeof getCoursesSyllabus === "function") {
    try {
      syllabusList = getCoursesSyllabus() || [];
    } catch (err) {
      if (isConfigFileCorruptErrorWrite(err)) throw err;
      syllabusList = [];
    }
  }
  let classOverrides: Record<string, string> = {};
  if (typeof getClassSyllabusOverrides === "function") {
    try {
      classOverrides = getClassSyllabusOverrides() || {};
    } catch (err) {
      if (isConfigFileCorruptErrorWrite(err)) throw err;
      classOverrides = {};
    }
  }
  return { syllabusList, classOverrides };
}

function doesCpSnapshotHashMatchWrite(
  raw: string | null | undefined,
  expectedHash: string | null | undefined,
  classHint: string
): boolean {
  if (!expectedHash) return true;
  if (typeof verifyCheckpointSnapshotHash === "function") {
    return verifyCheckpointSnapshotHash(raw, expectedHash, classHint);
  }
  return extractCheckpointCoreSnapshotHash(raw, classHint) === expectedHash;
}

export function isVerifiedFeedbackStillCurrent(
  record: SessionFeedbackRecord,
  classCode: string,
  sessionNumber: number
): boolean {
  if (!record || record.status !== "VERIFIED") return false;
  if (!verifyContentIntegrity(record.finalText || "", record.contentHash)) {
    return false;
  }
  const cpParsed = parseCheckpointDataJson(record.checkpointDataJson);
  if (cpParsed?.approvedSnapshotHash) {
    const classHint = cpParsed.isLego ? "LEGO" : classCode;
    if (!doesCpSnapshotHashMatchWrite(record.checkpointDataJson, cpParsed.approvedSnapshotHash, classHint)) {
      return false;
    }
  }
  const stageInfo = resolveCheckpointStageForSession(classCode, sessionNumber, {
    syllabusList: getSafeSyllabusListWrite(),
  });
  if (stageInfo.isCheckpoint || Boolean(cpParsed?.competencyScores)) {
    if (!hasMatchingCheckpointLmsCompetency(cpParsed, classCode)) {
      return false;
    }
  }
  return true;
}

/**
 * Pure-Node LMS Write Engine for Sessions 1..13 (Regular + Checkpoint Coding B5/9, VEX B4/8, LEGO B5/9).
 * Rejects Session 14, enforces CAS hash + Read-after-Write GraphQL verification, and preserves
 * existing `NUMBER` LT/TH, `CHECKPOINT` questions, and competency-note `CONTENT` areas on Checkpoints.
 */
export async function uploadSessionCommentsViaApi(
  options: UploadSessionCommentsApiOptions
): Promise<SaveCommentsBatchResult & { skippedVerifiedCount: number }> {
  const classId = String(options.classId || "").trim().toUpperCase();
  const classCode = String(options.classCode || options.classId || "")
    .trim()
    .toUpperCase();
  const sessionId = String(options.sessionId || "").trim();
  const { studentId } = options;
  const jobId = `save_comment_api_${classCode}_${sessionId}_${Date.now()}`;

  if (!classId || !classCode || classId !== classCode) {
    throw new LmsWriteStrictError(
      `Mã định danh lớp (classId='${classId}') không đồng nhất với mã lớp mở LMS (classCode='${classCode}')! Đã chặn thao tác để tránh ghi nhầm lớp.`
    );
  }

  const escapedClassId = classId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const exactSessionRegex = new RegExp(`^${escapedClassId}_SESS_(\\d+)$`, "i");
  const sessionMatch = sessionId.match(exactSessionRegex);
  if (!sessionMatch) {
    throw new LmsWriteStrictError(
      `Mã buổi học (${sessionId}) không thuộc đúng lớp ${classCode} (Yêu cầu định dạng ${classId}_SESS_XX)! Đã chặn thao tác để tránh ghi nhầm buổi học.`
    );
  }

  const sessionNumber = parseInt(sessionMatch[1], 10);
  if (!Number.isInteger(sessionNumber) || sessionNumber < 1 || sessionNumber > 13) {
    if (sessionNumber === 14) {
      throw new LmsWriteStrictError(
        `Buổi 14 (${sessionId}) là buổi Tổng kết cuối khóa (gồm Điểm Năng lực, Điểm Demo và Thư từ MindX 3 phần), không sử dụng luồng nhận xét buổi học thường kỳ. Vui lòng thực hiện tại Màn hình 3 — Sản phẩm cuối khóa (Tab SPCK — Buổi 14).`
      );
    }
    throw new LmsWriteStrictError(
      `Số buổi học (${sessionNumber}) không hợp lệ cho luồng nhận xét Buổi 1..13.`
    );
  }

  // Fail-closed early guard: block pushing unverified PENDING_VERIFICATION syllabus content BEFORE any DB/LMS call
  if (
    Boolean(options.topic?.trim()) ||
    (Array.isArray(options.keyKnowledge) && options.keyKnowledge.some((k) => String(k || "").trim().length > 0)) ||
    Boolean(options.homeworkBrief?.trim())
  ) {
    const { syllabusList: syllabusListEarly, classOverrides: classOverridesEarly } =
      getStrictSyllabusConfigForOutgoingMetaWrite();
    const earlyLeakCheck = detectUnverifiedSyllabusPayloadLeak({
      classCode,
      sessionNumber,
      topic: options.topic,
      keyKnowledge: options.keyKnowledge,
      homeworkBrief: options.homeworkBrief,
      syllabusList: syllabusListEarly,
      classOverrides: classOverridesEarly,
    });
    if (earlyLeakCheck.blocked) {
      throw new LmsWriteStrictError(
        earlyLeakCheck.reason ||
          `[UNVERIFIED_SYLLABUS_CONTENT_BLOCKED] Không được đẩy nội dung giáo trình chưa xác minh lên LMS.`,
        { errorCode: "UNVERIFIED_SYLLABUS_CONTENT_BLOCKED" }
      );
    }
  }

  if (!isLmsApiWriteEnabled(options)) {
    throw new Error("LMS Write API đang tắt — sử dụng Playwright fallback.");
  }

  const getLatestFeedback = (targetStudentId: string): SessionFeedbackRecord | undefined => {
    if (typeof sessionFeedbackRepo.findOne === "function") {
      return sessionFeedbackRepo.findOne(classId, sessionId, targetStudentId);
    }
    if (typeof sessionFeedbackRepo.findBySession === "function") {
      return (sessionFeedbackRepo.findBySession(classId, sessionId) || []).find(
        (r) => r.studentId === targetStudentId
      );
    }
    return undefined;
  };

  let candidateFeedbacks: SessionFeedbackRecord[] = [];
  if (studentId) {
    const fb = getLatestFeedback(studentId);
    if (fb) candidateFeedbacks = [fb];
  } else {
    candidateFeedbacks = sessionFeedbackRepo.findBySession(classId, sessionId);
  }

  const validRecords = candidateFeedbacks.filter(
    (r) =>
      r.status === "APPROVED" ||
      r.status === "VERIFIED" ||
      ((r.status === "FAILED" || r.status === "SAVING") && Boolean(r.contentHash))
  );

  let skippedVerifiedCount = 0;
  const targetRecords = validRecords.filter((r) => {
    if (studentId) return true;
    if (isVerifiedFeedbackStillCurrent(r, classCode, sessionNumber)) {
      skippedVerifiedCount++;
      return false;
    }
    return true;
  });

  if (skippedVerifiedCount > 0) {
    jobLogRepo.add({
      jobId,
      jobType: "SAVE_COMMENTS",
      classId,
      sessionId,
      level: "INFO",
      message: `[LMS API Write] Đã bỏ qua ${skippedVerifiedCount} học viên đã lưu & đối chiếu VERIFIED hợp lệ trước đó.`,
    });
  }

  if (targetRecords.length === 0) {
    if (studentId) {
      const stu =
        typeof studentRepo.findOne === "function"
          ? studentRepo.findOne(studentId, classId)
          : undefined;
      const displayName = stu?.fullName || studentId;
      const existingFb = candidateFeedbacks[0];
      const missingErr = !existingFb
        ? !stu
          ? `Học viên '${studentId}' không tồn tại trong lớp ${classCode} hoặc chưa có bản ghi nhận xét tại buổi ${sessionId}.`
          : `Không tìm thấy bản ghi nhận xét của học viên '${displayName}' (${studentId}) tại buổi ${sessionId}.`
        : `Nhận xét của học viên '${displayName}' (${studentId}) đang ở trạng thái '${existingFb.status}' (chưa được duyệt hoặc thiếu mã băm hợp lệ) nên không thể lưu lên LMS.`;
      jobLogRepo.add({
        jobId,
        jobType: "SAVE_COMMENTS",
        classId,
        sessionId,
        studentId,
        level: "WARN",
        message: `[LMS API Write] ${missingErr}`,
      });
      return {
        classCode,
        sessionId,
        totalCandidates: 1,
        savedCount: 0,
        verifiedCount: 0,
        failedCount: 1,
        skippedVerifiedCount,
        results: [
          {
            studentId,
            fullName: displayName,
            success: false,
            verified: false,
            error: missingErr,
          },
        ],
      };
    }
    if (skippedVerifiedCount === 0) {
      jobLogRepo.add({
        jobId,
        jobType: "SAVE_COMMENTS",
        classId,
        sessionId,
        level: "WARN",
        message: "Không tìm thấy nhận xét nào ở trạng thái ĐÃ DUYỆT (APPROVED) để lưu lên LMS.",
      });
    }
    return {
      classCode,
      sessionId,
      totalCandidates: candidateFeedbacks.length,
      savedCount: 0,
      verifiedCount: 0,
      failedCount: 0,
      skippedVerifiedCount,
      results: [],
    };
  }

  const lmsClassId = await resolveTargetLmsClassId({
    classId,
    lmsClassIdOverride: options.lmsClassIdOverride,
    graphqlEndpoint: options.graphqlEndpoint,
    authTokenOverride: options.authTokenOverride,
  });

  let classDoc = await fetchClassWriteContext({
    classId,
    lmsClassId,
    graphqlEndpoint: options.graphqlEndpoint,
    authTokenOverride: options.authTokenOverride,
  });

  let targetSlot = findSlotBySessionNumber(classDoc, sessionNumber);
  const expectedSlotId = String(targetSlot?._id || "").trim();
  if (!expectedSlotId) {
    throw new LmsWriteStrictError(
      `[Identity Guard] Buổi #${sessionNumber} của lớp ${classCode} không có mã slotId hợp lệ trên LMS.`
    );
  }
  const slotsArr = Array.isArray(classDoc?.slots) ? classDoc.slots : [];
  const hasOneBasedS14 =
    !slotsArr.some((s: any) => Number(s?.index) === 0) &&
    slotsArr.some((s: any) => Number(s?.index) === 14);
  if (
    targetSlot.index !== undefined &&
    targetSlot.index !== null &&
    Number(targetSlot.index) !== (hasOneBasedS14 ? sessionNumber : sessionNumber - 1)
  ) {
    throw new LmsWriteStrictError(
      `[LMS Class Mismatch] Slot đọc về không khớp Buổi #${sessionNumber} (index=${targetSlot.index}).`
    );
  }

  const stageInfo = resolveCheckpointStageForSession(classCode, sessionNumber, {
    syllabusList: getSafeSyllabusListWrite(),
  });
  const isCheckpointSession = stageInfo.isCheckpoint;
  const isLegoClass = Boolean(
    stageInfo.isLego ||
      isLegoRoboticsClassCodePure(classCode, String(classDoc?.course?.name || ""))
  );
  const isRoboticsClass = Boolean(
    stageInfo.isRobotics || isLegoClass || isRoboticsClassCode(classCode)
  );

  let preWriteRosterDocs: any[] = [classDoc];
  if (isCheckpointSession || slotHasCheckpointOrCompetencyAreas(targetSlot)) {
    const enrichedInit = await enrichCheckpointSlotDetailsIfNeeded({
      classId,
      lmsClassId,
      sessionNumber,
      slot: targetSlot,
      graphqlEndpoint: options.graphqlEndpoint,
      authTokenOverride: options.authTokenOverride,
    });
    targetSlot = enrichedInit.slot;
    if (enrichedInit.latestClassDoc) {
      classDoc = applyEnrichedRosterToClassDoc(classDoc, enrichedInit.latestClassDoc);
    }
    if (enrichedInit.observedClassDocs.length > 0) {
      preWriteRosterDocs.push(...enrichedInit.observedClassDocs);
    }
  }

  let classSiteId = String(classDoc?.centre?.id || "").trim() || undefined;
  let courseProcess = resolveClassCourseProcess(classDoc);
  let courseProcessId =
    String(classDoc?.courseProcessId || courseProcess?.id || courseProcess?._id || "").trim() ||
    undefined;
  let courseAreaMetaMap = collectCourseProcessAreaMetaMap(classDoc, sessionNumber);

  let summaryMutated = false;
  let anyStudentMutated = false;
  let refreshedClassDocAfterMeta = false;
  let metaSummaryRequested = false;
  let metaHomeworkRequested = false;
  let metaSummaryExpectedPlain = "";
  let metaHomeworkExpectedPlain = "";
  let metaFailed = false;
  let metaSummaryVerified: boolean | undefined;
  let metaHomeworkVerified: boolean | undefined;
  let metaError: string | undefined;

  // Optional Slot Summary / Homework sync when explicit metadata or syncSlotMeta is requested
  const hasExplicitSlotMeta =
    Boolean(options.topic?.trim()) ||
    (Array.isArray(options.keyKnowledge) && options.keyKnowledge.length > 0) ||
    Boolean(options.homeworkBrief?.trim()) ||
    options.syncSlotMeta === true;

  if (hasExplicitSlotMeta) {
    const { syllabusList: syllabusListForMeta, classOverrides: classOverridesForMeta } =
      getStrictSyllabusConfigForOutgoingMetaWrite();

    // Fail-closed defense-in-depth: block pushing unverified PENDING_VERIFICATION syllabus content to LMS
    const metaLeakCheck = detectUnverifiedSyllabusPayloadLeak({
      classCode,
      sessionNumber,
      topic: options.topic,
      keyKnowledge: options.keyKnowledge,
      homeworkBrief: options.homeworkBrief,
      syllabusList: syllabusListForMeta,
      classOverrides: classOverridesForMeta,
    });
    if (metaLeakCheck.blocked) {
      throw new LmsWriteStrictError(
        metaLeakCheck.reason ||
          `[UNVERIFIED_SYLLABUS_CONTENT_BLOCKED] Không được đẩy nội dung giáo trình chưa xác minh lên LMS.`,
        { errorCode: "UNVERIFIED_SYLLABUS_CONTENT_BLOCKED" }
      );
    }

    try {
      let resolvedTopic = (options.topic || "").trim();
      let resolvedKeyKnowledge = Array.isArray(options.keyKnowledge)
        ? options.keyKnowledge.map((k) => String(k || "").trim()).filter(Boolean)
        : [];
      let resolvedHomeworkBrief = (options.homeworkBrief || "").trim();

      if (
        (!resolvedTopic || resolvedKeyKnowledge.length === 0 || !resolvedHomeworkBrief) &&
        syllabusListForMeta.length > 0
      ) {
        const courseRes = resolveCourseSyllabusForClass(
          classCode,
          syllabusListForMeta,
          classOverridesForMeta
        );
        const matchedCourse = courseRes.course;
        const matchedSess = matchedCourse?.sessions?.find(
          (s) => s.sessionNumber === sessionNumber
        );
        const isUnverifiedSyllabus = Boolean(
          matchedCourse && isSyllabusContentPendingVerification(matchedCourse, matchedSess)
        );
        if (matchedSess && !isUnverifiedSyllabus) {
          if (!resolvedTopic && matchedSess.topic) {
            resolvedTopic = String(matchedSess.topic).trim();
          }
          if (resolvedKeyKnowledge.length === 0 && Array.isArray(matchedSess.keyKnowledge)) {
            resolvedKeyKnowledge = matchedSess.keyKnowledge
              .map((k) => String(k || "").trim())
              .filter(Boolean);
          }
          const sessHw =
            (matchedSess as any).homeworkBrief || (matchedSess as any).homeworkSummary;
          if (!resolvedHomeworkBrief && sessHw) {
            resolvedHomeworkBrief = String(sessHw).trim();
          }
        }
      }

      const summaryLines: string[] = [];
      if (resolvedTopic) {
        const formattedTitle = /^(?:BÀI|BUỔI)\s+\d+/i.test(resolvedTopic)
          ? resolvedTopic.toUpperCase()
          : `BÀI ${sessionNumber}: ${resolvedTopic.toUpperCase()}`;
        summaryLines.push(formattedTitle);
      }
      for (const kItem of resolvedKeyKnowledge) {
        summaryLines.push(kItem);
      }
      const nextSummaryHtml =
        summaryLines.length > 0
          ? summaryLines.map((l) => `<p>${escapeHtmlText(l)}</p>`).join("")
          : String(targetSlot.summary || "");
      const nextHomeworkHtml = resolvedHomeworkBrief
        ? `<p>${escapeHtmlText(resolvedHomeworkBrief)}</p>`
        : String(targetSlot.homework || "");

      const expectedSummaryNorm =
        summaryLines.length > 0 ? normalizeRawPlainTextForEval(summaryLines.join(" ")) : "";
      const expectedHomeworkNorm = resolvedHomeworkBrief
        ? normalizeRawPlainTextForEval(resolvedHomeworkBrief)
        : "";

      const summaryChanged =
        summaryLines.length > 0 &&
        normalizePlainTextForEval(String(targetSlot.summary || "")) !== expectedSummaryNorm;
      const homeworkChanged =
        Boolean(resolvedHomeworkBrief) &&
        normalizePlainTextForEval(String(targetSlot.homework || "")) !== expectedHomeworkNorm;

      if (summaryChanged) {
        metaSummaryRequested = true;
        metaSummaryExpectedPlain = expectedSummaryNorm;
      }
      if (homeworkChanged) {
        metaHomeworkRequested = true;
        metaHomeworkExpectedPlain = expectedHomeworkNorm;
      }

      if (summaryChanged || homeworkChanged) {
        const trimmedSummary = nextSummaryHtml.trim();
        const trimmedHomework = nextHomeworkHtml.trim();
        await runLmsWriteGql<any>({
          query: LMS_UPDATE_SLOT_COMMENT_MUTATION,
          variables: {
            payload: {
              classId: lmsClassId,
              slotId: expectedSlotId,
              ...(classSiteId ? { classSiteId } : {}),
              sessionNumber,
              ...(trimmedSummary ? { summary: trimmedSummary } : {}),
              ...(trimmedHomework ? { homework: trimmedHomework } : {}),
              ...(courseProcessId ? { courseProcessId } : {}),
            },
          },
          operationName: "UpdateSlotComment",
          graphqlEndpoint: options.graphqlEndpoint,
          authTokenOverride: options.authTokenOverride,
        });
        summaryMutated = true;
      }
    } catch (metaErr) {
      const metaErrMsg = metaErr instanceof Error ? metaErr.message : String(metaErr);
      const isGraphqlDomainRejection =
        (Boolean((metaErr as any)?.isJsonGraphqlError) || /GraphQL lỗi/i.test(metaErrMsg)) &&
        !(metaErr as any)?.preExecAuthRejected &&
        !/401|403|UNAUTHENTICATED|FORBIDDEN|Unauthorized|timeout|ECONN|ENOTFOUND|network/i.test(
          metaErrMsg
        );
      if (
        !summaryMutated &&
        !anyStudentMutated &&
        !isGraphqlDomainRejection &&
        isRecoverableLmsApiWriteError(metaErr)
      ) {
        throw metaErr;
      }
      metaFailed = true;
      if (metaSummaryRequested) metaSummaryVerified = false;
      if (metaHomeworkRequested) metaHomeworkVerified = false;
      metaError = `Không thể cập nhật Nội dung buổi học / BTVN Buổi ${sessionNumber}: ${metaErrMsg}`;
      jobLogRepo.add({
        jobId,
        jobType: "SAVE_COMMENTS",
        classId,
        sessionId,
        level: "ERROR",
        message: `[LMS API Write] ${metaError}`,
      });
    }
  }

  // [K06 v3.9.38] After mutating slot summary/homework via UpdateSlotComment, re-fetch fresh classDoc,
  // targetSlot, and Checkpoint details BEFORE iterating targetRecords so any concurrent teacher edit
  // or clear of Checkpoint LT/TH scores or roster activeInClass status is detected prior to writing.
  if (summaryMutated) {
    classDoc = await fetchClassWriteContext({
      classId,
      lmsClassId,
      graphqlEndpoint: options.graphqlEndpoint,
      authTokenOverride: options.authTokenOverride,
    });
    refreshedClassDocAfterMeta = true;
    const refreshedSlot = findSlotBySessionNumber(classDoc, sessionNumber);
    const refreshedSlotId = String(refreshedSlot?._id || "").trim();
    if (!refreshedSlotId || refreshedSlotId !== expectedSlotId) {
      throw new LmsWriteStrictError(
        `[Identity Guard] Mã buổi học (slotId) đọc lại sau khi cập nhật nội dung Buổi #${sessionNumber} ('${
          refreshedSlotId || "(trống)"
        }') không khớp mã buổi ban đầu ('${expectedSlotId}').`
      );
    }
    targetSlot = refreshedSlot;
    preWriteRosterDocs = [classDoc];
    if (isCheckpointSession || slotHasCheckpointOrCompetencyAreas(targetSlot)) {
      const enrichedPostMeta = await enrichCheckpointSlotDetailsIfNeeded({
        classId,
        lmsClassId,
        sessionNumber,
        slot: targetSlot,
        graphqlEndpoint: options.graphqlEndpoint,
        authTokenOverride: options.authTokenOverride,
      });
      targetSlot = enrichedPostMeta.slot;
      if (enrichedPostMeta.latestClassDoc) {
        classDoc = applyEnrichedRosterToClassDoc(classDoc, enrichedPostMeta.latestClassDoc);
      }
      if (enrichedPostMeta.observedClassDocs.length > 0) {
        preWriteRosterDocs.push(...enrichedPostMeta.observedClassDocs);
      }
      if (String(targetSlot?._id || "").trim() !== expectedSlotId) {
        throw new LmsWriteStrictError(
          `[Identity Guard] Mã buổi học (slotId) sau khi làm giàu Checkpoint hậu cập nhật nội dung ('${String(
            targetSlot?._id || "(trống)"
          )}') không khớp mã buổi ban đầu ('${expectedSlotId}').`
        );
      }
    }
    // [v3.9.39 Audit Item 09 — lms/meta-area] Recompute courseAreaMetaMap (plus classSiteId & courseProcessId)
    // from the refreshed post-meta classDoc so any newly added/updated courseProcess commentAreas
    // (e.g., checkpointSessions.otherComments NUMBER areas) are recognized prior to writing.
    classSiteId = String(classDoc?.centre?.id || "").trim() || classSiteId;
    courseProcess = resolveClassCourseProcess(classDoc);
    courseProcessId =
      String(classDoc?.courseProcessId || courseProcess?.id || courseProcess?._id || "").trim() ||
      courseProcessId;
    courseAreaMetaMap = collectCourseProcessAreaMetaMap(classDoc, sessionNumber);
  }

  const results: SaveCommentItemResult[] = [];
  const hasStudentRepoCheck = typeof studentRepo.findOne === "function";
  let needsClassDocRefreshForNext = false;

  for (const record of targetRecords) {
    ensureQueueNotStopped();
    const student = hasStudentRepoCheck
      ? studentRepo.findOne(record.studentId, classId)
      : undefined;
    const fullName = student?.fullName || record.studentId;
    const preSaveRecord = getLatestFeedback(record.studentId) || record;
    const approvedText = preSaveRecord.finalText || "";
    const approvedHash = preSaveRecord.contentHash || "";

    const rosterOk =
      !hasStudentRepoCheck ||
      (Boolean(student) &&
        (!student?.classId || student.classId === classId) &&
        student?.isActive === 1);
    const attStatus = preSaveRecord.attendanceStatus;
    const attOk =
      attStatus === undefined ||
      attStatus === null ||
      attStatus === "PRESENT" ||
      attStatus === "LATE";

    if (!rosterOk || !attOk) {
      const eligibilityReason = !rosterOk
        ? `Học viên '${fullName}' không còn thuộc danh sách active của lớp ${classId}.`
        : `Học viên '${fullName}' đang có trạng thái điểm danh '${attStatus}' (không đủ điều kiện lưu nhận xét LMS).`;
      if (preSaveRecord.status !== "DRAFT") {
        sessionFeedbackRepo.updateStatus(
          classId,
          sessionId,
          record.studentId,
          "DRAFT",
          null,
          eligibilityReason,
          approvedHash
        );
      }
      results.push({
        studentId: record.studentId,
        fullName,
        success: false,
        verified: false,
        error: eligibilityReason,
      });
      continue;
    }

    const desiredCpData = parseCheckpointDataJson(preSaveRecord.checkpointDataJson);
    const cpHashClassHint = isLegoClass || desiredCpData?.isLego ? "LEGO" : classCode;
    const cpSnapshotMatches =
      !desiredCpData?.approvedSnapshotHash ||
      doesCpSnapshotHashMatchWrite(
        preSaveRecord.checkpointDataJson,
        desiredCpData.approvedSnapshotHash,
        cpHashClassHint
      );
    const isHashIntact =
      (preSaveRecord.status === "APPROVED" ||
        preSaveRecord.status === "VERIFIED" ||
        ((preSaveRecord.status === "FAILED" || preSaveRecord.status === "SAVING") &&
          Boolean(approvedHash))) &&
      verifyContentIntegrity(approvedText, approvedHash) &&
      cpSnapshotMatches;

    if (!isHashIntact) {
      if (preSaveRecord.status !== "DRAFT") {
        sessionFeedbackRepo.updateStatus(
          classId,
          sessionId,
          record.studentId,
          "DRAFT",
          null,
          "Nội dung nhận xét hoặc điểm [ĐNL] bị chỉnh sửa sau khi duyệt (Hash drift). Bắt buộc duyệt lại trước khi lưu.",
          approvedHash
        );
      }
      results.push({
        studentId: record.studentId,
        fullName,
        success: false,
        verified: false,
        error: "Hash drift: Nội dung đã bị thay đổi sau khi duyệt.",
      });
      continue;
    }

    const prevStatusBeforeSaving = preSaveRecord.status;
    sessionFeedbackRepo.updateStatus(
      classId,
      sessionId,
      record.studentId,
      "SAVING",
      null,
      null,
      approvedHash
    );

    let studentMutated = false;

    try {
      if (needsClassDocRefreshForNext) {
        const refreshedBatchDoc = await fetchClassWriteContext({
          classId,
          lmsClassId,
          graphqlEndpoint: options.graphqlEndpoint,
          authTokenOverride: options.authTokenOverride,
        });
        const refreshedBatchSlot = findSlotBySessionNumber(refreshedBatchDoc, sessionNumber);
        const refreshedBatchSlotId = String(refreshedBatchSlot?._id || "").trim();
        if (!refreshedBatchSlotId || refreshedBatchSlotId !== expectedSlotId) {
          throw new LmsWriteStrictError(
            `[Identity Guard] Mã buổi học (slotId) đọc lại trước học viên tiếp theo ('${
              refreshedBatchSlotId || "(trống)"
            }') không khớp mã buổi ban đầu ('${expectedSlotId}').`
          );
        }
        let nextBatchDoc = refreshedBatchDoc;
        let nextBatchSlot = refreshedBatchSlot;
        const nextRosterDocs: any[] = [nextBatchDoc];
        if (isCheckpointSession || slotHasCheckpointOrCompetencyAreas(nextBatchSlot)) {
          const enrichedBatch = await enrichCheckpointSlotDetailsIfNeeded({
            classId,
            lmsClassId,
            sessionNumber,
            slot: nextBatchSlot,
            graphqlEndpoint: options.graphqlEndpoint,
            authTokenOverride: options.authTokenOverride,
          });
          nextBatchSlot = enrichedBatch.slot;
          if (enrichedBatch.latestClassDoc) {
            nextBatchDoc = applyEnrichedRosterToClassDoc(nextBatchDoc, enrichedBatch.latestClassDoc);
          }
          if (enrichedBatch.observedClassDocs.length > 0) {
            nextRosterDocs.push(...enrichedBatch.observedClassDocs);
          }
          if (String(nextBatchSlot?._id || "").trim() !== expectedSlotId) {
            throw new LmsWriteStrictError(
              `[Identity Guard] Mã buổi học (slotId) sau khi làm giàu Checkpoint ('${String(
                nextBatchSlot?._id || "(trống)"
              )}') không khớp mã buổi ban đầu ('${expectedSlotId}').`
            );
          }
        }
        classDoc = nextBatchDoc;
        targetSlot = nextBatchSlot;
        preWriteRosterDocs = nextRosterDocs;
        classSiteId = String(classDoc?.centre?.id || "").trim() || classSiteId;
        courseProcess = resolveClassCourseProcess(classDoc);
        courseProcessId =
          String(classDoc?.courseProcessId || courseProcess?.id || courseProcess?._id || "").trim() ||
          courseProcessId;
        courseAreaMetaMap = collectCourseProcessAreaMetaMap(classDoc, sessionNumber);
        needsClassDocRefreshForNext = false;
      }
      const lmsStudentId = resolveLmsStudentIdForRecord(
        record.studentId,
        fullName,
        classDoc,
        targetSlot,
        classId
      );
      // [K09 + O4 v3.9.38] Fail-closed BEFORE UpdateSlotComment across ALL pre-write live roster reads
      for (const rosterDoc of preWriteRosterDocs) {
        assertStudentActiveInLiveClassRoster(
          lmsStudentId,
          fullName,
          rosterDoc,
          `lưu nhận xét Buổi #${sessionNumber}`
        );
      }
      // [J08 v3.9.37] Require exact 1 studentAttendance row for lmsStudentId BEFORE sending UpdateSlotComment
      const matchedAttendances = (targetSlot?.studentAttendance || []).filter(
        (a: any) => String(a?.student?.id || "").trim() === lmsStudentId
      );
      if (matchedAttendances.length === 0) {
        throw new LmsWriteStrictError(
          `[Identity Guard] Không tìm thấy studentAttendanceId tại Buổi ${sessionNumber} cho học viên '${fullName}'.`
        );
      }
      if (matchedAttendances.length > 1) {
        throw new LmsWriteStrictError(
          `[Identity Guard] Phát hiện ${matchedAttendances.length} bản ghi điểm danh trùng nhau tại Buổi ${sessionNumber} cho học viên '${fullName}' (${lmsStudentId}). Đã chặn gửi nhận xét để tránh ghi nhầm bản ghi.`
        );
      }
      const stuAtt = matchedAttendances[0];
      const expectedStuAttId = String(stuAtt?._id || "").trim();
      if (!expectedStuAttId) {
        throw new LmsWriteStrictError(
          `[Identity Guard] Bản ghi điểm danh tại Buổi ${sessionNumber} cho học viên '${fullName}' thiếu mã studentAttendanceId.`
        );
      }

      const commentText = stripLeadingStudentHeaderForLmsComment(approvedText);
      const commentHtml = markdownToSimpleLetterHtml(commentText);
      const { rawNorm: expectedRawNorm, plainNorm: expectedPlainNorm } =
        normalizeExpectedCommentVariants(commentText);
      if (!expectedPlainNorm) {
        throw new LmsWriteStrictError(
          `[Integrity Guard] Nội dung nhận xét của '${fullName}' bị rỗng khi chuẩn bị đẩy API.`
        );
      }

      const existingAreas: any[] = Array.isArray(stuAtt.commentByAreas)
        ? stuAtt.commentByAreas
        : [];
      const isCheckpointStudent =
        isCheckpointSession ||
        Boolean(desiredCpData?.competencyScores) ||
        existingAreas.some((a) => {
          const t = String(a?.type || "").toUpperCase();
          return (
            t === "CHECKPOINT" ||
            t === "NUMBER" ||
            t === "RATE" ||
            Boolean(a?.checkpoint)
          );
        });

      // [J07 v3.9.37 + K08 v3.9.38 + v3.9.50 Phương án 1 Robotics Checkpoint Atomic Write]
      // First verify that existing CHECKPOINT areas actually have their nested .checkpoint payload (and full question fields)
      // after GetClassById/Safe enrichment — if enrichment failed completely, surface CHECKPOINT_DETAIL_MISSING for fallback (F01b/R2-F01).
      // Then evaluate Phương án 1 write scope & overwrite confirmation policy:
      // - Robotics (non-LEGO & LEGO if LMS schema has checkpointCommentArea): auto-write when LMS has no LT/TH yet,
      //   preserve cleanly when identical, and fail-closed with CHECKPOINT_SCORE_OVERWRITE_CONFIRM_REQUIRED (never mutate LMS!)
      //   when LMS already has different LT/TH unless explicitly confirmed (with optional pinned snapshot drift guard).
      // - Coding (B5/9): Denise / LMS scores keep strict read-only priority! NEVER overwrite existing Coding LMS scores
      //   even if confirmation is passed; ONLY write NEW CHECKPOINT area when LMS has NO scores AND teacher manually edited LT/TH.
      let checkpointWritePlan: {
        commentAreaId: string;
        checkpointScore: number;
        practiceScore: number;
        questions: Array<{ id: string; title: string; result: boolean; score: number }>;
        questionResults: boolean[];
        content: string;
      } | null = null;
      let observedLiveLtForVerify: number | null = null;
      let observedLiveThForVerify: number | null = null;
      let observedLiveQuestionsForVerify: boolean[] | null = null;

      if (isCheckpointStudent) {
        const hasMissingCheckpointPayload = existingAreas.some((a) =>
          isCheckpointAreaPayloadIncomplete(a)
        );
        if (hasMissingCheckpointPayload) {
          const msg = `Thiếu dữ liệu gốc CHECKPOINT (LT/TH hoặc id/title/score câu hỏi) cho '${fullName}' sau khi làm giàu GetClassById/Safe`;
          if (!anyStudentMutated && !studentMutated) {
            throw new Error(`CHECKPOINT_DETAIL_MISSING: ${msg} — chuyển sang Playwright fallback.`);
          }
          throw new LmsWriteStrictError(`[Integrity Guard] ${msg}.`);
        }

        const liveTheoryScores: number[] = [];
        const livePracticeScores: number[] = [];
        let liveTheoryMissingOrEmptyCount = 0;
        let livePracticeMissingOrEmptyCount = 0;
        let existingCpArea: any = null;
        let liveQuestionResults: boolean[] | null = null;

        for (const area of existingAreas) {
          if (!area || typeof area !== "object") continue;
          const areaType = String(area?.type || "").trim().toUpperCase();
          const areaId = String(area?.commentAreaId || "").trim();
          const meta = areaId ? courseAreaMetaMap.get(areaId.toLowerCase()) : undefined;
          const areaTitle = String(
            area?.commentArea?.name ||
              area?.commentArea?.title ||
              area?.name ||
              area?.title ||
              meta?.name ||
              ""
          );

          if ((areaType === "CHECKPOINT" || Boolean(area?.checkpoint)) && !existingCpArea) {
            existingCpArea = area;
          }

          if (area?.checkpoint && typeof area.checkpoint === "object") {
            const rawLt = area.checkpoint.checkpointScore;
            const rawTh = area.checkpoint.practiceScore;
            const rawQs = Array.isArray(area.checkpoint.checkpointQuestions)
              ? area.checkpoint.checkpointQuestions
              : [];
            if (
              !liveQuestionResults &&
              rawQs.length > 0 &&
              rawQs.length <= 50 &&
              rawQs.every((q: any) => typeof q?.result === "boolean")
            ) {
              liveQuestionResults = rawQs.map((q: any) => q.result as boolean);
            }
            if (rawLt !== undefined && rawLt !== null && String(rawLt).trim() !== "") {
              const normLt = normalizeCheckpointAutoScaleTo5(rawLt);
              if (normLt !== null) {
                liveTheoryScores.push(normLt);
              } else {
                liveTheoryMissingOrEmptyCount++;
              }
            } else {
              liveTheoryMissingOrEmptyCount++;
            }
            if (rawTh !== undefined && rawTh !== null && String(rawTh).trim() !== "") {
              const normTh = normalizeCheckpointAutoScaleTo5(rawTh);
              if (normTh !== null) {
                livePracticeScores.push(normTh);
              } else {
                livePracticeMissingOrEmptyCount++;
              }
            } else {
              livePracticeMissingOrEmptyCount++;
            }
          } else if (areaType === "CHECKPOINT" && area?.content) {
            const ltMatch = String(area.content).match(
              /Điểm\s*(?:trắc\s*nghiệm|lý\s*thuyết)\s*:\s*(\d+(?:[.,]\d+)?)/i
            );
            const thMatch = String(area.content).match(
              /Điểm\s*thực\s*hành\s*:\s*(\d+(?:[.,]\d+)?)/i
            );
            const normLt = ltMatch ? normalizeCheckpointAutoScaleTo5(ltMatch[1]) : null;
            const normTh = thMatch ? normalizeCheckpointAutoScaleTo5(thMatch[1]) : null;
            if (normLt !== null) {
              liveTheoryScores.push(normLt);
            } else {
              liveTheoryMissingOrEmptyCount++;
            }
            if (normTh !== null) {
              livePracticeScores.push(normTh);
            } else {
              livePracticeMissingOrEmptyCount++;
            }
          } else if (areaType === "NUMBER") {
            const isTheoryNum = /lý\s*thuyết|trắc\s*nghiệm|theory/i.test(areaTitle);
            const isPracticeNum = !isTheoryNum && /thực\s*hành|practice/i.test(areaTitle);
            const rawGrade = area?.grade;
            const hasRaw =
              rawGrade !== undefined && rawGrade !== null && String(rawGrade).trim() !== "";
            const normNum = hasRaw ? normalizeCheckpointAutoScaleTo5(rawGrade) : null;
            if (isTheoryNum) {
              if (normNum !== null) {
                liveTheoryScores.push(normNum);
              } else {
                liveTheoryMissingOrEmptyCount++;
              }
            } else if (isPracticeNum) {
              if (normNum !== null) {
                livePracticeScores.push(normNum);
              } else {
                livePracticeMissingOrEmptyCount++;
              }
            }
          }
        }

        const headerLtMatch = commentText.match(
          /Lý\s*thuyết\s*:?\s*\*{0,2}\s*(\d+(?:[.,]\d+)?)\s*(?:\/\s*5(?:\.0)?)?\s*\*{0,2}/i
        );
        const headerThMatch = commentText.match(
          /Thực\s*hành\s*:?\s*\*{0,2}\s*(\d+(?:[.,]\d+)?)\s*(?:\/\s*5(?:\.0)?)?\s*\*{0,2}/i
        );
        const headerLtScore = headerLtMatch
          ? normalizeCheckpointAutoScaleTo5(headerLtMatch[1])
          : null;
        const headerThScore = headerThMatch
          ? normalizeCheckpointAutoScaleTo5(headerThMatch[1])
          : null;
        const headerLtExplicitPending =
          !headerLtMatch &&
          /Lý\s*thuyết\s*:?\s*\*{0,2}\s*(?:Chưa\s*(?:nhập|có\s*điểm)|--)\s*\*{0,2}/i.test(
            commentText
          );
        const headerThExplicitPending =
          !headerThMatch &&
          /Thực\s*hành\s*:?\s*\*{0,2}\s*(?:Chưa\s*(?:nhập|có\s*điểm)|--)\s*\*{0,2}/i.test(
            commentText
          );

        const expectedLtScores: number[] = [];
        if (
          typeof desiredCpData?.theoryScore === "number" &&
          Number.isFinite(desiredCpData.theoryScore)
        ) {
          expectedLtScores.push(desiredCpData.theoryScore);
        }
        if (
          headerLtScore !== null &&
          !expectedLtScores.some((v) => Math.abs(v - headerLtScore) <= 0.001)
        ) {
          expectedLtScores.push(headerLtScore);
        }

        const expectedThScores: number[] = [];
        if (
          typeof desiredCpData?.practiceScore === "number" &&
          Number.isFinite(desiredCpData.practiceScore)
        ) {
          expectedThScores.push(desiredCpData.practiceScore);
        }
        if (
          headerThScore !== null &&
          !expectedThScores.some((v) => Math.abs(v - headerThScore) <= 0.001)
        ) {
          expectedThScores.push(headerThScore);
        }

        const internalLiveMismatches: string[] = [];
        if (
          liveTheoryScores.length > 1 &&
          Math.max(...liveTheoryScores) - Math.min(...liveTheoryScores) > 0.011
        ) {
          internalLiveMismatches.push(
            `Phát hiện nhiều vùng điểm Lý thuyết Checkpoint mâu thuẫn trên LMS (${liveTheoryScores
              .map((v) => `${formatCheckpointScoreDisplay(v)}/5.0`)
              .join(" vs ")})`
          );
        } else if (liveTheoryScores.length >= 1 && liveTheoryMissingOrEmptyCount >= 1) {
          internalLiveMismatches.push(
            `Phát hiện nhiều vùng điểm Lý thuyết Checkpoint không đồng nhất trên LMS (có vùng có điểm và vùng bị trống)`
          );
        }
        if (
          livePracticeScores.length > 1 &&
          Math.max(...livePracticeScores) - Math.min(...livePracticeScores) > 0.011
        ) {
          internalLiveMismatches.push(
            `Phát hiện nhiều vùng điểm Thực hành Checkpoint mâu thuẫn trên LMS (${livePracticeScores
              .map((v) => `${formatCheckpointScoreDisplay(v)}/5.0`)
              .join(" vs ")})`
          );
        } else if (livePracticeScores.length >= 1 && livePracticeMissingOrEmptyCount >= 1) {
          internalLiveMismatches.push(
            `Phát hiện nhiều vùng điểm Thực hành Checkpoint không đồng nhất trên LMS (có vùng có điểm và vùng bị trống)`
          );
        }
        if (internalLiveMismatches.length > 0) {
          throw new LmsWriteStrictError(
            `[Integrity Guard] Điểm Kiểm tra Checkpoint của '${fullName}' trên LMS không đồng nhất (${internalLiveMismatches.join("; ")}). Đã dừng lưu nhận xét và [ĐNL] — vui lòng kiểm tra lại trực tiếp trên LMS.`
          );
        }

        const liveLt = liveTheoryScores.length > 0 ? liveTheoryScores[0] : null;
        const liveTh = livePracticeScores.length > 0 ? livePracticeScores[0] : null;
        observedLiveLtForVerify = liveLt;
        observedLiveThForVerify = liveTh;
        observedLiveQuestionsForVerify = liveQuestionResults;
        const hasLiveLmsScore = liveTheoryScores.length > 0 || livePracticeScores.length > 0;

        const localLt =
          typeof desiredCpData?.theoryScore === "number" &&
          Number.isFinite(desiredCpData.theoryScore)
            ? desiredCpData.theoryScore
            : null;
        const localTh =
          typeof desiredCpData?.practiceScore === "number" &&
          Number.isFinite(desiredCpData.practiceScore)
            ? desiredCpData.practiceScore
            : null;
        const localCustomQuestions =
          desiredCpData?.theoryQuestionResults !== undefined
            ? desiredCpData.theoryQuestionResults
            : null;

        const cpAreaSpec = resolveCourseProcessCheckpointAreaSpec(
          classDoc,
          sessionNumber,
          existingCpArea
        );
        const roboticsWriteAllowed =
          isRoboticsClass && (!isLegoClass || cpAreaSpec.hasSchemaCheckpointArea);
        const codingManualNewWriteAllowed =
          !isRoboticsClass &&
          !hasLiveLmsScore &&
          (desiredCpData?.userEditedTheory === true || desiredCpData?.userEditedPractice === true);
        const canAttemptCheckpointAreaWrite = roboticsWriteAllowed || codingManualNewWriteAllowed;

        if (canAttemptCheckpointAreaWrite && (localLt !== null || localTh !== null)) {
          // Ensure header matches local checkpointData scores before writing
          const localHeaderConflicts: string[] = [];
          if (localLt !== null) {
            if (headerLtScore !== null && Math.abs(headerLtScore - localLt) > 0.011) {
              localHeaderConflicts.push(
                `tiêu đề nhận xét ghi LT ${headerLtScore}/5.0 nhưng điểm Checkpoint là ${localLt}/5.0`
              );
            } else if (headerLtExplicitPending) {
              localHeaderConflicts.push(
                `tiêu đề nhận xét ghi LT Chưa nhập nhưng điểm Checkpoint là ${localLt}/5.0`
              );
            }
          }
          if (localTh !== null) {
            if (headerThScore !== null && Math.abs(headerThScore - localTh) > 0.011) {
              localHeaderConflicts.push(
                `tiêu đề nhận xét ghi TH ${headerThScore}/5.0 nhưng điểm Checkpoint là ${localTh}/5.0`
              );
            } else if (headerThExplicitPending) {
              localHeaderConflicts.push(
                `tiêu đề nhận xét ghi TH Chưa nhập nhưng điểm Checkpoint là ${localTh}/5.0`
              );
            }
          }
          if (localHeaderConflicts.length > 0) {
            throw new LmsWriteStrictError(
              `[Integrity Guard] Dữ liệu điểm Checkpoint của '${fullName}' không đồng nhất với dòng điểm đầu nhận xét (${localHeaderConflicts.join("; ")}). Vui lòng cập nhật lại nhận xét và duyệt lại.`
            );
          }

          // Fail-closed if only ONE of LT or TH is filled (NEVER silently fabricate 0 for null!)
          if (localLt === null || localTh === null) {
            const missingSide = localLt === null ? "Lý thuyết (LT)" : "Thực hành (TH)";
            throw new LmsWriteStrictError(
              `[Integrity Guard] Thiếu điểm ${missingSide} Checkpoint của '${fullName}'. Vui lòng nhập đủ cả điểm Lý thuyết và Thực hành (điểm 0 hợp lệ) rồi duyệt lại trước khi ghi lên LMS (không tự điền 0 cho ô trống).`
            );
          }

          const questionGrades = cpAreaSpec.questions.map((q) => q.grade);
          let targetQuestionResults: boolean[];
          if (localCustomQuestions !== null) {
            const sanitizedQ = sanitizeTheoryQuestionResults(
              localCustomQuestions,
              cpAreaSpec.questions.length
            );
            if (!sanitizedQ) {
              throw new LmsWriteStrictError(
                `[Integrity Guard] Danh sách câu hỏi Lý thuyết Checkpoint của '${fullName}' không hợp lệ hoặc không khớp số câu trên LMS (${cpAreaSpec.questions.length} câu).`
              );
            }
            const computedLt = computeTheoryScoreFromQuestionResults(sanitizedQ, questionGrades);
            if (computedLt === null || Math.abs(computedLt - localLt) > 0.001) {
              throw new LmsWriteStrictError(
                `[Integrity Guard] Tổng điểm các câu Lý thuyết đã chọn (${computedLt ?? "lỗi"}) không khớp điểm Lý thuyết (${localLt}) của '${fullName}'.`
              );
            }
            targetQuestionResults = sanitizedQ;
          } else {
            const mappedQ = mapTheoryScoreToQuestionResults(localLt, questionGrades);
            if (!mappedQ) {
              throw new LmsWriteStrictError(
                `[Integrity Guard] Điểm Lý thuyết ${localLt}/5.0 của '${fullName}' không thể quy đổi chính xác sang bộ ${cpAreaSpec.questions.length} câu trắc nghiệm trên LMS (bước điểm 0.5đ). Vui lòng chọn điểm bội số 0.5đ rồi duyệt lại.`
              );
            }
            targetQuestionResults = mappedQ;
          }

          const buildWritePlan = () => ({
            commentAreaId: cpAreaSpec.commentAreaId,
            checkpointScore: localLt,
            practiceScore: localTh,
            questions: cpAreaSpec.questions.map((q, idx) => ({
              id: q.id,
              title: q.title,
              result: Boolean(targetQuestionResults[idx]),
              score: q.grade,
            })),
            questionResults: targetQuestionResults,
            content: `Điểm thực hành: ${localTh}\n    <p>Điểm trắc nghiệm: ${localLt}</p>`,
          });

          if (!hasLiveLmsScore) {
            // Live LMS has NO LT/TH yet -> auto-write directly (0 prompt)
            checkpointWritePlan = buildWritePlan();
          } else {
            // Live LMS already has LT/TH (Robotics only — Coding with live scores never enters this branch)
            const ltSame =
              liveLt !== null &&
              isCheckpointScoreEquivalentToLiveLms(liveLt, localLt, {
                allowLegacy1dpRounding: desiredCpData?.userEditedTheory !== true,
              });
            const thSame =
              liveTh !== null &&
              isCheckpointScoreEquivalentToLiveLms(liveTh, localTh, {
                allowLegacy1dpRounding: desiredCpData?.userEditedPractice !== true,
              });
            const questionsSame =
              localCustomQuestions === null ||
              (liveQuestionResults !== null &&
                liveQuestionResults.length === targetQuestionResults.length &&
                liveQuestionResults.every((v, i) => v === targetQuestionResults[i]));

            if (ltSame && thSame && questionsSame) {
              // Identical to live LMS -> preserve cleanly without prompt
              checkpointWritePlan = null;
            } else {
              // Different LT/TH (or different explicit question selection) on Robotics -> FAIL-CLOSED unless explicitly confirmed!
              const confirmIdSet = new Set(
                (options.confirmOverwriteCheckpointStudentIds || [])
                  .map((id) => String(id || "").trim())
                  .filter(Boolean)
              );
              const hasSnapshotsMap = Boolean(
                options.confirmOverwriteCheckpointSnapshots &&
                  typeof options.confirmOverwriteCheckpointSnapshots === "object" &&
                  !Array.isArray(options.confirmOverwriteCheckpointSnapshots)
              );
              const pinnedSnapshot = hasSnapshotsMap
                ? options.confirmOverwriteCheckpointSnapshots![record.studentId]
                : undefined;
              const isConfirmedById = confirmIdSet.has(record.studentId);
              const isSnapshotValid =
                !hasSnapshotsMap ||
                doesConfirmOverwriteSnapshotMatch({
                  snapshot: pinnedSnapshot,
                  liveLt,
                  liveTh,
                  localLt,
                  localTh,
                });

              if (!isConfirmedById || !isSnapshotValid) {
                const liveLtStr = liveLt !== null ? `${liveLt}` : "Chưa có";
                const liveThStr = liveTh !== null ? `${liveTh}` : "Chưa có";
                const questionOnlyDiffNote =
                  ltSame && thSame && !questionsSame
                    ? " (cùng tổng điểm LT nhưng khác danh sách câu trắc nghiệm đã tích)"
                    : "";
                const reason =
                  isConfirmedById && !isSnapshotValid
                    ? `Điểm Checkpoint của '${fullName}' trên LMS (LT ${liveLtStr} / TH ${liveThStr}) hoặc bản nháp Bot (LT ${localLt} / TH ${localTh}) vừa thay đổi sau khi mở hộp thoại xác nhận. Vui lòng kiểm tra và xác nhận lại trước khi ghi đè.`
                    : `Trên LMS đã có điểm Checkpoint khác cho '${fullName}' (LMS: LT ${liveLtStr} / TH ${liveThStr} — Bot: LT ${localLt} / TH ${localTh})${questionOnlyDiffNote}. Cần xác nhận trước khi ghi đè điểm lên LMS.`;
                throw new LmsWriteStrictError(reason, {
                  errorCode: "CHECKPOINT_SCORE_OVERWRITE_CONFIRM_REQUIRED",
                  checkpointScoreConflict: {
                    code: "CHECKPOINT_SCORE_OVERWRITE_CONFIRM_REQUIRED",
                    studentId: record.studentId,
                    fullName,
                    liveTheoryScore: liveLt,
                    livePracticeScore: liveTh,
                    localTheoryScore: localLt,
                    localPracticeScore: localTh,
                    reason,
                  },
                });
              }

              // Legacy NUMBER-only area without CHECKPOINT area cannot be safely overwritten via CHECKPOINT object
              const hasLegacyNumberScoreOnly =
                !existingCpArea &&
                existingAreas.some((a) => String(a?.type || "").trim().toUpperCase() === "NUMBER");
              if (hasLegacyNumberScoreOnly) {
                throw new LmsWriteStrictError(
                  `[Integrity Guard] Buổi Checkpoint của '${fullName}' trên LMS đang dùng vùng điểm NUMBER cũ (không có vùng CHECKPOINT). Đã chặn ghi đè tự động để tránh tạo trùng vùng điểm.`
                );
              }

              checkpointWritePlan = buildWritePlan();
            }
          }
        } else {
          // Strict read-only guard (Coding with existing LMS/Denise scores, Coding without manual edit,
          // LEGO without checkpointCommentArea, or Robotics with both LT/TH null)
          const allowLegacy1dpLt = desiredCpData?.userEditedTheory !== true;
          const allowLegacy1dpTh = desiredCpData?.userEditedPractice !== true;
          const cpScoreMismatches: string[] = [];
          if (liveTheoryScores.length > 0) {
            for (const liveLtItem of liveTheoryScores) {
              for (const expLt of expectedLtScores) {
                if (
                  !isCheckpointScoreEquivalentToLiveLms(liveLtItem, expLt, {
                    allowLegacy1dpRounding: allowLegacy1dpLt,
                  })
                ) {
                  cpScoreMismatches.push(
                    `Lý thuyết trên LMS hiện là ${formatCheckpointScoreDisplay(liveLtItem)}/5.0 nhưng bản đã duyệt ghi ${formatCheckpointScoreDisplay(expLt)}/5.0`
                  );
                }
              }
              if (expectedLtScores.length === 0 && headerLtExplicitPending && liveLtItem > 0) {
                cpScoreMismatches.push(
                  `Lý thuyết trên LMS hiện đã có điểm ${formatCheckpointScoreDisplay(liveLtItem)}/5.0 nhưng bản đã duyệt ghi chưa nhập`
                );
              }
            }
          } else if (
            expectedLtScores.length > 0 &&
            desiredCpData?.userEditedTheory !== true &&
            desiredCpData?.slotTheoryScore !== null
          ) {
            cpScoreMismatches.push(
              `Không tìm thấy điểm Lý thuyết trên LMS (thiếu trường/vùng điểm hoặc đã bị xóa trống) nhưng bản đã duyệt ghi ${formatCheckpointScoreDisplay(expectedLtScores[0])}/5.0`
            );
          }

          if (livePracticeScores.length > 0) {
            for (const liveThItem of livePracticeScores) {
              for (const expTh of expectedThScores) {
                if (
                  !isCheckpointScoreEquivalentToLiveLms(liveThItem, expTh, {
                    allowLegacy1dpRounding: allowLegacy1dpTh,
                  })
                ) {
                  cpScoreMismatches.push(
                    `Thực hành trên LMS hiện là ${formatCheckpointScoreDisplay(liveThItem)}/5.0 nhưng bản đã duyệt ghi ${formatCheckpointScoreDisplay(expTh)}/5.0`
                  );
                }
              }
              if (expectedThScores.length === 0 && headerThExplicitPending && liveThItem > 0) {
                cpScoreMismatches.push(
                  `Thực hành trên LMS hiện đã có điểm ${formatCheckpointScoreDisplay(liveThItem)}/5.0 nhưng bản đã duyệt ghi chưa nhập`
                );
              }
            }
          } else if (
            expectedThScores.length > 0 &&
            desiredCpData?.userEditedPractice !== true &&
            desiredCpData?.slotPracticeScore !== null
          ) {
            cpScoreMismatches.push(
              `Không tìm thấy điểm Thực hành trên LMS (thiếu trường/vùng điểm hoặc đã bị xóa trống) nhưng bản đã duyệt ghi ${formatCheckpointScoreDisplay(expectedThScores[0])}/5.0`
            );
          }

          if (cpScoreMismatches.length > 0) {
            throw new LmsWriteStrictError(
              `[Integrity Guard] Điểm Kiểm tra Checkpoint của '${fullName}' trên LMS đã thay đổi (${cpScoreMismatches.join("; ")}). Đã dừng lưu nhận xét và 9 ô [ĐNL] (giữ nguyên điểm LT/TH trên LMS) — vui lòng đồng bộ lại điểm, tạo lại nhận xét + tính lại Điểm Năng lực [ĐNL] rồi duyệt lại.`
            );
          }
        }
      }

      let nextByAreas: Array<Record<string, unknown>> = [];
      let updatedGeneralAreaId: string | null = null;
      const expectedRateChecks: Array<{
        areaId: string;
        key: keyof CompetencyScores;
        grade: number;
      }> = [];
      const expectedRequiredOtherRateChecks: Array<{
        areaId: string;
        name: string;
        grade: number;
      }> = [];
      const preservedAreasChecks: Array<{
        matchType: string;
        commentAreaId: string;
        fingerprint: string;
      }> = [];

      if (!isCheckpointStudent) {
        const existingContentAreas = existingAreas.filter(
          (a) => a && typeof a === "object" && String(a?.type || "").toUpperCase() === "CONTENT"
        );
        const preferredExistingGeneral =
          existingContentAreas.find((a) =>
            isGeneralAssessmentArea(a, courseAreaMetaMap, isLegoClass)
          ) ||
          existingContentAreas.find(
            (a) => !isExplicitCompetencyNoteContentArea(a, courseAreaMetaMap)
          ) ||
          existingContentAreas[0] ||
          null;

        for (const area of existingAreas) {
          if (!area || typeof area !== "object") continue;
          const cloned = cloneAreaForUpdateSlotComment(area);
          if (area === preferredExistingGeneral) {
            const existingAreaId = String(area.commentAreaId || "").trim();
            const resolvedAreaId =
              existingAreaId ||
              resolveRegularGeneralContentAreaId({
                classDoc,
                sessionNumber,
                targetSlot,
                courseAreaMetaMap,
                isLegoClass,
              });
            cloned.commentAreaId = resolvedAreaId;
            cloned.content = commentHtml;
            updatedGeneralAreaId = resolvedAreaId;
          }
          nextByAreas.push(cloned);
        }

        if (!updatedGeneralAreaId) {
          const resolvedGeneralAreaId = resolveRegularGeneralContentAreaId({
            classDoc,
            sessionNumber,
            targetSlot,
            courseAreaMetaMap,
            isLegoClass,
          });
          nextByAreas.push({
            commentAreaId: resolvedGeneralAreaId,
            type: "CONTENT",
            grade: 0,
            content: commentHtml,
          });
          updatedGeneralAreaId = resolvedGeneralAreaId;
        }
      } else {
        const activeSpecs = isLegoClass
          ? LEGO_COMPETENCY_AREA_SPECS
          : COMPETENCY_AREA_SPECS;
        const activeKeys = getCompetencyKeysForClassPure(
          isLegoClass ? "LEGO" : classCode
        );
        const activeKeySet = new Set<keyof CompetencyScores>(activeKeys);
        const desiredCompScores = desiredCpData?.competencyScores ?? null;

        // Pre-classify Checkpoint CONTENT areas so ambiguous 24-hex areas never fail silently or corrupt competency notes
        const contentAreas = existingAreas.filter(
          (a) => a && typeof a === "object" && String(a?.type || "").toUpperCase() === "CONTENT"
        );
        const explicitGeneralContentSet = new Set<any>();
        const explicitCompNoteContentSet = new Set<any>();
        for (const ca of contentAreas) {
          if (isGeneralAssessmentArea(ca, courseAreaMetaMap, isLegoClass)) {
            explicitGeneralContentSet.add(ca);
          } else if (isExplicitCompetencyNoteContentArea(ca, courseAreaMetaMap)) {
            explicitCompNoteContentSet.add(ca);
          }
        }
        if (explicitGeneralContentSet.size === 0 && contentAreas.length > 0) {
          const unidentifiedContentAreas = contentAreas.filter(
            (ca) => !explicitCompNoteContentSet.has(ca)
          );
          if (unidentifiedContentAreas.length > 0) {
            const stuAttCommentNorm = normalizeLmsCommentForCompare(String(stuAtt.comment || ""));
            const soleUnidentified = unidentifiedContentAreas[0];
            const soleContentNorm = normalizeLmsCommentForCompare(
              String(soleUnidentified?.content || "")
            );
            if (
              unidentifiedContentAreas.length === 1 &&
              Boolean(stuAttCommentNorm) &&
              soleContentNorm === stuAttCommentNorm
            ) {
              explicitGeneralContentSet.add(soleUnidentified);
            } else {
              const msg = `Không xác định chắc chắn vùng 'Đánh giá chung' trong commentByAreas của '${fullName}'`;
              if (!anyStudentMutated && !studentMutated) {
                throw new Error(
                  `AMBIGUOUS_CHECKPOINT_CONTENT_AREA: ${msg} — chuyển sang Playwright fallback.`
                );
              }
              throw new LmsWriteStrictError(`[Identity Guard] ${msg}.`);
            }
          }
        }

        const existingActiveRateCount = existingAreas.filter((a) => {
          if (String(a?.type || "").toUpperCase() !== "RATE") return false;
          const mKey = matchCompetencyKeyForArea(
            String(a?.commentAreaId || ""),
            String(a?.name || a?.title || a?.commentArea?.name || "")
          );
          return Boolean(mKey && activeKeySet.has(mKey) && Number(a?.grade) >= 1);
        }).length;

        if (!desiredCompScores && existingActiveRateCount === 0) {
          throw new LmsWriteStrictError(
            `CHECKPOINT_COMPETENCY_REQUIRED: Buổi Kiểm tra (Checkpoint): Vui lòng tính/tích Điểm Năng lực [ĐNL] cho học viên '${fullName}' trước khi đẩy nhận xét.`
          );
        }

        const seenCompKeys = new Set<keyof CompetencyScores>();
        const usedRateAreaIds = new Set<string>();
        const requiredOtherRateSpecs = resolveRequiredCheckpointOtherRateAreas({
          courseProcess,
          sessionNumber,
          activeKeySet,
        });
        const requiredOtherRateById = new Map<string, RequiredCheckpointOtherRateSpec>(
          requiredOtherRateSpecs.map((spec) => [spec.id.toLowerCase(), spec])
        );
        let wroteCheckpointAreaInPlace = false;
        const buildCheckpointAreaPayload = (baseArea?: any): Record<string, unknown> => {
          const plan = checkpointWritePlan!;
          const out: Record<string, unknown> = {
            commentAreaId: plan.commentAreaId,
            type: "CHECKPOINT",
            grade: 0,
            content: plan.content,
            checkpoint: {
              checkpointScore: plan.checkpointScore,
              practiceScore: plan.practiceScore,
              checkpointQuestions: plan.questions.map((q) => ({
                id: q.id,
                title: q.title,
                result: q.result,
                score: q.score,
              })),
            },
          };
          if (baseArea?.courseProcessCheckpointEvaluationId) {
            out.courseProcessCheckpointEvaluationId = String(
              baseArea.courseProcessCheckpointEvaluationId
            );
          }
          if (baseArea?.courseProcessCheckpointEvaluationTitle) {
            out.courseProcessCheckpointEvaluationTitle = String(
              baseArea.courseProcessCheckpointEvaluationTitle
            );
          }
          return out;
        };

        for (const area of existingAreas) {
          if (!area || typeof area !== "object") continue;
          const areaType = String(area?.type || "").toUpperCase();
          const areaId = String(area?.commentAreaId || "").trim();
          const meta = areaId ? courseAreaMetaMap.get(areaId.toLowerCase()) : undefined;
          const areaTitle = String(
            area?.commentArea?.name ||
              area?.commentArea?.title ||
              area?.name ||
              area?.title ||
              meta?.name ||
              ""
          );

          if (areaType === "CHECKPOINT" || Boolean(area?.checkpoint)) {
            if (checkpointWritePlan && !wroteCheckpointAreaInPlace) {
              nextByAreas.push(buildCheckpointAreaPayload(area));
              wroteCheckpointAreaInPlace = true;
            } else {
              const preserved = cloneAreaForUpdateSlotComment(area);
              nextByAreas.push(preserved);
              preservedAreasChecks.push({
                matchType: areaType || "CHECKPOINT",
                commentAreaId: areaId,
                fingerprint: buildPreservedAreaFingerprint(preserved),
              });
            }
            continue;
          }

          if (areaType === "NUMBER") {
            const preserved = cloneAreaForUpdateSlotComment(area);
            nextByAreas.push(preserved);
            preservedAreasChecks.push({
              matchType: "NUMBER",
              commentAreaId: areaId,
              fingerprint: buildPreservedAreaFingerprint(preserved),
            });
            continue;
          }

          if (areaType === "CONTENT") {
            if (explicitGeneralContentSet.has(area)) {
              const updatedGeneral = cloneAreaForUpdateSlotComment(area);
              updatedGeneral.content = commentHtml;
              nextByAreas.push(updatedGeneral);
              updatedGeneralAreaId = areaId || "__GENERAL_CONTENT__";
            } else {
              // Preserve competency-note CONTENT areas ("nhận xét năng lực") 100% unchanged
              const preservedContent = cloneAreaForUpdateSlotComment(area);
              nextByAreas.push(preservedContent);
              preservedAreasChecks.push({
                matchType: "CONTENT",
                commentAreaId: areaId,
                fingerprint: buildPreservedAreaFingerprint(preservedContent),
              });
            }
            continue;
          }

          if (areaType === "RATE") {
            if (areaId) usedRateAreaIds.add(areaId.toLowerCase());
            const matchedKey = matchCompetencyKeyForArea(areaId, areaTitle);
            if (matchedKey && activeKeySet.has(matchedKey) && !seenCompKeys.has(matchedKey)) {
              seenCompKeys.add(matchedKey);
              const nextGrade = desiredCompScores
                ? clampCompetencyRating(desiredCompScores[matchedKey], 4)
                : clampCompetencyRating(area?.grade, 4);
              const updatedRate = cloneAreaForUpdateSlotComment(area);
              updatedRate.grade = nextGrade;
              const rateContent = resolveRateSampleContent(meta?.rates, nextGrade);
              if (rateContent) {
                updatedRate.content = rateContent;
              } else if (
                Number(area?.grade) !== nextGrade ||
                !String(updatedRate.content || "").trim()
              ) {
                delete updatedRate.content;
              }
              nextByAreas.push(updatedRate);
              expectedRateChecks.push({
                areaId,
                key: matchedKey,
                grade: nextGrade,
              });
            } else {
              // Preserve unrelated non-competency RATE areas (e.g. survey radios).
              // If LMS already stores a required single-option otherComments RATE area with missing/null grade,
              // fill the sole deterministic grade so MindX checkpointGradeTrees validation passes cleanly.
              const preservedRate = cloneAreaForUpdateSlotComment(area);
              const reqOtherSpec = areaId ? requiredOtherRateById.get(areaId.toLowerCase()) : undefined;
              const existingGradeMissing =
                area?.grade === null ||
                area?.grade === undefined ||
                typeof area?.grade === "boolean" ||
                String(area?.grade).trim() === "" ||
                !Number.isFinite(Number(area?.grade));
              if (reqOtherSpec && existingGradeMissing) {
                if (!reqOtherSpec.singleRate) {
                  throw new LmsWriteStrictError(
                    `[Integrity Guard] Buổi Checkpoint yêu cầu bắt buộc mục '${reqOtherSpec.name || reqOtherSpec.id}' trên LMS nhưng có ${reqOtherSpec.rates.length} mức điểm nên Bot không tự suy đoán. Vui lòng kiểm tra mục này trực tiếp trên LMS.`
                  );
                }
                preservedRate.grade = reqOtherSpec.singleRate.value;
                if (!String(preservedRate.content || "").trim() && reqOtherSpec.singleRate.sampleContent) {
                  preservedRate.content = reqOtherSpec.singleRate.sampleContent;
                }
                nextByAreas.push(preservedRate);
                expectedRequiredOtherRateChecks.push({
                  areaId: reqOtherSpec.id,
                  name: reqOtherSpec.name,
                  grade: reqOtherSpec.singleRate.value,
                });
              } else {
                nextByAreas.push(preservedRate);
                preservedAreasChecks.push({
                  matchType: "RATE",
                  commentAreaId: areaId,
                  fingerprint: buildPreservedAreaFingerprint(preservedRate),
                });
              }
            }
            continue;
          }

          const preservedOther = cloneAreaForUpdateSlotComment(area);
          nextByAreas.push(preservedOther);
          preservedAreasChecks.push({
            matchType: areaType,
            commentAreaId: areaId,
            fingerprint: buildPreservedAreaFingerprint(preservedOther),
          });
        }

        if (desiredCompScores) {
          for (const spec of activeSpecs) {
            if (seenCompKeys.has(spec.key)) continue;
            seenCompKeys.add(spec.key);
            const metaFromCourse = resolveCheckpointRateAreaMeta({
              spec,
              courseAreaMetaMap,
              isRoboticsClass,
              isLegoClass,
              usedAreaIds: usedRateAreaIds,
            });
            const rating = clampCompetencyRating(desiredCompScores[spec.key], 4);
            const fallbackAreaId =
              isRoboticsClass &&
              !isLegoClass &&
              "aliasCommentAreaIds" in spec &&
              Array.isArray(spec.aliasCommentAreaIds) &&
              spec.aliasCommentAreaIds.length > 0
                ? spec.aliasCommentAreaIds[0]
                : spec.commentAreaId;
            const rateAreaId = metaFromCourse?.id || fallbackAreaId;
            usedRateAreaIds.add(rateAreaId.toLowerCase());
            const rateContent = resolveRateSampleContent(metaFromCourse?.rates, rating);
            const hasCheckpointEvalMeta =
              metaFromCourse?.source === "checkpoint-exact" ||
              metaFromCourse?.source === "checkpoint";
            nextByAreas.push({
              commentAreaId: rateAreaId,
              type: "RATE",
              grade: rating,
              ...(rateContent ? { content: rateContent } : {}),
              ...(hasCheckpointEvalMeta && metaFromCourse?.evalId
                ? { courseProcessCheckpointEvaluationId: metaFromCourse.evalId }
                : {}),
              ...(hasCheckpointEvalMeta && metaFromCourse?.evalTitle
                ? { courseProcessCheckpointEvaluationTitle: metaFromCourse.evalTitle }
                : {}),
            });
            expectedRateChecks.push({
              areaId: rateAreaId,
              key: spec.key,
              grade: rating,
            });
          }
        }

        if (!updatedGeneralAreaId) {
          const tiers: Array<CourseAreaMeta["source"]> = [
            "checkpoint-exact",
            "checkpoint",
            "specific-exact",
            "default",
            "final",
          ];
          for (const tier of tiers) {
            for (const meta of courseAreaMetaMap.values()) {
              if (
                meta.source === tier &&
                meta.type === "CONTENT" &&
                GENERAL_ASSESSMENT_NAME_REGEX.test(meta.name)
              ) {
                updatedGeneralAreaId = meta.id;
                const hasCpEvalMeta =
                  meta.source === "checkpoint-exact" || meta.source === "checkpoint";
                nextByAreas.push({
                  commentAreaId: meta.id,
                  type: "CONTENT",
                  grade: 0,
                  content: commentHtml,
                  ...(hasCpEvalMeta && meta.evalId
                    ? { courseProcessCheckpointEvaluationId: meta.evalId }
                    : {}),
                  ...(hasCpEvalMeta && meta.evalTitle
                    ? { courseProcessCheckpointEvaluationTitle: meta.evalTitle }
                    : {}),
                });
                break;
              }
            }
            if (updatedGeneralAreaId) break;
          }
        }

        if (!updatedGeneralAreaId && contentAreas.length === 0) {
          const fallbackGeneralAreaId = resolveRegularGeneralContentAreaId({
            classDoc,
            sessionNumber,
            targetSlot,
            courseAreaMetaMap,
            isLegoClass,
            allowUnlabeledSibling: false,
          });
          nextByAreas.push({
            commentAreaId: fallbackGeneralAreaId,
            type: "CONTENT",
            grade: 0,
            content: commentHtml,
          });
          updatedGeneralAreaId = fallbackGeneralAreaId;
        }

        if (checkpointWritePlan && !wroteCheckpointAreaInPlace) {
          nextByAreas.unshift(buildCheckpointAreaPayload());
          wroteCheckpointAreaInPlace = true;
        }

        // MindX LMS checkpointGradeTrees (v3.9.51): auto-populate missing required single-option otherComments RATE
        // areas (e.g. parent service survey 670777c055bde44038509a1b with sole rate value 0, weight 0).
        // Never overwrites existing areas and fails closed if a required area has ambiguous multiple rate options.
        for (const reqOther of requiredOtherRateSpecs) {
          if (usedRateAreaIds.has(reqOther.id.toLowerCase())) continue;
          if (!reqOther.singleRate) {
            throw new LmsWriteStrictError(
              `[Integrity Guard] Buổi Checkpoint yêu cầu bắt buộc mục '${reqOther.name || reqOther.id}' trên LMS nhưng có ${reqOther.rates.length} mức điểm nên Bot không tự suy đoán. Vui lòng kiểm tra mục này trực tiếp trên LMS.`
            );
          }
          usedRateAreaIds.add(reqOther.id.toLowerCase());
          nextByAreas.push({
            commentAreaId: reqOther.id,
            type: "RATE",
            grade: reqOther.singleRate.value,
            ...(reqOther.singleRate.sampleContent
              ? { content: reqOther.singleRate.sampleContent }
              : {}),
          });
          expectedRequiredOtherRateChecks.push({
            areaId: reqOther.id,
            name: reqOther.name,
            grade: reqOther.singleRate.value,
          });
        }

        if (contentAreas.length > 0 && !updatedGeneralAreaId) {
          const msg = `Không tìm thấy vùng 'Đánh giá chung' để cập nhật cho '${fullName}'`;
          if (!anyStudentMutated && !studentMutated) {
            throw new Error(
              `AMBIGUOUS_CHECKPOINT_CONTENT_AREA: ${msg} — chuyển sang Playwright fallback.`
            );
          }
          throw new LmsWriteStrictError(`[Identity Guard] ${msg}.`);
        }
      }

      // Re-verify CAS hash & eligibility right before mutating LMS
      const latestBeforeWrite = getLatestFeedback(record.studentId);
      const latestCpBeforeWrite = parseCheckpointDataJson(
        latestBeforeWrite?.checkpointDataJson
      );
      const latestCpDrift = Boolean(
        desiredCpData?.approvedSnapshotHash &&
          latestBeforeWrite &&
          !doesCpSnapshotHashMatchWrite(
            latestBeforeWrite.checkpointDataJson,
            desiredCpData.approvedSnapshotHash,
            cpHashClassHint
          )
      );
      if (
        latestBeforeWrite &&
        (latestBeforeWrite.contentHash !== approvedHash ||
          (latestBeforeWrite.finalText || "") !== approvedText ||
          latestCpDrift ||
          (latestCpBeforeWrite?.approvedSnapshotHash &&
            !doesCpSnapshotHashMatchWrite(
              latestBeforeWrite.checkpointDataJson,
              latestCpBeforeWrite.approvedSnapshotHash,
              cpHashClassHint
            )) ||
          latestBeforeWrite.status === "DRAFT")
      ) {
        throw new LmsWriteStrictError(
          `[Integrity Guard] Nhận xét hoặc điểm [ĐNL] của '${fullName}' đã bị chỉnh sửa trước khi ghi API.`
        );
      }

      const hasCourseProcessCheckpointSession =
        Array.isArray(courseProcess?.checkpointSessions) &&
        courseProcess.checkpointSessions.some(
          (cs: any) => Number(cs?.session) === sessionNumber
        );
      const hasExistingCheckpointAreaOnStudent = existingAreas.some(
        (a: any) =>
          a &&
          typeof a === "object" &&
          (String(a?.type || "").trim().toUpperCase() === "CHECKPOINT" || Boolean(a?.checkpoint))
      );
      const shouldIncludeCheckpointSlotType =
        !isLegoClass ||
        hasCourseProcessCheckpointSession ||
        hasExistingCheckpointAreaOnStudent ||
        Boolean(checkpointWritePlan);

      const checkpointTopLevelFields = isCheckpointStudent
        ? (() => {
            const effectiveLt = checkpointWritePlan
              ? checkpointWritePlan.checkpointScore
              : observedLiveLtForVerify;
            const effectiveTh = checkpointWritePlan
              ? checkpointWritePlan.practiceScore
              : observedLiveThForVerify;
            const activeRateGrades = expectedRateChecks.map((c) => c.grade);
            const computedRankInfo = computeCheckpointTotalScoreAndRank({
              practiceScore: effectiveTh,
              checkpointScore: effectiveLt,
              activeRateGrades,
              courseProcess,
            });
            return {
              ...(shouldIncludeCheckpointSlotType ? { slotType: "CheckPoint" } : {}),
              ...(computedRankInfo.totalScore !== undefined
                ? { totalScore: computedRankInfo.totalScore }
                : {}),
              ...(computedRankInfo.rank !== undefined ? { rank: computedRankInfo.rank } : {}),
            };
          })()
        : {};

      await runLmsWriteGql<any>({
        query: LMS_UPDATE_SLOT_COMMENT_MUTATION,
        variables: {
          payload: {
            classId: lmsClassId,
            slotId: String(targetSlot._id),
            ...(classSiteId ? { classSiteId } : {}),
            sessionNumber,
            ...(courseProcessId ? { courseProcessId } : {}),
            ...checkpointTopLevelFields,
            studentComment: {
              studentAttendanceId: String(stuAtt._id),
              studentId: lmsStudentId,
              content: commentHtml,
              byAreas: nextByAreas,
            },
          },
        },
        operationName: "UpdateSlotComment",
        graphqlEndpoint: options.graphqlEndpoint,
        authTokenOverride: options.authTokenOverride,
      });
      studentMutated = true;
      anyStudentMutated = true;
      needsClassDocRefreshForNext = true;

      // Mandatory Read-after-Write GraphQL Verification
      classDoc = await fetchClassWriteContext({
        classId,
        lmsClassId,
        graphqlEndpoint: options.graphqlEndpoint,
        authTokenOverride: options.authTokenOverride,
      });
      refreshedClassDocAfterMeta = true;
      let verifiedSlot = findSlotBySessionNumber(classDoc, sessionNumber);
      // [J08 v3.9.37] Verify exact slot._id on Read-after-Write BEFORE accepting slot or attendance!
      const verifiedSlotId = String(verifiedSlot?._id || "").trim();
      if (!verifiedSlotId || verifiedSlotId !== expectedSlotId) {
        throw new LmsWriteStrictError(
          `[Read-after-Write] Mã buổi học (slotId) đọc lại từ LMS ('${verifiedSlotId || "(trống)"}') không khớp mã buổi đã ghi ('${expectedSlotId}') cho '${fullName}'.`
        );
      }
      const postWriteRosterDocs: any[] = [classDoc];
      if (
        isCheckpointSession ||
        isCheckpointStudent ||
        slotHasCheckpointOrCompetencyAreas(verifiedSlot)
      ) {
        const enrichedVerified = await enrichCheckpointSlotDetailsIfNeeded({
          classId,
          lmsClassId,
          sessionNumber,
          slot: verifiedSlot,
          graphqlEndpoint: options.graphqlEndpoint,
          authTokenOverride: options.authTokenOverride,
        });
        verifiedSlot = enrichedVerified.slot;
        if (enrichedVerified.latestClassDoc) {
          classDoc = applyEnrichedRosterToClassDoc(classDoc, enrichedVerified.latestClassDoc);
        }
        if (enrichedVerified.observedClassDocs.length > 0) {
          postWriteRosterDocs.push(...enrichedVerified.observedClassDocs);
        }
      }
      if (String(verifiedSlot?._id || "").trim() !== expectedSlotId) {
        throw new LmsWriteStrictError(
          `[Read-after-Write] Mã buổi học (slotId) sau khi làm giàu Checkpoint ('${String(
            verifiedSlot?._id || "(trống)"
          )}') không khớp mã buổi đã ghi ('${expectedSlotId}') cho '${fullName}'.`
        );
      }
      targetSlot = verifiedSlot;
      preWriteRosterDocs = postWriteRosterDocs;
      classSiteId = String(classDoc?.centre?.id || "").trim() || classSiteId;
      courseProcess = resolveClassCourseProcess(classDoc);
      courseProcessId =
        String(classDoc?.courseProcessId || courseProcess?.id || courseProcess?._id || "").trim() ||
        courseProcessId;
      courseAreaMetaMap = collectCourseProcessAreaMetaMap(classDoc, sessionNumber);
      needsClassDocRefreshForNext = false;
      for (const postRosterDoc of postWriteRosterDocs) {
        assertStudentActiveInLiveClassRoster(
          lmsStudentId,
          fullName,
          postRosterDoc,
          `xác minh nhận xét Buổi #${sessionNumber}`
        );
      }
      const verifiedStuAttMatches = (verifiedSlot?.studentAttendance || []).filter(
        (a: any) => String(a?.student?.id || "").trim() === lmsStudentId
      );
      if (verifiedStuAttMatches.length !== 1) {
        throw new LmsWriteStrictError(
          `[Read-after-Write] Mong đợi đúng 1 bản ghi điểm danh Buổi #${sessionNumber} cho '${fullName}' (${lmsStudentId}), nhưng đọc lại thấy ${verifiedStuAttMatches.length} bản ghi.`
        );
      }
      const verifiedStuAtt = verifiedStuAttMatches[0];
      const verifiedStuAttId = String(verifiedStuAtt?._id || "").trim();
      if (!verifiedStuAttId || verifiedStuAttId !== expectedStuAttId) {
        throw new LmsWriteStrictError(
          `[Read-after-Write] Mã điểm danh (studentAttendanceId) đọc lại từ LMS ('${
            verifiedStuAttId || "(trống)"
          }') không khớp bản ghi đã gửi ('${expectedStuAttId}') cho '${fullName}'.`
        );
      }

      const verifiedCommentNorm = normalizeLmsCommentForCompare(
        String(verifiedStuAtt.comment || "")
      );
      const verifiedAreas: any[] = Array.isArray(verifiedStuAtt.commentByAreas)
        ? verifiedStuAtt.commentByAreas
        : [];
      const verifiedGeneralArea = updatedGeneralAreaId
        ? updatedGeneralAreaId === "__GENERAL_CONTENT__"
          ? verifiedAreas.find(
              (a) =>
                String(a?.type || "").toUpperCase() === "CONTENT" &&
                !isExplicitCompetencyNoteContentArea(a, courseAreaMetaMap)
            )
          : verifiedAreas.find(
              (a) =>
                String(a?.type || "").toUpperCase() === "CONTENT" &&
                String(a?.commentAreaId || "").trim() === updatedGeneralAreaId
            )
        : null;
      const verifiedGeneralNorm = verifiedGeneralArea
        ? normalizeLmsCommentForCompare(String(verifiedGeneralArea.content || ""))
        : "";
      const generalAreaMatches =
        Boolean(verifiedGeneralArea) &&
        Boolean(verifiedGeneralNorm) &&
        (verifiedGeneralNorm === expectedPlainNorm ||
          verifiedGeneralNorm === expectedRawNorm);
      const outerCommentMatches =
        verifiedCommentNorm === expectedPlainNorm ||
        verifiedCommentNorm === expectedRawNorm;

      const commentMatches =
        Boolean(updatedGeneralAreaId) &&
        generalAreaMatches &&
        (isCheckpointStudent || !verifiedCommentNorm || outerCommentMatches);

      if (!commentMatches) {
        const detailHint = !generalAreaMatches
          ? " (ô 'Đánh giá chung' bên trong commentByAreas bị trống hoặc không khớp)"
          : "";
        throw new LmsWriteStrictError(
          `[Read-after-Write] Nội dung nhận xét Buổi #${sessionNumber} đọc lại từ LMS không khớp bản đã duyệt cho '${fullName}'${detailHint}.`
        );
      }

      if (isCheckpointStudent) {
        // [J13 v3.9.37] Require unique RATE areas (no duplicate commentAreaId or duplicate matched competency criteria)
        const verifiedRateAreas = verifiedAreas.filter(
          (a) => a && typeof a === "object" && String(a?.type || "").toUpperCase() === "RATE"
        );
        const cpRateIdCounts = new Map<string, number>();
        for (const ra of verifiedRateAreas) {
          const aid = String(ra?.commentAreaId || "").trim();
          if (aid) {
            cpRateIdCounts.set(aid, (cpRateIdCounts.get(aid) || 0) + 1);
          }
        }
        for (const [aid, cnt] of cpRateIdCounts.entries()) {
          if (cnt > 1) {
            throw new LmsWriteStrictError(
              `[Read-after-Write] Phát hiện ${cnt} vùng điểm năng lực RATE trùng mã '${aid}' khi đọc lại Checkpoint cho '${fullName}'.`
            );
          }
        }

        for (const chk of expectedRateChecks) {
          const matchedRateAreas = verifiedRateAreas.filter((a) => {
            const aid = String(a?.commentAreaId || "").trim();
            if (chk.areaId && aid === chk.areaId) return true;
            const aName = String(
              a?.commentArea?.name || a?.name || a?.title || ""
            );
            return matchCompetencyKeyForArea(aid, aName) === chk.key;
          });
          if (matchedRateAreas.length !== 1) {
            throw new LmsWriteStrictError(
              `[Read-after-Write] Điểm năng lực [ĐNL] (${chk.key}=${chk.grade}) mong đợi đúng 1 vùng loại RATE trên LMS nhưng đọc lại thấy ${matchedRateAreas.length} vùng cho '${fullName}'.`
            );
          }
          const actArea = matchedRateAreas[0];
          const rawGrade = actArea?.grade;
          const hasValidGrade =
            rawGrade !== null &&
            rawGrade !== undefined &&
            typeof rawGrade !== "boolean" &&
            String(rawGrade).trim() !== "" &&
            Number.isFinite(Number(rawGrade));
          if (!hasValidGrade || Number(rawGrade) !== chk.grade) {
            throw new LmsWriteStrictError(
              `[Read-after-Write] Điểm năng lực [ĐNL] (${chk.key}=${chk.grade}) đọc lại từ LMS không khớp cho '${fullName}'.`
            );
          }
        }

        for (const reqOtherChk of expectedRequiredOtherRateChecks) {
          const reqOtherIdLower = reqOtherChk.areaId.toLowerCase();
          const matchedOtherAreas = verifiedRateAreas.filter(
            (a) => String(a?.commentAreaId || "").trim().toLowerCase() === reqOtherIdLower
          );
          if (matchedOtherAreas.length !== 1) {
            throw new LmsWriteStrictError(
              `[Read-after-Write] Mục bắt buộc '${reqOtherChk.name || reqOtherChk.areaId}' (điểm ${reqOtherChk.grade}) mong đợi đúng 1 vùng RATE trên LMS nhưng đọc lại thấy ${matchedOtherAreas.length} vùng cho '${fullName}'.`
            );
          }
          const rawOtherGrade = matchedOtherAreas[0]?.grade;
          const validOtherGrade =
            rawOtherGrade !== null &&
            rawOtherGrade !== undefined &&
            typeof rawOtherGrade !== "boolean" &&
            String(rawOtherGrade).trim() !== "" &&
            Number.isFinite(Number(rawOtherGrade)) &&
            Number(rawOtherGrade) === reqOtherChk.grade;
          if (!validOtherGrade) {
            throw new LmsWriteStrictError(
              `[Read-after-Write] Mục bắt buộc '${reqOtherChk.name || reqOtherChk.areaId}' đọc lại từ LMS sai giá trị (${String(rawOtherGrade)} != ${reqOtherChk.grade}) cho '${fullName}'.`
            );
          }
        }

        // Read-after-Write verification for newly written/updated CHECKPOINT LT/TH + checkpointQuestions
        if (checkpointWritePlan) {
          const verifiedCpAreas = verifiedAreas.filter(
            (a) =>
              a &&
              typeof a === "object" &&
              (String(a?.type || "").trim().toUpperCase() === "CHECKPOINT" || Boolean(a?.checkpoint))
          );
          if (verifiedCpAreas.length !== 1) {
            throw new LmsWriteStrictError(
              `[Read-after-Write] Mong đợi đúng 1 vùng CHECKPOINT trên LMS sau khi ghi cho '${fullName}', nhưng đọc lại thấy ${verifiedCpAreas.length} vùng.`
            );
          }
          const actCpArea = verifiedCpAreas[0];
          const actCpAreaId = String(actCpArea?.commentAreaId || "").trim();
          if (actCpAreaId !== checkpointWritePlan.commentAreaId) {
            throw new LmsWriteStrictError(
              `[Read-after-Write] Mã vùng CHECKPOINT đọc lại ('${actCpAreaId || "(trống)"}') không khớp mã đã ghi ('${checkpointWritePlan.commentAreaId}') cho '${fullName}'.`
            );
          }
          if (isCheckpointAreaPayloadIncomplete(actCpArea) || !actCpArea?.checkpoint) {
            throw new LmsWriteStrictError(
              `[Read-after-Write] Vùng CHECKPOINT đọc lại từ LMS cho '${fullName}' bị thiếu trường checkpoint/câu hỏi.`
            );
          }
          const rawActLt = actCpArea.checkpoint.checkpointScore;
          const rawActTh = actCpArea.checkpoint.practiceScore;
          const actLt =
            rawActLt !== null &&
            rawActLt !== undefined &&
            typeof rawActLt !== "boolean" &&
            String(rawActLt).trim() !== ""
              ? Number(rawActLt)
              : NaN;
          const actTh =
            rawActTh !== null &&
            rawActTh !== undefined &&
            typeof rawActTh !== "boolean" &&
            String(rawActTh).trim() !== ""
              ? Number(rawActTh)
              : NaN;
          if (!Number.isFinite(actLt) || Math.abs(actLt - checkpointWritePlan.checkpointScore) > 0.011) {
            throw new LmsWriteStrictError(
              `[Read-after-Write] Điểm Lý thuyết Checkpoint đọc lại từ LMS (${Number.isFinite(actLt) ? actLt : "trống"}) không khớp điểm đã ghi (${checkpointWritePlan.checkpointScore}) cho '${fullName}'.`
            );
          }
          if (!Number.isFinite(actTh) || Math.abs(actTh - checkpointWritePlan.practiceScore) > 0.011) {
            throw new LmsWriteStrictError(
              `[Read-after-Write] Điểm Thực hành Checkpoint đọc lại từ LMS (${Number.isFinite(actTh) ? actTh : "trống"}) không khớp điểm đã ghi (${checkpointWritePlan.practiceScore}) cho '${fullName}'.`
            );
          }
          const actQs = Array.isArray(actCpArea.checkpoint.checkpointQuestions)
            ? actCpArea.checkpoint.checkpointQuestions
            : [];
          if (actQs.length !== checkpointWritePlan.questionResults.length) {
            throw new LmsWriteStrictError(
              `[Read-after-Write] Số lượng câu hỏi Lý thuyết Checkpoint đọc lại (${actQs.length}) không khớp số câu đã ghi (${checkpointWritePlan.questionResults.length}) cho '${fullName}'.`
            );
          }
          let verifiedQSum = 0;
          for (let qIdx = 0; qIdx < checkpointWritePlan.questions.length; qIdx++) {
            const expQ = checkpointWritePlan.questions[qIdx];
            const actQ = actQs[qIdx];
            const actQId = String(actQ?.id || "").trim();
            const actQScore = Number(actQ?.score);
            if (actQId && actQId !== expQ.id) {
              throw new LmsWriteStrictError(
                `[Read-after-Write] Câu hỏi Checkpoint thứ ${qIdx + 1} đọc lại sai mã ('${actQId}' != '${expQ.id}') cho '${fullName}'.`
              );
            }
            if (typeof actQ?.result !== "boolean" || actQ.result !== expQ.result) {
              throw new LmsWriteStrictError(
                `[Read-after-Write] Câu hỏi Checkpoint thứ ${qIdx + 1} đọc lại lệch kết quả (${String(actQ?.result)} != ${String(expQ.result)}) cho '${fullName}'.`
              );
            }
            if (!Number.isFinite(actQScore) || actQScore < 0) {
              throw new LmsWriteStrictError(
                `[Read-after-Write] Câu hỏi Checkpoint thứ ${qIdx + 1} đọc lại thiếu điểm câu hợp lệ cho '${fullName}'.`
              );
            }
            if (actQ.result) verifiedQSum += actQScore;
          }
          if (Math.abs(verifiedQSum - checkpointWritePlan.checkpointScore) > 0.011) {
            throw new LmsWriteStrictError(
              `[Read-after-Write] Tổng điểm câu hỏi Lý thuyết đọc lại (${verifiedQSum.toFixed(2)}) không khớp điểm Lý thuyết (${checkpointWritePlan.checkpointScore}) cho '${fullName}'.`
            );
          }
        }

        // Verify preserved NUMBER / CHECKPOINT / competency-note CONTENT areas were not altered
        for (const pres of preservedAreasChecks) {
          const matchedAct = verifiedAreas.some((a) => {
            const actType = String(a?.type || "").toUpperCase();
            const actId = String(a?.commentAreaId || "").trim();
            if (pres.matchType === "CHECKPOINT" && isCheckpointAreaPayloadIncomplete(a)) {
              return false;
            }
            if (pres.commentAreaId) {
              return (
                (actType === pres.matchType || (pres.matchType === "CHECKPOINT" && Boolean(a?.checkpoint))) &&
                actId === pres.commentAreaId &&
                buildPreservedAreaFingerprint(a) === pres.fingerprint
              );
            }
            return (
              (actType === pres.matchType || (pres.matchType === "CHECKPOINT" && Boolean(a?.checkpoint))) &&
              buildPreservedAreaFingerprint(a) === pres.fingerprint
            );
          });
          if (!matchedAct) {
            throw new LmsWriteStrictError(
              `[Read-after-Write] Dữ liệu gốc (${pres.matchType} '${pres.commentAreaId}') bị sai lệch ngoài ý muốn cho '${fullName}'.`
            );
          }
        }
      }

      // Final CAS check before marking VERIFIED
      const postCasRec = getLatestFeedback(record.studentId);
      const postCasCp = parseCheckpointDataJson(postCasRec?.checkpointDataJson);
      const postCasDrift = Boolean(
        postCasRec &&
          (postCasRec.contentHash !== approvedHash ||
            (postCasRec.finalText || "") !== approvedText ||
            postCasRec.status === "DRAFT" ||
            (postCasCp?.approvedSnapshotHash &&
              !doesCpSnapshotHashMatchWrite(
                postCasRec.checkpointDataJson,
                postCasCp.approvedSnapshotHash,
                cpHashClassHint
              )))
      );
      if (postCasDrift) {
        if (postCasRec && postCasRec.status !== "DRAFT") {
          sessionFeedbackRepo.updateStatus(
            classId,
            sessionId,
            record.studentId,
            "DRAFT",
            null,
            "Nhận xét hoặc điểm [ĐNL] bị chỉnh sửa trong lúc đang lưu API.",
            approvedHash
          );
        }
        throw new LmsWriteStrictError(
          `[Integrity Guard] Nhận xét hoặc điểm [ĐNL] của '${fullName}' bị sửa thành bản nháp mới trong lúc đang lưu.`
        );
      }

      const verifiedAt = new Date().toISOString();
      sessionFeedbackRepo.markVerified(
        classId,
        sessionId,
        record.studentId,
        approvedHash
      );
      if (
        isCheckpointStudent &&
        desiredCpData?.competencyScores &&
        typeof (sessionFeedbackRepo as any).markCheckpointLmsCompetencyVerified === "function"
      ) {
        const canonicalScores = parseCompetencyScoresForClassPure(
          desiredCpData.competencyScores,
          cpHashClassHint
        );
        const verifiedSlotLtReadOnly =
          observedLiveLtForVerify !== null &&
          desiredCpData?.userEditedTheory !== true &&
          typeof desiredCpData?.theoryScore === "number" &&
          Math.abs(observedLiveLtForVerify - desiredCpData.theoryScore) > 0.011 &&
          isCheckpointScoreEquivalentToLiveLms(observedLiveLtForVerify, desiredCpData.theoryScore, {
            allowLegacy1dpRounding: true,
          })
            ? desiredCpData.theoryScore
            : observedLiveLtForVerify;
        const verifiedSlotThReadOnly =
          observedLiveThForVerify !== null &&
          desiredCpData?.userEditedPractice !== true &&
          typeof desiredCpData?.practiceScore === "number" &&
          Math.abs(observedLiveThForVerify - desiredCpData.practiceScore) > 0.011 &&
          isCheckpointScoreEquivalentToLiveLms(
            observedLiveThForVerify,
            desiredCpData.practiceScore,
            { allowLegacy1dpRounding: true }
          )
            ? desiredCpData.practiceScore
            : observedLiveThForVerify;
        const verifiedTestScoresPayload = checkpointWritePlan
          ? {
              slotTheoryScore: checkpointWritePlan.checkpointScore,
              slotPracticeScore: checkpointWritePlan.practiceScore,
              lmsTheoryQuestionResults: checkpointWritePlan.questionResults,
            }
          : verifiedSlotLtReadOnly !== null ||
              verifiedSlotThReadOnly !== null ||
              observedLiveQuestionsForVerify !== null
            ? {
                ...(verifiedSlotLtReadOnly !== null
                  ? { slotTheoryScore: verifiedSlotLtReadOnly }
                  : {}),
                ...(verifiedSlotThReadOnly !== null
                  ? { slotPracticeScore: verifiedSlotThReadOnly }
                  : {}),
                ...(observedLiveQuestionsForVerify !== null
                  ? { lmsTheoryQuestionResults: observedLiveQuestionsForVerify }
                  : {}),
              }
            : null;
        if (verifiedTestScoresPayload) {
          (sessionFeedbackRepo as any).markCheckpointLmsCompetencyVerified(
            classId,
            sessionId,
            record.studentId,
            canonicalScores,
            verifiedAt,
            approvedHash,
            verifiedTestScoresPayload
          );
        } else {
          (sessionFeedbackRepo as any).markCheckpointLmsCompetencyVerified(
            classId,
            sessionId,
            record.studentId,
            canonicalScores,
            verifiedAt,
            approvedHash
          );
        }
      }

      jobLogRepo.add({
        jobId,
        jobType: "SAVE_COMMENTS",
        classId,
        sessionId,
        studentId: record.studentId,
        level: "SUCCESS",
        message: `[LMS API Write] Đã lưu & đối chiếu VERIFIED nhận xét Buổi #${sessionNumber} cho '${fullName}'.`,
      });

      results.push({
        studentId: record.studentId,
        fullName,
        success: true,
        verified: true,
      });
    } catch (itemErr: any) {
      const rawErrMsg = itemErr instanceof Error ? itemErr.message : String(itemErr);
      const latestOnErr = getLatestFeedback(record.studentId);
      const wasEditedDuringSave =
        latestOnErr &&
        (latestOnErr.contentHash !== approvedHash ||
          (latestOnErr.finalText || "") !== approvedText ||
          latestOnErr.status === "DRAFT");

      if (!anyStudentMutated && !studentMutated && isRecoverableLmsApiWriteError(itemErr)) {
        if (!wasEditedDuringSave && prevStatusBeforeSaving !== "SAVING") {
          sessionFeedbackRepo.updateStatus(
            classId,
            sessionId,
            record.studentId,
            prevStatusBeforeSaving,
            preSaveRecord.verifiedAt ?? null,
            preSaveRecord.errorMessage ?? null,
            approvedHash
          );
        }
        throw itemErr;
      }

      const itemErrorCode =
        itemErr && typeof itemErr === "object" && typeof itemErr.errorCode === "string"
          ? itemErr.errorCode
          : undefined;
      const itemConflict: CheckpointScoreConflictDetail | undefined =
        itemErr && typeof itemErr === "object" && itemErr.checkpointScoreConflict
          ? itemErr.checkpointScoreConflict
          : undefined;
      const isOverwriteConfirmRequired =
        itemErrorCode === "CHECKPOINT_SCORE_OVERWRITE_CONFIRM_REQUIRED";
      const isMissingComp = rawErrMsg.startsWith("CHECKPOINT_COMPETENCY_REQUIRED:");
      const isDriftErr = !isOverwriteConfirmRequired && /\[Integrity Guard\]/i.test(rawErrMsg);
      const cleanErrMsg = rawErrMsg.replace(/^CHECKPOINT_COMPETENCY_REQUIRED:\s*/i, "");

      if (!wasEditedDuringSave) {
        if (isOverwriteConfirmRequired) {
          sessionFeedbackRepo.updateStatus(
            classId,
            sessionId,
            record.studentId,
            prevStatusBeforeSaving === "SAVING" ? "APPROVED" : prevStatusBeforeSaving,
            preSaveRecord.verifiedAt ?? null,
            preSaveRecord.errorMessage ?? null,
            approvedHash
          );
        } else {
          sessionFeedbackRepo.updateStatus(
            classId,
            sessionId,
            record.studentId,
            isDriftErr ? "DRAFT" : isMissingComp ? "APPROVED" : "FAILED",
            null,
            cleanErrMsg,
            approvedHash
          );
        }
      }

      jobLogRepo.add({
        jobId,
        jobType: "SAVE_COMMENTS",
        classId,
        sessionId,
        studentId: record.studentId,
        level: isOverwriteConfirmRequired ? "WARN" : "ERROR",
        message: `[LMS API Write] ${isOverwriteConfirmRequired ? "Chờ xác nhận ghi đè điểm Checkpoint" : "Lỗi lưu nhận xét"} của '${fullName}': ${cleanErrMsg}`,
      });

      results.push({
        studentId: record.studentId,
        fullName,
        success: false,
        verified: false,
        error: cleanErrMsg,
        ...(itemErrorCode ? { errorCode: itemErrorCode } : {}),
        ...(itemConflict ? { checkpointScoreConflict: itemConflict } : {}),
      });
    }
  }

  // [J10 v3.9.37] Mandatory Read-after-Write verification for Slot Summary / Homework metadata.
  // Never silently swallow dropped meta writes, and NEVER roll back already-verified student comments.
  if ((metaSummaryRequested || metaHomeworkRequested) && !metaFailed) {
    try {
      if (!refreshedClassDocAfterMeta) {
        classDoc = await fetchClassWriteContext({
          classId,
          lmsClassId,
          graphqlEndpoint: options.graphqlEndpoint,
          authTokenOverride: options.authTokenOverride,
        });
      }
      const verifiedMetaSlot = findSlotBySessionNumber(classDoc, sessionNumber);
      const verifiedMetaSlotId = String(verifiedMetaSlot?._id || "").trim();
      const slotIdOk = Boolean(verifiedMetaSlotId) && verifiedMetaSlotId === expectedSlotId;

      if (metaSummaryRequested) {
        const liveSummaryPlain = normalizePlainTextForEval(
          String(verifiedMetaSlot?.summary || "")
        );
        metaSummaryVerified = slotIdOk && liveSummaryPlain === metaSummaryExpectedPlain;
      }
      if (metaHomeworkRequested) {
        const liveHomeworkPlain = normalizePlainTextForEval(
          String(verifiedMetaSlot?.homework || "")
        );
        metaHomeworkVerified = slotIdOk && liveHomeworkPlain === metaHomeworkExpectedPlain;
      }

      const metaMismatches: string[] = [];
      if (!slotIdOk) {
        metaMismatches.push(
          `mã buổi đọc lại ('${verifiedMetaSlotId || "(trống)"}') khác mã đã gửi ('${expectedSlotId}')`
        );
      }
      if (metaSummaryRequested && metaSummaryVerified === false) {
        metaMismatches.push("Nội dung buổi học (Summary) trên LMS chưa lưu khớp bản đã gửi");
      }
      if (metaHomeworkRequested && metaHomeworkVerified === false) {
        metaMismatches.push("Bài tập về nhà (Homework) trên LMS chưa lưu khớp bản đã gửi");
      }

      if (metaMismatches.length > 0) {
        metaFailed = true;
        metaError = `[Read-after-Write] Cập nhật thông tin Buổi #${sessionNumber} thất bại: ${metaMismatches.join("; ")}.`;
        jobLogRepo.add({
          jobId,
          jobType: "SAVE_COMMENTS",
          classId,
          sessionId,
          level: "ERROR",
          message: `[LMS API Write] ${metaError}`,
        });
      }
    } catch (metaVerifyErr) {
      metaFailed = true;
      if (metaSummaryRequested) metaSummaryVerified = false;
      if (metaHomeworkRequested) metaHomeworkVerified = false;
      metaError = `[Read-after-Write] Không thể đọc lại để xác minh Nội dung buổi học / BTVN Buổi #${sessionNumber}: ${
        metaVerifyErr instanceof Error ? metaVerifyErr.message : String(metaVerifyErr)
      }`;
      jobLogRepo.add({
        jobId,
        jobType: "SAVE_COMMENTS",
        classId,
        sessionId,
        level: "ERROR",
        message: `[LMS API Write] ${metaError}`,
      });
    }
  }

  const savedCount = results.filter((r) => r.success).length;
  const verifiedCount = results.filter((r) => r.verified).length;
  const failedCount = results.filter((r) => !r.success).length;
  const checkpointScoreConflicts = results
    .map((r) => r.checkpointScoreConflict)
    .filter((c): c is CheckpointScoreConflictDetail => Boolean(c));

  if (
    isCheckpointSession &&
    verifiedCount > 0 &&
    typeof syncVerifiedCheckpointToReportCardSnapshot === "function"
  ) {
    try {
      syncVerifiedCheckpointToReportCardSnapshot(classId);
    } catch {}
  }

  return {
    classCode,
    sessionId,
    totalCandidates: targetRecords.length,
    savedCount,
    verifiedCount,
    failedCount,
    skippedVerifiedCount,
    ...(checkpointScoreConflicts.length > 0 ? { checkpointScoreConflicts } : {}),
    ...(metaSummaryRequested || metaHomeworkRequested || metaFailed
      ? {
          metaFailed,
          ...(metaSummaryVerified !== undefined ? { metaSummaryVerified } : {}),
          ...(metaHomeworkVerified !== undefined ? { metaHomeworkVerified } : {}),
          ...(metaError ? { metaError } : {}),
        }
      : {}),
    results,
  };
}
