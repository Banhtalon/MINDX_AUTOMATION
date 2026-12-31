"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { readClientJson } from "@/lib/http/client-json";

export interface StudentProgressDrawerProps {
  open: boolean;
  onClose: () => void;
  classId: string;
  studentId: string;
  studentName: string;
  upToSessionNumber?: number;
}

type ProgressAttendanceStatus =
  | "NOT_STARTED"
  | "UNKNOWN"
  | "PRESENT"
  | "LATE"
  | "ABSENT";

type ProgressBtvnStatus =
  | "GRADED"
  | "SUBMITTED_UNGRADED"
  | "NOT_SUBMITTED"
  | "REDO"
  | "UNKNOWN";

type IssueEvidenceSource = "classroom_log" | "session_note";

interface ProgressScopeDto {
  teacherScopeKey: string;
  ownerAccountKey?: string;
  role: "MAIN" | "SUBSTITUTE" | "TRANSFERRED_OUT";
  isRestricted: boolean;
  allowedSessionNumbers: number[] | null;
  excludedSessionNumbers: number[];
  mainTeacherName?: string;
  transferredAfterSession?: number;
  scopeReason?: string;
  syncGuidance?: string;
}

interface ProgressIssueDto {
  key: string;
  label: string;
  count: number;
  sources: IssueEvidenceSource[];
  evidenceSnippets: string[];
}

interface ProgressBtvnSessionDto {
  status: ProgressBtvnStatus;
  score: number | null;
  maxScore: number | null;
  title?: string;
}

interface ProgressCheckpointSessionDto {
  cpStage: 1 | 2;
  isLego: boolean;
  hasTheoryPractice: boolean;
  theoryScore: number | null;
  practiceScore: number | null;
  competencyAverage: number | null;
  competencyCount: 7 | 9;
}

interface ProgressSession14Dto {
  status: string;
  demoTotalScore: number | null;
  competencyTotalScore: number | null;
  awardRanking: string;
  verifiedAt: string | null;
}

interface ProgressTimelineItemDto {
  sessionNumber: number;
  sessionId: string;
  date: string;
  topic: string;
  topicPendingVerification: boolean;
  attendanceStatus: ProgressAttendanceStatus;
  stars: number;
  medals: number;
  issues: ProgressIssueDto[];
  btvn: ProgressBtvnSessionDto | null;
  checkpoint: ProgressCheckpointSessionDto | null;
  session14: ProgressSession14Dto | null;
  commentStatus: string | null;
  hasVerifiedOrApprovedComment: boolean;
}

interface ProgressOverviewDto {
  isRobotics: boolean;
  isLego: boolean;
  upToSessionNumber: number;
  attendance: {
    totalScopedSessions: number;
    startedSessions: number;
    presentCount: number;
    lateCount: number;
    absentCount: number;
    unknownCount: number;
    notStartedCount: number;
    attendedCount: number;
  };
  rewards: {
    totalStars: number;
    totalMedals: number;
  };
  issues: {
    totalUniqueIssueRecords: number;
    totalIssueOccurrences: number;
    sessionsWithIssuesCount: number;
  };
  btvn: {
    assignedCount: number;
    knownAssignedCount?: number;
    gradedCount: number;
    submittedUngradedCount: number;
    notSubmittedCount: number;
    redoCount: number;
    missingDataCount?: number;
    avgScore100: number | null;
    submissionRatePct: number | null;
  } | null;
  checkpoints: Array<ProgressCheckpointSessionDto & { sessionNumber: number }>;
  session14: ProgressSession14Dto | null;
  verifiedOrApprovedCommentsCount: number;
}

interface ProgressAiSummaryDto {
  strengthsHighlight: string;
  progressTrendAndNotes: string;
  parentGuidance: string;
  updatedAt?: string;
}

interface ProgressGetResponseDto {
  success: boolean;
  error?: string;
  classId?: string;
  student?: {
    studentId: string;
    fullName: string;
    isActive: boolean;
  };
  upToSessionNumber: number;
  scope: ProgressScopeDto;
  overview: ProgressOverviewDto;
  timeline: ProgressTimelineItemDto[];
  historyFingerprint: string;
  previewExcerpt: string;
  previewExcerptHash: string;
  canAnalyzeAi?: boolean;
  aiUnavailableCode?: string | null;
  aiUnavailableReason?: string | null;
  cachedAiSummary: ProgressAiSummaryDto | null;
  cachedAiSummaryStale: boolean;
}

interface LoadedProgressTarget {
  classId: string;
  studentId: string;
  upToSessionNumber: number;
}

type TimelineFilter = "all" | "issues" | "checkpoint";

function formatAttendanceBadge(status: ProgressAttendanceStatus): {
  label: string;
  className: string;
} {
  switch (status) {
    case "PRESENT":
      return { label: "✓ Có mặt", className: "cm-att-present" };
    case "LATE":
      return { label: "⏰ Đi muộn", className: "cm-att-late" };
    case "ABSENT":
      return { label: "✕ Vắng", className: "cm-att-absent" };
    case "UNKNOWN":
      return { label: "❓ Chưa điểm danh", className: "cm-slot-muted" };
    case "NOT_STARTED":
    default:
      return { label: "⏳ Chưa học", className: "cm-slot-muted" };
  }
}

function formatCommentStatusBadge(status: string | null): {
  label: string;
  className: string;
} {
  const upper = String(status || "").trim().toUpperCase();
  if (upper === "VERIFIED") {
    return { label: "✓ Đã lưu LMS", className: "cm-att-present" };
  }
  if (upper === "APPROVED") {
    return { label: "Đã duyệt", className: "cm-act-praise-hit" };
  }
  if (upper === "DRAFT") {
    return { label: "Nháp", className: "cm-slot-muted" };
  }
  if (upper === "INSUFFICIENT_INFO") {
    return { label: "Thiếu thông tin", className: "cm-act-late-hit" };
  }
  if (upper === "FAILED") {
    return { label: "Lỗi lưu", className: "cm-act-issue-hit" };
  }
  return { label: "Chưa NX", className: "cm-slot-muted" };
}

function formatEvidenceSourcesLabel(sources: IssueEvidenceSource[]): string {
  const hasLog = sources.includes("classroom_log");
  const hasNote = sources.includes("session_note");
  if (hasLog && hasNote) return "Giờ học + Ghi chú NX";
  if (hasLog) return "Giờ học";
  if (hasNote) return "Ghi chú NX";
  return "Ghi nhận";
}

function formatBtvnBadge(btvn: ProgressBtvnSessionDto): {
  label: string;
  className: string;
} {
  if (btvn.status === "GRADED") {
    const scoreTxt =
      btvn.score !== null ? `${btvn.score}/${btvn.maxScore ?? 100}` : "Đã chấm";
    return {
      label: `BTVN: ${scoreTxt}`,
      className: btvn.score !== null && btvn.score >= 70 ? "cm-att-present" : "cm-act-late-hit",
    };
  }
  if (btvn.status === "SUBMITTED_UNGRADED") {
    return { label: "BTVN: ⏳ Chưa chấm", className: "cm-slot-muted" };
  }
  if (btvn.status === "REDO") {
    return { label: "BTVN: 🔄 Làm lại", className: "cm-act-late-hit" };
  }
  if (btvn.status === "UNKNOWN") {
    return { label: "BTVN: ? Chưa đủ dữ liệu", className: "cm-slot-muted" };
  }
  return { label: "BTVN: ✕ Chưa nộp", className: "cm-act-issue-hit" };
}

function formatScoreOrDash(val: number | null, digits = 1): string {
  if (val === null || val === undefined || !Number.isFinite(val)) return "—";
  return Number.isInteger(val) && digits === 1 ? `${val}.0` : val.toFixed(digits);
}

export function StudentProgressDrawer({
  open,
  onClose,
  classId,
  studentId,
  studentName,
  upToSessionNumber,
}: StudentProgressDrawerProps) {
  const normalizedClassId = String(classId || "").trim().toUpperCase();
  const normalizedStudentId = String(studentId || "").trim();
  const normalizedUpToSession =
    typeof upToSessionNumber === "number" &&
    Number.isInteger(upToSessionNumber) &&
    upToSessionNumber >= 1 &&
    upToSessionNumber <= 14
      ? upToSessionNumber
      : 14;

  const [profile, setProfile] = useState<ProgressGetResponseDto | null>(null);
  const [loadedTarget, setLoadedTarget] = useState<LoadedProgressTarget | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [filter, setFilter] = useState<TimelineFilter>("all");

  const [excerptDraft, setExcerptDraft] = useState("");
  const [aiSummary, setAiSummary] = useState<ProgressAiSummaryDto | null>(null);
  const [aiSummaryStale, setAiSummaryStale] = useState(false);
  const [aiWasCached, setAiWasCached] = useState(false);
  const [isAnalyzingAi, setIsAnalyzingAi] = useState(false);
  const [aiError, setAiError] = useState<string | null>(null);
  const [aiStaleConflict, setAiStaleConflict] = useState(false);
  const [copiedAi, setCopiedAi] = useState(false);

  const openSessionSeqRef = useRef(0);
  const getReqSeqRef = useRef(0);
  const aiReqSeqRef = useRef(0);
  const getAbortRef = useRef<AbortController | null>(null);
  const aiAbortRef = useRef<AbortController | null>(null);
  const excerptDraftRef = useRef("");

  const updateExcerptDraft = useCallback((nextValue: string) => {
    excerptDraftRef.current = nextValue;
    setExcerptDraft(nextValue);
  }, []);

  const abortAllRequests = useCallback(() => {
    if (getAbortRef.current) {
      getAbortRef.current.abort();
      getAbortRef.current = null;
    }
    if (aiAbortRef.current) {
      aiAbortRef.current.abort();
      aiAbortRef.current = null;
    }
  }, []);

  const wipeAllTargetState = useCallback(() => {
    setProfile(null);
    setLoadedTarget(null);
    setIsLoading(false);
    setLoadError(null);
    updateExcerptDraft("");
    setAiSummary(null);
    setAiSummaryStale(false);
    setAiWasCached(false);
    setIsAnalyzingAi(false);
    setAiError(null);
    setAiStaleConflict(false);
    setCopiedAi(false);
    setFilter("all");
  }, [updateExcerptDraft]);

  const loadProfile = useCallback(
    async (
      expectedOpenSessionSeq?: number,
      opts?: { preserveAiNotice?: boolean }
    ) => {
      if (!normalizedClassId || !normalizedStudentId) return;

      const sessionSeq = expectedOpenSessionSeq ?? openSessionSeqRef.current;

      if (getAbortRef.current) {
        getAbortRef.current.abort();
      }
      if (aiAbortRef.current) {
        aiAbortRef.current.abort();
        aiAbortRef.current = null;
      }
      aiReqSeqRef.current += 1;
      setIsAnalyzingAi(false);

      const controller = new AbortController();
      getAbortRef.current = controller;
      const reqId = ++getReqSeqRef.current;
      const reqClassId = normalizedClassId;
      const reqStudentId = normalizedStudentId;
      const reqUpTo = normalizedUpToSession;

      setIsLoading(true);
      setLoadError(null);
      if (!opts?.preserveAiNotice) {
        setAiError(null);
        setAiStaleConflict(false);
      }
      setCopiedAi(false);

      try {
        const qs = new URLSearchParams({
          classId: reqClassId,
          studentId: reqStudentId,
        });
        if (
          typeof upToSessionNumber === "number" &&
          Number.isInteger(upToSessionNumber) &&
          upToSessionNumber >= 1 &&
          upToSessionNumber <= 14
        ) {
          qs.set("upToSession", String(upToSessionNumber));
        }

        const res = await fetch(`/api/student-progress?${qs.toString()}`, {
          method: "GET",
          signal: controller.signal,
          cache: "no-store",
        });
        const parsed = await readClientJson<Record<string, unknown>>(res);
        if (
          controller.signal.aborted ||
          sessionSeq !== openSessionSeqRef.current ||
          reqId !== getReqSeqRef.current
        ) {
          return;
        }

        if (!parsed.ok) {
          setLoadError(
            typeof parsed.data.error === "string"
              ? parsed.data.error
              : "Không thể tải hồ sơ tiến độ học viên."
          );
          setProfile(null);
          setLoadedTarget(null);
          updateExcerptDraft("");
          setAiSummary(null);
          setAiSummaryStale(false);
          setAiWasCached(false);
          return;
        }

        const dto = parsed.data as unknown as ProgressGetResponseDto;
        const dtoClassId = String(dto.classId || "").trim().toUpperCase();
        const dtoStudentId = String(dto.student?.studentId || "").trim();
        const dtoUpTo = Number(dto.upToSessionNumber);
        if (
          (dtoClassId && dtoClassId !== reqClassId) ||
          (dtoStudentId && dtoStudentId !== reqStudentId) ||
          (Number.isFinite(dtoUpTo) && dtoUpTo !== reqUpTo)
        ) {
          return;
        }

        const resolvedCanAnalyze =
          typeof dto.canAnalyzeAi === "boolean"
            ? dto.canAnalyzeAi
            : Boolean(
                Array.isArray(dto.timeline) &&
                  dto.timeline.length > 0 &&
                  String(dto.previewExcerpt || "").trim()
              );

        setProfile(dto);
        setLoadedTarget({
          classId: reqClassId,
          studentId: reqStudentId,
          upToSessionNumber: Number.isFinite(dtoUpTo) ? dtoUpTo : reqUpTo,
        });
        updateExcerptDraft(resolvedCanAnalyze ? dto.previewExcerpt || "" : "");
        setAiSummary(resolvedCanAnalyze ? dto.cachedAiSummary || null : null);
        setAiSummaryStale(Boolean(dto.cachedAiSummaryStale));
        setAiWasCached(Boolean(resolvedCanAnalyze && dto.cachedAiSummary));
      } catch (err: unknown) {
        if (
          controller.signal.aborted ||
          sessionSeq !== openSessionSeqRef.current ||
          reqId !== getReqSeqRef.current
        ) {
          return;
        }
        setLoadError(err instanceof Error ? err.message : "Lỗi kết nối máy chủ.");
        setProfile(null);
        setLoadedTarget(null);
        updateExcerptDraft("");
        setAiSummary(null);
        setAiSummaryStale(false);
        setAiWasCached(false);
      } finally {
        if (
          sessionSeq === openSessionSeqRef.current &&
          reqId === getReqSeqRef.current
        ) {
          setIsLoading(false);
        }
      }
    },
    [
      normalizedClassId,
      normalizedStudentId,
      normalizedUpToSession,
      upToSessionNumber,
      updateExcerptDraft,
    ]
  );

  // Immediately wipe all stale state & cancel in-flight requests on open/close or ANY target change
  useEffect(() => {
    openSessionSeqRef.current += 1;
    getReqSeqRef.current += 1;
    aiReqSeqRef.current += 1;
    abortAllRequests();
    wipeAllTargetState();

    if (!open || !normalizedClassId || !normalizedStudentId) {
      return;
    }

    const activeSessionSeq = openSessionSeqRef.current;
    void loadProfile(activeSessionSeq);

    return () => {
      openSessionSeqRef.current += 1;
      getReqSeqRef.current += 1;
      aiReqSeqRef.current += 1;
      abortAllRequests();
    };
  }, [
    open,
    normalizedClassId,
    normalizedStudentId,
    normalizedUpToSession,
    abortAllRequests,
    wipeAllTargetState,
    loadProfile,
  ]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  const profileMatchesCurrentTarget = Boolean(
    profile &&
      loadedTarget &&
      loadedTarget.classId === normalizedClassId &&
      loadedTarget.studentId === normalizedStudentId &&
      loadedTarget.upToSessionNumber === normalizedUpToSession &&
      (!profile.classId ||
        String(profile.classId).trim().toUpperCase() === normalizedClassId) &&
      (!profile.student?.studentId ||
        String(profile.student.studentId).trim() === normalizedStudentId) &&
      Number(profile.upToSessionNumber) === normalizedUpToSession
  );

  const canAnalyzeAi = Boolean(
    profileMatchesCurrentTarget &&
      profile &&
      (typeof profile.canAnalyzeAi === "boolean"
        ? profile.canAnalyzeAi
        : Boolean(
            Array.isArray(profile.timeline) &&
              profile.timeline.length > 0 &&
              String(profile.previewExcerpt || "").trim()
          ))
  );

  const canSubmitAi = Boolean(
    !isLoading &&
      !isAnalyzingAi &&
      profileMatchesCurrentTarget &&
      canAnalyzeAi &&
      Boolean(profile?.historyFingerprint) &&
      Boolean(profile?.scope?.teacherScopeKey) &&
      excerptDraft.trim().length > 0
  );

  const handleAnalyzeAi = async (forceRefresh = false) => {
    if (!canSubmitAi || !profile) return;

    const sessionSeq = openSessionSeqRef.current;
    const targetClassId = normalizedClassId;
    const targetStudentId = normalizedStudentId;
    const targetUpToSession = profile.upToSessionNumber;
    const expectedHistoryFingerprint = profile.historyFingerprint;
    const expectedTeacherScopeKey = profile.scope.teacherScopeKey;
    const submittedExcerpt = excerptDraft;

    if (aiAbortRef.current) {
      aiAbortRef.current.abort();
    }
    const aiController = new AbortController();
    aiAbortRef.current = aiController;
    const aiReqId = ++aiReqSeqRef.current;

    setIsAnalyzingAi(true);
    setAiError(null);
    setAiStaleConflict(false);
    setCopiedAi(false);

    try {
      const res = await fetch("/api/student-progress/ai-summary", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal: aiController.signal,
        body: JSON.stringify({
          classId: targetClassId,
          studentId: targetStudentId,
          upToSession: targetUpToSession,
          customExcerpt: submittedExcerpt,
          forceRefresh,
          expectedHistoryFingerprint,
          expectedTeacherScopeKey,
        }),
      });
      const parsed = await readClientJson<Record<string, unknown>>(res);
      if (
        aiController.signal.aborted ||
        sessionSeq !== openSessionSeqRef.current ||
        aiReqId !== aiReqSeqRef.current
      ) {
        return;
      }

      if (parsed.status === 409 || parsed.data.code === "STALE_PROGRESS_DATA") {
        setAiSummary(null);
        setAiWasCached(false);
        setAiSummaryStale(true);
        setAiStaleConflict(true);
        setAiError(
          typeof parsed.data.error === "string"
            ? parsed.data.error
            : "Dữ liệu học tập hoặc phạm vi giáo viên vừa thay đổi. Hồ sơ đang được tải lại — vui lòng kiểm tra dữ liệu mới trước khi gửi lại."
        );
        // Reload fresh profile immediately; NEVER auto-resubmit the old excerpt!
        void loadProfile(sessionSeq, { preserveAiNotice: true });
        return;
      }

      if (!parsed.ok) {
        setAiError(
          typeof parsed.data.error === "string"
            ? parsed.data.error
            : "Không thể tạo phân tích tiến bộ bằng AI."
        );
        return;
      }

      const summary = parsed.data.summary as ProgressAiSummaryDto | undefined;
      if (summary) {
        const draftChangedInFlight = excerptDraftRef.current !== submittedExcerpt;
        setAiSummary({
          ...summary,
          updatedAt:
            typeof parsed.data.updatedAt === "string" ? parsed.data.updatedAt : undefined,
        });
        setAiWasCached(parsed.data.cached === true);
        setAiSummaryStale(draftChangedInFlight);
        if (
          !draftChangedInFlight &&
          typeof parsed.data.anonymizedExcerpt === "string"
        ) {
          updateExcerptDraft(parsed.data.anonymizedExcerpt);
        }
      }
    } catch (err: unknown) {
      if (
        aiController.signal.aborted ||
        sessionSeq !== openSessionSeqRef.current ||
        aiReqId !== aiReqSeqRef.current
      ) {
        return;
      }
      setAiError(err instanceof Error ? err.message : "Lỗi kết nối khi gọi AI phân tích.");
    } finally {
      if (
        sessionSeq === openSessionSeqRef.current &&
        aiReqId === aiReqSeqRef.current
      ) {
        setIsAnalyzingAi(false);
      }
    }
  };

  const handleCopyAiSummary = async () => {
    if (!aiSummary) return;
    const formatted = [
      `- **Điểm nổi bật:** ${aiSummary.strengthsHighlight}`,
      "",
      `- **Xu hướng tiến bộ & Lưu ý:** ${aiSummary.progressTrendAndNotes}`,
      "",
      `- **Gợi ý phối hợp phụ huynh:** ${aiSummary.parentGuidance}`,
    ].join("\n");
    try {
      await navigator.clipboard.writeText(formatted);
      setCopiedAi(true);
      setTimeout(() => setCopiedAi(false), 2000);
    } catch {
      setAiError("Không thể sao chép vào clipboard.");
    }
  };

  const activeProfile = profileMatchesCurrentTarget ? profile : null;

  const filteredTimeline = useMemo(() => {
    const items = activeProfile?.timeline || [];
    if (filter === "issues") {
      return items.filter((item) => item.issues.length > 0);
    }
    if (filter === "checkpoint") {
      return items.filter((item) => item.checkpoint !== null || item.session14 !== null);
    }
    return items;
  }, [activeProfile, filter]);

  if (!open) return null;

  const overview = activeProfile?.overview;
  const scope = activeProfile?.scope;
  const latestCp =
    overview && overview.checkpoints.length > 0
      ? overview.checkpoints[overview.checkpoints.length - 1]
      : null;

  return (
    <div
      data-testid="student-progress-drawer"
      role="dialog"
      aria-modal="true"
      aria-label={`Hồ sơ tiến độ học viên ${studentName}`}
      className="cm-modal-backdrop fixed inset-0 z-50 flex justify-end"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="cm-shell-card w-full max-w-[720px] h-full rounded-none sm:rounded-l-xl flex flex-col overflow-hidden">
        {/* Header */}
        <div className="cm-th-base px-4 py-3 flex items-center justify-between gap-2 shrink-0">
          <div className="min-w-0 flex items-center flex-wrap gap-2">
            <h2 className="text-sm sm:text-base font-black truncate">
              📊 {studentName || studentId}
            </h2>
            <span className="cm-stat-pill px-2 py-0.5 rounded-md text-[11px] font-extrabold whitespace-nowrap">
              {normalizedClassId} · Đến B
              {activeProfile?.upToSessionNumber ?? normalizedUpToSession}
            </span>
            {scope?.isRestricted && (
              <span
                className="cm-act-late-hit px-2 py-0.5 rounded-md text-[11px] font-extrabold whitespace-nowrap"
                title={
                  scope.role === "SUBSTITUTE"
                    ? `Phạm vi dạy thay (${(scope.allowedSessionNumbers || []).length} buổi được phân công)`
                    : scope.role === "TRANSFERRED_OUT"
                      ? `Phạm vi đã bàn giao (chỉ hiển thị các buổi bạn trực tiếp dạy)`
                      : `Phạm vi luân phiên giáo viên (ẩn các buổi do GV khác phụ trách)`
                }
              >
                🔒 Phạm vi GV ({(scope.allowedSessionNumbers || []).length} buổi)
              </span>
            )}
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              data-testid="student-progress-refresh-btn"
              onClick={() => void loadProfile()}
              disabled={isLoading}
              title="Tải lại dữ liệu tiến độ (chỉ đọc)"
              className="neo-btn-neutral px-2.5 py-1 rounded-lg text-xs font-extrabold cursor-pointer disabled:opacity-50"
            >
              🔄
            </button>
            <button
              type="button"
              data-testid="student-progress-close-btn"
              onClick={onClose}
              className="neo-btn-neutral px-3 py-1 rounded-lg text-xs font-extrabold cursor-pointer"
            >
              ✕ Đóng
            </button>
          </div>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-4 space-y-3">
          {loadError && (
            <div role="alert" className="cm-stat-err rounded-lg px-3.5 py-2.5 text-xs font-bold">
              ⚠️ {loadError}
            </div>
          )}

          {!profileMatchesCurrentTarget ? (
            loadError ? null : (
              <div className="cm-stat-pill rounded-xl px-4 py-10 text-center text-sm font-bold">
                Đang tải hồ sơ 14 buổi...
              </div>
            )
          ) : profile && overview ? (
            <>
              {scope?.syncGuidance && (
                <div
                  role="alert"
                  data-testid="student-progress-scope-guidance"
                  className="cm-act-late-hit rounded-xl px-3.5 py-2.5 text-xs font-bold"
                >
                  🔒 {scope.syncGuidance}
                </div>
              )}
              {/* 4 Compact KPI Cards (0 caption bloat) */}
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                <div
                  data-testid="student-progress-kpi-attendance"
                  className="cm-stat-pill rounded-xl px-3 py-2.5 border-2 border-[#0f172a] dark:border-slate-600"
                  title={`Có mặt đúng giờ: ${overview.attendance.presentCount} | Đi muộn: ${overview.attendance.lateCount} | Vắng: ${overview.attendance.absentCount} | Chưa điểm danh: ${overview.attendance.unknownCount} | Chưa học: ${overview.attendance.notStartedCount}`}
                >
                  <div className="text-[11px] font-extrabold uppercase tracking-wide">
                    Chuyên cần
                  </div>
                  <div className="text-lg font-black mt-0.5">
                    {overview.attendance.attendedCount}/{overview.attendance.startedSessions}
                  </div>
                  <div className="flex flex-wrap gap-1 mt-1 text-[10.5px] font-bold">
                    <span className="cm-att-present px-1.5 py-0.5 rounded">
                      ✓{overview.attendance.presentCount}
                    </span>
                    {overview.attendance.lateCount > 0 && (
                      <span className="cm-att-late px-1.5 py-0.5 rounded">
                        ⏰{overview.attendance.lateCount}
                      </span>
                    )}
                    {overview.attendance.absentCount > 0 && (
                      <span className="cm-att-absent px-1.5 py-0.5 rounded">
                        ✕{overview.attendance.absentCount}
                      </span>
                    )}
                  </div>
                </div>

                <div
                  data-testid="student-progress-kpi-rewards"
                  className="cm-stat-pill rounded-xl px-3 py-2.5 border-2 border-[#0f172a] dark:border-slate-600"
                  title="Tổng Sao thưởng và số lần nhận Huy hiệu Top 3 trong phạm vi buổi học"
                >
                  <div className="text-[11px] font-extrabold uppercase tracking-wide">
                    Sao &amp; Top 3
                  </div>
                  <div className="flex items-center gap-2 mt-1">
                    <span className="cm-slot-star px-2 py-0.5 rounded-md text-sm font-black">
                      ⭐ {overview.rewards.totalStars}
                    </span>
                    <span
                      className={`${
                        overview.rewards.totalMedals > 0
                          ? "cm-slot-medal-active"
                          : "cm-slot-muted"
                      } px-2 py-0.5 rounded-md text-sm font-black`}
                    >
                      🏅 {overview.rewards.totalMedals}
                    </span>
                  </div>
                </div>

                <div
                  data-testid="student-progress-kpi-issues"
                  className="cm-stat-pill rounded-xl px-3 py-2.5 border-2 border-[#0f172a] dark:border-slate-600"
                  title="Số lượt lỗi đã khử trùng lặp giữa Quản lý Giờ học và Ghi chú Nhận xét"
                >
                  <div className="text-[11px] font-extrabold uppercase tracking-wide">
                    Lỗi đã khử trùng
                  </div>
                  <div className="flex items-center gap-2 mt-1">
                    <span
                      className={`${
                        overview.issues.totalIssueOccurrences > 0
                          ? "cm-slot-err-active"
                          : "cm-att-present"
                      } px-2 py-0.5 rounded-md text-sm font-black`}
                    >
                      ⚠️ {overview.issues.totalIssueOccurrences}
                    </span>
                    <span className="text-xs font-extrabold">
                      {overview.issues.sessionsWithIssuesCount} buổi
                    </span>
                  </div>
                </div>

                <div
                  data-testid="student-progress-kpi-btvn-cp"
                  className="cm-stat-pill rounded-xl px-3 py-2.5 border-2 border-[#0f172a] dark:border-slate-600"
                  title={
                    overview.isRobotics
                      ? overview.isLego
                        ? "Hệ LEGO Robotics: 7 tiêu chí ĐNL (không có điểm LT/TH)"
                        : "Hệ Robotics: kết quả Checkpoint"
                      : "Tình trạng BTVN các buổi có giao (tách rõ bài chưa chấm/làm lại khỏi điểm 0) & Checkpoint"
                  }
                >
                  <div className="text-[11px] font-extrabold uppercase tracking-wide">
                    {overview.isRobotics ? "Checkpoint" : "BTVN / CP"}
                  </div>
                  {!overview.isRobotics && overview.btvn ? (
                    (() => {
                      const btvn = overview.btvn;
                      const missingCount = btvn.missingDataCount ?? 0;
                      const knownCount =
                        btvn.knownAssignedCount ??
                        Math.max(0, btvn.assignedCount - missingCount);
                      const submittedKnownCount =
                        btvn.gradedCount + btvn.submittedUngradedCount + btvn.redoCount;
                      return (
                        <div className="mt-0.5 space-y-0.5">
                          <div className="text-sm font-black">
                            {btvn.assignedCount === 0
                              ? "Chưa giao BTVN"
                              : knownCount > 0
                                ? `${submittedKnownCount}/${knownCount} nộp`
                                : "Chưa đủ dữ liệu"}
                          </div>
                          <div className="text-[11px] font-bold flex flex-wrap gap-1">
                            {btvn.avgScore100 !== null && (
                              <span>TB {btvn.avgScore100}đ</span>
                            )}
                            {btvn.submittedUngradedCount > 0 && (
                              <span>· ⏳{btvn.submittedUngradedCount}</span>
                            )}
                            {btvn.redoCount > 0 && (
                              <span>· 🔄{btvn.redoCount}</span>
                            )}
                            {missingCount > 0 && (
                              <span>
                                {knownCount > 0
                                  ? `· ?${missingCount} thiếu DL`
                                  : `?${missingCount} bài thiếu DL`}
                              </span>
                            )}
                            {latestCp && latestCp.competencyAverage !== null && (
                              <span>· ĐNL {latestCp.competencyAverage.toFixed(1)}</span>
                            )}
                          </div>
                        </div>
                      );
                    })()
                  ) : (
                    <div className="mt-0.5 space-y-0.5">
                      <div className="text-sm font-black">
                        {latestCp
                          ? latestCp.competencyAverage !== null
                            ? `ĐNL ${latestCp.competencyAverage.toFixed(2)}/5`
                            : `CP${latestCp.cpStage}`
                          : "Chưa có CP"}
                      </div>
                      {latestCp && latestCp.hasTheoryPractice && (
                        <div className="text-[11px] font-bold">
                          LT {formatScoreOrDash(latestCp.theoryScore)} · TH{" "}
                          {formatScoreOrDash(latestCp.practiceScore)}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              </div>

              {/* Filter Pills */}
              <div className="flex items-center justify-between flex-wrap gap-2">
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    data-testid="student-progress-filter-all"
                    onClick={() => setFilter("all")}
                    className={`px-3 py-1 rounded-lg text-xs cursor-pointer ${
                      filter === "all" ? "neo-tab-active" : "neo-tab-idle"
                    }`}
                  >
                    Tất cả ({profile.timeline.length})
                  </button>
                  <button
                    type="button"
                    data-testid="student-progress-filter-issues"
                    onClick={() => setFilter("issues")}
                    className={`px-3 py-1 rounded-lg text-xs cursor-pointer ${
                      filter === "issues" ? "neo-tab-active" : "neo-tab-idle"
                    }`}
                  >
                    Có lỗi ({overview.issues.sessionsWithIssuesCount})
                  </button>
                  <button
                    type="button"
                    data-testid="student-progress-filter-checkpoint"
                    onClick={() => setFilter("checkpoint")}
                    className={`px-3 py-1 rounded-lg text-xs cursor-pointer ${
                      filter === "checkpoint" ? "neo-tab-active" : "neo-tab-idle"
                    }`}
                  >
                    Checkpoint ({overview.checkpoints.length + (overview.session14 ? 1 : 0)})
                  </button>
                </div>
                <span className="text-[11px] font-bold text-slate-700 dark:text-slate-200">
                  ✓ {overview.verifiedOrApprovedCommentsCount} buổi đã duyệt/lưu LMS
                </span>
              </div>

              {/* Collapsible Optional AI Analysis (default closed — 0 AI calls on open) */}
              <details
                data-testid="student-progress-ai-details"
                className="neo-details-bar rounded-xl overflow-hidden"
              >
                <summary className="px-3.5 py-2.5 cursor-pointer select-none flex items-center justify-between gap-2 text-xs sm:text-sm font-black">
                  <span>✨ AI Phân tích tiến bộ</span>
                  <span className="flex items-center gap-1.5 text-[11px] font-extrabold">
                    {aiSummary && !aiSummaryStale && (
                      <span className="cm-att-present px-2 py-0.5 rounded">
                        {aiWasCached ? "Đã lưu cache" : "Vừa tạo"}
                      </span>
                    )}
                    {aiSummary && aiSummaryStale && (
                      <span className="cm-act-late-hit px-2 py-0.5 rounded">
                        Dữ liệu mới · Cần cập nhật
                      </span>
                    )}
                    <span>▾</span>
                  </span>
                </summary>

                <div className="p-3.5 space-y-3 border-t-2 border-[#0f172a] dark:border-amber-600 bg-white dark:bg-[#141f38] text-[#0f172a] dark:text-[#f8fafc]">
                  {!canAnalyzeAi && (
                    <div
                      role="status"
                      data-testid="student-progress-ai-unavailable"
                      className="cm-act-late-hit rounded-lg px-3 py-2 text-xs font-bold"
                    >
                      ℹ️{" "}
                      {profile.aiUnavailableReason ||
                        "Chưa có dữ liệu học tập thực tế để phân tích."}
                    </div>
                  )}

                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <label
                        htmlFor="student-progress-excerpt-textarea"
                        className="text-xs font-extrabold"
                      >
                        Trích lược đã ẩn danh (chỉnh sửa trước khi gửi AI)
                      </label>
                      <button
                        type="button"
                        disabled={!canAnalyzeAi || isLoading || isAnalyzingAi}
                        onClick={() => updateExcerptDraft(profile.previewExcerpt || "")}
                        className="neo-btn-neutral px-2 py-0.5 rounded text-[11px] font-bold cursor-pointer disabled:opacity-50"
                      >
                        Khôi phục gốc
                      </button>
                    </div>
                    <textarea
                      id="student-progress-excerpt-textarea"
                      data-testid="student-progress-excerpt-textarea"
                      rows={5}
                      disabled={!canAnalyzeAi || isLoading || isAnalyzingAi}
                      value={excerptDraft}
                      onChange={(e) => updateExcerptDraft(e.target.value)}
                      className="cm-select w-full p-2.5 text-xs leading-relaxed resize-y disabled:opacity-60"
                    />
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      data-testid="student-progress-ai-submit-btn"
                      disabled={!canSubmitAi}
                      onClick={() => void handleAnalyzeAi(false)}
                      className="neo-btn-blue mindx-dark-keep px-3.5 py-1.5 rounded-lg text-xs font-extrabold cursor-pointer disabled:opacity-50"
                    >
                      {isAnalyzingAi ? "Đang phân tích..." : "✨ Gửi AI phân tích"}
                    </button>
                    {aiSummary && (
                      <>
                        <button
                          type="button"
                          data-testid="student-progress-ai-refresh-btn"
                          disabled={!canSubmitAi}
                          onClick={() => void handleAnalyzeAi(true)}
                          className="neo-btn-neutral px-3 py-1.5 rounded-lg text-xs font-extrabold cursor-pointer disabled:opacity-50"
                        >
                          ↺ Phân tích lại
                        </button>
                        <button
                          type="button"
                          data-testid="student-progress-ai-copy-btn"
                          onClick={() => void handleCopyAiSummary()}
                          className="neo-btn-yellow mindx-dark-keep px-3 py-1.5 rounded-lg text-xs font-extrabold cursor-pointer"
                        >
                          {copiedAi ? "✓ Đã copy" : "📋 Copy"}
                        </button>
                      </>
                    )}
                  </div>

                  {aiError && (
                    <div
                      role="alert"
                      data-testid="student-progress-ai-error"
                      className="cm-stat-err rounded-lg px-3 py-2 text-xs font-bold flex items-center justify-between gap-2"
                    >
                      <span>⚠️ {aiError}</span>
                      {aiStaleConflict && (
                        <button
                          type="button"
                          onClick={() => void loadProfile()}
                          className="neo-btn-neutral px-2.5 py-1 rounded text-[11px] font-extrabold shrink-0 cursor-pointer"
                        >
                          🔄 Tải lại
                        </button>
                      )}
                    </div>
                  )}

                  {aiSummary && (
                    <div
                      data-testid="student-progress-ai-result"
                      className="space-y-2 text-xs leading-relaxed"
                    >
                      <div className="cm-stat-pill rounded-lg p-2.5">
                        <div className="font-black mb-0.5">🌟 Điểm nổi bật</div>
                        <div>{aiSummary.strengthsHighlight}</div>
                      </div>
                      <div className="cm-stat-pill rounded-lg p-2.5">
                        <div className="font-black mb-0.5">📈 Xu hướng tiến bộ &amp; Lưu ý</div>
                        <div>{aiSummary.progressTrendAndNotes}</div>
                      </div>
                      <div className="cm-stat-pill rounded-lg p-2.5">
                        <div className="font-black mb-0.5">🤝 Gợi ý phối hợp phụ huynh</div>
                        <div>{aiSummary.parentGuidance}</div>
                      </div>
                    </div>
                  )}
                </div>
              </details>

              {/* Timeline List (flat 1-level rows, max 2-level nesting) */}
              <div className="space-y-2" data-testid="student-progress-timeline">
                {filteredTimeline.length === 0 ? (
                  <div className="cm-stat-pill rounded-xl px-4 py-6 text-center text-xs font-bold">
                    Không có buổi học nào khớp bộ lọc trong phạm vi hiện tại.
                  </div>
                ) : (
                  filteredTimeline.map((item) => {
                    const attBadge = formatAttendanceBadge(item.attendanceStatus);
                    const commentBadge = formatCommentStatusBadge(item.commentStatus);
                    const btvnBadge = item.btvn ? formatBtvnBadge(item.btvn) : null;

                    return (
                      <div
                        key={item.sessionNumber}
                        data-testid={`student-progress-session-${item.sessionNumber}`}
                        className="cm-stat-pill rounded-xl px-3 py-2.5 border-2 border-[#0f172a] dark:border-slate-600 space-y-1.5"
                      >
                        <div className="flex items-center justify-between flex-wrap gap-1.5">
                          <div className="flex items-center gap-2 min-w-0">
                            <span className="cm-idx-badge px-2 py-0.5 rounded-md text-xs font-black shrink-0">
                              B{item.sessionNumber}
                            </span>
                            <span
                              className="text-xs font-extrabold truncate"
                              title={item.topic}
                            >
                              {item.topic}
                            </span>
                            {item.date && (
                              <span className="text-[11px] font-bold text-slate-700 dark:text-slate-200 shrink-0">
                                ({item.date})
                              </span>
                            )}
                          </div>

                          <div className="flex items-center gap-1.5 shrink-0">
                            <span
                              className={`${attBadge.className} px-2 py-0.5 rounded-md text-[11px] font-extrabold`}
                            >
                              {attBadge.label}
                            </span>
                            <span
                              className={`${commentBadge.className} px-2 py-0.5 rounded-md text-[11px] font-bold`}
                            >
                              {commentBadge.label}
                            </span>
                          </div>
                        </div>

                        <div className="flex items-center flex-wrap gap-1.5">
                          {item.stars > 0 && (
                            <span className="cm-slot-star px-2 py-0.5 rounded text-[11px] font-extrabold">
                              ⭐ {item.stars}
                            </span>
                          )}
                          {item.medals > 0 && (
                            <span className="cm-slot-medal-active px-2 py-0.5 rounded text-[11px] font-extrabold">
                              🏅 Top 3
                            </span>
                          )}
                          {btvnBadge && (
                            <span
                              className={`${btvnBadge.className} px-2 py-0.5 rounded text-[11px] font-bold`}
                              title={item.btvn?.title || "Bài tập về nhà"}
                            >
                              {btvnBadge.label}
                            </span>
                          )}
                          {item.checkpoint && (
                            <span className="cm-act-praise-hit px-2 py-0.5 rounded text-[11px] font-extrabold">
                              {item.checkpoint.isLego
                                ? `CP${item.checkpoint.cpStage} · ĐNL ${formatScoreOrDash(
                                    item.checkpoint.competencyAverage,
                                    2
                                  )}/5`
                                : `CP${item.checkpoint.cpStage} · LT ${formatScoreOrDash(
                                    item.checkpoint.theoryScore
                                  )} · TH ${formatScoreOrDash(
                                    item.checkpoint.practiceScore
                                  )} · ĐNL ${formatScoreOrDash(
                                    item.checkpoint.competencyAverage,
                                    2
                                  )}`}
                            </span>
                          )}
                          {item.session14 && (
                            <span className="cm-act-praise-hit px-2 py-0.5 rounded text-[11px] font-extrabold">
                              B14 · Demo {formatScoreOrDash(item.session14.demoTotalScore)} · ĐNL{" "}
                              {formatScoreOrDash(item.session14.competencyTotalScore, 2)}
                              {item.session14.awardRanking
                                ? ` · ${item.session14.awardRanking}`
                                : ""}
                            </span>
                          )}
                          {item.issues.map((issue) => (
                            <span
                              key={issue.key}
                              className={`${
                                issue.key === "di_muon" ? "cm-act-late-hit" : "cm-act-issue-hit"
                              } px-2 py-0.5 rounded text-[11px] font-bold`}
                              title={`Nguồn bằng chứng: ${formatEvidenceSourcesLabel(issue.sources)}${
                                issue.evidenceSnippets.length > 0
                                  ? ` — ${issue.evidenceSnippets.join(" | ")}`
                                  : ""
                              }`}
                            >
                              ⚠️ {issue.label}
                              {issue.count > 1 ? ` ×${issue.count}` : ""} ·{" "}
                              {formatEvidenceSourcesLabel(issue.sources)}
                            </span>
                          ))}
                        </div>
                      </div>
                    );
                  })
                )}
              </div>
            </>
          ) : null}
        </div>
      </div>
    </div>
  );
}
