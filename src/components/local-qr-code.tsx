"use client";

import React, { useEffect, useState } from "react";
import QRCode from "qrcode";

/**
 * Generates an inline SVG data URL (`data:image/svg+xml;charset=utf-8,...`)
 * 100% locally with zero outbound network requests, safe for URLs carrying
 * secret session tokens (e.g. Cloudflare Quick Tunnel student portal URLs).
 */
export async function generateLocalQrSvgDataUrl(
  value: string,
  size: number = 160
): Promise<string> {
  const cleanValue = String(value || "").trim();
  if (!cleanValue) return "";
  const safeSize =
    typeof size === "number" && Number.isFinite(size) && size >= 64
      ? Math.round(size)
      : 160;
  const svg = await QRCode.toString(cleanValue, {
    type: "svg",
    width: safeSize,
    margin: 1,
    errorCorrectionLevel: "M",
    color: {
      dark: "#0f172a",
      light: "#ffffff",
    },
  });
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

export interface LocalQrCodeProps {
  value: string;
  size?: number;
  alt: string;
  className?: string;
  "data-testid"?: string;
}

export function LocalQrCode({
  value,
  size = 160,
  alt,
  className = "",
  "data-testid": testId,
}: LocalQrCodeProps) {
  const safeSize =
    typeof size === "number" && Number.isFinite(size) && size >= 64
      ? Math.round(size)
      : 160;
  const [dataUrl, setDataUrl] = useState<string>("");
  const [hasError, setHasError] = useState<boolean>(false);

  useEffect(() => {
    let cancelled = false;
    const cleanValue = String(value || "").trim();
    if (!cleanValue) {
      setDataUrl("");
      setHasError(false);
      return;
    }

    setHasError(false);
    generateLocalQrSvgDataUrl(cleanValue, safeSize)
      .then((url) => {
        if (!cancelled) {
          setDataUrl(url);
          setHasError(!url);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setDataUrl("");
          setHasError(true);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [value, safeSize]);

  if (hasError) {
    return (
      <div
        role="img"
        aria-label={alt}
        data-testid={testId}
        className={`${className} flex items-center justify-center text-center text-[11px] font-bold bg-amber-100 text-amber-950 border-2 border-slate-900`}
      >
        Lỗi tạo QR
      </div>
    );
  }

  if (!dataUrl) {
    return (
      <div
        role="status"
        aria-label={alt}
        data-testid={testId}
        className={`${className} flex items-center justify-center text-center text-[11px] font-bold text-slate-900`}
      >
        Đang tạo QR...
      </div>
    );
  }

  return (
    <img
      src={dataUrl}
      width={safeSize}
      height={safeSize}
      alt={alt}
      data-testid={testId}
      className={className}
    />
  );
}
