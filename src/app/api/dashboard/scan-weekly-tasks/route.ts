import { NextResponse } from "next/server";
import { validateLocalRequest } from "@/lib/security/local-guard";
import { taskQueue } from "@/lib/queue/task-queue";
import { ensureQueueNotStopped } from "@/lib/teaching/teaching-http-client";
import {
  ClassSyncer,
  DASHBOARD_FINISHED_CLASS_GRACE_DAYS,
  isConfirmedRunningStatus,
  isFinishedClassSupersededByRunningSuccessor,
  isFinishedClassWithinGraceWindow,
} from "@/lib/playwright/sync-class";
import { TeachingProjectService } from "@/lib/playwright/teaching-project-service";
import {
  isSyntheticClassCode,
  listClasses,
} from "@/lib/classes/class-directory";
import {
  getDashboardTodayTodoCards,
  getDismissedSubstituteClasses,
} from "@/lib/dashboard/today-tasks";
import {
  doesAccountIdentityMatch,
  getSubstituteClassMeta,
  resolveActiveTeacherAccountIdentity,
} from "@/lib/classes/substitute-classes";
import { lmsHttpClient } from "@/lib/lms/lms-http-client";
import { sanitizeErrorMessage } from "@/lib/security/secret-redactor";

export async function GET(req: Request) {
  const guard = validateLocalRequest(req);
  if (guard) return guard;

  try {
    const cards = getDashboardTodayTodoCards({ limit: 24 });
    const dismissedSubstitutes = getDismissedSubstituteClasses();
    return NextResponse.json({
      success: true,
      cards,
      dismissedSubstitutes,
    });
  } catch (err: any) {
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
    const outcome = await taskQueue.enqueue({
      id: `scan_weekly_tasks_${Date.now()}`,
      jobType: "SYNC_CLASS",
      description: "Quét công việc tuần này từ LMS & Teaching cho các lớp đang dạy",
      execute: async () => {
        ensureQueueNotStopped();
        const startedOwnerKey = resolveActiveTeacherAccountIdentity().ownerKey;
        const fetchRes = await ClassSyncer.fetchRunningClasses({
          persistToConfig: true,
          expectedOwnerAccountKey: startedOwnerKey,
        });
        ensureQueueNotStopped();

        if (!fetchRes.success) {
          return {
            ok: false as const,
            error:
              fetchRes.error ||
              "Không thể lấy danh sách lớp đang dạy từ MindX LMS.",
            syncedClassCodes: [] as string[],
            failedClasses: [] as Array<{ classCode: string; error: string }>,
          };
        }

        const scheduleMap = await lmsHttpClient
          .fetchMyTeacherScheduleSlotMap({ forceRefresh: true })
          .catch((err) => {
            if (/QUEUE_STOPPED|TASK_CANCELLED/i.test(String(err?.message || err || ""))) {
              throw err;
            }
            return null;
          });
        ensureQueueNotStopped();

        const candidateCodes: string[] = [];
        const seen = new Set<string>();
        const rawList = Array.isArray(fetchRes.classes)
          ? fetchRes.classes
          : listClasses({
              scope: "running",
              includeFinishedDays: DASHBOARD_FINISHED_CLASS_GRACE_DAYS,
            });
        const activeRunningCodes = new Set(
          rawList
            .filter((item) => isConfirmedRunningStatus(item?.status))
            .map((item) => String(item?.classCode || "").trim().toUpperCase())
            .filter(Boolean)
        );

        for (const item of rawList) {
          const code = String(item?.classCode || "").trim().toUpperCase();
          if (!code || seen.has(code) || isSyntheticClassCode(code)) continue;
          const subMetaBefore = getSubstituteClassMeta(code);
          const upcomingSchedSlotsForCode =
            scheduleMap?.upcomingSlotIdsByClassCode?.get(code);
          if (subMetaBefore?.isSubstitute && subMetaBefore?.dismissed) {
            continue;
          }
          if (subMetaBefore?.isTransferredOut) {
            const hasRestoredSchedule = Boolean(
              subMetaBefore.source !== "MANUAL" &&
                upcomingSchedSlotsForCode &&
                upcomingSchedSlotsForCode.size > 0
            );
            if (!hasRestoredSchedule) {
              continue;
            }
          }
          if (item.status === "Finished") {
            if (isFinishedClassSupersededByRunningSuccessor(code, activeRunningCodes)) {
              continue;
            }
            const grace = isFinishedClassWithinGraceWindow(
              code,
              item.endDate,
              DASHBOARD_FINISHED_CLASS_GRACE_DAYS
            );
            if (
              grace.isKnownDate &&
              !grace.withinWindow &&
              (grace.daysSinceSession14 ?? -1) > 0
            ) {
              continue;
            }
          }
          seen.add(code);
          candidateCodes.push(code);
        }

        const syncedClassCodes: string[] = [];
        const failedClasses: Array<{ classCode: string; error: string }> = [];

        for (const code of candidateCodes) {
          ensureQueueNotStopped();
          const activeIdentityNow = resolveActiveTeacherAccountIdentity();
          if (
            !doesAccountIdentityMatch(activeIdentityNow, startedOwnerKey, [
              startedOwnerKey,
            ])
          ) {
            break;
          }
          const syncRes = await ClassSyncer.syncClass(code, {
            forceFreshDrawer: true,
            syncLmsCompletionStatus: true,
            preferLmsVerified: true,
            expectedOwnerAccountKey: startedOwnerKey,
            ...(scheduleMap?.teacherId
              ? { currentTeacherId: scheduleMap.teacherId }
              : {}),
            ...(scheduleMap
              ? {
                  myScheduledSlotIds:
                    scheduleMap.slotIdsByClassCode.get(code) ?? new Set<string>(),
                }
              : {}),
          });
          ensureQueueNotStopped();

          if (syncRes.success) {
            syncedClassCodes.push(code);
            const metaAfter = getSubstituteClassMeta(code);
            const skipTeaching = Boolean(
              metaAfter?.isSubstitute || metaAfter?.isTransferredOut
            );
            const matchSess = String(syncRes.latestActiveSessionId || "").match(
              /(\d+)$/
            );
            const activeSessNum = matchSess ? parseInt(matchSess[1], 10) : 0;
            if (!skipTeaching && activeSessNum >= 11) {
              await TeachingProjectService.loadClassProject(code, {
                forceRefreshFromTeaching: true,
              }).catch(() => null);
            }
          } else {
            failedClasses.push({
              classCode: code,
              error:
                syncRes.error || `Không thể đồng bộ dữ liệu lớp ${code} từ LMS.`,
            });
          }
        }

        return {
          ok: true as const,
          syncedClassCodes,
          failedClasses,
        };
      },
    });

    const cards = getDashboardTodayTodoCards({ limit: 24 });
    const dismissedSubstitutes = getDismissedSubstituteClasses();

    if (!outcome.ok) {
      return NextResponse.json(
        {
          success: false,
          error: outcome.error,
          cards,
          dismissedSubstitutes,
        },
        { status: 502 }
      );
    }

    return NextResponse.json({
      success: true,
      syncedCount: outcome.syncedClassCodes.length,
      syncedClassCodes: outcome.syncedClassCodes,
      failedClasses: outcome.failedClasses,
      cards,
      dismissedSubstitutes,
      scannedAt: new Date().toISOString(),
    });
  } catch (err: any) {
    return NextResponse.json(
      {
        success: false,
        error: sanitizeErrorMessage(err),
        cards: getDashboardTodayTodoCards({ limit: 24 }),
        dismissedSubstitutes: getDismissedSubstituteClasses(),
      },
      { status: 500 }
    );
  }
}
