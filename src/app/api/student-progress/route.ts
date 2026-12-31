import { NextResponse } from "next/server";
import { validateLocalRequest } from "@/lib/security/local-guard";
import { sanitizeErrorMessage } from "@/lib/security/secret-redactor";
import {
  studentProgressSummaryRepo,
  studentRepo,
} from "@/lib/db/sqlite";
import {
  PROGRESS_AI_TEMPLATE_VERSION,
  buildStudentProgressProfile,
} from "@/lib/comments/student-progress-service";

const VALID_CLASS_ID_RE = /^[A-Z0-9][A-Z0-9_-]{1,63}$/;

interface CachedProgressAiSummaryDto {
  strengthsHighlight: string;
  progressTrendAndNotes: string;
  parentGuidance: string;
  updatedAt: string;
  templateVersion: string;
  historyFingerprint: string;
  excerptHash: string;
}

function parseCachedSummaryJsonSafe(
  rawJson: string | null | undefined,
  meta: {
    updatedAt: string;
    templateVersion: string;
    historyFingerprint: string;
    excerptHash: string;
  }
): CachedProgressAiSummaryDto | null {
  if (!rawJson || typeof rawJson !== "string") return null;
  try {
    const parsed = JSON.parse(rawJson);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const strengthsHighlight =
      typeof parsed.strengthsHighlight === "string" ? parsed.strengthsHighlight.trim() : "";
    const progressTrendAndNotes =
      typeof parsed.progressTrendAndNotes === "string" ? parsed.progressTrendAndNotes.trim() : "";
    const parentGuidance =
      typeof parsed.parentGuidance === "string" ? parsed.parentGuidance.trim() : "";
    if (!strengthsHighlight || !progressTrendAndNotes || !parentGuidance) {
      return null;
    }
    return {
      strengthsHighlight,
      progressTrendAndNotes,
      parentGuidance,
      updatedAt: meta.updatedAt,
      templateVersion: meta.templateVersion,
      historyFingerprint: meta.historyFingerprint,
      excerptHash: meta.excerptHash,
    };
  } catch {
    return null;
  }
}

export async function GET(req: Request) {
  const guard = validateLocalRequest(req);
  if (guard) return guard;

  try {
    const url = new URL(req.url);
    const classId = String(url.searchParams.get("classId") || "")
      .trim()
      .toUpperCase();
    const studentId = String(url.searchParams.get("studentId") || "").trim();
    const rawUpToSession = url.searchParams.get("upToSession");

    if (!classId || !VALID_CLASS_ID_RE.test(classId)) {
      return NextResponse.json(
        { success: false, error: "Tham số classId không hợp lệ." },
        { status: 400 }
      );
    }
    if (!studentId) {
      return NextResponse.json(
        { success: false, error: "Thiếu tham số studentId." },
        { status: 400 }
      );
    }

    let upToSessionNumber: number | undefined = undefined;
    if (rawUpToSession !== null && rawUpToSession.trim() !== "") {
      if (!/^\d+$/.test(rawUpToSession.trim())) {
        return NextResponse.json(
          { success: false, error: "Tham số upToSession phải là số nguyên từ 1 đến 14." },
          { status: 400 }
        );
      }
      const parsedNum = Number(rawUpToSession.trim());
      if (!Number.isInteger(parsedNum) || parsedNum < 1 || parsedNum > 14) {
        return NextResponse.json(
          { success: false, error: "Tham số upToSession phải nằm trong khoảng 1 đến 14." },
          { status: 400 }
        );
      }
      upToSessionNumber = parsedNum;
    }

    const dbStudent = studentRepo.findOne(studentId, classId);
    if (!dbStudent) {
      return NextResponse.json(
        {
          success: false,
          error: `Không tìm thấy học viên '${studentId}' trong lớp '${classId}'.`,
        },
        { status: 404 }
      );
    }

    // Strictly READ-ONLY: 0 AI calls, 0 DB writes, 0 LMS calls
    const profile = buildStudentProgressProfile({
      classId,
      studentId,
      upToSessionNumber,
    });

    const cachedRow = studentProgressSummaryRepo.findOne(
      profile.scope.teacherScopeKey,
      classId,
      studentId,
      profile.upToSessionNumber
    );

    // Re-verify exact scope key, fingerprint, template version, and canAnalyzeAi before exposing any cached AI summary.
    // NEVER return stale or out-of-scope AI summary text to the UI!
    let cachedAiSummary: CachedProgressAiSummaryDto | null = null;
    let cachedAiSummaryStale = false;
    if (
      profile.canAnalyzeAi &&
      cachedRow &&
      cachedRow.teacherScopeKey === profile.scope.teacherScopeKey &&
      cachedRow.classId === classId &&
      cachedRow.studentId === studentId &&
      cachedRow.upToSessionNumber === profile.upToSessionNumber
    ) {
      const isFreshCache =
        cachedRow.historyFingerprint === profile.historyFingerprint &&
        cachedRow.templateVersion === PROGRESS_AI_TEMPLATE_VERSION;
      if (isFreshCache) {
        cachedAiSummary = parseCachedSummaryJsonSafe(cachedRow.summaryJson, {
          updatedAt: cachedRow.updatedAt,
          templateVersion: cachedRow.templateVersion,
          historyFingerprint: cachedRow.historyFingerprint,
          excerptHash: cachedRow.excerptHash,
        });
        cachedAiSummaryStale = false;
      } else {
        cachedAiSummary = null;
        cachedAiSummaryStale = true;
      }
    }

    const hideStudentName =
      profile.scope.scopeReason === "UNVERIFIED_ACCOUNT_SCOPE" ||
      profile.scope.scopeReason === "LEGACY_UNVERIFIED_OWNER";

    return NextResponse.json(
      {
        success: true,
        classId: profile.classId,
        student: {
          studentId: profile.studentId,
          fullName: hideStudentName ? "" : profile.studentName,
          isActive: profile.isActive,
        },
        upToSessionNumber: profile.upToSessionNumber,
        scope: profile.scope,
        overview: profile.overview,
        timeline: profile.timeline,
        historyFingerprint: profile.historyFingerprint,
        previewExcerpt: profile.previewExcerpt,
        previewExcerptHash: profile.previewExcerptHash,
        canAnalyzeAi: profile.canAnalyzeAi,
        aiUnavailableCode: profile.aiUnavailableCode ?? null,
        aiUnavailableReason: profile.aiUnavailableReason ?? null,
        cachedAiSummary,
        cachedAiSummaryStale,
      },
      { headers: { "Cache-Control": "no-store" } }
    );
  } catch (err: unknown) {
    return NextResponse.json(
      { success: false, error: sanitizeErrorMessage(err) },
      { status: 500 }
    );
  }
}
