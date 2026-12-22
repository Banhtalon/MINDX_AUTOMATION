import path from "node:path";
import { NextResponse } from "next/server";
import { inspectStudentProjectCode } from "@/lib/demo-day/demo-code-inspector";
import { normalizeOnlineSlidePresentationUrl } from "@/lib/demo-day/demo-day-helpers";
import {
  DemoDayClassNotFoundError,
  resolveStudentDemoLaunchTargets,
} from "@/lib/demo-day/demo-day-inspector";
import {
  getActiveDemoProcessCount,
  launchLocalProductFile,
  launchLocalSlideFile,
  openPptxForViewer,
  openProjectInVsCode,
  openStudentFolderInExplorer,
  resolveSafeStudentFile,
  stageGameMakerProjectToTemp,
  stopActiveDemoProcesses,
} from "@/lib/demo-day/demo-day-launcher";
import { ensureStudentWebPreviewUrl } from "@/lib/demo-day/demo-web-preview-server";
import {
  getQueueStopEpoch as getCurrentStopEpoch,
  isQueueEmergencyStopped as isEmergencyStopped,
} from "@/lib/queue/task-queue";
import {
  parseJsonPlainObjectBody,
  validateLocalRequest,
} from "@/lib/security/local-guard";
import { sanitizeErrorMessage } from "@/lib/security/secret-redactor";

const SECURITY_ERROR_REGEX =
  /allowlist|symlink|junction|vượt ra ngoài|tương đối|null|bị chặn|nhạy cảm|không hợp lệ|thoát thư mục|thoát khỏi vùng/i;

function inferLaunchHttpStatus(message: string): number {
  if (SECURITY_ERROR_REGEX.test(message)) return 403;
  if (/không tìm thấy|chưa có/i.test(message)) return 404;
  if (/chỉ hỗ trợ|không được phép|không phải/i.test(message)) return 400;
  return 422;
}

async function yieldBetweenBatchItems(
  startStopEpoch: number,
  hasMoreItems: boolean
): Promise<boolean> {
  await new Promise<void>((resolve) => setImmediate(resolve));
  if (isEmergencyStopped(startStopEpoch)) return true;
  if (hasMoreItems) {
    // Allow timers + poll phase (incoming HTTP Stop Bot requests) to run before next sync stage
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    await new Promise<void>((resolve) => setImmediate(resolve));
    if (isEmergencyStopped(startStopEpoch)) return true;
  }
  return false;
}

export async function POST(req: Request) {
  const guard = validateLocalRequest(req);
  if (guard) return guard;

  const parsedBody = await parseJsonPlainObjectBody(req);
  if (!parsedBody.ok) return parsedBody.response;

  try {
    const body = parsedBody.body;
    const action = String(body.action || "").trim().toUpperCase();

    if (action === "STOP_PROCESSES") {
      const stopped = stopActiveDemoProcesses();
      return NextResponse.json({
        success: true,
        ...stopped,
        message: "✓ Đã đóng app đang chạy",
      });
    }

    const classId = String(body.classId || "").trim().toUpperCase();
    if (!/^[A-Z0-9][A-Z0-9_-]{1,63}$/.test(classId)) {
      return NextResponse.json(
        { success: false, error: "Thiếu hoặc sai định dạng mã lớp (classId)." },
        { status: 400 }
      );
    }

    if (action === "PREP_GAMEMAKER_CLASS") {
      const startStopEpoch = getCurrentStopEpoch();
      const buildGmAbortedResponse = (
        stagedCount: number,
        reusedCount: number,
        errors: Array<{ studentId: string; fullName: string; error: string }>
      ) =>
        NextResponse.json(
          {
            success: false,
            aborted: true,
            error: "Đã dừng giải nén GameMaker theo lệnh Dừng khẩn cấp (Stop Bot).",
            message: "⚠️ Đã dừng giải nén GameMaker theo lệnh Dừng khẩn cấp (Stop Bot).",
            stagedCount,
            reusedCount,
            errors,
            activeProcessCount: getActiveDemoProcessCount(),
          },
          { status: 409 }
        );

      if (isEmergencyStopped(startStopEpoch)) {
        return buildGmAbortedResponse(0, 0, []);
      }

      const targets = await resolveStudentDemoLaunchTargets(classId);
      if (isEmergencyStopped(startStopEpoch)) {
        return buildGmAbortedResponse(0, 0, []);
      }

      let stagedCount = 0;
      let reusedCount = 0;
      let aborted = false;
      const errors: Array<{ studentId: string; fullName: string; error: string }> = [];

      for (let i = 0; i < targets.length; i++) {
        const t = targets[i];
        if (isEmergencyStopped(startStopEpoch)) {
          aborted = true;
          break;
        }
        if (!t.studentRootDir) continue;
        const gmOption = t.item.entryOptions.find(
          (o) =>
            o.kind === "GAMEMAKER_YYZ" ||
            o.kind === "GAMEMAKER_YYP" ||
            o.kind === "GAMEMAKER_LOCAL_WASM"
        );
        if (!gmOption) continue;
        const relPath = gmOption.value.startsWith("file:")
          ? gmOption.value.slice(5)
          : gmOption.label;
        try {
          const res = stageGameMakerProjectToTemp({
            classId,
            studentId: t.studentId,
            studentRootDir: t.studentRootDir,
            relPath,
          });
          stagedCount++;
          if (res.reusedCache) reusedCount++;
        } catch (err: unknown) {
          errors.push({
            studentId: t.studentId,
            fullName: t.fullName,
            error: sanitizeErrorMessage(err instanceof Error ? err : "Lỗi giải nén dự án GameMaker"),
          });
        }
        if (await yieldBetweenBatchItems(startStopEpoch, i < targets.length - 1)) {
          aborted = true;
          break;
        }
      }

      if (aborted) {
        return buildGmAbortedResponse(stagedCount, reusedCount, errors);
      }

      return NextResponse.json({
        success: errors.length === 0,
        stagedCount,
        reusedCount,
        errors,
        activeProcessCount: getActiveDemoProcessCount(),
        message:
          stagedCount > 0
            ? `✓ Đã giải nén sẵn ${stagedCount} bài GameMaker`
            : "Không có gói GameMaker (.yyz/.yyp) nào trong lớp.",
      });
    }

    const targets = await resolveStudentDemoLaunchTargets(classId);

    const studentId = String(body.studentId || "").trim();
    const target = targets.find((t) => t.studentId === studentId);
    if (!studentId || !target) {
      return NextResponse.json(
        { success: false, error: "Không tìm thấy học sinh trong lớp." },
        { status: 404 }
      );
    }

    if (action === "GET_PROJECT_CODE") {
      const payload = await inspectStudentProjectCode({
        classId,
        studentId,
        studentRootDir: target.studentRootDir,
        trackCategory: target.trackCategory,
        scannedZipRelPaths: target.scannedZipRelPaths,
        item: target.item,
      });

      return NextResponse.json({
        success: true,
        payload,
        activeProcessCount: getActiveDemoProcessCount(),
      });
    }

    if (action === "OPEN_CODE_VSCODE") {
      if (!target.studentRootDir) {
        return NextResponse.json(
          { success: false, error: "Học sinh này chưa có thư mục bài làm trên máy." },
          { status: 404 }
        );
      }

      const requestedRel =
        typeof body.relPath === "string" && body.relPath.trim()
          ? body.relPath.trim()
          : "";
      const hasDirectCodeFiles =
        target.hasPyFiles ||
        target.item.entryOptions.some(
          (o) =>
            o.kind === "WEB_LOCAL" &&
            !o.value.toLowerCase().endsWith(".zip")
        );
      const stagedZipRelPath =
        !hasDirectCodeFiles && target.scannedZipRelPaths.length > 0
          ? target.scannedZipRelPaths[0]
          : undefined;
      const defaultEntryRel =
        requestedRel ||
        (target.item.product.relPath &&
        !target.item.product.relPath.toLowerCase().endsWith(".zip")
          ? target.item.product.relPath
          : undefined);

      const res = openProjectInVsCode({
        classId,
        studentId,
        studentRootDir: target.studentRootDir,
        entryRelPath: defaultEntryRel,
        strictEntryRelPath: Boolean(requestedRel),
        stagedZipRelPath,
      });

      if (!res.ok) {
        return NextResponse.json(
          {
            success: false,
            error: res.error || "Không thể mở VS Code.",
            activeProcessCount: res.activeProcessCount,
          },
          { status: 422 }
        );
      }

      return NextResponse.json({ success: true, ...res });
    }

    if (action === "OPEN_STUDENT_FOLDER") {
      if (!target.studentRootDir) {
        return NextResponse.json(
          { success: false, error: "Học sinh này chưa có thư mục bài làm trên máy." },
          { status: 404 }
        );
      }

      const res = openStudentFolderInExplorer({
        classId,
        studentId,
        studentRootDir: target.studentRootDir,
      });

      return NextResponse.json({ success: true, ...res });
    }

    if (action === "GET_PPTX_SLIDES") {
      const requestedRel =
        typeof body.relPath === "string" && body.relPath.trim()
          ? body.relPath.trim()
          : "";
      const relPath = requestedRel || target.item.slide.relPath || "";
      if (!relPath) {
        return NextResponse.json(
          { success: false, error: "Học sinh này chưa có tệp Slide .pptx." },
          { status: 404 }
        );
      }

      const payload = openPptxForViewer({
        studentRootDir: target.studentRootDir,
        relPath,
      });

      return NextResponse.json({
        success: true,
        payload,
        activeProcessCount: getActiveDemoProcessCount(),
      });
    }

    if (action === "OPEN_SLIDE") {
      const requestedRel =
        typeof body.relPath === "string" && body.relPath.trim()
          ? body.relPath.trim()
          : "";

      if (requestedRel) {
        const res = await launchLocalSlideFile({
          classId,
          studentId,
          studentRootDir: target.studentRootDir,
          relPath: requestedRel,
        });
        return NextResponse.json({ success: res.ok, ...res });
      }

      if (target.item.slide.url) {
        return NextResponse.json({
          success: true,
          openUrl: normalizeOnlineSlidePresentationUrl(target.item.slide.url),
          activeProcessCount: getActiveDemoProcessCount(),
          message: "✓ Đã mở Slide",
        });
      }

      if (target.item.slide.relPath) {
        const res = await launchLocalSlideFile({
          classId,
          studentId,
          studentRootDir: target.studentRootDir,
          relPath: target.item.slide.relPath,
        });
        return NextResponse.json({ success: res.ok, ...res });
      }

      return NextResponse.json(
        { success: false, error: "Học sinh này chưa có Slide thuyết trình." },
        { status: 404 }
      );
    }

    if (action === "LAUNCH_LOCAL_PRODUCT") {
      const requestedRel =
        typeof body.relPath === "string" && body.relPath.trim()
          ? body.relPath.trim()
          : "";
      const relPath =
        requestedRel ||
        target.item.localFallbackProduct?.relPath ||
        target.item.product.relPath ||
        "";

      if (!relPath) {
        return NextResponse.json(
          { success: false, error: "Học sinh này chưa có tệp sản phẩm trên máy để chạy." },
          { status: 404 }
        );
      }

      const ext = path.extname(relPath).toLowerCase();
      if (ext === ".html" || ext === ".htm") {
        resolveSafeStudentFile(target.studentRootDir, relPath);
        const previewUrl = await ensureStudentWebPreviewUrl(
          target.studentRootDir,
          relPath
        );
        return NextResponse.json({
          success: true,
          openUrl: previewUrl,
          activeProcessCount: getActiveDemoProcessCount(),
          message: "✓ Đã mở Web từ máy",
        });
      }

      const res = await launchLocalProductFile({
        classId,
        studentId,
        studentRootDir: target.studentRootDir,
        relPath,
        preferLocalWasm: true,
        coursePrefix: target.coursePrefix,
      });

      if (!res.ok) {
        return NextResponse.json(
          {
            success: false,
            error: res.error || "Không thể khởi chạy sản phẩm trên máy.",
            activeProcessCount: res.activeProcessCount,
          },
          { status: 422 }
        );
      }

      return NextResponse.json({ success: true, ...res });
    }

    if (action === "LAUNCH_GAMEMAKER_IDE") {
      const requestedRel =
        typeof body.relPath === "string" && body.relPath.trim()
          ? body.relPath.trim()
          : "";
      const fallbackGmOpt = target.item.entryOptions.find(
        (o) =>
          o.kind === "GAMEMAKER_YYP" ||
          o.kind === "GAMEMAKER_YYZ" ||
          o.kind === "GAMEMAKER_LOCAL_WASM"
      );
      const fallbackOptRel = fallbackGmOpt
        ? fallbackGmOpt.value.startsWith("file:")
          ? fallbackGmOpt.value.slice(5)
          : fallbackGmOpt.label
        : "";

      const relPath =
        requestedRel ||
        target.item.localFallbackProduct?.relPath ||
        target.item.product.relPath ||
        fallbackOptRel;

      if (!relPath) {
        return NextResponse.json(
          { success: false, error: "Học sinh này chưa có dự án GameMaker (.yyp/.yyz) để mở IDE." },
          { status: 404 }
        );
      }

      const res = await launchLocalProductFile({
        classId,
        studentId,
        studentRootDir: target.studentRootDir,
        relPath,
        forceIde: true,
        preferLocalWasm: false,
        coursePrefix: target.coursePrefix,
      });

      if (!res.ok) {
        return NextResponse.json(
          {
            success: false,
            error: res.error || "Không thể mở GameMaker IDE.",
            activeProcessCount: res.activeProcessCount,
          },
          { status: 422 }
        );
      }

      return NextResponse.json({ success: true, ...res });
    }

    if (action === "LAUNCH_PRODUCT" || action === "TEST_PRODUCT") {
      const requestedRel =
        typeof body.relPath === "string" && body.relPath.trim()
          ? body.relPath.trim()
          : "";
      const relPath = requestedRel || target.item.product.relPath || "";

      if (!requestedRel && target.item.product.url) {
        return NextResponse.json({
          success: true,
          openUrl: target.item.product.url,
          activeProcessCount: getActiveDemoProcessCount(),
          message: "✓ Đã mở sản phẩm",
        });
      }

      if (!requestedRel && target.item.product.kind === "ROBOTICS_GALLERY") {
        return NextResponse.json({
          success: true,
          galleryImages: target.item.galleryImages || [],
          activeProcessCount: getActiveDemoProcessCount(),
          message: "✓ Đã mở thư viện ảnh Robot",
        });
      }

      if (!relPath) {
        return NextResponse.json(
          { success: false, error: "Học sinh này chưa có tệp sản phẩm để chạy." },
          { status: 404 }
        );
      }

      const ext = path.extname(relPath).toLowerCase();
      if (ext === ".html" || ext === ".htm") {
        resolveSafeStudentFile(target.studentRootDir, relPath);
        const previewUrl = await ensureStudentWebPreviewUrl(
          target.studentRootDir,
          relPath
        );
        return NextResponse.json({
          success: true,
          openUrl: previewUrl,
          activeProcessCount: getActiveDemoProcessCount(),
          message: "✓ Đã mở Web",
        });
      }

      const res = await launchLocalProductFile({
        classId,
        studentId,
        studentRootDir: target.studentRootDir,
        relPath,
        isTest: action === "TEST_PRODUCT",
        preferLocalWasm: true,
        coursePrefix: target.coursePrefix,
      });

      if (!res.ok) {
        return NextResponse.json(
          {
            success: false,
            error: res.error || "Không thể khởi chạy sản phẩm.",
            activeProcessCount: res.activeProcessCount,
          },
          { status: 422 }
        );
      }

      return NextResponse.json({ success: true, ...res });
    }

    return NextResponse.json(
      { success: false, error: `Hành động '${action}' không hợp lệ.` },
      { status: 400 }
    );
  } catch (err: unknown) {
    if (err instanceof DemoDayClassNotFoundError) {
      return NextResponse.json(
        {
          success: false,
          error: sanitizeErrorMessage(err),
          activeProcessCount: getActiveDemoProcessCount(),
        },
        { status: 404 }
      );
    }
    const message =
      sanitizeErrorMessage(err instanceof Error ? err : "Lỗi khi khởi chạy bài Demo.");
    return NextResponse.json(
      {
        success: false,
        error: message,
        activeProcessCount: getActiveDemoProcessCount(),
      },
      { status: inferLaunchHttpStatus(message) }
    );
  }
}
