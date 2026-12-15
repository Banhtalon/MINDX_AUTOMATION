import fs from "node:fs";
import path from "node:path";
import { NextResponse } from "next/server";
import {
  assertClassHasSpckSession,
  calculateSha256,
  findSpckFolderOwnersAtSession,
  formatSpckSessionTitle,
  getDb,
  isLegoRoboticsClassCode,
  normalizeSpckFolderKey,
  runImmediateTransaction,
  spckSessionRepo,
  spckUploadRepo,
  stripSpckSessionSuffix,
  studentRepo,
  validateSpckTitleLength,
} from "@/lib/db/sqlite";
import { parseMediaBuffer } from "@/lib/file-parsers/media-reader";
import {
  ALLOWED_IMAGE_EXTENSIONS,
  validateSpckAttachmentFile,
  validateSpckRelatedUrl,
  validateSpckResourceLimits,
  validateSpckYoutubeUrl,
} from "@/lib/local-files/spck-scanner";
import { validateLocalRequest } from "@/lib/security/local-guard";
import { assertPathAllowed } from "@/lib/security/path-allowlist";
import { buildEnrichedClassSpckRecords } from "@/lib/spck/spck-list-helpers";

function normalizeReviewedFilePathKey(rawPath?: string | null): string {
  const trimmed = String(rawPath || "").trim();
  return trimmed ? trimmed.replace(/[\\/]+/g, "/") : "";
}

function isDefaultSpckThumbnailPath(rawPath: string): boolean {
  const trimmed = String(rawPath || "").trim();
  if (!trimmed) return false;
  const resolved = path.resolve(trimmed);
  const candidates = [
    path.resolve(process.cwd(), "data", "config", "default-spck-thumbnail.png"),
  ];
  if (process.env.MINDX_CONFIG_DIR) {
    candidates.push(
      path.resolve(process.env.MINDX_CONFIG_DIR, "default-spck-thumbnail.png")
    );
  }
  return candidates.some((c) => c.toLowerCase() === resolved.toLowerCase());
}

function extractReviewedFileHashes(rev: any): {
  provided: boolean;
  hashes: Record<string, string>;
} {
  if (!rev || typeof rev !== "object") {
    return { provided: false, hashes: {} };
  }
  if (
    !Object.prototype.hasOwnProperty.call(rev, "reviewedFileHashes") ||
    rev.reviewedFileHashes === undefined
  ) {
    return { provided: false, hashes: {} };
  }
  const raw = rev.reviewedFileHashes;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    // Explicitly provided non-object (e.g. null) -> fail closed as empty hash map
    return { provided: true, hashes: {} };
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const key = String(k || "").trim();
    if (key && typeof v === "string") {
      out[key] = v;
    }
  }
  return { provided: true, hashes: out };
}

function lookupReviewedFileHash(
  hashes: Record<string, string>,
  rawPath: string
): string | undefined {
  const trimmed = String(rawPath || "").trim();
  if (!trimmed) return undefined;
  if (Object.prototype.hasOwnProperty.call(hashes, trimmed)) {
    return hashes[trimmed];
  }
  const normTarget = normalizeReviewedFilePathKey(trimmed);
  for (const [k, v] of Object.entries(hashes)) {
    if (normalizeReviewedFilePathKey(k) === normTarget) {
      return v;
    }
  }
  return undefined;
}

function computeLiveFileByteDigestNoCache(rawPath?: string | null): string {
  const trimmed = String(rawPath ?? "").trim();
  if (!trimmed) return "";
  try {
    const safe = assertPathAllowed(trimmed);
    if (!fs.existsSync(safe)) {
      return "MISSING";
    }
    const st = fs.statSync(safe);
    if (!st.isFile()) {
      return "MISSING";
    }
    return calculateSha256(fs.readFileSync(safe));
  } catch {
    return "DISALLOWED";
  }
}

function verifyReviewedFileHashesOnDisk(
  reviewedFileHashes: Record<string, string>,
  files: {
    thumbnailPath?: string | null;
    screenshots: string[];
    attachments: string[];
  }
): string | null {
  const thumbPath = String(files.thumbnailPath || "").trim();
  const pathsToCheck: Array<{ filePath: string; isDefaultThumb: boolean }> = [];
  if (thumbPath) {
    pathsToCheck.push({
      filePath: thumbPath,
      isDefaultThumb: isDefaultSpckThumbnailPath(thumbPath),
    });
  }
  for (const p of files.screenshots) {
    const clean = String(p || "").trim();
    if (clean) pathsToCheck.push({ filePath: clean, isDefaultThumb: false });
  }
  for (const p of files.attachments) {
    const clean = String(p || "").trim();
    if (clean) pathsToCheck.push({ filePath: clean, isDefaultThumb: false });
  }

  for (const { filePath, isDefaultThumb } of pathsToCheck) {
    const expectedHash = lookupReviewedFileHash(reviewedFileHashes, filePath);
    if (isDefaultThumb && expectedHash === undefined) {
      continue;
    }
    const liveHash = computeLiveFileByteDigestNoCache(filePath);
    if (
      !expectedHash ||
      !liveHash ||
      liveHash === "MISSING" ||
      liveHash === "DISALLOWED" ||
      expectedHash !== liveHash
    ) {
      return `[Stale Conflict] Nội dung tệp '${path.basename(filePath)}' đã thay đổi hoặc thiếu dấu xác thực SHA-256 trên ổ cứng sau khi hiển thị. Vui lòng tải lại để xem lại trước khi duyệt.`;
    }
  }
  return null;
}

export async function POST(req: Request) {
  const guard = validateLocalRequest(req);
  if (guard) return guard;

  try {
    const body = await req.json();
    const classId = String(body?.classId || "").trim().toUpperCase();
    const studentIds: string[] = Array.isArray(body?.studentIds)
      ? body.studentIds.map((id: any) => String(id).trim()).filter(Boolean)
      : body?.studentId
      ? [String(body.studentId).trim()]
      : [];

    if (!classId || studentIds.length === 0) {
      return NextResponse.json(
        {
          success: false,
          error: "Thiếu classId hoặc danh sách studentIds cần duyệt.",
        },
        { status: 400 }
      );
    }

    const stageInfo = assertClassHasSpckSession(classId, body?.sessionNumber);
    const sessionNumber = stageInfo.sessionNumber;
    const isolatePerStudent = body?.isolatePerStudent === true;

    if (!Array.isArray(body?.reviewedItems) || body.reviewedItems.length === 0) {
      return NextResponse.json(
        {
          success: false,
          error:
            "Bắt buộc gửi đầy đủ snapshot reviewedItems của các bản ghi đã xem trên giao diện trước khi duyệt.",
        },
        { status: 400 }
      );
    }

    const reviewedMap = new Map<string, any>(
      body.reviewedItems.map((item: any) => [String(item?.studentId || "").trim(), item])
    );

    const approvedStudentIds: string[] = [];
    const skipped: Array<{ studentId: string; reason: string }> = [];
    const absentStudentsToClear: string[] = [];
    const pendingApprovals: Array<{
      studentId: string;
      studentFullName: string;
      expectedVersion: number;
      expectedFolderKey: string;
      localFolderPath: string;
      formattedTitle: string;
      baseTitle: string;
      thumbnailPath: string;
      screenshots: string[];
      attachments: string[];
      reviewedFileHashes: Record<string, string>;
      needsLegacySyncFromUpload: boolean;
      legacySyncSnapshot?: {
        localFolderPath: string;
        isConfirmedByTeacher: number;
        projectTitle: string;
        thumbnailPath: string;
        screenshotsJson: string;
        attachmentsJson: string;
        youtubeUrlsJson: string;
        relatedLinksJson: string;
        teacherComment: string;
      };
    }> = [];

    for (const studentId of studentIds) {
      const student = studentRepo.findOne(studentId, classId);
      if (!student) {
        skipped.push({ studentId, reason: "Học viên không tồn tại trong lớp." });
        continue;
      }

      const record = spckUploadRepo.findOne(classId, studentId);
      if (!record) {
        skipped.push({ studentId, reason: "Chưa có bản ghi SPCK cho học viên này." });
        continue;
      }

      let sessionDraft = spckSessionRepo.peekOrBuildSessionDraftReadOnly(
        classId,
        studentId,
        sessionNumber,
        student.fullName
      );

      if (sessionNumber === 12 || sessionNumber === 13) {
        const attendanceInSess =
          spckSessionRepo.getStudentSessionAttendanceMap(classId, studentId)[
            String(sessionNumber) as "12" | "13"
          ];
        if (attendanceInSess === "ABSENT") {
          absentStudentsToClear.push(studentId);
          skipped.push({
            studentId,
            reason: `Học viên vắng mặt tại Buổi ${sessionNumber} trên LMS (không có ô nộp sản phẩm) — đã tự động bỏ qua và miễn nộp buổi này.`,
          });
          continue;
        }
      }

      if (
        record.status === "INSUFFICIENT_INFO" ||
        sessionDraft.draftStatus === "INSUFFICIENT_INFO"
      ) {
        skipped.push({
          studentId,
          reason:
            "Bản ghi đang ở trạng thái INSUFFICIENT_INFO (chưa đủ thông tin). Không thể duyệt.",
        });
        continue;
      }

      const rev = reviewedMap.get(studentId);
      if (!rev) {
        const missingRevMsg = `[Stale Conflict] Thiếu snapshot đã xem trên giao diện (reviewedItems) cho học viên '${studentId}'.`;
        if (isolatePerStudent) {
          skipped.push({ studentId, reason: missingRevMsg });
          continue;
        }
        return NextResponse.json(
          {
            success: false,
            error: missingRevMsg,
          },
          { status: 409 }
        );
      }

      if (
        rev.draftVersion !== undefined &&
        rev.draftVersion !== null &&
        Number(rev.draftVersion) !== Number(sessionDraft.draftVersion)
      ) {
        const verConflictMsg = `[Stale Conflict] Phiên bản nháp Buổi ${sessionNumber} của học viên '${studentId}' đã thay đổi (UI=${rev.draftVersion}, DB=${sessionDraft.draftVersion}). Vui lòng tải lại trước khi duyệt.`;
        if (isolatePerStudent) {
          skipped.push({ studentId, reason: verConflictMsg });
          continue;
        }
        return NextResponse.json(
          {
            success: false,
            conflict: true,
            error: verConflictMsg,
          },
          { status: 409 }
        );
      }

      const revScreenshotsJson =
        typeof rev.screenshotsJson === "string"
          ? rev.screenshotsJson
          : Array.isArray(rev.screenshots)
          ? JSON.stringify(rev.screenshots)
          : "__MISSING__";
      const revAttachmentsJson =
        typeof rev.attachmentsJson === "string"
          ? rev.attachmentsJson
          : Array.isArray(rev.attachments)
          ? JSON.stringify(rev.attachments)
          : "__MISSING__";
      const revYoutubeUrlsJson =
        typeof rev.youtubeUrlsJson === "string"
          ? rev.youtubeUrlsJson
          : Array.isArray(rev.youtubeUrls)
          ? JSON.stringify(rev.youtubeUrls)
          : "__MISSING__";
      const normalizeLinksJson = (rawOrArr: unknown): string => {
        let arr: any[] = [];
        if (Array.isArray(rawOrArr)) {
          arr = rawOrArr;
        } else if (typeof rawOrArr === "string") {
          try {
            const parsed = JSON.parse(rawOrArr);
            if (Array.isArray(parsed)) arr = parsed;
          } catch {
            return "__INVALID_JSON__";
          }
        } else {
          return "__MISSING__";
        }
        return JSON.stringify(
          arr
            .filter((item) => item && typeof item === "object")
            .map((item) => ({
              name: String(item.name ?? "").trim(),
              url: String(item.url ?? "").trim(),
            }))
        );
      };

      const revRelatedLinksJson =
        typeof rev.relatedLinksJson === "string"
          ? normalizeLinksJson(rev.relatedLinksJson)
          : Array.isArray(rev.relatedLinks)
          ? normalizeLinksJson(rev.relatedLinks)
          : "__MISSING__";
      const revConfirmed =
        rev.isConfirmedByTeacher === undefined ? -1 : rev.isConfirmedByTeacher ? 1 : 0;

      const matchesTarget = (target: {
        localFolderPath?: string;
        projectTitle?: string;
        baseProjectTitle?: string;
        teacherComment?: string;
        thumbnailPath?: string;
        screenshotsJson?: string;
        attachmentsJson?: string;
        youtubeUrlsJson?: string;
        relatedLinksJson?: string;
        isConfirmedByTeacher?: number;
      }): boolean => {
        const revTitle = String(rev.projectTitle ?? "").trim();
        const targetTitle = String(target.projectTitle ?? "").trim();
        const targetBase = String(target.baseProjectTitle ?? "").trim();
        const strippedRevTitle = stripSpckSessionSuffix(revTitle);
        const strippedTargetTitle = stripSpckSessionSuffix(targetTitle);
        const formattedRevTitle = formatSpckSessionTitle(
          strippedRevTitle,
          sessionNumber,
          student.fullName
        );

        const folderMismatch =
          typeof rev.localFolderPath !== "string" ||
          normalizeSpckFolderKey(rev.localFolderPath) !==
            normalizeSpckFolderKey(target.localFolderPath);
        const titleMismatch =
          revTitle !== targetTitle &&
          revTitle !== targetBase &&
          formattedRevTitle !== targetTitle &&
          strippedRevTitle !== strippedTargetTitle;
        const commentMismatch =
          String(rev.teacherComment ?? "").trim() !==
          String(target.teacherComment ?? "").trim();
        const thumbMismatch =
          String(rev.thumbnailPath ?? "").trim() !==
          String(target.thumbnailPath ?? "").trim();
        const screenshotsMismatch =
          revScreenshotsJson !== String(target.screenshotsJson ?? "[]");
        const attachmentsMismatch =
          revAttachmentsJson !== String(target.attachmentsJson ?? "[]");
        const youtubeMismatch =
          revYoutubeUrlsJson !== String(target.youtubeUrlsJson ?? "[]");
        const relatedLinksMismatch =
          revRelatedLinksJson !== normalizeLinksJson(target.relatedLinksJson ?? "[]");
        const confirmedMismatch = revConfirmed !== Number(target.isConfirmedByTeacher);

        return !(
          folderMismatch ||
          titleMismatch ||
          commentMismatch ||
          thumbMismatch ||
          screenshotsMismatch ||
          attachmentsMismatch ||
          youtubeMismatch ||
          relatedLinksMismatch ||
          confirmedMismatch
        );
      };

      let isMatch = matchesTarget(sessionDraft);
      let needsLegacySyncFromUpload = false;
      let legacySyncSnapshot:
        | {
            localFolderPath: string;
            isConfirmedByTeacher: number;
            projectTitle: string;
            thumbnailPath: string;
            screenshotsJson: string;
            attachmentsJson: string;
            youtubeUrlsJson: string;
            relatedLinksJson: string;
            teacherComment: string;
          }
        | undefined;

      if (!isMatch && rev.draftVersion === undefined && matchesTarget(record)) {
        // Prepare legacy sync candidate in memory ONLY — NEVER write to SQLite until all validations succeed!
        const legacyBaseTitle =
          stripSpckSessionSuffix(record.projectTitle) || `SPCK ${student.fullName}`;
        const legacyFormattedTitle = formatSpckSessionTitle(
          legacyBaseTitle,
          sessionNumber,
          student.fullName
        );
        legacySyncSnapshot = {
          localFolderPath: record.localFolderPath || "",
          isConfirmedByTeacher: Number(record.isConfirmedByTeacher ?? 0),
          projectTitle: legacyFormattedTitle,
          thumbnailPath: record.thumbnailPath || "",
          screenshotsJson: record.screenshotsJson || "[]",
          attachmentsJson: record.attachmentsJson || "[]",
          youtubeUrlsJson: record.youtubeUrlsJson || "[]",
          relatedLinksJson: record.relatedLinksJson || "[]",
          teacherComment: record.teacherComment || "",
        };
        sessionDraft = {
          ...sessionDraft,
          ...legacySyncSnapshot,
        };
        needsLegacySyncFromUpload = true;
        isMatch = true;
      }

      if (!isMatch) {
        const mismatchMsg = `[Stale Conflict] Dữ liệu SPCK Buổi ${sessionNumber} của học viên '${studentId}' trong DB đã thay đổi so với bản hiển thị trên giao diện. Vui lòng tải lại trước khi duyệt.`;
        if (isolatePerStudent) {
          skipped.push({ studentId, reason: mismatchMsg });
          continue;
        }
        return NextResponse.json(
          {
            success: false,
            conflict: true,
            error: mismatchMsg,
          },
          { status: 409 }
        );
      }

      if (Number(sessionDraft.isConfirmedByTeacher) !== 1) {
        skipped.push({
          studentId,
          reason:
            "Chưa xác nhận ghép nối studentId (isConfirmedByTeacher !== 1). Vui lòng xác nhận học viên trên Bảng Ghép nối trước khi duyệt.",
        });
        continue;
      }

      const normFolder = normalizeSpckFolderKey(sessionDraft.localFolderPath);
      if (!normFolder) {
        skipped.push({
          studentId,
          reason: "Chưa ghép nối thư mục bài làm cục bộ cho học viên.",
        });
        continue;
      }
      const folderOwnersAtSession = findSpckFolderOwnersAtSession(
        classId,
        sessionNumber,
        sessionDraft.localFolderPath
      );
      if (folderOwnersAtSession.some((oid) => oid !== studentId)) {
        skipped.push({
          studentId,
          reason: `Thư mục '${sessionDraft.localFolderPath}' đang bị gán trùng cho nhiều học viên (${folderOwnersAtSession.join(", ")}).`,
        });
        continue;
      }

      const rawTitle = (sessionDraft.projectTitle || "").trim();
      const baseTitle = stripSpckSessionSuffix(rawTitle);
      if (!baseTitle) {
        skipped.push({
          studentId,
          reason: "Tiêu đề sản phẩm* không được để trống.",
        });
        continue;
      }
      const formattedTitle = formatSpckSessionTitle(
        baseTitle,
        sessionNumber,
        student.fullName
      );
      const titleValidation = validateSpckTitleLength(formattedTitle, sessionNumber);
      if (!titleValidation.valid) {
        skipped.push({
          studentId,
          reason: titleValidation.reason || "Tiêu đề sản phẩm không hợp lệ.",
        });
        continue;
      }

      const comment = (sessionDraft.teacherComment || "").trim();
      if (!comment) {
        skipped.push({
          studentId,
          reason: "Bình luận của giáo viên* không được để trống.",
        });
        continue;
      }

      if (!sessionDraft.thumbnailPath || !sessionDraft.thumbnailPath.trim()) {
        skipped.push({
          studentId,
          reason: "Ảnh đại diện sản phẩm (Thumbnail*) không được để trống.",
        });
        continue;
      }

      let screenshots: string[] = [];
      let attachments: string[] = [];
      let youtubeUrls: string[] = [];
      let relatedLinks: Array<{ name?: string; url?: string }> = [];
      try {
        const ps = JSON.parse(sessionDraft.screenshotsJson || "[]");
        if (Array.isArray(ps)) screenshots = ps;
      } catch {}
      try {
        const pa = JSON.parse(sessionDraft.attachmentsJson || "[]");
        if (Array.isArray(pa)) attachments = pa;
      } catch {}
      try {
        const py = JSON.parse(sessionDraft.youtubeUrlsJson || "[]");
        if (Array.isArray(py)) youtubeUrls = py;
      } catch {}
      try {
        const pr = JSON.parse(sessionDraft.relatedLinksJson || "[]");
        if (Array.isArray(pr)) relatedLinks = pr;
      } catch {}

      // [F02/H06] Verify live SHA-256 bytes of thumbnail, screenshots, and attachments against
      // the hashes captured when the teacher viewed the row. NEVER silently replace missing
      // app-shots or approve bytes that changed in-place on disk!
      const { provided: hasExplicitReviewedFileHashes, hashes: reviewedFileHashes } =
        extractReviewedFileHashes(rev);
      if (hasExplicitReviewedFileHashes) {
        const fileHashMismatchErr = verifyReviewedFileHashesOnDisk(reviewedFileHashes, {
          thumbnailPath: sessionDraft.thumbnailPath,
          screenshots,
          attachments,
        });
        if (fileHashMismatchErr) {
          if (isolatePerStudent) {
            skipped.push({ studentId, reason: fileHashMismatchErr });
            continue;
          }
          return NextResponse.json(
            {
              success: false,
              conflict: true,
              error: fileHashMismatchErr,
            },
            { status: 409 }
          );
        }
      }

      const isDefaultLogoOnly = String(sessionDraft.thumbnailPath || "")
        .toLowerCase()
        .includes("default-spck-thumbnail");
      if (
        isLegoRoboticsClassCode(classId) &&
        isDefaultLogoOnly &&
        screenshots.length === 0 &&
        attachments.length === 0 &&
        youtubeUrls.length === 0 &&
        relatedLinks.length === 0
      ) {
        skipped.push({
          studentId,
          reason:
            "Lớp LEGO yêu cầu ít nhất 1 ảnh chụp mô hình/học viên (không thể duyệt thư mục rỗng chỉ có logo mặc định).",
        });
        continue;
      }

      const limitCheck = validateSpckResourceLimits({
        screenshots,
        attachments,
        youtubeUrls,
        relatedLinks,
      });
      if (!limitCheck.valid) {
        skipped.push({
          studentId,
          reason:
            limitCheck.reason ||
            "Số lượng ảnh/tài liệu/link vượt quá giới hạn cho phép của LMS.",
        });
        continue;
      }

      let resourceError = "";
      for (const yt of youtubeUrls) {
        const ytCheck = validateSpckYoutubeUrl(String(yt || ""));
        if (!ytCheck.valid) {
          resourceError = ytCheck.reason || "Đường dẫn YouTube không hợp lệ.";
          break;
        }
      }
      if (!resourceError) {
        for (const rel of relatedLinks) {
          const relCheck = validateSpckRelatedUrl(String(rel?.url || ""));
          if (!relCheck.valid) {
            resourceError = relCheck.reason || "Đường dẫn liên quan không hợp lệ.";
            break;
          }
        }
      }
      if (!resourceError) {
        try {
          const safeThumb = assertPathAllowed(sessionDraft.thumbnailPath);
          const thumbExt = path.extname(safeThumb).toLowerCase();
          if (!ALLOWED_IMAGE_EXTENSIONS.has(thumbExt) || !fs.existsSync(safeThumb)) {
            resourceError = `File ảnh Thumbnail '${sessionDraft.thumbnailPath}' không hợp lệ.`;
          } else {
            const mediaCheck = parseMediaBuffer(
              fs.readFileSync(safeThumb),
              path.basename(safeThumb),
              thumbExt
            );
            if (!mediaCheck.success) {
              resourceError = `File ảnh Thumbnail bị lỗi cấu trúc: ${mediaCheck.errorReason}`;
            }
          }
        } catch (err) {
          resourceError = err instanceof Error ? err.message : String(err);
        }
      }
      if (!resourceError) {
        for (const imgPath of screenshots) {
          try {
            const safeImg = assertPathAllowed(String(imgPath || ""));
            const imgExt = path.extname(safeImg).toLowerCase();
            if (!ALLOWED_IMAGE_EXTENSIONS.has(imgExt) || !fs.existsSync(safeImg)) {
              resourceError = `File ảnh sản phẩm '${imgPath}' không hợp lệ.`;
              break;
            }
            const mediaCheck = parseMediaBuffer(
              fs.readFileSync(safeImg),
              path.basename(safeImg),
              imgExt
            );
            if (!mediaCheck.success) {
              resourceError = `File ảnh sản phẩm '${path.basename(safeImg)}' bị lỗi cấu trúc: ${mediaCheck.errorReason}`;
              break;
            }
          } catch (err) {
            resourceError = err instanceof Error ? err.message : String(err);
            break;
          }
        }
      }
      if (!resourceError) {
        for (const attPath of attachments) {
          try {
            const attCheck = validateSpckAttachmentFile(String(attPath || ""));
            if (!attCheck.valid) {
              resourceError = attCheck.reason || `Tài liệu đính kèm '${attPath}' không hợp lệ.`;
              break;
            }
          } catch (err) {
            resourceError = err instanceof Error ? err.message : String(err);
            break;
          }
        }
      }

      if (resourceError) {
        skipped.push({
          studentId,
          reason: resourceError,
        });
        continue;
      }

      // [H06] Fail closed with HTTP 409 (0 DB writes) whenever reviewedFileHashes is omitted
      // and any non-default student file exists (preserving the MindX default logo exemption
      // and keeping missing-file requests above at HTTP 400).
      if (!hasExplicitReviewedFileHashes) {
        const missingFileHashErr = verifyReviewedFileHashesOnDisk(reviewedFileHashes, {
          thumbnailPath: sessionDraft.thumbnailPath,
          screenshots,
          attachments,
        });
        if (missingFileHashErr) {
          if (isolatePerStudent) {
            skipped.push({ studentId, reason: missingFileHashErr });
            continue;
          }
          return NextResponse.json(
            {
              success: false,
              conflict: true,
              error: missingFileHashErr,
            },
            { status: 409 }
          );
        }
      }

      pendingApprovals.push({
        studentId,
        studentFullName: student.fullName,
        expectedVersion: sessionDraft.draftVersion,
        expectedFolderKey: normFolder,
        localFolderPath: sessionDraft.localFolderPath,
        formattedTitle,
        baseTitle,
        thumbnailPath: sessionDraft.thumbnailPath,
        screenshots,
        attachments,
        reviewedFileHashes,
        needsLegacySyncFromUpload,
        legacySyncSnapshot,
      });
    }

    if (pendingApprovals.length > 0) {
      const db = getDb();
      let conflictErr: string | null = null;
      const TX_CONFLICT_SENTINEL = "__SPCK_APPROVE_TX_CONFLICT__";
      const txApprovedIds: string[] = [];

      try {
        runImmediateTransaction(db, () => {
          for (const absentSid of absentStudentsToClear) {
            spckSessionRepo.clearAbsentStudentSessionFailure(
              classId,
              absentSid,
              sessionNumber
            );
          }

          for (const item of pendingApprovals) {
            const liveStudent = studentRepo.findOne(item.studentId, classId);
            if (!liveStudent) {
              const cMsg = `[Stale Conflict] Học viên '${item.studentId}' không còn tồn tại trong lớp '${classId}'.`;
              if (isolatePerStudent) {
                skipped.push({ studentId: item.studentId, reason: cMsg });
                continue;
              }
              conflictErr = cMsg;
              throw new Error(TX_CONFLICT_SENTINEL);
            }

            const liveFileHashErr = verifyReviewedFileHashesOnDisk(
              item.reviewedFileHashes,
              {
                thumbnailPath: item.thumbnailPath,
                screenshots: item.screenshots,
                attachments: item.attachments,
              }
            );
            if (liveFileHashErr) {
              if (isolatePerStudent) {
                skipped.push({ studentId: item.studentId, reason: liveFileHashErr });
                continue;
              }
              conflictErr = liveFileHashErr;
              throw new Error(TX_CONFLICT_SENTINEL);
            }

            const liveOwners = findSpckFolderOwnersAtSession(
              classId,
              sessionNumber,
              item.localFolderPath
            );
            if (liveOwners.some((oid) => oid !== item.studentId)) {
              const cMsg = `[Stale Conflict] Thư mục '${item.localFolderPath}' đang bị gán trùng cho nhiều học viên (${liveOwners.join(", ")}).`;
              if (isolatePerStudent) {
                skipped.push({ studentId: item.studentId, reason: cMsg });
                continue;
              }
              conflictErr = cMsg;
              throw new Error(TX_CONFLICT_SENTINEL);
            }

            let effectiveExpectedVersion = item.expectedVersion;
            if (item.needsLegacySyncFromUpload && item.legacySyncSnapshot) {
              const liveUpload = spckUploadRepo.findOne(classId, item.studentId);
              if (
                !liveUpload ||
                normalizeSpckFolderKey(liveUpload.localFolderPath) !== item.expectedFolderKey
              ) {
                const cMsg = `[Stale Conflict] Dữ liệu SPCK của học viên '${item.studentId}' đã thay đổi trong lúc duyệt.`;
                if (isolatePerStudent) {
                  skipped.push({ studentId: item.studentId, reason: cMsg });
                  continue;
                }
                conflictErr = cMsg;
                throw new Error(TX_CONFLICT_SENTINEL);
              }
              const synced = spckSessionRepo.saveSessionDraft({
                classId,
                studentId: item.studentId,
                sessionNumber,
                ...item.legacySyncSnapshot,
              });
              if (synced.conflict) {
                const cMsg = `[Stale Conflict] Bản nháp của học viên '${item.studentId}' đã thay đổi trong lúc duyệt.`;
                if (isolatePerStudent) {
                  skipped.push({ studentId: item.studentId, reason: cMsg });
                  continue;
                }
                conflictErr = cMsg;
                throw new Error(TX_CONFLICT_SENTINEL);
              }
              effectiveExpectedVersion = synced.record.draftVersion;
            } else {
              const existingCur = spckSessionRepo.findOne(
                classId,
                item.studentId,
                sessionNumber
              );
              const curDraft =
                existingCur ||
                spckSessionRepo.peekOrBuildSessionDraftReadOnly(
                  classId,
                  item.studentId,
                  sessionNumber,
                  item.studentFullName
                );
              if (
                Number(curDraft.draftVersion) !== Number(effectiveExpectedVersion) ||
                normalizeSpckFolderKey(curDraft.localFolderPath) !== item.expectedFolderKey
              ) {
                const cMsg = `[Stale Conflict] Bản nháp của học viên '${item.studentId}' đã thay đổi trong lúc duyệt.`;
                if (isolatePerStudent) {
                  skipped.push({ studentId: item.studentId, reason: cMsg });
                  continue;
                }
                conflictErr = cMsg;
                throw new Error(TX_CONFLICT_SENTINEL);
              }
              const persistedCur = spckSessionRepo.getOrInitSessionDraft(
                classId,
                item.studentId,
                sessionNumber,
                item.studentFullName
              );
              if (persistedCur.projectTitle !== item.formattedTitle) {
                const updated = spckSessionRepo.saveSessionDraft({
                  classId,
                  studentId: item.studentId,
                  sessionNumber,
                  expectedVersion: effectiveExpectedVersion,
                  projectTitle: item.formattedTitle,
                });
                if (updated.conflict) {
                  const cMsg = `[Stale Conflict] Bản nháp của học viên '${item.studentId}' đã thay đổi trong lúc duyệt.`;
                  if (isolatePerStudent) {
                    skipped.push({ studentId: item.studentId, reason: cMsg });
                    continue;
                  }
                  conflictErr = cMsg;
                  throw new Error(TX_CONFLICT_SENTINEL);
                }
                effectiveExpectedVersion = updated.record.draftVersion;
              }
            }

            const appRes = spckSessionRepo.approveSessionDraft(
              classId,
              item.studentId,
              sessionNumber,
              effectiveExpectedVersion
            );
            if (!appRes.success || appRes.conflict) {
              const cMsg =
                appRes.reason ||
                `[Stale Conflict] Bản nháp của học viên '${item.studentId}' đã thay đổi trong lúc duyệt.`;
              if (isolatePerStudent) {
                skipped.push({ studentId: item.studentId, reason: cMsg });
                continue;
              }
              conflictErr = cMsg;
              throw new Error(TX_CONFLICT_SENTINEL);
            }
            txApprovedIds.push(item.studentId);
          }
        });
      } catch (txErr) {
        if (
          !(txErr instanceof Error && txErr.message === TX_CONFLICT_SENTINEL)
        ) {
          throw txErr;
        }
      }

      if (conflictErr) {
        return NextResponse.json(
          {
            success: false,
            conflict: true,
            error: conflictErr,
          },
          { status: 409 }
        );
      }
      approvedStudentIds.push(...txApprovedIds);
    }

    const updatedRecords = buildEnrichedClassSpckRecords(classId, sessionNumber);

    if (approvedStudentIds.length === 0 && skipped.length > 0) {
      return NextResponse.json(
        {
          success: false,
          error: skipped[0].reason,
          approvedStudentIds,
          skipped,
          records: updatedRecords,
        },
        { status: 400 }
      );
    }

    return NextResponse.json({
      success: true,
      sessionNumber,
      approvedCount: approvedStudentIds.length,
      approvedStudentIds,
      skipped,
      records: updatedRecords,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const isClientErr =
      message.includes("Buổi nộp SPCK") ||
      message.includes("không tồn tại trong danh sách buổi học") ||
      message.includes("Thiếu mã lớp");
    return NextResponse.json(
      {
        success: false,
        error: message,
      },
      { status: isClientErr ? 400 : 500 }
    );
  }
}
