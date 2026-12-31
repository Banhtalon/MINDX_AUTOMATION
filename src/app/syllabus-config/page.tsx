"use client";

import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  BookOpen,
  CheckCircle2,
  ExternalLink,
  Loader2,
  Plus,
  QrCode,
  Save,
  Search,
  Tags,
  Trash2,
} from "lucide-react";
import { SyllabusQrModal } from "@/components/syllabus-qr-modal";
import {
  classifyCurriculumTrack,
  isSyllabusContentPendingVerification,
  type CurriculumTrack,
  type SyllabusContentStatus,
} from "@/lib/curriculum/course-progression";

interface CourseSessionBuildGuideItem {
  title: string;
  url: string;
}

interface CourseSessionItem {
  sessionNumber: number;
  topic: string;
  keyKnowledge: string[];
  homeworkBrief: string;
  studyMaterialsUrl?: string;
  studyMaterialsLabel?: string;
  slideUrl?: string;
  reviewDocUrl?: string;
  reviewDocLabel?: string;
  hardwareAndCommands?: string[];
  objectives?: string[];
  buildGuides?: CourseSessionBuildGuideItem[];
  parentDiscussionQuestions?: string[];
  studentBookPages?: string;
  contentStatus?: SyllabusContentStatus;
}

function getSafeExternalHttpUrl(raw?: string): string | null {
  const trimmed = String(raw || "").trim();
  if (!trimmed || /\s/.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return trimmed;
  } catch {
    return null;
  }
}

interface CourseSyllabusItem {
  courseCode: string;
  courseName: string;
  description: string;
  checkpointSessions?: number[];
  studyMaterialsUrl?: string;
  studyMaterialsLabel?: string;
  platform?: string;
  studentBookUrl?: string;
  studentBookLabel?: string;
  contentStatus?: SyllabusContentStatus;
  sessions: CourseSessionItem[];
}

function splitMultilineItems(raw: string): string[] {
  return String(raw || "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

function countSessionExtendedResources(sess: CourseSessionItem): number {
  let n = 0;
  if (sess.slideUrl?.trim()) n++;
  if (sess.reviewDocUrl?.trim()) n++;
  if (sess.studentBookPages?.trim()) n++;
  if (Array.isArray(sess.hardwareAndCommands) && sess.hardwareAndCommands.length > 0) n++;
  if (Array.isArray(sess.objectives) && sess.objectives.length > 0) n++;
  if (Array.isArray(sess.parentDiscussionQuestions) && sess.parentDiscussionQuestions.length > 0) n++;
  if (Array.isArray(sess.buildGuides) && sess.buildGuides.length > 0) n++;
  return n;
}

interface QuickTagItem {
  id: string;
  label: string;
  sentiment: "positive" | "constructive" | "neutral";
  role?: string;
  hint: string;
}

interface QuickTagCategoryItem {
  category: string;
  categoryName: string;
  track?: string;
  tags: QuickTagItem[];
}

interface DbBackupMetadataItem {
  fileName: string;
  backupKind: "HOT_ONLINE" | "READONLY_PRE_MIGRATION";
  createdAt: string;
  sizeBytes: number;
  sha256: string;
  tableCount: number;
  totalRows: number;
}

interface DbBackupListItem {
  fileName: string;
  sizeBytes: number;
  mtimeMs: number;
  metaStatus: "OK" | "MISSING" | "CORRUPT" | "SIZE_MISMATCH";
  valid: boolean;
  issues: string[];
  metadata: DbBackupMetadataItem | null;
}

interface DbBackupGuardInfo {
  allowed: boolean;
  status: "ALLOWED" | "MISSING" | "CORRUPT" | "LOCKED" | "WATERMARK_LAG" | "INVALID_DB_WATERMARKS";
  reason: string;
  locked: boolean;
  lockReason: string | null;
}

function formatBackupBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export default function SyllabusConfigPage() {
  const [activeTab, setActiveTab] = useState<"courses" | "quickTags">("courses");

  const [courses, rawSetCourses] = useState<CourseSyllabusItem[]>([]);
  const [selectedCourseIdx, setSelectedCourseIdx] = useState<number>(0);
  const [trackFilter, setTrackFilter] = useState<"all" | CurriculumTrack>("all");
  const [courseSearch, setCourseSearch] = useState<string>("");
  const [courseViewMode, setCourseViewMode] = useState<"edit" | "lookup">("edit");
  const [qrModal, setQrModal] = useState<{
    open: boolean;
    url: string;
    title: string;
    subtitle?: string;
  }>({ open: false, url: "", title: "" });

  const [quickTags, rawSetQuickTags] = useState<QuickTagCategoryItem[]>([]);

  const editVersionRef = React.useRef({
    courses: 0,
    quickTags: 0,
  });

  const serverRevisionRef = React.useRef<{
    courses: string;
    quickTags: string;
  }>({
    courses: "",
    quickTags: "",
  });

  const setCourses = useCallback((updater: React.SetStateAction<CourseSyllabusItem[]>) => {
    editVersionRef.current.courses += 1;
    rawSetCourses(updater);
  }, []);

  const setQuickTags = useCallback((updater: React.SetStateAction<QuickTagCategoryItem[]>) => {
    editVersionRef.current.quickTags += 1;
    rawSetQuickTags(updater);
  }, []);

  const [loading, setLoading] = useState<boolean>(true);
  const [savingSection, setSavingSection] = useState<string | null>(null);
  const [banner, setBanner] = useState<{
    type: "success" | "error";
    text: string;
  } | null>(null);

  // SQLite Backup & Restore Drill panel state (collapsed by default)
  const [backupLoadedOnce, setBackupLoadedOnce] = useState<boolean>(false);
  const [backupLoading, setBackupLoading] = useState<boolean>(false);
  const [backupBusyAction, setBackupBusyAction] = useState<"CREATE" | "RESTORE_DRILL" | null>(null);
  const [backupDbExists, setBackupDbExists] = useState<boolean>(false);
  const [backupDbFileName, setBackupDbFileName] = useState<string>("mindx_bot.db");
  const [backupDbSizeBytes, setBackupDbSizeBytes] = useState<number>(0);
  const [backupsList, setBackupsList] = useState<DbBackupListItem[]>([]);
  const [selectedDrillFile, setSelectedDrillFile] = useState<string>("");
  const [backupGuard, setBackupGuard] = useState<DbBackupGuardInfo | null>(null);
  const [backupFeedback, setBackupFeedback] = useState<{
    type: "success" | "error";
    text: string;
  } | null>(null);

  const loadBackupStatus = useCallback(async () => {
    setBackupLoading(true);
    try {
      const res = await fetch("/api/system/db-backup", { cache: "no-store" });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data || data.success !== true) {
        setBackupFeedback({
          type: "error",
          text: data?.error || "Không thể tải danh sách bản sao lưu cơ sở dữ liệu.",
        });
        return;
      }
      const nextList: DbBackupListItem[] = Array.isArray(data.backups) ? data.backups : [];
      setBackupDbExists(Boolean(data.dbExists));
      setBackupDbFileName(typeof data.dbFileName === "string" ? data.dbFileName : "mindx_bot.db");
      setBackupDbSizeBytes(typeof data.dbSizeBytes === "number" ? data.dbSizeBytes : 0);
      setBackupsList(nextList);
      setBackupGuard(data.guard && typeof data.guard === "object" ? data.guard : null);
      setSelectedDrillFile((prev) => {
        if (prev && nextList.some((b) => b.valid && b.fileName === prev)) {
          return prev;
        }
        return nextList.find((b) => b.valid)?.fileName || "";
      });
      setBackupLoadedOnce(true);
    } catch (err) {
      setBackupFeedback({
        type: "error",
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setBackupLoading(false);
    }
  }, []);

  const handleCreateDbBackup = async () => {
    if (backupBusyAction) return;
    setBackupBusyAction("CREATE");
    setBackupFeedback(null);
    try {
      const res = await fetch("/api/system/db-backup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "CREATE" }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data || data.success !== true) {
        setBackupFeedback({
          type: "error",
          text: data?.error || "Sao lưu cơ sở dữ liệu thất bại.",
        });
        return;
      }
      const nextList: DbBackupListItem[] = Array.isArray(data.backups) ? data.backups : [];
      setBackupDbExists(Boolean(data.dbExists));
      setBackupDbFileName(typeof data.dbFileName === "string" ? data.dbFileName : "mindx_bot.db");
      setBackupDbSizeBytes(typeof data.dbSizeBytes === "number" ? data.dbSizeBytes : 0);
      setBackupsList(nextList);
      setBackupGuard(data.guard && typeof data.guard === "object" ? data.guard : null);
      if (data.backup?.fileName) {
        setSelectedDrillFile(data.backup.fileName);
      }
      setBackupLoadedOnce(true);
      setBackupFeedback({
        type: "success",
        text: data.message || "Đã tạo bản sao lưu SQLite an toàn thành công.",
      });
    } catch (err) {
      setBackupFeedback({
        type: "error",
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setBackupBusyAction(null);
    }
  };

  const handleRunRestoreDrill = async () => {
    if (backupBusyAction) return;
    const validTarget =
      selectedDrillFile || backupsList.find((b) => b.valid)?.fileName || "";
    if (!validTarget) {
      setBackupFeedback({
        type: "error",
        text: "Chưa có bản sao lưu hợp lệ để kiểm tra khôi phục.",
      });
      return;
    }
    setBackupBusyAction("RESTORE_DRILL");
    setBackupFeedback(null);
    try {
      const res = await fetch("/api/system/db-backup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "RESTORE_DRILL", fileName: validTarget }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data || data.success !== true) {
        setBackupFeedback({
          type: "error",
          text: data?.error || "Kiểm tra khôi phục phát hiện lỗi.",
        });
        return;
      }
      setBackupFeedback({
        type: "success",
        text: data.message || "Diễn tập khôi phục đạt toàn vẹn 100%.",
      });
    } catch (err) {
      setBackupFeedback({
        type: "error",
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setBackupBusyAction(null);
    }
  };

  const loadAllConfigs = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch("/api/config?sections=courses,quickTags");
      const data = await res.json();
      if (!res.ok || !data.success) {
        setBanner({
          type: "error",
          text: data.error || "Không thể tải dữ liệu cấu hình hệ thống.",
        });
        return;
      }
      rawSetCourses(data.courses || []);
      rawSetQuickTags(data.quickTags || []);
      if (data.revisions && typeof data.revisions === "object") {
        if (typeof data.revisions.courses === "string") {
          serverRevisionRef.current.courses = data.revisions.courses;
        }
        if (typeof data.revisions.quickTags === "string") {
          serverRevisionRef.current.quickTags = data.revisions.quickTags;
        }
      }
    } catch (err) {
      setBanner({
        type: "error",
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadAllConfigs();
  }, [loadAllConfigs]);

  const handleSaveSection = async (section: "courses" | "quickTags") => {
    setSavingSection(section);
    setBanner(null);
    const versionAtSubmit = editVersionRef.current[section];
    try {
      const payload: Record<string, unknown> = { section };
      if (serverRevisionRef.current[section]) {
        payload.expectedRevision = serverRevisionRef.current[section];
      }
      if (section === "courses") {
        payload.courses = courses.map((course) => {
          const nextCourse: CourseSyllabusItem = {
            courseCode: course.courseCode,
            courseName: course.courseName,
            description: course.description,
            ...(course.checkpointSessions ? { checkpointSessions: course.checkpointSessions } : {}),
            ...(course.studyMaterialsUrl?.trim()
              ? { studyMaterialsUrl: course.studyMaterialsUrl.trim() }
              : {}),
            ...(course.studyMaterialsLabel?.trim()
              ? { studyMaterialsLabel: course.studyMaterialsLabel.trim() }
              : {}),
            ...(course.platform?.trim() ? { platform: course.platform.trim() } : {}),
            ...(course.studentBookUrl?.trim()
              ? { studentBookUrl: course.studentBookUrl.trim() }
              : {}),
            ...(course.studentBookLabel?.trim()
              ? { studentBookLabel: course.studentBookLabel.trim() }
              : {}),
            ...(course.contentStatus ? { contentStatus: course.contentStatus } : {}),
            sessions: course.sessions.map((sess) => {
              const cleanGuides = Array.isArray(sess.buildGuides)
                ? sess.buildGuides
                    .map((g) => ({
                      title: String(g?.title || "").trim(),
                      url: String(g?.url || "").trim(),
                    }))
                    .filter((g) => g.title || g.url)
                : [];
              const cleanHardware = Array.isArray(sess.hardwareAndCommands)
                ? sess.hardwareAndCommands.map((x) => String(x || "").trim()).filter(Boolean)
                : [];
              const cleanObjectives = Array.isArray(sess.objectives)
                ? sess.objectives.map((x) => String(x || "").trim()).filter(Boolean)
                : [];
              const cleanParentQs = Array.isArray(sess.parentDiscussionQuestions)
                ? sess.parentDiscussionQuestions.map((x) => String(x || "").trim()).filter(Boolean)
                : [];
              return {
                sessionNumber: sess.sessionNumber,
                topic: sess.topic,
                keyKnowledge: sess.keyKnowledge,
                homeworkBrief: sess.homeworkBrief,
                ...(sess.studyMaterialsUrl?.trim()
                  ? { studyMaterialsUrl: sess.studyMaterialsUrl.trim() }
                  : {}),
                ...(sess.studyMaterialsLabel?.trim()
                  ? { studyMaterialsLabel: sess.studyMaterialsLabel.trim() }
                  : {}),
                ...(sess.slideUrl?.trim() ? { slideUrl: sess.slideUrl.trim() } : {}),
                ...(sess.reviewDocUrl?.trim() ? { reviewDocUrl: sess.reviewDocUrl.trim() } : {}),
                ...(sess.reviewDocLabel?.trim()
                  ? { reviewDocLabel: sess.reviewDocLabel.trim() }
                  : {}),
                ...(cleanHardware.length > 0 ? { hardwareAndCommands: cleanHardware } : {}),
                ...(cleanObjectives.length > 0 ? { objectives: cleanObjectives } : {}),
                ...(cleanGuides.length > 0 ? { buildGuides: cleanGuides } : {}),
                ...(cleanParentQs.length > 0 ? { parentDiscussionQuestions: cleanParentQs } : {}),
                ...(sess.studentBookPages?.trim()
                  ? { studentBookPages: sess.studentBookPages.trim() }
                  : {}),
                ...(sess.contentStatus ? { contentStatus: sess.contentStatus } : {}),
              };
            }),
          };
          return nextCourse;
        });
      }
      if (section === "quickTags") payload.quickTags = quickTags;

      const res = await fetch("/api/config", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        setBanner({
          type: "error",
          text: data.error || "Không thể lưu cấu hình.",
        });
        return false;
      }

      if (typeof data.revision === "string" && data.revision) {
        serverRevisionRef.current[section] = data.revision;
      } else if (data.revisions && typeof data.revisions[section] === "string") {
        serverRevisionRef.current[section] = data.revisions[section];
      }

      if (data.courses && editVersionRef.current.courses === versionAtSubmit) {
        rawSetCourses(data.courses);
      }
      if (data.quickTags && editVersionRef.current.quickTags === versionAtSubmit) {
        rawSetQuickTags(data.quickTags);
      }

      setBanner({
        type: "success",
        text: data.message || "Đã lưu cấu hình thành công!",
      });
      return true;
    } catch (err) {
      setBanner({
        type: "error",
        text: err instanceof Error ? err.message : String(err),
      });
      return false;
    } finally {
      setSavingSection(null);
    }
  };

  const activeCourse = courses[selectedCourseIdx] || null;

  const trackCounts = useMemo(() => {
    const counts = { all: courses.length, coding: 0, robotics_vex: 0, robotics_lego: 0 };
    for (const c of courses) {
      const tr = classifyCurriculumTrack(c.courseCode, c.platform || c.courseName);
      counts[tr] += 1;
    }
    return counts;
  }, [courses]);

  const filteredCourseEntries = useMemo(() => {
    const q = courseSearch.trim().toLowerCase();
    return courses
      .map((course, idx) => ({
        course,
        idx,
        track: classifyCurriculumTrack(course.courseCode, course.platform || course.courseName),
      }))
      .filter(({ course, track }) => {
        if (trackFilter !== "all" && track !== trackFilter) return false;
        if (!q) return true;
        if (course.courseCode.toLowerCase().includes(q)) return true;
        if (course.courseName.toLowerCase().includes(q)) return true;
        if ((course.platform || "").toLowerCase().includes(q)) return true;
        return course.sessions.some((s) => (s.topic || "").toLowerCase().includes(q));
      });
  }, [courses, trackFilter, courseSearch]);

  const openQrForUrl = useCallback((url: string, title: string, subtitle?: string) => {
    const safeUrl = getSafeExternalHttpUrl(url);
    if (!safeUrl) return;
    setQrModal({ open: true, url: safeUrl, title, subtitle });
  }, []);

  return (
    <div className="space-y-4">
      {/* Header (Neo-Brutalism) */}
      <div className="p-4 sm:p-5 rounded-2xl mindx-hero flex flex-col lg:flex-row lg:items-center lg:justify-between gap-3">
        <div className="flex items-center space-x-3">
          <div className="neo-title-icon w-10 h-10 rounded-xl flex items-center justify-center shrink-0">
            <BookOpen className="w-5 h-5" />
          </div>
          <h1 className="text-xl sm:text-2xl font-black tracking-tight">
            Cài đặt Giáo trình &amp; Quick Tags
          </h1>
        </div>

        {/* Navigation Tabs */}
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            onClick={() => setActiveTab("courses")}
            className={`flex items-center space-x-1.5 px-4 py-2 rounded-xl text-xs cursor-pointer ${
              activeTab === "courses" ? "neo-tab-active" : "neo-tab-idle"
            }`}
          >
            <BookOpen className="w-4 h-4" />
            <span>Giáo trình ({courses.length})</span>
          </button>

          <button
            type="button"
            onClick={() => setActiveTab("quickTags")}
            className={`flex items-center space-x-1.5 px-4 py-2 rounded-xl text-xs cursor-pointer ${
              activeTab === "quickTags" ? "neo-tab-active" : "neo-tab-idle"
            }`}
          >
            <Tags className="w-4 h-4" />
            <span>Quick Tags ({quickTags.length})</span>
          </button>
        </div>
      </div>

      {/* Status Banner */}
      {banner && (
        <div
          className={`p-4 rounded-xl border text-sm flex items-center justify-between ${
            banner.type === "success"
              ? "bg-emerald-950/60 border-emerald-800 text-emerald-200"
              : "bg-rose-950/60 border-rose-800 text-rose-200"
          }`}
        >
          <div className="flex items-center space-x-2">
            {banner.type === "success" && <CheckCircle2 className="w-4 h-4 text-emerald-400" />}
            <span>{banner.text}</span>
          </div>
          <button
            type="button"
            onClick={() => setBanner(null)}
            className="text-xs underline ml-4 cursor-pointer"
          >
            Đóng
          </button>
        </div>
      )}

      {/* Collapsed SQLite Backup & Restore Drill Panel (MindX Neo-Brutalism) */}
      <details
        data-testid="db-backup-details"
        className="neo-details-bar rounded-xl px-4 py-2.5"
        onToggle={(e) => {
          if (e.currentTarget.open && !backupLoadedOnce && !backupLoading) {
            void loadBackupStatus();
          }
        }}
      >
        <summary className="cursor-pointer text-xs sm:text-sm font-black select-none flex flex-wrap items-center justify-between gap-2 text-[#0f172a] dark:text-[#fef3c7]">
          <span>💾 Sao lưu &amp; Kiểm định Cơ sở dữ liệu</span>
          <span className="text-xs font-extrabold text-slate-800 dark:text-amber-200">
            {backupLoadedOnce
              ? `${backupsList.filter((b) => b.valid).length} bản sao hợp lệ`
              : "Bấm để mở"}
          </span>
        </summary>

        <div className="mt-3 pt-2.5 border-t-2 border-[#0f172a]/20 dark:border-amber-500/40 space-y-2.5">
          {/* Scope Notice */}
          <div
            data-testid="db-backup-scope-notice"
            className="text-xs font-bold text-[#0f172a] dark:text-[#fef3c7]"
          >
            ⚠️ Chỉ sao lưu tệp cơ sở dữ liệu SQLite (<code>{backupDbFileName}</code>) — tách biệt hoàn toàn với ảnh, bài nộp SPCK và các tệp cấu hình JSON.
          </div>

          {/* Primary Actions Row */}
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              data-testid="db-backup-create-btn"
              onClick={handleCreateDbBackup}
              disabled={backupBusyAction !== null || backupLoading || (backupLoadedOnce && !backupDbExists)}
              title="Tạo bản sao lưu nóng SQLite (hỗ trợ WAL), kiểm tra toàn vẹn & lưu SHA-256"
              className="neo-btn-emerald px-3.5 py-2 rounded-xl text-xs font-black disabled:opacity-50 disabled:cursor-not-allowed flex items-center gap-1.5 cursor-pointer mindx-dark-keep"
            >
              {backupBusyAction === "CREATE" ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : null}
              <span>
                {backupBusyAction === "CREATE" ? "Đang sao lưu..." : "💾 Sao lưu ngay"}
              </span>
            </button>

            <button
              type="button"
              data-testid="db-backup-drill-btn"
              onClick={handleRunRestoreDrill}
              disabled={
                backupBusyAction !== null ||
                backupLoading ||
                backupsList.filter((b) => b.valid).length === 0
              }
              title="Diễn tập kiểm tra khôi phục trên bản sao tạm trong thư mục hệ thống — không đụng vào dữ liệu chính"
              className="neo-btn-blue px-3.5 py-2 rounded-xl text-xs font-black disabled:opacity-50 disabled:cursor-not-allowed flex items-center gap-1.5 cursor-pointer mindx-dark-keep"
            >
              {backupBusyAction === "RESTORE_DRILL" ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : null}
              <span>
                {backupBusyAction === "RESTORE_DRILL"
                  ? "Đang kiểm tra..."
                  : "🧪 Kiểm tra khôi phục"}
              </span>
            </button>

            {backupsList.filter((b) => b.valid).length > 1 && (
              <select
                aria-label="Chọn bản sao lưu để kiểm tra khôi phục"
                data-testid="db-backup-select"
                value={selectedDrillFile}
                onChange={(e) => setSelectedDrillFile(e.target.value)}
                disabled={backupBusyAction !== null}
                className="neo-select px-2.5 py-1.5 rounded-xl text-xs font-bold bg-white text-[#0f172a] dark:bg-[#0b1324] dark:text-[#f8fafc] border-2 border-[#0f172a] dark:border-slate-500"
              >
                {backupsList
                  .filter((b) => b.valid)
                  .map((item) => (
                    <option key={item.fileName} value={item.fileName}>
                      {item.fileName}
                    </option>
                  ))}
              </select>
            )}

            {backupLoadedOnce && (
              <span className="text-xs font-bold text-slate-800 dark:text-slate-200 ml-auto">
                {backupDbExists
                  ? `DB chính: ${formatBackupBytes(backupDbSizeBytes)}`
                  : "Chưa khởi tạo tệp DB"}
              </span>
            )}
          </div>

          {/* Action Feedback */}
          {backupFeedback && (
            <div
              data-testid="db-backup-feedback"
              role={backupFeedback.type === "error" ? "alert" : "status"}
              className={`px-3 py-2 rounded-lg border-2 text-xs font-extrabold ${
                backupFeedback.type === "success"
                  ? "bg-emerald-100 text-emerald-950 border-emerald-800 dark:bg-emerald-950 dark:text-emerald-100 dark:border-emerald-500"
                  : "bg-rose-100 text-rose-950 border-rose-800 dark:bg-rose-950 dark:text-rose-100 dark:border-rose-500"
              }`}
            >
              {backupFeedback.text}
            </div>
          )}

          {/* Outbound Dispatch Guard Status (only alert on hard lock / corruption / lag) */}
          {backupGuard &&
            (backupGuard.status === "LOCKED" ||
              backupGuard.status === "CORRUPT" ||
              backupGuard.status === "WATERMARK_LAG") && (
              <div
                data-testid="db-backup-guard-alert"
                role="alert"
                className="px-3 py-2 rounded-lg border-2 text-xs font-extrabold bg-rose-100 text-rose-950 border-rose-800 dark:bg-rose-950 dark:text-rose-100 dark:border-rose-500"
              >
                🔒 Chốt chống gửi trùng đang khóa Email &amp; Form: {backupGuard.reason}
              </div>
            )}

          {/* Recent Backups Compact List */}
          {backupLoading && !backupLoadedOnce ? (
            <div className="text-xs font-bold text-slate-800 dark:text-slate-200 flex items-center gap-1.5">
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
              <span>Đang đọc danh sách sao lưu...</span>
            </div>
          ) : backupsList.length > 0 ? (
            <ul
              data-testid="db-backup-list"
              className="divide-y divide-[#0f172a]/15 dark:divide-slate-700 text-xs"
            >
              {backupsList.slice(0, 7).map((item) => (
                <li
                  key={item.fileName}
                  className="py-1.5 flex flex-wrap items-center justify-between gap-2 text-[#0f172a] dark:text-slate-100"
                >
                  <span className="font-mono font-bold break-all">{item.fileName}</span>
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-semibold text-slate-800 dark:text-slate-200">
                      {formatBackupBytes(item.sizeBytes)}
                      {item.metadata
                        ? ` · ${item.metadata.tableCount} bảng / ${item.metadata.totalRows} dòng · #${item.metadata.sha256.slice(0, 8)}`
                        : ""}
                    </span>
                    <span
                      className={`px-2 py-0.5 rounded font-black border ${
                        item.valid
                          ? "bg-emerald-100 text-emerald-950 border-emerald-800 dark:bg-emerald-950 dark:text-emerald-100 dark:border-emerald-500"
                          : "bg-rose-100 text-rose-950 border-rose-800 dark:bg-rose-950 dark:text-rose-100 dark:border-rose-500"
                      }`}
                    >
                      {item.valid ? "✓ Hợp lệ" : `⚠ ${item.metaStatus}`}
                    </span>
                  </div>
                </li>
              ))}
            </ul>
          ) : backupLoadedOnce ? (
            <div className="text-xs font-bold text-slate-800 dark:text-slate-200">
              Chưa có bản sao lưu nào trong thư mục <code>backups/</code>.
            </div>
          ) : null}
        </div>
      </details>

      {loading ? (
        <div className="p-12 rounded-2xl mindx-card flex items-center justify-center space-x-3 text-slate-400">
          <Loader2 className="w-5 h-5 animate-spin text-orange-400" />
          <span>Đang tải dữ liệu cấu hình...</span>
        </div>
      ) : (
        <>
          {/* ========================================================= */}
          {/* TAB 1: QUẢN LÝ GIÁO TRÌNH KHÓA HỌC (COURSES SYLLABUS)      */}
          {/* ========================================================= */}
          {activeTab === "courses" && (
            <div className="space-y-4">
              {/* Single Sticky Top-of-Tab Save Bar for All Courses */}
              <div className="neo-section-card sticky top-16 z-20 px-4 py-3 rounded-2xl flex flex-wrap items-center justify-between gap-3">
                <div className="flex flex-wrap items-center gap-2 min-w-0">
                  <span className="neo-title-text text-xs sm:text-sm font-black">
                    Giáo trình ({courses.length} khóa)
                  </span>
                  {courses.length === 0 ? (
                    <span
                      data-testid="syllabus-empty-courses-prompt"
                      className="text-xs font-extrabold text-amber-800 dark:text-amber-300"
                    >
                      • Cần thêm ít nhất 1 khóa học trước khi lưu.
                    </span>
                  ) : (
                    <span className="text-xs font-semibold text-slate-600 dark:text-slate-300">
                      • Lưu chung toàn bộ danh sách khóa học
                    </span>
                  )}
                </div>

                <button
                  type="button"
                  data-testid="syllabus-save-all-courses-btn"
                  onClick={() => handleSaveSection("courses")}
                  disabled={savingSection === "courses" || courses.length === 0}
                  title={
                    courses.length === 0
                      ? "Cần thêm ít nhất 1 khóa học trước khi lưu giáo trình xuống hệ thống"
                      : "Lưu toàn bộ danh sách khóa học và các buổi học xuống hệ thống"
                  }
                  className="neo-btn-emerald px-4 py-2 rounded-xl text-xs sm:text-sm font-black disabled:opacity-50 disabled:cursor-not-allowed flex items-center gap-2 cursor-pointer mindx-dark-keep shrink-0"
                >
                  {savingSection === "courses" ? (
                    <Loader2 className="w-4 h-4 animate-spin" />
                  ) : null}
                  <span>
                    {savingSection === "courses"
                      ? "Đang lưu giáo trình..."
                      : "💾 Lưu toàn bộ giáo trình"}
                  </span>
                </button>
              </div>

              <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
              {/* Left Sidebar: Course List */}
              <div className="lg:col-span-4 p-5 rounded-2xl mindx-card space-y-4">
                <div className="flex items-center justify-between">
                  <h2 className="text-sm font-extrabold uppercase tracking-wider text-slate-300">
                    Danh sách Khóa học ({courses.length})
                  </h2>
                  <button
                    type="button"
                    onClick={() => {
                      const nextCode = `COURSE_${courses.length + 1}`;
                      const nextCourse: CourseSyllabusItem = {
                        courseCode: nextCode,
                        courseName: `Khóa học mới (${nextCode})`,
                        description: "Mô tả tóm tắt nội dung khóa học",
                        checkpointSessions: [5, 9],
                        sessions: [
                          {
                            sessionNumber: 1,
                            topic: "Buổi 1: Làm quen & Kiến thức nền tảng",
                            keyKnowledge: ["Khái niệm cơ bản", "Thực hành bài mẫu"],
                            homeworkBrief: "Hoàn thành bài tập buổi 1 trên LMS",
                          },
                        ],
                      };
                      setCourses((prev) => [...prev, nextCourse]);
                      setSelectedCourseIdx(courses.length);
                    }}
                    className="flex items-center space-x-1 px-3 py-1.5 rounded-lg bg-amber-600 hover:bg-amber-500 text-white text-xs font-bold shadow-sm cursor-pointer mindx-dark-btn"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    <span>Thêm khóa</span>
                  </button>
                </div>

                <div className="space-y-2.5">
                  <div className="relative">
                    <Search className="w-3.5 h-3.5 text-slate-500 dark:text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                    <input
                      type="search"
                      data-testid="syllabus-course-search"
                      value={courseSearch}
                      onChange={(e) => setCourseSearch(e.target.value)}
                      placeholder="Tìm mã khóa, tên khóa hoặc chủ đề..."
                      className="w-full pl-8 pr-3 py-1.5 rounded-xl text-xs font-bold bg-white text-[#0f172a] placeholder:text-[#475569] border-2 border-[#0f172a] shadow-[2px_2px_0px_#0f172a] dark:bg-[#0b1324] dark:text-[#f8fafc] dark:placeholder:text-[#94a3b8] dark:border-[#475569] dark:shadow-[2px_2px_0px_#020617]"
                    />
                  </div>

                  <div className="flex flex-wrap gap-1.5" role="group" aria-label="Lọc theo phân hệ khóa học">
                    {(
                      [
                        { id: "all", label: `Tất cả (${trackCounts.all})` },
                        { id: "coding", label: `Lập trình (${trackCounts.coding})` },
                        { id: "robotics_vex", label: `Robotics VEX (${trackCounts.robotics_vex})` },
                        { id: "robotics_lego", label: `LEGO 4+ (${trackCounts.robotics_lego})` },
                      ] as const
                    ).map((pill) => (
                      <button
                        key={pill.id}
                        type="button"
                        data-testid={`syllabus-filter-${pill.id}`}
                        onClick={() => setTrackFilter(pill.id)}
                        className={`px-2.5 py-1 rounded-lg text-[11px] font-black cursor-pointer ${
                          trackFilter === pill.id ? "neo-tab-active" : "neo-tab-idle"
                        }`}
                      >
                        {pill.label}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="space-y-2.5 max-h-[540px] overflow-y-auto pr-1">
                  {filteredCourseEntries.length === 0 ? (
                    <div className="p-4 rounded-xl border-2 border-dashed border-slate-500 text-center text-xs font-bold text-slate-600 dark:text-slate-300">
                      Không tìm thấy khóa học phù hợp bộ lọc.
                    </div>
                  ) : (
                    filteredCourseEntries.map(({ course, idx }) => {
                      const trimmedCourseMaterialsUrl = String(course.studyMaterialsUrl || "").trim();
                      const coveredSessions = trimmedCourseMaterialsUrl
                        ? []
                        : course.sessions.filter((s) => Boolean(s.studyMaterialsUrl?.trim()));
                      const isCoursePending = isSyllabusContentPendingVerification(course, null);
                      return (
                        <div
                          key={idx}
                          onClick={() => setSelectedCourseIdx(idx)}
                          className={`p-3.5 rounded-xl border transition-all cursor-pointer border-l-4 ${
                            selectedCourseIdx === idx
                              ? "bg-amber-950/30 border-amber-500/70 border-l-amber-600 shadow-sm"
                              : "bg-slate-950 border-slate-800 hover:border-slate-700 border-l-rose-500"
                          }`}
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-extrabold text-orange-400 text-sm shrink-0">
                              {course.courseCode}
                            </span>
                            <div className="flex flex-wrap items-center justify-end gap-1.5">
                              {isCoursePending && (
                                <span
                                  data-testid={`course-pending-badge-${course.courseCode}`}
                                  title="Khung giáo trình đang chờ xác minh nội dung chi tiết — không tự đẩy lên LMS hoặc Zalo"
                                  className="px-2 py-0.5 rounded-full text-[10px] font-black bg-[#fef3c7] text-[#78350f] border-2 border-[#0f172a] dark:bg-[#451a03] dark:text-[#fde68a] dark:border-[#f59e0b]"
                                >
                                  ⏳ Chờ xác minh
                                </span>
                              )}
                              {trimmedCourseMaterialsUrl ? (
                                <span
                                  title={trimmedCourseMaterialsUrl}
                                  className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-950/80 border border-emerald-700 text-emerald-300"
                                >
                                  🔗 Học liệu
                                </span>
                              ) : coveredSessions.length > 0 ? (
                                <span
                                  data-testid={`course-session-materials-badge-${course.courseCode}`}
                                  title={`Đã gắn tài liệu riêng cho ${coveredSessions.length}/${course.sessions.length} buổi: ${coveredSessions
                                    .map((s) => `Buổi ${s.sessionNumber}`)
                                    .join(", ")}`}
                                  className="px-2 py-0.5 rounded-full text-[10px] font-extrabold bg-[#e0f2fe] text-[#075985] border-2 border-[#0f172a] dark:bg-[#0c2d48] dark:text-[#bae6fd] dark:border-[#38bdf8]"
                                >
                                  🔗 {coveredSessions.length}/{course.sessions.length} buổi
                                </span>
                              ) : null}
                              {course.checkpointSessions && course.checkpointSessions.length > 0 && (
                                <span className="px-2 py-0.5 rounded-full text-[10px] font-bold mindx-badge-amber">
                                  ⚡ CP: {course.checkpointSessions.join(", ")}
                                </span>
                              )}
                              <span className="px-2 py-0.5 rounded-md bg-slate-900 border border-slate-700 text-xs font-semibold text-slate-400">
                                {course.sessions.length} buổi
                              </span>
                            </div>
                          </div>
                          <div className="text-xs font-semibold text-slate-200 mt-1.5 truncate">
                            {course.courseName}
                          </div>
                        </div>
                      );
                    })
                  )}
                </div>
              </div>

              {/* Right Detail Editor: Course Metadata & Sessions */}
              <div className="lg:col-span-8 p-6 rounded-2xl mindx-card space-y-5">
                {!activeCourse ? (
                  <div className="text-center text-slate-400 py-12 text-sm">
                    Hãy chọn một khóa học bên trái hoặc bấm &ldquo;Thêm khóa&rdquo;.
                  </div>
                ) : (
                  <>
                    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 pb-4">
                      <div className="flex flex-wrap items-center gap-2">
                        <h3 className="text-base font-extrabold text-white">
                          Chi tiết Khóa học:{" "}
                          <span className="text-orange-400">{activeCourse.courseCode}</span>
                        </h3>
                        {isSyllabusContentPendingVerification(activeCourse, null) && (
                          <span
                            data-testid="active-course-pending-badge"
                            title="Khung giáo trình đang chờ xác minh nội dung chi tiết — hệ thống chặn đẩy tự động lên LMS/Zalo"
                            className="px-2.5 py-0.5 rounded-full text-[11px] font-black bg-[#fef3c7] text-[#78350f] border-2 border-[#0f172a] dark:bg-[#451a03] dark:text-[#fde68a] dark:border-[#f59e0b]"
                          >
                            ⏳ Chờ xác minh
                          </span>
                        )}
                      </div>

                      <div className="flex flex-wrap items-center gap-2">
                        <div className="flex items-center gap-1" role="group" aria-label="Chế độ xem giáo trình">
                          <button
                            type="button"
                            data-testid="syllabus-mode-lookup-btn"
                            onClick={() => setCourseViewMode("lookup")}
                            className={`px-3 py-1.5 rounded-lg text-xs font-black cursor-pointer ${
                              courseViewMode === "lookup" ? "neo-tab-active" : "neo-tab-idle"
                            }`}
                          >
                            📖 Tra cứu nhanh
                          </button>
                          <button
                            type="button"
                            data-testid="syllabus-mode-edit-btn"
                            onClick={() => setCourseViewMode("edit")}
                            className={`px-3 py-1.5 rounded-lg text-xs font-black cursor-pointer ${
                              courseViewMode === "edit" ? "neo-tab-active" : "neo-tab-idle"
                            }`}
                          >
                            ✏️ Chỉnh sửa
                          </button>
                        </div>

                        {courseViewMode === "edit" && (
                          <button
                            type="button"
                            onClick={() => {
                              setCourses((prev) => prev.filter((_, i) => i !== selectedCourseIdx));
                              setSelectedCourseIdx(0);
                            }}
                            className="flex items-center space-x-1 px-3 py-1.5 rounded-lg bg-rose-600 hover:bg-rose-500 text-white font-semibold text-xs shadow-sm cursor-pointer mindx-dark-btn"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                            <span>Xóa khóa này</span>
                          </button>
                        )}
                      </div>
                    </div>

                    {courseViewMode === "lookup" ? (
                      <div data-testid="syllabus-lookup-view" className="space-y-4">
                        <div className="flex flex-wrap items-center gap-2 text-xs">
                          {activeCourse.platform && (
                            <span className="px-2.5 py-1 rounded-lg font-extrabold bg-[#e0f2fe] text-[#075985] border-2 border-[#0f172a] dark:bg-[#0c2d48] dark:text-[#bae6fd] dark:border-[#38bdf8]">
                              🧰 {activeCourse.platform}
                            </span>
                          )}
                          {(activeCourse.checkpointSessions || []).length > 0 && (
                            <span className="px-2.5 py-1 rounded-lg font-extrabold mindx-badge-amber">
                              ⚡ Checkpoint: Buổi {(activeCourse.checkpointSessions || []).join(", ")}
                            </span>
                          )}
                          {getSafeExternalHttpUrl(activeCourse.studyMaterialsUrl) && (
                            <div className="inline-flex items-center gap-1">
                              <a
                                href={getSafeExternalHttpUrl(activeCourse.studyMaterialsUrl)!}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="neo-btn-blue mindx-dark-keep px-2.5 py-1 rounded-lg text-xs font-black flex items-center gap-1"
                              >
                                <ExternalLink className="w-3.5 h-3.5" />
                                <span>{activeCourse.studyMaterialsLabel || "Học liệu khóa"}</span>
                              </a>
                              <button
                                type="button"
                                onClick={() =>
                                  openQrForUrl(
                                    activeCourse.studyMaterialsUrl!,
                                    `Học liệu ${activeCourse.courseCode}`,
                                    activeCourse.studyMaterialsLabel || activeCourse.courseName
                                  )
                                }
                                className="neo-btn-yellow mindx-dark-keep px-2.5 py-1 rounded-lg text-xs font-black flex items-center gap-1 cursor-pointer"
                              >
                                <QrCode className="w-3.5 h-3.5" />
                                <span>Hiện QR</span>
                              </button>
                            </div>
                          )}
                          {getSafeExternalHttpUrl(activeCourse.studentBookUrl) && (
                            <div className="inline-flex items-center gap-1">
                              <a
                                href={getSafeExternalHttpUrl(activeCourse.studentBookUrl)!}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="neo-btn-emerald mindx-dark-keep px-2.5 py-1 rounded-lg text-xs font-black flex items-center gap-1"
                              >
                                <ExternalLink className="w-3.5 h-3.5" />
                                <span>{activeCourse.studentBookLabel || "Sách học viên"}</span>
                              </a>
                              <button
                                type="button"
                                onClick={() =>
                                  openQrForUrl(
                                    activeCourse.studentBookUrl!,
                                    `Sách học viên ${activeCourse.courseCode}`,
                                    activeCourse.studentBookLabel || activeCourse.courseName
                                  )
                                }
                                className="neo-btn-yellow mindx-dark-keep px-2.5 py-1 rounded-lg text-xs font-black flex items-center gap-1 cursor-pointer"
                              >
                                <QrCode className="w-3.5 h-3.5" />
                                <span>Hiện QR</span>
                              </button>
                            </div>
                          )}
                        </div>

                        <div className="space-y-2.5 max-h-[540px] overflow-y-auto pr-1">
                          {activeCourse.sessions.map((sess) => {
                            const isCp = (activeCourse.checkpointSessions || []).includes(
                              sess.sessionNumber
                            );
                            const isPendingSess = isSyllabusContentPendingVerification(
                              activeCourse,
                              sess
                            );
                            const matUrl = getSafeExternalHttpUrl(sess.studyMaterialsUrl);
                            const slideUrl = getSafeExternalHttpUrl(sess.slideUrl);
                            const revUrl = getSafeExternalHttpUrl(sess.reviewDocUrl);
                            return (
                              <div
                                key={sess.sessionNumber}
                                className="p-3.5 rounded-xl bg-white text-[#0f172a] border-2 border-[#0f172a] shadow-[2px_2px_0px_#0f172a] dark:bg-[#0b1324] dark:text-[#f8fafc] dark:border-[#475569] dark:shadow-[2px_2px_0px_#020617] space-y-2"
                              >
                                <div className="flex flex-wrap items-center justify-between gap-2">
                                  <div className="flex flex-wrap items-center gap-1.5">
                                    <span className="px-2 py-0.5 rounded-md bg-[#0f172a] text-white mindx-dark-keep dark:bg-[#38bdf8] dark:text-[#0f172a] text-xs font-black">
                                      Buổi {sess.sessionNumber}
                                    </span>
                                    {isCp && (
                                      <span className="px-2 py-0.5 rounded-full text-[10px] font-black mindx-badge-amber">
                                        ⚡ Checkpoint
                                      </span>
                                    )}
                                    {isPendingSess && (
                                      <span className="px-2 py-0.5 rounded-full text-[10px] font-black bg-[#fef3c7] text-[#78350f] border border-[#0f172a] dark:bg-[#451a03] dark:text-[#fde68a] dark:border-[#f59e0b]">
                                        ⏳ Chờ xác minh
                                      </span>
                                    )}
                                    {sess.studentBookPages && (
                                      <span className="px-2 py-0.5 rounded-md text-[11px] font-bold bg-[#f1f5f9] text-[#0f172a] border border-[#0f172a] dark:bg-[#1e293b] dark:text-[#e2e8f0] dark:border-[#475569]">
                                        📖 {sess.studentBookPages}
                                      </span>
                                    )}
                                    <span className="text-xs sm:text-sm font-black">
                                      {sess.topic}
                                    </span>
                                  </div>

                                  <div className="flex flex-wrap items-center gap-1.5">
                                    {matUrl && (
                                      <>
                                        <a
                                          href={matUrl}
                                          target="_blank"
                                          rel="noopener noreferrer"
                                          className="neo-btn-blue mindx-dark-keep px-2 py-1 rounded-lg text-[11px] font-black flex items-center gap-1"
                                        >
                                          <ExternalLink className="w-3 h-3" />
                                          <span>Học liệu</span>
                                        </a>
                                        <button
                                          type="button"
                                          onClick={() =>
                                            openQrForUrl(
                                              matUrl,
                                              `${activeCourse.courseCode} — Buổi ${sess.sessionNumber}`,
                                              sess.studyMaterialsLabel || sess.topic
                                            )
                                          }
                                          className="neo-btn-yellow mindx-dark-keep px-2 py-1 rounded-lg text-[11px] font-black flex items-center gap-1 cursor-pointer"
                                        >
                                          <QrCode className="w-3 h-3" />
                                          <span>QR</span>
                                        </button>
                                      </>
                                    )}
                                    {slideUrl && (
                                      <>
                                        <a
                                          href={slideUrl}
                                          target="_blank"
                                          rel="noopener noreferrer"
                                          className="neo-btn-blue mindx-dark-keep px-2 py-1 rounded-lg text-[11px] font-black flex items-center gap-1"
                                        >
                                          <ExternalLink className="w-3 h-3" />
                                          <span>Slide</span>
                                        </a>
                                        <button
                                          type="button"
                                          onClick={() =>
                                            openQrForUrl(
                                              slideUrl,
                                              `Slide ${activeCourse.courseCode} B${sess.sessionNumber}`,
                                              sess.topic
                                            )
                                          }
                                          className="neo-btn-yellow mindx-dark-keep px-2 py-1 rounded-lg text-[11px] font-black flex items-center gap-1 cursor-pointer"
                                        >
                                          <QrCode className="w-3 h-3" />
                                          <span>QR</span>
                                        </button>
                                      </>
                                    )}
                                    {revUrl && (
                                      <>
                                        <a
                                          href={revUrl}
                                          target="_blank"
                                          rel="noopener noreferrer"
                                          className="neo-btn-emerald mindx-dark-keep px-2 py-1 rounded-lg text-[11px] font-black flex items-center gap-1"
                                        >
                                          <ExternalLink className="w-3 h-3" />
                                          <span>{sess.reviewDocLabel || "Ôn tập"}</span>
                                        </a>
                                        <button
                                          type="button"
                                          onClick={() =>
                                            openQrForUrl(
                                              revUrl,
                                              `Ôn tập ${activeCourse.courseCode} B${sess.sessionNumber}`,
                                              sess.reviewDocLabel || sess.topic
                                            )
                                          }
                                          className="neo-btn-yellow mindx-dark-keep px-2 py-1 rounded-lg text-[11px] font-black flex items-center gap-1 cursor-pointer"
                                        >
                                          <QrCode className="w-3 h-3" />
                                          <span>QR</span>
                                        </button>
                                      </>
                                    )}
                                  </div>
                                </div>

                                {sess.keyKnowledge.length > 0 && (
                                  <ul className="list-disc pl-5 text-xs space-y-0.5 text-[#1e293b] dark:text-[#cbd5e1]">
                                    {sess.keyKnowledge.map((k, ki) => (
                                      <li key={ki}>{k}</li>
                                    ))}
                                  </ul>
                                )}

                                {Array.isArray(sess.hardwareAndCommands) &&
                                  sess.hardwareAndCommands.length > 0 && (
                                    <div className="flex flex-wrap gap-1">
                                      {sess.hardwareAndCommands.map((hw, hi) => (
                                        <span
                                          key={hi}
                                          className="px-2 py-0.5 rounded text-[11px] font-bold bg-[#f1f5f9] text-[#0f172a] border border-[#0f172a] dark:bg-[#1e293b] dark:text-[#e2e8f0] dark:border-[#475569]"
                                        >
                                          🔧 {hw}
                                        </span>
                                      ))}
                                    </div>
                                  )}

                                {Array.isArray(sess.objectives) && sess.objectives.length > 0 && (
                                  <div className="text-xs text-[#1e293b] dark:text-[#cbd5e1]">
                                    <span className="font-black">🎯 Mục tiêu: </span>
                                    {sess.objectives.join(" · ")}
                                  </div>
                                )}

                                {Array.isArray(sess.parentDiscussionQuestions) &&
                                  sess.parentDiscussionQuestions.length > 0 && (
                                    <div className="text-xs text-[#1e293b] dark:text-[#cbd5e1]">
                                      <span className="font-black">💬 Gợi ý phụ huynh: </span>
                                      {sess.parentDiscussionQuestions.join(" | ")}
                                    </div>
                                  )}

                                {Array.isArray(sess.buildGuides) && sess.buildGuides.length > 0 && (
                                  <div className="flex flex-wrap items-center gap-1.5">
                                    {sess.buildGuides.map((g, gi) => {
                                      const safeGuideUrl = getSafeExternalHttpUrl(g.url);
                                      if (!safeGuideUrl) return null;
                                      return (
                                        <span key={gi} className="inline-flex items-center gap-1">
                                          <a
                                            href={safeGuideUrl}
                                            target="_blank"
                                            rel="noopener noreferrer"
                                            className="neo-btn-neutral px-2 py-0.5 rounded text-[11px] font-black flex items-center gap-1"
                                          >
                                            <ExternalLink className="w-3 h-3" />
                                            <span>{g.title}</span>
                                          </a>
                                          <button
                                            type="button"
                                            onClick={() =>
                                              openQrForUrl(
                                                safeGuideUrl,
                                                g.title,
                                                `${activeCourse.courseCode} B${sess.sessionNumber}`
                                              )
                                            }
                                            className="neo-btn-yellow mindx-dark-keep px-1.5 py-0.5 rounded text-[11px] font-black cursor-pointer"
                                            title={`Hiện QR: ${g.title}`}
                                          >
                                            QR
                                          </button>
                                        </span>
                                      );
                                    })}
                                  </div>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    ) : (
                      <>

                    <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                      <div>
                        <label className="block text-xs font-semibold text-slate-400 mb-1">
                          Mã khóa
                        </label>
                        <input
                          type="text"
                          value={activeCourse.courseCode}
                          placeholder="VD: PTA, PTB, JSB, ROB..."
                          onChange={(e) => {
                            const val = e.target.value.toUpperCase();
                            setCourses((prev) =>
                              prev.map((c, i) =>
                                i === selectedCourseIdx ? { ...c, courseCode: val } : c
                              )
                            );
                          }}
                          className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-white text-xs font-bold"
                        />
                      </div>

                      <div className="md:col-span-2">
                        <label className="block text-xs font-semibold text-slate-400 mb-1">
                          Tên khóa học
                        </label>
                        <input
                          type="text"
                          value={activeCourse.courseName}
                          onChange={(e) => {
                            const val = e.target.value;
                            setCourses((prev) =>
                              prev.map((c, i) =>
                                i === selectedCourseIdx ? { ...c, courseName: val } : c
                              )
                            );
                          }}
                          className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-white text-xs font-medium"
                        />
                      </div>
                    </div>

                    <div>
                      <label className="block text-xs font-semibold text-slate-400 mb-1">
                        Mô tả khóa học
                      </label>
                      <textarea
                        rows={2}
                        value={activeCourse.description}
                        onChange={(e) => {
                          const val = e.target.value;
                          setCourses((prev) =>
                            prev.map((c, i) =>
                              i === selectedCourseIdx ? { ...c, description: val } : c
                            )
                          );
                        }}
                        className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-white text-xs leading-relaxed resize-y"
                      />
                    </div>

                    {/* Study Materials URL & Optional Display Label (Zalo) */}
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                      <div>
                        <label className="block text-xs font-semibold text-slate-400 mb-1">
                          Link tài liệu / Drive học liệu (Zalo)
                        </label>
                        <div className="flex items-center gap-1.5">
                          <input
                            type="url"
                            value={activeCourse.studyMaterialsUrl || ""}
                            placeholder="https://drive.google.com/drive/folders/..."
                            onChange={(e) => {
                              const val = e.target.value;
                              setCourses((prev) =>
                                prev.map((c, i) =>
                                  i === selectedCourseIdx
                                    ? { ...c, studyMaterialsUrl: val }
                                    : c
                                )
                              );
                            }}
                            className="flex-1 min-w-0 px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-white text-xs font-medium"
                          />
                          {getSafeExternalHttpUrl(activeCourse.studyMaterialsUrl) && (
                            <button
                              type="button"
                              data-testid="course-materials-qr-btn"
                              onClick={() =>
                                openQrForUrl(
                                  activeCourse.studyMaterialsUrl!,
                                  `Học liệu ${activeCourse.courseCode}`,
                                  activeCourse.studyMaterialsLabel || activeCourse.courseName
                                )
                              }
                              title="Hiện mã QR cục bộ cho link học liệu khóa học"
                              className="neo-btn-yellow mindx-dark-keep px-2.5 py-2 rounded-lg text-xs font-black flex items-center gap-1 shrink-0 cursor-pointer"
                            >
                              <QrCode className="w-3.5 h-3.5" />
                              <span>📱 Hiện QR</span>
                            </button>
                          )}
                        </div>
                      </div>

                      <div>
                        <label className="block text-xs font-semibold text-slate-400 mb-1">
                          Nhãn hiển thị (tùy chọn)
                        </label>
                        <input
                          type="text"
                          value={activeCourse.studyMaterialsLabel || ""}
                          placeholder="VD: Thư mục học liệu & bài mẫu khóa học"
                          onChange={(e) => {
                            const val = e.target.value;
                            setCourses((prev) =>
                              prev.map((c, i) =>
                                i === selectedCourseIdx
                                  ? { ...c, studyMaterialsLabel: val }
                                  : c
                              )
                            );
                          }}
                          className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-white text-xs font-medium"
                        />
                      </div>
                    </div>

                    {/* Collapsible Course Extended Settings (Platform, ContentStatus, Student Book) */}
                    <details
                      data-testid="course-extended-meta-details"
                      className="neo-details-bar rounded-xl px-3.5 py-2"
                    >
                      <summary className="cursor-pointer text-xs font-black select-none flex flex-wrap items-center justify-between gap-2 text-[#0f172a] dark:text-[#fef3c7]">
                        <span>⚙️ Thông tin mở rộng khóa học (Nền tảng, Sách học viên, Xác minh)</span>
                        <span className="text-[11px] font-extrabold text-slate-700 dark:text-amber-200">
                          {activeCourse.contentStatus === "PENDING_VERIFICATION"
                            ? "⏳ Chờ xác minh"
                            : activeCourse.platform || "Bấm để mở"}
                        </span>
                      </summary>

                      <div className="mt-3 pt-2.5 border-t-2 border-[#0f172a]/20 dark:border-amber-500/40 grid grid-cols-1 md:grid-cols-2 gap-3">
                        <div>
                          <label className="block text-[11px] font-bold text-[#0f172a] dark:text-[#e2e8f0] mb-1">
                            Nền tảng / Bộ công cụ (platform)
                          </label>
                          <input
                            type="text"
                            value={activeCourse.platform || ""}
                            placeholder="VD: LEGO Robotics 4+, VEX GO, Python & PyQt6..."
                            onChange={(e) => {
                              const val = e.target.value;
                              setCourses((prev) =>
                                prev.map((c, i) =>
                                  i === selectedCourseIdx ? { ...c, platform: val } : c
                                )
                              );
                            }}
                            className="w-full px-2.5 py-1.5 rounded-lg bg-white text-[#0f172a] border-2 border-[#0f172a] dark:bg-[#0b1324] dark:text-[#f8fafc] dark:border-[#475569] text-xs font-medium"
                          />
                        </div>

                        <div>
                          <label className="block text-[11px] font-bold text-[#0f172a] dark:text-[#e2e8f0] mb-1">
                            Trạng thái xác minh nội dung (contentStatus)
                          </label>
                          <select
                            data-testid="course-content-status-select"
                            value={activeCourse.contentStatus || ""}
                            onChange={(e) => {
                              const val = e.target.value as "" | SyllabusContentStatus;
                              setCourses((prev) =>
                                prev.map((c, i) => {
                                  if (i !== selectedCourseIdx) return c;
                                  if (!val) {
                                    const copy = { ...c };
                                    delete copy.contentStatus;
                                    return copy;
                                  }
                                  return { ...c, contentStatus: val };
                                })
                              );
                            }}
                            className="w-full px-2.5 py-1.5 rounded-lg bg-white text-[#0f172a] border-2 border-[#0f172a] dark:bg-[#0b1324] dark:text-[#f8fafc] dark:border-[#475569] text-xs font-bold"
                          >
                            <option value="">Mặc định (Đã xác minh)</option>
                            <option value="VERIFIED">✅ Đã xác minh (VERIFIED)</option>
                            <option value="PENDING_VERIFICATION">
                              ⏳ Chờ xác minh (PENDING_VERIFICATION)
                            </option>
                          </select>
                        </div>

                        <div>
                          <label className="block text-[11px] font-bold text-[#0f172a] dark:text-[#e2e8f0] mb-1">
                            Link Sách học viên (studentBookUrl)
                          </label>
                          <div className="flex items-center gap-1.5">
                            <input
                              type="url"
                              value={activeCourse.studentBookUrl || ""}
                              placeholder="https://drive.google.com/..."
                              onChange={(e) => {
                                const val = e.target.value;
                                setCourses((prev) =>
                                  prev.map((c, i) =>
                                    i === selectedCourseIdx ? { ...c, studentBookUrl: val } : c
                                  )
                                );
                              }}
                              className="flex-1 min-w-0 px-2.5 py-1.5 rounded-lg bg-white text-[#0f172a] border-2 border-[#0f172a] dark:bg-[#0b1324] dark:text-[#f8fafc] dark:border-[#475569] text-xs font-medium"
                            />
                            {getSafeExternalHttpUrl(activeCourse.studentBookUrl) && (
                              <button
                                type="button"
                                onClick={() =>
                                  openQrForUrl(
                                    activeCourse.studentBookUrl!,
                                    `Sách học viên ${activeCourse.courseCode}`,
                                    activeCourse.studentBookLabel || activeCourse.courseName
                                  )
                                }
                                className="neo-btn-yellow mindx-dark-keep px-2 py-1.5 rounded-lg text-xs font-black flex items-center gap-1 shrink-0 cursor-pointer"
                              >
                                <QrCode className="w-3.5 h-3.5" />
                                <span>QR</span>
                              </button>
                            )}
                          </div>
                        </div>

                        <div>
                          <label className="block text-[11px] font-bold text-[#0f172a] dark:text-[#e2e8f0] mb-1">
                            Nhãn Sách học viên (studentBookLabel)
                          </label>
                          <input
                            type="text"
                            value={activeCourse.studentBookLabel || ""}
                            placeholder="VD: Student Book ROB4B"
                            onChange={(e) => {
                              const val = e.target.value;
                              setCourses((prev) =>
                                prev.map((c, i) =>
                                  i === selectedCourseIdx ? { ...c, studentBookLabel: val } : c
                                )
                              );
                            }}
                            className="w-full px-2.5 py-1.5 rounded-lg bg-white text-[#0f172a] border-2 border-[#0f172a] dark:bg-[#0b1324] dark:text-[#f8fafc] dark:border-[#475569] text-xs font-medium"
                          />
                        </div>
                      </div>
                    </details>

                    {/* Checkpoint Sessions Selector */}
                    <div className="p-3.5 rounded-xl mindx-warm-box space-y-2.5">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="text-xs font-extrabold">
                          🎯 Buổi Kiểm tra / Checkpoint (B1–B13)
                        </div>
                        <div className="flex flex-wrap items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => {
                              setCourses((prev) =>
                                prev.map((c, i) =>
                                  i === selectedCourseIdx
                                    ? { ...c, checkpointSessions: [5, 9] }
                                    : c
                                )
                              );
                            }}
                            className="px-2.5 py-1 rounded-lg bg-sky-600 hover:bg-sky-500 text-white text-[11px] font-bold cursor-pointer shadow-sm mindx-dark-btn"
                          >
                            Mẫu Lập trình (5, 9)
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              setCourses((prev) =>
                                prev.map((c, i) =>
                                  i === selectedCourseIdx
                                    ? { ...c, checkpointSessions: [4, 8] }
                                    : c
                                )
                              );
                            }}
                            className="px-2.5 py-1 rounded-lg bg-amber-600 hover:bg-amber-500 text-white text-[11px] font-bold cursor-pointer shadow-sm mindx-dark-btn"
                          >
                            Mẫu Robotics (4, 8)
                          </button>
                          <button
                            type="button"
                            data-testid="checkpoint-preset-lego-btn"
                            onClick={() => {
                              setCourses((prev) =>
                                prev.map((c, i) =>
                                  i === selectedCourseIdx
                                    ? { ...c, checkpointSessions: [5, 9] }
                                    : c
                                )
                              );
                            }}
                            title="Lớp LEGO Robotics 4+ (ROB4B/A/I) chấm 7 tiêu chí năng lực tại Buổi 5 & Buổi 9"
                            className="px-2.5 py-1 rounded-lg bg-emerald-700 hover:bg-emerald-600 text-white text-[11px] font-bold cursor-pointer shadow-sm mindx-dark-btn"
                          >
                            Mẫu LEGO (5, 9)
                          </button>
                        </div>
                      </div>

                      <div className="flex flex-wrap gap-1.5">
                        {Array.from({ length: 13 }, (_, idx) => idx + 1).map((sessNum) => {
                          const isChecked = (activeCourse.checkpointSessions || []).includes(
                            sessNum
                          );
                          return (
                            <button
                              key={sessNum}
                              type="button"
                              onClick={() => {
                                setCourses((prev) =>
                                  prev.map((c, i) => {
                                    if (i !== selectedCourseIdx) return c;
                                    const current = new Set(c.checkpointSessions || []);
                                    if (current.has(sessNum)) {
                                      current.delete(sessNum);
                                    } else {
                                      current.add(sessNum);
                                    }
                                    return {
                                      ...c,
                                      checkpointSessions: Array.from(current).sort(
                                        (a, b) => a - b
                                      ),
                                    };
                                  })
                                );
                              }}
                              className={`px-3 py-1 rounded-lg text-xs font-bold border transition-colors cursor-pointer ${
                                isChecked
                                  ? "bg-amber-600 border-amber-700 text-white shadow-sm mindx-dark-btn"
                                  : "bg-slate-900 border-slate-800 text-slate-400 hover:border-amber-400"
                              }`}
                            >
                              {isChecked ? `⚡ Buổi ${sessNum}` : `Buổi ${sessNum}`}
                            </button>
                          );
                        })}
                      </div>
                    </div>

                    {/* Sessions List */}
                    <div className="space-y-3 pt-2">
                      <div className="flex items-center justify-between">
                        <span className="text-xs font-extrabold uppercase tracking-wider text-slate-300">
                          Danh sách Buổi học ({activeCourse.sessions.length} buổi)
                        </span>
                        <button
                          type="button"
                          onClick={() => {
                            const nextNum =
                              activeCourse.sessions.length > 0
                                ? Math.max(...activeCourse.sessions.map((s) => s.sessionNumber)) + 1
                                : 1;
                            const newSession: CourseSessionItem = {
                              sessionNumber: nextNum,
                              topic: `Chủ đề buổi ${nextNum}`,
                              keyKnowledge: ["Kiến thức trọng tâm 1"],
                              homeworkBrief: `Bài tập về nhà buổi ${nextNum}`,
                            };
                            setCourses((prev) =>
                              prev.map((c, i) =>
                                i === selectedCourseIdx
                                  ? { ...c, sessions: [...c.sessions, newSession] }
                                  : c
                              )
                            );
                          }}
                          className="flex items-center space-x-1 px-3 py-1.5 rounded-lg bg-amber-600 hover:bg-amber-500 text-white text-xs font-bold shadow-sm cursor-pointer mindx-dark-btn"
                        >
                          <Plus className="w-3.5 h-3.5" />
                          <span>Thêm buổi học</span>
                        </button>
                      </div>

                      <div className="space-y-3 max-h-[420px] overflow-y-auto pr-1">
                        {activeCourse.sessions.map((sess, sIdx) => (
                          <div
                            key={sIdx}
                            className="p-4 rounded-xl bg-slate-950 border border-slate-800 border-l-4 border-l-amber-500 space-y-3"
                          >
                            <div className="flex items-center justify-between gap-2">
                              <div className="flex items-center space-x-2 flex-1">
                                <span className="text-xs font-semibold text-slate-400">Buổi số:</span>
                                <input
                                  type="number"
                                  min={1}
                                  value={sess.sessionNumber}
                                  onChange={(e) => {
                                    const num = Math.max(1, Number(e.target.value) || 1);
                                    setCourses((prev) =>
                                      prev.map((c, i) =>
                                        i === selectedCourseIdx
                                          ? {
                                              ...c,
                                              sessions: c.sessions.map((s, j) =>
                                                j === sIdx ? { ...s, sessionNumber: num } : s
                                              ),
                                            }
                                          : c
                                      )
                                    );
                                  }}
                                  className="w-16 px-2 py-1 rounded bg-slate-900 border border-slate-700 text-orange-400 font-bold text-xs"
                                />
                                {(activeCourse.checkpointSessions || []).includes(
                                  sess.sessionNumber
                                ) && (
                                  <span className="px-2.5 py-0.5 rounded-full text-[11px] font-bold mindx-badge-amber shrink-0">
                                    ⚡ Checkpoint
                                  </span>
                                )}
                                <input
                                  type="text"
                                  value={sess.topic}
                                  onChange={(e) => {
                                    const val = e.target.value;
                                    setCourses((prev) =>
                                      prev.map((c, i) =>
                                        i === selectedCourseIdx
                                          ? {
                                              ...c,
                                              sessions: c.sessions.map((s, j) =>
                                                j === sIdx ? { ...s, topic: val } : s
                                              ),
                                            }
                                          : c
                                      )
                                    );
                                  }}
                                  placeholder="Chủ đề bài học..."
                                  className="flex-1 px-2.5 py-1 rounded bg-slate-900 border border-slate-700 text-white text-xs font-medium"
                                />
                              </div>

                              <button
                                type="button"
                                onClick={() => {
                                  setCourses((prev) =>
                                    prev.map((c, i) =>
                                      i === selectedCourseIdx
                                        ? {
                                            ...c,
                                            sessions: c.sessions.filter((_, j) => j !== sIdx),
                                          }
                                        : c
                                    )
                                  );
                                }}
                                className="text-xs font-semibold text-rose-500 hover:text-rose-400 px-2 py-1 cursor-pointer"
                              >
                                Xóa buổi
                              </button>
                            </div>

                            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                              <div>
                                <label className="block text-[11px] font-semibold text-slate-400 mb-1">
                                  Kiến thức trọng tâm
                                </label>
                                <textarea
                                  rows={2}
                                  placeholder="Phân cách bằng dấu phẩy..."
                                  value={sess.keyKnowledge.join(", ")}
                                  onChange={(e) => {
                                    const items = e.target.value
                                      .split(",")
                                      .map((k) => k.trim())
                                      .filter(Boolean);
                                    setCourses((prev) =>
                                      prev.map((c, i) =>
                                        i === selectedCourseIdx
                                          ? {
                                              ...c,
                                              sessions: c.sessions.map((s, j) =>
                                                j === sIdx ? { ...s, keyKnowledge: items } : s
                                              ),
                                            }
                                          : c
                                      )
                                    );
                                  }}
                                  className="w-full px-2.5 py-1.5 rounded bg-slate-900 border border-slate-700 text-slate-200 text-xs leading-relaxed resize-y"
                                />
                              </div>

                              <div>
                                <label className="block text-[11px] font-semibold text-slate-400 mb-1">
                                  Tóm tắt bài tập về nhà
                                </label>
                                <textarea
                                  rows={2}
                                  value={sess.homeworkBrief}
                                  onChange={(e) => {
                                    const val = e.target.value;
                                    setCourses((prev) =>
                                      prev.map((c, i) =>
                                        i === selectedCourseIdx
                                          ? {
                                              ...c,
                                              sessions: c.sessions.map((s, j) =>
                                                j === sIdx ? { ...s, homeworkBrief: val } : s
                                              ),
                                            }
                                          : c
                                      )
                                    );
                                  }}
                                  className="w-full px-2.5 py-1.5 rounded bg-slate-900 border border-slate-700 text-slate-200 text-xs leading-relaxed resize-y"
                                />
                              </div>
                            </div>

                            {(() => {
                              const safeSessionMaterialsUrl = getSafeExternalHttpUrl(
                                sess.studyMaterialsUrl
                              );
                              const inputId = `session-materials-url-input-${sIdx}`;
                              return (
                                <div>
                                  <label
                                    htmlFor={inputId}
                                    className="block text-[11px] font-bold text-[#334155] dark:text-[#cbd5e1] mb-1"
                                  >
                                    Link tài liệu riêng buổi học (tùy chọn — ưu tiên hơn link cả khóa)
                                  </label>
                                  <div className="flex items-center gap-2">
                                    <input
                                      id={inputId}
                                      type="url"
                                      data-testid={`session-materials-url-${sess.sessionNumber}`}
                                      value={sess.studyMaterialsUrl || ""}
                                      placeholder="https://drive.google.com/file/d/.../view?usp=drive_link"
                                      onChange={(e) => {
                                        const val = e.target.value;
                                        setCourses((prev) =>
                                          prev.map((c, i) =>
                                            i === selectedCourseIdx
                                              ? {
                                                  ...c,
                                                  sessions: c.sessions.map((s, j) => {
                                                    if (j !== sIdx) return s;
                                                    if (!val) {
                                                      const rest = { ...s };
                                                      delete rest.studyMaterialsUrl;
                                                      return rest;
                                                    }
                                                    return { ...s, studyMaterialsUrl: val };
                                                  }),
                                                }
                                              : c
                                          )
                                        );
                                      }}
                                      className="flex-1 min-w-0 px-2.5 py-1.5 rounded-lg bg-white text-[#0f172a] placeholder:text-[#475569] border-2 border-[#0f172a] shadow-[2px_2px_0px_#0f172a] dark:bg-[#0b1324] dark:text-[#f8fafc] dark:placeholder:text-[#94a3b8] dark:border-[#475569] dark:shadow-[2px_2px_0px_#020617] text-xs font-medium"
                                    />
                                    {safeSessionMaterialsUrl && (
                                      <>
                                        <a
                                          href={safeSessionMaterialsUrl}
                                          target="_blank"
                                          rel="noopener noreferrer"
                                          data-testid={`session-materials-open-${sess.sessionNumber}`}
                                          title={`Mở tài liệu Buổi ${sess.sessionNumber} trong tab mới`}
                                          className="neo-btn-blue mindx-dark-keep px-2.5 py-1.5 rounded-lg text-xs font-extrabold flex items-center gap-1 shrink-0"
                                        >
                                          <ExternalLink className="w-3.5 h-3.5" />
                                          <span>Mở link</span>
                                        </a>
                                        <button
                                          type="button"
                                          data-testid={`session-materials-qr-${sess.sessionNumber}`}
                                          onClick={() =>
                                            openQrForUrl(
                                              safeSessionMaterialsUrl,
                                              `${activeCourse.courseCode} — Buổi ${sess.sessionNumber}`,
                                              sess.studyMaterialsLabel || sess.topic
                                            )
                                          }
                                          title={`Hiện mã QR tài liệu Buổi ${sess.sessionNumber}`}
                                          className="neo-btn-yellow mindx-dark-keep px-2.5 py-1.5 rounded-lg text-xs font-black flex items-center gap-1 shrink-0 cursor-pointer"
                                        >
                                          <QrCode className="w-3.5 h-3.5" />
                                          <span>📱 Hiện QR</span>
                                        </button>
                                      </>
                                    )}
                                  </div>
                                </div>
                              );
                            })()}

                            {/* Collapsible Per-Session Extended Resources Editor */}
                            <details
                              data-testid={`session-extended-details-${sess.sessionNumber}`}
                              className="neo-details-bar rounded-xl px-3 py-2"
                            >
                              <summary className="cursor-pointer text-[11px] font-black select-none flex flex-wrap items-center justify-between gap-2 text-[#0f172a] dark:text-[#fef3c7]">
                                <span>
                                  📎 Tài nguyên mở rộng (Slide, Ôn tập, Sách HV, Lệnh/Phần cứng, Phụ huynh)
                                </span>
                                <span className="text-[10px] font-extrabold text-slate-700 dark:text-amber-200">
                                  {(() => {
                                    const cnt = countSessionExtendedResources(sess);
                                    return cnt > 0 ? `${cnt} mục đã nhập` : "Bấm để mở";
                                  })()}
                                </span>
                              </summary>

                              <div className="mt-2.5 pt-2.5 border-t-2 border-[#0f172a]/20 dark:border-amber-500/40 space-y-2.5">
                                <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
                                  <div>
                                    <label className="block text-[11px] font-bold text-[#0f172a] dark:text-[#e2e8f0] mb-1">
                                      Trạng thái xác minh buổi học
                                    </label>
                                    <select
                                      value={sess.contentStatus || ""}
                                      onChange={(e) => {
                                        const val = e.target.value as "" | SyllabusContentStatus;
                                        setCourses((prev) =>
                                          prev.map((c, i) =>
                                            i === selectedCourseIdx
                                              ? {
                                                  ...c,
                                                  sessions: c.sessions.map((s, j) => {
                                                    if (j !== sIdx) return s;
                                                    if (!val) {
                                                      const rest = { ...s };
                                                      delete rest.contentStatus;
                                                      return rest;
                                                    }
                                                    return { ...s, contentStatus: val };
                                                  }),
                                                }
                                              : c
                                          )
                                        );
                                      }}
                                      className="w-full px-2 py-1.5 rounded-lg bg-white text-[#0f172a] border-2 border-[#0f172a] dark:bg-[#0b1324] dark:text-[#f8fafc] dark:border-[#475569] text-xs font-bold"
                                    >
                                      <option value="">Theo trạng thái khóa học</option>
                                      <option value="VERIFIED">✅ Đã xác minh (VERIFIED)</option>
                                      <option value="PENDING_VERIFICATION">
                                        ⏳ Chờ xác minh (PENDING_VERIFICATION)
                                      </option>
                                    </select>
                                  </div>

                                  <div>
                                    <label className="block text-[11px] font-bold text-[#0f172a] dark:text-[#e2e8f0] mb-1">
                                      Trang Sách học viên (studentBookPages)
                                    </label>
                                    <input
                                      type="text"
                                      value={sess.studentBookPages || ""}
                                      placeholder="VD: Trang 12 - 15"
                                      onChange={(e) => {
                                        const val = e.target.value;
                                        setCourses((prev) =>
                                          prev.map((c, i) =>
                                            i === selectedCourseIdx
                                              ? {
                                                  ...c,
                                                  sessions: c.sessions.map((s, j) =>
                                                    j === sIdx
                                                      ? { ...s, studentBookPages: val }
                                                      : s
                                                  ),
                                                }
                                              : c
                                          )
                                        );
                                      }}
                                      className="w-full px-2 py-1.5 rounded-lg bg-white text-[#0f172a] border-2 border-[#0f172a] dark:bg-[#0b1324] dark:text-[#f8fafc] dark:border-[#475569] text-xs font-medium"
                                    />
                                  </div>

                                  <div>
                                    <label className="block text-[11px] font-bold text-[#0f172a] dark:text-[#e2e8f0] mb-1">
                                      Link Slide bài giảng (slideUrl)
                                    </label>
                                    <div className="flex items-center gap-1.5">
                                      <input
                                        type="url"
                                        value={sess.slideUrl || ""}
                                        placeholder="https://..."
                                        onChange={(e) => {
                                          const val = e.target.value;
                                          setCourses((prev) =>
                                            prev.map((c, i) =>
                                              i === selectedCourseIdx
                                                ? {
                                                    ...c,
                                                    sessions: c.sessions.map((s, j) =>
                                                      j === sIdx ? { ...s, slideUrl: val } : s
                                                    ),
                                                  }
                                                : c
                                            )
                                          );
                                        }}
                                        className="flex-1 min-w-0 px-2 py-1.5 rounded-lg bg-white text-[#0f172a] border-2 border-[#0f172a] dark:bg-[#0b1324] dark:text-[#f8fafc] dark:border-[#475569] text-xs font-medium"
                                      />
                                      {getSafeExternalHttpUrl(sess.slideUrl) && (
                                        <button
                                          type="button"
                                          onClick={() =>
                                            openQrForUrl(
                                              sess.slideUrl!,
                                              `Slide ${activeCourse.courseCode} B${sess.sessionNumber}`,
                                              sess.topic
                                            )
                                          }
                                          className="neo-btn-yellow mindx-dark-keep px-2 py-1.5 rounded-lg text-xs font-black shrink-0 cursor-pointer"
                                          title="Hiện QR Slide"
                                        >
                                          QR
                                        </button>
                                      )}
                                    </div>
                                  </div>

                                  <div>
                                    <label className="block text-[11px] font-bold text-[#0f172a] dark:text-[#e2e8f0] mb-1">
                                      Link Tài liệu ôn tập (reviewDocUrl)
                                    </label>
                                    <div className="flex items-center gap-1.5">
                                      <input
                                        type="url"
                                        value={sess.reviewDocUrl || ""}
                                        placeholder="https://..."
                                        onChange={(e) => {
                                          const val = e.target.value;
                                          setCourses((prev) =>
                                            prev.map((c, i) =>
                                              i === selectedCourseIdx
                                                ? {
                                                    ...c,
                                                    sessions: c.sessions.map((s, j) =>
                                                      j === sIdx ? { ...s, reviewDocUrl: val } : s
                                                    ),
                                                  }
                                                : c
                                            )
                                          );
                                        }}
                                        className="flex-1 min-w-0 px-2 py-1.5 rounded-lg bg-white text-[#0f172a] border-2 border-[#0f172a] dark:bg-[#0b1324] dark:text-[#f8fafc] dark:border-[#475569] text-xs font-medium"
                                      />
                                      {getSafeExternalHttpUrl(sess.reviewDocUrl) && (
                                        <button
                                          type="button"
                                          onClick={() =>
                                            openQrForUrl(
                                              sess.reviewDocUrl!,
                                              `Ôn tập ${activeCourse.courseCode} B${sess.sessionNumber}`,
                                              sess.reviewDocLabel || sess.topic
                                            )
                                          }
                                          className="neo-btn-yellow mindx-dark-keep px-2 py-1.5 rounded-lg text-xs font-black shrink-0 cursor-pointer"
                                          title="Hiện QR Tài liệu ôn tập"
                                        >
                                          QR
                                        </button>
                                      )}
                                    </div>
                                  </div>
                                </div>

                                <div className="grid grid-cols-1 md:grid-cols-3 gap-2.5">
                                  <div>
                                    <label className="block text-[11px] font-bold text-[#0f172a] dark:text-[#e2e8f0] mb-1">
                                      Phần cứng &amp; Lệnh (mỗi dòng 1 mục)
                                    </label>
                                    <textarea
                                      rows={2}
                                      value={(sess.hardwareAndCommands || []).join("\n")}
                                      placeholder="Cảm biến khoảng cách&#10;Khối vòng lặp forever"
                                      onChange={(e) => {
                                        const items = splitMultilineItems(e.target.value);
                                        setCourses((prev) =>
                                          prev.map((c, i) =>
                                            i === selectedCourseIdx
                                              ? {
                                                  ...c,
                                                  sessions: c.sessions.map((s, j) =>
                                                    j === sIdx
                                                      ? { ...s, hardwareAndCommands: items }
                                                      : s
                                                  ),
                                                }
                                              : c
                                          )
                                        );
                                      }}
                                      className="w-full px-2 py-1.5 rounded-lg bg-white text-[#0f172a] border-2 border-[#0f172a] dark:bg-[#0b1324] dark:text-[#f8fafc] dark:border-[#475569] text-xs leading-relaxed resize-y"
                                    />
                                  </div>

                                  <div>
                                    <label className="block text-[11px] font-bold text-[#0f172a] dark:text-[#e2e8f0] mb-1">
                                      Mục tiêu buổi học (mỗi dòng 1 mục)
                                    </label>
                                    <textarea
                                      rows={2}
                                      value={(sess.objectives || []).join("\n")}
                                      placeholder="Hiểu nguyên lý cảm biến&#10;Lắp ráp hoàn chỉnh mô hình"
                                      onChange={(e) => {
                                        const items = splitMultilineItems(e.target.value);
                                        setCourses((prev) =>
                                          prev.map((c, i) =>
                                            i === selectedCourseIdx
                                              ? {
                                                  ...c,
                                                  sessions: c.sessions.map((s, j) =>
                                                    j === sIdx ? { ...s, objectives: items } : s
                                                  ),
                                                }
                                              : c
                                          )
                                        );
                                      }}
                                      className="w-full px-2 py-1.5 rounded-lg bg-white text-[#0f172a] border-2 border-[#0f172a] dark:bg-[#0b1324] dark:text-[#f8fafc] dark:border-[#475569] text-xs leading-relaxed resize-y"
                                    />
                                  </div>

                                  <div>
                                    <label className="block text-[11px] font-bold text-[#0f172a] dark:text-[#e2e8f0] mb-1">
                                      Gợi ý phụ huynh hỏi con (mỗi dòng 1 câu)
                                    </label>
                                    <textarea
                                      rows={2}
                                      value={(sess.parentDiscussionQuestions || []).join("\n")}
                                      placeholder="Hôm nay con đã lắp mô hình gì?"
                                      onChange={(e) => {
                                        const items = splitMultilineItems(e.target.value);
                                        setCourses((prev) =>
                                          prev.map((c, i) =>
                                            i === selectedCourseIdx
                                              ? {
                                                  ...c,
                                                  sessions: c.sessions.map((s, j) =>
                                                    j === sIdx
                                                      ? { ...s, parentDiscussionQuestions: items }
                                                      : s
                                                  ),
                                                }
                                              : c
                                          )
                                        );
                                      }}
                                      className="w-full px-2 py-1.5 rounded-lg bg-white text-[#0f172a] border-2 border-[#0f172a] dark:bg-[#0b1324] dark:text-[#f8fafc] dark:border-[#475569] text-xs leading-relaxed resize-y"
                                    />
                                  </div>
                                </div>

                                <div className="space-y-1.5">
                                  <div className="flex items-center justify-between">
                                    <span className="text-[11px] font-bold text-[#0f172a] dark:text-[#e2e8f0]">
                                      Hướng dẫn lắp ráp / bài mẫu (buildGuides)
                                    </span>
                                    <button
                                      type="button"
                                      onClick={() => {
                                        setCourses((prev) =>
                                          prev.map((c, i) =>
                                            i === selectedCourseIdx
                                              ? {
                                                  ...c,
                                                  sessions: c.sessions.map((s, j) =>
                                                    j === sIdx
                                                      ? {
                                                          ...s,
                                                          buildGuides: [
                                                            ...(s.buildGuides || []),
                                                            { title: "", url: "" },
                                                          ],
                                                        }
                                                      : s
                                                  ),
                                                }
                                              : c
                                          )
                                        );
                                      }}
                                      className="neo-btn-neutral px-2 py-0.5 rounded-lg text-[11px] font-black cursor-pointer"
                                    >
                                      + Thêm hướng dẫn
                                    </button>
                                  </div>

                                  {(sess.buildGuides || []).map((guide, gIdx) => (
                                    <div key={gIdx} className="flex flex-wrap items-center gap-1.5">
                                      <input
                                        type="text"
                                        value={guide.title}
                                        placeholder="Tên hướng dẫn..."
                                        onChange={(e) => {
                                          const val = e.target.value;
                                          setCourses((prev) =>
                                            prev.map((c, i) =>
                                              i === selectedCourseIdx
                                                ? {
                                                    ...c,
                                                    sessions: c.sessions.map((s, j) =>
                                                      j === sIdx
                                                        ? {
                                                            ...s,
                                                            buildGuides: (s.buildGuides || []).map(
                                                              (bg, k) =>
                                                                k === gIdx
                                                                  ? { ...bg, title: val }
                                                                  : bg
                                                            ),
                                                          }
                                                        : s
                                                    ),
                                                  }
                                                : c
                                            )
                                          );
                                        }}
                                        className="w-40 px-2 py-1 rounded-lg bg-white text-[#0f172a] border-2 border-[#0f172a] dark:bg-[#0b1324] dark:text-[#f8fafc] dark:border-[#475569] text-xs font-medium"
                                      />
                                      <input
                                        type="url"
                                        value={guide.url}
                                        placeholder="https://..."
                                        onChange={(e) => {
                                          const val = e.target.value;
                                          setCourses((prev) =>
                                            prev.map((c, i) =>
                                              i === selectedCourseIdx
                                                ? {
                                                    ...c,
                                                    sessions: c.sessions.map((s, j) =>
                                                      j === sIdx
                                                        ? {
                                                            ...s,
                                                            buildGuides: (s.buildGuides || []).map(
                                                              (bg, k) =>
                                                                k === gIdx
                                                                  ? { ...bg, url: val }
                                                                  : bg
                                                            ),
                                                          }
                                                        : s
                                                    ),
                                                  }
                                                : c
                                            )
                                          );
                                        }}
                                        className="flex-1 min-w-[160px] px-2 py-1 rounded-lg bg-white text-[#0f172a] border-2 border-[#0f172a] dark:bg-[#0b1324] dark:text-[#f8fafc] dark:border-[#475569] text-xs font-medium"
                                      />
                                      {getSafeExternalHttpUrl(guide.url) && (
                                        <button
                                          type="button"
                                          onClick={() =>
                                            openQrForUrl(
                                              guide.url,
                                              guide.title || `Hướng dẫn B${sess.sessionNumber}`,
                                              activeCourse.courseCode
                                            )
                                          }
                                          className="neo-btn-yellow mindx-dark-keep px-2 py-1 rounded-lg text-[11px] font-black cursor-pointer"
                                        >
                                          QR
                                        </button>
                                      )}
                                      <button
                                        type="button"
                                        onClick={() => {
                                          setCourses((prev) =>
                                            prev.map((c, i) =>
                                              i === selectedCourseIdx
                                                ? {
                                                    ...c,
                                                    sessions: c.sessions.map((s, j) =>
                                                      j === sIdx
                                                        ? {
                                                            ...s,
                                                            buildGuides: (
                                                              s.buildGuides || []
                                                            ).filter((_, k) => k !== gIdx),
                                                          }
                                                        : s
                                                    ),
                                                  }
                                                : c
                                            )
                                          );
                                        }}
                                        className="neo-btn-danger mindx-dark-keep px-2 py-1 rounded-lg text-[11px] font-black cursor-pointer"
                                      >
                                        ✕
                                      </button>
                                    </div>
                                  ))}
                                </div>
                              </div>
                            </details>
                          </div>
                        ))}
                      </div>
                    </div>
                  </>
                    )}
                  </>
                )}
              </div>
              </div>
            </div>
          )}

          {/* ========================================================= */}
          {/* TAB 2: QUẢN LÝ BỘ THẺ NHẬN XÉT NHANH (QUICK TAGS)          */}
          {/* ========================================================= */}
          {activeTab === "quickTags" && (
            <div className="neo-section-card p-5 rounded-2xl space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-3 border-b-2 border-[#0f172a]/15 dark:border-slate-800 pb-3.5">
                <h2 className="neo-title-text text-base font-black">
                  Bộ Thẻ Đánh Giá Nhanh (Quick Tags)
                </h2>

                <div className="flex items-center space-x-2">
                  <button
                    type="button"
                    onClick={() => {
                      setQuickTags((prev) => [
                        ...prev,
                        {
                          category: `coding_custom_${prev.length + 1}`,
                          categoryName: `Nhóm đánh giá mới ${prev.length + 1}`,
                          track: "coding",
                          tags: [
                            {
                              id: `tag_new_${Date.now()}`,
                              label: "Chủ động phát biểu xây dựng bài",
                              sentiment: "positive",
                              role: "positive",
                              hint: "Khen ngợi tinh thần tích cực trong giờ học",
                            },
                          ],
                        },
                      ]);
                    }}
                    className="flex items-center space-x-1 px-3 py-2 rounded-lg bg-purple-600 hover:bg-purple-500 text-white text-xs font-semibold cursor-pointer"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    <span>Thêm nhóm thẻ</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => handleSaveSection("quickTags")}
                    disabled={savingSection === "quickTags"}
                    className="flex items-center space-x-1.5 px-4 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white text-xs font-bold cursor-pointer"
                  >
                    {savingSection === "quickTags" ? (
                      <Loader2 className="w-4 h-4 animate-spin" />
                    ) : (
                      <Save className="w-4 h-4" />
                    )}
                    <span>Lưu Bộ Thẻ Quick Tags</span>
                  </button>
                </div>
              </div>

              <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                {quickTags.map((cat, catIdx) => {
                  const catKey = String(cat.category || "").toLowerCase();
                  const catName = String(cat.categoryName || "").toLowerCase();
                  const rawTrack = String(cat.track || "").toLowerCase();
                  const currentTrack: "common" | "coding" | "robotics" | "session14" =
                    rawTrack === "session14" ||
                    rawTrack === "robotics" ||
                    rawTrack === "coding" ||
                    rawTrack === "common"
                      ? rawTrack
                      : catKey.startsWith("spck_") || catKey.includes("session14")
                      ? "session14"
                      : catKey.includes("robot") ||
                        catKey.startsWith("rob_") ||
                        /robot|lắp ráp|cơ khí|cảm biến|🤖/i.test(catName)
                      ? "robotics"
                      : catKey === "execution" ||
                        catKey.includes("coding") ||
                        catKey.startsWith("exec_") ||
                        /lập trình|code|cú pháp|💻/i.test(catName)
                      ? "coding"
                      : "common";

                  return (
                    <div
                      key={catIdx}
                      className="p-4 rounded-xl bg-slate-950 border border-slate-800 space-y-3"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <input
                          type="text"
                          value={cat.categoryName}
                          onChange={(e) => {
                            const val = e.target.value;
                            setQuickTags((prev) =>
                              prev.map((c, i) =>
                                i === catIdx ? { ...c, categoryName: val } : c
                              )
                            );
                          }}
                          className="flex-1 min-w-[180px] px-2.5 py-1 rounded bg-slate-900 border border-slate-700 text-purple-300 font-bold text-xs"
                        />
                        <select
                          value={currentTrack}
                          onChange={(e) => {
                            const nextTrack = e.target.value as
                              | "common"
                              | "coding"
                              | "robotics"
                              | "session14";
                            setQuickTags((prev) =>
                              prev.map((c, i) => {
                                if (i !== catIdx) return c;
                                const isCoreCategory =
                                  c.category === "regular_coding" ||
                                  c.category === "regular_robotics" ||
                                  c.category === "spck_session14_presentation" ||
                                  c.category === "spck_session14_product";
                                if (isCoreCategory) {
                                  return { ...c, track: nextTrack };
                                }
                                const rawBase =
                                  c.category
                                    .replace(/^(robotics_|coding_|common_|spck_)/i, "")
                                    .trim() || `group_${i + 1}`;
                                const nextCat =
                                  nextTrack === "session14"
                                    ? `spck_${rawBase}`
                                    : nextTrack === "robotics"
                                    ? rawBase === "robotics"
                                      ? "robotics"
                                      : `robotics_${rawBase}`
                                    : nextTrack === "coding"
                                    ? rawBase === "execution"
                                      ? "execution"
                                      : `coding_${rawBase}`
                                    : rawBase;
                                return { ...c, category: nextCat, track: nextTrack };
                              })
                            );
                          }}
                          className={`px-2 py-1 rounded border text-[11px] font-semibold cursor-pointer ${
                            currentTrack === "session14"
                              ? "bg-purple-950/50 border-purple-600/60 text-purple-300"
                              : currentTrack === "robotics"
                              ? "bg-orange-950/50 border-orange-600/60 text-orange-300"
                              : currentTrack === "coding"
                              ? "bg-cyan-950/50 border-cyan-600/60 text-cyan-300"
                              : "bg-slate-900 border-slate-700 text-slate-300"
                          }`}
                          title="Chọn hướng lớp học sẽ hiển thị nhóm thẻ này"
                        >
                          <option value="coding">💻 Hướng Lập trình (Buổi 1–13)</option>
                          <option value="robotics">🤖 Hướng Robotics (Buổi 1–13)</option>
                          <option value="session14">🎓 Buổi 14 — SPCK</option>
                          <option value="common">🌐 Dùng chung (Buổi 1–13)</option>
                        </select>
                        <button
                          type="button"
                          onClick={() => {
                            setQuickTags((prev) => [
                              ...prev.map((c, i) =>
                                i === catIdx
                                  ? {
                                      ...c,
                                      tags: [
                                        ...c.tags,
                                        {
                                          id: `tag_${catIdx}_${Date.now()}`,
                                          label: "Thẻ nhận xét mới",
                                          sentiment: "positive" as const,
                                          role: "positive",
                                          hint: "",
                                        },
                                      ],
                                    }
                                  : c
                              ),
                            ]);
                          }}
                          className="px-2 py-1 rounded bg-slate-800 hover:bg-slate-700 text-xs text-purple-300 cursor-pointer"
                        >
                          + Thêm thẻ
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            setQuickTags((prev) => prev.filter((_, i) => i !== catIdx))
                          }
                          className="text-xs text-rose-400 hover:text-rose-300 px-1.5 cursor-pointer"
                        >
                          Xóa nhóm
                        </button>
                      </div>

                      <div className="space-y-2 max-h-64 overflow-y-auto pr-1">
                        {cat.tags.map((tag, tIdx) => (
                          <div
                            key={tIdx}
                            className="flex flex-col gap-1.5 p-2 rounded bg-slate-900 border border-slate-800"
                          >
                            <div className="flex items-center gap-2">
                              <input
                                type="text"
                                value={tag.label}
                                onChange={(e) => {
                                  const val = e.target.value;
                                  setQuickTags((prev) =>
                                    prev.map((c, i) =>
                                      i === catIdx
                                        ? {
                                            ...c,
                                            tags: c.tags.map((t, j) =>
                                              j === tIdx ? { ...t, label: val } : t
                                            ),
                                          }
                                        : c
                                    )
                                  );
                                }}
                                placeholder="Nhãn hiển thị trên nút bấm..."
                                className="flex-1 px-2 py-1 rounded bg-slate-950 border border-slate-700 text-white text-xs font-medium"
                              />
                              <select
                                value={tag.sentiment}
                                onChange={(e) => {
                                  const sent = e.target.value as QuickTagItem["sentiment"];
                                  setQuickTags((prev) =>
                                    prev.map((c, i) =>
                                      i === catIdx
                                        ? {
                                            ...c,
                                            tags: c.tags.map((t, j) =>
                                              j === tIdx ? { ...t, sentiment: sent } : t
                                            ),
                                          }
                                        : c
                                    )
                                  );
                                }}
                                className="px-2 py-1 rounded bg-slate-950 border border-slate-700 text-xs text-slate-300"
                              >
                                <option value="positive">Tích cực</option>
                                <option value="constructive">Cần cải thiện</option>
                                <option value="neutral">Trung lập</option>
                              </select>
                              <select
                                value={tag.role || "positive"}
                                onChange={(e) => {
                                  const nextRole = e.target.value;
                                  setQuickTags((prev) =>
                                    prev.map((c, i) =>
                                      i === catIdx
                                        ? {
                                            ...c,
                                            tags: c.tags.map((t, j) =>
                                              j === tIdx ? { ...t, role: nextRole } : t
                                            ),
                                          }
                                        : c
                                    )
                                  );
                                }}
                                title="Vai trò phân loại cấp độ học sinh (5 cấp độ)"
                                className="px-2 py-1 rounded bg-slate-950 border border-slate-700 text-[11px] text-purple-300"
                              >
                                <option value="excellent">Vận dụng / Giỏi (excellent)</option>
                                <option value="good">Tiếp thu tốt (good)</option>
                                <option value="positive">Thái độ tốt (positive)</option>
                                <option value="slow">Tiếp thu chậm (slow)</option>
                                <option value="distracted">Mất tập trung (distracted)</option>
                                <option value="improve">Cần rèn luyện (improve)</option>
                              </select>
                              <button
                                type="button"
                                onClick={() => {
                                  setQuickTags((prev) =>
                                    prev.map((c, i) =>
                                      i === catIdx
                                        ? {
                                            ...c,
                                            tags: c.tags.filter((_, j) => j !== tIdx),
                                          }
                                        : c
                                    )
                                  );
                                }}
                                className="text-xs text-rose-400 hover:text-rose-300 px-1 cursor-pointer"
                              >
                                ✕
                              </button>
                            </div>
                            <input
                              type="text"
                              value={tag.hint || ""}
                              onChange={(e) => {
                                const val = e.target.value;
                                setQuickTags((prev) =>
                                  prev.map((c, i) =>
                                    i === catIdx
                                      ? {
                                          ...c,
                                          tags: c.tags.map((t, j) =>
                                            j === tIdx ? { ...t, hint: val } : t
                                          ),
                                        }
                                      : c
                                  )
                                );
                              }}
                              placeholder="Gợi ý chi tiết cho AI khi giáo viên chọn thẻ này..."
                              className="w-full px-2 py-1 rounded bg-slate-950/60 border border-slate-800 text-slate-400 text-[11px]"
                            />
                          </div>
                        ))}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </>
      )}

      <SyllabusQrModal
        open={qrModal.open}
        onClose={() => setQrModal((prev) => ({ ...prev, open: false }))}
        url={qrModal.url}
        title={qrModal.title}
        subtitle={qrModal.subtitle}
      />
    </div>
  );
}
