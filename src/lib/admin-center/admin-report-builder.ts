import crypto from "node:crypto";
import type {
  AdminCenterScanSnapshotRecord,
  AdminTeacherDirectoryRecord,
  AdminTeacherIdentityLinkRecord,
} from "../db/sqlite";
import { normalizeVietnameseNamePreserveTones } from "../utils/vietnamese-match";
import {
  ADMIN_REPORT_RULE_VERSION,
  buildTeacherStableKey,
  isTaRoleNameStrict,
  isTeacherPlaceholderName,
  resolveTeacherIdentity3Tier,
  type TeacherIdentity3TierResult,
} from "./admin-teacher-identity";
import type {
  AdminBtvnSyncSeverity,
  AdminClassRowDto,
  AdminDeltaInstructorItem,
  AdminDeltaReassignedTeacherEntry,
  AdminDeltaReportDto,
  AdminDeltaUnverifiedSourceChange,
  AdminImmutableSnapshotDto,
  AdminOverviewKpis,
  AdminReportIssueChannel,
  AdminSnapshotClassEntry,
  AdminSnapshotIssueItem,
  AdminSnapshotSourceCompleteness,
  AdminTeacherIdentityStatus,
  AdminTeacherPresenceState,
  AdminTeacherResponsibleRole,
  AdminTeachingChannelState,
} from "./admin-types";

export { ADMIN_REPORT_RULE_VERSION };

export type AdminIssueSeverity = "HIGH" | "MEDIUM";

export interface AdminBuiltSnapshotIssueItem extends AdminSnapshotIssueItem {
  severity: AdminIssueSeverity;
  verified: boolean;
}

export interface AdminBuiltSnapshotDto extends AdminImmutableSnapshotDto {
  items: AdminBuiltSnapshotIssueItem[];
}

export interface BuildImmutableSnapshotParams {
  snapshotId?: string;
  runId: string;
  centerCode: string;
  scanScope: string;
  scanIncludeMakeup: boolean;
  ruleVersion?: string;
  finishedAt?: string | null;
  createdAt?: string;
  bcnbVerifiedAt?: string | null;
  sourceCompleteness: AdminSnapshotSourceCompleteness;
  classes: AdminClassRowDto[];
  directory?: AdminTeacherDirectoryRecord[];
  directoryComplete?: boolean;
  identityLinks?: AdminTeacherIdentityLinkRecord[];
}

export interface AdminDeltaKpis {
  totalClasses: number;
  runningClasses: number;
  codingClasses: number;
  roboticsClasses: number;
  weeklyOpsIssuesCount: number;
  codingBtvnIssuesCount: number;
  codingUngradedSubmissionsTotal: number;
  spckAuditIssuesCount: number;
  gt9ClassesTotal: number;
  gt9MissingTasksCount: number;
  earlyWarningsTotal: number;
  rosterMismatchClassesCount: number;
  makeupDebtClassesCount: number;
  zaloOverdueIssuesCount: number;
  lmsOverdueIssuesCount: number;
  unverifiedBcnbClassesCount: number;
  btvnEarlyMonitorClassesCount: number;
  btvnInsufficientDataClassesCount: number;
  conflictReviewTeachersCount: number;
  needsConfirmTeachersCount: number;
}

export interface AdminDeltaReportWithKpis extends AdminDeltaReportDto {
  kpisDelta: AdminDeltaKpis;
  sessionRolloverClasses: string[];
  sessionRolloverExcludedCount: number;
}

export interface AdminSnapshotCsvResult {
  filename: string;
  contentUtf8Bom: string;
  rowCount: number;
}

const WEEKLY_OPS_CHANNELS = new Set<AdminReportIssueChannel>([
  "ATTENDANCE",
  "SUMMARY",
  "LMS_COMMENT",
  "NX_ZALO_TEACHING",
  "NX_LMS",
  "CHECKPOINT",
]);

/**
 * Weekly-ops channels whose snapshot emission tracks ONLY `evaluatedSessionNumber`.
 * When `evaluatedSessionNumber` advances (e.g. S5 -> S6), prior-session items drop out of the
 * weekly window without proving S5 was fixed; `CHECKPOINT` is excluded because it persists across
 * sessions until scores are actually entered.
 */
const WEEKLY_WINDOW_ROLLOVER_CHANNELS = new Set<AdminReportIssueChannel>([
  "ATTENDANCE",
  "SUMMARY",
  "LMS_COMMENT",
  "NX_ZALO_TEACHING",
  "NX_LMS",
]);

const OWASP_FORMULA_START_RAW_REGEX = /^[=+\-@\t\r\uFF1D\uFF0B\uFF0D\uFF20]/;
const OWASP_FORMULA_START_TRIMMED_REGEX = /^[=+\-@\uFF1D\uFF0B\uFF0D\uFF20]/;
const OWASP_LEADING_STRIP_REGEX =
  /^[\s\u0000-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]+/;

const STRICT_DEADLINE_PATTERNS: RegExp[] = [
  // HH:MM(:SS)? DD/MM(/YYYY)? or DD-MM(-YYYY)?
  /^(?:[01]?\d|2[0-3]):[0-5]\d(?::[0-5]\d)?(?:\s*[-,]\s*|\s+)(?:0?[1-9]|[12]\d|3[01])[/-](?:0?[1-9]|1[0-2])(?:[/-]\d{4})?$/,
  // DD/MM(/YYYY)? or DD-MM(-YYYY)? HH:MM(:SS)?
  /^(?:0?[1-9]|[12]\d|3[01])[/-](?:0?[1-9]|1[0-2])(?:[/-]\d{4})?(?:\s*[-,]\s*|\s+)(?:[01]?\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/,
  // YYYY-MM-DD (optional HH:MM(:SS)? / ISO-8601 timezone)
  /^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])(?:[T ](?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)?)?$/,
  // DD/MM/YYYY or DD-MM-YYYY or DD/MM
  /^(?:0?[1-9]|[12]\d|3[01])[/-](?:0?[1-9]|1[0-2])(?:[/-]\d{4})?$/,
];

function isRunningClassStatus(rawStatus: unknown): boolean {
  const norm = String(rawStatus ?? "")
    .trim()
    .toUpperCase();
  return norm === "RUNNING" || norm === "ACTIVE";
}

function getSnapshotClassKey(entry: {
  lmsClassId?: string | null;
  classCode: string;
}): string {
  const id = String(entry.lmsClassId || "").trim();
  if (id) return id;
  return String(entry.classCode || "")
    .trim()
    .toUpperCase();
}

/**
 * Strictly validates deadline text against date/time format whitelists (P2-2a).
 * Rejects any free-form prose, student names, or arbitrary notes -> returns `undefined`.
 */
export function sanitizeShortDeadlineText(raw: unknown): string | undefined {
  const text = String(raw || "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!text || text.length > 32) return undefined;
  return STRICT_DEADLINE_PATTERNS.some((re) => re.test(text)) ? text : undefined;
}

function buildIssueKey(params: {
  lmsClassId: string;
  classCode: string;
  sessionNumber: number;
  channel: AdminReportIssueChannel;
  issueType: string;
}): string {
  const classKey = getSnapshotClassKey(params);
  const sn = Math.max(0, Math.floor(Number(params.sessionNumber || 0)));
  return `${classKey}::S${sn}::${params.channel}::${params.issueType}`;
}

/**
 * Maps `(channel, issueType)` to a strictly 0-PII public Vietnamese label.
 * `NX_ZALO_TEACHING` is always neutral ("NX Zalo (Teaching) — Quá hạn chưa ghi nhận")
 * and never claims the teacher failed to send a Zalo message.
 */
export function formatPublicIssueChannelLabel(
  channel: AdminReportIssueChannel,
  issueType?: string
): string {
  switch (channel) {
    case "NX_ZALO_TEACHING":
      return "NX Zalo (Teaching) — Quá hạn chưa ghi nhận";
    case "NX_LMS":
      return "NX LMS (Teaching) — Quá hạn chưa ghi nhận";
    case "ATTENDANCE":
      if (issueType === "ATTENDANCE_NOT_MARKED") {
        return "Chưa điểm danh buổi học";
      }
      if (issueType === "ATTENDANCE_PARTIAL") {
        return "Điểm danh chưa đủ học viên";
      }
      return "Điểm danh buổi học";
    case "SUMMARY":
      return "Thiếu tổng kết buổi học & BTVN";
    case "LMS_COMMENT":
      return "Thiếu nhận xét LMS học viên đi học";
    case "CHECKPOINT":
      if (issueType === "CHECKPOINT_CP1_MISSING_SCORE") {
        return "Thiếu điểm Checkpoint 1";
      }
      if (issueType === "CHECKPOINT_CP2_MISSING_SCORE") {
        return "Thiếu điểm Checkpoint 2";
      }
      if (issueType === "CHECKPOINT_DEMO_MISSING_SCORE") {
        return "Thiếu điểm Demo Buổi 14";
      }
      return "Thiếu điểm Checkpoint";
    case "BTVN_UNGRADED":
      return "BTVN chưa chấm trên LMS";
    case "BTVN_SYNC":
      return "Lệch điểm BTVN LMS ↔ Teaching";
    case "SPCK_UPLOAD":
      return "Thiếu lượt nộp SPCK trên LMS";
    case "SPCK_COMMENT":
      return "Thiếu nhận xét SPCK của giáo viên";
    case "SPCK_TASKS":
      if (issueType === "SPCK_TASKS_MISSING_PROJECT") {
        return "Chưa tạo Dự án SPCK trên Teaching";
      }
      if (issueType === "SPCK_TASKS_INCOMPLETE_TASKS") {
        return "Chưa đủ 5 nhiệm vụ SPCK trên Teaching";
      }
      if (issueType === "SPCK_TASKS_NEEDS_STUDENT_ASSIGN") {
        return "Chưa gán học viên vào Dự án SPCK";
      }
      return "Nhiệm vụ Dự án SPCK trên Teaching";
    case "MAKEUP_DEBT":
      return "Ca học bù cần xử lý";
    default:
      return "Hạng mục vận hành";
  }
}

interface ResolvedAssignee {
  teacherId: string | null;
  teacherKey: string;
  teacherName: string;
  role: AdminTeacherResponsibleRole;
  presenceState?: AdminTeacherPresenceState;
  identityStatus: AdminTeacherIdentityStatus;
}

function resolveEffectiveBcnbVerified(
  cls: AdminClassRowDto,
  sourceCompleteness: AdminSnapshotSourceCompleteness
): boolean {
  if (!sourceCompleteness.bcnbCurrentWeekVerified) return false;
  if (cls.weeklyOps?.bcnbWeekVerified !== undefined) {
    return Boolean(cls.weeklyOps.bcnbWeekVerified);
  }
  if (cls.bcnbWeekVerified !== undefined) {
    return Boolean(cls.bcnbWeekVerified);
  }
  return true;
}

function resolveEffectiveChannelState(
  explicitState: AdminTeachingChannelState | undefined,
  legacyLateOrMissing: boolean,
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
  return legacyLateOrMissing ? "OVERDUE" : "DONE";
}

function resolveEffectiveBtvnSyncSeverity(
  cls: AdminClassRowDto
): AdminBtvnSyncSeverity {
  if (cls.blockType !== "CODING" || !cls.btvnSummary?.applicable) {
    return "NONE";
  }
  const explicit = cls.btvnSummary.syncSeverity;
  if (
    explicit === "NONE" ||
    explicit === "EARLY_MONITOR" ||
    explicit === "OUT_OF_SYNC" ||
    explicit === "INSUFFICIENT_DATA"
  ) {
    return explicit;
  }
  if (
    cls.btvnSummary.hasInsufficientData ||
    Number(cls.btvnSummary.unmatchedStudents || 0) > 0
  ) {
    return cls.btvnSummary.isOutOfSyncWithTeaching
      ? "OUT_OF_SYNC"
      : "INSUFFICIENT_DATA";
  }
  return cls.btvnSummary.isOutOfSyncWithTeaching ? "OUT_OF_SYNC" : "NONE";
}

function isSameTeacherByIdOrTones(
  a: { id?: string | null; name?: string | null },
  b: { id?: string | null; name?: string | null }
): boolean {
  const idA = String(a.id || "").trim();
  const idB = String(b.id || "").trim();
  if (idA && idB) return idA === idB;
  const nameA = normalizeVietnameseNamePreserveTones(String(a.name || ""));
  const nameB = normalizeVietnameseNamePreserveTones(String(b.name || ""));
  if (!nameA || !nameB) return false;
  return nameA === nameB;
}

/**
 * Single source of truth for building an immutable scan snapshot payload (v2.2).
 * - Includes ALL classes in scope (including 0-issue classes).
 * - Emits structured, 0-PII issue items (ZERO student names, ZERO raw notes,
 *   ZERO `checkpointAlert.message`, ZERO `zaloReminderText`).
 * - Strictly separates `NX_ZALO_TEACHING` from `NX_LMS` (Option B: OVERDUE only).
 * - Respects B6 / < B7 (`BTVN_SYNC` emitted ONLY for `OUT_OF_SYNC`).
 * - Preserves Checkpoint's own origin `sessionNumber` and origin `responsibleTeacher*` (B5).
 */
export function buildImmutableSnapshotPayload(
  params: BuildImmutableSnapshotParams
): AdminBuiltSnapshotDto {
  const centerCode = String(params.centerCode || "205ALHP")
    .trim()
    .toUpperCase();
  const ruleVersion =
    String(params.ruleVersion || ADMIN_REPORT_RULE_VERSION).trim() ||
    ADMIN_REPORT_RULE_VERSION;
  const snapshotId =
    String(params.snapshotId || "").trim() || `snap_${crypto.randomUUID()}`;
  const createdAt =
    String(params.createdAt || "").trim() || new Date().toISOString();
  const finishedAt =
    params.finishedAt !== undefined ? params.finishedAt : createdAt;

  const directory = Array.isArray(params.directory) ? params.directory : [];
  const identityLinks = Array.isArray(params.identityLinks)
    ? params.identityLinks
    : [];
  const directoryComplete =
    params.directoryComplete !== undefined
      ? Boolean(params.directoryComplete)
      : Boolean(params.sourceCompleteness.teacherDirectoryComplete);

  const normalizedUnverifiedReasons = new Set<string>(
    (params.sourceCompleteness.unverifiedReasons || [])
      .map((s) => String(s || "").trim())
      .filter(Boolean)
  );
  const normalizedUnverifiedChannels = new Set<AdminReportIssueChannel>(
    params.sourceCompleteness.unverifiedChannels || []
  );
  if (!params.sourceCompleteness.bcnbCurrentWeekVerified) {
    normalizedUnverifiedChannels.add("NX_ZALO_TEACHING");
    normalizedUnverifiedChannels.add("NX_LMS");
  }

  const teacherStatusByKey = new Map<string, AdminTeacherIdentityStatus>();
  const trackTeacherStatus = (
    teacherKey: string,
    status: AdminTeacherIdentityStatus
  ) => {
    if (!teacherKey || teacherKey === "unassigned") return;
    const prev = teacherStatusByKey.get(teacherKey);
    if (prev === "CONFLICT_REVIEW") return;
    if (status === "CONFLICT_REVIEW") {
      teacherStatusByKey.set(teacherKey, "CONFLICT_REVIEW");
      return;
    }
    if (prev === "NEEDS_FIRST_CONFIRM") return;
    teacherStatusByKey.set(teacherKey, status);
  };

  const resolveAssignee = (opts: {
    lmsTeacherId?: string | null;
    username?: string | null;
    displayName?: string | null;
    roleHint?: AdminTeacherResponsibleRole;
    presenceState?: AdminTeacherPresenceState;
    candidates?: string[];
    fallbackRoleWhenAssigned: AdminTeacherResponsibleRole;
  }): ResolvedAssignee => {
    const isTa =
      opts.roleHint === "TA" ||
      (opts.roleHint !== "MAIN" &&
        opts.roleHint !== "SUBSTITUTE" &&
        opts.roleHint !== "MULTI_TEACHER" &&
        isTaRoleNameStrict(String(opts.roleHint || "")));

    if (
      opts.presenceState === "MULTI_TEACHER" ||
      opts.roleHint === "MULTI_TEACHER"
    ) {
      const resolved = resolveTeacherIdentity3Tier({
        centerCode,
        displayName: opts.displayName,
        presenceState: "MULTI_TEACHER",
        multiTeacherCandidates: opts.candidates,
        directory,
        directoryComplete,
        identityLinks,
      });
      trackTeacherStatus(resolved.teacherKey, resolved.status);
      return {
        teacherId: null,
        teacherKey: resolved.teacherKey,
        teacherName: resolved.displayName,
        role: "MULTI_TEACHER",
        presenceState: "MULTI_TEACHER",
        identityStatus: resolved.status,
      };
    }

    const hasIdentityClue =
      Boolean(String(opts.lmsTeacherId || "").trim()) ||
      Boolean(String(opts.username || "").trim()) ||
      !isTeacherPlaceholderName(opts.displayName);

    if (!hasIdentityClue) {
      return {
        teacherId: null,
        teacherKey: "unassigned",
        teacherName: "Chưa phân công GV",
        role: "UNASSIGNED",
        ...(opts.presenceState ? { presenceState: opts.presenceState } : {}),
        identityStatus: "UNRESOLVED",
      };
    }

    const resolved: TeacherIdentity3TierResult = resolveTeacherIdentity3Tier({
      centerCode,
      lmsTeacherId: opts.lmsTeacherId,
      username: opts.username,
      displayName: opts.displayName,
      presenceState: opts.presenceState,
      isTaFlag: isTa,
      directory,
      directoryComplete,
      identityLinks,
    });
    trackTeacherStatus(resolved.teacherKey, resolved.status);

    const role: AdminTeacherResponsibleRole = isTa
      ? "TA"
      : opts.roleHint && opts.roleHint !== "UNASSIGNED"
      ? opts.roleHint
      : opts.fallbackRoleWhenAssigned;

    return {
      teacherId: resolved.lmsTeacherId,
      teacherKey: resolved.teacherKey,
      teacherName: resolved.displayName,
      role,
      ...(opts.presenceState ? { presenceState: opts.presenceState } : {}),
      identityStatus: resolved.status,
    };
  };

  const snapshotClasses: AdminSnapshotClassEntry[] = [];
  const snapshotItems: AdminBuiltSnapshotIssueItem[] = [];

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

  for (const cls of params.classes) {
    if (isRunningClassStatus(cls.status)) runningClasses++;
    if (cls.blockType === "ROBOTICS") roboticsClasses++;
    else codingClasses++;

    const classCode = String(cls.classCode || "")
      .trim()
      .toUpperCase();
    const lmsClassId = String(cls.lmsClassId || "").trim();
    const evaluatedSessionNumber = Number(
      cls.weeklyOps?.evaluatedSessionNumber || 0
    );
    const currentSessionNumber = Number(cls.currentSessionNumber || 0);
    const weeklySessionNumber = evaluatedSessionNumber || currentSessionNumber;

    // Resolve class owner (Main Teacher)
    const ownerUsername =
      cls.mainTeacherUsername ||
      (!cls.mainTeacherId ? cls.teachingInstructorUsername : undefined);
    const mainAssignee = resolveAssignee({
      lmsTeacherId: cls.mainTeacherId,
      username: ownerUsername,
      displayName: cls.mainTeacher,
      roleHint: isTeacherPlaceholderName(cls.mainTeacher) && !cls.mainTeacherId
        ? "UNASSIGNED"
        : "MAIN",
      fallbackRoleWhenAssigned: "MAIN",
    });

    // Resolve evaluated session teacher (Weekly Ops: B4 tone-preserving & 4 presence states)
    const sessionTeacherHasClue =
      Boolean(String(cls.weeklyOps?.evaluatedSessionTeacherId || "").trim()) ||
      Boolean(
        String(cls.weeklyOps?.evaluatedSessionTeacherUsername || "").trim()
      ) ||
      !isTeacherPlaceholderName(cls.weeklyOps?.evaluatedSessionTeacher) ||
      cls.weeklyOps?.evaluatedSessionTeacherPresence === "MULTI_TEACHER";

    let weeklyAssignee: ResolvedAssignee;
    if (
      cls.weeklyOps?.evaluatedSessionTeacherPresence === "MULTI_TEACHER" ||
      cls.weeklyOps?.evaluatedSessionTeacherRole === "MULTI_TEACHER"
    ) {
      weeklyAssignee = resolveAssignee({
        displayName: cls.weeklyOps?.evaluatedSessionTeacher,
        roleHint: "MULTI_TEACHER",
        presenceState: "MULTI_TEACHER",
        candidates: cls.weeklyOps?.evaluatedSessionTeacherCandidates,
        fallbackRoleWhenAssigned: "MULTI_TEACHER",
      });
    } else if (sessionTeacherHasClue) {
      const differsFromMain =
        cls.weeklyOps?.evaluatedSessionTeacherRole === "SUBSTITUTE" ||
        (Boolean(cls.weeklyOps?.isSessionTeacherDifferent) &&
          !isSameTeacherByIdOrTones(
            {
              id: cls.weeklyOps?.evaluatedSessionTeacherId,
              name: cls.weeklyOps?.evaluatedSessionTeacher,
            },
            {
              id: mainAssignee.teacherId ?? cls.mainTeacherId,
              name: mainAssignee.teacherName,
            }
          )) ||
        (!isTeacherPlaceholderName(cls.weeklyOps?.evaluatedSessionTeacher) &&
          !isTeacherPlaceholderName(cls.mainTeacher) &&
          !isSameTeacherByIdOrTones(
            {
              id: cls.weeklyOps?.evaluatedSessionTeacherId,
              name: cls.weeklyOps?.evaluatedSessionTeacher,
            },
            {
              id: cls.mainTeacherId,
              name: cls.mainTeacher,
            }
          ));

      const sessionRoleHint: AdminTeacherResponsibleRole =
        cls.weeklyOps?.evaluatedSessionTeacherRole ||
        (differsFromMain ? "SUBSTITUTE" : "MAIN");

      weeklyAssignee = resolveAssignee({
        lmsTeacherId:
          cls.weeklyOps?.evaluatedSessionTeacherId ??
          (differsFromMain ? null : cls.mainTeacherId),
        username:
          cls.weeklyOps?.evaluatedSessionTeacherUsername ??
          (differsFromMain ? undefined : ownerUsername),
        displayName: cls.weeklyOps?.evaluatedSessionTeacher,
        roleHint: sessionRoleHint,
        presenceState: cls.weeklyOps?.evaluatedSessionTeacherPresence,
        candidates: cls.weeklyOps?.evaluatedSessionTeacherCandidates,
        fallbackRoleWhenAssigned: differsFromMain ? "SUBSTITUTE" : "MAIN",
      });
    } else {
      weeklyAssignee = {
        ...mainAssignee,
        ...(cls.weeklyOps?.evaluatedSessionTeacherPresence
          ? { presenceState: cls.weeklyOps.evaluatedSessionTeacherPresence }
          : {}),
      };
    }

    const bcnbWeekVerified = resolveEffectiveBcnbVerified(
      cls,
      params.sourceCompleteness
    );
    const zaloChannelState = resolveEffectiveChannelState(
      cls.weeklyOps?.zaloChannelState,
      Boolean(cls.weeklyOps?.isZaloLateOrMissing),
      bcnbWeekVerified
    );
    const lmsChannelState = resolveEffectiveChannelState(
      cls.weeklyOps?.lmsChannelState,
      Boolean(cls.weeklyOps?.isLmsLateOrMissing),
      bcnbWeekVerified
    );
    if (
      !bcnbWeekVerified ||
      zaloChannelState === "UNVERIFIED" ||
      lmsChannelState === "UNVERIFIED"
    ) {
      unverifiedBcnbClassesCount++;
    }

    const btvnSyncSeverity = resolveEffectiveBtvnSyncSeverity(cls);
    const classItems: AdminBuiltSnapshotIssueItem[] = [];

    const pushItem = (spec: {
      sessionNumber: number;
      channel: AdminReportIssueChannel;
      issueType: string;
      count: number;
      assignee: ResolvedAssignee;
      severity: AdminIssueSeverity;
      verified: boolean;
      publicDetail?: string;
      deadlineText?: string;
    }) => {
      const safeCount = Math.max(1, Math.floor(Number(spec.count || 0)));
      const safeSession = Math.max(
        0,
        Math.floor(Number(spec.sessionNumber || 0))
      );
      classItems.push({
        issueKey: buildIssueKey({
          lmsClassId,
          classCode,
          sessionNumber: safeSession,
          channel: spec.channel,
          issueType: spec.issueType,
        }),
        lmsClassId,
        classCode,
        blockType: cls.blockType,
        isMakeupClass: Boolean(cls.isMakeupClass),
        sessionNumber: safeSession,
        channel: spec.channel,
        issueType: spec.issueType,
        count: safeCount,
        responsibleTeacherId: spec.assignee.teacherId,
        responsibleTeacherKey: spec.assignee.teacherKey,
        responsibleTeacherName: spec.assignee.teacherName,
        responsibleRole: spec.assignee.role,
        ...(spec.assignee.presenceState
          ? { teacherPresenceState: spec.assignee.presenceState }
          : {}),
        identityStatus: spec.assignee.identityStatus,
        publicDetail:
          spec.publicDetail ||
          formatPublicIssueChannelLabel(spec.channel, spec.issueType),
        ...(spec.deadlineText ? { deadlineText: spec.deadlineText } : {}),
        severity: spec.severity,
        verified: spec.verified,
      });
    };

    // 1. ATTENDANCE
    if (cls.weeklyOps?.attendanceStatus === "NOT_MARKED") {
      pushItem({
        sessionNumber: weeklySessionNumber,
        channel: "ATTENDANCE",
        issueType: "ATTENDANCE_NOT_MARKED",
        count: Math.max(1, Number(cls.weeklyOps.unmarkedCount || 0)),
        assignee: weeklyAssignee,
        severity: "HIGH",
        verified: Boolean(params.sourceCompleteness.lmsDetailsComplete),
        publicDetail: `Chưa điểm danh Buổi ${weeklySessionNumber}`,
      });
    } else if (cls.weeklyOps?.attendanceStatus === "PARTIAL") {
      pushItem({
        sessionNumber: weeklySessionNumber,
        channel: "ATTENDANCE",
        issueType: "ATTENDANCE_PARTIAL",
        count: Math.max(1, Number(cls.weeklyOps.unmarkedCount || 0)),
        assignee: weeklyAssignee,
        severity: "HIGH",
        verified: Boolean(params.sourceCompleteness.lmsDetailsComplete),
        publicDetail: `Điểm danh chưa đủ (${Math.max(
          1,
          Number(cls.weeklyOps.unmarkedCount || 0)
        )} HV)`,
      });
    }

    // 2. SUMMARY
    if (evaluatedSessionNumber > 0 && !cls.weeklyOps?.hasSummaryAndHomework) {
      pushItem({
        sessionNumber: evaluatedSessionNumber,
        channel: "SUMMARY",
        issueType: "SUMMARY_MISSING",
        count: 1,
        assignee: weeklyAssignee,
        severity: "MEDIUM",
        verified: Boolean(params.sourceCompleteness.lmsDetailsComplete),
        publicDetail: `Thiếu tổng kết Buổi ${evaluatedSessionNumber}`,
      });
    }

    // 3. LMS_COMMENT (count only — ZERO student names!)
    const missingCommentCount = Array.isArray(
      cls.weeklyOps?.missingCommentStudentNames
    )
      ? cls.weeklyOps.missingCommentStudentNames.length
      : 0;
    if (missingCommentCount > 0) {
      pushItem({
        sessionNumber: weeklySessionNumber,
        channel: "LMS_COMMENT",
        issueType: "LMS_COMMENT_MISSING",
        count: missingCommentCount,
        assignee: weeklyAssignee,
        severity: "HIGH",
        verified: Boolean(params.sourceCompleteness.lmsDetailsComplete),
        publicDetail: `Thiếu nhận xét LMS (${missingCommentCount} HV)`,
      });
    }

    // 4. NX_ZALO_TEACHING (Option B: STRICTLY OVERDUE only, never IN_WINDOW/UNVERIFIED/DONE)
    if (zaloChannelState === "OVERDUE" && bcnbWeekVerified) {
      zaloOverdueIssuesCount++;
      pushItem({
        sessionNumber: weeklySessionNumber,
        channel: "NX_ZALO_TEACHING",
        issueType: "NX_ZALO_TEACHING_OVERDUE",
        count: 1,
        assignee: weeklyAssignee,
        severity: "HIGH",
        verified: true,
        publicDetail: formatPublicIssueChannelLabel("NX_ZALO_TEACHING"),
        deadlineText: sanitizeShortDeadlineText(cls.weeklyOps?.zaloDeadline),
      });
    }

    // 5. NX_LMS (STRICTLY separated from NX_ZALO_TEACHING: OVERDUE only)
    if (lmsChannelState === "OVERDUE" && bcnbWeekVerified) {
      lmsOverdueIssuesCount++;
      pushItem({
        sessionNumber: weeklySessionNumber,
        channel: "NX_LMS",
        issueType: "NX_LMS_OVERDUE",
        count: 1,
        assignee: weeklyAssignee,
        severity: "HIGH",
        verified: true,
        publicDetail: formatPublicIssueChannelLabel("NX_LMS"),
        deadlineText: sanitizeShortDeadlineText(cls.weeklyOps?.lmsDeadline),
      });
    }

    // 6. CHECKPOINT (B5: MUST use Checkpoint's OWN origin sessionNumber & origin responsibleTeacher*!)
    const cp = cls.weeklyOps?.checkpointAlert;
    if (cp && !cp.isMakeupPendingOnly && Number(cp.missingScoreCount || 0) > 0) {
      const cpSessionNumber = Number(cp.sessionNumber || 0) || weeklySessionNumber;
      const cpHasExplicitTeacher =
        Boolean(String(cp.responsibleTeacherId || "").trim()) ||
        Boolean(String(cp.responsibleTeacherUsername || "").trim()) ||
        !isTeacherPlaceholderName(cp.responsibleTeacherName) ||
        cp.responsibleTeacherPresence === "MULTI_TEACHER" ||
        cp.responsibleTeacherRole === "MULTI_TEACHER";

      let cpAssignee: ResolvedAssignee;
      if (cpHasExplicitTeacher) {
        const cpDiffersFromMain =
          cp.responsibleTeacherRole === "SUBSTITUTE" ||
          (Boolean(cp.isSessionTeacherDifferent) &&
            !isSameTeacherByIdOrTones(
              {
                id: cp.responsibleTeacherId,
                name: cp.responsibleTeacherName,
              },
              {
                id: mainAssignee.teacherId ?? cls.mainTeacherId,
                name: mainAssignee.teacherName,
              }
            )) ||
          (!isTeacherPlaceholderName(cp.responsibleTeacherName) &&
            !isTeacherPlaceholderName(cls.mainTeacher) &&
            !isSameTeacherByIdOrTones(
              {
                id: cp.responsibleTeacherId,
                name: cp.responsibleTeacherName,
              },
              {
                id: cls.mainTeacherId,
                name: cls.mainTeacher,
              }
            ));

        cpAssignee = resolveAssignee({
          lmsTeacherId:
            cp.responsibleTeacherId ?? (cpDiffersFromMain ? null : cls.mainTeacherId),
          username:
            cp.responsibleTeacherUsername ??
            (cpDiffersFromMain ? undefined : ownerUsername),
          displayName: cp.responsibleTeacherName,
          roleHint:
            cp.responsibleTeacherRole ||
            (cpDiffersFromMain ? "SUBSTITUTE" : "MAIN"),
          presenceState: cp.responsibleTeacherPresence,
          candidates: cp.responsibleTeacherCandidates,
          fallbackRoleWhenAssigned: cpDiffersFromMain ? "SUBSTITUTE" : "MAIN",
        });
      } else if (cpSessionNumber === weeklySessionNumber) {
        cpAssignee = weeklyAssignee;
      } else {
        // Different origin session without explicit CP teacher -> NEVER attribute to another session's substitute teacher!
        cpAssignee = mainAssignee;
      }

      const cpIssueType = `CHECKPOINT_${cp.milestone}_MISSING_SCORE`;
      const cpCount = Math.max(1, Math.floor(Number(cp.missingScoreCount || 0)));
      pushItem({
        sessionNumber: cpSessionNumber,
        channel: "CHECKPOINT",
        issueType: cpIssueType,
        count: cpCount,
        assignee: cpAssignee,
        severity: "HIGH",
        verified: Boolean(params.sourceCompleteness.lmsDetailsComplete),
        // ZERO student names — NEVER copy cp.message!
        publicDetail: `${formatPublicIssueChannelLabel(
          "CHECKPOINT",
          cpIssueType
        )} (${cpCount} HV)`,
      });
    }

    // 7 & 8. CODING BTVN (BTVN_UNGRADED + BTVN_SYNC respecting B6 / < B7)
    if (cls.blockType === "CODING" && cls.btvnSummary?.applicable) {
      const ungradedCount = Math.max(
        0,
        Math.floor(Number(cls.btvnSummary.ungradedCellsCount || 0))
      );
      codingUngradedSubmissionsTotal += ungradedCount;

      if (ungradedCount > 0) {
        const ungradedSessions = Array.isArray(cls.btvnSummary.ungradedSessions)
          ? cls.btvnSummary.ungradedSessions
              .map((n) => Math.floor(Number(n)))
              .filter((n) => Number.isFinite(n) && n > 0)
          : [];
        const btvnSession =
          ungradedSessions.length === 1
            ? ungradedSessions[0]
            : Number(cls.btvnSummary.latestHomeworkSessionNumber || 0) ||
              (ungradedSessions.length > 0
                ? Math.max(...ungradedSessions)
                : currentSessionNumber);
        pushItem({
          sessionNumber: btvnSession,
          channel: "BTVN_UNGRADED",
          issueType: "BTVN_UNGRADED",
          count: ungradedCount,
          assignee: mainAssignee,
          severity: "MEDIUM",
          verified: Boolean(params.sourceCompleteness.lmsDetailsComplete),
          publicDetail:
            ungradedSessions.length > 0
              ? `BTVN chưa chấm (${ungradedCount} bài · Buổi ${ungradedSessions.join(
                  ", "
                )})`
              : `BTVN chưa chấm (${ungradedCount} bài)`,
        });
      }

      if (btvnSyncSeverity === "EARLY_MONITOR") {
        btvnEarlyMonitorClassesCount++;
      }
      if (
        btvnSyncSeverity === "INSUFFICIENT_DATA" ||
        Boolean(cls.btvnSummary.hasInsufficientData) ||
        Number(cls.btvnSummary.unmatchedStudents || 0) > 0
      ) {
        btvnInsufficientDataClassesCount++;
      }

      // STRICT B6 / < B7: emit BTVN_SYNC ONLY when btvnSyncSeverity === "OUT_OF_SYNC"
      if (btvnSyncSeverity === "OUT_OF_SYNC") {
        const mismatchedSessions = Array.isArray(
          cls.btvnSummary.mismatchedSessions
        )
          ? cls.btvnSummary.mismatchedSessions
              .map((n) => Math.floor(Number(n)))
              .filter((n) => Number.isFinite(n) && n > 0)
          : [];
        const syncSession =
          mismatchedSessions.length > 0
            ? Math.min(...mismatchedSessions)
            : Number(cls.btvnSummary.latestHomeworkSessionNumber || 0) ||
              currentSessionNumber;
        const mismatchCells = Math.max(
          0,
          Math.floor(Number(cls.btvnSummary.mismatchedCells || 0))
        );
        const missingCells = Math.max(
          0,
          Math.floor(Number(cls.btvnSummary.missingCells || 0))
        );
        const syncCount = Math.max(1, mismatchCells + missingCells);
        const fullyVerified =
          Boolean(params.sourceCompleteness.lmsDetailsComplete) &&
          !cls.btvnSummary.hasInsufficientData &&
          Number(cls.btvnSummary.unmatchedStudents || 0) === 0;

        pushItem({
          sessionNumber: syncSession,
          channel: "BTVN_SYNC",
          issueType: "BTVN_OUT_OF_SYNC",
          count: syncCount,
          assignee: mainAssignee,
          severity: "HIGH",
          verified: fullyVerified,
          publicDetail:
            mismatchCells > 0
              ? `Lệch điểm BTVN LMS ↔ Teaching (${mismatchCells} ô sai${
                  missingCells > 0 ? `, ${missingCells} ô trống` : ""
                })`
              : `Lệch điểm BTVN LMS ↔ Teaching (${syncCount} ô)`,
        });
      }

      if (
        ungradedCount > 0 ||
        Boolean(cls.btvnSummary.lowSubmissionWarning) ||
        btvnSyncSeverity === "OUT_OF_SYNC"
      ) {
        codingBtvnIssuesCount++;
      }
    }

    // 9 & 10. SPCK_UPLOAD & SPCK_COMMENT
    if (cls.spckAudit?.applicable) {
      if (cls.spckAudit.dataUnavailable) {
        normalizedUnverifiedReasons.add(`SPCK_UNAVAILABLE:${classCode}`);
      } else {
        const slotKeys = ["12", "13", "14"] as const;
        let emittedUploadBySlot = false;
        let emittedCommentBySlot = false;

        for (const sk of slotKeys) {
          const slot = cls.spckAudit.slots?.[sk];
          if (!slot || !slot.sessionOccurred) continue;

          const missingUploads = Array.isArray(slot.missingUploadStudents)
            ? slot.missingUploadStudents.length
            : 0;
          if (missingUploads > 0) {
            emittedUploadBySlot = true;
            pushItem({
              sessionNumber: slot.sessionNumber,
              channel: "SPCK_UPLOAD",
              issueType: "SPCK_UPLOAD_MISSING",
              count: missingUploads,
              assignee: mainAssignee,
              severity: "MEDIUM",
              verified: true,
              publicDetail: `Thiếu lượt nộp SPCK Buổi ${slot.sessionNumber} (${missingUploads} HV)`,
            });
          }

          const missingComments = Array.isArray(
            slot.missingTeacherCommentStudents
          )
            ? slot.missingTeacherCommentStudents.length
            : 0;
          if (missingComments > 0) {
            emittedCommentBySlot = true;
            pushItem({
              sessionNumber: slot.sessionNumber,
              channel: "SPCK_COMMENT",
              issueType: "SPCK_COMMENT_MISSING",
              count: missingComments,
              assignee: mainAssignee,
              severity: "MEDIUM",
              verified: true,
              publicDetail: `Thiếu nhận xét SPCK Buổi ${slot.sessionNumber} (${missingComments} HV)`,
            });
          }
        }

        if (
          !emittedUploadBySlot &&
          Number(cls.spckAudit.totalMissingUploads || 0) > 0
        ) {
          const totalUp = Math.floor(Number(cls.spckAudit.totalMissingUploads));
          pushItem({
            sessionNumber: currentSessionNumber || 14,
            channel: "SPCK_UPLOAD",
            issueType: "SPCK_UPLOAD_MISSING",
            count: totalUp,
            assignee: mainAssignee,
            severity: "MEDIUM",
            verified: true,
            publicDetail: `Thiếu lượt nộp SPCK (${totalUp} HV)`,
          });
        }

        if (
          !emittedCommentBySlot &&
          Number(cls.spckAudit.totalMissingTeacherComments || 0) > 0
        ) {
          const totalCm = Math.floor(
            Number(cls.spckAudit.totalMissingTeacherComments)
          );
          pushItem({
            sessionNumber: currentSessionNumber || 14,
            channel: "SPCK_COMMENT",
            issueType: "SPCK_COMMENT_MISSING",
            count: totalCm,
            assignee: mainAssignee,
            severity: "MEDIUM",
            verified: true,
            publicDetail: `Thiếu nhận xét SPCK (${totalCm} HV)`,
          });
        }

        if (
          Number(cls.spckAudit.totalMissingUploads || 0) > 0 ||
          Number(cls.spckAudit.totalMissingMediaOrLinks || 0) > 0 ||
          Number(cls.spckAudit.totalMissingTeacherComments || 0) > 0
        ) {
          spckAuditIssuesCount++;
        }
      }
    }

    // 11. SPCK_TASKS (Teaching GT9+)
    if (cls.spckTasks?.eligibleGt9) {
      gt9ClassesTotal++;
      if (
        cls.spckTasks.taskStatus !== "READY" &&
        cls.spckTasks.taskStatus !== "NOT_ELIGIBLE"
      ) {
        gt9MissingTasksCount++;
        const spckTaskIssueType = `SPCK_TASKS_${cls.spckTasks.taskStatus}`;
        pushItem({
          sessionNumber: currentSessionNumber,
          channel: "SPCK_TASKS",
          issueType: spckTaskIssueType,
          count: 1,
          assignee: mainAssignee,
          severity: "MEDIUM",
          verified: Boolean(params.sourceCompleteness.teachingScheduleVerified),
          publicDetail: formatPublicIssueChannelLabel(
            "SPCK_TASKS",
            spckTaskIssueType
          ),
        });
      }
    }

    // 12. MAKEUP_DEBT (count only — ZERO student names!)
    const warnings = Array.isArray(cls.earlyWarnings) ? cls.earlyWarnings : [];
    earlyWarningsTotal += warnings.length;
    if (warnings.some((w) => w.type === "ROSTER_MISMATCH")) {
      rosterMismatchClassesCount++;
    }
    const makeupDebtCount = warnings.filter(
      (w) => w.type === "MAKEUP_DEBT"
    ).length;
    if (makeupDebtCount > 0) {
      makeupDebtClassesCount++;
      pushItem({
        sessionNumber: currentSessionNumber,
        channel: "MAKEUP_DEBT",
        issueType: "MAKEUP_DEBT",
        count: makeupDebtCount,
        assignee: mainAssignee,
        severity: "MEDIUM",
        verified: Boolean(params.sourceCompleteness.teachingScheduleVerified),
        publicDetail: `Có ${makeupDebtCount} ca học bù cần xử lý`,
      });
    }

    // Option B: 1 class with both NX_ZALO_TEACHING & NX_LMS counts once in weeklyOpsIssuesCount
    // while emitting 2 distinct issue items in snapshotItems!
    if (classItems.some((item) => WEEKLY_OPS_CHANNELS.has(item.channel))) {
      weeklyOpsIssuesCount++;
    }

    snapshotItems.push(...classItems);
    snapshotClasses.push({
      lmsClassId,
      classCode,
      courseName: String(cls.courseName || "").trim(),
      blockType: cls.blockType,
      isMakeupClass: Boolean(cls.isMakeupClass),
      status: String(cls.status || "Running").trim(),
      currentSessionNumber,
      evaluatedSessionNumber,
      mainTeacherId: mainAssignee.teacherId,
      mainTeacherKey: mainAssignee.teacherKey,
      mainTeacherName: mainAssignee.teacherName,
      mainTeacherIdentityStatus: mainAssignee.identityStatus,
      zaloChannelState,
      lmsChannelState,
      bcnbWeekVerified,
      btvnSyncSeverity,
      openIssueCount: classItems.length,
    });
  }

  let conflictReviewTeachersCount = 0;
  let needsConfirmTeachersCount = 0;
  for (const status of teacherStatusByKey.values()) {
    if (status === "CONFLICT_REVIEW") conflictReviewTeachersCount++;
    else if (status === "NEEDS_FIRST_CONFIRM") needsConfirmTeachersCount++;
  }

  const sourceCompleteness: AdminSnapshotSourceCompleteness = {
    lmsClassesComplete: Boolean(params.sourceCompleteness.lmsClassesComplete),
    lmsDetailsComplete: Boolean(params.sourceCompleteness.lmsDetailsComplete),
    teachingScheduleVerified: Boolean(
      params.sourceCompleteness.teachingScheduleVerified
    ),
    bcnbCurrentWeekVerified: Boolean(
      params.sourceCompleteness.bcnbCurrentWeekVerified
    ),
    bcnbPrevWeekVerified: Boolean(
      params.sourceCompleteness.bcnbPrevWeekVerified
    ),
    teacherDirectoryComplete: directoryComplete,
    ...(normalizedUnverifiedChannels.size > 0
      ? { unverifiedChannels: Array.from(normalizedUnverifiedChannels).sort() }
      : {}),
    ...(normalizedUnverifiedReasons.size > 0
      ? { unverifiedReasons: Array.from(normalizedUnverifiedReasons).sort() }
      : {}),
    ...(params.sourceCompleteness.duplicateClassCodesDetected &&
    params.sourceCompleteness.duplicateClassCodesDetected.length > 0
      ? {
          duplicateClassCodesDetected: [
            ...params.sourceCompleteness.duplicateClassCodesDetected,
          ].sort(),
        }
      : {}),
  };

  const kpis: AdminOverviewKpis = {
    totalClasses: snapshotClasses.length,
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

  return {
    snapshotId,
    runId: String(params.runId || "").trim(),
    centerCode,
    scanScope: String(params.scanScope || "ALL").trim(),
    scanIncludeMakeup: Boolean(params.scanIncludeMakeup),
    ruleVersion,
    finishedAt,
    createdAt,
    bcnbVerifiedAt: params.bcnbVerifiedAt ?? null,
    sourceCompleteness,
    kpis,
    items: snapshotItems,
    classes: snapshotClasses,
  };
}

/**
 * Safely parses a persisted SQLite `AdminCenterScanSnapshotRecord` into `AdminImmutableSnapshotDto`.
 * Returns `null` fail-closed if JSON is malformed or required structure is missing.
 */
export function parseSnapshotRecordToDto(
  record: AdminCenterScanSnapshotRecord | null | undefined
): AdminImmutableSnapshotDto | null {
  if (!record || typeof record !== "object") return null;
  if (!record.snapshotId || !record.centerCode) return null;

  try {
    const sourceCompleteness = JSON.parse(
      record.sourceCompletenessJson || "{}"
    ) as AdminSnapshotSourceCompleteness;
    const kpis = JSON.parse(record.kpisJson || "{}") as AdminOverviewKpis;
    const items = JSON.parse(record.itemsJson || "[]") as AdminSnapshotIssueItem[];
    const classes = JSON.parse(
      record.classesJson || "[]"
    ) as AdminSnapshotClassEntry[];

    if (!Array.isArray(items) || !Array.isArray(classes)) return null;
    if (!sourceCompleteness || typeof sourceCompleteness !== "object") {
      return null;
    }
    if (!kpis || typeof kpis !== "object") return null;

    return {
      snapshotId: String(record.snapshotId),
      runId: String(record.runId || ""),
      centerCode: String(record.centerCode).trim().toUpperCase(),
      scanScope: String(record.scanScope || "ALL"),
      scanIncludeMakeup: Boolean(record.scanIncludeMakeup),
      ruleVersion: String(record.ruleVersion || ""),
      finishedAt: record.createdAt || null,
      createdAt: String(record.createdAt || ""),
      bcnbVerifiedAt: record.bcnbVerifiedAt ?? null,
      sourceCompleteness,
      kpis,
      items,
      classes,
    };
  } catch {
    return null;
  }
}

function hasSpckUnavailableMarker(
  snap: AdminImmutableSnapshotDto,
  cls: AdminSnapshotClassEntry
): boolean {
  const reasons = snap.sourceCompleteness?.unverifiedReasons || [];
  const code = String(cls.classCode || "")
    .trim()
    .toUpperCase();
  const id = String(cls.lmsClassId || "").trim();
  return reasons.some((r) => {
    const s = String(r || "").trim();
    return (
      s === `SPCK_UNAVAILABLE:${code}` ||
      (Boolean(id) && s === `SPCK_UNAVAILABLE:${id}`) ||
      s === "SPCK_UNAVAILABLE_ALL"
    );
  });
}

function isClassChannelSourceVerified(
  snap: AdminImmutableSnapshotDto,
  cls: AdminSnapshotClassEntry,
  channel: AdminReportIssueChannel
): { verified: boolean; source: string; reason: string } {
  const sc = snap.sourceCompleteness;
  const unverifiedChannels = new Set<AdminReportIssueChannel>(
    sc?.unverifiedChannels || []
  );
  if (unverifiedChannels.has(channel)) {
    return {
      verified: false,
      source: channel,
      reason: `CHANNEL_${channel}_UNVERIFIED`,
    };
  }

  switch (channel) {
    case "NX_ZALO_TEACHING": {
      if (!sc?.bcnbCurrentWeekVerified || !cls.bcnbWeekVerified) {
        return {
          verified: false,
          source: "BCNB",
          reason: "BCNB_WEEK_UNVERIFIED",
        };
      }
      if (cls.zaloChannelState === "UNVERIFIED") {
        return {
          verified: false,
          source: "BCNB_ZALO",
          reason: "ZALO_CHANNEL_UNVERIFIED",
        };
      }
      return { verified: true, source: "BCNB_ZALO", reason: "" };
    }
    case "NX_LMS": {
      if (!sc?.bcnbCurrentWeekVerified || !cls.bcnbWeekVerified) {
        return {
          verified: false,
          source: "BCNB",
          reason: "BCNB_WEEK_UNVERIFIED",
        };
      }
      if (cls.lmsChannelState === "UNVERIFIED") {
        return {
          verified: false,
          source: "BCNB_LMS",
          reason: "LMS_CHANNEL_UNVERIFIED",
        };
      }
      return { verified: true, source: "BCNB_LMS", reason: "" };
    }
    case "BTVN_SYNC": {
      if (!sc?.lmsDetailsComplete) {
        return {
          verified: false,
          source: "LMS_DETAILS",
          reason: "LMS_DETAILS_INCOMPLETE",
        };
      }
      if (cls.btvnSyncSeverity === "INSUFFICIENT_DATA") {
        return {
          verified: false,
          source: "BTVN_SYNC",
          reason: "BTVN_SYNC_INSUFFICIENT_DATA",
        };
      }
      return { verified: true, source: "BTVN_SYNC", reason: "" };
    }
    case "SPCK_UPLOAD":
    case "SPCK_COMMENT": {
      if (!sc?.lmsDetailsComplete) {
        return {
          verified: false,
          source: "LMS_DETAILS",
          reason: "LMS_DETAILS_INCOMPLETE",
        };
      }
      if (hasSpckUnavailableMarker(snap, cls)) {
        return {
          verified: false,
          source: "SPCK_AUDIT",
          reason: "SPCK_DATA_UNAVAILABLE",
        };
      }
      return { verified: true, source: "SPCK_AUDIT", reason: "" };
    }
    case "SPCK_TASKS":
    case "MAKEUP_DEBT": {
      if (!sc?.teachingScheduleVerified) {
        return {
          verified: false,
          source: "TEACHING_SCHEDULE",
          reason: "TEACHING_SCHEDULE_UNVERIFIED",
        };
      }
      return { verified: true, source: "TEACHING_SCHEDULE", reason: "" };
    }
    case "ATTENDANCE":
    case "SUMMARY":
    case "LMS_COMMENT":
    case "CHECKPOINT":
    case "BTVN_UNGRADED":
    default: {
      if (!sc?.lmsDetailsComplete) {
        return {
          verified: false,
          source: "LMS_DETAILS",
          reason: "LMS_DETAILS_INCOMPLETE",
        };
      }
      return { verified: true, source: "LMS_DETAILS", reason: "" };
    }
  }
}

/**
 * Computes a strict, apples-to-apples Delta report (`▼/▲`) between two immutable snapshots.
 * - Returns `null` if `previousSnap` is missing OR `centerCode` / `scanIncludeMakeup` / `ruleVersion` mismatch.
 * - Compares ONLY classes present in BOTH snapshots with consistent verified sources & same responsible teacher.
 * - Excludes weekly-ops session-window rollovers (`currCls.evaluatedSessionNumber !== prevCls.evaluatedSessionNumber`)
 *   from `resolvedIssuesCount`, `byChannelDelta`, `byInstructor`, and `kpisDelta`.
 * - Separately reports `newClasses`, `removedClasses`, `reassignedTeachers`, `unverifiedSourceChanges`,
 *   and `sessionRolloverClasses` / `sessionRolloverExcludedCount` so filter changes, session rollovers,
 *   teacher reassignments, newly unverified BCNB/SPCK sources, or rule version changes are NEVER falsely
 *   counted as "resolved work".
 */
export function computeAdminDeltaReport(
  currentSnap: AdminImmutableSnapshotDto | null | undefined,
  previousSnap: AdminImmutableSnapshotDto | null | undefined
): AdminDeltaReportWithKpis | null {
  if (!currentSnap || !previousSnap) return null;

  const currCenter = String(currentSnap.centerCode || "")
    .trim()
    .toUpperCase();
  const prevCenter = String(previousSnap.centerCode || "")
    .trim()
    .toUpperCase();
  if (!currCenter || currCenter !== prevCenter) return null;

  if (
    Boolean(currentSnap.scanIncludeMakeup) !==
    Boolean(previousSnap.scanIncludeMakeup)
  ) {
    return null;
  }

  const currRule = String(currentSnap.ruleVersion || "").trim();
  const prevRule = String(previousSnap.ruleVersion || "").trim();
  if (!currRule || currRule !== prevRule) return null;

  // Map all classes in both snapshots (including 0-issue classes)
  const prevClassMap = new Map<string, AdminSnapshotClassEntry>();
  for (const c of previousSnap.classes || []) {
    prevClassMap.set(getSnapshotClassKey(c), c);
  }
  const currClassMap = new Map<string, AdminSnapshotClassEntry>();
  for (const c of currentSnap.classes || []) {
    currClassMap.set(getSnapshotClassKey(c), c);
  }

  const newClasses: string[] = [];
  const removedClasses: string[] = [];
  const commonClassKeys = new Set<string>();

  for (const [key, cls] of currClassMap.entries()) {
    if (prevClassMap.has(key)) commonClassKeys.add(key);
    else newClasses.push(cls.classCode);
  }
  for (const [key, cls] of prevClassMap.entries()) {
    if (!currClassMap.has(key)) removedClasses.push(cls.classCode);
  }
  newClasses.sort((a, b) => a.localeCompare(b));
  removedClasses.sort((a, b) => a.localeCompare(b));

  // Track all teachers known in previousSnap (classes + items) to compute `isNewTeacher`
  const prevKnownTeacherKeys = new Set<string>();
  for (const c of previousSnap.classes || []) {
    if (c.mainTeacherKey) prevKnownTeacherKeys.add(c.mainTeacherKey);
  }
  for (const item of previousSnap.items || []) {
    if (item.responsibleTeacherKey) {
      prevKnownTeacherKeys.add(item.responsibleTeacherKey);
    }
  }

  // Mutable per-instructor accumulator
  const instructorMap = new Map<string, AdminDeltaInstructorItem>();
  const ensureInstructor = (params: {
    teacherKey: string;
    lmsTeacherId: string | null;
    instructorName: string;
    identityStatus?: AdminTeacherIdentityStatus;
  }): AdminDeltaInstructorItem => {
    const key = params.teacherKey || "unassigned";
    let existing = instructorMap.get(key);
    if (!existing) {
      existing = {
        teacherKey: key,
        lmsTeacherId: params.lmsTeacherId ?? null,
        instructorName: params.instructorName || "Chưa phân công GV",
        ...(params.identityStatus ? { identityStatus: params.identityStatus } : {}),
        isNewTeacher: key !== "unassigned" && !prevKnownTeacherKeys.has(key),
        previousIssueCount: 0,
        currentIssueCount: 0,
        resolvedIssuesCount: 0,
        newIssuesCount: 0,
        netIssueDelta: 0,
        reassignedInCount: 0,
        reassignedOutCount: 0,
        unverifiedExcludedCount: 0,
        byChannelDelta: {},
      };
      instructorMap.set(key, existing);
    } else {
      if (!existing.lmsTeacherId && params.lmsTeacherId) {
        existing.lmsTeacherId = params.lmsTeacherId;
      }
      if (params.instructorName && existing.instructorName === "Chưa phân công GV") {
        existing.instructorName = params.instructorName;
      }
      if (params.identityStatus) {
        existing.identityStatus = params.identityStatus;
      }
    }
    return existing;
  };

  // Count raw total open issues per instructor in previousSnap & currentSnap
  for (const item of previousSnap.items || []) {
    const inst = ensureInstructor({
      teacherKey: item.responsibleTeacherKey,
      lmsTeacherId: item.responsibleTeacherId,
      instructorName: item.responsibleTeacherName,
      identityStatus: item.identityStatus,
    });
    inst.previousIssueCount += 1;
  }
  for (const item of currentSnap.items || []) {
    const inst = ensureInstructor({
      teacherKey: item.responsibleTeacherKey,
      lmsTeacherId: item.responsibleTeacherId,
      instructorName: item.responsibleTeacherName,
      identityStatus: item.identityStatus,
    });
    inst.currentIssueCount += 1;
  }

  // Index issues on common classes by issueKey
  const prevCommonItems = new Map<string, AdminSnapshotIssueItem>();
  for (const item of previousSnap.items || []) {
    const cKey = getSnapshotClassKey(item);
    if (!commonClassKeys.has(cKey)) continue;
    prevCommonItems.set(item.issueKey, item);
  }
  const currCommonItems = new Map<string, AdminSnapshotIssueItem>();
  for (const item of currentSnap.items || []) {
    const cKey = getSnapshotClassKey(item);
    if (!commonClassKeys.has(cKey)) continue;
    currCommonItems.set(item.issueKey, item);
  }

  const allCommonIssueKeys = new Set<string>([
    ...prevCommonItems.keys(),
    ...currCommonItems.keys(),
  ]);

  let resolvedIssuesCount = 0;
  let newIssuesCount = 0;
  let sessionRolloverExcludedCount = 0;
  const sessionRolloverClassesSet = new Set<string>();
  const byChannelDelta: Partial<Record<AdminReportIssueChannel, number>> = {};
  const reassignedTeachers: AdminDeltaReassignedTeacherEntry[] = [];
  const unverifiedChangesMap = new Map<string, AdminDeltaUnverifiedSourceChange>();

  // Comparable, verified, same-teacher, non-rollover issue sets on common classes (drives kpisDelta!)
  const comparablePrevItems: AdminSnapshotIssueItem[] = [];
  const comparableCurrItems: AdminSnapshotIssueItem[] = [];

  const recordUnverifiedChange = (entry: {
    source: string;
    channel: AdminReportIssueChannel;
    classCode: string;
    previousVerified: boolean;
    currentVerified: boolean;
    affectedDelta: number;
    reason: string;
  }) => {
    const mapKey = `${entry.classCode}::${entry.channel}`;
    const existing = unverifiedChangesMap.get(mapKey);
    if (existing) {
      existing.affectedPreviousIssueCount += entry.affectedDelta;
    } else {
      unverifiedChangesMap.set(mapKey, {
        source: entry.source,
        channel: entry.channel,
        classCode: entry.classCode,
        previousVerified: entry.previousVerified,
        currentVerified: entry.currentVerified,
        affectedPreviousIssueCount: entry.affectedDelta,
        reason: entry.reason,
      });
    }
  };

  // Detect class-level verification flips even when no issue item existed on one side
  const classMonitorChannels: AdminReportIssueChannel[] = [
    "NX_ZALO_TEACHING",
    "NX_LMS",
    "BTVN_SYNC",
    "SPCK_UPLOAD",
    "SPCK_COMMENT",
  ];
  for (const cKey of commonClassKeys) {
    const prevCls = prevClassMap.get(cKey)!;
    const currCls = currClassMap.get(cKey)!;
    for (const ch of classMonitorChannels) {
      const prevCheck = isClassChannelSourceVerified(previousSnap, prevCls, ch);
      const currCheck = isClassChannelSourceVerified(currentSnap, currCls, ch);
      if (prevCheck.verified !== currCheck.verified) {
        recordUnverifiedChange({
          source: !currCheck.verified ? currCheck.source : prevCheck.source,
          channel: ch,
          classCode: currCls.classCode,
          previousVerified: prevCheck.verified,
          currentVerified: currCheck.verified,
          affectedDelta: 0,
          reason: !currCheck.verified ? currCheck.reason : prevCheck.reason,
        });
      }
    }
  }

  // Compare issue-by-issue strictly on common classes
  for (const issueKey of allCommonIssueKeys) {
    const prevItem = prevCommonItems.get(issueKey);
    const currItem = currCommonItems.get(issueKey);
    const sample = currItem || prevItem!;
    const cKey = getSnapshotClassKey(sample);
    const prevCls = prevClassMap.get(cKey)!;
    const currCls = currClassMap.get(cKey)!;

    const prevSourceCheck = isClassChannelSourceVerified(
      previousSnap,
      prevCls,
      sample.channel
    );
    const currSourceCheck = isClassChannelSourceVerified(
      currentSnap,
      currCls,
      sample.channel
    );
    const prevItemFlag = (prevItem as Partial<AdminBuiltSnapshotIssueItem> | undefined)
      ?.verified;
    const currItemFlag = (currItem as Partial<AdminBuiltSnapshotIssueItem> | undefined)
      ?.verified;
    const prevVerified = prevSourceCheck.verified && prevItemFlag !== false;
    const currVerified = currSourceCheck.verified && currItemFlag !== false;

    // If source was unverified on EITHER snapshot, do NOT count as resolved/new!
    if (!prevVerified || !currVerified) {
      recordUnverifiedChange({
        source: !currVerified ? currSourceCheck.source : prevSourceCheck.source,
        channel: sample.channel,
        classCode: currCls.classCode,
        previousVerified: prevVerified,
        currentVerified: currVerified,
        affectedDelta: prevItem ? 1 : 0,
        reason:
          (!currVerified ? currSourceCheck.reason : prevSourceCheck.reason) ||
          "SOURCE_VERIFICATION_CHANGED",
      });
      if (prevItem) {
        const inst = ensureInstructor({
          teacherKey: prevItem.responsibleTeacherKey,
          lmsTeacherId: prevItem.responsibleTeacherId,
          instructorName: prevItem.responsibleTeacherName,
          identityStatus: prevItem.identityStatus,
        });
        inst.unverifiedExcludedCount += 1;
      }
      if (
        currItem &&
        (!prevItem || currItem.responsibleTeacherKey !== prevItem.responsibleTeacherKey)
      ) {
        const inst = ensureInstructor({
          teacherKey: currItem.responsibleTeacherKey,
          lmsTeacherId: currItem.responsibleTeacherId,
          instructorName: currItem.responsibleTeacherName,
          identityStatus: currItem.identityStatus,
        });
        inst.unverifiedExcludedCount += 1;
      }
      continue;
    }

    // P1-2: Weekly session-window rollover guard!
    // If `evaluatedSessionNumber` changed (e.g. S5 -> S6), a prior-session weekly-ops item disappearing
    // does NOT prove S5 was fixed — exclude from resolvedIssuesCount, byChannelDelta, byInstructor & kpisDelta!
    const isWeeklyWindowRollover =
      WEEKLY_WINDOW_ROLLOVER_CHANNELS.has(sample.channel) &&
      Number(currCls.evaluatedSessionNumber || 0) !==
        Number(prevCls.evaluatedSessionNumber || 0);

    if (isWeeklyWindowRollover && prevItem && !currItem) {
      sessionRolloverClassesSet.add(currCls.classCode);
      sessionRolloverExcludedCount += 1;
      continue;
    }

    // Both sources verified on this common class!
    const classMainTeacherChanged =
      prevCls.mainTeacherKey !== currCls.mainTeacherKey;

    if (prevItem && currItem) {
      // Issue still open in both snapshots
      if (prevItem.responsibleTeacherKey !== currItem.responsibleTeacherKey) {
        // Teacher reassigned on the same open issue — NOT resolved and NOT new!
        reassignedTeachers.push({
          lmsClassId: currItem.lmsClassId,
          classCode: currItem.classCode,
          sessionNumber: currItem.sessionNumber,
          channel: currItem.channel,
          issueType: currItem.issueType,
          previousTeacherKey: prevItem.responsibleTeacherKey,
          previousTeacherName: prevItem.responsibleTeacherName,
          currentTeacherKey: currItem.responsibleTeacherKey,
          currentTeacherName: currItem.responsibleTeacherName,
          count: currItem.count,
        });
        const prevInst = ensureInstructor({
          teacherKey: prevItem.responsibleTeacherKey,
          lmsTeacherId: prevItem.responsibleTeacherId,
          instructorName: prevItem.responsibleTeacherName,
          identityStatus: prevItem.identityStatus,
        });
        prevInst.reassignedOutCount += 1;
        const currInst = ensureInstructor({
          teacherKey: currItem.responsibleTeacherKey,
          lmsTeacherId: currItem.responsibleTeacherId,
          instructorName: currItem.responsibleTeacherName,
          identityStatus: currItem.identityStatus,
        });
        currInst.reassignedInCount += 1;
      } else {
        // Same teacher, still open on verified comparable common class
        comparablePrevItems.push(prevItem);
        comparableCurrItems.push(currItem);
      }
      continue;
    }

    if (prevItem && !currItem) {
      // Disappeared in currentSnap: verify class main teacher wasn't reassigned away from prevItem's teacher
      if (
        classMainTeacherChanged &&
        prevItem.responsibleTeacherKey === prevCls.mainTeacherKey
      ) {
        reassignedTeachers.push({
          lmsClassId: prevItem.lmsClassId,
          classCode: prevItem.classCode,
          sessionNumber: prevItem.sessionNumber,
          channel: prevItem.channel,
          issueType: prevItem.issueType,
          previousTeacherKey: prevItem.responsibleTeacherKey,
          previousTeacherName: prevItem.responsibleTeacherName,
          currentTeacherKey: currCls.mainTeacherKey,
          currentTeacherName: currCls.mainTeacherName,
          count: prevItem.count,
        });
        const prevInst = ensureInstructor({
          teacherKey: prevItem.responsibleTeacherKey,
          lmsTeacherId: prevItem.responsibleTeacherId,
          instructorName: prevItem.responsibleTeacherName,
          identityStatus: prevItem.identityStatus,
        });
        prevInst.reassignedOutCount += 1;
        continue;
      }

      // Genuinely resolved by same responsible teacher on verified common class!
      comparablePrevItems.push(prevItem);
      resolvedIssuesCount += 1;
      byChannelDelta[prevItem.channel] =
        (byChannelDelta[prevItem.channel] || 0) - 1;
      const inst = ensureInstructor({
        teacherKey: prevItem.responsibleTeacherKey,
        lmsTeacherId: prevItem.responsibleTeacherId,
        instructorName: prevItem.responsibleTeacherName,
        identityStatus: prevItem.identityStatus,
      });
      inst.resolvedIssuesCount += 1;
      inst.netIssueDelta -= 1;
      if (inst.byChannelDelta) {
        inst.byChannelDelta[prevItem.channel] =
          (inst.byChannelDelta[prevItem.channel] || 0) - 1;
      }
      continue;
    }

    if (!prevItem && currItem) {
      // Newly appeared in currentSnap: check if class main teacher was reassigned to currItem's teacher
      if (
        classMainTeacherChanged &&
        currItem.responsibleTeacherKey === currCls.mainTeacherKey
      ) {
        reassignedTeachers.push({
          lmsClassId: currItem.lmsClassId,
          classCode: currItem.classCode,
          sessionNumber: currItem.sessionNumber,
          channel: currItem.channel,
          issueType: currItem.issueType,
          previousTeacherKey: prevCls.mainTeacherKey,
          previousTeacherName: prevCls.mainTeacherName,
          currentTeacherKey: currItem.responsibleTeacherKey,
          currentTeacherName: currItem.responsibleTeacherName,
          count: currItem.count,
        });
        const currInst = ensureInstructor({
          teacherKey: currItem.responsibleTeacherKey,
          lmsTeacherId: currItem.responsibleTeacherId,
          instructorName: currItem.responsibleTeacherName,
          identityStatus: currItem.identityStatus,
        });
        currInst.reassignedInCount += 1;
        continue;
      }

      // Genuine new issue for same responsible teacher on verified common class!
      comparableCurrItems.push(currItem);
      newIssuesCount += 1;
      byChannelDelta[currItem.channel] =
        (byChannelDelta[currItem.channel] || 0) + 1;
      const inst = ensureInstructor({
        teacherKey: currItem.responsibleTeacherKey,
        lmsTeacherId: currItem.responsibleTeacherId,
        instructorName: currItem.responsibleTeacherName,
        identityStatus: currItem.identityStatus,
      });
      inst.newIssuesCount += 1;
      inst.netIssueDelta += 1;
      if (inst.byChannelDelta) {
        inst.byChannelDelta[currItem.channel] =
          (inst.byChannelDelta[currItem.channel] || 0) + 1;
      }
    }
  }

  const unverifiedSourceChanges = Array.from(unverifiedChangesMap.values()).sort(
    (a, b) =>
      `${a.classCode || ""}::${a.channel || ""}`.localeCompare(
        `${b.classCode || ""}::${b.channel || ""}`
      )
  );

  reassignedTeachers.sort((a, b) =>
    `${a.classCode}::${a.sessionNumber}::${a.channel}`.localeCompare(
      `${b.classCode}::${b.sessionNumber}::${b.channel}`
    )
  );

  const sessionRolloverClasses = Array.from(sessionRolloverClassesSet).sort((a, b) =>
    a.localeCompare(b)
  );

  const byInstructor = Array.from(instructorMap.values()).sort((a, b) => {
    const absA = Math.abs(a.netIssueDelta) + a.currentIssueCount;
    const absB = Math.abs(b.netIssueDelta) + b.currentIssueCount;
    if (absB !== absA) return absB - absA;
    return a.instructorName.localeCompare(b.instructorName, "vi");
  });

  // P1-2: Compute kpisDelta STRICTLY over verified comparable common classes
  // (excluding new/removed classes, unverified flips, teacher reassignments, and weekly rollovers).
  let prevCommonRunning = 0;
  let currCommonRunning = 0;
  let prevCommonCoding = 0;
  let currCommonCoding = 0;
  let prevCommonRobotics = 0;
  let currCommonRobotics = 0;
  let prevCommonGt9 = 0;
  let currCommonGt9 = 0;
  let prevCommonUnverifiedBcnb = 0;
  let currCommonUnverifiedBcnb = 0;
  let prevCommonBtvnEarly = 0;
  let currCommonBtvnEarly = 0;
  let prevCommonBtvnInsuff = 0;
  let currCommonBtvnInsuff = 0;

  const prevCommonTeacherStatus = new Map<string, AdminTeacherIdentityStatus>();
  const currCommonTeacherStatus = new Map<string, AdminTeacherIdentityStatus>();
  const trackMapStatus = (
    map: Map<string, AdminTeacherIdentityStatus>,
    key: string,
    status: AdminTeacherIdentityStatus | undefined
  ) => {
    if (!key || key === "unassigned" || !status) return;
    const existing = map.get(key);
    if (existing === "CONFLICT_REVIEW") return;
    if (status === "CONFLICT_REVIEW") {
      map.set(key, "CONFLICT_REVIEW");
      return;
    }
    if (existing === "NEEDS_FIRST_CONFIRM") return;
    map.set(key, status);
  };

  for (const cKey of commonClassKeys) {
    const prevCls = prevClassMap.get(cKey)!;
    const currCls = currClassMap.get(cKey)!;

    if (isRunningClassStatus(prevCls.status)) prevCommonRunning++;
    if (isRunningClassStatus(currCls.status)) currCommonRunning++;

    if (prevCls.blockType === "ROBOTICS") prevCommonRobotics++;
    else prevCommonCoding++;
    if (currCls.blockType === "ROBOTICS") currCommonRobotics++;
    else currCommonCoding++;

    if (Number(prevCls.currentSessionNumber || 0) >= 10) prevCommonGt9++;
    if (Number(currCls.currentSessionNumber || 0) >= 10) currCommonGt9++;

    if (
      !prevCls.bcnbWeekVerified ||
      prevCls.zaloChannelState === "UNVERIFIED" ||
      prevCls.lmsChannelState === "UNVERIFIED"
    ) {
      prevCommonUnverifiedBcnb++;
    }
    if (
      !currCls.bcnbWeekVerified ||
      currCls.zaloChannelState === "UNVERIFIED" ||
      currCls.lmsChannelState === "UNVERIFIED"
    ) {
      currCommonUnverifiedBcnb++;
    }

    if (prevCls.btvnSyncSeverity === "EARLY_MONITOR") prevCommonBtvnEarly++;
    if (currCls.btvnSyncSeverity === "EARLY_MONITOR") currCommonBtvnEarly++;

    if (prevCls.btvnSyncSeverity === "INSUFFICIENT_DATA") prevCommonBtvnInsuff++;
    if (currCls.btvnSyncSeverity === "INSUFFICIENT_DATA") currCommonBtvnInsuff++;

    trackMapStatus(
      prevCommonTeacherStatus,
      prevCls.mainTeacherKey,
      prevCls.mainTeacherIdentityStatus
    );
    trackMapStatus(
      currCommonTeacherStatus,
      currCls.mainTeacherKey,
      currCls.mainTeacherIdentityStatus
    );
  }

  const countClassesWithChannels = (
    items: AdminSnapshotIssueItem[],
    channels: Set<AdminReportIssueChannel>
  ): number => {
    const classKeys = new Set<string>();
    for (const item of items) {
      if (channels.has(item.channel)) {
        classKeys.add(getSnapshotClassKey(item));
      }
    }
    return classKeys.size;
  };

  const sumItemCountForChannel = (
    items: AdminSnapshotIssueItem[],
    channel: AdminReportIssueChannel
  ): number => {
    let total = 0;
    for (const item of items) {
      if (item.channel === channel) {
        total += Math.max(0, Number(item.count || 0));
      }
    }
    return total;
  };

  for (const item of comparablePrevItems) {
    trackMapStatus(
      prevCommonTeacherStatus,
      item.responsibleTeacherKey,
      item.identityStatus
    );
  }
  for (const item of comparableCurrItems) {
    trackMapStatus(
      currCommonTeacherStatus,
      item.responsibleTeacherKey,
      item.identityStatus
    );
  }

  let prevCommonConflictTeachers = 0;
  let prevCommonNeedsConfirmTeachers = 0;
  for (const st of prevCommonTeacherStatus.values()) {
    if (st === "CONFLICT_REVIEW") prevCommonConflictTeachers++;
    else if (st === "NEEDS_FIRST_CONFIRM") prevCommonNeedsConfirmTeachers++;
  }
  let currCommonConflictTeachers = 0;
  let currCommonNeedsConfirmTeachers = 0;
  for (const st of currCommonTeacherStatus.values()) {
    if (st === "CONFLICT_REVIEW") currCommonConflictTeachers++;
    else if (st === "NEEDS_FIRST_CONFIRM") currCommonNeedsConfirmTeachers++;
  }

  const BTVN_ISSUE_CHANNELS = new Set<AdminReportIssueChannel>([
    "BTVN_UNGRADED",
    "BTVN_SYNC",
  ]);
  const SPCK_ISSUE_CHANNELS = new Set<AdminReportIssueChannel>([
    "SPCK_UPLOAD",
    "SPCK_COMMENT",
  ]);
  const MAKEUP_ISSUE_CHANNELS = new Set<AdminReportIssueChannel>(["MAKEUP_DEBT"]);

  const kpisDelta: AdminDeltaKpis = {
    totalClasses: 0,
    runningClasses: currCommonRunning - prevCommonRunning,
    codingClasses: currCommonCoding - prevCommonCoding,
    roboticsClasses: currCommonRobotics - prevCommonRobotics,
    weeklyOpsIssuesCount:
      countClassesWithChannels(comparableCurrItems, WEEKLY_OPS_CHANNELS) -
      countClassesWithChannels(comparablePrevItems, WEEKLY_OPS_CHANNELS),
    codingBtvnIssuesCount:
      countClassesWithChannels(comparableCurrItems, BTVN_ISSUE_CHANNELS) -
      countClassesWithChannels(comparablePrevItems, BTVN_ISSUE_CHANNELS),
    codingUngradedSubmissionsTotal:
      sumItemCountForChannel(comparableCurrItems, "BTVN_UNGRADED") -
      sumItemCountForChannel(comparablePrevItems, "BTVN_UNGRADED"),
    spckAuditIssuesCount:
      countClassesWithChannels(comparableCurrItems, SPCK_ISSUE_CHANNELS) -
      countClassesWithChannels(comparablePrevItems, SPCK_ISSUE_CHANNELS),
    gt9ClassesTotal: currCommonGt9 - prevCommonGt9,
    gt9MissingTasksCount: Number(byChannelDelta.SPCK_TASKS || 0),
    earlyWarningsTotal:
      sumItemCountForChannel(comparableCurrItems, "MAKEUP_DEBT") -
      sumItemCountForChannel(comparablePrevItems, "MAKEUP_DEBT"),
    rosterMismatchClassesCount: 0,
    makeupDebtClassesCount:
      countClassesWithChannels(comparableCurrItems, MAKEUP_ISSUE_CHANNELS) -
      countClassesWithChannels(comparablePrevItems, MAKEUP_ISSUE_CHANNELS),
    zaloOverdueIssuesCount: Number(byChannelDelta.NX_ZALO_TEACHING || 0),
    lmsOverdueIssuesCount: Number(byChannelDelta.NX_LMS || 0),
    unverifiedBcnbClassesCount:
      currCommonUnverifiedBcnb - prevCommonUnverifiedBcnb,
    btvnEarlyMonitorClassesCount:
      currCommonBtvnEarly - prevCommonBtvnEarly,
    btvnInsufficientDataClassesCount:
      currCommonBtvnInsuff - prevCommonBtvnInsuff,
    conflictReviewTeachersCount:
      currCommonConflictTeachers - prevCommonConflictTeachers,
    needsConfirmTeachersCount:
      currCommonNeedsConfirmTeachers - prevCommonNeedsConfirmTeachers,
  };

  return {
    comparable: true,
    incomparableReason: null,
    currentSnapshotId: currentSnap.snapshotId,
    previousSnapshotId: previousSnap.snapshotId,
    currentCreatedAt: currentSnap.createdAt,
    previousCreatedAt: previousSnap.createdAt,
    centerCode: currCenter,
    ruleVersion: currRule,
    scanIncludeMakeup: Boolean(currentSnap.scanIncludeMakeup),
    resolvedIssuesCount,
    newIssuesCount,
    netIssueDelta: newIssuesCount - resolvedIssuesCount,
    newClasses,
    removedClasses,
    reassignedTeachers,
    unverifiedSourceChanges,
    sessionRolloverClasses,
    sessionRolloverExcludedCount,
    byChannelDelta,
    byInstructor,
    kpisDelta,
  };
}

/**
 * OWASP CSV Injection defense:
 * - Prefixes a single quote `'` whenever the raw string OR leading whitespace/control/zero-width-trimmed
 *   string starts with `=`, `+`, `-`, `@`, `\t`, `\r`, or fullwidth variants (`＝`, `＋`, `－`, `＠`).
 * - Escapes internal double quotes as `""`.
 * - Wraps the cell in `"..."` whenever it contains `,`, `"`, `\n`, `\r`, or was formula-prefixed.
 */
export function sanitizeCsvCellOwasp(value: unknown): string {
  if (value === null || value === undefined) return "";
  const raw = String(value);
  if (raw.length === 0) return "";

  const trimmedLeading = raw.replace(OWASP_LEADING_STRIP_REGEX, "");
  const isFormulaRisk =
    OWASP_FORMULA_START_RAW_REGEX.test(raw) ||
    OWASP_FORMULA_START_TRIMMED_REGEX.test(trimmedLeading);

  const safe = isFormulaRisk ? `'${raw}` : raw;
  const escaped = safe.replace(/"/g, '""');
  const needsQuotes = isFormulaRisk || /[",\n\r]/.test(safe);
  return needsQuotes ? `"${escaped}"` : escaped;
}

/**
 * Builds a clean, UTF-8 BOM, OWASP-safe CSV directly from an immutable snapshot.
 * Strictly exports ONLY the 4 public fields (v2.2):
 *   `Mã lớp`, `Buổi`, `Loại việc`, `Số lượng`
 * Contains ZERO student names, ZERO raw notes, ZERO raw emails, and ZERO legacy Zalo copy strings.
 */
export function buildAdminSnapshotCsv(
  snapshot: AdminImmutableSnapshotDto
): AdminSnapshotCsvResult {
  const safeCenter =
    String(snapshot.centerCode || "CENTER")
      .trim()
      .toUpperCase()
      .replace(/[^A-Z0-9_-]/g, "_") || "CENTER";

  const rawDate = String(snapshot.createdAt || new Date().toISOString())
    .trim()
    .slice(0, 19)
    .replace(/[^0-9]/g, "")
    .slice(0, 14);
  const safeDateTag = rawDate || "snapshot";
  const filename = `admin-report-${safeCenter}-${safeDateTag}.csv`;

  const headerRow = ["Mã lớp", "Buổi", "Loại việc", "Số lượng"]
    .map((h) => sanitizeCsvCellOwasp(h))
    .join(",");

  const sortedItems = [...(snapshot.items || [])].sort((a, b) => {
    const cCmp = String(a.classCode || "").localeCompare(
      String(b.classCode || "")
    );
    if (cCmp !== 0) return cCmp;
    const sCmp = Number(a.sessionNumber || 0) - Number(b.sessionNumber || 0);
    if (sCmp !== 0) return sCmp;
    const chCmp = String(a.channel || "").localeCompare(String(b.channel || ""));
    if (chCmp !== 0) return chCmp;
    return String(a.issueType || "").localeCompare(String(b.issueType || ""));
  });

  const dataRows = sortedItems.map((item) => {
    const classCodeCell = sanitizeCsvCellOwasp(
      String(item.classCode || "")
        .trim()
        .toUpperCase()
    );
    const sessionNum = Math.floor(Number(item.sessionNumber || 0));
    const sessionCell = sanitizeCsvCellOwasp(sessionNum > 0 ? sessionNum : "");
    // Strictly map via static whitelist — never pass arbitrary free-form notes or PII!
    const publicLabel = formatPublicIssueChannelLabel(
      item.channel,
      item.issueType
    );
    const issueLabelCell = sanitizeCsvCellOwasp(publicLabel);
    const countNum = Math.max(0, Math.floor(Number(item.count || 0)));
    const countCell = sanitizeCsvCellOwasp(countNum);

    return `${classCodeCell},${sessionCell},${issueLabelCell},${countCell}`;
  });

  const lines = [headerRow, ...dataRows];
  const contentUtf8Bom = `\uFEFF${lines.join("\r\n")}\r\n`;

  return {
    filename,
    contentUtf8Bom,
    rowCount: dataRows.length,
  };
}
