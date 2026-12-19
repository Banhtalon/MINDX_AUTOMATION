import { NextResponse } from "next/server";
import { validateLocalRequest } from "@/lib/security/local-guard";
import { scoreMatrixRepo } from "@/lib/db/sqlite";
import { listClasses } from "@/lib/classes/class-directory";
import { enqueueScrapeClassScores } from "@/lib/report-card/report-card-staleness";
import { sanitizeErrorMessage } from "@/lib/security/secret-redactor";

export async function GET(req: Request) {
  const guard = validateLocalRequest(req);
  if (guard) return guard;

  try {
    const url = new URL(req.url);
    const rawClassId = url.searchParams.get("classId");
    const classId = rawClassId ? rawClassId.trim().toUpperCase() : "";

    const cached = classId ? scoreMatrixRepo.findByClass(classId) : null;

    return NextResponse.json({
      success: true,
      data: {
        matrix: cached?.matrix || null,
        updatedAt: cached?.updatedAt || null,
        runningClasses: listClasses({ scope: "running" }).map((c) => c.classCode),
      },
    });
  } catch (err: any) {
    return NextResponse.json(
      { success: false, error: sanitizeErrorMessage(err) },
      { status: 500 }
    );
  }
}

export async function POST(req: Request) {
  const guard = validateLocalRequest(req);
  if (guard) return guard;

  try {
    const body = await req.json();
    const { classCode: rawClassCode } = body;

    if (!rawClassCode || typeof rawClassCode !== "string") {
      return NextResponse.json(
        { success: false, error: "Mã lớp (classCode) không hợp lệ." },
        { status: 400 }
      );
    }

    const classCode = rawClassCode.trim().toUpperCase();
    const result = await enqueueScrapeClassScores(classCode);

    return NextResponse.json(result);
  } catch (err: any) {
    return NextResponse.json(
      { success: false, error: sanitizeErrorMessage(err) },
      { status: 500 }
    );
  }
}
