"use client";

import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  ExternalLink,
  FileSpreadsheet,
  Loader2,
  Mail,
  RefreshCw,
  ShieldAlert,
  X,
} from "lucide-react";
import type {
  AdminBatchTeacherEmailPreviewDto,
  AdminBatchTeacherEmailPreviewItemDto,
  AdminEmailAuditSummaryDto,
  AdminEmailConfigPublicStatusDto,
  AdminEmailSendResultDto,
  AdminInstructorSummaryDto,
  AdminManagerEmailPreviewDto,
  AdminTeacherEmailPreviewDto,
} from "@/lib/admin-center/admin-types";
import {
  formatAdminShortTimestamp,
  formatSafeMaskedEmail,
} from "./admin-ui-helpers";

export type AdminEmailModalRequest =
  | { type: "SINGLE_TEACHER"; teacher: AdminInstructorSummaryDto }
  | {
      type: "BATCH_TEACHERS";
      teacherKeys: string[];
      instructors: AdminInstructorSummaryDto[];
    }
  | { type: "MANAGER_REPORT" }
  | { type: "RECONCILE" }
  | null;

interface TeacherPreviewResponseDto extends AdminTeacherEmailPreviewDto {
  manualGmailComposeUrl?: string | null;
  smtpConfigured?: boolean;
  outboundDispatchGuardLocked?: boolean;
  outboundDispatchGuardReason?: string | null;
}

interface BatchSkippedItemDto {
  teacherKey: string;
  instructorName: string;
  blockedCode?: string | null;
  blockedReason?: string | null;
}

interface BatchPreviewResponseDto extends AdminBatchTeacherEmailPreviewDto {
  skippedItems?: BatchSkippedItemDto[];
  smtpConfigured?: boolean;
  outboundDispatchGuardLocked?: boolean;
  outboundDispatchGuardReason?: string | null;
}

interface ManagerAllowlistOptionDto {
  index: number;
  sha256: string;
  masked: string;
  selected: boolean;
}

interface ManagerPreviewResponseDto extends AdminManagerEmailPreviewDto {
  manualGmailComposeUrl?: string | null;
  csvNotAttachedInManualCompose?: boolean;
  availableAllowlistRecipients?: ManagerAllowlistOptionDto[];
  smtpConfigured?: boolean;
  outboundDispatchGuardLocked?: boolean;
  outboundDispatchGuardReason?: string | null;
}

interface SendResultResponseDto extends AdminEmailSendResultDto {
  deliveryStatusLabel?: string;
}

interface DuplicateGuardPromptState {
  message: string;
  existingAuditUuid?: string | null;
  secondsAgo?: number | null;
}

export type AdminEmailConfigPublicStatusExtendedDto =
  AdminEmailConfigPublicStatusDto & {
    outboundDispatchGuardStatus?: string | null;
  };

export interface AdminEmailModalsProps {
  modal: AdminEmailModalRequest;
  centerCode: string;
  snapshotId?: string | null;
  viewIncludeMakeup: boolean;
  emailConfigStatus?: AdminEmailConfigPublicStatusExtendedDto | null;
  unresolvedAudits?: AdminEmailAuditSummaryDto[];
  onClose: () => void;
  onAfterMutation?: () => void | Promise<void>;
}

function isPlainObject(value: unknown): value is Record<string, any> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function generateClientBatchUuid(): string {
  try {
    if (
      typeof globalThis !== "undefined" &&
      globalThis.crypto &&
      typeof globalThis.crypto.randomUUID === "function"
    ) {
      return `batch_${globalThis.crypto.randomUUID()}`;
    }
  } catch {
    // Fallback below when crypto.randomUUID is unavailable
  }
  return `batch_${Date.now().toString(36)}_${Math.random()
    .toString(36)
    .slice(2, 10)}`;
}

async function readStrictJson(res: Response): Promise<{
  ok: boolean;
  status: number;
  data: Record<string, any>;
}> {
  let raw: unknown = null;
  let validJson = true;
  try {
    raw = await res.json();
  } catch {
    validJson = false;
  }
  const obj = isPlainObject(raw) ? raw : {};
  if (!isPlainObject(raw)) validJson = false;
  return {
    ok: res.ok && validJson && obj.success === true,
    status: res.status,
    data: obj,
  };
}

/**
 * Allows only genuine Gmail web compose URLs (`https://mail.google.com/...`)
 * to prevent javascript:/data:/arbitrary-origin URL injection.
 */
export function getSafeGmailComposeUrl(rawUrl?: string | null): string | null {
  const clean = String(rawUrl || "").trim();
  if (!clean || /\s/.test(clean)) return null;
  try {
    const parsed = new URL(clean);
    if (parsed.protocol !== "https:") return null;
    if (parsed.hostname.toLowerCase() !== "mail.google.com") return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

export function getEmailDeliveryStatusMeta(
  status?: string | null,
  explicitLabel?: string | null
): {
  label: string;
  tone: "emerald" | "amber" | "rose" | "sky" | "slate";
} {
  const code = String(status || "").trim().toUpperCase();
  const custom = String(explicitLabel || "").trim();
  if (code === "SENT_SMTP") {
    return { label: custom || "Máy chủ đã nhận", tone: "emerald" };
  }
  if (code === "PARTIAL") {
    return { label: custom || "Nhận một phần", tone: "amber" };
  }
  if (code === "UNKNOWN") {
    return { label: custom || "Chưa rõ - cần đối chiếu", tone: "rose" };
  }
  if (code === "SENDING") {
    return { label: custom || "Đang gửi - cần đối chiếu", tone: "amber" };
  }
  if (code === "REJECTED") {
    return { label: custom || "Từ chối", tone: "rose" };
  }
  if (code === "FAILED_BEFORE_SEND") {
    return { label: custom || "Lỗi trước khi gửi", tone: "rose" };
  }
  if (code === "DRY_RUN") {
    return { label: custom || "Chế độ giả lập", tone: "sky" };
  }
  if (code === "RECONCILED_CONFIRMED_SENT") {
    return { label: custom || "Đã đối chiếu: Đã gửi", tone: "emerald" };
  }
  if (
    code === "RECONCILED_CONFIRMED_NOT_SENT" ||
    code === "RECONCILED_NOT_SENT"
  ) {
    return { label: custom || "Đã đối chiếu: Chưa gửi", tone: "slate" };
  }
  return { label: custom || code || "Không xác định", tone: "slate" };
}

function getTonePillClass(
  tone: "emerald" | "amber" | "rose" | "sky" | "slate"
): string {
  if (tone === "emerald") {
    return "bg-emerald-100 text-emerald-900 border-emerald-700 dark:bg-emerald-950 dark:text-emerald-200 dark:border-emerald-400";
  }
  if (tone === "amber") {
    return "bg-amber-100 text-amber-900 border-amber-700 dark:bg-amber-950 dark:text-amber-200 dark:border-amber-400";
  }
  if (tone === "rose") {
    return "bg-rose-100 text-rose-900 border-rose-700 dark:bg-rose-950 dark:text-rose-200 dark:border-rose-400";
  }
  if (tone === "sky") {
    return "bg-sky-100 text-sky-900 border-sky-700 dark:bg-sky-950 dark:text-sky-200 dark:border-sky-400";
  }
  return "bg-slate-200 text-slate-900 border-slate-600 dark:bg-slate-800 dark:text-slate-100 dark:border-slate-500";
}

function getAuditKindLabel(kind: string): string {
  const upper = String(kind || "").toUpperCase();
  if (upper === "TEACHER_SINGLE") return "Nhắc lẻ GV";
  if (upper === "TEACHER_BATCH") return "Nhắc lô GV";
  if (upper === "MANAGER_REPORT") return "Báo cáo Quản lý";
  return kind || "Email";
}

function renderStatusPill(
  status?: string | null,
  explicitLabel?: string | null,
  testId?: string
) {
  const meta = getEmailDeliveryStatusMeta(status, explicitLabel);
  return (
    <span
      data-testid={testId}
      className={`inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-black border ${getTonePillClass(
        meta.tone
      )}`}
    >
      {meta.label}
    </span>
  );
}

export function renderDeliveryStatusIcon(status?: string | null) {
  const code = String(status || "").trim().toUpperCase();
  if (code === "SENT_SMTP" || code === "DRY_RUN") {
    return (
      <CheckCircle2
        data-testid="admin-delivery-icon-ok"
        className="w-4 h-4 shrink-0 text-emerald-700 dark:text-emerald-300"
      />
    );
  }
  if (code === "PARTIAL" || code === "SENDING") {
    return (
      <AlertTriangle
        data-testid="admin-delivery-icon-warn"
        className="w-4 h-4 shrink-0 text-amber-700 dark:text-amber-300"
      />
    );
  }
  return (
    <AlertTriangle
      data-testid="admin-delivery-icon-error"
      className="w-4 h-4 shrink-0 text-rose-700 dark:text-rose-300"
    />
  );
}

export type OutboundDispatchGuardStatus =
  | "MISSING"
  | "LOCKED"
  | "CORRUPT"
  | "WATERMARK_LAG"
  | "INVALID_DB_WATERMARKS";

export function resolveOutboundGuardStatus(
  explicitStatus?: string | null,
  reason?: string | null
): OutboundDispatchGuardStatus {
  const upper = String(explicitStatus || "").trim().toUpperCase();
  if (
    upper === "MISSING" ||
    upper === "LOCKED" ||
    upper === "CORRUPT" ||
    upper === "WATERMARK_LAG" ||
    upper === "INVALID_DB_WATERMARKS"
  ) {
    return upper;
  }
  const msg = String(reason || "");
  if (
    /thiếu tệp đối chiếu|outbound_dispatch_guard\.json.*khởi tạo|\bMISSING\b/i.test(
      msg
    )
  ) {
    return "MISSING";
  }
  if (/CORRUPT|hỏng|không hợp lệ/i.test(msg)) {
    return "CORRUPT";
  }
  if (/WATERMARK_LAG|lệch mốc|thấp hơn/i.test(msg)) {
    return "WATERMARK_LAG";
  }
  return "LOCKED";
}

function extractGuardLockFromResponse(
  status: number,
  data: Record<string, any>
): { status: OutboundDispatchGuardStatus; reason: string } | null {
  const code = String(data.errorCode || data.code || "").trim().toUpperCase();
  if (status !== 423 && code !== "OUTBOUND_DISPATCH_GUARD_LOCKED") {
    return null;
  }
  const reason = String(
    data.error ||
      data.message ||
      "Cổng gửi email đang tạm khóa theo chế độ bảo vệ chống gửi trùng."
  );
  return {
    status: resolveOutboundGuardStatus(
      typeof data.guardStatus === "string"
        ? data.guardStatus
        : typeof data.guard?.status === "string"
        ? data.guard.status
        : null,
      reason
    ),
    reason,
  };
}

export interface OutboundDispatchGuardBannerProps {
  guardStatus?: string | null;
  guardReason?: string | null;
  testId?: string;
  onResolved?: () => void | Promise<void>;
}

export function OutboundDispatchGuardBanner({
  guardStatus,
  guardReason,
  testId = "admin-outbound-guard-banner",
  onResolved,
}: OutboundDispatchGuardBannerProps) {
  const effectiveStatus = resolveOutboundGuardStatus(guardStatus, guardReason);
  const isMissing = effectiveStatus === "MISSING";

  const [reconcileNote, setReconcileNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const handleInitFirstTime = async () => {
    if (busy) return;
    setBusy(true);
    setActionError(null);
    try {
      const res = await fetch("/api/system/db-backup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "INIT_OUTBOUND_GUARD",
          confirmInitialized: true,
        }),
      });
      const { ok, status, data } = await readStrictJson(res);
      if (!ok) {
        setActionError(
          String(
            data.error ||
              data.message ||
              `Không thể khởi tạo mốc gửi lần đầu (HTTP ${status}).`
          )
        );
        return;
      }
      await onResolved?.();
    } catch (err: unknown) {
      setActionError(
        err instanceof Error
          ? err.message
          : "Lỗi kết nối khi khởi tạo mốc gửi lần đầu."
      );
    } finally {
      setBusy(false);
    }
  };

  const handleUnlockAfterReconcile = async () => {
    const cleanNote = reconcileNote.trim();
    if (!cleanNote) {
      setActionError("Bắt buộc nhập ghi chú đối chiếu trước khi mở khóa gửi.");
      return;
    }
    if (busy) return;
    setBusy(true);
    setActionError(null);
    try {
      const res = await fetch("/api/system/db-backup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "UNLOCK_OUTBOUND_GUARD",
          confirmReconciled: true,
          reconcileNote: cleanNote,
        }),
      });
      const { ok, status, data } = await readStrictJson(res);
      if (!ok) {
        setActionError(
          String(
            data.error ||
              data.message ||
              `Không thể mở khóa cổng gửi (HTTP ${status}).`
          )
        );
        return;
      }
      setReconcileNote("");
      await onResolved?.();
    } catch (err: unknown) {
      setActionError(
        err instanceof Error
          ? err.message
          : "Lỗi kết nối khi đối chiếu và mở khóa cổng gửi."
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      data-testid={testId}
      data-guard-status={effectiveStatus}
      className={`rounded-xl px-3.5 py-2.5 text-xs font-bold space-y-2 border-2 ${
        isMissing
          ? "border-[#0f172a] border-l-[6px] border-l-amber-600 bg-amber-50 text-amber-950 shadow-[2px_2px_0px_#0f172a] dark:border-amber-400 dark:border-l-amber-400 dark:bg-amber-950 dark:text-amber-100 dark:shadow-[2px_2px_0px_#020617]"
          : "border-[#0f172a] border-l-[6px] border-l-rose-600 bg-rose-50 text-rose-950 shadow-[2px_2px_0px_#0f172a] dark:border-rose-400 dark:border-l-rose-400 dark:bg-rose-950 dark:text-rose-100 dark:shadow-[2px_2px_0px_#020617]"
      }`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-start gap-2 min-w-0 flex-1">
          <ShieldAlert className="w-4 h-4 shrink-0 mt-0.5" />
          <span className="break-words">
            {guardReason ||
              (isMissing
                ? "Chưa khởi tạo mốc bảo vệ gửi ra ngoài (outbound_dispatch_guard) — cần khởi tạo 1 lần trước khi gửi Email."
                : `Cổng gửi Email đang tạm khóa (${effectiveStatus}) — cần đối chiếu và mở khóa lại.`)}
          </span>
        </div>

        {isMissing && (
          <button
            type="button"
            data-testid={`${testId}-init-btn`}
            disabled={busy}
            onClick={() => void handleInitFirstTime()}
            title="Khởi tạo mốc đối chiếu lần đầu cho máy mới triển khai (ghi nhận watermark hiện tại của SQLite)"
            className="neo-btn-yellow mindx-dark-keep inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-black disabled:opacity-50 cursor-pointer shrink-0"
          >
            {busy && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
            🔓 Khởi tạo mốc gửi lần đầu
          </button>
        )}
      </div>

      {!isMissing && (
        <div className="flex flex-wrap items-center gap-2">
          <input
            type="text"
            data-testid={`${testId}-note-input`}
            value={reconcileNote}
            disabled={busy}
            onChange={(e) => setReconcileNote(e.target.value)}
            placeholder="Nhập ghi chú đối chiếu bắt buộc (VD: Đã kiểm tra hộp thư Sent sau khi khôi phục DB...)"
            className="flex-1 min-w-[220px] px-2.5 py-1.5 rounded-lg text-xs font-semibold bg-white text-[#0f172a] dark:bg-[#0b1324] dark:text-[#f8fafc] border-2 border-[#0f172a] dark:border-slate-500"
          />
          <button
            type="button"
            data-testid={`${testId}-unlock-btn`}
            disabled={busy || !reconcileNote.trim()}
            onClick={() => void handleUnlockAfterReconcile()}
            title="Xác nhận đã đối chiếu hộp thư và mở khóa lại cổng gửi Email"
            className="neo-btn-emerald mindx-dark-keep inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-black disabled:opacity-50 cursor-pointer shrink-0"
          >
            {busy && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
            🔍 Đối chiếu &amp; Mở khóa gửi
          </button>
        </div>
      )}

      {actionError && (
        <div
          data-testid={`${testId}-error`}
          className="text-xs font-bold text-rose-800 dark:text-rose-200"
        >
          ⚠️ {actionError}
        </div>
      )}
    </div>
  );
}

function ModalShell({
  title,
  testId,
  busy,
  onClose,
  children,
  footer,
}: {
  title: string;
  testId: string;
  busy: boolean;
  onClose: () => void;
  children: React.ReactNode;
  footer?: React.ReactNode;
}) {
  useEffect(() => {
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape" && !busy) {
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [busy, onClose]);

  return (
    <div
      data-testid={testId}
      role="dialog"
      aria-modal="true"
      aria-label={title}
      onClick={(ev) => {
        if (ev.target === ev.currentTarget && !busy) {
          onClose();
        }
      }}
      className="cm-modal-backdrop fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-4"
    >
      <div className="neo-section-card w-full max-w-4xl max-h-[90vh] flex flex-col overflow-hidden rounded-2xl">
        <div className="px-4 py-3 border-b-2 border-[#0f172a] dark:border-slate-600 bg-slate-100 dark:bg-slate-900 flex items-center justify-between gap-3">
          <h2 className="text-sm sm:text-base font-black text-[#0f172a] dark:text-[#f8fafc] flex items-center gap-2">
            <Mail className="w-4 h-4 shrink-0" />
            <span>{title}</span>
          </h2>
          <button
            type="button"
            disabled={busy}
            onClick={onClose}
            data-testid={`${testId}-close`}
            className="neo-btn-neutral inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-xs font-extrabold disabled:opacity-50 cursor-pointer"
          >
            <X className="w-3.5 h-3.5" /> Đóng
          </button>
        </div>

        <div className="flex-1 overflow-y-auto p-4 space-y-3 text-xs sm:text-sm">
          {children}
        </div>

        {footer && (
          <div className="px-4 py-3 border-t-2 border-[#0f172a] dark:border-slate-600 bg-slate-100 dark:bg-slate-900 flex flex-wrap items-center justify-between gap-2">
            {footer}
          </div>
        )}
      </div>
    </div>
  );
}

/* ============================================================================
 * 1. SINGLE TEACHER PREVIEW -> CONFIRM MODAL
 * ========================================================================== */
function SingleTeacherEmailModal({
  teacher,
  centerCode,
  snapshotId,
  emailConfigStatus,
  onClose,
  onAfterMutation,
}: {
  teacher: AdminInstructorSummaryDto;
  centerCode: string;
  snapshotId?: string | null;
  emailConfigStatus?: AdminEmailConfigPublicStatusDto | null;
  onClose: () => void;
  onAfterMutation?: () => void | Promise<void>;
}) {
  const [loading, setLoading] = useState(true);
  const [sending, setSending] = useState(false);
  const [preview, setPreview] = useState<TeacherPreviewResponseDto | null>(null);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [viewMode, setViewMode] = useState<"html" | "text">("html");
  const [confirmDuplicateChecked, setConfirmDuplicateChecked] = useState(false);
  const [dupPrompt, setDupPrompt] = useState<DuplicateGuardPromptState | null>(
    null
  );
  const [sendResult, setSendResult] = useState<SendResultResponseDto | null>(
    null
  );
  const [guardBlocked, setGuardBlocked] = useState<{
    status: OutboundDispatchGuardStatus;
    reason: string;
  } | null>(null);
  const previewSeqRef = React.useRef(0);

  const teacherKey = String(teacher.teacherKey || "").trim();

  const loadPreview = useCallback(async () => {
    const seq = ++previewSeqRef.current;
    if (!teacherKey) {
      setErrorText("Thiếu mã định danh giảng viên để tạo bản xem trước.");
      setLoading(false);
      return;
    }
    setLoading(true);
    setErrorText(null);
    setGuardBlocked(null);
    setDupPrompt(null);
    setSendResult(null);
    setConfirmDuplicateChecked(false);
    try {
      const res = await fetch("/api/admin-center/email/teacher-preview", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          centerCode,
          teacherKey,
          ...(snapshotId ? { snapshotId } : {}),
        }),
      });
      const { ok, status, data } = await readStrictJson(res);
      if (seq !== previewSeqRef.current) return;
      const guardLock = extractGuardLockFromResponse(status, data);
      if (guardLock) {
        setPreview(null);
        setGuardBlocked(guardLock);
        return;
      }
      if (!ok || !isPlainObject(data.preview)) {
        setPreview(null);
        setErrorText(
          String(
            data.error ||
              data.message ||
              `Không thể tạo bản xem trước email (HTTP ${status}).`
          )
        );
        return;
      }
      const nextPreview = data.preview as TeacherPreviewResponseDto;
      setPreview(nextPreview);
      setViewMode(nextPreview.htmlBody ? "html" : "text");
    } catch (err: unknown) {
      if (seq !== previewSeqRef.current) return;
      setPreview(null);
      setErrorText(
        err instanceof Error ? err.message : "Lỗi kết nối khi xem trước email."
      );
    } finally {
      if (seq === previewSeqRef.current) {
        setLoading(false);
      }
    }
  }, [centerCode, snapshotId, teacherKey]);

  useEffect(() => {
    void loadPreview();
  }, [loadPreview]);

  const handleConfirmSend = async (overrideConfirmDuplicate = false) => {
    if (!preview || sending) return;
    setSending(true);
    setErrorText(null);
    try {
      const res = await fetch("/api/admin-center/email/teacher-send", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          centerCode,
          teacherKey: preview.teacherKey,
          previewToken: preview.previewToken,
          expectedPreviewDigest: preview.previewDigest,
          confirmSend: true,
          ...(confirmDuplicateChecked || overrideConfirmDuplicate
            ? { confirmDuplicate: true }
            : {}),
        }),
      });
      const { ok, status, data } = await readStrictJson(res);
      const guardLock = extractGuardLockFromResponse(status, data);
      if (guardLock) {
        setGuardBlocked(guardLock);
        await onAfterMutation?.();
        return;
      }
      const errCode = String(
        data.errorCode || data.code || data.result?.errorCode || ""
      ).toUpperCase();

      if (
        !ok &&
        (errCode === "DUPLICATE_EMAIL_WINDOW_300S" ||
          data.canConfirmDuplicate === true)
      ) {
        setDupPrompt({
          message: String(
            data.error ||
              "Giảng viên này vừa được gửi email trong vòng 5 phút gần đây."
          ),
          existingAuditUuid: data.existingAuditUuid ?? null,
          secondsAgo:
            typeof data.secondsAgo === "number" ? data.secondsAgo : null,
        });
        return;
      }

      if (isPlainObject(data.result)) {
        setSendResult(data.result as SendResultResponseDto);
        setDupPrompt(null);
        await onAfterMutation?.();
        return;
      }

      if (!ok) {
        setErrorText(
          String(
            data.error ||
              data.message ||
              `Gửi email không thành công (HTTP ${status}).`
          )
        );
        await onAfterMutation?.();
      }
    } catch (err: unknown) {
      setErrorText(
        err instanceof Error ? err.message : "Lỗi kết nối khi gửi email."
      );
    } finally {
      setSending(false);
    }
  };

  const smtpConfigured =
    preview?.smtpConfigured ?? Boolean(emailConfigStatus?.hasSmtpConfig);
  const guardLocked = Boolean(
    guardBlocked ||
      preview?.outboundDispatchGuardLocked ||
      emailConfigStatus?.outboundDispatchGuardLocked
  );
  const guardReason =
    guardBlocked?.reason ||
    preview?.outboundDispatchGuardReason ||
    emailConfigStatus?.outboundDispatchGuardReason ||
    null;
  const guardStatus =
    guardBlocked?.status ||
    (
      emailConfigStatus as
        | (AdminEmailConfigPublicStatusDto & {
            outboundDispatchGuardStatus?: string | null;
          })
        | null
        | undefined
    )?.outboundDispatchGuardStatus ||
    null;
  const safeManualGmailUrl =
    !smtpConfigured && !preview?.hasUnresolvedAudit && !guardLocked
      ? getSafeGmailComposeUrl(preview?.manualGmailComposeUrl)
      : null;

  const canSubmitSmtp = Boolean(
    preview &&
      preview.canSend &&
      smtpConfigured &&
      !guardLocked &&
      !preview.hasUnresolvedAudit &&
      !sendResult &&
      !dupPrompt &&
      (!preview.duplicateWindowWarning || confirmDuplicateChecked)
  );

  return (
    <ModalShell
      title={`Email nhắc việc · ${teacher.instructorName}`}
      testId="admin-single-email-modal"
      busy={sending}
      onClose={onClose}
      footer={
        <>
          <div className="flex flex-wrap items-center gap-2">
            {safeManualGmailUrl && !sendResult && (
              <div className="flex flex-wrap items-center gap-2">
                <a
                  href={safeManualGmailUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  data-testid="admin-single-manual-gmail-link"
                  className="neo-btn-yellow mindx-dark-keep inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-black"
                >
                  ✉️ Mở Gmail thủ công <ExternalLink className="w-3.5 h-3.5" />
                </a>
                <span className="text-[11px] font-bold text-amber-900 dark:text-amber-100">
                  Không tự đánh dấu đã gửi trên hệ thống.
                </span>
              </div>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {!sendResult && !loading && (
              <button
                type="button"
                disabled={sending}
                onClick={() => void loadPreview()}
                className="neo-btn-neutral inline-flex items-center gap-1 px-3 py-1.5 rounded-xl text-xs font-extrabold disabled:opacity-50 cursor-pointer"
              >
                <RefreshCw className="w-3.5 h-3.5" /> Làm mới
              </button>
            )}
            {!sendResult && (
              <button
                type="button"
                data-testid="admin-single-confirm-send-btn"
                disabled={!canSubmitSmtp || sending || loading}
                onClick={() => void handleConfirmSend(false)}
                title={
                  !smtpConfigured
                    ? "Chưa cấu hình máy chủ SMTP trong .env.local"
                    : guardLocked
                    ? guardReason || "Đang khóa gửi ra ngoài để bảo vệ chống trùng"
                    : preview?.blockedReason || "Xác nhận gửi email qua SMTP"
                }
                className="neo-btn-emerald mindx-dark-keep inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl text-xs font-black disabled:opacity-50 cursor-pointer"
              >
                {sending && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                📨 Xác nhận gửi
              </button>
            )}
          </div>
        </>
      }
    >
      {loading && (
        <div className="py-10 flex items-center justify-center gap-2 font-bold text-[var(--text-secondary)]">
          <Loader2 className="w-5 h-5 animate-spin text-amber-500" />
          <span>Đang dựng bản xem trước từ bản chụp đã chốt...</span>
        </div>
      )}

      {guardLocked && (
        <OutboundDispatchGuardBanner
          testId="admin-single-guard-banner"
          guardStatus={guardStatus}
          guardReason={guardReason}
          onResolved={async () => {
            setGuardBlocked(null);
            await onAfterMutation?.();
            await loadPreview();
          }}
        />
      )}

      {errorText && (
        <div
          data-testid="admin-single-email-error"
          className="px-3 py-2.5 rounded-xl border-2 border-rose-700 dark:border-rose-400 bg-rose-100 dark:bg-rose-950 text-rose-900 dark:text-rose-100 font-bold flex items-start gap-2"
        >
          <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
          <span>{errorText}</span>
        </div>
      )}

      {!loading && preview && (
        <>
          {/* Verified recipient & metadata row */}
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 p-3 rounded-xl bg-[var(--surface-subtle)] border-2 border-[#0f172a] dark:border-slate-600">
            <div>
              <div className="text-[11px] font-bold text-[var(--text-secondary)]">
                Giảng viên xác minh
              </div>
              <div className="font-black">{preview.instructorName}</div>
            </div>
            <div>
              <div className="text-[11px] font-bold text-[var(--text-secondary)]">
                Email công việc
              </div>
              <div
                data-testid="admin-single-preview-recipient"
                className="font-mono font-bold"
              >
                {formatSafeMaskedEmail(preview.recipientMasked) || "Chưa có"}
              </div>
            </div>
            <div>
              <div className="text-[11px] font-bold text-[var(--text-secondary)]">
                Đầu việc cần nhắc
              </div>
              <div className="font-black">
                {preview.issueCount} mục · {preview.classCodes.length} lớp
              </div>
            </div>
          </div>

          {/* Warnings */}
          {preview.hasUnresolvedAudit && (
            <div className="px-3 py-2 rounded-xl border-2 border-rose-700 dark:border-rose-400 bg-rose-100 dark:bg-rose-950 text-rose-900 dark:text-rose-100 font-bold flex items-center gap-2">
              <AlertTriangle className="w-4 h-4 shrink-0" />
              <span>
                Đang có email chưa rõ kết quả (UNKNOWN/SENDING) cho người nhận
                này — cần đối chiếu trước khi gửi tiếp.
              </span>
            </div>
          )}

          {preview.recentlyReminded24h && (
            <div
              data-testid="admin-single-24h-warning"
              className="px-3 py-2 rounded-xl border-2 border-amber-700 dark:border-amber-400 bg-amber-100 dark:bg-amber-950 text-amber-950 dark:text-amber-100 font-bold flex items-center gap-2"
            >
              <AlertTriangle className="w-4 h-4 shrink-0" />
              <span>
                Đã nhắc giảng viên này trong vòng 24 giờ
                {preview.lastRemindedAt
                  ? ` (lúc ${formatAdminShortTimestamp(preview.lastRemindedAt)})`
                  : ""}
                .
              </span>
            </div>
          )}

          {!smtpConfigured && (
            <div className="px-3 py-2 rounded-xl border-2 border-amber-700 dark:border-amber-400 bg-amber-100 dark:bg-amber-950 text-amber-950 dark:text-amber-100 font-bold">
              Chưa cấu hình máy chủ SMTP trong <code>.env.local</code> — nút gửi
              trực tiếp đang tắt.
            </div>
          )}

          {preview.blockedReason && !preview.canSend && (
            <div className="px-3 py-2 rounded-xl border-2 border-rose-700 dark:border-rose-400 bg-rose-100 dark:bg-rose-950 text-rose-900 dark:text-rose-100 font-bold">
              {preview.blockedReason}
            </div>
          )}

          {preview.duplicateWindowWarning && !sendResult && (
            <label
              data-testid="admin-single-dup-preview-checkbox-wrap"
              className="flex items-center gap-2 px-3 py-2 rounded-xl border-2 border-amber-700 dark:border-amber-400 bg-amber-100 dark:bg-amber-950 text-amber-950 dark:text-amber-100 font-bold cursor-pointer"
            >
              <input
                type="checkbox"
                checked={confirmDuplicateChecked}
                onChange={(e) => setConfirmDuplicateChecked(e.target.checked)}
              />
              <span>
                Đã gửi email tương tự cách đây{" "}
                {preview.duplicateWindowWarning.secondsAgo} giây — xác nhận vẫn
                gửi lại.
              </span>
            </label>
          )}

          {dupPrompt && !sendResult && (
            <div
              data-testid="admin-single-dup-confirm-box"
              className="px-3 py-2.5 rounded-xl border-2 border-amber-700 dark:border-amber-400 bg-amber-100 dark:bg-amber-950 text-amber-950 dark:text-amber-100 flex flex-wrap items-center justify-between gap-2 font-bold"
            >
              <span>
                ⚠️ {dupPrompt.message}
                {typeof dupPrompt.secondsAgo === "number"
                  ? ` (${dupPrompt.secondsAgo} giây trước)`
                  : ""}
              </span>
              <button
                type="button"
                data-testid="admin-single-confirm-duplicate-btn"
                disabled={sending}
                onClick={() => void handleConfirmSend(true)}
                className="neo-btn-yellow mindx-dark-keep inline-flex items-center gap-1 px-3 py-1 rounded-lg text-xs font-black cursor-pointer"
              >
                {sending && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                📨 Xác nhận gửi lại
              </button>
            </div>
          )}

          {/* Post-send outcome banner */}
          {sendResult && (
            <div
              data-testid="admin-single-send-result"
              className="p-3 rounded-xl border-2 border-[#0f172a] dark:border-slate-500 bg-[var(--surface-subtle)] space-y-1.5"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2 font-black">
                  {renderDeliveryStatusIcon(sendResult.deliveryStatus)}
                  <span>Kết quả gửi:</span>
                  {renderStatusPill(
                    sendResult.deliveryStatus,
                    sendResult.deliveryStatusLabel,
                    "admin-single-delivery-status"
                  )}
                </div>
                <span className="text-[11px] font-mono text-[var(--text-secondary)]">
                  Nhận: {sendResult.acceptedCount} · Từ chối:{" "}
                  {sendResult.rejectedCount}
                </span>
              </div>
              {sendResult.errorMessage && (
                <div className="text-xs font-semibold text-rose-800 dark:text-rose-200">
                  {sendResult.errorMessage}
                </div>
              )}
              {(sendResult.deliveryStatus === "UNKNOWN" ||
                sendResult.deliveryStatus === "SENDING") && (
                <div className="text-xs font-bold text-rose-800 dark:text-rose-200">
                  Hệ thống đã tự khóa gửi lại cho người nhận này — vui lòng kiểm
                  tra hộp thư đã gửi và thực hiện Đối chiếu.
                </div>
              )}
            </div>
          )}

          {/* Subject & Sandboxed HTML / Text Preview */}
          <div className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="font-bold">
                Tiêu đề:{" "}
                <span data-testid="admin-single-preview-subject">
                  {preview.subject}
                </span>
              </div>
              {preview.htmlBody && (
                <div className="inline-flex gap-1">
                  <button
                    type="button"
                    onClick={() => setViewMode("html")}
                    className={`px-2 py-0.5 rounded-lg text-[11px] font-extrabold cursor-pointer ${
                      viewMode === "html" ? "neo-tab-active" : "neo-tab-idle"
                    }`}
                  >
                    HTML
                  </button>
                  <button
                    type="button"
                    onClick={() => setViewMode("text")}
                    className={`px-2 py-0.5 rounded-lg text-[11px] font-extrabold cursor-pointer ${
                      viewMode === "text" ? "neo-tab-active" : "neo-tab-idle"
                    }`}
                  >
                    Văn bản
                  </button>
                </div>
              )}
            </div>

            {viewMode === "html" && preview.htmlBody ? (
              <iframe
                title="Xem trước nội dung email giảng viên"
                data-testid="admin-single-html-iframe"
                sandbox=""
                srcDoc={preview.htmlBody}
                className="w-full h-[300px] bg-white border-2 border-[#0f172a] dark:border-slate-500 rounded-xl"
              />
            ) : (
              <pre
                data-testid="admin-single-text-preview"
                className="w-full max-h-[300px] overflow-auto p-3 rounded-xl bg-[var(--surface-subtle)] border-2 border-[#0f172a] dark:border-slate-500 text-xs whitespace-pre-wrap font-mono"
              >
                {preview.textBody}
              </pre>
            )}
          </div>
        </>
      )}
    </ModalShell>
  );
}

/* ============================================================================
 * 2. BATCH TEACHER PREVIEW -> CONFIRM MODAL (<= 30)
 * ========================================================================== */
function BatchTeacherEmailModal({
  teacherKeys,
  centerCode,
  snapshotId,
  emailConfigStatus,
  onClose,
  onAfterMutation,
}: {
  teacherKeys: string[];
  centerCode: string;
  snapshotId?: string | null;
  emailConfigStatus?: AdminEmailConfigPublicStatusDto | null;
  onClose: () => void;
  onAfterMutation?: () => void | Promise<void>;
}) {
  const cappedKeys = useMemo(() => teacherKeys.slice(0, 30), [teacherKeys]);
  const [loading, setLoading] = useState(true);
  const [sending, setSending] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [activeBatchUuid, setActiveBatchUuid] = useState<string | null>(null);
  const [preview, setPreview] = useState<BatchPreviewResponseDto | null>(null);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [confirmDuplicate, setConfirmDuplicate] = useState(false);
  const [selectedInspectKey, setSelectedInspectKey] = useState<string | null>(
    null
  );
  const [sendResult, setSendResult] = useState<SendResultResponseDto | null>(
    null
  );
  const [guardBlocked, setGuardBlocked] = useState<{
    status: OutboundDispatchGuardStatus;
    reason: string;
  } | null>(null);
  const previewSeqRef = React.useRef(0);
  const activeBatchUuidRef = React.useRef<string | null>(null);

  const loadPreview = useCallback(async () => {
    const seq = ++previewSeqRef.current;
    if (cappedKeys.length === 0) {
      setErrorText("Chưa chọn giảng viên nào để xem trước lô email.");
      setLoading(false);
      return;
    }
    setLoading(true);
    setErrorText(null);
    setGuardBlocked(null);
    setSendResult(null);
    try {
      const res = await fetch("/api/admin-center/email/batch-preview", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          centerCode,
          teacherKeys: cappedKeys,
          ...(snapshotId ? { snapshotId } : {}),
        }),
      });
      const { ok, status, data } = await readStrictJson(res);
      if (seq !== previewSeqRef.current) return;
      const guardLock = extractGuardLockFromResponse(status, data);
      if (guardLock) {
        setPreview(null);
        setGuardBlocked(guardLock);
        return;
      }
      if (!ok || !isPlainObject(data.preview)) {
        setPreview(null);
        setErrorText(
          String(
            data.error ||
              data.message ||
              `Không thể tạo bản xem trước lô email (HTTP ${status}).`
          )
        );
        return;
      }
      setPreview(data.preview as BatchPreviewResponseDto);
    } catch (err: unknown) {
      if (seq !== previewSeqRef.current) return;
      setPreview(null);
      setErrorText(
        err instanceof Error
          ? err.message
          : "Lỗi kết nối khi tạo bản xem trước lô email."
      );
    } finally {
      if (seq === previewSeqRef.current) {
        setLoading(false);
      }
    }
  }, [cappedKeys, centerCode, snapshotId]);

  useEffect(() => {
    void loadPreview();
  }, [loadPreview]);

  const eligibleItems: AdminBatchTeacherEmailPreviewItemDto[] = useMemo(() => {
    if (!preview || !Array.isArray(preview.items)) return [];
    return preview.items.filter((item) => item.eligible);
  }, [preview]);

  const skippedRows: BatchSkippedItemDto[] = useMemo(() => {
    if (!preview) return [];
    if (Array.isArray(preview.skippedItems) && preview.skippedItems.length > 0) {
      return preview.skippedItems;
    }
    if (!Array.isArray(preview.items)) return [];
    return preview.items
      .filter((item) => !item.eligible)
      .map((item) => ({
        teacherKey: item.teacherKey,
        instructorName: item.instructorName,
        blockedCode: item.blockedCode ?? null,
        blockedReason: item.blockedReason ?? "Không đủ điều kiện gửi",
      }));
  }, [preview]);

  const inspectedItem = useMemo(() => {
    if (!selectedInspectKey) return null;
    return (
      eligibleItems.find((it) => it.teacherKey === selectedInspectKey) || null
    );
  }, [eligibleItems, selectedInspectKey]);

  const smtpConfigured =
    preview?.smtpConfigured ?? Boolean(emailConfigStatus?.hasSmtpConfig);
  const guardLocked = Boolean(
    guardBlocked ||
      preview?.outboundDispatchGuardLocked ||
      emailConfigStatus?.outboundDispatchGuardLocked
  );
  const guardReason =
    guardBlocked?.reason ||
    preview?.outboundDispatchGuardReason ||
    emailConfigStatus?.outboundDispatchGuardReason ||
    null;
  const guardStatus =
    guardBlocked?.status ||
    (
      emailConfigStatus as
        | (AdminEmailConfigPublicStatusDto & {
            outboundDispatchGuardStatus?: string | null;
          })
        | null
        | undefined
    )?.outboundDispatchGuardStatus ||
    null;

  const canSendBatch = Boolean(
    preview &&
      eligibleItems.length > 0 &&
      smtpConfigured &&
      !guardLocked &&
      !sendResult
  );

  const handleConfirmBatchSend = async () => {
    if (!preview || !canSendBatch || sending) return;
    const batchUuid = generateClientBatchUuid();
    activeBatchUuidRef.current = batchUuid;
    setActiveBatchUuid(batchUuid);
    setStopping(false);
    setSending(true);
    setErrorText(null);
    try {
      const res = await fetch("/api/admin-center/email/batch-send", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          centerCode,
          teacherKeys: eligibleItems.map((it) => it.teacherKey),
          previewToken: preview.previewToken,
          expectedPreviewDigest: preview.previewDigest,
          confirmSend: true,
          batchUuid,
          ...(confirmDuplicate ? { confirmDuplicate: true } : {}),
        }),
      });
      const { ok, status, data } = await readStrictJson(res);
      const guardLock = extractGuardLockFromResponse(status, data);
      if (guardLock) {
        setGuardBlocked(guardLock);
        await onAfterMutation?.();
        return;
      }
      if (isPlainObject(data.result)) {
        setSendResult(data.result as SendResultResponseDto);
        await onAfterMutation?.();
        return;
      }
      if (!ok) {
        setErrorText(
          String(
            data.error ||
              data.message ||
              `Gửi lô email không thành công (HTTP ${status}).`
          )
        );
        await onAfterMutation?.();
      }
    } catch (err: unknown) {
      setErrorText(
        err instanceof Error ? err.message : "Lỗi kết nối khi gửi lô email."
      );
    } finally {
      activeBatchUuidRef.current = null;
      setActiveBatchUuid(null);
      setStopping(false);
      setSending(false);
    }
  };

  const handleStopBatchSend = async () => {
    const batchUuid = activeBatchUuidRef.current;
    if (!sending || !batchUuid || stopping) return;
    setStopping(true);
    try {
      const res = await fetch("/api/admin-center/email/batch-send", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "STOP",
          batchUuid,
        }),
      });
      const { ok, status, data } = await readStrictJson(res);
      if (!ok) {
        setErrorText(
          String(
            data.error ||
              data.message ||
              `Không thể gửi lệnh dừng lô email (HTTP ${status}).`
          )
        );
        if (activeBatchUuidRef.current === batchUuid) {
          setStopping(false);
        }
      }
    } catch (err: unknown) {
      setErrorText(
        err instanceof Error
          ? err.message
          : "Lỗi kết nối khi gửi lệnh dừng lô email."
      );
      if (activeBatchUuidRef.current === batchUuid) {
        setStopping(false);
      }
    }
  };

  return (
    <ModalShell
      title={`Gửi nhắc lô Giảng viên (${cappedKeys.length} chọn · tối đa 30)`}
      testId="admin-batch-email-modal"
      busy={sending}
      onClose={onClose}
      footer={
        <>
          <div className="flex flex-wrap items-center gap-2 text-xs font-bold">
            {!sendResult && preview && (
              <label className="inline-flex items-center gap-1.5 cursor-pointer">
                <input
                  type="checkbox"
                  checked={confirmDuplicate}
                  onChange={(e) => setConfirmDuplicate(e.target.checked)}
                />
                <span>Cho phép gửi lại GV vừa gửi &lt;5 phút</span>
              </label>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {!sendResult && !loading && (
              <button
                type="button"
                disabled={sending}
                onClick={() => void loadPreview()}
                className="neo-btn-neutral inline-flex items-center gap-1 px-3 py-1.5 rounded-xl text-xs font-extrabold disabled:opacity-50 cursor-pointer"
              >
                <RefreshCw className="w-3.5 h-3.5" /> Làm mới
              </button>
            )}
            {sending && !sendResult && (
              <button
                type="button"
                data-testid="admin-batch-stop-send-btn"
                disabled={stopping || !activeBatchUuid}
                onClick={() => void handleStopBatchSend()}
                title="Dừng gửi các email còn lại trong đợt này (không thu hồi email đã gửi)"
                className="neo-btn-danger mindx-dark-keep inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl text-xs font-black disabled:opacity-50 cursor-pointer"
              >
                {stopping && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                {stopping ? "Đang dừng lô..." : "🛑 Dừng gửi ngay"}
              </button>
            )}
            {!sendResult && (
              <button
                type="button"
                data-testid="admin-batch-confirm-send-btn"
                disabled={!canSendBatch || sending || loading}
                onClick={() => void handleConfirmBatchSend()}
                title={
                  !smtpConfigured
                    ? "Chưa cấu hình SMTP trong .env.local"
                    : guardLocked
                    ? guardReason || "Đang khóa gửi email"
                    : "Xác nhận gửi riêng từng email cho các GV hợp lệ"
                }
                className="neo-btn-emerald mindx-dark-keep inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl text-xs font-black disabled:opacity-50 cursor-pointer"
              >
                {sending && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                📨 Xác nhận gửi ({eligibleItems.length} GV)
              </button>
            )}
          </div>
        </>
      }
    >
      {loading && (
        <div className="py-10 flex items-center justify-center gap-2 font-bold text-[var(--text-secondary)]">
          <Loader2 className="w-5 h-5 animate-spin text-amber-500" />
          <span>Đang kiểm tra danh sách &amp; tạo bản xem trước lô...</span>
        </div>
      )}

      {guardLocked && (
        <OutboundDispatchGuardBanner
          testId="admin-batch-guard-banner"
          guardStatus={guardStatus}
          guardReason={guardReason}
          onResolved={async () => {
            setGuardBlocked(null);
            await onAfterMutation?.();
            await loadPreview();
          }}
        />
      )}

      {errorText && (
        <div
          data-testid="admin-batch-email-error"
          className="px-3 py-2.5 rounded-xl border-2 border-rose-700 dark:border-rose-400 bg-rose-100 dark:bg-rose-950 text-rose-900 dark:text-rose-100 font-bold flex items-start gap-2"
        >
          <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
          <span>{errorText}</span>
        </div>
      )}

      {!loading && preview && (
        <>
          <div className="flex flex-wrap items-center gap-2">
            <span className="inline-flex items-center px-2.5 py-1 rounded-full text-xs font-black border bg-emerald-100 text-emerald-900 border-emerald-700 dark:bg-emerald-950 dark:text-emerald-200 dark:border-emerald-400">
              Hợp lệ: {eligibleItems.length}/{preview.maxBatchSize || 30}
            </span>
            {skippedRows.length > 0 && (
              <span className="inline-flex items-center px-2.5 py-1 rounded-full text-xs font-black border bg-rose-100 text-rose-900 border-rose-700 dark:bg-rose-950 dark:text-rose-200 dark:border-rose-400">
                Bỏ qua: {skippedRows.length}
              </span>
            )}
            {preview.recentlyReminded24hCount > 0 && (
              <span className="inline-flex items-center px-2.5 py-1 rounded-full text-xs font-black border bg-amber-100 text-amber-900 border-amber-700 dark:bg-amber-950 dark:text-amber-200 dark:border-amber-400">
                Đã nhắc &lt;24h: {preview.recentlyReminded24hCount}
              </span>
            )}
          </div>

          {!smtpConfigured && (
            <div className="px-3 py-2 rounded-xl border-2 border-amber-700 dark:border-amber-400 bg-amber-100 dark:bg-amber-950 text-amber-950 dark:text-amber-100 font-bold">
              Chưa cấu hình máy chủ SMTP trong <code>.env.local</code> — gửi lô
              chỉ khả dụng khi có SMTP.
            </div>
          )}

          {/* Post-send per-teacher outcome table */}
          {sendResult && (
            <div
              data-testid="admin-batch-send-result"
              className="space-y-2.5"
            >
              <div className="flex flex-wrap items-center gap-2 p-2.5 rounded-xl border-2 border-[#0f172a] dark:border-slate-500 bg-[var(--surface-subtle)] font-black">
                {renderDeliveryStatusIcon(sendResult.deliveryStatus)}
                <span>Tổng kết lô:</span>
                {renderStatusPill(
                  sendResult.deliveryStatus,
                  sendResult.deliveryStatusLabel,
                  "admin-batch-overall-status"
                )}
                <span className="text-xs font-bold text-emerald-800 dark:text-emerald-200">
                  Máy chủ đã nhận: {sendResult.sentCount ?? sendResult.acceptedCount}
                </span>
                {(sendResult.unknownCount ?? 0) > 0 && (
                  <span className="text-xs font-bold text-rose-800 dark:text-rose-200">
                    Chưa rõ: {sendResult.unknownCount}
                  </span>
                )}
                {(sendResult.failedCount ?? 0) > 0 && (
                  <span className="text-xs font-bold text-rose-800 dark:text-rose-200">
                    Từ chối/Lỗi: {sendResult.failedCount}
                  </span>
                )}
                {(sendResult.skippedCount ?? 0) > 0 && (
                  <span className="text-xs font-bold text-amber-800 dark:text-amber-200">
                    Bỏ qua: {sendResult.skippedCount}
                  </span>
                )}
              </div>

              {sendResult.errorMessage && (
                <div
                  data-testid="admin-batch-result-message"
                  className="text-xs font-semibold text-rose-800 dark:text-rose-200"
                >
                  {sendResult.errorMessage}
                </div>
              )}

              {Array.isArray(sendResult.items) && sendResult.items.length > 0 && (
                <div className="overflow-x-auto rounded-xl border-2 border-[#0f172a] dark:border-slate-500">
                  <table className="w-full text-left text-xs border-collapse">
                    <thead>
                      <tr className="border-b-2 border-[#0f172a] dark:border-slate-600 bg-slate-100 dark:bg-slate-900">
                        <th className="p-2.5 font-black">Giảng viên</th>
                        <th className="p-2.5 font-black">Người nhận</th>
                        <th className="p-2.5 font-black">Kết quả</th>
                        <th className="p-2.5 font-black">Ghi chú</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[var(--border-card)]">
                      {sendResult.items.map((item, idx) => (
                        <tr key={`${item.targetKey}_${idx}`}>
                          <td className="p-2.5 font-bold">
                            {item.instructorName || item.targetKey}
                          </td>
                          <td className="p-2.5 font-mono">
                            {formatSafeMaskedEmail(item.recipientMasked) || "-"}
                          </td>
                          <td className="p-2.5">
                            {item.skipped
                              ? renderStatusPill("SKIPPED", "Bỏ qua")
                              : renderStatusPill(item.deliveryStatus)}
                          </td>
                          <td className="p-2.5 text-[11px] text-[var(--text-secondary)]">
                            {item.errorMessage || "OK"}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}

          {/* Eligible teachers table before sending */}
          {!sendResult && (
            <div className="space-y-3">
              <div className="overflow-x-auto rounded-xl border-2 border-[#0f172a] dark:border-slate-500">
                <table className="w-full text-left text-xs border-collapse">
                  <thead>
                    <tr className="border-b-2 border-[#0f172a] dark:border-slate-600 bg-slate-100 dark:bg-slate-900">
                      <th className="p-2.5 font-black">Giảng viên</th>
                      <th className="p-2.5 font-black">Email xác minh</th>
                      <th className="p-2.5 font-black">Đầu việc</th>
                      <th className="p-2.5 font-black">Trạng thái</th>
                      <th className="p-2.5 font-black">Xem nội dung</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--border-card)]">
                    {eligibleItems.length === 0 ? (
                      <tr>
                        <td
                          colSpan={5}
                          className="p-4 text-center text-[var(--text-secondary)]"
                        >
                          Không có giảng viên nào đủ điều kiện gửi trong lô này.
                        </td>
                      </tr>
                    ) : (
                      eligibleItems.map((item) => {
                        const isInspecting =
                          selectedInspectKey === item.teacherKey;
                        return (
                          <tr key={item.teacherKey}>
                            <td className="p-2.5 font-bold">
                              {item.instructorName}
                            </td>
                            <td className="p-2.5 font-mono">
                              {formatSafeMaskedEmail(item.recipientMasked)}
                            </td>
                            <td className="p-2.5 font-black">
                              {item.issueCount} mục ({item.classCodes.length} lớp)
                            </td>
                            <td className="p-2.5">
                              {item.recentlyReminded24h ? (
                                <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-bold border bg-amber-100 text-amber-900 border-amber-700 dark:bg-amber-950 dark:text-amber-200 dark:border-amber-400">
                                  Đã nhắc &lt;24h
                                </span>
                              ) : (
                                <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-bold border bg-emerald-100 text-emerald-900 border-emerald-700 dark:bg-emerald-950 dark:text-emerald-200 dark:border-emerald-400">
                                  Sẵn sàng
                                </span>
                              )}
                            </td>
                            <td className="p-2.5">
                              <button
                                type="button"
                                onClick={() =>
                                  setSelectedInspectKey(
                                    isInspecting ? null : item.teacherKey
                                  )
                                }
                                className="neo-btn-neutral px-2 py-0.5 rounded-lg text-[11px] font-extrabold cursor-pointer"
                              >
                                {isInspecting ? "Ẩn" : "Xem mẫu"}
                              </button>
                            </td>
                          </tr>
                        );
                      })
                    )}
                  </tbody>
                </table>
              </div>

              {inspectedItem && (
                <div className="p-3 rounded-xl border-2 border-[#0f172a] dark:border-slate-500 bg-[var(--surface-subtle)] space-y-1.5">
                  <div className="font-black">
                    Mẫu thư · {inspectedItem.instructorName} —{" "}
                    {inspectedItem.subject}
                  </div>
                  <pre className="max-h-44 overflow-auto text-xs whitespace-pre-wrap font-mono">
                    {inspectedItem.textBody}
                  </pre>
                </div>
              )}

              {skippedRows.length > 0 && (
                <div
                  data-testid="admin-batch-skipped-list"
                  className="p-3 rounded-xl border-2 border-rose-700 dark:border-rose-400 bg-rose-50 dark:bg-rose-950 space-y-1.5"
                >
                  <div className="font-black text-rose-900 dark:text-rose-200">
                    Giảng viên bị loại khỏi lô ({skippedRows.length}):
                  </div>
                  <ul className="space-y-1 text-xs">
                    {skippedRows.map((row, idx) => (
                      <li
                        key={`${row.teacherKey}_${idx}`}
                        className="flex flex-wrap items-center gap-1.5 text-rose-900 dark:text-rose-100"
                      >
                        <strong>{row.instructorName || row.teacherKey}:</strong>
                        <span>
                          {row.blockedReason ||
                            row.blockedCode ||
                            "Không đủ điều kiện gửi"}
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          )}
        </>
      )}
    </ModalShell>
  );
}

/* ============================================================================
 * 3. MANAGER SUMMARY REPORT MODAL (TRIAL vs OFFICIAL + CSV ATTACHMENT)
 * ========================================================================== */
function ManagerReportEmailModal({
  centerCode,
  snapshotId,
  viewIncludeMakeup,
  emailConfigStatus,
  onClose,
  onAfterMutation,
}: {
  centerCode: string;
  snapshotId?: string | null;
  viewIncludeMakeup: boolean;
  emailConfigStatus?: AdminEmailConfigPublicStatusDto | null;
  onClose: () => void;
  onAfterMutation?: () => void | Promise<void>;
}) {
  const [mode, setMode] = useState<"trial" | "official">("trial");
  const [selectedOfficialIndices, setSelectedOfficialIndices] = useState<
    number[]
  >([]);
  const [loading, setLoading] = useState(false);
  const [sending, setSending] = useState(false);
  const [preview, setPreview] = useState<ManagerPreviewResponseDto | null>(null);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [viewMode, setViewMode] = useState<"html" | "text">("html");
  const [dupPrompt, setDupPrompt] = useState<DuplicateGuardPromptState | null>(
    null
  );
  const [sendResult, setSendResult] = useState<SendResultResponseDto | null>(
    null
  );
  const [guardBlocked, setGuardBlocked] = useState<{
    status: OutboundDispatchGuardStatus;
    reason: string;
  } | null>(null);
  const previewSeqRef = React.useRef(0);

  const allowlistMasked = useMemo(
    () => emailConfigStatus?.managerAllowlistMasked || [],
    [emailConfigStatus]
  );

  const allowlistOptions = useMemo(() => {
    if (
      Array.isArray(preview?.availableAllowlistRecipients) &&
      preview.availableAllowlistRecipients.length > 0
    ) {
      return preview.availableAllowlistRecipients.map((opt) => ({
        index: opt.index,
        masked: opt.masked,
        sha256: opt.sha256,
      }));
    }
    return allowlistMasked.map((masked, idx) => ({
      index: idx,
      masked,
      sha256: "",
    }));
  }, [allowlistMasked, preview]);

  const loadPreview = useCallback(
    async (targetMode: "trial" | "official", indices: number[]) => {
      const seq = ++previewSeqRef.current;
      setPreview(null);
      setErrorText(null);
      setGuardBlocked(null);
      setDupPrompt(null);
      setSendResult(null);

      if (targetMode === "official" && allowlistMasked.length === 0) {
        setLoading(false);
        return;
      }
      if (targetMode === "official" && indices.length === 0) {
        setLoading(false);
        return;
      }

      setLoading(true);
      try {
        const res = await fetch("/api/admin-center/email/manager-preview", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            centerCode,
            mode: targetMode,
            ...(targetMode === "official" ? { recipientIndices: indices } : {}),
            ...(snapshotId ? { snapshotId } : {}),
            viewIncludeMakeup,
          }),
        });
        const { ok, status, data } = await readStrictJson(res);
        if (seq !== previewSeqRef.current) return;
        const guardLock = extractGuardLockFromResponse(status, data);
        if (guardLock) {
          setPreview(null);
          setGuardBlocked(guardLock);
          return;
        }
        if (!ok || !isPlainObject(data.preview)) {
          setPreview(null);
          setErrorText(
            String(
              data.error ||
                data.message ||
                `Không thể tạo bản xem trước Báo cáo Quản lý (HTTP ${status}).`
            )
          );
          return;
        }
        const nextPreview = data.preview as ManagerPreviewResponseDto;
        setPreview(nextPreview);
        setViewMode(nextPreview.htmlBody ? "html" : "text");
      } catch (err: unknown) {
        if (seq !== previewSeqRef.current) return;
        setPreview(null);
        setErrorText(
          err instanceof Error
            ? err.message
            : "Lỗi kết nối khi tạo bản xem trước Báo cáo Quản lý."
        );
      } finally {
        if (seq === previewSeqRef.current) {
          setLoading(false);
        }
      }
    },
    [allowlistMasked.length, centerCode, snapshotId, viewIncludeMakeup]
  );

  useEffect(() => {
    void loadPreview(mode, selectedOfficialIndices);
  }, [mode, selectedOfficialIndices, loadPreview]);

  const toggleOfficialIndex = (idx: number) => {
    setSelectedOfficialIndices((prev) =>
      prev.includes(idx)
        ? prev.filter((item) => item !== idx)
        : [...prev, idx].sort((a, b) => a - b)
    );
  };

  const handleConfirmSend = async (confirmDuplicate = false) => {
    if (!preview || sending) return;
    setSending(true);
    setErrorText(null);
    try {
      const res = await fetch("/api/admin-center/email/manager-send", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          centerCode,
          mode,
          ...(mode === "official"
            ? {
                recipientIndices: selectedOfficialIndices,
                ...(Array.isArray(preview.recipientSha256List) &&
                preview.recipientSha256List.length > 0
                  ? { recipientSha256List: preview.recipientSha256List }
                  : {}),
              }
            : {}),
          previewToken: preview.previewToken,
          expectedPreviewDigest: preview.previewDigest,
          viewIncludeMakeup,
          confirmSend: true,
          ...(confirmDuplicate ? { confirmDuplicate: true } : {}),
        }),
      });
      const { ok, status, data } = await readStrictJson(res);
      const guardLock = extractGuardLockFromResponse(status, data);
      if (guardLock) {
        setGuardBlocked(guardLock);
        await onAfterMutation?.();
        return;
      }
      const errCode = String(
        data.errorCode || data.code || data.result?.errorCode || ""
      ).toUpperCase();

      if (
        !ok &&
        (errCode === "DUPLICATE_EMAIL_WINDOW_300S" ||
          data.canConfirmDuplicate === true)
      ) {
        setDupPrompt({
          message: String(
            data.error ||
              "Báo cáo quản lý tương tự vừa được gửi trong vòng 5 phút gần đây."
          ),
          existingAuditUuid: data.existingAuditUuid ?? null,
          secondsAgo:
            typeof data.secondsAgo === "number" ? data.secondsAgo : null,
        });
        return;
      }

      if (isPlainObject(data.result)) {
        setSendResult(data.result as SendResultResponseDto);
        setDupPrompt(null);
        await onAfterMutation?.();
        return;
      }

      if (!ok) {
        setErrorText(
          String(
            data.error ||
              data.message ||
              `Gửi Báo cáo Quản lý không thành công (HTTP ${status}).`
          )
        );
        await onAfterMutation?.();
      }
    } catch (err: unknown) {
      setErrorText(
        err instanceof Error
          ? err.message
          : "Lỗi kết nối khi gửi Báo cáo Quản lý."
      );
    } finally {
      setSending(false);
    }
  };

  const smtpConfigured =
    preview?.smtpConfigured ?? Boolean(emailConfigStatus?.hasSmtpConfig);
  const guardLocked = Boolean(
    guardBlocked ||
      preview?.outboundDispatchGuardLocked ||
      emailConfigStatus?.outboundDispatchGuardLocked
  );
  const guardReason =
    guardBlocked?.reason ||
    preview?.outboundDispatchGuardReason ||
    emailConfigStatus?.outboundDispatchGuardReason ||
    null;
  const guardStatus =
    guardBlocked?.status ||
    (
      emailConfigStatus as
        | (AdminEmailConfigPublicStatusDto & {
            outboundDispatchGuardStatus?: string | null;
          })
        | null
        | undefined
    )?.outboundDispatchGuardStatus ||
    null;
  const safeManualGmailUrl =
    !smtpConfigured && !preview?.hasUnresolvedAudit && !guardLocked
      ? getSafeGmailComposeUrl(preview?.manualGmailComposeUrl)
      : null;

  const canConfirmSend = Boolean(
    preview &&
      preview.canSend &&
      smtpConfigured &&
      !guardLocked &&
      !preview.hasUnresolvedAudit &&
      !sendResult &&
      !dupPrompt &&
      (mode === "trial" || selectedOfficialIndices.length > 0)
  );

  return (
    <ModalShell
      title={`Email Báo cáo Quản lý · ${centerCode}`}
      testId="admin-manager-email-modal"
      busy={sending}
      onClose={onClose}
      footer={
        <>
          <div className="flex flex-wrap items-center gap-2">
            {safeManualGmailUrl && !sendResult && (
              <div className="flex flex-wrap items-center gap-2">
                <a
                  href={safeManualGmailUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  data-testid="admin-manager-manual-gmail-link"
                  className="neo-btn-yellow mindx-dark-keep inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-black"
                >
                  ✉️ Mở Gmail thủ công <ExternalLink className="w-3.5 h-3.5" />
                </a>
                <span
                  data-testid="admin-manager-manual-csv-warning"
                  className="text-[11px] font-bold text-amber-900 dark:text-amber-100"
                >
                  ⚠️ Gmail thủ công KHÔNG tự đính kèm CSV &amp; KHÔNG tự đánh
                  dấu đã gửi.
                </span>
              </div>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {!sendResult && (
              <button
                type="button"
                disabled={loading || sending}
                onClick={() => void loadPreview(mode, selectedOfficialIndices)}
                className="neo-btn-neutral inline-flex items-center gap-1 px-3 py-1.5 rounded-xl text-xs font-extrabold disabled:opacity-50 cursor-pointer"
              >
                <RefreshCw className="w-3.5 h-3.5" /> Làm mới
              </button>
            )}
            {!sendResult && (
              <button
                type="button"
                data-testid="admin-manager-confirm-send-btn"
                disabled={!canConfirmSend || sending || loading}
                onClick={() => void handleConfirmSend(false)}
                className="neo-btn-emerald mindx-dark-keep inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl text-xs font-black disabled:opacity-50 cursor-pointer"
              >
                {sending && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                📨 Xác nhận gửi
              </button>
            )}
          </div>
        </>
      }
    >
      {/* Mode Toggle */}
      <div className="flex flex-wrap items-center justify-between gap-2 p-2.5 rounded-xl bg-[var(--surface-subtle)] border-2 border-[#0f172a] dark:border-slate-600">
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            data-testid="admin-manager-mode-trial"
            disabled={sending}
            onClick={() => setMode("trial")}
            className={`px-3 py-1.5 rounded-xl text-xs font-black cursor-pointer ${
              mode === "trial" ? "neo-tab-active" : "neo-tab-idle"
            }`}
          >
            🧪 Chế độ thử (Trial)
          </button>
          <button
            type="button"
            data-testid="admin-manager-mode-official"
            disabled={sending}
            onClick={() => setMode("official")}
            className={`px-3 py-1.5 rounded-xl text-xs font-black cursor-pointer ${
              mode === "official" ? "neo-tab-active" : "neo-tab-idle"
            }`}
          >
            📨 Chính thức (Official)
          </button>
        </div>

        <div className="text-xs font-bold">
          {mode === "trial" ? (
            emailConfigStatus?.hasTrialEmail ? (
              <span>
                Hộp thư thử:{" "}
                <code className="font-mono">
                  {emailConfigStatus.trialEmailMasked}
                </code>
              </span>
            ) : (
              <span className="text-rose-800 dark:text-rose-300">
                Chưa cấu hình hộp thư thử trong .env.local
              </span>
            )
          ) : (
            <span>
              Đã chọn: {selectedOfficialIndices.length}/{allowlistOptions.length}{" "}
              quản lý
            </span>
          )}
        </div>
      </div>

      {/* Official Allowlist Checkboxes */}
      {mode === "official" && (
        <div
          data-testid="admin-manager-official-allowlist"
          className="p-3 rounded-xl border-2 border-[#0f172a] dark:border-slate-600 bg-[var(--surface-subtle)] space-y-2"
        >
          {allowlistOptions.length === 0 ? (
            <div
              data-testid="admin-manager-empty-allowlist-notice"
              className="text-xs font-bold text-rose-800 dark:text-rose-200 flex items-center gap-2"
            >
              <AlertTriangle className="w-4 h-4 shrink-0" />
              <span>
                Danh sách người nhận Quản lý trong <code>.env.local</code> đang
                trống — chưa thể gửi chế độ Chính thức.
              </span>
            </div>
          ) : (
            <>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-black text-xs">
                  Chọn người nhận Quản lý (từ danh sách cho phép):
                </span>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    disabled={sending}
                    onClick={() =>
                      setSelectedOfficialIndices(
                        allowlistOptions.map((o) => o.index)
                      )
                    }
                    className="neo-btn-neutral px-2 py-0.5 rounded-lg text-[11px] font-bold cursor-pointer"
                  >
                    Chọn tất cả
                  </button>
                  <button
                    type="button"
                    disabled={sending}
                    onClick={() => setSelectedOfficialIndices([])}
                    className="neo-btn-neutral px-2 py-0.5 rounded-lg text-[11px] font-bold cursor-pointer"
                  >
                    Bỏ chọn
                  </button>
                </div>
              </div>
              <div className="flex flex-wrap gap-2">
                {allowlistOptions.map((opt) => {
                  const checked = selectedOfficialIndices.includes(opt.index);
                  return (
                    <label
                      key={`${opt.index}_${opt.masked}`}
                      className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border-2 border-[#0f172a] dark:border-slate-500 bg-white dark:bg-[#0b1324] text-xs font-mono font-bold cursor-pointer"
                    >
                      <input
                        type="checkbox"
                        data-testid={`admin-manager-allowlist-cb-${opt.index}`}
                        checked={checked}
                        disabled={sending}
                        onChange={() => toggleOfficialIndex(opt.index)}
                      />
                      <span>{opt.masked}</span>
                    </label>
                  );
                })}
              </div>
              {selectedOfficialIndices.length === 0 && (
                <div className="text-xs font-bold text-amber-900 dark:text-amber-200">
                  Tick chọn ít nhất 1 người nhận ở trên để dựng bản xem trước
                  Chính thức.
                </div>
              )}
            </>
          )}
        </div>
      )}

      {loading && (
        <div className="py-8 flex items-center justify-center gap-2 font-bold text-[var(--text-secondary)]">
          <Loader2 className="w-5 h-5 animate-spin text-amber-500" />
          <span>Đang dựng Báo cáo Quản lý &amp; tệp CSV đính kèm...</span>
        </div>
      )}

      {guardLocked && (
        <OutboundDispatchGuardBanner
          testId="admin-manager-guard-banner"
          guardStatus={guardStatus}
          guardReason={guardReason}
          onResolved={async () => {
            setGuardBlocked(null);
            await onAfterMutation?.();
            await loadPreview(mode, selectedOfficialIndices);
          }}
        />
      )}

      {errorText && (
        <div
          data-testid="admin-manager-email-error"
          className="px-3 py-2.5 rounded-xl border-2 border-rose-700 dark:border-rose-400 bg-rose-100 dark:bg-rose-950 text-rose-900 dark:text-rose-100 font-bold flex items-start gap-2"
        >
          <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
          <span>{errorText}</span>
        </div>
      )}

      {!loading && preview && (
        <>
          {preview.blockedReason && !preview.canSend && (
            <div className="px-3 py-2 rounded-xl border-2 border-rose-700 dark:border-rose-400 bg-rose-100 dark:bg-rose-950 text-rose-900 dark:text-rose-100 font-bold">
              {preview.blockedReason}
            </div>
          )}

          {/* CSV Attachment Pill & Summary */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <span
                data-testid="admin-manager-csv-pill"
                className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-black border bg-emerald-100 text-emerald-900 border-emerald-700 dark:bg-emerald-950 dark:text-emerald-200 dark:border-emerald-400"
              >
                <FileSpreadsheet className="w-3.5 h-3.5" />
                {preview.csvFilename} · {preview.csvRowCount} dòng · UTF-8 BOM ·
                0 tên học viên
              </span>
              <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-bold border bg-slate-200 text-slate-900 border-slate-600 dark:bg-slate-800 dark:text-slate-100 dark:border-slate-500">
                {preview.totalOpenIssues} đầu việc ·{" "}
                {preview.affectedClassesCount} lớp ·{" "}
                {preview.affectedTeachersCount} GV
              </span>
            </div>

            {preview.htmlBody && (
              <div className="inline-flex gap-1">
                <button
                  type="button"
                  onClick={() => setViewMode("html")}
                  className={`px-2 py-0.5 rounded-lg text-[11px] font-extrabold cursor-pointer ${
                    viewMode === "html" ? "neo-tab-active" : "neo-tab-idle"
                  }`}
                >
                  HTML
                </button>
                <button
                  type="button"
                  onClick={() => setViewMode("text")}
                  className={`px-2 py-0.5 rounded-lg text-[11px] font-extrabold cursor-pointer ${
                    viewMode === "text" ? "neo-tab-active" : "neo-tab-idle"
                  }`}
                >
                  Văn bản
                </button>
              </div>
            )}
          </div>

          {dupPrompt && !sendResult && (
            <div
              data-testid="admin-manager-dup-confirm-box"
              className="px-3 py-2.5 rounded-xl border-2 border-amber-700 dark:border-amber-400 bg-amber-100 dark:bg-amber-950 text-amber-950 dark:text-amber-100 flex flex-wrap items-center justify-between gap-2 font-bold"
            >
              <span>⚠️ {dupPrompt.message}</span>
              <button
                type="button"
                data-testid="admin-manager-confirm-duplicate-btn"
                disabled={sending}
                onClick={() => void handleConfirmSend(true)}
                className="neo-btn-yellow mindx-dark-keep inline-flex items-center gap-1 px-3 py-1 rounded-lg text-xs font-black cursor-pointer"
              >
                {sending && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                📨 Xác nhận gửi lại
              </button>
            </div>
          )}

          {sendResult && (
            <div
              data-testid="admin-manager-send-result"
              className="p-3 rounded-xl border-2 border-[#0f172a] dark:border-slate-500 bg-[var(--surface-subtle)] space-y-1.5"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2 font-black">
                  {renderDeliveryStatusIcon(sendResult.deliveryStatus)}
                  <span>Kết quả gửi Báo cáo Quản lý:</span>
                  {renderStatusPill(
                    sendResult.deliveryStatus,
                    sendResult.deliveryStatusLabel,
                    "admin-manager-delivery-status"
                  )}
                </div>
                <span className="text-[11px] font-mono text-[var(--text-secondary)]">
                  Nhận: {sendResult.acceptedCount} · Từ chối:{" "}
                  {sendResult.rejectedCount}
                </span>
              </div>
              {sendResult.errorMessage && (
                <div className="text-xs font-semibold text-rose-800 dark:text-rose-200">
                  {sendResult.errorMessage}
                </div>
              )}
            </div>
          )}

          <div className="font-bold">
            Tiêu đề:{" "}
            <span data-testid="admin-manager-preview-subject">
              {preview.subject}
            </span>
          </div>

          {viewMode === "html" && preview.htmlBody ? (
            <iframe
              title="Xem trước báo cáo quản lý HTML"
              data-testid="admin-manager-html-iframe"
              sandbox=""
              srcDoc={preview.htmlBody}
              className="w-full h-[300px] bg-white border-2 border-[#0f172a] dark:border-slate-500 rounded-xl"
            />
          ) : (
            <pre
              data-testid="admin-manager-text-preview"
              className="w-full max-h-[300px] overflow-auto p-3 rounded-xl bg-[var(--surface-subtle)] border-2 border-[#0f172a] dark:border-slate-500 text-xs whitespace-pre-wrap font-mono"
            >
              {preview.textBody}
            </pre>
          )}
        </>
      )}
    </ModalShell>
  );
}

/* ============================================================================
 * 4. UNRESOLVED UNKNOWN / SENDING RECONCILIATION MODAL
 * ========================================================================== */
function ReconcileEmailAuditsModal({
  audits,
  onClose,
  onAfterMutation,
}: {
  audits: AdminEmailAuditSummaryDto[];
  onClose: () => void;
  onAfterMutation?: () => void | Promise<void>;
}) {
  const [notesByUuid, setNotesByUuid] = useState<Record<string, string>>({});
  const [busyUuid, setBusyUuid] = useState<string | null>(null);
  const [resolvedUuids, setResolvedUuids] = useState<Record<string, string>>(
    {}
  );
  const [feedback, setFeedback] = useState<{
    tone: "success" | "error";
    text: string;
  } | null>(null);

  const handleReconcile = async (
    auditUuid: string,
    resolvedStatus: "RECONCILED_CONFIRMED_SENT" | "RECONCILED_CONFIRMED_NOT_SENT"
  ) => {
    const note = String(notesByUuid[auditUuid] || "").trim();
    if (!note) {
      setFeedback({
        tone: "error",
        text: "Bắt buộc nhập ghi chú đối chiếu trước khi xác nhận.",
      });
      return;
    }

    setBusyUuid(auditUuid);
    setFeedback(null);
    try {
      const res = await fetch("/api/admin-center/email/reconcile", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          auditUuid,
          resolvedStatus,
          reconcileNote: note,
        }),
      });
      const { ok, status, data } = await readStrictJson(res);
      if (!ok) {
        setFeedback({
          tone: "error",
          text: String(
            data.error ||
              data.message ||
              `Không thể lưu kết quả đối chiếu (HTTP ${status}).`
          ),
        });
        return;
      }

      setResolvedUuids((prev) => ({
        ...prev,
        [auditUuid]: resolvedStatus,
      }));
      setFeedback({
        tone: "success",
        text:
          resolvedStatus === "RECONCILED_CONFIRMED_SENT"
            ? "Đã lưu đối chiếu: Xác nhận đã gửi."
            : "Đã lưu đối chiếu: Xác nhận chưa gửi (đã mở khóa gửi lại).",
      });
      await onAfterMutation?.();
    } catch (err: unknown) {
      setFeedback({
        tone: "error",
        text:
          err instanceof Error
            ? err.message
            : "Lỗi kết nối khi lưu đối chiếu email.",
      });
    } finally {
      setBusyUuid(null);
    }
  };

  return (
    <ModalShell
      title={`Đối chiếu Email chưa rõ kết quả (${audits.length})`}
      testId="admin-reconcile-email-modal"
      busy={busyUuid !== null}
      onClose={onClose}
    >
      {feedback && (
        <div
          data-testid="admin-reconcile-feedback"
          className={`px-3 py-2 rounded-xl border-2 font-bold text-xs ${
            feedback.tone === "success"
              ? "border-emerald-700 dark:border-emerald-400 bg-emerald-100 dark:bg-emerald-950 text-emerald-900 dark:text-emerald-100"
              : "border-rose-700 dark:border-rose-400 bg-rose-100 dark:bg-rose-950 text-rose-900 dark:text-rose-100"
          }`}
        >
          {feedback.text}
        </div>
      )}

      {audits.length === 0 ? (
        <div className="py-8 text-center font-bold text-[var(--text-secondary)]">
          Không còn email nào ở trạng thái chưa rõ kết quả.
        </div>
      ) : (
        <div className="space-y-3">
          {audits.map((audit) => {
            const resolvedState = resolvedUuids[audit.auditUuid];
            const noteVal = notesByUuid[audit.auditUuid] || "";
            const isBusy = busyUuid === audit.auditUuid;

            return (
              <div
                key={audit.auditUuid}
                data-testid={`admin-reconcile-row-${audit.auditUuid}`}
                className="p-3 rounded-xl border-2 border-[#0f172a] dark:border-slate-500 bg-[var(--surface-subtle)] space-y-2"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2 font-black">
                    <span>{getAuditKindLabel(audit.kind)}</span>
                    {renderStatusPill(resolvedState || audit.deliveryStatus)}
                    <span className="text-xs font-mono text-[var(--text-secondary)]">
                      {audit.targetKey}
                    </span>
                  </div>
                  <span className="text-[11px] font-mono text-[var(--text-secondary)]">
                    {formatAdminShortTimestamp(audit.createdAt)} ·{" "}
                    {audit.issueCount} mục
                  </span>
                </div>

                {audit.errorMessage && (
                  <div className="text-xs font-semibold text-rose-800 dark:text-rose-200">
                    {audit.errorMessage}
                  </div>
                )}

                {audit.activelySending && !resolvedState && (
                  <div
                    data-testid={`admin-reconcile-actively-sending-${audit.auditUuid}`}
                    className="px-2.5 py-1.5 rounded-lg border-2 border-amber-700 dark:border-amber-400 bg-amber-100 dark:bg-amber-950 text-amber-950 dark:text-amber-100 text-xs font-bold flex items-center gap-1.5"
                  >
                    <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
                    <span>
                      ⏳ Đang gửi tới máy chủ SMTP — chờ hoàn tất trước khi đối chiếu...
                    </span>
                  </div>
                )}

                {resolvedState ? (
                  <div className="text-xs font-bold text-emerald-800 dark:text-emerald-200">
                    ✓ Đã hoàn tất đối chiếu bản ghi này.
                  </div>
                ) : (
                  <div className="flex flex-wrap items-center gap-2">
                    <input
                      type="text"
                      data-testid={`admin-reconcile-note-${audit.auditUuid}`}
                      value={noteVal}
                      disabled={busyUuid !== null || Boolean(audit.activelySending)}
                      onChange={(e) =>
                        setNotesByUuid((prev) => ({
                          ...prev,
                          [audit.auditUuid]: e.target.value,
                        }))
                      }
                      placeholder="Ghi chú bắt buộc (VD: Đã kiểm tra hộp thư Sent...)"
                      className="flex-1 min-w-[220px] px-2.5 py-1.5 rounded-lg text-xs font-semibold bg-white text-[#0f172a] dark:bg-[#0b1324] dark:text-[#f8fafc] border-2 border-[#0f172a] dark:border-slate-500 disabled:opacity-50"
                    />
                    <button
                      type="button"
                      data-testid={`admin-reconcile-sent-${audit.auditUuid}`}
                      disabled={
                        busyUuid !== null ||
                        Boolean(audit.activelySending) ||
                        !noteVal.trim()
                      }
                      onClick={() =>
                        void handleReconcile(
                          audit.auditUuid,
                          "RECONCILED_CONFIRMED_SENT"
                        )
                      }
                      className="neo-btn-emerald mindx-dark-keep inline-flex items-center gap-1 px-3 py-1.5 rounded-xl text-xs font-black disabled:opacity-50 cursor-pointer"
                    >
                      {isBusy && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                      ✓ Đã xác nhận đã gửi
                    </button>
                    <button
                      type="button"
                      data-testid={`admin-reconcile-not-sent-${audit.auditUuid}`}
                      disabled={
                        busyUuid !== null ||
                        Boolean(audit.activelySending) ||
                        !noteVal.trim()
                      }
                      onClick={() =>
                        void handleReconcile(
                          audit.auditUuid,
                          "RECONCILED_CONFIRMED_NOT_SENT"
                        )
                      }
                      className="neo-btn-neutral inline-flex items-center gap-1 px-3 py-1.5 rounded-xl text-xs font-extrabold disabled:opacity-50 cursor-pointer"
                    >
                      ✕ Xác nhận chưa gửi
                    </button>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </ModalShell>
  );
}

export function AdminEmailModals({
  modal,
  centerCode,
  snapshotId,
  viewIncludeMakeup,
  emailConfigStatus,
  unresolvedAudits = [],
  onClose,
  onAfterMutation,
}: AdminEmailModalsProps) {
  if (!modal) return null;

  if (modal.type === "SINGLE_TEACHER") {
    return (
      <SingleTeacherEmailModal
        teacher={modal.teacher}
        centerCode={centerCode}
        snapshotId={snapshotId}
        emailConfigStatus={emailConfigStatus}
        onClose={onClose}
        onAfterMutation={onAfterMutation}
      />
    );
  }

  if (modal.type === "BATCH_TEACHERS") {
    return (
      <BatchTeacherEmailModal
        teacherKeys={modal.teacherKeys}
        centerCode={centerCode}
        snapshotId={snapshotId}
        emailConfigStatus={emailConfigStatus}
        onClose={onClose}
        onAfterMutation={onAfterMutation}
      />
    );
  }

  if (modal.type === "MANAGER_REPORT") {
    return (
      <ManagerReportEmailModal
        centerCode={centerCode}
        snapshotId={snapshotId}
        viewIncludeMakeup={viewIncludeMakeup}
        emailConfigStatus={emailConfigStatus}
        onClose={onClose}
        onAfterMutation={onAfterMutation}
      />
    );
  }

  return (
    <ReconcileEmailAuditsModal
      audits={unresolvedAudits}
      onClose={onClose}
      onAfterMutation={onAfterMutation}
    />
  );
}
