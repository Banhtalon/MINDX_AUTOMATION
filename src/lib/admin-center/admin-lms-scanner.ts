import crypto from "node:crypto";
import type { Page } from "playwright";
import {
  config,
  getDynamicAdminConfig,
  getDynamicSmtpAndEmailConfig,
  maskSmtpHost,
} from "../config";
import {
  adminCenterRepo,
  getDb,
  isLegoRoboticsClassCode,
  isRoboticsClassCode,
  jobLogRepo,
  normalizeDateToIsoYmd,
  type AdminCenterClassRecord,
  type StudentRecord,
} from "../db/sqlite";
import { checkOutboundDispatchGuard } from "../db/sqlite-backup";
import { buildLmsClassCommentsUrl, isValidLmsClassCode } from "../lms/lms-class-url";
import {
  LMS_FIND_ALL_STUDENT_WORKS_MINIMAL_QUERY,
  LMS_FIND_ALL_STUDENT_WORKS_QUERY,
  LMS_FIND_STUDENT_LETTERS_BY_CLASS_QUERY,
} from "../lms/lms-graphql-queries";
import {
  isLmsApiReadEnabled,
  isLmsAuthFailureError,
  isLmsTokenBootstrapRequiredError,
  isLmsTransientAuthError,
  isQueueStoppedError,
  lmsHttpClient,
  paceLmsBatchRequest,
  type LmsTeachersDirectoryResult,
} from "../lms/lms-http-client";
import {
  AuthService,
  authService,
  extractIdentityFromMindxCookies,
} from "../playwright/auth";
import { LmsHelpers } from "../playwright/lms-helpers";
import { createNetworkInterceptor } from "../playwright/network-interceptor";
import { isLmsSubmittedStatus, ScoreScraper } from "../playwright/scrape-scores";
import { SELECTORS } from "../playwright/selectors";
import type { RemoteTeachingScoreRow } from "../playwright/teaching-report-card-sync";
import {
  redactEmailAddresses,
  redactSecrets,
  sanitizeErrorMessage,
} from "../security/secret-redactor";
import {
  isConfirmedRunningStatus,
  ONE_DAY_MS,
  parseClassDateToEndOfDayMs,
  parseSlotOrClassDateToEndOfDayMs,
} from "../playwright/sync-class";
import { taskQueue } from "../queue/task-queue";
import { getStandardFiveTasksForClass } from "../gemini/teaching-project-generator";
import { computeClassReportCard } from "../report-card/report-card-calculator";
import { mapSessionToTeachingProgressMilestone } from "../teaching/session-progress-mapper";
import { ensureQueueNotStopped } from "../teaching/teaching-http-client";
import {
  isRemoteStudentInactive,
  normalizeVietnameseName,
  normalizeVietnameseNamePreserveTones,
} from "../utils/vietnamese-match";
import {
  cleanTeacherPlaceholder,
  fetchAdminTeachingOverviewPages,
  fetchTeachingClassDetailsBatch,
  isCompletedOrCancelledMakeupStatus,
  isMakeupCancelledStatus,
  isMakeupCompletedStatus,
  isTeachingCheckLateOrMissing,
  type AdminTeachingHttpFetcherDeps,
  type TeachingBcnbWeekVerificationSummary,
  type TeachingChannelComplianceState,
  type TeachingCheckNhanXetEntry,
  type TeachingHocBuEntry,
  type TeachingPerClassDetail,
  type TeachingScheduleClassEntry,
} from "./admin-teaching-scraper";
import {
  ADMIN_REPORT_RULE_VERSION,
  buildImmutableSnapshotPayload,
  computeAdminDeltaReport,
  parseSnapshotRecordToDto,
} from "./admin-report-builder";
import {
  isTaRoleNameStrict,
  isTeacherPlaceholderName,
  resolveTeacherIdentity3Tier,
  sanitizeWorkEmailStrict,
} from "./admin-teacher-identity";
import { buildInstructorSummariesAndCampusText } from "./admin-zalo-reminder";
import { getAdminAutoSyncStatus } from "./admin-auto-sync-scheduler";
import { isEmailAuditActivelySendingInProcess } from "./admin-email-service";
import type {
  AdminBlockType,
  AdminBtvnCodingSummary,
  AdminBtvnSyncSeverity,
  AdminCenterOverviewResponse,
  AdminClassRowDto,
  AdminEarlyWarningItem,
  AdminEmailAuditSummaryDto,
  AdminEmailConfigPublicStatusDto,
  AdminOverviewKpis,
  AdminScanProgressState,
  AdminSnapshotSourceCompleteness,
  AdminSpckAuditSummary,
  AdminSpckSlotAuditItem,
  AdminSpckTeachingTasksSummary,
  AdminTeacherDirectoryStatusDto,
  AdminTeacherIdentityLinkDto,
  AdminTeacherPresenceState,
  AdminTeacherResponsibleRole,
  AdminTeachingChannelState,
  AdminWeeklyCheckpointAlert,
  AdminWeeklyOpsSummary,
} from "./admin-types";

export type AdminScanScope =
  | "ALL"
  | "CODING_ONLY"
  | "SINGLE_CLASS"
  | "TEACHING_ONLY";

export function normalizeAdminDateToIsoYmd(rawDate: unknown): string {
  if (typeof rawDate === "number" && Number.isFinite(rawDate) && rawDate > 0) {
    const ms = rawDate > 1e12 ? rawDate : rawDate * 1000;
    const vn = new Date(ms + 7 * 60 * 60 * 1000);
    if (Number.isFinite(vn.getTime())) {
      const y = String(vn.getUTCFullYear()).padStart(4, "0");
      const m = String(vn.getUTCMonth() + 1).padStart(2, "0");
      const d = String(vn.getUTCDate()).padStart(2, "0");
      return normalizeDateToIsoYmd(`${y}-${m}-${d}`);
    }
    return "";
  }
  const text = String(rawDate ?? "").trim();
  if (!text || text === "0000-00-00") return "";
  if (/^\d{10,13}$/.test(text)) {
    return normalizeAdminDateToIsoYmd(Number(text));
  }
  const fromSqlite = normalizeDateToIsoYmd(text);
  if (fromSqlite) return fromSqlite;
  const parsedMs = Date.parse(text);
  if (Number.isFinite(parsedMs)) {
    const vn = new Date(parsedMs + 7 * 60 * 60 * 1000);
    if (Number.isFinite(vn.getTime())) {
      const y = String(vn.getUTCFullYear()).padStart(4, "0");
      const m = String(vn.getUTCMonth() + 1).padStart(2, "0");
      const d = String(vn.getUTCDate()).padStart(2, "0");
      return normalizeDateToIsoYmd(`${y}-${m}-${d}`);
    }
  }
  return "";
}

export function isAdminFinishedClassWithinGraceWindow(
  rawEndDate: unknown,
  graceDays: number = 14,
  nowMs: number = Date.now()
): boolean {
  const iso = normalizeAdminDateToIsoYmd(rawEndDate);
  if (!iso) return false;
  const endOfDayMs = parseClassDateToEndOfDayMs(iso);
  if (endOfDayMs === null) return false;
  const diffMs = nowMs - endOfDayMs;
  return diffMs <= graceDays * ONE_DAY_MS && diffMs >= -14 * ONE_DAY_MS;
}

/**
 * PTB & CSB courses are exempt from Demo / SPCK on MindX LHP curriculum.
 */
export function isAdminSpckExemptClass(
  classCode?: string | null,
  courseName?: string | null
): boolean {
  const combined = `${String(classCode || "")} ${String(courseName || "")}`.toUpperCase();
  if (!combined.trim()) return false;
  return /(?:^|[-_\s])(PTB|CSB)(?:\d|$|[-_\s])/i.test(combined);
}

const globalScanState = globalThis as unknown as {
  __mindxAdminScanProgress?: AdminScanProgressState;
};

function initProgressState(): AdminScanProgressState {
  if (!globalScanState.__mindxAdminScanProgress) {
    globalScanState.__mindxAdminScanProgress = {
      isRunning: false,
      runId: null,
      scanScope: null,
      totalClasses: 0,
      scannedClasses: 0,
      currentClassCode: null,
      stopAfterCurrentRequested: false,
      lastError: null,
      startedAt: null,
      finishedAt: null,
    };
  }
  return globalScanState.__mindxAdminScanProgress;
}

export function getAdminScanProgressState(): AdminScanProgressState {
  return { ...initProgressState() };
}

export function requestStopAdminScanAfterCurrent(): AdminScanProgressState {
  const state = initProgressState();
  if (state.isRunning) {
    state.stopAfterCurrentRequested = true;
  }
  return { ...state };
}

export function resetAdminScanProgressForTest(): void {
  const state = initProgressState();
  Object.assign(state, {
    isRunning: false,
    runId: null,
    scanScope: null,
    totalClasses: 0,
    scannedClasses: 0,
    currentClassCode: null,
    stopAfterCurrentRequested: false,
    lastError: null,
    startedAt: null,
    finishedAt: null,
  });
}

export function mapSessionToCompletedTaskMilestoneCount(
  sessionNumber: number
): number {
  return mapSessionToTeachingProgressMilestone(sessionNumber).milestoneTaskCount;
}

export function mapSessionToTargetProgressPercent(
  sessionNumber: number
): number {
  return mapSessionToTeachingProgressMilestone(sessionNumber).targetPercent;
}

function stripHtmlPlain(raw: unknown): string {
  return String(raw ?? "")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function normalizeAttendanceTag(raw: unknown): "PRESENT" | "ABSENT" | "UNMARKED" {
  const up = String(raw ?? "").trim().toUpperCase();
  if (!up) return "UNMARKED";
  if (
    up.includes("ATTEND") ||
    up.includes("PRESENT") ||
    up.includes("LATE") ||
    up === "ON_TIME" ||
    up.includes("CÓ MẶT") ||
    up.includes("ĐI HỌC") ||
    up.includes("MUỘN")
  ) {
    return "PRESENT";
  }
  if (
    up.includes("ABSENT") ||
    up.includes("EXCUS") ||
    up.includes("OFF") ||
    up.includes("VẮNG") ||
    up.includes("NGHỈ") ||
    up.includes("PHÉP")
  ) {
    return "ABSENT";
  }
  return "UNMARKED";
}

function parseSlotTimeMs(rawDate: unknown): number | null {
  const text = String(rawDate ?? "").trim();
  if (!text) return null;
  const parsed = Date.parse(text);
  if (Number.isFinite(parsed)) return parsed;
  return parseClassDateToEndOfDayMs(text);
}

function parseTimestampAssumeVnIfNaive(rawText: string): number | null {
  const s = String(rawText || "").trim();
  if (!s) return null;
  const hasExplicitTz = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(s);
  const normalized = hasExplicitTz
    ? s.replace(/([+-]\d{2})(\d{2})$/, "$1:$2")
    : /^\d{4}-\d{2}-\d{2}[T\s]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/.test(s)
    ? `${s.replace(" ", "T")}+07:00`
    : s;
  const ms = Date.parse(normalized);
  return Number.isFinite(ms) ? ms : null;
}

function isVnWallClockMidnight(ms: number): boolean {
  const vn = new Date(ms + 7 * 60 * 60 * 1000);
  return (
    vn.getUTCHours() === 0 &&
    vn.getUTCMinutes() === 0 &&
    vn.getUTCSeconds() === 0
  );
}

/**
 * Determines whether a scheduled LMS slot has actually started/passed by `nowMs` (Asia/Ho_Chi_Minh UTC+7),
 * WITHOUT any artificial +6h ahead-of-time inflation so same-day evening slots (e.g. 18:00-20:00) do not
 * appear as occurred earlier in the day.
 */
export function hasLmsSlotTimePassed(
  slot: any,
  nowMs: number = Date.now(),
  fallbackTimeSlot?: string | null
): boolean {
  const rawStart = String(slot?.startTime || "").trim();
  const rawEnd = String(slot?.endTime || "").trim();

  // Check explicit start timestamp only when it carries a real non-midnight VN time
  if (rawStart && /T\d{2}:\d{2}/i.test(rawStart)) {
    const startMs = parseTimestampAssumeVnIfNaive(rawStart);
    if (startMs !== null && !isVnWallClockMidnight(startMs)) {
      return startMs <= nowMs;
    }
  }

  const ymd = normalizeAdminDateToIsoYmd(slot?.date || rawStart || rawEnd);
  if (!ymd) return false;

  const isBareTime = (v: string) => /^\d{1,2}:\d{2}(?:\s*[-–]\s*\d{1,2}:\d{2})?$/.test(v);
  const timeSource = String(
    slot?.timeRange ||
      slot?.timeSlot ||
      (isBareTime(rawStart) ? rawStart : "") ||
      fallbackTimeSlot ||
      (isBareTime(rawEnd) ? rawEnd : "") ||
      ""
  ).trim();
  const timeMatch = timeSource.match(/\b(\d{1,2}):(\d{2})\b/);
  if (timeMatch) {
    const hh = String(Math.min(23, Math.max(0, Number(timeMatch[1])))).padStart(2, "0");
    const mm = String(Math.min(59, Math.max(0, Number(timeMatch[2])))).padStart(2, "0");
    const slotStartMs = Date.parse(`${ymd}T${hh}:${mm}:00+07:00`);
    if (Number.isFinite(slotStartMs)) {
      return slotStartMs <= nowMs;
    }
  }

  if (rawEnd && /T\d{2}:\d{2}/i.test(rawEnd)) {
    const endMs = parseTimestampAssumeVnIfNaive(rawEnd);
    if (endMs !== null && !isVnWallClockMidnight(endMs)) {
      return endMs <= nowMs;
    }
  }

  const endOfDayMs = Date.parse(`${ymd}T23:59:59.999+07:00`);
  if (Number.isFinite(endOfDayMs)) {
    return endOfDayMs <= nowMs;
  }
  const parsed = parseSlotTimeMs(slot?.date || rawStart || rawEnd);
  return parsed !== null && parsed <= nowMs;
}

/**
 * Option B: Detects unstarted / `PENDING` / opening classes that have not conducted Session 1 yet,
 * so they remain hidden on `/admin-center` until the first session actually begins.
 */
export function isAdminUnstartedOrPendingClass(params: {
  status?: string | null;
  currentSessionNumber?: number | null;
  hasSlots?: boolean;
}): boolean {
  const statusStr = String(params.status || "").trim();
  if (/\b(?:PENDING|UPCOMING|NOT_STARTED|OPENING|WAITING|PREPARING|NEW|DRAFT)\b/i.test(statusStr)) {
    return true;
  }
  const isFinished = /FINISH|CLOSED|END|COMPLETED|DONE/i.test(statusStr);
  if (!isFinished && params.hasSlots !== false && Number(params.currentSessionNumber ?? 0) <= 0) {
    return true;
  }
  return false;
}

function hasValidStudentLetterRecord(letter: any): boolean {
  if (!letter || typeof letter !== "object") return false;
  const macros: Array<{ key?: string; value?: string }> = Array.isArray(letter.macros)
    ? letter.macros
    : [];
  const getMacro = (...keys: string[]) => {
    for (const k of keys) {
      const val = stripHtmlPlain(
        macros.find((m) => String(m?.key || "").trim() === k)?.value || ""
      );
      if (val) return val;
    }
    return "";
  };
  const p1 = getMacro("@learnedFromMindx", "learned_from_mindx");
  const p2 = getMacro("@suggestionsFromMindx", "suggestions_from_mindx");
  const p3 = getMacro("@futureDirection", "future_direction");
  if (p1.length >= 5 && p2.length >= 5 && p3.length >= 5) {
    return true;
  }
  const plainContent = stripHtmlPlain(letter.approvedContent || letter.content || "");
  return plainContent.length >= 60 && hasThreePartMindxComment(plainContent);
}

function hasThreePartMindxComment(text: string): boolean {
  const plain = stripHtmlPlain(text).toLowerCase();
  if (!plain) return false;
  const hasPart1 =
    /điểm\s*mạnh|ưu\s*điểm|học\s*được|kiến\s*thức|nắm\s*vững|thành\s*tạo/i.test(
      plain
    );
  const hasPart2 =
    /cần\s*cải\s*thiện|điểm\s*yếu|hạn\s*chế|lưu\s*ý|cần\s*chú\s*ý|sản\s*phẩm|dự\s*án|spck/i.test(
      plain
    );
  const hasPart3 =
    /lời\s*khuyên|gợi\s*ý|định\s*hướng|khóa\s*(?:học\s*)?(?:tiếp\s*theo|sau)|chặng\s*đường/i.test(
      plain
    );
  return hasPart1 && hasPart2 && hasPart3;
}

export function assertMatchingLmsClassPayload(
  clsPayload: any,
  expectedClassCode: string,
  expectedLmsClassId?: string
): void {
  if (!clsPayload || typeof clsPayload !== "object") {
    throw new Error(
      `[LMS Class Mismatch] Dữ liệu lớp ${expectedClassCode} trả về rỗng.`
    );
  }
  const expCode = String(expectedClassCode || "").trim().toUpperCase();
  const actCode = String(clsPayload?.name || clsPayload?.code || "")
    .trim()
    .toUpperCase();
  if (!actCode || actCode !== expCode) {
    throw new Error(
      `[LMS Class Mismatch] Yêu cầu lớp ${expCode} nhưng LMS trả về mã lớp "${actCode || "<rỗng>"}".`
    );
  }
  const expId = String(expectedLmsClassId || "").trim();
  if (expId) {
    const actId = String(clsPayload?.id || clsPayload?._id || "").trim();
    if (!actId || actId !== expId) {
      throw new Error(
        `[LMS Class Mismatch] Yêu cầu ID="${expId}" (${expCode}) nhưng LMS trả về ID="${actId || "<rỗng>"}".`
      );
    }
  }
}

/**
 * Shared SPCK Teaching 5-task compliance evaluator used by Admin scanner audit,
 * Read-after-Write verification, and batch AUTO class selection.
 * Requires a valid project, all 5 canonical track tasks each at exactly 20% weight
 * with non-empty descriptions and valid deadlines, total weight === 100% (no negative weights),
 * and every active student assigned while preserving valid extra 0%-weight teacher tasks.
 */
export function evaluateTeachingSpckTasksCompliance(params: {
  classCode: string;
  courseName?: string;
  endDate?: string;
  eligibleGt9: boolean;
  project: { id?: number | string | null } | null | undefined;
  tasks: Array<any>;
  activeStudentIds: number[];
}): {
  taskStatus: AdminSpckTeachingTasksSummary["taskStatus"];
  totalWeightPercent: number;
  hasNegativeWeight: boolean;
  assignedStudentIdSet: Set<number>;
  matchedStandardTaskCount: number;
} {
  const tasks = Array.isArray(params.tasks) ? params.tasks : [];
  const parseTaskWeight = (t: any): { value: number; valid: boolean } => {
    const raw = t?.weight_percent ?? t?.weightPercent;
    if (
      raw === null ||
      raw === undefined ||
      (typeof raw === "string" && raw.trim() === "")
    ) {
      return { value: 0, valid: true };
    }
    const n = Number(raw);
    if (!Number.isFinite(n) || n < 0) {
      return { value: Number.isFinite(n) ? n : 0, valid: false };
    }
    return { value: n, valid: true };
  };

  let rawWeightSum = 0;
  let hasInvalidOrNegativeWeight = false;
  for (const t of tasks) {
    const w = parseTaskWeight(t);
    if (!w.valid) {
      hasInvalidOrNegativeWeight = true;
    } else {
      rawWeightSum += w.value;
    }
  }
  const totalWeightPercent = rawWeightSum;
  const hasNegativeWeight = hasInvalidOrNegativeWeight;

  const parseAssigned = (raw: unknown): Set<number> => {
    const out = new Set<number>();
    if (Array.isArray(raw)) {
      for (const sid of raw) {
        const n = Number(sid);
        if (Number.isInteger(n) && n > 0) out.add(n);
      }
    } else if (typeof raw === "string" && raw.trim()) {
      const trimmed = raw.trim();
      if (trimmed.startsWith("[")) {
        try {
          const parsed = JSON.parse(trimmed);
          if (Array.isArray(parsed)) {
            for (const sid of parsed) {
              const n = Number(sid);
              if (Number.isInteger(n) && n > 0) out.add(n);
            }
          }
        } catch {}
      } else {
        for (const part of trimmed.split(",")) {
          const n = Number(part.trim());
          if (Number.isInteger(n) && n > 0) out.add(n);
        }
      }
    }
    return out;
  };

  const assignedStudentIdSet = new Set<number>();
  const weightedTasks: Array<{ assignedIds: Set<number> }> = [];
  for (const t of tasks) {
    const idsForTask = parseAssigned(t?.assigned_students ?? t?.assignedStudentIds);
    for (const n of idsForTask) assignedStudentIdSet.add(n);
    if ((Number(t?.weight_percent ?? t?.weightPercent) || 0) > 0) {
      weightedTasks.push({ assignedIds: idsForTask });
    }
  }

  const projectId = Number(params.project?.id);
  const hasProject = Number.isInteger(projectId) && projectId > 0;
  const isExemptCourse =
    isAdminSpckExemptClass(params.classCode, params.courseName) ||
    isLegoRoboticsClassCode(params.classCode, params.courseName);
  if (!params.eligibleGt9 && (isExemptCourse || !hasProject)) {
    return {
      taskStatus: "NOT_ELIGIBLE",
      totalWeightPercent,
      hasNegativeWeight,
      assignedStudentIdSet,
      matchedStandardTaskCount: 0,
    };
  }
  if (!hasProject) {
    return {
      taskStatus: "MISSING_PROJECT",
      totalWeightPercent,
      hasNegativeWeight,
      assignedStudentIdSet,
      matchedStandardTaskCount: 0,
    };
  }

  const standardFive = getStandardFiveTasksForClass(
    params.classCode,
    params.endDate,
    params.activeStudentIds,
    params.courseName
  );
  const claimedIndices = new Set<number>();
  const matchedTasks: Array<{ assignedIds: Set<number> }> = [];
  for (const std of standardFive.slice(0, 5)) {
    const stdName = std.taskName.trim();
    const matchIdx = tasks.findIndex((rt, idx) => {
      if (claimedIndices.has(idx)) return false;
      const rtName = String(rt?.task_name ?? rt?.taskName ?? "").trim();
      const parsedRtWeight = parseTaskWeight(rt);
      const rtDesc = String(rt?.description ?? "").trim();
      const rtDeadline = normalizeDateToIsoYmd(rt?.deadline);
      return (
        rtName === stdName &&
        parsedRtWeight.valid &&
        Math.abs(parsedRtWeight.value - 20) <= 1e-6 &&
        rtDesc.length > 0 &&
        Boolean(rtDeadline)
      );
    });
    if (matchIdx >= 0) {
      claimedIndices.add(matchIdx);
      const rt = tasks[matchIdx];
      matchedTasks.push({
        assignedIds: parseAssigned(rt?.assigned_students ?? rt?.assignedStudentIds),
      });
    }
  }

  const matchedStandardTaskCount = matchedTasks.length;
  const hasNonZeroExtraWeight = tasks.some((t, idx) => {
    if (claimedIndices.has(idx)) return false;
    const parsedExtraWeight = parseTaskWeight(t);
    return !parsedExtraWeight.valid || Math.abs(parsedExtraWeight.value) > 1e-6;
  });
  if (
    matchedStandardTaskCount < 5 ||
    Math.abs(rawWeightSum - 100) > 1e-6 ||
    hasNegativeWeight ||
    hasNonZeroExtraWeight
  ) {
    return {
      taskStatus: "INCOMPLETE_TASKS",
      totalWeightPercent,
      hasNegativeWeight,
      assignedStudentIdSet,
      matchedStandardTaskCount,
    };
  }

  const activeIds = params.activeStudentIds || [];
  if (
    activeIds.length > 0 &&
    (activeIds.some((sid) => !assignedStudentIdSet.has(sid)) ||
      matchedTasks.some((mt) => activeIds.some((sid) => !mt.assignedIds.has(sid))) ||
      weightedTasks.some((wt) => activeIds.some((sid) => !wt.assignedIds.has(sid))))
  ) {
    return {
      taskStatus: "NEEDS_STUDENT_ASSIGN",
      totalWeightPercent,
      hasNegativeWeight,
      assignedStudentIdSet,
      matchedStandardTaskCount,
    };
  }

  return {
    taskStatus: "READY",
    totalWeightPercent,
    hasNegativeWeight,
    assignedStudentIdSet,
    matchedStandardTaskCount,
  };
}

function isRealCalendarYmd(rawDate?: string | null): boolean {
  const s = String(rawDate || "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || s === "0000-00-00") return false;
  const [yStr, mStr, dStr] = s.split("-");
  const y = Number(yStr);
  const m = Number(mStr);
  const d = Number(dStr);
  if (!Number.isInteger(y) || y < 1900 || y > 2199) return false;
  if (!Number.isInteger(m) || m < 1 || m > 12) return false;
  if (!Number.isInteger(d) || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === m - 1 &&
    dt.getUTCDate() === d
  );
}

/**
 * Normalizes any calendar date or ISO timestamp (including pre-2020 sentinel dates
 * such as 1999-01-01) into Asia/Ho_Chi_Minh (UTC+7) YYYY-MM-DD for session matching.
 */
function normalizeCalendarDateForMatch(rawDate?: string | null): string {
  const s = String(rawDate || "").trim();
  if (!s || s === "0000-00-00") return "";
  if (isRealCalendarYmd(s)) return s;

  const naiveDt = s.match(
    /^(\d{4}-\d{2}-\d{2})[T\s]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/
  );
  if (naiveDt) {
    return isRealCalendarYmd(naiveDt[1]) ? naiveDt[1] : "";
  }

  const tzDt = s.match(
    /^(\d{4}-\d{2}-\d{2})T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/i
  );
  if (tzDt && isRealCalendarYmd(tzDt[1])) {
    const normalizedIso = s.replace(/([+-]\d{2})(\d{2})$/, "$1:$2");
    const ms = Date.parse(normalizedIso);
    if (Number.isFinite(ms)) {
      const vn = new Date(ms + 7 * 60 * 60 * 1000);
      const candidate = `${String(vn.getUTCFullYear()).padStart(4, "0")}-${String(
        vn.getUTCMonth() + 1
      ).padStart(2, "0")}-${String(vn.getUTCDate()).padStart(2, "0")}`;
      return isRealCalendarYmd(candidate) ? candidate : "";
    }
  }

  const dmy = s.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{2,4})$/);
  if (dmy) {
    const first = Number(dmy[1]);
    const second = Number(dmy[2]);
    const thirdRaw = dmy[3];
    if (dmy[1].length === 4 || first > 31) {
      const candidate = `${String(first).padStart(4, "0")}-${String(second).padStart(
        2,
        "0"
      )}-${String(Number(thirdRaw)).padStart(2, "0")}`;
      return isRealCalendarYmd(candidate) ? candidate : "";
    }
    const year = thirdRaw.length === 2 ? 2000 + Number(thirdRaw) : Number(thirdRaw);
    const candidate = `${String(year).padStart(4, "0")}-${String(second).padStart(
      2,
      "0"
    )}-${String(first).padStart(2, "0")}`;
    return isRealCalendarYmd(candidate) ? candidate : "";
  }
  return "";
}

function findMatchingCheckNhanXetRow(
  checkRows: TeachingCheckNhanXetEntry[],
  classCode: string,
  sessionNumber: number,
  sessionDateIso?: string
): TeachingCheckNhanXetEntry | null {
  if (!Array.isArray(checkRows) || checkRows.length === 0 || sessionNumber <= 0) {
    return null;
  }
  const normClass = classCode.trim().toUpperCase();
  const candidates = checkRows.filter(
    (r) =>
      (!r.classCode || r.classCode.trim().toUpperCase() === normClass) &&
      r.sessionNumber === sessionNumber
  );
  if (candidates.length === 0) return null;

  const rawTarget = String(sessionDateIso || "").trim();
  const targetYmd = normalizeCalendarDateForMatch(rawTarget);
  if (rawTarget && !targetYmd) {
    return null;
  }
  if (targetYmd) {
    return (
      candidates.find(
        (r) => normalizeCalendarDateForMatch(r.sessionDate) === targetYmd
      ) || null
    );
  }

  const blankDateMatches = candidates.filter(
    (r) => !String(r.sessionDate || "").trim()
  );
  return blankDateMatches.length > 0
    ? blankDateMatches[blankDateMatches.length - 1]
    : null;
}

interface PersistedWeeklyTeacherMeta {
  mainTeacherId?: string | null;
  mainTeacherUsername?: string;
  assistantTeacherId?: string | null;
  assistantTeacherUsername?: string;
  teachingInstructorUsername?: string;
  teacherSourceConflicts?: string[];
}

function normalizeTeacherAttendanceEntryStatus(
  rawStatus: unknown
): "PRESENT" | "ABSENT" | "MISSING_STATUS" {
  const s = String(rawStatus ?? "").normalize("NFC").trim().toUpperCase();
  if (!s) return "MISSING_STATUS";
  if (
    s === "PRESENT" ||
    s === "ATTENDED" ||
    s === "CHECKED_IN" ||
    s === "LATE" ||
    s === "ON_TIME" ||
    s === "TEACHED" ||
    s === "TAUGHT" ||
    s === "COMPLETED" ||
    s === "DONE" ||
    s === "CO_MAT" ||
    s === "CÓ MẶT"
  ) {
    return "PRESENT";
  }
  if (
    s === "ABSENT" ||
    s === "OFF" ||
    s === "LEAVE" ||
    s === "CANCELLED" ||
    s === "CANCELED" ||
    s === "EXCUSED" ||
    s === "NO_SHOW" ||
    s === "VANG" ||
    s === "VẮNG" ||
    s === "NGHI" ||
    s === "NGHỈ"
  ) {
    return "ABSENT";
  }
  return "MISSING_STATUS";
}

function deriveTeachingChannelState(
  explicitState: TeachingChannelComplianceState | undefined,
  statusText: string,
  bcnbVerified: boolean
): AdminTeachingChannelState {
  if (!bcnbVerified) return "UNVERIFIED";
  if (
    explicitState === "DONE" ||
    explicitState === "IN_WINDOW" ||
    explicitState === "OVERDUE" ||
    explicitState === "UNVERIFIED"
  ) {
    return explicitState;
  }
  const s = String(statusText || "").trim();
  if (!s || /chưa xác minh|không rõ|unverified/i.test(s)) return "UNVERIFIED";
  if (isTeachingCheckLateOrMissing(s)) return "OVERDUE";
  if (/đã hoàn thành|đúng hạn|hoàn thành/i.test(s)) return "DONE";
  if (/chưa/i.test(s)) return "IN_WINDOW";
  return "UNVERIFIED";
}

function isTimestampStrictlyNewer(
  latestTs: string | null | undefined,
  baselineTs: string | null | undefined
): boolean {
  const a = String(latestTs || "").trim();
  const b = String(baselineTs || "").trim();
  if (!a || !b) return false;
  const sqliteLocalRegex = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;
  if (sqliteLocalRegex.test(a) && sqliteLocalRegex.test(b)) {
    return a > b;
  }
  const toMs = (raw: string): number => {
    if (sqliteLocalRegex.test(raw)) {
      return Date.parse(raw.replace(" ", "T"));
    }
    return Date.parse(raw);
  };
  const msA = toMs(a);
  const msB = toMs(b);
  if (Number.isFinite(msA) && Number.isFinite(msB)) {
    return msA > msB;
  }
  return a > b;
}

type BtvnCellCompareResult = "MATCHED" | "MISSING" | "MISMATCHED";

function compareBtvnScoreCell(
  localRaw: number,
  localMax: number,
  localNorm5: number | null | undefined,
  remoteRow: RemoteTeachingScoreRow | undefined,
  declaredExerciseMax: number | undefined
): BtvnCellCompareResult {
  if (
    !remoteRow ||
    remoteRow.raw_score === null ||
    remoteRow.raw_score === undefined ||
    String(remoteRow.raw_score).trim() === ""
  ) {
    return "MISSING";
  }
  const remoteRaw = Number(remoteRow.raw_score);
  if (!Number.isFinite(remoteRaw)) return "MISMATCHED";

  const effLocalMax = Number.isFinite(localMax) && localMax > 0 ? localMax : 100;
  const effLocalNorm5 =
    typeof localNorm5 === "number" && Number.isFinite(localNorm5)
      ? localNorm5
      : (localRaw / effLocalMax) * 5;

  const explicitRemoteMax = Number(remoteRow.max_score);
  const effRemoteMax =
    Number.isFinite(explicitRemoteMax) && explicitRemoteMax > 0
      ? explicitRemoteMax
      : declaredExerciseMax && Number.isFinite(declaredExerciseMax) && declaredExerciseMax > 0
      ? declaredExerciseMax
      : 0;

  if (effRemoteMax > 0) {
    const remoteNorm5 = (remoteRaw / effRemoteMax) * 5;
    return Math.abs(remoteNorm5 - effLocalNorm5) > 0.06 ? "MISMATCHED" : "MATCHED";
  }

  const remoteExplicitNorm = Number(remoteRow.normalized_score);
  if (
    remoteRow.normalized_score !== null &&
    remoteRow.normalized_score !== undefined &&
    Number.isFinite(remoteExplicitNorm)
  ) {
    return Math.abs(remoteExplicitNorm - effLocalNorm5) > 0.06 ? "MISMATCHED" : "MATCHED";
  }

  const fallbackNorm5 = (remoteRaw / effLocalMax) * 5;
  return Math.abs(fallbackNorm5 - effLocalNorm5) > 0.06 ? "MISMATCHED" : "MATCHED";
}

function buildSubmissionStudentIdResolver(
  activeLmsStudents: Array<{ id: string; fullName: string }>,
  submissionGqlData: any
): Map<string, string> {
  const aliasToCrmId = new Map<string, string>();
  const crmById = new Map<string, { id: string; fullName: string }>();
  const crmByNormName = new Map<string, { id: string; fullName: string }>();
  const crmNameCounts = new Map<string, number>();

  for (const stu of activeLmsStudents) {
    aliasToCrmId.set(stu.id, stu.id);
    crmById.set(stu.id, stu);
    const norm = normalizeVietnameseName(stu.fullName);
    if (norm) {
      crmNameCounts.set(norm, (crmNameCounts.get(norm) || 0) + 1);
      crmByNormName.set(norm, stu);
    }
  }

  const gqlStudents: any[] = Array.isArray(submissionGqlData?.students)
    ? submissionGqlData.students
    : [];
  const gqlNameCounts = new Map<string, number>();
  for (const gs of gqlStudents) {
    const norm = normalizeVietnameseName(String(gs?.displayName || gs?.fullName || ""));
    if (norm) gqlNameCounts.set(norm, (gqlNameCounts.get(norm) || 0) + 1);
  }

  for (const gs of gqlStudents) {
    const gid = String(gs?.id || "").trim();
    const guid = String(gs?.studentUid || "").trim();
    const norm = normalizeVietnameseName(String(gs?.displayName || gs?.fullName || ""));

    let matchedCrmId = gid && crmById.has(gid) ? gid : guid && crmById.has(guid) ? guid : "";
    if (
      !matchedCrmId &&
      norm &&
      (crmNameCounts.get(norm) || 0) === 1 &&
      (gqlNameCounts.get(norm) || 0) <= 1
    ) {
      matchedCrmId = crmByNormName.get(norm)?.id || "";
    }

    if (matchedCrmId) {
      if (gid) aliasToCrmId.set(gid, matchedCrmId);
      if (guid) aliasToCrmId.set(guid, matchedCrmId);
    }
  }

  return aliasToCrmId;
}

function getRawSubmissionItems(submissionGqlData: any): any[] {
  if (!submissionGqlData || typeof submissionGqlData !== "object") return [];
  if (Array.isArray(submissionGqlData.submissions)) {
    return submissionGqlData.submissions;
  }
  if (Array.isArray(submissionGqlData.studentSubmissions)) {
    return submissionGqlData.studentSubmissions;
  }
  return [];
}

function hasSubmissionUploadEvidence(sub: any): boolean {
  const hasAttachments =
    Array.isArray(sub?.content?.attachments) && sub.content.attachments.length > 0;
  return (sub?.submittedCount ?? 0) > 0 || Boolean(sub?.submittedAt) || hasAttachments;
}

function extractBtvnLessonsFromGql(submissionGqlData: any): Array<{
  id: string;
  title: string;
  sessionNumber: number;
  isCheckpoint: boolean;
}> {
  const rawLessons: any[] = Array.isArray(submissionGqlData?.lessons)
    ? [...submissionGqlData.lessons]
    : [];
  return rawLessons
    .sort((a, b) => (a.displayOrder ?? 0) - (b.displayOrder ?? 0))
    .map((l, idx) => {
      const title = String(l?.name || l?.title || `Buổi ${idx + 1}`).trim();
      const typeUp = String(l?.type || "").toUpperCase();
      const isCp =
        typeUp === "CHECKPOINT" ||
        /check[-\s]?point|bài\s*kiểm\s*tra|kiểm\s*tra\s*định\s*kỳ/i.test(title);
      const m = title.match(/(?:buổi|bài|session|lesson)\s*0*(\d+)/i) || title.match(/(\d+)/);
      const sessionNumber = m ? Number(m[1]) : idx + 1;
      return {
        id: String(l?.id || "").trim(),
        title,
        sessionNumber,
        isCheckpoint: isCp,
      };
    })
    .filter((l) => l.id && !l.isCheckpoint);
}

function parseExplicitSlotIndex(slot: any): number | null {
  if (!slot || slot.index === null || slot.index === undefined || slot.index === "") {
    return null;
  }
  const n = Number(slot.index);
  return Number.isInteger(n) && n >= 0 ? n : null;
}

export function detectOneBasedSlotIndex(slots: any[]): boolean {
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
}

export function resolveSlotSessionNumber(
  slot: any,
  arrayPos: number,
  isOneBased: boolean
): number {
  const idx = parseExplicitSlotIndex(slot);
  if (idx !== null) {
    const sn = isOneBased ? idx : idx + 1;
    if (sn >= 1) return sn;
  }
  return arrayPos + 1;
}

export function resolveSlotBySessionNumber(
  slots: any[],
  sessionNumber: number
): any | null {
  if (!Array.isArray(slots) || !Number.isInteger(sessionNumber) || sessionNumber <= 0) {
    return null;
  }
  const isOneBased = detectOneBasedSlotIndex(slots);
  const targetIdx = isOneBased ? sessionNumber : sessionNumber - 1;
  const byIndex = slots.find((sl) => parseExplicitSlotIndex(sl) === targetIdx);
  if (byIndex) return byIndex;

  const pos = sessionNumber - 1;
  if (pos >= 0 && pos < slots.length) {
    const cand = slots[pos];
    const candIdx = parseExplicitSlotIndex(cand);
    if (candIdx === null || candIdx === targetIdx) {
      return cand;
    }
  }
  return null;
}

export function isAdminSpckWorkDeleted(work: any): boolean {
  if (!work || typeof work !== "object") return true;
  return (
    work.isDeleted === true ||
    String(work.isDeleted || "").trim().toLowerCase() === "true" ||
    String(work.status || "").trim().toUpperCase() === "DELETED"
  );
}

export interface SpckWorkSessionResolution {
  sessionNumber: 12 | 13 | 14 | null;
  conflictReason: string | null;
}

export function inspectSpckWorkSession(
  work: any,
  slotIdToSession: Map<string, 12 | 13 | 14>,
  options?: {
    allSlotIdToSession?: Map<string, number>;
    spckSessionToSlotId?: Map<12 | 13 | 14, string>;
  }
): SpckWorkSessionResolution {
  const isSpckSession = (sn: number | null | undefined): sn is 12 | 13 | 14 =>
    sn === 12 || sn === 13 || sn === 14;

  const wSid = String(work?.classSessionId || "").trim();
  const mappedSpckSn = wSid ? slotIdToSession.get(wSid) : undefined;
  const mappedAnySn = wSid
    ? options?.allSlotIdToSession?.get(wSid) ?? mappedSpckSn
    : undefined;

  const rawExplicit = work?.classSessionNumber;
  let explicitSn: number | null = null;
  if (rawExplicit !== null && rawExplicit !== undefined && String(rawExplicit).trim() !== "") {
    const parsed = Number(rawExplicit);
    if (Number.isInteger(parsed) && parsed > 0) {
      explicitSn = parsed;
    }
  }

  const workIdLabel = String(work?.id ?? work?._id ?? "").trim() || "<unknown>";

  if (
    mappedAnySn !== undefined &&
    explicitSn !== null &&
    mappedAnySn !== explicitSn &&
    (isSpckSession(mappedAnySn) || isSpckSession(explicitSn))
  ) {
    return {
      sessionNumber: null,
      conflictReason: `[Session Conflict] Bài SPCK (${workIdLabel}) mâu thuẫn giữa classSessionId (Buổi ${mappedAnySn}) và classSessionNumber (Buổi ${explicitSn}).`,
    };
  }

  if (isSpckSession(explicitSn) && wSid && options?.spckSessionToSlotId) {
    const expectedSlotId = options.spckSessionToSlotId.get(explicitSn);
    if (expectedSlotId && wSid !== expectedSlotId) {
      return {
        sessionNumber: null,
        conflictReason: `[Session Conflict] Bài SPCK (${workIdLabel}) khai báo Buổi ${explicitSn} nhưng classSessionId (${wSid}) không khớp mã buổi hiện tại (${expectedSlotId}).`,
      };
    }
  }

  if (isSpckSession(mappedSpckSn)) {
    return { sessionNumber: mappedSpckSn, conflictReason: null };
  }
  if (isSpckSession(explicitSn)) {
    return { sessionNumber: explicitSn, conflictReason: null };
  }
  return { sessionNumber: null, conflictReason: null };
}

export function resolveSingleSpckWorkSession(
  work: any,
  slotIdToSession: Map<string, 12 | 13 | 14>
): 12 | 13 | 14 | null {
  const res = inspectSpckWorkSession(work, slotIdToSession);
  return res.conflictReason ? null : res.sessionNumber;
}

export interface ComputeAdminClassAuditsInput {
  centerCode?: string;
  rawClassMeta: {
    classCode: string;
    lmsClassId?: string;
    courseName?: string;
    status?: string;
    startDate?: string;
    endDate?: string;
    mainTeacher?: string;
    assistantTeacher?: string;
  };
  classByIdData: any | null;
  submissionGqlData: any | null;
  studentWorks: any[];
  studentLetters?: any[];
  worksError?: string;
  spckMediaFieldsUnavailable?: boolean;
  spckRosterCoverageWarning?: string;
  teachingScheduleEntry?: TeachingScheduleClassEntry | null;
  teachingCheckRows?: TeachingCheckNhanXetEntry[];
  teachingBcnbVerification?: TeachingBcnbWeekVerificationSummary | null;
  teachingDetail?: TeachingPerClassDetail | null;
  teachingMakeupRows?: TeachingHocBuEntry[];
  teachingAllMakeupRows?: TeachingHocBuEntry[];
  nowMs?: number;
}

export function computeAdminClassAudits(
  input: ComputeAdminClassAuditsInput
): Omit<AdminCenterClassRecord, "updatedAt"> {
  const nowMs = input.nowMs ?? Date.now();
  const classCode = String(input.rawClassMeta.classCode || "")
    .trim()
    .toUpperCase();
  const centerCode = String(input.centerCode || "205ALHP")
    .trim()
    .toUpperCase();
  const isMakeupClass = /-HB$/i.test(classCode) ? 1 : 0;

  if (input.classByIdData) {
    assertMatchingLmsClassPayload(
      input.classByIdData,
      classCode,
      input.rawClassMeta.lmsClassId
    );
  }

  const clsData = input.classByIdData || {};
  const lmsClassId = String(
    clsData?.id || clsData?._id || input.rawClassMeta.lmsClassId || ""
  ).trim();
  const courseName = String(
    clsData?.course?.name ||
      clsData?.courseName ||
      input.rawClassMeta.courseName ||
      ""
  ).trim();
  const status = String(
    clsData?.status || input.rawClassMeta.status || "Running"
  ).trim();
  const startDate =
    normalizeAdminDateToIsoYmd(clsData?.startDate ?? input.rawClassMeta.startDate) ||
    String(clsData?.startDate || input.rawClassMeta.startDate || "").trim();
  const endDate =
    normalizeAdminDateToIsoYmd(clsData?.endDate ?? input.rawClassMeta.endDate) ||
    String(clsData?.endDate || input.rawClassMeta.endDate || "").trim();

  const blockType: AdminBlockType =
    input.teachingScheduleEntry?.blockType === "ROBOTICS" ||
    isRoboticsClassCode(classCode) ||
    /robotics|robo\b/i.test(courseName)
      ? "ROBOTICS"
      : "CODING";

  // Resolve class slots & latest occurred session first so teacher rotation and single-session cover are evaluated accurately
  const slots: any[] = Array.isArray(clsData?.slots) ? clsData.slots : [];
  const rawCrmStudents: any[] = Array.isArray(clsData?.students)
    ? clsData.students
    : [];
  const activeLmsStudents: Array<{ id: string; fullName: string }> = [];
  const activeLmsIdSet = new Set<string>();
  for (const cs of rawCrmStudents) {
    const sid = String(cs?.student?.id || cs?.id || "").trim();
    const fullName = String(cs?.student?.fullName || cs?.fullName || "").trim();
    const activeInClass = cs?.activeInClass !== false;
    if (sid && fullName && activeInClass && !activeLmsIdSet.has(sid)) {
      activeLmsIdSet.add(sid);
      activeLmsStudents.push({ id: sid, fullName });
    }
  }

  const isOneBasedSlots = detectOneBasedSlotIndex(slots);
  let latestOccurredIdx = -1;
  let latestOccurredSessionNumber = 0;
  for (let i = 0; i < slots.length; i++) {
    const s = slots[i];
    const attArr: any[] = Array.isArray(s?.studentAttendance)
      ? s.studentAttendance
      : [];
    const hasAttendanceActivity = attArr.some(
      (a) =>
        normalizeAttendanceTag(a?.status) !== "UNMARKED" ||
        stripHtmlPlain(a?.comment).length > 0
    );
    const slotDatePassed = hasLmsSlotTimePassed(
      s,
      nowMs,
      input.teachingScheduleEntry?.timeSlot
    );
    if (hasAttendanceActivity || slotDatePassed || stripHtmlPlain(s?.summary).length > 0) {
      const slotSn = resolveSlotSessionNumber(s, i, isOneBasedSlots);
      if (slotSn >= latestOccurredSessionNumber) {
        latestOccurredSessionNumber = slotSn;
        latestOccurredIdx = i;
      }
    }
  }

  const teachingSessNum = Number(input.teachingScheduleEntry?.sessionNumber || 0);
  const isFinishedStatusInitial = /finish|completed|done/i.test(status);
  const maxSlotSessionNumber = slots.reduce(
    (mx, s, idx) => Math.max(mx, resolveSlotSessionNumber(s, idx, isOneBasedSlots)),
    slots.length
  );
  const occurredSessionNumber =
    latestOccurredSessionNumber > 0
      ? latestOccurredSessionNumber
      : isFinishedStatusInitial
      ? maxSlotSessionNumber
      : 0;
  // Separate actual occurred LMS session from upcoming Teaching schedule so future CP1/CP2/DEMO schedule does NOT inflate alerts!
  const currentSessionNumber =
    slots.length > 0 ? occurredSessionNumber : teachingSessNum;
  const evalSlot =
    latestOccurredIdx >= 0
      ? slots[latestOccurredIdx]
      : currentSessionNumber > 0
      ? resolveSlotBySessionNumber(slots, currentSessionNumber)
      : null;
  const evalSlotIdx = evalSlot ? slots.indexOf(evalSlot) : -1;
  const evaluatedSessionNumber =
    latestOccurredSessionNumber > 0
      ? latestOccurredSessionNumber
      : currentSessionNumber;
  const evaluatedSessionDate =
    normalizeDateToIsoYmd(evalSlot?.date || evalSlot?.startTime) ||
    String(evalSlot?.date || "").trim();

  const checkRows = input.teachingCheckRows || [];
  const matchedCheckRow = findMatchingCheckNhanXetRow(
    checkRows,
    classCode,
    evaluatedSessionNumber,
    evaluatedSessionDate
  );

  // Resolve mainTeacher, assistantTeacher, and evaluatedSessionTeacher with rotation awareness (B3 + B4):
  // (1) Active non-TA teacher in current/upcoming slots (from last slot backwards)
  // (2) Teaching schedule / check_nhanxet when LMS class.teachers is empty or stale
  // (3) Active non-TA teacher in clsData.teachers (preserves F07)
  // (4) Slot teachers/attendance backwards across all slots (preserves FINISHED classes like armb19)
  // (5) Fallback rawClassMeta.mainTeacher
  const isTaRoleName = (rawRole: unknown): boolean =>
    isTaRoleNameStrict(String(rawRole || ""));

  interface ParsedTeacherInfo {
    id: string;
    name: string;
    username: string;
    isTa: boolean;
    isActive: boolean;
  }

  const extractRoleText = (t: any): string =>
    [
      t?.role?.name,
      t?.role?.shortName,
      typeof t?.role === "string" ? t.role : "",
      t?.teacher?.role?.name,
      t?.teacher?.role?.shortName,
    ]
      .map((v) => String(v || "").trim())
      .filter(Boolean)
      .join(" ");

  const parseTeacherList = (list: any[]): ParsedTeacherInfo[] => {
    if (!Array.isArray(list)) return [];
    const ordered = [...list].sort((a, b) => {
      const aAct = a?.isActive !== false ? 0 : 1;
      const bAct = b?.isActive !== false ? 0 : 1;
      return aAct - bAct;
    });
    const out: ParsedTeacherInfo[] = [];
    for (const t of ordered) {
      const id = String(
        t?.teacher?.id ||
          t?.teacher?._id ||
          t?.teacherId ||
          (!t?.teacher ? t?.id : "") ||
          ""
      ).trim();
      const name = String(
        t?.teacher?.fullName ||
          t?.fullName ||
          t?.teacher?.username ||
          t?.username ||
          ""
      ).trim();
      const username = String(t?.teacher?.username || t?.username || "")
        .trim()
        .toLowerCase();
      if (!name && !username && !id) continue;
      const roleName = extractRoleText(t);
      out.push({
        id,
        name: name || username,
        username,
        isTa: isTaRoleName(roleName),
        isActive: t?.isActive !== false,
      });
    }
    return out;
  };

  let assistantTeacher = cleanTeacherPlaceholder(
    String(input.rawClassMeta.assistantTeacher || "")
  );
  let assistantTeacherId = "";
  let assistantTeacherUsername = "";

  const displayNameByUsername = new Map<string, string>();
  const knownTeacherById = new Map<string, { id: string; name: string; username: string }>();
  const knownTeacherByUsername = new Map<
    string,
    { id: string; name: string; username: string }
  >();
  const knownTeachersByToneName = new Map<
    string,
    Array<{ id: string; name: string; username: string }>
  >();

  const taTeacherIds = new Set<string>();
  const taTeacherUsernames = new Set<string>();
  const taTeacherNamesTones = new Set<string>();
  const nonTaTeacherIds = new Set<string>();
  const nonTaTeacherUsernames = new Set<string>();

  const registerTeacherRecord = (rec: {
    id: string;
    username: string;
    name: string;
    isTa?: boolean;
  }) => {
    const id = rec.id.trim();
    const u = rec.username.trim().toLowerCase();
    const n = rec.name.trim();
    if (u && n && n.toLowerCase() !== u) {
      if (!displayNameByUsername.has(u)) {
        displayNameByUsername.set(u, n);
      }
    }
    if (rec.isTa) {
      if (id) taTeacherIds.add(id);
      if (u) taTeacherUsernames.add(u);
      const nt = normalizeVietnameseNamePreserveTones(n);
      if (nt) taTeacherNamesTones.add(nt);
    } else if (rec.isTa === false) {
      if (id) nonTaTeacherIds.add(id);
      if (u) nonTaTeacherUsernames.add(u);
    }

    const entry = { id, name: n || u, username: u };
    if (id) {
      const prev = knownTeacherById.get(id);
      knownTeacherById.set(id, {
        id,
        name: prev?.name && prev.name.toLowerCase() !== prev.username ? prev.name : entry.name,
        username: prev?.username || u,
      });
    }
    if (u) {
      const prev = knownTeacherByUsername.get(u);
      knownTeacherByUsername.set(u, {
        id: prev?.id || id,
        name: prev?.name && prev.name.toLowerCase() !== u ? prev.name : entry.name,
        username: u,
      });
    }
    const nt = normalizeVietnameseNamePreserveTones(entry.name);
    if (nt) {
      const list = knownTeachersByToneName.get(nt) || [];
      const existing = list.find(
        (x) => (id && x.id === id) || (!id && !x.id && x.username === u)
      );
      if (!existing) {
        list.push(entry);
        knownTeachersByToneName.set(nt, list);
      } else {
        if (!existing.id && id) existing.id = id;
        if (!existing.username && u) existing.username = u;
      }
    }
  };

  const classTeachersParsed = parseTeacherList(clsData?.teachers || []);
  for (const t of classTeachersParsed) {
    registerTeacherRecord(t);
    if (t.isTa && !assistantTeacher) {
      assistantTeacher = t.name;
      assistantTeacherId = t.id;
      assistantTeacherUsername = t.username;
    }
  }
  for (let si = slots.length - 1; si >= 0; si--) {
    const s = slots[si];
    for (const t of parseTeacherList(s?.teachers || [])) {
      registerTeacherRecord(t);
      if (t.isTa && !assistantTeacher) {
        assistantTeacher = t.name;
        assistantTeacherId = t.id;
        assistantTeacherUsername = t.username;
      }
    }
    if (Array.isArray(s?.teacherAttendance)) {
      for (const ta of s.teacherAttendance) {
        const id = String(ta?.teacher?.id || ta?.teacher?._id || ta?.teacherId || "").trim();
        const u = String(ta?.teacher?.username || ta?.username || "")
          .trim()
          .toLowerCase();
        const n = String(ta?.teacher?.fullName || ta?.fullName || "").trim();
        const roleStr = extractRoleText(ta);
        registerTeacherRecord({
          id,
          username: u,
          name: n || u,
          isTa: roleStr ? isTaRoleName(roleStr) : undefined,
        });
      }
    }
  }
  if (!assistantTeacher && input.teachingScheduleEntry?.assistantTeacher) {
    assistantTeacher = cleanTeacherPlaceholder(
      input.teachingScheduleEntry.assistantTeacher
    );
  }
  if (!assistantTeacher && matchedCheckRow?.assistantTeacher) {
    assistantTeacher = cleanTeacherPlaceholder(matchedCheckRow.assistantTeacher);
  }

  // Tone-preserving TA filter (B4: "Trần Hà" !== "Trần Hạ")
  const assistantNormForFilter = assistantTeacher
    ? normalizeVietnameseNamePreserveTones(assistantTeacher)
    : "";
  if (assistantNormForFilter) {
    taTeacherNamesTones.add(assistantNormForFilter);
  }

  const isKnownTaEntry = (entry: {
    id?: string;
    username?: string;
    name?: string;
    roleText?: string;
  }): boolean => {
    if (entry.roleText && isTaRoleName(entry.roleText)) return true;
    const id = String(entry.id || "").trim();
    const u = String(entry.username || "").trim().toLowerCase();
    const nt = normalizeVietnameseNamePreserveTones(String(entry.name || ""));
    if (id && nonTaTeacherIds.has(id) && !taTeacherIds.has(id)) return false;
    if (u && nonTaTeacherUsernames.has(u) && !taTeacherUsernames.has(u)) return false;
    if (id && taTeacherIds.has(id)) return true;
    if (u && taTeacherUsernames.has(u)) return true;
    if (nt && taTeacherNamesTones.has(nt)) return true;
    return false;
  };

  const isSameTeacherRef = (
    refA: string,
    entry: ParsedTeacherInfo | undefined
  ): boolean => {
    if (!refA || !entry) return false;
    const cleanA = refA.trim().toLowerCase();
    if (entry.id && refA.trim() === entry.id) return true;
    if (entry.username && cleanA === entry.username) return true;
    const normA = normalizeVietnameseNamePreserveTones(refA);
    const normB = normalizeVietnameseNamePreserveTones(entry.name);
    return Boolean(normA && normB && normA === normB);
  };

  const resolveScheduleTeacherDisplayName = (rawRef: string): string => {
    const clean = String(rawRef || "").trim();
    if (!clean) return "";
    const byUser = displayNameByUsername.get(clean.toLowerCase());
    if (byUser) return byUser;
    if (!/\s/.test(clean) && /^[a-z0-9_.-]+$/i.test(clean)) {
      if (teachingSessNum > 0) {
        const checkForSched = checkRows.find(
          (r) =>
            Number(r.sessionNumber) === teachingSessNum &&
            String(r.mainTeacher || "").trim() &&
            normalizeVietnameseNamePreserveTones(r.mainTeacher) !==
              assistantNormForFilter
        );
        if (checkForSched?.mainTeacher) {
          return checkForSched.mainTeacher.trim();
        }
      }
      if (
        matchedCheckRow?.mainTeacher &&
        String(matchedCheckRow.mainTeacher).trim() &&
        normalizeVietnameseNamePreserveTones(matchedCheckRow.mainTeacher) !==
          assistantNormForFilter
      ) {
        return matchedCheckRow.mainTeacher.trim();
      }
    }
    return clean;
  };

  interface SlotTeacherResolution {
    id: string | null;
    name: string;
    username: string;
    presence?: AdminTeacherPresenceState;
    candidates?: string[];
    fromAttendance: boolean;
  }

  /**
   * Resolves the responsible non-TA teacher for any single LMS slot (used for both
   * `evalSlot` in B4 and Checkpoint `milestoneSlot` in B5) with strict 4-state
   * `teacherAttendance` precedence:
   *  - 1 distinct PRESENT -> PRESENT (ignores ABSENT and unstatused entries)
   *  - >=2 distinct PRESENT -> MULTI_TEACHER
   *  - 0 PRESENT & 1 MISSING_STATUS -> MISSING_STATUS (blocks automated email)
   *  - 0 PRESENT & >=2 MISSING_STATUS -> MULTI_TEACHER
   *  - 0 PRESENT & 0 MISSING_STATUS & >=1 ABSENT -> ABSENT (blocks automated email)
   */
  const resolveSlotTeacherInfo = (
    targetSlot: any | null,
    targetSessionNum: number
  ): SlotTeacherResolution | null => {
    if (targetSlot) {
      const slotTeachersParsed = parseTeacherList(targetSlot?.teachers || []);
      const slotTaIds = new Set<string>();
      const slotTaUsers = new Set<string>();
      const slotTaNames = new Set<string>();
      const slotNonTaIds = new Set<string>();
      const slotNonTaUsers = new Set<string>();
      for (const st of slotTeachersParsed) {
        if (st.isTa) {
          if (st.id) slotTaIds.add(st.id);
          if (st.username) slotTaUsers.add(st.username);
          const nt = normalizeVietnameseNamePreserveTones(st.name);
          if (nt) slotTaNames.add(nt);
        } else {
          if (st.id) slotNonTaIds.add(st.id);
          if (st.username) slotNonTaUsers.add(st.username);
        }
      }

      if (
        Array.isArray(targetSlot.teacherAttendance) &&
        targetSlot.teacherAttendance.length > 0
      ) {
        type AttCandidate = { id: string; name: string; username: string };
        const presentMap = new Map<string, AttCandidate>();
        const missingStatusMap = new Map<string, AttCandidate>();
        const absentMap = new Map<string, AttCandidate>();

        for (const ta of targetSlot.teacherAttendance) {
          const rawId = String(
            ta?.teacher?.id || ta?.teacher?._id || ta?.teacherId || ""
          ).trim();
          const rawUsername = String(ta?.teacher?.username || ta?.username || "")
            .trim()
            .toLowerCase();
          const rawName = String(
            ta?.teacher?.fullName ||
              ta?.fullName ||
              ta?.teacher?.username ||
              ta?.username ||
              ""
          ).trim();
          if (!rawName && !rawUsername && !rawId) continue;

          // Cross-resolve id <-> username via known class/slot teacher maps so the same
          // teacher appearing once by id and once by username deduplicates cleanly.
          const resolvedByUser = rawUsername
            ? knownTeacherByUsername.get(rawUsername)
            : undefined;
          const id = rawId || resolvedByUser?.id || "";
          const resolvedById = id ? knownTeacherById.get(id) : undefined;
          const username = rawUsername || resolvedById?.username || "";
          const name =
            rawName && rawName.toLowerCase() !== username
              ? rawName
              : resolvedById?.name || resolvedByUser?.name || rawName || username;

          const roleText = extractRoleText(ta);
          const normTones = normalizeVietnameseNamePreserveTones(name);
          const explicitlyNonTaOnSlot =
            (Boolean(id) && slotNonTaIds.has(id)) ||
            (Boolean(username) && slotNonTaUsers.has(username));
          const isTa =
            (Boolean(roleText) && isTaRoleName(roleText)) ||
            (!explicitlyNonTaOnSlot &&
              ((Boolean(id) && slotTaIds.has(id)) ||
                (Boolean(username) && slotTaUsers.has(username)) ||
                (Boolean(normTones) && slotTaNames.has(normTones)) ||
                isKnownTaEntry({ id, username, name, roleText })));
          if (isTa) continue;

          const dedupKey = id
            ? `id:${id}`
            : username
            ? `u:${username}`
            : `n:${normTones || name.toLowerCase()}`;
          const candidate: AttCandidate = {
            id,
            name: name || username,
            username,
          };

          const st = normalizeTeacherAttendanceEntryStatus(ta?.status);
          if (st === "PRESENT") {
            presentMap.set(dedupKey, candidate);
          } else if (st === "ABSENT") {
            absentMap.set(dedupKey, candidate);
          } else {
            missingStatusMap.set(dedupKey, candidate);
          }
        }

        const presentList = Array.from(presentMap.values());
        const missingList = Array.from(missingStatusMap.values());
        const absentList = Array.from(absentMap.values());

        if (presentList.length === 1) {
          return {
            id: presentList[0].id || null,
            name: presentList[0].name,
            username: presentList[0].username,
            presence: "PRESENT",
            fromAttendance: true,
          };
        }
        if (presentList.length >= 2) {
          return {
            id: null,
            name: presentList[0].name,
            username: "",
            presence: "MULTI_TEACHER",
            candidates: presentList.map((t) => t.name),
            fromAttendance: true,
          };
        }
        if (missingList.length === 1) {
          return {
            id: missingList[0].id || null,
            name: missingList[0].name,
            username: missingList[0].username,
            presence: "MISSING_STATUS",
            fromAttendance: true,
          };
        }
        if (missingList.length >= 2) {
          return {
            id: null,
            name: missingList[0].name,
            username: "",
            presence: "MULTI_TEACHER",
            candidates: missingList.map((t) => t.name),
            fromAttendance: true,
          };
        }
        if (absentList.length >= 1) {
          return {
            id: absentList.length === 1 ? absentList[0].id || null : null,
            name: absentList[0].name,
            username: absentList.length === 1 ? absentList[0].username : "",
            presence: "ABSENT",
            ...(absentList.length >= 2
              ? { candidates: absentList.map((t) => t.name) }
              : {}),
            fromAttendance: true,
          };
        }
      }

      // No non-TA attendance entries -> check slot.teachers (active non-TA first, then any non-TA)
      const activeSlotMains = slotTeachersParsed.filter((t) => t.isActive && !t.isTa);
      const anySlotMain = activeSlotMains[0] || slotTeachersParsed.find((t) => !t.isTa);
      if (anySlotMain) {
        return {
          id: anySlotMain.id || null,
          name: anySlotMain.name,
          username: anySlotMain.username,
          fromAttendance: false,
        };
      }
    }

    if (targetSessionNum > 0) {
      const matchingCheck = checkRows.find(
        (r) =>
          Number(r.sessionNumber) === targetSessionNum &&
          String(r.mainTeacher || "").trim() &&
          normalizeVietnameseNamePreserveTones(r.mainTeacher) !== assistantNormForFilter
      );
      if (matchingCheck?.mainTeacher) {
        return {
          id: null,
          name: matchingCheck.mainTeacher.trim(),
          username: "",
          fromAttendance: false,
        };
      }
    }

    return null;
  };

  let mainTeacher = "";
  let mainTeacherId = "";
  let mainTeacherUsername = "";
  let mainTeacherResolvedFromFutureSlot = false;
  const setMainTeacherInfo = (info: {
    name: string;
    id?: string;
    username?: string;
  }) => {
    mainTeacher = info.name.trim();
    mainTeacherId = String(info.id || "").trim();
    mainTeacherUsername = String(info.username || "")
      .trim()
      .toLowerCase();
  };

  const futureStartIdx = evalSlotIdx >= 0 ? evalSlotIdx + 1 : 0;

  // (1) Current/upcoming slots from end backwards: active non-TA teacher in slot.teachers or future slot.teacherAttendance
  for (let si = slots.length - 1; si >= futureStartIdx && !mainTeacher; si--) {
    const s = slots[si];
    const sTeachers = parseTeacherList(s?.teachers || []);
    const activeSlotMain = sTeachers.find((t) => t.isActive && !t.isTa);
    if (activeSlotMain) {
      setMainTeacherInfo(activeSlotMain);
      mainTeacherResolvedFromFutureSlot = true;
      break;
    }
    if (si > evalSlotIdx && Array.isArray(s?.teacherAttendance)) {
      const slotRes = resolveSlotTeacherInfo(s, -1);
      if (
        slotRes &&
        slotRes.name &&
        slotRes.presence !== "ABSENT" &&
        slotRes.presence !== "MULTI_TEACHER"
      ) {
        setMainTeacherInfo({
          name: slotRes.name,
          id: slotRes.id || "",
          username: slotRes.username,
        });
        mainTeacherResolvedFromFutureSlot = true;
        break;
      }
    }
  }

  // (2) Teaching schedule / check_nhanxet override when LMS class.teachers is empty or differs from Teaching
  const activeClassMains = classTeachersParsed.filter(
    (t) => t.isActive && !t.isTa
  );
  const firstClassTeacher = classTeachersParsed.find((t) => !t.isTa);
  const teachingSchedRef = String(
    input.teachingScheduleEntry?.instructor || ""
  ).trim();
  const teachingInstructorUsername =
    teachingSchedRef &&
    !/\s/.test(teachingSchedRef) &&
    /^[a-z0-9_.-]+$/i.test(teachingSchedRef)
      ? teachingSchedRef.toLowerCase()
      : "";
  const checkRowTeacherRef = String(matchedCheckRow?.mainTeacher || "").trim();
  if (!mainTeacher) {
    if (teachingSchedRef) {
      if (
        !firstClassTeacher ||
        !isSameTeacherRef(teachingSchedRef, firstClassTeacher)
      ) {
        const matchedActive = activeClassMains.find((t) =>
          isSameTeacherRef(teachingSchedRef, t)
        );
        if (matchedActive) {
          setMainTeacherInfo(matchedActive);
        } else {
          const resolvedName = resolveScheduleTeacherDisplayName(teachingSchedRef);
          const knownByUser = teachingInstructorUsername
            ? knownTeacherByUsername.get(teachingInstructorUsername)
            : undefined;
          setMainTeacherInfo({
            name: resolvedName,
            id: knownByUser?.id || "",
            username: knownByUser?.username || teachingInstructorUsername,
          });
        }
      }
    } else if (checkRowTeacherRef && activeClassMains.length === 0) {
      setMainTeacherInfo({ name: checkRowTeacherRef });
    }
  }

  // (3) Active non-TA teacher from clsData.teachers (preserves F07)
  if (!mainTeacher && activeClassMains.length > 0) {
    setMainTeacherInfo(activeClassMains[0]);
  }

  // (4) Fallback scanning all slots backwards (preserves FINISHED classes like armb19)
  if (!mainTeacher) {
    for (let si = slots.length - 1; si >= 0 && !mainTeacher; si--) {
      const s = slots[si];
      const sTeachers = parseTeacherList(s?.teachers || []);
      const slotMain =
        sTeachers.find((t) => t.isActive && !t.isTa) ||
        sTeachers.find((t) => !t.isTa);
      if (slotMain) {
        setMainTeacherInfo(slotMain);
        break;
      }
      if (Array.isArray(s?.teacherAttendance) && s.teacherAttendance.length > 0) {
        const slotRes = resolveSlotTeacherInfo(s, -1);
        if (
          slotRes &&
          slotRes.name &&
          slotRes.presence !== "ABSENT" &&
          slotRes.presence !== "MULTI_TEACHER"
        ) {
          setMainTeacherInfo({
            name: slotRes.name,
            id: slotRes.id || "",
            username: slotRes.username,
          });
          break;
        }
      }
    }
  }

  // (5) Fallback rawClassMeta.mainTeacher / teachingScheduleEntry
  if (!mainTeacher) {
    const fallbackName =
      String(input.rawClassMeta.mainTeacher || "").trim() ||
      resolveScheduleTeacherDisplayName(teachingSchedRef);
    setMainTeacherInfo({
      name: fallbackName,
      username:
        !input.rawClassMeta.mainTeacher && teachingInstructorUsername
          ? teachingInstructorUsername
          : "",
    });
  }

  // Backfill mainTeacherId / mainTeacherUsername from unambiguous known class/slot teacher records
  if (mainTeacher && (!mainTeacherId || !mainTeacherUsername)) {
    const byUser = mainTeacherUsername
      ? knownTeacherByUsername.get(mainTeacherUsername)
      : undefined;
    if (byUser) {
      if (!mainTeacherId && byUser.id) mainTeacherId = byUser.id;
      if (!mainTeacherUsername && byUser.username) mainTeacherUsername = byUser.username;
    } else {
      const normMainTones = normalizeVietnameseNamePreserveTones(mainTeacher);
      const exactMatches = normMainTones
        ? knownTeachersByToneName.get(normMainTones) || []
        : [];
      if (exactMatches.length === 1) {
        if (!mainTeacherId && exactMatches[0].id) mainTeacherId = exactMatches[0].id;
        if (!mainTeacherUsername && exactMatches[0].username) {
          mainTeacherUsername = exactMatches[0].username;
        }
      }
    }
  }

  // Detect genuine LMS vs Teaching source conflicts (strictly avoiding valid rotations)
  const teacherSourceConflicts: string[] = [];
  if (mainTeacherResolvedFromFutureSlot && teachingSchedRef) {
    const schedMatchesMain =
      (Boolean(teachingInstructorUsername) &&
        Boolean(mainTeacherUsername) &&
        teachingInstructorUsername === mainTeacherUsername) ||
      normalizeVietnameseNamePreserveTones(
        resolveScheduleTeacherDisplayName(teachingSchedRef)
      ) === normalizeVietnameseNamePreserveTones(mainTeacher);
    if (!schedMatchesMain) {
      const schedMatchesKnownClassTeacher = activeClassMains.some((t) =>
        isSameTeacherRef(teachingSchedRef, t)
      );
      if (!schedMatchesKnownClassTeacher) {
        teacherSourceConflicts.push("SOURCE_CONFLICT_LMS_SLOT_VS_TEACHING_SCHEDULE");
      }
    }
  }

  // Resolve teacher who actually stood in `evaluatedSessionNumber` (B4 4-state + tone-preserving)
  const evalSlotResolved = resolveSlotTeacherInfo(evalSlot, evaluatedSessionNumber);
  let evaluatedSessionTeacher = evalSlotResolved?.name || "";
  let evaluatedSessionTeacherId: string | null = evalSlotResolved?.id ?? null;
  let evaluatedSessionTeacherUsername = evalSlotResolved?.username || "";
  let evaluatedSessionTeacherPresence: AdminTeacherPresenceState | undefined =
    evalSlotResolved?.presence;
  let evaluatedSessionTeacherCandidates: string[] | undefined =
    evalSlotResolved?.candidates;

  if (!evaluatedSessionTeacher && checkRowTeacherRef) {
    if (
      !assistantNormForFilter ||
      normalizeVietnameseNamePreserveTones(checkRowTeacherRef) !==
        assistantNormForFilter
    ) {
      evaluatedSessionTeacher = checkRowTeacherRef;
    }
  }
  if (!evaluatedSessionTeacher) {
    evaluatedSessionTeacher = mainTeacher;
    evaluatedSessionTeacherId = mainTeacherId || null;
    evaluatedSessionTeacherUsername = mainTeacherUsername;
  }

  // Backfill eval teacher ID/username when unambiguous and NOT MULTI_TEACHER
  if (
    evaluatedSessionTeacher &&
    evaluatedSessionTeacherPresence !== "MULTI_TEACHER" &&
    (!evaluatedSessionTeacherId || !evaluatedSessionTeacherUsername)
  ) {
    const byUser = evaluatedSessionTeacherUsername
      ? knownTeacherByUsername.get(evaluatedSessionTeacherUsername)
      : undefined;
    if (byUser) {
      if (!evaluatedSessionTeacherId && byUser.id) {
        evaluatedSessionTeacherId = byUser.id;
      }
      if (!evaluatedSessionTeacherUsername && byUser.username) {
        evaluatedSessionTeacherUsername = byUser.username;
      }
    } else {
      const normEvalTones = normalizeVietnameseNamePreserveTones(evaluatedSessionTeacher);
      const exactMatches = normEvalTones
        ? knownTeachersByToneName.get(normEvalTones) || []
        : [];
      if (exactMatches.length === 1) {
        if (!evaluatedSessionTeacherId && exactMatches[0].id) {
          evaluatedSessionTeacherId = exactMatches[0].id;
        }
        if (!evaluatedSessionTeacherUsername && exactMatches[0].username) {
          evaluatedSessionTeacherUsername = exactMatches[0].username;
        }
      }
    }
  }

  const normMainTeacher = mainTeacher
    ? normalizeVietnameseNamePreserveTones(mainTeacher)
    : "";
  const normEvalTeacher = evaluatedSessionTeacher
    ? normalizeVietnameseNamePreserveTones(evaluatedSessionTeacher)
    : "";
  const mainTeacherEntry = activeClassMains.find(
    (t) =>
      (mainTeacherId && t.id === mainTeacherId) ||
      normalizeVietnameseNamePreserveTones(t.name) === normMainTeacher
  );

  const isSessionTeacherDifferent = (() => {
    if (evaluatedSessionTeacherPresence === "MULTI_TEACHER") return true;
    if (mainTeacherId && evaluatedSessionTeacherId) {
      return mainTeacherId !== evaluatedSessionTeacherId;
    }
    if (mainTeacherUsername && evaluatedSessionTeacherUsername) {
      return mainTeacherUsername !== evaluatedSessionTeacherUsername;
    }
    return Boolean(
      normMainTeacher &&
        normEvalTeacher &&
        normMainTeacher !== normEvalTeacher &&
        !isSameTeacherRef(evaluatedSessionTeacher, mainTeacherEntry)
    );
  })();

  const evaluatedSessionTeacherRole: AdminTeacherResponsibleRole =
    evaluatedSessionTeacherPresence === "MULTI_TEACHER"
      ? "MULTI_TEACHER"
      : isTeacherPlaceholderName(evaluatedSessionTeacher) &&
        !evaluatedSessionTeacherId &&
        !evaluatedSessionTeacherUsername
      ? "UNASSIGNED"
      : isSessionTeacherDifferent
      ? "SUBSTITUTE"
      : "MAIN";

  // Build StudentRecords for ReportCard snapshot extractor
  const existingStudentRecords: StudentRecord[] = activeLmsStudents.map((s) => ({
    studentId: s.id,
    classId: classCode,
    fullName: s.fullName,
    isActive: 1,
    avatarUrl: "",
  }));

  const reportCardSnapshot =
    blockType === "CODING" && input.submissionGqlData
      ? ScoreScraper.extractReportCardSnapshotFromGql({
          classId: classCode,
          classCode,
          lmsClassId,
          isRobotics: false,
          submissionGqlData: input.submissionGqlData,
          classByIdGqlData: clsData,
          existingStudents: existingStudentRecords,
          session14Evals: [],
          scrapedAt: new Date(nowMs).toISOString(),
        })
      : clsData && (activeLmsStudents.length > 0 || slots.length > 0)
      ? ScoreScraper.extractReportCardSnapshotFromGql({
          classId: classCode,
          classCode,
          lmsClassId,
          isRobotics: blockType === "ROBOTICS",
          submissionGqlData: input.submissionGqlData || { lessons: [], submissions: [] },
          classByIdGqlData: clsData,
          existingStudents: existingStudentRecords,
          session14Evals: [],
          scrapedAt: new Date(nowMs).toISOString(),
        })
      : null;

  const computedReportCard = reportCardSnapshot
    ? computeClassReportCard(reportCardSnapshot, {})
    : null;

  // Shared Checkpoint / LEGO / SPCK / StudentLetter metadata for Tab 1, Checkpoint Alert, and Tab 3
  const spckExemptCourse = isAdminSpckExemptClass(classCode, courseName);
  const isLegoClass = isLegoRoboticsClassCode(classCode, courseName);
  const cp1Session = isLegoClass ? 5 : blockType === "ROBOTICS" ? 4 : 5;
  const cp2Session = isLegoClass ? 9 : blockType === "ROBOTICS" ? 8 : 9;

  const letterByStudentId = new Map<string, any>();
  for (const lt of input.studentLetters || []) {
    const lSid = String(lt?.studentId || lt?.student?.id || "").trim();
    if (!lSid) continue;
    const prevLt = letterByStudentId.get(lSid);
    if (
      !prevLt ||
      (!hasValidStudentLetterRecord(prevLt) && hasValidStudentLetterRecord(lt))
    ) {
      letterByStudentId.set(lSid, lt);
    }
  }

  // ========================================================
  // TAB 1: Weekly Operations Summary
  // ========================================================
  let presentCount = 0;
  let absentCount = 0;
  let unmarkedCount = 0;
  let commentedPresentCount = 0;
  const missingCommentStudentNames: string[] = [];

  if (evalSlot) {
    const attById = new Map<string, any>();
    const attByNorm = new Map<string, any>();
    for (const att of evalSlot?.studentAttendance || []) {
      const sid = String(att?.student?.id || att?.studentId || "").trim();
      const sName = String(att?.student?.fullName || "").trim();
      if (sid) attById.set(sid, att);
      if (sName) attByNorm.set(normalizeVietnameseName(sName), att);
    }

    const rosterToInspect =
      activeLmsStudents.length > 0
        ? activeLmsStudents
        : (evalSlot?.studentAttendance || []).map((a: any, idx: number) => ({
            id: String(a?.student?.id || `ATT_${idx}`),
            fullName: String(a?.student?.fullName || `HV ${idx + 1}`).trim(),
          }));

    const rosterNameCounts = new Map<string, number>();
    for (const stu of rosterToInspect) {
      const n = normalizeVietnameseName(stu.fullName);
      if (n) rosterNameCounts.set(n, (rosterNameCounts.get(n) || 0) + 1);
    }

    const isEvalSession14 = evaluatedSessionNumber === 14;
    const isEvalCheckpoint =
      evaluatedSessionNumber === cp1Session || evaluatedSessionNumber === cp2Session;
    const requiredS14CompetencyCount = isLegoClass ? 7 : 9;
    const evalMaxSlotRateCount =
      isLegoClass && isEvalCheckpoint
        ? (evalSlot?.studentAttendance || []).reduce((maxCnt: number, item: any) => {
            const cnt = Array.isArray(item?.commentByAreas)
              ? item.commentByAreas.filter(
                  (a: any) => String(a?.type || "").toUpperCase() === "RATE"
                ).length
              : 0;
            return Math.max(maxCnt, cnt);
          }, 0)
        : 0;
    const evalMinLegoCpRates =
      evalMaxSlotRateCount >= 6 ? Math.min(7, evalMaxSlotRateCount) : 7;

    for (const stu of rosterToInspect) {
      const normStuName = normalizeVietnameseName(stu.fullName);
      const isUniqueStuName =
        Boolean(normStuName) && (rosterNameCounts.get(normStuName) || 0) === 1;
      const att =
        attById.get(stu.id) || (isUniqueStuName ? attByNorm.get(normStuName) : undefined);
      const tag = normalizeAttendanceTag(att?.status);
      if (tag === "PRESENT") {
        presentCount++;
        const commentPlain = stripHtmlPlain(att?.comment);
        let hasComment = commentPlain.length > 0;
        if (!hasComment && (isEvalSession14 || isEvalCheckpoint)) {
          const areas: any[] = Array.isArray(att?.commentByAreas)
            ? att.commentByAreas
            : [];
          const hasContentAreaText = areas.some(
            (a: any) =>
              String(a?.type || "").toUpperCase() === "CONTENT" &&
              stripHtmlPlain(a?.content).length > 0
          );
          if (isEvalSession14) {
            const hasDirectDemoScore = areas.some(
              (a: any) =>
                (String(a?.type || "").toUpperCase() === "DEMO" ||
                  Boolean(a?.courseProcessDemoId)) &&
                ((Number.isFinite(Number(a?.grade)) && Number(a?.grade) > 0) ||
                  (Array.isArray(a?.demoQuestions) &&
                    a.demoQuestions.some((q: any) => Number(q?.score) > 0)))
            );
            const rateCount = areas.filter(
              (a: any) =>
                String(a?.type || "").toUpperCase() === "RATE" &&
                Number.isFinite(Number(a?.grade)) &&
                Number(a?.grade) > 0
            ).length;
            const evalCriteriaCount = Array.isArray(att?.evaluation?.criteria)
              ? att.evaluation.criteria.filter((c: any) => {
                  const v = Number(c?.level ?? c?.score ?? c?.grade);
                  return Number.isFinite(v) && v > 0;
                }).length
              : 0;
            const hasValidLetter = hasValidStudentLetterRecord(
              letterByStudentId.get(stu.id)
            );
            hasComment =
              hasValidLetter ||
              hasContentAreaText ||
              hasDirectDemoScore ||
              Math.max(rateCount, evalCriteriaCount) >= requiredS14CompetencyCount;
          } else {
            const rateCount = isLegoClass
              ? areas.filter(
                  (a: any) =>
                    String(a?.type || "").toUpperCase() === "RATE" &&
                    Number.isFinite(Number(a?.grade)) &&
                    Number(a?.grade) > 0
                ).length
              : 0;
            hasComment =
              hasContentAreaText ||
              (isLegoClass && rateCount >= evalMinLegoCpRates);
          }
        }
        if (hasComment) {
          commentedPresentCount++;
        } else {
          missingCommentStudentNames.push(stu.fullName);
        }
      } else if (tag === "ABSENT") {
        absentCount++;
      } else {
        unmarkedCount++;
      }
    }
  }

  let attendanceStatus: AdminWeeklyOpsSummary["attendanceStatus"] = "NOT_DUE";
  if (evaluatedSessionNumber > 0) {
    if (presentCount === 0 && absentCount === 0) {
      attendanceStatus = "NOT_MARKED";
    } else if (unmarkedCount > 0) {
      attendanceStatus = "PARTIAL";
    } else {
      attendanceStatus = "COMPLETED";
    }
  }

  const hasSummaryText = stripHtmlPlain(evalSlot?.summary || evalSlot?.note).length > 0;
  // Cách 1B: Ô BTVN trên LMS là optional cho cả Coding lẫn Robotics — chỉ cần có Tổng kết buổi học là đạt
  const hasSummaryAndHomework = Boolean(evalSlot) && hasSummaryText;

  const bcnbWeekVerified = (() => {
    if (input.teachingBcnbVerification) {
      return Boolean(input.teachingBcnbVerification.currentWeekVerified);
    }
    if (matchedCheckRow?.bcnbWeekVerified !== undefined) {
      return Boolean(matchedCheckRow.bcnbWeekVerified);
    }
    return true;
  })();
  const bcnbVerifiedAt = bcnbWeekVerified
    ? input.teachingBcnbVerification?.verifiedAt || new Date(nowMs).toISOString()
    : null;
  const bcnbUnverifiedReason = !bcnbWeekVerified
    ? redactSecrets(
        (input.teachingBcnbVerification?.unverifiedReasons || []).join("; ") ||
          "BCNB chưa xác minh tuần"
      )
    : null;

  const zaloStatus =
    matchedCheckRow?.zaloStatus ||
    (evaluatedSessionNumber > 0 ? "Chưa xác minh" : "");
  const zaloDeadline = matchedCheckRow?.zaloDeadline || "";
  const zaloChannelState: AdminTeachingChannelState =
    evaluatedSessionNumber <= 0 && !matchedCheckRow
      ? "DONE"
      : deriveTeachingChannelState(
          matchedCheckRow?.zaloChannelState,
          zaloStatus,
          bcnbWeekVerified
        );
  const isZaloLateOrMissing = bcnbWeekVerified
    ? isTeachingCheckLateOrMissing(zaloStatus, zaloChannelState)
    : false;

  const lmsCheckStatus =
    matchedCheckRow?.lmsStatus ||
    (evaluatedSessionNumber > 0 ? "Chưa xác minh" : "");
  const lmsDeadline = matchedCheckRow?.lmsDeadline || "";
  const lmsChannelState: AdminTeachingChannelState =
    evaluatedSessionNumber <= 0 && !matchedCheckRow
      ? "DONE"
      : deriveTeachingChannelState(
          matchedCheckRow?.lmsChannelState,
          lmsCheckStatus,
          bcnbWeekVerified
        );
  const isLmsLateOrMissing = bcnbWeekVerified
    ? isTeachingCheckLateOrMissing(lmsCheckStatus, lmsChannelState)
    : false;
  const checkIssueNote = matchedCheckRow?.issueDescription || "";
  const checkTeacherNote = matchedCheckRow?.teacherNote || "";

  // Checkpoint Alert (Coding: Buổi 5, 9, 14; VEX Robotics: Buổi 4, 8, 14; LEGO ROB4/6: Buổi 5 & 9 check 7 sao năng lực, Buổi 14 Demo)
  let checkpointAlert: AdminWeeklyOpsSummary["checkpointAlert"] = null;

  const findSlotForSessionNumber = (targetSession: number): any | null =>
    resolveSlotBySessionNumber(slots, targetSession);

  const doesMakeupEntryMatchMilestone = (
    entry: TeachingHocBuEntry,
    targetSession: number,
    milestone: "CP1" | "CP2" | "DEMO"
  ): boolean => {
    const rawLabel = String(entry?.sessionLabel || "").trim();
    if (!rawLabel) return false;
    // Strip calendar dates (e.g., 04/11/2026, 2026-11-04) so day numbers never masquerade as sessions
    const label = rawLabel
      .replace(/\b\d{4}[-/]\d{1,2}[-/]\d{1,2}\b/g, " ")
      .replace(/\b\d{1,2}[-/]\d{1,2}(?:[-/]\d{2,4})?\b/g, " ")
      .trim();
    const sessionMatches = Array.from(
      label.matchAll(
        /(?:^|[^\p{L}\p{N}_])(?:buổi|bài|session|slot|b)\s*[:#]?\s*0*(\d{1,2})(?!\d)/giu
      )
    );
    if (sessionMatches.length > 0) {
      return sessionMatches.some((m) => Number(m[1]) === targetSession);
    }
    const bareNum = label.match(/^0*(\d{1,2})$/);
    if (bareNum) {
      return Number(bareNum[1]) === targetSession;
    }
    if (milestone === "CP1") return /\b(?:cp\s*1|check[-\s]?point\s*1)\b/i.test(label);
    if (milestone === "CP2") return /\b(?:cp\s*2|check[-\s]?point\s*2)\b/i.test(label);
    return /\b(?:demo|spck|cuối\s*khóa|cuối\s*khoá)\b/i.test(label);
  };

  const formatCompactStudentNames = (names: string[], maxShow: number = 3): string =>
    names.length <= maxShow
      ? names.join(", ")
      : `${names.slice(0, maxShow).join(", ")} +${names.length - maxShow} HV`;

  const buildCheckpointAlertForMilestone = (
    milestone: "CP1" | "CP2" | "DEMO",
    targetSession: number
  ): AdminWeeklyCheckpointAlert | null => {
    if (!computedReportCard) return null;
    const milestoneSlot = findSlotForSessionNumber(targetSession);
    const attById = new Map<string, any>();
    const attByNorm = new Map<string, any>();
    for (const att of milestoneSlot?.studentAttendance || []) {
      const sid = String(att?.student?.id || att?.studentId || "").trim();
      const sName = String(att?.student?.fullName || "").trim();
      if (sid) attById.set(sid, att);
      if (sName) attByNorm.set(normalizeVietnameseName(sName), att);
    }

    const activeNameCounts = new Map<string, number>();
    for (const st of computedReportCard.students) {
      if (!st.isActive) continue;
      const n = normalizeVietnameseName(st.fullName);
      if (n) activeNameCounts.set(n, (activeNameCounts.get(n) || 0) + 1);
    }

    const rawSnapshotById = new Map(
      (reportCardSnapshot?.students || []).map((st) => [st.studentId, st.stageScores])
    );
    const makeupRows = Array.isArray(input.teachingAllMakeupRows)
      ? input.teachingAllMakeupRows
      : Array.isArray(input.teachingMakeupRows)
      ? input.teachingMakeupRows
      : [];

    const maxSlotRateCount = (milestoneSlot?.studentAttendance || []).reduce(
      (maxCnt: number, item: any) => {
        const cnt = Array.isArray(item?.commentByAreas)
          ? item.commentByAreas.filter(
              (a: any) => String(a?.type || "").toUpperCase() === "RATE"
            ).length
          : 0;
        return Math.max(maxCnt, cnt);
      },
      0
    );
    const minLegoCpRates =
      maxSlotRateCount >= 6 ? Math.min(7, maxSlotRateCount) : 7;

    const missingStudentNames: string[] = [];
    const absentMakeupStudentNames: string[] = [];

    for (const s of computedReportCard.students) {
      if (!s.isActive) continue;
      const normName = normalizeVietnameseName(s.fullName);
      const isUniqueName = Boolean(normName) && (activeNameCounts.get(normName) || 0) === 1;
      const att = attById.get(s.studentId) || (isUniqueName ? attByNorm.get(normName) : undefined);

      let isMissingScore = false;
      let stageNote = "";
      const rawStage = rawSnapshotById.get(s.studentId);

      if (isLegoClass && (milestone === "CP1" || milestone === "CP2")) {
        // LEGO ROB4/ROB6 has no numeric LT/TH test at B5/B9 — M1 checks 7 competency RATE areas instead
        const tickedRateCount = Array.isArray(att?.commentByAreas)
          ? att.commentByAreas.filter(
              (a: any) =>
                String(a?.type || "").toUpperCase() === "RATE" &&
                Number.isFinite(Number(a?.grade)) &&
                Number(a?.grade) > 0
            ).length
          : 0;
        isMissingScore = tickedRateCount < minLegoCpRates;
        stageNote = milestone === "CP1" ? rawStage?.cp1Note || "" : rawStage?.cp2Note || "";
      } else if (milestone === "CP1") {
        isMissingScore = s.cp1.theory.value === null && s.cp1.practice.value === null;
        stageNote = s.cp1.competency.note || rawStage?.cp1Note || "";
      } else if (milestone === "CP2") {
        isMissingScore = s.cp2.theory.value === null && s.cp2.practice.value === null;
        stageNote = s.cp2.competency.note || rawStage?.cp2Note || "";
      } else {
        const hasDirectSlotDemoScore =
          Array.isArray(att?.commentByAreas) &&
          att.commentByAreas.some(
            (a: any) =>
              (String(a?.type || "").toUpperCase() === "DEMO" || Boolean(a?.courseProcessDemoId)) &&
              ((typeof a?.grade === "number" && a.grade > 0) ||
                (Array.isArray(a?.demoQuestions) &&
                  a.demoQuestions.some((q: any) => Number(q?.score) > 0)))
          );
        isMissingScore = s.final.product.value === null && !hasDirectSlotDemoScore;
        stageNote = s.final.competency.note || rawStage?.finalNote || "";
      }

      if (!isMissingScore) continue;

      const attTag = normalizeAttendanceTag(att?.status);
      const matchingMakeup = isUniqueName
        ? makeupRows.filter(
            (m) =>
              normalizeVietnameseName(m.studentName) === normName &&
              doesMakeupEntryMatchMilestone(m, targetSession, milestone)
          )
        : [];
      const hasCompletedMakeup = matchingMakeup.some((m) =>
        isMakeupCompletedStatus(m.status, m.attendanceStatus)
      );
      const hasPendingMakeup = matchingMakeup.some(
        (m) =>
          !isMakeupCompletedStatus(m.status, m.attendanceStatus) &&
          !isMakeupCancelledStatus(m.status)
      );

      const notePlain = stripHtmlPlain(att?.comment) || stripHtmlPlain(stageNote);
      const hasExplicitShortAbsenceNote =
        notePlain.length > 0 &&
        notePlain.length <= 45 &&
        /^(?:bạn\s*|hv\s*|học\s*viên\s*|con\s*|bé\s*)?(?:nghỉ|vắng)(?:\s+học|\s+phép|\s+có\s+phép|\s+ốm|\s+bệnh|\s+chờ\s+học\s+bù|\s*!|\s*\.|$)/i.test(
          notePlain
        );

      if (hasCompletedMakeup) {
        missingStudentNames.push(s.fullName);
      } else if (
        attTag === "ABSENT" ||
        hasPendingMakeup ||
        (attTag !== "PRESENT" && hasExplicitShortAbsenceNote)
      ) {
        absentMakeupStudentNames.push(s.fullName);
      } else {
        missingStudentNames.push(s.fullName);
      }
    }

    if (missingStudentNames.length === 0 && absentMakeupStudentNames.length === 0) {
      return null;
    }

    // B5: Resolve the teacher who ACTUALLY taught this Checkpoint's OWN origin session (`targetSession`),
    // NEVER attributing Session 5 Checkpoint to Session 6's substitute teacher!
    const cpSlotResolved = resolveSlotTeacherInfo(milestoneSlot, targetSession);
    let cpTeacherName = cpSlotResolved?.name || "";
    let cpTeacherId: string | null = cpSlotResolved?.id ?? null;
    let cpTeacherUsername = cpSlotResolved?.username || "";
    const cpTeacherPresence = cpSlotResolved?.presence;
    const cpTeacherCandidates = cpSlotResolved?.candidates;

    if (!cpTeacherName && cpTeacherPresence !== "MULTI_TEACHER") {
      cpTeacherName = mainTeacher;
      cpTeacherId = mainTeacherId || null;
      cpTeacherUsername = mainTeacherUsername;
    }

    if (
      cpTeacherName &&
      cpTeacherPresence !== "MULTI_TEACHER" &&
      (!cpTeacherId || !cpTeacherUsername)
    ) {
      const byUser = cpTeacherUsername
        ? knownTeacherByUsername.get(cpTeacherUsername)
        : undefined;
      if (byUser) {
        if (!cpTeacherId && byUser.id) cpTeacherId = byUser.id;
        if (!cpTeacherUsername && byUser.username) cpTeacherUsername = byUser.username;
      } else {
        const normCpTones = normalizeVietnameseNamePreserveTones(cpTeacherName);
        const exactMatches = normCpTones
          ? knownTeachersByToneName.get(normCpTones) || []
          : [];
        if (exactMatches.length === 1) {
          if (!cpTeacherId && exactMatches[0].id) cpTeacherId = exactMatches[0].id;
          if (!cpTeacherUsername && exactMatches[0].username) {
            cpTeacherUsername = exactMatches[0].username;
          }
        }
      }
    }

    const normCpTeacher = cpTeacherName
      ? normalizeVietnameseNamePreserveTones(cpTeacherName)
      : "";
    const cpIsDiffFromMain = (() => {
      if (cpTeacherPresence === "MULTI_TEACHER") return true;
      if (mainTeacherId && cpTeacherId) return mainTeacherId !== cpTeacherId;
      if (mainTeacherUsername && cpTeacherUsername) {
        return mainTeacherUsername !== cpTeacherUsername;
      }
      return Boolean(
        normMainTeacher &&
          normCpTeacher &&
          normMainTeacher !== normCpTeacher &&
          !isSameTeacherRef(cpTeacherName, mainTeacherEntry)
      );
    })();
    const cpResponsibleRole: AdminTeacherResponsibleRole =
      cpTeacherPresence === "MULTI_TEACHER"
        ? "MULTI_TEACHER"
        : isTeacherPlaceholderName(cpTeacherName) && !cpTeacherId && !cpTeacherUsername
        ? "UNASSIGNED"
        : cpIsDiffFromMain
        ? "SUBSTITUTE"
        : "MAIN";

    const prefix = `Buổi ${targetSession} (${milestone})`;
    const missingLabel =
      isLegoClass && milestone === "CP1"
        ? "chưa tích sao năng lực Check-point 1"
        : isLegoClass && milestone === "CP2"
        ? "chưa tích sao năng lực Check-point 2"
        : milestone === "CP1"
        ? "thiếu điểm Check-point 1"
        : milestone === "CP2"
        ? "thiếu điểm Check-point 2"
        : "chưa có điểm sản phẩm cuối khóa";
    const missingPhrase =
      missingStudentNames.length > 0
        ? `còn ${missingStudentNames.length} HV ${missingLabel} (${formatCompactStudentNames(
            missingStudentNames
          )})`
        : "";
    const makeupPhrase =
      absentMakeupStudentNames.length > 0
        ? `${absentMakeupStudentNames.length} HV nghỉ chờ học bù (${formatCompactStudentNames(
            absentMakeupStudentNames
          )})`
        : "";

    const isMakeupPendingOnly = missingStudentNames.length === 0;
    const message =
      missingPhrase && makeupPhrase
        ? `${prefix}: ${missingPhrase} • ${makeupPhrase}`
        : `${prefix}: ${missingPhrase || makeupPhrase}`;

    // 0-PII public/Zalo summary without student names
    const sanitizedMissing =
      missingStudentNames.length > 0
        ? `còn ${missingStudentNames.length} HV ${missingLabel}`
        : "";
    const sanitizedMakeup =
      absentMakeupStudentNames.length > 0
        ? `${absentMakeupStudentNames.length} HV nghỉ chờ học bù`
        : "";
    const sanitizedMessage =
      sanitizedMissing && sanitizedMakeup
        ? `${prefix}: ${sanitizedMissing} • ${sanitizedMakeup}`
        : `${prefix}: ${sanitizedMissing || sanitizedMakeup}`;

    return {
      milestone,
      sessionNumber: targetSession,
      missingScoreCount: missingStudentNames.length,
      missingStudentNames,
      absentMakeupCount: absentMakeupStudentNames.length,
      absentMakeupStudentNames,
      isMakeupPendingOnly,
      message,
      sanitizedMessage,
      ...(cpTeacherName ? { responsibleTeacherName: cpTeacherName } : {}),
      responsibleTeacherId: cpTeacherId,
      ...(cpTeacherUsername ? { responsibleTeacherUsername: cpTeacherUsername } : {}),
      responsibleTeacherRole: cpResponsibleRole,
      ...(cpTeacherPresence ? { responsibleTeacherPresence: cpTeacherPresence } : {}),
      ...(cpTeacherCandidates && cpTeacherCandidates.length > 0
        ? { responsibleTeacherCandidates: cpTeacherCandidates }
        : {}),
      ...(cpIsDiffFromMain ? { isSessionTeacherDifferent: true } : {}),
    };
  };

  if (!spckExemptCourse && currentSessionNumber >= 14) {
    checkpointAlert = buildCheckpointAlertForMilestone("DEMO", 14);
  } else if (currentSessionNumber >= cp2Session) {
    checkpointAlert = buildCheckpointAlertForMilestone("CP2", cp2Session);
  } else if (currentSessionNumber >= cp1Session) {
    checkpointAlert = buildCheckpointAlertForMilestone("CP1", cp1Session);
  }

  const persistedTeacherMeta: PersistedWeeklyTeacherMeta = {
    mainTeacherId: mainTeacherId || null,
    ...(mainTeacherUsername ? { mainTeacherUsername } : {}),
    assistantTeacherId: assistantTeacherId || null,
    ...(assistantTeacherUsername ? { assistantTeacherUsername } : {}),
    ...(teachingInstructorUsername ? { teachingInstructorUsername } : {}),
    ...(teacherSourceConflicts.length > 0 ? { teacherSourceConflicts } : {}),
  };

  const weeklyOps: AdminWeeklyOpsSummary & { _teacherMeta?: PersistedWeeklyTeacherMeta } = {
    evaluatedSessionNumber,
    evaluatedSessionDate,
    attendanceStatus,
    presentCount,
    absentCount,
    unmarkedCount,
    hasSummaryAndHomework,
    commentedPresentCount,
    missingCommentStudentNames,
    zaloStatus,
    zaloDeadline,
    isZaloLateOrMissing,
    lmsCheckStatus,
    lmsDeadline,
    isLmsLateOrMissing,
    checkIssueNote,
    ...(checkTeacherNote ? { checkTeacherNote } : {}),
    checkpointAlert,
    ...(evaluatedSessionTeacher ? { evaluatedSessionTeacher } : {}),
    ...(isSessionTeacherDifferent ? { isSessionTeacherDifferent: true } : {}),
    zaloChannelState,
    lmsChannelState,
    bcnbWeekVerified,
    bcnbVerifiedAt,
    ...(bcnbUnverifiedReason ? { bcnbUnverifiedReason } : {}),
    evaluatedSessionTeacherId,
    ...(evaluatedSessionTeacherUsername
      ? { evaluatedSessionTeacherUsername }
      : {}),
    evaluatedSessionTeacherRole,
    ...(evaluatedSessionTeacherPresence
      ? { evaluatedSessionTeacherPresence }
      : {}),
    ...(evaluatedSessionTeacherCandidates &&
    evaluatedSessionTeacherCandidates.length > 0
      ? { evaluatedSessionTeacherCandidates }
      : {}),
    _teacherMeta: persistedTeacherMeta,
  };

  // ========================================================
  // TAB 2: BTVN & Grading Status (Coding only)
  // ========================================================
  const teachingDetail = input.teachingDetail || null;
  const teachingExercises = teachingDetail?.exercises || [];
  const teachingScores = teachingDetail?.scores || [];
  const teachingStudents = teachingDetail?.students || [];
  const activeTeachingStudents = teachingStudents.filter(
    (s) => !isRemoteStudentInactive(s.status)
  );

  const teachingDeclaredBtvnSessions = Array.from(
    new Set(
      teachingExercises
        .filter((e) => String(e.exercise_type).toLowerCase() === "btvn")
        .map((e) => Number(e.session_number))
        .filter((n) => Number.isInteger(n) && n > 0)
    )
  ).sort((a, b) => a - b);

  const teachingBtvnScoreRows = teachingScores.filter(
    (sc) =>
      String(sc.exercise_type).toLowerCase() === "btvn" &&
      sc.raw_score !== null &&
      sc.raw_score !== undefined &&
      String(sc.raw_score).trim() !== ""
  );

  let btvnSummary: AdminBtvnCodingSummary = {
    applicable: false,
    latestHomeworkSessionNumber: 0,
    submittedCount: 0,
    expectedCount: 0,
    submissionRatePercent: 0,
    lowSubmissionWarning: false,
    ungradedCellsCount: 0,
    ungradedSessions: [],
    gradedCellsCount: 0,
    redoCellsCount: 0,
    notSubmittedCellsCount: 0,
    teachingDeclaredBtvnSessions,
    teachingScoredCellsCount: teachingBtvnScoreRows.length,
    isOutOfSyncWithTeaching: false,
  };

  const subStudentAliasMap = buildSubmissionStudentIdResolver(
    activeLmsStudents,
    input.submissionGqlData
  );

  if (blockType === "CODING" && input.submissionGqlData) {
    const rawSubs = getRawSubmissionItems(input.submissionGqlData);
    const btvnLessons = extractBtvnLessonsFromGql(input.submissionGqlData);

    const occurredLessons = btvnLessons.filter(
      (l) =>
        currentSessionNumber === 0 ||
        l.sessionNumber <= currentSessionNumber ||
        rawSubs.some((s) => String(s?.lessonId || "").trim() === l.id)
    );

    const subsByStudentLesson = new Map<string, any[]>();
    for (const sub of rawSubs) {
      const rawSid = String(sub?.studentId || sub?.studentUid || "").trim();
      const stuId = subStudentAliasMap.get(rawSid) || rawSid;
      const lessonId = String(sub?.lessonId || "").trim();
      if (!stuId || !lessonId) continue;
      const key = `${stuId}::${lessonId}`;
      const list = subsByStudentLesson.get(key) || [];
      list.push(sub);
      subsByStudentLesson.set(key, list);
    }

    let ungradedCellsCount = 0;
    const ungradedSessionSet = new Set<number>();
    let gradedCellsCount = 0;
    let redoCellsCount = 0;
    let notSubmittedCellsCount = 0;

    // Choose latest BTVN lesson that has occurred and preferably prior to an unstarted today slot
    let latestHomeworkSessionNumber = 0;
    let latestSubmittedCount = 0;
    const activeCount = activeLmsStudents.length;

    for (const lesson of occurredLessons) {
      let lessonSubmittedOrGraded = 0;
      const isLessonNotYetDue =
        currentSessionNumber > 0 && lesson.sessionNumber >= currentSessionNumber;
      for (const stu of activeLmsStudents) {
        const subs = subsByStudentLesson.get(`${stu.id}::${lesson.id}`) || [];
        const hasAnySubmitted = subs.some((s) => {
          const st = String(s?.status || "").trim().toUpperCase();
          return (
            st === "MARKED" ||
            isLmsSubmittedStatus(st) ||
            st === "REDO" ||
            hasSubmissionUploadEvidence(s)
          );
        });
        if (hasAnySubmitted) lessonSubmittedOrGraded++;

        const practiceSubs = subs.filter(
          (s) => String(s?.category || "").toUpperCase() !== "QUIZ"
        );
        const targetList = practiceSubs.length > 0 ? practiceSubs : subs;
        if (targetList.length === 0) {
          if (!isLessonNotYetDue) {
            notSubmittedCellsCount++;
          }
          continue;
        }
        const statuses = targetList.map((s) => String(s?.status || "").trim().toUpperCase());
        const hasMarked = statuses.some((st) => st === "MARKED");
        const hasRedo = statuses.some((st) => st === "REDO");
        const ungradedSubsInCell = targetList.filter((s) => {
          const st = String(s?.status || "").trim().toUpperCase();
          return (
            isLmsSubmittedStatus(st) ||
            (st === "IN_PROGRESS" && hasSubmissionUploadEvidence(s))
          );
        });

        if (ungradedSubsInCell.length > 0) {
          ungradedCellsCount += ungradedSubsInCell.length;
          ungradedSessionSet.add(lesson.sessionNumber);
        }
        if (hasMarked && ungradedSubsInCell.length === 0) {
          gradedCellsCount++;
        } else if (hasRedo && ungradedSubsInCell.length === 0 && !hasMarked) {
          redoCellsCount++;
        } else if (!hasMarked && !hasRedo && ungradedSubsInCell.length === 0) {
          if (!isLessonNotYetDue) {
            notSubmittedCellsCount++;
          }
        }
      }

      // Only track due lessons (sessionNumber <= currentSessionNumber - 1); Session 1 or current-session BTVN is not due yet
      if (currentSessionNumber === 0 || lesson.sessionNumber < currentSessionNumber) {
        latestHomeworkSessionNumber = lesson.sessionNumber;
        latestSubmittedCount = lessonSubmittedOrGraded;
      }
    }

    const expectedCount = latestHomeworkSessionNumber > 0 ? activeCount : 0;
    const submissionRatePercent =
      expectedCount > 0 ? Math.round((latestSubmittedCount / expectedCount) * 100) : 0;

    // Compare LMS ReportCard graded BTVN scores vs Teaching get_scores (B6: scale-normalized, tone-preserving, full-pass)
    let isOutOfSyncWithTeaching = false;
    let expectedCells = 0;
    let comparedCells = 0;
    let matchedCells = 0;
    let missingCells = 0;
    let mismatchedCells = 0;
    let unmatchedStudentsCount = 0;
    const mismatchedSessionSet = new Set<number>();
    const missingSessionSet = new Set<number>();

    const teachingDataAvailable =
      Boolean(teachingDetail) &&
      !teachingDetail?.failedEndpoints?.includes("students") &&
      !teachingDetail?.failedEndpoints?.includes("scores") &&
      !teachingDetail?.failedEndpoints?.includes("exercises");

    if (computedReportCard) {
      const activeLocalStudents = computedReportCard.students.filter((s) => s.isActive);
      const localToneCounts = new Map<string, number>();
      const localNoToneCounts = new Map<string, number>();
      for (const stu of activeLocalStudents) {
        const lTone = normalizeVietnameseNamePreserveTones(stu.fullName);
        const lNoTone = normalizeVietnameseName(stu.fullName);
        if (lTone) localToneCounts.set(lTone, (localToneCounts.get(lTone) || 0) + 1);
        if (lNoTone) localNoToneCounts.set(lNoTone, (localNoToneCounts.get(lNoTone) || 0) + 1);
      }

      const remoteEntries = activeTeachingStudents.map((ts) => {
        const normTone = normalizeVietnameseNamePreserveTones(ts.student_name);
        const normNoTone = normalizeVietnameseName(ts.student_name);
        return {
          id: ts.id,
          name: ts.student_name,
          normTone,
          normNoTone,
          hasDiacritics: Boolean(normTone && normNoTone && normTone !== normNoTone),
        };
      });
      const claimedRemoteIds = new Set<number>();

      const teachingExerciseMaxMap = new Map<string, number>();
      for (const ex of teachingExercises) {
        if (String(ex.exercise_type || "").toLowerCase() !== "btvn") continue;
        const maxVal = Number(ex.max_score);
        if (Number.isFinite(maxVal) && maxVal > 0) {
          teachingExerciseMaxMap.set(
            `${ex.session_number}-${String(ex.exercise_form || "").toLowerCase()}`,
            maxVal
          );
        }
      }
      const teachingScoreRowMap = new Map<string, RemoteTeachingScoreRow>();
      for (const sc of teachingBtvnScoreRows) {
        const val = Number(sc.raw_score);
        if (Number.isFinite(val)) {
          teachingScoreRowMap.set(
            `${sc.student_id}-${sc.session_number}-${String(sc.exercise_form || "").toLowerCase()}`,
            sc
          );
        }
      }

      for (const stu of activeLocalStudents) {
        const stuCells: Array<{
          sn: number;
          form: "theory" | "practice";
          raw: number;
          max: number;
          norm5: number | null | undefined;
        }> = [];
        for (const [snStr, cell] of Object.entries(stu.btvnCells || {})) {
          const sn = Number(snStr);
          if (!Number.isFinite(sn) || sn <= 0) continue;
          if (cell?.theoryRaw !== null && cell?.theoryRaw !== undefined) {
            stuCells.push({
              sn,
              form: "theory",
              raw: cell.theoryRaw,
              max: cell.theoryMax || 100,
              norm5: cell.theoryNorm,
            });
          }
          if (cell?.practiceRaw !== null && cell?.practiceRaw !== undefined) {
            stuCells.push({
              sn,
              form: "practice",
              raw: cell.practiceRaw,
              max: cell.practiceMax || 100,
              norm5: cell.practiceNorm,
            });
          }
        }
        expectedCells += stuCells.length;

        let matchedRemoteId: number | null = null;
        if (teachingDataAvailable && remoteEntries.length > 0) {
          const lTone = normalizeVietnameseNamePreserveTones(stu.fullName);
          const lNoTone = normalizeVietnameseName(stu.fullName);
          const localHasDiacritics = Boolean(lTone && lNoTone && lTone !== lNoTone);

          if (lTone && (localToneCounts.get(lTone) || 0) === 1) {
            const toneMatches = remoteEntries.filter(
              (r) => !claimedRemoteIds.has(r.id) && r.normTone === lTone
            );
            if (toneMatches.length === 1) {
              matchedRemoteId = toneMatches[0].id;
            } else if (
              toneMatches.length === 0 &&
              lNoTone &&
              (localNoToneCounts.get(lNoTone) || 0) === 1
            ) {
              // Tone-insensitive fallback ONLY when at least one side lacks diacritics (never match Trần Hà <-> Trần Hạ!)
              const noToneMatches = remoteEntries.filter(
                (r) =>
                  !claimedRemoteIds.has(r.id) &&
                  r.normNoTone === lNoTone &&
                  (localToneCounts.get(r.normTone) || 0) === 0 &&
                  !(localHasDiacritics && r.hasDiacritics && r.normTone !== lTone)
              );
              if (noToneMatches.length === 1) {
                matchedRemoteId = noToneMatches[0].id;
              }
            }
          }
        }

        if (matchedRemoteId === null) {
          if (teachingDataAvailable || stuCells.length > 0) {
            unmatchedStudentsCount++;
          }
          continue;
        }

        claimedRemoteIds.add(matchedRemoteId);
        for (const cItem of stuCells) {
          const remoteRow = teachingScoreRowMap.get(
            `${matchedRemoteId}-${cItem.sn}-${cItem.form}`
          );
          const declaredMax = teachingExerciseMaxMap.get(`${cItem.sn}-${cItem.form}`);
          const cmp = compareBtvnScoreCell(
            cItem.raw,
            cItem.max,
            cItem.norm5,
            remoteRow,
            declaredMax
          );
          comparedCells++;
          if (cmp === "MATCHED") {
            matchedCells++;
          } else if (cmp === "MISSING") {
            missingCells++;
            missingSessionSet.add(cItem.sn);
          } else {
            mismatchedCells++;
            mismatchedSessionSet.add(cItem.sn);
          }
        }
      }
    }

    const mismatchedSessions = Array.from(mismatchedSessionSet).sort((a, b) => a - b);
    const missingSessions = Array.from(missingSessionSet).sort((a, b) => a - b);
    const hasInsufficientData =
      expectedCells > 0 &&
      (!teachingDataAvailable ||
        unmatchedStudentsCount > 0 ||
        currentSessionNumber === 0);

    let syncSeverity: AdminBtvnSyncSeverity = "NONE";
    if (expectedCells === 0) {
      syncSeverity = "NONE";
      isOutOfSyncWithTeaching = false;
    } else if (mismatchedCells > 0) {
      syncSeverity = "OUT_OF_SYNC";
      isOutOfSyncWithTeaching = true;
    } else if (missingCells > 0 && currentSessionNumber >= 7) {
      syncSeverity = "OUT_OF_SYNC";
      isOutOfSyncWithTeaching = true;
    } else if (
      !teachingDataAvailable ||
      unmatchedStudentsCount > 0 ||
      currentSessionNumber === 0
    ) {
      syncSeverity = "INSUFFICIENT_DATA";
      isOutOfSyncWithTeaching = false;
    } else if (missingCells > 0) {
      // Coding B1..B6 missing-only with 0 mismatches & 0 unmatched -> calm EARLY_MONITOR (never VERIFIED, never urgent)
      syncSeverity = "EARLY_MONITOR";
      isOutOfSyncWithTeaching = false;
    } else {
      syncSeverity = "NONE";
      isOutOfSyncWithTeaching = false;
    }

    const detailParts: string[] = [];
    if (mismatchedCells > 0) {
      detailParts.push(
        `${mismatchedCells} ô lệch điểm${
          mismatchedSessions.length > 0 ? ` (B${mismatchedSessions.join(", B")})` : ""
        }`
      );
    }
    if (missingCells > 0) {
      detailParts.push(
        `${missingCells} ô chưa có điểm trên Teaching${
          missingSessions.length > 0 ? ` (B${missingSessions.join(", B")})` : ""
        }`
      );
    }
    if (unmatchedStudentsCount > 0) {
      detailParts.push(`${unmatchedStudentsCount} HV chưa khớp trên Teaching`);
    }
    if (expectedCells > 0 && !teachingDataAvailable) {
      detailParts.push("Chưa đọc đủ dữ liệu điểm từ Teaching");
    }
    const syncDetailNote = detailParts.length > 0 ? detailParts.join(" · ") : undefined;

    btvnSummary = {
      applicable: true,
      latestHomeworkSessionNumber,
      submittedCount: latestSubmittedCount,
      expectedCount,
      submissionRatePercent,
      lowSubmissionWarning: expectedCount > 0 && submissionRatePercent < 50,
      ungradedCellsCount,
      ungradedSessions: Array.from(ungradedSessionSet).sort((a, b) => a - b),
      gradedCellsCount,
      redoCellsCount,
      notSubmittedCellsCount,
      teachingDeclaredBtvnSessions,
      teachingScoredCellsCount: teachingBtvnScoreRows.length,
      isOutOfSyncWithTeaching,
      syncSeverity,
      expectedCells,
      comparedCells,
      matchedCells,
      missingCells,
      mismatchedCells,
      unmatchedStudents: unmatchedStudentsCount,
      mismatchedSessions,
      missingSessions,
      hasInsufficientData,
      ...(syncDetailNote ? { syncDetailNote } : {}),
    };
  }

  // ========================================================
  // TAB 3: SPCK Audit (Buổi 12, 13, 14 & Finished; LEGO B12 exempt + B13-14 cluster)
  // ========================================================
  const isFinishedClass = /finish|completed|done/i.test(status);
  const spckApplicable =
    !spckExemptCourse &&
    (isLegoClass
      ? currentSessionNumber >= 13 || isFinishedClass
      : currentSessionNumber >= 12 || isFinishedClass);
  const cleanWorksError = input.worksError
    ? redactSecrets(String(input.worksError).trim())
    : "";
  let spckDataUnavailable = Boolean(spckApplicable && cleanWorksError);
  let spckDataUnavailableReason = cleanWorksError;

  const works =
    !spckDataUnavailable && Array.isArray(input.studentWorks)
      ? input.studentWorks.filter((w) => !isAdminSpckWorkDeleted(w))
      : [];

  const isOneBasedSpckSlots = detectOneBasedSlotIndex(slots);
  const slotIdToSession = new Map<string, 12 | 13 | 14>();
  const spckSessionToSlotId = new Map<12 | 13 | 14, string>();
  const allSlotIdToSession = new Map<string, number>();
  for (let i = 0; i < slots.length; i++) {
    const sid = String(slots[i]?._id || slots[i]?.id || "").trim();
    if (sid) {
      allSlotIdToSession.set(sid, resolveSlotSessionNumber(slots[i], i, isOneBasedSpckSlots));
    }
  }
  for (const sn of [12, 13, 14] as const) {
    const slotObj = resolveSlotBySessionNumber(slots, sn);
    const sid = String(slotObj?._id || slotObj?.id || "").trim();
    if (sid) {
      slotIdToSession.set(sid, sn);
      spckSessionToSlotId.set(sn, sid);
      allSlotIdToSession.set(sid, sn);
    }
  }

  const buildEmptySpckSlot = (sn: 12 | 13 | 14): AdminSpckSlotAuditItem => ({
    sessionNumber: sn,
    sessionOccurred: false,
    requiredCount: 0,
    uploadedCount: 0,
    commentedCount: 0,
    missingUploadStudents: [],
    missingImageOrLinkStudents: [],
    missingTeacherCommentStudents: [],
  });

  const spckSlots: AdminSpckAuditSummary["slots"] = {
    "12": buildEmptySpckSlot(12),
    "13": buildEmptySpckSlot(13),
    "14": buildEmptySpckSlot(14),
  };

  let totalMissingUploads = 0;
  let totalMissingMediaOrLinks = 0;
  let totalMissingTeacherComments = 0;

  const session14FinalEval: AdminSpckAuditSummary["session14FinalEval"] = {
    applicable: false,
    requiredCount: 0,
    requiredCompetencyCount: isLegoClass ? 7 : 9,
    demoScoredCount: 0,
    competencyCompleteCount: 0,
    mindx3PartCommentCount: 0,
    missingEvalStudents: [],
  };

  const doesWorkHaveImageOrLink = (stuWork: any): boolean => {
    const latest = stuWork?.latestData || {};
    const hasThumbnailObjOrStr = Boolean(
      (typeof latest?.thumbnail === "string" && latest.thumbnail.trim()) ||
        (latest?.thumbnail &&
          typeof latest.thumbnail === "object" &&
          Boolean(latest.thumbnail.url || latest.thumbnail.path || latest.thumbnail.name))
    );
    return Boolean(
      hasThumbnailObjOrStr ||
        (typeof latest?.thumbnailUrl === "string" && latest.thumbnailUrl.trim()) ||
        (typeof latest?.imageUrl === "string" && latest.imageUrl.trim()) ||
        (Array.isArray(latest?.imageUrl) && latest.imageUrl.length > 0) ||
        (Array.isArray(latest?.screenshots) && latest.screenshots.length > 0) ||
        (Array.isArray(latest?.images) && latest.images.length > 0) ||
        (Array.isArray(latest?.attachments) && latest.attachments.length > 0) ||
        (Array.isArray(latest?.attachmentUrls) && latest.attachmentUrls.length > 0) ||
        (Array.isArray(latest?.videoUrls) && latest.videoUrls.length > 0) ||
        (Array.isArray(latest?.relatedUrls) && latest.relatedUrls.length > 0) ||
        (Array.isArray(latest?.links) && latest.links.length > 0) ||
        (Array.isArray(latest?.youtubeUrls) && latest.youtubeUrls.length > 0) ||
        (Array.isArray(latest?.referenceUrls) && latest.referenceUrls.length > 0) ||
        (typeof latest?.productUrl === "string" && latest.productUrl.trim()) ||
        (typeof latest?.youtubeUrl === "string" && latest.youtubeUrl.trim()) ||
        (typeof stuWork?.url === "string" && stuWork.url.trim())
    );
  };

  if (spckApplicable) {
    if (!spckDataUnavailable) {
      // B7a defense-in-depth: if the class payload carries any roster/attendance IDs,
      // an active SPCK work belonging to a studentId outside that known class roster
      // proves the class roster is incomplete -> fail closed instead of miscounting.
      const knownClassStudentIds = new Set<string>();
      for (const stu of activeLmsStudents) {
        if (stu.id) knownClassStudentIds.add(stu.id);
      }
      for (const cs of rawCrmStudents) {
        const sid = String(cs?.student?.id || cs?.studentId || cs?.id || "").trim();
        if (sid) knownClassStudentIds.add(sid);
      }
      for (const s of slots) {
        for (const att of s?.studentAttendance || []) {
          const sid = String(att?.student?.id || att?.studentId || "").trim();
          if (sid) knownClassStudentIds.add(sid);
        }
      }
      if (knownClassStudentIds.size > 0) {
        const unlistedActiveIds = new Set<string>();
        for (const w of works) {
          const sid = String(w?.studentId || "").trim();
          if (sid && !knownClassStudentIds.has(sid)) {
            unlistedActiveIds.add(sid);
          }
        }
        if (unlistedActiveIds.size > 0) {
          spckDataUnavailable = true;
          spckDataUnavailableReason = redactSecrets(
            `[Incomplete Roster] Danh sách học viên lớp chưa đầy đủ (phát hiện ${unlistedActiveIds.size} học viên có bài SPCK hoạt động ngoài danh sách lớp).`
          );
        }
      }

      // Deterministic single-session bucketing + fail-closed active session conflict guard (P2.4 + A8 v3.9.25)
      const worksBySpckSession: Record<12 | 13 | 14, any[]> = {
        12: [],
        13: [],
        14: [],
      };
      if (!spckDataUnavailable) {
        const sessionConflictReasons: string[] = [];
        for (const w of works) {
          const res = inspectSpckWorkSession(w, slotIdToSession, {
            allSlotIdToSession,
            spckSessionToSlotId,
          });
          if (res.conflictReason) {
            sessionConflictReasons.push(res.conflictReason);
          } else if (res.sessionNumber !== null) {
            worksBySpckSession[res.sessionNumber].push(w);
          }
        }

        if (sessionConflictReasons.length > 0) {
          spckDataUnavailable = true;
          spckDataUnavailableReason = redactSecrets(
            sessionConflictReasons.length === 1
              ? sessionConflictReasons[0]
              : `${sessionConflictReasons[0]} (+${sessionConflictReasons.length - 1} xung đột khác)`
          );
        }
      }

      const spckMediaFieldsUnavailableForRun = Boolean(
        !spckDataUnavailable && input.spckMediaFieldsUnavailable
      );

      if (!spckDataUnavailable && isLegoClass) {
        // LEGO ROB4/ROB6 (2A): Session 12 is a normal class (exempt), and Sessions 13-14 share 1 photo-only SPCK requirement
        const clusterTargetSn: 13 | 14 =
          currentSessionNumber >= 14 || isFinishedClass ? 14 : 13;
        const clusterSlot = buildEmptySpckSlot(clusterTargetSn);
        clusterSlot.sessionOccurred = true;
        clusterSlot.isLegoCluster1314 = true;

        const clusterWorks = [...worksBySpckSession[13], ...worksBySpckSession[14]];

        const buildAttMapForSn = (sn: 13 | 14) => {
          const byId = new Map<string, string>();
          const byNorm = new Map<string, string>();
          const resolvedSlot = resolveSlotBySessionNumber(slots, sn);
          for (const att of resolvedSlot?.studentAttendance || []) {
            const sid = String(att?.student?.id || att?.studentId || "").trim();
            const sName = String(att?.student?.fullName || "").trim();
            const tag = normalizeAttendanceTag(att?.status);
            if (sid) byId.set(sid, tag);
            if (sName) byNorm.set(normalizeVietnameseName(sName), tag);
          }
          return { byId, byNorm };
        };
        const att13Map = buildAttMapForSn(13);
        const att14Map = clusterTargetSn === 14 ? buildAttMapForSn(14) : null;

        for (const stu of activeLmsStudents) {
          const normStuName = normalizeVietnameseName(stu.fullName);
          const tag13 = att13Map.byId.get(stu.id) || att13Map.byNorm.get(normStuName) || "UNMARKED";
          const tag14 = att14Map
            ? att14Map.byId.get(stu.id) || att14Map.byNorm.get(normStuName) || "UNMARKED"
            : null;
          const stuWorks = clusterWorks.filter(
            (w) => String(w?.studentId || "").trim() === stu.id
          );
          const absentAllOccurred =
            tag13 === "ABSENT" && (tag14 === null || tag14 === "ABSENT");
          if (absentAllOccurred && stuWorks.length === 0) {
            continue;
          }

          clusterSlot.requiredCount++;
          if (stuWorks.length === 0) {
            clusterSlot.missingUploadStudents.push(stu.fullName);
            totalMissingUploads++;
            continue;
          }

          clusterSlot.uploadedCount++;
          const bestWork =
            stuWorks.find(
              (w) =>
                (spckMediaFieldsUnavailableForRun || doesWorkHaveImageOrLink(w)) &&
                stripHtmlPlain(
                  w?.latestData?.comment || w?.latestData?.teacherComment || w?.comment || ""
                ).length > 0
            ) ||
            stuWorks.find((w) => !spckMediaFieldsUnavailableForRun && doesWorkHaveImageOrLink(w)) ||
            stuWorks.find(
              (w) =>
                stripHtmlPlain(
                  w?.latestData?.comment || w?.latestData?.teacherComment || w?.comment || ""
                ).length > 0
            ) ||
            stuWorks[0];

          if (!spckMediaFieldsUnavailableForRun && !doesWorkHaveImageOrLink(bestWork)) {
            clusterSlot.missingImageOrLinkStudents.push(stu.fullName);
            totalMissingMediaOrLinks++;
          }

          const spckComment = stripHtmlPlain(
            bestWork?.latestData?.comment ||
              bestWork?.latestData?.teacherComment ||
              bestWork?.comment ||
              ""
          );
          if (spckComment.length > 0) {
            clusterSlot.commentedCount++;
          } else {
            clusterSlot.missingTeacherCommentStudents.push(stu.fullName);
            totalMissingTeacherComments++;
          }
        }

        spckSlots[String(clusterTargetSn) as "13" | "14"] = clusterSlot;
      } else if (!spckDataUnavailable) {
        for (const sn of [12, 13, 14] as const) {
          const slotObj = resolveSlotBySessionNumber(slots, sn);
          const slotWorks = worksBySpckSession[sn];

          const occurred =
            currentSessionNumber >= sn || isFinishedClass || slotWorks.length > 0;
          const slotAudit = buildEmptySpckSlot(sn);
          slotAudit.sessionOccurred = occurred;

          if (occurred) {
            const attById = new Map<string, string>();
            const attByNorm = new Map<string, string>();
            for (const att of slotObj?.studentAttendance || []) {
              const sid = String(att?.student?.id || att?.studentId || "").trim();
              const sName = String(att?.student?.fullName || "").trim();
              const tag = normalizeAttendanceTag(att?.status);
              if (sid) attById.set(sid, tag);
              if (sName) attByNorm.set(normalizeVietnameseName(sName), tag);
            }

            for (const stu of activeLmsStudents) {
              const attTag =
                attById.get(stu.id) ||
                attByNorm.get(normalizeVietnameseName(stu.fullName)) ||
                "UNMARKED";
              // On sessions 12 & 13, ABSENT students are exempt from SPCK upload audit; session 14 requires everyone.
              if ((sn === 12 || sn === 13) && attTag === "ABSENT") {
                continue;
              }

              slotAudit.requiredCount++;
              const stuWorks = slotWorks.filter(
                (w) => String(w?.studentId || "").trim() === stu.id
              );
              const stuWork =
                stuWorks.find(
                  (w) =>
                    (spckMediaFieldsUnavailableForRun || doesWorkHaveImageOrLink(w)) &&
                    stripHtmlPlain(
                      w?.latestData?.comment || w?.latestData?.teacherComment || w?.comment || ""
                    ).length > 0
                ) ||
                stuWorks.find((w) => !spckMediaFieldsUnavailableForRun && doesWorkHaveImageOrLink(w)) ||
                stuWorks.find(
                  (w) =>
                    stripHtmlPlain(
                      w?.latestData?.comment || w?.latestData?.teacherComment || w?.comment || ""
                    ).length > 0
                ) ||
                stuWorks[0];

              if (!stuWork) {
                slotAudit.missingUploadStudents.push(stu.fullName);
                totalMissingUploads++;
                continue;
              }

              slotAudit.uploadedCount++;
              const latest = stuWork?.latestData || {};
              if (!spckMediaFieldsUnavailableForRun && !doesWorkHaveImageOrLink(stuWork)) {
                slotAudit.missingImageOrLinkStudents.push(stu.fullName);
                totalMissingMediaOrLinks++;
              }

              const spckComment = stripHtmlPlain(
                latest?.comment || latest?.teacherComment || stuWork?.comment || ""
              );
              if (spckComment.length > 0) {
                slotAudit.commentedCount++;
              } else {
                slotAudit.missingTeacherCommentStudents.push(stu.fullName);
                totalMissingTeacherComments++;
              }
            }
          }

          spckSlots[String(sn) as "12" | "13" | "14"] = slotAudit;
        }
      }
    }

    // Session 14 final evaluation & 3-part MindX comment check
    const slot14 = resolveSlotBySessionNumber(slots, 14);
    if (!spckExemptCourse && (currentSessionNumber >= 14 || isFinishedClass || Boolean(slot14))) {
      session14FinalEval.applicable = currentSessionNumber >= 14 || isFinishedClass;
      if (session14FinalEval.applicable) {
        const requiredCompetencyCount = isLegoClass ? 7 : 9;
        session14FinalEval.requiredCompetencyCount = requiredCompetencyCount;
        session14FinalEval.requiredCount = activeLmsStudents.length;
        const att14ById = new Map<string, any>();
        for (const att of slot14?.studentAttendance || []) {
          const sid = String(att?.student?.id || att?.studentId || "").trim();
          if (sid) att14ById.set(sid, att);
        }

        const rcById = new Map(
          (computedReportCard?.students || []).map((s) => [s.studentId, s])
        );

        for (const stu of activeLmsStudents) {
          const rcStu = rcById.get(stu.id);
          const att14 = att14ById.get(stu.id);
          const hasDirectDemoScore =
            Array.isArray(att14?.commentByAreas) &&
            att14.commentByAreas.some(
              (a: any) =>
                (String(a?.type || "").toUpperCase() === "DEMO" ||
                  Boolean(a?.courseProcessDemoId)) &&
                ((typeof a?.grade === "number" && a.grade > 0) ||
                  (Array.isArray(a?.demoQuestions) &&
                    a.demoQuestions.some((q: any) => Number(q?.score) > 0)))
            );
          const hasDemoScore =
            (rcStu?.final?.product?.value !== null &&
              rcStu?.final?.product?.value !== undefined) ||
            hasDirectDemoScore;
          const rateCount = Array.isArray(att14?.commentByAreas)
            ? att14.commentByAreas.filter(
                (a: any) =>
                  String(a?.type || "").toUpperCase() === "RATE" &&
                  Number.isFinite(Number(a?.grade)) &&
                  Number(a?.grade) > 0
              ).length
            : 0;
          const evalCriteriaCount = Array.isArray(att14?.evaluation?.criteria)
            ? att14.evaluation.criteria.filter((c: any) => {
                const v = Number(c?.level ?? c?.score ?? c?.grade);
                return Number.isFinite(v) && v > 0;
              }).length
            : 0;
          const hasAllRequiredCompetency =
            Math.max(rateCount, evalCriteriaCount) >= requiredCompetencyCount;
          const hasCompetency =
            hasAllRequiredCompetency &&
            ((rcStu?.final?.competency?.value !== null &&
              rcStu?.final?.competency?.value !== undefined) ||
              rateCount >= requiredCompetencyCount);
          const contentAreas = Array.isArray(att14?.commentByAreas)
            ? att14.commentByAreas
                .filter(
                  (a: any) =>
                    String(a?.type || "").toUpperCase() === "CONTENT" &&
                    stripHtmlPlain(a?.content).length > 0
                )
                .map((a: any) => stripHtmlPlain(a.content))
            : [];
          const combinedS14Comment = [
            stripHtmlPlain(att14?.comment || ""),
            ...contentAreas,
          ]
            .filter(Boolean)
            .join("\n");
          const has3Part =
            hasValidStudentLetterRecord(letterByStudentId.get(stu.id)) ||
            hasThreePartMindxComment(combinedS14Comment);

          if (hasDemoScore) session14FinalEval.demoScoredCount++;
          if (hasCompetency) session14FinalEval.competencyCompleteCount++;
          if (has3Part) session14FinalEval.mindx3PartCommentCount++;

          if (!hasDemoScore || !hasCompetency || !has3Part) {
            session14FinalEval.missingEvalStudents.push(stu.fullName);
          }
        }
      }
    }
  }

  const spckMediaFieldsUnavailable = Boolean(
    spckApplicable && !spckDataUnavailable && input.spckMediaFieldsUnavailable
  );
  const spckRosterCoverageWarning =
    spckApplicable && !spckDataUnavailable && input.spckRosterCoverageWarning
      ? redactSecrets(String(input.spckRosterCoverageWarning).trim())
      : "";
  const spckAudit: AdminSpckAuditSummary = {
    applicable: spckApplicable,
    ...(spckDataUnavailable
      ? {
          dataUnavailable: true,
          dataUnavailableReason: spckDataUnavailableReason,
        }
      : { dataUnavailable: false }),
    ...(spckMediaFieldsUnavailable ? { mediaFieldsUnavailable: true } : {}),
    ...(spckRosterCoverageWarning
      ? { rosterCoverageWarning: spckRosterCoverageWarning }
      : {}),
    slots: spckSlots,
    session14FinalEval,
    totalMissingUploads,
    totalMissingMediaOrLinks,
    totalMissingTeacherComments,
  };

  // ========================================================
  // TAB 4: > Buổi 9 SPCK Tasks on Teaching (Exempt PTB/CSB and LEGO ROB4/ROB6)
  // ========================================================
  const eligibleGt9 =
    !spckExemptCourse &&
    !isLegoClass &&
    currentSessionNumber >= 10 &&
    !isFinishedClass &&
    isConfirmedRunningStatus(status);
  const targetProgressPercent = mapSessionToTargetProgressPercent(currentSessionNumber);

  const remoteProject = teachingDetail?.project || null;
  const remoteTasks = teachingDetail?.tasks || [];
  const remoteProgress = teachingDetail?.taskProgress || {};

  const spckCompliance = evaluateTeachingSpckTasksCompliance({
    classCode,
    courseName,
    endDate,
    eligibleGt9,
    project: remoteProject,
    tasks: remoteTasks,
    activeStudentIds: activeTeachingStudents.map((s) => s.id),
  });
  const totalWeightPercent = spckCompliance.totalWeightPercent;
  const assignedStudentIdSet = spckCompliance.assignedStudentIdSet;
  const taskStatus = spckCompliance.taskStatus;

  let avgPct = 0;
  if (remoteTasks.length > 0 && activeTeachingStudents.length > 0) {
    let totalStuWeighted = 0;
    for (const st of activeTeachingStudents) {
      let stuScore = 0;
      for (const t of remoteTasks) {
        const pct = Number(remoteProgress[`${t.id}_${st.id}`] ?? 0);
        const w = Number(t.weight_percent) || 0;
        stuScore += (pct * w) / 100;
      }
      totalStuWeighted += stuScore;
    }
    avgPct = Math.round(totalStuWeighted / activeTeachingStudents.length);
  }

  const spckTasks: AdminSpckTeachingTasksSummary = {
    eligibleGt9,
    hasProject: Boolean(remoteProject?.id),
    projectId: remoteProject?.id ? Number(remoteProject.id) : null,
    projectName: remoteProject?.project_name || "",
    startDate:
      normalizeDateToIsoYmd(remoteProject?.start_date) || startDate,
    endDate:
      normalizeDateToIsoYmd(remoteProject?.end_date) || endDate,
    taskCount: remoteTasks.length,
    totalWeightPercent,
    assignedStudentCount: assignedStudentIdSet.size,
    averageProgressPercent: avgPct,
    targetProgressPercent,
    taskStatus,
  };

  // ========================================================
  // TAB 5: Early Warning Student Radar & Roster Drift
  // ========================================================
  const earlyWarnings: AdminEarlyWarningItem[] = [];
  const occurredSlots =
    latestOccurredSessionNumber > 0
      ? slots
          .map((s, i) => ({ s, sn: resolveSlotSessionNumber(s, i, isOneBasedSlots) }))
          .filter((x) => x.sn <= latestOccurredSessionNumber)
          .sort((a, b) => a.sn - b.sn)
          .map((x) => x.s)
      : [];

  // 5a. Consecutive absences >= 2
  if (occurredSlots.length >= 2) {
    const tail2 = occurredSlots.slice(-2);
    for (const stu of activeLmsStudents) {
      const absentBoth = tail2.every((slot) => {
        const att = (slot?.studentAttendance || []).find(
          (a: any) =>
            String(a?.student?.id || "").trim() === stu.id ||
            normalizeVietnameseName(a?.student?.fullName || "") ===
              normalizeVietnameseName(stu.fullName)
        );
        return normalizeAttendanceTag(att?.status) === "ABSENT";
      });
      if (absentBoth) {
        earlyWarnings.push({
          type: "CONSECUTIVE_ABSENCE",
          severity: "HIGH",
          studentName: stu.fullName,
          detail: `Vắng 2 buổi học liên tiếp gần nhất (Buổi ${occurredSlots.length - 1} & ${occurredSlots.length})`,
        });
      }
    }
  }

  // 5b. Consecutive missing BTVN >= 3 (Coding only)
  if (blockType === "CODING" && input.submissionGqlData) {
    const rawSubs = getRawSubmissionItems(input.submissionGqlData);
    const btvnLessons = extractBtvnLessonsFromGql(input.submissionGqlData).filter(
      (l) => currentSessionNumber > 1 && l.sessionNumber <= currentSessionNumber - 1
    );

    if (btvnLessons.length >= 3) {
      const tail3 = btvnLessons.slice(-3);
      for (const stu of activeLmsStudents) {
        const missedAll3 = tail3.every((lesson) => {
          const subs = rawSubs.filter((s) => {
            const rawSid = String(s?.studentId || s?.studentUid || "").trim();
            const canonicalStuId = subStudentAliasMap.get(rawSid) || rawSid;
            return (
              canonicalStuId === stu.id &&
              String(s?.lessonId || "").trim() === lesson.id
            );
          });
          return !subs.some((s) => {
            const st = String(s?.status || "").trim().toUpperCase();
            return (
              st === "MARKED" ||
              isLmsSubmittedStatus(st) ||
              st === "REDO" ||
              hasSubmissionUploadEvidence(s)
            );
          });
        });
        if (missedAll3) {
          earlyWarnings.push({
            type: "CONSECUTIVE_MISSING_BTVN",
            severity: "HIGH",
            studentName: stu.fullName,
            detail: `Không nộp BTVN 3 buổi liên tiếp (Buổi ${tail3.map((l) => l.sessionNumber).join(", ")})`,
          });
        }
      }
    }
  }

  // 5c. Low CP score (< 2.5/5)
  if (computedReportCard) {
    for (const stu of computedReportCard.students) {
      if (!stu.isActive) continue;
      for (const [label, stage] of [
        ["CP1", stu.cp1],
        ["CP2", stu.cp2],
      ] as const) {
        const vals = [stage.theory.value, stage.practice.value].filter(
          (v): v is number => v !== null && Number.isFinite(v)
        );
        if (vals.length > 0) {
          const avg = vals.reduce((a, b) => a + b, 0) / vals.length;
          if (avg < 2.5) {
            earlyWarnings.push({
              type: "LOW_CHECKPOINT_SCORE",
              severity: "HIGH",
              studentName: stu.fullName,
              detail: `Điểm ${label} dưới 2.5/5 (${avg.toFixed(1)}/5)`,
            });
          }
        }
      }
    }
  }

  // 5d. Roster Mismatch (LMS vs Teaching — tone-preserving so Trần Hà !== Trần Hạ)
  const studentsEndpointOk =
    Boolean(teachingDetail) &&
    !teachingDetail?.failedEndpoints?.includes("students");
  if (
    studentsEndpointOk &&
    (activeLmsStudents.length > 0 || activeTeachingStudents.length > 0)
  ) {
    const teachingToneSet = new Set(
      activeTeachingStudents.map((s) =>
        normalizeVietnameseNamePreserveTones(s.student_name)
      )
    );
    const missingOnTeaching = activeLmsStudents
      .filter(
        (s) => !teachingToneSet.has(normalizeVietnameseNamePreserveTones(s.fullName))
      )
      .map((s) => s.fullName);

    if (
      activeLmsStudents.length !== activeTeachingStudents.length ||
      missingOnTeaching.length > 0
    ) {
      earlyWarnings.push({
        type: "ROSTER_MISMATCH",
        severity: "MEDIUM",
        detail: `Lệch sĩ số LMS (${activeLmsStudents.length} HV) vs Teaching (${activeTeachingStudents.length} HV)${
          missingOnTeaching.length > 0
            ? ` — chưa khớp: ${missingOnTeaching.join(", ")}`
            : ""
        }`,
      });
    }
  }

  // 5e. Makeup debt (hocbu.php) — strictly pending/active debts only
  for (const m of input.teachingMakeupRows || []) {
    if (isCompletedOrCancelledMakeupStatus(m.status, m.attendanceStatus)) {
      continue;
    }
    earlyWarnings.push({
      type: "MAKEUP_DEBT",
      severity: "MEDIUM",
      studentName: m.studentName || undefined,
      detail: `Học bù ${m.sessionLabel || ""}: ${m.status}`.trim(),
    });
  }

  // B6 strict VERIFIED gate: ONLY VERIFIED when expectedCells > 0, compared === expected,
  // matched === expected, missing === 0, mismatched === 0, unmatched === 0, and sufficient data!
  const btvnSyncStatus: AdminCenterClassRecord["btvnSyncStatus"] =
    blockType !== "CODING"
      ? "IDLE"
      : btvnSummary.syncSeverity === "OUT_OF_SYNC" || btvnSummary.isOutOfSyncWithTeaching
      ? "OUT_OF_SYNC"
      : btvnSummary.syncSeverity === "INSUFFICIENT_DATA"
      ? "NEEDS_ATTENTION"
      : btvnSummary.syncSeverity === "EARLY_MONITOR"
      ? "IDLE"
      : btvnSummary.ungradedCellsCount > 0 && btvnSummary.gradedCellsCount === 0
      ? "NEEDS_ATTENTION"
      : Number(btvnSummary.expectedCells || 0) > 0 &&
        Number(btvnSummary.comparedCells || 0) === Number(btvnSummary.expectedCells || 0) &&
        Number(btvnSummary.matchedCells || 0) === Number(btvnSummary.expectedCells || 0) &&
        Number(btvnSummary.missingCells || 0) === 0 &&
        Number(btvnSummary.mismatchedCells || 0) === 0 &&
        Number(btvnSummary.unmatchedStudents || 0) === 0 &&
        !btvnSummary.hasInsufficientData
      ? "VERIFIED"
      : "IDLE";

  const spckTasksSyncStatus: AdminCenterClassRecord["spckTasksSyncStatus"] =
    taskStatus === "READY"
      ? "VERIFIED"
      : taskStatus === "MISSING_PROJECT"
      ? "MISSING"
      : taskStatus === "INCOMPLETE_TASKS" || taskStatus === "NEEDS_STUDENT_ASSIGN"
      ? "INCOMPLETE"
      : "IDLE";

  return {
    classCode,
    centerCode,
    lmsClassId,
    courseName,
    blockType,
    isMakeupClass,
    status,
    startDate,
    endDate,
    currentSessionNumber,
    currentSessionDate: evaluatedSessionDate,
    timeSlot: input.teachingScheduleEntry?.timeSlot || "",
    mainTeacher,
    assistantTeacher,
    specialEvent:
      !teachingSessNum || currentSessionNumber <= 0 || teachingSessNum === currentSessionNumber
        ? input.teachingScheduleEntry?.specialEvent || ""
        : "",
    activeStudentCount: activeLmsStudents.length,
    teachingStudentCount: activeTeachingStudents.length,
    weeklyOpsJson: JSON.stringify(weeklyOps),
    btvnSummaryJson: JSON.stringify(btvnSummary),
    spckAuditJson: JSON.stringify(spckAudit),
    spckTasksJson: JSON.stringify(spckTasks),
    earlyWarningsJson: JSON.stringify(earlyWarnings),
    lmsReportCardSnapshotJson: reportCardSnapshot
      ? JSON.stringify(reportCardSnapshot)
      : "{}",
    btvnSyncStatus,
    btvnSyncedAt:
      btvnSyncStatus === "VERIFIED" ? new Date(nowMs).toISOString() : null,
    btvnLastError: null,
    spckTasksSyncStatus,
    spckTasksSyncedAt:
      spckTasksSyncStatus === "VERIFIED" ? new Date(nowMs).toISOString() : null,
    spckTasksLastError: null,
    lastScannedAt: new Date(nowMs).toISOString(),
    lastError: null,
  };
}

function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    const parsed = JSON.parse(raw);
    return parsed ?? fallback;
  } catch {
    return fallback;
  }
}

function extractTeacherMetaFromWeeklyJson(
  rawWeeklyJson: string | null | undefined
): PersistedWeeklyTeacherMeta | null {
  const parsed = safeJsonParse<Record<string, any>>(rawWeeklyJson, {});
  if (parsed && typeof parsed._teacherMeta === "object" && parsed._teacherMeta !== null) {
    return parsed._teacherMeta as PersistedWeeklyTeacherMeta;
  }
  return null;
}

export function mapAdminClassRecordToDto(
  row: AdminCenterClassRecord,
  teachingBaseOrigin: string = "https://teachingmindx.top"
): AdminClassRowDto {
  const origin = teachingBaseOrigin.replace(/\/+$/, "");
  const defaultWeeklyOps: AdminWeeklyOpsSummary = {
    evaluatedSessionNumber: row.currentSessionNumber,
    evaluatedSessionDate: row.currentSessionDate,
    attendanceStatus: "NOT_DUE",
    presentCount: 0,
    absentCount: 0,
    unmarkedCount: 0,
    hasSummaryAndHomework: false,
    commentedPresentCount: 0,
    missingCommentStudentNames: [],
    zaloStatus: "",
    zaloDeadline: "",
    isZaloLateOrMissing: false,
    lmsCheckStatus: "",
    lmsDeadline: "",
    isLmsLateOrMissing: false,
    checkIssueNote: "",
    checkpointAlert: null,
    evaluatedSessionTeacher: row.mainTeacher || "",
    isSessionTeacherDifferent: false,
  };
  const defaultBtvn: AdminBtvnCodingSummary = {
    applicable: row.blockType === "CODING",
    latestHomeworkSessionNumber: 0,
    submittedCount: 0,
    expectedCount: 0,
    submissionRatePercent: 0,
    lowSubmissionWarning: false,
    ungradedCellsCount: 0,
    ungradedSessions: [],
    gradedCellsCount: 0,
    redoCellsCount: 0,
    notSubmittedCellsCount: 0,
    teachingDeclaredBtvnSessions: [],
    teachingScoredCellsCount: 0,
    isOutOfSyncWithTeaching: false,
  };
  const emptySlot = (sn: 12 | 13 | 14): AdminSpckSlotAuditItem => ({
    sessionNumber: sn,
    sessionOccurred: false,
    requiredCount: 0,
    uploadedCount: 0,
    commentedCount: 0,
    missingUploadStudents: [],
    missingImageOrLinkStudents: [],
    missingTeacherCommentStudents: [],
  });
  const defaultSpck: AdminSpckAuditSummary = {
    applicable: false,
    dataUnavailable: false,
    mediaFieldsUnavailable: false,
    slots: { "12": emptySlot(12), "13": emptySlot(13), "14": emptySlot(14) },
    session14FinalEval: {
      applicable: false,
      requiredCount: 0,
      demoScoredCount: 0,
      competencyCompleteCount: 0,
      mindx3PartCommentCount: 0,
      missingEvalStudents: [],
    },
    totalMissingUploads: 0,
    totalMissingMediaOrLinks: 0,
    totalMissingTeacherComments: 0,
  };
  const rowSpckExempt =
    isAdminSpckExemptClass(row.classCode, row.courseName) ||
    isLegoRoboticsClassCode(row.classCode, row.courseName);
  const defaultTasks: AdminSpckTeachingTasksSummary = {
    eligibleGt9:
      !rowSpckExempt && row.currentSessionNumber >= 10 && isConfirmedRunningStatus(row.status),
    hasProject: false,
    projectId: null,
    projectName: "",
    startDate: row.startDate,
    endDate: row.endDate,
    taskCount: 0,
    totalWeightPercent: 0,
    assignedStudentCount: 0,
    averageProgressPercent: 0,
    targetProgressPercent: mapSessionToTargetProgressPercent(row.currentSessionNumber),
    taskStatus:
      !rowSpckExempt && row.currentSessionNumber >= 10 && isConfirmedRunningStatus(row.status)
        ? "MISSING_PROJECT"
        : "NOT_ELIGIBLE",
  };

  const parsedWeeklyRaw = safeJsonParse<
    Partial<AdminWeeklyOpsSummary> & { _teacherMeta?: PersistedWeeklyTeacherMeta }
  >(row.weeklyOpsJson, {});
  const { _teacherMeta: teacherMeta, ...parsedWeeklyClean } = parsedWeeklyRaw || {};
  const mergedWeeklyOps: AdminWeeklyOpsSummary = {
    ...defaultWeeklyOps,
    ...parsedWeeklyClean,
  };

  return {
    classCode: row.classCode,
    centerCode: row.centerCode,
    lmsClassId: row.lmsClassId,
    courseName: row.courseName,
    blockType: row.blockType,
    isMakeupClass: Boolean(row.isMakeupClass),
    status: row.status,
    startDate: row.startDate,
    endDate: row.endDate,
    currentSessionNumber: row.currentSessionNumber,
    currentSessionDate: row.currentSessionDate,
    timeSlot: row.timeSlot,
    mainTeacher: row.mainTeacher,
    assistantTeacher: row.assistantTeacher,
    specialEvent: row.specialEvent,
    activeStudentCount: row.activeStudentCount,
    teachingStudentCount: row.teachingStudentCount,
    weeklyOps: mergedWeeklyOps,
    btvnSummary: {
      ...defaultBtvn,
      ...safeJsonParse<Partial<AdminBtvnCodingSummary>>(row.btvnSummaryJson, {}),
    },
    spckAudit: (() => {
      const parsedSpck = safeJsonParse<Partial<AdminSpckAuditSummary>>(
        row.spckAuditJson,
        {}
      );
      return {
        ...defaultSpck,
        ...parsedSpck,
        ...(parsedSpck.dataUnavailableReason
          ? { dataUnavailableReason: redactSecrets(parsedSpck.dataUnavailableReason) }
          : {}),
        ...(parsedSpck.rosterCoverageWarning
          ? { rosterCoverageWarning: redactSecrets(parsedSpck.rosterCoverageWarning) }
          : {}),
      };
    })(),
    spckTasks: {
      ...defaultTasks,
      ...safeJsonParse<Partial<AdminSpckTeachingTasksSummary>>(row.spckTasksJson, {}),
    },
    earlyWarnings: safeJsonParse<AdminEarlyWarningItem[]>(row.earlyWarningsJson, []),
    btvnSyncStatus: row.btvnSyncStatus,
    btvnSyncedAt: row.btvnSyncedAt,
    btvnLastError: row.btvnLastError ? redactSecrets(row.btvnLastError) : null,
    spckTasksSyncStatus: row.spckTasksSyncStatus,
    spckTasksSyncedAt: row.spckTasksSyncedAt,
    spckTasksLastError: row.spckTasksLastError ? redactSecrets(row.spckTasksLastError) : null,
    lastScannedAt: row.lastScannedAt,
    lastError: row.lastError ? redactSecrets(row.lastError) : null,
    lmsCommentsUrl: buildLmsClassCommentsUrl({
      lmsBaseUrl: config.lmsUrl,
      classCode: row.classCode,
      lmsClassId: row.lmsClassId || undefined,
      tab: 10,
    }),
    lmsHomeworkUrl: buildLmsClassCommentsUrl({
      lmsBaseUrl: config.lmsUrl,
      classCode: row.classCode,
      lmsClassId: row.lmsClassId || undefined,
      tab: 3,
    }),
    teachingScoreBoardUrl: `${origin}/diem-tong-ket.php?class_code=${encodeURIComponent(row.classCode)}`,
    teachingStudentsUrl: `${origin}/hocsinh.php?class_code=${encodeURIComponent(row.classCode)}`,
    teachingProgressUrl: `${origin}/duan_tiendo_hocsinh.php?class_code=${encodeURIComponent(row.classCode)}`,
    ...(teacherMeta?.mainTeacherId !== undefined
      ? { mainTeacherId: teacherMeta.mainTeacherId }
      : {}),
    ...(teacherMeta?.mainTeacherUsername
      ? { mainTeacherUsername: teacherMeta.mainTeacherUsername }
      : {}),
    ...(teacherMeta?.assistantTeacherId !== undefined
      ? { assistantTeacherId: teacherMeta.assistantTeacherId }
      : {}),
    ...(teacherMeta?.assistantTeacherUsername
      ? { assistantTeacherUsername: teacherMeta.assistantTeacherUsername }
      : {}),
    ...(teacherMeta?.teachingInstructorUsername
      ? { teachingInstructorUsername: teacherMeta.teachingInstructorUsername }
      : {}),
    ...(mergedWeeklyOps.bcnbWeekVerified !== undefined
      ? { bcnbWeekVerified: mergedWeeklyOps.bcnbWeekVerified }
      : {}),
  };
}

export function buildAdminOverviewResponse(options?: {
  includeMakeup?: boolean;
  centerCode?: string;
  makeupRecords?: TeachingHocBuEntry[];
}): AdminCenterOverviewResponse {
  const adminCfg = getDynamicAdminConfig();
  const centerCode = (options?.centerCode || adminCfg.adminCenterCode || "205ALHP")
    .trim()
    .toUpperCase();
  const includeMakeup = Boolean(options?.includeMakeup);

  const rawRows = adminCenterRepo
    .listClasses({ centerCode, includeMakeup })
    .filter(
      (r) =>
        !isAdminUnstartedOrPendingClass({
          status: r.status,
          currentSessionNumber: r.currentSessionNumber,
          hasSlots: true,
        })
    );

  const classSourceConflictsByCode = new Map<string, string[]>();
  for (const r of rawRows) {
    const meta = extractTeacherMetaFromWeeklyJson(r.weeklyOpsJson);
    if (meta?.teacherSourceConflicts && meta.teacherSourceConflicts.length > 0) {
      classSourceConflictsByCode.set(r.classCode, meta.teacherSourceConflicts);
    }
  }

  const classes = rawRows.map((r) => mapAdminClassRecordToDto(r, "https://teachingmindx.top"));

  // Load immutable snapshots, Delta report, teacher directory, and Tier-3 identity links
  const latestRunRaw = adminCenterRepo.getLatestScanRun(centerCode);
  const latestRunSummary = safeJsonParse<Record<string, any>>(
    latestRunRaw?.summaryJson,
    {}
  );

  const latestSnapRecord =
    adminCenterRepo.getLatestScanSnapshot(centerCode, {
      ruleVersion: ADMIN_REPORT_RULE_VERSION,
    }) || adminCenterRepo.getLatestScanSnapshot(centerCode);
  const latestSnapshot = parseSnapshotRecordToDto(latestSnapRecord);

  const previousSnapRecord = latestSnapshot
    ? adminCenterRepo.getPreviousScanSnapshot(
        centerCode,
        latestSnapshot.snapshotId,
        {
          scanIncludeMakeup: latestSnapshot.scanIncludeMakeup,
          ruleVersion: latestSnapshot.ruleVersion,
        }
      )
    : undefined;
  const previousSnapshot = parseSnapshotRecordToDto(previousSnapRecord);
  const deltaReport =
    latestSnapshot && previousSnapshot
      ? computeAdminDeltaReport(latestSnapshot, previousSnapshot)
      : null;

  const latestClassUpdatedAt = adminCenterRepo.getLatestClassUpdatedAt(centerCode);
  const snapshotStaleAfterMutation = Boolean(
    latestSnapshot &&
      latestClassUpdatedAt &&
      isTimestampStrictlyNewer(latestClassUpdatedAt, latestSnapshot.createdAt)
  );

  const directory = adminCenterRepo.listTeacherDirectory(centerCode);
  const directoryById = new Map(
    directory.map((d) => [String(d.lmsTeacherId || "").trim(), d])
  );
  const activeTeachers = directory.filter((t) => t.isActive === 1).length;
  const explicitDirComplete =
    typeof latestRunSummary.teacherDirectoryComplete === "boolean"
      ? latestRunSummary.teacherDirectoryComplete
      : latestSnapshot?.sourceCompleteness?.teacherDirectoryComplete;
  const directoryComplete = directory.length > 0 && explicitDirComplete !== false;

  const directoryStatus: AdminTeacherDirectoryStatusDto = {
    centerCode,
    totalTeachers: directory.length,
    activeTeachers,
    directoryComplete,
    directoryRunId:
      directory[0]?.directoryRunId ||
      (typeof latestRunSummary.teacherDirectoryRunId === "string"
        ? latestRunSummary.teacherDirectoryRunId
        : null),
    syncedAt:
      directory[0]?.syncedAt ||
      (typeof latestRunSummary.teacherDirectorySyncedAt === "string"
        ? latestRunSummary.teacherDirectorySyncedAt
        : null),
    ...(typeof latestRunSummary.teacherDirectoryError === "string" &&
    latestRunSummary.teacherDirectoryError.trim()
      ? { error: redactSecrets(latestRunSummary.teacherDirectoryError) }
      : {}),
  };

  const rawIdentityLinks = adminCenterRepo.listTeacherIdentityLinks(centerCode);
  const teacherIdentityLinks: AdminTeacherIdentityLinkDto[] = rawIdentityLinks.map(
    (link) => {
      const dirEntry = directoryById.get(String(link.lmsTeacherId || "").trim());
      return {
        id: link.id,
        centerCode: link.centerCode,
        exactNameTones: link.exactNameTones,
        lmsTeacherId: link.lmsTeacherId,
        ...(dirEntry?.fullName ? { teacherFullName: dirEntry.fullName } : {}),
        ...(dirEntry?.username ? { teacherUsername: dirEntry.username } : {}),
        hasVerifiedWorkEmail: Boolean(
          dirEntry && dirEntry.isActive === 1 && String(dirEntry.workEmail || "").trim()
        ),
        confirmedBy: link.confirmedBy,
        status: link.status,
        invalidatedReason: link.invalidatedReason,
        confirmedAt: link.confirmedAt,
        updatedAt: link.updatedAt,
      };
    }
  );

  // Enrich class rows with 3-tier identity statuses
  for (const cls of classes) {
    const clsConflicts = classSourceConflictsByCode.get(cls.classCode) || [];
    const mainResolved = resolveTeacherIdentity3Tier({
      centerCode,
      lmsTeacherId: cls.mainTeacherId,
      username: cls.mainTeacherUsername,
      displayName: cls.mainTeacher,
      teachingUsername: cls.teachingInstructorUsername,
      sourceConflicts: clsConflicts,
      directory,
      directoryComplete,
      identityLinks: rawIdentityLinks,
    });
    cls.mainTeacherIdentityStatus = mainResolved.status;

    if (
      cls.weeklyOps.evaluatedSessionTeacher ||
      cls.weeklyOps.evaluatedSessionTeacherId ||
      cls.weeklyOps.evaluatedSessionTeacherPresence === "MULTI_TEACHER"
    ) {
      const evalResolved = resolveTeacherIdentity3Tier({
        centerCode,
        lmsTeacherId: cls.weeklyOps.evaluatedSessionTeacherId,
        username: cls.weeklyOps.evaluatedSessionTeacherUsername,
        displayName: cls.weeklyOps.evaluatedSessionTeacher,
        presenceState: cls.weeklyOps.evaluatedSessionTeacherPresence,
        multiTeacherCandidates: cls.weeklyOps.evaluatedSessionTeacherCandidates,
        directory,
        directoryComplete,
        identityLinks: rawIdentityLinks,
      });
      cls.weeklyOps.evaluatedSessionTeacherIdentityStatus = evalResolved.status;
    }
  }

  const { instructors, campusZaloSummaryText } = buildInstructorSummariesAndCampusText(
    classes,
    centerCode,
    {
      identityContext: {
        directory,
        directoryComplete,
        identityLinks: rawIdentityLinks,
        classSourceConflictsByCode,
        snapshotItems: latestSnapshot?.items,
      },
    }
  );

  // Đợt 2B: Populate safe unresolved email audits & per-instructor 24h reminder/unresolved state
  const rawUnresolvedEmailAudits = adminCenterRepo.listUnresolvedEmailAudits(centerCode);
  const unresolvedEmailAudits: AdminEmailAuditSummaryDto[] = rawUnresolvedEmailAudits.map(
    (row) => ({
      id: row.id,
      auditUuid: row.auditUuid,
      kind: row.kind,
      batchUuid: row.batchUuid ?? null,
      centerCode: row.centerCode,
      snapshotId: row.snapshotId,
      targetKey: row.targetKey,
      recipientSha256: row.recipientSha256,
      previewDigest: row.previewDigest,
      contentSha256: row.contentSha256,
      csvSha256: row.csvSha256 ?? null,
      mode: row.mode,
      deliveryStatus: row.deliveryStatus,
      acceptedCount: Number(row.acceptedCount || 0),
      rejectedCount: Number(row.rejectedCount || 0),
      issueCount: Number(row.issueCount || 0),
      errorMessage: row.errorMessage
        ? redactEmailAddresses(redactSecrets(row.errorMessage))
        : null,
      reconciledAt: row.reconciledAt ?? null,
      reconciledBy: row.reconciledBy ?? null,
      reconcileNote: row.reconcileNote
        ? redactEmailAddresses(redactSecrets(row.reconcileNote))
        : null,
      activelySending:
        row.deliveryStatus === "SENDING" &&
        isEmailAuditActivelySendingInProcess(row.auditUuid),
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    })
  );

  // P2-2: Index ALL unresolved audits (across ALL kinds including MANAGER_REPORT!)
  // by BOTH targetKey AND recipientSha256 for 100% parity with reserveEmailSendIntent
  // and evaluateTeacherPackageFromSnapshot.
  const unresolvedAuditByTargetKey = new Map<string, AdminEmailAuditSummaryDto>();
  const unresolvedAuditByRecipientSha = new Map<string, AdminEmailAuditSummaryDto>();
  for (const audit of unresolvedEmailAudits) {
    const tKey = String(audit.targetKey || "").trim();
    if (tKey && !unresolvedAuditByTargetKey.has(tKey)) {
      unresolvedAuditByTargetKey.set(tKey, audit);
    }
    const rSha = String(audit.recipientSha256 || "").trim().toLowerCase();
    if (rSha && !unresolvedAuditByRecipientSha.has(rSha)) {
      unresolvedAuditByRecipientSha.set(rSha, audit);
    }
  }

  // Unique username -> directory record lookup (fallback if lmsTeacherId is absent on instructor summary)
  const directoryByUsername = new Map<string, (typeof directory)[number] | null>();
  for (const entry of directory) {
    const uname = String(entry.username || "").trim().toLowerCase();
    if (!uname) continue;
    if (directoryByUsername.has(uname)) {
      directoryByUsername.set(uname, null); // ambiguous -> do not guess
    } else {
      directoryByUsername.set(uname, entry);
    }
  }

  const recentReminderMap = adminCenterRepo.listRecentTeacherReminderTimestamps(
    centerCode,
    86400
  );

  for (const inst of instructors) {
    const candidateKeys = Array.from(
      new Set(
        [
          inst.teacherKey,
          inst.lmsTeacherId ? `id:${inst.lmsTeacherId}` : "",
          inst.lmsTeacherId || "",
        ]
          .map((k) => String(k || "").trim())
          .filter(Boolean)
      )
    );

    let matchedRemindedAt: string | null = null;
    let matchedRemindedMs = Number.NEGATIVE_INFINITY;
    for (const key of candidateKeys) {
      const ts = recentReminderMap[key];
      if (!ts) continue;
      const parsedMs = Date.parse(ts);
      if (Number.isFinite(parsedMs)) {
        if (parsedMs > matchedRemindedMs) {
          matchedRemindedMs = parsedMs;
          matchedRemindedAt = ts;
        }
      } else if (!matchedRemindedAt) {
        matchedRemindedAt = ts;
      }
    }

    const candidateAudits: AdminEmailAuditSummaryDto[] = [];
    for (const key of candidateKeys) {
      const audit = unresolvedAuditByTargetKey.get(key);
      if (audit) candidateAudits.push(audit);
    }

    const instDirEntry =
      (inst.lmsTeacherId
        ? directoryById.get(String(inst.lmsTeacherId).trim())
        : undefined) ||
      (inst.username
        ? directoryByUsername.get(String(inst.username).trim().toLowerCase()) || undefined
        : undefined);
    const dirWorkEmail = String(instDirEntry?.workEmail || "").trim().toLowerCase();
    if (dirWorkEmail) {
      const recipientSha = crypto
        .createHash("sha256")
        .update(dirWorkEmail, "utf8")
        .digest("hex");
      const shaAudit = unresolvedAuditByRecipientSha.get(recipientSha);
      if (shaAudit) {
        candidateAudits.push(shaAudit);
      }
    }

    let matchedUnresolved: AdminEmailAuditSummaryDto | null = null;
    for (const audit of candidateAudits) {
      if (
        !matchedUnresolved ||
        Number(audit.id ?? 0) > Number(matchedUnresolved.id ?? 0)
      ) {
        matchedUnresolved = audit;
      }
    }

    inst.lastRemindedAt = matchedRemindedAt;
    inst.recentlyReminded24h = Boolean(matchedRemindedAt);
    inst.hasUnresolvedEmailAudit = Boolean(matchedUnresolved);
    inst.unresolvedEmailAuditUuid = matchedUnresolved?.auditUuid || null;
  }

  let runningClasses = 0;
  let codingClasses = 0;
  let roboticsClasses = 0;
  let weeklyOpsIssuesCount = 0;
  let codingBtvnIssuesCount = 0;
  let codingUngradedSubmissionsTotal = 0;
  let spckAuditIssuesCount = 0;
  let gt9ClassesTotal = 0;
  let gt9MissingTasksCount = 0;
  let earlyWarningsTotal = 0;
  let rosterMismatchClassesCount = 0;
  let makeupDebtClassesCount = 0;
  let zaloOverdueIssuesCount = 0;
  let lmsOverdueIssuesCount = 0;
  let unverifiedBcnbClassesCount = 0;
  let btvnEarlyMonitorClassesCount = 0;
  let btvnInsufficientDataClassesCount = 0;

  for (const c of classes) {
    if (isConfirmedRunningStatus(c.status)) runningClasses++;
    if (c.blockType === "ROBOTICS") roboticsClasses++;
    else codingClasses++;

    const bcnbOk =
      c.weeklyOps.bcnbWeekVerified !== false && c.bcnbWeekVerified !== false;
    const zaloOverdue =
      bcnbOk &&
      (c.weeklyOps.zaloChannelState
        ? c.weeklyOps.zaloChannelState === "OVERDUE"
        : Boolean(c.weeklyOps.isZaloLateOrMissing));
    const lmsOverdue =
      bcnbOk &&
      (c.weeklyOps.lmsChannelState
        ? c.weeklyOps.lmsChannelState === "OVERDUE"
        : Boolean(c.weeklyOps.isLmsLateOrMissing));
    if (zaloOverdue) zaloOverdueIssuesCount++;
    if (lmsOverdue) lmsOverdueIssuesCount++;
    if (
      !bcnbOk ||
      c.weeklyOps.zaloChannelState === "UNVERIFIED" ||
      c.weeklyOps.lmsChannelState === "UNVERIFIED"
    ) {
      unverifiedBcnbClassesCount++;
    }

    const hasWeeklyIssue =
      c.weeklyOps.attendanceStatus === "NOT_MARKED" ||
      c.weeklyOps.attendanceStatus === "PARTIAL" ||
      (c.weeklyOps.evaluatedSessionNumber > 0 && !c.weeklyOps.hasSummaryAndHomework) ||
      c.weeklyOps.missingCommentStudentNames.length > 0 ||
      zaloOverdue ||
      lmsOverdue ||
      Boolean(
        c.weeklyOps.checkpointAlert &&
          !c.weeklyOps.checkpointAlert.isMakeupPendingOnly &&
          c.weeklyOps.checkpointAlert.missingScoreCount > 0
      );
    if (hasWeeklyIssue) weeklyOpsIssuesCount++;

    if (c.blockType === "CODING" && c.btvnSummary.applicable) {
      codingUngradedSubmissionsTotal += c.btvnSummary.ungradedCellsCount;
      const btvnSeverity = c.btvnSummary.syncSeverity;
      if (btvnSeverity === "EARLY_MONITOR") {
        btvnEarlyMonitorClassesCount++;
      }
      if (
        btvnSeverity === "INSUFFICIENT_DATA" ||
        Boolean(c.btvnSummary.hasInsufficientData) ||
        Number(c.btvnSummary.unmatchedStudents || 0) > 0
      ) {
        btvnInsufficientDataClassesCount++;
      }
      const isOutOfSync = btvnSeverity
        ? btvnSeverity === "OUT_OF_SYNC"
        : Boolean(c.btvnSummary.isOutOfSyncWithTeaching);
      if (
        c.btvnSummary.ungradedCellsCount > 0 ||
        c.btvnSummary.lowSubmissionWarning ||
        isOutOfSync
      ) {
        codingBtvnIssuesCount++;
      }
    }

    if (
      c.spckAudit.applicable &&
      !c.spckAudit.dataUnavailable &&
      (c.spckAudit.totalMissingUploads > 0 ||
        c.spckAudit.totalMissingMediaOrLinks > 0 ||
        c.spckAudit.totalMissingTeacherComments > 0)
    ) {
      spckAuditIssuesCount++;
    }

    if (c.spckTasks.eligibleGt9) {
      gt9ClassesTotal++;
      if (c.spckTasks.taskStatus !== "READY") {
        gt9MissingTasksCount++;
      }
    }

    earlyWarningsTotal += c.earlyWarnings.length;
    if (c.earlyWarnings.some((w) => w.type === "ROSTER_MISMATCH")) {
      rosterMismatchClassesCount++;
    }
    if (c.earlyWarnings.some((w) => w.type === "MAKEUP_DEBT")) {
      makeupDebtClassesCount++;
    }
  }

  let conflictReviewTeachersCount = 0;
  let needsConfirmTeachersCount = 0;
  for (const inst of instructors) {
    if (inst.identityStatus === "CONFLICT_REVIEW") conflictReviewTeachersCount++;
    else if (inst.identityStatus === "NEEDS_FIRST_CONFIRM") needsConfirmTeachersCount++;
  }

  const kpis: AdminOverviewKpis = {
    totalClasses: classes.length,
    runningClasses,
    codingClasses,
    roboticsClasses,
    weeklyOpsIssuesCount,
    codingBtvnIssuesCount,
    codingUngradedSubmissionsTotal,
    spckAuditIssuesCount,
    gt9ClassesTotal,
    gt9MissingTasksCount,
    earlyWarningsTotal,
    rosterMismatchClassesCount,
    makeupDebtClassesCount,
    zaloOverdueIssuesCount,
    lmsOverdueIssuesCount,
    unverifiedBcnbClassesCount,
    btvnEarlyMonitorClassesCount,
    btvnInsufficientDataClassesCount,
    conflictReviewTeachersCount,
    needsConfirmTeachersCount,
  };

  const maskSimple = (u: string) =>
    !u
      ? ""
      : u.includes("@")
      ? u.replace(/^(.{2})(.*)(@.*)$/, "$1***$3")
      : u.length > 3
      ? `${u.slice(0, 2)}***${u.slice(-1)}`
      : "***";

  // Đợt 2B: Safe public SMTP/Email status (0 raw passwords, 0 raw emails!) + Outbound Dispatch Guard
  const smtpCfg = getDynamicSmtpAndEmailConfig();
  const safeEmailConfigIssues: string[] = [
    ...smtpCfg.configIssues,
    ...(smtpCfg.trialRecipientIssue ? [smtpCfg.trialRecipientIssue] : []),
    ...(smtpCfg.invalidManagerAllowlistCount > 0
      ? [
          `ADMIN_EMAIL_MANAGER_ALLOWLIST có ${smtpCfg.invalidManagerAllowlistCount} địa chỉ không hợp lệ đã bị loại bỏ.`,
        ]
      : []),
  ].map((issue) => redactEmailAddresses(redactSecrets(issue)));

  let outboundDispatchGuardLocked = false;
  let outboundDispatchGuardStatus: string = "ALLOWED";
  let outboundDispatchGuardReason: string | null = null;
  try {
    const guardCheck = checkOutboundDispatchGuard();
    outboundDispatchGuardLocked = !guardCheck.allowed;
    outboundDispatchGuardStatus = guardCheck.status;
    outboundDispatchGuardReason = guardCheck.allowed
      ? null
      : redactEmailAddresses(redactSecrets(guardCheck.reason));
  } catch (guardErr: unknown) {
    outboundDispatchGuardLocked = true;
    outboundDispatchGuardStatus = "CORRUPT";
    outboundDispatchGuardReason = redactEmailAddresses(sanitizeErrorMessage(guardErr));
  }

  const emailConfigStatus = {
    hasSmtpConfig: smtpCfg.isConfigured,
    smtpHostMasked: maskSmtpHost(smtpCfg.host),
    smtpPort: smtpCfg.port,
    smtpTlsMode: smtpCfg.tlsMode,
    hasTrialEmail: smtpCfg.hasTrialRecipient,
    trialEmailMasked: smtpCfg.trialRecipientMasked,
    managerAllowlistCount: smtpCfg.managerAllowlistCount,
    managerAllowlistMasked: [...smtpCfg.managerAllowlistMasked],
    configIssues: safeEmailConfigIssues,
    outboundDispatchGuardLocked,
    outboundDispatchGuardStatus,
    outboundDispatchGuardReason,
  } as AdminEmailConfigPublicStatusDto;

  const autoSyncStatus = getAdminAutoSyncStatus(centerCode);

  const rawProgress = getAdminScanProgressState();
  return {
    success: true,
    centerCode,
    hasAdminLmsAuth: Boolean(adminCfg.adminLmsUsername && adminCfg.adminLmsPassword),
    adminLmsUsernameMasked: maskSimple(adminCfg.adminLmsUsername),
    adminTeachingUsernameMasked: maskSimple(adminCfg.adminTeachingUsername),
    teachingBaseOrigin: "https://teachingmindx.top",
    scanProgress: {
      ...rawProgress,
      lastError: rawProgress.lastError ? redactSecrets(rawProgress.lastError) : null,
    },
    latestScanRun: latestRunRaw
      ? {
          runId: latestRunRaw.runId,
          scanScope: latestRunRaw.scanScope,
          status: latestRunRaw.status,
          totalClasses: latestRunRaw.totalClasses,
          scannedClasses: latestRunRaw.scannedClasses,
          startedAt: latestRunRaw.startedAt,
          finishedAt: latestRunRaw.finishedAt,
        }
      : null,
    kpis,
    classes,
    instructors,
    campusZaloSummaryText,
    makeupRecords: options?.makeupRecords || [],
    latestSnapshot,
    deltaReport,
    snapshotStaleAfterMutation,
    latestClassUpdatedAt,
    directoryStatus,
    teacherIdentityLinks,
    emailConfigStatus,
    autoSyncStatus,
    unresolvedEmailAudits,
  };
}

// =========================================================================
// Live LMS GraphQL Scanner (inside single BrowserContext + Admin role swap)
// =========================================================================

const FALLBACK_CLASSES_QUERY = `
  query AdminSearchClasses($text: String, $pageIndex: Int, $itemsPerPage: Int) {
    classes(payload: { filter_textSearch: $text, pageIndex: $pageIndex, itemsPerPage: $itemsPerPage }) {
      data {
        id
        name
        status
        startDate
        endDate
        course {
          id
          name
        }
        teachers {
          isActive
          role {
            name
          }
          teacher {
            id
            fullName
            username
          }
        }
      }
      pagination {
        total
      }
    }
  }
`;

const MINIMAL_CLASSES_QUERY = `
  query AdminSearchClassesMinimal($text: String) {
    classes(payload: { filter_textSearch: $text }) {
      data {
        id
        name
        status
        startDate
        endDate
      }
    }
  }
`;

const CAMPUS_CLASSES_BY_CENTRE_QUERY = `
  query AdminCampusClassesByCentre($centres: [String], $status: [String], $pageIndex: Int, $itemsPerPage: Int) {
    classes(payload: { centre_in: $centres, status_in: $status, pageIndex: $pageIndex, itemsPerPage: $itemsPerPage }) {
      data {
        id
        name
        status
        startDate
        endDate
        course {
          id
          name
        }
        teachers {
          isActive
          role {
            name
          }
          teacher {
            id
            fullName
            username
          }
        }
      }
      pagination {
        total
      }
    }
  }
`;

const CAMPUS_CLASSES_BY_CENTRE_NO_STATUS_QUERY = `
  query AdminCampusClassesByCentreNoStatus($centres: [String], $pageIndex: Int, $itemsPerPage: Int) {
    classes(payload: { centre_in: $centres, pageIndex: $pageIndex, itemsPerPage: $itemsPerPage }) {
      data {
        id
        name
        status
        startDate
        endDate
        course {
          id
          name
        }
        teachers {
          isActive
          role {
            name
          }
          teacher {
            id
            fullName
            username
          }
        }
      }
      pagination {
        total
      }
    }
  }
`;

const CAMPUS_MISS_ATTEND_CLASSES_QUERY = `
  query classesMissAttendOrComment($type: [String], $search: String, $centres: [String], $pageIndex: Int, $itemsPerPage: Int, $orderBy: String, $status: [String]) {
    classesMissAttendOrComment(
      payload: {
        type: $type,
        filter_textSearch: $search,
        centre_in: $centres,
        pageIndex: $pageIndex,
        itemsPerPage: $itemsPerPage,
        orderBy: $orderBy,
        status_in: $status
      }
    ) {
      data {
        id
        name
        status
        startDate
        endDate
        course {
          id
          name
        }
        teachers {
          role {
            name
          }
          teacher {
            id
            fullName
            username
          }
        }
      }
    }
  }
`;

const CAMPUS_MISS_ATTEND_MINIMAL_QUERY = `
  query classesMissAttendOrCommentMinimal($type: [String], $search: String, $centres: [String], $pageIndex: Int, $itemsPerPage: Int, $orderBy: String, $status: [String]) {
    classesMissAttendOrComment(
      payload: {
        type: $type,
        filter_textSearch: $search,
        centre_in: $centres,
        pageIndex: $pageIndex,
        itemsPerPage: $itemsPerPage,
        orderBy: $orderBy,
        status_in: $status
      }
    ) {
      data {
        id
        name
      }
    }
  }
`;

const FALLBACK_GET_CLASS_BY_ID_QUERY = `
  query GetClassById($id: ID!) {
    classesById(id: $id) {
      id
      name
      status
      startDate
      endDate
      course {
        id
        name
      }
      teachers {
        isActive
        role {
          name
        }
        teacher {
          id
          fullName
          username
        }
      }
      students {
        activeInClass
        student {
          id
          fullName
        }
      }
      slots {
        _id
        summary
        homework
        date
        startTime
        endTime
        teachers {
          isActive
          role {
            name
            shortName
          }
          teacher {
            id
            fullName
            username
          }
        }
        teacherAttendance {
          status
          teacher {
            id
            fullName
            username
          }
        }
        studentAttendance {
          _id
          status
          comment
          sendCommentStatus
          commentByAreas {
            type
            grade
            content
            courseProcessDemoId
            checkpoint {
              checkpointScore
              practiceScore
              checkpointQuestions {
                result
              }
            }
            demoQuestions {
              courseProcessDemoDetailId
              title
              result
              score
              maxScore
            }
          }
          student {
            id
            fullName
          }
        }
      }
    }
  }
`;

const FALLBACK_GET_CLASS_BY_ID_MINIMAL_QUERY = `
  query GetClassByIdMinimal($id: ID!) {
    classesById(id: $id) {
      id
      name
      status
      startDate
      endDate
      course {
        id
        name
      }
      teachers {
        role {
          name
        }
        teacher {
          fullName
          username
        }
      }
      students {
        activeInClass
        student {
          id
          fullName
        }
      }
      slots {
        _id
        summary
        homework
        date
        startTime
        endTime
        studentAttendance {
          status
          comment
          sendCommentStatus
          student {
            id
            fullName
          }
        }
      }
    }
  }
`;

const FALLBACK_CLASS_FIELD_BY_ID_QUERY = `
  query AdminGetClassFieldById($id: ID!) {
    class(id: $id) {
      id
      name
      status
      startDate
      endDate
      course {
        id
        name
      }
      teachers {
        isActive
        role {
          name
        }
        teacher {
          id
          fullName
          username
        }
      }
      students {
        activeInClass
        student {
          id
          fullName
        }
      }
      slots {
        _id
        summary
        homework
        date
        startTime
        endTime
        teachers {
          isActive
          role {
            name
            shortName
          }
          teacher {
            id
            fullName
            username
          }
        }
        teacherAttendance {
          status
          teacher {
            id
            fullName
            username
          }
        }
        studentAttendance {
          _id
          status
          comment
          sendCommentStatus
          commentByAreas {
            type
            grade
            content
            courseProcessDemoId
            checkpoint {
              checkpointScore
              practiceScore
              checkpointQuestions {
                result
              }
            }
            demoQuestions {
              courseProcessDemoDetailId
              title
              result
              score
              maxScore
            }
          }
          student {
            id
            fullName
          }
        }
      }
    }
  }
`;

const FALLBACK_CLASS_FIELD_BY_ID_MINIMAL_QUERY = `
  query AdminGetClassFieldByIdMinimal($id: ID!) {
    class(id: $id) {
      id
      name
      status
      startDate
      endDate
      course {
        id
        name
      }
      teachers {
        role {
          name
        }
        teacher {
          fullName
          username
        }
      }
      students {
        activeInClass
        student {
          id
          fullName
        }
      }
      slots {
        _id
        summary
        homework
        date
        startTime
        endTime
        studentAttendance {
          status
          comment
          sendCommentStatus
          student {
            id
            fullName
          }
        }
      }
    }
  }
`;

const FALLBACK_SUBMISSION_QUERY = `
  query FindStudentSubmissionByClass($payload: FindStudentSubmissionByClassQuery) {
    findStudentSubmissionByClass(payload: $payload) {
      lessons {
        id
        name
        type
        displayOrder
      }
      students {
        id
        studentUid
        displayName
      }
      submissions {
        id
        lessonId
        studentUid
        category
        status
        score
        submittedCount
        submittedAt
        content {
          attachments
        }
      }
    }
  }
`;

const FALLBACK_SUBMISSION_LEGACY_QUERY = `
  query FindStudentSubmissionByClassLegacy($classId: ID!) {
    findStudentSubmissionByClass(classId: $classId) {
      lessons {
        id
        name
        type
        displayOrder
      }
      students {
        id
        studentUid
        displayName
      }
      submissions {
        id
        lessonId
        studentId
        studentUid
        category
        status
        score
        submittedCount
        submittedAt
        content {
          attachments
        }
      }
    }
  }
`;

const FIND_ALL_STUDENT_WORKS_QUERY = LMS_FIND_ALL_STUDENT_WORKS_QUERY;

const FIND_ALL_STUDENT_WORKS_MINIMAL_QUERY = LMS_FIND_ALL_STUDENT_WORKS_MINIMAL_QUERY;

/**
 * Extracts SPCK session slot IDs (Sessions 12/13/14), all class student IDs, and whether any
 * expected SPCK slot ID (12/13/14) is missing from the fetched LMS class payload so
 * `findAllStudentWorks` can bypass MindX LMS's 20-item hard cap without dropping missing slots.
 */
export function extractSpckScopeFromClassPayload(clsPayload: any): {
  classSessionIds: string[];
  sessionIdToNumber: Record<string, number>;
  studentIds: string[];
  sessionScopeIncomplete: boolean;
  expectedMinStudentCount?: number;
} {
  const slots: any[] = Array.isArray(clsPayload?.slots) ? clsPayload.slots : [];
  const isOneBased = detectOneBasedSlotIndex(slots);
  const sessionIdToNumber: Record<string, number> = {};
  for (let i = 0; i < slots.length; i++) {
    const sid = String(slots[i]?._id || slots[i]?.id || "").trim();
    if (sid) {
      sessionIdToNumber[sid] = resolveSlotSessionNumber(slots[i], i, isOneBased);
    }
  }
  const sessionIdSet = new Set<string>();
  let missingAnySpckSlot = false;

  for (const sn of [12, 13, 14] as const) {
    const slotObj = resolveSlotBySessionNumber(slots, sn);
    const sid = String(slotObj?._id || slotObj?.id || "").trim();
    if (sid) {
      sessionIdSet.add(sid);
      sessionIdToNumber[sid] = sn;
    } else {
      missingAnySpckSlot = true;
    }
  }

  const sessionScopeIncomplete = missingAnySpckSlot || sessionIdSet.size < 3;

  const studentIdSet = new Set<string>();
  const roster: any[] = Array.isArray(clsPayload?.students) ? clsPayload.students : [];
  for (const entry of roster) {
    const sid = String(entry?.student?.id || entry?.studentId || entry?.id || "").trim();
    if (sid) studentIdSet.add(sid);
  }
  for (const s of slots) {
    const atts: any[] = Array.isArray(s?.studentAttendance) ? s.studentAttendance : [];
    for (const att of atts) {
      const sid = String(att?.student?.id || att?.studentId || "").trim();
      if (sid) studentIdSet.add(sid);
    }
  }

  let expectedMinStudentCount = 0;
  for (const rawCount of [
    clsPayload?.numberOfStudents,
    clsPayload?.totalStudents,
    clsPayload?.studentsCount,
    clsPayload?.studentCount,
  ]) {
    if (rawCount === null || rawCount === undefined || rawCount === "") continue;
    const n = Number(rawCount);
    if (Number.isInteger(n) && n > expectedMinStudentCount) {
      expectedMinStudentCount = n;
    }
  }

  return {
    classSessionIds: Array.from(sessionIdSet),
    sessionIdToNumber,
    studentIds: Array.from(studentIdSet),
    sessionScopeIncomplete,
    ...(expectedMinStudentCount > 0 ? { expectedMinStudentCount } : {}),
  };
}

export function buildLmsClassSearchCandidates(classCode: string): string[] {
  const code = String(classCode || "").trim().toUpperCase();
  if (!code) return [];
  const out: string[] = [];
  const add = (candidate: string) => {
    const clean = String(candidate || "").trim().toUpperCase();
    if (!clean || clean === "HB" || clean === "VT" || clean.length < 4) return;
    if (!out.includes(clean)) out.push(clean);
  };
  add(code);
  const withoutHb = code.replace(/-HB$/i, "");
  add(withoutHb);
  for (const base of [code, withoutHb]) {
    add(base.replace(/^VT-(?:C4K-|ROB-|KIND-)?/i, ""));
    add(base.replace(/^VT-/i, ""));
    const dashParts = base.split("-").filter(Boolean);
    add(dashParts[dashParts.length - 1] || "");
  }
  return out;
}

function buildLmsGqlCaptureListener(state: {
  capturedHeaders: Record<string, string>;
  capturedGetClassQuery: string;
  capturedSubmissionQuery: string;
  capturedSubmissionVars: any;
  capturedCentres?: string[];
}) {
  return (req: any) => {
    try {
      if (
        typeof req?.url === "function" &&
        req.url().toLowerCase().includes("lms-api.mindx.edu.vn") &&
        typeof req?.method === "function" &&
        req.method().toUpperCase() === "POST"
      ) {
        const h = req.headers();
        if (h?.authorization || h?.Authorization || h?.token || h?.Token) {
          state.capturedHeaders = { ...state.capturedHeaders, ...h };
        }
        const postBody = req.postDataJSON?.();
        if (postBody?.operationName === "GetClassById" && typeof postBody?.query === "string") {
          state.capturedGetClassQuery = postBody.query;
        }
        if (
          postBody?.operationName === "FindStudentSubmissionByClass" &&
          typeof postBody?.query === "string"
        ) {
          state.capturedSubmissionQuery = postBody.query;
          if (postBody?.variables && typeof postBody.variables === "object") {
            state.capturedSubmissionVars = postBody.variables;
          }
        }
        const reqCentres = postBody?.variables?.centres;
        if (Array.isArray(reqCentres) && state.capturedCentres) {
          for (const cid of reqCentres) {
            const s = String(cid || "").trim();
            if (s && !state.capturedCentres.includes(s)) {
              state.capturedCentres.push(s);
            }
          }
        }
      }
    } catch {
      // ignore malformed request
    }
  };
}

function isLikelyJwtToken(raw: string): boolean {
  const clean = String(raw || "")
    .trim()
    .replace(/^"+|"+$/g, "")
    .replace(/^Bearer\s+/i, "")
    .trim();
  if (clean.length < 30) return false;
  return clean.split(".").length === 3 && /^eyJ/i.test(clean);
}

async function resolveAdminPageAuthHeaders(
  page: Page,
  capturedHeaders: Record<string, string>
): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  let authHeader = "";
  let tokenHeader = "";

  for (const [k, v] of Object.entries(capturedHeaders || {})) {
    const kl = k.toLowerCase();
    const val = String(v || "").trim();
    if (!val) continue;
    if (kl === "authorization") {
      authHeader = val;
      out[k] = val;
    } else if (kl === "token") {
      tokenHeader = val;
      out[k] = val;
    } else if (kl.startsWith("x-") || kl.startsWith("apollo-")) {
      out[k] = val;
    }
  }

  let rawJwt = "";
  if (authHeader) {
    rawJwt = authHeader.replace(/^Bearer\s+/i, "").trim();
  } else if (tokenHeader) {
    rawJwt = tokenHeader.replace(/^Bearer\s+/i, "").trim();
  }

  if ((!authHeader || !tokenHeader) && !rawJwt) {
    if (typeof (page as any)?.context === "function") {
      try {
        const cookies = await page.context().cookies();
        const preferredOrder = [
          "session",
          "id_token",
          "access_token",
          "lms_token",
          "auth_token",
          "token",
        ];
        const mindxCookies = cookies.filter((c) =>
          /(^|\.)mindx\.(edu|net|com)\.vn$/i.test(String(c?.domain || "").replace(/^\.+/, ""))
        );
        mindxCookies.sort((a, b) => {
          const ai = preferredOrder.indexOf(String(a?.name || "").toLowerCase());
          const bi = preferredOrder.indexOf(String(b?.name || "").toLowerCase());
          return (ai === -1 ? 99 : ai) - (bi === -1 ? 99 : bi);
        });
        for (const c of mindxCookies) {
          let decoded = String(c?.value || "").trim();
          try {
            decoded = decodeURIComponent(decoded).trim();
          } catch {
            // keep raw value
          }
          if (isLikelyJwtToken(decoded)) {
            rawJwt = decoded.replace(/^"+|"+$/g, "").replace(/^Bearer\s+/i, "").trim();
            break;
          }
          if (decoded.startsWith("{")) {
            try {
              const obj = JSON.parse(decoded);
              for (const k of ["id_token", "access_token", "lms_token", "auth_token", "token", "idToken", "accessToken"]) {
                const candidate = String(obj?.[k] || "").trim();
                if (isLikelyJwtToken(candidate)) {
                  rawJwt = candidate.replace(/^Bearer\s+/i, "").trim();
                  break;
                }
              }
              if (rawJwt) break;
            } catch {
              // ignore non-JSON cookie
            }
          }
        }
        // Validate identity hint is available without failing if omitted
        void extractIdentityFromMindxCookies(cookies);
      } catch {
        // ignore cookie lookup failure
      }
    }

    if (!rawJwt && typeof (page as any)?.evaluate === "function") {
      try {
        const lsToken = await page
          .evaluate(() => {
            try {
              const keys = ["id_token", "access_token", "lms_token", "auth_token", "token"];
              for (const k of keys) {
                const raw = String(window.localStorage.getItem(k) || "").trim().replace(/^"+|"+$/g, "");
                if (raw.split(".").length === 3 && /^eyJ/i.test(raw)) return raw;
              }
              for (let i = 0; i < window.localStorage.length; i++) {
                const lk = window.localStorage.key(i);
                if (!lk) continue;
                const val = String(window.localStorage.getItem(lk) || "").trim();
                const unquoted = val.replace(/^"+|"+$/g, "");
                if (unquoted.split(".").length === 3 && /^eyJ/i.test(unquoted)) {
                  return unquoted;
                }
                if (val.startsWith("{")) {
                  try {
                    const p = JSON.parse(val);
                    const nested =
                      p?.stsTokenManager?.accessToken || p?.idToken || p?.accessToken || p?.token || "";
                    if (typeof nested === "string" && nested.split(".").length === 3 && /^eyJ/i.test(nested)) {
                      return nested;
                    }
                  } catch {
                    // ignore
                  }
                }
              }
            } catch {
              // ignore
            }
            return "";
          })
          .catch(() => "");
        if (lsToken && isLikelyJwtToken(lsToken)) {
          rawJwt = lsToken.replace(/^Bearer\s+/i, "").trim();
        }
      } catch {
        // ignore localStorage fallback errors
      }
    }
  }

  if (rawJwt) {
    if (!authHeader) {
      out.authorization = rawJwt.startsWith("Bearer ") ? rawJwt : `Bearer ${rawJwt}`;
    }
    if (!tokenHeader) {
      out.token = rawJwt.replace(/^Bearer\s+/i, "").trim();
    }
  }

  return out;
}

export interface AdminLmsFetchedBundle {
  discoveredClasses: Array<{
    lmsClassId: string;
    classCode: string;
    courseName: string;
    status: string;
    startDate: string;
    endDate: string;
    mainTeacher: string;
    assistantTeacher: string;
  }>;
  perClass: Map<
    string,
    {
      classByIdData: any | null;
      submissionGqlData: any | null;
      studentWorks: any[];
      studentLetters?: any[];
      error?: string;
      subError?: string;
      worksError?: string;
      worksUsedMinimalSchema?: boolean;
      worksRosterCoverageWarning?: string;
    }
  >;
  stoppedEarly: boolean;
  discoveryComplete?: boolean;
  discoveryError?: string;
  expectedTotal?: number | null;
  duplicateClassCodes?: string[];
  resolvedCentreIds?: string[];
  teacherDirectoryResult?: LmsTeachersDirectoryResult;
}

const BROWSER_TEACHERS_DIRECTORY_QUERY_WITH_CENTRES = `
  query LmsTeachersDirectory($centres: [String], $pageIndex: Int) {
    teachers(payload: { centres_in: $centres, pageIndex: $pageIndex, itemsPerPage: 100 }) {
      data {
        id
        fullName
        username
        email
        isActive
      }
      pagination {
        total
      }
    }
  }
`;

const BROWSER_TEACHERS_DIRECTORY_QUERY_WITH_CENTRES_NO_PAG = `
  query LmsTeachersDirectory($centres: [String], $pageIndex: Int) {
    teachers(payload: { centres_in: $centres, pageIndex: $pageIndex, itemsPerPage: 100 }) {
      data {
        id
        fullName
        username
        email
        isActive
      }
    }
  }
`;

const BROWSER_TEACHERS_DIRECTORY_QUERY_ALL = `
  query LmsTeachersDirectory($pageIndex: Int) {
    teachers(payload: { pageIndex: $pageIndex, itemsPerPage: 100 }) {
      data {
        id
        fullName
        username
        email
        isActive
      }
      pagination {
        total
      }
    }
  }
`;

const BROWSER_TEACHERS_DIRECTORY_QUERY_ALL_NO_PAG = `
  query LmsTeachersDirectory($pageIndex: Int) {
    teachers(payload: { pageIndex: $pageIndex, itemsPerPage: 100 }) {
      data {
        id
        fullName
        username
        email
        isActive
      }
    }
  }
`;

async function fetchTeachersDirectoryInAdminBrowserSession(
  page: Page,
  hdrs: Record<string, string>,
  centreIds: string[],
  centreFilterDisabled: boolean
): Promise<LmsTeachersDirectoryResult> {
  const cleanCentres = Array.from(
    new Set((centreIds || []).map((c) => String(c || "").trim()).filter(Boolean))
  );
  if (cleanCentres.length === 0 && !centreFilterDisabled) {
    return {
      teachers: [],
      directoryComplete: false,
      pagesFetched: 0,
      error:
        "Không xác định được mã cơ sở LMS (centreIds) để đồng bộ danh bạ giáo viên trong chế độ trình duyệt.",
    };
  }

  try {
    const rawResult = await page.evaluate(
      async ({
        hdrs: inHdrs,
        centres,
        useCentres,
        queryWithPag,
        queryNoPag,
      }: any) => {
        const headers: Record<string, string> = {
          "content-type": "application/json",
        };
        for (const [k, v] of Object.entries(inHdrs || {})) {
          const kl = k.toLowerCase();
          if (
            kl === "authorization" ||
            kl === "token" ||
            kl.startsWith("x-") ||
            kl.startsWith("apollo-")
          ) {
            headers[k] = String(v);
          }
        }
        const gql = async (query: string, variables: any) => {
          const r = await fetch("https://lms-api.mindx.edu.vn/", {
            method: "POST",
            headers,
            body: JSON.stringify({
              operationName: "LmsTeachersDirectory",
              query,
              variables,
            }),
          });
          const parsed =
            typeof r?.json === "function" ? await r.json().catch(() => null) : null;
          if (!r || !r.ok) {
            const gqlMsg =
              Array.isArray(parsed?.errors) && parsed.errors.length > 0
                ? String(parsed.errors[0]?.message || "")
                : "";
            return {
              status: Number(r?.status || 0),
              errors: [{ message: gqlMsg || `HTTP ${r?.status ?? "ERR"} khi tải danh bạ giáo viên LMS.` }],
              data: null,
            };
          }
          if (!parsed || typeof parsed !== "object") {
            return {
              status: Number(r.status || 0),
              errors: [{ message: `Phản hồi danh bạ giáo viên LMS không hợp lệ (HTTP ${r.status}).` }],
              data: null,
            };
          }
          return {
            status: Number(r.status || 200),
            errors: Array.isArray(parsed.errors) ? parsed.errors : [],
            data: parsed.data ?? null,
          };
        };

        const isSchemaErr = (errors: any[]) => {
          if (!Array.isArray(errors) || errors.length === 0) return false;
          const combined = errors.map((e) => String(e?.message || "")).join(" | ");
          return /cannot query field|unknown field|unknown argument|did you mean|field .* doesn'?t exist|not defined by type|graphql_validation_failed/i.test(
            combined
          );
        };

        const ITEMS_PER_PAGE = 100;
        const MAX_PAGES = 10;
        const queryVariants = [queryWithPag, queryNoPag];
        let activeVariantIdx = 0;
        const collected: Array<{
          id: string;
          fullName: string;
          username: string;
          rawEmail: string;
          isActive: boolean;
        }> = [];
        const seenIds = new Set<string>();
        let pagesFetched = 0;
        let totalReported: number | null = null;

        for (let pageIndex = 0; pageIndex < MAX_PAGES; pageIndex++) {
          const variables = useCentres
            ? { centres, pageIndex }
            : { pageIndex };
          let res = await gql(queryVariants[activeVariantIdx], variables);
          while (
            pageIndex === 0 &&
            activeVariantIdx + 1 < queryVariants.length &&
            res.errors.length > 0 &&
            isSchemaErr(res.errors)
          ) {
            activeVariantIdx++;
            res = await gql(queryVariants[activeVariantIdx], variables);
          }

          if (res.errors.length > 0) {
            return {
              teachers: collected,
              directoryComplete: false,
              pagesFetched,
              error: String(res.errors[0]?.message || "GraphQL teachers directory error"),
            };
          }
          if (res.status < 200 || res.status >= 300) {
            return {
              teachers: collected,
              directoryComplete: false,
              pagesFetched,
              error: `HTTP ${res.status} khi tải danh bạ giáo viên LMS (teachers).`,
            };
          }
          const conn = res.data?.teachers;
          const pageList = conn?.data;
          if (!conn || typeof conn !== "object" || !Array.isArray(pageList)) {
            return {
              teachers: collected,
              directoryComplete: false,
              pagesFetched,
              error: "Phản hồi danh bạ giáo viên LMS (teachers.data) không hợp lệ.",
            };
          }

          pagesFetched++;
          const rawTotal = conn?.pagination?.total;
          if (
            rawTotal !== null &&
            rawTotal !== undefined &&
            typeof rawTotal !== "boolean" &&
            rawTotal !== ""
          ) {
            const parsedTotal = Number(rawTotal);
            if (Number.isInteger(parsedTotal) && parsedTotal >= 0) {
              totalReported =
                totalReported === null
                  ? parsedTotal
                  : Math.max(totalReported, parsedTotal);
            }
          }

          let missingIdCount = 0;
          let addedOnThisPage = 0;
          for (const item of pageList) {
            if (!item || typeof item !== "object") {
              missingIdCount++;
              continue;
            }
            const id = String((item as any).id ?? "").trim();
            if (!id) {
              missingIdCount++;
              continue;
            }
            if (seenIds.has(id)) continue;
            seenIds.add(id);
            collected.push({
              id,
              fullName: String((item as any).fullName ?? "").trim(),
              username: String((item as any).username ?? "").trim(),
              rawEmail: String((item as any).email ?? "").trim(),
              isActive:
                (item as any).isActive !== false &&
                (item as any).isActive !== 0 &&
                String((item as any).isActive ?? "").trim().toLowerCase() !== "false",
            });
            addedOnThisPage++;
          }

          if (missingIdCount > 0) {
            return {
              teachers: collected,
              directoryComplete: false,
              pagesFetched,
              error: `Danh bạ giáo viên LMS có ${missingIdCount} bản ghi thiếu mã giáo viên (id).`,
            };
          }
          if (pageList.length === 0) {
            if (totalReported !== null && collected.length < totalReported) {
              return {
                teachers: collected,
                directoryComplete: false,
                pagesFetched,
                error: `Danh bạ giáo viên LMS thiếu bản ghi (${collected.length}/${totalReported}).`,
              };
            }
            return {
              teachers: collected,
              directoryComplete: true,
              pagesFetched,
            };
          }
          if (addedOnThisPage === 0) {
            return {
              teachers: collected,
              directoryComplete: false,
              pagesFetched,
              error: `Danh bạ giáo viên LMS lặp lại trang ${pageIndex + 1} (0 bản ghi mới).`,
            };
          }
          if (totalReported !== null) {
            if (collected.length >= totalReported) {
              return {
                teachers: collected,
                directoryComplete: true,
                pagesFetched,
              };
            }
          } else if (pageList.length < ITEMS_PER_PAGE) {
            return {
              teachers: collected,
              directoryComplete: true,
              pagesFetched,
            };
          }
          if (pageIndex === MAX_PAGES - 1) {
            return {
              teachers: collected,
              directoryComplete: false,
              pagesFetched,
              error: `Danh bạ giáo viên LMS vượt quá giới hạn ${MAX_PAGES} trang (${collected.length}/${totalReported ?? "?"}).`,
            };
          }
        }

        return {
          teachers: collected,
          directoryComplete: false,
          pagesFetched,
          error: "Không hoàn tất đồng bộ danh bạ giáo viên LMS.",
        };
      },
      {
        hdrs,
        centres: cleanCentres,
        useCentres: cleanCentres.length > 0,
        queryWithPag:
          cleanCentres.length > 0
            ? BROWSER_TEACHERS_DIRECTORY_QUERY_WITH_CENTRES
            : BROWSER_TEACHERS_DIRECTORY_QUERY_ALL,
        queryNoPag:
          cleanCentres.length > 0
            ? BROWSER_TEACHERS_DIRECTORY_QUERY_WITH_CENTRES_NO_PAG
            : BROWSER_TEACHERS_DIRECTORY_QUERY_ALL_NO_PAG,
      }
    );

    const normalizedTeachers = Array.isArray(rawResult?.teachers)
      ? rawResult.teachers.map((t: any) => ({
          id: String(t?.id || "").trim(),
          fullName: String(t?.fullName || "").normalize("NFC").trim(),
          username: String(t?.username || "").trim(),
          workEmail: sanitizeWorkEmailStrict(t?.rawEmail),
          isActive: Boolean(t?.isActive),
        }))
      : [];

    return {
      teachers: normalizedTeachers,
      directoryComplete: rawResult?.directoryComplete === true,
      pagesFetched: Number(rawResult?.pagesFetched || 0),
      ...(rawResult?.error ? { error: redactSecrets(String(rawResult.error)) } : {}),
    };
  } catch (err: any) {
    if (isQueueStoppedError(err)) throw err;
    return {
      teachers: [],
      directoryComplete: false,
      pagesFetched: 0,
      error: sanitizeErrorMessage(err),
    };
  }
}

export async function fetchSingleLmsClassGqlInAdminSession(
  page: Page,
  classCode: string,
  options?: { lmsClassId?: string }
): Promise<{
  lmsClassId: string;
  classByIdData: any | null;
  submissionGqlData: any | null;
  studentWorks: any[];
  worksUsedMinimalSchema?: boolean;
  worksRosterCoverageWarning?: string;
}> {
  const adminCfg = getDynamicAdminConfig();
  const knownLmsClassId = String(options?.lmsClassId || "").trim();
  const captureState = {
    capturedHeaders: {} as Record<string, string>,
    capturedGetClassQuery: "",
    capturedSubmissionQuery: "",
    capturedSubmissionVars: null as any,
    capturedCentres: [] as string[],
  };
  const reqListener = buildLmsGqlCaptureListener(captureState);

  page.on("request", reqListener);
  try {
    const targetUrl = buildLmsClassCommentsUrl({
      lmsBaseUrl: config.lmsUrl,
      classCode,
      ...(knownLmsClassId ? { lmsClassId: knownLmsClassId } : {}),
      tab: 3,
    });
    await page
      .goto(targetUrl, { waitUntil: "domcontentloaded", timeout: 25000 })
      .catch(() => {});
    const interceptor = createNetworkInterceptor(page);
    await interceptor.dismissForbiddenToast().catch(() => {});

    try {
      await LmsHelpers.openClassDrawer(page, classCode);
      await LmsHelpers.switchDrawerTab(page, SELECTORS.tabs.grading);
      await page.waitForTimeout(1500);
    } catch {
      // Fallback directly to cookie-JWT GraphQL queries when UI drawer times out (F05)
    }

    const resolvedHeaders = await resolveAdminPageAuthHeaders(page, captureState.capturedHeaders);
    const activeCentreIds = adminCfg.adminLmsCentreFilterDisabled
      ? []
      : captureState.capturedCentres.length > 0
        ? Array.from(new Set([...adminCfg.adminLmsCentreIds, ...captureState.capturedCentres]))
        : adminCfg.adminLmsCentreIds;
    const searchCandidates = buildLmsClassSearchCandidates(classCode);

    await page.evaluate("window.__name = window.__name || function(f){ return f; }").catch(() => {});
    const res = await page.evaluate(
      async ({
        clsCode,
        knownLmsId,
        hdrs,
        centreIds,
        searchCandidates: candList,
        getClassQ,
        getClassMinQ,
        classFieldQ,
        classFieldMinQ,
        subQ,
        subLegacyQ,
        subVarsTemplate,
        classesQ,
        minClassesQ,
        missAttendQ,
        missAttendMinQ,
        worksQ,
        worksMinQ,
        isRobotics,
      }: any) => {
        const headers: Record<string, string> = {
          "content-type": "application/json",
        };
        for (const [k, v] of Object.entries(hdrs || {})) {
          const kl = k.toLowerCase();
          if (
            kl === "authorization" ||
            kl === "token" ||
            kl.startsWith("x-") ||
            kl.startsWith("apollo-")
          ) {
            headers[k] = String(v);
          }
        }
        const gql = async (query: string, variables?: any, operationName?: string) => {
          const r = await fetch("https://lms-api.mindx.edu.vn/", {
            method: "POST",
            headers,
            body: JSON.stringify({ query, variables, ...(operationName ? { operationName } : {}) }),
          });
          const parsed =
            typeof r?.json === "function" ? await r.json().catch(() => null) : null;
          if (!r || !r.ok) {
            const gqlMsg =
              Array.isArray(parsed?.errors) && parsed.errors.length > 0
                ? String(parsed.errors[0]?.message || "")
                : "";
            return {
              __httpError: true,
              status: Number(r?.status || 0),
              errors: [{ message: gqlMsg || `LMS GraphQL HTTP ${r?.status ?? "ERR"}` }],
              data: null,
            };
          }
          if (!parsed || typeof parsed !== "object") {
            return {
              __httpError: true,
              status: Number(r.status || 0),
              errors: [{ message: `LMS GraphQL phản hồi không hợp lệ (HTTP ${r.status})` }],
              data: null,
            };
          }
          return parsed;
        };

        const isTransportOrAuthErr = (resObj: any) =>
          Boolean(resObj?.__httpError) &&
          (Number(resObj?.status) === 401 ||
            Number(resObj?.status) === 403 ||
            Number(resObj?.status) >= 500);

        const normalizedTarget = String(clsCode || "").trim().toUpperCase();
        const candidates =
          Array.isArray(candList) && candList.length > 0 ? candList : [normalizedTarget];
        let matched: any = null;
        let listErr = "";
        let anyListCallOk = false;
        let sawListTransportOrAuthErr = false;

        for (const cand of candidates) {
          let listRes = await gql(classesQ, { text: cand, pageIndex: 0, itemsPerPage: 20 });
          if (
            ((Array.isArray(listRes?.errors) && listRes.errors.length > 0) ||
              !Array.isArray(listRes?.data?.classes?.data)) &&
            minClassesQ &&
            !isTransportOrAuthErr(listRes)
          ) {
            listRes = await gql(minClassesQ, { text: cand });
          }
          if (
            (!Array.isArray(listRes?.errors) || listRes.errors.length === 0) &&
            Array.isArray(listRes?.data?.classes?.data)
          ) {
            anyListCallOk = true;
            const list = listRes.data.classes.data;
            const found = list.find(
              (c: any) => String(c?.name || "").trim().toUpperCase() === normalizedTarget
            );
            if (found?.id) {
              matched = found;
              break;
            }
          } else {
            const errMsg =
              (Array.isArray(listRes?.errors) && listRes.errors[0]?.message) ||
              "Không đọc được danh sách lớp từ LMS GraphQL.";
            if (isTransportOrAuthErr(listRes)) {
              listErr = errMsg;
              sawListTransportOrAuthErr = true;
              break;
            }
            if (!listErr) {
              listErr = errMsg;
            }
          }
        }

        if (!matched && !sawListTransportOrAuthErr && Array.isArray(centreIds) && centreIds.length > 0 && missAttendQ) {
          for (const cand of candidates) {
            const missAttempts = [
              {
                type: [],
                search: cand,
                centres: centreIds,
                status: ["RUNNING", "FINISHED"],
                pageIndex: 0,
                itemsPerPage: 50,
                orderBy: "createdAt_desc",
              },
              {
                type: [],
                search: cand,
                centres: centreIds,
                pageIndex: 0,
                itemsPerPage: 50,
                orderBy: "createdAt_desc",
              },
            ];
            for (const vars of missAttempts) {
              let mRes = await gql(missAttendQ, vars, "classesMissAttendOrComment");
              if (
                ((Array.isArray(mRes?.errors) && mRes.errors.length > 0) ||
                  !Array.isArray(mRes?.data?.classesMissAttendOrComment?.data)) &&
                missAttendMinQ &&
                !isTransportOrAuthErr(mRes)
              ) {
                mRes = await gql(missAttendMinQ, vars, "classesMissAttendOrComment");
              }
              const mData = mRes?.data?.classesMissAttendOrComment?.data;
              if (
                (!Array.isArray(mRes?.errors) || mRes.errors.length === 0) &&
                Array.isArray(mData)
              ) {
                anyListCallOk = true;
                const found = mData.find(
                  (c: any) => String(c?.name || "").trim().toUpperCase() === normalizedTarget
                );
                if (found?.id) {
                  matched = found;
                  break;
                }
              } else {
                const errMsg =
                  (Array.isArray(mRes?.errors) && mRes.errors[0]?.message) || listErr;
                if (isTransportOrAuthErr(mRes)) {
                  listErr = errMsg;
                  sawListTransportOrAuthErr = true;
                  break;
                }
                if (!listErr) {
                  listErr = errMsg;
                }
              }
            }
            if (matched || sawListTransportOrAuthErr) break;
          }
        }

        const fallbackKnownId = String(knownLmsId || "").trim();
        if (sawListTransportOrAuthErr || (!matched && !anyListCallOk && !fallbackKnownId)) {
          return {
            lmsClassId: "",
            classByIdData: null,
            submissionGqlData: null,
            studentWorks: [],
            err: listErr || "Không đọc được danh sách lớp từ LMS GraphQL.",
          };
        }

        const lmsId = String(matched?.id || fallbackKnownId || "").trim();
        if (!lmsId) {
          return {
            lmsClassId: "",
            classByIdData: null,
            submissionGqlData: null,
            studentWorks: [],
            err: `Không tìm thấy lớp ${clsCode} trong danh sách LMS.`,
          };
        }

        const extractCls = (obj: any) =>
          obj?.data?.classesById ||
          obj?.data?.class ||
          obj?.data?.getClassById ||
          null;

        const clsQueries: Array<[string, string]> = [
          [getClassQ, "GetClassById"],
          ...(getClassMinQ ? [[getClassMinQ, "GetClassByIdMinimal"] as [string, string]] : []),
          ...(classFieldQ ? [[classFieldQ, "AdminGetClassFieldById"] as [string, string]] : []),
          ...(classFieldMinQ ? [[classFieldMinQ, "AdminGetClassFieldByIdMinimal"] as [string, string]] : []),
        ];
        let resolvedClsPayload: any = null;
        let clsLastErr = "";
        for (const [qText, opName] of clsQueries) {
          const rCls = await gql(qText, { id: lmsId }, opName);
          const candidatePayload = extractCls(rCls);
          const hasErr = Array.isArray(rCls?.errors) && rCls.errors.length > 0;
          if (!hasErr && candidatePayload) {
            resolvedClsPayload = candidatePayload;
            clsLastErr = "";
            break;
          }
          if (isTransportOrAuthErr(rCls)) {
            clsLastErr = String(
              rCls?.errors?.[0]?.message || `LMS GraphQL HTTP ${rCls?.status || "ERR"}`
            );
            break;
          }
          if (hasErr && !clsLastErr) {
            clsLastErr = String(rCls.errors[0]?.message || "GraphQL error");
          }
        }

        if (!resolvedClsPayload || clsLastErr) {
          return {
            lmsClassId: lmsId,
            classByIdData: null,
            submissionGqlData: null,
            studentWorks: [],
            err:
              clsLastErr ||
              `Không đọc được chi tiết lớp ${clsCode} từ LMS GraphQL.`,
          };
        }

        let submissionGqlData: any = null;
        let subErr = "";
        if (!isRobotics) {
          const usePayloadVars =
            String(subQ || "").includes("$payload") ||
            Boolean(subVarsTemplate && typeof subVarsTemplate === "object" && "payload" in subVarsTemplate);
          const subVariables = usePayloadVars
            ? {
                ...(subVarsTemplate || {}),
                payload: { ...(subVarsTemplate?.payload || {}), classId: lmsId },
              }
            : { classId: lmsId };
          const extractSub = (obj: any) =>
            obj?.data?.findStudentSubmissionByClass ||
            obj?.data?.studentSubmissions ||
            null;
          let subRes = await gql(subQ, subVariables, "FindStudentSubmissionByClass");
          if (
            ((Array.isArray(subRes?.errors) && subRes.errors.length > 0) ||
              !extractSub(subRes)) &&
            subLegacyQ
          ) {
            subRes = await gql(subLegacyQ, { classId: lmsId });
          }
          submissionGqlData = extractSub(subRes);
          if (
            (Array.isArray(subRes?.errors) && subRes.errors.length > 0) ||
            !submissionGqlData
          ) {
            subErr =
              (Array.isArray(subRes?.errors) && subRes.errors[0]?.message) ||
              `Không đọc được dữ liệu BTVN (submissions) của lớp ${clsCode} từ LMS GraphQL.`;
          }
        }

        let studentWorks: any[] = [];
        let worksErr = "";
        let worksUsedMinimalSchema = false;
        let worksRosterCoverageWarning = "";
        {
          const HARD_CAP = 20;
          const TRUNCATED_ERR =
            `[Truncated] Phản hồi findAllStudentWorks chạm giới hạn ${HARD_CAP} bản ghi (không thể xác minh đầy đủ).`;
          const SINGLE_SLOT_CAP_UNVERIFIED_ERR =
            `[Truncated] Buổi SPCK chạm trần cứng ${HARD_CAP} bản ghi nhưng LMS không cung cấp tổng sĩ số/phân trang độc lập, nên không thể chứng minh đã đọc đủ học viên ngoài danh sách.`;
          const ROSTER_COVERAGE_WARNING_MSG =
            "Lớp vượt mốc 20 sản phẩm và LMS chưa trả tổng sĩ số — chưa thể kiểm chứng bài thiếu mã buổi của học viên ngoài danh sách.";
          const extractServerWorksTotal = (payload: any): number | null => {
            for (const raw of [
              payload?.pagination?.total,
              payload?.total,
              payload?.totalCount,
              payload?.count,
            ]) {
              if (raw === null || raw === undefined || raw === "") continue;
              const n = Number(raw);
              if (Number.isInteger(n) && n >= 0) return n;
            }
            return null;
          };
          let fullWorksSchemaConfirmed = false;
          let useMinimalWorksOnly = false;
          const runWorksOnce = async (scopeVars: Record<string, string>) => {
            let wRes = await gql(
              useMinimalWorksOnly && worksMinQ ? worksMinQ : worksQ,
              scopeVars
            );
            const firstBad =
              (Array.isArray(wRes?.errors) && wRes.errors.length > 0) ||
              !Array.isArray(wRes?.data?.findAllStudentWorks?.data);
            if (!firstBad) {
              if (!useMinimalWorksOnly) fullWorksSchemaConfirmed = true;
              return {
                raw: wRes.data.findAllStudentWorks.data as any[],
                serverTotal: extractServerWorksTotal(wRes.data.findAllStudentWorks),
                err: "",
              };
            }
            if (!useMinimalWorksOnly && !fullWorksSchemaConfirmed && worksMinQ) {
              wRes = await gql(worksMinQ, scopeVars);
              const minBad =
                (Array.isArray(wRes?.errors) && wRes.errors.length > 0) ||
                !Array.isArray(wRes?.data?.findAllStudentWorks?.data);
              if (!minBad) {
                useMinimalWorksOnly = true;
                return {
                  raw: wRes.data.findAllStudentWorks.data as any[],
                  serverTotal: extractServerWorksTotal(wRes.data.findAllStudentWorks),
                  err: "",
                };
              }
            }
            return {
              raw: null,
              serverTotal: null,
              err:
                (Array.isArray(wRes?.errors) && wRes.errors[0]?.message) ||
                `Không đọc được danh sách sản phẩm SPCK của lớp ${clsCode} từ LMS GraphQL.`,
            };
          };

          const mergeDedupeWorks = (chunks: any[][]) => {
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

          const clsSlots: any[] = Array.isArray(resolvedClsPayload?.slots)
            ? resolvedClsPayload.slots
            : [];
          const stuIdSet = new Set<string>();
          for (const entry of resolvedClsPayload?.students || []) {
            const sid = String(entry?.student?.id || entry?.studentId || entry?.id || "").trim();
            if (sid) stuIdSet.add(sid);
          }
          for (const s of clsSlots) {
            for (const att of s?.studentAttendance || []) {
              const sid = String(att?.student?.id || att?.studentId || "").trim();
              if (sid) stuIdSet.add(sid);
            }
          }
          const allStuIds = Array.from(stuIdSet);

          const isRawWorkDeleted = (w: any): boolean => {
            if (!w || typeof w !== "object") return true;
            return (
              w.isDeleted === true ||
              String(w.isDeleted || "").trim().toLowerCase() === "true" ||
              String(w.status || "").trim().toUpperCase() === "DELETED"
            );
          };
          const findUnlistedStuIds = (rows: any[], activeOnly: boolean): string[] => {
            if (stuIdSet.size === 0) return [];
            const missing: string[] = [];
            const seenMissing = new Set<string>();
            for (const w of rows || []) {
              if (activeOnly && isRawWorkDeleted(w)) continue;
              const sid = String(w?.studentId || "").trim();
              if (sid && !stuIdSet.has(sid) && !seenMissing.has(sid)) {
                seenMissing.add(sid);
                missing.push(sid);
              }
            }
            return missing;
          };

          const firstWorks = await runWorksOnce({ classId: lmsId });
          if (firstWorks.err || !firstWorks.raw) {
            worksErr = firstWorks.err;
          } else if (firstWorks.raw.length < HARD_CAP) {
            const unlistedActive =
              allStuIds.length > 0 ? findUnlistedStuIds(firstWorks.raw, true) : [];
            if (unlistedActive.length > 0) {
              worksErr = `[Incomplete Roster] Danh sách học viên lớp chưa đầy đủ (phát hiện ${unlistedActive.length} học viên có bài SPCK hoạt động ngoài danh sách lớp).`;
              studentWorks = [];
            } else {
              studentWorks = mergeDedupeWorks([firstWorks.raw]);
            }
          } else {
            // A8 + B7b: Inspect every known SPCK session slot first (catches unlisted students hidden
            // past item #20 in a known slot when numberOfStudents is absent), then ALWAYS fan out
            // across allStuIds WITHOUT classSessionId so works missing classSessionId are never hidden.
            let expectedMinStudentCount = 0;
            for (const rawCount of [
              resolvedClsPayload?.numberOfStudents,
              resolvedClsPayload?.totalStudents,
              resolvedClsPayload?.studentsCount,
              resolvedClsPayload?.studentCount,
            ]) {
              if (rawCount === null || rawCount === undefined || rawCount === "") continue;
              const n = Number(rawCount);
              if (Number.isInteger(n) && n > expectedMinStudentCount) {
                expectedMinStudentCount = n;
              }
            }
            const initialUnlisted = findUnlistedStuIds(firstWorks.raw, false);

            const parseSlotIdx = (sl: any): number | null => {
              if (!sl || sl.index === null || sl.index === undefined || sl.index === "") {
                return null;
              }
              const n = Number(sl.index);
              return Number.isInteger(n) && n >= 0 ? n : null;
            };
            const slotIndices: number[] = [];
            for (const s of clsSlots) {
              const idx = parseSlotIdx(s);
              if (idx !== null) slotIndices.push(idx);
            }
            const hasZeroIdx = slotIndices.includes(0);
            const maxSlotIdx = slotIndices.length > 0 ? Math.max(...slotIndices) : -1;
            const minSlotIdx = slotIndices.length > 0 ? Math.min(...slotIndices) : -1;
            let isOneBasedIdx = false;
            if (slotIndices.length > 0 && !hasZeroIdx) {
              if (maxSlotIdx === 14) {
                isOneBasedIdx = true;
              } else if (minSlotIdx === 1) {
                if (maxSlotIdx === clsSlots.length) {
                  isOneBasedIdx = true;
                } else {
                  let zeroPosMatches = 0;
                  let onePosMatches = 0;
                  for (let i = 0; i < clsSlots.length; i++) {
                    const idx = parseSlotIdx(clsSlots[i]);
                    if (idx === i) zeroPosMatches++;
                    if (idx === i + 1) onePosMatches++;
                  }
                  if (onePosMatches > zeroPosMatches) isOneBasedIdx = true;
                }
              }
            }
            const slotIdToNumber: Record<string, number> = {};
            for (let i = 0; i < clsSlots.length; i++) {
              const s = clsSlots[i];
              const sid = String(s?._id || s?.id || "").trim();
              if (!sid) continue;
              const idx = parseSlotIdx(s);
              const sn = idx !== null ? (isOneBasedIdx ? idx : idx + 1) : i + 1;
              if (sn >= 1) slotIdToNumber[sid] = sn;
            }
            const spckSlotIdSet = new Set<string>();
            for (const sn of [12, 13, 14]) {
              const targetIdx = isOneBasedIdx ? sn : sn - 1;
              let slotObj = clsSlots.find((sl) => parseSlotIdx(sl) === targetIdx) || null;
              if (!slotObj) {
                const pos = sn - 1;
                if (pos >= 0 && pos < clsSlots.length) {
                  const cand = clsSlots[pos];
                  const candIdx = parseSlotIdx(cand);
                  if (candIdx === null || candIdx === targetIdx) slotObj = cand;
                }
              }
              const sid = String(slotObj?._id || slotObj?.id || "").trim();
              if (sid) {
                spckSlotIdSet.add(sid);
                slotIdToNumber[sid] = sn;
              }
            }
            const spckSlotIds = Array.from(spckSlotIdSet);

            const hasAuthoritativeRosterCount =
              expectedMinStudentCount > 0 && allStuIds.length >= expectedMinStudentCount;
            const collectedChunks: any[][] = [firstWorks.raw];
            if (allStuIds.length === 0) {
              worksErr = TRUNCATED_ERR;
            } else if (expectedMinStudentCount > 0 && allStuIds.length < expectedMinStudentCount) {
              worksErr = `[Truncated] Danh sách học viên lớp chưa đầy đủ khi vượt trần ${HARD_CAP} bản ghi (chỉ có ${allStuIds.length}/${expectedMinStudentCount} học viên trong danh sách lớp).`;
            } else if (initialUnlisted.length > 0) {
              worksErr = `[Truncated] Danh sách học viên lớp chưa đầy đủ khi vượt trần ${HARD_CAP} bản ghi (phát hiện ${initialUnlisted.length} học viên ngoài danh sách lớp).`;
            } else {
              if (spckSlotIds.length > 0) {
                const overflowSlots: Array<{
                  slotId: string;
                  initialRows: any[];
                  serverTotal: number | null;
                }> = [];
                for (const slotId of spckSlotIds) {
                  const slotRes = await runWorksOnce({
                    classId: lmsId,
                    classSessionId: slotId,
                  });
                  if (slotRes.err || !slotRes.raw) {
                    worksErr = slotRes.err;
                    break;
                  }
                  const slotUnlisted = findUnlistedStuIds(slotRes.raw, false);
                  if (slotUnlisted.length > 0) {
                    worksErr = `[Truncated] Danh sách học viên lớp chưa đầy đủ khi vượt trần ${HARD_CAP} bản ghi (phát hiện ${slotUnlisted.length} học viên ngoài danh sách lớp).`;
                    break;
                  }
                  collectedChunks.push(slotRes.raw);
                  if (slotRes.raw.length >= HARD_CAP) {
                    if (!hasAuthoritativeRosterCount && slotRes.serverTotal === null) {
                      worksErr = SINGLE_SLOT_CAP_UNVERIFIED_ERR;
                      break;
                    }
                    overflowSlots.push({
                      slotId,
                      initialRows: slotRes.raw,
                      serverTotal: slotRes.serverTotal,
                    });
                  }
                }
                if (!worksErr) {
                  for (const { slotId, initialRows, serverTotal } of overflowSlots) {
                    const slotChunks: any[][] = [initialRows];
                    for (const stuId of allStuIds) {
                      const stuSlotRes = await runWorksOnce({
                        classId: lmsId,
                        classSessionId: slotId,
                        studentId: stuId,
                      });
                      if (stuSlotRes.err || !stuSlotRes.raw) {
                        worksErr = stuSlotRes.err;
                        break;
                      }
                      if (stuSlotRes.raw.length >= HARD_CAP) {
                        worksErr = TRUNCATED_ERR;
                        break;
                      }
                      slotChunks.push(stuSlotRes.raw);
                      collectedChunks.push(stuSlotRes.raw);
                    }
                    if (worksErr) break;
                    if (serverTotal !== null) {
                      const mergedSlot = mergeDedupeWorks(slotChunks);
                      if (mergedSlot.length < serverTotal) {
                        worksErr = `[Truncated] Buổi SPCK chỉ đọc được ${mergedSlot.length}/${serverTotal} bản ghi so với tổng phân trang LMS (có thể còn học viên ngoài danh sách).`;
                        break;
                      }
                    }
                  }
                }
              }
              if (!worksErr) {
                for (const stuId of allStuIds) {
                  const stuRes = await runWorksOnce({
                    classId: lmsId,
                    studentId: stuId,
                  });
                  if (stuRes.err || !stuRes.raw) {
                    worksErr = stuRes.err;
                    break;
                  }
                  if (stuRes.raw.length >= HARD_CAP) {
                    worksErr = TRUNCATED_ERR;
                    break;
                  }
                  collectedChunks.push(stuRes.raw);
                }
              }
            }
            if (worksErr) {
              studentWorks = [];
            } else {
              const mergedAll = mergeDedupeWorks(collectedChunks);
              if (firstWorks.serverTotal !== null) {
                if (mergedAll.length < firstWorks.serverTotal) {
                  worksErr = `[Truncated] Chỉ đọc được ${mergedAll.length}/${firstWorks.serverTotal} bản ghi SPCK so với tổng phân trang LMS (có thể còn học viên ngoài danh sách).`;
                  studentWorks = [];
                } else {
                  studentWorks = mergedAll;
                }
              } else if (hasAuthoritativeRosterCount) {
                studentWorks = mergedAll;
              } else {
                const sessionRawCounts: Record<number, number> = { 12: 0, 13: 0, 14: 0 };
                for (const w of mergedAll) {
                  if (!w || typeof w !== "object") continue;
                  const wSid = String(w.classSessionId || "").trim();
                  let mappedSn: number | null = null;
                  if (wSid && Object.prototype.hasOwnProperty.call(slotIdToNumber, wSid)) {
                    const candidate = Number(slotIdToNumber[wSid]);
                    if (Number.isInteger(candidate) && candidate > 0) mappedSn = candidate;
                  }
                  let explicitSn: number | null = null;
                  const rawExplicit = w.classSessionNumber;
                  if (
                    rawExplicit !== null &&
                    rawExplicit !== undefined &&
                    String(rawExplicit).trim() !== ""
                  ) {
                    const parsed = Number(rawExplicit);
                    if (Number.isInteger(parsed) && parsed > 0) explicitSn = parsed;
                  }
                  const targets = new Set<number>();
                  if (mappedSn !== null && explicitSn !== null && mappedSn !== explicitSn) {
                    if (mappedSn === 12 || mappedSn === 13 || mappedSn === 14) targets.add(mappedSn);
                    if (explicitSn === 12 || explicitSn === 13 || explicitSn === 14) {
                      targets.add(explicitSn);
                    }
                  } else if (mappedSn !== null) {
                    if (mappedSn === 12 || mappedSn === 13 || mappedSn === 14) targets.add(mappedSn);
                  } else if (explicitSn !== null) {
                    if (explicitSn === 12 || explicitSn === 13 || explicitSn === 14) {
                      targets.add(explicitSn);
                    }
                  }
                  for (const sn of targets) {
                    sessionRawCounts[sn]++;
                  }
                }
                if (
                  sessionRawCounts[12] >= HARD_CAP ||
                  sessionRawCounts[13] >= HARD_CAP ||
                  sessionRawCounts[14] >= HARD_CAP
                ) {
                  worksErr = `[Truncated] Buổi SPCK chạm trần cứng ${HARD_CAP} bản ghi (gồm cả bản ghi thiếu classSessionId) nhưng LMS không cung cấp tổng sĩ số/phân trang độc lập, nên không thể chứng minh đã đọc đủ học viên ngoài danh sách.`;
                  studentWorks = [];
                } else {
                  studentWorks = mergedAll;
                  worksRosterCoverageWarning = ROSTER_COVERAGE_WARNING_MSG;
                }
              }
            }
          }
          worksUsedMinimalSchema = useMinimalWorksOnly;
        }

        return {
          lmsClassId: lmsId,
          classByIdData: resolvedClsPayload,
          submissionGqlData,
          studentWorks,
          worksUsedMinimalSchema,
          worksRosterCoverageWarning,
          err: subErr || worksErr || "",
        };
      },
      {
        clsCode: classCode,
        knownLmsId: knownLmsClassId,
        hdrs: resolvedHeaders,
        centreIds: activeCentreIds,
        searchCandidates,
        getClassQ: captureState.capturedGetClassQuery || FALLBACK_GET_CLASS_BY_ID_QUERY,
        getClassMinQ: FALLBACK_GET_CLASS_BY_ID_MINIMAL_QUERY,
        classFieldQ: FALLBACK_CLASS_FIELD_BY_ID_QUERY,
        classFieldMinQ: FALLBACK_CLASS_FIELD_BY_ID_MINIMAL_QUERY,
        subQ: captureState.capturedSubmissionQuery || FALLBACK_SUBMISSION_QUERY,
        subLegacyQ: FALLBACK_SUBMISSION_LEGACY_QUERY,
        subVarsTemplate: captureState.capturedSubmissionVars,
        classesQ: FALLBACK_CLASSES_QUERY,
        minClassesQ: MINIMAL_CLASSES_QUERY,
        missAttendQ: CAMPUS_MISS_ATTEND_CLASSES_QUERY,
        missAttendMinQ: CAMPUS_MISS_ATTEND_MINIMAL_QUERY,
        worksQ: FIND_ALL_STUDENT_WORKS_QUERY,
        worksMinQ: FIND_ALL_STUDENT_WORKS_MINIMAL_QUERY,
        isRobotics: isRoboticsClassCode(classCode),
      }
    );
    if (res?.err) {
      throw new Error(redactSecrets(res.err));
    }
    if (res?.classByIdData) {
      assertMatchingLmsClassPayload(res.classByIdData, classCode, res.lmsClassId);
    }
    return {
      lmsClassId: res.lmsClassId,
      classByIdData: res.classByIdData,
      submissionGqlData: res.submissionGqlData,
      studentWorks: res.studentWorks,
      worksUsedMinimalSchema: Boolean(res.worksUsedMinimalSchema),
      ...(res.worksRosterCoverageWarning
        ? { worksRosterCoverageWarning: redactSecrets(String(res.worksRosterCoverageWarning)) }
        : {}),
    };
  } finally {
    page.off("request", reqListener);
  }
}

function parseAdminNodeDateMs(rawDate: unknown): number | null {
  if (typeof rawDate === "number" && Number.isFinite(rawDate) && rawDate > 0) {
    const ms = rawDate > 1e12 ? rawDate : rawDate * 1000;
    return parseSlotOrClassDateToEndOfDayMs(normalizeAdminDateToIsoYmd(ms)) ?? ms;
  }
  const text = String(rawDate ?? "").trim();
  if (!text || text === "0000-00-00") return null;
  if (/^\d{10,13}$/.test(text)) {
    const num = Number(text);
    const ms = num > 1e12 ? num : num * 1000;
    return parseSlotOrClassDateToEndOfDayMs(normalizeAdminDateToIsoYmd(ms)) ?? ms;
  }
  return (
    parseSlotOrClassDateToEndOfDayMs(text) ??
    parseSlotOrClassDateToEndOfDayMs(normalizeAdminDateToIsoYmd(text))
  );
}

async function resolveAdminNodeCentreIds(
  adminCfg: ReturnType<typeof getDynamicAdminConfig>,
  options?: { noPlaywrightBootstrap?: boolean }
): Promise<string[]> {
  if (adminCfg.adminLmsCentreFilterDisabled) return [];
  if (Array.isArray(adminCfg.adminLmsCentreIds) && adminCfg.adminLmsCentreIds.length > 0) {
    return [...adminCfg.adminLmsCentreIds];
  }
  const noPw = Boolean(options?.noPlaywrightBootstrap);
  try {
    const tokenRec = await lmsHttpClient.getValidTokenRecord("ADMIN", {
      noPlaywrightBootstrap: noPw,
    });
    if (tokenRec.userId) {
      const teacherInfo = await lmsHttpClient.getTeacherByUserId("ADMIN", tokenRec.userId, {
        noPlaywrightBootstrap: noPw,
      });
      const mainId = String(teacherInfo?.mainCentre?.id || "").trim();
      if (mainId) return [mainId];
    }
  } catch (err) {
    if (noPw && isLmsTokenBootstrapRequiredError(err)) {
      const msg = sanitizeErrorMessage(err);
      throw new Error(
        msg.includes("HTTP_ONLY_SESSION_REQUIRED")
          ? msg
          : `HTTP_ONLY_SESSION_REQUIRED: ${msg}`
      );
    }
    if (
      isQueueStoppedError(err) ||
      isLmsAuthFailureError(err) ||
      isLmsTransientAuthError(err)
    ) {
      throw err;
    }
  }
  return [];
}

async function findSingleClassViaAdminApi(
  targetCode: string,
  candidates: string[],
  centreIds: string[],
  options?: { noPlaywrightBootstrap?: boolean }
): Promise<{ found: any | null; anyOk: boolean; error: string; duplicateIds?: string[] }> {
  const normTarget = String(targetCode || "").trim().toUpperCase();
  const candList = Array.isArray(candidates) && candidates.length > 0 ? candidates : [normTarget];
  const noPw = Boolean(options?.noPlaywrightBootstrap);
  const PAGE_SIZE = 50;
  const MAX_PAGES = 10;
  let anyOk = false;
  let lastErr = "";

  for (const cand of candList) {
    const matchedById = new Map<string, any>();
    const seenCandIds = new Set<string>();
    let observedCandTotal: number | null = null;
    let candComplete = true;
    let candAnyOk = false;

    for (let pageIdx = 0; pageIdx < MAX_PAGES; pageIdx++) {
      ensureQueueNotStopped();
      const res = await lmsHttpClient.listClasses(
        "ADMIN",
        {
          filter_textSearch: cand,
          pageIndex: pageIdx,
          itemsPerPage: PAGE_SIZE,
        },
        { noPlaywrightBootstrap: noPw }
      );
      if (Array.isArray(res.errors) && res.errors.length > 0) {
        candComplete = false;
        if (!lastErr) {
          lastErr = String(res.errors[0]?.message || `GraphQL error (${normTarget})`);
        }
        break;
      }
      candAnyOk = true;
      anyOk = true;
      const pageItems = Array.isArray(res.data) ? res.data : [];
      if (res.total !== null && Number.isFinite(res.total) && res.total >= 0) {
        observedCandTotal =
          observedCandTotal === null ? res.total : Math.max(observedCandTotal, res.total);
      }
      let missingIdOnPage = 0;
      let newUniqueOnPage = 0;
      for (const c of pageItems) {
        const nm = String(c?.name || "").trim().toUpperCase();
        const cid = String(c?.id || "").trim();
        if (!cid) {
          missingIdOnPage++;
          continue;
        }
        if (!seenCandIds.has(cid)) {
          seenCandIds.add(cid);
          newUniqueOnPage++;
        }
        if (nm === normTarget && !matchedById.has(cid)) {
          matchedById.set(cid, c);
        }
      }
      if (matchedById.size >= 2) {
        const distinctIds = Array.from(matchedById.keys());
        return {
          found: null,
          anyOk: true,
          duplicateIds: distinctIds,
          error: `[DUPLICATE_CLASS_CODE_ID_CONFLICT] Mã lớp ${normTarget} ánh xạ tới ${distinctIds.length} LMS classId khác nhau (${distinctIds.join(", ")}).`,
        };
      }
      if (missingIdOnPage > 0) {
        candComplete = false;
        if (!lastErr) {
          lastErr = `Danh sách tìm lớp ${normTarget} có ${missingIdOnPage} bản ghi thiếu LMS classId (id).`;
        }
        break;
      }
      if (pageItems.length === 0) {
        if (observedCandTotal !== null && seenCandIds.size < observedCandTotal) {
          candComplete = false;
          if (!lastErr) {
            lastErr = `Danh sách tìm lớp ${normTarget} bị thiếu trang (${seenCandIds.size}/${observedCandTotal}).`;
          }
        }
        break;
      }
      if (newUniqueOnPage === 0) {
        candComplete = false;
        if (!lastErr) {
          lastErr = `Danh sách tìm lớp ${normTarget} lặp lại hoàn toàn ở trang ${pageIdx + 1} (${seenCandIds.size}/${observedCandTotal ?? "?"}).`;
        }
        break;
      }
      if (observedCandTotal !== null && seenCandIds.size >= observedCandTotal) {
        break;
      }
      if (observedCandTotal === null && pageItems.length < PAGE_SIZE) {
        break;
      }
      if (pageIdx === MAX_PAGES - 1) {
        candComplete = false;
        if (!lastErr) {
          lastErr = `Kết quả tìm lớp ${normTarget} vượt quá giới hạn phân trang (${seenCandIds.size}/${observedCandTotal ?? "?"}).`;
        }
      }
    }

    if (candAnyOk && candComplete && matchedById.size === 1) {
      return { found: Array.from(matchedById.values())[0], anyOk: true, error: "" };
    }
    if (!candComplete && matchedById.size >= 1) {
      return {
        found: null,
        anyOk: false,
        error:
          lastErr ||
          `Không thể xác minh tính duy nhất của mã lớp ${normTarget} do lỗi phân trang tìm kiếm.`,
      };
    }
  }

  if (Array.isArray(centreIds) && centreIds.length > 0) {
    for (const cand of candList) {
      const missAttempts = [
        {
          type: [],
          search: cand,
          centres: centreIds,
          status: ["RUNNING", "FINISHED"],
          orderBy: "createdAt_desc",
        },
        {
          type: [],
          search: cand,
          centres: centreIds,
          orderBy: "createdAt_desc",
        },
      ];
      for (const baseVars of missAttempts) {
        const matchedById = new Map<string, any>();
        const seenMissIds = new Set<string>();
        let attemptComplete = true;
        let attemptAnyOk = false;

        for (let pageIdx = 0; pageIdx < MAX_PAGES; pageIdx++) {
          ensureQueueNotStopped();
          const mRes = await lmsHttpClient.findClassesMissAttendOrComment(
            "ADMIN",
            {
              ...baseVars,
              pageIndex: pageIdx,
              itemsPerPage: PAGE_SIZE,
            },
            { noPlaywrightBootstrap: noPw }
          );
          if (mRes.error) {
            attemptComplete = false;
            if (!lastErr) lastErr = mRes.error;
            break;
          }
          attemptAnyOk = true;
          anyOk = true;
          const pageItems = Array.isArray(mRes.data) ? mRes.data : [];
          let missingIdOnPage = 0;
          let newUniqueOnPage = 0;
          for (const c of pageItems) {
            const nm = String(c?.name || "").trim().toUpperCase();
            const cid = String(c?.id || "").trim();
            if (!cid) {
              missingIdOnPage++;
              continue;
            }
            if (!seenMissIds.has(cid)) {
              seenMissIds.add(cid);
              newUniqueOnPage++;
            }
            if (nm === normTarget && !matchedById.has(cid)) {
              matchedById.set(cid, c);
            }
          }
          if (matchedById.size >= 2) {
            const distinctIds = Array.from(matchedById.keys());
            return {
              found: null,
              anyOk: true,
              duplicateIds: distinctIds,
              error: `[DUPLICATE_CLASS_CODE_ID_CONFLICT] Mã lớp ${normTarget} ánh xạ tới ${distinctIds.length} LMS classId khác nhau (${distinctIds.join(", ")}).`,
            };
          }
          if (missingIdOnPage > 0) {
            attemptComplete = false;
            if (!lastErr) {
              lastErr = `Kết quả tìm lớp ${normTarget} (missAttend) có ${missingIdOnPage} bản ghi thiếu LMS classId (id).`;
            }
            break;
          }
          if (pageItems.length === 0) {
            break;
          }
          if (newUniqueOnPage === 0) {
            attemptComplete = false;
            if (!lastErr) {
              lastErr = `Kết quả tìm lớp ${normTarget} (missAttend) lặp lại hoàn toàn ở trang ${pageIdx + 1}.`;
            }
            break;
          }
          if (pageItems.length < PAGE_SIZE) {
            break;
          }
          if (pageIdx === MAX_PAGES - 1) {
            attemptComplete = false;
            if (!lastErr) {
              lastErr = `Kết quả tìm lớp ${normTarget} (missAttend) vượt quá giới hạn phân trang.`;
            }
          }
        }

        if (attemptAnyOk && attemptComplete && matchedById.size === 1) {
          return { found: Array.from(matchedById.values())[0], anyOk: true, error: "" };
        }
        if (!attemptComplete && matchedById.size >= 1) {
          return {
            found: null,
            anyOk: false,
            error:
              lastErr ||
              `Không thể xác minh tính duy nhất của mã lớp ${normTarget} do lỗi phân trang.`,
          };
        }
      }
    }
  }

  return { found: null, anyOk, error: lastErr };
}

export async function fetchSingleLmsClassViaAdminApi(
  classCode: string,
  options?: { lmsClassId?: string; noPlaywrightBootstrap?: boolean }
): Promise<{
  lmsClassId: string;
  classByIdData: any | null;
  submissionGqlData: any | null;
  studentWorks: any[];
  worksUsedMinimalSchema?: boolean;
  worksRosterCoverageWarning?: string;
}> {
  ensureQueueNotStopped();
  const normCode = String(classCode || "").trim().toUpperCase();
  const knownLmsId = String(options?.lmsClassId || "").trim();
  const noPw = Boolean(options?.noPlaywrightBootstrap);
  const adminCfg = getDynamicAdminConfig();
  const isRob = isRoboticsClassCode(normCode);

  let lmsId = knownLmsId;
  let resolvedClsPayload: any = null;

  if (lmsId) {
    const byKnown = await lmsHttpClient.getClassById("ADMIN", lmsId, {
      allowClassFieldFallback: true,
      noPlaywrightBootstrap: noPw,
    });
    if (byKnown.clsPayload) {
      try {
        assertMatchingLmsClassPayload(byKnown.clsPayload, normCode, lmsId);
        resolvedClsPayload = byKnown.clsPayload;
      } catch {
        resolvedClsPayload = null;
        lmsId = "";
      }
    } else {
      lmsId = "";
    }
  }

  if (!resolvedClsPayload) {
    const activeCentreIds = await resolveAdminNodeCentreIds(adminCfg, {
      noPlaywrightBootstrap: noPw,
    });
    const searchCandidates = buildLmsClassSearchCandidates(normCode);
    const foundRes = await findSingleClassViaAdminApi(normCode, searchCandidates, activeCentreIds, {
      noPlaywrightBootstrap: noPw,
    });
    if (foundRes.duplicateIds && foundRes.duplicateIds.length >= 2) {
      throw new Error(redactSecrets(foundRes.error));
    }
    if (foundRes.found?.id) {
      lmsId = String(foundRes.found.id).trim();
    } else if (!lmsId) {
      throw new Error(
        redactSecrets(
          foundRes.error || `Không tìm thấy lớp ${normCode} trong danh sách LMS (Admin API).`
        )
      );
    }

    const byFound = await lmsHttpClient.getClassById("ADMIN", lmsId, {
      allowClassFieldFallback: true,
      noPlaywrightBootstrap: noPw,
    });
    if (!byFound.clsPayload) {
      throw new Error(
        redactSecrets(
          byFound.error || `Không đọc được chi tiết lớp ${normCode} từ LMS GraphQL.`
        )
      );
    }
    assertMatchingLmsClassPayload(byFound.clsPayload, normCode, lmsId);
    resolvedClsPayload = byFound.clsPayload;
  }

  let submissionGqlData: any = null;
  if (!isRob) {
    const subRes = await lmsHttpClient.findStudentSubmissionByClass("ADMIN", lmsId, {
      noPlaywrightBootstrap: noPw,
    });
    if (subRes.error || !subRes.submissionGqlData) {
      throw new Error(
        redactSecrets(
          subRes.error ||
            `Không đọc được dữ liệu BTVN (submissions) của lớp ${normCode} từ LMS GraphQL.`
        )
      );
    }
    submissionGqlData = subRes.submissionGqlData;
  }

  const spckScope = extractSpckScopeFromClassPayload(resolvedClsPayload);
  const worksRes = await lmsHttpClient.findAllStudentWorks("ADMIN", lmsId, {
    classSessionIds: spckScope.classSessionIds,
    sessionIdToNumber: spckScope.sessionIdToNumber,
    studentIds: spckScope.studentIds,
    sessionScopeIncomplete: spckScope.sessionScopeIncomplete,
    expectedMinStudentCount: spckScope.expectedMinStudentCount,
    strictSingleSlotCapCheck: true,
    noPlaywrightBootstrap: noPw,
  });
  if (worksRes.error || !Array.isArray(worksRes.works)) {
    throw new Error(
      redactSecrets(
        worksRes.error ||
          `Không đọc được danh sách sản phẩm SPCK của lớp ${normCode} từ LMS GraphQL.`
      )
    );
  }

  return {
    lmsClassId: lmsId,
    classByIdData: resolvedClsPayload,
    submissionGqlData,
    studentWorks: worksRes.works,
    worksUsedMinimalSchema: Boolean(worksRes.usedMinimalSchema),
    ...(worksRes.rosterCoverageWarning
      ? { worksRosterCoverageWarning: redactSecrets(worksRes.rosterCoverageWarning) }
      : {}),
  };
}

async function fetchAdminLmsBundleViaNodeApi(params: {
  adminCfg: ReturnType<typeof getDynamicAdminConfig>;
  centerCode: string;
  scope: AdminScanScope;
  singleClassCode: string;
  includeMakeup?: boolean;
  httpOnlyNoPlaywright?: boolean;
  onHeartbeat?: () => void;
  teachingOverview: Awaited<ReturnType<typeof fetchAdminTeachingOverviewPages>>;
  progressState: AdminScanProgressState;
}): Promise<AdminLmsFetchedBundle> {
  ensureQueueNotStopped();
  const {
    adminCfg,
    centerCode,
    scope,
    singleClassCode,
    teachingOverview,
    progressState,
  } = params;
  const noPw = Boolean(params.httpOnlyNoPlaywright);
  const scanIncludeMakeup = params.includeMakeup !== false;
  const activeCentreIds = await resolveAdminNodeCentreIds(adminCfg, {
    noPlaywrightBootstrap: noPw,
  });
  const hasCentres = activeCentreIds.length > 0;
  const nowMs = Date.now();
  const recentFinishedCutoffMs = nowMs - 21 * ONE_DAY_MS;

  const teachingScheduleCodeSet = new Set<string>();
  const teachingScheduleTargets: Array<{ classCode: string; candidates: string[] }> = [];
  if (!singleClassCode) {
    for (const rawCode of teachingOverview.scheduleByClass.keys()) {
      const cleanCode = String(rawCode || "").trim().toUpperCase();
      if (!cleanCode) continue;
      if (scope === "CODING_ONLY" && isRoboticsClassCode(cleanCode)) {
        continue;
      }
      if (!scanIncludeMakeup && /-HB$/i.test(cleanCode)) {
        continue;
      }
      if (!teachingScheduleCodeSet.has(cleanCode)) {
        teachingScheduleCodeSet.add(cleanCode);
        teachingScheduleTargets.push({
          classCode: cleanCode,
          candidates: buildLmsClassSearchCandidates(cleanCode),
        });
      }
    }
  }

  // B1: Track ALL distinct LMS classIds per classCode BEFORE deduplicating across pages/tiers!
  const collected: any[] = [];
  const seenNames = new Set<string>();
  const idsByClassCode = new Map<string, Set<string>>();
  const recordClassIdForCode = (code: string, id: string) => {
    if (!code || !id) return;
    let idSet = idsByClassCode.get(code);
    if (!idSet) {
      idSet = new Set<string>();
      idsByClassCode.set(code, idSet);
    }
    idSet.add(id);
  };
  const pushUnique = (items: any[]) => {
    for (const c of items || []) {
      const n = String(c?.name || "").trim().toUpperCase();
      const id = String(c?.id || "").trim();
      if (!n) continue;
      if (id) recordClassIdForCode(n, id);
      if (seenNames.has(n)) continue;
      seenNames.add(n);
      collected.push(c);
    }
  };

  const isPageAllOlderFinished = (items: any[]): boolean => {
    if (!Array.isArray(items) || items.length === 0) return false;
    let hasValidDate = false;
    for (const item of items) {
      const ms = parseAdminNodeDateMs(item?.endDate);
      if (ms === null) return false;
      hasValidDate = true;
      if (ms >= recentFinishedCutoffMs) return false;
    }
    return hasValidDate;
  };

  let expectedTotal: number | null = null;
  let discoveryComplete = true;
  let discoveryError = "";

  if (singleClassCode) {
    const singleRes = await findSingleClassViaAdminApi(
      singleClassCode,
      buildLmsClassSearchCandidates(singleClassCode),
      activeCentreIds,
      { noPlaywrightBootstrap: noPw }
    );
    if (singleRes.duplicateIds && singleRes.duplicateIds.length >= 2) {
      for (const dupId of singleRes.duplicateIds) {
        recordClassIdForCode(singleClassCode, dupId);
      }
      discoveryComplete = false;
      discoveryError = singleRes.error;
    } else if (singleRes.found) {
      pushUnique([singleRes.found]);
      expectedTotal = 1;
      discoveryComplete = true;
    } else if (!singleRes.anyOk) {
      discoveryComplete = false;
      discoveryError = singleRes.error || "Không đọc được danh sách lớp từ LMS GraphQL.";
    }
  } else {
    let tier1Complete = false;
    let tier1Err = "";
    let tier1ExpectedRunningTotal: number | null = null;

    // Tier 1: Query classes by centre_in for RUNNING and recent FINISHED
    if (hasCentres) {
      let schemaSupportsStatus = true;
      let runningComplete = true;
      let runningErr = "";
      const seenRunningIds = new Set<string>();
      let observedRunningTotal: number | null = null;

      for (let pageIdx = 0; pageIdx < 25; pageIdx++) {
        if (pageIdx > 0) await paceLmsBatchRequest(150);
        ensureQueueNotStopped();
        let res = await lmsHttpClient.listClasses(
          "ADMIN",
          {
            centre_in: activeCentreIds,
            ...(schemaSupportsStatus ? { status_in: ["RUNNING"] } : {}),
            pageIndex: pageIdx,
            itemsPerPage: 100,
          },
          { noPlaywrightBootstrap: noPw }
        );
        if (
          pageIdx === 0 &&
          schemaSupportsStatus &&
          Array.isArray(res.errors) &&
          res.errors.length > 0
        ) {
          schemaSupportsStatus = false;
          res = await lmsHttpClient.listClasses(
            "ADMIN",
            {
              centre_in: activeCentreIds,
              pageIndex: pageIdx,
              itemsPerPage: 100,
            },
            { noPlaywrightBootstrap: noPw }
          );
        }
        if (Array.isArray(res.errors) && res.errors.length > 0) {
          runningComplete = false;
          runningErr = String(
            res.errors[0]?.message || `GraphQL classes error trang ${pageIdx + 1}`
          );
          break;
        }
        const pageItems = Array.isArray(res.data) ? res.data : [];
        if (res.total !== null && Number.isFinite(res.total) && res.total >= 0) {
          observedRunningTotal =
            observedRunningTotal === null
              ? res.total
              : Math.max(observedRunningTotal, res.total);
          tier1ExpectedRunningTotal = observedRunningTotal;
        }
        let missingIdOnPage = 0;
        let newUniqueOnPage = 0;
        let duplicateOnPage = 0;
        for (const item of pageItems) {
          const cid = String(item?.id || "").trim();
          if (!cid) {
            missingIdOnPage++;
            continue;
          }
          if (seenRunningIds.has(cid)) {
            duplicateOnPage++;
          } else {
            seenRunningIds.add(cid);
            newUniqueOnPage++;
          }
        }
        pushUnique(pageItems);

        if (missingIdOnPage > 0) {
          runningComplete = false;
          runningErr = `Danh sách lớp RUNNING trang ${pageIdx + 1} có ${missingIdOnPage} bản ghi thiếu LMS classId (id) — dừng fail-closed.`;
          break;
        }
        if (pageItems.length === 0) {
          if (observedRunningTotal !== null && seenRunningIds.size < observedRunningTotal) {
            runningComplete = false;
            runningErr = `Danh sách lớp RUNNING thiếu bản ghi duy nhất: ${seenRunningIds.size}/${observedRunningTotal}`;
          }
          break;
        }
        if (newUniqueOnPage === 0) {
          runningComplete = false;
          runningErr = `Danh sách lớp RUNNING lặp lại hoàn toàn ở trang ${pageIdx + 1} (0 mã lớp mới, ${seenRunningIds.size}/${observedRunningTotal ?? "?"}) — dừng fail-closed.`;
          break;
        }
        if (observedRunningTotal !== null) {
          if (seenRunningIds.size >= observedRunningTotal) break;
          if (duplicateOnPage > 0 && pageIdx === 24) {
            runningComplete = false;
            runningErr = `Danh sách lớp RUNNING có bản ghi trùng lặp và chưa đủ tổng số (${seenRunningIds.size}/${observedRunningTotal}).`;
            break;
          }
        } else if (pageItems.length < 100) {
          break;
        }
        if (pageIdx === 24) {
          runningComplete = false;
          runningErr = `Danh sách lớp RUNNING vượt quá 25 trang (${seenRunningIds.size}/${observedRunningTotal ?? "?"}).`;
        }
      }

      let finishedComplete = true;
      let finishedErr = "";
      if (runningComplete && schemaSupportsStatus) {
        const seenFinishedIds = new Set<string>();
        let observedFinishedTotal: number | null = null;
        for (let pageIdx = 0; pageIdx < 3; pageIdx++) {
          await paceLmsBatchRequest(150);
          ensureQueueNotStopped();
          const resFin = await lmsHttpClient.listClasses(
            "ADMIN",
            {
              centre_in: activeCentreIds,
              status_in: ["FINISHED"],
              pageIndex: pageIdx,
              itemsPerPage: 100,
            },
            { noPlaywrightBootstrap: noPw }
          );
          if (Array.isArray(resFin.errors) && resFin.errors.length > 0) {
            finishedComplete = false;
            finishedErr = String(
              resFin.errors[0]?.message || `GraphQL FINISHED error trang ${pageIdx + 1}`
            );
            break;
          }
          const pageItemsFin = Array.isArray(resFin.data) ? resFin.data : [];
          if (resFin.total !== null && Number.isFinite(resFin.total) && resFin.total >= 0) {
            observedFinishedTotal =
              observedFinishedTotal === null
                ? resFin.total
                : Math.max(observedFinishedTotal, resFin.total);
          }
          let missingIdFin = 0;
          let newUniqueFin = 0;
          for (const item of pageItemsFin) {
            const cid = String(item?.id || "").trim();
            if (!cid) {
              missingIdFin++;
              continue;
            }
            if (!seenFinishedIds.has(cid)) {
              seenFinishedIds.add(cid);
              newUniqueFin++;
            }
          }
          pushUnique(pageItemsFin);

          if (missingIdFin > 0) {
            finishedComplete = false;
            finishedErr = `Danh sách lớp FINISHED trang ${pageIdx + 1} có ${missingIdFin} bản ghi thiếu LMS classId (id).`;
            break;
          }
          if (pageItemsFin.length === 0) {
            if (observedFinishedTotal !== null && seenFinishedIds.size < observedFinishedTotal) {
              finishedComplete = false;
              finishedErr = `Danh sách lớp FINISHED thiếu bản ghi duy nhất: ${seenFinishedIds.size}/${observedFinishedTotal}`;
            }
            break;
          }
          if (newUniqueFin === 0) {
            finishedComplete = false;
            finishedErr = `Danh sách lớp FINISHED lặp lại hoàn toàn ở trang ${pageIdx + 1} (0 mã lớp mới).`;
            break;
          }
          if (isPageAllOlderFinished(pageItemsFin)) break;
          if (observedFinishedTotal !== null) {
            if (seenFinishedIds.size >= observedFinishedTotal) break;
            if (pageIdx === 2) {
              finishedComplete = false;
              finishedErr = `Danh sách lớp FINISHED chưa đủ tổng số trong 3 trang (${seenFinishedIds.size}/${observedFinishedTotal}).`;
            }
          } else if (pageItemsFin.length < 100) {
            break;
          }
        }
      }

      tier1Complete = runningComplete && finishedComplete;
      tier1Err = runningErr || finishedErr;
      if (!tier1Complete) {
        discoveryComplete = false;
        discoveryError = tier1Err;
      }
    }

    // Tier 2: classesMissAttendOrComment fallback when Tier 1 failed or returned 0
    let tier2Complete = false;
    let tier2Err = "";
    let tier2RawCount = 0;
    if (hasCentres && (!tier1Complete || collected.length === 0)) {
      let runOk = true;
      let runErr = "";
      const seenTier2RunningIds = new Set<string>();
      for (let pageIdx = 0; pageIdx < 15; pageIdx++) {
        if (pageIdx > 0) await paceLmsBatchRequest(150);
        ensureQueueNotStopped();
        const r = await lmsHttpClient.findClassesMissAttendOrComment(
          "ADMIN",
          {
            type: [],
            centres: activeCentreIds,
            status: ["RUNNING"],
            pageIndex: pageIdx,
            itemsPerPage: 100,
            orderBy: "createdAt_desc",
          },
          { noPlaywrightBootstrap: noPw }
        );
        if (r.error) {
          runOk = false;
          runErr = r.error;
          break;
        }
        const pageItems = Array.isArray(r.data) ? r.data : [];
        let missingIdOnPage = 0;
        let newUniqueOnPage = 0;
        for (const item of pageItems) {
          const cid = String(item?.id || "").trim();
          if (!cid) {
            missingIdOnPage++;
            continue;
          }
          if (!seenTier2RunningIds.has(cid)) {
            seenTier2RunningIds.add(cid);
            newUniqueOnPage++;
          }
        }
        tier2RawCount += pageItems.length;
        pushUnique(pageItems);
        if (missingIdOnPage > 0) {
          runOk = false;
          runErr = `Danh sách lớp classesMissAttendOrComment trang ${pageIdx + 1} có ${missingIdOnPage} bản ghi thiếu LMS classId (id).`;
          break;
        }
        if (pageItems.length === 0) break;
        if (newUniqueOnPage === 0) {
          runOk = false;
          runErr = `Danh sách lớp classesMissAttendOrComment lặp lại hoàn toàn ở trang ${pageIdx + 1}.`;
          break;
        }
        if (pageItems.length < 100) break;
        if (pageIdx === 14) {
          runOk = false;
          runErr = "Danh sách lớp classesMissAttendOrComment vượt quá 15 trang.";
        }
      }

      let finOk = true;
      let finErr = "";
      if (runOk) {
        const seenTier2FinIds = new Set<string>();
        for (let pageIdx = 0; pageIdx < 3; pageIdx++) {
          await paceLmsBatchRequest(150);
          ensureQueueNotStopped();
          const rFin = await lmsHttpClient.findClassesMissAttendOrComment(
            "ADMIN",
            {
              type: [],
              centres: activeCentreIds,
              status: ["FINISHED"],
              pageIndex: pageIdx,
              itemsPerPage: 100,
              orderBy: "createdAt_desc",
            },
            { noPlaywrightBootstrap: noPw }
          );
          if (rFin.error) {
            finOk = false;
            finErr = rFin.error;
            break;
          }
          const pageItemsFin = Array.isArray(rFin.data) ? rFin.data : [];
          let missingIdFin = 0;
          let newUniqueFin = 0;
          for (const item of pageItemsFin) {
            const cid = String(item?.id || "").trim();
            if (!cid) {
              missingIdFin++;
              continue;
            }
            if (!seenTier2FinIds.has(cid)) {
              seenTier2FinIds.add(cid);
              newUniqueFin++;
            }
          }
          tier2RawCount += pageItemsFin.length;
          pushUnique(pageItemsFin);
          if (missingIdFin > 0) {
            finOk = false;
            finErr = `Danh sách lớp classesMissAttendOrComment FINISHED trang ${pageIdx + 1} có ${missingIdFin} bản ghi thiếu LMS classId (id).`;
            break;
          }
          if (pageItemsFin.length === 0) break;
          if (newUniqueFin === 0) {
            finOk = false;
            finErr = `Danh sách lớp classesMissAttendOrComment FINISHED lặp lại hoàn toàn ở trang ${pageIdx + 1}.`;
            break;
          }
          if (isPageAllOlderFinished(pageItemsFin) || pageItemsFin.length < 100) {
            break;
          }
        }
      }

      tier2Complete = runOk && finOk;
      tier2Err = runErr || finErr;
      if (
        tier2Complete &&
        (tier2RawCount > 0 || !tier1Err) &&
        (tier1ExpectedRunningTotal === null ||
          seenTier2RunningIds.size >= tier1ExpectedRunningTotal)
      ) {
        discoveryComplete = true;
        discoveryError = "";
      } else if (!tier1Complete && !tier2Complete) {
        discoveryError = tier1Err || tier2Err;
      }
    }

    // Tier 3: search filter fallback by centerCode
    if (!hasCentres || (collected.length === 0 && !tier1Complete && !tier2Complete)) {
      let legacyComplete = true;
      let legacyErr = "";
      let legacyExpected: number | null = null;
      const seenLegacyIds = new Set<string>();
      let tier3RawCount = 0;

      for (let pageIdx = 0; pageIdx < 25; pageIdx++) {
        if (pageIdx > 0) await paceLmsBatchRequest(150);
        ensureQueueNotStopped();
        const r = await lmsHttpClient.listClasses(
          "ADMIN",
          {
            filter_textSearch: centerCode,
            pageIndex: pageIdx,
            itemsPerPage: 100,
          },
          { noPlaywrightBootstrap: noPw }
        );
        if (Array.isArray(r.errors) && r.errors.length > 0) {
          legacyComplete = false;
          legacyErr = String(r.errors[0]?.message || `GraphQL error ở trang ${pageIdx + 1}`);
          break;
        }
        const pageItems = Array.isArray(r.data) ? r.data : [];
        if (r.total !== null && Number.isFinite(r.total) && r.total >= 0) {
          legacyExpected =
            legacyExpected === null ? r.total : Math.max(legacyExpected, r.total);
        }
        let missingIdOnPage = 0;
        let newUniqueOnPage = 0;
        for (const item of pageItems) {
          const cid = String(item?.id || "").trim();
          if (!cid) {
            missingIdOnPage++;
            continue;
          }
          if (!seenLegacyIds.has(cid)) {
            seenLegacyIds.add(cid);
            newUniqueOnPage++;
          }
        }
        tier3RawCount += pageItems.length;
        pushUnique(pageItems);

        if (missingIdOnPage > 0) {
          legacyComplete = false;
          legacyErr = `Danh sách lớp trang ${pageIdx + 1} có ${missingIdOnPage} bản ghi thiếu LMS classId (id).`;
          break;
        }
        if (pageItems.length === 0) {
          if (legacyExpected !== null && seenLegacyIds.size < legacyExpected) {
            legacyComplete = false;
            legacyErr = `Danh sách lớp thiếu bản ghi duy nhất: ${seenLegacyIds.size}/${legacyExpected}`;
          }
          break;
        }
        if (newUniqueOnPage === 0) {
          legacyComplete = false;
          legacyErr = `Danh sách lớp lặp lại hoàn toàn ở trang ${pageIdx + 1} (${seenLegacyIds.size}/${legacyExpected ?? "?"}).`;
          break;
        }
        if (legacyExpected !== null && seenLegacyIds.size >= legacyExpected) break;
        if (legacyExpected === null && pageItems.length < 100) break;
        if (pageIdx === 24 && (legacyExpected === null || seenLegacyIds.size < legacyExpected)) {
          legacyComplete = false;
          legacyErr = `Danh sách lớp vượt quá 25 trang (${seenLegacyIds.size}/${legacyExpected ?? "?"}).`;
        }
      }

      if (!hasCentres) {
        discoveryComplete = legacyComplete;
        expectedTotal = legacyExpected;
        discoveryError = legacyErr;
      } else if (legacyComplete && (tier3RawCount > 0 || (!tier1Err && !tier2Err))) {
        discoveryComplete = true;
        discoveryError = "";
      }
    }

    // Tier 4: Cross-check classes on Teaching weekly schedule
    for (const t of teachingScheduleTargets) {
      const codeUpper = String(t?.classCode || "").trim().toUpperCase();
      if (!codeUpper || seenNames.has(codeUpper)) continue;
      const resT = await findSingleClassViaAdminApi(codeUpper, t.candidates, activeCentreIds, {
        noPlaywrightBootstrap: noPw,
      });
      if (resT.duplicateIds && resT.duplicateIds.length >= 2) {
        for (const dupId of resT.duplicateIds) {
          recordClassIdForCode(codeUpper, dupId);
        }
      } else if (resT.found) {
        pushUnique([resT.found]);
      }
    }
  }

  // B1: Detect any classCode mapping to >= 2 distinct LMS classIds BEFORE deduplication!
  const duplicateClassCodes: string[] = [];
  const duplicateDetailParts: string[] = [];
  for (const [code, idSet] of idsByClassCode.entries()) {
    if (idSet.size < 2) continue;
    if (singleClassCode && code !== singleClassCode) continue;
    if (scope === "CODING_ONLY" && isRoboticsClassCode(code)) continue;
    if (!singleClassCode && !scanIncludeMakeup && /-HB$/i.test(code)) continue;
    duplicateClassCodes.push(code);
    duplicateDetailParts.push(`${code} (${Array.from(idSet).join(", ")})`);
  }
  duplicateClassCodes.sort();
  const duplicateCodeSet = new Set(duplicateClassCodes);
  if (duplicateClassCodes.length > 0) {
    discoveryComplete = false;
    const dupMsg = `[DUPLICATE_CLASS_CODE_ID_CONFLICT] Phát hiện mã lớp trùng ánh xạ tới >= 2 LMS classId khác nhau: ${duplicateDetailParts.join("; ")}. Dừng fail-closed, không cập nhật lớp bị xung đột, không lập mốc và không dọn danh sách.`;
    discoveryError = discoveryError ? `${discoveryError} | ${dupMsg}` : dupMsg;
  }

  const filteredDiscovery = collected
    .map((c: any) => {
      const classCode = String(c?.name || "").trim().toUpperCase();
      let mainT = "";
      let taT = "";
      const sortedTeachers = [...(c?.teachers || [])].sort(
        (a: any, b: any) =>
          (a?.isActive !== false ? 0 : 1) - (b?.isActive !== false ? 0 : 1)
      );
      for (const t of sortedTeachers) {
        const tn = String(t?.teacher?.fullName || t?.teacher?.username || "").trim();
        const rn = [t?.role?.name, t?.role?.shortName, typeof t?.role === "string" ? t.role : ""]
          .filter(Boolean)
          .join(" ");
        if (!tn) continue;
        if (isTaRoleNameStrict(rn)) {
          if (!taT) taT = tn;
        } else if (!mainT) {
          mainT = tn;
        }
      }
      return {
        lmsClassId: String(c?.id || "").trim(),
        classCode,
        courseName: String(c?.course?.name || "").trim(),
        status: String(c?.status || "").trim(),
        startDate:
          c?.startDate !== undefined && c?.startDate !== null ? String(c.startDate).trim() : "",
        endDate:
          c?.endDate !== undefined && c?.endDate !== null ? String(c.endDate).trim() : "",
        mainTeacher: mainT,
        assistantTeacher: taT,
      };
    })
    .filter((c) => {
      if (!c.classCode || !c.lmsClassId) return false;
      if (duplicateCodeSet.has(c.classCode)) return false;
      if (singleClassCode) return c.classCode === singleClassCode;
      if (!scanIncludeMakeup && /-HB$/i.test(c.classCode)) return false;
      const statusUp = String(c.status || "").trim().toUpperCase();
      if (/CANCEL|CLOSE|DROP|PENDING|UPCOMING|OPENING|WAITING|PREPARING/.test(statusUp)) return false;
      const isRunning = isConfirmedRunningStatus(c.status);
      const isRecentFinished =
        statusUp.includes("FINISH") &&
        isAdminFinishedClassWithinGraceWindow(c.endDate, 14, nowMs);
      const onTeachingSchedule = teachingScheduleCodeSet.has(c.classCode);
      const needsDetailCheck = statusUp === "";
      if (!isRunning && !isRecentFinished && !onTeachingSchedule && !needsDetailCheck) {
        return false;
      }
      if (scope === "CODING_ONLY" && isRoboticsClassCode(c.classCode)) {
        return false;
      }
      return true;
    });

  const uniqueMap = new Map<string, (typeof filteredDiscovery)[number]>();
  for (const c of filteredDiscovery) {
    if (!uniqueMap.has(c.classCode)) uniqueMap.set(c.classCode, c);
  }
  const targetList = Array.from(uniqueMap.values());
  progressState.totalClasses = targetList.length;

  const perClass = new Map<
    string,
    {
      classByIdData: any | null;
      submissionGqlData: any | null;
      studentWorks: any[];
      studentLetters?: any[];
      error?: string;
      subError?: string;
      worksError?: string;
      worksUsedMinimalSchema?: boolean;
      worksRosterCoverageWarning?: string;
    }
  >();
  const skippedHistoricalClasses = new Set<string>();
  const recentGraceCutoffMs = nowMs - 14 * ONE_DAY_MS;
  let stoppedEarly = false;

  for (let idx = 0; idx < targetList.length; idx++) {
    const item = targetList[idx];
    ensureQueueNotStopped();
    params.onHeartbeat?.();
    if (progressState.stopAfterCurrentRequested) {
      stoppedEarly = true;
      break;
    }
    if (idx > 0) {
      await paceLmsBatchRequest(300);
    }
    progressState.currentClassCode = item.classCode;
    const isRob = isRoboticsClassCode(item.classCode);
    const onTeachingSchedule = teachingScheduleCodeSet.has(item.classCode);
    const checkActiveAfterDetail = !singleClassCode && !onTeachingSchedule;

    try {
      const clsRes = await lmsHttpClient.getClassById("ADMIN", item.lmsClassId, {
        allowClassFieldFallback: true,
        noPlaywrightBootstrap: noPw,
      });
      if (!clsRes.clsPayload) {
        throw new Error(clsRes.error || `Không đọc được chi tiết lớp ${item.classCode}.`);
      }
      const clsPayload = clsRes.clsPayload;
      assertMatchingLmsClassPayload(clsPayload, item.classCode, item.lmsClassId);

      if (!singleClassCode) {
        const stUpCheck = String(clsPayload?.status || "").trim().toUpperCase();
        if (/PENDING|UPCOMING|OPENING|WAITING|PREPARING/.test(stUpCheck)) {
          skippedHistoricalClasses.add(item.classCode);
          continue;
        }
      }
      if (checkActiveAfterDetail) {
        const stUp = String(clsPayload?.status || "").trim().toUpperCase();
        const isCancelled = /CANCEL|CLOSE|DROP|PENDING|UPCOMING|OPENING|WAITING|PREPARING/.test(stUp);
        const isRunningSt = stUp === "RUNNING" || stUp === "ACTIVE";
        if (isCancelled) {
          skippedHistoricalClasses.add(item.classCode);
          continue;
        }
        if (!isRunningSt) {
          const endMs = parseAdminNodeDateMs(clsPayload?.endDate);
          if (
            (stUp.includes("FINISH") && endMs !== null && endMs < recentGraceCutoffMs) ||
            (!stUp.includes("FINISH") && stUp !== "")
          ) {
            skippedHistoricalClasses.add(item.classCode);
            continue;
          }
        }
        const detailRunning = isConfirmedRunningStatus(String(clsPayload?.status || "").trim());
        const detailRecentFin =
          stUp.includes("FINISH") &&
          isAdminFinishedClassWithinGraceWindow(clsPayload?.endDate, 14, nowMs);
        if (!detailRunning && !detailRecentFin && stUp !== "") {
          skippedHistoricalClasses.add(item.classCode);
          continue;
        }
      }

      if (clsPayload?.status) item.status = String(clsPayload.status).trim();
      if (clsPayload?.startDate) item.startDate = String(clsPayload.startDate).trim();
      if (clsPayload?.endDate) item.endDate = String(clsPayload.endDate).trim();
      if (clsPayload?.course?.name) item.courseName = String(clsPayload.course.name).trim();
      const sortedDetailTeachers = [...(clsPayload?.teachers || [])].sort(
        (a: any, b: any) =>
          (a?.isActive !== false ? 0 : 1) - (b?.isActive !== false ? 0 : 1)
      );
      for (const t of sortedDetailTeachers) {
        const tn = String(t?.teacher?.fullName || t?.teacher?.username || "").trim();
        const rn = [t?.role?.name, t?.role?.shortName, typeof t?.role === "string" ? t.role : ""]
          .filter(Boolean)
          .join(" ");
        if (!tn) continue;
        if (isTaRoleNameStrict(rn)) {
          if (!item.assistantTeacher) item.assistantTeacher = tn;
        } else if (!item.mainTeacher) {
          item.mainTeacher = tn;
        }
      }

      let submissionGqlData: any = null;
      let subError = "";
      if (!isRob) {
        const subRes = await lmsHttpClient.findStudentSubmissionByClass("ADMIN", item.lmsClassId, {
          noPlaywrightBootstrap: noPw,
        });
        if (subRes.error || !subRes.submissionGqlData) {
          subError =
            subRes.error || "Không đọc được dữ liệu BTVN (submissions) từ LMS GraphQL.";
        } else {
          submissionGqlData = subRes.submissionGqlData;
        }
      }

      const slotsArr: any[] = Array.isArray(clsPayload?.slots) ? clsPayload.slots : [];
      const stUp = String(clsPayload?.status || "").toUpperCase();
      const isOneBasedForWorks = detectOneBasedSlotIndex(slotsArr);
      const maxSlotSn = slotsArr.reduce(
        (mx: number, s: any, sIdx: number) =>
          Math.max(mx, resolveSlotSessionNumber(s, sIdx, isOneBasedForWorks)),
        0
      );
      const needsWorks =
        stUp.includes("FINISH") || slotsArr.length >= 12 || maxSlotSn >= 12;

      let studentWorks: any[] = [];
      let studentLetters: any[] = [];
      let worksError = "";
      let worksUsedMinimalSchema = false;
      let worksRosterCoverageWarning = "";
      if (needsWorks) {
        const spckScope = extractSpckScopeFromClassPayload(clsPayload);
        const worksRes = await lmsHttpClient.findAllStudentWorks("ADMIN", item.lmsClassId, {
          classSessionIds: spckScope.classSessionIds,
          sessionIdToNumber: spckScope.sessionIdToNumber,
          studentIds: spckScope.studentIds,
          sessionScopeIncomplete: spckScope.sessionScopeIncomplete,
          expectedMinStudentCount: spckScope.expectedMinStudentCount,
          strictSingleSlotCapCheck: true,
          noPlaywrightBootstrap: noPw,
        });
        if (worksRes.error || !Array.isArray(worksRes.works)) {
          worksError =
            worksRes.error || "Không đọc được danh sách sản phẩm SPCK (findAllStudentWorks) từ LMS GraphQL.";
        } else {
          studentWorks = worksRes.works;
          worksUsedMinimalSchema = Boolean(worksRes.usedMinimalSchema);
          worksRosterCoverageWarning = String(worksRes.rosterCoverageWarning || "").trim();
        }
        const lettersRes = await lmsHttpClient.findStudentLettersByClass("ADMIN", item.lmsClassId, {
          noPlaywrightBootstrap: noPw,
        });
        studentLetters = lettersRes.letters || [];
      }

      perClass.set(item.classCode, {
        classByIdData: clsPayload,
        submissionGqlData,
        studentWorks,
        studentLetters,
        ...(subError ? { subError: sanitizeErrorMessage(subError) } : {}),
        ...(worksError ? { worksError: sanitizeErrorMessage(worksError) } : {}),
        ...(worksUsedMinimalSchema ? { worksUsedMinimalSchema: true } : {}),
        ...(worksRosterCoverageWarning
          ? { worksRosterCoverageWarning: redactSecrets(worksRosterCoverageWarning) }
          : {}),
      });
    } catch (clsErr: any) {
      if (noPw && isLmsTokenBootstrapRequiredError(clsErr)) {
        const msg = sanitizeErrorMessage(clsErr);
        throw new Error(
          msg.includes("HTTP_ONLY_SESSION_REQUIRED")
            ? msg
            : `HTTP_ONLY_SESSION_REQUIRED: ${msg}`
        );
      }
      if (
        isQueueStoppedError(clsErr) ||
        isLmsAuthFailureError(clsErr) ||
        isLmsTransientAuthError(clsErr)
      ) {
        throw clsErr;
      }
      perClass.set(item.classCode, {
        classByIdData: null,
        submissionGqlData: null,
        studentWorks: [],
        error: sanitizeErrorMessage(clsErr),
      });
    }
  }

  return {
    discoveredClasses: targetList.filter((c) => !skippedHistoricalClasses.has(c.classCode)),
    perClass,
    stoppedEarly,
    discoveryComplete,
    discoveryError: discoveryError || undefined,
    expectedTotal,
    ...(duplicateClassCodes.length > 0 ? { duplicateClassCodes } : {}),
    resolvedCentreIds: activeCentreIds,
  };
}

export async function scanAdminCenterClasses(options?: {
  scope?: AdminScanScope;
  classCode?: string;
  centerCode?: string;
  includeMakeup?: boolean;
  isBackgroundAutoSync?: boolean;
  httpOnlyNoPlaywright?: boolean;
  lockLeaseMs?: number;
  onLockWriteBoundaryForTest?: (
    stage: "CLASS_UPSERT" | "TEACHER_DIRECTORY" | "SNAPSHOT_COMMIT" | "RUN_UPDATE",
    context: {
      classCode?: string;
      lockKey: string;
      ownerId: string;
      fencingToken: number;
    }
  ) => Promise<void> | void;
  lmsBundleOverride?: AdminLmsFetchedBundle;
  lmsDirectoryOverride?: LmsTeachersDirectoryResult;
  teachingDeps?: AdminTeachingHttpFetcherDeps;
}): Promise<{
  success: boolean;
  runId: string;
  status: "COMPLETED" | "PARTIAL" | "STOPPED" | "FAILED";
  scannedCount: number;
  failedClasses: Array<{ classCode: string; error: string }>;
  warnings?: string[];
  overview: AdminCenterOverviewResponse;
  error?: string;
}> {
  const adminCfg = getDynamicAdminConfig();
  const centerCode = (options?.centerCode || adminCfg.adminCenterCode || "205ALHP")
    .trim()
    .toUpperCase();
  const scope: AdminScanScope = options?.scope || "ALL";
  const singleClassCode = options?.classCode
    ? String(options.classCode).trim().toUpperCase()
    : "";
  const scanIncludeMakeup = options?.includeMakeup !== false;
  const includeMakeup = scanIncludeMakeup;

  // B1: Reject any non-empty classCode when scope !== "SINGLE_CLASS"
  if (scope !== "SINGLE_CLASS" && singleClassCode) {
    throw new Error(
      redactSecrets(
        `Tham số không hợp lệ: không được truyền classCode ("${singleClassCode}") khi chế độ quét là "${scope}".`
      )
    );
  }
  if (scope === "SINGLE_CLASS" && !isValidLmsClassCode(singleClassCode)) {
    throw new Error(redactSecrets(`Mã lớp không hợp lệ: "${options?.classCode || ""}".`));
  }

  const progressState = initProgressState();
  if (progressState.isRunning) {
    throw new Error(
      "Đang có tiến trình quét Cơ sở Admin khác đang chạy. Vui lòng chờ hoàn tất hoặc bấm Dừng."
    );
  }

  const runId = `admin_scan_${Date.now()}_${crypto.randomUUID().slice(0, 8)}`;
  const nowIso = new Date().toISOString();
  const lockLeaseMs =
    typeof options?.lockLeaseMs === "number" &&
    Number.isFinite(options.lockLeaseMs) &&
    options.lockLeaseMs >= 1
      ? Math.floor(options.lockLeaseMs)
      : 120_000;
  const lockMode = options?.isBackgroundAutoSync ? "SCHEDULED" : "MANUAL";

  // Đợt 2B: Acquire shared SQLite lease lock with fencing token BEFORE touching progressState or DB.
  const lockAcquireRes = adminCenterRepo.acquireAdminScanLock({
    centerCode,
    ownerId: runId,
    ownerPid: process.pid,
    mode: lockMode,
    leaseMs: lockLeaseMs,
  });
  if (!lockAcquireRes.acquired) {
    const held = lockAcquireRes.heldBy;
    throw new Error(
      redactSecrets(
        `[SCAN_LOCK_HELD] Đang có tiến trình quét Cơ sở Admin khác đang chạy và giữ khóa (owner=${held?.ownerId || "unknown"}, pid=${held?.ownerPid ?? "?"}, mode=${held?.mode || "?"}). Vui lòng chờ hoàn tất.`
      )
    );
  }

  const activeLock = {
    lockKey: lockAcquireRes.lockKey,
    ownerId: lockAcquireRes.ownerId,
    fencingToken: lockAcquireRes.fencingToken,
  };
  let lastLeaseRenewMs = Date.now();
  let lockLostError: Error | null = null;
  let lockReleased = false;

  const releaseLockOnce = () => {
    if (lockReleased) return;
    lockReleased = true;
    try {
      if (lockLostError) {
        const currentLock = adminCenterRepo.getActiveAdminScanLock(centerCode);
        if (
          !currentLock ||
          currentLock.ownerId !== activeLock.ownerId ||
          Number(currentLock.fencingToken) !== activeLock.fencingToken
        ) {
          return;
        }
      }
      adminCenterRepo.releaseAdminScanLock({
        lockKey: activeLock.lockKey,
        ownerId: activeLock.ownerId,
        fencingToken: activeLock.fencingToken,
      });
    } catch {
      // Ignore release errors so cleanup never crashes caller
    }
  };

  const renewLockIfNeeded = (force: boolean = false) => {
    const now = Date.now();
    const renewThresholdMs = Math.min(30_000, Math.max(100, Math.floor(lockLeaseMs / 3)));
    if (!force && now - lastLeaseRenewMs < renewThresholdMs) {
      return;
    }
    const renewRes = adminCenterRepo.renewAdminScanLock({
      lockKey: activeLock.lockKey,
      ownerId: activeLock.ownerId,
      fencingToken: activeLock.fencingToken,
      leaseMs: lockLeaseMs,
    });
    if (!renewRes.renewed) {
      const err = new Error(
        `[SCAN_LOCK_LOST] Mất quyền gia hạn khóa quét Cơ sở Admin (${activeLock.lockKey}, fencingToken=${activeLock.fencingToken}, reason=${renewRes.reason || "UNKNOWN"}). Hủy ghi dữ liệu để chống ghi đè xung đột.`
      );
      lockLostError = err;
      throw err;
    }
    lastLeaseRenewMs = now;
  };

  const assertLockStillOwned = async (
    stage: "CLASS_UPSERT" | "TEACHER_DIRECTORY" | "SNAPSHOT_COMMIT" | "RUN_UPDATE",
    classCode?: string
  ) => {
    if (options?.onLockWriteBoundaryForTest) {
      await options.onLockWriteBoundaryForTest(stage, {
        classCode,
        lockKey: activeLock.lockKey,
        ownerId: activeLock.ownerId,
        fencingToken: activeLock.fencingToken,
      });
    }
    const stillOwned = adminCenterRepo.assertAdminScanLockOwner({
      lockKey: activeLock.lockKey,
      ownerId: activeLock.ownerId,
      fencingToken: activeLock.fencingToken,
    });
    if (!stillOwned) {
      const err = new Error(
        `[SCAN_LOCK_LOST] Mất quyền sở hữu khóa quét Cơ sở Admin (${activeLock.lockKey}, fencingToken=${activeLock.fencingToken}) tại bước ${stage}${
          classCode ? ` (${classCode})` : ""
        }. Hủy ghi dữ liệu để chống ghi đè xung đột.`
      );
      lockLostError = err;
      throw err;
    }
  };

  let scanRunCreated = false;

  try {
    Object.assign(progressState, {
      isRunning: true,
      runId,
      scanScope: scope,
      totalClasses: 0,
      scannedClasses: 0,
      currentClassCode: null,
      stopAfterCurrentRequested: false,
      lastError: null,
      startedAt: nowIso,
      finishedAt: null,
    });

    adminCenterRepo.createScanRun({
      runId,
      centerCode,
      scanScope: scope,
      status: "RUNNING",
      totalClasses: 0,
      scannedClasses: 0,
      failedClassesJson: "[]",
      summaryJson: "{}",
    });
    scanRunCreated = true;

    return await taskQueue.enqueue({
      id: runId,
      jobType: "CUSTOM",
      classId: singleClassCode || centerCode,
      description: `Quét Quản lý Cơ sở ${centerCode} (${scope})`,
      execute: async () => {
        const failedClasses: Array<{ classCode: string; error: string }> = [];
        const runWarnings: string[] = [];
        let scannedCount = 0;
        let scannedOkCount = 0;
        let hasPartialClassData = false;
        let finalRunStatus: "COMPLETED" | "PARTIAL" | "STOPPED" | "FAILED" = "COMPLETED";

        try {
          ensureQueueNotStopped();

          // 1. Fetch Teaching weekly overview (index.php, check_nhanxet.php, hocbu.php)
          const teachingOverview = await fetchAdminTeachingOverviewPages(
            options?.teachingDeps
          );
          for (const w of teachingOverview.fetchWarnings || []) {
            runWarnings.push(redactSecrets(w));
          }

          // Quick TEACHING_ONLY mode: refresh Teaching schedule / check_nhanxet / hocbu / projects without browser
          if (scope === "TEACHING_ONLY") {
            const existingRows = adminCenterRepo.listClasses({
              centerCode,
              includeMakeup: true,
            });
            progressState.totalClasses = existingRows.length;

            const detailTargets = existingRows.map((r) => ({
              classCode: r.classCode,
              blockType: r.blockType,
              needScores: r.blockType === "CODING",
              needSpckProject: r.currentSessionNumber >= 10,
            }));
            const { detailsByClass, warnings: detailWarnings } =
              await fetchTeachingClassDetailsBatch(detailTargets, options?.teachingDeps);
            for (const w of detailWarnings || []) {
              runWarnings.push(redactSecrets(w));
            }
            const hasCheckNhanXetError = teachingOverview.fetchWarnings.some((w) =>
              w.includes("/check_nhanxet.php")
            );
            const bcnbVerif = teachingOverview.bcnbWeekVerification;
            const bcnbUnverified =
              hasCheckNhanXetError || bcnbVerif?.currentWeekVerified === false;
            const bcnbReason = bcnbUnverified
              ? redactSecrets(
                  (bcnbVerif?.unverifiedReasons || []).join("; ") ||
                    "BCNB chưa xác minh tuần"
                )
              : null;

            for (const existing of existingRows) {
              ensureQueueNotStopped();
              renewLockIfNeeded();
              if (progressState.stopAfterCurrentRequested) {
                finalRunStatus = "STOPPED";
                break;
              }
              progressState.currentClassCode = existing.classCode;

              const schedule = teachingOverview.scheduleByClass.get(existing.classCode);
              const checkRows = teachingOverview.checkRowsByClass.get(existing.classCode) || [];
              const detail = detailsByClass.get(existing.classCode) || null;
              const makeupRows = teachingOverview.makeupByClass.get(existing.classCode) || [];

              const weeklyOps = safeJsonParse<
                AdminWeeklyOpsSummary & { _teacherMeta?: PersistedWeeklyTeacherMeta }
              >(existing.weeklyOpsJson, {} as AdminWeeklyOpsSummary);
              const matchedCheck = findMatchingCheckNhanXetRow(
                checkRows,
                existing.classCode,
                weeklyOps.evaluatedSessionNumber || 0,
                weeklyOps.evaluatedSessionDate
              );
              if (bcnbUnverified) {
                // B2: Preserve prior verified zaloStatus/lmsCheckStatus/bcnbVerifiedAt for reference
                // while marking bcnbWeekVerified=false, channels UNVERIFIED, and late flags false!
                weeklyOps.bcnbWeekVerified = false;
                weeklyOps.bcnbUnverifiedReason = bcnbReason;
                weeklyOps.zaloChannelState = "UNVERIFIED";
                weeklyOps.lmsChannelState = "UNVERIFIED";
                weeklyOps.isZaloLateOrMissing = false;
                weeklyOps.isLmsLateOrMissing = false;
              } else if (matchedCheck) {
                const zaloSt = deriveTeachingChannelState(
                  matchedCheck.zaloChannelState,
                  matchedCheck.zaloStatus,
                  true
                );
                const lmsSt = deriveTeachingChannelState(
                  matchedCheck.lmsChannelState,
                  matchedCheck.lmsStatus,
                  true
                );
                weeklyOps.zaloStatus = matchedCheck.zaloStatus;
                weeklyOps.zaloDeadline = matchedCheck.zaloDeadline;
                weeklyOps.zaloChannelState = zaloSt;
                weeklyOps.isZaloLateOrMissing = isTeachingCheckLateOrMissing(
                  matchedCheck.zaloStatus,
                  zaloSt
                );
                weeklyOps.lmsCheckStatus = matchedCheck.lmsStatus;
                weeklyOps.lmsDeadline = matchedCheck.lmsDeadline;
                weeklyOps.lmsChannelState = lmsSt;
                weeklyOps.isLmsLateOrMissing = isTeachingCheckLateOrMissing(
                  matchedCheck.lmsStatus,
                  lmsSt
                );
                weeklyOps.checkIssueNote = matchedCheck.issueDescription;
                weeklyOps.checkTeacherNote = matchedCheck.teacherNote || "";
                weeklyOps.bcnbWeekVerified = true;
                weeklyOps.bcnbVerifiedAt =
                  bcnbVerif?.verifiedAt || new Date().toISOString();
                weeklyOps.bcnbUnverifiedReason = null;
              } else if ((weeklyOps.evaluatedSessionNumber || 0) > 0) {
                weeklyOps.zaloStatus = "Chưa xác minh";
                weeklyOps.zaloDeadline = "";
                weeklyOps.zaloChannelState = "UNVERIFIED";
                weeklyOps.isZaloLateOrMissing = false;
                weeklyOps.lmsCheckStatus = "Chưa xác minh";
                weeklyOps.lmsDeadline = "";
                weeklyOps.lmsChannelState = "UNVERIFIED";
                weeklyOps.isLmsLateOrMissing = false;
                weeklyOps.checkIssueNote = "";
                weeklyOps.checkTeacherNote = "";
                weeklyOps.bcnbWeekVerified = true;
                weeklyOps.bcnbVerifiedAt =
                  bcnbVerif?.verifiedAt || new Date().toISOString();
                weeklyOps.bcnbUnverifiedReason = null;
              }

              const existingSnap = safeJsonParse<any>(existing.lmsReportCardSnapshotJson, null);
              const updatedRecord = computeAdminClassAudits({
                centerCode,
                rawClassMeta: {
                  classCode: existing.classCode,
                  lmsClassId: existing.lmsClassId,
                  courseName: existing.courseName,
                  status: existing.status,
                  startDate: existing.startDate,
                  endDate: existing.endDate,
                  mainTeacher: existing.mainTeacher,
                  assistantTeacher: existing.assistantTeacher,
                },
                classByIdData: existingSnap
                  ? {
                      id: existing.lmsClassId,
                      name: existing.classCode,
                      status: existing.status,
                      startDate: existing.startDate,
                      endDate: existing.endDate,
                      students: (existingSnap.students || []).map((s: any) => ({
                        activeInClass: s.isActive !== false,
                        student: { id: s.studentId, fullName: s.fullName },
                      })),
                      slots: [],
                    }
                  : null,
                submissionGqlData: null,
                studentWorks: [],
                teachingScheduleEntry: schedule || null,
                teachingCheckRows: checkRows,
                teachingBcnbVerification: bcnbVerif || null,
                teachingDetail: detail,
                teachingMakeupRows: makeupRows,
              });

              const failedEps = new Set(detail?.failedEndpoints || []);
              const preservedTeachingStudentCount = failedEps.has("students")
                ? existing.teachingStudentCount
                : updatedRecord.teachingStudentCount;
              const preserveSpck = failedEps.has("project") || failedEps.has("tasks");
              const classErrText =
                detail?.hasFetchError && (detail.fetchErrors || []).length > 0
                  ? redactSecrets(detail.fetchErrors!.join(" | "))
                  : null;
              if (classErrText) {
                failedClasses.push({ classCode: existing.classCode, error: classErrText });
              } else {
                scannedOkCount++;
              }

              // Fencing token check IMMEDIATELY BEFORE writing class row
              await assertLockStillOwned("CLASS_UPSERT", existing.classCode);

              // Preserve existing LMS-derived weeklyOps / btvn / spckAudit / snapshot while updating Teaching fields
              adminCenterRepo.upsertClass({
                ...existing,
                timeSlot: schedule?.timeSlot || existing.timeSlot,
                specialEvent: schedule?.specialEvent || existing.specialEvent,
                teachingStudentCount: preservedTeachingStudentCount,
                weeklyOpsJson: JSON.stringify(weeklyOps),
                spckTasksJson: preserveSpck ? existing.spckTasksJson : updatedRecord.spckTasksJson,
                spckTasksSyncStatus: preserveSpck
                  ? existing.spckTasksSyncStatus
                  : updatedRecord.spckTasksSyncStatus,
                lastError: classErrText,
              });
              scannedCount++;
              progressState.scannedClasses = scannedCount;
            }

            if (finalRunStatus !== "STOPPED") {
              if (existingRows.length === 0) {
                const emptyMsg =
                  "Chưa có lớp nào trong cơ sở để làm mới dữ liệu Teaching (0 lớp). Vui lòng chạy Quét toàn cơ sở trước.";
                if (!runWarnings.includes(emptyMsg)) {
                  runWarnings.push(emptyMsg);
                }
                finalRunStatus =
                  teachingOverview.fetchWarnings.length > 0 ? "FAILED" : "PARTIAL";
              } else if (failedClasses.length > 0 || runWarnings.length > 0) {
                finalRunStatus = scannedOkCount > 0 ? "PARTIAL" : "FAILED";
              }
            }

            await assertLockStillOwned("RUN_UPDATE");
            adminCenterRepo.updateScanRun(runId, {
              status: finalRunStatus,
              totalClasses: progressState.totalClasses,
              scannedClasses: scannedCount,
              failedClassesJson: JSON.stringify(failedClasses),
              finishedAt: new Date().toISOString(),
            });

            releaseLockOnce();
            const overview = buildAdminOverviewResponse({
              includeMakeup,
              centerCode,
              makeupRecords: teachingOverview.makeupRows,
            });
            return {
              success: finalRunStatus === "COMPLETED",
              runId,
              status: finalRunStatus,
              scannedCount,
              failedClasses,
              ...(runWarnings.length > 0 ? { warnings: runWarnings } : {}),
              ...(finalRunStatus !== "COMPLETED" && (runWarnings.length > 0 || failedClasses.length > 0)
                ? {
                    error: redactSecrets(
                      runWarnings[0] || failedClasses[0]?.error || "Quét Teaching chưa hoàn tất."
                    ),
                  }
                : {}),
              overview,
            };
          }

        // 2. LMS GraphQL scan via pure-Node ADMIN API first, with Single Persistent Context + Admin Role Swap fallback
        let lmsBundle: AdminLmsFetchedBundle;
        if (options?.lmsBundleOverride) {
          lmsBundle = options.lmsBundleOverride;
        } else {
          const runPlaywrightAdminBundle = (): Promise<AdminLmsFetchedBundle> => {
            if (options?.httpOnlyNoPlaywright) {
              return Promise.reject(
                new Error(
                  "HTTP_ONLY_SESSION_REQUIRED: Đã chặn tuyệt đối khởi chạy trình duyệt Playwright trong chế độ quét nền HTTP-only."
                )
              );
            }
            return authService.withAdminLmsSession(async (page) => {
            const interceptor = createNetworkInterceptor(page);
            const captureState = {
              capturedHeaders: {} as Record<string, string>,
              capturedGetClassQuery: "",
              capturedSubmissionQuery: "",
              capturedSubmissionVars: null as any,
              capturedCentres: [] as string[],
            };
            const reqListener = buildLmsGqlCaptureListener(captureState);

            page.on("request", reqListener);
            try {
              const initialCentreIds = adminCfg.adminLmsCentreIds;
              const classesUrl =
                initialCentreIds.length > 0
                  ? `${config.lmsUrl.replace(/\/$/, "")}/admin/classes?centres=${encodeURIComponent(JSON.stringify(initialCentreIds))}`
                  : `${config.lmsUrl.replace(/\/$/, "")}/admin/classes`;
              await page.goto(classesUrl, { waitUntil: "domcontentloaded", timeout: 30000 });
              await page.waitForTimeout(1800);
              await interceptor.dismissForbiddenToast();

              if (
                !captureState.capturedHeaders.authorization &&
                !captureState.capturedHeaders.Authorization &&
                !captureState.capturedHeaders.token &&
                !captureState.capturedHeaders.Token
              ) {
                await page.reload({ waitUntil: "domcontentloaded", timeout: 25000 }).catch(() => {});
                await page.waitForTimeout(2000);
              }

              await page
                .evaluate("window.__name = window.__name || function(f){ return f; }")
                .catch(() => {});

              const activeCentreIds = adminCfg.adminLmsCentreFilterDisabled
                ? []
                : captureState.capturedCentres.length > 0 && initialCentreIds.length === 0
                  ? [...captureState.capturedCentres]
                  : initialCentreIds;
              const discoveryHeaders = await resolveAdminPageAuthHeaders(
                page,
                captureState.capturedHeaders
              );

              const teachingScheduleCodeSet = new Set<string>();
              const teachingScheduleTargets: Array<{ classCode: string; candidates: string[] }> = [];
              if (!singleClassCode) {
                for (const rawCode of teachingOverview.scheduleByClass.keys()) {
                  const cleanCode = String(rawCode || "").trim().toUpperCase();
                  if (!cleanCode) continue;
                  if (scope === "CODING_ONLY" && isRoboticsClassCode(cleanCode)) {
                    continue;
                  }
                  if (!teachingScheduleCodeSet.has(cleanCode)) {
                    teachingScheduleCodeSet.add(cleanCode);
                    teachingScheduleTargets.push({
                      classCode: cleanCode,
                      candidates: buildLmsClassSearchCandidates(cleanCode),
                    });
                  }
                }
              }

              // Step 2a: Discover campus classes via GraphQL pagination (strict completeness check)
              const discoveryResult = await page.evaluate(
                async ({
                  hdrs,
                  cCode,
                  centreIds,
                  isSingleClass,
                  singleCandidates,
                  teachingTargets,
                  recentFinishedCutoffMs,
                  clsQuery,
                  minClsQuery,
                  campusClassesQ,
                  campusClassesNoStatusQ,
                  missAttendQ,
                  missAttendMinQ,
                }: any) => {
                  const headers: Record<string, string> = {
                    "content-type": "application/json",
                  };
                  for (const [k, v] of Object.entries(hdrs || {})) {
                    const kl = k.toLowerCase();
                    if (
                      kl === "authorization" ||
                      kl === "token" ||
                      kl.startsWith("x-") ||
                      kl.startsWith("apollo-")
                    ) {
                      headers[k] = String(v);
                    }
                  }
                  const gql = async (query: string, variables?: any, operationName?: string) => {
                    const r = await fetch("https://lms-api.mindx.edu.vn/", {
                      method: "POST",
                      headers,
                      body: JSON.stringify({
                        query,
                        variables,
                        ...(operationName ? { operationName } : {}),
                      }),
                    });
                    const parsed =
                      typeof r?.json === "function" ? await r.json().catch(() => null) : null;
                    if (!r || !r.ok) {
                      const gqlMsg =
                        Array.isArray(parsed?.errors) && parsed.errors.length > 0
                          ? String(parsed.errors[0]?.message || "")
                          : "";
                      return {
                        __httpError: true,
                        status: Number(r?.status || 0),
                        errors: [{ message: gqlMsg || `LMS GraphQL HTTP ${r?.status ?? "ERR"}` }],
                        data: null,
                      };
                    }
                    if (!parsed || typeof parsed !== "object") {
                      return {
                        __httpError: true,
                        status: Number(r.status || 0),
                        errors: [{ message: `LMS GraphQL phản hồi không hợp lệ (HTTP ${r.status})` }],
                        data: null,
                      };
                    }
                    return parsed;
                  };
                  const isTransportOrAuthErr = (resObj: any) =>
                    Boolean(resObj?.__httpError) &&
                    (Number(resObj?.status) === 401 ||
                      Number(resObj?.status) === 403 ||
                      Number(resObj?.status) >= 500);

                  const collected: any[] = [];
                  const seenIds = new Set<string>();
                  const seenNames = new Set<string>();
                  const idsByName = new Map<string, Set<string>>();
                  const recordNameId = (nm: string, id: string) => {
                    if (!nm || !id) return;
                    let set = idsByName.get(nm);
                    if (!set) {
                      set = new Set<string>();
                      idsByName.set(nm, set);
                    }
                    set.add(id);
                  };
                  const pushUnique = (items: any[]) => {
                    for (const item of items || []) {
                      if (!item || typeof item !== "object") continue;
                      const id = String(item.id || "").trim();
                      const nm = String(item.name || "").trim().toUpperCase();
                      if (!id && !nm) continue;
                      if (nm && id) recordNameId(nm, id);
                      if ((id && seenIds.has(id)) || (nm && seenNames.has(nm))) continue;
                      if (id) seenIds.add(id);
                      if (nm) seenNames.add(nm);
                      collected.push(item);
                    }
                  };

                  const parseEndDateMs = (raw: any): number | null => {
                    if (typeof raw === "number" && Number.isFinite(raw)) {
                      return raw > 1e12 ? raw : raw * 1000;
                    }
                    const s = String(raw || "").trim();
                    if (!s || s === "0000-00-00") return null;
                    const iso = Date.parse(s);
                    if (Number.isFinite(iso)) return iso;
                    const dmy = s.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{2,4})/);
                    if (dmy) {
                      const d = Number(dmy[1]);
                      const m = Number(dmy[2]);
                      let y = Number(dmy[3]);
                      if (y < 100) y += 2000;
                      const dt = Date.UTC(y, m - 1, d);
                      return Number.isFinite(dt) ? dt : null;
                    }
                    return null;
                  };

                  const isPageAllOlderFinished = (items: any[]): boolean => {
                    if (!Array.isArray(items) || items.length === 0) return false;
                    let hasValidDate = false;
                    for (const item of items) {
                      const ms = parseEndDateMs(item?.endDate);
                      if (ms === null) return false;
                      hasValidDate = true;
                      if (ms >= recentFinishedCutoffMs) return false;
                    }
                    return hasValidDate;
                  };

                  let expectedTotal: number | null = null;
                  let complete = true;
                  let errorMsg = "";

                  const searchSingleExact = async (targetCode: string, candidates: string[]) => {
                    const normTarget = String(targetCode || "").trim().toUpperCase();
                    const PAGE_SIZE = 50;
                    const MAX_PAGES = 10;
                    let anyOk = false;
                    let lastErr = "";
                    let sawTransportErr = false;

                    for (const cand of candidates) {
                      const matchedById = new Map<string, any>();
                      const seenCandIds = new Set<string>();
                      let observedCandTotal: number | null = null;
                      let candComplete = true;
                      let candAnyOk = false;
                      let usedMinimalNoPagination = false;

                      for (let pageIdx = 0; pageIdx < MAX_PAGES; pageIdx++) {
                        let r = await gql(clsQuery, {
                          text: cand,
                          pageIndex: pageIdx,
                          itemsPerPage: PAGE_SIZE,
                        });
                        if (
                          pageIdx === 0 &&
                          ((Array.isArray(r?.errors) && r.errors.length > 0) ||
                            !Array.isArray(r?.data?.classes?.data)) &&
                          minClsQuery &&
                          !isTransportOrAuthErr(r)
                        ) {
                          r = await gql(minClsQuery, { text: cand });
                          usedMinimalNoPagination = true;
                        }
                        if (
                          (!Array.isArray(r?.errors) || r.errors.length === 0) &&
                          Array.isArray(r?.data?.classes?.data)
                        ) {
                          candAnyOk = true;
                          anyOk = true;
                          const pageItems = r.data.classes.data;
                          const rawTotal = r?.data?.classes?.pagination?.total;
                          const total =
                            typeof rawTotal === "number" && Number.isFinite(rawTotal) && rawTotal >= 0
                              ? rawTotal
                              : null;
                          if (total !== null) {
                            observedCandTotal =
                              observedCandTotal === null
                                ? total
                                : Math.max(observedCandTotal, total);
                          }
                          let missingIdOnPage = 0;
                          let newUniqueOnPage = 0;
                          for (const c of pageItems) {
                            const nm = String(c?.name || "").trim().toUpperCase();
                            const cid = String(c?.id || "").trim();
                            if (!cid) {
                              missingIdOnPage++;
                              continue;
                            }
                            if (!seenCandIds.has(cid)) {
                              seenCandIds.add(cid);
                              newUniqueOnPage++;
                            }
                            if (nm === normTarget && !matchedById.has(cid)) {
                              matchedById.set(cid, c);
                            }
                          }
                          if (matchedById.size >= 2) {
                            const distinctIds = Array.from(matchedById.keys());
                            for (const did of distinctIds) recordNameId(normTarget, did);
                            return {
                              found: null,
                              anyOk: true,
                              duplicateIds: distinctIds,
                              error: `[DUPLICATE_CLASS_CODE_ID_CONFLICT] Mã lớp ${normTarget} ánh xạ tới ${distinctIds.length} LMS classId khác nhau (${distinctIds.join(", ")}).`,
                            };
                          }
                          if (missingIdOnPage > 0) {
                            candComplete = false;
                            if (!lastErr) {
                              lastErr = `Danh sách tìm lớp ${normTarget} có ${missingIdOnPage} bản ghi thiếu LMS classId (id).`;
                            }
                            break;
                          }
                          if (usedMinimalNoPagination) break;
                          if (pageItems.length === 0) {
                            if (observedCandTotal !== null && seenCandIds.size < observedCandTotal) {
                              candComplete = false;
                              if (!lastErr) {
                                lastErr = `Danh sách tìm lớp ${normTarget} bị thiếu trang (${seenCandIds.size}/${observedCandTotal}).`;
                              }
                            }
                            break;
                          }
                          if (newUniqueOnPage === 0) {
                            candComplete = false;
                            if (!lastErr) {
                              lastErr = `Danh sách tìm lớp ${normTarget} lặp lại hoàn toàn ở trang ${pageIdx + 1}.`;
                            }
                            break;
                          }
                          if (observedCandTotal !== null && seenCandIds.size >= observedCandTotal) break;
                          if (observedCandTotal === null && pageItems.length < PAGE_SIZE) break;
                          if (pageIdx === MAX_PAGES - 1) {
                            candComplete = false;
                            if (!lastErr) {
                              lastErr = `Kết quả tìm lớp ${normTarget} vượt quá giới hạn phân trang (${seenCandIds.size}/${observedCandTotal ?? "?"}).`;
                            }
                          }
                        } else {
                          candComplete = false;
                          const errMsg =
                            (Array.isArray(r?.errors) && r.errors[0]?.message) ||
                            `LMS GraphQL error (${normTarget})`;
                          if (isTransportOrAuthErr(r)) {
                            lastErr = errMsg;
                            sawTransportErr = true;
                            break;
                          }
                          if (!lastErr) {
                            lastErr = errMsg;
                          }
                          break;
                        }
                      }

                      if (candAnyOk && candComplete && matchedById.size === 1) {
                        return {
                          found: Array.from(matchedById.values())[0],
                          anyOk: true,
                          error: "",
                        };
                      }
                      if (!candComplete && matchedById.size >= 1) {
                        return {
                          found: null,
                          anyOk: false,
                          error:
                            lastErr ||
                            `Không thể xác minh tính duy nhất của mã lớp ${normTarget} do lỗi phân trang tìm kiếm.`,
                        };
                      }
                      if (sawTransportErr) break;
                    }

                    if (!sawTransportErr && Array.isArray(centreIds) && centreIds.length > 0 && missAttendQ) {
                      for (const cand of candidates) {
                        const matchedById = new Map<string, any>();
                        const seenMissIds = new Set<string>();
                        let attemptComplete = true;
                        let attemptAnyOk = false;

                        for (let pageIdx = 0; pageIdx < MAX_PAGES; pageIdx++) {
                          const vars = {
                            type: [],
                            search: cand,
                            centres: centreIds,
                            status: ["RUNNING", "FINISHED"],
                            pageIndex: pageIdx,
                            itemsPerPage: PAGE_SIZE,
                            orderBy: "createdAt_desc",
                          };
                          let mRes = await gql(missAttendQ, vars, "classesMissAttendOrComment");
                          if (
                            ((Array.isArray(mRes?.errors) && mRes.errors.length > 0) ||
                              !Array.isArray(mRes?.data?.classesMissAttendOrComment?.data)) &&
                            missAttendMinQ &&
                            !isTransportOrAuthErr(mRes)
                          ) {
                            mRes = await gql(missAttendMinQ, vars, "classesMissAttendOrComment");
                          }
                          const mData = mRes?.data?.classesMissAttendOrComment?.data;
                          if (
                            (!Array.isArray(mRes?.errors) || mRes.errors.length === 0) &&
                            Array.isArray(mData)
                          ) {
                            attemptAnyOk = true;
                            anyOk = true;
                            let missingIdOnPage = 0;
                            let newUniqueOnPage = 0;
                            for (const c of mData) {
                              const nm = String(c?.name || "").trim().toUpperCase();
                              const cid = String(c?.id || "").trim();
                              if (!cid) {
                                missingIdOnPage++;
                                continue;
                              }
                              if (!seenMissIds.has(cid)) {
                                seenMissIds.add(cid);
                                newUniqueOnPage++;
                              }
                              if (nm === normTarget && !matchedById.has(cid)) {
                                matchedById.set(cid, c);
                              }
                            }
                            if (matchedById.size >= 2) {
                              const distinctIds = Array.from(matchedById.keys());
                              for (const did of distinctIds) recordNameId(normTarget, did);
                              return {
                                found: null,
                                anyOk: true,
                                duplicateIds: distinctIds,
                                error: `[DUPLICATE_CLASS_CODE_ID_CONFLICT] Mã lớp ${normTarget} ánh xạ tới ${distinctIds.length} LMS classId khác nhau (${distinctIds.join(", ")}).`,
                              };
                            }
                            if (missingIdOnPage > 0) {
                              attemptComplete = false;
                              if (!lastErr) {
                                lastErr = `Kết quả tìm lớp ${normTarget} (missAttend) có ${missingIdOnPage} bản ghi thiếu LMS classId (id).`;
                              }
                              break;
                            }
                            if (mData.length === 0) break;
                            if (newUniqueOnPage === 0) {
                              attemptComplete = false;
                              if (!lastErr) {
                                lastErr = `Kết quả tìm lớp ${normTarget} (missAttend) lặp lại hoàn toàn ở trang ${pageIdx + 1}.`;
                              }
                              break;
                            }
                            if (mData.length < PAGE_SIZE) break;
                            if (pageIdx === MAX_PAGES - 1) {
                              attemptComplete = false;
                              if (!lastErr) {
                                lastErr = `Kết quả tìm lớp ${normTarget} (missAttend) vượt quá giới hạn phân trang.`;
                              }
                            }
                          } else {
                            attemptComplete = false;
                            const errMsg =
                              (Array.isArray(mRes?.errors) && mRes.errors[0]?.message) || lastErr;
                            if (isTransportOrAuthErr(mRes)) {
                              lastErr = errMsg;
                              sawTransportErr = true;
                              break;
                            }
                            if (!lastErr) {
                              lastErr = errMsg;
                            }
                            break;
                          }
                        }

                        if (attemptAnyOk && attemptComplete && matchedById.size === 1) {
                          return {
                            found: Array.from(matchedById.values())[0],
                            anyOk: true,
                            error: "",
                          };
                        }
                        if (!attemptComplete && matchedById.size >= 1) {
                          return {
                            found: null,
                            anyOk: false,
                            error:
                              lastErr ||
                              `Không thể xác minh tính duy nhất của mã lớp ${normTarget} do lỗi phân trang.`,
                          };
                        }
                        if (sawTransportErr) break;
                      }
                    }

                    return { found: null, anyOk, error: lastErr };
                  };

                  if (isSingleClass) {
                    const candList =
                      Array.isArray(singleCandidates) && singleCandidates.length > 0
                        ? singleCandidates
                        : [String(cCode || "").trim().toUpperCase()];
                    const singleRes = await searchSingleExact(cCode, candList);
                    const dupSingleCodes: string[] = [];
                    if (singleRes.duplicateIds && singleRes.duplicateIds.length >= 2) {
                      dupSingleCodes.push(String(cCode || "").trim().toUpperCase());
                      complete = false;
                      errorMsg = singleRes.error;
                    } else if (singleRes.found) {
                      pushUnique([singleRes.found]);
                      expectedTotal = 1;
                      complete = true;
                    } else if (!singleRes.anyOk) {
                      complete = false;
                      errorMsg = singleRes.error || "Không đọc được danh sách lớp từ LMS GraphQL.";
                    }
                    return {
                      collected,
                      complete,
                      expectedTotal,
                      error: errorMsg,
                      duplicateClassCodes: dupSingleCodes,
                    };
                  }

                  const hasCentres = Array.isArray(centreIds) && centreIds.length > 0;
                  let tier1Complete = false;
                  let tier1Err = "";
                  let tier1ExpectedRunningTotal: number | null = null;

                  // Tier 1: Query classes by centre_in for RUNNING and recent FINISHED
                  if (hasCentres && campusClassesQ) {
                    let schemaSupportsStatus = true;
                    let runningComplete = true;
                    let runningErr = "";
                    const seenRunningIds = new Set<string>();
                    let observedRunningTotal: number | null = null;

                    for (let pageIdx = 0; pageIdx < 25; pageIdx++) {
                      const activeQ = schemaSupportsStatus
                        ? campusClassesQ
                        : campusClassesNoStatusQ;
                      const vars = schemaSupportsStatus
                        ? {
                            centres: centreIds,
                            status: ["RUNNING"],
                            pageIndex: pageIdx,
                            itemsPerPage: 100,
                          }
                        : {
                            centres: centreIds,
                            pageIndex: pageIdx,
                            itemsPerPage: 100,
                          };
                      let r = await gql(activeQ, vars);
                      if (
                        pageIdx === 0 &&
                        schemaSupportsStatus &&
                        campusClassesNoStatusQ &&
                        Array.isArray(r?.errors) &&
                        r.errors.length > 0 &&
                        !isTransportOrAuthErr(r)
                      ) {
                        schemaSupportsStatus = false;
                        r = await gql(campusClassesNoStatusQ, {
                          centres: centreIds,
                          pageIndex: pageIdx,
                          itemsPerPage: 100,
                        });
                      }
                      if (Array.isArray(r?.errors) && r.errors.length > 0) {
                        runningComplete = false;
                        runningErr = String(
                          r.errors[0]?.message || `GraphQL classes error trang ${pageIdx + 1}`
                        );
                        break;
                      }
                      const conn = r?.data?.classes;
                      const data = conn?.data;
                      if (!Array.isArray(data)) {
                        runningComplete = false;
                        runningErr = `Dữ liệu classes.data trang ${pageIdx + 1} không hợp lệ.`;
                        break;
                      }
                      const rawPageTotal = conn?.pagination?.total;
                      const pageTotal =
                        typeof rawPageTotal === "number"
                          ? rawPageTotal
                          : typeof rawPageTotal === "string" && rawPageTotal.trim() !== ""
                            ? Number(rawPageTotal)
                            : NaN;
                      if (Number.isFinite(pageTotal) && pageTotal >= 0) {
                        observedRunningTotal =
                          observedRunningTotal === null
                            ? pageTotal
                            : Math.max(observedRunningTotal, pageTotal);
                        tier1ExpectedRunningTotal = observedRunningTotal;
                      }
                      let missingIdOnPage = 0;
                      let newUniqueOnPage = 0;
                      for (const item of data) {
                        const cid = String(item?.id || "").trim();
                        if (!cid) {
                          missingIdOnPage++;
                          continue;
                        }
                        if (!seenRunningIds.has(cid)) {
                          seenRunningIds.add(cid);
                          newUniqueOnPage++;
                        }
                      }
                      pushUnique(data);

                      if (missingIdOnPage > 0) {
                        runningComplete = false;
                        runningErr = `Danh sách lớp RUNNING trang ${pageIdx + 1} có ${missingIdOnPage} bản ghi thiếu LMS classId (id).`;
                        break;
                      }
                      if (data.length === 0) {
                        if (
                          observedRunningTotal !== null &&
                          seenRunningIds.size < observedRunningTotal
                        ) {
                          runningComplete = false;
                          runningErr = `Danh sách lớp RUNNING thiếu bản ghi duy nhất: ${seenRunningIds.size}/${observedRunningTotal}`;
                        }
                        break;
                      }
                      if (newUniqueOnPage === 0) {
                        runningComplete = false;
                        runningErr = `Danh sách lớp RUNNING lặp lại hoàn toàn ở trang ${pageIdx + 1} (${seenRunningIds.size}/${observedRunningTotal ?? "?"}).`;
                        break;
                      }
                      if (observedRunningTotal !== null) {
                        if (seenRunningIds.size >= observedRunningTotal) {
                          break;
                        }
                      } else if (data.length < 100) {
                        break;
                      }
                      if (pageIdx === 24) {
                        runningComplete = false;
                        runningErr = `Danh sách lớp RUNNING vượt quá 25 trang (${seenRunningIds.size}/${observedRunningTotal ?? "?"}).`;
                      }
                    }

                    let finishedComplete = true;
                    let finishedErr = "";
                    if (runningComplete && schemaSupportsStatus) {
                      const seenFinishedIds = new Set<string>();
                      let observedFinishedTotal: number | null = null;
                      for (let pageIdx = 0; pageIdx < 3; pageIdx++) {
                        const rFin = await gql(campusClassesQ, {
                          centres: centreIds,
                          status: ["FINISHED"],
                          pageIndex: pageIdx,
                          itemsPerPage: 100,
                        });
                        if (Array.isArray(rFin?.errors) && rFin.errors.length > 0) {
                          finishedComplete = false;
                          finishedErr = String(
                            rFin.errors[0]?.message || `GraphQL FINISHED error trang ${pageIdx + 1}`
                          );
                          break;
                        }
                        const connFin = rFin?.data?.classes;
                        const dataFin = connFin?.data;
                        if (!Array.isArray(dataFin)) {
                          finishedComplete = false;
                          finishedErr = `Dữ liệu FINISHED classes.data trang ${pageIdx + 1} không hợp lệ.`;
                          break;
                        }
                        const rawTotalFin = connFin?.pagination?.total;
                        const pageTotalFin =
                          typeof rawTotalFin === "number"
                            ? rawTotalFin
                            : typeof rawTotalFin === "string" && rawTotalFin.trim() !== ""
                              ? Number(rawTotalFin)
                              : NaN;
                        if (Number.isFinite(pageTotalFin) && pageTotalFin >= 0) {
                          observedFinishedTotal =
                            observedFinishedTotal === null
                              ? pageTotalFin
                              : Math.max(observedFinishedTotal, pageTotalFin);
                        }
                        let missingIdFin = 0;
                        let newUniqueFin = 0;
                        for (const item of dataFin) {
                          const cid = String(item?.id || "").trim();
                          if (!cid) {
                            missingIdFin++;
                            continue;
                          }
                          if (!seenFinishedIds.has(cid)) {
                            seenFinishedIds.add(cid);
                            newUniqueFin++;
                          }
                        }
                        pushUnique(dataFin);

                        if (missingIdFin > 0) {
                          finishedComplete = false;
                          finishedErr = `Danh sách lớp FINISHED trang ${pageIdx + 1} có ${missingIdFin} bản ghi thiếu LMS classId (id).`;
                          break;
                        }
                        if (dataFin.length === 0) {
                          if (
                            observedFinishedTotal !== null &&
                            seenFinishedIds.size < observedFinishedTotal
                          ) {
                            finishedComplete = false;
                            finishedErr = `Danh sách lớp FINISHED thiếu bản ghi duy nhất: ${seenFinishedIds.size}/${observedFinishedTotal}`;
                          }
                          break;
                        }
                        if (newUniqueFin === 0) {
                          finishedComplete = false;
                          finishedErr = `Danh sách lớp FINISHED lặp lại hoàn toàn ở trang ${pageIdx + 1}.`;
                          break;
                        }
                        if (isPageAllOlderFinished(dataFin)) break;
                        if (observedFinishedTotal !== null) {
                          if (seenFinishedIds.size >= observedFinishedTotal) {
                            break;
                          }
                          if (pageIdx === 2) {
                            finishedComplete = false;
                            finishedErr = `Danh sách lớp FINISHED chưa đủ tổng số trong 3 trang (${seenFinishedIds.size}/${observedFinishedTotal}).`;
                          }
                        } else if (dataFin.length < 100) {
                          break;
                        }
                      }
                    }

                    tier1Complete = runningComplete && finishedComplete;
                    tier1Err = runningErr || finishedErr;
                    if (!tier1Complete) {
                      complete = false;
                      errorMsg = tier1Err;
                    }
                  }

                  // Tier 2: Proven classesMissAttendOrComment (type: [], centre_in) if Tier 1 failed or returned 0
                  let tier2Complete = false;
                  let tier2Err = "";
                  let tier2RawCount = 0;
                  if (hasCentres && missAttendQ && (!tier1Complete || collected.length === 0)) {
                    let useMinimalMiss = false;
                    let runOk = true;
                    let runErr = "";
                    const seenTier2RunningIds = new Set<string>();

                    for (let pageIdx = 0; pageIdx < 15; pageIdx++) {
                      const vars = {
                        type: [],
                        centres: centreIds,
                        status: ["RUNNING"],
                        pageIndex: pageIdx,
                        itemsPerPage: 100,
                        orderBy: "createdAt_desc",
                      };
                      let r = await gql(
                        useMinimalMiss && missAttendMinQ ? missAttendMinQ : missAttendQ,
                        vars,
                        "classesMissAttendOrComment"
                      );
                      if (
                        pageIdx === 0 &&
                        !useMinimalMiss &&
                        missAttendMinQ &&
                        ((Array.isArray(r?.errors) && r.errors.length > 0) ||
                          !Array.isArray(r?.data?.classesMissAttendOrComment?.data)) &&
                        !isTransportOrAuthErr(r)
                      ) {
                        useMinimalMiss = true;
                        r = await gql(missAttendMinQ, vars, "classesMissAttendOrComment");
                      }
                      if (Array.isArray(r?.errors) && r.errors.length > 0) {
                        runOk = false;
                        runErr = String(
                          r.errors[0]?.message || `classesMissAttendOrComment error trang ${pageIdx + 1}`
                        );
                        break;
                      }
                      const data = r?.data?.classesMissAttendOrComment?.data;
                      if (!Array.isArray(data)) {
                        runOk = false;
                        runErr = `Dữ liệu classesMissAttendOrComment trang ${pageIdx + 1} không hợp lệ.`;
                        break;
                      }
                      let missingIdOnPage = 0;
                      let newUniqueOnPage = 0;
                      for (const item of data) {
                        const cid = String(item?.id || "").trim();
                        if (!cid) {
                          missingIdOnPage++;
                          continue;
                        }
                        if (!seenTier2RunningIds.has(cid)) {
                          seenTier2RunningIds.add(cid);
                          newUniqueOnPage++;
                        }
                      }
                      tier2RawCount += data.length;
                      pushUnique(data);
                      if (missingIdOnPage > 0) {
                        runOk = false;
                        runErr = `Danh sách lớp classesMissAttendOrComment trang ${pageIdx + 1} có ${missingIdOnPage} bản ghi thiếu LMS classId (id).`;
                        break;
                      }
                      if (data.length === 0) break;
                      if (newUniqueOnPage === 0) {
                        runOk = false;
                        runErr = `Danh sách lớp classesMissAttendOrComment lặp lại hoàn toàn ở trang ${pageIdx + 1}.`;
                        break;
                      }
                      if (data.length < 100) break;
                      if (pageIdx === 14) {
                        runOk = false;
                        runErr = "Danh sách lớp classesMissAttendOrComment vượt quá 15 trang.";
                      }
                    }

                    let finOk = true;
                    let finErr = "";
                    if (runOk) {
                      const finVars = {
                        type: [],
                        centres: centreIds,
                        status: ["FINISHED"],
                        pageIndex: 0,
                        itemsPerPage: 60,
                        orderBy: "createdAt_desc",
                      };
                      const rFin = await gql(
                        useMinimalMiss && missAttendMinQ ? missAttendMinQ : missAttendQ,
                        finVars,
                        "classesMissAttendOrComment"
                      );
                      if (Array.isArray(rFin?.errors) && rFin.errors.length > 0) {
                        finOk = false;
                        finErr = String(
                          rFin.errors[0]?.message || "classesMissAttendOrComment FINISHED error"
                        );
                      } else {
                        const finData = rFin?.data?.classesMissAttendOrComment?.data;
                        if (!Array.isArray(finData)) {
                          finOk = false;
                          finErr = "Dữ liệu classesMissAttendOrComment FINISHED không hợp lệ.";
                        } else {
                          let missingIdFin = 0;
                          for (const item of finData) {
                            if (!String(item?.id || "").trim()) missingIdFin++;
                          }
                          tier2RawCount += finData.length;
                          pushUnique(finData);
                          if (missingIdFin > 0) {
                            finOk = false;
                            finErr = `Dữ liệu classesMissAttendOrComment FINISHED có ${missingIdFin} bản ghi thiếu LMS classId (id).`;
                          }
                        }
                      }
                    }

                    tier2Complete = runOk && finOk;
                    tier2Err = runErr || finErr;
                    if (
                      tier2Complete &&
                      (tier2RawCount > 0 || !tier1Err) &&
                      (tier1ExpectedRunningTotal === null ||
                        seenTier2RunningIds.size >= tier1ExpectedRunningTotal)
                    ) {
                      complete = true;
                      errorMsg = "";
                    } else if (!tier2Complete) {
                      complete = false;
                      errorMsg = tier2Err || tier1Err;
                    }
                  }

                  // Tier 3: Legacy filter_textSearch fallback when centreIds is empty OR both Tier 1 & 2 yielded 0
                  if (!hasCentres || (collected.length === 0 && !tier1Complete && !tier2Complete)) {
                    let legacyComplete = true;
                    let legacyErr = "";
                    let legacyExpected: number | null = null;
                    const seenLegacyIds = new Set<string>();
                    let tier3RawCount = 0;

                    for (let pageIdx = 0; pageIdx < 25; pageIdx++) {
                      const r = await gql(clsQuery, {
                        text: cCode,
                        pageIndex: pageIdx,
                        itemsPerPage: 100,
                      });
                      if (Array.isArray(r?.errors) && r.errors.length > 0) {
                        if (pageIdx === 0 && minClsQuery && !isTransportOrAuthErr(r)) {
                          const rMin = await gql(minClsQuery, { text: cCode });
                          const minData = rMin?.data?.classes?.data;
                          if (
                            (!Array.isArray(rMin?.errors) || rMin.errors.length === 0) &&
                            Array.isArray(minData)
                          ) {
                            let missingMinId = 0;
                            for (const item of minData) {
                              if (!String(item?.id || "").trim()) missingMinId++;
                            }
                            tier3RawCount += minData.length;
                            pushUnique(minData);
                            if (missingMinId > 0) {
                              legacyComplete = false;
                              legacyErr = `Truy vấn tối giản có ${missingMinId} bản ghi thiếu LMS classId (id).`;
                            } else if (minData.length >= 100) {
                              legacyComplete = false;
                              legacyErr =
                                "Truy vấn tối giản chạm giới hạn 100 lớp nên chưa xác minh đủ.";
                            }
                            break;
                          }
                          legacyComplete = false;
                          legacyErr = String(
                            rMin?.errors?.[0]?.message || "GraphQL minimal error"
                          );
                          break;
                        }
                        legacyComplete = false;
                        legacyErr = String(
                          r.errors[0]?.message || `GraphQL error ở trang ${pageIdx + 1}`
                        );
                        break;
                      }

                      const conn = r?.data?.classes;
                      const data = conn?.data;
                      if (!Array.isArray(data)) {
                        legacyComplete = false;
                        legacyErr = `Dữ liệu classes.data ở trang ${pageIdx + 1} không hợp lệ.`;
                        break;
                      }
                      const rawLegacyTotal = conn?.pagination?.total;
                      const pageTotal =
                        typeof rawLegacyTotal === "number"
                          ? rawLegacyTotal
                          : typeof rawLegacyTotal === "string" && rawLegacyTotal.trim() !== ""
                            ? Number(rawLegacyTotal)
                            : NaN;
                      if (Number.isFinite(pageTotal) && pageTotal >= 0) {
                        legacyExpected =
                          legacyExpected === null
                            ? pageTotal
                            : Math.max(legacyExpected, pageTotal);
                      }
                      let missingIdOnPage = 0;
                      let newUniqueOnPage = 0;
                      for (const item of data) {
                        const cid = String(item?.id || "").trim();
                        if (!cid) {
                          missingIdOnPage++;
                          continue;
                        }
                        if (!seenLegacyIds.has(cid)) {
                          seenLegacyIds.add(cid);
                          newUniqueOnPage++;
                        }
                      }
                      tier3RawCount += data.length;
                      pushUnique(data);

                      if (missingIdOnPage > 0) {
                        legacyComplete = false;
                        legacyErr = `Danh sách lớp trang ${pageIdx + 1} có ${missingIdOnPage} bản ghi thiếu LMS classId (id).`;
                        break;
                      }
                      if (data.length === 0) {
                        if (legacyExpected !== null && seenLegacyIds.size < legacyExpected) {
                          legacyComplete = false;
                          legacyErr = `Danh sách lớp thiếu bản ghi duy nhất: ${seenLegacyIds.size}/${legacyExpected}`;
                        }
                        break;
                      }
                      if (newUniqueOnPage === 0) {
                        legacyComplete = false;
                        legacyErr = `Danh sách lớp lặp lại hoàn toàn ở trang ${pageIdx + 1} (${seenLegacyIds.size}/${legacyExpected ?? "?"}).`;
                        break;
                      }
                      if (legacyExpected !== null && seenLegacyIds.size >= legacyExpected) {
                        break;
                      }
                      if (legacyExpected === null && data.length < 100) {
                        break;
                      }
                      if (pageIdx === 24 && (legacyExpected === null || seenLegacyIds.size < legacyExpected)) {
                        legacyComplete = false;
                        legacyErr = `Danh sách lớp vượt quá 25 trang (${seenLegacyIds.size}/${legacyExpected ?? "?"}).`;
                      }
                    }

                    if (!hasCentres) {
                      complete = legacyComplete;
                      expectedTotal = legacyExpected;
                      errorMsg = legacyErr;
                    } else if (legacyComplete && (tier3RawCount > 0 || (!tier1Err && !tier2Err))) {
                      complete = true;
                      errorMsg = "";
                    }
                  }

                  // Tier 4: Cross-check classes on Teaching weekly schedule missing from collected
                  if (Array.isArray(teachingTargets) && teachingTargets.length > 0) {
                    for (const t of teachingTargets) {
                      const codeUpper = String(t?.classCode || "").trim().toUpperCase();
                      if (!codeUpper || seenNames.has(codeUpper)) continue;
                      const resT = await searchSingleExact(
                        codeUpper,
                        Array.isArray(t?.candidates) && t.candidates.length > 0
                          ? t.candidates
                          : [codeUpper]
                      );
                      if (resT.found) {
                        pushUnique([resT.found]);
                      }
                    }
                  }

                  const duplicateClassCodes: string[] = [];
                  const dupParts: string[] = [];
                  for (const [nm, idSet] of idsByName.entries()) {
                    if (idSet.size >= 2) {
                      duplicateClassCodes.push(nm);
                      dupParts.push(`${nm} (${Array.from(idSet).join(", ")})`);
                    }
                  }
                  duplicateClassCodes.sort();
                  if (duplicateClassCodes.length > 0) {
                    complete = false;
                    const dupMsg = `[DUPLICATE_CLASS_CODE_ID_CONFLICT] Phát hiện mã lớp trùng ánh xạ tới >= 2 LMS classId khác nhau: ${dupParts.join("; ")}.`;
                    errorMsg = errorMsg ? `${errorMsg} | ${dupMsg}` : dupMsg;
                  }

                  return {
                    collected,
                    complete,
                    expectedTotal,
                    error: errorMsg,
                    duplicateClassCodes,
                  };
                },
                {
                  hdrs: discoveryHeaders,
                  cCode: singleClassCode || centerCode,
                  centreIds: activeCentreIds,
                  isSingleClass: Boolean(singleClassCode),
                  singleCandidates: singleClassCode
                    ? buildLmsClassSearchCandidates(singleClassCode)
                    : [],
                  teachingTargets: teachingScheduleTargets,
                  recentFinishedCutoffMs: Date.now() - 21 * ONE_DAY_MS,
                  clsQuery: FALLBACK_CLASSES_QUERY,
                  minClsQuery: MINIMAL_CLASSES_QUERY,
                  campusClassesQ: CAMPUS_CLASSES_BY_CENTRE_QUERY,
                  campusClassesNoStatusQ: CAMPUS_CLASSES_BY_CENTRE_NO_STATUS_QUERY,
                  missAttendQ: CAMPUS_MISS_ATTEND_CLASSES_QUERY,
                  missAttendMinQ: CAMPUS_MISS_ATTEND_MINIMAL_QUERY,
                }
              );

              const pwDuplicateClassCodes: string[] = Array.isArray(
                discoveryResult?.duplicateClassCodes
              )
                ? discoveryResult.duplicateClassCodes
                    .map((s: any) => String(s || "").trim().toUpperCase())
                    .filter((code: string) => {
                      if (!code) return false;
                      if (singleClassCode && code !== singleClassCode) return false;
                      if (scope === "CODING_ONLY" && isRoboticsClassCode(code)) return false;
                      if (!singleClassCode && !scanIncludeMakeup && /-HB$/i.test(code)) return false;
                      return true;
                    })
                : [];
              const pwDuplicateCodeSet = new Set<string>(pwDuplicateClassCodes);

              const nowMs = Date.now();
              const filteredDiscovery = (discoveryResult?.collected || [])
                .map((c: any) => {
                  const classCode = String(c?.name || "").trim().toUpperCase();
                  let mainT = "";
                  let taT = "";
                  const sortedTeachers = [...(c?.teachers || [])].sort(
                    (a: any, b: any) =>
                      (a?.isActive !== false ? 0 : 1) - (b?.isActive !== false ? 0 : 1)
                  );
                  for (const t of sortedTeachers) {
                    const tn = String(
                      t?.teacher?.fullName || t?.teacher?.username || ""
                    ).trim();
                    const rn = [
                      t?.role?.name,
                      t?.role?.shortName,
                      typeof t?.role === "string" ? t.role : "",
                    ]
                      .filter(Boolean)
                      .join(" ");
                    if (!tn) continue;
                    if (isTaRoleNameStrict(rn)) {
                      if (!taT) taT = tn;
                    } else if (!mainT) {
                      mainT = tn;
                    }
                  }
                  return {
                    lmsClassId: String(c?.id || "").trim(),
                    classCode,
                    courseName: String(c?.course?.name || "").trim(),
                    status: String(c?.status || "").trim(),
                    startDate:
                      c?.startDate !== undefined && c?.startDate !== null
                        ? String(c.startDate).trim()
                        : "",
                    endDate:
                      c?.endDate !== undefined && c?.endDate !== null
                        ? String(c.endDate).trim()
                        : "",
                    mainTeacher: mainT,
                    assistantTeacher: taT,
                  };
                })
                .filter((c: any) => {
                  if (!c.classCode || !c.lmsClassId) return false;
                  if (pwDuplicateCodeSet.has(c.classCode)) return false;
                  if (singleClassCode) return c.classCode === singleClassCode;
                  if (!scanIncludeMakeup && /-HB$/i.test(c.classCode)) return false;
                  const statusUp = String(c.status || "").trim().toUpperCase();
                  if (/CANCEL|CLOSE|DROP|PENDING|UPCOMING|OPENING|WAITING|PREPARING/.test(statusUp)) return false;
                  const isRunning = isConfirmedRunningStatus(c.status);
                  const isRecentFinished =
                    statusUp.includes("FINISH") &&
                    isAdminFinishedClassWithinGraceWindow(c.endDate, 14, nowMs);
                  const onTeachingSchedule = teachingScheduleCodeSet.has(c.classCode);
                  const needsDetailCheck = statusUp === "";
                  if (
                    !isRunning &&
                    !isRecentFinished &&
                    !onTeachingSchedule &&
                    !needsDetailCheck
                  ) {
                    return false;
                  }
                  if (scope === "CODING_ONLY" && isRoboticsClassCode(c.classCode)) {
                    return false;
                  }
                  return true;
                });

              // Deduplicate by classCode
              const uniqueMap = new Map<string, any>();
              for (const c of filteredDiscovery) {
                if (!uniqueMap.has(c.classCode)) uniqueMap.set(c.classCode, c);
              }
              const targetList = Array.from(uniqueMap.values());
              progressState.totalClasses = targetList.length;

              // Warm capture live GetClassById / FindStudentSubmissionByClass query text once
              const seedCodingClass =
                targetList.find((c) => !isRoboticsClassCode(c.classCode)) ||
                targetList[0];
              if (
                seedCodingClass &&
                (!captureState.capturedGetClassQuery || !captureState.capturedSubmissionQuery)
              ) {
                try {
                  const seedUrl = buildLmsClassCommentsUrl({
                    lmsBaseUrl: config.lmsUrl,
                    classCode: seedCodingClass.classCode,
                    lmsClassId: seedCodingClass.lmsClassId,
                    tab: 3,
                  });
                  await page.goto(seedUrl, { waitUntil: "domcontentloaded", timeout: 25000 });
                  await page.waitForTimeout(1500);
                  await interceptor.dismissForbiddenToast();
                  await LmsHelpers.openClassDrawer(page, seedCodingClass.classCode).catch(() => {});
                  if (
                    !captureState.capturedSubmissionQuery &&
                    typeof (page as any)?.locator === "function"
                  ) {
                    const tab3 = page
                      .locator(
                        '.MuiDrawer-root #tab-3, [role="dialog"] #tab-3, #tab-3, [role="tab"]:has-text("Submission"), [role="tab"]:has-text("Chấm bài")'
                      )
                      .first();
                    const isAlreadyTab3 =
                      (await tab3.getAttribute("aria-selected").catch(() => "false")) === "true";
                    if (isAlreadyTab3) {
                      const tab0 = page
                        .locator('.MuiDrawer-root #tab-0, [role="dialog"] #tab-0, #tab-0')
                        .first();
                      if ((await tab0.count().catch(() => 0)) > 0) {
                        await tab0.click({ force: true }).catch(() => {});
                        await page.waitForTimeout(500);
                      }
                    }
                  }
                  await LmsHelpers.switchDrawerTab(page, SELECTORS.tabs.grading).catch(() => {});
                  await page.waitForTimeout(1500);
                } catch {
                  // ignore seed capture timeout; fallback GraphQL queries remain ready
                }
              }

              const detailHeaders = await resolveAdminPageAuthHeaders(
                page,
                captureState.capturedHeaders
              );

              const perClass = new Map<
                string,
                {
                  classByIdData: any | null;
                  submissionGqlData: any | null;
                  studentWorks: any[];
                  studentLetters?: any[];
                  error?: string;
                  subError?: string;
                  worksError?: string;
                  worksUsedMinimalSchema?: boolean;
                  worksRosterCoverageWarning?: string;
                }
              >();
              const skippedHistoricalClasses = new Set<string>();

              let stoppedEarly = false;
              for (const item of targetList) {
                ensureQueueNotStopped();
                if (progressState.stopAfterCurrentRequested) {
                  stoppedEarly = true;
                  break;
                }
                progressState.currentClassCode = item.classCode;
                const isRob = isRoboticsClassCode(item.classCode);
                const onTeachingSchedule = teachingScheduleCodeSet.has(item.classCode);

                try {
                  await page
                    .evaluate("window.__name = window.__name || function(f){ return f; }")
                    .catch(() => {});
                  const fetched = await page.evaluate(
                    async ({
                      lmsId,
                      hdrs,
                      getClassQ,
                      getClassMinQ,
                      classFieldQ,
                      classFieldMinQ,
                      subQ,
                      subLegacyQ,
                      subVarsTemplate,
                      worksQ,
                      worksMinQ,
                      lettersQ,
                      includeSubmissions,
                      checkActiveAfterDetail,
                      recentGraceCutoffMs,
                    }: any) => {
                      const headers: Record<string, string> = {
                        "content-type": "application/json",
                      };
                      for (const [k, v] of Object.entries(hdrs || {})) {
                        const kl = k.toLowerCase();
                        if (
                          kl === "authorization" ||
                          kl === "token" ||
                          kl.startsWith("x-") ||
                          kl.startsWith("apollo-")
                        ) {
                          headers[k] = String(v);
                        }
                      }
                      const gql = async (
                        query: string,
                        variables?: any,
                        operationName?: string
                      ) => {
                        const r = await fetch("https://lms-api.mindx.edu.vn/", {
                          method: "POST",
                          headers,
                          body: JSON.stringify({
                            query,
                            variables,
                            ...(operationName ? { operationName } : {}),
                          }),
                        });
                        const parsed =
                          typeof r?.json === "function"
                            ? await r.json().catch(() => null)
                            : null;
                        if (!r || !r.ok) {
                          const gqlMsg =
                            Array.isArray(parsed?.errors) && parsed.errors.length > 0
                              ? String(parsed.errors[0]?.message || "")
                              : "";
                          return {
                            __httpError: true,
                            status: Number(r?.status || 0),
                            errors: [
                              { message: gqlMsg || `LMS GraphQL HTTP ${r?.status ?? "ERR"}` },
                            ],
                            data: null,
                          };
                        }
                        if (!parsed || typeof parsed !== "object") {
                          return {
                            __httpError: true,
                            status: Number(r.status || 0),
                            errors: [
                              { message: `LMS GraphQL phản hồi không hợp lệ (HTTP ${r.status})` },
                            ],
                            data: null,
                          };
                        }
                        return parsed;
                      };

                      const extractCls = (obj: any) =>
                        obj?.data?.classesById ||
                        obj?.data?.class ||
                        obj?.data?.getClassById ||
                        null;
                      const isTransportOrAuthErr = (resObj: any) =>
                        Boolean(resObj?.__httpError) &&
                        (Number(resObj?.status) === 401 ||
                          Number(resObj?.status) === 403 ||
                          Number(resObj?.status) >= 500);
                      const clsQueries: Array<[string, string]> = [
                        [getClassQ, "GetClassById"],
                        ...(getClassMinQ
                          ? [[getClassMinQ, "GetClassByIdMinimal"] as [string, string]]
                          : []),
                        ...(classFieldQ
                          ? [[classFieldQ, "AdminGetClassFieldById"] as [string, string]]
                          : []),
                        ...(classFieldMinQ
                          ? [[classFieldMinQ, "AdminGetClassFieldByIdMinimal"] as [string, string]]
                          : []),
                      ];
                      let clsPayload: any = null;
                      let clsLastErr = "";
                      for (const [qText, opName] of clsQueries) {
                        const rCls = await gql(qText, { id: lmsId }, opName);
                        const candidatePayload = extractCls(rCls);
                        const hasErr = Array.isArray(rCls?.errors) && rCls.errors.length > 0;
                        if (!hasErr && candidatePayload) {
                          clsPayload = candidatePayload;
                          clsLastErr = "";
                          break;
                        }
                        if (isTransportOrAuthErr(rCls)) {
                          clsLastErr = String(
                            rCls?.errors?.[0]?.message || `LMS GraphQL HTTP ${rCls?.status || "ERR"}`
                          );
                          break;
                        }
                        if (hasErr && !clsLastErr) {
                          clsLastErr = String(rCls.errors[0]?.message || "GraphQL error");
                        }
                      }
                      if (!clsPayload || clsLastErr) {
                        return {
                          classByIdData: null,
                          submissionGqlData: null,
                          studentWorks: [],
                          err: clsLastErr || "Không đọc được chi tiết lớp từ LMS GraphQL.",
                          subError: "",
                          worksError: "",
                        };
                      }

                      if (checkActiveAfterDetail) {
                        const stUp = String(clsPayload?.status || "").trim().toUpperCase();
                        const isCancelled = /CANCEL|CLOSE|DROP/.test(stUp);
                        const isRunningSt = stUp === "RUNNING" || stUp === "ACTIVE";
                        if (isCancelled) {
                          return {
                            skippedHistoricalFinished: true,
                            classByIdData: clsPayload,
                            submissionGqlData: null,
                            studentWorks: [],
                            err: "",
                            subError: "",
                            worksError: "",
                          };
                        }
                        if (!isRunningSt) {
                          let endMs: number | null = null;
                          const rawEnd = clsPayload?.endDate;
                          if (typeof rawEnd === "number" && Number.isFinite(rawEnd)) {
                            endMs = rawEnd > 1e12 ? rawEnd : rawEnd * 1000;
                          } else if (typeof rawEnd === "string" && rawEnd.trim() && rawEnd.trim() !== "0000-00-00") {
                            const rawTrim = rawEnd.trim();
                            if (/^\d{10,13}$/.test(rawTrim)) {
                              const num = Number(rawTrim);
                              endMs = num > 1e12 ? num : num * 1000;
                            } else {
                              const parsedMs = Date.parse(rawTrim);
                              if (Number.isFinite(parsedMs)) {
                                endMs = parsedMs;
                              } else {
                                const dmy = rawTrim.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{2,4})/);
                                if (dmy) {
                                  let y = Number(dmy[3]);
                                  if (y < 100) y += 2000;
                                  endMs = Date.UTC(y, Number(dmy[2]) - 1, Number(dmy[1]));
                                }
                              }
                            }
                          }
                          if (
                            (stUp.includes("FINISH") && endMs !== null && endMs < recentGraceCutoffMs) ||
                            (!stUp.includes("FINISH") && stUp !== "")
                          ) {
                            return {
                              skippedHistoricalFinished: true,
                              classByIdData: clsPayload,
                              submissionGqlData: null,
                              studentWorks: [],
                              err: "",
                              subError: "",
                              worksError: "",
                            };
                          }
                        }
                      }

                      let submissionGqlData: any = null;
                      let subError = "";
                      if (includeSubmissions) {
                        const usePayloadVars =
                          String(subQ || "").includes("$payload") ||
                          Boolean(
                            subVarsTemplate &&
                              typeof subVarsTemplate === "object" &&
                              "payload" in subVarsTemplate
                          );
                        const subVariables = usePayloadVars
                          ? {
                              ...(subVarsTemplate || {}),
                              payload: {
                                ...(subVarsTemplate?.payload || {}),
                                classId: lmsId,
                              },
                            }
                          : { classId: lmsId };
                        const extractSub = (obj: any) =>
                          obj?.data?.findStudentSubmissionByClass ||
                          obj?.data?.studentSubmissions ||
                          null;
                        let subRes = await gql(
                          subQ,
                          subVariables,
                          "FindStudentSubmissionByClass"
                        );
                        if (
                          ((Array.isArray(subRes?.errors) && subRes.errors.length > 0) ||
                            !extractSub(subRes)) &&
                          subLegacyQ
                        ) {
                          subRes = await gql(subLegacyQ, { classId: lmsId });
                        }
                        submissionGqlData = extractSub(subRes);
                        if (
                          (Array.isArray(subRes?.errors) && subRes.errors.length > 0) ||
                          !submissionGqlData
                        ) {
                          submissionGqlData = null;
                          subError =
                            (Array.isArray(subRes?.errors) && subRes.errors[0]?.message) ||
                            "Không đọc được dữ liệu BTVN (submissions) từ LMS GraphQL.";
                        }
                      }

                      const slotsArr: any[] = Array.isArray(clsPayload?.slots)
                        ? clsPayload.slots
                        : [];
                      const stUp = String(clsPayload?.status || "").toUpperCase();
                      const parseSlotIdx = (sl: any): number | null => {
                        if (
                          !sl ||
                          sl.index === null ||
                          sl.index === undefined ||
                          sl.index === ""
                        ) {
                          return null;
                        }
                        const n = Number(sl.index);
                        return Number.isInteger(n) && n >= 0 ? n : null;
                      };
                      const slotIndices: number[] = [];
                      for (const s of slotsArr) {
                        const idx = parseSlotIdx(s);
                        if (idx !== null) slotIndices.push(idx);
                      }
                      const hasZeroIdx = slotIndices.includes(0);
                      const maxSlotIdx =
                        slotIndices.length > 0 ? Math.max(...slotIndices) : -1;
                      const minSlotIdx =
                        slotIndices.length > 0 ? Math.min(...slotIndices) : -1;
                      let isOneBasedIdx = false;
                      if (slotIndices.length > 0 && !hasZeroIdx) {
                        if (maxSlotIdx === 14) {
                          isOneBasedIdx = true;
                        } else if (minSlotIdx === 1) {
                          if (maxSlotIdx === slotsArr.length) {
                            isOneBasedIdx = true;
                          } else {
                            let zeroPosMatches = 0;
                            let onePosMatches = 0;
                            for (let i = 0; i < slotsArr.length; i++) {
                              const idx = parseSlotIdx(slotsArr[i]);
                              if (idx === i) zeroPosMatches++;
                              if (idx === i + 1) onePosMatches++;
                            }
                            if (onePosMatches > zeroPosMatches) isOneBasedIdx = true;
                          }
                        }
                      }
                      const maxSlotSn = slotsArr.reduce((mx: number, s: any, sIdx: number) => {
                        const idx = parseSlotIdx(s);
                        const sn =
                          idx !== null
                            ? isOneBasedIdx
                              ? idx
                              : idx + 1
                            : sIdx + 1;
                        return Math.max(mx, sn >= 1 ? sn : sIdx + 1);
                      }, 0);
                      const needsWorks =
                        stUp.includes("FINISH") ||
                        slotsArr.length >= 12 ||
                        maxSlotSn >= 12;

                      let studentWorks: any[] = [];
                      let studentLetters: any[] = [];
                      let worksError = "";
                      let worksUsedMinimalSchema = false;
                      let worksRosterCoverageWarning = "";
                      if (needsWorks) {
                        {
                          const HARD_CAP = 20;
                          const TRUNCATED_ERR =
                            `[Truncated] Phản hồi findAllStudentWorks chạm giới hạn ${HARD_CAP} bản ghi (không thể xác minh đầy đủ).`;
                          const SINGLE_SLOT_CAP_UNVERIFIED_ERR =
                            `[Truncated] Buổi SPCK chạm trần cứng ${HARD_CAP} bản ghi nhưng LMS không cung cấp tổng sĩ số/phân trang độc lập, nên không thể chứng minh đã đọc đủ học viên ngoài danh sách.`;
                          const ROSTER_COVERAGE_WARNING_MSG =
                            "Lớp vượt mốc 20 sản phẩm và LMS chưa trả tổng sĩ số — chưa thể kiểm chứng bài thiếu mã buổi của học viên ngoài danh sách.";
                          const extractServerWorksTotal = (payload: any): number | null => {
                            for (const raw of [
                              payload?.pagination?.total,
                              payload?.total,
                              payload?.totalCount,
                              payload?.count,
                            ]) {
                              if (raw === null || raw === undefined || raw === "") continue;
                              const n = Number(raw);
                              if (Number.isInteger(n) && n >= 0) return n;
                            }
                            return null;
                          };
                          let fullWorksSchemaConfirmed = false;
                          let useMinimalWorksOnly = false;
                          const runWorksOnce = async (scopeVars: Record<string, string>) => {
                            let wRes = await gql(
                              useMinimalWorksOnly && worksMinQ ? worksMinQ : worksQ,
                              scopeVars
                            );
                            const firstBad =
                              (Array.isArray(wRes?.errors) && wRes.errors.length > 0) ||
                              !Array.isArray(wRes?.data?.findAllStudentWorks?.data);
                            if (!firstBad) {
                              if (!useMinimalWorksOnly) fullWorksSchemaConfirmed = true;
                              return {
                                raw: wRes.data.findAllStudentWorks.data as any[],
                                serverTotal: extractServerWorksTotal(wRes.data.findAllStudentWorks),
                                err: "",
                              };
                            }
                            if (!useMinimalWorksOnly && !fullWorksSchemaConfirmed && worksMinQ) {
                              wRes = await gql(worksMinQ, scopeVars);
                              const minBad =
                                (Array.isArray(wRes?.errors) && wRes.errors.length > 0) ||
                                !Array.isArray(wRes?.data?.findAllStudentWorks?.data);
                              if (!minBad) {
                                useMinimalWorksOnly = true;
                                return {
                                  raw: wRes.data.findAllStudentWorks.data as any[],
                                  serverTotal: extractServerWorksTotal(wRes.data.findAllStudentWorks),
                                  err: "",
                                };
                              }
                            }
                            return {
                              raw: null,
                              serverTotal: null,
                              err:
                                (Array.isArray(wRes?.errors) && wRes.errors[0]?.message) ||
                                "Không đọc được danh sách sản phẩm SPCK (findAllStudentWorks) từ LMS GraphQL.",
                            };
                          };

                          const mergeDedupeWorks = (chunks: any[][]) => {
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

                          const stuIdSet = new Set<string>();
                          for (const entry of clsPayload?.students || []) {
                            const sid = String(
                              entry?.student?.id || entry?.studentId || entry?.id || ""
                            ).trim();
                            if (sid) stuIdSet.add(sid);
                          }
                          for (const s of slotsArr) {
                            for (const att of s?.studentAttendance || []) {
                              const sid = String(att?.student?.id || att?.studentId || "").trim();
                              if (sid) stuIdSet.add(sid);
                            }
                          }
                          const allStuIds = Array.from(stuIdSet);

                          const isRawWorkDeleted = (w: any): boolean => {
                            if (!w || typeof w !== "object") return true;
                            return (
                              w.isDeleted === true ||
                              String(w.isDeleted || "").trim().toLowerCase() === "true" ||
                              String(w.status || "").trim().toUpperCase() === "DELETED"
                            );
                          };
                          const findUnlistedStuIds = (rows: any[], activeOnly: boolean): string[] => {
                            if (stuIdSet.size === 0) return [];
                            const missing: string[] = [];
                            const seenMissing = new Set<string>();
                            for (const w of rows || []) {
                              if (activeOnly && isRawWorkDeleted(w)) continue;
                              const sid = String(w?.studentId || "").trim();
                              if (sid && !stuIdSet.has(sid) && !seenMissing.has(sid)) {
                                seenMissing.add(sid);
                                missing.push(sid);
                              }
                            }
                            return missing;
                          };

                          const firstWorks = await runWorksOnce({ classId: lmsId });
                          if (firstWorks.err || !firstWorks.raw) {
                            worksError = firstWorks.err;
                          } else if (firstWorks.raw.length < HARD_CAP) {
                            const unlistedActive =
                              allStuIds.length > 0
                                ? findUnlistedStuIds(firstWorks.raw, true)
                                : [];
                            if (unlistedActive.length > 0) {
                              worksError = `[Incomplete Roster] Danh sách học viên lớp chưa đầy đủ (phát hiện ${unlistedActive.length} học viên có bài SPCK hoạt động ngoài danh sách lớp).`;
                              studentWorks = [];
                            } else {
                              studentWorks = mergeDedupeWorks([firstWorks.raw]);
                            }
                          } else {
                            // A8 + B7b: Inspect every known SPCK session slot first (catches unlisted students hidden
                            // past item #20 in a known slot when numberOfStudents is absent), then ALWAYS fan out
                            // across allStuIds WITHOUT classSessionId so works missing classSessionId are never hidden.
                            let expectedMinStudentCount = 0;
                            for (const rawCount of [
                              clsPayload?.numberOfStudents,
                              clsPayload?.totalStudents,
                              clsPayload?.studentsCount,
                              clsPayload?.studentCount,
                            ]) {
                              if (rawCount === null || rawCount === undefined || rawCount === "") continue;
                              const n = Number(rawCount);
                              if (Number.isInteger(n) && n > expectedMinStudentCount) {
                                expectedMinStudentCount = n;
                              }
                            }
                            const initialUnlisted = findUnlistedStuIds(firstWorks.raw, false);

                            const slotIdToNumber: Record<string, number> = {};
                            for (let i = 0; i < slotsArr.length; i++) {
                              const s = slotsArr[i];
                              const sid = String(s?._id || s?.id || "").trim();
                              if (!sid) continue;
                              const idx = parseSlotIdx(s);
                              const sn = idx !== null ? (isOneBasedIdx ? idx : idx + 1) : i + 1;
                              if (sn >= 1) slotIdToNumber[sid] = sn;
                            }
                            const spckSlotIdSet = new Set<string>();
                            for (const sn of [12, 13, 14]) {
                              const targetIdx = isOneBasedIdx ? sn : sn - 1;
                              let slotObj =
                                slotsArr.find((sl) => parseSlotIdx(sl) === targetIdx) || null;
                              if (!slotObj) {
                                const pos = sn - 1;
                                if (pos >= 0 && pos < slotsArr.length) {
                                  const cand = slotsArr[pos];
                                  const candIdx = parseSlotIdx(cand);
                                  if (candIdx === null || candIdx === targetIdx) slotObj = cand;
                                }
                              }
                              const sid = String(slotObj?._id || slotObj?.id || "").trim();
                              if (sid) {
                                spckSlotIdSet.add(sid);
                                slotIdToNumber[sid] = sn;
                              }
                            }
                            const spckSlotIds = Array.from(spckSlotIdSet);

                            const hasAuthoritativeRosterCount =
                              expectedMinStudentCount > 0 &&
                              allStuIds.length >= expectedMinStudentCount;
                            const collectedChunks: any[][] = [firstWorks.raw];
                            if (allStuIds.length === 0) {
                              worksError = TRUNCATED_ERR;
                            } else if (
                              expectedMinStudentCount > 0 &&
                              allStuIds.length < expectedMinStudentCount
                            ) {
                              worksError = `[Truncated] Danh sách học viên lớp chưa đầy đủ khi vượt trần ${HARD_CAP} bản ghi (chỉ có ${allStuIds.length}/${expectedMinStudentCount} học viên trong danh sách lớp).`;
                            } else if (initialUnlisted.length > 0) {
                              worksError = `[Truncated] Danh sách học viên lớp chưa đầy đủ khi vượt trần ${HARD_CAP} bản ghi (phát hiện ${initialUnlisted.length} học viên ngoài danh sách lớp).`;
                            } else {
                              if (spckSlotIds.length > 0) {
                                const overflowSlots: Array<{
                                  slotId: string;
                                  initialRows: any[];
                                  serverTotal: number | null;
                                }> = [];
                                for (const slotId of spckSlotIds) {
                                  const slotRes = await runWorksOnce({
                                    classId: lmsId,
                                    classSessionId: slotId,
                                  });
                                  if (slotRes.err || !slotRes.raw) {
                                    worksError = slotRes.err;
                                    break;
                                  }
                                  const slotUnlisted = findUnlistedStuIds(slotRes.raw, false);
                                  if (slotUnlisted.length > 0) {
                                    worksError = `[Truncated] Danh sách học viên lớp chưa đầy đủ khi vượt trần ${HARD_CAP} bản ghi (phát hiện ${slotUnlisted.length} học viên ngoài danh sách lớp).`;
                                    break;
                                  }
                                  collectedChunks.push(slotRes.raw);
                                  if (slotRes.raw.length >= HARD_CAP) {
                                    if (
                                      !hasAuthoritativeRosterCount &&
                                      slotRes.serverTotal === null
                                    ) {
                                      worksError = SINGLE_SLOT_CAP_UNVERIFIED_ERR;
                                      break;
                                    }
                                    overflowSlots.push({
                                      slotId,
                                      initialRows: slotRes.raw,
                                      serverTotal: slotRes.serverTotal,
                                    });
                                  }
                                }
                                if (!worksError) {
                                  for (const { slotId, initialRows, serverTotal } of overflowSlots) {
                                    const slotChunks: any[][] = [initialRows];
                                    for (const stuId of allStuIds) {
                                      const stuSlotRes = await runWorksOnce({
                                        classId: lmsId,
                                        classSessionId: slotId,
                                        studentId: stuId,
                                      });
                                      if (stuSlotRes.err || !stuSlotRes.raw) {
                                        worksError = stuSlotRes.err;
                                        break;
                                      }
                                      if (stuSlotRes.raw.length >= HARD_CAP) {
                                        worksError = TRUNCATED_ERR;
                                        break;
                                      }
                                      slotChunks.push(stuSlotRes.raw);
                                      collectedChunks.push(stuSlotRes.raw);
                                    }
                                    if (worksError) break;
                                    if (serverTotal !== null) {
                                      const mergedSlot = mergeDedupeWorks(slotChunks);
                                      if (mergedSlot.length < serverTotal) {
                                        worksError = `[Truncated] Buổi SPCK chỉ đọc được ${mergedSlot.length}/${serverTotal} bản ghi so với tổng phân trang LMS (có thể còn học viên ngoài danh sách).`;
                                        break;
                                      }
                                    }
                                  }
                                }
                              }
                              if (!worksError) {
                                for (const stuId of allStuIds) {
                                  const stuRes = await runWorksOnce({
                                    classId: lmsId,
                                    studentId: stuId,
                                  });
                                  if (stuRes.err || !stuRes.raw) {
                                    worksError = stuRes.err;
                                    break;
                                  }
                                  if (stuRes.raw.length >= HARD_CAP) {
                                    worksError = TRUNCATED_ERR;
                                    break;
                                  }
                                  collectedChunks.push(stuRes.raw);
                                }
                              }
                            }
                            if (worksError) {
                              studentWorks = [];
                            } else {
                              const mergedAll = mergeDedupeWorks(collectedChunks);
                              if (firstWorks.serverTotal !== null) {
                                if (mergedAll.length < firstWorks.serverTotal) {
                                  worksError = `[Truncated] Chỉ đọc được ${mergedAll.length}/${firstWorks.serverTotal} bản ghi SPCK so với tổng phân trang LMS (có thể còn học viên ngoài danh sách).`;
                                  studentWorks = [];
                                } else {
                                  studentWorks = mergedAll;
                                }
                              } else if (hasAuthoritativeRosterCount) {
                                studentWorks = mergedAll;
                              } else {
                                const sessionRawCounts: Record<number, number> = {
                                  12: 0,
                                  13: 0,
                                  14: 0,
                                };
                                for (const w of mergedAll) {
                                  if (!w || typeof w !== "object") continue;
                                  const wSid = String(w.classSessionId || "").trim();
                                  let mappedSn: number | null = null;
                                  if (
                                    wSid &&
                                    Object.prototype.hasOwnProperty.call(slotIdToNumber, wSid)
                                  ) {
                                    const candidate = Number(slotIdToNumber[wSid]);
                                    if (Number.isInteger(candidate) && candidate > 0) {
                                      mappedSn = candidate;
                                    }
                                  }
                                  let explicitSn: number | null = null;
                                  const rawExplicit = w.classSessionNumber;
                                  if (
                                    rawExplicit !== null &&
                                    rawExplicit !== undefined &&
                                    String(rawExplicit).trim() !== ""
                                  ) {
                                    const parsed = Number(rawExplicit);
                                    if (Number.isInteger(parsed) && parsed > 0) explicitSn = parsed;
                                  }
                                  const targets = new Set<number>();
                                  if (
                                    mappedSn !== null &&
                                    explicitSn !== null &&
                                    mappedSn !== explicitSn
                                  ) {
                                    if (mappedSn === 12 || mappedSn === 13 || mappedSn === 14) {
                                      targets.add(mappedSn);
                                    }
                                    if (
                                      explicitSn === 12 ||
                                      explicitSn === 13 ||
                                      explicitSn === 14
                                    ) {
                                      targets.add(explicitSn);
                                    }
                                  } else if (mappedSn !== null) {
                                    if (mappedSn === 12 || mappedSn === 13 || mappedSn === 14) {
                                      targets.add(mappedSn);
                                    }
                                  } else if (explicitSn !== null) {
                                    if (
                                      explicitSn === 12 ||
                                      explicitSn === 13 ||
                                      explicitSn === 14
                                    ) {
                                      targets.add(explicitSn);
                                    }
                                  }
                                  for (const sn of targets) {
                                    sessionRawCounts[sn]++;
                                  }
                                }
                                if (
                                  sessionRawCounts[12] >= HARD_CAP ||
                                  sessionRawCounts[13] >= HARD_CAP ||
                                  sessionRawCounts[14] >= HARD_CAP
                                ) {
                                  worksError = `[Truncated] Buổi SPCK chạm trần cứng ${HARD_CAP} bản ghi (gồm cả bản ghi thiếu classSessionId) nhưng LMS không cung cấp tổng sĩ số/phân trang độc lập, nên không thể chứng minh đã đọc đủ học viên ngoài danh sách.`;
                                  studentWorks = [];
                                } else {
                                  studentWorks = mergedAll;
                                  worksRosterCoverageWarning = ROSTER_COVERAGE_WARNING_MSG;
                                }
                              }
                            }
                          }
                          worksUsedMinimalSchema = useMinimalWorksOnly;
                        }
                        if (lettersQ) {
                          try {
                            const lRes = await gql(
                              lettersQ,
                              { classId: lmsId },
                              "FindStudentLettersByClass"
                            );
                            const rawLetters =
                              lRes?.data?.studentLetters?.data ||
                              lRes?.data?.findStudentLettersPagination?.data ||
                              lRes?.data?.findStudentLettersByClass?.data ||
                              lRes?.data?.findAllStudentLetters?.data;
                            if (Array.isArray(rawLetters)) {
                              studentLetters = rawLetters;
                            }
                          } catch {}
                        }
                      }

                      return {
                        classByIdData: clsPayload,
                        submissionGqlData,
                        studentWorks,
                        studentLetters,
                        worksUsedMinimalSchema,
                        worksRosterCoverageWarning,
                        err: "",
                        subError,
                        worksError,
                      };
                    },
                    {
                      lmsId: item.lmsClassId,
                      hdrs: detailHeaders,
                      getClassQ:
                        captureState.capturedGetClassQuery || FALLBACK_GET_CLASS_BY_ID_QUERY,
                      getClassMinQ: FALLBACK_GET_CLASS_BY_ID_MINIMAL_QUERY,
                      classFieldQ: FALLBACK_CLASS_FIELD_BY_ID_QUERY,
                      classFieldMinQ: FALLBACK_CLASS_FIELD_BY_ID_MINIMAL_QUERY,
                      subQ:
                        captureState.capturedSubmissionQuery || FALLBACK_SUBMISSION_QUERY,
                      subLegacyQ: FALLBACK_SUBMISSION_LEGACY_QUERY,
                      subVarsTemplate: captureState.capturedSubmissionVars,
                      worksQ: FIND_ALL_STUDENT_WORKS_QUERY,
                      worksMinQ: FIND_ALL_STUDENT_WORKS_MINIMAL_QUERY,
                      lettersQ: LMS_FIND_STUDENT_LETTERS_BY_CLASS_QUERY,
                      includeSubmissions: !isRob,
                      checkActiveAfterDetail: !singleClassCode && !onTeachingSchedule,
                      recentGraceCutoffMs: nowMs - 14 * ONE_DAY_MS,
                    }
                  );

                  if (fetched.classByIdData) {
                    assertMatchingLmsClassPayload(
                      fetched.classByIdData,
                      item.classCode,
                      item.lmsClassId
                    );
                  }

                  if (fetched.skippedHistoricalFinished) {
                    skippedHistoricalClasses.add(item.classCode);
                    continue;
                  }

                  if (fetched.err) {
                    throw new Error(fetched.err);
                  }
                  if (fetched.classByIdData) {
                    const clsDetail = fetched.classByIdData;
                    if (!singleClassCode && /PENDING|UPCOMING|OPENING|WAITING|PREPARING/i.test(String(clsDetail?.status || ""))) {
                      skippedHistoricalClasses.add(item.classCode);
                      continue;
                    }
                    if (!singleClassCode && !onTeachingSchedule) {
                      const detailStatus = String(clsDetail?.status || "").trim();
                      const detailStatusUp = detailStatus.toUpperCase();
                      const detailRunning = isConfirmedRunningStatus(detailStatus);
                      const detailRecentFin =
                        detailStatusUp.includes("FINISH") &&
                        isAdminFinishedClassWithinGraceWindow(
                          clsDetail?.endDate,
                          14,
                          nowMs
                        );
                      if (
                        /CANCEL|CLOSE|DROP|PENDING|UPCOMING|OPENING|WAITING|PREPARING/.test(detailStatusUp) ||
                        (!detailRunning && !detailRecentFin && detailStatusUp !== "")
                      ) {
                        skippedHistoricalClasses.add(item.classCode);
                        continue;
                      }
                    }

                    // Enrich item metadata from authoritative GetClassById payload
                    if (clsDetail?.status) item.status = String(clsDetail.status).trim();
                    if (clsDetail?.startDate) item.startDate = String(clsDetail.startDate).trim();
                    if (clsDetail?.endDate) item.endDate = String(clsDetail.endDate).trim();
                    if (clsDetail?.course?.name) item.courseName = String(clsDetail.course.name).trim();
                    for (const t of [...(clsDetail?.teachers || [])].sort(
                      (a: any, b: any) =>
                        (a?.isActive !== false ? 0 : 1) - (b?.isActive !== false ? 0 : 1)
                    )) {
                      const tn = String(
                        t?.teacher?.fullName || t?.teacher?.username || ""
                      ).trim();
                      const rn = [
                        t?.role?.name,
                        t?.role?.shortName,
                        typeof t?.role === "string" ? t.role : "",
                      ]
                        .filter(Boolean)
                        .join(" ");
                      if (!tn) continue;
                      if (isTaRoleNameStrict(rn)) {
                        if (!item.assistantTeacher) item.assistantTeacher = tn;
                      } else if (!item.mainTeacher) {
                        item.mainTeacher = tn;
                      }
                    }
                  } else {
                    throw new Error(`LMS không trả về dữ liệu chi tiết lớp ${item.classCode}.`);
                  }

                  perClass.set(item.classCode, {
                    classByIdData: fetched.classByIdData,
                    submissionGqlData: fetched.submissionGqlData,
                    studentWorks: fetched.studentWorks || [],
                    studentLetters: fetched.studentLetters || [],
                    ...(fetched.subError ? { subError: sanitizeErrorMessage(fetched.subError) } : {}),
                    ...(fetched.worksError ? { worksError: sanitizeErrorMessage(fetched.worksError) } : {}),
                    ...(fetched.worksUsedMinimalSchema ? { worksUsedMinimalSchema: true } : {}),
                    ...(fetched.worksRosterCoverageWarning
                      ? {
                          worksRosterCoverageWarning: redactSecrets(
                            String(fetched.worksRosterCoverageWarning)
                          ),
                        }
                      : {}),
                  });
                } catch (clsErr: any) {
                  if (String(clsErr?.message || "").includes("QUEUE_STOPPED")) {
                    throw clsErr;
                  }
                  perClass.set(item.classCode, {
                    classByIdData: null,
                    submissionGqlData: null,
                    studentWorks: [],
                    error: sanitizeErrorMessage(clsErr),
                  });
                }
              }

              // Item #5 (v3.9.69): Always verify teacher directory during browser-fallback ALL scan
              // so MINDX_LMS_API_READ=false NEVER silently marks COMPLETED/snapshot/prune without verified directory!
              let browserDirResult: LmsTeachersDirectoryResult | undefined;
              if (
                scope === "ALL" &&
                !stoppedEarly &&
                !progressState.stopAfterCurrentRequested &&
                !options?.lmsDirectoryOverride
              ) {
                browserDirResult = await fetchTeachersDirectoryInAdminBrowserSession(
                  page,
                  discoveryHeaders,
                  activeCentreIds,
                  Boolean(adminCfg.adminLmsCentreFilterDisabled)
                );
              }

              return {
                discoveredClasses: targetList.filter(
                  (c) => !skippedHistoricalClasses.has(c.classCode)
                ),
                perClass,
                stoppedEarly,
                discoveryComplete:
                  Boolean(discoveryResult?.complete) && pwDuplicateClassCodes.length === 0,
                discoveryError: discoveryResult?.error || undefined,
                expectedTotal: discoveryResult?.expectedTotal ?? null,
                ...(pwDuplicateClassCodes.length > 0
                  ? { duplicateClassCodes: pwDuplicateClassCodes }
                  : {}),
                resolvedCentreIds: activeCentreIds,
                ...(browserDirResult ? { teacherDirectoryResult: browserDirResult } : {}),
              };
            } finally {
              page.off("request", reqListener);
            }
          });
          };
          if (
            options?.httpOnlyNoPlaywright ||
            (isLmsApiReadEnabled() &&
              authService.withAdminLmsSession === AuthService.prototype.withAdminLmsSession)
          ) {
            let apiBundle: AdminLmsFetchedBundle | null = null;
            try {
              const candidate = await fetchAdminLmsBundleViaNodeApi({
                adminCfg,
                centerCode,
                scope,
                singleClassCode,
                includeMakeup: scanIncludeMakeup,
                httpOnlyNoPlaywright: Boolean(options?.httpOnlyNoPlaywright),
                onHeartbeat: () => renewLockIfNeeded(),
                teachingOverview,
                progressState,
              });
              const hasDupConflict =
                Array.isArray(candidate.duplicateClassCodes) &&
                candidate.duplicateClassCodes.length > 0;
              if (
                !options?.httpOnlyNoPlaywright &&
                !hasDupConflict &&
                !candidate.stoppedEarly &&
                candidate.discoveryComplete === false &&
                candidate.discoveredClasses.length === 0
              ) {
                ensureQueueNotStopped();
                if (
                  candidate.discoveryError &&
                  isLmsAuthFailureError(candidate.discoveryError)
                ) {
                  throw new Error(candidate.discoveryError);
                }
                runWarnings.push(
                  redactSecrets(
                    `Quét LMS Admin qua API thuần chưa thu thập được lớp nào (${
                      candidate.discoveryError || "discoveryComplete=false"
                    }), tự động lùi về Playwright Admin Session.`
                  )
                );
              } else {
                apiBundle = candidate;
              }
            } catch (apiErr: any) {
              if (options?.httpOnlyNoPlaywright) {
                if (isLmsTokenBootstrapRequiredError(apiErr)) {
                  const safeMsg = sanitizeErrorMessage(apiErr);
                  throw new Error(
                    safeMsg.includes("HTTP_ONLY_SESSION_REQUIRED")
                      ? safeMsg
                      : `HTTP_ONLY_SESSION_REQUIRED: ${safeMsg}`
                  );
                }
                throw apiErr;
              }
              if (
                isQueueStoppedError(apiErr) ||
                isLmsAuthFailureError(apiErr) ||
                isLmsTransientAuthError(apiErr)
              ) {
                throw apiErr;
              }
              runWarnings.push(
                redactSecrets(
                  `Quét LMS Admin qua API thuần chưa hoàn tất (${sanitizeErrorMessage(
                    apiErr
                  )}), tự động lùi về Playwright Admin Session.`
                )
              );
            }
            if (options?.httpOnlyNoPlaywright && !apiBundle) {
              throw new Error(
                "HTTP_ONLY_SESSION_REQUIRED: Quét nền HTTP-only không đọc được dữ liệu LMS (đã chặn mở trình duyệt Playwright)."
              );
            }
            lmsBundle = apiBundle ?? (await runPlaywrightAdminBundle());
          } else {
            lmsBundle = await runPlaywrightAdminBundle();
          }
        }

        // B1: Detect duplicate classCode -> >= 2 distinct lmsClassIds across BOTH bundle flag and discoveredClasses (covers overrides too!)
        const bundleDuplicateSet = new Set<string>(
          (lmsBundle.duplicateClassCodes || [])
            .map((s) => String(s || "").trim().toUpperCase())
            .filter(Boolean)
        );
        const overrideIdsByCode = new Map<string, Set<string>>();
        for (const c of lmsBundle.discoveredClasses || []) {
          const code = String(c?.classCode || "").trim().toUpperCase();
          const id = String(c?.lmsClassId || "").trim();
          if (!code || !id) continue;
          let set = overrideIdsByCode.get(code);
          if (!set) {
            set = new Set<string>();
            overrideIdsByCode.set(code, set);
          }
          set.add(id);
        }
        for (const [code, set] of overrideIdsByCode.entries()) {
          if (set.size >= 2) {
            if (singleClassCode && code !== singleClassCode) continue;
            if (scope === "CODING_ONLY" && isRoboticsClassCode(code)) continue;
            if (!singleClassCode && !scanIncludeMakeup && /-HB$/i.test(code)) continue;
            bundleDuplicateSet.add(code);
          }
        }
        const duplicateClassCodes = Array.from(bundleDuplicateSet).sort();
        if (duplicateClassCodes.length > 0) {
          const dupMsg = redactSecrets(
            `[DUPLICATE_CLASS_CODE_ID_CONFLICT] Phát hiện mã lớp trùng ánh xạ tới >= 2 LMS classId: ${duplicateClassCodes.join(", ")}. Đã dừng cập nhật các lớp bị xung đột.`
          );
          if (!runWarnings.some((w) => w.includes("DUPLICATE_CLASS_CODE_ID_CONFLICT"))) {
            runWarnings.push(dupMsg);
          }
          for (const dupCode of duplicateClassCodes) {
            failedClasses.push({
              classCode: dupCode,
              error: `Xung đột mã lớp ${dupCode} có >= 2 LMS classId khác nhau (fail-closed).`,
            });
          }
        }

        if (lmsBundle.discoveryComplete === false || lmsBundle.discoveryError) {
          const discErr = redactSecrets(
            lmsBundle.discoveryError ||
              "Quét danh sách lớp từ LMS chưa đầy đủ (lỗi phân trang). Đã giữ nguyên các lớp cũ."
          );
          if (lmsBundle.discoveredClasses.length === 0) {
            throw new Error(discErr);
          }
          if (!runWarnings.includes(discErr)) {
            runWarnings.push(discErr);
          }
        }

        // 3. Reconcile 100% of in-scope discoveredClasses vs perClass details (B1: NEVER silently drop missing perClass!)
        const dedupedInScopeDiscovered: AdminLmsFetchedBundle["discoveredClasses"] = [];
        const seenInScopeCodes = new Set<string>();
        for (const rawMeta of lmsBundle.discoveredClasses || []) {
          const normCode = String(rawMeta?.classCode || "").trim().toUpperCase();
          if (!normCode) continue;
          if (singleClassCode && normCode !== singleClassCode) continue;
          if (scope === "CODING_ONLY" && isRoboticsClassCode(normCode)) continue;
          if (!singleClassCode && !scanIncludeMakeup && /-HB$/i.test(normCode)) continue;
          if (bundleDuplicateSet.has(normCode)) continue;
          if (seenInScopeCodes.has(normCode)) continue;
          seenInScopeCodes.add(normCode);
          dedupedInScopeDiscovered.push({ ...rawMeta, classCode: normCode });
        }

        const missingPerClassDetails: string[] = [];
        const targetMetaList: AdminLmsFetchedBundle["discoveredClasses"] = [];
        for (const c of dedupedInScopeDiscovered) {
          if (!lmsBundle.perClass.has(c.classCode)) {
            missingPerClassDetails.push(c.classCode);
            failedClasses.push({
              classCode: c.classCode,
              error: `Thiếu dữ liệu chi tiết LMS (perClass) cho lớp ${c.classCode}.`,
            });
          } else {
            targetMetaList.push(c);
          }
        }
        if (missingPerClassDetails.length > 0) {
          runWarnings.push(
            redactSecrets(
              `Thiếu dữ liệu chi tiết LMS cho ${missingPerClassDetails.length} lớp (${missingPerClassDetails.join(", ")}). Không chốt COMPLETED và không dọn danh sách.`
            )
          );
        }

        const inScopeDiscoveredCount =
          dedupedInScopeDiscovered.length + duplicateClassCodes.length;
        progressState.totalClasses = targetMetaList.length;

        const detailTargets = targetMetaList.map((c) => {
          const per = lmsBundle.perClass.get(c.classCode);
          const blockType: AdminBlockType =
            teachingOverview.scheduleByClass.get(c.classCode)?.blockType === "ROBOTICS" ||
            isRoboticsClassCode(c.classCode)
              ? "ROBOTICS"
              : "CODING";
          const schedEntry = teachingOverview.scheduleByClass.get(c.classCode);
          const rawSlotsArr = Array.isArray(per?.classByIdData?.slots)
            ? per!.classByIdData.slots
            : [];
          const slotCount = rawSlotsArr.filter((s: any) => {
            const hasAttOrSummary =
              stripHtmlPlain(s?.summary).length > 0 ||
              (Array.isArray(s?.studentAttendance) &&
                s.studentAttendance.some(
                  (a: any) =>
                    normalizeAttendanceTag(a?.status) !== "UNMARKED" ||
                    stripHtmlPlain(a?.comment).length > 0
                ));
            return (
              hasAttOrSummary ||
              hasLmsSlotTimePassed(s, Date.now(), schedEntry?.timeSlot)
            );
          }).length;
          const schedSess = schedEntry?.sessionNumber || 0;
          const estSession = rawSlotsArr.length > 0 ? slotCount : schedSess;
          return {
            classCode: c.classCode,
            blockType,
            needScores: blockType === "CODING",
            needSpckProject: estSession >= 10,
          };
        });

        const { detailsByClass, warnings: detailWarnings } =
          await fetchTeachingClassDetailsBatch(detailTargets, options?.teachingDeps);
        for (const w of detailWarnings || []) {
          runWarnings.push(redactSecrets(w));
        }
        const hasCheckNhanXetError = teachingOverview.fetchWarnings.some((w) =>
          w.includes("/check_nhanxet.php")
        );
        const bcnbVerif = teachingOverview.bcnbWeekVerification;
        const bcnbUnverified =
          hasCheckNhanXetError || bcnbVerif?.currentWeekVerified === false;
        const bcnbUnverifiedReason = bcnbUnverified
          ? redactSecrets(
              (bcnbVerif?.unverifiedReasons || []).join("; ") ||
                "BCNB chưa xác minh tuần"
            )
          : null;

        // 4. Compute audits & upsert ONLY into admin_center_classes (strict isolation!)
        const unstartedOrPendingExcludedCodes = new Set<string>();
        const persistedClassRecordsThisRun: AdminCenterClassRecord[] = [];
        for (const meta of targetMetaList) {
          ensureQueueNotStopped();
          renewLockIfNeeded();
          if (progressState.stopAfterCurrentRequested) {
            finalRunStatus = "STOPPED";
            break;
          }
          progressState.currentClassCode = meta.classCode;
          const per = lmsBundle.perClass.get(meta.classCode);
          const prevRecord = adminCenterRepo.findClass(meta.classCode);

          let perError = per?.error ? redactSecrets(per.error) : "";
          if (!perError && per?.classByIdData) {
            try {
              assertMatchingLmsClassPayload(
                per.classByIdData,
                meta.classCode,
                meta.lmsClassId
              );
            } catch (mismatchErr: any) {
              perError = sanitizeErrorMessage(mismatchErr);
            }
          } else if (!perError && !per?.classByIdData) {
            perError = `Không đọc được dữ liệu LMS lớp ${meta.classCode}.`;
          }

          if (perError || !per?.classByIdData) {
            const safeErr =
              perError || `Không đọc được dữ liệu LMS lớp ${meta.classCode}.`;
            failedClasses.push({ classCode: meta.classCode, error: safeErr });
            if (prevRecord) {
              // Fencing token check IMMEDIATELY BEFORE writing class row
              await assertLockStillOwned("CLASS_UPSERT", meta.classCode);
              // Preserve last known good metrics on partial/LMS failure; never overwrite with zeros
              adminCenterRepo.upsertClass({
                ...prevRecord,
                lastError: safeErr,
              });
            }
            scannedCount++;
            progressState.scannedClasses = scannedCount;
            continue;
          }

          const tDetail = detailsByClass.get(meta.classCode) || null;
          const auditRecord = computeAdminClassAudits({
            centerCode,
            rawClassMeta: meta,
            classByIdData: per.classByIdData,
            submissionGqlData: per.submissionGqlData || null,
            studentWorks: per.studentWorks || [],
            studentLetters: per.studentLetters || [],
            worksError: per.worksError,
            spckMediaFieldsUnavailable: Boolean(per.worksUsedMinimalSchema),
            spckRosterCoverageWarning: per.worksRosterCoverageWarning,
            teachingScheduleEntry: teachingOverview.scheduleByClass.get(meta.classCode) || null,
            teachingCheckRows: teachingOverview.checkRowsByClass.get(meta.classCode) || [],
            teachingBcnbVerification: bcnbVerif || null,
            teachingDetail: tDetail,
            teachingMakeupRows: teachingOverview.makeupByClass.get(meta.classCode) || [],
            teachingAllMakeupRows:
              teachingOverview.allMakeupByClass?.get(meta.classCode) ||
              teachingOverview.makeupByClass.get(meta.classCode) ||
              [],
          });

          // Option B: Hide/prune unstarted or PENDING classes (0 occurred sessions) from /admin-center.
          // P2-8: NEVER delete eagerly mid-loop (especially during isBackgroundAutoSync or runs that later fail/stop);
          // deletion is deferred to atomic commit (ALL manual scan) or clean post-loop non-background completion.
          if (
            isAdminUnstartedOrPendingClass({
              status: auditRecord.status,
              currentSessionNumber: auditRecord.currentSessionNumber,
              hasSlots:
                Array.isArray(per.classByIdData?.slots) &&
                per.classByIdData.slots.length > 0,
            })
          ) {
            unstartedOrPendingExcludedCodes.add(meta.classCode);
            progressState.totalClasses = Math.max(
              scannedCount,
              progressState.totalClasses - 1
            );
            continue;
          }

          const failedEps = new Set(tDetail?.failedEndpoints || []);
          if (prevRecord && failedEps.size > 0) {
            if (failedEps.has("students")) {
              auditRecord.teachingStudentCount = prevRecord.teachingStudentCount;
              const currWarnings = safeJsonParse<AdminEarlyWarningItem[]>(
                auditRecord.earlyWarningsJson,
                []
              ).filter((w) => w.type !== "ROSTER_MISMATCH");
              const prevRosterWarnings = safeJsonParse<AdminEarlyWarningItem[]>(
                prevRecord.earlyWarningsJson,
                []
              ).filter((w) => w.type === "ROSTER_MISMATCH");
              auditRecord.earlyWarningsJson = JSON.stringify([
                ...currWarnings,
                ...prevRosterWarnings,
              ]);
            }
            if (failedEps.has("project") || failedEps.has("tasks")) {
              auditRecord.spckTasksJson = prevRecord.spckTasksJson;
              auditRecord.spckTasksSyncStatus = prevRecord.spckTasksSyncStatus;
              auditRecord.spckTasksSyncedAt = prevRecord.spckTasksSyncedAt;
            }
            if (failedEps.has("scores") || failedEps.has("exercises")) {
              const prevBtvn = safeJsonParse<Partial<AdminBtvnCodingSummary>>(
                prevRecord.btvnSummaryJson,
                {}
              );
              const currBtvn = safeJsonParse<AdminBtvnCodingSummary>(
                auditRecord.btvnSummaryJson,
                {} as AdminBtvnCodingSummary
              );
              auditRecord.btvnSummaryJson = JSON.stringify({
                ...currBtvn,
                teachingDeclaredBtvnSessions:
                  prevBtvn.teachingDeclaredBtvnSessions ||
                  currBtvn.teachingDeclaredBtvnSessions,
                teachingScoredCellsCount:
                  prevBtvn.teachingScoredCellsCount ??
                  currBtvn.teachingScoredCellsCount,
                isOutOfSyncWithTeaching:
                  prevBtvn.isOutOfSyncWithTeaching ?? currBtvn.isOutOfSyncWithTeaching,
                ...(prevBtvn.syncSeverity !== undefined
                  ? { syncSeverity: prevBtvn.syncSeverity }
                  : {}),
                ...(prevBtvn.expectedCells !== undefined
                  ? { expectedCells: prevBtvn.expectedCells }
                  : {}),
                ...(prevBtvn.comparedCells !== undefined
                  ? { comparedCells: prevBtvn.comparedCells }
                  : {}),
                ...(prevBtvn.matchedCells !== undefined
                  ? { matchedCells: prevBtvn.matchedCells }
                  : {}),
                ...(prevBtvn.missingCells !== undefined
                  ? { missingCells: prevBtvn.missingCells }
                  : {}),
                ...(prevBtvn.mismatchedCells !== undefined
                  ? { mismatchedCells: prevBtvn.mismatchedCells }
                  : {}),
                ...(prevBtvn.unmatchedStudents !== undefined
                  ? { unmatchedStudents: prevBtvn.unmatchedStudents }
                  : {}),
                ...(prevBtvn.mismatchedSessions !== undefined
                  ? { mismatchedSessions: prevBtvn.mismatchedSessions }
                  : {}),
                ...(prevBtvn.missingSessions !== undefined
                  ? { missingSessions: prevBtvn.missingSessions }
                  : {}),
                ...(prevBtvn.hasInsufficientData !== undefined
                  ? { hasInsufficientData: prevBtvn.hasInsufficientData }
                  : {}),
                ...(prevBtvn.syncDetailNote !== undefined
                  ? { syncDetailNote: prevBtvn.syncDetailNote }
                  : {}),
              });
              auditRecord.btvnSyncStatus = prevRecord.btvnSyncStatus;
              auditRecord.btvnSyncedAt = prevRecord.btvnSyncedAt;
            }
          }

          // B2: When BCNB week verification fails or /check_nhanxet.php fails, preserve prior verified
          // zaloStatus/lmsCheckStatus/bcnbVerifiedAt for reference while setting bcnbWeekVerified=false,
          // channel states UNVERIFIED, and late flags false so no false reminders are generated!
          if (prevRecord && bcnbUnverified) {
            const prevWeekly = safeJsonParse<Partial<AdminWeeklyOpsSummary>>(
              prevRecord.weeklyOpsJson,
              {}
            );
            const currWeekly = safeJsonParse<
              AdminWeeklyOpsSummary & { _teacherMeta?: PersistedWeeklyTeacherMeta }
            >(auditRecord.weeklyOpsJson, {} as AdminWeeklyOpsSummary);
            const sameEvalSession =
              !prevWeekly.evaluatedSessionNumber ||
              prevWeekly.evaluatedSessionNumber === currWeekly.evaluatedSessionNumber;
            if (sameEvalSession) {
              auditRecord.weeklyOpsJson = JSON.stringify({
                ...currWeekly,
                zaloStatus: prevWeekly.zaloStatus ?? currWeekly.zaloStatus,
                zaloDeadline: prevWeekly.zaloDeadline ?? currWeekly.zaloDeadline,
                zaloChannelState: "UNVERIFIED",
                isZaloLateOrMissing: false,
                lmsCheckStatus: prevWeekly.lmsCheckStatus ?? currWeekly.lmsCheckStatus,
                lmsDeadline: prevWeekly.lmsDeadline ?? currWeekly.lmsDeadline,
                lmsChannelState: "UNVERIFIED",
                isLmsLateOrMissing: false,
                checkIssueNote: prevWeekly.checkIssueNote ?? currWeekly.checkIssueNote,
                checkTeacherNote:
                  prevWeekly.checkTeacherNote ?? currWeekly.checkTeacherNote,
                bcnbWeekVerified: false,
                bcnbVerifiedAt: prevWeekly.bcnbVerifiedAt ?? null,
                bcnbUnverifiedReason,
              });
            }
          }

          const lmsSideErrors: string[] = [];
          if (per?.subError) {
            lmsSideErrors.push(redactSecrets(per.subError));
            if (prevRecord) {
              auditRecord.btvnSummaryJson = prevRecord.btvnSummaryJson;
              auditRecord.btvnSyncStatus = prevRecord.btvnSyncStatus;
              auditRecord.btvnSyncedAt = prevRecord.btvnSyncedAt;
              auditRecord.lmsReportCardSnapshotJson = prevRecord.lmsReportCardSnapshotJson;
              const currWarnings = safeJsonParse<AdminEarlyWarningItem[]>(
                auditRecord.earlyWarningsJson,
                []
              ).filter((w) => w.type !== "CONSECUTIVE_MISSING_BTVN");
              const prevBtvnWarnings = safeJsonParse<AdminEarlyWarningItem[]>(
                prevRecord.earlyWarningsJson,
                []
              ).filter((w) => w.type === "CONSECUTIVE_MISSING_BTVN");
              auditRecord.earlyWarningsJson = JSON.stringify([
                ...currWarnings,
                ...prevBtvnWarnings,
              ]);
            }
          }
          if (per?.worksError) {
            lmsSideErrors.push(redactSecrets(per.worksError));
            if (prevRecord) {
              const prevSpckAudit = safeJsonParse<Partial<AdminSpckAuditSummary>>(
                prevRecord.spckAuditJson,
                {}
              );
              if (
                prevSpckAudit &&
                prevSpckAudit.applicable === true &&
                prevSpckAudit.dataUnavailable !== true
              ) {
                auditRecord.spckAuditJson = prevRecord.spckAuditJson;
              }
            }
          }

          const combinedClassErrors = [
            ...lmsSideErrors,
            ...(tDetail?.hasFetchError ? tDetail.fetchErrors || [] : []),
          ];
          if (combinedClassErrors.length > 0) {
            hasPartialClassData = true;
            const safeClassErr = redactSecrets(combinedClassErrors.join(" | "));
            auditRecord.lastError = safeClassErr;
            failedClasses.push({ classCode: meta.classCode, error: safeClassErr });
          } else {
            scannedOkCount++;
          }

          // Fencing token check IMMEDIATELY BEFORE writing class row
          await assertLockStillOwned("CLASS_UPSERT", meta.classCode);
          const savedRec = adminCenterRepo.upsertClass(auditRecord);
          persistedClassRecordsThisRun.push(savedRec);
          scannedCount++;
          progressState.scannedClasses = scannedCount;
        }

        // 5. Teacher Directory Sync during ALL scan (NEVER overwrites directory on directoryComplete=false!)
        const runSummaryObj: Record<string, unknown> = {
          scanIncludeMakeup,
          isBackgroundAutoSync: Boolean(options?.isBackgroundAutoSync),
          bcnbCurrentWeekVerified: bcnbVerif ? Boolean(bcnbVerif.currentWeekVerified) : !bcnbUnverified,
          bcnbPrevWeekVerified: bcnbVerif ? Boolean(bcnbVerif.prevWeekVerified) : false,
        };
        let teacherDirectoryCompleteForRun = false;
        let teacherDirectoryFailedForRun = false;

        if (
          scope === "ALL" &&
          !lmsBundle.stoppedEarly &&
          !progressState.stopAfterCurrentRequested
        ) {
          let dirRes: LmsTeachersDirectoryResult | null = null;
          if (options?.lmsDirectoryOverride) {
            dirRes = options.lmsDirectoryOverride;
          } else if (lmsBundle.teacherDirectoryResult) {
            dirRes = lmsBundle.teacherDirectoryResult;
          } else if (!options?.lmsBundleOverride) {
            if (options?.httpOnlyNoPlaywright || isLmsApiReadEnabled()) {
              try {
                const dirCentres =
                  Array.isArray(lmsBundle.resolvedCentreIds) &&
                  lmsBundle.resolvedCentreIds.length > 0
                    ? lmsBundle.resolvedCentreIds
                    : await resolveAdminNodeCentreIds(adminCfg, {
                        noPlaywrightBootstrap: Boolean(options?.httpOnlyNoPlaywright),
                      });
                if (dirCentres.length > 0) {
                  dirRes = await lmsHttpClient.fetchTeachersDirectory("ADMIN", dirCentres, {
                    noPlaywrightBootstrap: Boolean(options?.httpOnlyNoPlaywright),
                  });
                } else {
                  dirRes = {
                    teachers: [],
                    directoryComplete: false,
                    pagesFetched: 0,
                    error:
                      "Không xác định được mã cơ sở LMS (centreIds) để đồng bộ danh bạ giáo viên.",
                  };
                }
              } catch (dirErr: any) {
                if (isQueueStoppedError(dirErr)) throw dirErr;
                const rawDirErr = sanitizeErrorMessage(dirErr);
                const formattedDirErr =
                  options?.httpOnlyNoPlaywright && isLmsTokenBootstrapRequiredError(dirErr)
                    ? rawDirErr.includes("HTTP_ONLY_SESSION_REQUIRED")
                      ? rawDirErr
                      : `HTTP_ONLY_SESSION_REQUIRED: ${rawDirErr}`
                    : rawDirErr;
                dirRes = {
                  teachers: [],
                  directoryComplete: false,
                  pagesFetched: 0,
                  error: formattedDirErr,
                };
              }
            } else {
              // Item #5 fail-closed: browser-fallback ALL scan MUST verify teacher directory;
              // never reuse cached directory to silently mark COMPLETED, create snapshot, or prune!
              dirRes = {
                teachers: [],
                directoryComplete: false,
                pagesFetched: 0,
                error:
                  "Chưa xác minh được danh bạ giáo viên LMS trong chế độ quét trình duyệt — dừng fail-closed (không chốt COMPLETED, không lập mốc và không dọn lớp cũ).",
              };
            }
          }

          if (dirRes) {
            const dirSyncedAt = new Date().toISOString();
            const validTeachers = Array.isArray(dirRes.teachers)
              ? dirRes.teachers.filter((t) => String(t?.id || "").trim().length > 0)
              : [];
            if (dirRes.directoryComplete === true && validTeachers.length > 0) {
              renewLockIfNeeded();
              await assertLockStillOwned("TEACHER_DIRECTORY");
              const replaceRes = adminCenterRepo.replaceTeacherDirectory(
                centerCode,
                runId,
                validTeachers,
                { directoryComplete: true, syncedAt: dirSyncedAt }
              );
              teacherDirectoryCompleteForRun = replaceRes.replacedCount > 0;
              runSummaryObj.teacherDirectoryComplete = teacherDirectoryCompleteForRun;
              runSummaryObj.teacherDirectoryRunId = runId;
              runSummaryObj.teacherDirectorySyncedAt = dirSyncedAt;
              runSummaryObj.teacherDirectoryCount = replaceRes.replacedCount;
              runSummaryObj.invalidatedTeacherLinksCount = replaceRes.invalidatedLinksCount;
              if (!teacherDirectoryCompleteForRun) {
                teacherDirectoryFailedForRun = true;
                const zeroReplacedMsg =
                  "Danh bạ giáo viên LMS không lưu được bản ghi hợp lệ nào — giữ nguyên mốc trước đó.";
                runSummaryObj.teacherDirectoryError = zeroReplacedMsg;
                if (!runWarnings.includes(zeroReplacedMsg)) {
                  runWarnings.push(zeroReplacedMsg);
                }
              }
            } else {
              // P2-9 / BUG #6 fail closed: empty or incomplete directory MUST NOT wipe cached teacher rows;
              // mark directoryComplete=false, record warning, block COMPLETED / new snapshot / pruning!
              teacherDirectoryCompleteForRun = false;
              teacherDirectoryFailedForRun = true;
              runSummaryObj.teacherDirectoryComplete = false;
              const rawDirErrMsg = redactSecrets(
                dirRes.error ||
                  (dirRes.directoryComplete === true && validTeachers.length === 0
                    ? "Danh bạ giáo viên LMS trả về 0 giáo viên hợp lệ — giữ nguyên danh bạ cũ để tránh xóa nhầm email."
                    : "Danh bạ giáo viên LMS chưa đầy đủ.")
              );
              const dirErrMsg =
                options?.httpOnlyNoPlaywright &&
                isLmsTokenBootstrapRequiredError(rawDirErrMsg) &&
                !rawDirErrMsg.includes("HTTP_ONLY_SESSION_REQUIRED")
                  ? `HTTP_ONLY_SESSION_REQUIRED: ${rawDirErrMsg}`
                  : rawDirErrMsg;
              runSummaryObj.teacherDirectoryError = dirErrMsg;
              if (!runWarnings.includes(dirErrMsg)) {
                runWarnings.push(dirErrMsg);
              }
            }
          } else {
            const existingDir = adminCenterRepo.listTeacherDirectory(centerCode);
            teacherDirectoryCompleteForRun = existingDir.length > 0;
            runSummaryObj.teacherDirectoryComplete = teacherDirectoryCompleteForRun;
          }
        } else {
          const existingDir = adminCenterRepo.listTeacherDirectory(centerCode);
          teacherDirectoryCompleteForRun = existingDir.length > 0;
        }

        // 6. B1 strict separation of 3 permissions:
        //    (a) marking COMPLETED (requires 100% reconciliation & non-empty discovery)
        //    (b) creating immutable snapshot (clean ALL scans incl. isBackgroundAutoSync)
        //    (c) pruning via atomic pruneCenterClassesKeepList inside saveScanSnapshotWithRunCompletion
        //        (clean manual ALL scan ONLY — NEVER background or limited scopes!)
        const hasZeroActiveDiscovery =
          inScopeDiscoveredCount === 0 || (scope === "ALL" && scannedOkCount === 0);
        if (
          hasZeroActiveDiscovery &&
          failedClasses.length === 0 &&
          !lmsBundle.stoppedEarly &&
          !progressState.stopAfterCurrentRequested
        ) {
          const zeroMsg =
            "Không phát hiện lớp đang hoạt động hợp lệ nào từ LMS (0 lớp). Không chốt COMPLETED, không lập mốc và không dọn danh sách lớp cũ.";
          if (!runWarnings.includes(zeroMsg)) {
            runWarnings.push(zeroMsg);
          }
        }

        const allDiscoveredReconciled =
          !hasZeroActiveDiscovery &&
          duplicateClassCodes.length === 0 &&
          missingPerClassDetails.length === 0 &&
          scannedOkCount + unstartedOrPendingExcludedCodes.size === inScopeDiscoveredCount;

        if (lmsBundle.stoppedEarly || progressState.stopAfterCurrentRequested) {
          finalRunStatus = "STOPPED";
        } else if (
          failedClasses.length > 0 ||
          runWarnings.length > 0 ||
          teacherDirectoryFailedForRun ||
          !allDiscoveredReconciled ||
          lmsBundle.discoveryComplete === false ||
          Boolean(lmsBundle.discoveryError)
        ) {
          finalRunStatus =
            scannedOkCount > 0 || hasPartialClassData ? "PARTIAL" : "FAILED";
        }

        const canMarkCompleted =
          finalRunStatus === "COMPLETED" &&
          allDiscoveredReconciled &&
          !teacherDirectoryFailedForRun &&
          lmsBundle.discoveryComplete !== false &&
          !lmsBundle.discoveryError &&
          duplicateClassCodes.length === 0 &&
          failedClasses.length === 0 &&
          runWarnings.length === 0 &&
          !lmsBundle.stoppedEarly &&
          !progressState.stopAfterCurrentRequested;

        const canCreateSnapshot =
          scope === "ALL" && canMarkCompleted && scannedOkCount > 0;

        const canPruneClasses =
          scope === "ALL" &&
          !options?.isBackgroundAutoSync &&
          scanIncludeMakeup &&
          canMarkCompleted &&
          scannedOkCount > 0;

        const pruneKeepList = canPruneClasses
          ? targetMetaList
              .filter((c) => !unstartedOrPendingExcludedCodes.has(c.classCode))
              .map((c) => c.classCode)
          : undefined;

        const finishedAtIso = new Date().toISOString();

        if (canCreateSnapshot) {
          const snapshotClassesDtos = persistedClassRecordsThisRun.map((rec) =>
            mapAdminClassRecordToDto(rec, "https://teachingmindx.top")
          );
          const directoryForSnap = adminCenterRepo.listTeacherDirectory(centerCode);
          const linksForSnap = adminCenterRepo.listTeacherIdentityLinks(centerCode);
          const hasScheduleWarning = teachingOverview.fetchWarnings.some((w) =>
            w.includes("/index.php")
          );
          const sourceCompleteness: AdminSnapshotSourceCompleteness = {
            lmsClassesComplete: lmsBundle.discoveryComplete !== false,
            lmsDetailsComplete:
              failedClasses.length === 0 && missingPerClassDetails.length === 0,
            teachingScheduleVerified: !hasScheduleWarning,
            bcnbCurrentWeekVerified: bcnbVerif
              ? Boolean(bcnbVerif.currentWeekVerified)
              : !bcnbUnverified,
            bcnbPrevWeekVerified: bcnbVerif ? Boolean(bcnbVerif.prevWeekVerified) : false,
            teacherDirectoryComplete: teacherDirectoryCompleteForRun,
            ...(bcnbVerif?.unverifiedReasons && bcnbVerif.unverifiedReasons.length > 0
              ? { unverifiedReasons: bcnbVerif.unverifiedReasons }
              : {}),
            ...(duplicateClassCodes.length > 0
              ? { duplicateClassCodesDetected: duplicateClassCodes }
              : {}),
          };

          const builtSnapshot = buildImmutableSnapshotPayload({
            runId,
            centerCode,
            scanScope: scope,
            scanIncludeMakeup,
            ruleVersion: ADMIN_REPORT_RULE_VERSION,
            finishedAt: finishedAtIso,
            bcnbVerifiedAt: bcnbVerif?.verifiedAt ?? null,
            sourceCompleteness,
            classes: snapshotClassesDtos,
            directory: directoryForSnap,
            directoryComplete: teacherDirectoryCompleteForRun,
            identityLinks: linksForSnap,
          });

          runSummaryObj.snapshotId = builtSnapshot.snapshotId;
          runSummaryObj.ruleVersion = builtSnapshot.ruleVersion;

          // Fencing token check IMMEDIATELY BEFORE atomic snapshot + run completion commit!
          await assertLockStillOwned("SNAPSHOT_COMMIT");

          // P2-8 Atomic transaction: finalize admin_center_scan_runs (COMPLETED) + insert immutable snapshot
          // + prune out-of-scope / PENDING center classes together so any snapshot failure rolls back 0 deletes!
          // Omit `createdAt` so SQLite generates datetime('now', 'localtime') matching admin_center_classes.updatedAt!
          adminCenterRepo.saveScanSnapshotWithRunCompletion({
            snapshotId: builtSnapshot.snapshotId,
            runId,
            centerCode,
            scanScope: scope,
            scanIncludeMakeup,
            ruleVersion: builtSnapshot.ruleVersion,
            totalClasses: progressState.totalClasses,
            scannedClasses: scannedCount,
            failedClassesJson: JSON.stringify(failedClasses),
            summaryJson: JSON.stringify(runSummaryObj),
            finishedAt: finishedAtIso,
            sourceCompletenessJson: JSON.stringify(builtSnapshot.sourceCompleteness),
            kpisJson: JSON.stringify(builtSnapshot.kpis),
            itemsJson: JSON.stringify(builtSnapshot.items),
            classesJson: JSON.stringify(builtSnapshot.classes),
            bcnbVerifiedAt: builtSnapshot.bcnbVerifiedAt,
            ...(pruneKeepList && pruneKeepList.length > 0
              ? { pruneCenterClassesKeepList: pruneKeepList }
              : {}),
          });
        } else {
          // For clean manual non-ALL scans (e.g. SINGLE_CLASS of a PENDING class), delete excluded PENDING rows
          // ONLY after loop completion without stop/error (NEVER during isBackgroundAutoSync!).
          if (
            !options?.isBackgroundAutoSync &&
            canMarkCompleted &&
            unstartedOrPendingExcludedCodes.size > 0
          ) {
            await assertLockStillOwned("SNAPSHOT_COMMIT");
            const delStmt = getDb().prepare(
              `DELETE FROM admin_center_classes WHERE centerCode = ? AND classCode = ?`
            );
            for (const pendingCode of unstartedOrPendingExcludedCodes) {
              try {
                delStmt.run(centerCode, pendingCode);
              } catch {}
            }
          }
          await assertLockStillOwned("RUN_UPDATE");
          adminCenterRepo.updateScanRun(runId, {
            status: finalRunStatus,
            totalClasses: progressState.totalClasses,
            scannedClasses: scannedCount,
            failedClassesJson: JSON.stringify(failedClasses),
            summaryJson: JSON.stringify(runSummaryObj),
            finishedAt: finishedAtIso,
          });
        }

        jobLogRepo.add({
          jobId: runId,
          jobType: "CUSTOM",
          classId: singleClassCode || centerCode,
          level: finalRunStatus === "COMPLETED" ? "SUCCESS" : "WARN",
          message: redactSecrets(
            `Admin Center (${centerCode}, ${scope}): đã quét ${scannedCount}/${progressState.totalClasses} lớp (${finalRunStatus}, lỗi=${failedClasses.length}).`
          ),
        });

        releaseLockOnce();
        const overview = buildAdminOverviewResponse({
          includeMakeup,
          centerCode,
          makeupRecords: teachingOverview.makeupRows,
        });

        return {
          success: finalRunStatus === "COMPLETED",
          runId,
          status: finalRunStatus,
          scannedCount,
          failedClasses,
          ...(runWarnings.length > 0 ? { warnings: runWarnings } : {}),
          ...(finalRunStatus !== "COMPLETED"
            ? {
                error: redactSecrets(
                  failedClasses[0]?.error ||
                    runWarnings[0] ||
                    `Quá trình quét kết thúc với trạng thái ${finalRunStatus}.`
                ),
              }
            : {}),
          overview,
        };
      } catch (err: any) {
        const errMsg = sanitizeErrorMessage(err);
        const isStopped = /QUEUE_STOPPED|TASK_CANCELLED/i.test(errMsg);
        const isLockLost = Boolean(lockLostError) || /SCAN_LOCK_LOST/i.test(errMsg);
        finalRunStatus = isStopped ? "STOPPED" : "FAILED";
        progressState.lastError = errMsg;

        // On SCAN_LOCK_LOST (stale owner after lease takeover), perform ZERO further DB writes!
        if (!isLockLost) {
          adminCenterRepo.updateScanRun(runId, {
            status: finalRunStatus,
            totalClasses: progressState.totalClasses,
            scannedClasses: scannedCount,
            failedClassesJson: JSON.stringify(failedClasses),
            finishedAt: new Date().toISOString(),
          });

          jobLogRepo.add({
            jobId: runId,
            jobType: "CUSTOM",
            classId: singleClassCode || centerCode,
            level: "ERROR",
            message: redactSecrets(`Admin Center (${centerCode}, ${scope}) lỗi: ${errMsg}`),
          });
        }

        releaseLockOnce();
        const overview = buildAdminOverviewResponse({
          includeMakeup,
          centerCode,
        });

        return {
          success: false,
          runId,
          status: finalRunStatus,
          scannedCount,
          failedClasses,
          ...(runWarnings.length > 0 ? { warnings: runWarnings } : {}),
          overview,
          error: errMsg,
        };
      } finally {
        progressState.isRunning = false;
        progressState.currentClassCode = null;
        progressState.finishedAt = new Date().toISOString();
      }
      },
    });
  } catch (enqueueErr: any) {
    const errMsg = sanitizeErrorMessage(enqueueErr);
    const isStopped = /QUEUE_STOPPED|TASK_CANCELLED/i.test(errMsg);
    const isLockLost = Boolean(lockLostError) || /SCAN_LOCK_LOST/i.test(errMsg);
    progressState.lastError = errMsg;
    if (scanRunCreated && !isLockLost) {
      try {
        adminCenterRepo.updateScanRun(runId, {
          status: isStopped ? "STOPPED" : "FAILED",
          totalClasses: progressState.totalClasses,
          scannedClasses: progressState.scannedClasses,
          failedClassesJson: JSON.stringify([]),
          finishedAt: new Date().toISOString(),
        });
      } catch {
        // Ignore follow-up DB update errors so finally always releases progressState.isRunning
      }
    }
    throw new Error(errMsg);
  } finally {
    releaseLockOnce();
    progressState.isRunning = false;
    progressState.currentClassCode = null;
    progressState.finishedAt = progressState.finishedAt || new Date().toISOString();
  }
}
