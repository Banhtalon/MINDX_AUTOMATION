import { NextResponse } from "next/server";
import { validateLocalRequest } from "@/lib/security/local-guard";
import {
  classSessionRepo,
  studentRepo,
  sessionFeedbackRepo,
  getDb,
  migrateLegacyReconciliationAlerts,
  isLegacyL15DriftErrorMessage,
} from "@/lib/db/sqlite";
import {
  getClassSyllabusOverrides,
  getQuickTags,
  getCoursesSyllabus,
  isSyllabusContentPendingVerification,
  isTopicFromUnverifiedSyllabus,
  isUnverifiedSyllabusPlaceholderText,
  resolveCourseSyllabusForClass,
  resolveSessionStudyMaterials,
  type CourseSyllabus,
  type RunningClassItem,
} from "@/lib/db/json-config";
import {
  detectTrackByClassCode,
  normalizeQuickTagsForTrack,
  filterInheritableQuickTags,
} from "@/lib/quick-tags";
import { listClasses, listStudents } from "@/lib/classes/class-directory";
import { config } from "@/lib/config";
import { normalizeLmsBaseOrigin } from "@/lib/lms/lms-class-url";
import { resolveKnownLmsClassIdsMap } from "@/lib/lms/lms-class-id-store";
import { isSaveCommentsSessionRunning } from "@/lib/queue/task-queue";
import {
  isLegoRoboticsClassCodePure,
  resolveCheckpointStageForSession,
} from "@/lib/checkpoint/checkpoint-competency";
import { computeCheckpointDataForSession } from "@/lib/checkpoint/checkpoint-history-loader";
import { isClassroomLogPending } from "@/lib/classroom/classroom-server-helpers";
import { sanitizeErrorMessage } from "@/lib/security/secret-redactor";

const safeFilterInheritableQuickTags =
  typeof filterInheritableQuickTags === "function"
    ? filterInheritableQuickTags
    : (tags: string[]) => tags;

const safeIsClassroomLogPending =
  typeof isClassroomLogPending === "function" ? isClassroomLogPending : () => false;

const safeResolveSessionStudyMaterialsList =
  typeof resolveSessionStudyMaterials === "function"
    ? resolveSessionStudyMaterials
    : (course?: CourseSyllabus | null, sessionNumber?: number | null) => {
        if (!course) return { url: "", label: "", source: "none" as const };
        const num = Number(sessionNumber);
        const matchedSess =
          Number.isFinite(num) && num > 0 && Array.isArray(course.sessions)
            ? course.sessions.find((s) => Number(s?.sessionNumber) === num)
            : undefined;
        const sessionUrl =
          typeof matchedSess?.studyMaterialsUrl === "string"
            ? matchedSess.studyMaterialsUrl.trim()
            : "";
        const courseUrl =
          typeof course.studyMaterialsUrl === "string" ? course.studyMaterialsUrl.trim() : "";
        const sessionLabel =
          typeof matchedSess?.studyMaterialsLabel === "string"
            ? matchedSess.studyMaterialsLabel.trim()
            : "";
        const courseLabel =
          typeof course.studyMaterialsLabel === "string"
            ? course.studyMaterialsLabel.trim()
            : "";
        return {
          url: sessionUrl || courseUrl || "",
          label: sessionLabel || courseLabel || "",
          source: sessionUrl ? ("session" as const) : courseUrl ? ("course" as const) : ("none" as const),
        };
      };

function parseVerifiedSessionNumber(sid: unknown, dbSessionNum?: unknown): number {
  const n = Number(dbSessionNum);
  if (Number.isInteger(n) && n > 0) return n;
  const match = String(sid || "")
    .trim()
    .match(/(?:^|[_-])SESS(?:ION)?[_-]?0*(\d+)$/i);
  if (!match) return 0;
  const parsed = Number(match[1]);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : 0;
}

const safeResolveCheckpointStageList =
  typeof resolveCheckpointStageForSession === "function"
    ? resolveCheckpointStageForSession
    : (_classCode?: string | null, _sessionNumber?: number | null, _cfg?: unknown) => ({
        isCheckpoint: false,
        isRobotics: false,
        cpStage: null,
        stageStartSession: 1,
        stageEndSession: 1,
        previousCpSession: null,
      });
const safeComputeCheckpointList =
  typeof computeCheckpointDataForSession === "function" ? computeCheckpointDataForSession : null;

function isLegacyL15DriftSafe(msg?: string | null): boolean {
  if (typeof isLegacyL15DriftErrorMessage === "function") {
    return isLegacyL15DriftErrorMessage(msg);
  }
  const text = String(msg || "").trim();
  if (!text) return false;
  return (
    /Nhận xét(?:\s+ngoài)?\s+trên\s+LMS\s+đã\s+thay\s+đổi/i.test(text) ||
    /Nhận xét\s+trên\s+LMS\s+đang\s+trống/i.test(text)
  );
}

function resolveCourseForClassCodeList(
  classCode: string | null | undefined,
  syllabusList: CourseSyllabus[],
  classOverrides?: Record<string, string>
) {
  if (typeof resolveCourseSyllabusForClass === "function") {
    return resolveCourseSyllabusForClass(classCode, syllabusList, classOverrides);
  }
  const cleanClass = String(classCode || "").trim().toUpperCase();
  const isLego =
    typeof isLegoRoboticsClassCodePure === "function"
      ? isLegoRoboticsClassCodePure(cleanClass)
      : false;
  return {
    status: "UNMATCHED" as const,
    classCode: cleanClass,
    isLego,
    isRobotics: isLego,
    course: null as CourseSyllabus | null,
    matchedBy: "none" as const,
    candidateCourseCodes: [] as string[],
  };
}

function isSyllabusPendingSafe(
  course?: Pick<CourseSyllabus, "contentStatus"> | null,
  session?: { contentStatus?: string } | null
): boolean {
  if (typeof isSyllabusContentPendingVerification === "function") {
    return isSyllabusContentPendingVerification(course, session);
  }
  return (
    String(course?.contentStatus || "").toUpperCase() === "PENDING_VERIFICATION" ||
    String(session?.contentStatus || "").toUpperCase() === "PENDING_VERIFICATION"
  );
}

function formatStartEndTimeSlot(startTime?: string | null, endTime?: string | null): string {
  const s = String(startTime || "").trim();
  const e = String(endTime || "").trim();
  if (s && e) return `${s} - ${e}`;
  return "";
}

function isSession14Category(cat: { category?: string; categoryName?: string; track?: string } | null | undefined): boolean {
  if (!cat) return false;
  const track = String(cat.track || "").trim().toLowerCase();
  const key = String(cat.category || "").trim().toLowerCase();
  const name = String(cat.categoryName || "").trim().toLowerCase();
  return (
    track === "session14" ||
    track === "spck" ||
    key.startsWith("spck_") ||
    key.includes("session14") ||
    /buổi\s*14|spck/i.test(name)
  );
}

function buildMergedRunningClasses(): RunningClassItem[] {
  return typeof listClasses === "function" ? listClasses({ scope: "running" }) : [];
}

export async function GET(req: Request) {
  const guard = validateLocalRequest(req);
  if (guard) return guard;

  try {
    const url = new URL(req.url);
    const rawClassId = url.searchParams.get("classId");
    const runningClasses = buildMergedRunningClasses();
    let classId = rawClassId && rawClassId.trim() ? rawClassId.trim().toUpperCase() : null;
    if (!classId) {
      if (runningClasses.length > 0) {
        classId = runningClasses[0].classCode;
      } else {
        try {
          const db = typeof getDb === "function" ? getDb() : null;
          if (typeof (db as any)?.prepare === "function") {
            const firstRow = (db as any)
              .prepare(`SELECT classId FROM classes_sessions ORDER BY id ASC LIMIT 1`)
              .get() as { classId?: string } | undefined;
            if (firstRow?.classId) {
              classId = String(firstRow.classId).trim().toUpperCase();
            }
          }
        } catch {}
      }
    }
    const sessionId = url.searchParams.get("sessionId");

    const includeInactive = url.searchParams.get("includeInactive") === "true";
    const matchedRunning = classId
      ? (runningClasses.find(
          (c) => String(c?.classCode || "").trim().toUpperCase() === classId
        ) as any)
      : undefined;
    const rawAllSessions = classId ? classSessionRepo.findByClass(classId) : [];
    const allSessions = rawAllSessions.map((s: any) => ({
      ...s,
      lmsTopic: typeof s?.lmsTopic === "string" ? s.lmsTopic : "",
      topicSource: typeof s?.topicSource === "string" ? s.topicSource : "",
      lmsSlotId: typeof s?.lmsSlotId === "string" ? s.lmsSlotId : "",
      scheduledDate: typeof s?.scheduledDate === "string" ? s.scheduledDate : "",
      startTime: typeof s?.startTime === "string" ? s.startTime : "",
      endTime: typeof s?.endTime === "string" ? s.endTime : "",
    }));
    if (classId && allSessions.length > 0) {
      const curNum = Number(matchedRunning?.currentSessionNumber) || 0;
      const curDate = String(matchedRunning?.currentSessionDate || "").trim();
      if (curNum >= 1 && curDate) {
        const targetSess = allSessions.find((s) => Number(s.sessionNumber) === curNum);
        if (targetSess && !String(targetSess.date || "").trim()) {
          targetSess.date = curDate;
        }
      }
    }
    const allStudents = classId
      ? typeof listStudents === "function"
        ? listStudents(classId, { activeOnly: !includeInactive })
        : studentRepo.findByClass(classId, !includeInactive)
      : [];
    if (classId && sessionId && typeof migrateLegacyReconciliationAlerts === "function") {
      try {
        migrateLegacyReconciliationAlerts();
      } catch {
        // Non-fatal fallback
      }
    }
    const rawFeedbacks =
      classId && sessionId ? sessionFeedbackRepo.findBySession(classId, sessionId) : [];
    const feedbacks = rawFeedbacks.map((fb: any) => {
      const explicitAlert =
        typeof fb?.reconciliationAlert === "string" && fb.reconciliationAlert.trim()
          ? fb.reconciliationAlert
          : null;
      const legacyAlert =
        !explicitAlert && fb?.status === "DRAFT" && isLegacyL15DriftSafe(fb?.errorMessage)
          ? String(fb.errorMessage)
          : null;
      return {
        ...fb,
        reconciliationAlert: explicitAlert ?? legacyAlert ?? null,
      };
    });

    // Auto-heal orphaned "SAVING" records when no SAVE_COMMENTS task for this class/session is active
    if (
      classId &&
      sessionId &&
      feedbacks.some((f) => f.status === "SAVING") &&
      (typeof isSaveCommentsSessionRunning !== "function" ||
        !isSaveCommentsSessionRunning(classId, sessionId))
    ) {
      for (const fb of feedbacks) {
        if (fb.status !== "SAVING") continue;
        const hasApprovedPayload = Boolean(fb.contentHash && String(fb.finalText || "").trim());
        const nextStatus = hasApprovedPayload ? "FAILED" : "DRAFT";
        const nextError = hasApprovedPayload
          ? "Phiên lưu trước bị ngắt giữa chừng (trình duyệt đã đóng). Bấm 'Đồng bộ buổi học' hoặc 'Thử lại' để xác nhận."
          : null;
        try {
          if (typeof sessionFeedbackRepo?.updateStatus === "function") {
            sessionFeedbackRepo.updateStatus(
              classId,
              sessionId,
              fb.studentId,
              nextStatus,
              null,
              nextError,
              hasApprovedPayload ? fb.contentHash : undefined
            );
          }
          fb.status = nextStatus;
          fb.errorMessage = nextError ?? undefined;
        } catch {
          // Non-fatal fallback
        }
      }
    }

    const rawCategories = typeof getQuickTags === "function" ? getQuickTags() || [] : [];

    const curSessRow = sessionId ? allSessions.find((s) => s.sessionId === sessionId) : undefined;
    const curSessNum = sessionId
      ? parseVerifiedSessionNumber(sessionId, curSessRow?.sessionNumber)
      : 0;

    const previousQuickTagsByStudent: Record<
      string,
      { tags: string[]; fromSessionNumber?: number }
    > = {};
    if (classId && sessionId) {
      try {
        const db = typeof getDb === "function" ? getDb() : null;
        if (typeof (db as any)?.prepare === "function") {
          const track = detectTrackByClassCode(classId);
          const prevRows =
            curSessNum > 0
              ? ((db as any)
                  .prepare(
                    `SELECT sf.studentId, sf.sessionId, sf.quickTagsJson, sf.versionMetaJson, COALESCE(cs.sessionNumber, 0) as sessionNumber
                     FROM session_feedbacks sf
                     LEFT JOIN classes_sessions cs ON cs.classId = sf.classId AND cs.sessionId = sf.sessionId
                     WHERE sf.classId = ?
                       AND sf.sessionId != ?
                     ORDER BY
                       COALESCE(cs.sessionNumber, 0) DESC,
                       sf.updatedAt DESC,
                       sf.id DESC`
                  )
                  .all(classId, sessionId) as Array<{
                  studentId: string;
                  sessionId: string;
                  quickTagsJson: string;
                  versionMetaJson?: string;
                  sessionNumber: number;
                }>)
              : [];

          const inferSessNum = (r: { sessionId: string; sessionNumber: number }) =>
            parseVerifiedSessionNumber(r.sessionId, r.sessionNumber);

          const eligiblePrevRows = prevRows
            .filter((r) => {
              const rNum = inferSessNum(r);
              return curSessNum > 0 && rNum > 0 && rNum < curSessNum;
            })
            .sort((a, b) => {
              const aNum = inferSessNum(a);
              const bNum = inferSessNum(b);
              if (aNum !== bNum) return bNum - aNum;
              return 0;
            });

          const resolvedStudents = new Set<string>();
          for (const row of eligiblePrevRows) {
            if (!row?.studentId || resolvedStudents.has(row.studentId)) continue;
            try {
              const parsed = row.quickTagsJson ? JSON.parse(row.quickTagsJson) : [];
              if (Array.isArray(parsed) && parsed.length > 0) {
                const normalized = normalizeQuickTagsForTrack(parsed, track);
                const inheritable = safeFilterInheritableQuickTags(normalized, rawCategories);
                const inferredNum = inferSessNum(row);
                if (inheritable.length > 0 && inferredNum > 0) {
                  previousQuickTagsByStudent[row.studentId] = {
                    tags: inheritable,
                    fromSessionNumber: inferredNum,
                  };
                }
                if (normalized.length > 0) {
                  resolvedStudents.add(row.studentId);
                }
                continue;
              }
              if (row.versionMetaJson) {
                const meta = JSON.parse(row.versionMetaJson);
                if (meta?.fields?.quickTags) {
                  resolvedStudents.add(row.studentId);
                }
              }
            } catch {}
          }
        }
      } catch {}
    }

    let pendingClassroomLogsCount = 0;
    const activeStudentIds = new Set(
      allStudents
        .filter((st: any) => st?.isActive !== false && st?.isActive !== 0 && st?.studentId)
        .map((st: any) => String(st.studentId).trim())
    );
    const lockedCommentStudentIds = new Set(
      (feedbacks || [])
        .filter(
          (fb) =>
            fb?.studentId &&
            (fb.status === "VERIFIED" || fb.status === "APPROVED" || fb.status === "SAVING")
        )
        .map((fb) => String(fb.studentId).trim())
    );
    if (classId && curSessNum > 0 && activeStudentIds.size > 0) {
      try {
        const db = typeof getDb === "function" ? getDb() : null;
        if (typeof (db as any)?.prepare === "function") {
          const logRows = (db as any)
            .prepare(
              `SELECT studentId, attendanceStatus, stars, medals, praiseCountsJson, issueCountsJson, teacherQuickNote, appliedToCommentAt, appliedContentHash, updatedAt
               FROM classroom_session_logs
               WHERE classId = ? AND sessionNumber = ?`
            )
            .all(classId, curSessNum) as Array<{
            studentId?: string;
            attendanceStatus?: string;
            stars?: number;
            medals?: number;
            praiseCountsJson?: string;
            issueCountsJson?: string;
            teacherQuickNote?: string;
            appliedToCommentAt?: string | null;
            appliedContentHash?: string | null;
            updatedAt?: string | null;
          }>;
          const pendingIds = new Set<string>();
          for (const log of logRows || []) {
            const sid = String(log?.studentId || "").trim();
            if (!sid || !activeStudentIds.has(sid) || lockedCommentStudentIds.has(sid)) continue;
            if (safeIsClassroomLogPending(log)) {
              pendingIds.add(sid);
            }
          }
          pendingClassroomLogsCount = pendingIds.size;
        }
      } catch {}
    }

    const quickCategories = rawCategories.filter((c) => !isSession14Category(c));
    const quickTags = quickCategories.flatMap((c) =>
      (c.tags || [])
        .filter((t) => !String(t?.id || "").toLowerCase().startsWith("s14_"))
        .map((t) => ({
          ...t,
          category: c.category || "",
          categoryName: c.categoryName || c.category || "",
          track: c.track || "",
        }))
    );
    const syllabusList = getCoursesSyllabus();
    const classSyllabusOverrides =
      typeof getClassSyllabusOverrides === "function" ? getClassSyllabusOverrides() : {};
    const courseResolution = resolveCourseForClassCodeList(
      classId,
      syllabusList,
      classSyllabusOverrides
    );
    const matchedCourse = courseResolution.course || undefined;
    const matchedSyllabusSession =
      matchedCourse && curSessNum > 0 && Array.isArray(matchedCourse.sessions)
        ? matchedCourse.sessions.find((s) => Number(s?.sessionNumber) === curSessNum)
        : undefined;
    const syllabusPendingVerification = Boolean(
      matchedCourse && isSyllabusPendingSafe(matchedCourse, matchedSyllabusSession)
    );

    const resolvedMaterials = syllabusPendingVerification
      ? { url: "", label: "", source: "none" as const }
      : safeResolveSessionStudyMaterialsList(matchedCourse, curSessNum);
    const studyMaterialsUrl = resolvedMaterials.url;
    const studyMaterialsLabel = resolvedMaterials.label;

    const liveLmsTopic = String(curSessRow?.lmsTopic || "").trim();
    const resolvedSessionMeta = (() => {
      if (liveLmsTopic) {
        return {
          topic: liveLmsTopic,
          keyKnowledge:
            !syllabusPendingVerification && Array.isArray(matchedSyllabusSession?.keyKnowledge)
              ? matchedSyllabusSession.keyKnowledge
              : [],
          homeworkBrief:
            !syllabusPendingVerification && typeof matchedSyllabusSession?.homeworkBrief === "string"
              ? matchedSyllabusSession.homeworkBrief
              : "",
          source: "lms" as const,
          blockedUnverifiedSyllabus: syllabusPendingVerification,
        };
      }
      if (!syllabusPendingVerification && matchedSyllabusSession) {
        return {
          topic: String(matchedSyllabusSession.topic || "").trim(),
          keyKnowledge: Array.isArray(matchedSyllabusSession.keyKnowledge)
            ? matchedSyllabusSession.keyKnowledge
            : [],
          homeworkBrief:
            typeof matchedSyllabusSession.homeworkBrief === "string"
              ? matchedSyllabusSession.homeworkBrief
              : "",
          source: "syllabus" as const,
          blockedUnverifiedSyllabus: false,
        };
      }
      return {
        topic: "",
        keyKnowledge: [] as string[],
        homeworkBrief: "",
        source: "none" as const,
        blockedUnverifiedSyllabus: syllabusPendingVerification,
      };
    })();

    const sanitizedSessions = allSessions.map((s) => {
      const rowNum = Number(s.sessionNumber || 0);
      const rowSyllabusSess =
        matchedCourse && rowNum > 0 && Array.isArray(matchedCourse.sessions)
          ? matchedCourse.sessions.find((item) => Number(item?.sessionNumber) === rowNum)
          : undefined;
      const rowPending = Boolean(
        matchedCourse && isSyllabusPendingSafe(matchedCourse, rowSyllabusSess)
      );
      const rawTopic = String(s.topic || "").trim();
      const rawLmsTopic = String(s.lmsTopic || "").trim();
      const topicSourceUpper = String(s.topicSource || "").trim().toUpperCase();
      const isTopicLeakedUnverified =
        Boolean(rawTopic) &&
        ((typeof isUnverifiedSyllabusPlaceholderText === "function" &&
          isUnverifiedSyllabusPlaceholderText(rawTopic)) ||
          (typeof isTopicFromUnverifiedSyllabus === "function" &&
            isTopicFromUnverifiedSyllabus({
              topic: rawTopic,
              classCode: classId,
              sessionNumber: rowNum,
              syllabusList,
              classOverrides: classSyllabusOverrides,
            })));
      const isLmsTopicLeaked =
        Boolean(rawLmsTopic) &&
        ((typeof isUnverifiedSyllabusPlaceholderText === "function" &&
          isUnverifiedSyllabusPlaceholderText(rawLmsTopic)) ||
          (typeof isTopicFromUnverifiedSyllabus === "function" &&
            isTopicFromUnverifiedSyllabus({
              topic: rawLmsTopic,
              classCode: classId,
              sessionNumber: rowNum,
              syllabusList,
              classOverrides: classSyllabusOverrides,
            })));
      const cleanLmsTopic = isLmsTopicLeaked ? "" : rawLmsTopic;

      if (
        isTopicLeakedUnverified ||
        (rowPending && (topicSourceUpper === "SYLLABUS" || topicSourceUpper === ""))
      ) {
        return {
          ...s,
          topic: cleanLmsTopic,
          ...(isLmsTopicLeaked ? { lmsTopic: "" } : {}),
        };
      }
      return isLmsTopicLeaked ? { ...s, lmsTopic: "" } : s;
    });

    const matchedCourseResolution = {
      status: courseResolution.status,
      classCode: courseResolution.classCode,
      isLego: courseResolution.isLego,
      isRobotics: courseResolution.isRobotics,
      courseCode: matchedCourse?.courseCode || null,
      courseName: matchedCourse?.courseName || null,
      matchedBy: courseResolution.matchedBy,
      candidateCourseCodes: courseResolution.candidateCourseCodes,
      contentStatus:
        matchedSyllabusSession?.contentStatus ||
        matchedCourse?.contentStatus ||
        (matchedCourse ? "VERIFIED" : null),
      ...(courseResolution.reason ? { reason: courseResolution.reason } : {}),
    };
    const nextSessRow =
      curSessNum > 0
        ? allSessions.find((s) => Number(s.sessionNumber) === curSessNum + 1)
        : undefined;
    const resolvedTimeSlot =
      String(matchedRunning?.timeSlot || "").trim() ||
      formatStartEndTimeSlot(curSessRow?.startTime, curSessRow?.endTime) ||
      formatStartEndTimeSlot(nextSessRow?.startTime, nextSessRow?.endTime) ||
      allSessions
        .map((s) => formatStartEndTimeSlot(s?.startTime, s?.endTime))
        .find((slot) => Boolean(slot)) ||
      "";
    const zaloTemplates: unknown[] = [];
    const lmsClassIds =
      typeof resolveKnownLmsClassIdsMap === "function"
        ? resolveKnownLmsClassIdsMap()
        : {};
    const lmsBaseUrl =
      typeof normalizeLmsBaseOrigin === "function"
        ? normalizeLmsBaseOrigin(typeof config !== "undefined" ? config?.lmsUrl : undefined)
        : "https://lms.mindx.edu.vn";

    let checkpointStageInfo = safeResolveCheckpointStageList(classId, 0, { syllabusList });
    let checkpointByStudent: Record<string, any> = {};
    if (classId && sessionId) {
      checkpointStageInfo = safeResolveCheckpointStageList(classId, curSessNum, { syllabusList });
      if (checkpointStageInfo.isCheckpoint && safeComputeCheckpointList) {
        try {
          const cpResult = safeComputeCheckpointList({
            classId,
            sessionId,
            sessionNumber: curSessNum,
            forceRecalculate: false,
            persist: false,
            syllabusList,
          });
          checkpointByStudent = cpResult.byStudent;
        } catch {
          checkpointByStudent = {};
        }
      }
    }

    return NextResponse.json({
      success: true,
      data: {
        resolvedClassId: classId || undefined,
        timeSlot: resolvedTimeSlot,
        studyMaterialsUrl,
        studyMaterialsLabel,
        lmsBaseUrl,
        lmsClassIds,
        lmsClassId: classId ? lmsClassIds[classId] || undefined : undefined,
        sessions: sanitizedSessions,
        students: allStudents,
        feedbacks,
        previousQuickTagsByStudent,
        pendingClassroomLogsCount,
        quickTags,
        syllabusList,
        classSyllabusOverrides,
        syllabusPendingVerification,
        matchedCourseResolution,
        resolvedSessionMeta,
        zaloTemplates,
        runningClasses,
        checkpointStageInfo,
        checkpointByStudent,
      },
    });
  } catch (err: any) {
    return NextResponse.json(
      { success: false, error: (typeof sanitizeErrorMessage === "function" ? sanitizeErrorMessage(err) : (err instanceof Error ? err.message : String(err))) },
      { status: 500 }
    );
  }
}
