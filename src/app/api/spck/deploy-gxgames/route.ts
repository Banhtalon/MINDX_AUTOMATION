import { NextResponse } from "next/server";
import { spckSessionRepo, type SpckSessionNumber } from "@/lib/db/sqlite";
import { getActiveGxGamesSecretValues } from "@/lib/gxgames/gxgames-auth";
import { SpckGxGamesDeployer } from "@/lib/gxgames/spck-gxgames-deployer";
import { isGameMakerGxTrack } from "@/lib/local-files/spck-scanner";
import { validateLocalRequest } from "@/lib/security/local-guard";
import { redactSecrets } from "@/lib/security/secret-redactor";
import { buildEnrichedClassSpckRecords } from "@/lib/spck/spck-list-helpers";

export async function POST(req: Request) {
  const guard = validateLocalRequest(req);
  if (guard) return guard;

  try {
    const rawBody = await req.json().catch(() => null);
    if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
      return NextResponse.json(
        {
          success: false,
          error: "Nội dung yêu cầu JSON không hợp lệ khi đẩy GameMaker lên GX.games.",
        },
        { status: 400 }
      );
    }
    const body = rawBody as {
      classId?: string;
      studioId?: string;
      sessionNumber?: number;
      studentIds?: string[];
      studentId?: string;
      syncActiveSession?: boolean;
      forceRedeploy?: boolean;
      forceReupload?: boolean;
    };

    const classId = String(body?.classId || "").trim().toUpperCase();
    const studioId = String(body?.studioId || "").trim() || undefined;
    const rawSession = Number(body?.sessionNumber);
    const activeSessionNumber: SpckSessionNumber | undefined =
      rawSession === 12 || rawSession === 13 || rawSession === 14
        ? (rawSession as SpckSessionNumber)
        : undefined;
    const studentIds: string[] | undefined = Array.isArray(body?.studentIds)
      ? body.studentIds.map((id) => String(id).trim()).filter(Boolean)
      : body?.studentId
      ? [String(body.studentId).trim()]
      : undefined;

    if (!classId || !/^[A-Z0-9_-]{2,80}$/.test(classId)) {
      return NextResponse.json(
        {
          success: false,
          error: "Mã lớp (classId) thiếu hoặc không hợp lệ khi đẩy GameMaker lên GX.games.",
        },
        { status: 400 }
      );
    }

    if (!isGameMakerGxTrack(classId)) {
      return NextResponse.json(
        {
          success: false,
          error: `Tính năng đẩy lên GX.games chỉ áp dụng cho các lớp GameMaker (GB, GA, GI). Lớp '${classId}' không được hỗ trợ.`,
        },
        { status: 400 }
      );
    }

    const deployResult = await SpckGxGamesDeployer.deployClassGameMakerToGxGames({
      classId,
      studioId,
      studentIds,
      sessionNumber: activeSessionNumber,
      syncAllUnverifiedSessions: body?.syncActiveSession === true,
      forceRedeploy: body?.forceRedeploy === true || body?.forceReupload === true,
    });

    if (body?.syncActiveSession === true && activeSessionNumber) {
      const deployedIds = (deployResult.results || [])
        .filter((r) => r.status === "SUCCESS")
        .map((r) => String(r.studentId || ""))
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
        } catch {
          // ignore non-fatal sync error
        }
      }
    }

    const updatedRecords = buildEnrichedClassSpckRecords(classId, activeSessionNumber);

    return NextResponse.json({
      success: true,
      deployResult,
      records: updatedRecords,
    });
  } catch (err) {
    const message = redactSecrets(err, getActiveGxGamesSecretValues());
    const isClientError =
      message.includes("chỉ áp dụng cho các lớp GameMaker") ||
      message.includes("được miễn") ||
      message.includes("Thiếu mã lớp") ||
      message.includes("không hợp lệ") ||
      message.includes("Chưa đăng nhập") ||
      message.includes("Chưa chọn Studio");
    return NextResponse.json(
      {
        success: false,
        error: message,
      },
      { status: isClientError ? 400 : 500 }
    );
  }
}
