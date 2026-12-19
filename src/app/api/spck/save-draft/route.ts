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
import { sanitizeErrorMessage } from "@/lib/security/secret-redactor";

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
        const conflictReason = syncRes.conflictReason || "STALE_CONFLICT";
        const conflictIds = Array.isArray(syncRes.conflictingStudentIds)
          ? syncRes.conflictingStudentIds
          : [];
        const conflictNames = Array.isArray(syncRes.conflictingStudentNames)
          ? syncRes.conflictingStudentNames
          : [];
        const formatSyncOwnerLabel = (sid: string, idx: number) => {
          const fullName = String(conflictNames[idx] || "").trim();
          return fullName && fullName !== sid ? `${fullName} (${sid})` : sid;
        };
        const targetStudentLabel =
          student.fullName && student.fullName !== studentId
            ? `${student.fullName} (${studentId})`
            : studentId;
        const ownerLabels = conflictIds.map(formatSyncOwnerLabel).join(", ");
        const errorMessage =
          conflictReason === "FOLDER_CONFLICT" ||
          conflictReason === "MULTI_OWNER_FOLDER_CONFLICT"
            ? `Không thể đồng bộ tài nguyên chung sang Buổi ${sessionNumber} cho ${targetStudentLabel} vì thư mục đang thuộc ${
                ownerLabels || "học viên khác"
              } tại Buổi ${sessionNumber}.`
            : `[Stale Conflict] Bản nháp Buổi ${sessionNumber} của học viên ${targetStudentLabel} đã thay đổi trên phiên khác (version hiện tại: ${syncRes.record.draftVersion}). Vui lòng tải lại trước khi đồng bộ tài nguyên.`;
        return NextResponse.json(
          {
            success: false,
            conflict: true,
            conflictReason,
            ...(conflictIds.length > 0 ? { conflictingStudentIds: conflictIds } : {}),
            ...(conflictNames.length > 0
              ? { conflictingStudentNames: conflictNames }
              : {}),
            error: errorMessage,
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

    const db = getDb();
    const hasExistingSession = Boolean(existingSessionDraft);

    // [Finding #06] When saving a session that has NEVER been opened/initialized yet
    // (`!existingSessionDraft`), mirror `getOrInitSessionDraft`'s forward-only rule:
    // - Pure legacy student (0 existing session rows): may fall back to `existing` (`spck_uploads`).
    // - Only later session(s) exist (e.g. Session 14 already exists, first-time save on Session 12):
    //   treat initial state of Session 12 as EMPTY (`fallbackResourceSource = undefined`) — NEVER
    //   copy Session 14 folder/files/confirmation/title backwards into Session 12!
    // - Both prior and later sessions exist (e.g. S12 & S14 exist, first-time save on S13):
    //   inherit strictly from `latestPriorSession` (forward-only, never backwards from S14).
    const otherStudentSessions = !hasExistingSession
      ? (db
          .prepare(
            `SELECT sessionNumber, localFolderPath, isConfirmedByTeacher, projectTitle,
                    thumbnailPath, screenshotsJson, attachmentsJson, youtubeUrlsJson, relatedLinksJson
             FROM spck_session_submissions
             WHERE classId = ? AND studentId = ?
             ORDER BY sessionNumber DESC`
          )
          .all(classId, studentId) as Array<{
          sessionNumber: number;
          localFolderPath?: string | null;
          isConfirmedByTeacher?: number | null;
          projectTitle?: string | null;
          thumbnailPath?: string | null;
          screenshotsJson?: string | null;
          attachmentsJson?: string | null;
          youtubeUrlsJson?: string | null;
          relatedLinksJson?: string | null;
        }>)
      : [];
    const latestPriorSession = !hasExistingSession
      ? otherStudentSessions.find((s) => Number(s.sessionNumber) < sessionNumber)
      : undefined;
    const hasLaterSession = !hasExistingSession
      ? otherStudentSessions.some((s) => Number(s.sessionNumber) > sessionNumber)
      : Boolean(
          db
            .prepare(
              `SELECT 1
               FROM spck_session_submissions
               WHERE classId = ? AND studentId = ? AND sessionNumber > ?
               LIMIT 1`
            )
            .get(classId, studentId, sessionNumber)
        );
    const hasOnlyLaterSessions =
      !hasExistingSession &&
      otherStudentSessions.length > 0 &&
      !latestPriorSession &&
      hasLaterSession;
    const fallbackResourceSource = hasExistingSession
      ? existingSessionDraft
      : hasOnlyLaterSessions
      ? undefined
      : otherStudentSessions.length > 0 && hasLaterSession && latestPriorSession
      ? latestPriorSession
      : existing || latestPriorSession;

    const prevRawFolderPath = String(
      fallbackResourceSource?.localFolderPath ?? ""
    ).trim();
    const prevCanonicalFolderPath = prevRawFolderPath
      ? canonicalizeSpckFolderPath(prevRawFolderPath)
      : "";
    const prevFolderKey = normalizeSpckFolderKey(prevCanonicalFolderPath);

    const rawFolderPath =
      body.localFolderPath !== undefined
        ? String(body.localFolderPath || "").trim()
        : prevRawFolderPath;
    const localFolderPath = rawFolderPath ? canonicalizeSpckFolderPath(rawFolderPath) : "";
    const folderKey = normalizeSpckFolderKey(localFolderPath);
    const folderChanged = Boolean(
      body.localFolderPath !== undefined && prevFolderKey && folderKey !== prevFolderKey
    );
    const keepExternalFilesOnFolderChange =
      body?.keepExternalFilesOnFolderChange === true;
    const shouldDropFileOnFolderChange = (filePath: string): boolean => {
      if (!folderChanged || keepExternalFilesOnFolderChange) return false;
      const trimmed = String(filePath || "").trim();
      if (!trimmed) return false;
      if (localFolderPath) {
        // B4: Switching to a new folder (including moving down parent -> parent/child)
        // must strip any file outside the new target folder!
        return !isPathInsideDirectory(trimmed, localFolderPath);
      }
      // Clearing folder path to empty: strip files that belonged to the previous folder.
      return Boolean(
        prevCanonicalFolderPath &&
          isPathInsideDirectory(trimmed, prevCanonicalFolderPath)
      );
    };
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
            ...parseStringArraySafe(fallbackResourceSource?.youtubeUrlsJson),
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
            ...parseRelatedLinksSafe(fallbackResourceSource?.relatedLinksJson),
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
      : Number(fallbackResourceSource?.isConfirmedByTeacher ?? 0);

    const rawTitleInput =
      body.projectTitle !== undefined
        ? String(body.projectTitle || "")
        : fallbackResourceSource
        ? ("baseProjectTitle" in fallbackResourceSource &&
          fallbackResourceSource.baseProjectTitle
            ? fallbackResourceSource.baseProjectTitle
            : fallbackResourceSource.projectTitle) || `SPCK ${student.fullName}`
        : `SPCK ${student.fullName}`;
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
      : String(fallbackResourceSource?.thumbnailPath || "");
    const rawCandidateThumbnailPath =
      body.thumbnailPath !== undefined
        ? String(body.thumbnailPath || "").trim()
        : rawFallbackThumb && fs.existsSync(rawFallbackThumb)
        ? rawFallbackThumb
        : "";
    const candidateThumbnailPath =
      rawCandidateThumbnailPath && shouldDropFileOnFolderChange(rawCandidateThumbnailPath)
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
        : parseStringArraySafe(fallbackResourceSource?.screenshotsJson).filter(
            (p: string) => Boolean(p.trim()) && fs.existsSync(p)
          )
    ).filter((p: string) => !shouldDropFileOnFolderChange(p));

    const existingDbScreens: string[] = folderChanged
      ? []
      : parseStringArraySafe(fallbackResourceSource?.screenshotsJson);

    const healedAppShots = resolveValidAppShotResources({
      localFolderPath,
      thumbnailPath: candidateThumbnailPath,
      screenshots: candidateScreenshots,
      fallbackThumbnailPath: folderChanged
        ? ""
        : String(fallbackResourceSource?.thumbnailPath || ""),
      fallbackScreenshots: existingDbScreens,
    });
    const thumbnailPath = healedAppShots.thumbnailPath;
    const rawScreenshots = healedAppShots.screenshots;

    const rawAttachments: string[] = (
      Array.isArray(body.attachments)
        ? body.attachments.map((p: string) => assertPathAllowed(String(p)))
        : folderChanged
        ? []
        : parseStringArraySafe(fallbackResourceSource?.attachmentsJson).filter(
            (p: string) => Boolean(p.trim()) && fs.existsSync(p)
          )
    ).filter((p: string) => !shouldDropFileOnFolderChange(p));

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
      : parseStringArraySafe(fallbackResourceSource?.youtubeUrlsJson);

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
        : parseRelatedLinksSafe(fallbackResourceSource?.relatedLinksJson);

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

    // UI-2: Resolve full student names alongside IDs for clear teacher-facing conflict messages.
    const studentNameMap = new Map<string, string>();
    try {
      const classStudents =
        typeof studentRepo.findByClass === "function"
          ? studentRepo.findByClass(classId, false)
          : (db
              .prepare(`SELECT studentId, fullName FROM students WHERE classId = ?`)
              .all(classId) as Array<{ studentId: string; fullName?: string }>);
      for (const s of classStudents) {
        const sid = String(s?.studentId || "").trim();
        const fullName = String(s?.fullName || "").trim();
        if (sid && fullName) {
          studentNameMap.set(sid, fullName);
        }
      }
    } catch {
      // Fallback to IDs if lookup fails
    }
    const resolveStudentName = (sid: string): string => studentNameMap.get(sid) || sid;
    const formatStudentLabel = (sid: string): string => {
      const fullName = studentNameMap.get(sid);
      return fullName ? `${fullName} (${sid})` : sid;
    };

    let sessionConflict = false;
    let savedSessionRow = existingSessionDraft;
    let txConflictPayload: Record<string, unknown> | null = null;
    let duplicateBindingToReassign: string | null = null;
    let anotherStudentOwnsFolderInSharedViaOtherSession = false;

    const runSaveDraftTx = db.transaction(() => {
      // P1.1 + B1a + B1b + P1-R1: Atomic multi-owner conflict detection (counting ALL owners
      // BEFORE excluding target studentId!) + stale reassignment guard + source-owner version CAS
      // inside BEGIN IMMEDIATE.
      // Cross-session rule (P1-R1): include `spck_uploads` owners ONLY when they are pure legacy
      // `spck_uploads`-only owners (0 matching session rows in any session) or already own this
      // target `sessionNumber` — NEVER let another student's mirror from a DIFFERENT session lock
      // out this session!
      const requestedReassignFrom = String(body.reassignFromStudentId || "").trim();
      const isReassignAttempt = Boolean(
        body.reassignFolder === true || requestedReassignFrom.length > 0
      );

      if (isReassignAttempt && !folderKey) {
        const sourceIds = requestedReassignFrom ? [requestedReassignFrom] : [];
        txConflictPayload = {
          success: false,
          conflict: true,
          conflictReason: "REASSIGN_SOURCE_NOT_OWNER",
          conflictingStudentIds: sourceIds,
          conflictingStudentNames: sourceIds.map(resolveStudentName),
          error: `Không thể chuyển thư mục rỗng từ học viên ${
            requestedReassignFrom ? formatStudentLabel(requestedReassignFrom) : "(không xác định)"
          }. Vui lòng tải lại dữ liệu trước khi thao tác.`,
        };
        throw new Error("__SPCK_SAVE_DRAFT_TX_CONFLICT__");
      }

      if (folderKey) {
        const uploadOwners = db
          .prepare(
            `SELECT studentId, localFolderPath, draftSeq
             FROM spck_uploads
             WHERE classId = ? AND TRIM(COALESCE(localFolderPath, '')) != ''`
          )
          .all(classId) as Array<{
          studentId: string;
          localFolderPath: string;
          draftSeq?: number;
        }>;
        const allClassSessionFolderRows = db
          .prepare(
            `SELECT studentId, sessionNumber, localFolderPath, draftVersion
             FROM spck_session_submissions
             WHERE classId = ? AND TRIM(COALESCE(localFolderPath, '')) != ''`
          )
          .all(classId) as Array<{
          studentId: string;
          sessionNumber: number;
          localFolderPath: string;
          draftVersion?: number;
        }>;

        const targetSessionFolderOwners = new Set<string>();
        const otherSessionFolderOwners = new Set<string>();
        for (const s of allClassSessionFolderRows) {
          if (normalizeSpckFolderKey(s.localFolderPath) !== folderKey) {
            continue;
          }
          if (Number(s.sessionNumber) === sessionNumber) {
            targetSessionFolderOwners.add(s.studentId);
          } else {
            otherSessionFolderOwners.add(s.studentId);
          }
        }

        const allOwnerSet = new Set<string>(targetSessionFolderOwners);
        anotherStudentOwnsFolderInSharedViaOtherSession = false;
        for (const u of uploadOwners) {
          if (normalizeSpckFolderKey(u.localFolderPath) !== folderKey) {
            continue;
          }
          const isStrictlyOtherSessionMirror =
            otherSessionFolderOwners.has(u.studentId) &&
            !targetSessionFolderOwners.has(u.studentId);
          if (isStrictlyOtherSessionMirror) {
            if (u.studentId !== studentId) {
              anotherStudentOwnsFolderInSharedViaOtherSession = true;
            }
            continue;
          }
          allOwnerSet.add(u.studentId);
        }
        const allOwnerIds = Array.from(allOwnerSet).sort();

        // B1b: If >= 2 students own folderKey (EVEN IF target studentId is one of them!),
        // ALWAYS return HTTP 409 MULTI_OWNER_FOLDER_CONFLICT with 0 DB mutations!
        if (allOwnerIds.length >= 2) {
          const conflictingStudentNames = allOwnerIds.map(resolveStudentName);
          const ownerLabelList = allOwnerIds.map(formatStudentLabel);
          const ownerLabels = ownerLabelList.join(", ");
          const savingStudentLabel = formatStudentLabel(studentId);
          const involvedStudentLabels = ownerLabelList.includes(savingStudentLabel)
            ? ownerLabelList
            : [savingStudentLabel, ...ownerLabelList];
          const extraTargetSuffix = allOwnerIds.includes(studentId)
            ? ""
            : ` (không thể lưu cho học viên ${savingStudentLabel})`;
          txConflictPayload = {
            success: false,
            conflict: true,
            conflictReason: "MULTI_OWNER_FOLDER_CONFLICT",
            conflictingStudentIds: allOwnerIds,
            conflictingStudentNames,
            involvedStudentLabels,
            error: `Thư mục '${localFolderPath}' đang bị gắn trùng cho ${allOwnerIds.length} học viên (${ownerLabels})${extraTargetSuffix}. Không thể lưu hoặc chuyển học viên trước khi tách thư mục xung đột.`,
          };
          throw new Error("__SPCK_SAVE_DRAFT_TX_CONFLICT__");
        }

        // B1a: Any reassignment request MUST verify the named source student STILL uniquely owns folderKey!
        if (isReassignAttempt) {
          if (
            !requestedReassignFrom ||
            requestedReassignFrom === studentId ||
            allOwnerIds.length !== 1 ||
            allOwnerIds[0] !== requestedReassignFrom
          ) {
            const conflictIds =
              allOwnerIds.length > 0
                ? allOwnerIds
                : requestedReassignFrom
                ? [requestedReassignFrom]
                : [];
            const conflictingStudentNames = conflictIds.map(resolveStudentName);
            const actualOwnerNote =
              allOwnerIds.length === 1
                ? ` (hiện đang thuộc ${formatStudentLabel(allOwnerIds[0])})`
                : " (thư mục không còn thuộc học viên nguồn này)";
            txConflictPayload = {
              success: false,
              conflict: true,
              conflictReason: "REASSIGN_SOURCE_NOT_OWNER",
              conflictingStudentIds: conflictIds,
              conflictingStudentNames,
              error: `[Stale Conflict] Yêu cầu chuyển thư mục '${localFolderPath}' từ ${
                requestedReassignFrom
                  ? formatStudentLabel(requestedReassignFrom)
                  : "(không xác định)"
              } không còn hợp lệ${actualOwnerNote}. Vui lòng tải lại dữ liệu trước khi chuyển thư mục.`,
            };
            throw new Error("__SPCK_SAVE_DRAFT_TX_CONFLICT__");
          }
        }

        const otherOwnerId =
          allOwnerIds.length === 1 && allOwnerIds[0] !== studentId ? allOwnerIds[0] : null;

        if (otherOwnerId) {
          const singleOwnerId = otherOwnerId;
          const singleOwnerName = resolveStudentName(singleOwnerId);
          const singleOwnerLabel = formatStudentLabel(singleOwnerId);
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
            const savingStudentLabel = formatStudentLabel(studentId);
            txConflictPayload = {
              success: false,
              conflict: true,
              conflictReason: "FOLDER_CONFLICT",
              conflictingStudentIds: [singleOwnerId],
              conflictingStudentNames: [singleOwnerName],
              involvedStudentLabels: [savingStudentLabel, singleOwnerLabel],
              currentSourceVersion,
              error: `Thư mục '${localFolderPath}' đã được ghép với học viên ${singleOwnerLabel}; không thể lưu cho học viên ${savingStudentLabel} vì không được ghép trùng 1 thư mục cho 2 học viên (cần xác nhận chuyển thư mục tường minh).`,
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
              conflictingStudentNames: [singleOwnerName],
              currentSourceVersion,
              error: `[Stale Conflict] Phiên bản của học viên nguồn ${singleOwnerLabel} đã thay đổi hoặc thiếu reassignFromExpectedVersion (hiện tại: ${currentSourceVersion}). Vui lòng tải lại trước khi chuyển thư mục.`,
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

        // B2: Scope spck_session_submissions detachment STRICTLY to the requested sessionNumber!
        // Never wipe or bump draftVersion on other sessions (e.g. Session 12/13) even if they point
        // to the same folderKey, and preserve lastVerifiedAt / lastVerifiedLmsWorkId on the detached row.
        const ownerTargetSessionRow = db
          .prepare(
            `SELECT sessionNumber, localFolderPath
             FROM spck_session_submissions
             WHERE classId = ? AND studentId = ? AND sessionNumber = ?`
          )
          .get(classId, duplicateBindingToReassign, sessionNumber) as
          | { sessionNumber: number; localFolderPath?: string }
          | undefined;

        if (
          ownerTargetSessionRow &&
          normalizeSpckFolderKey(ownerTargetSessionRow.localFolderPath) === folderKey
        ) {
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
                 draftStatus = CASE
                   WHEN draftStatus IN ('APPROVED', 'VERIFIED', 'SAVING', 'PENDING_VERIFICATION') THEN 'WAITING_APPROVAL'
                   ELSE draftStatus
                 END,
                 approvedContentHash = '',
                 approvedSnapshotJson = '{}',
                 approvedAt = NULL,
                 updatedAt = CURRENT_TIMESTAMP
             WHERE classId = ? AND studentId = ? AND sessionNumber = ?`
          ).run(classId, duplicateBindingToReassign, sessionNumber);
        }
      }

      savedSessionRow = saveDraftRes.record;

      const preserveOtherApprovedSession = Boolean(
        existing &&
          (existing.status === "APPROVED" || existing.status === "VERIFIED") &&
          existing.approvedSessionNumber &&
          existing.approvedSessionNumber !== sessionNumber
      );

      // P1-R1 + P1-R2A-UI + Finding #06 + S13-shared + P2-2:
      // 1. If another student currently owns `folderKey` in `spck_uploads` strictly via another
      //    session (e.g. DST owns `both` on S14 while SRC edits its preserved S12), NEVER mirror
      //    `folderKey` back into `spck_uploads(studentId).localFolderPath` (otherwise DST collides on S14!).
      // 2. If saving an ALREADY-EMPTY initialized session OR a first-time empty earlier session
      //    when a later session (e.g. S14) already exists (`!prevRawFolderPath && !localFolderPath`),
      //    preserve `existing` (`spck_uploads`) 100% intact (only bumping `draftSeq`), whether
      //    `body.localFolderPath` was omitted (`undefined`) OR explicit `""` (real UI payload)!
      //    Note: `!prevRawFolderPath` preserves B4 explicit folder clearing (`non-empty -> ""`).
      // 3. [S13-shared + P2-2] If a later session (e.g. S14) ALREADY exists and this earlier/middle
      //    session save does NOT change its own `localFolderPath` (including when S13 & S14 share
      //    the SAME `localFolderPath` with different `youtubeUrls`/`relatedLinks`/`attachments`/
      //    `screenshots`/`thumbnailPath`, and the UI re-sends S13's resource fields while editing
      //    S13's comment/tags), preserve `spck_uploads` 100% intact (only bumping `draftSeq`),
      //    while STILL honoring explicit folder changes like [B3] (S12 -> Q_S12) and B4 clears!
      const isUnchangedEmptySessionWithExistingShared = Boolean(
        (hasExistingSession || hasLaterSession) &&
          !prevRawFolderPath &&
          !localFolderPath &&
          existing &&
          (Boolean(existing.localFolderPath) || hasLaterSession)
      );
      const folderChangedForSession =
        body.localFolderPath !== undefined && folderKey !== prevFolderKey;
      const isEarlierSessionWithoutExplicitFolderChange = Boolean(
        hasLaterSession &&
          existing &&
          (body.localFolderPath === undefined || !folderChangedForSession)
      );

      if (
        anotherStudentOwnsFolderInSharedViaOtherSession ||
        isUnchangedEmptySessionWithExistingShared ||
        isEarlierSessionWithoutExplicitFolderChange
      ) {
        if (existing) {
          db.prepare(
            `UPDATE spck_uploads
             SET draftSeq = ?, updatedAt = CURRENT_TIMESTAMP
             WHERE classId = ? AND studentId = ?`
          ).run(nextDraftSeq, classId, studentId);
        } else {
          spckUploadRepo.upsert({
            classId,
            studentId,
            localFolderPath: "",
            matchScore: 0,
            isConfirmedByTeacher: 0,
            pendingPortalConfirmation: 0,
            projectTitle,
            baseProjectTitle,
            thumbnailPath: "",
            screenshotsJson: "[]",
            attachmentsJson: "[]",
            youtubeUrlsJson: "[]",
            relatedLinksJson: "[]",
            teacherComment: savedSessionRow.teacherComment,
            contentHash: "",
            status: "WAITING_APPROVAL",
            verifiedAt: savedSessionRow.lastVerifiedAt ?? null,
            errorMessage: null,
            draftSeq: nextDraftSeq,
            approvedSessionNumber: null,
          });
        }
      } else {
        // [F08] When binding a first folder on an empty session (`"" -> Early`) or switching to a
        // folder that differs from `existing.localFolderPath`, replace `spck_uploads` resources with
        // this session's own coherent resources so `spck_uploads` NEVER mixes a new folder with old
        // attachments/YouTube links from a different folder!
        const sharedFolderChanged = Boolean(
          existing &&
            normalizeSpckFolderKey(localFolderPath) !==
              normalizeSpckFolderKey(existing.localFolderPath)
        );
        const replaceSharedResourcesForFolderChange =
          folderChanged || folderChangedForSession || sharedFolderChanged;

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
            body.thumbnailPath !== undefined || replaceSharedResourcesForFolderChange
              ? thumbnailPath
              : existing?.thumbnailPath || thumbnailPath,
          screenshotsJson:
            Array.isArray(body.screenshots) || replaceSharedResourcesForFolderChange
              ? JSON.stringify(rawScreenshots)
              : existing?.screenshotsJson || JSON.stringify(rawScreenshots),
          attachmentsJson:
            Array.isArray(body.attachments) || replaceSharedResourcesForFolderChange
              ? JSON.stringify(rawAttachments)
              : existing?.attachmentsJson || JSON.stringify(rawAttachments),
          youtubeUrlsJson:
            Array.isArray(body.youtubeUrls) || replaceSharedResourcesForFolderChange
              ? JSON.stringify(rawYoutubeUrls)
              : existing?.youtubeUrlsJson || JSON.stringify(rawYoutubeUrls),
          relatedLinksJson:
            Array.isArray(body.relatedLinks) || replaceSharedResourcesForFolderChange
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
      }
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
    const message = sanitizeErrorMessage(err);
    return NextResponse.json(
      {
        success: false,
        error: message,
      },
      { status: message.includes("Security Exception") ? 403 : 400 }
    );
  }
}
