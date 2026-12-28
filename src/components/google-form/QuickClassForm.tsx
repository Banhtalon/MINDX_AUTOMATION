"use client";

import { useRef, useState } from "react";
import { Check, History, Loader2, Send, Settings } from "lucide-react";
import { quickFormRevision } from "@/lib/google-form/quick-form";
import type {
  GoogleFormBatchDto,
  GoogleFormMappingDto,
  GoogleFormProfileDto,
  GoogleFormSubmissionDto,
} from "@/lib/google-form/types";

interface Props {
  profile: GoogleFormProfileDto;
  mappings: GoogleFormMappingDto[];
  classes: { classCode: string }[];
  week: string;
  locked: boolean;
  batch: GoogleFormBatchDto | null;
  submissions: GoogleFormSubmissionDto[];
  pollError?: string | null;
  unresolvedUnknownsCount?: number;
  onBatch: (batch: GoogleFormBatchDto, submissions: GoogleFormSubmissionDto[]) => void;
  onAdvanced: (history: boolean) => void;
}

function createQuickIdemUuid(): string {
  try {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      return crypto.randomUUID();
    }
  } catch {
    // fallback below
  }
  return `gfq-${Date.now()}-${Math.random().toString(36).slice(2, 11)}`;
}

function getOrCreateQuickIdempotencyKey(storageKey: string): string {
  try {
    const existing = window.sessionStorage.getItem(storageKey);
    if (existing && /^[a-zA-Z0-9_-]{8,128}$/.test(existing.trim())) {
      return existing.trim();
    }
    const created = createQuickIdemUuid();
    window.sessionStorage.setItem(storageKey, created);
    return created;
  } catch {
    return createQuickIdemUuid();
  }
}

function clearQuickIdempotencyKey(storageKey: string): void {
  try {
    window.sessionStorage.removeItem(storageKey);
  } catch {
    // ignore storage errors
  }
}

export function QuickClassForm({
  profile,
  mappings,
  classes,
  week,
  locked,
  batch,
  submissions,
  pollError = null,
  unresolvedUnknownsCount = 0,
  onBatch,
  onAdvanced,
}: Props) {
  const [selected, setSelected] = useState<string[]>([]);
  const [manual, setManual] = useState("");
  const [loading, setLoading] = useState(false);
  const [skipped, setSkipped] = useState(0);
  const [error, setError] = useState("");
  const pending = useRef(false);
  const running =
    !pollError && (batch?.status === "APPROVED" || batch?.status === "RUNNING");
  const busy = loading || running;
  const codes = Array.from(
    new Set([
      ...selected,
      ...manual
        .toUpperCase()
        .split(/[,;\s]+/)
        .filter(Boolean),
    ])
  );
  const inactive = locked || !profile.formId || mappings.length === 0;
  const count = (status: string) => submissions.filter((s) => s.status === status).length;

  async function submit() {
    if (pending.current || busy || inactive || !codes.length) return;
    pending.current = true;
    setLoading(true);
    setError("");
    const revision = quickFormRevision(profile, mappings);
    const idemStorageKey = `mindx_gf_quick_idem:${revision}:${week}:${[...codes].sort().join(",")}`;
    const requestIdempotencyKey = getOrCreateQuickIdempotencyKey(idemStorageKey);
    try {
      const response = await fetch("/api/google-form/quick", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          revision,
          classCodes: codes,
          periodKey: week,
          confirmApproval: true,
          requestIdempotencyKey,
        }),
      });
      const raw = await response.json().catch(() => ({}));
      const data =
        raw && typeof raw === "object" && !Array.isArray(raw)
          ? (raw as Record<string, unknown>)
          : {};
      const batchObj =
        data.batch && typeof data.batch === "object" && !Array.isArray(data.batch)
          ? (data.batch as GoogleFormBatchDto)
          : null;
      if (!response.ok || data.success !== true || !batchObj?.batchId) {
        if (
          response.status === 400 ||
          response.status === 409 ||
          response.status === 423
        ) {
          clearQuickIdempotencyKey(idemStorageKey);
        }
        setError(
          typeof data.error === "string" && data.error.trim()
            ? data.error
            : "Không thể bắt đầu nộp. Kiểm tra lịch sử."
        );
        return;
      }
      clearQuickIdempotencyKey(idemStorageKey);
      setSkipped(typeof data.skipped === "number" ? data.skipped : 0);
      onBatch(
        batchObj,
        Array.isArray(data.submissions)
          ? (data.submissions as GoogleFormSubmissionDto[])
          : []
      );
      setSelected([]);
      setManual("");
    } catch {
      setError("Mất kết nối. Kiểm tra lịch sử trước khi nộp lại.");
    } finally {
      pending.current = false;
      setLoading(false);
    }
  }

  const batchClassLabel = Array.from(
    new Set(submissions.map((s) => s.actualClassCode).filter(Boolean))
  ).join(", ");

  const failedOrUnknownRows = submissions.filter(
    (s) => s.status === "FAILED" || s.status === "UNKNOWN"
  );
  const cancelledRows = submissions.filter(
    (s) => s.status === "CANCELLED_NOT_STARTED"
  );
  const cancelledByMessage = new Map<string, GoogleFormSubmissionDto[]>();
  for (const row of cancelledRows) {
    const msg = (row.message || "Đã hủy trước khi gửi").trim();
    const bucket = cancelledByMessage.get(msg);
    if (bucket) bucket.push(row);
    else cancelledByMessage.set(msg, [row]);
  }

  return (
    <div className="space-y-3 min-w-0 max-w-full">
      <section className="mindx-hero rounded-2xl px-4 py-3 flex flex-wrap items-center justify-between gap-2">
        <h1 className="font-black text-lg">Nộp Google Form</h1>
        <div className="flex flex-wrap gap-2 text-xs font-bold">
          <button
            type="button"
            data-testid="gf-quick-history-btn"
            disabled={loading}
            className="neo-btn-neutral rounded-lg px-3 py-2 inline-flex items-center gap-2 cursor-pointer"
            onClick={() => onAdvanced(true)}
          >
            <History size={15} /> Lịch sử
            {unresolvedUnknownsCount > 0 && (
              <span
                data-testid="gf-quick-unknown-badge"
                className="inline-flex items-center px-1.5 py-0.5 rounded-full text-[11px] font-black bg-rose-700 text-white mindx-dark-keep"
              >
                {unresolvedUnknownsCount}
              </span>
            )}
          </button>
          <button
            type="button"
            data-testid="gf-quick-advanced-btn"
            disabled={loading}
            className="neo-btn-neutral rounded-lg px-3 py-2 inline-flex items-center gap-2 cursor-pointer"
            onClick={() => onAdvanced(false)}
          >
            <Settings size={15} /> Nâng cao
          </button>
        </div>
      </section>
      <section className="neo-section-card rounded-2xl p-4 space-y-4">
        <div className="flex flex-wrap justify-between gap-2 font-bold">
          <h2>{profile.label}</h2>
          <span>Tuần {week}</span>
        </div>
        <details className="text-sm">
          <summary className="cursor-pointer font-bold">
            Xem bộ đáp án chung của trung tâm ({mappings.length})
          </summary>
          <ol className="mt-3 list-decimal pl-5 space-y-2">
            {mappings.map((m) => (
              <li key={m.id}>
                {m.question} <strong>{m.value}</strong>
              </li>
            ))}
          </ol>
        </details>
        <fieldset disabled={busy} className="min-w-0">
          <legend className="mb-2 font-black">Chọn lớp</legend>
          <div className="flex flex-wrap gap-2">
            {classes.map(({ classCode }) => {
              const chosen = selected.includes(classCode);
              return (
                <button
                  key={classCode}
                  type="button"
                  data-testid={`gf-quick-class-chip-${classCode}`}
                  aria-pressed={chosen}
                  onClick={() =>
                    setSelected((prev) =>
                      chosen
                        ? prev.filter((c) => c !== classCode)
                        : [...prev, classCode]
                    )
                  }
                  className={`inline-flex gap-1 items-center px-3 py-2 text-sm font-bold rounded-lg cursor-pointer ${
                    chosen ? "neo-btn-yellow mindx-dark-keep" : "neo-btn-neutral"
                  }`}
                >
                  {chosen && <Check size={16} />}
                  {classCode}
                </button>
              );
            })}
          </div>
          <input
            aria-label="Mã lớp khác"
            data-testid="gf-quick-manual-input"
            className="mt-3 px-3 py-2 rounded-lg w-full text-sm font-semibold bg-white text-[#0f172a] border-2 border-[#0f172a] dark:bg-[#0b1324] dark:text-[#f8fafc] dark:border-slate-500"
            placeholder="Mã lớp khác"
            value={manual}
            onChange={(ev) => setManual(ev.target.value)}
          />
        </fieldset>
        <div className="flex items-center justify-between flex-wrap gap-3">
          <span className="text-sm font-bold">
            Nộp thật cho học viên đang học · {codes.length} lớp
          </span>
          <button
            type="button"
            data-testid="gf-quick-submit"
            disabled={busy || inactive || !codes.length}
            className="neo-btn-emerald rounded-xl font-black inline-flex items-center gap-2 px-5 py-3 disabled:opacity-50 cursor-pointer"
            onClick={submit}
          >
            {busy ? <Loader2 size={18} className="animate-spin" /> : <Send size={18} />}
            {loading ? "Đang lấy danh sách…" : running ? "Đang nộp…" : "Nộp Form"}
          </button>
        </div>
        {inactive && (
          <div
            role="alert"
            data-testid="gf-quick-inactive-alert"
            className={`${
              locked ? "neo-banner-error" : "neo-details-bar"
            } rounded-xl px-3.5 py-2.5 text-sm font-bold`}
          >
            {locked
              ? "Đang khóa gửi. Mở Nâng cao để đối chiếu."
              : "Mẫu thiếu câu hỏi hoặc liên kết. Kiểm tra trong Nâng cao."}
          </div>
        )}
        {error && (
          <div
            role="alert"
            data-testid="gf-quick-error-alert"
            className="neo-banner-error rounded-xl px-3.5 py-2.5 text-sm font-bold"
          >
            {error}
          </div>
        )}
        {pollError && (
          <div
            role="alert"
            data-testid="gf-quick-poll-error"
            className="neo-banner-error rounded-xl px-3.5 py-2.5 text-sm font-bold"
          >
            {pollError}
          </div>
        )}
      </section>
      {batch && (
        <section
          data-testid="gf-quick-batch-card"
          className="neo-section-card rounded-2xl p-4 space-y-2 text-sm"
        >
          <h2 className="font-black">
            {batchClassLabel
              ? `${batchClassLabel} · ${batch.periodKey}`
              : `Đợt nộp · ${batch.periodKey}`}
          </h2>
          <progress
            className="w-full"
            value={batch.completedRows}
            max={batch.totalRows}
            aria-label="Tiến độ nộp"
          />
          <p role="status">
            Đã xử lý {batch.completedRows}/{batch.totalRows} · Thành công{" "}
            {count("SUCCESS")} · Lỗi {count("FAILED")} · Cần đối chiếu{" "}
            {count("UNKNOWN")} · Đã hủy {count("CANCELLED_NOT_STARTED")}
          </p>
          {skipped > 0 && (
            <p>
              Đã bỏ qua {skipped} lượt để tránh nộp trùng. Đối chiếu lịch sử MindX và
              Zalo nếu cần.
            </p>
          )}
          {failedOrUnknownRows.map((s) => (
            <div key={s.submissionUuid} className="break-words">
              <strong>{s.studentName}</strong> · {s.message || s.status}
            </div>
          ))}
          {Array.from(cancelledByMessage.entries()).map(([msg, group]) =>
            group.length > 3 ? (
              <div
                key={`cancel-group-${msg}`}
                className="break-words"
              >
                <strong>Đã hủy {group.length} học viên</strong> · {msg}
              </div>
            ) : (
              group.map((s) => (
                <div key={s.submissionUuid} className="break-words">
                  <strong>{s.studentName}</strong> · {msg}
                </div>
              ))
            )
          )}
        </section>
      )}
    </div>
  );
}
