import {
  classSessionRepo,
  homeworkSubmissionRepo,
  isRoboticsClassCode,
  parseReportCardLmsSnapshot,
  reportCardRepo,
  scoreMatrixRepo,
  studentRepo,
  type StudentRecord,
} from "@/lib/db/sqlite";
import { resolveCheckpointColumnStagePure } from "@/lib/checkpoint/checkpoint-competency";
import { isDedicatedCheckpointColumn } from "@/lib/checkpoint/checkpoint-column-resolver";
import {
  evaluateZaloHomeworkCellStatus,
  extractPracticeTaskIndex,
  formatBtvnStudentWithTasks,
  type ZaloHomeworkCellInput,
} from "@/lib/report-card/homework-completion-helpers";
import {
  ScoreScraper,
  type ScoreColumnInfo,
  type StudentScoreRow,
} from "@/lib/playwright/scrape-scores";
import {
  isLmsAuthFailureError,
  isLmsTransientAuthError,
  isQueueStoppedError,
} from "@/lib/lms/lms-http-client";
import { taskQueue } from "@/lib/queue/task-queue";
import {
  buildBtvnPart2,
  disambiguateZaloNames,
  formatShortZaloName,
} from "@/lib/zalo/zalo-summary";

const VALID_CLASS_ID_REGEX = /^[A-Z0-9_-]{2,64}$/;

export class BtvnLookupError extends Error {
  public readonly statusCode: number;
  public readonly code: string;

  constructor(message: string, statusCode = 400, code = "BTVN_LOOKUP_ERROR") {
    super(message);
    this.name = "BtvnLookupError";
    this.statusCode = statusCode;
    this.code = code;
  }
}

export type BtvnLookupStatus =
  | "OK"
  | "NEEDS_REVIEW"
  | "CACHE_MISS"
  | "NO_HOMEWORK_ASSIGNED"
  | "AMBIGUOUS_COLUMNS";

export interface BtvnNeedsReviewStudent {
  studentId: string;
  fullName: string;
  displayName: string;
  reason: string;
  rawText?: string;
  taskIndices?: number[];
}

export interface LookupPreviousSessionUnsubmittedBtvnParams {
  classId: string;
  sessionNumber: number;
  forceLiveScrape?: boolean;
  cacheOnly?: boolean;
}

export interface LookupPreviousSessionUnsubmittedBtvnResult {
  classId: string;
  sessionNumber: number;
  targetHomeworkSession: number;
  status: BtvnLookupStatus;
  cacheHit: boolean;
  needsTeacherConfirm: boolean;
  statusMessage?: string;
  columnId: string;
  columnTitle: string;
  source: "SCORE_MATRIX_CACHE" | "REPORT_CARD_SNAPSHOT" | "LIVE_SCRAPE" | "NONE";
  totalActiveStudents: number;
  doneStudentIds: string[];
  redoStudentIds: string[];
  redoRawNames: string[];
  redoDisplayNames: string[];
  unsubmittedStudentIds: string[];
  unsubmittedRawNames: string[];
  unsubmittedDisplayNames: string[];
  /** Legacy alias kept in sync with unsubmittedDisplayNames */
  unsubmittedShortNames: string[];
  needsReviewStudents: BtvnNeedsReviewStudent[];
  part2Text: string;
  scrapedAt: string | null;
}

export interface ParsedBtvnLookupRequest {
  classId: string;
  sessionNumber: number;
  forceLiveScrape: boolean;
  cacheOnly: boolean;
}

/**
 * Exact Vietnamese name normalization preserving diacritics & tone marks
 * (NFC + single space + vi-VN lowercase). Keeps "Nguyễn Hòa" !== "Nguyễn Hoa".
 */
function normalizeVietnameseExact(name: string): string {
  return String(name || "")
    .normalize("NFC")
    .trim()
    .replace(/\s+/g, " ")
    .toLocaleLowerCase("vi-VN");
}

function parseTimestampMs(raw?: string | null): number | null {
  if (!raw || typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const ms = Date.parse(trimmed);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Validates and normalizes JSON request body fields shared by BTVN lookup endpoints.
 * Rejects HTTP 400 (`CONFLICTING_FLAGS`) BEFORE queue if BOTH `cacheOnly === true` AND `forceLiveScrape === true`.
 */
export function parseBtvnLookupRequestBody(
  body: Record<string, unknown>
): ParsedBtvnLookupRequest {
  const hasClassId = body.classId !== undefined && body.classId !== null;
  const hasClassCode = body.classCode !== undefined && body.classCode !== null;

  if (hasClassId && typeof body.classId !== "string") {
    throw new BtvnLookupError("Trường 'classId' phải là chuỗi ký tự hợp lệ.", 400, "INVALID_CLASS_ID");
  }
  if (hasClassCode && typeof body.classCode !== "string") {
    throw new BtvnLookupError("Trường 'classCode' phải là chuỗi ký tự hợp lệ.", 400, "INVALID_CLASS_ID");
  }

  const normClassId = hasClassId ? String(body.classId).trim().toUpperCase() : "";
  const normClassCode = hasClassCode ? String(body.classCode).trim().toUpperCase() : "";

  if (normClassId && normClassCode && normClassId !== normClassCode) {
    throw new BtvnLookupError(
      `Mã lớp classId ('${normClassId}') và classCode ('${normClassCode}') không đồng nhất.`,
      400,
      "CLASS_ID_MISMATCH"
    );
  }

  const resolvedClassId = normClassId || normClassCode;
  if (!resolvedClassId || !VALID_CLASS_ID_REGEX.test(resolvedClassId)) {
    throw new BtvnLookupError(
      "Thiếu hoặc sai định dạng mã lớp (classId).",
      400,
      "INVALID_CLASS_ID"
    );
  }

  const rawSession = body.sessionNumber;
  let parsedSession = NaN;
  if (typeof rawSession === "number") {
    parsedSession = rawSession;
  } else if (typeof rawSession === "string" && /^\d+$/.test(rawSession.trim())) {
    parsedSession = Number(rawSession.trim());
  }

  if (!Number.isInteger(parsedSession) || parsedSession < 2 || parsedSession > 14) {
    throw new BtvnLookupError(
      "Số buổi học (sessionNumber) phải là số nguyên từ 2 đến 14 để kiểm tra BTVN buổi trước.",
      400,
      "INVALID_SESSION_NUMBER"
    );
  }

  if (body.forceLiveScrape !== undefined && typeof body.forceLiveScrape !== "boolean") {
    throw new BtvnLookupError(
      "Trường 'forceLiveScrape' phải là boolean (true/false).",
      400,
      "INVALID_FORCE_FLAG"
    );
  }

  if (body.cacheOnly !== undefined && typeof body.cacheOnly !== "boolean") {
    throw new BtvnLookupError(
      "Trường 'cacheOnly' phải là boolean (true/false).",
      400,
      "INVALID_CACHE_FLAG"
    );
  }

  const forceLiveScrape = body.forceLiveScrape === true;
  const cacheOnly = body.cacheOnly === true;

  if (cacheOnly && forceLiveScrape) {
    throw new BtvnLookupError(
      "Không thể bật đồng thời 'cacheOnly' và 'forceLiveScrape'.",
      400,
      "CONFLICTING_FLAGS"
    );
  }

  return {
    classId: resolvedClassId,
    sessionNumber: parsedSession,
    forceLiveScrape,
    cacheOnly,
  };
}

/**
 * Excludes dedicated CHECKPOINT and FINAL_DEMO columns while preserving regular
 * homework columns (including titles like "Homework 5 - Ôn tập Checkpoint 1").
 */
function isExcludedCheckpointOrFinalColumn(col: {
  columnId?: string;
  lessonId?: string;
  title?: string;
  lessonType?: string;
}): boolean {
  const typeUpper = String(col?.lessonType || "").trim().toUpperCase();
  if (typeUpper === "CHECKPOINT" || typeUpper === "FINAL_DEMO") {
    return true;
  }

  const title = String(col?.title || "").trim();
  if (/^(?:homework|bài\s*tập|btvn)\b/i.test(title)) {
    return false;
  }

  const cpStage = resolveCheckpointColumnStagePure({
    id: col?.lessonId || col?.columnId,
    title: col?.title,
    lessonType: col?.lessonType,
  });
  if (cpStage !== null) {
    return true;
  }

  return isDedicatedCheckpointColumn(col as ScoreColumnInfo);
}

export interface ResolvedMatrixSource {
  columns: ScoreColumnInfo[];
  rows: StudentScoreRow[];
  source: "SCORE_MATRIX_CACHE" | "REPORT_CARD_SNAPSHOT" | "LIVE_SCRAPE";
  scrapedAt: string | null;
}

interface LocalSubmissionEntry {
  id?: number;
  decision?: string;
  status?: string;
  score?: number;
  timestampMs: number | null;
}

/**
 * Builds an offline score matrix candidate from `class_report_cards` snapshot.
 * - Marks cells without `practiceRaw` and without local submission as `INFERRED_FROM_REPORT_CARD` (`R01`, `R02`).
 * - When `practiceRaw` exists alongside a local `REDO` submission without timestamp proof of a newer resubmission,
 *   marks `needsReviewReason` + `INFERRED_FROM_REPORT_CARD` (`R03`).
 */
export function buildMatrixFromReportCardSnapshot(
  cleanClassId: string,
  targetHomeworkSession: number
): ResolvedMatrixSource | null {
  const rc = reportCardRepo.findOne(cleanClassId);
  if (!rc?.lmsSnapshotJson) return null;

  const snap = parseReportCardLmsSnapshot(rc.lmsSnapshotJson, cleanClassId);
  if (
    !snap ||
    !Array.isArray(snap.students) ||
    snap.students.length === 0 ||
    !Array.isArray(snap.btvnSessions) ||
    snap.btvnSessions.length === 0
  ) {
    return null;
  }

  const columns: ScoreColumnInfo[] = snap.btvnSessions.map((s, idx) => ({
    colIndex: idx,
    columnId: String(s.lessonId || `RC_BTVN_S${s.sessionNumber}`),
    lessonId: s.lessonId ? String(s.lessonId) : undefined,
    title: String(s.title || `Homework ${s.sessionNumber}`),
    sessionNumber: Number(s.sessionNumber),
    lessonType: "REVIEW_AND_PRACTICE",
  }));

  const targetCols = columns.filter(
    (c) => !isExcludedCheckpointOrFinalColumn(c) && Number(c.sessionNumber) === targetHomeworkSession
  );
  if (targetCols.length !== 1) {
    const stubRows: StudentScoreRow[] = snap.students.map((stu) => ({
      studentId: stu.studentId,
      studentUid: stu.studentUid,
      fullName: stu.fullName,
      isActive: stu.isActive !== false,
      cells: {},
      averageScore: null,
      averageQuizScore: null,
      gradedCount: 0,
      submittedUngradedCount: 0,
      notSubmittedCount: 0,
      redoCount: 0,
    }));
    return {
      columns,
      rows: stubRows,
      source: "REPORT_CARD_SNAPSHOT",
      scrapedAt: snap.scrapedAt || rc.updatedAt || null,
    };
  }
  const targetCol = targetCols[0];

  const candidateSessionIds = new Set<string>([
    `${cleanClassId}_SESS_${String(targetHomeworkSession).padStart(2, "0")}`,
    `${cleanClassId}_SESS_${targetHomeworkSession}`,
  ]);
  try {
    if (typeof classSessionRepo?.findByClass === "function") {
      const classSessions = classSessionRepo.findByClass(cleanClassId);
      for (const cs of classSessions) {
        if (Number(cs?.sessionNumber) === targetHomeworkSession && cs?.sessionId) {
          candidateSessionIds.add(String(cs.sessionId).trim());
        }
      }
    }
  } catch {
    // Best-effort lookup of class session IDs
  }

  const subsByStudentId = new Map<string, LocalSubmissionEntry[]>();
  try {
    for (const sid of candidateSessionIds) {
      const subs = homeworkSubmissionRepo.findBySession(cleanClassId, sid);
      for (const sub of subs) {
        if (!sub?.studentId) continue;
        const tsRaw =
          (sub as any).verifiedAt || (sub as any).updatedAt || (sub as any).createdAt || null;
        const entry: LocalSubmissionEntry = {
          id: sub.id,
          decision: sub.decision,
          status: sub.status,
          score: sub.teacherOverrideScore ?? sub.calculatedScore,
          timestampMs: parseTimestampMs(tsRaw),
        };
        const arr = subsByStudentId.get(sub.studentId) || [];
        arr.push(entry);
        subsByStudentId.set(sub.studentId, arr);
      }
    }
  } catch {
    // Best-effort overlay from downloaded homework_submissions
  }

  const rankSubmissionEntry = (entry: { decision?: string; status?: string }): number => {
    if (entry.status === "VERIFIED") return 4;
    if (entry.status === "APPROVED") return 3;
    if (entry.decision !== "REDO") return 2;
    return 1;
  };

  const rows: StudentScoreRow[] = snap.students.map((stu) => {
    const cells: Record<string, any> = {};
    const rawEntry = stu.btvnScores?.[targetHomeworkSession];
    const hasPracticeScore =
      typeof rawEntry?.practiceRaw === "number" && Number.isFinite(rawEntry.practiceRaw);
    const quizScoreVal =
      typeof rawEntry?.theoryRaw === "number" && Number.isFinite(rawEntry.theoryRaw)
        ? rawEntry.theoryRaw
        : null;

    const studentSubs = subsByStudentId.get(stu.studentId) || [];
    let bestLocalSub: LocalSubmissionEntry | undefined;
    let latestRedoSub: LocalSubmissionEntry | undefined;
    let latestNonRedoSub: LocalSubmissionEntry | undefined;

    for (const entry of studentSubs) {
      if (
        !bestLocalSub ||
        rankSubmissionEntry(entry) > rankSubmissionEntry(bestLocalSub) ||
        (rankSubmissionEntry(entry) === rankSubmissionEntry(bestLocalSub) &&
          (entry.id ?? 0) >= (bestLocalSub.id ?? 0))
      ) {
        bestLocalSub = entry;
      }
      if (entry.decision === "REDO") {
        if (
          !latestRedoSub ||
          (entry.timestampMs ?? -1) > (latestRedoSub.timestampMs ?? -1) ||
          ((entry.timestampMs ?? -1) === (latestRedoSub.timestampMs ?? -1) &&
            (entry.id ?? 0) >= (latestRedoSub.id ?? 0))
        ) {
          latestRedoSub = entry;
        }
      } else {
        if (
          !latestNonRedoSub ||
          (entry.timestampMs ?? -1) > (latestNonRedoSub.timestampMs ?? -1) ||
          ((entry.timestampMs ?? -1) === (latestNonRedoSub.timestampMs ?? -1) &&
            (entry.id ?? 0) >= (latestNonRedoSub.id ?? 0))
        ) {
          latestNonRedoSub = entry;
        }
      }
    }

    let status: "GRADED" | "SUBMITTED_UNGRADED" | "NOT_SUBMITTED" | "REDO_REQUESTED" =
      "NOT_SUBMITTED";
    let score: number | null = null;
    let observationKind:
      | "EXPLICIT_STATUS"
      | "INFERRED_FROM_REPORT_CARD" = "INFERRED_FROM_REPORT_CARD";
    let needsReviewReason: string | undefined;
    let rawText = "INFERRED_FROM_REPORT_CARD";

    if (hasPracticeScore) {
      const hasConflictingLocalRedo =
        Boolean(latestRedoSub) &&
        !(
          latestNonRedoSub &&
          latestNonRedoSub.timestampMs !== null &&
          latestRedoSub!.timestampMs !== null &&
          latestNonRedoSub.timestampMs > latestRedoSub!.timestampMs
        );

      if (hasConflictingLocalRedo) {
        status = "GRADED";
        score = rawEntry!.practiceRaw!;
        observationKind = "INFERRED_FROM_REPORT_CARD";
        needsReviewReason = "REPORT_CARD_SCORE_CONFLICTS_WITH_LOCAL_REDO";
        rawText = "NEEDS_REVIEW_GRADE_PLUS_LOCAL_REDO";
      } else {
        status = "GRADED";
        score = rawEntry!.practiceRaw!;
        observationKind = "EXPLICIT_STATUS";
        rawText = "GRADED";
      }
    } else if (bestLocalSub) {
      if (bestLocalSub.decision === "REDO") {
        status = "REDO_REQUESTED";
        observationKind = "EXPLICIT_STATUS";
        rawText = "REDO_REQUESTED";
      } else if (bestLocalSub.status === "VERIFIED" || bestLocalSub.status === "APPROVED") {
        status = "GRADED";
        score = typeof bestLocalSub.score === "number" ? bestLocalSub.score : 0;
        observationKind = "EXPLICIT_STATUS";
        rawText = "GRADED";
      } else {
        status = "SUBMITTED_UNGRADED";
        observationKind = "EXPLICIT_STATUS";
        rawText = "SUBMITTED_UNGRADED";
      }
    } else {
      // R01 / R02: No practiceRaw and no local submission -> NEVER infer EXPLICIT_NOT_SUBMITTED!
      status = "NOT_SUBMITTED";
      score = null;
      observationKind = "INFERRED_FROM_REPORT_CARD";
      rawText = "INFERRED_FROM_REPORT_CARD";
    }

    cells[targetCol.columnId] = {
      columnId: targetCol.columnId,
      lessonId: targetCol.lessonId,
      sessionNumber: targetHomeworkSession,
      status,
      score,
      quizScore: quizScoreVal,
      ...(quizScoreVal !== null ? { hasQuizTask: true } : {}),
      maxScore: rawEntry?.practiceMax || 100,
      observationKind,
      ...(needsReviewReason ? { needsReviewReason } : {}),
      rawText,
    };

    return {
      studentId: stu.studentId,
      studentUid: stu.studentUid,
      fullName: stu.fullName,
      isActive: stu.isActive !== false,
      cells,
      averageScore: null,
      averageQuizScore: null,
      gradedCount: 0,
      submittedUngradedCount: 0,
      notSubmittedCount: 0,
      redoCount: 0,
    };
  });

  return {
    columns,
    rows,
    source: "REPORT_CARD_SNAPSHOT",
    scrapedAt: snap.scrapedAt || rc.updatedAt || null,
  };
}

function doesMatrixCoverActiveRoster(
  rows: StudentScoreRow[],
  activeDbStudents: StudentRecord[]
): boolean {
  if (!Array.isArray(rows) || rows.length === 0) return false;
  if (activeDbStudents.length === 0) {
    return rows.some((r) => r.isActive !== false);
  }

  const rowIds = new Set<string>();
  const idlessRowExactNameCounts = new Map<string, number>();
  for (const r of rows) {
    const rSid = String(r?.studentId || "").trim();
    const rUid = String(r?.studentUid || "").trim();
    if (rSid) rowIds.add(rSid);
    if (rUid) rowIds.add(rUid);
    if (!rSid && !rUid) {
      const exact = normalizeVietnameseExact(r?.fullName || "");
      if (exact) {
        idlessRowExactNameCounts.set(exact, (idlessRowExactNameCounts.get(exact) || 0) + 1);
      }
    }
  }

  const activeExactNameCounts = new Map<string, number>();
  for (const stu of activeDbStudents) {
    const exact = normalizeVietnameseExact(stu.fullName || "");
    if (exact) {
      activeExactNameCounts.set(exact, (activeExactNameCounts.get(exact) || 0) + 1);
    }
  }

  return activeDbStudents.every((stu) => {
    const sid = String(stu.studentId || "").trim();
    const lmsId = String((stu as any).lmsStudentId || "").trim();
    if (sid && rowIds.has(sid)) return true;
    if (lmsId && rowIds.has(lmsId)) return true;
    const exact = normalizeVietnameseExact(stu.fullName || "");
    return Boolean(
      exact &&
        activeExactNameCounts.get(exact) === 1 &&
        idlessRowExactNameCounts.get(exact) === 1
    );
  });
}

function isConfirmedNoHomeworkColumn(
  columns: ScoreColumnInfo[],
  rows: StudentScoreRow[],
  targetHomeworkSession: number,
  activeDbStudents: StudentRecord[]
): boolean {
  if (!Array.isArray(columns) || columns.length === 0) return false;
  if (!doesMatrixCoverActiveRoster(rows, activeDbStudents)) return false;

  const hasMatchingHomework = columns.some(
    (col) =>
      !isExcludedCheckpointOrFinalColumn(col) &&
      Number(col?.sessionNumber) === targetHomeworkSession
  );
  if (hasMatchingHomework) return false;

  const hasCheckpointAtTarget = columns.some(
    (col) =>
      isExcludedCheckpointOrFinalColumn(col) &&
      Number(col?.sessionNumber) === targetHomeworkSession
  );
  const hasLaterHomeworkSession = columns.some(
    (col) =>
      !isExcludedCheckpointOrFinalColumn(col) &&
      Number(col?.sessionNumber) > targetHomeworkSession
  );
  return hasCheckpointAtTarget || hasLaterHomeworkSession;
}

function getScoreMatrixCacheCandidate(cleanClassId: string): ResolvedMatrixSource | null {
  const cachedMatrix = scoreMatrixRepo.findByClass(cleanClassId);
  const matrix = cachedMatrix?.matrix;
  if (!matrix || !Array.isArray(matrix.columns) || !Array.isArray(matrix.rows)) {
    return null;
  }
  if (matrix.columns.length === 0 || matrix.rows.length === 0) {
    return null;
  }
  return {
    columns: matrix.columns as ScoreColumnInfo[],
    rows: matrix.rows as StudentScoreRow[],
    source: "SCORE_MATRIX_CACHE",
    scrapedAt: matrix.scrapedAt || cachedMatrix?.updatedAt || null,
  };
}

function hasAnyInferredReportCardCell(
  source: ResolvedMatrixSource,
  targetHomeworkSession: number
): boolean {
  const targetCol = source.columns.find(
    (c) => !isExcludedCheckpointOrFinalColumn(c) && Number(c.sessionNumber) === targetHomeworkSession
  );
  if (!targetCol) return true;
  return source.rows.some((row) => {
    const cell = row.cells?.[targetCol.columnId] as ZaloHomeworkCellInput | undefined;
    return (
      !cell ||
      cell.observationKind === "INFERRED_FROM_REPORT_CARD" ||
      Boolean(cell.needsReviewReason)
    );
  });
}

function buildEmptyStructuredResult(params: {
  classId: string;
  sessionNumber: number;
  targetHomeworkSession: number;
  status: BtvnLookupStatus;
  cacheHit: boolean;
  needsTeacherConfirm: boolean;
  statusMessage: string;
  source: "SCORE_MATRIX_CACHE" | "REPORT_CARD_SNAPSHOT" | "LIVE_SCRAPE" | "NONE";
  totalActiveStudents: number;
  columnId?: string;
  columnTitle?: string;
  scrapedAt?: string | null;
}): LookupPreviousSessionUnsubmittedBtvnResult {
  return {
    classId: params.classId,
    sessionNumber: params.sessionNumber,
    targetHomeworkSession: params.targetHomeworkSession,
    status: params.status,
    cacheHit: params.cacheHit,
    needsTeacherConfirm: params.needsTeacherConfirm,
    statusMessage: params.statusMessage,
    columnId: params.columnId || "",
    columnTitle: params.columnTitle || "",
    source: params.source,
    totalActiveStudents: params.totalActiveStudents,
    doneStudentIds: [],
    redoStudentIds: [],
    redoRawNames: [],
    redoDisplayNames: [],
    unsubmittedStudentIds: [],
    unsubmittedRawNames: [],
    unsubmittedDisplayNames: [],
    unsubmittedShortNames: [],
    needsReviewStudents: [],
    part2Text: "",
    scrapedAt: params.scrapedAt ?? null,
  };
}

interface MatrixResolutionOutcome {
  matrixData: ResolvedMatrixSource | null;
  earlyStatus?: "CACHE_MISS" | "NO_HOMEWORK_ASSIGNED";
  earlySource?: "SCORE_MATRIX_CACHE" | "REPORT_CARD_SNAPSHOT" | "LIVE_SCRAPE" | "NONE";
  earlyScrapedAt?: string | null;
  earlyMessage?: string;
}

async function resolveMatrixSource(
  cleanClassId: string,
  targetHomeworkSession: number,
  forceLiveScrape: boolean,
  cacheOnly: boolean,
  activeDbStudents: StudentRecord[]
): Promise<MatrixResolutionOutcome> {
  const smCand = forceLiveScrape ? null : getScoreMatrixCacheCandidate(cleanClassId);
  const rcCand = forceLiveScrape
    ? null
    : buildMatrixFromReportCardSnapshot(cleanClassId, targetHomeworkSession);

  const isTargetReady = (cand: ResolvedMatrixSource | null): boolean => {
    if (!cand || cand.columns.length === 0) return false;
    const matching = cand.columns.filter(
      (col) =>
        !isExcludedCheckpointOrFinalColumn(col) &&
        Number(col?.sessionNumber) === targetHomeworkSession
    );
    if (matching.length > 1) return true; // Let caller detect AMBIGUOUS_COLUMNS!
    if (matching.length === 0) return false;
    return doesMatrixCoverActiveRoster(cand.rows, activeDbStudents);
  };

  const smReady = isTargetReady(smCand);
  const rcReady = isTargetReady(rcCand);
  const smTs = parseTimestampMs(smCand?.scrapedAt);
  const rcTs = parseTimestampMs(rcCand?.scrapedAt);

  // Pick the fresher offline candidate when both exist (`M07` fix!)
  const pickFresherReady = (): ResolvedMatrixSource | null => {
    if (smReady && rcReady) {
      if (rcTs !== null && (smTs === null || rcTs > smTs)) {
        return rcCand!;
      }
      return smCand!;
    }
    if (smReady) return smCand!;
    if (rcReady) return rcCand!;
    return null;
  };

  // STRICT `cacheOnly === true`: STOP BEFORE `taskQueue.enqueue(...)` (0 queue calls, 0 LMS scrape!)
  if (cacheOnly) {
    const fresher = pickFresherReady();
    if (fresher) {
      return { matrixData: fresher };
    }

    // Check if an existing full cache explicitly confirms NO homework column for targetHomeworkSession (`Q22`)
    const fullCheckCandidates = [smCand, rcCand].filter((c): c is ResolvedMatrixSource =>
      Boolean(c && c.columns.length > 0)
    );
    for (const cand of fullCheckCandidates) {
      if (
        isConfirmedNoHomeworkColumn(
          cand.columns,
          cand.rows,
          targetHomeworkSession,
          activeDbStudents
        )
      ) {
        return {
          matrixData: null,
          earlyStatus: "NO_HOMEWORK_ASSIGNED",
          earlySource: cand.source,
          earlyScrapedAt: cand.scrapedAt,
          earlyMessage: `Buổi ${targetHomeworkSession} của lớp ${cleanClassId} được xác nhận không có cột BTVN trên LMS.`,
        };
      }
    }

    return {
      matrixData: null,
      earlyStatus: "CACHE_MISS",
      earlySource: "NONE",
      earlyScrapedAt: null,
      earlyMessage: `Chưa có dữ liệu BTVN Buổi ${targetHomeworkSession} đạt chuẩn trong bộ nhớ đệm cho lớp ${cleanClassId}. Hãy bấm "Lấy mới từ LMS" để cập nhật.`,
    };
  }

  // Online mode (`!cacheOnly`):
  if (!forceLiveScrape) {
    if (smReady && rcReady) {
      // Compare timestamps: if report card snapshot is strictly newer than score matrix cache (`M07`)
      if (rcTs !== null && (smTs === null || rcTs > smTs)) {
        // If report card has complete explicit statuses (no inferred blind spots), return it directly
        if (!hasAnyInferredReportCardCell(rcCand!, targetHomeworkSession)) {
          return { matrixData: rcCand! };
        }
        // Otherwise try live scrape below and fall back to fresher rcCand!
      } else {
        return { matrixData: smCand! };
      }
    } else if (smReady) {
      return { matrixData: smCand! };
    }
    // If only rcReady exists (no scoreMatrixCache), prefer live scrape first (F07) and fall back to rcCand if offline.
  }

  // Fast pure-API bypass (v3.9.43 Item 5): attempt direct GraphQL scrape (~1s) before Playwright `taskQueue`.
  // Strictly unreachable when `cacheOnly === true` (which returned early above with 0 HTTP / 0 queue calls).
  if (typeof (ScoreScraper as any).tryFastPureApiScrapeClassScores === "function") {
    try {
      const fastRes = await ScoreScraper.tryFastPureApiScrapeClassScores(cleanClassId);
      if (fastRes?.handled) {
        if (fastRes.result?.success) {
          return {
            matrixData: {
              columns: fastRes.result.columns || [],
              rows: fastRes.result.rows || [],
              source: "LIVE_SCRAPE",
              scrapedAt: fastRes.result.scrapedAt || new Date().toISOString(),
            },
          };
        }
        if (fastRes.transientAuthError || fastRes.result?.isTransientAuthError) {
          throw new BtvnLookupError(
            fastRes.transientAuthError ||
              fastRes.result?.error ||
              `Lỗi kết nối xác thực LMS tạm thời khi lấy BTVN lớp ${cleanClassId}.`,
            503,
            "LMS_TRANSIENT_AUTH_ERROR"
          );
        }
        if (fastRes.authError) {
          throw new BtvnLookupError(fastRes.authError, 401, "LMS_AUTH_ERROR");
        }
      }
    } catch (err: unknown) {
      if (err instanceof BtvnLookupError || isQueueStoppedError(err)) {
        throw err;
      }
      if (isLmsTransientAuthError(err)) {
        throw new BtvnLookupError(
          err instanceof Error ? err.message : String(err),
          503,
          "LMS_TRANSIENT_AUTH_ERROR"
        );
      }
      if (isLmsAuthFailureError(err)) {
        throw new BtvnLookupError(
          err instanceof Error ? err.message : String(err),
          401,
          "LMS_AUTH_ERROR"
        );
      }
      // Non-auth error from fast pure-API path -> fall through cleanly to taskQueue below
    }
  }

  let liveScrapeError: unknown = null;
  let liveScrapeIsTransientAuth = false;
  try {
    const scrapeRes = await taskQueue.enqueue({
      id: `btvn_lookup_${cleanClassId}_${Date.now()}`,
      jobType: "SCRAPE_SCORES",
      description: `Quét BTVN Buổi ${targetHomeworkSession} lớp ${cleanClassId} từ LMS`,
      classId: cleanClassId,
      execute: async () => ScoreScraper.scrapeClassScores(cleanClassId),
    });

    if (scrapeRes && scrapeRes.success) {
      return {
        matrixData: {
          columns: scrapeRes.columns || [],
          rows: scrapeRes.rows || [],
          source: "LIVE_SCRAPE",
          scrapedAt: scrapeRes.scrapedAt || new Date().toISOString(),
        },
      };
    }

    liveScrapeIsTransientAuth = Boolean(scrapeRes?.isTransientAuthError);
    liveScrapeError = new Error(
      scrapeRes?.error || `Không thể cào bảng điểm BTVN lớp ${cleanClassId} từ LMS.`
    );
  } catch (err: unknown) {
    if (isQueueStoppedError(err)) {
      throw err;
    }
    liveScrapeError = err;
  }

  if (liveScrapeIsTransientAuth || isLmsTransientAuthError(liveScrapeError)) {
    const transientErrMsg =
      liveScrapeError instanceof Error
        ? liveScrapeError.message
        : `Lỗi kết nối xác thực LMS tạm thời khi lấy BTVN lớp ${cleanClassId}.`;
    throw new BtvnLookupError(transientErrMsg, 503, "LMS_TRANSIENT_AUTH_ERROR");
  }

  if (isLmsAuthFailureError(liveScrapeError)) {
    const authErrMsg =
      liveScrapeError instanceof Error
        ? liveScrapeError.message
        : `Lỗi xác thực LMS khi lấy BTVN lớp ${cleanClassId}.`;
    throw new BtvnLookupError(authErrMsg, 401, "LMS_AUTH_ERROR");
  }

  // STRICT `forceLiveScrape === true`: NEVER silently fall back to stale cache! (`M05`)
  if (!forceLiveScrape) {
    const fresherFallback = pickFresherReady();
    if (fresherFallback) {
      return { matrixData: fresherFallback };
    }
  }

  const errMsg =
    liveScrapeError instanceof Error
      ? liveScrapeError.message
      : `Không thể cào bảng điểm BTVN lớp ${cleanClassId} từ LMS.`;
  throw new BtvnLookupError(errMsg, 502, "SCRAPE_FAILED");
}

interface RosterStudentItem {
  studentId: string;
  lmsStudentId?: string;
  fullName: string;
}

/**
 * Looks up active students' homework status for `targetHomeworkSession = sessionNumber - 1`
 * with strict 1-to-1 matching, order-invariant duplicate conflict detection, multi-task
 * practice verification (`V01-V04`), name disambiguation (`Z-name`), and offline `cacheOnly` support (`R04`).
 */
export async function lookupPreviousSessionUnsubmittedBtvn(
  params: LookupPreviousSessionUnsubmittedBtvnParams
): Promise<LookupPreviousSessionUnsubmittedBtvnResult> {
  const cleanClassId = String(params?.classId ?? "").trim().toUpperCase();
  if (!cleanClassId || !VALID_CLASS_ID_REGEX.test(cleanClassId)) {
    throw new BtvnLookupError(
      "Thiếu hoặc sai định dạng mã lớp (classId).",
      400,
      "INVALID_CLASS_ID"
    );
  }

  const forceLiveScrape = Boolean(params?.forceLiveScrape);
  const cacheOnly = Boolean(params?.cacheOnly);
  if (cacheOnly && forceLiveScrape) {
    throw new BtvnLookupError(
      "Không thể bật đồng thời 'cacheOnly' và 'forceLiveScrape'.",
      400,
      "CONFLICTING_FLAGS"
    );
  }

  if (isRoboticsClassCode(cleanClassId)) {
    throw new BtvnLookupError(
      `Lớp Robotics (${cleanClassId}) không có bài tập về nhà trên tab Chấm bài LMS.`,
      400,
      "ROBOTICS_NOT_SUPPORTED"
    );
  }

  const sessionNumber = params?.sessionNumber;
  if (typeof sessionNumber !== "number" || !Number.isInteger(sessionNumber)) {
    throw new BtvnLookupError(
      "Số buổi học (sessionNumber) phải là số nguyên từ 2 đến 14.",
      400,
      "INVALID_SESSION_NUMBER"
    );
  }
  if (sessionNumber < 2) {
    throw new BtvnLookupError(
      "Buổi 1 chưa có BTVN buổi trước để kiểm tra (yêu cầu từ Buổi 2 trở lên).",
      400,
      "SESSION_TOO_LOW"
    );
  }
  if (sessionNumber > 14) {
    throw new BtvnLookupError(
      "Số buổi học (sessionNumber) không được vượt quá 14.",
      400,
      "INVALID_SESSION_NUMBER"
    );
  }

  const targetHomeworkSession = sessionNumber - 1;

  const allDbStudents = studentRepo.findByClass(cleanClassId, false);
  const activeDbStudents = studentRepo.findByClass(cleanClassId, true);
  if (allDbStudents.length > 0 && activeDbStudents.length === 0) {
    throw new BtvnLookupError(
      `Lớp ${cleanClassId} hiện không có học viên đang theo học (active).`,
      400,
      "NO_ACTIVE_STUDENTS"
    );
  }

  const resolved = await resolveMatrixSource(
    cleanClassId,
    targetHomeworkSession,
    forceLiveScrape,
    cacheOnly,
    activeDbStudents
  );

  if (!resolved.matrixData) {
    return buildEmptyStructuredResult({
      classId: cleanClassId,
      sessionNumber,
      targetHomeworkSession,
      status: resolved.earlyStatus || "CACHE_MISS",
      cacheHit: resolved.earlyStatus === "NO_HOMEWORK_ASSIGNED",
      needsTeacherConfirm: resolved.earlyStatus !== "NO_HOMEWORK_ASSIGNED",
      statusMessage:
        resolved.earlyMessage ||
        `Chưa có dữ liệu BTVN Buổi ${targetHomeworkSession} trong bộ nhớ đệm.`,
      source: resolved.earlySource || "NONE",
      totalActiveStudents: activeDbStudents.length,
      scrapedAt: resolved.earlyScrapedAt ?? null,
    });
  }

  const matrixData = resolved.matrixData;
  const homeworkColumns = (matrixData.columns || []).filter(
    (col) => !isExcludedCheckpointOrFinalColumn(col)
  );
  const matchingColumns = homeworkColumns.filter(
    (col) => Number(col?.sessionNumber) === targetHomeworkSession
  );

  // Reject ambiguous multi-column matches (NEVER blindly pick matchingColumns[0]!)
  if (matchingColumns.length > 1) {
    return buildEmptyStructuredResult({
      classId: cleanClassId,
      sessionNumber,
      targetHomeworkSession,
      status: "AMBIGUOUS_COLUMNS",
      cacheHit: matrixData.source !== "LIVE_SCRAPE",
      needsTeacherConfirm: true,
      statusMessage: `Phát hiện ${matchingColumns.length} cột BTVN cùng thuộc Buổi ${targetHomeworkSession} (${matchingColumns
        .map((c) => c.title)
        .join(", ")}). Không thể tự chọn cột, vui lòng kiểm tra trực tiếp trên LMS.`,
      source: matrixData.source,
      totalActiveStudents: activeDbStudents.length || (matrixData.rows || []).filter((r) => r.isActive !== false).length,
      columnId: "",
      columnTitle: matchingColumns.map((c) => c.title).join(" | "),
      scrapedAt: matrixData.scrapedAt,
    });
  }

  if (matchingColumns.length === 0) {
    if (
      cacheOnly &&
      isConfirmedNoHomeworkColumn(
        matrixData.columns || [],
        matrixData.rows || [],
        targetHomeworkSession,
        activeDbStudents
      )
    ) {
      return buildEmptyStructuredResult({
        classId: cleanClassId,
        sessionNumber,
        targetHomeworkSession,
        status: "NO_HOMEWORK_ASSIGNED",
        cacheHit: true,
        needsTeacherConfirm: false,
        statusMessage: `Buổi ${targetHomeworkSession} của lớp ${cleanClassId} không có cột BTVN trên LMS.`,
        source: matrixData.source,
        totalActiveStudents: activeDbStudents.length,
        scrapedAt: matrixData.scrapedAt,
      });
    }
    throw new BtvnLookupError(
      `Lớp ${cleanClassId} chưa có cột BTVN cho Buổi ${targetHomeworkSession} trên LMS (buổi này chỉ có cột Checkpoint hoặc chưa mở bài tập).`,
      400,
      "MISSING_BTVN_COLUMN"
    );
  }

  const targetCol = matchingColumns[0];

  let roster: RosterStudentItem[] = [];
  if (allDbStudents.length > 0) {
    roster = activeDbStudents.map((s: StudentRecord) => ({
      studentId: String(s.studentId || "").trim(),
      lmsStudentId: String((s as any).lmsStudentId || "").trim() || undefined,
      fullName: String(s.fullName || "").trim(),
    }));
  } else {
    const seenFallbackIds = new Set<string>();
    for (const r of matrixData.rows || []) {
      if (r.isActive === false) continue;
      const sid = String(r.studentId || "").trim();
      if (sid && seenFallbackIds.has(sid)) continue;
      if (sid) seenFallbackIds.add(sid);
      roster.push({
        studentId: sid,
        fullName: String(r.fullName || "").trim(),
      });
    }
    if (roster.length === 0) {
      throw new BtvnLookupError(
        `Lớp ${cleanClassId} chưa có danh sách học viên đang theo học.`,
        400,
        "NO_ACTIVE_STUDENTS"
      );
    }
  }

  // Name disambiguation across the full active class roster (`Z-name`)
  const disambiguatedEntries = disambiguateZaloNames(roster.map((s) => s.fullName));
  const disambiguationByRosterIdx = new Map<
    number,
    { displayName: string; hasDuplicateFullName: boolean }
  >();
  for (let i = 0; i < roster.length; i++) {
    const entry = disambiguatedEntries[i];
    disambiguationByRosterIdx.set(i, {
      displayName: entry?.displayName || formatShortZaloName(roster[i].fullName),
      hasDuplicateFullName: Boolean(entry?.hasDuplicateFullName),
    });
  }

  // =========================================================================
  // STRICT 1-TO-1 ORDER-INVARIANT ROSTER MATCHING (`M01-M06`)
  // =========================================================================
  const rosterById = new Map<string, RosterStudentItem>();
  const rosterByExactName = new Map<string, RosterStudentItem[]>();

  for (const stu of roster) {
    if (stu.studentId) rosterById.set(stu.studentId, stu);
    if (stu.lmsStudentId && !rosterById.has(stu.lmsStudentId)) {
      rosterById.set(stu.lmsStudentId, stu);
    }
    const exact = normalizeVietnameseExact(stu.fullName);
    if (exact) {
      const list = rosterByExactName.get(exact) || [];
      list.push(stu);
      rosterByExactName.set(exact, list);
    }
  }

  const allRows = Array.isArray(matrixData.rows) ? matrixData.rows : [];
  const conflictedStudentReason = new Map<string, string>();
  const rowToStudentIds = new Map<number, Set<string>>();
  const studentToRowIndices = new Map<string, number[]>();
  const quarantinedRowIndices = new Set<number>();

  const linkRowToStudent = (rIdx: number, stuId: string) => {
    let rSet = rowToStudentIds.get(rIdx);
    if (!rSet) {
      rSet = new Set<string>();
      rowToStudentIds.set(rIdx, rSet);
    }
    rSet.add(stuId);

    let sArr = studentToRowIndices.get(stuId);
    if (!sArr) {
      sArr = [];
      studentToRowIndices.set(stuId, sArr);
    }
    if (!sArr.includes(rIdx)) {
      sArr.push(rIdx);
    }
  };

  // Count ID-less rows by exact Vietnamese diacritics name (for safe 1-to-1 ID-less fallback ONLY)
  const idlessRowsByExactName = new Map<string, number[]>();

  for (let rIdx = 0; rIdx < allRows.length; rIdx++) {
    const row = allRows[rIdx];
    const rowSid = String(row?.studentId || "").trim();
    const rowUid = String(row?.studentUid || "").trim();
    const rowExactName = normalizeVietnameseExact(row?.fullName || "");

    const sidMatch = rowSid ? rosterById.get(rowSid) : undefined;
    const uidMatch = rowUid ? rosterById.get(rowUid) : undefined;

    // M06: Single row carries IDs belonging to TWO DIFFERENT roster students -> quarantine row, flag BOTH!
    if (sidMatch && uidMatch && sidMatch.studentId !== uidMatch.studentId) {
      quarantinedRowIndices.add(rIdx);
      conflictedStudentReason.set(sidMatch.studentId, "ROW_ID_COLLISION");
      conflictedStudentReason.set(uidMatch.studentId, "ROW_ID_COLLISION");
      continue;
    }

    // M03: Row has an explicit different studentId (e.g. 'S2') while studentUid matches roster 'S1'
    if (!sidMatch && uidMatch && rowSid && rowSid !== uidMatch.studentId && rowSid !== uidMatch.lmsStudentId) {
      const uidExactName = normalizeVietnameseExact(uidMatch.fullName);
      if (!rowExactName || rowExactName !== uidExactName) {
        quarantinedRowIndices.add(rIdx);
        conflictedStudentReason.set(uidMatch.studentId, "ROW_ID_NAME_MISMATCH");
        continue;
      }
    }

    if (sidMatch) {
      linkRowToStudent(rIdx, sidMatch.studentId);
      continue;
    }
    if (uidMatch) {
      linkRowToStudent(rIdx, uidMatch.studentId);
      continue;
    }

    // NEVER fall back to name matching when row has an explicit ID (e.g. S02 vs roster S01)!
    if (!rowSid && !rowUid && rowExactName) {
      const idlessArr = idlessRowsByExactName.get(rowExactName) || [];
      idlessArr.push(rIdx);
      idlessRowsByExactName.set(rowExactName, idlessArr);
    }
  }

  // Phase 2: ID-less exact diacritic 1-to-1 fallback (NFC + vi-VN lowercase; blocks Nguyễn Hòa vs Nguyễn Hoa)
  for (const [exactName, rIndices] of idlessRowsByExactName.entries()) {
    if (rIndices.length !== 1) continue;
    const rosterMatches = rosterByExactName.get(exactName) || [];
    if (rosterMatches.length !== 1) continue;
    const stu = rosterMatches[0];
    if (conflictedStudentReason.has(stu.studentId)) continue;
    if ((studentToRowIndices.get(stu.studentId) || []).length > 0) continue;
    linkRowToStudent(rIndices[0], stu.studentId);
  }

  // Phase 3: Enforce 1-to-1 invariant (no row may ever match 2 different students)
  for (const [rIdx, stuIdSet] of rowToStudentIds.entries()) {
    if (stuIdSet.size > 1) {
      quarantinedRowIndices.add(rIdx);
      for (const stuId of stuIdSet) {
        conflictedStudentReason.set(stuId, "ONE_ROW_MULTIPLE_STUDENTS");
      }
    }
  }

  // Determine column-level Quiz presence and expected practice tasks/indices across valid active rows
  let classHasQuizForColumn = false;
  let classExpectedPracticeTasks = 0;
  const classObservedPracticeTaskIndices = new Set<number>();
  let classHasAnyUnnumberedPracticeTask = false;
  for (let rIdx = 0; rIdx < allRows.length; rIdx++) {
    if (quarantinedRowIndices.has(rIdx)) continue;
    const row = allRows[rIdx];
    if (row?.isActive === false) continue;
    const cell = row?.cells?.[targetCol.columnId] as ZaloHomeworkCellInput | undefined;
    if (!cell) continue;
    if (
      cell.hasQuizTask === true ||
      (typeof cell.quizScore === "number" && Number.isFinite(cell.quizScore))
    ) {
      classHasQuizForColumn = true;
    }
    const tasks = Array.isArray(cell.practiceTasks) ? cell.practiceTasks : [];
    const rowDistinctTaskKeys = new Set<string>();
    for (let tIdx = 0; tIdx < tasks.length; tIdx++) {
      const idxVal = extractPracticeTaskIndex(tasks[tIdx]);
      if (idxVal !== null) {
        classObservedPracticeTaskIndices.add(idxVal);
        rowDistinctTaskKeys.add(`IDX:${idxVal}`);
      } else {
        classHasAnyUnnumberedPracticeTask = true;
        const subId = tasks[tIdx]?.submissionId ? String(tasks[tIdx].submissionId).trim() : "";
        rowDistinctTaskKeys.add(subId ? `SUB:${subId}` : `UNNUM:${tIdx}`);
      }
    }
    const exp = Math.max(
      typeof cell.expectedPracticeTaskCount === "number" ? cell.expectedPracticeTaskCount : 0,
      rowDistinctTaskKeys.size,
      classObservedPracticeTaskIndices.size
    );
    if (exp > classExpectedPracticeTasks) {
      classExpectedPracticeTasks = exp;
    }
  }

  const classExpectedPracticeTaskIndicesSet = new Set<number>(classObservedPracticeTaskIndices);
  if (
    !classHasAnyUnnumberedPracticeTask &&
    (classObservedPracticeTaskIndices.size > 0 || classExpectedPracticeTasks >= 2) &&
    classExpectedPracticeTaskIndicesSet.size < classExpectedPracticeTasks
  ) {
    for (let k = 1; k <= classExpectedPracticeTasks; k++) {
      if (classExpectedPracticeTaskIndicesSet.size >= classExpectedPracticeTasks) break;
      classExpectedPracticeTaskIndicesSet.add(k);
    }
  }
  const classExpectedPracticeTaskIndices = Array.from(classExpectedPracticeTaskIndicesSet).sort(
    (a, b) => a - b
  );
  const evalOptions = {
    requireQuiz: classHasQuizForColumn,
    expectedPracticeTasks: classExpectedPracticeTasks || undefined,
    expectedPracticeTaskIndices:
      classExpectedPracticeTaskIndices.length > 0
        ? classExpectedPracticeTaskIndices
        : undefined,
  };

  const doneStudentIds: string[] = [];
  const redoStudentIds: string[] = [];
  const redoRawNames: string[] = [];
  const redoDisplayNames: string[] = [];
  const unsubmittedStudentIds: string[] = [];
  const unsubmittedRawNames: string[] = [];
  const unsubmittedDisplayNames: string[] = [];
  const needsReviewStudents: BtvnNeedsReviewStudent[] = [];
  let sawLegacyUnmarkedCell = false;

  for (let i = 0; i < roster.length; i++) {
    const stu = roster[i];
    const nameMeta = disambiguationByRosterIdx.get(i) || {
      displayName: formatShortZaloName(stu.fullName),
      hasDuplicateFullName: false,
    };

    const pushNeedsReview = (reason: string, rawText?: string, taskIndices?: number[]) => {
      needsReviewStudents.push({
        studentId: stu.studentId,
        fullName: stu.fullName,
        displayName: nameMeta.displayName,
        reason,
        ...(rawText !== undefined ? { rawText } : {}),
        ...(taskIndices && taskIndices.length > 0 ? { taskIndices } : {}),
      });
    };

    const conflictReason = conflictedStudentReason.get(stu.studentId);
    if (conflictReason) {
      pushNeedsReview(conflictReason);
      continue;
    }

    const rowIndices = (studentToRowIndices.get(stu.studentId) || []).filter(
      (idx) => !quarantinedRowIndices.has(idx)
    );
    if (rowIndices.length === 0) {
      pushNeedsReview("MISSING_SCORE_ROW");
      continue;
    }

    const matchedRows = rowIndices.map((idx) => allRows[idx]);

    // M04: Reject inactive score row contradicting active roster
    if (matchedRows.some((r) => r?.isActive === false)) {
      pushNeedsReview("INACTIVE_ROW_CONTRADICTS_ACTIVE_ROSTER");
      continue;
    }

    // M01 / M02: Order-invariant duplicate row detection for same student ID
    if (matchedRows.length > 1) {
      const evaluatedList = matchedRows.map((r) => {
        const c = r?.cells?.[targetCol.columnId] as ZaloHomeworkCellInput | undefined;
        return {
          cell: c,
          evalRes: evaluateZaloHomeworkCellStatus(c, evalOptions),
        };
      });
      const distinctStatuses = new Set(evaluatedList.map((item) => item.evalRes.status));
      const distinctRawStatuses = new Set(
        evaluatedList.map((item) => String(item.cell?.status || "").trim().toUpperCase())
      );
      const distinctTaskSigs = new Set(
        evaluatedList.map(
          (item) =>
            `R:${(item.evalRes.redoTaskIndices || []).join(",")}|U:${(
              item.evalRes.unsubmittedTaskIndices || []
            ).join(",")}|N:${(item.evalRes.needsReviewTaskIndices || []).join(",")}|NR:${
              item.evalRes.needsReviewReason || ""
            }`
        )
      );
      if (
        distinctStatuses.size > 1 ||
        distinctRawStatuses.size > 1 ||
        distinctTaskSigs.size > 1 ||
        evaluatedList.some((item) => item.evalRes.status === "NEEDS_REVIEW")
      ) {
        pushNeedsReview("DUPLICATE_ROW_CONFLICT");
        continue;
      }
    }

    const chosenRow = matchedRows[0];
    const cell = chosenRow?.cells?.[targetCol.columnId] as ZaloHomeworkCellInput | undefined;
    if (cell && !cell.observationKind) {
      sawLegacyUnmarkedCell = true;
    }

    const evalRes = evaluateZaloHomeworkCellStatus(cell, evalOptions);

    if (evalRes.status === "DONE") {
      doneStudentIds.push(stu.studentId);
    } else if (evalRes.status === "REDO_REQUESTED") {
      if (nameMeta.hasDuplicateFullName) {
        const combinedTasks = Array.from(
          new Set([
            ...(evalRes.redoTaskIndices || []),
            ...(evalRes.unsubmittedTaskIndices || []),
            ...(evalRes.needsReviewTaskIndices || []),
          ])
        ).sort((a, b) => a - b);
        pushNeedsReview("DUPLICATE_FULL_NAME_IN_CLASS", cell?.rawText, combinedTasks);
      } else {
        redoStudentIds.push(stu.studentId);
        redoRawNames.push(stu.fullName);
        redoDisplayNames.push(
          formatBtvnStudentWithTasks(nameMeta.displayName, evalRes.redoTaskIndices)
        );
        // Mixed cell (e.g. Task 1 = REDO + Task 2 = EXPLICIT_NOT_SUBMITTED): report BOTH cleanly!
        if (evalRes.unsubmittedTaskIndices && evalRes.unsubmittedTaskIndices.length > 0) {
          unsubmittedStudentIds.push(stu.studentId);
          unsubmittedRawNames.push(stu.fullName);
          unsubmittedDisplayNames.push(
            formatBtvnStudentWithTasks(nameMeta.displayName, evalRes.unsubmittedTaskIndices)
          );
        }
        // Mixed cell with unverified/missing sibling task (e.g. Task 1 = REDO + Task 2 = IN_PROGRESS/missing):
        // surface Task 2 in `needsReviewStudents` so `status: "NEEDS_REVIEW"` & `needsTeacherConfirm: true`!
        if (evalRes.needsReviewTaskIndices && evalRes.needsReviewTaskIndices.length > 0) {
          pushNeedsReview(
            evalRes.needsReviewReason || "MIXED_TASK_NEEDS_REVIEW",
            cell?.rawText,
            evalRes.needsReviewTaskIndices
          );
        }
      }
    } else if (evalRes.status === "NOT_SUBMITTED") {
      if (nameMeta.hasDuplicateFullName) {
        const combinedTasks = Array.from(
          new Set([
            ...(evalRes.unsubmittedTaskIndices || []),
            ...(evalRes.needsReviewTaskIndices || []),
          ])
        ).sort((a, b) => a - b);
        pushNeedsReview(
          "DUPLICATE_FULL_NAME_IN_CLASS",
          cell?.rawText,
          combinedTasks
        );
      } else {
        unsubmittedStudentIds.push(stu.studentId);
        unsubmittedRawNames.push(stu.fullName);
        unsubmittedDisplayNames.push(
          formatBtvnStudentWithTasks(nameMeta.displayName, evalRes.unsubmittedTaskIndices)
        );
        // Mixed cell with missing/unverified sibling task (e.g. Task 1 = NOT_SUBMITTED + Task 2 missing):
        // surface Task 2 in `needsReviewStudents` so `status: "NEEDS_REVIEW"` & `needsTeacherConfirm: true`!
        if (evalRes.needsReviewTaskIndices && evalRes.needsReviewTaskIndices.length > 0) {
          pushNeedsReview(
            evalRes.needsReviewReason || "MIXED_TASK_NEEDS_REVIEW",
            cell?.rawText,
            evalRes.needsReviewTaskIndices
          );
        }
      }
    } else {
      // B5 (v3.9.44): On mixed NEEDS_REVIEW cells (e.g. Task 1 = explicit NOT_SUBMITTED + Task 2 = IN_PROGRESS),
      // ALWAYS push to needsReviewStudents (keeping status="NEEDS_REVIEW" & needsTeacherConfirm=true),
      // AND also surface any confirmed numbered unsubmitted/redo task(s) in teacher preview lists (never uncertain tasks!).
      if (nameMeta.hasDuplicateFullName) {
        const combinedTasks = Array.from(
          new Set([
            ...(evalRes.redoTaskIndices || []),
            ...(evalRes.unsubmittedTaskIndices || []),
            ...(evalRes.needsReviewTaskIndices || []),
          ])
        ).sort((a, b) => a - b);
        pushNeedsReview(
          (evalRes.redoTaskIndices && evalRes.redoTaskIndices.length > 0) ||
            (evalRes.unsubmittedTaskIndices && evalRes.unsubmittedTaskIndices.length > 0)
            ? "DUPLICATE_FULL_NAME_IN_CLASS"
            : evalRes.reason,
          cell?.rawText,
          combinedTasks
        );
      } else {
        if (evalRes.redoTaskIndices && evalRes.redoTaskIndices.length > 0) {
          redoStudentIds.push(stu.studentId);
          redoRawNames.push(stu.fullName);
          redoDisplayNames.push(
            formatBtvnStudentWithTasks(nameMeta.displayName, evalRes.redoTaskIndices)
          );
        }
        if (evalRes.unsubmittedTaskIndices && evalRes.unsubmittedTaskIndices.length > 0) {
          unsubmittedStudentIds.push(stu.studentId);
          unsubmittedRawNames.push(stu.fullName);
          unsubmittedDisplayNames.push(
            formatBtvnStudentWithTasks(nameMeta.displayName, evalRes.unsubmittedTaskIndices)
          );
        }
        pushNeedsReview(evalRes.reason, cell?.rawText, evalRes.needsReviewTaskIndices);
      }
    }
  }

  // B1 (v3.9.44): Bidirectional DB <-> LMS roster check.
  // Any non-quarantined active LMS row that did NOT match any student in local `roster`
  // (e.g. newly added active student on LMS not yet synced to SQLite) MUST trigger NEEDS_REVIEW
  // so "Cả lớp đã nộp đầy đủ" is strictly BLOCKED until teacher syncs/reconciles!
  const extraActiveSeenKeys = new Set<string>();
  for (let rIdx = 0; rIdx < allRows.length; rIdx++) {
    if (quarantinedRowIndices.has(rIdx)) continue;
    const row = allRows[rIdx];
    if (!row || row.isActive === false) continue;
    const matchedStuSet = rowToStudentIds.get(rIdx);
    if (matchedStuSet && matchedStuSet.size > 0) continue;

    const extraSid = String(row.studentId || row.studentUid || `LMS_EXTRA_ROW_${rIdx + 1}`).trim();
    const extraFullName = String(row.fullName || extraSid).trim();
    const dedupeKey = `${extraSid}||${normalizeVietnameseExact(extraFullName)}`;
    if (extraActiveSeenKeys.has(dedupeKey)) continue;
    extraActiveSeenKeys.add(dedupeKey);

    const extraCell = row.cells?.[targetCol.columnId] as ZaloHomeworkCellInput | undefined;
    needsReviewStudents.push({
      studentId: extraSid,
      fullName: extraFullName,
      displayName: formatShortZaloName(extraFullName) || extraFullName,
      reason: "EXTRA_ACTIVE_STUDENT_ON_LMS",
      ...(extraCell?.rawText !== undefined ? { rawText: extraCell.rawText } : {}),
    });
  }

  const needsTeacherConfirm =
    needsReviewStudents.length > 0 ||
    sawLegacyUnmarkedCell ||
    matrixData.source === "REPORT_CARD_SNAPSHOT";

  const finalStatus: BtvnLookupStatus =
    needsReviewStudents.length > 0 ? "NEEDS_REVIEW" : "OK";

  // NEVER generate a 100%-submitted claim when ANY student is in needsReviewStudents!
  let part2Text = "";
  if (unsubmittedDisplayNames.length > 0 || redoDisplayNames.length > 0) {
    part2Text = buildBtvnPart2({
      unsubmittedNames: unsubmittedDisplayNames,
      redoNames: redoDisplayNames,
      hasConfirmedDeadlineTiming: false,
      totalExpectedStudents: roster.length,
      preformattedNames: true,
    });
  } else if (
    needsReviewStudents.length === 0 &&
    doneStudentIds.length === roster.length &&
    roster.length > 0
  ) {
    part2Text = buildBtvnPart2({
      unsubmittedNames: [],
      redoNames: [],
      hasConfirmedDeadlineTiming: false,
      totalExpectedStudents: roster.length,
      preformattedNames: true,
    });
  }

  return {
    classId: cleanClassId,
    sessionNumber,
    targetHomeworkSession,
    status: finalStatus,
    cacheHit: matrixData.source !== "LIVE_SCRAPE",
    needsTeacherConfirm,
    columnId: String(targetCol.columnId),
    columnTitle: String(targetCol.title || `Homework ${targetHomeworkSession}`),
    source: matrixData.source,
    totalActiveStudents: roster.length,
    doneStudentIds,
    redoStudentIds,
    redoRawNames,
    redoDisplayNames,
    unsubmittedStudentIds,
    unsubmittedRawNames,
    unsubmittedDisplayNames,
    unsubmittedShortNames: [...unsubmittedDisplayNames],
    needsReviewStudents,
    part2Text,
    scrapedAt: matrixData.scrapedAt,
  };
}

// =========================================================================
// SAFE BTVN IMAGE OCR PARSER (`I01-I03`, `Q23`)
// =========================================================================

export interface ParsedBtvnImageOcrResult {
  valid: boolean;
  code?: string;
  error?: string;
  previewOnly: true;
  verifiedFullClass: false;
  canClaimAllSubmitted: false;
  unsubmittedRawNames: string[];
  unsubmittedShortNames: string[];
  redoRawNames: string[];
  redoShortNames: string[];
  needsReviewStudents?: BtvnNeedsReviewStudent[];
  totalStudentsInImage: number;
  hasTruncationOrCutOff: boolean;
  part2Text: string;
  warning: string;
}

/**
 * Strictly validates Gemini Vision OCR JSON output for BTVN screenshots (`I01-I03`, `Q23`, v3.9.44 OCR roster guard).
 * - Always returns `previewOnly: true`, `verifiedFullClass: false`, `canClaimAllSubmitted: false`.
 * - NEVER outputs "100% hoàn thành" when JSON is empty `{}`, `totalStudentsInImage <= 0`,
 *   truncated, or coverage is unverified (AI-counted rows can never confirm full class roster!).
 * - Separates `redoRawNames` from `unsubmittedRawNames`.
 * - When `classRosterFullNames` is provided, strictly validates every OCR name against the class roster:
 *   duplicate full names (`DUPLICATE_FULL_NAME_IN_CLASS`), ambiguous short names (`AMBIGUOUS_SHORT_NAME_IN_CLASS`),
 *   and off-roster names (`NOT_ON_CLASS_ROSTER`) are moved to `needsReviewStudents` and excluded from
 *   `unsubmittedShortNames`, `redoShortNames`, and `part2Text`.
 */
export function parseBtvnImageOcrResponse(
  rawText: string,
  options?: {
    expectedActiveStudents?: number;
    classRosterFullNames?: string[];
  }
): ParsedBtvnImageOcrResult {
  const cleanedRaw = String(rawText || "")
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();

  let parsed: any;
  try {
    parsed = JSON.parse(cleanedRaw);
  } catch {
    return {
      valid: false,
      code: "OCR_INVALID_JSON",
      error: "AI không trả về dữ liệu JSON hợp lệ khi đọc ảnh BTVN.",
      previewOnly: true,
      verifiedFullClass: false,
      canClaimAllSubmitted: false,
      unsubmittedRawNames: [],
      unsubmittedShortNames: [],
      redoRawNames: [],
      redoShortNames: [],
      needsReviewStudents: [],
      totalStudentsInImage: 0,
      hasTruncationOrCutOff: true,
      part2Text: "",
      warning:
        "Không đọc được cấu trúc danh sách từ ảnh BTVN. Tuyệt đối không tự kết luận cả lớp đã hoàn thành 100%.",
    };
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {
      valid: false,
      code: "OCR_EMPTY_OR_INVALID",
      error: "Phản hồi OCR ảnh BTVN rỗng hoặc sai cấu trúc đối tượng.",
      previewOnly: true,
      verifiedFullClass: false,
      canClaimAllSubmitted: false,
      unsubmittedRawNames: [],
      unsubmittedShortNames: [],
      redoRawNames: [],
      redoShortNames: [],
      needsReviewStudents: [],
      totalStudentsInImage: 0,
      hasTruncationOrCutOff: true,
      part2Text: "",
      warning:
        "Ảnh BTVN không chứa dữ liệu danh sách hợp lệ. Vui lòng chụp rõ đầy đủ bảng hoặc lấy trực tiếp từ LMS.",
    };
  }

  const rawTotal = parsed.totalStudentsInImage;
  const totalStudentsInImage =
    typeof rawTotal === "number" && Number.isInteger(rawTotal) && rawTotal > 0 ? rawTotal : 0;
  const hasExplicitUnsubArray = Array.isArray(parsed.unsubmittedStudents);
  const hasExplicitRedoArray = Array.isArray(parsed.redoStudents);

  if (totalStudentsInImage <= 0 || !hasExplicitUnsubArray) {
    return {
      valid: false,
      code: "OCR_EMPTY_OR_INVALID",
      error:
        "Không nhận diện được sĩ số hợp lệ hoặc thiếu trường 'unsubmittedStudents' từ ảnh chụp BTVN.",
      previewOnly: true,
      verifiedFullClass: false,
      canClaimAllSubmitted: false,
      unsubmittedRawNames: [],
      unsubmittedShortNames: [],
      redoRawNames: [],
      redoShortNames: [],
      needsReviewStudents: [],
      totalStudentsInImage: 0,
      hasTruncationOrCutOff: true,
      part2Text: "",
      warning:
        "Không thể xác nhận danh sách học viên từ ảnh chụp BTVN (dữ liệu trống hoặc thiếu sĩ số). Không tự kết luận cả lớp đã hoàn thành 100%.",
    };
  }

  const cleanNames = (arr: unknown[]): string[] =>
    Array.from(
      new Set(
        arr
          .map((n) => String(n ?? "").normalize("NFC").trim())
          .filter(Boolean)
      )
    );

  const unsubmittedRawNames = cleanNames(parsed.unsubmittedStudents);
  const redoRawNames = hasExplicitRedoArray ? cleanNames(parsed.redoStudents) : [];
  const hasTruncationOrCutOff =
    parsed.hasTruncationOrCutOff === true || parsed.isTableComplete === false;

  const providedRoster = Array.isArray(options?.classRosterFullNames)
    ? options!.classRosterFullNames!
        .map((n) => String(n ?? "").normalize("NFC").trim())
        .filter(Boolean)
    : [];
  const hasClassRoster = providedRoster.length > 0;

  const needsReviewStudents: BtvnNeedsReviewStudent[] = [];
  let unsubmittedShortNames: string[] = [];
  let redoShortNames: string[] = [];

  if (hasClassRoster) {
    const disambiguatedRoster = disambiguateZaloNames(providedRoster);
    const rosterByExactFull = new Map<
      string,
      Array<{ fullName: string; displayName: string; hasDuplicateFullName: boolean }>
    >();
    const rosterByExactShort = new Map<
      string,
      Array<{ fullName: string; displayName: string; hasDuplicateFullName: boolean }>
    >();

    for (const d of disambiguatedRoster) {
      const fullKey = normalizeVietnameseExact(d.fullName);
      if (fullKey) {
        const list = rosterByExactFull.get(fullKey) || [];
        list.push(d);
        rosterByExactFull.set(fullKey, list);
      }
      const shortKey = normalizeVietnameseExact(d.shortName);
      if (shortKey) {
        const list = rosterByExactShort.get(shortKey) || [];
        list.push(d);
        rosterByExactShort.set(shortKey, list);
      }
    }

    const reviewSeen = new Set<string>();
    const resolveOcrListAgainstRoster = (names: string[], prefix: "UNSUBMITTED" | "REDO"): string[] => {
      const accepted: string[] = [];
      for (let idx = 0; idx < names.length; idx++) {
        const rawName = names[idx];
        const ocrKey = normalizeVietnameseExact(rawName);
        if (!ocrKey) continue;

        const exactFullMatches = rosterByExactFull.get(ocrKey) || [];
        if (exactFullMatches.length === 1 && !exactFullMatches[0].hasDuplicateFullName) {
          if (!accepted.includes(exactFullMatches[0].displayName)) {
            accepted.push(exactFullMatches[0].displayName);
          }
          continue;
        }
        if (exactFullMatches.length > 0) {
          const dedupe = `${ocrKey}||DUPLICATE_FULL_NAME_IN_CLASS`;
          if (!reviewSeen.has(dedupe)) {
            reviewSeen.add(dedupe);
            needsReviewStudents.push({
              studentId: `OCR_${prefix}_${idx + 1}`,
              fullName: rawName,
              displayName: rawName,
              reason: "DUPLICATE_FULL_NAME_IN_CLASS",
              rawText: rawName,
            });
          }
          continue;
        }

        const exactShortMatches = rosterByExactShort.get(ocrKey) || [];
        if (exactShortMatches.length === 1 && !exactShortMatches[0].hasDuplicateFullName) {
          if (!accepted.includes(exactShortMatches[0].displayName)) {
            accepted.push(exactShortMatches[0].displayName);
          }
          continue;
        }
        if (exactShortMatches.length > 1) {
          const allDupFull = exactShortMatches.every((m) => m.hasDuplicateFullName);
          const reason = allDupFull ? "DUPLICATE_FULL_NAME_IN_CLASS" : "AMBIGUOUS_SHORT_NAME_IN_CLASS";
          const dedupe = `${ocrKey}||${reason}`;
          if (!reviewSeen.has(dedupe)) {
            reviewSeen.add(dedupe);
            needsReviewStudents.push({
              studentId: `OCR_${prefix}_${idx + 1}`,
              fullName: rawName,
              displayName: formatShortZaloName(rawName) || rawName,
              reason,
              rawText: rawName,
            });
          }
          continue;
        }

        const dedupe = `${ocrKey}||NOT_ON_CLASS_ROSTER`;
        if (!reviewSeen.has(dedupe)) {
          reviewSeen.add(dedupe);
          needsReviewStudents.push({
            studentId: `OCR_${prefix}_${idx + 1}`,
            fullName: rawName,
            displayName: formatShortZaloName(rawName) || rawName,
            reason: "NOT_ON_CLASS_ROSTER",
            rawText: rawName,
          });
        }
      }
      return accepted;
    };

    unsubmittedShortNames = resolveOcrListAgainstRoster(unsubmittedRawNames, "UNSUBMITTED");
    redoShortNames = resolveOcrListAgainstRoster(redoRawNames, "REDO");
  } else {
    const rosterPool = [...unsubmittedRawNames, ...redoRawNames];
    const disambiguated = disambiguateZaloNames(rosterPool);
    const displayByExact = new Map<string, string>();
    for (const d of disambiguated) {
      const k = normalizeVietnameseExact(d.fullName);
      if (k && !displayByExact.has(k)) displayByExact.set(k, d.displayName);
    }
    const mapDisplay = (names: string[]): string[] =>
      names.map((n) => displayByExact.get(normalizeVietnameseExact(n)) || formatShortZaloName(n));

    unsubmittedShortNames = mapDisplay(unsubmittedRawNames);
    redoShortNames = mapDisplay(redoRawNames);
  }

  const expectedActive =
    typeof options?.expectedActiveStudents === "number" &&
    Number.isInteger(options.expectedActiveStudents) &&
    options.expectedActiveStudents > 0
      ? options.expectedActiveStudents
      : null;

  const warnings: string[] = [];
  if (hasTruncationOrCutOff) {
    warnings.push("Ảnh chụp có dấu hiệu bị cắt hoặc chưa hiển thị hết bảng danh sách học viên.");
  }
  if (expectedActive !== null && totalStudentsInImage < expectedActive) {
    warnings.push(
      `Ảnh OCR chỉ nhận diện ${totalStudentsInImage}/${expectedActive} học viên đang theo học trong lớp.`
    );
  }
  if (needsReviewStudents.length > 0) {
    warnings.push(
      `Có ${needsReviewStudents.length} tên từ ảnh OCR bị trùng họ tên trong lớp hoặc không khớp danh sách lớp nên đã được tách sang mục cần đối chiếu.`
    );
  }
  if (unsubmittedShortNames.length === 0 && redoShortNames.length === 0) {
    warnings.push(
      `Ảnh OCR nhận diện ${totalStudentsInImage} học viên nhưng không thể tự xác minh đủ sĩ số cả lớp từ ảnh chụp. Giáo viên vui lòng tự kiểm tra trước khi xác nhận cả lớp đã nộp đủ.`
    );
  } else {
    warnings.push(
      `Kết quả OCR chỉ mang tính xem trước (${totalStudentsInImage} học viên trong ảnh); giáo viên vui lòng đối chiếu lại tên trước khi gắn vào Zalo.`
    );
  }

  // NEVER auto-generate "100% hoàn thành" from OCR! Only generate preview Part 2 when there are verified unsubmitted/redo names.
  const part2Text =
    unsubmittedShortNames.length > 0 || redoShortNames.length > 0
      ? buildBtvnPart2({
          unsubmittedNames: unsubmittedShortNames,
          redoNames: redoShortNames,
          hasConfirmedDeadlineTiming: false,
          preformattedNames: true,
        })
      : "";

  return {
    valid: true,
    previewOnly: true,
    verifiedFullClass: false,
    canClaimAllSubmitted: false,
    unsubmittedRawNames,
    unsubmittedShortNames,
    redoRawNames,
    redoShortNames,
    needsReviewStudents,
    totalStudentsInImage,
    hasTruncationOrCutOff,
    part2Text,
    warning: warnings.join(" "),
  };
}
