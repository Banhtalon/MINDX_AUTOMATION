import crypto from "node:crypto";
import {
  classSessionRepo,
  classroomSessionLogRepo,
  getDb,
  parseFeedbackVersionMeta,
  session14EvalRepo,
  sessionFeedbackRepo,
  type ClassroomSessionLogRecord,
  type ClassroomSessionLogUpsertInput,
} from "@/lib/db/sqlite";
import {
  findLessonInSyllabus,
  getClassSyllabusOverrides,
  getCoursesSyllabus,
  isTopicFromUnverifiedSyllabus,
  isUnverifiedSyllabusPlaceholderText,
} from "@/lib/db/json-config";
import { listClasses, listStudents } from "@/lib/classes/class-directory";
import {
  CLASSROOM_ISSUE_ITEMS,
  CLASSROOM_PRAISE_ITEMS,
  applyAttendanceToggle,
  buildClassroomToCommentMapping,
  computeCourseAccumulationSummary,
  parseClassroomCountsRecord,
  reconcileTop3ClassMedals,
  type ClassroomAttendanceStatus,
  type ClassroomIssueKey,
  type ClassroomStoredPraiseKey,
  type ClassroomStudentState,
} from "./classroom-manager-helpers";

const VALID_CLASS_ID_REGEX = /^[A-Z0-9_-]{2,64}$/;
const STORED_PRAISE_KEYS: readonly ClassroomStoredPraiseKey[] = [
  "phat_bieu",
  "lam_tot",
  "huy_hieu",
  "huy_hieu_off",
];
const ISSUE_KEYS = CLASSROOM_ISSUE_ITEMS.map((i) => i.key) as readonly ClassroomIssueKey[];

export function parseValidatedClassId(raw: unknown): string | null {
  const normalized = String(raw ?? "").trim().toUpperCase();
  if (!normalized || !VALID_CLASS_ID_REGEX.test(normalized)) {
    return null;
  }
  return normalized;
}

export function parseValidatedSessionNumber(raw: unknown): number | null {
  if (raw === undefined || raw === null || raw === "") return null;
  const num = Number(raw);
  if (!Number.isInteger(num) || num < 1 || num > 14) {
    return null;
  }
  return num;
}

export function buildClassroomSessionsList(classId: string): Array<{
  sessionNumber: number;
  sessionId: string;
  topic: string;
  date: string;
}> {
  const dbSessions = classSessionRepo.findByClass(classId);
  const byNum = new Map<number, (typeof dbSessions)[number]>();
  for (const s of dbSessions) {
    const n = Number(s.sessionNumber);
    if (Number.isInteger(n) && n >= 1 && n <= 14 && !byNum.has(n)) {
      byNum.set(n, s);
    }
  }

  let syllabusList: ReturnType<typeof getCoursesSyllabus> = [];
  let classOverrides: Record<string, string> = {};
  try {
    syllabusList = typeof getCoursesSyllabus === "function" ? getCoursesSyllabus() || [] : [];
    classOverrides =
      typeof getClassSyllabusOverrides === "function" ? getClassSyllabusOverrides() || {} : {};
  } catch {
    syllabusList = [];
    classOverrides = {};
  }

  const out: Array<{ sessionNumber: number; sessionId: string; topic: string; date: string }> = [];
  for (let n = 1; n <= 14; n++) {
    const existing = byNum.get(n);
    const syllabusLesson = findLessonInSyllabus(classId, n);
    const rawExistingTopic = String(existing?.topic || "").trim();
    const rawExistingLmsTopic = String(existing?.lmsTopic || "").trim();
    const isUnverified = (val: string) =>
      Boolean(val) &&
      ((typeof isUnverifiedSyllabusPlaceholderText === "function" &&
        isUnverifiedSyllabusPlaceholderText(val)) ||
        (typeof isTopicFromUnverifiedSyllabus === "function" &&
          isTopicFromUnverifiedSyllabus({
            topic: val,
            classCode: classId,
            sessionNumber: n,
            syllabusList,
            classOverrides,
          })));
    const safeExistingTopic = !isUnverified(rawExistingTopic) ? rawExistingTopic : "";
    const safeExistingLmsTopic = !isUnverified(rawExistingLmsTopic) ? rawExistingLmsTopic : "";
    const topic =
      safeExistingTopic ||
      safeExistingLmsTopic ||
      syllabusLesson?.topic ||
      `Buổi học ${n}`;
    out.push({
      sessionNumber: n,
      sessionId: existing?.sessionId || `${classId}_SESS_${n}`,
      topic,
      date: existing?.date || "",
    });
  }
  return out;
}

export function validateAndNormalizeSaveItems(params: {
  classId: string;
  sessionNumber: number;
  sessionId: string;
  rawItems: unknown;
}):
  | { ok: true; upsertInputs: ClassroomSessionLogUpsertInput[]; statesByStudent: Map<string, ClassroomStudentState> }
  | { ok: false; error: string; rosterChanged?: boolean } {
  const { classId, sessionNumber, sessionId, rawItems } = params;
  if (!Array.isArray(rawItems) || rawItems.length === 0) {
    return { ok: false, error: "Danh sách 'items' phải là mảng không rỗng." };
  }

  const activeStudents = listStudents(classId, { activeOnly: true });
  const studentMap = new Map(activeStudents.map((s) => [s.studentId.trim(), s]));
  if (studentMap.size === 0) {
    return {
      ok: false,
      error: `Lớp ${classId} chưa có học viên đang theo học trong cơ sở dữ liệu.`,
    };
  }

  let allClassStudentIds: Set<string> | null = null;
  const upsertInputs: ClassroomSessionLogUpsertInput[] = [];
  const statesByStudent = new Map<string, ClassroomStudentState>();
  const seenStudents = new Set<string>();

  for (const rawItem of rawItems) {
    if (!rawItem || typeof rawItem !== "object" || Array.isArray(rawItem)) {
      return { ok: false, error: "Mỗi phần tử trong 'items' phải là đối tượng hợp lệ." };
    }
    const item = rawItem as Record<string, unknown>;
    const studentId = String(item.studentId ?? "").trim();
    if (!studentId || !studentMap.has(studentId)) {
      if (studentId) {
        if (!allClassStudentIds) {
          allClassStudentIds = new Set(
            listStudents(classId, { activeOnly: false }).map((s) => s.studentId.trim())
          );
        }
        if (allClassStudentIds.has(studentId)) {
          return {
            ok: false,
            rosterChanged: true,
            error: `Học viên '${studentId}' đã ngừng theo học trong lớp ${classId}. Vui lòng tải lại danh sách mới nhất.`,
          };
        }
      }
      return {
        ok: false,
        error: `Học viên '${studentId || "(trống)"}' không thuộc danh sách đang học của lớp ${classId}.`,
      };
    }
    if (seenStudents.has(studentId)) {
      return {
        ok: false,
        error: `Trùng lặp học viên '${studentId}' trong cùng một lần lưu.`,
      };
    }
    seenStudents.add(studentId);

    const rawAtt = String(item.attendanceStatus ?? "PRESENT").trim().toUpperCase();
    if (rawAtt !== "PRESENT" && rawAtt !== "LATE" && rawAtt !== "ABSENT") {
      return {
        ok: false,
        error: `Trạng thái điểm danh '${rawAtt}' của học viên '${studentId}' không hợp lệ.`,
      };
    }

    const starsRaw = item.stars === undefined ? 0 : item.stars;
    const medalsRaw = item.medals === undefined ? 0 : item.medals;
    if (
      typeof starsRaw !== "number" ||
      !Number.isInteger(starsRaw) ||
      starsRaw < 0 ||
      starsRaw > 999
    ) {
      return {
        ok: false,
        error: `Số sao của học viên '${studentId}' phải là số nguyên từ 0 đến 999.`,
      };
    }
    if (
      typeof medalsRaw !== "number" ||
      !Number.isInteger(medalsRaw) ||
      medalsRaw < 0 ||
      medalsRaw > 999
    ) {
      return {
        ok: false,
        error: `Số huy hiệu của học viên '${studentId}' phải là số nguyên từ 0 đến 999.`,
      };
    }

    const praiseCounts = parseClassroomCountsRecord(
      item.praiseCounts ?? item.praiseCountsJson ?? {},
      STORED_PRAISE_KEYS
    );
    const issueCounts = parseClassroomCountsRecord(
      item.issueCounts ?? item.issueCountsJson ?? {},
      ISSUE_KEYS
    );

    const baseState: ClassroomStudentState = {
      studentId,
      fullName: studentMap.get(studentId)!.fullName,
      attendanceStatus: rawAtt as ClassroomAttendanceStatus,
      stars: starsRaw,
      medals: medalsRaw,
      praiseCounts,
      issueCounts,
      teacherQuickNote: String(item.teacherQuickNote ?? "").slice(0, 1000),
    };

    const syncedState = applyAttendanceToggle(baseState, baseState.attendanceStatus);
    let expectedRowVer: number | undefined = undefined;
    if (item.expectedRowVer !== undefined && item.expectedRowVer !== null) {
      if (
        typeof item.expectedRowVer !== "number" ||
        !Number.isInteger(item.expectedRowVer) ||
        item.expectedRowVer < 0 ||
        item.expectedRowVer > 1_000_000
      ) {
        return {
          ok: false,
          error: `Phiên bản dòng (expectedRowVer) của học viên '${studentId}' phải là số nguyên không âm.`,
        };
      }
      expectedRowVer = item.expectedRowVer;
    }

    upsertInputs.push({
      classId,
      sessionNumber,
      sessionId,
      studentId,
      attendanceStatus: syncedState.attendanceStatus,
      stars: syncedState.stars,
      medals: syncedState.medals,
      praiseCountsJson: JSON.stringify(syncedState.praiseCounts),
      issueCountsJson: JSON.stringify(syncedState.issueCounts),
      teacherQuickNote: syncedState.teacherQuickNote,
      expectedRowVer,
    });
    statesByStudent.set(studentId, syncedState);
  }

  return { ok: true, upsertInputs, statesByStudent };
}

function hydrateSessionStudentRows(params: {
  activeStudents: Array<{ studentId: string; fullName: string }>;
  logByStudent: Map<string, ClassroomSessionLogRecord>;
  feedbackMap?: Map<string, { attendanceStatus?: string; status?: string }>;
  accByStudent?: Map<string, { totalStars: number; totalMedals: number }>;
}): Array<ClassroomStudentState & { commentStatus: string }> {
  const { activeStudents, logByStudent, feedbackMap, accByStudent } = params;
  const rawRows: Array<ClassroomStudentState & { commentStatus: string }> = activeStudents.map(
    (st) => {
      const log = logByStudent.get(st.studentId);
      const fb = feedbackMap?.get(st.studentId);
      const acc = accByStudent?.get(st.studentId);
      const rawAtt = log?.attendanceStatus
        ? log.attendanceStatus
        : fb && "attendanceStatus" in fb && fb.attendanceStatus === "ABSENT"
        ? "ABSENT"
        : fb && "attendanceStatus" in fb && fb.attendanceStatus === "LATE"
        ? "LATE"
        : "PRESENT";
      const att: ClassroomAttendanceStatus =
        rawAtt === "ABSENT" || rawAtt === "LATE" ? rawAtt : "PRESENT";

      const baseRow: ClassroomStudentState = {
        studentId: st.studentId,
        fullName: st.fullName,
        attendanceStatus: att,
        stars: Math.max(0, Math.floor(Number(log?.stars || 0))),
        medals: Math.max(0, Math.floor(Number(log?.medals || 0))),
        praiseCounts: parseClassroomCountsRecord(log?.praiseCountsJson, STORED_PRAISE_KEYS),
        issueCounts: parseClassroomCountsRecord(log?.issueCountsJson, ISSUE_KEYS),
        teacherQuickNote: String(log?.teacherQuickNote ?? ""),
        courseTotalStars: acc?.totalStars ?? 0,
        courseTotalMedals: acc?.totalMedals ?? 0,
        rowVer: Number(log?.rowVer || 0),
        appliedToCommentAt: log?.appliedToCommentAt ?? null,
      };

      const synced = applyAttendanceToggle(baseRow, baseRow.attendanceStatus);
      return {
        ...synced,
        commentStatus: (fb as any)?.status || "DRAFT",
      };
    }
  );

  const reconciled = reconcileTop3ClassMedals(rawRows);
  return reconciled.map((r, idx) => ({
    ...r,
    commentStatus: rawRows[idx]?.commentStatus || "DRAFT",
  }));
}

/**
 * Reconciles and persists Top 3 A2 medals across saved logs in a session without bumping `rowVer`
 * on derived sibling rows.
 */
export function syncSessionTop3MedalsInDb(classId: string, sessionNumber: number): void {
  const db = getDb();
  const activeStudents = listStudents(classId, { activeOnly: true });
  if (activeStudents.length === 0) return;

  const sessionLogs = classroomSessionLogRepo.findBySession(classId, sessionNumber);
  if (sessionLogs.length === 0) return;

  const logByStudent = new Map<string, ClassroomSessionLogRecord>(
    sessionLogs.map((l) => [l.studentId, l])
  );
  const allLogs = classroomSessionLogRepo.findByClassAllSessions(classId);
  const accSummary = computeCourseAccumulationSummary(
    activeStudents.map((s) => ({ studentId: s.studentId, fullName: s.fullName })),
    allLogs
  );
  const accByStudent = new Map(accSummary.map((c) => [c.studentId, c]));

  const reconciled = hydrateSessionStudentRows({
    activeStudents,
    logByStudent,
    accByStudent,
  });

  const updateStmt = db.prepare(`
    UPDATE classroom_session_logs
    SET medals = @medals,
        praiseCountsJson = @praiseCountsJson,
        updatedAt = datetime('now', 'localtime')
    WHERE classId = @classId AND sessionNumber = @sessionNumber AND studentId = @studentId
  `);

  const runUpdates = () => {
    for (const row of reconciled) {
      const existing = logByStudent.get(row.studentId);
      if (!existing) continue;
      const nextPraiseJson = JSON.stringify(row.praiseCounts || {});
      const prevPraiseNormalized = JSON.stringify(
        parseClassroomCountsRecord(existing.praiseCountsJson, STORED_PRAISE_KEYS)
      );
      if (Number(existing.medals || 0) !== row.medals || prevPraiseNormalized !== nextPraiseJson) {
        updateStmt.run({
          classId,
          sessionNumber,
          studentId: row.studentId,
          medals: row.medals,
          praiseCountsJson: nextPraiseJson,
        });
      }
    }
  };

  if (typeof (db as any).transaction === "function") {
    (db as any).transaction(runUpdates)();
  } else {
    runUpdates();
  }
}

export function buildClassroomStatePayload(params: {
  requestedClassId?: string | null;
  requestedSessionNumber?: number | null;
}) {
  const runningClasses = listClasses({ scope: "running" });
  let classId = params.requestedClassId ? parseValidatedClassId(params.requestedClassId) : null;

  if (!classId && runningClasses.length > 0) {
    classId = String(runningClasses[0].classCode || "").trim().toUpperCase();
  }
  if (!classId) {
    try {
      const db = getDb();
      const firstRow = db
        .prepare(`SELECT classId FROM classes_sessions ORDER BY id ASC LIMIT 1`)
        .get() as { classId?: string } | undefined;
      if (firstRow?.classId) {
        classId = String(firstRow.classId).trim().toUpperCase();
      }
    } catch {}
  }

  if (!classId) {
    return {
      runningClasses,
      classId: "",
      sessionNumber: 1,
      sessions: [],
      students: [] as Array<
        ClassroomStudentState & {
          commentStatus?: string;
        }
      >,
      courseAccumulation: [],
    };
  }

  const matchedClass = runningClasses.find(
    (c) => String(c.classCode || "").trim().toUpperCase() === classId
  );
  const sessions = buildClassroomSessionsList(classId);

  let sessionNumber = params.requestedSessionNumber ?? null;
  if (!sessionNumber) {
    const inferredCurrent = Number(matchedClass?.currentSessionNumber || 0);
    if (Number.isInteger(inferredCurrent) && inferredCurrent >= 1 && inferredCurrent <= 14) {
      sessionNumber = inferredCurrent;
    } else {
      const dbSessions = classSessionRepo.findByClass(classId);
      const maxSess = dbSessions.reduce(
        (acc, s) => Math.max(acc, Number(s.sessionNumber || 0)),
        0
      );
      sessionNumber = maxSess >= 1 && maxSess <= 14 ? maxSess : 1;
    }
  }

  const activeStudents = listStudents(classId, { activeOnly: true });
  const sessionLogs = classroomSessionLogRepo.findBySession(classId, sessionNumber);
  const logByStudent = new Map<string, ClassroomSessionLogRecord>(
    sessionLogs.map((l) => [l.studentId, l])
  );

  const allLogs = classroomSessionLogRepo.findByClassAllSessions(classId);
  const courseAccumulation = computeCourseAccumulationSummary(
    activeStudents.map((s) => ({ studentId: s.studentId, fullName: s.fullName })),
    allLogs
  );
  const accByStudent = new Map(courseAccumulation.map((c) => [c.studentId, c]));

  const currentSessInfo = sessions.find((s) => s.sessionNumber === sessionNumber);
  const targetSessionId = currentSessInfo?.sessionId || `${classId}_SESS_${sessionNumber}`;
  const feedbackMap = new Map<string, { attendanceStatus?: string; status?: string }>(
    sessionNumber <= 13
      ? sessionFeedbackRepo
          .findBySession(classId, targetSessionId)
          .map((f) => [f.studentId, { attendanceStatus: f.attendanceStatus, status: f.status }])
      : session14EvalRepo
          .findByClass(classId)
          .map((e) => [e.studentId, { status: e.status }])
  );

  const students = hydrateSessionStudentRows({
    activeStudents,
    logByStudent,
    feedbackMap,
    accByStudent,
  });

  return {
    runningClasses,
    classId,
    sessionNumber,
    sessions,
    students,
    courseAccumulation,
  };
}

export interface ApplyClassroomLogsResult {
  conflict: boolean;
  conflictReason?: "stale" | "roster_changed" | "stale_and_roster_changed";
  error?: string;
  targetUrl: string;
  sessionId: string;
  appliedCount: number;
  skippedVerifiedCount: number;
  skippedLockedCount: number;
  skippedApprovedCount?: number;
  skippedUnchangedCount?: number;
  mergedManualCount?: number;
  staleIgnoredCount: number;
  staleStudentIds: string[];
  rosterChanged: boolean;
  missingActiveStudentIds: string[];
}

export interface ClassroomLogPendingCheckInput {
  attendanceStatus?: string | null;
  stars?: number | null;
  medals?: number | null;
  praiseCountsJson?: string | null;
  issueCountsJson?: string | null;
  teacherQuickNote?: string | null;
  appliedToCommentAt?: string | null;
  appliedContentHash?: string | null;
  updatedAt?: string | null;
}

function hasNonZeroCountsJson(rawJson: unknown): boolean {
  if (!rawJson) return false;
  let parsed: unknown = rawJson;
  if (typeof rawJson === "string") {
    const trimmed = rawJson.trim();
    if (!trimmed || trimmed === "{}") return false;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return false;
    }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
  return Object.values(parsed as Record<string, unknown>).some((v) => {
    const n = Number(v);
    return Number.isFinite(n) && n !== 0;
  });
}

function parseClassroomTimestampMs(raw?: string | null): number | null {
  const s = String(raw || "").trim();
  if (!s) return null;
  const isoLike = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(s) ? s.replace(" ", "T") : s;
  const ms = Date.parse(isoLike);
  return Number.isFinite(ms) ? ms : null;
}

function canonicalizeCountsRecord<K extends string>(
  rawJson: unknown,
  allowedKeys: readonly K[]
): Record<string, number> {
  const parsed = parseClassroomCountsRecord(rawJson, allowedKeys);
  const sortedKeys = Object.keys(parsed).sort();
  const out: Record<string, number> = {};
  for (const k of sortedKeys) {
    const v = Number((parsed as Record<string, unknown>)[k]);
    if (Number.isFinite(v) && v > 0) {
      out[k] = Math.floor(v);
    }
  }
  return out;
}

/**
 * Computes a deterministic SHA-256 content fingerprint of a `classroom_session_logs` row
 * so same-second edits AND sibling Top 3 medal shifts (which do not bump `rowVer`) are
 * always detected accurately without timestamp-precision gaps.
 */
export function computeClassroomLogAppliedHash(
  log?: ClassroomLogPendingCheckInput | null
): string {
  const rawAtt = String(log?.attendanceStatus || "PRESENT").trim().toUpperCase();
  const attendanceStatus =
    rawAtt === "ABSENT" || rawAtt === "LATE" ? rawAtt : "PRESENT";
  const stars = Math.max(0, Math.floor(Number(log?.stars || 0)));
  const medals = Math.max(0, Math.floor(Number(log?.medals || 0)));
  const praiseCounts = canonicalizeCountsRecord(log?.praiseCountsJson, STORED_PRAISE_KEYS);
  const issueCounts = canonicalizeCountsRecord(log?.issueCountsJson, ISSUE_KEYS);
  const teacherQuickNote = String(log?.teacherQuickNote || "").trim();

  const canonical = JSON.stringify({
    attendanceStatus,
    stars,
    medals,
    praiseCounts,
    issueCounts,
    teacherQuickNote,
  });
  return crypto.createHash("sha256").update(canonical).digest("hex");
}

function hasClassroomLogMeaningfulData(log?: ClassroomLogPendingCheckInput | null): boolean {
  if (!log) return false;
  const att = String(log.attendanceStatus || "").trim().toUpperCase();
  return (
    Number(log.stars || 0) > 0 ||
    Number(log.medals || 0) > 0 ||
    hasNonZeroCountsJson(log.praiseCountsJson) ||
    hasNonZeroCountsJson(log.issueCountsJson) ||
    String(log.teacherQuickNote || "").trim() !== "" ||
    (att !== "" && att !== "PRESENT" && att !== "UNKNOWN")
  );
}

/**
 * Single shared source of truth for whether a `classroom_session_logs` row has unapplied changes.
 * - Checks `appliedContentHash` FIRST so reverts back to default (e.g., `ABSENT -> PRESENT` or
 *   deleting the last quick note) are ALWAYS detected on previously-applied rows.
 * - Legacy pre-v3.9.61 rows with `appliedToCommentAt` set also detect post-apply reverts.
 * - Only rows that have NEVER been applied require meaningful non-default data so untouched
 *   default rows never synthesize spurious comments.
 */
export function isClassroomLogPending(log?: ClassroomLogPendingCheckInput | null): boolean {
  if (!log) return false;
  const storedAppliedHash = String(log.appliedContentHash || "").trim();
  if (storedAppliedHash !== "") {
    return computeClassroomLogAppliedHash(log) !== storedAppliedHash;
  }

  const appliedRaw = String(log.appliedToCommentAt || "").trim();
  if (appliedRaw !== "") {
    const updatedRaw = String(log.updatedAt || "").trim();
    const appliedMs = parseClassroomTimestampMs(appliedRaw);
    const updatedMs = parseClassroomTimestampMs(updatedRaw);
    return appliedMs === null
      ? true
      : updatedMs !== null
      ? updatedMs > appliedMs
      : updatedRaw > appliedRaw;
  }

  return hasClassroomLogMeaningfulData(log);
}

const CLASSROOM_BLOCK_START = "[Giờ học]";
const CLASSROOM_BLOCK_END = "[/Giờ học]";
const CLASSROOM_BLOCK_REGEX =
  /^[ \t]*\[Giờ học\][ \t]*(?:\r?\n[\s\S]*?)?^[ \t]*\[\/Giờ học\][ \t]*$/m;
const CLASSROOM_SINGLE_LINE_REGEX = /^[ \t]*\[Giờ học\][^\r\n]*$/m;

function mergeManualTeacherNoteWithClassroomBlock(
  prevNoteRaw: string,
  classroomNoteRaw: string
): string {
  const prevNote = String(prevNoteRaw || "").trim();
  const classroomNote = String(classroomNoteRaw || "").trim();
  const block = classroomNote
    ? `${CLASSROOM_BLOCK_START}\n${classroomNote}\n${CLASSROOM_BLOCK_END}`
    : "";

  if (!prevNote) {
    return classroomNote;
  }

  if (CLASSROOM_BLOCK_REGEX.test(prevNote)) {
    if (!block) {
      return prevNote
        .replace(CLASSROOM_BLOCK_REGEX, "")
        .replace(/\n{3,}/g, "\n\n")
        .trim();
    }
    return prevNote.replace(CLASSROOM_BLOCK_REGEX, () => block).trim();
  }

  if (CLASSROOM_SINGLE_LINE_REGEX.test(prevNote)) {
    if (!block) {
      return prevNote
        .replace(CLASSROOM_SINGLE_LINE_REGEX, "")
        .replace(/\n{3,}/g, "\n\n")
        .trim();
    }
    return prevNote.replace(CLASSROOM_SINGLE_LINE_REGEX, () => block).trim();
  }

  if (!block) {
    return prevNote;
  }
  return `${prevNote}\n${block}`;
}

class ClassroomApplyConflictError extends Error {
  readonly result: ApplyClassroomLogsResult;

  constructor(result: ApplyClassroomLogsResult) {
    super(result.error || "Xung đột phiên bản dữ liệu Quản lý Giờ học.");
    this.name = "ClassroomApplyConflictError";
    this.result = result;
  }
}

export function applyClassroomLogsToSessionComments(params: {
  classId: string;
  sessionNumber: number;
  upsertInputs?: ClassroomSessionLogUpsertInput[];
  requireFullRoster?: boolean;
  onlyPending?: boolean;
  preserveManualEdits?: boolean;
}): ApplyClassroomLogsResult {
  const {
    classId,
    sessionNumber,
    upsertInputs,
    requireFullRoster = false,
    onlyPending = false,
    preserveManualEdits = false,
  } = params;
  const db = getDb();
  const targetUrl =
    sessionNumber === 14
      ? `/final-project?classId=${encodeURIComponent(classId)}&sessionNumber=14&fromClassroom=1`
      : `/session-comments?classId=${encodeURIComponent(classId)}&sessionNumber=${sessionNumber}&fromClassroom=1`;

  const runTx = (): ApplyClassroomLogsResult => {
    const sessions = buildClassroomSessionsList(classId);
    const targetSessInfo = sessions.find((s) => s.sessionNumber === sessionNumber);
    const targetSessionId = targetSessInfo?.sessionId || `${classId}_SESS_${sessionNumber}`;
    const runningClasses = listClasses({ scope: "all" });
    const matchedClass = runningClasses.find(
      (c) => String(c.classCode || "").trim().toUpperCase() === classId
    );
    const activeStudents = listStudents(classId, { activeOnly: true });

    const hasExplicitItems = upsertInputs !== undefined;
    if (hasExplicitItems && upsertInputs.length === 0) {
      const allActiveIds = activeStudents.map((s) => s.studentId);
      return {
        conflict: Boolean(requireFullRoster) && allActiveIds.length > 0,
        ...(Boolean(requireFullRoster) && allActiveIds.length > 0
          ? {
              conflictReason: "roster_changed" as const,
              error: `Danh sách học viên của lớp hiện có ${allActiveIds.length} học viên đang học. Vui lòng tải lại danh sách trước khi áp dụng.`,
            }
          : {}),
        targetUrl,
        sessionId: targetSessionId,
        appliedCount: 0,
        skippedVerifiedCount: 0,
        skippedLockedCount: 0,
        skippedApprovedCount: 0,
        skippedUnchangedCount: 0,
        mergedManualCount: 0,
        staleIgnoredCount: 0,
        staleStudentIds: [],
        rosterChanged: allActiveIds.length > 0,
        missingActiveStudentIds: allActiveIds,
      };
    }

    let acceptedStudentIds: Set<string> | null = null;
    let missingActiveStudentIds: string[] = [];

    if (hasExplicitItems && upsertInputs.length > 0) {
      const requestedStudentIds = new Set(upsertInputs.map((inp) => inp.studentId));
      missingActiveStudentIds = activeStudents
        .filter((s) => !requestedStudentIds.has(s.studentId))
        .map((s) => s.studentId);

      // Optimistic concurrency pre-check BEFORE mutating classroom_session_logs or session_feedbacks
      const existingSessionLogs = classroomSessionLogRepo.findBySession(classId, sessionNumber);
      const existingLogByStudent = new Map(existingSessionLogs.map((l) => [l.studentId, l]));
      const preCheckedStaleIds: string[] = [];
      for (const inp of upsertInputs) {
        const expectedRowVer =
          inp.expectedRowVer !== undefined &&
          inp.expectedRowVer !== null &&
          Number.isFinite(Number(inp.expectedRowVer))
            ? Number(inp.expectedRowVer)
            : null;
        if (expectedRowVer !== null) {
          const existing = existingLogByStudent.get(inp.studentId);
          const currentRowVer = existing ? Number(existing.rowVer || 1) : 0;
          if (expectedRowVer !== currentRowVer) {
            preCheckedStaleIds.push(inp.studentId);
          }
        }
      }

      const hasStaleConflict = preCheckedStaleIds.length > 0;
      const hasRosterConflict = Boolean(requireFullRoster) && missingActiveStudentIds.length > 0;
      if (hasStaleConflict || hasRosterConflict) {
        const conflictReason: ApplyClassroomLogsResult["conflictReason"] =
          hasStaleConflict && hasRosterConflict
            ? "stale_and_roster_changed"
            : hasStaleConflict
            ? "stale"
            : "roster_changed";
        const error =
          conflictReason === "stale_and_roster_changed"
            ? `Dữ liệu giờ học của ${preCheckedStaleIds.length} học viên đã cũ và danh sách lớp vừa có thêm ${missingActiveStudentIds.length} học viên mới. Vui lòng tải lại bản mới nhất trước khi chuyển sang Nhận xét.`
            : conflictReason === "stale"
            ? `Dữ liệu giờ học của ${preCheckedStaleIds.length} học viên đã được cập nhật mới hơn ở tab khác. Vui lòng tải lại bản mới nhất trước khi chuyển sang Nhận xét.`
            : `Danh sách học viên của lớp vừa có thêm ${missingActiveStudentIds.length} học viên mới chưa hiển thị trên màn hình. Vui lòng tải lại danh sách mới nhất trước khi chuyển sang Nhận xét.`;
        return {
          conflict: true,
          conflictReason,
          error,
          targetUrl,
          sessionId: targetSessionId,
          appliedCount: 0,
          skippedVerifiedCount: 0,
          skippedLockedCount: 0,
          skippedApprovedCount: 0,
          skippedUnchangedCount: 0,
          mergedManualCount: 0,
          staleIgnoredCount: preCheckedStaleIds.length,
          staleStudentIds: preCheckedStaleIds,
          rosterChanged: missingActiveStudentIds.length > 0,
          missingActiveStudentIds,
        };
      }

      const upsertResults = classroomSessionLogRepo.upsertBatch(upsertInputs);
      const staleFromBatch = upsertResults.filter((r) => r.staleIgnored).map((r) => r.studentId);
      if (staleFromBatch.length > 0) {
        throw new ClassroomApplyConflictError({
          conflict: true,
          conflictReason: "stale",
          error: `Dữ liệu giờ học của ${staleFromBatch.length} học viên đã được cập nhật mới hơn ở tab khác. Vui lòng tải lại bản mới nhất trước khi chuyển sang Nhận xét.`,
          targetUrl,
          sessionId: targetSessionId,
          appliedCount: 0,
          skippedVerifiedCount: 0,
          skippedLockedCount: 0,
          skippedApprovedCount: 0,
          skippedUnchangedCount: 0,
          mergedManualCount: 0,
          staleIgnoredCount: staleFromBatch.length,
          staleStudentIds: staleFromBatch,
          rosterChanged: missingActiveStudentIds.length > 0,
          missingActiveStudentIds,
        });
      }
      acceptedStudentIds = new Set(
        upsertResults.filter((r) => !r.staleIgnored).map((r) => r.studentId)
      );
    }

    const preSyncSessionLogs = classroomSessionLogRepo.findBySession(classId, sessionNumber);
    if (preSyncSessionLogs.length === 0) {
      return {
        conflict: false,
        targetUrl,
        sessionId: targetSessionId,
        appliedCount: 0,
        skippedVerifiedCount: 0,
        skippedLockedCount: 0,
        skippedApprovedCount: 0,
        skippedUnchangedCount: 0,
        mergedManualCount: 0,
        staleIgnoredCount: 0,
        staleStudentIds: [],
        rosterChanged: missingActiveStudentIds.length > 0,
        missingActiveStudentIds,
      };
    }

    syncSessionTop3MedalsInDb(classId, sessionNumber);

    const sessionLogs = classroomSessionLogRepo.findBySession(classId, sessionNumber);
    const logByStudent = new Map(sessionLogs.map((l) => [l.studentId, l]));
    const allLogs = classroomSessionLogRepo.findByClassAllSessions(classId);
    const courseAcc = computeCourseAccumulationSummary(
      activeStudents.map((s) => ({ studentId: s.studentId, fullName: s.fullName })),
      allLogs
    );
    const accByStudent = new Map(courseAcc.map((c) => [c.studentId, c]));
    const feedbackMap = new Map<string, { attendanceStatus?: string; status?: string }>(
      sessionNumber <= 13
        ? sessionFeedbackRepo
            .findBySession(classId, targetSessionId)
            .map((f) => [f.studentId, { attendanceStatus: f.attendanceStatus, status: f.status }])
        : session14EvalRepo
            .findByClass(classId)
            .map((e) => [e.studentId, { status: e.status }])
    );
    const reconciledRows = hydrateSessionStudentRows({
      activeStudents,
      logByStudent,
      feedbackMap,
      accByStudent,
    });

    // Restrict the apply loop strictly to in-scope students with an actual saved log:
    // - Explicit `items`: only students included in the request and accepted without stale conflict.
    // - Omitted `items` ("Nạp Nhật ký Giờ học"): only active students who actually have a saved log.
    // - When `onlyPending` is true: only process logs with meaningful data that have not yet been applied
    //   or were updated after `appliedToCommentAt`.
    // Never synthesize default PRESENT / Quick Tags / notes for unlogged or out-of-scope students.
    let skippedUnchangedCount = 0;
    const targetRows = reconciledRows.filter((rowState) => {
      const rawLog = logByStudent.get(rowState.studentId);
      if (!rawLog) return false;
      if (acceptedStudentIds !== null && !acceptedStudentIds.has(rowState.studentId)) {
        return false;
      }
      if (onlyPending && !isClassroomLogPending(rawLog)) {
        skippedUnchangedCount += 1;
        return false;
      }
      return true;
    });

    if (targetRows.length === 0) {
      return {
        conflict: false,
        targetUrl,
        sessionId: targetSessionId,
        appliedCount: 0,
        skippedVerifiedCount: 0,
        skippedLockedCount: 0,
        skippedApprovedCount: 0,
        skippedUnchangedCount,
        mergedManualCount: 0,
        staleIgnoredCount: 0,
        staleStudentIds: [],
        rosterChanged: missingActiveStudentIds.length > 0,
        missingActiveStudentIds,
      };
    }

    let appliedCount = 0;
    let skippedVerifiedCount = 0;
    let skippedLockedCount = 0;
    let skippedApprovedCount = 0;
    let mergedManualCount = 0;

    // Do NOT bump `updatedAt` or `rowVer` when stamping `appliedToCommentAt` + `appliedContentHash`.
    // Hashing the exact persisted `classroom_session_logs` content guarantees both same-second edits
    // and sibling Top 3 medal shifts are detected accurately without timestamp-boundary bugs.
    const markAppliedStmt = db.prepare(`
      INSERT INTO classroom_session_logs (
        classId, sessionNumber, sessionId, studentId,
        attendanceStatus, stars, medals, praiseCountsJson, issueCountsJson,
        teacherQuickNote, appliedToCommentAt, appliedContentHash, rowVer, updatedAt
      )
      VALUES (
        @classId, @sessionNumber, @sessionId, @studentId,
        @attendanceStatus, @stars, @medals, @praiseCountsJson, @issueCountsJson,
        @teacherQuickNote, @appliedToCommentAt, @appliedContentHash, 1, @appliedToCommentAt
      )
      ON CONFLICT(classId, sessionNumber, studentId) DO UPDATE SET
        appliedToCommentAt = excluded.appliedToCommentAt,
        appliedContentHash = excluded.appliedContentHash
    `);

    const resolveAppliedStampForStudent = (studentId: string): string => {
      const rowLog = logByStudent.get(studentId);
      const existingUpdatedMs = parseClassroomTimestampMs(rowLog?.updatedAt);
      const stampMs = Math.max(Date.now(), existingUpdatedMs ?? 0);
      return new Date(stampMs).toISOString();
    };

    const resolveAppliedContentHashForStudent = (
      studentId: string,
      fallbackRow: ClassroomStudentState
    ): string => {
      const rowLog = logByStudent.get(studentId);
      if (rowLog) {
        return computeClassroomLogAppliedHash(rowLog);
      }
      return computeClassroomLogAppliedHash({
        attendanceStatus: fallbackRow.attendanceStatus,
        stars: fallbackRow.stars,
        medals: fallbackRow.medals,
        praiseCountsJson: JSON.stringify(fallbackRow.praiseCounts),
        issueCountsJson: JSON.stringify(fallbackRow.issueCounts),
        teacherQuickNote: fallbackRow.teacherQuickNote,
      });
    };

    if (sessionNumber >= 1 && sessionNumber <= 13) {
      const existingSessions = classSessionRepo.findByClass(classId);
      const hasSessionRow = existingSessions.some(
        (s) => Number(s.sessionNumber) === sessionNumber
      );
      if (!hasSessionRow) {
        classSessionRepo.upsert({
          classId,
          className: matchedClass?.className || classId,
          sessionId: targetSessionId,
          sessionNumber,
          topic: targetSessInfo?.topic || `Buổi học ${sessionNumber}`,
          date: targetSessInfo?.date || "",
        });
      }

      for (const rowState of targetRows) {
        const existingFb = sessionFeedbackRepo.findOne(classId, targetSessionId, rowState.studentId);
        const existingStatus = String(existingFb?.status || "").trim().toUpperCase();
        if (
          existingStatus === "VERIFIED" ||
          existingStatus === "APPROVED" ||
          existingStatus === "SAVING"
        ) {
          skippedVerifiedCount += 1;
          skippedLockedCount += 1;
          if (existingStatus === "APPROVED") skippedApprovedCount += 1;
          continue;
        }

        const rawLogForStudent = logByStudent.get(rowState.studentId);
        const wasPreviouslyApplied = Boolean(
          rawLogForStudent &&
            (String(rawLogForStudent.appliedContentHash || "").trim() !== "" ||
              String(rawLogForStudent.appliedToCommentAt || "").trim() !== "")
        );
        const isRevertedToEmptyDefault =
          wasPreviouslyApplied && !hasClassroomLogMeaningfulData(rawLogForStudent);

        const mapped = buildClassroomToCommentMapping({
          classCode: classId,
          sessionNumber,
          studentRow: rowState,
        });
        const effectiveClassroomQuickTags = isRevertedToEmptyDefault ? [] : mapped.quickTags;
        const effectiveClassroomNote = isRevertedToEmptyDefault ? "" : mapped.teacherNote;

        const prevMeta = parseFeedbackVersionMeta(existingFb?.versionMetaJson);
        const prevFields = prevMeta.fields || {};

        const prevAtt = String(existingFb?.attendanceStatus || "").trim().toUpperCase();
        const prevAttCid = String(prevFields.attendanceStatus?.cid || "").trim();
        const preserveManualAttendance =
          preserveManualEdits &&
          Boolean(prevAtt) &&
          prevAtt !== "UNKNOWN" &&
          prevAttCid !== "classroom-manager";
        const nextAttendanceStatus = preserveManualAttendance
          ? (existingFb!.attendanceStatus as "PRESENT" | "LATE" | "ABSENT" | "EXCUSED" | "UNKNOWN")
          : mapped.attendanceStatus;

        let existingQuickTags: string[] = [];
        if (existingFb?.quickTagsJson) {
          try {
            const parsedTags = JSON.parse(existingFb.quickTagsJson);
            if (Array.isArray(parsedTags)) {
              existingQuickTags = parsedTags
                .map((t) => String(t ?? "").trim())
                .filter(Boolean);
            }
          } catch {}
        }
        const prevQuickTagsCid = String(prevFields.quickTags?.cid || "").trim();
        const preserveManualQuickTags =
          preserveManualEdits &&
          existingQuickTags.length > 0 &&
          prevQuickTagsCid !== "classroom-manager";
        const nextQuickTags = preserveManualQuickTags
          ? Array.from(new Set([...existingQuickTags, ...effectiveClassroomQuickTags]))
          : effectiveClassroomQuickTags;

        const existingTeacherNote = String(existingFb?.teacherNote || "").trim();
        const prevTeacherNoteCid = String(prevFields.teacherNote?.cid || "").trim();
        const preserveManualTeacherNote =
          preserveManualEdits &&
          existingTeacherNote.length > 0 &&
          prevTeacherNoteCid !== "classroom-manager";
        const nextTeacherNote = preserveManualTeacherNote
          ? mergeManualTeacherNoteWithClassroomBlock(existingTeacherNote, effectiveClassroomNote)
          : isRevertedToEmptyDefault &&
              (CLASSROOM_BLOCK_REGEX.test(existingTeacherNote) ||
                CLASSROOM_SINGLE_LINE_REGEX.test(existingTeacherNote))
            ? mergeManualTeacherNoteWithClassroomBlock(existingTeacherNote, "")
            : effectiveClassroomNote;

        if (preserveManualAttendance || preserveManualQuickTags || preserveManualTeacherNote) {
          mergedManualCount += 1;
        }

        const nextMetaFields: Record<string, { ver: number; cid: string; rev: number }> = {
          ...prevFields,
          quickTags: {
            ver: (prevFields.quickTags?.ver || 0) + 1,
            cid: preserveManualQuickTags
              ? prevQuickTagsCid || "manual-merged"
              : "classroom-manager",
            rev: (prevFields.quickTags?.rev || 0) + 1,
          },
          teacherNote: {
            ver: (prevFields.teacherNote?.ver || 0) + 1,
            cid: preserveManualTeacherNote
              ? prevTeacherNoteCid || "manual-merged"
              : "classroom-manager",
            rev: (prevFields.teacherNote?.rev || 0) + 1,
          },
        };
        if (!preserveManualAttendance) {
          nextMetaFields.attendanceStatus = {
            ver: (prevFields.attendanceStatus?.ver || 0) + 1,
            cid: "classroom-manager",
            rev: (prevFields.attendanceStatus?.rev || 0) + 1,
          };
        }

        const nextMeta = {
          rowVer: (prevMeta.rowVer || 0) + 1,
          fields: nextMetaFields,
        };

        const preservedFinalText = existingFb?.finalText || "";
        const nextStatus: "DRAFT" = "DRAFT";

        sessionFeedbackRepo.upsert({
          classId,
          sessionId: targetSessionId,
          studentId: rowState.studentId,
          attendanceStatus: nextAttendanceStatus,
          quickTagsJson: JSON.stringify(nextQuickTags),
          teacherNote: nextTeacherNote,
          strengths: existingFb?.strengths ?? "",
          improvements: existingFb?.improvements ?? "",
          actionPlan: existingFb?.actionPlan ?? "",
          finalText: preservedFinalText,
          contentHash: "",
          status: nextStatus,
          verifiedAt: null,
          errorMessage: null,
          versionMetaJson: JSON.stringify(nextMeta),
        });

        appliedCount += 1;
        markAppliedStmt.run({
          classId,
          sessionNumber,
          sessionId: targetSessionId,
          studentId: rowState.studentId,
          attendanceStatus: rowState.attendanceStatus,
          stars: rowState.stars,
          medals: rowState.medals,
          praiseCountsJson: JSON.stringify(rowState.praiseCounts),
          issueCountsJson: JSON.stringify(rowState.issueCounts),
          teacherQuickNote: rowState.teacherQuickNote,
          appliedToCommentAt: resolveAppliedStampForStudent(rowState.studentId),
          appliedContentHash: resolveAppliedContentHashForStudent(rowState.studentId, rowState),
        });
      }

      return {
        conflict: false,
        targetUrl,
        sessionId: targetSessionId,
        appliedCount,
        skippedVerifiedCount,
        skippedLockedCount,
        skippedApprovedCount,
        skippedUnchangedCount,
        mergedManualCount,
        staleIgnoredCount: 0,
        staleStudentIds: [],
        rosterChanged: missingActiveStudentIds.length > 0,
        missingActiveStudentIds,
      };
    }

    // Session 14 routes to /final-project Session 14 evaluation notes
    for (const rowState of targetRows) {
      const existing14 = session14EvalRepo.findOne(classId, rowState.studentId);
      const existing14Status = String(existing14?.status || "").trim().toUpperCase();
      if (
        existing14Status === "VERIFIED" ||
        existing14Status === "APPROVED" ||
        existing14Status === "SAVING"
      ) {
        skippedVerifiedCount += 1;
        skippedLockedCount += 1;
        if (existing14Status === "APPROVED") skippedApprovedCount += 1;
        continue;
      }

      const rawLog14 = logByStudent.get(rowState.studentId);
      const wasPreviouslyApplied14 = Boolean(
        rawLog14 &&
          (String(rawLog14.appliedContentHash || "").trim() !== "" ||
            String(rawLog14.appliedToCommentAt || "").trim() !== "")
      );
      const isRevertedToEmptyDefault14 =
        wasPreviouslyApplied14 && !hasClassroomLogMeaningfulData(rawLog14);

      const mapped = buildClassroomToCommentMapping({
        classCode: classId,
        sessionNumber: 14,
        studentRow: rowState,
      });

      const prevNote = String(existing14?.teacherNote || "").trim();
      const classroomTag = "[Giờ học B14]";
      const s14Summary = isRevertedToEmptyDefault14
        ? ""
        : mapped.teacherNote
            .replace(/:\s*\r?\n\+\s+/g, ": ")
            .replace(/\r?\n\+\s+/g, "; ")
            .replace(/[\r\n]+/g, " ")
            .trim();
      const s14LineRegex = /^[ \t]*\[Giờ học B14\][^\r\n]*$/im;
      const replacementLine = `${classroomTag} ${s14Summary}`;
      const mergedNote = s14Summary
        ? s14LineRegex.test(prevNote)
          ? prevNote.replace(s14LineRegex, () => replacementLine)
          : prevNote
          ? `${prevNote}\n${replacementLine}`
          : replacementLine
        : isRevertedToEmptyDefault14 && s14LineRegex.test(prevNote)
          ? prevNote
              .replace(s14LineRegex, "")
              .replace(/\n{3,}/g, "\n\n")
              .trim()
          : prevNote;

      const save14Res = session14EvalRepo.saveDraft({
        classId,
        studentId: rowState.studentId,
        teacherNote: mergedNote,
        requireExplicitOverwriteForLocked: true,
        forceDemote: false,
      });
      if (!save14Res.success) {
        skippedVerifiedCount += 1;
        skippedLockedCount += 1;
        if (save14Res.record?.status === "APPROVED") skippedApprovedCount += 1;
        continue;
      }

      appliedCount += 1;
      markAppliedStmt.run({
        classId,
        sessionNumber: 14,
        sessionId: targetSessionId,
        studentId: rowState.studentId,
        attendanceStatus: rowState.attendanceStatus,
        stars: rowState.stars,
        medals: rowState.medals,
        praiseCountsJson: JSON.stringify(rowState.praiseCounts),
        issueCountsJson: JSON.stringify(rowState.issueCounts),
        teacherQuickNote: rowState.teacherQuickNote,
        appliedToCommentAt: resolveAppliedStampForStudent(rowState.studentId),
        appliedContentHash: resolveAppliedContentHashForStudent(rowState.studentId, rowState),
      });
    }

    return {
      conflict: false,
      targetUrl,
      sessionId: targetSessionId,
      appliedCount,
      skippedVerifiedCount,
      skippedLockedCount,
      skippedApprovedCount,
      skippedUnchangedCount,
      mergedManualCount,
      staleIgnoredCount: 0,
      staleStudentIds: [],
      rosterChanged: missingActiveStudentIds.length > 0,
      missingActiveStudentIds,
    };
  };

  try {
    if (typeof (db as any).transaction === "function") {
      return (db as any).transaction(runTx)();
    }
    return runTx();
  } catch (err: unknown) {
    if (err instanceof ClassroomApplyConflictError) {
      return err.result;
    }
    throw err;
  }
}
