"use client";

import React, { useEffect, useState } from "react";
import { Download, ImageIcon, Loader2, Trash2, X } from "lucide-react";
import type { GoogleFormSubmissionDto } from "@/lib/google-form/types";

export interface EvidencePreviewModalProps {
  submission: GoogleFormSubmissionDto | null;
  onClose: () => void;
  onScreenshotDeleted?: (submissionId: number) => void | Promise<void>;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function EvidencePreviewModal({
  submission,
  onClose,
  onScreenshotDeleted,
}: EvidencePreviewModalProps) {
  const [deleting, setDeleting] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [imgError, setImgError] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    setConfirmDelete(false);
    setImgError(false);
    setErrorMsg(null);
  }, [submission?.id]);

  useEffect(() => {
    if (!submission) return;
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape" && !deleting) {
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [submission, deleting, onClose]);

  if (!submission) return null;

  const screenshotUrl = `/api/google-form/submissions/${encodeURIComponent(
    String(submission.id)
  )}/screenshot`;
  const hasScreenshot = Boolean(submission.screenshotPath) && !imgError;

  const handleDeleteScreenshot = async () => {
    if (deleting) return;
    if (!confirmDelete) {
      setConfirmDelete(true);
      return;
    }
    setDeleting(true);
    setErrorMsg(null);
    try {
      const res = await fetch(screenshotUrl, { method: "DELETE" });
      let data: Record<string, unknown> = {};
      try {
        const raw = await res.json();
        if (isPlainObject(raw)) data = raw;
      } catch {
        // ignore JSON parse failure
      }
      if (!res.ok || data.success !== true) {
        setErrorMsg(
          String(
            data.error ||
              data.message ||
              `Không thể xóa ảnh bằng chứng (HTTP ${res.status}).`
          )
        );
        return;
      }
      setConfirmDelete(false);
      await onScreenshotDeleted?.(submission.id);
      onClose();
    } catch (err: unknown) {
      setErrorMsg(
        err instanceof Error ? err.message : "Lỗi kết nối khi xóa ảnh bằng chứng."
      );
    } finally {
      setDeleting(false);
    }
  };

  return (
    <div
      data-testid="gf-evidence-preview-modal"
      role="dialog"
      aria-modal="true"
      aria-label="Ảnh bằng chứng nộp Google Form"
      onClick={(ev) => {
        if (ev.target === ev.currentTarget && !deleting) {
          onClose();
        }
      }}
      className="cm-modal-backdrop fixed inset-0 z-50 flex items-center justify-center p-2 sm:p-4"
    >
      <div className="neo-section-card w-full max-w-4xl max-h-[90vh] flex flex-col overflow-hidden rounded-2xl">
        <div className="px-4 py-3 border-b-2 border-[#0f172a] dark:border-slate-600 bg-slate-100 dark:bg-slate-900 flex items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2 min-w-0">
            <ImageIcon className="w-4 h-4 shrink-0 text-[#0f172a] dark:text-[#f8fafc]" />
            <h2 className="text-sm sm:text-base font-black text-[#0f172a] dark:text-[#f8fafc] truncate">
              📸 Bằng chứng: {submission.studentName}
            </h2>
            <span className="inline-flex items-center px-2 py-0.5 rounded text-[11px] font-black bg-slate-200 text-[#0f172a] border border-[#0f172a] dark:bg-slate-800 dark:text-slate-100 dark:border-slate-500">
              {submission.actualClassCode}
            </span>
            <span className="inline-flex items-center px-2 py-0.5 rounded text-[11px] font-black bg-sky-100 text-sky-900 border border-sky-700 dark:bg-sky-950 dark:text-sky-200 dark:border-sky-400">
              {submission.status}
            </span>
          </div>
          <button
            type="button"
            disabled={deleting}
            onClick={onClose}
            data-testid="gf-evidence-close"
            className="neo-btn-neutral inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-xs font-extrabold disabled:opacity-50 cursor-pointer shrink-0"
          >
            <X className="w-3.5 h-3.5" /> Đóng
          </button>
        </div>

        <div className="flex-1 overflow-y-auto p-4 space-y-3 bg-slate-50 dark:bg-[#0b1224]">
          {errorMsg && (
            <div
              data-testid="gf-evidence-error"
              className="neo-banner-error rounded-xl px-3 py-2 text-xs font-bold"
            >
              ⚠️ {errorMsg}
            </div>
          )}

          {hasScreenshot ? (
            <div className="rounded-xl border-2 border-[#0f172a] dark:border-slate-600 bg-white dark:bg-[#141f38] p-2 flex justify-center">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src={screenshotUrl}
                alt={`Ảnh bằng chứng ${submission.actualClassCode} - ${submission.studentName}`}
                data-testid="gf-evidence-image"
                onError={() => setImgError(true)}
                className="max-w-full h-auto rounded-lg border border-slate-300 dark:border-slate-700"
              />
            </div>
          ) : (
            <div
              data-testid="gf-evidence-missing"
              className="rounded-xl border-2 border-dashed border-slate-400 dark:border-slate-600 bg-white dark:bg-[#141f38] px-4 py-10 text-center text-xs font-bold text-slate-700 dark:text-slate-300"
            >
              Ảnh bằng chứng không còn trên ổ cứng hoặc đã bị xóa.
            </div>
          )}
        </div>

        <div className="px-4 py-3 border-t-2 border-[#0f172a] dark:border-slate-600 bg-slate-100 dark:bg-slate-900 flex flex-wrap items-center justify-between gap-2">
          <div className="text-[11px] font-mono font-bold text-slate-700 dark:text-slate-300">
            Kỳ: {submission.periodKey} • Chế độ: {submission.executionMode}
          </div>

          <div className="flex items-center gap-2">
            {hasScreenshot && (
              <a
                href={screenshotUrl}
                download={`evidence-${submission.submissionUuid}.png`}
                data-testid="gf-evidence-download"
                className="neo-btn-blue inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-black"
              >
                <Download className="w-3.5 h-3.5" /> Tải ảnh
              </a>
            )}

            {submission.screenshotPath && (
              <button
                type="button"
                disabled={deleting}
                onClick={() => void handleDeleteScreenshot()}
                data-testid="gf-evidence-delete-btn"
                title="Xóa tệp ảnh bằng chứng khỏi ổ cứng (không ảnh hưởng trạng thái khóa chống nộp trùng)"
                className="neo-btn-danger inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-black disabled:opacity-50 cursor-pointer"
              >
                {deleting ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Trash2 className="w-3.5 h-3.5" />
                )}
                {confirmDelete ? "Xác nhận xóa?" : "Xóa ảnh"}
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
