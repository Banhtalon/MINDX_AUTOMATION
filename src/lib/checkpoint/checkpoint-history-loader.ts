/**
 * MINDX AUTOMATION BOT - CHECKPOINT HISTORY LOADER & DB COMPUTATION SERVICE (v3.8.6)
 * Server-side helper to load stage history (prior session_feedbacks, classroom_session_logs,
 * and Coding score_matrix_cache / class_report_cards BTVN + #tab-3 Checkpoint scores) for a Checkpoint session,
 * reconcile #tab-10 slot vs #tab-3 submission scores, compute the 9 [ĐNL] competency ratings + process summary,
 * and optionally persist them.
 */

import {
  classSessionRepo,
  classroomSessionLogRepo,
  extractCheckpointCoreSnapshotHash,
  getDb,
  parseFeedbackVersionMeta,
  reportCardRepo,
  scoreMatrixRepo,
  sessionFeedbackRepo,
  studentRepo,
  type SessionFeedbackRecord,
} from "../db/sqlite";
import { getCoursesSyllabus } from "../db/json-config";
import {
  COMPETENCY_KEYS,
  LEGO_COMPETENCY_KEYS,
  buildUniformCompetencySourceByKey,
  calculateCompetencyAverageForClassPure,
  computeStudentProcessCompetency,
  computeTheoryScoreFromQuestionResults,
  deriveAggregateCompetencySource,
  formatCheckpointScoreHeaderLine,
  hasMatchingCheckpointLmsCompetency,
  isCheckpointScoreEquivalentToLiveLms,
  isDedicatedCheckpointLessonPure,
  parseCheckpointDataJson,
  reconcileCheckpointTestScores,
  resolveCheckpointColumnStagePure,
  resolveCheckpointStageForSession,
  sanitizeCompetencySource,
  sanitizeCompetencySourceByKey,
  scaleSubmissionScoreTo5,
  upsertCheckpointHeaderIntoFinalText,
  type CheckpointCourseConfigLike,
  type CheckpointStudentData,
  type HomeworkHistoryInput,
  type PriorClassroomLogInput,
  type PriorSessionFeedbackInput,
} from "./checkpoint-competency";

export { hasMatchingCheckpointLmsCompetency };

function parseSessionNumberSafe(sessionId: string, dbNum?: number | null): number {
  if (typeof dbNum === "number" && Number.isInteger(dbNum) && dbNum > 0) return dbNum;
  const m = String(sessionId || "")
    .trim()
    .match(/(?:^|[_-])SESS(?:ION)?[_-]?0*(\d+)$/i);
  if (!m) return 0;
  const parsed = Number(m[1]);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : 0;
}

function parseJsonObjectSafe<T = Record<string, any>>(raw?: string | null, fallback: T = {} as T): T {
  if (!raw || typeof raw !== "string") return fallback;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? (parsed as T) : fallback;
  } catch {
    return fallback;
  }
}

function parseStringArraySafe(raw?: string | null): string[] {
  if (!raw || typeof raw !== "string") return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.map((x) => String(x || "").trim()).filter(Boolean)
      : [];
  } catch {
    return [];
  }
}

function extractHomeworkHistoryForClass(
  classId: string,
  stageStart: number,
  stageEnd: number,
  isRobotics: boolean,
  scoreMatrixOverride?: any | null
): Map<string, HomeworkHistoryInput> {
  const result = new Map<string, HomeworkHistoryInput>();
  if (isRobotics) return result;

  // 1. Primary source: in-memory override (read-only scrape) or score_matrix_cache
  try {
    const cached =
      scoreMatrixOverride &&
      Array.isArray(scoreMatrixOverride.columns) &&
      Array.isArray(scoreMatrixOverride.rows)
        ? { matrix: scoreMatrixOverride }
        : typeof scoreMatrixRepo?.findByClass === "function"
          ? scoreMatrixRepo.findByClass(classId)
          : null;
    const matrix = cached?.matrix;
    if (matrix && Array.isArray(matrix.columns) && Array.isArray(matrix.rows)) {
      const eligibleColIds = new Set<string>();
      for (const col of matrix.columns) {
        const isCpCol =
          isDedicatedCheckpointLessonPure({
            title: col?.title,
            lessonType: col?.lessonType,
          }) ||
          resolveCheckpointColumnStagePure({
            id: col?.lessonId || col?.columnId,
            title: col?.title,
            lessonType: col?.lessonType,
          }) !== null;
        if (isCpCol) continue;
        const sNum = Number(col?.sessionNumber || 0);
        if (sNum >= stageStart && sNum < stageEnd) {
          eligibleColIds.add(String(col.columnId));
        }
      }
      if (eligibleColIds.size > 0) {
        for (const row of matrix.rows) {
          const sid = String(row?.studentId || "").trim();
          if (!sid || !row.cells || typeof row.cells !== "object") continue;
          let gradedCount = 0;
          let submittedCount = 0;
          let scoreSum100 = 0;
          let scoreSamples = 0;

          for (const cid of eligibleColIds) {
            const cell = row.cells[cid];
            if (!cell) continue;
            const st = String(cell.status || "").toUpperCase();
            if (st === "GRADED") {
              gradedCount++;
              submittedCount++;
              const maxScore = Number(cell.maxScore || 100) || 100;
              if (typeof cell.score === "number" && Number.isFinite(cell.score)) {
                scoreSum100 += (cell.score / maxScore) * 100;
                scoreSamples++;
              }
            } else if (st === "SUBMITTED_UNGRADED" || st === "REDO_REQUESTED") {
              submittedCount++;
            }
          }

          result.set(sid, {
            gradedCount: submittedCount,
            totalEligible: eligibleColIds.size,
            completionRate: submittedCount / eligibleColIds.size,
            avgScore100: scoreSamples > 0 ? scoreSum100 / scoreSamples : null,
          });
        }
        if (result.size > 0) return result;
      }
    }
  } catch {}

  // 2. Fallback source: class_report_cards LMS snapshot
  try {
    const rc = typeof reportCardRepo?.findOne === "function"
      ? reportCardRepo.findOne(classId)
      : undefined;
    if (rc?.lmsSnapshotJson) {
      const snap = parseJsonObjectSafe<any>(rc.lmsSnapshotJson, {});
      const studentsArr = Array.isArray(snap?.students) ? snap.students : [];
      for (const st of studentsArr) {
        const sid = String(st?.studentId || "").trim();
        const btvnList = Array.isArray(st?.btvnSessions) ? st.btvnSessions : [];
        if (!sid || btvnList.length === 0) continue;
        const stageBtvn = btvnList.filter((b: any) => {
          const sNum = Number(b?.sessionNumber || 0);
          return sNum >= stageStart && sNum < stageEnd;
        });
        if (stageBtvn.length === 0) continue;
        let submitted = 0;
        let sum100 = 0;
        let cntScore = 0;
        for (const item of stageBtvn) {
          if (typeof item?.score === "number" && Number.isFinite(item.score)) {
            submitted++;
            const max = Number(item.maxScore || 100) || 100;
            sum100 += (item.score / max) * 100;
            cntScore++;
          } else if (item?.submitted) {
            submitted++;
          }
        }
        result.set(sid, {
          gradedCount: submitted,
          totalEligible: stageBtvn.length,
          completionRate: submitted / stageBtvn.length,
          avgScore100: cntScore > 0 ? sum100 / cntScore : null,
        });
      }
    }
  } catch {}

  return result;
}

export interface SubmissionCheckpointScoreEntry {
  subTheory: number | null;
  subPractice: number | null;
  subPracticeStatus: string | null;
  subPracticeHasAttachments: boolean;
}

/**
 * Trích xuất điểm Lý thuyết (Quiz) & Thực hành (Submission) của chặng Checkpoint từ `#tab-3 Chấm bài`
 * (`score_matrix_cache`) cho các lớp Coding.
 * Lớp Robotics bỏ qua ngay lập tức (trả Map rỗng).
 */
export function extractCheckpointSubmissionScoresForClass(
  classId: string,
  cpStage: 1 | 2,
  isRobotics: boolean,
  scoreMatrixOverride?: any | null
): Map<string, SubmissionCheckpointScoreEntry> {
  const result = new Map<string, SubmissionCheckpointScoreEntry>();
  if (isRobotics) return result;

  // 1. Primary source: in-memory override (read-only scrape) or score_matrix_cache CHECKPOINT column
  try {
    const cached =
      scoreMatrixOverride &&
      Array.isArray(scoreMatrixOverride.columns) &&
      Array.isArray(scoreMatrixOverride.rows)
        ? { matrix: scoreMatrixOverride }
        : typeof scoreMatrixRepo?.findByClass === "function"
          ? scoreMatrixRepo.findByClass(classId)
          : null;
    const matrix = cached?.matrix;
    if (matrix && Array.isArray(matrix.columns) && Array.isArray(matrix.rows)) {
      const matchesCpStage = (col: any): boolean =>
        resolveCheckpointColumnStagePure({
          id: col?.lessonId || col?.columnId,
          title: col?.title,
          lessonType: col?.lessonType,
        }) === cpStage;
      // Ưu tiên cột có lessonType === "CHECKPOINT" tường minh trước khi rơi về khớp tiêu đề dự phòng
      const cpCol =
        matrix.columns.find(
          (col: any) =>
            String(col?.lessonType || "").trim().toUpperCase() === "CHECKPOINT" &&
            matchesCpStage(col)
        ) || matrix.columns.find((col: any) => matchesCpStage(col));

      if (cpCol?.columnId) {
        const colKey = String(cpCol.columnId);
        for (const row of matrix.rows) {
          const sid = String(row?.studentId || "").trim();
          const uid = String(row?.studentUid || "").trim();
          const cell = row?.cells?.[colKey];
          if (!cell || typeof cell !== "object") continue;

          const maxScore =
            typeof cell.maxScore === "number" && Number.isFinite(cell.maxScore) && cell.maxScore > 0
              ? cell.maxScore
              : 100;
          const subTheory =
            typeof cell.quizScore === "number" && Number.isFinite(cell.quizScore)
              ? scaleSubmissionScoreTo5(cell.quizScore, maxScore)
              : null;

          const statusUpper = String(cell.status || "").trim().toUpperCase();
          const subPractice =
            statusUpper === "GRADED" &&
            typeof cell.score === "number" &&
            Number.isFinite(cell.score)
              ? scaleSubmissionScoreTo5(cell.score, maxScore)
              : null;
          const subPracticeHasAttachments =
            (Array.isArray(cell.attachments) && cell.attachments.length > 0) ||
            Boolean(String(cell.submittedAt || "").trim());

          const entry: SubmissionCheckpointScoreEntry = {
            subTheory,
            subPractice,
            subPracticeStatus: statusUpper || null,
            subPracticeHasAttachments,
          };
          if (sid) result.set(sid, entry);
          if (uid && uid !== sid && !result.has(uid)) {
            result.set(uid, entry);
          }
        }
      }
    }
  } catch {}

  return result;
}

export interface LockedCheckpointScoreDriftItem {
  studentId: string;
  fullName: string;
  status: string;
  storedTheoryScore: number | null;
  storedPracticeScore: number | null;
  freshTheoryScore: number | null;
  freshPracticeScore: number | null;
}

export interface ComputeCheckpointForSessionOptions {
  classId: string;
  sessionId: string;
  sessionNumber?: number;
  forceRecalculate?: boolean;
  persist?: boolean;
  targetStudentIds?: readonly string[];
  scoreMatrixOverride?: any | null;
  syllabusList?: readonly CheckpointCourseConfigLike[];
}

/**
 * Computes (or refreshes while preserving manual `[ĐNL]` edits unless `forceRecalculate` is set)
 * Checkpoint data for all students in the given session.
 */
export function computeCheckpointDataForSession(
  opts: ComputeCheckpointForSessionOptions
): {
  isCheckpoint: boolean;
  cpStage: 1 | 2 | null;
  byStudent: Record<string, CheckpointStudentData>;
  updatedCount: number;
  ungradedPracticeStudents: string[];
  lockedScoreDriftStudents: LockedCheckpointScoreDriftItem[];
  affectedLockedStudents: LockedCheckpointScoreDriftItem[];
} {
  const classId = String(opts.classId || "").trim().toUpperCase();
  const sessionId = String(opts.sessionId || "").trim();
  const sessions = typeof classSessionRepo?.findByClass === "function"
    ? classSessionRepo.findByClass(classId)
    : [];
  const currentSess = sessions.find((s) => s.sessionId === sessionId);
  const sessionNumber = parseSessionNumberSafe(
    sessionId,
    opts.sessionNumber ?? currentSess?.sessionNumber
  );

  const resolvedSyllabusList: readonly CheckpointCourseConfigLike[] = Array.isArray(
    opts.syllabusList
  )
    ? opts.syllabusList
    : typeof getCoursesSyllabus === "function"
      ? getCoursesSyllabus() || []
      : [];

  const stage = resolveCheckpointStageForSession(classId, sessionNumber, {
    syllabusList: resolvedSyllabusList,
  });
  if (!stage.isCheckpoint || !stage.cpStage) {
    return {
      isCheckpoint: false,
      cpStage: null,
      byStudent: {},
      updatedCount: 0,
      ungradedPracticeStudents: [],
      lockedScoreDriftStudents: [],
      affectedLockedStudents: [],
    };
  }

  const sessNumBySessionId = new Map<string, number>();
  for (const s of sessions) {
    sessNumBySessionId.set(s.sessionId, parseSessionNumberSafe(s.sessionId, s.sessionNumber));
  }

  const allFeedbacks = typeof sessionFeedbackRepo?.findByClass === "function"
    ? sessionFeedbackRepo.findByClass(classId)
    : [];
  const allLogs = typeof classroomSessionLogRepo?.findByClassAllSessions === "function"
    ? classroomSessionLogRepo.findByClassAllSessions(classId)
    : [];
  const students = typeof studentRepo?.findByClass === "function"
    ? studentRepo.findByClass(classId, true)
    : [];
  const hwByStudent = extractHomeworkHistoryForClass(
    classId,
    stage.stageStartSession,
    stage.stageEndSession,
    stage.isRobotics,
    opts.scoreMatrixOverride
  );
  const subCpByStudent = extractCheckpointSubmissionScoresForClass(
    classId,
    stage.cpStage,
    stage.isRobotics,
    opts.scoreMatrixOverride
  );
  const activeStudentNameById = new Map<string, string>();
  for (const stu of students) {
    if (stu?.studentId) {
      activeStudentNameById.set(stu.studentId, stu.fullName || stu.studentId);
    }
  }

  const feedbacksByStudent = new Map<string, PriorSessionFeedbackInput[]>();
  const currentFeedbackByStudent = new Map<string, SessionFeedbackRecord>();

  for (const fb of allFeedbacks) {
    if (fb.sessionId === sessionId) {
      currentFeedbackByStudent.set(fb.studentId, fb);
    }
    const sNum = parseSessionNumberSafe(fb.sessionId, sessNumBySessionId.get(fb.sessionId));
    if (!sNum) continue;
    const arr = feedbacksByStudent.get(fb.studentId) || [];
    arr.push({
      sessionNumber: sNum,
      attendanceStatus: fb.attendanceStatus || "UNKNOWN",
      quickTags: parseStringArraySafe(fb.quickTagsJson),
      teacherNote: fb.teacherNote || "",
      finalText: fb.finalText || "",
      checkpointData: parseCheckpointDataJson(fb.checkpointDataJson),
    });
    feedbacksByStudent.set(fb.studentId, arr);
  }

  const logsByStudent = new Map<string, PriorClassroomLogInput[]>();
  for (const log of allLogs) {
    const arr = logsByStudent.get(log.studentId) || [];
    arr.push({
      sessionNumber: log.sessionNumber,
      attendanceStatus: log.attendanceStatus,
      stars: Number(log.stars || 0),
      medals: Number(log.medals || 0),
      issueCounts: parseJsonObjectSafe<Record<string, number>>(log.issueCountsJson, {}),
      praiseCounts: parseJsonObjectSafe<Record<string, number>>(log.praiseCountsJson, {}),
    });
    logsByStudent.set(log.studentId, arr);
  }

  const byStudent: Record<string, CheckpointStudentData> = {};
  let updatedCount = 0;
  const ungradedPracticeStudents: string[] = [];
  const lockedScoreDriftStudents: LockedCheckpointScoreDriftItem[] = [];
  const affectedLockedStudents: LockedCheckpointScoreDriftItem[] = [];
  const persistTargetSet =
    Array.isArray(opts.targetStudentIds) && opts.targetStudentIds.length > 0
      ? new Set(
          opts.targetStudentIds.map((id) => String(id || "").trim()).filter(Boolean)
        )
      : null;

  const targetStudentIds = new Set<string>([
    ...students.map((s) => s.studentId),
    ...currentFeedbackByStudent.keys(),
  ]);

  const db = opts.persist && typeof getDb === "function" ? getDb() : null;
  const updateCpOnlyStmt =
    opts.persist && typeof (db as any)?.prepare === "function"
      ? (db as any).prepare(
          `UPDATE session_feedbacks
           SET checkpointDataJson = ?, updatedAt = datetime('now', 'localtime')
           WHERE classId = ? AND sessionId = ? AND studentId = ?
             AND status != 'SAVING'
             AND status = ?
             AND COALESCE(NULLIF(versionMetaJson, ''), '{}') = COALESCE(NULLIF(?, ''), '{}')`
        )
      : null;

  for (const studentId of targetStudentIds) {
    const currentFb = currentFeedbackByStudent.get(studentId);
    const existingCp = parseCheckpointDataJson(currentFb?.checkpointDataJson);
    const currentTags = parseStringArraySafe(currentFb?.quickTagsJson);
    const subEntry = subCpByStudent.get(studentId);

    const slotTheory =
      existingCp?.slotTheoryScore !== undefined
        ? existingCp.slotTheoryScore
        : !existingCp?.userEditedTheory
          ? existingCp?.theoryScore ?? null
          : null;
    const slotPractice =
      existingCp?.slotPracticeScore !== undefined
        ? existingCp.slotPracticeScore
        : !existingCp?.userEditedPractice
          ? existingCp?.practiceScore ?? null
          : null;

    const reconciledRaw = reconcileCheckpointTestScores({
      slotTheory,
      slotPractice,
      subTheory: subEntry?.subTheory ?? null,
      subPractice: subEntry?.subPractice ?? null,
      subPracticeStatus: subEntry?.subPracticeStatus ?? null,
      subPracticeHasAttachments: subEntry?.subPracticeHasAttachments ?? false,
      manualTheory: existingCp?.userEditedTheory ? existingCp.theoryScore ?? null : null,
      manualPractice: existingCp?.userEditedPractice ? existingCp.practiceScore ?? null : null,
      userEditedTheory: Boolean(existingCp?.userEditedTheory),
      userEditedPractice: Boolean(existingCp?.userEditedPractice),
    });

    const isProtectedLegacyRow =
      !opts.forceRecalculate &&
      Boolean(
        currentFb &&
          (currentFb.status === "VERIFIED" ||
            currentFb.status === "APPROVED" ||
            Boolean(existingCp?.approvedSnapshotHash))
      );
    const reconciled = {
      ...reconciledRaw,
      theoryScore:
        isProtectedLegacyRow &&
        existingCp &&
        !existingCp.userEditedTheory &&
        existingCp.theoryScore !== null &&
        reconciledRaw.theoryScore !== null &&
        Math.abs(reconciledRaw.theoryScore - existingCp.theoryScore) > 0.011 &&
        isCheckpointScoreEquivalentToLiveLms(reconciledRaw.theoryScore, existingCp.theoryScore, {
          allowLegacy1dpRounding: true,
        })
          ? existingCp.theoryScore
          : reconciledRaw.theoryScore,
      practiceScore:
        isProtectedLegacyRow &&
        existingCp &&
        !existingCp.userEditedPractice &&
        existingCp.practiceScore !== null &&
        reconciledRaw.practiceScore !== null &&
        Math.abs(reconciledRaw.practiceScore - existingCp.practiceScore) > 0.011 &&
        isCheckpointScoreEquivalentToLiveLms(reconciledRaw.practiceScore, existingCp.practiceScore, {
          allowLegacy1dpRounding: true,
        })
          ? existingCp.practiceScore
          : reconciledRaw.practiceScore,
    };

    const attUpper = String(currentFb?.attendanceStatus || "UNKNOWN").trim().toUpperCase();
    const isActiveForWarning =
      (students.length === 0 || activeStudentNameById.has(studentId)) &&
      attUpper !== "ABSENT" &&
      attUpper !== "EXCUSED";
    if (reconciled.hasUngradedPractice && isActiveForWarning) {
      ungradedPracticeStudents.push(activeStudentNameById.get(studentId) || studentId);
    }

    const computed = computeStudentProcessCompetency({
      classCode: classId,
      sessionNumber,
      theoryScore: reconciled.theoryScore,
      practiceScore: reconciled.practiceScore,
      priorFeedbacks: feedbacksByStudent.get(studentId) || [],
      classroomLogs: logsByStudent.get(studentId) || [],
      homeworkHistory: hwByStudent.get(studentId) || null,
      currentAttendanceStatus: currentFb?.attendanceStatus || "UNKNOWN",
      currentQuickTags: currentTags,
      existingLmsRatings: existingCp?.lmsCompetencyScores || null,
      syllabusList: resolvedSyllabusList,
    });

    const preserveVerifiedLmsCompetency =
      !opts.forceRecalculate &&
      currentFb?.status === "VERIFIED" &&
      Boolean(existingCp?.competencyScores) &&
      hasMatchingCheckpointLmsCompetency(existingCp, classId);
    const preserveManualCompetency =
      !opts.forceRecalculate &&
      Boolean(existingCp?.userEditedCompetency) &&
      Boolean(existingCp?.competencyScores);
    const preserveExistingCompetency = preserveManualCompetency || preserveVerifiedLmsCompetency;

    const preservedTheoryQuestionResults = (() => {
      if (existingCp?.theoryQuestionResults === undefined) return undefined;
      if (existingCp.theoryQuestionResults === null) return null;
      const computedSum = computeTheoryScoreFromQuestionResults(existingCp.theoryQuestionResults);
      if (
        reconciled.theoryScore !== null &&
        computedSum !== null &&
        Math.abs(computedSum - reconciled.theoryScore) <= 0.001
      ) {
        return [...existingCp.theoryQuestionResults];
      }
      return null;
    })();
    const preservedLmsTheoryQuestionResults =
      existingCp?.lmsTheoryQuestionResults !== undefined
        ? existingCp.lmsTheoryQuestionResults === null
          ? null
          : [...existingCp.lmsTheoryQuestionResults]
        : undefined;

    const extraCheckpointMeta = {
      slotTheoryScore: slotTheory,
      slotPracticeScore: slotPractice,
      userEditedTheory: Boolean(existingCp?.userEditedTheory),
      userEditedPractice: Boolean(existingCp?.userEditedPractice),
      ...(preservedTheoryQuestionResults !== undefined
        ? { theoryQuestionResults: preservedTheoryQuestionResults }
        : {}),
      ...(preservedLmsTheoryQuestionResults !== undefined
        ? { lmsTheoryQuestionResults: preservedLmsTheoryQuestionResults }
        : {}),
      hasUngradedPractice: reconciled.hasUngradedPractice,
    };

    const activeKeys = stage.isLego ? LEGO_COMPETENCY_KEYS : COMPETENCY_KEYS;
    const defaultPreservedCriterionSource = preserveManualCompetency
      ? "MANUAL_UI"
      : "LMS_CONFIRMED";
    const preservedSourceByKey = preserveExistingCompetency
      ? sanitizeCompetencySourceByKey(existingCp?.competencySourceByKey, activeKeys) ??
        buildUniformCompetencySourceByKey(activeKeys, defaultPreservedCriterionSource)
      : undefined;
    const preservedAggregateSource = preserveExistingCompetency
      ? sanitizeCompetencySource(existingCp?.competencySource) ??
        deriveAggregateCompetencySource(preservedSourceByKey, activeKeys) ??
        defaultPreservedCriterionSource
      : undefined;

    const finalCp: CheckpointStudentData = preserveExistingCompetency
      ? {
          ...computed,
          ...extraCheckpointMeta,
          ...(stage.isLego ? { isLego: true } : {}),
          competencyScores: existingCp!.competencyScores,
          competencyAverage: existingCp!.competencyScores
            ? calculateCompetencyAverageForClassPure(existingCp!.competencyScores, classId)
            : existingCp!.competencyAverage,
          competencySourceByKey: preservedSourceByKey,
          competencySource: preservedAggregateSource,
          source: preserveManualCompetency ? "MANUAL_UI" : existingCp?.source || "LMS_SYNC",
          userEditedCompetency: Boolean(existingCp?.userEditedCompetency),
          lmsSyncedAt: existingCp?.lmsSyncedAt ?? null,
          approvedSnapshotHash: existingCp?.approvedSnapshotHash ?? null,
        }
      : {
          ...computed,
          ...extraCheckpointMeta,
          ...(stage.isLego ? { isLego: true } : {}),
          lmsSyncedAt: existingCp?.lmsSyncedAt ?? null,
          approvedSnapshotHash: existingCp?.approvedSnapshotHash ?? null,
        };

    byStudent[studentId] = finalCp;

    const currentStatusUpper = String(currentFb?.status || "").trim().toUpperCase();
    const isLockedCurrentRow =
      currentStatusUpper === "APPROVED" ||
      currentStatusUpper === "VERIFIED" ||
      currentStatusUpper === "SAVING";
    if (isLockedCurrentRow && currentFb) {
      const storedTheory = existingCp?.theoryScore ?? null;
      const storedPractice = existingCp?.practiceScore ?? null;
      const subTheoryDrifted =
        subEntry?.subTheory !== null &&
        subEntry?.subTheory !== undefined &&
        (storedTheory === null ||
          !isCheckpointScoreEquivalentToLiveLms(subEntry.subTheory, storedTheory, {
            allowLegacy1dpRounding: true,
          }));
      const subPracticeDrifted =
        subEntry?.subPractice !== null &&
        subEntry?.subPractice !== undefined &&
        (storedPractice === null ||
          !isCheckpointScoreEquivalentToLiveLms(subEntry.subPractice, storedPractice, {
            allowLegacy1dpRounding: true,
          }));
      const reconciledTheoryDrifted =
        finalCp.theoryScore !== null &&
        (storedTheory === null ||
          !isCheckpointScoreEquivalentToLiveLms(finalCp.theoryScore, storedTheory, {
            allowLegacy1dpRounding: true,
          }));
      const reconciledPracticeDrifted =
        finalCp.practiceScore !== null &&
        (storedPractice === null ||
          !isCheckpointScoreEquivalentToLiveLms(finalCp.practiceScore, storedPractice, {
            allowLegacy1dpRounding: true,
          }));

      if (
        subTheoryDrifted ||
        subPracticeDrifted ||
        reconciledTheoryDrifted ||
        reconciledPracticeDrifted
      ) {
        lockedScoreDriftStudents.push({
          studentId,
          fullName: activeStudentNameById.get(studentId) || studentId,
          status: currentStatusUpper,
          storedTheoryScore: storedTheory,
          storedPracticeScore: storedPractice,
          freshTheoryScore: subTheoryDrifted ? subEntry!.subTheory : finalCp.theoryScore,
          freshPracticeScore: subPracticeDrifted ? subEntry!.subPractice : finalCp.practiceScore,
        });
      }
    }

    const shouldPersistThisStudent =
      Boolean(opts.persist) && (persistTargetSet === null || persistTargetSet.has(studentId));

    if (shouldPersistThisStudent) {
      const prevCoreHash = extractCheckpointCoreSnapshotHash(
        currentFb?.checkpointDataJson,
        classId
      );
      const nextJsonInitial = JSON.stringify(finalCp);
      const nextCoreHash = extractCheckpointCoreSnapshotHash(nextJsonInitial, classId);
      const coreScoresChanged = nextCoreHash !== prevCoreHash;

      if (coreScoresChanged) {
        finalCp.approvedSnapshotHash = null;
      }
      const nextJson = JSON.stringify(finalCp);
      const readStatus = currentFb?.status ?? null;
      const readRowVer = currentFb
        ? parseFeedbackVersionMeta(currentFb.versionMetaJson).rowVer
        : null;

      const writeForStudent = () => {
        const latestFb =
          typeof sessionFeedbackRepo?.findOne === "function"
            ? sessionFeedbackRepo.findOne(classId, sessionId, studentId)
            : currentFb;
        const latestStatus = latestFb?.status ?? null;
        const latestRowVer = latestFb
          ? parseFeedbackVersionMeta(latestFb.versionMetaJson).rowVer
          : null;

        // Write-time state & version guard: never mutate SAVING or concurrently changed rows
        if (latestStatus === "SAVING") {
          return;
        }
        if (currentFb) {
          if (!latestFb || latestStatus !== readStatus || latestRowVer !== readRowVer) {
            return;
          }
        } else if (latestFb) {
          return;
        }

        if (latestFb) {
          const curText = String(latestFb.finalText || "");
          const hasEditableCommentBody =
            curText.trim().length > 0 && !curText.trim().startsWith("Chưa đủ thông tin");
          let refreshedFinalText = curText;
          if (hasEditableCommentBody && (coreScoresChanged || opts.forceRecalculate)) {
            const headerLine = formatCheckpointScoreHeaderLine({
              cpStage: finalCp.cpStage,
              theoryScore: finalCp.theoryScore,
              practiceScore: finalCp.practiceScore,
              competencyAverage: finalCp.competencyAverage,
              isLego: Boolean(stage.isLego || finalCp.isLego),
            });
            refreshedFinalText = upsertCheckpointHeaderIntoFinalText(curText, headerLine);
          }
          const finalTextChanged = refreshedFinalText !== curText;

          if (coreScoresChanged || finalTextChanged) {
            const prevMeta = parseFeedbackVersionMeta(latestFb.versionMetaJson);
            // Never retain an old APPROVED/VERIFIED status or contentHash when scores OR finalText changed
            const shouldDemote =
              (coreScoresChanged || finalTextChanged) &&
              (latestFb.status === "APPROVED" || latestFb.status === "VERIFIED");
            if (shouldDemote) {
              finalCp.approvedSnapshotHash = null;
              affectedLockedStudents.push({
                studentId,
                fullName: activeStudentNameById.get(studentId) || studentId,
                status: String(latestFb.status || "").trim().toUpperCase(),
                storedTheoryScore: existingCp?.theoryScore ?? null,
                storedPracticeScore: existingCp?.practiceScore ?? null,
                freshTheoryScore: finalCp.theoryScore,
                freshPracticeScore: finalCp.practiceScore,
              });
            }
            const writeJson = JSON.stringify(finalCp);
            sessionFeedbackRepo.upsert({
              ...latestFb,
              classId,
              sessionId,
              studentId,
              finalText: refreshedFinalText,
              status: shouldDemote ? "DRAFT" : latestFb.status,
              contentHash: shouldDemote ? "" : latestFb.contentHash,
              verifiedAt: shouldDemote ? null : latestFb.verifiedAt,
              versionMetaJson: JSON.stringify({
                rowVer: (prevMeta.rowVer || 0) + 1,
                fields: prevMeta.fields || {},
              }),
              checkpointDataJson: writeJson,
            });
            updatedCount++;
          } else if (
            updateCpOnlyStmt &&
            (opts.forceRecalculate ||
              !existingCp ||
              JSON.stringify(existingCp.processSummary || null) !==
                JSON.stringify(finalCp.processSummary || null) ||
              Boolean(existingCp.hasUngradedPractice) !== Boolean(finalCp.hasUngradedPractice) ||
              existingCp.slotTheoryScore === undefined ||
              !existingCp.competencyScores)
          ) {
            const updateRes = updateCpOnlyStmt.run(
              nextJson,
              classId,
              sessionId,
              studentId,
              String(latestFb.status || ""),
              latestFb.versionMetaJson ?? "{}"
            );
            if (!updateRes || Number(updateRes.changes ?? 1) > 0) {
              updatedCount++;
            }
          }
        } else {
          sessionFeedbackRepo.upsert({
            classId,
            sessionId,
            studentId,
            attendanceStatus: "UNKNOWN",
            status: "DRAFT",
            checkpointDataJson: nextJson,
          });
          updatedCount++;
        }
      };

      if (typeof (db as any)?.transaction === "function") {
        const tx = (db as any).transaction(writeForStudent);
        if (typeof tx.immediate === "function") {
          tx.immediate();
        } else {
          tx();
        }
      } else {
        writeForStudent();
      }
    }
  }

  return {
    isCheckpoint: true,
    cpStage: stage.cpStage,
    byStudent,
    updatedCount,
    ungradedPracticeStudents,
    lockedScoreDriftStudents,
    affectedLockedStudents,
  };
}
