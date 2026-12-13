import fs from "node:fs";
import path from "node:path";
import { NextResponse } from "next/server";
import {
  assertClassHasSpckSession,
  canonicalizeSpckFolderPath,
  formatSpckSessionTitle,
  getDb,
  normalizeSpckFolderKey,
  spckSessionRepo,
  spckUploadRepo,
  stripSpckSessionSuffix,
  studentRepo,
  validateSpckTitleLength,
} from "@/lib/db/sqlite";
import {
  sanitizeSpckTitle,
  validateSpckResourceLimits,
} from "@/lib/local-files/spck-scanner";
import { resolveValidAppShotResources } from "@/lib/local-files/spck-app-screenshotter";
import { validateLocalRequest } from "@/lib/security/local-guard";
import { assertPathAllowed } from "@/lib/security/path-allowlist";
import { studentPortalManager } from "@/lib/student-portal/student-portal-server";
import { buildEnrichedClassSpckRecords } from "@/lib/spck/spck-list-helpers";

const latestSessionDraftByStudent = new Map<
  string,
  { clientSessionId: string; seq: number; lastSavedVersion?: number }
>();

function isPathInsideDirectory(rawFilePath: string, rawDirPath: string): boolean {
  const fileTrimmed = String(rawFilePath || "").trim();
  const dirTrimmed = String(rawDirPath || "").trim();
  if (!fileTrimmed || !dirTrimmed) return false;
  try {
    const resolvedDir = path.resolve(dirTrimmed);
    const resolvedFile = path.resolve(fileTrimmed);
    const realDir = fs.existsSync(resolvedDir) ? fs.realpathSync(resolvedDir) : resolvedDir;
    const realFile = fs.existsSync(resolvedFile) ? fs.realpathSync(resolvedFile) : resolvedFile;
    const normDir = process.platform === "win32" ? realDir.toLowerCase() : realDir;
    const normFile = process.platform === "win32" ? realFile.toLowerCase() : realFile;
    return (
      normFile === normDir ||
      normFile.startsWith(normDir + path.sep) ||
      normFile.startsWith(normDir + "/") ||
      normFile.startsWith(normDir + "\\")
    );
  } catch {
    return false;
  }
}

function normalizeSpckUrlForCompare(raw: unknown): string {
  const trimmed = String(raw || "").trim();
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    parsed.hostname = parsed.hostname.toLowerCase();
    return parsed.toString().replace(/\/+$/, "");
  } catch {
    return trimmed.replace(/\/+$/, "").toLowerCase();
  }
}

function parseStringArraySafe(raw?: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((x): x is string => typeof x === "string")
      : [];
  } catch {
    return [];
  }
}

function parseRelatedLinksSafe(
  raw?: string | null
): Array<{ name: string; url: string; category?: string }> {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export async function POST(req: Request) {
  const guard = validateLocalRequest(req);
  if (guard) return guard;

  try {
    const body = await req.json();
    const classId = String(body?.classId || "").trim().toUpperCase();
    const studentId = String(body?.studentId || "").trim();

    if (!classId || !studentId) {
      return NextResponse.json(
        {
          success: false,
          error: "Thiếu classId hoặc studentId khi lưu nháp SPCK.",
        },
        { status: 400 }
      );
    }

    const stageInfo = assertClassHasSpckSession(classId, body?.sessionNumber);
    const sessionNumber = stageInfo.sessionNumber;

    const student = studentRepo.findOne(studentId, classId);
    if (!student) {
      return NextResponse.json(
        {
          success: false,
          error: `Học viên '${studentId}' không thuộc lớp '${classId}'.`,
        },
        { status: 400 }
      );
    }

    const expectedVersion =
      typeof body?.expectedVersion === "number" && Number.isFinite(body.expectedVersion)
        ? Math.floor(body.expectedVersion)
        : undefined;

    if (String(body?.action || "").trim() === "sync_latest_resources") {
      const syncRes = spckSessionRepo.syncLatestSharedResourcesToSessionDraft(
        classId,
        studentId,
        sessionNumber,
        expectedVersion
      );
      if (syncRes.conflict) {
        return NextResponse.json(
          {
            success: false,
            conflict: true,
            error: `[Stale Conflict] Bản nháp Buổi ${sessionNumber} của học viên '${studentId}' đã thay đổi trên phiên khác. Vui lòng tải lại trước khi đồng bộ tài nguyên.`,
            currentDraftVersion: syncRes.record.draftVersion,
          },
          { status: 409 }
        );
      }
      const enrichedList = buildEnrichedClassSpckRecords(classId, sessionNumber);
      const enrichedRecord = enrichedList.find((r) => r.studentId === studentId);
      return NextResponse.json({
        success: true,
        record: enrichedRecord || spckUploadRepo.findOne(classId, studentId),
        sessionDraft: syncRes.record,
      });
    }

    const existing = spckUploadRepo.findOne(classId, studentId);
    const existingSessionDraft = spckSessionRepo.findOne(
      classId,
      studentId,
      sessionNumber
    );
    const currentDraftVersion = existingSessionDraft?.draftVersion ?? 1;

    const incomingSeq =
      typeof body.draftSeq === "number" && Number.isFinite(body.draftSeq)
        ? Math.floor(body.draftSeq)
        : null;
    const clientSessionId =
      typeof body.clientSessionId === "string" ? body.clientSessionId.trim() : "";
    const currentSeq = existing?.draftSeq ?? 0;
    const studentSessionKey = `${classId}::${studentId}::${sessionNumber}`;
    const prevSession = latestSessionDraftByStudent.get(studentSessionKey);

    if (clientSessionId && incomingSeq !== null) {
      if (
        prevSession &&
        prevSession.clientSessionId === clientSessionId &&
        incomingSeq < prevSession.seq
      ) {
        return NextResponse.json({
          success: true,
          staleIgnored: true,
          record: existing,
        });
      }
    } else if (existing && incomingSeq !== null && incomingSeq < currentSeq) {
      return NextResponse.json({
        success: true,
        staleIgnored: true,
        record: existing,
      });
    }

    const isRapidSameClientSequentialSave = Boolean(
      clientSessionId &&
        incomingSeq !== null &&
        prevSession &&
        prevSession.clientSessionId === clientSessionId &&
        incomingSeq > prevSession.seq &&
        prevSession.lastSavedVersion === currentDraftVersion &&
        expectedVersion !== undefined &&
        expectedVersion < currentDraftVersion
    );

    const effectiveExpectedVersion = isRapidSameClientSequentialSave
      ? currentDraftVersion
      : expectedVersion;

    if (
      effectiveExpectedVersion !== undefined &&
      Number.isFinite(effectiveExpectedVersion) &&
      effectiveExpectedVersion !== currentDraftVersion
    ) {
      const latestEnriched =
        buildEnrichedClassSpckRecords(classId, sessionNumber).find(
          (r) => r.studentId === studentId
        ) || existing;
      return NextResponse.json(
        {
          success: false,
          conflict: true,
          error: `[Stale Conflict] Bản nháp Buổi ${sessionNumber} của học viên '${studentId}' đã được cập nhật ở tab/tác vụ khác (version hiện tại: ${currentDraftVersion}). Vui lòng tải lại trước khi lưu.`,
          currentDraftVersion,
          currentSessionDraft: existingSessionDraft ?? null,
          currentRecord: latestEnriched,
        },
        { status: 409 }
      );
    }

    const prevRawFolderPath = String(
      existingSessionDraft?.localFolderPath || existing?.localFolderPath || ""
    ).trim();
    const prevCanonicalFolderPath = prevRawFolderPath
      ? canonicalizeSpckFolderPath(prevRawFolderPath)
      : "";
    const prevFolderKey = normalizeSpckFolderKey(prevCanonicalFolderPath);

    const rawFolderPath =
      body.localFolderPath !== undefined
        ? String(body.localFolderPath || "").trim()
        : existingSessionDraft?.localFolderPath || existing?.localFolderPath || "";
    const localFolderPath = rawFolderPath ? canonicalizeSpckFolderPath(rawFolderPath) : "";
    const folderKey = normalizeSpckFolderKey(localFolderPath);
    const folderChanged = Boolean(
      body.localFolderPath !== undefined && prevFolderKey && folderKey !== prevFolderKey
    );
    const shouldStripOldFolderFiles = Boolean(
      folderChanged &&
        prevCanonicalFolderPath &&
        (!localFolderPath || !isPathInsideDirectory(localFolderPath, prevCanonicalFolderPath))
    );
    const keepExistingLinksOnFolderChange =
      body?.keepExistingLinksOnFolderChange === true;
    const existingMatchesPrevFolder = Boolean(
      existing &&
        prevFolderKey &&
        normalizeSpckFolderKey(existing.localFolderPath) === prevFolderKey
    );
    const prevYoutubeUrlSet = new Set<string>(
      folderChanged && !keepExistingLinksOnFolderChange
        ? [
            ...parseStringArraySafe(existingSessionDraft?.youtubeUrlsJson),
            ...(existingMatchesPrevFolder
              ? parseStringArraySafe(existing?.youtubeUrlsJson)
              : []),
          ]
            .map(normalizeSpckUrlForCompare)
            .filter(Boolean)
        : []
    );
    const prevRelatedUrlSet = new Set<string>(
      folderChanged && !keepExistingLinksOnFolderChange
        ? [
            ...parseRelatedLinksSafe(existingSessionDraft?.relatedLinksJson),
            ...(existingMatchesPrevFolder
              ? parseRelatedLinksSafe(existing?.relatedLinksJson)
              : []),
          ]
            .map((l) => normalizeSpckUrlForCompare(l?.url))
            .filter(Boolean)
        : []
    );

    const hasPendingPortalConfirmation = studentPortalManager.hasUnconfirmedSubmission(
      classId,
      studentId,
      localFolderPath
    );
    const explicitTeacherConfirmation =
      body.confirmTeacherAssignment === true && Boolean(body.isConfirmedByTeacher);

    const isConfirmedByTeacher = hasPendingPortalConfirmation
      ? explicitTeacherConfirmation
        ? 1
        : 0
      : body.isConfirmedByTeacher !== undefined
      ? body.isConfirmedByTeacher
        ? 1
        : 0
      : existingSessionDraft?.isConfirmedByTeacher ?? existing?.isConfirmedByTeacher ?? 0;

    const rawTitleInput =
      body.projectTitle !== undefined
        ? String(body.projectTitle || "")
        : existingSessionDraft?.projectTitle ||
          existing?.baseProjectTitle ||
          existing?.projectTitle ||
          `SPCK ${student.fullName}`;
    const baseProjectTitle = sanitizeSpckTitle(
      stripSpckSessionSuffix(rawTitleInput),
      student.fullName
    );
    const projectTitle = formatSpckSessionTitle(
      baseProjectTitle,
      sessionNumber,
      student.fullName
    );
    const titleLengthCheck = validateSpckTitleLength(projectTitle, sessionNumber);
    if (!titleLengthCheck.valid) {
      return NextResponse.json(
        {
          success: false,
          error: titleLengthCheck.reason || `Tiêu đề dự án vượt quá giới hạn 100 ký tự (${projectTitle.length}/100).`,
        },
        { status: 400 }
      );
    }

    const rawFallbackThumb = folderChanged
      ? ""
      : existingSessionDraft?.thumbnailPath || existing?.thumbnailPath || "";
    const rawCandidateThumbnailPath =
      body.thumbnailPath !== undefined
        ? String(body.thumbnailPath || "").trim()
        : rawFallbackThumb && fs.existsSync(rawFallbackThumb)
        ? rawFallbackThumb
        : "";
    const candidateThumbnailPath =
      shouldStripOldFolderFiles &&
      rawCandidateThumbnailPath &&
      isPathInsideDirectory(rawCandidateThumbnailPath, prevCanonicalFolderPath)
        ? ""
        : rawCandidateThumbnailPath;
    if (candidateThumbnailPath) {
      assertPathAllowed(candidateThumbnailPath);
    }

    const candidateScreenshots: string[] = (
      Array.isArray(body.screenshots)
        ? body.screenshots.map((p: string) => assertPathAllowed(String(p)))
        : folderChanged
        ? []
        : (
            existingSessionDraft?.screenshotsJson
              ? JSON.parse(existingSessionDraft.screenshotsJson)
              : existing?.screenshotsJson
              ? JSON.parse(existing.screenshotsJson)
              : []
          ).filter((p: unknown) => typeof p === "string" && p.trim() && fs.existsSync(p))
    ).filter(
      (p: string) =>
        !shouldStripOldFolderFiles || !isPathInsideDirectory(p, prevCanonicalFolderPath)
    );

    const existingDbScreens: string[] = folderChanged
      ? []
      : (() => {
          try {
            const p = existing?.screenshotsJson ? JSON.parse(existing.screenshotsJson) : [];
            return Array.isArray(p) ? p : [];
          } catch {
            return [];
          }
        })();

    const healedAppShots = resolveValidAppShotResources({
      localFolderPath: folderChanged
        ? localFolderPath
        : localFolderPath || existingSessionDraft?.localFolderPath || existing?.localFolderPath,
      thumbnailPath: candidateThumbnailPath,
      screenshots: candidateScreenshots,
      fallbackThumbnailPath: folderChanged
        ? ""
        : existing?.thumbnailPath || existingSessionDraft?.thumbnailPath,
      fallbackScreenshots: existingDbScreens,
    });
    const thumbnailPath = healedAppShots.thumbnailPath;
    const rawScreenshots = healedAppShots.screenshots;

    const rawAttachments: string[] = (
      Array.isArray(body.attachments)
        ? body.attachments.map((p: string) => assertPathAllowed(String(p)))
        : folderChanged
        ? []
        : (
            existingSessionDraft?.attachmentsJson
              ? JSON.parse(existingSessionDraft.attachmentsJson)
              : existing?.attachmentsJson
              ? JSON.parse(existing.attachmentsJson)
              : []
          ).filter((p: unknown) => typeof p === "string" && p.trim() && fs.existsSync(p))
    ).filter(
      (p: string) =>
        !shouldStripOldFolderFiles || !isPathInsideDirectory(p, prevCanonicalFolderPath)
    );

    const rawYoutubeUrls: string[] = Array.isArray(body.youtubeUrls)
      ? body.youtubeUrls
          .map((u: string) => String(u || "").trim())
          .filter(
            (u: string) =>
              Boolean(u) &&
              (!folderChanged ||
                keepExistingLinksOnFolderChange ||
                !prevYoutubeUrlSet.has(normalizeSpckUrlForCompare(u)))
          )
      : folderChanged && !keepExistingLinksOnFolderChange
      ? []
      : existingSessionDraft?.youtubeUrlsJson
      ? parseStringArraySafe(existingSessionDraft.youtubeUrlsJson)
      : existing?.youtubeUrlsJson
      ? parseStringArraySafe(existing.youtubeUrlsJson)
      : [];

    const rawRelatedLinks: Array<{ name: string; url: string; category?: string }> =
      Array.isArray(body.relatedLinks)
        ? body.relatedLinks
            .map((l: any) => ({
              name: String(l?.name || "Link sản phẩm").trim().slice(0, 80),
              url: String(l?.url || "").trim(),
            }))
            .filter(
              (l: { name: string; url: string }) =>
                Boolean(l.url) &&
                (!folderChanged ||
                  keepExistingLinksOnFolderChange ||
                  !prevRelatedUrlSet.has(normalizeSpckUrlForCompare(l.url)))
            )
        : folderChanged && !keepExistingLinksOnFolderChange
        ? []
        : existingSessionDraft?.relatedLinksJson
        ? parseRelatedLinksSafe(existingSessionDraft.relatedLinksJson)
        : existing?.relatedLinksJson
        ? parseRelatedLinksSafe(existing.relatedLinksJson)
        : [];

    const limitCheck = validateSpckResourceLimits({
      screenshots: rawScreenshots,
      attachments: rawAttachments,
      youtubeUrls: rawYoutubeUrls,
      relatedLinks: rawRelatedLinks,
    });
    if (!limitCheck.valid) {
      return NextResponse.json(
        {
          success: false,
          error: limitCheck.reason,
        },
        { status: 400 }
      );
    }

    const teacherComment =
      body.teacherComment !== undefined
        ? String(body.teacherComment ?? "")
        : existingSessionDraft
        ? existingSessionDraft.teacherComment ?? ""
        : undefined;

    const teacherNote =
      body.teacherNote !== undefined
        ? String(body.teacherNote ?? "")
        : existingSessionDraft
        ? existingSessionDraft.teacherNote ?? ""
        : undefined;

    const quickTagsJson = Array.isArray(body.quickTags)
      ? JSON.stringify(body.quickTags)
      : typeof body.quickTagsJson === "string"
      ? body.quickTagsJson
      : existingSessionDraft
      ? existingSessionDraft.quickTagsJson ?? "[]"
      : undefined;

    const matchScore =
      typeof body.matchScore === "number"
        ? body.matchScore
        : existing?.matchScore ?? 0.0;

    const nextDraftSeq =
      incomingSeq !== null
        ? Math.max(incomingSeq, clientSessionId ? currentSeq + 1 : currentSeq)
        : currentSeq + 1;

    const db = getDb();
    let sessionConflict = false;
    let savedSessionRow = existingSessionDraft;
    let txConflictPayload: Record<string, unknown> | null = null;
    let duplicateBindingToReassign: string | null = null;

    const runSaveDraftTx = db.transaction(() => {
      // P1.1: Atomic multi-owner conflict detection + explicit reassignment + source-owner version CAS
      // inside BEGIN IMMEDIATE (ZERO comment-text regex heuristics!).
      if (folderKey) {
        const uploadOwners = db
          .prepare(
            `SELECT studentId, localFolderPath, draftSeq
             FROM spck_uploads
             WHERE classId = ? AND studentId != ? AND TRIM(COALESCE(localFolderPath, '')) != ''`
          )
          .all(classId, studentId) as Array<{
          studentId: string;
          localFolderPath: string;
          draftSeq?: number;
        }>;
        const sessionOwners = db
          .prepare(
            `SELECT studentId, localFolderPath, draftVersion
             FROM spck_session_submissions
             WHERE classId = ? AND studentId != ? AND sessionNumber = ? AND TRIM(COALESCE(localFolderPath, '')) != ''`
          )
          .all(classId, studentId, sessionNumber) as Array<{
          studentId: string;
          localFolderPath: string;
          draftVersion?: number;
        }>;

        const conflictingSet = new Set<string>();
        for (const u of uploadOwners) {
          if (normalizeSpckFolderKey(u.localFolderPath) === folderKey) {
            conflictingSet.add(u.studentId);
          }
        }
        for (const s of sessionOwners) {
          if (normalizeSpckFolderKey(s.localFolderPath) === folderKey) {
            conflictingSet.add(s.studentId);
          }
        }
        const conflictingStudentIds = Array.from(conflictingSet).sort();

        if (conflictingStudentIds.length >= 2) {
          txConflictPayload = {
            success: false,
            conflict: true,
            conflictReason: "MULTI_OWNER_FOLDER_CONFLICT",
            conflictingStudentIds,
            error: `Thư mục '${localFolderPath}' đang bị gắn trùng cho ${conflictingStudentIds.length} học viên (${conflictingStudentIds.join(", ")}). Không thể lưu hoặc chuyển học viên trước khi tách thư mục xung đột.`,
          };
          throw new Error("__SPCK_SAVE_DRAFT_TX_CONFLICT__");
        }

        if (conflictingStudentIds.length === 1) {
          const singleOwnerId = conflictingStudentIds[0];
          const requestedReassignFrom = String(body.reassignFromStudentId || "").trim();
          const isExplicitReassignRequest =
            Boolean(body.isConfirmedByTeacher) &&
            body.reassignFolder === true &&
            requestedReassignFrom === singleOwnerId;

          const sourceSessionRow = db
            .prepare(
              `SELECT draftVersion
               FROM spck_session_submissions
               WHERE classId = ? AND studentId = ? AND sessionNumber = ?`
            )
            .get(classId, singleOwnerId, sessionNumber) as
            | { draftVersion?: number }
            | undefined;
          const sourceUploadRow = db
            .prepare(
              `SELECT draftSeq
               FROM spck_uploads
               WHERE classId = ? AND studentId = ?`
            )
            .get(classId, singleOwnerId) as { draftSeq?: number } | undefined;

          const currentSourceVersion =
            typeof sourceSessionRow?.draftVersion === "number" &&
            Number.isFinite(sourceSessionRow.draftVersion)
              ? Math.floor(sourceSessionRow.draftVersion)
              : typeof sourceUploadRow?.draftSeq === "number" &&
                Number.isFinite(sourceUploadRow.draftSeq)
              ? Math.floor(sourceUploadRow.draftSeq)
              : 0;

          if (!isExplicitReassignRequest) {
            txConflictPayload = {
              success: false,
              conflict: true,
              conflictReason: "FOLDER_CONFLICT",
              conflictingStudentIds: [singleOwnerId],
              currentSourceVersion,
              error: `Thư mục '${localFolderPath}' đã được ghép với học viên '${singleOwnerId}'. Không thể ghép trùng 1 thư mục cho 2 học viên (cần xác nhận chuyển thư mục tường minh).`,
            };
            throw new Error("__SPCK_SAVE_DRAFT_TX_CONFLICT__");
          }

          const rawSourceExpVer = body?.reassignFromExpectedVersion;
          const minAllowedSourceVer = sourceSessionRow ? 1 : 0;
          const isValidSourceVersion =
            typeof rawSourceExpVer === "number" &&
            Number.isInteger(rawSourceExpVer) &&
            rawSourceExpVer >= minAllowedSourceVer &&
            rawSourceExpVer === currentSourceVersion;

          if (!isValidSourceVersion) {
            txConflictPayload = {
              success: false,
              conflict: true,
              conflictReason: "REASSIGN_SOURCE_VERSION_CONFLICT",
              conflictingStudentIds: [singleOwnerId],
              currentSourceVersion,
              error: `[Stale Conflict] Phiên bản của học viên nguồn '${singleOwnerId}' đã thay đổi hoặc thiếu reassignFromExpectedVersion (hiện tại: ${currentSourceVersion}). Vui lòng tải lại trước khi chuyển thư mục.`,
            };
            throw new Error("__SPCK_SAVE_DRAFT_TX_CONFLICT__");
          }

          duplicateBindingToReassign = singleOwnerId;
        }
      }

      const saveDraftRes = spckSessionRepo.saveSessionDraft({
        classId,
        studentId,
        sessionNumber,
        expectedVersion: effectiveExpectedVersion,
        localFolderPath,
        isConfirmedByTeacher,
        projectTitle,
        thumbnailPath,
        screenshotsJson: JSON.stringify(rawScreenshots),
        attachmentsJson: JSON.stringify(rawAttachments),
        youtubeUrlsJson: JSON.stringify(rawYoutubeUrls),
        relatedLinksJson: JSON.stringify(rawRelatedLinks),
        teacherNote,
        quickTagsJson,
        teacherComment,
        updateSharedPool: false,
      });

      if (saveDraftRes.conflict) {
        sessionConflict = true;
        savedSessionRow = saveDraftRes.record;
        throw new Error("__SPCK_SAVE_DRAFT_VERSION_CONFLICT__");
      }

      if (duplicateBindingToReassign) {
        // P1.2 + T16 + A7: Session-scoped detachment!
        // ONLY scrub spck_uploads / spck_session_submissions rows whose OWN localFolderPath matches
        // the transferred folderKey. Independent sessions (e.g. Session 12/13 on another folder)
        // stay 100% untouched, and verified history (lastVerifiedAt / lastVerifiedLmsWorkId) is preserved.
        const ownerUploadRow = db
          .prepare(
            `SELECT localFolderPath
             FROM spck_uploads
             WHERE classId = ? AND studentId = ?`
          )
          .get(classId, duplicateBindingToReassign) as
          | { localFolderPath?: string }
          | undefined;

        if (
          ownerUploadRow &&
          normalizeSpckFolderKey(ownerUploadRow.localFolderPath) === folderKey
        ) {
          db.prepare(
            `UPDATE spck_uploads
             SET localFolderPath = '',
                 thumbnailPath = '',
                 screenshotsJson = '[]',
                 attachmentsJson = '[]',
                 youtubeUrlsJson = '[]',
                 relatedLinksJson = '[]',
                 matchScore = 0,
                 isConfirmedByTeacher = 0,
                 status = 'WAITING_APPROVAL',
                 contentHash = '',
                 approvedSessionNumber = NULL,
                 draftSeq = COALESCE(draftSeq, 0) + 1,
                 updatedAt = CURRENT_TIMESTAMP
             WHERE classId = ? AND studentId = ?`
          ).run(classId, duplicateBindingToReassign);
        }

        const ownerSessionRows = db
          .prepare(
            `SELECT sessionNumber, localFolderPath
             FROM spck_session_submissions
             WHERE classId = ? AND studentId = ?`
          )
          .all(classId, duplicateBindingToReassign) as Array<{
          sessionNumber: number;
          localFolderPath: string;
        }>;

        for (const ownerSess of ownerSessionRows) {
          if (normalizeSpckFolderKey(ownerSess.localFolderPath) !== folderKey) {
            continue;
          }
          db.prepare(
            `UPDATE spck_session_submissions
             SET localFolderPath = '',
                 thumbnailPath = '',
                 screenshotsJson = '[]',
                 attachmentsJson = '[]',
                 youtubeUrlsJson = '[]',
                 relatedLinksJson = '[]',
                 isConfirmedByTeacher = 0,
                 draftVersion = COALESCE(draftVersion, 1) + 1,
                 draftStatus = CASE WHEN draftStatus = 'APPROVED' THEN 'WAITING_APPROVAL' ELSE draftStatus END,
                 approvedContentHash = '',
                 updatedAt = CURRENT_TIMESTAMP
             WHERE classId = ? AND studentId = ? AND sessionNumber = ?`
          ).run(classId, duplicateBindingToReassign, ownerSess.sessionNumber);
        }
      }

      savedSessionRow = saveDraftRes.record;

      const preserveOtherApprovedSession = Boolean(
        existing &&
          (existing.status === "APPROVED" || existing.status === "VERIFIED") &&
          existing.approvedSessionNumber &&
          existing.approvedSessionNumber !== sessionNumber
      );

      spckUploadRepo.upsert({
        classId,
        studentId,
        localFolderPath,
        matchScore,
        isConfirmedByTeacher,
        pendingPortalConfirmation: hasPendingPortalConfirmation
          ? explicitTeacherConfirmation
            ? 0
            : 1
          : 0,
        projectTitle: preserveOtherApprovedSession
          ? existing!.projectTitle
          : projectTitle,
        baseProjectTitle,
        thumbnailPath:
          body.thumbnailPath !== undefined || folderChanged
            ? thumbnailPath
            : existing?.thumbnailPath || thumbnailPath,
        screenshotsJson:
          Array.isArray(body.screenshots) || folderChanged
            ? JSON.stringify(rawScreenshots)
            : existing?.screenshotsJson || JSON.stringify(rawScreenshots),
        attachmentsJson:
          Array.isArray(body.attachments) || folderChanged
            ? JSON.stringify(rawAttachments)
            : existing?.attachmentsJson || JSON.stringify(rawAttachments),
        youtubeUrlsJson:
          Array.isArray(body.youtubeUrls) || folderChanged
            ? JSON.stringify(rawYoutubeUrls)
            : existing?.youtubeUrlsJson || JSON.stringify(rawYoutubeUrls),
        relatedLinksJson:
          Array.isArray(body.relatedLinks) || folderChanged
            ? JSON.stringify(rawRelatedLinks)
            : existing?.relatedLinksJson || JSON.stringify(rawRelatedLinks),
        teacherComment: preserveOtherApprovedSession
          ? existing!.teacherComment
          : savedSessionRow.teacherComment,
        contentHash: preserveOtherApprovedSession
          ? existing!.contentHash
          : savedSessionRow.draftStatus === "APPROVED"
          ? savedSessionRow.approvedContentHash
          : savedSessionRow.draftStatus === "VERIFIED"
          ? savedSessionRow.lastVerifiedHash
          : "",
        status: preserveOtherApprovedSession
          ? existing!.status
          : savedSessionRow.draftStatus === "APPROVED"
          ? "APPROVED"
          : savedSessionRow.draftStatus === "VERIFIED"
          ? "VERIFIED"
          : "WAITING_APPROVAL",
        verifiedAt: savedSessionRow.lastVerifiedAt ?? existing?.verifiedAt ?? null,
        errorMessage: null,
        draftSeq: nextDraftSeq,
        approvedSessionNumber: preserveOtherApprovedSession
          ? existing!.approvedSessionNumber
          : savedSessionRow.draftStatus === "APPROVED" || savedSessionRow.draftStatus === "VERIFIED"
          ? sessionNumber
          : null,
      });
    });
    try {
      if (typeof (runSaveDraftTx as any).immediate === "function") {
        (runSaveDraftTx as any).immediate();
      } else {
        runSaveDraftTx();
      }
    } catch (txErr) {
      if (
        !(
          txErr instanceof Error &&
          (txErr.message === "__SPCK_SAVE_DRAFT_VERSION_CONFLICT__" ||
            txErr.message === "__SPCK_SAVE_DRAFT_TX_CONFLICT__")
        )
      ) {
        throw txErr;
      }
    }

    if (txConflictPayload) {
      return NextResponse.json(txConflictPayload, { status: 409 });
    }

    if (sessionConflict) {
      const conflictVer = savedSessionRow?.draftVersion ?? currentDraftVersion;
      return NextResponse.json(
        {
          success: false,
          conflict: true,
          error: `[Stale Conflict] Bản nháp Buổi ${sessionNumber} của học viên '${studentId}' đã được cập nhật ở tab/tác vụ khác (version hiện tại: ${conflictVer}). Vui lòng tải lại trước khi lưu.`,
          currentDraftVersion: conflictVer,
        },
        { status: 409 }
      );
    }

    if (!savedSessionRow) {
      throw new Error("Không thể lưu bản nháp SPCK (thiếu dữ liệu phiên).");
    }

    if (clientSessionId && incomingSeq !== null) {
      latestSessionDraftByStudent.set(studentSessionKey, {
        clientSessionId,
        seq: incomingSeq,
        lastSavedVersion: savedSessionRow.draftVersion,
      });
    }

    if (
      (explicitTeacherConfirmation || !hasPendingPortalConfirmation) &&
      (existing?.isConfirmedByTeacher ?? 0) === 0 &&
      savedSessionRow.isConfirmedByTeacher === 1
    ) {
      studentPortalManager.clearUnconfirmedSubmission(classId, studentId, localFolderPath);
      studentPortalManager.queueDriveUploadForConfirmedStudent(classId, studentId);
    }

    const enrichedList = buildEnrichedClassSpckRecords(classId, sessionNumber);
    const enrichedRecord = enrichedList.find((r) => r.studentId === studentId);

    return NextResponse.json({
      success: true,
      record: enrichedRecord || spckUploadRepo.findOne(classId, studentId),
      sessionDraft: savedSessionRow,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return NextResponse.json(
      {
        success: false,
        error: message,
      },
      { status: message.includes("Security Exception") ? 403 : 400 }
    );
  }
}
