import fs from "node:fs";
import path from "node:path";
import {
  getDb,
  isDefaultSpckProductTitle,
  normalizeSpckFolderKey,
  spckSessionRepo,
  spckUploadRepo,
  validateSpckTitleLength,
  withRequestScopedFileSha256Cache,
  type SpckSessionSlotNumber,
} from "@/lib/db/sqlite";
import {
  classifySpckRelatedLink,
  inspectSpckThumbnail,
  isCourseExemptFromSpck,
  resolveDefaultSpckClassFolder,
  resolveStudentFolderInsideClassRoot,
} from "@/lib/local-files/spck-scanner";
import { resolveValidAppShotResources } from "@/lib/local-files/spck-app-screenshotter";
import {
  getDemoSheetTitleForClass,
  getSavedCourseTemplatePath,
  resolveSession14DemoDate,
} from "@/lib/playwright/spck-demo-sheet";
import {
  CODING_SPCK_COURSE_FOLDER_MAP,
  detectCoursePrefixFromClassId,
} from "@/lib/playwright/spck-drive-uploader";
import { listStudents } from "@/lib/classes/class-directory";

export interface SpckClassOption {
  classId: string;
  className: string;
  currentSessionNumber: number;
  maxSessionNumber: number;
  spckSessions: number[];
  status?: string;
  session14Date?: string;
  endDate?: string;
  isSubstitute?: boolean;
  isTransferredOut?: boolean;
  substituteSource?: "AUTO" | "MANUAL";
  substituteMainTeacher?: string;
  substituteSessions?: number[];
  substituteDismissed?: boolean;
  needsSync?: boolean;
}

export function getClassDemoSheetMeta(classId: string) {
  if (!classId) return null;
  const coursePrefix = detectCoursePrefixFromClassId(classId);
  const sheetTitle = getDemoSheetTitleForClass(classId);
  const { demoDate, evalDate } = resolveSession14DemoDate(classId);
  const hasCourseDemoTemplate = Boolean(getSavedCourseTemplatePath(classId));
  const hasCourseDriveFolder = Boolean(
    coursePrefix && CODING_SPCK_COURSE_FOLDER_MAP[coursePrefix]
  );
  let latestDemoSheetUrl = "";
  try {
    const row = getDb()
      .prepare(
        `SELECT message FROM job_logs WHERE classId = ? AND jobType = 'SPCK_DEMO_SHEET' AND level = 'SUCCESS' ORDER BY id DESC LIMIT 1`
      )
      .get(classId) as { message?: string } | undefined;
    const match = row?.message?.match(
      /https:\/\/docs\.google\.com\/spreadsheets\/d\/[a-zA-Z0-9_-]+\/[^\s]*/
    );
    if (match) {
      latestDemoSheetUrl = match[0];
    }
  } catch {
    // ignore
  }
  const exempt =
    coursePrefix === "PTB" ||
    coursePrefix === "CSB" ||
    isCourseExemptFromSpck(classId);
  return {
    coursePrefix,
    sheetTitle,
    demoDate,
    evalDate,
    latestDemoSheetUrl,
    spckExempt: exempt,
    demoExempt: exempt,
    hasCourseDemoTemplate,
    hasCourseDriveFolder,
  };
}

export function buildEnrichedClassSpckRecords(
  classId: string,
  sessionNumber: SpckSessionSlotNumber = 12
) {
  if (!classId) return [];
  return withRequestScopedFileSha256Cache(() => {
    const rawRecords = spckUploadRepo.findByClass(classId);
    const existingStudentIdSet = new Set(rawRecords.map((r) => r.studentId));
    const students = listStudents(classId, { activeOnly: false });
    const studentMap = new Map(students.map((s) => [s.studentId, s]));
    const syntheticAbsentStudents =
      sessionNumber === 14
        ? []
        : students.filter((s) => {
            if (s.isActive === 0 || existingStudentIdSet.has(s.studentId)) return false;
            const attMap = spckSessionRepo.getStudentSessionAttendanceMap(
              classId,
              s.studentId
            );
            return attMap["12"] === "ABSENT" || attMap["13"] === "ABSENT";
          });
    const combinedRecords = [
      ...rawRecords.map((r) => ({ rawRec: r, isSyntheticAbsent: false })),
      ...syntheticAbsentStudents.map((s) => ({
        rawRec: {
          classId,
          studentId: s.studentId,
          localFolderPath: "",
          matchScore: 1,
          isConfirmedByTeacher: 1,
          projectTitle: "",
          thumbnailPath: "",
          screenshotsJson: "[]",
          attachmentsJson: "[]",
          youtubeUrlsJson: "[]",
          relatedLinksJson: "[]",
          quickTagsJson: "[]",
          teacherNote: "",
          teacherComment: "",
          status: "DRAFT" as const,
          contentHash: "",
          errorMessage: null,
          approvedSessionNumber: null,
        },
        isSyntheticAbsent: true,
      })),
    ];
    const defaultClassFolder = resolveDefaultSpckClassFolder(classId, {
      createIfMissing: false,
    });

    // R1 / P1-PERF: Precompute class-wide 3-session (12, 13, 14) folder ownership ONCE per list call
    // inside `withRequestScopedFileSha256Cache` so `buildStudentSessionHistorySummary` and
    // `hasNewerSharedResources` run in O(N) with zero inner DB scans or duplicate Windows realpathSync syscalls.
    const folderKeyCache = new Map<string, string>();
    const cachedFolderKey = (raw?: string | null): string => {
      const s = String(raw || "").trim();
      if (!s) return "";
      const hit = folderKeyCache.get(s);
      if (hit !== undefined) return hit;
      const norm = normalizeSpckFolderKey(s);
      folderKeyCache.set(s, norm);
      return norm;
    };
    const allClassSessionFolderRows = getDb()
      .prepare(
        `SELECT studentId, sessionNumber, localFolderPath
         FROM spck_session_submissions
         WHERE classId = ? AND TRIM(COALESCE(localFolderPath, '')) != ''`
      )
      .all(classId) as Array<{
      studentId: string;
      sessionNumber: number;
      localFolderPath: string;
    }>;
    const sessionOwnersBySlot: Record<12 | 13 | 14, Map<string, Set<string>>> = {
      12: new Map(),
      13: new Map(),
      14: new Map(),
    };
    const anySessionOwnersByFolderKey = new Map<string, Set<string>>();
    const addOwner = (map: Map<string, Set<string>>, fk: string, sid: string) => {
      let set = map.get(fk);
      if (!set) {
        set = new Set<string>();
        map.set(fk, set);
      }
      set.add(sid);
    };
    for (const sRow of allClassSessionFolderRows) {
      const fk = cachedFolderKey(sRow.localFolderPath);
      const sn = Number(sRow.sessionNumber);
      if (!fk || (sn !== 12 && sn !== 13 && sn !== 14)) continue;
      addOwner(sessionOwnersBySlot[sn as 12 | 13 | 14], fk, sRow.studentId);
      addOwner(anySessionOwnersByFolderKey, fk, sRow.studentId);
    }
    const effectiveOwnersBySlot: Record<12 | 13 | 14, Map<string, Set<string>>> = {
      12: new Map(),
      13: new Map(),
      14: new Map(),
    };
    for (const slot of [12, 13, 14] as const) {
      for (const [fk, set] of sessionOwnersBySlot[slot].entries()) {
        effectiveOwnersBySlot[slot].set(fk, new Set(set));
      }
      for (const uRec of rawRecords) {
        const fk = cachedFolderKey(uRec.localFolderPath);
        if (!fk) continue;
        const inTarget = sessionOwnersBySlot[slot].get(fk)?.has(uRec.studentId) ?? false;
        const inAny = anySessionOwnersByFolderKey.get(fk)?.has(uRec.studentId) ?? false;
        if (inAny && !inTarget) continue;
        addOwner(effectiveOwnersBySlot[slot], fk, uRec.studentId);
      }
    }
    const isSharedFolderOwnedByOtherAtSlotFast = (
      slot: 12 | 13 | 14,
      sid: string,
      sharedFolder?: string | null
    ): boolean => {
      const fk = cachedFolderKey(sharedFolder);
      if (!fk) return false;
      const owners = effectiveOwnersBySlot[slot].get(fk);
      if (!owners || owners.size === 0) return false;
      for (const ownerId of owners) {
        if (ownerId !== sid) return true;
      }
      return false;
    };

    return combinedRecords.map(({ rawRec, isSyntheticAbsent }) => {
      const stu = studentMap.get(rawRec.studentId);
      const sessionHistory = spckSessionRepo.buildStudentSessionHistorySummary(
        classId,
        rawRec.studentId,
        {
          isSharedFolderOwnedByOther: (slot, folderPath) =>
            isSharedFolderOwnedByOtherAtSlotFast(slot, rawRec.studentId, folderPath),
        }
      );
      const rec = isSyntheticAbsent
        ? rawRec
        : spckUploadRepo.findOne(classId, rawRec.studentId) || rawRec;
      const sessRow = isSyntheticAbsent
        ? spckSessionRepo.findOne(classId, rec.studentId, sessionNumber) || {
            classId,
            studentId: rec.studentId,
            sessionNumber,
            stageNumber: (sessionNumber === 14 ? 2 : 1) as 1 | 2,
            stageCode: (sessionNumber === 14 ? "GD2" : "GD1") as "GD1" | "GD2",
            localFolderPath: "",
            isConfirmedByTeacher: 1,
            projectTitle: "",
            thumbnailPath: "",
            screenshotsJson: "[]",
            attachmentsJson: "[]",
            youtubeUrlsJson: "[]",
            relatedLinksJson: "[]",
            quickTagsJson: "[]",
            teacherNote: "",
            teacherComment: "",
            draftStatus: "DRAFT" as const,
            draftVersion: 0,
            isDraftInitialized: 0,
            approvedContentHash: "",
            approvedSnapshotJson: "{}",
            approvedAt: null,
            lastAttemptStatus: null,
            lastAttemptHash: "",
            lastAttemptAt: null,
            lastErrorMessage: null,
            lastVerifiedHash: "",
            lastVerifiedAt: null,
            lastVerifiedSnapshotJson: "{}",
            lastVerifiedLmsWorkId: null,
            missingLegacySnapshot: 0,
          }
        : spckSessionRepo.getOrInitSessionDraft(
            classId,
            rec.studentId,
            sessionNumber,
            stu?.fullName
          );
      const isInitializedSession = Number(sessRow.isDraftInitialized ?? 0) === 1;
      let effectiveLocalFolderPath = isInitializedSession
        ? sessRow.localFolderPath || ""
        : sessRow.localFolderPath || rec.localFolderPath || "";
      if (
        defaultClassFolder &&
        effectiveLocalFolderPath &&
        (/[\\/]data[\\/]spck[\\/]/i.test(effectiveLocalFolderPath) ||
          (/^f:[\\/]mindx_spck_final(?:[\\/]|$)/i.test(effectiveLocalFolderPath) &&
            !fs.existsSync(effectiveLocalFolderPath))) &&
        fs.existsSync(defaultClassFolder)
      ) {
        const candidateInDefault = resolveStudentFolderInsideClassRoot(
          defaultClassFolder,
          stu?.fullName || path.basename(effectiveLocalFolderPath),
          rec.studentId
        );
        if (candidateInDefault && fs.existsSync(candidateInDefault)) {
          effectiveLocalFolderPath = candidateInDefault;
        }
      }
      let activeThumb = isInitializedSession
        ? sessRow.thumbnailPath || ""
        : sessRow.thumbnailPath || rec.thumbnailPath || "";
      const activeTitle = sessRow.projectTitle || rec.projectTitle || "";
      const activeComment = sessRow.teacherComment ?? "";
      let activeScreensJson = isInitializedSession
        ? sessRow.screenshotsJson || "[]"
        : sessRow.screenshotsJson || rec.screenshotsJson || "[]";
      const activeAttachJson = isInitializedSession
        ? sessRow.attachmentsJson || "[]"
        : sessRow.attachmentsJson || rec.attachmentsJson || "[]";
      const activeYtJson = isInitializedSession
        ? sessRow.youtubeUrlsJson || "[]"
        : sessRow.youtubeUrlsJson || rec.youtubeUrlsJson || "[]";
      const activeLinksJson = isInitializedSession
        ? sessRow.relatedLinksJson || "[]"
        : sessRow.relatedLinksJson || rec.relatedLinksJson || "[]";

      let effectiveDraftVersion = sessRow.draftVersion;
      // [F07] NEVER auto-heal missing thumbnail/screenshots on frozen or in-flight submissions
      // (APPROVED, VERIFIED, PENDING_VERIFICATION, SAVING, or lastVerifiedAt set) so file drift
      // NEVER permanently corrupts submitted rows or their integrity hashes!
      if (
        !isSyntheticAbsent &&
        sessRow.draftStatus !== "APPROVED" &&
        sessRow.draftStatus !== "VERIFIED" &&
        sessRow.draftStatus !== "PENDING_VERIFICATION" &&
        sessRow.draftStatus !== "SAVING" &&
        !sessRow.lastVerifiedAt
      ) {
        let parsedActiveScreens: string[] = [];
        try {
          const p = JSON.parse(activeScreensJson);
          if (Array.isArray(p)) parsedActiveScreens = p;
        } catch {}
        const healedRes = resolveValidAppShotResources({
          localFolderPath: effectiveLocalFolderPath,
          thumbnailPath: activeThumb,
          screenshots: parsedActiveScreens,
        });
        if (healedRes.healed) {
          activeThumb = healedRes.thumbnailPath;
          activeScreensJson = JSON.stringify(healedRes.screenshots);
          try {
            const db = getDb();
            const healSessRes = db
              .prepare(
                `UPDATE spck_session_submissions
                 SET thumbnailPath = ?,
                     screenshotsJson = ?,
                     draftVersion = COALESCE(draftVersion, 1) + 1
                 WHERE classId = ? AND studentId = ? AND sessionNumber = ?
                   AND draftStatus NOT IN ('APPROVED', 'VERIFIED', 'PENDING_VERIFICATION', 'SAVING')
                   AND lastVerifiedAt IS NULL`
              )
              .run(
                activeThumb,
                activeScreensJson,
                classId,
                rec.studentId,
                sessionNumber
              );
            if (healSessRes.changes === 1) {
              effectiveDraftVersion = Number(effectiveDraftVersion ?? 0) + 1;
            }
            if (
              rec.status !== "APPROVED" &&
              rec.status !== "VERIFIED" &&
              rec.status !== "PENDING_VERIFICATION" &&
              rec.status !== "SAVING" &&
              (!isInitializedSession ||
                normalizeSpckFolderKey(rec.localFolderPath) ===
                  normalizeSpckFolderKey(effectiveLocalFolderPath))
            ) {
              db.prepare(
                `UPDATE spck_uploads
                 SET thumbnailPath = ?, screenshotsJson = ?
                 WHERE classId = ? AND studentId = ?
                   AND status NOT IN ('APPROVED', 'VERIFIED', 'PENDING_VERIFICATION', 'SAVING')`
              ).run(activeThumb, activeScreensJson, classId, rec.studentId);
            }
          } catch {}
        }
      }

      let classifiedLinks: Array<{
        name: string;
        url: string;
        category: string;
        categoryLabel: string;
      }> = [];
      try {
        const parsed = JSON.parse(activeLinksJson);
        if (Array.isArray(parsed)) {
          classifiedLinks = parsed
            .filter((l) => l && l.url)
            .map((l) => {
              const cls = classifySpckRelatedLink(l);
              return {
                name: String(l.name || l.url),
                url: String(l.url),
                category: cls.category,
                categoryLabel: cls.categoryLabel,
              };
            });
        }
      } catch {}

      const titleCheck = validateSpckTitleLength(activeTitle, sessionNumber);
      const isDefaultTitle = isDefaultSpckProductTitle(activeTitle, stu?.fullName);
      const thumbInspection = inspectSpckThumbnail(activeThumb);
      let hasPortalBackup = false;
      if (effectiveLocalFolderPath) {
        try {
          const prevBackupRoot = path.join(effectiveLocalFolderPath, "_spck_prev_backup");
          hasPortalBackup =
            fs.existsSync(path.join(prevBackupRoot, "latest")) ||
            fs.existsSync(path.join(prevBackupRoot, "protected"));
        } catch {
          hasPortalBackup = false;
        }
      }

      return {
        ...rec,
        localFolderPath: effectiveLocalFolderPath,
        isConfirmedByTeacher: isInitializedSession
          ? Number(sessRow.isConfirmedByTeacher ?? 0)
          : rec.isConfirmedByTeacher,
        hasPortalBackup,
        sessionNumber,
        projectTitle: activeTitle,
        thumbnailPath: activeThumb,
        screenshotsJson: activeScreensJson,
        attachmentsJson: activeAttachJson,
        youtubeUrlsJson: activeYtJson,
        relatedLinksJson: JSON.stringify(classifiedLinks),
        teacherComment: activeComment,
        teacherNote: sessRow.teacherNote || "",
        quickTagsJson: sessRow.quickTagsJson || "[]",
        draftVersion: effectiveDraftVersion,
        status: sessRow.draftStatus,
        errorMessage:
          sessionHistory.sessions[String(sessionNumber) as "12" | "13" | "14"]
            ?.displayState === "ABSENT_EXEMPT"
            ? null
            : sessRow.lastErrorMessage ?? rec.errorMessage ?? null,
        contentHash:
          sessRow.approvedContentHash ||
          (rec.approvedSessionNumber === sessionNumber ? rec.contentHash : "") ||
          "",
        hasNewerSharedResources: (() => {
          const sharedFk = cachedFolderKey(rec.localFolderPath);
          const sessFk = cachedFolderKey(sessRow.localFolderPath);
          const hasFieldDiff =
            sharedFk !== sessFk
              ? Boolean(rec.localFolderPath && rec.localFolderPath.trim())
              : (rec.thumbnailPath || "") !== (sessRow.thumbnailPath || "") ||
                (rec.screenshotsJson || "[]") !== (sessRow.screenshotsJson || "[]") ||
                (rec.attachmentsJson || "[]") !== (sessRow.attachmentsJson || "[]") ||
                (rec.youtubeUrlsJson || "[]") !== (sessRow.youtubeUrlsJson || "[]") ||
                (rec.relatedLinksJson || "[]") !== (sessRow.relatedLinksJson || "[]");
          if (!hasFieldDiff) return false;
          return !isSharedFolderOwnedByOtherAtSlotFast(
            sessionNumber,
            rec.studentId,
            rec.localFolderPath
          );
        })(),
        thumbnailInspection: thumbInspection,
        classifiedRelatedLinks: classifiedLinks,
        titleValidation: {
          ...titleCheck,
          isDefaultProductTitle: isDefaultTitle,
        },
        sessionHistory,
      };
    });
  });
}
