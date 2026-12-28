"use client";

import React, { useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  FolderPlus,
  Loader2,
  Plus,
  Save,
  Search,
  Settings,
  Trash2,
  X,
} from "lucide-react";
import {
  GOOGLE_FORM_DEFAULT_CLASS_CODE_QUESTION,
  GOOGLE_FORM_DEFAULT_STUDENT_NAME_QUESTION,
  GOOGLE_FORM_FIELD_TYPES,
  type GoogleFormFieldType,
  type GoogleFormInspectResultDto,
  type GoogleFormInspectedQuestionDto,
  type GoogleFormMappingDto,
  type GoogleFormProfileDto,
} from "@/lib/google-form/types";

export interface MappingConfigModalProps {
  open: boolean;
  profile: GoogleFormProfileDto | null;
  profiles?: GoogleFormProfileDto[];
  mappings: GoogleFormMappingDto[];
  onClose: () => void;
  onConfigUpdated: (next: {
    profile: GoogleFormProfileDto;
    profiles?: GoogleFormProfileDto[];
    mappings: GoogleFormMappingDto[];
    configChanged?: boolean;
  }) => void;
}

interface CampusEntryRow {
  rowKey: string;
  prefix: string;
  campusName: string;
}

const FIELD_TYPE_LABELS: Record<GoogleFormFieldType, string> = {
  text: "Văn bản (text)",
  radio: "Chọn 1 (radio)",
  select: "Danh sách (select)",
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

async function readApiJson(res: Response): Promise<{
  ok: boolean;
  status: number;
  data: Record<string, unknown>;
}> {
  let raw: unknown = null;
  let validJson = true;
  try {
    raw = await res.json();
  } catch {
    validJson = false;
  }
  const obj = isPlainObject(raw) ? raw : {};
  if (!isPlainObject(raw)) validJson = false;
  return {
    ok: res.ok && validJson && obj.success === true,
    status: res.status,
    data: obj,
  };
}

function mapToCampusRows(campusAutoMap?: Record<string, string> | null): CampusEntryRow[] {
  const entries = Object.entries(campusAutoMap || {});
  if (entries.length === 0) {
    return [
      {
        rowKey: "campus-0",
        prefix: "VT",
        campusName: "Vũng Tàu - 205A Lê Hồng Phong",
      },
    ];
  }
  return entries.map(([prefix, campusName], idx) => ({
    rowKey: `campus-${idx}-${prefix}`,
    prefix,
    campusName,
  }));
}

export function MappingConfigModal({
  open,
  profile,
  profiles = [],
  mappings,
  onClose,
  onConfigUpdated,
}: MappingConfigModalProps) {
  const [label, setLabel] = useState("");
  const [formUrl, setFormUrl] = useState("");
  const [studentNameQuestion, setStudentNameQuestion] = useState(
    GOOGLE_FORM_DEFAULT_STUDENT_NAME_QUESTION
  );
  const [classCodeQuestion, setClassCodeQuestion] = useState(
    GOOGLE_FORM_DEFAULT_CLASS_CODE_QUESTION
  );
  const [campusRows, setCampusRows] = useState<CampusEntryRow[]>([]);

  const [newQuestion, setNewQuestion] = useState("");
  const [newFieldType, setNewFieldType] = useState<GoogleFormFieldType>("text");
  const [newValue, setNewValue] = useState("");
  const [selectedQuestionOptions, setSelectedQuestionOptions] = useState<string[]>([]);

  const [inspecting, setInspecting] = useState(false);
  const [inspectionResult, setInspectionResult] =
    useState<GoogleFormInspectResultDto | null>(null);

  const [switchingProfile, setSwitchingProfile] = useState(false);
  const [creatingProfileMode, setCreatingProfileMode] = useState(false);
  const [newProfileLabel, setNewProfileLabel] = useState("");

  const [savingProfile, setSavingProfile] = useState(false);
  const [addingMapping, setAddingMapping] = useState(false);
  const [deletingMappingId, setDeletingMappingId] = useState<number | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setCreatingProfileMode(false);
    setNewProfileLabel("");
    setErrorMsg(null);
    setSuccessMsg(null);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    setInspectionResult(null);
    setSelectedQuestionOptions([]);
  }, [open, profile?.id]);

  useEffect(() => {
    if (!open) return;
    setLabel(profile?.label ?? "");
    setFormUrl(profile?.formUrl ?? "");
    setStudentNameQuestion(
      profile?.studentNameQuestion || GOOGLE_FORM_DEFAULT_STUDENT_NAME_QUESTION
    );
    setClassCodeQuestion(
      profile?.classCodeQuestion || GOOGLE_FORM_DEFAULT_CLASS_CODE_QUESTION
    );
    setCampusRows(mapToCampusRows(profile?.campusAutoMap));
  }, [open, profile?.id, profile?.configVersion]);

  const busy =
    savingProfile ||
    addingMapping ||
    deletingMappingId !== null ||
    inspecting ||
    switchingProfile;

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape" && !busy) {
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, busy, onClose]);

  const urlChanged = useMemo(() => {
    const saved = (profile?.formUrl ?? "").trim();
    const current = formUrl.trim();
    return Boolean(saved) && current !== saved;
  }, [profile?.formUrl, formUrl]);

  if (!open) return null;

  const handleAddCampusRow = () => {
    setCampusRows((prev) => [
      ...prev,
      {
        rowKey: `campus-new-${Date.now()}-${prev.length}`,
        prefix: "",
        campusName: "",
      },
    ]);
  };

  const handleUpdateCampusRow = (
    rowKey: string,
    field: "prefix" | "campusName",
    value: string
  ) => {
    setCampusRows((prev) =>
      prev.map((row) =>
        row.rowKey === rowKey
          ? { ...row, [field]: field === "prefix" ? value.toUpperCase() : value }
          : row
      )
    );
  };

  const handleRemoveCampusRow = (rowKey: string) => {
    setCampusRows((prev) => prev.filter((row) => row.rowKey !== rowKey));
  };

  const handleSaveProfile = async (ev: React.FormEvent) => {
    ev.preventDefault();
    if (busy) return;
    setErrorMsg(null);
    setSuccessMsg(null);

    const campusAutoMap: Record<string, string> = {};
    for (const row of campusRows) {
      const cleanPrefix = row.prefix.trim().toUpperCase();
      const cleanName = row.campusName.trim();
      if (!cleanPrefix && !cleanName) continue;
      if (!cleanPrefix || !cleanName) {
        setErrorMsg("Mỗi dòng ánh xạ cơ sở cần đủ cả tiền tố mã lớp (VD: VT) và tên cơ sở.");
        return;
      }
      campusAutoMap[cleanPrefix] = cleanName;
    }

    setSavingProfile(true);
    try {
      const res = await fetch("/api/google-form/config", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...(profile?.id ? { profileId: profile.id } : {}),
          label: label.trim() || undefined,
          formUrl: formUrl.trim(),
          studentNameQuestion:
            studentNameQuestion.trim() || GOOGLE_FORM_DEFAULT_STUDENT_NAME_QUESTION,
          classCodeQuestion:
            classCodeQuestion.trim() || GOOGLE_FORM_DEFAULT_CLASS_CODE_QUESTION,
          campusAutoMap,
        }),
      });
      const { ok, status, data } = await readApiJson(res);
      if (!ok || !isPlainObject(data.profile)) {
        setErrorMsg(
          String(
            data.error ||
              data.message ||
              `Không thể lưu cấu hình Form (HTTP ${status}).`
          )
        );
        return;
      }
      const nextProfile = data.profile as unknown as GoogleFormProfileDto;
      const nextProfiles = Array.isArray(data.profiles)
        ? (data.profiles as GoogleFormProfileDto[])
        : undefined;
      const nextMappings = Array.isArray(data.mappings)
        ? (data.mappings as GoogleFormMappingDto[])
        : mappings;
      onConfigUpdated({
        profile: nextProfile,
        ...(nextProfiles ? { profiles: nextProfiles } : {}),
        mappings: nextMappings,
        configChanged: true,
      });
      setSuccessMsg(
        `Đã lưu cấu hình Form (v${nextProfile.configVersion}). Mọi bản duyệt cũ đã được làm mới.`
      );
    } catch (err: unknown) {
      setErrorMsg(
        err instanceof Error ? err.message : "Lỗi kết nối khi lưu cấu hình Google Form."
      );
    } finally {
      setSavingProfile(false);
    }
  };

  const handleInspectForm = async () => {
    if (busy) return;
    const raw = formUrl.trim();
    if (!raw) {
      setErrorMsg(
        "Vui lòng dán liên kết Google Form (hoặc link rút gọn forms.gle) trước khi quét câu hỏi."
      );
      return;
    }
    setErrorMsg(null);
    setSuccessMsg(null);
    setInspecting(true);
    try {
      const res = await fetch("/api/google-form/inspect", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ formUrl: raw }),
      });
      const { ok, status, data } = await readApiJson(res);
      if (!ok || !isPlainObject(data.inspection)) {
        setErrorMsg(
          String(
            data.error ||
              data.message ||
              `Không thể quét cấu trúc Google Form (HTTP ${status}).`
          )
        );
        return;
      }
      const inspected = data.inspection as unknown as GoogleFormInspectResultDto;
      setInspectionResult(inspected);
      setFormUrl(inspected.formUrl);
      if (inspected.title && (!label.trim() || label.trim() === "Biểu mẫu hành chính MindX")) {
        setLabel(inspected.title);
      }
      if (inspected.suggestedStudentNameQuestion) {
        setStudentNameQuestion(inspected.suggestedStudentNameQuestion);
      }
      if (inspected.suggestedClassCodeQuestion) {
        setClassCodeQuestion(inspected.suggestedClassCodeQuestion);
      }
      const supportedCount = inspected.questions.filter((q) => q.supported).length;
      setSuccessMsg(
        `Đã quét được ${inspected.questions.length} câu hỏi (${supportedCount} câu hỗ trợ điền tự động)${
          inspected.resolvedFromShortLink ? " và tự giải link rút gọn forms.gle" : ""
        }. Bấm 'Lưu cấu hình' để lưu thay đổi.`
      );
    } catch (err: unknown) {
      setErrorMsg(
        err instanceof Error ? err.message : "Lỗi kết nối khi quét cấu trúc Google Form."
      );
    } finally {
      setInspecting(false);
    }
  };

  const handlePickInspectedQuestion = (q: GoogleFormInspectedQuestionDto) => {
    if (!q.supported || q.fieldType === "unsupported") return;
    setNewQuestion(q.question);
    setNewFieldType(q.fieldType);
    setSelectedQuestionOptions(q.options || []);
    setNewValue(q.suggestedRole === "campus" ? "auto" : "");
    setErrorMsg(null);
  };

  const handleSwitchProfile = async (nextProfileId: number) => {
    if (busy || !Number.isInteger(nextProfileId) || nextProfileId < 1) return;
    if (profile && profile.id === nextProfileId) return;
    setErrorMsg(null);
    setSuccessMsg(null);
    setSwitchingProfile(true);
    try {
      const res = await fetch("/api/google-form/config", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "ACTIVATE_PROFILE",
          profileId: nextProfileId,
        }),
      });
      const { ok, status, data } = await readApiJson(res);
      if (!ok || !isPlainObject(data.profile)) {
        setErrorMsg(
          String(
            data.error ||
              data.message ||
              `Không thể chuyển hồ sơ Google Form (HTTP ${status}).`
          )
        );
        return;
      }
      const nextProfile = data.profile as unknown as GoogleFormProfileDto;
      const nextProfiles = Array.isArray(data.profiles)
        ? (data.profiles as GoogleFormProfileDto[])
        : profiles;
      const nextMappings = Array.isArray(data.mappings)
        ? (data.mappings as GoogleFormMappingDto[])
        : [];
      onConfigUpdated({
        profile: nextProfile,
        profiles: nextProfiles,
        mappings: nextMappings,
        configChanged: true,
      });
      setSuccessMsg(`Đã chuyển sang hồ sơ '${nextProfile.label}'.`);
    } catch (err: unknown) {
      setErrorMsg(
        err instanceof Error ? err.message : "Lỗi kết nối khi chuyển hồ sơ Form."
      );
    } finally {
      setSwitchingProfile(false);
    }
  };

  const handleCreateProfile = async () => {
    if (busy) return;
    const clean = newProfileLabel.trim();
    if (!clean) {
      setErrorMsg("Vui lòng nhập tên hồ sơ Google Form mới.");
      return;
    }
    setErrorMsg(null);
    setSuccessMsg(null);
    setSwitchingProfile(true);
    try {
      const res = await fetch("/api/google-form/config", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "CREATE_PROFILE",
          label: clean,
          setActive: true,
        }),
      });
      const { ok, status, data } = await readApiJson(res);
      if (!ok || !isPlainObject(data.profile)) {
        setErrorMsg(
          String(
            data.error ||
              data.message ||
              `Không thể tạo hồ sơ Google Form mới (HTTP ${status}).`
          )
        );
        return;
      }
      const nextProfile = data.profile as unknown as GoogleFormProfileDto;
      const nextProfiles = Array.isArray(data.profiles)
        ? (data.profiles as GoogleFormProfileDto[])
        : [...profiles, nextProfile];
      const nextMappings = Array.isArray(data.mappings)
        ? (data.mappings as GoogleFormMappingDto[])
        : [];
      onConfigUpdated({
        profile: nextProfile,
        profiles: nextProfiles,
        mappings: nextMappings,
        configChanged: true,
      });
      setCreatingProfileMode(false);
      setNewProfileLabel("");
      setSuccessMsg(`Đã tạo hồ sơ trống '${nextProfile.label}'.`);
    } catch (err: unknown) {
      setErrorMsg(
        err instanceof Error ? err.message : "Lỗi kết nối khi tạo hồ sơ Form mới."
      );
    } finally {
      setSwitchingProfile(false);
    }
  };

  const handleAddMapping = async () => {
    if (busy) return;
    const cleanQuestion = newQuestion.trim();
    const cleanValue = newValue.trim();
    if (!cleanQuestion) {
      setErrorMsg("Vui lòng nhập tiêu đề câu hỏi trên Google Form.");
      return;
    }
    if (!cleanValue) {
      setErrorMsg("Vui lòng nhập giá trị điền sẵn hoặc 'auto' cho câu hỏi cơ sở.");
      return;
    }

    setErrorMsg(null);
    setSuccessMsg(null);
    setAddingMapping(true);
    try {
      const res = await fetch("/api/google-form/mappings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...(profile?.id ? { profileId: profile.id } : {}),
          question: cleanQuestion,
          fieldType: newFieldType,
          value: cleanValue,
          sortOrder: mappings.length,
        }),
      });
      const { ok, status, data } = await readApiJson(res);
      if (!ok) {
        setErrorMsg(
          String(data.error || data.message || `Không thể thêm câu hỏi (HTTP ${status}).`)
        );
        return;
      }
      const nextMappings = Array.isArray(data.mappings)
        ? (data.mappings as GoogleFormMappingDto[])
        : mappings;
      const nextProfile = isPlainObject(data.profile)
        ? (data.profile as unknown as GoogleFormProfileDto)
        : profile;
      if (nextProfile) {
        onConfigUpdated({
          profile: nextProfile,
          mappings: nextMappings,
          configChanged: true,
        });
      }
      setNewQuestion("");
      setNewValue("");
      setSelectedQuestionOptions([]);
      setSuccessMsg("Đã thêm ánh xạ câu hỏi hành chính.");
    } catch (err: unknown) {
      setErrorMsg(
        err instanceof Error ? err.message : "Lỗi kết nối khi thêm ánh xạ câu hỏi."
      );
    } finally {
      setAddingMapping(false);
    }
  };

  const handleDeleteMapping = async (mappingId: number) => {
    if (busy) return;
    setErrorMsg(null);
    setSuccessMsg(null);
    setDeletingMappingId(mappingId);
    try {
      const profileParam = profile?.id
        ? `&profileId=${encodeURIComponent(String(profile.id))}`
        : "";
      const res = await fetch(
        `/api/google-form/mappings?id=${encodeURIComponent(String(mappingId))}${profileParam}`,
        { method: "DELETE" }
      );
      const { ok, status, data } = await readApiJson(res);
      if (!ok) {
        setErrorMsg(
          String(data.error || data.message || `Không thể xóa câu hỏi (HTTP ${status}).`)
        );
        return;
      }
      const nextMappings = Array.isArray(data.mappings)
        ? (data.mappings as GoogleFormMappingDto[])
        : mappings.filter((m) => m.id !== mappingId);
      const nextProfile = isPlainObject(data.profile)
        ? (data.profile as unknown as GoogleFormProfileDto)
        : profile;
      if (nextProfile) {
        onConfigUpdated({
          profile: nextProfile,
          mappings: nextMappings,
          configChanged: true,
        });
      }
      setSuccessMsg("Đã xóa câu hỏi khỏi cấu hình.");
    } catch (err: unknown) {
      setErrorMsg(
        err instanceof Error ? err.message : "Lỗi kết nối khi xóa câu hỏi."
      );
    } finally {
      setDeletingMappingId(null);
    }
  };

  return (
    <div
      data-testid="gf-mapping-config-modal"
      role="dialog"
      aria-modal="true"
      aria-label="Cấu hình Google Form hành chính"
      onClick={(ev) => {
        if (ev.target === ev.currentTarget && !busy) {
          onClose();
        }
      }}
      className="cm-modal-backdrop fixed inset-0 z-50 flex items-center justify-center p-2 sm:p-4"
    >
      <div className="neo-section-card w-full max-w-3xl max-h-[88vh] flex flex-col overflow-hidden rounded-2xl">
        <div className="px-4 py-3 border-b-2 border-[#0f172a] dark:border-slate-600 bg-slate-100 dark:bg-slate-900 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2 min-w-0">
            <Settings className="w-4 h-4 shrink-0 text-[#0f172a] dark:text-[#f8fafc]" />
            <h2 className="text-sm sm:text-base font-black text-[#0f172a] dark:text-[#f8fafc] truncate">
              ⚙️ Cấu hình Google Form
            </h2>
            {profile && (
              <span className="inline-flex items-center px-2 py-0.5 rounded-md text-[11px] font-black bg-slate-200 text-[#0f172a] border border-[#0f172a] dark:bg-slate-800 dark:text-slate-100 dark:border-slate-500 shrink-0">
                v{profile.configVersion}
              </span>
            )}
          </div>
          <button
            type="button"
            disabled={busy}
            onClick={onClose}
            data-testid="gf-mapping-config-close"
            className="neo-btn-neutral inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-xs font-extrabold disabled:opacity-50 cursor-pointer shrink-0"
          >
            <X className="w-3.5 h-3.5" /> Đóng
          </button>
        </div>

        <div className="flex-1 overflow-y-auto p-4 space-y-4 text-xs sm:text-sm">
          <div className="rounded-xl px-3 py-2 text-xs font-bold border-2 border-[#0f172a] border-l-[6px] border-l-amber-600 bg-amber-50 text-amber-950 shadow-[2px_2px_0px_#0f172a] dark:border-amber-400 dark:border-l-amber-400 dark:bg-amber-950 dark:text-amber-100 dark:shadow-[2px_2px_0px_#020617] flex items-start gap-2">
            <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
            <span>
              Chỉ dùng cho biểu mẫu hành chính được phép nhập thay. Không cấu hình câu trả lời tự đánh giá thay học viên.
            </span>
          </div>

          {errorMsg && (
            <div
              data-testid="gf-config-error"
              className="neo-banner-error rounded-xl px-3 py-2 text-xs font-bold"
            >
              ⚠️ {errorMsg}
            </div>
          )}

          {successMsg && (
            <div
              data-testid="gf-config-success"
              className="neo-banner-success rounded-xl px-3 py-2 text-xs font-bold"
            >
              ✅ {successMsg}
            </div>
          )}

          {/* MULTI-PROFILE SWITCHER */}
          <div className="rounded-xl px-3 py-2 border-2 border-[#0f172a] dark:border-slate-600 bg-slate-50 dark:bg-slate-900/70 space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2 min-w-0 flex-1">
                <span className="text-xs font-black text-[#0f172a] dark:text-[#f8fafc] whitespace-nowrap">
                  Hồ sơ Form:
                </span>
                <select
                  data-testid="gf-profile-switcher-select"
                  value={profile?.id ?? ""}
                  disabled={busy || profiles.length <= 1}
                  onChange={(e) => void handleSwitchProfile(Number(e.target.value))}
                  aria-label="Chọn hồ sơ Google Form"
                  className="flex-1 min-w-0 w-full sm:w-auto sm:min-w-[160px] max-w-full sm:max-w-sm px-2.5 py-1 rounded-lg text-xs font-bold bg-white text-[#0f172a] border-2 border-[#0f172a] dark:bg-[#0b1324] dark:text-[#f8fafc] dark:border-slate-500 disabled:opacity-70"
                >
                  {(profiles.length > 0 ? profiles : profile ? [profile] : []).map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.label} {p.formId ? `(${p.formId.slice(0, 10)}…)` : "(Trống)"}
                    </option>
                  ))}
                </select>
              </div>
              <button
                type="button"
                data-testid="gf-create-profile-toggle-btn"
                disabled={busy}
                onClick={() => setCreatingProfileMode((prev) => !prev)}
                className="neo-btn-neutral inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-xs font-black disabled:opacity-50 cursor-pointer shrink-0"
              >
                <FolderPlus className="w-3.5 h-3.5" />
                {creatingProfileMode ? "Hủy" : "+ Hồ sơ mới"}
              </button>
            </div>

            {creatingProfileMode && (
              <div className="flex flex-wrap items-center gap-2 pt-1">
                <input
                  type="text"
                  data-testid="gf-new-profile-label-input"
                  value={newProfileLabel}
                  disabled={busy}
                  onChange={(e) => setNewProfileLabel(e.target.value)}
                  placeholder="Tên hồ sơ mới (VD: Form điểm danh Demo Day)..."
                  className="flex-1 min-w-0 w-full sm:w-auto sm:min-w-[180px] px-2.5 py-1 rounded-lg text-xs font-semibold bg-white text-[#0f172a] border-2 border-[#0f172a] dark:bg-[#0b1324] dark:text-[#f8fafc] dark:border-slate-500"
                />
                <button
                  type="button"
                  data-testid="gf-create-profile-submit-btn"
                  disabled={busy || !newProfileLabel.trim()}
                  onClick={() => void handleCreateProfile()}
                  className="neo-btn-emerald inline-flex items-center gap-1 px-3 py-1 rounded-lg text-xs font-black disabled:opacity-50 cursor-pointer shrink-0"
                >
                  {switchingProfile ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Plus className="w-3.5 h-3.5" />
                  )}
                  Tạo hồ sơ
                </button>
              </div>
            )}
          </div>

          <form onSubmit={handleSaveProfile} className="space-y-3">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <label className="block space-y-1">
                <span className="block text-xs font-extrabold text-[#0f172a] dark:text-[#f8fafc]">
                  Tên hồ sơ Form
                </span>
                <input
                  type="text"
                  data-testid="gf-config-label-input"
                  value={label}
                  onChange={(e) => setLabel(e.target.value)}
                  disabled={busy}
                  placeholder="Biểu mẫu hành chính MindX"
                  className="w-full px-2.5 py-1.5 rounded-lg text-xs font-semibold bg-white text-[#0f172a] border-2 border-[#0f172a] dark:bg-[#0b1324] dark:text-[#f8fafc] dark:border-slate-500"
                />
              </label>

              <label className="block space-y-1">
                <span className="block text-xs font-extrabold text-[#0f172a] dark:text-[#f8fafc]">
                  Mã Form nhận diện
                </span>
                <input
                  type="text"
                  readOnly
                  value={profile?.formId || "(Chưa cấu hình URL)"}
                  className="w-full px-2.5 py-1.5 rounded-lg text-xs font-mono font-bold bg-slate-100 text-slate-700 border-2 border-slate-400 dark:bg-slate-900 dark:text-slate-300 dark:border-slate-600"
                />
              </label>
            </div>

            <div className="space-y-1">
              <span className="block text-xs font-extrabold text-[#0f172a] dark:text-[#f8fafc]">
                Liên kết Google Form (HTTPS `/viewform` hoặc link rút gọn `forms.gle`)
              </span>
              <div className="flex flex-wrap items-center gap-2">
                <input
                  type="url"
                  data-testid="gf-config-url-input"
                  value={formUrl}
                  onChange={(e) => setFormUrl(e.target.value)}
                  disabled={busy}
                  placeholder="https://docs.google.com/forms/d/e/.../viewform hoặc https://forms.gle/..."
                  title="Đổi liên kết sẽ tự tăng configVersion và hủy hiệu lực mọi bản duyệt cũ."
                  className="flex-1 min-w-0 w-full sm:w-auto sm:min-w-[200px] px-2.5 py-1.5 rounded-lg text-xs font-mono font-semibold bg-white text-[#0f172a] border-2 border-[#0f172a] dark:bg-[#0b1324] dark:text-[#f8fafc] dark:border-slate-500"
                />
                <button
                  type="button"
                  data-testid="gf-inspect-form-btn"
                  disabled={busy || !formUrl.trim()}
                  onClick={() => void handleInspectForm()}
                  title="Chỉ đọc cấu trúc câu hỏi & đáp án trên Google Form (không bấm gửi, hỗ trợ giải forms.gle)"
                  className="neo-btn-yellow mindx-dark-keep inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-black disabled:opacity-50 cursor-pointer shrink-0"
                >
                  {inspecting ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Search className="w-3.5 h-3.5" />
                  )}
                  Quét câu hỏi
                </button>
              </div>
              {urlChanged && (
                <span
                  data-testid="gf-config-url-change-warning"
                  className="inline-block text-[11px] font-extrabold text-amber-800 dark:text-amber-300"
                >
                  ⚠️ Đổi Link Form sẽ tăng configVersion và vô hiệu hóa bản duyệt cũ.
                </span>
              )}
              {/^https?:\/\/forms\.gle\//i.test(formUrl.trim()) && (
                <span className="inline-block text-[11px] font-extrabold text-sky-900 dark:text-sky-300">
                  💡 Link rút gọn `forms.gle`: hãy bấm &quot;Quét câu hỏi&quot; trước để tự giải sang link đầy đủ rồi bấm &quot;Lưu cấu hình&quot;.
                </span>
              )}
            </div>

            {inspectionResult && (
              <div
                data-testid="gf-inspected-questions-panel"
                className="rounded-xl border-2 border-[#0f172a] dark:border-slate-500 bg-sky-50 dark:bg-sky-950/40 p-3 space-y-2"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs font-black text-[#0f172a] dark:text-[#f8fafc] inline-flex items-center gap-1.5">
                    <CheckCircle2 className="w-3.5 h-3.5 text-emerald-700 dark:text-emerald-300" />
                    Câu hỏi đọc từ Form ({inspectionResult.questions.length})
                  </span>
                  <span className="text-[11px] font-bold text-slate-700 dark:text-slate-300">
                    Bấm &quot;Chọn dùng&quot; để nạp chính xác câu hỏi hành chính xuống bảng bên dưới
                  </span>
                </div>
                <div className="max-h-40 overflow-y-auto space-y-1.5 pr-0.5">
                  {inspectionResult.questions.map((q, idx) => (
                    <div
                      key={`${q.question}-${idx}`}
                      className="flex flex-wrap items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 bg-white dark:bg-[#141f38] border border-[#0f172a] dark:border-slate-600 text-xs"
                    >
                      <div className="flex flex-wrap items-center gap-1.5 min-w-0 flex-1">
                        <span className="font-bold text-[#0f172a] dark:text-[#f8fafc] break-words">
                          {q.question}
                        </span>
                        <span className="inline-flex px-1.5 py-0.5 rounded text-[10px] font-black bg-slate-200 text-[#0f172a] border border-slate-500 dark:bg-slate-800 dark:text-slate-100 dark:border-slate-500">
                          {q.fieldType}
                        </span>
                        {q.options.length > 0 && (
                          <span className="text-[10px] font-bold text-slate-700 dark:text-slate-300">
                            ({q.options.length} lựa chọn)
                          </span>
                        )}
                        {q.suggestedRole === "studentName" && (
                          <span className="inline-flex px-1.5 py-0.5 rounded text-[10px] font-black bg-emerald-100 text-emerald-900 border border-emerald-700 dark:bg-emerald-950 dark:text-emerald-200 dark:border-emerald-400">
                            Họ tên
                          </span>
                        )}
                        {q.suggestedRole === "classCode" && (
                          <span className="inline-flex px-1.5 py-0.5 rounded text-[10px] font-black bg-emerald-100 text-emerald-900 border border-emerald-700 dark:bg-emerald-950 dark:text-emerald-200 dark:border-emerald-400">
                            Mã lớp
                          </span>
                        )}
                        {q.suggestedRole === "campus" && (
                          <span className="inline-flex px-1.5 py-0.5 rounded text-[10px] font-black bg-sky-100 text-sky-900 border border-sky-700 dark:bg-sky-950 dark:text-sky-200 dark:border-sky-400">
                            Cơ sở (auto)
                          </span>
                        )}
                      </div>
                      {q.supported &&
                        q.suggestedRole !== "studentName" &&
                        q.suggestedRole !== "classCode" && (
                          <button
                            type="button"
                            data-testid={`gf-pick-inspected-${idx}`}
                            onClick={() => handlePickInspectedQuestion(q)}
                            className="neo-btn-blue px-2 py-0.5 rounded-md text-[11px] font-black cursor-pointer shrink-0"
                          >
                            Chọn dùng
                          </button>
                        )}
                    </div>
                  ))}
                </div>
              </div>
            )}

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <label className="block space-y-1">
                <span className="block text-xs font-extrabold text-[#0f172a] dark:text-[#f8fafc]">
                  Câu hỏi Họ tên học viên
                </span>
                <input
                  type="text"
                  data-testid="gf-config-student-q-input"
                  value={studentNameQuestion}
                  onChange={(e) => setStudentNameQuestion(e.target.value)}
                  disabled={busy}
                  placeholder={GOOGLE_FORM_DEFAULT_STUDENT_NAME_QUESTION}
                  className="w-full px-2.5 py-1.5 rounded-lg text-xs font-semibold bg-white text-[#0f172a] border-2 border-[#0f172a] dark:bg-[#0b1324] dark:text-[#f8fafc] dark:border-slate-500"
                />
              </label>

              <label className="block space-y-1">
                <span className="block text-xs font-extrabold text-[#0f172a] dark:text-[#f8fafc]">
                  Câu hỏi Mã lớp
                </span>
                <input
                  type="text"
                  data-testid="gf-config-class-q-input"
                  value={classCodeQuestion}
                  onChange={(e) => setClassCodeQuestion(e.target.value)}
                  disabled={busy}
                  placeholder={GOOGLE_FORM_DEFAULT_CLASS_CODE_QUESTION}
                  className="w-full px-2.5 py-1.5 rounded-lg text-xs font-semibold bg-white text-[#0f172a] border-2 border-[#0f172a] dark:bg-[#0b1324] dark:text-[#f8fafc] dark:border-slate-500"
                />
              </label>
            </div>

            <div className="space-y-1.5 pt-1">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-extrabold text-[#0f172a] dark:text-[#f8fafc]">
                  Ánh xạ Tiền tố Cơ sở (auto)
                </span>
                <button
                  type="button"
                  disabled={busy}
                  onClick={handleAddCampusRow}
                  className="neo-btn-neutral inline-flex items-center gap-1 px-2 py-1 rounded-lg text-[11px] font-extrabold cursor-pointer"
                >
                  <Plus className="w-3 h-3" /> Thêm cơ sở
                </button>
              </div>
              <div className="space-y-1.5">
                {campusRows.map((row) => (
                  <div key={row.rowKey} className="flex items-center gap-2">
                    <input
                      type="text"
                      value={row.prefix}
                      disabled={busy}
                      onChange={(e) =>
                        handleUpdateCampusRow(row.rowKey, "prefix", e.target.value)
                      }
                      placeholder="VT"
                      aria-label="Tiền tố mã lớp"
                      className="w-20 shrink-0 px-2 py-1.5 rounded-lg text-xs font-mono font-bold uppercase bg-white text-[#0f172a] border-2 border-[#0f172a] dark:bg-[#0b1324] dark:text-[#f8fafc] dark:border-slate-500"
                    />
                    <input
                      type="text"
                      value={row.campusName}
                      disabled={busy}
                      onChange={(e) =>
                        handleUpdateCampusRow(row.rowKey, "campusName", e.target.value)
                      }
                      placeholder="Vũng Tàu - 205A Lê Hồng Phong"
                      aria-label="Tên cơ sở trên Form"
                      className="flex-1 min-w-0 px-2.5 py-1.5 rounded-lg text-xs font-semibold bg-white text-[#0f172a] border-2 border-[#0f172a] dark:bg-[#0b1324] dark:text-[#f8fafc] dark:border-slate-500"
                    />
                    <button
                      type="button"
                      disabled={busy || campusRows.length <= 1}
                      onClick={() => handleRemoveCampusRow(row.rowKey)}
                      title="Xóa dòng ánh xạ cơ sở"
                      className="neo-btn-neutral px-2 py-1.5 rounded-lg text-xs font-bold disabled:opacity-40 cursor-pointer shrink-0"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                ))}
              </div>
            </div>

            <div className="flex justify-end pt-1">
              <button
                type="submit"
                disabled={busy}
                data-testid="gf-config-save-btn"
                className="neo-btn-blue inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg text-xs font-black disabled:opacity-50 cursor-pointer"
              >
                {savingProfile ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Save className="w-3.5 h-3.5" />
                )}
                Lưu cấu hình
              </button>
            </div>
          </form>

          <hr className="border-t-2 border-[#0f172a] dark:border-slate-600" />

          <div className="space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-xs sm:text-sm font-black text-[#0f172a] dark:text-[#f8fafc]">
                📋 Ánh xạ câu hỏi hành chính ({mappings.length})
              </h3>
            </div>

            {mappings.length === 0 ? (
              <div className="rounded-xl border-2 border-dashed border-slate-400 dark:border-slate-600 px-3 py-3 text-center text-xs font-bold text-slate-700 dark:text-slate-300">
                Chưa có câu hỏi bổ sung nào (chỉ điền Họ tên &amp; Mã lớp).
              </div>
            ) : (
              <div className="overflow-x-auto rounded-xl border-2 border-[#0f172a] dark:border-slate-600">
                <table className="w-full text-left border-collapse text-xs">
                  <thead className="mindx-thead">
                    <tr>
                      <th className="px-2.5 py-2 font-black">Câu hỏi trên Form</th>
                      <th className="px-2.5 py-2 font-black w-32">Loại</th>
                      <th className="px-2.5 py-2 font-black">Giá trị điền</th>
                      <th className="px-2.5 py-2 font-black w-14 text-center">Xóa</th>
                    </tr>
                  </thead>
                  <tbody>
                    {mappings.map((item) => (
                      <tr
                        key={item.id}
                        className="border-t border-slate-200 dark:border-slate-700 bg-white dark:bg-[#141f38]"
                      >
                        <td className="px-2.5 py-2 font-bold text-[#0f172a] dark:text-[#f8fafc]">
                          {item.question}
                        </td>
                        <td className="px-2.5 py-2">
                          <span className="inline-flex px-2 py-0.5 rounded text-[11px] font-black bg-slate-200 text-[#0f172a] border border-slate-500 dark:bg-slate-800 dark:text-slate-100 dark:border-slate-500">
                            {item.fieldType}
                          </span>
                        </td>
                        <td className="px-2.5 py-2 font-mono text-xs text-slate-800 dark:text-slate-200">
                          {item.value === "auto" ? (
                            <span className="inline-flex px-2 py-0.5 rounded text-[11px] font-black bg-sky-100 text-sky-900 border border-sky-700 dark:bg-sky-950 dark:text-sky-200 dark:border-sky-400">
                              auto (theo mã lớp)
                            </span>
                          ) : (
                            item.value
                          )}
                        </td>
                        <td className="px-2.5 py-2 text-center">
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => void handleDeleteMapping(item.id)}
                            title="Xóa ánh xạ câu hỏi này"
                            data-testid={`gf-delete-mapping-${item.id}`}
                            className="neo-btn-danger px-2 py-1 rounded-md text-[11px] font-black disabled:opacity-50 cursor-pointer"
                          >
                            {deletingMappingId === item.id ? (
                              <Loader2 className="w-3 h-3 animate-spin" />
                            ) : (
                              <Trash2 className="w-3 h-3" />
                            )}
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            <div className="grid grid-cols-1 sm:grid-cols-12 gap-2 pt-1">
              <input
                type="text"
                data-testid="gf-new-mapping-question"
                value={newQuestion}
                disabled={busy}
                onChange={(e) => {
                  setNewQuestion(e.target.value);
                  setSelectedQuestionOptions([]);
                }}
                placeholder="Tiêu đề câu hỏi hành chính..."
                className="sm:col-span-5 px-2.5 py-1.5 rounded-lg text-xs font-semibold bg-white text-[#0f172a] border-2 border-[#0f172a] dark:bg-[#0b1324] dark:text-[#f8fafc] dark:border-slate-500"
              />
              <select
                data-testid="gf-new-mapping-type"
                value={newFieldType}
                disabled={busy}
                onChange={(e) => setNewFieldType(e.target.value as GoogleFormFieldType)}
                className="sm:col-span-3 px-2 py-1.5 rounded-lg text-xs font-bold bg-white text-[#0f172a] border-2 border-[#0f172a] dark:bg-[#0b1324] dark:text-[#f8fafc] dark:border-slate-500"
              >
                {GOOGLE_FORM_FIELD_TYPES.map((ft) => (
                  <option key={ft} value={ft}>
                    {FIELD_TYPE_LABELS[ft]}
                  </option>
                ))}
              </select>
              <div className="sm:col-span-4 flex items-center gap-1.5">
                {selectedQuestionOptions.length > 0 && newFieldType !== "text" ? (
                  <select
                    data-testid="gf-new-mapping-value"
                    value={newValue}
                    disabled={busy}
                    onChange={(e) => setNewValue(e.target.value)}
                    aria-label="Chọn giá trị từ Form"
                    className="flex-1 min-w-0 px-2.5 py-1.5 rounded-lg text-xs font-semibold bg-white text-[#0f172a] border-2 border-[#0f172a] dark:bg-[#0b1324] dark:text-[#f8fafc] dark:border-slate-500"
                  >
                    <option value="">-- Chọn đáp án trên Form --</option>
                    <option value="auto">auto (tự theo mã lớp)</option>
                    {selectedQuestionOptions.map((opt) => (
                      <option key={opt} value={opt}>
                        {opt}
                      </option>
                    ))}
                  </select>
                ) : (
                  <input
                    type="text"
                    data-testid="gf-new-mapping-value"
                    value={newValue}
                    disabled={busy}
                    onChange={(e) => setNewValue(e.target.value)}
                    placeholder="Giá trị hoặc 'auto'"
                    className="flex-1 min-w-0 px-2.5 py-1.5 rounded-lg text-xs font-semibold bg-white text-[#0f172a] border-2 border-[#0f172a] dark:bg-[#0b1324] dark:text-[#f8fafc] dark:border-slate-500"
                  />
                )}
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => setNewValue("auto")}
                  title="Điền tự động cơ sở theo tiền tố mã lớp"
                  className="neo-btn-neutral px-2 py-1.5 rounded-lg text-[11px] font-black cursor-pointer shrink-0"
                >
                  auto
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleAddMapping()}
                  data-testid="gf-add-mapping-btn"
                  className="neo-btn-emerald inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-black disabled:opacity-50 cursor-pointer shrink-0"
                >
                  {addingMapping ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Plus className="w-3.5 h-3.5" />
                  )}
                  Thêm
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
