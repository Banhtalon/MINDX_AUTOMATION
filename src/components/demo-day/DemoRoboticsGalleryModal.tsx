"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";

export interface DemoRoboticsGalleryModalProps {
  isOpen: boolean;
  studentName: string;
  projectTitle: string;
  images: string[];
  onClose: () => void;
}

function isSafeImageSrc(src: string): boolean {
  const s = String(src || "").trim();
  if (!s) return false;
  return (
    s.startsWith("/") ||
    s.startsWith("http://") ||
    s.startsWith("https://") ||
    s.startsWith("data:image/") ||
    s.startsWith("blob:")
  );
}

export function DemoRoboticsGalleryModal({
  isOpen,
  studentName,
  projectTitle,
  images,
  onClose,
}: DemoRoboticsGalleryModalProps) {
  const safeImages = images.filter(isSafeImageSrc);
  const [activeIndex, setActiveIndex] = useState(0);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [failedUrls, setFailedUrls] = useState<Record<string, boolean>>({});
  const modalRef = useRef<HTMLDivElement | null>(null);
  const thumbRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const totalImages = safeImages.length;
  const clampedIndex =
    totalImages > 0 ? Math.min(Math.max(activeIndex, 0), totalImages - 1) : 0;
  const currentUrl = totalImages > 0 ? safeImages[clampedIndex] : "";

  // Reset active slide when opening or switching image set
  useEffect(() => {
    if (isOpen) {
      setActiveIndex(0);
      setFailedUrls({});
    }
  }, [isOpen, images]);

  // Lock page scroll while open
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

  // Keep active thumbnail visible in strip
  useEffect(() => {
    if (!isOpen) return;
    const btn = thumbRefs.current[clampedIndex];
    if (btn && typeof btn.scrollIntoView === "function") {
      btn.scrollIntoView({ behavior: "smooth", inline: "nearest", block: "nearest" });
    }
  }, [isOpen, clampedIndex]);

  const handlePrev = useCallback(() => {
    setActiveIndex((prev) => Math.max(0, prev - 1));
  }, []);

  const handleNext = useCallback(() => {
    setActiveIndex((prev) =>
      totalImages > 0 ? Math.min(totalImages - 1, prev + 1) : 0
    );
  }, [totalImages]);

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

  // Keyboard shortcuts: ArrowLeft, ArrowRight, Escape (plus f/F for fullscreen)
  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "ArrowLeft") {
        e.preventDefault();
        handlePrev();
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        handleNext();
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
  }, [isOpen, handlePrev, handleNext, handleToggleFullscreen, onClose]);

  if (!isOpen) return null;

  const displayTitle = String(projectTitle || "").trim() || "Sản phẩm Robotics";
  const isCurrentBroken = Boolean(currentUrl && failedUrls[currentUrl]);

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
        data-testid="dd-gallery-modal"
        role="dialog"
        aria-modal="true"
        aria-label={`Bộ ảnh sản phẩm của ${studentName}`}
        className={`dd-shell-card flex flex-col overflow-hidden ${
          isFullscreen
            ? "w-screen h-screen rounded-none"
            : "w-full max-w-5xl max-h-[94vh] rounded-2xl"
        }`}
      >
        {/* Top Bar */}
        <div className="px-4 py-2.5 border-b-2 dd-divider flex items-center justify-between gap-3 shrink-0">
          <div className="min-w-0 flex items-baseline gap-2.5 flex-wrap">
            <h2 className="text-base sm:text-lg font-extrabold dd-title truncate">
              🤖 {studentName}
            </h2>
            <span className="text-xs sm:text-sm font-bold dd-muted truncate">
              {displayTitle}
            </span>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={handleToggleFullscreen}
              className="dd-btn-slide px-3 py-1.5 rounded-xl text-xs sm:text-sm font-extrabold cursor-pointer whitespace-nowrap"
            >
              {isFullscreen ? "⛶ Thu gọn" : "⛶ Toàn màn hình"}
            </button>

            <button
              type="button"
              data-testid="dd-gallery-close-btn"
              onClick={onClose}
              className="dd-btn-slide px-3.5 py-1.5 rounded-xl text-xs sm:text-sm font-extrabold cursor-pointer whitespace-nowrap"
            >
              ✕ Đóng
            </button>
          </div>
        </div>

        {/* Large 16:9 Lightbox Stage */}
        <div className="flex-1 min-h-0 p-3 sm:p-4 flex flex-col items-center justify-center gap-3 overflow-hidden">
          <div
            style={
              isFullscreen
                ? undefined
                : { width: "min(100%, calc((94vh - 230px) * 16 / 9))" }
            }
            className={`w-full aspect-video max-h-[58vh] rounded-xl border-2 border-[#0f172a] dark:border-[#475569] shadow-[4px_4px_0_#0f172a] dark:shadow-[4px_4px_0_#020617] dd-subtle-box overflow-hidden flex items-center justify-center ${
              isFullscreen ? "max-w-[1360px] max-h-[70vh]" : "max-w-[840px]"
            }`}
          >
            {totalImages === 0 ? (
              <span className="text-sm sm:text-base font-bold dd-muted">
                Chưa có hình ảnh sản phẩm
              </span>
            ) : isCurrentBroken ? (
              <span className="text-sm font-bold dd-muted">
                Không thể hiển thị ảnh #{clampedIndex + 1}
              </span>
            ) : (
              <img
                src={currentUrl}
                alt={`${displayTitle} - Ảnh ${clampedIndex + 1}`}
                className="w-full h-full object-contain"
                onError={() =>
                  setFailedUrls((prev) => ({ ...prev, [currentUrl]: true }))
                }
              />
            )}
          </div>

          {/* Center Navigation Controls */}
          <div className="flex items-center justify-center gap-3 shrink-0">
            <button
              type="button"
              data-testid="dd-gallery-prev-btn"
              disabled={totalImages <= 1 || clampedIndex <= 0}
              onClick={handlePrev}
              aria-label="Ảnh trước"
              className="dd-btn-slide px-4 py-2 rounded-xl text-sm font-extrabold cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed"
            >
              ⬅️
            </button>

            <span
              data-testid="dd-gallery-counter"
              className="dd-pill-primary px-4 py-1.5 rounded-xl text-xs sm:text-sm font-extrabold whitespace-nowrap"
            >
              {totalImages > 0 ? clampedIndex + 1 : 0} / {totalImages}
            </span>

            <button
              type="button"
              data-testid="dd-gallery-next-btn"
              disabled={totalImages <= 1 || clampedIndex >= totalImages - 1}
              onClick={handleNext}
              aria-label="Ảnh tiếp theo"
              className="dd-btn-product mindx-dark-keep px-4 py-2 rounded-xl text-sm font-extrabold cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed"
            >
              ➡️
            </button>
          </div>
        </div>

        {/* Clickable Bottom Thumbnail Strip */}
        {totalImages > 1 && (
          <div className="px-4 py-2.5 border-t-2 dd-divider shrink-0">
            <div className="flex items-center gap-2 overflow-x-auto pb-0.5">
              {safeImages.map((url, idx) => {
                const isActive = idx === clampedIndex;
                return (
                  <button
                    key={`${url}-${idx}`}
                    ref={(el) => {
                      thumbRefs.current[idx] = el;
                    }}
                    type="button"
                    onClick={() => setActiveIndex(idx)}
                    aria-label={`Xem ảnh ${idx + 1}`}
                    className={`w-20 sm:w-24 aspect-video rounded-lg overflow-hidden shrink-0 cursor-pointer transition-transform ${
                      isActive
                        ? "border-2 border-[#0f172a] dark:border-[#facc15] ring-2 ring-[#facc15] shadow-[2px_2px_0_#0f172a] dark:shadow-[2px_2px_0_#020617] -translate-y-0.5"
                        : "border-2 border-[#94a3b8] dark:border-[#475569] opacity-80 hover:opacity-100"
                    }`}
                  >
                    <img
                      src={url}
                      alt={`Ảnh thu nhỏ ${idx + 1}`}
                      className="w-full h-full object-cover"
                    />
                  </button>
                );
              })}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
