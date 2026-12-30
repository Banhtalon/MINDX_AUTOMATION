"use client";

import React, { useEffect, useMemo, useState } from "react";
import {
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  Loader2,
  Palette,
  RotateCcw,
  Sparkles,
  UploadCloud,
  Wrench,
} from "lucide-react";
import { resolveCourseProgression } from "@/lib/curriculum/course-progression";
import { copyZaloToClipboard } from "@/lib/zalo/zalo-rich-text";
import { buildAutoZaloBroadcastText } from "@/lib/zalo/zalo-summary";
import { SpckWorkflowController } from "./useSpckWorkflow";

export interface Session14PanelProps {
  workflow: SpckWorkflowController;
}

export function Session14Panel({ workflow }: Session14PanelProps) {
  const {
    selectedSessionNumber,
    selectedClassId,
    isAnyOperationBusy,
    handleGenerateSession14EvalAi,
    generatingS14EvalAi,
    handleApproveAndUploadSession14Eval,
    getEffectiveClassSummaryHtml,
    uploadingS14EvalLms,
    session14Evals,
    session14ComboStatus,
    students,
    isSessionLoadLocked = false,
  } = workflow;

  const [isManualPanelOpen, setIsManualPanelOpen] = useState(false);
  const approvedNextCourse = useMemo(
    () => (selectedClassId ? resolveCourseProgression(selectedClassId) : null),
    [selectedClassId]
  );
  const [includeNextCourse, setIncludeNextCourse] = useState<boolean>(true);
  const [zaloDraftOverride, setZaloDraftOverride] = useState<string | null>(null);
  const [zaloCopyFeedback, setZaloCopyFeedback] = useState<{
    type: "success" | "warn" | "error";
    text: string;
  } | null>(null);

  useEffect(() => {
    setZaloDraftOverride(null);
    setZaloCopyFeedback(null);
  }, [selectedClassId, includeNextCourse]);

  const generatedZaloS14Text = useMemo(() => {
    if (!selectedClassId || selectedSessionNumber !== 14) return "";
    return buildAutoZaloBroadcastText({
      classCode: selectedClassId,
      sessionNumber: 14,
      students: (students || []).map((st) => ({
        studentId: st.studentId,
        fullName: st.fullName,
        isActive: st.isActive !== 0,
      })),
      includeNextCourseSuggestion: Boolean(approvedNextCourse && includeNextCourse),
    });
  }, [selectedClassId, selectedSessionNumber, students, approvedNextCourse, includeNextCourse]);

  const effectiveZaloS14Text =
    zaloDraftOverride !== null ? zaloDraftOverride : generatedZaloS14Text;

  const handleCopyZaloS14 = async (mode: "plain" | "rich") => {
    const res = await copyZaloToClipboard(effectiveZaloS14Text, mode);
    if (res.ok && res.actualMode === "rich") {
      setZaloCopyFeedback({ type: "success", text: "Đã copy Zalo (có màu)" });
    } else if (res.ok && res.fallbackUsed) {
      setZaloCopyFeedback({
        type: "warn",
        text: "Đã copy (dự phòng thuần văn bản)",
      });
    } else if (res.ok) {
      setZaloCopyFeedback({ type: "success", text: "Đã copy Zalo" });
    } else {
      setZaloCopyFeedback({
        type: "error",
        text: res.error || "Không thể copy vào clipboard",
      });
    }
  };

  const hasEvalFailures =
    (session14ComboStatus?.evalFailedCount || 0) > 0 ||
    (session14ComboStatus?.evalRetryStudentIds?.length || 0) > 0 ||
    (session14Evals || []).some((ev) => ev.status === "FAILED");

  useEffect(() => {
    if (hasEvalFailures) {
      setIsManualPanelOpen(true);
    }
  }, [hasEvalFailures]);

  if (selectedSessionNumber !== 14 || !selectedClassId) {
    return null;
  }

  return (
    <div
      data-testid="s14-manual-parts-panel"
      className="spck-clean-subbar px-4 py-2.5 rounded-xl space-y-2.5"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <Wrench className="w-3.5 h-3.5 text-slate-400" />
          <h2 className="text-xs font-bold text-slate-300">
            Thao tác lẻ Buổi 14 (Đánh giá &amp; Thư 3 phần)
          </h2>
        </div>

        <button
          type="button"
          data-testid="s14-manual-parts-toggle"
          onClick={() => setIsManualPanelOpen((prev) => !prev)}
          className="spck-pill-neutral px-2.5 py-1 rounded-md text-xs font-semibold flex items-center gap-1.5 cursor-pointer"
        >
          {isManualPanelOpen ? (
            <>
              <ChevronUp className="w-3.5 h-3.5" />
              <span>Ẩn thao tác từng phần</span>
            </>
          ) : (
            <>
              <ChevronDown className="w-3.5 h-3.5" />
              <span>🛠️ Sửa hoặc thử lại từng phần</span>
            </>
          )}
        </button>
      </div>

      {isManualPanelOpen && (
        <div className="pt-2.5 border-t border-slate-800 space-y-2.5">
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={isAnyOperationBusy || isSessionLoadLocked}
              onClick={() => !isSessionLoadLocked && handleGenerateSession14EvalAi()}
              className="spck-btn-primary px-3.5 py-1.5 rounded-lg disabled:opacity-50 text-xs font-bold flex items-center space-x-1.5 cursor-pointer"
            >
              {generatingS14EvalAi ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <Sparkles className="w-3.5 h-3.5" />
              )}
              <span>✨ AI Soạn Thư Tổng Kết 3 Phần (Cả lớp)</span>
            </button>

            <button
              type="button"
              disabled={isAnyOperationBusy || isSessionLoadLocked}
              onClick={() =>
                !isSessionLoadLocked &&
                void handleApproveAndUploadSession14Eval(undefined, {
                  classSummaryHtml: getEffectiveClassSummaryHtml(),
                  allowPartialApproval: true,
                })
              }
              className="spck-btn-success px-4 py-1.5 rounded-lg disabled:opacity-50 text-xs font-bold flex items-center space-x-1.5 cursor-pointer"
            >
              {uploadingS14EvalLms ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <UploadCloud className="w-3.5 h-3.5" />
              )}
              <span>🚀 Duyệt &amp; Đẩy Đánh Giá Buổi 14 Lên LMS</span>
            </button>
          </div>
        </div>
      )}

      <details
        data-testid="s14-zalo-thankyou-details"
        className="neo-details-bar rounded-xl px-3.5 py-2"
      >
        <summary className="cursor-pointer text-xs font-black select-none flex flex-wrap items-center justify-between gap-2 text-[#0f172a] dark:text-[#fef3c7]">
          <span>📱 Thông báo Zalo Cảm ơn Buổi 14</span>
          <span className="text-[11px] font-extrabold text-slate-700 dark:text-amber-200">
            {approvedNextCourse ? `Lộ trình kế: ${approvedNextCourse.nextCourseCode}` : "Bấm để mở"}
          </span>
        </summary>

        <div className="mt-2.5 pt-2.5 border-t-2 border-[#0f172a]/20 dark:border-amber-500/40 space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            {approvedNextCourse ? (
              <label className="inline-flex items-center gap-1.5 text-xs font-bold text-[#0f172a] dark:text-[#f8fafc] cursor-pointer">
                <input
                  type="checkbox"
                  data-testid="s14-zalo-next-course-toggle"
                  checked={includeNextCourse}
                  onChange={(e) => setIncludeNextCourse(e.target.checked)}
                  className="w-3.5 h-3.5 accent-[#2563eb] cursor-pointer"
                />
                <span>Gợi ý khóa kế tiếp ({approvedNextCourse.nextCourseCode})</span>
              </label>
            ) : (
              <span className="text-xs font-bold text-slate-700 dark:text-slate-300">
                Mẫu tổng kết &amp; cảm ơn phụ huynh Buổi 14
              </span>
            )}

            <div className="flex flex-wrap items-center gap-1.5">
              {zaloDraftOverride !== null && (
                <button
                  type="button"
                  onClick={() => {
                    setZaloDraftOverride(null);
                    setZaloCopyFeedback(null);
                  }}
                  title="Khôi phục nội dung mẫu tự động"
                  className="neo-btn-neutral px-2.5 py-1.5 rounded-lg text-xs font-black flex items-center gap-1 cursor-pointer"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                  <span>Tạo lại mẫu</span>
                </button>
              )}

              <button
                type="button"
                data-testid="s14-zalo-copy-plain-btn"
                onClick={() => void handleCopyZaloS14("plain")}
                title="Sao chép văn bản thuần chuẩn để dán trực tiếp vào nhóm Zalo"
                className="neo-btn-blue mindx-dark-keep px-3 py-1.5 rounded-lg text-xs font-black flex items-center gap-1 cursor-pointer"
              >
                <Copy className="w-3.5 h-3.5" />
                <span>Copy Zalo</span>
              </button>

              <button
                type="button"
                data-testid="s14-zalo-copy-rich-btn"
                onClick={() => void handleCopyZaloS14("rich")}
                title="Sao chép định dạng có màu chuẩn WCAG AA cho Zalo PC (tự hạ thuần văn bản nếu trình duyệt không hỗ trợ)"
                className="neo-btn-yellow mindx-dark-keep px-3 py-1.5 rounded-lg text-xs font-black flex items-center gap-1 cursor-pointer"
              >
                <Palette className="w-3.5 h-3.5" />
                <span>Copy có màu</span>
              </button>
            </div>
          </div>

          <textarea
            rows={7}
            data-testid="s14-zalo-textarea"
            aria-label="Nội dung thông báo Zalo cảm ơn Buổi 14"
            value={effectiveZaloS14Text}
            onChange={(e) => setZaloDraftOverride(e.target.value)}
            className="w-full px-3 py-2 rounded-xl bg-white text-[#0f172a] border-2 border-[#0f172a] shadow-[2px_2px_0px_#0f172a] dark:bg-[#0b1324] dark:text-[#f8fafc] dark:border-[#475569] dark:shadow-[2px_2px_0px_#020617] text-xs font-medium leading-relaxed resize-y"
          />

          {zaloCopyFeedback && (
            <div
              role="status"
              data-testid="s14-zalo-copy-feedback"
              className={`px-2.5 py-1.5 rounded-lg border-2 text-xs font-extrabold flex items-center gap-1.5 ${
                zaloCopyFeedback.type === "success"
                  ? "bg-emerald-100 text-emerald-950 border-emerald-800 dark:bg-emerald-950 dark:text-emerald-100 dark:border-emerald-500"
                  : zaloCopyFeedback.type === "warn"
                  ? "bg-amber-100 text-amber-950 border-amber-800 dark:bg-amber-950 dark:text-amber-100 dark:border-amber-500"
                  : "bg-rose-100 text-rose-950 border-rose-800 dark:bg-rose-950 dark:text-rose-100 dark:border-rose-500"
              }`}
            >
              <Check className="w-3.5 h-3.5 shrink-0" />
              <span>{zaloCopyFeedback.text}</span>
            </div>
          )}
        </div>
      </details>
    </div>
  );
}
