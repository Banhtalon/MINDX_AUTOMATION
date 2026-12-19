import { NextResponse } from "next/server";
import { buildEnrichedSession14EvalList, studentRepo } from "@/lib/db/sqlite";
import {
  Session14CourseSummaryGenerator,
  type Session14EvalStudentInput,
} from "@/lib/gemini/session14-course-summary";
import { getEffectiveClassSession14Summary } from "@/lib/local-files/spck-demo-score-reader";
import { validateLocalRequest } from "@/lib/security/local-guard";
import { sanitizeErrorMessage } from "@/lib/security/secret-redactor";

export async function POST(req: Request) {
  const guard = validateLocalRequest(req);
  if (guard) return guard;

  try {
    const body = await req.json();
    const classId = String(body?.classId || "").trim().toUpperCase();
    const allowOverwriteVerified = body?.allowOverwriteVerified === true;
    const activeRoster = studentRepo
      .findByClass(classId, false)
      .filter((s) => Number(s.isActive ?? 1) !== 0);
    const rawStudents: any[] = Array.isArray(body?.students)
      ? body.students
      : body?.generateAllActive === true
      ? activeRoster.map((s) => ({ studentId: s.studentId }))
      : [];

    if (!classId || rawStudents.length === 0) {
      return NextResponse.json(
        {
          success: false,
          error:
            "Thiếu mã lớp (classId) hoặc danh sách học viên (students) để AI soạn Thư tổng kết Buổi 14.",
        },
        { status: 400 }
      );
    }

    const roster = studentRepo.findByClass(classId, false);
    const rosterMap = new Map(roster.map((s) => [s.studentId, s]));

    const inputs: Session14EvalStudentInput[] = [];
    for (const s of rawStudents) {
      const studentId = String(s?.studentId || "").trim();
      const dbStu = rosterMap.get(studentId);
      if (!dbStu) {
        return NextResponse.json(
          {
            success: false,
            error: `Học viên "${studentId}" không thuộc lớp ${classId}.`,
          },
          { status: 400 }
        );
      }
      if (Number(dbStu.isActive ?? 1) === 0) {
        continue;
      }

      inputs.push({
        studentId,
        fullName: dbStu.fullName,
        expectedVersion:
          typeof s?.expectedVersion === "number" && Number.isFinite(s.expectedVersion)
            ? s.expectedVersion
            : undefined,
        expectedStatus:
          typeof s?.expectedStatus === "string" ? s.expectedStatus : undefined,
        expectedContentHash:
          typeof s?.expectedContentHash === "string" ? s.expectedContentHash : undefined,
        // P1-08 MANDATORY: Per-student overwrite authorization ONLY — NEVER fallback to body.allowOverwriteVerified!
        allowOverwriteVerified: s?.allowOverwriteVerified === true,
        competencyScores: s?.competencyScores,
        demoScores: s?.demoScores,
        quickTags: Array.isArray(s?.quickTags) ? s.quickTags : undefined,
        teacherNote: typeof s?.teacherNote === "string" ? s.teacherNote : undefined,
      });
    }

    const results = await Session14CourseSummaryGenerator.generateBatch(classId, inputs, {
      allowOverwriteVerified,
    });
    const records = buildEnrichedSession14EvalList(classId);
    const { classSummary, rankings } = getEffectiveClassSession14Summary(classId);

    return NextResponse.json({
      success: true,
      classId,
      results,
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
