"use client";

import React, { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import type { ClassTodayTodoCard, TodayActionStep } from "@/lib/dashboard/today-tasks";

export interface DismissedSubstituteClassViewItem {
  classCode: string;
  className: string;
  role?: "SUBSTITUTE" | "TRANSFERRED_OUT";
  mainTeacherName?: string;
  substituteSessions: number[];
  transferredAfterSession?: number;
  dismissedAt?: string | null;
}

interface DashboardTodayTasksPanelProps {
  initialCards: ClassTodayTodoCard[];
  initialDismissedSubstitutes?: DismissedSubstituteClassViewItem[];
}

type FilterMode = "all" | "pending" | "done";

function stripCircledNumber(label: string): string {
  return String(label || "")
    .replace(/^[①②③④⑤⑥⑦⑧⑨⑩]\s*/, "")
    .trim();
}

function formatShortTeacherName(raw?: string | null): string {
  const cleaned = String(raw || "").trim();
  if (!cleaned) return "";
  const shortened = cleaned
    .split(/[&,/;]+/)
    .map((entry) => {
      const parts = entry
        .trim()
        .split(/\s+/)
        .filter(Boolean);
      if (parts.length === 0) return "";
      return parts.length >= 2 ? parts.slice(-2).join(" ") : parts[0];
    })
    .filter(Boolean);
  return shortened.join(" & ");
}

const PENDING_GRID_COLS = {
  teacherDismiss:
    "lg:grid-cols-[28px_138px_92px_106px_204px_minmax(0,1fr)_268px]",
  teacherNormal:
    "lg:grid-cols-[28px_138px_92px_106px_204px_minmax(0,1fr)_176px]",
  noTeacherDismiss:
    "lg:grid-cols-[28px_138px_92px_106px_minmax(0,1fr)_268px]",
  noTeacherNormal:
    "lg:grid-cols-[28px_138px_92px_106px_minmax(0,1fr)_176px]",
} as const;

const DONE_GRID_COLS = {
  teacherDismiss:
    "lg:grid-cols-[28px_138px_92px_106px_204px_minmax(0,1fr)_314px]",
  teacherNormal:
    "lg:grid-cols-[28px_138px_92px_106px_204px_minmax(0,1fr)_222px]",
  noTeacherDismiss:
    "lg:grid-cols-[28px_138px_92px_106px_minmax(0,1fr)_314px]",
  noTeacherNormal:
    "lg:grid-cols-[28px_138px_92px_106px_minmax(0,1fr)_222px]",
} as const;

function pickGridCols(
  map: typeof PENDING_GRID_COLS | typeof DONE_GRID_COLS,
  hasOtherTeacher: boolean,
  hasDismiss: boolean
): string {
  if (hasOtherTeacher) {
    return hasDismiss ? map.teacherDismiss : map.teacherNormal;
  }
  return hasDismiss ? map.noTeacherDismiss : map.noTeacherNormal;
}

function getPendingSubLabel(card: ClassTodayTodoCard): string {
  if (card.isTransferredOut) {
    return "Đã chuyển GV • Hoàn tất LMS";
  }
  if (card.isSubstitute) {
    return "Dạy thay • Chỉ LMS";
  }
  if (card.isCurrentSessionCoveredByOther) {
    if (card.currentSessionNumber >= 14) {
      return "Chờ hoàn thành Teaching";
    }
    if (card.currentSessionNumber >= 11) {
      return "Cần cập nhật Teaching";
    }
    if (card.isCheckpoint) {
      return "Cần đồng bộ Checkpoint";
    }
    return "GV khác đứng lớp";
  }
  if (card.currentSessionNumber >= 14) {
    return "Chưa hoàn thành CK";
  }
  if (card.currentSessionNumber >= 11) {
    return "Cần cập nhật";
  }
  if (card.isCheckpoint) {
    return "Buổi Checkpoint";
  }
  return "Chưa đẩy LMS";
}

function getSessionBadgeClass(card: ClassTodayTodoCard, isDoneRow: boolean): string {
  if (isDoneRow) return "neo-session-green";
  if (card.currentSessionNumber >= 14) return "neo-session-purple";
  if (card.currentSessionNumber >= 11) return "neo-session-green";
  if (card.isCheckpoint) return "neo-session-amber";
  return "neo-session-blue";
}

function getCompactSessionLabel(card: ClassTodayTodoCard): string {
  if (card.isCheckpoint) {
    return `Buổi ${card.currentSessionNumber} • CP`;
  }
  return `Buổi ${card.currentSessionNumber}`;
}

function resolvePendingPrimaryActionLabel(card: ClassTodayTodoCard): string {
  return card.primaryActionLabel?.trim() || "Xử lý";
}

function buildStepTooltip(
  card: ClassTodayTodoCard,
  step: TodayActionStep,
  cleanLabel: string
): string {
  const base = `${cleanLabel} (${step.statusText})`;
  const sess = card.currentSessionNumber;
  if (sess < 12) return base;

  const isLmsOnly = Boolean(card.isSubstitute || card.isTransferredOut);
  const href = String(step.href || "").trim();

  if (sess >= 14) {
    if (href.startsWith("/final-project")) {
      return isLmsOnly
        ? `${base} — SPCK Bước 3 (/final-project) xử lý combo 1 bấm (Nộp SPCK + Đánh giá B14)`
        : `${base} — SPCK Bước 3 (/final-project) xử lý combo 1 bấm (SPCK + Đánh giá B14 + Tiến độ 100% + Phiếu điểm)`;
    }
    if (href.startsWith("/homework-grader") || href.startsWith("/teaching-projects")) {
      return `${base} — Bấm mở riêng, hoặc chạy combo 1 bấm ngay tại SPCK Bước 3 (/final-project)`;
    }
    return base;
  }

  if (href.startsWith("/final-project")) {
    return isLmsOnly
      ? `${base} — Nộp SPCK tại Bước 3 trên /final-project`
      : `${base} — SPCK Bước 3 (/final-project) hỗ trợ nộp SPCK & cập nhật tiến độ Teaching trong 1 bấm`;
  }
  if (href.startsWith("/teaching-projects")) {
    return `${base} — Bấm mở Dự án Teaching riêng, hoặc gộp 1 bấm ngay tại SPCK Bước 3 (/final-project)`;
  }
  return base;
}

export function DashboardTodayTasksPanel({
  initialCards,
  initialDismissedSubstitutes = [],
}: DashboardTodayTasksPanelProps) {
  const router = useRouter();
  const [cards, setCards] = useState<ClassTodayTodoCard[]>(initialCards);
  const [dismissedSubstitutes, setDismissedSubstitutes] = useState<
    DismissedSubstituteClassViewItem[]
  >(initialDismissedSubstitutes);
  const [togglingDismissCode, setTogglingDismissCode] = useState<string | null>(
    null
  );
  const [openRoleMenuCode, setOpenRoleMenuCode] = useState<string | null>(null);
  const [updatingRoleCode, setUpdatingRoleCode] = useState<string | null>(null);
  const [isScanning, setIsScanning] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [filterMode, setFilterMode] = useState<FilterMode>("all");
  const [pendingExpanded, setPendingExpanded] = useState(true);
  // Mặc định thu gọn nhóm "Đã xong" khi còn lớp cần làm, và tự mở khi tất cả lớp đã hoàn thành
  const [doneExpanded, setDoneExpanded] = useState<boolean | null>(null);
  const [scanBanner, setScanBanner] = useState<{
    type: "success" | "error";
    text: string;
    timeText: string;
  } | null>(null);

  useEffect(() => {
    setCards(initialCards);
  }, [initialCards]);

  useEffect(() => {
    setDismissedSubstitutes(initialDismissedSubstitutes);
  }, [initialDismissedSubstitutes]);

  const hasTransferredOutHidden = useMemo(
    () => dismissedSubstitutes.some((item) => item.role === "TRANSFERRED_OUT"),
    [dismissedSubstitutes]
  );

  useEffect(() => {
    if (!openRoleMenuCode) return;
    const handleDocClick = () => setOpenRoleMenuCode(null);
    document.addEventListener("click", handleDocClick);
    return () => document.removeEventListener("click", handleDocClick);
  }, [openRoleMenuCode]);

  const handleSetManualRole = async (
    classCode: string,
    role: "MAIN" | "SUBSTITUTE" | "TRANSFERRED_OUT"
  ) => {
    const cleanCode = String(classCode || "").trim().toUpperCase();
    if (!cleanCode || updatingRoleCode || togglingDismissCode) return;
    setOpenRoleMenuCode(null);
    setUpdatingRoleCode(cleanCode);
    try {
      const res = await fetch("/api/classes/substitute", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "set_role",
          classCode: cleanCode,
          role,
        }),
      });
      const data = await res.json().catch(() => null);
      const nowStr = new Date().toLocaleTimeString("vi-VN", {
        hour: "2-digit",
        minute: "2-digit",
      });
      if (!res.ok || !data?.success) {
        setScanBanner({
          type: "error",
          text:
            data?.error ||
            `Không thể chuyển vai trò lớp ${cleanCode}.`,
          timeText: `Lúc ${nowStr} hôm nay`,
        });
        return;
      }
      if (Array.isArray(data.cards)) {
        setCards(data.cards);
      }
      if (Array.isArray(data.dismissed)) {
        setDismissedSubstitutes(data.dismissed);
      }
      const roleLabel =
        role === "MAIN"
          ? "Lớp chính"
          : role === "SUBSTITUTE"
          ? "Dạy thay (Chỉ LMS)"
          : "Đã chuyển GV (Đã ẩn)";
      setScanBanner({
        type: "success",
        text: `Đã chuyển lớp ${cleanCode} sang chế độ "${roleLabel}".`,
        timeText: `Lúc ${nowStr} hôm nay`,
      });
      router.refresh();
    } catch (err: unknown) {
      const nowStr = new Date().toLocaleTimeString("vi-VN", {
        hour: "2-digit",
        minute: "2-digit",
      });
      setScanBanner({
        type: "error",
        text:
          err instanceof Error
            ? err.message
            : "Lỗi kết nối khi đổi vai trò lớp.",
        timeText: `Lúc ${nowStr} hôm nay`,
      });
    } finally {
      setUpdatingRoleCode(null);
    }
  };

  const renderOtherTeacherBadge = (card: ClassTodayTodoCard) => {
    if (!card.isCurrentSessionCoveredByOther) return null;
    const shortName = formatShortTeacherName(card.currentSessionOtherTeacher);
    const teacherLabel = shortName ? `: ${shortName}` : ": GV khác";
    return (
      <span
        data-testid={`other-teacher-badge-${card.classId}`}
        title={`Buổi ${card.currentSessionNumber} do ${
          card.currentSessionOtherTeacher || "giáo viên khác"
        } đứng lớp — bạn không bị tính trễ nhưng vẫn có thể bấm để tự upload/lưu`}
        className="inline-block max-w-full px-2 py-0.5 rounded-md text-[11px] font-black leading-snug break-words border-2 border-[#0369a1] bg-[#e0f2fe] text-[#0c4a6e] shadow-[1.5px_1.5px_0_#0f172a] dark:bg-sky-950 dark:text-sky-100 dark:border-sky-400 dark:shadow-[1.5px_1.5px_0_#020617]"
      >
        👤 B{card.currentSessionNumber}
        {teacherLabel}
      </span>
    );
  };

  const renderTransferredOutBadge = (card: ClassTodayTodoCard) => {
    if (!card.isTransferredOut) return null;
    return (
      <span
        data-testid={`transferred-out-row-badge-${card.classId}`}
        title="Lớp đã chuyển cho giáo viên khác — chỉ cần hoàn tất nhận xét LMS cho buổi bạn đứng lớp trước khi tự ẩn"
        className="inline-block max-w-full px-1.5 py-0.5 rounded-md text-[11px] font-black leading-snug border-2 border-[#0369a1] bg-[#e0f2fe] text-[#0c4a6e] shadow-[1.5px_1.5px_0_#0f172a] dark:bg-sky-950 dark:text-sky-100 dark:border-sky-400 dark:shadow-[1.5px_1.5px_0_#020617]"
      >
        🔄 Chuyển GV
        {typeof card.transferredAfterSession === "number" &&
        card.transferredAfterSession > 0
          ? ` sau B${card.transferredAfterSession}`
          : ""}
      </span>
    );
  };

  const renderTaskStepLink = (
    card: ClassTodayTodoCard,
    step: TodayActionStep,
    keySuffix: string
  ) => {
    const cleanLabel = stripCircledNumber(step.label);
    const isCoveredUnverified =
      Boolean(step.coveredByOtherTeacher) && !step.actualLmsVerified;
    const pillClass = isCoveredUnverified
      ? "bg-[#e0f2fe] border-[1.5px] border-[#0369a1] text-[#0c4a6e] hover:bg-[#bae6fd] dark:bg-sky-950 dark:border-sky-400 dark:text-sky-100 dark:hover:bg-sky-900 transition-colors"
      : step.isDone
      ? "neo-pill-done"
      : "neo-pill-pending";
    const iconBg = isCoveredUnverified
      ? "bg-[#0284c7]"
      : step.isDone
      ? "bg-[#15803d]"
      : "bg-[#ea580c]";
    const iconSymbol = isCoveredUnverified ? "👤" : step.isDone ? "✓" : "!";

    return (
      <Link
        key={`${card.classId}_${keySuffix}_${step.stepNumber}`}
        href={step.href}
        data-testid={`task-pill-${card.classId}-${step.stepNumber}`}
        title={buildStepTooltip(card, step, cleanLabel)}
        className={`${pillClass} px-2 py-1 rounded-lg text-xs font-extrabold inline-flex items-center gap-1.5 whitespace-nowrap`}
      >
        <span
          className={`w-4 h-4 rounded-full text-white text-[10px] font-black flex items-center justify-center shrink-0 ${iconBg}`}
        >
          {iconSymbol}
        </span>
        <span>{cleanLabel}</span>
      </Link>
    );
  };

  const renderRoleSwitchMenu = (
    card: ClassTodayTodoCard,
    openUpward: boolean,
    compact = false
  ) => {
    const isOpen = openRoleMenuCode === card.classId;
    const isBusy = updatingRoleCode === card.classId;
    const activeRole =
      card.teacherRole || (card.isSubstitute ? "SUBSTITUTE" : "MAIN");

    return (
      <div
        className="relative"
        onClick={(e) => e.stopPropagation()}
      >
        <button
          type="button"
          data-testid={`role-menu-btn-${card.classId}`}
          disabled={isBusy}
          onClick={() =>
            setOpenRoleMenuCode((prev) =>
              prev === card.classId ? null : card.classId
            )
          }
          title="Đổi vai trò lớp (Lớp chính / Dạy thay / Đã chuyển GV)"
          className={`neo-btn-neutral px-2 ${
            compact ? "py-1" : "py-1.5"
          } rounded-lg text-xs font-black cursor-pointer disabled:opacity-50 whitespace-nowrap`}
        >
          {isBusy ? "..." : "⇄"}
        </button>
        {isOpen && (
          <div
            data-testid={`role-menu-popover-${card.classId}`}
            className={`absolute right-0 ${
              openUpward ? "bottom-full mb-1.5" : "top-full mt-1.5"
            } z-30 w-52 rounded-xl border-2 border-[#0f172a] bg-white text-[#0f172a] shadow-[3px_3px_0_#0f172a] dark:border-slate-500 dark:bg-slate-900 dark:text-slate-100 dark:shadow-[3px_3px_0_#020617] p-1.5 space-y-1`}
          >
            <div className="px-2 py-0.5 text-[10px] font-extrabold uppercase tracking-wide text-slate-500 dark:text-slate-400">
              Vai trò lớp {card.classId}
            </div>
            <button
              type="button"
              data-testid={`role-opt-main-${card.classId}`}
              onClick={() => void handleSetManualRole(card.classId, "MAIN")}
              className={`w-full text-left px-2.5 py-1.5 rounded-lg text-xs font-bold flex items-center justify-between cursor-pointer ${
                activeRole === "MAIN"
                  ? "bg-blue-100 text-blue-900 dark:bg-blue-950 dark:text-blue-100"
                  : "hover:bg-slate-100 dark:hover:bg-slate-800"
              }`}
            >
              <span>📘 Lớp chính</span>
              {activeRole === "MAIN" && <span>✓</span>}
            </button>
            <button
              type="button"
              data-testid={`role-opt-sub-${card.classId}`}
              onClick={() =>
                void handleSetManualRole(card.classId, "SUBSTITUTE")
              }
              className={`w-full text-left px-2.5 py-1.5 rounded-lg text-xs font-bold flex items-center justify-between cursor-pointer ${
                activeRole === "SUBSTITUTE"
                  ? "bg-amber-100 text-amber-950 dark:bg-amber-950 dark:text-amber-100"
                  : "hover:bg-slate-100 dark:hover:bg-slate-800"
              }`}
            >
              <span>🔁 Dạy thay (Chỉ LMS)</span>
              {activeRole === "SUBSTITUTE" && <span>✓</span>}
            </button>
            <button
              type="button"
              data-testid={`role-opt-out-${card.classId}`}
              onClick={() =>
                void handleSetManualRole(card.classId, "TRANSFERRED_OUT")
              }
              className="w-full text-left px-2.5 py-1.5 rounded-lg text-xs font-bold flex items-center justify-between cursor-pointer hover:bg-rose-50 text-rose-800 dark:text-rose-200 dark:hover:bg-rose-950/60"
            >
              <span>👋 Đã chuyển GV (Ẩn)</span>
            </button>
          </div>
        )}
      </div>
    );
  };

  const normalizedQuery = searchQuery.trim().toLowerCase();

  const filteredCards = useMemo(() => {
    if (!normalizedQuery) return cards;
    return cards.filter(
      (c) =>
        c.classId.toLowerCase().includes(normalizedQuery) ||
        (c.className && c.className.toLowerCase().includes(normalizedQuery)) ||
        `buổi ${c.currentSessionNumber}`.includes(normalizedQuery) ||
        (c.sessionDate && c.sessionDate.toLowerCase().includes(normalizedQuery)) ||
        (c.isTodaySession && "hôm nay".includes(normalizedQuery)) ||
        (c.isCurrentSessionCoveredByOther &&
          ("gv khác".includes(normalizedQuery) ||
            "đứng lớp".includes(normalizedQuery) ||
            (c.currentSessionOtherTeacher || "")
              .toLowerCase()
              .includes(normalizedQuery))) ||
        (c.isSubstitute &&
          ("dạy thay".includes(normalizedQuery) ||
            "day thay".includes(normalizedQuery) ||
            (c.substituteMainTeacher || "")
              .toLowerCase()
              .includes(normalizedQuery)))
    );
  }, [cards, normalizedQuery]);

  const pendingCards = useMemo(
    () => filteredCards.filter((c) => !c.allDone),
    [filteredCards]
  );
  const doneCards = useMemo(
    () => filteredCards.filter((c) => c.allDone),
    [filteredCards]
  );

  const hasPendingOtherTeacher = useMemo(
    () => pendingCards.some((c) => c.isCurrentSessionCoveredByOther),
    [pendingCards]
  );
  const hasDoneOtherTeacher = useMemo(
    () => doneCards.some((c) => c.isCurrentSessionCoveredByOther),
    [doneCards]
  );
  const hasPendingDismiss = useMemo(
    () => pendingCards.some((c) => c.isSubstitute || c.isTransferredOut),
    [pendingCards]
  );
  const hasDoneDismiss = useMemo(
    () => doneCards.some((c) => c.isSubstitute || c.isTransferredOut),
    [doneCards]
  );
  const pendingGridCols = pickGridCols(
    PENDING_GRID_COLS,
    hasPendingOtherTeacher,
    hasPendingDismiss
  );
  const doneGridCols = pickGridCols(
    DONE_GRID_COLS,
    hasDoneOtherTeacher,
    hasDoneDismiss
  );

  const totalCount = cards.length;
  const totalPendingCount = cards.filter((c) => !c.allDone).length;
  const totalDoneCount = cards.filter((c) => c.allDone).length;

  const handleSelectFilter = (mode: FilterMode) => {
    setFilterMode(mode);
    if (mode === "pending") {
      setPendingExpanded(true);
    } else if (mode === "done") {
      setDoneExpanded(true);
    } else {
      setPendingExpanded(true);
    }
  };

  const handleScanWeeklyTasks = async () => {
    if (isScanning) return;
    setIsScanning(true);
    setScanBanner(null);
    try {
      const res = await fetch("/api/dashboard/scan-weekly-tasks", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
      });
      const data = await res.json();
      if (Array.isArray(data?.cards)) {
        setCards(data.cards);
      }
      if (Array.isArray(data?.dismissedSubstitutes)) {
        setDismissedSubstitutes(data.dismissedSubstitutes);
      }
      const nowStr = new Date().toLocaleTimeString("vi-VN", {
        hour: "2-digit",
        minute: "2-digit",
      });
      if (!res.ok || !data?.success) {
        setScanBanner({
          type: "error",
          text:
            data?.error ||
            "Không thể quét dữ liệu tuần này từ LMS. Vui lòng thử lại.",
          timeText: `Lúc ${nowStr} hôm nay`,
        });
      } else {
        const syncedCount = Number(data?.syncedCount ?? 0);
        const failCount = Array.isArray(data?.failedClasses)
          ? data.failedClasses.length
          : 0;
        setScanBanner({
          type: "success",
          text:
            failCount > 0
              ? `Đồng bộ thành công • ${syncedCount} lớp (${failCount} lớp lỗi kết nối)`
              : `Đồng bộ thành công • ${syncedCount} lớp từ LMS & Teaching`,
          timeText: `Cập nhật lúc ${nowStr} hôm nay`,
        });
        router.refresh();
      }
    } catch (err: any) {
      const nowStr = new Date().toLocaleTimeString("vi-VN", {
        hour: "2-digit",
        minute: "2-digit",
      });
      setScanBanner({
        type: "error",
        text:
          err instanceof Error
            ? err.message
            : "Lỗi kết nối khi quét công việc tuần này.",
        timeText: `Lúc ${nowStr} hôm nay`,
      });
    } finally {
      setIsScanning(false);
    }
  };

  const handleToggleSubstituteDismiss = async (
    classCode: string,
    dismissed: boolean
  ) => {
    const cleanCode = String(classCode || "").trim().toUpperCase();
    if (!cleanCode || togglingDismissCode || updatingRoleCode) return;
    setTogglingDismissCode(cleanCode);
    try {
      const res = await fetch("/api/classes/substitute", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "dismiss",
          classCode: cleanCode,
          dismissed,
        }),
      });
      const data = await res.json().catch(() => null);
      const nowStr = new Date().toLocaleTimeString("vi-VN", {
        hour: "2-digit",
        minute: "2-digit",
      });
      if (!res.ok || !data?.success) {
        setScanBanner({
          type: "error",
          text:
            data?.error ||
            `Không thể ${dismissed ? "bàn giao" : "khôi phục"} lớp dạy thay ${cleanCode}.`,
          timeText: `Lúc ${nowStr} hôm nay`,
        });
        return;
      }
      if (Array.isArray(data.cards)) {
        setCards(data.cards);
      }
      if (Array.isArray(data.dismissed)) {
        setDismissedSubstitutes(data.dismissed);
      }
      setScanBanner({
        type: "success",
        text: dismissed
          ? `Đã bàn giao lớp ${cleanCode} (có thể khôi phục hoặc ẩn hẳn bên dưới).`
          : `Đã khôi phục lớp ${cleanCode} về danh sách hôm nay.`,
        timeText: `Lúc ${nowStr} hôm nay`,
      });
      router.refresh();
    } catch (err: unknown) {
      const nowStr = new Date().toLocaleTimeString("vi-VN", {
        hour: "2-digit",
        minute: "2-digit",
      });
      setScanBanner({
        type: "error",
        text:
          err instanceof Error
            ? err.message
            : "Lỗi kết nối khi cập nhật trạng thái bàn giao.",
        timeText: `Lúc ${nowStr} hôm nay`,
      });
    } finally {
      setTogglingDismissCode(null);
    }
  };

  const handleArchiveHandoverClass = async (classCode: string) => {
    const cleanCode = String(classCode || "").trim().toUpperCase();
    if (!cleanCode || togglingDismissCode || updatingRoleCode) return;
    setTogglingDismissCode(cleanCode);
    try {
      const res = await fetch("/api/classes/substitute", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "archive",
          classCode: cleanCode,
          archived: true,
        }),
      });
      const data = await res.json().catch(() => null);
      const nowStr = new Date().toLocaleTimeString("vi-VN", {
        hour: "2-digit",
        minute: "2-digit",
      });
      if (!res.ok || !data?.success) {
        setScanBanner({
          type: "error",
          text:
            data?.error ||
            `Không thể ẩn hẳn lớp ${cleanCode} khỏi danh sách bàn giao.`,
          timeText: `Lúc ${nowStr} hôm nay`,
        });
        return;
      }
      if (Array.isArray(data.cards)) {
        setCards(data.cards);
      }
      if (Array.isArray(data.dismissed)) {
        setDismissedSubstitutes(data.dismissed);
      }
      setScanBanner({
        type: "success",
        text: `Đã ẩn hẳn lớp ${cleanCode} khỏi trang chủ.`,
        timeText: `Lúc ${nowStr} hôm nay`,
      });
      router.refresh();
    } catch (err: unknown) {
      const nowStr = new Date().toLocaleTimeString("vi-VN", {
        hour: "2-digit",
        minute: "2-digit",
      });
      setScanBanner({
        type: "error",
        text:
          err instanceof Error
            ? err.message
            : "Lỗi kết nối khi ẩn hẳn lớp đã bàn giao.",
        timeText: `Lúc ${nowStr} hôm nay`,
      });
    } finally {
      setTogglingDismissCode(null);
    }
  };

  const showPendingGroup =
    filterMode === "pending" ||
    (filterMode === "all" && pendingCards.length > 0);
  const showDoneGroup = filterMode === "all" || filterMode === "done";
  const isDoneGroupOpen =
    doneExpanded !== null ? doneExpanded : pendingCards.length === 0;

  return (
    <section className="space-y-2.5">
      {/* 1. Top Header Bar: Title + 3 KPI Boxes + Primary Weekly Scan Button */}
      <div className="flex flex-col xl:flex-row xl:items-center justify-between gap-2.5">
        <div className="flex items-center gap-3">
          <div className="neo-title-icon w-11 h-11 rounded-xl flex items-center justify-center shrink-0">
            <svg
              className="w-6 h-6"
              fill="none"
              stroke="currentColor"
              strokeWidth={2.2}
              viewBox="0 0 24 24"
            >
              <rect x="3" y="4" width="18" height="18" rx="2.5" />
              <path d="M16 2v4M8 2v4M3 10h18" />
            </svg>
          </div>
          <div>
            <h1 className="neo-title-text text-xl sm:text-2xl font-black tracking-tight leading-none">
              Việc cần làm hôm nay
            </h1>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {/* KPI 1: Tổng số lớp */}
          <div className="neo-kpi-total px-3 py-1.5 rounded-xl flex items-center gap-2.5 min-w-[116px]">
            <div className="w-7 h-7 rounded-lg bg-[#dbeafe] border border-[#1e40af] text-[#1e40af] dark:bg-blue-950 dark:border-blue-400 dark:text-blue-200 flex items-center justify-center shrink-0">
              <svg
                className="w-4 h-4"
                fill="none"
                stroke="currentColor"
                strokeWidth={2.2}
                viewBox="0 0 24 24"
              >
                <path d="M2 3h6a4 4 0 0 1 4 4v14a3 3 0 0 0-3-3H2z" />
                <path d="M22 3h-6a4 4 0 0 0-4 4v14a3 3 0 0 1 3-3h7z" />
              </svg>
            </div>
            <div className="leading-tight">
              <div className="text-[11px] font-bold text-slate-600">Tổng số lớp</div>
              <div className="text-xl font-black text-[#0f172a] leading-none mt-0.5">
                {totalCount}
              </div>
            </div>
          </div>

          {/* KPI 2: Cần làm (chỉ hiện màu cảnh báo khi có lớp chưa xong) */}
          {totalPendingCount > 0 ? (
            <div className="neo-kpi-pending px-3 py-1.5 rounded-xl flex items-center gap-2.5 min-w-[104px]">
              <div className="w-7 h-7 rounded-full bg-[#c2410c] text-white mindx-dark-keep flex items-center justify-center font-black text-sm shrink-0">
                !
              </div>
              <div className="leading-tight">
                <div className="text-[11px] font-bold text-[#c2410c]">Cần làm</div>
                <div className="text-xl font-black text-[#b91c1c] leading-none mt-0.5">
                  {totalPendingCount}
                </div>
              </div>
            </div>
          ) : (
            <div className="neo-kpi-done px-3 py-1.5 rounded-xl flex items-center gap-2.5 min-w-[104px]">
              <div className="w-7 h-7 rounded-full bg-[#15803d] text-white mindx-dark-keep flex items-center justify-center font-black text-sm shrink-0">
                ✓
              </div>
              <div className="leading-tight">
                <div className="text-[11px] font-bold text-[#15803d]">Cần làm</div>
                <div className="text-xl font-black text-[#14532d] leading-none mt-0.5">
                  0
                </div>
              </div>
            </div>
          )}

          {/* KPI 3: Đã xong */}
          <div className="neo-kpi-done px-3 py-1.5 rounded-xl flex items-center gap-2.5 min-w-[104px]">
            <div className="w-7 h-7 rounded-full bg-[#15803d] text-white mindx-dark-keep flex items-center justify-center font-black text-sm shrink-0">
              ✓
            </div>
            <div className="leading-tight">
              <div className="text-[11px] font-bold text-[#15803d]">Đã xong</div>
              <div className="text-xl font-black text-[#14532d] leading-none mt-0.5">
                {totalDoneCount}
              </div>
            </div>
          </div>

          {/* Primary Action Button: Quét công việc tuần này */}
          <button
            type="button"
            onClick={handleScanWeeklyTasks}
            disabled={isScanning}
            title="Quét lại danh sách lớp đang dạy, buổi học hiện tại và trạng thái nhận xét / tiến độ thực tế trên LMS & Teaching"
            className="neo-btn-blue px-3.5 py-2.5 rounded-xl text-xs sm:text-sm font-black flex items-center gap-2 cursor-pointer disabled:opacity-60 mindx-dark-keep"
          >
            <span className={isScanning ? "animate-spin inline-block" : ""}>
              {isScanning ? "⏳" : "🔄"}
            </span>
            <span>
              {isScanning
                ? "Đang quét LMS & Teaching..."
                : "Quét công việc tuần này"}
            </span>
          </button>
        </div>
      </div>

      {/* 2. Sync Status Banner (when triggered) */}
      {scanBanner && (
        <div
          className={`${
            scanBanner.type === "success" ? "neo-banner-success" : "neo-banner-error"
          } px-3.5 py-2 rounded-xl text-xs font-bold flex flex-wrap items-center justify-between gap-2`}
        >
          <div className="flex items-center gap-2">
            <span
              className={`w-5 h-5 rounded-full flex items-center justify-center text-white text-[11px] font-black shrink-0 ${
                scanBanner.type === "success" ? "bg-[#15803d]" : "bg-[#dc2626]"
              }`}
            >
              {scanBanner.type === "success" ? "✓" : "!"}
            </span>
            <span>{scanBanner.text}</span>
          </div>
          <div className="flex items-center gap-3 text-[11px] font-semibold">
            <span>| {scanBanner.timeText}</span>
            <button
              type="button"
              onClick={() => setScanBanner(null)}
              className="underline hover:opacity-80 cursor-pointer font-bold"
            >
              Đóng
            </button>
          </div>
        </div>
      )}

      {/* 3. Search & Filter Row */}
      {cards.length > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2 w-full sm:w-auto">
            <div className="neo-search-box px-3 py-1.5 rounded-xl flex items-center gap-2 w-full sm:w-64">
              <span className="text-slate-500 text-xs">🔍</span>
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Tìm lớp... (ví dụ: VT-C4K, JSB...)"
                className="w-full bg-transparent text-xs font-semibold focus:outline-none"
              />
              {searchQuery && (
                <button
                  type="button"
                  onClick={() => setSearchQuery("")}
                  className="text-xs font-bold text-slate-500 hover:text-slate-800 cursor-pointer"
                >
                  ✕
                </button>
              )}
            </div>

            <button
              type="button"
              onClick={() => handleSelectFilter("pending")}
              className={`${
                filterMode === "pending" ? "neo-filter-active" : "neo-filter-inactive"
              } px-3 py-1.5 rounded-xl text-xs font-extrabold cursor-pointer transition`}
            >
              Cần làm ({pendingCards.length})
            </button>

            <button
              type="button"
              onClick={() => handleSelectFilter("done")}
              className={`${
                filterMode === "done" ? "neo-filter-active" : "neo-filter-inactive"
              } px-3 py-1.5 rounded-xl text-xs font-extrabold cursor-pointer transition`}
            >
              Đã xong ({doneCards.length})
            </button>

            {filterMode !== "all" && (
              <button
                type="button"
                onClick={() => handleSelectFilter("all")}
                className="neo-filter-inactive px-3 py-1.5 rounded-xl text-xs font-extrabold cursor-pointer transition"
              >
                Hiện tất cả ({filteredCards.length})
              </button>
            )}
          </div>
        </div>
      )}

      {/* 4. Collapsible Group 1: Danh sách lớp cần làm */}
      {cards.length === 0 ? (
        <div className="neo-group-box p-4 rounded-xl text-xs font-semibold text-slate-700">
          Chưa có lớp đang mở nào được đồng bộ — hãy bấm{" "}
          <span className="font-black text-[#2563eb]">
            🔄 Quét công việc tuần này
          </span>{" "}
          ở góc phải hoặc mở{" "}
          <Link
            href="/session-comments"
            className="font-black text-[#ea580c] underline"
          >
            1. Nhận xét Buổi học
          </Link>{" "}
          để đồng bộ danh sách lớp từ LMS.
        </div>
      ) : (
        <div className="space-y-2.5">
          {showPendingGroup && (
            <div className="neo-group-box rounded-xl">
              <button
                type="button"
                onClick={() => setPendingExpanded((prev) => !prev)}
                className={`neo-group-header-pending w-full px-3.5 py-2 flex items-center justify-between cursor-pointer text-left ${
                  pendingExpanded ? "rounded-t-[10px]" : "rounded-[10px]"
                }`}
              >
                <div className="flex items-center gap-2.5">
                  <span className="w-6 h-6 rounded-full bg-[#d97706] text-white flex items-center justify-center font-black text-xs shrink-0">
                    !
                  </span>
                  <span className="text-sm sm:text-base font-black text-[#0f172a]">
                    Danh sách lớp cần làm ({pendingCards.length})
                  </span>
                </div>
                <span className="text-sm font-black text-[#0f172a] px-1">
                  {pendingExpanded ? "▲" : "▼"}
                </span>
              </button>

              {pendingExpanded && (
                <div>
                  {pendingCards.length > 0 ? (
                    <>
                      <div
                        data-testid="pending-table-header"
                        className={`hidden lg:grid ${pendingGridCols} lg:items-center lg:gap-x-2 px-3.5 py-1.5 border-t-2 border-[#0f172a] bg-slate-100 text-slate-700 dark:border-[#2b3f66] dark:bg-slate-800/90 dark:text-slate-200 text-[11px] font-black uppercase tracking-wider select-none`}
                      >
                        <span className="text-center">#</span>
                        <span>Lớp</span>
                        <span className="text-center">Buổi</span>
                        <span className="text-center">Ngày</span>
                        {hasPendingOtherTeacher && <span>GV đứng lớp</span>}
                        <span>Công việc</span>
                        <span className="text-right">Thao tác</span>
                      </div>
                      {pendingCards.map((card, idx) => (
                        <div
                          key={card.classId}
                          data-testid={`dashboard-row-${card.classId}`}
                          className={`neo-row px-3.5 py-2 flex flex-col gap-2 lg:grid ${pendingGridCols} lg:items-center lg:gap-x-2 lg:gap-y-1 ${
                            idx === pendingCards.length - 1
                              ? "rounded-b-[10px]"
                              : ""
                          }`}
                        >
                          <div className="flex flex-wrap items-center gap-2 lg:contents">
                            {/* Col 1: Row index badge */}
                            <span className="neo-idx-pending w-7 h-7 rounded-lg flex items-center justify-center text-xs font-black shrink-0">
                              {idx + 1}
                            </span>

                            {/* Col 2: Class code + stacked role badge + pending sub-label */}
                            <div className="min-w-0">
                              <Link
                                href={card.primaryHref}
                                title={card.classId}
                                className="font-black text-sm text-[#0f172a] hover:text-[#2563eb] transition-colors leading-tight block truncate"
                              >
                                {card.classId}
                              </Link>
                              {(card.isSubstitute || card.isTransferredOut) && (
                                <div className="mt-1 flex flex-wrap items-center gap-1">
                                  {card.isSubstitute && (
                                    <span
                                      data-testid={`substitute-badge-${card.classId}`}
                                      title={`${
                                        card.substituteMainTeacher
                                          ? `GV chính: ${card.substituteMainTeacher} • `
                                          : ""
                                      }Chỉ làm trên LMS`}
                                      className="inline-block px-1.5 py-0.5 rounded-md text-[11px] font-black leading-snug border-2 border-[#0f172a] bg-[#fef08a] text-[#0f172a] shadow-[1.5px_1.5px_0_#0f172a] dark:bg-amber-950 dark:text-amber-100 dark:border-amber-400 dark:shadow-[1.5px_1.5px_0_#020617] whitespace-nowrap"
                                    >
                                      🔁 Dạy thay
                                    </span>
                                  )}
                                  {renderTransferredOutBadge(card)}
                                </div>
                              )}
                              <span className="text-[11px] font-semibold text-slate-600 block leading-tight mt-0.5">
                                {getPendingSubLabel(card)}
                              </span>
                            </div>

                            {/* Col 3: Session badge */}
                            <div className="min-w-0">
                              <span
                                data-testid={`session-badge-${card.classId}`}
                                className={`${getSessionBadgeClass(
                                  card,
                                  false
                                )} w-full inline-flex items-center justify-center px-1.5 py-0.5 rounded-md text-xs font-extrabold whitespace-nowrap`}
                              >
                                {getCompactSessionLabel(card)}
                              </span>
                            </div>

                            {/* Col 4: Session Date */}
                            <div
                              className={
                                card.sessionDate
                                  ? "min-w-0"
                                  : "hidden lg:flex lg:items-center lg:justify-center min-w-0"
                              }
                            >
                              {card.sessionDate ? (
                                <span
                                  data-testid={`session-date-${card.classId}`}
                                  className={`w-full inline-flex flex-col items-center justify-center px-1.5 py-0.5 rounded-md text-[11px] font-extrabold border tabular-nums whitespace-nowrap leading-tight ${
                                    card.isTodaySession
                                      ? "bg-[#dcfce7] text-[#166534] border-[#16a34a] dark:bg-emerald-950 dark:text-emerald-200 dark:border-emerald-500"
                                      : "bg-slate-100 text-slate-800 border-slate-400 dark:bg-slate-800 dark:text-slate-100 dark:border-slate-500"
                                  }`}
                                  title={`Ngày học Buổi ${card.currentSessionNumber}: ${card.sessionDate}${
                                    card.isTodaySession ? " • Hôm nay" : ""
                                  }`}
                                >
                                  <span>📅 {card.sessionDate}</span>
                                  {card.isTodaySession && (
                                    <span className="text-[10px] font-black leading-none mt-0.5">
                                      Hôm nay
                                    </span>
                                  )}
                                </span>
                              ) : (
                                <span
                                  className="text-xs font-bold text-slate-400 dark:text-slate-500 select-none"
                                  aria-hidden="true"
                                >
                                  —
                                </span>
                              )}
                            </div>

                            {/* Col 5 (conditional): GV đứng lớp */}
                            {hasPendingOtherTeacher && (
                              <div
                                className={
                                  card.isCurrentSessionCoveredByOther
                                    ? "min-w-0"
                                    : "hidden lg:flex lg:items-center min-w-0"
                                }
                              >
                                {card.isCurrentSessionCoveredByOther ? (
                                  renderOtherTeacherBadge(card)
                                ) : (
                                  <span
                                    className="text-xs font-bold text-slate-400 dark:text-slate-500 select-none"
                                    aria-hidden="true"
                                  >
                                    —
                                  </span>
                                )}
                              </div>
                            )}
                          </div>

                          {/* Col 6: Task pills */}
                          <div
                            data-testid={`task-cell-${card.classId}`}
                            className="flex flex-wrap items-center gap-1.5 min-w-0"
                          >
                            {card.steps.map((step: TodayActionStep) => (
                              <React.Fragment
                                key={`${card.classId}_step_${step.stepNumber}`}
                              >
                                {renderTaskStepLink(card, step, "step")}
                                {card.steps.length === 1 && !step.isDone && (
                                  <span className="neo-pill-substatus px-2 py-1 rounded-lg text-xs font-bold whitespace-nowrap">
                                    ({step.statusText})
                                  </span>
                                )}
                              </React.Fragment>
                            ))}
                          </div>

                          {/* Col 7: Right Action Controls */}
                          <div
                            data-testid={`action-cell-${card.classId}`}
                            className="flex items-center justify-end gap-1.5 shrink-0"
                          >
                            {renderRoleSwitchMenu(
                              card,
                              pendingCards.length > 1 &&
                                idx === pendingCards.length - 1
                            )}
                            {(card.isSubstitute || card.isTransferredOut) && (
                              <button
                                type="button"
                                data-testid={`dismiss-sub-${card.classId}`}
                                disabled={togglingDismissCode === card.classId}
                                onClick={() =>
                                  void handleToggleSubstituteDismiss(
                                    card.classId,
                                    true
                                  )
                                }
                                title="Đánh dấu đã bàn giao lớp dạy thay (ẩn khỏi danh sách hôm nay, có thể khôi phục)"
                                className="neo-btn-neutral px-2.5 py-1.5 rounded-lg text-xs font-black cursor-pointer disabled:opacity-50 whitespace-nowrap"
                              >
                                {togglingDismissCode === card.classId
                                  ? "..."
                                  : "✓ Bàn giao"}
                              </button>
                            )}
                            <Link
                              href={card.primaryHref}
                              data-testid={`primary-action-btn-${card.classId}`}
                              title={`${resolvePendingPrimaryActionLabel(card)} — ${card.classId}`}
                              className="neo-btn-blue px-3 py-1.5 rounded-lg text-xs font-black inline-flex items-center gap-1 whitespace-nowrap mindx-dark-keep"
                            >
                              <span>{resolvePendingPrimaryActionLabel(card)}</span>
                              <span>&rarr;</span>
                            </Link>
                          </div>
                        </div>
                      ))}
                    </>
                  ) : (
                    <div className="neo-row rounded-b-[10px] px-4 py-3 text-xs font-bold text-[#15803d]">
                      🎉 Tuyệt vời! Không còn lớp nào tồn đọng công việc cần làm.
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {/* 5. Collapsible Group 2: Danh sách lớp đã xong (Collapsed by default for compactness) */}
          {showDoneGroup && (
            <div className="neo-group-box rounded-xl">
              <button
                type="button"
                onClick={() =>
                  setDoneExpanded((prev) =>
                    !(prev !== null ? prev : pendingCards.length === 0)
                  )
                }
                className={`neo-group-header-done w-full px-3.5 py-2 flex items-center justify-between cursor-pointer text-left ${
                  isDoneGroupOpen ? "rounded-t-[10px]" : "rounded-[10px]"
                }`}
              >
                <div className="flex items-center gap-2.5">
                  <span className="w-6 h-6 rounded-full bg-[#15803d] text-white flex items-center justify-center font-black text-xs shrink-0">
                    ✓
                  </span>
                  <span className="text-sm sm:text-base font-black text-[#0f172a]">
                    Danh sách lớp đã xong ({doneCards.length})
                  </span>
                  {!isDoneGroupOpen && doneCards.length > 0 && (
                    <span className="text-xs font-bold text-[#166534] hidden sm:inline">
                      — Bấm để xem chi tiết {doneCards.length} lớp đã hoàn thành
                    </span>
                  )}
                </div>
                <span className="text-sm font-black text-[#0f172a] px-1">
                  {isDoneGroupOpen ? "▲" : "▼"}
                </span>
              </button>

              {isDoneGroupOpen && (
                <div>
                  {doneCards.length > 0 ? (
                    <>
                      <div
                        data-testid="done-table-header"
                        className={`hidden lg:grid ${doneGridCols} lg:items-center lg:gap-x-2 px-3.5 py-1.5 border-t-2 border-[#0f172a] bg-slate-100 text-slate-700 dark:border-[#2b3f66] dark:bg-slate-800/90 dark:text-slate-200 text-[11px] font-black uppercase tracking-wider select-none`}
                      >
                        <span className="text-center">#</span>
                        <span>Lớp</span>
                        <span className="text-center">Buổi</span>
                        <span className="text-center">Ngày</span>
                        {hasDoneOtherTeacher && <span>GV đứng lớp</span>}
                        <span>Đã hoàn thành</span>
                        <span className="text-right">Thao tác</span>
                      </div>
                      {doneCards.map((card, idx) => (
                        <div
                          key={card.classId}
                          data-testid={`dashboard-row-${card.classId}`}
                          className={`neo-row px-3.5 py-2 flex flex-col gap-2 lg:grid ${doneGridCols} lg:items-center lg:gap-x-2 lg:gap-y-1 ${
                            idx === doneCards.length - 1
                              ? "rounded-b-[10px]"
                              : ""
                          }`}
                        >
                          <div className="flex flex-wrap items-center gap-2 lg:contents">
                            {/* Col 1: Row index badge */}
                            <span className="neo-idx-done w-7 h-7 rounded-lg flex items-center justify-center text-xs font-black shrink-0">
                              {idx + 1}
                            </span>

                            {/* Col 2: Class code + optional role badge */}
                            <div className="min-w-0">
                              <Link
                                href={card.primaryHref}
                                title={card.classId}
                                className="font-black text-sm text-[#0f172a] hover:text-[#15803d] transition-colors leading-tight block truncate"
                              >
                                {card.classId}
                              </Link>
                              {(card.isSubstitute || card.isTransferredOut) && (
                                <div className="mt-1 flex flex-wrap items-center gap-1">
                                  {card.isSubstitute && (
                                    <span
                                      data-testid={`substitute-badge-${card.classId}`}
                                      title={`${
                                        card.substituteMainTeacher
                                          ? `GV chính: ${card.substituteMainTeacher} • `
                                          : ""
                                      }Chỉ làm trên LMS`}
                                      className="inline-block px-1.5 py-0.5 rounded-md text-[11px] font-black leading-snug border-2 border-[#0f172a] bg-[#fef08a] text-[#0f172a] shadow-[1.5px_1.5px_0_#0f172a] dark:bg-amber-950 dark:text-amber-100 dark:border-amber-400 dark:shadow-[1.5px_1.5px_0_#020617] whitespace-nowrap"
                                    >
                                      🔁 Dạy thay
                                    </span>
                                  )}
                                  {renderTransferredOutBadge(card)}
                                </div>
                              )}
                            </div>

                            {/* Col 3: Session badge */}
                            <div className="min-w-0">
                              <span
                                data-testid={`session-badge-${card.classId}`}
                                className={`${getSessionBadgeClass(
                                  card,
                                  true
                                )} w-full inline-flex items-center justify-center px-1.5 py-0.5 rounded-md text-xs font-extrabold whitespace-nowrap`}
                              >
                                {getCompactSessionLabel(card)}
                              </span>
                            </div>

                            {/* Col 4: Session Date */}
                            <div
                              className={
                                card.sessionDate
                                  ? "min-w-0"
                                  : "hidden lg:flex lg:items-center lg:justify-center min-w-0"
                              }
                            >
                              {card.sessionDate ? (
                                <span
                                  data-testid={`session-date-${card.classId}`}
                                  className={`w-full inline-flex flex-col items-center justify-center px-1.5 py-0.5 rounded-md text-[11px] font-extrabold border tabular-nums whitespace-nowrap leading-tight ${
                                    card.isTodaySession
                                      ? "bg-[#dcfce7] text-[#166534] border-[#16a34a] dark:bg-emerald-950 dark:text-emerald-200 dark:border-emerald-500"
                                      : "bg-slate-100 text-slate-800 border-slate-400 dark:bg-slate-800 dark:text-slate-100 dark:border-slate-500"
                                  }`}
                                  title={`Ngày học Buổi ${card.currentSessionNumber}: ${card.sessionDate}${
                                    card.isTodaySession ? " • Hôm nay" : ""
                                  }`}
                                >
                                  <span>📅 {card.sessionDate}</span>
                                  {card.isTodaySession && (
                                    <span className="text-[10px] font-black leading-none mt-0.5">
                                      Hôm nay
                                    </span>
                                  )}
                                </span>
                              ) : (
                                <span
                                  className="text-xs font-bold text-slate-400 dark:text-slate-500 select-none"
                                  aria-hidden="true"
                                >
                                  —
                                </span>
                              )}
                            </div>

                            {/* Col 5 (conditional): GV đứng lớp */}
                            {hasDoneOtherTeacher && (
                              <div
                                className={
                                  card.isCurrentSessionCoveredByOther
                                    ? "min-w-0"
                                    : "hidden lg:flex lg:items-center min-w-0"
                                }
                              >
                                {card.isCurrentSessionCoveredByOther ? (
                                  renderOtherTeacherBadge(card)
                                ) : (
                                  <span
                                    className="text-xs font-bold text-slate-400 dark:text-slate-500 select-none"
                                    aria-hidden="true"
                                  >
                                    —
                                  </span>
                                )}
                              </div>
                            )}
                          </div>

                          {/* Col 6: Completed task pills */}
                          <div
                            data-testid={`task-cell-${card.classId}`}
                            className="flex flex-wrap items-center gap-1.5 min-w-0"
                          >
                            {card.steps.map((step: TodayActionStep) =>
                              renderTaskStepLink(card, step, "done")
                            )}
                          </div>

                          {/* Col 7: Right Action Controls */}
                          <div
                            data-testid={`action-cell-${card.classId}`}
                            className="flex items-center justify-end gap-1.5 shrink-0"
                          >
                            {renderRoleSwitchMenu(
                              card,
                              doneCards.length > 1 &&
                                idx === doneCards.length - 1,
                              true
                            )}
                            {(card.isSubstitute || card.isTransferredOut) && (
                              <button
                                type="button"
                                data-testid={`dismiss-sub-${card.classId}`}
                                disabled={togglingDismissCode === card.classId}
                                onClick={() =>
                                  void handleToggleSubstituteDismiss(
                                    card.classId,
                                    true
                                  )
                                }
                                title="Đánh dấu đã bàn giao lớp dạy thay (ẩn khỏi danh sách hôm nay, có thể khôi phục)"
                                className="neo-btn-neutral px-2 py-1 rounded-lg text-xs font-black cursor-pointer disabled:opacity-50 whitespace-nowrap"
                              >
                                {togglingDismissCode === card.classId
                                  ? "..."
                                  : "✓ Bàn giao"}
                              </button>
                            )}
                            <span className="neo-pill-done px-2 py-1 rounded-lg text-xs font-extrabold inline-flex items-center gap-1 whitespace-nowrap">
                              <span className="w-4 h-4 rounded-full bg-[#15803d] text-white text-[10px] font-black flex items-center justify-center shrink-0">
                                ✓
                              </span>
                              <span>Đã xong</span>
                            </span>
                            <Link
                              href={card.primaryHref}
                              className="neo-btn-neutral px-2.5 py-1 rounded-lg text-xs font-bold whitespace-nowrap"
                            >
                              Xem chi tiết
                            </Link>
                          </div>
                        </div>
                      ))}
                    </>
                  ) : (
                    <div className="neo-row rounded-b-[10px] px-4 py-3 text-xs font-semibold text-slate-600">
                      Chưa có lớp nào hoàn thành tất cả đầu việc của buổi hiện tại.
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* 6. Collapsible 1-line strip: Lớp dạy thay đã bàn giao (only when non-empty) */}
      {dismissedSubstitutes.length > 0 && (
        <details
          data-testid="dismissed-substitutes-details"
          className="neo-details-bar rounded-xl px-3.5 py-2"
        >
          <summary className="cursor-pointer text-xs sm:text-sm font-black select-none flex items-center justify-between gap-2">
            <span>
              {hasTransferredOutHidden
                ? `🔁 Lớp đã chuyển GV / Dạy thay đã bàn giao (${dismissedSubstitutes.length})`
                : `🔁 Lớp dạy thay đã bàn giao (${dismissedSubstitutes.length})`}
            </span>
          </summary>
          <div className="mt-2.5 pt-2 border-t border-amber-700/30 dark:border-amber-500/30 space-y-1.5">
            {dismissedSubstitutes.map((item) => (
              <div
                key={item.classCode}
                className="flex flex-wrap items-center justify-between gap-2 py-1.5 px-2.5 rounded-lg bg-white/90 dark:bg-slate-900/80 border border-[#0f172a]/40 dark:border-slate-600"
              >
                <div className="flex flex-wrap items-center gap-2 text-xs">
                  <span className="font-black text-[#0f172a] dark:text-slate-100">
                    {item.classCode}
                  </span>
                  {item.role === "TRANSFERRED_OUT" && (
                    <span
                      data-testid={`transferred-out-badge-${item.classCode}`}
                      className="px-2 py-0.5 rounded bg-sky-100 text-sky-950 border border-sky-700/40 dark:bg-sky-950 dark:text-sky-100 dark:border-sky-500/50 text-[11px] font-extrabold"
                    >
                      🔄 Đã chuyển GV
                      {typeof item.transferredAfterSession === "number" &&
                      item.transferredAfterSession > 0
                        ? ` (sau Buổi ${item.transferredAfterSession})`
                        : ""}
                    </span>
                  )}
                  {Array.isArray(item.substituteSessions) &&
                    item.substituteSessions.length > 0 && (
                      <span className="px-2 py-0.5 rounded bg-amber-100 text-amber-950 border border-amber-700/40 dark:bg-amber-950 dark:text-amber-100 dark:border-amber-500/50 text-[11px] font-extrabold">
                        Buổi {item.substituteSessions.join(", ")}
                      </span>
                    )}
                  {item.mainTeacherName && (
                    <span
                      title={`GV chính: ${item.mainTeacherName}`}
                      className="text-[11px] font-semibold text-slate-700 dark:text-slate-300"
                    >
                      GV chính:{" "}
                      {formatShortTeacherName(item.mainTeacherName) ||
                        item.mainTeacherName}
                    </span>
                  )}
                </div>
                <div className="flex items-center gap-1.5 shrink-0">
                  <button
                    type="button"
                    data-testid={`archive-sub-${item.classCode}`}
                    disabled={togglingDismissCode === item.classCode}
                    onClick={() => void handleArchiveHandoverClass(item.classCode)}
                    title="Xác nhận đã bàn giao xong và ẩn hẳn lớp này khỏi trang chủ"
                    className="neo-btn-neutral px-2.5 py-1 rounded-lg text-xs font-black cursor-pointer disabled:opacity-50 whitespace-nowrap"
                  >
                    {togglingDismissCode === item.classCode ? "..." : "Ẩn hẳn"}
                  </button>
                  <button
                    type="button"
                    data-testid={`restore-sub-${item.classCode}`}
                    disabled={togglingDismissCode === item.classCode}
                    onClick={() =>
                      void handleToggleSubstituteDismiss(item.classCode, false)
                    }
                    className="neo-btn-yellow px-2.5 py-1 rounded-lg text-xs font-black cursor-pointer disabled:opacity-50 whitespace-nowrap"
                  >
                    {togglingDismissCode === item.classCode ? "..." : "Khôi phục"}
                  </button>
                </div>
              </div>
            ))}
          </div>
        </details>
      )}
    </section>
  );
}
