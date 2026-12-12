"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import type { PptxViewerPayload } from "@/lib/demo-day/demo-day-helpers";

export type { PptxViewerPayload };

export interface DemoPptxViewerModalProps {
  isOpen: boolean;
  studentName: string;
  projectTitle: string;
  payload: PptxViewerPayload | null;
  loading?: boolean;
  error?: string | null;
  onClose: () => void;
}

function sanitizeImageAlt(rawAlt: string, slideIndex: number, imgIdx: number): string {
  const cleaned = String(rawAlt || "").trim();
  if (!cleaned || /[\\/:]|\.(pptx?|png|jpe?g|gif|webp)$/i.test(cleaned)) {
    return `Hình minh họa Slide ${slideIndex} #${imgIdx + 1}`;
  }
  return cleaned;
}

export function DemoPptxViewerModal({
  isOpen,
  studentName,
  projectTitle,
  payload,
  loading = false,
  error = null,
  onClose,
}: DemoPptxViewerModalProps) {
  const [activeIndex, setActiveIndex] = useState(0);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const modalRef = useRef<HTMLDivElement | null>(null);

  const slides = payload?.slides || [];
  const totalSlides = slides.length;
  const clampedIndex =
    totalSlides > 0 ? Math.min(Math.max(activeIndex, 0), totalSlides - 1) : 0;
  const currentSlide = totalSlides > 0 ? slides[clampedIndex] : null;

  // Reset to first slide whenever modal opens or payload updates
  useEffect(() => {
    if (isOpen) {
      setActiveIndex(0);
    }
  }, [isOpen, payload]);

  // Lock page scroll while modal is open
  useEffect(() => {
    if (!isOpen) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = prevOverflow;
    };
  }, [isOpen]);

  // Track Fullscreen API state safely
  useEffect(() => {
    if (!isOpen) {
      setIsFullscreen(false);
      return;
    }
    const handleFsChange = () => {
      setIsFullscreen(Boolean(document.fullscreenElement));
    };
    document.addEventListener("fullscreenchange", handleFsChange);
    return () => {
      document.removeEventListener("fullscreenchange", handleFsChange);
      if (document.fullscreenElement && document.fullscreenElement === modalRef.current) {
        document.exitFullscreen?.().catch(() => {});
      }
    };
  }, [isOpen]);

  const handlePrev = useCallback(() => {
    setActiveIndex((prev) => Math.max(0, prev - 1));
  }, []);

  const handleNext = useCallback(() => {
    setActiveIndex((prev) =>
      totalSlides > 0 ? Math.min(totalSlides - 1, prev + 1) : 0
    );
  }, [totalSlides]);

  const handleToggleFullscreen = useCallback(() => {
    try {
      if (document.fullscreenElement) {
        document.exitFullscreen?.().catch(() => {});
      } else if (modalRef.current?.requestFullscreen) {
        modalRef.current.requestFullscreen().catch(() => {});
      }
    } catch {
      // Ignore fullscreen restriction errors safely
    }
  }, []);

  // Keyboard shortcuts: ArrowRight/Space next, ArrowLeft prev, f/F fullscreen, Escape close
  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT")
      ) {
        return;
      }

      if (e.key === "ArrowRight" || e.key === " ") {
        e.preventDefault();
        handleNext();
      } else if (e.key === "ArrowLeft") {
        e.preventDefault();
        handlePrev();
      } else if (e.key === "f" || e.key === "F") {
        e.preventDefault();
        handleToggleFullscreen();
      } else if (e.key === "Escape") {
        e.preventDefault();
        if (document.fullscreenElement) {
          document.exitFullscreen?.().catch(() => {});
        } else {
          onClose();
        }
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [isOpen, handleNext, handlePrev, handleToggleFullscreen, onClose]);

  if (!isOpen) return null;

  const displayTitle = String(projectTitle || "").trim() || "Bài thuyết trình";
  const safeImages = (currentSlide?.images || []).filter(
    (img) => typeof img.dataUrl === "string" && img.dataUrl.startsWith("data:image/")
  );
  const hasBullets = Boolean(currentSlide && currentSlide.bullets.length > 0);
  const hasImages = safeImages.length > 0;
  const hasText = Boolean(
    currentSlide && (currentSlide.title.trim() || currentSlide.bullets.length > 0)
  );

  return (
    <div
      className="fixed inset-0 z-50 cm-modal-backdrop flex items-center justify-center p-2.5 sm:p-4 overflow-hidden"
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget) {
          onClose();
        }
      }}
    >
      <div
        ref={modalRef}
        data-testid="dd-pptx-modal"
        role="dialog"
        aria-modal="true"
        aria-label={`Trình chiếu Slide của ${studentName}`}
        className={`dd-shell-card flex flex-col overflow-hidden ${
          isFullscreen
            ? "w-screen h-screen rounded-none"
            : "w-full max-w-5xl max-h-[94vh] rounded-2xl"
        }`}
      >
        {/* Clean Presentation Header (studentName & projectTitle ONLY — never raw filename/path) */}
        <div className="px-4 py-2.5 border-b-2 dd-divider flex items-center justify-between gap-3 shrink-0">
          <div className="min-w-0 flex items-baseline gap-2.5 flex-wrap">
            <h2 className="text-base sm:text-lg font-extrabold dd-title truncate">
              {studentName}
            </h2>
            <span className="text-xs sm:text-sm font-bold dd-muted truncate">
              {displayTitle}
            </span>
          </div>

          {payload?.truncated && (
            <span className="dd-pill-warning px-2.5 py-0.5 rounded-lg text-xs font-extrabold shrink-0 whitespace-nowrap">
              Tối đa {totalSlides} slide
            </span>
          )}
        </div>

        {/* 16:9 Neo-Brutalism Slide Stage */}
        <div className="flex-1 min-h-0 p-3 sm:p-4 flex items-center justify-center overflow-hidden">
          <div
            style={
              isFullscreen
                ? undefined
                : { width: "min(100%, calc((94vh - 160px) * 16 / 9))" }
            }
            className={`w-full aspect-video max-h-full rounded-xl border-2 border-[#0f172a] dark:border-[#475569] shadow-[4px_4px_0_#0f172a] dark:shadow-[4px_4px_0_#020617] bg-[#ffffff] text-[#0f172a] dark:bg-[#0f182c] dark:text-[#f8fafc] overflow-hidden flex flex-col ${
              isFullscreen ? "max-w-[1440px]" : "max-w-[880px]"
            }`}
          >
            {loading ? (
              <div className="flex-1 flex items-center justify-center p-8 text-center">
                <span className="text-base sm:text-lg font-extrabold dd-muted">
                  ⏳ Đang chuẩn bị nội dung Slide...
                </span>
              </div>
            ) : error ? (
              <div className="flex-1 flex items-center justify-center p-6">
                <div className="dd-pill-error rounded-xl px-4 py-3 text-sm font-bold max-w-lg text-center">
                  {error}
                </div>
              </div>
            ) : !currentSlide ? (
              <div className="flex-1 flex items-center justify-center p-8 text-center">
                <span className="text-base font-bold dd-muted">
                  Chưa có trang trình chiếu để hiển thị
                </span>
              </div>
            ) : hasText && hasImages ? (
              /* Two-column layout: Text on left, Images on right */
              <div className="flex-1 min-h-0 p-5 sm:p-7 grid grid-cols-1 md:grid-cols-12 gap-5 items-stretch overflow-y-auto">
                <div className="md:col-span-7 flex flex-col justify-center space-y-3 min-w-0">
                  {currentSlide.title && (
                    <h3 className="text-xl sm:text-2xl font-black leading-snug tracking-tight dd-title border-l-4 border-[#facc15] pl-3">
                      {currentSlide.title}
                    </h3>
                  )}

                  {hasBullets && (
                    <ul className="space-y-2 text-sm sm:text-base font-semibold dd-muted">
                      {currentSlide.bullets.map((bullet, bIdx) => (
                        <li key={bIdx} className="flex items-start gap-2.5 leading-relaxed">
                          <span
                            aria-hidden="true"
                            className="mt-2 w-2 h-2 shrink-0 bg-[#facc15] border border-[#0f172a]"
                          />
                          <span className="break-words">{bullet}</span>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>

                <div
                  className={`md:col-span-5 grid gap-2.5 items-center content-center min-h-0 ${
                    safeImages.length > 1 ? "grid-cols-2" : "grid-cols-1"
                  }`}
                >
                  {safeImages.map((img, iIdx) => (
                    <div
                      key={iIdx}
                      className="dd-subtle-box rounded-xl p-1.5 flex items-center justify-center overflow-hidden h-full max-h-[340px]"
                    >
                      <img
                        src={img.dataUrl}
                        alt={sanitizeImageAlt(img.alt, currentSlide.index, iIdx)}
                        className="max-w-full max-h-full object-contain rounded-lg"
                      />
                    </div>
                  ))}
                </div>
              </div>
            ) : hasImages ? (
              /* Image-focused Slide */
              <div className="flex-1 min-h-0 p-4 sm:p-6 flex flex-col gap-3 overflow-hidden">
                {currentSlide.title && (
                  <h3 className="text-lg sm:text-2xl font-black text-center dd-title shrink-0">
                    {currentSlide.title}
                  </h3>
                )}
                <div
                  className={`flex-1 min-h-0 grid gap-3 items-center justify-items-center ${
                    safeImages.length === 1
                      ? "grid-cols-1"
                      : "grid-cols-2"
                  }`}
                >
                  {safeImages.map((img, iIdx) => (
                    <div
                      key={iIdx}
                      className="w-full h-full min-h-0 dd-subtle-box rounded-xl p-2 flex items-center justify-center overflow-hidden"
                    >
                      <img
                        src={img.dataUrl}
                        alt={sanitizeImageAlt(img.alt, currentSlide.index, iIdx)}
                        className="max-w-full max-h-full object-contain rounded-lg"
                      />
                    </div>
                  ))}
                </div>
              </div>
            ) : (
              /* Text-focused / Cover Slide */
              <div className="flex-1 min-h-0 p-6 sm:p-10 flex flex-col justify-center overflow-y-auto">
                {currentSlide.title && (
                  <h3
                    className={`font-black tracking-tight dd-title ${
                      hasBullets
                        ? "text-2xl sm:text-3xl mb-4 border-l-[6px] border-[#facc15] pl-4"
                        : "text-2xl sm:text-4xl text-center"
                    }`}
                  >
                    {currentSlide.title}
                  </h3>
                )}

                {hasBullets ? (
                  <ul className="space-y-2.5 text-base sm:text-lg font-semibold dd-muted max-w-3xl">
                    {currentSlide.bullets.map((bullet, bIdx) => (
                      <li key={bIdx} className="flex items-start gap-3 leading-relaxed">
                        <span
                          aria-hidden="true"
                          className="mt-2.5 w-2.5 h-2.5 shrink-0 bg-[#facc15] border border-[#0f172a]"
                        />
                        <span className="break-words">{bullet}</span>
                      </li>
                    ))}
                  </ul>
                ) : (
                  !currentSlide.title && (
                    <div className="text-center text-sm font-bold dd-muted">
                      Slide trống
                    </div>
                  )
                )}
              </div>
            )}
          </div>
        </div>

        {/* Bottom Control Bar */}
        <div className="px-4 py-2.5 border-t-2 dd-divider flex flex-wrap items-center justify-between gap-2 shrink-0">
          <div className="flex items-center gap-2">
            <button
              type="button"
              data-testid="dd-pptx-prev-btn"
              disabled={totalSlides <= 1 || clampedIndex <= 0}
              onClick={handlePrev}
              className="dd-btn-slide px-3.5 py-2 rounded-xl text-xs sm:text-sm font-extrabold cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed whitespace-nowrap"
            >
              ⬅️ Trước
            </button>

            <span
              data-testid="dd-pptx-counter"
              className="dd-pill-primary px-3.5 py-1.5 rounded-xl text-xs sm:text-sm font-extrabold whitespace-nowrap"
            >
              Slide {totalSlides > 0 ? clampedIndex + 1 : 0} / {totalSlides}
            </span>

            <button
              type="button"
              data-testid="dd-pptx-next-btn"
              disabled={totalSlides <= 1 || clampedIndex >= totalSlides - 1}
              onClick={handleNext}
              className="dd-btn-product mindx-dark-keep px-3.5 py-2 rounded-xl text-xs sm:text-sm font-extrabold cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed whitespace-nowrap"
            >
              Tiếp ➡️
            </button>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              data-testid="dd-pptx-fullscreen-btn"
              onClick={handleToggleFullscreen}
              className="dd-btn-slide px-3.5 py-2 rounded-xl text-xs sm:text-sm font-extrabold cursor-pointer whitespace-nowrap"
            >
              {isFullscreen ? "⛶ Thu gọn" : "⛶ Toàn màn hình"}
            </button>

            <button
              type="button"
              data-testid="dd-pptx-close-btn"
              onClick={onClose}
              className="dd-btn-slide px-3.5 py-2 rounded-xl text-xs sm:text-sm font-extrabold cursor-pointer whitespace-nowrap"
            >
              ✕ Đóng
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
