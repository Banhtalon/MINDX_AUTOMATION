import type { Page, Locator } from "playwright";
import { BrowserManager } from "./browser-manager";
import { authService, isLoginHostOrPath, parseUrlParts } from "./auth";
import { LmsHelpers } from "./lms-helpers";
import { SELECTORS } from "./selectors";
import { createNetworkInterceptor } from "./network-interceptor";
import {
  classSessionRepo,
  studentRepo,
  jobLogRepo,
  getDb,
  calculateSha256 as _calculateSha256,
  computeSession14EvalHash as _computeSession14EvalHash,
  extractCheckpointCoreSnapshotHash as _extractCheckpointCoreSnapshotHash,
  verifyCheckpointSnapshotHash as _verifyCheckpointSnapshotHash,
  session14EvalRepo as _session14EvalRepo,
  type ClassSessionRecord,
  type StudentRecord,
} from "../db/sqlite";
import {
  doesClassCodeMatchCourseCode as _doesClassCodeMatchCourseCode,
  getClassSyllabusOverrides as _getClassSyllabusOverridesSync,
  getCoursesSyllabus,
  getRunningClasses,
  isSyllabusContentPendingVerification as _isSyllabusPendingSync,
  resolveCourseSyllabusForClass as _resolveCourseSyllabusSync,
  saveRunningClasses,
  saveLmsClassIdMapping as _saveLmsClassIdMapping,
  saveLmsClassIdMappingsBatch as _saveLmsClassIdMappingsBatch,
  type RunningClassItem,
} from "../db/json-config";
import { config } from "../config";
import {
  extractLmsClassIdFromDrawerUrl as _extractLmsClassIdFromDrawerUrl,
  isValidLmsClassCode as _isValidLmsClassCode,
  isValidLmsClassObjectId as _isValidLmsClassObjectId,
} from "../lms/lms-class-url";
import {
  resolveKnownLmsClassId as _resolveKnownLmsClassId,
} from "../lms/lms-class-id-store";
import { stripLmsHtmlToDisplayLines } from "../lms/html-text-normalizer";
import {
  lmsHttpClient as _lmsHttpClient,
  isLmsApiReadEnabled as _isLmsApiReadEnabled,
  isLmsAuthFailureError as _isLmsAuthFailureErrorSync,
  isLmsTransientAuthError as _isLmsTransientAuthErrorSync,
  isQueueStoppedError as _isQueueStoppedErrorSync,
  paceLmsBatchRequest as _paceLmsBatchRequestSync,
} from "../lms/lms-http-client";
import { redactSecrets as _redactSecretsSync } from "../security/secret-redactor";
import { ensureQueueNotStopped as _ensureQueueNotStoppedSync } from "../teaching/teaching-http-client";
import { toVietnameseUpperSlug as _toVietnameseUpperSlug } from "../utils/vietnamese-match";
import { isSaveCommentsSessionRunning } from "../queue/task-queue";
import {
  COMPETENCY_KEYS,
  buildUniformCompetencySourceByKey,
  extractLmsCheckpointFromCommentByAreas,
  formatCheckpointScoreHeaderLine,
  getCompetencyKeysForClassPure,
  isCheckpointScoreEquivalentToLiveLms,
  isLegoRoboticsClassCodePure,
  isPlaceholderLmsComment,
  parseCheckpointDataJson,
  resolveCheckpointStageForSession,
  upsertCheckpointHeaderIntoFinalText,
} from "../checkpoint/checkpoint-competency";
import {
  detectSubstituteFromLmsSlots as _detectSubstituteFromLmsSlots,
  doesAccountIdentityMatch as _doesAccountIdentityMatch,
  inspectSubstituteStoreForClass as _inspectSubstituteStoreForClass,
  inspectTeacherVerifiedClassesForClass as _inspectTeacherVerifiedClassesForClass,
  isClassOwnershipUnverifiedForActiveAccount as _isClassOwnershipUnverifiedForActiveAccount,
  matchesActiveTeacherRecordStrict as _matchesActiveTeacherRecordStrict,
  matchesTeacherIdentifierStrict as _matchesTeacherIdentifierStrict,
  normalizeTeacherUsername as _normalizeTeacherUsername,
  recordLmsTeacherIdForActiveAccount as _recordLmsTeacherIdForActiveAccount,
  recordLmsVerifiedClassesForActiveAccount as _recordLmsVerifiedClassesForActiveAccount,
  resolveActiveTeacherAccountIdentity as _resolveActiveTeacherAccountIdentity,
  revokeAutoVerifiedOwnershipForActiveAccount as _revokeAutoVerifiedOwnershipForActiveAccount,
  upsertAutoDetectedSubstituteClass as _upsertAutoDetectedSubstituteClass,
} from "../classes/substitute-classes";

const safeCompetencyKeysSync =
  typeof COMPETENCY_KEYS !== "undefined" && Array.isArray(COMPETENCY_KEYS) && COMPETENCY_KEYS.length === 9
    ? COMPETENCY_KEYS
    : ([
        "knowledgeSelfStudy",
        "knowledgeInClass",
        "skillCommunication",
        "skillComputerUse",
        "skillProblemSolving",
        "skillCreativity",
        "skillComputational",
        "attitudeHomework",
        "attitudeInClass",
      ] as const);

const safeGetCompetencyKeysSync =
  typeof getCompetencyKeysForClassPure === "function"
    ? getCompetencyKeysForClassPure
    : () => [...safeCompetencyKeysSync];

const safeIsLegoRoboticsSync = (code?: string | null): boolean => {
  if (typeof isLegoRoboticsClassCodePure === "function") {
    return isLegoRoboticsClassCodePure(code);
  }
  const clean = String(code || "").trim().toUpperCase();
  if (!clean) return false;
  return (
    /(?:^|[-_\s])(?:KIND[-_\s]*ROB[A-Z0-9]*|ROB[46](?:[BAI][A-Z0-9]*|\+)?|LEGO[A-Z0-9]*|KIRO[A-Z0-9]*)(?=$|[-_\s])/i.test(
      clean
    ) || /(?:RBT|ROBOTICS)\s*[46]\+/i.test(clean)
  );
};

function getSafeClassSyllabusOverridesSync(): Record<string, string> {
  try {
    return typeof _getClassSyllabusOverridesSync === "function"
      ? _getClassSyllabusOverridesSync() || {}
      : {};
  } catch {
    return {};
  }
}

function isSyllabusSessionPendingSync(course?: any, sess?: any): boolean {
  if (typeof _isSyllabusPendingSync === "function") {
    return _isSyllabusPendingSync(course, sess);
  }
  return (
    String(course?.contentStatus || "").toUpperCase() === "PENDING_VERIFICATION" ||
    String(sess?.contentStatus || "").toUpperCase() === "PENDING_VERIFICATION"
  );
}

function matchCourseSyllabusStrictSync<T extends { courseCode?: string }>(
  classCodeRaw: string,
  syllabusList: readonly T[]
): T | undefined {
  const cleanClass = String(classCodeRaw || "").trim().toUpperCase();
  if (!cleanClass || !Array.isArray(syllabusList) || syllabusList.length === 0) {
    return undefined;
  }
  if (typeof _resolveCourseSyllabusSync === "function") {
    const overrides = getSafeClassSyllabusOverridesSync();
    const res = _resolveCourseSyllabusSync(cleanClass, syllabusList as any[], overrides);
    return (res.course as unknown as T) || undefined;
  }
  const isClassLego = safeIsLegoRoboticsSync(cleanClass);
  const sorted = [...syllabusList].sort(
    (a, b) => String(b?.courseCode || "").length - String(a?.courseCode || "").length
  );
  return sorted.find((c) => {
    const cleanCourse = String(c?.courseCode || "").trim().toUpperCase();
    if (!cleanCourse) return false;
    if (isClassLego && !safeIsLegoRoboticsSync(cleanCourse)) return false;
    if (typeof _doesClassCodeMatchCourseCode === "function") {
      return _doesClassCodeMatchCourseCode(cleanClass, cleanCourse);
    }
    if (cleanClass === cleanCourse) return true;
    const escaped = cleanCourse.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const tokenRe = new RegExp(`^${escaped}(?:$|\\d+$)`);
    return cleanClass
      .split(/[^A-Z0-9]+/)
      .filter(Boolean)
      .some((seg) => tokenRe.test(seg));
  });
}

const safeResolveCheckpointStage =
  typeof resolveCheckpointStageForSession === "function"
    ? resolveCheckpointStageForSession
    : () => ({ isCheckpoint: false, isRobotics: false, cpStage: null });
const safeExtractLmsCheckpoint =
  typeof extractLmsCheckpointFromCommentByAreas === "function"
    ? extractLmsCheckpointFromCommentByAreas
    : () => ({
        theoryScore: null,
        practiceScore: null,
        theoryQuestionResults: null,
        competencyScores: null,
        competencyAverage: null,
        hasAnyRate: false,
        contentText: "",
      });
const safeIsPlaceholderLmsComment =
  typeof isPlaceholderLmsComment === "function" ? isPlaceholderLmsComment : () => false;
const safeParseCheckpointData =
  typeof parseCheckpointDataJson === "function" ? parseCheckpointDataJson : () => null;
const safeFormatCheckpointHeaderSync =
  typeof formatCheckpointScoreHeaderLine === "function"
    ? formatCheckpointScoreHeaderLine
    : () => "";
const safeUpsertCheckpointHeaderSync =
  typeof upsertCheckpointHeaderIntoFinalText === "function"
    ? upsertCheckpointHeaderIntoFinalText
    : (t: string) => t;
const safeExtractCpCoreHash =
  typeof _extractCheckpointCoreSnapshotHash === "function"
    ? _extractCheckpointCoreSnapshotHash
    : null;
const safeVerifyCpSnapshotHash =
  typeof _verifyCheckpointSnapshotHash === "function"
    ? _verifyCheckpointSnapshotHash
    : null;
const safeBuildUniformCompSourceByKey =
  typeof buildUniformCompetencySourceByKey === "function"
    ? buildUniformCompetencySourceByKey
    : null;
const safeIsCpScoreEquivLiveSync =
  typeof isCheckpointScoreEquivalentToLiveLms === "function"
    ? isCheckpointScoreEquivalentToLiveLms
    : (
        live: number | null | undefined,
        stored: number | null | undefined,
        opts?: { allowLegacy1dpRounding?: boolean }
      ): boolean => {
        if (typeof live !== "number" || typeof stored !== "number") {
          return (live === null || live === undefined) && (stored === null || stored === undefined);
        }
        if (Math.abs(live - stored) <= 0.011) return true;
        if (!opts?.allowLegacy1dpRounding) return false;
        const storedIs1dp = Math.abs(stored * 10 - Math.round(stored * 10)) <= 1e-6;
        const liveHas2nd = Math.abs(live * 10 - Math.round(live * 10)) > 0.001;
        return storedIs1dp && liveHas2nd && Math.abs(Math.round(live * 10) / 10 - stored) <= 0.001;
      };
const getSafeSyllabusListSync = () => {
  try {
    return typeof getCoursesSyllabus === "function" ? getCoursesSyllabus() || [] : [];
  } catch {
    return [];
  }
};

const toVietnameseUpperSlug =
  typeof _toVietnameseUpperSlug === "function"
    ? _toVietnameseUpperSlug
    : (console as any).__mindxVietnameseMatch?.toVietnameseUpperSlug;

const saveLmsClassIdMapping =
  typeof _saveLmsClassIdMapping === "function" ? _saveLmsClassIdMapping : () => {};
const saveLmsClassIdMappingsBatch =
  typeof _saveLmsClassIdMappingsBatch === "function"
    ? _saveLmsClassIdMappingsBatch
    : () => {};
const extractLmsClassIdFromDrawerUrl =
  typeof _extractLmsClassIdFromDrawerUrl === "function"
    ? _extractLmsClassIdFromDrawerUrl
    : () => null;
const isValidLmsClassCode =
  typeof _isValidLmsClassCode === "function"
    ? _isValidLmsClassCode
    : (raw: unknown) => /^[A-Z0-9][A-Z0-9_-]{1,63}$/.test(String(raw ?? "").trim().toUpperCase());
const isValidLmsClassObjectId =
  typeof _isValidLmsClassObjectId === "function"
    ? _isValidLmsClassObjectId
    : (raw: unknown) => /^[a-zA-Z0-9_-]{8,64}$/.test(String(raw ?? "").trim());
const resolveKnownLmsClassId =
  typeof _resolveKnownLmsClassId === "function"
    ? _resolveKnownLmsClassId
    : () => ({ lmsClassId: null, source: "NONE" as const });
const safeIsLmsApiReadEnabled =
  typeof _isLmsApiReadEnabled === "function" ? _isLmsApiReadEnabled : () => false;
const safeIsQueueStoppedErrorSync =
  typeof _isQueueStoppedErrorSync === "function"
    ? _isQueueStoppedErrorSync
    : (e: unknown) => /QUEUE_STOPPED/i.test(e instanceof Error ? e.message : String(e ?? ""));
const safeIsLmsAuthFailureErrorSync =
  typeof _isLmsAuthFailureErrorSync === "function"
    ? _isLmsAuthFailureErrorSync
    : (e: unknown) => {
        if (!e || safeIsQueueStoppedErrorSync(e)) return false;
        const msg = e instanceof Error ? e.message : String(e ?? "");
        if (msg.includes("[Token Bootstrap Required]")) return false;
        return /\[Auth Error\]|\[Auth Role Mismatch\]|\[Auth Restore Error\]|USER_DISABLED|MFA_REQUIRED|CAPTCHA_REQUIRED|wrongLoginCredentials|INVALID_LOGIN_CREDENTIALS|Chưa cấu hình tài khoản|Sai tài khoản hoặc mật khẩu|Không thể xác thực LMS|Lỗi đăng nhập LMS|Đã gửi form đăng nhập\s+(?:LMS|TEACHING)\s+nhưng chưa phát hiện phiên thành công|yêu cầu xác thực 2 lớp/i.test(
          msg
        );
      };
const safeIsLmsTransientAuthErrorSync =
  typeof _isLmsTransientAuthErrorSync === "function"
    ? _isLmsTransientAuthErrorSync
    : (e: unknown) =>
        Boolean(
          e &&
            typeof e === "object" &&
            ((e as any).isTransientDirectAuthError === true ||
              (e as any).isTransientRefreshError === true)
        );
const safePaceLmsBatchRequestSync =
  typeof _paceLmsBatchRequestSync === "function"
    ? _paceLmsBatchRequestSync
    : async () => {};
const safeEnsureQueueNotStoppedSync =
  typeof _ensureQueueNotStoppedSync === "function"
    ? _ensureQueueNotStoppedSync
    : () => {};
const safeRedactSecretsSync =
  typeof _redactSecretsSync === "function"
    ? _redactSecretsSync
    : (v: unknown) => (v instanceof Error ? v.message : String(v ?? ""));

export const FINISHED_CLASS_GRACE_DAYS = 15;
export const DASHBOARD_FINISHED_CLASS_GRACE_DAYS = 7;
export const ONE_DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Checks whether a Finished class (e.g. `VT-JSB15`, `VT-C4K-PTA12`) has already
 * transitioned to its next-tier Running class (`B -> A/I` or `A -> I`, e.g. `VT-JSA15`, `VT-C4K-PTI12`).
 */
export function isFinishedClassSupersededByRunningSuccessor(
  finishedClassCode: string,
  activeRunningCodes: Iterable<string>
): boolean {
  const code = String(finishedClassCode || "").trim().toUpperCase();
  if (!code) return false;

  const match = code.match(
    /^(.*?(?:^|[-_])(?:JS|PT|CS|S|G|GM|PRE|ARM|SEMI))([BAI])(\d+)((?:[-_].*)?)$/i
  );
  if (!match) return false;

  const prefixTrack = match[1].toUpperCase();
  const tier = match[2].toUpperCase();
  const cohortRaw = match[3];
  const suffix = (match[4] || "").toUpperCase();

  const nextTiers =
    tier === "B" ? ["A", "I"] : tier === "A" ? ["I"] : [];
  if (nextTiers.length === 0) return false;

  const runningSet = new Set<string>();
  for (const r of activeRunningCodes) {
    const norm = String(r || "").trim().toUpperCase();
    if (norm) runningSet.add(norm);
  }
  if (runningSet.size === 0) return false;

  const cohortVariants = Array.from(
    new Set([
      cohortRaw,
      String(Number(cohortRaw)),
      String(Number(cohortRaw)).padStart(2, "0"),
    ])
  );

  for (const nextTier of nextTiers) {
    for (const cNum of cohortVariants) {
      const candidate = `${prefixTrack}${nextTier}${cNum}${suffix}`;
      if (runningSet.has(candidate)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Checks whether a class status string represents an actively running class (`Running` / `Active`).
 */
export function isConfirmedRunningStatus(rawStatus: unknown): boolean {
  const normalized = String(rawStatus ?? "")
    .trim()
    .toUpperCase();
  return normalized === "RUNNING" || normalized === "ACTIVE";
}

/**
 * Parses a date string (`DD/MM/YYYY`, `DD-MM-YYYY`, `YYYY-MM-DD`, `YYYY/MM/DD`, or `DD/MM/YY`)
 * into an end-of-day timestamp (`23:59:59.999` local time).
 */
export function parseClassDateToEndOfDayMs(rawDate?: string | null): number | null {
  const text = String(rawDate || "").trim();
  if (!text || text === "0000-00-00") return null;

  const buildValidatedEndOfDayMs = (year: number, month: number, day: number): number | null => {
    if (
      !Number.isInteger(year) ||
      !Number.isInteger(month) ||
      !Number.isInteger(day) ||
      year < 2020 ||
      year > 2100 ||
      month < 1 ||
      month > 12 ||
      day < 1 ||
      day > 31
    ) {
      return null;
    }
    const dt = new Date(year, month - 1, day, 23, 59, 59, 999);
    if (
      dt.getFullYear() !== year ||
      dt.getMonth() !== month - 1 ||
      dt.getDate() !== day
    ) {
      return null;
    }
    return dt.getTime();
  };

  // 1. Check anchored/word-bounded YYYY-MM-DD or YYYY/MM/DD first so 4-digit year prefix is never misread as 2-digit day
  const ymd = text.match(/(?:^|\b)(\d{4})[\/\-](\d{1,2})[\/\-](\d{1,2})(?:\b|$)/);
  if (ymd) {
    const year = parseInt(ymd[1], 10);
    const month = parseInt(ymd[2], 10);
    const day = parseInt(ymd[3], 10);
    return buildValidatedEndOfDayMs(year, month, day);
  }

  // 2. Check anchored/word-bounded DD/MM/YYYY, DD-MM-YYYY, or DD/MM/YY
  const dmy = text.match(/(?:^|\b)(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{2}|\d{4})(?:\b|$)/);
  if (dmy) {
    const day = parseInt(dmy[1], 10);
    const month = parseInt(dmy[2], 10);
    const yearRaw = dmy[3];
    const year = yearRaw.length === 2 ? 2000 + parseInt(yearRaw, 10) : parseInt(yearRaw, 10);
    return buildValidatedEndOfDayMs(year, month, day);
  }

  return null;
}

export function formatMsToDdMmYyyy(ms: number): string {
  const d = new Date(ms);
  const day = String(d.getDate()).padStart(2, "0");
  const month = String(d.getMonth() + 1).padStart(2, "0");
  const year = String(d.getFullYear());
  return `${day}/${month}/${year}`;
}

/**
 * Converts an LMS slot timestamp (UTC ISO string, offset ISO string, epoch ms/s, or plain `HH:MM(:SS)`)
 * into Vietnam (UTC+7) `HH:MM`, converting UTC to UTC+7 **exactly once** regardless of host OS timezone.
 */
export function formatLmsTimeToVnHHMM(raw: unknown): string {
  if (raw === null || raw === undefined || typeof raw === "boolean") return "";
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    const ms = raw > 1e12 ? raw : raw * 1000;
    const vnDate = new Date(ms + 7 * 60 * 60 * 1000);
    return `${String(vnDate.getUTCHours()).padStart(2, "0")}:${String(
      vnDate.getUTCMinutes()
    ).padStart(2, "0")}`;
  }
  const text = String(raw).trim();
  if (!text) return "";

  const plainMatch = text.match(/^(\d{1,2}):(\d{2})(?::\d{2})?$/);
  if (plainMatch) {
    const h = Number(plainMatch[1]);
    const m = Number(plainMatch[2]);
    if (h >= 0 && h <= 23 && m >= 0 && m <= 59) {
      return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
    }
    return "";
  }

  if (/^\d{10,13}$/.test(text)) {
    const num = Number(text);
    const ms = num > 1e12 ? num : num * 1000;
    const vnDate = new Date(ms + 7 * 60 * 60 * 1000);
    return `${String(vnDate.getUTCHours()).padStart(2, "0")}:${String(
      vnDate.getUTCMinutes()
    ).padStart(2, "0")}`;
  }

  if (/^\d{4}-\d{1,2}-\d{1,2}[T\s]\d{1,2}:\d{2}/.test(text)) {
    if (!/(?:Z|[+-]\d{2}:?\d{2})$/i.test(text)) {
      const localTimeMatch = text.match(/[T\s](\d{1,2}):(\d{2})/);
      if (localTimeMatch) {
        const h = Number(localTimeMatch[1]);
        const m = Number(localTimeMatch[2]);
        if (h >= 0 && h <= 23 && m >= 0 && m <= 59) {
          return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
        }
      }
      return "";
    }
    const ts = Date.parse(text);
    if (Number.isFinite(ts)) {
      const vnDate = new Date(ts + 7 * 60 * 60 * 1000);
      return `${String(vnDate.getUTCHours()).padStart(2, "0")}:${String(
        vnDate.getUTCMinutes()
      ).padStart(2, "0")}`;
    }
  }

  return "";
}

/**
 * Formats an LMS slot date into Vietnam (UTC+7) `DD/MM/YYYY` when given an ISO timestamp with explicit
 * timezone or epoch timestamp, avoiding UTC-date off-by-one drift near midnight.
 */
export function formatSlotDateToVnDdMmYyyy(
  rawDate: unknown,
  fallbackEndOfDayMs?: number | null
): string {
  if (typeof rawDate === "number" && Number.isFinite(rawDate) && rawDate > 0) {
    const ms = rawDate > 1e12 ? rawDate : rawDate * 1000;
    const vnDate = new Date(ms + 7 * 60 * 60 * 1000);
    const y = vnDate.getUTCFullYear();
    if (y >= 2020 && y <= 2100) {
      return `${String(vnDate.getUTCDate()).padStart(2, "0")}/${String(
        vnDate.getUTCMonth() + 1
      ).padStart(2, "0")}/${y}`;
    }
  }
  const text = String(rawDate ?? "").trim();
  if (/^\d{10,13}$/.test(text)) {
    const num = Number(text);
    const ms = num > 1e12 ? num : num * 1000;
    const vnDate = new Date(ms + 7 * 60 * 60 * 1000);
    const y = vnDate.getUTCFullYear();
    if (y >= 2020 && y <= 2100) {
      return `${String(vnDate.getUTCDate()).padStart(2, "0")}/${String(
        vnDate.getUTCMonth() + 1
      ).padStart(2, "0")}/${y}`;
    }
  }
  if (/^\d{4}-\d{1,2}-\d{1,2}T.*(?:Z|[+-]\d{2}:?\d{2})$/i.test(text)) {
    const ts = Date.parse(text);
    if (Number.isFinite(ts)) {
      const vnDate = new Date(ts + 7 * 60 * 60 * 1000);
      const y = vnDate.getUTCFullYear();
      if (y >= 2020 && y <= 2100) {
        return `${String(vnDate.getUTCDate()).padStart(2, "0")}/${String(
          vnDate.getUTCMonth() + 1
        ).padStart(2, "0")}/${y}`;
      }
    }
  }
  if (typeof fallbackEndOfDayMs === "number" && Number.isFinite(fallbackEndOfDayMs)) {
    return formatMsToDdMmYyyy(fallbackEndOfDayMs);
  }
  return "";
}

/**
 * Extracts a real non-summary lesson title from an LMS slot object (if MindX LMS provides one).
 * Strictly ignores prose fields (`summary`, `homework`) and rejects generic placeholder labels.
 */
export function extractRealLmsSlotTopic(sl: any): string {
  if (!sl || typeof sl !== "object") return "";
  const candidates = [
    sl.title,
    sl.topic,
    sl.name,
    sl.lessonName,
    sl.lesson?.title,
    sl.lesson?.name,
    sl.slotTitle,
    sl.sessionTitle,
  ];
  for (const raw of candidates) {
    if (typeof raw !== "string") continue;
    const clean = raw
      .replace(/<[^>]+>/g, " ")
      .replace(/&nbsp;/gi, " ")
      .replace(/\s+/g, " ")
      .trim();
    if (!clean || clean.length > 200) continue;
    if (/^(?:slot|buổi|session)\s*#?\d+\s*$/i.test(clean)) continue;
    return clean;
  }
  return "";
}

function slotHasAttendedStudent(sl: any): boolean {
  const atts = Array.isArray(sl?.studentAttendance) ? sl.studentAttendance : [];
  return atts.some((a: any) => {
    const st = String(a?.status || "").trim().toUpperCase();
    return st === "ATTENDED" || st === "PRESENT" || st === "LATE";
  });
}

/**
 * Parses either an ISO datetime string (e.g. `2026-11-07T10:00:00.000Z` from `GetClassById.slots`)
 * or a standard class date string (`DD/MM/YYYY`, `YYYY-MM-DD`, etc.) into local end-of-day (`23:59:59.999`).
 */
export function parseSlotOrClassDateToEndOfDayMs(rawDate?: string | number | null): number | null {
  if (typeof rawDate === "number" && Number.isFinite(rawDate) && rawDate > 0) {
    const ms = rawDate > 1e12 ? rawDate : rawDate * 1000;
    const dt = new Date(ms);
    const year = dt.getFullYear();
    if (year >= 2020 && year <= 2100) {
      return new Date(year, dt.getMonth(), dt.getDate(), 23, 59, 59, 999).getTime();
    }
    return null;
  }

  const text = String(rawDate ?? "").trim();
  if (!text || text === "0000-00-00") return null;

  if (/^\d{10,13}$/.test(text)) {
    const rawNum = Number(text);
    const ms = rawNum > 1e12 ? rawNum : rawNum * 1000;
    const dt = new Date(ms);
    const year = dt.getFullYear();
    if (year >= 2020 && year <= 2100) {
      return new Date(year, dt.getMonth(), dt.getDate(), 23, 59, 59, 999).getTime();
    }
    return null;
  }

  if (/^\d{4}-\d{1,2}-\d{1,2}T/i.test(text)) {
    const ts = Date.parse(text);
    if (Number.isFinite(ts)) {
      const dt = new Date(ts);
      const year = dt.getFullYear();
      if (year >= 2020 && year <= 2100) {
        return new Date(year, dt.getMonth(), dt.getDate(), 23, 59, 59, 999).getTime();
      }
    }
  }

  return parseClassDateToEndOfDayMs(text);
}

/**
 * Enriches scraped class sessions with dates from `GetClassById.slots` and weekly `+7 days` progression
 * up to today (`<= todayEndOfDayMs`), advancing `latestActiveSessionId` when a session falls on today
 * even if MindX LMS still keeps the slot `.disabled` before the class's scheduled hour starts.
 */
export function enrichClassSessionsWithScheduleDates(params: {
  classCode: string;
  sessions: ClassSessionRecord[];
  latestActiveSessionId: string;
  slots?: any[] | null;
  nowMs?: number;
}): { latestActiveSessionId: string } {
  const { classCode, sessions, slots } = params;
  let latestActiveSessionId = params.latestActiveSessionId;
  if (!Array.isArray(sessions) || sessions.length === 0) {
    return { latestActiveSessionId };
  }

  const nowMs = params.nowMs ?? Date.now();
  const todayDmy = formatMsToDdMmYyyy(nowMs);
  const todayEndOfDayMs = parseClassDateToEndOfDayMs(todayDmy) ?? nowMs;

  const slotEndMsBySession = new Map<number, number>();
  const slotMetaBySession = new Map<
    number,
    {
      rawSlotDate: unknown;
      lmsSlotId: string;
      startTime: string;
      endTime: string;
      lmsTopic: string;
      hasAttended: boolean;
      isExplicitlyUnscheduled: boolean;
    }
  >();
  if (Array.isArray(slots)) {
    for (let idx = 0; idx < slots.length; idx++) {
      const sl = slots[idx];
      if (!sl || typeof sl !== "object") continue;
      const sessNum = typeof sl.index === "number" ? sl.index + 1 : idx + 1;
      const rawSlotDate = sl.startTime || sl.date || sl.startDate;
      const lmsSlotId = String(sl._id || sl.id || "").trim();
      const startTime = formatLmsTimeToVnHHMM(sl.startTime);
      const endTime = formatLmsTimeToVnHHMM(sl.endTime);
      const lmsTopic = extractRealLmsSlotTopic(sl);
      const hasAttended = slotHasAttendedStudent(sl);
      const statusUpper = String(sl.status || "").trim().toUpperCase();
      const isCancelled = /CANCEL|POSTPONE|RESCHEDULE/.test(statusUpper);
      const isExplicitlyUnscheduled =
        isCancelled ||
        ((sl.date === null || sl.date === "") && (sl.startTime === null || sl.startTime === ""));

      slotMetaBySession.set(sessNum, {
        rawSlotDate,
        lmsSlotId,
        startTime,
        endTime,
        lmsTopic,
        hasAttended,
        isExplicitlyUnscheduled,
      });
      if (!rawSlotDate) continue;
      const ms = parseSlotOrClassDateToEndOfDayMs(String(rawSlotDate));
      if (ms !== null) {
        slotEndMsBySession.set(sessNum, ms);
      }
    }
  }

  // 1. Fill attended dates (<= todayEndOfDayMs), separate future `scheduledDate`, and attach VN `startTime`/`endTime`/`lmsTopic`/`lmsSlotId`
  for (const s of sessions) {
    const sessNum = Number(s.sessionNumber) || 0;
    const slotMs = slotEndMsBySession.get(sessNum);
    const meta = slotMetaBySession.get(sessNum);
    if (meta) {
      if (meta.lmsSlotId && !s.lmsSlotId) s.lmsSlotId = meta.lmsSlotId;
      if (meta.startTime && !s.startTime) s.startTime = meta.startTime;
      if (meta.endTime && !s.endTime) s.endTime = meta.endTime;
      if (meta.lmsTopic && !s.lmsTopic) {
        s.lmsTopic = meta.lmsTopic;
        s.topicSource = "LMS";
      }
    }
    if (slotMs !== undefined) {
      const formattedDmy = formatSlotDateToVnDdMmYyyy(meta?.rawSlotDate, slotMs);
      if (slotMs <= todayEndOfDayMs) {
        if (!s.date) {
          s.date = formattedDmy;
        }
        if (!s.scheduledDate) {
          s.scheduledDate = formattedDmy;
        }
      } else {
        // Future schedule MUST go into `scheduledDate`, NEVER into attended `date`!
        s.scheduledDate = formattedDmy;
        if (!s.date && !meta?.hasAttended) {
          s.clearDate = true;
        }
      }
    } else if (meta?.isExplicitlyUnscheduled && !meta.hasAttended) {
      if (!s.date) s.clearDate = true;
      s.scheduledDate = "";
      s.clearScheduledDate = true;
    }
  }

  // 2. Also ensure the DOM-selected active session has a date if GetClassById.slots or startDate provides it
  const domActiveSession = sessions.find((s) => s.sessionId === latestActiveSessionId);
  if (domActiveSession && !domActiveSession.date) {
    const sessNum = Number(domActiveSession.sessionNumber) || 0;
    const slotMs = slotEndMsBySession.get(sessNum);
    if (slotMs !== undefined) {
      domActiveSession.date = formatMsToDdMmYyyy(slotMs);
    } else if (sessNum === 1) {
      try {
        const rangeInfo = resolveClassDateRangeInfo(classCode);
        const startEndMs = parseClassDateToEndOfDayMs(rangeInfo.startDateDmy);
        if (startEndMs !== null && startEndMs <= todayEndOfDayMs) {
          domActiveSession.date = formatMsToDdMmYyyy(startEndMs);
        }
      } catch {}
    }
  }

  // 3. Find the highest session currently having a valid date <= todayEndOfDayMs as our schedule anchor
  let anchorSession: ClassSessionRecord | null = null;
  let anchorEndMs: number | null = null;
  for (const s of sessions) {
    if (!s.date) continue;
    const ms = parseClassDateToEndOfDayMs(s.date);
    if (ms !== null && ms <= todayEndOfDayMs) {
      if (
        !anchorSession ||
        Number(s.sessionNumber) >= Number(anchorSession.sessionNumber)
      ) {
        anchorSession = s;
        anchorEndMs = ms;
      }
    }
  }

  // 4. From anchorSession, backfill past sessions (1..anchor-1) and advance to today's session (anchor+1..14)
  // if its weekly +7 days schedule falls in the current week up to today (<= todayEndOfDayMs)
  if (anchorSession && anchorEndMs !== null) {
    const anchorNum = Number(anchorSession.sessionNumber) || 0;
    for (const s of sessions) {
      const sessNum = Number(s.sessionNumber) || 0;
      if (sessNum < 1 || sessNum > 14 || sessNum === anchorNum) continue;

      if (sessNum < anchorNum) {
        if (!s.date) {
          const prevMs = anchorEndMs - (anchorNum - sessNum) * 7 * ONE_DAY_MS;
          s.date = formatMsToDdMmYyyy(prevMs);
        }
      } else if (sessNum > anchorNum) {
        const explicitSlotMs = slotEndMsBySession.get(sessNum);
        if (explicitSlotMs !== undefined) {
          const meta = slotMetaBySession.get(sessNum);
          const formattedDmy = formatSlotDateToVnDdMmYyyy(meta?.rawSlotDate, explicitSlotMs);
          if (explicitSlotMs <= todayEndOfDayMs && !s.date) {
            s.date = formattedDmy;
            if (!s.scheduledDate) s.scheduledDate = formattedDmy;
          } else if (explicitSlotMs > todayEndOfDayMs) {
            s.scheduledDate = formattedDmy;
            if (!s.date && !meta?.hasAttended) {
              s.clearDate = true;
            }
          }
          continue;
        }
        const projectedMs = anchorEndMs + (sessNum - anchorNum) * 7 * ONE_DAY_MS;
        if (
          projectedMs <= todayEndOfDayMs &&
          todayEndOfDayMs - projectedMs < 7 * ONE_DAY_MS &&
          !s.date
        ) {
          s.date = formatMsToDdMmYyyy(projectedMs);
        }
      }
    }
  }

  // 5. Update latestActiveSessionId to the highest session whose date is <= todayEndOfDayMs
  let highestDatedSession: ClassSessionRecord | null = null;
  for (const s of sessions) {
    if (!s.date) continue;
    const ms = parseClassDateToEndOfDayMs(s.date);
    if (ms !== null && ms <= todayEndOfDayMs) {
      if (
        !highestDatedSession ||
        Number(s.sessionNumber) >= Number(highestDatedSession.sessionNumber)
      ) {
        highestDatedSession = s;
      }
    }
  }
  if (highestDatedSession) {
    latestActiveSessionId = highestDatedSession.sessionId;
  }

  return { latestActiveSessionId };
}

/**
 * Verifies that a network request is specifically a MindX LMS class-list / class-search request
 * for the exact `targetClassCode` (never a prefix match like `SYNTH-LMS-F11-OTHER` and never an
 * unrelated operation like `GetStudents` or `GetComments`).
 */
export function isLmsClassSearchRequestForCode(
  resUrl: string,
  method: string,
  postData: string,
  targetClassCode: string
): boolean {
  if (String(method || "").toUpperCase() === "OPTIONS") return false;
  const target = String(targetClassCode || "").trim().toUpperCase();
  if (!target) return false;

  const urlStr = String(resUrl || "");
  const isLmsEndpoint =
    urlStr.includes("lms-api.mindx.edu.vn") ||
    urlStr.includes("graphql") ||
    urlStr.includes("/classes");
  if (!isLmsEndpoint) return false;

  const bodyStr = String(postData || "").trim();
  if (bodyStr) {
    // Reject non-class operations (e.g., GetStudents, GetComments, GetAttendance, GetSlots)
    try {
      const parsed = JSON.parse(bodyStr);
      const opText = `${parsed?.operationName || ""} ${parsed?.query || ""}`;
      if (
        /\b(getstudents|students|getcomments|comments|getslots|slots|attendance|submissions|homework)\b/i.test(
          opText
        ) &&
        !/\b(getclasses|searchclasses|findclasses|classlist)\b/i.test(opText)
      ) {
        return false;
      }
      if (!/\b(getclasses|searchclasses|findclasses|classes|classlist)\b/i.test(opText)) {
        return false;
      }
    } catch {
      if (
        /\b(getstudents|getcomments|getslots|attendance|submissions)\b/i.test(bodyStr) ||
        !/\b(getclasses|searchclasses|findclasses|classes|classlist)\b/i.test(bodyStr)
      ) {
        return false;
      }
    }
  } else {
    // GET request must target a /classes endpoint, not /students or /comments
    if (!/\/classes\b/i.test(urlStr) || /\/(students|comments|slots|attendance)\b/i.test(urlStr)) {
      return false;
    }
  }

  const escapedTarget = target.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const exactCodeRegex = new RegExp(`(?<![A-Z0-9_-])${escapedTarget}(?![A-Z0-9_-])`, "i");
  return exactCodeRegex.test(`${urlStr} ${bodyStr}`);
}

export function doesLmsClassSearchPayloadMatchCode(
  payload: unknown,
  targetClassCode: string
): boolean {
  const target = String(targetClassCode || "").trim().toUpperCase();
  if (!target || !payload || typeof payload !== "object" || Array.isArray(payload)) {
    return false;
  }

  const obj = payload as Record<string, any>;
  if (obj.success === false) {
    return false;
  }
  if (Array.isArray(obj.errors) && obj.errors.length > 0) {
    return false;
  }

  const candidates =
    obj?.data?.classes?.data ??
    obj?.data?.classes?.items ??
    obj?.data?.classes?.docs ??
    obj?.data?.classes ??
    obj?.data?.searchClasses?.data ??
    obj?.data?.searchClasses?.items ??
    obj?.data?.searchClasses ??
    obj?.data?.findClasses?.data ??
    obj?.data?.findClasses?.items ??
    obj?.data?.findClasses ??
    obj?.classes?.data ??
    obj?.classes?.items ??
    obj?.classes?.docs ??
    obj?.classes ??
    (Array.isArray(obj?.data) ? obj.data : null);

  if (!Array.isArray(candidates) || candidates.length === 0) {
    return false;
  }

  return candidates.some((item: any) => {
    if (!item || typeof item !== "object") return false;
    const codes = [item.code, item.classCode, item.class_code, item.name]
      .filter((v) => typeof v === "string")
      .map((v: string) => v.trim().toUpperCase());
    return codes.includes(target);
  });
}

/**
 * Extracts the MindX LMS backend `lmsClassId` (e.g. 24-hex ObjectId) for an exact `targetClassCode`
 * from a search/list API JSON payload, preferring an actively `Running` entry when duplicates exist.
 */
export function extractLmsClassIdFromSearchPayload(
  payload: unknown,
  targetClassCode: string
): string | null {
  const target = String(targetClassCode || "").trim().toUpperCase();
  if (!target || !payload || typeof payload !== "object" || Array.isArray(payload)) {
    return null;
  }

  const obj = payload as Record<string, any>;
  if (obj.success === false || (Array.isArray(obj.errors) && obj.errors.length > 0)) {
    return null;
  }

  const candidates =
    obj?.data?.classes?.data ??
    obj?.data?.classes?.items ??
    obj?.data?.classes?.docs ??
    obj?.data?.classes ??
    obj?.data?.getClasses?.data ??
    obj?.data?.getClasses?.items ??
    obj?.data?.getClasses ??
    obj?.data?.searchClasses?.data ??
    obj?.data?.searchClasses?.items ??
    obj?.data?.searchClasses ??
    obj?.data?.findClasses?.data ??
    obj?.data?.findClasses?.items ??
    obj?.data?.findClasses ??
    obj?.classes?.data ??
    obj?.classes?.items ??
    obj?.classes?.docs ??
    obj?.classes ??
    (Array.isArray(obj?.data) ? obj.data : null);

  if (!Array.isArray(candidates) || candidates.length === 0) {
    return null;
  }

  const matches = candidates.filter((item: any) => {
    if (!item || typeof item !== "object") return false;
    const codes = [item.code, item.classCode, item.class_code, item.name]
      .filter((v) => typeof v === "string")
      .map((v: string) => v.trim().toUpperCase());
    return codes.includes(target);
  });

  if (matches.length === 0) return null;

  const preferred =
    matches.find(
      (item: any) =>
        String(item?.status || "")
          .trim()
          .toLowerCase() === "running"
    ) || matches[0];

  const candidateId = String(
    preferred?.id ??
      preferred?._id ??
      preferred?.classId ??
      preferred?.lmsClassId ??
      ""
  ).trim();

  if (
    !isValidLmsClassObjectId(candidateId) ||
    candidateId.toUpperCase() === target
  ) {
    return null;
  }
  return candidateId;
}

/**
 * Resolves the date of Session 14 (Buổi 14) for a class from SQLite `classes_sessions`
 * or an optional end-date string scraped from the LMS classes table row.
 * If SQLite only has an earlier session date (e.g. Session 12 or 13 from the previous week's sync),
 * estimates Session 14's date by adding `(14 - sessionNumber) * 7` days.
 */
export function resolveClassSession14DateInfo(
  classCode: string,
  rowEndDateHint?: string | null
): {
  session14Date: string;
  session14EndMs: number | null;
  isExactSession14: boolean;
} {
  const normalizedCode = String(classCode || "").trim().toUpperCase();
  if (normalizedCode) {
    try {
      const db = getDb();
      if (typeof (db as any)?.prepare === "function") {
        const rows = (db as any)
          .prepare(
            `SELECT sessionNumber, date FROM classes_sessions
             WHERE classId = ? AND TRIM(COALESCE(date, '')) <> ''
             ORDER BY sessionNumber DESC`
          )
          .all(normalizedCode) as Array<{ sessionNumber: number; date: string }>;

        const s14 = rows.find((r) => Number(r.sessionNumber) === 14);
        if (s14) {
          const ms = parseClassDateToEndOfDayMs(s14.date);
          if (ms !== null) {
            return {
              session14Date: formatMsToDdMmYyyy(ms),
              session14EndMs: ms,
              isExactSession14: true,
            };
          }
        }

        const hintMs = parseClassDateToEndOfDayMs(rowEndDateHint);
        if (hintMs !== null) {
          return {
            session14Date: formatMsToDdMmYyyy(hintMs),
            session14EndMs: hintMs,
            isExactSession14: true,
          };
        }

        if (rows.length > 0) {
          const latest = rows[0];
          const baseMs = parseClassDateToEndOfDayMs(latest.date);
          const sessNum = Number(latest.sessionNumber) || 0;
          if (baseMs !== null && sessNum >= 1 && sessNum < 14) {
            const estMs = baseMs + (14 - sessNum) * 7 * ONE_DAY_MS;
            return {
              session14Date: formatMsToDdMmYyyy(estMs),
              session14EndMs: estMs,
              isExactSession14: false,
            };
          }
        }
      }
    } catch {
      // Ignore DB lookup errors
    }
  }

  const hintMs = parseClassDateToEndOfDayMs(rowEndDateHint);
  if (hintMs !== null) {
    return {
      session14Date: formatMsToDdMmYyyy(hintMs),
      session14EndMs: hintMs,
      isExactSession14: true,
    };
  }

  return {
    session14Date: "",
    session14EndMs: null,
    isExactSession14: false,
  };
}

/**
 * Checks whether a Finished class is within `graceDays` (default 15 days) after its Session 14 date.
 */
export function isFinishedClassWithinGraceWindow(
  classCode: string,
  rowEndDateHint?: string | null,
  graceDays: number = FINISHED_CLASS_GRACE_DAYS,
  nowMs: number = Date.now()
): {
  withinWindow: boolean;
  isKnownDate: boolean;
  session14Date: string;
  daysSinceSession14: number | null;
} {
  const info = resolveClassSession14DateInfo(classCode, rowEndDateHint);
  if (info.session14EndMs === null) {
    return {
      withinWindow: false,
      isKnownDate: false,
      session14Date: "",
      daysSinceSession14: null,
    };
  }
  const diffMs = nowMs - info.session14EndMs;
  const daysSinceSession14 = diffMs / ONE_DAY_MS;
  const withinWindow = diffMs <= graceDays * ONE_DAY_MS && diffMs >= -14 * ONE_DAY_MS;
  return {
    withinWindow,
    isKnownDate: true,
    session14Date: info.session14Date,
    daysSinceSession14,
  };
}

function formatMsToIsoYmd(ms: number): string {
  const d = new Date(ms);
  const day = String(d.getDate()).padStart(2, "0");
  const month = String(d.getMonth() + 1).padStart(2, "0");
  const year = String(d.getFullYear());
  return `${year}-${month}-${day}`;
}

/**
 * Resolves both Start Date (Buổi 1 / cột Bắt đầu) and End Date (Buổi 14 / cột Kết thúc)
 * for a class from `running_classes.json` or SQLite `classes_sessions`.
 */
export function resolveClassDateRangeInfo(
  classCode: string,
  hints?: { startDateHint?: string | null; endDateHint?: string | null }
): {
  startDateIso: string;
  endDateIso: string;
  startDateDmy: string;
  endDateDmy: string;
  courseName: string;
  source: "LMS_CACHE" | "SQLITE_EXACT" | "SQLITE_ESTIMATED" | "NONE";
} {
  const normalizedCode = String(classCode || "").trim().toUpperCase();
  let startMs: number | null = parseClassDateToEndOfDayMs(hints?.startDateHint);
  let endMs: number | null = parseClassDateToEndOfDayMs(hints?.endDateHint);
  let courseName = "";
  let source: "LMS_CACHE" | "SQLITE_EXACT" | "SQLITE_ESTIMATED" | "NONE" =
    startMs !== null && endMs !== null ? "LMS_CACHE" : "NONE";

  if (normalizedCode) {
    try {
      const running = getRunningClasses();
      const matchedClass = running.find(
        (c) => String(c.classCode || "").trim().toUpperCase() === normalizedCode
      );
      if (matchedClass) {
        if (matchedClass.courseName) courseName = matchedClass.courseName;
        if (startMs === null && matchedClass.startDate) {
          startMs = parseClassDateToEndOfDayMs(matchedClass.startDate);
        }
        if (endMs === null && matchedClass.endDate) {
          endMs = parseClassDateToEndOfDayMs(matchedClass.endDate);
        }
        if (startMs !== null && endMs !== null && source === "NONE") {
          source = "LMS_CACHE";
        }
      }
    } catch {
      // ignore
    }

    try {
      const db = getDb();
      if (typeof (db as any)?.prepare === "function") {
        const rows = (db as any)
          .prepare(
            `SELECT sessionNumber, date, className FROM classes_sessions
             WHERE classId = ? AND TRIM(COALESCE(date, '')) <> ''
             ORDER BY sessionNumber DESC`
          )
          .all(normalizedCode) as Array<{
          sessionNumber: number;
          date: string;
          className?: string;
        }>;

        if (
          !courseName &&
          rows.length > 0 &&
          rows[0].className &&
          rows[0].className !== normalizedCode
        ) {
          courseName = rows[0].className;
        }

        const s1 = rows.find((r) => Number(r.sessionNumber) === 1);
        const s14 = rows.find((r) => Number(r.sessionNumber) === 14);

        if (startMs === null && s1) {
          const ms = parseClassDateToEndOfDayMs(s1.date);
          if (ms !== null) {
            const laterRow = rows.find((r) => Number(r.sessionNumber) > 1);
            const laterMs = laterRow ? parseClassDateToEndOfDayMs(laterRow.date) : null;
            if (laterMs === null || ms <= laterMs) {
              startMs = ms;
            }
          }
        }

        if (endMs === null && s14) {
          const ms = parseClassDateToEndOfDayMs(s14.date);
          if (ms !== null) {
            endMs = ms;
          }
        }

        if (startMs !== null && endMs !== null && source === "NONE") {
          source = "SQLITE_EXACT";
        }

        if ((startMs === null || endMs === null) && rows.length > 0) {
          const anchor = rows[0];
          const anchorMs = parseClassDateToEndOfDayMs(anchor.date);
          const sessNum = Number(anchor.sessionNumber) || 0;
          if (anchorMs !== null && sessNum >= 1 && sessNum <= 14) {
            if (startMs === null) {
              startMs = anchorMs - (sessNum - 1) * 7 * ONE_DAY_MS;
            }
            if (endMs === null) {
              endMs = anchorMs + (14 - sessNum) * 7 * ONE_DAY_MS;
            }
            if (source === "NONE") {
              source = "SQLITE_ESTIMATED";
            }
          }
        }
      }
    } catch {
      // ignore
    }
  }

  if (startMs === null && endMs !== null) {
    startMs = endMs - 13 * 7 * ONE_DAY_MS;
    if (source === "NONE") source = "SQLITE_ESTIMATED";
  } else if (endMs === null && startMs !== null) {
    endMs = startMs + 13 * 7 * ONE_DAY_MS;
    if (source === "NONE") source = "SQLITE_ESTIMATED";
  }

  return {
    startDateIso: startMs !== null ? formatMsToIsoYmd(startMs) : "",
    endDateIso: endMs !== null ? formatMsToIsoYmd(endMs) : "",
    startDateDmy: startMs !== null ? formatMsToDdMmYyyy(startMs) : "",
    endDateDmy: endMs !== null ? formatMsToDdMmYyyy(endMs) : "",
    courseName,
    source,
  };
}

export interface SyncClassOptions {
  forceFreshDrawer?: boolean;
  syncLmsCompletionStatus?: boolean;
  preferLmsVerified?: boolean;
  forcePlaywright?: boolean;
  myScheduledSlotIds?: Set<string> | string[] | null;
  currentTeacherId?: string;
  expectedOwnerAccountKey?: string;
}

export interface SyncClassResult {
  success: boolean;
  classId: string;
  classCode: string;
  lmsClassId?: string;
  courseName?: string;
  sessionsCount: number;
  studentsCount: number;
  activeStudentsCount: number;
  latestActiveSessionId?: string;
  lmsVerifiedSessionsCount?: number;
  sessions: ClassSessionRecord[];
  students: StudentRecord[];
  error?: string;
}

function stripLmsHtmlToPlainText(rawHtml?: string | null): string {
  return stripLmsHtmlToDisplayLines(rawHtml);
}

function getBoundLmsStudentId(
  record?: Pick<StudentRecord, "studentId" | "lmsStudentId"> | null
): string {
  if (!record) return "";
  const explicit = String(record.lmsStudentId || "").trim();
  if (explicit) return explicit;
  const sid = String(record.studentId || "").trim();
  return /^[0-9a-f]{24}$/i.test(sid) ? sid : "";
}

function normalizeVietnameseExactName(val?: string | null): string {
  return String(val || "")
    .normalize("NFC")
    .replace(/\s+/g, " ")
    .trim()
    .toLocaleLowerCase("vi-VN");
}

export type SyncStudentLettersStatus = "COMPLETE" | "INCOMPLETE" | "ERROR" | "UNAVAILABLE";

const KNOWN_SESSION14_AWARD_AREA_IDS = new Set([
  "665e8440181e0e47f6c654c1", // Robotics ARM/Pre/Semi award & ranking CONTENT area
  "67b54307f79c7bc326e017ff", // Robotics Lego award & ranking CONTENT area
]);

const SESSION14_AWARD_TITLE_RE =
  /(?:xếp\s*hạng|xep\s*hang|giải\s*thưởng|giai\s*thuong|danh\s*hiệu|danh\s*hieu|giải\s*của\s*học\s*viên|\baward\b|\brank(?:ing)?\b)/i;

const SESSION14_STANDALONE_AWARD_LABEL_RE =
  /^(?:🏆\s*)?(?:(?:xếp\s*hạng(?:\s*giải(?:\s*của\s*học\s*viên)?)?|danh\s*hiệu(?:\s*đạt\s*được)?|giải\s*thưởng(?:\s*đạt\s*được)?)\s*[:\-]\s*)?(?:(?:không|chưa)\s*(?:đạt|nhận|có)\s+)?(?:giải\s+(?:nhất|nhì|ba|tư|khuyến\s*khích|triển\s*vọng|sáng\s*tạo|ấn\s*tượng|tài\s*năng|xuất\s*sắc|đặc\s*biệt|cống\s*hiến)|hạng\s+(?:nhất|nhì|ba|[1-5])|top\s*[1-5])(?:\s*\([^)]{1,40}\))?[.!]?$/i;

const SESSION14_AWARD_NEGATION_RE =
  /(?:^|[^\p{L}\p{N}])(?:không\s*đạt|chưa\s*đạt|không\s*nhận|chưa\s*nhận|không\s*có|chưa\s*có|không\s*được|chưa\s*được|bị\s*hủy|đã\s*hủy|hủy\s*giải|hủy|trượt|khong\s*dat|chua\s*dat|khong\s*nhan|chua\s*nhan|khong\s*co|huy|truot)(?=$|[^\p{L}\p{N}])/iu;

function normalizeSession14LetterPart(val?: string | null): string {
  return String(val || "")
    .replace(/[\u200B\uFEFF]/g, "")
    .replace(/\*\*([^*\n]+)\*\*/g, "$1")
    .normalize("NFC")
    .replace(/\s+/g, " ")
    .replace(/\s+([.,;:!?])/g, "$1")
    .trim();
}

function isSession14AwardArea(a: any): boolean {
  if (!a || typeof a !== "object") return false;
  const typeUpper = String(a.type || "").trim().toUpperCase();
  if (typeUpper === "RATE" || typeUpper === "DEMO" || typeUpper === "CHECKPOINT") {
    return false;
  }

  const areaId = String(a.commentAreaId || a.id || "").trim();
  if (areaId && KNOWN_SESSION14_AWARD_AREA_IDS.has(areaId)) {
    return true;
  }

  if (String(a.courseProcessFinalEvaluationId || "").trim().length > 0) {
    return true;
  }

  const metaTitle = [
    a.courseProcessFinalEvaluationTitle,
    a.title,
    a.name,
  ]
    .map((v) => String(v || "").trim())
    .filter(Boolean)
    .join(" ");
  if (metaTitle && SESSION14_AWARD_TITLE_RE.test(metaTitle)) {
    return true;
  }

  const rawGrade = a.grade;
  if (
    rawGrade !== null &&
    rawGrade !== undefined &&
    typeof rawGrade !== "boolean" &&
    String(rawGrade).trim() !== "" &&
    Number.isFinite(Number(rawGrade)) &&
    Number(rawGrade) > 0
  ) {
    return true;
  }

  const plain = stripLmsHtmlToPlainText(a.content);
  if (!plain) return false;
  const compact = plain.normalize("NFC").replace(/\s+/g, " ").trim();
  if (/^danh\s*hiệu\s*đạt\s*được\s*:/i.test(compact)) {
    return true;
  }
  if (compact.length <= 120 && SESSION14_STANDALONE_AWARD_LABEL_RE.test(compact)) {
    return true;
  }
  return false;
}

function normalizeSession14AwardLine(text: string): string {
  return String(text || "")
    .replace(/[\u200B\uFEFF]/g, "")
    .replace(/\*\*([^*\n]+)\*\*/g, "$1")
    .normalize("NFC")
    .replace(/^[\s🏆🥇🥈🥉🎖️🏅⭐🌟✨•\-–—*]+/u, "")
    .replace(/\s+/g, " ")
    .replace(/\s+([.,;:!?])/g, "$1")
    .replace(/[.!]+$/, "")
    .trim()
    .toLocaleLowerCase("vi-VN");
}

function stripSession14AwardLabelPrefix(lineNorm: string): string {
  return lineNorm
    .replace(
      /^(?:xếp\s*hạng(?:\s*giải(?:\s*của\s*học\s*viên)?)?|danh\s*hiệu(?:\s*đạt\s*được)?|giải\s*thưởng(?:\s*đạt\s*được)?|award(?:\s*ranking)?|ranking)\s*[:\-]\s*/iu,
      ""
    )
    .replace(/^[\s🏆🥇🥈🥉🎖️🏅⭐🌟✨]+/u, "")
    .trim();
}

function doesSession14AwardAreaTextMatchExpected(
  rawAreaHtml: string | null | undefined,
  expectedAwardRanking: string
): boolean {
  const expectedFullNorm = normalizeSession14AwardLine(expectedAwardRanking);
  const expectedValueNorm = stripSession14AwardLabelPrefix(expectedFullNorm);
  if (!expectedValueNorm) return true;

  const plain = stripLmsHtmlToPlainText(rawAreaHtml);
  if (!plain) return false;

  const expectedHasNegation = SESSION14_AWARD_NEGATION_RE.test(expectedFullNorm);

  // Full-text exact match (covers multi-line Robotics teacher-authored 3-bullet award notes)
  const fullPlainNorm = normalizeSession14AwardLine(plain);
  if (
    fullPlainNorm === expectedFullNorm ||
    stripSession14AwardLabelPrefix(fullPlainNorm) === expectedValueNorm
  ) {
    if (!expectedHasNegation && SESSION14_AWARD_NEGATION_RE.test(fullPlainNorm)) {
      return false;
    }
    return true;
  }

  // Line-by-line structured match (single-line `<p>Giải nhất</p>`, `🏆 Xếp hạng: Giải nhất`,
  // or Robotics `<p><strong>Danh hiệu đạt được:</strong> Giải nhất</p>...`)
  const lines = plain
    .split(/\r?\n/)
    .map((line) => normalizeSession14AwardLine(line))
    .filter(Boolean);

  for (const lineNorm of lines) {
    if (!expectedHasNegation && SESSION14_AWARD_NEGATION_RE.test(lineNorm)) {
      continue;
    }
    const stripped = stripSession14AwardLabelPrefix(lineNorm);
    if (lineNorm === expectedFullNorm || stripped === expectedValueNorm) {
      return true;
    }
    if (
      stripped.startsWith(`${expectedValueNorm} (`) &&
      /\([^)]*\)$/.test(stripped) &&
      (expectedHasNegation || !SESSION14_AWARD_NEGATION_RE.test(stripped))
    ) {
      return true;
    }
  }

  return false;
}

function buildExistingStudentIdentityIndex(existingStudents: StudentRecord[]) {
  const existingById = new Map<string, StudentRecord>();
  const existingByLmsId = new Map<string, StudentRecord>();
  const existingLmsIdCounts = new Map<string, number>();
  const existingBySlug = new Map<string, StudentRecord>();
  const existingSlugCounts = new Map<string, number>();

  for (const ex of existingStudents) {
    existingById.set(ex.studentId, ex);
    const boundLmsId = getBoundLmsStudentId(ex);
    if (boundLmsId) {
      existingLmsIdCounts.set(boundLmsId, (existingLmsIdCounts.get(boundLmsId) || 0) + 1);
      if (!existingByLmsId.has(boundLmsId) || ex.studentId === boundLmsId) {
        existingByLmsId.set(boundLmsId, ex);
      }
    }
    const slug =
      typeof toVietnameseUpperSlug === "function" ? toVietnameseUpperSlug(ex.fullName) : "";
    if (slug) {
      existingSlugCounts.set(slug, (existingSlugCounts.get(slug) || 0) + 1);
      existingBySlug.set(slug, ex);
    }
  }

  const canReuseExistingForCrmId = (
    ex: StudentRecord | undefined,
    crmId: string
  ): boolean => {
    if (!ex) return false;
    const exLmsId = getBoundLmsStudentId(ex);
    if (exLmsId) {
      return Boolean(crmId) && exLmsId === crmId;
    }
    // [J01 P1 v3.9.37] Never auto-bind a legacy unbound SQLite row (`lmsStudentId === ""`) to an
    // incoming LMS `crmId` by name alone (cannot prove the legacy row belonged to `crmId` rather
    // than a departed same-name classmate). Only reuse unbound rows when `crmId` is also empty.
    return !crmId;
  };

  return {
    existingById,
    existingByLmsId,
    existingLmsIdCounts,
    existingBySlug,
    existingSlugCounts,
    canReuseExistingForCrmId,
  };
}

export class ClassSyncer {
  /**
   * Builds canonical `StudentRecord[]` from `GetClassById.students` while strictly preserving
   * existing SQLite `STU_<CLASSID>_<SLUG>` IDs (and falling back to CRM ID only on duplicate names).
   */
  public static buildStudentsFromGetClassById(
    clsPayload: any,
    rawClassId: string
  ): StudentRecord[] {
    const classId = String(rawClassId || "").trim().toUpperCase();
    const rawStudents: any[] = Array.isArray(clsPayload?.students) ? clsPayload.students : [];
    const existingStudents =
      typeof studentRepo?.findByClass === "function"
        ? studentRepo.findByClass(classId, false) || []
        : [];

    const {
      existingById,
      existingByLmsId,
      existingLmsIdCounts,
      existingBySlug,
      existingSlugCounts,
      canReuseExistingForCrmId,
    } = buildExistingStudentIdentityIndex(existingStudents);

    // [K04 v3.9.38] Detect duplicate non-empty `crmId` entries in `rawStudents` BEFORE constructing
    // profiles or opening any SQLite transaction so anomalous LMS responses can never split one LMS
    // student ID into two active local profiles.
    const crmSlugCounts = new Map<string, number>();
    const crmIdSeenNames = new Map<string, string[]>();
    const malformedCrmIdsWithoutName: string[] = [];
    for (const cs of rawStudents) {
      const crmId = String(cs?.student?.id || "").trim();
      const fullName = String(cs?.student?.fullName || "").trim();
      if (!fullName && !crmId) continue;
      if (crmId) {
        const seenNames = crmIdSeenNames.get(crmId) || [];
        seenNames.push(fullName || "(trống)");
        crmIdSeenNames.set(crmId, seenNames);
        if (!fullName) {
          malformedCrmIdsWithoutName.push(crmId);
        }
      }
      if (!fullName) continue;
      const slug = typeof toVietnameseUpperSlug === "function" ? toVietnameseUpperSlug(fullName) : "";
      if (slug) {
        crmSlugCounts.set(slug, (crmSlugCounts.get(slug) || 0) + 1);
      }
    }

    for (const [dupCrmId, seenNames] of crmIdSeenNames.entries()) {
      if (seenNames.length > 1) {
        throw new Error(
          `[Identity Guard] Phát hiện mã học viên LMS bị trùng '${dupCrmId}' (${seenNames.length} bản ghi: ${seenNames.join(", ")}) trong lớp ${classId}. Đã dừng đồng bộ trước giao dịch để tránh tạo nhiều hồ sơ hoạt động cùng một mã LMS.`
        );
      }
    }

    if (malformedCrmIdsWithoutName.length > 0) {
      throw new Error(
        `[Identity Guard] Phát hiện bản ghi học viên có mã LMS nhưng thiếu họ tên (${malformedCrmIdsWithoutName.join(", ")}) trong danh sách API lớp ${classId}. Đã dừng đồng bộ trước giao dịch để tránh vô hiệu hóa nhầm học viên đang hoạt động.`
      );
    }

    const studentsMap = new Map<string, StudentRecord>();
    const seenResolvedLmsIds = new Map<string, string>();
    let rowIdx = 0;

    for (const cs of rawStudents) {
      const crmId = String(cs?.student?.id || "").trim();
      const fullName = String(cs?.student?.fullName || "").trim();
      if (!fullName) continue;
      rowIdx++;

      const isActive = cs?.activeInClass === false ? 0 : 1;
      const normSlug =
        typeof toVietnameseUpperSlug === "function" ? toVietnameseUpperSlug(fullName) : "";
      const canonicalSlugId = normSlug ? `STU_${classId}_${normSlug}` : "";

      let resolvedStudentId = "";
      if (crmId && existingById.has(crmId) && canReuseExistingForCrmId(existingById.get(crmId), crmId)) {
        resolvedStudentId = crmId;
      } else if (
        crmId &&
        existingByLmsId.has(crmId) &&
        (existingLmsIdCounts.get(crmId) || 0) === 1
      ) {
        resolvedStudentId = existingByLmsId.get(crmId)!.studentId;
      } else if (
        canonicalSlugId &&
        existingById.has(canonicalSlugId) &&
        (crmSlugCounts.get(normSlug) || 0) <= 1 &&
        canReuseExistingForCrmId(existingById.get(canonicalSlugId), crmId)
      ) {
        resolvedStudentId = canonicalSlugId;
      } else if (
        normSlug &&
        existingSlugCounts.get(normSlug) === 1 &&
        (crmSlugCounts.get(normSlug) || 0) <= 1 &&
        canReuseExistingForCrmId(existingBySlug.get(normSlug), crmId)
      ) {
        resolvedStudentId = existingBySlug.get(normSlug)!.studentId;
      } else if (
        canonicalSlugId &&
        !existingById.has(canonicalSlugId) &&
        (crmSlugCounts.get(normSlug) || 0) === 1
      ) {
        resolvedStudentId = canonicalSlugId;
      } else if (crmId) {
        resolvedStudentId = crmId;
      } else {
        throw new Error(
          `[Identity Guard] Phát hiện học viên trùng tên '${fullName}' trong lớp ${classId} nhưng API thiếu mã student.id riêng biệt.`
        );
      }

      if (studentsMap.has(resolvedStudentId)) {
        if (crmId && !studentsMap.has(crmId)) {
          resolvedStudentId = crmId;
        } else {
          throw new Error(
            `[Identity Guard] Xung đột định danh học viên '${fullName}' (${resolvedStudentId}) trong lớp ${classId}.`
          );
        }
      }

      const effectiveRecordLmsId =
        crmId || (/^[0-9a-f]{24}$/i.test(resolvedStudentId) ? resolvedStudentId : "");
      if (effectiveRecordLmsId) {
        const prevOwnerSid = seenResolvedLmsIds.get(effectiveRecordLmsId);
        if (prevOwnerSid && prevOwnerSid !== resolvedStudentId) {
          throw new Error(
            `[Identity Guard] Xung đột trùng mã LMS '${effectiveRecordLmsId}' giữa '${prevOwnerSid}' và '${resolvedStudentId}' trong lớp ${classId}.`
          );
        }
        seenResolvedLmsIds.set(effectiveRecordLmsId, resolvedStudentId);
      }

      studentsMap.set(resolvedStudentId, {
        studentId: resolvedStudentId,
        classId,
        fullName,
        isActive,
        ...(crmId ? { lmsStudentId: crmId } : {}),
      });
    }

    return Array.from(studentsMap.values());
  }

  /**
   * Builds canonical `ClassSessionRecord[]` from `GetClassById.slots` + `courses_syllabus.json`.
   */
  public static buildSessionsFromGetClassById(
    clsPayload: any,
    rawClassId: string,
    rawClassCode: string
  ): { sessions: ClassSessionRecord[]; latestActiveSessionId: string } {
    const classId = String(rawClassId || "").trim().toUpperCase();
    const classCode = String(rawClassCode || classId).trim().toUpperCase();
    const rawSlots: any[] = Array.isArray(clsPayload?.slots) ? clsPayload.slots : [];

    const syllabusList = getSafeSyllabusListSync();
    const matchedCourse = matchCourseSyllabusStrictSync(classCode, syllabusList);

    const nowMs = Date.now();
    const todayEndOfDayMs =
      parseClassDateToEndOfDayMs(formatMsToDdMmYyyy(nowMs)) ?? nowMs;

    const bySessionNum = new Map<number, ClassSessionRecord>();
    for (let idx = 0; idx < rawSlots.length; idx++) {
      const sl = rawSlots[idx];
      if (!sl || typeof sl !== "object") continue;
      const sessionNumber = typeof sl.index === "number" ? sl.index + 1 : idx + 1;
      if (sessionNumber < 1 || sessionNumber > 20 || bySessionNum.has(sessionNumber)) continue;

      const sessionId = `${classId}_SESS_${String(sessionNumber).padStart(2, "0")}`;
      const rawDate = sl.date || sl.startTime || sl.startDate;
      const slotMs = rawDate ? parseSlotOrClassDateToEndOfDayMs(String(rawDate)) : null;
      const formattedDmy = slotMs !== null ? formatSlotDateToVnDdMmYyyy(rawDate, slotMs) : "";
      const isFutureSlot = slotMs !== null && slotMs > todayEndOfDayMs;
      const sessionDate = slotMs !== null && slotMs <= todayEndOfDayMs ? formattedDmy : "";
      const scheduledDate = formattedDmy;
      const hasAttended = slotHasAttendedStudent(sl);
      const statusUpper = String(sl.status || "").trim().toUpperCase();
      const isUnscheduledOrCancelled =
        slotMs === null &&
        (/CANCEL|POSTPONE|RESCHEDULE/.test(statusUpper) ||
          ((sl.date === null || sl.date === "") && (sl.startTime === null || sl.startTime === "")));

      const lmsSlotId = String(sl._id || sl.id || "").trim();
      const startTime = formatLmsTimeToVnHHMM(sl.startTime);
      const endTime = formatLmsTimeToVnHHMM(sl.endTime);
      const lmsTopic = extractRealLmsSlotTopic(sl);

      const syllabusSession = matchedCourse?.sessions.find(
        (s) => s.sessionNumber === sessionNumber
      );
      const isPendingSyllabus = Boolean(
        matchedCourse && isSyllabusSessionPendingSync(matchedCourse, syllabusSession)
      );
      const verifiedSyllabusTopic = !isPendingSyllabus
        ? String(syllabusSession?.topic || "").trim()
        : "";
      const topic =
        lmsTopic ||
        verifiedSyllabusTopic ||
        `Buổi ${sessionNumber}: Bài học theo giáo trình ${classCode}`;
      const topicSource = lmsTopic ? "LMS" : verifiedSyllabusTopic ? "SYLLABUS" : "";

      bySessionNum.set(sessionNumber, {
        classId,
        className: classCode,
        sessionId,
        sessionNumber,
        topic,
        date: sessionDate,
        lmsTopic,
        topicSource,
        lmsSlotId,
        scheduledDate,
        startTime,
        endTime,
        ...((isFutureSlot || isUnscheduledOrCancelled) && !hasAttended ? { clearDate: true } : {}),
        ...(isUnscheduledOrCancelled && !hasAttended ? { clearScheduledDate: true } : {}),
      });
    }

    const sessions = Array.from(bySessionNum.values()).sort(
      (a, b) => a.sessionNumber - b.sessionNumber
    );
    if (sessions.length === 0) {
      return { sessions: [], latestActiveSessionId: "" };
    }

    let latestActiveSessionId = sessions[0].sessionId;
    for (const s of sessions) {
      if (s.date) {
        latestActiveSessionId = s.sessionId;
      }
    }

    const enriched = enrichClassSessionsWithScheduleDates({
      classCode,
      sessions,
      latestActiveSessionId,
      slots: rawSlots,
      nowMs,
    });

    return {
      sessions,
      latestActiveSessionId: enriched.latestActiveSessionId,
    };
  }

  private static persistSyncedClassData(params: {
    jobId: string;
    classId: string;
    classCode: string;
    sessions: ClassSessionRecord[];
    students: StudentRecord[];
    latestActiveSessionId: string;
    classByIdGqlData: any;
    syncedLmsClassId?: string;
    shouldSyncCompletion: boolean;
    preferLmsVerified: boolean;
    sourceLabel?: string;
    myScheduledSlotIds?: Set<string> | string[] | null;
    currentTeacherId?: string;
    expectedOwnerAccountKey?: string;
    studentLetters?: any[];
    studentLettersStatus?: SyncStudentLettersStatus;
  }): SyncClassResult {
    const {
      jobId,
      classId,
      classCode,
      sessions,
      students: incomingStudents,
      latestActiveSessionId,
      classByIdGqlData,
      syncedLmsClassId,
      shouldSyncCompletion,
      preferLmsVerified,
      sourceLabel,
      studentLetters,
      studentLettersStatus,
    } = params;

    // [K03 v3.9.38 + Item 07c v3.9.39] Reconcile DOM-scraped students lacking `lmsStudentId` against
    // the authoritative `GetClassById.students` roster ONLY when the GQL roster is complete (no duplicate
    // IDs, no malformed entries with crmId & empty fullName, no unbound entries lacking lmsStudentId,
    // and no bound incoming DOM student silently dropped).
    let students = incomingStudents;
    const hasUnboundIncomingStudent = students.some((st) => !getBoundLmsStudentId(st));
    const hasGqlRoster =
      Array.isArray(classByIdGqlData?.students) && classByIdGqlData.students.length > 0;
    if (hasGqlRoster) {
      const rawGqlStudents: any[] = classByIdGqlData.students;
      const gqlCrmIdCounts = new Map<string, string[]>();
      for (const cs of rawGqlStudents) {
        const cid = String(cs?.student?.id || "").trim();
        const fname = String(cs?.student?.fullName || "").trim();
        if (cid) {
          const names = gqlCrmIdCounts.get(cid) || [];
          names.push(fname || "(trống)");
          gqlCrmIdCounts.set(cid, names);
        }
      }
      for (const [dupCid, names] of gqlCrmIdCounts.entries()) {
        if (names.length > 1) {
          throw new Error(
            `[Identity Guard] Phát hiện mã học viên LMS bị trùng '${dupCid}' (${names.length} bản ghi: ${names.join(", ")}) trong dữ liệu API lớp ${classId}. Đã chặn giao dịch lưu SQLite.`
          );
        }
      }

      if (hasUnboundIncomingStudent) {
        const malformedGqlIds = rawGqlStudents
          .map((cs) => ({
            cid: String(cs?.student?.id || "").trim(),
            fname: String(cs?.student?.fullName || "").trim(),
          }))
          .filter((r) => Boolean(r.cid && !r.fname))
          .map((r) => r.cid);
        if (malformedGqlIds.length > 0) {
          throw new Error(
            `[Identity Guard] Danh sách API lớp ${classId} có bản ghi học viên bị thiếu họ tên (mã LMS: ${malformedGqlIds.join(", ")}). Đã dừng đồng bộ trước giao dịch để tránh vô hiệu hóa nhầm học viên đang hoạt động.`
          );
        }

        const hasEmptyShellGqlRow = rawGqlStudents.some((cs) => {
          const cid = String(cs?.student?.id || "").trim();
          const fname = String(cs?.student?.fullName || "").trim();
          return !cid && !fname;
        });

        const reconciledFromGql = this.buildStudentsFromGetClassById(classByIdGqlData, classId);

        // [L12 v3.9.40] Require 1-to-1 accounting for EVERY incoming DOM student (both bound AND
        // unbound) in `reconciledFromGql` before trusting GQL to replace DOM rows so a truncated
        // or mismatched GQL roster can never silently deactivate a visible student (`isActive: 0`).
        const claimedGqlIndices = new Set<number>();
        const droppedBoundIncomingIds: string[] = [];
        for (const st of incomingStudents) {
          const boundId = getBoundLmsStudentId(st);
          if (!boundId) continue;
          const matchIdx = reconciledFromGql.findIndex(
            (gqlSt, idx) => !claimedGqlIndices.has(idx) && getBoundLmsStudentId(gqlSt) === boundId
          );
          if (matchIdx >= 0) {
            claimedGqlIndices.add(matchIdx);
          } else {
            droppedBoundIncomingIds.push(boundId);
          }
        }
        if (droppedBoundIncomingIds.length > 0) {
          throw new Error(
            `[Identity Guard] Danh sách API lớp ${classId} bị thiếu học viên đã xác định mã LMS trên giao diện (${droppedBoundIncomingIds.join(", ")}). Đã dừng đồng bộ trước giao dịch để tránh vô hiệu hóa nhầm học viên.`
          );
        }

        const droppedUnboundIncomingNames: string[] = [];
        for (const st of incomingStudents) {
          if (getBoundLmsStudentId(st)) continue;
          const exactDomName = normalizeVietnameseExactName(st.fullName);
          if (!exactDomName) {
            droppedUnboundIncomingNames.push(st.studentId || "(trống)");
            continue;
          }
          let matchIdx = reconciledFromGql.findIndex(
            (gqlSt, idx) =>
              !claimedGqlIndices.has(idx) &&
              Number(gqlSt.isActive ?? 1) === Number(st.isActive ?? 1) &&
              normalizeVietnameseExactName(gqlSt.fullName) === exactDomName
          );
          if (matchIdx < 0) {
            matchIdx = reconciledFromGql.findIndex(
              (gqlSt, idx) =>
                !claimedGqlIndices.has(idx) &&
                normalizeVietnameseExactName(gqlSt.fullName) === exactDomName
            );
          }
          if (matchIdx >= 0) {
            claimedGqlIndices.add(matchIdx);
          } else {
            droppedUnboundIncomingNames.push(
              String(st.fullName || st.studentId || "(trống)").trim()
            );
          }
        }
        if (droppedUnboundIncomingNames.length > 0) {
          throw new Error(
            `[Identity Guard] Danh sách API lớp ${classId} bị thiếu hoặc không khớp học viên hiển thị trên giao diện chưa gắn mã LMS (${droppedUnboundIncomingNames.join(", ")}). Đã dừng đồng bộ trước giao dịch để tránh vô hiệu hóa nhầm học viên.`
          );
        }

        const hasUnboundReconciled = reconciledFromGql.some((st) => !getBoundLmsStudentId(st));
        if (reconciledFromGql.length > 0 && !hasUnboundReconciled && !hasEmptyShellGqlRow) {
          students = reconciledFromGql;
        }
      }
    }

    // [P1 K03 v3.9.38 + Item 07c v3.9.39] Unbound student [Identity Guard]:
    // NEVER skip this check if `students` STILL contains ANY student without a bound `lmsStudentId`
    // (including partial GQL rosters returning empty `student.id`). Fail closed BEFORE opening any
    // SQLite transaction if an unbound row would (1) collide with multiple same-name profiles in DB,
    // (2) revive an inactive bound student without proof of LMS ID, or (3) deactivate/split an
    // existing student whose `studentId` differs (e.g., an active 24-hex row).
    if (students.some((st) => !getBoundLmsStudentId(st))) {
      const existingStudentsBeforeTx =
        typeof studentRepo?.findByClass === "function"
          ? studentRepo.findByClass(classId, false) || []
          : [];
      if (existingStudentsBeforeTx.length > 0) {
        const existingIndex = buildExistingStudentIdentityIndex(existingStudentsBeforeTx);
        for (const st of students) {
          if (getBoundLmsStudentId(st)) continue;
          const slug =
            typeof toVietnameseUpperSlug === "function"
              ? toVietnameseUpperSlug(st.fullName)
              : "";
          if (slug && (existingIndex.existingSlugCounts.get(slug) || 0) > 1) {
            throw new Error(
              `[Identity Guard] Phát hiện nhiều hồ sơ trùng tên '${st.fullName}' trong lớp ${classId} nhưng dữ liệu giao diện thiếu mã học viên LMS và không có danh sách API đối chiếu. Đã chặn lưu để tránh kích hoạt nhầm hồ sơ cũ.`
            );
          }
          const existingSameId = existingIndex.existingById.get(st.studentId);
          if (
            existingSameId &&
            getBoundLmsStudentId(existingSameId) &&
            Number(existingSameId.isActive ?? 1) === 0
          ) {
            throw new Error(
              `[Identity Guard] Chặn kích hoạt lại hồ sơ đã ngừng hoạt động '${existingSameId.studentId}' ('${existingSameId.fullName}', mã LMS '${getBoundLmsStudentId(existingSameId)}') trong lớp ${classId} khi dữ liệu giao diện thiếu mã học viên LMS.`
            );
          }
          const existingSameSlug = slug ? existingIndex.existingBySlug.get(slug) : undefined;
          if (existingSameSlug && existingSameSlug.studentId !== st.studentId) {
            throw new Error(
              `[Identity Guard] Phát hiện xung đột định danh cho học viên '${st.fullName}' trong lớp ${classId}: hồ sơ hiện có '${existingSameSlug.studentId}' khác mã tạm '${st.studentId}' nhưng dữ liệu giao diện thiếu mã LMS và không có danh sách API đối chiếu. Đã chặn lưu để tránh tách trùng hồ sơ.`
            );
          }
        }
      }
    }

    // [K04 v3.9.38] Defense-in-depth: fail closed BEFORE opening any SQLite transaction if the
    // student batch contains two distinct local profiles claiming the same immutable LMS ID.
    const seenBatchLmsIds = new Map<string, string>();
    for (const st of students) {
      const boundId = getBoundLmsStudentId(st);
      if (!boundId) continue;
      const prevSid = seenBatchLmsIds.get(boundId);
      if (prevSid && prevSid !== st.studentId) {
        throw new Error(
          `[Identity Guard] Phát hiện mã học viên LMS bị trùng '${boundId}' giữa '${prevSid}' và '${st.studentId}' trong lớp ${classId}. Đã chặn giao dịch lưu SQLite.`
        );
      }
      seenBatchLmsIds.set(boundId, st.studentId);
    }

    if (
      syncedLmsClassId &&
      !/^(TEST|AUDIT|R\d+|CLASS_|SYNTH)/i.test(classCode)
    ) {
      try {
        saveLmsClassIdMapping(classCode, syncedLmsClassId);
      } catch {}
    }

    let lmsVerifiedSessionsCount = 0;
    const db = getDb();
    const saveTransaction = () => {
      for (const s of sessions) {
        classSessionRepo.upsert(s);
      }
      if (typeof (db as any)?.prepare === "function") {
        const validIds = new Set(students.map((st) => st.studentId));
        const existing =
          typeof studentRepo?.findByClass === "function"
            ? studentRepo.findByClass(classId, false) || []
            : [];
        const delStmt = (db as any).prepare(
          "DELETE FROM students WHERE classId = ? AND studentId = ?"
        );
        const deactivateStmt = (db as any).prepare(
          "UPDATE students SET isActive = 0, updatedAt = datetime('now', 'localtime') WHERE classId = ? AND studentId = ?"
        );
        for (const ex of existing) {
          if (validIds.has(ex.studentId)) continue;
          const hasBoundLmsId = Boolean(String(ex.lmsStudentId || "").trim());
          if (!hasBoundLmsId && /^STU_.*_\d+$/.test(ex.studentId)) {
            delStmt.run(classId, ex.studentId);
          } else if (students.length > 0 && Number(ex.isActive ?? 1) !== 0) {
            // [J01 v3.9.37] Keep departed/replaced student rows & their immutable lmsStudentId intact,
            // marking them inactive locally so stale approvals cannot target a replaced/departed student.
            deactivateStmt.run(classId, ex.studentId);
          }
        }
      }
      for (const st of students) {
        studentRepo.upsert(st);
      }
      if (
        shouldSyncCompletion &&
        typeof (db as any)?.prepare === "function" &&
        Array.isArray(classByIdGqlData?.slots) &&
        classByIdGqlData.slots.length > 0
      ) {
        const resolvedLmsClassIdForSync =
          syncedLmsClassId ||
          String(classByIdGqlData?.id ?? classByIdGqlData?._id ?? "").trim() ||
          undefined;
        lmsVerifiedSessionsCount = this.syncLmsSlotCompletionToSqlite({
          db,
          classId,
          students,
          slots: classByIdGqlData.slots,
          preferLmsVerified,
          ...(resolvedLmsClassIdForSync ? { lmsClassId: resolvedLmsClassIdForSync } : {}),
          ...(studentLetters !== undefined ? { studentLetters } : {}),
          ...(studentLettersStatus !== undefined ? { studentLettersStatus } : {}),
        });
      }
    };

    if (typeof (db as any).transaction === "function") {
      (db as any).transaction(saveTransaction)();
    } else {
      saveTransaction();
    }

    // Auto-detect substitute class (`Lớp Dạy Thay`) & verify LMS class ownership strictly
    try {
      const expectedOwnerKey = String(params.expectedOwnerAccountKey || "").trim();
      const activeIdentityNow =
        typeof _resolveActiveTeacherAccountIdentity === "function"
          ? _resolveActiveTeacherAccountIdentity()
          : null;
      const ownerChangedMidSync = Boolean(
        expectedOwnerKey &&
          activeIdentityNow &&
          typeof _doesAccountIdentityMatch === "function" &&
          !_doesAccountIdentityMatch(activeIdentityNow, expectedOwnerKey, [
            expectedOwnerKey,
          ])
      );

      if (
        !ownerChangedMidSync &&
        classByIdGqlData &&
        typeof _detectSubstituteFromLmsSlots === "function" &&
        typeof _upsertAutoDetectedSubstituteClass === "function"
      ) {
        const subInfo =
          typeof _inspectSubstituteStoreForClass === "function"
            ? _inspectSubstituteStoreForClass(classCode)
            : null;
        const verifiedInfo =
          typeof _inspectTeacherVerifiedClassesForClass === "function"
            ? _inspectTeacherVerifiedClassesForClass(classCode)
            : null;
        const ownershipBefore =
          typeof _isClassOwnershipUnverifiedForActiveAccount === "function"
            ? _isClassOwnershipUnverifiedForActiveAccount(classCode)
            : { unverified: false };
        const hasMultiAccountOrConflictContext = Boolean(
          subInfo?.hasAnyOtherAccountInSubstituteStore ||
            subInfo?.hasOtherAccountEntryForClass ||
            verifiedInfo?.hasAnyOtherAccountInVerifiedStore ||
            ownershipBefore.unverified
        );

        const rawTeacherEnv = String(
          process.env.LMS_USERNAME ||
            process.env.MINDX_USERNAME ||
            config.lmsUsername ||
            ""
        ).trim();
        const currentTeacherEmail =
          activeIdentityNow?.email ||
          (rawTeacherEnv.includes("@") ? rawTeacherEnv.toLowerCase() : "");
        const currentTeacherUsername =
          currentTeacherEmail ||
          rawTeacherEnv ||
          activeIdentityNow?.username ||
          "";
        // Strictly LMS `teacher.id` (NEVER account/Firebase `userId`)
        const explicitCurrentTeacherId = String(params.currentTeacherId || "").trim();
        const currentTeacherIds = Array.from(
          new Set([
            ...(explicitCurrentTeacherId ? [explicitCurrentTeacherId] : []),
            ...(verifiedInfo?.activeLmsTeacherIds || []),
          ])
        );
        const otherAccountTeacherIds = verifiedInfo?.otherAccountLmsTeacherIds || [];
        const otherAccountTeacherIdSet = new Set(otherAccountTeacherIds);

        if (
          explicitCurrentTeacherId &&
          typeof _recordLmsTeacherIdForActiveAccount === "function"
        ) {
          _recordLmsTeacherIdForActiveAccount(explicitCurrentTeacherId, {
            ...(expectedOwnerKey ? { expectedOwnerKey } : {}),
          });
        }

        const extractCandidateFields = (rawEntry: any) => {
          const tObj =
            rawEntry?.teacher && typeof rawEntry.teacher === "object"
              ? rawEntry.teacher
              : rawEntry;
          return {
            candidateTeacherId: String(
              tObj?.id ?? tObj?._id ?? rawEntry?.teacherId ?? ""
            ).trim(),
            candidateEmail: String(tObj?.email ?? rawEntry?.email ?? "").trim(),
            candidateUsername: String(
              tObj?.username ?? rawEntry?.username ?? ""
            ).trim(),
          };
        };

        // Enrich `lmsTeacherIds` when an LMS teacher entry matches the active account by strong full email
        const recordMatchedTeacherIdIfStrongEmail = (rawEntry: any) => {
          if (!currentTeacherEmail) return;
          const f = extractCandidateFields(rawEntry);
          if (
            !f.candidateTeacherId ||
            otherAccountTeacherIdSet.has(f.candidateTeacherId) ||
            (explicitCurrentTeacherId &&
              f.candidateTeacherId !== explicitCurrentTeacherId)
          ) {
            return;
          }
          const candEmailLower = f.candidateEmail.toLowerCase();
          const candUserLower = f.candidateUsername.toLowerCase();
          const candFullEmail = candEmailLower.includes("@")
            ? candEmailLower
            : candUserLower.includes("@")
              ? candUserLower
              : "";
          if (candFullEmail && candFullEmail === currentTeacherEmail) {
            if (!currentTeacherIds.includes(f.candidateTeacherId)) {
              currentTeacherIds.push(f.candidateTeacherId);
            }
            if (typeof _recordLmsTeacherIdForActiveAccount === "function") {
              _recordLmsTeacherIdForActiveAccount(f.candidateTeacherId, {
                ...(expectedOwnerKey ? { expectedOwnerKey } : {}),
              });
            }
          }
        };

        if (Array.isArray(classByIdGqlData?.teachers)) {
          for (const t of classByIdGqlData.teachers) {
            if (t && typeof t === "object" && t.isActive !== false) {
              recordMatchedTeacherIdIfStrongEmail(t);
            }
          }
        }
        if (Array.isArray(classByIdGqlData?.slots)) {
          for (const slot of classByIdGqlData.slots) {
            if (Array.isArray(slot?.teacherAttendance)) {
              for (const ta of slot.teacherAttendance) {
                recordMatchedTeacherIdIfStrongEmail(ta);
              }
            }
            if (Array.isArray(slot?.teachers)) {
              for (const st of slot.teachers) {
                if (st && typeof st === "object" && st.isActive !== false) {
                  recordMatchedTeacherIdIfStrongEmail(st);
                }
              }
            }
          }
        }

        // Single-teacher machine without a resolved API `teacher.id` (e.g. Playwright fallback
        // on real GetClassById payloads that carry `{ id, fullName, username }` without `email`)
        // still preserves all 3 strong conflict checks while allowing bare-username fallback.
        const allowSingleTeacherBareUsernameFallback =
          !hasMultiAccountOrConflictContext &&
          currentTeacherIds.length === 0 &&
          otherAccountTeacherIds.length === 0;
        const strictTeacherIdMatch = !allowSingleTeacherBareUsernameFallback;

        const detection = _detectSubstituteFromLmsSlots({
          slots: classByIdGqlData?.slots,
          classTeachers: classByIdGqlData?.teachers,
          currentTeacherUsername,
          currentTeacherEmail: currentTeacherEmail || undefined,
          currentTeacherId: explicitCurrentTeacherId || undefined,
          currentTeacherIds,
          otherAccountTeacherIds,
          hasMultiAccountOrConflictContext,
          strictTeacherIdMatch,
          ...(params.myScheduledSlotIds !== undefined
            ? { myScheduledSlotIds: params.myScheduledSlotIds }
            : {}),
          classStatus: classByIdGqlData?.status,
        });

        const matchesActiveTeacherStrict = (
          rawEntry: any,
          rejectUnmatchedId = strictTeacherIdMatch
        ): boolean => {
          const f = extractCandidateFields(rawEntry);
          if (typeof _matchesActiveTeacherRecordStrict === "function") {
            return _matchesActiveTeacherRecordStrict({
              candidateTeacherId: f.candidateTeacherId,
              candidateEmail: f.candidateEmail,
              candidateUsername: f.candidateUsername,
              currentTeacherId: explicitCurrentTeacherId || undefined,
              currentTeacherIds,
              currentEmail: currentTeacherEmail || undefined,
              currentUsername: currentTeacherUsername,
              otherAccountTeacherIds,
              hasMultiAccountOrConflictContext,
              rejectBareUsernameWhenCandidateHasUnmatchedId: rejectUnmatchedId,
            });
          }
          if (typeof _matchesTeacherIdentifierStrict === "function") {
            return (
              _matchesTeacherIdentifierStrict(
                f.candidateEmail,
                currentTeacherUsername
              ) ||
              _matchesTeacherIdentifierStrict(
                f.candidateUsername,
                currentTeacherUsername
              )
            );
          }
          return false;
        };

        const activeClassTeachers = Array.isArray(classByIdGqlData?.teachers)
          ? classByIdGqlData.teachers.filter(
              (t: any) => t && typeof t === "object" && t.isActive !== false
            )
          : [];
        const isListedInActiveClassTeachers = activeClassTeachers.some((t: any) =>
          matchesActiveTeacherStrict(t, strictTeacherIdMatch)
        );
        const isLmsConfirmedForActiveTeacher =
          detection.mySessionCount > 0 ||
          detection.myScheduledSessions.length > 0 ||
          isListedInActiveClassTeachers;

        const hasLmsTeacherOrSlotEvidence =
          activeClassTeachers.length > 0 ||
          detection.totalTeacherAnnotatedSessions > 0 ||
          (params.myScheduledSlotIds !== undefined &&
            params.myScheduledSlotIds !== null);

        if (isLmsConfirmedForActiveTeacher) {
          _upsertAutoDetectedSubstituteClass(classCode, detection, {
            verificationTier: "STRONG_V2",
            ...(expectedOwnerKey ? { expectedOwnerKey } : {}),
          });
          if (typeof _recordLmsVerifiedClassesForActiveAccount === "function") {
            _recordLmsVerifiedClassesForActiveAccount([classCode], {
              mode: "merge",
              ...(expectedOwnerKey ? { expectedOwnerKey } : {}),
            });
          }
        } else if (hasLmsTeacherOrSlotEvidence) {
          // On a single-teacher machine with unknown `currentTeacherId`, avoid revoking
          // an already-verified own class merely because `teacherByUserId` wasn't available
          // during Playwright fallback when bare username still matches with zero conflicts.
          const isSingleTeacherUnresolvedBareUsername =
            !hasMultiAccountOrConflictContext &&
            currentTeacherIds.length === 0 &&
            otherAccountTeacherIds.length === 0 &&
            (activeClassTeachers.some((t: any) => matchesActiveTeacherStrict(t, false)) ||
              (Array.isArray(classByIdGqlData?.slots) &&
                classByIdGqlData.slots.some(
                  (slot: any) =>
                    (Array.isArray(slot?.teacherAttendance) &&
                      slot.teacherAttendance.some((ta: any) =>
                        matchesActiveTeacherStrict(ta, false)
                      )) ||
                    (Array.isArray(slot?.teachers) &&
                      slot.teachers.some(
                        (st: any) =>
                          st &&
                          typeof st === "object" &&
                          st.isActive !== false &&
                          matchesActiveTeacherStrict(st, false)
                      ))
                )));

          if (
            !isSingleTeacherUnresolvedBareUsername &&
            typeof _revokeAutoVerifiedOwnershipForActiveAccount === "function"
          ) {
            _revokeAutoVerifiedOwnershipForActiveAccount(classCode, {
              ...(expectedOwnerKey ? { expectedOwnerKey } : {}),
            });
          }
        }
      }
    } catch {
      // Never fail class sync due to substitute detection persistence
    }

    const activeStudentsCount = students.filter((s) => s.isActive).length;

    jobLogRepo.add({
      jobId,
      jobType: "SYNC_CLASS",
      classId,
      level: "SUCCESS",
      message: `Đồng bộ thành công lớp ${classCode}${sourceLabel ? ` (${sourceLabel})` : ""}: ${sessions.length} buổi học (Buổi hiện tại: ${latestActiveSessionId || "N/A"}), ${students.length} học viên (${activeStudentsCount} đang hoạt động).`,
    });

    return {
      success: true,
      classId,
      classCode,
      ...(syncedLmsClassId ? { lmsClassId: syncedLmsClassId } : {}),
      sessionsCount: sessions.length,
      studentsCount: students.length,
      activeStudentsCount,
      latestActiveSessionId,
      lmsVerifiedSessionsCount,
      sessions,
      students,
    };
  }

  private static async syncClassViaApi(
    classCode: string,
    options: SyncClassOptions | undefined,
    jobId: string,
    startedOwnerKey?: string
  ): Promise<SyncClassResult> {
    safeEnsureQueueNotStoppedSync();
    const classId = classCode;
    const shouldSyncCompletion = options?.syncLmsCompletionStatus !== false;
    const preferLmsVerified = options?.preferLmsVerified ?? Boolean(options?.forceFreshDrawer);

    let targetLmsId = "";
    const cached = resolveKnownLmsClassId(classCode);
    if (
      cached.lmsClassId &&
      isValidLmsClassObjectId(cached.lmsClassId) &&
      cached.lmsClassId.toUpperCase() !== classCode
    ) {
      targetLmsId = cached.lmsClassId;
    }

    let clsPayload: any = null;
    if (targetLmsId) {
      const byCached = await _lmsHttpClient.getClassById("TEACHER", targetLmsId);
      const cachedCode = String(
        byCached.clsPayload?.name || byCached.clsPayload?.code || ""
      )
        .trim()
        .toUpperCase();
      if (byCached.clsPayload && (!cachedCode || cachedCode === classCode)) {
        clsPayload = byCached.clsPayload;
      }
    }

    if (!clsPayload) {
      const foundCls = await _lmsHttpClient.findClassByCode("TEACHER", classCode);
      const foundId = String(foundCls?.id ?? foundCls?._id ?? "").trim();
      if (!foundId) {
        throw new Error(`Không tìm thấy lớp ${classCode} qua API LMS.`);
      }
      const byFound = await _lmsHttpClient.getClassById("TEACHER", foundId);
      if (!byFound.clsPayload) {
        throw new Error(byFound.error || `Không tải được chi tiết lớp ${classCode} qua API LMS.`);
      }
      clsPayload = byFound.clsPayload;
    }

    const payloadCode = String(
      clsPayload?.name || clsPayload?.code || clsPayload?.classCode || ""
    )
      .trim()
      .toUpperCase();
    if (payloadCode && payloadCode !== classCode) {
      throw new Error(
        `API GetClassById trả về sai lớp ('${payloadCode}' !== '${classCode}').`
      );
    }

    const { sessions, latestActiveSessionId } = this.buildSessionsFromGetClassById(
      clsPayload,
      classId,
      classCode
    );
    const students = this.buildStudentsFromGetClassById(clsPayload, classId);

    if (sessions.length === 0 || students.length === 0) {
      throw new Error(
        `Dữ liệu API lớp ${classCode} chưa đủ (${sessions.length} buổi học, ${students.length} học viên).`
      );
    }

    const rawGqlId = String(clsPayload?.id ?? clsPayload?._id ?? targetLmsId ?? "").trim();
    const syncedLmsClassId =
      isValidLmsClassObjectId(rawGqlId) && rawGqlId.toUpperCase() !== classCode
        ? rawGqlId
        : undefined;

    let myScheduledSlotIds: Set<string> | string[] | null | undefined =
      options?.myScheduledSlotIds;
    let currentTeacherId = String(options?.currentTeacherId || "").trim();
    if (
      myScheduledSlotIds === undefined &&
      typeof _lmsHttpClient?.fetchMyTeacherScheduleSlotMap === "function"
    ) {
      const schedMap = await _lmsHttpClient
        .fetchMyTeacherScheduleSlotMap()
        .catch((err) => {
          if (safeIsQueueStoppedErrorSync(err)) throw err;
          return null;
        });
      if (schedMap) {
        myScheduledSlotIds =
          schedMap.slotIdsByClassCode.get(classCode) ?? new Set<string>();
        if (!currentTeacherId && schedMap.teacherId) {
          currentTeacherId = String(schedMap.teacherId).trim();
        }
      }
    }
    if (
      !currentTeacherId &&
      typeof _lmsHttpClient?.getTeacherProfileByCurrentToken === "function"
    ) {
      const teacherProfile = await _lmsHttpClient
        .getTeacherProfileByCurrentToken("TEACHER", { noPlaywrightBootstrap: true })
        .catch((err) => {
          if (safeIsQueueStoppedErrorSync(err)) throw err;
          return null;
        });
      if (teacherProfile?.id) {
        currentTeacherId = String(teacherProfile.id).trim();
      }
    }

    let studentLetters: any[] | undefined;
    let studentLettersStatus: SyncStudentLettersStatus = "UNAVAILABLE";
    const hasSession14Slot =
      shouldSyncCompletion &&
      Array.isArray(clsPayload?.slots) &&
      clsPayload.slots.some((slot: any, idx: number) => {
        if (!slot || typeof slot !== "object") return false;
        const sn = typeof slot.index === "number" ? slot.index + 1 : idx + 1;
        return sn === 14;
      });
    if (
      hasSession14Slot &&
      syncedLmsClassId &&
      typeof _lmsHttpClient?.findStudentLettersByClass === "function"
    ) {
      try {
        const lettersRes = await _lmsHttpClient.findStudentLettersByClass(
          "TEACHER",
          syncedLmsClassId
        );
        studentLetters = Array.isArray(lettersRes?.letters) ? lettersRes.letters : [];
        if (
          lettersRes?.status === "COMPLETE" ||
          lettersRes?.status === "INCOMPLETE" ||
          lettersRes?.status === "ERROR"
        ) {
          studentLettersStatus = lettersRes.status;
        } else {
          studentLettersStatus = lettersRes?.error ? "ERROR" : "UNAVAILABLE";
        }
      } catch (err) {
        if (safeIsQueueStoppedErrorSync(err)) throw err;
        studentLetters = [];
        studentLettersStatus = "ERROR";
      }
    }

    return this.persistSyncedClassData({
      jobId,
      classId,
      classCode,
      sessions,
      students,
      latestActiveSessionId,
      classByIdGqlData: clsPayload,
      syncedLmsClassId,
      shouldSyncCompletion,
      preferLmsVerified,
      sourceLabel: "API thuần",
      myScheduledSlotIds,
      ...(currentTeacherId ? { currentTeacherId } : {}),
      ...(startedOwnerKey ? { expectedOwnerAccountKey: startedOwnerKey } : {}),
      ...(studentLetters !== undefined ? { studentLetters } : {}),
      studentLettersStatus,
    });
  }

  /**
   * Synchronizes class details, schedule/sessions, and student roster from LMS into SQLite.
   * Locked strictly by classCode / classId (normalized to UPPERCASE).
   */
  public static async syncClass(
    rawClassCode: string,
    options?: SyncClassOptions
  ): Promise<SyncClassResult> {
    const classCode = rawClassCode.trim().toUpperCase();
    const shouldSyncCompletion = options?.syncLmsCompletionStatus !== false;
    const preferLmsVerified = options?.preferLmsVerified ?? Boolean(options?.forceFreshDrawer);
    const startedOwnerKey =
      String(options?.expectedOwnerAccountKey || "").trim() ||
      (typeof _resolveActiveTeacherAccountIdentity === "function"
        ? _resolveActiveTeacherAccountIdentity().ownerKey
        : undefined);
    const jobId = `sync_${classCode}_${Date.now()}`;
    jobLogRepo.add({
      jobId,
      jobType: "SYNC_CLASS",
      level: "INFO",
      message: `Bắt đầu đồng bộ dữ liệu lớp ${classCode} từ LMS...`,
    });

    if (safeIsLmsApiReadEnabled({ forcePlaywright: options?.forcePlaywright })) {
      try {
        return await this.syncClassViaApi(classCode, options, jobId, startedOwnerKey);
      } catch (apiErr: any) {
        const rawApiErrMsg = apiErr instanceof Error ? apiErr.message : String(apiErr || "");
        const isIdentityGuardErr =
          /\[Identity Guard\]/i.test(rawApiErrMsg) ||
          /\[studentRepo\]\s*Chặn gán lại mã/i.test(rawApiErrMsg) ||
          /Xung đột định danh học viên/i.test(rawApiErrMsg);
        if (
          safeIsQueueStoppedErrorSync(apiErr) ||
          isIdentityGuardErr ||
          safeIsLmsAuthFailureErrorSync(apiErr) ||
          safeIsLmsTransientAuthErrorSync(apiErr)
        ) {
          const stopMsg = safeRedactSecretsSync(apiErr);
          jobLogRepo.add({
            jobId,
            jobType: "SYNC_CLASS",
            classId: classCode,
            level: "ERROR",
            message: `Lỗi đồng bộ lớp ${classCode}: ${stopMsg}`,
          });
          return {
            success: false,
            classId: classCode,
            classCode,
            sessionsCount: 0,
            studentsCount: 0,
            activeStudentsCount: 0,
            sessions: [],
            students: [],
            error: stopMsg,
          };
        }
        jobLogRepo.add({
          jobId,
          jobType: "SYNC_CLASS",
          classId: classCode,
          level: "WARN",
          message: `Đọc API lớp ${classCode} chưa xong (${safeRedactSecretsSync(apiErr)}). Chuyển sang Playwright dự phòng...`,
        });
      }
    }

    const browserManager = BrowserManager.getInstance();
    const page =
      typeof browserManager.getPage === "function"
        ? await browserManager.getPage()
        : (await browserManager.getContext()).pages()[0] ||
          (await (await browserManager.getContext()).newPage());
    const interceptor = createNetworkInterceptor(page);

    let classByIdGqlData: any = null;
    const freshClassByIdRequests = new Set<any>();
    const pendingClassByIdTasks = new Set<Promise<void>>();
    const canListenNetwork =
      typeof (page as any)?.on === "function" &&
      typeof (page as any)?.off === "function";

    const onRequest = (req: any) => {
      try {
        if (typeof req?.method === "function" && req.method() !== "POST") return;
        const reqBody = req?.postDataJSON?.();
        if (reqBody?.operationName === "GetClassById") {
          freshClassByIdRequests.add(req);
        }
      } catch {}
    };

    const onResponse = async (res: any) => {
      try {
        const resUrl = typeof res?.url === "function" ? res.url() : "";
        const reqObj = typeof res?.request === "function" ? res.request() : null;
        if (!resUrl.includes("mindx.edu.vn") || !reqObj) return;
        if (typeof reqObj.method === "function" && reqObj.method() !== "POST") return;
        let reqBody: any;
        try {
          reqBody = reqObj.postDataJSON?.();
        } catch {
          return;
        }
        if (reqBody?.operationName !== "GetClassById") return;
        if (freshClassByIdRequests.size > 0 && !freshClassByIdRequests.has(reqObj)) return;

        const task = (async () => {
          try {
            const status = typeof res.status === "function" ? res.status() : 200;
            if (status !== 200 && status !== 201) return;
            const resJson = await res.json();
            if (resJson && Array.isArray(resJson.errors) && resJson.errors.length > 0) return;
            const clsPayload =
              resJson?.data?.classesById ||
              resJson?.data?.class ||
              resJson?.data?.getClassById;
            if (!clsPayload || typeof clsPayload !== "object") return;
            const payloadCode = String(
              clsPayload.name || clsPayload.code || clsPayload.classCode || ""
            )
              .trim()
              .toUpperCase();
            if (payloadCode && payloadCode !== classCode) return;
            classByIdGqlData = clsPayload;
          } catch {}
        })();
        pendingClassByIdTasks.add(task);
        try {
          await task;
        } finally {
          pendingClassByIdTasks.delete(task);
        }
      } catch {}
    };

    if (canListenNetwork) {
      (page as any).on("request", onRequest);
      (page as any).on("response", onResponse);
    }

    try {
      // 1. Ensure authenticated on MindX LMS
      await authService.ensureAuthenticated("LMS");

      // 2. Navigate to LMS Classes page if not already there
      const isOnClassesPathname = (rawUrl: string) => {
        const { hostname, pathname } = parseUrlParts(rawUrl);
        if (!hostname) {
          return rawUrl.includes("/class") || rawUrl.includes("/classes");
        }
        return (
          hostname === "lms.mindx.edu.vn" &&
          !isLoginHostOrPath(rawUrl, "lms.mindx.edu.vn") &&
          (pathname.includes("/class") || pathname.includes("/classes"))
        );
      };
      const currentUrl = typeof page.url === "function" ? page.url() : "";
      const currentParts = parseUrlParts(currentUrl);
      if (
        currentUrl &&
        (currentParts.pathname.includes("/dashboard") || !isOnClassesPathname(currentUrl))
      ) {
        jobLogRepo.add({
          jobId,
          jobType: "SYNC_CLASS",
          level: "INFO",
          message: `Điều hướng tới danh sách lớp học LMS...`,
        });
        const sidebarClassesItems = page.locator(
          '[data-testid="sidebar"] :text-is("Classes"), .MuiDrawer-docked :text-is("Classes"), aside :text-is("Classes"), nav :text-is("Classes"), :text-is("Classes"), :text-is("Lớp học")'
        );
        const initialCount = await sidebarClassesItems.count().catch(() => 0);
        if (initialCount > 0) {
          if (initialCount === 1) {
            await sidebarClassesItems.first().click({ force: true }).catch(() => {});
            await page.waitForTimeout(700);
          }
          const afterExpandCount = await sidebarClassesItems.count().catch(() => 0);
          if (afterExpandCount >= 2) {
            await sidebarClassesItems.nth(1).click({ force: true }).catch(() => {});
          } else {
            const classMenu = page
              .locator(
                'a[href*="class"], .ant-menu-item:has-text("Lớp học"), a:has-text("Lớp học"), span:has-text("Lớp học"), [aria-label*="Lớp học"]'
              )
              .first();
            if (await classMenu.isVisible().catch(() => false)) {
              await classMenu.click();
            } else {
              await sidebarClassesItems.first().click({ force: true }).catch(() => {});
            }
          }
          await page.waitForTimeout(2000);
        } else {
          const classMenu = page
            .locator(
              'a[href*="class"], .ant-menu-item:has-text("Lớp học"), a:has-text("Lớp học"), span:has-text("Lớp học"), [aria-label*="Lớp học"]'
            )
            .first();
          if (await classMenu.isVisible().catch(() => false)) {
            await classMenu.click();
            await page.waitForTimeout(2000);
          }
        }
        const afterNavUrl = typeof page.url === "function" ? page.url() : "";
        if (!isOnClassesPathname(afterNavUrl)) {
          await page.goto(`${config.lmsUrl.replace(/\/+$/, "")}/admin/classes`, {
            waitUntil: "domcontentloaded",
            timeout: 30000,
          }).catch(() => {});
          await page.waitForTimeout(1500);
        }
      }

      await interceptor.dismissForbiddenToast();

      // If forceFreshDrawer is requested on a real browser page, try in-drawer Refresh first when already on this class;
      // otherwise close any pre-existing drawer so GetClassById fires fresh
      if (options?.forceFreshDrawer && typeof (page as any).keyboard?.press === "function") {
        // Close any open modal dialog first so Escape closes the Drawer rather than only a dialog
        const openDialog = page.locator('[role="dialog"]').first();
        if (await openDialog.isVisible().catch(() => false)) {
          await (page as any).keyboard.press("Escape").catch(() => {});
          await page.waitForTimeout(250);
        }
        const preExistingDrawer = page
          .locator('div[aria-labelledby="class-detail"], .MuiDrawer-paperAnchorRight')
          .first();
        if (await preExistingDrawer.isVisible().catch(() => false)) {
          const preDrawerText = (await preExistingDrawer.innerText().catch(() => "")).toUpperCase();
          const escapedCode = classCode.toUpperCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
          const sameClassDrawer =
            preDrawerText.length > 0 &&
            new RegExp(`(^|[^A-Z0-9])${escapedCode}([^A-Z0-9]|$)`).test(preDrawerText);

          if (sameClassDrawer) {
            const refreshBtn = preExistingDrawer
              .locator(
                'button:has([data-testid="RefreshIcon"]), button[aria-label*="refresh" i], button[aria-label*="làm mới" i], button[title*="Làm mới" i]'
              )
              .first();
            if (await refreshBtn.isVisible().catch(() => false)) {
              await refreshBtn.click({ force: true }).catch(() => {});
              for (let w = 0; w < 5 && freshClassByIdRequests.size === 0; w++) {
                await page.waitForTimeout(90);
              }
            }
          }

          if (freshClassByIdRequests.size === 0) {
            const backBtn = preExistingDrawer.locator('button:has-text("Back")').first();
            if (await backBtn.isVisible().catch(() => false)) {
              await backBtn.click({ force: true }).catch(() => {});
            } else {
              await (page as any).keyboard.press("Escape").catch(() => {});
            }
            await page.waitForTimeout(350);
            if (await preExistingDrawer.isVisible().catch(() => false)) {
              const backdrop = page.locator(".MuiBackdrop-root").first();
              if (await backdrop.isVisible().catch(() => false)) {
                await backdrop.click({ position: { x: 10, y: 10 }, force: true }).catch(() => {});
                await page.waitForTimeout(350);
              }
            }
          }
        }
      }

      // 3. Open the drawer for target class
      jobLogRepo.add({
        jobId,
        jobType: "SYNC_CLASS",
        level: "INFO",
        message: `Đang tìm và mở Drawer chi tiết của lớp ${classCode}...`,
      });
      await LmsHelpers.openClassDrawer(page, classCode);

      // Strictly lock classId to normalized uppercase classCode
      const classId = classCode;

      // 4. Scrape Sessions & Active Slot from "Nhận xét / Comments" tab (#tab-10)
      jobLogRepo.add({
        jobId,
        jobType: "SYNC_CLASS",
        classId,
        level: "INFO",
        message: `Đang quét danh sách buổi học (Slots) từ tab Comments cho lớp ${classCode}...`,
      });
      await LmsHelpers.switchDrawerTab(page, SELECTORS.tabs.comments);
      await page.waitForTimeout(1200);
      await interceptor.dismissForbiddenToast();

      const scrapedSessionData = await this.scrapeSessions(page, classId, classCode);
      const sessions = scrapedSessionData.sessions;
      let latestActiveSessionId = scrapedSessionData.latestActiveSessionId;

      // 5. Scrape Students from "Học viên" tab
      jobLogRepo.add({
        jobId,
        jobType: "SYNC_CLASS",
        classId,
        level: "INFO",
        message: `Đang quét tab Học viên (Students) cho lớp ${classCode}...`,
      });
      await LmsHelpers.switchDrawerTab(page, SELECTORS.tabs.students);
      await page.waitForTimeout(1000);
      await interceptor.dismissForbiddenToast();

      const students = await this.scrapeStudents(page, classId);

      // Strict Completeness Guardrail: Abort if sessions or students are empty to protect existing SQLite records
      if (sessions.length === 0 || students.length === 0) {
        await page.screenshot({ path: "data/debug_sync_empty.png" }).catch(() => {});
        throw new Error(
          `Dữ liệu đồng bộ lớp ${classCode} chưa tải đủ (${sessions.length} buổi học, ${students.length} học viên) do máy chủ LMS phản hồi chậm hoặc mất kết nối. Đã hủy cập nhật để bảo vệ dữ liệu hiện có trong SQLite.`
        );
      }

      if (pendingClassByIdTasks.size > 0) {
        await Promise.allSettled(Array.from(pendingClassByIdTasks));
      }

      const rawGqlId = String(
        classByIdGqlData?.id ?? classByIdGqlData?._id ?? ""
      ).trim();
      const drawerUrlId = extractLmsClassIdFromDrawerUrl(
        typeof page.url === "function" ? page.url() : ""
      );
      const syncedLmsClassId =
        isValidLmsClassObjectId(rawGqlId) && rawGqlId.toUpperCase() !== classCode
          ? rawGqlId
          : drawerUrlId && drawerUrlId.toUpperCase() !== classCode
            ? drawerUrlId
            : undefined;

      // Enrich session dates from GetClassById.slots and weekly +7 days schedule up to today (<= todayEndOfDayMs),
      // advancing latestActiveSessionId when a session falls on today even before the class hour unlocks the DOM slot.
      const enrichedSchedule = enrichClassSessionsWithScheduleDates({
        classCode,
        sessions,
        latestActiveSessionId,
        slots: Array.isArray(classByIdGqlData?.slots) ? classByIdGqlData.slots : null,
      });
      latestActiveSessionId = enrichedSchedule.latestActiveSessionId;

      let pwCurrentTeacherId = String(options?.currentTeacherId || "").trim();
      if (
        !pwCurrentTeacherId &&
        typeof _lmsHttpClient?.getTeacherProfileByCurrentToken === "function"
      ) {
        const teacherProfile = await _lmsHttpClient
          .getTeacherProfileByCurrentToken("TEACHER", { noPlaywrightBootstrap: true })
          .catch(() => null);
        if (teacherProfile?.id) {
          pwCurrentTeacherId = String(teacherProfile.id).trim();
        }
      }

      return this.persistSyncedClassData({
        jobId,
        classId,
        classCode,
        sessions,
        students,
        latestActiveSessionId,
        classByIdGqlData,
        syncedLmsClassId,
        shouldSyncCompletion,
        preferLmsVerified,
        myScheduledSlotIds: options?.myScheduledSlotIds,
        ...(pwCurrentTeacherId ? { currentTeacherId: pwCurrentTeacherId } : {}),
        ...(startedOwnerKey ? { expectedOwnerAccountKey: startedOwnerKey } : {}),
      });
    } catch (err: any) {
      const errMsg = err instanceof Error ? err.message : String(err);
      jobLogRepo.add({
        jobId,
        jobType: "SYNC_CLASS",
        level: "ERROR",
        message: `Lỗi đồng bộ lớp ${classCode}: ${errMsg}`,
      });
      return {
        success: false,
        classId: classCode,
        classCode,
        sessionsCount: 0,
        studentsCount: 0,
        activeStudentsCount: 0,
        sessions: [],
        students: [],
        error: errMsg,
      };
    } finally {
      if (canListenNetwork) {
        try {
          (page as any).off("request", onRequest);
          (page as any).off("response", onResponse);
        } catch {}
      }
    }
  }

  /**
   * Synchronizes already-completed LMS session comments & Session 14 evaluations from GetClassById.slots
   * into SQLite so "📌 Việc cần làm hôm nay" reflects real-time LMS completion status.
   */
  public static syncLmsSlotCompletionToSqlite(params: {
    db: any;
    classId: string;
    students: StudentRecord[];
    slots: any[];
    preferLmsVerified?: boolean;
    studentLetters?: any[];
    studentLettersStatus?: SyncStudentLettersStatus;
    lmsClassId?: string;
  }): number {
    const {
      db,
      classId,
      students,
      slots,
      preferLmsVerified = false,
      studentLetters,
      studentLettersStatus,
      lmsClassId,
    } = params;
    if (!db || typeof db.prepare !== "function" || !Array.isArray(slots) || slots.length === 0) {
      return 0;
    }

    const effectiveStudentLettersStatus: SyncStudentLettersStatus =
      studentLettersStatus ?? "UNAVAILABLE";
    const normalizedExpectedLmsClassId = String(lmsClassId || "").trim();

    const dbLmsIdByStudentId = new Map<string, string>();
    const dbSlugCounts = new Map<string, number>();
    try {
      const dbStudentsStmt = db.prepare(
        `SELECT studentId, fullName, lmsStudentId FROM students WHERE classId = ?`
      );
      const dbRows =
        typeof dbStudentsStmt?.all === "function"
          ? (dbStudentsStmt.all(classId) as Array<{
              studentId: string;
              fullName?: string;
              lmsStudentId?: string | null;
            }>)
          : [];
      for (const row of dbRows) {
        const sid = String(row?.studentId || "").trim();
        const lmsId = String(row?.lmsStudentId || "").trim();
        if (sid && lmsId) {
          dbLmsIdByStudentId.set(sid, lmsId);
        }
        const slug =
          row?.fullName && typeof toVietnameseUpperSlug === "function"
            ? toVietnameseUpperSlug(row.fullName)
            : "";
        if (slug) {
          dbSlugCounts.set(slug, (dbSlugCounts.get(slug) || 0) + 1);
        }
      }
    } catch {}

    const resolveEffectiveBoundLmsId = (st?: StudentRecord): string => {
      if (!st) return "";
      const direct = getBoundLmsStudentId(st);
      if (direct) return direct;
      return dbLmsIdByStudentId.get(st.studentId) || "";
    };

    const byId = new Map<string, StudentRecord>();
    const byLmsId = new Map<string, StudentRecord>();
    const lmsIdCounts = new Map<string, number>();
    const slugCounts = new Map<string, number>();
    const bySlug = new Map<string, StudentRecord>();
    for (const st of students) {
      byId.set(st.studentId, st);
      const boundLmsId = resolveEffectiveBoundLmsId(st);
      if (boundLmsId) {
        lmsIdCounts.set(boundLmsId, (lmsIdCounts.get(boundLmsId) || 0) + 1);
        if (!byLmsId.has(boundLmsId) || st.studentId === boundLmsId) {
          byLmsId.set(boundLmsId, st);
        }
      }
      const slug = typeof toVietnameseUpperSlug === "function" ? toVietnameseUpperSlug(st.fullName) : "";
      if (slug) {
        slugCounts.set(slug, (slugCounts.get(slug) || 0) + 1);
        bySlug.set(slug, st);
      }
    }

    const resolveStudentByUniqueCrmId = (cid: string): StudentRecord | undefined => {
      if (!cid) return undefined;
      if (lmsIdCounts.get(cid) === 1 && byLmsId.has(cid)) {
        return byLmsId.get(cid);
      }
      if ((lmsIdCounts.get(cid) || 0) === 0 && byId.has(cid)) {
        const candidate = byId.get(cid)!;
        const candidateBoundLmsId = resolveEffectiveBoundLmsId(candidate);
        if (!candidateBoundLmsId || candidateBoundLmsId === cid) {
          return candidate;
        }
      }
      return undefined;
    };

    // [P1.1 v3.9.41] Index authoritative `studentLetters` strictly by unique student identity
    // and classId (never leaking cross-class letters; preserving duplicates so conflicts fail closed).
    const lettersByStudentId = new Map<string, any[]>();
    if (Array.isArray(studentLetters)) {
      for (const ltr of studentLetters) {
        if (!ltr || typeof ltr !== "object") continue;
        const ltrClassId = String(ltr.classId || "").trim();
        if (
          ltrClassId &&
          normalizedExpectedLmsClassId &&
          ltrClassId !== normalizedExpectedLmsClassId
        ) {
          continue;
        }
        const ltrStudentId = String(ltr.studentId || "").trim();
        if (!ltrStudentId) continue;
        const matched = resolveStudentByUniqueCrmId(ltrStudentId);
        if (!matched) continue;
        const list = lettersByStudentId.get(matched.studentId) || [];
        list.push(ltr);
        lettersByStudentId.set(matched.studentId, list);
      }
    }

    const computeHashSafe = (text: string): string => {
      if (typeof _calculateSha256 === "function") {
        return _calculateSha256(text);
      }
      return `sha_${text.length}_${text.slice(0, 16)}`;
    };

    const parseSyncDbTimestampMs = (raw?: string | null): number | null => {
      const s = String(raw || "").trim();
      if (!s) return null;
      const t = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(s)
        ? Date.parse(s.replace(" ", "T"))
        : Date.parse(s);
      return Number.isFinite(t) ? t : null;
    };

    const normalizeSyncCompare = (val?: string | null): string =>
      String(val || "")
        .replace(/[\u200B\uFEFF]/g, "")
        .replace(/^\s*\*\*[^*\n]+\*\*\s*\r?\n+(?=\s*[-•*]\s*\*\*Điểm mạnh)/i, "")
        .replace(/\*\*([^*\n]+)\*\*/g, "$1")
        .normalize("NFC")
        .replace(/\s+/g, " ")
        .replace(/\s+([.,;:!?])/g, "$1")
        .trim()
        .replace(/^-\s*(?:Đánh giá chung|General assessment|Nhận xét chung)\s*:\s*/i, "")
        .trim();

    const syllabusListForSync = getSafeSyllabusListSync();
    const selectFbStmt = db.prepare(
      `SELECT status, finalText, contentHash, attendanceStatus, verifiedAt, reconciliationAlert, versionMetaJson, checkpointDataJson
       FROM session_feedbacks
       WHERE classId = ? AND sessionId = ? AND studentId = ?`
    );
    const upsertFbCheckpointDraftStmt = db.prepare(
      `INSERT INTO session_feedbacks (
         classId, sessionId, studentId, attendanceStatus,
         quickTagsJson, teacherNote, strengths, improvements, actionPlan,
         finalText, contentHash, status, verifiedAt, errorMessage, reconciliationAlert, versionMetaJson, checkpointDataJson, updatedAt
       ) VALUES (
         @classId, @sessionId, @studentId, @attendanceStatus,
         '[]', '', '', '', '',
         '', '', 'DRAFT', NULL, NULL, NULL, @versionMetaJson, @checkpointDataJson, datetime('now', 'localtime')
       )
       ON CONFLICT(classId, sessionId, studentId) DO UPDATE SET
         attendanceStatus = CASE WHEN excluded.attendanceStatus <> 'UNKNOWN' THEN excluded.attendanceStatus ELSE session_feedbacks.attendanceStatus END,
         finalText = CASE WHEN @hasUpdatedFinalText = 1 THEN @finalText ELSE session_feedbacks.finalText END,
         contentHash = CASE
           WHEN @demoteApproved = 1 AND session_feedbacks.status IN ('APPROVED', 'VERIFIED') THEN ''
           ELSE session_feedbacks.contentHash
         END,
         status = CASE
           WHEN @demoteApproved = 1 AND session_feedbacks.status IN ('APPROVED', 'VERIFIED') THEN 'DRAFT'
           WHEN @demoteToApproved = 1 AND session_feedbacks.status = 'VERIFIED' THEN 'APPROVED'
           ELSE session_feedbacks.status
         END,
         verifiedAt = CASE
           WHEN @demoteApproved = 1 OR @demoteToApproved = 1 THEN NULL
           ELSE session_feedbacks.verifiedAt
         END,
         errorMessage = CASE
           WHEN @driftErrorMessage IS NOT NULL THEN @driftErrorMessage
           ELSE session_feedbacks.errorMessage
         END,
         reconciliationAlert = CASE
           WHEN @driftErrorMessage IS NOT NULL THEN @driftErrorMessage
           ELSE session_feedbacks.reconciliationAlert
         END,
         versionMetaJson = CASE WHEN @bumpRowVer = 1 THEN @versionMetaJson ELSE session_feedbacks.versionMetaJson END,
         checkpointDataJson = @checkpointDataJson,
         updatedAt = datetime('now', 'localtime')`
    );
    const upsertFbVerifiedStmt = db.prepare(
      `INSERT INTO session_feedbacks (
         classId, sessionId, studentId, attendanceStatus,
         quickTagsJson, teacherNote, strengths, improvements, actionPlan,
         finalText, contentHash, status, verifiedAt, errorMessage, reconciliationAlert, checkpointDataJson, updatedAt
       ) VALUES (
         @classId, @sessionId, @studentId, @attendanceStatus,
         '[]', '', '', '', '',
         @finalText, @contentHash, 'VERIFIED', COALESCE(@verifiedAt, datetime('now', 'localtime')), NULL, NULL, @checkpointDataJson, datetime('now', 'localtime')
       )
       ON CONFLICT(classId, sessionId, studentId) DO UPDATE SET
         attendanceStatus = excluded.attendanceStatus,
         finalText = CASE
           WHEN @hasUpdatedFinalText = 1 OR TRIM(COALESCE(session_feedbacks.finalText, '')) = ''
             THEN excluded.finalText
           ELSE session_feedbacks.finalText
         END,
         contentHash = excluded.contentHash,
         status = 'VERIFIED',
         verifiedAt = COALESCE(session_feedbacks.verifiedAt, datetime('now', 'localtime')),
         errorMessage = NULL,
         reconciliationAlert = NULL,
         checkpointDataJson = CASE WHEN TRIM(COALESCE(excluded.checkpointDataJson, '')) NOT IN ('', '{}') THEN excluded.checkpointDataJson ELSE session_feedbacks.checkpointDataJson END,
         updatedAt = datetime('now', 'localtime')`
    );
    const upsertFbAttendanceOnlyStmt = db.prepare(
      `INSERT INTO session_feedbacks (
         classId, sessionId, studentId, attendanceStatus,
         quickTagsJson, teacherNote, strengths, improvements, actionPlan,
         finalText, contentHash, status, updatedAt
       ) VALUES (
         @classId, @sessionId, @studentId, @attendanceStatus,
         '[]', '', '', '', '',
         '', '', 'DRAFT', datetime('now', 'localtime')
       )
       ON CONFLICT(classId, sessionId, studentId) DO UPDATE SET
         attendanceStatus = @attendanceStatus,
         updatedAt = datetime('now', 'localtime')`
    );
    const demoteMissingContentAreaStmt = db.prepare(
      `UPDATE session_feedbacks
       SET attendanceStatus = CASE WHEN @attendanceStatus <> 'UNKNOWN' THEN @attendanceStatus ELSE attendanceStatus END,
           status = CASE
             WHEN TRIM(COALESCE(finalText, '')) <> '' AND TRIM(COALESCE(contentHash, '')) <> '' AND contentHash = @expectedHash
               THEN 'APPROVED'
             ELSE 'DRAFT'
           END,
           verifiedAt = NULL,
           errorMessage = @errorMessage,
           updatedAt = datetime('now', 'localtime')
       WHERE classId = @classId AND sessionId = @sessionId AND studentId = @studentId AND status = 'VERIFIED'`
    );
    // [L15 v3.9.40 + P2.4 v3.9.41 — Owner Option 1 + v3.9.42 Dedicated reconciliationAlert]
    // Demote VERIFIED -> DRAFT when LMS confirmed changed or cleared, invalidating stale `contentHash`
    // while keeping local `finalText` 100% untouched and persisting a dedicated `reconciliationAlert`.
    const demoteVerifiedDriftStmt = db.prepare(
      `UPDATE session_feedbacks
       SET attendanceStatus = CASE WHEN @attendanceStatus <> 'UNKNOWN' THEN @attendanceStatus ELSE attendanceStatus END,
           status = 'DRAFT',
           contentHash = '',
           verifiedAt = NULL,
           errorMessage = @errorMessage,
           reconciliationAlert = @errorMessage,
           updatedAt = datetime('now', 'localtime')
       WHERE classId = @classId AND sessionId = @sessionId AND studentId = @studentId AND status = 'VERIFIED'`
    );
    const insertMissingContentAreaDraftStmt = db.prepare(
      `INSERT INTO session_feedbacks (
         classId, sessionId, studentId, attendanceStatus,
         quickTagsJson, teacherNote, strengths, improvements, actionPlan,
         finalText, contentHash, status, verifiedAt, errorMessage, checkpointDataJson, updatedAt
       ) VALUES (
         @classId, @sessionId, @studentId, @attendanceStatus,
         '[]', '', '', '', '',
         @finalText, '', 'DRAFT', NULL, @errorMessage, '{}', datetime('now', 'localtime')
       )`
    );

    const hasOwn = (obj: unknown, key: string): boolean =>
      Boolean(obj && typeof obj === "object" && Object.prototype.hasOwnProperty.call(obj, key));

    // [L15 v3.9.40 + P2.4 v3.9.41] Distinguish confirmed empty LMS comment from incomplete/partial API payloads
    // (including untyped non-empty areas like `{ content: "..." }` and RATE-only payloads without `comment` or `CONTENT`).
    const isConfirmedEmptyLmsComment = (att: any): boolean => {
      if (!att || typeof att !== "object") return false;
      const hasCommentProp = hasOwn(att, "comment");
      const hasAreasProp = hasOwn(att, "commentByAreas");
      const commentIsEmptyString =
        hasCommentProp &&
        typeof att.comment === "string" &&
        stripLmsHtmlToPlainText(att.comment).length === 0;

      if (hasCommentProp && !commentIsEmptyString) {
        return false;
      }

      if (hasAreasProp) {
        if (!Array.isArray(att.commentByAreas)) {
          return false;
        }
        let hasExplicitContentArea = false;
        for (const a of att.commentByAreas) {
          if (!a || typeof a !== "object") return false;
          const areaType = String(a.type || "").trim().toUpperCase();
          // Any area (even untyped!) carrying non-empty text proves the comment is NOT confirmed empty
          if (
            typeof a.content === "string" &&
            stripLmsHtmlToPlainText(a.content).length > 0
          ) {
            return false;
          }
          if (areaType === "CONTENT") {
            hasExplicitContentArea = true;
            if (typeof a.content !== "string") {
              return false;
            }
          } else if (!areaType && hasOwn(a, "content") && typeof a.content !== "string") {
            return false;
          }
        }
        if (hasCommentProp) {
          return commentIsEmptyString;
        }
        return att.commentByAreas.length === 0 || hasExplicitContentArea;
      }

      return commentIsEmptyString;
    };

    const isAttendanceManuallyLocked = (versionMetaJson?: string | null): boolean => {
      if (!versionMetaJson || typeof versionMetaJson !== "string") return false;
      try {
        const parsed = JSON.parse(versionMetaJson);
        const attField = parsed?.fields?.attendanceStatus;
        if (!attField) return false;
        if (typeof attField === "boolean") return attField;
        if (typeof attField === "object") {
          return Boolean(
            attField.cid ||
              Number(attField.ver || 0) > 0 ||
              Number(attField.rev || 0) > 0 ||
              attField.locked === true
          );
        }
        return Boolean(attField);
      } catch {
        return false;
      }
    };

    const clearOrphanedSavingStmt = db.prepare(
      `UPDATE session_feedbacks
       SET status = CASE WHEN TRIM(COALESCE(contentHash, '')) <> '' AND TRIM(COALESCE(finalText, '')) <> '' THEN 'FAILED' ELSE 'DRAFT' END,
           errorMessage = CASE WHEN TRIM(COALESCE(contentHash, '')) <> '' AND TRIM(COALESCE(finalText, '')) <> ''
             THEN 'Phiên lưu trước bị ngắt trước khi lưu xong lên LMS. Vui lòng bấm Thử lại hoặc Duyệt & Đẩy LMS.'
             ELSE NULL END,
           updatedAt = datetime('now', 'localtime')
       WHERE classId = ? AND sessionId = ? AND status = 'SAVING'`
    );

    const reconcileSession14EvalForStudent = (s14Args: {
      studentId: string;
      areas: any[];
      hasExplicitCommentByAreas: boolean;
      attComment: string;
      lmsComment: string;
    }): boolean => {
      if (
        typeof _session14EvalRepo?.getOrInit !== "function" ||
        typeof _computeSession14EvalHash !== "function"
      ) {
        return false;
      }
      const { studentId, areas, hasExplicitCommentByAreas, attComment, lmsComment } = s14Args;
      try {
        const existingEval = _session14EvalRepo.findOne(classId, studentId);
        const evalStatus = String(existingEval?.status || "").trim();
        const existingLearned = String(existingEval?.learnedFromMindx || "").trim();
        const existingSuggestions = String(existingEval?.suggestionsFromMindx || "").trim();
        const existingFuture = String(existingEval?.futureDirection || "").trim();
        const existingAwardRanking = String(existingEval?.awardRanking || "").trim();
        const existingAwardRankGrade =
          existingEval?.awardRankGrade !== null &&
          existingEval?.awardRankGrade !== undefined &&
          Number.isFinite(Number(existingEval.awardRankGrade))
            ? Number(existingEval.awardRankGrade)
            : null;
        const existingDemoTotal = Number(existingEval?.demoTotalScore || 0);
        const hasLocalDemoScore = Number.isFinite(existingDemoTotal) && existingDemoTotal > 0;
        const existingDemoJudgeNote = String(existingEval?.demoJudgeNote || "").trim();

        let existingCompScores: Record<string, number> | null = null;
        let hasLocalCompetencyOverride = false;
        if (existingEval) {
          const compSrcRaw = String(existingEval.competencySourceJson || "").trim();
          if (compSrcRaw && compSrcRaw !== "{}") {
            hasLocalCompetencyOverride = true;
          }
          try {
            const parsedComp = JSON.parse(String(existingEval.competencyJson || "{}"));
            if (parsedComp && typeof parsedComp === "object") {
              const classCompKeys = safeGetCompetencyKeysSync(classId);
              const extracted: Record<string, number> = {};
              let allValid = true;
              for (const k of classCompKeys) {
                const v = Number((parsedComp as Record<string, unknown>)[k]);
                if (!Number.isFinite(v) || v < 1 || v > 5) {
                  allValid = false;
                  break;
                }
                extracted[k] = v;
                if (v !== 4) {
                  hasLocalCompetencyOverride = true;
                }
              }
              if (allValid) {
                existingCompScores = extracted;
              }
            }
          } catch {}
        }

        const hasAnyExistingEvalContent = Boolean(
          existingLearned ||
            existingSuggestions ||
            existingFuture ||
            existingAwardRanking ||
            existingAwardRankGrade !== null ||
            hasLocalDemoScore ||
            existingDemoJudgeNote ||
            hasLocalCompetencyOverride
        );

        // Separate award/ranking `CONTENT` areas from non-award letter `CONTENT` areas
        // and preserve exact positional indices (never filter out empty strings before [0]/[1]/[2]).
        const rawContentAreas = areas.filter(
          (a) =>
            a && typeof a === "object" && String(a.type || "").trim().toUpperCase() === "CONTENT"
        );
        const nonAwardContentAreas = rawContentAreas.filter((a) => !isSession14AwardArea(a));
        const positionalLetterParts = nonAwardContentAreas.map((a) =>
          stripLmsHtmlToPlainText(a?.content)
        );
        const posLearned = positionalLetterParts[0] || "";
        const posSuggestions = positionalLetterParts[1] || "";
        const posFuture = positionalLetterParts[2] || "";
        const hasComplete3PartLegacyContent = Boolean(
          nonAwardContentAreas.length >= 3 && posLearned && posSuggestions && posFuture
        );
        const hasAnyLegacyLetterContent = Boolean(posLearned || posSuggestions || posFuture);

        type S14LetterResolution =
          | {
              kind: "VALID_LETTER";
              source: "STUDENT_LETTER" | "LEGACY_CONTENT_AREAS";
              learned: string;
              suggestions: string;
              future: string;
              isManagerApproved: boolean;
              authoritativeTextNorm: string;
            }
          | {
              kind: "INCONSISTENT_OR_INCOMPLETE";
              source: "STUDENT_LETTER" | "LEGACY_CONTENT_AREAS";
              reason:
                | "DUPLICATE_LETTERS"
                | "MANAGER_APPROVED_MISMATCH"
                | "CONTENT_MACROS_MISMATCH"
                | "INCOMPLETE_MACROS"
                | "INCOMPLETE_LEGACY_AREAS";
              warning: string;
              partialLegacyParts?: { learned: string; suggestions: string; future: string };
            }
          | {
              kind: "CONFIRMED_DELETED";
              warning: string;
            }
          | {
              kind: "UNAVAILABLE_OR_NO_LETTER_SOURCE";
            };

        const matchedLetters = lettersByStudentId.get(studentId) || [];
        const letterState: S14LetterResolution = (() => {
          if (matchedLetters.length > 1) {
            return {
              kind: "INCONSISTENT_OR_INCOMPLETE",
              source: "STUDENT_LETTER",
              reason: "DUPLICATE_LETTERS",
              warning:
                "Phát hiện nhiều bản ghi Thư từ MindX (studentLetters) trùng học viên trên LMS — đã giữ nguyên bản cục bộ để giáo viên kiểm tra (không tự xác minh VERIFIED hay ghi đè).",
            };
          }

          if (matchedLetters.length === 1) {
            const ltr = matchedLetters[0];
            const ltrStatus = String(ltr?.status || "").trim().toUpperCase();
            const isManagerApproved = ltrStatus === "APPROVED";
            const rawMacros: any[] = Array.isArray(ltr?.macros) ? ltr.macros : [];
            const macroMap = new Map<string, string>();
            let hasConflictingDupMacro = false;
            for (const m of rawMacros) {
              if (!m || typeof m !== "object") continue;
              const keyLower = String(m.key || "").trim().toLowerCase();
              if (!keyLower) continue;
              const valPlain = stripLmsHtmlToPlainText(m.value);
              if (
                macroMap.has(keyLower) &&
                normalizeSession14LetterPart(macroMap.get(keyLower)) !==
                  normalizeSession14LetterPart(valPlain)
              ) {
                hasConflictingDupMacro = true;
              }
              macroMap.set(keyLower, valPlain);
            }

            const macroLearned = macroMap.get("@learnedfrommindx") ?? "";
            const macroSuggestions = macroMap.get("@suggestionsfrommindx") ?? "";
            const macroFuture = macroMap.get("@futuredirection") ?? "";
            const hasAll3Macros = Boolean(macroLearned && macroSuggestions && macroFuture);

            const rawContentPlain = stripLmsHtmlToPlainText(ltr?.content);
            const rawApprovedPlain = stripLmsHtmlToPlainText(ltr?.approvedContent);
            const normContent = normalizeSession14LetterPart(rawContentPlain);
            const normApproved = normalizeSession14LetterPart(rawApprovedPlain);
            const hasExplicitEmptyContent =
              hasOwn(ltr, "content") &&
              typeof ltr.content === "string" &&
              rawContentPlain.length === 0;

            if (hasConflictingDupMacro) {
              return {
                kind: "INCONSISTENT_OR_INCOMPLETE",
                source: "STUDENT_LETTER",
                reason: "CONTENT_MACROS_MISMATCH",
                warning:
                  "Thư từ MindX (studentLetters) trên LMS chứa khóa macro trùng lặp mâu thuẫn — giữ nguyên bản cục bộ để giáo viên kiểm tra.",
              };
            }

            if (isManagerApproved) {
              const authoritativeNorm = normApproved || normContent;
              const approvedDiffersFromContent = Boolean(
                normApproved && normContent && normApproved !== normContent
              );
              const macrosContainedInAuthoritative =
                hasAll3Macros &&
                Boolean(authoritativeNorm) &&
                authoritativeNorm.includes(normalizeSession14LetterPart(macroLearned)) &&
                authoritativeNorm.includes(normalizeSession14LetterPart(macroSuggestions)) &&
                authoritativeNorm.includes(normalizeSession14LetterPart(macroFuture));

              if (
                !authoritativeNorm ||
                approvedDiffersFromContent ||
                !macrosContainedInAuthoritative
              ) {
                return {
                  kind: "INCONSISTENT_OR_INCOMPLETE",
                  source: "STUDENT_LETTER",
                  reason: "MANAGER_APPROVED_MISMATCH",
                  warning:
                    "Thư từ MindX đã được quản lý khóa APPROVED trên LMS với nội dung (approvedContent) khác bản nháp/macros cục bộ — giữ nguyên bản giáo viên, không tự xác minh VERIFIED hay ghi đè.",
                };
              }

              return {
                kind: "VALID_LETTER",
                source: "STUDENT_LETTER",
                learned: macroLearned,
                suggestions: macroSuggestions,
                future: macroFuture,
                isManagerApproved: true,
                authoritativeTextNorm: authoritativeNorm,
              };
            }

            if (!hasAll3Macros) {
              return {
                kind: "INCONSISTENT_OR_INCOMPLETE",
                source: "STUDENT_LETTER",
                reason: "INCOMPLETE_MACROS",
                warning:
                  "Thư từ MindX (studentLetters) trên LMS chưa đủ 3 phần (@learnedFromMindx, @suggestionsFromMindx, @futureDirection) — chưa tự xác minh VERIFIED (giữ nguyên bản cục bộ).",
              };
            }

            if (hasExplicitEmptyContent) {
              return {
                kind: "INCONSISTENT_OR_INCOMPLETE",
                source: "STUDENT_LETTER",
                reason: "CONTENT_MACROS_MISMATCH",
                warning:
                  "Nội dung hiển thị (content) của Thư từ MindX trên LMS đang trống dù macros còn dữ liệu — giữ nguyên bản cục bộ, không tự xác minh VERIFIED.",
              };
            }

            if (
              normContent &&
              !(
                normContent.includes(normalizeSession14LetterPart(macroLearned)) &&
                normContent.includes(normalizeSession14LetterPart(macroSuggestions)) &&
                normContent.includes(normalizeSession14LetterPart(macroFuture))
              )
            ) {
              return {
                kind: "INCONSISTENT_OR_INCOMPLETE",
                source: "STUDENT_LETTER",
                reason: "CONTENT_MACROS_MISMATCH",
                warning:
                  "Nội dung hiển thị (content) của Thư từ MindX trên LMS không khớp với 3 phần macros (đã bị chỉnh trực tiếp ngoài macros) — giữ nguyên bản cục bộ, không tự xác minh VERIFIED.",
              };
            }

            return {
              kind: "VALID_LETTER",
              source: "STUDENT_LETTER",
              learned: macroLearned,
              suggestions: macroSuggestions,
              future: macroFuture,
              isManagerApproved: false,
              authoritativeTextNorm: normContent,
            };
          }

          if (effectiveStudentLettersStatus === "COMPLETE") {
            return {
              kind: "CONFIRMED_DELETED",
              warning:
                "Không tìm thấy Thư từ MindX (studentLetters) trên LMS sau khi tải đầy đủ danh sách — đã hạ về DRAFT để giáo viên kiểm tra (giữ nguyên nội dung cục bộ, không tự ghi đè hay đẩy lại).",
            };
          }

          if (
            effectiveStudentLettersStatus === "ERROR" ||
            effectiveStudentLettersStatus === "INCOMPLETE"
          ) {
            return { kind: "UNAVAILABLE_OR_NO_LETTER_SOURCE" };
          }

          if (hasComplete3PartLegacyContent) {
            return {
              kind: "VALID_LETTER",
              source: "LEGACY_CONTENT_AREAS",
              learned: posLearned,
              suggestions: posSuggestions,
              future: posFuture,
              isManagerApproved: false,
              authoritativeTextNorm: "",
            };
          }

          if (hasAnyLegacyLetterContent) {
            return {
              kind: "INCONSISTENT_OR_INCOMPLETE",
              source: "LEGACY_CONTENT_AREAS",
              reason: "INCOMPLETE_LEGACY_AREAS",
              warning:
                "Dữ liệu Thư từ MindX Buổi 14 trên LMS chưa đủ 3 phần hoặc thiếu nguồn studentLetters — chưa tự xác minh VERIFIED.",
              partialLegacyParts: {
                learned: posLearned,
                suggestions: posSuggestions,
                future: posFuture,
              },
            };
          }

          return { kind: "UNAVAILABLE_OR_NO_LETTER_SOURCE" };
        })();

        const demoteS14EvalToDraft = (warningMsg: string) => {
          db.prepare(
            `UPDATE spck_session14_evaluations
             SET status = 'DRAFT',
                 contentHash = '',
                 verifiedAt = NULL,
                 errorMessage = ?,
                 updatedAt = datetime('now', 'localtime')
             WHERE classId = ? AND studentId = ?`
          ).run(warningMsg, classId, studentId);
        };

        const setS14EvalWarningOnly = (warningMsg: string) => {
          db.prepare(
            `UPDATE spck_session14_evaluations
             SET errorMessage = ?,
                 updatedAt = datetime('now', 'localtime')
             WHERE classId = ? AND studentId = ?`
          ).run(warningMsg, classId, studentId);
        };

        if (letterState.kind === "UNAVAILABLE_OR_NO_LETTER_SOURCE") {
          return false;
        }

        if (letterState.kind === "CONFIRMED_DELETED") {
          if (existingEval && evalStatus === "VERIFIED") {
            demoteS14EvalToDraft(letterState.warning);
          }
          return false;
        }

        if (letterState.kind === "INCONSISTENT_OR_INCOMPLETE") {
          if (existingEval && evalStatus === "VERIFIED") {
            demoteS14EvalToDraft(letterState.warning);
          } else if (
            existingEval &&
            evalStatus === "APPROVED" &&
            hasAnyExistingEvalContent &&
            letterState.reason === "MANAGER_APPROVED_MISMATCH"
          ) {
            demoteS14EvalToDraft(letterState.warning);
          } else if (
            existingEval &&
            letterState.source === "STUDENT_LETTER" &&
            (evalStatus === "DRAFT" ||
              evalStatus === "WAITING_APPROVAL" ||
              evalStatus === "FAILED")
          ) {
            setS14EvalWarningOnly(letterState.warning);
          } else if (
            !existingEval &&
            letterState.reason === "INCOMPLETE_LEGACY_AREAS" &&
            letterState.partialLegacyParts
          ) {
            _session14EvalRepo.getOrInit(classId, studentId);
            db.prepare(
              `UPDATE spck_session14_evaluations
               SET learnedFromMindx = ?,
                   suggestionsFromMindx = ?,
                   futureDirection = ?,
                   contentHash = '',
                   status = 'DRAFT',
                   verifiedAt = NULL,
                   errorMessage = ?,
                   updatedAt = datetime('now', 'localtime')
               WHERE classId = ? AND studentId = ?`
            ).run(
              letterState.partialLegacyParts.learned,
              letterState.partialLegacyParts.suggestions,
              letterState.partialLegacyParts.future,
              letterState.warning,
              classId,
              studentId
            );
          }
          return false;
        }

        // `letterState.kind === "VALID_LETTER"`
        const learnedMatchesLms =
          normalizeSession14LetterPart(existingLearned) ===
          normalizeSession14LetterPart(letterState.learned);
        const suggestionsMatchesLms =
          normalizeSession14LetterPart(existingSuggestions) ===
          normalizeSession14LetterPart(letterState.suggestions);
        const futureMatchesLms =
          normalizeSession14LetterPart(existingFuture) ===
          normalizeSession14LetterPart(letterState.future);
        const authoritativeContainsLocalParts =
          !letterState.authoritativeTextNorm ||
          ((!existingLearned ||
            letterState.authoritativeTextNorm.includes(
              normalizeSession14LetterPart(existingLearned)
            )) &&
            (!existingSuggestions ||
              letterState.authoritativeTextNorm.includes(
                normalizeSession14LetterPart(existingSuggestions)
              )) &&
            (!existingFuture ||
              letterState.authoritativeTextNorm.includes(
                normalizeSession14LetterPart(existingFuture)
              )));

        const letterPartsMatchLms =
          learnedMatchesLms &&
          suggestionsMatchesLms &&
          futureMatchesLms &&
          authoritativeContainsLocalParts;

        const isAwardCandidateArea = (a: any): boolean => {
          if (!a || typeof a !== "object") return false;
          const t = String(a.type || "").toUpperCase();
          return t !== "RATE" && t !== "DEMO" && t !== "CHECKPOINT";
        };
        const skipAreaDriftOnOmittedAreas = !hasExplicitCommentByAreas && evalStatus === "VERIFIED";

        const awardMatchesLms =
          skipAreaDriftOnOmittedAreas ||
          (!existingAwardRanking && existingAwardRankGrade === null) ||
          areas.some((a: any) => {
            const eligibleArea =
              isSession14AwardArea(a) ||
              (letterState.source === "STUDENT_LETTER" && isAwardCandidateArea(a));
            if (!eligibleArea) return false;
            const hasRankText =
              !existingAwardRanking ||
              doesSession14AwardAreaTextMatchExpected(a?.content, existingAwardRanking);
            const hasExplicitGrade =
              existingAwardRankGrade === null ||
              (a?.grade !== null &&
                a?.grade !== undefined &&
                typeof a?.grade !== "boolean" &&
                String(a.grade).trim() !== "" &&
                Number.isFinite(Number(a.grade)) &&
                Math.round(Number(a.grade)) === Math.round(existingAwardRankGrade));
            return hasRankText && hasExplicitGrade;
          });

        const demoMatchesLms =
          skipAreaDriftOnOmittedAreas ||
          !hasLocalDemoScore ||
          areas.some((a: any) => {
            if (!a || String(a?.type || "").toUpperCase() !== "DEMO") return false;
            const rawGrade = a.grade;
            const isGradeBlank =
              rawGrade === null ||
              rawGrade === undefined ||
              (typeof rawGrade === "string" && rawGrade.trim() === "");
            let parsedGrade: number | null = null;
            if (!isGradeBlank) {
              if (typeof rawGrade === "boolean") return false;
              const numGrade = Number(rawGrade);
              if (!Number.isFinite(numGrade) || numGrade < 0) return false;
              parsedGrade = numGrade;
            }
            const isGradeConsistentWithFloatScore = (score: number): boolean => {
              if (parsedGrade === null) return true;
              return (
                Math.abs(parsedGrade - score) <= 0.02 ||
                parsedGrade === Math.floor(score + 1e-6) ||
                parsedGrade === Math.round(score)
              );
            };

            // [v3.9.46] Live MindX LMS truncates `DEMO.grade` to integer (e.g. 3.89 -> 3)
            // while storing exact float scores in `demoQuestions[].score` and `content`.
            if (Array.isArray(a.demoQuestions) && a.demoQuestions.length > 0) {
              let validScoreCount = 0;
              let qSum = 0;
              for (const q of a.demoQuestions) {
                if (!q || typeof q !== "object") return false;
                const rawScore = q.score;
                const isScoreBlank =
                  rawScore === null ||
                  rawScore === undefined ||
                  (typeof rawScore === "string" && rawScore.trim() === "");
                if (isScoreBlank) continue;
                if (typeof rawScore === "boolean") return false;
                const num = Number(rawScore);
                if (!Number.isFinite(num) || num < 0) return false;
                qSum += num;
                validScoreCount++;
              }
              if (validScoreCount > 0) {
                const roundedSum = Math.round(qSum * 100) / 100;
                if (!isGradeConsistentWithFloatScore(roundedSum)) return false;
                return Math.abs(roundedSum - existingDemoTotal) <= 0.02;
              }
            }

            if (
              typeof a.content === "string" &&
              a.content.trim() &&
              !/^\s*<(?:ul|ol|li)\b/i.test(a.content)
            ) {
              const plainDemo = stripLmsHtmlToPlainText(a.content).normalize("NFC").trim();
              const contentMatch = plainDemo.match(
                /^(?:điểm\s+demo\s*\n\s*)?(?:điểm\s+)?demo[^:\n]*:\s*(\d+(?:[.,]\d+)?)\s*điểm/i
              );
              if (contentMatch) {
                const parsedContentScore = Number(contentMatch[1].replace(",", "."));
                if (Number.isFinite(parsedContentScore) && parsedContentScore >= 0) {
                  if (!isGradeConsistentWithFloatScore(parsedContentScore)) return false;
                  return Math.abs(parsedContentScore - existingDemoTotal) <= 0.02;
                }
              }
            }

            if (parsedGrade === null) return false;
            return Math.abs(parsedGrade - existingDemoTotal) <= 0.02;
          });

        const normLmsAll = normalizeSyncCompare(lmsComment);
        const demoJudgeNoteMatchesLms =
          skipAreaDriftOnOmittedAreas ||
          !existingDemoJudgeNote ||
          (() => {
            const normJudge = normalizeSyncCompare(existingDemoJudgeNote).toLocaleLowerCase(
              "vi-VN"
            );
            return (
              normLmsAll.toLocaleLowerCase("vi-VN").includes(normJudge) ||
              letterState.authoritativeTextNorm.toLocaleLowerCase("vi-VN").includes(normJudge) ||
              areas.some((a: any) =>
                normalizeSyncCompare(stripLmsHtmlToPlainText(a?.content))
                  .toLocaleLowerCase("vi-VN")
                  .includes(normJudge)
              )
            );
          })();

        const compMatchesLms =
          skipAreaDriftOnOmittedAreas ||
          !hasLocalCompetencyOverride ||
          (() => {
            if (!existingCompScores) return false;
            const extractedS14Cp = safeExtractLmsCheckpoint(areas, attComment, {
              classCode: classId,
            });
            if (!extractedS14Cp?.competencyScores) return false;
            const classCompKeys = safeGetCompetencyKeysSync(classId);
            return classCompKeys.every(
              (k) => extractedS14Cp.competencyScores![k] === existingCompScores![k]
            );
          })();

        const existingEvalMatchesLms =
          hasAnyExistingEvalContent &&
          letterPartsMatchLms &&
          awardMatchesLms &&
          demoMatchesLms &&
          demoJudgeNoteMatchesLms &&
          compMatchesLms;

        if (existingEval && evalStatus === "VERIFIED") {
          if (hasAnyExistingEvalContent && !existingEvalMatchesLms) {
            const driftWarning =
              letterState.isManagerApproved && !letterPartsMatchLms
                ? "Thư từ MindX đã được quản lý khóa APPROVED trên LMS với nội dung khác bản đã xác nhận cục bộ — đã hạ về DRAFT để giáo viên kiểm tra (giữ nguyên nội dung cục bộ, không tự ghi đè hay đẩy lại)."
                : "Nội dung đánh giá / Điểm Demo / [ĐNL] Buổi 14 trên LMS đã thay đổi khác với bản đã xác nhận — đã hạ về DRAFT để giáo viên kiểm tra (giữ nguyên nội dung cục bộ, không tự ghi đè hay đẩy lại).";
            demoteS14EvalToDraft(driftWarning);
            return false;
          }
          const currentEval = existingEval;
          const learned =
            String(currentEval.learnedFromMindx || "").trim() || letterState.learned;
          const suggestions =
            String(currentEval.suggestionsFromMindx || "").trim() || letterState.suggestions;
          const future =
            String(currentEval.futureDirection || "").trim() || letterState.future;
          const evalHash = _computeSession14EvalHash({
            classId,
            studentId,
            competencyJson: currentEval.competencyJson,
            competencyTotalScore: currentEval.competencyTotalScore,
            demoScoresJson: currentEval.demoScoresJson,
            demoTotalScore: currentEval.demoTotalScore,
            learnedFromMindx: learned,
            suggestionsFromMindx: suggestions,
            futureDirection: future,
            awardRanking: currentEval.awardRanking,
            awardRankGrade: currentEval.awardRankGrade,
          });
          const isSameVerifiedContent =
            String(existingEval.learnedFromMindx || "").trim() === learned &&
            String(existingEval.suggestionsFromMindx || "").trim() === suggestions &&
            String(existingEval.futureDirection || "").trim() === future &&
            Boolean(String(existingEval.verifiedAt || "").trim()) &&
            !existingEval.errorMessage;
          if (isSameVerifiedContent) {
            const evalHashMatches = String(existingEval.contentHash || "") === evalHash;
            const evalUpdatedMs = parseSyncDbTimestampMs(existingEval.updatedAt);
            const evalVerifiedMs = parseSyncDbTimestampMs(existingEval.verifiedAt);
            const needsHealUpdatedAt =
              evalUpdatedMs !== null &&
              evalVerifiedMs !== null &&
              evalUpdatedMs > evalVerifiedMs;
            if (!evalHashMatches || needsHealUpdatedAt) {
              db.prepare(
                `UPDATE spck_session14_evaluations
                 SET contentHash = ?,
                     updatedAt = CASE WHEN ? = 1 THEN verifiedAt ELSE updatedAt END
                 WHERE classId = ? AND studentId = ? AND status = 'VERIFIED' AND verifiedAt IS NOT NULL`
              ).run(evalHash, needsHealUpdatedAt ? 1 : 0, classId, studentId);
            }
          } else {
            db.prepare(
              `UPDATE spck_session14_evaluations
               SET learnedFromMindx = ?,
                   suggestionsFromMindx = ?,
                   futureDirection = ?,
                   contentHash = ?,
                   status = 'VERIFIED',
                   verifiedAt = COALESCE(verifiedAt, datetime('now', 'localtime')),
                   errorMessage = NULL,
                   updatedAt = datetime('now', 'localtime')
               WHERE classId = ? AND studentId = ?`
            ).run(learned, suggestions, future, evalHash, classId, studentId);
          }
          return true;
        }

        const canVerifyEval =
          !existingEval ||
          (!hasAnyExistingEvalContent &&
            evalStatus !== "SAVING" &&
            evalStatus !== "APPROVED") ||
          (preferLmsVerified &&
            evalStatus !== "APPROVED" &&
            evalStatus !== "SAVING" &&
            existingEvalMatchesLms);

        if (canVerifyEval) {
          const currentEval = _session14EvalRepo.getOrInit(classId, studentId);
          const learned =
            String(currentEval.learnedFromMindx || "").trim() || letterState.learned;
          const suggestions =
            String(currentEval.suggestionsFromMindx || "").trim() || letterState.suggestions;
          const future =
            String(currentEval.futureDirection || "").trim() || letterState.future;
          const evalHash = _computeSession14EvalHash({
            classId,
            studentId,
            competencyJson: currentEval.competencyJson,
            competencyTotalScore: currentEval.competencyTotalScore,
            demoScoresJson: currentEval.demoScoresJson,
            demoTotalScore: currentEval.demoTotalScore,
            learnedFromMindx: learned,
            suggestionsFromMindx: suggestions,
            futureDirection: future,
            awardRanking: currentEval.awardRanking,
            awardRankGrade: currentEval.awardRankGrade,
          });
          db.prepare(
            `UPDATE spck_session14_evaluations
             SET learnedFromMindx = ?,
                 suggestionsFromMindx = ?,
                 futureDirection = ?,
                 contentHash = ?,
                 status = 'VERIFIED',
                 verifiedAt = COALESCE(verifiedAt, datetime('now', 'localtime')),
                 errorMessage = NULL,
                 updatedAt = datetime('now', 'localtime')
             WHERE classId = ? AND studentId = ?`
          ).run(learned, suggestions, future, evalHash, classId, studentId);
          return true;
        }

        if (
          existingEval &&
          letterState.isManagerApproved &&
          !letterPartsMatchLms &&
          (evalStatus === "DRAFT" ||
            evalStatus === "WAITING_APPROVAL" ||
            evalStatus === "FAILED")
        ) {
          setS14EvalWarningOnly(
            "Thư từ MindX trên LMS đã được quản lý khóa APPROVED với nội dung khác bản nháp cục bộ — giữ nguyên bản giáo viên để đối chiếu (không tự ghi đè hay đẩy lại)."
          );
        }
        return false;
      } catch {
        return false;
      }
    };

    let verifiedSessionsCount = 0;

    for (let idx = 0; idx < slots.length; idx++) {
      const slot = slots[idx];
      if (!slot || typeof slot !== "object") continue;
      const sessionNumber = typeof slot.index === "number" ? slot.index + 1 : idx + 1;
      if (sessionNumber < 1 || sessionNumber > 14) continue;
      const sessionId = `${classId}_SESS_${String(sessionNumber).padStart(2, "0")}`;
      const attendances = Array.isArray(slot.studentAttendance) ? slot.studentAttendance : [];
      const hasS14LettersAction =
        sessionNumber === 14 &&
        (lettersByStudentId.size > 0 || effectiveStudentLettersStatus === "COMPLETE");
      if (attendances.length === 0 && !hasS14LettersAction) continue;

      const attCrmIdCounts = new Map<string, number>();
      const idlessSlugCounts = new Map<string, number>();
      const idlessAttExactNamesBySlug = new Map<string, Set<string>>();
      for (const att of attendances) {
        if (!att || typeof att !== "object") continue;
        const cid = String(att?.student?.id || att?.studentId || "").trim();
        if (cid) {
          attCrmIdCounts.set(cid, (attCrmIdCounts.get(cid) || 0) + 1);
        } else {
          const attName = String(att?.student?.fullName || att?.fullName || "").trim();
          const attSlug =
            attName && typeof toVietnameseUpperSlug === "function"
              ? toVietnameseUpperSlug(attName)
              : "";
          if (attSlug) {
            idlessSlugCounts.set(attSlug, (idlessSlugCounts.get(attSlug) || 0) + 1);
            const exact = normalizeVietnameseExactName(attName);
            if (exact) {
              const set = idlessAttExactNamesBySlug.get(attSlug) || new Set<string>();
              set.add(exact);
              idlessAttExactNamesBySlug.set(attSlug, set);
            }
          }
        }
      }

      const ambiguousAttendanceStudentIdsInSlot = new Set<string>();
      const explicitCrmMatchedStudentIdsInSlot = new Set<string>();
      const explicitCrmSlugsInSlot = new Set<string>();
      const unknownCrmSlugsInSlot = new Set<string>();

      const markAmbiguousByCrmId = (cid: string) => {
        if (!cid) return;
        const direct = byLmsId.get(cid);
        if (direct) {
          ambiguousAttendanceStudentIdsInSlot.add(direct.studentId);
          const directSlug =
            direct.fullName && typeof toVietnameseUpperSlug === "function"
              ? toVietnameseUpperSlug(direct.fullName)
              : "";
          if (directSlug) explicitCrmSlugsInSlot.add(directSlug);
        }
        for (const st of students) {
          const effLmsId = resolveEffectiveBoundLmsId(st);
          if (effLmsId === cid || (!effLmsId && st.studentId === cid)) {
            ambiguousAttendanceStudentIdsInSlot.add(st.studentId);
            const stSlug =
              st.fullName && typeof toVietnameseUpperSlug === "function"
                ? toVietnameseUpperSlug(st.fullName)
                : "";
            if (stSlug) explicitCrmSlugsInSlot.add(stSlug);
          }
        }
      };

      // [v3.9.39 Item 04 & 05 + v3.9.40 L13 & L14] Pre-scan explicit-ID rows and ID-less rows in the slot
      // so attendance matching is strictly order-independent and ambiguous/unmatched rows never infer ABSENT.
      for (const att of attendances) {
        if (!att || typeof att !== "object") continue;
        const cid = String(att?.student?.id || att?.studentId || "").trim();
        const attName = String(att?.student?.fullName || att?.fullName || "").trim();
        const attSlug =
          attName && typeof toVietnameseUpperSlug === "function"
            ? toVietnameseUpperSlug(attName)
            : "";
        if (!cid) continue;
        if (attSlug) {
          explicitCrmSlugsInSlot.add(attSlug);
        }
        if ((attCrmIdCounts.get(cid) || 0) > 1) {
          markAmbiguousByCrmId(cid);
          if (!resolveStudentByUniqueCrmId(cid) && attSlug) {
            unknownCrmSlugsInSlot.add(attSlug);
          }
          continue;
        }
        const matched = resolveStudentByUniqueCrmId(cid);
        if (matched) {
          explicitCrmMatchedStudentIdsInSlot.add(matched.studentId);
          const matchedSlug =
            matched.fullName && typeof toVietnameseUpperSlug === "function"
              ? toVietnameseUpperSlug(matched.fullName)
              : "";
          if (matchedSlug) {
            explicitCrmSlugsInSlot.add(matchedSlug);
          }
        } else if (attSlug) {
          unknownCrmSlugsInSlot.add(attSlug);
        }
      }

      // [L13 v3.9.40] Exclude any student whose name slug matches an unknown/unmatched crmId row
      // (single `unknown-id` or duplicated `duplicate-unknown`) from inferred ABSENT, unless explicitly
      // matched by their own unique crmId in the same slot (strictly order-independent).
      for (const unknownSlug of unknownCrmSlugsInSlot) {
        for (const st of students) {
          const stSlug =
            st.fullName && typeof toVietnameseUpperSlug === "function"
              ? toVietnameseUpperSlug(st.fullName)
              : "";
          if (stSlug === unknownSlug && !explicitCrmMatchedStudentIdsInSlot.has(st.studentId)) {
            ambiguousAttendanceStudentIdsInSlot.add(st.studentId);
          }
        }
      }

      for (const [idlessSlug, count] of idlessSlugCounts.entries()) {
        const isAmbiguousIdlessSlug =
          count > 1 ||
          explicitCrmSlugsInSlot.has(idlessSlug) ||
          (slugCounts.get(idlessSlug) || 0) > 1 ||
          (dbSlugCounts.get(idlessSlug) || 0) > 1;
        const idlessExactNames = idlessAttExactNamesBySlug.get(idlessSlug);
        for (const st of students) {
          const stSlug =
            st.fullName && typeof toVietnameseUpperSlug === "function"
              ? toVietnameseUpperSlug(st.fullName)
              : "";
          if (stSlug !== idlessSlug || explicitCrmMatchedStudentIdsInSlot.has(st.studentId)) {
            continue;
          }
          // [L14 v3.9.40] If an ID-less attendance row shares the diacritic-stripped slug with `st`
          // but fails exact Vietnamese diacritic match (e.g., "Nguyễn Hoa" vs "Nguyễn Hòa"), mark
          // `st` ambiguous so it is NEITHER matched with the wrong comment NOR inferred ABSENT.
          const stExact = normalizeVietnameseExactName(st.fullName);
          const hasExactAccentMismatch =
            Boolean(idlessExactNames && idlessExactNames.size > 0) &&
            (!stExact || !idlessExactNames!.has(stExact));
          if (isAmbiguousIdlessSlug || hasExactAccentMismatch) {
            ambiguousAttendanceStudentIdsInSlot.add(st.studentId);
          }
        }
      }

      let slotHasVerifiedStudent = false;
      let slotHasActiveVerifiedStudent = false;
      const verifiedStudentIdsInSlot = new Set<string>();
      const explicitPresentOrLateStudentIdsInSlot = new Set<string>();
      const visitedS14StudentIds = new Set<string>();

      for (const att of attendances) {
        if (!att || typeof att !== "object") continue;
        const crmId = String(att?.student?.id || att?.studentId || "").trim();
        const crmName = String(att?.student?.fullName || att?.fullName || "").trim();
        const normSlug =
          crmName && typeof toVietnameseUpperSlug === "function"
            ? toVietnameseUpperSlug(crmName)
            : "";

        let matchedStudent: StudentRecord | undefined;
        if (crmId) {
          // [K02 v3.9.38 + Item 04 v3.9.39] When attendance carries an explicit LMS `crmId`, ONLY match
          // via unique bound `lmsStudentId` or exact `studentId` (with no conflicting `lmsStudentId`),
          // refuse ambiguous duplicate `crmId` entries (already excluded from inferred ABSENT), and
          // NEVER fall back to `bySlug` (name matching) when `crmId` is non-empty!
          if ((attCrmIdCounts.get(crmId) || 0) > 1) {
            continue;
          }
          matchedStudent = resolveStudentByUniqueCrmId(crmId);
          if (!matchedStudent) {
            // Skip unknown or conflicting `crmId` cleanly (never infer ABSENT or leak into a same-name classmate)
            continue;
          }
        } else if (
          normSlug &&
          (idlessSlugCounts.get(normSlug) || 0) === 1 &&
          !explicitCrmSlugsInSlot.has(normSlug) &&
          slugCounts.get(normSlug) === 1 &&
          bySlug.has(normSlug)
        ) {
          // [Item 05 v3.9.39 + L14 v3.9.40] Allow name-only fallback ONLY when `crmId` is genuinely empty,
          // no duplicate ID-less rows share this name in the slot, no explicit `crmId` row claims this
          // student/name in the same slot (order-independent), no same-name ambiguity exists in class,
          // AND exact Vietnamese diacritics match (`normalizeVietnameseExactName`).
          const candidate = bySlug.get(normSlug)!;
          const totalClassSameNameCount = dbSlugCounts.get(normSlug) || 0;
          const exactAttName = normalizeVietnameseExactName(crmName);
          const exactCandidateName = normalizeVietnameseExactName(candidate.fullName);
          if (
            totalClassSameNameCount <= 1 &&
            exactAttName.length > 0 &&
            exactAttName === exactCandidateName &&
            !explicitCrmMatchedStudentIdsInSlot.has(candidate.studentId) &&
            !ambiguousAttendanceStudentIdsInSlot.has(candidate.studentId)
          ) {
            matchedStudent = candidate;
          }
        }
        if (!matchedStudent) continue;

        const studentId = matchedStudent.studentId;
        const rawStatus = String(att.status || "").trim().toUpperCase();
        const lmsAttendance: "PRESENT" | "ABSENT" | "LATE" | "UNKNOWN" =
          rawStatus === "ABSENT" || rawStatus === "EXCUSED"
            ? "ABSENT"
            : rawStatus === "LATE" || rawStatus === "LATE_ARRIVED"
            ? "LATE"
            : rawStatus === "ATTENDED" || rawStatus === "PRESENT"
            ? "PRESENT"
            : "UNKNOWN";
        if (lmsAttendance === "PRESENT" || lmsAttendance === "LATE") {
          explicitPresentOrLateStudentIdsInSlot.add(studentId);
        } else if (lmsAttendance === "ABSENT") {
          explicitPresentOrLateStudentIdsInSlot.delete(studentId);
        }

        const hasExplicitCommentByAreas = Array.isArray(att.commentByAreas);
        const areas: any[] = hasExplicitCommentByAreas ? att.commentByAreas : [];
        const contentAreas = areas
          .filter(
            (a) =>
              String(a?.type || "").toUpperCase() === "CONTENT" &&
              stripLmsHtmlToPlainText(a?.content).length > 0
          )
          .map((a) => stripLmsHtmlToPlainText(a.content))
          .filter(Boolean);
        const outerCommentPlain = stripLmsHtmlToPlainText(att.comment);
        const lmsComment = contentAreas.join("\n\n").trim() || outerCommentPlain;

        const existingFb = selectFbStmt.get(classId, sessionId, studentId) as
          | {
              status?: string;
              finalText?: string;
              contentHash?: string;
              attendanceStatus?: string;
              verifiedAt?: string | null;
              versionMetaJson?: string;
              checkpointDataJson?: string;
            }
          | undefined;

        const cpStageInfo = safeResolveCheckpointStage(classId, sessionNumber, {
          syllabusList: syllabusListForSync,
        });
        const lmsMissingInnerContentArea =
          sessionNumber >= 1 &&
          sessionNumber <= 13 &&
          !cpStageInfo.isCheckpoint &&
          hasExplicitCommentByAreas &&
          outerCommentPlain.length > 0 &&
          contentAreas.length === 0 &&
          !safeIsPlaceholderLmsComment(outerCommentPlain);
        let mergedCheckpointDataJson = existingFb?.checkpointDataJson || "{}";
        let cpScoresChangedFromApproved = false;
        let cpUpdatedFinalText = existingFb?.finalText || "";
        let hasUpdatedFinalText = 0;
        let bumpedVersionMetaJson = existingFb?.versionMetaJson || JSON.stringify({ rowVer: 1, fields: {} });
        let localRequiresLmsCompetency = false;
        let lmsHasMatchingCompetency = true;

        if (cpStageInfo.isCheckpoint && cpStageInfo.cpStage) {
          const classCompKeys = safeGetCompetencyKeysSync(classId);
          const extractedCp = safeExtractLmsCheckpoint(areas, att.comment, { classCode: classId });
          const existingCp = safeParseCheckpointData(existingFb?.checkpointDataJson);
          localRequiresLmsCompetency = Boolean(
            cpStageInfo.isCheckpoint && existingCp?.competencyScores && existingCp?.approvedSnapshotHash
          );
          lmsHasMatchingCompetency = Boolean(
            !localRequiresLmsCompetency ||
              (extractedCp.competencyScores &&
                classCompKeys.every(
                  (k) => extractedCp.competencyScores![k] === existingCp!.competencyScores![k]
                ))
          );
          const isProtectedForLegacy1dp = Boolean(
            existingFb &&
              (existingFb.status === "VERIFIED" ||
                existingFb.status === "APPROVED" ||
                Boolean(existingCp?.approvedSnapshotHash))
          );
          const preserveLegacy1dpTheory = Boolean(
            isProtectedForLegacy1dp &&
              existingCp &&
              !existingCp.userEditedTheory &&
              extractedCp.theoryScore !== null &&
              existingCp.theoryScore !== null &&
              Math.abs(extractedCp.theoryScore - existingCp.theoryScore) > 0.011 &&
              safeIsCpScoreEquivLiveSync(extractedCp.theoryScore, existingCp.theoryScore, {
                allowLegacy1dpRounding: true,
              })
          );
          const preserveLegacy1dpPractice = Boolean(
            isProtectedForLegacy1dp &&
              existingCp &&
              !existingCp.userEditedPractice &&
              extractedCp.practiceScore !== null &&
              existingCp.practiceScore !== null &&
              Math.abs(extractedCp.practiceScore - existingCp.practiceScore) > 0.011 &&
              safeIsCpScoreEquivLiveSync(extractedCp.practiceScore, existingCp.practiceScore, {
                allowLegacy1dpRounding: true,
              })
          );

          const keepSubTheoryOverSlotZero =
            !cpStageInfo.isRobotics &&
            extractedCp.theoryScore === 0 &&
            (existingCp?.slotTheoryScore === null || existingCp?.slotTheoryScore === 0) &&
            typeof existingCp?.theoryScore === "number" &&
            existingCp.theoryScore > 0;
          const nextTheory = existingCp?.userEditedTheory
            ? existingCp.theoryScore ?? null
            : preserveLegacy1dpTheory
              ? existingCp!.theoryScore
              : keepSubTheoryOverSlotZero
                ? existingCp!.theoryScore
                : extractedCp.theoryScore !== null
                  ? extractedCp.theoryScore
                  : existingCp?.theoryScore ?? null;

          const keepSubPracticeOverSlotZero =
            !cpStageInfo.isRobotics &&
            extractedCp.practiceScore === 0 &&
            (((existingCp?.slotPracticeScore === null || existingCp?.slotPracticeScore === 0) &&
              typeof existingCp?.practiceScore === "number" &&
              existingCp.practiceScore > 0) ||
              ((existingCp?.slotPracticeScore === null ||
                existingCp?.slotPracticeScore === 0 ||
                existingCp?.slotPracticeScore === undefined) &&
                Boolean(existingCp?.hasUngradedPractice) &&
                existingCp?.practiceScore === null));
          const nextPractice = existingCp?.userEditedPractice
            ? existingCp.practiceScore ?? null
            : preserveLegacy1dpPractice
              ? existingCp!.practiceScore
              : keepSubPracticeOverSlotZero
                ? (existingCp!.practiceScore ?? null)
                : extractedCp.practiceScore !== null
                  ? extractedCp.practiceScore
                  : existingCp?.practiceScore ?? null;
          const nextCompetency =
            existingCp?.competencyScores || extractedCp.competencyScores || null;
          const nextCompAvg =
            existingCp?.competencyScores
              ? existingCp.competencyAverage
              : extractedCp.competencyAverage ?? null;
          const lmsCompetencyMatchesNext =
            !nextCompetency ||
            Boolean(
              extractedCp.competencyScores &&
                classCompKeys.every(
                  (k) => extractedCp.competencyScores![k] === nextCompetency![k]
                )
            );

          const scoresDiffer = (a: number | null | undefined, b: number | null | undefined): boolean => {
            if (a === null || a === undefined) return b !== null && b !== undefined;
            if (b === null || b === undefined) return true;
            return Math.abs(a - b) > 0.011;
          };

          if (
            existingCp &&
            ((!existingCp.userEditedTheory &&
              scoresDiffer(nextTheory, existingCp.theoryScore) &&
              extractedCp.theoryScore !== null) ||
              (!existingCp.userEditedPractice &&
                scoresDiffer(nextPractice, existingCp.practiceScore) &&
                extractedCp.practiceScore !== null))
          ) {
            cpScoresChangedFromApproved = true;
          }

          const nextLmsTheoryQuestionResults = hasExplicitCommentByAreas
            ? (extractedCp.theoryQuestionResults ?? null)
            : (existingCp?.lmsTheoryQuestionResults ?? null);
          const nextTheoryQuestionResults = (() => {
            if (existingCp?.theoryQuestionResults === undefined) return undefined;
            if (existingCp.theoryQuestionResults === null) return null;
            if (cpScoresChangedFromApproved && !existingCp.userEditedTheory) {
              return null;
            }
            return [...existingCp.theoryQuestionResults];
          })();

          if (
            cpScoresChangedFromApproved &&
            cpUpdatedFinalText &&
            /📊\s*\*\*Kết quả Checkpoint/i.test(cpUpdatedFinalText)
          ) {
            const freshHeader = safeFormatCheckpointHeaderSync({
              cpStage: cpStageInfo.cpStage as 1 | 2,
              theoryScore: nextTheory,
              practiceScore: nextPractice,
              competencyAverage: nextCompAvg,
              isLego: Boolean(cpStageInfo.isLego),
            });
            const refreshed = safeUpsertCheckpointHeaderSync(cpUpdatedFinalText, freshHeader);
            if (refreshed && refreshed !== cpUpdatedFinalText) {
              cpUpdatedFinalText = refreshed;
              hasUpdatedFinalText = 1;
            }
          }

          const isOrphanedSaving =
            existingFb?.status === "SAVING" &&
            (typeof isSaveCommentsSessionRunning !== "function" ||
              !isSaveCommentsSessionRunning(classId, sessionId));
          const lmsCommentIsPlaceholder = safeIsPlaceholderLmsComment(lmsComment);
          const normRefreshedPlain = normalizeSyncCompare(cpUpdatedFinalText);
          const normLmsForCp = normalizeSyncCompare(lmsComment);
          const lmsAlreadyMatchesRefreshedCheckpoint = Boolean(
            cpScoresChangedFromApproved &&
              existingFb &&
              (existingFb.status === "VERIFIED" ||
                existingFb.status === "APPROVED" ||
                existingFb.status === "FAILED" ||
                (existingFb.status === "SAVING" && isOrphanedSaving)) &&
              lmsComment.length > 0 &&
              !lmsCommentIsPlaceholder &&
              normRefreshedPlain.length > 0 &&
              normLmsForCp.length > 0 &&
              normRefreshedPlain === normLmsForCp &&
              lmsCompetencyMatchesNext
          );
          const cpNeedsDemotion =
            cpScoresChangedFromApproved && !lmsAlreadyMatchesRefreshedCheckpoint;

          if (cpNeedsDemotion || existingCp === null) {
            try {
              const prevMetaParsed = existingFb?.versionMetaJson
                ? JSON.parse(existingFb.versionMetaJson)
                : { rowVer: 0, fields: {} };
              bumpedVersionMetaJson = JSON.stringify({
                rowVer: (Number(prevMetaParsed?.rowVer) || 0) + 1,
                fields:
                  prevMetaParsed?.fields && typeof prevMetaParsed.fields === "object"
                    ? prevMetaParsed.fields
                    : {},
              });
            } catch {
              bumpedVersionMetaJson = JSON.stringify({ rowVer: 1, fields: {} });
            }
          }

          const preferLmsBlockedByCompetency = Boolean(
            existingCp?.competencyScores && !lmsCompetencyMatchesNext
          );
          const hasLocalCheckpointHeader = /📊\s*(?:\*\*)?Kết quả Checkpoint/i.test(
            cpUpdatedFinalText
          );
          const preferLmsBlockedByStaleHeaderText = Boolean(
            hasLocalCheckpointHeader &&
              normRefreshedPlain.length > 0 &&
              normRefreshedPlain !== normLmsForCp
          );

          const normExistingPlain = normalizeSyncCompare(existingFb?.finalText);
          const normExistingRaw = String(existingFb?.finalText || "")
            .replace(/^\s*\*\*[^*\n]+\*\*\s*\r?\n+(?=\s*[-•*]\s*\*\*Điểm mạnh)/i, "")
            .normalize("NFC")
            .replace(/\s+/g, " ")
            .trim();
          const normLmsPlain = normLmsForCp;
          const hasExistingFinalText = String(existingFb?.finalText || "").trim().length > 0;
          const existingTextMatchesLms =
            hasExistingFinalText &&
            normExistingPlain.length > 0 &&
            normLmsPlain.length > 0 &&
            (normExistingPlain === normLmsPlain || normExistingRaw === normLmsPlain);
          const isExactMatchFailedOrApproved =
            Boolean(existingFb) &&
            (existingFb?.status === "FAILED" || existingFb?.status === "APPROVED" || isOrphanedSaving) &&
            existingTextMatchesLms;

          const verifiedTextDriftedFromLms = Boolean(
            existingFb?.status === "VERIFIED" &&
              hasExistingFinalText &&
              lmsComment.length > 0 &&
              !existingTextMatchesLms &&
              !lmsAlreadyMatchesRefreshedCheckpoint
          );
          const verifiedClearedOnLms = Boolean(
            existingFb?.status === "VERIFIED" &&
              lmsComment.length === 0 &&
              isConfirmedEmptyLmsComment(att) &&
              lmsAttendance !== "ABSENT"
          );
          const verifiedDriftedFromLms = verifiedTextDriftedFromLms || verifiedClearedOnLms;
          const cpDriftErrorMessage = verifiedTextDriftedFromLms
            ? "Nhận xét trên LMS đã thay đổi khác với bản đã xác nhận — đã hạ về DRAFT để giáo viên kiểm tra (giữ nguyên nội dung cục bộ, không tự ghi đè hay đẩy lại)."
            : verifiedClearedOnLms
              ? "Nhận xét trên LMS đang trống (đã bị xóa hoặc chưa lưu) — đã hạ về DRAFT để giáo viên kiểm tra (giữ nguyên nội dung cục bộ, không tự ghi đè hay đẩy lại)."
              : null;

          const canMarkVerified =
            (!localRequiresLmsCompetency || lmsHasMatchingCompetency) &&
            !cpNeedsDemotion &&
            !verifiedDriftedFromLms &&
            (!existingFb ||
              (existingFb.status === "VERIFIED" &&
                (!hasExistingFinalText || existingTextMatchesLms)) ||
              lmsAlreadyMatchesRefreshedCheckpoint ||
              (!hasExistingFinalText &&
                existingFb.status !== "APPROVED" &&
                (existingFb.status !== "SAVING" || isOrphanedSaving) &&
                !preferLmsBlockedByCompetency) ||
              isExactMatchFailedOrApproved ||
              (preferLmsVerified &&
                existingFb.status !== "APPROVED" &&
                (existingFb.status !== "SAVING" || isOrphanedSaving) &&
                existingTextMatchesLms &&
                !preferLmsBlockedByCompetency &&
                !preferLmsBlockedByStaleHeaderText));

          const willWriteVerified =
            lmsComment.length > 0 && !lmsCommentIsPlaceholder && canMarkVerified;

          const refreshedCoreHash =
            safeExtractCpCoreHash && nextCompetency
              ? safeExtractCpCoreHash(
                  JSON.stringify({
                    cpStage: cpStageInfo.cpStage,
                    ...(cpStageInfo.isLego ? { isLego: true } : {}),
                    theoryScore: nextTheory,
                    practiceScore: nextPractice,
                    competencyScores: nextCompetency,
                    ...(Array.isArray(nextTheoryQuestionResults)
                      ? { theoryQuestionResults: nextTheoryQuestionResults }
                      : {}),
                  }),
                  classId
                )
              : "";
          const existingApprovedSnapValid = Boolean(
            existingCp?.approvedSnapshotHash &&
              (!safeVerifyCpSnapshotHash ||
                safeVerifyCpSnapshotHash(
                  existingFb?.checkpointDataJson,
                  existingCp.approvedSnapshotHash,
                  classId
                ))
          );
          const nextApprovedSnapshotHash =
            cpNeedsDemotion || verifiedDriftedFromLms
              ? null
              : willWriteVerified &&
                  nextCompetency &&
                  extractedCp.competencyScores &&
                  lmsCompetencyMatchesNext
                ? refreshedCoreHash || (existingApprovedSnapValid ? existingCp?.approvedSnapshotHash : null) || null
                : existingApprovedSnapValid
                  ? existingCp?.approvedSnapshotHash ?? null
                  : null;

          const lmsConfirmedSources =
            safeBuildUniformCompSourceByKey && nextCompetency
              ? safeBuildUniformCompSourceByKey(classCompKeys, "LMS_CONFIRMED")
              : undefined;
          const syncedAdoptsLmsComp = Boolean(
            nextCompetency &&
              extractedCp.competencyScores &&
              lmsCompetencyMatchesNext &&
              (willWriteVerified || !existingCp?.competencyScores)
          );
          const nextCompSourceByKey = syncedAdoptsLmsComp
            ? lmsConfirmedSources
            : existingCp?.competencySourceByKey;
          const nextCompSource = syncedAdoptsLmsComp
            ? "LMS_CONFIRMED"
            : existingCp?.competencySource;

          if (
            nextTheory !== null ||
            nextPractice !== null ||
            extractedCp.hasAnyRate ||
            extractedCp.competencyScores !== null ||
            existingCp !== null
          ) {
            const nextUserEditedTheory =
              Boolean(existingCp?.userEditedTheory) &&
              !(
                willWriteVerified &&
                hasExplicitCommentByAreas &&
                extractedCp.theoryScore !== null &&
                nextTheory !== null &&
                !scoresDiffer(extractedCp.theoryScore, nextTheory)
              );
            const nextUserEditedPractice =
              Boolean(existingCp?.userEditedPractice) &&
              !(
                willWriteVerified &&
                hasExplicitCommentByAreas &&
                extractedCp.practiceScore !== null &&
                nextPractice !== null &&
                !scoresDiffer(extractedCp.practiceScore, nextPractice)
              );
            mergedCheckpointDataJson = JSON.stringify({
              cpStage: cpStageInfo.cpStage,
              isRobotics: cpStageInfo.isRobotics,
              ...(cpStageInfo.isLego ? { isLego: true } : {}),
              theoryScore: nextTheory,
              practiceScore: nextPractice,
              slotTheoryScore: hasExplicitCommentByAreas
                ? preserveLegacy1dpTheory
                  ? existingCp!.theoryScore
                  : extractedCp.theoryScore
                : existingCp?.slotTheoryScore ?? null,
              slotPracticeScore: hasExplicitCommentByAreas
                ? preserveLegacy1dpPractice
                  ? existingCp!.practiceScore
                  : extractedCp.practiceScore
                : existingCp?.slotPracticeScore ?? null,
              userEditedTheory: nextUserEditedTheory,
              userEditedPractice: nextUserEditedPractice,
              ...(nextTheoryQuestionResults !== undefined
                ? { theoryQuestionResults: nextTheoryQuestionResults }
                : {}),
              ...(nextLmsTheoryQuestionResults !== null ||
              existingCp?.lmsTheoryQuestionResults !== undefined
                ? { lmsTheoryQuestionResults: nextLmsTheoryQuestionResults }
                : {}),
              hasUngradedPractice:
                Boolean(existingCp?.hasUngradedPractice) &&
                nextPractice === null &&
                !nextUserEditedPractice,
              competencyScores: nextCompetency,
              competencyAverage: nextCompAvg,
              lmsCompetencyScores:
                extractedCp.competencyScores ||
                (localRequiresLmsCompetency && hasExplicitCommentByAreas
                  ? null
                  : existingCp?.lmsCompetencyScores || null),
              ...(nextCompSourceByKey ? { competencySourceByKey: nextCompSourceByKey } : {}),
              ...(nextCompSource ? { competencySource: nextCompSource } : {}),
              processSummary: existingCp?.processSummary || null,
              source: existingCp?.source || (extractedCp.competencyScores ? "LMS_SYNC" : "AUTO_PROCESS"),
              userEditedCompetency: existingCp?.userEditedCompetency || false,
              lmsSyncedAt: new Date().toISOString(),
              computedAt: existingCp?.computedAt || null,
              approvedSnapshotHash: nextApprovedSnapshotHash,
            });
          }

          const shouldDemoteVerifiedToApproved =
            hasExplicitCommentByAreas &&
            localRequiresLmsCompetency &&
            !lmsHasMatchingCompetency &&
            !cpNeedsDemotion &&
            !verifiedDriftedFromLms &&
            !(lmsAttendance === "ABSENT" && lmsComment.length === 0) &&
            existingFb?.status === "VERIFIED";

          if (willWriteVerified) {
            const effectiveText =
              (hasUpdatedFinalText === 1 && cpUpdatedFinalText.trim()) ||
              String(existingFb?.finalText || "").trim() ||
              lmsComment;
            upsertFbVerifiedStmt.run({
              classId,
              sessionId,
              studentId,
              attendanceStatus:
                lmsAttendance !== "UNKNOWN"
                  ? lmsAttendance
                  : existingFb?.attendanceStatus || "PRESENT",
              finalText: effectiveText,
              contentHash: computeHashSafe(effectiveText),
              verifiedAt: existingFb?.verifiedAt || null,
              checkpointDataJson: mergedCheckpointDataJson,
              hasUpdatedFinalText,
            });
            slotHasVerifiedStudent = true;
            if (matchedStudent.isActive !== 0) {
              slotHasActiveVerifiedStudent = true;
            }
            verifiedStudentIdsInSlot.add(studentId);
          } else if (mergedCheckpointDataJson !== "{}") {
            // [P2.4 v3.9.41] When a VERIFIED Checkpoint row drifts in text (or confirmed empty),
            // preserve `existingFb.finalText` 100% untouched (do NOT rewrite the score header while demoting
            // for L15 drift) and invalidate stale approval hash (`contentHash = ''`, `approvedSnapshotHash = null`).
            // Also reflect LMS attendance (including ABSENT) when LMS carries a non-empty differing comment
            // and attendance is not manually locked, while preserving F04 (ABSENT + empty comment).
            const preserveLocalFinalTextOnDrift = verifiedDriftedFromLms;
            const hasProtectedLocalAttendance = Boolean(
              existingFb &&
                (isAttendanceManuallyLocked(existingFb.versionMetaJson) ||
                  (!verifiedTextDriftedFromLms &&
                    (existingFb.status === "APPROVED" ||
                      existingFb.status === "VERIFIED" ||
                      (existingFb.status === "SAVING" && !isOrphanedSaving))))
            );
            const draftAttendanceStatus = hasProtectedLocalAttendance
              ? existingFb?.attendanceStatus || "UNKNOWN"
              : lmsAttendance !== "UNKNOWN"
                ? lmsAttendance
                : existingFb?.attendanceStatus || "UNKNOWN";
            upsertFbCheckpointDraftStmt.run({
              classId,
              sessionId,
              studentId,
              attendanceStatus: draftAttendanceStatus,
              finalText: preserveLocalFinalTextOnDrift
                ? String(existingFb?.finalText || "")
                : cpUpdatedFinalText,
              hasUpdatedFinalText: preserveLocalFinalTextOnDrift ? 0 : hasUpdatedFinalText,
              versionMetaJson: bumpedVersionMetaJson,
              bumpRowVer: cpNeedsDemotion ? 1 : 0,
              checkpointDataJson: mergedCheckpointDataJson,
              demoteApproved: cpNeedsDemotion || verifiedDriftedFromLms ? 1 : 0,
              demoteToApproved: shouldDemoteVerifiedToApproved ? 1 : 0,
              driftErrorMessage: cpDriftErrorMessage,
            });
          } else if (verifiedDriftedFromLms) {
            const effectiveAttendance = isAttendanceManuallyLocked(existingFb?.versionMetaJson)
              ? "UNKNOWN"
              : lmsAttendance;
            demoteVerifiedDriftStmt.run({
              classId,
              sessionId,
              studentId,
              attendanceStatus: effectiveAttendance,
              errorMessage: cpDriftErrorMessage,
            });
          } else if (lmsAttendance !== "UNKNOWN" && lmsComment.length === 0) {
            if (
              !existingFb ||
              (existingFb.status !== "APPROVED" &&
                (existingFb.status !== "SAVING" || isOrphanedSaving) &&
                existingFb.status !== "VERIFIED" &&
                !isAttendanceManuallyLocked(existingFb.versionMetaJson))
            ) {
              upsertFbAttendanceOnlyStmt.run({
                classId,
                sessionId,
                studentId,
                attendanceStatus: lmsAttendance,
              });
            }
          }
        } else {
          const isOrphanedSaving =
            existingFb?.status === "SAVING" &&
            (typeof isSaveCommentsSessionRunning !== "function" ||
              !isSaveCommentsSessionRunning(classId, sessionId));

          if (lmsMissingInnerContentArea) {
            if (existingFb?.status === "VERIFIED") {
              // [P2.4b v3.9.41] Compare `outerCommentPlain` against `existingFb.finalText` FIRST:
              // if the outer LMS comment DIFFERS from the verified local text, demote to DRAFT
              // (invalidating stale `contentHash` and preserving local text untouched — NEVER `APPROVED`!).
              const normExistingPlain = normalizeSyncCompare(existingFb.finalText);
              const normExistingRaw = String(existingFb.finalText || "")
                .replace(/^\s*\*\*[^*\n]+\*\*\s*\r?\n+(?=\s*[-•*]\s*\*\*Điểm mạnh)/i, "")
                .normalize("NFC")
                .replace(/\s+/g, " ")
                .trim();
              const normOuterPlain = normalizeSyncCompare(outerCommentPlain);
              const hasExistingFinalText = String(existingFb.finalText || "").trim().length > 0;
              const outerMatchesExisting =
                hasExistingFinalText &&
                normExistingPlain.length > 0 &&
                normOuterPlain.length > 0 &&
                (normExistingPlain === normOuterPlain || normExistingRaw === normOuterPlain);
              const effectiveAttendance = isAttendanceManuallyLocked(existingFb.versionMetaJson)
                ? "UNKNOWN"
                : lmsAttendance;
              if (hasExistingFinalText && !outerMatchesExisting) {
                demoteVerifiedDriftStmt.run({
                  classId,
                  sessionId,
                  studentId,
                  attendanceStatus: effectiveAttendance,
                  errorMessage:
                    "Nhận xét ngoài trên LMS đã thay đổi khác với bản đã xác nhận (và ô 'Đánh giá chung' bên trong đang trống) — đã hạ về DRAFT để giáo viên kiểm tra (giữ nguyên nội dung cục bộ, không tự ghi đè hay đẩy lại).",
                });
              } else {
                demoteMissingContentAreaStmt.run({
                  classId,
                  sessionId,
                  studentId,
                  attendanceStatus: effectiveAttendance,
                  expectedHash: computeHashSafe(String(existingFb.finalText || "")),
                  errorMessage:
                    "LMS mới có nhận xét ở chế độ xem ngoài nhưng ô 'Đánh giá chung' bên trong đang trống. Vui lòng bấm Lưu lại lên LMS để đồng bộ đủ.",
                });
              }
            } else if (!existingFb) {
              insertMissingContentAreaDraftStmt.run({
                classId,
                sessionId,
                studentId,
                attendanceStatus: lmsAttendance !== "UNKNOWN" ? lmsAttendance : "PRESENT",
                finalText: outerCommentPlain,
                errorMessage:
                  "LMS mới có nhận xét ở chế độ xem ngoài nhưng ô 'Đánh giá chung' bên trong đang trống. Vui lòng kiểm tra, duyệt và bấm Lưu lại lên LMS.",
              });
            }
          } else if (lmsComment.length > 0) {
            const normExistingPlain = normalizeSyncCompare(existingFb?.finalText);
            const normExistingRaw = String(existingFb?.finalText || "")
              .replace(/^\s*\*\*[^*\n]+\*\*\s*\r?\n+(?=\s*[-•*]\s*\*\*Điểm mạnh)/i, "")
              .normalize("NFC")
              .replace(/\s+/g, " ")
              .trim();
            const normLmsPlain = normalizeSyncCompare(lmsComment);
            const hasExistingFinalText = String(existingFb?.finalText || "").trim().length > 0;
            const existingTextMatchesLms =
              hasExistingFinalText &&
              normExistingPlain.length > 0 &&
              normLmsPlain.length > 0 &&
              (normExistingPlain === normLmsPlain || normExistingRaw === normLmsPlain);
            const isExactMatchFailedOrApproved =
              Boolean(existingFb) &&
              (existingFb?.status === "FAILED" || existingFb?.status === "APPROVED" || isOrphanedSaving) &&
              existingTextMatchesLms;
            const verifiedTextDriftedFromLms = Boolean(
              existingFb?.status === "VERIFIED" && hasExistingFinalText && !existingTextMatchesLms
            );

            if (verifiedTextDriftedFromLms) {
              // [L15 v3.9.40 + P2.4d v3.9.41 — Owner Option 1] LMS has a non-empty differing comment vs
              // locally VERIFIED text: demote VERIFIED -> DRAFT, invalidate stale `contentHash`,
              // preserve local `finalText` 100% untouched, and reflect LMS attendance (including ABSENT)
              // unless manually locked.
              const effectiveAttendance = isAttendanceManuallyLocked(existingFb!.versionMetaJson)
                ? "UNKNOWN"
                : lmsAttendance;
              demoteVerifiedDriftStmt.run({
                classId,
                sessionId,
                studentId,
                attendanceStatus: effectiveAttendance,
                errorMessage:
                  "Nhận xét trên LMS đã thay đổi khác với bản đã xác nhận — đã hạ về DRAFT để giáo viên kiểm tra (giữ nguyên nội dung cục bộ, không tự ghi đè hay đẩy lại).",
              });
            } else {
              // [Item 06 v3.9.39] NEVER mark an unuploaded local DRAFT/WAITING_APPROVAL/FAILED row as
              // VERIFIED when its non-empty finalText differs from LMS comment; preserve the teacher's
              // unsaved draft text and non-VERIFIED status so Dashboard does not falsely report done.
              const canMarkVerified =
                !existingFb ||
                (existingFb.status === "VERIFIED" &&
                  (!hasExistingFinalText || existingTextMatchesLms)) ||
                (!hasExistingFinalText &&
                  existingFb.status !== "APPROVED" &&
                  (existingFb.status !== "SAVING" || isOrphanedSaving)) ||
                isExactMatchFailedOrApproved ||
                (preferLmsVerified &&
                  existingFb.status !== "APPROVED" &&
                  (existingFb.status !== "SAVING" || isOrphanedSaving) &&
                  existingTextMatchesLms);

              if (canMarkVerified) {
                const effectiveText = String(existingFb?.finalText || "").trim() || lmsComment;
                upsertFbVerifiedStmt.run({
                  classId,
                  sessionId,
                  studentId,
                  attendanceStatus:
                    lmsAttendance !== "UNKNOWN"
                      ? lmsAttendance
                      : existingFb?.attendanceStatus || "PRESENT",
                  finalText: effectiveText,
                  contentHash: computeHashSafe(effectiveText),
                  verifiedAt: existingFb?.verifiedAt || null,
                  checkpointDataJson: mergedCheckpointDataJson,
                  hasUpdatedFinalText: 0,
                });
                slotHasVerifiedStudent = true;
                if (matchedStudent.isActive !== 0) {
                  slotHasActiveVerifiedStudent = true;
                }
                verifiedStudentIdsInSlot.add(studentId);
              }
            }
          } else if (lmsComment.length === 0) {
            if (
              existingFb?.status === "VERIFIED" &&
              isConfirmedEmptyLmsComment(att) &&
              lmsAttendance !== "ABSENT"
            ) {
              // [L15 v3.9.40 — Owner Option 1] LMS confirmed empty comment for a locally VERIFIED student:
              // demote VERIFIED -> DRAFT while preserving local finalText 100% unchanged (never overwrite or auto-push).
              const effectiveAttendance = isAttendanceManuallyLocked(existingFb.versionMetaJson)
                ? "UNKNOWN"
                : lmsAttendance;
              demoteVerifiedDriftStmt.run({
                classId,
                sessionId,
                studentId,
                attendanceStatus: effectiveAttendance,
                errorMessage:
                  "Nhận xét trên LMS đang trống (đã bị xóa hoặc chưa lưu) — đã hạ về DRAFT để giáo viên kiểm tra (giữ nguyên nội dung cục bộ, không tự ghi đè hay đẩy lại).",
              });
            } else if (lmsAttendance !== "UNKNOWN") {
              if (
                !existingFb ||
                (existingFb.status !== "APPROVED" &&
                  (existingFb.status !== "SAVING" || isOrphanedSaving) &&
                  existingFb.status !== "VERIFIED" &&
                  !isAttendanceManuallyLocked(existingFb.versionMetaJson))
              ) {
                upsertFbAttendanceOnlyStmt.run({
                  classId,
                  sessionId,
                  studentId,
                  attendanceStatus: lmsAttendance,
                });
              }
            }
          }
        }

        // [P1.1 L08 + Req #2 v3.9.41] Session 14 evaluation & real `studentLetters` sync
        if (sessionNumber === 14) {
          visitedS14StudentIds.add(studentId);
          const isVerifiedS14 = reconcileSession14EvalForStudent({
            studentId,
            areas,
            hasExplicitCommentByAreas,
            attComment: String(att.comment || ""),
            lmsComment,
          });
          if (isVerifiedS14) {
            slotHasVerifiedStudent = true;
            if (matchedStudent.isActive !== 0) {
              slotHasActiveVerifiedStudent = true;
            }
            verifiedStudentIdsInSlot.add(studentId);
          }
        }
      }

      // [P1.1 v3.9.41] Reconcile any Session 14 student NOT present in `slot.studentAttendance`
      // when `studentLettersStatus === "COMPLETE"` (detecting deleted letters for VERIFIED rows)
      // or when `lettersByStudentId` holds a letter for that student.
      if (
        sessionNumber === 14 &&
        (lettersByStudentId.size > 0 || effectiveStudentLettersStatus === "COMPLETE")
      ) {
        for (const st of students) {
          if (visitedS14StudentIds.has(st.studentId)) continue;
          const matchedLetters = lettersByStudentId.get(st.studentId) || [];
          if (matchedLetters.length === 0 && effectiveStudentLettersStatus !== "COMPLETE") {
            continue;
          }
          const isVerifiedS14 = reconcileSession14EvalForStudent({
            studentId: st.studentId,
            areas: [],
            hasExplicitCommentByAreas: false,
            attComment: "",
            lmsComment: "",
          });
          if (isVerifiedS14) {
            slotHasVerifiedStudent = true;
            if (st.isActive !== 0) {
              slotHasActiveVerifiedStudent = true;
            }
            verifiedStudentIdsInSlot.add(st.studentId);
          }
        }
      }

      if (
        typeof isSaveCommentsSessionRunning !== "function" ||
        !isSaveCommentsSessionRunning(classId, sessionId)
      ) {
        clearOrphanedSavingStmt.run(classId, sessionId);
      }

      if (slotHasVerifiedStudent) {
        if (preferLmsVerified && slotHasActiveVerifiedStudent && attendances.length > 0) {
          for (const st of students) {
            if (
              !st.isActive ||
              verifiedStudentIdsInSlot.has(st.studentId) ||
              explicitPresentOrLateStudentIdsInSlot.has(st.studentId) ||
              ambiguousAttendanceStudentIdsInSlot.has(st.studentId)
            ) {
              continue;
            }
            const existingFb = selectFbStmt.get(classId, sessionId, st.studentId) as
              | {
                  status?: string;
                  finalText?: string;
                  versionMetaJson?: string;
                }
              | undefined;
            if (
              (!existingFb ||
                (existingFb.status === "DRAFT" &&
                  !String(existingFb.finalText || "").trim())) &&
              !isAttendanceManuallyLocked(existingFb?.versionMetaJson)
            ) {
              upsertFbAttendanceOnlyStmt.run({
                classId,
                sessionId,
                studentId: st.studentId,
                attendanceStatus: "ABSENT",
              });
            }
          }
        }
        verifiedSessionsCount++;
      }
    }

    return verifiedSessionsCount;
  }

  /**
   * Scrapes session list and dates from the Comments tab slot carousel (#class-comments-slot-carousel-0..13)
   * and enriches topics with courses_syllabus.json.
   */
  private static async scrapeSessions(
    page: Page,
    classId: string,
    classCode: string
  ): Promise<{ sessions: ClassSessionRecord[]; latestActiveSessionId: string }> {
    const sessions: ClassSessionRecord[] = [];
    const drawer = page.locator('div[aria-labelledby="class-detail"], .MuiDrawer-paperAnchorRight').first();
    const isDrawerOpen = await drawer.isVisible().catch(() => false);
    const context = isDrawerOpen ? drawer : page;

    // Match course syllabus by strict course token & LEGO guard
    const syllabusList = typeof getCoursesSyllabus === "function" ? getCoursesSyllabus() : [];
    const matchedCourse = matchCourseSyllabusStrictSync(classCode, syllabusList);

    const slotItems = context.locator('[id^="class-comments-slot-carousel-"]');
    let slotCount = await slotItems.count().catch(() => 0);

    if (slotCount === 0) {
      for (let waitAttempt = 0; waitAttempt < 40; waitAttempt++) {
        await page.waitForTimeout(500);
        slotCount = await slotItems.count().catch(() => 0);
        if (slotCount > 0) break;
        if (waitAttempt === 10 || waitAttempt === 24) {
          const commentsTab = context.locator(SELECTORS.tabs.comments).first();
          if (await commentsTab.isVisible().catch(() => false)) {
            await commentsTab
              .evaluate((el: HTMLElement) => {
                el.scrollIntoView({ inline: "center", block: "nearest" });
                el.click();
              })
              .catch(() => {});
          }
        }
      }
    }

    if (slotCount === 0 && typeof (page as any).screenshot === "function") {
      await page.screenshot({ path: "data/debug_comments_tab.png" }).catch(() => {});
    }

    let latestActiveSessionId = `${classId}_SESS_01`;
    let latestActiveSlotIndex = 0;

    const parseSlotDate = (text: string): string => {
      const dateMatch = text.match(/(\d{1,2})\/(\d{1,2})\/(\d{2,4})/);
      if (!dateMatch) return "";
      const day = dateMatch[1].padStart(2, "0");
      const month = dateMatch[2].padStart(2, "0");
      const year = dateMatch[3].length === 2 ? `20${dateMatch[3]}` : dateMatch[3];
      return `${day}/${month}/${year}`;
    };

    if (slotCount > 0) {
      for (let i = 0; i < slotCount; i++) {
        const slot = slotItems.nth(i);
        const idAttr = (await slot.getAttribute("id").catch(() => "")) || "";
        const idxMatch = idAttr.match(/(\d+)$/);
        const sessionNumber = idxMatch ? parseInt(idxMatch[1], 10) + 1 : i + 1;
        const sessionId = `${classId}_SESS_${String(sessionNumber).padStart(2, "0")}`;

        const classAttr = (await slot.getAttribute("class").catch(() => "")) || "";
        const isDisabled = classAttr.includes("disabled");

        const text = await slot.innerText().catch(() => "");
        const sessionDate = parseSlotDate(text);

        if (!isDisabled) {
          latestActiveSessionId = sessionId;
          latestActiveSlotIndex = i;
        }

        const syllabusSession = matchedCourse?.sessions.find((s) => s.sessionNumber === sessionNumber);
        const isPendingSyllabus = Boolean(
          matchedCourse && isSyllabusSessionPendingSync(matchedCourse, syllabusSession)
        );
        const verifiedSyllabusTopic = !isPendingSyllabus
          ? String(syllabusSession?.topic || "").trim()
          : "";
        const topic =
          verifiedSyllabusTopic || `Buổi ${sessionNumber}: Bài học theo giáo trình ${classCode}`;

        sessions.push({
          classId,
          className: classCode,
          sessionId,
          sessionNumber,
          topic,
          date: sessionDate,
          topicSource: verifiedSyllabusTopic ? "SYLLABUS" : "",
        });
      }

      // MindX LMS only renders the full date text inside the currently .active slot in the carousel.
      // Only click the latest non-disabled slot if it is NOT already .active (clicking an .active slot toggles it off to .inactive!).
      if (latestActiveSlotIndex >= 0 && latestActiveSlotIndex < sessions.length) {
        const latestSlot = slotItems.nth(latestActiveSlotIndex);
        await latestSlot.scrollIntoViewIfNeeded().catch(() => {});
        const isAlreadyActive = await latestSlot
          .evaluate((el) => el.classList.contains("active"))
          .catch(() => false);
        if (!isAlreadyActive) {
          const infoContainer = latestSlot.locator(".info-container").first();
          if (await infoContainer.isVisible().catch(() => false)) {
            await infoContainer.click({ force: true }).catch(() => {});
          } else {
            await latestSlot.click({ force: true }).catch(() => {});
          }
          await page.waitForTimeout(800);
        }

        const activeText = await latestSlot.innerText().catch(() => "");
        const activeDate = parseSlotDate(activeText);
        if (activeDate) {
          sessions[latestActiveSlotIndex].date = activeDate;
        }
      }

      return { sessions, latestActiveSessionId };
    }

    // Do not invent fake 14 sessions when LMS slots failed to load
    return { sessions: [], latestActiveSessionId: "" };
  }

  /**
   * Scrapes students list from Students tab with pagination support.
   */
  private static async scrapeStudents(page: Page, classId: string): Promise<StudentRecord[]> {
    const normalizedClassId = String(classId || "").trim().toUpperCase();
    const existingStudents =
      typeof studentRepo?.findByClass === "function"
        ? studentRepo.findByClass(normalizedClassId, false) || []
        : [];
    const existingIndex = buildExistingStudentIdentityIndex(existingStudents);
    const studentsMap = new Map<string, StudentRecord>();
    const seenDomLmsIds = new Map<string, string>();
    const interceptor = createNetworkInterceptor(page);

    const drawer = page.locator('div[aria-labelledby="class-detail"], .MuiDrawer-paperAnchorRight').first();
    const isDrawerOpen = await drawer.isVisible().catch(() => false);
    const context = isDrawerOpen ? drawer : page;

    // Try setting page size to 100 if size changer exists
    const sizeChanger = context.locator(SELECTORS.students.pageSizeSelect).first();
    if (await sizeChanger.isVisible().catch(() => false)) {
      await sizeChanger.click().catch(() => {});
      const option100 = page.locator(".ant-select-item-option:has-text('100'), .MuiMenuItem-root:has-text('100'), option[value='100']").first();
      if (await option100.isVisible().catch(() => false)) {
        await option100.click().catch(() => {});
        await page.waitForTimeout(1000);
      }
    }

    let hasNextPage = true;
    let pageNum = 1;
    let globalRowIndex = 0;
    const maxPages = 50;

    while (hasNextPage && pageNum <= maxPages) {
      await interceptor.dismissForbiddenToast();
      const rows = context.locator("table tbody tr");
      let count = await rows.count().catch(() => 0);

      if (count === 0 && pageNum === 1) {
        for (let waitAttempt = 0; waitAttempt < 30; waitAttempt++) {
          await page.waitForTimeout(500);
          count = await rows.count().catch(() => 0);
          if (count > 0) break;
        }
      }

      for (let i = 0; i < count; i++) {
        const row = rows.nth(i);
        const text = await row.innerText().catch(() => "");
        const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);

        if (lines.length === 0) continue;

        globalRowIndex++;

        // Extract student name (typically the prominent column)
        const fullName = lines[0] || `Học viên ${globalRowIndex}`;

        // Extract explicit student ID from data attributes, links, or secondary code line
        let explicitDomId =
          (await row.getAttribute("data-student-id").catch(() => null)) ||
          (await row.getAttribute("data-id").catch(() => null));
        let explicitDomIdIsLms = Boolean(explicitDomId && String(explicitDomId).trim());

        if (!explicitDomId) {
          // Check link href (e.g. /students/12345) without hanging 30s if absent
          const link = row.locator("a[href*='student']").first();
          if ((await link.count().catch(() => 0)) > 0) {
            const href = await link.getAttribute("href", { timeout: 800 }).catch(() => null);
            const match = href?.match(/student[s]?\/([a-zA-Z0-9_-]+)/);
            if (match && match[1]) {
              explicitDomId = match[1];
              explicitDomIdIsLms = true;
            }
          }
        }

        if (!explicitDomId) {
          // Check if any secondary line contains an explicit LMS UID (24-hex ObjectId) or student code
          const codeLine = lines
            .slice(1)
            .find((l) => /^[a-f0-9]{24}$/i.test(l) || /^(?:HV|MX|STU)[-_]?[A-Z0-9]{3,}$/i.test(l));
          if (codeLine) {
            explicitDomId = codeLine.trim();
            explicitDomIdIsLms = /^[a-f0-9]{24}$/i.test(explicitDomId);
          }
        }

        const domId = String(explicitDomId || "").trim();
        let studentId = "";
        let boundLmsStudentId = "";

        if (domId) {
          // [K03 v3.9.38] Share the exact same identity resolver as `buildStudentsFromGetClassById`:
          // reuse an existing local `STU_*` row when its immutable `lmsStudentId` uniquely matches
          // `domId` (`dom-id`), and split cleanly when `domId` belongs to a different student (`dom-switch`).
          if (
            existingIndex.existingById.has(domId) &&
            existingIndex.canReuseExistingForCrmId(
              existingIndex.existingById.get(domId),
              explicitDomIdIsLms ? domId : ""
            )
          ) {
            studentId = domId;
          } else if (
            explicitDomIdIsLms &&
            existingIndex.existingByLmsId.has(domId) &&
            (existingIndex.existingLmsIdCounts.get(domId) || 0) === 1
          ) {
            studentId = existingIndex.existingByLmsId.get(domId)!.studentId;
          } else if (
            explicitDomIdIsLms &&
            (existingIndex.existingLmsIdCounts.get(domId) || 0) > 1
          ) {
            throw new Error(
              `[Identity Guard] Phát hiện nhiều hồ sơ cục bộ trùng mã LMS '${domId}' trong lớp ${classId}. Đã dừng quét giao diện để tránh tách/ghi nhầm hồ sơ.`
            );
          } else {
            studentId = domId;
          }

          if (explicitDomIdIsLms) {
            boundLmsStudentId = domId;
            const prevSidForLmsId = seenDomLmsIds.get(boundLmsStudentId);
            if (prevSidForLmsId) {
              const prevRec = studentsMap.get(prevSidForLmsId);
              throw new Error(
                `[Identity Guard] Phát hiện mã học viên LMS bị trùng '${boundLmsStudentId}' trên giao diện lớp ${classId} ('${prevRec?.fullName || prevSidForLmsId}' và '${fullName}'). Đã dừng quét để tránh ghi đè phụ thuộc thứ tự dòng.`
              );
            }
            seenDomLmsIds.set(boundLmsStudentId, studentId);
          }

          if (studentsMap.has(studentId)) {
            const prevRec = studentsMap.get(studentId);
            throw new Error(
              `[Identity Guard] Phát hiện mã học viên bị trùng '${studentId}' trên giao diện lớp ${classId} ('${prevRec?.fullName || studentId}' và '${fullName}'). Đã dừng quét để tránh ghi đè phụ thuộc thứ tự dòng.`
            );
          }
        } else {
          // Build deterministic identity from normalized student name (order-independent across sync runs)
          // Do NOT claim a bound `lmsStudentId` here because the DOM row provided no explicit ID.
          const normSlug = toVietnameseUpperSlug(fullName);
          if (!normSlug) {
            throw new Error(
              `Không thể xác định định danh cho dòng học viên thứ ${globalRowIndex} của lớp ${classId}.`
            );
          }
          studentId = `STU_${classId}_${normSlug}`;
          if (studentsMap.has(studentId)) {
            throw new Error(
              `Phát hiện học viên trùng tên '${fullName}' trong lớp ${classId} nhưng DOM thiếu mã studentId riêng biệt. Đã dừng đồng bộ để tránh gán nhầm ID.`
            );
          }
        }

        // Check if student is active (switch is green/checked or no disabled indicator)
        const switchChecked = await row
          .locator(".Mui-checked, .ant-switch-checked, [role='switch'][aria-checked='true'], input[type='checkbox']:checked")
          .first()
          .isVisible()
          .catch(() => false);

        const switchExists = await row
          .locator(".MuiSwitch-root, .ant-switch, [role='switch'], input[type='checkbox']")
          .first()
          .isVisible()
          .catch(() => false);

        const isActive = switchExists ? (switchChecked ? 1 : 0) : 1;

        if (!studentsMap.has(studentId)) {
          studentsMap.set(studentId, {
            studentId,
            classId,
            fullName,
            isActive,
            ...(boundLmsStudentId ? { lmsStudentId: boundLmsStudentId } : {}),
          });
        }
      }

      // Check for next pagination button
      const nextBtn = context
        .locator(
          'button[aria-label*="next page" i], button[aria-label*="next" i], .MuiTablePagination-actions button:last-child, .ant-pagination-next:not(.ant-pagination-disabled)'
        )
        .first();

      const hasNext = (await nextBtn.count().catch(() => 0)) > 0;
      const isVisible = hasNext && (await nextBtn.isVisible().catch(() => false));
      const isEnabled = hasNext && (await nextBtn.isEnabled().catch(() => false));
      const isAriaDisabled = hasNext && ((await nextBtn.getAttribute("aria-disabled", { timeout: 400 }).catch(() => null)) === "true");
      const isMuiDisabled = hasNext && ((await nextBtn.getAttribute("class", { timeout: 400 }).catch(() => "")) || "").includes("Mui-disabled");

      if (isVisible && isEnabled && !isAriaDisabled && !isMuiDisabled) {
        await nextBtn.click({ force: true }).catch(() => {});
        await page.waitForTimeout(800);
        pageNum++;
      } else {
        hasNextPage = false;
      }
    }

    if (hasNextPage) {
      throw new Error(`Phân trang danh sách học viên lớp ${classId} vượt quá giới hạn an toàn (${maxPages} trang), chưa tải hết danh sách.`);
    }

    return Array.from(studentsMap.values());
  }

  private static finalizeRunningClassesResult(params: {
    collectedMap: Map<string, RunningClassItem>;
    discoveredLmsClassIds: Record<string, string>;
    spckDbFinishedGraceDays: number;
    nowMs: number;
    persistToConfig?: boolean;
    jobId: string;
    sourceLabel?: string;
    rawLmsConfirmedClassCodes?: string[];
    expectedOwnerAccountKey?: string;
  }): {
    success: boolean;
    classes: RunningClassItem[];
  } {
    const {
      collectedMap,
      discoveredLmsClassIds,
      spckDbFinishedGraceDays,
      nowMs,
      persistToConfig,
      jobId,
      sourceLabel,
      rawLmsConfirmedClassCodes,
      expectedOwnerAccountKey,
    } = params;

    // Capture LMS-verified class codes STRICTLY BEFORE merging previously-synced SQLite classes,
    // so SQLite fallback classes from another account are NEVER recorded as LMS-verified ownership!
    const lmsVerifiedClassCodesBeforeSqliteMerge = Array.from(
      new Set([
        ...Array.from(collectedMap.keys()),
        ...(Array.isArray(rawLmsConfirmedClassCodes) ? rawLmsConfirmedClassCodes : []),
      ])
    );
    const lmsVerifiedSet = new Set(lmsVerifiedClassCodesBeforeSqliteMerge);

    // Also include any previously synced SQLite classes that reached Buổi 12–14 and whose Buổi 14
    // is within FINISHED_CLASS_GRACE_DAYS (15 days), even if they were on a later page of /admin/classes
    try {
      const priorRunningList =
        typeof getRunningClasses === "function" ? getRunningClasses() || [] : [];
      const priorRunningMap = new Map<string, RunningClassItem>();
      for (const item of priorRunningList) {
        const c = String(item?.classCode || "").trim().toUpperCase();
        if (c) priorRunningMap.set(c, item);
      }

      const db = getDb();
      if (typeof (db as any)?.prepare === "function") {
        const dbClasses = (db as any)
          .prepare(
            `SELECT classId, MAX(className) AS className, MAX(sessionNumber) AS maxSess
             FROM classes_sessions
             GROUP BY classId
             HAVING MAX(sessionNumber) >= 12`
          )
          .all() as Array<{ classId: string; className?: string; maxSess: number }>;
        const nowIso = new Date().toISOString();
        for (const row of dbClasses) {
          const code = String(row.classId || "").trim().toUpperCase();
          if (!code || /^(TEST|AUDIT|R\d+|CLASS_|SYNTH)/i.test(code)) continue;
          if (collectedMap.has(code)) continue;
          if (!lmsVerifiedSet.has(code)) {
            const ownershipCheck =
              typeof _isClassOwnershipUnverifiedForActiveAccount === "function"
                ? _isClassOwnershipUnverifiedForActiveAccount(code)
                : { unverified: false };
            if (ownershipCheck.unverified) {
              continue;
            }
            if (lmsVerifiedClassCodesBeforeSqliteMerge.length === 0) {
              const verifiedBefore =
                typeof _inspectTeacherVerifiedClassesForClass === "function"
                  ? _inspectTeacherVerifiedClassesForClass(code)
                  : null;
              if (!verifiedBefore?.isVerifiedForActiveAccount) {
                continue;
              }
            }
          }
          const priorItem = priorRunningMap.get(code);
          const graceCheck = isFinishedClassWithinGraceWindow(
            code,
            priorItem?.endDate || null,
            spckDbFinishedGraceDays,
            nowMs
          );
          if (graceCheck.isKnownDate && graceCheck.withinWindow) {
            const isStillRunningBeforeEndDate =
              (graceCheck.daysSinceSession14 ?? 1) <= 0 &&
              isConfirmedRunningStatus(priorItem?.status);
            collectedMap.set(code, {
              ...(priorItem || {}),
              classCode: code,
              courseName:
                priorItem?.courseName ||
                (row.className && row.className !== code ? row.className : ""),
              status: isStillRunningBeforeEndDate ? "Running" : "Finished",
              endDate: graceCheck.session14Date || priorItem?.endDate,
              updatedAt: nowIso,
            });
          }
        }
      }
    } catch {
      // Ignore DB fallback errors
    }

    const activeRunningCodeSet = new Set(
      Array.from(collectedMap.values())
        .filter((c) => isConfirmedRunningStatus(c.status))
        .map((c) => c.classCode)
    );
    const runningList = Array.from(collectedMap.values()).filter(
      (c) =>
        c.status !== "Finished" ||
        !isFinishedClassSupersededByRunningSuccessor(c.classCode, activeRunningCodeSet)
    );
    const cleanExpectedOwnerKey = String(expectedOwnerAccountKey || "").trim();
    const activeIdentityNow =
      typeof _resolveActiveTeacherAccountIdentity === "function"
        ? _resolveActiveTeacherAccountIdentity()
        : null;
    const ownerChangedMidScan = Boolean(
      cleanExpectedOwnerKey &&
        activeIdentityNow &&
        typeof _doesAccountIdentityMatch === "function" &&
        !_doesAccountIdentityMatch(activeIdentityNow, cleanExpectedOwnerKey, [
          cleanExpectedOwnerKey,
        ])
    );

    const shouldPersist = persistToConfig !== false && !ownerChangedMidScan;
    if (shouldPersist) {
      saveRunningClasses(runningList);
      if (typeof _recordLmsVerifiedClassesForActiveAccount === "function") {
        try {
          _recordLmsVerifiedClassesForActiveAccount(
            lmsVerifiedClassCodesBeforeSqliteMerge,
            {
              mode: "replace",
              ...(cleanExpectedOwnerKey
                ? { expectedOwnerKey: cleanExpectedOwnerKey }
                : {}),
            }
          );
        } catch {}
      }
      if (Object.keys(discoveredLmsClassIds).length > 0) {
        try {
          saveLmsClassIdMappingsBatch(discoveredLmsClassIds);
        } catch {}
      }
    }

    const finalClasses = runningList;
    const runningOnlyCount = finalClasses.filter((c) => isConfirmedRunningStatus(c.status)).length;
    const recentFinishedCount = finalClasses.filter((c) => c.status === "Finished").length;

    jobLogRepo.add({
      jobId,
      jobType: "SYNC_CLASS",
      level: "SUCCESS",
      message: `Đã lấy thành công ${finalClasses.length} lớp từ LMS${sourceLabel ? ` (${sourceLabel})` : ""} (${runningOnlyCount} lớp Running + ${recentFinishedCount} lớp Finished trong vòng ${DASHBOARD_FINISHED_CLASS_GRACE_DAYS} ngày sau Buổi 14): ${finalClasses
        .map((c) => `${c.classCode}${c.status === "Finished" ? " [Finished]" : ""}`)
        .join(", ")}.`,
    });

    return {
      success: true,
      classes: finalClasses,
    };
  }

  private static async fetchRunningClassesViaApi(
    options: {
      persistToConfig?: boolean;
      includeFinishedDays?: number;
      forcePlaywright?: boolean;
      expectedOwnerAccountKey?: string;
    } | undefined,
    jobId: string,
    startedOwnerKey?: string
  ): Promise<{
    success: boolean;
    classes: RunningClassItem[];
  }> {
    safeEnsureQueueNotStoppedSync();
    const effectiveOwnerKey =
      String(startedOwnerKey || options?.expectedOwnerAccountKey || "").trim() ||
      (typeof _resolveActiveTeacherAccountIdentity === "function"
        ? _resolveActiveTeacherAccountIdentity().ownerKey
        : undefined);
    const collectedMap = new Map<string, RunningClassItem>();
    const rawLmsConfirmedClassCodes = new Set<string>();
    const discoveredLmsClassIds: Record<string, string> = {};
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const tableFinishedGraceDays =
      typeof options?.includeFinishedDays === "number" &&
      Number.isFinite(options.includeFinishedDays)
        ? Math.max(0, Math.floor(options.includeFinishedDays))
        : DASHBOARD_FINISHED_CLASS_GRACE_DAYS;
    const spckDbFinishedGraceDays =
      typeof options?.includeFinishedDays === "number" &&
      Number.isFinite(options.includeFinishedDays)
        ? Math.max(0, Math.floor(options.includeFinishedDays))
        : FINISHED_CLASS_GRACE_DAYS;

    const recordClassItem = (raw: any, forcedStatus: "Running" | "Finished") => {
      const classCode = String(raw?.name || raw?.code || "").trim().toUpperCase();
      if (!classCode || !/^[A-Z0-9]+(?:-[A-Z0-9]+)+$/i.test(classCode)) return;
      rawLmsConfirmedClassCodes.add(classCode);
      const rawId = String(raw?.id ?? raw?._id ?? "").trim();
      if (
        isValidLmsClassCode(classCode) &&
        !/^(TEST|AUDIT|R\d+|CLASS_|SYNTH)/i.test(classCode) &&
        isValidLmsClassObjectId(rawId) &&
        rawId.toUpperCase() !== classCode
      ) {
        discoveredLmsClassIds[classCode] = rawId;
      }
      if (collectedMap.has(classCode)) return;

      const startMs = parseSlotOrClassDateToEndOfDayMs(
        raw?.startDate !== undefined && raw?.startDate !== null ? String(raw.startDate) : ""
      );
      const endMs = parseSlotOrClassDateToEndOfDayMs(
        raw?.endDate !== undefined && raw?.endDate !== null ? String(raw.endDate) : ""
      );
      const startDateFormatted = startMs !== null ? formatMsToDdMmYyyy(startMs) : undefined;
      const endDateFormatted = endMs !== null ? formatMsToDdMmYyyy(endMs) : undefined;
      const courseName = String(raw?.course?.name || raw?.course?.shortName || "").trim();
      const center = String(
        raw?.centre?.shortName || raw?.centre?.code || raw?.centre?.name || ""
      ).trim();

      if (forcedStatus === "Running") {
        collectedMap.set(classCode, {
          classCode,
          courseName,
          center,
          status: "Running",
          ...(rawId ? { lmsClassId: rawId } : {}),
          ...(startDateFormatted ? { startDate: startDateFormatted } : {}),
          ...(endDateFormatted ? { endDate: endDateFormatted } : {}),
          updatedAt: nowIso,
        });
        return;
      }

      const graceCheck = isFinishedClassWithinGraceWindow(
        classCode,
        endDateFormatted || null,
        tableFinishedGraceDays,
        nowMs
      );
      if (graceCheck.isKnownDate && graceCheck.withinWindow) {
        collectedMap.set(classCode, {
          classCode,
          courseName,
          center,
          status: "Finished",
          ...(rawId ? { lmsClassId: rawId } : {}),
          ...(startDateFormatted ? { startDate: startDateFormatted } : {}),
          endDate: graceCheck.session14Date,
          updatedAt: nowIso,
        });
        if (graceCheck.session14Date) {
          try {
            const db = getDb();
            if (typeof (db as any)?.prepare === "function") {
              (db as any)
                .prepare(
                  `UPDATE classes_sessions
                   SET date = ?
                   WHERE classId = ? AND sessionNumber = 14 AND TRIM(COALESCE(date, '')) = ''`
                )
                .run(graceCheck.session14Date, classCode);
            }
          } catch {}
        }
      }
    };

    let firstRunningTotal: number | null = null;
    let runningTotalSeen = 0;
    for (let pageIdx = 0; pageIdx < 5; pageIdx++) {
      if (pageIdx > 0) await safePaceLmsBatchRequestSync(300);
      const res = await _lmsHttpClient.listClasses("TEACHER", {
        status_in: ["RUNNING"],
        pageIndex: pageIdx,
        itemsPerPage: 50,
        orderBy: "createdAt_desc",
      });
      if (Array.isArray(res.errors) && res.errors.length > 0) {
        throw new Error(String(res.errors[0]?.message || "GraphQL classes RUNNING error"));
      }
      if (pageIdx === 0) {
        firstRunningTotal = res.total;
      }
      for (const item of res.data) {
        recordClassItem(item, "Running");
      }
      runningTotalSeen += res.data.length;
      if (res.data.length === 0) break;
      if (res.total !== null && runningTotalSeen >= res.total) break;
      if (res.total === null && res.data.length < 50) break;
    }

    await safePaceLmsBatchRequestSync(300);
    const finRes = await _lmsHttpClient.listClasses("TEACHER", {
      status_in: ["FINISHED"],
      pageIndex: 0,
      itemsPerPage: 50,
      orderBy: "createdAt_desc",
    });
    if (Array.isArray(finRes.errors) && finRes.errors.length > 0) {
      if (collectedMap.size === 0) {
        throw new Error(String(finRes.errors[0]?.message || "GraphQL classes FINISHED error"));
      }
    } else {
      for (const item of finRes.data) {
        recordClassItem(item, "Finished");
      }
    }

    if (collectedMap.size === 0 && firstRunningTotal !== 0) {
      const priorRunningList =
        typeof getRunningClasses === "function" ? getRunningClasses() || [] : [];
      if (priorRunningList.length > 0) {
        throw new Error(
          "API danh sách lớp trả về rỗng (total không xác định) trong khi bộ nhớ đệm đang có lớp. Lùi về Playwright để xác nhận."
        );
      }
    }

    return this.finalizeRunningClassesResult({
      collectedMap,
      discoveredLmsClassIds,
      spckDbFinishedGraceDays,
      nowMs,
      persistToConfig: options?.persistToConfig,
      jobId,
      sourceLabel: "API thuần",
      rawLmsConfirmedClassCodes: Array.from(rawLmsConfirmedClassCodes),
      ...(effectiveOwnerKey ? { expectedOwnerAccountKey: effectiveOwnerKey } : {}),
    });
  }

  /**
   * Scrapes all classes with Status = "Running" (Đang học) from the MindX LMS Classes table
   * and caches them into data/running_classes.json for one-click selection.
   */
  public static async fetchRunningClasses(options?: {
    persistToConfig?: boolean;
    includeFinishedDays?: number;
    forcePlaywright?: boolean;
    expectedOwnerAccountKey?: string;
  }): Promise<{
    success: boolean;
    classes: RunningClassItem[];
    error?: string;
  }> {
    const startedOwnerKey =
      String(options?.expectedOwnerAccountKey || "").trim() ||
      (typeof _resolveActiveTeacherAccountIdentity === "function"
        ? _resolveActiveTeacherAccountIdentity().ownerKey
        : undefined);
    const jobId = `fetch_running_classes_${Date.now()}`;
    jobLogRepo.add({
      jobId,
      jobType: "SYNC_CLASS",
      level: "INFO",
      message: "Đang vào trang Danh sách Lớp học LMS để lấy các lớp đang học (Running)...",
    });

    if (safeIsLmsApiReadEnabled({ forcePlaywright: options?.forcePlaywright })) {
      try {
        return await this.fetchRunningClassesViaApi(options, jobId, startedOwnerKey);
      } catch (apiErr: any) {
        if (
          safeIsQueueStoppedErrorSync(apiErr) ||
          safeIsLmsAuthFailureErrorSync(apiErr) ||
          safeIsLmsTransientAuthErrorSync(apiErr)
        ) {
          const stopMsg = safeRedactSecretsSync(apiErr);
          jobLogRepo.add({
            jobId,
            jobType: "SYNC_CLASS",
            level: "ERROR",
            message: `Lỗi lấy danh sách lớp đang học từ LMS: ${stopMsg}`,
          });
          return {
            success: false,
            classes: getRunningClasses(),
            error: stopMsg,
          };
        }
        jobLogRepo.add({
          jobId,
          jobType: "SYNC_CLASS",
          level: "WARN",
          message: `Đọc danh sách lớp qua API chưa xong (${safeRedactSecretsSync(apiErr)}). Chuyển sang Playwright dự phòng...`,
        });
      }
    }

    const browserManager = BrowserManager.getInstance();
    const page =
      typeof browserManager.getPage === "function"
        ? await browserManager.getPage()
        : (await browserManager.getContext()).pages()[0] ||
          (await (await browserManager.getContext()).newPage());
    const interceptor = createNetworkInterceptor(page);
    let classListApiError: string | null = null;
    let awaitingSearchClearApiResponse = false;
    let staleSearchFilterValue = "";
    let searchClearApiConfirmed = false;
    let confirmedApiClassCodes: string[] | null = null;
    let sawAnyClassListApiTraffic = false;
    const discoveredLmsClassIds: Record<string, string> = {};
    const postClearRequests = new Set<any>();
    const onClassListApiRequest = (req: any) => {
      if (!req) return;
      const reqUrl = String(req.url?.() || "");
      const reqPostData = String(req.postData?.() || "");
      const isClassReq =
        /\/api\/classes\b/i.test(reqUrl) ||
        ((reqUrl.includes("lms-api.mindx.edu.vn") || reqUrl.includes("graphql")) &&
          /\b(getclasses|searchclasses|findclasses|classes|classlist)\b/i.test(reqPostData));
      if (isClassReq) {
        sawAnyClassListApiTraffic = true;
      }
      if (awaitingSearchClearApiResponse) {
        postClearRequests.add(req);
      }
    };
    const onClassListApiResponse = async (res: any) => {
      try {
        const req = typeof res.request === "function" ? res.request() : null;
        const method = String(req?.method?.() || "").toUpperCase();
        if (method === "OPTIONS") return;
        const resourceType = String(req?.resourceType?.() || "").toLowerCase();
        if (resourceType === "document") return;
        const url = String(res.url?.() || "");
        const isLmsApi =
          url.includes("lms-api.mindx.edu.vn") ||
          url.includes("graphql") ||
          /\/api\/classes\b/i.test(url);
        if (!isLmsApi) return;
        const postData = String(req?.postData?.() || "");
        if (
          postData &&
          /\b(getstudents|students|getcomments|comments|getslots|slots|attendance|submissions|homework|permission|notification)\b/i.test(
            postData
          ) &&
          !/\b(getclasses|searchclasses|findclasses|classes|classlist)\b/i.test(
            postData
          )
        ) {
          return;
        }
        const status = typeof res.status === "function" ? res.status() : 200;
        if (status >= 400) {
          classListApiError = `API danh sách lớp LMS trả về mã lỗi HTTP ${status}.`;
          return;
        }
        const bodyText =
          typeof res.text === "function"
            ? await res.text().catch(() => "")
            : "";
        let parsed: any = null;
        if (bodyText && bodyText.trim().startsWith("{")) {
          parsed = JSON.parse(bodyText);
          if (Array.isArray(parsed?.errors) && parsed.errors.length > 0) {
            classListApiError =
              parsed.errors[0]?.message ||
              "API danh sách lớp LMS trả về lỗi GraphQL.";
            return;
          }
        }
        let parsedReq: any = null;
        if (postData && postData.trim().startsWith("{")) {
          try {
            parsedReq = JSON.parse(postData);
          } catch {
            parsedReq = null;
          }
        }
        const opTarget = `${String(parsedReq?.operationName || "")} ${String(parsedReq?.query || "")}`;
        const isExplicitClassListRequest =
          /\/api\/classes\b/i.test(url) ||
          /\b(getclasses|searchclasses|findclasses|classes|classlist)\b/i.test(opTarget);
        if (isExplicitClassListRequest) {
          sawAnyClassListApiTraffic = true;
        }
        if (awaitingSearchClearApiResponse && req && postClearRequests.has(req)) {
          let hasNonEmptySearchFilter = false;
          try {
            const uObj = new URL(url, "https://lms.mindx.edu.vn");
            for (const key of ["search", "q", "keyword", "query", "classCode"]) {
              const val = uObj.searchParams.get(key);
              if (val && val.trim().length > 0) {
                hasNonEmptySearchFilter = true;
              }
            }
          } catch {
            // Ignore URL parse error
          }
          const checkVarsObj = (obj: any) => {
            if (!obj || typeof obj !== "object") return;
            for (const key of ["search", "q", "keyword", "query", "classCode", "name"]) {
              if (typeof obj[key] === "string" && obj[key].trim().length > 0) {
                hasNonEmptySearchFilter = true;
              }
            }
          };
          checkVarsObj(parsedReq?.variables);
          checkVarsObj(parsedReq?.variables?.filter);
          checkVarsObj(parsedReq?.variables?.input);
          checkVarsObj(parsedReq?.variables?.where);
          if (
            staleSearchFilterValue &&
            postData.toLowerCase().includes(staleSearchFilterValue.toLowerCase())
          ) {
            hasNonEmptySearchFilter = true;
          }
          const rawClassArray = Array.isArray(parsed?.data?.classes)
            ? parsed.data.classes
            : Array.isArray(parsed?.data?.classes?.data)
              ? parsed.data.classes.data
              : Array.isArray(parsed?.data?.getClasses)
                ? parsed.data.getClasses
                : /\/api\/classes\b/i.test(url) && Array.isArray(parsed?.data || parsed)
                  ? (parsed?.data || parsed)
                  : null;
          if (Array.isArray(rawClassArray)) {
            for (const item of rawClassArray) {
              const code = String(
                item?.classCode || item?.code || item?.name || ""
              )
                .trim()
                .toUpperCase();
              const id = String(item?.id ?? item?._id ?? "").trim();
              if (
                isValidLmsClassCode(code) &&
                !/^(TEST|AUDIT|R\d+|CLASS_|SYNTH)/i.test(code) &&
                isValidLmsClassObjectId(id) &&
                id.toUpperCase() !== code
              ) {
                discoveredLmsClassIds[code] = id;
              }
            }
          }
          if (isExplicitClassListRequest && !hasNonEmptySearchFilter && Array.isArray(rawClassArray)) {
            const extractedCodes = rawClassArray
              .map((item: any) =>
                String(item?.classCode || item?.code || item?.name || "")
                  .trim()
                  .toUpperCase()
              )
              .filter((code: string) => /^[A-Z0-9]+(?:-[A-Z0-9]+)+$/i.test(code));
            if (extractedCodes.length === rawClassArray.length) {
              confirmedApiClassCodes = extractedCodes;
              searchClearApiConfirmed = true;
            }
          }
        }
      } catch {
        // Ignore parse errors
      }
    };
    if (typeof page.on === "function") {
      page.on("request", onClassListApiRequest);
      page.on("response", onClassListApiResponse);
    }

    try {
      await authService.ensureAuthenticated("LMS");

      // Close any open class drawer first so the full classes table is visible
      const existingDrawer = page
        .locator('div[aria-labelledby="class-detail"], .MuiDrawer-paperAnchorRight')
        .first();
      if (await existingDrawer.isVisible().catch(() => false)) {
        const backBtn = existingDrawer.locator('button:has-text("Back")').first();
        if (await backBtn.isVisible().catch(() => false)) {
          await backBtn.click().catch(() => {});
        } else {
          await page.keyboard.press("Escape").catch(() => {});
          const closeBtn = page.locator(SELECTORS.classes.closeDrawerButton).first();
          if (await closeBtn.isVisible().catch(() => false)) {
            await closeBtn.click().catch(() => {});
          }
        }
        await page.waitForTimeout(600);
      }

      // Navigate to LMS Classes page if not already there (e.g. when at /admin/dashboard "Coming soon")
      const isOnClassesTable = async () => {
        const url = page.url();
        const { hostname, pathname } = parseUrlParts(url);
        if (hostname && isLoginHostOrPath(url, "lms.mindx.edu.vn")) return false;
        if (pathname.includes("/dashboard")) return false;
        const hasSearchOrTable = await page
          .locator('input[placeholder*="Search classes" i], table tbody tr')
          .first()
          .isVisible()
          .catch(() => false);
        return (
          hasSearchOrTable ||
          pathname.includes("/class") ||
          pathname.includes("/classes")
        );
      };

      if (!(await isOnClassesTable())) {
        // On MindX LMS (/admin/dashboard), "Classes" in the left sidebar is an expandable menu:
        // Clicking "> Classes" once expands it to reveal the child "Classes" item underneath.
        const sidebarClassesItems = page.locator(
          '[data-testid="sidebar"] :text-is("Classes"), .MuiDrawer-docked :text-is("Classes"), aside :text-is("Classes"), nav :text-is("Classes"), :text-is("Classes"), :text-is("Lớp học")'
        );
        const initialCount = await sidebarClassesItems.count().catch(() => 0);
        if (initialCount > 0) {
          // If only 1 "Classes" is visible, click it first to expand the submenu
          if (initialCount === 1) {
            await sidebarClassesItems.first().click({ force: true }).catch(() => {});
            await page.waitForTimeout(700);
          }
          // After expanding, click the child "Classes" item (the second/last item in sidebar)
          const afterExpandCount = await sidebarClassesItems.count().catch(() => 0);
          if (afterExpandCount >= 2) {
            await sidebarClassesItems.nth(1).click({ force: true }).catch(() => {});
          } else {
            const directLink = page.locator('a[href*="class"], a:has-text("Classes")').first();
            if (await directLink.isVisible().catch(() => false)) {
              await directLink.click({ force: true }).catch(() => {});
            } else {
              await sidebarClassesItems.first().click({ force: true }).catch(() => {});
            }
          }
          await page.waitForTimeout(2000);
        }

        if (!(await isOnClassesTable())) {
          const baseLmsUrl = config.lmsUrl.replace(/\/+$/, "").replace(/\/(admin\/)?(classes|class|dashboard)$/i, "");
          for (const candidatePath of ["/admin/class", "/classes", "/admin/classes"]) {
            await page
              .goto(`${baseLmsUrl}${candidatePath}`, {
                waitUntil: "domcontentloaded",
                timeout: 20000,
              })
              .catch(() => {});
            await page.waitForTimeout(1500);
            if (await isOnClassesTable()) break;
          }
        }
      }

      await interceptor.dismissForbiddenToast();

      // Clear any previous class search filter so ALL classes are displayed
      const searchInput = page.locator(SELECTORS.classes.searchInput).first();
      if (await searchInput.isVisible().catch(() => false)) {
        const currentSearchVal = await searchInput.inputValue().catch(() => "");
        if (currentSearchVal && currentSearchVal.trim().length > 0) {
          const initialTbodySig = await page
            .locator("table tbody")
            .first()
            .innerText()
            .catch(() => "");
          staleSearchFilterValue = currentSearchVal.trim();
          postClearRequests.clear();
          confirmedApiClassCodes = null;
          awaitingSearchClearApiResponse = true;
          searchClearApiConfirmed = false;
          const clearFilterBtn = page
            .locator('button:has-text("Clear"), .ant-input-clear-icon, [aria-label="close-circle"]')
            .first();
          if (await clearFilterBtn.isVisible().catch(() => false)) {
            await clearFilterBtn.click().catch(() => {});
            await page.waitForTimeout(400);
          }
          const remainingVal = await searchInput.inputValue().catch(() => currentSearchVal);
          if (remainingVal && remainingVal.trim().length > 0) {
            await searchInput.click().catch(() => {});
            await searchInput.fill("").catch(() => {});
            await page.keyboard.press("Enter").catch(() => {});
          } else {
            await searchInput.click().catch(() => {});
            await page.keyboard.press("Enter").catch(() => {});
          }
          const finalSearchVal = await searchInput.inputValue().catch(() => remainingVal);
          if (finalSearchVal && finalSearchVal.trim().length > 0) {
            awaitingSearchClearApiResponse = false;
            throw new Error(
              `Không thể xóa bộ lọc tìm kiếm lớp học ('${finalSearchVal.trim()}') trên MindX LMS. Đã hủy cập nhật để bảo vệ danh sách lớp hiện có.`
            );
          }
          let searchRefreshConfirmed = false;
          for (let waitIdx = 0; waitIdx < 15; waitIdx++) {
            await page.waitForTimeout(400);
            const curTbodySig = await page
              .locator("table tbody")
              .first()
              .innerText()
              .catch(() => "");
            const domSnapshot = await page
              .evaluate(() => {
                const codes: string[] = [];
                const trs = Array.from(document.querySelectorAll("table tbody tr"));
                for (const tr of trs) {
                  if (
                    tr.closest(
                      '[aria-labelledby="class-detail"], .MuiDrawer-paperAnchorRight'
                    )
                  ) {
                    continue;
                  }
                  const tds = Array.from(tr.querySelectorAll("td")).map((td) =>
                    (td.innerText || td.textContent || "").replace(/\s+/g, " ").trim()
                  );
                  if (tds.length < 2) continue;
                  let code = tds[1] || "";
                  if (!/^[A-Z0-9]+(?:-[A-Z0-9]+)+$/i.test(code)) {
                    const found = tds.find((c) =>
                      /^[A-Z0-9]+(?:-[A-Z0-9]+)+$/i.test(c)
                    );
                    if (found) code = found;
                  }
                  code = code.trim().toUpperCase();
                  if (code) codes.push(code);
                }
                const nextBtn = document.querySelector(
                  '.ant-pagination-next:not(.ant-pagination-disabled), button[aria-label*="next" i]:not(:disabled), li[title="Next Page"]:not([aria-disabled="true"])'
                );
                return { codes, hasNextPage: Boolean(nextBtn) };
              })
              .catch(() => ({ codes: [] as string[], hasNextPage: false }));
            const curDomClassCodes = domSnapshot.codes;
            const domChangedToNonEmpty =
              !sawAnyClassListApiTraffic &&
              curTbodySig !== initialTbodySig &&
              curTbodySig.trim().length > 0;
            const apiCodes = confirmedApiClassCodes as string[] | null;
            let apiMatchesDom = false;
            if (searchClearApiConfirmed && apiCodes !== null && curTbodySig.trim().length > 0) {
              if (apiCodes.length === 0) {
                apiMatchesDom =
                  curDomClassCodes.length === 0 &&
                  (curTbodySig !== initialTbodySig ||
                    /no classes|no data|không có dữ liệu|trống/i.test(curTbodySig));
              } else if (domSnapshot.hasNextPage) {
                apiMatchesDom =
                  curDomClassCodes.length > 0 &&
                  curDomClassCodes.length <= apiCodes.length &&
                  curDomClassCodes.every((code: string, idx: number) => apiCodes[idx] === code);
              } else {
                apiMatchesDom =
                  curDomClassCodes.length === apiCodes.length &&
                  curDomClassCodes.every((code: string, idx: number) => apiCodes[idx] === code);
              }
            }
            if (domChangedToNonEmpty || apiMatchesDom) {
              searchRefreshConfirmed = true;
              break;
            }
          }
          awaitingSearchClearApiResponse = false;
          const priorCachedClasses =
            typeof getRunningClasses === "function" ? getRunningClasses() || [] : [];
          if (
            !searchRefreshConfirmed &&
            ((options?.persistToConfig ?? true) || priorCachedClasses.length > 0)
          ) {
            throw new Error(
              "Bảng danh sách lớp trên MindX LMS chưa xác nhận tải lại sau khi xóa bộ lọc tìm kiếm. Đã hủy cập nhật để bảo vệ danh sách lớp hiện có."
            );
          }
        }
      }

      // Wait for class table rows (up to 25s for slow Vite/GraphQL hydration; bail fast on login redirect or load error)
      const targetLmsHost = parseUrlParts(config.lmsUrl).hostname || "lms.mindx.edu.vn";
      const waitForClassTableRows = async (maxWaitMs: number): Promise<boolean> => {
        const ticks = Math.max(1, Math.ceil(maxWaitMs / 500));
        for (let tick = 0; tick < ticks; tick++) {
          safeEnsureQueueNotStoppedSync();
          if (classListApiError) return false;
          if (isLoginHostOrPath(page.url(), targetLmsHost)) return false;
          const hasRow = await page
            .locator("table tbody tr")
            .first()
            .isVisible()
            .catch(() => false);
          if (hasRow) return true;
          const loadState = await page
            .evaluate(() => {
              const bodyText = (
                document.body?.innerText ||
                document.body?.textContent ||
                ""
              )
                .replace(/\s+/g, " ")
                .trim();
              const hasLoadError =
                /\b(unable to load|failed to load|error loading|try again|something went wrong|network error|bad gateway|service unavailable)\b/i.test(
                  bodyText
                );
              const hasSpinner = Boolean(
                document.querySelector(
                  '.MuiCircularProgress-root, .ant-spin-spinning, [role="progressbar"], [aria-busy="true"]'
                )
              );
              return { hasLoadError, hasSpinner };
            })
            .catch(() => ({ hasLoadError: false, hasSpinner: false }));
          if (loadState.hasLoadError && !loadState.hasSpinner) {
            return false;
          }
          await page.waitForTimeout(500);
        }
        return await page
          .locator("table tbody tr")
          .first()
          .isVisible()
          .catch(() => false);
      };

      const initialRowsReady = await waitForClassTableRows(25000);
      if (!initialRowsReady && isLoginHostOrPath(page.url(), targetLmsHost)) {
        throw new Error(
          "Phiên đăng nhập MindX LMS đã hết hạn hoặc bị chuyển về trang đăng nhập."
        );
      }
      if (!initialRowsReady && !classListApiError) {
        const preReloadState = await page
          .evaluate(() => {
            const bodyText = (
              document.body?.innerText ||
              document.body?.textContent ||
              ""
            )
              .replace(/\s+/g, " ")
              .trim();
            const hasLoadError =
              /\b(unable to load|failed to load|error loading|try again|something went wrong|network error|bad gateway|service unavailable)\b/i.test(
                bodyText
              );
            const table = document.querySelector("table");
            const tableText = (table?.innerText || table?.textContent || "")
              .replace(/\s+/g, " ")
              .trim();
            const isEmptyMsg = /\b(no classes|no data|no results|no records|không có lớp|chưa có lớp|không có dữ liệu)\b/i.test(
              tableText
            );
            return { hasLoadError, isEmptyMsg };
          })
          .catch(() => ({ hasLoadError: false, isEmptyMsg: false }));

        if (
          !preReloadState.hasLoadError &&
          !preReloadState.isEmptyMsg &&
          /^https?:\/\//i.test(page.url()) &&
          !isLoginHostOrPath(page.url(), targetLmsHost)
        ) {
          safeEnsureQueueNotStoppedSync();
          // One clean reload of /admin/classes recovers stalled/blank SPA tabs without mutating cache.
          const baseLmsUrl = config.lmsUrl
            .replace(/\/+$/, "")
            .replace(/\/(admin\/)?(classes|class|dashboard)$/i, "");
          await page
            .goto(`${baseLmsUrl}/admin/classes`, {
              waitUntil: "domcontentloaded",
              timeout: 25000,
            })
            .catch(() => {});
          await interceptor.dismissForbiddenToast();
          const reloadedRowsReady = await waitForClassTableRows(20000);
          if (!reloadedRowsReady && isLoginHostOrPath(page.url(), targetLmsHost)) {
            throw new Error(
              "Phiên đăng nhập MindX LMS đã hết hạn hoặc bị chuyển về trang đăng nhập."
            );
          }
        }
      }
      await page.waitForTimeout(800);

      const collectedMap = new Map<string, RunningClassItem>();
      const rawLmsConfirmedClassCodes = new Set<string>();
      const maxPages = 5;
      const nowMs = Date.now();
      let unknownFinishedCandidatesCount = 0;
      let totalScrapedClassRows = 0;
      const tableFinishedGraceDays =
        typeof options?.includeFinishedDays === "number" &&
        Number.isFinite(options.includeFinishedDays)
          ? Math.max(0, Math.floor(options.includeFinishedDays))
          : DASHBOARD_FINISHED_CLASS_GRACE_DAYS;
      const spckDbFinishedGraceDays =
        typeof options?.includeFinishedDays === "number" &&
        Number.isFinite(options.includeFinishedDays)
          ? Math.max(0, Math.floor(options.includeFinishedDays))
          : FINISHED_CLASS_GRACE_DAYS;

      for (let pageIdx = 0; pageIdx < maxPages; pageIdx++) {
        await interceptor.dismissForbiddenToast();

        const pageRows = await page.evaluate(() => {
          const results: Array<{
            classCode: string;
            courseName: string;
            center: string;
            status: "Running" | "Finished";
            rowStartDate: string;
            rowEndDate: string;
          }> = [];
          const trs = Array.from(document.querySelectorAll("table tbody tr"));
          for (const tr of trs) {
            if (tr.closest('[aria-labelledby="class-detail"], .MuiDrawer-paperAnchorRight')) {
              continue;
            }
            const tds = Array.from(tr.querySelectorAll("td")).map((td) =>
              (td.innerText || td.textContent || "").replace(/\s+/g, " ").trim()
            );
            if (tds.length < 2) continue;

            // Check if any cell indicates Running / Đang học or Finished / Đã kết thúc
            const hasRunning = tds.some((cell) => /^(running|đang học|đang diễn ra)$/i.test(cell));
            const hasFinished = tds.some((cell) =>
              /^(finished|đã kết thúc|completed|closed)$/i.test(cell)
            );
            const hasCancelled = tds.some((cell) =>
              /^(cancelled|canceled|đã hủy|rejected)$/i.test(cell)
            );
            if (hasCancelled || (!hasRunning && !hasFinished)) continue;

            // Column 2 (index 1) is Name (e.g. VT-C4K-GI34), Column 3 (index 2) is Course, Column 4 (index 3) is Center
            let classCode = tds[1] || "";
            if (!/^[A-Z0-9]+(?:-[A-Z0-9]+)+$/i.test(classCode)) {
              const foundCode = tds.find((c) => /^[A-Z0-9]+(?:-[A-Z0-9]+)+$/i.test(c));
              if (foundCode) classCode = foundCode;
            }
            classCode = classCode.trim().toUpperCase();
            if (!classCode) continue;

            const courseName = (tds[2] || "").trim();
            const center = (tds[3] || "").trim();

            // Extract any date strings in the row cells (Start date / End date columns)
            const dateMatches: string[] = [];
            for (const cell of tds) {
              const matches =
                cell.match(/\b(?:\d{1,2}[\/\-]\d{1,2}[\/\-]\d{2,4}|\d{4}[\/\-]\d{1,2}[\/\-]\d{1,2})\b/g) ||
                [];
              for (const m of matches) {
                dateMatches.push(m);
              }
            }
            const rowStartDate = dateMatches.length >= 2 ? dateMatches[0] : "";
            const rowEndDate = dateMatches.length > 0 ? dateMatches[dateMatches.length - 1] : "";

            results.push({
              classCode,
              courseName,
              center,
              status: hasRunning ? "Running" : "Finished",
              rowStartDate,
              rowEndDate,
            });
          }
          return results;
        });

        let foundActiveOrRecentOnThisPage = 0;
        let expiredFinishedOnThisPage = 0;
        const nowIso = new Date().toISOString();
        totalScrapedClassRows += pageRows.length;

        for (const item of pageRows) {
          if (item.classCode) rawLmsConfirmedClassCodes.add(item.classCode);
          if (collectedMap.has(item.classCode)) continue;

          const startMs = parseClassDateToEndOfDayMs(item.rowStartDate);
          const endMs = parseClassDateToEndOfDayMs(item.rowEndDate);
          const startDateFormatted = startMs !== null ? formatMsToDdMmYyyy(startMs) : undefined;
          const endDateFormatted = endMs !== null ? formatMsToDdMmYyyy(endMs) : undefined;

          if (item.status === "Running") {
            collectedMap.set(item.classCode, {
              classCode: item.classCode,
              courseName: item.courseName,
              center: item.center,
              status: "Running",
              ...(startDateFormatted ? { startDate: startDateFormatted } : {}),
              ...(endDateFormatted ? { endDate: endDateFormatted } : {}),
              updatedAt: nowIso,
            });
            foundActiveOrRecentOnThisPage++;
            continue;
          }

          // Status === "Finished": only include if within tableFinishedGraceDays (default 7 days = 1 week; 15 days when requested by SPCK) after Buổi 14
          const graceCheck = isFinishedClassWithinGraceWindow(
            item.classCode,
            item.rowEndDate,
            tableFinishedGraceDays,
            nowMs
          );
          if (graceCheck.isKnownDate) {
            if (graceCheck.withinWindow) {
              collectedMap.set(item.classCode, {
                classCode: item.classCode,
                courseName: item.courseName,
                center: item.center,
                status: "Finished",
                ...(startDateFormatted ? { startDate: startDateFormatted } : {}),
                endDate: graceCheck.session14Date,
                updatedAt: nowIso,
              });
              foundActiveOrRecentOnThisPage++;
              // Backfill session 14 date in SQLite classes_sessions if empty
              if (graceCheck.session14Date) {
                try {
                  const db = getDb();
                  if (typeof (db as any)?.prepare === "function") {
                    (db as any)
                      .prepare(
                        `UPDATE classes_sessions
                         SET date = ?
                         WHERE classId = ? AND sessionNumber = 14 AND TRIM(COALESCE(date, '')) = ''`
                      )
                      .run(graceCheck.session14Date, item.classCode);
                  }
                } catch {
                  // ignore
                }
              }
            } else {
              expiredFinishedOnThisPage++;
            }
          } else if (expiredFinishedOnThisPage === 0 && unknownFinishedCandidatesCount < 4) {
            // Recently finished class at the top of Finished rows that has not been synced to SQLite yet
            unknownFinishedCandidatesCount++;
            collectedMap.set(item.classCode, {
              classCode: item.classCode,
              courseName: item.courseName,
              center: item.center,
              status: "Finished",
              ...(startDateFormatted ? { startDate: startDateFormatted } : {}),
              ...(endDateFormatted ? { endDate: endDateFormatted } : {}),
              updatedAt: nowIso,
            });
            foundActiveOrRecentOnThisPage++;
          }
        }

        if (foundActiveOrRecentOnThisPage === 0 || expiredFinishedOnThisPage >= 2) {
          break;
        }

        const nextBtn = page
          .locator(
            'button[aria-label*="next page" i], .MuiTablePagination-actions button:last-child, .ant-pagination-next:not(.ant-pagination-disabled)'
          )
          .first();
        const canGoNext =
          (await nextBtn.isVisible().catch(() => false)) &&
          (await nextBtn.isEnabled().catch(() => false)) &&
          (await nextBtn.getAttribute("aria-disabled").catch(() => null)) !== "true" &&
          !((await nextBtn.getAttribute("class").catch(() => "")) || "").includes("Mui-disabled");

        if (!canGoNext) break;
        await nextBtn.click({ force: true }).catch(() => {});
        await page.waitForTimeout(1200);
      }

      if (totalScrapedClassRows === 0) {
        if (classListApiError) {
          throw new Error(classListApiError);
        }
        const isConfirmedEmptyTable = await page
          .evaluate(() => {
            const table = document.querySelector("table");
            if (!table) return false;
            const bodyText = (
              document.body?.innerText ||
              document.body?.textContent ||
              ""
            )
              .replace(/\s+/g, " ")
              .trim();
            const tableText = (table.innerText || table.textContent || "")
              .replace(/\s+/g, " ")
              .trim();
            const hasLoadError =
              /\b(unable to load|failed to load|error loading|try again|something went wrong|network error|bad gateway|service unavailable)\b/i.test(
                bodyText
              );
            if (hasLoadError) return false;
            const hasSpinner = Boolean(
              document.querySelector(
                '.MuiCircularProgress-root, .ant-spin-spinning, [role="progressbar"], [aria-busy="true"]'
              )
            );
            if (hasSpinner) return false;
            return /\b(no classes|no data|no results|no records|không có lớp|chưa có lớp|không có dữ liệu)\b/i.test(
              tableText
            );
          })
          .catch(() => false);

        if (!isConfirmedEmptyTable) {
          throw new Error(
            "Không tải được bảng danh sách lớp trên MindX LMS (/admin/classes)."
          );
        }
      }

      return this.finalizeRunningClassesResult({
        collectedMap,
        discoveredLmsClassIds,
        spckDbFinishedGraceDays,
        nowMs,
        persistToConfig: options?.persistToConfig,
        jobId,
        rawLmsConfirmedClassCodes: Array.from(rawLmsConfirmedClassCodes),
        ...(startedOwnerKey ? { expectedOwnerAccountKey: startedOwnerKey } : {}),
      });
    } catch (err: any) {
      const errMsg = err instanceof Error ? err.message : String(err);
      jobLogRepo.add({
        jobId,
        jobType: "SYNC_CLASS",
        level: "ERROR",
        message: `Lỗi lấy danh sách lớp đang học từ LMS: ${errMsg}`,
      });
      return {
        success: false,
        classes: getRunningClasses(),
        error: errMsg,
      };
    } finally {
      if (typeof page.off === "function") {
        page.off("request", onClassListApiRequest);
        page.off("response", onClassListApiResponse);
      }
    }
  }

  /**
   * Scrapes the exact Start Date ("Bắt đầu") and End Date ("Kết thúc") columns
   * for a specific classCode directly from the MindX LMS `/admin/classes` table (Ảnh 3).
   */
  public static async fetchClassDatesFromLms(
    rawClassCode: string,
    options?: {
      testPage?: Page;
      skipAuth?: boolean;
      searchTimeoutMs?: number;
      forcePlaywright?: boolean;
    }
  ): Promise<{
    success: boolean;
    classCode: string;
    courseName: string;
    startDateIso: string;
    endDateIso: string;
    startDateDmy: string;
    endDateDmy: string;
    source: "LMS_LIVE" | "NONE";
    error?: string;
  }> {
    const classCode = String(rawClassCode || "").trim().toUpperCase();
    const jobId = `fetch_lms_dates_${classCode}_${Date.now()}`;
    jobLogRepo.add({
      jobId,
      jobType: "SYNC_CLASS",
      classId: classCode,
      level: "INFO",
      message: `Đang lấy Ngày bắt đầu & Ngày kết thúc của lớp ${classCode} từ bảng Lớp học LMS...`,
    });

    if (
      safeIsLmsApiReadEnabled({
        forcePlaywright: options?.forcePlaywright,
        testPage: options?.testPage,
      }) &&
      typeof _lmsHttpClient?.findClassByCode === "function"
    ) {
      try {
        safeEnsureQueueNotStoppedSync();
        let clsItem = await _lmsHttpClient.findClassByCode("TEACHER", classCode);
        const rawId = String(clsItem?.id ?? clsItem?._id ?? "").trim();
        let startRaw = clsItem?.startDate !== undefined && clsItem?.startDate !== null ? String(clsItem.startDate) : "";
        let endRaw = clsItem?.endDate !== undefined && clsItem?.endDate !== null ? String(clsItem.endDate) : "";
        if ((!startRaw || !endRaw) && rawId && isValidLmsClassObjectId(rawId)) {
          const detail = await _lmsHttpClient.getClassById("TEACHER", rawId);
          if (detail?.clsPayload) {
            clsItem = { ...clsItem, ...detail.clsPayload };
            startRaw = clsItem?.startDate ? String(clsItem.startDate) : startRaw;
            endRaw = clsItem?.endDate ? String(clsItem.endDate) : endRaw;
          }
        }
        const startMs = parseSlotOrClassDateToEndOfDayMs(startRaw);
        const endMs = parseSlotOrClassDateToEndOfDayMs(endRaw);
        const startDateDmy = startMs !== null ? formatMsToDdMmYyyy(startMs) : "";
        const endDateDmy = endMs !== null ? formatMsToDdMmYyyy(endMs) : "";
        const startDateIso = startMs !== null ? formatMsToIsoYmd(startMs) : "";
        const endDateIso = endMs !== null ? formatMsToIsoYmd(endMs) : "";
        if (!startDateIso || !endDateIso) {
          throw new Error(
            `API lớp ${classCode} thiếu ngày Bắt đầu hoặc Kết thúc hợp lệ (${startRaw} - ${endRaw}).`
          );
        }

        const courseName = String(clsItem?.course?.name || clsItem?.course?.shortName || "").trim();
        const center = String(
          clsItem?.centre?.shortName || clsItem?.centre?.code || clsItem?.centre?.name || ""
        ).trim();

        if (
          rawId &&
          isValidLmsClassCode(classCode) &&
          !/^(TEST|AUDIT|R\d+|CLASS_|SYNTH)/i.test(classCode) &&
          isValidLmsClassObjectId(rawId) &&
          rawId.toUpperCase() !== classCode
        ) {
          try {
            saveLmsClassIdMapping(classCode, rawId);
          } catch {}
        }

        const existingList = getRunningClasses();
        const idx = existingList.findIndex(
          (c) => String(c.classCode || "").trim().toUpperCase() === classCode
        );
        const nowIso = new Date().toISOString();
        if (idx >= 0) {
          existingList[idx] = {
            ...existingList[idx],
            courseName: courseName || existingList[idx].courseName,
            center: center || existingList[idx].center,
            ...(rawId ? { lmsClassId: rawId } : {}),
            startDate: startDateDmy,
            endDate: endDateDmy,
            updatedAt: nowIso,
          };
        } else {
          existingList.unshift({
            classCode,
            courseName,
            center,
            ...(rawId ? { lmsClassId: rawId } : {}),
            status: "Running",
            startDate: startDateDmy,
            endDate: endDateDmy,
            updatedAt: nowIso,
          });
        }
        saveRunningClasses(existingList);

        jobLogRepo.add({
          jobId,
          jobType: "SYNC_CLASS",
          classId: classCode,
          level: "SUCCESS",
          message: `Đã lấy ngày khóa học lớp ${classCode} qua API thuần: Bắt đầu ${startDateDmy} - Kết thúc ${endDateDmy}.`,
        });

        return {
          success: true,
          classCode,
          courseName,
          startDateIso,
          endDateIso,
          startDateDmy,
          endDateDmy,
          source: "LMS_LIVE",
        };
      } catch (apiErr: unknown) {
        if (
          safeIsQueueStoppedErrorSync(apiErr) ||
          safeIsLmsAuthFailureErrorSync(apiErr) ||
          safeIsLmsTransientAuthErrorSync(apiErr)
        ) {
          const stopMsg = safeRedactSecretsSync(apiErr);
          jobLogRepo.add({
            jobId,
            jobType: "SYNC_CLASS",
            classId: classCode,
            level: "ERROR",
            message: safeIsQueueStoppedErrorSync(apiErr)
              ? `Đã dừng lấy ngày lớp ${classCode} do Stop Bot: ${stopMsg}`
              : safeIsLmsTransientAuthErrorSync(apiErr)
                ? `Lỗi kết nối xác thực LMS tạm thời khi lấy ngày lớp ${classCode}: ${stopMsg}`
                : `Lỗi xác thực LMS khi lấy ngày lớp ${classCode}: ${stopMsg}`,
          });
          return {
            success: false,
            classCode,
            courseName: "",
            startDateIso: "",
            endDateIso: "",
            startDateDmy: "",
            endDateDmy: "",
            source: "NONE",
            error: stopMsg,
          };
        }
        jobLogRepo.add({
          jobId,
          jobType: "SYNC_CLASS",
          classId: classCode,
          level: "WARN",
          message: `Lấy ngày lớp ${classCode} qua API thuần thất bại (${safeRedactSecretsSync(
            apiErr
          )}), tự động lùi về Playwright.`,
        });
      }
    }

    const page =
      options?.testPage ??
      (await (async () => {
        const browserManager = BrowserManager.getInstance();
        return typeof browserManager.getPage === "function"
          ? await browserManager.getPage()
          : (await browserManager.getContext()).pages()[0] ||
              (await (await browserManager.getContext()).newPage());
      })());
    const interceptor = createNetworkInterceptor(page);

    try {
      if (!options?.skipAuth && !options?.testPage) {
        await authService.ensureAuthenticated("LMS");
      }

      // Close any open class drawer first so the classes table is accessible
      const existingDrawer = page
        .locator('div[aria-labelledby="class-detail"], .MuiDrawer-paperAnchorRight')
        .first();
      if (await existingDrawer.isVisible().catch(() => false)) {
        await page.keyboard.press("Escape").catch(() => {});
        const closeBtn = page.locator(SELECTORS.classes.closeDrawerButton).first();
        if (await closeBtn.isVisible().catch(() => false)) {
          await closeBtn.click().catch(() => {});
        }
        await page.waitForTimeout(500);
      }

      const url = page.url();
      const { hostname, pathname } = parseUrlParts(url);
      if (
        !options?.testPage &&
        (!hostname ||
          isLoginHostOrPath(url, "lms.mindx.edu.vn") ||
          pathname.includes("/dashboard") ||
          (!pathname.includes("/class") && !pathname.includes("/classes")))
      ) {
        const baseLmsUrl = config.lmsUrl
          .replace(/\/+$/, "")
          .replace(/\/(admin\/)?(classes|class|dashboard)$/i, "");
        const navResponsePromise = page
          .waitForResponse(
            (res) =>
              (res.url().includes("lms-api.mindx.edu.vn") ||
                res.url().includes("graphql") ||
                res.url().includes("/classes")) &&
              res.request().method() !== "OPTIONS",
            { timeout: 12000 }
          )
          .catch(() => null);
        await page
          .goto(`${baseLmsUrl}/admin/classes`, {
            waitUntil: "domcontentloaded",
            timeout: 25000,
          })
          .catch(() => {});
        const navApiRes = await navResponsePromise;
        if (!navApiRes) {
          throw new Error("Hết thời gian chờ phản hồi API bảng Lớp học trên LMS.");
        }
        if (navApiRes.status() < 200 || navApiRes.status() >= 300) {
          throw new Error(
            `API bảng Lớp học LMS trả về lỗi HTTP ${navApiRes.status()}.`
          );
        }
      }

      await interceptor.dismissForbiddenToast();

      // F11 Guard: Search for classCode in the search input on /admin/classes and strictly verify the class-search API response
      const searchInput = page.locator(SELECTORS.classes.searchInput).first();
      const isSearchVisible = await searchInput.isVisible().catch(() => false);
      if (!isSearchVisible) {
        throw new Error(
          "Không tìm thấy ô tìm kiếm lớp học trên trang /admin/classes của LMS."
        );
      }

      const searchApiPromise = page
        .waitForResponse(
          (res) =>
            isLmsClassSearchRequestForCode(
              res.url(),
              res.request().method(),
              String(res.request().postData() || ""),
              classCode
            ),
          { timeout: options?.searchTimeoutMs ?? 10000 }
        )
        .catch(() => null);

      await searchInput.click({ force: true }).catch(() => {});
      await searchInput.fill("");
      await searchInput.fill(classCode);
      await searchInput.press("Enter").catch(() => {});
      await page.keyboard.press("Enter").catch(() => {});

      const searchApiRes = await searchApiPromise;
      if (!searchApiRes) {
        throw new Error(
          `Hết thời gian chờ phản hồi API tìm kiếm lớp ${classCode} trên MindX LMS.`
        );
      }
      if (searchApiRes.status() < 200 || searchApiRes.status() >= 300) {
        throw new Error(
          `API tìm kiếm lớp ${classCode} trên LMS trả về lỗi HTTP ${searchApiRes.status()}.`
        );
      }
      const searchJson = await searchApiRes.json().catch(() => null);
      if (
        searchJson &&
        Array.isArray(searchJson.errors) &&
        searchJson.errors.length > 0
      ) {
        throw new Error(
          `API GraphQL tìm kiếm lớp ${classCode} trả về lỗi: ${
            searchJson.errors[0]?.message || "GraphQL Error"
          }`
        );
      }
      if (!doesLmsClassSearchPayloadMatchCode(searchJson, classCode)) {
        throw new Error(
          `Phản hồi API tìm kiếm lớp trên LMS không chứa mã lớp chính xác ${classCode}.`
        );
      }
      await page.waitForTimeout(400);

      await interceptor.dismissForbiddenToast();

      const rowMatch = (await page.evaluate(`(() => {
        const targetCode = ${JSON.stringify(classCode)};
        const trs = Array.from(document.querySelectorAll("table tbody tr"));
        for (const tr of trs) {
          if (tr.closest('[aria-labelledby="class-detail"], .MuiDrawer-paperAnchorRight')) {
            continue;
          }
          const tds = Array.from(tr.querySelectorAll("td")).map((td) =>
            (td.innerText || td.textContent || "").replace(/\\s+/g, " ").trim()
          );
          if (tds.length < 2) continue;
          const matchesTarget = tds.some((c) => c.toUpperCase() === targetCode);
          if (!matchesTarget) continue;

          const courseName = (tds[2] || "").trim();
          const center = (tds[3] || "").trim();
          const dateMatches = [];
          for (const cell of tds) {
            const matches =
              cell.match(
                /\\b(?:\\d{1,2}[\\/\\-]\\d{1,2}[\\/\\-]\\d{2,4}|\\d{4}[\\/\\-]\\d{1,2}[\\/\\-]\\d{1,2})\\b/g
              ) || [];
            for (const m of matches) {
              dateMatches.push(m);
            }
          }
          return {
            found: true,
            courseName,
            center,
            rawStart: dateMatches.length >= 2 ? dateMatches[0] : "",
            rawEnd: dateMatches.length > 0 ? dateMatches[dateMatches.length - 1] : "",
          };
        }
        return { found: false, courseName: "", center: "", rawStart: "", rawEnd: "" };
      })()`)) as {
        found: boolean;
        courseName: string;
        center: string;
        rawStart: string;
        rawEnd: string;
      };

      if (rowMatch.found && rowMatch.rawStart && rowMatch.rawEnd) {
        const startMs = parseClassDateToEndOfDayMs(rowMatch.rawStart);
        const endMs = parseClassDateToEndOfDayMs(rowMatch.rawEnd);
        const startDateDmy = startMs !== null ? formatMsToDdMmYyyy(startMs) : "";
        const endDateDmy = endMs !== null ? formatMsToDdMmYyyy(endMs) : "";
        const startDateIso = startMs !== null ? formatMsToIsoYmd(startMs) : "";
        const endDateIso = endMs !== null ? formatMsToIsoYmd(endMs) : "";

        if (!startDateIso || !endDateIso) {
          throw new Error(
            `Dòng lớp ${classCode} trên LMS thiếu ngày Bắt đầu hoặc Kết thúc hợp lệ (${rowMatch.rawStart} - ${rowMatch.rawEnd}).`
          );
        }

        // Persist into running_classes.json cache
        const existingList = getRunningClasses();
        const idx = existingList.findIndex(
          (c) => String(c.classCode || "").trim().toUpperCase() === classCode
        );
        const nowIso = new Date().toISOString();
        if (idx >= 0) {
          existingList[idx] = {
            ...existingList[idx],
            courseName: rowMatch.courseName || existingList[idx].courseName,
            center: rowMatch.center || existingList[idx].center,
            startDate: startDateDmy,
            endDate: endDateDmy,
            updatedAt: nowIso,
          };
        } else {
          existingList.unshift({
            classCode,
            courseName: rowMatch.courseName,
            center: rowMatch.center,
            status: "Running",
            startDate: startDateDmy,
            endDate: endDateDmy,
            updatedAt: nowIso,
          });
        }
        saveRunningClasses(existingList);

        jobLogRepo.add({
          jobId,
          jobType: "SYNC_CLASS",
          classId: classCode,
          level: "SUCCESS",
          message: `Đã lấy ngày khóa học lớp ${classCode} trực tiếp từ LMS: Bắt đầu ${startDateDmy} - Kết thúc ${endDateDmy}.`,
        });

        return {
          success: true,
          classCode,
          courseName: rowMatch.courseName,
          startDateIso,
          endDateIso,
          startDateDmy,
          endDateDmy,
          source: "LMS_LIVE",
        };
      }

      throw new Error(
        `Không tìm thấy dòng lớp ${classCode} hoặc cột ngày Bắt đầu / Kết thúc trên bảng Lớp học LMS.`
      );
    } catch (err: any) {
      const errMsg = err instanceof Error ? err.message : String(err);
      jobLogRepo.add({
        jobId,
        jobType: "SYNC_CLASS",
        classId: classCode,
        level: "ERROR",
        message: `Lỗi lấy ngày lớp ${classCode} từ LMS: ${errMsg}`,
      });
      return {
        success: false,
        classCode,
        courseName: "",
        startDateIso: "",
        endDateIso: "",
        startDateDmy: "",
        endDateDmy: "",
        source: "NONE",
        error: errMsg,
      };
    }
  }

  /**
   * Resolves the MindX LMS backend `lmsClassId` (ObjectId) for a given `classCode`
   * using local cache first, then live Playwright lookup:
   *   Tier 0: Currently open class Drawer URL/payload matching `classCode`
   *   Tier 1: `/admin/classes` table search input -> GraphQL/REST API JSON `id`
   *   Tier 2: Open class Drawer via `LmsHelpers.openClassDrawer` -> `GetClassById` / URL `?id=`
   */
  public static async resolveLmsClassId(
    rawClassCode: string,
    options?: {
      testPage?: Page;
      skipAuth?: boolean;
      searchTimeoutMs?: number;
      persistToConfig?: boolean;
      forcePlaywright?: boolean;
    }
  ): Promise<{
    success: boolean;
    classCode: string;
    lmsClassId: string;
    source: "CACHE" | "LMS_DRAWER_URL" | "LMS_SEARCH_API" | "LMS_DRAWER";
    error?: string;
  }> {
    const classCode = String(rawClassCode || "").trim().toUpperCase();
    if (!isValidLmsClassCode(classCode)) {
      return {
        success: false,
        classCode,
        lmsClassId: "",
        source: "CACHE",
        error: "Mã lớp (classCode) không hợp lệ.",
      };
    }

    const cached = resolveKnownLmsClassId(classCode);
    if (
      cached.lmsClassId &&
      isValidLmsClassObjectId(cached.lmsClassId) &&
      cached.lmsClassId.toUpperCase() !== classCode
    ) {
      return {
        success: true,
        classCode,
        lmsClassId: cached.lmsClassId,
        source: "CACHE",
      };
    }

    const jobId = `resolve_lms_id_${classCode}_${Date.now()}`;
    jobLogRepo.add({
      jobId,
      jobType: "SYNC_CLASS",
      classId: classCode,
      level: "INFO",
      message: `Đang lấy đường dẫn LMS trực tiếp của lớp ${classCode}...`,
    });

    const persistIfAllowed = (resolvedId: string) => {
      if (
        options?.persistToConfig !== false &&
        !options?.testPage &&
        !/^(TEST|AUDIT|R\d+|CLASS_|SYNTH)/i.test(classCode)
      ) {
        try {
          saveLmsClassIdMapping(classCode, resolvedId);
        } catch {}
      }
    };

    if (
      safeIsLmsApiReadEnabled({
        forcePlaywright: options?.forcePlaywright,
        testPage: options?.testPage,
      }) &&
      typeof _lmsHttpClient?.findClassByCode === "function"
    ) {
      try {
        safeEnsureQueueNotStoppedSync();
        const clsItem = await _lmsHttpClient.findClassByCode("TEACHER", classCode);
        const apiId = String(clsItem?.id ?? clsItem?._id ?? "").trim();
        if (apiId && isValidLmsClassObjectId(apiId) && apiId.toUpperCase() !== classCode) {
          persistIfAllowed(apiId);
          jobLogRepo.add({
            jobId,
            jobType: "SYNC_CLASS",
            classId: classCode,
            level: "SUCCESS",
            message: `Đã lấy ID lớp ${classCode} qua API thuần (${apiId}).`,
          });
          return {
            success: true,
            classCode,
            lmsClassId: apiId,
            source: "LMS_SEARCH_API",
          };
        }
        throw new Error(`Không tìm thấy ID lớp ${classCode} từ GraphQL classes.`);
      } catch (apiErr: unknown) {
        if (
          safeIsQueueStoppedErrorSync(apiErr) ||
          safeIsLmsAuthFailureErrorSync(apiErr) ||
          safeIsLmsTransientAuthErrorSync(apiErr)
        ) {
          const stopMsg = safeRedactSecretsSync(apiErr);
          jobLogRepo.add({
            jobId,
            jobType: "SYNC_CLASS",
            classId: classCode,
            level: "ERROR",
            message: safeIsQueueStoppedErrorSync(apiErr)
              ? `Đã dừng lấy ID lớp ${classCode} do Stop Bot: ${stopMsg}`
              : safeIsLmsTransientAuthErrorSync(apiErr)
                ? `Lỗi kết nối xác thực LMS tạm thời khi lấy ID lớp ${classCode}: ${stopMsg}`
                : `Lỗi xác thực LMS khi lấy ID lớp ${classCode}: ${stopMsg}`,
          });
          return {
            success: false,
            classCode,
            lmsClassId: "",
            source: "LMS_SEARCH_API",
            error: stopMsg,
          };
        }
        jobLogRepo.add({
          jobId,
          jobType: "SYNC_CLASS",
          classId: classCode,
          level: "WARN",
          message: `Lấy ID lớp ${classCode} qua API thuần thất bại (${safeRedactSecretsSync(
            apiErr
          )}), tự động lùi về Playwright.`,
        });
      }
    }

    const page =
      options?.testPage ??
      (await (async () => {
        const browserManager = BrowserManager.getInstance();
        return typeof browserManager.getPage === "function"
          ? await browserManager.getPage()
          : (await browserManager.getContext()).pages()[0] ||
              (await (await browserManager.getContext()).newPage());
      })());
    const interceptor = createNetworkInterceptor(page);

    let capturedDrawerGqlId: string | null = null;
    const pendingDrawerGqlTasks = new Set<Promise<void>>();
    const onDrawerResponse = (res: any) => {
      try {
        const resUrl = typeof res?.url === "function" ? res.url() : "";
        const reqObj = typeof res?.request === "function" ? res.request() : null;
        if (!resUrl.includes("mindx.edu.vn") || !reqObj) return;
        if (typeof reqObj.method === "function" && reqObj.method() !== "POST") return;
        let reqBody: any;
        try {
          reqBody = reqObj.postDataJSON?.();
        } catch {
          return;
        }
        if (reqBody?.operationName !== "GetClassById") return;

        const task = (async () => {
          try {
            const status = typeof res.status === "function" ? res.status() : 200;
            if (status < 200 || status >= 300) return;
            const resJson = await res.json();
            if (resJson && Array.isArray(resJson.errors) && resJson.errors.length > 0) return;
            const clsPayload =
              resJson?.data?.classesById ||
              resJson?.data?.class ||
              resJson?.data?.getClassById;
            if (!clsPayload || typeof clsPayload !== "object") return;
            const payloadCode = String(
              clsPayload.name || clsPayload.code || clsPayload.classCode || ""
            )
              .trim()
              .toUpperCase();
            if (payloadCode && payloadCode !== classCode) return;
            const rawId = String(clsPayload.id ?? clsPayload._id ?? "").trim();
            if (
              isValidLmsClassObjectId(rawId) &&
              rawId.toUpperCase() !== classCode
            ) {
              capturedDrawerGqlId = rawId;
            }
          } catch {}
        })();
        pendingDrawerGqlTasks.add(task);
        task.finally(() => {
          pendingDrawerGqlTasks.delete(task);
        });
      } catch {}
    };

    try {
      if (!options?.skipAuth && !options?.testPage) {
        await authService.ensureAuthenticated("LMS");
      }

      await interceptor.dismissForbiddenToast();

      const escapedTarget = classCode.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const exactCodeBoundary = new RegExp(
        `(^|[^a-zA-Z0-9_-])${escapedTarget}([^a-zA-Z0-9_-]|$)`,
        "i"
      );

      // Tier 0: Check if the target class Drawer is already open with `?id=...` in URL
      const existingDrawer = page
        .locator('div[aria-labelledby="class-detail"], .MuiDrawer-paperAnchorRight')
        .first();
      if (await existingDrawer.isVisible().catch(() => false)) {
        const existingText = await existingDrawer.innerText().catch(() => "");
        if (exactCodeBoundary.test(existingText)) {
          const urlId = extractLmsClassIdFromDrawerUrl(
            typeof page.url === "function" ? page.url() : ""
          );
          if (urlId && urlId.toUpperCase() !== classCode) {
            persistIfAllowed(urlId);
            jobLogRepo.add({
              jobId,
              jobType: "SYNC_CLASS",
              classId: classCode,
              level: "SUCCESS",
              message: `Đã lấy ID lớp ${classCode} từ Drawer LMS đang mở.`,
            });
            return {
              success: true,
              classCode,
              lmsClassId: urlId,
              source: "LMS_DRAWER_URL",
            };
          }
        }

        // Close open drawer so the `/admin/classes` search input is accessible
        const backBtn = existingDrawer.locator('button:has-text("Back")').first();
        if (await backBtn.isVisible().catch(() => false)) {
          await backBtn.click({ force: true }).catch(() => {});
        } else {
          await page.keyboard.press("Escape").catch(() => {});
          const closeBtn = page.locator(SELECTORS.classes.closeDrawerButton).first();
          if (await closeBtn.isVisible().catch(() => false)) {
            await closeBtn.click({ force: true }).catch(() => {});
          }
        }
        await page.waitForTimeout(500);
      }

      const currentUrl = typeof page.url === "function" ? page.url() : "";
      const { hostname, pathname } = parseUrlParts(currentUrl);
      if (
        !options?.testPage &&
        (!hostname ||
          isLoginHostOrPath(currentUrl, "lms.mindx.edu.vn") ||
          pathname.includes("/dashboard") ||
          (!pathname.includes("/class") && !pathname.includes("/classes")))
      ) {
        const baseLmsUrl = config.lmsUrl
          .replace(/\/+$/, "")
          .replace(/\/(admin\/)?(classes|class|dashboard)$/i, "");
        await page
          .goto(`${baseLmsUrl}/admin/classes`, {
            waitUntil: "domcontentloaded",
            timeout: 25000,
          })
          .catch(() => {});
        await page
          .locator(SELECTORS.classes.searchInput)
          .first()
          .waitFor({ state: "visible", timeout: 8000 })
          .catch(() => {});
      }

      await interceptor.dismissForbiddenToast();

      // Tier 1: Fast Search API lookup without needing to render full student/slot tabs
      const searchInput = page.locator(SELECTORS.classes.searchInput).first();
      const isSearchVisible = await searchInput.isVisible().catch(() => false);
      if (isSearchVisible) {
        const searchApiPromise = page
          .waitForResponse(
            (res) =>
              isLmsClassSearchRequestForCode(
                res.url(),
                res.request().method(),
                String(res.request().postData() || ""),
                classCode
              ),
            { timeout: options?.searchTimeoutMs ?? 8000 }
          )
          .catch(() => null);

        await searchInput.click({ force: true }).catch(() => {});
        await searchInput.fill("");
        await searchInput.fill(classCode);
        await searchInput.press("Enter").catch(() => {});
        await page.keyboard.press("Enter").catch(() => {});

        const searchApiRes = await searchApiPromise;
        if (
          searchApiRes &&
          searchApiRes.status() >= 200 &&
          searchApiRes.status() < 300
        ) {
          const searchJson = await searchApiRes.json().catch(() => null);
          const apiId = extractLmsClassIdFromSearchPayload(searchJson, classCode);
          if (apiId && apiId.toUpperCase() !== classCode) {
            persistIfAllowed(apiId);
            jobLogRepo.add({
              jobId,
              jobType: "SYNC_CLASS",
              classId: classCode,
              level: "SUCCESS",
              message: `Đã lấy ID lớp ${classCode} trực tiếp từ API tìm kiếm LMS.`,
            });
            return {
              success: true,
              classCode,
              lmsClassId: apiId,
              source: "LMS_SEARCH_API",
            };
          }
        }
      }

      // Tier 2 Fallback: Open the class Drawer and capture GetClassById / URL `?id=`
      if (typeof (page as any)?.on === "function") {
        (page as any).on("response", onDrawerResponse);
      }

      await LmsHelpers.openClassDrawer(page, classCode);
      if (pendingDrawerGqlTasks.size > 0) {
        await Promise.allSettled(Array.from(pendingDrawerGqlTasks));
      } else {
        await page.waitForTimeout(400);
        if (pendingDrawerGqlTasks.size > 0) {
          await Promise.allSettled(Array.from(pendingDrawerGqlTasks));
        }
      }

      const fallbackUrlId = extractLmsClassIdFromDrawerUrl(
        typeof page.url === "function" ? page.url() : ""
      );
      const drawerId =
        capturedDrawerGqlId ||
        (fallbackUrlId && fallbackUrlId.toUpperCase() !== classCode
          ? fallbackUrlId
          : null);

      if (drawerId) {
        persistIfAllowed(drawerId);
        jobLogRepo.add({
          jobId,
          jobType: "SYNC_CLASS",
          classId: classCode,
          level: "SUCCESS",
          message: `Đã lấy ID lớp ${classCode} từ Drawer chi tiết trên LMS.`,
        });
        return {
          success: true,
          classCode,
          lmsClassId: drawerId,
          source: "LMS_DRAWER",
        };
      }

      throw new Error(
        `Không tìm thấy ID lớp ${classCode} từ phản hồi API hoặc Drawer của MindX LMS.`
      );
    } catch (err: any) {
      const errMsg = err instanceof Error ? err.message : String(err);
      jobLogRepo.add({
        jobId,
        jobType: "SYNC_CLASS",
        classId: classCode,
        level: "ERROR",
        message: `Lỗi lấy đường dẫn LMS lớp ${classCode}: ${errMsg}`,
      });
      return {
        success: false,
        classCode,
        lmsClassId: "",
        source: "LMS_DRAWER",
        error: errMsg,
      };
    } finally {
      if (typeof (page as any)?.off === "function") {
        try {
          (page as any).off("response", onDrawerResponse);
        } catch {}
      }
    }
  }
}
