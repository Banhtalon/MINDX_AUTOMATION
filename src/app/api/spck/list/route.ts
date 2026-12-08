import fs from "node:fs";
import path from "node:path";
import { NextResponse } from "next/server";
import { getQuickTags, getRunningClasses } from "@/lib/db/json-config";
import { taskQueue } from "@/lib/queue/task-queue";
import { ensureQueueNotStopped } from "@/lib/teaching/teaching-http-client";
import {
  getDb,
  getSpckStageInfo,
  isDefaultSpckProductTitle,
  isValidSpckSessionSlot,
  spckSessionRepo,
  spckUploadRepo,
  studentRepo,
  validateSpckTitleLength,
  withRequestScopedFileSha256Cache,
  type SpckSessionSlotNumber,
} from "@/lib/db/sqlite";
import {
  classifySpckRelatedLink,
  inspectSpckThumbnail,
  isCourseExemptFromSpck,
  resolveDefaultSpckClassFolder,
  resolveStudentFolderInsideClassRoot,
} from "@/lib/local-files/spck-scanner";
import { resolveValidAppShotResources } from "@/lib/local-files/spck-app-screenshotter";
import {
  getDemoSheetTitleForClass,
  getSavedCourseTemplatePath,
  resolveSession14DemoDate,
} from "@/lib/playwright/spck-demo-sheet";
import {
  CODING_SPCK_COURSE_FOLDER_MAP,
  detectCoursePrefixFromClassId,
} from "@/lib/playwright/spck-drive-uploader";
import {
  ClassSyncer,
  FINISHED_CLASS_GRACE_DAYS,
  isFinishedClassWithinGraceWindow,
  resolveClassSession14DateInfo,
} from "@/lib/playwright/sync-class";
import { validateLocalRequest } from "@/lib/security/local-guard";
import {
  isSyntheticClassCode,
  listStudents,
  queryClassDirectory,
} from "@/lib/classes/class-directory";
import { getSubstituteClassMeta } from "@/lib/classes/substitute-classes";

export function getClassDemoSheetMeta(classId: string) {
  if (!classId) return null;
  const coursePrefix = detectCoursePrefixFromClassId(classId);
  const sheetTitle = getDemoSheetTitleForClass(classId);
  const { demoDate, evalDate } = resolveSession14DemoDate(classId);
  const hasCourseDemoTemplate = Boolean(getSavedCourseTemplatePath(classId));
  const hasCourseDriveFolder = Boolean(
    coursePrefix && CODING_SPCK_COURSE_FOLDER_MAP[coursePrefix]
  );
  let latestDemoSheetUrl = "";
  try {
    const row = getDb()
      .prepare(
        `SELECT message FROM job_logs WHERE classId = ? AND jobType = 'SPCK_DEMO_SHEET' AND level = 'SUCCESS' ORDER BY id DESC LIMIT 1`
      )
      .get(classId) as { message?: string } | undefined;
    const match = row?.message?.match(
      /https:\/\/docs\.google\.com\/spreadsheets\/d\/[a-zA-Z0-9_-]+\/[^\s]*/
    );
    if (match) {
      latestDemoSheetUrl = match[0];
    }
  } catch {
    // ignore
  }
  const exempt =
    coursePrefix === "PTB" ||
    coursePrefix === "CSB" ||
    isCourseExemptFromSpck(classId);
  return {
    coursePrefix,
    sheetTitle,
    demoDate,
    evalDate,
    latestDemoSheetUrl,
    spckExempt: exempt,
    demoExempt: exempt,
    hasCourseDemoTemplate,
    hasCourseDriveFolder,
  };
}

export function buildEnrichedClassSpckRecords(
  classId: string,
  sessionNumber: SpckSessionSlotNumber = 12
) {
  if (!classId) return [];
  return withRequestScopedFileSha256Cache(() => {
    const rawRecords = spckUploadRepo.findByClass(classId);
  const existingStudentIdSet = new Set(rawRecords.map((r) => r.studentId));
  const students = listStudents(classId, { activeOnly: false });
  const studentMap = new Map(students.map((s) => [s.studentId, s]));
  const syntheticAbsentStudents =
    sessionNumber === 14
      ? []
      : students.filter((s) => {
          if (s.isActive === 0 || existingStudentIdSet.has(s.studentId)) return false;
          const attMap = spckSessionRepo.getStudentSessionAttendanceMap(
            classId,
            s.studentId
          );
          return attMap["12"] === "ABSENT" || attMap["13"] === "ABSENT";
        });
  const combinedRecords = [
    ...rawRecords.map((r) => ({ rawRec: r, isSyntheticAbsent: false })),
    ...syntheticAbsentStudents.map((s) => ({
      rawRec: {
        classId,
        studentId: s.studentId,
        localFolderPath: "",
        matchScore: 1,
        isConfirmedByTeacher: 1,
        projectTitle: "",
        thumbnailPath: "",
        screenshotsJson: "[]",
        attachmentsJson: "[]",
        youtubeUrlsJson: "[]",
        relatedLinksJson: "[]",
        quickTagsJson: "[]",
        teacherNote: "",
        teacherComment: "",
        status: "DRAFT" as const,
        contentHash: "",
        errorMessage: null,
        approvedSessionNumber: null,
      },
      isSyntheticAbsent: true,
    })),
  ];
  const defaultClassFolder = resolveDefaultSpckClassFolder(classId, {
    createIfMissing: false,
  });

  return combinedRecords.map(({ rawRec, isSyntheticAbsent }) => {
    const stu = studentMap.get(rawRec.studentId);
    const sessionHistory = spckSessionRepo.buildStudentSessionHistorySummary(
      classId,
      rawRec.studentId
    );
    const rec = isSyntheticAbsent
      ? rawRec
      : spckUploadRepo.findOne(classId, rawRec.studentId) || rawRec;
    const sessRow = isSyntheticAbsent
      ? spckSessionRepo.findOne(classId, rec.studentId, sessionNumber) || {
          classId,
          studentId: rec.studentId,
          sessionNumber,
          stageNumber: (sessionNumber === 14 ? 2 : 1) as 1 | 2,
          stageCode: (sessionNumber === 14 ? "GD2" : "GD1") as "GD1" | "GD2",
          localFolderPath: "",
          isConfirmedByTeacher: 1,
          projectTitle: "",
          thumbnailPath: "",
          screenshotsJson: "[]",
          attachmentsJson: "[]",
          youtubeUrlsJson: "[]",
          relatedLinksJson: "[]",
          quickTagsJson: "[]",
          teacherNote: "",
          teacherComment: "",
          draftStatus: "DRAFT" as const,
          draftVersion: 0,
          isDraftInitialized: 0,
          approvedContentHash: "",
          approvedSnapshotJson: "{}",
          approvedAt: null,
          lastAttemptStatus: null,
          lastAttemptHash: "",
          lastAttemptAt: null,
          lastErrorMessage: null,
          lastVerifiedHash: "",
          lastVerifiedAt: null,
          lastVerifiedSnapshotJson: "{}",
          lastVerifiedLmsWorkId: null,
          missingLegacySnapshot: 0,
        }
      : spckSessionRepo.getOrInitSessionDraft(
          classId,
          rec.studentId,
          sessionNumber,
          stu?.fullName
        );
    let effectiveLocalFolderPath = sessRow.localFolderPath || rec.localFolderPath || "";
    if (
      defaultClassFolder &&
      effectiveLocalFolderPath &&
      (/[\\/]data[\\/]spck[\\/]/i.test(effectiveLocalFolderPath) ||
        (/^f:[\\/]mindx_spck_final(?:[\\/]|$)/i.test(effectiveLocalFolderPath) &&
          !fs.existsSync(effectiveLocalFolderPath))) &&
      fs.existsSync(defaultClassFolder)
    ) {
      const candidateInDefault = resolveStudentFolderInsideClassRoot(
        defaultClassFolder,
        stu?.fullName || path.basename(effectiveLocalFolderPath),
        rec.studentId
      );
      if (candidateInDefault && fs.existsSync(candidateInDefault)) {
        effectiveLocalFolderPath = candidateInDefault;
      }
    }
    let activeThumb = sessRow.thumbnailPath || rec.thumbnailPath || "";
    const activeTitle = sessRow.projectTitle || rec.projectTitle || "";
    const activeComment = sessRow.teacherComment ?? "";
    let activeScreensJson = sessRow.screenshotsJson || rec.screenshotsJson || "[]";
    const activeAttachJson = sessRow.attachmentsJson || rec.attachmentsJson || "[]";
    const activeYtJson = sessRow.youtubeUrlsJson || rec.youtubeUrlsJson || "[]";
    const activeLinksJson = sessRow.relatedLinksJson || rec.relatedLinksJson || "[]";

    if (
      !isSyntheticAbsent &&
      sessRow.draftStatus !== "APPROVED" &&
      sessRow.draftStatus !== "VERIFIED" &&
      !sessRow.lastVerifiedAt
    ) {
      let parsedActiveScreens: string[] = [];
      try {
        const p = JSON.parse(activeScreensJson);
        if (Array.isArray(p)) parsedActiveScreens = p;
      } catch {}
      const healedRes = resolveValidAppShotResources({
        localFolderPath: effectiveLocalFolderPath,
        thumbnailPath: activeThumb,
        screenshots: parsedActiveScreens,
      });
      if (healedRes.healed) {
        activeThumb = healedRes.thumbnailPath;
        activeScreensJson = JSON.stringify(healedRes.screenshots);
        try {
          const db = getDb();
          db.prepare(
            `UPDATE spck_session_submissions
             SET thumbnailPath = ?, screenshotsJson = ?
             WHERE classId = ? AND studentId = ? AND sessionNumber = ?`
          ).run(
            activeThumb,
            activeScreensJson,
            classId,
            rec.studentId,
            sessionNumber
          );
          if (rec.status !== "APPROVED" && rec.status !== "VERIFIED") {
            db.prepare(
              `UPDATE spck_uploads
               SET thumbnailPath = ?, screenshotsJson = ?
               WHERE classId = ? AND studentId = ?`
            ).run(activeThumb, activeScreensJson, classId, rec.studentId);
          }
        } catch {}
      }
    }

    let classifiedLinks: Array<{
      name: string;
      url: string;
      category: string;
      categoryLabel: string;
    }> = [];
    try {
      const parsed = JSON.parse(activeLinksJson);
      if (Array.isArray(parsed)) {
        classifiedLinks = parsed
          .filter((l) => l && l.url)
          .map((l) => {
            const cls = classifySpckRelatedLink(l);
            return {
              name: String(l.name || l.url),
              url: String(l.url),
              category: cls.category,
              categoryLabel: cls.categoryLabel,
            };
          });
      }
    } catch {}

    const titleCheck = validateSpckTitleLength(activeTitle, sessionNumber);
    const isDefaultTitle = isDefaultSpckProductTitle(activeTitle, stu?.fullName);
    const thumbInspection = inspectSpckThumbnail(activeThumb);
    let hasPortalBackup = false;
    if (effectiveLocalFolderPath) {
      try {
        const prevBackupRoot = path.join(effectiveLocalFolderPath, "_spck_prev_backup");
        hasPortalBackup =
          fs.existsSync(path.join(prevBackupRoot, "latest")) ||
          fs.existsSync(path.join(prevBackupRoot, "protected"));
      } catch {
        hasPortalBackup = false;
      }
    }

    return {
      ...rec,
      localFolderPath: effectiveLocalFolderPath,
      hasPortalBackup,
      sessionNumber,
      projectTitle: activeTitle,
      thumbnailPath: activeThumb,
      screenshotsJson: activeScreensJson,
      attachmentsJson: activeAttachJson,
      youtubeUrlsJson: activeYtJson,
      relatedLinksJson: JSON.stringify(classifiedLinks),
      teacherComment: activeComment,
      teacherNote: sessRow.teacherNote || "",
      quickTagsJson: sessRow.quickTagsJson || "[]",
      draftVersion: sessRow.draftVersion,
      status: sessRow.draftStatus,
      errorMessage:
        sessionHistory.sessions[String(sessionNumber) as "12" | "13" | "14"]
          ?.displayState === "ABSENT_EXEMPT"
          ? null
          : sessRow.lastErrorMessage ?? rec.errorMessage ?? null,
      contentHash: sessRow.approvedContentHash || (rec.approvedSessionNumber === sessionNumber ? rec.contentHash : "") || "",
      hasNewerSharedResources: spckSessionRepo.hasNewerSharedResources(rec, sessRow),
      thumbnailInspection: thumbInspection,
      classifiedRelatedLinks: classifiedLinks,
      titleValidation: {
        ...titleCheck,
        isDefaultProductTitle: isDefaultTitle,
      },
      sessionHistory,
    };
  });
  });
}

export interface SpckClassOption {
  classId: string;
  className: string;
  currentSessionNumber: number;
  maxSessionNumber: number;
  spckSessions: number[];
  status?: string;
  session14Date?: string;
  endDate?: string;
  isSubstitute?: boolean;
  isTransferredOut?: boolean;
  substituteSource?: "AUTO" | "MANUAL";
  substituteMainTeacher?: string;
  substituteSessions?: number[];
  substituteDismissed?: boolean;
  needsSync?: boolean;
}

function queryEligibleSpckClasses(
  minSessionNumber = 12,
  allowedClassCodes?: Set<string>,
  includeSynthetic = false
): {
  eligibleClasses: SpckClassOption[];
  allClassesMap: Map<string, SpckClassOption>;
} {
  const { classes, allClassesMap } = queryClassDirectory({
    scope: "spck",
    minSessionNumber,
    allowedClassCodes,
    includeSynthetic,
  });
  return { eligibleClasses: classes, allClassesMap };
}

function mapSpckClassOption(c: SpckClassOption): SpckClassOption {
  return {
    ...c,
    isSubstitute: Boolean(c.isSubstitute),
    isTransferredOut: Boolean(c.isTransferredOut),
    substituteMainTeacher: c.substituteMainTeacher || "",
    substituteSessions: Array.isArray(c.substituteSessions)
      ? c.substituteSessions
      : [],
    needsSync: Boolean(c.needsSync),
  };
}

function buildSelectedClassMeta(
  targetClassId: string,
  matchedClass: SpckClassOption | undefined,
  studentsCount: number
) {
  if (!targetClassId) return null;
  const subMetaFallback = getSubstituteClassMeta(targetClassId);
  return {
    isSubstitute: Boolean(
      matchedClass?.isSubstitute ?? subMetaFallback?.isSubstitute ?? false
    ),
    isTransferredOut: Boolean(
      matchedClass?.isTransferredOut ?? subMetaFallback?.isTransferredOut ?? false
    ),
    substituteMainTeacher:
      matchedClass?.substituteMainTeacher ||
      subMetaFallback?.mainTeacherName ||
      "",
    substituteSessions:
      Array.isArray(matchedClass?.substituteSessions) &&
      matchedClass.substituteSessions.length > 0
        ? matchedClass.substituteSessions
        : Array.isArray(subMetaFallback?.substituteSessions)
        ? subMetaFallback.substituteSessions
        : [],
    needsSync:
      matchedClass?.needsSync !== undefined
        ? Boolean(matchedClass.needsSync)
        : studentsCount === 0,
    status: matchedClass?.status || "Running",
  };
}

export async function GET(req: Request) {
  const guard = validateLocalRequest(req);
  if (guard) return guard;

  try {
    const url = new URL(req.url);
    const rawClassId = url.searchParams.get("classId") || "";
    const rawSessionParam = url.searchParams.get("sessionNumber");
    const classId = rawClassId.trim().toUpperCase();

    if (
      rawSessionParam !== null &&
      rawSessionParam.trim() !== "" &&
      !isValidSpckSessionSlot(rawSessionParam)
    ) {
      return NextResponse.json(
        {
          success: false,
          error: `Buổi nộp SPCK không hợp lệ (${rawSessionParam}). Chỉ chấp nhận buổi 12, 13 hoặc 14.`,
        },
        { status: 400 }
      );
    }

    const includeSynthetic = Boolean(classId && isSyntheticClassCode(classId));
    const { eligibleClasses: baseEligible, allClassesMap } =
      queryEligibleSpckClasses(12, undefined, includeSynthetic);
    const eligibleClasses: SpckClassOption[] = baseEligible.map(mapSpckClassOption);

    let matchedFromAll: SpckClassOption | undefined = classId
      ? allClassesMap.get(classId)
      : undefined;
    if (classId && !eligibleClasses.some((c) => c.classId === classId)) {
      if (!matchedFromAll) {
        const allDir = queryClassDirectory({
          scope: "all",
          includeSynthetic,
        });
        matchedFromAll = allDir.allClassesMap.get(classId);
      }
      if (matchedFromAll) {
        eligibleClasses.unshift(mapSpckClassOption(matchedFromAll));
      } else {
        const subMeta = getSubstituteClassMeta(classId);
        if (subMeta?.isSubstitute) {
          const fallbackEntry: SpckClassOption = {
            classId,
            className: classId,
            currentSessionNumber:
              subMeta.substituteSessions.length > 0
                ? Math.max(...subMeta.substituteSessions)
                : 14,
            maxSessionNumber: 14,
            spckSessions: [12, 13, 14],
            status: "Running",
            isSubstitute: true,
            substituteSource: subMeta.source,
            substituteMainTeacher: subMeta.mainTeacherName || "",
            substituteSessions: subMeta.substituteSessions,
            substituteDismissed: Boolean(subMeta.dismissed),
            needsSync: listStudents(classId, { activeOnly: false }).length === 0,
          };
          eligibleClasses.unshift(fallbackEntry);
          matchedFromAll = fallbackEntry;
        }
      }
    }

    const targetClassId = classId || eligibleClasses[0]?.classId || "";
    const matchedClass =
      eligibleClasses.find((c) => c.classId === targetClassId) || matchedFromAll;

    const latestSubSpckSession = matchedClass?.isSubstitute
      ? [...(matchedClass.substituteSessions || [])]
          .filter((s) => isValidSpckSessionSlot(s))
          .sort((a, b) => b - a)[0]
      : undefined;

    const activeSessionNumber: SpckSessionSlotNumber =
      rawSessionParam && isValidSpckSessionSlot(rawSessionParam)
        ? (Number(rawSessionParam) as SpckSessionSlotNumber)
        : latestSubSpckSession && isValidSpckSessionSlot(latestSubSpckSession)
        ? (latestSubSpckSession as SpckSessionSlotNumber)
        : matchedClass && isValidSpckSessionSlot(matchedClass.currentSessionNumber)
        ? (matchedClass.currentSessionNumber as SpckSessionSlotNumber)
        : 13;

    const stageInfo = getSpckStageInfo(activeSessionNumber);
    const students = targetClassId
      ? listStudents(targetClassId, { activeOnly: false })
      : [];
    const spckRecords = targetClassId
      ? buildEnrichedClassSpckRecords(targetClassId, activeSessionNumber)
      : [];
    const defaultFolderPath = targetClassId
      ? resolveDefaultSpckClassFolder(targetClassId, { createIfMissing: true })
      : "";
    const quickTags = getQuickTags();
    const selectedClassMeta = buildSelectedClassMeta(
      targetClassId,
      matchedClass,
      students.length
    );

    return NextResponse.json({
      success: true,
      classes: eligibleClasses,
      selectedClassId: targetClassId,
      selectedClassMeta,
      selectedSessionNumber: activeSessionNumber,
      defaultFolderPath,
      savedFolderPath: defaultFolderPath,
      stageInfo,
      spckSessions: [12, 13, 14],
      students,
      records: spckRecords,
      quickTags,
      demoSheetMeta: getClassDemoSheetMeta(targetClassId),
    });
  } catch (err) {
    return NextResponse.json(
      {
        success: false,
        error: err instanceof Error ? err.message : String(err),
      },
      { status: 500 }
    );
  }
}

export async function POST(req: Request) {
  const guard = validateLocalRequest(req);
  if (guard) return guard;

  try {
    const body = await req.json().catch(() => ({}));
    const forceResyncAll = Boolean(body?.forceResyncAll);

    if (
      body?.sessionNumber !== undefined &&
      body?.sessionNumber !== null &&
      body?.sessionNumber !== "" &&
      !isValidSpckSessionSlot(body.sessionNumber)
    ) {
      return NextResponse.json(
        {
          success: false,
          error: `Buổi nộp SPCK không hợp lệ (${String(body.sessionNumber)}). Chỉ chấp nhận buổi 12, 13 hoặc 14.`,
        },
        { status: 400 }
      );
    }

    const syncOutcome = await taskQueue.enqueue({
      id: `spck_list_sync_${Date.now()}`,
      jobType: "SYNC_CLASS",
      description:
        "Quét và đồng bộ danh sách lớp đủ điều kiện nộp SPCK trên LMS",
      execute: async () => {
        ensureQueueNotStopped();
        const runningRes = await ClassSyncer.fetchRunningClasses({
          persistToConfig: false,
          includeFinishedDays: FINISHED_CLASS_GRACE_DAYS,
        });
        ensureQueueNotStopped();
        if (!runningRes.success) {
          return {
            ok: false as const,
            error:
              runningRes.error ||
              "Không thể lấy danh sách lớp đủ điều kiện nộp SPCK từ MindX LMS.",
            runningList: [] as Array<{
              classCode: string;
              courseName?: string;
              center?: string;
              status?: "Running" | "Finished";
              startDate?: string;
              endDate?: string;
              updatedAt?: string;
            }>,
            syncedClassCodes: [] as string[],
            allowedRunningSet: new Set<string>(),
          };
        }
        const list = Array.isArray(runningRes.classes)
          ? runningRes.classes.map((c) => ({ ...c }))
          : [];

        const { allClassesMap: beforeMap } = queryEligibleSpckClasses(12);
        const syncedCodes: string[] = [];
        const allowedSet = new Set<string>();

        for (const item of list) {
          ensureQueueNotStopped();
          const code = (item.classCode || "").trim().toUpperCase();
          if (!code) continue;
          const existingMeta = beforeMap.get(code);
          const isFinished = item.status === "Finished";

          if (isFinished) {
            const s14InfoBefore = resolveClassSession14DateInfo(
              code,
              item.endDate
            );
            const hasStudents = studentRepo.findByClass(code, false).length > 0;
            const needsFinishedSync =
              !existingMeta ||
              Boolean(existingMeta.needsSync) ||
              !s14InfoBefore.isExactSession14 ||
              !hasStudents;
            if (needsFinishedSync) {
              ensureQueueNotStopped();
              const syncRes = await ClassSyncer.syncClass(code);
              ensureQueueNotStopped();
              if (syncRes.success) {
                syncedCodes.push(code);
              }
            }
            const postGrace = isFinishedClassWithinGraceWindow(
              code,
              item.endDate,
              FINISHED_CLASS_GRACE_DAYS
            );
            if (postGrace.withinWindow) {
              allowedSet.add(code);
              item.endDate = postGrace.session14Date || item.endDate;
            }
            continue;
          }

          allowedSet.add(code);
          const needsSync =
            !existingMeta ||
            Boolean(existingMeta.needsSync) ||
            Boolean(existingMeta.isSubstitute) ||
            existingMeta.currentSessionNumber === 0 ||
            existingMeta.currentSessionNumber >= 10 ||
            (forceResyncAll &&
              String(body?.classId || "").trim().toUpperCase() === code);
          if (needsSync) {
            ensureQueueNotStopped();
            const syncRes = await ClassSyncer.syncClass(code);
            ensureQueueNotStopped();
            if (syncRes.success) {
              syncedCodes.push(code);
            }
          }
        }

        ensureQueueNotStopped();
        return {
          ok: true as const,
          error: undefined,
          runningList: list,
          syncedClassCodes: syncedCodes,
          allowedRunningSet: allowedSet,
        };
      },
    });

    ensureQueueNotStopped();
    if (!syncOutcome.ok) {
      return NextResponse.json(
        {
          success: false,
          error: syncOutcome.error,
        },
        { status: 500 }
      );
    }
    const { runningList, syncedClassCodes, allowedRunningSet } = syncOutcome;

    const requestedClassId = String(body?.classId || "").trim().toUpperCase();
    const allowSynthetic =
      Boolean(requestedClassId && isSyntheticClassCode(requestedClassId)) ||
      Array.from(allowedRunningSet).some((code) => isSyntheticClassCode(code));
    const { eligibleClasses: basePostEligible, allClassesMap: postAllMap } =
      queryEligibleSpckClasses(12, allowedRunningSet, allowSynthetic);
    const eligibleClasses: SpckClassOption[] =
      basePostEligible.map(mapSpckClassOption);

    if (
      requestedClassId &&
      !eligibleClasses.some((c) => c.classId === requestedClassId)
    ) {
      let fallbackRequested = postAllMap.get(requestedClassId);
      if (!fallbackRequested) {
        const fullDir = queryClassDirectory({
          scope: "all",
          includeSynthetic: allowSynthetic,
        });
        fallbackRequested = fullDir.allClassesMap.get(requestedClassId);
      }
      if (fallbackRequested) {
        const graceOk =
          fallbackRequested.status !== "Finished" ||
          isFinishedClassWithinGraceWindow(
            requestedClassId,
            fallbackRequested.session14Date || fallbackRequested.endDate,
            FINISHED_CLASS_GRACE_DAYS
          ).withinWindow;
        if (
          fallbackRequested.isSubstitute ||
          allowedRunningSet.has(requestedClassId) ||
          graceOk
        ) {
          eligibleClasses.unshift(mapSpckClassOption(fallbackRequested));
        }
      }
    }

    const targetClassId =
      requestedClassId &&
      eligibleClasses.some((c) => c.classId === requestedClassId)
        ? requestedClassId
        : eligibleClasses[0]?.classId || "";

    const matchedClass = eligibleClasses.find((c) => c.classId === targetClassId);
    const latestSubSpckSession = matchedClass?.isSubstitute
      ? [...(matchedClass.substituteSessions || [])]
          .filter((s) => isValidSpckSessionSlot(s))
          .sort((a, b) => b - a)[0]
      : undefined;

    const activeSessionNumber: SpckSessionSlotNumber =
      body?.sessionNumber && isValidSpckSessionSlot(body.sessionNumber)
        ? (Number(body.sessionNumber) as SpckSessionSlotNumber)
        : latestSubSpckSession && isValidSpckSessionSlot(latestSubSpckSession)
        ? (latestSubSpckSession as SpckSessionSlotNumber)
        : matchedClass && isValidSpckSessionSlot(matchedClass.currentSessionNumber)
        ? (matchedClass.currentSessionNumber as SpckSessionSlotNumber)
        : 13;

    const stageInfo = getSpckStageInfo(activeSessionNumber);
    const students = targetClassId
      ? listStudents(targetClassId, { activeOnly: false })
      : [];
    const spckRecords = targetClassId
      ? buildEnrichedClassSpckRecords(targetClassId, activeSessionNumber)
      : [];
    const defaultFolderPath = targetClassId
      ? resolveDefaultSpckClassFolder(targetClassId, { createIfMissing: true })
      : "";
    const selectedClassMeta = buildSelectedClassMeta(
      targetClassId,
      matchedClass,
      students.length
    );

    return NextResponse.json({
      success: true,
      totalRunningClasses: runningList.length,
      syncedClassCodes,
      classes: eligibleClasses,
      selectedClassId: targetClassId,
      selectedClassMeta,
      selectedSessionNumber: activeSessionNumber,
      defaultFolderPath,
      savedFolderPath: defaultFolderPath,
      stageInfo,
      spckSessions: [12, 13, 14],
      students,
      records: spckRecords,
      quickTags: getQuickTags(),
      demoSheetMeta: getClassDemoSheetMeta(targetClassId),
    });
  } catch (err) {
    return NextResponse.json(
      {
        success: false,
        error: err instanceof Error ? err.message : String(err),
      },
      { status: 500 }
    );
  }
}
