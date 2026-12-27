"use client";

import { useRef, useState } from "react";
import { Check, History, Loader2, Send, Settings } from "lucide-react";
import { quickFormRevision } from "@/lib/google-form/quick-form";
import type {
  GoogleFormBatchDto, GoogleFormMappingDto, GoogleFormProfileDto, GoogleFormSubmissionDto,
} from "@/lib/google-form/types";

interface Props {
  profile: GoogleFormProfileDto;
  mappings: GoogleFormMappingDto[];
  classes: { classCode: string }[];
  week: string;
  locked: boolean;
  batch: GoogleFormBatchDto | null;
  submissions: GoogleFormSubmissionDto[];
  onBatch: (batch: GoogleFormBatchDto, submissions: GoogleFormSubmissionDto[]) => void;
  onAdvanced: (history: boolean) => void;
}

export function QuickClassForm({
  profile, mappings, classes, week, locked, batch, submissions, onBatch, onAdvanced,
}: Props) {
  const [selected, setSelected] = useState<string[]>([]);
  const [manual, setManual] = useState("");
  const [loading, setLoading] = useState(false);
  const [skipped, setSkipped] = useState(0);
  const [error, setError] = useState("");
  const pending = useRef(false);
  const running = batch?.status === "APPROVED" || batch?.status === "RUNNING";
  const busy = loading || running;
  const codes = Array.from(new Set([...selected, ...manual.toUpperCase().split(/[,;\s]+/).filter(Boolean)]));
  const inactive = locked || !profile.formId || mappings.length !== 10;
  const count = (status: string) => submissions.filter(s => s.status === status).length;

  async function submit() {
    if (pending.current || busy || inactive || !codes.length) return;
    pending.current = true;
    setLoading(true);
    setError("");
    try {
      const response = await fetch("/api/google-form/quick", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          revision: quickFormRevision(profile, mappings), classCodes: codes,
          periodKey: week, confirmApproval: true, requestIdempotencyKey: crypto.randomUUID(),
        }),
      });
      const data = await response.json();
      if (!response.ok || !data.success || !data.batch?.batchId) {
        setError(data.error || "Không thể bắt đầu nộp. Kiểm tra lịch sử.");
        return;
      }
      setSkipped(data.skipped);
      onBatch(data.batch, data.submissions);
      setSelected([]);
      setManual("");
    } catch {
      setError("Mất kết nối. Kiểm tra lịch sử trước khi nộp lại.");
    } finally {
      pending.current = false;
      setLoading(false);
    }
  }

  return (
    <div className="space-y-3">
      <section className="mindx-hero rounded-2xl px-4 py-3 flex flex-wrap items-center justify-between gap-2">
        <h1 className="font-black text-lg">Nộp Google Form</h1>
        <div className="flex flex-wrap gap-2 text-xs font-bold">
          <button type="button" disabled={loading} className="neo-btn-neutral rounded-lg px-3 py-2 inline-flex items-center gap-2" onClick={() => onAdvanced(true)}>
            <History size={15} /> Lịch sử
          </button>
          <button type="button" disabled={loading} className="neo-btn-neutral rounded-lg px-3 py-2 inline-flex items-center gap-2" onClick={() => onAdvanced(false)}>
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
          <summary className="cursor-pointer font-bold">Xem bộ đáp án chung của trung tâm ({mappings.length})</summary>
          <ol className="mt-3 list-decimal pl-5 space-y-2">
            {mappings.map(m => <li key={m.id}>{m.question} <strong>{m.value}</strong></li>)}
          </ol>
        </details>
        <fieldset disabled={busy} className="min-w-0">
          <legend className="mb-2 font-black">Chọn lớp</legend>
          <div className="flex flex-wrap gap-2">
            {classes.map(({classCode}) => {
              const chosen = selected.includes(classCode);
              return (
                <button key={classCode} type="button" aria-pressed={chosen}
                  onClick={() => setSelected(prev => chosen ? prev.filter(c => c !== classCode) : [...prev, classCode])}
                  className={`inline-flex gap-1 items-center px-3 py-2 text-sm font-bold rounded-lg ${chosen ? "neo-btn-yellow" : "neo-btn-neutral"}`}>
                  {chosen && <Check size={16} />}{classCode}
                </button>
              );
            })}
          </div>
          <input aria-label="Mã lớp khác" className="neo-input mt-3 px-3 py-2 rounded-lg w-full text-sm dark:bg-slate-900 dark:text-white"
            placeholder="Mã lớp khác" value={manual} onChange={ev => setManual(ev.target.value)} />
        </fieldset>
        <div className="flex items-center justify-between flex-wrap gap-3">
          <span className="text-sm font-bold">Nộp thật cho học viên đang học · {codes.length} lớp</span>
          <button type="button" data-testid="gf-quick-submit" disabled={busy || inactive || !codes.length}
            className="neo-btn-emerald rounded-xl font-black inline-flex items-center gap-2 px-5 py-3 disabled:opacity-50"
            onClick={submit}>
            {busy ? <Loader2 size={18} className="animate-spin" /> : <Send size={18} />}
            {loading ? "Đang lấy danh sách…" : running ? "Đang nộp…" : "Nộp Form"}
          </button>
        </div>
        {inactive && <div role="alert">{locked ? "Đang khóa gửi. Mở Nâng cao để đối chiếu." : "Mẫu thiếu câu hỏi hoặc liên kết. Kiểm tra trong Nâng cao."}</div>}
        {error && <div role="alert" className="font-bold text-red-800 dark:text-red-300">{error}</div>}
      </section>
      {batch && (
        <section className="neo-section-card rounded-2xl p-4 space-y-2 text-sm">
          <h2 className="font-black">{[...new Set(submissions.map(s => s.actualClassCode))].join(", ")} · {batch.periodKey}</h2>
          <progress className="w-full" value={batch.completedRows} max={batch.totalRows} aria-label="Tiến độ nộp" />
          <p role="status">Đã xử lý {batch.completedRows}/{batch.totalRows} · Thành công {count("SUCCESS")} · Lỗi {count("FAILED")} · Cần đối chiếu {count("UNKNOWN")} · Đã hủy {count("CANCELLED_NOT_STARTED")}</p>
          {skipped > 0 && <p>Đã bỏ qua {skipped} lượt để tránh nộp trùng. Đối chiếu lịch sử MindX và Zalo nếu cần.</p>}
          {submissions.filter(s => ["FAILED", "UNKNOWN"].includes(s.status)).map(s =>
            <div key={s.submissionUuid} className="break-words"><strong>{s.studentName}</strong> · {s.message}</div>
          )}
        </section>
      )}
    </div>
  );
}
