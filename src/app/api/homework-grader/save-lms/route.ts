import { NextResponse } from "next/server";
import { validateLocalRequest } from "@/lib/security/local-guard";
import { taskQueue } from "@/lib/queue/task-queue";
import {
  HomeworkGradeWorker,
  type ExpectedHomeworkSaveTarget,
} from "@/lib/playwright/grade-worker";
import { ScoreScraper } from "@/lib/playwright/scrape-scores";
import { isRoboticsClassCode } from "@/lib/db/sqlite";
import { sanitizeErrorMessage } from "@/lib/security/secret-redactor";

export async function POST(req: Request) {
  const guard = validateLocalRequest(req);
  if (guard) return guard;

  try {
    const body = await req.json();
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return NextResponse.json(
        {
          success: false,
          error: "Dữ liệu yêu cầu không hợp lệ (cần đối tượng JSON).",
        },
        { status: 400 }
      );
    }

    const classId = String(body.classId || "").trim().toUpperCase();
    const classCode = String(body.classCode || classId).trim().toUpperCase();
    const sessionId = String(body.sessionId || "").trim();
    const lessonId = body.lessonId ? String(body.lessonId).trim() : undefined;
    const rawKind = String(body.lessonKind || "").trim().toUpperCase();
    const lessonKind: "CHECKPOINT" | "HOMEWORK" | undefined =
      rawKind === "CHECKPOINT" || rawKind === "HOMEWORK" ? rawKind : undefined;

    const hasExplicitSubmissionId =
      Object.prototype.hasOwnProperty.call(body, "submissionId") && body.submissionId !== undefined;
    let submissionId: string | undefined;
    if (hasExplicitSubmissionId) {
      if (typeof body.submissionId !== "string" || body.submissionId.trim().length === 0) {
        return NextResponse.json(
          {
            success: false,
            error:
              "Mã bài nộp (submissionId) không hợp lệ hoặc bị rỗng. Vui lòng truyền mã bài nộp cụ thể hoặc bỏ hẳn trường submissionId để lưu hàng loạt.",
          },
          { status: 400 }
        );
      }
      submissionId = body.submissionId.trim();
    }

    const hasExplicitSubmissionIds =
      Object.prototype.hasOwnProperty.call(body, "submissionIds") &&
      body.submissionIds !== undefined;
    let submissionIds: string[] | undefined;
    if (hasExplicitSubmissionIds) {
      if (
        !Array.isArray(body.submissionIds) ||
        body.submissionIds.length === 0 ||
        body.submissionIds.some(
          (id: unknown) => typeof id !== "string" || id.trim().length === 0
        )
      ) {
        return NextResponse.json(
          {
            success: false,
            error:
              "Danh sách mã bài nộp (submissionIds) không hợp lệ hoặc đang rỗng. Đã chặn thao tác để tránh tự động mở rộng sang chấm hàng loạt.",
          },
          { status: 400 }
        );
      }
      submissionIds = Array.from(
        new Set(body.submissionIds.map((id: string) => id.trim()))
      );
    }

    const verifyOnly = Boolean(body.verifyOnly);

    if (!classId || !classCode || classId !== classCode || !sessionId) {
      return NextResponse.json(
        {
          success: false,
          error: "Thiếu hoặc xung đột mã định danh lớp (classId/classCode) và buổi học (sessionId).",
        },
        { status: 400 }
      );
    }

    if (isRoboticsClassCode(classCode)) {
      return NextResponse.json(
        {
          success: false,
          error:
            "Lớp Robotics kiểm tra trên giấy (không đẩy điểm qua Tab Chấm bài LMS). Giáo viên tự nhập điểm trực tiếp.",
        },
        { status: 400 }
      );
    }

    const requestedIdList = Array.from(
      new Set([
        ...(submissionId ? [submissionId] : []),
        ...(submissionIds || []),
      ])
    );

    const hasExplicitExpectedTargets =
      Object.prototype.hasOwnProperty.call(body, "expectedTargets") &&
      body.expectedTargets !== undefined;

    // Finding B (v3.9.62): Write-mode (!verifyOnly) STRICTLY requires BOTH explicit target ID(s)
    // AND 1-to-1 3-lock expectedTargets BEFORE taskQueue.enqueue (0 LMS mutations).
    if (!verifyOnly) {
      if (requestedIdList.length === 0) {
        return NextResponse.json(
          {
            success: false,
            error:
              "Chế độ đẩy điểm lên LMS bắt buộc chỉ định rõ submissionId hoặc danh sách submissionIds (cấm ghi hàng loạt không giới hạn).",
          },
          { status: 400 }
        );
      }
      if (!hasExplicitExpectedTargets) {
        return NextResponse.json(
          {
            success: false,
            error:
              "Chế độ đẩy điểm lên LMS bắt buộc gửi kèm danh sách khóa bản duyệt expectedTargets (expectedContentHash, expectedDraftVersion, expectedSubmissionVersionToken) khớp 1-1 với từng bài nộp.",
          },
          { status: 400 }
        );
      }
    }

    let expectedTargets: ExpectedHomeworkSaveTarget[] | undefined;
    if (hasExplicitExpectedTargets) {
      if (!Array.isArray(body.expectedTargets) || body.expectedTargets.length === 0) {
        return NextResponse.json(
          {
            success: false,
            error:
              "Danh sách khóa phiên bản duyệt (expectedTargets) không hợp lệ hoặc đang rỗng.",
          },
          { status: 400 }
        );
      }
      const seenTargetIds = new Set<string>();
      const normalizedTargets: ExpectedHomeworkSaveTarget[] = [];
      for (const rawItem of body.expectedTargets) {
        if (!rawItem || typeof rawItem !== "object" || Array.isArray(rawItem)) {
          return NextResponse.json(
            {
              success: false,
              error: "Phần tử trong expectedTargets phải là đối tượng JSON hợp lệ.",
            },
            { status: 400 }
          );
        }
        const sid = typeof rawItem.submissionId === "string" ? rawItem.submissionId.trim() : "";
        const expectedContentHash =
          typeof rawItem.expectedContentHash === "string"
            ? rawItem.expectedContentHash.trim()
            : "";
        const expectedDraftVersion = Number(rawItem.expectedDraftVersion);
        const expectedSubmissionVersionToken =
          typeof rawItem.expectedSubmissionVersionToken === "string"
            ? rawItem.expectedSubmissionVersionToken.trim()
            : "";
        if (
          !sid ||
          seenTargetIds.has(sid) ||
          !expectedContentHash ||
          !Number.isInteger(expectedDraftVersion) ||
          expectedDraftVersion < 1 ||
          !expectedSubmissionVersionToken
        ) {
          return NextResponse.json(
            {
              success: false,
              error: `Thông tin khóa bản duyệt (expectedTargets) của '${sid || "(trống)"}' thiếu hoặc không hợp lệ (cần expectedContentHash, expectedDraftVersion >= 1, expectedSubmissionVersionToken).`,
            },
            { status: 400 }
          );
        }
        seenTargetIds.add(sid);
        normalizedTargets.push({
          submissionId: sid,
          expectedContentHash,
          expectedDraftVersion,
          expectedSubmissionVersionToken,
        });
      }
      if (requestedIdList.length > 0) {
        const missingFromTargets = requestedIdList.filter((id) => !seenTargetIds.has(id));
        const extraInTargets = normalizedTargets
          .map((t) => t.submissionId)
          .filter((id) => !requestedIdList.includes(id));
        if (missingFromTargets.length > 0 || extraInTargets.length > 0) {
          return NextResponse.json(
            {
              success: false,
              error:
                "Danh sách expectedTargets phải khớp 1-1 với submissionId/submissionIds được yêu cầu.",
            },
            { status: 400 }
          );
        }
      }
      expectedTargets = normalizedTargets;
    }

    const result = await taskQueue.enqueue({
      id: `save_homework_grades_${classCode}_${sessionId}_${Date.now()}`,
      jobType: "GRADE_HOMEWORK",
      description: verifyOnly
        ? submissionId
          ? `Đối chiếu chỉ-đọc bài nộp ${submissionId} (${classCode}) trên LMS`
          : `Đối chiếu chỉ-đọc các bài chờ xác thực lớp ${classCode} (${sessionId}) trên LMS`
        : submissionId
        ? `Lưu điểm & nhận xét bài nộp ${submissionId} (${classCode}) lên LMS`
        : `Lưu hàng loạt điểm & nhận xét bài nộp lớp ${classCode} (${sessionId}) lên LMS`,
      classId,
      sessionId,
      execute: async () => {
        const gradeRes = await HomeworkGradeWorker.saveApprovedGrades({
          classId,
          classCode,
          sessionId,
          lessonId,
          lessonKind,
          ...(submissionId !== undefined ? { submissionId } : {}),
          ...(submissionIds !== undefined ? { submissionIds } : {}),
          ...(expectedTargets !== undefined ? { expectedTargets } : {}),
          verifyOnly,
        });
        if (gradeRes.verifiedCount > 0 && body.refreshScores !== false) {
          await ScoreScraper.scrapeClassScores(
            classCode,
            verifyOnly ? { apiOnly: true } : undefined
          ).catch(() => null);
        }
        return gradeRes;
      },
    });

    // Finding G (v3.9.62): Exact per-ID Set coverage — reject duplicate, unexpected, or missing requested IDs!
    const explicitRequestedCount = requestedIdList.length;
    const explicitRequestedSet = new Set(requestedIdList);
    const rawResults = Array.isArray(result.results) ? result.results : [];
    const seenResultIds = new Set<string>();
    const duplicateResultIds: string[] = [];
    const unexpectedResultIds: string[] = [];
    const accountedOkIdSet = new Set<string>();
    let hasMalformedResultEntry = false;

    for (const item of rawResults) {
      const rid = typeof item?.submissionId === "string" ? item.submissionId.trim() : "";
      if (!rid) {
        hasMalformedResultEntry = true;
        continue;
      }
      if (seenResultIds.has(rid)) {
        duplicateResultIds.push(rid);
      } else {
        seenResultIds.add(rid);
      }
      if (explicitRequestedCount > 0 && !explicitRequestedSet.has(rid)) {
        unexpectedResultIds.push(rid);
      }
      if ((item.verified === true && item.success === true) || item.pendingVerification === true) {
        accountedOkIdSet.add(rid);
      }
    }

    const missingRequestedIds =
      explicitRequestedCount > 0
        ? requestedIdList.filter((id) => !accountedOkIdSet.has(id))
        : [];
    const hasContradictoryResults =
      duplicateResultIds.length > 0 ||
      unexpectedResultIds.length > 0 ||
      (explicitRequestedCount > 0 && hasMalformedResultEntry);
    const allExplicitAccounted =
      explicitRequestedCount === 0
        ? true
        : !hasContradictoryResults && missingRequestedIds.length === 0;
    const isAborted = Boolean(result.aborted) || Number(result.abortedCount || 0) > 0;
    const isConflict = Boolean(result.conflict);
    const overallSuccess =
      result.failedCount === 0 &&
      !isAborted &&
      !isConflict &&
      !hasContradictoryResults &&
      allExplicitAccounted;

    const firstError = !overallSuccess
      ? result.results.find((r) => !r.success && r.conflict && r.error)?.error ||
        result.results.find((r) => !r.success && !r.aborted && r.error)?.error ||
        result.results.find((r) => !r.success && r.error)?.error ||
        (hasContradictoryResults
          ? `Phản hồi kết quả lưu LMS mâu thuẫn (${[
              duplicateResultIds.length > 0 ? `trùng mã: ${duplicateResultIds.join(", ")}` : "",
              unexpectedResultIds.length > 0 ? `mã ngoài yêu cầu: ${unexpectedResultIds.join(", ")}` : "",
              hasMalformedResultEntry ? "thiếu mã submissionId" : "",
            ]
              .filter(Boolean)
              .join("; ")}).`
          : isAborted
          ? `Đã dừng giữa chừng (${result.verifiedCount}/${
              explicitRequestedCount || result.totalCandidates
            } bài đã xác minh, ${result.abortedCount || 0} bài chưa đẩy).`
          : missingRequestedIds.length > 0
          ? `Thiếu xác nhận kết quả cho ${missingRequestedIds.length}/${explicitRequestedCount} bài yêu cầu (${missingRequestedIds.slice(0, 3).join(", ")}).`
          : `Chỉ xác minh được ${result.verifiedCount}/${
              explicitRequestedCount || result.totalCandidates
            } bài nộp yêu cầu.`)
      : undefined;

    return NextResponse.json(
      {
        success: overallSuccess,
        ...(isConflict ? { conflict: true } : {}),
        ...(isAborted ? { aborted: true } : {}),
        ...(firstError ? { error: firstError } : {}),
        data: result,
      },
      { status: isConflict ? 409 : 200 }
    );
  } catch (err: any) {
    return NextResponse.json(
      { success: false, error: sanitizeErrorMessage(err) },
      { status: 500 }
    );
  }
}
