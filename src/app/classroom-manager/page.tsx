"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import {
  refreshClassesFromLms,
  readSavedClassCode,
  writeSavedClassCode,
  type ClassPickerOption,
} from "@/components/class-picker";
import {
  ClassroomProjectorBoard,
  ClassroomSummaryModal,
  ClassroomTeacherTable,
  ClassroomToolbar,
  CourseAccumulationModal,
  type ClassroomSessionOption,
} from "@/components/classroom-manager";
import {
  applyAttendanceToggle,
  applyIssueAction,
  applyManualStarDelta,
  applyPraiseAction,
  reconcileTop3ClassMedals,
  toggleStudentTop3Medal,
  type ClassroomCourseAccumulationRow,
  type ClassroomIssueKey,
  type ClassroomPraiseKey,
  type ClassroomStudentState,
} from "@/lib/classroom/classroom-manager-helpers";
import { isRoboticsClassCodePure } from "@/lib/checkpoint/competency-specs";
import { StudentProgressDrawer } from "@/components/student-progress-drawer";

export default function ClassroomManagerPage() {
  const router = useRouter();

  const [classes, setClasses] = useState<ClassPickerOption[]>([]);
  const [classId, setClassId] = useState("");
  const [sessionNumber, setSessionNumber] = useState(1);
  const [sessions, setSessions] = useState<ClassroomSessionOption[]>([]);
  const [students, setStudents] = useState<ClassroomStudentState[]>([]);
  const [courseAccumulation, setCourseAccumulation] = useState<ClassroomCourseAccumulationRow[]>([]);

  const [isLoading, setIsLoading] = useState(true);
  const [isAutoSyncingClass, setIsAutoSyncingClass] = useState(false);
  const [isRefreshingClasses, setIsRefreshingClasses] = useState(false);
  const [isApplying, setIsApplying] = useState(false);
  const [isSyncingBtvn, setIsSyncingBtvn] = useState(false);
  const [saveIndicator, setSaveIndicator] = useState<"idle" | "saving" | "saved" | "error">("idle");
  const [errorBanner, setErrorBanner] = useState<string | null>(null);

  const [isProjectorMode, setIsProjectorMode] = useState(false);
  const [isSummaryOpen, setIsSummaryOpen] = useState(false);
  const [isAccumulationOpen, setIsAccumulationOpen] = useState(false);
  const [progressTarget, setProgressTarget] = useState<{
    studentId: string;
    fullName: string;
  } | null>(null);

  const studentsRef = useRef<ClassroomStudentState[]>([]);
  const activeScopeRef = useRef<{ classId: string; sessionNumber: number }>({
    classId: "",
    sessionNumber: 1,
  });
  const loadSeqRef = useRef(0);
  const autoSyncedClassesRef = useRef<Set<string>>(new Set());
  const localEditSeqRef = useRef(0);
  const dirtySeqByStudentRef = useRef<Map<string, number>>(new Map());
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const inFlightSaveRef = useRef<Promise<boolean> | null>(null);

  const applyServerState = useCallback(
    (data: any, options?: { preserveDirtyLocal?: boolean }) => {
      if (!data) return;
      const nextClasses = Array.isArray(data.runningClasses) ? data.runningClasses : [];
      const nextClassId = String(data.classId || "").trim().toUpperCase();
      const nextSessionNumber = Number(data.sessionNumber || 1);
      const nextSessions = Array.isArray(data.sessions) ? data.sessions : [];
      const nextAcc = Array.isArray(data.courseAccumulation) ? data.courseAccumulation : [];
      const incomingStudents = Array.isArray(data.students)
        ? (data.students as ClassroomStudentState[])
        : [];

      setClasses(nextClasses);
      setClassId(nextClassId);
      setSessionNumber(nextSessionNumber);
      setSessions(nextSessions);
      setCourseAccumulation(nextAcc);
      activeScopeRef.current = { classId: nextClassId, sessionNumber: nextSessionNumber };
      if (nextClassId) {
        writeSavedClassCode(nextClassId);
      }

      if (options?.preserveDirtyLocal && dirtySeqByStudentRef.current.size > 0) {
        const localById = new Map(studentsRef.current.map((s) => [s.studentId, s]));
        const merged = incomingStudents.map((srv) => {
          if (dirtySeqByStudentRef.current.has(srv.studentId)) {
            return localById.get(srv.studentId) || srv;
          }
          return srv;
        });
        studentsRef.current = merged;
        setStudents(merged);
      } else {
        studentsRef.current = incomingStudents;
        setStudents(incomingStudents);
      }
    },
    []
  );

  const fetchState = useCallback(
    async (targetClassId?: string, targetSessionNumber?: number) => {
      const reqId = ++loadSeqRef.current;
      setIsLoading(true);
      setErrorBanner(null);
      try {
        const qs = new URLSearchParams();
        if (targetClassId) qs.set("classId", targetClassId);
        if (targetSessionNumber) qs.set("sessionNumber", String(targetSessionNumber));
        const res = await fetch(`/api/classroom-manager/state?${qs.toString()}`);
        const json = await res.json();
        if (reqId !== loadSeqRef.current) return;
        if (!res.ok || !json?.success) {
          setErrorBanner(json?.error || "Không thể tải dữ liệu lớp học.");
          return;
        }
        applyServerState(json.data);

        const loadedClassId = String(json.data?.classId || "")
          .trim()
          .toUpperCase();
        const loadedStudents = Array.isArray(json.data?.students)
          ? json.data.students
          : [];
        if (
          loadedClassId &&
          loadedStudents.length === 0 &&
          !autoSyncedClassesRef.current.has(loadedClassId)
        ) {
          autoSyncedClassesRef.current.add(loadedClassId);
          setIsAutoSyncingClass(true);
          try {
            const syncRes = await fetch("/api/classes/substitute", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                action: "ensure_synced",
                classCode: loadedClassId,
              }),
            });
            const syncJson = await syncRes.json().catch(() => null);
            if (reqId !== loadSeqRef.current) return;
            if (syncRes.ok && syncJson?.success) {
              if (!syncJson.alreadySynced || (syncJson.studentsCount ?? 0) > 0) {
                setIsAutoSyncingClass(false);
                await fetchState(loadedClassId, targetSessionNumber);
                return;
              }
            } else if (syncJson?.error) {
              setErrorBanner(
                `Không thể tự động đồng bộ lớp ${loadedClassId}: ${syncJson.error}`
              );
            }
          } catch (syncErr: unknown) {
            if (reqId === loadSeqRef.current) {
              setErrorBanner(
                syncErr instanceof Error
                  ? syncErr.message
                  : `Lỗi kết nối khi tự động đồng bộ lớp ${loadedClassId}.`
              );
            }
          } finally {
            if (reqId === loadSeqRef.current) {
              setIsAutoSyncingClass(false);
            }
          }
        }
      } catch (err: unknown) {
        if (reqId !== loadSeqRef.current) return;
        setErrorBanner(err instanceof Error ? err.message : "Lỗi kết nối máy chủ.");
      } finally {
        if (reqId === loadSeqRef.current) {
          setIsLoading(false);
        }
      }
    },
    [applyServerState]
  );

  const flushPendingSaves = useCallback(async (): Promise<boolean> => {
    if (saveTimerRef.current !== null) {
      clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }

    while (inFlightSaveRef.current) {
      await inFlightSaveRef.current;
    }
    if (saveTimerRef.current !== null) {
      clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }

    const scope = activeScopeRef.current;
    if (!scope.classId || dirtySeqByStudentRef.current.size === 0) {
      return true;
    }

    const sentSeqByStudent = new Map(dirtySeqByStudentRef.current);
    const idsToSave = Array.from(sentSeqByStudent.keys());
    const currentById = new Map(studentsRef.current.map((s) => [s.studentId, s]));
    const items = idsToSave
      .map((id) => currentById.get(id))
      .filter((s): s is ClassroomStudentState => Boolean(s))
      .map((s) => ({
        studentId: s.studentId,
        attendanceStatus: s.attendanceStatus,
        stars: s.stars,
        medals: s.medals,
        praiseCounts: s.praiseCounts,
        issueCounts: s.issueCounts,
        teacherQuickNote: s.teacherQuickNote,
        expectedRowVer: typeof s.rowVer === "number" ? s.rowVer : 0,
      }));

    if (items.length === 0) {
      for (const sid of sentSeqByStudent.keys()) {
        dirtySeqByStudentRef.current.delete(sid);
      }
      return true;
    }

    setSaveIndicator("saving");
    const savePromise = (async (): Promise<boolean> => {
      try {
        const res = await fetch("/api/classroom-manager/save", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            classId: scope.classId,
            sessionNumber: scope.sessionNumber,
            items,
          }),
        });
        const json = await res.json();
        if (!res.ok || !json?.success) {
          setSaveIndicator("error");
          setErrorBanner(json?.error || "Không thể lưu thay đổi.");
          return false;
        }

        const resultMap = new Map<
          string,
          { studentId: string; staleIgnored?: boolean; rowVer?: number }
        >();
        for (const r of json.results || []) {
          if (r?.studentId) {
            resultMap.set(r.studentId, r);
          }
        }

        let hasStale = false;
        for (const [sid, sentSeq] of sentSeqByStudent.entries()) {
          const r = resultMap.get(sid);
          if (r?.staleIgnored) {
            hasStale = true;
            dirtySeqByStudentRef.current.delete(sid);
          } else if (dirtySeqByStudentRef.current.get(sid) === sentSeq) {
            dirtySeqByStudentRef.current.delete(sid);
          }
        }

        if (
          activeScopeRef.current.classId === scope.classId &&
          activeScopeRef.current.sessionNumber === scope.sessionNumber
        ) {
          const serverStudents = Array.isArray(json.data?.students)
            ? (json.data.students as ClassroomStudentState[])
            : [];
          const serverById = new Map(serverStudents.map((st) => [st.studentId, st]));

          if (dirtySeqByStudentRef.current.size === 0) {
            applyServerState(json.data);
          } else {
            const localById = new Map(studentsRef.current.map((st) => [st.studentId, st]));
            const baseList =
              Array.isArray(json.data?.students) && serverStudents.length > 0
                ? serverStudents
                : studentsRef.current;
            const nextStudents = baseList.map((srv) => {
              const resEntry = resultMap.get(srv.studentId);
              if (resEntry?.staleIgnored) {
                return serverById.get(srv.studentId) || srv;
              }
              if (dirtySeqByStudentRef.current.has(srv.studentId)) {
                const local = localById.get(srv.studentId);
                if (local) {
                  if (resEntry && !resEntry.staleIgnored && typeof resEntry.rowVer === "number") {
                    return { ...local, rowVer: resEntry.rowVer };
                  }
                  return local;
                }
              }
              return serverById.get(srv.studentId) || srv;
            });
            studentsRef.current = nextStudents;
            setStudents(nextStudents);
            if (Array.isArray(json.data?.courseAccumulation)) {
              setCourseAccumulation(json.data.courseAccumulation);
            }
            // Schedule follow-up flush for newly edited rows
            saveTimerRef.current = setTimeout(() => {
              void flushPendingSaves();
            }, 300);
          }
        }

        if (hasStale) {
          setSaveIndicator("error");
          setErrorBanner(
            "Dữ liệu vừa được cập nhật mới hơn từ tab khác; hệ thống đã đồng bộ lại bản mới nhất."
          );
          return false;
        }

        setSaveIndicator("saved");
        return true;
      } catch {
        setSaveIndicator("error");
        return false;
      }
    })();

    inFlightSaveRef.current = savePromise;
    try {
      return await savePromise;
    } finally {
      if (inFlightSaveRef.current === savePromise) {
        inFlightSaveRef.current = null;
      }
    }
  }, [applyServerState]);

  // Initial mount from URL params or localStorage
  useEffect(() => {
    let initialClass = "";
    let initialSession: number | undefined = undefined;
    try {
      if (typeof window !== "undefined") {
        const params = new URLSearchParams(window.location.search);
        const urlClass = String(
          params.get("classId") || params.get("classCode") || ""
        )
          .trim()
          .toUpperCase();
        const urlSess = Number(params.get("sessionNumber") || 0);
        initialClass = urlClass || readSavedClassCode();
        if (Number.isInteger(urlSess) && urlSess >= 1 && urlSess <= 14) {
          initialSession = urlSess;
        }
      }
    } catch {}
    void fetchState(initialClass || undefined, initialSession);

    return () => {
      if (saveTimerRef.current !== null) {
        clearTimeout(saveTimerRef.current);
      }
    };
  }, [fetchState]);

  const commitRosterMutation = useCallback(
    (draftedRows: ClassroomStudentState[], directStudentIds?: string[]) => {
      const reconciledRows = reconcileTop3ClassMedals(draftedRows);
      const prevById = new Map(studentsRef.current.map((s) => [s.studentId, s]));
      const changedStudentIds: string[] = [];

      const nextList = reconciledRows.map((updated) => {
        const prev = prevById.get(updated.studentId);
        if (!prev) return updated;
        if (prev === updated) return prev;

        const praiseChanged =
          JSON.stringify(prev.praiseCounts || {}) !== JSON.stringify(updated.praiseCounts || {});
        const issueChanged =
          JSON.stringify(prev.issueCounts || {}) !== JSON.stringify(updated.issueCounts || {});
        const didActuallyChange =
          prev.attendanceStatus !== updated.attendanceStatus ||
          prev.stars !== updated.stars ||
          prev.medals !== updated.medals ||
          prev.teacherQuickNote !== updated.teacherQuickNote ||
          praiseChanged ||
          issueChanged;

        if (!didActuallyChange) return prev;

        changedStudentIds.push(updated.studentId);
        const prevEffStars = prev.attendanceStatus === "ABSENT" ? 0 : prev.stars;
        const nextEffStars = updated.attendanceStatus === "ABSENT" ? 0 : updated.stars;
        const prevEffMedals = prev.attendanceStatus === "ABSENT" ? 0 : prev.medals;
        const nextEffMedals = updated.attendanceStatus === "ABSENT" ? 0 : updated.medals;
        const starDelta = nextEffStars - prevEffStars;
        const medalDelta = nextEffMedals - prevEffMedals;

        return {
          ...updated,
          courseTotalStars: Math.max(0, (prev.courseTotalStars ?? prevEffStars) + starDelta),
          courseTotalMedals: Math.max(0, (prev.courseTotalMedals ?? prevEffMedals) + medalDelta),
        };
      });

      if (changedStudentIds.length === 0) return;

      const directSet =
        directStudentIds && directStudentIds.length > 0 ? new Set(directStudentIds) : null;
      const dirtyTargetIds = directSet
        ? changedStudentIds.filter((sid) => directSet.has(sid))
        : changedStudentIds;
      const idsToMarkDirty = dirtyTargetIds.length > 0 ? dirtyTargetIds : changedStudentIds;

      localEditSeqRef.current += 1;
      for (const sid of idsToMarkDirty) {
        dirtySeqByStudentRef.current.set(sid, localEditSeqRef.current);
      }
      setSaveIndicator("idle");
      studentsRef.current = nextList;
      setStudents(nextList);

      if (saveTimerRef.current !== null) {
        clearTimeout(saveTimerRef.current);
      }
      saveTimerRef.current = setTimeout(() => {
        void flushPendingSaves();
      }, 350);
    },
    [flushPendingSaves]
  );

  const mutateStudent = useCallback(
    (studentId: string, updater: (prev: ClassroomStudentState) => ClassroomStudentState) => {
      let didUpdateTarget = false;
      const draftedList = studentsRef.current.map((stu) => {
        if (stu.studentId !== studentId) return stu;
        const updated = updater(stu);
        if (updated !== stu) didUpdateTarget = true;
        return updated;
      });
      if (!didUpdateTarget) return;
      commitRosterMutation(draftedList, [studentId]);
    },
    [commitRosterMutation]
  );

  const handleToggleTop3Medal = useCallback(
    (studentId: string, mode: "toggle" | "remove" = "toggle") => {
      const outcome = toggleStudentTop3Medal(studentsRef.current, studentId, mode);
      if (outcome.limitReachedError) {
        setErrorBanner(outcome.limitReachedError);
        return;
      }
      if (!outcome.changed) return;
      setErrorBanner(null);
      commitRosterMutation(outcome.rows, [studentId]);
    },
    [commitRosterMutation]
  );

  const handleClassChange = async (nextCode: string) => {
    const cleanCode = String(nextCode || "").trim().toUpperCase();
    if (!cleanCode || cleanCode === classId) return;
    setProgressTarget(null);
    await flushPendingSaves();
    dirtySeqByStudentRef.current.clear();
    await fetchState(cleanCode, undefined);
  };

  const handleSessionChange = async (nextSessionNum: number) => {
    if (!Number.isInteger(nextSessionNum) || nextSessionNum < 1 || nextSessionNum > 14) return;
    if (nextSessionNum === sessionNumber) return;
    await flushPendingSaves();
    dirtySeqByStudentRef.current.clear();
    await fetchState(classId || undefined, nextSessionNum);
  };

  const handleRefreshClasses = async () => {
    setIsRefreshingClasses(true);
    setErrorBanner(null);
    try {
      await flushPendingSaves();
      const res = await refreshClassesFromLms({ scope: "running" });
      if (!res.success) {
        setErrorBanner(res.error || "Không thể đồng bộ danh sách lớp từ LMS.");
        return;
      }
      await fetchState(classId || undefined, sessionNumber);
    } catch (err: unknown) {
      setErrorBanner(err instanceof Error ? err.message : "Lỗi làm mới danh sách lớp.");
    } finally {
      setIsRefreshingClasses(false);
    }
  };

  const handleApplyToComments = async () => {
    const reqClassId = classId;
    const reqSessionNumber = sessionNumber;
    if (!reqClassId || studentsRef.current.length === 0) return;
    const visibleIdsBeforeFlush = studentsRef.current
      .map((s) => s.studentId)
      .sort()
      .join("|");
    setIsApplying(true);
    setErrorBanner(null);
    try {
      const flushedOk = await flushPendingSaves();
      if (
        activeScopeRef.current.classId !== reqClassId ||
        activeScopeRef.current.sessionNumber !== reqSessionNumber
      ) {
        return;
      }
      if (!flushedOk) {
        setIsSummaryOpen(false);
        return;
      }

      const visibleIdsAfterFlush = studentsRef.current
        .map((s) => s.studentId)
        .sort()
        .join("|");
      if (visibleIdsAfterFlush !== visibleIdsBeforeFlush) {
        setIsSummaryOpen(false);
        setErrorBanner(
          "Danh sách học viên của lớp vừa thay đổi trong lúc lưu. Hệ thống đã cập nhật danh sách mới nhất — vui lòng kiểm tra trước khi chuyển sang Nhận xét."
        );
        return;
      }

      const payloadItems = studentsRef.current.map((s) => ({
        studentId: s.studentId,
        attendanceStatus: s.attendanceStatus,
        stars: s.stars,
        medals: s.medals,
        praiseCounts: s.praiseCounts,
        issueCounts: s.issueCounts,
        teacherQuickNote: s.teacherQuickNote,
        expectedRowVer: typeof s.rowVer === "number" ? s.rowVer : 0,
      }));

      const res = await fetch("/api/classroom-manager/apply-to-comments", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          classId: reqClassId,
          sessionNumber: reqSessionNumber,
          items: payloadItems,
          requireFullRoster: true,
        }),
      });
      const json = await res.json().catch(() => null);
      if (
        activeScopeRef.current.classId !== reqClassId ||
        activeScopeRef.current.sessionNumber !== reqSessionNumber
      ) {
        return;
      }
      if (!res.ok || !json?.success) {
        const isConflictReload =
          res.status === 409 ||
          Boolean(json?.conflict) ||
          Boolean(json?.rosterChanged) ||
          Number(json?.staleIgnoredCount || 0) > 0;
        const errMsg =
          json?.error ||
          (isConflictReload
            ? "Dữ liệu giờ học hoặc danh sách lớp vừa thay đổi ở tab khác. Hệ thống đã tải lại bản mới nhất — vui lòng kiểm tra trước khi chuyển sang Nhận xét."
            : "Không thể chuyển dữ liệu sang trang Nhận xét.");
        setIsSummaryOpen(false);
        if (isConflictReload) {
          dirtySeqByStudentRef.current.clear();
          await fetchState(reqClassId, reqSessionNumber);
          if (
            activeScopeRef.current.classId !== reqClassId ||
            activeScopeRef.current.sessionNumber !== reqSessionNumber
          ) {
            return;
          }
        }
        setErrorBanner(errMsg);
        return;
      }
      dirtySeqByStudentRef.current.clear();
      setIsSummaryOpen(false);
      router.push(
        json.targetUrl || `/session-comments?classCode=${encodeURIComponent(reqClassId)}`
      );
    } catch (err: unknown) {
      setIsSummaryOpen(false);
      setErrorBanner(err instanceof Error ? err.message : "Lỗi kết nối khi chuyển trang.");
    } finally {
      setIsApplying(false);
    }
  };

  const handleSyncBtvn = async (forceLiveScrape = false) => {
    const reqClassId = classId;
    const reqSessionNumber = sessionNumber;
    if (!reqClassId || isRoboticsClassCodePure(reqClassId) || reqSessionNumber < 2 || isSyncingBtvn) {
      return;
    }

    setIsSyncingBtvn(true);
    setErrorBanner(null);
    try {
      const flushedOk = await flushPendingSaves();
      if (!flushedOk) {
        return;
      }

      const res = await fetch("/api/classroom-manager/sync-btvn", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          classId: reqClassId,
          sessionNumber: reqSessionNumber,
          ...(forceLiveScrape ? { forceLiveScrape: true } : {}),
        }),
      });
      const json = await res.json().catch(() => null);

      if (
        activeScopeRef.current.classId !== reqClassId ||
        activeScopeRef.current.sessionNumber !== reqSessionNumber
      ) {
        return;
      }

      if (!res.ok || !json?.success) {
        setErrorBanner(json?.error || "Không thể quét danh sách chưa nộp BTVN từ LMS.");
        return;
      }

      const unsubmittedIds: string[] = Array.isArray(json?.data?.unsubmittedStudentIds)
        ? json.data.unsubmittedStudentIds.map((id: unknown) => String(id || "").trim()).filter(Boolean)
        : [];
      const unsubmittedSet = new Set(unsubmittedIds);

      const affectedIds: string[] = [];
      const draftedList = studentsRef.current.map((stu) => {
        if (!unsubmittedSet.has(stu.studentId) || stu.attendanceStatus === "ABSENT") {
          return stu;
        }
        const prevCount = Math.max(0, Math.floor(Number(stu.issueCounts?.chua_btvn ?? 0)));
        const nextCount = Math.max(1, prevCount);
        if (nextCount === prevCount && stu.issueCounts?.chua_btvn === nextCount) {
          return stu;
        }
        affectedIds.push(stu.studentId);
        return {
          ...stu,
          issueCounts: {
            ...(stu.issueCounts || {}),
            chua_btvn: nextCount,
          },
        };
      });

      if (affectedIds.length > 0) {
        commitRosterMutation(draftedList, affectedIds);
        await flushPendingSaves();
      } else {
        setSaveIndicator("saved");
      }
    } catch (err: unknown) {
      setErrorBanner(err instanceof Error ? err.message : "Lỗi kết nối khi quét BTVN từ LMS.");
    } finally {
      setIsSyncingBtvn(false);
    }
  };

  return (
    <div className="space-y-3 py-1">
      {!isProjectorMode && (
        <ClassroomToolbar
          classes={classes}
          classId={classId}
          onClassChange={(code) => void handleClassChange(code)}
          onRefreshClasses={handleRefreshClasses}
          isRefreshingClasses={isRefreshingClasses}
          sessions={sessions}
          sessionNumber={sessionNumber}
          onSessionChange={(num) => void handleSessionChange(num)}
          isProjectorMode={isProjectorMode}
          onToggleProjector={() => setIsProjectorMode(true)}
          onOpenSummary={() => setIsSummaryOpen(true)}
          onSyncBtvn={(forceLive) => void handleSyncBtvn(forceLive)}
          isSyncingBtvn={isSyncingBtvn}
          saveIndicator={saveIndicator}
        />
      )}

      {errorBanner && (
        <div
          role="alert"
          className="cm-stat-err rounded-xl px-4 py-2.5 text-xs sm:text-sm font-bold flex items-center justify-between"
        >
          <span>{isProjectorMode ? "🔔" : "⚠️"} {errorBanner}</span>
          <button
            type="button"
            onClick={() => setErrorBanner(null)}
            className="px-2 py-0.5 rounded text-xs font-extrabold cursor-pointer"
          >
            ✕
          </button>
        </div>
      )}

      {(isLoading || isAutoSyncingClass) && students.length === 0 ? (
        <div className="cm-shell-card px-6 py-12 text-center text-sm font-semibold opacity-75">
          {isAutoSyncingClass
            ? `🔄 Đang tự động tải danh sách học viên & buổi học lớp ${classId} từ LMS...`
            : "Đang tải danh sách học viên & nhật ký giờ học..."}
        </div>
      ) : isProjectorMode ? (
        <ClassroomProjectorBoard
          classId={classId}
          sessionNumber={sessionNumber}
          students={students}
          onQuickStar={(id) => mutateStudent(id, (s) => applyPraiseAction(s, "phat_bieu", 1))}
          onToggleTop3Medal={(id) => handleToggleTop3Medal(id, "toggle")}
          onExitProjector={() => setIsProjectorMode(false)}
        />
      ) : (
        <ClassroomTeacherTable
          students={students}
          onToggleAttendance={(id) => mutateStudent(id, (s) => applyAttendanceToggle(s))}
          onManualStarDelta={(id, delta) =>
            mutateStudent(id, (s) => applyManualStarDelta(s, delta))
          }
          onPraise={(id, key: ClassroomPraiseKey, delta) => {
            if (key === "huy_hieu") {
              handleToggleTop3Medal(id, delta < 0 ? "remove" : "toggle");
              return;
            }
            mutateStudent(id, (s) => applyPraiseAction(s, key, delta));
          }}
          onIssue={(id, key: ClassroomIssueKey, delta) =>
            mutateStudent(id, (s) => applyIssueAction(s, key, delta))
          }
          onSaveQuickNote={(id, note) =>
            mutateStudent(id, (s) => ({ ...s, teacherQuickNote: note }))
          }
          onOpenProgress={(stu) =>
            setProgressTarget({ studentId: stu.studentId, fullName: stu.fullName })
          }
          onOpenAccumulation={() => setIsAccumulationOpen(true)}
          onApplyToComments={() => void handleApplyToComments()}
          isApplying={isApplying}
        />
      )}

      <ClassroomSummaryModal
        open={isSummaryOpen}
        classId={classId}
        sessionNumber={sessionNumber}
        students={students}
        onClose={() => setIsSummaryOpen(false)}
        onOpenAccumulation={() => {
          setIsSummaryOpen(false);
          setIsAccumulationOpen(true);
        }}
        onApplyToComments={() => void handleApplyToComments()}
        isApplying={isApplying}
      />

      <CourseAccumulationModal
        open={isAccumulationOpen}
        classId={classId}
        rows={courseAccumulation}
        onClose={() => setIsAccumulationOpen(false)}
      />

      <StudentProgressDrawer
        open={Boolean(progressTarget)}
        onClose={() => setProgressTarget(null)}
        classId={classId}
        studentId={progressTarget?.studentId || ""}
        studentName={progressTarget?.fullName || ""}
        upToSessionNumber={sessionNumber}
      />
    </div>
  );
}
