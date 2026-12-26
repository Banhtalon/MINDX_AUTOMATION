import type {
  AdminBtvnSyncSeverity,
  AdminClassRowDto,
  AdminDeltaInstructorItem,
  AdminDeltaReportDto,
  AdminEarlyWarningItem,
  AdminInstructorSummaryDto,
  AdminReportIssueChannel,
  AdminTeachingChannelState,
} from "@/lib/admin-center/admin-types";

export type AdminTabKey = "weekly" | "btvn" | "spck" | "gt9" | "instructors";
export type AdminBlockFilter = "ALL" | "CODING" | "ROBOTICS";
export type AdminMilestoneFilter = "ALL" | "GT9" | "SPCK_STAGE";

export interface AdminFilterState {
  blockFilter: AdminBlockFilter;
  instructorFilter: string;
  onlyIssues: boolean;
  milestoneFilter: AdminMilestoneFilter;
  searchQuery: string;
}

export function resolveAdminBcnbVerified(cls: AdminClassRowDto): boolean {
  if (cls.weeklyOps?.bcnbWeekVerified !== undefined) {
    return Boolean(cls.weeklyOps.bcnbWeekVerified);
  }
  if (cls.bcnbWeekVerified !== undefined) {
    return Boolean(cls.bcnbWeekVerified);
  }
  return true;
}

export function resolveAdminChannelState(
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

export function isAdminChannelOverdue(
  explicitState: AdminTeachingChannelState | undefined,
  legacyLateOrMissing: boolean,
  bcnbVerified: boolean
): boolean {
  return (
    resolveAdminChannelState(explicitState, legacyLateOrMissing, bcnbVerified) ===
    "OVERDUE"
  );
}

export function resolveAdminBtvnSyncSeverity(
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

export function hasWeeklyOpsIssue(cls: AdminClassRowDto): boolean {
  const w = cls.weeklyOps;
  const bcnbVerified = resolveAdminBcnbVerified(cls);
  const zaloOverdue = isAdminChannelOverdue(
    w.zaloChannelState,
    w.isZaloLateOrMissing,
    bcnbVerified
  );
  const lmsOverdue = isAdminChannelOverdue(
    w.lmsChannelState,
    w.isLmsLateOrMissing,
    bcnbVerified
  );
  return (
    w.attendanceStatus === "NOT_MARKED" ||
    w.attendanceStatus === "PARTIAL" ||
    (w.evaluatedSessionNumber > 0 && !w.hasSummaryAndHomework) ||
    w.missingCommentStudentNames.length > 0 ||
    zaloOverdue ||
    lmsOverdue ||
    Boolean(
      w.checkpointAlert &&
        !w.checkpointAlert.isMakeupPendingOnly &&
        w.checkpointAlert.missingScoreCount > 0
    )
  );
}

export function hasCodingBtvnIssue(cls: AdminClassRowDto): boolean {
  if (cls.blockType !== "CODING" || !cls.btvnSummary.applicable) return false;
  const severity = resolveAdminBtvnSyncSeverity(cls);
  const hasUrgentSyncIssue =
    severity === "OUT_OF_SYNC" ||
    severity === "INSUFFICIENT_DATA" ||
    (severity !== "EARLY_MONITOR" && cls.btvnSummary.isOutOfSyncWithTeaching);
  return (
    cls.btvnSummary.ungradedCellsCount > 0 ||
    cls.btvnSummary.lowSubmissionWarning ||
    hasUrgentSyncIssue ||
    cls.btvnSyncStatus === "FAILED"
  );
}

export function hasSpckAuditIssue(cls: AdminClassRowDto): boolean {
  if (!cls.spckAudit.applicable) return false;
  if (cls.spckAudit.dataUnavailable) {
    return cls.spckAudit.session14FinalEval.missingEvalStudents.length > 0;
  }
  return (
    cls.spckAudit.totalMissingUploads > 0 ||
    cls.spckAudit.totalMissingMediaOrLinks > 0 ||
    cls.spckAudit.totalMissingTeacherComments > 0 ||
    cls.spckAudit.session14FinalEval.missingEvalStudents.length > 0
  );
}

export function hasGt9TaskIssue(cls: AdminClassRowDto): boolean {
  return cls.spckTasks.eligibleGt9 && cls.spckTasks.taskStatus !== "READY";
}

export function hasAnyClassIssue(
  cls: AdminClassRowDto,
  activeTab?: AdminTabKey
): boolean {
  if (activeTab === "weekly") return hasWeeklyOpsIssue(cls);
  if (activeTab === "btvn") return hasCodingBtvnIssue(cls);
  if (activeTab === "spck") return hasSpckAuditIssue(cls);
  if (activeTab === "gt9") return hasGt9TaskIssue(cls);
  return (
    hasWeeklyOpsIssue(cls) ||
    hasCodingBtvnIssue(cls) ||
    hasSpckAuditIssue(cls) ||
    hasGt9TaskIssue(cls) ||
    cls.earlyWarnings.length > 0
  );
}

function normalizeDisplayNameKeepTones(raw?: string | null): string {
  return String(raw || "")
    .normalize("NFC")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
}

export function formatAdminShortTimestamp(iso?: string | null): string {
  const clean = String(iso || "").trim();
  if (!clean) return "";
  return clean.slice(0, 16).replace("T", " ");
}

export function sumAdminDeltaChannels(
  deltaReport: AdminDeltaReportDto | null | undefined,
  channels: readonly AdminReportIssueChannel[]
): number | null {
  if (!deltaReport || !deltaReport.comparable) return null;
  let total = 0;
  for (const ch of channels) {
    total += Number(deltaReport.byChannelDelta?.[ch] ?? 0);
  }
  return total;
}

export function findAdminInstructorDelta(
  deltaReport: AdminDeltaReportDto | null | undefined,
  inst: AdminInstructorSummaryDto
): AdminDeltaInstructorItem | null {
  if (
    !deltaReport ||
    !deltaReport.comparable ||
    !Array.isArray(deltaReport.byInstructor) ||
    deltaReport.byInstructor.length === 0
  ) {
    return null;
  }

  const targetKey = String(inst.teacherKey || "").trim();
  if (targetKey) {
    const byKey = deltaReport.byInstructor.find(
      (item) => String(item.teacherKey || "").trim() === targetKey
    );
    if (byKey) return byKey;
  }

  const targetId = String(inst.lmsTeacherId || "").trim();
  if (targetId) {
    const byId = deltaReport.byInstructor.find(
      (item) => String(item.lmsTeacherId || "").trim() === targetId
    );
    if (byId) return byId;
  }

  const targetNameTones = normalizeDisplayNameKeepTones(
    inst.exactNameTones || inst.instructorName
  );
  if (targetNameTones) {
    const byName = deltaReport.byInstructor.find(
      (item) =>
        normalizeDisplayNameKeepTones(item.instructorName) === targetNameTones
    );
    if (byName) return byName;
  }

  return null;
}

export function getTeacherConfirmBusyKey(
  exactNameTones: string,
  lmsTeacherId: string
): string {
  return `${normalizeDisplayNameKeepTones(exactNameTones)}::${String(
    lmsTeacherId || ""
  ).trim()}`;
}

export function formatSafeMaskedEmail(rawMasked?: string | null): string {
  const clean = String(rawMasked || "").trim();
  if (!clean || !clean.includes("@")) return "";
  if (clean.includes("*")) return clean;
  const atIdx = clean.indexOf("@");
  const local = clean.slice(0, atIdx);
  const domain = clean.slice(atIdx + 1);
  if (!local || !domain) return "";
  if (local.length <= 1) return `*@${domain}`;
  if (local.length === 2) return `${local[0]}*@${domain}`;
  return `${local.slice(0, 2)}***@${domain}`;
}

export function filterAdminClasses(
  classes: AdminClassRowDto[],
  filters: AdminFilterState,
  activeTab?: AdminTabKey
): AdminClassRowDto[] {
  const q = filters.searchQuery.trim().toLowerCase();
  const instFilter = normalizeDisplayNameKeepTones(filters.instructorFilter);

  return classes.filter((cls) => {
    if (filters.blockFilter !== "ALL" && cls.blockType !== filters.blockFilter) {
      return false;
    }
    if (instFilter) {
      const mainLower = normalizeDisplayNameKeepTones(cls.mainTeacher);
      const taLower = normalizeDisplayNameKeepTones(cls.assistantTeacher);
      if (mainLower !== instFilter && taLower !== instFilter) {
        return false;
      }
    }
    if (filters.milestoneFilter === "GT9" && !cls.spckTasks.eligibleGt9) {
      return false;
    }
    if (filters.milestoneFilter === "SPCK_STAGE" && !cls.spckAudit.applicable) {
      return false;
    }
    if (filters.onlyIssues && !hasAnyClassIssue(cls, activeTab)) {
      return false;
    }
    if (q) {
      const haystack = [
        cls.classCode,
        cls.courseName,
        cls.mainTeacher,
        cls.assistantTeacher,
        cls.timeSlot,
        cls.specialEvent,
      ]
        .join(" ")
        .toLowerCase();
      if (!haystack.includes(q)) return false;
    }
    return true;
  });
}

export interface FlattenedAdminWarning extends AdminEarlyWarningItem {
  classCode: string;
  mainTeacher: string;
}

export function flattenEarlyWarnings(
  classes: AdminClassRowDto[]
): FlattenedAdminWarning[] {
  const out: FlattenedAdminWarning[] = [];
  for (const cls of classes) {
    for (const w of cls.earlyWarnings) {
      out.push({
        ...w,
        classCode: cls.classCode,
        mainTeacher: cls.mainTeacher || "Chưa rõ GV",
      });
    }
  }
  return out;
}

export function splitAdminEarlyWarnings(warnings: FlattenedAdminWarning[]): {
  studentWarnings: FlattenedAdminWarning[];
  rosterMismatchWarnings: FlattenedAdminWarning[];
} {
  const studentWarnings: FlattenedAdminWarning[] = [];
  const rosterMismatchWarnings: FlattenedAdminWarning[] = [];
  for (const w of warnings) {
    if (w.type === "ROSTER_MISMATCH") {
      rosterMismatchWarnings.push(w);
    } else {
      studentWarnings.push(w);
    }
  }
  return { studentWarnings, rosterMismatchWarnings };
}

const DEFAULT_TEACHING_ORIGIN = "https://teachingmindx.top";

export function resolveSafeTeachingOrigin(baseOrigin?: string | null): string {
  const raw = String(baseOrigin || "").trim();
  if (!raw) return DEFAULT_TEACHING_ORIGIN;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return DEFAULT_TEACHING_ORIGIN;
    }
    return parsed.origin.replace(/\/+$/, "");
  } catch {
    return DEFAULT_TEACHING_ORIGIN;
  }
}

function parseStrictCalendarDateUtc(
  rawDate?: string | null
): { year: number; month: number; day: number } | null {
  const clean = String(rawDate || "").trim();
  if (!clean) return null;

  let year = 0;
  let month = 0;
  let day = 0;

  const dmyMatch = clean.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (dmyMatch) {
    day = Number.parseInt(dmyMatch[1], 10);
    month = Number.parseInt(dmyMatch[2], 10);
    year = Number.parseInt(dmyMatch[3], 10);
  } else {
    const ymdMatch = clean.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
    if (!ymdMatch) return null;
    year = Number.parseInt(ymdMatch[1], 10);
    month = Number.parseInt(ymdMatch[2], 10);
    day = Number.parseInt(ymdMatch[3], 10);
  }

  if (year < 2000 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) {
    return null;
  }
  const dt = new Date(Date.UTC(year, month - 1, day));
  if (
    dt.getUTCFullYear() !== year ||
    dt.getUTCMonth() !== month - 1 ||
    dt.getUTCDate() !== day
  ) {
    return null;
  }
  return { year, month, day };
}

export function buildTeachingCheckNhanXetUrl(
  baseOrigin?: string | null,
  sessionDateStr?: string | null
): string {
  const origin = resolveSafeTeachingOrigin(baseOrigin);
  const parsed = parseStrictCalendarDateUtc(sessionDateStr);
  if (!parsed) {
    return `${origin}/check_nhanxet.php`;
  }
  const thursday = new Date(Date.UTC(parsed.year, parsed.month - 1, parsed.day));
  const dayNum = thursday.getUTCDay() || 7; // Mon=1 .. Sun=7
  thursday.setUTCDate(thursday.getUTCDate() + 4 - dayNum);
  const isoYear = thursday.getUTCFullYear();
  const yearStart = new Date(Date.UTC(isoYear, 0, 1));
  const isoWeek = Math.ceil(
    ((thursday.getTime() - yearStart.getTime()) / 86400000 + 1) / 7
  );
  return `${origin}/check_nhanxet.php?week=${isoWeek}&year=${isoYear}`;
}
