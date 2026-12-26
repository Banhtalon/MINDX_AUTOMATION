"use client";

import React, { useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Copy,
  ExternalLink,
  Loader2,
  RefreshCw,
  Rocket,
  Sparkles,
  Users,
} from "lucide-react";
import type {
  AdminClassRowDto,
  AdminDeltaInstructorItem,
  AdminDeltaReportDto,
  AdminImmutableSnapshotDto,
  AdminInstructorSummaryDto,
  AdminTeacherDirectoryStatusDto,
  AdminTeachingChannelState,
} from "@/lib/admin-center/admin-types";
import {
  buildTeachingCheckNhanXetUrl,
  findAdminInstructorDelta,
  flattenEarlyWarnings,
  formatAdminShortTimestamp,
  formatSafeMaskedEmail,
  getTeacherConfirmBusyKey,
  resolveAdminBcnbVerified,
  resolveAdminBtvnSyncSeverity,
  resolveAdminChannelState,
  resolveSafeTeachingOrigin,
  splitAdminEarlyWarnings,
  type AdminTabKey,
} from "./admin-ui-helpers";

const MAX_BATCH_EMAIL_SELECTION = 30;

function getInstructorOpenIssueCount(inst: AdminInstructorSummaryDto): number {
  if (
    typeof inst.totalOpenIssues === "number" &&
    Number.isFinite(inst.totalOpenIssues)
  ) {
    return Math.max(0, inst.totalOpenIssues);
  }
  if (Array.isArray(inst.issueItems)) {
    return inst.issueItems.length;
  }
  return (
    Number(inst.missingWeeklyOpsClasses || 0) +
    Number(inst.ungradedBtvnTotal || 0) +
    Number(inst.missingSpckCommentsTotal || 0) +
    Number(inst.missingSpckTasksClasses || 0) +
    Number(inst.makeupDebtCount || 0) +
    Number(inst.zaloOverdueClasses || 0) +
    Number(inst.lmsOverdueClasses || 0) +
    Number(inst.checkpointMissingTotal || 0) +
    Number(inst.btvnOutOfSyncClasses || 0)
  );
}

function isInstructorEligibleForEmail(inst: AdminInstructorSummaryDto): boolean {
  const key = String(inst.teacherKey || "").trim();
  if (!key) return false;
  if (inst.canSendEmail !== true) return false;
  if (inst.hasUnresolvedEmailAudit === true) return false;
  return getInstructorOpenIssueCount(inst) > 0;
}

function computeDefaultSelectedTeacherKeys(
  instructors: AdminInstructorSummaryDto[]
): string[] {
  const out: string[] = [];
  for (const inst of instructors) {
    if (out.length >= MAX_BATCH_EMAIL_SELECTION) break;
    if (!isInstructorEligibleForEmail(inst)) continue;
    // Automatically unchecked by default when reminded within the last 24h
    if (inst.recentlyReminded24h === true) continue;
    const key = String(inst.teacherKey || "").trim();
    if (key && !out.includes(key)) {
      out.push(key);
    }
  }
  return out;
}

interface AdminTabsContentProps {
  activeTab: AdminTabKey;
  classes: AdminClassRowDto[];
  instructors: AdminInstructorSummaryDto[];
  campusZaloSummaryText: string;
  teachingBaseOrigin?: string;
  syncProgressBySession: boolean;
  onToggleSyncProgressBySession: (next: boolean) => void;
  busyClassCode: string | null;
  isBatchActionRunning: boolean;
  onRescanSingleClass: (classCode: string) => void;
  onSyncSingleBtvn: (classCode: string) => void;
  onSyncBatchBtvn: (classCodes: string[]) => void;
  onProvisionSingleSpckTasks: (classCode: string) => void;
  onProvisionBatchSpckTasks: (classCodes: string[]) => void;
  onCopyText: (label: string, text: string) => void;
  copiedKey: string | null;
  deltaReport?: AdminDeltaReportDto | null;
  latestSnapshot?: AdminImmutableSnapshotDto | null;
  directoryStatus?: AdminTeacherDirectoryStatusDto | null;
  onConfirmTeacherLink?: (
    exactNameTones: string,
    lmsTeacherId: string
  ) => void | Promise<void>;
  busyTeacherKey?: string | null;
  onOpenSingleEmailModal?: (teacher: AdminInstructorSummaryDto) => void;
  onOpenBatchEmailModal?: (teacherKeys: string[]) => void;
}

function renderAttendanceBadge(cls: AdminClassRowDto) {
  const w = cls.weeklyOps;
  if (w.attendanceStatus === "COMPLETED") {
    return (
      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-bold bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border border-emerald-500/40">
        <CheckCircle2 className="w-3.5 h-3.5" /> Đủ ({w.presentCount} có mặt,{" "}
        {w.absentCount} nghỉ)
      </span>
    );
  }
  if (w.attendanceStatus === "PARTIAL") {
    return (
      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-bold bg-amber-500/15 text-amber-800 dark:text-amber-300 border border-amber-500/40">
        <AlertTriangle className="w-3.5 h-3.5" /> Thiếu {w.unmarkedCount} HV
      </span>
    );
  }
  if (w.attendanceStatus === "NOT_MARKED") {
    return (
      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-bold bg-rose-500/15 text-rose-700 dark:text-rose-300 border border-rose-500/40">
        Chưa điểm danh
      </span>
    );
  }
  return (
    <span className="inline-flex items-center px-2 py-0.5 rounded-full text-xs font-semibold bg-slate-500/10 text-slate-600 dark:text-slate-300 border border-slate-400/30">
      Chưa đến buổi
    </span>
  );
}

function renderChannelStatePill(
  state: AdminTeachingChannelState,
  statusDetail?: string,
  testId?: string
) {
  if (state === "OVERDUE") {
    return (
      <span
        data-testid={testId}
        title={statusDetail || "Chưa hoàn thành — đã quá hạn"}
        className="inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-bold bg-rose-100 text-rose-900 border border-rose-700 dark:bg-rose-950 dark:text-rose-200 dark:border-rose-400"
      >
        Quá hạn
      </span>
    );
  }
  if (state === "IN_WINDOW") {
    return (
      <span
        data-testid={testId}
        title={statusDetail || "Chưa hoàn thành — vẫn còn trong hạn"}
        className="inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-bold bg-sky-100 text-sky-900 border border-sky-700 dark:bg-sky-950 dark:text-sky-200 dark:border-sky-400"
      >
        Còn hạn
      </span>
    );
  }
  if (state === "DONE") {
    return (
      <span
        data-testid={testId}
        title={statusDetail || "Đã hoàn thành"}
        className="inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-bold bg-emerald-100 text-emerald-900 border border-emerald-700 dark:bg-emerald-950 dark:text-emerald-200 dark:border-emerald-400"
      >
        Đã xong
      </span>
    );
  }
  return (
    <span
      data-testid={testId}
      title={statusDetail || "Chưa đủ căn cứ xác minh trạng thái kênh này"}
      className="inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-bold bg-amber-100 text-amber-900 border border-amber-700 dark:bg-amber-950 dark:text-amber-200 dark:border-amber-400"
    >
      Chưa xác minh
    </span>
  );
}

function renderBtvnSyncBadge(cls: AdminClassRowDto) {
  if (cls.btvnSyncStatus === "SYNCING") {
    return (
      <span
        data-testid={`admin-btvn-severity-${cls.classCode}`}
        className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-bold bg-sky-100 text-sky-900 border border-sky-700 dark:bg-sky-950 dark:text-sky-200 dark:border-sky-400"
      >
        <Loader2 className="w-3.5 h-3.5 animate-spin" /> Đang đẩy...
      </span>
    );
  }
  if (cls.btvnSyncStatus === "FAILED") {
    return (
      <span
        data-testid={`admin-btvn-severity-${cls.classCode}`}
        className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-bold bg-rose-100 text-rose-900 border border-rose-700 dark:bg-rose-950 dark:text-rose-200 dark:border-rose-400"
      >
        Lỗi đồng bộ
      </span>
    );
  }

  const b = cls.btvnSummary;
  const severity = resolveAdminBtvnSyncSeverity(cls);
  const mismatched = Number(b.mismatchedCells || 0);
  const missing = Number(b.missingCells || 0);
  const unmatched = Number(b.unmatchedStudents || 0);

  if (severity === "OUT_OF_SYNC" || cls.btvnSyncStatus === "OUT_OF_SYNC") {
    const countParts: string[] = [];
    if (mismatched > 0) countParts.push(`${mismatched} sai`);
    if (missing > 0) countParts.push(`${missing} thiếu`);
    const label =
      countParts.length > 0 ? `Lệch điểm (${countParts.join(", ")})` : "Lệch điểm";
    const tooltipParts: string[] = [];
    if (b.syncDetailNote) tooltipParts.push(b.syncDetailNote);
    if (unmatched > 0) {
      tooltipParts.push(
        `Đồng thời có ${unmatched} học viên chưa ghép được giữa LMS và Teaching.`
      );
    }
    return (
      <div className="flex flex-wrap items-center gap-1">
        <span
          data-testid={`admin-btvn-severity-${cls.classCode}`}
          title={tooltipParts.join(" ") || "Điểm BTVN giữa LMS và Teaching đang lệch"}
          className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-bold bg-rose-100 text-rose-900 border border-rose-700 dark:bg-rose-950 dark:text-rose-200 dark:border-rose-400"
        >
          {label}
        </span>
        {unmatched > 0 && (
          <span
            data-testid={`admin-btvn-unmatched-${cls.classCode}`}
            title={`Có ${unmatched} học viên chưa ghép được giữa LMS và Teaching`}
            className="inline-flex items-center px-1.5 py-0.5 rounded-full text-[11px] font-bold bg-amber-100 text-amber-900 border border-amber-700 dark:bg-amber-950 dark:text-amber-200 dark:border-amber-400"
          >
            ⚠️ {unmatched} HV chưa ghép
          </span>
        )}
      </div>
    );
  }

  if (severity === "INSUFFICIENT_DATA") {
    const unmatchedTip =
      unmatched > 0
        ? `Có ${unmatched} học viên chưa ghép được giữa LMS và Teaching.${
            b.syncDetailNote ? ` ${b.syncDetailNote}` : ""
          }`
        : b.syncDetailNote ||
          "Chưa đủ dữ liệu đối chiếu điểm BTVN giữa LMS và Teaching.";
    return (
      <span
        data-testid={`admin-btvn-severity-${cls.classCode}`}
        title={unmatchedTip}
        className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-bold bg-amber-100 text-amber-900 border border-amber-700 dark:bg-amber-950 dark:text-amber-200 dark:border-amber-400"
      >
        ⚠️ Chưa đủ dữ liệu
      </span>
    );
  }

  if (severity === "EARLY_MONITOR") {
    const earlyTip =
      b.syncDetailNote ||
      `Lớp giai đoạn < Buổi 7${
        missing > 0 ? ` (${missing} ô chưa đẩy lên Teaching)` : ""
      } — chỉ theo dõi, không tính lỗi lệch điểm.`;
    return (
      <span
        data-testid={`admin-btvn-severity-${cls.classCode}`}
        title={earlyTip}
        className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-bold bg-indigo-100 text-indigo-900 border border-indigo-700 dark:bg-indigo-950 dark:text-indigo-200 dark:border-indigo-400"
      >
        👁️ Theo dõi (&lt;B7)
      </span>
    );
  }

  if (severity === "NONE" && cls.btvnSyncStatus === "VERIFIED") {
    const matchedCount = b.matchedCells ?? b.teachingScoredCellsCount;
    return (
      <span
        data-testid={`admin-btvn-severity-${cls.classCode}`}
        title={
          matchedCount > 0
            ? `Đã đối chiếu khớp ${matchedCount} ô điểm trên Teaching`
            : "Đã đối chiếu khớp điểm BTVN với Teaching"
        }
        className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-bold bg-emerald-100 text-emerald-900 border border-emerald-700 dark:bg-emerald-950 dark:text-emerald-200 dark:border-emerald-400"
      >
        Đã khớp{matchedCount > 0 ? ` (${matchedCount} ô)` : ""}
      </span>
    );
  }

  if (cls.btvnSyncStatus === "NEEDS_ATTENTION") {
    return (
      <span
        data-testid={`admin-btvn-severity-${cls.classCode}`}
        className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-bold bg-amber-100 text-amber-900 border border-amber-700 dark:bg-amber-950 dark:text-amber-200 dark:border-amber-400"
      >
        Chưa có điểm để đẩy
      </span>
    );
  }

  return (
    <span
      data-testid={`admin-btvn-severity-${cls.classCode}`}
      className="inline-flex items-center px-2 py-0.5 rounded-full text-xs font-semibold bg-slate-200 text-slate-800 border border-slate-500 dark:bg-slate-800 dark:text-slate-100 dark:border-slate-500"
    >
      Chưa đẩy
    </span>
  );
}

function renderInstructorDeltaBadge(
  instDelta: AdminDeltaInstructorItem | null,
  testIdSuffix: string
) {
  if (!instDelta) return null;

  const reassignNote =
    instDelta.reassignedInCount > 0 || instDelta.reassignedOutCount > 0
      ? ` • Đổi phân công: +${instDelta.reassignedInCount}/-${instDelta.reassignedOutCount}`
      : "";
  const rolloverCount = Number(
    (
      instDelta as AdminDeltaInstructorItem & {
        sessionRolloverExcludedCount?: number;
      }
    ).sessionRolloverExcludedCount || 0
  );
  const rolloverNote =
    rolloverCount > 0
      ? ` • Sang buổi mới (không tính đã xong): ${rolloverCount}`
      : "";
  const unverifiedNote =
    instDelta.unverifiedExcludedCount > 0
      ? ` • Nguồn chưa xác minh: ${instDelta.unverifiedExcludedCount}`
      : "";
  const tooltip = instDelta.isNewTeacher
    ? `GV mới so với mốc trước (${instDelta.currentIssueCount} đầu việc hiện tại)`
    : `Đã xử lý: ${instDelta.resolvedIssuesCount} • Mới phát sinh: ${instDelta.newIssuesCount}${reassignNote}${rolloverNote}${unverifiedNote}`;

  if (instDelta.isNewTeacher) {
    return (
      <span
        data-testid={`admin-inst-delta-${testIdSuffix}`}
        title={tooltip}
        className="inline-flex items-center px-1.5 py-0.5 rounded text-[11px] font-black leading-none bg-sky-100 text-sky-900 border border-sky-700 dark:bg-sky-950 dark:text-sky-200 dark:border-sky-400"
      >
        Mới
      </span>
    );
  }

  if (instDelta.netIssueDelta < 0) {
    return (
      <span
        data-testid={`admin-inst-delta-${testIdSuffix}`}
        title={tooltip}
        className="inline-flex items-center px-1.5 py-0.5 rounded text-[11px] font-black leading-none bg-emerald-100 text-emerald-900 border border-emerald-700 dark:bg-emerald-950 dark:text-emerald-200 dark:border-emerald-400"
      >
        ▼ {instDelta.netIssueDelta}
      </span>
    );
  }

  if (instDelta.netIssueDelta > 0) {
    return (
      <span
        data-testid={`admin-inst-delta-${testIdSuffix}`}
        title={tooltip}
        className="inline-flex items-center px-1.5 py-0.5 rounded text-[11px] font-black leading-none bg-rose-100 text-rose-900 border border-rose-700 dark:bg-rose-950 dark:text-rose-200 dark:border-rose-400"
      >
        ▲ +{instDelta.netIssueDelta}
      </span>
    );
  }

  return (
    <span
      data-testid={`admin-inst-delta-${testIdSuffix}`}
      title={tooltip}
      className="inline-flex items-center px-1.5 py-0.5 rounded text-[11px] font-black leading-none bg-slate-200 text-slate-800 border border-slate-500 dark:bg-slate-800 dark:text-slate-100 dark:border-slate-500"
    >
      0
    </span>
  );
}

function renderInstructorIdentityBlock(
  inst: AdminInstructorSummaryDto,
  testIdSuffix: string,
  busyTeacherKey?: string | null,
  onConfirmTeacherLink?: (
    exactNameTones: string,
    lmsTeacherId: string
  ) => void | Promise<void>
) {
  const status = inst.identityStatus;
  if (!status) return null;

  const safeMaskedEmail = formatSafeMaskedEmail(inst.workEmailMasked);

  if (
    status === "VERIFIED_ID" ||
    status === "VERIFIED_USERNAME" ||
    status === "VERIFIED_LINKED_NAME"
  ) {
    const tierNote =
      status === "VERIFIED_ID"
        ? "Đã xác minh theo LMS Teacher ID (Tầng 1)"
        : status === "VERIFIED_USERNAME"
        ? "Đã xác minh theo tài khoản LMS (Tầng 2)"
        : "Đã xác minh theo liên kết họ tên có dấu (Tầng 3)";
    const tip = inst.emailBlockedReason
      ? `${tierNote} • ${inst.emailBlockedReason}`
      : tierNote;
    return (
      <div className="flex flex-wrap items-center gap-1.5">
        <span
          data-testid={`admin-inst-identity-${testIdSuffix}`}
          title={tip}
          className="inline-flex items-center px-1.5 py-0.5 rounded-full text-[11px] font-bold bg-emerald-100 text-emerald-900 border border-emerald-700 dark:bg-emerald-950 dark:text-emerald-200 dark:border-emerald-400"
        >
          ✓ Đã xác minh
        </span>
        {safeMaskedEmail && (
          <span
            data-testid={`admin-inst-email-${testIdSuffix}`}
            title="Email công việc đã che một phần để bảo mật"
            className="text-[11px] font-mono text-[var(--text-secondary)]"
          >
            {safeMaskedEmail}
          </span>
        )}
      </div>
    );
  }

  if (status === "NEEDS_FIRST_CONFIRM") {
    const confirmName = (inst.exactNameTones || inst.instructorName || "").trim();
    const confirmId = String(
      inst.candidateTeacherIds?.[0] || inst.lmsTeacherId || ""
    ).trim();
    const confirmBusyKey =
      confirmName && confirmId
        ? getTeacherConfirmBusyKey(confirmName, confirmId)
        : "";
    const isConfirming = Boolean(
      confirmBusyKey && busyTeacherKey === confirmBusyKey
    );

    return (
      <div className="flex flex-wrap items-center gap-1.5">
        <span
          data-testid={`admin-inst-identity-${testIdSuffix}`}
          title={
            inst.identityConflictReason ||
            "Khớp duy nhất theo họ tên có dấu trong danh bạ LMS (Tầng 3) — cần xác nhận 1 lần."
          }
          className="inline-flex items-center px-1.5 py-0.5 rounded-full text-[11px] font-bold bg-amber-100 text-amber-900 border border-amber-700 dark:bg-amber-950 dark:text-amber-200 dark:border-amber-400"
        >
          Cần xác nhận GV
        </span>
        {onConfirmTeacherLink && confirmName && confirmId && (
          <button
            type="button"
            data-testid={`admin-inst-confirm-link-${testIdSuffix}`}
            disabled={Boolean(busyTeacherKey)}
            onClick={() => onConfirmTeacherLink(confirmName, confirmId)}
            title={`Xác nhận liên kết họ tên "${confirmName}" với hồ sơ GV trên LMS`}
            className="neo-btn-yellow inline-flex items-center gap-1 px-2 py-0.5 rounded-lg text-[11px] font-extrabold disabled:opacity-50 cursor-pointer"
          >
            {isConfirming && <Loader2 className="w-3 h-3 animate-spin" />}
            ✓ Xác nhận liên kết
          </button>
        )}
      </div>
    );
  }

  const conflictTip =
    inst.identityConflictReason ||
    inst.emailBlockedReason ||
    (status === "CONFLICT_REVIEW"
      ? "Phát hiện xung đột danh tính giữa các nguồn hoặc trùng họ tên trong danh bạ LMS."
      : "Chưa khớp được hồ sơ giáo viên trong danh bạ LMS.");

  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <span
        data-testid={`admin-inst-identity-${testIdSuffix}`}
        title={conflictTip}
        className="inline-flex items-center px-1.5 py-0.5 rounded-full text-[11px] font-bold bg-rose-100 text-rose-900 border border-rose-700 dark:bg-rose-950 dark:text-rose-200 dark:border-rose-400"
      >
        ⚠️ Cần đối chiếu
      </span>
    </div>
  );
}

function renderTaskStatusBadge(cls: AdminClassRowDto) {
  const st = cls.spckTasks.taskStatus;
  if (st === "READY") {
    return (
      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-bold bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border border-emerald-500/40">
        Đủ 5/5 (100%)
      </span>
    );
  }
  if (st === "MISSING_PROJECT") {
    return (
      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-bold bg-rose-500/15 text-rose-700 dark:text-rose-300 border border-rose-500/40">
        Chưa có dự án SPCK
      </span>
    );
  }
  if (st === "INCOMPLETE_TASKS") {
    return (
      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-bold bg-amber-500/15 text-amber-800 dark:text-amber-300 border border-amber-500/40">
        Thiếu việc ({cls.spckTasks.taskCount}/5 • {cls.spckTasks.totalWeightPercent}%)
      </span>
    );
  }
  if (st === "NEEDS_STUDENT_ASSIGN") {
    return (
      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-bold bg-amber-500/15 text-amber-800 dark:text-amber-300 border border-amber-500/40">
        Thiếu gán HV ({cls.spckTasks.assignedStudentCount}/{cls.teachingStudentCount})
      </span>
    );
  }
  return (
    <span className="inline-flex items-center px-2 py-0.5 rounded-full text-xs font-semibold bg-slate-500/10 text-slate-600 dark:text-slate-300 border border-slate-400/30">
      Chưa đến B10
    </span>
  );
}

export function AdminTabsContent({
  activeTab,
  classes,
  instructors,
  campusZaloSummaryText,
  teachingBaseOrigin,
  syncProgressBySession,
  onToggleSyncProgressBySession,
  busyClassCode,
  isBatchActionRunning,
  onRescanSingleClass,
  onSyncSingleBtvn,
  onSyncBatchBtvn,
  onProvisionSingleSpckTasks,
  onProvisionBatchSpckTasks,
  onCopyText,
  copiedKey,
  deltaReport,
  latestSnapshot,
  directoryStatus,
  onConfirmTeacherLink,
  busyTeacherKey,
  onOpenSingleEmailModal,
  onOpenBatchEmailModal,
}: AdminTabsContentProps) {
  const [expandedSpckClasses, setExpandedSpckClasses] = useState<
    Record<string, boolean>
  >({});

  const eligibleTeacherKeys = useMemo(() => {
    const out: string[] = [];
    for (const inst of instructors) {
      if (!isInstructorEligibleForEmail(inst)) continue;
      const key = String(inst.teacherKey || "").trim();
      if (key && !out.includes(key)) out.push(key);
    }
    return out;
  }, [instructors]);

  const defaultSelectedKeys = useMemo(
    () => computeDefaultSelectedTeacherKeys(instructors),
    [instructors]
  );

  const selectionSignature = useMemo(
    () =>
      instructors
        .map(
          (inst) =>
            `${String(inst.teacherKey || "").trim()}:${
              isInstructorEligibleForEmail(inst) ? 1 : 0
            }:${inst.recentlyReminded24h === true ? 1 : 0}`
        )
        .join("|"),
    [instructors]
  );

  const [selectedTeacherKeys, setSelectedTeacherKeys] = useState<string[]>(() =>
    computeDefaultSelectedTeacherKeys(instructors)
  );

  useEffect(() => {
    setSelectedTeacherKeys(defaultSelectedKeys);
  }, [selectionSignature, defaultSelectedKeys]);

  const selectedEligibleKeys = useMemo(() => {
    const eligibleSet = new Set(eligibleTeacherKeys);
    return selectedTeacherKeys
      .filter((k) => eligibleSet.has(k))
      .slice(0, MAX_BATCH_EMAIL_SELECTION);
  }, [eligibleTeacherKeys, selectedTeacherKeys]);

  const toggleTeacherSelection = (teacherKey: string) => {
    const cleanKey = String(teacherKey || "").trim();
    if (!cleanKey) return;
    setSelectedTeacherKeys((prev) => {
      if (prev.includes(cleanKey)) {
        return prev.filter((k) => k !== cleanKey);
      }
      if (prev.length >= MAX_BATCH_EMAIL_SELECTION) {
        return prev;
      }
      return [...prev, cleanKey];
    });
  };

  const toggleSelectAllEligible = () => {
    if (selectedEligibleKeys.length > 0) {
      setSelectedTeacherKeys([]);
      return;
    }
    setSelectedTeacherKeys(
      defaultSelectedKeys.length > 0
        ? defaultSelectedKeys
        : eligibleTeacherKeys.slice(0, MAX_BATCH_EMAIL_SELECTION)
    );
  };

  const safeTeachingOrigin = resolveSafeTeachingOrigin(teachingBaseOrigin);

  const toggleSpckExpand = (code: string) => {
    setExpandedSpckClasses((prev) => ({ ...prev, [code]: !prev[code] }));
  };

  if (activeTab === "weekly") {
    return (
      <div className="space-y-3">
        <div className="mindx-card rounded-xl px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs">
          <span className="font-bold text-[var(--text-primary)]">
            Tổng hợp tuần nhẹ — điểm danh &amp; duyệt lỗi 48h thao tác trực tiếp trên Teaching
          </span>
          <div className="flex flex-wrap items-center gap-1.5">
            <a
              href={`${safeTeachingOrigin}/check_nhanxet.php`}
              target="_blank"
              rel="noopener noreferrer"
              data-testid="admin-open-check-48h-top-link"
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-xs font-bold border border-[var(--border-card)] bg-[var(--surface-subtle)] text-[var(--text-primary)] hover:opacity-85"
            >
              📋 Mở Check 48h Teaching <ExternalLink className="w-3 h-3" />
            </a>
            <a
              href={`${safeTeachingOrigin}/hocsinh.php`}
              target="_blank"
              rel="noopener noreferrer"
              data-testid="admin-open-hocsinh-top-link"
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-xs font-bold border border-[var(--border-card)] bg-[var(--surface-subtle)] text-[var(--text-primary)] hover:opacity-85"
            >
              👥 Quản lý HS Teaching <ExternalLink className="w-3 h-3" />
            </a>
          </div>
        </div>
        {classes.length === 0 ? (
          <div className="mindx-card rounded-xl p-8 text-center text-sm text-[var(--text-secondary)]">
            Không có lớp nào khớp bộ lọc hiện tại. Bấm{" "}
            <strong>Quét toàn cơ sở</strong> để tải dữ liệu mới nhất từ LMS và
            Teaching.
          </div>
        ) : (
          <div className="overflow-x-auto mindx-card rounded-xl">
            <table className="w-full text-left text-xs sm:text-sm border-collapse">
              <thead>
                <tr className="border-b border-[var(--border-card)] bg-[var(--surface-subtle)]">
                  <th className="p-3 font-bold">Lớp &amp; GV</th>
                  <th className="p-3 font-bold">Buổi &amp; Ca học</th>
                  <th className="p-3 font-bold">Điểm danh</th>
                  <th className="p-3 font-bold">Tổng kết &amp; NX HV</th>
                  <th className="p-3 font-bold">NX Zalo (Teaching) / NX LMS</th>
                  <th className="p-3 font-bold">Mốc &amp; Thao tác</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border-card)]">
                {classes.map((cls) => {
                  const isBusy = busyClassCode === cls.classCode;
                  const sn = cls.weeklyOps.evaluatedSessionNumber || cls.currentSessionNumber;
                  const bcnbVerified = resolveAdminBcnbVerified(cls);
                  const zaloState = resolveAdminChannelState(
                    cls.weeklyOps.zaloChannelState,
                    cls.weeklyOps.isZaloLateOrMissing,
                    bcnbVerified
                  );
                  const lmsState = resolveAdminChannelState(
                    cls.weeklyOps.lmsChannelState,
                    cls.weeklyOps.isLmsLateOrMissing,
                    bcnbVerified
                  );
                  return (
                    <tr
                      key={cls.classCode}
                      className="hover:bg-[var(--surface-subtle)]/60 transition-colors align-top"
                    >
                      <td className="p-3 space-y-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-black text-sm">
                            {cls.classCode}
                          </span>
                          <span
                            className={`px-1.5 py-0.5 rounded text-[10px] font-bold ${
                              cls.blockType === "ROBOTICS"
                                ? "bg-purple-500/15 text-purple-700 dark:text-purple-300"
                                : "bg-sky-500/15 text-sky-700 dark:text-sky-300"
                            }`}
                          >
                            {cls.blockType}
                          </span>
                          {cls.isMakeupClass && (
                            <span className="px-1.5 py-0.5 rounded text-[10px] font-bold bg-slate-500/15 text-slate-700 dark:text-slate-300">
                              -HB
                            </span>
                          )}
                        </div>
                        <div className="text-xs text-[var(--text-secondary)]">
                          GV: <strong>{cls.mainTeacher || "Chưa gán"}</strong>
                          {cls.assistantTeacher
                            ? ` • TA: ${cls.assistantTeacher}`
                            : ""}
                        </div>
                        {cls.weeklyOps.isSessionTeacherDifferent &&
                          cls.weeklyOps.evaluatedSessionTeacher && (
                            <div
                              data-testid={`admin-session-teacher-${cls.classCode}`}
                              className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[11px] font-bold bg-amber-500/15 text-amber-800 dark:text-amber-300 border border-amber-500/40"
                            >
                              🔁 Đứng lớp B{sn}:{" "}
                              {cls.weeklyOps.evaluatedSessionTeacher}
                            </div>
                          )}
                        <div className="text-[11px] text-[var(--text-secondary)]">
                          Sĩ số: LMS {cls.activeStudentCount} / Teaching{" "}
                          {cls.teachingStudentCount}
                        </div>
                      </td>

                      <td className="p-3 space-y-1">
                        <div className="font-bold">
                          Buổi {sn > 0 ? sn : "?"}
                        </div>
                        <div className="text-xs text-[var(--text-secondary)] whitespace-nowrap">
                          {cls.weeklyOps.evaluatedSessionDate ||
                            cls.currentSessionDate ||
                            "-"}
                        </div>
                        {cls.timeSlot && (
                          <div className="text-[11px] text-[var(--text-secondary)]">
                            {cls.timeSlot}
                          </div>
                        )}
                      </td>

                      <td className="p-3 space-y-1">
                        {renderAttendanceBadge(cls)}
                      </td>

                      <td className="p-3 space-y-1">
                        <div>
                          {cls.weeklyOps.hasSummaryAndHomework ? (
                            <span className="text-xs font-bold text-emerald-700 dark:text-emerald-300">
                              ✓ Đủ Tổng kết buổi
                            </span>
                          ) : cls.weeklyOps.evaluatedSessionNumber > 0 ? (
                            <span className="text-xs font-bold text-rose-700 dark:text-rose-300">
                              ✗ Thiếu Tổng kết buổi
                            </span>
                          ) : (
                            <span className="text-xs text-[var(--text-secondary)]">
                              Chưa kiểm tra
                            </span>
                          )}
                        </div>
                        {cls.weeklyOps.presentCount > 0 && (
                          <div className="text-xs">
                            NX học viên:{" "}
                            <strong
                              className={
                                cls.weeklyOps.missingCommentStudentNames.length > 0
                                  ? "text-rose-700 dark:text-rose-300"
                                  : "text-emerald-700 dark:text-emerald-300"
                              }
                            >
                              {cls.weeklyOps.commentedPresentCount}/
                              {cls.weeklyOps.presentCount} HV
                            </strong>
                          </div>
                        )}
                        {cls.weeklyOps.missingCommentStudentNames.length > 0 && (
                          <div className="text-[11px] text-rose-700 dark:text-rose-300">
                            Thiếu: {cls.weeklyOps.missingCommentStudentNames.join(", ")}
                          </div>
                        )}
                      </td>

                      <td className="p-3 space-y-1.5 text-xs">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-semibold text-[var(--text-secondary)]">
                            NX Zalo (Teaching):
                          </span>
                          {renderChannelStatePill(
                            zaloState,
                            cls.weeklyOps.zaloStatus,
                            `admin-weekly-zalo-state-${cls.classCode}`
                          )}
                          {cls.weeklyOps.zaloDeadline && (
                            <span className="text-[11px] text-[var(--text-secondary)]">
                              ({cls.weeklyOps.zaloDeadline})
                            </span>
                          )}
                        </div>
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-semibold text-[var(--text-secondary)]">
                            NX LMS:
                          </span>
                          {renderChannelStatePill(
                            lmsState,
                            cls.weeklyOps.lmsCheckStatus,
                            `admin-weekly-lms-state-${cls.classCode}`
                          )}
                          {cls.weeklyOps.lmsDeadline && (
                            <span className="text-[11px] text-[var(--text-secondary)]">
                              ({cls.weeklyOps.lmsDeadline})
                            </span>
                          )}
                        </div>
                        {!bcnbVerified && (
                          <div>
                            <span
                              data-testid={`admin-bcnb-unverified-${cls.classCode}`}
                              title={
                                cls.weeklyOps.bcnbVerifiedAt
                                  ? `BCNB tuần này chưa xác minh${
                                      cls.weeklyOps.bcnbUnverifiedReason
                                        ? ` (${cls.weeklyOps.bcnbUnverifiedReason})`
                                        : ""
                                    }. Mốc xác minh trước: ${formatAdminShortTimestamp(
                                      cls.weeklyOps.bcnbVerifiedAt
                                    )}`
                                  : cls.weeklyOps.bcnbUnverifiedReason ||
                                    "Chưa xác minh đúng tuần bảng Kiểm tra nhận xét (BCNB) trên Teaching."
                              }
                              className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-bold bg-amber-100 text-amber-900 border border-amber-700 dark:bg-amber-950 dark:text-amber-200 dark:border-amber-400"
                            >
                              <AlertTriangle className="w-3 h-3 shrink-0" />
                              BCNB chưa xác minh
                            </span>
                          </div>
                        )}
                        {cls.weeklyOps.checkIssueNote && (
                          <div className="text-[11px] text-amber-700 dark:text-amber-300">
                            {cls.weeklyOps.checkIssueNote}
                          </div>
                        )}
                      </td>

                      <td className="p-3 space-y-2">
                        {cls.weeklyOps.checkpointAlert && (
                          <div
                            className={`px-2 py-1 rounded text-xs font-semibold border ${
                              cls.weeklyOps.checkpointAlert.isMakeupPendingOnly
                                ? "bg-sky-500/15 border-sky-500/40 text-sky-800 dark:text-sky-200"
                                : "bg-amber-500/15 border-amber-500/40 text-amber-800 dark:text-amber-200"
                            }`}
                          >
                            {cls.weeklyOps.checkpointAlert.isMakeupPendingOnly ? "🕒 " : ""}
                            {cls.weeklyOps.checkpointAlert.message}
                          </div>
                        )}
                        {cls.specialEvent && !cls.weeklyOps.checkpointAlert && (
                          <div className="text-xs font-semibold text-indigo-700 dark:text-indigo-300">
                            Sự kiện tuần: {cls.specialEvent}
                          </div>
                        )}
                        <div className="flex flex-wrap gap-1.5">
                          <a
                            href={cls.lmsCommentsUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-xs font-bold border border-[var(--border-card)] bg-[var(--surface-subtle)] hover:opacity-85"
                          >
                            Mở LMS <ExternalLink className="w-3 h-3" />
                          </a>
                          <a
                            href={buildTeachingCheckNhanXetUrl(
                              safeTeachingOrigin,
                              cls.weeklyOps.evaluatedSessionDate || cls.currentSessionDate
                            )}
                            target="_blank"
                            rel="noopener noreferrer"
                            data-testid={`admin-row-check-48h-${cls.classCode}`}
                            title="Mở đúng tuần buổi học trên trang Kiểm tra nhận xét 48h của Teaching"
                            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-xs font-bold border border-[var(--border-card)] bg-[var(--surface-subtle)] hover:opacity-85"
                          >
                            Check 48h <ExternalLink className="w-3 h-3" />
                          </a>
                          <button
                            type="button"
                            disabled={isBusy || isBatchActionRunning}
                            onClick={() => onRescanSingleClass(cls.classCode)}
                            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-xs font-bold border border-[var(--border-card)] bg-[var(--surface-card)] hover:bg-[var(--surface-subtle)] disabled:opacity-50"
                          >
                            {isBusy ? (
                              <Loader2 className="w-3 h-3 animate-spin" />
                            ) : (
                              <RefreshCw className="w-3 h-3" />
                            )}
                            Quét lại lớp
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    );
  }

  if (activeTab === "btvn") {
    const codingClasses = classes.filter((c) => c.blockType === "CODING");
    const batchTargets = codingClasses
      .filter((c) => !c.isMakeupClass)
      .map((c) => c.classCode);

    return (
      <div className="space-y-3">
        <div className="mindx-card mindx-card-blue rounded-xl p-3.5 flex flex-wrap items-center justify-between gap-3">
          <div className="font-bold text-sm">
            Đồng bộ BTVN khối Coding sang Teaching ({codingClasses.length} lớp)
          </div>
          <button
            type="button"
            disabled={isBatchActionRunning || batchTargets.length === 0}
            onClick={() => onSyncBatchBtvn(batchTargets)}
            className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl text-xs sm:text-sm font-black bg-sky-600 hover:bg-sky-700 text-white shadow disabled:opacity-50"
          >
            {isBatchActionRunning ? (
              <Loader2 className="w-4 h-4 animate-spin" />
            ) : (
              <Rocket className="w-4 h-4" />
            )}
            Quét điểm BTVN &amp; Đẩy sang Teaching ({batchTargets.length} lớp)
          </button>
        </div>

        {codingClasses.length === 0 ? (
          <div className="mindx-card rounded-xl p-8 text-center text-sm text-[var(--text-secondary)]">
            Không có lớp Coding nào khớp bộ lọc hiện tại.
          </div>
        ) : (
          <div className="overflow-x-auto mindx-card rounded-xl">
            <table className="w-full text-left text-xs sm:text-sm border-collapse">
              <thead>
                <tr className="border-b border-[var(--border-card)] bg-[var(--surface-subtle)]">
                  <th className="p-3 font-bold">Lớp Coding &amp; GV</th>
                  <th className="p-3 font-bold">Tỷ lệ nộp BTVN gần nhất</th>
                  <th className="p-3 font-bold">Bài HV nộp GV chưa chấm</th>
                  <th className="p-3 font-bold">Trạng thái Teaching</th>
                  <th className="p-3 font-bold">Hành động &amp; Link nhanh</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border-card)]">
                {codingClasses.map((cls) => {
                  const isBusy = busyClassCode === cls.classCode;
                  const b = cls.btvnSummary;
                  return (
                    <tr
                      key={cls.classCode}
                      className="hover:bg-[var(--surface-subtle)]/60 align-top"
                    >
                      <td className="p-3 space-y-1">
                        <div className="font-black text-sm">{cls.classCode}</div>
                        <div className="text-xs text-[var(--text-secondary)]">
                          Buổi {cls.currentSessionNumber || "?"} • GV:{" "}
                          <strong>{cls.mainTeacher || "Chưa gán"}</strong>
                        </div>
                      </td>

                      <td className="p-3 space-y-1">
                        {b.applicable ? (
                          <>
                            <div className="flex items-center gap-2">
                              <span
                                className={`font-black text-sm ${
                                  b.lowSubmissionWarning
                                    ? "text-rose-700 dark:text-rose-300"
                                    : "text-emerald-700 dark:text-emerald-300"
                                }`}
                              >
                                {b.submissionRatePercent}%
                              </span>
                              <span className="text-xs text-[var(--text-secondary)]">
                                ({b.submittedCount}/{b.expectedCount} HV • Buổi{" "}
                                {b.latestHomeworkSessionNumber || "?"})
                              </span>
                            </div>
                            {b.lowSubmissionWarning && (
                              <span className="inline-block px-2 py-0.5 rounded bg-rose-500/15 text-rose-700 dark:text-rose-300 text-[11px] font-bold">
                                Cảnh báo nộp thấp (&lt; 50%)
                              </span>
                            )}
                          </>
                        ) : (
                          <span className="text-xs text-[var(--text-secondary)]">
                            Chưa có dữ liệu BTVN
                          </span>
                        )}
                      </td>

                      <td className="p-3 space-y-1">
                        {b.ungradedCellsCount > 0 ? (
                          <div className="space-y-0.5">
                            <span className="inline-flex items-center px-2 py-0.5 rounded-full text-xs font-bold bg-rose-500/15 text-rose-700 dark:text-rose-300 border border-rose-500/40">
                              Còn {b.ungradedCellsCount} bài chờ chấm
                            </span>
                            <div className="text-[11px] text-[var(--text-secondary)]">
                              Buổi: {b.ungradedSessions.join(", ")}
                            </div>
                          </div>
                        ) : (
                          <span className="text-xs font-bold text-emerald-700 dark:text-emerald-300">
                            ✓ Không tồn bài chờ chấm
                          </span>
                        )}
                        <div className="text-[11px] text-[var(--text-secondary)]">
                          Đã chấm: {b.gradedCellsCount} • Làm lại: {b.redoCellsCount}
                        </div>
                      </td>

                      <td className="p-3 space-y-1">
                        {renderBtvnSyncBadge(cls)}
                        {cls.btvnSyncedAt && (
                          <div className="text-[11px] text-[var(--text-secondary)]">
                            Lúc: {cls.btvnSyncedAt.slice(0, 16).replace("T", " ")}
                          </div>
                        )}
                        {cls.btvnLastError && (
                          <div className="text-[11px] text-amber-700 dark:text-amber-300 max-w-xs">
                            {cls.btvnLastError}
                          </div>
                        )}
                      </td>

                      <td className="p-3">
                        <div className="flex flex-wrap gap-1.5">
                          <button
                            type="button"
                            disabled={isBusy || isBatchActionRunning}
                            onClick={() => onSyncSingleBtvn(cls.classCode)}
                            className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg text-xs font-bold bg-amber-500 hover:bg-amber-600 text-slate-950 disabled:opacity-50"
                          >
                            {isBusy ? (
                              <Loader2 className="w-3.5 h-3.5 animate-spin" />
                            ) : (
                              <Rocket className="w-3.5 h-3.5" />
                            )}
                            Đẩy điểm Teaching
                          </button>
                          <a
                            href={cls.teachingScoreBoardUrl}
                            target="_blank"
                            rel="noreferrer"
                            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-bold border border-[var(--border-card)] bg-[var(--surface-subtle)] hover:opacity-85"
                          >
                            🌐 Điểm Teaching <ExternalLink className="w-3 h-3" />
                          </a>
                          <a
                            href={cls.teachingStudentsUrl}
                            target="_blank"
                            rel="noreferrer"
                            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-bold border border-[var(--border-card)] bg-[var(--surface-card)] hover:bg-[var(--surface-subtle)]"
                          >
                            👥 DS Học sinh <ExternalLink className="w-3 h-3" />
                          </a>
                          <a
                            href={cls.lmsHomeworkUrl}
                            target="_blank"
                            rel="noreferrer"
                            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-bold border border-[var(--border-card)] bg-[var(--surface-card)] hover:bg-[var(--surface-subtle)]"
                          >
                            📝 Mở LMS <ExternalLink className="w-3 h-3" />
                          </a>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    );
  }

  if (activeTab === "spck") {
    const spckClasses = classes.filter((c) => c.spckAudit.applicable);
    return (
      <div className="space-y-3">
        <div className="mindx-card rounded-xl px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs">
          <span className="font-bold text-[var(--text-primary)]">
            Giám sát SPCK (B12–14) &amp; Phiếu B14 — soi sâu nội dung &amp; AI QC mở trực tiếp trên Teaching
          </span>
          <a
            href={`${safeTeachingOrigin}/check_nhanxet.php`}
            target="_blank"
            rel="noopener noreferrer"
            data-testid="admin-spck-open-check-ai-top-link"
            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-xs font-bold border border-[var(--border-card)] bg-[var(--surface-subtle)] text-[var(--text-primary)] hover:opacity-85"
          >
            🤖 Check 48h &amp; AI QC Teaching <ExternalLink className="w-3 h-3" />
          </a>
        </div>
        {spckClasses.length === 0 ? (
          <div className="mindx-card rounded-xl p-8 text-center text-sm text-[var(--text-secondary)]">
            Hiện chưa có lớp nào ở giai đoạn Buổi 12–14 hoặc vừa kết thúc trong
            bộ lọc này.
          </div>
        ) : (
          <div className="space-y-2.5">
            {spckClasses.map((cls) => {
              const s = cls.spckAudit;
              const isDataUnavailable = Boolean(s.dataUnavailable);
              const isMediaUnavailable =
                Boolean(s.mediaFieldsUnavailable) && !isDataUnavailable;
              const isExpanded = Boolean(expandedSpckClasses[cls.classCode]);
              const hasGap = isDataUnavailable
                ? s.session14FinalEval.missingEvalStudents.length > 0
                : s.totalMissingUploads > 0 ||
                  s.totalMissingMediaOrLinks > 0 ||
                  s.totalMissingTeacherComments > 0 ||
                  s.session14FinalEval.missingEvalStudents.length > 0;
              return (
                <div
                  key={cls.classCode}
                  className={`mindx-card rounded-xl p-4 space-y-3 ${
                    isDataUnavailable
                      ? "mindx-card-blue"
                      : hasGap
                      ? "mindx-card-amber"
                      : "mindx-card-emerald"
                  }`}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="space-y-0.5">
                      <div className="flex items-center gap-2">
                        <span className="font-black text-base">
                          {cls.classCode}
                        </span>
                        <span className="text-xs px-2 py-0.5 rounded bg-[var(--surface-subtle)] border border-[var(--border-card)] font-semibold">
                          Buổi {cls.currentSessionNumber || "?"} • {cls.status}
                        </span>
                        <span className="text-xs text-[var(--text-secondary)]">
                          GV: <strong>{cls.mainTeacher || "Chưa rõ"}</strong>
                        </span>
                      </div>
                      <div className="flex flex-wrap gap-2 text-xs">
                        {isDataUnavailable ? (
                          <span
                            data-testid={`admin-spck-unavailable-${cls.classCode}`}
                            title={
                              s.dataUnavailableReason ||
                              "Không đọc được danh sách sản phẩm SPCK từ LMS; chưa đánh lỗi thiếu bài."
                            }
                            className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded font-bold bg-slate-200 text-slate-900 border-2 border-slate-900 dark:bg-slate-800 dark:text-slate-100 dark:border-slate-400"
                          >
                            <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                            Chưa đủ dữ liệu
                          </span>
                        ) : (
                          <>
                            {(["12", "13", "14"] as const).map((sn) => {
                              const slot = s.slots[sn];
                              if (!slot.sessionOccurred) return null;
                              const slotLabel = slot.isLegoCluster1314
                                ? "B13–14"
                                : `B${sn}`;
                              return (
                                <span
                                  key={sn}
                                  className="px-2 py-0.5 rounded bg-[var(--surface-subtle)] border border-[var(--border-card)]"
                                >
                                  {slotLabel}: Nộp{" "}
                                  <strong>
                                    {slot.uploadedCount}/{slot.requiredCount}
                                  </strong>{" "}
                                  • NX GV:{" "}
                                  <strong>
                                    {slot.commentedCount}/{slot.uploadedCount}
                                  </strong>
                                </span>
                              );
                            })}
                            {isMediaUnavailable && (
                              <span
                                data-testid={`admin-spck-media-unavailable-${cls.classCode}`}
                                title="LMS trả về dữ liệu rút gọn nên tạm bỏ qua kiểm tra ảnh/link; số lượt nộp và nhận xét GV vẫn chính xác."
                                className="px-2 py-0.5 rounded font-bold bg-sky-100 text-sky-950 border border-sky-700 dark:bg-sky-950 dark:text-sky-100 dark:border-sky-400"
                              >
                                Ảnh/link: Chưa đọc được
                              </span>
                            )}
                            {Boolean(s.rosterCoverageWarning) && (
                              <span
                                data-testid={`admin-spck-roster-warning-${cls.classCode}`}
                                title={s.rosterCoverageWarning}
                                className="inline-flex items-center gap-1 px-2 py-0.5 rounded font-bold bg-amber-100 text-amber-950 border-2 border-slate-900 shadow-[2px_2px_0px_#0f172a] dark:bg-amber-950 dark:text-amber-100 dark:border-amber-400 dark:shadow-[2px_2px_0px_#020617]"
                              >
                                <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                                Vượt 20 bài: Chưa kiểm chứng HV ngoài DS
                              </span>
                            )}
                          </>
                        )}
                        {s.session14FinalEval.applicable && (
                          <span className="px-2 py-0.5 rounded bg-[var(--surface-subtle)] border border-[var(--border-card)]">
                            B14 Đánh giá: Demo{" "}
                            <strong>
                              {s.session14FinalEval.demoScoredCount}/
                              {s.session14FinalEval.requiredCount}
                            </strong>{" "}
                            • {s.session14FinalEval.requiredCompetencyCount ?? 9} ĐNL{" "}
                            <strong>
                              {s.session14FinalEval.competencyCompleteCount}/
                              {s.session14FinalEval.requiredCount}
                            </strong>{" "}
                            • Thư 3 phần{" "}
                            <strong>
                              {s.session14FinalEval.mindx3PartCommentCount}/
                              {s.session14FinalEval.requiredCount}
                            </strong>
                          </span>
                        )}
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        onClick={() => toggleSpckExpand(cls.classCode)}
                        className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg text-xs font-bold border border-[var(--border-card)] bg-[var(--surface-card)] hover:bg-[var(--surface-subtle)]"
                      >
                        <Users className="w-3.5 h-3.5" />
                        {isExpanded
                          ? "Thu gọn chi tiết HV"
                          : isDataUnavailable
                          ? "Chưa đủ dữ liệu"
                          : hasGap
                          ? `Xem danh sách thiếu (${s.totalMissingUploads} nộp / ${s.totalMissingTeacherComments} NX)`
                          : "Xem chi tiết đủ 100%"}
                        {isExpanded ? (
                          <ChevronUp className="w-3.5 h-3.5" />
                        ) : (
                          <ChevronDown className="w-3.5 h-3.5" />
                        )}
                      </button>
                      <a
                        href={cls.lmsCommentsUrl}
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-bold border border-[var(--border-card)] bg-[var(--surface-subtle)] hover:opacity-85"
                      >
                        Mở SPCK LMS <ExternalLink className="w-3 h-3" />
                      </a>
                      <a
                        href={buildTeachingCheckNhanXetUrl(
                          safeTeachingOrigin,
                          cls.weeklyOps.evaluatedSessionDate || cls.currentSessionDate
                        )}
                        target="_blank"
                        rel="noopener noreferrer"
                        data-testid={`admin-spck-check-ai-${cls.classCode}`}
                        title="Mở bảng Check 48h & AI QC trên Teaching đúng tuần của lớp này"
                        className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-bold border border-[var(--border-card)] bg-[var(--surface-card)] text-[var(--text-primary)] hover:bg-[var(--surface-subtle)]"
                      >
                        🤖 AI QC Teaching <ExternalLink className="w-3 h-3" />
                      </a>
                    </div>
                  </div>

                  {isExpanded && (
                    <div className="border-t border-[var(--border-card)] pt-3 grid grid-cols-1 md:grid-cols-3 gap-3 text-xs">
                      {isDataUnavailable ? (
                        <div
                          data-testid={`admin-spck-unavailable-detail-${cls.classCode}`}
                          className="md:col-span-3 p-2.5 rounded-lg bg-slate-100 text-slate-900 border-2 border-slate-900 dark:bg-slate-900 dark:text-slate-100 dark:border-slate-500 space-y-1"
                        >
                          <div className="font-bold">
                            Chưa đủ dữ liệu sản phẩm SPCK (B12–14)
                          </div>
                          {s.dataUnavailableReason && (
                            <div className="text-slate-700 dark:text-slate-300">
                              {s.dataUnavailableReason}
                            </div>
                          )}
                        </div>
                      ) : (
                        (["12", "13", "14"] as const)
                          .filter((sn) => {
                            const hasCluster = (["12", "13", "14"] as const).some(
                              (k) => Boolean(s.slots[k]?.isLegoCluster1314)
                            );
                            return !hasCluster || Boolean(s.slots[sn]?.sessionOccurred);
                          })
                          .map((sn) => {
                            const slot = s.slots[sn];
                            const heading = slot.isLegoCluster1314
                              ? "Cụm Buổi 13–14"
                              : `Buổi ${sn}`;
                            return (
                              <div
                                key={sn}
                                className="p-2.5 rounded-lg bg-[var(--surface-subtle)] border border-[var(--border-card)] space-y-1.5"
                              >
                                <div className="font-bold">
                                  {heading}{" "}
                                  {slot.sessionOccurred
                                    ? `(${slot.uploadedCount}/${slot.requiredCount})`
                                    : "(Chưa học)"}
                                </div>
                                {slot.sessionOccurred && (
                                  <>
                                    <div>
                                      <span className="text-[var(--text-secondary)]">
                                        Thiếu nộp:
                                      </span>{" "}
                                      <strong className="text-rose-700 dark:text-rose-300">
                                        {slot.missingUploadStudents.length > 0
                                          ? slot.missingUploadStudents.join(", ")
                                          : "Đủ"}
                                      </strong>
                                    </div>
                                    <div>
                                      <span className="text-[var(--text-secondary)]">
                                        Thiếu ảnh/link:
                                      </span>{" "}
                                      {isMediaUnavailable ? (
                                        <strong className="text-slate-700 dark:text-slate-200">
                                          Chưa đọc được
                                        </strong>
                                      ) : (
                                        <strong className="text-amber-700 dark:text-amber-300">
                                          {slot.missingImageOrLinkStudents.length > 0
                                            ? slot.missingImageOrLinkStudents.join(", ")
                                            : "Đủ"}
                                        </strong>
                                      )}
                                    </div>
                                    <div>
                                      <span className="text-[var(--text-secondary)]">
                                        Thiếu nhận xét GV:
                                      </span>{" "}
                                      <strong className="text-rose-700 dark:text-rose-300">
                                        {slot.missingTeacherCommentStudents.length > 0
                                          ? slot.missingTeacherCommentStudents.join(", ")
                                          : "Đủ"}
                                      </strong>
                                    </div>
                                  </>
                                )}
                              </div>
                            );
                          })
                      )}
                      {!isDataUnavailable && s.rosterCoverageWarning && (
                        <div
                          data-testid={`admin-spck-roster-warning-detail-${cls.classCode}`}
                          className="md:col-span-3 px-2.5 py-2 rounded-lg font-medium bg-amber-100 text-amber-950 border-2 border-slate-900 shadow-[2px_2px_0px_#0f172a] dark:bg-amber-950 dark:text-amber-100 dark:border-amber-400 dark:shadow-[2px_2px_0px_#020617] flex items-start gap-2"
                        >
                          <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                          <span>{s.rosterCoverageWarning}</span>
                        </div>
                      )}
                      {s.session14FinalEval.applicable && (
                        <div className="md:col-span-3 p-2.5 rounded-lg bg-[var(--surface-subtle)] border border-[var(--border-card)]">
                          <span className="font-bold">
                            Thiếu phiếu đánh giá cuối khóa Buổi 14:
                          </span>{" "}
                          <strong className="text-rose-700 dark:text-rose-300">
                            {s.session14FinalEval.missingEvalStudents.length > 0
                              ? s.session14FinalEval.missingEvalStudents.join(", ")
                              : `Đã đủ 100% (Demo + ${s.session14FinalEval.requiredCompetencyCount ?? 9} ĐNL + Thư 3 phần)`}
                          </strong>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    );
  }

  if (activeTab === "gt9") {
    const gt9Classes = classes.filter(
      (c) => c.spckTasks.eligibleGt9 || c.spckTasks.hasProject
    );
    const missingGt9Codes = gt9Classes
      .filter((c) => c.spckTasks.eligibleGt9 && c.spckTasks.taskStatus !== "READY")
      .map((c) => c.classCode);

    return (
      <div className="space-y-3">
        <div className="mindx-card mindx-card-purple rounded-xl p-3.5 flex flex-wrap items-center justify-between gap-3">
          <div className="space-y-1">
            <div className="font-bold text-sm">
              Lớp &gt; Buổi 9 (Buổi 10–14) &amp; Tự động Tạo 5 Nhiệm vụ SPCK (20% × 5)
            </div>
            <label
              title="B10: 0% • B11: 20% • B12: 60% • B13: 80% • B14: 100%, không hạ % đã có"
              className="inline-flex items-center gap-2 text-xs cursor-pointer select-none"
            >
              <input
                type="checkbox"
                checked={syncProgressBySession}
                onChange={(e) => onToggleSyncProgressBySession(e.target.checked)}
                className="rounded border-slate-400"
              />
              <span>
                📈 Tự cập nhật % tiến độ theo buổi hiện tại
              </span>
            </label>
          </div>
          <button
            type="button"
            disabled={isBatchActionRunning || missingGt9Codes.length === 0}
            onClick={() => onProvisionBatchSpckTasks(missingGt9Codes)}
            className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl text-xs sm:text-sm font-black bg-purple-600 hover:bg-purple-700 text-white shadow disabled:opacity-50"
          >
            {isBatchActionRunning ? (
              <Loader2 className="w-4 h-4 animate-spin" />
            ) : (
              <Sparkles className="w-4 h-4" />
            )}
            Tạo 5 nhiệm vụ SPCK cho tất cả lớp còn thiếu ({missingGt9Codes.length})
          </button>
        </div>

        {gt9Classes.length === 0 ? (
          <div className="mindx-card rounded-xl p-8 text-center text-sm text-[var(--text-secondary)]">
            Không có lớp &gt; Buổi 9 nào trong bộ lọc hiện tại.
          </div>
        ) : (
          <div className="overflow-x-auto mindx-card rounded-xl">
            <table className="w-full text-left text-xs sm:text-sm border-collapse">
              <thead>
                <tr className="border-b border-[var(--border-card)] bg-[var(--surface-subtle)]">
                  <th className="p-3 font-bold">Lớp &amp; Thời gian LMS</th>
                  <th className="p-3 font-bold">Dự án trên Teaching</th>
                  <th className="p-3 font-bold">5 Phần nhiệm vụ</th>
                  <th className="p-3 font-bold">Tiến độ HV</th>
                  <th className="p-3 font-bold">Thao tác</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border-card)]">
                {gt9Classes.map((cls) => {
                  const isBusy = busyClassCode === cls.classCode;
                  const t = cls.spckTasks;
                  return (
                    <tr
                      key={cls.classCode}
                      className="hover:bg-[var(--surface-subtle)]/60 align-top"
                    >
                      <td className="p-3 space-y-1">
                        <div className="font-black text-sm">{cls.classCode}</div>
                        <div className="text-xs text-[var(--text-secondary)]">
                          Buổi {cls.currentSessionNumber || "?"} • GV:{" "}
                          <strong>{cls.mainTeacher || "Chưa gán"}</strong>
                        </div>
                        <div className="text-[11px] text-[var(--text-secondary)] whitespace-nowrap">
                          {t.startDate || cls.startDate || "?"} &rarr;{" "}
                          {t.endDate || cls.endDate || "?"}
                        </div>
                      </td>

                      <td className="p-3 space-y-1 text-xs">
                        {t.hasProject ? (
                          <div>
                            <div className="font-bold text-emerald-700 dark:text-emerald-300">
                              ✓ {t.projectName || `SPCK - ${cls.classCode}`}
                            </div>
                            <div className="text-[11px] text-[var(--text-secondary)]">
                              ID #{t.projectId}
                            </div>
                          </div>
                        ) : (
                          <span className="font-bold text-rose-700 dark:text-rose-300">
                            Chưa tạo dự án
                          </span>
                        )}
                      </td>

                      <td className="p-3 space-y-1">
                        {renderTaskStatusBadge(cls)}
                        {cls.spckTasksLastError && (
                          <div className="text-[11px] text-rose-700 dark:text-rose-300 max-w-xs">
                            {cls.spckTasksLastError}
                          </div>
                        )}
                      </td>

                      <td className="p-3 space-y-1 text-xs">
                        <div>
                          Hiện tại: <strong>{t.averageProgressPercent}%</strong>{" "}
                          / Mục tiêu B{cls.currentSessionNumber}:{" "}
                          <strong>{t.targetProgressPercent}%</strong>
                        </div>
                        <div className="w-28 h-2 rounded-full bg-slate-200 dark:bg-slate-700 overflow-hidden">
                          <div
                            className="h-full bg-emerald-500"
                            style={{
                              width: `${Math.min(100, Math.max(0, t.averageProgressPercent))}%`,
                            }}
                          />
                        </div>
                      </td>

                      <td className="p-3">
                        <div className="flex flex-wrap gap-1.5">
                          <button
                            type="button"
                            disabled={isBusy || isBatchActionRunning}
                            onClick={() => onProvisionSingleSpckTasks(cls.classCode)}
                            className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg text-xs font-bold bg-purple-600 hover:bg-purple-700 text-white disabled:opacity-50"
                          >
                            {isBusy ? (
                              <Loader2 className="w-3.5 h-3.5 animate-spin" />
                            ) : (
                              <Sparkles className="w-3.5 h-3.5" />
                            )}
                            Tạo / Bổ sung 5 nhiệm vụ
                          </button>
                          <a
                            href={cls.teachingProgressUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-bold border border-[var(--border-card)] bg-[var(--surface-subtle)] hover:opacity-85"
                          >
                            🌐 Mở Dự án Teaching{" "}
                            <ExternalLink className="w-3 h-3" />
                          </a>
                          <a
                            href={`/teaching-projects?classId=${encodeURIComponent(
                              cls.classCode
                            )}`}
                            data-testid={`admin-open-bot-project-${cls.classCode}`}
                            title="Mở trang chỉnh chi tiết Dự án & Tiến độ của lớp này trên Bot"
                            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-bold border border-[var(--border-card)] bg-[var(--surface-card)] hover:bg-[var(--surface-subtle)]"
                          >
                            ⚙️ Dự án Bot
                          </a>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    );
  }

  // Tab 5: Instructors + Zalo 1-click Copy + Email 2-Step Reminders + Early Warnings
  const warnings = flattenEarlyWarnings(classes);
  const { studentWarnings, rosterMismatchWarnings } =
    splitAdminEarlyWarnings(warnings);
  const selectedEligibleSet = new Set(selectedEligibleKeys);
  const reachedBatchCap =
    selectedEligibleKeys.length >= MAX_BATCH_EMAIL_SELECTION;

  return (
    <div className="space-y-4">
      <div className="mindx-card mindx-card-emerald rounded-xl p-4 flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-bold text-sm">
            Tin nhắn tổng hợp nhắc việc toàn cơ sở (Zalo Group Giảng viên)
          </span>
          {directoryStatus && (
            <span
              data-testid="admin-teacher-directory-status"
              title={
                directoryStatus.directoryComplete
                  ? `Danh bạ GV LMS đầy đủ (${directoryStatus.activeTeachers}/${directoryStatus.totalTeachers} hoạt động)${
                      directoryStatus.syncedAt
                        ? ` • Đồng bộ lúc ${formatAdminShortTimestamp(
                            directoryStatus.syncedAt
                          )}`
                        : ""
                    }`
                  : directoryStatus.error ||
                    "Danh bạ GV LMS chưa đầy đủ — chạy Quét toàn cơ sở để cập nhật."
              }
              className={`inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-bold border ${
                directoryStatus.directoryComplete
                  ? "bg-emerald-100 text-emerald-900 border-emerald-700 dark:bg-emerald-950 dark:text-emerald-200 dark:border-emerald-400"
                  : "bg-amber-100 text-amber-900 border-amber-700 dark:bg-amber-950 dark:text-amber-200 dark:border-amber-400"
              }`}
            >
              {directoryStatus.directoryComplete
                ? `Danh bạ GV: ${directoryStatus.activeTeachers} hoạt động`
                : "Danh bạ GV chưa đủ"}
            </span>
          )}
          {latestSnapshot?.createdAt && (
            <span
              data-testid="admin-tab5-snapshot-badge"
              title={`Bản chụp bất biến #${latestSnapshot.snapshotId}`}
              className="inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-bold bg-slate-200 text-slate-800 border border-slate-500 dark:bg-slate-800 dark:text-slate-100 dark:border-slate-500"
            >
              Mốc chụp: {formatAdminShortTimestamp(latestSnapshot.createdAt)}
            </span>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            data-testid="admin-tab5-batch-email-btn"
            disabled={
              selectedEligibleKeys.length === 0 || !onOpenBatchEmailModal
            }
            onClick={() =>
              onOpenBatchEmailModal?.(
                selectedEligibleKeys.slice(0, MAX_BATCH_EMAIL_SELECTION)
              )
            }
            title={
              selectedEligibleKeys.length > 0
                ? `Mở bản xem trước gửi riêng email nhắc việc cho ${selectedEligibleKeys.length} giảng viên đã chọn (tối đa ${MAX_BATCH_EMAIL_SELECTION} GV/lô)`
                : "Tick chọn ít nhất 1 giảng viên hợp lệ ở bảng bên dưới (GV đã nhắc <24h tự động bỏ chọn mặc định)"
            }
            className="neo-btn-blue mindx-dark-keep inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs sm:text-sm font-black disabled:opacity-50 cursor-pointer"
          >
            📧 Gửi nhắc ({selectedEligibleKeys.length} GV)
          </button>
          <button
            type="button"
            onClick={() => onCopyText("CAMPUS", campusZaloSummaryText)}
            className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl text-xs sm:text-sm font-black bg-emerald-600 hover:bg-emerald-700 text-white shadow cursor-pointer"
          >
            {copiedKey === "CAMPUS" ? (
              <>
                <Check className="w-4 h-4" /> Đã copy tổng hợp cơ sở!
              </>
            ) : (
              <>
                <Copy className="w-4 h-4" /> Copy tổng hợp toàn cơ sở
              </>
            )}
          </button>
        </div>
      </div>

      <div className="mindx-card rounded-xl overflow-x-auto">
        <table className="w-full text-left text-xs sm:text-sm border-collapse">
          <thead>
            <tr className="border-b border-[var(--border-card)] bg-[var(--surface-subtle)]">
              <th className="p-3 w-10 text-center">
                <input
                  type="checkbox"
                  aria-label="Chọn tất cả giảng viên đủ điều kiện gửi email"
                  data-testid="admin-tab5-select-all-eligible"
                  checked={
                    eligibleTeacherKeys.length > 0 &&
                    selectedEligibleKeys.length > 0
                  }
                  disabled={eligibleTeacherKeys.length === 0}
                  onChange={toggleSelectAllEligible}
                  title={`Chọn / bỏ chọn các giảng viên đủ điều kiện gửi email (tối đa ${MAX_BATCH_EMAIL_SELECTION} GV, tự bỏ chọn GV đã nhắc <24h)`}
                />
              </th>
              <th className="p-3 font-bold">Giảng viên</th>
              <th className="p-3 font-bold">Số lớp</th>
              <th className="p-3 font-bold">Thiếu vận hành tuần</th>
              <th className="p-3 font-bold">BTVN chờ chấm</th>
              <th className="p-3 font-bold">Thiếu NX SPCK</th>
              <th className="p-3 font-bold">Thiếu NV &gt; B9</th>
              <th className="p-3 font-bold">Nhắc việc Zalo &amp; Email</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-[var(--border-card)]">
            {instructors.length === 0 ? (
              <tr>
                <td
                  colSpan={8}
                  className="p-6 text-center text-sm text-[var(--text-secondary)]"
                >
                  Chưa có dữ liệu tổng hợp theo giảng viên.
                </td>
              </tr>
            ) : (
              instructors.map((inst, idx) => {
                const rowKey = inst.teacherKey || `${inst.instructorName}_${idx}`;
                const cleanTeacherKey = String(inst.teacherKey || "").trim();
                const copyKey = `INST_${inst.teacherKey || inst.instructorName}`;
                const isCopied = copiedKey === copyKey;
                const instDelta = findAdminInstructorDelta(deltaReport, inst);
                const openIssuesCount = getInstructorOpenIssueCount(inst);
                const hasIssues = openIssuesCount > 0;
                const isEligibleForEmail = isInstructorEligibleForEmail(inst);
                const isChecked =
                  Boolean(cleanTeacherKey) &&
                  selectedEligibleSet.has(cleanTeacherKey);
                const checkboxDisabled =
                  !isEligibleForEmail || (!isChecked && reachedBatchCap);

                const emailBlockedTooltip = inst.hasUnresolvedEmailAudit
                  ? "Đang có email ở trạng thái chưa rõ kết quả (UNKNOWN/SENDING) — cần đối chiếu trước khi gửi tiếp."
                  : !inst.canSendEmail
                  ? inst.emailBlockedReason ||
                    "Chưa xác minh danh tính hoặc chưa có email công việc hợp lệ trong danh bạ LMS."
                  : !hasIssues
                  ? "Giảng viên hiện không có đầu việc tồn đọng cần nhắc."
                  : "Xem trước & gửi Email nhắc việc riêng cho giảng viên này (2 bước xác nhận).";

                const checkboxTooltip =
                  !isChecked && reachedBatchCap && isEligibleForEmail
                    ? `Đã đạt giới hạn tối đa ${MAX_BATCH_EMAIL_SELECTION} giảng viên cho mỗi lô gửi email.`
                    : emailBlockedTooltip;

                return (
                  <tr
                    key={rowKey}
                    className="hover:bg-[var(--surface-subtle)]/60 align-top"
                  >
                    <td className="p-3 text-center">
                      <input
                        type="checkbox"
                        aria-label={`Chọn gửi email cho ${inst.instructorName}`}
                        data-testid={`admin-inst-select-${rowKey}`}
                        checked={isChecked}
                        disabled={checkboxDisabled}
                        onChange={() =>
                          cleanTeacherKey &&
                          toggleTeacherSelection(cleanTeacherKey)
                        }
                        title={checkboxTooltip}
                      />
                    </td>
                    <td className="p-3 space-y-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-bold">{inst.instructorName}</span>
                        {renderInstructorDeltaBadge(instDelta, rowKey)}
                        {inst.recentlyReminded24h === true && (
                          <span
                            data-testid={`admin-inst-reminded-24h-${rowKey}`}
                            title={
                              inst.lastRemindedAt
                                ? `Đã gửi nhắc email lúc ${formatAdminShortTimestamp(
                                    inst.lastRemindedAt
                                  )} — tự động bỏ chọn mặc định trong lô`
                                : "Đã gửi nhắc email trong vòng 24 giờ qua — tự động bỏ chọn mặc định trong lô"
                            }
                            className="inline-flex items-center px-1.5 py-0.5 rounded-full text-[11px] font-bold bg-amber-100 text-amber-900 border border-amber-700 dark:bg-amber-950 dark:text-amber-200 dark:border-amber-400"
                          >
                            Đã nhắc &lt;24h
                          </span>
                        )}
                        {inst.hasUnresolvedEmailAudit === true && (
                          <span
                            data-testid={`admin-inst-unresolved-audit-${rowKey}`}
                            title="Đang có email ở trạng thái UNKNOWN/SENDING — khóa gửi lại cho tới khi đối chiếu xong"
                            className="inline-flex items-center px-1.5 py-0.5 rounded-full text-[11px] font-bold bg-rose-100 text-rose-900 border border-rose-700 dark:bg-rose-950 dark:text-rose-200 dark:border-rose-400"
                          >
                            ⏳ Chờ đối chiếu Email
                          </span>
                        )}
                      </div>
                      {renderInstructorIdentityBlock(
                        inst,
                        rowKey,
                        busyTeacherKey,
                        onConfirmTeacherLink
                      )}
                      <div className="text-[11px] text-[var(--text-secondary)]">
                        {inst.classCodes.join(", ")}
                      </div>
                    </td>
                    <td className="p-3 font-semibold">{inst.totalClasses}</td>
                    <td className="p-3">
                      <strong
                        className={
                          inst.missingWeeklyOpsClasses > 0
                            ? "text-rose-700 dark:text-rose-300"
                            : "text-emerald-700 dark:text-emerald-300"
                        }
                      >
                        {inst.missingWeeklyOpsClasses}
                      </strong>
                    </td>
                    <td className="p-3">
                      <strong
                        className={
                          inst.ungradedBtvnTotal > 0
                            ? "text-amber-700 dark:text-amber-300"
                            : "text-emerald-700 dark:text-emerald-300"
                        }
                      >
                        {inst.ungradedBtvnTotal}
                      </strong>
                    </td>
                    <td className="p-3">
                      <strong
                        className={
                          inst.missingSpckCommentsTotal > 0
                            ? "text-rose-700 dark:text-rose-300"
                            : "text-emerald-700 dark:text-emerald-300"
                        }
                      >
                        {inst.missingSpckCommentsTotal}
                      </strong>
                    </td>
                    <td className="p-3">
                      <strong
                        className={
                          inst.missingSpckTasksClasses > 0
                            ? "text-purple-700 dark:text-purple-300"
                            : "text-emerald-700 dark:text-emerald-300"
                        }
                      >
                        {inst.missingSpckTasksClasses}
                      </strong>
                    </td>
                    <td className="p-3">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() =>
                            onCopyText(copyKey, inst.zaloReminderText)
                          }
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold bg-emerald-600 hover:bg-emerald-700 text-white cursor-pointer"
                        >
                          {isCopied ? (
                            <>
                              <Check className="w-3.5 h-3.5" /> Đã copy!
                            </>
                          ) : (
                            <>
                              <Copy className="w-3.5 h-3.5" /> Copy nhắc việc Zalo
                            </>
                          )}
                        </button>
                        <button
                          type="button"
                          data-testid={`admin-inst-email-btn-${rowKey}`}
                          disabled={!isEligibleForEmail || !onOpenSingleEmailModal}
                          onClick={() => onOpenSingleEmailModal?.(inst)}
                          title={emailBlockedTooltip}
                          className="neo-btn-blue mindx-dark-keep inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-black disabled:opacity-45 disabled:cursor-not-allowed cursor-pointer"
                        >
                          ✉️ Nhắc GV
                        </button>
                      </div>
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>

      <div
        data-testid="admin-student-warnings-card"
        className="mindx-card mindx-card-red rounded-xl p-4 space-y-3"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="font-bold text-sm flex items-center gap-2">
            <AlertTriangle className="w-4 h-4 text-rose-600 dark:text-rose-400" />
            Cảnh báo sớm Học viên &amp; Nợ học bù ({studentWarnings.length})
          </div>
          <a
            href={`${safeTeachingOrigin}/hocbu.php`}
            target="_blank"
            rel="noopener noreferrer"
            data-testid="admin-open-hocbu-teaching-link"
            title="Mở trang Quản lý Học bù trên Teaching"
            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-xs font-bold border border-[var(--border-card)] bg-[var(--surface-subtle)] text-[var(--text-primary)] hover:opacity-85"
          >
            📚 Mở Học bù Teaching <ExternalLink className="w-3 h-3" />
          </a>
        </div>
        {studentWarnings.length === 0 ? (
          <div className="text-xs text-[var(--text-secondary)]">
            Không phát hiện học viên nghỉ liên tiếp, bỏ BTVN 3 buổi, điểm CP thấp
            (&lt; 2.5) hay nợ học bù trong bộ lọc này.
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
            {studentWarnings.map((w, idx) => (
              <div
                key={`${w.classCode}_${w.type}_${w.studentName || idx}`}
                className="p-3 rounded-lg bg-[var(--surface-subtle)] border border-[var(--border-card)] text-xs space-y-1"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-black">
                    {w.classCode}
                    {w.studentName ? ` • ${w.studentName}` : ""}
                  </span>
                  <span
                    className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${
                      w.severity === "HIGH"
                        ? "bg-rose-500/15 text-rose-700 dark:text-rose-300"
                        : "bg-amber-500/15 text-amber-800 dark:text-amber-300"
                    }`}
                  >
                    {w.type}
                  </span>
                </div>
                <div className="text-[var(--text-secondary)]">
                  GV: {w.mainTeacher} — {w.detail}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {rosterMismatchWarnings.length > 0 && (
        <details
          data-testid="admin-roster-mismatch-details"
          className="mindx-card rounded-xl px-4 py-3 text-xs"
        >
          <summary className="cursor-pointer select-none list-none flex flex-wrap items-center justify-between gap-2 font-bold text-[var(--text-primary)]">
            <span>
              ℹ️ Tham khảo: Chênh lệch sĩ số LMS ↔ Teaching (
              {rosterMismatchWarnings.length} lớp) — Teaching tự đồng bộ 13:00 &amp; 23:00
            </span>
            <a
              href={`${safeTeachingOrigin}/hocsinh.php`}
              target="_blank"
              rel="noopener noreferrer"
              onClick={(e) => e.stopPropagation()}
              data-testid="admin-roster-mismatch-teaching-link"
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-xs font-bold border border-[var(--border-card)] bg-[var(--surface-subtle)] text-[var(--text-primary)] hover:opacity-85"
            >
              Mở Teaching <ExternalLink className="w-3 h-3" />
            </a>
          </summary>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5 mt-3 pt-3 border-t border-[var(--border-card)]">
            {rosterMismatchWarnings.map((w, idx) => (
              <div
                key={`${w.classCode}_${w.type}_${idx}`}
                className="p-2.5 rounded-lg bg-[var(--surface-subtle)] border border-[var(--border-card)] text-xs space-y-1"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-black">{w.classCode}</span>
                  <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-slate-500/15 text-slate-700 dark:text-slate-200">
                    ROSTER_MISMATCH
                  </span>
                </div>
                <div className="text-[var(--text-secondary)]">
                  GV: {w.mainTeacher} — {w.detail}
                </div>
              </div>
            ))}
          </div>
        </details>
      )}
    </div>
  );
}
