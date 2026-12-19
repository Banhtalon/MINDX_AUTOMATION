import { NextResponse } from "next/server";
import {
  buildEnrichedSession14EvalList,
  session14ClassSummaryRepo,
} from "@/lib/db/sqlite";
import {
  buildClassSession14SummaryDraft,
  getEffectiveClassSession14Summary,
} from "@/lib/local-files/spck-demo-score-reader";
import { Session14EvalUploader } from "@/lib/playwright/session14-eval-uploader";
import { validateLocalRequest } from "@/lib/security/local-guard";
import { sanitizeErrorMessage } from "@/lib/security/secret-redactor";

export async function POST(req: Request) {
  const guard = validateLocalRequest(req);
  if (guard) return guard;

  try {
    const body = await req.json();
    const classId = String(body?.classId || "").trim().toUpperCase();
    const hasExplicitStudentIds = body?.studentIds !== undefined;
    const hasExplicitStudentId = body?.studentId !== undefined;
    let studentIds: string[] | undefined;

    if (hasExplicitStudentIds) {
      if (!Array.isArray(body.studentIds)) {
        return NextResponse.json(
          {
            success: false,
            error: "Tham số danh sách học viên (studentIds) không hợp lệ (phải là mảng).",
          },
          { status: 400 }
        );
      }
      const cleanedIds: string[] = Array.from(
        new Set<string>(
          body.studentIds.map((s: unknown) => String(s ?? "").trim()).filter(Boolean)
        )
      );
      if (cleanedIds.length === 0) {
        return NextResponse.json(
          {
            success: false,
            error:
              "Danh sách học viên được chọn đang trống (0 học viên hợp lệ). Hệ thống đã chặn đẩy đánh giá Buổi 14 lên toàn lớp.",
          },
          { status: 400 }
        );
      }
      studentIds = cleanedIds;
    } else if (hasExplicitStudentId) {
      const cleanedSingleId = String(body.studentId ?? "").trim();
      if (!cleanedSingleId) {
        return NextResponse.json(
          {
            success: false,
            error:
              "Mã học viên (studentId) đang trống. Hệ thống đã chặn đẩy đánh giá Buổi 14 lên toàn lớp.",
          },
          { status: 400 }
        );
      }
      studentIds = [cleanedSingleId];
    }

    const classSummaryHtml =
      typeof body?.classSummaryHtml === "string" ? body.classSummaryHtml.trim() : undefined;
    const uploadClassSummary =
      typeof body?.uploadClassSummary === "boolean" ? body.uploadClassSummary : undefined;
    const skipUnapproved = Boolean(body?.skipUnapproved || body?.allowPartial);

    if (!classId) {
      return NextResponse.json(
        { success: false, error: "Thiếu mã lớp (classId) khi đẩy đánh giá Buổi 14 lên LMS." },
        { status: 400 }
      );
    }

    const uploadResult = await Session14EvalUploader.uploadApprovedEvaluations({
      classId,
      ...(studentIds !== undefined ? { studentIds } : {}),
      classSummaryHtml,
      uploadClassSummary,
      skipUnapproved,
    });

    const records = buildEnrichedSession14EvalList(classId);
    const existingClassSummary = session14ClassSummaryRepo.findOne(classId);
    const { classSummary, rankings } = existingClassSummary
      ? {
          classSummary: existingClassSummary,
          rankings: buildClassSession14SummaryDraft(classId).rankings,
        }
      : getEffectiveClassSession14Summary(classId);

    const summaryOk = uploadResult.classSummaryStatus !== "FAILED";
    return NextResponse.json({
      success:
        uploadResult.failedCount === 0 &&
        uploadResult.demotedCount === 0 &&
        summaryOk,
      uploadResult,
      records,
      rankings,
      classSummary,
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
