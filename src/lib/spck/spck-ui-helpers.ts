import type {
  GenerateSpckAiOptions,
  RelatedLinkItem,
  ScannedFolderUIItem,
  Session14CompetencyScoresUI,
  Session14DemoScoresUI,
  Session14EvalItemUI,
  SpckRecordRow,
  SpckRowReadinessSummaryUI,
  SpckSessionResultsMapUI,
  SpckSlotDisplayUI,
  StudentOption,
} from "../../components/final-project/types";

export const SPCK_SYNC_VERSION_CONFLICT_MESSAGE =
  "Dữ liệu học viên này vừa được cập nhật từ Cổng thu bài / Google Drive (phiên bản mới hơn). Hãy chép nháp đang gõ hoặc tải bản mới từ máy chủ để tránh ghi đè.";

export type SpckRowIdentityTarget = Pick<
  ScannedFolderUIItem,
  "folderPath" | "assignedStudentId" | "folderName"
>;

export function normalizeSpckFolderPath(rawPath?: string | null): string {
  const trimmed = String(rawPath || "").trim();
  if (!trimmed) return "";
  return trimmed.replace(/[\\/]+/g, "\\").replace(/\\+$/, "").toLowerCase();
}

export function getSpckRowIdentityKey(row: SpckRowIdentityTarget): string {
  const sid = String(row?.assignedStudentId || "").trim();
  if (sid) return `student:${sid}`;
  const folder = String(row?.folderPath || "").trim();
  if (folder) return `folder:${folder}`;
  return `name:${String(row?.folderName || "").trim()}`;
}

/**
 * Computes guaranteed-unique React render keys for SPCK rows using student-first identity.
 * When duplicate base keys occur (e.g. duplicate assignedStudentId across two folders or blank rows),
 * disambiguates with `::${idx}` so React reconciliation never collides two StudentRow instances.
 */
export function getSpckRowRenderKeys(rows: SpckRowIdentityTarget[]): string[] {
  const baseKeys = (rows || []).map((row) => getSpckRowIdentityKey(row));
  const counts = new Map<string, number>();
  for (const k of baseKeys) {
    counts.set(k, (counts.get(k) || 0) + 1);
  }
  return baseKeys.map((k, idx) =>
    k === "name:" || (counts.get(k) || 0) > 1 ? `${k}::${idx}` : k
  );
}

export function getSpckRowCacheKey(
  classId: string,
  sessionNumber: number,
  row: SpckRowIdentityTarget
): string {
  return `${String(classId || "").trim().toUpperCase()}::S${sessionNumber}::${getSpckRowIdentityKey(row)}`;
}

export function isSameSpckRow(
  a: SpckRowIdentityTarget,
  b: SpckRowIdentityTarget
): boolean {
  if (a === b) return true;
  const sidA = String(a?.assignedStudentId || "").trim();
  const sidB = String(b?.assignedStudentId || "").trim();
  const folderA = normalizeSpckFolderPath(a?.folderPath);
  const folderB = normalizeSpckFolderPath(b?.folderPath);
  if (sidA || sidB) {
    if (!sidA || !sidB || sidA !== sidB) return false;
    return folderA === folderB;
  }
  if (folderA || folderB) {
    return Boolean(folderA && folderB && folderA === folderB);
  }
  const nameA = String(a?.folderName || "").trim();
  const nameB = String(b?.folderName || "").trim();
  return Boolean(nameA && nameB && nameA === nameB);
}

/**
 * Returns a map of normalized non-empty folderPath -> distinct assignedStudentIds
 * for every folder currently shared by >= 2 distinct assigned students.
 */
export function findDuplicateAssignedFolderPaths(
  rows: SpckRowIdentityTarget[]
): Map<string, string[]> {
  const folderToStudents = new Map<string, Set<string>>();
  for (const r of rows || []) {
    const normFolder = normalizeSpckFolderPath(r?.folderPath);
    const sid = String(r?.assignedStudentId || "").trim();
    if (!normFolder || !sid) continue;
    let set = folderToStudents.get(normFolder);
    if (!set) {
      set = new Set<string>();
      folderToStudents.set(normFolder, set);
    }
    set.add(sid);
  }
  const duplicates = new Map<string, string[]>();
  for (const [normFolder, sidSet] of folderToStudents.entries()) {
    if (sidSet.size >= 2) {
      duplicates.set(normFolder, Array.from(sidSet));
    }
  }
  return duplicates;
}

export function hasUnresolvedFolderConflict(
  row: SpckRowIdentityTarget,
  rows: SpckRowIdentityTarget[]
): boolean {
  const normFolder = normalizeSpckFolderPath(row?.folderPath);
  const sid = String(row?.assignedStudentId || "").trim();
  if (!normFolder || !sid) return false;
  return findDuplicateAssignedFolderPaths(rows).has(normFolder);
}

export function updateSpckRowInList(
  rows: ScannedFolderUIItem[],
  targetRow: SpckRowIdentityTarget,
  updater: (row: ScannedFolderUIItem) => ScannedFolderUIItem,
  fallbackTargetRow?: SpckRowIdentityTarget
): ScannedFolderUIItem[] {
  const hasDirectMatch = rows.some((r) => isSameSpckRow(r, targetRow));
  const matchTarget =
    hasDirectMatch || !fallbackTargetRow ? targetRow : fallbackTargetRow;
  let changed = false;
  const next = rows.map((r) => {
    if (!isSameSpckRow(r, matchTarget)) return r;
    const updated = updater(r);
    if (updated !== r) changed = true;
    return updated;
  });
  return changed ? next : rows;
}

export function selectSpckRowsForAiGeneration(
  rows: ScannedFolderUIItem[],
  targetFolderPaths?: string[],
  options?: Pick<GenerateSpckAiOptions, "targetStudentIds" | "targetRowKeys">
): ScannedFolderUIItem[] {
  const assignable = rows.filter((r) => Boolean(String(r?.assignedStudentId || "").trim()));
  const rowKeys = Array.isArray(options?.targetRowKeys)
    ? options!.targetRowKeys.map((k) => String(k || "").trim()).filter(Boolean)
    : [];
  const studentIds = Array.isArray(options?.targetStudentIds)
    ? options!.targetStudentIds.map((id) => String(id || "").trim()).filter(Boolean)
    : [];
  const hasFolderArg = Array.isArray(targetFolderPaths);

  if (rowKeys.length === 0 && studentIds.length === 0 && !hasFolderArg) {
    return assignable;
  }

  let candidates = assignable;

  // Always enforce targetStudentIds first when supplied so duplicate-folder rows never leak across students
  if (studentIds.length > 0) {
    const sidSet = new Set(studentIds);
    candidates = candidates.filter((r) =>
      sidSet.has(String(r.assignedStudentId || "").trim())
    );
  }

  if (rowKeys.length > 0) {
    const keySet = new Set(rowKeys);
    const normalizedFolderKeys = new Set(
      rowKeys
        .filter((k) => k.startsWith("folder:"))
        .map((k) => normalizeSpckFolderPath(k.slice("folder:".length)))
        .filter(Boolean)
    );
    return candidates.filter((r) => {
      if (keySet.has(getSpckRowIdentityKey(r))) return true;
      // Only honor legacy `folder:<path>` rowKey when studentIds already disambiguated or row is unassigned
      if (normalizedFolderKeys.size > 0) {
        const nf = normalizeSpckFolderPath(r.folderPath);
        if (nf && normalizedFolderKeys.has(nf)) {
          return studentIds.length > 0 || !String(r.assignedStudentId || "").trim();
        }
      }
      return false;
    });
  }

  if (studentIds.length > 0) {
    return candidates;
  }

  // Legacy/non-empty targetFolderPaths (also supports canonical identity keys like "student:STU_A" or "folder:...")
  // CRITICAL G2 GUARD: Empty string "" in targetFolderPaths MUST NEVER match empty-folder rows!
  const canonicalKeys = new Set<string>();
  const nonEmptyFolderPaths = new Set<string>();
  for (const raw of targetFolderPaths || []) {
    const token = String(raw || "").trim();
    if (!token) continue;
    if (
      token.startsWith("folder:") ||
      token.startsWith("student:") ||
      token.startsWith("name:")
    ) {
      canonicalKeys.add(token);
      if (token.startsWith("folder:")) {
        const nf = normalizeSpckFolderPath(token.slice("folder:".length));
        if (nf) nonEmptyFolderPaths.add(nf);
      }
    } else {
      const nf = normalizeSpckFolderPath(token);
      if (nf) nonEmptyFolderPaths.add(nf);
    }
  }
  if (canonicalKeys.size === 0 && nonEmptyFolderPaths.size === 0) {
    return [];
  }
  return candidates.filter((r) => {
    if (canonicalKeys.size > 0 && canonicalKeys.has(getSpckRowIdentityKey(r))) {
      return true;
    }
    const nf = normalizeSpckFolderPath(r.folderPath);
    return Boolean(nf && nonEmptyFolderPaths.has(nf));
  });
}

/**
 * R7: Format a student label consistently as `FullName (ID)` across all conflict banners & error items.
 */
export function formatSpckStudentNameWithId(
  studentId: string,
  fullName?: string | null
): string {
  const sid = String(studentId || "").trim();
  const name = String(fullName || "").trim();
  if (name && sid && name !== sid) {
    return `${name} (${sid})`;
  }
  return name || sid;
}

/**
 * R7: Collect ALL conflicting owners for every duplicated folder touched by `targetStudentIdsOrRows`
 * and format each owner consistently as `FullName (ID)`.
 */
export function collectConflictingFolderOwnerLabels(
  targetStudentIdsOrRows: Array<
    string | Pick<ScannedFolderUIItem, "assignedStudentId" | "folderPath" | "folderName">
  >,
  allRows: Array<
    Pick<ScannedFolderUIItem, "assignedStudentId" | "folderPath" | "folderName">
  >,
  students: Array<{ studentId: string; fullName?: string | null }>,
  dupFolderMap: Map<string, string[]>
): string[] {
  const studentNameById = new Map<string, string>();
  for (const stu of students || []) {
    const sid = String(stu?.studentId || "").trim();
    const fullName = String(stu?.fullName || "").trim();
    if (sid && fullName) {
      studentNameById.set(sid, fullName);
    }
  }
  const rowNameById = new Map<string, string>();
  for (const row of allRows || []) {
    const sid = String(row?.assignedStudentId || "").trim();
    const fn = String(row?.folderName || "").trim();
    if (sid && fn && !rowNameById.has(sid)) {
      rowNameById.set(sid, fn);
    }
  }

  const ownerIds = new Set<string>();
  for (const entry of targetStudentIdsOrRows || []) {
    const isStr = typeof entry === "string";
    const sid = isStr
      ? entry.trim()
      : String(entry?.assignedStudentId || "").trim();
    const row = isStr
      ? (allRows || []).find((r) => String(r?.assignedStudentId || "").trim() === sid)
      : entry;
    const nf = normalizeSpckFolderPath(row?.folderPath);
    const folderOwners = nf ? dupFolderMap.get(nf) : undefined;
    if (folderOwners && folderOwners.length > 0) {
      for (const oid of folderOwners) {
        const cleanOid = String(oid || "").trim();
        if (cleanOid) ownerIds.add(cleanOid);
      }
    } else if (sid) {
      ownerIds.add(sid);
    }
  }

  return Array.from(ownerIds).map((sid) =>
    formatSpckStudentNameWithId(sid, studentNameById.get(sid) || rowNameById.get(sid))
  );
}

/**
 * Finding #12: Build the per-row duplicate-folder warning message displaying ALL
 * conflicting owners formatted as `FullName (ID)` instead of generic "Nhiều học viên".
 */
export function formatSpckDuplicateFolderWarningText(
  row: Pick<ScannedFolderUIItem, "assignedStudentId" | "folderPath" | "folderName">,
  allRows: Array<
    Pick<ScannedFolderUIItem, "assignedStudentId" | "folderPath" | "folderName">
  >,
  students: Array<{ studentId: string; fullName?: string | null }>,
  dupFolderMap?: Map<string, string[]>
): string {
  const resolvedMap = dupFolderMap ?? findDuplicateAssignedFolderPaths(allRows);
  const ownerLabels = collectConflictingFolderOwnerLabels(
    [row],
    allRows,
    students,
    resolvedMap
  );
  if (ownerLabels.length > 0) {
    return `Cảnh báo trùng thư mục SPCK (${ownerLabels.join(
      ", "
    )}): Các học viên này đang trỏ cùng một thư mục! Đã tạm khóa chuyển học viên, chạy AI và duyệt/nộp cho đến khi tách thư mục riêng.`;
  }
  return "Cảnh báo trùng thư mục SPCK: Nhiều học viên đang trỏ cùng một thư mục! Đã tạm khóa chuyển học viên, chạy AI và duyệt/nộp cho đến khi tách thư mục riêng.";
}

export function normalizeReviewedFileHashKey(rawPath?: string | null): string {
  const trimmed = String(rawPath || "").trim();
  return trimmed ? trimmed.replace(/[\\/]+/g, "/") : "";
}

export function lookupReviewedFileHash(
  hashes: Record<string, string> | undefined | null,
  rawPath?: string | null
): string | undefined {
  if (!hashes || typeof hashes !== "object") return undefined;
  const trimmed = String(rawPath || "").trim();
  if (!trimmed) return undefined;
  if (
    Object.prototype.hasOwnProperty.call(hashes, trimmed) &&
    typeof hashes[trimmed] === "string"
  ) {
    return hashes[trimmed];
  }
  const normTarget = normalizeReviewedFileHashKey(trimmed);
  for (const [k, v] of Object.entries(hashes)) {
    if (typeof v === "string" && normalizeReviewedFileHashKey(k) === normTarget) {
      return v;
    }
  }
  return undefined;
}

export function extractReviewedFileHashesFromRecord(
  rec: unknown
): Record<string, string> | undefined {
  if (!rec || typeof rec !== "object") return undefined;
  const raw = (rec as { reviewedFileHashes?: unknown }).reviewedFileHashes;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const key = String(k || "").trim();
    if (key && typeof v === "string") {
      out[key] = v;
    }
  }
  return out;
}

export function mergeRowReviewedFileHashes(
  prevHashes: Record<string, string> | undefined,
  serverHashes: Record<string, string> | undefined,
  options?: {
    replaceAll?: boolean;
    updatedPaths?: string[];
    activePaths?: string[];
  }
): Record<string, string> | undefined {
  if (options?.replaceAll) {
    return serverHashes ? { ...serverHashes } : undefined;
  }
  const updatedNormSet = new Set(
    (options?.updatedPaths || [])
      .map((p) => normalizeReviewedFileHashKey(p))
      .filter(Boolean)
  );
  if (!prevHashes && (!serverHashes || updatedNormSet.size === 0)) {
    return undefined;
  }
  const activePaths = (options?.activePaths || [])
    .map((p) => String(p || "").trim())
    .filter(Boolean);
  const result: Record<string, string> = {};
  if (activePaths.length > 0) {
    for (const p of activePaths) {
      const normP = normalizeReviewedFileHashKey(p);
      const isExplicitlyUpdated = updatedNormSet.has(normP);
      const prevVal = lookupReviewedFileHash(prevHashes, p);
      const srvVal = lookupReviewedFileHash(serverHashes, p);
      if (isExplicitlyUpdated) {
        if (srvVal !== undefined) {
          result[p] = srvVal;
        } else if (prevVal !== undefined) {
          result[p] = prevVal;
        }
      } else if (prevVal !== undefined) {
        result[p] = prevVal;
      }
      // G03: NEVER backfill missing prevHashes from live serverHashes for paths
      // that the teacher did NOT explicitly override/replace.
    }
    return Object.keys(result).length > 0 || Boolean(prevHashes) ? result : undefined;
  }
  if (prevHashes) {
    for (const [k, v] of Object.entries(prevHashes)) {
      result[k] = v;
    }
  }
  if (serverHashes && updatedNormSet.size > 0) {
    for (const [k, v] of Object.entries(serverHashes)) {
      if (updatedNormSet.has(normalizeReviewedFileHashKey(k))) {
        result[k] = v;
      }
    }
  }
  return Object.keys(result).length > 0 || Boolean(prevHashes) ? result : undefined;
}

export interface MergeSpckServerRecordOptions {
  mode?: "portal" | "tool";
  conflictMessage?: string;
  clearMissingImageWarning?: boolean;
  clearFolderContentChanged?: boolean;
  setIncludePresentationTrue?: boolean;
  sameVersionResourceScope?:
    | "all"
    | "relatedLinks"
    | "media"
    | "youtubeMedia"
    | "quickTags";
}

export function mergeSpckServerRecordSafely(
  row: ScannedFolderUIItem,
  rec: SpckRecordRow,
  options?: MergeSpckServerRecordOptions
): ScannedFolderUIItem {
  const mode = options?.mode || "tool";
  const recReviewedFileHashes = extractReviewedFileHashesFromRecord(rec);
  const hasRecField = <K extends keyof SpckRecordRow>(k: K): boolean =>
    Object.prototype.hasOwnProperty.call(rec, k) && rec[k] !== undefined;

  const relatedLinks = hasRecField("relatedLinksJson")
    ? parseJsonSafe<RelatedLinkItem[]>(rec.relatedLinksJson, [])
    : null;
  const screenshots = hasRecField("screenshotsJson")
    ? parseJsonSafe<string[]>(rec.screenshotsJson, [])
    : null;
  const attachments = hasRecField("attachmentsJson")
    ? parseJsonSafe<string[]>(rec.attachmentsJson, [])
    : null;
  const youtubeUrls = hasRecField("youtubeUrlsJson")
    ? parseJsonSafe<string[]>(rec.youtubeUrlsJson, [])
    : null;
  const recQuickTags = hasRecField("quickTagsJson")
    ? parseJsonSafe<string[]>(rec.quickTagsJson, [])
    : null;

  const prevDraftVersion =
    typeof row.draftVersion === "number" ? row.draftVersion : 0;
  const serverDraftVersion =
    typeof rec.draftVersion === "number" ? rec.draftVersion : undefined;
  const isNewerDraft =
    typeof serverDraftVersion === "number" && serverDraftVersion > prevDraftVersion;
  const isOlderDraft =
    typeof serverDraftVersion === "number" &&
    prevDraftVersion > 0 &&
    serverDraftVersion < prevDraftVersion;

  const isLocallyDirty = Boolean(row.isDirty);
  const isAlreadyConflicted = Boolean(row.hasVersionConflict);
  const isProtectedLocalState = isLocallyDirty || isAlreadyConflicted;

  // Security invariant (v3.4.1 F05): If server demoted isConfirmedByTeacher to 0,
  // NEVER carry over stale confirmation or approved status/hash.
  const serverUnconfirmed =
    hasRecField("isConfirmedByTeacher") && Number(rec.isConfirmedByTeacher) === 0;

  const hasCompleteDraftContent =
    hasRecField("projectTitle") && hasRecField("teacherComment");

  const conflictMsg =
    options?.conflictMessage || SPCK_SYNC_VERSION_CONFLICT_MESSAGE;

  const nextSessionResults = hasRecField("sessionResultsJson")
    ? parseSessionResultsMap(rec.sessionResultsJson) || row.sessionResults
    : row.sessionResults;
  const nextSessionHistory = rec.sessionHistory || row.sessionHistory;
  const nextHasPortalBackup = Boolean(rec.hasPortalBackup ?? row.hasPortalBackup);
  const nextHasNewerSharedResources = hasRecField("hasNewerSharedResources")
    ? Boolean(rec.hasNewerSharedResources)
    : Boolean(row.hasNewerSharedResources);
  const nextThumbInspection = rec.thumbnailInspection || row.thumbnailInspection;

  const computeWarningReasons = (nextShots: string[]): string[] => {
    if (!options?.clearMissingImageWarning) return row.warningReasons;
    const hasRealProductImage =
      Boolean(nextThumbInspection && !nextThumbInspection.isDefaultMindxLogo) ||
      nextShots.length > 0;
    return hasRealProductImage
      ? (row.warningReasons || []).filter(
          (w) => !w.includes("Chưa có ảnh sản phẩm trong thư mục")
        )
      : row.warningReasons;
  };

  // CASE 1: Locally dirty or already conflicted -> NEVER advance draftVersion, NEVER clear isDirty,
  // preserve 100% of teacher's unsaved text/tags, and raise explicit conflict if server version advanced.
  if (isProtectedLocalState) {
    const allowPortalResourcePreview = mode === "portal" && !isOlderDraft;
    const nextFolderPath = allowPortalResourcePreview
      ? rec.localFolderPath || row.folderPath
      : row.folderPath;
    const nextThumbnailPath = allowPortalResourcePreview
      ? rec.thumbnailPath || row.thumbnailPath
      : row.thumbnailPath;
    const nextScreenshots =
      allowPortalResourcePreview && screenshots && screenshots.length > 0
        ? screenshots
        : row.screenshots;
    const nextAttachments =
      allowPortalResourcePreview && attachments && attachments.length > 0
        ? attachments
        : row.attachments;

    let nextRelatedLinksText = row.relatedLinksText;
    if (mode === "portal" && !isOlderDraft && relatedLinks && relatedLinks.length > 0) {
      // Preserve 100% of teacher's in-progress link edits; only additively append a newly created Drive folder link if missing
      const newDriveLinks = relatedLinks.filter(
        (l) =>
          l &&
          typeof l.url === "string" &&
          /drive\.google\.com\/drive\/folders\//i.test(l.url) &&
          !row.relatedLinksText.includes(l.url)
      );
      if (newDriveLinks.length > 0) {
        const appended = serializeRelatedLinksToText(newDriveLinks);
        nextRelatedLinksText = row.relatedLinksText.trim()
          ? `${row.relatedLinksText.replace(/\s+$/, "")}\n${appended}`
          : appended;
      }
    }

    const nextConfirmed = serverUnconfirmed ? false : row.isConfirmedByTeacher;
    const nextStatus = serverUnconfirmed ? "WAITING_APPROVAL" : row.status;
    const nextContentHash = serverUnconfirmed ? "" : row.contentHash;
    const nextVerifiedAt = serverUnconfirmed ? null : row.verifiedAt;
    const nextHasVersionConflict = isNewerDraft ? true : Boolean(row.hasVersionConflict);
    const nextConflictServerVersion = isNewerDraft
      ? serverDraftVersion ?? null
      : row.conflictServerVersion ?? null;
    const nextConflictMessage = isNewerDraft
      ? conflictMsg
      : row.conflictMessage ?? null;

    const changed =
      nextFolderPath !== row.folderPath ||
      nextThumbnailPath !== row.thumbnailPath ||
      nextRelatedLinksText !== row.relatedLinksText ||
      nextConfirmed !== row.isConfirmedByTeacher ||
      nextStatus !== row.status ||
      nextContentHash !== row.contentHash ||
      nextVerifiedAt !== row.verifiedAt ||
      nextHasVersionConflict !== Boolean(row.hasVersionConflict) ||
      nextConflictServerVersion !== (row.conflictServerVersion ?? null) ||
      nextConflictMessage !== (row.conflictMessage ?? null) ||
      nextHasPortalBackup !== Boolean(row.hasPortalBackup) ||
      nextHasNewerSharedResources !== Boolean(row.hasNewerSharedResources) ||
      JSON.stringify(nextScreenshots) !== JSON.stringify(row.screenshots) ||
      JSON.stringify(nextAttachments) !== JSON.stringify(row.attachments) ||
      JSON.stringify(nextSessionResults) !== JSON.stringify(row.sessionResults);

    if (!changed) return row;

    return {
      ...row,
      folderPath: nextFolderPath,
      thumbnailPath: nextThumbnailPath,
      screenshots: nextScreenshots,
      attachments: nextAttachments,
      relatedLinksText: nextRelatedLinksText,
      isConfirmedByTeacher: nextConfirmed,
      requiresManualConfirmation: !nextConfirmed,
      status: nextStatus,
      contentHash: nextContentHash,
      verifiedAt: nextVerifiedAt,
      draftVersion: row.draftVersion,
      isDirty: Boolean(row.isDirty),
      hasVersionConflict: nextHasVersionConflict,
      conflictServerVersion: nextConflictServerVersion,
      conflictMessage: nextConflictMessage,
      thumbnailInspection: !isOlderDraft ? nextThumbInspection : row.thumbnailInspection,
      sessionResults: !isOlderDraft ? nextSessionResults : row.sessionResults,
      sessionHistory: !isOlderDraft ? nextSessionHistory : row.sessionHistory,
      hasNewerSharedResources: !isOlderDraft
        ? nextHasNewerSharedResources
        : row.hasNewerSharedResources,
      hasPortalBackup: !isOlderDraft ? nextHasPortalBackup : row.hasPortalBackup,
    };
  }

  // CASE 2: Clean row (!isDirty && !hasVersionConflict) receiving a NEWER server draftVersion
  if (isNewerDraft) {
    // Defensive guard: NEVER advance draftVersion unless complete draft text fields are present to hydrate
    if (!hasCompleteDraftContent) {
      return {
        ...row,
        isConfirmedByTeacher: serverUnconfirmed ? false : row.isConfirmedByTeacher,
        requiresManualConfirmation: serverUnconfirmed
          ? true
          : !row.isConfirmedByTeacher,
        status: serverUnconfirmed ? "WAITING_APPROVAL" : row.status,
        contentHash: serverUnconfirmed ? "" : row.contentHash,
        verifiedAt: serverUnconfirmed ? null : row.verifiedAt,
        draftVersion: row.draftVersion,
        hasVersionConflict: true,
        conflictServerVersion: serverDraftVersion ?? null,
        conflictMessage: conflictMsg,
      };
    }

    const nextFolderPath = rec.localFolderPath || row.folderPath;
    const nextProjectTitle =
      typeof rec.projectTitle === "string" && rec.projectTitle.trim()
        ? rec.projectTitle
        : row.projectTitle;
    const nextBaseProjectTitle =
      (typeof rec.baseProjectTitle === "string" && rec.baseProjectTitle.trim()) ||
      stripUiSessionSuffix(nextProjectTitle);
    const nextTeacherComment = String(rec.teacherComment ?? "");
    const nextTeacherNote = hasRecField("teacherNote")
      ? String(rec.teacherNote ?? "")
      : row.teacherNote;
    const nextQuickTags = recQuickTags !== null ? recQuickTags : row.quickTags;
    const nextYoutubeText =
      youtubeUrls !== null ? youtubeUrls.join("\n") : row.youtubeUrlsText;
    const nextRelatedLinksText =
      relatedLinks !== null
        ? serializeRelatedLinksToText(relatedLinks)
        : row.relatedLinksText;
    const nextThumbnailPath = hasRecField("thumbnailPath")
      ? rec.thumbnailPath || row.thumbnailPath
      : row.thumbnailPath;
    const nextScreenshots = screenshots !== null ? screenshots : row.screenshots;
    const nextAttachments = attachments !== null ? attachments : row.attachments;
    const nextConfirmed = serverUnconfirmed
      ? false
      : hasRecField("isConfirmedByTeacher")
      ? Number(rec.isConfirmedByTeacher) === 1
      : row.isConfirmedByTeacher;
    const nextStatus = serverUnconfirmed
      ? "WAITING_APPROVAL"
      : rec.status || row.status;
    const nextContentHash = serverUnconfirmed
      ? ""
      : hasRecField("contentHash")
      ? rec.contentHash || ""
      : row.contentHash;
    const nextVerifiedAt = serverUnconfirmed
      ? null
      : hasRecField("verifiedAt")
      ? rec.verifiedAt
      : row.verifiedAt;
    const nextErrorMessage = hasRecField("errorMessage")
      ? rec.errorMessage
      : row.errorMessage;
    const nextWarningReasons = computeWarningReasons(nextScreenshots);
    const nextIsDefaultTitle = hasRecField("isDefaultProductTitle")
      ? Boolean(rec.isDefaultProductTitle)
      : isDefaultUiProductTitle(nextProjectTitle);

    return {
      ...row,
      folderPath: nextFolderPath,
      projectTitle: nextProjectTitle,
      baseProjectTitle: nextBaseProjectTitle,
      isDefaultProductTitle: nextIsDefaultTitle,
      thumbnailPath: nextThumbnailPath,
      screenshots: nextScreenshots,
      attachments: nextAttachments,
      youtubeUrlsText: nextYoutubeText,
      relatedLinksText: nextRelatedLinksText,
      quickTags: nextQuickTags,
      teacherNote: nextTeacherNote,
      teacherComment: nextTeacherComment,
      includePresentation: options?.setIncludePresentationTrue
        ? true
        : row.includePresentation,
      isConfirmedByTeacher: nextConfirmed,
      requiresManualConfirmation: !nextConfirmed,
      warningReasons: nextWarningReasons,
      status: nextStatus,
      contentHash: nextContentHash,
      verifiedAt: nextVerifiedAt,
      errorMessage: nextErrorMessage,
      draftVersion: serverDraftVersion,
      hasNewerSharedResources: nextHasNewerSharedResources,
      thumbnailInspection: nextThumbInspection,
      sessionResults: nextSessionResults,
      sessionHistory: nextSessionHistory,
      hasPortalBackup: nextHasPortalBackup,
      ...(recReviewedFileHashes ? { reviewedFileHashes: recReviewedFileHashes } : {}),
      ...(options?.clearFolderContentChanged ? { folderContentChanged: false } : {}),
      isDirty: false,
      hasVersionConflict: false,
      conflictServerVersion: null,
      conflictMessage: null,
    } as ScannedFolderUIItem;
  }

  // CASE 3: Older server version -> NEVER downgrade draftVersion or clobber newer state
  if (isOlderDraft) {
    if (!serverUnconfirmed) return row;
    return {
      ...row,
      isConfirmedByTeacher: false,
      requiresManualConfirmation: true,
      status: "WAITING_APPROVAL",
      contentHash: "",
      verifiedAt: null,
    };
  }

  // CASE 4: Clean row at SAME draftVersion (or rec.draftVersion omitted)
  const nextFolderPath = rec.localFolderPath || row.folderPath;
  const scope = options?.sameVersionResourceScope || "all";
  let nextThumbnailPath = row.thumbnailPath;
  let nextScreenshots = row.screenshots;
  let nextAttachments = row.attachments;
  let nextYoutubeText = row.youtubeUrlsText;
  let nextRelatedLinksText = row.relatedLinksText;
  let nextQuickTags = row.quickTags;

  if (mode === "portal") {
    nextThumbnailPath = rec.thumbnailPath || row.thumbnailPath;
    nextScreenshots =
      screenshots && screenshots.length > 0 ? screenshots : row.screenshots;
    nextAttachments =
      attachments && attachments.length > 0 ? attachments : row.attachments;
    const resourcesChangedFromPortal =
      (Boolean(rec.localFolderPath) && rec.localFolderPath !== row.folderPath) ||
      JSON.stringify(nextScreenshots) !== JSON.stringify(row.screenshots) ||
      JSON.stringify(nextAttachments) !== JSON.stringify(row.attachments);

    if (resourcesChangedFromPortal) {
      if (youtubeUrls && youtubeUrls.length > 0) {
        nextYoutubeText = youtubeUrls.join("\n");
      }
      if (relatedLinks && relatedLinks.length > 0) {
        nextRelatedLinksText = serializeRelatedLinksToText(relatedLinks);
      }
    } else if (relatedLinks && relatedLinks.length > 0) {
      const newDriveLinks = relatedLinks.filter(
        (l) =>
          l &&
          typeof l.url === "string" &&
          /drive\.google\.com\/drive\/folders\//i.test(l.url) &&
          !row.relatedLinksText.includes(l.url)
      );
      if (newDriveLinks.length > 0) {
        const appended = serializeRelatedLinksToText(newDriveLinks);
        nextRelatedLinksText = row.relatedLinksText.trim()
          ? `${row.relatedLinksText.replace(/\s+$/, "")}\n${appended}`
          : appended;
      }
    }

    const nextConfirmed = serverUnconfirmed
      ? false
      : resourcesChangedFromPortal && hasRecField("isConfirmedByTeacher")
      ? Number(rec.isConfirmedByTeacher) === 1
      : row.isConfirmedByTeacher;
    const nextStatus = serverUnconfirmed
      ? "WAITING_APPROVAL"
      : resourcesChangedFromPortal
      ? rec.status || row.status
      : row.status;
    const nextContentHash = serverUnconfirmed
      ? ""
      : resourcesChangedFromPortal
      ? rec.contentHash ?? row.contentHash
      : row.contentHash;
    const nextVerifiedAt = serverUnconfirmed
      ? null
      : resourcesChangedFromPortal && hasRecField("verifiedAt")
      ? rec.verifiedAt
      : row.verifiedAt;

    const rowChanged =
      nextFolderPath !== row.folderPath ||
      nextThumbnailPath !== row.thumbnailPath ||
      nextYoutubeText !== row.youtubeUrlsText ||
      nextRelatedLinksText !== row.relatedLinksText ||
      nextConfirmed !== row.isConfirmedByTeacher ||
      nextStatus !== row.status ||
      nextContentHash !== row.contentHash ||
      nextVerifiedAt !== row.verifiedAt ||
      nextHasPortalBackup !== Boolean(row.hasPortalBackup) ||
      nextHasNewerSharedResources !== Boolean(row.hasNewerSharedResources) ||
      JSON.stringify(nextScreenshots) !== JSON.stringify(row.screenshots) ||
      JSON.stringify(nextAttachments) !== JSON.stringify(row.attachments) ||
      JSON.stringify(nextSessionResults) !== JSON.stringify(row.sessionResults);

    if (!rowChanged) return row;

    return {
      ...row,
      folderPath: nextFolderPath,
      thumbnailPath: nextThumbnailPath,
      screenshots: nextScreenshots,
      attachments: nextAttachments,
      youtubeUrlsText: nextYoutubeText,
      relatedLinksText: nextRelatedLinksText,
      isConfirmedByTeacher: nextConfirmed,
      requiresManualConfirmation: !nextConfirmed,
      thumbnailInspection: nextThumbInspection,
      sessionResults: nextSessionResults,
      sessionHistory: nextSessionHistory,
      hasNewerSharedResources: nextHasNewerSharedResources,
      hasPortalBackup: nextHasPortalBackup,
      status: nextStatus,
      contentHash: nextContentHash,
      verifiedAt: nextVerifiedAt,
      draftVersion: row.draftVersion,
    };
  }

  // Tool mode at same draftVersion
  if (scope === "relatedLinks" || scope === "all") {
    if (relatedLinks !== null) {
      nextRelatedLinksText = serializeRelatedLinksToText(relatedLinks);
    }
  }
  if (scope === "media" || scope === "all") {
    if (hasRecField("thumbnailPath") && rec.thumbnailPath) {
      nextThumbnailPath = rec.thumbnailPath;
    }
    if (screenshots !== null) {
      nextScreenshots = screenshots;
    }
  }
  if (scope === "youtubeMedia") {
    if (hasRecField("thumbnailPath") && rec.thumbnailPath) {
      nextThumbnailPath = rec.thumbnailPath;
    }
    if (screenshots !== null) {
      nextScreenshots = screenshots;
    }
    if (youtubeUrls !== null) {
      nextYoutubeText = youtubeUrls.join("\n");
    }
  }
  if (scope === "all") {
    if (attachments !== null) {
      nextAttachments = attachments;
    }
    if (youtubeUrls !== null) {
      nextYoutubeText = youtubeUrls.join("\n");
    }
  }
  if (scope === "quickTags") {
    if (recQuickTags !== null && recQuickTags.length > 0) {
      nextQuickTags = recQuickTags;
    }
  }

  const nextConfirmed = serverUnconfirmed ? false : row.isConfirmedByTeacher;
  const nextStatus = serverUnconfirmed
    ? "WAITING_APPROVAL"
    : scope === "quickTags" || scope === "youtubeMedia"
    ? row.status
    : rec.status || row.status;
  const nextContentHash = serverUnconfirmed
    ? ""
    : scope === "quickTags" || scope === "youtubeMedia"
    ? row.contentHash
    : hasRecField("contentHash")
    ? rec.contentHash || ""
    : row.contentHash;
  const nextVerifiedAt = serverUnconfirmed
    ? null
    : scope === "quickTags" || scope === "youtubeMedia"
    ? row.verifiedAt
    : hasRecField("verifiedAt")
    ? rec.verifiedAt
    : row.verifiedAt;
  const nextWarningReasons = computeWarningReasons(nextScreenshots);

  return {
    ...row,
    folderPath: nextFolderPath,
    thumbnailPath: nextThumbnailPath,
    screenshots: nextScreenshots,
    attachments: nextAttachments,
    youtubeUrlsText: nextYoutubeText,
    relatedLinksText: nextRelatedLinksText,
    quickTags: nextQuickTags,
    includePresentation: options?.setIncludePresentationTrue
      ? true
      : row.includePresentation,
    isConfirmedByTeacher: nextConfirmed,
    requiresManualConfirmation: !nextConfirmed,
    warningReasons: nextWarningReasons,
    status: nextStatus,
    contentHash: nextContentHash,
    verifiedAt: nextVerifiedAt,
    errorMessage:
      scope === "quickTags" || scope === "youtubeMedia"
        ? row.errorMessage
        : hasRecField("errorMessage")
        ? rec.errorMessage
        : row.errorMessage,
    draftVersion: row.draftVersion,
    hasNewerSharedResources: nextHasNewerSharedResources,
    thumbnailInspection: nextThumbInspection,
    sessionResults: nextSessionResults,
    sessionHistory: nextSessionHistory,
    hasPortalBackup: nextHasPortalBackup,
    ...(recReviewedFileHashes &&
    (scope === "all" || scope === "media" || scope === "youtubeMedia")
      ? (() => {
          const mergedHashes = mergeRowReviewedFileHashes(
            row.reviewedFileHashes,
            recReviewedFileHashes,
            {
              replaceAll: scope === "all",
              updatedPaths: [nextThumbnailPath, ...nextScreenshots].filter(Boolean),
              activePaths: [
                nextThumbnailPath,
                ...nextScreenshots,
                ...nextAttachments,
              ].filter(Boolean),
            }
          );
          return mergedHashes !== undefined
            ? { reviewedFileHashes: mergedHashes }
            : {};
        })()
      : {}),
    ...(options?.clearFolderContentChanged ? { folderContentChanged: false } : {}),
    isDirty: false,
  } as ScannedFolderUIItem;
}

export const DEFAULT_SPCK_THUMBNAIL_DRIVE_URL_UI =
  "https://drive.google.com/drive/folders/1FmMyv6YkfeJ6mCgSs1_gDxZGyUI3pXvs";

export const DEFAULT_SPCK_TAGS = [
  "Hoàn thành tốt sản phẩm cuối khóa",
  "Ý tưởng sáng tạo, giao diện trực quan",
  "Vận dụng vững kiến thức lập trình đã học",
  "Chủ động tìm tòi, xử lý lỗi tốt",
  "Cần trau chuốt thêm phần giao diện và tối ưu code",
  "Thuyết trình tự tin, trình bày rõ ràng mạch lạc",
];

export const SESSION14_SPCK_TAGS = [
  "📊 Slide đẹp, bố cục rõ ràng, dễ nhìn",
  "🗣️ Trình bày tốt, giới thiệu rõ nội dung chính",
  "😳 Cần luyện diễn đạt & tự tin hơn trước lớp",
  "🔍 Cần tìm hiểu kỹ code hơn để tự tin giải thích khi hỏi",
  "🎨 Thiết kế rất đẹp, màu sắc hài hòa và bắt mắt",
  "📐 Dùng Flexbox / Layout đa dạng, đủ các trang chức năng",
  "🌐 Chủ động tìm hiểu, học hỏi thêm từ sản phẩm thực tế",
  "💪 Tự giác tìm hiểu và tự viết code, không phụ thuộc AI",
  "🤖 Còn phụ thuộc khá nhiều vào AI, chưa hiểu sâu phần cốt lõi của code",
];

export const COMPETENCY_ITEMS_UI: Array<{
  key: keyof Session14CompetencyScoresUI;
  label: string;
}> = [
  { key: "knowledgeSelfStudy", label: "1. [ĐNL] Kiến thức tự học" },
  { key: "knowledgeInClass", label: "2. [ĐNL] Kiến thức học tại lớp" },
  { key: "skillCommunication", label: "3. [ĐNL] Giao tiếp, hợp tác" },
  { key: "skillComputerUse", label: "4. [ĐNL] Sử dụng máy tính" },
  { key: "skillProblemSolving", label: "5. [ĐNL] Giải quyết vấn đề" },
  { key: "skillCreativity", label: "6. [ĐNL] Tư duy sáng tạo" },
  { key: "skillComputational", label: "7. [ĐNL] Tư duy máy tính" },
  { key: "attitudeHomework", label: "8. [ĐNL] Thái độ BTVN" },
  { key: "attitudeInClass", label: "9. [ĐNL] Thái độ trên lớp" },
];

export const COMPETENCY_ITEMS_LEGO_UI: Array<{
  key: keyof Session14CompetencyScoresUI;
  label: string;
}> = [
  { key: "knowledgeInClass", label: "1. [ĐNL] Kiến thức tại lớp" },
  { key: "skillComputational", label: "2. [ĐNL] Tư duy máy tính & thao tác lệnh" },
  { key: "skillProblemSolving", label: "3. [ĐNL] Giải quyết vấn đề" },
  { key: "skillCreativity", label: "4. [ĐNL] Tư duy sáng tạo mô hình" },
  { key: "skillComputerUse", label: "5. [ĐNL] Kỹ năng sử dụng công nghệ" },
  { key: "skillCommunication", label: "6. [ĐNL] Giao tiếp, hợp tác" },
  { key: "attitudeInClass", label: "7. [ĐNL] Thái độ trên lớp" },
];

export function getCompetencyItemsForClassUi(classId?: string | null): Array<{
  key: keyof Session14CompetencyScoresUI;
  label: string;
}> {
  return isLegoRoboticsClassUi(classId)
    ? COMPETENCY_ITEMS_LEGO_UI
    : COMPETENCY_ITEMS_UI;
}

export const DEMO_SCORE_ITEMS_UI: Array<{
  key: keyof Session14DemoScoresUI;
  label: string;
  max: number;
}> = [
  { key: "algorithm", label: "Tư duy máy tính, thuật toán", max: 1.5 },
  { key: "creativity", label: "Tư duy sáng tạo", max: 1.0 },
  { key: "communication", label: "Kỹ năng giao tiếp, hợp tác", max: 0.5 },
  { key: "problemSolving", label: "Giải quyết vấn đề", max: 1.0 },
  { key: "computerSkills", label: "Kỹ năng sử dụng máy tính", max: 1.0 },
];

export const DEMO_SCORE_ITEMS_ROBOTICS_UI: Array<{
  key: keyof Session14DemoScoresUI;
  label: string;
  max: number;
}> = [
  { key: "algorithm", label: "Tư duy máy tính, tư duy thuật toán", max: 1.25 },
  { key: "creativity", label: "Tư duy sáng tạo mô hình", max: 0.75 },
  { key: "communication", label: "Kỹ năng giao tiếp, hợp tác", max: 1.0 },
  { key: "computerSkills", label: "Kỹ năng sử dụng máy tính", max: 0.5 },
  { key: "problemSolving", label: "Kỹ năng giải quyết vấn đề", max: 1.5 },
];

export const DEMO_SCORE_ITEMS_LEGO_ROBOTICS_UI: Array<{
  key: keyof Session14DemoScoresUI;
  label: string;
  max: number;
}> = [
  { key: "algorithm", label: "Tư duy máy tính, tư duy thuật toán", max: 1.0 },
  { key: "creativity", label: "Tư duy sáng tạo mô hình", max: 1.0 },
  { key: "communication", label: "Kỹ năng giao tiếp, hợp tác", max: 1.0 },
  { key: "problemSolving", label: "Kỹ năng giải quyết vấn đề", max: 1.0 },
  { key: "computerSkills", label: "Kỹ năng sử dụng công nghệ", max: 1.0 },
];

export function isLegoRoboticsClassUi(
  classId?: string | null,
  courseName?: string | null
): boolean {
  const combined = `${String(classId || "")} ${String(courseName || "")}`.trim().toUpperCase();
  if (!combined) return false;
  return (
    /(?:^|[-_\s])(?:KIND[-_\s]*ROB[A-Z0-9]*|ROB[46](?:[BAI][A-Z0-9]*|\+)?|LEGO[A-Z0-9]*|KIRO[A-Z0-9]*)(?=$|[-_\s])/i.test(
      combined
    ) ||
    /(?:RBT|ROBOTICS)\s*[46]\+/i.test(combined)
  );
}

export function extractSession14TagLabelsFromConfig(rawCategories: unknown): string[] {
  if (!Array.isArray(rawCategories)) return SESSION14_SPCK_TAGS;
  const labels: string[] = [];
  for (const cat of rawCategories) {
    if (!cat || typeof cat !== "object") continue;
    const c = cat as {
      category?: string;
      categoryName?: string;
      track?: string;
      tags?: Array<{ label?: string }>;
    };
    const track = String(c.track || "").toLowerCase();
    const key = String(c.category || "").toLowerCase();
    const name = String(c.categoryName || "").toLowerCase();
    if (track === "session14" || key.startsWith("spck_") || /buổi\s*14|spck/i.test(name)) {
      for (const t of c.tags || []) {
        const lbl = String(t?.label || "").trim();
        if (lbl && !labels.includes(lbl)) labels.push(lbl);
      }
    }
  }
  return labels.length > 0 ? labels : SESSION14_SPCK_TAGS;
}

export function getStageMeta(sessionNum: 12 | 13 | 14): {
  stageNumber: 1 | 2;
  stageTitle: string;
  stageShort: string;
  suffix: string;
  noteHint: string;
  commentHint: string;
} {
  if (sessionNum === 12) {
    const hint =
      "Buổi 12 (Giai đoạn 1): Nêu tiến độ hiện tại và phần cần hoàn thiện tiếp theo.";
    return {
      stageNumber: 1,
      stageTitle: "Giai đoạn 1",
      stageShort: "GĐ1",
      suffix: "",
      noteHint: hint,
      commentHint: hint,
    };
  }
  if (sessionNum === 13) {
    const hint =
      "Buổi 13 (Giai đoạn 1): Nêu tiến độ hiện tại, phần đã bổ sung và phần còn cần hoàn thiện (chỉ đối chiếu Buổi 12 khi có dữ liệu).";
    return {
      stageNumber: 1,
      stageTitle: "Giai đoạn 1",
      stageShort: "GĐ1",
      suffix: "",
      noteHint: hint,
      commentHint: hint,
    };
  }
  const hint =
    "Buổi 14 (Tổng kết cuối khóa): Đánh giá kết quả sản phẩm hoàn thiện, nội dung cập nhật và hạn chế nếu có.";
  return {
    stageNumber: 2,
    stageTitle: "Tổng kết cuối khóa",
    stageShort: "CK",
    suffix: "",
    noteHint: hint,
    commentHint: hint,
  };
}

export function stripUiSessionSuffix(rawTitle: string): string {
  return String(rawTitle || "")
    .replace(
      /\s*(?:—|-|\|)\s*Buổi\s*(?:12|13|14)(?:\s*\((?:GĐ[12]|Giai\s*đoạn\s*[12])\))?\s*$/gi,
      ""
    )
    .replace(
      /\s*\(Buổi\s*(?:12|13|14)(?:\s*-\s*(?:GĐ[12]|Giai\s*đoạn\s*[12]))?\)\s*$/gi,
      ""
    )
    .replace(/\s*(?:—|–|-|\|)?\s*\(?(?:GĐ\s*2|Giai\s*đoạn\s*2)\)?/gi, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function formatUiSessionTitle(
  rawTitle: string,
  sessionNum: 12 | 13 | 14,
  fallbackStudentName = "Học viên"
): string {
  const base = stripUiSessionSuffix(rawTitle) || `SPCK ${fallbackStudentName}`;
  const stage = getStageMeta(sessionNum);
  return `${base}${stage.suffix}`;
}

export function isDefaultUiProductTitle(
  rawTitle: string,
  studentFullName = ""
): boolean {
  const base = stripUiSessionSuffix(rawTitle);
  if (!base) return true;
  if (/^SPCK\b/i.test(base)) {
    const rest = base.replace(/^SPCK\s*[-:–—]?\s*/i, "").trim();
    if (!rest) return true;
    if (
      studentFullName &&
      rest.toLowerCase() === studentFullName.trim().toLowerCase()
    ) {
      return true;
    }
    if (!/[-:–—|]/.test(base) && base.split(/\s+/).length <= 6) {
      return true;
    }
  }
  return false;
}

export function isGameMakerGxClassUi(
  classId?: string | null,
  courseName?: string | null
): boolean {
  const upperId = String(classId || "").trim().toUpperCase();
  if (/(?:^|[-_\s])(PTB|CSB)(?:\d|$|[-_\s])/i.test(upperId)) {
    return false;
  }
  if (/(?:^|[-_\s])(GB|GA|GI)(?:\d|$|[-_\s])/i.test(upperId)) {
    return true;
  }
  if (
    /(?:^|[-_\s])(PTA|PTI|CSA|CSI|JSB|JSA|JSI|GMB|GMA|GMI|SB|SA|SI|ROB|VEX|PREB|PREA|PREI|ARMB|ARMA|ARMI|SEMIB|SEMIA|SEMII)(?:\d|$|[-_\s])/i.test(
      upperId
    )
  ) {
    return false;
  }
  const cname = String(courseName || "").trim();
  if (!cname) return false;
  if (/\b(?:gmb|gma|gmi|scratch|robotics|vex|lego|microbit|web\s*developer|app\s*producer|computer\s*scientist)\b/i.test(cname)) {
    return false;
  }
  if (/\b(?:gb|ga|gi)\b/i.test(cname)) {
    return true;
  }
  return /\bgame\s*creator\b/i.test(cname) && /\bgamemaker\b/i.test(cname);
}

export function classifyUiLinkCategory(url: string): {
  category: "LIVE_PRODUCT" | "SOURCE_DOWNLOAD" | "OTHER_DOC";
  label: string;
  badgeClass: string;
} {
  const u = String(url || "").trim().toLowerCase();
  if (
    u.includes(".github.io") ||
    u.includes("vercel.app") ||
    u.includes("netlify.app") ||
    u.includes("scratch.mit.edu/projects") ||
    u.includes("replit.com") ||
    u.includes("codepen.io") ||
    u.includes("itch.io") ||
    u.includes("gx.games/") ||
    u.includes("roblox.com/games")
  ) {
    return {
      category: "LIVE_PRODUCT",
      label: "Chạy thử sản phẩm",
      badgeClass: "bg-indigo-950 text-indigo-300 border-indigo-700/60",
    };
  }
  if (
    u.includes("drive.google.com") ||
    u.includes("github.com/") ||
    u.includes("gitlab.com/") ||
    u.includes("onedrive.live.com") ||
    u.includes("dropbox.com")
  ) {
    return {
      category: "SOURCE_DOWNLOAD",
      label: "Mã nguồn/Tải xuống",
      badgeClass: "bg-sky-950 text-sky-300 border-sky-700/60",
    };
  }
  return {
    category: "OTHER_DOC",
    label: "Tài liệu khác",
    badgeClass: "bg-slate-900 text-slate-300 border-slate-700",
  };
}

export function parseJsonSafe<T>(raw: string | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function parseJsonArraySafe<T = unknown>(raw?: string | null): T[] {
  if (!raw || typeof raw !== "string") return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

export function parseSessionResultsMap(raw?: string | null): SpckSessionResultsMapUI {
  if (!raw || typeof raw !== "string") return {};
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: SpckSessionResultsMapUI = {};
    for (const key of ["12", "13", "14"] as const) {
      const entry = parsed[key];
      if (
        entry &&
        typeof entry === "object" &&
        (entry.status === "VERIFIED" || entry.status === "FAILED")
      ) {
        out[key] = {
          sessionNumber: Number(key) as 12 | 13 | 14,
          status: entry.status,
          submittedContentHash:
            typeof entry.submittedContentHash === "string"
              ? entry.submittedContentHash
              : undefined,
          verifiedAt: typeof entry.verifiedAt === "string" ? entry.verifiedAt : null,
          lastVerifiedContentHash:
            typeof entry.lastVerifiedContentHash === "string"
              ? entry.lastVerifiedContentHash
              : undefined,
          lastVerifiedAt:
            typeof entry.lastVerifiedAt === "string" ? entry.lastVerifiedAt : null,
          errorMessage:
            typeof entry.errorMessage === "string" ? entry.errorMessage : null,
        };
      }
    }
    return out;
  } catch {
    return {};
  }
}

export function getSessionSlotDisplay(
  row: ScannedFolderUIItem,
  sessionNum: 12 | 13 | 14
): SpckSlotDisplayUI {
  const key = String(sessionNum) as "12" | "13" | "14";
  const histSlot = row.sessionHistory?.sessions?.[key];

  if (histSlot) {
    if (histSlot.displayState === "CORRUPTED") {
      return {
        state: "CORRUPTED",
        tone: "amber",
        label: "Cần kiểm tra",
        detail: `Buổi ${sessionNum}: Dữ liệu lịch sử cần kiểm tra (${row.sessionHistory?.historyCorruptedReason || "lỗi định dạng JSON"}).`,
        subLabel: "Dữ liệu lịch sử lỗi",
        corruptedReason:
          row.sessionHistory?.historyCorruptedReason || "Dữ liệu lịch sử cần kiểm tra",
      };
    }
    if (histSlot.displayState === "VERIFIED_FILE_DRIFT") {
      return {
        state: "VERIFIED_FILE_DRIFT",
        tone: "amber",
        label: "Đã nộp ✓ (Tệp gốc đã đổi)",
        detail: `Buổi ${sessionNum}: Đã nộp thành công (${histSlot.lastVerifiedAt || "đã lưu"}), nhưng tệp trên ổ cứng đã thay đổi (${histSlot.driftedFiles.join(", ")}).`,
        subLabel: "Tệp gốc đã đổi",
        verifiedAt: histSlot.lastVerifiedAt,
        hasVerifiedEvidence: true,
        snapshot: histSlot.lastVerifiedSnapshot,
        driftedFiles: histSlot.driftedFiles,
      };
    }
    if (histSlot.displayState === "VERIFIED_WITH_UNSUBMITTED_EDITS") {
      return {
        state: "VERIFIED_DRAFT_CHANGED",
        tone: "teal",
        label: "Đã nộp ✓ (Có bản sửa mới)",
        detail: `Buổi ${sessionNum}: Đã nộp thành công trước đó (${histSlot.lastVerifiedAt || "đã lưu"}), hiện bản nháp của buổi này đã được chỉnh sửa.`,
        subLabel: "Có bản sửa mới chưa nộp",
        verifiedAt: histSlot.lastVerifiedAt,
        hasVerifiedEvidence: true,
        snapshot: histSlot.lastVerifiedSnapshot,
      };
    }
    if (histSlot.displayState === "VERIFIED") {
      const isRowCurrentSessionEdited = Boolean(
        row.contentHash &&
          histSlot.lastVerifiedContentHash &&
          row.contentHash !== histSlot.lastVerifiedContentHash
      );
      if (isRowCurrentSessionEdited) {
        return {
          state: "VERIFIED_DRAFT_CHANGED",
          tone: "teal",
          label: "Đã nộp ✓ (Bản nháp đã đổi)",
          detail: `Buổi ${sessionNum}: Đã nộp thành công (${histSlot.lastVerifiedAt || "đã lưu"}).`,
          subLabel: "Bản nháp đã đổi",
          verifiedAt: histSlot.lastVerifiedAt,
          hasVerifiedEvidence: true,
          snapshot: histSlot.lastVerifiedSnapshot,
        };
      }
      return {
        state: "VERIFIED_CURRENT",
        tone: "emerald",
        label: "Đã nộp ✓",
        detail: `Buổi ${sessionNum}: Đã nộp và xác nhận trên LMS (${histSlot.lastVerifiedAt || "đã lưu"}).`,
        subLabel: histSlot.lastVerifiedContentHash
          ? `#${histSlot.lastVerifiedContentHash.slice(0, 6)}`
          : undefined,
        verifiedAt: histSlot.lastVerifiedAt,
        hasVerifiedEvidence: true,
        snapshot: histSlot.lastVerifiedSnapshot,
      };
    }
    if (histSlot.displayState === "FAILED_AFTER_VERIFIED") {
      return {
        state: "FAILED",
        tone: "rose",
        label: `Lỗi nộp lại (Đã nộp ✓)`,
        detail: `Buổi ${sessionNum}: Lần nộp lại gần nhất bị lỗi (${histSlot.lastErrorMessage || "chưa rõ"}), nhưng vẫn giữ nguyên bằng chứng đã nộp thành công lúc ${histSlot.lastVerifiedAt || ""}.`,
        subLabel: `Đã nộp lúc ${histSlot.lastVerifiedAt || ""}`,
        verifiedAt: histSlot.lastVerifiedAt,
        errorMessage: histSlot.lastErrorMessage,
        hasVerifiedEvidence: true,
        snapshot: histSlot.lastVerifiedSnapshot,
      };
    }
    if (histSlot.displayState === "ABSENT_EXEMPT") {
      return {
        state: "ABSENT_EXEMPT",
        tone: "slate",
        label: "Vắng mặt (Miễn nộp)",
        detail: `Buổi ${sessionNum}: Học viên vắng mặt trên LMS nên không có ô nộp sản phẩm (được miễn nộp buổi này).`,
        subLabel: "Vắng mặt trên LMS",
      };
    }
    if ((histSlot.displayState as string) === "PENDING_VERIFICATION") {
      return {
        state: "NOT_SUBMITTED",
        tone: "amber",
        label: "Chờ đối chiếu",
        detail: `Buổi ${sessionNum}: Đã gửi lên LMS nhưng danh sách đang ở trần 20 bản ghi nên chưa đối chiếu được — vui lòng kiểm tra lại trước khi gửi lại.${histSlot.lastErrorMessage ? ` (${histSlot.lastErrorMessage})` : ""}`,
        subLabel: histSlot.badgeLabel || "Đã gửi — chờ đối chiếu (trần 20)",
        errorMessage: histSlot.lastErrorMessage,
      };
    }
    if (histSlot.displayState === "FAILED") {
      return {
        state: "FAILED",
        tone: "rose",
        label: "Lỗi nộp",
        detail: `Buổi ${sessionNum}: Nộp bị lỗi — ${histSlot.lastErrorMessage || "Vui lòng thử lại"}.`,
        subLabel: histSlot.lastErrorMessage || "Cần thử lại",
        errorMessage: histSlot.lastErrorMessage,
      };
    }
    if (histSlot.displayState === "UNKNOWN_LEGACY") {
      return {
        state: "UNKNOWN_LEGACY",
        tone: "amber",
        label: "Chưa xác định",
        detail:
          row.sessionHistory?.legacyNote ||
          "Bản ghi cũ chỉ có trạng thái đã nộp chung, thiếu bằng chứng xác định đã nộp ở buổi 12, 13 hay 14.",
        subLabel: "Thiếu bản lưu nội dung cũ",
        verifiedAt: row.verifiedAt,
        legacyNote:
          row.sessionHistory?.legacyNote ||
          "Thiếu bản lưu nội dung cũ (dữ liệu trước khi tách riêng từng buổi).",
      };
    }
  }

  const sessionMap = row.sessionResults || {};
  const entry = sessionMap[key];
  const hasAnySessionEntry = Boolean(
    sessionMap["12"] || sessionMap["13"] || sessionMap["14"]
  );

  if (entry?.status === "VERIFIED") {
    const isCurrentDraftSame = Boolean(
      row.contentHash &&
        entry.submittedContentHash &&
        row.contentHash === entry.submittedContentHash &&
        (row.status === "VERIFIED" || row.status === "APPROVED")
    );
    if (isCurrentDraftSame) {
      return {
        state: "VERIFIED_CURRENT",
        tone: "emerald",
        label: "Đã nộp ✓",
        detail: `Buổi ${sessionNum}: Đã nộp và xác nhận trên LMS (${entry.verifiedAt || "đã lưu"}). Bản hiện tại trùng khớp.`,
        subLabel: entry.submittedContentHash
          ? `#${entry.submittedContentHash.slice(0, 6)}`
          : undefined,
        verifiedAt: entry.verifiedAt,
        hasVerifiedEvidence: true,
        snapshot: entry.lastVerifiedSnapshot || null,
      };
    }
    return {
      state: "VERIFIED_DRAFT_CHANGED",
      tone: "teal",
      label: "Đã nộp ✓ (Bản nháp đã đổi)",
      detail: `Buổi ${sessionNum}: Đã nộp thành công trước đó (${entry.verifiedAt || "đã lưu"}), hiện bản nháp trên màn hình đã được chỉnh sửa cho lần nộp tiếp theo.`,
      subLabel: "Bản nháp hiện tại đã đổi",
      verifiedAt: entry.verifiedAt,
      hasVerifiedEvidence: true,
      snapshot: entry.lastVerifiedSnapshot || null,
    };
  }

  if (entry?.status === "FAILED") {
    if (entry.lastVerifiedContentHash) {
      return {
        state: "FAILED",
        tone: "rose",
        label: "Lỗi nộp lại (Có bản cũ ✓)",
        detail: `Buổi ${sessionNum}: Lần nộp lại gần nhất bị lỗi (${entry.errorMessage || "chưa rõ"}), nhưng đã có bản nộp thành công trước đó (${entry.lastVerifiedAt || ""}).`,
        subLabel: "Đã có bản nộp trước",
        verifiedAt: entry.lastVerifiedAt,
        errorMessage: entry.errorMessage,
        hasVerifiedEvidence: true,
        snapshot: entry.lastVerifiedSnapshot || null,
      };
    }
    return {
      state: "FAILED",
      tone: "rose",
      label: "Lỗi nộp",
      detail: `Buổi ${sessionNum}: Nộp bị lỗi — ${entry.errorMessage || "Vui lòng thử lại"}.`,
      subLabel: entry.errorMessage || "Cần thử lại",
      errorMessage: entry.errorMessage,
    };
  }

  if ((row.status === "VERIFIED" || Boolean(row.verifiedAt)) && !hasAnySessionEntry) {
    return {
      state: "UNKNOWN_LEGACY",
      tone: "amber",
      label: "Chưa xác định",
      detail:
        "Bản ghi cũ chỉ có trạng thái đã nộp chung, chưa có thông tin xác định đã nộp ở buổi 12, 13 hay 14.",
      subLabel: "Thiếu bản lưu nội dung cũ",
      verifiedAt: row.verifiedAt,
      legacyNote: "Thiếu bản lưu nội dung cũ (dữ liệu trước khi tách riêng từng buổi).",
    };
  }

  return {
    state: "NOT_SUBMITTED",
    tone: "slate",
    label: "Chưa nộp",
    detail: `Buổi ${sessionNum}: Chưa nộp.`,
  };
}

export function serializeRelatedLinksToText(links: RelatedLinkItem[]): string {
  return (links || []).map((l) => `${l.name} | ${l.url}`).join("\n");
}

export function parseRelatedLinksFromText(text: string): RelatedLinkItem[] {
  return (text || "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      if (line.includes("|")) {
        const parts = line.split("|");
        const url = parts[parts.length - 1].trim();
        const name = parts.slice(0, -1).join("|").trim() || "Link sản phẩm";
        return { name: name.slice(0, 80), url };
      }
      return { name: "Link sản phẩm", url: line };
    })
    .filter((item) => Boolean(item.url));
}

export function parseYoutubeUrlsFromText(text: string): string[] {
  return (text || "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

export function getRowReadinessSummary(
  row: ScannedFolderUIItem,
  duplicateStudentIds: Set<string>,
  classId?: string | null,
  duplicateFolderPaths?: Set<string> | Map<string, string[]>
): SpckRowReadinessSummaryUI {
  const missingReasons: string[] = [];
  if (!row.assignedStudentId) {
    missingReasons.push("Chưa chọn học viên");
  } else if (duplicateStudentIds.has(row.assignedStudentId)) {
    missingReasons.push("Bị trùng học viên");
  } else if (!row.isConfirmedByTeacher) {
    missingReasons.push("Chưa xác nhận đúng học viên");
  }
  if (row.assignedStudentId && duplicateFolderPaths) {
    const normFolder = normalizeSpckFolderPath(row.folderPath);
    if (normFolder && duplicateFolderPaths.has(normFolder)) {
      missingReasons.push("Trùng thư mục SPCK với học viên khác");
    }
  }
  const cleanTitle = (row.projectTitle || "").trim();
  const baseTitle = stripUiSessionSuffix(cleanTitle);
  if (!cleanTitle || !baseTitle) {
    missingReasons.push("Thiếu tiêu đề dự án");
  } else if (cleanTitle.length > 100) {
    missingReasons.push(`Tiêu đề vượt 100 ký tự (${cleanTitle.length}/100)`);
  }
  if (!(row.thumbnailPath || "").trim()) {
    missingReasons.push("Thiếu ảnh đại diện (Thumbnail*)");
  }
  if (!(row.teacherComment || "").trim()) {
    missingReasons.push("Thiếu nhận xét giáo viên");
  }
  if (row.status === "INSUFFICIENT_INFO") {
    missingReasons.push("Chưa đủ thông tin tạo nhận xét");
  }

  const parsedYt = parseYoutubeUrlsFromText(row.youtubeUrlsText);
  const parsedLinks = parseRelatedLinksFromText(row.relatedLinksText);
  const effectiveClassId = classId || "";
  const isDefaultLogoOnly =
    !(row.thumbnailPath || "").trim() ||
    String(row.thumbnailPath || "").toLowerCase().includes("default-spck-thumbnail");
  if (
    effectiveClassId &&
    isLegoRoboticsClassUi(effectiveClassId) &&
    isDefaultLogoOnly &&
    (row.screenshots || []).length === 0 &&
    (row.attachments || []).length === 0 &&
    parsedYt.length === 0 &&
    parsedLinks.length === 0
  ) {
    missingReasons.push("Cần ít nhất 1 ảnh mô hình/học viên");
  }
  if ((row.screenshots || []).length > 10) {
    missingReasons.push(`Vượt giới hạn 10 ảnh (${row.screenshots.length}/10)`);
  }
  if ((row.attachments || []).length > 10) {
    missingReasons.push(`Vượt giới hạn 10 file (${row.attachments.length}/10)`);
  }
  if (parsedYt.length > 5) {
    missingReasons.push(`Vượt giới hạn 5 link YouTube (${parsedYt.length}/5)`);
  }
  if (parsedLinks.length > 5) {
    missingReasons.push(`Vượt giới hạn 5 link liên quan (${parsedLinks.length}/5)`);
  }

  const reusedAssetsNotes: string[] = [];
  const rawThumbBase = row.thumbnailPath
    ? row.thumbnailPath.split(/[\\/]/).pop() || ""
    : "";
  const isDefaultThumb =
    !rawThumbBase || rawThumbBase.toLowerCase().includes("default-spck-thumbnail");
  const thumbName = isDefaultThumb ? "Logo MindX" : rawThumbBase;
  const thumbAspect = row.thumbnailInspection?.is16By9
    ? "16:9"
    : row.thumbnailInspection?.aspectRatioLabel || "Khác";
  const thumbBadgeLabel =
    row.thumbnailInspection?.badgeLabel ||
    (isDefaultThumb
      ? "Logo MindX dự phòng"
      : /thumb_gdrive_/i.test(row.thumbnailPath || "")
      ? "Ảnh HV từ Drive"
      : /_spck_app_shots/i.test(row.thumbnailPath || "")
      ? "Ảnh giao diện phục dựng"
      : "Có ảnh bìa riêng");

  if (isDefaultThumb) {
    reusedAssetsNotes.push("Logo MindX dự phòng");
  } else {
    reusedAssetsNotes.push("Có ảnh bìa riêng");
  }

  const classifiedLinks = parsedLinks.map((lnk) => {
    const cls = classifyUiLinkCategory(lnk.url);
    return {
      name: lnk.name,
      url: lnk.url,
      category:
        cls.category === "LIVE_PRODUCT"
          ? ("DIRECT_PRODUCT_USE" as const)
          : cls.category === "SOURCE_DOWNLOAD"
          ? ("SOURCE_OR_FILE_STORAGE" as const)
          : ("OTHER_DOC" as const),
      categoryLabel:
        cls.category === "LIVE_PRODUCT"
          ? "Mở dùng sản phẩm"
          : cls.category === "SOURCE_DOWNLOAD"
          ? "Kho file / mã nguồn"
          : "Tài liệu khác",
    };
  });

  const hasDriveLink = /drive\.google\.com/i.test(row.relatedLinksText || "");
  const hasLiveWebLink = /github\.io/i.test(row.relatedLinksText || "");
  const hasSlideAttachment = (row.attachments || []).some((f) =>
    /\.(pptx?|pdf|key)$/i.test(String(f || ""))
  );
  const hasSlideLink =
    /canva\.com|canva\.link|docs\.google\.com\/presentation|slideshare|google\s*slides|\bslide\b/i.test(
      row.relatedLinksText || ""
    );
  const hasSlideResource = hasSlideAttachment || hasSlideLink;
  const hasDirectUseLink = classifiedLinks.some(
    (l) => l.category === "DIRECT_PRODUCT_USE"
  );
  const hasSourceStorageLink = classifiedLinks.some(
    (l) => l.category === "SOURCE_OR_FILE_STORAGE"
  );
  const hasYoutubeLink = parsedYt.length > 0;
  if (hasDriveLink) {
    reusedAssetsNotes.push("Đã gắn link Drive");
  }
  if (hasLiveWebLink) {
    reusedAssetsNotes.push("Đã gắn link Web chạy thử");
  }
  if (hasSlideResource) {
    reusedAssetsNotes.push("Có Slide thuyết trình");
  }

  return {
    ready: missingReasons.length === 0,
    missingItems: missingReasons,
    missingReasons,
    reusedAssetsNotes,
    isDefaultTitle: Boolean(
      row.isDefaultProductTitle ?? isDefaultUiProductTitle(cleanTitle)
    ),
    isDefaultThumb,
    thumbName,
    thumbAspect,
    thumbBadgeLabel,
    hasDriveLink,
    hasLiveWebLink,
    hasSlideResource,
    hasDirectUseLink,
    hasSourceStorageLink,
    hasYoutubeLink,
    classifiedLinks,
  };
}

export type SpckQcSoftWarningKind =
  | "COMMENT_SHORT"
  | "COMMENT_PLACEHOLDER"
  | "COMMENT_GARBLED"
  | "RESOURCE_MISSING"
  | "RESOURCE_UNSCANNED"
  | "YOUTUBE_INVALID";

export interface SpckQcSoftWarningItem {
  code: string;
  message: string;
  kind: SpckQcSoftWarningKind;
}

export interface SpckQcSoftWarningsResult {
  warnings: SpckQcSoftWarningItem[];
}

export type SpckQcSoftWarningRowInput = Partial<
  Pick<
    ScannedFolderUIItem,
    | "folderPath"
    | "teacherComment"
    | "attachments"
    | "screenshots"
    | "relatedLinksText"
    | "youtubeUrlsText"
    | "thumbnailPath"
  >
>;

export function isRoboticsClassUi(classId?: string | null): boolean {
  if (isLegoRoboticsClassUi(classId)) return true;
  const s = String(classId || "").trim().toUpperCase();
  if (!s) return false;
  return /(?:^|[-_\s])(ROB|ROBO|ROBOT|ROBOTICS|PREB|PREA|PREI|ARM|ARMA|ARMB|ARMI|SEM|SEMA|SEMB|SEMI|EV3|VEX|SPIKE|WEDO|ARDUINO)[A-Z0-9]*\b/i.test(
    s
  );
}

const YOUTUBE_VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;

/**
 * Validates YouTube video URL syntax strictly against real YouTube domains and video paths.
 * Note: syntax validation only — does NOT check remote video reachability/availability.
 */
export function isValidYoutubeVideoUrl(rawUrl: string): boolean {
  const trimmed = String(rawUrl || "").trim();
  if (!trimmed || /\s/.test(trimmed)) return false;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return false;
  }
  if (parsed.username || parsed.password || parsed.port) {
    return false;
  }
  const host = parsed.hostname.toLowerCase();
  if (host === "youtu.be") {
    const match = parsed.pathname.match(/^\/([A-Za-z0-9_-]{11})\/?$/);
    return Boolean(match && YOUTUBE_VIDEO_ID_RE.test(match[1]));
  }
  if (
    host === "youtube.com" ||
    host === "www.youtube.com" ||
    host === "m.youtube.com"
  ) {
    const path = parsed.pathname;
    if (path === "/watch" || path === "/watch/") {
      const v = parsed.searchParams.get("v") || "";
      return YOUTUBE_VIDEO_ID_RE.test(v);
    }
    const segMatch = path.match(
      /^\/(?:shorts|embed|live)\/([A-Za-z0-9_-]{11})\/?$/
    );
    return Boolean(segMatch && YOUTUBE_VIDEO_ID_RE.test(segMatch[1]));
  }
  return false;
}

const SPCK_TAG_TAIL = `(?:\\s(?:[^>"']|"[^"]*"|'[^']*')*|\\/)?>`;
const SPCK_HTML_COMMENT_RE = /<!--[\s\S]*?-->/g;
const SPCK_BR_TAG_RE = new RegExp(`<br${SPCK_TAG_TAIL}`, "gi");
const SPCK_BLOCK_TAG_RE = new RegExp(
  `<\\/?(?:p|div|li|ul|ol|tr|h[1-6]|blockquote|section|article)${SPCK_TAG_TAIL}`,
  "gi"
);
const SPCK_INLINE_TAG_RE = new RegExp(
  `<\\/?(?:strong|b|em|i|u|s|strike|del|ins|mark|sub|sup|code|small|span|a|font|kbd|abbr|var|samp|cite|q|time|label|bdi|bdo|wbr)${SPCK_TAG_TAIL}`,
  "gi"
);
const SPCK_OTHER_HTML_TAG_RE = new RegExp(
  `<\\/?[a-z][a-z0-9:-]*${SPCK_TAG_TAIL}`,
  "gi"
);
const SPCK_INVISIBLE_CHARS_RE = /[\u200B-\u200D\u2060\uFEFF\u00AD]/g;
const SPCK_CONTROL_CHAR_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;
const SPCK_CONTROL_CHAR_GLOBAL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;
const SPCK_PLACEHOLDER_TOKEN_RE =
  /^(?:n\/a|none|null|tbd|todo|chưa\s*có(?:\s*nhận\s*xét)?|không\s*có(?:\s*nhận\s*xét)?|placeholder|updating|đang\s*cập\s*nhật|test)\.?$/iu;
const SPCK_LEAKED_STUDENT_TOKEN_RE = /\bSTUDENT_\d{1,3}\b/i;
const SPCK_VALID_VIETNAMESE_EXT_A_B = new Set([
  "\u0102",
  "\u0103",
  "\u0110",
  "\u0111",
  "\u0128",
  "\u0129",
  "\u0168",
  "\u0169",
  "\u01A0",
  "\u01A1",
  "\u01AF",
  "\u01B0",
]);
const SPCK_FOREIGN_LATIN1_RE = /[æÆøØþÞðÐßñÑçÇäÄöÖüÜåÅÿŸîÎûÛëËïÏ]/;
const SPCK_COMBINING_MARK_RE = /[\u0300-\u036F]/;
const SPCK_URL_RE = /\b(?:https?:\/\/|www\.)[^\s<>()]+/gi;
const SPCK_INLINE_CODE_RE = /`[^`\n]+`/g;
const SPCK_MIN_VISIBLE_COMMENT_CHARS = 20;

function decodeSpckHtmlEntitiesSinglePass(raw: string): string {
  return String(raw || "").replace(
    /&(?:nbsp|amp|lt|gt|quot|apos|ndash|mdash|#\d+|#x[0-9a-f]+);/gi,
    (entity) => {
      const lower = entity.toLowerCase();
      if (lower === "&nbsp;") return " ";
      if (lower === "&amp;") return "&";
      if (lower === "&lt;") return "<";
      if (lower === "&gt;") return ">";
      if (lower === "&quot;") return '"';
      if (lower === "&apos;") return "'";
      if (lower === "&ndash;") return "–";
      if (lower === "&mdash;") return "—";
      if (lower.startsWith("&#x")) {
        const code = parseInt(lower.slice(3, -1), 16);
        if (code === 0x09 || code === 0x0a || code === 0x0d || code === 0xa0) {
          return " ";
        }
        return Number.isFinite(code) &&
          code >= 0x20 &&
          code <= 0x10ffff &&
          (code < 0xd800 || code > 0xdfff)
          ? String.fromCodePoint(code)
          : entity;
      }
      if (lower.startsWith("&#")) {
        const code = parseInt(lower.slice(2, -1), 10);
        if (code === 9 || code === 10 || code === 13 || code === 160) {
          return " ";
        }
        return Number.isFinite(code) &&
          code >= 0x20 &&
          code <= 0x10ffff &&
          (code < 0xd800 || code > 0xdfff)
          ? String.fromCodePoint(code)
          : entity;
      }
      return entity;
    }
  );
}

function stripSpckCommentHtmlBeforeWhitespaceCollapse(rawComment: string): string {
  return decodeSpckHtmlEntitiesSinglePass(
    String(rawComment || "")
      .replace(SPCK_HTML_COMMENT_RE, "")
      .replace(SPCK_BR_TAG_RE, "\n")
      .replace(SPCK_BLOCK_TAG_RE, "\n")
      .replace(SPCK_INLINE_TAG_RE, "")
      .replace(SPCK_OTHER_HTML_TAG_RE, " ")
  );
}

/**
 * Extracts user-visible plain text from an SPCK teacher comment:
 * strips HTML tags, decodes HTML entities single-pass, removes invisible Unicode
 * format chars & control chars, collapses whitespace, trims, and NFC-normalizes.
 */
export function extractVisibleSpckCommentPlainText(rawComment: string): string {
  return stripSpckCommentHtmlBeforeWhitespaceCollapse(rawComment)
    .replace(SPCK_INVISIBLE_CHARS_RE, "")
    .replace(SPCK_CONTROL_CHAR_GLOBAL_RE, "")
    .replace(/\s+/g, " ")
    .trim()
    .normalize("NFC");
}

function detectSpckCommentGarbledMessage(
  rawDecodedNfc: string,
  visibleNfc: string
): string | null {
  if (rawDecodedNfc.includes("\uFFFD") || SPCK_CONTROL_CHAR_RE.test(rawDecodedNfc)) {
    return "Nhận xét chứa ký tự lỗi mã hóa hoặc ký tự điều khiển bất thường, cần rà soát lại.";
  }
  if (SPCK_LEAKED_STUDENT_TOKEN_RE.test(visibleNfc)) {
    return "Nhận xét còn sót mã ẩn danh học viên (STUDENT_XX), cần sửa trước khi nộp.";
  }
  const withoutUrlsAndCode = visibleNfc
    .replace(SPCK_URL_RE, " ")
    .replace(SPCK_INLINE_CODE_RE, " ");
  for (const ch of Array.from(withoutUrlsAndCode)) {
    const cp = ch.codePointAt(0) || 0;
    const isForeignExtLatin =
      cp >= 0x0100 && cp <= 0x024f && !SPCK_VALID_VIETNAMESE_EXT_A_B.has(ch);
    if (
      isForeignExtLatin ||
      SPCK_FOREIGN_LATIN1_RE.test(ch) ||
      SPCK_COMBINING_MARK_RE.test(ch)
    ) {
      return `Nhận xét có dấu hiệu lỗi dấu/ký tự ngoại lai bất thường ("${ch}"), nên kiểm tra lại chính tả tiếng Việt.`;
    }
  }
  return null;
}

/**
 * Computes non-blocking soft QC warnings for an SPCK student row (B12-B14).
 * Reads STRICTLY `row.teacherComment` (never Session 14 letter preview) and
 * never alters `getRowReadinessSummary(...).ready` or `missingReasons`.
 */
export function computeSpckQcSoftWarnings(
  row: SpckQcSoftWarningRowInput,
  options: {
    selectedSessionNumber: number;
    classId?: string | null;
  }
): SpckQcSoftWarningsResult {
  const warnings: SpckQcSoftWarningItem[] = [];
  const rawComment = String(row?.teacherComment ?? "");
  const rawDecodedNfc = stripSpckCommentHtmlBeforeWhitespaceCollapse(rawComment).normalize(
    "NFC"
  );
  const visibleComment = extractVisibleSpckCommentPlainText(rawComment);
  const visibleLen = Array.from(visibleComment).length;

  // 1. Comment quality soft warnings (strictly from row.teacherComment)
  if (visibleLen === 0) {
    warnings.push({
      code: "SPCK_COMMENT_EMPTY",
      kind: "COMMENT_SHORT",
      message:
        "Nhận xét SPCK buổi này đang trống (hoặc chỉ chứa HTML/khoảng trắng ẩn), cần bổ sung nhận xét cụ thể.",
    });
  } else {
    const isPunctuationOnly = !/[\p{L}\p{N}]/u.test(visibleComment);
    const isPlaceholderToken = SPCK_PLACEHOLDER_TOKEN_RE.test(visibleComment);
    if (isPunctuationOnly || isPlaceholderToken) {
      warnings.push({
        code: "SPCK_COMMENT_PLACEHOLDER",
        kind: "COMMENT_PLACEHOLDER",
        message:
          "Nhận xét SPCK hiện chỉ là ký tự/từ giữ chỗ (VD: \".\", \"-\", \"...\"), nên viết nhận xét đầy đủ.",
      });
    } else if (visibleLen < SPCK_MIN_VISIBLE_COMMENT_CHARS) {
      warnings.push({
        code: "SPCK_COMMENT_SHORT",
        kind: "COMMENT_SHORT",
        message: `Nhận xét SPCK hơi ngắn (${visibleLen}/${SPCK_MIN_VISIBLE_COMMENT_CHARS} ký tự), nên bổ sung thêm chi tiết về sản phẩm.`,
      });
    }

    const garbledMessage = detectSpckCommentGarbledMessage(
      rawDecodedNfc,
      visibleComment
    );
    if (garbledMessage) {
      warnings.push({
        code: "SPCK_COMMENT_GARBLED",
        kind: "COMMENT_GARBLED",
        message: garbledMessage,
      });
    }
  }

  // 2. YouTube URL syntax validation (syntax only; never claims remote reachability)
  const parsedYt = parseYoutubeUrlsFromText(row?.youtubeUrlsText || "");
  const validYt = parsedYt.filter((u) => isValidYoutubeVideoUrl(u));
  const invalidYt = parsedYt.filter((u) => !isValidYoutubeVideoUrl(u));
  if (invalidYt.length > 0) {
    warnings.push({
      code: "SPCK_YOUTUBE_INVALID",
      kind: "YOUTUBE_INVALID",
      message:
        invalidYt.length === 1
          ? `Link YouTube chưa đúng cú pháp URL video hợp lệ ("${invalidYt[0].slice(
              0,
              48
            )}"). Hãy dùng youtube.com/watch?v=..., youtu.be/... hoặc youtube.com/shorts/...`
          : `Có ${invalidYt.length} dòng YouTube chưa đúng cú pháp URL video hợp lệ (youtube.com/watch?v=..., youtu.be/... hoặc /shorts/...).`,
    });
  }

  // 3. Session-aware resource hints (B12-B14), distinguishing unscanned vs missing vs N/A (LEGO/Robotics)
  const sessNum = Number(options?.selectedSessionNumber || 0);
  const isSpckSession = sessNum === 12 || sessNum === 13 || sessNum === 14;
  if (isSpckSession) {
    const isRobotics = isRoboticsClassUi(options?.classId);
    const hasFolderPath = Boolean(String(row?.folderPath || "").trim());
    const attachmentCount = Array.isArray(row?.attachments)
      ? row.attachments.length
      : 0;
    const screenshotCount = Array.isArray(row?.screenshots)
      ? row.screenshots.length
      : 0;
    const parsedLinks = parseRelatedLinksFromText(row?.relatedLinksText || "");
    const hasValidRelatedLink = parsedLinks.some((l) =>
      /^https?:\/\//i.test(String(l.url || "").trim())
    );
    const thumbPath = String(row?.thumbnailPath || "").trim();
    const hasRealThumbnail =
      Boolean(thumbPath) &&
      !thumbPath.toLowerCase().includes("default-spck-thumbnail");

    if (isRobotics) {
      // LEGO / Robotics classes do not require code attachments; only hint if model photo/video media is missing.
      if (
        !hasRealThumbnail &&
        screenshotCount === 0 &&
        validYt.length === 0 &&
        !hasValidRelatedLink
      ) {
        warnings.push({
          code: "SPCK_ROBOTICS_MEDIA_MISSING",
          kind: "RESOURCE_MISSING",
          message:
            "Lớp Robotics/LEGO chưa có ảnh mô hình hoặc video demo thực tế (đang chỉ dùng ảnh Logo mặc định).",
        });
      }
    } else {
      // Coding classes (B12-14): distinguish unscanned folder vs scanned folder with 0 attachments & no product link.
      if (!hasFolderPath) {
        if (attachmentCount === 0 && !hasValidRelatedLink) {
          warnings.push({
            code: "SPCK_RESOURCE_UNSCANNED",
            kind: "RESOURCE_UNSCANNED",
            message:
              "Chưa quét/gán thư mục SPCK cho học viên (chưa xác định được tệp đính kèm sản phẩm).",
          });
        }
      } else if (attachmentCount === 0 && !hasValidRelatedLink) {
        warnings.push({
          code: "SPCK_CODING_ATTACHMENTS_MISSING",
          kind: "RESOURCE_MISSING",
          message: `Thư mục dự án đã quét nhưng chưa có tệp đính kèm/mã nguồn (0 file) cho Buổi ${sessNum}.`,
        });
      }
    }

    // Buổi 14 (Demo Day): soft hint when no valid YouTube demo link is provided (avoid duplicate if YOUTUBE_INVALID already fired)
    if (sessNum === 14 && validYt.length === 0 && invalidYt.length === 0) {
      warnings.push({
        code: "SPCK_B14_YOUTUBE_MISSING",
        kind: "RESOURCE_MISSING",
        message:
          "Buổi 14 (Demo Day) chưa có link YouTube video thuyết trình/demo hợp lệ.",
      });
    }
  }

  return { warnings };
}

export interface SpckListScopeValidationResult {
  valid: boolean;
  error?: string;
  resolvedClassId: string;
  resolvedSessionNumber: 12 | 13 | 14 | null;
}

export function validateSpckListResponseScope(params: {
  data: any;
  explicitClassId?: string;
  explicitSessionNumber?: 12 | 13 | 14;
  fallbackSessionNumber?: 12 | 13 | 14;
}): SpckListScopeValidationResult {
  const { data } = params;
  const explicitClass = String(params.explicitClassId || "")
    .trim()
    .toUpperCase();
  const explicitSession = params.explicitSessionNumber;
  const apiClassId = String(data?.selectedClassId || "")
    .trim()
    .toUpperCase();

  const hasSelectedSession =
    data?.selectedSessionNumber !== undefined &&
    data?.selectedSessionNumber !== null &&
    String(data.selectedSessionNumber).trim() !== "";
  const hasActiveSession =
    data?.activeSessionNumber !== undefined &&
    data?.activeSessionNumber !== null &&
    String(data.activeSessionNumber).trim() !== "";

  if (
    hasSelectedSession &&
    hasActiveSession &&
    Number(data.selectedSessionNumber) !== Number(data.activeSessionNumber)
  ) {
    return {
      valid: false,
      error: `Phản hồi máy chủ mâu thuẫn buổi học (selectedSessionNumber=${String(
        data.selectedSessionNumber
      )}, activeSessionNumber=${String(
        data.activeSessionNumber
      )}). Đã giữ nguyên màn hình và khóa mọi thao tác ghi — vui lòng tải lại đúng buổi học.`,
      resolvedClassId: apiClassId || explicitClass,
      resolvedSessionNumber: null,
    };
  }

  const rawApiSession = hasSelectedSession
    ? data.selectedSessionNumber
    : hasActiveSession
    ? data.activeSessionNumber
    : undefined;
  const hasApiSession = hasSelectedSession || hasActiveSession;
  const parsedApiSession = hasApiSession ? Number(rawApiSession) : NaN;
  const validApiSession: 12 | 13 | 14 | null = [12, 13, 14].includes(
    parsedApiSession
  )
    ? (parsedApiSession as 12 | 13 | 14)
    : null;

  if (explicitClass && (!apiClassId || apiClassId !== explicitClass)) {
    return {
      valid: false,
      error: `Phản hồi máy chủ không khớp lớp học yêu cầu (yêu cầu ${explicitClass}, nhận ${
        apiClassId || "trống"
      }). Đã giữ nguyên màn hình và khóa mọi thao tác ghi — vui lòng tải lại đúng lớp học.`,
      resolvedClassId: apiClassId,
      resolvedSessionNumber: validApiSession,
    };
  }

  if (explicitSession !== undefined) {
    if (!validApiSession || validApiSession !== explicitSession) {
      return {
        valid: false,
        error: `Phản hồi máy chủ trả sai buổi học (yêu cầu Buổi ${explicitSession}, nhận ${
          hasApiSession ? `Buổi ${String(rawApiSession)}` : "trống"
        }). Đã giữ nguyên màn hình và khóa mọi thao tác ghi — vui lòng tải lại đúng buổi học.`,
        resolvedClassId: apiClassId || explicitClass,
        resolvedSessionNumber: validApiSession,
      };
    }
  } else if (hasApiSession && !validApiSession) {
    return {
      valid: false,
      error: `Phản hồi máy chủ trả buổi học không hợp lệ (${String(
        rawApiSession
      )}). Đã giữ nguyên màn hình và khóa mọi thao tác ghi — vui lòng tải lại.`,
      resolvedClassId: apiClassId || explicitClass,
      resolvedSessionNumber: null,
    };
  }

  const expectedClassId = explicitClass || apiClassId;
  const expectedSession: 12 | 13 | 14 | null =
    explicitSession ?? validApiSession ?? params.fallbackSessionNumber ?? null;

  if (data?.records !== undefined && !Array.isArray(data.records)) {
    return {
      valid: false,
      error:
        "Phản hồi danh sách bài SPCK không hợp lệ (records không phải mảng). Đã giữ nguyên màn hình và khóa mọi thao tác ghi — vui lòng tải lại.",
      resolvedClassId: expectedClassId,
      resolvedSessionNumber: expectedSession,
    };
  }

  const records: any[] = Array.isArray(data?.records) ? data.records : [];
  for (const rec of records) {
    if (!rec || typeof rec !== "object") continue;
    const recClassId = String(rec.classId || "")
      .trim()
      .toUpperCase();
    if (recClassId && expectedClassId && recClassId !== expectedClassId) {
      return {
        valid: false,
        error: `Dữ liệu học viên '${
          rec.studentId || "?"
        }' thuộc lớp ${recClassId} không khớp lớp ${expectedClassId}. Đã giữ nguyên màn hình và khóa mọi thao tác ghi — vui lòng tải lại đúng lớp học.`,
        resolvedClassId: expectedClassId,
        resolvedSessionNumber: expectedSession,
      };
    }

    const hasRecSessionNumber =
      rec.sessionNumber !== undefined &&
      rec.sessionNumber !== null &&
      String(rec.sessionNumber).trim() !== "";
    if (hasRecSessionNumber) {
      const recSess = Number(rec.sessionNumber);
      if (!expectedSession || recSess !== expectedSession) {
        return {
          valid: false,
          error: `Dữ liệu học viên '${
            rec.studentId || "?"
          }' thuộc Buổi ${String(rec.sessionNumber)} không khớp Buổi ${
            expectedSession ?? "?"
          }. Đã giữ nguyên màn hình và khóa mọi thao tác ghi — vui lòng tải lại đúng buổi học.`,
          resolvedClassId: expectedClassId,
          resolvedSessionNumber: expectedSession,
        };
      }
    }

    const hasRecActiveSession =
      rec.activeSessionNumber !== undefined &&
      rec.activeSessionNumber !== null &&
      String(rec.activeSessionNumber).trim() !== "";
    if (hasRecActiveSession) {
      const recActiveSess = Number(rec.activeSessionNumber);
      if (!expectedSession || recActiveSess !== expectedSession) {
        return {
          valid: false,
          error: `Dữ liệu học viên '${
            rec.studentId || "?"
          }' có activeSessionNumber Buổi ${String(
            rec.activeSessionNumber
          )} không khớp Buổi ${
            expectedSession ?? "?"
          }. Đã giữ nguyên màn hình và khóa mọi thao tác ghi — vui lòng tải lại đúng buổi học.`,
          resolvedClassId: expectedClassId,
          resolvedSessionNumber: expectedSession,
        };
      }
    }
  }

  return {
    valid: true,
    resolvedClassId: expectedClassId,
    resolvedSessionNumber: expectedSession,
  };
}

export function buildRowFromDbRecord(
  rec: SpckRecordRow,
  stu: StudentOption | undefined,
  targetSess: 12 | 13 | 14
): ScannedFolderUIItem {
  const screenshots = parseJsonSafe<string[]>(rec.screenshotsJson, []);
  const attachments = parseJsonSafe<string[]>(rec.attachmentsJson, []);
  const youtubeUrls = parseJsonSafe<string[]>(rec.youtubeUrlsJson, []);
  const relatedLinks = parseJsonSafe<RelatedLinkItem[]>(rec.relatedLinksJson, []);
  const quickTags = parseJsonSafe<string[]>(rec.quickTagsJson, []);
  const folderParts = (rec.localFolderPath || "").split(/[\\/]/).filter(Boolean);
  const folderName = folderParts[folderParts.length - 1] || stu?.fullName || rec.studentId;
  const fallbackName = stu?.fullName || rec.studentId;
  const rawRecSessionValue =
    (rec as { sessionNumber?: number | string | null }).sessionNumber ??
    rec.activeSessionNumber;
  const parsedRecSession =
    rawRecSessionValue !== undefined &&
    rawRecSessionValue !== null &&
    String(rawRecSessionValue).trim() !== ""
      ? Number(rawRecSessionValue)
      : NaN;
  const resolvedSourceSession: 12 | 13 | 14 = [12, 13, 14].includes(
    parsedRecSession
  )
    ? (parsedRecSession as 12 | 13 | 14)
    : targetSess;
  const rawTitle = rec.projectTitle || `SPCK ${fallbackName}`;
  const formattedTitle =
    resolvedSourceSession !== targetSess ||
    rec.activeSessionNumber === targetSess ||
    parsedRecSession === targetSess
      ? rawTitle
      : formatUiSessionTitle(rawTitle, targetSess, fallbackName);
  const reviewedFileHashes = extractReviewedFileHashesFromRecord(rec);

  return {
    folderName,
    folderPath: rec.localFolderPath || "",
    assignedStudentId: rec.studentId,
    matchScore: typeof rec.matchScore === "number" ? rec.matchScore : 1.0,
    requiresManualConfirmation: Number(rec.isConfirmedByTeacher) !== 1,
    isConfirmedByTeacher: Number(rec.isConfirmedByTeacher) === 1,
    warningReasons:
      Number(rec.isConfirmedByTeacher) !== 1
        ? ["Cần giáo viên xác nhận ghép nối studentId trước khi duyệt."]
        : [],
    projectTitle: formattedTitle,
    baseProjectTitle: rec.baseProjectTitle || stripUiSessionSuffix(formattedTitle),
    thumbnailPath: rec.thumbnailPath || "",
    screenshots,
    attachments,
    youtubeUrlsText: youtubeUrls.join("\n"),
    relatedLinksText: serializeRelatedLinksToText(relatedLinks),
    quickTags,
    teacherNote: rec.teacherNote || "",
    includePresentation: resolvedSourceSession === 14,
    teacherComment: rec.teacherComment || "",
    contentHash: rec.contentHash || "",
    status: rec.status || "DRAFT",
    verifiedAt: rec.verifiedAt,
    errorMessage: rec.errorMessage,
    sessionResults: parseSessionResultsMap(rec.sessionResultsJson),
    sessionHistory: rec.sessionHistory,
    draftVersion: rec.draftVersion,
    hasNewerSharedResources: Boolean(rec.hasNewerSharedResources),
    isDefaultProductTitle:
      rec.isDefaultProductTitle !== undefined
        ? rec.isDefaultProductTitle
        : isDefaultUiProductTitle(formattedTitle, stu?.fullName),
    thumbnailInspection: rec.thumbnailInspection,
    hasPortalBackup: Boolean(rec.hasPortalBackup),
    ...(reviewedFileHashes !== undefined ? { reviewedFileHashes } : {}),
    sourceClassId: String(rec.classId || "").trim().toUpperCase() || undefined,
    sourceSessionNumber: resolvedSourceSession,
    isDirty: false,
  } as ScannedFolderUIItem;
}

export function getDemoScoreItemsForClassUi(
  classId?: string | null,
  isRobotics?: boolean
): Array<{
  key: keyof Session14DemoScoresUI;
  label: string;
  max: number;
}> {
  if (isLegoRoboticsClassUi(classId)) {
    return DEMO_SCORE_ITEMS_LEGO_ROBOTICS_UI;
  }
  const s = String(classId || "").trim().toUpperCase();
  const detectedRobotics =
    isRobotics === true ||
    (isRobotics !== false &&
      s !== "" &&
      /(?:^|[-_\s])(ROB|ROBO|ROBOT|ROBOTICS|PREB|PREA|PREI|ARM|ARMA|ARMB|ARMI|SEM|SEMA|SEMB|SEMI|EV3|VEX|SPIKE|WEDO|ARDUINO)[A-Z0-9]*\b/i.test(
        s
      ));
  if (detectedRobotics) {
    return DEMO_SCORE_ITEMS_ROBOTICS_UI;
  }
  const match = s.match(
    /(?:^|[-_\s])(GMB|GMA|GMI|PTA|PTI|PSI|PTB|SB|SA|SI|GB|GA|GI|JSB|JSA|JSI|CSB|CSA|CSI)(?:\d|$|[-_\s])/i
  );
  const token = match ? match[1].toUpperCase() : "";
  let limits: Record<keyof Session14DemoScoresUI, number> = {
    algorithm: 1.5,
    creativity: 1.0,
    communication: 0.5,
    problemSolving: 1.0,
    computerSkills: 1.0,
  };
  if (["GB", "GA", "GI", "GMB", "GMA", "GMI"].includes(token)) {
    limits = {
      algorithm: 2.0,
      creativity: 1.0,
      communication: 0.5,
      problemSolving: 0.5,
      computerSkills: 1.0,
    };
  } else if (token === "SB") {
    limits = {
      algorithm: 2.5,
      creativity: 1.0,
      communication: 0.5,
      problemSolving: 0.5,
      computerSkills: 0.5,
    };
  } else if (token === "SA" || token === "SI") {
    limits = {
      algorithm: 2.5,
      creativity: 0.5,
      communication: 0.5,
      problemSolving: 0.5,
      computerSkills: 1.0,
    };
  } else if (token === "PTI" || token === "PSI") {
    limits = {
      algorithm: 2.0,
      creativity: 1.0,
      communication: 0.5,
      problemSolving: 1.0,
      computerSkills: 0.5,
    };
  } else if (token === "JSI") {
    limits = {
      algorithm: 1.75,
      creativity: 1.0,
      communication: 0.5,
      problemSolving: 0.75,
      computerSkills: 1.0,
    };
  } else if (token === "CSA") {
    limits = {
      algorithm: 2.0,
      creativity: 0.5,
      communication: 1.0,
      problemSolving: 0.75,
      computerSkills: 0.75,
    };
  } else if (token === "CSI") {
    limits = {
      algorithm: 2.0,
      creativity: 0.5,
      communication: 1.0,
      problemSolving: 1.0,
      computerSkills: 0.5,
    };
  }

  return DEMO_SCORE_ITEMS_UI.map((item) => ({
    ...item,
    max: limits[item.key] ?? item.max,
  }));
}

export function resolveStudentAwardLabel(
  ev?: Session14EvalItemUI | null,
  fallbackAwardMap?: Map<string, string>
): string {
  if (!ev) return "";
  if (
    ev.awardTier === "COMPLETED" ||
    ev.awardTier === "PARTICIPANT" ||
    ev.awardTier === "UNSCORED"
  ) {
    return "";
  }
  const isNonPodiumLabel = (s: string) =>
    /^(hoàn\s*thành\b|tham\s*gia\b|completed\b|participant\b|unscored\b|none|-)/i.test(
      s.trim()
    );
  if (
    typeof ev.awardLabel === "string" &&
    ev.awardLabel.trim() &&
    !isNonPodiumLabel(ev.awardLabel)
  ) {
    return ev.awardLabel.trim();
  }
  if (
    typeof ev.awardRank === "string" &&
    ev.awardRank.trim() &&
    !/^\d+$/.test(ev.awardRank.trim()) &&
    !isNonPodiumLabel(ev.awardRank)
  ) {
    return ev.awardRank.trim();
  }
  if (
    typeof ev.demoAwardRank === "string" &&
    ev.demoAwardRank.trim() &&
    !isNonPodiumLabel(ev.demoAwardRank)
  ) {
    return ev.demoAwardRank.trim();
  }
  if (typeof ev.awardRanking === "string" && ev.awardRanking.trim()) {
    const cleaned = ev.awardRanking.replace(/\s*\([^)]*\)\s*$/, "").trim();
    if (cleaned && !isNonPodiumLabel(cleaned)) return cleaned;
  }
  const fallback = fallbackAwardMap?.get(ev.studentId);
  if (fallback && !isNonPodiumLabel(fallback)) return fallback;
  const numRank =
    typeof ev.awardRank === "number"
      ? ev.awardRank
      : typeof ev.awardRank === "string" && /^\d+$/.test(ev.awardRank.trim())
      ? Number(ev.awardRank.trim())
      : null;
  if (numRank === 1) return "Giải Nhất";
  if (numRank === 2) return "Giải Nhì";
  if (numRank === 3) return "Giải Ba";
  return "";
}

export function computeClientFallbackAwardMap(
  evals: Session14EvalItemUI[],
  activeStudentIds?: Set<string>
): Map<string, string> {
  const map = new Map<string, string>();
  if (!Array.isArray(evals) || evals.length === 0) return map;

  const rawScoreOf = (ev: Session14EvalItemUI): number => {
    if (
      typeof ev.demoRawTotalScore === "number" &&
      Number.isFinite(ev.demoRawTotalScore)
    ) {
      return ev.demoRawTotalScore;
    }
    if (
      typeof ev.demoRawScore3dp === "number" &&
      Number.isFinite(ev.demoRawScore3dp)
    ) {
      return ev.demoRawScore3dp;
    }
    return Number(ev.demoTotalScore) || 0;
  };

  const eligible = evals.filter((ev) => {
    if (!ev?.studentId) return false;
    if (activeStudentIds && activeStudentIds.size > 0 && !activeStudentIds.has(ev.studentId)) {
      return false;
    }
    return rawScoreOf(ev) > 0;
  });

  if (eligible.length === 0) return map;

  const scoreOf = (ev: Session14EvalItemUI): number =>
    Math.round(rawScoreOf(ev) * 1000) / 1000;

  const distinctScores = Array.from(new Set(eligible.map(scoreOf))).sort(
    (a, b) => b - a
  );
  const rankLabels = ["Giải Nhất", "Giải Nhì", "Giải Ba"] as const;

  for (let tierIdx = 0; tierIdx < Math.min(3, distinctScores.length); tierIdx++) {
    const targetScore = distinctScores[tierIdx];
    const tied = eligible.filter((ev) => Math.abs(scoreOf(ev) - targetScore) < 0.0005);
    const label =
      tied.length > 1 ? `Đồng ${rankLabels[tierIdx]}` : rankLabels[tierIdx];
    for (const ev of tied) {
      map.set(ev.studentId, label);
    }
  }
  return map;
}

export function formatAwardBadgeMeta(awardText?: string | null): {
  label: string;
  shortText: string;
  emoji: string;
  icon: string;
  tone: "gold" | "silver" | "bronze" | "other";
  toneClass: string;
} | null {
  const clean = String(awardText || "").trim();
  if (!clean) return null;
  if (/nhất|top\s*1|hạng\s*1/i.test(clean)) {
    return {
      label: clean,
      shortText: clean,
      emoji: "🥇",
      icon: "🥇",
      tone: "gold",
      toneClass:
        "bg-amber-500/20 border border-amber-400/70 text-amber-200 font-bold",
    };
  }
  if (/nhì|top\s*2|hạng\s*2/i.test(clean)) {
    return {
      label: clean,
      shortText: clean,
      emoji: "🥈",
      icon: "🥈",
      tone: "silver",
      toneClass:
        "bg-sky-500/20 border border-sky-400/60 text-sky-200 font-bold",
    };
  }
  if (/ba|top\s*3|hạng\s*3/i.test(clean)) {
    return {
      label: clean,
      shortText: clean,
      emoji: "🥉",
      icon: "🥉",
      tone: "bronze",
      toneClass:
        "bg-orange-500/20 border border-orange-400/60 text-orange-200 font-bold",
    };
  }
  return {
    label: clean,
    shortText: clean,
    emoji: "🏅",
    icon: "🏅",
    tone: "other",
    toneClass:
      "bg-indigo-500/20 border border-indigo-400/60 text-indigo-200 font-semibold",
  };
}

export function escapeHtmlText(raw: string): string {
  return String(raw || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function htmlSummaryToPlainText(rawHtmlOrText?: string | null): string {
  const src = String(rawHtmlOrText || "").trim();
  if (!src) return "";
  if (!/<[a-z][\s\S]*>/i.test(src)) return src;
  return src
    .replace(/<\s*br\s*\/?>/gi, "\n")
    .replace(/<\/\s*(?:p|div|li|h[1-6])\s*>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\r?\n{3,}/g, "\n\n")
    .trim();
}

export function plainTextSummaryToHtml(plainText?: string | null): string {
  const lines = String(plainText || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) return "";
  return lines
    .map((line, idx) => {
      if (idx === 0 && /^BUỔI\s*14|^TỔNG\s*KẾT/i.test(line)) {
        return `<p><strong>${escapeHtmlText(line)}</strong></p>`;
      }
      if (/^KẾT\s*QUẢ/i.test(line)) {
        return `<p><strong>${escapeHtmlText(line)}</strong></p>`;
      }
      const colonIdx = line.indexOf(":");
      if (
        !/^-\s/.test(line) &&
        colonIdx > 0 &&
        colonIdx <= 68 &&
        /(?:Giải\s*(?:Nhất|Nhì|Ba)|Đồng\s*Giải|Hoàn\s*thành|Vinh\s*danh|Tuyên\s*dương|Ghi\s*nhận)/i.test(
          line.slice(0, colonIdx)
        )
      ) {
        const prefix = line.slice(0, colonIdx + 1);
        const rest = line.slice(colonIdx + 1);
        return `<p><strong>${escapeHtmlText(prefix)}</strong>${escapeHtmlText(rest)}</p>`;
      }
      return `<p>${escapeHtmlText(line)}</p>`;
    })
    .join("");
}

export function buildDefaultSession14ClassSummaryText(
  classId: string,
  evals: Session14EvalItemUI[],
  activeStudentIds?: Set<string>
): string {
  const cid = String(classId || "").trim().toUpperCase();
  if (!cid || !Array.isArray(evals) || evals.length === 0) return "";

  const activeEvals = evals.filter((ev) => {
    if (!ev?.studentId) return false;
    if (activeStudentIds && activeStudentIds.size > 0 && !activeStudentIds.has(ev.studentId)) {
      return false;
    }
    return true;
  });
  if (activeEvals.length === 0) return "";

  const fallbackMap = computeClientFallbackAwardMap(activeEvals, activeStudentIds);
  const scored = activeEvals.filter((ev) => {
    const raw =
      typeof ev.demoRawScore3dp === "number" && Number.isFinite(ev.demoRawScore3dp)
        ? ev.demoRawScore3dp
        : Number(ev.demoTotalScore) || 0;
    return raw > 0;
  });

  if (scored.length === 0) {
    return [
      `BUỔI 14: TỔNG KẾT CUỐI KHÓA — LỚP ${cid}`,
      `👏 Ghi nhận ${activeEvals.length} học viên đã nỗ lực hoàn thành chặng đường khóa học: ${activeEvals
        .map((e) => e.fullName || e.studentId)
        .join(", ")}.`,
    ].join("\n");
  }

  const firstGroup: Session14EvalItemUI[] = [];
  const secondGroup: Session14EvalItemUI[] = [];
  const thirdGroup: Session14EvalItemUI[] = [];
  const restGroup: Session14EvalItemUI[] = [];

  for (const ev of scored) {
    const award = resolveStudentAwardLabel(ev, fallbackMap);
    if (/nhất/i.test(award)) firstGroup.push(ev);
    else if (/nhì/i.test(award)) secondGroup.push(ev);
    else if (/ba/i.test(award)) thirdGroup.push(ev);
    else restGroup.push(ev);
  }

  const lines: string[] = [
    `BUỔI 14: TỔNG KẾT CUỐI KHÓA & VINH DANH BẢO VỆ DỰ ÁN (DEMO DAY) — LỚP ${cid}`,
    "KẾT QUẢ VINH DANH TỪ BAN GIÁM KHẢO:",
  ];
  if (firstGroup.length > 0) {
    const lbl = firstGroup.length > 1 ? "Đồng Giải Nhất" : "Giải Nhất";
    lines.push(
      `🥇 ${lbl}: ${firstGroup.map((e) => e.fullName || e.studentId).join(", ")}.`
    );
  }
  if (secondGroup.length > 0) {
    const lbl = secondGroup.length > 1 ? "Đồng Giải Nhì" : "Giải Nhì";
    lines.push(
      `🥈 ${lbl}: ${secondGroup.map((e) => e.fullName || e.studentId).join(", ")}.`
    );
  }
  if (thirdGroup.length > 0) {
    const lbl = thirdGroup.length > 1 ? "Đồng Giải Ba" : "Giải Ba";
    lines.push(
      `🥉 ${lbl}: ${thirdGroup.map((e) => e.fullName || e.studentId).join(", ")}.`
    );
  }
  if (restGroup.length > 0) {
    lines.push("👏 Tuyên dương các học viên đã hoàn thành dự án cuối khóa:");
    for (const e of restGroup) {
      lines.push(`- ${e.fullName || e.studentId}`);
    }
  }
  return lines.join("\n");
}

const spckUiHelpersBundle = {
  SPCK_SYNC_VERSION_CONFLICT_MESSAGE,
  normalizeSpckFolderPath,
  getSpckRowIdentityKey,
  getSpckRowRenderKeys,
  getSpckRowCacheKey,
  isSameSpckRow,
  findDuplicateAssignedFolderPaths,
  hasUnresolvedFolderConflict,
  updateSpckRowInList,
  selectSpckRowsForAiGeneration,
  mergeSpckServerRecordSafely,
  DEFAULT_SPCK_TAGS,
  SESSION14_SPCK_TAGS,
  COMPETENCY_ITEMS_UI,
  COMPETENCY_ITEMS_LEGO_UI,
  DEMO_SCORE_ITEMS_UI,
  DEMO_SCORE_ITEMS_ROBOTICS_UI,
  DEMO_SCORE_ITEMS_LEGO_ROBOTICS_UI,
  isLegoRoboticsClassUi,
  isRoboticsClassUi,
  isGameMakerGxClassUi,
  getCompetencyItemsForClassUi,
  extractSession14TagLabelsFromConfig,
  getStageMeta,
  stripUiSessionSuffix,
  formatUiSessionTitle,
  isDefaultUiProductTitle,
  classifyUiLinkCategory,
  parseJsonSafe,
  parseJsonArraySafe,
  escapeHtmlText,
  parseSessionResultsMap,
  getSessionSlotDisplay,
  serializeRelatedLinksToText,
  parseRelatedLinksFromText,
  parseYoutubeUrlsFromText,
  getRowReadinessSummary,
  isValidYoutubeVideoUrl,
  extractVisibleSpckCommentPlainText,
  computeSpckQcSoftWarnings,
  validateSpckListResponseScope,
  buildRowFromDbRecord,
  getDemoScoreItemsForClassUi,
  resolveStudentAwardLabel,
  computeClientFallbackAwardMap,
  formatAwardBadgeMeta,
  htmlSummaryToPlainText,
  plainTextSummaryToHtml,
  buildDefaultSession14ClassSummaryText,
  normalizeReviewedFileHashKey,
  lookupReviewedFileHash,
  extractReviewedFileHashesFromRecord,
  mergeRowReviewedFileHashes,
};

if (typeof console !== "undefined" && console && typeof console === "object") {
  (console as unknown as { __mindxSpckUiHelpers?: typeof spckUiHelpersBundle }).__mindxSpckUiHelpers =
    spckUiHelpersBundle;
}
