import { NextResponse } from "next/server";
import { validateLocalRequest } from "@/lib/security/local-guard";
import { getDb } from "@/lib/db/sqlite";
import { taskQueue } from "@/lib/queue/task-queue";
import { ensureQueueNotStopped } from "@/lib/teaching/teaching-http-client";
import { ClassSyncer } from "@/lib/playwright/sync-class";
import {
  getSubstituteClassesMap,
  getSubstituteClassMeta,
  isClassOwnershipUnverifiedForActiveAccount,
  setManualClassRole,
  setManualSubstituteClass,
  setSubstituteArchived,
  setSubstituteDismissed,
  type TeacherClassRole,
} from "@/lib/classes/substitute-classes";
import {
  getDashboardTodayTodoCards,
  getDismissedSubstituteClasses,
} from "@/lib/dashboard/today-tasks";
import { sanitizeErrorMessage } from "@/lib/security/secret-redactor";

const SAFE_CLASS_CODE_REGEX = /^[A-Z0-9][A-Z0-9_-]{1,63}$/i;
const QUEUE_STOPPED_ERROR_REGEX = /QUEUE_STOPPED|TASK_CANCELLED/i;

export async function GET(req: Request) {
  const guard = validateLocalRequest(req);
  if (guard) return guard;

  try {
    return NextResponse.json({
      success: true,
      substitutes: getSubstituteClassesMap(),
      dismissed: getDismissedSubstituteClasses(),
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

  let body: Record<string, any>;
  try {
    const parsed = await req.json();
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return NextResponse.json(
        {
          success: false,
          error: "Dữ liệu gửi lên phải là một đối tượng JSON hợp lệ.",
        },
        { status: 400 }
      );
    }
    body = parsed as Record<string, any>;
  } catch {
    return NextResponse.json(
      {
        success: false,
        error: "Cú pháp JSON trong yêu cầu không hợp lệ.",
      },
      { status: 400 }
    );
  }

  const rawClassCode = typeof body.classCode === "string" ? body.classCode.trim() : "";
  if (!rawClassCode || !SAFE_CLASS_CODE_REGEX.test(rawClassCode)) {
    return NextResponse.json(
      {
        success: false,
        error: "Mã lớp (classCode) không hợp lệ.",
      },
      { status: 400 }
    );
  }
  const classCode = rawClassCode.toUpperCase();
  const action = typeof body.action === "string" ? body.action.trim() : "";

  try {
    if (action === "set_role") {
      const rawRole = typeof body.role === "string" ? body.role.trim().toUpperCase() : "";
      if (
        rawRole !== "MAIN" &&
        rawRole !== "SUBSTITUTE" &&
        rawRole !== "TRANSFERRED_OUT"
      ) {
        return NextResponse.json(
          {
            success: false,
            error:
              "Thiếu hoặc sai vai trò (role phải là 'MAIN', 'SUBSTITUTE' hoặc 'TRANSFERRED_OUT').",
          },
          { status: 400 }
        );
      }

      let substituteSessions: number[] | undefined;
      if (body.substituteSessions !== undefined) {
        if (!Array.isArray(body.substituteSessions)) {
          return NextResponse.json(
            {
              success: false,
              error: "substituteSessions phải là mảng số nguyên buổi học.",
            },
            { status: 400 }
          );
        }
        const parsedSessions: number[] = [];
        for (const item of body.substituteSessions) {
          const n = Number(item);
          if (!Number.isInteger(n) || n < 1 || n > 30) {
            return NextResponse.json(
              {
                success: false,
                error: "Số buổi dạy thay trong substituteSessions phải là số nguyên từ 1 đến 30.",
              },
              { status: 400 }
            );
          }
          parsedSessions.push(n);
        }
        substituteSessions = parsedSessions;
      }

      if (
        body.mainTeacherName !== undefined &&
        body.mainTeacherName !== null &&
        typeof body.mainTeacherName !== "string"
      ) {
        return NextResponse.json(
          {
            success: false,
            error: "mainTeacherName phải là chuỗi văn bản.",
          },
          { status: 400 }
        );
      }

      const entry = setManualClassRole({
        classCode,
        role: rawRole as TeacherClassRole,
        ...(substituteSessions !== undefined ? { substituteSessions } : {}),
        ...(typeof body.mainTeacherName === "string"
          ? { mainTeacherName: body.mainTeacherName }
          : {}),
        ...(typeof body.dismissed === "boolean"
          ? { dismissed: body.dismissed }
          : {}),
      });

      return NextResponse.json({
        success: true,
        entry,
        cards: getDashboardTodayTodoCards({ limit: 24 }),
        dismissed: getDismissedSubstituteClasses(),
      });
    }

    if (action === "set_substitute") {
      if (typeof body.isSubstitute !== "boolean") {
        return NextResponse.json(
          {
            success: false,
            error: "Thiếu hoặc sai kiểu trường isSubstitute (boolean).",
          },
          { status: 400 }
        );
      }

      let substituteSessions: number[] | undefined;
      if (body.substituteSessions !== undefined) {
        if (!Array.isArray(body.substituteSessions)) {
          return NextResponse.json(
            {
              success: false,
              error: "substituteSessions phải là mảng số nguyên buổi học.",
            },
            { status: 400 }
          );
        }
        const parsedSessions: number[] = [];
        for (const item of body.substituteSessions) {
          const n = Number(item);
          if (!Number.isInteger(n) || n < 1 || n > 30) {
            return NextResponse.json(
              {
                success: false,
                error: "Số buổi dạy thay trong substituteSessions phải là số nguyên từ 1 đến 30.",
              },
              { status: 400 }
            );
          }
          parsedSessions.push(n);
        }
        substituteSessions = parsedSessions;
      }

      if (
        body.mainTeacherName !== undefined &&
        body.mainTeacherName !== null &&
        typeof body.mainTeacherName !== "string"
      ) {
        return NextResponse.json(
          {
            success: false,
            error: "mainTeacherName phải là chuỗi văn bản.",
          },
          { status: 400 }
        );
      }

      const entry = setManualSubstituteClass({
        classCode,
        isSubstitute: body.isSubstitute,
        ...(substituteSessions !== undefined ? { substituteSessions } : {}),
        ...(typeof body.mainTeacherName === "string"
          ? { mainTeacherName: body.mainTeacherName }
          : {}),
        ...(typeof body.dismissed === "boolean"
          ? { dismissed: body.dismissed }
          : {}),
      });

      return NextResponse.json({
        success: true,
        entry,
        cards: getDashboardTodayTodoCards({ limit: 24 }),
        dismissed: getDismissedSubstituteClasses(),
      });
    }

    if (action === "dismiss") {
      if (typeof body.dismissed !== "boolean") {
        return NextResponse.json(
          {
            success: false,
            error: "Thiếu hoặc sai kiểu trường dismissed (boolean).",
          },
          { status: 400 }
        );
      }

      const entry = setSubstituteDismissed(classCode, body.dismissed);
      return NextResponse.json({
        success: true,
        entry,
        cards: getDashboardTodayTodoCards({ limit: 24 }),
        dismissed: getDismissedSubstituteClasses(),
      });
    }

    if (action === "archive") {
      if (typeof body.archived !== "boolean") {
        return NextResponse.json(
          {
            success: false,
            error: "Thiếu hoặc sai kiểu trường archived (boolean).",
          },
          { status: 400 }
        );
      }

      const existing = getSubstituteClassMeta(classCode);
      if (!existing || (!existing.isSubstitute && !existing.isTransferredOut)) {
        return NextResponse.json(
          {
            success: false,
            error: `Lớp ${classCode} không ở trạng thái dạy thay hoặc đã chuyển GV nên không thể ẩn hẳn.`,
          },
          { status: 400 }
        );
      }

      const entry = setSubstituteArchived(classCode, body.archived);
      return NextResponse.json({
        success: true,
        entry,
        cards: getDashboardTodayTodoCards({ limit: 24 }),
        dismissed: getDismissedSubstituteClasses(),
      });
    }

    if (action === "ensure_synced") {
      const force = body.force === true;
      const db = getDb();

      if (!force) {
        const sessRow = db
          .prepare(`SELECT COUNT(*) AS cnt FROM classes_sessions WHERE classId = ?`)
          .get(classCode) as { cnt?: number } | undefined;
        const stuRow = db
          .prepare(`SELECT COUNT(*) AS cnt FROM students WHERE classId = ?`)
          .get(classCode) as { cnt?: number } | undefined;
        const existingSessionsCount = Number(sessRow?.cnt || 0);
        const existingStudentsCount = Number(stuRow?.cnt || 0);
        const ownershipCheck = isClassOwnershipUnverifiedForActiveAccount(classCode);

        if (
          existingSessionsCount > 0 &&
          existingStudentsCount > 0 &&
          !ownershipCheck.unverified
        ) {
          return NextResponse.json({
            success: true,
            alreadySynced: true,
            classCode,
            sessionsCount: existingSessionsCount,
            studentsCount: existingStudentsCount,
            substituteMeta: getSubstituteClassMeta(classCode),
          });
        }
      }

      const res = await taskQueue.enqueue({
        id: `ensure_sync_${classCode}_${Date.now()}`,
        jobType: "SYNC_CLASS",
        description: `Đồng bộ dữ liệu lớp ${classCode} từ MindX LMS`,
        classId: classCode,
        execute: async () => {
          ensureQueueNotStopped();
          const syncRes = await ClassSyncer.syncClass(classCode, {
            forceFreshDrawer: true,
            syncLmsCompletionStatus: true,
            preferLmsVerified: true,
          });
          ensureQueueNotStopped();
          return syncRes;
        },
      });

      const afterSessRow = db
        .prepare(`SELECT COUNT(*) AS cnt FROM classes_sessions WHERE classId = ?`)
        .get(classCode) as { cnt?: number } | undefined;
      const afterStuRow = db
        .prepare(`SELECT COUNT(*) AS cnt FROM students WHERE classId = ?`)
        .get(classCode) as { cnt?: number } | undefined;
      const sessionsCount =
        typeof res?.sessionsCount === "number"
          ? res.sessionsCount
          : Number(afterSessRow?.cnt || 0);
      const studentsCount =
        typeof res?.studentsCount === "number"
          ? res.studentsCount
          : Number(afterStuRow?.cnt || 0);
      const isOk = Boolean(res?.success);

      return NextResponse.json(
        {
          success: isOk,
          synced: isOk,
          classCode,
          sessionsCount,
          studentsCount,
          substituteMeta: getSubstituteClassMeta(classCode),
          error: res?.error,
        },
        { status: isOk ? 200 : 502 }
      );
    }

    return NextResponse.json(
      {
        success: false,
        error:
          "Hành động không hợp lệ. Chỉ hỗ trợ: 'set_role', 'set_substitute', 'dismiss', 'archive', 'ensure_synced'.",
      },
      { status: 400 }
    );
  } catch (err: any) {
    const errMsg = sanitizeErrorMessage(err);
    if (QUEUE_STOPPED_ERROR_REGEX.test(errMsg)) {
      return NextResponse.json(
        {
          success: false,
          synced: false,
          cancelled: true,
          classCode,
          error: errMsg,
        },
        { status: 409 }
      );
    }
    return NextResponse.json(
      {
        success: false,
        error: errMsg,
      },
      { status: 500 }
    );
  }
}
