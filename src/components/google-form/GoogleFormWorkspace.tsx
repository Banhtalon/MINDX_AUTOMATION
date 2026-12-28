"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  History,
  ImageIcon,
  Loader2,
  Lock,
  Plus,
  RefreshCw,
  Search,
  Send,
  Settings,
  ShieldAlert,
  Trash2,
  X,
  Zap,
} from "lucide-react";
import {
  MAX_GOOGLE_FORM_STUDENTS_PER_BATCH,
  type GoogleFormBatchDto,
  type GoogleFormExecutionMode,
  type GoogleFormMappingDto,
  type GoogleFormObligationResolution,
  type GoogleFormOverlapConflict,
  type GoogleFormProfileDto,
  type GoogleFormReconcileStatus,
  type GoogleFormRosterStudent,
  type GoogleFormSubmissionDto,
  type GoogleFormSuggestedClassDto,
  type GoogleFormTeacherClassGroupDto,
} from "@/lib/google-form/types";
import { EvidencePreviewModal } from "./EvidencePreviewModal";
import { MappingConfigModal } from "./MappingConfigModal";
import { QuickClassForm } from "./QuickClassForm";
import { currentFormWeek, ZALO_SURVEY_KEY } from "@/lib/google-form/quick-form";

export interface GoogleFormWorkspaceProps {
  initialStudents?: GoogleFormRosterStudent[];
  initialOpenConfigModal?: boolean;
  initialHistoryOpen?: boolean;
  initialEvidenceSubmission?: GoogleFormSubmissionDto | null;
}

interface RosterRowItem extends GoogleFormRosterStudent {
  rowId: string;
  unverifiedManual?: boolean;
}

interface ClassFetchSummary {
  classCode: string;
  lmsClassId?: string;
  activeStudentsCount?: number;
  totalStudentsInLms?: number;
  activeCount?: number;
  totalCount?: number;
  message?: string;
}

function isSameObligationResolution(
  a?: GoogleFormObligationResolution,
  b?: GoogleFormObligationResolution
): boolean {
  if (!a || !b) return false;
  const aClasses = [...(a.actualClassIds || [])].sort().join("|");
  const bClasses = [...(b.actualClassIds || [])].sort().join("|");
  return (
    a.lmsStudentId === b.lmsStudentId &&
    a.resolutionKind === b.resolutionKind &&
    (a.obligationClassId || "") === (b.obligationClassId || "") &&
    aClasses === bClasses
  );
}

interface SimulatePreviewRow {
  index: number;
  lmsStudentId: string;
  studentName: string;
  actualClassId: string;
  actualClassCode: string;
  obligationClassId: string;
  campusValue?: string;
  answers?: Record<string, string>;
  blocked?: boolean;
  conflictKinds?: string[];
  message?: string;
}

interface SuggestedClassItem {
  classCode: string;
  label: string;
  isSubstitute?: boolean;
  isMakeup?: boolean;
}

function extractSafeFailedSubmissionsFromBatch(
  submissions: GoogleFormSubmissionDto[]
): {
  failedRows: GoogleFormSubmissionDto[];
  unknownCount: number;
  successCount: number;
} {
  if (!Array.isArray(submissions) || submissions.length === 0) {
    return { failedRows: [], unknownCount: 0, successCount: 0 };
  }
  const unsafeKeys = new Set<string>();
  let unknownCount = 0;
  let successCount = 0;

  const makeActualKey = (sub: GoogleFormSubmissionDto): string =>
    `act::${String(sub.lmsStudentId || "").trim().toLowerCase()}::${String(
      sub.actualClassId || sub.actualClassCode || ""
    )
      .trim()
      .toLowerCase()}`;

  const makeObligationKey = (sub: GoogleFormSubmissionDto): string =>
    `obl::${String(sub.lmsStudentId || "").trim().toLowerCase()}::${String(
      sub.obligationClassId || sub.actualClassId || sub.actualClassCode || ""
    )
      .trim()
      .toLowerCase()}`;

  for (const sub of submissions) {
    const st = String(sub.status || "").toUpperCase();
    if (st === "UNKNOWN") unknownCount += 1;
    else if (st === "SUCCESS" || st === "DRY_RUN_OK" || st === "SIMULATED") {
      successCount += 1;
    }
    if (st !== "FAILED") {
      unsafeKeys.add(makeActualKey(sub));
      unsafeKeys.add(makeObligationKey(sub));
    }
  }

  const failedRows: GoogleFormSubmissionDto[] = [];
  const seen = new Set<string>();
  for (const sub of submissions) {
    if (String(sub.status || "").toUpperCase() !== "FAILED") continue;
    if (!sub.lmsStudentId?.trim() || !sub.actualClassId?.trim()) continue;
    const actKey = makeActualKey(sub);
    const oblKey = makeObligationKey(sub);
    if (
      unsafeKeys.has(actKey) ||
      unsafeKeys.has(oblKey) ||
      seen.has(actKey) ||
      seen.has(oblKey)
    ) {
      continue;
    }
    seen.add(actKey);
    seen.add(oblKey);
    failedRows.push(sub);
  }
  return { failedRows, unknownCount, successCount };
}

type OutboundGuardStatusCode =
  | "MISSING"
  | "LOCKED"
  | "CORRUPT"
  | "WATERMARK_LAG"
  | "INVALID_DB_WATERMARKS"
  | "ALLOWED";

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

function createClientUuid(): string {
  try {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      return crypto.randomUUID();
    }
  } catch {
    // fallback below
  }
  return `gf-${Date.now()}-${Math.random().toString(36).slice(2, 11)}`;
}

function getOrCreatePersistedIdempotencyKey(scopeKey: string): string {
  const storageKey = `mindx_gf_idem:${scopeKey}`;
  try {
    const existing = window.localStorage.getItem(storageKey);
    if (existing && existing.trim().length >= 8) {
      return existing.trim();
    }
    const created = createClientUuid();
    window.localStorage.setItem(storageKey, created);
    return created;
  } catch {
    return createClientUuid();
  }
}

function clearPersistedIdempotencyKey(scopeKey: string): void {
  try {
    window.localStorage.removeItem(`mindx_gf_idem:${scopeKey}`);
  } catch {
    // ignore storage errors
  }
}

function normalizeSuggestedClasses(
  raw: unknown,
  rawDetails?: unknown
): SuggestedClassItem[] {
  const detailsByCode = new Map<string, GoogleFormSuggestedClassDto>();
  if (Array.isArray(rawDetails)) {
    for (const item of rawDetails) {
      if (!isPlainObject(item)) continue;
      const code = String(item.classCode || "").trim().toUpperCase();
      if (!code) continue;
      detailsByCode.set(code, item as unknown as GoogleFormSuggestedClassDto);
    }
  }
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const list: SuggestedClassItem[] = [];
  for (const item of raw) {
    let classCode = "";
    if (typeof item === "string") {
      classCode = item.trim().toUpperCase();
    } else if (isPlainObject(item)) {
      classCode = String(item.classCode || item.code || item.name || "")
        .trim()
        .toUpperCase();
    }
    if (!classCode || seen.has(classCode)) continue;
    seen.add(classCode);
    const detail = detailsByCode.get(classCode);
    const isSubstitute = Boolean(detail?.isSubstitute);
    const isMakeup = Boolean(detail?.isMakeup || classCode.endsWith("-HB"));
    const suffix = isSubstitute ? " · Dạy thay" : "";
    list.push({
      classCode,
      label: `${classCode}${suffix}`,
      isSubstitute,
      isMakeup,
    });
  }
  return list;
}

function parseClassCodesText(raw: string): string[] {
  const tokens = raw
    .split(/[\s,;]+/)
    .map((s) => s.trim().toUpperCase())
    .filter(Boolean);
  return Array.from(new Set(tokens));
}

function isCrossClassConflictKind(kind: string): boolean {
  return (
    kind === "SAME_STUDENT_MULTI_CLASS" || kind === "CROSS_CLASS_OBLIGATION_OVERLAP"
  );
}

function isHomonymConflictKind(kind: string): boolean {
  return kind === "SAME_NAME_DIFFERENT_STUDENT" || kind === "HOMONYM_DIFFERENT_IDS";
}

function isAlreadyLockedConflictKind(kind: string): boolean {
  return (
    kind === "ALREADY_LOCKED_SUBMISSION" || kind === "ALREADY_SUBMITTED_OR_LOCKED"
  );
}

function formatConflictKindBadge(kind: string): string {
  if (isCrossClassConflictKind(kind)) return "Trùng HV đa lớp";
  if (isHomonymConflictKind(kind)) return "Trùng tên khác ID";
  if (isAlreadyLockedConflictKind(kind)) return "Đã nộp / Đang khóa";
  if (kind === "DUPLICATE_OBLIGATION_IN_BATCH") return "Trùng nghĩa vụ lô";
  if (kind === "UNVERIFIED_IDENTITY") return "Chưa xác minh ID";
  return kind;
}

function formatModeLabel(mode: GoogleFormExecutionMode): string {
  if (mode === "local_simulation") return "Mô phỏng";
  if (mode === "form_dry_run") return "Thử Form";
  return "Production";
}

function formatSubmissionStatusMeta(status: string): {
  label: string;
  pillClass: string;
} {
  const code = String(status || "").toUpperCase();
  if (code === "SUCCESS") {
    return {
      label: "✅ Thành công",
      pillClass:
        "bg-emerald-100 text-emerald-900 border-emerald-700 dark:bg-emerald-950 dark:text-emerald-200 dark:border-emerald-400",
    };
  }
  if (code === "SIMULATED" || code === "SIMULATED_OK") {
    return {
      label: "🧪 Mô phỏng OK",
      pillClass:
        "bg-sky-100 text-sky-900 border-sky-700 dark:bg-sky-950 dark:text-sky-200 dark:border-sky-400",
    };
  }
  if (code === "DRY_RUN_OK") {
    return {
      label: "🔎 Thử Form OK",
      pillClass:
        "bg-sky-100 text-sky-900 border-sky-700 dark:bg-sky-950 dark:text-sky-200 dark:border-sky-400",
    };
  }
  if (code === "SUBMITTING" || code === "PENDING") {
    return {
      label: code === "SUBMITTING" ? "⏳ Đang gửi" : "🕒 Chờ gửi",
      pillClass:
        "bg-amber-100 text-amber-900 border-amber-700 dark:bg-amber-950 dark:text-amber-200 dark:border-amber-400",
    };
  }
  if (code === "UNKNOWN") {
    return {
      label: "❓ Chưa rõ (Khóa)",
      pillClass:
        "bg-rose-100 text-rose-900 border-rose-700 dark:bg-rose-950 dark:text-rose-200 dark:border-rose-400",
    };
  }
  if (code === "CANCELLED_NOT_STARTED") {
    return {
      label: "↩️ Đã hủy (chưa gửi)",
      pillClass:
        "bg-slate-200 text-slate-900 border-slate-600 dark:bg-slate-800 dark:text-slate-100 dark:border-slate-500",
    };
  }
  return {
    label: `❌ ${code || "FAILED"}`,
    pillClass:
      "bg-rose-100 text-rose-900 border-rose-700 dark:bg-rose-950 dark:text-rose-200 dark:border-rose-400",
  };
}

function formatShortTimestamp(iso?: string | null): string {
  if (!iso) return "—";
  try {
    const dt = new Date(iso);
    if (Number.isNaN(dt.getTime())) return iso.slice(0, 16);
    return new Intl.DateTimeFormat("vi-VN", {
      timeZone: "Asia/Ho_Chi_Minh",
      day: "2-digit",
      month: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).format(dt);
  } catch {
    return String(iso).slice(0, 16);
  }
}

function toRosterRows(list?: GoogleFormRosterStudent[]): RosterRowItem[] {
  if (!Array.isArray(list)) return [];
  return list.map((item, idx) => ({
    ...item,
    rowId: `${item.lmsStudentId || "manual"}-${item.actualClassId || "cls"}-${idx}`,
    unverifiedManual: !item.lmsStudentId || !item.actualClassId,
  }));
}

export function GoogleFormWorkspace({
  initialStudents,
  initialOpenConfigModal = false,
  initialHistoryOpen = false,
  initialEvidenceSubmission = null,
}: GoogleFormWorkspaceProps) {
  const [advanced, setAdvanced] = useState(Boolean(
    initialStudents || initialOpenConfigModal || initialHistoryOpen || initialEvidenceSubmission
  ));
  const [configLoaded, setConfigLoaded] = useState(false);
  const [executionMode, setExecutionMode] =
    useState<GoogleFormExecutionMode>("local_simulation");
  const [periodKey, setPeriodKey] = useState<string>(() =>
    currentFormWeek()
  );

  // Config & Outbound Guard state
  const [profile, setProfile] = useState<GoogleFormProfileDto | null>(null);
  const [profiles, setProfiles] = useState<GoogleFormProfileDto[]>([]);
  const [mappings, setMappings] = useState<GoogleFormMappingDto[]>([]);
  const [suggestedClasses, setSuggestedClasses] = useState<SuggestedClassItem[]>([]);
  const [teacherClassGroups, setTeacherClassGroups] = useState<
    GoogleFormTeacherClassGroupDto[]
  >([]);
  const [selectedAdminTeacher, setSelectedAdminTeacher] = useState("");
  const [outboundGuardStatus, setOutboundGuardStatus] =
    useState<OutboundGuardStatusCode>("ALLOWED");
  const [outboundGuardLocked, setOutboundGuardLocked] = useState(false);
  const [outboundGuardReason, setOutboundGuardReason] = useState<string | null>(null);
  const [guardNote, setGuardNote] = useState("");
  const [guardBusy, setGuardBusy] = useState(false);

  // LMS Roster Fetch state (default TEACHER so teachers fetch their own classes immediately)
  const [classCodesInput, setClassCodesInput] = useState("");
  const [lmsRole, setLmsRole] = useState<"ADMIN" | "TEACHER">("TEACHER");
  const [fetchingLms, setFetchingLms] = useState(false);
  const [classSummaries, setClassSummaries] = useState<ClassFetchSummary[]>([]);
  const didAutoFillClassesRef = useRef(false);

  // Main Roster Table & Conflict / Simulation state
  const [rows, setRows] = useState<RosterRowItem[]>(() =>
    toRosterRows(initialStudents)
  );
  const [searchQuery, setSearchQuery] = useState("");
  const [conflicts, setConflicts] = useState<GoogleFormOverlapConflict[]>([]);
  const [obligationResolutions, setObligationResolutions] = useState<
    Record<string, GoogleFormObligationResolution>
  >({});
  const [evaluatedResolutions, setEvaluatedResolutions] = useState<
    Record<string, GoogleFormObligationResolution>
  >({});

  // Approval & Submission state
  const [simulating, setSimulating] = useState(false);
  const [canApprove, setCanApprove] = useState(false);
  const [approvedSnapshotHash, setApprovedSnapshotHash] = useState<string | null>(null);
  const [previewByIndex, setPreviewByIndex] = useState<
    Record<number, SimulatePreviewRow>
  >({});
  const [productionConfirmed, setProductionConfirmed] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [activeBatch, setActiveBatch] = useState<GoogleFormBatchDto | null>(null);
  const [activeBatchSubmissions, setActiveBatchSubmissions] = useState<
    GoogleFormSubmissionDto[]
  >([]);
  const [pollError, setPollError] = useState<string | null>(null);

  // History & UNKNOWN Reconciliation state
  const [historyOpen, setHistoryOpen] = useState(initialHistoryOpen);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historySubmissions, setHistorySubmissions] = useState<
    GoogleFormSubmissionDto[]
  >([]);
  const [unresolvedUnknowns, setUnresolvedUnknowns] = useState<
    GoogleFormSubmissionDto[]
  >([]);
  const [reconcileNotes, setReconcileNotes] = useState<Record<string, string>>({});
  const [reconcilingUuid, setReconcilingUuid] = useState<string | null>(null);
  const [hidingHistory, setHidingHistory] = useState(false);

  // Reversible cache of rows deduplicated when teacher picks SHARED_MAKEUP_OBLIGATION
  const [prunedSharedRows, setPrunedSharedRows] = useState<
    Record<string, RosterRowItem[]>
  >({});

  // Modals & notifications
  const [configModalOpen, setConfigModalOpen] = useState(initialOpenConfigModal);
  const [evidenceSubmission, setEvidenceSubmission] =
    useState<GoogleFormSubmissionDto | null>(initialEvidenceSubmission);
  const [bannerError, setBannerError] = useState<string | null>(null);
  const [bannerSuccess, setBannerSuccess] = useState<string | null>(null);

  const pollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const unmountedRef = useRef(false);
  const pollGenRef = useRef(0);
  const activeBatchRef = useRef<GoogleFormBatchDto | null>(null);
  const activePollBatchIdRef = useRef<string | null>(null);
  const restoringBatchIdRef = useRef<string | null>(null);
  const pollErrorRef = useRef<string | null>(null);
  const pollBatchStatusRef = useRef<
    ((batchId: string, idemScopeKey?: string) => void) | null
  >(null);
  const loadHistoryRef = useRef<(() => Promise<void>) | null>(null);

  const MAX_POLL_TRANSIENT_RETRIES = 10;

  useEffect(() => {
    activeBatchRef.current = activeBatch;
  }, [activeBatch]);

  useEffect(() => {
    pollErrorRef.current = pollError;
  }, [pollError]);

  const invalidateApproval = useCallback(() => {
    setApprovedSnapshotHash(null);
    setCanApprove(false);
    setProductionConfirmed(false);
  }, []);

  useEffect(() => {
    if (!historyOpen) return;
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape" && !evidenceSubmission) {
        setHistoryOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [historyOpen, evidenceSubmission]);

  const loadConfig = useCallback(async () => {
    try {
      const res = await fetch("/api/google-form/config", { cache: "no-store" });
      const { ok, data } = await readApiJson(res);
      if (!ok) return;
      if (isPlainObject(data.profile)) {
        setProfile(data.profile as unknown as GoogleFormProfileDto);
      }
      if (Array.isArray(data.profiles)) {
        setProfiles(data.profiles as GoogleFormProfileDto[]);
      }
      if (Array.isArray(data.mappings)) {
        setMappings(data.mappings as GoogleFormMappingDto[]);
      }
      const nextSuggested = normalizeSuggestedClasses(
        data.suggestedClasses,
        data.suggestedClassDetails
      );
      setSuggestedClasses(nextSuggested);
      if (Array.isArray(data.teacherClassGroups)) {
        setTeacherClassGroups(
          data.teacherClassGroups as GoogleFormTeacherClassGroupDto[]
        );
      }
      if (
        !didAutoFillClassesRef.current &&
        (!initialStudents || initialStudents.length === 0) &&
        nextSuggested.length > 0
      ) {
        didAutoFillClassesRef.current = true;
        setClassCodesInput((prev) =>
          prev.trim()
            ? prev
            : nextSuggested
                .slice(0, 30)
                .map((c) => c.classCode)
                .join(", ")
        );
      }
      const guardSt = String(data.outboundGuardStatus || "ALLOWED").toUpperCase();
      setOutboundGuardStatus(guardSt as OutboundGuardStatusCode);
      setOutboundGuardLocked(Boolean(data.outboundGuardLocked));
      setOutboundGuardReason(
        typeof data.outboundGuardReason === "string" ? data.outboundGuardReason : null
      );
    } catch {
      // keep empty graceful state when offline/isolated
    } finally {
      setConfigLoaded(true);
    }
  }, [initialStudents]);

  const loadHistory = useCallback(async () => {
    setHistoryLoading(true);
    try {
      const res = await fetch("/api/google-form/history?limit=120", {
        cache: "no-store",
      });
      if (unmountedRef.current) return;
      const { ok, data } = await readApiJson(res);
      if (unmountedRef.current || !ok) return;
      if (Array.isArray(data.submissions)) {
        setHistorySubmissions(data.submissions as GoogleFormSubmissionDto[]);
      }
      if (Array.isArray(data.unresolvedUnknowns)) {
        setUnresolvedUnknowns(data.unresolvedUnknowns as GoogleFormSubmissionDto[]);
      }
      if (Array.isArray(data.batches)) {
        const runningBatch = (data.batches as GoogleFormBatchDto[]).find(
          (b) => b && (b.status === "APPROVED" || b.status === "RUNNING")
        );
        const needsRestore =
          Boolean(runningBatch) &&
          restoringBatchIdRef.current !== runningBatch!.batchId &&
          (activeBatchRef.current?.batchId !== runningBatch!.batchId ||
            (activePollBatchIdRef.current !== runningBatch!.batchId &&
              !pollErrorRef.current));
        if (runningBatch && needsRestore && !unmountedRef.current) {
          restoringBatchIdRef.current = runningBatch.batchId;
          activeBatchRef.current = runningBatch;
          pollErrorRef.current = null;
          setPollError(null);
          setActiveBatch(runningBatch);
          try {
            const subRes = await fetch(
              `/api/google-form/submit?batchId=${encodeURIComponent(runningBatch.batchId)}`,
              { cache: "no-store" }
            );
            if (unmountedRef.current) return;
            const subJson = await readApiJson(subRes);
            if (unmountedRef.current) return;
            if (subJson.ok) {
              if (isPlainObject(subJson.data.batch)) {
                const latestBatch = subJson.data
                  .batch as unknown as GoogleFormBatchDto;
                activeBatchRef.current = latestBatch;
                setActiveBatch(latestBatch);
              }
              if (Array.isArray(subJson.data.submissions)) {
                setActiveBatchSubmissions(
                  subJson.data.submissions as GoogleFormSubmissionDto[]
                );
              }
            }
          } catch {
            // pollBatchStatus below will retry and surface any terminal error
          } finally {
            if (restoringBatchIdRef.current === runningBatch.batchId) {
              restoringBatchIdRef.current = null;
            }
          }
          if (unmountedRef.current) return;
          const restoredStatus =
            activeBatchRef.current?.status ?? runningBatch.status;
          if (restoredStatus === "APPROVED" || restoredStatus === "RUNNING") {
            pollBatchStatusRef.current?.(runningBatch.batchId);
          }
        }
      }
    } catch {
      // ignore transient network errors
    } finally {
      if (!unmountedRef.current) {
        setHistoryLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    loadHistoryRef.current = loadHistory;
  }, [loadHistory]);

  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      pollGenRef.current += 1;
      activePollBatchIdRef.current = null;
      restoringBatchIdRef.current = null;
      if (pollTimerRef.current) {
        clearTimeout(pollTimerRef.current);
        pollTimerRef.current = null;
      }
    };
  }, []);

  // Poll active batch until terminal
  const pollBatchStatus = useCallback(
    (batchId: string, idemScopeKey?: string) => {
      if (unmountedRef.current) return;
      pollErrorRef.current = null;
      setPollError(null);
      if (pollTimerRef.current) {
        clearTimeout(pollTimerRef.current);
        pollTimerRef.current = null;
      }
      activePollBatchIdRef.current = batchId;
      const pollGen = ++pollGenRef.current;

      const scheduleNext = (consecutiveErrors: number) => {
        if (unmountedRef.current || pollGenRef.current !== pollGen) return;
        pollTimerRef.current = setTimeout(async () => {
          if (unmountedRef.current || pollGenRef.current !== pollGen) return;
          try {
            const res = await fetch(
              `/api/google-form/submit?batchId=${encodeURIComponent(batchId)}`,
              { cache: "no-store" }
            );
            if (unmountedRef.current || pollGenRef.current !== pollGen) return;
            const { ok, status, data } = await readApiJson(res);
            if (unmountedRef.current || pollGenRef.current !== pollGen) return;
            if (!ok || !isPlainObject(data.batch)) {
              if (status >= 500) {
                const nextErrors = consecutiveErrors + 1;
                if (nextErrors >= MAX_POLL_TRANSIENT_RETRIES) {
                  activePollBatchIdRef.current = null;
                  const msg =
                    "Mất kết nối theo dõi tiến độ sau nhiều lần thử lại. Vui lòng mở Lịch sử để kiểm tra kết quả thực tế.";
                  pollErrorRef.current = msg;
                  setPollError(msg);
                  setBannerError(msg);
                  return;
                }
                scheduleNext(nextErrors);
              } else {
                activePollBatchIdRef.current = null;
                const msg =
                  typeof data.error === "string" && data.error.trim()
                    ? data.error.trim()
                    : "Không tìm thấy đợt nộp. Kiểm tra lịch sử.";
                pollErrorRef.current = msg;
                setPollError(msg);
                setBannerError(msg);
              }
              return;
            }
            pollErrorRef.current = null;
            setPollError(null);
            const nextBatch = data.batch as unknown as GoogleFormBatchDto;
            activeBatchRef.current = nextBatch;
            setActiveBatch(nextBatch);
            if (Array.isArray(data.submissions)) {
              setActiveBatchSubmissions(
                data.submissions as GoogleFormSubmissionDto[]
              );
            }
            if (
              nextBatch.status === "APPROVED" ||
              nextBatch.status === "RUNNING"
            ) {
              scheduleNext(0);
            } else {
              activePollBatchIdRef.current = null;
              if (idemScopeKey) {
                clearPersistedIdempotencyKey(idemScopeKey);
              }
              void loadHistoryRef.current?.();
              void loadConfig();
            }
          } catch {
            if (unmountedRef.current || pollGenRef.current !== pollGen) return;
            const nextErrors = consecutiveErrors + 1;
            if (nextErrors >= MAX_POLL_TRANSIENT_RETRIES) {
              activePollBatchIdRef.current = null;
              const msg =
                "Mất kết nối theo dõi tiến độ sau nhiều lần thử lại. Vui lòng mở Lịch sử để kiểm tra kết quả thực tế.";
              pollErrorRef.current = msg;
              setPollError(msg);
              setBannerError(msg);
              return;
            }
            scheduleNext(nextErrors);
          }
        }, 1500);
      };

      scheduleNext(0);
    },
    [loadConfig]
  );

  useEffect(() => {
    pollBatchStatusRef.current = pollBatchStatus;
  }, [pollBatchStatus]);

  useEffect(() => {
    void loadConfig();
    void loadHistory();
  }, [loadConfig, loadHistory]);

  // Derived conflict metrics (server `c.resolved` remains authoritative; local edits show pendingReSimulate until `/simulate` confirms)
  const effectiveConflicts = useMemo(() => {
    return conflicts.map((c) => {
      if (isCrossClassConflictKind(c.kind) && c.lmsStudentId) {
        const localRes = obligationResolutions[c.lmsStudentId];
        if (localRes) {
          const evaluatedRes = evaluatedResolutions[c.lmsStudentId];
          const evaluatedByServer = isSameObligationResolution(
            localRes,
            evaluatedRes
          );
          return {
            ...c,
            resolved: evaluatedByServer ? Boolean(c.resolved) : false,
            pendingReSimulate: !evaluatedByServer,
            resolutionKind: localRes.resolutionKind,
            resolvedObligationClassId: localRes.obligationClassId,
          };
        }
      }
      return {
        ...c,
        pendingReSimulate: false,
      };
    });
  }, [conflicts, obligationResolutions, evaluatedResolutions]);

  const unresolvedBlockingConflicts = useMemo(
    () =>
      effectiveConflicts.filter(
        (c) => c.severity === "BLOCKING" && !c.resolved
      ),
    [effectiveConflicts]
  );

  const lockedRowIndexes = useMemo(() => {
    const locked = new Set<number>();
    const blockedStudentIds = new Set<string>();
    const blockedNames = new Set<string>();
    for (const c of unresolvedBlockingConflicts) {
      if (c.lmsStudentId) blockedStudentIds.add(c.lmsStudentId);
      if (Array.isArray(c.lmsStudentIds)) {
        for (const id of c.lmsStudentIds) blockedStudentIds.add(id);
      }
      if (isHomonymConflictKind(c.kind) && c.studentName) {
        blockedNames.add(c.studentName.trim().toLowerCase());
      }
    }
    rows.forEach((row, idx) => {
      if (row.unverifiedManual || !row.lmsStudentId || !row.actualClassId) {
        locked.add(idx);
      } else if (blockedStudentIds.has(row.lmsStudentId)) {
        locked.add(idx);
      } else if (blockedNames.has(row.studentName.trim().toLowerCase())) {
        locked.add(idx);
      } else if (previewByIndex[idx]?.blocked) {
        locked.add(idx);
      }
    });
    return locked;
  }, [rows, unresolvedBlockingConflicts, previewByIndex]);

  const unverifiedRowCount = useMemo(
    () =>
      rows.filter((r) => r.unverifiedManual || !r.lmsStudentId || !r.actualClassId)
        .length,
    [rows]
  );

  const filteredRowEntries = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return rows
      .map((row, idx) => ({ row, idx }))
      .filter(({ row }) => {
        if (!q) return true;
        return (
          row.studentName.toLowerCase().includes(q) ||
          row.actualClassCode.toLowerCase().includes(q) ||
          row.lmsStudentId.toLowerCase().includes(q)
        );
      });
  }, [rows, searchQuery]);

  // Handlers
  const handleSelectMode = (nextMode: GoogleFormExecutionMode) => {
    if (nextMode === executionMode) return;
    setExecutionMode(nextMode);
    invalidateApproval();
    setBannerError(null);
  };

  const handleToggleSuggestedClass = (classCode: string) => {
    const current = parseClassCodesText(classCodesInput);
    const exists = current.includes(classCode);
    const next = exists
      ? current.filter((c) => c !== classCode)
      : [...current, classCode];
    setClassCodesInput(next.join(", "));
  };

  const handleSelectAllMyClasses = () => {
    if (suggestedClasses.length === 0) return;
    setLmsRole("TEACHER");
    setSelectedAdminTeacher("");
    setClassCodesInput(
      suggestedClasses
        .slice(0, 30)
        .map((c) => c.classCode)
        .join(", ")
    );
  };

  const handleClearClassCodes = () => {
    setSelectedAdminTeacher("");
    setClassCodesInput("");
  };

  const handleSelectAdminTeacherGroup = (teacherName: string) => {
    setSelectedAdminTeacher(teacherName);
    if (!teacherName) return;
    const matched = teacherClassGroups.find((g) => g.teacherName === teacherName);
    if (matched && matched.classCodes.length > 0) {
      setClassCodesInput(matched.classCodes.join(", "));
    }
  };

  const activeBatchRetrySummary = useMemo(
    () => extractSafeFailedSubmissionsFromBatch(activeBatchSubmissions),
    [activeBatchSubmissions]
  );

  const handleLoadFailedStudentsFromBatch = () => {
    const { failedRows, unknownCount } = activeBatchRetrySummary;
    if (failedRows.length === 0) return;
    const retryStudents: GoogleFormRosterStudent[] = failedRows.map((sub) => ({
      lmsStudentId: sub.lmsStudentId,
      studentName: sub.studentName,
      actualClassId: sub.actualClassId,
      actualClassCode: sub.actualClassCode,
      obligationClassId: sub.obligationClassId || sub.actualClassId,
      activeInClass: true,
      isMakeupClass: sub.actualClassCode.endsWith("-HB"),
    }));
    setRows(toRosterRows(retryStudents));
    setConflicts([]);
    setObligationResolutions({});
    setEvaluatedResolutions({});
    setPrunedSharedRows({});
    setPreviewByIndex({});
    invalidateApproval();
    setBannerError(null);
    setBannerSuccess(
      `Đã nạp lại ${retryStudents.length} học viên lỗi an toàn vào bảng duyệt${
        unknownCount > 0
          ? ` (đã loại trừ ${unknownCount} dòng UNKNOWN cần đối chiếu thủ công)`
          : ""
      }. Hãy bấm 'Chạy Mô phỏng & Duyệt' trước khi gửi lại.`
    );
  };

  const handleFetchLmsStudents = async (ev?: React.FormEvent) => {
    ev?.preventDefault();
    if (fetchingLms) return;
    const classCodes = parseClassCodesText(classCodesInput);
    if (classCodes.length === 0) {
      setBannerError("Vui lòng nhập hoặc chọn ít nhất 1 mã lớp LMS.");
      return;
    }

    setBannerError(null);
    setBannerSuccess(null);
    setFetchingLms(true);
    try {
      const res = await fetch("/api/google-form/fetch-lms-students", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          classCodes,
          role: lmsRole,
          formId: profile?.formId || undefined,
          periodKey: periodKey.trim() || undefined,
        }),
      });
      const { ok, status, data } = await readApiJson(res);
      if (!ok) {
        setBannerError(
          String(
            data.error ||
              data.message ||
              `Không thể lấy danh sách học viên LMS (HTTP ${status}).`
          )
        );
        return;
      }

      const fetchedStudents = Array.isArray(data.students)
        ? (data.students as GoogleFormRosterStudent[])
        : [];
      const fetchedConflicts = Array.isArray(data.conflicts)
        ? (data.conflicts as GoogleFormOverlapConflict[])
        : [];
      const summaries = Array.isArray(data.classSummaries)
        ? (data.classSummaries as ClassFetchSummary[])
        : [];

      setRows(toRosterRows(fetchedStudents));
      setConflicts(fetchedConflicts);
      setClassSummaries(summaries);
      setObligationResolutions({});
      setEvaluatedResolutions({});
      setPrunedSharedRows({});
      setPreviewByIndex({});
      invalidateApproval();
      setBannerSuccess(
        `Đã tải ${fetchedStudents.length} học viên đang học từ ${classCodes.length} lớp LMS.`
      );
    } catch (err: unknown) {
      setBannerError(
        err instanceof Error ? err.message : "Lỗi kết nối khi tải danh sách LMS."
      );
    } finally {
      setFetchingLms(false);
    }
  };

  const handleAddManualRow = () => {
    if (rows.length >= MAX_GOOGLE_FORM_STUDENTS_PER_BATCH) {
      setBannerError(
        `Mỗi lô chỉ cho phép tối đa ${MAX_GOOGLE_FORM_STUDENTS_PER_BATCH} học viên.`
      );
      return;
    }
    setRows((prev) => [
      ...prev,
      {
        rowId: `manual-${Date.now()}-${prev.length}`,
        lmsStudentId: "",
        studentName: "",
        actualClassId: "",
        actualClassCode: "",
        obligationClassId: "",
        activeInClass: true,
        unverifiedManual: true,
      },
    ]);
    setPreviewByIndex({});
    invalidateApproval();
  };

  const handleEditRowField = (
    rowId: string,
    field: "studentName" | "actualClassCode",
    value: string
  ) => {
    setRows((prev) =>
      prev.map((row) => {
        if (row.rowId !== rowId) return row;
        if (field === "studentName") {
          return {
            ...row,
            studentName: value,
            lmsStudentId: "",
            unverifiedManual: true,
          };
        }
        return {
          ...row,
          actualClassCode: value.toUpperCase(),
          actualClassId: "",
          obligationClassId: "",
          lmsStudentId: "",
          unverifiedManual: true,
        };
      })
    );
    setPreviewByIndex({});
    invalidateApproval();
  };

  const handleRemoveRow = (rowId: string) => {
    setRows((prev) => prev.filter((r) => r.rowId !== rowId));
    setPreviewByIndex({});
    invalidateApproval();
  };

  const handleClearRoster = () => {
    setRows([]);
    setConflicts([]);
    setObligationResolutions({});
    setEvaluatedResolutions({});
    setPrunedSharedRows({});
    setClassSummaries([]);
    setPreviewByIndex({});
    invalidateApproval();
    setBannerError(null);
    setBannerSuccess(null);
  };

  const handleResolveCrossClass = (
    conflict: GoogleFormOverlapConflict,
    resolutionKind: "INDEPENDENT_COURSES" | "SHARED_MAKEUP_OBLIGATION",
    obligationClassId?: string
  ) => {
    const lmsStudentId = conflict.lmsStudentId;
    if (!lmsStudentId) return;
    const actualClassIds = Array.from(
      new Set(
        conflict.classes
          .map((c) => c.actualClassId)
          .filter((id) => Boolean(id && id.trim()))
      )
    );
    const nextResolution: GoogleFormObligationResolution = {
      lmsStudentId,
      resolutionKind,
      ...(resolutionKind === "SHARED_MAKEUP_OBLIGATION" && obligationClassId
        ? { obligationClassId }
        : {}),
      actualClassIds,
    };

    setObligationResolutions((prev) => ({
      ...prev,
      [lmsStudentId]: nextResolution,
    }));

    const previouslyPruned = prunedSharedRows[lmsStudentId] || [];
    const mergedRows = [...rows, ...previouslyPruned];

    if (resolutionKind === "INDEPENDENT_COURSES") {
      setRows(
        mergedRows.map((row) =>
          row.lmsStudentId === lmsStudentId
            ? { ...row, obligationClassId: row.actualClassId }
            : row
        )
      );
      if (previouslyPruned.length > 0) {
        setPrunedSharedRows((prev) => {
          const copy = { ...prev };
          delete copy[lmsStudentId];
          return copy;
        });
      }
    } else if (obligationClassId) {
      const studentRows = mergedRows.filter((r) => r.lmsStudentId === lmsStudentId);
      const hasCanonicalInBatch = studentRows.some(
        (r) => r.actualClassId === obligationClassId
      );
      let droppedForStudent: RosterRowItem[] = [];
      let nextRows: RosterRowItem[];
      if (hasCanonicalInBatch && studentRows.length > 1) {
        droppedForStudent = studentRows.filter(
          (r) => r.actualClassId !== obligationClassId
        );
        nextRows = mergedRows
          .filter(
            (r) =>
              r.lmsStudentId !== lmsStudentId ||
              r.actualClassId === obligationClassId
          )
          .map((row) =>
            row.lmsStudentId === lmsStudentId
              ? { ...row, obligationClassId }
              : row
          );
      } else {
        nextRows = mergedRows.map((row) =>
          row.lmsStudentId === lmsStudentId ? { ...row, obligationClassId } : row
        );
      }
      setRows(nextRows);
      setPrunedSharedRows((prev) => {
        const copy = { ...prev };
        if (droppedForStudent.length > 0) {
          copy[lmsStudentId] = droppedForStudent;
        } else {
          delete copy[lmsStudentId];
        }
        return copy;
      });
    }

    setPreviewByIndex({});
    invalidateApproval();
  };

  const handleResetCrossClassResolution = (lmsStudentId?: string) => {
    if (!lmsStudentId) return;
    setObligationResolutions((prev) => {
      const copy = { ...prev };
      delete copy[lmsStudentId];
      return copy;
    });
    const toRestore = prunedSharedRows[lmsStudentId] || [];
    setRows((prev) =>
      [...prev, ...toRestore].map((row) =>
        row.lmsStudentId === lmsStudentId
          ? { ...row, obligationClassId: row.actualClassId }
          : row
      )
    );
    if (toRestore.length > 0) {
      setPrunedSharedRows((prev) => {
        const copy = { ...prev };
        delete copy[lmsStudentId];
        return copy;
      });
    }
    setPreviewByIndex({});
    invalidateApproval();
  };

  const serializeStudentsForApi = (): GoogleFormRosterStudent[] =>
    rows.map((r) => ({
      lmsStudentId: r.lmsStudentId.trim(),
      studentName: r.studentName.trim(),
      actualClassId: r.actualClassId.trim(),
      actualClassCode: r.actualClassCode.trim().toUpperCase(),
      obligationClassId: (r.obligationClassId || r.actualClassId).trim(),
      ...(r.courseId ? { courseId: r.courseId } : {}),
      ...(r.courseName ? { courseName: r.courseName } : {}),
      ...(r.centreId ? { centreId: r.centreId } : {}),
      ...(r.centreCode ? { centreCode: r.centreCode } : {}),
      ...(r.campusValue ? { campusValue: r.campusValue } : {}),
      activeInClass: r.activeInClass,
      ...(r.isMakeupClass !== undefined ? { isMakeupClass: r.isMakeupClass } : {}),
      ...(r.customAnswers ? { customAnswers: r.customAnswers } : {}),
    }));

  const handleRunSimulate = async () => {
    if (simulating || submitting) return;
    if (rows.length === 0) {
      setBannerError("Danh sách học viên đang trống.");
      return;
    }
    if (rows.length > MAX_GOOGLE_FORM_STUDENTS_PER_BATCH) {
      setBannerError(
        `Vượt giới hạn ${MAX_GOOGLE_FORM_STUDENTS_PER_BATCH} học viên mỗi lô.`
      );
      return;
    }
    if (!periodKey.trim()) {
      setBannerError("Vui lòng nhập mã kỳ nộp (VD: 2026-W52).");
      return;
    }

    const sentResolutions: Record<string, GoogleFormObligationResolution> = {
      ...obligationResolutions,
    };

    setBannerError(null);
    setBannerSuccess(null);
    setSimulating(true);
    try {
      const res = await fetch("/api/google-form/simulate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...(profile?.id ? { profileId: profile.id } : {}),
          executionMode,
          periodKey: periodKey.trim(),
          students: serializeStudentsForApi(),
          obligationResolutions: Object.values(sentResolutions),
        }),
      });
      const { ok, status, data } = await readApiJson(res);
      if (!ok) {
        invalidateApproval();
        setBannerError(
          String(
            data.error ||
              data.message ||
              `Mô phỏng & kiểm tra thất bại (HTTP ${status}).`
          )
        );
        return;
      }

      if (isPlainObject(data.profile)) {
        setProfile(data.profile as unknown as GoogleFormProfileDto);
      }
      if (
        typeof data.outboundGuardStatus === "string" &&
        data.outboundGuardStatus.trim()
      ) {
        setOutboundGuardStatus(
          data.outboundGuardStatus
            .trim()
            .toUpperCase() as OutboundGuardStatusCode
        );
      }
      if (typeof data.outboundGuardAllowed === "boolean") {
        setOutboundGuardLocked(!data.outboundGuardAllowed);
      }
      if (typeof data.outboundGuardReason === "string") {
        setOutboundGuardReason(data.outboundGuardReason || null);
      } else if (data.outboundGuardAllowed === true) {
        setOutboundGuardReason(null);
      }

      const nextConflicts = Array.isArray(data.conflicts)
        ? (data.conflicts as GoogleFormOverlapConflict[])
        : [];
      const previewRows = Array.isArray(data.previewRows)
        ? (data.previewRows as SimulatePreviewRow[])
        : [];
      const nextPreviewMap: Record<number, SimulatePreviewRow> = {};
      for (const pr of previewRows) {
        if (typeof pr.index === "number") {
          nextPreviewMap[pr.index] = pr;
        }
      }

      setEvaluatedResolutions(sentResolutions);
      setConflicts(nextConflicts);
      setPreviewByIndex(nextPreviewMap);
      const approved =
        Boolean(data.canApprove) &&
        typeof data.approvedSnapshotHash === "string" &&
        data.approvedSnapshotHash.length > 0;
      setCanApprove(approved);
      setApprovedSnapshotHash(
        approved ? String(data.approvedSnapshotHash) : null
      );
      setProductionConfirmed(false);

      if (approved) {
        setBannerSuccess(
          `Mô phỏng đạt chuẩn (${formatModeLabel(executionMode)}): ${rows.length} học viên sẵn sàng duyệt.`
        );
      } else {
        const urlErrorMsg =
          typeof data.urlError === "string" && data.urlError.trim()
            ? data.urlError.trim()
            : null;
        const guardBlockedMsg =
          executionMode === "production" && data.outboundGuardAllowed === false
            ? (typeof data.outboundGuardReason === "string" &&
                data.outboundGuardReason.trim()) ||
              `Cổng gửi Production đang bị khóa (${String(
                data.outboundGuardStatus || "LOCKED"
              )}).`
            : null;
        setBannerError(
          urlErrorMsg ||
            guardBlockedMsg ||
            "Có xung đột hoặc dòng chưa xác minh đang bị khóa — cần xử lý trước khi nộp."
        );
      }
    } catch (err: unknown) {
      invalidateApproval();
      setBannerError(
        err instanceof Error ? err.message : "Lỗi kết nối khi chạy mô phỏng."
      );
    } finally {
      setSimulating(false);
    }
  };

  const handleSubmitBatch = async () => {
    if (submitting || simulating) return;
    if (!approvedSnapshotHash || !canApprove) {
      setBannerError("Vui lòng chạy Mô phỏng & Duyệt trước khi thực thi.");
      return;
    }
    if (executionMode === "production" && !productionConfirmed) {
      setBannerError("Cần tích xác nhận trước khi nộp thật (Production).");
      return;
    }

    setBannerError(null);
    setBannerSuccess(null);
    pollErrorRef.current = null;
    setPollError(null);
    setSubmitting(true);

    const idemScopeKey = `${executionMode}:${profile?.formId || "none"}:${periodKey.trim()}:${approvedSnapshotHash}`;
    const requestIdempotencyKey = getOrCreatePersistedIdempotencyKey(idemScopeKey);

    try {
      const res = await fetch("/api/google-form/submit", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          executionMode,
          ...(profile?.id ? { profileId: profile.id } : {}),
          periodKey: periodKey.trim(),
          students: serializeStudentsForApi(),
          obligationResolutions: Object.values(obligationResolutions),
          expectedApprovedSnapshotHash: approvedSnapshotHash,
          requestIdempotencyKey,
          confirmApproval: true,
        }),
      });
      const { ok, status, data } = await readApiJson(res);
      if (!ok) {
        if (status === 400 || status === 409 || status === 423) {
          clearPersistedIdempotencyKey(idemScopeKey);
        }
        if (status === 423) {
          void loadConfig();
        }
        if (status === 409) {
          invalidateApproval();
        }
        setBannerError(
          String(
            data.error ||
              data.message ||
              `Không thể thực thi lô nộp Form (HTTP ${status}).`
          )
        );
        return;
      }

      const batch = isPlainObject(data.batch)
        ? (data.batch as unknown as GoogleFormBatchDto)
        : null;
      const submissions = Array.isArray(data.submissions)
        ? (data.submissions as GoogleFormSubmissionDto[])
        : [];
      activeBatchRef.current = batch;
      setActiveBatch(batch);
      setActiveBatchSubmissions(submissions);

      const replayed = Boolean(data.replayed);
      if (batch && (batch.status === "APPROVED" || batch.status === "RUNNING")) {
        setBannerSuccess(
          replayed
            ? `Đang theo dõi lại lô ${batch.batchId.slice(0, 8)} (${batch.completedRows}/${batch.totalRows}).`
            : `Đã xếp hàng lô ${batch.batchId.slice(0, 8)} (${batch.totalRows} học viên).`
        );
        pollBatchStatus(batch.batchId, idemScopeKey);
      } else {
        clearPersistedIdempotencyKey(idemScopeKey);
        setBannerSuccess(
          replayed
            ? `Đã trả lại kết quả lô trước đó (${batch?.status || "COMPLETED"}).`
            : `Hoàn tất lô ${formatModeLabel(executionMode)}: ${batch?.completedRows ?? submissions.length}/${batch?.totalRows ?? rows.length} học viên.`
        );
        void loadHistory();
        void loadConfig();
      }
    } catch (err: unknown) {
      setBannerError(
        err instanceof Error ? err.message : "Lỗi kết nối khi gửi yêu cầu nộp Form."
      );
    } finally {
      setSubmitting(false);
    }
  };

  const handleInitOutboundGuard = async () => {
    if (guardBusy) return;
    setGuardBusy(true);
    setBannerError(null);
    try {
      const res = await fetch("/api/system/db-backup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "INIT_OUTBOUND_GUARD",
          confirmInitialized: true,
        }),
      });
      const { ok, status, data } = await readApiJson(res);
      if (!ok) {
        setBannerError(
          String(
            data.error ||
              data.message ||
              `Không thể khởi tạo mốc bảo vệ (HTTP ${status}).`
          )
        );
        return;
      }
      setBannerSuccess("Đã khởi tạo mốc bảo vệ gửi ra ngoài thành công.");
      await loadConfig();
    } catch (err: unknown) {
      setBannerError(
        err instanceof Error ? err.message : "Lỗi kết nối khi khởi tạo mốc bảo vệ."
      );
    } finally {
      setGuardBusy(false);
    }
  };

  const handleUnlockOutboundGuard = async () => {
    const cleanNote = guardNote.trim();
    if (!cleanNote) {
      setBannerError("Vui lòng nhập ghi chú đối chiếu trước khi mở khóa gửi.");
      return;
    }
    if (guardBusy) return;
    setGuardBusy(true);
    setBannerError(null);
    try {
      const res = await fetch("/api/system/db-backup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "UNLOCK_OUTBOUND_GUARD",
          confirmReconciled: true,
          reconcileNote: cleanNote,
        }),
      });
      const { ok, status, data } = await readApiJson(res);
      if (!ok) {
        setBannerError(
          String(
            data.error ||
              data.message ||
              `Không thể mở khóa bảo vệ gửi (HTTP ${status}).`
          )
        );
        return;
      }
      setGuardNote("");
      setBannerSuccess("Đã đối chiếu và mở khóa gửi Form Production.");
      await loadConfig();
    } catch (err: unknown) {
      setBannerError(
        err instanceof Error ? err.message : "Lỗi kết nối khi mở khóa bảo vệ gửi."
      );
    } finally {
      setGuardBusy(false);
    }
  };

  const handleReconcileUnknown = async (
    submissionUuid: string,
    resolvedStatus: GoogleFormReconcileStatus
  ) => {
    if (reconcilingUuid) return;
    const note = (reconcileNotes[submissionUuid] || "").trim();
    if (!note) {
      setBannerError(
        "Bắt buộc nhập ghi chú đối chiếu (VD: Đã kiểm tra Google Sheet phản hồi) trước khi chốt."
      );
      return;
    }

    setBannerError(null);
    setBannerSuccess(null);
    setReconcilingUuid(submissionUuid);
    try {
      const res = await fetch("/api/google-form/reconcile", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          submissionUuid,
          resolvedStatus,
          note,
        }),
      });
      const { ok, status, data } = await readApiJson(res);
      if (!ok) {
        setBannerError(
          String(
            data.error ||
              data.message ||
              `Không thể đối chiếu bản ghi UNKNOWN (HTTP ${status}).`
          )
        );
        return;
      }
      setReconcileNotes((prev) => {
        const copy = { ...prev };
        delete copy[submissionUuid];
        return copy;
      });
      setBannerSuccess("Đã đối chiếu và cập nhật trạng thái bản ghi UNKNOWN.");
      await loadHistory();
    } catch (err: unknown) {
      setBannerError(
        err instanceof Error ? err.message : "Lỗi kết nối khi đối chiếu bản ghi."
      );
    } finally {
      setReconcilingUuid(null);
    }
  };

  const handleHideHistory = async () => {
    if (hidingHistory) return;
    setHidingHistory(true);
    setBannerError(null);
    try {
      const res = await fetch("/api/google-form/history", { method: "DELETE" });
      const { ok, status, data } = await readApiJson(res);
      if (!ok) {
        setBannerError(
          String(
            data.error || data.message || `Không thể ẩn lịch sử (HTTP ${status}).`
          )
        );
        return;
      }
      const hiddenCount = Number(data.hiddenCount || 0);
      setBannerSuccess(
        `Đã ẩn ${hiddenCount} dòng hiển thị lịch sử (khóa chống nộp trùng Production vẫn giữ nguyên).`
      );
      await loadHistory();
    } catch (err: unknown) {
      setBannerError(
        err instanceof Error ? err.message : "Lỗi kết nối khi ẩn lịch sử."
      );
    } finally {
      setHidingHistory(false);
    }
  };

  if (!configLoaded && !advanced) {
    return (
      <div
        role="status"
        className="neo-section-card rounded-2xl px-4 py-3 text-sm font-bold"
      >
        Đang tải mẫu…
      </div>
    );
  }
  if (profile?.profileKey === ZALO_SURVEY_KEY && !advanced) {
    const quickProductionBatch =
      activeBatch?.executionMode === "production" ? activeBatch : null;
    const quickProductionSubmissions = quickProductionBatch
      ? activeBatchSubmissions.filter(
          (s) => s.batchId === quickProductionBatch.batchId
        )
      : [];
    return (
      <QuickClassForm
        profile={profile}
        mappings={mappings}
        classes={suggestedClasses}
        week={currentFormWeek()}
        locked={outboundGuardLocked}
        batch={quickProductionBatch}
        submissions={quickProductionSubmissions}
        pollError={quickProductionBatch ? pollError : null}
        unresolvedUnknownsCount={unresolvedUnknowns.length}
        onBatch={(batch, submissions) => {
          activeBatchRef.current = batch;
          pollErrorRef.current = null;
          setPollError(null);
          setActiveBatch(batch);
          setActiveBatchSubmissions(submissions);
          if (batch.status === "APPROVED" || batch.status === "RUNNING") {
            pollBatchStatus(batch.batchId);
          } else {
            void loadHistory();
            void loadConfig();
          }
        }}
        onAdvanced={(history) => {
          setAdvanced(true);
          if (history) {
            setHistoryOpen(true);
            void loadHistory();
          }
        }}
      />
    );
  }

  const missingFormUrl = !profile?.formUrl?.trim();
  const canExecuteSubmit =
    !submitting &&
    !simulating &&
    rows.length > 0 &&
    rows.length <= MAX_GOOGLE_FORM_STUDENTS_PER_BATCH &&
    canApprove &&
    Boolean(approvedSnapshotHash) &&
    unresolvedBlockingConflicts.length === 0 &&
    unverifiedRowCount === 0 &&
    (executionMode === "local_simulation" ||
      (!missingFormUrl &&
        (executionMode !== "production" ||
          (productionConfirmed && !outboundGuardLocked))));

  return (
    <div className="space-y-3 min-w-0 max-w-full">
      {profile?.profileKey === ZALO_SURVEY_KEY && (
        <button
          type="button"
          data-testid="gf-quick-back-btn"
          className="neo-btn-neutral px-3 py-2 rounded-lg text-sm font-bold cursor-pointer"
          onClick={() => setAdvanced(false)}
        >
          ← Nộp theo lớp
        </button>
      )}
      {/* TOP COMPACT HERO BAR */}
      <section className="mindx-hero rounded-2xl px-4 py-3 flex flex-wrap items-center justify-between gap-2.5 min-w-0">
        <div className="flex flex-wrap items-center gap-2 min-w-0 max-w-full">
          <h1 className="text-base sm:text-lg font-black tracking-tight whitespace-nowrap">
            📝 Nộp Google Form
          </h1>

          <div
            role="group"
            aria-label="Chế độ thực thi Google Form"
            className="flex flex-wrap items-center gap-1.5 min-w-0 max-w-full"
          >
            <button
              type="button"
              data-testid="gf-mode-local-simulation"
              onClick={() => handleSelectMode("local_simulation")}
              title="Mô phỏng cục bộ hoàn toàn offline: 0 gọi mạng, 0 mở trình duyệt, không khóa Production"
              className={`px-2.5 py-1 rounded-lg text-xs font-black cursor-pointer transition-all ${
                executionMode === "local_simulation"
                  ? "neo-tab-active mindx-dark-keep"
                  : "neo-tab-idle"
              }`}
            >
              🧪 Mô phỏng cục bộ (0 mạng)
            </button>
            <button
              type="button"
              data-testid="gf-mode-form-dry-run"
              onClick={() => handleSelectMode("form_dry_run")}
              title="Mở trình duyệt sạch tạm thời, điền thử tất cả trang và chụp ảnh bằng chứng, dừng trước nút Gửi"
              className={`px-2.5 py-1 rounded-lg text-xs font-black cursor-pointer transition-all ${
                executionMode === "form_dry_run" ? "neo-btn-blue" : "neo-tab-idle"
              }`}
            >
              🔎 Thử Form (Không bấm Gửi)
            </button>
            <button
              type="button"
              data-testid="gf-mode-production"
              onClick={() => handleSelectMode("production")}
              title="Nộp thật lên Google Form hành chính — bắt buộc qua mô phỏng duyệt, khóa chống nộp trùng & xác nhận"
              className={`px-2.5 py-1 rounded-lg text-xs font-black cursor-pointer transition-all ${
                executionMode === "production" ? "neo-btn-danger" : "neo-tab-idle"
              }`}
            >
              🚀 Nộp thật (Production)
            </button>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 min-w-0 max-w-full">
          <label
            className="inline-flex items-center gap-1.5 text-xs font-extrabold text-[#0f172a] dark:text-[#f8fafc]"
            title="Mã kỳ nộp (VD: 2026-W52) dùng làm khóa chống nộp trùng theo từng học viên"
          >
            <span>Kỳ:</span>
            <input
              type="text"
              data-testid="gf-period-key-input"
              value={periodKey}
              onChange={(e) => {
                setPeriodKey(e.target.value);
                invalidateApproval();
              }}
              placeholder="2026-W52"
              className="w-28 px-2 py-1 rounded-lg text-xs font-mono font-bold bg-white text-[#0f172a] border-2 border-[#0f172a] dark:bg-[#0b1324] dark:text-[#f8fafc] dark:border-slate-500"
            />
          </label>

          <button
            type="button"
            data-testid="gf-open-config-btn"
            onClick={() => setConfigModalOpen(true)}
            title={
              missingFormUrl
                ? "Chưa nhập Link Google Form — bấm để cấu hình"
                : `Đang cấu hình Form ${profile?.formId || ""} (v${profile?.configVersion ?? 1})`
            }
            className="neo-btn-neutral inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-black cursor-pointer"
          >
            <Settings className="w-3.5 h-3.5" />
            <span>Cấu hình Form ({mappings.length} câu hỏi)</span>
            {missingFormUrl && (
              <span
                className="inline-block w-2 h-2 rounded-full bg-amber-500"
                aria-label="Chưa có Link Form"
              />
            )}
          </button>

          <button
            type="button"
            data-testid="gf-open-history-btn"
            onClick={() => {
              setHistoryOpen(true);
              void loadHistory();
            }}
            className="neo-btn-neutral inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-black cursor-pointer"
          >
            <History className="w-3.5 h-3.5" />
            <span>Lịch sử ({historySubmissions.length})</span>
            {unresolvedUnknowns.length > 0 && (
              <span className="inline-flex items-center px-1.5 py-0.5 rounded-full text-[10px] font-black bg-rose-700 text-white">
                {unresolvedUnknowns.length}
              </span>
            )}
          </button>
        </div>
      </section>

      {/* OUTBOUND GUARD BANNER (ON PRODUCTION MODE WHEN LOCKED) */}
      {outboundGuardLocked && executionMode === "production" && (
        <div
          data-testid="gf-outbound-guard-banner"
          data-guard-status={outboundGuardStatus}
          className={`rounded-xl px-3.5 py-2.5 text-xs font-bold space-y-2 border-2 ${
            outboundGuardStatus === "MISSING"
              ? "border-[#0f172a] border-l-[6px] border-l-amber-600 bg-amber-50 text-amber-950 shadow-[2px_2px_0px_#0f172a] dark:border-amber-400 dark:border-l-amber-400 dark:bg-amber-950 dark:text-amber-100 dark:shadow-[2px_2px_0px_#020617]"
              : "border-[#0f172a] border-l-[6px] border-l-rose-600 bg-rose-50 text-rose-950 shadow-[2px_2px_0px_#0f172a] dark:border-rose-400 dark:border-l-rose-400 dark:bg-rose-950 dark:text-rose-100 dark:shadow-[2px_2px_0px_#020617]"
          }`}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-start gap-2 min-w-0 flex-1">
              <ShieldAlert className="w-4 h-4 shrink-0 mt-0.5" />
              <span className="break-words">
                {outboundGuardReason ||
                  (outboundGuardStatus === "MISSING"
                    ? "Chưa khởi tạo mốc bảo vệ gửi ra ngoài (outbound_dispatch_guard) — cần khởi tạo 1 lần trước khi nộp Form thật."
                    : `Cổng nộp Form Production đang tạm khóa (${outboundGuardStatus}) — cần đối chiếu và mở khóa lại.`)}
              </span>
            </div>

            {outboundGuardStatus === "MISSING" && (
              <button
                type="button"
                data-testid="gf-outbound-guard-init-btn"
                disabled={guardBusy}
                onClick={() => void handleInitOutboundGuard()}
                className="neo-btn-yellow mindx-dark-keep inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-black disabled:opacity-50 cursor-pointer shrink-0"
              >
                {guardBusy && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                🔓 Khởi tạo mốc
              </button>
            )}
          </div>

          {outboundGuardStatus !== "MISSING" && (
            <div className="flex flex-wrap items-center gap-2">
              <input
                type="text"
                data-testid="gf-outbound-guard-note-input"
                value={guardNote}
                disabled={guardBusy}
                onChange={(e) => setGuardNote(e.target.value)}
                placeholder="Nhập ghi chú đối chiếu bắt buộc trước khi mở khóa gửi Production..."
                className="flex-1 min-w-0 w-full sm:w-auto sm:min-w-[220px] px-2.5 py-1.5 rounded-lg text-xs font-semibold bg-white text-[#0f172a] border-2 border-[#0f172a] dark:bg-[#0b1324] dark:text-[#f8fafc] dark:border-slate-500"
              />
              <button
                type="button"
                data-testid="gf-outbound-guard-unlock-btn"
                disabled={guardBusy || !guardNote.trim()}
                onClick={() => void handleUnlockOutboundGuard()}
                className="neo-btn-emerald inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-black disabled:opacity-50 cursor-pointer shrink-0"
              >
                {guardBusy && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                🔍 Mở khóa gửi
              </button>
            </div>
          )}
        </div>
      )}

      {/* UNRESOLVED UNKNOWN RECONCILIATION BANNER */}
      {unresolvedUnknowns.length > 0 && (
        <div
          data-testid="gf-unknown-reconcile-banner"
          className="rounded-xl px-3.5 py-2.5 text-xs font-bold space-y-2 border-2 border-[#0f172a] border-l-[6px] border-l-rose-600 bg-rose-50 text-rose-950 shadow-[2px_2px_0px_#0f172a] dark:border-rose-400 dark:border-l-rose-400 dark:bg-rose-950 dark:text-rose-100 dark:shadow-[2px_2px_0px_#020617]"
        >
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <AlertTriangle className="w-4 h-4 shrink-0" />
              <span>
                Có {unresolvedUnknowns.length} bản ghi UNKNOWN đang bị khóa — cần đối chiếu trên Google Sheet phản hồi:
              </span>
            </div>
          </div>
          <div className="space-y-1.5">
            {unresolvedUnknowns.map((item) => {
              const busyRow = reconcilingUuid === item.submissionUuid;
              const noteVal = reconcileNotes[item.submissionUuid] || "";
              return (
                <div
                  key={item.submissionUuid}
                  className="flex flex-wrap items-center gap-2 rounded-lg px-2.5 py-1.5 bg-white text-[#0f172a] border border-[#0f172a] dark:bg-[#141f38] dark:text-[#f8fafc] dark:border-slate-500"
                >
                  <span className="font-black">
                    {item.studentName} ({item.actualClassCode} • {item.periodKey})
                  </span>
                  <input
                    type="text"
                    value={noteVal}
                    disabled={busyRow}
                    onChange={(e) =>
                      setReconcileNotes((prev) => ({
                        ...prev,
                        [item.submissionUuid]: e.target.value,
                      }))
                    }
                    placeholder="Ghi chú đối chiếu bắt buộc..."
                    className="flex-1 min-w-0 w-full sm:w-auto sm:min-w-[180px] px-2 py-1 rounded text-xs font-semibold bg-white text-[#0f172a] border-2 border-[#0f172a] dark:bg-[#0b1324] dark:text-[#f8fafc] dark:border-slate-500"
                  />
                  {item.screenshotPath && (
                    <button
                      type="button"
                      onClick={() => setEvidenceSubmission(item)}
                      className="neo-btn-neutral inline-flex items-center gap-1 px-2 py-1 rounded-lg text-[11px] font-black cursor-pointer"
                    >
                      <ImageIcon className="w-3 h-3" /> Ảnh
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={busyRow || !noteVal.trim()}
                    onClick={() =>
                      void handleReconcileUnknown(item.submissionUuid, "SUCCESS")
                    }
                    className="neo-btn-emerald px-2.5 py-1 rounded-lg text-[11px] font-black disabled:opacity-50 cursor-pointer"
                  >
                    ✅ Đã nộp
                  </button>
                  <button
                    type="button"
                    disabled={busyRow || !noteVal.trim()}
                    onClick={() =>
                      void handleReconcileUnknown(
                        item.submissionUuid,
                        "CANCELLED_NOT_STARTED"
                      )
                    }
                    className="neo-btn-neutral px-2.5 py-1 rounded-lg text-[11px] font-black disabled:opacity-50 cursor-pointer"
                  >
                    ↩️ Chưa nộp
                  </button>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* INLINE ERROR / SUCCESS NOTIFICATIONS */}
      {bannerError && (
        <div
          data-testid="gf-banner-error"
          className="neo-banner-error rounded-xl px-3.5 py-2 text-xs font-black flex items-center justify-between gap-2"
        >
          <span>⚠️ {bannerError}</span>
          <button
            type="button"
            onClick={() => setBannerError(null)}
            className="text-xs font-black underline cursor-pointer shrink-0"
          >
            Đóng
          </button>
        </div>
      )}

      {bannerSuccess && (
        <div
          data-testid="gf-banner-success"
          className="neo-banner-success rounded-xl px-3.5 py-2 text-xs font-black flex items-center justify-between gap-2"
        >
          <span>✅ {bannerSuccess}</span>
          <button
            type="button"
            onClick={() => setBannerSuccess(null)}
            className="text-xs font-black underline cursor-pointer shrink-0"
          >
            Đóng
          </button>
        </div>
      )}

      {/* STEP 1 — COMPACT LMS ROSTER FETCH BAR */}
      <section className="neo-section-card rounded-2xl px-3.5 py-2.5 space-y-2">
        <form
          onSubmit={(ev) => void handleFetchLmsStudents(ev)}
          className="flex flex-wrap items-center gap-2"
        >
          <span className="text-xs font-black text-[#0f172a] dark:text-[#f8fafc] whitespace-nowrap">
            1. Lấy HV LMS:
          </span>

          <input
            type="text"
            data-testid="gf-class-codes-input"
            value={classCodesInput}
            onChange={(e) => setClassCodesInput(e.target.value)}
            disabled={fetchingLms}
            placeholder="Nhập mã lớp (hỗ trợ nhiều lớp & -HB, VD: VT-C4K-PTA13, VT-C4K-PTA13-HB)"
            className="flex-1 min-w-0 w-full sm:w-auto sm:min-w-[220px] px-2.5 py-1.5 rounded-lg text-xs font-mono font-bold bg-white text-[#0f172a] border-2 border-[#0f172a] dark:bg-[#0b1324] dark:text-[#f8fafc] dark:border-slate-500"
          />

          <select
            data-testid="gf-role-select"
            value={lmsRole}
            onChange={(e) => setLmsRole(e.target.value as "ADMIN" | "TEACHER")}
            disabled={fetchingLms}
            aria-label="Vai trò phiên LMS"
            className="px-2.5 py-1.5 rounded-lg text-xs font-extrabold bg-white text-[#0f172a] border-2 border-[#0f172a] dark:bg-[#0b1324] dark:text-[#f8fafc] dark:border-slate-500"
          >
            <option value="ADMIN">ADMIN</option>
            <option value="TEACHER">TEACHER</option>
          </select>

          <button
            type="submit"
            data-testid="gf-fetch-lms-btn"
            disabled={fetchingLms}
            className="neo-btn-blue inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-black disabled:opacity-50 cursor-pointer shrink-0"
          >
            {fetchingLms ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <Zap className="w-3.5 h-3.5" />
            )}
            Lấy từ LMS
          </button>
        </form>

        {(suggestedClasses.length > 0 ||
          classSummaries.length > 0 ||
          (lmsRole === "ADMIN" && teacherClassGroups.length > 0)) && (
          <div className="space-y-1.5">
            <div className="flex flex-wrap items-center gap-1.5">
              {suggestedClasses.length > 0 && (
                <>
                  <button
                    type="button"
                    data-testid="gf-select-all-my-classes-btn"
                    onClick={handleSelectAllMyClasses}
                    disabled={fetchingLms}
                    title="Chọn toàn bộ các lớp bạn đang giảng dạy (tự chuyển vai trò TEACHER)"
                    className="neo-btn-emerald px-2 py-0.5 rounded-md text-[11px] font-black disabled:opacity-50 cursor-pointer"
                  >
                    🏫 Chọn tất cả lớp tôi dạy ({suggestedClasses.length})
                  </button>
                  {classCodesInput.trim().length > 0 && (
                    <button
                      type="button"
                      data-testid="gf-clear-class-codes-btn"
                      onClick={handleClearClassCodes}
                      disabled={fetchingLms}
                      className="neo-btn-neutral px-2 py-0.5 rounded-md text-[11px] font-black disabled:opacity-50 cursor-pointer"
                    >
                      Bỏ chọn
                    </button>
                  )}
                </>
              )}

              {lmsRole === "ADMIN" && teacherClassGroups.length > 0 && (
                <select
                  data-testid="gf-admin-teacher-filter-select"
                  value={selectedAdminTeacher}
                  disabled={fetchingLms}
                  onChange={(e) => handleSelectAdminTeacherGroup(e.target.value)}
                  aria-label="Chọn nhanh lớp theo giáo viên cơ sở"
                  className="px-2 py-0.5 rounded-md text-[11px] font-extrabold bg-white text-[#0f172a] border-2 border-[#0f172a] dark:bg-[#0b1324] dark:text-[#f8fafc] dark:border-slate-500 max-w-full"
                >
                  <option value="">👤 Chọn nhanh theo GV cơ sở...</option>
                  {teacherClassGroups.map((g) => (
                    <option key={g.teacherName} value={g.teacherName}>
                      {g.teacherName} ({g.classCodes.length} lớp)
                    </option>
                  ))}
                </select>
              )}

              {suggestedClasses.map((cls) => {
                const selected = parseClassCodesText(classCodesInput).includes(
                  cls.classCode
                );
                return (
                  <button
                    key={cls.classCode}
                    type="button"
                    onClick={() => handleToggleSuggestedClass(cls.classCode)}
                    className={`px-2 py-0.5 rounded-md text-[11px] font-black cursor-pointer transition-all ${
                      selected
                        ? "neo-btn-yellow mindx-dark-keep"
                        : "neo-btn-neutral"
                    }`}
                  >
                    {cls.label}
                  </button>
                );
              })}

              {classSummaries.map((sum) => {
                const activeQty = sum.activeStudentsCount ?? sum.activeCount ?? 0;
                return (
                  <span
                    key={`${sum.classCode}-${sum.lmsClassId || ""}`}
                    title={
                      typeof sum.totalStudentsInLms === "number"
                        ? `Đang học: ${activeQty} / Tổng LMS: ${sum.totalStudentsInLms}`
                        : undefined
                    }
                    className="inline-flex items-center px-2 py-0.5 rounded-md text-[11px] font-black bg-emerald-100 text-emerald-900 border border-emerald-700 dark:bg-emerald-950 dark:text-emerald-200 dark:border-emerald-400"
                  >
                    ✓ {sum.classCode}: {activeQty} HV
                  </span>
                );
              })}
            </div>
          </div>
        )}
      </section>

      {/* CONFLICT LOCK BANNER (AMBER NEO-BRUTALISM) */}
      {effectiveConflicts.length > 0 && (
        <section
          data-testid="gf-conflict-lock-banner"
          className="rounded-2xl px-3.5 py-2.5 text-xs font-bold space-y-2 border-2 border-[#0f172a] border-l-[6px] border-l-amber-600 bg-amber-50 text-amber-950 shadow-[3px_3px_0px_#0f172a] dark:border-amber-400 dark:border-l-amber-400 dark:bg-amber-950 dark:text-amber-100 dark:shadow-[3px_3px_0px_#020617]"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 font-black">
              <Lock className="w-4 h-4 shrink-0" />
              <span>
                Phát hiện {effectiveConflicts.length} xung đột (
                {unresolvedBlockingConflicts.length} đang khóa duyệt):
              </span>
            </div>
          </div>

          <div className="space-y-1.5">
            {effectiveConflicts.map((conflict) => {
              const isCross = isCrossClassConflictKind(conflict.kind);
              const hasLocalResolution = Boolean(
                conflict.lmsStudentId &&
                  obligationResolutions[conflict.lmsStudentId]
              );
              const distinctClasses = Array.from(
                new Map(
                  conflict.classes.map((c) => [c.actualClassId || c.actualClassCode, c])
                ).values()
              );
              return (
                <div
                  key={conflict.conflictKey}
                  data-testid={`gf-conflict-item-${conflict.conflictKey}`}
                  className="rounded-lg px-2.5 py-2 bg-white text-[#0f172a] border border-[#0f172a] dark:bg-[#141f38] dark:text-[#f8fafc] dark:border-slate-500 flex flex-wrap items-center justify-between gap-2"
                >
                  <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                    <span
                      className={`inline-flex px-2 py-0.5 rounded text-[11px] font-black border ${
                        conflict.resolved
                          ? "bg-emerald-100 text-emerald-900 border-emerald-700 dark:bg-emerald-950 dark:text-emerald-200 dark:border-emerald-400"
                          : conflict.pendingReSimulate
                          ? "bg-sky-100 text-sky-900 border-sky-700 dark:bg-sky-950 dark:text-sky-200 dark:border-sky-400"
                          : "bg-amber-100 text-amber-900 border-amber-700 dark:bg-amber-950 dark:text-amber-200 dark:border-amber-400"
                      }`}
                    >
                      {conflict.resolved
                        ? "✓ Đã chốt"
                        : conflict.pendingReSimulate
                        ? "⏳ Cần mô phỏng lại"
                        : formatConflictKindBadge(conflict.kind)}
                    </span>
                    <span className="font-black">{conflict.studentName}</span>
                    <span className="text-slate-700 dark:text-slate-300">
                      {conflict.message}
                    </span>
                  </div>

                  {isCross && conflict.lmsStudentId && (
                    <div className="flex flex-wrap items-center gap-1.5 min-w-0 max-w-full">
                      <button
                        type="button"
                        data-testid={`gf-resolve-independent-${conflict.lmsStudentId}`}
                        onClick={() =>
                          handleResolveCrossClass(conflict, "INDEPENDENT_COURSES")
                        }
                        className={`px-2.5 py-1 rounded-lg text-[11px] font-black cursor-pointer ${
                          conflict.resolutionKind === "INDEPENDENT_COURSES"
                            ? "neo-btn-emerald"
                            : "neo-btn-neutral"
                        }`}
                      >
                        2 môn độc lập
                      </button>

                      {distinctClasses.map((cls) => (
                        <button
                          key={cls.actualClassId || cls.actualClassCode}
                          type="button"
                          data-testid={`gf-resolve-shared-${conflict.lmsStudentId}-${cls.actualClassCode}`}
                          onClick={() =>
                            handleResolveCrossClass(
                              conflict,
                              "SHARED_MAKEUP_OBLIGATION",
                              cls.actualClassId
                            )
                          }
                          className={`px-2.5 py-1 rounded-lg text-[11px] font-black cursor-pointer ${
                            conflict.resolutionKind ===
                              "SHARED_MAKEUP_OBLIGATION" &&
                            conflict.resolvedObligationClassId ===
                              cls.actualClassId
                              ? "neo-btn-yellow mindx-dark-keep"
                              : "neo-btn-neutral"
                          }`}
                        >
                          Cùng nghĩa vụ (giữ lớp {cls.actualClassCode})
                        </button>
                      ))}

                      {(conflict.resolved || hasLocalResolution) && (
                        <button
                          type="button"
                          onClick={() =>
                            handleResetCrossClassResolution(conflict.lmsStudentId)
                          }
                          className="neo-btn-neutral px-2 py-1 rounded-lg text-[11px] font-black cursor-pointer"
                        >
                          Đặt lại
                        </button>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </section>
      )}

      {/* STEP 2 — MAIN ROSTER REVIEW TABLE (DOMINATES VIEWPORT, UP TO 200 ROWS) */}
      <section className="neo-section-card rounded-2xl overflow-hidden flex flex-col">
        <div className="px-3.5 py-2.5 border-b-2 border-[#0f172a] dark:border-slate-600 bg-slate-100 dark:bg-slate-900 flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-sm font-black text-[#0f172a] dark:text-[#f8fafc]">
              2. Bảng duyệt học viên ({rows.length}/{MAX_GOOGLE_FORM_STUDENTS_PER_BATCH})
            </h2>
            {unverifiedRowCount > 0 && (
              <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-black bg-amber-100 text-amber-900 border border-amber-700 dark:bg-amber-950 dark:text-amber-200 dark:border-amber-400">
                ⚠️ {unverifiedRowCount} dòng chưa xác minh ID
              </span>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <div className="relative">
              <Search className="w-3.5 h-3.5 absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-600 dark:text-slate-300 pointer-events-none" />
              <input
                type="text"
                data-testid="gf-roster-search-input"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Lọc tên / lớp..."
                className="w-40 sm:w-48 pl-7 pr-2.5 py-1 rounded-lg text-xs font-semibold bg-white text-[#0f172a] border-2 border-[#0f172a] dark:bg-[#0b1324] dark:text-[#f8fafc] dark:border-slate-500"
              />
            </div>

            <button
              type="button"
              data-testid="gf-add-manual-row-btn"
              onClick={handleAddManualRow}
              disabled={rows.length >= MAX_GOOGLE_FORM_STUDENTS_PER_BATCH}
              title="Thêm dòng thủ công (sẽ đánh dấu chưa xác minh ID LMS cho đến khi khớp lại)"
              className="neo-btn-neutral inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-xs font-black disabled:opacity-50 cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5" /> Thêm dòng
            </button>

            {rows.length > 0 && (
              <button
                type="button"
                data-testid="gf-clear-roster-btn"
                onClick={handleClearRoster}
                className="neo-btn-neutral inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-xs font-black cursor-pointer"
              >
                <Trash2 className="w-3.5 h-3.5" /> Xóa bảng
              </button>
            )}
          </div>
        </div>

        <div className="overflow-x-auto max-h-[54vh] overflow-y-auto">
          <table
            data-testid="gf-roster-table"
            className="w-full text-left border-collapse text-xs"
          >
            <thead className="mindx-thead sticky top-0 z-10">
              <tr>
                <th className="px-2.5 py-2 font-black w-12 text-center">STT</th>
                <th className="px-2.5 py-2 font-black min-w-[200px]">Học viên</th>
                <th className="px-2.5 py-2 font-black w-44">Mã lớp</th>
                <th className="px-2.5 py-2 font-black w-36">ID LMS</th>
                <th className="px-2.5 py-2 font-black min-w-[180px]">
                  Trạng thái / Xung đột
                </th>
                <th className="px-2.5 py-2 font-black w-14 text-center">Xóa</th>
              </tr>
            </thead>
            <tbody>
              {filteredRowEntries.length === 0 ? (
                <tr>
                  <td
                    colSpan={6}
                    className="px-4 py-10 text-center text-xs font-bold text-slate-700 dark:text-slate-300"
                  >
                    {rows.length === 0
                      ? "Chưa có học viên nào. Nhập mã lớp ở mục 1 và bấm 'Lấy từ LMS'."
                      : "Không tìm thấy học viên khớp bộ lọc."}
                  </td>
                </tr>
              ) : (
                filteredRowEntries.map(({ row, idx }) => {
                  const isLocked = lockedRowIndexes.has(idx);
                  const preview = previewByIndex[idx];
                  const isUnverified =
                    row.unverifiedManual || !row.lmsStudentId || !row.actualClassId;
                  return (
                    <tr
                      key={row.rowId}
                      data-testid={`gf-roster-row-${idx}`}
                      className={`border-t border-slate-200 dark:border-slate-700 ${
                        isLocked
                          ? "bg-amber-50 dark:bg-amber-950/30"
                          : "bg-white dark:bg-[#141f38]"
                      }`}
                    >
                      <td
                        className={`px-2.5 py-1.5 text-center font-mono font-black text-slate-700 dark:text-slate-200 ${
                          isLocked ? "border-l-4 border-l-amber-600" : ""
                        }`}
                      >
                        {idx + 1}
                      </td>
                      <td className="px-2.5 py-1.5">
                        <input
                          type="text"
                          value={row.studentName}
                          onChange={(e) =>
                            handleEditRowField(row.rowId, "studentName", e.target.value)
                          }
                          aria-label={`Họ tên học viên dòng ${idx + 1}`}
                          placeholder="Họ tên học viên..."
                          className="w-full px-2 py-1 rounded text-xs font-bold bg-white text-[#0f172a] border-2 border-[#0f172a] dark:bg-[#0b1324] dark:text-[#f8fafc] dark:border-slate-500"
                        />
                      </td>
                      <td className="px-2.5 py-1.5">
                        <input
                          type="text"
                          value={row.actualClassCode}
                          onChange={(e) =>
                            handleEditRowField(
                              row.rowId,
                              "actualClassCode",
                              e.target.value
                            )
                          }
                          aria-label={`Mã lớp dòng ${idx + 1}`}
                          placeholder="VT-C4K-..."
                          className="w-full px-2 py-1 rounded text-xs font-mono font-bold uppercase bg-white text-[#0f172a] border-2 border-[#0f172a] dark:bg-[#0b1324] dark:text-[#f8fafc] dark:border-slate-500"
                        />
                      </td>
                      <td className="px-2.5 py-1.5 font-mono text-[11px]">
                        {isUnverified ? (
                          <span
                            title="Dòng nhập tay hoặc vừa chỉnh sửa: đã xóa ID LMS để tránh lệch danh tính"
                            className="inline-flex px-2 py-0.5 rounded font-black bg-amber-100 text-amber-900 border border-amber-700 dark:bg-amber-950 dark:text-amber-200 dark:border-amber-400"
                          >
                            Chưa xác minh
                          </span>
                        ) : (
                          <span
                            title={`ID LMS: ${row.lmsStudentId} | Lớp nghĩa vụ: ${row.obligationClassId || row.actualClassId}`}
                            className="inline-flex px-2 py-0.5 rounded font-bold bg-slate-200 text-[#0f172a] border border-slate-500 dark:bg-slate-800 dark:text-slate-100 dark:border-slate-500 max-w-[125px] truncate"
                          >
                            {row.lmsStudentId}
                          </span>
                        )}
                      </td>
                      <td className="px-2.5 py-1.5">
                        <div className="flex flex-wrap items-center gap-1">
                          {isUnverified && (
                            <span className="inline-flex px-2 py-0.5 rounded text-[11px] font-black bg-amber-100 text-amber-900 border border-amber-700 dark:bg-amber-950 dark:text-amber-200 dark:border-amber-400">
                              🔒 Cần khớp LMS
                            </span>
                          )}
                          {row.lockedStatus && (
                            <span className="inline-flex px-2 py-0.5 rounded text-[11px] font-black bg-rose-100 text-rose-900 border border-rose-700 dark:bg-rose-950 dark:text-rose-200 dark:border-rose-400">
                              🔒 {row.lockedStatus}
                            </span>
                          )}
                          {preview?.blocked &&
                            Array.isArray(preview.conflictKinds) &&
                            preview.conflictKinds.map((ck) => (
                              <span
                                key={ck}
                                className="inline-flex px-2 py-0.5 rounded text-[11px] font-black bg-amber-100 text-amber-900 border border-amber-700 dark:bg-amber-950 dark:text-amber-200 dark:border-amber-400"
                              >
                                🔒 {formatConflictKindBadge(ck)}
                              </span>
                            ))}
                          {!isLocked && preview && !preview.blocked && (
                            <span
                              title={
                                preview.campusValue
                                  ? `Cơ sở: ${preview.campusValue}`
                                  : "Đã mô phỏng hợp lệ"
                              }
                              className="inline-flex px-2 py-0.5 rounded text-[11px] font-black bg-emerald-100 text-emerald-900 border border-emerald-700 dark:bg-emerald-950 dark:text-emerald-200 dark:border-emerald-400"
                            >
                              ✓ Sẵn sàng{preview.campusValue ? ` • ${preview.campusValue.split(" - ")[0]}` : ""}
                            </span>
                          )}
                          {!isLocked && !preview && !isUnverified && !row.lockedStatus && (
                            <span className="inline-flex px-2 py-0.5 rounded text-[11px] font-bold bg-slate-100 text-slate-800 border border-slate-400 dark:bg-slate-800 dark:text-slate-200 dark:border-slate-600">
                              Chờ mô phỏng
                            </span>
                          )}
                        </div>
                      </td>
                      <td className="px-2.5 py-1.5 text-center">
                        <button
                          type="button"
                          onClick={() => handleRemoveRow(row.rowId)}
                          title="Xóa học viên khỏi lô"
                          aria-label={`Xóa dòng ${idx + 1}`}
                          className="neo-btn-neutral px-2 py-1 rounded-md text-[11px] font-black cursor-pointer"
                        >
                          <Trash2 className="w-3 h-3" />
                        </button>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>

        {/* ACTION FOOTER */}
        <div
          data-testid="gf-action-footer"
          className="px-3.5 py-2.5 border-t-2 border-[#0f172a] dark:border-slate-600 bg-slate-100 dark:bg-slate-900 flex flex-wrap items-center justify-between gap-2.5"
        >
          <div className="flex flex-wrap items-center gap-2 text-xs font-bold">
            {approvedSnapshotHash ? (
              <span
                data-testid="gf-approved-hash-badge"
                title={`Bản duyệt đóng băng SHA-256: ${approvedSnapshotHash}`}
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-[11px] font-mono font-black bg-emerald-100 text-emerald-900 border-2 border-emerald-700 dark:bg-emerald-950 dark:text-emerald-200 dark:border-emerald-400"
              >
                <CheckCircle2 className="w-3.5 h-3.5" />
                Snapshot: {approvedSnapshotHash.slice(0, 10)}…
              </span>
            ) : (
              <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-[11px] font-black bg-slate-200 text-slate-900 border border-slate-500 dark:bg-slate-800 dark:text-slate-100 dark:border-slate-500">
                Chưa duyệt Snapshot
              </span>
            )}

            {executionMode === "production" && (
              <label className="inline-flex items-center gap-1.5 text-xs font-black text-rose-900 dark:text-rose-200 cursor-pointer">
                <input
                  type="checkbox"
                  data-testid="gf-production-confirm-checkbox"
                  checked={productionConfirmed}
                  disabled={!approvedSnapshotHash || outboundGuardLocked}
                  onChange={(e) => setProductionConfirmed(e.target.checked)}
                  className="w-4 h-4 accent-rose-600 cursor-pointer"
                />
                <span>Xác nhận nộp thật ({rows.length} HV)</span>
              </label>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              data-testid="gf-simulate-btn"
              disabled={simulating || submitting || rows.length === 0}
              onClick={() => void handleRunSimulate()}
              className="neo-btn-yellow mindx-dark-keep inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg text-xs font-black disabled:opacity-50 cursor-pointer"
            >
              {simulating ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <CheckCircle2 className="w-3.5 h-3.5" />
              )}
              Chạy Mô phỏng &amp; Duyệt
            </button>

            <button
              type="button"
              data-testid="gf-submit-btn"
              disabled={!canExecuteSubmit}
              onClick={() => void handleSubmitBatch()}
              className={`inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg text-xs font-black disabled:opacity-50 cursor-pointer ${
                executionMode === "production"
                  ? "neo-btn-danger"
                  : executionMode === "form_dry_run"
                  ? "neo-btn-blue"
                  : "neo-btn-emerald"
              }`}
            >
              {submitting ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <Send className="w-3.5 h-3.5" />
              )}
              {executionMode === "production"
                ? "🚀 Xác nhận Nộp"
                : executionMode === "form_dry_run"
                ? "🔎 Chạy Thử Form"
                : "🧪 Lưu Mô phỏng"}
            </button>
          </div>
        </div>
      </section>

      {/* ACTIVE BATCH STATUS STRIP (WHEN RUNNING OR JUST COMPLETED) */}
      {activeBatch && (
        <section
          data-testid="gf-active-batch-strip"
          className="neo-section-card rounded-2xl px-3.5 py-2.5 space-y-2 text-xs"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2 font-bold">
              <span className="font-black text-[#0f172a] dark:text-[#f8fafc]">
                Lô {activeBatch.batchId.slice(0, 8)} ({formatModeLabel(activeBatch.executionMode)}):
              </span>
              <span className="inline-flex px-2 py-0.5 rounded font-black bg-sky-100 text-sky-900 border border-sky-700 dark:bg-sky-950 dark:text-sky-200 dark:border-sky-400">
                {activeBatch.status} ({activeBatch.completedRows}/{activeBatch.totalRows})
              </span>
              {activeBatchSubmissions.some((s) => Boolean(s.screenshotPath)) && (
                <button
                  type="button"
                  onClick={() => {
                    const firstWithShot = activeBatchSubmissions.find((s) =>
                      Boolean(s.screenshotPath)
                    );
                    if (firstWithShot) setEvidenceSubmission(firstWithShot);
                  }}
                  className="neo-btn-neutral inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] font-black cursor-pointer"
                >
                  <ImageIcon className="w-3 h-3" /> Xem ảnh lô
                </button>
              )}
              {activeBatch.status !== "RUNNING" &&
                activeBatch.status !== "APPROVED" &&
                activeBatchRetrySummary.failedRows.length > 0 && (
                  <button
                    type="button"
                    data-testid="gf-load-failed-students-btn"
                    onClick={handleLoadFailedStudentsFromBatch}
                    title="Chỉ nạp lại các học viên lỗi kỹ thuật (tự loại trừ mọi học viên Thành công và UNKNOWN)"
                    className="neo-btn-yellow mindx-dark-keep inline-flex items-center gap-1 px-2.5 py-0.5 rounded text-[11px] font-black cursor-pointer"
                  >
                    <RefreshCw className="w-3 h-3" /> Nạp lại{" "}
                    {activeBatchRetrySummary.failedRows.length} HV lỗi
                  </button>
                )}
            </div>
            <button
              type="button"
              onClick={() => {
                setHistoryOpen(true);
                void loadHistory();
              }}
              className="neo-btn-neutral px-2.5 py-1 rounded-lg text-[11px] font-black cursor-pointer"
            >
              Xem chi tiết
            </button>
          </div>
          {activeBatchRetrySummary.unknownCount > 0 && (
            <div className="rounded-lg px-2.5 py-1.5 text-[11px] font-bold bg-rose-50 text-rose-900 border border-rose-700 dark:bg-rose-950/60 dark:text-rose-200 dark:border-rose-400">
              ⚠️ Có {activeBatchRetrySummary.unknownCount} dòng UNKNOWN (chưa rõ kết quả sau bấm Gửi) — hệ thống tự động loại trừ khỏi nút nạp lại để chống nộp trùng. Vui lòng đối chiếu thủ công ở khung phía trên.
            </div>
          )}
        </section>
      )}

      {/* HISTORY SLIDE-OVER DRAWER */}
      {historyOpen && (
        <div
          data-testid="gf-history-drawer"
          role="dialog"
          aria-modal="true"
          aria-label="Lịch sử nộp Google Form"
          onClick={(ev) => {
            if (ev.target === ev.currentTarget) {
              setHistoryOpen(false);
            }
          }}
          className="cm-modal-backdrop fixed inset-0 z-40 flex justify-end"
        >
          <div className="neo-section-card w-full max-w-5xl h-full flex flex-col overflow-hidden rounded-none sm:rounded-l-2xl">
            <div className="px-4 py-3 border-b-2 border-[#0f172a] dark:border-slate-600 bg-slate-100 dark:bg-slate-900 flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <History className="w-4 h-4 text-[#0f172a] dark:text-[#f8fafc]" />
                <h2 className="text-sm sm:text-base font-black text-[#0f172a] dark:text-[#f8fafc]">
                  📜 Lịch sử nộp Form ({historySubmissions.length})
                </h2>
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  disabled={historyLoading}
                  onClick={() => void loadHistory()}
                  data-testid="gf-history-refresh-btn"
                  className="neo-btn-neutral inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-xs font-black disabled:opacity-50 cursor-pointer"
                >
                  <RefreshCw
                    className={`w-3.5 h-3.5 ${historyLoading ? "animate-spin" : ""}`}
                  />
                  Làm mới
                </button>

                <button
                  type="button"
                  disabled={hidingHistory || historySubmissions.length === 0}
                  onClick={() => void handleHideHistory()}
                  data-testid="gf-history-hide-btn"
                  title="Chỉ ẩn lịch sử hiển thị trên giao diện — mọi khóa chống nộp trùng ở chế độ Production vẫn được giữ nguyên tuyệt đối!"
                  className="neo-btn-danger inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-xs font-black disabled:opacity-50 cursor-pointer"
                >
                  {hidingHistory ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Trash2 className="w-3.5 h-3.5" />
                  )}
                  Ẩn lịch sử
                </button>

                <button
                  type="button"
                  onClick={() => setHistoryOpen(false)}
                  data-testid="gf-history-close-btn"
                  className="neo-btn-neutral inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-xs font-black cursor-pointer"
                >
                  <X className="w-3.5 h-3.5" /> Đóng
                </button>
              </div>
            </div>

            <div className="flex-1 overflow-auto p-3 sm:p-4">
              {historySubmissions.length === 0 ? (
                <div className="rounded-xl border-2 border-dashed border-slate-400 dark:border-slate-600 px-4 py-10 text-center text-xs font-bold text-slate-700 dark:text-slate-300">
                  Chưa có lịch sử nộp Google Form nào được hiển thị.
                </div>
              ) : (
                <div className="overflow-x-auto rounded-xl border-2 border-[#0f172a] dark:border-slate-600">
                  <table className="w-full text-left border-collapse text-xs">
                    <thead className="mindx-thead">
                      <tr>
                        <th className="px-2.5 py-2 font-black whitespace-nowrap">
                          Thời gian
                        </th>
                        <th className="px-2.5 py-2 font-black">Học viên</th>
                        <th className="px-2.5 py-2 font-black whitespace-nowrap">
                          Mã lớp
                        </th>
                        <th className="px-2.5 py-2 font-black whitespace-nowrap">
                          Chế độ
                        </th>
                        <th className="px-2.5 py-2 font-black">Trạng thái</th>
                        <th className="px-2.5 py-2 font-black text-center whitespace-nowrap">
                          Ảnh bằng chứng
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {historySubmissions.map((sub) => {
                        const meta = formatSubmissionStatusMeta(sub.status);
                        return (
                          <tr
                            key={sub.submissionUuid}
                            className="border-t border-slate-200 dark:border-slate-700 bg-white dark:bg-[#141f38]"
                          >
                            <td className="px-2.5 py-2 font-mono text-[11px] whitespace-nowrap text-slate-700 dark:text-slate-300">
                              {formatShortTimestamp(sub.createdAt)}
                            </td>
                            <td className="px-2.5 py-2 font-bold text-[#0f172a] dark:text-[#f8fafc]">
                              {sub.studentName}
                            </td>
                            <td className="px-2.5 py-2 font-mono font-bold whitespace-nowrap text-slate-800 dark:text-slate-200">
                              {sub.actualClassCode}
                            </td>
                            <td className="px-2.5 py-2 whitespace-nowrap">
                              <span className="inline-flex px-2 py-0.5 rounded text-[11px] font-black bg-slate-200 text-[#0f172a] border border-slate-500 dark:bg-slate-800 dark:text-slate-100 dark:border-slate-500">
                                {formatModeLabel(sub.executionMode)}
                              </span>
                            </td>
                            <td className="px-2.5 py-2">
                              <span
                                title={sub.message || sub.status}
                                className={`inline-flex px-2 py-0.5 rounded-full text-[11px] font-black border ${meta.pillClass}`}
                              >
                                {meta.label}
                              </span>
                            </td>
                            <td className="px-2.5 py-2 text-center">
                              {sub.screenshotPath ? (
                                <button
                                  type="button"
                                  data-testid={`gf-open-evidence-${sub.id}`}
                                  onClick={() => setEvidenceSubmission(sub)}
                                  className="neo-btn-blue inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-[11px] font-black cursor-pointer"
                                >
                                  <ImageIcon className="w-3 h-3" /> Xem ảnh
                                </button>
                              ) : (
                                <span className="text-[11px] font-bold text-slate-500 dark:text-slate-400">
                                  —
                                </span>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* MAPPING CONFIG MODAL */}
      <MappingConfigModal
        open={configModalOpen}
        profile={profile}
        profiles={profiles}
        mappings={mappings}
        onClose={() => setConfigModalOpen(false)}
        onConfigUpdated={({
          profile: nextProfile,
          profiles: nextProfiles,
          mappings: nextMappings,
        }) => {
          setProfile(nextProfile);
          if (Array.isArray(nextProfiles)) {
            setProfiles(nextProfiles);
          }
          setMappings(nextMappings);
          invalidateApproval();
        }}
      />

      {/* EVIDENCE PREVIEW MODAL */}
      <EvidencePreviewModal
        submission={evidenceSubmission}
        onClose={() => setEvidenceSubmission(null)}
        onScreenshotDeleted={async (deletedId) => {
          setHistorySubmissions((prev) =>
            prev.map((s) =>
              s.id === deletedId ? { ...s, screenshotPath: null } : s
            )
          );
          setActiveBatchSubmissions((prev) =>
            prev.map((s) =>
              s.id === deletedId ? { ...s, screenshotPath: null } : s
            )
          );
          await loadHistory();
        }}
      />
    </div>
  );
}
