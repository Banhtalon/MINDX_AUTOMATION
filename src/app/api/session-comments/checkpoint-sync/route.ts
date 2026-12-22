import { NextResponse } from "next/server";
import { validateLocalRequest } from "@/lib/security/local-guard";
import { taskQueue } from "@/lib/queue/task-queue";
import { ClassSyncer } from "@/lib/playwright/sync-class";
import { ScoreScraper } from "@/lib/playwright/scrape-scores";
import { classSessionRepo } from "@/lib/db/sqlite";
import { getCoursesSyllabus } from "@/lib/db/json-config";
import { resolveCheckpointStageForSession } from "@/lib/checkpoint/checkpoint-competency";
import { computeCheckpointDataForSession } from "@/lib/checkpoint/checkpoint-history-loader";
import { sanitizeErrorMessage } from "@/lib/security/secret-redactor";

function parseCheckpointSyncSessionNumber(classCode: string, sessionId: string): number {
  try {
    const sessions =
      typeof classSessionRepo?.findByClass === "function"
        ? classSessionRepo.findByClass(classCode)
        : [];
    const matched = sessions.find((s) => s.sessionId === sessionId);
    if (matched && typeof matched.sessionNumber === "number" && matched.sessionNumber > 0) {
      return matched.sessionNumber;
    }
  } catch {}
  const m = String(sessionId || "")
    .trim()
    .match(/(?:^|[_-])SESS(?:ION)?[_-]?0*(\d+)$/i);
  if (!m) return 0;
  const parsed = Number(m[1]);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : 0;
}

export async function POST(req: Request) {
  const guard = validateLocalRequest(req);
  if (guard) return guard;

  try {
    const body = await req.json().catch(() => null);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return NextResponse.json(
        { success: false, error: "Payload JSON không hợp lệ." },
        { status: 400 }
      );
    }

    const rawClassCode = body.classCode;
    const rawSessionId = body.sessionId;
    if (body.syncFromLms !== undefined && typeof body.syncFromLms !== "boolean") {
      return NextResponse.json(
        { success: false, error: "Trường 'syncFromLms' phải là boolean (true/false)." },
        { status: 400 }
      );
    }
    if (body.forceRecalculate !== undefined && typeof body.forceRecalculate !== "boolean") {
      return NextResponse.json(
        { success: false, error: "Trường 'forceRecalculate' phải là boolean (true/false)." },
        { status: 400 }
      );
    }
    if (body.readOnly !== undefined && typeof body.readOnly !== "boolean") {
      return NextResponse.json(
        { success: false, error: "Trường 'readOnly' phải là boolean (true/false)." },
        { status: 400 }
      );
    }

    let targetStudentIds: string[] | undefined = undefined;
    if (body.targetStudentIds !== undefined) {
      if (
        !Array.isArray(body.targetStudentIds) ||
        body.targetStudentIds.length === 0 ||
        body.targetStudentIds.some((id: unknown) => typeof id !== "string" || !id.trim())
      ) {
        return NextResponse.json(
          {
            success: false,
            error:
              "Trường 'targetStudentIds' phải là mảng không rỗng chứa các mã học viên hợp lệ.",
          },
          { status: 400 }
        );
      }
      targetStudentIds = Array.from(
        new Set(body.targetStudentIds.map((id: string) => id.trim()))
      );
    }

    const syncFromLms = body.syncFromLms === true;
    const readOnly = body.readOnly === true;
    const forceRecalculate = readOnly ? false : body.forceRecalculate !== false;

    if (typeof rawClassCode !== "string" || !rawClassCode.trim()) {
      return NextResponse.json(
        { success: false, error: "Thiếu mã lớp (classCode) hợp lệ." },
        { status: 400 }
      );
    }
    if (typeof rawSessionId !== "string" || !rawSessionId.trim()) {
      return NextResponse.json(
        { success: false, error: "Thiếu mã buổi học (sessionId) hợp lệ." },
        { status: 400 }
      );
    }

    const classCode = rawClassCode.trim().toUpperCase();
    const sessionId = rawSessionId.trim();

    const escapedClassId = classCode.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const sessionPrefixRegex = new RegExp(`^${escapedClassId}(?:_SESS_|[^a-zA-Z0-9_-])`, "i");
    if (!sessionPrefixRegex.test(sessionId)) {
      return NextResponse.json(
        {
          success: false,
          error: `Mã buổi học '${sessionId}' không thuộc đúng lớp '${classCode}'.`,
        },
        { status: 400 }
      );
    }

    const sessionNumber = parseCheckpointSyncSessionNumber(classCode, sessionId);
    const syllabusList =
      typeof getCoursesSyllabus === "function" ? getCoursesSyllabus() || [] : [];
    const stageInfo = resolveCheckpointStageForSession(classCode, sessionNumber, {
      syllabusList,
    });
    if (!stageInfo.isCheckpoint || !stageInfo.cpStage) {
      return NextResponse.json(
        {
          success: false,
          error:
            "Buổi học này không phải buổi Checkpoint (Robotics: Buổi 4/8; Lập trình: Buổi 5/9).",
        },
        { status: 400 }
      );
    }

    let lmsSyncResult: any = null;
    let scoreScrapeWarning: string | null = null;
    let readOnlyScoreMatrix: any = null;
    if (syncFromLms) {
      if (readOnly) {
        // Strictly read-only pre-check: NEVER call ClassSyncer.syncClass and pass `skipPersistence: true`
        // to ScoreScraper so report_cards, score_matrix_cache, session_feedbacks, and SCRAPE_SCORES job logs have 0 writes!
        if (!stageInfo.isRobotics) {
          lmsSyncResult = await taskQueue.enqueue({
            id: `cp_sync_ro_${classCode}_${Date.now()}`,
            jobType: "SYNC_CLASS",
            description: `Kiểm tra điểm KT chỉ-đọc ${classCode}`,
            classId: classCode,
            execute: async () => {
              try {
                const scrapeRes = await ScoreScraper.scrapeClassScores(classCode, {
                  skipPersistence: true,
                });
                if (scrapeRes && scrapeRes.success === false) {
                  scoreScrapeWarning =
                    scrapeRes.error || "Không thu thập được dữ liệu mục Chấm bài (#tab-3).";
                } else if (
                  scrapeRes &&
                  Array.isArray((scrapeRes as any).columns) &&
                  Array.isArray((scrapeRes as any).rows) &&
                  (scrapeRes as any).columns.length > 0 &&
                  (scrapeRes as any).rows.length > 0
                ) {
                  readOnlyScoreMatrix = scrapeRes;
                }
                return { readOnly: true, scraped: true };
              } catch (scrapeErr: any) {
                scoreScrapeWarning = sanitizeErrorMessage(scrapeErr);
                return { readOnly: true, scraped: false };
              }
            },
          });
        }
      } else {
        lmsSyncResult = await taskQueue.enqueue({
          id: `cp_sync_${classCode}_${Date.now()}`,
          jobType: "SYNC_CLASS",
          description: `Đọc điểm KT & đồng bộ Checkpoint ${classCode}`,
          classId: classCode,
          execute: async () => {
            const syncRes = await ClassSyncer.syncClass(classCode, {
              forceFreshDrawer: true,
              syncLmsCompletionStatus: true,
              preferLmsVerified: false,
            });
            if (!stageInfo.isRobotics) {
              try {
                const scrapeRes = await ScoreScraper.scrapeClassScores(classCode);
                if (scrapeRes && scrapeRes.success === false) {
                  scoreScrapeWarning =
                    scrapeRes.error || "Không thu thập được dữ liệu mục Chấm bài (#tab-3).";
                }
              } catch (scrapeErr: any) {
                scoreScrapeWarning = sanitizeErrorMessage(scrapeErr);
              }
            }
            return syncRes;
          },
        });
      }
    }

    const computed = computeCheckpointDataForSession({
      classId: classCode,
      sessionId,
      sessionNumber,
      forceRecalculate,
      persist: !readOnly,
      targetStudentIds,
      scoreMatrixOverride: readOnly ? readOnlyScoreMatrix : null,
      syllabusList,
    });

    if (!computed.isCheckpoint) {
      return NextResponse.json(
        {
          success: false,
          error: "Buổi học này không phải buổi Checkpoint (Robotics: Buổi 4/8; Lập trình: Buổi 5/9).",
        },
        { status: 400 }
      );
    }

    return NextResponse.json({
      success: true,
      readOnly,
      cpStage: computed.cpStage,
      updatedCount: computed.updatedCount,
      byStudent: computed.byStudent,
      ungradedPracticeStudents: computed.ungradedPracticeStudents || [],
      lockedScoreDriftStudents: computed.lockedScoreDriftStudents || [],
      affectedLockedStudents: computed.affectedLockedStudents || [],
      lmsSynced: syncFromLms,
      lmsSyncResult,
      ...(scoreScrapeWarning ? { scoreScrapeWarning } : {}),
    });
  } catch (err: any) {
    return NextResponse.json(
      { success: false, error: sanitizeErrorMessage(err) },
      { status: 500 }
    );
  }
}
