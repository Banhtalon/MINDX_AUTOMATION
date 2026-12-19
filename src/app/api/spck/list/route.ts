import { NextResponse } from "next/server";
import { getQuickTags } from "@/lib/db/json-config";
import { taskQueue } from "@/lib/queue/task-queue";
import { ensureQueueNotStopped } from "@/lib/teaching/teaching-http-client";
import {
  getSpckStageInfo,
  isValidSpckSessionSlot,
  studentRepo,
  type SpckSessionSlotNumber,
} from "@/lib/db/sqlite";
import { resolveDefaultSpckClassFolder } from "@/lib/local-files/spck-scanner";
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
import {
  buildEnrichedClassSpckRecords,
  getClassDemoSheetMeta,
  type SpckClassOption,
} from "@/lib/spck/spck-list-helpers";
import { sanitizeErrorMessage } from "@/lib/security/secret-redactor";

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
      ? resolveDefaultSpckClassFolder(targetClassId, { createIfMissing: false })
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
        error: sanitizeErrorMessage(err),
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
        error: sanitizeErrorMessage(err),
      },
      { status: 500 }
    );
  }
}
