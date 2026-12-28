import { NextResponse } from "next/server";
import { type SpckSessionSlotNumber } from "@/lib/db/sqlite";
import {
  isValidGithubHttpsRepoUrl,
  normalizeGithubRepoUrl,
} from "@/lib/github/spck-web-deployer";
import { validateLocalRequest } from "@/lib/security/local-guard";
import { studentPortalManager } from "@/lib/student-portal/student-portal-server";
import { buildEnrichedClassSpckRecords } from "@/lib/spck/spck-list-helpers";
import { sanitizeErrorMessage } from "@/lib/security/secret-redactor";

function resolveSessionSlot(raw: unknown): SpckSessionSlotNumber {
  const num = Number(raw);
  return num === 12 || num === 13 || num === 14 ? num : 12;
}

export async function GET(req: Request) {
  const guard = validateLocalRequest(req);
  if (guard) return guard;

  try {
    const url = new URL(req.url);
    const classId = String(url.searchParams.get("classId") || "")
      .trim()
      .toUpperCase();
    const sessionSlot = resolveSessionSlot(url.searchParams.get("sessionNumber"));
    const rawKnownStateVersion = url.searchParams.get("knownStateVersion");
    const knownStateVersion =
      rawKnownStateVersion !== null &&
      rawKnownStateVersion.trim() !== "" &&
      Number.isFinite(Number(rawKnownStateVersion))
        ? Math.floor(Number(rawKnownStateVersion))
        : null;

    const fastPortalStatus = studentPortalManager.getStatus(classId || undefined, {
      skipDiskSync: true,
    });
    if (
      knownStateVersion !== null &&
      fastPortalStatus.stateVersion === knownStateVersion
    ) {
      return NextResponse.json({
        success: true,
        unchanged: true,
        portalStatus: fastPortalStatus,
      });
    }

    const portalStatus = studentPortalManager.getStatus(classId || undefined);
    const activeClassId = classId || portalStatus.classId;
    const records = activeClassId
      ? buildEnrichedClassSpckRecords(activeClassId, sessionSlot)
      : [];

    return NextResponse.json({
      success: true,
      unchanged: false,
      portalStatus,
      records,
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

export async function POST(req: Request) {
  const guard = validateLocalRequest(req);
  if (guard) return guard;

  try {
    const body = await req.json();
    const action = String(body?.action || "start").trim().toLowerCase();
    const classId = String(body?.classId || "").trim().toUpperCase();
    const sessionSlot = resolveSessionSlot(body?.sessionNumber);

    if (action === "stop") {
      await studentPortalManager.stopPortal();
      const portalStatus = studentPortalManager.getStatus();
      const activeClassId = classId || portalStatus.classId;
      const records = activeClassId
        ? buildEnrichedClassSpckRecords(activeClassId, sessionSlot)
        : [];
      return NextResponse.json({
        success: true,
        portalStatus,
        records,
      });
    }

    if (action === "toggle_auto_drive") {
      const portalStatus = studentPortalManager.setAutoUploadDrive(
        Boolean(body?.autoUploadDrive),
        String(body?.driveFolderUrl || "").trim() || undefined
      );
      return NextResponse.json({
        success: true,
        portalStatus,
      });
    }

    if (action === "toggle_auto_web") {
      const enabled = Boolean(body?.autoDeployWeb);
      const rawWebRepoUrl = String(body?.webRepoUrl || "").trim();
      let safeWebRepoUrl: string | undefined;
      if (rawWebRepoUrl) {
        if (isValidGithubHttpsRepoUrl(rawWebRepoUrl)) {
          safeWebRepoUrl = normalizeGithubRepoUrl(rawWebRepoUrl);
        } else if (enabled) {
          return NextResponse.json(
            {
              success: false,
              error:
                "Đường dẫn GitHub Repository không hợp lệ (chỉ chấp nhận https://github.com/<owner>/<repo>).",
            },
            { status: 400 }
          );
        }
      }
      const portalStatus = studentPortalManager.setAutoDeployWeb(
        enabled,
        safeWebRepoUrl
      );
      return NextResponse.json({
        success: true,
        portalStatus,
      });
    }

    if (action === "restore_backup") {
      const studentId = String(body?.studentId || "").trim();
      if (!classId || !studentId) {
        return NextResponse.json(
          {
            success: false,
            error: "Thiếu mã lớp hoặc mã học viên cần khôi phục bản trước.",
          },
          { status: 400 }
        );
      }
      const restored = await studentPortalManager.restoreStudentPreviousBackup(
        classId,
        studentId,
        sessionSlot
      );
      const portalStatus = studentPortalManager.getStatus(classId);
      const records = buildEnrichedClassSpckRecords(classId, sessionSlot);
      return NextResponse.json({
        success: true,
        restored,
        portalStatus,
        records,
      });
    }

    if (!classId) {
      return NextResponse.json(
        {
          success: false,
          error: "Vui lòng chọn Lớp học trước khi mở Cổng Cho Học Sinh Nộp Bài.",
        },
        { status: 400 }
      );
    }

    const autoDeployWeb =
      typeof body?.autoDeployWeb === "boolean" ? body.autoDeployWeb : false;
    const rawWebRepoUrl = String(body?.webRepoUrl || "").trim();
    let safeWebRepoUrl: string | undefined;
    if (rawWebRepoUrl) {
      if (isValidGithubHttpsRepoUrl(rawWebRepoUrl)) {
        safeWebRepoUrl = normalizeGithubRepoUrl(rawWebRepoUrl);
      } else if (autoDeployWeb) {
        return NextResponse.json(
          {
            success: false,
            error:
              "Đường dẫn GitHub Repository không hợp lệ (chỉ chấp nhận https://github.com/<owner>/<repo>).",
          },
          { status: 400 }
        );
      }
    }

    const portalStatus = await studentPortalManager.startPortal({
      classId,
      folderPath: String(body?.folderPath || "").trim() || undefined,
      driveFolderUrl: String(body?.driveFolderUrl || "").trim() || undefined,
      autoUploadDrive:
        typeof body?.autoUploadDrive === "boolean" ? body.autoUploadDrive : false,
      autoDeployWeb,
      webRepoUrl: safeWebRepoUrl,
      sessionNumber: sessionSlot,
      requireTeacherConfirmation:
        body?.requireTeacherConfirmation === true ? true : false,
    });

    const records = buildEnrichedClassSpckRecords(classId, sessionSlot);

    return NextResponse.json({
      success: true,
      portalStatus,
      records,
    });
  } catch (err) {
    return NextResponse.json(
      {
        success: false,
        error: sanitizeErrorMessage(err),
      },
      { status: 400 }
    );
  }
}
