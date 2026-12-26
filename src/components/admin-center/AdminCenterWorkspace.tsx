"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  ClipboardCheck,
  Filter,
  Loader2,
  PauseCircle,
  RefreshCw,
  Search,
  ShieldCheck,
  Sparkles,
  Square,
  Zap,
} from "lucide-react";
import type {
  AdminAutoSyncRunDto,
  AdminAutoSyncStatusDto,
  AdminCenterOverviewResponse,
  AdminInstructorSummaryDto,
  AdminReportIssueChannel,
  AdminScanProgressState,
} from "@/lib/admin-center/admin-types";
import {
  AdminEmailModals,
  OutboundDispatchGuardBanner,
  type AdminEmailModalRequest,
} from "./AdminEmailModals";
import { AdminTabsContent } from "./AdminTabsContent";
import {
  filterAdminClasses,
  formatAdminShortTimestamp,
  getTeacherConfirmBusyKey,
  sumAdminDeltaChannels,
  type AdminBlockFilter,
  type AdminMilestoneFilter,
  type AdminTabKey,
} from "./admin-ui-helpers";

const AUTO_SYNC_TIME_REGEX = /^([01]\d|2[0-3]):[0-5]\d$/;

function parseAutoSyncTimesInput(raw: string): {
  valid: boolean;
  times: string[];
  error: string | null;
} {
  const parts = String(raw || "")
    .split(/[,\s;]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const unique = new Set<string>();
  for (const part of parts) {
    if (!AUTO_SYNC_TIME_REGEX.test(part)) {
      return {
        valid: false,
        times: [],
        error: `Khung giờ "${part}" không hợp lệ (dùng định dạng 24h HH:MM, VD: 08:00, 20:30).`,
      };
    }
    unique.add(part);
  }
  const sorted = Array.from(unique).sort();
  if (sorted.length > 6) {
    return {
      valid: false,
      times: sorted,
      error: "Chỉ cho phép tối đa 6 khung giờ tự quét mỗi ngày.",
    };
  }
  return { valid: true, times: sorted, error: null };
}

function formatNextAutoSyncHhMm(status: AdminAutoSyncStatusDto | null): string {
  if (!status) return "";
  const slotKey = String(status.nextScheduledSlotKey || "").trim();
  const slotMatch = slotKey.match(/(\d{2}:\d{2})$/);
  if (slotMatch) return slotMatch[1];
  const iso = String(status.nextScheduledAtIso || "").trim();
  if (iso) {
    try {
      const dt = new Date(iso);
      if (!Number.isNaN(dt.getTime())) {
        return new Intl.DateTimeFormat("vi-VN", {
          timeZone: "Asia/Ho_Chi_Minh",
          hour: "2-digit",
          minute: "2-digit",
          hour12: false,
        }).format(dt);
      }
    } catch {}
    if (iso.length >= 16) return iso.slice(11, 16);
  }
  return "";
}

function getLatestAutoSyncNoticeRun(
  status: AdminAutoSyncStatusDto | null
): AdminAutoSyncRunDto | null {
  const runs = status?.recentRuns;
  if (!Array.isArray(runs) || runs.length === 0) return null;
  const latest = runs[0];
  const latestCode = String(latest?.status || "").toUpperCase();
  if (
    latestCode === "MISSED" ||
    latestCode.startsWith("SKIPPED") ||
    latestCode === "FAILED"
  ) {
    return latest;
  }
  return null;
}

function formatAutoSyncRunBadge(run: AdminAutoSyncRunDto): {
  label: string;
  tone: "amber" | "rose" | "emerald" | "slate";
} {
  const code = String(run.status || "").toUpperCase();
  const hhmmMatch = String(run.slotKey || "").match(/(\d{2}:\d{2})$/);
  const hhmm = hhmmMatch ? hhmmMatch[1] : run.slotKey;
  if (code === "MISSED") {
    return { label: `⚠️ Bỏ lỡ ${hhmm}`, tone: "amber" };
  }
  if (code.startsWith("SKIPPED")) {
    return { label: `⏭️ Bỏ qua ${hhmm}`, tone: "amber" };
  }
  if (code === "FAILED") {
    return { label: `⚠️ Lỗi ${hhmm}`, tone: "rose" };
  }
  if (code === "COMPLETED") {
    return { label: `✓ Xong ${hhmm}`, tone: "emerald" };
  }
  if (code === "PARTIAL") {
    return { label: `⚠️ 1 phần ${hhmm}`, tone: "amber" };
  }
  if (code === "RUNNING") {
    return { label: `⏳ Đang quét ${hhmm}`, tone: "slate" };
  }
  return { label: `${code} ${hhmm}`, tone: "slate" };
}

const WEEKLY_DELTA_CHANNELS: readonly AdminReportIssueChannel[] = [
  "ATTENDANCE",
  "SUMMARY",
  "LMS_COMMENT",
  "NX_ZALO_TEACHING",
  "NX_LMS",
  "CHECKPOINT",
];
const BTVN_DELTA_CHANNELS: readonly AdminReportIssueChannel[] = [
  "BTVN_UNGRADED",
  "BTVN_SYNC",
];
const SPCK_DELTA_CHANNELS: readonly AdminReportIssueChannel[] = [
  "SPCK_UPLOAD",
  "SPCK_COMMENT",
];
const GT9_DELTA_CHANNELS: readonly AdminReportIssueChannel[] = ["SPCK_TASKS"];
const MAKEUP_DELTA_CHANNELS: readonly AdminReportIssueChannel[] = [
  "MAKEUP_DEBT",
];

function renderKpiDeltaPill(
  delta: number | null,
  mode: "issue" | "count",
  tooltip: string,
  testId: string
) {
  if (delta === null) return null;

  if (mode === "count") {
    const label =
      delta > 0 ? `▲ +${delta}` : delta < 0 ? `▼ ${delta}` : "0";
    return (
      <span
        data-testid={testId}
        title={tooltip}
        className="inline-flex items-center px-1.5 py-0.5 rounded text-[11px] font-black leading-none bg-slate-200 text-slate-800 border border-slate-500 dark:bg-slate-800 dark:text-slate-100 dark:border-slate-500 shrink-0"
      >
        {label}
      </span>
    );
  }

  if (delta < 0) {
    return (
      <span
        data-testid={testId}
        title={tooltip}
        className="inline-flex items-center px-1.5 py-0.5 rounded text-[11px] font-black leading-none bg-emerald-100 text-emerald-900 border border-emerald-700 dark:bg-emerald-950 dark:text-emerald-200 dark:border-emerald-400 shrink-0"
      >
        ▼ {delta}
      </span>
    );
  }

  if (delta > 0) {
    return (
      <span
        data-testid={testId}
        title={tooltip}
        className="inline-flex items-center px-1.5 py-0.5 rounded text-[11px] font-black leading-none bg-rose-100 text-rose-900 border border-rose-700 dark:bg-rose-950 dark:text-rose-200 dark:border-rose-400 shrink-0"
      >
        ▲ +{delta}
      </span>
    );
  }

  return (
    <span
      data-testid={testId}
      title={tooltip}
      className="inline-flex items-center px-1.5 py-0.5 rounded text-[11px] font-black leading-none bg-slate-200 text-slate-800 border border-slate-500 dark:bg-slate-800 dark:text-slate-100 dark:border-slate-500 shrink-0"
    >
      0
    </span>
  );
}

const TAB_ITEMS: Array<{ key: AdminTabKey; label: string }> = [
  { key: "weekly", label: "1. Vận hành tuần" },
  { key: "btvn", label: "2. BTVN Coding & Đẩy Teaching" },
  { key: "spck", label: "3. Giám sát SPCK (B12–14)" },
  { key: "gt9", label: "4. Lớp > B9 & Tạo Nhiệm vụ SPCK" },
  { key: "instructors", label: "5. Giảng viên, Zalo & Cảnh báo" },
];

function isPlainObject(value: unknown): value is Record<string, any> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * Parses JSON strictly into a plain object and requires both HTTP 2xx and `success === true`
 * so malformed JSON or HTTP 200 `{}` is never misinterpreted as a completed action.
 */
async function readJsonObjectResponse<
  T extends Record<string, any> = Record<string, any>
>(
  res: Response
): Promise<{
  ok: boolean;
  json: Partial<T> & {
    success?: boolean;
    error?: string;
    message?: string;
  };
  invalidJson: boolean;
}> {
  let raw: unknown;
  let invalidJson = false;
  try {
    raw = await res.json();
  } catch {
    invalidJson = true;
  }
  const parsedObj = isPlainObject(raw) ? raw : {};
  if (!isPlainObject(raw)) {
    invalidJson = true;
  }
  return {
    ok: res.ok && !invalidJson && parsedObj.success === true,
    json: parsedObj as Partial<T> & {
      success?: boolean;
      error?: string;
      message?: string;
    },
    invalidJson,
  };
}

function summarizeBatchItemIssues(results: unknown): string {
  if (!Array.isArray(results) || results.length === 0) return "";
  const issues = results
    .filter(
      (item: any) =>
        item &&
        (item.success === false ||
          (typeof item.status === "string" && item.status !== "VERIFIED"))
    )
    .slice(0, 3)
    .map((item: any) => {
      const code = String(item.classCode || "?").trim();
      const detail = String(item.error || item.status || "Lỗi").trim();
      return `${code}: ${detail}`;
    });
  return issues.length > 0 ? ` (${issues.join("; ")})` : "";
}

export function AdminCenterWorkspace() {
  const [overview, setOverview] = useState<AdminCenterOverviewResponse | null>(
    null
  );
  const [loadingInitial, setLoadingInitial] = useState<boolean>(true);
  const [includeMakeup, setIncludeMakeup] = useState<boolean>(true);
  const [activeTab, setActiveTab] = useState<AdminTabKey>("weekly");

  const [blockFilter, setBlockFilter] = useState<AdminBlockFilter>("ALL");
  const [instructorFilter, setInstructorFilter] = useState<string>("");
  const [onlyIssues, setOnlyIssues] = useState<boolean>(false);
  const [milestoneFilter, setMilestoneFilter] =
    useState<AdminMilestoneFilter>("ALL");
  const [searchQuery, setSearchQuery] = useState<string>("");

  const [syncProgressBySession, setSyncProgressBySession] =
    useState<boolean>(true);
  const [isScanTriggerInFlight, setIsScanTriggerInFlight] =
    useState<boolean>(false);
  const [isBatchActionRunning, setIsBatchActionRunning] =
    useState<boolean>(false);
  const [isExportingCsv, setIsExportingCsv] = useState<boolean>(false);
  const [busyClassCode, setBusyClassCode] = useState<string | null>(null);
  const [busyTeacherKey, setBusyTeacherKey] = useState<string | null>(null);

  // Đợt 2B: Auto-Sync Scheduler state (read-only HTTP-only)
  const [autoSyncStatus, setAutoSyncStatus] =
    useState<AdminAutoSyncStatusDto | null>(null);
  const [autoSyncEnabled, setAutoSyncEnabled] = useState<boolean>(false);
  const [autoSyncTimesInput, setAutoSyncTimesInput] =
    useState<string>("08:00, 20:30");
  const [autoSyncIncludeMakeup, setAutoSyncIncludeMakeup] =
    useState<boolean>(true);
  const autoSyncDirtyRef = useRef<boolean>(false);
  const [autoSyncLoading, setAutoSyncLoading] = useState<boolean>(false);
  const [autoSyncSaving, setAutoSyncSaving] = useState<boolean>(false);
  const [autoSyncFeedback, setAutoSyncFeedback] = useState<{
    tone: "success" | "error";
    text: string;
  } | null>(null);

  // Đợt 2B: 2-Step Email & UNKNOWN Reconciliation Modals + Outbound Guard Status
  const [emailModal, setEmailModal] = useState<AdminEmailModalRequest>(null);
  const [dbBackupGuardStatus, setDbBackupGuardStatus] = useState<string | null>(
    null
  );

  const [statusBanner, setStatusBanner] = useState<{
    tone: "info" | "success" | "error";
    text: string;
  } | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const copyTimerRef = useRef<number | null>(null);
  const isMountedRef = useRef<boolean>(true);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const syncAutoSyncFormFromDto = useCallback(
    (dto: AdminAutoSyncStatusDto | null | undefined, forceOverwrite = false) => {
      if (!dto) return;
      setAutoSyncStatus(dto);
      if (forceOverwrite || !autoSyncDirtyRef.current) {
        setAutoSyncEnabled(Boolean(dto.config?.enabled));
        const timesArr = Array.isArray(dto.config?.times)
          ? dto.config.times
          : [];
        setAutoSyncTimesInput(
          timesArr.length > 0 ? timesArr.join(", ") : "08:00, 20:30"
        );
        setAutoSyncIncludeMakeup(
          dto.config?.includeMakeupClasses !== undefined
            ? Boolean(dto.config.includeMakeupClasses)
            : true
        );
        if (forceOverwrite) {
          autoSyncDirtyRef.current = false;
        }
      }
    },
    []
  );

  const fetchAutoSyncStatus = useCallback(
    async (centerCodeOverride?: string) => {
      const code = String(
        centerCodeOverride || overview?.centerCode || "205ALHP"
      )
        .trim()
        .toUpperCase();
      setAutoSyncLoading(true);
      try {
        const res = await fetch(
          `/api/admin-center/auto-sync?centerCode=${encodeURIComponent(code)}`,
          { cache: "no-store" }
        );
        const { ok, json } = await readJsonObjectResponse<{
          status?: AdminAutoSyncStatusDto;
        }>(res);
        if (!isMountedRef.current) return;
        if (ok && isPlainObject(json.status)) {
          syncAutoSyncFormFromDto(
            json.status as AdminAutoSyncStatusDto,
            false
          );
        }
      } catch {
        // Non-blocking: overview already carries autoSyncStatus when wired
      } finally {
        if (isMountedRef.current) {
          setAutoSyncLoading(false);
        }
      }
    },
    [overview?.centerCode, syncAutoSyncFormFromDto]
  );

  const handleSaveAutoSync = async () => {
    setAutoSyncFeedback(null);
    const parsed = parseAutoSyncTimesInput(autoSyncTimesInput);
    if (!parsed.valid) {
      setAutoSyncFeedback({
        tone: "error",
        text: parsed.error || "Khung giờ không hợp lệ.",
      });
      return;
    }
    if (autoSyncEnabled && parsed.times.length === 0) {
      setAutoSyncFeedback({
        tone: "error",
        text: "Cần ít nhất 1 khung giờ HH:MM khi bật lịch tự quét.",
      });
      return;
    }

    const code = String(overview?.centerCode || "205ALHP").trim().toUpperCase();
    setAutoSyncSaving(true);
    try {
      const res = await fetch("/api/admin-center/auto-sync", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          centerCode: code,
          enabled: autoSyncEnabled,
          times: parsed.times,
          includeMakeupClasses: autoSyncIncludeMakeup,
        }),
      });
      const { ok, json, invalidJson } = await readJsonObjectResponse<{
        status?: AdminAutoSyncStatusDto;
      }>(res);
      if (!isMountedRef.current) return;
      if (!ok || !isPlainObject(json.status)) {
        setAutoSyncFeedback({
          tone: "error",
          text:
            json.error ||
            (invalidJson
              ? `Phản hồi lưu lịch tự quét không hợp lệ (HTTP ${res.status}).`
              : `Không thể lưu lịch tự quét (HTTP ${res.status}).`),
        });
        return;
      }
      const savedDto = json.status as AdminAutoSyncStatusDto;
      syncAutoSyncFormFromDto(savedDto, true);
      setAutoSyncFeedback({
        tone: "success",
        text: savedDto.config.enabled
          ? `Đã lưu lịch tự quét (${savedDto.config.times.join(", ")}) — chỉ-đọc HTTP.`
          : "Đã tắt lịch tự quét định kỳ.",
      });
    } catch (err: unknown) {
      if (!isMountedRef.current) return;
      setAutoSyncFeedback({
        tone: "error",
        text:
          err instanceof Error
            ? err.message
            : "Lỗi kết nối khi lưu lịch tự quét.",
      });
    } finally {
      if (isMountedRef.current) {
        setAutoSyncSaving(false);
      }
    }
  };

  const fetchOverview = useCallback(
    async (showMakeup: boolean) => {
      try {
        const qs = `includeMakeup=${showMakeup ? "true" : "false"}`;
        const res = await fetch(`/api/admin-center/overview?${qs}`, {
          cache: "no-store",
        });
        const { ok, json, invalidJson } =
          await readJsonObjectResponse<AdminCenterOverviewResponse>(res);
        if (!isMountedRef.current) return;
        if (!ok) {
          setStatusBanner({
            tone: "error",
            text:
              json.error ||
              (invalidJson
                ? `Phản hồi dữ liệu Admin Center không hợp lệ (HTTP ${res.status}).`
                : `Không tải được dữ liệu Khu vực Admin (HTTP ${res.status}).`),
          });
          return;
        }
        const nextOverview = json as AdminCenterOverviewResponse;
        setOverview(nextOverview);
        if (nextOverview.autoSyncStatus) {
          syncAutoSyncFormFromDto(nextOverview.autoSyncStatus, false);
        }
      } catch (err: any) {
        if (!isMountedRef.current) return;
        setStatusBanner({
          tone: "error",
          text:
            err instanceof Error ? err.message : "Lỗi kết nối máy chủ nội bộ.",
        });
      } finally {
        if (isMountedRef.current) {
          setLoadingInitial(false);
        }
      }
    },
    [syncAutoSyncFormFromDto]
  );

  // Load once on mount, and re-fetch strictly when user toggles includeMakeup
  useEffect(() => {
    void fetchOverview(includeMakeup);
  }, [includeMakeup, fetchOverview]);

  const overviewGuardLocked = Boolean(
    overview?.emailConfigStatus?.outboundDispatchGuardLocked
  );
  const overviewExplicitGuardStatus =
    (
      overview?.emailConfigStatus as
        | { outboundDispatchGuardStatus?: string | null }
        | null
        | undefined
    )?.outboundDispatchGuardStatus || null;

  useEffect(() => {
    if (!overviewGuardLocked) {
      setDbBackupGuardStatus(null);
      return;
    }
    if (overviewExplicitGuardStatus) {
      setDbBackupGuardStatus(overviewExplicitGuardStatus);
      return;
    }
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch("/api/system/db-backup", { cache: "no-store" });
        const { ok, json } = await readJsonObjectResponse<{
          guard?: { status?: string };
        }>(res);
        if (cancelled || !isMountedRef.current) return;
        if (ok && isPlainObject(json.guard) && typeof json.guard.status === "string") {
          setDbBackupGuardStatus(json.guard.status);
        }
      } catch {
        // Fallback heuristic in OutboundDispatchGuardBanner handles missing fetch cleanly
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [overviewGuardLocked, overviewExplicitGuardStatus]);

  const isBackendScanRunning = Boolean(overview?.scanProgress?.isRunning);
  const isScanning = isScanTriggerInFlight || isBackendScanRunning;

  // Strictly NO polling timer while idle; poll 2s ONLY when scan is active
  useEffect(() => {
    if (!isScanning) return;
    const id = window.setInterval(() => {
      void fetchOverview(includeMakeup);
    }, 2000);
    return () => window.clearInterval(id);
  }, [isScanning, includeMakeup, fetchOverview]);

  const handleTriggerScan = async (
    scope: "ALL" | "CODING_ONLY" | "TEACHING_ONLY" | "SINGLE_CLASS",
    classCode?: string
  ) => {
    setStatusBanner({
      tone: "info",
      text:
        scope === "SINGLE_CLASS" && classCode
          ? `Đang quét lại lớp ${classCode}...`
          : scope === "TEACHING_ONLY"
          ? "Đang làm mới lịch tuần & check nhận xét từ Teaching..."
          : scope === "CODING_ONLY"
          ? "Đang quét các lớp Coding của cơ sở..."
          : "Đang quét toàn bộ lớp cơ sở từ LMS Admin & Teaching...",
    });

    if (scope === "SINGLE_CLASS" && classCode) {
      setBusyClassCode(classCode);
    } else {
      setIsScanTriggerInFlight(true);
    }

    try {
      const res = await fetch("/api/admin-center/scan", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          scope,
          ...(classCode ? { classCode } : {}),
          includeMakeup,
        }),
      });
      const { ok, json, invalidJson } = await readJsonObjectResponse(res);
      if (isPlainObject(json.overview)) {
        setOverview(json.overview as AdminCenterOverviewResponse);
      }
      if (!ok) {
        setStatusBanner({
          tone: "error",
          text:
            json.error ||
            (json.status === "PARTIAL"
              ? `Quét cơ sở chỉ hoàn tất một phần (${json.scannedCount ?? 0} lớp); một số dữ liệu gặp lỗi.`
              : invalidJson
              ? `Phản hồi quét cơ sở không hợp lệ (HTTP ${res.status}).`
              : `Quét cơ sở gặp lỗi (HTTP ${res.status}).`),
        });
      } else {
        const failCount = Array.isArray(json.failedClasses)
          ? json.failedClasses.length
          : 0;
        setStatusBanner({
          tone: failCount > 0 ? "info" : "success",
          text:
            json.status === "STOPPED"
              ? `Đã dừng an toàn sau ${json.scannedCount ?? 0} lớp.`
              : `Hoàn tất quét ${json.scannedCount ?? 0} lớp${
                  failCount > 0 ? ` (${failCount} lớp cần kiểm tra lại)` : ""
                }.`,
        });
      }
    } catch (err: any) {
      setStatusBanner({
        tone: "error",
        text: err instanceof Error ? err.message : "Lỗi gọi API quét cơ sở.",
      });
    } finally {
      setIsScanTriggerInFlight(false);
      setBusyClassCode(null);
      await fetchOverview(includeMakeup);
    }
  };

  const handleStopAfterCurrent = async () => {
    try {
      const res = await fetch("/api/admin-center/scan", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "STOP_AFTER_CURRENT" }),
      });
      const { ok, json, invalidJson } = await readJsonObjectResponse(res);
      if (!ok) {
        setStatusBanner({
          tone: "error",
          text:
            json.error ||
            (invalidJson
              ? `Phản hồi lệnh dừng không hợp lệ (HTTP ${res.status}).`
              : `Không gửi được lệnh dừng (HTTP ${res.status}).`),
        });
        return;
      }
      if (isPlainObject(json.scanProgress) && overview) {
        setOverview({
          ...overview,
          scanProgress: json.scanProgress as AdminScanProgressState,
        });
      }
      setStatusBanner({
        tone: "info",
        text: "Đã gửi yêu cầu Dừng sau khi xong lớp hiện tại.",
      });
    } catch (err: any) {
      setStatusBanner({
        tone: "error",
        text: err instanceof Error ? err.message : "Không gửi được lệnh dừng.",
      });
    }
  };

  const handleEmergencyStop = async () => {
    try {
      const res = await fetch("/api/queue/control", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "stop" }),
      });
      const { ok, json, invalidJson } = await readJsonObjectResponse(res);
      if (!ok) {
        setStatusBanner({
          tone: "error",
          text: `Không thể dừng khẩn cấp hàng đợi: ${
            json.error ||
            (invalidJson
              ? `Phản hồi máy chủ không hợp lệ (HTTP ${res.status})`
              : `HTTP ${res.status}`)
          }`,
        });
        return;
      }
      setStatusBanner({
        tone: "error",
        text: "Đã kích hoạt Dừng khẩn cấp hàng đợi.",
      });
      await fetchOverview(includeMakeup);
    } catch (err: any) {
      setStatusBanner({
        tone: "error",
        text: err instanceof Error ? err.message : "Không thể dừng hàng đợi.",
      });
    }
  };

  const handleSyncSingleBtvn = async (classCode: string) => {
    setBusyClassCode(classCode);
    setStatusBanner({
      tone: "info",
      text: `Đang quét lại BTVN LMS và đẩy sang Teaching cho lớp ${classCode}...`,
    });
    try {
      const res = await fetch("/api/admin-center/sync-btvn", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          mode: "SINGLE",
          classCode,
          refreshFromLms: true,
          includeMakeup,
        }),
      });
      const { ok, json, invalidJson } = await readJsonObjectResponse(res);
      if (isPlainObject(json.overview)) {
        setOverview(json.overview as AdminCenterOverviewResponse);
      }
      setStatusBanner({
        tone: ok ? "success" : "error",
        text: ok
          ? `Đã đồng bộ BTVN ${classCode} sang Teaching (${json.pushedScoresCount ?? 0} ô điểm, ${json.matchedCount ?? 0} HV).`
          : json.error ||
            (invalidJson
              ? `Phản hồi đồng bộ BTVN ${classCode} không hợp lệ (HTTP ${res.status}).`
              : `Đồng bộ BTVN ${classCode} chưa hoàn tất (HTTP ${res.status}).`),
      });
    } catch (err: any) {
      setStatusBanner({
        tone: "error",
        text: err instanceof Error ? err.message : "Lỗi đồng bộ BTVN.",
      });
    } finally {
      setBusyClassCode(null);
    }
  };

  const handleSyncBatchBtvn = async (classCodes: string[]) => {
    if (classCodes.length === 0) {
      setStatusBanner({
        tone: "info",
        text: "Không có lớp Coding đủ điều kiện để đồng bộ BTVN.",
      });
      return;
    }
    setIsBatchActionRunning(true);
    setStatusBanner({
      tone: "info",
      text: `Đang quét và đẩy điểm BTVN sang Teaching cho ${classCodes.length} lớp Coding...`,
    });
    try {
      const res = await fetch("/api/admin-center/sync-btvn", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          mode: "BATCH_CODING",
          classCodes,
          refreshFromLms: true,
          includeMakeup,
        }),
      });
      const { ok, json, invalidJson } = await readJsonObjectResponse(res);
      if (isPlainObject(json.overview)) {
        setOverview(json.overview as AdminCenterOverviewResponse);
      }
      const detailSuffix = summarizeBatchItemIssues(json.results);
      if (!ok || (json.failedCount ?? 0) > 0) {
        setStatusBanner({
          tone: "error",
          text: `Đẩy hàng loạt BTVN không hoàn tất: ${
            json.error ||
            (invalidJson
              ? `Phản hồi máy chủ không hợp lệ (HTTP ${res.status})`
              : `${json.verifiedCount ?? 0}/${
                  json.totalTargets ?? classCodes.length
                } lớp đạt, ${json.failedCount ?? 0} lớp lỗi (HTTP ${res.status})`)
          }${detailSuffix}`,
        });
        return;
      }
      setStatusBanner({
        tone: (json.needsAttentionCount ?? 0) > 0 ? "info" : "success",
        text: `Hoàn tất đẩy BTVN Coding: ${json.verifiedCount ?? 0}/${
          json.totalTargets ?? classCodes.length
        } lớp VERIFIED${
          json.needsAttentionCount
            ? `, ${json.needsAttentionCount} lớp cần lưu ý`
            : ""
        }${detailSuffix}.`,
      });
    } catch (err: any) {
      setStatusBanner({
        tone: "error",
        text: err instanceof Error ? err.message : "Lỗi đẩy hàng loạt BTVN.",
      });
    } finally {
      setIsBatchActionRunning(false);
    }
  };

  const handleProvisionSingleSpckTasks = async (classCode: string) => {
    setBusyClassCode(classCode);
    setStatusBanner({
      tone: "info",
      text: `Đang tạo / chuẩn hóa Dự án & 5 nhiệm vụ SPCK trên Teaching cho ${classCode}...`,
    });
    try {
      const res = await fetch("/api/admin-center/provision-spck-tasks", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          mode: "SINGLE",
          classCode,
          syncProgressBySession,
          includeMakeup,
        }),
      });
      const { ok, json, invalidJson } = await readJsonObjectResponse(res);
      if (isPlainObject(json.overview)) {
        setOverview(json.overview as AdminCenterOverviewResponse);
      }
      setStatusBanner({
        tone: ok ? "success" : "error",
        text: ok
          ? `Đã tạo đủ 5 nhiệm vụ SPCK (100%) cho lớp ${classCode} (${json.assignedStudentCount ?? 0} HV).`
          : json.error ||
            (invalidJson
              ? `Phản hồi tạo nhiệm vụ SPCK cho ${classCode} không hợp lệ (HTTP ${res.status}).`
              : `Không thể tạo nhiệm vụ SPCK cho ${classCode} (HTTP ${res.status}).`),
      });
    } catch (err: any) {
      setStatusBanner({
        tone: "error",
        text: err instanceof Error ? err.message : "Lỗi tạo nhiệm vụ SPCK.",
      });
    } finally {
      setBusyClassCode(null);
    }
  };

  const handleProvisionBatchSpckTasks = async (classCodes: string[]) => {
    if (classCodes.length === 0) {
      setStatusBanner({
        tone: "info",
        text: "Không có lớp (> Buổi 9) nào cần tạo nhiệm vụ SPCK.",
      });
      return;
    }
    setIsBatchActionRunning(true);
    setStatusBanner({
      tone: "info",
      text: `Đang tạo Dự án & 5 nhiệm vụ SPCK cho ${classCodes.length} lớp (> Buổi 9)...`,
    });
    try {
      const res = await fetch("/api/admin-center/provision-spck-tasks", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          mode: "BATCH_GT9",
          classCodes,
          syncProgressBySession,
          includeMakeup,
        }),
      });
      const { ok, json, invalidJson } = await readJsonObjectResponse(res);
      if (isPlainObject(json.overview)) {
        setOverview(json.overview as AdminCenterOverviewResponse);
      }
      const detailSuffix = summarizeBatchItemIssues(json.results);
      if (
        !ok ||
        (json.failedCount ?? 0) > 0 ||
        (json.needsAttentionCount ?? 0) > 0
      ) {
        setStatusBanner({
          tone: "error",
          text: `Tạo hàng loạt 5 nhiệm vụ SPCK không hoàn tất: ${
            json.error ||
            (invalidJson
              ? `Phản hồi máy chủ không hợp lệ (HTTP ${res.status})`
              : `${json.verifiedCount ?? 0}/${
                  json.totalTargets ?? classCodes.length
                } lớp đạt, ${json.needsAttentionCount ?? 0} lớp cần xử lý, ${
                  json.failedCount ?? 0
                } lớp lỗi (HTTP ${res.status})`)
          }${detailSuffix}`,
        });
        return;
      }
      setStatusBanner({
        tone: "success",
        text: `Hoàn tất tạo 5 nhiệm vụ SPCK: ${json.verifiedCount ?? 0}/${
          json.totalTargets ?? classCodes.length
        } lớp đạt chuẩn.`,
      });
    } catch (err: any) {
      setStatusBanner({
        tone: "error",
        text: err instanceof Error ? err.message : "Lỗi tạo hàng loạt SPCK.",
      });
    } finally {
      setIsBatchActionRunning(false);
    }
  };

  const handleCopyText = async (key: string, text: string) => {
    try {
      if (navigator?.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
      } else {
        const el = document.createElement("textarea");
        el.value = text;
        el.style.position = "fixed";
        el.style.opacity = "0";
        document.body.appendChild(el);
        el.select();
        document.execCommand("copy");
        document.body.removeChild(el);
      }
      setCopiedKey(key);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => {
        setCopiedKey(null);
      }, 2200);
    } catch {
      setStatusBanner({
        tone: "error",
        text: "Trình duyệt không cho phép copy tự động; vui lòng thử lại.",
      });
    }
  };

  const handleExportCsv = async () => {
    const centerCode = (overview?.centerCode || "205ALHP").trim().toUpperCase();
    const snapshotId = String(overview?.latestSnapshot?.snapshotId || "").trim();
    setIsExportingCsv(true);
    try {
      const qs = new URLSearchParams({
        centerCode,
        viewIncludeMakeup: includeMakeup ? "true" : "false",
      });
      if (snapshotId) {
        qs.set("snapshotId", snapshotId);
      }
      const res = await fetch(`/api/admin-center/export-csv?${qs.toString()}`, {
        cache: "no-store",
      });
      if (!isMountedRef.current) return;
      if (!res.ok) {
        let errCode = "";
        let errMsg = "";
        try {
          const parsed = await res.json();
          if (isPlainObject(parsed)) {
            errCode = String(parsed.code || "").trim();
            errMsg = String(parsed.error || "").trim();
          }
        } catch {}
        if (res.status === 404 || errCode === "NO_SNAPSHOT_AVAILABLE") {
          setStatusBanner({
            tone: "info",
            text:
              errMsg ||
              "Chưa có bản chụp quét hoàn tất nào để xuất CSV. Vui lòng bấm Quét toàn cơ sở trước.",
          });
        } else {
          setStatusBanner({
            tone: "error",
            text: errMsg || `Không thể xuất báo cáo CSV (HTTP ${res.status}).`,
          });
        }
        return;
      }

      const disposition = res.headers.get("Content-Disposition") || "";
      const filenameMatch = disposition.match(/filename="([^"]+)"/i);
      const filename =
        filenameMatch?.[1] || `admin-center-${centerCode.toLowerCase()}.csv`;
      const rowCount = res.headers.get("X-Admin-Csv-Row-Count");
      const blob = await res.blob();
      if (!isMountedRef.current) return;

      const blobUrl = window.URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = blobUrl;
      anchor.download = filename;
      anchor.style.display = "none";
      document.body.appendChild(anchor);
      anchor.click();
      document.body.removeChild(anchor);
      window.setTimeout(() => {
        window.URL.revokeObjectURL(blobUrl);
      }, 1000);

      setStatusBanner({
        tone: "success",
        text: rowCount
          ? `Đã tải xuống ${filename} (${rowCount} dòng báo cáo sạch, 0 PII).`
          : `Đã tải xuống ${filename}.`,
      });
    } catch (err: any) {
      if (!isMountedRef.current) return;
      setStatusBanner({
        tone: "error",
        text:
          err instanceof Error
            ? err.message
            : "Lỗi kết nối khi xuất báo cáo CSV.",
      });
    } finally {
      if (isMountedRef.current) {
        setIsExportingCsv(false);
      }
    }
  };

  const handleConfirmTeacherLink = async (
    exactNameTones: string,
    lmsTeacherId: string
  ) => {
    const cleanName = String(exactNameTones || "").trim();
    const cleanId = String(lmsTeacherId || "").trim();
    if (!cleanName || !cleanId) return;

    const busyKey = getTeacherConfirmBusyKey(cleanName, cleanId);
    const centerCode = (overview?.centerCode || "205ALHP").trim().toUpperCase();
    setBusyTeacherKey(busyKey);
    setStatusBanner({
      tone: "info",
      text: `Đang xác nhận liên kết danh tính giáo viên "${cleanName}"...`,
    });
    try {
      const res = await fetch("/api/admin-center/teacher-links", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          centerCode,
          exactNameTones: cleanName,
          lmsTeacherId: cleanId,
        }),
      });
      const { ok, json, invalidJson } = await readJsonObjectResponse(res);
      if (!isMountedRef.current) return;
      if (!ok) {
        setStatusBanner({
          tone: "error",
          text:
            json.error ||
            (invalidJson
              ? `Phản hồi xác nhận liên kết giáo viên không hợp lệ (HTTP ${res.status}).`
              : `Không thể xác nhận liên kết giáo viên (HTTP ${res.status}).`),
        });
        return;
      }
      setStatusBanner({
        tone: "success",
        text: `Đã xác nhận liên kết danh tính cho giáo viên "${cleanName}".`,
      });
      await fetchOverview(includeMakeup);
    } catch (err: any) {
      if (!isMountedRef.current) return;
      setStatusBanner({
        tone: "error",
        text:
          err instanceof Error
            ? err.message
            : "Lỗi kết nối khi xác nhận liên kết giáo viên.",
      });
    } finally {
      if (isMountedRef.current) {
        setBusyTeacherKey(null);
      }
    }
  };

  const allClasses = useMemo(() => overview?.classes || [], [overview]);
  const instructorOptions = useMemo(() => {
    const names = new Set<string>();
    for (const c of allClasses) {
      if (c.mainTeacher) names.add(c.mainTeacher);
      if (c.assistantTeacher) names.add(c.assistantTeacher);
    }
    return Array.from(names).sort((a, b) => a.localeCompare(b, "vi"));
  }, [allClasses]);

  const filteredClasses = useMemo(
    () =>
      filterAdminClasses(
        allClasses,
        {
          blockFilter,
          instructorFilter,
          onlyIssues,
          milestoneFilter,
          searchQuery,
        },
        activeTab
      ),
    [
      allClasses,
      blockFilter,
      instructorFilter,
      onlyIssues,
      milestoneFilter,
      searchQuery,
      activeTab,
    ]
  );

  const scanProgress = overview?.scanProgress;
  const kpis = overview?.kpis;
  const deltaReport = overview?.deltaReport ?? null;
  const hasComparableDelta = Boolean(deltaReport && deltaReport.comparable);
  const prevSnapshotLabel = hasComparableDelta
    ? formatAdminShortTimestamp(deltaReport?.previousCreatedAt)
    : "";
  const deltaTooltipSuffix = hasComparableDelta
    ? prevSnapshotLabel
      ? `So với mốc ${prevSnapshotLabel}`
      : "So với bản chụp trước"
    : deltaReport?.incomparableReason
    ? `Chưa đủ mốc Delta (${deltaReport.incomparableReason})`
    : "Chưa đủ mốc Delta";

  const rolloverMeta = deltaReport as
    | (NonNullable<typeof deltaReport> & {
        sessionRolloverExcludedCount?: number;
        sessionRolloverClasses?: string[];
      })
    | null;
  const sessionRolloverExcludedCount = hasComparableDelta
    ? Number(rolloverMeta?.sessionRolloverExcludedCount || 0)
    : 0;
  const sessionRolloverClassesCount =
    hasComparableDelta && Array.isArray(rolloverMeta?.sessionRolloverClasses)
      ? rolloverMeta.sessionRolloverClasses.length
      : 0;
  const sessionRolloverNote =
    sessionRolloverExcludedCount > 0 || sessionRolloverClassesCount > 0
      ? ` • Đã loại trừ ${
          sessionRolloverExcludedCount > 0
            ? `${sessionRolloverExcludedCount} mục`
            : `${sessionRolloverClassesCount} lớp`
        } sang buổi mới`
      : "";

  const totalClassesDelta = hasComparableDelta
    ? (deltaReport?.newClasses?.length ?? 0) -
      (deltaReport?.removedClasses?.length ?? 0)
    : null;
  const weeklyOpsDelta = sumAdminDeltaChannels(
    deltaReport,
    WEEKLY_DELTA_CHANNELS
  );
  const btvnDelta = sumAdminDeltaChannels(deltaReport, BTVN_DELTA_CHANNELS);
  const spckDelta = sumAdminDeltaChannels(deltaReport, SPCK_DELTA_CHANNELS);
  const gt9Delta = sumAdminDeltaChannels(deltaReport, GT9_DELTA_CHANNELS);
  const makeupDelta = sumAdminDeltaChannels(deltaReport, MAKEUP_DELTA_CHANNELS);

  const pct =
    scanProgress && scanProgress.totalClasses > 0
      ? Math.round(
          (scanProgress.scannedClasses / scanProgress.totalClasses) * 100
        )
      : 0;

  const effectiveCenterCode = String(overview?.centerCode || "205ALHP")
    .trim()
    .toUpperCase();
  const effectiveAutoSyncStatus =
    autoSyncStatus ?? overview?.autoSyncStatus ?? null;
  const isAutoSyncLiveEnabled = Boolean(
    effectiveAutoSyncStatus?.config?.enabled
  );
  const nextAutoSyncHhMm = formatNextAutoSyncHhMm(effectiveAutoSyncStatus);
  const latestAutoSyncNoticeRun = getLatestAutoSyncNoticeRun(
    effectiveAutoSyncStatus
  );
  const latestAutoSyncNoticeBadge = latestAutoSyncNoticeRun
    ? formatAutoSyncRunBadge(latestAutoSyncNoticeRun)
    : null;
  const unresolvedEmailAudits = overview?.unresolvedEmailAudits || [];

  return (
    <div className="space-y-4 py-1">
      {/* Header Control Banner (Neo-Brutalism) */}
      <div className="mindx-hero rounded-2xl p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2.5">
              <span className="neo-title-icon w-9 h-9 rounded-xl flex items-center justify-center shrink-0">
                <ShieldCheck className="w-5 h-5" />
              </span>
              <h1 className="text-lg sm:text-xl font-black">
                Quản lý Cơ sở Admin — {overview?.centerCode || "205ALHP"}
              </h1>
              {(!overview?.centerCode || overview.centerCode.toUpperCase() === "205ALHP") && (
                <span className="neo-pill-substatus px-2.5 py-0.5 rounded-full text-xs font-extrabold">
                  205A Lê Hồng Phong
                </span>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-3 text-xs font-semibold pl-11">
              <span>
                Admin LMS:{" "}
                <strong
                  className={
                    overview?.hasAdminLmsAuth
                      ? "text-emerald-700 dark:text-emerald-300"
                      : "text-rose-700 dark:text-rose-300"
                  }
                >
                  {overview?.hasAdminLmsAuth
                    ? overview.adminLmsUsernameMasked || "Đã cấu hình"
                    : "Chưa cấu hình"}
                </strong>
              </span>
              <span>
                Teaching:{" "}
                <strong>
                  {overview?.adminTeachingUsernameMasked || "Chưa cấu hình"}
                </strong>
              </span>
              {overview?.latestScanRun && (
                <span>
                  Quét:{" "}
                  <strong>
                    {overview.latestScanRun.finishedAt
                      ? overview.latestScanRun.finishedAt
                          .slice(0, 16)
                          .replace("T", " ")
                      : overview.latestScanRun.status}
                  </strong>{" "}
                  ({overview.latestScanRun.scannedClasses}/
                  {overview.latestScanRun.totalClasses} lớp)
                </span>
              )}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={isScanning || isBatchActionRunning}
              onClick={() => handleTriggerScan("ALL")}
              className="neo-btn-yellow inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs sm:text-sm font-black disabled:opacity-50 cursor-pointer"
            >
              {isScanning ? (
                <Loader2 className="w-4 h-4 animate-spin" />
              ) : (
                <RefreshCw className="w-4 h-4" />
              )}
              Quét toàn cơ sở
            </button>
            <button
              type="button"
              disabled={isScanning || isBatchActionRunning}
              onClick={() => handleTriggerScan("CODING_ONLY")}
              className="neo-btn-neutral inline-flex items-center gap-1.5 px-3 py-2 rounded-xl text-xs font-extrabold disabled:opacity-50 cursor-pointer"
            >
              💻 Quét Coding
            </button>
            <button
              type="button"
              disabled={isScanning || isBatchActionRunning}
              onClick={() => handleTriggerScan("TEACHING_ONLY")}
              className="neo-btn-neutral inline-flex items-center gap-1.5 px-3 py-2 rounded-xl text-xs font-extrabold disabled:opacity-50 cursor-pointer"
            >
              <Zap className="w-3.5 h-3.5 text-sky-600 dark:text-sky-400" />
              Làm mới Teaching
            </button>
            <button
              type="button"
              data-testid="admin-export-csv-btn"
              disabled={isExportingCsv || isScanning || isBatchActionRunning}
              onClick={handleExportCsv}
              title={
                overview?.latestSnapshot?.createdAt
                  ? `Tải báo cáo CSV sạch (0 tên học viên) từ bản chụp lúc ${formatAdminShortTimestamp(
                      overview.latestSnapshot.createdAt
                    )}`
                  : "Tải báo cáo CSV sạch (0 tên học viên) từ bản chụp quét toàn cơ sở gần nhất"
              }
              className="neo-btn-neutral inline-flex items-center gap-1.5 px-3 py-2 rounded-xl text-xs font-extrabold disabled:opacity-50 cursor-pointer"
            >
              {isExportingCsv && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
              📥 Xuất CSV
            </button>
            <button
              type="button"
              data-testid="admin-manager-email-btn"
              disabled={isScanning || isBatchActionRunning}
              onClick={() => setEmailModal({ type: "MANAGER_REPORT" })}
              title="Mở hộp thoại xem trước & gửi Email Báo cáo Quản lý (2 bước xác nhận, đính kèm CSV 0 tên học viên)"
              className="neo-btn-blue mindx-dark-keep inline-flex items-center gap-1.5 px-3 py-2 rounded-xl text-xs font-black disabled:opacity-50 cursor-pointer"
            >
              📧 Email Quản lý
            </button>
          </div>
        </div>

        {/* Outbound Dispatch Guard Init / Reconcile-Unlock Action Banner */}
        {overviewGuardLocked && (
          <OutboundDispatchGuardBanner
            testId="admin-workspace-outbound-guard-banner"
            guardStatus={overviewExplicitGuardStatus || dbBackupGuardStatus}
            guardReason={
              overview?.emailConfigStatus?.outboundDispatchGuardReason ?? null
            }
            onResolved={async () => {
              setDbBackupGuardStatus(null);
              setStatusBanner({
                tone: "success",
                text: "Đã khởi tạo / mở khóa mốc gửi Email ra ngoài thành công.",
              });
              await fetchOverview(includeMakeup);
            }}
          />
        )}

        {/* Unresolved UNKNOWN / SENDING Email Reconciliation Alert Bar */}
        {unresolvedEmailAudits.length > 0 && (
          <div
            data-testid="admin-unresolved-email-alert"
            className="rounded-xl px-3.5 py-2 text-xs font-bold flex flex-wrap items-center justify-between gap-2 border-2 border-[#0f172a] border-l-[6px] border-l-rose-600 bg-rose-50 text-rose-950 shadow-[2px_2px_0px_#0f172a] dark:border-rose-400 dark:border-l-rose-400 dark:bg-rose-950 dark:text-rose-100 dark:shadow-[2px_2px_0px_#020617]"
          >
            <div className="flex items-center gap-2">
              <AlertTriangle className="w-4 h-4 shrink-0 text-rose-700 dark:text-rose-300" />
              <span>
                Có <strong>{unresolvedEmailAudits.length}</strong> email chưa rõ
                kết quả (UNKNOWN/SENDING) — đang khóa gửi lại cho người nhận
                tương ứng.
              </span>
            </div>
            <button
              type="button"
              data-testid="admin-open-reconcile-modal-btn"
              onClick={() => setEmailModal({ type: "RECONCILE" })}
              className="neo-btn-yellow mindx-dark-keep inline-flex items-center gap-1 px-3 py-1 rounded-lg text-xs font-black cursor-pointer"
            >
              🔍 Đối chiếu Email chưa rõ ({unresolvedEmailAudits.length})
            </button>
          </div>
        )}

        {/* Collapsible 1-line Auto-Sync Scheduler Bar (Read-Only HTTP-Only) */}
        <details
          data-testid="admin-auto-sync-details"
          className="neo-details-bar rounded-xl px-3.5 py-2 text-xs"
          onToggle={(ev) => {
            if (ev.currentTarget.open && !autoSyncLoading) {
              void fetchAutoSyncStatus(effectiveCenterCode);
            }
          }}
        >
          <summary className="cursor-pointer select-none flex flex-wrap items-center justify-between gap-2 font-black text-[#0f172a] dark:text-[#fef3c7]">
            <div className="flex flex-wrap items-center gap-2">
              <span>⏰ Lịch tự quét</span>
              <span
                data-testid="admin-auto-sync-status-pill"
                className={`inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-black border ${
                  isAutoSyncLiveEnabled
                    ? "bg-emerald-100 text-emerald-900 border-emerald-700 dark:bg-emerald-950 dark:text-emerald-200 dark:border-emerald-400"
                    : "bg-slate-200 text-slate-900 border-slate-600 dark:bg-slate-800 dark:text-slate-100 dark:border-slate-500"
                }`}
              >
                {isAutoSyncLiveEnabled
                  ? nextAutoSyncHhMm
                    ? `Bật · Kế tiếp ${nextAutoSyncHhMm}`
                    : "Bật"
                  : "Tắt"}
              </span>
              {effectiveAutoSyncStatus?.activeLock && (
                <span
                  data-testid="admin-auto-sync-lock-pill"
                  title={`Đang giữ khóa quét (${effectiveAutoSyncStatus.activeLock.mode})`}
                  className="inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-bold border bg-sky-100 text-sky-900 border-sky-700 dark:bg-sky-950 dark:text-sky-200 dark:border-sky-400"
                >
                  🔒 Đang khóa quét
                </span>
              )}
              {latestAutoSyncNoticeBadge && latestAutoSyncNoticeRun && (
                <span
                  data-testid="admin-auto-sync-notice-badge"
                  title={
                    latestAutoSyncNoticeRun.reason ||
                    "Trạng thái lượt tự quét gần nhất"
                  }
                  className={`inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-bold border ${
                    latestAutoSyncNoticeBadge.tone === "rose"
                      ? "bg-rose-100 text-rose-900 border-rose-700 dark:bg-rose-950 dark:text-rose-200 dark:border-rose-400"
                      : "bg-amber-100 text-amber-900 border-amber-700 dark:bg-amber-950 dark:text-amber-200 dark:border-amber-400"
                  }`}
                >
                  {latestAutoSyncNoticeBadge.label}
                </span>
              )}
            </div>
            <span
              title="Lịch tự quét chạy 100% HTTP chỉ-đọc: không mở trình duyệt, không gửi email, không nộp Form, không tự xóa lớp"
              className="text-[11px] font-extrabold text-slate-800 dark:text-amber-100"
            >
              Chỉ-đọc HTTP · 0 Email/Form/Dọn lớp
            </span>
          </summary>

          <div className="mt-2.5 pt-2.5 border-t-2 border-[#0f172a]/20 dark:border-amber-500/40 space-y-2.5">
            <div className="flex flex-wrap items-center gap-2.5">
              <label className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border-2 border-[#0f172a] dark:border-slate-500 bg-white dark:bg-[#0b1324] text-[#0f172a] dark:text-[#f8fafc] font-black cursor-pointer">
                <input
                  type="checkbox"
                  data-testid="admin-auto-sync-enabled-toggle"
                  checked={autoSyncEnabled}
                  disabled={autoSyncSaving}
                  onChange={(e) => {
                    autoSyncDirtyRef.current = true;
                    setAutoSyncEnabled(e.target.checked);
                  }}
                />
                <span>Bật tự quét</span>
              </label>

              <label className="inline-flex items-center gap-1.5 font-bold text-[#0f172a] dark:text-[#fef3c7]">
                <span>Khung giờ (VN):</span>
                <input
                  type="text"
                  data-testid="admin-auto-sync-times-input"
                  value={autoSyncTimesInput}
                  disabled={autoSyncSaving}
                  onChange={(e) => {
                    autoSyncDirtyRef.current = true;
                    setAutoSyncTimesInput(e.target.value);
                  }}
                  placeholder="08:00, 20:30"
                  title="Nhập các mốc giờ 24h HH:MM cách nhau bằng dấu phẩy (tối đa 6 mốc, giờ Việt Nam)"
                  className="w-44 sm:w-56 px-2.5 py-1.5 rounded-lg text-xs font-mono font-bold bg-white text-[#0f172a] dark:bg-[#0b1324] dark:text-[#f8fafc] border-2 border-[#0f172a] dark:border-slate-500"
                />
              </label>

              <label
                title="Phạm vi thu thập lớp học bù (-HB) của lịch tự quét trên máy chủ"
                className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border-2 border-[#0f172a] dark:border-slate-500 bg-white dark:bg-[#0b1324] text-[#0f172a] dark:text-[#f8fafc] font-bold cursor-pointer"
              >
                <input
                  type="checkbox"
                  data-testid="admin-auto-sync-makeup-checkbox"
                  checked={autoSyncIncludeMakeup}
                  disabled={autoSyncSaving}
                  onChange={(e) => {
                    autoSyncDirtyRef.current = true;
                    setAutoSyncIncludeMakeup(e.target.checked);
                  }}
                />
                <span>Bao gồm lớp học bù (-HB)</span>
              </label>

              <button
                type="button"
                data-testid="admin-auto-sync-save-btn"
                disabled={autoSyncSaving}
                onClick={() => void handleSaveAutoSync()}
                className="neo-btn-emerald mindx-dark-keep inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-black disabled:opacity-50 cursor-pointer"
              >
                {autoSyncSaving && (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                )}
                💾 Lưu lịch
              </button>
            </div>

            {autoSyncFeedback && (
              <div
                data-testid="admin-auto-sync-feedback"
                className={`px-2.5 py-1.5 rounded-lg border-2 font-bold ${
                  autoSyncFeedback.tone === "success"
                    ? "border-emerald-700 dark:border-emerald-400 bg-emerald-100 dark:bg-emerald-950 text-emerald-900 dark:text-emerald-100"
                    : "border-rose-700 dark:border-rose-400 bg-rose-100 dark:bg-rose-950 text-rose-900 dark:text-rose-100"
                }`}
              >
                {autoSyncFeedback.text}
              </div>
            )}

            {Array.isArray(effectiveAutoSyncStatus?.recentRuns) &&
              effectiveAutoSyncStatus.recentRuns.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5 text-[11px] font-bold">
                  <span className="text-[#0f172a] dark:text-[#fef3c7]">
                    Gần đây:
                  </span>
                  {effectiveAutoSyncStatus.recentRuns.slice(0, 3).map((run, idx) => {
                    const badge = formatAutoSyncRunBadge(run);
                    return (
                      <span
                        key={`${run.slotKey}_${idx}`}
                        title={`${run.slotKey} · ${run.status}${
                          run.reason ? ` — ${run.reason}` : ""
                        }`}
                        className={`inline-flex items-center px-2 py-0.5 rounded-full border ${
                          badge.tone === "emerald"
                            ? "bg-emerald-100 text-emerald-900 border-emerald-700 dark:bg-emerald-950 dark:text-emerald-200 dark:border-emerald-400"
                            : badge.tone === "rose"
                            ? "bg-rose-100 text-rose-900 border-rose-700 dark:bg-rose-950 dark:text-rose-200 dark:border-rose-400"
                            : badge.tone === "amber"
                            ? "bg-amber-100 text-amber-900 border-amber-700 dark:bg-amber-950 dark:text-amber-200 dark:border-amber-400"
                            : "bg-slate-200 text-slate-900 border-slate-600 dark:bg-slate-800 dark:text-slate-100 dark:border-slate-500"
                        }`}
                      >
                        {badge.label}
                      </span>
                    );
                  })}
                </div>
              )}
          </div>
        </details>

        {/* Snapshot Stale Warning Strip */}
        {overview?.snapshotStaleAfterMutation && (
          <div
            data-testid="admin-snapshot-stale-strip"
            className="neo-details-bar rounded-lg px-3 py-2 text-xs font-bold flex items-center gap-2"
          >
            <AlertTriangle className="w-4 h-4 shrink-0" />
            <span>
              Bảng vận hành đã thay đổi sau bản chụp chốt
              {overview.latestSnapshot?.createdAt
                ? ` (${formatAdminShortTimestamp(
                    overview.latestSnapshot.createdAt
                  )})`
                : ""}
              {" — "}bấm <strong>Quét toàn cơ sở</strong> để cập nhật CSV &amp; Delta.
            </span>
          </div>
        )}

        {/* Active Scan Progress Bar */}
        {isScanning && (
          <div className="p-3 rounded-xl bg-[var(--surface-subtle)] border border-amber-500/40 space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <div className="font-bold flex items-center gap-2">
                <Loader2 className="w-4 h-4 animate-spin text-amber-500" />
                <span>
                  Đang quét cơ sở:{" "}
                  {scanProgress?.scannedClasses ?? 0}/
                  {scanProgress?.totalClasses || "?"} lớp
                  {scanProgress?.currentClassCode
                    ? ` — Đang xử lý: ${scanProgress.currentClassCode}`
                    : ""}
                </span>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={handleStopAfterCurrent}
                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-xs font-bold bg-amber-500/20 text-amber-800 dark:text-amber-200 border border-amber-500/40"
                >
                  <PauseCircle className="w-3.5 h-3.5" /> Dừng sau lớp này
                </button>
                <button
                  type="button"
                  onClick={handleEmergencyStop}
                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-xs font-bold bg-rose-600 text-white"
                >
                  <Square className="w-3.5 h-3.5" /> Dừng khẩn cấp
                </button>
              </div>
            </div>
            <div className="w-full h-2 rounded-full bg-slate-200 dark:bg-slate-700 overflow-hidden">
              <div
                className="h-full bg-amber-500 transition-all duration-300"
                style={{ width: `${Math.max(4, pct)}%` }}
              />
            </div>
          </div>
        )}

        {/* Status feedback banner */}
        {statusBanner && (
          <div
            className={`px-3 py-2 rounded-lg text-xs font-semibold flex items-center gap-2 border ${
              statusBanner.tone === "success"
                ? "bg-emerald-500/15 border-emerald-500/40 text-emerald-800 dark:text-emerald-200"
                : statusBanner.tone === "error"
                ? "bg-rose-500/15 border-rose-500/40 text-rose-800 dark:text-rose-200"
                : "bg-sky-500/15 border-sky-500/40 text-sky-800 dark:text-sky-200"
            }`}
          >
            {statusBanner.tone === "success" ? (
              <CheckCircle2 className="w-4 h-4 shrink-0" />
            ) : (
              <AlertTriangle className="w-4 h-4 shrink-0" />
            )}
            <span>{statusBanner.text}</span>
          </div>
        )}
      </div>

      {/* 6 Clickable KPI Cards (Neo-Brutalism — Zero 3rd line clutter) */}
      <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-6 gap-2.5">
        <button
          type="button"
          onClick={() => {
            setActiveTab("weekly");
            setOnlyIssues(false);
            setMilestoneFilter("ALL");
          }}
          title={`${kpis?.codingClasses ?? 0} Coding • ${kpis?.roboticsClasses ?? 0} Robotics • ${deltaTooltipSuffix}`}
          className="neo-ws-card neo-ws-blue rounded-xl p-3 text-left cursor-pointer"
        >
          <div className="text-[11px] font-bold text-slate-700 dark:text-slate-300">
            Tổng lớp cơ sở
          </div>
          <div className="flex items-baseline justify-between gap-1.5 mt-0.5">
            <div className="text-2xl font-black">
              {kpis?.totalClasses ?? 0}
            </div>
            {renderKpiDeltaPill(
              totalClassesDelta,
              "count",
              `${deltaTooltipSuffix} (+${deltaReport?.newClasses?.length ?? 0} mới, -${deltaReport?.removedClasses?.length ?? 0} kết thúc)`,
              "admin-kpi-delta-total-classes"
            )}
          </div>
        </button>

        <button
          type="button"
          onClick={() => {
            setActiveTab("weekly");
            setOnlyIssues(true);
            setMilestoneFilter("ALL");
          }}
          title={`Điểm danh, Nhận xét, 48h, Checkpoint • ${deltaTooltipSuffix}${sessionRolloverNote}`}
          className="neo-ws-card neo-ws-amber rounded-xl p-3 text-left cursor-pointer"
        >
          <div className="text-[11px] font-bold text-slate-700 dark:text-slate-300">
            Vận hành tuần
          </div>
          <div className="flex items-baseline justify-between gap-1.5 mt-0.5">
            <div className="text-2xl font-black text-amber-700 dark:text-amber-300">
              {kpis?.weeklyOpsIssuesCount ?? 0}
            </div>
            {renderKpiDeltaPill(
              weeklyOpsDelta,
              "issue",
              `Biến động đầu việc Vận hành tuần • ${deltaTooltipSuffix}${sessionRolloverNote}`,
              "admin-kpi-delta-weekly"
            )}
          </div>
        </button>

        <button
          type="button"
          onClick={() => {
            setActiveTab("btvn");
            setBlockFilter("CODING");
            setOnlyIssues(true);
            setMilestoneFilter("ALL");
          }}
          title={`${kpis?.codingUngradedSubmissionsTotal ?? 0} bài chờ chấm • ${deltaTooltipSuffix}`}
          className="neo-ws-card neo-ws-amber rounded-xl p-3 text-left cursor-pointer"
        >
          <div className="text-[11px] font-bold text-slate-700 dark:text-slate-300">
            BTVN Coding
          </div>
          <div className="flex items-baseline justify-between gap-1.5 mt-0.5">
            <div className="text-2xl font-black text-rose-700 dark:text-rose-300">
              {kpis?.codingBtvnIssuesCount ?? 0}
            </div>
            {renderKpiDeltaPill(
              btvnDelta,
              "issue",
              `Biến động đầu việc BTVN Coding • ${deltaTooltipSuffix}`,
              "admin-kpi-delta-btvn"
            )}
          </div>
        </button>

        <button
          type="button"
          onClick={() => {
            setActiveTab("spck");
            setOnlyIssues(true);
            setMilestoneFilter("ALL");
          }}
          title={`Thiếu SPCK / Nhận xét (Buổi 12–14) • ${deltaTooltipSuffix}`}
          className="neo-ws-card neo-ws-amber rounded-xl p-3 text-left cursor-pointer"
        >
          <div className="text-[11px] font-bold text-slate-700 dark:text-slate-300">
            Thiếu SPCK (B12–14)
          </div>
          <div className="flex items-baseline justify-between gap-1.5 mt-0.5">
            <div className="text-2xl font-black text-amber-700 dark:text-amber-300">
              {kpis?.spckAuditIssuesCount ?? 0}
            </div>
            {renderKpiDeltaPill(
              spckDelta,
              "issue",
              `Biến động đầu việc SPCK (B12–14) • ${deltaTooltipSuffix}`,
              "admin-kpi-delta-spck"
            )}
          </div>
        </button>

        <button
          type="button"
          onClick={() => {
            setActiveTab("gt9");
            setOnlyIssues(true);
            setMilestoneFilter("ALL");
          }}
          title={`Lớp > Buổi 9 thiếu 5 nhiệm vụ SPCK trên Teaching • ${deltaTooltipSuffix}`}
          className="neo-ws-card neo-ws-purple rounded-xl p-3 text-left cursor-pointer"
        >
          <div className="text-[11px] font-bold text-slate-700 dark:text-slate-300">
            &gt; B9 thiếu 5 NV
          </div>
          <div className="flex items-baseline justify-between gap-1.5 mt-0.5">
            <div className="text-2xl font-black text-purple-700 dark:text-purple-300">
              {kpis?.gt9MissingTasksCount ?? 0} / {kpis?.gt9ClassesTotal ?? 0}
            </div>
            {renderKpiDeltaPill(
              gt9Delta,
              "issue",
              `Biến động nhiệm vụ SPCK (> B9) • ${deltaTooltipSuffix}`,
              "admin-kpi-delta-gt9"
            )}
          </div>
        </button>

        <button
          type="button"
          onClick={() => {
            setActiveTab("instructors");
            setOnlyIssues(false);
            setMilestoneFilter("ALL");
          }}
          title={`${kpis?.rosterMismatchClassesCount ?? 0} lệch HV • ${kpis?.makeupDebtClassesCount ?? 0} học bù • ${deltaTooltipSuffix}`}
          className="neo-ws-card neo-ws-emerald rounded-xl p-3 text-left cursor-pointer"
        >
          <div className="text-[11px] font-bold text-slate-700 dark:text-slate-300">
            Cảnh báo &amp; Nợ bù
          </div>
          <div className="flex items-baseline justify-between gap-1.5 mt-0.5">
            <div className="text-2xl font-black">
              {kpis?.earlyWarningsTotal ?? 0}
            </div>
            {renderKpiDeltaPill(
              makeupDelta,
              "issue",
              `Biến động nợ học bù • ${deltaTooltipSuffix}`,
              "admin-kpi-delta-warnings"
            )}
          </div>
        </button>
      </div>

      {/* Filter Bar */}
      <div className="neo-section-card rounded-xl p-3 flex flex-wrap items-center gap-2.5 text-xs">
        <div className="inline-flex items-center gap-1 font-bold text-[var(--text-secondary)]">
          <Filter className="w-3.5 h-3.5" /> Bộ lọc:
        </div>

        <select
          aria-label="Lọc theo khối"
          value={blockFilter}
          onChange={(e) => setBlockFilter(e.target.value as AdminBlockFilter)}
          className="px-2.5 py-1.5 rounded-lg border border-[var(--border-card)] bg-[var(--surface-card)] font-semibold"
        >
          <option value="ALL">Tất cả khối</option>
          <option value="CODING">Chỉ Coding</option>
          <option value="ROBOTICS">Chỉ Robotics</option>
        </select>

        <select
          aria-label="Lọc theo giảng viên"
          value={instructorFilter}
          onChange={(e) => setInstructorFilter(e.target.value)}
          className="px-2.5 py-1.5 rounded-lg border border-[var(--border-card)] bg-[var(--surface-card)] font-semibold"
        >
          <option value="">Tất cả Giảng viên</option>
          {instructorOptions.map((name) => (
            <option key={name} value={name}>
              {name}
            </option>
          ))}
        </select>

        <select
          aria-label="Lọc theo mốc buổi"
          value={milestoneFilter}
          onChange={(e) =>
            setMilestoneFilter(e.target.value as AdminMilestoneFilter)
          }
          className="px-2.5 py-1.5 rounded-lg border border-[var(--border-card)] bg-[var(--surface-card)] font-semibold"
        >
          <option value="ALL">Mọi giai đoạn</option>
          <option value="GT9">Chỉ lớp &gt; Buổi 9</option>
          <option value="SPCK_STAGE">Chỉ lớp SPCK (B12–14)</option>
        </select>

        <label className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border border-[var(--border-card)] bg-[var(--surface-subtle)] cursor-pointer font-semibold">
          <input
            type="checkbox"
            checked={onlyIssues}
            onChange={(e) => setOnlyIssues(e.target.checked)}
          />
          <span>Chỉ lớp cần xử lý</span>
        </label>

        <label
          data-testid="admin-filter-include-makeup-label"
          title="Bộ lọc hiển thị bảng lớp học bù (-HB). Tắt mục này chỉ ẩn hàng lớp -HB khỏi bảng xem và vẫn giữ nguyên nợ học bù của các lớp chính."
          className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border border-[var(--border-card)] bg-[var(--surface-subtle)] cursor-pointer font-semibold"
        >
          <input
            type="checkbox"
            checked={includeMakeup}
            onChange={(e) => setIncludeMakeup(e.target.checked)}
          />
          <span>Hiện lớp học bù (-HB)</span>
        </label>

        <div className="relative flex-1 min-w-[180px]">
          <Search className="w-3.5 h-3.5 absolute left-2.5 top-1/2 -translate-y-1/2 text-[var(--text-secondary)]" />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Tìm mã lớp, GV, ca học..."
            className="w-full pl-8 pr-3 py-1.5 rounded-lg border border-[var(--border-card)] bg-[var(--surface-card)]"
          />
        </div>
      </div>

      {/* 5 Tabs Navigation */}
      <div className="flex flex-wrap gap-2 pb-1">
        {TAB_ITEMS.map((tab) => {
          const isActive = activeTab === tab.key;
          return (
            <button
              key={tab.key}
              type="button"
              onClick={() => setActiveTab(tab.key)}
              className={`px-3.5 py-2 rounded-xl text-xs sm:text-sm cursor-pointer ${
                isActive ? "neo-tab-active" : "neo-tab-idle"
              }`}
            >
              {tab.label}
            </button>
          );
        })}
      </div>

      {/* Main Tab Body */}
      {loadingInitial && !overview ? (
        <div className="mindx-card rounded-xl p-10 flex items-center justify-center gap-2 text-sm text-[var(--text-secondary)]">
          <Loader2 className="w-5 h-5 animate-spin text-amber-500" />
          <span>Đang tải dữ liệu cơ sở...</span>
        </div>
      ) : (
        <AdminTabsContent
          activeTab={activeTab}
          classes={filteredClasses}
          instructors={overview?.instructors || []}
          campusZaloSummaryText={overview?.campusZaloSummaryText || ""}
          teachingBaseOrigin={
            overview?.teachingBaseOrigin || "https://teachingmindx.top"
          }
          syncProgressBySession={syncProgressBySession}
          onToggleSyncProgressBySession={setSyncProgressBySession}
          busyClassCode={busyClassCode}
          isBatchActionRunning={isBatchActionRunning}
          onRescanSingleClass={(code) => handleTriggerScan("SINGLE_CLASS", code)}
          onSyncSingleBtvn={handleSyncSingleBtvn}
          onSyncBatchBtvn={handleSyncBatchBtvn}
          onProvisionSingleSpckTasks={handleProvisionSingleSpckTasks}
          onProvisionBatchSpckTasks={handleProvisionBatchSpckTasks}
          onCopyText={handleCopyText}
          copiedKey={copiedKey}
          deltaReport={deltaReport}
          latestSnapshot={overview?.latestSnapshot ?? null}
          directoryStatus={overview?.directoryStatus ?? null}
          onConfirmTeacherLink={handleConfirmTeacherLink}
          busyTeacherKey={busyTeacherKey}
          onOpenSingleEmailModal={(teacher: AdminInstructorSummaryDto) =>
            setEmailModal({ type: "SINGLE_TEACHER", teacher })
          }
          onOpenBatchEmailModal={(teacherKeys: string[]) =>
            setEmailModal({
              type: "BATCH_TEACHERS",
              teacherKeys: teacherKeys.slice(0, 30),
              instructors: overview?.instructors || [],
            })
          }
        />
      )}

      {/* Đợt 2B: 2-Step Preview -> Confirm Email & UNKNOWN Reconciliation Modals */}
      <AdminEmailModals
        modal={emailModal}
        centerCode={effectiveCenterCode}
        snapshotId={overview?.latestSnapshot?.snapshotId ?? null}
        viewIncludeMakeup={includeMakeup}
        emailConfigStatus={
          overview?.emailConfigStatus
            ? {
                ...overview.emailConfigStatus,
                ...(overviewExplicitGuardStatus || dbBackupGuardStatus
                  ? {
                      outboundDispatchGuardStatus:
                        overviewExplicitGuardStatus || dbBackupGuardStatus,
                    }
                  : {}),
              }
            : null
        }
        unresolvedAudits={unresolvedEmailAudits}
        onClose={() => setEmailModal(null)}
        onAfterMutation={async () => {
          setDbBackupGuardStatus(null);
          await fetchOverview(includeMakeup);
        }}
      />
    </div>
  );
}
