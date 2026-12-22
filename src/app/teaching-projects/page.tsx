"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Calendar,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  ClipboardList,
  ExternalLink,
  Loader2,
  RefreshCw,
  Rocket,
  Sparkles,
  Users,
} from "lucide-react";
import { ClassPicker } from "@/components/class-picker";
import { mapSessionToTeachingProgressMilestone } from "@/lib/teaching/session-progress-mapper";

interface RunningClassOption {
  classCode: string;
  courseName?: string;
  status?: string;
  startDate?: string;
  endDate?: string;
  currentSessionNumber?: number;
  isSubstitute?: boolean;
  isTransferredOut?: boolean;
  teacherRole?: string;
}

interface TeachingStudentItem {
  id: number;
  studentName: string;
  classCode: string;
  status?: string;
}

interface TeachingProjectTaskItem {
  slotIndex: number;
  taskId?: number | null;
  taskName: string;
  description: string;
  weightPercent: number;
  deadline: string;
  assignedStudentIds: number[];
}

interface TeachingFinalProjectRecordUI {
  classId: string;
  teachingProjectId: number | null;
  projectName: string;
  startDate: string;
  endDate: string;
  description: string;
  tasksJson: string;
  studentsJson: string;
  progressJson: string;
  draftVersion: number;
  status: "DRAFT" | "WAITING_APPROVAL" | "APPROVED" | "SAVING" | "VERIFIED" | "FAILED";
  contentHash: string;
  verifiedAt: string | null;
  verifiedSnapshotJson: string | null;
  errorMessage: string | null;
  updatedAt: string;
}

function computeCountdownBadge(endDate: string): {
  label: string;
  tone: "emerald" | "amber" | "slate";
} {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(endDate || "").trim())) {
    return { label: "Chưa có ngày kết thúc", tone: "slate" };
  }
  const [y, m, d] = endDate.split("-").map(Number);
  const targetUtc = Date.UTC(y, m - 1, d);
  const now = new Date();
  const todayUtc = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
  const diffDays = Math.round((targetUtc - todayUtc) / (1000 * 60 * 60 * 24));
  if (diffDays > 7) {
    return { label: `⏳ Còn ${diffDays} ngày đến hạn kết khóa`, tone: "emerald" };
  }
  if (diffDays >= 0) {
    return {
      label: diffDays === 0 ? "⏰ Hôm nay là hạn kết khóa" : `⏰ Còn ${diffDays} ngày đến hạn`,
      tone: "amber",
    };
  }
  return { label: `✅ Đã qua ngày kết khóa (${Math.abs(diffDays)} ngày)`, tone: "slate" };
}

function getShortProjectName(classCode: string): string {
  const clean = String(classCode || "").trim().toUpperCase();
  if (!clean) return "SPCK -";
  const parts = clean.split("-").filter(Boolean);
  const shortPart = parts.length >= 2 ? parts[parts.length - 1] : clean;
  return `SPCK - ${shortPart}`;
}

function getFullProjectName(classCode: string): string {
  const clean = String(classCode || "").trim().toUpperCase();
  return clean ? `SPCK - ${clean}` : "SPCK -";
}

export default function TeachingProjectsPage() {
  const [classes, setClasses] = useState<RunningClassOption[]>([]);
  const [selectedClassCode, setSelectedClassCode] = useState<string>("");
  const [customClassInput, setCustomClassInput] = useState<string>("");
  const [loadedClassCode, setLoadedClassCode] = useState<string>("");

  const [projectName, setProjectName] = useState<string>("");
  const [startDate, setStartDate] = useState<string>("");
  const [endDate, setEndDate] = useState<string>("");
  const [description, setDescription] = useState<string>("");
  const [remoteProjectId, setRemoteProjectId] = useState<number | null>(null);
  const [students, setStudents] = useState<TeachingStudentItem[]>([]);
  const [assignedStudentIds, setAssignedStudentIds] = useState<number[]>([]);
  const [tasks, setTasks] = useState<TeachingProjectTaskItem[]>([]);
  const [progressMap, setProgressMap] = useState<Record<string, number>>({});

  const [status, setStatus] = useState<TeachingFinalProjectRecordUI["status"]>("DRAFT");
  const [draftVersion, setDraftVersion] = useState<number>(1);
  const [verifiedAt, setVerifiedAt] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [hasUnsavedLocalEdits, setHasUnsavedLocalEdits] = useState<boolean>(false);
  const [draftSaveError, setDraftSaveError] = useState<string | null>(null);

  const [courseName, setCourseName] = useState<string>("");
  const [dateSourceLabel, setDateSourceLabel] = useState<string>("");
  const [teacherHint] = useState<string>("");
  const [isTasksDetailOpen, setIsTasksDetailOpen] = useState<boolean>(false);
  const [currentSessionNumber, setCurrentSessionNumber] = useState<number>(0);
  const [isSubstituteClass, setIsSubstituteClass] = useState<boolean>(false);
  const [isTransferredOutClass, setIsTransferredOutClass] = useState<boolean>(false);
  const [autoSyncSessionProgress, setAutoSyncSessionProgress] = useState<boolean>(false);
  const [hasEditedProjectSinceSync, setHasEditedProjectSinceSync] = useState<boolean>(false);
  const [pendingProgressRetry, setPendingProgressRetry] = useState<{
    classCode: string;
    milestoneTaskCount: number;
    targetPercent: number;
    error: string;
  } | null>(null);
  const [isAdvancedOpen, setIsAdvancedOpen] = useState<boolean>(false);

  const [isLoadingClass, setIsLoadingClass] = useState<boolean>(false);
  const [isFetchingLmsDates, setIsFetchingLmsDates] = useState<boolean>(false);
  const [isGeneratingAi, setIsGeneratingAi] = useState<boolean>(false);
  const [isSavingDraft, setIsSavingDraft] = useState<boolean>(false);
  const [isSyncingTeaching, setIsSyncingTeaching] = useState<boolean>(false);
  const [isUpdatingProgress, setIsUpdatingProgress] = useState<boolean>(false);

  const [banner, setBanner] = useState<{
    type: "success" | "warning" | "error" | "info";
    text: string;
  } | null>(null);

  const activeLoadSeqRef = useRef<number>(0);
  const loadedClassCodeRef = useRef<string>("");
  const localEditSeqRef = useRef<number>(0);
  const inFlightComboSyncRef = useRef<boolean>(false);
  const comboSyncSeqRef = useRef<number>(0);
  const lastAutoSaveErrorRef = useRef<string | null>(null);
  const latestDraftFormRef = useRef({
    projectName,
    startDate,
    endDate,
    description,
    tasks,
    assignedStudentIds,
    draftVersion,
  });
  latestDraftFormRef.current = {
    projectName,
    startDate,
    endDate,
    description,
    tasks,
    assignedStudentIds,
    draftVersion,
  };

  const applyRecordAndTasksState = useCallback(
    (
      rec: TeachingFinalProjectRecordUI,
      explicitTasks?: TeachingProjectTaskItem[],
      explicitStudents?: TeachingStudentItem[],
      explicitProgress?: Record<string, number>
    ) => {
      const recClass = String(rec.classId || "").trim().toUpperCase();
      if (recClass) {
        loadedClassCodeRef.current = recClass;
        setLoadedClassCode(recClass);
      }
      setProjectName(rec.projectName || getShortProjectName(rec.classId));
      setStartDate(rec.startDate || "");
      setEndDate(rec.endDate || "");
      setDescription(rec.description || "");
      setRemoteProjectId(rec.teachingProjectId ?? null);

      let parsedStudents: TeachingStudentItem[] = [];
      if (Array.isArray(explicitStudents)) {
        parsedStudents = explicitStudents;
      } else {
        try {
          parsedStudents = JSON.parse(rec.studentsJson || "[]");
        } catch {
          parsedStudents = [];
        }
      }
      setStudents(parsedStudents);

      let parsedTasks: TeachingProjectTaskItem[] = [];
      if (Array.isArray(explicitTasks)) {
        parsedTasks = explicitTasks;
      } else {
        try {
          parsedTasks = JSON.parse(rec.tasksJson || "[]");
        } catch {
          parsedTasks = [];
        }
      }
      setTasks(parsedTasks);

      // Preserve explicit empty assignedStudentIds if user deselected all students
      const hasExplicitTaskAssignees =
        parsedTasks.length > 0 && Array.isArray(parsedTasks[0]?.assignedStudentIds);
      const firstTaskAssigned = hasExplicitTaskAssignees
        ? parsedTasks[0].assignedStudentIds
        : parsedStudents.map((s) => s.id);
      setAssignedStudentIds(firstTaskAssigned);

      let parsedProgress: Record<string, number> = {};
      if (explicitProgress && typeof explicitProgress === "object") {
        parsedProgress = explicitProgress;
      } else {
        try {
          parsedProgress = JSON.parse(rec.progressJson || "{}");
        } catch {
          parsedProgress = {};
        }
      }
      setProgressMap(parsedProgress);

      setStatus(rec.status || "DRAFT");
      const nextDraftVer = rec.draftVersion || 1;
      latestDraftFormRef.current.draftVersion = nextDraftVer;
      setDraftVersion(nextDraftVer);
      setVerifiedAt(rec.verifiedAt || null);
      setErrorMessage(rec.errorMessage || null);
      localEditSeqRef.current += 1;
      setHasUnsavedLocalEdits(false);
      setHasEditedProjectSinceSync(false);
      setDraftSaveError(null);
    },
    []
  );

  const markLocalEdit = useCallback(() => {
    localEditSeqRef.current += 1;
    setHasUnsavedLocalEdits(true);
    setHasEditedProjectSinceSync(true);
    setDraftSaveError(null);
    setStatus((prev) =>
      prev === "VERIFIED" || prev === "APPROVED" ? "WAITING_APPROVAL" : prev
    );
  }, []);

  const loadClassProjectData = useCallback(
    async (rawCode: string, forceRefresh = false) => {
      const cleanCode = String(rawCode || "").trim().toUpperCase();
      if (!cleanCode) return;

      const reqSeq = ++activeLoadSeqRef.current;
      comboSyncSeqRef.current += 1;
      inFlightComboSyncRef.current = false;
      loadedClassCodeRef.current = "";
      setLoadedClassCode("");
      setIsLoadingClass(true);
      setDraftSaveError(null);
      setIsSubstituteClass(false);
      setIsTransferredOutClass(false);
      setAutoSyncSessionProgress(false);
      setHasEditedProjectSinceSync(false);
      setPendingProgressRetry(null);
      lastAutoSaveErrorRef.current = null;
      setBanner(null);

      try {
        try {
          window.localStorage.setItem("mindx_last_class_code", cleanCode);
        } catch {
          // ignore storage errors
        }

        const res = await fetch(
          `/api/teaching-projects?classCode=${encodeURIComponent(cleanCode)}&force=${
            forceRefresh ? "1" : "0"
          }`
        );
        const data = await res.json();
        if (reqSeq !== activeLoadSeqRef.current) return;

        if (!res.ok || (!data.success && !data.record)) {
          throw new Error(data.error || "Không thể tải dữ liệu dự án từ Teaching.");
        }

        if (Array.isArray(data.classes) && data.classes.length > 0) {
          setClasses(data.classes);
        }
        const matchedClassFromList = Array.isArray(data.classes)
          ? (data.classes as RunningClassOption[]).find(
              (c) => String(c.classCode || "").trim().toUpperCase() === cleanCode
            )
          : undefined;
        const resolvedSessNum =
          typeof data.currentSessionNumber === "number" && data.currentSessionNumber > 0
            ? data.currentSessionNumber
            : typeof matchedClassFromList?.currentSessionNumber === "number" &&
              matchedClassFromList.currentSessionNumber > 0
            ? matchedClassFromList.currentSessionNumber
            : 0;
        const resolvedIsTransferredOut = Boolean(
          data.isTransferredOut ||
            data.teacherRole === "TRANSFERRED_OUT" ||
            matchedClassFromList?.isTransferredOut ||
            matchedClassFromList?.teacherRole === "TRANSFERRED_OUT"
        );
        const resolvedIsSubstitute = Boolean(
          data.isSubstitute ||
            data.teacherRole === "SUBSTITUTE" ||
            matchedClassFromList?.isSubstitute ||
            matchedClassFromList?.teacherRole === "SUBSTITUTE"
        );
        const resolvedIsConfirmedMain =
          typeof data.isConfirmedMainClass === "boolean"
            ? data.isConfirmedMainClass &&
              !resolvedIsSubstitute &&
              !resolvedIsTransferredOut
            : Boolean(
                !resolvedIsSubstitute &&
                  !resolvedIsTransferredOut &&
                  matchedClassFromList &&
                  !matchedClassFromList.isSubstitute &&
                  !matchedClassFromList.isTransferredOut &&
                  matchedClassFromList.teacherRole !== "SUBSTITUTE" &&
                  matchedClassFromList.teacherRole !== "TRANSFERRED_OUT"
              );
        const loadedMilestone = mapSessionToTeachingProgressMilestone(resolvedSessNum);
        setCurrentSessionNumber(resolvedSessNum);
        setIsSubstituteClass(resolvedIsSubstitute);
        setIsTransferredOutClass(resolvedIsTransferredOut);
        setAutoSyncSessionProgress(
          resolvedIsConfirmedMain &&
            loadedMilestone.isKnownSession &&
            loadedMilestone.milestoneTaskCount === 1
        );
        setHasEditedProjectSinceSync(false);
        setPendingProgressRetry(null);
        setCourseName(data.courseName || "");
        if (data.dateSource) {
          setDateSourceLabel(
            data.dateSource === "TEACHING"
              ? "Từ dự án Teaching"
              : data.dateSource === "LMS_CACHE"
              ? "Từ bảng Classes LMS"
              : data.dateSource === "SQLITE_EXACT"
              ? "Từ lịch 14 buổi LMS"
              : data.dateSource === "SQLITE_ESTIMATED"
              ? "Ước tính từ lịch học LMS"
              : ""
          );
        } else {
          setDateSourceLabel("");
        }

        if (data.record) {
          applyRecordAndTasksState(
            data.record,
            data.tasks,
            data.students,
            data.progress
          );
        }

        if (data.error) {
          setBanner({
            type: "warning",
            text: `Đang hiển thị bản lưu cục bộ (chưa kết nối được Teaching: ${data.error})`,
          });
        } else if (data.hasRemoteProject) {
          setBanner({
            type: "info",
            text: `Đã tải dữ liệu dự án lớp ${cleanCode} (ID dự án #${
              data.record?.teachingProjectId || "?"
            }, ${data.remoteTaskCount || 0} công việc hiện có trên Teaching${
              data.wasAutoCompletedToFive
                ? " — đã gợi ý đủ 5 phần công việc chuẩn, chờ duyệt"
                : ""
            }).`,
          });
        } else {
          setBanner({
            type: "info",
            text: `Lớp ${cleanCode} chưa có Dự án cuối khóa trên Teaching. Hệ thống đã điền sẵn tên dự án, ngày bắt đầu/kết thúc LMS và bộ 5 công việc chuẩn.`,
          });
        }
      } catch (err: unknown) {
        if (reqSeq !== activeLoadSeqRef.current) return;
        const message = err instanceof Error ? err.message : String(err);
        setBanner({ type: "error", text: message });
      } finally {
        if (reqSeq === activeLoadSeqRef.current) {
          setIsLoadingClass(false);
        }
      }
    },
    [applyRecordAndTasksState]
  );

  // Initial load of class list — F04: use forceRefresh=false to preserve any saved local draft
  useEffect(() => {
    let mounted = true;
    (async () => {
      try {
        const res = await fetch("/api/teaching-projects");
        const data = await res.json();
        if (!mounted || !data.success) return;

        const list: RunningClassOption[] = Array.isArray(data.classes) ? data.classes : [];
        setClasses(list);

        let initialCode = "";
        try {
          const urlParams = new URLSearchParams(window.location.search);
          const urlClass =
            urlParams.get("classId") || urlParams.get("classCode") || "";
          if (urlClass.trim()) {
            initialCode = urlClass.trim().toUpperCase();
          } else {
            initialCode =
              window.localStorage.getItem("mindx_last_class_code")?.trim().toUpperCase() || "";
          }
        } catch {
          initialCode = "";
        }
        if (!initialCode && list.length > 0) {
          initialCode = list[0].classCode;
        }
        if (initialCode) {
          setSelectedClassCode(initialCode);
          setCustomClassInput(initialCode);
          loadClassProjectData(initialCode, false);
        }
      } catch {
        // ignore initial fetch error
      }
    })();
    return () => {
      mounted = false;
    };
  }, [loadClassProjectData]);

  const persistDraftInternal = useCallback(
    async (options?: { silent?: boolean }): Promise<boolean> => {
      const reqClass = loadedClassCodeRef.current;
      const reqSeq = activeLoadSeqRef.current;
      const requestEditSeq = localEditSeqRef.current;
      const formSnapshot = latestDraftFormRef.current;
      const reqVersion = formSnapshot.draftVersion;
      const currentActiveCode = (selectedClassCode || customClassInput)
        .trim()
        .toUpperCase();
      if (!reqClass || reqClass !== currentActiveCode || isLoadingClass) {
        return false;
      }

      setIsSavingDraft(true);
      setDraftSaveError(null);
      if (!options?.silent) {
        setBanner(null);
      }
      try {
        const res = await fetch("/api/teaching-projects", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            classCode: reqClass,
            action: "save_draft",
            expectedVersion: reqVersion,
            projectName: formSnapshot.projectName,
            startDate: formSnapshot.startDate,
            endDate: formSnapshot.endDate,
            description: formSnapshot.description,
            tasks: formSnapshot.tasks.map((t) => ({
              ...t,
              assignedStudentIds: formSnapshot.assignedStudentIds,
            })),
          }),
        });
        const data = await res.json();
        if (
          activeLoadSeqRef.current !== reqSeq ||
          loadedClassCodeRef.current !== reqClass
        ) {
          return false;
        }

        if (!res.ok || !data.success) {
          throw new Error(data.error || "Không thể lưu bản nháp dự án.");
        }

        const hasNewerLocalEdits = localEditSeqRef.current !== requestEditSeq;
        setDraftSaveError(null);
        const prevAutoSaveErr = lastAutoSaveErrorRef.current;
        lastAutoSaveErrorRef.current = null;

        if (
          data.record &&
          String(data.record.classId || "").toUpperCase() === reqClass
        ) {
          if (typeof data.record.draftVersion === "number") {
            latestDraftFormRef.current.draftVersion = data.record.draftVersion;
            setDraftVersion(data.record.draftVersion);
          }
          if (hasNewerLocalEdits) {
            // Teacher continued editing while Draft A was in flight:
            // keep local form values and keep `hasUnsavedLocalEdits = true` so Draft B auto-saves next.
            setHasUnsavedLocalEdits(true);
          } else if (options?.silent) {
            if (data.record.status) {
              setStatus(data.record.status);
            }
            setHasUnsavedLocalEdits(false);
          } else {
            applyRecordAndTasksState(data.record, data.tasks);
          }
        } else if (!hasNewerLocalEdits) {
          setHasUnsavedLocalEdits(false);
        }

        if (!options?.silent) {
          setBanner({
            type: "success",
            text: "💾 Đã lưu bản nháp cấu hình dự án vào bộ nhớ cục bộ.",
          });
        } else if (prevAutoSaveErr) {
          setBanner((prev) =>
            prev?.type === "error" && prev.text === prevAutoSaveErr ? null : prev
          );
        }
        return true;
      } catch (err: unknown) {
        if (
          activeLoadSeqRef.current !== reqSeq ||
          loadedClassCodeRef.current !== reqClass
        ) {
          return false;
        }
        const message = err instanceof Error ? err.message : String(err);
        lastAutoSaveErrorRef.current = message;
        setHasUnsavedLocalEdits(true);
        setDraftSaveError(message);
        setBanner({ type: "error", text: message });
        return false;
      } finally {
        if (activeLoadSeqRef.current === reqSeq) {
          setIsSavingDraft(false);
        }
      }
    },
    [
      applyRecordAndTasksState,
      assignedStudentIds,
      customClassInput,
      description,
      draftVersion,
      endDate,
      isLoadingClass,
      projectName,
      selectedClassCode,
      startDate,
      tasks,
    ]
  );

  const flushAllUnsavedLocalEdits = useCallback(async (): Promise<boolean> => {
    for (let attempt = 0; attempt < 4; attempt++) {
      const seqBefore = localEditSeqRef.current;
      const savedOk = await persistDraftInternal({ silent: true });
      if (!savedOk) return false;
      if (localEditSeqRef.current === seqBefore) {
        return true;
      }
    }
    return false;
  }, [persistDraftInternal]);

  // Auto-save draft after 600ms debounce when teacher edits project/task fields
  useEffect(() => {
    const currentActiveCode = (selectedClassCode || customClassInput)
      .trim()
      .toUpperCase();
    const ready =
      Boolean(currentActiveCode) &&
      loadedClassCode === currentActiveCode &&
      !isLoadingClass;
    if (
      !hasUnsavedLocalEdits ||
      !ready ||
      isSavingDraft ||
      isSyncingTeaching ||
      Boolean(draftSaveError)
    ) {
      return;
    }
    const timer = window.setTimeout(() => {
      void persistDraftInternal({ silent: true });
    }, 600);
    return () => {
      window.clearTimeout(timer);
    };
  }, [
    customClassInput,
    draftSaveError,
    hasUnsavedLocalEdits,
    isLoadingClass,
    isSavingDraft,
    isSyncingTeaching,
    loadedClassCode,
    persistDraftInternal,
    selectedClassCode,
  ]);

  // F04 + Point 4: Switching class from dropdown saves unsaved local edits first; if save fails, stays on current class
  const handleSelectClassChange = (code: string) => {
    const clean = code.trim().toUpperCase();
    const currentCode = loadedClassCodeRef.current;
    if (
      hasUnsavedLocalEdits &&
      currentCode &&
      clean &&
      clean !== currentCode &&
      !isLoadingClass
    ) {
      void (async () => {
        const savedOk = await flushAllUnsavedLocalEdits();
        if (!savedOk) {
          return;
        }
        setSelectedClassCode(clean);
        setCustomClassInput(clean);
        try {
          window.localStorage.setItem("mindx_last_class_code", clean);
        } catch {}
        loadClassProjectData(clean, false);
      })();
      return;
    }
    setSelectedClassCode(clean);
    setCustomClassInput(clean);
    if (clean) {
      try {
        window.localStorage.setItem("mindx_last_class_code", clean);
      } catch {}
      loadClassProjectData(clean, false);
    }
  };

  // Explicit button to load/refresh from Teaching
  const handleLoadManualClass = (forceRefresh = false) => {
    const clean = (customClassInput || selectedClassCode).trim().toUpperCase();
    if (!clean) {
      setBanner({ type: "warning", text: "Vui lòng nhập hoặc chọn mã lớp (VD: VT-C4K-GA38)." });
      return;
    }
    const currentCode = loadedClassCodeRef.current;
    if (
      forceRefresh &&
      (hasUnsavedLocalEdits || Boolean(draftSaveError)) &&
      currentCode &&
      !isLoadingClass
    ) {
      const confirmed =
        typeof window !== "undefined" && typeof window.confirm === "function"
          ? window.confirm(
              "Đang có thay đổi chưa lưu trên màn hình. Đọc mới từ Teaching sẽ ghi đè nội dung chưa lưu. Bạn có chắc muốn bỏ các thay đổi chưa lưu để đọc mới không?"
            )
          : false;
      if (!confirmed) {
        setBanner({
          type: "warning",
          text: draftSaveError
            ? "Lưu nháp thất bại — bấm Thử lưu lại trước khi đọc mới từ Teaching để không mất dữ liệu."
            : "Đang chờ tự lưu nháp — vui lòng chờ lưu xong trước khi đọc mới từ Teaching để không mất dữ liệu.",
        });
        return;
      }
    }
    if (
      hasUnsavedLocalEdits &&
      currentCode &&
      (clean !== currentCode || !forceRefresh) &&
      !isLoadingClass
    ) {
      void (async () => {
        const savedOk = await flushAllUnsavedLocalEdits();
        if (!savedOk) {
          return;
        }
        setSelectedClassCode(clean);
        setCustomClassInput(clean);
        try {
          window.localStorage.setItem("mindx_last_class_code", clean);
        } catch {}
        loadClassProjectData(clean, forceRefresh);
      })();
      return;
    }
    setSelectedClassCode(clean);
    setCustomClassInput(clean);
    try {
      window.localStorage.setItem("mindx_last_class_code", clean);
    } catch {}
    loadClassProjectData(clean, forceRefresh);
  };

  const activeClassCode = (selectedClassCode || customClassInput).trim().toUpperCase();
  const isClassReady =
    Boolean(activeClassCode) &&
    loadedClassCode === activeClassCode &&
    !isLoadingClass;
  const isAnyMutationBusy =
    isLoadingClass ||
    isFetchingLmsDates ||
    isGeneratingAi ||
    isSavingDraft ||
    isSyncingTeaching ||
    isUpdatingProgress;

  const handleFetchDatesFromLms = async () => {
    const reqClass = loadedClassCodeRef.current;
    const reqSeq = activeLoadSeqRef.current;
    const reqVersion = draftVersion;
    if (!reqClass || reqClass !== activeClassCode || isLoadingClass) return;

    setIsFetchingLmsDates(true);
    setBanner(null);
    try {
      const res = await fetch("/api/teaching-projects/fetch-lms-dates", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          classCode: reqClass,
          expectedVersion: reqVersion,
        }),
      });
      const data = await res.json();
      if (activeLoadSeqRef.current !== reqSeq || loadedClassCodeRef.current !== reqClass) {
        return;
      }

      if (!res.ok || !data.success || data.source !== "LMS_LIVE") {
        throw new Error(data.error || "Không thể lấy ngày bắt đầu/kết thúc trực tiếp từ LMS.");
      }

      if (data.record && String(data.record.classId || "").toUpperCase() === reqClass) {
        applyRecordAndTasksState(data.record);
      }
      setDateSourceLabel("Quét trực tiếp từ bảng Classes LMS");
      setBanner({
        type: "success",
        text: `Đã lấy ngày chuẩn trực tiếp từ LMS cho lớp ${reqClass}: Bắt đầu ${
          data.startDateIso
        } — Kết thúc ${data.endDateIso} (đã đồng bộ Deadline 5 công việc).`,
      });
    } catch (err: unknown) {
      if (activeLoadSeqRef.current !== reqSeq || loadedClassCodeRef.current !== reqClass) {
        return;
      }
      const message = err instanceof Error ? err.message : String(err);
      setBanner({ type: "error", text: message });
    } finally {
      if (activeLoadSeqRef.current === reqSeq) {
        setIsFetchingLmsDates(false);
      }
    }
  };

  const handleGenerateTasks = async (mode: "ai" | "template") => {
    const reqClass = loadedClassCodeRef.current;
    const reqSeq = activeLoadSeqRef.current;
    const reqVersion = draftVersion;
    if (!reqClass || reqClass !== activeClassCode || isLoadingClass) return;

    setIsGeneratingAi(true);
    setBanner(null);
    try {
      const res = await fetch("/api/teaching-projects/generate-ai", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          classCode: reqClass,
          mode,
          expectedVersion: reqVersion,
          endDate,
          courseName,
          assignedStudentIds,
          existingTasks: tasks,
          teacherHint,
        }),
      });
      const data = await res.json();
      if (activeLoadSeqRef.current !== reqSeq || loadedClassCodeRef.current !== reqClass) {
        return;
      }

      if (!res.ok || !data.success) {
        throw new Error(data.error || "Không thể tạo bộ 5 công việc.");
      }
      if (data.record && String(data.record.classId || "").toUpperCase() === reqClass) {
        applyRecordAndTasksState(data.record, data.tasks);
      } else if (Array.isArray(data.tasks)) {
        setTasks(data.tasks);
      }
      setBanner({
        type: "success",
        text: data.usedAi
          ? `✨ AI đã soạn xong bộ 5 phần công việc (20% × 5 = 100%) bám sát giáo trình ${
              courseName || reqClass
            }.`
          : `📋 Đã áp dụng bộ 5 phần công việc chuẩn (${
              courseName || "MindX"
            }) với tổng tỷ trọng 100%.`,
      });
    } catch (err: unknown) {
      if (activeLoadSeqRef.current !== reqSeq || loadedClassCodeRef.current !== reqClass) {
        return;
      }
      const message = err instanceof Error ? err.message : String(err);
      setBanner({ type: "error", text: message });
    } finally {
      if (activeLoadSeqRef.current === reqSeq) {
        setIsGeneratingAi(false);
      }
    }
  };

  const handleSyncAllDeadlinesToEndDate = () => {
    if (!isClassReady) return;
    if (!endDate) {
      setBanner({
        type: "warning",
        text: "Vui lòng chọn Ngày kết thúc khóa học trước khi đồng bộ Deadline.",
      });
      return;
    }
    markLocalEdit();
    setTasks((prev) =>
      prev.map((task) => ({
        ...task,
        deadline: endDate,
      }))
    );
    setBanner({
      type: "info",
      text: `Đã gán Deadline của cả 5 phần công việc = ${endDate} (Ngày kết thúc khóa học).`,
    });
  };

  const handleToggleStudent = (studentId: number) => {
    if (!isClassReady) return;
    markLocalEdit();
    setAssignedStudentIds((prev) => {
      const exists = prev.includes(studentId);
      const next = exists ? prev.filter((id) => id !== studentId) : [...prev, studentId];
      setTasks((currTasks) =>
        currTasks.map((t) => ({
          ...t,
          assignedStudentIds: next,
        }))
      );
      return next;
    });
  };

  const handleToggleAllStudents = () => {
    if (!isClassReady) return;
    markLocalEdit();
    const allIds = students.map((s) => s.id);
    const isAllSelected =
      allIds.length > 0 && allIds.every((id) => assignedStudentIds.includes(id));
    const next = isAllSelected ? [] : allIds;
    setAssignedStudentIds(next);
    setTasks((currTasks) =>
      currTasks.map((t) => ({
        ...t,
        assignedStudentIds: next,
      }))
    );
  };

  const handleTaskFieldChange = (
    slotIndex: number,
    field: "taskName" | "description" | "weightPercent" | "deadline",
    value: string | number
  ) => {
    if (!isClassReady) return;
    markLocalEdit();
    setTasks((prev) =>
      prev.map((t) => {
        if (t.slotIndex !== slotIndex) return t;
        if (field === "weightPercent") {
          return { ...t, weightPercent: Number(value) || 0 };
        }
        return { ...t, [field]: String(value) };
      })
    );
  };

  const handleSaveDraft = async () => {
    await persistDraftInternal({ silent: false });
  };

  const handleApproveAndSyncToTeaching = async (): Promise<{
    ok: boolean;
    hasNewerLocalEdits: boolean;
    tasks?: TeachingProjectTaskItem[];
    error?: string;
  }> => {
    const reqClass = loadedClassCodeRef.current;
    const reqSeq = activeLoadSeqRef.current;
    const reqVersion = draftVersion;
    const requestEditSeq = localEditSeqRef.current;
    if (!reqClass || reqClass !== activeClassCode || isLoadingClass) {
      return { ok: false, hasNewerLocalEdits: false };
    }

    setIsSyncingTeaching(true);
    setBanner(null);
    try {
      const res = await fetch("/api/teaching-projects/sync", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          classCode: reqClass,
          expectedVersion: reqVersion,
          projectName,
          startDate,
          endDate,
          description,
          tasks: tasks.map((t) => ({
            ...t,
            assignedStudentIds,
          })),
          cleanupExtraTasks: true,
        }),
      });
      const data = await res.json();
      if (activeLoadSeqRef.current !== reqSeq || loadedClassCodeRef.current !== reqClass) {
        return { ok: false, hasNewerLocalEdits: false };
      }

      const hasNewerLocalEdits = localEditSeqRef.current !== requestEditSeq;
      if (data.record && String(data.record.classId || "").toUpperCase() === reqClass) {
        if (hasNewerLocalEdits) {
          // Teacher typed newer edits while sync request was in flight: preserve all local
          // form fields & unsaved flag, updating only remote project metadata & draftVersion.
          if (typeof setRemoteProjectId === "function") {
            setRemoteProjectId(data.record.teachingProjectId ?? null);
          }
          const nextVer = data.record.draftVersion || reqVersion;
          if (typeof latestDraftFormRef !== "undefined" && latestDraftFormRef.current) {
            latestDraftFormRef.current.draftVersion = nextVer;
          }
          if (typeof setDraftVersion === "function") {
            setDraftVersion(nextVer);
          }
          if (typeof setStatus === "function") {
            setStatus("WAITING_APPROVAL");
          }
          if (typeof setHasUnsavedLocalEdits === "function") {
            setHasUnsavedLocalEdits(true);
          }
          if (typeof setDraftSaveError === "function") {
            setDraftSaveError(null);
          }
        } else {
          applyRecordAndTasksState(data.record, data.tasks);
        }
      }
      if (!res.ok || !data.success) {
        throw new Error(data.error || "Đồng bộ lên Teaching thất bại.");
      }

      setBanner({
        type: "success",
        text: hasNewerLocalEdits
          ? `🎉 Đã đồng bộ bản trước lên Teaching thành công! Nội dung bạn vừa gõ thêm vẫn đang được giữ nguyên — hệ thống tự lưu nháp, hãy bấm Duyệt & Đẩy Teaching lại khi sẵn sàng.`
          : `🎉 Đã tạo/cập nhật Dự án "${
              data.record?.projectName || projectName
            }" và đủ 5 Phần công việc lên Teaching thành công (Đã đối chiếu Read-after-Write VERIFIED)!`,
      });
      return {
        ok: true,
        hasNewerLocalEdits,
        tasks: Array.isArray(data.tasks) ? data.tasks : undefined,
      };
    } catch (err: unknown) {
      if (activeLoadSeqRef.current !== reqSeq || loadedClassCodeRef.current !== reqClass) {
        return { ok: false, hasNewerLocalEdits: false };
      }
      const message = err instanceof Error ? err.message : String(err);
      setBanner({ type: "error", text: message });
      return { ok: false, hasNewerLocalEdits: false, error: message };
    } finally {
      if (activeLoadSeqRef.current === reqSeq) {
        setIsSyncingTeaching(false);
      }
    }
  };

  const handleBulkMilestoneUpdate = async (
    completedTaskCount: number,
    options?: {
      isQuickButton?: boolean;
      overrideTasks?: TeachingProjectTaskItem[];
      suppressBanner?: boolean;
    }
  ): Promise<{
    ok: boolean;
    updatedCount?: number;
    effectiveMilestoneCount?: number;
    totalTaskCount?: number;
    displayedPercent?: number;
    error?: string;
  }> => {
    const reqClass = loadedClassCodeRef.current;
    const reqSeq = activeLoadSeqRef.current;
    if (!reqClass || reqClass !== activeClassCode || isLoadingClass) {
      return { ok: false, error: "Chưa sẵn sàng cập nhật tiến độ cho lớp hiện tại." };
    }

    const isQuickButton = Boolean(options?.isQuickButton);
    const suppressBanner = Boolean(options?.suppressBanner);
    const sourceTasks =
      Array.isArray(options?.overrideTasks) && options.overrideTasks.length > 0
        ? options.overrideTasks
        : tasks;
    let resetOthers = !isQuickButton;
    let allowDecrease = !isQuickButton;

    const validTasks = sourceTasks
      .filter((t) => Number.isInteger(Number(t.taskId)) && Number(t.taskId) > 0)
      .sort((a, b) => Number(a.slotIndex || 0) - Number(b.slotIndex || 0));
    const validTaskCount = validTasks.length > 0 ? validTasks.length : 5;
    const validWeightSum = validTasks.reduce(
      (sum, t) => sum + (Number(t.weightPercent) || 0),
      0
    );
    const isCompactFullWeight =
      validTasks.length > 0 && validTasks.length < 5 && validWeightSum >= 99;
    const effectiveCompletedCount = isCompactFullWeight
      ? completedTaskCount <= 0
        ? 0
        : completedTaskCount >= 5
        ? validTasks.length
        : Math.min(
            validTasks.length,
            Math.max(1, Math.round((completedTaskCount / 5) * validTasks.length))
          )
      : completedTaskCount;
    const checkTasksList = isCompactFullWeight ? validTasks : sourceTasks;

    if (!isQuickButton) {
      const hasHigherExistingProgress = checkTasksList.some((t, idx) => {
        if (idx < effectiveCompletedCount) return false;
        const tid = Number(t.taskId);
        if (!Number.isInteger(tid) || tid <= 0) return false;
        return assignedStudentIds.some(
          (sid) => Number(progressMap[`${tid}_${sid}`] ?? 0) > 0
        );
      });
      if (hasHigherExistingProgress) {
        const targetPct = isCompactFullWeight
          ? Math.min(
              100,
              Math.round(
                validTasks
                  .slice(0, effectiveCompletedCount)
                  .reduce((sum, t) => sum + (Number(t.weightPercent) || 0), 0)
              )
            )
          : completedTaskCount * 20;
        const confirmed = window.confirm(
          `Thao tác này sẽ GIẢM tiến độ đã đạt trên Teaching xuống ${targetPct}% (đặt lại các công việc sau mốc ${effectiveCompletedCount}/${validTaskCount} về 0%). Bạn có chắc chắn muốn giảm tiến độ không?`
        );
        if (!confirmed) {
          return { ok: false, error: "Đã hủy giảm tiến độ." };
        }
      }
      resetOthers = true;
      allowDecrease = true;
    }

    setIsUpdatingProgress(true);
    if (!suppressBanner) {
      setBanner(null);
    }
    try {
      const res = await fetch("/api/teaching-projects/progress", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          classCode: reqClass,
          milestoneTaskCount: completedTaskCount,
          resetOthers,
          allowDecrease,
        }),
      });
      const data = await res.json();
      if (activeLoadSeqRef.current !== reqSeq || loadedClassCodeRef.current !== reqClass) {
        return { ok: false, error: "Lớp học đã thay đổi khi đang cập nhật tiến độ." };
      }

      if (data.progress) {
        setProgressMap(data.progress);
      }
      if (!res.ok || !data.success) {
        throw new Error(data.error || "Không thể cập nhật tiến độ hàng loạt trên Teaching.");
      }
      const displayedCompletedCount =
        typeof data.effectiveMilestoneCount === "number"
          ? data.effectiveMilestoneCount
          : effectiveCompletedCount;
      const displayedTotalTaskCount =
        typeof data.totalTaskCount === "number" && data.totalTaskCount > 0
          ? data.totalTaskCount
          : validTaskCount;
      const displayedPercent = isCompactFullWeight
        ? Math.min(
            100,
            Math.round(
              validTasks
                .slice(0, displayedCompletedCount)
                .reduce((sum, t) => sum + (Number(t.weightPercent) || 0), 0)
            )
          )
        : completedTaskCount * 20;
      setPendingProgressRetry(null);
      if (!suppressBanner) {
        setBanner({
          type: "success",
          text: `⚡ Đã cập nhật tiến độ cả lớp trên Teaching: Hoàn thành ${displayedCompletedCount}/${displayedTotalTaskCount} phần công việc (${displayedPercent}%) — đã kiểm tra Read-after-Write (${data.updatedCount || 0} ô).`,
        });
      }
      return {
        ok: true,
        updatedCount: Number(data.updatedCount || 0),
        effectiveMilestoneCount: displayedCompletedCount,
        totalTaskCount: displayedTotalTaskCount,
        displayedPercent,
      };
    } catch (err: unknown) {
      if (activeLoadSeqRef.current !== reqSeq || loadedClassCodeRef.current !== reqClass) {
        return { ok: false, error: "Lớp học đã thay đổi khi đang cập nhật tiến độ." };
      }
      const message = err instanceof Error ? err.message : String(err);
      if (!suppressBanner) {
        setBanner({ type: "error", text: message });
      }
      return { ok: false, error: message };
    } finally {
      if (activeLoadSeqRef.current === reqSeq) {
        setIsUpdatingProgress(false);
      }
    }
  };

  const handleApproveSyncAndProgress = async () => {
    const reqClass = loadedClassCodeRef.current;
    const reqSeq = activeLoadSeqRef.current;
    if (
      !reqClass ||
      reqClass !== activeClassCode ||
      isLoadingClass ||
      isAnyMutationBusy ||
      inFlightComboSyncRef.current ||
      effectiveIsSubstituteClass
    ) {
      return;
    }

    const shouldChainProgress = Boolean(
      autoSyncSessionProgress &&
        currentMilestone.isKnownSession &&
        currentMilestone.milestoneTaskCount > 0 &&
        !effectiveIsSubstituteClass
    );
    const targetMilestoneCount = currentMilestone.milestoneTaskCount;
    const targetPercent = currentMilestone.targetPercent;

    const myComboSeq = ++comboSyncSeqRef.current;
    inFlightComboSyncRef.current = true;
    setPendingProgressRetry(null);
    try {
      const syncRes = await handleApproveAndSyncToTeaching();
      if (!syncRes.ok || syncRes.hasNewerLocalEdits) {
        return;
      }
      if (activeLoadSeqRef.current !== reqSeq || loadedClassCodeRef.current !== reqClass) {
        return;
      }
      setHasEditedProjectSinceSync(false);
      if (!shouldChainProgress) {
        return;
      }

      const progRes = await handleBulkMilestoneUpdate(targetMilestoneCount, {
        isQuickButton: true,
        overrideTasks: syncRes.tasks,
        suppressBanner: true,
      });
      if (activeLoadSeqRef.current !== reqSeq || loadedClassCodeRef.current !== reqClass) {
        return;
      }
      if (progRes.ok) {
        const finalPct = progRes.displayedPercent ?? targetPercent;
        setPendingProgressRetry(null);
        setBanner({
          type: "success",
          text: `🎉 Đã đẩy Dự án + 5 phần việc và cập nhật tiến độ ${finalPct}% lên Teaching (Read-after-Write VERIFIED)!`,
        });
      } else {
        const errText =
          progRes.error || "Không thể cập nhật tiến độ trên Teaching.";
        setPendingProgressRetry({
          classCode: reqClass,
          milestoneTaskCount: targetMilestoneCount,
          targetPercent,
          error: errText,
        });
        setBanner({
          type: "warning",
          text: `⚠️ Đã gửi dự án · Chưa cập nhật ${targetPercent}% (${errText})`,
        });
      }
    } finally {
      if (comboSyncSeqRef.current === myComboSeq) {
        inFlightComboSyncRef.current = false;
      }
    }
  };

  const handleRetryProgressOnly = async () => {
    const reqClass = loadedClassCodeRef.current;
    const reqSeq = activeLoadSeqRef.current;
    if (
      !pendingProgressRetry ||
      pendingProgressRetry.classCode !== activeClassCode ||
      !reqClass ||
      reqClass !== activeClassCode ||
      isLoadingClass ||
      isAnyMutationBusy ||
      inFlightComboSyncRef.current ||
      effectiveIsSubstituteClass
    ) {
      return;
    }

    const { milestoneTaskCount, targetPercent } = pendingProgressRetry;
    const myComboSeq = ++comboSyncSeqRef.current;
    inFlightComboSyncRef.current = true;
    try {
      const progRes = await handleBulkMilestoneUpdate(milestoneTaskCount, {
        isQuickButton: true,
        suppressBanner: true,
      });
      if (activeLoadSeqRef.current !== reqSeq || loadedClassCodeRef.current !== reqClass) {
        return;
      }
      if (progRes.ok) {
        const finalPct = progRes.displayedPercent ?? targetPercent;
        setPendingProgressRetry(null);
        setBanner({
          type: "success",
          text: `🎉 Đã cập nhật tiến độ ${finalPct}% lên Teaching (Read-after-Write VERIFIED)!`,
        });
      } else {
        const errText =
          progRes.error || "Không thể cập nhật tiến độ trên Teaching.";
        setPendingProgressRetry({
          classCode: reqClass,
          milestoneTaskCount,
          targetPercent,
          error: errText,
        });
        setBanner({
          type: "warning",
          text: `⚠️ Đã gửi dự án · Chưa cập nhật ${targetPercent}% (${errText})`,
        });
      }
    } finally {
      if (comboSyncSeqRef.current === myComboSeq) {
        inFlightComboSyncRef.current = false;
      }
    }
  };

  const handleUpdateSingleTaskAllStudents = async (remoteTaskId: number, percent: number) => {
    const reqClass = loadedClassCodeRef.current;
    const reqSeq = activeLoadSeqRef.current;
    if (!reqClass || reqClass !== activeClassCode || !remoteTaskId || isLoadingClass) return;

    const targetStudents =
      assignedStudentIds.length > 0 ? assignedStudentIds : students.map((s) => s.id);
    if (targetStudents.length === 0) return;

    setIsUpdatingProgress(true);
    setBanner(null);
    try {
      const updates = targetStudents.map((studentId) => ({
        taskId: remoteTaskId,
        studentId,
        progressPercent: percent,
      }));
      const res = await fetch("/api/teaching-projects/progress", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ classCode: reqClass, updates }),
      });
      const data = await res.json();
      if (activeLoadSeqRef.current !== reqSeq || loadedClassCodeRef.current !== reqClass) {
        return;
      }

      if (data.progress) {
        setProgressMap(data.progress);
      }
      if (!res.ok || !data.success) {
        throw new Error(data.error || "Không thể cập nhật tiến độ công việc.");
      }
      setBanner({
        type: "success",
        text: `✅ Đã cập nhật công việc #${remoteTaskId} đạt ${percent}% cho ${targetStudents.length} học sinh trên Teaching.`,
      });
    } catch (err: unknown) {
      if (activeLoadSeqRef.current !== reqSeq || loadedClassCodeRef.current !== reqClass) {
        return;
      }
      const message = err instanceof Error ? err.message : String(err);
      setBanner({ type: "error", text: message });
    } finally {
      if (activeLoadSeqRef.current === reqSeq) {
        setIsUpdatingProgress(false);
      }
    }
  };

  const handleUpdateSingleCellProgress = async (
    remoteTaskId: number,
    studentId: number,
    percent: number
  ) => {
    const reqClass = loadedClassCodeRef.current;
    const reqSeq = activeLoadSeqRef.current;
    if (!reqClass || reqClass !== activeClassCode || !remoteTaskId || !studentId || isLoadingClass) {
      return;
    }

    const key = `${remoteTaskId}_${studentId}`;
    setProgressMap((prev) => ({ ...prev, [key]: percent }));

    setIsUpdatingProgress(true);
    try {
      const res = await fetch("/api/teaching-projects/progress", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          classCode: reqClass,
          updates: [{ taskId: remoteTaskId, studentId, progressPercent: percent }],
        }),
      });
      const data = await res.json();
      if (activeLoadSeqRef.current !== reqSeq || loadedClassCodeRef.current !== reqClass) {
        return;
      }

      if (data.progress) {
        setProgressMap(data.progress);
      }
      if (!res.ok || !data.success) {
        throw new Error(data.error || "Lỗi cập nhật tiến độ học sinh.");
      }
    } catch (err: unknown) {
      if (activeLoadSeqRef.current !== reqSeq || loadedClassCodeRef.current !== reqClass) {
        return;
      }
      const message = err instanceof Error ? err.message : String(err);
      setBanner({ type: "error", text: message });
    } finally {
      if (activeLoadSeqRef.current === reqSeq) {
        setIsUpdatingProgress(false);
      }
    }
  };

  const totalWeightPercent = useMemo(
    () => tasks.reduce((sum, item) => sum + (Number(item.weightPercent) || 0), 0),
    [tasks]
  );

  const validRemoteTasks = useMemo(
    () =>
      tasks
        .filter((t) => Number.isInteger(Number(t.taskId)) && Number(t.taskId) > 0)
        .sort((a, b) => Number(a.slotIndex || 0) - Number(b.slotIndex || 0)),
    [tasks]
  );

  const validRemoteWeightSum = useMemo(
    () =>
      validRemoteTasks.reduce((sum, t) => sum + (Number(t.weightPercent) || 0), 0),
    [validRemoteTasks]
  );

  const allTasksHaveRemoteIds = useMemo(
    () =>
      tasks.length === 5 &&
      tasks.every((t) => Number.isInteger(Number(t.taskId)) && Number(t.taskId) > 0),
    [tasks]
  );

  const canUpdateRemoteProgress = useMemo(
    () =>
      allTasksHaveRemoteIds ||
      (validRemoteTasks.length > 0 &&
        validRemoteTasks.length < 5 &&
        validRemoteWeightSum >= 99),
    [allTasksHaveRemoteIds, validRemoteTasks, validRemoteWeightSum]
  );

  const validRemoteTaskCount = useMemo(
    () => (validRemoteTasks.length > 0 ? validRemoteTasks.length : 5),
    [validRemoteTasks]
  );

  const countdown = useMemo(() => computeCountdownBadge(endDate), [endDate]);

  const studentOverallProgressList = useMemo(() => {
    return students.map((stu) => {
      let weightedDone = 0;
      let completedTasks = 0;
      for (const task of tasks) {
        const tid = task.taskId;
        const pct = tid ? Number(progressMap[`${tid}_${stu.id}`] ?? 0) : 0;
        weightedDone += (pct * (Number(task.weightPercent) || 20)) / 100;
        if (pct >= 100) completedTasks += 1;
      }
      const overall = Math.round(weightedDone);
      return {
        ...stu,
        overallPercent: overall,
        completedTasks,
        isAssigned: assignedStudentIds.includes(stu.id),
      };
    });
  }, [students, tasks, progressMap, assignedStudentIds]);

  const shortNameOption = getShortProjectName(activeClassCode);
  const fullNameOption = getFullProjectName(activeClassCode);
  const currentMilestone = useMemo(
    () => mapSessionToTeachingProgressMilestone(currentSessionNumber),
    [currentSessionNumber]
  );

  const effectiveIsTransferredOutClass = useMemo(() => {
    if (isTransferredOutClass) return true;
    const code = (loadedClassCode || selectedClassCode || customClassInput)
      .trim()
      .toUpperCase();
    if (!code) return false;
    const matched = classes.find(
      (c) => String(c.classCode || "").trim().toUpperCase() === code
    );
    return Boolean(
      matched?.isTransferredOut || matched?.teacherRole === "TRANSFERRED_OUT"
    );
  }, [isTransferredOutClass, loadedClassCode, selectedClassCode, customClassInput, classes]);

  const effectiveIsSubstituteClass = useMemo(() => {
    if (isSubstituteClass || effectiveIsTransferredOutClass) return true;
    const code = (loadedClassCode || selectedClassCode || customClassInput)
      .trim()
      .toUpperCase();
    if (!code) return false;
    const matched = classes.find(
      (c) => String(c.classCode || "").trim().toUpperCase() === code
    );
    return Boolean(
      matched?.isSubstitute ||
        matched?.isTransferredOut ||
        matched?.teacherRole === "SUBSTITUTE" ||
        matched?.teacherRole === "TRANSFERRED_OUT"
    );
  }, [
    isSubstituteClass,
    effectiveIsTransferredOutClass,
    loadedClassCode,
    selectedClassCode,
    customClassInput,
    classes,
  ]);

  const canShowAutoProgressOption = Boolean(
    currentMilestone.isKnownSession &&
      currentMilestone.milestoneTaskCount > 0 &&
      !effectiveIsSubstituteClass
  );

  const hasMatchingPendingProgressRetry = Boolean(
    pendingProgressRetry &&
      pendingProgressRetry.classCode === activeClassCode &&
      pendingProgressRetry.milestoneTaskCount === currentMilestone.milestoneTaskCount
  );

  const reportClassCode = useMemo(() => {
    const raw = (loadedClassCode || selectedClassCode || customClassInput).trim().toUpperCase();
    const stuClass = String(students[0]?.classCode || "").trim().toUpperCase();
    if (stuClass && stuClass.includes("-")) {
      return stuClass;
    }
    if (!raw) return "";
    const exactMatch = classes.find((c) => c.classCode.trim().toUpperCase() === raw);
    if (exactMatch) return exactMatch.classCode.trim().toUpperCase();
    const suffixMatch = classes.find((c) =>
      c.classCode.trim().toUpperCase().endsWith(`-${raw}`)
    );
    if (suffixMatch) return suffixMatch.classCode.trim().toUpperCase();
    if (!raw.includes("-")) {
      return `VT-${raw}`;
    }
    return raw;
  }, [loadedClassCode, selectedClassCode, customClassInput, students, classes]);

  return (
    <div className="space-y-4 pb-10">
      {/* Hero Header (Neo-Brutalism) */}
      <div className="mindx-hero px-4 sm:px-5 py-4 rounded-2xl transition-all">
        <div className="flex flex-col lg:flex-row items-start lg:items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2.5">
            <span className="neo-title-icon w-10 h-10 rounded-xl flex items-center justify-center text-lg shrink-0">
              🎯
            </span>
            <h1 className="text-xl sm:text-2xl font-black tracking-tight">
              Dự Án Cuối Khóa &amp; Teaching
            </h1>
            {status === "VERIFIED" && !hasUnsavedLocalEdits ? (
              <span className="mindx-dark-keep px-3 py-0.5 rounded-full text-xs font-extrabold bg-emerald-700 text-white border border-[#0f172a]">
                ✓ ĐÃ ĐỒNG BỘ TEACHING
              </span>
            ) : status === "APPROVED" && !hasUnsavedLocalEdits ? (
              <span className="mindx-dark-keep px-3 py-0.5 rounded-full text-xs font-extrabold bg-indigo-700 text-white border border-[#0f172a]">
                ✓ CHỜ ĐẨY TEACHING
              </span>
            ) : status === "FAILED" ? (
              <span className="mindx-dark-keep px-3 py-0.5 rounded-full text-xs font-extrabold bg-rose-700 text-white border border-[#0f172a]">
                ⚠ LỖI ĐỒNG BỘ
              </span>
            ) : (
              <span className="neo-pill-substatus px-3 py-0.5 rounded-full text-xs font-extrabold">
                📝 BẢN NHÁP
              </span>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {reportClassCode && (
              <a
                href={`https://teachingmindx.top/duan_tiendo_hocsinh.php?class_code=${encodeURIComponent(
                  reportClassCode
                )}`}
                target="_blank"
                rel="noopener noreferrer"
                className="neo-btn-blue px-3.5 py-2 rounded-xl text-xs font-black flex items-center gap-1.5 mindx-dark-keep"
              >
                <ExternalLink className="w-3.5 h-3.5" />
                <span>Báo cáo Phụ huynh ({reportClassCode})</span>
              </a>
            )}
          </div>
        </div>
      </div>

      {/* Status Banner */}
      {banner && (
        <div
          data-testid="tp-status-banner"
          className={`px-4 py-3 rounded-xl border text-xs sm:text-sm font-medium flex items-start justify-between gap-3 ${
            banner.type === "success"
              ? "mindx-card-emerald"
              : banner.type === "error"
              ? "bg-rose-800 border-rose-500 text-white mindx-dark-keep"
              : banner.type === "warning"
              ? "mindx-card-amber"
              : "mindx-card-blue"
          }`}
        >
          <div className="flex items-start gap-2">
            {banner.type === "success" ? (
              <CheckCircle2 className="w-4 h-4 text-emerald-500 shrink-0 mt-0.5" />
            ) : (
              <AlertTriangle className="w-4 h-4 text-amber-500 shrink-0 mt-0.5" />
            )}
            <span>{banner.text}</span>
          </div>
          <button
            type="button"
            onClick={() => setBanner(null)}
            className="text-xs underline opacity-80 hover:opacity-100 shrink-0 cursor-pointer"
          >
            Đóng
          </button>
        </div>
      )}

      {/* KHUNG 1: Chọn lớp & Thông tin Dự án Cuối khóa */}
      <section className="mindx-card mindx-card-blue p-4 sm:p-5 rounded-2xl space-y-4">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3 border-b-2 border-[#0f172a]/15 dark:border-slate-700/70 pb-3">
          <h2 className="text-base sm:text-lg font-black flex flex-wrap items-center gap-2">
            <span>1. Chọn Lớp &amp; Dự Án</span>
            {remoteProjectId ? (
              <span className="mindx-dark-keep bg-emerald-700 text-white text-xs font-bold px-2.5 py-0.5 rounded-full">
                Đã có (#{remoteProjectId})
              </span>
            ) : (
              <span className="mindx-dark-keep bg-amber-800 text-white text-xs font-bold px-2.5 py-0.5 rounded-full">
                Chưa tạo trên Teaching
              </span>
            )}
          </h2>

          <div className="flex flex-wrap items-center gap-2">
            <span
              className={`mindx-dark-keep px-3 py-1 rounded-full text-xs font-bold ${
                countdown.tone === "emerald"
                  ? "bg-emerald-700 text-white"
                  : countdown.tone === "amber"
                  ? "bg-amber-800 text-white"
                  : "bg-slate-700 text-white"
              }`}
            >
              {countdown.label}
            </span>
            {dateSourceLabel && (
              <span className="mindx-dark-keep bg-blue-700 text-white text-xs font-bold px-2.5 py-1 rounded-full">
                📅 {dateSourceLabel}
              </span>
            )}
          </div>
        </div>

        {/* Row 1: Class Selector + Action Buttons */}
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-3 items-end">
          <div className="lg:col-span-6">
            <label className="block text-xs font-bold mb-1">
              Chọn lớp học:
            </label>
            <ClassPicker
              scope="running"
              variant="card"
              value={selectedClassCode}
              classes={classes}
              onChange={handleSelectClassChange}
              onClassesRefreshed={(refreshed) =>
                setClasses(refreshed as RunningClassOption[])
              }
              onRefreshError={(msg) => setBanner({ type: "error", text: msg })}
              disabled={isAnyMutationBusy}
              allowManualInput={true}
              showRefreshButton={false}
              placeholderOption="-- Chọn mã lớp --"
            />
          </div>

          <div className="lg:col-span-6 flex flex-wrap items-center gap-2">
            <button
              type="button"
              data-testid="tp-force-reload-btn"
              onClick={() => handleLoadManualClass(true)}
              disabled={
                isAnyMutationBusy ||
                hasUnsavedLocalEdits ||
                Boolean(draftSaveError)
              }
              title={
                draftSaveError
                  ? "Lưu nháp thất bại — bấm Thử lưu lại trước khi đọc mới"
                  : hasUnsavedLocalEdits
                  ? "Đang chờ tự lưu nháp trước khi đọc mới từ Teaching"
                  : "Đọc lại dữ liệu dự án mới nhất từ Teaching"
              }
              className="mindx-dark-keep px-3.5 py-2 rounded-xl text-xs font-bold bg-blue-700 hover:bg-blue-800 disabled:opacity-60 text-white flex items-center gap-1.5 cursor-pointer transition"
            >
              {isLoadingClass ? (
                <Loader2 className="w-4 h-4 animate-spin" />
              ) : (
                <RefreshCw className="w-4 h-4" />
              )}
              <span>Đọc mới từ Teaching</span>
            </button>
            {draftSaveError ? (
              <span
                data-testid="tp-reload-locked-hint"
                className="px-2.5 py-1 rounded-lg text-xs font-extrabold border border-amber-700 bg-amber-50 text-amber-950 dark:border-amber-400 dark:bg-[#291c0a] dark:text-[#fef3c7]"
              >
                ⚠ Lưu nháp thất bại — bấm Thử lưu lại trước khi đọc mới
              </span>
            ) : hasUnsavedLocalEdits ? (
              <span
                data-testid="tp-reload-locked-hint"
                className="px-2.5 py-1 rounded-lg text-xs font-extrabold border border-slate-600 bg-slate-100 text-slate-900 dark:border-slate-400 dark:bg-[#1e293b] dark:text-[#f1f5f9]"
              >
                ⏳ Đang chờ tự lưu nháp...
              </span>
            ) : null}
          </div>
        </div>

        {/* Row 2: Project Form Fields (Image 2 equivalent) */}
        <div className="grid grid-cols-1 md:grid-cols-12 gap-3 pt-2">
          <div className="md:col-span-5">
            <div className="flex items-center justify-between mb-1">
              <label className="text-xs font-bold">Tên dự án *:</label>
              {isClassReady && (
                <div className="flex items-center gap-1.5 text-[11px]">
                  <button
                    type="button"
                    onClick={() => {
                      markLocalEdit();
                      setProjectName(shortNameOption);
                    }}
                    className="mindx-dark-keep px-2 py-0.5 rounded bg-slate-700 hover:bg-slate-800 mindx-dark-btn text-white border border-slate-500 cursor-pointer"
                  >
                    {shortNameOption}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      markLocalEdit();
                      setProjectName(fullNameOption);
                    }}
                    className="mindx-dark-keep px-2 py-0.5 rounded bg-slate-700 hover:bg-slate-800 mindx-dark-btn text-white border border-slate-500 cursor-pointer"
                  >
                    {fullNameOption}
                  </button>
                </div>
              )}
            </div>
            <input
              type="text"
              value={projectName}
              disabled={!isClassReady}
              onChange={(e) => {
                markLocalEdit();
                setProjectName(e.target.value);
              }}
              placeholder="VD: SPCK - GA38"
              className="w-full px-3 py-2 rounded-xl border border-slate-600/80 bg-slate-900/90 text-white text-sm font-bold disabled:opacity-60"
            />
          </div>

          <div className="md:col-span-3">
            <label className="block text-xs font-bold mb-1">
              Ngày bắt đầu *:
            </label>
            <input
              type="date"
              value={startDate}
              disabled={!isClassReady}
              onChange={(e) => {
                markLocalEdit();
                setStartDate(e.target.value);
              }}
              className="w-full px-3 py-2 rounded-xl border border-slate-600/80 bg-slate-900/90 text-white text-sm font-semibold disabled:opacity-60"
            />
          </div>

          <div className="md:col-span-4">
            <div className="flex items-center justify-between mb-1">
              <label className="text-xs font-bold">
                Ngày kết thúc *:
              </label>
              <button
                type="button"
                disabled={!isClassReady}
                onClick={handleSyncAllDeadlinesToEndDate}
                className="text-[11px] font-bold underline text-sky-700 dark:text-sky-400 hover:text-sky-600 dark:hover:text-sky-300 disabled:opacity-50 cursor-pointer"
              >
                Gán cho 5 Deadline
              </button>
            </div>
            <input
              type="date"
              value={endDate}
              disabled={!isClassReady}
              onChange={(e) => {
                const val = e.target.value;
                markLocalEdit();
                setEndDate(val);
                if (/^\d{4}-\d{2}-\d{2}$/.test(val)) {
                  setTasks((prev) =>
                    prev.map((t) => ({
                      ...t,
                      deadline: val,
                    }))
                  );
                }
              }}
              className="w-full px-3 py-2 rounded-xl border border-slate-600/80 bg-slate-900/90 text-white text-sm font-semibold disabled:opacity-60"
            />
          </div>

          <div className="md:col-span-12">
            <label className="block text-xs font-bold mb-1">
              Mô tả dự án:
            </label>
            <textarea
              rows={2}
              value={description}
              disabled={!isClassReady}
              onChange={(e) => {
                markLocalEdit();
                setDescription(e.target.value);
              }}
              placeholder="Mô tả ngắn gọn về mục tiêu sản phẩm cuối khóa của lớp..."
              className="w-full px-3 py-2 rounded-xl border border-slate-600/80 bg-slate-900/90 text-white text-sm leading-relaxed disabled:opacity-60"
            />
          </div>
        </div>
      </section>

      {/* KHUNG 2: Danh sách Học sinh & Bộ 5 Phần Công Việc (20% × 5 = 100%) */}
      <section className="mindx-card mindx-card-emerald p-4 sm:p-5 rounded-2xl space-y-3">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-base sm:text-lg font-bold">
              2. Bộ 5 Phần Công Việc (20% × 5)
            </h2>
            {courseName && (
              <span className="mindx-dark-keep bg-indigo-700 text-white text-xs font-bold px-2.5 py-0.5 rounded-full">
                📚 {courseName}
              </span>
            )}
            <span
              className={`mindx-dark-keep text-xs font-bold px-2.5 py-0.5 rounded-full ${
                Math.abs(totalWeightPercent - 100) <= 0.01 && tasks.length === 5
                  ? "bg-emerald-700 text-white"
                  : "bg-rose-700 text-white"
              }`}
            >
              Tổng tỷ trọng: {totalWeightPercent}% ({tasks.length}/5 công việc)
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => setIsTasksDetailOpen((prev) => !prev)}
              className="mindx-dark-keep px-3 py-1.5 rounded-xl text-xs font-bold bg-slate-700 hover:bg-slate-800 mindx-dark-btn text-white flex items-center gap-1.5 cursor-pointer transition"
            >
              {isTasksDetailOpen ? (
                <>
                  <ChevronUp className="w-3.5 h-3.5" />
                  <span>Ẩn chi tiết</span>
                </>
              ) : (
                <>
                  <ChevronDown className="w-3.5 h-3.5" />
                  <span>
                    Xem chi tiết ({tasks.length} việc • {assignedStudentIds.length}/{students.length} HS)
                  </span>
                </>
              )}
            </button>

            <button
              type="button"
              onClick={() => handleGenerateTasks("template")}
              disabled={!isClassReady || isAnyMutationBusy}
              className="mindx-dark-keep px-3 py-1.5 rounded-xl text-xs font-bold bg-slate-700 hover:bg-slate-800 mindx-dark-btn disabled:opacity-60 text-white flex items-center gap-1.5 cursor-pointer transition"
            >
              <ClipboardList className="w-3.5 h-3.5" />
              <span>Dùng mẫu chuẩn của môn</span>
            </button>

            <button
              type="button"
              onClick={() => handleGenerateTasks("ai")}
              disabled={!isClassReady || isAnyMutationBusy}
              className="mindx-dark-keep px-3.5 py-1.5 rounded-xl text-xs font-bold bg-indigo-700 hover:bg-indigo-800 disabled:opacity-60 text-white flex items-center gap-1.5 cursor-pointer transition"
            >
              {isGeneratingAi ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <Sparkles className="w-3.5 h-3.5" />
              )}
              <span>AI Soạn 5 Công việc theo Giáo trình</span>
            </button>
          </div>
        </div>

        {isTasksDetailOpen && (
          <div className="space-y-3 pt-2 border-t border-slate-700/50">
            {/* Assigned Students Selection Box */}
            <div className="p-3.5 rounded-xl border border-slate-700/70 bg-slate-900/60 space-y-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2 text-xs font-bold">
                  <Users className="w-4 h-4 text-emerald-400" />
                  <span>
                    Giao cho học sinh ({assignedStudentIds.length}/{students.length}):
                  </span>
                </div>
                {students.length > 0 && (
                  <button
                    type="button"
                    disabled={!isClassReady}
                    onClick={handleToggleAllStudents}
                    className="mindx-dark-keep px-2.5 py-1 rounded-lg text-xs font-bold bg-slate-700 hover:bg-slate-800 mindx-dark-btn disabled:opacity-60 text-white cursor-pointer"
                  >
                    {assignedStudentIds.length === students.length
                      ? "Bỏ chọn tất cả"
                      : "✓ Chọn tất cả học sinh"}
                  </button>
                )}
              </div>

              {students.length > 0 ? (
                <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-4 gap-2">
                  {students.map((stu) => {
                    const checked = assignedStudentIds.includes(stu.id);
                    return (
                      <label
                        key={stu.id}
                        className={`flex items-center gap-2 px-3 py-1.5 rounded-lg border text-xs font-semibold cursor-pointer transition ${
                          checked
                            ? "border-emerald-500/70 bg-emerald-950/50 text-white"
                            : "border-slate-700/70 bg-slate-900/40 text-slate-400"
                        }`}
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          disabled={!isClassReady}
                          onChange={() => handleToggleStudent(stu.id)}
                          className="rounded accent-emerald-500"
                        />
                        <span className="truncate" title={stu.studentName}>
                          {stu.studentName}
                        </span>
                      </label>
                    );
                  })}
                </div>
              ) : (
                <p className="text-xs text-slate-400">
                  Chưa có danh sách học sinh từ Teaching cho lớp này.
                </p>
              )}
            </div>

            {/* 5 Task Cards */}
            <div className="grid grid-cols-1 gap-3">
              {tasks.map((task) => {
                const isDeadlineValid =
                  /^\d{4}-\d{2}-\d{2}$/.test(task.deadline) && task.deadline !== "0000-00-00";
                return (
                  <div
                    key={task.slotIndex}
                    className="p-3.5 rounded-xl border border-slate-700/80 bg-slate-900/75 space-y-2.5"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <span className="mindx-dark-keep px-2.5 py-0.5 rounded-full text-xs font-extrabold bg-emerald-700 text-white">
                          Phần {task.slotIndex}/5
                        </span>
                        {task.taskId ? (
                          <span className="mindx-dark-keep bg-blue-700 text-white text-[11px] font-bold px-2 py-0.5 rounded-full">
                            Teaching Task #{task.taskId}
                          </span>
                        ) : (
                          <span className="mindx-dark-keep bg-amber-800 text-white text-[11px] font-bold px-2 py-0.5 rounded-full">
                            Sẽ thêm mới lên Teaching
                          </span>
                        )}
                        {!isDeadlineValid && (
                          <span className="mindx-dark-keep bg-rose-700 text-white text-[11px] font-bold px-2 py-0.5 rounded-full">
                            ⚠ Thiếu Deadline
                          </span>
                        )}
                      </div>

                      <span className="text-xs text-slate-400">
                        Giao cho:{" "}
                        <strong className="text-white">
                          {assignedStudentIds.length} học sinh
                        </strong>
                      </span>
                    </div>

                    <div className="grid grid-cols-1 md:grid-cols-12 gap-2.5">
                      <div className="md:col-span-7">
                        <label className="block text-[11px] font-bold mb-1">
                          Công việc *:
                        </label>
                        <input
                          type="text"
                          value={task.taskName}
                          disabled={!isClassReady}
                          onChange={(e) =>
                            handleTaskFieldChange(task.slotIndex, "taskName", e.target.value)
                          }
                          placeholder="VD: 1. Lên ý tưởng & thiết kế bố cục sản phẩm"
                          className="w-full px-3 py-1.5 rounded-lg border border-slate-600/80 bg-slate-950/90 text-white text-xs sm:text-sm font-bold disabled:opacity-60"
                        />
                      </div>

                      <div className="md:col-span-2">
                        <label className="block text-[11px] font-bold mb-1">
                          Tỷ trọng (%) *:
                        </label>
                        <input
                          type="number"
                          min={1}
                          max={100}
                          value={task.weightPercent}
                          disabled={!isClassReady}
                          onChange={(e) =>
                            handleTaskFieldChange(
                              task.slotIndex,
                              "weightPercent",
                              Number(e.target.value)
                            )
                          }
                          className="w-full px-3 py-1.5 rounded-lg border border-slate-600/80 bg-slate-950/90 text-white text-xs sm:text-sm font-bold text-center disabled:opacity-60"
                        />
                      </div>

                      <div className="md:col-span-3">
                        <label className="block text-[11px] font-bold mb-1">
                          Deadline:
                        </label>
                        <input
                          type="date"
                          value={isDeadlineValid ? task.deadline : ""}
                          disabled={!isClassReady}
                          onChange={(e) =>
                            handleTaskFieldChange(task.slotIndex, "deadline", e.target.value)
                          }
                          className="w-full px-3 py-1.5 rounded-lg border border-slate-600/80 bg-slate-950/90 text-white text-xs sm:text-sm font-semibold disabled:opacity-60"
                        />
                      </div>

                      <div className="md:col-span-12">
                        <label className="block text-[11px] font-bold mb-1">
                          Mô tả công việc *:
                        </label>
                        <textarea
                          rows={2}
                          value={task.description}
                          disabled={!isClassReady}
                          onChange={(e) =>
                            handleTaskFieldChange(
                              task.slotIndex,
                              "description",
                              e.target.value
                            )
                          }
                          placeholder="Mô tả cụ thể các hạng mục học sinh cần làm trong giai đoạn này..."
                          className="w-full px-3 py-1.5 rounded-lg border border-slate-600/80 bg-slate-950/90 text-white text-xs leading-relaxed disabled:opacity-60"
                        />
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {/* Action Bar: Save Draft / Approve & Sync to Teaching */}
        <div className="pt-2.5 border-t border-slate-700/60 flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-3">
          <div className="text-xs text-slate-400">
            {verifiedAt ? (
              <span>
                Đã đồng bộ lúc:{" "}
                <strong className="text-white">
                  {new Date(verifiedAt).toLocaleString("vi-VN")}
                </strong>
              </span>
            ) : errorMessage ? (
              <span className="text-rose-400 font-semibold">
                Lỗi gần nhất: {errorMessage}
              </span>
            ) : (
              <span>
                Đang giao cho <strong className="text-white">{assignedStudentIds.length}/{students.length}</strong> học sinh • Hạn kết khóa: <strong className="text-white">{endDate || "chưa chọn"}</strong>
              </span>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            {isSavingDraft ? (
              <span
                data-testid="tp-draft-status-badge"
                className="mindx-dark-keep bg-blue-700 text-white text-xs font-bold px-2.5 py-0.5 rounded-full"
              >
                Đang lưu...
              </span>
            ) : hasUnsavedLocalEdits ? (
              <span
                data-testid="tp-draft-status-badge"
                className="mindx-dark-keep bg-amber-800 text-white text-xs font-bold px-2.5 py-0.5 rounded-full"
              >
                Chưa lưu
              </span>
            ) : (
              <span
                data-testid="tp-draft-status-badge"
                className="mindx-dark-keep bg-emerald-700 text-white text-xs font-bold px-2.5 py-0.5 rounded-full"
              >
                Đã lưu nháp
              </span>
            )}

            {hasUnsavedLocalEdits && Boolean(draftSaveError) && !isSavingDraft && (
              <button
                type="button"
                data-testid="tp-retry-save-draft-btn"
                onClick={handleSaveDraft}
                disabled={!isClassReady || isAnyMutationBusy}
                title={draftSaveError || "Thử lưu nháp lại"}
                className="neo-btn-yellow px-3 py-1.5 rounded-xl text-xs font-black disabled:opacity-60 flex items-center gap-1 cursor-pointer"
              >
                <span>🔄 Thử lưu lại</span>
              </button>
            )}

            {effectiveIsSubstituteClass && (
              <span
                data-testid="tp-readonly-role-notice"
                className="px-2.5 py-1 rounded-lg text-xs font-extrabold border border-amber-700 bg-amber-50 text-amber-950 dark:border-amber-400 dark:bg-[#291c0a] dark:text-[#fef3c7]"
              >
                {effectiveIsTransferredOutClass
                  ? "🔒 Lớp đã chuyển giao — chỉ xem, khóa ghi lên Teaching"
                  : "🔒 Lớp dạy thay — chỉ xem, khóa ghi lên Teaching"}
              </span>
            )}

            {canShowAutoProgressOption && (
              <label
                title={
                  currentMilestone.milestoneTaskCount >= 2
                    ? "Buổi 12–14 đã tự cập nhật 60/80/100% khi nộp SPCK"
                    : `Tự động đẩy tiến độ ${currentMilestone.targetPercent}% ngay sau khi tạo/cập nhật dự án`
                }
                className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl border-2 border-[#0f172a] dark:border-slate-400 bg-white dark:bg-[#0f172a] text-slate-900 dark:text-[#f1f5f9] text-xs font-extrabold cursor-pointer select-none"
              >
                <input
                  type="checkbox"
                  data-testid="tp-auto-sync-progress-checkbox"
                  checked={autoSyncSessionProgress}
                  disabled={!isClassReady || isAnyMutationBusy || effectiveIsSubstituteClass}
                  onChange={(e) => setAutoSyncSessionProgress(e.target.checked)}
                  className="w-3.5 h-3.5 accent-emerald-600 cursor-pointer"
                />
                <span>Kèm cập nhật tiến độ {currentMilestone.targetPercent}%</span>
              </label>
            )}

            {pendingProgressRetry &&
              pendingProgressRetry.classCode === activeClassCode && (
                <button
                  type="button"
                  data-testid="tp-retry-progress-only-btn"
                  onClick={handleRetryProgressOnly}
                  disabled={!isClassReady || isAnyMutationBusy || effectiveIsSubstituteClass}
                  title={pendingProgressRetry.error}
                  className="neo-btn-yellow px-3 py-2 rounded-xl text-xs sm:text-sm font-black disabled:opacity-60 flex items-center gap-1.5 cursor-pointer"
                >
                  {isUpdatingProgress ? (
                    <Loader2 className="w-4 h-4 animate-spin" />
                  ) : null}
                  <span>
                    🔄 Chỉ thử lại tiến độ {pendingProgressRetry.targetPercent}%
                  </span>
                </button>
              )}

            <button
              type="button"
              data-testid="tp-approve-sync-btn"
              onClick={handleApproveSyncAndProgress}
              disabled={!isClassReady || isAnyMutationBusy || effectiveIsSubstituteClass}
              className={
                hasMatchingPendingProgressRetry && !hasEditedProjectSinceSync
                  ? "border-2 border-[#0f172a] dark:border-slate-400 bg-white hover:bg-slate-100 dark:bg-[#1e293b] dark:hover:bg-slate-700 text-slate-900 dark:text-[#f1f5f9] px-3.5 py-2 rounded-xl text-xs sm:text-sm font-bold disabled:opacity-60 flex items-center gap-2 cursor-pointer transition"
                  : "neo-btn-emerald px-4 py-2 rounded-xl text-xs sm:text-sm font-black disabled:opacity-60 flex items-center gap-2 cursor-pointer mindx-dark-keep"
              }
            >
              {isSyncingTeaching || isUpdatingProgress ? (
                <Loader2 className="w-4 h-4 animate-spin" />
              ) : null}
              <span>
                {hasMatchingPendingProgressRetry && !hasEditedProjectSinceSync
                  ? "Gửi lại cả dự án"
                  : canShowAutoProgressOption && autoSyncSessionProgress
                  ? `🚀 Đẩy Teaching + ${currentMilestone.targetPercent}%`
                  : "🚀 Duyệt & Đẩy Teaching"}
              </span>
            </button>
          </div>
        </div>
      </section>

      {/* KHUNG 3: Báo cáo Tiến độ Học sinh & Cập nhật % Hàng loạt (Image 5 equivalent) */}
      <section className="mindx-card mindx-card-amber p-4 sm:p-5 rounded-2xl space-y-4">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3 border-b border-slate-700/50 pb-3">
          <div>
            <h2 className="text-base sm:text-lg font-bold">
              3. Báo Cáo Tiến Độ Học Sinh &amp; Cập Nhật Nhanh Trên Teaching
            </h2>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {!canUpdateRemoteProgress && (
              <span className="mindx-dark-keep px-3 py-1 rounded-full text-xs font-bold bg-amber-800 text-white">
                ⚠ Cần Duyệt &amp; Đẩy ở mục 2 trước
              </span>
            )}
          </div>
        </div>

        {/* 1-Click Current Session Milestone + Collapsible Advanced Section (S6.1) */}
        <div className="p-3.5 rounded-xl border border-slate-700/70 bg-slate-900/65 space-y-3">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="space-y-0.5">
              <div className="text-xs font-bold flex items-center gap-2">
                <span>⚡ Cập nhật 1 chạm theo buổi học hiện tại của lớp:</span>
                <span className="mindx-dark-keep bg-indigo-700 text-white px-2.5 py-0.5 rounded-full text-[11px] font-bold">
                  {currentMilestone.label}
                </span>
              </div>
              {isUpdatingProgress && (
                <span className="flex items-center gap-1 text-xs text-amber-400">
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  <span>Đang đồng bộ lên Teaching...</span>
                </span>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {hasMatchingPendingProgressRetry ? (
                <span
                  data-testid="tp-section3-pending-retry-status"
                  className="px-3 py-1.5 rounded-xl text-xs sm:text-sm font-extrabold border-2 border-amber-700 bg-amber-50 text-amber-950 dark:border-amber-400 dark:bg-[#291c0a] dark:text-[#fef3c7]"
                >
                  ⏳ Đang chờ thử lại tiến độ {pendingProgressRetry!.targetPercent}% ở Mục 2
                </span>
              ) : (
                <button
                  type="button"
                  data-testid="tp-section3-quick-milestone-btn"
                  disabled={
                    !isClassReady ||
                    !canUpdateRemoteProgress ||
                    isAnyMutationBusy ||
                    !currentMilestone.isKnownSession ||
                    effectiveIsSubstituteClass
                  }
                  onClick={() =>
                    handleBulkMilestoneUpdate(currentMilestone.milestoneTaskCount, {
                      isQuickButton: true,
                    })
                  }
                  className="mindx-dark-keep px-4 py-2 rounded-xl text-xs sm:text-sm font-extrabold bg-emerald-700 hover:bg-emerald-800 disabled:opacity-50 text-white flex items-center gap-2 cursor-pointer shadow-lg transition"
                >
                  {isUpdatingProgress ? (
                    <Loader2 className="w-4 h-4 animate-spin" />
                  ) : (
                    <Rocket className="w-4 h-4" />
                  )}
                  <span>{currentMilestone.buttonLabel}</span>
                </button>
              )}

              <button
                type="button"
                onClick={() => setIsAdvancedOpen((prev) => !prev)}
                className="mindx-dark-keep px-3 py-2 rounded-xl text-xs font-bold bg-slate-700 hover:bg-slate-800 mindx-dark-btn text-white flex items-center gap-1.5 cursor-pointer transition"
              >
                {isAdvancedOpen ? (
                  <>
                    <ChevronUp className="w-3.5 h-3.5" />
                    <span>Ẩn Nâng cao</span>
                  </>
                ) : (
                  <>
                    <ChevronDown className="w-3.5 h-3.5" />
                    <span>Nâng cao</span>
                  </>
                )}
              </button>
            </div>
          </div>

          {isAdvancedOpen && (
            <div className="pt-3 border-t border-slate-700/60 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs font-bold text-slate-300">
                  Chọn mốc tiến độ thủ công hoặc lấy lại ngày từ LMS:
                </span>
                <button
                  type="button"
                  onClick={handleFetchDatesFromLms}
                  disabled={!isClassReady || isAnyMutationBusy}
                  className="mindx-dark-keep px-3 py-1.5 rounded-lg text-xs font-bold bg-emerald-700 hover:bg-emerald-800 disabled:opacity-60 text-white flex items-center gap-1.5 cursor-pointer transition"
                >
                  {isFetchingLmsDates ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Calendar className="w-3.5 h-3.5" />
                  )}
                  <span>Lấy ngày chuẩn từ LMS</span>
                </button>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={!isClassReady || !canUpdateRemoteProgress || isAnyMutationBusy || effectiveIsSubstituteClass}
                  onClick={() => handleBulkMilestoneUpdate(1)}
                  className="mindx-dark-keep px-3 py-1.5 rounded-lg text-xs font-bold bg-blue-700 hover:bg-blue-800 disabled:opacity-50 text-white cursor-pointer transition"
                >
                  Xong Việc 1 (20%)
                </button>
                <button
                  type="button"
                  disabled={!isClassReady || !canUpdateRemoteProgress || isAnyMutationBusy || effectiveIsSubstituteClass}
                  onClick={() => handleBulkMilestoneUpdate(2)}
                  className="mindx-dark-keep px-3 py-1.5 rounded-lg text-xs font-bold bg-blue-700 hover:bg-blue-800 disabled:opacity-50 text-white cursor-pointer transition"
                >
                  Xong Việc 1–2 (40%)
                </button>
                <button
                  type="button"
                  disabled={!isClassReady || !canUpdateRemoteProgress || isAnyMutationBusy || effectiveIsSubstituteClass}
                  onClick={() => handleBulkMilestoneUpdate(3)}
                  className="mindx-dark-keep px-3 py-1.5 rounded-lg text-xs font-bold bg-indigo-700 hover:bg-indigo-800 disabled:opacity-50 text-white cursor-pointer transition"
                >
                  Xong Việc 1–3 (60% • Buổi 12)
                </button>
                <button
                  type="button"
                  disabled={!isClassReady || !canUpdateRemoteProgress || isAnyMutationBusy || effectiveIsSubstituteClass}
                  onClick={() => handleBulkMilestoneUpdate(4)}
                  className="mindx-dark-keep px-3 py-1.5 rounded-lg text-xs font-bold bg-indigo-700 hover:bg-indigo-800 disabled:opacity-50 text-white cursor-pointer transition"
                >
                  Xong Việc 1–4 (80% • Buổi 13)
                </button>
                <button
                  type="button"
                  disabled={!isClassReady || !canUpdateRemoteProgress || isAnyMutationBusy || effectiveIsSubstituteClass}
                  onClick={() => handleBulkMilestoneUpdate(5)}
                  className="mindx-dark-keep px-3.5 py-1.5 rounded-lg text-xs font-extrabold bg-emerald-700 hover:bg-emerald-800 disabled:opacity-50 text-white cursor-pointer transition"
                >
                  🏆 Hoàn thành 100% cả {validRemoteTaskCount} việc (Buổi 14)
                </button>
                <button
                  type="button"
                  disabled={!isClassReady || !canUpdateRemoteProgress || isAnyMutationBusy || effectiveIsSubstituteClass}
                  onClick={() => handleBulkMilestoneUpdate(0)}
                  className="mindx-dark-keep px-3 py-1.5 rounded-lg text-xs font-bold bg-slate-700 hover:bg-slate-800 mindx-dark-btn disabled:opacity-50 text-white cursor-pointer transition"
                >
                  Đặt lại 0%
                </button>
              </div>
            </div>
          )}
        </div>

        {/* Student Overall Progress Summary Table */}
        <div className="overflow-x-auto rounded-xl border border-slate-700/70">
          <table className="w-full text-left border-collapse text-xs">
            <thead className="mindx-thead">
              <tr>
                <th className="px-3 py-2.5 font-bold">#</th>
                <th className="px-3 py-2.5 font-bold">Học sinh</th>
                <th className="px-3 py-2.5 font-bold">Số việc hoàn thành</th>
                <th className="px-3 py-2.5 font-bold">Tiến độ tổng dự án</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/70">
              {studentOverallProgressList.length > 0 ? (
                studentOverallProgressList.map((stu, idx) => (
                  <tr key={stu.id} className="hover:bg-slate-800/30">
                    <td className="px-3 py-2 font-mono">{idx + 1}</td>
                    <td className="px-3 py-2 font-bold">{stu.studentName}</td>
                    <td className="px-3 py-2">
                      <span className="mindx-dark-keep bg-blue-700 text-white px-2 py-0.5 rounded-full text-[11px] font-bold">
                        {stu.completedTasks}/{validRemoteTaskCount} công việc
                      </span>
                    </td>
                    <td className="px-3 py-2 w-64">
                      <div className="flex items-center gap-2">
                        <div className="flex-1 h-2.5 rounded-full bg-slate-800 overflow-hidden">
                          <div
                            className="h-full bg-emerald-500 transition-all"
                            style={{ width: `${stu.overallPercent}%` }}
                          />
                        </div>
                        <span className="font-mono font-bold w-10 text-right">
                          {stu.overallPercent}%
                        </span>
                      </div>
                    </td>
                  </tr>
                ))
              ) : (
                <tr>
                  <td colSpan={4} className="px-3 py-4 text-center text-slate-400">
                    Chưa có học sinh trong lớp này.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>

        {/* Detailed Per-Task & Per-Student Sliders (inside Advanced section — S6.1) */}
        {isAdvancedOpen && canUpdateRemoteProgress && students.length > 0 && (
          <div className="space-y-3 pt-2">
            <h3 className="text-sm font-bold">
              Bảng chi tiết từng phần công việc &amp; thanh kéo % từng học sinh:
            </h3>
            <div className="grid grid-cols-1 gap-3">
              {validRemoteTasks.map((task) => {
                const remoteId = Number(task.taskId);
                return (
                  <div
                    key={task.slotIndex}
                    className="p-3.5 rounded-xl border border-slate-700/80 bg-slate-900/75 space-y-2.5"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 pb-2">
                      <div>
                        <span className="font-bold text-xs sm:text-sm">
                          {task.taskName}
                        </span>
                        <span className="ml-2 text-xs text-slate-400">
                          (Tỷ trọng: {task.weightPercent}% • Hạn: {task.deadline})
                        </span>
                      </div>
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          disabled={!isClassReady || isAnyMutationBusy}
                          onClick={() => handleUpdateSingleTaskAllStudents(remoteId, 100)}
                          className="mindx-dark-keep px-2.5 py-1 rounded-lg text-[11px] font-bold bg-emerald-700 hover:bg-emerald-800 disabled:opacity-50 text-white cursor-pointer"
                        >
                          ✓ Cả lớp Xong 100%
                        </button>
                        <button
                          type="button"
                          disabled={!isClassReady || isAnyMutationBusy}
                          onClick={() => handleUpdateSingleTaskAllStudents(remoteId, 0)}
                          className="mindx-dark-keep px-2.5 py-1 rounded-lg text-[11px] font-bold bg-slate-700 hover:bg-slate-800 mindx-dark-btn disabled:opacity-50 text-white cursor-pointer"
                        >
                          0%
                        </button>
                      </div>
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2.5">
                      {students.map((stu) => {
                        const cellKey = `${remoteId}_${stu.id}`;
                        const pct = Number(progressMap[cellKey] ?? 0);
                        const isDone = pct >= 100;
                        return (
                          <div
                            key={stu.id}
                            className="p-2.5 rounded-lg border border-slate-700/70 bg-slate-950/60 flex flex-col justify-between gap-1.5"
                          >
                            <div className="flex items-center justify-between gap-1 text-xs">
                              <span className="font-bold truncate" title={stu.studentName}>
                                {stu.studentName}
                              </span>
                              <span
                                className={`font-mono font-bold text-[11px] px-1.5 py-0.5 rounded mindx-dark-keep ${
                                  isDone
                                    ? "bg-emerald-700 text-white"
                                    : pct > 0
                                    ? "bg-blue-700 text-white"
                                    : "bg-slate-700 text-white"
                                }`}
                              >
                                {pct}%
                              </span>
                            </div>

                            <div className="flex items-center gap-2">
                              <input
                                type="range"
                                min={0}
                                max={100}
                                step={10}
                                value={pct}
                                disabled={!isClassReady || isAnyMutationBusy}
                                onChange={(e) =>
                                  handleUpdateSingleCellProgress(
                                    remoteId,
                                    stu.id,
                                    Number(e.target.value)
                                  )
                                }
                                className="flex-1 accent-emerald-500 cursor-pointer"
                              />
                              <label className="flex items-center gap-1 text-[11px] font-semibold cursor-pointer shrink-0">
                                <input
                                  type="checkbox"
                                  checked={isDone}
                                  disabled={!isClassReady || isAnyMutationBusy}
                                  onChange={(e) =>
                                    handleUpdateSingleCellProgress(
                                      remoteId,
                                      stu.id,
                                      e.target.checked ? 100 : 0
                                    )
                                  }
                                  className="accent-emerald-500"
                                />
                                <span>Xong</span>
                              </label>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </section>
    </div>
  );
}
