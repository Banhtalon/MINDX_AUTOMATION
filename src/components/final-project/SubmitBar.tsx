"use client";

import React, { useEffect, useRef, useState } from "react";
import {
  CheckCircle2,
  ExternalLink,
  Loader2,
  RefreshCw,
  TrendingUp,
} from "lucide-react";
import { getSpckVerifiedTeachingProgressSuggestion } from "@/lib/teaching/session-progress-mapper";
import type { SpckTeachingProgressPushResultUI } from "./types";
import { getSessionSlotDisplay, SpckWorkflowController } from "./useSpckWorkflow";

export interface SubmitBarProps {
  workflow: SpckWorkflowController;
  isSelectedClassSubstitute?: boolean;
}

export function SubmitBar({
  workflow,
  isSelectedClassSubstitute: isSelectedClassSubstituteProp,
}: SubmitBarProps) {
  const {
    rows,
    students,
    session14Evals,
    lastSubmissionSummary,
    handleApproveAndUpload,
    handleSubmitSession14Combo,
    pushTeachingProgressInternal,
    mainStep3Running,
    teachingProgressPushState,
    skippedUnreadyByStudent,
    isSpckExemptClass,
    isSelectedClassSubstitute: workflowIsSubstitute = false,
    session14ComboStatus,
    uploadingS14EvalLms,
    isAnyOperationBusy,
    uploading,
    selectedSessionNumber,
    selectedClassId,
    setLastSubmissionSummary,
    isSessionLoadLocked = false,
  } = workflow;

  const isSubstituteClass = Boolean(
    isSelectedClassSubstituteProp ?? workflowIsSubstitute
  );

  const pushReqSeqRef = useRef(0);
  const [teachingPushState, setTeachingPushState] = useState<{
    classId?: string;
    sessionNumber?: 12 | 13 | 14;
    loading: boolean;
    verifiedPercent: number | null;
    updatedCount: number | null;
    error: string | null;
  }>({
    classId: undefined,
    sessionNumber: undefined,
    loading: false,
    verifiedPercent: null,
    updatedCount: null,
    error: null,
  });

  useEffect(() => {
    pushReqSeqRef.current += 1;
    setTeachingPushState({
      classId: undefined,
      sessionNumber: undefined,
      loading: false,
      verifiedPercent: null,
      updatedCount: null,
      error: null,
    });
  }, [
    selectedClassId,
    selectedSessionNumber,
    lastSubmissionSummary?.completedAt,
    session14ComboStatus.spckSummary?.completedAt,
    uploading,
    session14ComboStatus.running,
  ]);

  const allRows = rows || [];
  const assignedRows = allRows.filter((r) => Boolean(r.assignedStudentId));

  const isRowVerifiedAndCleanForCurrentSession = (
    r: (typeof allRows)[number]
  ): boolean =>
    Boolean(
      r.assignedStudentId &&
        !r.isDirty &&
        getSessionSlotDisplay(r, selectedSessionNumber).state === "VERIFIED_CURRENT"
    );

  const activeSessionKey = String(selectedSessionNumber) as "12" | "13" | "14";
  const isSessionAbsentExemptEligible =
    selectedSessionNumber === 12 || selectedSessionNumber === 13;

  const isRowAbsentExemptForCurrentSession = (
    r: (typeof allRows)[number]
  ): boolean => {
    if (!isSessionAbsentExemptEligible || !r.assignedStudentId) return false;
    if (r.sessionHistory?.sessions?.[activeSessionKey]?.attendanceStatus === "ABSENT") {
      return true;
    }
    return getSessionSlotDisplay(r, selectedSessionNumber).state === "ABSENT_EXEMPT";
  };

  const absentExemptRowsForCurrentSession = assignedRows.filter(
    isRowAbsentExemptForCurrentSession
  );
  const assignedRowStudentIdSet = new Set(
    assignedRows.map((r) => r.assignedStudentId)
  );
  const absentExemptStudentIdSet = new Set(
    absentExemptRowsForCurrentSession.map((r) => r.assignedStudentId)
  );
  if (isSessionAbsentExemptEligible) {
    for (const s of students || []) {
      if (!s?.studentId || s.isActive === 0) continue;
      const stuAny = s as any;
      if (
        stuAny.sessionAttendance?.[activeSessionKey] === "ABSENT" ||
        stuAny.attendanceStatus === "ABSENT"
      ) {
        absentExemptStudentIdSet.add(s.studentId);
        continue;
      }
      if (!assignedRowStudentIdSet.has(s.studentId)) {
        const attCache: Map<string, any> | undefined = (globalThis as any)
          ?.__mindxSpckAttendanceCache;
        if (attCache instanceof Map) {
          const classKey = `${String(selectedClassId || "").trim().toUpperCase()}::${s.studentId}`;
          const cached = attCache.get(classKey) || attCache.get(`*::${s.studentId}`);
          if (cached?.[activeSessionKey] === "ABSENT") {
            absentExemptStudentIdSet.add(s.studentId);
          }
        }
      }
    }
  }

  const verifiedRowsCountForCurrentSession = assignedRows.filter(
    (r) =>
      !isRowAbsentExemptForCurrentSession(r) &&
      !absentExemptStudentIdSet.has(r.assignedStudentId) &&
      isRowVerifiedAndCleanForCurrentSession(r)
  ).length;

  const unverifiedOrUnassignedRowsCountForCurrentSession = allRows.filter(
    (r) =>
      !isRowVerifiedAndCleanForCurrentSession(r) &&
      !isRowAbsentExemptForCurrentSession(r)
  ).length;

  const hasSelectedClass = Boolean(selectedClassId && selectedClassId.trim());

  const isComboForCurrentClass =
    hasSelectedClass &&
    selectedSessionNumber === 14 &&
    session14ComboStatus.currentPhase !== "idle" &&
    Boolean(session14ComboStatus.classId) &&
    session14ComboStatus.classId === selectedClassId;

  const isLastSummaryForCurrentClassAndSession = Boolean(
    lastSubmissionSummary &&
      lastSubmissionSummary.sessionNumber === selectedSessionNumber &&
      (!lastSubmissionSummary.classId ||
        lastSubmissionSummary.classId === selectedClassId)
  );

  const activeSummary =
    selectedSessionNumber === 14 &&
    isComboForCurrentClass &&
    session14ComboStatus.spckSummary
      ? session14ComboStatus.spckSummary
      : isLastSummaryForCurrentClassAndSession
      ? lastSubmissionSummary
      : null;

  const summaryRetryCount = activeSummary
    ? activeSummary.retryStudentIds.length
    : 0;

  const verifiedSpckCountForCurrentSession = verifiedRowsCountForCurrentSession;

  const activeRosterStudents = (students || []).filter(
    (s) => s.isActive !== 0
  );
  const presentActiveRosterStudents = activeRosterStudents.filter(
    (s) => !absentExemptStudentIdSet.has(s.studentId)
  );
  const verifiedStudentIdSet = new Set(
    assignedRows
      .filter(isRowVerifiedAndCleanForCurrentSession)
      .map((r) => r.assignedStudentId)
  );
  const missingRosterSpckCount = presentActiveRosterStudents.filter(
    (s) => !verifiedStudentIdSet.has(s.studentId)
  ).length;

  const pendingOrFailedSpckCountForCurrentSession =
    unverifiedOrUnassignedRowsCountForCurrentSession +
    summaryRetryCount +
    missingRosterSpckCount;

  const evalsForCurrentClass = (session14Evals || []).filter(
    (ev) => !ev.classId || ev.classId === selectedClassId
  );

  const evalByStudentId = new Map(
    evalsForCurrentClass
      .filter((ev) => Boolean(ev?.studentId))
      .map((ev) => [ev.studentId, ev] as const)
  );

  const assignedStudentIds = assignedRows.map((r) => r.assignedStudentId);
  const targetCheckStudentIds =
    presentActiveRosterStudents.length > 0
      ? presentActiveRosterStudents.map((s) => s.studentId)
      : assignedStudentIds.length > 0
      ? assignedStudentIds.filter((sid) => !absentExemptStudentIdSet.has(sid))
      : isSpckExemptClass
      ? evalsForCurrentClass
          .map((ev) => ev.studentId)
          .filter((sid) => Boolean(sid) && !absentExemptStudentIdSet.has(sid))
      : [];

  const allAssignedStudentsHaveVerifiedEval =
    targetCheckStudentIds.length > 0 &&
    evalsForCurrentClass.length >= targetCheckStudentIds.length &&
    targetCheckStudentIds.every(
      (sid) => evalByStudentId.get(sid)?.status === "VERIFIED"
    ) &&
    evalsForCurrentClass
      .filter((ev) => !absentExemptStudentIdSet.has(ev.studentId))
      .every((ev) => ev.status === "VERIFIED");

  const comboHasPendingEvalFailures =
    isComboForCurrentClass &&
    (session14ComboStatus.evalRetryStudentIds.length > 0 ||
      (session14ComboStatus.evalFailedCount || 0) > 0);

  const expectedPresentRosterCount =
    activeRosterStudents.length > 0
      ? presentActiveRosterStudents.length
      : Math.max(
          0,
          assignedRows.length - absentExemptRowsForCurrentSession.length
        );

  const rawTeachingSuggestion = getSpckVerifiedTeachingProgressSuggestion({
    sessionNumber: selectedSessionNumber,
    verifiedCount:
      expectedPresentRosterCount === 0 ? 0 : verifiedSpckCountForCurrentSession,
    pendingOrFailedCount: pendingOrFailedSpckCountForCurrentSession,
    totalRosterCount: expectedPresentRosterCount,
  });

  const session14EvalReadyForHandoff =
    !session14ComboStatus.running &&
    !uploading &&
    !uploadingS14EvalLms &&
    allAssignedStudentsHaveVerifiedEval &&
    !comboHasPendingEvalFailures;

  const isLmsReadyForHandoff =
    selectedSessionNumber === 14
      ? session14EvalReadyForHandoff &&
        (isSpckExemptClass || rawTeachingSuggestion.shouldShow)
      : rawTeachingSuggestion.shouldShow;

  const isExemptSession14ReadyForTeaching =
    !isSubstituteClass &&
    selectedSessionNumber === 14 &&
    isSpckExemptClass &&
    session14EvalReadyForHandoff;

  const teachingSuggestion =
    isSubstituteClass ||
    (selectedSessionNumber === 14 && !session14EvalReadyForHandoff)
      ? {
          ...rawTeachingSuggestion,
          shouldShow: false,
          description: "",
        }
      : isExemptSession14ReadyForTeaching
      ? {
          ...rawTeachingSuggestion,
          shouldShow: true,
          targetPercent: 100 as const,
          milestoneTaskCount: 5 as const,
          buttonText: "Cập nhật tiến độ Teaching lên 100%",
        }
      : rawTeachingSuggestion;

  const showSession14ReportCardHandoff =
    !isSubstituteClass &&
    selectedSessionNumber === 14 &&
    session14EvalReadyForHandoff &&
    (isSpckExemptClass || rawTeachingSuggestion.shouldShow);

  const isTeachingPushStateConfirmed =
    hasSelectedClass &&
    teachingSuggestion.targetPercent !== null &&
    teachingProgressPushState.status === "SUCCESS" &&
    Boolean(teachingProgressPushState.classId) &&
    teachingProgressPushState.classId === selectedClassId &&
    teachingProgressPushState.sessionNumber === selectedSessionNumber &&
    teachingProgressPushState.targetPercent === teachingSuggestion.targetPercent;

  const effectiveComboTeachingResult =
    hasSelectedClass &&
    selectedSessionNumber === 14 &&
    teachingProgressPushState.status !== "IDLE" &&
    Boolean(teachingProgressPushState.classId) &&
    teachingProgressPushState.classId === selectedClassId &&
    teachingProgressPushState.sessionNumber === 14
      ? teachingProgressPushState
      : session14ComboStatus.teachingProgressResult;

  const comboTeachingResult = effectiveComboTeachingResult;
  const isComboTeachingConfirmed =
    selectedSessionNumber === 14 &&
    isComboForCurrentClass &&
    teachingSuggestion.targetPercent !== null &&
    comboTeachingResult?.status === "SUCCESS" &&
    Boolean(comboTeachingResult.classId) &&
    comboTeachingResult.classId === selectedClassId &&
    comboTeachingResult.sessionNumber === 14 &&
    comboTeachingResult.targetPercent === teachingSuggestion.targetPercent;

  const isLocalTeachingPushConfirmed =
    hasSelectedClass &&
    teachingSuggestion.targetPercent !== null &&
    teachingPushState.classId === selectedClassId &&
    teachingPushState.sessionNumber === selectedSessionNumber &&
    teachingPushState.verifiedPercent === teachingSuggestion.targetPercent;

  const isTeachingProgressConfirmedForContext =
    isTeachingPushStateConfirmed ||
    isComboTeachingConfirmed ||
    isLocalTeachingPushConfirmed;

  const comboReportCardResult = session14ComboStatus.reportCardResult;
  const isReportCardConfirmedForContext =
    selectedSessionNumber === 14 &&
    isComboForCurrentClass &&
    comboReportCardResult?.status === "SUCCESS" &&
    Boolean(comboReportCardResult.classId) &&
    comboReportCardResult.classId === selectedClassId;

  const showTeachingProgressFallback =
    teachingSuggestion.shouldShow && !isTeachingProgressConfirmedForContext;
  const showReportCardFallback =
    showSession14ReportCardHandoff && !isReportCardConfirmedForContext;

  const handleQuickUpdateTeachingProgress = async () => {
    if (
      isSessionLoadLocked ||
      mainStep3Running ||
      isAnyOperationBusy ||
      isSubstituteClass ||
      !selectedClassId ||
      !teachingSuggestion.shouldShow ||
      teachingSuggestion.milestoneTaskCount === null ||
      (selectedSessionNumber === 14 && !session14EvalReadyForHandoff) ||
      teachingPushState.loading ||
      teachingProgressPushState.status === "RUNNING"
    ) {
      return;
    }
    const reqSeq = ++pushReqSeqRef.current;
    const reqClassId = selectedClassId;
    const reqSessionNumber = selectedSessionNumber;
    const reqTargetPercent = teachingSuggestion.targetPercent;
    const reqMilestoneCount = teachingSuggestion.milestoneTaskCount as 3 | 4 | 5;
    const verifiedCountForApi = isExemptSession14ReadyForTeaching
      ? targetCheckStudentIds.length
      : verifiedSpckCountForCurrentSession;
    const expectedRosterCountForApi = isExemptSession14ReadyForTeaching
      ? targetCheckStudentIds.length
      : expectedPresentRosterCount || verifiedSpckCountForCurrentSession;

    setTeachingPushState({
      classId: reqClassId,
      sessionNumber: reqSessionNumber,
      loading: true,
      verifiedPercent: null,
      updatedCount: null,
      error: null,
    });
    try {
      let result: SpckTeachingProgressPushResultUI;
      if (typeof pushTeachingProgressInternal === "function") {
        result = await pushTeachingProgressInternal(
          reqClassId,
          reqMilestoneCount,
          reqSessionNumber,
          {
            verifiedSpckCount: verifiedCountForApi,
            expectedRosterCount: expectedRosterCountForApi,
            fromFallbackButton: true,
          }
        );
      } else {
        const res = await fetch("/api/teaching-projects/progress", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            classCode: reqClassId,
            milestoneTaskCount: reqMilestoneCount,
            resetOthers: false,
            allowDecrease: false,
            verifiedSpckCount: verifiedCountForApi,
            expectedRosterCount: expectedRosterCountForApi,
          }),
        });
        const data = await res.json().catch(() => null);
        const isConfirmedOk = Boolean(
          res.ok &&
            data !== null &&
            typeof data === "object" &&
            !Array.isArray(data) &&
            data.success === true
        );
        result = isConfirmedOk
          ? {
              classId: reqClassId,
              sessionNumber: reqSessionNumber,
              status: "SUCCESS",
              targetPercent: reqTargetPercent,
              updatedCount:
                typeof data.updatedCount === "number" ? data.updatedCount : null,
              message: data.message ?? null,
            }
          : {
              classId: reqClassId,
              sessionNumber: reqSessionNumber,
              status: "WARNING",
              targetPercent: reqTargetPercent,
              updatedCount: null,
              message:
                (data !== null &&
                  typeof data === "object" &&
                  !Array.isArray(data) &&
                  typeof data.error === "string" &&
                  data.error.trim()) ||
                "Chưa xác nhận được kết quả từ Teaching — vui lòng kiểm tra hoặc thử lại",
            };
      }
      if (pushReqSeqRef.current !== reqSeq) {
        return;
      }
      if (result.status === "IDLE") {
        setTeachingPushState({
          classId: reqClassId,
          sessionNumber: reqSessionNumber,
          loading: false,
          verifiedPercent: null,
          updatedCount: null,
          error: null,
        });
        return;
      }
      if (result.status !== "SUCCESS") {
        setTeachingPushState({
          classId: reqClassId,
          sessionNumber: reqSessionNumber,
          loading: false,
          verifiedPercent: null,
          updatedCount: null,
          error:
            result.message ||
            "Chưa xác nhận được kết quả từ Teaching — vui lòng kiểm tra hoặc thử lại",
        });
        return;
      }
      setTeachingPushState({
        classId: reqClassId,
        sessionNumber: reqSessionNumber,
        loading: false,
        verifiedPercent: reqTargetPercent,
        updatedCount: result.updatedCount ?? null,
        error: null,
      });
    } catch (err) {
      if (pushReqSeqRef.current !== reqSeq) {
        return;
      }
      setTeachingPushState({
        classId: reqClassId,
        sessionNumber: reqSessionNumber,
        loading: false,
        verifiedPercent: null,
        updatedCount: null,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };

  useEffect(() => {
    const handleFocusIn = (e: FocusEvent) => {
      const target = e.target;
      if (!(target instanceof HTMLElement)) return;
      const bar = document.querySelector(".spck-clean-sticky-submit");
      if (!bar || bar.contains(target)) return;
      const elRect = target.getBoundingClientRect();
      const barRect = bar.getBoundingClientRect();
      if (
        elRect.width > 0 &&
        elRect.height > 0 &&
        elRect.bottom > barRect.top - 8 &&
        elRect.top < barRect.bottom + 8
      ) {
        const delta = elRect.bottom - (barRect.top - 24);
        if (delta > 0) {
          window.scrollBy(0, delta);
        }
      }
    };
    document.addEventListener("focusin", handleFocusIn, true);
    return () => {
      document.removeEventListener("focusin", handleFocusIn, true);
    };
  }, []);

  return (
    <div className="spck-clean-sticky-submit sticky bottom-3 z-20 px-4 py-2.5 rounded-xl space-y-2">
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="text-sm font-extrabold text-white">
            Nộp Trọn Gói Buổi {selectedSessionNumber}
          </h2>
          {assignedRows.length > 0 && (
            <span className="spck-pill-success px-2 py-0.5 rounded-full text-[11px] font-semibold">
              Đã xác minh LMS B.{selectedSessionNumber}:{" "}
              {verifiedSpckCountForCurrentSession}/
              {Math.max(
                0,
                assignedRows.length - absentExemptRowsForCurrentSession.length
              )}{" "}
              HV
              {absentExemptRowsForCurrentSession.length > 0
                ? ` (Miễn nộp ${absentExemptRowsForCurrentSession.length} vắng)`
                : ""}
            </span>
          )}
          {Object.keys(skippedUnreadyByStudent).length > 0 && (
            <span className="spck-pill-error px-2 py-0.5 rounded-full text-[11px] font-bold">
              🚨 {Object.keys(skippedUnreadyByStudent).length} HV chờ nộp bù sau
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2.5 shrink-0">
          {isComboForCurrentClass &&
            session14ComboStatus.spckSummary &&
            session14ComboStatus.spckSummary.retryStudentIds.length > 0 && (
              <button
                type="button"
                data-testid="s14-combo-retry-failed-btn"
                onClick={() =>
                  handleSubmitSession14Combo(
                    session14ComboStatus.spckSummary!.retryStudentIds,
                    "spck_only"
                  )
                }
                disabled={isAnyOperationBusy || isSessionLoadLocked}
                className="spck-pill-warning flex items-center space-x-1.5 px-3.5 py-2 rounded-xl disabled:opacity-50 text-xs font-bold transition-colors cursor-pointer"
              >
                <RefreshCw
                  className={`w-3.5 h-3.5 ${uploading ? "animate-spin" : ""}`}
                />
                <span>
                  🔄 Thử lại riêng phần Sản phẩm (
                  {session14ComboStatus.spckSummary.retryStudentIds.length})
                </span>
              </button>
            )}

          {isComboForCurrentClass &&
            session14ComboStatus.evalRetryStudentIds.length > 0 && (
              <button
                type="button"
                data-testid="s14-combo-retry-failed-btn"
                onClick={() =>
                  handleSubmitSession14Combo(
                    session14ComboStatus.evalRetryStudentIds,
                    "eval_only"
                  )
                }
                disabled={isAnyOperationBusy || isSessionLoadLocked}
                className="spck-pill-warning flex items-center space-x-1.5 px-3.5 py-2 rounded-xl disabled:opacity-50 text-xs font-bold transition-colors cursor-pointer"
              >
                <RefreshCw
                  className={`w-3.5 h-3.5 ${
                    uploadingS14EvalLms ? "animate-spin" : ""
                  }`}
                />
                <span>
                  🔄 Thử lại riêng phần Đánh giá (
                  {session14ComboStatus.evalRetryStudentIds.length})
                </span>
              </button>
            )}

          {selectedSessionNumber !== 14 &&
            lastSubmissionSummary &&
            (!lastSubmissionSummary.classId ||
              lastSubmissionSummary.classId === selectedClassId) &&
            lastSubmissionSummary.retryStudentIds.length > 0 && (
              <button
                type="button"
                onClick={() =>
                  handleApproveAndUpload(
                    lastSubmissionSummary.retryStudentIds,
                    true,
                    lastSubmissionSummary.sessionNumber
                  )
                }
                disabled={isAnyOperationBusy || isSessionLoadLocked}
                className="spck-pill-warning flex items-center space-x-1.5 px-4 py-2 rounded-xl disabled:opacity-50 text-xs font-bold transition-colors cursor-pointer"
              >
                <RefreshCw
                  className={`w-4 h-4 ${uploading ? "animate-spin" : ""}`}
                />
                <span>
                  Thử lại {lastSubmissionSummary.retryStudentIds.length} bài chưa nộp — Buổi{" "}
                  {lastSubmissionSummary.sessionNumber}
                </span>
              </button>
            )}
        </div>
      </div>

      {/* Kết quả cập nhật Tiến độ Teaching tự động cho Buổi 12 & 13 */}
      {!isSubstituteClass &&
        selectedSessionNumber !== 14 &&
        hasSelectedClass &&
        teachingProgressPushState.status !== "IDLE" &&
        teachingProgressPushState.classId === selectedClassId &&
        teachingProgressPushState.sessionNumber === selectedSessionNumber && (
          <div
            className={`px-3 py-2 rounded-lg border text-xs flex items-center justify-between gap-2 ${
              teachingProgressPushState.status === "SUCCESS"
                ? "bg-emerald-950/40 border-emerald-700/60 text-emerald-200"
                : teachingProgressPushState.status === "RUNNING"
                ? "bg-amber-950/40 border-amber-600/50 text-amber-200"
                : "bg-amber-950/50 border-amber-500/60 text-amber-200"
            }`}
          >
            <span>
              {teachingProgressPushState.status === "SUCCESS"
                ? `✅ Teaching: ${teachingProgressPushState.message}`
                : teachingProgressPushState.status === "RUNNING"
                ? `⏳ ${teachingProgressPushState.message}`
                : `⚠️ ${teachingProgressPushState.message}`}
            </span>
          </div>
        )}

      {/* Bảng tiến trình liên hoàn Buổi 14 (Lớp thường: 4 bước; Lớp Dạy thay: chỉ 2 bước LMS) */}
      {isComboForCurrentClass && (
        <div
          data-testid="s14-combo-steps-grid"
          className={`spck-clean-subbar p-3 rounded-xl grid grid-cols-1 md:grid-cols-2 ${
            isSubstituteClass ? "" : "xl:grid-cols-4"
          } gap-2.5 text-xs`}
        >
          <div className="p-2.5 rounded-lg bg-slate-900 border border-slate-800">
            <div className="font-bold text-emerald-300">
              [1/{isSubstituteClass ? 2 : 4}] Sản phẩm SPCK (Cột 3 LMS)
            </div>
            <div className="text-slate-300 mt-0.5">
              {isSpckExemptClass
                ? "Miễn SPCK (PTB / CSB)"
                : session14ComboStatus.currentPhase === "spck"
                ? "⏳ Đang duyệt & nộp Sản phẩm SPCK..."
                : session14ComboStatus.spckSummary
                ? `✓ Đã xác minh ${session14ComboStatus.spckSummary.verifiedItems.length}/${session14ComboStatus.spckSummary.totalSelected} HV${
                    session14ComboStatus.spckSummary.retryStudentIds.length > 0
                      ? ` (${session14ComboStatus.spckSummary.retryStudentIds.length} lỗi)`
                      : ""
                  }`
                : "Đã bỏ qua / Đã nộp trước đó"}
            </div>
          </div>

          <div className="p-2.5 rounded-lg bg-slate-900 border border-slate-800">
            <div className="font-bold text-blue-300">
              [2/{isSubstituteClass ? 2 : 4}] Đánh giá + Summary (Cột 2 LMS)
            </div>
            <div className="text-slate-300 mt-0.5">
              {session14ComboStatus.currentPhase === "eval"
                ? "⏳ Đang đẩy Điểm Demo, ĐNL, Summary & Thư 3 phần..."
                : session14ComboStatus.currentPhase === "spck"
                ? "Chờ sau bước 1..."
                : `✓ Đã xác minh ${session14ComboStatus.evalVerifiedCount} HV${
                    session14ComboStatus.classSummaryVerified
                      ? " + Summary ✓"
                      : ""
                  }${
                    session14ComboStatus.evalRetryStudentIds.length > 0
                      ? ` (${session14ComboStatus.evalRetryStudentIds.length} lỗi)`
                      : ""
                  }`}
              {session14ComboStatus.evalErrorMessage && (
                <span className="block text-rose-300 mt-0.5">
                  {session14ComboStatus.evalErrorMessage}
                </span>
              )}
            </div>
          </div>

          {!isSubstituteClass && (
            <>
              <div className="p-2.5 rounded-lg bg-slate-900 border border-slate-800">
                <div className="font-bold text-indigo-300">
                  [3/4] Tiến độ dự án Teaching (100%)
                </div>
                <div className="text-slate-300 mt-0.5">
                  {session14ComboStatus.currentPhase === "teaching_progress" ||
                  effectiveComboTeachingResult?.status === "RUNNING"
                    ? "⏳ Đang đẩy tiến độ dự án 100%..."
                    : effectiveComboTeachingResult
                    ? effectiveComboTeachingResult.status === "SUCCESS"
                      ? "✓ Đã cập nhật 100% trên Teaching"
                      : `⚠️ ${effectiveComboTeachingResult.message}`
                    : session14ComboStatus.running
                    ? "Chờ sau bước LMS..."
                    : "Chưa chạy"}
                </div>
              </div>

              <div className="p-2.5 rounded-lg bg-slate-900 border border-slate-800">
                <div className="font-bold text-amber-300">
                  [4/4] Phiếu điểm cuối khóa Teaching
                </div>
                <div className="text-slate-300 mt-0.5">
                  {session14ComboStatus.currentPhase === "report_card"
                    ? "⏳ Đang quét điểm LMS & đồng bộ sang Teaching..."
                    : session14ComboStatus.reportCardResult
                    ? session14ComboStatus.reportCardResult.status === "SUCCESS"
                      ? `✓ Đã đồng bộ ${
                          session14ComboStatus.reportCardResult
                            .matchedStudentCount ?? ""
                        } HV sang Teaching`
                      : `⚠️ ${
                          session14ComboStatus.reportCardResult.warningMessage ||
                          "Cần kiểm tra trên Teaching"
                        }`
                    : session14ComboStatus.running
                    ? "Chờ sau bước 3..."
                    : "Chưa chạy"}
                </div>
              </div>
            </>
          )}
        </div>
      )}

      {/* Detailed Batch Submission Result Card */}
      {lastSubmissionSummary &&
        (!lastSubmissionSummary.classId ||
          lastSubmissionSummary.classId === selectedClassId) && (
        <div className="p-4 rounded-xl bg-slate-950 border border-slate-800 space-y-3 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-slate-800">
            <div className="font-bold text-white flex flex-wrap items-center gap-2">
              <span>
                📊 Kết quả đợt nộp Buổi {lastSubmissionSummary.sessionNumber} (Lúc{" "}
                {lastSubmissionSummary.completedAt}):
              </span>
              <span
                className={`px-2 py-0.5 rounded ${
                  lastSubmissionSummary.verifiedItems.length ===
                    lastSubmissionSummary.totalSelected &&
                  lastSubmissionSummary.failedItems.length === 0 &&
                  lastSubmissionSummary.skippedItems.length === 0
                    ? "bg-emerald-500/20 text-emerald-300 border border-emerald-600"
                    : "bg-amber-500/20 text-amber-300 border border-amber-600"
                }`}
              >
                Đã nộp {lastSubmissionSummary.verifiedItems.length}/
                {lastSubmissionSummary.totalSelected} —{" "}
                {Math.max(
                  0,
                  lastSubmissionSummary.totalSelected -
                    lastSubmissionSummary.verifiedItems.length
                )}{" "}
                bài chưa nộp
              </span>
            </div>
            <button
              type="button"
              onClick={() => setLastSubmissionSummary(null)}
              className="text-slate-400 hover:text-slate-200 underline cursor-pointer"
            >
              Ẩn bảng kết quả
            </button>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
            {/* Verified List */}
            <div className="p-3 rounded-lg bg-emerald-950/25 border border-emerald-800/60 space-y-1.5">
              <div className="font-bold text-emerald-300">
                ✅ Thành công ({lastSubmissionSummary.verifiedItems.length}/
                {lastSubmissionSummary.totalSelected})
              </div>
              {lastSubmissionSummary.verifiedItems.length === 0 ? (
                <div className="text-slate-500">Chưa có bài nào hoàn tất trong đợt này.</div>
              ) : (
                <ul className="space-y-1 text-emerald-200">
                  {lastSubmissionSummary.verifiedItems.map((item) => (
                    <li key={item.studentId}>
                      • {item.studentName} ({item.studentId})
                    </li>
                  ))}
                </ul>
              )}
            </div>

            {/* Skipped List */}
            <div className="p-3 rounded-lg bg-amber-950/25 border border-amber-800/60 space-y-1.5">
              <div className="font-bold text-amber-300">
                ⚠️ Bị bỏ qua ({lastSubmissionSummary.skippedItems.length})
              </div>
              {lastSubmissionSummary.skippedItems.length === 0 ? (
                <div className="text-slate-500">Không có bài nào bị bỏ qua.</div>
              ) : (
                <ul className="space-y-1 text-amber-200">
                  {lastSubmissionSummary.skippedItems.map((item) => (
                    <li key={item.studentId}>
                      • <strong>{item.studentName}:</strong> {item.reason}
                    </li>
                  ))}
                </ul>
              )}
            </div>

            {/* Failed List */}
            <div className="p-3 rounded-lg bg-rose-950/25 border border-rose-800/60 space-y-1.5">
              <div className="font-bold text-rose-300">
                ❌ Lỗi khi nộp ({lastSubmissionSummary.failedItems.length})
              </div>
              {lastSubmissionSummary.failedItems.length === 0 ? (
                <div className="text-slate-500">Không có bài nào gặp lỗi.</div>
              ) : (
                <ul className="space-y-1 text-rose-200">
                  {lastSubmissionSummary.failedItems.map((item) => (
                    <li key={item.studentId}>
                      • <strong>{item.studentName}:</strong> {item.reason}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        </div>
      )}

      {/* S6.2 & S6.3: Compact Next-Action Strip after VERIFIED SPCK / Session 14 Submission */}
      {!uploading &&
        !session14ComboStatus.running &&
        isSubstituteClass &&
        isLmsReadyForHandoff && (
          <div
            data-testid="s6-substitute-lms-only-complete-banner"
            className="spck-pill-success px-3 py-2 rounded-lg text-xs font-bold flex items-center gap-2"
          >
            <CheckCircle2 className="w-4 h-4 shrink-0" />
            <span>
              🔁 Lớp Dạy Thay — Đã xong phần MindX LMS (không đụng Teaching)
            </span>
          </div>
        )}

      {!uploading &&
        !session14ComboStatus.running &&
        !isSubstituteClass &&
        (showTeachingProgressFallback || showReportCardFallback) && (
          <div
            data-testid="s6-post-spck-suggestion-banner"
            className="spck-handoff-strip px-3 py-2 rounded-lg space-y-2 text-xs"
          >
            <div className="flex flex-col md:flex-row md:items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                <TrendingUp className="w-3.5 h-3.5 shrink-0" />
                <span className="font-bold">
                  Đồng bộ tiếp:
                </span>
              </div>

              <div className="flex flex-wrap items-center gap-2 shrink-0">
                {showTeachingProgressFallback && (
                  <button
                    type="button"
                    data-testid="s6-push-teaching-progress-btn"
                    onClick={() =>
                      !isSessionLoadLocked &&
                      void handleQuickUpdateTeachingProgress()
                    }
                    disabled={
                      teachingPushState.loading ||
                      teachingProgressPushState.status === "RUNNING" ||
                      mainStep3Running ||
                      isAnyOperationBusy ||
                      isSessionLoadLocked
                    }
                    className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-white text-xs font-bold shadow-xs transition-colors cursor-pointer"
                  >
                    {teachingPushState.loading ||
                    teachingProgressPushState.status === "RUNNING" ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <TrendingUp className="w-3.5 h-3.5" />
                    )}
                    <span>{teachingSuggestion.buttonText}</span>
                  </button>
                )}

                {showReportCardFallback && (
                  <a
                    data-testid="s6-open-report-card-link"
                    href={`/homework-grader?classId=${encodeURIComponent(
                      selectedClassId
                    )}&autoScan=1`}
                    className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-sky-700 hover:bg-sky-800 text-white text-xs font-bold shadow-xs transition-colors"
                  >
                    <span>
                      {isComboForCurrentClass &&
                      comboReportCardResult === null &&
                      isComboTeachingConfirmed
                        ? "📋 Có đánh giá mới · Mở Phiếu điểm"
                        : "📋 Mở Phiếu điểm → Quét"}
                    </span>
                    <ExternalLink className="w-3.5 h-3.5" />
                  </a>
                )}
              </div>
            </div>

            {teachingPushState.error &&
              teachingPushState.classId === selectedClassId &&
              teachingPushState.sessionNumber === selectedSessionNumber && (
              <div className="spck-pill-error px-2.5 py-1.5 rounded-md flex flex-wrap items-center justify-between gap-2">
                <span>⚠️ {teachingPushState.error}</span>
                <a
                  href={`/teaching-projects?classId=${encodeURIComponent(selectedClassId)}`}
                  className="underline font-bold hover:opacity-80"
                >
                  Mở Màn 5 (Dự án Teaching) &rarr;
                </a>
              </div>
            )}
          </div>
        )}

      {!uploading &&
        !session14ComboStatus.running &&
        !isSubstituteClass &&
        hasSelectedClass &&
        teachingPushState.classId === selectedClassId &&
        teachingPushState.sessionNumber === selectedSessionNumber &&
        teachingPushState.verifiedPercent !== null &&
        (selectedSessionNumber === 14 || !isTeachingPushStateConfirmed) && (
          <div className="spck-pill-success px-2.5 py-1.5 rounded-md text-xs font-semibold flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 shrink-0" />
            <span>
              ✅ Đã cập nhật tiến độ Teaching lên {teachingPushState.verifiedPercent}% thành công (Đã đối chiếu Read-after-Write
              {teachingPushState.updatedCount
                ? ` • ${teachingPushState.updatedCount} ô`
                : ""}
              ).
            </span>
          </div>
        )}
    </div>
  );
}
