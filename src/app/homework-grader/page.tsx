"use client";

import React, { useState, useEffect, useRef } from "react";
import {
  CheckCircle,
  AlertCircle,
  Clock,
  Zap,
  Loader2,
} from "lucide-react";
import TeachingReportCardView from "@/components/teaching-report-card-view";
import CheckpointGraderPanel from "@/components/checkpoint-grader-panel";
import { ClassPicker } from "@/components/class-picker";
import { ReportCardBatchSyncPanel } from "@/components/report-card-batch-sync-panel";

export default function HomeworkGraderPage() {
  const [classCode, setClassCode] = useState("VT-C4K-PTA12");
  const [classId, setClassId] = useState("VT-C4K-PTA12");
  const [runningClasses, setRunningClasses] = useState<string[]>([]);
  const [isFetchingClasses, setIsFetchingClasses] = useState(false);
  const [updatedAt, setUpdatedAt] = useState<string | null>(null);

  const [isScraping, setIsScraping] = useState(false);
  const [isLoadingCache, setIsLoadingCache] = useState(false);
  const [batchTriggerSeq, setBatchTriggerSeq] = useState(0);
  const [isBatchSyncRunning, setIsBatchSyncRunning] = useState(false);
  const [batchProgressLabel, setBatchProgressLabel] = useState("");

  const [statusMessage, setStatusMessage] = useState<{
    type: "info" | "success" | "error";
    text: string;
  } | null>(null);

  const latestLoadRequestIdRef = useRef(0);
  const latestScrapeRequestIdRef = useRef(0);
  const scrapingClassRef = useRef<string | null>(null);
  const skipNextEffectLoadForClassRef = useRef<string | null>(null);
  const activeClassIdRef = useRef("VT-C4K-PTA12");
  const hasRestoredClassCodeRef = useRef(false);
  const restoredTargetClassRef = useRef<string | null>(null);
  const autoScanOnMountRef = useRef(false);

  useEffect(() => {
    if (!hasRestoredClassCodeRef.current) {
      hasRestoredClassCodeRef.current = true;
      if (typeof window !== "undefined") {
        try {
          const urlParams = new URLSearchParams(window.location?.search || "");
          const urlClass =
            urlParams.get("classId") || urlParams.get("classCode") || "";
          if (urlParams.get("autoScan") === "1") {
            autoScanOnMountRef.current = true;
          }
          const saved =
            urlClass.trim() ||
            window.localStorage?.getItem("mindx_last_class_code") ||
            "";
          if (saved && saved.trim()) {
            restoredTargetClassRef.current = saved.trim().toUpperCase();
          }
        } catch {}
      }
    }
    const norm = classId.trim().toUpperCase();
    if (restoredTargetClassRef.current && norm !== restoredTargetClassRef.current) {
      const target = restoredTargetClassRef.current;
      setClassCode(target);
      setClassId(target);
      activeClassIdRef.current = target;
      return;
    }
    restoredTargetClassRef.current = null;
    activeClassIdRef.current = norm;
    if (norm && typeof window !== "undefined") {
      try {
        window.localStorage.setItem("mindx_last_class_code", norm);
      } catch {}
    }
    if (scrapingClassRef.current && scrapingClassRef.current !== norm) {
      latestScrapeRequestIdRef.current++;
      scrapingClassRef.current = null;
      setIsScraping(false);
    }
    setUpdatedAt(null);
    if (autoScanOnMountRef.current && norm) {
      autoScanOnMountRef.current = false;
      void handleScrapeScores(norm);
      return;
    }
    if (skipNextEffectLoadForClassRef.current === norm) {
      skipNextEffectLoadForClassRef.current = null;
      return;
    }
    skipNextEffectLoadForClassRef.current = null;
    if (scrapingClassRef.current === norm) {
      return;
    }
    void loadCachedScores(norm);
  }, [classId]);

  const handleFetchRunningClasses = async () => {
    setIsFetchingClasses(true);
    try {
      const currentUpper = classCode.trim().toUpperCase();
      const res = await fetch("/api/classes/refresh", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          scope: "running",
          ...(currentUpper ? { classCode: currentUpper } : {}),
        }),
      });
      const json = await res.json();
      const rawList = Array.isArray(json.classes)
        ? json.classes
        : Array.isArray(json.data?.classes)
        ? json.data.classes
        : null;
      if (res.ok !== false && json.success && Array.isArray(rawList)) {
        const codes: string[] = rawList
          .map((c: any) => (typeof c === "string" ? c : c?.classCode || c?.classId))
          .filter(Boolean);
        setRunningClasses(codes);
        if (codes.length > 0) {
          if (!codes.includes(classCode)) {
            setClassCode(codes[0]);
            setClassId(codes[0]);
          }
          setStatusMessage({
            type: "success",
            text: `Đã cập nhật danh sách ${codes.length} lớp đang dạy từ LMS.`,
          });
        } else {
          setStatusMessage({
            type: "info",
            text: "Đã quét LMS thành công nhưng hiện chưa có lớp nào đang mở (Running).",
          });
        }
      } else {
        setStatusMessage({
          type: "error",
          text: `Không lấy được danh sách lớp từ LMS: ${
            json?.error || "Chưa thể kết nối LMS."
          }`,
        });
      }
    } catch (err: any) {
      setStatusMessage({
        type: "error",
        text: `Lỗi kết nối khi lấy danh sách lớp: ${err?.message || String(err)}`,
      });
    } finally {
      setIsFetchingClasses(false);
    }
  };

  const loadCachedScores = async (targetClassId: string) => {
    const norm = targetClassId.trim().toUpperCase();
    if (!norm) return;
    const requestId = ++latestLoadRequestIdRef.current;
    setIsLoadingCache(true);

    try {
      const res = await fetch(`/api/homework-grader/scores?classId=${encodeURIComponent(norm)}`);
      const json = await res.json();
      if (
        requestId !== latestLoadRequestIdRef.current ||
        activeClassIdRef.current !== norm ||
        scrapingClassRef.current === norm
      ) {
        return;
      }
      if (json.success && json.data) {
        if (Array.isArray(json.data.runningClasses) && json.data.runningClasses.length > 0) {
          setRunningClasses((prev) =>
            Array.from(new Set([...json.data.runningClasses, ...prev]))
          );
        }
        const fetchedMatrix = json.data.matrix;
        if (
          fetchedMatrix &&
          fetchedMatrix.classId &&
          String(fetchedMatrix.classId).trim().toUpperCase() !== norm
        ) {
          setUpdatedAt(null);
          return;
        }
        setUpdatedAt(json.data.updatedAt || null);
      }
    } catch (err) {
      if (requestId === latestLoadRequestIdRef.current) {
        console.error("Lỗi tải bảng điểm:", err);
      }
    } finally {
      if (requestId === latestLoadRequestIdRef.current) {
        setIsLoadingCache(false);
      }
    }
  };

  const handleScrapeScores = async (
    overrideClassCode?: string
  ): Promise<{
    success: boolean;
    error?: string;
  }> => {
    const norm = String(overrideClassCode || classCode || classId || "")
      .trim()
      .toUpperCase();
    if (!norm) {
      return { success: false, error: "Mã lớp không hợp lệ." };
    }
    const scrapeRequestId = ++latestScrapeRequestIdRef.current;
    latestLoadRequestIdRef.current++;
    setIsLoadingCache(false);
    scrapingClassRef.current = norm;
    if (classId.trim().toUpperCase() !== norm) {
      skipNextEffectLoadForClassRef.current = norm;
    }
    activeClassIdRef.current = norm;
    setClassCode(norm);
    setClassId(norm);
    setUpdatedAt(null);
    setIsScraping(true);
    setStatusMessage({
      type: "info",
      text: `Đang kết nối LMS và cào toàn bộ bảng điểm lớp ${norm} (tab Submission)...`,
    });

    try {
      const res = await fetch("/api/homework-grader/scores", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ classCode: norm }),
      });
      const data = await res.json();
      if (
        scrapeRequestId !== latestScrapeRequestIdRef.current ||
        activeClassIdRef.current !== norm
      ) {
        return {
          success: false,
          error: "Yêu cầu quét điểm đã bị hủy do đổi lớp.",
        };
      }
      // Invalidate any concurrent cache GET so it cannot overwrite the fresh scrape result
      latestLoadRequestIdRef.current++;
      setIsLoadingCache(false);

      if (res.ok !== false && data?.success) {
        setUpdatedAt(new Date().toLocaleString("vi-VN"));
        setStatusMessage({
          type: "success",
          text: `Đã cào thành công bảng điểm lớp ${norm}: ${data.summary?.totalStudents || 0} học viên × ${data.summary?.totalColumns || 0} cột bài tập (${data.summary?.gradedCells || 0} đã chấm, ${data.summary?.submittedUngradedCells || 0} chờ chấm, ${data.summary?.redoCells || 0} yêu cầu làm lại).`,
        });
        return { success: true };
      } else {
        const errText = `Cào bảng điểm thất bại: ${data?.error || "Không thể đọc dữ liệu từ LMS"}`;
        setStatusMessage({
          type: "error",
          text: errText,
        });
        return { success: false, error: errText };
      }
    } catch (err: any) {
      const errText = `Lỗi kết nối API: ${err.message}`;
      if (scrapeRequestId === latestScrapeRequestIdRef.current) {
        setStatusMessage({
          type: "error",
          text: errText,
        });
      }
      return { success: false, error: errText };
    } finally {
      if (scrapeRequestId === latestScrapeRequestIdRef.current) {
        scrapingClassRef.current = null;
        setIsScraping(false);
        setIsLoadingCache(false);
      }
    }
  };

  return (
    <div className="space-y-6">
      {/* 1. Header & Class Selector (Neo-Brutalism) */}
      <div className="p-4 sm:p-5 rounded-2xl mindx-hero">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <span className="neo-title-icon w-10 h-10 rounded-xl flex items-center justify-center text-xl shrink-0">
              📊
            </span>
            <h1 className="text-xl sm:text-2xl font-black tracking-tight">
              Phiếu Điểm Tổng Kết &amp; BTVN
            </h1>
          </div>

          <div className="flex flex-wrap items-center gap-3">
            <ClassPicker
              scope="running"
              variant="hero"
              value={classCode}
              classes={runningClasses}
              onChange={(val) => {
                setRunningClasses((prev) =>
                  prev.includes(val) ? prev : [val, ...prev]
                );
                setClassCode(val);
                setClassId(val);
              }}
              onRefresh={handleFetchRunningClasses}
              isRefreshing={isFetchingClasses}
              disabled={isScraping || isFetchingClasses || isBatchSyncRunning}
              lastSyncedAt={updatedAt}
              showRefreshButton={false}
            />

            <button
              type="button"
              data-testid="batch-sync-running-classes-btn"
              onClick={() => setBatchTriggerSeq((prev) => prev + 1)}
              disabled={isScraping || isFetchingClasses || isBatchSyncRunning}
              className="neo-btn-yellow flex items-center gap-1.5 px-3.5 py-2 rounded-xl disabled:opacity-50 text-xs sm:text-sm font-black cursor-pointer disabled:cursor-not-allowed"
              title="Tự động quét danh sách các lớp đang dạy trên LMS, lấy điểm mới nhất và đẩy thẳng lên Teaching"
            >
              {isBatchSyncRunning ? (
                <Loader2 className="w-4 h-4 animate-spin shrink-0" />
              ) : (
                <Zap className="w-4 h-4 shrink-0" />
              )}
              <span>
                {isBatchSyncRunning
                  ? batchProgressLabel || "Đang đồng bộ..."
                  : "Đồng bộ tất cả lớp"}
              </span>
            </button>
          </div>
        </div>

        {/* Status Toast */}
        {statusMessage && (
          <div
            className={`mt-4 p-3 rounded-lg flex items-center justify-between text-sm ${
              statusMessage.type === "success"
                ? "bg-emerald-500/10 border border-emerald-500/20 text-emerald-400"
                : statusMessage.type === "error"
                ? "bg-rose-500/10 border border-rose-500/20 text-rose-400"
                : "bg-blue-500/10 border border-blue-500/20 text-blue-400"
            }`}
          >
            <div className="flex items-center gap-2">
              {statusMessage.type === "success" ? (
                <CheckCircle className="w-4 h-4 shrink-0" />
              ) : statusMessage.type === "error" ? (
                <AlertCircle className="w-4 h-4 shrink-0" />
              ) : (
                <Clock className="w-4 h-4 shrink-0" />
              )}
              <span>{statusMessage.text}</span>
            </div>
            <button
              onClick={() => setStatusMessage(null)}
              className="text-xs opacity-60 hover:opacity-100"
            >
              ✕
            </button>
          </div>
        )}
      </div>

      {/* Batch Report Card Sync Progress Panel */}
      <ReportCardBatchSyncPanel
        triggerSeq={batchTriggerSeq}
        activeClassCode={classCode}
        onRunningStateChange={(running, label) => {
          setIsBatchSyncRunning(running);
          setBatchProgressLabel(label);
        }}
        onClassesDiscovered={(codes) => {
          if (codes.length > 0) {
            setRunningClasses((prev) => Array.from(new Set([...codes, ...prev])));
          }
        }}
        onClassProcessed={(doneCode) => {
          if (doneCode.trim().toUpperCase() === activeClassIdRef.current) {
            void loadCachedScores(activeClassIdRef.current);
          }
        }}
        onSelectClass={(nextCode) => {
          setRunningClasses((prev) =>
            prev.includes(nextCode) ? prev : [nextCode, ...prev]
          );
          setClassCode(nextCode);
          setClassId(nextCode);
        }}
      />

      {/* Unified BTVN & Checkpoint Auto-Grader Panel (BTVN B1–B8 & CP1/CP2 — Scale 100 LMS) */}
      <CheckpointGraderPanel
        classId={classId}
        classCode={classCode}
        onGradesSaved={() => {
          void loadCachedScores(classId);
        }}
      />

      {/* Primary View: Phiếu Điểm Tổng Kết (Chuẩn Teaching — BTVN, CP1, CP2 & DEMO) */}
      <TeachingReportCardView
        classId={classId}
        classCode={classCode}
        onSelectClass={(nextCode) => {
          setClassCode(nextCode);
          setClassId(nextCode);
        }}
        scrapeTrigger=""
        onRequestScrapeLms={handleScrapeScores}
        isScrapingExternal={isScraping || isBatchSyncRunning}
      />
    </div>
  );
}
