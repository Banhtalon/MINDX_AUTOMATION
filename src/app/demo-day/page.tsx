"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  readSavedClassCode,
  writeSavedClassCode,
  type ClassPickerOption,
} from "@/components/class-picker";
import {
  DemoCodeViewerModal,
  DemoPptxViewerModal,
  DemoPrepView,
  DemoRoboticsGalleryModal,
  DemoSpinWheelModal,
  DemoStageView,
  DemoTopBar,
  type DemoMode,
  type DemoPortalQuickStatus,
  type DemoPreflightReport,
  type DemoStatusPill,
} from "@/components/demo-day";
import {
  normalizeOnlineSlidePresentationUrl,
  type DemoDayClassStateResponse,
  type DemoDayStudentItem,
  type DemoProjectCodePayload,
  type PptxViewerPayload,
} from "@/lib/demo-day/demo-day-helpers";

interface CodeModalState {
  isOpen: boolean;
  studentId: string;
  studentName: string;
  projectTitle: string;
  payload: DemoProjectCodePayload | null;
  loading: boolean;
  error: string | null;
}

interface PptxModalState {
  isOpen: boolean;
  studentName: string;
  projectTitle: string;
  payload: PptxViewerPayload | null;
  loading: boolean;
  error: string | null;
}

interface GalleryModalState {
  isOpen: boolean;
  studentName: string;
  projectTitle: string;
  images: string[];
}

function formatBatchErrorItems(rawErrors: unknown): string[] {
  if (!Array.isArray(rawErrors)) return [];
  const formatted: string[] = [];
  for (const item of rawErrors) {
    if (typeof item === "string") {
      const trimmed = item.trim();
      if (trimmed) formatted.push(trimmed);
    } else if (item && typeof item === "object") {
      const rec = item as {
        fullName?: unknown;
        studentId?: unknown;
        error?: unknown;
      };
      const who = String(rec.fullName || rec.studentId || "").trim();
      const errText = String(rec.error || "").trim();
      if (who && errText) formatted.push(`${who}: ${errText}`);
      else if (errText) formatted.push(errText);
      else if (who) formatted.push(who);
    }
  }
  return formatted;
}

export default function DemoDayPage() {
  const [data, setData] = useState<DemoDayClassStateResponse | null>(null);
  const [mode, setMode] = useState<DemoMode>("stage");
  const [isLoading, setIsLoading] = useState(true);
  const [isAutoSyncing, setIsAutoSyncing] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [preppingGm, setPreppingGm] = useState(false);
  const [launchingAction, setLaunchingAction] = useState<string | null>(null);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [statusPill, setStatusPill] = useState<DemoStatusPill | null>(null);

  // Wave 2 modals & pre-flight state
  const [wheelOpen, setWheelOpen] = useState(false);
  const [pptxModal, setPptxModal] = useState<PptxModalState>({
    isOpen: false,
    studentName: "",
    projectTitle: "",
    payload: null,
    loading: false,
    error: null,
  });
  const [galleryModal, setGalleryModal] = useState<GalleryModalState>({
    isOpen: false,
    studentName: "",
    projectTitle: "",
    images: [],
  });
  const [codeModal, setCodeModal] = useState<CodeModalState>({
    isOpen: false,
    studentId: "",
    studentName: "",
    projectTitle: "",
    payload: null,
    loading: false,
    error: null,
  });
  const [openingCodeTool, setOpeningCodeTool] = useState<string | null>(null);
  const [portalStatus, setPortalStatus] = useState<DemoPortalQuickStatus | null>(null);
  const [portalBusy, setPortalBusy] = useState(false);
  const [refreshingStudentId, setRefreshingStudentId] = useState<string | null>(null);
  const [preflightReport, setPreflightReport] =
    useState<DemoPreflightReport | null>(null);
  const [preflightBusy, setPreflightBusy] = useState<
    "check" | "prep" | "install" | null
  >(null);
  const [preflightOpen, setPreflightOpen] = useState(false);
  const [isPreflightReportStale, setIsPreflightReportStale] = useState(false);

  const loadSeqRef = useRef(0);
  const codeReqSeqRef = useRef(0);
  const codeToolSeqRef = useRef(0);
  const quickRefreshSeqRef = useRef(0);
  const preflightSeqRef = useRef(0);
  const prepGmSeqRef = useRef(0);
  const portalSeqRef = useRef(0);
  const saveSeqRef = useRef(0);
  const launchSeqRef = useRef(0);
  const activeClassIdRef = useRef<string>("");
  const dataRef = useRef<DemoDayClassStateResponse | null>(null);
  const preflightReportRef = useRef<DemoPreflightReport | null>(null);
  const lastPortalSubSigRef = useRef<string>("");
  const autoSyncedClassesRef = useRef<Set<string>>(new Set());
  const pillTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    dataRef.current = data;
  }, [data]);

  useEffect(() => {
    preflightReportRef.current = preflightReport;
  }, [preflightReport]);

  const restoreDisplayedClassRef = useCallback(() => {
    activeClassIdRef.current = String(dataRef.current?.classId || "")
      .trim()
      .toUpperCase();
  }, []);

  const clearStatusPill = useCallback(() => {
    if (pillTimerRef.current) {
      clearTimeout(pillTimerRef.current);
      pillTimerRef.current = null;
    }
    setStatusPill(null);
  }, []);

  const showPill = useCallback(
    (text: string, tone: DemoStatusPill["tone"] = "success") => {
      setStatusPill({ text, tone });
      if (pillTimerRef.current) {
        clearTimeout(pillTimerRef.current);
      }
      pillTimerRef.current = setTimeout(() => {
        pillTimerRef.current = null;
        setStatusPill(null);
      }, 2800);
    },
    []
  );

  useEffect(() => {
    return () => {
      if (pillTimerRef.current) {
        clearTimeout(pillTimerRef.current);
      }
    };
  }, []);

  const loadState = useCallback(
    async (
      requestedClassId?: string,
      allowFallbackToDefault = false,
      allowSyncOnNotFound = false
    ) => {
      const reqId = ++loadSeqRef.current;
      const normalizedReq = String(requestedClassId || "")
        .trim()
        .toUpperCase();
      setIsLoading(true);
      setErrorBanner(null);
      try {
        const qs = new URLSearchParams();
        if (requestedClassId !== undefined) qs.set("classId", requestedClassId);
        const querySuffix = qs.toString();
        const res = await fetch(
          querySuffix ? `/api/demo-day/state?${querySuffix}` : "/api/demo-day/state"
        );
        const json = await res.json().catch(() => null);
        if (
          reqId !== loadSeqRef.current ||
          (normalizedReq &&
            activeClassIdRef.current &&
            activeClassIdRef.current !== normalizedReq)
        ) {
          return;
        }
        if (
          res.status === 404 &&
          allowSyncOnNotFound &&
          normalizedReq &&
          !autoSyncedClassesRef.current.has(normalizedReq)
        ) {
          autoSyncedClassesRef.current.add(normalizedReq);
          setIsAutoSyncing(true);
          showPill("🔄 Đang tải lớp từ LMS...", "primary");
          try {
            const syncRes = await fetch("/api/classes/substitute", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                action: "ensure_synced",
                classCode: normalizedReq,
              }),
            });
            const syncJson = await syncRes.json().catch(() => null);
            if (reqId !== loadSeqRef.current) return;
            if (syncRes.ok && syncJson?.success) {
              setIsAutoSyncing(false);
              await loadState(normalizedReq, false, false);
              return;
            }
            restoreDisplayedClassRef();
            setErrorBanner(
              syncJson?.error ||
                json?.error ||
                `Không tìm thấy hoặc không thể đồng bộ lớp ${normalizedReq} từ LMS.`
            );
            return;
          } finally {
            if (reqId === loadSeqRef.current) {
              setIsAutoSyncing(false);
            }
          }
        }
        if (
          (res.status === 404 || res.status === 400) &&
          allowFallbackToDefault &&
          requestedClassId !== undefined
        ) {
          void loadState(undefined, false, false);
          return;
        }
        if (!res.ok || !json?.success || !json?.data) {
          restoreDisplayedClassRef();
          const rawErr =
            json?.error ||
            (res.status >= 500
              ? `Máy chủ lỗi (HTTP ${res.status}) khi tải dữ liệu lớp Thi Demo.`
              : "Không thể tải dữ liệu lớp Thi Demo.");
          const errStr = String(rawErr);
          setErrorBanner(
            normalizedReq && !errStr.toUpperCase().includes(normalizedReq)
              ? `Không thể chuyển sang lớp ${normalizedReq}: ${errStr}`
              : errStr
          );
          return;
        }
        const loadedData = json.data as DemoDayClassStateResponse;
        dataRef.current = loadedData;
        setData(loadedData);
        const resolvedCode = String(loadedData.classId || "")
          .trim()
          .toUpperCase();
        activeClassIdRef.current = resolvedCode;
        if (resolvedCode) {
          writeSavedClassCode(resolvedCode);
        }
        if (
          resolvedCode &&
          loadedData.needsSync &&
          !autoSyncedClassesRef.current.has(resolvedCode)
        ) {
          autoSyncedClassesRef.current.add(resolvedCode);
          setIsAutoSyncing(true);
          showPill("🔄 Đang tải lớp từ LMS...", "primary");
          try {
            const syncRes = await fetch("/api/classes/substitute", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                action: "ensure_synced",
                classCode: resolvedCode,
              }),
            });
            const syncJson = await syncRes.json().catch(() => null);
            if (reqId !== loadSeqRef.current) return;
            if (syncRes.ok && syncJson?.success) {
              if (!syncJson.alreadySynced || (syncJson.studentsCount ?? 0) > 0) {
                setIsAutoSyncing(false);
                await loadState(resolvedCode, false, false);
                if (activeClassIdRef.current === resolvedCode) {
                  showPill("✓ Đã đồng bộ lớp", "success");
                }
                return;
              }
            } else if (syncJson?.error) {
              setErrorBanner(
                `Không thể tự động đồng bộ lớp ${resolvedCode}: ${syncJson.error}`
              );
            }
          } catch (syncErr: unknown) {
            if (reqId === loadSeqRef.current) {
              setErrorBanner(
                syncErr instanceof Error
                  ? syncErr.message
                  : `Lỗi kết nối khi tự động đồng bộ lớp ${resolvedCode}.`
              );
            }
          } finally {
            if (reqId === loadSeqRef.current) {
              setIsAutoSyncing(false);
            }
          }
        }
      } catch (err: unknown) {
        if (reqId !== loadSeqRef.current) return;
        restoreDisplayedClassRef();
        const errMsg =
          err instanceof Error ? err.message : "Lỗi kết nối máy chủ.";
        setErrorBanner(
          normalizedReq && !errMsg.toUpperCase().includes(normalizedReq)
            ? `Không thể chuyển sang lớp ${normalizedReq}: ${errMsg}`
            : errMsg
        );
      } finally {
        if (reqId === loadSeqRef.current) {
          setIsLoading(false);
        }
      }
    },
    [restoreDisplayedClassRef, showPill]
  );

  useEffect(() => {
    let hasUrlClassParam = false;
    let urlClass = "";
    try {
      const params = new URLSearchParams(window.location.search);
      hasUrlClassParam = params.has("classId");
      urlClass = String(params.get("classId") || "")
        .trim()
        .toUpperCase();
    } catch {
      hasUrlClassParam = false;
      urlClass = "";
    }
    if (hasUrlClassParam) {
      void loadState(urlClass, false);
      return;
    }
    const savedClass = readSavedClassCode();
    void loadState(savedClass || undefined, Boolean(savedClass));
  }, [loadState]);

  const persistSave = useCallback(
    async (
      payload: Record<string, unknown>,
      successPillText?: string,
      successTone: DemoStatusPill["tone"] = "success"
    ): Promise<boolean> => {
      const targetClassId = String(data?.classId || "").trim().toUpperCase();
      if (!targetClassId) return false;
      if (activeClassIdRef.current && activeClassIdRef.current !== targetClassId) {
        return false;
      }
      activeClassIdRef.current = targetClassId;
      const reqSeq = ++saveSeqRef.current;
      const isStillCurrent = () =>
        reqSeq === saveSeqRef.current && activeClassIdRef.current === targetClassId;

      setIsSaving(true);
      setErrorBanner(null);
      try {
        const res = await fetch("/api/demo-day/save", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            classId: targetClassId,
            ...(data && data.rowVer > 0 ? { expectedRowVer: data.rowVer } : {}),
            ...payload,
          }),
        });
        const json = await res.json().catch(() => null);
        if (!isStillCurrent()) return false;
        if (json?.data) {
          const savedData = json.data as DemoDayClassStateResponse;
          dataRef.current = savedData;
          setData(savedData);
        }
        if (res.status === 409 || json?.staleIgnored) {
          showPill("⚠️ Đã tải lại thứ tự mới", "warning");
          return false;
        }
        if (!res.ok || !json?.success) {
          setErrorBanner(json?.error || "Không lưu được thay đổi.");
          showPill("✕ Lỗi lưu", "error");
          return false;
        }
        if (successPillText) {
          showPill(successPillText, successTone);
        }
        return true;
      } catch (err: unknown) {
        if (!isStillCurrent()) return false;
        setErrorBanner(
          err instanceof Error ? err.message : "Lỗi kết nối khi lưu."
        );
        return false;
      } finally {
        if (isStillCurrent()) {
          setIsSaving(false);
        }
      }
    },
    [data, showPill]
  );

  const callStopProcesses = useCallback(async () => {
    try {
      const res = await fetch("/api/demo-day/launch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "STOP_PROCESSES" }),
      });
      const json = await res.json();
      if (res.ok && json?.success) {
        setData((prev) =>
          prev
            ? {
                ...prev,
                activeProcessCount: Number(json.activeProcessCount || 0),
              }
            : prev
        );
      }
    } catch {
      // Ignore background cleanup errors
    }
  }, []);

  const openExternalTab = useCallback((url: string) => {
    try {
      window.open(url, "_blank", "noopener,noreferrer");
    } catch {
      // Ignore popup error in restricted environments
    }
  }, []);

  const handleClassChange = useCallback(
    async (nextClassId: string) => {
      const normalizedNext = String(nextClassId || "").trim().toUpperCase();
      if (!normalizedNext) return;

      // Immediately invalidate all in-flight class-scoped async requests
      loadSeqRef.current += 1;
      quickRefreshSeqRef.current += 1;
      preflightSeqRef.current += 1;
      prepGmSeqRef.current += 1;
      portalSeqRef.current += 1;
      saveSeqRef.current += 1;
      launchSeqRef.current += 1;
      codeReqSeqRef.current += 1;
      codeToolSeqRef.current += 1;

      activeClassIdRef.current = normalizedNext;
      lastPortalSubSigRef.current = "";

      setWheelOpen(false);
      setPptxModal((prev) => ({ ...prev, isOpen: false }));
      setGalleryModal((prev) => ({ ...prev, isOpen: false }));
      setCodeModal((prev) => ({ ...prev, isOpen: false }));
      preflightReportRef.current = null;
      setPreflightReport(null);
      setPreflightOpen(false);
      setIsPreflightReportStale(false);
      setPreflightBusy(null);
      setPreppingGm(false);
      setRefreshingStudentId(null);
      setPortalStatus(null);
      setPortalBusy(false);
      setIsAutoSyncing(false);
      setIsSaving(false);
      setLaunchingAction(null);
      setOpeningCodeTool(null);
      setErrorBanner(null);
      clearStatusPill();

      if ((data?.activeProcessCount || 0) > 0) {
        await callStopProcesses();
        if (activeClassIdRef.current !== normalizedNext) return;
      }
      await loadState(normalizedNext, false, true);
    },
    [callStopProcesses, clearStatusPill, data?.activeProcessCount, loadState]
  );

  const handleClassesRefreshed = useCallback(
    (nextClasses: ClassPickerOption[]) => {
      setData((prev) =>
        prev
          ? {
              ...prev,
              runningClasses: nextClasses.map((c) => ({
                classId: String(c.classId || c.classCode || ""),
                classCode: String(c.classCode || c.classId || ""),
                className: String(c.className || c.classCode || ""),
                courseName: c.courseName,
                status: c.status,
                currentSessionNumber: c.currentSessionNumber,
                maxSessionNumber: c.maxSessionNumber,
                isSubstitute: Boolean(c.isSubstitute),
                substituteMainTeacher: c.substituteMainTeacher || "",
                substituteSessions: Array.isArray(c.substituteSessions)
                  ? c.substituteSessions
                  : [],
                needsSync: Boolean(c.needsSync),
              })),
            }
          : prev
      );
    },
    []
  );

  const handleShuffle = useCallback(async () => {
    if (!data?.classId || data.students.length === 0) return;
    if (data.activeProcessCount > 0) {
      await callStopProcesses();
    }
    await persistSave(
      { shuffleRandom: true },
      "✓ Đã bốc thăm",
      "primary"
    );
  }, [callStopProcesses, data, persistSave]);

  const handleApplyWheelOrder = useCallback(
    async (orderedPresentIds: string[], startStudentId?: string) => {
      if (!data?.classId || orderedPresentIds.length === 0) return;
      if (data.activeProcessCount > 0) {
        await callStopProcesses();
      }
      const presentSet = new Set(orderedPresentIds);
      const excludedTailIds = data.students
        .filter((s) => !presentSet.has(s.studentId))
        .map((s) => s.studentId);
      const fullOrder = [...orderedPresentIds, ...excludedTailIds];
      const nextCurrent = startStudentId || orderedPresentIds[0];

      await persistSave(
        {
          order: fullOrder,
          currentStudentId: nextCurrent,
        },
        "✓ Đã lưu thứ tự",
        "success"
      );
    },
    [callStopProcesses, data, persistSave]
  );

  const handleSelectStudent = useCallback(
    async (studentId: string) => {
      if (!data || !studentId || studentId === data.currentStudentId) return;
      if (data.activeProcessCount > 0) {
        await callStopProcesses();
      }
      const idx = data.students.findIndex((s) => s.studentId === studentId);
      await persistSave(
        { currentStudentId: studentId },
        idx >= 0 ? `✓ Lượt ${idx + 1}` : undefined,
        "primary"
      );
    },
    [callStopProcesses, data, persistSave]
  );

  const handlePrev = useCallback(async () => {
    if (!data || data.students.length === 0) return;
    const idx = data.students.findIndex(
      (s) => s.studentId === data.currentStudentId
    );
    if (idx <= 0) return;
    if (data.activeProcessCount > 0) {
      await callStopProcesses();
    }
    const prevStu = data.students[idx - 1];
    await persistSave(
      { currentStudentId: prevStu.studentId },
      `✓ Lượt ${idx}`,
      "primary"
    );
  }, [callStopProcesses, data, persistSave]);

  const handleNext = useCallback(async () => {
    if (!data || data.students.length === 0) return;
    const idx = Math.max(
      0,
      data.students.findIndex((s) => s.studentId === data.currentStudentId)
    );
    const currentStu = data.students[idx];
    if (!currentStu) return;

    if (data.activeProcessCount > 0) {
      await callStopProcesses();
    }

    const nextCompleted = Array.from(
      new Set([...(data.completedStudentIds || []), currentStu.studentId])
    );

    if (idx < data.students.length - 1) {
      const nextStu = data.students[idx + 1];
      await persistSave(
        {
          currentStudentId: nextStu.studentId,
          completedStudentIds: nextCompleted,
        },
        `✓ Lượt ${idx + 2}`,
        "success"
      );
    } else {
      await persistSave(
        {
          completedStudentIds: nextCompleted,
        },
        "✓ Hoàn tất",
        "success"
      );
    }
  }, [callStopProcesses, data, persistSave]);

  const handleOpenSlide = useCallback(
    async (student: DemoDayStudentItem) => {
      const targetClassId = String(data?.classId || "").trim().toUpperCase();
      if (!targetClassId || student.slide.kind === "MISSING") return;
      if (activeClassIdRef.current && activeClassIdRef.current !== targetClassId) {
        return;
      }
      activeClassIdRef.current = targetClassId;
      setErrorBanner(null);

      // Direct local PDF preview URL when already staged
      if (student.slidePreviewUrl) {
        openExternalTab(student.slidePreviewUrl);
        showPill("✓ Đã mở Slide PDF", "success");
        return;
      }

      // Online presentation URL (Google Slides auto-normalized to /present)
      if (student.slide.url) {
        const presentUrl = normalizeOnlineSlidePresentationUrl(student.slide.url);
        openExternalTab(presentUrl || student.slide.url);
        showPill("✓ Đã mở Slide", "success");
        return;
      }

      const reqSeq = ++launchSeqRef.current;
      const isStillCurrent = () =>
        reqSeq === launchSeqRef.current && activeClassIdRef.current === targetClassId;

      setLaunchingAction("SLIDE");
      try {
        const res = await fetch("/api/demo-day/launch", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "OPEN_SLIDE",
            classId: targetClassId,
            studentId: student.studentId,
            relPath: student.slide.relPath,
          }),
        });
        const json = await res.json().catch(() => null);
        if (!isStillCurrent()) return;
        if (!res.ok || !json?.success) {
          setErrorBanner(json?.error || "Không thể mở Slide.");
          showPill("✕ Lỗi mở Slide", "error");
          return;
        }

        if (json.useBuiltinPptxViewer) {
          if (json.payload) {
            setPptxModal({
              isOpen: true,
              studentName: student.fullName,
              projectTitle: student.projectTitle,
              payload: json.payload as PptxViewerPayload,
              loading: false,
              error: null,
            });
            showPill("✓ Đã mở trình chiếu Slide", "success");
            return;
          }

          // Fallback fetch via GET_PPTX_SLIDES when payload is loaded lazily
          setPptxModal({
            isOpen: true,
            studentName: student.fullName,
            projectTitle: student.projectTitle,
            payload: null,
            loading: true,
            error: null,
          });
          try {
            const slideRes = await fetch("/api/demo-day/launch", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                action: "GET_PPTX_SLIDES",
                classId: targetClassId,
                studentId: student.studentId,
                relPath: student.slide.relPath,
              }),
            });
            const slideJson = await slideRes.json().catch(() => null);
            if (!isStillCurrent()) return;
            if (!slideRes.ok || !slideJson?.success || !slideJson?.payload) {
              setPptxModal((prev) => ({
                ...prev,
                loading: false,
                error: slideJson?.error || "Không đọc được nội dung Slide.",
              }));
              return;
            }
            setPptxModal((prev) => ({
              ...prev,
              payload: slideJson.payload as PptxViewerPayload,
              loading: false,
              error: null,
            }));
          } catch (slideErr: unknown) {
            if (!isStillCurrent()) return;
            setPptxModal((prev) => ({
              ...prev,
              loading: false,
              error:
                slideErr instanceof Error
                  ? slideErr.message
                  : "Lỗi kết nối khi tải Slide.",
            }));
          }
          return;
        }

        if (json.openUrl) {
          openExternalTab(json.openUrl);
        }
        showPill(json.message || "✓ Đã mở Slide", "success");
      } catch (err: unknown) {
        if (!isStillCurrent()) return;
        setErrorBanner(
          err instanceof Error ? err.message : "Lỗi kết nối khi mở Slide."
        );
      } finally {
        if (isStillCurrent()) {
          setLaunchingAction(null);
        }
      }
    },
    [data?.classId, openExternalTab, showPill]
  );

  const handleOpenGallery = useCallback(
    (student: DemoDayStudentItem) => {
      const images = student.galleryImages || [];
      if (images.length === 0) {
        showPill("⚠️ Chưa có ảnh Robot", "warning");
        return;
      }
      setGalleryModal({
        isOpen: true,
        studentName: student.fullName,
        projectTitle: student.projectTitle,
        images,
      });
    },
    [showPill]
  );

  const handleOpenCode = useCallback(
    async (student: DemoDayStudentItem) => {
      const targetClassId = String(data?.classId || "").trim().toUpperCase();
      if (!targetClassId) return;
      if (activeClassIdRef.current && activeClassIdRef.current !== targetClassId) {
        return;
      }
      activeClassIdRef.current = targetClassId;
      const reqSeq = ++codeReqSeqRef.current;
      const isStillCurrent = () =>
        reqSeq === codeReqSeqRef.current && activeClassIdRef.current === targetClassId;

      setErrorBanner(null);
      setLaunchingAction("CODE");
      setCodeModal({
        isOpen: true,
        studentId: student.studentId,
        studentName: student.fullName,
        projectTitle: student.projectTitle,
        payload: null,
        loading: true,
        error: null,
      });
      try {
        const res = await fetch("/api/demo-day/launch", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "GET_PROJECT_CODE",
            classId: targetClassId,
            studentId: student.studentId,
          }),
        });
        const json = await res.json().catch(() => null);
        if (!isStillCurrent()) return;
        if (!res.ok || !json?.success || !json?.payload) {
          setCodeModal((prev) => ({
            ...prev,
            loading: false,
            error: json?.error || "Không thể đọc mã nguồn dự án.",
          }));
          return;
        }
        setCodeModal((prev) => ({
          ...prev,
          loading: false,
          error: null,
          payload: json.payload as DemoProjectCodePayload,
        }));
      } catch (err: unknown) {
        if (!isStillCurrent()) return;
        setCodeModal((prev) => ({
          ...prev,
          loading: false,
          error:
            err instanceof Error ? err.message : "Lỗi kết nối khi đọc mã nguồn.",
        }));
      } finally {
        if (isStillCurrent()) {
          setLaunchingAction(null);
        }
      }
    },
    [data?.classId]
  );

  const handleOpenExternalCodeTool = useCallback(
    async (
      toolKey: "VSCODE" | "GM_IDE" | "FOLDER",
      action: "OPEN_CODE_VSCODE" | "LAUNCH_GAMEMAKER_IDE" | "OPEN_STUDENT_FOLDER"
    ) => {
      const targetClassId = String(data?.classId || "").trim().toUpperCase();
      if (!targetClassId || !codeModal.studentId) return;
      if (activeClassIdRef.current && activeClassIdRef.current !== targetClassId) {
        return;
      }
      activeClassIdRef.current = targetClassId;
      const reqSeq = ++codeToolSeqRef.current;
      const isStillCurrent = () =>
        reqSeq === codeToolSeqRef.current && activeClassIdRef.current === targetClassId;

      setOpeningCodeTool(toolKey);
      setErrorBanner(null);
      try {
        const res = await fetch("/api/demo-day/launch", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action,
            classId: targetClassId,
            studentId: codeModal.studentId,
          }),
        });
        const json = await res.json().catch(() => null);
        if (!isStillCurrent()) return;
        if (!res.ok || !json?.success) {
          setErrorBanner(json?.error || "Không thể mở công cụ xem code.");
          showPill("✕ Lỗi mở công cụ", "error");
          return;
        }
        showPill(json.message || "✓ Đã mở", "success");
      } catch (err: unknown) {
        if (!isStillCurrent()) return;
        setErrorBanner(
          err instanceof Error ? err.message : "Lỗi kết nối khi mở công cụ xem code."
        );
      } finally {
        if (isStillCurrent()) {
          setOpeningCodeTool(null);
        }
      }
    },
    [codeModal.studentId, data?.classId, showPill]
  );

  const computePortalSubmissionsSig = useCallback((submissions: unknown): string => {
    if (!Array.isArray(submissions)) return "";
    return submissions
      .map((item) => {
        const rec = item as {
          studentId?: unknown;
          submittedAt?: unknown;
          filesCount?: unknown;
          totalBytes?: unknown;
        };
        return `${String(rec?.studentId || "")}:${String(rec?.submittedAt || "")}:${Number(
          rec?.filesCount || 0
        )}:${Number(rec?.totalBytes || 0)}`;
      })
      .sort()
      .join("|");
  }, []);

  const syncPortalStatus = useCallback(
    async (targetClassId: string, knownVersion?: number) => {
      const normTarget = String(targetClassId || "").trim().toUpperCase();
      if (!normTarget) return;
      if (activeClassIdRef.current && activeClassIdRef.current !== normTarget) {
        return;
      }
      const reqSeq = ++portalSeqRef.current;
      const isStillCurrent = () =>
        reqSeq === portalSeqRef.current &&
        (!activeClassIdRef.current || activeClassIdRef.current === normTarget);

      try {
        const qs = new URLSearchParams({
          classId: normTarget,
          sessionNumber: "14",
        });
        if (typeof knownVersion === "number") {
          qs.set("knownStateVersion", String(knownVersion));
        }
        const res = await fetch(`/api/spck/student-portal?${qs.toString()}`);
        const json = await res.json().catch(() => null);
        if (!isStillCurrent()) {
          return;
        }
        if (!res.ok || !json?.success || !json?.portalStatus) return;
        const ps = json.portalStatus as {
          isRunning?: boolean;
          stateVersion?: number;
          classId?: string;
          primaryShareUrl?: string;
          publicTunnelUrl?: string | null;
          lanUrl?: string;
          localUrl?: string;
          tunnelStatus?: "STOPPED" | "STARTING" | "READY" | "LAN_ONLY";
          submissions?: unknown[];
        };
        const subCount = Array.isArray(ps.submissions) ? ps.submissions.length : 0;
        const subSig = computePortalSubmissionsSig(ps.submissions);
        const nextStatus: DemoPortalQuickStatus = {
          isRunning: Boolean(ps.isRunning),
          stateVersion: Number(ps.stateVersion || 0),
          classId: String(ps.classId || ""),
          primaryShareUrl: String(ps.primaryShareUrl || ""),
          publicTunnelUrl: ps.publicTunnelUrl || null,
          lanUrl: String(ps.lanUrl || ""),
          localUrl: String(ps.localUrl || ""),
          tunnelStatus: ps.tunnelStatus || "STOPPED",
          submissionsCount: subCount,
        };
        setPortalStatus(nextStatus);
        if (
          knownVersion !== undefined &&
          json.unchanged === false &&
          subSig &&
          subSig !== lastPortalSubSigRef.current
        ) {
          lastPortalSubSigRef.current = subSig;
          if (isStillCurrent()) {
            await loadState(normTarget, false, false);
            if (isStillCurrent()) {
              showPill("📥 Đã nhận bài nộp mới!", "success");
            }
          }
        } else if (knownVersion === undefined) {
          lastPortalSubSigRef.current = subSig;
        }
      } catch {
        // Non-fatal portal status check
      }
    },
    [computePortalSubmissionsSig, loadState, showPill]
  );

  const handleTogglePortal = useCallback(async () => {
    const targetClassId = String(data?.classId || "").trim().toUpperCase();
    if (!targetClassId) return;
    if (activeClassIdRef.current && activeClassIdRef.current !== targetClassId) {
      return;
    }
    activeClassIdRef.current = targetClassId;
    const reqSeq = ++portalSeqRef.current;
    const isStillCurrent = () =>
      reqSeq === portalSeqRef.current && activeClassIdRef.current === targetClassId;

    const isRunningForClass = Boolean(
      portalStatus?.isRunning &&
        (!portalStatus.classId ||
          portalStatus.classId.toUpperCase() === targetClassId)
    );
    setPortalBusy(true);
    setErrorBanner(null);
    try {
      const res = await fetch("/api/spck/student-portal", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(
          isRunningForClass
            ? { action: "stop", classId: targetClassId, sessionNumber: 14 }
            : {
                action: "start",
                classId: targetClassId,
                sessionNumber: 14,
                autoUploadDrive: false,
                requireTeacherConfirmation: false,
              }
        ),
      });
      const json = await res.json().catch(() => null);
      if (!isStillCurrent()) return;
      if (!res.ok || !json?.success || !json?.portalStatus) {
        setErrorBanner(json?.error || "Không thể bật/tắt Cổng Thu Bài Học Sinh.");
        showPill("✕ Lỗi cổng thu bài", "error");
        return;
      }
      const ps = json.portalStatus;
      const subCount = Array.isArray(ps.submissions) ? ps.submissions.length : 0;
      lastPortalSubSigRef.current = computePortalSubmissionsSig(ps.submissions);
      setPortalStatus({
        isRunning: Boolean(ps.isRunning),
        stateVersion: Number(ps.stateVersion || 0),
        classId: String(ps.classId || ""),
        primaryShareUrl: String(ps.primaryShareUrl || ""),
        publicTunnelUrl: ps.publicTunnelUrl || null,
        lanUrl: String(ps.lanUrl || ""),
        localUrl: String(ps.localUrl || ""),
        tunnelStatus: ps.tunnelStatus || "STOPPED",
        submissionsCount: subCount,
      });
      showPill(
        isRunningForClass ? "✓ Đã tắt cổng thu bài" : "📡 Đã mở cổng thu bài",
        isRunningForClass ? "warning" : "success"
      );
    } catch (err: unknown) {
      if (!isStillCurrent()) return;
      setErrorBanner(
        err instanceof Error ? err.message : "Lỗi kết nối khi mở Cổng Thu Bài."
      );
    } finally {
      if (isStillCurrent()) {
        setPortalBusy(false);
      }
    }
  }, [computePortalSubmissionsSig, data?.classId, portalStatus, showPill]);

  const handleQuickRefreshStudent = useCallback(
    async (studentId: string) => {
      const targetClassId = String(data?.classId || "").trim().toUpperCase();
      if (!targetClassId || !studentId) return;
      if (activeClassIdRef.current && activeClassIdRef.current !== targetClassId) {
        return;
      }
      activeClassIdRef.current = targetClassId;
      const reqSeq = ++quickRefreshSeqRef.current;
      const isStillCurrent = () =>
        reqSeq === quickRefreshSeqRef.current &&
        activeClassIdRef.current === targetClassId;

      setRefreshingStudentId(studentId);
      setErrorBanner(null);
      try {
        const res = await fetch("/api/demo-day/preflight", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "QUICK_REFRESH_STUDENT",
            classId: targetClassId,
            studentId,
            syncGxGames: true,
          }),
        });
        const json = await res.json().catch(() => null);
        if (!isStillCurrent()) return;

        if (json?.updatedState) {
          const returnedClassId = String(json.updatedState.classId || "")
            .trim()
            .toUpperCase();
          if (!returnedClassId || returnedClassId === targetClassId) {
            const nextState = json.updatedState as DemoDayClassStateResponse;
            dataRef.current = nextState;
            setData(nextState);
          }
        }
        if (!res.ok || !json?.success) {
          setErrorBanner(
            json?.error || json?.warning || "Không thể cập nhật nhanh bài học sinh."
          );
          showPill("✕ Lỗi cập nhật", "error");
          return;
        }
        if (json?.warning) {
          showPill(json.message || "⚠️ Đã làm mới (có lưu ý)", "warning");
        } else {
          showPill(json.message || "✓ Đã cập nhật xong", "success");
        }
      } catch (err: unknown) {
        if (!isStillCurrent()) return;
        setErrorBanner(
          err instanceof Error
            ? err.message
            : "Lỗi kết nối khi cập nhật bài học sinh."
        );
      } finally {
        if (isStillCurrent()) {
          setRefreshingStudentId(null);
        }
      }
    },
    [data?.classId, showPill]
  );

  // Sync Student Portal status on Prep tab & light 4s poll while portal is actively running
  useEffect(() => {
    if (mode !== "prep" || !data?.classId) return;
    void syncPortalStatus(data.classId);
  }, [data?.classId, mode, syncPortalStatus]);

  useEffect(() => {
    if (
      mode !== "prep" ||
      !data?.classId ||
      !portalStatus?.isRunning ||
      (portalStatus.classId &&
        portalStatus.classId.toUpperCase() !== data.classId.toUpperCase())
    ) {
      return;
    }
    const timer = window.setInterval(() => {
      void syncPortalStatus(data.classId, portalStatus.stateVersion);
    }, 4000);
    return () => window.clearInterval(timer);
  }, [
    data?.classId,
    mode,
    portalStatus?.classId,
    portalStatus?.isRunning,
    portalStatus?.stateVersion,
    syncPortalStatus,
  ]);

  const handleRunProduct = useCallback(
    async (student: DemoDayStudentItem, isTest = false) => {
      const targetClassId = String(data?.classId || "").trim().toUpperCase();
      if (!targetClassId || student.product.kind === "MISSING") return;
      if (activeClassIdRef.current && activeClassIdRef.current !== targetClassId) {
        return;
      }
      activeClassIdRef.current = targetClassId;
      setErrorBanner(null);

      if (student.product.kind === "ROBOTICS_GALLERY") {
        handleOpenGallery(student);
        return;
      }

      const directUrl = student.product.previewUrl || student.product.url;
      if (directUrl) {
        openExternalTab(directUrl);
        showPill(isTest ? "✓ Chạy thử OK" : "✓ Đã mở Sản Phẩm", "primary");
        return;
      }

      const reqSeq = ++launchSeqRef.current;
      const isStillCurrent = () =>
        reqSeq === launchSeqRef.current && activeClassIdRef.current === targetClassId;

      setLaunchingAction("PRODUCT");
      try {
        const res = await fetch("/api/demo-day/launch", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: isTest ? "TEST_PRODUCT" : "LAUNCH_PRODUCT",
            classId: targetClassId,
            studentId: student.studentId,
            relPath: student.product.relPath,
          }),
        });
        const json = await res.json().catch(() => null);
        if (typeof json?.activeProcessCount === "number") {
          setData((prev) =>
            prev
              ? { ...prev, activeProcessCount: json.activeProcessCount }
              : prev
          );
        }
        if (!isStillCurrent()) return;
        if (!res.ok || !json?.success) {
          setErrorBanner(json?.error || "Không thể chạy sản phẩm.");
          showPill("✕ Lỗi chạy SP", "error");
          return;
        }
        if (json.openUrl) {
          openExternalTab(json.openUrl);
        }
        showPill(
          isTest
            ? "✓ Chạy thử OK"
            : json.message || "✓ Đang mở Sản Phẩm",
          "primary"
        );
      } catch (err: unknown) {
        if (!isStillCurrent()) return;
        setErrorBanner(
          err instanceof Error ? err.message : "Lỗi kết nối khi chạy sản phẩm."
        );
      } finally {
        if (isStillCurrent()) {
          setLaunchingAction(null);
        }
      }
    },
    [data?.classId, handleOpenGallery, openExternalTab, showPill]
  );

  const handleRunLocalProduct = useCallback(
    async (student: DemoDayStudentItem, isTest = false) => {
      const localProd = student.localFallbackProduct;
      const targetClassId = String(data?.classId || "").trim().toUpperCase();
      if (!targetClassId || !localProd || localProd.kind === "MISSING") return;
      if (activeClassIdRef.current && activeClassIdRef.current !== targetClassId) {
        return;
      }
      activeClassIdRef.current = targetClassId;
      setErrorBanner(null);

      const directUrl = localProd.previewUrl || localProd.url;
      if (directUrl) {
        openExternalTab(directUrl);
        showPill(isTest ? "✓ Chạy thử máy OK" : "✓ Đã mở bản máy", "primary");
        return;
      }

      const reqSeq = ++launchSeqRef.current;
      const isStillCurrent = () =>
        reqSeq === launchSeqRef.current && activeClassIdRef.current === targetClassId;

      setLaunchingAction("LOCAL");
      try {
        const res = await fetch("/api/demo-day/launch", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "LAUNCH_LOCAL_PRODUCT",
            classId: targetClassId,
            studentId: student.studentId,
            ...(localProd.relPath ? { relPath: localProd.relPath } : {}),
          }),
        });
        const json = await res.json().catch(() => null);
        if (typeof json?.activeProcessCount === "number") {
          setData((prev) =>
            prev
              ? { ...prev, activeProcessCount: json.activeProcessCount }
              : prev
          );
        }
        if (!isStillCurrent()) return;
        if (!res.ok || !json?.success) {
          setErrorBanner(json?.error || "Không thể chạy bản từ máy.");
          showPill("✕ Lỗi chạy máy", "error");
          return;
        }
        if (json.openUrl) {
          openExternalTab(json.openUrl);
        }
        showPill(
          json.message ||
            (isTest ? "✓ Chạy thử máy OK" : "✓ Đang mở bản máy"),
          "primary"
        );
      } catch (err: unknown) {
        if (!isStillCurrent()) return;
        setErrorBanner(
          err instanceof Error
            ? err.message
            : "Lỗi kết nối khi chạy bản từ máy."
        );
      } finally {
        if (isStillCurrent()) {
          setLaunchingAction(null);
        }
      }
    },
    [data?.classId, openExternalTab, showPill]
  );

  const handleStopApps = useCallback(async () => {
    await callStopProcesses();
    showPill("✓ Đã đóng app", "warning");
  }, [callStopProcesses, showPill]);

  const handleMoveOrder = useCallback(
    async (index: number, delta: -1 | 1) => {
      if (!data) return;
      const target = index + delta;
      if (target < 0 || target >= data.students.length) return;
      const ids = data.students.map((s) => s.studentId);
      const tmp = ids[index];
      ids[index] = ids[target];
      ids[target] = tmp;
      await persistSave({ order: ids }, "✓ Đã đổi thứ tự", "primary");
    },
    [data, persistSave]
  );

  const handleToggleExcluded = useCallback(
    async (studentId: string, nextExcluded: boolean) => {
      await persistSave(
        {
          studentOverride: {
            studentId,
            excluded: nextExcluded,
          },
        },
        nextExcluded ? "✓ Đã đánh dấu vắng" : "✓ Đã bật có mặt",
        "primary"
      );
    },
    [persistSave]
  );

  const handleSaveSlideUrl = useCallback(
    async (studentId: string, slideUrl: string) => {
      if (!slideUrl) {
        showPill("⚠️ Nhập link", "warning");
        return;
      }
      await persistSave(
        {
          studentOverride: {
            studentId,
            slideUrl,
          },
        },
        "✓ Đã lưu Slide",
        "success"
      );
    },
    [persistSave, showPill]
  );

  const handleChangeEntry = useCallback(
    async (studentId: string, entryValue: string) => {
      await persistSave(
        {
          studentOverride: {
            studentId,
            productEntryValue: entryValue,
          },
        },
        "✓ Đã đổi file",
        "primary"
      );
    },
    [persistSave]
  );

  const parsePreflightReport = useCallback(
    (json: Record<string, unknown>): DemoPreflightReport => ({
      env: (json.env as DemoPreflightReport["env"]) || {
        gmInstalled: false,
        pythonVenvExists: false,
        officeSlideEngine: "builtin",
      },
      missingAllowlistedPackages: Array.isArray(json.missingAllowlistedPackages)
        ? (json.missingAllowlistedPackages as string[])
        : [],
      students: Array.isArray(json.students)
        ? (json.students as DemoPreflightReport["students"])
        : [],
      message: String(json.message || "Đã kiểm tra lớp"),
    }),
    []
  );

  const isValidCheckClassResponse = useCallback(
    (
      res: Response,
      json: unknown,
      expectedPresentCount?: number
    ): json is Record<string, unknown> => {
      if (!res.ok || json === null || typeof json !== "object" || Array.isArray(json)) {
        return false;
      }
      const rec = json as Record<string, unknown>;
      if (rec.success !== true || typeof rec.message !== "string") {
        return false;
      }
      if (
        rec.missingAllowlistedPackages !== undefined &&
        (!Array.isArray(rec.missingAllowlistedPackages) ||
          !rec.missingAllowlistedPackages.every((p) => typeof p === "string"))
      ) {
        return false;
      }
      if (!Array.isArray(rec.students)) {
        return false;
      }
      if (
        typeof expectedPresentCount === "number" &&
        expectedPresentCount > 0 &&
        rec.students.length === 0
      ) {
        return false;
      }
      for (const row of rec.students) {
        if (row === null || typeof row !== "object" || Array.isArray(row)) {
          return false;
        }
        const st = row as Record<string, unknown>;
        if (
          typeof st.studentId !== "string" ||
          !st.studentId.trim() ||
          typeof st.fullName !== "string" ||
          typeof st.ready !== "boolean" ||
          typeof st.hasSlide !== "boolean" ||
          typeof st.hasProduct !== "boolean" ||
          typeof st.syntaxErrorsCount !== "number" ||
          !Number.isInteger(st.syntaxErrorsCount) ||
          st.syntaxErrorsCount < 0 ||
          !Array.isArray(st.missingPackages) ||
          !st.missingPackages.every((p) => typeof p === "string")
        ) {
          return false;
        }
      }
      return true;
    },
    []
  );

  const runPreflightCheckOnly = useCallback(async () => {
    const targetClassId = String(dataRef.current?.classId || data?.classId || "")
      .trim()
      .toUpperCase();
    if (!targetClassId) return;
    if (activeClassIdRef.current && activeClassIdRef.current !== targetClassId) {
      return;
    }
    activeClassIdRef.current = targetClassId;
    const reqSeq = ++preflightSeqRef.current;
    const isStillCurrent = () =>
      reqSeq === preflightSeqRef.current && activeClassIdRef.current === targetClassId;

    setPreflightBusy("check");
    setErrorBanner(null);
    try {
      const res = await fetch("/api/demo-day/preflight", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "CHECK_CLASS",
          classId: targetClassId,
        }),
      });
      const json = await res.json().catch(() => null);
      if (!isStillCurrent()) return;
      const expectedPresentCount = (dataRef.current?.students || []).filter(
        (s) => !s.excluded
      ).length;
      if (res.status === 409 || json?.aborted) {
        if (preflightReportRef.current) setIsPreflightReportStale(true);
        setErrorBanner(
          json?.error ||
            json?.message ||
            "Đã dừng kiểm tra lớp theo lệnh Dừng khẩn cấp (Stop Bot)."
        );
        showPill("⚠️ Đã dừng Bot", "warning");
        return;
      }
      if (!isValidCheckClassResponse(res, json, expectedPresentCount)) {
        if (preflightReportRef.current) setIsPreflightReportStale(true);
        setErrorBanner(
          (json && typeof json === "object" && typeof (json as any).error === "string"
            ? (json as any).error
            : "") ||
            (res.ok
              ? "Phản hồi kiểm tra lớp không hợp lệ."
              : `Không thể kiểm tra lớp (HTTP ${res.status}).`)
        );
        showPill("✕ Lỗi kiểm tra", "error");
        return;
      }
      const report = parsePreflightReport(json);
      preflightReportRef.current = report;
      setPreflightReport(report);
      setIsPreflightReportStale(false);
      setPreflightOpen(true);
      const hasIssues =
        report.missingAllowlistedPackages.length > 0 ||
        report.students.some((s) => !s.ready || s.syntaxErrorsCount > 0);
      showPill(report.message, hasIssues ? "warning" : "success");
    } catch (err: unknown) {
      if (!isStillCurrent()) return;
      if (preflightReportRef.current) setIsPreflightReportStale(true);
      setErrorBanner(
        err instanceof Error ? err.message : "Lỗi kết nối khi kiểm tra lớp."
      );
      showPill("✕ Lỗi kiểm tra", "error");
    } finally {
      if (isStillCurrent()) {
        setPreflightBusy(null);
      }
    }
  }, [data?.classId, isValidCheckClassResponse, parsePreflightReport, showPill]);

  const handlePreflightCheckAndPrep = useCallback(async () => {
    const targetClassId = String(dataRef.current?.classId || data?.classId || "")
      .trim()
      .toUpperCase();
    if (!targetClassId) return;
    if (activeClassIdRef.current && activeClassIdRef.current !== targetClassId) {
      return;
    }
    activeClassIdRef.current = targetClassId;
    const reqSeq = ++preflightSeqRef.current;
    const gmReqSeq = ++prepGmSeqRef.current;
    const isStillCurrent = () =>
      reqSeq === preflightSeqRef.current &&
      gmReqSeq === prepGmSeqRef.current &&
      activeClassIdRef.current === targetClassId;
    const hasGmProject = Boolean(
      dataRef.current?.hasAnyGameMakerProject ?? data?.hasAnyGameMakerProject
    );

    setPreflightBusy("check");
    setPreppingGm(false);
    setErrorBanner(null);

    let initialReport: DemoPreflightReport | null = null;
    const partialErrors: string[] = [];

    try {
      // Step 1: CHECK_CLASS — open readiness report immediately (Option 2B: never auto-install Python deps)
      const checkRes = await fetch("/api/demo-day/preflight", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "CHECK_CLASS",
          classId: targetClassId,
        }),
      });
      const checkJson = await checkRes.json().catch(() => null);
      if (!isStillCurrent()) return;
      const expectedPresentStep1 = (dataRef.current?.students || []).filter(
        (s) => !s.excluded
      ).length;
      if (checkRes.status === 409 || checkJson?.aborted) {
        if (preflightReportRef.current) setIsPreflightReportStale(true);
        setErrorBanner(
          checkJson?.error ||
            checkJson?.message ||
            "Đã dừng chuẩn bị lớp theo lệnh Dừng khẩn cấp (Stop Bot)."
        );
        showPill("⚠️ Đã dừng Bot", "warning");
        return;
      }
      if (!isValidCheckClassResponse(checkRes, checkJson, expectedPresentStep1)) {
        if (preflightReportRef.current) setIsPreflightReportStale(true);
        setErrorBanner(
          (checkJson &&
          typeof checkJson === "object" &&
          typeof (checkJson as any).error === "string"
            ? (checkJson as any).error
            : "") ||
            (checkRes.ok
              ? "Phản hồi kiểm tra lớp không hợp lệ."
              : `Không thể kiểm tra lớp (HTTP ${checkRes.status}).`)
        );
        showPill("✕ Lỗi kiểm tra", "error");
        return;
      }

      initialReport = parsePreflightReport(checkJson);
      preflightReportRef.current = initialReport;
      setPreflightReport(initialReport);
      setIsPreflightReportStale(false);
      setPreflightOpen(true);

      // Step 2: PREP_CLASS_ALL — pre-build WASM cache, unpack ZIPs, convert PPTX slides
      setPreflightBusy("prep");
      const prepRes = await fetch("/api/demo-day/preflight", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "PREP_CLASS_ALL",
          classId: targetClassId,
        }),
      });
      const prepJson = await prepRes.json().catch(() => null);
      if (!isStillCurrent()) return;
      if (prepRes.status === 409 || prepJson?.aborted) {
        setErrorBanner(
          prepJson?.error ||
            prepJson?.message ||
            "Đã dừng chuẩn bị lớp theo lệnh Dừng khẩn cấp (Stop Bot)."
        );
        showPill("⚠️ Đã dừng chuẩn bị", "warning");
        return;
      }
      if (!prepRes.ok || !prepJson) {
        setErrorBanner(prepJson?.error || "Không thể chuẩn bị dữ liệu cả lớp.");
        showPill("✕ Lỗi chuẩn bị", "error");
        return;
      }
      const prepErrItems = formatBatchErrorItems(prepJson.errors);
      if (prepErrItems.length > 0) {
        partialErrors.push(...prepErrItems);
      } else if (!prepJson.success) {
        partialErrors.push(
          String(
            prepJson.error || prepJson.message || "Chuẩn bị dữ liệu lớp chưa hoàn tất."
          )
        );
      }

      // Step 3: PREP_GAMEMAKER_CLASS (only when the class has any GameMaker project)
      if (hasGmProject) {
        setPreppingGm(true);
        const gmRes = await fetch("/api/demo-day/launch", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "PREP_GAMEMAKER_CLASS",
            classId: targetClassId,
          }),
        });
        const gmJson = await gmRes.json().catch(() => null);
        if (!isStillCurrent()) return;
        setPreppingGm(false);

        if (gmRes.status === 409 || gmJson?.aborted) {
          setErrorBanner(
            gmJson?.error ||
              gmJson?.message ||
              "Đã dừng giải nén GameMaker theo lệnh Dừng khẩn cấp (Stop Bot)."
          );
          showPill("⚠️ Đã dừng chuẩn bị", "warning");
          return;
        }
        if (!gmRes.ok || !gmJson) {
          setErrorBanner(gmJson?.error || "Không giải nén được dự án GameMaker.");
          showPill("✕ Lỗi giải nén GM", "error");
          return;
        }
        const gmErrItems = formatBatchErrorItems(gmJson.errors);
        if (gmErrItems.length > 0) {
          partialErrors.push(...gmErrItems);
        } else if (!gmJson.success) {
          partialErrors.push(
            String(
              gmJson.error || gmJson.message || "Giải nén GameMaker chưa hoàn tất."
            )
          );
        }
      }

      // Step 4: Refresh class state & re-run CHECK_CLASS so newly unpacked ZIP/WASM/PDF show immediately
      setPreflightBusy("check");
      await loadState(targetClassId, false, false);
      if (!isStillCurrent()) return;

      let finalReport: DemoPreflightReport = initialReport;
      let recheckFailed = false;
      const expectedPresentStep4 = (dataRef.current?.students || []).filter(
        (s) => !s.excluded
      ).length;
      try {
        const recheckRes = await fetch("/api/demo-day/preflight", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "CHECK_CLASS",
            classId: targetClassId,
          }),
        });
        const recheckJson = await recheckRes.json().catch(() => null);
        if (!isStillCurrent()) return;

        if (recheckRes.status === 409 || recheckJson?.aborted) {
          setIsPreflightReportStale(true);
          setErrorBanner(
            recheckJson?.error ||
              recheckJson?.message ||
              "Đã dừng chuẩn bị lớp theo lệnh Dừng khẩn cấp (Stop Bot)."
          );
          showPill("⚠️ Đã dừng Bot", "warning");
          return;
        }
        if (isValidCheckClassResponse(recheckRes, recheckJson, expectedPresentStep4)) {
          finalReport = parsePreflightReport(recheckJson);
          preflightReportRef.current = finalReport;
          setPreflightReport(finalReport);
          setIsPreflightReportStale(false);
          setPreflightOpen(true);
        } else {
          recheckFailed = true;
          const explicitErr =
            recheckJson &&
            typeof recheckJson === "object" &&
            typeof (recheckJson as any).error === "string" &&
            (recheckJson as any).error.trim()
              ? String((recheckJson as any).error).trim()
              : "";
          partialErrors.push(
            explicitErr
              ? `${explicitErr} (Báo cáo đang hiển thị là kết quả cũ.)`
              : recheckRes.ok
                ? "Chưa kiểm tra lại được kết quả sau khi chuẩn bị (phản hồi máy chủ không hợp lệ). Báo cáo đang hiển thị là kết quả cũ."
                : `Chưa kiểm tra lại được kết quả sau khi chuẩn bị (HTTP ${recheckRes.status}). Báo cáo đang hiển thị là kết quả cũ.`
          );
          setIsPreflightReportStale(true);
          setPreflightOpen(true);
        }
      } catch (recheckErr: unknown) {
        if (!isStillCurrent()) return;
        recheckFailed = true;
        const msg =
          recheckErr instanceof Error
            ? recheckErr.message
            : "Lỗi kết nối khi kiểm tra lại";
        partialErrors.push(
          `Chưa kiểm tra lại được kết quả sau khi chuẩn bị (${msg}). Báo cáo đang hiển thị là kết quả cũ.`
        );
        setIsPreflightReportStale(true);
        setPreflightOpen(true);
      }

      if (partialErrors.length > 0) {
        setErrorBanner(partialErrors.join(" | "));
      }

      if (recheckFailed) {
        showPill("⚠️ Chưa kiểm tra lại được", "warning");
        return;
      }

      const hasIssues =
        partialErrors.length > 0 ||
        finalReport.missingAllowlistedPackages.length > 0 ||
        finalReport.students.some((s) => !s.ready || s.syntaxErrorsCount > 0);
      showPill(
        partialErrors.length > 0
          ? `⚠️ Đã chuẩn bị (có ${partialErrors.length} lưu ý)`
          : finalReport.message,
        hasIssues ? "warning" : "success"
      );
    } catch (err: unknown) {
      if (!isStillCurrent()) return;
      if (initialReport || preflightReportRef.current) {
        setIsPreflightReportStale(true);
      }
      setErrorBanner(
        err instanceof Error ? err.message : "Lỗi kết nối khi chuẩn bị lớp."
      );
      showPill("✕ Lỗi chuẩn bị", "error");
    } finally {
      if (isStillCurrent()) {
        setPreflightBusy(null);
        setPreppingGm(false);
      }
    }
  }, [
    data?.classId,
    data?.hasAnyGameMakerProject,
    isValidCheckClassResponse,
    loadState,
    parsePreflightReport,
    showPill,
  ]);

  const handleInstallPythonDeps = useCallback(
    async (packages: string[]) => {
      const targetClassId = String(data?.classId || "").trim().toUpperCase();
      if (!targetClassId || packages.length === 0) return;
      if (activeClassIdRef.current && activeClassIdRef.current !== targetClassId) {
        return;
      }
      activeClassIdRef.current = targetClassId;
      const reqSeq = ++preflightSeqRef.current;
      const isStillCurrent = () =>
        reqSeq === preflightSeqRef.current && activeClassIdRef.current === targetClassId;

      setPreflightBusy("install");
      setErrorBanner(null);
      try {
        const res = await fetch("/api/demo-day/preflight", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "INSTALL_PYTHON_DEPS",
            classId: targetClassId,
            packages,
          }),
        });
        const json = await res.json().catch(() => null);
        if (!isStillCurrent()) return;
        if (!res.ok || !json?.success) {
          setErrorBanner(json?.error || "Không thể cài thư viện Python.");
          showPill("✕ Lỗi cài gói", "error");
          return;
        }
        showPill(json.message || "✓ Đã cài thư viện", "success");
      } catch (err: unknown) {
        if (!isStillCurrent()) return;
        setErrorBanner(
          err instanceof Error
            ? err.message
            : "Lỗi kết nối khi cài thư viện Python."
        );
        return;
      } finally {
        if (isStillCurrent()) {
          setPreflightBusy(null);
        }
      }
      // Re-run class check so missing package list refreshes cleanly
      if (isStillCurrent()) {
        await runPreflightCheckOnly();
      }
    },
    [data?.classId, runPreflightCheckOnly, showPill]
  );

  // Stage keyboard shortcuts (disabled inside inputs or while any modal is open)
  useEffect(() => {
    const anyModalOpen =
      wheelOpen || pptxModal.isOpen || galleryModal.isOpen || codeModal.isOpen;
    if (mode !== "stage" || anyModalOpen || !data || data.students.length === 0) {
      return;
    }

    const activeIdx = Math.max(
      0,
      data.students.findIndex((s) => s.studentId === data.currentStudentId)
    );
    const currentStu = data.students[activeIdx] || null;

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable)
      ) {
        return;
      }

      if (e.key === "ArrowLeft") {
        e.preventDefault();
        void handlePrev();
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        void handleNext();
      } else if ((e.key === "s" || e.key === "S") && currentStu) {
        if (currentStu.slide.kind !== "MISSING" && launchingAction !== "SLIDE") {
          e.preventDefault();
          void handleOpenSlide(currentStu);
        }
      } else if ((e.key === "p" || e.key === "P") && currentStu) {
        if (currentStu.product.kind !== "MISSING" && launchingAction !== "PRODUCT") {
          e.preventDefault();
          void handleRunProduct(currentStu, false);
        }
      } else if ((e.key === "l" || e.key === "L") && currentStu) {
        if (
          currentStu.localFallbackProduct &&
          currentStu.localFallbackProduct.kind !== "MISSING" &&
          launchingAction !== "LOCAL"
        ) {
          e.preventDefault();
          void handleRunLocalProduct(currentStu, false);
        }
      } else if ((e.key === "c" || e.key === "C") && currentStu) {
        if (
          (currentStu.hasCodeViewer || currentStu.hasFolder) &&
          launchingAction !== "CODE"
        ) {
          e.preventDefault();
          void handleOpenCode(currentStu);
        }
      } else if (e.key === "w" || e.key === "W") {
        if (data.students.some((s) => !s.excluded)) {
          e.preventDefault();
          setWheelOpen(true);
        }
      } else if (e.key === "Escape" && (data.activeProcessCount || 0) > 0) {
        e.preventDefault();
        void handleStopApps();
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [
    codeModal.isOpen,
    data,
    galleryModal.isOpen,
    handleNext,
    handleOpenCode,
    handleOpenSlide,
    handlePrev,
    handleRunLocalProduct,
    handleRunProduct,
    handleStopApps,
    launchingAction,
    mode,
    pptxModal.isOpen,
    wheelOpen,
  ]);

  const wheelStudents = useMemo(
    () =>
      (data?.students || []).map((s) => ({
        studentId: s.studentId,
        fullName: s.fullName,
        projectTitle: s.projectTitle,
        thumbnailUrl: s.thumbnailUrl,
        excluded: s.excluded,
        completed: s.completed,
      })),
    [data?.students]
  );

  return (
    <div className="max-w-7xl mx-auto px-3 sm:px-6 py-4 space-y-4">
      <DemoTopBar
        classId={data?.classId || ""}
        classes={data?.runningClasses || []}
        isSubstitute={Boolean(data?.isSubstitute)}
        substituteMainTeacher={data?.substituteMainTeacher || ""}
        mode={mode}
        statusPill={statusPill}
        busy={
          isLoading ||
          isAutoSyncing ||
          isSaving ||
          Boolean(launchingAction) ||
          Boolean(preflightBusy)
        }
        hasStudents={Boolean(data && data.students.length > 0)}
        onClassChange={(code) => void handleClassChange(code)}
        onClassesRefreshed={handleClassesRefreshed}
        onModeChange={setMode}
        onShuffle={() => void handleShuffle()}
        onOpenWheel={() => setWheelOpen(true)}
      />

      {isAutoSyncing && (
        <div
          data-testid="dd-autosync-banner"
          className="neo-details-bar rounded-xl px-4 py-2.5 text-xs sm:text-sm font-black"
        >
          🔄 Đang tự động tải danh sách học viên &amp; buổi học lớp{" "}
          {data?.classId || ""} từ LMS...
        </div>
      )}

      {errorBanner && (
        <div
          data-testid="dd-error-banner"
          role="alert"
          className="dd-pill-error rounded-xl px-4 py-2.5 text-sm font-bold flex items-center justify-between gap-3"
        >
          <span>{errorBanner}</span>
          <button
            type="button"
            onClick={() => setErrorBanner(null)}
            className="px-2 py-0.5 rounded text-xs font-extrabold cursor-pointer"
          >
            ✕
          </button>
        </div>
      )}

      {isLoading && !data ? (
        <div className="dd-shell-card rounded-2xl p-8 text-center text-sm font-semibold dd-muted">
          ⏳ Đang chuẩn bị dữ liệu Thi Demo...
        </div>
      ) : mode === "stage" ? (
        <DemoStageView
          students={data?.students || []}
          currentStudentId={data?.currentStudentId || ""}
          activeProcessCount={data?.activeProcessCount || 0}
          launchingAction={launchingAction}
          onSelectStudent={(id) => void handleSelectStudent(id)}
          onPrev={() => void handlePrev()}
          onNext={() => void handleNext()}
          onOpenSlide={(stu) => void handleOpenSlide(stu)}
          onRunProduct={(stu) => void handleRunProduct(stu, false)}
          onRunLocalProduct={(stu) => void handleRunLocalProduct(stu, false)}
          onOpenGallery={(stu) => handleOpenGallery(stu)}
          onOpenCode={(stu) => void handleOpenCode(stu)}
          onStopApps={() => void handleStopApps()}
        />
      ) : (
        <div className="space-y-3">
          {isPreflightReportStale && preflightReport && (
            <div
              data-testid="dd-preflight-stale-bar"
              className="dd-shell-card rounded-xl px-4 py-2.5 flex flex-wrap items-center justify-between gap-2"
            >
              <span
                data-testid="dd-preflight-stale-badge"
                className="dd-pill-warning px-2.5 py-1 rounded-lg text-xs font-extrabold"
              >
                ⚠️ Báo cáo cũ — chưa kiểm tra lại được
              </span>
              <button
                type="button"
                data-testid="dd-recheck-only-btn"
                disabled={
                  isLoading ||
                  isSaving ||
                  preppingGm ||
                  Boolean(launchingAction) ||
                  Boolean(preflightBusy) ||
                  Boolean(refreshingStudentId)
                }
                onClick={() => void runPreflightCheckOnly()}
                className="neo-btn-yellow mindx-dark-keep px-3 py-1.5 rounded-xl text-xs font-black cursor-pointer disabled:opacity-50 whitespace-nowrap"
              >
                {preflightBusy === "check" ? "⏳ Đang kiểm tra..." : "🔄 Kiểm tra lại"}
              </button>
            </div>
          )}
          <DemoPrepView
            classId={data?.classId || ""}
            students={data?.students || []}
            demoSheetUrl={data?.demoSheetUrl || ""}
            busy={isLoading || isSaving || Boolean(launchingAction)}
            preppingGm={preppingGm}
            preflightReport={preflightReport}
            preflightBusy={preflightBusy}
            preflightOpen={preflightOpen}
            portalStatus={portalStatus}
            portalBusy={portalBusy}
            refreshingStudentId={refreshingStudentId}
            onPreflightOpenChange={setPreflightOpen}
            onPreflightCheckAndPrep={() => void handlePreflightCheckAndPrep()}
            onInstallPythonDeps={(pkgs) => void handleInstallPythonDeps(pkgs)}
            onTogglePortal={() => void handleTogglePortal()}
            onQuickRefreshStudent={(sid) => void handleQuickRefreshStudent(sid)}
            onMoveOrder={(idx, delta) => void handleMoveOrder(idx, delta)}
            onToggleExcluded={(sid, next) => void handleToggleExcluded(sid, next)}
            onSaveSlideUrl={(sid, url) => void handleSaveSlideUrl(sid, url)}
            onChangeEntry={(sid, val) => void handleChangeEntry(sid, val)}
            onTestRun={(stu) => void handleRunProduct(stu, true)}
            onTestLocalRun={(stu) => void handleRunLocalProduct(stu, true)}
            onRefresh={() => void loadState(data?.classId)}
          />
        </div>
      )}

      {/* Spinning Wheel Modal */}
      <DemoSpinWheelModal
        isOpen={wheelOpen}
        students={wheelStudents}
        busy={isSaving}
        onClose={() => setWheelOpen(false)}
        onApplyOrder={(orderedPresentIds, startStudentId) =>
          handleApplyWheelOrder(orderedPresentIds, startStudentId)
        }
      />

      {/* Built-in PPTX Slide Viewer Modal */}
      <DemoPptxViewerModal
        isOpen={pptxModal.isOpen}
        studentName={pptxModal.studentName}
        projectTitle={pptxModal.projectTitle}
        payload={pptxModal.payload}
        loading={pptxModal.loading}
        error={pptxModal.error}
        onClose={() => setPptxModal((prev) => ({ ...prev, isOpen: false }))}
      />

      {/* Robotics Gallery Lightbox Modal */}
      <DemoRoboticsGalleryModal
        isOpen={galleryModal.isOpen}
        studentName={galleryModal.studentName}
        projectTitle={galleryModal.projectTitle}
        images={galleryModal.images}
        onClose={() => setGalleryModal((prev) => ({ ...prev, isOpen: false }))}
      />

      {/* Judge Project Code Viewer Modal */}
      <DemoCodeViewerModal
        isOpen={codeModal.isOpen}
        studentName={codeModal.studentName}
        projectTitle={codeModal.projectTitle}
        payload={codeModal.payload}
        loading={codeModal.loading}
        error={codeModal.error}
        openingTool={openingCodeTool}
        onClose={() => {
          codeReqSeqRef.current += 1;
          setLaunchingAction((prev) => (prev === "CODE" ? null : prev));
          setCodeModal((prev) => ({ ...prev, isOpen: false }));
        }}
        onOpenVsCode={() =>
          void handleOpenExternalCodeTool("VSCODE", "OPEN_CODE_VSCODE")
        }
        onOpenGameMakerIde={() =>
          void handleOpenExternalCodeTool("GM_IDE", "LAUNCH_GAMEMAKER_IDE")
        }
        onOpenFolder={() =>
          void handleOpenExternalCodeTool("FOLDER", "OPEN_STUDENT_FOLDER")
        }
      />
    </div>
  );
}
