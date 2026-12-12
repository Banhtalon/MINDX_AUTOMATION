"use client";

import React, { useEffect, useState } from "react";
import {
  getDemoLocalFallbackLabel,
  getDemoPrimaryActionLabel,
  getDemoSlideActionLabel,
  type DemoDayStudentItem,
} from "@/lib/demo-day/demo-day-helpers";

interface DemoStageViewProps {
  students: DemoDayStudentItem[];
  currentStudentId: string;
  activeProcessCount: number;
  launchingAction: string | null;
  onSelectStudent: (studentId: string) => void;
  onPrev: () => void;
  onNext: () => void;
  onOpenSlide: (student: DemoDayStudentItem) => void;
  onRunProduct: (student: DemoDayStudentItem) => void;
  onRunLocalProduct: (student: DemoDayStudentItem) => void;
  onOpenGallery: (student: DemoDayStudentItem) => void;
  onOpenCode: (student: DemoDayStudentItem) => void;
  onStopApps: () => void;
}

function formatTimerMMSS(totalSeconds: number): string {
  const safe = Math.max(0, Math.floor(totalSeconds));
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

export function DemoStageView({
  students,
  currentStudentId,
  activeProcessCount,
  launchingAction,
  onSelectStudent,
  onPrev,
  onNext,
  onOpenSlide,
  onRunProduct,
  onRunLocalProduct,
  onOpenGallery,
  onOpenCode,
  onStopApps,
}: DemoStageViewProps) {
  const [failedThumbKeys, setFailedThumbKeys] = useState<Record<string, boolean>>({});
  const [presetMinutes, setPresetMinutes] = useState<3 | 5>(3);
  const [secondsLeft, setSecondsLeft] = useState<number>(180);
  const [timerRunning, setTimerRunning] = useState<boolean>(false);

  const activeIdx = Math.max(
    0,
    students.findIndex((s) => s.studentId === currentStudentId)
  );
  const currentStudent = students[activeIdx] || null;

  useEffect(() => {
    setFailedThumbKeys((prev) => (Object.keys(prev).length > 100 ? {} : prev));
  }, [students]);

  // Reset countdown cleanly when moving to another student
  useEffect(() => {
    setTimerRunning(false);
    setSecondsLeft(presetMinutes * 60);
  }, [currentStudentId, presetMinutes]);

  // Tick showdown countdown while running
  useEffect(() => {
    if (!timerRunning) return;
    if (secondsLeft <= 0) {
      setTimerRunning(false);
      return;
    }
    const timer = window.setInterval(() => {
      setSecondsLeft((prev) => {
        if (prev <= 1) {
          setTimerRunning(false);
          return 0;
        }
        return prev - 1;
      });
    }, 1000);
    return () => window.clearInterval(timer);
  }, [timerRunning, secondsLeft]);

  if (!currentStudent) {
    return (
      <div className="dd-shell-card rounded-2xl p-8 text-center space-y-2">
        <div className="text-lg font-bold dd-title">Chưa có danh sách học viên</div>
        <div className="text-sm dd-muted">
          Hãy chọn lớp có học viên hoặc đồng bộ lớp từ MindX LMS.
        </div>
      </div>
    );
  }

  const thumbKey = `${currentStudent.studentId}|${currentStudent.thumbnailUrl}`;
  const isThumbBroken = Boolean(failedThumbKeys[thumbKey]);
  const hasSlide = currentStudent.slide.kind !== "MISSING";
  const hasProduct = currentStudent.product.kind !== "MISSING";
  const hasLocalFallback = Boolean(
    currentStudent.localFallbackProduct &&
      currentStudent.localFallbackProduct.kind !== "MISSING"
  );
  const galleryCount = currentStudent.galleryImages?.length || 0;
  const showGalleryShortcut =
    galleryCount > 0 && currentStudent.product.kind !== "ROBOTICS_GALLERY";
  const showCodeShortcut = Boolean(
    currentStudent.hasCodeViewer || currentStudent.hasFolder
  );

  const timerToneClass =
    secondsLeft === 0
      ? "dd-timer-expired"
      : secondsLeft < 30
      ? "dd-timer-warning"
      : "dd-timer-normal";
  const isTimerModified = timerRunning || secondsLeft !== presetMinutes * 60;

  const handleToggleTimer = () => {
    if (secondsLeft === 0) {
      setSecondsLeft(presetMinutes * 60);
      setTimerRunning(true);
      return;
    }
    setTimerRunning((prev) => !prev);
  };

  const handleTogglePreset = () => {
    const nextPreset: 3 | 5 = presetMinutes === 3 ? 5 : 3;
    setPresetMinutes(nextPreset);
    setTimerRunning(false);
    setSecondsLeft(nextPreset * 60);
  };

  const handleResetTimer = () => {
    setTimerRunning(false);
    setSecondsLeft(presetMinutes * 60);
  };

  return (
    <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-stretch">
      {/* Left Stage Card */}
      <div className="lg:col-span-8 dd-shell-card rounded-2xl p-5 flex flex-col justify-between space-y-4">
        <div className="space-y-3">
          {/* Top strip: Turn + Showdown Countdown Timer + optional Stop Running App */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span
              data-testid="dd-stage-turn-badge"
              className="dd-pill-primary px-3 py-1 rounded-lg text-xs sm:text-sm font-extrabold"
            >
              Lượt {activeIdx + 1} / {students.length}
            </span>

            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                data-testid="dd-stage-timer-preset-btn"
                onClick={handleTogglePreset}
                title="Đổi mốc thời gian trình bày (3 phút / 5 phút)"
                className="dd-btn-slide px-2.5 py-1 rounded-lg text-xs font-extrabold cursor-pointer whitespace-nowrap"
              >
                {presetMinutes}p
              </button>

              <button
                type="button"
                data-testid="dd-stage-timer-btn"
                onClick={handleToggleTimer}
                title={
                  timerRunning
                    ? "Bấm để tạm dừng đồng hồ"
                    : secondsLeft === 0
                    ? "Hết giờ — bấm để chạy lại"
                    : "Bấm để bắt đầu đếm ngược"
                }
                className={`px-3 py-1 rounded-lg text-xs sm:text-sm font-black tabular-nums cursor-pointer whitespace-nowrap ${timerToneClass}`}
              >
                {secondsLeft === 0
                  ? `⏰ 00:00`
                  : timerRunning
                  ? `⏸ ${formatTimerMMSS(secondsLeft)}`
                  : `⏱ ${formatTimerMMSS(secondsLeft)}`}
              </button>

              {isTimerModified && (
                <button
                  type="button"
                  onClick={handleResetTimer}
                  title="Đặt lại đồng hồ"
                  aria-label="Đặt lại đồng hồ"
                  className="dd-btn-slide px-2 py-1 rounded-lg text-xs font-extrabold cursor-pointer"
                >
                  ↺
                </button>
              )}

              {activeProcessCount > 0 && (
                <button
                  type="button"
                  data-testid="dd-stop-app-btn"
                  onClick={onStopApps}
                  title="Đóng các ứng dụng sản phẩm đang chạy (phím Esc)"
                  className="dd-pill-error px-3 py-1 rounded-lg text-xs font-bold hover:opacity-90 cursor-pointer whitespace-nowrap"
                >
                  ⏹ Đóng app
                </button>
              )}
            </div>
          </div>

          {/* Student Name & 1-Line Project Title */}
          <div className="space-y-1">
            <h1
              data-testid="dd-stage-student-name"
              className="text-2xl sm:text-3xl font-extrabold tracking-tight dd-title"
            >
              {currentStudent.fullName}
            </h1>
            <p
              data-testid="dd-stage-project-title"
              className="text-sm sm:text-base font-semibold dd-muted truncate"
            >
              {currentStudent.projectTitle}
            </p>
          </div>

          {/* Real 16:9 Project Thumbnail */}
          <div className="w-full max-w-[480px] mx-auto aspect-video rounded-xl overflow-hidden dd-subtle-box flex items-center justify-center">
            {!isThumbBroken && currentStudent.thumbnailUrl ? (
              <img
                data-testid="dd-stage-thumbnail-img"
                src={currentStudent.thumbnailUrl}
                alt={currentStudent.projectTitle}
                className="w-full h-full object-cover"
                onError={() =>
                  setFailedThumbKeys((prev) => ({ ...prev, [thumbKey]: true }))
                }
              />
            ) : (
              <span className="text-sm font-bold dd-muted">
                {currentStudent.trackBadge}
              </span>
            )}
          </div>
        </div>

        {/* 2 Big Clean Stage Buttons + Optional Compact Secondary Row */}
        <div className="space-y-2.5">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <button
              type="button"
              data-testid="dd-open-slide-btn"
              disabled={!hasSlide || launchingAction === "SLIDE"}
              onClick={() => onOpenSlide(currentStudent)}
              title="Mở Slide thuyết trình (phím S)"
              className="dd-btn-slide py-4 px-5 rounded-xl text-base sm:text-lg font-extrabold text-center cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed"
            >
              {launchingAction === "SLIDE"
                ? "⏳ Đang mở..."
                : getDemoSlideActionLabel(currentStudent.slide)}
            </button>

            <button
              type="button"
              data-testid="dd-run-product-btn"
              disabled={!hasProduct || launchingAction === "PRODUCT"}
              onClick={() => onRunProduct(currentStudent)}
              title="Mở sản phẩm chính (phím P)"
              className="dd-btn-product mindx-dark-keep py-4 px-5 rounded-xl text-base sm:text-lg font-extrabold text-center cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed"
            >
              {launchingAction === "PRODUCT"
                ? "⏳ Đang mở..."
                : getDemoPrimaryActionLabel(currentStudent.product)}
            </button>
          </div>

          {(hasLocalFallback || showGalleryShortcut || showCodeShortcut) && (
            <div className="flex flex-wrap items-center justify-end gap-2">
              {showCodeShortcut && (
                <button
                  type="button"
                  data-testid="dd-view-code-btn"
                  disabled={launchingAction === "CODE"}
                  onClick={() => onOpenCode(currentStudent)}
                  title="Xem nhanh mã nguồn dự án cho Giám khảo (phím C)"
                  className="dd-btn-slide px-3.5 py-2 rounded-xl text-xs sm:text-sm font-extrabold cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed whitespace-nowrap"
                >
                  {launchingAction === "CODE" ? "⏳ Đang đọc..." : "</> Xem code"}
                </button>
              )}

              {hasLocalFallback && (
                <button
                  type="button"
                  data-testid="dd-run-local-btn"
                  disabled={launchingAction === "LOCAL"}
                  onClick={() => onRunLocalProduct(currentStudent)}
                  title="Chạy bản dự phòng trực tiếp trên máy (phím L)"
                  className="dd-btn-slide px-3.5 py-2 rounded-xl text-xs sm:text-sm font-extrabold cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed whitespace-nowrap"
                >
                  {launchingAction === "LOCAL"
                    ? "⏳ Đang mở..."
                    : getDemoLocalFallbackLabel(currentStudent.localFallbackProduct)}
                </button>
              )}

              {showGalleryShortcut && (
                <button
                  type="button"
                  data-testid="dd-open-gallery-btn"
                  onClick={() => onOpenGallery(currentStudent)}
                  className="dd-btn-slide px-3.5 py-2 rounded-xl text-xs sm:text-sm font-extrabold cursor-pointer whitespace-nowrap"
                >
                  📸 Ảnh Robot ({galleryCount})
                </button>
              )}
            </div>
          )}
        </div>

        {/* Bottom Prev / Next */}
        <div className="flex items-center justify-between gap-3 pt-3 border-t dd-divider">
          <button
            type="button"
            data-testid="dd-prev-btn"
            disabled={activeIdx <= 0}
            onClick={onPrev}
            title="Học viên trước (phím ←)"
            className="dd-btn-slide px-4 py-2 rounded-xl text-sm font-bold cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed"
          >
            ⬅️ Trước
          </button>

          <button
            type="button"
            data-testid="dd-next-btn"
            onClick={onNext}
            title="Hoàn tất & chuyển học viên kế tiếp (phím →)"
            className="neo-btn-emerald mindx-dark-keep px-5 py-2 rounded-xl text-sm font-black cursor-pointer"
          >
            Tiếp theo ➡️
          </button>
        </div>
      </div>

      {/* Right Queue Panel */}
      <div className="lg:col-span-4 dd-shell-card rounded-2xl p-4 flex flex-col space-y-3">
        <div className="text-sm font-extrabold uppercase tracking-wide dd-title">
          Thứ tự
        </div>

        <div className="space-y-2 flex-1 overflow-y-auto pr-0.5">
          {students.map((stu, idx) => {
            const isCurrent = stu.studentId === currentStudent.studentId;
            return (
              <button
                key={stu.studentId}
                type="button"
                data-testid={`dd-queue-item-${stu.studentId}`}
                onClick={() => onSelectStudent(stu.studentId)}
                className={`w-full text-left px-3 py-2.5 rounded-xl flex items-center justify-between gap-2 cursor-pointer ${
                  isCurrent ? "dd-queue-active font-extrabold" : "dd-queue-idle font-semibold"
                }`}
              >
                <span
                  className={`text-sm truncate ${
                    stu.excluded ? "line-through opacity-60" : ""
                  }`}
                >
                  {idx + 1}. {stu.fullName}
                </span>

                {stu.completed && (
                  <span
                    data-testid={`dd-queue-done-${stu.studentId}`}
                    className="dd-pill-success shrink-0 px-1.5 py-0.5 rounded text-xs font-extrabold"
                  >
                    ✓
                  </span>
                )}
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}
