import { NextResponse } from "next/server";
import { spckSessionRepo, type SpckSessionNumber } from "@/lib/db/sqlite";
import {
  isValidGithubHttpsRepoUrl,
  normalizeGithubRepoUrl,
  resolveDefaultSpckWebRepoUrl,
  SpckWebDeployer,
} from "@/lib/github/spck-web-deployer";
import { validateLocalRequest } from "@/lib/security/local-guard";
import { buildEnrichedClassSpckRecords } from "@/lib/spck/spck-list-helpers";
import { sanitizeErrorMessage } from "@/lib/security/secret-redactor";

export async function POST(req: Request) {
  const guard = validateLocalRequest(req);
  if (guard) return guard;

  try {
    const body = await req.json();
    const classId = String(body?.classId || "").trim().toUpperCase();
    const rawRepoUrl =
      String(body?.repoUrl || "").trim() || resolveDefaultSpckWebRepoUrl();
    const rawSession = Number(body?.sessionNumber);
    const activeSessionNumber: SpckSessionNumber | undefined =
      rawSession === 12 || rawSession === 13 || rawSession === 14
        ? (rawSession as SpckSessionNumber)
        : undefined;
    const studentIds: string[] | undefined = Array.isArray(body?.studentIds)
      ? body.studentIds.map((id: any) => String(id).trim()).filter(Boolean)
      : body?.studentId
      ? [String(body.studentId).trim()]
      : undefined;

    if (!classId || !/^[A-Z0-9_-]{2,80}$/.test(classId)) {
      return NextResponse.json(
        {
          success: false,
          error: "Mã lớp (classId) thiếu hoặc không hợp lệ khi thực hiện đẩy Web SPCK lên GitHub Pages.",
        },
        { status: 400 }
      );
    }

    if (!isValidGithubHttpsRepoUrl(rawRepoUrl)) {
      return NextResponse.json(
        {
          success: false,
          error: "Đường dẫn GitHub Repository không hợp lệ (chỉ chấp nhận https://github.com/<owner>/<repo>).",
        },
        { status: 400 }
      );
    }
    const repoUrl = normalizeGithubRepoUrl(rawRepoUrl);

    const deployResult = await SpckWebDeployer.deployClassWebSpckToGithubPages({
      classId,
      repoUrl,
      studentIds,
      sessionNumber: activeSessionNumber,
      syncAllUnverifiedSessions: body?.syncActiveSession === true,
      forceReupload: body?.forceReupload === true || body?.forceRedeploy === true,
    });

    if (body?.syncActiveSession === true && activeSessionNumber) {
      const deployedIds: string[] = (deployResult.results || [])
        .filter((r: any) => r.status === "DEPLOYED" || r.status === "SUCCESS")
        .map((r: any) => String(r.studentId || ""))
        .filter(Boolean);
      const allowedSet =
        studentIds && studentIds.length > 0 ? new Set(studentIds) : null;
      const targetIds = allowedSet
        ? deployedIds.filter((id) => allowedSet.has(id))
        : deployedIds;
      for (const sid of targetIds) {
        try {
          const sessRow = spckSessionRepo.findOne(classId, sid, activeSessionNumber);
          if (
            !sessRow ||
            sessRow.lastVerifiedAt ||
            sessRow.draftStatus === "VERIFIED" ||
            sessRow.draftStatus === "SAVING"
          ) {
            continue;
          }
          spckSessionRepo.syncLatestSharedResourcesToSessionDraft(
            classId,
            sid,
            activeSessionNumber
          );
        } catch {}
      }
    }

    const updatedRecords = buildEnrichedClassSpckRecords(classId, activeSessionNumber);

    return NextResponse.json({
      success: true,
      deployResult,
      records: updatedRecords,
    });
  } catch (err) {
    const message = sanitizeErrorMessage(err);
    const isClientError =
      message.includes("được miễn") ||
      message.includes("Thiếu mã lớp") ||
      message.includes("không hợp lệ");
    return NextResponse.json(
      {
        success: false,
        error: message,
      },
      { status: isClientError ? 400 : 500 }
    );
  }
}
