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
      if (typeof body?.autoDeployWeb !== "boolean") {
        return NextResponse.json(
          {
            success: false,
            error:
              "Giá trị bật/tắt tự động đẩy Web (autoDeployWeb) phải là kiểu đúng/sai (boolean).",
          },
          { status: 400 }
        );
      }

      const enabled = body.autoDeployWeb;
      const reqPortalSessionId =
        typeof body?.portalSessionId === "string"
          ? body.portalSessionId.trim()
          : "";

      const activeStatus = studentPortalManager.getStatus(undefined, {
        skipDiskSync: true,
      });
      if (!activeStatus.isRunning || !activeStatus.portalSessionId) {
        return NextResponse.json(
          {
            success: false,
            error:
              "Cổng thu bài hiện đang đóng. Không thể thay đổi chế độ tự động đẩy Web.",
            portalStatus: studentPortalManager.getStatus(classId || undefined, {
              skipDiskSync: true,
            }),
          },
          { status: 409 }
        );
      }
      if (!classId || activeStatus.classId.toUpperCase() !== classId) {
        return NextResponse.json(
          {
            success: false,
            error: `Cổng thu bài hiện đang mở cho lớp ${activeStatus.classId}, không khớp với lớp ${classId || "(chưa chọn)"}. Đã hủy thay đổi tự động đẩy Web.`,
            ...(classId
              ? {
                  portalStatus: studentPortalManager.getStatus(classId, {
                    skipDiskSync: true,
                  }),
                }
              : {}),
          },
          { status: 409 }
        );
      }
      if (!reqPortalSessionId || activeStatus.portalSessionId !== reqPortalSessionId) {
        return NextResponse.json(
          {
            success: false,
            error:
              "Phiên Cổng thu bài đã thay đổi hoặc đã được mở lại từ tab khác. Vui lòng kiểm tra trạng thái hiện tại trước khi thay đổi tự động đẩy Web.",
            portalStatus: studentPortalManager.getStatus(classId, {
              skipDiskSync: true,
            }),
          },
          { status: 409 }
        );
      }

      const rawWebRepoUrl =
        typeof body?.webRepoUrl === "string" ? body.webRepoUrl.trim() : "";
      let safeWebRepoUrl: string | undefined;
      if (enabled) {
        if (!rawWebRepoUrl || !isValidGithubHttpsRepoUrl(rawWebRepoUrl)) {
          return NextResponse.json(
            {
              success: false,
              error: !rawWebRepoUrl
                ? "Vui lòng nhập đường dẫn GitHub Repository hợp lệ trước khi bật tự động đẩy Web."
                : "Đường dẫn GitHub Repository không hợp lệ (chỉ chấp nhận https://github.com/<owner>/<repo>).",
              portalStatus: activeStatus,
            },
            { status: 400 }
          );
        }
        safeWebRepoUrl = normalizeGithubRepoUrl(rawWebRepoUrl);
      } else if (rawWebRepoUrl && isValidGithubHttpsRepoUrl(rawWebRepoUrl)) {
        safeWebRepoUrl = normalizeGithubRepoUrl(rawWebRepoUrl);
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
