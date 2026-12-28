"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Loader2 } from "lucide-react";
import {
  FolderBrowserModal,
  SnapshotModal,
  Step1Header,
  StudentTable,
  SubmitBar,
  ToolsDrawer,
  useSpckWorkflow,
} from "@/components/final-project";
import type {
  ClassOption,
  GenerateSpckAiOptions,
  GenerateSpckAiSummary,
  GxGamesAuthStatusUI,
  RelatedLinkItem,
  ScannedFolderUIItem,
  SelectedClassMetaUI,
  Session14CompetencyScoresUI,
  Session14DemoScoresUI,
  Session14EvalItemUI,
  SpckBannerMessageUI,
  SpckBatchSubmissionSummaryUI,
  SpckRecordRow,
  SpckSessionResultsMapUI,
  SpckSessionSlotSummaryUI,
  SpckSessionSubmissionResultUI,
  SpckStudentSessionHistorySummaryUI,
  SpckVerifiedSnapshotUI,
  StudentOption,
  ThumbnailInspectionUI,
} from "@/components/final-project/types";
import * as spckUiHelpersModule from "@/lib/spck/spck-ui-helpers";

const {
  SPCK_SYNC_VERSION_CONFLICT_MESSAGE,
  normalizeSpckFolderPath,
  getSpckRowIdentityKey,
  getSpckRowCacheKey,
  isSameSpckRow,
  findDuplicateAssignedFolderPaths,
  hasUnresolvedFolderConflict,
  updateSpckRowInList,
  selectSpckRowsForAiGeneration,
  formatSpckStudentNameWithId,
  collectConflictingFolderOwnerLabels,
  mergeSpckServerRecordSafely,
  DEFAULT_SPCK_TAGS,
  SESSION14_SPCK_TAGS,
  COMPETENCY_ITEMS_UI,
  DEMO_SCORE_ITEMS_UI,
  DEMO_SCORE_ITEMS_ROBOTICS_UI,
  extractSession14TagLabelsFromConfig,
  getStageMeta,
  stripUiSessionSuffix,
  formatUiSessionTitle,
  isDefaultUiProductTitle,
  classifyUiLinkCategory,
  parseJsonSafe,
  parseSessionResultsMap,
  getSessionSlotDisplay,
  getRowReadinessSummary,
  serializeRelatedLinksToText,
  parseRelatedLinksFromText,
  parseYoutubeUrlsFromText,
  validateSpckListResponseScope,
  buildRowFromDbRecord,
  normalizeReviewedFileHashKey,
  lookupReviewedFileHash,
  extractReviewedFileHashesFromRecord,
  mergeRowReviewedFileHashes,
} =
  typeof spckUiHelpersModule !== "undefined"
    ? spckUiHelpersModule
    : ((console as unknown as { __mindxSpckUiHelpers: typeof spckUiHelpersModule })
        .__mindxSpckUiHelpers);

let clientDraftSequence = 0;
let activeUiClassId = "";
let loadClassRequestSeq = 0;
const pageSessionId = `UI_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
const latestRowSaveSequence = new Map<string, number>();
const latestKnownDraftVersionByRow = new Map<string, number>();
const inFlightRowSavePromises = new Map<string, Promise<any>>();
const keepLinksOnFolderChangeByRow = new Map<string, boolean>();
const getActiveUiClassIdStable = (): string => activeUiClassId;
const bumpRowDraftSeqStable = (rowKey: string): void => {
  latestRowSaveSequence.set(rowKey, ++clientDraftSequence);
};
const setRowKeepLinksOnFolderChangeStable = (rowKey: string, keep: boolean): void => {
  if (keep) {
    keepLinksOnFolderChangeByRow.set(rowKey, true);
  } else {
    keepLinksOnFolderChangeByRow.delete(rowKey);
  }
};

export default function FinalProjectPage() {
  const [classes, setClasses] = useState<ClassOption[]>([]);
  const [selectedClassId, setSelectedClassId] = useState<string>("");
  const [students, setStudents] = useState<StudentOption[]>([]);
  const [folderPathInput, setFolderPathInput] = useState<string>("");
  const [rows, setRows] = useState<ScannedFolderUIItem[]>([]);

  const [loadingInit, setLoadingInit] = useState<boolean>(false);
  const [browsingFolder, setBrowsingFolder] = useState<boolean>(false);
  const [folderModalOpen, setFolderModalOpen] = useState<boolean>(false);
  const [browseCurrentPath, setBrowseCurrentPath] = useState<string>("");
  const [browseParentPath, setBrowseParentPath] = useState<string | null>(null);
  const [browseDrives, setBrowseDrives] = useState<string[]>([]);
  const [browseQuickLinks, setBrowseQuickLinks] = useState<
    Array<{ label: string; path: string }>
  >([]);
  const [browseDirectories, setBrowseDirectories] = useState<
    Array<{ name: string; path: string }>
  >([]);
  const [browseFilter, setBrowseFilter] = useState<string>("");
  const [scanning, setScanning] = useState<boolean>(false);
  const [generatingAi, setGeneratingAi] = useState<boolean>(false);
  const [uploading, setUploading] = useState<boolean>(false);

  const [bannerMessage, setBannerMessage] = useState<SpckBannerMessageUI | null>(null);
  const [scanningTeacherClasses, setScanningTeacherClasses] = useState<boolean>(false);
  const [driveFolderUrl, setDriveFolderUrl] = useState<string>(
    "https://drive.google.com/drive/folders/1Xl8OZ7i1bOKf7000xbUBYLPcxVb2qvRD"
  );
  const [uploadingDrive, setUploadingDrive] = useState<boolean>(false);
  const [webRepoUrl, setWebRepoUrl] = useState<string>(
    "https://github.com/Banhtalon/WEB_PRODUCT_SHOW.git"
  );
  const [deployingWeb, setDeployingWeb] = useState<boolean>(false);
  const [deployingGxGames, setDeployingGxGames] = useState<boolean>(false);
  const [gxGamesStatus, setGxGamesStatus] = useState<GxGamesAuthStatusUI | null>(null);
  const [loadingGxGamesStatus, setLoadingGxGamesStatus] = useState<boolean>(false);
  const [gxGamesLoginUrl, setGxGamesLoginUrl] = useState<string>("");
  const [templateSheetUrl, setTemplateSheetUrl] = useState<string>("");
  const [demoDateInput, setDemoDateInput] = useState<string>("");
  const [demoSheetTitle, setDemoSheetTitle] = useState<string>(
    "Bảng chấm điểm buổi Demo App Producer - Advanced"
  );
  const [generatedDemoSheetUrl, setGeneratedDemoSheetUrl] = useState<string>("");
  const [creatingDemoSheet, setCreatingDemoSheet] = useState<boolean>(false);
  const [capturingScreenshots, setCapturingScreenshots] = useState<boolean>(false);
  // Robotics (product = YouTube video only): paste class playlist / video links
  const [showYoutubeImport, setShowYoutubeImport] = useState<boolean>(false);
  const [youtubeImportInput, setYoutubeImportInput] = useState<string>("");
  const [importingYoutube, setImportingYoutube] = useState<boolean>(false);
  const [youtubeImportReport, setYoutubeImportReport] = useState<{
    playlists: Array<{ playlistTitle: string; videoCount: number; error?: string }>;
    totalVideos: number;
    appliedCount: number;
    results: Array<{
      videoId: string;
      url: string;
      videoTitle: string;
      extractedName: string;
      studentId: string;
      fullName: string;
      status: string;
      applied: boolean;
      frames: string[];
      thumbnailIsOwnerPhoto?: boolean;
      message?: string;
    }>;
    studentsWithoutVideo: Array<{ studentId: string; fullName: string }>;
    invalidLines: string[];
  } | null>(null);

  // Student Upload Portal State (Direction 1: Direct Student Upload -> Local Folder + Google Drive)
  const [studentPortalRunning, setStudentPortalRunning] = useState<boolean>(false);
  const [studentPortalShareUrl, setStudentPortalShareUrl] = useState<string>("");
  const [studentPortalLanUrl, setStudentPortalLanUrl] = useState<string>("");
  const [studentPortalLocalUrl, setStudentPortalLocalUrl] = useState<string>("");
  const [studentPortalPublicUrl, setStudentPortalPublicUrl] = useState<string>("");
  const [studentPortalTunnelStatus, setStudentPortalTunnelStatus] =
    useState<string>("STOPPED");
  const [studentPortalTunnelProvider, setStudentPortalTunnelProvider] =
    useState<string>("");
  const [studentPortalAutoDrive, setStudentPortalAutoDrive] = useState<boolean>(false);
  const [studentPortalAutoWeb, setStudentPortalAutoWeb] = useState<boolean>(false);
  const [studentPortalSubmissions, setStudentPortalSubmissions] = useState<
    Array<{
      studentId: string;
      fullName: string;
      filesCount: number;
      driveStatus: string;
      driveFolderUrl?: string;
      driveError?: string;
      submittedAt: string;
    }>
  >([]);
  const [togglingStudentPortal, setTogglingStudentPortal] = useState<boolean>(false);
  const [showPortalQr, setShowPortalQr] = useState<boolean>(false);

  // Streamlined 3-step workflow state (appended after existing state hooks to preserve uiHarness indices)
  const [selectedSessionNumber, setSelectedSessionNumber] = useState<12 | 13 | 14>(13);
  const [selectedStudentIds, setSelectedStudentIds] = useState<string[]>([
    "__AUTO_SELECT__",
  ]);
  const [expandedRowKeys, setExpandedRowKeys] = useState<Record<string, boolean>>({});
  const [showOptionalTools, setShowOptionalTools] = useState<boolean>(false);
  const [showDemoPrepPanel, setShowDemoPrepPanel] = useState<boolean>(false);
  const [lastSubmissionSummary, setLastSubmissionSummary] =
    useState<SpckBatchSubmissionSummaryUI | null>(null);
  const [activeActionLabel, setActiveActionLabel] = useState<string | null>(null);
  const [snapshotModalData, setSnapshotModalData] = useState<{
    studentName: string;
    studentId: string;
    sessionNumber: 12 | 13 | 14;
    slot: ReturnType<typeof getSessionSlotDisplay>;
  } | null>(null);

  // Session 14 Course Evaluation & Demo Score State (appended at end of state hooks)
  const [session14Evals, setSession14Evals] = useState<Session14EvalItemUI[]>([]);
  const [demoScoreSourceInput, setDemoScoreSourceInput] = useState<string>("");
  const [importingDemoScores, setImportingDemoScores] = useState<boolean>(false);
  const [generatingS14EvalAi, setGeneratingS14EvalAi] = useState<boolean>(false);
  const [uploadingS14EvalLms, setUploadingS14EvalLms] = useState<boolean>(false);
  const [expandedS14EvalIds, setExpandedS14EvalIds] = useState<Record<string, boolean>>({});
  const [session14TagLabels, setSession14TagLabels] = useState<string[]>(SESSION14_SPCK_TAGS);

  // Substitute Class & Auto-Sync State (appended at end of state hooks to preserve uiHarness indices)
  const [selectedClassMetaApi, setSelectedClassMetaApi] =
    useState<SelectedClassMetaUI | null>(null);
  const [autoSyncingSubstitute, setAutoSyncingSubstitute] = useState<boolean>(false);
  const [togglingSubstituteMode, setTogglingSubstituteMode] = useState<boolean>(false);
  const autoSyncedClassesRef =
    typeof useRef === "function"
      ? useRef<Set<string>>(new Set())
      : { current: new Set<string>() };
  // Session/Class Load Integrity State (G01 — appended at end of state hooks to preserve uiHarness indices)
  const [loadedClassId, setLoadedClassId] = useState<string>("");
  const [loadedSessionNumber, setLoadedSessionNumber] = useState<
    12 | 13 | 14 | null
  >(null);
  const [classLoadError, setClassLoadError] = useState<string | null>(null);

  const hydrateRowsFromDb = useCallback(
    (
      dbRecords: SpckRecordRow[],
      classStudents: StudentOption[],
      activeSessNum?: 12 | 13 | 14,
      options?: { requireReviewedFileHashes?: boolean; fallbackClassId?: string }
    ) => {
      const targetSess = activeSessNum || 13;
      const fallbackClass = String(
        options?.fallbackClassId || dbRecords[0]?.classId || activeUiClassId || ""
      )
        .trim()
        .toUpperCase();
      for (const rec of dbRecords) {
        const recSeq = typeof (rec as any).draftSeq === "number" ? (rec as any).draftSeq : 0;
        if (recSeq > clientDraftSequence) {
          clientDraftSequence = recSeq;
        }
      }
      const studentMap = new Map(classStudents.map((s) => [s.studentId, s]));
      const mapped: ScannedFolderUIItem[] = dbRecords.map((rec) => {
        const built = buildRowFromDbRecord(
          rec,
          studentMap.get(rec.studentId),
          targetSess
        );
        if (!built.sourceClassId && fallbackClass) {
          built.sourceClassId = fallbackClass;
        }
        const rawRecSess =
          (rec as { sessionNumber?: number | string | null }).sessionNumber ??
          rec.activeSessionNumber;
        const parsedRecSess =
          rawRecSess !== undefined &&
          rawRecSess !== null &&
          String(rawRecSess).trim() !== ""
            ? Number(rawRecSess)
            : NaN;
        if ([12, 13, 14].includes(parsedRecSess)) {
          built.sourceSessionNumber = parsedRecSess as 12 | 13 | 14;
        } else if (!built.sourceSessionNumber) {
          built.sourceSessionNumber = targetSess;
        }
        if (options?.requireReviewedFileHashes && built.reviewedFileHashes === undefined) {
          built.reviewedFileHashes = {};
        }
        return built;
      });
      for (const item of mapped) {
        if (item.assignedStudentId && typeof item.draftVersion === "number") {
          const rKey = getSpckRowCacheKey(
            item.sourceClassId || fallbackClass,
            item.sourceSessionNumber ?? targetSess,
            item
          );
          latestKnownDraftVersionByRow.set(rKey, item.draftVersion);
        }
      }
      setRows(mapped);
      const inactiveStudentIdSet = new Set(
        (classStudents || [])
          .filter(
            (s) =>
              s &&
              s.isActive !== undefined &&
              s.isActive !== null &&
              Number(s.isActive) === 0 &&
              Boolean(s.studentId)
          )
          .map((s) => s.studentId)
      );
      const assignedIds = mapped
        .map((r) => r.assignedStudentId)
        .filter((id) => Boolean(id) && !inactiveStudentIdSet.has(id));
      const targetSessKey = String(targetSess) as "12" | "13" | "14";
      const absentForTargetSet = new Set(
        targetSess === 14
          ? []
          : mapped
              .filter((r) => {
                if (!r.assignedStudentId || inactiveStudentIdSet.has(r.assignedStudentId)) {
                  return false;
                }
                if (
                  r.sessionHistory?.sessions?.[targetSessKey]?.attendanceStatus ===
                  "ABSENT"
                ) {
                  return true;
                }
                const slot = getSessionSlotDisplay(r, targetSess);
                return slot.state === "ABSENT_EXEMPT";
              })
              .map((r) => r.assignedStudentId)
      );
      const unsubmittedForTargetIds = mapped
        .filter((r) => {
          if (
            !r.assignedStudentId ||
            inactiveStudentIdSet.has(r.assignedStudentId) ||
            absentForTargetSet.has(r.assignedStudentId)
          ) {
            return false;
          }
          const slot = getSessionSlotDisplay(r, targetSess);
          return !slot.label.startsWith("Đã nộp ✓");
        })
        .map((r) => r.assignedStudentId);
      const readyIds = mapped
        .filter(
          (r) =>
            r.assignedStudentId &&
            !inactiveStudentIdSet.has(r.assignedStudentId) &&
            !absentForTargetSet.has(r.assignedStudentId) &&
            r.isConfirmedByTeacher &&
            (r.projectTitle || "").trim().length > 0 &&
            (r.projectTitle || "").trim().length <= 100 &&
            (r.teacherComment || "").trim().length > 0 &&
            r.status !== "INSUFFICIENT_INFO"
        )
        .map((r) => r.assignedStudentId);
      const nonAbsentAssignedIds = assignedIds.filter(
        (id) => !absentForTargetSet.has(id)
      );
      setSelectedStudentIds((prev) =>
        prev.includes("__AUTO_SELECT__")
          ? targetSess === 13
            ? unsubmittedForTargetIds
            : readyIds.length > 0
            ? readyIds
            : nonAbsentAssignedIds
          : prev.filter(
              (id) => assignedIds.includes(id) && !inactiveStudentIdSet.has(id)
            )
      );
    },
    []
  );

  const loadClassData = useCallback(
    async (targetClassId?: string, targetSessionNumber?: 12 | 13 | 14) => {
      const reqSeq = ++loadClassRequestSeq;
      const requestedClassId = String(targetClassId || "").trim().toUpperCase();
      if (requestedClassId) {
        activeUiClassId = requestedClassId;
      } else {
        activeUiClassId = "";
      }
      setLoadingInit(true);
      try {
        const queryParts: string[] = [];
        if (requestedClassId) {
          queryParts.push(`classId=${encodeURIComponent(requestedClassId)}`);
        }
        if (targetSessionNumber) {
          queryParts.push(`sessionNumber=${encodeURIComponent(String(targetSessionNumber))}`);
        }
        const query = queryParts.length > 0 ? `?${queryParts.join("&")}` : "";
        const res = await fetch(`/api/spck/list${query}`);
        let data: any = null;
        try {
          data = await res.json();
        } catch {
          data = null;
        }
        if (
          reqSeq !== loadClassRequestSeq ||
          (requestedClassId && activeUiClassId && activeUiClassId !== requestedClassId)
        ) {
          return;
        }
        if (!res.ok || !data?.success) {
          const loadErrText =
            data?.error ||
            (!res.ok
              ? `Không thể tải dữ liệu lớp học SPCK (HTTP ${res.status}).`
              : "Không thể tải dữ liệu lớp học SPCK.");
          setClassLoadError(loadErrText);
          setBannerMessage({
            type: "error",
            text: loadErrText,
          });
          return;
        }
        const classList: ClassOption[] = data.classes || [];
        let urlClass = "";
        let localSavedClassId = "";
        let urlSessionNum: 12 | 13 | 14 | undefined = undefined;
        try {
          if (typeof window !== "undefined") {
            const urlParams = new URLSearchParams(window.location?.search || "");
            urlClass = String(
              urlParams.get("classId") || urlParams.get("classCode") || ""
            )
              .trim()
              .toUpperCase();
            const rawUrlSess = Number(urlParams.get("sessionNumber"));
            if ([12, 13, 14].includes(rawUrlSess)) {
              urlSessionNum = rawUrlSess as 12 | 13 | 14;
            }
            localSavedClassId = String(
              window.localStorage?.getItem("mindx_last_class_code") || ""
            )
              .trim()
              .toUpperCase();
          }
        } catch {}
        if (!requestedClassId && urlClass && urlClass !== data.selectedClassId) {
          activeUiClassId = urlClass;
          setSelectedClassId(urlClass);
          setClasses(classList);
          await loadClassData(urlClass, targetSessionNumber || urlSessionNum);
          return;
        }
        if (
          !requestedClassId &&
          !urlClass &&
          localSavedClassId &&
          localSavedClassId !== data.selectedClassId &&
          classList.some((c) => c.classId === localSavedClassId)
        ) {
          activeUiClassId = localSavedClassId;
          setSelectedClassId(localSavedClassId);
          setClasses(classList);
          await loadClassData(localSavedClassId, targetSessionNumber || urlSessionNum);
          return;
        }
        const resolvedClassId = requestedClassId || data.selectedClassId || "";
        const effectiveClassId = String(resolvedClassId || "").trim().toUpperCase();
        const urlSessionApplies = Boolean(
          urlSessionNum && (!urlClass || urlClass === effectiveClassId)
        );
        const effectiveTargetSession =
          targetSessionNumber || (urlSessionApplies ? urlSessionNum : undefined);
        if (
          reqSeq !== loadClassRequestSeq ||
          (requestedClassId && activeUiClassId && activeUiClassId !== resolvedClassId)
        ) {
          return;
        }
        const apiSelectedSession = Number(
          data.selectedSessionNumber ?? data.activeSessionNumber
        );
        if (
          !targetSessionNumber &&
          urlSessionApplies &&
          urlSessionNum &&
          resolvedClassId &&
          apiSelectedSession !== urlSessionNum
        ) {
          await loadClassData(resolvedClassId, urlSessionNum);
          return;
        }
        const matchedClass = classList.find(
          (c) =>
            String(c.classId || "").trim().toUpperCase() === effectiveClassId
        );
        const fallbackSession: 12 | 13 | 14 =
          matchedClass?.currentSessionNumber &&
          [12, 13, 14].includes(Number(matchedClass.currentSessionNumber))
            ? (Number(matchedClass.currentSessionNumber) as 12 | 13 | 14)
            : 13;

        // [H04a / H04b] Strictly verify response classId, selectedSessionNumber, and EVERY record's
        // classId / sessionNumber / activeSessionNumber BEFORE updating UI state or rows.
        const scopeCheck = validateSpckListResponseScope({
          data,
          explicitClassId: requestedClassId || undefined,
          explicitSessionNumber: effectiveTargetSession,
          fallbackSessionNumber: fallbackSession,
        });
        if (!scopeCheck.valid) {
          const mismatchErrText =
            scopeCheck.error ||
            "Phản hồi danh sách SPCK không khớp lớp học hoặc buổi học yêu cầu. Đã giữ nguyên màn hình và khóa mọi thao tác ghi — vui lòng tải lại đúng buổi học.";
          setClassLoadError(mismatchErrText);
          setBannerMessage({
            type: "error",
            text: mismatchErrText,
          });
          return;
        }

        const resolvedSession: 12 | 13 | 14 =
          scopeCheck.resolvedSessionNumber ?? fallbackSession;
        const verifiedClassId = scopeCheck.resolvedClassId || effectiveClassId;

        activeUiClassId = resolvedClassId;
        setClasses(classList);
        if (resolvedClassId) {
          setSelectedClassId(resolvedClassId);
        }
        setSelectedClassMetaApi(data.selectedClassMeta || null);
        setLoadedClassId(verifiedClassId);
        setLoadedSessionNumber(resolvedSession);
        setClassLoadError(null);
        setSelectedSessionNumber(resolvedSession);
        setStudents(data.students || []);
        const resolvedFolder = data.defaultFolderPath || data.savedFolderPath;
        if (typeof resolvedFolder === "string" && resolvedFolder.trim()) {
          setFolderPathInput(resolvedFolder.trim());
        } else if (resolvedClassId) {
          setFolderPathInput(`D:\\MINDX DATA\\MINDX_SPCK_FINAL\\${resolvedClassId}`);
        }
        if (Array.isArray(data.quickTags)) {
          setSession14TagLabels(extractSession14TagLabelsFromConfig(data.quickTags));
        }
        const latestDemoSheet = String(
          data.demoSheetMeta?.latestDemoSheetUrl || data.latestDemoSheetUrl || ""
        ).trim();
        if (data.demoSheetMeta) {
          setDemoSheetTitle(
            data.demoSheetMeta.sheetTitle ||
              "Bảng chấm điểm buổi Demo App Producer - Advanced"
          );
          setDemoDateInput(data.demoSheetMeta.demoDate || "");
          setGeneratedDemoSheetUrl(latestDemoSheet);
        }
        if (latestDemoSheet) {
          setDemoScoreSourceInput((prev) => (prev.trim() ? prev : latestDemoSheet));
        }
        setSelectedStudentIds(["__AUTO_SELECT__"]);
        hydrateRowsFromDb(data.records || [], data.students || [], resolvedSession, {
          requireReviewedFileHashes: true,
          fallbackClassId: effectiveClassId,
        });

        // Auto-sync once per class per page session when an unsynced class (e.g. substitute class) is opened
        const needsAutoSync = Boolean(
          resolvedClassId &&
            (data.selectedClassMeta?.needsSync ||
              (Array.isArray(data.students) && data.students.length === 0))
        );
        if (needsAutoSync && !autoSyncedClassesRef.current.has(resolvedClassId)) {
          autoSyncedClassesRef.current.add(resolvedClassId);
          setAutoSyncingSubstitute(true);
          setBannerMessage({
            type: "info",
            text: `🔄 Đang tự động tải danh sách học viên & buổi học lớp ${resolvedClassId} từ LMS...`,
          });
          try {
            const syncRes = await fetch("/api/classes/substitute", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                action: "ensure_synced",
                classCode: resolvedClassId,
              }),
            });
            const syncJson = await syncRes.json().catch(() => null);
            if (
              reqSeq !== loadClassRequestSeq ||
              (activeUiClassId && activeUiClassId !== resolvedClassId)
            ) {
              return;
            }
            if (syncRes.ok && syncJson?.success) {
              if (!syncJson.alreadySynced || (syncJson.studentsCount ?? 0) > 0) {
                setAutoSyncingSubstitute(false);
                await loadClassData(resolvedClassId, resolvedSession);
                if (activeUiClassId === resolvedClassId) {
                  setBannerMessage({
                    type: "success",
                    text: `Đã tự động đồng bộ lớp ${resolvedClassId} từ LMS (${syncJson.studentsCount ?? 0} học viên, ${syncJson.sessionsCount ?? 0} buổi học).`,
                  });
                }
                return;
              }
              setBannerMessage(null);
            } else {
              setBannerMessage({
                type: "warning",
                text:
                  syncJson?.error ||
                  `Không thể tự động đồng bộ lớp ${resolvedClassId} từ LMS. Bạn có thể bấm "Quét lại danh sách lớp từ LMS" để thử lại.`,
              });
            }
          } catch (syncErr) {
            if (
              reqSeq === loadClassRequestSeq &&
              activeUiClassId === resolvedClassId
            ) {
              setBannerMessage({
                type: "warning",
                text:
                  syncErr instanceof Error
                    ? `Không thể tự động đồng bộ lớp ${resolvedClassId}: ${syncErr.message}`
                    : `Không thể tự động đồng bộ lớp ${resolvedClassId} từ LMS.`,
              });
            }
          } finally {
            if (reqSeq === loadClassRequestSeq) {
              setAutoSyncingSubstitute(false);
            }
          }
        }
      } catch (err) {
        if (reqSeq === loadClassRequestSeq) {
          const loadErrText = err instanceof Error ? err.message : String(err);
          setClassLoadError(loadErrText);
          setBannerMessage({
            type: "error",
            text: loadErrText,
          });
        }
      } finally {
        if (reqSeq === loadClassRequestSeq) {
          setLoadingInit(false);
        }
      }
    },
    [hydrateRowsFromDb]
  );

  useEffect(() => {
    let urlClass = "";
    let urlSessionNum: 12 | 13 | 14 | undefined = undefined;
    try {
      if (typeof window !== "undefined") {
        const urlParams = new URLSearchParams(window.location?.search || "");
        urlClass = String(
          urlParams.get("classId") || urlParams.get("classCode") || ""
        )
          .trim()
          .toUpperCase();
        const rawUrlSess = Number(urlParams.get("sessionNumber"));
        if ([12, 13, 14].includes(rawUrlSess)) {
          urlSessionNum = rawUrlSess as 12 | 13 | 14;
        }
      }
    } catch {}
    if (urlClass) {
      activeUiClassId = urlClass;
      setSelectedClassId(urlClass);
      if (urlSessionNum) {
        setSelectedSessionNumber(urlSessionNum);
      }
      void loadClassData(urlClass, urlSessionNum);
    } else {
      void loadClassData(undefined, urlSessionNum);
    }
  }, [loadClassData]);

  const handleClassChange = async (newClassId: string) => {
    const normalizedClassId = String(newClassId || "").trim().toUpperCase();
    activeUiClassId = normalizedClassId;
    clientDraftSequence++;
    setSelectedClassId(normalizedClassId);
    setLoadedClassId("");
    setLoadedSessionNumber(null);
    setClassLoadError(null);
    try {
      if (typeof window !== "undefined") {
        if (normalizedClassId && window.localStorage) {
          window.localStorage.setItem(
            "mindx_last_class_code",
            normalizedClassId
          );
        }
        if (
          typeof window.history?.replaceState === "function" &&
          window.location?.href
        ) {
          const nextUrl = new URL(window.location.href);
          const hadStaleQuery =
            nextUrl.searchParams.has("classId") ||
            nextUrl.searchParams.has("classCode") ||
            nextUrl.searchParams.has("sessionNumber");
          if (hadStaleQuery) {
            nextUrl.searchParams.delete("classId");
            nextUrl.searchParams.delete("classCode");
            nextUrl.searchParams.delete("sessionNumber");
            window.history.replaceState(
              window.history.state,
              "",
              `${nextUrl.pathname}${nextUrl.search}${nextUrl.hash}`
            );
          }
        }
      }
    } catch {}
    setSelectedClassMetaApi(null);
    setBannerMessage(null);
    setLastSubmissionSummary(null);
    setRows([]);
    setSession14Evals([]);
    setDemoScoreSourceInput("");
    setGeneratedDemoSheetUrl("");
    setExpandedRowKeys({});
    await loadClassData(normalizedClassId);
  };

  const handleScanTeacherClasses = async () => {
    setScanningTeacherClasses(true);
    setBannerMessage(null);
    try {
      const res = await fetch("/api/spck/list", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          classId: selectedClassId,
          sessionNumber: selectedSessionNumber,
          forceResyncAll: true,
        }),
      });
      let data: any = null;
      try {
        data = await res.json();
      } catch {
        data = null;
      }
      if (!res.ok || !data?.success) {
        setBannerMessage({
          type: "error",
          text:
            data?.error ||
            "Không thể quét danh sách lớp từ tài khoản giáo viên trên LMS.",
        });
        return;
      }
      const classList: ClassOption[] = data.classes || [];
      const resolvedClassId = data.selectedClassId || "";
      const normResolvedClass = String(resolvedClassId || "").trim().toUpperCase();
      const matchedClass = classList.find(
        (c) => String(c.classId || "").trim().toUpperCase() === normResolvedClass
      );
      const fallbackSession: 12 | 13 | 14 =
        matchedClass?.currentSessionNumber &&
        [12, 13, 14].includes(Number(matchedClass.currentSessionNumber))
          ? (Number(matchedClass.currentSessionNumber) as 12 | 13 | 14)
          : selectedSessionNumber;
      const scopeCheck = validateSpckListResponseScope({
        data,
        fallbackSessionNumber: fallbackSession,
      });
      if (!scopeCheck.valid) {
        const scopeErrText =
          scopeCheck.error ||
          "Phản hồi danh sách SPCK không nhất quán lớp học hoặc buổi học. Đã khóa thao tác ghi — vui lòng tải lại.";
        setClassLoadError(scopeErrText);
        setBannerMessage({
          type: "error",
          text: scopeErrText,
        });
        return;
      }
      const resolvedSession: 12 | 13 | 14 =
        scopeCheck.resolvedSessionNumber ?? fallbackSession;
      setClasses(classList);
      setSelectedClassId(resolvedClassId);
      setSelectedClassMetaApi(data.selectedClassMeta || null);
      setLoadedClassId(scopeCheck.resolvedClassId || normResolvedClass);
      setLoadedSessionNumber(resolvedSession);
      setClassLoadError(null);
      setSelectedSessionNumber(resolvedSession);
      setStudents(data.students || []);
      const resolvedFolder = data.defaultFolderPath || data.savedFolderPath;
      if (typeof resolvedFolder === "string" && resolvedFolder.trim()) {
        setFolderPathInput(resolvedFolder.trim());
      } else if (resolvedClassId) {
        setFolderPathInput(`D:\\MINDX DATA\\MINDX_SPCK_FINAL\\${resolvedClassId}`);
      }
      if (Array.isArray(data.quickTags)) {
          setSession14TagLabels(extractSession14TagLabelsFromConfig(data.quickTags));
        }
      const latestDemoSheet = String(
        data.demoSheetMeta?.latestDemoSheetUrl || data.latestDemoSheetUrl || ""
      ).trim();
      if (data.demoSheetMeta) {
        setDemoSheetTitle(
          data.demoSheetMeta.sheetTitle ||
            "Bảng chấm điểm buổi Demo App Producer - Advanced"
        );
        setDemoDateInput(data.demoSheetMeta.demoDate || "");
        setGeneratedDemoSheetUrl(latestDemoSheet);
      }
      if (latestDemoSheet) {
        setDemoScoreSourceInput((prev) => (prev.trim() ? prev : latestDemoSheet));
      }
      hydrateRowsFromDb(data.records || [], data.students || [], resolvedSession, {
        requireReviewedFileHashes: true,
        fallbackClassId: normResolvedClass,
      });
      setBannerMessage({
        type: "success",
        text: `Đã quét tài khoản giáo viên (${data.totalRunningClasses || 0} lớp đang dạy & mới kết thúc ≤ 15 ngày) → Lọc được ${(data.classes || []).length} lớp đủ điều kiện nộp SPCK (Buổi ≥ 12).`,
      });
    } catch (err) {
      setBannerMessage({
        type: "error",
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setScanningTeacherClasses(false);
    }
  };

  // Detect duplicate studentId assignments across rows in the UI
  const duplicateStudentIds = useMemo(() => {
    const counts = new Map<string, number>();
    for (const r of rows) {
      if (r.assignedStudentId) {
        counts.set(r.assignedStudentId, (counts.get(r.assignedStudentId) || 0) + 1);
      }
    }
    const dupes = new Set<string>();
    for (const [sid, count] of counts.entries()) {
      if (count > 1) dupes.add(sid);
    }
    return dupes;
  }, [rows]);

  // A6: Detect duplicate non-empty folderPath assigned to >= 2 distinct students
  const duplicateFolderPaths = useMemo(
    () => findDuplicateAssignedFolderPaths(rows),
    [rows]
  );

  const handleScanFolder = async (
    overrideFolderPath?: string | React.MouseEvent,
    options?: { action?: "init_student_folders" }
  ) => {
    const targetFolderPath =
      typeof overrideFolderPath === "string"
        ? overrideFolderPath.trim()
        : folderPathInput.trim();

    if (!selectedClassId || !targetFolderPath) {
      setBannerMessage({
        type: "warning",
        text: "Vui lòng chọn Lớp học và nhập đường dẫn thư mục SPCK trên máy tính.",
      });
      return;
    }

    const requestClassId = selectedClassId;
    const normReqClassId = String(requestClassId || "").trim().toUpperCase();
    const activeLoadError =
      typeof classLoadError !== "undefined" ? classLoadError : null;
    const activeLoadedClassId =
      typeof loadedClassId !== "undefined"
        ? String(loadedClassId || "").trim().toUpperCase()
        : "";
    const activeLoadedSessionNum =
      typeof loadedSessionNumber !== "undefined" ? loadedSessionNumber : null;
    if (
      activeLoadError ||
      (activeLoadedClassId && activeLoadedClassId !== normReqClassId) ||
      (activeLoadedSessionNum !== null &&
        activeLoadedSessionNum !== selectedSessionNumber)
    ) {
      setBannerMessage({
        type: "error",
        text:
          activeLoadError ||
          `Dữ liệu hiển thị chưa khớp với Lớp ${requestClassId} — Buổi ${selectedSessionNumber}. Vui lòng tải lại đúng buổi học trước khi quét thư mục.`,
      });
      return { success: false, scannedItems: [] as ScannedFolderUIItem[] };
    }
    if (!activeUiClassId) {
      activeUiClassId = selectedClassId;
    }
    setScanning(true);
    setBannerMessage(null);
    try {
      const res = await fetch("/api/spck/scan", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          classId: requestClassId,
          folderPath: targetFolderPath,
          sessionNumber: selectedSessionNumber,
          syncActiveSession: true,
          autoSuggestQuickTags: true,
          preferDefaultLogoWhenNoOwnerPhoto: true,
          ...(options?.action ? { action: options.action } : {}),
        }),
      });
      const data = await res.json();
      if (activeUiClassId && activeUiClassId !== requestClassId) {
        return;
      }
      if (!data.success) {
        setBannerMessage({
          type: "error",
          text: data.error || "Lỗi khi quét thư mục SPCK.",
        });
        return;
      }

      if (typeof data.resolvedFolderPath === "string" && data.resolvedFolderPath.trim()) {
        setFolderPathInput(data.resolvedFolderPath.trim());
      }

      const dbRecordMap = new Map<string, SpckRecordRow>(
        (data.records || []).map((r: SpckRecordRow) => [r.studentId, r])
      );
      const prevRowByStudent = new Map<string, ScannedFolderUIItem>(
        rows
          .filter((r) => Boolean(r.assignedStudentId))
          .map((r) => [r.assignedStudentId, r])
      );

      const scannedItems: ScannedFolderUIItem[] = (data.scanResult?.items || []).map(
        (item: any) => {
          const suggestedId = item.match?.suggestedStudentId || "";
          const dbRec = suggestedId ? dbRecordMap.get(suggestedId) : undefined;
          const prevRow = suggestedId ? prevRowByStudent.get(suggestedId) : undefined;
          const pkg = item.packageData || {};
          const warningList = [
            ...(item.match?.warningReasons || []),
            ...(pkg.warnings || []),
          ];

          const dbYtUrls = dbRec?.youtubeUrlsJson
            ? parseJsonSafe<string[]>(dbRec.youtubeUrlsJson, [])
            : [];
          const dbRelLinks = dbRec?.relatedLinksJson
            ? parseJsonSafe<RelatedLinkItem[]>(dbRec.relatedLinksJson, [])
            : [];
          const dbScreenshots = dbRec?.screenshotsJson
            ? parseJsonSafe<string[]>(dbRec.screenshotsJson, [])
            : [];
          const dbAttachments = dbRec?.attachmentsJson
            ? parseJsonSafe<string[]>(dbRec.attachmentsJson, [])
            : [];
          const dbQuickTags = parseJsonSafe<string[]>(dbRec?.quickTagsJson, []);
          const prevVersion =
            typeof prevRow?.draftVersion === "number" ? prevRow.draftVersion : 0;
          const dbVersion =
            typeof dbRec?.draftVersion === "number" ? dbRec.draftVersion : undefined;
          const hasDirtyOrConflictedPrev = Boolean(
            prevRow && (prevRow.isDirty || prevRow.hasVersionConflict)
          );
          const scanVersionDiverged = Boolean(
            hasDirtyOrConflictedPrev &&
              typeof dbVersion === "number" &&
              prevVersion > 0 &&
              dbVersion > prevVersion
          );
          // V272-F04: values kept from the screen (not yet in DB) must stay marked as unsaved
          const keptUnsavedFromScreen = Boolean(
            hasDirtyOrConflictedPrev ||
              (prevRow &&
                ((dbQuickTags.length === 0 && (prevRow.quickTags || []).length > 0) ||
                  (!dbRec?.teacherNote && (prevRow.teacherNote || "").trim()) ||
                  (!dbRec?.teacherComment && (prevRow.teacherComment || "").trim())))
          );
          const serverUnconfirmedOnScan = Boolean(
            dbRec && Number(dbRec.isConfirmedByTeacher) === 0
          );
          const rawTitle =
            dbRec?.projectTitle || pkg.projectTitle || `SPCK ${item.folderName}`;
          const formattedTitle = formatUiSessionTitle(
            rawTitle,
            selectedSessionNumber,
            item.folderName
          );

          const dbRecReviewedFileHashes =
            typeof extractReviewedFileHashesFromRecord === "function"
              ? extractReviewedFileHashesFromRecord(dbRec)
              : undefined;
          const itemReviewedFileHashes =
            typeof extractReviewedFileHashesFromRecord === "function"
              ? extractReviewedFileHashesFromRecord(item) ??
                extractReviewedFileHashesFromRecord(pkg)
              : undefined;
          const mergedScanReviewedFileHashes =
            dbRecReviewedFileHashes && itemReviewedFileHashes
              ? { ...itemReviewedFileHashes, ...dbRecReviewedFileHashes }
              : dbRecReviewedFileHashes ?? itemReviewedFileHashes;
          const prevRowReviewedFileHashes =
            typeof extractReviewedFileHashesFromRecord === "function"
              ? extractReviewedFileHashesFromRecord(prevRow)
              : undefined;
          const resolvedSourceClassId = String(
            dbRec?.classId || requestClassId || ""
          )
            .trim()
            .toUpperCase();

          if (hasDirtyOrConflictedPrev && prevRow) {
            const nextConfirmed = serverUnconfirmedOnScan
              ? false
              : prevRow.isConfirmedByTeacher;
            return {
              ...prevRow,
              folderName: item.folderName,
              folderPath: item.folderPath,
              assignedStudentId: suggestedId || prevRow.assignedStudentId,
              matchScore: item.match?.matchScore ?? prevRow.matchScore,
              requiresManualConfirmation: !nextConfirmed,
              isConfirmedByTeacher: nextConfirmed,
              warningReasons: warningList,
              status: serverUnconfirmedOnScan ? "WAITING_APPROVAL" : prevRow.status,
              contentHash: serverUnconfirmedOnScan ? "" : prevRow.contentHash,
              verifiedAt: serverUnconfirmedOnScan ? null : prevRow.verifiedAt,
              sessionResults:
                parseSessionResultsMap(dbRec?.sessionResultsJson) ||
                prevRow.sessionResults,
              sessionHistory: dbRec?.sessionHistory || prevRow.sessionHistory,
              draftVersion: prevRow.draftVersion,
              hasNewerSharedResources: Boolean(dbRec?.hasNewerSharedResources),
              thumbnailInspection:
                dbRec?.thumbnailInspection || prevRow.thumbnailInspection,
              folderContentDigest:
                typeof item.folderContentDigest === "string"
                  ? item.folderContentDigest
                  : prevRow.folderContentDigest,
              folderContentChanged:
                item.folderContentChanged !== undefined
                  ? Boolean(item.folderContentChanged)
                  : prevRow.folderContentChanged,
              hasHtmlFiles:
                item.hasHtmlFiles !== undefined
                  ? Boolean(item.hasHtmlFiles)
                  : prevRow.hasHtmlFiles,
              hasPortalBackup: Boolean(
                dbRec?.hasPortalBackup ?? prevRow.hasPortalBackup
              ),
              reviewedFileHashes:
                prevRowReviewedFileHashes ?? mergedScanReviewedFileHashes ?? {},
              sourceClassId: prevRow.sourceClassId || resolvedSourceClassId,
              sourceSessionNumber:
                prevRow.sourceSessionNumber ?? selectedSessionNumber,
              isDirty: Boolean(prevRow.isDirty),
              hasVersionConflict: scanVersionDiverged
                ? true
                : Boolean(prevRow.hasVersionConflict),
              conflictServerVersion: scanVersionDiverged
                ? dbVersion ?? null
                : prevRow.conflictServerVersion ?? null,
              conflictMessage: scanVersionDiverged
                ? SPCK_SYNC_VERSION_CONFLICT_MESSAGE
                : prevRow.conflictMessage ?? null,
            };
          }

          return {
            folderName: item.folderName,
            folderPath: item.folderPath,
            assignedStudentId: suggestedId,
            matchScore: item.match?.matchScore ?? 0,
            requiresManualConfirmation: Boolean(item.match?.requiresManualConfirmation),
            isConfirmedByTeacher: dbRec
              ? Number(dbRec.isConfirmedByTeacher) === 1
              : Boolean(item.match?.autoConfirmed),
            warningReasons: warningList,
            projectTitle: formattedTitle,
            baseProjectTitle: stripUiSessionSuffix(formattedTitle),
            thumbnailPath: dbRec?.thumbnailPath || pkg.thumbnailPath || "",
            screenshots: dbRec ? dbScreenshots : pkg.screenshots || [],
            attachments: dbRec ? dbAttachments : pkg.attachments || [],
            youtubeUrlsText: (dbRec ? dbYtUrls : pkg.youtubeUrls || []).join("\n"),
            relatedLinksText: serializeRelatedLinksToText(
              dbRec ? dbRelLinks : pkg.relatedLinks || []
            ),
            quickTags:
              dbQuickTags.length > 0 ? dbQuickTags : prevRow?.quickTags || [],
            teacherNote: dbRec?.teacherNote || prevRow?.teacherNote || "",
            includePresentation: prevRow?.includePresentation ?? false,
            teacherComment: dbRec?.teacherComment || prevRow?.teacherComment || "",
            contentHash: dbRec?.contentHash || "",
            status: dbRec?.status || "DRAFT",
            verifiedAt: dbRec?.verifiedAt || null,
            errorMessage: dbRec?.errorMessage || null,
            sessionResults: parseSessionResultsMap(dbRec?.sessionResultsJson),
            sessionHistory: dbRec?.sessionHistory,
            draftVersion: dbRec?.draftVersion ?? 1,
            hasNewerSharedResources: Boolean(dbRec?.hasNewerSharedResources),
            isDefaultProductTitle:
              dbRec?.isDefaultProductTitle ??
              isDefaultUiProductTitle(formattedTitle, item.folderName),
            thumbnailInspection: dbRec?.thumbnailInspection,
            folderContentDigest:
              typeof item.folderContentDigest === "string"
                ? item.folderContentDigest
                : undefined,
            folderContentChanged:
              item.folderContentChanged !== undefined
                ? Boolean(item.folderContentChanged)
                : undefined,
            hasHtmlFiles:
              item.hasHtmlFiles !== undefined
                ? Boolean(item.hasHtmlFiles)
                : undefined,
            hasPortalBackup: Boolean(
              dbRec?.hasPortalBackup ?? prevRow?.hasPortalBackup
            ),
            reviewedFileHashes: mergedScanReviewedFileHashes ?? {},
            sourceClassId: resolvedSourceClassId,
            sourceSessionNumber: selectedSessionNumber,
            isDirty: keptUnsavedFromScreen,
          };
        }
      );

      setRows(scannedItems);
      for (const item of scannedItems) {
        if (
          item.assignedStudentId &&
          typeof item.draftVersion === "number" &&
          !item.isDirty &&
          !item.hasVersionConflict
        ) {
          const rKey = getSpckRowCacheKey(
            requestClassId,
            selectedSessionNumber,
            item
          );
          latestKnownDraftVersionByRow.set(rKey, item.draftVersion);
        }
      }
      const inactiveAfterScanSet = new Set(
        (typeof students !== "undefined" && Array.isArray(students) ? students : [])
          .filter(
            (s) =>
              s &&
              s.isActive !== undefined &&
              s.isActive !== null &&
              Number(s.isActive) === 0 &&
              Boolean(s.studentId)
          )
          .map((s) => s.studentId)
      );
      const unsubmittedAfterScan = scannedItems
        .filter((r) => {
          if (!r.assignedStudentId || inactiveAfterScanSet.has(r.assignedStudentId)) {
            return false;
          }
          const slot = getSessionSlotDisplay(r, selectedSessionNumber);
          return !slot.label.startsWith("Đã nộp ✓");
        })
        .map((r) => r.assignedStudentId);
      const readyAfterScan = scannedItems
        .filter(
          (r) =>
            r.assignedStudentId &&
            !inactiveAfterScanSet.has(r.assignedStudentId) &&
            r.isConfirmedByTeacher &&
            r.projectTitle.trim().length > 0 &&
            r.projectTitle.trim().length <= 100 &&
            r.teacherComment.trim().length > 0
        )
        .map((r) => r.assignedStudentId);
      const assignedAfterScan = scannedItems
        .map((r) => r.assignedStudentId)
        .filter((id) => Boolean(id) && !inactiveAfterScanSet.has(id));
      setSelectedStudentIds(
        selectedSessionNumber === 13
          ? unsubmittedAfterScan
          : readyAfterScan.length > 0
          ? readyAfterScan
          : assignedAfterScan
      );
      setBannerMessage({
        type: data.warning ? "warning" : "success",
        text:
          options?.action === "init_student_folders"
            ? `Đã khởi tạo ${data.createdFoldersCount ?? 0} thư mục học viên mới và khớp ${scannedItems.length} thư mục trong '${data.scanResult?.rootFolderPath}'! Hãy thả ảnh/tệp mô hình vào từng thư mục rồi bấm "Quét & Khớp HV".`
            : data.warning
            ? `Đã quét ${scannedItems.length} thư mục học viên trong '${data.scanResult?.rootFolderPath}' (Cảnh báo cần kiểm tra: ${data.warning})`
            : `Đã quét thành công ${scannedItems.length} thư mục học viên trong '${data.scanResult?.rootFolderPath}'.`,
      });
      return {
        success: true,
        scannedItems,
        classId: requestClassId,
        sessionNumber: selectedSessionNumber,
      };
    } catch (err) {
      setBannerMessage({
        type: "error",
        text: err instanceof Error ? err.message : String(err),
      });
      return { success: false, scannedItems: [] as ScannedFolderUIItem[] };
    } finally {
      setScanning(false);
    }
  };

  const persistRowDraft = async (
    row: ScannedFolderUIItem,
    overrides?: Partial<ScannedFolderUIItem>,
    overrideSessionNumber?: 12 | 13 | 14,
    options?: {
      autoRetryOnConflict?: boolean;
      silentErrorBanner?: boolean;
      isAutoSave?: boolean;
      keepExistingLinksOnFolderChange?: boolean;
    }
  ): Promise<boolean> => {
    const merged = { ...row, ...overrides };
    if (!selectedClassId || !merged.assignedStudentId) return false;
    const rowIdentityKeyLocal = (r: {
      folderPath?: string;
      assignedStudentId?: string;
      folderName?: string;
    }) => {
      if (typeof getSpckRowIdentityKey === "function") {
        return getSpckRowIdentityKey(r as ScannedFolderUIItem);
      }
      const s = String(r?.assignedStudentId || "").trim();
      if (s) return `student:${s}`;
      const f = String(r?.folderPath || "").trim();
      if (f) return `folder:${f}`;
      return `name:${String(r?.folderName || "").trim()}`;
    };
    const normFolderLocal = (raw?: string | null) =>
      typeof normalizeSpckFolderPath === "function"
        ? normalizeSpckFolderPath(raw)
        : String(raw || "").trim().replace(/[\\/]+/g, "\\").replace(/\\+$/, "").toLowerCase();
    const isSameRowLocal = (
      a: { folderPath?: string; assignedStudentId?: string; folderName?: string },
      b: { folderPath?: string; assignedStudentId?: string; folderName?: string }
    ) => {
      if (typeof isSameSpckRow === "function") {
        return isSameSpckRow(a as ScannedFolderUIItem, b as ScannedFolderUIItem);
      }
      if (a === b) return true;
      const sA = String(a?.assignedStudentId || "").trim();
      const sB = String(b?.assignedStudentId || "").trim();
      const fA = normFolderLocal(a?.folderPath);
      const fB = normFolderLocal(b?.folderPath);
      if (sA || sB) {
        if (!sA || !sB || sA !== sB) return false;
        return fA === fB;
      }
      if (fA || fB) return Boolean(fA && fB && fA === fB);
      const nA = String(a?.folderName || "").trim();
      const nB = String(b?.folderName || "").trim();
      return Boolean(nA && nB && nA === nB);
    };
    const updateTargetRowLocal = (
      prevList: ScannedFolderUIItem[],
      updater: (r: ScannedFolderUIItem) => ScannedFolderUIItem
    ) => {
      if (typeof updateSpckRowInList === "function") {
        return updateSpckRowInList(prevList, merged, updater, row);
      }
      const hasDirect = prevList.some((r) => isSameRowLocal(r, merged));
      const target = hasDirect ? merged : row;
      return prevList.map((r) => (isSameRowLocal(r, target) ? updater(r) : r));
    };
    // P1-07: Lock auto-save on conflicted rows so unsaved local edits are preserved without overwriting server state
    if (row.hasVersionConflict && options?.isAutoSave) {
      if (overrides && Object.keys(overrides).length > 0) {
        setRows((prev) => updateTargetRowLocal(prev, () => ({ ...merged })));
      }
      return false;
    }

    const targetSessionNum = overrideSessionNumber || selectedSessionNumber;
    const requestClassId = selectedClassId;
    const normReqClassId = String(requestClassId || "").trim().toUpperCase();
    const activeLoadError =
      typeof classLoadError !== "undefined" ? classLoadError : null;
    const activeLoadedClassId =
      typeof loadedClassId !== "undefined"
        ? String(loadedClassId || "").trim().toUpperCase()
        : "";
    const activeLoadedSessionNum =
      typeof loadedSessionNumber !== "undefined" ? loadedSessionNumber : null;
    const rowSourceClassId = String(row?.sourceClassId || "")
      .trim()
      .toUpperCase();
    const rowSourceSessionNum =
      typeof row?.sourceSessionNumber === "number"
        ? row.sourceSessionNumber
        : null;
    if (
      activeLoadError ||
      (activeLoadedClassId && activeLoadedClassId !== normReqClassId) ||
      (activeLoadedSessionNum !== null &&
        activeLoadedSessionNum !== targetSessionNum) ||
      (rowSourceClassId && rowSourceClassId !== normReqClassId) ||
      (rowSourceSessionNum !== null && rowSourceSessionNum !== targetSessionNum)
    ) {
      if (!options?.silentErrorBanner) {
        setBannerMessage({
          type: "error",
          text:
            activeLoadError ||
            `Dữ liệu dòng '${row.folderName || merged.assignedStudentId}' không khớp với Lớp ${requestClassId} — Buổi ${targetSessionNum}. Đã chặn lưu nháp để tránh ghi nhầm buổi — vui lòng tải lại đúng buổi học.`,
        });
      }
      return false;
    }
    if (!activeUiClassId) {
      activeUiClassId = selectedClassId;
    }
    const rowKey = `${requestClassId}::S${targetSessionNum}::${rowIdentityKeyLocal(merged)}`;
    const sourceRowKey = `${requestClassId}::S${targetSessionNum}::${rowIdentityKeyLocal(row)}`;
    const seq = ++clientDraftSequence;
    latestRowSaveSequence.set(rowKey, seq);

    const normUrlLocal = (raw: unknown) => {
      const trimmed = String(raw || "").trim();
      if (!trimmed) return "";
      try {
        const parsed = new URL(trimmed);
        parsed.hostname = parsed.hostname.toLowerCase();
        return parsed.toString().replace(/\/+$/, "");
      } catch {
        return trimmed.replace(/\/+$/, "").toLowerCase();
      }
    };
    const serializeLinksLocal = (
      links: Array<{ name?: string; url?: string; category?: string }>
    ) =>
      typeof serializeRelatedLinksToText === "function"
        ? serializeRelatedLinksToText(links as any)
        : (links || [])
            .map((l) => `${l?.name || "Link sản phẩm"} | ${l?.url || ""}`)
            .join("\n");

    const prevFolderNorm = normFolderLocal(row.folderPath);
    const nextFolderNorm = normFolderLocal(merged.folderPath);
    const isFolderChanged = Boolean(
      overrides &&
        "folderPath" in overrides &&
        prevFolderNorm &&
        nextFolderNorm !== prevFolderNorm
    );
    const _keepLinksMap: Map<string, boolean> =
      typeof keepLinksOnFolderChangeByRow !== "undefined"
        ? keepLinksOnFolderChangeByRow
        : ((globalThis as any).__spckKeepLinksOnFolderChangeByRow ||= new Map());
    const keepExistingLinksOnFolderChange =
      options?.keepExistingLinksOnFolderChange !== undefined
        ? Boolean(options.keepExistingLinksOnFolderChange)
        : Boolean(_keepLinksMap.get(sourceRowKey) || _keepLinksMap.get(rowKey));

    let youtubeUrls = parseYoutubeUrlsFromText(merged.youtubeUrlsText);
    let relatedLinks = parseRelatedLinksFromText(merged.relatedLinksText);
    if (isFolderChanged && !keepExistingLinksOnFolderChange) {
      const oldYoutubeSet = new Set(
        parseYoutubeUrlsFromText(row.youtubeUrlsText)
          .map(normUrlLocal)
          .filter(Boolean)
      );
      const oldRelatedSet = new Set(
        parseRelatedLinksFromText(row.relatedLinksText)
          .map((l) => normUrlLocal(l?.url))
          .filter(Boolean)
      );
      youtubeUrls = youtubeUrls.filter(
        (u) => !oldYoutubeSet.has(normUrlLocal(u))
      );
      relatedLinks = relatedLinks.filter(
        (l) => !oldRelatedSet.has(normUrlLocal(l?.url))
      );
      merged.youtubeUrlsText = youtubeUrls.join("\n");
      merged.relatedLinksText = serializeLinksLocal(relatedLinks);
    }

    if (overrides && Object.keys(overrides).length > 0) {
      setRows((prev) => updateTargetRowLocal(prev, () => ({ ...merged })));
    }

    const isStudentChanged = Boolean(
      overrides?.assignedStudentId &&
        overrides.assignedStudentId !== row.assignedStudentId
    );
    const explicitTeacherConfirm = Boolean(
      overrides &&
        ("isConfirmedByTeacher" in overrides || "assignedStudentId" in overrides)
    );
    const reassignFromStudentId =
      isStudentChanged && row.assignedStudentId ? row.assignedStudentId : undefined;

    const _inFlightMap: Map<string, Promise<any>> =
      typeof inFlightRowSavePromises !== "undefined"
        ? inFlightRowSavePromises
        : ((globalThis as any).__spckInFlightRowSavePromises ||= new Map());
    const _knownVerMap: Map<string, number> =
      typeof latestKnownDraftVersionByRow !== "undefined"
        ? latestKnownDraftVersionByRow
        : ((globalThis as any).__spckLatestKnownDraftVersionByRow ||= new Map());
    const prevInFlight = _inFlightMap.get(rowKey);
    const runRowSave = async (): Promise<any> => {
      if (prevInFlight) {
        await prevInFlight.catch(() => null);
      }
      if (isStudentChanged && sourceRowKey !== rowKey) {
        const prevSourceInFlight = _inFlightMap.get(sourceRowKey);
        if (prevSourceInFlight) {
          await prevSourceInFlight.catch(() => null);
        }
      }
      const knownVer = prevInFlight ? _knownVerMap.get(rowKey) : undefined;
      const effectiveExpectedVersion = isStudentChanged
        ? overrides?.draftVersion ??
          rows.find(
            (r) =>
              r.assignedStudentId === merged.assignedStudentId &&
              !isSameRowLocal(r, row)
          )?.draftVersion
        : typeof knownVer === "number" &&
          typeof merged.draftVersion === "number" &&
          knownVer > merged.draftVersion
        ? knownVer
        : merged.draftVersion;
      const knownSourceVer = isStudentChanged
        ? _knownVerMap.get(sourceRowKey)
        : undefined;
      const reassignFromExpectedVersion = reassignFromStudentId
        ? typeof knownSourceVer === "number" &&
          typeof row.draftVersion === "number" &&
          knownSourceVer > row.draftVersion
          ? knownSourceVer
          : typeof row.draftVersion === "number"
          ? row.draftVersion
          : knownSourceVer
        : undefined;

      const postSaveDraft = async (expVer: number | undefined) => {
        const res = await fetch("/api/spck/save-draft", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            classId: requestClassId,
            studentId: merged.assignedStudentId,
            sessionNumber: targetSessionNum,
            expectedVersion: expVer,
            localFolderPath: merged.folderPath,
            matchScore: merged.matchScore,
            isConfirmedByTeacher: merged.isConfirmedByTeacher,
            confirmTeacherAssignment: explicitTeacherConfirm
              ? Boolean(merged.isConfirmedByTeacher)
              : false,
            projectTitle: merged.projectTitle,
            thumbnailPath: merged.thumbnailPath,
            screenshots: merged.screenshots,
            attachments: merged.attachments,
            youtubeUrls,
            relatedLinks,
            keepExistingLinksOnFolderChange: isFolderChanged
              ? keepExistingLinksOnFolderChange
              : undefined,
            teacherComment: merged.teacherComment,
            teacherNote: merged.teacherNote,
            quickTags: merged.quickTags,
            draftSeq: seq,
            clientSessionId: pageSessionId,
            reassignFromStudentId,
            reassignFolder: Boolean(reassignFromStudentId),
            reassignFromExpectedVersion,
          }),
        });
        const data = await res.json();
        return { res, data };
      };

      try {
        const parseConflictJsonArr = (raw: unknown): any[] => {
          if (Array.isArray(raw)) return raw;
          if (typeof raw !== "string" || !raw.trim()) return [];
          try {
            const parsed = JSON.parse(raw);
            return Array.isArray(parsed) ? parsed : [];
          } catch {
            return [];
          }
        };

        let { res, data } = await postSaveDraft(effectiveExpectedVersion);
        if (
          !res.ok &&
          res.status === 409 &&
          !reassignFromStudentId &&
          !row.hasVersionConflict &&
          options?.autoRetryOnConflict &&
          typeof data?.currentDraftVersion === "number"
        ) {
          // P1-07 + F01: Do NOT advance _knownVerMap before retry succeeds, and ONLY allow
          // auto-retry when ALL submission-affecting fields (including thumbnailPath, screenshots,
          // attachments, youtubeUrls, relatedLinks, and reviewed file hashes) match `srvDraft`!
          const srvDraft = data?.currentSessionDraft;
          const srvRecord = data?.currentRecord;
          const normFolder = (p: unknown) =>
            String(p || "")
              .trim()
              .replace(/[\\/]+$/, "")
              .toLowerCase();
          const normFilePath = (p: unknown) =>
            String(p ?? "")
              .trim()
              .replace(/[\\/]+/g, "/");
          const normFileList = (arr: unknown[]) => arr.map((p) => normFilePath(p));
          const normYoutubeList = (arr: unknown[]) =>
            arr.map((u) => String(u ?? "").trim()).filter(Boolean);
          const normLinksList = (arr: unknown[]) =>
            arr
              .filter(
                (item): item is Record<string, unknown> =>
                  Boolean(item) && typeof item === "object"
              )
              .map((item) => ({
                name: String(item.name ?? "").trim(),
                url: String(item.url ?? "").trim(),
              }));

          const mergedFileHashes =
            typeof extractReviewedFileHashesFromRecord === "function"
              ? extractReviewedFileHashesFromRecord(merged)
              : undefined;
          const serverFileHashes =
            typeof extractReviewedFileHashesFromRecord === "function"
              ? extractReviewedFileHashesFromRecord(srvRecord)
              : undefined;
          const fileHashesMatch = (() => {
            const paths = [
              merged.thumbnailPath,
              ...(merged.screenshots || []),
              ...(merged.attachments || []),
            ]
              .map((p) => String(p || "").trim())
              .filter(Boolean);
            if (paths.length === 0) return true;
            if (!mergedFileHashes && !serverFileHashes) return true;
            if (!mergedFileHashes || !serverFileHashes) return false;
            for (const p of paths) {
              const localHash =
                typeof lookupReviewedFileHash === "function"
                  ? lookupReviewedFileHash(mergedFileHashes, p)
                  : mergedFileHashes[p];
              const srvHash =
                typeof lookupReviewedFileHash === "function"
                  ? lookupReviewedFileHash(serverFileHashes, p)
                  : serverFileHashes[p];
              if (!localHash || !srvHash || localHash !== srvHash) {
                return false;
              }
            }
            return true;
          })();

          const canSafelyAutoRetry =
            Boolean(srvDraft) &&
            String(merged.teacherComment ?? "") === String(srvDraft.teacherComment ?? "") &&
            String(merged.teacherNote ?? "") === String(srvDraft.teacherNote ?? "") &&
            JSON.stringify(merged.quickTags || []) ===
              JSON.stringify(parseConflictJsonArr(srvDraft.quickTagsJson)) &&
            stripUiSessionSuffix(merged.projectTitle || "") ===
              stripUiSessionSuffix(srvDraft.projectTitle || "") &&
            normFolder(merged.folderPath) === normFolder(srvDraft.localFolderPath) &&
            Boolean(merged.isConfirmedByTeacher) === Boolean(srvDraft.isConfirmedByTeacher) &&
            normFilePath(merged.thumbnailPath) === normFilePath(srvDraft.thumbnailPath) &&
            JSON.stringify(normFileList(merged.screenshots || [])) ===
              JSON.stringify(normFileList(parseConflictJsonArr(srvDraft.screenshotsJson))) &&
            JSON.stringify(normFileList(merged.attachments || [])) ===
              JSON.stringify(normFileList(parseConflictJsonArr(srvDraft.attachmentsJson))) &&
            JSON.stringify(normYoutubeList(youtubeUrls)) ===
              JSON.stringify(normYoutubeList(parseConflictJsonArr(srvDraft.youtubeUrlsJson))) &&
            JSON.stringify(normLinksList(relatedLinks)) ===
              JSON.stringify(normLinksList(parseConflictJsonArr(srvDraft.relatedLinksJson))) &&
            fileHashesMatch;

          if (canSafelyAutoRetry) {
            ({ res, data } = await postSaveDraft(data.currentDraftVersion));
          }
        }
        const isLatestForRow =
          latestRowSaveSequence.get(rowKey) === seq &&
          (!activeUiClassId || activeUiClassId === requestClassId);

        if (res.ok && data?.success) {
          if (data.staleIgnored && isLatestForRow) {
            setBannerMessage({
              type: "warning",
              text: "Phiên bản bản nháp trên máy chủ mới hơn. Vui lòng tải lại dữ liệu trước khi lưu tiếp.",
            });
            return false;
          }
          if (isStudentChanged && sourceRowKey !== rowKey) {
            _knownVerMap.delete(sourceRowKey);
          }
          const resolvedNextDraftVersion =
            data.sessionDraft?.draftVersion ??
            data.record?.draftVersion ??
            effectiveExpectedVersion ??
            merged.draftVersion ??
            row.draftVersion;
          if (typeof resolvedNextDraftVersion === "number") {
            const prevKnown = _knownVerMap.get(rowKey) ?? 0;
            if (resolvedNextDraftVersion >= prevKnown) {
              _knownVerMap.set(rowKey, resolvedNextDraftVersion);
            }
          }
          const resolvedThumbPath =
            isFolderChanged && typeof data.sessionDraft?.thumbnailPath === "string"
              ? data.sessionDraft.thumbnailPath
              : merged.thumbnailPath;
          const resolvedScreenshots =
            isFolderChanged && data.sessionDraft?.screenshotsJson !== undefined
              ? parseConflictJsonArr(data.sessionDraft.screenshotsJson)
              : merged.screenshots;
          const resolvedAttachments =
            isFolderChanged && data.sessionDraft?.attachmentsJson !== undefined
              ? parseConflictJsonArr(data.sessionDraft.attachmentsJson)
              : merged.attachments;
          const resolvedYoutubeUrlsText =
            isFolderChanged && data.sessionDraft?.youtubeUrlsJson !== undefined
              ? parseConflictJsonArr(data.sessionDraft.youtubeUrlsJson).join("\n")
              : merged.youtubeUrlsText;
          const resolvedRelatedLinksText =
            isFolderChanged && data.sessionDraft?.relatedLinksJson !== undefined
              ? serializeLinksLocal(
                  parseConflictJsonArr(data.sessionDraft.relatedLinksJson)
                )
              : merged.relatedLinksText;

          const explicitUpdatedFilePaths: string[] = [];
          if (overrides && "thumbnailPath" in overrides && resolvedThumbPath) {
            explicitUpdatedFilePaths.push(resolvedThumbPath);
          }
          if (overrides && "screenshots" in overrides) {
            for (const p of resolvedScreenshots) {
              if (typeof p === "string" && p.trim()) explicitUpdatedFilePaths.push(p);
            }
          }
          if (overrides && "attachments" in overrides) {
            for (const p of resolvedAttachments) {
              if (typeof p === "string" && p.trim()) explicitUpdatedFilePaths.push(p);
            }
          }
          const prevRowFileHashes =
            typeof extractReviewedFileHashesFromRecord === "function"
              ? extractReviewedFileHashesFromRecord(merged)
              : undefined;
          const serverRecordFileHashes =
            typeof extractReviewedFileHashesFromRecord === "function"
              ? extractReviewedFileHashesFromRecord(data.record)
              : undefined;
          const resolvedReviewedFileHashes =
            typeof mergeRowReviewedFileHashes === "function"
              ? mergeRowReviewedFileHashes(prevRowFileHashes, serverRecordFileHashes, {
                  replaceAll: isFolderChanged,
                  updatedPaths: explicitUpdatedFilePaths,
                  activePaths: [
                    resolvedThumbPath,
                    ...resolvedScreenshots,
                    ...resolvedAttachments,
                  ],
                })
              : prevRowFileHashes;

          const resolvedSavedRow = {
            ...merged,
            projectTitle: data.record?.projectTitle || merged.projectTitle,
            baseProjectTitle:
              data.record?.baseProjectTitle ||
              stripUiSessionSuffix(data.record?.projectTitle || merged.projectTitle),
            thumbnailPath: resolvedThumbPath,
            screenshots: resolvedScreenshots,
            attachments: resolvedAttachments,
            youtubeUrlsText: resolvedYoutubeUrlsText,
            relatedLinksText: resolvedRelatedLinksText,
            status: data.record?.status || merged.status,
            contentHash: data.record?.contentHash || "",
            errorMessage: data.record?.errorMessage || null,
            draftVersion: resolvedNextDraftVersion,
            ...(resolvedReviewedFileHashes !== undefined
              ? { reviewedFileHashes: resolvedReviewedFileHashes }
              : {}),
            isDirty: false,
            hasVersionConflict: false,
            conflictServerVersion: null,
            conflictMessage: null,
          } as ScannedFolderUIItem;
          if (data.record && !data.staleIgnored) {
            setRows((prev) =>
              updateTargetRowLocal(prev, (r) => {
                const nextDraftVersion =
                  typeof resolvedNextDraftVersion === "number" &&
                  typeof r.draftVersion === "number"
                    ? Math.max(r.draftVersion, resolvedNextDraftVersion)
                    : resolvedNextDraftVersion;
                if (!isLatestForRow) {
                  return {
                    ...r,
                    draftVersion: nextDraftVersion,
                  };
                }
                const hasLocalEditSinceRequest =
                  r.assignedStudentId !== merged.assignedStudentId ||
                  r.isConfirmedByTeacher !== merged.isConfirmedByTeacher ||
                  r.projectTitle !== merged.projectTitle ||
                  r.thumbnailPath !== merged.thumbnailPath ||
                  r.youtubeUrlsText !== merged.youtubeUrlsText ||
                  r.relatedLinksText !== merged.relatedLinksText ||
                  r.teacherComment !== merged.teacherComment ||
                  (r.teacherNote || "") !== (merged.teacherNote || "") ||
                  JSON.stringify(r.quickTags || []) !==
                    JSON.stringify(merged.quickTags || []) ||
                  Boolean(r.includePresentation) !==
                    Boolean(merged.includePresentation) ||
                  JSON.stringify(r.screenshots) !== JSON.stringify(merged.screenshots) ||
                  JSON.stringify(r.attachments) !== JSON.stringify(merged.attachments);
                const nextSessionResults =
                  parseSessionResultsMap(data.record.sessionResultsJson) ||
                  merged.sessionResults ||
                  r.sessionResults;
                const nextSessionHistory =
                  data.record.sessionHistory || merged.sessionHistory || r.sessionHistory;
                if (hasLocalEditSinceRequest) {
                  return {
                    ...r,
                    sessionResults: nextSessionResults,
                    sessionHistory: nextSessionHistory,
                    draftVersion: nextDraftVersion,
                  };
                }
                return {
                  ...r,
                  projectTitle: data.record.projectTitle || merged.projectTitle,
                  baseProjectTitle:
                    data.record.baseProjectTitle ||
                    stripUiSessionSuffix(data.record.projectTitle || merged.projectTitle),
                  thumbnailPath: resolvedThumbPath,
                  screenshots: resolvedScreenshots,
                  attachments: resolvedAttachments,
                  youtubeUrlsText: resolvedYoutubeUrlsText,
                  relatedLinksText: resolvedRelatedLinksText,
                  teacherComment: merged.teacherComment,
                  teacherNote: merged.teacherNote,
                  quickTags: merged.quickTags,
                  isConfirmedByTeacher: merged.isConfirmedByTeacher,
                  assignedStudentId: merged.assignedStudentId,
                  status: data.record.status,
                  contentHash: data.record.contentHash || "",
                  errorMessage: data.record.errorMessage || null,
                  sessionResults: nextSessionResults,
                  sessionHistory: nextSessionHistory,
                  draftVersion: nextDraftVersion,
                  hasNewerSharedResources: Boolean(data.record.hasNewerSharedResources),
                  isDefaultProductTitle:
                    data.record.isDefaultProductTitle ??
                    isDefaultUiProductTitle(
                      data.record.projectTitle || merged.projectTitle
                    ),
                  thumbnailInspection:
                    data.record.thumbnailInspection || r.thumbnailInspection,
                  ...(resolvedReviewedFileHashes !== undefined
                    ? { reviewedFileHashes: resolvedReviewedFileHashes }
                    : {}),
                  isDirty: false,
                  hasVersionConflict: false,
                  conflictServerVersion: null,
                  conflictMessage: null,
                } as ScannedFolderUIItem;
              })
            );
          }
          return {
            ok: true,
            draftVersion: resolvedNextDraftVersion,
            row: resolvedSavedRow,
          } as any;
        }

        if (isStudentChanged) {
          const isSourceVersionConflict =
            data?.conflictReason === "REASSIGN_SOURCE_VERSION_CONFLICT";
          setRows((prev) =>
            updateTargetRowLocal(prev, () => ({
              ...row,
              ...(isSourceVersionConflict
                ? {
                    hasVersionConflict: true,
                    conflictServerVersion:
                      typeof data?.currentSourceVersion === "number"
                        ? data.currentSourceVersion
                        : null,
                    conflictMessage:
                      data?.error ||
                      "Phiên bản của học viên nguồn đã thay đổi ở tab/tác vụ khác. Vui lòng tải lại trước khi chuyển thư mục.",
                  }
                : {}),
            }))
          );
        } else if (typeof data?.currentDraftVersion === "number") {
          const srvDraft = data?.currentSessionDraft;
          const srvRecord = data?.currentRecord;
          const srvConflictFileHashes =
            typeof extractReviewedFileHashesFromRecord === "function"
              ? extractReviewedFileHashesFromRecord(srvRecord)
              : undefined;
          setRows((prev) =>
            updateTargetRowLocal(prev, (r) => {
              const nextVer = Math.max(r.draftVersion || 0, data.currentDraftVersion);
              // P1-07: ONLY advance draftVersion & _knownVerMap when clean (!isDirty, !hasVersionConflict) AND full srvDraft content is applied!
              if (!r.isDirty && !r.hasVersionConflict && !merged.isDirty && srvDraft) {
                const srvLinks = parseConflictJsonArr(srvDraft.relatedLinksJson);
                const srvYt = parseConflictJsonArr(srvDraft.youtubeUrlsJson);
                _knownVerMap.set(rowKey, nextVer);
                return {
                  ...r,
                  folderPath:
                    typeof srvDraft.localFolderPath === "string"
                      ? srvDraft.localFolderPath
                      : r.folderPath,
                  projectTitle: srvDraft.projectTitle || r.projectTitle,
                  baseProjectTitle: stripUiSessionSuffix(
                    srvDraft.projectTitle || r.projectTitle
                  ),
                  thumbnailPath:
                    typeof srvDraft.thumbnailPath === "string"
                      ? srvDraft.thumbnailPath
                      : r.thumbnailPath,
                  screenshots: parseConflictJsonArr(srvDraft.screenshotsJson),
                  attachments: parseConflictJsonArr(srvDraft.attachmentsJson),
                  youtubeUrlsText: srvYt.join("\n"),
                  relatedLinksText: serializeLinksLocal(srvLinks),
                  teacherComment: srvDraft.teacherComment ?? r.teacherComment,
                  teacherNote: srvDraft.teacherNote ?? r.teacherNote,
                  quickTags: parseConflictJsonArr(srvDraft.quickTagsJson),
                  status: (srvDraft.draftStatus || srvRecord?.status || r.status) as SpckRecordRow["status"],
                  contentHash: srvDraft.approvedContentHash ?? srvRecord?.contentHash ?? "",
                  verifiedAt: srvDraft.lastVerifiedAt ?? srvRecord?.verifiedAt ?? null,
                  isConfirmedByTeacher:
                    srvDraft.isConfirmedByTeacher !== undefined
                      ? Number(srvDraft.isConfirmedByTeacher) === 1
                      : r.isConfirmedByTeacher,
                  ...(srvConflictFileHashes !== undefined
                    ? { reviewedFileHashes: srvConflictFileHashes }
                    : {}),
                  draftVersion: nextVer,
                  isDirty: false,
                  hasVersionConflict: false,
                  conflictServerVersion: null,
                  conflictMessage: null,
                } as ScannedFolderUIItem;
              }
              // Dirty or conflicted or missing srvDraft -> keep r.draftVersion UNCHANGED & DO NOT update _knownVerMap!
              return {
                ...r,
                hasVersionConflict: true,
                conflictServerVersion: data.currentDraftVersion,
                conflictMessage:
                  data?.error ||
                  "Phiên bản trên máy chủ đã thay đổi ở tab/tác vụ khác. Đã tạm khóa lưu tự động dòng này.",
              };
            })
          );
        }

        if (!options?.silentErrorBanner) {
          let bannerErrorText = data?.error || "Không thể lưu nháp SPCK.";
          if (
            data?.conflictReason === "FOLDER_CONFLICT" ||
            data?.conflictReason === "MULTI_OWNER_FOLDER_CONFLICT"
          ) {
            const safeStudents = typeof students !== "undefined" && Array.isArray(students) ? students : [];
            const safeRows = typeof rows !== "undefined" && Array.isArray(rows) ? rows : [];
            const stuNameById = new Map(
              safeStudents.map((s) => [s.studentId, s.fullName])
            );
            const fmtLabel = (sid: string, fallbackName?: string) =>
              typeof formatSpckStudentNameWithId === "function"
                ? formatSpckStudentNameWithId(
                    sid,
                    fallbackName ||
                      stuNameById.get(sid) ||
                      safeRows.find((r) => r.assignedStudentId === sid)?.folderName
                  )
                : fallbackName && fallbackName !== sid
                ? `${fallbackName} (${sid})`
                : sid;
            const involvedLabels: string[] = Array.isArray(data?.involvedStudentLabels)
              ? data.involvedStudentLabels
                  .map((v: unknown) => String(v || "").trim())
                  .filter(Boolean)
              : [];
            if (involvedLabels.length === 0) {
              const targetSid = String(merged.assignedStudentId || "").trim();
              if (targetSid) involvedLabels.push(fmtLabel(targetSid));
              const cIds: string[] = Array.isArray(data?.conflictingStudentIds)
                ? data.conflictingStudentIds
                : [];
              const cNames: string[] = Array.isArray(data?.conflictingStudentNames)
                ? data.conflictingStudentNames
                : [];
              cIds.forEach((cid, i) => {
                const cleanCid = String(cid || "").trim();
                if (!cleanCid) return;
                const lbl = fmtLabel(cleanCid, cNames[i]);
                if (!involvedLabels.includes(lbl)) involvedLabels.push(lbl);
              });
            }
            const missingLabels = involvedLabels.filter(
              (lbl) => lbl && !bannerErrorText.includes(lbl)
            );
            if (missingLabels.length > 0) {
              bannerErrorText = `${bannerErrorText} (${involvedLabels.join(", ")})`;
            }
          }
          setBannerMessage({
            type: "error",
            text: bannerErrorText,
          });
        }
        return false;
      } catch (err) {
        if (isStudentChanged) {
          setRows((prev) => updateTargetRowLocal(prev, () => ({ ...row })));
        }
        if (!options?.silentErrorBanner) {
          setBannerMessage({
            type: "error",
            text: err instanceof Error ? err.message : String(err),
          });
        }
        return false;
      }
    };

    const savePromise = runRowSave();
    _inFlightMap.set(rowKey, savePromise);
    try {
      return await savePromise;
    } finally {
      if (_inFlightMap.get(rowKey) === savePromise) {
        _inFlightMap.delete(rowKey);
      }
    }
  };

  const handleReloadConflictRow = async (targetRow: ScannedFolderUIItem) => {
    const reqClassId = String(selectedClassId || "").trim().toUpperCase();
    const reqSessionNum = selectedSessionNumber;
    const targetStudentId = String(targetRow.assignedStudentId || "").trim();
    if (!reqClassId || !targetStudentId) return;

    try {
      const res = await fetch(
        `/api/spck/list?classId=${encodeURIComponent(reqClassId)}&sessionNumber=${encodeURIComponent(
          String(reqSessionNum)
        )}`
      );
      const data = await res.json();
      if (activeUiClassId && activeUiClassId !== reqClassId) return;
      if (!res.ok || !data?.success || !Array.isArray(data.records)) {
        setBannerMessage({
          type: "error",
          text: data?.error || "Không thể tải bản mới nhất từ máy chủ.",
        });
        return;
      }

      const reloadScopeCheck = validateSpckListResponseScope({
        data,
        explicitClassId: reqClassId,
        explicitSessionNumber: reqSessionNum,
      });
      if (!reloadScopeCheck.valid) {
        const scopeErr =
          reloadScopeCheck.error ||
          `Phản hồi tải lại không khớp Lớp ${reqClassId} — Buổi ${reqSessionNum}. Đã giữ nguyên dữ liệu hiện tại.`;
        setClassLoadError(scopeErr);
        setBannerMessage({
          type: "error",
          text: scopeErr,
        });
        return;
      }

      const freshRec: SpckRecordRow | undefined = data.records.find(
        (r: SpckRecordRow) => r.studentId === targetStudentId
      );
      if (!freshRec) {
        setBannerMessage({
          type: "warning",
          text: "Không tìm thấy bản ghi học viên trên máy chủ để tải lại.",
        });
        return;
      }

      const freshStudent = (Array.isArray(data.students) ? data.students : students).find(
        (s: StudentOption) => s.studentId === targetStudentId
      );
      const builtConflictRow = buildRowFromDbRecord(
        freshRec,
        freshStudent,
        reqSessionNum
      );
      const rebuiltRow: ScannedFolderUIItem = {
        ...builtConflictRow,
        reviewedFileHashes: builtConflictRow.reviewedFileHashes ?? {},
        sourceClassId: builtConflictRow.sourceClassId || reqClassId,
        sourceSessionNumber: builtConflictRow.sourceSessionNumber ?? reqSessionNum,
        isDirty: false,
        hasVersionConflict: false,
        conflictServerVersion: null,
        conflictMessage: null,
      };

      const _knownVerMap: Map<string, number> =
        typeof latestKnownDraftVersionByRow !== "undefined"
          ? latestKnownDraftVersionByRow
          : ((globalThis as any).__spckLatestKnownDraftVersionByRow ||= new Map());
      if (typeof rebuiltRow.draftVersion === "number") {
        const oldKey = getSpckRowCacheKey(reqClassId, reqSessionNum, targetRow);
        const newKey = getSpckRowCacheKey(reqClassId, reqSessionNum, rebuiltRow);
        _knownVerMap.set(oldKey, rebuiltRow.draftVersion);
        _knownVerMap.set(newKey, rebuiltRow.draftVersion);
      }

      setRows((prev) =>
        updateSpckRowInList(prev, targetRow, () => rebuiltRow)
      );
      setBannerMessage({
        type: "success",
        text: `Đã tải bản mới nhất (v${rebuiltRow.draftVersion ?? "?"}) của ${
          freshStudent?.fullName || targetRow.folderName || targetStudentId
        } từ máy chủ và mở khóa lưu tự động.`,
      });
    } catch (err) {
      setBannerMessage({
        type: "error",
        text: err instanceof Error ? err.message : String(err),
      });
    }
  };

  // Safe session switch: flushes any unsaved drafts for the current session before loading the next session
  const handleSessionChange = async (nextSessionNum: 12 | 13 | 14) => {
    const isCurrentViewHealthy =
      !classLoadError &&
      (loadedSessionNumber === null ||
        loadedSessionNumber === selectedSessionNumber) &&
      (!loadedClassId ||
        loadedClassId === String(selectedClassId || "").trim().toUpperCase());
    if (nextSessionNum === selectedSessionNumber && isCurrentViewHealthy) return;
    if (isAnyOperationBusy) return;

    const dirtyRows = isCurrentViewHealthy
      ? rows.filter((r) => r.assignedStudentId && r.isDirty)
      : [];
    if (dirtyRows.length > 0 && selectedClassId) {
      for (const dirtyRow of dirtyRows) {
        const savedOk = await persistRowDraft(
          dirtyRow,
          undefined,
          selectedSessionNumber
        );
        if (!savedOk) {
          setBannerMessage({
            type: "error",
            text: `Không thể lưu nháp Buổi ${selectedSessionNumber} cho học viên '${dirtyRow.folderName || dirtyRow.assignedStudentId}' trước khi chuyển sang Buổi ${nextSessionNum}. Đã giữ nguyên màn hình hiện tại để tránh mất dữ liệu.`,
          });
          return;
        }
      }
    }

    // G01: Do NOT switch selectedSessionNumber prematurely before loadClassData succeeds!
    if (selectedClassId) {
      setBannerMessage(null);
      await loadClassData(selectedClassId, nextSessionNum);
    } else {
      setSelectedSessionNumber(nextSessionNum);
      setSelectedStudentIds(["__AUTO_SELECT__"]);
      setBannerMessage(null);
      setRows((prev) =>
        prev.map((r) => {
          const nextTitle = formatUiSessionTitle(
            r.baseProjectTitle || r.projectTitle,
            nextSessionNum,
            r.folderName
          );
          return {
            ...r,
            projectTitle: nextTitle,
          };
        })
      );
    }
  };

  const handleGenerateAiComments = async (
    targetFolderPaths?: string[],
    options?: GenerateSpckAiOptions
  ): Promise<GenerateSpckAiSummary | void> => {
    const getRowKeyAiLocal = (r: {
      folderPath?: string;
      assignedStudentId?: string;
      folderName?: string;
    }) => {
      if (typeof getSpckRowIdentityKey === "function") {
        return getSpckRowIdentityKey(r as ScannedFolderUIItem);
      }
      const s = String(r?.assignedStudentId || "").trim();
      if (s) return `student:${s}`;
      const f = String(r?.folderPath || "").trim();
      if (f) return `folder:${f}`;
      return `name:${String(r?.folderName || "").trim()}`;
    };
    const normFolderAiLocal = (raw?: string | null) =>
      typeof normalizeSpckFolderPath === "function"
        ? normalizeSpckFolderPath(raw)
        : String(raw || "").trim().replace(/[\\/]+/g, "\\").replace(/\\+$/, "").toLowerCase();
    const allTargetRows =
      typeof selectSpckRowsForAiGeneration === "function"
        ? selectSpckRowsForAiGeneration(rows, targetFolderPaths, options)
        : (() => {
            const assignable = rows.filter((r) => Boolean(String(r?.assignedStudentId || "").trim()));
            const rKeys = Array.isArray(options?.targetRowKeys)
              ? options!.targetRowKeys.map((k) => String(k || "").trim()).filter(Boolean)
              : [];
            const sIds = Array.isArray(options?.targetStudentIds)
              ? options!.targetStudentIds.map((id) => String(id || "").trim()).filter(Boolean)
              : [];
            if (rKeys.length === 0 && sIds.length === 0 && !Array.isArray(targetFolderPaths)) {
              return assignable;
            }
            let candidates = assignable;
            if (sIds.length > 0) {
              const sidSet = new Set(sIds);
              candidates = candidates.filter((r) => sidSet.has(String(r.assignedStudentId || "").trim()));
            }
            if (rKeys.length > 0) {
              const keySet = new Set(rKeys);
              return candidates.filter((r) => keySet.has(getRowKeyAiLocal(r)));
            }
            if (sIds.length > 0) {
              return candidates;
            }
            const canonicalSet = new Set<string>();
            const folderSet = new Set<string>();
            for (const raw of targetFolderPaths || []) {
              const tok = String(raw || "").trim();
              if (!tok) continue;
              if (tok.startsWith("folder:") || tok.startsWith("student:") || tok.startsWith("name:")) {
                canonicalSet.add(tok);
              } else {
                const nf = normFolderAiLocal(tok);
                if (nf) folderSet.add(nf);
              }
            }
            if (canonicalSet.size === 0 && folderSet.size === 0) return [];
            return candidates.filter((r) => {
              if (canonicalSet.size > 0 && canonicalSet.has(getRowKeyAiLocal(r))) return true;
              const nf = normFolderAiLocal(r.folderPath);
              return Boolean(nf && folderSet.has(nf));
            });
          })();

    if (allTargetRows.length === 0) {
      const bannerText =
        "Chưa có học viên nào được gán studentId để AI soạn nhận xét cuối khóa.";
      if (!options?.silentBanner) {
        setBannerMessage({ type: "warning", text: bannerText });
      }
      return {
        totalTargeted: 0,
        successCount: 0,
        skippedVerifiedCount: 0,
        staleConflictCount: 0,
        insufficientCount: 0,
        failedCount: 0,
        bannerType: "warning",
        bannerText,
      };
    }

    const requestClassId = selectedClassId;
    const requestSessionNum = selectedSessionNumber;
    const normReqClassIdAi = String(requestClassId || "").trim().toUpperCase();
    const activeLoadErrorAi =
      typeof classLoadError !== "undefined" ? classLoadError : null;
    const activeLoadedClassIdAi =
      typeof loadedClassId !== "undefined"
        ? String(loadedClassId || "").trim().toUpperCase()
        : "";
    const activeLoadedSessionNumAi =
      typeof loadedSessionNumber !== "undefined" ? loadedSessionNumber : null;
    const hasRowProvenanceMismatchAi = allTargetRows.some((r) => {
      const rClass = String(r.sourceClassId || "").trim().toUpperCase();
      const rSess =
        typeof r.sourceSessionNumber === "number" ? r.sourceSessionNumber : null;
      return (
        Boolean(rClass && rClass !== normReqClassIdAi) ||
        (rSess !== null && rSess !== requestSessionNum)
      );
    });
    if (
      activeLoadErrorAi ||
      (activeLoadedClassIdAi && activeLoadedClassIdAi !== normReqClassIdAi) ||
      (activeLoadedSessionNumAi !== null &&
        activeLoadedSessionNumAi !== requestSessionNum) ||
      hasRowProvenanceMismatchAi
    ) {
      const bannerText =
        activeLoadErrorAi ||
        `Dữ liệu hiển thị không khớp với Lớp ${requestClassId} — Buổi ${requestSessionNum}. Đã chặn chạy AI để tránh ghi nhầm buổi — vui lòng tải lại đúng buổi học.`;
      if (!options?.silentBanner) {
        setBannerMessage({ type: "error", text: bannerText });
      }
      return {
        totalTargeted: allTargetRows.length,
        successCount: 0,
        skippedVerifiedCount: 0,
        staleConflictCount: 0,
        insufficientCount: 0,
        failedCount: allTargetRows.length,
        bannerType: "error",
        bannerText,
      };
    }
    const safeStudentsList: StudentOption[] =
      typeof students !== "undefined" && Array.isArray(students) ? students : [];
    const studentNameById = new Map(
      safeStudentsList.map((s) => [s.studentId, s.fullName])
    );
    const getRowDisplayName = (r: ScannedFolderUIItem) =>
      studentNameById.get(r.assignedStudentId) || r.folderName || r.assignedStudentId;

    // A6 Guard: Block AI generation when any targeted student shares the exact same non-empty folderPath with another student
    const dupFolderMapAi: Map<string, string[]> =
      typeof findDuplicateAssignedFolderPaths === "function"
        ? findDuplicateAssignedFolderPaths(rows)
        : (() => {
            const seen = new Map<string, Set<string>>();
            for (const item of rows) {
              const nf = normFolderAiLocal(item.folderPath);
              const sid = String(item.assignedStudentId || "").trim();
              if (!nf || !sid) continue;
              const st = seen.get(nf) || new Set<string>();
              st.add(sid);
              seen.set(nf, st);
            }
            const out = new Map<string, string[]>();
            for (const [nf, st] of seen.entries()) {
              if (st.size >= 2) out.set(nf, Array.from(st));
            }
            return out;
          })();
    const conflictingFolderAiRows = allTargetRows.filter((r) => {
      const nf = normFolderAiLocal(r.folderPath);
      return Boolean(nf && dupFolderMapAi.has(nf));
    });
    if (conflictingFolderAiRows.length > 0) {
      const conflictLabels =
        typeof collectConflictingFolderOwnerLabels === "function"
          ? collectConflictingFolderOwnerLabels(
              conflictingFolderAiRows,
              rows,
              students,
              dupFolderMapAi
            )
          : (() => {
              const nameMap = new Map(
                (students || []).map((s) => [s.studentId, s.fullName])
              );
              const ownerIds = new Set<string>();
              for (const r of conflictingFolderAiRows) {
                const nf = normFolderAiLocal(r.folderPath);
                const list = nf ? dupFolderMapAi.get(nf) : undefined;
                if (list && list.length > 0) {
                  for (const id of list) if (id) ownerIds.add(id);
                } else if (r.assignedStudentId) {
                  ownerIds.add(r.assignedStudentId);
                }
              }
              return Array.from(ownerIds).map((sid) => {
                const nm =
                  nameMap.get(sid) ||
                  rows.find((r) => r.assignedStudentId === sid)?.folderName ||
                  "";
                return nm && nm !== sid ? `${nm} (${sid})` : sid;
              });
            })();
      const conflictNames = conflictLabels.join(", ");
      const bannerText = `Không thể chạy AI nhận xét vì phát hiện nhiều học viên đang trỏ cùng 1 thư mục SPCK (${conflictNames}). Vui lòng tách riêng thư mục cho từng học viên trước khi tiếp tục.`;
      if (!options?.silentBanner) {
        setBannerMessage({ type: "error", text: bannerText });
      }
      return {
        totalTargeted: allTargetRows.length,
        successCount: 0,
        skippedVerifiedCount: 0,
        staleConflictCount: 0,
        insufficientCount: 0,
        failedCount: conflictingFolderAiRows.length,
        bannerType: "error",
        bannerText,
      };
    }

    const isRowLockedVerified = (r: ScannedFolderUIItem) =>
      r.status === "APPROVED" || r.status === "VERIFIED";
    const isRowPendingVerification = (r: ScannedFolderUIItem) =>
      (r.status as string) === "PENDING_VERIFICATION";
    const isRowSaving = (r: ScannedFolderUIItem) => r.status === "SAVING";
    const lockedRows = allTargetRows.filter(isRowLockedVerified);
    const pendingVerificationRows = allTargetRows.filter(isRowPendingVerification);
    const savingRows = allTargetRows.filter(isRowSaving);
    const unlockedRows = allTargetRows.filter(
      (r) =>
        !isRowLockedVerified(r) &&
        !isRowPendingVerification(r) &&
        !isRowSaving(r)
    );
    const overwritableRows = allTargetRows.filter(
      (r) => !isRowPendingVerification(r) && !isRowSaving(r)
    );

    let effectiveAllowOverwriteVerified = false;
    let allowedOverwriteSet = new Set<string>();
    let targetRows = overwritableRows;
    let preSkippedVerifiedRows: ScannedFolderUIItem[] = [...pendingVerificationRows];
    let preSkippedSavingRows: ScannedFolderUIItem[] = [...savingRows];

    const buildAllLockedAbortedSummary = (): GenerateSpckAiSummary => {
      const parts: string[] = [];
      if (lockedRows.length > 0) {
        parts.push(
          `${lockedRows.length}/${allTargetRows.length} học viên đã duyệt hoặc đã nộp lên LMS (giữ nguyên không ghi đè)`
        );
      }
      if (pendingVerificationRows.length > 0) {
        parts.push(
          `${pendingVerificationRows.length} học viên đang chờ đối chiếu trên LMS (trần 20 bản ghi — cần kiểm tra trực tiếp trên LMS trước khi sửa/chạy lại AI)`
        );
      }
      if (savingRows.length > 0) {
        parts.push(`${savingRows.length} học viên đang lưu/nộp lên LMS`);
      }
      const bannerText = `Không gọi AI cho nhận xét SPCK Buổi ${requestSessionNum}: ${parts.join(
        " | "
      )}.`;
      if (!options?.silentBanner) {
        setBannerMessage({ type: "warning", text: bannerText });
      }
      return {
        totalTargeted: allTargetRows.length,
        successCount: 0,
        skippedVerifiedCount: lockedRows.length + pendingVerificationRows.length,
        staleConflictCount: savingRows.length,
        insufficientCount: 0,
        failedCount: 0,
        bannerType: "warning",
        bannerText,
        abortedAllVerified: true,
      };
    };

    if (options?.allowOverwriteVerified !== undefined) {
      effectiveAllowOverwriteVerified = Boolean(options.allowOverwriteVerified);
      if (effectiveAllowOverwriteVerified) {
        // B9: Even when allowOverwriteVerified=true, NEVER unlock PENDING_VERIFICATION or SAVING!
        if (overwritableRows.length === 0) {
          return buildAllLockedAbortedSummary();
        }
        const explicitAllowed = Array.isArray(options.allowedOverwriteStudentIds)
          ? options.allowedOverwriteStudentIds
          : lockedRows.map((r) => r.assignedStudentId);
        const pendingIdSet = new Set(
          pendingVerificationRows.map((r) => r.assignedStudentId)
        );
        allowedOverwriteSet = new Set(
          explicitAllowed
            .map((id) => String(id || "").trim())
            .filter((id) => Boolean(id) && !pendingIdSet.has(id))
        );
        targetRows = overwritableRows;
        preSkippedVerifiedRows = [...pendingVerificationRows];
        preSkippedSavingRows = [...savingRows];
      } else {
        if (unlockedRows.length === 0) {
          return buildAllLockedAbortedSummary();
        }
        targetRows = unlockedRows;
        preSkippedVerifiedRows = [...lockedRows, ...pendingVerificationRows];
        preSkippedSavingRows = [...savingRows];
      }
    } else if (
      lockedRows.length > 0 &&
      !options?.skipConfirm &&
      typeof window !== "undefined"
    ) {
      const protectedExtraNotes: string[] = [];
      if (pendingVerificationRows.length > 0) {
        protectedExtraNotes.push(
          `${pendingVerificationRows.length} học viên chờ đối chiếu trên LMS`
        );
      }
      if (savingRows.length > 0) {
        protectedExtraNotes.push(`${savingRows.length} học viên đang lưu lên LMS`);
      }
      const protectedExtraSuffix =
        protectedExtraNotes.length > 0
          ? ` (${protectedExtraNotes.join(", ")} sẽ tự động giữ nguyên)`
          : "";
      const confirmMsg =
        unlockedRows.length === 0
          ? `Tất cả ${lockedRows.length}/${allTargetRows.length} học viên đã có nhận xét SPCK Buổi ${requestSessionNum} ở trạng thái Đã duyệt hoặc Đã nộp lên LMS${protectedExtraSuffix}.\n\n• Bấm OK để AI soạn lại ${lockedRows.length} học viên đã duyệt/đã nộp và chuyển về "Chờ duyệt".\n• Bấm Hủy để giữ nguyên toàn bộ.`
          : `Có ${lockedRows.length}/${allTargetRows.length} học viên đã có nhận xét SPCK Buổi ${requestSessionNum} ở trạng thái Đã duyệt hoặc Đã nộp lên LMS${protectedExtraSuffix}.\n\n• Bấm OK để AI soạn lại ${
              lockedRows.length + unlockedRows.length
            } học viên (các bản đã nộp sẽ chuyển về "Chờ duyệt").\n• Bấm Hủy để chỉ AI soạn cho ${
              unlockedRows.length
            } học viên chưa duyệt/chưa nộp và giữ nguyên ${lockedRows.length} bạn đã nộp.`;
      const confirmed = window.confirm(confirmMsg);
      if (confirmed) {
        effectiveAllowOverwriteVerified = true;
        allowedOverwriteSet = new Set(
          lockedRows.map((r) => r.assignedStudentId).filter(Boolean)
        );
        // B9: PENDING_VERIFICATION & SAVING remain strictly excluded even when general confirm returns true!
        targetRows = overwritableRows;
        preSkippedVerifiedRows = [...pendingVerificationRows];
        preSkippedSavingRows = [...savingRows];
      } else {
        effectiveAllowOverwriteVerified = false;
        if (unlockedRows.length === 0) {
          return buildAllLockedAbortedSummary();
        }
        targetRows = unlockedRows;
        preSkippedVerifiedRows = [...lockedRows, ...pendingVerificationRows];
        preSkippedSavingRows = [...savingRows];
      }
    } else if (
      lockedRows.length > 0 ||
      pendingVerificationRows.length > 0 ||
      savingRows.length > 0
    ) {
      effectiveAllowOverwriteVerified = false;
      if (unlockedRows.length === 0) {
        return buildAllLockedAbortedSummary();
      }
      targetRows = unlockedRows;
      preSkippedVerifiedRows = [...lockedRows, ...pendingVerificationRows];
      preSkippedSavingRows = [...savingRows];
    }

    if (!activeUiClassId) {
      activeUiClassId = selectedClassId;
    }
    const targetedRowKeySet = new Set<string>(
      targetRows.map((r) => getRowKeyAiLocal(r))
    );
    const initialRowSnapshots = new Map<
      string,
      {
        teacherComment: string;
        projectTitle: string;
        folderPath: string;
        teacherNote: string;
        quickTagsJson: string;
        includePresentation: boolean;
        thumbnailPath: string;
        screenshotsJson: string;
        attachmentsJson: string;
        youtubeUrlsText: string;
        relatedLinksText: string;
      }
    >(
      targetRows.map((r) => [
        getRowKeyAiLocal(r),
        {
          teacherComment: r.teacherComment,
          projectTitle: r.projectTitle,
          folderPath: r.folderPath,
          teacherNote: r.teacherNote || "",
          quickTagsJson: JSON.stringify(r.quickTags || []),
          includePresentation: Boolean(r.includePresentation),
          thumbnailPath: r.thumbnailPath || "",
          screenshotsJson: JSON.stringify(r.screenshots || []),
          attachmentsJson: JSON.stringify(r.attachments || []),
          youtubeUrlsText: r.youtubeUrlsText || "",
          relatedLinksText: r.relatedLinksText || "",
        },
      ])
    );

    const _inFlightMap: Map<string, Promise<any>> =
      typeof inFlightRowSavePromises !== "undefined"
        ? inFlightRowSavePromises
        : ((globalThis as any).__spckInFlightRowSavePromises ||= new Map());
    const _knownVerMap: Map<string, number> =
      typeof latestKnownDraftVersionByRow !== "undefined"
        ? latestKnownDraftVersionByRow
        : ((globalThis as any).__spckLatestKnownDraftVersionByRow ||= new Map());

    setGeneratingAi(true);
    if (!options?.silentBanner) {
      setBannerMessage(null);
    }
    try {
      const hadInFlightSaves = _inFlightMap.size > 0;
      const settledSavedRowByKey = new Map<string, ScannedFolderUIItem>();
      if (hadInFlightSaves) {
        const entries = Array.from(_inFlightMap.entries());
        const settled = await Promise.allSettled(entries.map(([, p]) => p));
        entries.forEach(([k], idx) => {
          const s = settled[idx];
          if (
            s.status === "fulfilled" &&
            s.value &&
            typeof s.value === "object" &&
            s.value.ok &&
            s.value.row
          ) {
            settledSavedRowByKey.set(k, s.value.row as ScannedFolderUIItem);
          }
        });
      }

      const payloadStudents = targetRows.map((r) => {
        const rKey = `${requestClassId}::S${requestSessionNum}::${getRowKeyAiLocal(r)}`;
        const settledRow = settledSavedRowByKey.get(rKey);
        const knownVer = hadInFlightSaves ? _knownVerMap.get(rKey) : undefined;
        const effectiveRowVersion =
          settledRow && typeof settledRow.draftVersion === "number"
            ? settledRow.draftVersion
            : typeof knownVer === "number" &&
              typeof r.draftVersion === "number" &&
              knownVer > r.draftVersion
            ? knownVer
            : r.draftVersion;
        const effectiveRowStatus = settledRow ? settledRow.status : r.status;
        const effectiveRowHash = settledRow
          ? settledRow.contentHash || undefined
          : r.contentHash || undefined;
        return {
          studentId: r.assignedStudentId,
          expectedVersion: effectiveRowVersion,
          expectedStatus: effectiveRowStatus,
          expectedApprovedHash: effectiveRowHash,
          allowOverwriteVerified: Boolean(
            effectiveAllowOverwriteVerified &&
              allowedOverwriteSet.has(r.assignedStudentId)
          ),
          projectTitle: r.projectTitle,
          localFolderPath: r.folderPath,
          thumbnailPath: r.thumbnailPath,
          screenshots: r.screenshots,
          attachments: r.attachments,
          youtubeUrls: parseYoutubeUrlsFromText(r.youtubeUrlsText),
          relatedLinks: parseRelatedLinksFromText(r.relatedLinksText),
          quickTags: r.quickTags,
          teacherNote: r.teacherNote,
          includePresentation: r.includePresentation,
        };
      });

      const res = await fetch("/api/spck/generate-ai", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          classId: requestClassId,
          sessionNumber: requestSessionNum,
          allowOverwriteVerified: effectiveAllowOverwriteVerified,
          students: payloadStudents,
        }),
      });
      const data = await res.json();
      if (activeUiClassId && activeUiClassId !== requestClassId) {
        return;
      }
      if (!data.success) {
        const errText = data.error || "Lỗi khi gọi AI soạn nhận xét cuối khóa.";
        if (!options?.silentBanner) {
          setBannerMessage({
            type: "error",
            text: errText,
          });
        }
        return {
          totalTargeted: allTargetRows.length,
          successCount: 0,
          skippedVerifiedCount: preSkippedVerifiedRows.length,
          staleConflictCount: preSkippedSavingRows.length,
          insufficientCount: 0,
          failedCount: targetRows.length,
          bannerType: "error",
          bannerText: errText,
        };
      }

      const resultByStudent = new Map<string, any>(
        (data.results || []).map((item: any) => [item.studentId, item])
      );
      const recordByStudent = new Map<string, SpckRecordRow>(
        (data.records || []).map((rec: SpckRecordRow) => [rec.studentId, rec])
      );

      setRows((prev) =>
        prev.map((row) => {
          const rowIdentityKey = getRowKeyAiLocal(row);
          const gen = targetedRowKeySet.has(rowIdentityKey)
            ? resultByStudent.get(row.assignedStudentId)
            : undefined;
          // P1-07: Other students not in this AI request MUST remain completely untouched (NEVER bump draftVersion or _knownVerMap!)
          if (!gen) {
            return row;
          }
          const updatedRec = recordByStudent.get(row.assignedStudentId);
          const resolvedDraftVersion =
            (typeof gen.draftVersion === "number" ? gen.draftVersion : undefined) ??
            updatedRec?.draftVersion ??
            row.draftVersion;

          if (gen.staleIgnored) {
            // P1-07: Keep existing row.draftVersion unchanged and DO NOT touch _knownVerMap!
            if (!gen.skippedBecauseVerified) {
              return {
                ...row,
                hasVersionConflict: true,
                conflictServerVersion:
                  typeof gen.draftVersion === "number"
                    ? gen.draftVersion
                    : typeof updatedRec?.draftVersion === "number"
                    ? updatedRec.draftVersion
                    : null,
                conflictMessage:
                  gen.errorMessage ||
                  "Phiên bản trên máy chủ đã thay đổi ở tab/tác vụ khác. Đã tạm khóa lưu tự động dòng này.",
              };
            }
            return row;
          }

          const snap = initialRowSnapshots.get(rowIdentityKey);
          if (
            snap &&
            (row.teacherComment !== snap.teacherComment ||
              row.projectTitle !== snap.projectTitle ||
              row.folderPath !== snap.folderPath ||
              (row.teacherNote || "") !== snap.teacherNote ||
              JSON.stringify(row.quickTags || []) !== snap.quickTagsJson ||
              Boolean(row.includePresentation) !== snap.includePresentation ||
              (row.thumbnailPath || "") !== snap.thumbnailPath ||
              JSON.stringify(row.screenshots || []) !== snap.screenshotsJson ||
              JSON.stringify(row.attachments || []) !== snap.attachmentsJson ||
              (row.youtubeUrlsText || "") !== snap.youtubeUrlsText ||
              (row.relatedLinksText || "") !== snap.relatedLinksText)
          ) {
            // P1-07: Local edit occurred while AI ran -> keep row.draftVersion unchanged & DO NOT touch _knownVerMap!
            const serverVersionAdvanced =
              typeof resolvedDraftVersion === "number" &&
              resolvedDraftVersion !== row.draftVersion;
            return {
              ...row,
              isDirty: true,
              ...(serverVersionAdvanced
                ? {
                    hasVersionConflict: true,
                    conflictServerVersion: resolvedDraftVersion,
                    conflictMessage:
                      "AI đã tạo phiên bản mới trên máy chủ trong lúc bạn đang sửa trực tiếp. Đã giữ nguyên chữ đang gõ và tạm khóa lưu tự động.",
                  }
                : {}),
            };
          }

          // Clean apply ONLY: update draftVersion & _knownVerMap when AI result actually writes new content
          const didApplyAiWrite = gen.status === "WAITING_APPROVAL";
          const nextDraftVersion = didApplyAiWrite
            ? resolvedDraftVersion
            : row.draftVersion;
          if (
            didApplyAiWrite &&
            typeof nextDraftVersion === "number" &&
            row.assignedStudentId
          ) {
            const rKey = `${requestClassId}::S${requestSessionNum}::${getRowKeyAiLocal(row)}`;
            const prevKnown = _knownVerMap.get(rKey) ?? 0;
            if (nextDraftVersion >= prevKnown) {
              _knownVerMap.set(rKey, nextDraftVersion);
            }
          }

          const keepLockedStatusOnNonWrite =
            (gen.status === "FAILED" || gen.status === "INSUFFICIENT_INFO") &&
            (row.status === "APPROVED" || row.status === "VERIFIED");
          return {
            ...row,
            projectTitle: didApplyAiWrite
              ? updatedRec?.projectTitle || row.projectTitle
              : row.projectTitle,
            teacherComment: didApplyAiWrite
              ? gen.formattedTeacherComment
              : row.teacherComment,
            status: keepLockedStatusOnNonWrite ? row.status : gen.status,
            contentHash: didApplyAiWrite ? "" : row.contentHash,
            verifiedAt: didApplyAiWrite
              ? updatedRec?.verifiedAt ?? null
              : row.verifiedAt,
            errorMessage: gen.errorMessage || null,
            draftVersion: nextDraftVersion,
            sessionHistory: updatedRec?.sessionHistory || row.sessionHistory,
            isDirty: false,
            hasVersionConflict: false,
            conflictServerVersion: null,
            conflictMessage: null,
          };
        })
      );

      const stageMeta = getStageMeta(requestSessionNum);
      const generatedResults = Array.isArray(data.results) ? data.results : [];
      const successCount = generatedResults.filter(
        (item: any) =>
          item.status === "WAITING_APPROVAL" &&
          !item.staleIgnored &&
          String(item.formattedTeacherComment || "").trim().length > 0
      ).length;
      const insufficientItems = generatedResults.filter(
        (item: any) => item.status === "INSUFFICIENT_INFO"
      );
      const failedItems = generatedResults.filter(
        (item: any) => item.status === "FAILED"
      );
      const apiSkippedVerifiedItems = generatedResults.filter(
        (item: any) => Boolean(item.staleIgnored) && Boolean(item.skippedBecauseVerified)
      );
      const staleConflictItems = generatedResults.filter(
        (item: any) => Boolean(item.staleIgnored) && !item.skippedBecauseVerified
      );
      const totalSkippedVerifiedCount =
        preSkippedVerifiedRows.length + apiSkippedVerifiedItems.length;
      const skippedVerifiedNames = [
        ...preSkippedVerifiedRows.map(getRowDisplayName),
        ...apiSkippedVerifiedItems.map((it: any) => it.fullName || it.studentId),
      ];
      const totalStaleConflictCount =
        preSkippedSavingRows.length + staleConflictItems.length;
      const staleConflictNames = [
        ...preSkippedSavingRows.map(getRowDisplayName),
        ...staleConflictItems.map((it: any) => it.fullName || it.studentId),
      ];

      let bannerType: "success" | "warning" | "error" = "success";
      let bannerText = "";

      if (
        insufficientItems.length === 0 &&
        failedItems.length === 0 &&
        totalStaleConflictCount === 0 &&
        totalSkippedVerifiedCount === 0 &&
        successCount >= allTargetRows.length
      ) {
        bannerType = "success";
        bannerText = `Đã hoàn tất AI soạn nhận xét Buổi ${requestSessionNum}${stageMeta.stageTitle ? ` (${stageMeta.stageTitle})` : ""} cho ${successCount}/${allTargetRows.length} học viên.`;
      } else {
        const detailParts: string[] = [];
        if (totalSkippedVerifiedCount > 0) {
          detailParts.push(
            `giữ nguyên ${totalSkippedVerifiedCount} học viên đã duyệt/nộp LMS${
              skippedVerifiedNames.length > 0 && skippedVerifiedNames.length <= 4
                ? ` (${skippedVerifiedNames.join(", ")})`
                : ""
            }`
          );
        }
        if (insufficientItems.length > 0) {
          detailParts.push(
            `${insufficientItems.length} học viên thiếu Quick Tags / Ghi chú (${insufficientItems
              .map((it: any) => it.fullName || it.studentId)
              .join(", ")})`
          );
        }
        if (failedItems.length > 0) {
          detailParts.push(
            `${failedItems.length} học viên lỗi AI (${failedItems
              .map((it: any) => `${it.fullName || it.studentId}: ${it.errorMessage || "Lỗi"}`)
              .join("; ")})`
          );
        }
        if (totalStaleConflictCount > 0) {
          detailParts.push(
            `${totalStaleConflictCount} học viên đang có thao tác lưu/xung đột khác (${staleConflictNames.join(
              ", "
            )})`
          );
        }
        if (detailParts.length === 0) {
          detailParts.push("chưa có nhận xét mới nào được tạo");
        }
        bannerType =
          failedItems.length > 0 && successCount === 0
            ? "error"
            : successCount > 0 || totalSkippedVerifiedCount > 0
            ? "warning"
            : "error";
        bannerText = `AI đã soạn ${successCount}/${allTargetRows.length} nhận xét SPCK Buổi ${requestSessionNum} — ${detailParts.join(
          " | "
        )}.`;
      }

      if (!options?.silentBanner) {
        setBannerMessage({
          type: bannerType,
          text: bannerText,
        });
      }
      return {
        totalTargeted: allTargetRows.length,
        successCount,
        skippedVerifiedCount: totalSkippedVerifiedCount,
        staleConflictCount: totalStaleConflictCount,
        insufficientCount: insufficientItems.length,
        failedCount: failedItems.length,
        bannerType,
        bannerText,
      };
    } catch (err) {
      const errText = err instanceof Error ? err.message : String(err);
      if (!options?.silentBanner) {
        setBannerMessage({
          type: "error",
          text: errText,
        });
      }
      return {
        totalTargeted: allTargetRows.length,
        successCount: 0,
        skippedVerifiedCount: preSkippedVerifiedRows.length,
        staleConflictCount: preSkippedSavingRows.length,
        insufficientCount: 0,
        failedCount: targetRows.length,
        bannerType: "error",
        bannerText: errText,
      };
    } finally {
      setGeneratingAi(false);
    }
  };

  const handleApproveAndUpload = async (
    targetStudentIds: string[],
    _triggerUploadAfterApprove = true,
    overrideSessionNumber?: number
  ) => {
    const rawSessionNum =
      overrideSessionNumber !== undefined
        ? Number(overrideSessionNumber)
        : Number(selectedSessionNumber);
    if (![12, 13, 14].includes(rawSessionNum)) {
      setBannerMessage({
        type: "error",
        text: `Buổi nộp SPCK không hợp lệ (${String(overrideSessionNumber ?? selectedSessionNumber)}). Vui lòng chọn đúng Buổi 12, 13 hoặc 14 ở Bước 1 trước khi nộp (không tự động chuyển sang Buổi 13).`,
      });
      return;
    }
    const targetSessionNum = rawSessionNum as 12 | 13 | 14;

    const inactiveTargetIdSet = new Set(
      (typeof students !== "undefined" && Array.isArray(students) ? students : [])
        .filter(
          (s) =>
            s &&
            s.isActive !== undefined &&
            s.isActive !== null &&
            Number(s.isActive) === 0 &&
            Boolean(s.studentId)
        )
        .map((s) => s.studentId)
    );
    const normalizedTargetIds = Array.from(
      new Set((targetStudentIds || []).map((id) => String(id || "").trim()).filter(Boolean))
    ).filter((id) => !inactiveTargetIdSet.has(id));
    if (!selectedClassId || normalizedTargetIds.length === 0) {
      setBannerMessage({
        type: "warning",
        text:
          (targetStudentIds || []).length > 0 && inactiveTargetIdSet.size > 0
            ? "Các học viên được chọn đều đã ngừng hoạt động (nghỉ học/chuyển lớp) — không thể duyệt & nộp tự động."
            : "Chưa có học viên hợp lệ nào được chọn để nộp SPCK.",
      });
      return;
    }

    if (duplicateStudentIds.size > 0) {
      const dupNameMap = new Map((students || []).map((s) => [s.studentId, s.fullName]));
      const fmtStudentLabel = (sid: string) =>
        typeof formatSpckStudentNameWithId === "function"
          ? formatSpckStudentNameWithId(
              sid,
              dupNameMap.get(sid) ||
                rows.find((r) => r.assignedStudentId === sid)?.folderName
            )
          : (() => {
              const nm =
                dupNameMap.get(sid) ||
                rows.find((r) => r.assignedStudentId === sid)?.folderName ||
                "";
              return nm && nm !== sid ? `${nm} (${sid})` : sid;
            })();
      const dupErr = `Phát hiện học viên bị ghép trùng nhiều thư mục (${Array.from(
        duplicateStudentIds
      )
        .map(fmtStudentLabel)
        .join(", ")}). Vui lòng xử lý trên Bảng Ghép nối trước khi nộp.`;
      setBannerMessage({
        type: "error",
        text: dupErr,
      });
      const dupSummary: SpckBatchSubmissionSummaryUI = {
        sessionNumber: targetSessionNum,
        totalSelected: normalizedTargetIds.length,
        verifiedItems: [],
        failedItems: normalizedTargetIds.map((id) => ({
          studentId: id,
          studentName: fmtStudentLabel(id),
          reason: dupErr,
        })),
        skippedItems: [],
        retryStudentIds: normalizedTargetIds,
        completedAt: new Date().toLocaleTimeString("vi-VN"),
      };
      setLastSubmissionSummary(dupSummary);
      return dupSummary;
    }

    // A6 Guard: Block approval/upload if any targeted student shares a non-empty folderPath with another student
    const normFolderApprove = (raw?: string | null) =>
      typeof normalizeSpckFolderPath === "function"
        ? normalizeSpckFolderPath(raw)
        : String(raw || "").trim().replace(/[\\/]+/g, "\\").replace(/\\+$/, "").toLowerCase();
    const dupFolderMapApprove: Map<string, string[]> =
      typeof duplicateFolderPaths !== "undefined"
        ? duplicateFolderPaths
        : typeof findDuplicateAssignedFolderPaths === "function"
        ? findDuplicateAssignedFolderPaths(rows)
        : (() => {
            const seen = new Map<string, Set<string>>();
            for (const item of rows) {
              const nf = normFolderApprove(item.folderPath);
              const sid = String(item.assignedStudentId || "").trim();
              if (!nf || !sid) continue;
              const st = seen.get(nf) || new Set<string>();
              st.add(sid);
              seen.set(nf, st);
            }
            const out = new Map<string, string[]>();
            for (const [nf, st] of seen.entries()) {
              if (st.size >= 2) out.set(nf, Array.from(st));
            }
            return out;
          })();
    const conflictingApproveIds = normalizedTargetIds.filter((sid) => {
      const r = rows.find((item) => item.assignedStudentId === sid);
      const nf = r ? normFolderApprove(r.folderPath) : "";
      return Boolean(nf && dupFolderMapApprove.has(nf));
    });
    if (conflictingApproveIds.length > 0) {
      const approveNameMap = new Map((students || []).map((s) => [s.studentId, s.fullName]));
      const fmtApproveLabel = (sid: string) =>
        typeof formatSpckStudentNameWithId === "function"
          ? formatSpckStudentNameWithId(
              sid,
              approveNameMap.get(sid) ||
                rows.find((r) => r.assignedStudentId === sid)?.folderName
            )
          : (() => {
              const nm =
                approveNameMap.get(sid) ||
                rows.find((r) => r.assignedStudentId === sid)?.folderName ||
                "";
              return nm && nm !== sid ? `${nm} (${sid})` : sid;
            })();
      const conflictOwnerLabels =
        typeof collectConflictingFolderOwnerLabels === "function"
          ? collectConflictingFolderOwnerLabels(
              conflictingApproveIds,
              rows,
              students,
              dupFolderMapApprove
            )
          : (() => {
              const ownerIds = new Set<string>();
              for (const sid of conflictingApproveIds) {
                const r = rows.find((item) => item.assignedStudentId === sid);
                const nf = r ? normFolderApprove(r.folderPath) : "";
                const list = nf ? dupFolderMapApprove.get(nf) : undefined;
                if (list && list.length > 0) {
                  for (const oid of list) if (oid) ownerIds.add(oid);
                } else if (sid) {
                  ownerIds.add(sid);
                }
              }
              return Array.from(ownerIds).map(fmtApproveLabel);
            })();
      const dupFolderErr = `Phát hiện nhiều học viên đang trỏ cùng 1 thư mục SPCK (${conflictOwnerLabels.join(", ")}). Vui lòng tách riêng thư mục cho từng học viên trước khi duyệt/nộp.`;
      setBannerMessage({
        type: "error",
        text: dupFolderErr,
      });
      const dupFolderSummary: SpckBatchSubmissionSummaryUI = {
        sessionNumber: targetSessionNum,
        totalSelected: normalizedTargetIds.length,
        verifiedItems: [],
        failedItems: conflictingApproveIds.map((id) => ({
          studentId: id,
          studentName: fmtApproveLabel(id),
          reason: dupFolderErr,
        })),
        skippedItems: [],
        retryStudentIds: normalizedTargetIds,
        completedAt: new Date().toLocaleTimeString("vi-VN"),
      };
      setLastSubmissionSummary(dupFolderSummary);
      return dupFolderSummary;
    }

    const requestClassId = selectedClassId;
    const normReqClassId = String(requestClassId || "").trim().toUpperCase();
    const activeLoadError =
      typeof classLoadError !== "undefined" ? classLoadError : null;
    const activeLoadedClassId =
      typeof loadedClassId !== "undefined"
        ? String(loadedClassId || "").trim().toUpperCase()
        : "";
    const activeLoadedSessionNum =
      typeof loadedSessionNumber !== "undefined" ? loadedSessionNumber : null;
    const studentNameMap = new Map(students.map((s) => [s.studentId, s.fullName]));
    const resolveStudentLabel = (sid: string) =>
      studentNameMap.get(sid) ||
      rows.find((r) => r.assignedStudentId === sid)?.folderName ||
      sid;

    // G01 Guard: Verify class/session load succeeded and every targeted row's provenance matches target (classId, sessionNumber)
    const mismatchedTargetIds = normalizedTargetIds.filter((sid) => {
      const r = rows.find((item) => item.assignedStudentId === sid);
      if (!r) return false;
      const rClass = String(r.sourceClassId || "").trim().toUpperCase();
      const rSess =
        typeof r.sourceSessionNumber === "number" ? r.sourceSessionNumber : null;
      return (
        Boolean(rClass && rClass !== normReqClassId) ||
        (rSess !== null && rSess !== targetSessionNum)
      );
    });
    if (
      activeLoadError ||
      (activeLoadedClassId && activeLoadedClassId !== normReqClassId) ||
      (activeLoadedSessionNum !== null &&
        activeLoadedSessionNum !== targetSessionNum) ||
      mismatchedTargetIds.length > 0
    ) {
      const scopeErr =
        activeLoadError ||
        `Dữ liệu hiển thị không khớp với Lớp ${requestClassId} — Buổi ${targetSessionNum}. Đã chặn Duyệt & Nộp để tránh ghi nhầm buổi — vui lòng tải lại đúng buổi học.`;
      setBannerMessage({
        type: "error",
        text: scopeErr,
      });
      const scopeFailSummary: SpckBatchSubmissionSummaryUI = {
        classId: requestClassId,
        sessionNumber: targetSessionNum,
        totalSelected: normalizedTargetIds.length,
        verifiedItems: [],
        failedItems: normalizedTargetIds.map((id) => ({
          studentId: id,
          studentName: resolveStudentLabel(id),
          reason: scopeErr,
        })),
        skippedItems: [],
        retryStudentIds: normalizedTargetIds,
        completedAt: new Date().toLocaleTimeString("vi-VN"),
      };
      setLastSubmissionSummary(scopeFailSummary);
      return scopeFailSummary;
    }

    if (!activeUiClassId) {
      activeUiClassId = selectedClassId;
    }

    setUploading(true);
    setActiveActionLabel(
      `Đang kiểm tra & nộp ${normalizedTargetIds.length} bài — Buổi ${targetSessionNum} (Lớp ${requestClassId})...`
    );
    setBannerMessage(null);
    let approvedIds: string[] = [];
    const approveSkippedMap = new Map<string, string>();
    const draftSaveFailedMap = new Map<string, string>();
    try {
      const savedRowsByStudent = new Map<string, ScannedFolderUIItem>();
      const idsForApprove: string[] = [];
      // Save latest drafts first; isolate per-student failures in multi-student batches
      for (const sid of normalizedTargetIds) {
        const row = rows.find((r) => r.assignedStudentId === sid);
        if (row) {
          const savedRes: any = await persistRowDraft(
            row,
            undefined,
            targetSessionNum,
            {
              autoRetryOnConflict: true,
              silentErrorBanner: normalizedTargetIds.length > 1,
            }
          );
          if (activeUiClassId && activeUiClassId !== requestClassId) {
            return;
          }
          if (!savedRes) {
            const failReason =
              "Không thể lưu bản nháp trước khi duyệt (xung đột phiên bản hoặc dữ liệu không hợp lệ).";
            if (normalizedTargetIds.length === 1) {
              const failSummary: SpckBatchSubmissionSummaryUI = {
                sessionNumber: targetSessionNum,
                totalSelected: 1,
                verifiedItems: [],
                failedItems: [
                  {
                    studentId: sid,
                    studentName: resolveStudentLabel(sid),
                    reason: failReason,
                  },
                ],
                skippedItems: [],
                retryStudentIds: [sid],
                completedAt: new Date().toLocaleTimeString("vi-VN"),
              };
              setLastSubmissionSummary(failSummary);
              return failSummary;
            }
            draftSaveFailedMap.set(sid, failReason);
            continue;
          }
          if (typeof savedRes === "object" && savedRes.row) {
            savedRowsByStudent.set(sid, savedRes.row);
          } else if (typeof savedRes === "object" && typeof savedRes.draftVersion === "number") {
            savedRowsByStudent.set(sid, {
              ...row,
              draftVersion: savedRes.draftVersion,
            });
          }
        }
        idsForApprove.push(sid);
      }

      if (idsForApprove.length === 0) {
        const draftFailedOnly = Array.from(draftSaveFailedMap.entries()).map(
          ([studentId, reason]) => ({
            studentId,
            studentName: resolveStudentLabel(studentId),
            reason,
          })
        );
        const failSummary: SpckBatchSubmissionSummaryUI = {
          sessionNumber: targetSessionNum,
          totalSelected: normalizedTargetIds.length,
          verifiedItems: [],
          failedItems: draftFailedOnly,
          skippedItems: [],
          retryStudentIds: normalizedTargetIds,
          completedAt: new Date().toLocaleTimeString("vi-VN"),
        };
        setLastSubmissionSummary(failSummary);
        setBannerMessage({
          type: "error",
          text:
            draftFailedOnly[0]?.reason ||
            "Không thể lưu bản nháp trước khi duyệt.",
        });
        return failSummary;
      }

      if (activeUiClassId && activeUiClassId !== requestClassId) {
        return;
      }

      const isRealLoadedSession = Boolean(
        activeLoadedClassId || activeLoadedSessionNum !== null
      );
      const reviewedItems = idsForApprove
        .map((sid) => savedRowsByStudent.get(sid) || rows.find((r) => r.assignedStudentId === sid))
        .filter(Boolean)
        .map((r) => {
          const rowReviewedHashes =
            typeof extractReviewedFileHashesFromRecord === "function"
              ? extractReviewedFileHashesFromRecord(r)
              : (r as any)?.reviewedFileHashes;
          const shouldSendReviewedHashes =
            rowReviewedHashes !== undefined || isRealLoadedSession;
          return {
            studentId: r!.assignedStudentId,
            draftVersion: r!.draftVersion,
            localFolderPath: r!.folderPath,
            isConfirmedByTeacher: r!.isConfirmedByTeacher ? 1 : 0,
            projectTitle: r!.projectTitle,
            thumbnailPath: r!.thumbnailPath,
            screenshotsJson: JSON.stringify(r!.screenshots || []),
            attachmentsJson: JSON.stringify(r!.attachments || []),
            youtubeUrlsJson: JSON.stringify(parseYoutubeUrlsFromText(r!.youtubeUrlsText)),
            relatedLinksJson: JSON.stringify(parseRelatedLinksFromText(r!.relatedLinksText)),
            teacherComment: r!.teacherComment,
            ...(shouldSendReviewedHashes
              ? { reviewedFileHashes: rowReviewedHashes ?? {} }
              : {}),
          };
        });

      const approveRes = await fetch("/api/spck/approve", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          classId: requestClassId,
          sessionNumber: targetSessionNum,
          studentIds: idsForApprove,
          reviewedItems,
          isolatePerStudent: normalizedTargetIds.length > 1,
        }),
      });
      const approveData = await approveRes.json();
      if (activeUiClassId && activeUiClassId !== requestClassId) {
        return;
      }

      if (!approveData.success) {
        const approveFailApprovedIds = new Set<string>(
          Array.isArray(approveData.approvedStudentIds)
            ? approveData.approvedStudentIds.map((id: any) => String(id || ""))
            : []
        );
        if (
          approveFailApprovedIds.size > 0 &&
          Array.isArray(approveData.records) &&
          approveData.records.length > 0
        ) {
          const _knownVerMapApproveErr: Map<string, number> =
            typeof latestKnownDraftVersionByRow !== "undefined"
              ? latestKnownDraftVersionByRow
              : ((globalThis as any).__spckLatestKnownDraftVersionByRow ||= new Map());
          const errDbByStu = new Map<string, SpckRecordRow>(
            approveData.records
              .filter((r: SpckRecordRow) => !r.classId || r.classId === requestClassId)
              .map((r: SpckRecordRow) => [r.studentId, r])
          );
          setRows((prev) =>
            prev.map((row) => {
              if (
                !approveFailApprovedIds.has(row.assignedStudentId) ||
                row.isDirty ||
                row.hasVersionConflict
              ) {
                return row;
              }
              const rec = errDbByStu.get(row.assignedStudentId);
              if (!rec) return row;
              const nextVer = rec.draftVersion ?? row.draftVersion;
              if (typeof nextVer === "number" && row.assignedStudentId) {
                const rKey = getSpckRowCacheKey(requestClassId, targetSessionNum, row);
                const prevKnown = _knownVerMapApproveErr.get(rKey) ?? 0;
                if (nextVer >= prevKnown) {
                  _knownVerMapApproveErr.set(rKey, nextVer);
                }
              }
              return {
                ...row,
                projectTitle: rec.projectTitle || row.projectTitle,
                status: rec.status,
                contentHash: rec.contentHash || "",
                verifiedAt: rec.verifiedAt,
                errorMessage: rec.errorMessage,
                draftVersion: nextVer,
                sessionResults:
                  parseSessionResultsMap(rec.sessionResultsJson) || row.sessionResults,
                sessionHistory: rec.sessionHistory || row.sessionHistory,
                isDirty: false,
                hasVersionConflict: false,
                conflictServerVersion: null,
                conflictMessage: null,
              };
            })
          );
        }
        const draftFailedList = Array.from(draftSaveFailedMap.entries()).map(
          ([studentId, reason]) => ({
            studentId,
            studentName: resolveStudentLabel(studentId),
            reason,
          })
        );
        const approveSkippedList: Array<{
          studentId: string;
          studentName: string;
          reason: string;
        }> = Array.isArray(approveData.skipped)
          ? approveData.skipped.map((item: any) => ({
              studentId: String(item.studentId || ""),
              studentName: resolveStudentLabel(String(item.studentId || "")),
              reason: String(item.reason || approveData.error || "Chưa đủ điều kiện nộp."),
            }))
          : [];
        const approveRetryIds = Array.from(
          new Set([
            ...draftFailedList.map((f) => f.studentId),
            ...(approveSkippedList.length > 0
              ? approveSkippedList
                  .filter((s) => !/vắng\s+mặt.*miễn\s+nộp/i.test(s.reason))
                  .map((s) => s.studentId)
              : idsForApprove),
          ])
        );
        const allApproveSkippedAreAbsent =
          draftFailedList.length === 0 &&
          approveSkippedList.length > 0 &&
          approveRetryIds.length === 0;
        const approveErrReason =
          approveData.error || "Không thể chuẩn bị gói SPCK trước khi nộp.";
        const approveFailSummary: SpckBatchSubmissionSummaryUI = {
          sessionNumber: targetSessionNum,
          totalSelected: normalizedTargetIds.length,
          verifiedItems: [],
          failedItems:
            approveSkippedList.length > 0
              ? draftFailedList
              : [
                  ...draftFailedList,
                  ...idsForApprove.map((id) => ({
                    studentId: id,
                    studentName: resolveStudentLabel(id),
                    reason: approveErrReason,
                  })),
                ],
          skippedItems: approveSkippedList,
          retryStudentIds: approveRetryIds,
          completedAt: new Date().toLocaleTimeString("vi-VN"),
        };
        setLastSubmissionSummary(approveFailSummary);
        if (allApproveSkippedAreAbsent) {
          setSelectedStudentIds([]);
        }
        if (approveSkippedList.length > 0) {
          setBannerMessage({
            type: allApproveSkippedAreAbsent ? "warning" : "error",
            text: `Đã nộp 0/${normalizedTargetIds.length} bài (Buổi ${targetSessionNum}) — ${approveSkippedList.length} bài bị bỏ qua: ${approveSkippedList
              .map((s) => `${s.studentName} (${s.reason})`)
              .join("; ")}`,
          });
        } else {
          setBannerMessage({
            type: "error",
            text: approveErrReason,
          });
        }
        return approveFailSummary;
      }

      approvedIds = Array.isArray(approveData.approvedStudentIds)
        ? approveData.approvedStudentIds
        : [];
      const approvedIdSet = new Set(approvedIds);
      const _knownVerMapApprove: Map<string, number> =
        typeof latestKnownDraftVersionByRow !== "undefined"
          ? latestKnownDraftVersionByRow
          : ((globalThis as any).__spckLatestKnownDraftVersionByRow ||= new Map());
      const dbByStu = new Map<string, SpckRecordRow>(
        (approveData.records || [])
          .filter((r: SpckRecordRow) => !r.classId || r.classId === requestClassId)
          .map((r: SpckRecordRow) => [r.studentId, r])
      );
      setRows((prev) =>
        prev.map((row) => {
          // P1-07: Sync draftVersion & _knownVerMap ONLY for rows that succeeded approve (not dirty, not conflicted)
          if (
            !approvedIdSet.has(row.assignedStudentId) ||
            row.isDirty ||
            row.hasVersionConflict
          ) {
            return row;
          }
          const rec = dbByStu.get(row.assignedStudentId);
          if (!rec) return row;
          const nextVer = rec.draftVersion ?? row.draftVersion;
          if (typeof nextVer === "number" && row.assignedStudentId) {
            const rKey = getSpckRowCacheKey(requestClassId, targetSessionNum, row);
            const prevKnown = _knownVerMapApprove.get(rKey) ?? 0;
            if (nextVer >= prevKnown) {
              _knownVerMapApprove.set(rKey, nextVer);
            }
          }
          return {
            ...row,
            projectTitle: rec.projectTitle || row.projectTitle,
            status: rec.status,
            contentHash: rec.contentHash || "",
            verifiedAt: rec.verifiedAt,
            errorMessage: rec.errorMessage,
            draftVersion: nextVer,
            sessionResults:
              parseSessionResultsMap(rec.sessionResultsJson) || row.sessionResults,
            sessionHistory: rec.sessionHistory || row.sessionHistory,
            isDirty: false,
            hasVersionConflict: false,
            conflictServerVersion: null,
            conflictMessage: null,
          };
        })
      );
      if (Array.isArray(approveData.skipped)) {
        for (const sk of approveData.skipped) {
          if (sk?.studentId) {
            approveSkippedMap.set(
              String(sk.studentId),
              String(sk.reason || "Bị bỏ qua ở bước kiểm tra điều kiện trước khi nộp.")
            );
          }
        }
      }
      for (const sid of idsForApprove) {
        if (!approvedIds.includes(sid) && !approveSkippedMap.has(sid)) {
          approveSkippedMap.set(
            sid,
            "Chưa đủ điều kiện duyệt để đưa vào hàng đợi nộp LMS."
          );
        }
      }

      if (approvedIds.length === 0) {
        const draftFailedItems = Array.from(draftSaveFailedMap.entries()).map(
          ([studentId, reason]) => ({
            studentId,
            studentName: resolveStudentLabel(studentId),
            reason,
          })
        );
        const skippedOnly = Array.from(approveSkippedMap.entries()).map(
          ([studentId, reason]) => ({
            studentId,
            studentName: resolveStudentLabel(studentId),
            reason,
          })
        );
        const retryOnly = Array.from(
          new Set([
            ...draftFailedItems.map((f) => f.studentId),
            ...skippedOnly
              .filter((s) => !/vắng\s+mặt.*miễn\s+nộp/i.test(String(s.reason || "")))
              .map((s) => s.studentId),
          ])
        );
        const skippedSummary: SpckBatchSubmissionSummaryUI = {
          sessionNumber: targetSessionNum,
          totalSelected: normalizedTargetIds.length,
          verifiedItems: [],
          failedItems: draftFailedItems,
          skippedItems: skippedOnly,
          retryStudentIds: retryOnly,
          completedAt: new Date().toLocaleTimeString("vi-VN"),
        };
        setLastSubmissionSummary(skippedSummary);
        setBannerMessage({
          type: retryOnly.length === 0 && skippedOnly.length > 0 ? "warning" : "error",
          text: `Đã nộp 0/${normalizedTargetIds.length} bài (Buổi ${targetSessionNum}) — ${skippedOnly.length} bài bị bỏ qua: ${skippedOnly
            .map((s) => `${s.studentName} (${s.reason})`)
            .join("; ")}`,
        });
        return skippedSummary;
      }

      const uploadRes = await fetch("/api/spck/upload-lms", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          classId: requestClassId,
          sessionNumber: targetSessionNum,
          studentIds: approvedIds,
        }),
      });
      const uploadData = await uploadRes.json();
      if (activeUiClassId && activeUiClassId !== requestClassId) {
        return;
      }
      if (!uploadRes.ok || (!uploadData.success && !uploadData.uploadResult)) {
        const uploadErrReason =
          uploadData.error || "Lỗi khi Auto-Upload SPCK lên LMS.";
        const retryableSkippedIds = Array.from(approveSkippedMap.entries())
          .filter(
            ([, reason]) =>
              !/vắng mặt.*miễn nộp/i.test(String(reason || ""))
          )
          .map(([studentId]) => studentId);
        const draftFailedOnUploadErr = Array.from(
          draftSaveFailedMap.entries()
        ).map(([studentId, reason]) => ({
          studentId,
          studentName: resolveStudentLabel(studentId),
          reason,
        }));
        const uploadFailSummary: SpckBatchSubmissionSummaryUI = {
          sessionNumber: targetSessionNum,
          totalSelected: normalizedTargetIds.length,
          verifiedItems: [],
          failedItems: [
            ...draftFailedOnUploadErr,
            ...approvedIds.map((id) => ({
              studentId: id,
              studentName: resolveStudentLabel(id),
              reason: uploadErrReason,
            })),
          ],
          skippedItems: Array.from(approveSkippedMap.entries()).map(
            ([studentId, reason]) => ({
              studentId,
              studentName: resolveStudentLabel(studentId),
              reason,
            })
          ),
          retryStudentIds: Array.from(
            new Set([
              ...draftFailedOnUploadErr.map((f) => f.studentId),
              ...approvedIds,
              ...retryableSkippedIds,
            ])
          ),
          completedAt: new Date().toLocaleTimeString("vi-VN"),
        };
        setLastSubmissionSummary(uploadFailSummary);
        setBannerMessage({
          type: "error",
          text: uploadErrReason,
        });
        return uploadFailSummary;
      }

      const postUploadMap = new Map<string, SpckRecordRow>(
        (uploadData.records || [])
          .filter((r: SpckRecordRow) => !r.classId || r.classId === requestClassId)
          .map((r: SpckRecordRow) => [r.studentId, r])
      );
      const versionAdvancedAfterUploadSet = new Set<string>(
        Array.isArray(uploadData.uploadResult?.results)
          ? uploadData.uploadResult.results
              .filter(
                (it: any) =>
                  (it?.status === "VERIFIED" ||
                    it?.status === "PENDING_VERIFICATION") &&
                  it?.studentId
              )
              .map((it: any) => String(it.studentId))
          : approvedIds.filter((sid) => {
              const st = postUploadMap.get(sid)?.status as string | undefined;
              return st === "VERIFIED" || st === "PENDING_VERIFICATION";
            })
      );
      const _knownVerMapUpload: Map<string, number> =
        typeof latestKnownDraftVersionByRow !== "undefined"
          ? latestKnownDraftVersionByRow
          : ((globalThis as any).__spckLatestKnownDraftVersionByRow ||= new Map());
      setRows((prev) =>
        prev.map((row) => {
          // P1-07: Only update rows that were part of this upload batch and are not dirty / conflicted
          if (
            !approvedIdSet.has(row.assignedStudentId) ||
            row.isDirty ||
            row.hasVersionConflict
          ) {
            return row;
          }
          const rec = postUploadMap.get(row.assignedStudentId);
          if (!rec) return row;
          const didAdvanceVersion = versionAdvancedAfterUploadSet.has(
            row.assignedStudentId
          );
          const nextVer = didAdvanceVersion
            ? rec.draftVersion ?? row.draftVersion
            : row.draftVersion;
          if (didAdvanceVersion && typeof nextVer === "number" && row.assignedStudentId) {
            const rKey = getSpckRowCacheKey(requestClassId, targetSessionNum, row);
            const prevKnown = _knownVerMapUpload.get(rKey) ?? 0;
            if (nextVer >= prevKnown) {
              _knownVerMapUpload.set(rKey, nextVer);
            }
          }
          return {
            ...row,
            status: rec.status,
            contentHash: rec.contentHash || "",
            verifiedAt: rec.verifiedAt,
            errorMessage: rec.errorMessage,
            draftVersion: nextVer,
            hasNewerSharedResources: Boolean(rec.hasNewerSharedResources),
            thumbnailInspection: rec.thumbnailInspection || row.thumbnailInspection,
            sessionResults:
              parseSessionResultsMap(rec.sessionResultsJson) || row.sessionResults,
            sessionHistory: rec.sessionHistory || row.sessionHistory,
            hasPortalBackup: Boolean(rec.hasPortalBackup ?? row.hasPortalBackup),
            ...(didAdvanceVersion
              ? {
                  hasVersionConflict: false,
                  conflictServerVersion: null,
                  conflictMessage: null,
                }
              : {}),
          };
        })
      );

      const uSummary = uploadData.uploadResult;
      const verifiedItems: Array<{ studentId: string; studentName: string }> = [];
      const pendingVerificationItems: Array<{
        studentId: string;
        studentName: string;
        reason: string;
      }> = [];
      const pendingVerificationIdSet = new Set<string>();
      const failedItems: Array<{
        studentId: string;
        studentName: string;
        reason: string;
      }> = Array.from(draftSaveFailedMap.entries()).map(([studentId, reason]) => ({
        studentId,
        studentName: resolveStudentLabel(studentId),
        reason,
      }));
      const skippedItems: Array<{
        studentId: string;
        studentName: string;
        reason: string;
      }> = Array.from(approveSkippedMap.entries()).map(([studentId, reason]) => ({
        studentId,
        studentName: resolveStudentLabel(studentId),
        reason,
      }));

      const pushPendingVerification = (
        sid: string,
        sName: string,
        rawReason?: string | null
      ) => {
        const reason = String(
          rawReason ||
            "Đã gửi lên LMS nhưng danh sách đang ở trần 20 bản ghi — cần kiểm tra thủ công trên LMS trước khi gửi lại."
        );
        pendingVerificationIdSet.add(sid);
        pendingVerificationItems.push({ studentId: sid, studentName: sName, reason });
        skippedItems.push({ studentId: sid, studentName: sName, reason });
      };

      if (Array.isArray(uSummary?.results)) {
        const reportedIds = new Set<string>();
        for (const item of uSummary.results) {
          const sid = String(item?.studentId || "");
          if (!sid) continue;
          reportedIds.add(sid);
          const sName = resolveStudentLabel(sid);
          if (item.status === "VERIFIED") {
            verifiedItems.push({ studentId: sid, studentName: sName });
          } else if (item.status === "PENDING_VERIFICATION") {
            pushPendingVerification(sid, sName, item.errorMessage);
          } else if (item.status === "FAILED") {
            failedItems.push({
              studentId: sid,
              studentName: sName,
              reason: String(item.errorMessage || "Lỗi khi nộp lên LMS."),
            });
          } else if (item.status === "WAITING_APPROVAL") {
            skippedItems.push({
              studentId: sid,
              studentName: sName,
              reason: String(
                item.errorMessage ||
                  "Nội dung SPCK thay đổi trước khi lưu, cần duyệt lại."
              ),
            });
          } else {
            skippedItems.push({
              studentId: sid,
              studentName: sName,
              reason: String(item.errorMessage || "Bị bỏ qua trong quá trình nộp LMS."),
            });
          }
        }
        for (const sid of approvedIds) {
          if (!reportedIds.has(sid)) {
            const rec = postUploadMap.get(sid);
            const recStatus = rec?.status as string | undefined;
            const sName = resolveStudentLabel(sid);
            if (recStatus === "VERIFIED") {
              verifiedItems.push({ studentId: sid, studentName: sName });
            } else if (recStatus === "PENDING_VERIFICATION") {
              pushPendingVerification(sid, sName, rec?.errorMessage);
            } else if (recStatus === "FAILED") {
              failedItems.push({
                studentId: sid,
                studentName: sName,
                reason: String(rec?.errorMessage || "Lỗi khi nộp lên LMS."),
              });
            } else {
              skippedItems.push({
                studentId: sid,
                studentName: sName,
                reason: String(
                  rec?.errorMessage ||
                    "Chưa được xử lý hoàn tất (tác vụ dừng sớm hoặc cần duyệt lại)."
                ),
              });
            }
          }
        }
      } else {
        for (const sid of approvedIds) {
          const rec = postUploadMap.get(sid);
          const recStatus = rec?.status as string | undefined;
          const sName = resolveStudentLabel(sid);
          if (recStatus === "VERIFIED") {
            verifiedItems.push({ studentId: sid, studentName: sName });
          } else if (recStatus === "PENDING_VERIFICATION") {
            pushPendingVerification(sid, sName, rec?.errorMessage);
          } else if (recStatus === "FAILED") {
            failedItems.push({
              studentId: sid,
              studentName: sName,
              reason: String(rec?.errorMessage || "Lỗi khi nộp lên LMS."),
            });
          } else if (rec) {
            skippedItems.push({
              studentId: sid,
              studentName: sName,
              reason: String(
                rec.errorMessage || "Bị bỏ qua do thay đổi dữ liệu trong lúc nộp."
              ),
            });
          }
        }
      }

      const totalSelected = normalizedTargetIds.length;
      const verifiedCount =
        verifiedItems.length > 0 || failedItems.length > 0 || skippedItems.length > 0
          ? verifiedItems.length
          : Number(uSummary?.verifiedCount || 0);
      const failedCount =
        failedItems.length > 0
          ? failedItems.length
          : Number(uSummary?.failedCount || 0);
      const skippedCount = skippedItems.length;
      const pendingVerificationCount = pendingVerificationItems.length;
      const absentExemptSkippedCount = skippedItems.filter((s) =>
        /vắng\s+mặt.*miễn\s+nộp/i.test(String(s.reason || ""))
      ).length;
      const nonExemptSkippedItems = skippedItems.filter(
        (s) =>
          !/vắng\s+mặt.*miễn\s+nộp/i.test(String(s.reason || "")) &&
          !pendingVerificationIdSet.has(s.studentId)
      );
      const unsubmittedCount = Math.max(
        0,
        totalSelected -
          verifiedCount -
          absentExemptSkippedCount -
          pendingVerificationCount
      );
      const retryStudentIds = Array.from(
        new Set([
          ...failedItems.map((f) => f.studentId),
          ...nonExemptSkippedItems.map((s) => s.studentId),
        ])
      );

      const summaryObj: SpckBatchSubmissionSummaryUI = {
        classId: requestClassId,
        sessionNumber: targetSessionNum,
        totalSelected,
        verifiedItems,
        failedItems,
        skippedItems,
        retryStudentIds,
        completedAt: new Date().toLocaleTimeString("vi-VN"),
      };
      setLastSubmissionSummary(summaryObj);

      if (retryStudentIds.length > 0) {
        setSelectedStudentIds(retryStudentIds);
      } else if (absentExemptSkippedCount > 0 || pendingVerificationCount > 0) {
        setSelectedStudentIds([]);
      }

      if (
        unsubmittedCount === 0 &&
        failedCount === 0 &&
        nonExemptSkippedItems.length === 0 &&
        pendingVerificationCount === 0
      ) {
        setBannerMessage({
          type: "success",
          text:
            absentExemptSkippedCount > 0
              ? `Đã nộp ${verifiedCount}/${Math.max(0, totalSelected - absentExemptSkippedCount)} bài học viên có mặt — Buổi ${targetSessionNum} (Đã miễn nộp ${absentExemptSkippedCount} học viên vắng mặt).`
              : `Đã nộp ${verifiedCount}/${totalSelected} bài — Buổi ${targetSessionNum} (Đã đối chiếu VERIFIED đầy đủ trên LMS, lỗi 0, bỏ qua 0).`,
        });
      } else if (
        pendingVerificationCount > 0 &&
        failedCount === 0 &&
        nonExemptSkippedItems.length === 0
      ) {
        setBannerMessage({
          type: "warning",
          text: `Đã gửi bài lên LMS (Buổi ${targetSessionNum}): ${verifiedCount} đã đối chiếu VERIFIED, ${pendingVerificationCount} chờ đối chiếu thủ công do trần 20 bản ghi LMS (${pendingVerificationItems
            .map((p) => `${p.studentName}: ${p.reason}`)
            .join("; ")}). Vui lòng kiểm tra trực tiếp trên LMS trước khi gửi lại.`,
        });
      } else {
        const detailParts: string[] = [];
        if (pendingVerificationCount > 0) {
          detailParts.push(
            `Chờ đối chiếu thủ công (trần 20 LMS) ${pendingVerificationCount}: ${pendingVerificationItems
              .map((p) => `${p.studentName} (${p.reason})`)
              .join("; ")}`
          );
        }
        const otherSkippedItems = skippedItems.filter(
          (s) => !pendingVerificationIdSet.has(s.studentId)
        );
        if (otherSkippedItems.length > 0) {
          detailParts.push(
            `Bị bỏ qua ${otherSkippedItems.length}: ${otherSkippedItems
              .map((s) => `${s.studentName} (${s.reason})`)
              .join("; ")}`
          );
        }
        if (failedCount > 0) {
          detailParts.push(
            `Lỗi ${failedCount}: ${failedItems
              .map((f) => `${f.studentName} (${f.reason})`)
              .join("; ")}`
          );
        }
        setBannerMessage({
          type:
            verifiedCount > 0 || pendingVerificationCount > 0
              ? "warning"
              : "error",
          text: `Đã nộp ${verifiedCount}/${totalSelected} bài (Buổi ${targetSessionNum}) — ${unsubmittedCount} bài chưa nộp${
            detailParts.length > 0 ? ` • ${detailParts.join(" | ")}` : ""
          }.`,
        });
      }
      return summaryObj;
    } catch (err) {
      const errReason = err instanceof Error ? err.message : String(err);
      if (targetSessionNum === 12 || targetSessionNum === 13) {
        const targetSessKey = targetSessionNum === 12 ? "12" : "13";
        for (const sid of normalizedTargetIds) {
          if (approveSkippedMap.has(sid) || approvedIds.includes(sid)) continue;
          const r = rows.find((row) => row.assignedStudentId === sid);
          const slotMeta = r?.sessionHistory?.sessions?.[targetSessKey];
          if (
            slotMeta?.attendanceStatus === "ABSENT" ||
            slotMeta?.displayState === "ABSENT_EXEMPT"
          ) {
            approveSkippedMap.set(
              sid,
              `Học viên vắng mặt tại Buổi ${targetSessionNum} trên LMS — đã tự động bỏ qua và miễn nộp buổi này.`
            );
          }
        }
      }
      const catchFailedIds =
        approvedIds.length > 0
          ? approvedIds
          : normalizedTargetIds.filter((sid) => !approveSkippedMap.has(sid));
      const catchSkippedItems = Array.from(approveSkippedMap.entries()).map(
        ([studentId, reason]) => ({
          studentId,
          studentName: resolveStudentLabel(studentId),
          reason,
        })
      );
      const catchRetryableSkippedIds = catchSkippedItems
        .filter(
          (s) => !/vắng\s+mặt.*miễn\s+nộp/i.test(String(s.reason || ""))
        )
        .map((s) => s.studentId);
      const catchSummary: SpckBatchSubmissionSummaryUI = {
        sessionNumber: targetSessionNum,
        totalSelected: normalizedTargetIds.length,
        verifiedItems: [],
        failedItems: catchFailedIds.map((id) => ({
          studentId: id,
          studentName: resolveStudentLabel(id),
          reason: errReason,
        })),
        skippedItems: catchSkippedItems,
        retryStudentIds: Array.from(
          new Set([...catchFailedIds, ...catchRetryableSkippedIds])
        ),
        completedAt: new Date().toLocaleTimeString("vi-VN"),
      };
      if (!activeUiClassId || activeUiClassId === requestClassId) {
        setLastSubmissionSummary(catchSummary);
        setBannerMessage({
          type: "error",
          text: errReason,
        });
      }
      return catchSummary;
    } finally {
      setUploading(false);
      setActiveActionLabel(null);
    }
  };

  // 7. Upload student local folders (delegated to useSpckWorkflow)

  // 10b. Robotics: import class YouTube playlist / video links → match students → 2 presentation frames
  const handleImportYoutubeProducts = async (
    sourceRows?: ScannedFolderUIItem[]
  ): Promise<{ success: boolean; updatedRows?: ScannedFolderUIItem[] } | void> => {
    const baseRows = sourceRows || rows;
    if (!selectedClassId) {
      setBannerMessage({
        type: "warning",
        text: "Vui lòng chọn Lớp học trước khi nhập link YouTube.",
      });
      return { success: false, updatedRows: baseRows };
    }
    if (!youtubeImportInput.trim()) {
      setBannerMessage({
        type: "warning",
        text: "Vui lòng dán link Playlist YouTube của lớp (hoặc danh sách 'Tên học viên - link video').",
      });
      return { success: false, updatedRows: baseRows };
    }

    const requestClassId = selectedClassId;
    const requestSessionNum = selectedSessionNumber;
    const normReqClassIdYt = String(requestClassId || "").trim().toUpperCase();
    const activeLoadErrorYt =
      typeof classLoadError !== "undefined" ? classLoadError : null;
    const activeLoadedClassIdYt =
      typeof loadedClassId !== "undefined"
        ? String(loadedClassId || "").trim().toUpperCase()
        : "";
    const activeLoadedSessionNumYt =
      typeof loadedSessionNumber !== "undefined" ? loadedSessionNumber : null;
    if (
      activeLoadErrorYt ||
      (activeLoadedClassIdYt && activeLoadedClassIdYt !== normReqClassIdYt) ||
      (activeLoadedSessionNumYt !== null &&
        activeLoadedSessionNumYt !== requestSessionNum)
    ) {
      setBannerMessage({
        type: "error",
        text:
          activeLoadErrorYt ||
          `Dữ liệu hiển thị chưa khớp với Lớp ${requestClassId} — Buổi ${requestSessionNum}. Đã khóa thao tác nhập YouTube — vui lòng tải lại đúng buổi học.`,
      });
      return { success: false, updatedRows: baseRows };
    }
    setImportingYoutube(true);
    setYoutubeImportReport(null);
    setBannerMessage(null);
    try {
      const res = await fetch("/api/spck/import-youtube", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          classId: requestClassId,
          sessionNumber: requestSessionNum,
          input: youtubeImportInput,
        }),
      });
      const data = await res.json();
      if (activeUiClassId && activeUiClassId !== requestClassId) {
        return { success: false, updatedRows: baseRows };
      }
      if (data.importResult) {
        setYoutubeImportReport(data.importResult);
      }
      if (!data.success) {
        setBannerMessage({
          type: "error",
          text: data.error || "Không thể nhập link YouTube cho lớp này.",
        });
        return { success: false, updatedRows: baseRows };
      }

      // V272-F03: merge server results into the LATEST row state (functional update), so anything the
      // teacher typed while the import was running is kept. Only resource fields come from the server.
      const records: SpckRecordRow[] = (data.records || []).filter(
        (r: SpckRecordRow) => !r.classId || r.classId === requestClassId
      );
      const studentById = new Map(students.map((s) => [s.studentId, s]));
      const appliedIds = new Set<string>(
        (data.importResult?.results || [])
          .filter((r: any) => r.applied)
          .map((r: any) => String(r.studentId))
      );
      for (const rec of records) {
        const recSeq = typeof (rec as any).draftSeq === "number" ? (rec as any).draftSeq : 0;
        if (recSeq > clientDraftSequence) clientDraftSequence = recSeq;
      }
      const mergeYoutubeRecordsIntoRows = (prev: ScannedFolderUIItem[]): ScannedFolderUIItem[] => {
        const prevByStudent = new Map(
          prev.filter((r) => r.assignedStudentId).map((r) => [r.assignedStudentId, r])
        );
        const recordIds = new Set(records.map((r) => r.studentId));
        const merged: ScannedFolderUIItem[] = records.map((rec) => {
          const fresh = buildRowFromDbRecord(rec, studentById.get(rec.studentId), requestSessionNum);
          const current = prevByStudent.get(rec.studentId);
          if (!current) return fresh;
          if (!appliedIds.has(rec.studentId)) return current;
          // V272-R2-01 + G4: never apply an out-of-order import response whose draftVersion is older
          // AND never advance draftVersion on a dirty/conflicted row (preserve teacher's unsaved edits & flag conflict)
          const currentVersion = typeof current.draftVersion === "number" ? current.draftVersion : 0;
          const freshVersion = typeof fresh.draftVersion === "number" ? fresh.draftVersion : 0;
          if (currentVersion > 0 && freshVersion < currentVersion) {
            const resourcesDiffer =
              current.thumbnailPath !== fresh.thumbnailPath ||
              current.youtubeUrlsText !== fresh.youtubeUrlsText ||
              JSON.stringify(current.screenshots) !== JSON.stringify(fresh.screenshots);
            const serverUnconfirmedYt =
              rec.isConfirmedByTeacher !== undefined && Number(rec.isConfirmedByTeacher) === 0;
            return {
              ...current,
              folderPath: current.folderPath || fresh.folderPath,
              isConfirmedByTeacher: serverUnconfirmedYt
                ? false
                : current.isConfirmedByTeacher || fresh.isConfirmedByTeacher,
              requiresManualConfirmation: serverUnconfirmedYt
                ? true
                : !(current.isConfirmedByTeacher || fresh.isConfirmedByTeacher),
              status: serverUnconfirmedYt ? "WAITING_APPROVAL" : current.status,
              contentHash: serverUnconfirmedYt ? "" : current.contentHash,
              draftVersion: currentVersion,
              hasNewerSharedResources: Boolean(current.hasNewerSharedResources || resourcesDiffer),
            };
          }
          return mergeSpckServerRecordSafely(current, rec, {
            mode: "tool",
            sameVersionResourceScope: "youtubeMedia",
          });
        });
        // Keep rows that are not part of the class records (e.g. unassigned scanned folders)
        const untouched = prev.filter(
          (r) => !r.assignedStudentId || !recordIds.has(r.assignedStudentId)
        );
        return [...merged, ...untouched];
      };
      const updatedRows = mergeYoutubeRecordsIntoRows(baseRows);
      setRows((prev) => mergeYoutubeRecordsIntoRows(prev));

      const ir = data.importResult;
      const resultsList: any[] = ir?.results || [];
      const notApplied = resultsList.filter((r) => !r.applied);
      const appliedList = resultsList.filter((r) => r.applied);
      const fullOk = appliedList.filter(
        (r) => (r.frames || []).length >= 2 && r.syncedToSession !== false
      );
      const missingFrames = appliedList.filter((r) => (r.frames || []).length < 2);
      const notSynced = appliedList.filter((r) => r.syncedToSession === false);
      const withoutVideo = ir?.studentsWithoutVideo || [];
      // V272-F08: honest summary — count real frames and real session sync
      const parts = [
        `Đã gắn link YouTube + đủ 2 ảnh thuyết trình cho ${fullOk.length}/${ir?.totalVideos || 0} video (Buổi ${requestSessionNum}).`,
      ];
      if (missingFrames.length > 0) {
        parts.push(
          `${missingFrames.length} bạn thiếu ảnh thuyết trình: ${missingFrames
            .map((r) => `${r.fullName} (${(r.frames || []).length}/2 ảnh)`)
            .join(", ")}.`
        );
      }
      if (notSynced.length > 0) {
        parts.push(
          `${notSynced.length} bạn đã duyệt/nộp Buổi ${requestSessionNum} nên chỉ lưu vào kho chung: ${notSynced
            .map((r) => r.fullName)
            .join(", ")}.`
        );
      }
      if (notApplied.length > 0) {
        parts.push(`${notApplied.length} video chưa gắn được — xem bảng chi tiết bên dưới.`);
      }
      if (withoutVideo.length > 0) {
        parts.push(
          `${withoutVideo.length} học viên chưa có video: ${withoutVideo
            .map((s: any) => s.fullName)
            .join(", ")}.`
        );
      }
      const allGood =
        notApplied.length === 0 &&
        withoutVideo.length === 0 &&
        missingFrames.length === 0 &&
        notSynced.length === 0;
      setBannerMessage({
        type: allGood ? "success" : fullOk.length > 0 || appliedList.length > 0 ? "warning" : "error",
        text: parts.join(" "),
      });
      return { success: true, updatedRows };
    } catch (err) {
      if (!activeUiClassId || activeUiClassId === requestClassId) {
        setBannerMessage({
          type: "error",
          text: err instanceof Error ? err.message : String(err),
        });
      }
      return { success: false, updatedRows: baseRows };
    } finally {
      setImportingYoutube(false);
    }
  };

  const inactiveStudentIdSetForSelection = new Set(
    (students || [])
      .filter(
        (s) =>
          s &&
          s.isActive !== undefined &&
          s.isActive !== null &&
          Number(s.isActive) === 0 &&
          Boolean(s.studentId)
      )
      .map((s) => s.studentId)
  );

  const confirmedReadyStudentIds = useMemo(
    () =>
      rows
        .filter(
          (r) =>
            r.assignedStudentId &&
            !inactiveStudentIdSetForSelection.has(r.assignedStudentId) &&
            getRowReadinessSummary(
              r,
              duplicateStudentIds,
              selectedClassId,
              duplicateFolderPaths
            ).ready
        )
        .map((r) => r.assignedStudentId),
    [rows, students, duplicateStudentIds, duplicateFolderPaths, selectedClassId]
  );

  const assignableStudentIds = useMemo(
    () =>
      Array.from(
        new Set(
          rows
            .map((r) => r.assignedStudentId)
            .filter(
              (id) => Boolean(id) && !inactiveStudentIdSetForSelection.has(id)
            )
        )
      ),
    [rows, students]
  );

  const unsubmittedForActiveSessionStudentIds = useMemo(
    () =>
      rows
        .filter((r) => {
          if (
            !r.assignedStudentId ||
            inactiveStudentIdSetForSelection.has(r.assignedStudentId)
          ) {
            return false;
          }
          if (selectedSessionNumber === 12 || selectedSessionNumber === 13) {
            const activeSessKey = selectedSessionNumber === 12 ? "12" : "13";
            if (
              r.sessionHistory?.sessions?.[activeSessKey]?.attendanceStatus ===
              "ABSENT"
            ) {
              return false;
            }
          }
          const slot = getSessionSlotDisplay(r, selectedSessionNumber);
          return (
            slot.state !== "ABSENT_EXEMPT" && !slot.label.startsWith("Đã nộp ✓")
          );
        })
        .map((r) => r.assignedStudentId),
    [rows, students, selectedSessionNumber]
  );

  const effectiveSelectedStudentIds = useMemo(() => {
    const validSet = new Set(assignableStudentIds);
    if (selectedStudentIds.includes("__AUTO_SELECT__")) {
      if (selectedSessionNumber === 13) {
        return unsubmittedForActiveSessionStudentIds;
      }
      const absentInActiveSet = new Set(
        selectedSessionNumber === 14
          ? []
          : rows
              .filter(
                (r) =>
                  r.assignedStudentId &&
                  !inactiveStudentIdSetForSelection.has(r.assignedStudentId) &&
                  (r.sessionHistory?.sessions?.[
                    selectedSessionNumber === 12 ? "12" : "13"
                  ]?.attendanceStatus === "ABSENT" ||
                    getSessionSlotDisplay(r, selectedSessionNumber).state ===
                      "ABSENT_EXEMPT")
              )
              .map((r) => r.assignedStudentId)
      );
      const presentReadyIds = confirmedReadyStudentIds.filter(
        (id) => !absentInActiveSet.has(id)
      );
      const presentAssignableIds = assignableStudentIds.filter(
        (id) => !absentInActiveSet.has(id)
      );
      return presentReadyIds.length > 0 ? presentReadyIds : presentAssignableIds;
    }
    return selectedStudentIds.filter((id) => validSet.has(id));
  }, [
    selectedStudentIds,
    assignableStudentIds,
    confirmedReadyStudentIds,
    selectedSessionNumber,
    unsubmittedForActiveSessionStudentIds,
    rows,
    students,
  ]);

  const isAnyOperationBusy =
    loadingInit ||
    scanningTeacherClasses ||
    scanning ||
    browsingFolder ||
    generatingAi ||
    uploading ||
    uploadingDrive ||
    deployingWeb ||
    deployingGxGames ||
    creatingDemoSheet ||
    capturingScreenshots ||
    importingYoutube ||
    importingDemoScores ||
    generatingS14EvalAi ||
    uploadingS14EvalLms ||
    autoSyncingSubstitute ||
    togglingSubstituteMode;

  const selectedClassOption = classes.find((c) => c.classId === selectedClassId);
  const isSelectedClassSubstitute = Boolean(
    selectedClassMetaApi?.isSubstitute ?? selectedClassOption?.isSubstitute
  );
  const isSelectedClassTransferredOut = Boolean(
    selectedClassMetaApi?.isTransferredOut ??
      selectedClassOption?.isTransferredOut
  );
  const isSelectedClassLmsOnly =
    isSelectedClassSubstitute || isSelectedClassTransferredOut;
  const selectedSubstituteMainTeacher =
    selectedClassMetaApi?.substituteMainTeacher ||
    selectedClassOption?.substituteMainTeacher ||
    "";

  const handleToggleSubstituteMode = useCallback(
    async (nextIsSubstitute: boolean) => {
      const code = String(selectedClassId || "").trim().toUpperCase();
      if (!code || togglingSubstituteMode) return;
      const normLoadedClassSub = String(loadedClassId || "").trim().toUpperCase();
      const hasRowScopeMismatchSub = rows.some((r) => {
        const rClass = String(r.sourceClassId || "").trim().toUpperCase();
        const rSess =
          typeof r.sourceSessionNumber === "number" ? r.sourceSessionNumber : null;
        return (
          Boolean(rClass && rClass !== code) ||
          (rSess !== null && rSess !== selectedSessionNumber)
        );
      });
      if (
        classLoadError ||
        (normLoadedClassSub && normLoadedClassSub !== code) ||
        (loadedSessionNumber !== null &&
          loadedSessionNumber !== undefined &&
          loadedSessionNumber !== selectedSessionNumber) ||
        hasRowScopeMismatchSub
      ) {
        setBannerMessage({
          type: "error",
          text:
            classLoadError ||
            `Dữ liệu trên màn hình chưa khớp với Lớp ${code} — Buổi ${selectedSessionNumber} (hoặc vừa tải lỗi). Đã khóa thay đổi chế độ Dạy thay — vui lòng tải lại đúng buổi học.`,
        });
        return;
      }
      setTogglingSubstituteMode(true);
      try {
        const res = await fetch("/api/classes/substitute", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "set_substitute",
            classCode: code,
            isSubstitute: nextIsSubstitute,
            ...(nextIsSubstitute
              ? { substituteSessions: [selectedSessionNumber] }
              : {}),
          }),
        });
        const json = await res.json().catch(() => null);
        if (!res.ok || !json?.success) {
          setBannerMessage({
            type: "error",
            text:
              json?.error ||
              "Không thể cập nhật chế độ Dạy thay cho lớp này.",
          });
          return;
        }
        const entry = json.entry;
        const resolvedFlag = Boolean(entry?.isSubstitute ?? nextIsSubstitute);
        const resolvedTransferredOut = Boolean(entry?.isTransferredOut);
        const resolvedMainTeacher =
          entry?.mainTeacherName ?? selectedSubstituteMainTeacher ?? "";
        const resolvedSessions = Array.isArray(entry?.substituteSessions)
          ? entry.substituteSessions
          : [];
        setSelectedClassMetaApi((prev) => ({
          ...(prev || {}),
          isSubstitute: resolvedFlag,
          isTransferredOut: resolvedTransferredOut,
          substituteMainTeacher: resolvedMainTeacher,
          substituteSessions: resolvedSessions,
        }));
        setClasses((prev) =>
          prev.map((c) =>
            c.classId === code
              ? {
                  ...c,
                  isSubstitute: resolvedFlag,
                  isTransferredOut: resolvedTransferredOut,
                  substituteMainTeacher: resolvedMainTeacher,
                  substituteSessions: resolvedSessions,
                }
              : c
          )
        );
        setBannerMessage({
          type: "success",
          text: resolvedFlag
            ? `Đã bật chế độ 🔁 Dạy thay cho lớp ${code} (Bước 3 sẽ chỉ đẩy lên MindX LMS, bỏ qua Teaching).`
            : `Đã tắt chế độ Dạy thay cho lớp ${code} (khôi phục luồng LMS + Teaching đầy đủ).`,
        });
      } catch (err) {
        setBannerMessage({
          type: "error",
          text:
            err instanceof Error
              ? err.message
              : "Lỗi kết nối khi cập nhật chế độ Dạy thay.",
        });
      } finally {
        setTogglingSubstituteMode(false);
      }
    },
    [
      selectedClassId,
      selectedSessionNumber,
      selectedSubstituteMainTeacher,
      togglingSubstituteMode,
      classLoadError,
      loadedClassId,
      loadedSessionNumber,
      rows,
    ]
  );

  const workflow =
    typeof useSpckWorkflow === "function"
      ? useSpckWorkflow({
          classes,
          selectedClassId,
          students,
          folderPathInput,
          setFolderPathInput,
          rows,
          setRows,
          loadingInit,
          browsingFolder,
          setBrowsingFolder,
          folderModalOpen,
          setFolderModalOpen,
          browseCurrentPath,
          setBrowseCurrentPath,
          browseParentPath,
          setBrowseParentPath,
          browseDrives,
          setBrowseDrives,
          browseQuickLinks,
          setBrowseQuickLinks,
          browseDirectories,
          setBrowseDirectories,
          browseFilter,
          setBrowseFilter,
          scanning,
          generatingAi,
          uploading,
          bannerMessage,
          setBannerMessage,
          scanningTeacherClasses,
          driveFolderUrl,
          setDriveFolderUrl,
          uploadingDrive,
          setUploadingDrive,
          webRepoUrl,
          setWebRepoUrl,
          deployingWeb,
          setDeployingWeb,
          deployingGxGames,
          setDeployingGxGames,
          gxGamesStatus,
          setGxGamesStatus,
          loadingGxGamesStatus,
          setLoadingGxGamesStatus,
          gxGamesLoginUrl,
          setGxGamesLoginUrl,
          templateSheetUrl,
          setTemplateSheetUrl,
          demoDateInput,
          setDemoDateInput,
          demoSheetTitle,
          setDemoSheetTitle,
          generatedDemoSheetUrl,
          setGeneratedDemoSheetUrl,
          creatingDemoSheet,
          setCreatingDemoSheet,
          capturingScreenshots,
          setCapturingScreenshots,
          showYoutubeImport,
          setShowYoutubeImport,
          youtubeImportInput,
          setYoutubeImportInput,
          importingYoutube,
          youtubeImportReport,
          studentPortalRunning,
          setStudentPortalRunning,
          studentPortalShareUrl,
          setStudentPortalShareUrl,
          studentPortalLanUrl,
          setStudentPortalLanUrl,
          studentPortalLocalUrl,
          setStudentPortalLocalUrl,
          studentPortalPublicUrl,
          setStudentPortalPublicUrl,
          studentPortalTunnelStatus,
          setStudentPortalTunnelStatus,
          studentPortalTunnelProvider,
          setStudentPortalTunnelProvider,
          studentPortalAutoDrive,
          setStudentPortalAutoDrive,
          studentPortalAutoWeb,
          setStudentPortalAutoWeb,
          studentPortalSubmissions,
          setStudentPortalSubmissions,
          togglingStudentPortal,
          setTogglingStudentPortal,
          showPortalQr,
          setShowPortalQr,
          selectedSessionNumber,
          selectedStudentIds,
          setSelectedStudentIds,
          expandedRowKeys,
          setExpandedRowKeys,
          showOptionalTools,
          setShowOptionalTools,
          showDemoPrepPanel,
          setShowDemoPrepPanel,
          lastSubmissionSummary,
          setLastSubmissionSummary,
          activeActionLabel,
          snapshotModalData,
          setSnapshotModalData,
          session14Evals,
          setSession14Evals,
          demoScoreSourceInput,
          setDemoScoreSourceInput,
          importingDemoScores,
          setImportingDemoScores,
          generatingS14EvalAi,
          setGeneratingS14EvalAi,
          uploadingS14EvalLms,
          setUploadingS14EvalLms,
          expandedS14EvalIds,
          setExpandedS14EvalIds,
          session14TagLabels,
          duplicateStudentIds,
          duplicateFolderPaths,
          confirmedReadyStudentIds,
          assignableStudentIds,
          effectiveSelectedStudentIds,
          unsubmittedForActiveSessionStudentIds,
          isAnyOperationBusy,
          hydrateRowsFromDb,
          loadClassData,
          handleClassChange,
          handleScanTeacherClasses,
          handleScanFolder,
          persistRowDraft,
          handleReloadConflictRow,
          handleSessionChange,
          handleGenerateAiComments,
          handleApproveAndUpload,
          handleImportYoutubeProducts,
          getActiveUiClassId: getActiveUiClassIdStable,
          bumpRowDraftSeq: bumpRowDraftSeqStable,
          setRowKeepLinksOnFolderChange: setRowKeepLinksOnFolderChangeStable,
          isSelectedClassSubstitute: isSelectedClassLmsOnly,
          selectedSubstituteMainTeacher,
          autoSyncingSubstitute,
          togglingSubstituteMode,
          handleToggleSubstituteMode,
          loadedClassId,
          loadedSessionNumber,
          classLoadError,
        })
      : (null as any);

  return (
    <div className="space-y-6">
      {/* Active Processing Lock Banner */}
      {isAnyOperationBusy && workflow.activeBusyDescription && (
        <div className="neo-details-bar p-3 rounded-xl text-xs flex items-center gap-2.5 font-bold">
          <Loader2 className="w-4 h-4 animate-spin text-amber-600 dark:text-amber-400 shrink-0" />
          <span>{workflow.activeBusyDescription}</span>
        </div>
      )}

      {/* <Step1Header /> renders <ClassPicker scope="spck" autoRestore={false} /> */}
      <Step1Header workflow={workflow} />

      {/* Status Alert Banner */}
      {bannerMessage && (
        <div
          className={`p-4 rounded-xl border text-sm flex items-center justify-between ${
            bannerMessage.type === "info"
              ? "bg-sky-50 border-2 border-[#0f172a] text-sky-950 shadow-[2px_2px_0_#0f172a] dark:bg-sky-950/80 dark:border-sky-500 dark:text-sky-100 dark:shadow-[2px_2px_0_#020617] font-bold"
              : bannerMessage.type === "success"
              ? "bg-emerald-950/50 border-emerald-800 text-emerald-200"
              : bannerMessage.type === "warning"
              ? "bg-amber-950/50 border-amber-800 text-amber-200"
              : "bg-rose-950/50 border-rose-800 text-rose-200"
          }`}
        >
          <span>{bannerMessage.text}</span>
          <button
            type="button"
            onClick={() => setBannerMessage(null)}
            className="text-xs underline ml-4 shrink-0"
          >
            Đóng
          </button>
        </div>
      )}

      {/* BƯỚC 2: Chuẩn bị, xem lại bài & Công cụ tùy chọn thu gọn */}
      <div className="spck-clean-card p-4 rounded-2xl space-y-3.5">
        <ToolsDrawer workflow={workflow} />
        <StudentTable
          workflow={workflow}
          isSessionLoadLocked={workflow.isSessionLoadLocked}
        />
      </div>

      <SubmitBar
        workflow={workflow}
        isSelectedClassSubstitute={isSelectedClassLmsOnly}
      />
      <FolderBrowserModal workflow={workflow} />
      <SnapshotModal workflow={workflow} />
    </div>
  );
}

