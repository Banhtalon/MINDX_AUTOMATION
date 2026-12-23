import {
  getCoursesSyllabus,
  getRunningClasses,
  type CourseSyllabus,
} from "@/lib/db/json-config";
import { getDb, normalizeTeachingProjectTasks } from "@/lib/db/sqlite";
import { listClasses, queryClassDirectory } from "@/lib/classes/class-directory";
import {
  DASHBOARD_HANDOVER_GRACE_DAYS,
  getSubstituteClassesMap,
  shouldHideTransferredOutClassFromDashboard,
  shouldShowInDashboardHandoverStrip,
  type SubstituteClassEntry,
  type TeacherClassRole,
} from "@/lib/classes/substitute-classes";
import {
  DASHBOARD_FINISHED_CLASS_GRACE_DAYS,
  formatMsToDdMmYyyy,
  isConfirmedRunningStatus,
  isFinishedClassSupersededByRunningSuccessor,
  isFinishedClassWithinGraceWindow,
  parseClassDateToEndOfDayMs,
} from "@/lib/playwright/sync-class";
import { isCheckpointSession } from "@/lib/quick-tags";
import { computeReportCardStaleness } from "@/lib/report-card/report-card-staleness";
import { mapSessionToTeachingProgressMilestone } from "@/lib/teaching/session-progress-mapper";

export interface TodayActionStep {
  stepNumber: number;
  label: string;
  statusText: string;
  href: string;
  isDone: boolean;
  coveredByOtherTeacher?: boolean;
  coveredByTeacherName?: string;
  actualLmsVerified?: boolean;
}

export interface ClassTodayTodoInput {
  classId: string;
  className?: string;
  courseName?: string;
  currentSessionNumber: number;
  sessionDate?: string;
  isTodaySession?: boolean;
  studentCount?: number;
  isCheckpointOverride?: boolean;
  syllabusList?: Array<Pick<CourseSyllabus, "courseCode" | "checkpointSessions">>;
  sessionCommentVerified?: boolean;
  reportCardVerified?: boolean;
  reportCardStale?: boolean;
  spckSessionVerified?: Partial<Record<12 | 13 | 14, boolean>>;
  session14EvalVerified?: boolean;
  teachingProgressPercent?: number;
  teachingSessionProgressUpdated?: boolean;
  teacherRole?: TeacherClassRole;
  isSubstitute?: boolean;
  isTransferredOut?: boolean;
  transferredAfterSession?: number;
  isCurrentSessionCoveredByOther?: boolean;
  currentSessionOtherTeacher?: string;
  substituteMainTeacher?: string;
  substituteSessions?: number[];
  substituteDismissed?: boolean;
  needsSync?: boolean;
}

export interface ClassTodayTodoCard {
  classId: string;
  className: string;
  currentSessionNumber: number;
  sessionDate?: string;
  isTodaySession?: boolean;
  sessionBadgeText: string;
  isCheckpoint: boolean;
  summaryText: string;
  primaryHref: string;
  primaryActionLabel?: string;
  steps: TodayActionStep[];
  allDone: boolean;
  teacherRole?: TeacherClassRole;
  isSubstitute?: boolean;
  isTransferredOut?: boolean;
  transferredAfterSession?: number;
  isCurrentSessionCoveredByOther?: boolean;
  currentSessionOtherTeacher?: string;
  substituteMainTeacher?: string;
  substituteSessions?: number[];
  substituteDismissed?: boolean;
  needsSync?: boolean;
}

export interface DismissedSubstituteClassItem {
  classCode: string;
  className: string;
  role?: "SUBSTITUTE" | "TRANSFERRED_OUT";
  mainTeacherName?: string;
  substituteSessions: number[];
  transferredAfterSession?: number;
  dismissedAt?: string | null;
}

const STEP_SYMBOLS = ["①", "②", "③", "④", "⑤"];

export function getPrimaryActionLabelForStep(
  step?: Pick<TodayActionStep, "label" | "href"> | null,
  sessionNumber?: number
): string {
  if (!step) return "Xử lý";
  const href = String(step.href || "").trim();
  const label = String(step.label || "").trim();

  if (href.startsWith("/session-comments")) {
    return "Nhận xét";
  }
  if (href.startsWith("/final-project")) {
    if (/đánh giá/i.test(label)) {
      return Number(sessionNumber) >= 14 ? "Đánh giá B14" : "Đánh giá";
    }
    return "Nộp SPCK";
  }
  if (href.startsWith("/homework-grader")) {
    return "Mở phiếu điểm";
  }
  if (href.startsWith("/teaching-projects")) {
    const pctMatch = label.match(/(\d{2,3}%)/);
    return pctMatch ? `Tiến độ ${pctMatch[1]}` : "Tiến độ";
  }
  return "Xử lý";
}

function buildLmsStepStatusText(params: {
  actualVerified: boolean;
  verifiedText: string;
  unverifiedText: string;
  coveredByOther: boolean;
  otherTeacherName: string;
}): string {
  const {
    actualVerified,
    verifiedText,
    unverifiedText,
    coveredByOther,
    otherTeacherName,
  } = params;
  if (actualVerified) {
    return coveredByOther && otherTeacherName
      ? `${verifiedText} (GV ${otherTeacherName})`
      : verifiedText;
  }
  if (coveredByOther) {
    return otherTeacherName
      ? `GV ${otherTeacherName} đứng lớp • vẫn bấm để tự làm`
      : "GV khác đứng lớp • vẫn bấm để tự làm";
  }
  return unverifiedText;
}

/**
 * S6.4: Hàm thuần tạo thẻ "Việc cần làm hôm nay" cho một lớp dựa trên buổi học hiện tại
 * và trạng thái đã lưu trong SQLite.
 * - Buổi thường (1..10, không phải Checkpoint): "Nhận xét buổi N (chưa đẩy LMS / đã đẩy LMS ✓)"
 * - Buổi Checkpoint (Lập trình 5 & 9 / Robotics 4 & 8): ① Nhận xét buổi N + ② Phiếu điểm Checkpoint
 * - Buổi 11: ① Nhận xét buổi 11 + ② Tiến độ 20%
 * - Buổi 12 / 13: ① Nhận xét buổi N + ② Nộp SPCK Buổi N + ③ Tiến độ 60%/80%
 * - Buổi 14: "① Nộp SPCK ② Đánh giá ③ Phiếu điểm ④ Tiến độ 100%"
 */
export function buildClassTodayTodoCard(input: ClassTodayTodoInput): ClassTodayTodoCard {
  const classId = String(input.classId || "").trim().toUpperCase();
  const className = String(input.className || input.courseName || classId).trim();
  const rawSession = Number(input.currentSessionNumber) || 0;
  const sessionNum = rawSession > 0 ? Math.min(14, Math.max(1, Math.floor(rawSession))) : 1;
  const rawSessionDate = String(input.sessionDate || "").trim();
  const parsedDateMs = rawSessionDate ? parseClassDateToEndOfDayMs(rawSessionDate) : null;
  const sessionDate =
    parsedDateMs !== null
      ? formatMsToDdMmYyyy(parsedDateMs)
      : rawSessionDate || undefined;
  const todayDmy = formatMsToDdMmYyyy(Date.now());
  const isTodaySession =
    typeof input.isTodaySession === "boolean"
      ? input.isTodaySession
      : Boolean(sessionDate && sessionDate === todayDmy);
  const dateProps = {
    ...(sessionDate ? { sessionDate } : {}),
    ...(isTodaySession ? { isTodaySession: true } : {}),
  };

  const isCheckpoint =
    typeof input.isCheckpointOverride === "boolean"
      ? input.isCheckpointOverride
      : isCheckpointSession(classId, sessionNum, input.syllabusList);

  const commentDone = Boolean(input.sessionCommentVerified);
  const reportCardStale = Boolean(input.reportCardStale);
  const reportCardDone = Boolean(input.reportCardVerified) && !reportCardStale;
  const spck12Done = Boolean(input.spckSessionVerified?.[12]);
  const spck13Done = Boolean(input.spckSessionVerified?.[13]);
  const spck14Done = Boolean(input.spckSessionVerified?.[14]);
  const eval14Done = Boolean(input.session14EvalVerified);
  const rawProgress = Number(input.teachingProgressPercent);
  const progressPct = Number.isFinite(rawProgress)
    ? Math.max(0, Math.min(100, Math.floor(rawProgress)))
    : 0;

  const isTransferredOut =
    input.teacherRole === "TRANSFERRED_OUT" || Boolean(input.isTransferredOut);
  const isSubstitute =
    !isTransferredOut &&
    (input.teacherRole === "SUBSTITUTE" || Boolean(input.isSubstitute));
  const teacherRole: TeacherClassRole =
    input.teacherRole ||
    (isTransferredOut
      ? "TRANSFERRED_OUT"
      : isSubstitute
      ? "SUBSTITUTE"
      : "MAIN");
  const isLmsOnlyClass = isSubstitute || isTransferredOut;
  const coveredByOther =
    !isLmsOnlyClass && Boolean(input.isCurrentSessionCoveredByOther);
  const otherTeacherName = coveredByOther
    ? String(input.currentSessionOtherTeacher || "").trim()
    : "";

  const substituteMetaProps = {
    ...(teacherRole !== "MAIN" ? { teacherRole } : {}),
    ...(isSubstitute ? { isSubstitute: true } : {}),
    ...(isTransferredOut ? { isTransferredOut: true } : {}),
    ...(isTransferredOut && typeof input.transferredAfterSession === "number"
      ? { transferredAfterSession: input.transferredAfterSession }
      : {}),
    ...(coveredByOther ? { isCurrentSessionCoveredByOther: true } : {}),
    ...(coveredByOther && otherTeacherName
      ? { currentSessionOtherTeacher: otherTeacherName }
      : {}),
    ...(input.substituteMainTeacher
      ? { substituteMainTeacher: String(input.substituteMainTeacher).trim() }
      : {}),
    ...(Array.isArray(input.substituteSessions) &&
    input.substituteSessions.length > 0
      ? { substituteSessions: input.substituteSessions }
      : {}),
    ...(typeof input.substituteDismissed === "boolean"
      ? { substituteDismissed: input.substituteDismissed }
      : {}),
    ...(typeof input.needsSync === "boolean"
      ? { needsSync: input.needsSync }
      : {}),
  };

  const makeLmsStep = (opts: {
    stepNumber: number;
    label: string;
    actualVerified: boolean;
    verifiedText: string;
    unverifiedText: string;
    href: string;
  }): TodayActionStep => ({
    stepNumber: opts.stepNumber,
    label: opts.label,
    statusText: buildLmsStepStatusText({
      actualVerified: opts.actualVerified,
      verifiedText: opts.verifiedText,
      unverifiedText: opts.unverifiedText,
      coveredByOther,
      otherTeacherName,
    }),
    href: opts.href,
    isDone: opts.actualVerified || coveredByOther,
    ...(coveredByOther
      ? {
          coveredByOtherTeacher: true,
          ...(otherTeacherName ? { coveredByTeacherName: otherTeacherName } : {}),
          actualLmsVerified: opts.actualVerified,
        }
      : {}),
  });

  const encodedClass = encodeURIComponent(classId);
  const steps: TodayActionStep[] = [];

  if (sessionNum >= 14) {
    const progress14Done =
      typeof input.teachingSessionProgressUpdated === "boolean"
        ? input.teachingSessionProgressUpdated
        : progressPct >= 100;
    steps.push(
      makeLmsStep({
        stepNumber: 1,
        label: "① Nộp SPCK",
        actualVerified: spck14Done,
        verifiedText: "đã nộp LMS ✓",
        unverifiedText: "chưa nộp LMS",
        href: `/final-project?classId=${encodedClass}&sessionNumber=14`,
      }),
      makeLmsStep({
        stepNumber: 2,
        label: "② Đánh giá",
        actualVerified: eval14Done,
        verifiedText: "đã đẩy LMS ✓",
        unverifiedText: "chưa đẩy LMS",
        href: `/final-project?classId=${encodedClass}&sessionNumber=14`,
      })
    );
    if (!isLmsOnlyClass) {
      steps.push(
        {
          stepNumber: 3,
          label: "③ Phiếu điểm",
          statusText: reportCardStale
            ? "Cần quét và đồng bộ lại"
            : reportCardDone
            ? "đã đồng bộ Teaching ✓"
            : "quét & đồng bộ",
          href: `/homework-grader?classId=${encodedClass}`,
          isDone: reportCardDone,
        },
        {
          stepNumber: 4,
          label: "④ Tiến độ 100%",
          statusText: progress14Done
            ? progressPct >= 100
              ? "đã đạt 100% ✓"
              : `đã cập nhật (${progressPct}%) ✓`
            : `đang ${progressPct}%`,
          href: `/teaching-projects?classId=${encodedClass}`,
          isDone: progress14Done,
        }
      );
    }

    const firstPending = steps.find((s) => !s.isDone) || steps[0];
    return {
      classId,
      className,
      currentSessionNumber: 14,
      ...dateProps,
      ...substituteMetaProps,
      sessionBadgeText: "Buổi 14 • Tổng kết CK",
      isCheckpoint: false,
      summaryText: isLmsOnlyClass
        ? "① Nộp SPCK ② Đánh giá"
        : "① Nộp SPCK ② Đánh giá ③ Phiếu điểm ④ Tiến độ 100%",
      primaryHref: firstPending.href,
      primaryActionLabel: getPrimaryActionLabelForStep(firstPending, 14),
      steps,
      allDone: steps.every((s) => s.isDone),
    };
  }

  if (sessionNum === 12 || sessionNum === 13) {
    const milestone = mapSessionToTeachingProgressMilestone(sessionNum);
    const spckDone = sessionNum === 12 ? spck12Done : spck13Done;
    const progressDone =
      typeof input.teachingSessionProgressUpdated === "boolean"
        ? input.teachingSessionProgressUpdated
        : progressPct >= milestone.targetPercent;

    steps.push(
      makeLmsStep({
        stepNumber: 1,
        label: `① Nhận xét buổi ${sessionNum}`,
        actualVerified: commentDone,
        verifiedText: "đã đẩy LMS ✓",
        unverifiedText: "chưa đẩy LMS",
        href: `/session-comments?classId=${encodedClass}&sessionNumber=${sessionNum}`,
      }),
      makeLmsStep({
        stepNumber: 2,
        label: `② Nộp SPCK Buổi ${sessionNum}`,
        actualVerified: spckDone,
        verifiedText: "đã nộp LMS ✓",
        unverifiedText: "chưa nộp LMS",
        href: `/final-project?classId=${encodedClass}&sessionNumber=${sessionNum}`,
      })
    );
    if (!isLmsOnlyClass) {
      steps.push({
        stepNumber: 3,
        label: `③ Tiến độ ${milestone.targetPercent}%`,
        statusText: progressDone
          ? progressPct >= milestone.targetPercent
            ? `đã đạt ${milestone.targetPercent}% ✓`
            : `đã cập nhật (${progressPct}%) ✓`
          : `cập nhật lên ${milestone.targetPercent}%`,
        href: `/teaching-projects?classId=${encodedClass}`,
        isDone: progressDone,
      });
    }

    const firstPending = steps.find((s) => !s.isDone) || steps[0];
    return {
      classId,
      className,
      currentSessionNumber: sessionNum,
      ...dateProps,
      ...substituteMetaProps,
      sessionBadgeText: `Buổi ${sessionNum} • SPCK GĐ${sessionNum === 12 ? 1 : 2}`,
      isCheckpoint: false,
      summaryText: steps.map((s) => `${s.label} (${s.statusText})`).join(" • "),
      primaryHref: firstPending.href,
      primaryActionLabel: getPrimaryActionLabelForStep(firstPending, sessionNum),
      steps,
      allDone: steps.every((s) => s.isDone),
    };
  }

  if (sessionNum === 11) {
    const progressDone =
      typeof input.teachingSessionProgressUpdated === "boolean"
        ? input.teachingSessionProgressUpdated
        : progressPct >= 20;
    steps.push(
      makeLmsStep({
        stepNumber: 1,
        label: "① Nhận xét buổi 11",
        actualVerified: commentDone,
        verifiedText: "đã đẩy LMS ✓",
        unverifiedText: "chưa đẩy LMS",
        href: `/session-comments?classId=${encodedClass}&sessionNumber=11`,
      })
    );
    if (!isLmsOnlyClass) {
      steps.push({
        stepNumber: 2,
        label: "② Tiến độ 20%",
        statusText: progressDone
          ? progressPct >= 20
            ? "đã đạt 20% ✓"
            : `đã cập nhật (${progressPct}%) ✓`
          : "khởi tạo dự án & 20%",
        href: `/teaching-projects?classId=${encodedClass}`,
        isDone: progressDone,
      });
    }

    const firstPending = steps.find((s) => !s.isDone) || steps[0];
    return {
      classId,
      className,
      currentSessionNumber: 11,
      ...dateProps,
      ...substituteMetaProps,
      sessionBadgeText: "Buổi 11 • Mở dự án SPCK",
      isCheckpoint: false,
      summaryText: steps.map((s) => `${s.label} (${s.statusText})`).join(" • "),
      primaryHref: firstPending.href,
      primaryActionLabel: getPrimaryActionLabelForStep(firstPending, 11),
      steps,
      allDone: steps.every((s) => s.isDone),
    };
  }

  if (isCheckpoint) {
    const commentStep = makeLmsStep({
      stepNumber: 1,
      label: `① Nhận xét buổi ${sessionNum}`,
      actualVerified: commentDone,
      verifiedText: "đã đẩy LMS ✓",
      unverifiedText: "chưa đẩy LMS",
      href: `/session-comments?classId=${encodedClass}&sessionNumber=${sessionNum}`,
    });
    steps.push(commentStep);
    if (!isLmsOnlyClass) {
      steps.push({
        stepNumber: 2,
        label: `② Phiếu điểm Checkpoint`,
        statusText: reportCardStale
          ? "Cần quét và đồng bộ lại"
          : reportCardDone
          ? "đã đồng bộ Teaching ✓"
          : "quét & đồng bộ Teaching",
        href: `/homework-grader?classId=${encodedClass}`,
        isDone: reportCardDone,
      });
    }

    const firstPending = steps.find((s) => !s.isDone) || steps[0];
    return {
      classId,
      className,
      currentSessionNumber: sessionNum,
      ...dateProps,
      ...substituteMetaProps,
      sessionBadgeText: `Buổi ${sessionNum} • Checkpoint`,
      isCheckpoint: true,
      summaryText: isLmsOnlyClass
        ? `Nhận xét buổi ${sessionNum} (${commentStep.statusText})`
        : `Nhận xét buổi ${sessionNum} (${commentStep.statusText}) • Phiếu điểm Checkpoint (${
            reportCardStale
              ? "Cần quét và đồng bộ lại"
              : reportCardDone
              ? "đã đồng bộ ✓"
              : "chưa đồng bộ"
          })`,
      primaryHref: firstPending.href,
      primaryActionLabel: getPrimaryActionLabelForStep(firstPending, sessionNum),
      steps,
      allDone: steps.every((s) => s.isDone),
    };
  }

  const singleStep = makeLmsStep({
    stepNumber: 1,
    label: `${STEP_SYMBOLS[0]} Nhận xét buổi ${sessionNum}`,
    actualVerified: commentDone,
    verifiedText: "đã đẩy LMS ✓",
    unverifiedText: "chưa đẩy LMS",
    href: `/session-comments?classId=${encodedClass}&sessionNumber=${sessionNum}`,
  });
  steps.push(singleStep);

  return {
    classId,
    className,
    currentSessionNumber: sessionNum,
    ...dateProps,
    ...substituteMetaProps,
    sessionBadgeText: `Buổi ${sessionNum}`,
    isCheckpoint: false,
    summaryText: `Nhận xét buổi ${sessionNum} (${singleStep.statusText})`,
    primaryHref: singleStep.href,
    primaryActionLabel: getPrimaryActionLabelForStep(singleStep, sessionNum),
    steps,
    allDone: singleStep.isDone,
  };
}

export function computeAverageTeachingProgressPercent(
  tasksJson?: string | null,
  progressJson?: string | null,
  endDate?: string | null
): number {
  if (!progressJson) return 0;
  try {
    const progressMap = JSON.parse(progressJson) as Record<string, number>;
    const tasks = normalizeTeachingProjectTasks(tasksJson || "[]", endDate || "");
    const validTasks = tasks.filter((t) => Number(t.taskId) > 0);
    if (validTasks.length === 0) {
      const vals = Object.values(progressMap).map(Number).filter(Number.isFinite);
      if (vals.length === 0) return 0;
      return Math.floor(vals.reduce((a, b) => a + b, 0) / vals.length);
    }
    const studentIds = Array.from(
      new Set(validTasks.flatMap((t) => t.assignedStudentIds || []))
    );
    if (studentIds.length === 0) return 0;
    let totalWeighted = 0;
    for (const sid of studentIds) {
      let stuScore = 0;
      for (const task of validTasks) {
        const pct = Number(progressMap[`${task.taskId}_${sid}`] ?? 0);
        stuScore += (pct * (Number(task.weightPercent) || 20)) / 100;
      }
      totalWeighted += stuScore;
    }
    return Math.floor(totalWeighted / studentIds.length);
  } catch {
    return 0;
  }
}

/**
 * Kiểm tra lớp đã được giáo viên cập nhật tiến độ báo cáo phụ huynh trên Teaching
 * cho phần công việc của buổi học hiện tại hay chưa:
 * - Buổi 11 (mốc 1/5 việc - 20%): ít nhất 1/5 công việc đã có tiến độ > 0%
 * - Buổi 12 (mốc 3/5 việc - 60%): ít nhất 3/5 công việc đã có tiến độ > 0%
 * - Buổi 13 (mốc 4/5 việc - 80%): ít nhất 4/5 công việc đã có tiến độ > 0%
 * - Buổi 14 (mốc 5/5 việc - 100%): đủ 5/5 công việc đã có tiến độ > 0%
 * (Không ép toàn bộ học viên phải đạt 100% ở mọi ô vì có học viên làm chậm/vắng không thể tự nâng điểm khống).
 */
export function hasClassUpdatedTeachingProgressForSession(params: {
  sessionNumber: number;
  tasksJson?: string | null;
  progressJson?: string | null;
  studentsJson?: string | null;
  endDate?: string | null;
}): boolean {
  const milestone = mapSessionToTeachingProgressMilestone(params.sessionNumber);
  const requiredTaskCount = milestone.milestoneTaskCount;
  if (requiredTaskCount <= 0) return true;
  if (!params.progressJson) return false;

  try {
    const progressMap = JSON.parse(params.progressJson) as Record<string, number>;
    if (
      !progressMap ||
      typeof progressMap !== "object" ||
      Array.isArray(progressMap)
    ) {
      return false;
    }
    const tasks = normalizeTeachingProjectTasks(
      params.tasksJson || "[]",
      params.endDate || ""
    );
    const validTasks = tasks
      .filter((t) => Number.isInteger(Number(t.taskId)) && Number(t.taskId) > 0)
      .sort((a, b) => Number(a.slotIndex || 0) - Number(b.slotIndex || 0));

    const totalValidWeight = validTasks.reduce(
      (sum, t) => sum + (Number(t.weightPercent) || 0),
      0
    );
    const effectiveRequiredTaskCount =
      validTasks.length > 0 && totalValidWeight >= 99
        ? params.sessionNumber >= 14
          ? validTasks.length
          : Math.min(
              validTasks.length,
              Math.max(
                1,
                Math.round((milestone.targetPercent / 100) * validTasks.length)
              )
            )
        : requiredTaskCount;

    if (validTasks.length < effectiveRequiredTaskCount) {
      return false;
    }

    let hasStudentsRoster = false;
    const activeStudentIds = new Set<number>();
    if (params.studentsJson) {
      try {
        const parsedStudents = JSON.parse(params.studentsJson);
        if (Array.isArray(parsedStudents) && parsedStudents.length > 0) {
          hasStudentsRoster = true;
          for (const s of parsedStudents) {
            const sid = Number(s?.id);
            const st = String(s?.status || "").trim().toLowerCase();
            const isInactive =
              st.includes("bảo lưu") ||
              st.includes("nghỉ học") ||
              st.includes("inactive");
            if (Number.isInteger(sid) && sid > 0 && !isInactive) {
              activeStudentIds.add(sid);
            }
          }
        }
      } catch {
        // ignore malformed studentsJson
      }
    }

    if (hasStudentsRoster && activeStudentIds.size === 0) {
      return false;
    }

    const hasTaskPositiveProgress = (
      task: (typeof validTasks)[number]
    ): boolean => {
      const tid = Number(task.taskId);
      if (!Number.isInteger(tid) || tid <= 0) return false;
      const assigned = Array.isArray(task.assignedStudentIds)
        ? task.assignedStudentIds
            .map((id) => Number(id))
            .filter((id) => Number.isInteger(id) && id > 0)
        : [];
      if (assigned.length === 0) {
        return false;
      }
      const eligibleAssigned = hasStudentsRoster
        ? assigned.filter((sid) => activeStudentIds.has(sid))
        : assigned;
      if (eligibleAssigned.length === 0) {
        return false;
      }
      return eligibleAssigned.some((sid) => {
        const val = Number(progressMap[`${tid}_${sid}`] ?? 0);
        return Number.isFinite(val) && val > 0;
      });
    };

    const updatedTaskIds = new Set(
      validTasks
        .filter(hasTaskPositiveProgress)
        .map((t) => Number(t.taskId))
    );
    return updatedTaskIds.size >= effectiveRequiredTaskCount;
  } catch {
    return false;
  }
}

function isSessionFeedbackVerifiedInDb(
  db: any,
  classId: string,
  sessionNum: number
): boolean {
  try {
    const allStuRows = db
      .prepare(`SELECT studentId, isActive FROM students WHERE classId = ?`)
      .all(classId) as Array<{ studentId?: string; isActive?: number }>;
    const activeStudentIds = allStuRows
      .filter((r) => Number(r.isActive) === 1)
      .map((r) => String(r.studentId || "").trim())
      .filter(Boolean);
    const hasRosterInDb = allStuRows.length > 0;
    const sessionRow = db
      .prepare(
        `SELECT sessionId FROM classes_sessions WHERE classId = ? AND sessionNumber = ? LIMIT 1`
      )
      .get(classId, sessionNum) as { sessionId?: string } | undefined;
    const padded = `${classId}_SESS_${String(sessionNum).padStart(2, "0")}`;
    const unpadded = `${classId}_SESS_${sessionNum}`;
    const resolved = sessionRow?.sessionId || padded;
    const fbRows = db
      .prepare(
        `SELECT studentId, status, attendanceStatus FROM session_feedbacks
         WHERE classId = ? AND sessionId IN (?, ?, ?)`
      )
      .all(classId, resolved, padded, unpadded) as Array<{
      studentId?: string;
      status?: string;
      attendanceStatus?: string;
    }>;
    const fbByStudent = new Map(
      fbRows
        .map((r) => [String(r.studentId || "").trim(), r] as const)
        .filter(([sid]) => Boolean(sid))
    );
    const candidateIds = hasRosterInDb
      ? activeStudentIds
      : Array.from(fbByStudent.keys());
    const requiredIds = candidateIds.filter(
      (sid) =>
        String(fbByStudent.get(sid)?.attendanceStatus || "")
          .trim()
          .toUpperCase() !== "ABSENT"
    );
    return (
      requiredIds.length > 0 &&
      requiredIds.every((sid) => fbByStudent.get(sid)?.status === "VERIFIED")
    );
  } catch {
    return false;
  }
}

export function getDashboardTodayTodoCards(options?: {
  limit?: number;
  includeSynthetic?: boolean;
  includeFinishedDays?: number;
}): ClassTodayTodoCard[] {
  const limit = options?.limit ?? 24;
  const includeFinishedDays =
    typeof options?.includeFinishedDays === "number" &&
    Number.isFinite(options.includeFinishedDays)
      ? Math.max(0, options.includeFinishedDays)
      : DASHBOARD_FINISHED_CLASS_GRACE_DAYS;
  try {
    const db = getDb();
    const syllabusList = getCoursesSyllabus();
    const rawRunningList = getRunningClasses() || [];
    const rawRunningMap = new Map(
      rawRunningList.map((r) => [
        String(r.classCode || "").trim().toUpperCase(),
        Number((r as any).currentSessionNumber) || 0,
      ])
    );
    const activeRunningCodes = new Set(
      rawRunningList
        .filter((r) => isConfirmedRunningStatus(r.status))
        .map((r) => String(r.classCode || "").trim().toUpperCase())
        .filter(Boolean)
    );
    const substituteMap =
      typeof getSubstituteClassesMap === "function"
        ? getSubstituteClassesMap()
        : {};
    const classes = listClasses({
      scope: "running",
      includeFinishedDays,
      includeSynthetic: options?.includeSynthetic ?? false,
    }).filter(
      (cls) =>
        !(cls.isSubstitute && cls.substituteDismissed) &&
        !(cls.isTransferredOut && cls.substituteDismissed) &&
        (cls.status !== "Finished" ||
          !isFinishedClassSupersededByRunningSuccessor(
            cls.classCode,
            activeRunningCodes
          ))
    );

    return classes
      .map((cls): ClassTodayTodoCard | null => {
      const classId = cls.classCode;
      const fallbackSess = rawRunningMap.get(classId) || 1;
      const hasSubstituteSessions =
        Boolean(cls.isSubstitute) &&
        Array.isArray(cls.substituteSessions) &&
        cls.substituteSessions.length > 0;
      const sessionNum = hasSubstituteSessions
        ? Math.min(14, Math.max(1, Math.max(...cls.substituteSessions!)))
        : cls.currentSessionNumber > 0
        ? cls.currentSessionNumber
        : fallbackSess;

      const allStuRows = db
        .prepare(
          `SELECT studentId, isActive FROM students
           WHERE classId = ?`
        )
        .all(classId) as Array<{ studentId?: string; isActive?: number }>;
      const activeStudentIds = allStuRows
        .filter((r) => Number(r.isActive) === 1)
        .map((r) => String(r.studentId || "").trim())
        .filter(Boolean);
      const hasRosterInDb = allStuRows.length > 0;

      const sessionRow = db
        .prepare(
          `SELECT sessionId, date FROM classes_sessions
           WHERE classId = ? AND sessionNumber = ?
           LIMIT 1`
        )
        .get(classId, sessionNum) as { sessionId?: string; date?: string } | undefined;
      const paddedSessionId = `${classId}_SESS_${String(sessionNum).padStart(2, "0")}`;
      const unpaddedSessionId = `${classId}_SESS_${sessionNum}`;
      const resolvedSessionId = sessionRow?.sessionId || paddedSessionId;
      const rawSessionDate =
        String(sessionRow?.date || "").trim() ||
        (!hasSubstituteSessions || sessionNum === cls.currentSessionNumber
          ? String(cls.currentSessionDate || "").trim()
          : "");
      const parsedSessionDateMs = rawSessionDate
        ? parseClassDateToEndOfDayMs(rawSessionDate)
        : null;
      const resolvedSessionDate =
        parsedSessionDateMs !== null
          ? formatMsToDdMmYyyy(parsedSessionDateMs)
          : rawSessionDate || undefined;

      const fbRows = db
        .prepare(
          `SELECT studentId, status, attendanceStatus, finalText
           FROM session_feedbacks
           WHERE classId = ? AND sessionId IN (?, ?, ?)`
        )
        .all(classId, resolvedSessionId, paddedSessionId, unpaddedSessionId) as Array<{
        studentId?: string;
        status?: string;
        attendanceStatus?: string;
        finalText?: string;
      }>;
      const fbByStudent = new Map(
        fbRows
          .map((r) => [String(r.studentId || "").trim(), r] as const)
          .filter(([sid]) => Boolean(sid))
      );
      const candidateCommentStudentIds = hasRosterInDb
        ? activeStudentIds
        : Array.from(fbByStudent.keys());
      const requiredPresentCommentStudentIds = candidateCommentStudentIds.filter(
        (sid) =>
          String(fbByStudent.get(sid)?.attendanceStatus || "")
            .trim()
            .toUpperCase() !== "ABSENT"
      );
      const hasAllStrictVerified =
        requiredPresentCommentStudentIds.length > 0 &&
        requiredPresentCommentStudentIds.every(
          (sid) => fbByStudent.get(sid)?.status === "VERIFIED"
        );
      const sessionCommentVerified = hasAllStrictVerified;

      const spckRows = db
        .prepare(
          `SELECT studentId, status, sessionResultsJson FROM spck_uploads
           WHERE classId = ?`
        )
        .all(classId) as Array<{
        studentId?: string;
        status?: string;
        sessionResultsJson?: string;
      }>;
      const spckByStudent = new Map(
        spckRows
          .map((r) => [String(r.studentId || "").trim(), r] as const)
          .filter(([sid]) => Boolean(sid))
      );

      const spckSessionRows = db
        .prepare(
          `SELECT studentId, sessionNumber, draftStatus, lastAttemptStatus, lastVerifiedHash, lastVerifiedAt
           FROM spck_session_submissions
           WHERE classId = ?`
        )
        .all(classId) as Array<{
        studentId?: string;
        sessionNumber?: number;
        draftStatus?: string;
        lastAttemptStatus?: string | null;
        lastVerifiedHash?: string | null;
        lastVerifiedAt?: string | null;
      }>;

      const spckClassSessRows = db
        .prepare(
          `SELECT sessionId, sessionNumber FROM classes_sessions
           WHERE classId = ? AND sessionNumber IN (12, 13, 14)`
        )
        .all(classId) as Array<{ sessionId?: string; sessionNumber?: number }>;
      const spckSessIdByNumber = new Map<number, string>();
      for (const r of spckClassSessRows) {
        if (r.sessionNumber && r.sessionId) {
          spckSessIdByNumber.set(Number(r.sessionNumber), String(r.sessionId));
        }
      }
      const getAbsentStudentIdsForSession = (
        targetSessNum: 12 | 13
      ): Set<string> => {
        const paddedId = `${classId}_SESS_${String(targetSessNum).padStart(2, "0")}`;
        const unpaddedId = `${classId}_SESS_${targetSessNum}`;
        const resolvedId = spckSessIdByNumber.get(targetSessNum) || paddedId;
        const attRows = db
          .prepare(
            `SELECT studentId, attendanceStatus FROM session_feedbacks
             WHERE classId = ? AND sessionId IN (?, ?, ?)
             ORDER BY updatedAt ASC`
          )
          .all(classId, resolvedId, paddedId, unpaddedId) as Array<{
          studentId?: string;
          attendanceStatus?: string;
        }>;
        const latestAttByStudent = new Map<string, string>();
        for (const r of attRows) {
          const sid = String(r.studentId || "").trim();
          const att = String(r.attendanceStatus || "").trim().toUpperCase();
          if (sid && att) {
            latestAttByStudent.set(sid, att);
          }
        }
        const absentSet = new Set<string>();
        for (const [sid, att] of latestAttByStudent.entries()) {
          if (att === "ABSENT") {
            absentSet.add(sid);
          }
        }
        return absentSet;
      };

      const checkSpckSessionVerified = (targetSess: 12 | 13 | 14): boolean => {
        const sessRows = spckSessionRows.filter(
          (r) => Number(r.sessionNumber) === targetSess
        );
        const sessByStudent = new Map(
          sessRows
            .map((r) => [String(r.studentId || "").trim(), r] as const)
            .filter(([sid]) => Boolean(sid))
        );
        const absentStudentIdsInTargetSess =
          targetSess === 14
            ? new Set<string>()
            : getAbsentStudentIdsForSession(targetSess);
        const candidateSpckStudentIds = hasRosterInDb
          ? activeStudentIds
          : Array.from(
              new Set([...sessByStudent.keys(), ...spckByStudent.keys()])
            );
        const requiredSpckStudentIds = candidateSpckStudentIds.filter(
          (sid) => !absentStudentIdsInTargetSess.has(sid)
        );
        if (requiredSpckStudentIds.length === 0) return false;
        return requiredSpckStudentIds.every((sid) => {
          const sessRec = sessByStudent.get(sid);
          const row = spckByStudent.get(sid);
          let hasVerifiedInResultsMap = false;
          let hasFailedInResultsMap = false;
          let hasAnySessionKeyInResultsMap = false;
          if (row?.sessionResultsJson) {
            try {
              const map = JSON.parse(row.sessionResultsJson || "{}") as Record<
                string,
                {
                  status?: string;
                  lastVerifiedAt?: string | null;
                  verifiedAt?: string | null;
                  lastVerifiedContentHash?: string | null;
                }
              >;
              if (map && typeof map === "object") {
                hasAnySessionKeyInResultsMap = ["12", "13", "14"].some((k) =>
                  Object.prototype.hasOwnProperty.call(map, k)
                );
                const entry = map[String(targetSess)];
                const entryStatus = String(entry?.status || "")
                  .trim()
                  .toUpperCase();
                if (entryStatus === "FAILED") {
                  hasFailedInResultsMap = true;
                  hasVerifiedInResultsMap = false;
                } else {
                  hasVerifiedInResultsMap =
                    entryStatus === "VERIFIED" ||
                    Boolean(
                      String(
                        entry?.lastVerifiedAt ||
                          entry?.verifiedAt ||
                          entry?.lastVerifiedContentHash ||
                          ""
                      ).trim()
                    );
                }
              }
            } catch {
              hasVerifiedInResultsMap =
                targetSess === 13 && row.status === "VERIFIED";
            }
          }
          if (sessRec) {
            const draftStatus = String(sessRec.draftStatus || "")
              .trim()
              .toUpperCase();
            const lastAttemptStatus = String(sessRec.lastAttemptStatus || "")
              .trim()
              .toUpperCase();
            if (draftStatus === "FAILED" || lastAttemptStatus === "FAILED") {
              return false;
            }
            if (draftStatus === "VERIFIED") return true;
            if (hasFailedInResultsMap) return false;
            return (
              Boolean(String(sessRec.lastVerifiedAt || "").trim()) ||
              Boolean(String(sessRec.lastVerifiedHash || "").trim()) ||
              hasVerifiedInResultsMap
            );
          }
          if (!row || hasFailedInResultsMap) return false;
          return (
            hasVerifiedInResultsMap ||
            (targetSess === 13 &&
              !hasAnySessionKeyInResultsMap &&
              row.status === "VERIFIED")
          );
        });
      };

      const evalRows = db
        .prepare(
          `SELECT studentId, status FROM spck_session14_evaluations
           WHERE classId = ?`
        )
        .all(classId) as Array<{ studentId?: string; status?: string }>;
      const evalByStudent = new Map(
        evalRows
          .map((r) => [String(r.studentId || "").trim(), r.status] as const)
          .filter(([sid]) => Boolean(sid))
      );
      const candidateEvalStudentIds = hasRosterInDb
        ? activeStudentIds
        : Array.from(evalByStudent.keys());
      const session14EvalVerified =
        candidateEvalStudentIds.length > 0 &&
        candidateEvalStudentIds.every((sid) => evalByStudent.get(sid) === "VERIFIED");

      const reportCardRow = db
        .prepare(
          `SELECT status, teachingSyncStatus, lmsSnapshotJson, teachingSyncedAt, updatedAt
           FROM class_report_cards
           WHERE classId = ?
           LIMIT 1`
        )
        .get(classId) as
        | {
            status?: string;
            teachingSyncStatus?: string;
            lmsSnapshotJson?: string;
            teachingSyncedAt?: string | null;
            updatedAt?: string;
          }
        | undefined;

      let parsedSnapshot: { scrapedAt?: string } | null = null;
      if (reportCardRow?.lmsSnapshotJson) {
        try {
          const parsed = JSON.parse(reportCardRow.lmsSnapshotJson);
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            parsedSnapshot = parsed as { scrapedAt?: string };
          }
        } catch {
          parsedSnapshot = null;
        }
      }
      const baselineScrapedAt =
        parsedSnapshot?.scrapedAt ||
        reportCardRow?.teachingSyncedAt ||
        reportCardRow?.updatedAt ||
        undefined;
      const staleness = computeReportCardStaleness(
        classId,
        (baselineScrapedAt
          ? { ...(parsedSnapshot || {}), scrapedAt: baselineScrapedAt }
          : parsedSnapshot) as any,
        {
          currentSessionNumber: sessionNum,
          syllabusList,
        }
      );
      const wasReportCardVerified =
        reportCardRow?.status === "VERIFIED" ||
        reportCardRow?.teachingSyncStatus === "VERIFIED";
      const reportCardStale = Boolean(
        reportCardRow &&
          (reportCardRow.teachingSyncStatus === "OUTDATED" ||
            reportCardRow.teachingSyncStatus === "OUT_OF_SYNC" ||
            ((wasReportCardVerified ||
              Boolean(reportCardRow.teachingSyncedAt) ||
              Boolean(parsedSnapshot?.scrapedAt)) &&
              staleness.isStale))
      );

      const teachingProjRow = db
        .prepare(
          `SELECT status, tasksJson, progressJson, studentsJson, endDate FROM teaching_final_projects
           WHERE classId = ?
           LIMIT 1`
        )
        .get(classId) as
        | {
            status?: string;
            tasksJson?: string;
            progressJson?: string;
            studentsJson?: string;
            endDate?: string;
          }
        | undefined;

      const teachingProgressPercent = computeAverageTeachingProgressPercent(
        teachingProjRow?.tasksJson,
        teachingProjRow?.progressJson,
        teachingProjRow?.endDate
      );
      const teachingSessionProgressUpdated =
        hasClassUpdatedTeachingProgressForSession({
          sessionNumber: sessionNum,
          tasksJson: teachingProjRow?.tasksJson,
          progressJson: teachingProjRow?.progressJson,
          studentsJson: teachingProjRow?.studentsJson,
          endDate: teachingProjRow?.endDate,
        });

      const spck12Done = checkSpckSessionVerified(12);
      const spck13Done = checkSpckSessionVerified(13);
      const spck14Done = checkSpckSessionVerified(14);

      if (cls.isTransferredOut) {
        const subEntry: SubstituteClassEntry = substituteMap[classId] || {
          classCode: classId,
          role: "TRANSFERRED_OUT",
          isSubstitute: false,
          isTransferredOut: true,
          source: cls.substituteSource || "AUTO",
          substituteSessions: [],
          transferredAfterSession: cls.transferredAfterSession,
          dismissed: cls.substituteDismissed,
          updatedAt: "",
        };
        const lastTaughtVerified =
          sessionNum >= 14
            ? spck14Done && session14EvalVerified
            : sessionNum === 12 || sessionNum === 13
            ? sessionCommentVerified && (sessionNum === 12 ? spck12Done : spck13Done)
            : sessionCommentVerified;
        if (
          shouldHideTransferredOutClassFromDashboard({
            entry: subEntry,
            currentSessionNumber: sessionNum,
            lastTaughtSessionVerified: lastTaughtVerified,
          })
        ) {
          return null;
        }
      }

      const otherTeacherBySession = cls.otherTeacherBySession || {};
      const myScheduledSessions = Array.isArray(cls.myScheduledSessions)
        ? cls.myScheduledSessions
        : [];
      const otherTeacherForSess = String(
        otherTeacherBySession[String(sessionNum)] || ""
      ).trim();
      const isCurrentSessionCoveredByOther =
        !cls.isSubstitute &&
        !cls.isTransferredOut &&
        (Boolean(otherTeacherForSess) ||
          (myScheduledSessions.length > 0 &&
            !myScheduledSessions.includes(sessionNum)));

      return buildClassTodayTodoCard({
        classId,
        className: cls.className || cls.courseName || classId,
        courseName: cls.courseName,
        currentSessionNumber: sessionNum,
        sessionDate: resolvedSessionDate,
        syllabusList,
        sessionCommentVerified,
        reportCardVerified: wasReportCardVerified && !reportCardStale,
        reportCardStale,
        spckSessionVerified: {
          12: spck12Done,
          13: spck13Done,
          14: spck14Done,
        },
        session14EvalVerified,
        teachingProgressPercent,
        teachingSessionProgressUpdated,
        teacherRole: cls.teacherRole,
        isSubstitute: cls.isSubstitute,
        isTransferredOut: cls.isTransferredOut,
        transferredAfterSession: cls.transferredAfterSession,
        isCurrentSessionCoveredByOther,
        ...(otherTeacherForSess
          ? { currentSessionOtherTeacher: otherTeacherForSess }
          : {}),
        substituteMainTeacher: cls.substituteMainTeacher,
        substituteSessions: cls.substituteSessions,
        substituteDismissed: cls.substituteDismissed,
        needsSync: cls.needsSync,
      });
      })
      .filter((c): c is ClassTodayTodoCard => Boolean(c))
      .sort((a, b) => {
        const aToday = a.isTodaySession ? 1 : 0;
        const bToday = b.isTodaySession ? 1 : 0;
        return bToday - aToday;
      })
      .slice(0, limit);
  } catch {
    return [];
  }
}

export function getDismissedSubstituteClasses(options?: {
  nowMs?: number;
  graceDays?: number;
}): DismissedSubstituteClassItem[] {
  try {
    const nowMs =
      typeof options?.nowMs === "number" && Number.isFinite(options.nowMs)
        ? options.nowMs
        : Date.now();
    const graceDays =
      typeof options?.graceDays === "number" && Number.isFinite(options.graceDays)
        ? Math.max(0, options.graceDays)
        : DASHBOARD_HANDOVER_GRACE_DAYS;
    const subMap =
      typeof getSubstituteClassesMap === "function"
        ? getSubstituteClassesMap()
        : {};
    const dirMap =
      typeof queryClassDirectory === "function"
        ? queryClassDirectory({
            scope: "all",
            includeSynthetic: true,
            nowMs,
          }).allClassesMap
        : new Map();
    const rawRunningList = getRunningClasses() || [];
    const activeRunningCodes = new Set(
      rawRunningList
        .filter((r) => isConfirmedRunningStatus(r.status))
        .map((r) => String(r.classCode || "").trim().toUpperCase())
        .filter(Boolean)
    );
    const db = getDb();

    const hiddenEntries = Object.values(subMap).filter((entry) => {
      if (!entry) return false;
      const dirItem = dirMap.get(entry.classCode);
      const curSess = Number(dirItem?.currentSessionNumber || 0);
      const afterSess =
        typeof entry.transferredAfterSession === "number"
          ? entry.transferredAfterSession
          : 0;

      let isFinishedOutsideGraceOrSuperseded = false;
      if (dirItem?.status === "Finished") {
        if (
          isFinishedClassSupersededByRunningSuccessor(
            entry.classCode,
            activeRunningCodes
          )
        ) {
          isFinishedOutsideGraceOrSuperseded = true;
        } else {
          const grace = isFinishedClassWithinGraceWindow(
            entry.classCode,
            dirItem.endDate,
            DASHBOARD_FINISHED_CLASS_GRACE_DAYS,
            nowMs
          );
          if (
            grace.isKnownDate &&
            !grace.withinWindow &&
            (grace.daysSinceSession14 ?? -1) > 0
          ) {
            isFinishedOutsideGraceOrSuperseded = true;
          }
        }
      }

      const lastVerified =
        entry.isTransferredOut === true &&
        afterSess > 0 &&
        curSess > 0 &&
        curSess <= afterSess
          ? isSessionFeedbackVerifiedInDb(db, entry.classCode, curSess)
          : false;

      let lastTaughtSessionDateMs: number | null = null;
      if (entry.isTransferredOut === true && afterSess > 0) {
        try {
          const sessRow = db
            .prepare(
              `SELECT date FROM classes_sessions
               WHERE classId = ? AND sessionNumber = ?
               LIMIT 1`
            )
            .get(entry.classCode, afterSess) as { date?: string } | undefined;
          const rawDate = String(sessRow?.date || "").trim();
          if (rawDate) {
            lastTaughtSessionDateMs = parseClassDateToEndOfDayMs(rawDate);
          }
        } catch {
          lastTaughtSessionDateMs = null;
        }
      }

      return shouldShowInDashboardHandoverStrip({
        entry,
        currentSessionNumber: curSess,
        lastTaughtSessionVerified: lastVerified,
        lastTaughtSessionDateMs,
        isFinishedOutsideGraceOrSuperseded,
        nowMs,
        graceDays,
      });
    });
    if (hiddenEntries.length === 0) {
      return [];
    }

    return hiddenEntries
      .map((entry) => {
        const dirItem = dirMap.get(entry.classCode);
        const role: "SUBSTITUTE" | "TRANSFERRED_OUT" = entry.isTransferredOut
          ? "TRANSFERRED_OUT"
          : "SUBSTITUTE";
        return {
          classCode: entry.classCode,
          className:
            dirItem?.className || dirItem?.courseName || entry.classCode,
          role,
          ...(entry.mainTeacherName
            ? { mainTeacherName: entry.mainTeacherName }
            : {}),
          substituteSessions: Array.isArray(entry.substituteSessions)
            ? entry.substituteSessions
            : [],
          ...(entry.isTransferredOut &&
          typeof entry.transferredAfterSession === "number"
            ? { transferredAfterSession: entry.transferredAfterSession }
            : {}),
          dismissedAt: entry.dismissedAt ?? null,
        };
      })
      .sort((a, b) => a.classCode.localeCompare(b.classCode));
  } catch {
    return [];
  }
}
