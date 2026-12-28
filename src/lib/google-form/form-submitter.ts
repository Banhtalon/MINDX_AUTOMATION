import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  chromium,
  type Browser,
  type BrowserContext,
  type Locator,
  type Page,
  type Route,
} from "playwright";
import { config } from "../config";
import {
  computeGoogleFormBatchStatusFromRows,
  googleFormRepo,
  toGoogleFormBatchDto,
  toGoogleFormMappingDto,
  toGoogleFormProfileDto,
  toGoogleFormSubmissionDto,
  type GoogleFormBatchRecord,
  type GoogleFormMappingRecord,
  type GoogleFormProfileRecord,
  type GoogleFormSubmissionRecord,
} from "../db/sqlite";
import {
  checkOutboundDispatchGuard,
  readDbOutboundWatermarksReadOnly,
  readOutboundDispatchGuard,
  reconcileAndUnlockOutboundDispatch,
  recordOutboundDispatchWatermark,
  resolveActiveDataDir,
  type OutboundDispatchCheckStatus,
} from "../db/sqlite-backup";
import {
  getQueueStopEpoch,
  isQueueEmergencyStopped,
  taskQueue,
} from "../queue/task-queue";
import { assertPathAllowed } from "../security/path-allowlist";
import { sanitizeErrorMessage } from "../security/secret-redactor";
import {
  computeApprovedBatchSnapshotHash,
  computeRequestPayloadHash,
  hashRequestIdempotencyKey,
  parseAndValidateGoogleFormUrl,
  validatePeriodKey,
} from "./idempotency";
import {
  detectGoogleFormRosterConflicts,
  normalizeGoogleFormObligationResolutions,
  type GoogleFormRosterConflict,
} from "./lms-roster-fetcher";
import { readZaloLocks, zaloLockKey } from "./zalo-locks";
import {
  MAX_GOOGLE_FORM_STUDENTS_PER_BATCH,
  type GoogleFormBatchDto,
  type GoogleFormBatchStatus,
  type GoogleFormExecutionMode,
  type GoogleFormFieldType,
  type GoogleFormMappingDto,
  type GoogleFormMappingInput,
  type GoogleFormObligationResolution,
  type GoogleFormProfileDto,
  type GoogleFormRosterStudent,
  type GoogleFormSubmissionDto,
  isGoogleFormExecutionMode,
} from "./types";

export const DEFAULT_GOOGLE_FORM_CAMPUS_MAP: Record<string, string> = {
  VT: "Vũng Tàu - 205A Lê Hồng Phong",
  HN: "HN - 71 Nguyễn Chí Thanh",
  HCM: "HCM - Phan Văn Trị",
  DN: "Đà Nẵng",
  HP: "Hải Phòng",
  CT: "Cần Thơ",
  BD: "Bình Dương",
  NA: "Nghệ An",
  BN: "Bắc Ninh",
  QN: "Quảng Ninh",
  PT: "Phú Thọ",
  VP: "Vĩnh Phúc",
  TN: "Thái Nguyên",
  TH: "Thanh Hóa",
  HY: "Hưng Yên",
};

const QUESTION_ALIASES: Record<string, string[]> = {
  "Mã cơ sở của em là?": ["Cơ sở trường MindX mà em đang học"],
  "Cơ sở trường MindX mà em đang học": ["Mã cơ sở của em là?"],
};

export const GOOGLE_FORM_SCREENSHOT_UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.png$/i;

export const PNG_MAGIC_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const MAX_SCREENSHOT_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_SCREENSHOT_FILES = 500;
const MAX_PAGE_TRANSITIONS = 5;
const RADIO_CHECK_TIMEOUT_MS = 2000;
const RADIO_CHECK_POLL_MS = 100;
const RADIO_MAX_CLICK_ATTEMPTS = 2;
const DROPDOWN_MAX_RETRIES = 3;
const DROPDOWN_OPTION_TIMEOUT_MS = 4000;
const DEFAULT_CONFIRMATION_TIMEOUT_MS = 12000;
const GOOGLE_FORM_BATCH_LEASE_MS = 90_000;
const GOOGLE_FORM_BATCH_HEARTBEAT_MS = 20_000;

const globalForGoogleFormActive = globalThis as unknown as {
  __mindxActiveGoogleFormSubmissionUuids?: Set<string>;
  __mindxActiveGoogleFormBatchIds?: Set<string>;
};

function getActiveGoogleFormSubmissionUuidSet(): Set<string> {
  if (!globalForGoogleFormActive.__mindxActiveGoogleFormSubmissionUuids) {
    globalForGoogleFormActive.__mindxActiveGoogleFormSubmissionUuids = new Set<string>();
  }
  return globalForGoogleFormActive.__mindxActiveGoogleFormSubmissionUuids;
}

function getActiveGoogleFormBatchIdSet(): Set<string> {
  if (!globalForGoogleFormActive.__mindxActiveGoogleFormBatchIds) {
    globalForGoogleFormActive.__mindxActiveGoogleFormBatchIds = new Set<string>();
  }
  return globalForGoogleFormActive.__mindxActiveGoogleFormBatchIds;
}

function markGoogleFormSubmissionActiveInProcess(submissionUuid: string, active: boolean): void {
  const cleanUuid = String(submissionUuid || "").trim();
  if (!cleanUuid) return;
  const set = getActiveGoogleFormSubmissionUuidSet();
  if (active) set.add(cleanUuid);
  else set.delete(cleanUuid);
}

function markGoogleFormBatchActiveInProcess(batchId: string, active: boolean): void {
  const cleanBatchId = String(batchId || "").trim();
  if (!cleanBatchId) return;
  const set = getActiveGoogleFormBatchIdSet();
  if (active) set.add(cleanBatchId);
  else set.delete(cleanBatchId);
}

function getActiveGoogleFormExecutionState(): {
  hasRunningQueueJob: boolean;
  activeSubmissionUuids: string[];
  activeBatchIds: string[];
} {
  const activeSubSet = new Set<string>(getActiveGoogleFormSubmissionUuidSet());
  const activeBatchSet = new Set<string>(getActiveGoogleFormBatchIdSet());
  let hasRunningQueueJob = false;

  try {
    const qStatus = taskQueue?.getStatus?.();
    if (qStatus) {
      const inspectTask = (t?: { id?: string; jobType?: string; status?: string } | null) => {
        if (!t || t.jobType !== "GOOGLE_FORM_SUBMIT") return;
        if (t.status === "RUNNING") {
          hasRunningQueueJob = true;
        }
        if (t.status === "RUNNING" || t.status === "PENDING") {
          const idStr = String(t.id || "");
          if (idStr.startsWith("gf-batch-")) {
            const bId = idStr.slice("gf-batch-".length).trim();
            if (bId) activeBatchSet.add(bId);
          }
        }
      };
      inspectTask(qStatus.currentTask);
      if (Array.isArray(qStatus.tasks)) {
        for (const t of qStatus.tasks) {
          inspectTask(t);
        }
      }
    }
  } catch {
    // Ignore status inspection errors in mocked environments
  }

  return {
    hasRunningQueueJob,
    activeSubmissionUuids: Array.from(activeSubSet),
    activeBatchIds: Array.from(activeBatchSet),
  };
}

/**
 * Returns true if the given `submissionUuid` is actively executing in the current Node.js
 * process (either directly tracked in globalThis or owned by a running/queued `GOOGLE_FORM_SUBMIT` batch).
 */
export function isGoogleFormSubmissionActiveInProcess(submissionUuid: string): boolean {
  const cleanUuid = String(submissionUuid || "").trim();
  if (!cleanUuid) return false;
  const state = getActiveGoogleFormExecutionState();
  if (state.activeSubmissionUuids.includes(cleanUuid)) {
    return true;
  }
  const sub = googleFormRepo.getSubmissionByUuid(cleanUuid);
  if (!sub) return false;
  if (state.activeBatchIds.includes(sub.batchId)) {
    return true;
  }
  if (
    state.hasRunningQueueJob &&
    state.activeBatchIds.length === 0 &&
    state.activeSubmissionUuids.length === 0
  ) {
    return true;
  }
  return false;
}

/**
 * Recovers orphaned `SUBMITTING` rows left behind after a crash/restart by transitioning
 * them to `UNKNOWN` (preserving duplicate locks and guard watermarks). Never touches any
 * submission or batch actively executing in the current process or `SequentialTaskQueue`.
 */
export function recoverOrphanedGoogleFormSubmittingRowsIfIdle(opts?: {
  submissionUuid?: string;
  note?: string;
  nowIso?: string;
}): {
  recoveredSubmissions: GoogleFormSubmissionRecord[];
  cancelledPendingCount: number;
  updatedBatchIds: string[];
} {
  const state = getActiveGoogleFormExecutionState();
  if (
    state.hasRunningQueueJob &&
    state.activeBatchIds.length === 0 &&
    state.activeSubmissionUuids.length === 0
  ) {
    return { recoveredSubmissions: [], cancelledPendingCount: 0, updatedBatchIds: [] };
  }

  const res = googleFormRepo.recoverOrphanedSubmittingSubmissions({
    excludeSubmissionUuids: state.activeSubmissionUuids,
    excludeBatchIds: state.activeBatchIds,
    submissionUuid: opts?.submissionUuid,
    note: opts?.note,
    nowIso: opts?.nowIso,
  });

  if (
    res.recoveredSubmissions.length > 0 ||
    res.cancelledPendingCount > 0 ||
    res.updatedBatchIds.length > 0
  ) {
    taskQueue.log({
      jobId: "gf-recovery",
      jobType: "GOOGLE_FORM_SUBMIT",
      level: "WARN",
      message: `Khôi phục phiên Google Form mồ côi: ${res.recoveredSubmissions.length} dòng SUBMITTING -> UNKNOWN, hủy ${res.cancelledPendingCount} dòng PENDING (lô: ${res.updatedBatchIds.join(", ") || "n/a"}).`,
    });
  }

  return res;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function isValidPngBuffer(buf: Buffer): boolean {
  if (!Buffer.isBuffer(buf) || buf.length < PNG_MAGIC_BYTES.length) return false;
  return buf.subarray(0, PNG_MAGIC_BYTES.length).equals(PNG_MAGIC_BYTES);
}

export function resolveGoogleFormScreenshotsDir(dataDirOverride?: string): string {
  const dataDir = resolveActiveDataDir(
    dataDirOverride ? { dataDir: dataDirOverride } : undefined
  );
  return path.join(dataDir, "screenshots", "google-form");
}

export function validateGoogleFormScreenshotPath(
  filePath: string,
  dataDirOverride?: string
): { ok: true; resolvedPath: string } | { ok: false; httpStatus: number; error: string } {
  if (typeof filePath !== "string" || !filePath.trim()) {
    return { ok: false, httpStatus: 404, error: "Bản ghi chưa có ảnh bằng chứng." };
  }
  const raw = filePath.trim();
  if (raw.includes("\0") || raw.includes("..")) {
    return {
      ok: false,
      httpStatus: 403,
      error: "[Security Exception] Đường dẫn ảnh bằng chứng chứa ký tự không hợp lệ.",
    };
  }

  const baseName = path.basename(raw);
  if (!GOOGLE_FORM_SCREENSHOT_UUID_REGEX.test(baseName)) {
    return {
      ok: false,
      httpStatus: 403,
      error: "[Security Exception] Tên tệp ảnh bằng chứng phải đúng chuẩn UUID .png.",
    };
  }

  let allowedResolved: string;
  try {
    allowedResolved = assertPathAllowed(raw);
  } catch {
    return {
      ok: false,
      httpStatus: 403,
      error: "[Security Exception] Đường dẫn ảnh bằng chứng nằm ngoài Path Allowlist.",
    };
  }

  const screenshotsDir = resolveGoogleFormScreenshotsDir(dataDirOverride);
  let realDir: string;
  try {
    realDir = fs.realpathSync(screenshotsDir);
  } catch {
    return { ok: false, httpStatus: 404, error: "Thư mục ảnh bằng chứng chưa tồn tại." };
  }

  let lstat: fs.Stats;
  try {
    lstat = fs.lstatSync(allowedResolved);
  } catch (err: any) {
    if (err?.code === "ENOENT") {
      return { ok: false, httpStatus: 404, error: "Không tìm thấy tệp ảnh bằng chứng." };
    }
    return { ok: false, httpStatus: 403, error: "Không thể xác thực tệp ảnh bằng chứng." };
  }

  if (lstat.isSymbolicLink() || !lstat.isFile()) {
    return {
      ok: false,
      httpStatus: 403,
      error: "[Security Exception] Từ chối symlink hoặc đối tượng không phải tệp PNG hợp lệ.",
    };
  }

  const realFile = fs.realpathSync(allowedResolved);
  const sep = process.platform === "win32" ? "\\" : "/";
  const normDir = (process.platform === "win32" ? realDir.toLowerCase() : realDir).replace(
    /[\\/]+$/,
    ""
  );
  const normFile = process.platform === "win32" ? realFile.toLowerCase() : realFile;

  if (!normFile.startsWith(normDir + sep) || path.dirname(normFile) !== normDir) {
    return {
      ok: false,
      httpStatus: 403,
      error: "[Security Exception] Tệp ảnh bằng chứng nằm ngoài thư mục screenshots/google-form.",
    };
  }

  return { ok: true, resolvedPath: realFile };
}

function pruneOldGoogleFormScreenshots(
  screenshotsDir: string,
  protectedFileName: string,
  nowMs = Date.now()
): number {
  let deleted = 0;
  try {
    if (!fs.existsSync(screenshotsDir)) return 0;
    const entries = fs.readdirSync(screenshotsDir);
    const pngFiles: Array<{ name: string; fullPath: string; mtimeMs: number }> = [];

    for (const name of entries) {
      if (!GOOGLE_FORM_SCREENSHOT_UUID_REGEX.test(name)) continue;
      const fullPath = path.join(screenshotsDir, name);
      try {
        const lstat = fs.lstatSync(fullPath);
        if (lstat.isSymbolicLink() || !lstat.isFile()) continue;
        pngFiles.push({ name, fullPath, mtimeMs: lstat.mtimeMs });
      } catch {
        // ignore race
      }
    }

    const kept: Array<{ name: string; fullPath: string; mtimeMs: number }> = [];
    for (const f of pngFiles) {
      if (f.name !== protectedFileName && nowMs - f.mtimeMs > MAX_SCREENSHOT_AGE_MS) {
        try {
          fs.unlinkSync(f.fullPath);
          deleted += 1;
        } catch {
          // ignore
        }
      } else {
        kept.push(f);
      }
    }

    if (kept.length > MAX_SCREENSHOT_FILES) {
      kept.sort((a, b) => a.mtimeMs - b.mtimeMs);
      let excess = kept.length - MAX_SCREENSHOT_FILES;
      for (const f of kept) {
        if (excess <= 0) break;
        if (f.name === protectedFileName) continue;
        try {
          fs.unlinkSync(f.fullPath);
          deleted += 1;
          excess -= 1;
        } catch {
          // ignore
        }
      }
    }
  } catch {
    // Non-fatal: pruning failure must never affect submissions
  }
  return deleted;
}

async function stitchScreenshotsVertically(
  context: BrowserContext,
  buffers: Buffer[]
): Promise<Buffer | null> {
  const validBuffers = buffers.filter((b) => isValidPngBuffer(b));
  if (validBuffers.length === 0) return null;
  if (validBuffers.length === 1) return validBuffers[0];

  let helperPage: Page | null = null;
  try {
    // Use clean about:blank page so target site CSP never blocks data:image/png canvas rendering
    helperPage = await context.newPage();
    await helperPage.setContent("<!doctype html><html><body></body></html>");
    const dataUrls = validBuffers.map((b) => `data:image/png;base64,${b.toString("base64")}`);
    const stitchedBase64 = await helperPage.evaluate(async (urls: string[]) => {
      const loadImage = (src: string) =>
        new Promise<HTMLImageElement>((resolve, reject) => {
          const img = new Image();
          img.onload = () => resolve(img);
          img.onerror = () => reject(new Error("Image load failed"));
          img.src = src;
        });
      const imgs: HTMLImageElement[] = [];
      for (const u of urls) {
        imgs.push(await loadImage(u));
      }
      const totalWidth = Math.max(...imgs.map((i) => i.naturalWidth || i.width || 1));
      const totalHeight = imgs.reduce((sum, i) => sum + (i.naturalHeight || i.height || 1), 0);
      const canvas = document.createElement("canvas");
      canvas.width = totalWidth;
      canvas.height = totalHeight;
      const ctx = canvas.getContext("2d");
      if (!ctx) return null;
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, totalWidth, totalHeight);
      let y = 0;
      for (const img of imgs) {
        ctx.drawImage(img, 0, y);
        y += img.naturalHeight || img.height || 0;
      }
      const outUrl = canvas.toDataURL("image/png");
      const commaIdx = outUrl.indexOf(",");
      return commaIdx >= 0 ? outUrl.slice(commaIdx + 1) : null;
    }, dataUrls);

    if (typeof stitchedBase64 === "string" && stitchedBase64.length > 0) {
      const outBuf = Buffer.from(stitchedBase64, "base64");
      if (isValidPngBuffer(outBuf)) {
        return outBuf;
      }
    }
  } catch {
    // Fall back to last valid PNG buffer
  } finally {
    if (helperPage) {
      await helperPage.close().catch(() => {});
    }
  }

  return validBuffers[validBuffers.length - 1];
}

async function saveEvidenceScreenshotSafe(params: {
  context: BrowserContext;
  buffers: Buffer[];
  dataDirOverride?: string;
  injectFailureForTest?: boolean;
}): Promise<string | null> {
  try {
    if (params.injectFailureForTest) {
      throw new Error("Simulated screenshot storage error (test injection)");
    }
    const pngBuffer = await stitchScreenshotsVertically(params.context, params.buffers);
    if (!pngBuffer || !isValidPngBuffer(pngBuffer)) {
      return null;
    }

    const screenshotsDir = resolveGoogleFormScreenshotsDir(params.dataDirOverride);
    const allowedDir = assertPathAllowed(screenshotsDir);
    if (!fs.existsSync(allowedDir)) {
      fs.mkdirSync(allowedDir, { recursive: true });
    }

    const fileName = `${crypto.randomUUID()}.png`;
    const filePath = assertPathAllowed(path.join(allowedDir, fileName));
    fs.writeFileSync(filePath, pngBuffer);
    pruneOldGoogleFormScreenshots(allowedDir, fileName);
    return filePath;
  } catch {
    // Screenshot or stitch errors MUST NEVER alter an already-confirmed submission status!
    return null;
  }
}

// ============================================================================
// CAMPUS & ANSWER RESOLUTION
// ============================================================================

export function resolveCampusValue(
  classCode: string,
  campusAutoMap: Record<string, string>,
  explicitValue?: string
): string {
  const mergedMap: Record<string, string> = {
    ...DEFAULT_GOOGLE_FORM_CAMPUS_MAP,
  };
  for (const [k, v] of Object.entries(campusAutoMap || {})) {
    const cleanKey = String(k || "").trim().toUpperCase();
    const cleanVal = String(v || "").trim();
    if (cleanKey && cleanVal) {
      mergedMap[cleanKey] = cleanVal;
    }
  }

  const trimmedExplicit = String(explicitValue || "").trim();
  if (trimmedExplicit && trimmedExplicit.toLowerCase() !== "auto") {
    const mapped = mergedMap[trimmedExplicit.toUpperCase()];
    return mapped ?? trimmedExplicit;
  }

  const prefix = String(classCode || "")
    .trim()
    .toUpperCase()
    .split("-")[0]
    ?.trim();
  if (!prefix) return "";
  return mergedMap[prefix] ?? prefix;
}

export interface PlannedFormField {
  question: string;
  fieldType: GoogleFormFieldType;
  value: string;
  isStudentNameField?: boolean;
}

export function buildPlannedFieldsForStudent(params: {
  profile: GoogleFormProfileDto;
  mappings: GoogleFormMappingDto[];
  student: GoogleFormRosterStudent;
}): {
  fields: PlannedFormField[];
  answers: Record<string, string>;
  campusValue: string;
} {
  const { profile, mappings, student } = params;
  const campusValue = resolveCampusValue(
    student.actualClassCode,
    profile.campusAutoMap,
    student.campusValue
  );

  const fields: PlannedFormField[] = [
    {
      question: profile.studentNameQuestion,
      fieldType: "text",
      value: student.studentName,
      isStudentNameField: true,
    },
    {
      question: profile.classCodeQuestion,
      fieldType: "text",
      value: student.actualClassCode,
    },
  ];

  const answers: Record<string, string> = {};
  const sortedMappings = [...mappings].sort((a, b) =>
    a.sortOrder !== b.sortOrder ? a.sortOrder - b.sortOrder : a.id - b.id
  );

  for (const m of sortedMappings) {
    const customOverride = student.customAnswers?.[m.question];
    const rawVal =
      typeof customOverride === "string" && customOverride.trim()
        ? customOverride.trim()
        : m.value.trim();

    let resolvedVal = rawVal;
    if (m.fieldType === "select" || rawVal.toLowerCase() === "auto") {
      resolvedVal = resolveCampusValue(student.actualClassCode, profile.campusAutoMap, rawVal);
    }

    fields.push({
      question: m.question,
      fieldType: m.fieldType,
      value: resolvedVal,
    });
    answers[m.question] = resolvedVal;
  }

  return { fields, answers, campusValue };
}

function loadProfileAndMappings(profileId?: number): {
  profileRecord: GoogleFormProfileRecord;
  profile: GoogleFormProfileDto;
  mappingRecords: GoogleFormMappingRecord[];
  mappings: GoogleFormMappingDto[];
} | null {
  const profileRecord =
    typeof profileId === "number" && Number.isInteger(profileId) && profileId >= 1
      ? googleFormRepo.getProfileById(profileId)
      : googleFormRepo.getActiveProfile();

  if (!profileRecord) return null;
  const profile = toGoogleFormProfileDto(profileRecord);
  const mappingRecords = googleFormRepo.listMappings(profile.id, profile.configVersion);
  const mappings = mappingRecords.map(toGoogleFormMappingDto);
  return { profileRecord, profile, mappingRecords, mappings };
}

// ============================================================================
// SIMULATION (0 NETWORK, 0 BROWSER LAUNCHES)
// ============================================================================

export interface SimulateGoogleFormBatchParams {
  profileId?: number;
  executionMode?: GoogleFormExecutionMode;
  periodKey: string;
  students: Array<Partial<GoogleFormRosterStudent>>;
  obligationResolutions?: GoogleFormObligationResolution[];
  allowLocalTestOrigin?: boolean;
  dataDirOverride?: string;
}

export interface GoogleFormPreviewRow {
  index: number;
  lmsStudentId: string;
  studentName: string;
  actualClassId: string;
  actualClassCode: string;
  obligationClassId: string;
  campusValue: string;
  answers: Record<string, string>;
  blocked: boolean;
  conflictKinds: string[];
  message?: string;
}

export type SimulateGoogleFormBatchResult =
  | {
      ok: true;
      executionMode: GoogleFormExecutionMode;
      profile: GoogleFormProfileDto;
      periodKey: string;
      canApprove: boolean;
      approvedSnapshotHash: string | null;
      conflicts: GoogleFormRosterConflict[];
      previewRows: GoogleFormPreviewRow[];
      outboundGuardAllowed: boolean;
      outboundGuardStatus: OutboundDispatchCheckStatus;
      outboundGuardReason: string;
      urlError?: string;
    }
  | {
      ok: false;
      httpStatus: number;
      code: string;
      error: string;
    };

/**
 * Pure local simulation & approval snapshot preparation — performs ZERO network calls
 * and ZERO browser launches.
 */
export function simulateGoogleFormBatch(
  params: SimulateGoogleFormBatchParams
): SimulateGoogleFormBatchResult {
  recoverOrphanedGoogleFormSubmittingRowsIfIdle();
  const executionMode: GoogleFormExecutionMode = params.executionMode ?? "local_simulation";
  if (!isGoogleFormExecutionMode(executionMode)) {
    return {
      ok: false,
      httpStatus: 400,
      code: "INVALID_EXECUTION_MODE",
      error: `Chế độ thực thi không hợp lệ: '${String(executionMode)}'.`,
    };
  }

  const pkCheck = validatePeriodKey(params.periodKey);
  if (!pkCheck.ok) {
    return {
      ok: false,
      httpStatus: 400,
      code: "INVALID_PERIOD_KEY",
      error: pkCheck.error,
    };
  }

  if (!Array.isArray(params.students) || params.students.length === 0) {
    return {
      ok: false,
      httpStatus: 400,
      code: "EMPTY_ROSTER",
      error: "Danh sách học viên không được để trống.",
    };
  }
  if (params.students.length > MAX_GOOGLE_FORM_STUDENTS_PER_BATCH) {
    return {
      ok: false,
      httpStatus: 400,
      code: "BATCH_LIMIT_EXCEEDED",
      error: `Vượt quá giới hạn tối đa ${MAX_GOOGLE_FORM_STUDENTS_PER_BATCH} học viên mỗi lô (nhận ${params.students.length}).`,
    };
  }

  const loaded = loadProfileAndMappings(params.profileId);
  if (!loaded) {
    return {
      ok: false,
      httpStatus: 404,
      code: "PROFILE_NOT_FOUND",
      error: "Không tìm thấy cấu hình biểu mẫu Google Form.",
    };
  }

  const normRes = normalizeGoogleFormObligationResolutions(params.obligationResolutions);
  if (!normRes.ok) {
    return {
      ok: false,
      httpStatus: 400,
      code: "INVALID_OBLIGATION_RESOLUTIONS",
      error: normRes.error,
    };
  }

  const { profile, mappings } = loaded;
  let effectiveFormId = profile.formId;
  let effectiveFormUrl = profile.formUrl;
  let urlError: string | undefined;

  if (executionMode !== "local_simulation") {
    const urlCheck = parseAndValidateGoogleFormUrl(profile.formUrl, {
      allowLocalTestOrigin: params.allowLocalTestOrigin,
    });
    if (!urlCheck.ok) {
      urlError = urlCheck.error;
    } else if (profile.formId && urlCheck.formId !== profile.formId) {
      urlError = "formId trong cấu hình không khớp với URL Google Form đã lưu.";
    } else {
      effectiveFormId = urlCheck.formId;
      effectiveFormUrl = urlCheck.canonicalUrl;
    }
  } else {
    if (profile.formUrl) {
      const urlCheck = parseAndValidateGoogleFormUrl(profile.formUrl, {
        allowLocalTestOrigin: params.allowLocalTestOrigin,
      });
      if (urlCheck.ok) {
        effectiveFormId = urlCheck.formId;
        effectiveFormUrl = urlCheck.canonicalUrl;
      }
    }
    if (!effectiveFormId) {
      effectiveFormId = "LOCAL_SIMULATION";
    }
  }

  const conflictResult = detectGoogleFormRosterConflicts({
    students: params.students,
    formId: effectiveFormId,
    periodKey: pkCheck.periodKey,
    executionMode,
    obligationResolutions: normRes.resolutions,
    dataDirOverride: params.dataDirOverride,
  });

  if (!conflictResult.ok) {
    return {
      ok: false,
      httpStatus: conflictResult.code === "ZALO_LOCKS_UNREADABLE" ? 409 : 400,
      code: conflictResult.code || "CONFLICT_CHECK_FAILED",
      error: conflictResult.error || "Không kiểm tra được danh sách học viên.",
    };
  }

  const blockedSet = new Set<number>(conflictResult.blockedRowIndices);
  const conflictKindsByRow = new Map<number, string[]>();
  const conflictMessagesByRow = new Map<number, string[]>();
  for (const c of conflictResult.conflicts) {
    if (c.severity !== "BLOCKING" || c.resolved) continue;
    for (const idx of c.rowIndices ?? []) {
      const kinds = conflictKindsByRow.get(idx) ?? [];
      if (!kinds.includes(c.kind)) kinds.push(c.kind);
      conflictKindsByRow.set(idx, kinds);
      const msgs = conflictMessagesByRow.get(idx) ?? [];
      msgs.push(c.message);
      conflictMessagesByRow.set(idx, msgs);
    }
  }

  const previewRows: GoogleFormPreviewRow[] = conflictResult.resolvedStudents.map(
    (student, index) => {
      const planned = buildPlannedFieldsForStudent({ profile, mappings, student });
      const blocked = blockedSet.has(index);
      return {
        index,
        lmsStudentId: student.lmsStudentId,
        studentName: student.studentName,
        actualClassId: student.actualClassId,
        actualClassCode: student.actualClassCode,
        obligationClassId: student.obligationClassId,
        campusValue: planned.campusValue,
        answers: planned.answers,
        blocked,
        conflictKinds: conflictKindsByRow.get(index) ?? [],
        ...(conflictMessagesByRow.get(index)?.length
          ? { message: conflictMessagesByRow.get(index)!.join(" | ") }
          : {}),
      };
    }
  );

  const guardCheck = checkOutboundDispatchGuard(
    undefined,
    params.dataDirOverride ? { dataDir: params.dataDirOverride } : undefined
  );

  const canApprove =
    !urlError &&
    !conflictResult.hasBlockingConflicts &&
    (executionMode !== "production" || guardCheck.allowed);

  let approvedSnapshotHash: string | null = null;
  if (!urlError && !conflictResult.hasBlockingConflicts) {
    const mappingInputs: GoogleFormMappingInput[] = mappings.map((m) => ({
      question: m.question,
      fieldType: m.fieldType,
      value: m.value,
      sortOrder: m.sortOrder,
    }));
    approvedSnapshotHash = computeApprovedBatchSnapshotHash({
      profileId: profile.id,
      profileKey: profile.profileKey,
      formId: effectiveFormId,
      formUrl: effectiveFormUrl,
      configVersion: profile.configVersion,
      periodKey: pkCheck.periodKey,
      executionMode,
      studentNameQuestion: profile.studentNameQuestion,
      classCodeQuestion: profile.classCodeQuestion,
      campusAutoMap: profile.campusAutoMap,
      mappings: mappingInputs,
      rows: previewRows.map((r) => ({
        actualClassId: r.actualClassId,
        actualClassCode: r.actualClassCode,
        obligationClassId: r.obligationClassId,
        lmsStudentId: r.lmsStudentId,
        studentName: r.studentName,
        campusValue: r.campusValue,
        answers: r.answers,
      })),
      obligationResolutions: normRes.resolutions,
    });
  }

  return {
    ok: true,
    executionMode,
    profile,
    periodKey: pkCheck.periodKey,
    canApprove,
    approvedSnapshotHash: canApprove ? approvedSnapshotHash : null,
    conflicts: conflictResult.conflicts,
    previewRows,
    outboundGuardAllowed: guardCheck.allowed,
    outboundGuardStatus: guardCheck.status,
    outboundGuardReason: guardCheck.reason,
    ...(urlError ? { urlError } : {}),
  };
}

// ============================================================================
// PLAYWRIGHT EPHEMERAL OPTION A FORM AUTOMATION
// ============================================================================

class FormPreSubmitBlockError extends Error {
  public readonly blockCode:
    | "LOGIN_REQUIRED"
    | "CAPTCHA_BLOCKED"
    | "UNEXPECTED_REDIRECT"
    | "FORM_STRUCTURE_ERROR"
    | "QUEUE_STOPPED";
  public readonly abortRemainingBatch: boolean;

  constructor(
    blockCode:
      | "LOGIN_REQUIRED"
      | "CAPTCHA_BLOCKED"
      | "UNEXPECTED_REDIRECT"
      | "FORM_STRUCTURE_ERROR"
      | "QUEUE_STOPPED",
    message: string,
    abortRemainingBatch?: boolean
  ) {
    super(message);
    this.name = "FormPreSubmitBlockError";
    this.blockCode = blockCode;
    this.abortRemainingBatch =
      abortRemainingBatch ?? blockCode === "FORM_STRUCTURE_ERROR";
  }
}

function normalizeQuestionHeading(text: string): string {
  return String(text || "")
    .normalize("NFC")
    .replace(/\s*\*\s*$/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

async function detectLoginWall(page: Page): Promise<boolean> {
  try {
    const currentUrl = page.url();
    if (currentUrl) {
      const parsed = new URL(currentUrl);
      const host = parsed.hostname.toLowerCase();
      const pathname = parsed.pathname;
      if (
        host === "accounts.google.com" ||
        /\/(ServiceLogin|signin|v3\/signin|InteractiveLogin|login)\b/i.test(pathname)
      ) {
        return true;
      }
    }
  } catch {
    // ignore URL parse error
  }

  try {
    const hasEmailLoginInput =
      (await page.locator('input[type="email"][name="identifier"]').count()) > 0;
    if (hasEmailLoginInput) return true;

    const hasExplicitWall = (await page.locator('[data-login-wall="true"]').count()) > 0;
    if (hasExplicitWall) return true;

    const loginPrompt = page
      .getByText(
        /(Đăng nhập để tiếp tục|Sign in to continue|You need to sign in|Bạn cần đăng nhập để|Sign in to Google)/i
      )
      .first();
    if ((await loginPrompt.count()) > 0 && (await loginPrompt.isVisible())) {
      return true;
    }
  } catch {
    // ignore transient DOM check errors
  }

  return false;
}

async function detectCaptcha(page: Page): Promise<boolean> {
  const captchaSelectors = [
    'iframe[src*="recaptcha"]',
    'iframe[src*="google.com/recaptcha"]',
    ".g-recaptcha",
    "[data-sitekey]",
    'iframe[src*="hcaptcha"]',
    ".h-captcha",
    'iframe[src*="challenges.cloudflare.com"]',
    ".cf-turnstile",
    'input[name="cf-turnstile-response"]',
    '[data-captcha-blocked="true"]',
  ];

  for (const sel of captchaSelectors) {
    try {
      if ((await page.locator(sel).count()) > 0) {
        return true;
      }
    } catch {
      // continue checking remaining selectors
    }
  }

  return false;
}

async function assertNoLoginOrCaptcha(page: Page): Promise<void> {
  if (await detectLoginWall(page)) {
    throw new FormPreSubmitBlockError(
      "LOGIN_REQUIRED",
      "[LOGIN_REQUIRED] Biểu mẫu yêu cầu đăng nhập tài khoản Google — dừng ngay lập tức theo nguyên tắc an toàn.",
      true
    );
  }
  if (await detectCaptcha(page)) {
    throw new FormPreSubmitBlockError(
      "CAPTCHA_BLOCKED",
      "[CAPTCHA_BLOCKED] Phát hiện CAPTCHA / xác minh chống bot — dừng ngay lập tức theo nguyên tắc an toàn.",
      true
    );
  }
}

function isMatchingFormResponseUrl(
  rawUrl: string,
  approvedFormId: string,
  allowLocalTestOrigin: boolean
): boolean {
  try {
    const parsed = new URL(rawUrl);
    const protocol = parsed.protocol.toLowerCase();
    const host = parsed.hostname.toLowerCase();
    const pathname = parsed.pathname;

    const isGoogleHost = protocol === "https:" && host === "docs.google.com";
    const isLocalTestHost =
      allowLocalTestOrigin && protocol === "http:" && host === "127.0.0.1";
    if (!isGoogleHost && !isLocalTestHost) return false;

    const patterns = [
      /^\/forms\/d\/e\/([A-Za-z0-9_-]+)\/formResponse\/?$/i,
      /^\/forms\/d\/([A-Za-z0-9_-]+)\/formResponse\/?$/i,
      ...(isLocalTestHost ? [/^\/forms\/([A-Za-z0-9_-]+)\/formResponse\/?$/i] : []),
    ];

    for (const regex of patterns) {
      const m = pathname.match(regex);
      if (m && m[1] === approvedFormId) {
        return true;
      }
    }
  } catch {
    return false;
  }
  return false;
}

async function findVisibleQuestionContainers(
  page: Page,
  questionLabel: string
): Promise<Locator[]> {
  const candidates = [questionLabel, ...(QUESTION_ALIASES[questionLabel] ?? [])];
  const allItems = page.locator("div[role='listitem']");
  const totalCount = await allItems.count();

  for (const label of candidates) {
    const normTarget = normalizeQuestionHeading(label);
    const exactHeadingMatches: Locator[] = [];

    for (let i = 0; i < totalCount; i++) {
      const item = allItems.nth(i);
      const visible = await item.isVisible().catch(() => false);
      if (!visible) continue;

      const headingEl = item.locator("[role='heading'], .M7eMe").first();
      if ((await headingEl.count()) > 0) {
        const headingText = await headingEl.innerText().catch(() => "");
        // A typed trailing star may precede Google's own required marker.
        // Collapse only that pair in the rendered heading, never in answer values.
        const title = headingText.replace(/\*\s*\*\s*$/, "*");
        if (normalizeQuestionHeading(title) === normTarget) {
          exactHeadingMatches.push(item);
        }
        // Heading is authoritative: NEVER fall through to loose fullText substring matching
        continue;
      }

      const labelEl = item.locator("label").first();
      if ((await labelEl.count()) > 0) {
        const labelText = await labelEl.innerText().catch(() => "");
        if (normalizeQuestionHeading(labelText) === normTarget) {
          exactHeadingMatches.push(item);
        }
        continue;
      }

      const fullText = await item.innerText().catch(() => "");
      const firstLine =
        fullText
          .split(/\r?\n/)
          .map((line) => line.trim())
          .find((line) => line.length > 0) || "";
      if (normalizeQuestionHeading(firstLine) === normTarget) {
        exactHeadingMatches.push(item);
      }
    }

    if (exactHeadingMatches.length > 0) {
      return exactHeadingMatches;
    }
  }

  return [];
}

async function waitForRadioChecked(
  radioLocator: Locator,
  startEpoch: number
): Promise<boolean> {
  const attempts = Math.ceil(RADIO_CHECK_TIMEOUT_MS / RADIO_CHECK_POLL_MS) + 1;
  for (let i = 0; i < attempts; i++) {
    if (isQueueEmergencyStopped(startEpoch)) {
      throw new FormPreSubmitBlockError(
        "QUEUE_STOPPED",
        "Đã dừng khẩn cấp bởi giáo viên trong lúc chọn đáp án.",
        true
      );
    }
    const checked = await radioLocator.getAttribute("aria-checked").catch(() => null);
    if (checked === "true") return true;
    if (i < attempts - 1) {
      await sleep(RADIO_CHECK_POLL_MS);
    }
  }
  return false;
}

async function fillSingleFormField(params: {
  page: Page;
  field: PlannedFormField;
  capturedScreenshots: Buffer[];
  startEpoch: number;
}): Promise<void> {
  const { page, field, capturedScreenshots, startEpoch } = params;

  const assertNotStopped = () => {
    if (isQueueEmergencyStopped(startEpoch)) {
      throw new FormPreSubmitBlockError(
        "QUEUE_STOPPED",
        "Đã dừng khẩn cấp bởi giáo viên trước khi hoàn tất điền biểu mẫu.",
        true
      );
    }
  };

  assertNotStopped();
  await assertNoLoginOrCaptcha(page);

  let matchedContainers = await findVisibleQuestionContainers(page, field.question);

  // Smart multi-page transition (up to 5 Next/Tiếp clicks)
  for (let pageHop = 0; pageHop < MAX_PAGE_TRANSITIONS && matchedContainers.length === 0; pageHop++) {
    assertNotStopped();
    const nextBtn = page
      .locator("div[role='button']:visible, button:visible")
      .filter({ hasText: /^\s*(Tiếp|Next)\s*$/i })
      .first();

    if ((await nextBtn.count()) === 0 || !(await nextBtn.isVisible().catch(() => false))) {
      break;
    }

    // Capture current page screenshot before transitioning to next page (non-fatal)
    try {
      const shot = await page.screenshot({ fullPage: false });
      if (isValidPngBuffer(shot)) capturedScreenshots.push(shot);
    } catch {
      // ignore screenshot error
    }

    assertNotStopped();
    await nextBtn.scrollIntoViewIfNeeded();
    await nextBtn.click();
    await sleep(300);
    assertNotStopped();
    await assertNoLoginOrCaptcha(page);

    // Wait briefly for new page questions to render
    for (let waitStep = 0; waitStep < 10; waitStep++) {
      matchedContainers = await findVisibleQuestionContainers(page, field.question);
      if (matchedContainers.length > 0) break;
      await sleep(150);
      assertNotStopped();
    }
  }

  if (matchedContainers.length === 0) {
    throw new FormPreSubmitBlockError(
      "FORM_STRUCTURE_ERROR",
      `[FORM_STRUCTURE_ERROR] Không tìm thấy câu hỏi [${field.question}] trên biểu mẫu.`
    );
  }

  if (matchedContainers.length > 1) {
    throw new FormPreSubmitBlockError(
      "FORM_STRUCTURE_ERROR",
      `[FORM_STRUCTURE_ERROR] Phát hiện ${matchedContainers.length} câu hỏi trùng lặp cho [${field.question}] — dừng an toàn để tránh điền nhầm.`
    );
  }

  const container = matchedContainers[0];
  await container.scrollIntoViewIfNeeded();

  const hasListbox = (await container.locator("div[role='listbox']").count()) > 0;
  const hasNativeSelect = (await container.locator("select").count()) > 0;

  if (field.fieldType === "select" || ((hasListbox || hasNativeSelect) && field.fieldType !== "text")) {
    if (hasListbox) {
      const listbox = container.locator("div[role='listbox']").first();
      let selected = false;

      for (let attempt = 0; attempt < DROPDOWN_MAX_RETRIES; attempt++) {
        assertNotStopped();
        await listbox.scrollIntoViewIfNeeded();
        await listbox.click();

        const exactOptions = page.getByRole("option", { name: field.value, exact: true }).filter({ visible: true });
        try {
          await exactOptions.first().waitFor({
            state: "visible",
            timeout: DROPDOWN_OPTION_TIMEOUT_MS,
          });
        } catch {
          if (attempt < DROPDOWN_MAX_RETRIES - 1) {
            await listbox.click().catch(() => {});
            await sleep(300);
            continue;
          }
          throw new FormPreSubmitBlockError(
            "FORM_STRUCTURE_ERROR",
            `[FORM_STRUCTURE_ERROR] Không tìm thấy lựa chọn [${field.value}] trong hộp chọn của câu hỏi [${field.question}].`
          );
        }

        const totalOptCount = await exactOptions.count();
        const visibleOpts: Locator[] = [];
        for (let oi = 0; oi < totalOptCount; oi++) {
          const opt = exactOptions.nth(oi);
          if (await opt.isVisible().catch(() => false)) {
            visibleOpts.push(opt);
          }
        }

        if (visibleOpts.length === 0) {
          if (attempt < DROPDOWN_MAX_RETRIES - 1) {
            await sleep(250);
            continue;
          }
          throw new FormPreSubmitBlockError(
            "FORM_STRUCTURE_ERROR",
            `[FORM_STRUCTURE_ERROR] Không có lựa chọn hiển thị [${field.value}] cho câu hỏi [${field.question}].`
          );
        }

        // In real Google Forms, the closed trigger may show an option clone while the open popup renders the clickable option last.
        const targetOpt = visibleOpts[visibleOpts.length - 1];
        await targetOpt.scrollIntoViewIfNeeded();
        await targetOpt.click();
        await sleep(200);
        selected = true;
        break;
      }

      if (!selected) {
        throw new FormPreSubmitBlockError(
          "FORM_STRUCTURE_ERROR",
          `[FORM_STRUCTURE_ERROR] Không thể chọn [${field.value}] cho câu hỏi [${field.question}].`
        );
      }
      return;
    }

    if (hasNativeSelect) {
      const selectEl = container.locator("select").first();
      const optionEls = selectEl.locator("option");
      const optCount = await optionEls.count();
      const normWanted = normalizeQuestionHeading(field.value);
      const exactLabels: string[] = [];
      for (let oi = 0; oi < optCount; oi++) {
        const opt = optionEls.nth(oi);
        const rawText = (await opt.textContent().catch(() => "")) || "";
        const rawLabelAttr = (await opt.getAttribute("label").catch(() => null)) || "";
        const labelToMatch = rawLabelAttr.trim() || rawText.trim();
        if (
          normalizeQuestionHeading(rawText) === normWanted ||
          (rawLabelAttr && normalizeQuestionHeading(rawLabelAttr) === normWanted)
        ) {
          exactLabels.push(labelToMatch);
        }
      }
      if (exactLabels.length !== 1) {
        throw new FormPreSubmitBlockError(
          "FORM_STRUCTURE_ERROR",
          `[FORM_STRUCTURE_ERROR] Cần đúng 1 lựa chọn khớp chính xác [${field.value}] trong <select> của câu hỏi [${field.question}] (tìm thấy ${exactLabels.length}).`
        );
      }
      await selectEl.selectOption({ label: exactLabels[0] });
      return;
    }

    throw new FormPreSubmitBlockError(
      "FORM_STRUCTURE_ERROR",
      `[FORM_STRUCTURE_ERROR] Không tìm thấy hộp chọn (dropdown) cho câu hỏi [${field.question}].`
    );
  }

  if (field.fieldType === "text") {
    const input = container.locator('input[type="text"], input:not([type]), textarea');
    const count = await input.count();
    if (count !== 1) {
      throw new FormPreSubmitBlockError(
        "FORM_STRUCTURE_ERROR",
        `[FORM_STRUCTURE_ERROR] Câu hỏi văn bản [${field.question}] cần đúng 1 ô nhập (tìm thấy ${count}).`
      );
    }
    const targetInput = input.first();
    await targetInput.scrollIntoViewIfNeeded();
    await targetInput.fill(field.value);
    const actualVal = await targetInput.inputValue();
    if (actualVal !== field.value) {
      throw new FormPreSubmitBlockError(
        "FORM_STRUCTURE_ERROR",
        `[FORM_STRUCTURE_ERROR] Không xác minh được dữ liệu đã nhập cho câu hỏi [${field.question}].`
      );
    }
    return;
  }

  if (field.fieldType === "radio") {
    const radioLocator = container.getByRole("radio", {
      name: field.value,
      exact: true,
    });
    const radioCount = await radioLocator.count();
    if (radioCount !== 1) {
      throw new FormPreSubmitBlockError(
        "FORM_STRUCTURE_ERROR",
        `[FORM_STRUCTURE_ERROR] Câu hỏi trắc nghiệm [${field.question}] cần đúng 1 đáp án [${field.value}] (tìm thấy ${radioCount}).`
      );
    }

    await radioLocator.scrollIntoViewIfNeeded();
    let checked = false;
    for (let clickAttempt = 0; clickAttempt < RADIO_MAX_CLICK_ATTEMPTS; clickAttempt++) {
      assertNotStopped();
      await radioLocator.click();
      if (await waitForRadioChecked(radioLocator, startEpoch)) {
        checked = true;
        break;
      }
    }
    if (!checked) {
      throw new FormPreSubmitBlockError(
        "FORM_STRUCTURE_ERROR",
        `[FORM_STRUCTURE_ERROR] Đáp án [${field.value}] của câu hỏi [${field.question}] chưa chuyển sang aria-checked="true".`
      );
    }
    return;
  }

  throw new FormPreSubmitBlockError(
    "FORM_STRUCTURE_ERROR",
    `[FORM_STRUCTURE_ERROR] Loại trường không được hỗ trợ: '${String(field.fieldType)}'.`
  );
}

async function advanceToSubmitButton(params: {
  page: Page;
  capturedScreenshots: Buffer[];
  startEpoch: number;
}): Promise<Locator> {
  const { page, capturedScreenshots, startEpoch } = params;
  const submitBtn = page
    .locator("div[role='button']:visible, button:visible")
    .filter({ hasText: /^\s*(Gửi|Submit|Gửi|Hoàn thành)\s*$/i })
    .first();

  for (let hop = 0; hop <= MAX_PAGE_TRANSITIONS; hop++) {
    if (isQueueEmergencyStopped(startEpoch)) {
      throw new FormPreSubmitBlockError(
        "QUEUE_STOPPED",
        "Đã dừng khẩn cấp bởi giáo viên trước khi tới trang nộp.",
        true
      );
    }
    await assertNoLoginOrCaptcha(page);

    if ((await submitBtn.count()) > 0 && (await submitBtn.isVisible().catch(() => false))) {
      return submitBtn;
    }

    const nextBtn = page
      .locator("div[role='button']:visible, button:visible")
      .filter({ hasText: /^\s*(Tiếp|Next)\s*$/i })
      .first();

    if ((await nextBtn.count()) > 0 && (await nextBtn.isVisible().catch(() => false))) {
      try {
        const shot = await page.screenshot({ fullPage: false });
        if (isValidPngBuffer(shot)) capturedScreenshots.push(shot);
      } catch {
        // non-fatal
      }
      if (isQueueEmergencyStopped(startEpoch)) {
        throw new FormPreSubmitBlockError(
          "QUEUE_STOPPED",
          "Đã dừng khẩn cấp bởi giáo viên trước khi chuyển trang cuối.",
          true
        );
      }
      await nextBtn.scrollIntoViewIfNeeded();
      await nextBtn.click();
      await sleep(300);
      continue;
    }

    break;
  }

  throw new FormPreSubmitBlockError(
    "FORM_STRUCTURE_ERROR",
    "[FORM_STRUCTURE_ERROR] Không tìm thấy nút Gửi/Submit trên biểu mẫu."
  );
}

async function checkGenuineConfirmationScreen(params: {
  page: Page;
  approvedFormId: string;
  allowLocalTestOrigin: boolean;
}): Promise<{
  confirmed: boolean;
  reason: string;
  loginRedirect?: boolean;
  captchaDetected?: boolean;
}> {
  const { page, approvedFormId, allowLocalTestOrigin } = params;

  if (await detectLoginWall(page)) {
    return {
      confirmed: false,
      loginRedirect: true,
      reason: "Chuyển hướng sang màn hình đăng nhập Google sau khi bấm Gửi.",
    };
  }

  if (await detectCaptcha(page)) {
    return {
      confirmed: false,
      captchaDetected: true,
      reason: "Xuất hiện CAPTCHA sau khi bấm Gửi.",
    };
  }

  // Verify page origin didn't jump to an untrusted host or different form
  try {
    const parsed = new URL(page.url());
    const host = parsed.hostname.toLowerCase();
    const isAllowedHost =
      (parsed.protocol === "https:" && host === "docs.google.com") ||
      (allowLocalTestOrigin && parsed.protocol === "http:" && host === "127.0.0.1");
    if (!isAllowedHost) {
      return {
        confirmed: false,
        reason: "URL sau khi bấm Gửi chuyển hướng ra ngoài miền Google Form được duyệt.",
      };
    }
    if (
      parsed.pathname.includes("/forms/") &&
      !parsed.pathname.includes(approvedFormId)
    ) {
      return {
        confirmed: false,
        reason: "URL sau khi bấm Gửi không khớp mã biểu mẫu đã duyệt.",
      };
    }
  } catch {
    return {
      confirmed: false,
      reason: "Không đọc được URL hợp lệ sau khi bấm Gửi.",
    };
  }

  // Disqualify if the submit button or active form question inputs are still visible
  const submitBtn = page
    .locator("div[role='button']:visible, button:visible")
    .filter({ hasText: /^\s*(Gửi|Submit|Gửi|Hoàn thành)\s*$/i })
    .first();
  if ((await submitBtn.count()) > 0 && (await submitBtn.isVisible().catch(() => false))) {
    return {
      confirmed: false,
      reason: "Nút Gửi/Submit vẫn còn hiển thị (biểu mẫu chưa chuyển sang trang xác nhận).",
    };
  }

  const remainingInputs = page.locator(
    "div[role='listitem'] input, div[role='listitem'] textarea, div[role='listitem'] select, div[role='listitem'] [role='radio'], div[role='listitem'] [role='listbox']"
  );
  const remainingInputCount = await remainingInputs.count();
  for (let ri = 0; ri < remainingInputCount; ri++) {
    if (await remainingInputs.nth(ri).isVisible().catch(() => false)) {
      return {
        confirmed: false,
        reason: "Các trường nhập liệu của biểu mẫu vẫn còn hiển thị.",
      };
    }
  }

  const alertEl = page.locator("[role='alert']").first();
  if ((await alertEl.count()) > 0 && (await alertEl.isVisible().catch(() => false))) {
    const alertText = (await alertEl.innerText().catch(() => "")).trim();
    if (alertText) {
      return {
        confirmed: false,
        reason: `Biểu mẫu hiển thị cảnh báo lỗi sau khi bấm Gửi: ${alertText.slice(0, 120)}`,
      };
    }
  }

  const bodyText = (await page.locator("body").innerText().catch(() => "")).trim();
  if (
    /(Something went wrong|Đã xảy ra lỗi|Không thể gửi|You need permission|Bạn cần có quyền|Error\s*40\d|Error\s*50\d)/i.test(
      bodyText
    )
  ) {
    return {
      confirmed: false,
      reason: "Trang phản hồi chứa thông báo lỗi thay vì màn hình xác nhận.",
    };
  }

  // Positive genuine confirmation checks (supports custom owner confirmation text while rejecting bare form disappearance!)
  const confirmationSelectors = [
    ".freebirdFormviewerViewResponseConfirmationMessage",
    ".freebirdFormviewerViewResponseConfirmContentContainer",
    '[data-confirmation-page="true"]',
    '[data-response-confirmed="true"]',
  ];

  for (const sel of confirmationSelectors) {
    const loc = page.locator(sel).first();
    if ((await loc.count()) > 0 && (await loc.isVisible().catch(() => false))) {
      const txt = (await loc.innerText().catch(() => "")).trim();
      if (txt.length > 0) {
        return {
          confirmed: true,
          reason: `Xác nhận màn hình kết quả (${sel}).`,
        };
      }
    }
  }

  const anotherResponseLink = page
    .locator("a")
    .filter({
      hasText:
        /(Gửi ý kiến phản hồi khác|Submit another response|Gửi phản hồi khác|Chỉnh sửa câu trả lời|Edit your response)/i,
    })
    .first();
  if (
    (await anotherResponseLink.count()) > 0 &&
    (await anotherResponseLink.isVisible().catch(() => false))
  ) {
    return {
      confirmed: true,
      reason: "Xác nhận liên kết gửi phản hồi khác trên trang kết quả.",
    };
  }

  const standardConfirmText = page
    .getByText(
      /(Câu trả lời của bạn đã được ghi lại|Your response has been recorded|Đã ghi nhận câu trả lời)/i
    )
    .first();
  if (
    (await standardConfirmText.count()) > 0 &&
    (await standardConfirmText.isVisible().catch(() => false))
  ) {
    return {
      confirmed: true,
      reason: "Xác nhận thông điệp ghi nhận câu trả lời chuẩn Google Form.",
    };
  }

  return {
    confirmed: false,
    reason:
      "Không tìm thấy bằng chứng màn hình xác nhận mới (từ chối coi biểu mẫu biến mất đơn thuần là thành công).",
  };
}

// ============================================================================
// BATCH SUBMISSION ORCHESTRATOR
// ============================================================================

export interface SubmitGoogleFormBatchParams {
  executionMode: GoogleFormExecutionMode;
  profileId?: number;
  periodKey: string;
  students: Array<Partial<GoogleFormRosterStudent>>;
  obligationResolutions?: GoogleFormObligationResolution[];
  expectedApprovedSnapshotHash?: string;
  requestIdempotencyKey?: string;
  confirmApproval?: boolean;
  /** Optional Quick-mode metadata stored inside approvedPayloadJson for Tier-1 replay verification (0 PII). */
  quickRequestMeta?: {
    revision: string;
    classCodes: string[];
    skipped: number;
  };
  /** Optional pacing delay (ms) between consecutive students (stop-aware). Defaults to 1500ms in real production, 0ms in dry-run/local-test. */
  interStudentDelayMs?: number;
  /** Test/harness options */
  allowLocalTestOrigin?: boolean;
  headless?: boolean;
  dataDirOverride?: string;
  /** When true (default), awaits queued browser batch completion before resolving. */
  waitForCompletion?: boolean;
  browserFactory?: () => Promise<Browser>;
  confirmationTimeoutMs?: number;
  screenshotFailureInjectForTest?: boolean;
  preSubmitDelayMsForTest?: number;
  submitScrollTimeoutMsForTest?: number;
  pageLoadMaxAttemptsForTest?: number;
  pageLoadBackoffMsForTest?: number[];
  injectGuardWriteFailureForTest?: boolean;
  onBeforeStudentForTest?: (index: number, submissionUuid: string) => Promise<void> | void;
}

export type SubmitGoogleFormBatchResult =
  | {
      ok: true;
      batch: GoogleFormBatchDto;
      submissions: GoogleFormSubmissionDto[];
      replayed: boolean;
      queued: boolean;
    }
  | {
      ok: false;
      httpStatus: number;
      code: string;
      error: string;
      conflicts?: GoogleFormRosterConflict[];
      guardStatus?: OutboundDispatchCheckStatus;
      existingBatchId?: string;
    };

async function runStopAwareAction<T>(params: {
  startEpoch: number;
  pollIntervalMs?: number;
  stopMessage: string;
  action: () => Promise<T>;
}): Promise<T> {
  const { startEpoch, stopMessage, action } = params;
  const pollMs = params.pollIntervalMs ?? 50;
  if (isQueueEmergencyStopped(startEpoch)) {
    throw new FormPreSubmitBlockError("QUEUE_STOPPED", stopMessage, true);
  }
  let settled = false;
  let timer: ReturnType<typeof setInterval> | null = null;
  const actionPromise = Promise.resolve().then(action);
  // Prevent unhandledRejection if stop wins the race and Playwright rejects later on context close/timeout
  actionPromise.catch(() => {});

  return new Promise<T>((resolve, reject) => {
    const cleanup = () => {
      settled = true;
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
    };

    timer = setInterval(() => {
      if (settled) return;
      if (isQueueEmergencyStopped(startEpoch)) {
        cleanup();
        reject(new FormPreSubmitBlockError("QUEUE_STOPPED", stopMessage, true));
      }
    }, pollMs);
    if (typeof timer.unref === "function") {
      timer.unref();
    }

    actionPromise.then(
      (val) => {
        if (settled) return;
        cleanup();
        resolve(val);
      },
      (err) => {
        if (settled) return;
        cleanup();
        reject(err);
      }
    );
  });
}

function advanceProductionGuardWatermarkOrThrow(params: {
  dataDirOverride?: string;
  injectFailureForTest?: boolean;
}): void {
  const opts = params.dataDirOverride ? { dataDir: params.dataDirOverride } : undefined;
  if (params.injectFailureForTest) {
    throw new Error("Simulated outbound_dispatch_guard write failure (test injection)");
  }
  const guard = checkOutboundDispatchGuard(undefined, opts);
  if (!guard.allowed || !guard.state || guard.state.locked) {
    throw new Error(
      `outbound_dispatch_guard không ở trạng thái ALLOWED trước khi ghi mốc (${guard.status}: ${guard.reason}).`
    );
  }
  const liveWm = readDbOutboundWatermarksReadOnly(opts);
  recordOutboundDispatchWatermark(
    {
      formSubmissionMaxId: liveWm.formSubmissionMaxId,
      formSubmissionCount: liveWm.formSubmissionCount,
      formLastSubmittedAt: new Date().toISOString(),
    },
    opts
  );
  // Read-after-write verification: guarantee guard file on disk actually advanced before clicking Submit!
  const verifyRead = readOutboundDispatchGuard(opts);
  if (verifyRead.status !== "OK" || !verifyRead.state || verifyRead.state.locked) {
    throw new Error(
      `Không xác minh được outbound_dispatch_guard sau khi ghi mốc (status=${verifyRead.status}).`
    );
  }
  if (
    verifyRead.state.watermarks.formSubmissionCount < liveWm.formSubmissionCount ||
    verifyRead.state.watermarks.formSubmissionMaxId < liveWm.formSubmissionMaxId
  ) {
    throw new Error(
      `Mốc outbound_dispatch_guard đọc lại chưa đạt mốc DB thực tế (guard=${verifyRead.state.watermarks.formSubmissionCount}/${verifyRead.state.watermarks.formSubmissionMaxId}, live=${liveWm.formSubmissionCount}/${liveWm.formSubmissionMaxId}).`
    );
  }
}

function resyncFormWatermarkAfterPreDispatchAbort(params: {
  wasGuardAllowedBeforeSubmitting: boolean;
  submissionUuid: string;
  dataDirOverride?: string;
}): void {
  if (!params.wasGuardAllowedBeforeSubmitting) return;
  try {
    const opts = params.dataDirOverride ? { dataDir: params.dataDirOverride } : undefined;
    const guardAfter = checkOutboundDispatchGuard(undefined, opts);
    // NEVER unlock a pre-existing or newly-applied LOCKED / CORRUPT / MISSING guard!
    if (
      guardAfter.status === "WATERMARK_LAG" &&
      guardAfter.state !== null &&
      !guardAfter.state.locked
    ) {
      const liveWm = readDbOutboundWatermarksReadOnly(opts);
      reconcileAndUnlockOutboundDispatch(
        {
          reconciledBy: "google-form-pre-dispatch-abort",
          confirmReconciled: true,
          watermarks: {
            formSubmissionMaxId: liveWm.formSubmissionMaxId,
            formSubmissionCount: liveWm.formSubmissionCount,
          },
          allowWatermarkRegressionReset: true,
          confirmDbWatermarkReconciliation: true,
          regressionResetReason: `Pre-dispatch route abort CANCELLED_NOT_STARTED (${params.submissionUuid})`,
        },
        opts
      );
    }
  } catch {
    // Fail-closed: if resync fails, guard remains locked for manual reconciliation.
  }
}

function bumpProductionGuardWatermarkBestEffort(dataDirOverride?: string): void {
  try {
    const opts = dataDirOverride ? { dataDir: dataDirOverride } : undefined;
    const guard = checkOutboundDispatchGuard(undefined, opts);
    // NEVER modify or touch a MISSING, CORRUPT, LOCKED, or WATERMARK_LAG guard
    if (!guard.allowed || !guard.state || guard.state.locked) {
      return;
    }
    const liveWm = readDbOutboundWatermarksReadOnly(opts);
    recordOutboundDispatchWatermark(
      {
        formSubmissionMaxId: liveWm.formSubmissionMaxId,
        formSubmissionCount: liveWm.formSubmissionCount,
        formLastSubmittedAt: new Date().toISOString(),
      },
      opts
    );
  } catch {
    // Non-fatal ONLY for post-batch timestamp sync after submits have already completed.
  }
}

/**
 * Unified submission service for all 3 modes:
 * - `local_simulation`: 0 network calls, 0 browser launches, records `SIMULATED` rows (no production lock).
 * - `form_dry_run`: ephemeral Option A Chromium inside `SequentialTaskQueue`, stops BEFORE clicking Submit, records `DRY_RUN_OK`.
 * - `production`: server-locked (outbound_dispatch_guard + HTTPS URL + confirmApproval + frozen snapshot hash + Tier-1 requestKey + 0 conflicts),
 *   atomic `SUBMITTING` before click + strict dual proof (`formResponse` HTTP 2xx + genuine new confirmation screen), unknown outcomes locked as `UNKNOWN`.
 */
export async function submitGoogleFormBatch(
  params: SubmitGoogleFormBatchParams
): Promise<SubmitGoogleFormBatchResult> {
  if (!isGoogleFormExecutionMode(params.executionMode)) {
    return {
      ok: false,
      httpStatus: 400,
      code: "INVALID_INPUT",
      error: `Chế độ thực thi không hợp lệ: '${String(params.executionMode)}'.`,
    };
  }
  const executionMode = params.executionMode;

  const pkCheck = validatePeriodKey(params.periodKey);
  if (!pkCheck.ok) {
    return {
      ok: false,
      httpStatus: 400,
      code: "INVALID_INPUT",
      error: pkCheck.error,
    };
  }
  const periodKey = pkCheck.periodKey;

  if (!Array.isArray(params.students) || params.students.length === 0) {
    return {
      ok: false,
      httpStatus: 400,
      code: "INVALID_INPUT",
      error: "Danh sách học viên không được để trống.",
    };
  }
  if (params.students.length > MAX_GOOGLE_FORM_STUDENTS_PER_BATCH) {
    return {
      ok: false,
      httpStatus: 400,
      code: "INVALID_INPUT",
      error: `Vượt quá giới hạn tối đa ${MAX_GOOGLE_FORM_STUDENTS_PER_BATCH} học viên mỗi lô (nhận ${params.students.length}).`,
    };
  }

  const loaded = loadProfileAndMappings(params.profileId);
  if (!loaded) {
    return {
      ok: false,
      httpStatus: 404,
      code: "PROFILE_NOT_FOUND",
      error: "Không tìm thấy cấu hình biểu mẫu Google Form.",
    };
  }
  const { profile, mappings } = loaded;

  const normRes = normalizeGoogleFormObligationResolutions(params.obligationResolutions);
  if (!normRes.ok) {
    return {
      ok: false,
      httpStatus: 400,
      code: "INVALID_INPUT",
      error: normRes.error,
    };
  }

  const allowLocalTestOrigin = params.allowLocalTestOrigin === true;

  // Recover any orphaned SUBMITTING rows from a crashed prior process BEFORE duplicate/lock checks
  recoverOrphanedGoogleFormSubmittingRowsIfIdle();

  // Production server lock #1: outbound_dispatch_guard MUST be ALLOWED (HTTP 423 Locked otherwise!)
  if (executionMode === "production") {
    const guard = checkOutboundDispatchGuard(
      undefined,
      params.dataDirOverride ? { dataDir: params.dataDirOverride } : undefined
    );
    if (!guard.allowed) {
      return {
        ok: false,
        httpStatus: 423,
        code: "OUTBOUND_DISPATCH_LOCKED",
        guardStatus: guard.status,
        error: guard.reason,
      };
    }
  }

  // Validate Form URL for browser modes (`form_dry_run` and `production`)
  let formId = profile.formId;
  let formUrl = profile.formUrl;
  if (executionMode !== "local_simulation") {
    const urlCheck = parseAndValidateGoogleFormUrl(profile.formUrl, {
      allowLocalTestOrigin,
    });
    if (!urlCheck.ok) {
      return {
        ok: false,
        httpStatus: 400,
        code: "INVALID_FORM_URL",
        error: urlCheck.error,
      };
    }
    if (profile.formId && urlCheck.formId !== profile.formId) {
      return {
        ok: false,
        httpStatus: 400,
        code: "INVALID_FORM_URL",
        error: "Mã biểu mẫu (formId) không khớp với URL Google Form đang lưu.",
      };
    }
    formId = urlCheck.formId;
    formUrl = urlCheck.canonicalUrl;
  } else {
    if (profile.formUrl) {
      const urlCheck = parseAndValidateGoogleFormUrl(profile.formUrl, {
        allowLocalTestOrigin,
      });
      if (urlCheck.ok) {
        formId = urlCheck.formId;
        formUrl = urlCheck.canonicalUrl;
      }
    }
    if (!formId) formId = "LOCAL_SIMULATION";
  }

  // Production server locks #2 & #3: explicit confirmApproval + mandatory requestIdempotencyKey
  let requestKeySha256: string | undefined;
  if (executionMode === "production") {
    if (params.confirmApproval !== true) {
      return {
        ok: false,
        httpStatus: 400,
        code: "APPROVAL_REQUIRED",
        error:
          "Bắt buộc xác nhận rõ confirmApproval=true sau khi đã rà soát bản mô phỏng trước khi nộp thật.",
      };
    }
    if (typeof params.requestIdempotencyKey !== "string" || !params.requestIdempotencyKey.trim()) {
      return {
        ok: false,
        httpStatus: 400,
        code: "MISSING_IDEMPOTENCY_KEY",
        error: "Bắt buộc gửi khóa chống bấm đúp (requestIdempotencyKey) khi nộp Form chính thức.",
      };
    }
    try {
      requestKeySha256 = hashRequestIdempotencyKey(params.requestIdempotencyKey);
    } catch (err) {
      return {
        ok: false,
        httpStatus: 400,
        code: "MISSING_IDEMPOTENCY_KEY",
        error: err instanceof Error ? err.message : "Khóa chống bấm đúp không hợp lệ.",
      };
    }
  } else if (
    typeof params.requestIdempotencyKey === "string" &&
    params.requestIdempotencyKey.trim()
  ) {
    try {
      requestKeySha256 = hashRequestIdempotencyKey(params.requestIdempotencyKey);
    } catch (err) {
      return {
        ok: false,
        httpStatus: 400,
        code: "INVALID_INPUT",
        error: err instanceof Error ? err.message : "Khóa chống bấm đúp không hợp lệ.",
      };
    }
  }

  // Run static in-batch validation (skipping DB lookup first so Tier-1 exact double-click replay
  // is NEVER wrongly rejected by ALREADY_LOCKED_SUBMISSION created by the first click!).
  const staticConflictCheck = detectGoogleFormRosterConflicts({
    students: params.students,
    formId,
    periodKey,
    executionMode,
    obligationResolutions: normRes.resolutions,
    skipDbLookup: true,
  });

  if (!staticConflictCheck.ok) {
    return {
      ok: false,
      httpStatus: 400,
      code: "INVALID_INPUT",
      error: staticConflictCheck.error || "Danh sách học viên không hợp lệ.",
    };
  }

  // Block unverified identity, homonyms, and duplicate in-batch obligations immediately
  const staticBlocking = staticConflictCheck.conflicts.filter(
    (c) => c.severity === "BLOCKING" && !c.resolved
  );
  if (staticBlocking.length > 0) {
    return {
      ok: false,
      httpStatus: 409,
      code: "BLOCKING_ROSTER_CONFLICTS",
      conflicts: staticBlocking,
      error: `Chặn duyệt lô vì còn ${staticBlocking.length} xung đột chưa xử lý trong danh sách học viên.`,
    };
  }

  // Build resolved field plan & compute authoritative live approvedSnapshotHash
  const resolvedRows = staticConflictCheck.resolvedStudents;
  const plannedByRowIndex = resolvedRows.map((student) =>
    buildPlannedFieldsForStudent({ profile, mappings, student })
  );

  const mappingInputs: GoogleFormMappingInput[] = mappings.map((m) => ({
    question: m.question,
    fieldType: m.fieldType,
    value: m.value,
    sortOrder: m.sortOrder,
  }));

  const computedSnapshotHash = computeApprovedBatchSnapshotHash({
    profileId: profile.id,
    profileKey: profile.profileKey,
    formId,
    formUrl,
    configVersion: profile.configVersion,
    periodKey,
    executionMode,
    studentNameQuestion: profile.studentNameQuestion,
    classCodeQuestion: profile.classCodeQuestion,
    campusAutoMap: profile.campusAutoMap,
    mappings: mappingInputs,
    rows: resolvedRows.map((student, idx) => ({
      actualClassId: student.actualClassId,
      actualClassCode: student.actualClassCode,
      obligationClassId: student.obligationClassId,
      lmsStudentId: student.lmsStudentId,
      studentName: student.studentName,
      campusValue: plannedByRowIndex[idx].campusValue,
      answers: plannedByRowIndex[idx].answers,
    })),
    obligationResolutions: normRes.resolutions,
  });

  // Production server lock #4: expectedApprovedSnapshotHash MUST match live computed hash!
  if (executionMode === "production") {
    const expectedHash = String(params.expectedApprovedSnapshotHash || "").trim();
    if (!expectedHash) {
      return {
        ok: false,
        httpStatus: 400,
        code: "MISSING_APPROVED_SNAPSHOT_HASH",
        error:
          "Thiếu mã khóa bản duyệt (expectedApprovedSnapshotHash). Vui lòng chạy Mô phỏng & Duyệt trước khi nộp thật.",
      };
    }
    if (expectedHash !== computedSnapshotHash) {
      return {
        ok: false,
        httpStatus: 409,
        code: "APPROVED_SNAPSHOT_MISMATCH",
        error:
          "Cấu hình Form, danh sách học viên hoặc đáp án đã thay đổi sau khi duyệt (APPROVED_SNAPSHOT_MISMATCH). Vui lòng chạy lại Mô phỏng & Duyệt trước khi nộp.",
      };
    }
  }

  const requestPayloadHash = computeRequestPayloadHash({
    executionMode,
    profileId: profile.id,
    formId,
    formUrl,
    configVersion: profile.configVersion,
    periodKey,
    approvedSnapshotHash: computedSnapshotHash,
  });

  const approvedPayloadJson = JSON.stringify({
    profileId: profile.id,
    configVersion: profile.configVersion,
    formId,
    formUrl,
    periodKey,
    executionMode,
    totalRows: resolvedRows.length,
    mappings: mappingInputs,
    obligationResolutions: normRes.resolutions,
    ...(params.quickRequestMeta
      ? {
          quickRequestMeta: {
            revision: params.quickRequestMeta.revision,
            classCodes: [...params.quickRequestMeta.classCodes].sort(),
            skipped: params.quickRequestMeta.skipped,
          },
        }
      : {}),
  });

  // P1-2: Before creating a new batch or checking queue-stopped, inspect any active non-CANCELLED Tier-1 requestKey.
  // `findRequestKey` automatically ignores/cleans expired keys or stale keys bound to a CANCELLED 0-started batch.
  if (requestKeySha256) {
    const existingKey = googleFormRepo.findRequestKey(requestKeySha256);
    if (existingKey) {
      if (
        existingKey.payloadHash === requestPayloadHash &&
        existingKey.executionMode === executionMode
      ) {
        const existingBatch = googleFormRepo.getBatch(existingKey.batchId);
        if (existingBatch) {
          const existingSubs = googleFormRepo.listSubmissions({
            batchId: existingKey.batchId,
            includeHidden: true,
            limit: MAX_GOOGLE_FORM_STUDENTS_PER_BATCH + 10,
            order: "asc",
          });
          return {
            ok: true,
            batch: toGoogleFormBatchDto(existingBatch),
            submissions: existingSubs.map(toGoogleFormSubmissionDto),
            replayed: true,
            queued: false,
          };
        }
      }
      return {
        ok: false,
        httpStatus: 409,
        code: "CONFLICT_DIFFERENT_PAYLOAD",
        existingBatchId: existingKey.batchId,
        error:
          "Khóa chống bấm đúp (Idempotency Key) đã được sử dụng cho một nội dung duyệt khác. Vui lòng tạo lượt duyệt mới.",
      };
    }
  }

  // Since this is NOT an active replay, reject stopped queue BEFORE touching any SQLite table (0 writes!).
  if (executionMode !== "local_simulation" && taskQueue.getStatus().isStopped) {
    return {
      ok: false,
      httpStatus: 409,
      code: "QUEUE_STOPPED",
      error:
        "Hàng đợi đang ở trạng thái Dừng khẩn cấp (Stop Bot). Vui lòng bấm 'Tiếp tục chạy' trước khi nộp.",
    };
  }

  // Production server lock #5: Shared Zalo-lock protection (fail-closed BEFORE any SQLite write!).
  if (executionMode === "production" && formId && periodKey) {
    let zaloLocks: Set<string>;
    try {
      zaloLocks = readZaloLocks(params.dataDirOverride);
    } catch {
      return {
        ok: false,
        httpStatus: 409,
        code: "ZALO_LOCKS_UNREADABLE",
        error:
          "Không đọc được dữ liệu khóa đối chiếu từ lịch sử Zalo (tệp bị lỗi hoặc không hợp lệ). Đã dừng an toàn trước khi nộp.",
      };
    }
    if (zaloLocks.size > 0) {
      const zaloConflicts: GoogleFormRosterConflict[] = [];
      for (let idx = 0; idx < resolvedRows.length; idx++) {
        const row = resolvedRows[idx];
        if (
          zaloLocks.has(
            zaloLockKey(formId, periodKey, row.actualClassCode, row.studentName)
          )
        ) {
          zaloConflicts.push({
            conflictKey: `zalo-locked:${formId}:${periodKey}:${row.actualClassCode}:${row.lmsStudentId}:${idx}`,
            kind: "ALREADY_LOCKED_SUBMISSION",
            severity: "BLOCKING",
            lmsStudentId: row.lmsStudentId,
            studentName: row.studentName,
            formId,
            periodKey,
            classes: [
              {
                actualClassId: row.actualClassId,
                actualClassCode: row.actualClassCode,
                obligationClassId: row.obligationClassId,
                source: "EXISTING_SUBMISSION",
                batchId: "ZALO_IMPORT",
                status: "SUCCESS",
              },
              {
                actualClassId: row.actualClassId,
                actualClassCode: row.actualClassCode,
                obligationClassId: row.obligationClassId,
                source: "CURRENT_BATCH",
              },
            ],
            resolved: false,
            rowIndices: [idx],
            message: `Học viên '${row.studentName}' (lớp ${row.actualClassCode}) đã được khóa đối chiếu từ lịch sử Zalo trong kỳ '${periodKey}' — chặn nộp trùng.`,
          });
        }
      }
      if (zaloConflicts.length > 0) {
        return {
          ok: false,
          httpStatus: 409,
          code: "DUPLICATE_LOCKED_SUBMISSION",
          conflicts: zaloConflicts,
          error: `Chặn duyệt lô vì có ${zaloConflicts.length} học viên đã được khóa đối chiếu từ lịch sử Zalo trong kỳ '${periodKey}'.`,
        };
      }
    }
  }

  // Atomic Tier-1 + Tier-2 + DB conflict check & batch creation inside BEGIN IMMEDIATE transaction
  const created = googleFormRepo.createBatchWithRows({
    batch: {
      profileId: profile.id,
      formId,
      formUrl,
      configVersion: profile.configVersion,
      periodKey,
      executionMode,
      approvedSnapshotHash: computedSnapshotHash,
      approvedPayloadJson,
      status: "APPROVED",
    },
    rows: resolvedRows.map((student) => ({
      actualClassId: student.actualClassId,
      actualClassCode: student.actualClassCode,
      obligationClassId: student.obligationClassId,
      lmsStudentId: student.lmsStudentId,
      studentName: student.studentName,
    })),
    obligationResolutions: normRes.resolutions,
    ...(requestKeySha256
      ? {
          requestKey: {
            requestKeySha256,
            payloadHash: requestPayloadHash,
          },
        }
      : {}),
  });

  if (!created.ok) {
    return {
      ok: false,
      httpStatus: created.httpStatus,
      code: created.code,
      error: created.error,
      conflicts: created.conflicts,
      existingBatchId: created.existingBatchId,
    };
  }

  // Tier-1 exact double-click replay: return existing batch cleanly without re-running!
  if (created.idempotencyStatus === "REPLAY_SAME_PAYLOAD") {
    return {
      ok: true,
      batch: toGoogleFormBatchDto(created.batch),
      submissions: created.submissions.map(toGoogleFormSubmissionDto),
      replayed: true,
      queued: false,
    };
  }

  const batchId = created.batch.batchId;
  const createdSubmissions = created.submissions;

  // MODE 1: `local_simulation` — 0 network calls, 0 browser launches!
  if (executionMode === "local_simulation") {
    const nowIso = new Date().toISOString();
    googleFormRepo.updateBatchStatus({
      batchId,
      status: "RUNNING",
      startedAt: nowIso,
    });

    for (let i = 0; i < createdSubmissions.length; i++) {
      const sub = createdSubmissions[i];
      const planned = plannedByRowIndex[i];
      googleFormRepo.finalizeSubmission({
        submissionUuid: sub.submissionUuid,
        status: "SIMULATED",
        httpStatus: null,
        confirmationMatched: false,
        message: `Mô phỏng cục bộ thành công (${planned.fields.length} câu hỏi, 0 kết nối mạng).`,
        screenshotPath: null,
      });
    }

    const finishedBatch =
      googleFormRepo.updateBatchStatus({
        batchId,
        status: "COMPLETED",
        completedRows: createdSubmissions.length,
        finishedAt: new Date().toISOString(),
      }) ?? created.batch;

    const finalSubs = googleFormRepo.listSubmissions({
      batchId,
      includeHidden: true,
      limit: MAX_GOOGLE_FORM_STUDENTS_PER_BATCH + 10,
      order: "asc",
    });

    taskQueue.log({
      jobId: `gf-sim-${batchId}`,
      jobType: "GOOGLE_FORM_SUBMIT",
      level: "INFO",
      message: `Hoàn tất mô phỏng cục bộ Google Form (batch=${batchId}, kỳ=${periodKey}, ${finalSubs.length} học viên, 0 kết nối mạng).`,
    });

    return {
      ok: true,
      batch: toGoogleFormBatchDto(finishedBatch),
      submissions: finalSubs.map(toGoogleFormSubmissionDto),
      replayed: false,
      queued: false,
    };
  }

  // If queue was stopped concurrently right after batch creation, cancel rows/batch AND release the unstarted requestKey!
  if (taskQueue.getStatus().isStopped) {
    googleFormRepo.markPendingRowsCancelledNotStarted(
      batchId,
      "Hàng đợi đang ở trạng thái Dừng khẩn cấp (Stop Bot)."
    );
    googleFormRepo.updateBatchStatus({
      batchId,
      status: "CANCELLED",
      completedRows: createdSubmissions.length,
      finishedAt: new Date().toISOString(),
    });
    googleFormRepo.releaseRequestKeyForCancelledBatch(batchId);
    return {
      ok: false,
      httpStatus: 409,
      code: "QUEUE_STOPPED",
      error:
        "Hàng đợi đang ở trạng thái Dừng khẩn cấp (Stop Bot). Vui lòng bấm 'Tiếp tục chạy' trước khi nộp.",
    };
  }

  // MODE 2 & 3 (`form_dry_run` & `production`):
  // Acquire cross-process DB lease immediately before enqueueing so another Node process cannot
  // prematurely recover this queued/running batch, with lightweight `.unref()` heartbeat timer.
  const leaseOwnerId = `gf-worker-${process.pid}-${crypto.randomUUID()}`;
  googleFormRepo.acquireGoogleFormBatchLease(batchId, {
    ownerId: leaseOwnerId,
    ownerPid: process.pid,
    leaseMs: GOOGLE_FORM_BATCH_LEASE_MS,
  });
  let leaseHeartbeatTimer: ReturnType<typeof setInterval> | null = setInterval(() => {
    try {
      googleFormRepo.renewGoogleFormBatchLease(batchId, {
        ownerId: leaseOwnerId,
        ownerPid: process.pid,
        leaseMs: GOOGLE_FORM_BATCH_LEASE_MS,
      });
    } catch {
      // ignore transient heartbeat failure
    }
  }, GOOGLE_FORM_BATCH_HEARTBEAT_MS);
  if (typeof leaseHeartbeatTimer.unref === "function") {
    leaseHeartbeatTimer.unref();
  }
  const stopAndReleaseBatchLease = () => {
    if (leaseHeartbeatTimer) {
      clearInterval(leaseHeartbeatTimer);
      leaseHeartbeatTimer = null;
    }
    try {
      googleFormRepo.releaseGoogleFormBatchLease(batchId, leaseOwnerId);
    } catch {
      // ignore release failure
    }
  };

  // Enqueue EXACTLY 1 batch task into SequentialTaskQueue (`jobType: "GOOGLE_FORM_SUBMIT"`)
  // running Option A ephemeral `chromium.launch()` -> fresh `browser.newContext()` per student (NEVER touches `./playwright-auth`).
  const executionPromise = taskQueue.enqueue<{
    batch: GoogleFormBatchRecord;
    submissions: GoogleFormSubmissionRecord[];
  }>({
    id: `gf-batch-${batchId}`,
    jobType: "GOOGLE_FORM_SUBMIT",
    description: `Nộp Google Form (${executionMode}, ${createdSubmissions.length} HV, kỳ ${periodKey})`,
    execute: async () => {
      markGoogleFormBatchActiveInProcess(batchId, true);
      googleFormRepo.renewGoogleFormBatchLease(batchId, {
        ownerId: leaseOwnerId,
        ownerPid: process.pid,
        leaseMs: GOOGLE_FORM_BATCH_LEASE_MS,
      });
      try {
      const startEpoch = getQueueStopEpoch();
      const startedAt = new Date().toISOString();
      googleFormRepo.updateBatchStatus({
        batchId,
        status: "RUNNING",
        startedAt,
      });

      taskQueue.log({
        jobId: `gf-batch-${batchId}`,
        jobType: "GOOGLE_FORM_SUBMIT",
        level: "INFO",
        message: `Bắt đầu lô Google Form batch=${batchId} (${executionMode}, ${createdSubmissions.length} HV, kỳ ${periodKey}).`,
      });

      let browser: Browser | null = null;
      const guardPathOpts = params.dataDirOverride
        ? { dataDir: params.dataDirOverride }
        : undefined;
      try {
        const preLaunchGuard =
          executionMode === "production"
            ? checkOutboundDispatchGuard(undefined, guardPathOpts)
            : null;
        if (isQueueEmergencyStopped(startEpoch)) {
          googleFormRepo.markPendingRowsCancelledNotStarted(
            batchId,
            "Đã dừng khẩn cấp trước khi khởi tạo trình duyệt sạch."
          );
        } else if (preLaunchGuard && !preLaunchGuard.allowed) {
          googleFormRepo.markPendingRowsCancelledNotStarted(
            batchId,
            `[OUTBOUND_DISPATCH_LOCKED] ${preLaunchGuard.reason}`
          );
          taskQueue.log({
            jobId: `gf-batch-${batchId}`,
            jobType: "GOOGLE_FORM_SUBMIT",
            level: "WARN",
            message: `Dừng lô Google Form batch=${batchId} trước khi mở trình duyệt: outbound_dispatch_guard=${preLaunchGuard.status}.`,
          });
        } else {
          browser = params.browserFactory
            ? await params.browserFactory()
            : await chromium.launch({
                headless: params.headless ?? config.headlessMode ?? true,
              });

          for (let i = 0; i < createdSubmissions.length; i++) {
            const sub = createdSubmissions[i];
            const planned = plannedByRowIndex[i];

            googleFormRepo.renewGoogleFormBatchLease(batchId, {
              ownerId: leaseOwnerId,
              ownerPid: process.pid,
              leaseMs: GOOGLE_FORM_BATCH_LEASE_MS,
            });

            if (params.onBeforeStudentForTest) {
              await params.onBeforeStudentForTest(i, sub.submissionUuid);
            }

            // Stop check BEFORE starting this student
            if (isQueueEmergencyStopped(startEpoch)) {
              googleFormRepo.markPendingRowsCancelledNotStarted(
                batchId,
                "Đã dừng khẩn cấp bởi giáo viên trước khi bắt đầu dòng này."
              );
              break;
            }

            // Re-check outbound_dispatch_guard BEFORE opening context for this student in production mode
            if (executionMode === "production") {
              const preStudentGuard = checkOutboundDispatchGuard(undefined, guardPathOpts);
              if (!preStudentGuard.allowed) {
                googleFormRepo.markPendingRowsCancelledNotStarted(
                  batchId,
                  `[OUTBOUND_DISPATCH_LOCKED] ${preStudentGuard.reason}`
                );
                taskQueue.log({
                  jobId: `gf-batch-${batchId}`,
                  jobType: "GOOGLE_FORM_SUBMIT",
                  classId: sub.actualClassCode,
                  level: "WARN",
                  message: `[${i + 1}/${createdSubmissions.length}] Lớp ${sub.actualClassCode}: dừng trước khi mở biểu mẫu do outbound_dispatch_guard=${preStudentGuard.status}.`,
                });
                break;
              }
            }

            let context: BrowserContext | null = null;
            let submitClicked = false;
            let markedSubmissionActive = false;
            let wasGuardAllowedBeforeSubmitting = false;
            let formResponseObserved = false;
            let abortedBeforeNetworkDispatch = false;
            let abortBeforeNetworkDispatchReason = "";
            let abortBatchAfterRow = false;
            let abortReasonForRemaining = "";
            const capturedScreenshots: Buffer[] = [];

            rowScope: try {
              context = await browser.newContext({
                viewport: { width: 1440, height: 960 },
              });
              let page = await context.newPage();

              // Safe pre-submit page-load retry (max 3 attempts; strictly BEFORE any SUBMITTING/write;
              // NEVER retries QUEUE_STOPPED, LOGIN_REQUIRED, CAPTCHA_BLOCKED, or UNEXPECTED_REDIRECT!).
              const maxLoadAttempts =
                typeof params.pageLoadMaxAttemptsForTest === "number" &&
                Number.isInteger(params.pageLoadMaxAttemptsForTest) &&
                params.pageLoadMaxAttemptsForTest >= 1
                  ? Math.min(5, params.pageLoadMaxAttemptsForTest)
                  : 3;
              const loadBackoffsMs =
                Array.isArray(params.pageLoadBackoffMsForTest) &&
                params.pageLoadBackoffMsForTest.length > 0
                  ? params.pageLoadBackoffMsForTest
                  : [1000, 2000];

              for (let loadAttempt = 1; loadAttempt <= maxLoadAttempts; loadAttempt++) {
                if (isQueueEmergencyStopped(startEpoch)) {
                  googleFormRepo.finalizeSubmission({
                    submissionUuid: sub.submissionUuid,
                    status: "CANCELLED_NOT_STARTED",
                    message: "Đã dừng khẩn cấp bởi giáo viên trước khi tải biểu mẫu (chưa nộp).",
                  });
                  abortBatchAfterRow = true;
                  abortReasonForRemaining = "Đã dừng khẩn cấp bởi giáo viên.";
                  break rowScope;
                }
                if (loadAttempt > 1) {
                  await page.close().catch(() => {});
                  page = await context.newPage();
                }
                try {
                  const navRes = await runStopAwareAction({
                    startEpoch,
                    stopMessage:
                      "Đã dừng khẩn cấp bởi giáo viên trong lúc tải biểu mẫu (chưa nộp).",
                    action: () =>
                      page.goto(formUrl, {
                        waitUntil: "domcontentloaded",
                        timeout: 25000,
                      }),
                  });

                  if (isQueueEmergencyStopped(startEpoch)) {
                    googleFormRepo.finalizeSubmission({
                      submissionUuid: sub.submissionUuid,
                      status: "CANCELLED_NOT_STARTED",
                      message:
                        "Đã dừng khẩn cấp bởi giáo viên ngay sau khi mở biểu mẫu (chưa nộp).",
                    });
                    abortBatchAfterRow = true;
                    abortReasonForRemaining = "Đã dừng khẩn cấp bởi giáo viên.";
                    break rowScope;
                  }

                  // Pre-fill safety FIRST (BEFORE checking 5xx retry!):
                  // Google anti-bot `/sorry/index` CAPTCHA pages often return HTTP 503.
                  // Login wall, CAPTCHA, and unexpected redirects MUST fail-closed on attempt 1
                  // with 0 retries and immediately cancel remaining rows in the batch!
                  await assertNoLoginOrCaptcha(page);

                  const finalUrlCheck = parseAndValidateGoogleFormUrl(page.url(), {
                    allowLocalTestOrigin,
                  });
                  if (!finalUrlCheck.ok || finalUrlCheck.formId !== formId) {
                    throw new FormPreSubmitBlockError(
                      "UNEXPECTED_REDIRECT",
                      "[UNEXPECTED_REDIRECT] Đường dẫn biểu mẫu sau chuyển hướng không khớp với Google Form đã duyệt.",
                      true
                    );
                  }

                  if (navRes && navRes.status() >= 500) {
                    throw new Error(`Google Form tạm thời trả mã HTTP ${navRes.status()}.`);
                  }
                  break;
                } catch (loadErr) {
                  if (loadErr instanceof FormPreSubmitBlockError) {
                    throw loadErr;
                  }
                  if (loadAttempt >= maxLoadAttempts) {
                    throw loadErr;
                  }
                  const backoffMs = Math.max(
                    0,
                    Number(
                      loadBackoffsMs[Math.min(loadAttempt - 1, loadBackoffsMs.length - 1)] ?? 1000
                    )
                  );
                  taskQueue.log({
                    jobId: `gf-batch-${batchId}`,
                    jobType: "GOOGLE_FORM_SUBMIT",
                    classId: sub.actualClassCode,
                    level: "WARN",
                    message: `[${i + 1}/${createdSubmissions.length}] Lớp ${sub.actualClassCode}: tải trang Form lỗi lần ${loadAttempt}/${maxLoadAttempts}, thử lại sau ${backoffMs}ms (chưa nộp).`,
                  });
                  const waitEnd = Date.now() + backoffMs;
                  while (Date.now() < waitEnd) {
                    if (isQueueEmergencyStopped(startEpoch)) {
                      googleFormRepo.finalizeSubmission({
                        submissionUuid: sub.submissionUuid,
                        status: "CANCELLED_NOT_STARTED",
                        message:
                          "Đã dừng khẩn cấp bởi giáo viên trong lúc chờ tải lại biểu mẫu (chưa nộp).",
                      });
                      abortBatchAfterRow = true;
                      abortReasonForRemaining = "Đã dừng khẩn cấp bởi giáo viên.";
                      break rowScope;
                    }
                    await sleep(Math.min(100, Math.max(10, waitEnd - Date.now())));
                  }
                }
              }

              // Fill all fields sequentially across pages
              for (const field of planned.fields) {
                await fillSingleFormField({
                  page,
                  field,
                  capturedScreenshots,
                  startEpoch,
                });
              }

              // Locate final Submit button (traversing any trailing intermediate pages without clicking Submit yet)
              const submitBtn = await advanceToSubmitButton({
                page,
                capturedScreenshots,
                startEpoch,
              });

              // Capture final filled page screenshot (non-fatal)
              try {
                const finalPageShot = await page.screenshot({ fullPage: false });
                if (isValidPngBuffer(finalPageShot)) {
                  capturedScreenshots.push(finalPageShot);
                }
              } catch {
                // non-fatal
              }

              // MODE 2: `form_dry_run` stops BEFORE clicking Submit!
              if (executionMode === "form_dry_run") {
                const screenshotPath = await saveEvidenceScreenshotSafe({
                  context,
                  buffers: capturedScreenshots,
                  dataDirOverride: params.dataDirOverride,
                  injectFailureForTest: params.screenshotFailureInjectForTest,
                });

                googleFormRepo.finalizeSubmission({
                  submissionUuid: sub.submissionUuid,
                  status: "DRY_RUN_OK",
                  httpStatus: null,
                  confirmationMatched: false,
                  message: `Thử điền Form thành công (${planned.fields.length} câu hỏi, dừng trước nút Gửi).`,
                  screenshotPath,
                });

                taskQueue.log({
                  jobId: `gf-batch-${batchId}`,
                  jobType: "GOOGLE_FORM_SUBMIT",
                  classId: sub.actualClassCode,
                  level: "INFO",
                  message: `[${i + 1}/${createdSubmissions.length}] Lớp ${sub.actualClassCode}: DRY_RUN_OK.`,
                });
                break rowScope;
              }

              // MODE 3: `production`
              if (params.preSubmitDelayMsForTest && params.preSubmitDelayMsForTest > 0) {
                await sleep(params.preSubmitDelayMsForTest);
              }

              // Pre-scroll stop & guard check (avoid scrolling if already stopped/locked)
              if (isQueueEmergencyStopped(startEpoch)) {
                googleFormRepo.finalizeSubmission({
                  submissionUuid: sub.submissionUuid,
                  status: "CANCELLED_NOT_STARTED",
                  message: "Đã dừng khẩn cấp bởi giáo viên ngay trước khi bấm Gửi.",
                });
                abortBatchAfterRow = true;
                abortReasonForRemaining = "Đã dừng khẩn cấp bởi giáo viên.";
                break rowScope;
              }

              const preScrollGuard = checkOutboundDispatchGuard(undefined, guardPathOpts);
              if (!preScrollGuard.allowed) {
                const lockMsg = `[OUTBOUND_DISPATCH_LOCKED] ${preScrollGuard.reason}`;
                googleFormRepo.finalizeSubmission({
                  submissionUuid: sub.submissionUuid,
                  status: "CANCELLED_NOT_STARTED",
                  message: lockMsg,
                });
                taskQueue.log({
                  jobId: `gf-batch-${batchId}`,
                  jobType: "GOOGLE_FORM_SUBMIT",
                  classId: sub.actualClassCode,
                  level: "WARN",
                  message: `[${i + 1}/${createdSubmissions.length}] Lớp ${sub.actualClassCode}: dừng trước khi cuộn nút Gửi do outbound_dispatch_guard=${preScrollGuard.status}.`,
                });
                abortBatchAfterRow = true;
                abortReasonForRemaining = lockMsg;
                break rowScope;
              }

              // BUG #3 + #2 fix: Scroll Submit button into view AND verify actionability (visible + stable +
              // receivesEvents + enabled via `click({ trial: true })`) with 50ms stop polling STRICTLY BEFORE
              // transitioning to SUBMITTING or advancing outbound_dispatch_guard watermark!
              const submitScrollTimeoutMs =
                typeof params.submitScrollTimeoutMsForTest === "number" &&
                params.submitScrollTimeoutMsForTest >= 200
                  ? params.submitScrollTimeoutMsForTest
                  : 10000;
              await runStopAwareAction({
                startEpoch,
                stopMessage: "Đã dừng khẩn cấp bởi giáo viên trong lúc cuộn tới nút Gửi.",
                action: () => submitBtn.scrollIntoViewIfNeeded({ timeout: submitScrollTimeoutMs }),
              });
              await runStopAwareAction({
                startEpoch,
                stopMessage: "Đã dừng khẩn cấp bởi giáo viên trong lúc chờ nút Gửi sẵn sàng.",
                action: () =>
                  submitBtn.click({ trial: true, timeout: submitScrollTimeoutMs }),
              });
              await assertNoLoginOrCaptcha(page);

              // Pre-dispatch route interceptor registered BEFORE SUBMITTING so zero awaits sit between
              // watermark advance and submitBtn.click(), and any late stop/guard lock before POST leaves
              // the browser aborts cleanly!
              const formResponseUrlMatcher = (url: URL) =>
                isMatchingFormResponseUrl(url.href, formId, allowLocalTestOrigin);
              const formResponseRouteHandler = async (route: Route) => {
                try {
                  const req = route.request();
                  if (
                    req.method().toUpperCase() === "POST" &&
                    isMatchingFormResponseUrl(req.url(), formId, allowLocalTestOrigin)
                  ) {
                    if (isQueueEmergencyStopped(startEpoch)) {
                      abortedBeforeNetworkDispatch = true;
                      abortBeforeNetworkDispatchReason =
                        "Đã dừng khẩn cấp bởi giáo viên ngay trước khi gói tin formResponse rời trình duyệt.";
                      await route.abort("aborted");
                      return;
                    }
                    const liveGuard = checkOutboundDispatchGuard(undefined, guardPathOpts);
                    if (!liveGuard.allowed) {
                      abortedBeforeNetworkDispatch = true;
                      abortBeforeNetworkDispatchReason = `[OUTBOUND_DISPATCH_LOCKED] ${liveGuard.reason}`;
                      await route.abort("aborted");
                      return;
                    }
                  }
                  await route.continue();
                } catch {
                  // ignore route handler errors if page closed
                }
              };
              await page.route(formResponseUrlMatcher, formResponseRouteHandler);

              try {
              // Final stop check IMMEDIATELY before atomic SUBMITTING + watermark advance + click (ZERO awaits after this!)
              if (isQueueEmergencyStopped(startEpoch)) {
                googleFormRepo.finalizeSubmission({
                  submissionUuid: sub.submissionUuid,
                  status: "CANCELLED_NOT_STARTED",
                  message: "Đã dừng khẩn cấp bởi giáo viên ngay trước khi bấm Gửi.",
                });
                abortBatchAfterRow = true;
                abortReasonForRemaining = "Đã dừng khẩn cấp bởi giáo viên.";
                break rowScope;
              }

              // Final outbound_dispatch_guard check IMMEDIATELY before atomic SUBMITTING + watermark advance + click!
              const preSubmitGuard = checkOutboundDispatchGuard(undefined, guardPathOpts);
              if (!preSubmitGuard.allowed) {
                const lockMsg = `[OUTBOUND_DISPATCH_LOCKED] ${preSubmitGuard.reason}`;
                googleFormRepo.finalizeSubmission({
                  submissionUuid: sub.submissionUuid,
                  status: "CANCELLED_NOT_STARTED",
                  message: lockMsg,
                });
                taskQueue.log({
                  jobId: `gf-batch-${batchId}`,
                  jobType: "GOOGLE_FORM_SUBMIT",
                  classId: sub.actualClassCode,
                  level: "WARN",
                  message: `[${i + 1}/${createdSubmissions.length}] Lớp ${sub.actualClassCode}: dừng ngay trước khi bấm Gửi do outbound_dispatch_guard=${preSubmitGuard.status}.`,
                });
                abortBatchAfterRow = true;
                abortReasonForRemaining = lockMsg;
                break rowScope;
              }
              wasGuardAllowedBeforeSubmitting =
                preSubmitGuard.allowed &&
                preSubmitGuard.status === "ALLOWED" &&
                preSubmitGuard.state !== null &&
                !preSubmitGuard.state.locked;

              // Register in-process active tracker & perform atomic Tier-3 `SUBMITTING` transition BEFORE clicking Submit
              markGoogleFormSubmissionActiveInProcess(sub.submissionUuid, true);
              markedSubmissionActive = true;
              const trans = googleFormRepo.transitionSubmissionToSubmitting(sub.submissionUuid);
              if (!trans.ok) {
                const prefix =
                  trans.code === "DUPLICATE_LOCKED_SUBMISSION"
                    ? "[SKIPPED_DUPLICATE]"
                    : `[${trans.code}]`;
                googleFormRepo.finalizeSubmission({
                  submissionUuid: sub.submissionUuid,
                  status: "FAILED",
                  httpStatus: null,
                  confirmationMatched: false,
                  message: `${prefix} ${trans.error}`,
                  screenshotPath: null,
                });
                taskQueue.log({
                  jobId: `gf-batch-${batchId}`,
                  jobType: "GOOGLE_FORM_SUBMIT",
                  classId: sub.actualClassCode,
                  level: "WARN",
                  message: `[${i + 1}/${createdSubmissions.length}] Lớp ${sub.actualClassCode}: bỏ qua trước khi bấm Gửi (${trans.code}).`,
                });
                break rowScope;
              }

              // ITEM #4 (P1): Strict fail-closed outbound_dispatch_guard watermark write + read-back BEFORE clicking Submit!
              try {
                advanceProductionGuardWatermarkOrThrow({
                  dataDirOverride: params.dataDirOverride,
                  injectFailureForTest: params.injectGuardWriteFailureForTest,
                });
              } catch (guardWriteErr) {
                const guardFailMsg = `[OUTBOUND_GUARD_WRITE_FAILED] Không thể lưu/xác minh mốc bảo vệ outbound_dispatch_guard.json trước khi bấm Gửi (${sanitizeErrorMessage(guardWriteErr)}). Đã dừng an toàn (0 lần nộp).`;
                googleFormRepo.finalizeSubmission({
                  submissionUuid: sub.submissionUuid,
                  status: "FAILED",
                  httpStatus: null,
                  confirmationMatched: false,
                  message: guardFailMsg,
                  screenshotPath: null,
                });
                taskQueue.log({
                  jobId: `gf-batch-${batchId}`,
                  jobType: "GOOGLE_FORM_SUBMIT",
                  classId: sub.actualClassCode,
                  level: "ERROR",
                  message: `[${i + 1}/${createdSubmissions.length}] Lớp ${sub.actualClassCode}: FAILED (OUTBOUND_GUARD_WRITE_FAILED trước khi bấm Gửi).`,
                });
                abortBatchAfterRow = true;
                abortReasonForRemaining = guardFailMsg;
                break rowScope;
              }

              // Intercept exact `formResponse` HTTP response for approved `formId`
              formResponseObserved = false;
              let formResponseHttpStatus: number | null = null;
              let networkFailedAfterSubmit = false;

              const onResponse = (response: { url: () => string; status: () => number; request: () => { method: () => string } }) => {
                try {
                  if (response.request().method().toUpperCase() !== "POST") return;
                  if (isMatchingFormResponseUrl(response.url(), formId, allowLocalTestOrigin)) {
                    formResponseObserved = true;
                    formResponseHttpStatus = response.status();
                  }
                } catch {
                  // ignore listener errors
                }
              };

              const onRequestFailed = (request: { url: () => string; method: () => string }) => {
                try {
                  if (request.method().toUpperCase() !== "POST") return;
                  if (isMatchingFormResponseUrl(request.url(), formId, allowLocalTestOrigin)) {
                    if (!abortedBeforeNetworkDispatch) {
                      networkFailedAfterSubmit = true;
                    }
                  }
                } catch {
                  // ignore listener errors
                }
              };

              page.on("response", onResponse);
              page.on("requestfailed", onRequestFailed);

              try {
                submitClicked = true;
                await submitBtn.click({ force: true, timeout: 10000 });

                // Wait for BOTH Proof A (HTTP 2xx formResponse) AND Proof B (genuine confirmation screen)
                const confirmTimeoutMs =
                  typeof params.confirmationTimeoutMs === "number" &&
                  params.confirmationTimeoutMs >= 500
                    ? params.confirmationTimeoutMs
                    : DEFAULT_CONFIRMATION_TIMEOUT_MS;
                const deadlineMs = Date.now() + confirmTimeoutMs;

                let domConfirmation: {
                  confirmed: boolean;
                  reason: string;
                  loginRedirect?: boolean;
                  captchaDetected?: boolean;
                } = {
                  confirmed: false,
                  reason: "Hết thời gian chờ màn hình xác nhận sau khi bấm Gửi.",
                };

                while (Date.now() < deadlineMs) {
                  if (abortedBeforeNetworkDispatch && !formResponseObserved) {
                    break;
                  }

                  domConfirmation = await checkGenuineConfirmationScreen({
                    page,
                    approvedFormId: formId,
                    allowLocalTestOrigin,
                  });

                  const http2xx =
                    formResponseObserved &&
                    formResponseHttpStatus !== null &&
                    formResponseHttpStatus >= 200 &&
                    formResponseHttpStatus < 300 &&
                    !networkFailedAfterSubmit;

                  if (http2xx && domConfirmation.confirmed) {
                    break;
                  }
                  if (domConfirmation.loginRedirect || domConfirmation.captchaDetected) {
                    break;
                  }
                  if (abortedBeforeNetworkDispatch && !formResponseObserved) {
                    break;
                  }
                  if (networkFailedAfterSubmit) {
                    // Brief grace wait in case browser errored immediately
                    await sleep(200);
                    break;
                  }
                  await sleep(120);
                }

                // ITEM #2c: Pre-dispatch route abort with 0 formResponse observed -> CANCELLED_NOT_STARTED + safe watermark resync
                if (abortedBeforeNetworkDispatch && !formResponseObserved) {
                  const cancelReason =
                    abortBeforeNetworkDispatchReason ||
                    "Đã chặn gói tin formResponse trước khi rời trình duyệt.";
                  googleFormRepo.finalizeSubmission({
                    submissionUuid: sub.submissionUuid,
                    status: "CANCELLED_NOT_STARTED",
                    httpStatus: null,
                    confirmationMatched: false,
                    message: cancelReason,
                    screenshotPath: null,
                  });
                  resyncFormWatermarkAfterPreDispatchAbort({
                    wasGuardAllowedBeforeSubmitting,
                    submissionUuid: sub.submissionUuid,
                    dataDirOverride: params.dataDirOverride,
                  });
                  taskQueue.log({
                    jobId: `gf-batch-${batchId}`,
                    jobType: "GOOGLE_FORM_SUBMIT",
                    classId: sub.actualClassCode,
                    level: "WARN",
                    message: `[${i + 1}/${createdSubmissions.length}] Lớp ${sub.actualClassCode}: CANCELLED_NOT_STARTED (đã chặn gói tin trước khi rời trình duyệt).`,
                  });
                  abortBatchAfterRow = true;
                  abortReasonForRemaining = cancelReason;
                  break rowScope;
                }

                // Capture post-submit screen evidence (non-fatal)
                try {
                  const postShot = await page.screenshot({ fullPage: false });
                  if (isValidPngBuffer(postShot)) {
                    capturedScreenshots.push(postShot);
                  }
                } catch {
                  // non-fatal
                }

                const screenshotPath = await saveEvidenceScreenshotSafe({
                  context,
                  buffers: capturedScreenshots,
                  dataDirOverride: params.dataDirOverride,
                  injectFailureForTest: params.screenshotFailureInjectForTest,
                });

                const proofA =
                  formResponseObserved &&
                  formResponseHttpStatus !== null &&
                  formResponseHttpStatus >= 200 &&
                  formResponseHttpStatus < 300 &&
                  !networkFailedAfterSubmit;
                const proofB = domConfirmation.confirmed;

                if (proofA && proofB) {
                  googleFormRepo.finalizeSubmission({
                    submissionUuid: sub.submissionUuid,
                    status: "SUCCESS",
                    httpStatus: formResponseHttpStatus,
                    confirmationMatched: true,
                    message: `Nộp thành công (HTTP ${formResponseHttpStatus}, ${domConfirmation.reason})`,
                    screenshotPath,
                  });
                  taskQueue.log({
                    jobId: `gf-batch-${batchId}`,
                    jobType: "GOOGLE_FORM_SUBMIT",
                    classId: sub.actualClassCode,
                    level: "INFO",
                    message: `[${i + 1}/${createdSubmissions.length}] Lớp ${sub.actualClassCode}: SUCCESS (HTTP ${formResponseHttpStatus}).`,
                  });
                } else {
                  const unknownReasonParts: string[] = [];
                  if (domConfirmation.loginRedirect) {
                    unknownReasonParts.push("[LOGIN_REQUIRED]");
                  }
                  if (domConfirmation.captchaDetected) {
                    unknownReasonParts.push("[CAPTCHA_BLOCKED]");
                  }
                  if (networkFailedAfterSubmit) {
                    unknownReasonParts.push("Đứt kết nối mạng sau khi bấm Gửi.");
                  } else if (!proofA) {
                    unknownReasonParts.push(
                      formResponseObserved
                        ? `Phản hồi formResponse trả HTTP ${formResponseHttpStatus} (không phải 2xx).`
                        : "Không ghi nhận phản hồi HTTP 2xx từ formResponse của biểu mẫu."
                    );
                  }
                  if (!proofB) {
                    unknownReasonParts.push(domConfirmation.reason);
                  }

                  googleFormRepo.finalizeSubmission({
                    submissionUuid: sub.submissionUuid,
                    status: "UNKNOWN",
                    httpStatus: formResponseHttpStatus,
                    confirmationMatched: false,
                    message: `${unknownReasonParts.join(" ")} Đã khóa chống nộp trùng, cần đối chiếu thủ công.`,
                    screenshotPath,
                  });
                  taskQueue.log({
                    jobId: `gf-batch-${batchId}`,
                    jobType: "GOOGLE_FORM_SUBMIT",
                    classId: sub.actualClassCode,
                    level: "WARN",
                    message: `[${i + 1}/${createdSubmissions.length}] Lớp ${sub.actualClassCode}: UNKNOWN (khóa chờ đối chiếu).`,
                  });

                  if (domConfirmation.loginRedirect) {
                    abortBatchAfterRow = true;
                    abortReasonForRemaining =
                      "[LOGIN_REQUIRED] Dừng lô do chuyển hướng đăng nhập Google sau khi nộp.";
                  } else if (domConfirmation.captchaDetected) {
                    abortBatchAfterRow = true;
                    abortReasonForRemaining =
                      "[CAPTCHA_BLOCKED] Dừng lô do xuất hiện CAPTCHA sau khi bấm Gửi.";
                  }
                }
              } finally {
                page.off("response", onResponse);
                page.off("requestfailed", onRequestFailed);
              }
              } finally {
                await page.unroute(formResponseUrlMatcher, formResponseRouteHandler).catch(() => {});
              }
            } catch (err) {
              if (abortedBeforeNetworkDispatch && !formResponseObserved) {
                const cancelReason =
                  abortBeforeNetworkDispatchReason ||
                  "Đã chặn gói tin formResponse trước khi rời trình duyệt.";
                googleFormRepo.finalizeSubmission({
                  submissionUuid: sub.submissionUuid,
                  status: "CANCELLED_NOT_STARTED",
                  httpStatus: null,
                  confirmationMatched: false,
                  message: cancelReason,
                  screenshotPath: null,
                });
                resyncFormWatermarkAfterPreDispatchAbort({
                  wasGuardAllowedBeforeSubmitting,
                  submissionUuid: sub.submissionUuid,
                  dataDirOverride: params.dataDirOverride,
                });
                abortBatchAfterRow = true;
                abortReasonForRemaining = cancelReason;
              } else if (submitClicked) {
                // Submit was ALREADY clicked -> MUST record UNKNOWN and stay locked!
                googleFormRepo.finalizeSubmission({
                  submissionUuid: sub.submissionUuid,
                  status: "UNKNOWN",
                  httpStatus: null,
                  confirmationMatched: false,
                  message: `Lỗi phát sinh sau khi bấm Gửi (${sanitizeErrorMessage(err)}). Đã khóa UNKNOWN chờ đối chiếu thủ công.`,
                });
                taskQueue.log({
                  jobId: `gf-batch-${batchId}`,
                  jobType: "GOOGLE_FORM_SUBMIT",
                  classId: sub.actualClassCode,
                  level: "WARN",
                  message: `[${i + 1}/${createdSubmissions.length}] Lớp ${sub.actualClassCode}: UNKNOWN (ngoại lệ sau bấm Gửi).`,
                });
              } else if (err instanceof FormPreSubmitBlockError) {
                if (err.blockCode === "QUEUE_STOPPED") {
                  googleFormRepo.finalizeSubmission({
                    submissionUuid: sub.submissionUuid,
                    status: "CANCELLED_NOT_STARTED",
                    message: err.message,
                  });
                  abortBatchAfterRow = true;
                  abortReasonForRemaining = err.message;
                } else {
                  googleFormRepo.finalizeSubmission({
                    submissionUuid: sub.submissionUuid,
                    status: "FAILED",
                    httpStatus: null,
                    confirmationMatched: false,
                    message: err.message,
                  });
                  taskQueue.log({
                    jobId: `gf-batch-${batchId}`,
                    jobType: "GOOGLE_FORM_SUBMIT",
                    classId: sub.actualClassCode,
                    level: "ERROR",
                    message: `[${i + 1}/${createdSubmissions.length}] Lớp ${sub.actualClassCode}: FAILED (${err.blockCode}).`,
                  });
                  if (err.abortRemainingBatch) {
                    abortBatchAfterRow = true;
                    abortReasonForRemaining = err.message;
                  }
                }
              } else {
                googleFormRepo.finalizeSubmission({
                  submissionUuid: sub.submissionUuid,
                  status: "FAILED",
                  httpStatus: null,
                  confirmationMatched: false,
                  message: `[FORM_ERROR] ${sanitizeErrorMessage(err)}`,
                });
                taskQueue.log({
                  jobId: `gf-batch-${batchId}`,
                  jobType: "GOOGLE_FORM_SUBMIT",
                  classId: sub.actualClassCode,
                  level: "ERROR",
                  message: `[${i + 1}/${createdSubmissions.length}] Lớp ${sub.actualClassCode}: FAILED (lỗi trước khi bấm Gửi).`,
                });
              }
            } finally {
              if (markedSubmissionActive) {
                markGoogleFormSubmissionActiveInProcess(sub.submissionUuid, false);
              }
              if (context) {
                await context.close().catch(() => {});
              }
            }

            if (abortBatchAfterRow) {
              googleFormRepo.markPendingRowsCancelledNotStarted(
                batchId,
                abortReasonForRemaining || "Lô nộp Form đã được dừng an toàn."
              );
              break;
            }

            // Stop-aware inter-student pacing delay (default 1500ms only on real production runs)
            const effectiveInterDelayMs =
              typeof params.interStudentDelayMs === "number" &&
              Number.isFinite(params.interStudentDelayMs) &&
              params.interStudentDelayMs >= 0
                ? Math.min(15_000, Math.floor(params.interStudentDelayMs))
                : executionMode === "production" && !allowLocalTestOrigin
                  ? 1500
                  : 0;
            if (effectiveInterDelayMs > 0 && i < createdSubmissions.length - 1) {
              const delayEnd = Date.now() + effectiveInterDelayMs;
              let stoppedDuringDelay = false;
              while (Date.now() < delayEnd) {
                if (isQueueEmergencyStopped(startEpoch)) {
                  stoppedDuringDelay = true;
                  break;
                }
                await sleep(Math.min(100, Math.max(10, delayEnd - Date.now())));
              }
              if (stoppedDuringDelay) {
                googleFormRepo.markPendingRowsCancelledNotStarted(
                  batchId,
                  "Đã dừng khẩn cấp bởi giáo viên trong khoảng nghỉ giữa các học viên."
                );
                break;
              }
            }
          }
        }
      } catch (outerErr) {
        // Browser launch failure before any submit -> mark pending rows FAILED cleanly
        const msg = `[BROWSER_LAUNCH_ERROR] ${sanitizeErrorMessage(outerErr)}`;
        const pendingSubs = googleFormRepo.listSubmissions({
          batchId,
          includeHidden: true,
          status: "PENDING",
          limit: MAX_GOOGLE_FORM_STUDENTS_PER_BATCH + 10,
        });
        for (const ps of pendingSubs) {
          googleFormRepo.finalizeSubmission({
            submissionUuid: ps.submissionUuid,
            status: "FAILED",
            message: msg,
          });
        }
        taskQueue.log({
          jobId: `gf-batch-${batchId}`,
          jobType: "GOOGLE_FORM_SUBMIT",
          level: "ERROR",
          message: `Lỗi khởi tạo trình duyệt sạch cho batch=${batchId}: ${msg}`,
        });
      } finally {
        if (browser) {
          await browser.close().catch(() => {});
        }
      }

      const finalSubs = googleFormRepo.listSubmissions({
        batchId,
        includeHidden: true,
        limit: MAX_GOOGLE_FORM_STUDENTS_PER_BATCH + 10,
        order: "asc",
      });
      const finalBatchStatus = computeGoogleFormBatchStatusFromRows(finalSubs);
      const completedCount = finalSubs.filter(
        (s) => s.status !== "PENDING" && s.status !== "SUBMITTING"
      ).length;

      const updatedBatch =
        googleFormRepo.updateBatchStatus({
          batchId,
          status: finalBatchStatus,
          completedRows: completedCount,
          finishedAt: new Date().toISOString(),
        }) ?? created.batch;

      if (finalBatchStatus === "CANCELLED") {
        googleFormRepo.releaseRequestKeyForCancelledBatch(batchId);
      }

      if (executionMode === "production") {
        bumpProductionGuardWatermarkBestEffort(params.dataDirOverride);
      }

      taskQueue.log({
        jobId: `gf-batch-${batchId}`,
        jobType: "GOOGLE_FORM_SUBMIT",
        level: "INFO",
        message: `Kết thúc lô Google Form batch=${batchId}: status=${finalBatchStatus}, completed=${completedCount}/${finalSubs.length}.`,
      });

      return { batch: updatedBatch, submissions: finalSubs };
      } finally {
        stopAndReleaseBatchLease();
        markGoogleFormBatchActiveInProcess(batchId, false);
      }
    },
  });

  // P1-1: Unified cleanup helper shared by BOTH async (`!shouldWait`) and awaited (`shouldWait`) paths
  // so Stop Bot (`stopQueue()`) / `clearQueue()` never orphans a queued batch in APPROVED / PENDING.
  const finalizeRejectedQueuedBatch = (
    err: unknown
  ): { batch: GoogleFormBatchRecord; submissions: GoogleFormSubmissionRecord[] } => {
    stopAndReleaseBatchLease();
    const cleanReason = sanitizeErrorMessage(err);
    googleFormRepo.markPendingRowsCancelledNotStarted(batchId, cleanReason);
    const finalSubs = googleFormRepo.listSubmissions({
      batchId,
      includeHidden: true,
      limit: MAX_GOOGLE_FORM_STUDENTS_PER_BATCH + 10,
      order: "asc",
    });
    const finalBatchStatus = computeGoogleFormBatchStatusFromRows(finalSubs);
    const completedCount = finalSubs.filter(
      (s) => s.status !== "PENDING" && s.status !== "SUBMITTING"
    ).length;
    const updatedBatch =
      googleFormRepo.updateBatchStatus({
        batchId,
        status: finalBatchStatus,
        completedRows: completedCount,
        finishedAt: new Date().toISOString(),
      }) ?? created.batch;

    if (finalBatchStatus === "CANCELLED") {
      googleFormRepo.releaseRequestKeyForCancelledBatch(batchId);
    }

    return { batch: updatedBatch, submissions: finalSubs };
  };

  const shouldWait = params.waitForCompletion !== false;
  if (!shouldWait) {
    // Prevent unhandled rejection AND clean up cancelled queued batches for polling callers
    executionPromise.catch((err) => {
      try {
        const cleaned = finalizeRejectedQueuedBatch(err);
        taskQueue.log({
          jobId: `gf-batch-${batchId}`,
          jobType: "GOOGLE_FORM_SUBMIT",
          level: "WARN",
          message: `Hủy lô Google Form đang chờ trong hàng đợi batch=${batchId}: status=${cleaned.batch.status} (${sanitizeErrorMessage(err)}).`,
        });
      } catch (cleanupErr) {
        taskQueue.log({
          jobId: `gf-batch-${batchId}`,
          jobType: "GOOGLE_FORM_SUBMIT",
          level: "ERROR",
          message: `Lỗi dọn dẹp lô Google Form batch=${batchId}: ${sanitizeErrorMessage(cleanupErr)}`,
        });
      }
    });

    return {
      ok: true,
      batch: toGoogleFormBatchDto(created.batch),
      submissions: createdSubmissions.map(toGoogleFormSubmissionDto),
      replayed: false,
      queued: true,
    };
  }

  try {
    const done = await executionPromise;
    return {
      ok: true,
      batch: toGoogleFormBatchDto(done.batch),
      submissions: done.submissions.map(toGoogleFormSubmissionDto),
      replayed: false,
      queued: false,
    };
  } catch (err) {
    const cleaned = finalizeRejectedQueuedBatch(err);
    return {
      ok: true,
      batch: toGoogleFormBatchDto(cleaned.batch),
      submissions: cleaned.submissions.map(toGoogleFormSubmissionDto),
      replayed: false,
      queued: false,
    };
  }
}
