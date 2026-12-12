"use client";

import React, { useState } from "react";
import type { DemoDayStudentItem } from "@/lib/demo-day/demo-day-helpers";

export interface DemoPreflightStudentStatus {
  studentId: string;
  fullName: string;
  hasSlide: boolean;
  hasProduct: boolean;
  hasLocalWasmCache: boolean;
  needsZipUnpack: boolean;
  missingPackages: string[];
  syntaxErrorsCount: number;
  ready: boolean;
  note?: string;
}

export interface DemoPreflightReport {
  env: {
    gmInstalled: boolean;
    gmRuntimeVersion?: string;
    pythonVenvExists: boolean;
    officeSlideEngine: "libreoffice" | "powerpoint" | "builtin";
  };
  missingAllowlistedPackages: string[];
  students: DemoPreflightStudentStatus[];
  message: string;
}

export interface DemoPortalQuickStatus {
  isRunning: boolean;
  stateVersion: number;
  classId: string;
  primaryShareUrl: string;
  publicTunnelUrl: string | null;
  lanUrl: string;
  localUrl: string;
  tunnelStatus: "STOPPED" | "STARTING" | "READY" | "LAN_ONLY";
  submissionsCount: number;
}

interface DemoPrepViewProps {
  classId: string;
  students: DemoDayStudentItem[];
  demoSheetUrl: string;
  hasAnyGameMakerProject: boolean;
  busy: boolean;
  preppingGm: boolean;
  preflightReport: DemoPreflightReport | null;
  preflightBusy: "check" | "prep" | "install" | null;
  preflightOpen: boolean;
  portalStatus: DemoPortalQuickStatus | null;
  portalBusy: boolean;
  refreshingStudentId: string | null;
  onPreflightOpenChange: (open: boolean) => void;
  onPreflightCheck: () => void;
  onPreflightPrep: () => void;
  onInstallPythonDeps: (packages: string[]) => void;
  onTogglePortal: () => void;
  onQuickRefreshStudent: (studentId: string) => void;
  onMoveOrder: (index: number, delta: -1 | 1) => void;
  onToggleExcluded: (studentId: string, nextExcluded: boolean) => void;
  onSaveSlideUrl: (studentId: string, slideUrl: string) => void;
  onChangeEntry: (studentId: string, entryValue: string) => void;
  onTestRun: (student: DemoDayStudentItem) => void;
  onTestLocalRun: (student: DemoDayStudentItem) => void;
  onPrepGameMakerAll: () => void;
  onRefresh: () => void;
}

function formatOfficeEngineLabel(
  engine: DemoPreflightReport["env"]["officeSlideEngine"]
): string {
  if (engine === "libreoffice") return "LibreOffice PDF";
  if (engine === "powerpoint") return "PowerPoint";
  return "Trình xem tích hợp";
}

export function DemoPrepView({
  classId,
  students,
  demoSheetUrl,
  hasAnyGameMakerProject,
  busy,
  preppingGm,
  preflightReport,
  preflightBusy,
  preflightOpen,
  portalStatus,
  portalBusy,
  refreshingStudentId,
  onPreflightOpenChange,
  onPreflightCheck,
  onPreflightPrep,
  onInstallPythonDeps,
  onTogglePortal,
  onQuickRefreshStudent,
  onMoveOrder,
  onToggleExcluded,
  onSaveSlideUrl,
  onChangeEntry,
  onTestRun,
  onTestLocalRun,
  onPrepGameMakerAll,
  onRefresh,
}: DemoPrepViewProps) {
  const [slideDrafts, setSlideDrafts] = useState<Record<string, string>>({});
  const [editingSlideIds, setEditingSlideIds] = useState<Record<string, boolean>>({});
  const [showPortalQr, setShowPortalQr] = useState<boolean>(false);
  const [copiedPortalUrl, setCopiedPortalUrl] = useState<boolean>(false);

  const presentStudents = students.filter((s) => !s.excluded);
  const readyCount = presentStudents.filter(
    (s) => s.slide.kind !== "MISSING" && s.product.kind !== "MISSING"
  ).length;
  const missingPackages = preflightReport?.missingAllowlistedPackages || [];
  const isAnyBusy =
    busy || preppingGm || Boolean(preflightBusy) || Boolean(refreshingStudentId);
  const isPortalRunningForClass = Boolean(
    portalStatus?.isRunning &&
      (!portalStatus.classId ||
        portalStatus.classId.toUpperCase() === classId.toUpperCase())
  );
  const portalShareUrl =
    portalStatus?.publicTunnelUrl ||
    portalStatus?.primaryShareUrl ||
    portalStatus?.lanUrl ||
    portalStatus?.localUrl ||
    "";

  const handleCopyPortalLink = () => {
    if (!portalShareUrl) return;
    navigator.clipboard
      ?.writeText(portalShareUrl)
      .then(() => {
        setCopiedPortalUrl(true);
        setTimeout(() => setCopiedPortalUrl(false), 1800);
      })
      .catch(() => {});
  };

  const commitSlideSave = (studentId: string) => {
    const val = String(slideDrafts[studentId] || "").trim();
    onSaveSlideUrl(studentId, val);
    setEditingSlideIds((prev) => {
      const next = { ...prev };
      delete next[studentId];
      return next;
    });
  };

  return (
    <div className="space-y-3">
      {/* Top Strip */}
      <div className="dd-shell-card rounded-2xl px-4 py-2.5 flex flex-wrap items-center justify-between gap-2">
        <span
          data-testid="dd-prep-ready-count"
          className={`text-sm font-extrabold ${
            presentStudents.length > 0 && readyCount === presentStudents.length
              ? "dd-pill-success px-2.5 py-1 rounded-lg"
              : "dd-pill-warning px-2.5 py-1 rounded-lg"
          }`}
        >
          Đủ bài: {readyCount}/{presentStudents.length}
        </span>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            data-testid="dd-portal-toggle-btn"
            disabled={portalBusy || !classId}
            onClick={onTogglePortal}
            title="Mở link / mã QR để học sinh gửi bản sửa bài mới sát giờ thi vào đúng thư mục lớp"
            className={`${
              isPortalRunningForClass
                ? "dd-pill-error"
                : "neo-btn-yellow mindx-dark-keep"
            } px-3 py-1.5 rounded-xl text-xs sm:text-sm font-black cursor-pointer disabled:opacity-50 whitespace-nowrap`}
          >
            {portalBusy
              ? "⏳..."
              : isPortalRunningForClass
                ? "⏹ Tắt thu bài"
                : "📡 Thu bài nhanh"}
          </button>

          <button
            type="button"
            data-testid="dd-preflight-check-btn"
            disabled={isAnyBusy || students.length === 0}
            onClick={onPreflightCheck}
            title="Kiểm tra nhanh môi trường, bài nộp, Slide và thư viện thiếu"
            className="dd-btn-slide px-3 py-1.5 rounded-xl text-xs sm:text-sm font-bold cursor-pointer disabled:opacity-50 whitespace-nowrap"
          >
            {preflightBusy === "check" ? "⏳ Đang kiểm tra..." : "🔍 Kiểm tra lớp"}
          </button>

          <button
            type="button"
            data-testid="dd-preflight-prep-btn"
            disabled={isAnyBusy || students.length === 0}
            onClick={onPreflightPrep}
            title="Chuẩn bị sẵn cache GameMaker, giải nén ZIP và chuyển đổi Slide cho cả lớp"
            className="dd-btn-product mindx-dark-keep px-3 py-1.5 rounded-xl text-xs sm:text-sm font-bold cursor-pointer disabled:opacity-50 whitespace-nowrap"
          >
            {preflightBusy === "prep" ? "⏳ Đang chuẩn bị..." : "⚡ Chuẩn bị cả lớp"}
          </button>

          {missingPackages.length > 0 && (
            <button
              type="button"
              data-testid="dd-install-py-deps-btn"
              disabled={isAnyBusy}
              onClick={() => onInstallPythonDeps(missingPackages)}
              title={`Cài tự động thư viện Python hợp lệ: ${missingPackages.join(", ")}`}
              className="neo-btn-emerald mindx-dark-keep px-3 py-1.5 rounded-xl text-xs sm:text-sm font-black cursor-pointer disabled:opacity-50 whitespace-nowrap"
            >
              {preflightBusy === "install"
                ? "⏳ Đang cài..."
                : `📦 Cài thư viện thiếu (${missingPackages.length})`}
            </button>
          )}

          {demoSheetUrl && (
            <a
              href={demoSheetUrl}
              target="_blank"
              rel="noreferrer"
              data-testid="dd-judge-sheet-link"
              className="dd-btn-slide px-3 py-1.5 rounded-xl text-xs sm:text-sm font-bold inline-flex items-center gap-1 cursor-pointer whitespace-nowrap"
            >
              <span>📊 Bảng điểm ↗</span>
            </a>
          )}

          {hasAnyGameMakerProject && (
            <button
              type="button"
              data-testid="dd-prep-gm-btn"
              disabled={isAnyBusy}
              onClick={onPrepGameMakerAll}
              className="dd-btn-slide px-3 py-1.5 rounded-xl text-xs sm:text-sm font-bold cursor-pointer disabled:opacity-50 whitespace-nowrap"
            >
              {preppingGm ? "⏳ Đang giải nén..." : "⚡ Giải nén GM"}
            </button>
          )}

          <button
            type="button"
            data-testid="dd-refresh-btn"
            disabled={isAnyBusy}
            onClick={onRefresh}
            className="dd-btn-slide px-3 py-1.5 rounded-xl text-xs sm:text-sm font-bold cursor-pointer disabled:opacity-50 whitespace-nowrap"
          >
            🔄 Làm mới
          </button>
        </div>
      </div>

      {/* Active Student Upload Portal Strip (shown only when running for this class) */}
      {isPortalRunningForClass && (
        <div
          data-testid="dd-portal-active-bar"
          className="dd-shell-card rounded-2xl px-4 py-2.5 space-y-2.5"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2 min-w-0">
              <span className="dd-pill-success px-2.5 py-1 rounded-lg text-xs font-extrabold whitespace-nowrap">
                🟢 Cổng thu bài đang mở
              </span>
              <span className="dd-pill-primary px-2 py-1 rounded-lg text-xs font-extrabold whitespace-nowrap">
                Đã nhận {portalStatus?.submissionsCount || 0} bài
              </span>
              {portalShareUrl && (
                <a
                  href={portalShareUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  data-testid="dd-portal-share-url"
                  className="text-xs sm:text-sm font-extrabold underline truncate max-w-[320px] dd-title"
                >
                  {portalShareUrl}
                </a>
              )}
            </div>

            <div className="flex items-center gap-1.5 shrink-0">
              {portalShareUrl && (
                <button
                  type="button"
                  data-testid="dd-portal-copy-btn"
                  onClick={handleCopyPortalLink}
                  className="dd-btn-slide px-2.5 py-1 rounded-lg text-xs font-bold cursor-pointer whitespace-nowrap"
                >
                  {copiedPortalUrl ? "✓ Đã copy" : "📋 Copy link"}
                </button>
              )}
              {portalShareUrl && (
                <button
                  type="button"
                  data-testid="dd-portal-qr-btn"
                  onClick={() => setShowPortalQr((v) => !v)}
                  className="dd-btn-slide px-2.5 py-1 rounded-lg text-xs font-bold cursor-pointer whitespace-nowrap"
                >
                  {showPortalQr ? "Ẩn QR" : "📱 Mã QR"}
                </button>
              )}
            </div>
          </div>

          {showPortalQr && portalShareUrl && (
            <div
              data-testid="dd-portal-qr-box"
              className="pt-2 border-t dd-divider flex flex-wrap items-center gap-4"
            >
              <img
                src={`https://api.qrserver.com/v1/create-qr-code/?size=180x180&data=${encodeURIComponent(
                  portalShareUrl
                )}`}
                alt={`Mã QR nộp bài lớp ${classId}`}
                className="w-36 h-36 rounded-xl border-2 border-[#0f172a] bg-white p-1.5 shrink-0"
              />
              <div className="space-y-1">
                <div className="text-sm font-extrabold dd-title">
                  Mã QR gửi bài sửa mới — Lớp {classId}
                </div>
                <div className="text-xs font-bold dd-muted">
                  Học sinh quét mã để gửi bản mới, sau đó thầy bấm &ldquo;🔄 Cập nhật&rdquo; ở dòng bạn đó.
                </div>
              </div>
            </div>
          )}
        </div>
      )}

      {/* Collapsible Pre-flight Diagnostics Panel (collapsed by default unless checked or issues found) */}
      <details
        data-testid="dd-preflight-details"
        open={preflightOpen}
        onToggle={(e) => onPreflightOpenChange(e.currentTarget.open)}
        className="neo-details-bar rounded-2xl px-4 py-2.5"
      >
        <summary className="cursor-pointer select-none text-xs sm:text-sm font-extrabold flex flex-wrap items-center justify-between gap-2 list-none">
          <span>
            {preflightReport
              ? `🩺 Kết quả kiểm tra: ${preflightReport.message}`
              : "🩺 Kiểm tra tiền kỳ (Pre-flight)"}
          </span>
          {preflightReport && (
            <span className="flex items-center gap-1.5">
              <span className="dd-pill-primary px-2 py-0.5 rounded-md text-xs font-extrabold">
                Sẵn sàng:{" "}
                {preflightReport.students.filter((s) => s.ready).length}/
                {preflightReport.students.length}
              </span>
              {missingPackages.length > 0 && (
                <span className="dd-pill-error px-2 py-0.5 rounded-md text-xs font-extrabold">
                  Thiếu {missingPackages.length} gói
                </span>
              )}
            </span>
          )}
        </summary>

        {preflightReport ? (
          <div className="mt-3 pt-2.5 border-t dd-divider space-y-2.5">
            {/* Environment Chips */}
            <div className="flex flex-wrap items-center gap-2">
              <span
                className={`px-2.5 py-1 rounded-lg text-xs font-extrabold ${
                  preflightReport.env.gmInstalled
                    ? "dd-pill-success"
                    : "dd-pill-warning"
                }`}
              >
                🎮 GameMaker:{" "}
                {preflightReport.env.gmInstalled
                  ? preflightReport.env.gmRuntimeVersion || "Sẵn sàng"
                  : "Chưa cài"}
              </span>

              <span
                className={`px-2.5 py-1 rounded-lg text-xs font-extrabold ${
                  preflightReport.env.pythonVenvExists
                    ? "dd-pill-success"
                    : "dd-pill-warning"
                }`}
              >
                🐍 Python Venv:{" "}
                {preflightReport.env.pythonVenvExists ? "Sẵn sàng" : "Chưa tạo"}
              </span>

              <span className="dd-pill-primary px-2.5 py-1 rounded-lg text-xs font-extrabold">
                🎞️ Slide: {formatOfficeEngineLabel(preflightReport.env.officeSlideEngine)}
              </span>

              {missingPackages.length > 0 && (
                <span className="dd-pill-error px-2.5 py-1 rounded-lg text-xs font-extrabold">
                  📦 Thiếu: {missingPackages.join(", ")}
                </span>
              )}
            </div>

            {/* Per-student readiness rows */}
            {preflightReport.students.length > 0 && (
              <div className="grid grid-cols-1 md:grid-cols-2 gap-1.5">
                {preflightReport.students.map((st) => (
                  <div
                    key={st.studentId}
                    className="dd-subtle-box rounded-xl px-3 py-2 flex flex-wrap items-center justify-between gap-2 text-xs"
                  >
                    <span className="font-extrabold dd-title truncate">
                      {st.ready ? "✅" : "⚠️"} {st.fullName}
                    </span>

                    <div className="flex flex-wrap items-center gap-1">
                      <span
                        className={`px-1.5 py-0.5 rounded font-bold ${
                          st.hasSlide ? "dd-pill-success" : "dd-pill-warning"
                        }`}
                      >
                        Slide
                      </span>
                      <span
                        className={`px-1.5 py-0.5 rounded font-bold ${
                          st.hasProduct ? "dd-pill-success" : "dd-pill-error"
                        }`}
                      >
                        SP
                      </span>
                      {st.hasLocalWasmCache && (
                        <span className="dd-pill-primary px-1.5 py-0.5 rounded font-bold">
                          WASM
                        </span>
                      )}
                      {st.needsZipUnpack && (
                        <span className="dd-pill-warning px-1.5 py-0.5 rounded font-bold">
                          Cần giải nén
                        </span>
                      )}
                      {st.syntaxErrorsCount > 0 && (
                        <span className="dd-pill-error px-1.5 py-0.5 rounded font-bold">
                          {st.syntaxErrorsCount} lỗi cú pháp
                        </span>
                      )}
                      {st.missingPackages.length > 0 && (
                        <span className="dd-pill-error px-1.5 py-0.5 rounded font-bold">
                          Thiếu: {st.missingPackages.join(", ")}
                        </span>
                      )}
                      {st.note && (
                        <span className="dd-pill-warning px-1.5 py-0.5 rounded font-bold">
                          {st.note}
                        </span>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        ) : (
          <div className="mt-2 pt-2 border-t dd-divider text-xs font-bold">
            Bấm &ldquo;🔍 Kiểm tra lớp&rdquo; để quét trạng thái Slide, sản phẩm và thư viện.
          </div>
        )}
      </details>

      {/* Student Prep Rows */}
      <div className="space-y-2">
        {students.map((stu, idx) => {
          const isEditingSlide =
            stu.slide.kind === "MISSING" || Boolean(editingSlideIds[stu.studentId]);
          const hasLocalFallback = Boolean(
            stu.localFallbackProduct && stu.localFallbackProduct.kind !== "MISSING"
          );

          return (
            <div
              key={stu.studentId}
              data-testid={`dd-prep-row-${stu.studentId}`}
              className={`dd-shell-card rounded-xl px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2.5 ${
                stu.excluded ? "opacity-65" : ""
              }`}
            >
              {/* Order arrows + Presence */}
              <div className="flex items-center gap-1.5 shrink-0">
                <span className="w-6 text-center text-xs font-extrabold dd-muted">
                  #{idx + 1}
                </span>
                <button
                  type="button"
                  data-testid={`dd-move-up-${stu.studentId}`}
                  disabled={busy || idx === 0}
                  onClick={() => onMoveOrder(idx, -1)}
                  className="dd-btn-slide px-2 py-1 rounded-lg text-xs font-bold cursor-pointer disabled:opacity-35 disabled:cursor-not-allowed"
                >
                  ↑
                </button>
                <button
                  type="button"
                  data-testid={`dd-move-down-${stu.studentId}`}
                  disabled={busy || idx === students.length - 1}
                  onClick={() => onMoveOrder(idx, 1)}
                  className="dd-btn-slide px-2 py-1 rounded-lg text-xs font-bold cursor-pointer disabled:opacity-35 disabled:cursor-not-allowed"
                >
                  ↓
                </button>
                <button
                  type="button"
                  data-testid={`dd-toggle-excluded-${stu.studentId}`}
                  disabled={busy}
                  onClick={() => onToggleExcluded(stu.studentId, !stu.excluded)}
                  className={`px-2 py-1 rounded-lg text-xs font-bold cursor-pointer ${
                    stu.excluded ? "dd-pill-error" : "dd-pill-success"
                  }`}
                >
                  {stu.excluded ? "Vắng" : "Có mặt"}
                </button>
              </div>

              {/* Mini 16:9 Thumbnail + Name */}
              <div className="flex items-center gap-2.5 min-w-[180px] flex-1">
                <div className="w-14 aspect-video rounded-md overflow-hidden dd-subtle-box shrink-0">
                  {stu.thumbnailUrl && (
                    <img
                      src={stu.thumbnailUrl}
                      alt={stu.fullName}
                      className="w-full h-full object-cover"
                    />
                  )}
                </div>
                <div className="min-w-0">
                  <div
                    data-testid={`dd-prep-name-${stu.studentId}`}
                    className="text-sm font-extrabold dd-title truncate"
                  >
                    {stu.fullName}
                  </div>
                  <div className="text-xs dd-muted truncate">{stu.projectTitle}</div>
                </div>
              </div>

              {/* Slide status or Canva Link Input */}
              <div className="shrink-0">
                {!isEditingSlide ? (
                  <div className="flex items-center gap-1">
                    <span
                      data-testid={`dd-slide-badge-${stu.studentId}`}
                      className="dd-pill-success px-2.5 py-1 rounded-lg text-xs font-bold inline-flex items-center gap-1"
                    >
                      ✅ Slide
                    </span>
                    <button
                      type="button"
                      data-testid={`dd-edit-slide-${stu.studentId}`}
                      onClick={() => {
                        setSlideDrafts((prev) => ({
                          ...prev,
                          [stu.studentId]: stu.slide.url || "",
                        }));
                        setEditingSlideIds((prev) => ({
                          ...prev,
                          [stu.studentId]: true,
                        }));
                      }}
                      className="dd-btn-slide px-2 py-1 rounded-lg text-xs font-bold cursor-pointer"
                    >
                      ✎
                    </button>
                  </div>
                ) : (
                  <div className="flex items-center gap-1">
                    <input
                      type="url"
                      data-testid={`dd-slide-input-${stu.studentId}`}
                      value={slideDrafts[stu.studentId] ?? ""}
                      onChange={(e) =>
                        setSlideDrafts((prev) => ({
                          ...prev,
                          [stu.studentId]: e.target.value,
                        }))
                      }
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          commitSlideSave(stu.studentId);
                        }
                      }}
                      placeholder="Link Canva..."
                      className="dd-input w-36 px-2.5 py-1 rounded-lg text-xs focus:outline-none"
                    />
                    <button
                      type="button"
                      data-testid={`dd-save-slide-${stu.studentId}`}
                      disabled={busy}
                      onClick={() => commitSlideSave(stu.studentId)}
                      className="dd-btn-product mindx-dark-keep px-2.5 py-1 rounded-lg text-xs font-bold cursor-pointer disabled:opacity-50"
                    >
                      Lưu
                    </button>
                    {stu.slide.kind !== "MISSING" && (
                      <button
                        type="button"
                        onClick={() =>
                          setEditingSlideIds((prev) => {
                            const next = { ...prev };
                            delete next[stu.studentId];
                            return next;
                          })
                        }
                        className="dd-btn-slide px-2 py-1 rounded-lg text-xs font-bold cursor-pointer"
                      >
                        ✕
                      </button>
                    )}
                  </div>
                )}
              </div>

              {/* Entry Selector + Test Run (+ optional Local Fallback Test) */}
              <div className="flex items-center gap-1.5 shrink-0">
                <select
                  data-testid={`dd-entry-select-${stu.studentId}`}
                  disabled={busy || stu.entryOptions.length === 0}
                  value={stu.selectedEntryValue}
                  onChange={(e) => onChangeEntry(stu.studentId, e.target.value)}
                  className="dd-input max-w-[190px] px-2.5 py-1 rounded-lg text-xs font-semibold cursor-pointer disabled:opacity-50"
                >
                  {stu.entryOptions.length === 0 ? (
                    <option value="">Chưa có file</option>
                  ) : (
                    stu.entryOptions.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))
                  )}
                </select>

                <button
                  type="button"
                  data-testid={`dd-test-run-${stu.studentId}`}
                  disabled={busy || stu.product.kind === "MISSING"}
                  onClick={() => onTestRun(stu)}
                  className="dd-btn-slide px-2.5 py-1 rounded-lg text-xs font-bold cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed whitespace-nowrap"
                >
                  ▶️ Thử
                </button>

                {hasLocalFallback && (
                  <button
                    type="button"
                    data-testid={`dd-test-local-${stu.studentId}`}
                    disabled={isAnyBusy}
                    onClick={() => onTestLocalRun(stu)}
                    title="Chạy thử bản dự phòng từ máy"
                    className="dd-btn-slide px-2.5 py-1 rounded-lg text-xs font-bold cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed whitespace-nowrap"
                  >
                    💻 Thử máy
                  </button>
                )}

                <button
                  type="button"
                  data-testid={`dd-quick-refresh-${stu.studentId}`}
                  disabled={isAnyBusy || !stu.hasFolder}
                  onClick={() => onQuickRefreshStudent(stu.studentId)}
                  title="Quét lại file vừa sửa & đẩy nhanh GX.games (giữ nguyên link cũ) hoặc làm mới bản chạy máy"
                  className="dd-btn-slide px-2.5 py-1 rounded-lg text-xs font-bold cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed whitespace-nowrap"
                >
                  {refreshingStudentId === stu.studentId
                    ? "⏳ Đang cập nhật..."
                    : "🔄 Cập nhật"}
                </button>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
