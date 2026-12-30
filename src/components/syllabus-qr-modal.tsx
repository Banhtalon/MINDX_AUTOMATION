"use client";

import React, { useEffect, useState } from "react";
import { Check, Copy, ExternalLink, QrCode, X } from "lucide-react";
import { LocalQrCode } from "@/components/local-qr-code";

export interface SyllabusQrModalProps {
  open: boolean;
  onClose: () => void;
  url: string;
  title: string;
  subtitle?: string;
}

function getSafeQrHttpTarget(raw?: string): { safeUrl: string; host: string } | null {
  const trimmed = String(raw || "").trim();
  if (!trimmed || /\s/.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return { safeUrl: trimmed, host: parsed.host };
  } catch {
    return null;
  }
}

export function SyllabusQrModal({
  open,
  onClose,
  url,
  title,
  subtitle,
}: SyllabusQrModalProps) {
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!open) {
      setCopied(false);
      return;
    }
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        onClose();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  const target = getSafeQrHttpTarget(url);

  const handleCopyUrl = async () => {
    if (!target) return;
    try {
      if (navigator?.clipboard?.writeText) {
        await navigator.clipboard.writeText(target.safeUrl);
        setCopied(true);
      } else {
        const ta = document.createElement("textarea");
        ta.value = target.safeUrl;
        ta.setAttribute("readonly", "true");
        ta.style.position = "fixed";
        ta.style.left = "-9999px";
        document.body.appendChild(ta);
        ta.select();
        document.execCommand("copy");
        document.body.removeChild(ta);
        setCopied(true);
      }
      setTimeout(() => setCopied(false), 2000);
    } catch {
      setCopied(false);
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={title}
      data-testid="syllabus-qr-modal"
      onClick={onClose}
      className="fixed inset-0 z-50 bg-slate-950/75 flex items-center justify-center p-4"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-md rounded-2xl bg-white text-[#0f172a] border-2 border-[#0f172a] shadow-[4px_4px_0px_#0f172a] dark:bg-[#141f38] dark:text-[#f8fafc] dark:border-[#475569] dark:shadow-[4px_4px_0px_#020617] p-5 space-y-4"
      >
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-2 min-w-0">
            <QrCode className="w-5 h-5 shrink-0 text-[#1d4ed8] dark:text-[#38bdf8]" />
            <div className="min-w-0">
              <h3 className="text-sm sm:text-base font-black truncate">{title}</h3>
              {subtitle ? (
                <div className="text-xs font-bold text-[#334155] dark:text-[#cbd5e1] truncate">
                  {subtitle}
                </div>
              ) : null}
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label="Đóng hộp thoại QR"
            data-testid="syllabus-qr-close-btn"
            className="neo-btn-neutral p-1.5 rounded-lg cursor-pointer shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {target ? (
          <>
            <div className="flex flex-col items-center gap-2.5">
              <div className="bg-white p-3 rounded-xl border-2 border-[#0f172a] shadow-[3px_3px_0px_#0f172a] inline-flex items-center justify-center">
                <LocalQrCode
                  value={target.safeUrl}
                  size={280}
                  alt={`Mã QR truy cập ${title}`}
                  data-testid="syllabus-qr-image"
                />
              </div>

              <div
                data-testid="syllabus-qr-network-label"
                title="Mã QR được vẽ hoàn toàn ngoại tuyến trên máy này; thiết bị quét cần kết nối mạng để mở đích đường dẫn"
                className="px-2.5 py-1 rounded-lg text-[11px] font-extrabold bg-[#f1f5f9] text-[#0f172a] border-2 border-[#0f172a] dark:bg-[#0b1324] dark:text-[#e2e8f0] dark:border-[#475569] max-w-full truncate"
              >
                🔒 Tạo QR cục bộ · Đích: {target.host}
              </div>

              <div className="w-full px-2.5 py-1.5 rounded-lg text-[11px] font-mono font-bold break-all bg-[#f8fafc] text-[#0f172a] border border-[#cbd5e1] dark:bg-[#0b1324] dark:text-[#cbd5e1] dark:border-[#334155] max-h-16 overflow-y-auto">
                {target.safeUrl}
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
              <button
                type="button"
                data-testid="syllabus-qr-copy-btn"
                onClick={handleCopyUrl}
                className="neo-btn-yellow mindx-dark-keep px-3.5 py-2 rounded-xl text-xs font-black flex items-center gap-1.5 cursor-pointer"
              >
                {copied ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                <span>{copied ? "Đã copy link" : "Copy link"}</span>
              </button>

              <a
                href={target.safeUrl}
                target="_blank"
                rel="noopener noreferrer"
                data-testid="syllabus-qr-open-link"
                className="neo-btn-blue mindx-dark-keep px-3.5 py-2 rounded-xl text-xs font-black flex items-center gap-1.5"
              >
                <ExternalLink className="w-3.5 h-3.5" />
                <span>Mở link</span>
              </a>
            </div>
          </>
        ) : (
          <div className="px-3 py-2.5 rounded-xl border-2 border-[#0f172a] bg-rose-100 text-rose-950 dark:bg-rose-950 dark:text-rose-100 dark:border-rose-500 text-xs font-extrabold">
            Đường dẫn không hợp lệ (chỉ hỗ trợ http:// hoặc https://).
          </div>
        )}
      </div>
    </div>
  );
}
