"use client";

import React, { useState, useEffect, useRef } from "react";
import Link from "next/link";
import {
  RefreshCw,
  Sparkles,
  CheckCircle,
  Copy,
  Send,
  AlertCircle,
  Clock,
  Check,
  ShieldCheck,
  UserCheck,
  ExternalLink,
} from "lucide-react";
import { ClassPicker } from "@/components/class-picker";
import {
  buildLmsClassCommentsUrl as sharedBuildLmsClassCommentsUrl,
} from "@/lib/lms/lms-class-url";
import {
  formatBtvnNeedsReviewReasonVi as sharedFormatBtvnNeedsReviewReasonVi,
} from "@/lib/report-card/homework-completion-helpers";
import {
  formatShortZaloName as sharedFormatShortZaloName,
  addDaysToDdMmYyyy as sharedAddDaysToDdMmYyyy,
  addDaysToDdMmYyyyDetailed as sharedAddDaysToDdMmYyyyDetailed,
  buildAutoZaloBroadcastText as sharedBuildAutoZaloBroadcastText,
  buildAutoZaloNewHomeworkBlock as sharedBuildAutoZaloNewHomeworkBlock,
  doesZaloTextContainExactUrl as sharedDoesZaloTextContainExactUrl,
  sanitizeZaloPlainText as sharedSanitizeZaloPlainText,
  type BuildAutoZaloBroadcastParams,
  type ZaloBroadcastTemplateMode,
} from "@/lib/zalo/zalo-summary";
import {
  convertZaloTextToRichHtml as sharedConvertZaloTextToRichHtml,
  copyZaloToClipboard as sharedCopyZaloToClipboard,
  extractZaloNewHomeworkOnly as sharedExtractZaloNewHomeworkOnly,
  extractZaloOldBtvnStatusOnly as sharedExtractZaloOldBtvnStatusOnly,
  type CopyZaloClipboardResult,
  type ExtractZaloNewHomeworkOptions,
  type ZaloSectionExtractResult,
} from "@/lib/zalo/zalo-rich-text";
import {
  isSyllabusContentPendingVerification as sharedIsSyllabusContentPendingVerification,
  resolveCourseSyllabusForClass as sharedResolveCourseSyllabusForClass,
  type CourseSyllabusResolution,
} from "@/lib/curriculum/course-progression";
import { SyllabusQrModal } from "@/components/syllabus-qr-modal";
import { StudentProgressDrawer } from "@/components/student-progress-drawer";
import {
  inspectSessionCommentQc as sharedInspectSessionCommentQc,
  inspectSessionSummaryQc as sharedInspectSessionSummaryQc,
  type QcWarning,
  type SessionCommentQcResult,
  type SessionSummaryQcResult,
} from "@/lib/comments/comment-qc-guard";
import {
  resolveCheckpointSessionsForClass as sharedResolveCheckpointSessionsForClass,
  isCheckpointSession as sharedIsCheckpointSession,
} from "@/lib/quick-tags";
import {
  COMPETENCY_AREA_SPECS,
  DEFAULT_CHECKPOINT_THEORY_QUESTION_COUNT,
  DEFAULT_CHECKPOINT_THEORY_QUESTION_GRADE,
  LEGO_COMPETENCY_AREA_SPECS,
  calculateCompetencyAverageForClassPure,
  computeTheoryScoreFromQuestionResults as sharedComputeTheoryScoreFromQuestionResults,
  deriveAggregateCompetencySource as sharedDeriveAggregateCompetencySource,
  formatCheckpointScoreHeaderLine,
  getCompetencyKeysForClassPure as sharedGetCompetencyKeysForClassPure,
  getCompetencySpecsForClassPure,
  hasMatchingCheckpointLmsCompetency as sharedHasMatchingCheckpointLmsCompetency,
  isLegoRoboticsClassCodePure,
  isRoboticsClassCodePure,
  isTheoryScoreValidForCheckpointQuestions as sharedIsTheoryScoreValidForCheckpointQuestions,
  mapTheoryScoreToQuestionResults as sharedMapTheoryScoreToQuestionResults,
  mergeCheckpointStudentData,
  parseCheckpointDataJson,
  parseCompetencyScoresPure,
  sanitizeTheoryQuestionResults as sharedSanitizeTheoryQuestionResults,
  upsertCheckpointHeaderIntoFinalText,
  type CheckpointScoreConflictDetail,
  type CheckpointStageInfo,
  type CheckpointStudentData,
  type CompetencyScores,
  type CompetencySourceByKey,
  type ConfirmOverwriteCheckpointSnapshot,
} from "@/lib/checkpoint/checkpoint-competency";

interface SessionItem {
  sessionId: string;
  sessionNumber: number;
  topic: string;
  lmsTopic?: string;
  topicSource?: string;
  lmsSlotId?: string;
  date?: string;
  sessionDate?: string;
  scheduledDate?: string;
  startTime?: string;
  endTime?: string;
}

interface StudentItem {
  studentId: string;
  classId: string;
  sessionId?: string;
  fullName: string;
  isActive: boolean;
  attendanceStatus?: "PRESENT" | "ABSENT" | "LATE" | "UNKNOWN";
  quickTags?: string[];
  inheritedFromSession?: number;
  quickTagsConfirmedToday?: boolean;
  isAutoDefaultTag?: boolean;
  teacherNote?: string;
  strengths?: string;
  improvements?: string;
  actionPlan?: string;
  finalText?: string;
  contentHash?: string;
  status?:
    | "INSUFFICIENT_INFO"
    | "DRAFT"
    | "WAITING_APPROVAL"
    | "APPROVED"
    | "SAVING"
    | "VERIFIED"
    | "FAILED";
  verifiedAt?: string | null;
  errorMessage?: string | null;
  reconciliationAlert?: string | null;
  checkpointData?: CheckpointStudentData | null;
}

interface QuickFixProposalState {
  studentId: string;
  classId: string;
  sessionId: string;
  navEpoch: number;
  requestSeq: number;
  editVersionAtRequest: number;
  originalText: string;
  proposal: {
    strengths: string;
    improvements: string;
    actionPlan: string;
    formattedFullComment: string;
  };
  remainingWarnings: QcWarning[];
  contextPin: {
    classId: string;
    sessionId: string;
    studentId: string;
    expectedRowVer: number | null;
    expectedStatus: string | null;
    expectedReconciliationAlert: string | null;
    expectedDraftTextHash: string;
    expectedTeacherNoteHash: string;
    expectedQuickTagsHash: string;
    expectedAttendanceStatus: string;
    expectedCheckpointCoreHash: string | null;
    generatedAt?: string;
  };
  clientRowVerAtRequest: number;
  clientFieldBaseMapAtRequest: Record<string, number>;
  clientStatusAtRequest: string;
  clientReconciliationAlertAtRequest: string | null;
  clientFinalTextAtRequest: string;
  clientTeacherNoteAtRequest: string;
  clientQuickTagsKeyAtRequest: string;
  clientAttendanceAtRequest: string;
  clientCheckpointKeyAtRequest: string;
}

interface BtvnNeedsReviewItem {
  studentId: string;
  fullName: string;
  displayName: string;
  reason: string;
  rawText?: string;
  taskIndices?: number[];
}

interface BtvnPreviewState {
  source: "LMS_CACHE" | "LMS_LIVE" | "IMAGE_OCR";
  classId: string;
  sessionId: string;
  targetHomeworkSession: number;
  status:
    | "OK"
    | "NEEDS_REVIEW"
    | "CACHE_MISS"
    | "NO_HOMEWORK_ASSIGNED"
    | "AMBIGUOUS_COLUMNS"
    | "OCR_PREVIEW";
  scrapedAt: string | null;
  needsTeacherConfirm: boolean;
  statusMessage?: string;
  warning?: string;
  unsubmittedDisplayNames: string[];
  redoDisplayNames: string[];
  needsReviewStudents: BtvnNeedsReviewItem[];
  part2Text: string;
  canAttach: boolean;
  attached: boolean;
}

interface BtvnCacheMissBannerState {
  classId: string;
  sessionId: string;
  targetHomeworkSession: number;
  message: string;
}

interface CheckpointOverwriteModalState {
  classId: string;
  classCode: string;
  sessionId: string;
  conflicts: CheckpointScoreConflictDetail[];
  alreadyVerifiedCount: number;
  summaryContext?: { skippedInsufficientCount?: number; approveFailedCount?: number };
  driftedOnRetry?: boolean;
}

interface QuickTagItem {
  id: string;
  label: string;
  sentiment?: "positive" | "constructive" | "neutral";
  hint?: string;
  category?: string;
  categoryName?: string;
  track?: "coding" | "robotics" | "session14" | "common";
  role?: "excellent" | "good" | "positive" | "slow" | "distracted" | "improve";
}

function classifyQuickTagTrack(tag: QuickTagItem): "common" | "coding" | "robotics" | "session14" {
  const track = String(tag.track || "").trim().toLowerCase();
  if (track === "session14" || track === "spck") return "session14";
  if (track === "robotics") return "robotics";
  if (track === "coding") return "coding";
  if (track === "common") return "common";
  const cat = String(tag.category || "").toLowerCase();
  const catName = String(tag.categoryName || "").toLowerCase();
  const id = String(tag.id || "").toLowerCase();
  if (
    cat.startsWith("spck_") ||
    cat.includes("session14") ||
    id.startsWith("s14_") ||
    /buổi\s*14|spck/i.test(catName)
  ) {
    return "session14";
  }
  if (
    cat.includes("robot") ||
    cat.startsWith("rob_") ||
    id.startsWith("rob_") ||
    /robot|lắp ráp|cơ khí|cảm biến|🤖/i.test(catName)
  ) {
    return "robotics";
  }
  if (
    cat === "execution" ||
    cat.includes("coding") ||
    cat.startsWith("code_") ||
    cat.startsWith("exec_") ||
    id.startsWith("code_") ||
    id.startsWith("exec_") ||
    /lập trình|code|cú pháp|💻/i.test(catName)
  ) {
    return "coding";
  }
  return "common";
}

function isLegoRoboticsClassCodeSafe(code?: string | null): boolean {
  if (typeof isLegoRoboticsClassCodePure === "function") {
    return isLegoRoboticsClassCodePure(code);
  }
  const combined = String(code || "").trim().toUpperCase();
  if (!combined) return false;
  return (
    /(?:^|[-_\s])(?:KIND[-_\s]*ROB[A-Z0-9]*|ROB[46](?:[BAI][A-Z0-9]*|\+)?|LEGO[A-Z0-9]*|KIRO[A-Z0-9]*)(?=$|[-_\s])/i.test(
      combined
    ) || /(?:RBT|ROBOTICS)\s*[46]\+/i.test(combined)
  );
}

function isRoboticsClassCodeSafe(code?: string | null): boolean {
  if (typeof isRoboticsClassCodePure === "function") {
    return isRoboticsClassCodePure(code);
  }
  const s = String(code || "").trim().toUpperCase();
  if (!s) return false;
  if (isLegoRoboticsClassCodeSafe(s)) return true;
  return /(?:^|[-_\s])(ROB|ROBO|ROBOT|ROBOTICS|PREB|PREA|PREI|ARM|ARMA|ARMB|ARMI|SEM|SEMA|SEMB|SEMI|EV3|VEX|SPIKE|WEDO|ARDUINO)[A-Z0-9]*\b/i.test(
    s
  );
}

function detectTrackByClassCode(code: string): "coding" | "robotics" {
  const raw = String(code || "").trim();
  return isRoboticsClassCodeSafe(raw) || /(?:rob|pre[bai]|arm[bai]|semi[bai]|vex|kiro|lego)/i.test(raw)
    ? "robotics"
    : "coding";
}

function isQuickTagLevel(tagOrLabel: QuickTagItem | string, allTags?: QuickTagItem[]): boolean {
  if (typeof tagOrLabel === "object" && tagOrLabel !== null) {
    const cat = String(tagOrLabel.category || "").toLowerCase();
    const id = String(tagOrLabel.id || "").toLowerCase();
    const label = String(tagOrLabel.label || "").trim();
    return cat.startsWith("level") || id.startsWith("lvl_") || /^(🌟|👍|🛠️)/.test(label);
  }
  const label = String(tagOrLabel || "").trim();
  if (/^(🌟|👍|🛠️)/.test(label)) return true;
  if (Array.isArray(allTags)) {
    const matched = allTags.find((t) => t.label === label);
    if (matched) return isQuickTagLevel(matched);
  }
  return false;
}

function resolveStudentSkillLevelLabel(
  tags?: string[],
  configuredTags?: QuickTagItem[]
): {
  levelCode: 1 | 2 | 3 | 4 | 5 | 0;
  label: string;
  badgeClass: string;
} {
  const cleanTags = Array.isArray(tags)
    ? tags
        .map((t) => String(t || "").trim())
        .filter(
          (t) =>
            Boolean(t) &&
            !/^s14_|slide thuyết trình|phụ thuộc.*vào ai|bố cục.*flexbox|thuyết trình còn nhỏ|sản phẩm chạy mượt/i.test(
              t
            )
        )
    : [];
  if (cleanTags.length === 0) {
    return {
      levelCode: 0,
      label: "Chưa chọn thẻ",
      badgeClass: "bg-slate-800 text-slate-400 border-slate-700",
    };
  }

  const lookup = new Map<string, QuickTagItem>();
  if (Array.isArray(configuredTags)) {
    for (const t of configuredTags) {
      if (classifyQuickTagTrack(t) === "session14") continue;
      if (t?.label) lookup.set(t.label.trim().toLowerCase(), t);
      if (t?.id) lookup.set(t.id.trim().toLowerCase(), t);
    }
  }

  let hasExcellent = false;
  let hasGood = false;
  let hasSlow = false;
  let hasDistracted = false;
  let hasImprove = false;
  let positiveCount = 0;

  for (const raw of cleanTags) {
    const lower = raw.toLowerCase();
    const matched = lookup.get(lower);
    const role = String(matched?.role || "").trim().toLowerCase();

    if (role) {
      if (role === "excellent") {
        hasExcellent = true;
        positiveCount++;
      } else if (role === "distracted") {
        hasDistracted = true;
      } else if (role === "slow") {
        hasSlow = true;
      } else if (role === "improve") {
        hasImprove = true;
      } else if (role === "good" || role === "positive") {
        hasGood = true;
        positiveCount++;
      }
      continue;
    }

    if (
      /xuất sắc|giỏi|vận dụng.*sáng tạo|sáng tạo|chủ động thử.*sửa lỗi|🌟|💡|🧠|lvl_.*xuat_sac|tier_1/i.test(
        lower
      )
    ) {
      hasExcellent = true;
      positiveCount++;
      continue;
    }
    if (
      /mất tập trung|cần nhắc tập trung|xao nhãng|nói chuyện riêng|làm việc riêng|cần tập trung hơn|👀|tier_3/i.test(
        lower
      )
    ) {
      hasDistracted = true;
      continue;
    }
    if (
      /thao tác.*chậm|cú pháp còn chậm|lập trình cần hỗ trợ|lúng túng|hay nhầm lệnh|⌨️|🔌|🧩|🐛/i.test(
        lower
      )
    ) {
      hasImprove = true;
      continue;
    }
    if (
      /tiếp thu chậm|lắp ráp còn chậm|lắp ráp cần hỗ trợ|nhầm chốt|cần kèm|trung bình|chưa kịp|🐢|🔩|🛠️|lvl_.*can_kem|tier_4|tier_5/i.test(
        lower
      )
    ) {
      hasSlow = true;
      continue;
    }
    if (
      /tiếp thu tốt|làm bài tập đầy đủ|lắp ráp đúng mẫu|lập trình chạy đúng|lắp ráp.*lập trình tốt|hăng hái|phối hợp nhóm|hợp tác nhóm|giữ kit tốt|đạt yêu cầu|khá|tốt|tích cực|hiểu bài nhanh|👍|✅|📝|🙋|🤖|🔧|💻|🤝|lvl_.*dat|tier_2/i.test(
        lower
      )
    ) {
      hasGood = true;
      positiveCount++;
    }
  }

  if (positiveCount >= 3 && !hasSlow && !hasDistracted && !hasImprove) {
    hasExcellent = true;
  }

  const needsSupport = hasSlow || (hasImprove && !hasGood && !hasExcellent);

  if (needsSupport && hasDistracted) {
    return {
      levelCode: 5,
      label: "Cấp độ 5 - Trung bình, mất tập trung",
      badgeClass: "bg-rose-500/20 text-rose-300 border-rose-500/40",
    };
  }
  if (needsSupport) {
    return {
      levelCode: 4,
      label: "Cấp độ 4 - Trung bình",
      badgeClass: "bg-orange-500/20 text-orange-300 border-orange-500/40",
    };
  }
  if (hasDistracted && (hasGood || hasExcellent)) {
    return {
      levelCode: 3,
      label: "Cấp độ 3 - Khá nhưng mất tập trung",
      badgeClass: "bg-amber-500/20 text-amber-300 border-amber-500/40",
    };
  }
  if (hasDistracted) {
    return {
      levelCode: 5,
      label: "Cấp độ 5 - Trung bình, mất tập trung",
      badgeClass: "bg-rose-500/20 text-rose-300 border-rose-500/40",
    };
  }
  if (hasExcellent && !hasImprove) {
    return {
      levelCode: 1,
      label: "Cấp độ 1 - Giỏi",
      badgeClass: "bg-emerald-500/20 text-emerald-300 border-emerald-500/40",
    };
  }
  return {
    levelCode: 2,
    label: "Cấp độ 2 - Khá",
    badgeClass: "bg-cyan-500/20 text-cyan-300 border-cyan-500/40",
  };
}

interface SyllabusSession {
  sessionNumber: number;
  topic: string;
  keyKnowledge: string[];
  homeworkBrief: string;
  studyMaterialsUrl?: string;
  studyMaterialsLabel?: string;
  slideUrl?: string;
  reviewDocUrl?: string;
  reviewDocLabel?: string;
  buildGuides?: Array<{ title: string; url: string }>;
  parentDiscussionQuestions?: string[];
  studentBookPages?: string;
  contentStatus?: "VERIFIED" | "PENDING_VERIFICATION";
}

interface SyllabusCourse {
  courseCode: string;
  courseName: string;
  platform?: string;
  checkpointSessions?: number[];
  studyMaterialsUrl?: string;
  studyMaterialsLabel?: string;
  studentBookUrl?: string;
  studentBookLabel?: string;
  contentStatus?: "VERIFIED" | "PENDING_VERIFICATION";
  sessions: SyllabusSession[];
}

interface MatchedCourseResolutionDto {
  status: "MATCHED" | "NEEDS_SELECTION" | "UNMATCHED";
  classCode: string;
  isLego: boolean;
  isRobotics: boolean;
  courseCode: string | null;
  courseName: string | null;
  matchedBy: "override" | "class_code" | "none";
  candidateCourseCodes: string[];
  contentStatus: string | null;
  reason?: string;
}

interface RunningClassOption {
  classCode: string;
  lmsClassId?: string;
  courseName?: string;
  center?: string;
  timeSlot?: string;
  status?: string;
  isSubstitute?: boolean;
  substituteMainTeacher?: string;
  substituteSessions?: number[];
  needsSync?: boolean;
}

function doesClassCodeMatchCourseCodeUi(classCodeRaw: string, courseCodeRaw: string): boolean {
  const cleanClass = String(classCodeRaw || "").trim().toUpperCase();
  const cleanCourse = String(courseCodeRaw || "").trim().toUpperCase();
  if (!cleanClass || !cleanCourse) return false;
  if (isLegoRoboticsClassCodeSafe(cleanClass) && !isLegoRoboticsClassCodeSafe(cleanCourse)) {
    return false;
  }
  if (cleanClass === cleanCourse) return true;
  const escaped = cleanCourse.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const tokenRe = new RegExp(`^${escaped}(?:$|\\d+$)`);
  const segments = cleanClass.split(/[^A-Z0-9]+/).filter(Boolean);
  return segments.some((seg) => tokenRe.test(seg));
}

function matchCourseForClassUi(
  classCodeRaw: string,
  list: SyllabusCourse[]
): SyllabusCourse | undefined {
  const upperCode = String(classCodeRaw || "").trim().toUpperCase();
  if (!upperCode || !Array.isArray(list) || list.length === 0) return undefined;
  const isClassLego = isLegoRoboticsClassCodeSafe(upperCode);
  const sorted = [...list].sort(
    (a, b) => String(b?.courseCode || "").length - String(a?.courseCode || "").length
  );
  return sorted.find((c) => {
    const courseCode = String(c?.courseCode || "").trim().toUpperCase();
    if (!courseCode) return false;
    if (isClassLego && !isLegoRoboticsClassCodeSafe(courseCode)) return false;
    return doesClassCodeMatchCourseCodeUi(upperCode, courseCode);
  });
}

function isGenericLessonTopicUi(raw?: string | null): boolean {
  const s = String(raw || "").trim();
  if (!s) return true;
  return /^(?:buổi|bài|session|lesson|slot)\s*\d+\s*$/i.test(s);
}

function serializeCheckpointPinForUi(cp?: CheckpointStudentData | null): string {
  if (!cp) return "";
  return JSON.stringify({
    cpStage: cp.cpStage ?? null,
    isLego: Boolean(cp.isLego),
    theoryScore: cp.theoryScore ?? null,
    practiceScore: cp.practiceScore ?? null,
    theoryQuestionResults: Array.isArray((cp as any).theoryQuestionResults)
      ? (cp as any).theoryQuestionResults
      : null,
    competencyScores: cp.competencyScores ?? null,
    competencySourceByKey: cp.competencySourceByKey ?? null,
  });
}

function mergePart2IntoManualZaloText(existingText: string, part2Text: string): string {
  const cleanPart2 = String(part2Text || "").trim();
  const rawExisting = String(existingText || "").replace(/\r\n/g, "\n").trim();
  if (!cleanPart2) return rawExisting;
  const part2Marker = "📊 TÌNH TRẠNG BÀI TẬP VỀ NHÀ:";
  const part3Marker = "📸 HÌNH ẢNH & TÀI LIỆU BUỔI HỌC:";

  let baseText = rawExisting;
  const p2Idx = baseText.indexOf(part2Marker);
  if (p2Idx >= 0) {
    const before = baseText.slice(0, p2Idx).trimEnd();
    const afterStart = baseText.slice(p2Idx);
    const p3InAfter = afterStart.indexOf(part3Marker);
    const after = p3InAfter >= 0 ? afterStart.slice(p3InAfter).trimStart() : "";
    baseText = [before, after].filter(Boolean).join("\n");
  }

  const p3Idx = baseText.indexOf(part3Marker);
  if (p3Idx >= 0) {
    const beforeP3 = baseText.slice(0, p3Idx).trimEnd();
    const fromP3 = baseText.slice(p3Idx).trimStart();
    return [beforeP3, cleanPart2, fromP3].filter(Boolean).join("\n").trim();
  }
  return [baseText, cleanPart2].filter(Boolean).join("\n").trim();
}

function removePart2FromManualZaloText(
  fullText: string,
  previousPart2?: string
): { text: string; removed: boolean } {
  const rawFull = String(fullText || "");
  const normFull = rawFull.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const normPrev = String(previousPart2 || "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .trim();

  if (normPrev) {
    const exactIdx = normFull.indexOf(normPrev);
    if (exactIdx >= 0) {
      const before = normFull.slice(0, exactIdx).trimEnd();
      const after = normFull.slice(exactIdx + normPrev.length).trimStart();
      const joined = [before, after]
        .filter(Boolean)
        .join("\n")
        .replace(/\n{3,}/g, "\n\n")
        .trim();
      return { text: joined, removed: true };
    }
  }

  const part2Marker = "📊 TÌNH TRẠNG BÀI TẬP VỀ NHÀ:";
  const p2Idx = normFull.indexOf(part2Marker);
  if (p2Idx >= 0) {
    const before = normFull.slice(0, p2Idx).trimEnd();
    const fromHeading = normFull.slice(p2Idx);
    const nextHeadingRe =
      /\n[ \t]*(?=(?:📸\s*HÌNH ẢNH|🚀\s*TIẾN ĐỘ|🌟\s*CẬP NHẬT|🎯\s*ĐÁNH GIÁ))/u;
    const nextMatch = nextHeadingRe.exec(fromHeading);
    const after = nextMatch ? fromHeading.slice(nextMatch.index + 1).trimStart() : "";
    const joined = [before, after]
      .filter(Boolean)
      .join("\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
    return { text: joined, removed: true };
  }

  return { text: rawFull, removed: false };
}

function formatBtvnScrapedAtLabel(raw?: string | null): string {
  const s = String(raw || "").trim();
  if (!s) return "";
  try {
    const d = new Date(s);
    if (Number.isNaN(d.getTime())) return s;
    const hh = String(d.getHours()).padStart(2, "0");
    const mm = String(d.getMinutes()).padStart(2, "0");
    const dd = String(d.getDate()).padStart(2, "0");
    const mo = String(d.getMonth() + 1).padStart(2, "0");
    return `${hh}:${mm} (${dd}/${mo})`;
  } catch {
    return s;
  }
}

function isValidLmsClassObjectIdInline(raw: unknown): boolean {
  const s = String(raw ?? "").trim();
  if (!s) return false;
  const lower = s.toLowerCase();
  if (
    lower === "undefined" ||
    lower === "null" ||
    lower === "true" ||
    lower === "false" ||
    lower === "nan"
  ) {
    return false;
  }
  return /^[a-zA-Z0-9_-]{8,64}$/.test(s);
}

function escapeHtmlInline(raw: string): string {
  return String(raw || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function buildLmsClassCommentsUrlSafe(params: {
  lmsBaseUrl?: string;
  classCode: string;
  lmsClassId?: string | null;
  tab?: number;
}): string {
  if (typeof sharedBuildLmsClassCommentsUrl === "function") {
    return sharedBuildLmsClassCommentsUrl(params);
  }
  const rawBase = String(params?.lmsBaseUrl || "").trim();
  const originMatch = rawBase.match(/^(https?:\/\/[a-zA-Z0-9.-]+(?::\d+)?)(?:\/|$)/i);
  const origin = originMatch ? originMatch[1].replace(/\/+$/, "") : "https://lms.mindx.edu.vn";
  const code = String(params?.classCode || "").trim().toUpperCase();
  if (!/^[A-Z0-9][A-Z0-9_-]{1,63}$/.test(code)) {
    return `${origin}/admin/classes`;
  }
  const encodedSearch = encodeURIComponent(JSON.stringify(code));
  const cleanId = String(params?.lmsClassId || "").trim();
  const tabNum =
    typeof params?.tab === "number" && Number.isInteger(params.tab) && params.tab >= 0
      ? params.tab
      : 10;
  if (isValidLmsClassObjectIdInline(cleanId)) {
    return `${origin}/admin/classes?search=${encodedSearch}&id=${encodeURIComponent(
      JSON.stringify(cleanId)
    )}&tab=${tabNum}`;
  }
  return `${origin}/admin/classes?search=${encodedSearch}`;
}

function findLatestActiveSessionId(sessionList: SessionItem[]): string {
  const candidates = (sessionList || []).filter((s) => Number(s.sessionNumber) < 14);
  if (candidates.length === 0) return "";
  const now = new Date();
  now.setHours(23, 59, 59, 999);

  let latestByDate = "";
  for (const s of candidates) {
    const rawDate = s.date || s.sessionDate || "";
    const m = rawDate.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
    if (m) {
      const d = new Date(parseInt(m[3], 10), parseInt(m[2], 10) - 1, parseInt(m[1], 10));
      if (d.getTime() <= now.getTime()) {
        latestByDate = s.sessionId;
      }
    }
  }
  return latestByDate || candidates[0].sessionId;
}

function getFallbackCompetencyKeysUi(
  isLego: boolean
): ReadonlyArray<keyof CompetencyScores> {
  return isLego
    ? [
        "knowledgeInClass",
        "skillComputational",
        "skillProblemSolving",
        "skillCreativity",
        "skillComputerUse",
        "skillCommunication",
        "attitudeInClass",
      ]
    : [
        "knowledgeSelfStudy",
        "knowledgeInClass",
        "skillCommunication",
        "skillComputerUse",
        "skillProblemSolving",
        "skillCreativity",
        "skillComputational",
        "attitudeHomework",
        "attitudeInClass",
      ];
}

function hasMatchingCheckpointLmsCompetency(
  cp: CheckpointStudentData | null | undefined,
  classCode?: string | null
): boolean {
  if (typeof sharedHasMatchingCheckpointLmsCompetency === "function") {
    return sharedHasMatchingCheckpointLmsCompetency(cp, classCode);
  }
  if (!cp?.lmsCompetencyScores) return false;
  if (!cp?.competencyScores) return true;
  const isLego = Boolean(cp.isLego || isLegoRoboticsClassCodeSafe(classCode));
  const keys = getFallbackCompetencyKeysUi(isLego);
  return keys.every(
    (k) => cp.competencyScores![k] === cp.lmsCompetencyScores![k]
  );
}

function needsStudentCheckpointLmsTick(
  isCheckpointSessionFlag: boolean,
  student: Pick<StudentItem, "checkpointData"> | null | undefined,
  classCode?: string | null
): boolean {
  return Boolean(
    isCheckpointSessionFlag &&
      student?.checkpointData?.competencyScores &&
      !hasMatchingCheckpointLmsCompetency(student?.checkpointData, classCode)
  );
}

const SESSION_PANEL_COLLAPSED_STORAGE_KEY = "mindx_sc_session_panel_collapsed";

function readStoredSessionPanelCollapsed(): boolean {
  try {
    if (typeof window === "undefined" || !window.localStorage) {
      return false;
    }
    const raw = window.localStorage.getItem(SESSION_PANEL_COLLAPSED_STORAGE_KEY);
    return raw === "1" || raw === "true";
  } catch {
    return false;
  }
}

function writeStoredSessionPanelCollapsed(collapsed: boolean): void {
  try {
    if (typeof window === "undefined" || !window.localStorage) {
      return;
    }
    window.localStorage.setItem(SESSION_PANEL_COLLAPSED_STORAGE_KEY, collapsed ? "true" : "false");
  } catch {}
}

function buildZaloDraftStorageKey(code: string, sessId: string): string {
  const c = String(code || "").trim().toUpperCase();
  const s = String(sessId || "").trim();
  if (!c || !s) return "";
  return `mindx_zalo_draft_v1_${c}_${s}`;
}

function readStoredZaloDraft(
  code: string,
  sessId: string
): { broadcastText?: string; part2Text?: string; isManuallyEdited?: boolean } | null {
  try {
    if (typeof window === "undefined" || !window.localStorage) {
      return null;
    }
    const key = buildZaloDraftStorageKey(code, sessId);
    if (!key) return null;
    const raw = window.localStorage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return {
      broadcastText:
        typeof parsed.broadcastText === "string" ? parsed.broadcastText : undefined,
      part2Text: typeof parsed.part2Text === "string" ? parsed.part2Text : undefined,
      isManuallyEdited:
        typeof parsed.isManuallyEdited === "boolean" ? parsed.isManuallyEdited : false,
    };
  } catch {
    return null;
  }
}

function writeStoredZaloDraft(
  code: string,
  sessId: string,
  draft: { broadcastText: string; part2Text: string; isManuallyEdited: boolean }
): void {
  try {
    if (typeof window === "undefined" || !window.localStorage) {
      return;
    }
    const key = buildZaloDraftStorageKey(code, sessId);
    if (!key) return;
    window.localStorage.setItem(key, JSON.stringify(draft));
  } catch {}
}

export default function SessionCommentsPage() {
  const safeCompetencyAreaSpecsUi =
    typeof COMPETENCY_AREA_SPECS !== "undefined" ? COMPETENCY_AREA_SPECS : [];
  const safeLegoCompetencySpecsUi =
    typeof LEGO_COMPETENCY_AREA_SPECS !== "undefined" ? LEGO_COMPETENCY_AREA_SPECS : [];
  const safeGetCompSpecsForClassUi = (code?: string | null) => {
    if (typeof getCompetencySpecsForClassPure === "function") {
      return getCompetencySpecsForClassPure(code);
    }
    return isLegoRoboticsClassCodeSafe(code)
      ? safeLegoCompetencySpecsUi
      : safeCompetencyAreaSpecsUi;
  };
  const safeCalcCompAvgForClassUi = (
    scores: CompetencyScores | Partial<CompetencyScores>,
    code?: string | null
  ) => {
    if (typeof calculateCompetencyAverageForClassPure === "function") {
      return calculateCompetencyAverageForClassPure(scores, code);
    }
    const keys = getFallbackCompetencyKeysUi(isLegoRoboticsClassCodeSafe(code));
    let sum = 0;
    for (const k of keys) {
      const val = Number((scores as Record<string, unknown>)?.[k]);
      sum += Number.isFinite(val) ? Math.max(1, Math.min(5, Math.round(val))) : 4;
    }
    return Number((sum / keys.length).toFixed(2));
  };
  const safeFormatCpHeaderUi =
    typeof formatCheckpointScoreHeaderLine === "function"
      ? formatCheckpointScoreHeaderLine
      : () => "";
  const safeParseCpDataUi =
    typeof parseCheckpointDataJson === "function" ? parseCheckpointDataJson : () => null;
  const safeMergeCpDataUi =
    typeof mergeCheckpointStudentData === "function"
      ? mergeCheckpointStudentData
      : (a: any, b: any) => a ?? b ?? null;
  const safeParseCompScoresUi =
    typeof parseCompetencyScoresPure === "function"
      ? parseCompetencyScoresPure
      : (x: any) => x;
  const safeUpsertCpHeaderUi =
    typeof upsertCheckpointHeaderIntoFinalText === "function"
      ? upsertCheckpointHeaderIntoFinalText
      : (t: string) => t;
  const safeTheoryQuestionCountUi =
    typeof DEFAULT_CHECKPOINT_THEORY_QUESTION_COUNT === "number" &&
    Number.isInteger(DEFAULT_CHECKPOINT_THEORY_QUESTION_COUNT) &&
    DEFAULT_CHECKPOINT_THEORY_QUESTION_COUNT > 0
      ? DEFAULT_CHECKPOINT_THEORY_QUESTION_COUNT
      : 10;
  const safeTheoryQuestionGradeUi =
    typeof DEFAULT_CHECKPOINT_THEORY_QUESTION_GRADE === "number" &&
    Number.isFinite(DEFAULT_CHECKPOINT_THEORY_QUESTION_GRADE) &&
    DEFAULT_CHECKPOINT_THEORY_QUESTION_GRADE > 0
      ? DEFAULT_CHECKPOINT_THEORY_QUESTION_GRADE
      : 0.5;
  const safeSanitizeTheoryQResUi = (
    raw: unknown,
    expectedLength = safeTheoryQuestionCountUi
  ): boolean[] | null => {
    if (typeof sharedSanitizeTheoryQuestionResults === "function") {
      return sharedSanitizeTheoryQuestionResults(raw, expectedLength);
    }
    if (!Array.isArray(raw) || raw.length !== expectedLength) return null;
    if (!raw.every((v) => typeof v === "boolean")) return null;
    return [...raw];
  };
  const safeMapTheoryScoreToQResUi = (
    theoryScore: number | null | undefined
  ): boolean[] | null => {
    if (typeof sharedMapTheoryScoreToQuestionResults === "function") {
      return sharedMapTheoryScoreToQuestionResults(theoryScore);
    }
    if (theoryScore === null || theoryScore === undefined || !Number.isFinite(theoryScore)) {
      return null;
    }
    const steps = Math.round(theoryScore / safeTheoryQuestionGradeUi);
    if (
      steps < 0 ||
      steps > safeTheoryQuestionCountUi ||
      Math.abs(theoryScore - steps * safeTheoryQuestionGradeUi) > 0.001
    ) {
      return null;
    }
    return Array.from({ length: safeTheoryQuestionCountUi }, (_, idx) => idx < steps);
  };
  const safeComputeTheoryScoreFromQResUi = (results: readonly boolean[]): number | null => {
    if (typeof sharedComputeTheoryScoreFromQuestionResults === "function") {
      return sharedComputeTheoryScoreFromQuestionResults(results);
    }
    if (!Array.isArray(results) || results.length === 0) return null;
    const sum = results.reduce((acc, ok) => acc + (ok ? safeTheoryQuestionGradeUi : 0), 0);
    return Math.round(sum * 100) / 100;
  };
  const safeIsTheoryScoreValidForQUi = (theoryScore: number | null | undefined): boolean => {
    if (typeof sharedIsTheoryScoreValidForCheckpointQuestions === "function") {
      return sharedIsTheoryScoreValidForCheckpointQuestions(theoryScore);
    }
    if (typeof theoryScore !== "number" || !Number.isFinite(theoryScore)) return false;
    if (theoryScore < -0.001 || theoryScore > 5 + 0.001) return false;
    const steps = Math.round(theoryScore / safeTheoryQuestionGradeUi);
    return Math.abs(theoryScore - steps * safeTheoryQuestionGradeUi) <= 0.001;
  };
  const formatCpScoreDisplayUi = (score: number | null | undefined): string => {
    if (typeof score !== "number" || !Number.isFinite(score)) return "—";
    const rounded2 = Math.round(score * 100) / 100;
    const hasSecondDecimal = Math.abs(rounded2 * 10 - Math.round(rounded2 * 10)) > 0.001;
    return hasSecondDecimal ? rounded2.toFixed(2) : rounded2.toFixed(1);
  };
  const formatCpScoreInputUi = (score: number | null | undefined): string => {
    if (typeof score !== "number" || !Number.isFinite(score)) return "";
    return formatCpScoreDisplayUi(score);
  };
  const safeInspectSessionCommentQc = (params: {
    commentText: string;
    attendanceStatus?: string | null;
    isActive?: boolean | number | null;
    sessionNumber?: number | null;
    classCode?: string | null;
    isCheckpointSession?: boolean;
    checkpointSessions?: number[];
    checkpointData?: CheckpointStudentData | null;
    allowedNames?: string[];
  }): SessionCommentQcResult => {
    if (typeof sharedInspectSessionCommentQc === "function") {
      return sharedInspectSessionCommentQc(params);
    }
    return {
      skipped: false,
      warnings: [],
      hasTextFixableIssue: false,
      hasScoreSyncIssue: false,
      suspiciousInspection: {
        hasSuspiciousChars: false,
        hasLeakedTokens: false,
        label: "Nghi vấn ký tự lạ/chính tả",
        suspiciousTokens: [],
        leakedTokens: [],
        hasReplacementChar: false,
        hasControlChar: false,
      },
    };
  };
  const safeInspectSessionSummaryQc = (
    summaryText: string,
    opts?: { allowedNames?: string[] }
  ): SessionSummaryQcResult => {
    if (typeof sharedInspectSessionSummaryQc === "function") {
      return sharedInspectSessionSummaryQc(summaryText, opts);
    }
    return {
      warnings: [],
      hasWarning: false,
      visibleLength: String(summaryText || "").trim().length,
      suspiciousInspection: {
        hasSuspiciousChars: false,
        hasLeakedTokens: false,
        label: "Nghi vấn ký tự lạ/chính tả",
        suspiciousTokens: [],
        leakedTokens: [],
        hasReplacementChar: false,
        hasControlChar: false,
      },
    };
  };
  const safeDoesZaloTextContainExactUrl = (
    text: string,
    targetUrl?: string | null
  ): boolean => {
    if (typeof sharedDoesZaloTextContainExactUrl === "function") {
      return sharedDoesZaloTextContainExactUrl(text, targetUrl);
    }
    const expected = String(targetUrl || "").trim();
    if (!expected || !/^https?:\/\/\S+$/i.test(expected)) return false;
    const matches = String(text || "").match(/https?:\/\/[^\s<>()]+/gi) || [];
    return matches.some((m) => {
      const stripped = m.replace(/[.,;:!?'"\]）}>]+$/, "");
      return m === expected || stripped === expected;
    });
  };
  const safeSanitizeZaloPlainText = (text: string): string => {
    if (typeof sharedSanitizeZaloPlainText === "function") {
      return sharedSanitizeZaloPlainText(text);
    }
    return String(text ?? "");
  };
  const safeIsSyllabusPendingUi = (
    course?: Pick<SyllabusCourse, "contentStatus"> | null,
    sess?: Pick<SyllabusSession, "contentStatus"> | null
  ): boolean => {
    if (typeof sharedIsSyllabusContentPendingVerification === "function") {
      return sharedIsSyllabusContentPendingVerification(course, sess);
    }
    return (
      String(course?.contentStatus || "").toUpperCase() === "PENDING_VERIFICATION" ||
      String(sess?.contentStatus || "").toUpperCase() === "PENDING_VERIFICATION"
    );
  };
  const safeResolveCourseSyllabusUi = (
    code: string,
    list: SyllabusCourse[],
    overrides?: Record<string, string>
  ): CourseSyllabusResolution<SyllabusCourse> => {
    if (typeof sharedResolveCourseSyllabusForClass === "function") {
      return sharedResolveCourseSyllabusForClass(code, list, overrides);
    }
    const matched = matchCourseForClassUi(code, list) || null;
    const clean = String(code || "").trim().toUpperCase();
    const isLego = isLegoRoboticsClassCodeSafe(clean);
    return {
      status: matched ? "MATCHED" : isLego ? "NEEDS_SELECTION" : "UNMATCHED",
      classCode: clean,
      isLego,
      isRobotics: isRoboticsClassCodeSafe(clean),
      course: matched,
      matchedBy: matched ? "class_code" : "none",
      candidateCourseCodes: isLego
        ? list
            .filter((c) => isLegoRoboticsClassCodeSafe(c.courseCode))
            .map((c) => c.courseCode)
        : [],
    };
  };
  const safeConvertZaloTextToRichHtml = (plainText: string): string => {
    if (typeof sharedConvertZaloTextToRichHtml === "function") {
      return sharedConvertZaloTextToRichHtml(plainText);
    }
    return `<div>${escapeHtmlInline(plainText).replace(/\n/g, "<br />")}</div>`;
  };
  const safeCopyZaloToClipboard = async (
    plainText: string,
    mode: "plain" | "rich"
  ): Promise<CopyZaloClipboardResult> => {
    if (typeof sharedCopyZaloToClipboard === "function") {
      return sharedCopyZaloToClipboard(plainText, mode);
    }
    const ok = await copyToClipboard(plainText);
    return {
      ok,
      actualMode: ok ? "plain" : "failed",
      fallbackUsed: mode === "rich",
    };
  };
  const safeExtractZaloNewHomeworkOnly = (
    fullText: string,
    options?: ExtractZaloNewHomeworkOptions
  ): ZaloSectionExtractResult => {
    if (typeof sharedExtractZaloNewHomeworkOnly === "function") {
      return sharedExtractZaloNewHomeworkOnly(fullText, options);
    }
    return {
      ok: false,
      text: "",
      ambiguous: true,
      reason: "Chức năng tách mục bài tập mới chưa sẵn sàng.",
    };
  };
  const safeExtractZaloOldBtvnStatusOnly = (fullText: string): ZaloSectionExtractResult => {
    if (typeof sharedExtractZaloOldBtvnStatusOnly === "function") {
      return sharedExtractZaloOldBtvnStatusOnly(fullText);
    }
    return {
      ok: false,
      text: "",
      ambiguous: false,
      reason: "Không tìm thấy Phần 2 tình trạng BTVN.",
    };
  };

  const initialSavedClass = (() => {
    try {
      // Browser hydration guard: when `document` exists, return "" on initial render so
      // Client Hydration matches SSR HTML 100% (`0` hydration mismatch when localStorage has a saved class).
      // Keep synchronous fallback strictly for headless `node:vm` harnesses (`typeof document === "undefined"`).
      if (
        typeof window !== "undefined" &&
        typeof document === "undefined" &&
        window.localStorage
      ) {
        return String(window.localStorage.getItem("mindx_last_class_code") || "")
          .trim()
          .toUpperCase();
      }
    } catch {}
    return "";
  })();
  const [classCode, setClassCode] = useState(initialSavedClass);
  const [classId, setClassId] = useState(initialSavedClass);
  const [sessions, setSessions] = useState<SessionItem[]>([]);
  const [selectedSessionId, setSelectedSessionId] = useState("");
  const [students, rawSetStudents] = useState<StudentItem[]>([]);
  const studentsRef = useRef<StudentItem[]>([]);
  studentsRef.current = students;
  const setStudents = (
    updater: StudentItem[] | ((prev: StudentItem[]) => StudentItem[])
  ) => {
    const next = typeof updater === "function" ? updater(studentsRef.current) : updater;
    studentsRef.current = next;
    rawSetStudents(next);
  };
  const [quickTags, setQuickTags] = useState<QuickTagItem[]>([]);
  const [quickTagTrack, setQuickTagTrack] = useState<"coding" | "robotics">(() =>
    detectTrackByClassCode(initialSavedClass)
  );
  const [syllabusList, setSyllabusList] = useState<SyllabusCourse[]>([]);
  const [classSyllabusOverrides, setClassSyllabusOverrides] = useState<Record<string, string>>({});
  const [syllabusPendingFromApi, setSyllabusPendingFromApi] = useState(false);
  const [matchedCourseResolutionFromApi, setMatchedCourseResolutionFromApi] =
    useState<MatchedCourseResolutionDto | null>(null);
  const [isSavingSyllabusOverride, setIsSavingSyllabusOverride] = useState(false);
  const [qrModalTarget, setQrModalTarget] = useState<{
    url: string;
    title: string;
    subtitle?: string;
  } | null>(null);

  // 14-Session Student Progress Drawer & Opt-In AI Memory (`usePriorMemory` DEFAULT OFF)
  const [progressDrawerTarget, setProgressDrawerTarget] = useState<{
    studentId: string;
    fullName: string;
  } | null>(null);
  const [usePriorMemoryForAi, setUsePriorMemoryForAi] = useState(false);

  // Selected topic details & course metadata
  const [isSessionPanelCollapsed, setIsSessionPanelCollapsed] = useState(false);
  const [currentTopic, setCurrentTopic] = useState("");
  const [currentKeyKnowledge, setCurrentKeyKnowledge] = useState<string[]>([]);
  const [currentHomeworkBrief, setCurrentHomeworkBrief] = useState("");
  const [classTimeSlot, setClassTimeSlot] = useState("");
  const [listStudyMaterialsUrl, setListStudyMaterialsUrl] = useState("");
  const [listStudyMaterialsLabel, setListStudyMaterialsLabel] = useState("");

  // Zalo Broadcast
  const [pendingZaloExtractReview, setPendingZaloExtractReview] = useState<{
    mode: "new_homework" | "old_btvn";
    text: string;
    ambiguous: boolean;
    reason?: string;
  } | null>(null);
  const [zaloBroadcastText, rawSetZaloBroadcastText] = useState("");
  const zaloBroadcastTextRef = useRef("");
  zaloBroadcastTextRef.current = zaloBroadcastText;
  const setZaloBroadcastText = (updater: string | ((prev: string) => string)) => {
    const prev = zaloBroadcastTextRef.current;
    const next = typeof updater === "function" ? updater(prev) : updater;
    zaloBroadcastTextRef.current = next;
    rawSetZaloBroadcastText(next);
    if (next !== prev) {
      setPendingZaloExtractReview(null);
    }
  };
  const [zaloBtvnPart2Text, rawSetZaloBtvnPart2Text] = useState("");
  const zaloBtvnPart2TextRef = useRef("");
  zaloBtvnPart2TextRef.current = zaloBtvnPart2Text;
  const setZaloBtvnPart2Text = (updater: string | ((prev: string) => string)) => {
    const next = typeof updater === "function" ? updater(zaloBtvnPart2TextRef.current) : updater;
    zaloBtvnPart2TextRef.current = next;
    rawSetZaloBtvnPart2Text(next);
  };
  const [zaloIncludeCheckpointSummary, setZaloIncludeCheckpointSummary] = useState<boolean | undefined>(
    undefined
  );
  const [zaloIncludeGeneralUpdate, setZaloIncludeGeneralUpdate] = useState(true);
  const [zaloIncludeSpckProgress, setZaloIncludeSpckProgress] = useState<boolean | undefined>(
    undefined
  );
  const [zaloIncludePart3Media, setZaloIncludePart3Media] = useState<boolean | undefined>(
    undefined
  );
  const [zaloReplaceDefaultHomework, setZaloReplaceDefaultHomework] = useState(false);
  const [zaloTemplateMode, setZaloTemplateMode] =
    useState<ZaloBroadcastTemplateMode>("standard");
  const [zaloIncludeParentQuestions, setZaloIncludeParentQuestions] = useState(false);
  const [zaloIncludeStudentBookPages, setZaloIncludeStudentBookPages] = useState(false);
  const [showZaloColorPreview, setShowZaloColorPreview] = useState(false);
  const [isZaloCopyMenuOpen, setIsZaloCopyMenuOpen] = useState(false);
  const [zaloCopyNotice, setZaloCopyNotice] = useState<{
    type: "success" | "warning" | "error";
    text: string;
  } | null>(null);
  const [pendingZaloTemplateChange, setPendingZaloTemplateChange] = useState<{
    label: string;
    apply: () => void;
  } | null>(null);
  const [isAnalyzingBtvnImage, setIsAnalyzingBtvnImage] = useState(false);
  const [isFetchingBtvnLms, setIsFetchingBtvnLms] = useState(false);
  const [isCheckingBtvnCache, setIsCheckingBtvnCache] = useState(false);
  const [btvnPreview, rawSetBtvnPreview] = useState<BtvnPreviewState | null>(null);
  const btvnPreviewRef = useRef<BtvnPreviewState | null>(null);
  btvnPreviewRef.current = btvnPreview;
  const setBtvnPreview = (
    updater: BtvnPreviewState | null | ((prev: BtvnPreviewState | null) => BtvnPreviewState | null)
  ) => {
    const next = typeof updater === "function" ? updater(btvnPreviewRef.current) : updater;
    btvnPreviewRef.current = next;
    rawSetBtvnPreview(next);
  };
  const [btvnCacheMissBanner, setBtvnCacheMissBanner] = useState<BtvnCacheMissBannerState | null>(
    null
  );
  const [btvnStaleCopyWarning, setBtvnStaleCopyWarning] = useState<string | null>(null);
  const [isZaloManuallyEdited, rawSetIsZaloManuallyEdited] = useState(false);
  const isZaloManuallyEditedRef = useRef(false);
  isZaloManuallyEditedRef.current = isZaloManuallyEdited;
  const setIsZaloManuallyEdited = (nextVal: boolean) => {
    isZaloManuallyEditedRef.current = nextVal;
    rawSetIsZaloManuallyEdited(nextVal);
  };
  const [hydratedZaloScopeKey, setHydratedZaloScopeKey] = useState("");
  const [copiedZalo, setCopiedZalo] = useState(false);
  const [copiedStudentId, setCopiedStudentId] = useState<string | null>(null);
  const btvnImageInputRef = useRef<HTMLInputElement | null>(null);

  // AI Quick-Fix Preview Proposal & L15 Reconciliation Alert Dismiss State
  const [quickFixProposals, rawSetQuickFixProposals] = useState<
    Record<string, QuickFixProposalState>
  >({});
  const quickFixProposalsRef = useRef<Record<string, QuickFixProposalState>>({});
  quickFixProposalsRef.current = quickFixProposals;
  const setQuickFixProposals = (
    updater:
      | Record<string, QuickFixProposalState>
      | ((prev: Record<string, QuickFixProposalState>) => Record<string, QuickFixProposalState>)
  ) => {
    const next = typeof updater === "function" ? updater(quickFixProposalsRef.current) : updater;
    quickFixProposalsRef.current = next;
    rawSetQuickFixProposals(next);
  };
  const [quickFixLoadingByStudent, setQuickFixLoadingByStudent] = useState<Record<string, boolean>>(
    {}
  );
  const [quickFixApplyingByStudent, setQuickFixApplyingByStudent] = useState<
    Record<string, boolean>
  >({});
  const [dismissingAlertByStudent, setDismissingAlertByStudent] = useState<Record<string, boolean>>(
    {}
  );

  // Checkpoint [ĐNL] Modal, Inline Score & Overwrite Confirmation State (v3.9.50)
  const [checkpointStageInfo, setCheckpointStageInfo] = useState<CheckpointStageInfo | null>(null);
  const [isSyncingCheckpoint, setIsSyncingCheckpoint] = useState(false);
  const [editingCompetencyStudentId, setEditingCompetencyStudentId] = useState<string | null>(null);
  const [manualTheoryInput, setManualTheoryInput] = useState<string>("");
  const [manualPracticeInput, setManualPracticeInput] = useState<string>("");
  const [inlineCpDraftInputs, setInlineCpDraftInputs] = useState<
    Record<string, { theory?: string; practice?: string }>
  >({});
  const [openTheoryQuestionsStudentId, setOpenTheoryQuestionsStudentId] = useState<string | null>(
    null
  );
  const [checkpointOverwriteModal, setCheckpointOverwriteModal] =
    useState<CheckpointOverwriteModalState | null>(null);
  const [isConfirmingCpOverwrite, setIsConfirmingCpOverwrite] = useState(false);
  const [isSavingManualCpScore, setIsSavingManualCpScore] = useState(false);
  const cpScoreSyncSeqRef = useRef<Record<string, number>>({});

  // Classroom Manager Pending Logs Inline Banner State
  const [pendingClassroomLogsCount, setPendingClassroomLogsCount] = useState(0);
  const [isApplyingClassroomLogs, setIsApplyingClassroomLogs] = useState(false);

  // Status & loading states
  const [isSyncing, setIsSyncing] = useState(false);
  const [isFetchingClasses, setIsFetchingClasses] = useState(false);
  const [togglingSubstitute, setTogglingSubstitute] = useState(false);
  const [isManualClassInput, setIsManualClassInput] = useState(false);
  const [runningClasses, setRunningClasses] = useState<RunningClassOption[]>([]);
  const [lmsBaseUrl, setLmsBaseUrl] = useState("https://lms.mindx.edu.vn");
  const [lmsClassIdsByCode, setLmsClassIdsByCode] = useState<Record<string, string>>({});
  const [openingLmsClass, setOpeningLmsClass] = useState<string | null>(null);
  const [isGeneratingAi, setIsGeneratingAi] = useState(false);
  const [generatingSingleStudentId, setGeneratingSingleStudentId] = useState<string | null>(null);
  const [isSavingLms, setIsSavingLms] = useState(false);
  const [savingStudentId, setSavingStudentId] = useState<string | null>(null);
  const [pendingUnknownConfirmCount, setPendingUnknownConfirmCount] = useState(0);
  const [statusMessage, setStatusMessage] = useState<{
    type: "info" | "success" | "error";
    text: string;
  } | null>(null);

  const DRAFT_SAVE_DEBOUNCE_MS = 600;
  const openingLmsInFlightRef = useRef(false);
  const openingLmsReqSeqRef = useRef(0);
  const latestLoadRequestIdRef = useRef(0);
  const latestAiRequestIdRef = useRef(0);
  const scopeNavEpochRef = useRef(0);
  const btvnReqSeqRef = useRef(0);
  const zaloManualEditSeqRef = useRef(0);
  const autoBtvnCacheLoadedScopeRef = useRef("");
  const topicManualEditScopeRef = useRef("");
  const quickFixReqSeqRef = useRef<Record<string, number>>({});
  const quickFixServerConflictRef = useRef<Record<string, boolean>>({});
  const activeClassIdRef = useRef(initialSavedClass);
  const activeSessionIdRef = useRef("");
  const loadedScopeKeyRef = useRef("");
  const restoredManualLockRef = useRef("");
  const editSequenceRef = useRef(0);
  const clientInstanceIdRef = useRef(
    `sc_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
  );
  const studentEditVersionRef = useRef<Record<string, number>>({});
  const studentAttendanceVersionRef = useRef<Record<string, number>>({});
  const studentServerMetaRef = useRef<
    Record<string, { rowVer: number; fields: Record<string, { ver: number; cid: string; rev: number }> }>
  >({});
  const pendingSavePromisesRef = useRef<Record<string, Promise<boolean> | undefined>>({});
  const activeSavePromisesByStudentRef = useRef<Record<string, Set<Promise<boolean>>>>({});
  const studentFieldEditVersionRef = useRef<Record<string, Record<string, number>>>({});
  const studentFieldConfirmedVersionRef = useRef<Record<string, Record<string, number>>>({});
  const studentUnconfirmedBaseVerRef = useRef<Record<string, Record<string, number>>>({});
  const debouncedTimersRef = useRef<Record<string, ReturnType<typeof setTimeout> | undefined>>({});
  const debouncedPayloadsRef = useRef<
    Record<string, { patch: Partial<StudentItem>; preEditSnapshot?: StudentItem } | undefined>
  >({});
  const debouncedResolversRef = useRef<Record<string, Array<(ok: boolean) => void> | undefined>>({});
  const unsavedDraftPatchRef = useRef<
    Record<
      string,
      | {
          patch: Partial<StudentItem>;
          fieldVersions: Record<string, number>;
          fieldReasons?: Record<string, "error" | "stale">;
          preEditSnapshot?: StudentItem;
          reason: "error" | "stale";
          errorText: string;
          editVersion: number;
        }
      | undefined
    >
  >({});
  const hasRestoredClassCodeRef = useRef(false);
  const restoredTargetClassRef = useRef<string | null>(null);
  const fromClassroomPendingRef = useRef(false);
  const autoSyncedClassesRef = useRef<Set<string>>(new Set());

  const syncPendingSavePromiseRef = (studentId: string, fallbackPromise?: Promise<boolean>) => {
    const activeSet = activeSavePromisesByStudentRef.current[studentId];
    if (activeSet && activeSet.size > 0) {
      const arr = Array.from(activeSet);
      pendingSavePromisesRef.current[studentId] =
        arr.length === 1
          ? arr[0]
          : Promise.all(arr).then((results) => results.every(Boolean));
    } else if (fallbackPromise) {
      pendingSavePromisesRef.current[studentId] = fallbackPromise;
    } else {
      delete pendingSavePromisesRef.current[studentId];
    }
  };

  const clearAllDebouncedTimers = () => {
    for (const key of Object.keys(debouncedTimersRef.current)) {
      const t = debouncedTimersRef.current[key];
      if (t !== undefined) clearTimeout(t);
    }
    debouncedTimersRef.current = {};
    debouncedPayloadsRef.current = {};
    for (const key of Object.keys(debouncedResolversRef.current)) {
      const list = debouncedResolversRef.current[key] || [];
      for (const resolve of list) {
        try {
          resolve(false);
        } catch {}
      }
    }
    debouncedResolversRef.current = {};
  };

  // Restore last selected class from URL query (?classId= / ?classCode=) or browser localStorage on initial mount,
  // then reset manual Zalo edit flag and fetch initial data when class/session changes.
  useEffect(() => {
    if (!hasRestoredClassCodeRef.current) {
      hasRestoredClassCodeRef.current = true;
      try {
        if (typeof window !== "undefined") {
          let urlClass = "";
          try {
            const rawSearch = String(window.location?.search || "");
            if (rawSearch && typeof URLSearchParams === "function") {
              const urlParams = new URLSearchParams(rawSearch);
              urlClass = String(
                urlParams.get("classId") || urlParams.get("classCode") || ""
              )
                .trim()
                .toUpperCase();
              if (urlParams.get("fromClassroom") === "1") {
                fromClassroomPendingRef.current = true;
              }
            } else if (rawSearch) {
              const m = rawSearch.match(/[?&](?:classId|classCode)=([^&#]+)/i);
              if (m && m[1]) {
                const decoded =
                  typeof decodeURIComponent === "function"
                    ? decodeURIComponent(m[1])
                    : m[1];
                urlClass = decoded.trim().toUpperCase();
              }
            }
          } catch {}
          const savedClass =
            urlClass ||
            String(window.localStorage?.getItem("mindx_last_class_code") || "")
              .trim()
              .toUpperCase();
          if (savedClass) {
            restoredTargetClassRef.current = savedClass;
          }
        }
      } catch {}
    }

    let normClass = classId.trim().toUpperCase();
    const normSess = selectedSessionId.trim();
    if (!normClass && normSess.includes("_SESS_")) {
      const derivedFromSess = normSess.replace(/_SESS_\d+$/i, "").trim().toUpperCase();
      if (derivedFromSess) {
        restoredTargetClassRef.current = null;
        normClass = derivedFromSess;
        setClassCode(derivedFromSess);
        setClassId(derivedFromSess);
      }
    }

    if (restoredTargetClassRef.current && normClass !== restoredTargetClassRef.current) {
      const target = restoredTargetClassRef.current;
      setClassCode(target);
      setClassId(target);
      setQuickTagTrack(detectTrackByClassCode(target));
      return;
    }
    restoredTargetClassRef.current = null;

    const classChanged = activeClassIdRef.current !== normClass;
    const scopeChanged =
      classChanged || activeSessionIdRef.current !== normSess;
    activeClassIdRef.current = normClass;
    activeSessionIdRef.current = normSess;
    if (normClass) {
      setQuickTagTrack(detectTrackByClassCode(normClass));
      if (classChanged) {
        try {
          if (typeof window !== "undefined" && window.localStorage) {
            window.localStorage.setItem("mindx_last_class_code", normClass);
          }
        } catch {}
      }
    }
    const scopeKey = normClass && normSess ? `${normClass}::${normSess}` : "";
    if (scopeChanged) {
      scopeNavEpochRef.current++;
      btvnReqSeqRef.current++;
      autoBtvnCacheLoadedScopeRef.current = "";
      topicManualEditScopeRef.current = "";
      quickFixReqSeqRef.current = {};
      quickFixServerConflictRef.current = {};
      setQuickFixProposals({});
      setQuickFixLoadingByStudent({});
      setQuickFixApplyingByStudent({});
      setDismissingAlertByStudent({});
      setBtvnPreview(null);
      setBtvnCacheMissBanner(null);
      setBtvnStaleCopyWarning(null);
      setIsFetchingBtvnLms(false);
      setIsCheckingBtvnCache(false);
      setIsAnalyzingBtvnImage(false);
      setZaloIncludeSpckProgress(undefined);
      setZaloIncludeCheckpointSummary(undefined);
      setZaloIncludePart3Media(undefined);
      setZaloReplaceDefaultHomework(false);
      setZaloTemplateMode("standard");
      setZaloIncludeParentQuestions(false);
      setZaloIncludeStudentBookPages(false);
      setShowZaloColorPreview(false);
      setIsZaloCopyMenuOpen(false);
      setZaloCopyNotice(null);
      setPendingZaloTemplateChange(null);
      setPendingZaloExtractReview(null);
      setQrModalTarget(null);
      if (classChanged) {
        setClassTimeSlot("");
        setListStudyMaterialsUrl("");
        setListStudyMaterialsLabel("");
        setProgressDrawerTarget(null);
        setSyllabusPendingFromApi(false);
        setMatchedCourseResolutionFromApi(null);
      }
      clearAllDebouncedTimers();
      unsavedDraftPatchRef.current = {};
      activeSavePromisesByStudentRef.current = {};
      studentFieldEditVersionRef.current = {};
      studentFieldConfirmedVersionRef.current = {};
      setPendingUnknownConfirmCount(0);
      setPendingClassroomLogsCount(0);
      setCheckpointStageInfo(null);
      setInlineCpDraftInputs({});
      setOpenTheoryQuestionsStudentId(null);
      setCheckpointOverwriteModal(null);
      setIsConfirmingCpOverwrite(false);
      cpScoreSyncSeqRef.current = {};
      setGeneratingSingleStudentId(null);
      latestAiRequestIdRef.current++;
      setIsGeneratingAi(false);
      studentEditVersionRef.current = {};
      studentAttendanceVersionRef.current = {};
      studentServerMetaRef.current = {};
      pendingSavePromisesRef.current = {};
      const restoredDraft = scopeKey ? readStoredZaloDraft(normClass, normSess) : null;
      setHydratedZaloScopeKey(scopeKey);
      if (restoredDraft) {
        const nextPart2 = restoredDraft.part2Text || "";
        const nextManual = Boolean(restoredDraft.isManuallyEdited);
        setZaloBtvnPart2Text(nextPart2);
        setIsZaloManuallyEdited(nextManual);
        if (nextManual && typeof restoredDraft.broadcastText === "string") {
          restoredManualLockRef.current = scopeKey;
          setZaloBroadcastText(restoredDraft.broadcastText);
        } else {
          restoredManualLockRef.current = "";
        }
      } else {
        restoredManualLockRef.current = "";
        setIsZaloManuallyEdited(false);
        setZaloBtvnPart2Text("");
      }
      setStudents((prev) =>
        prev.filter(
          (s) =>
            (!s.classId && !s.sessionId) ||
            (s.classId?.trim().toUpperCase() === normClass &&
              (!s.sessionId || s.sessionId.trim() === normSess))
        )
      );
    }
    loadClassData(normClass, normSess);
  }, [classId, selectedSessionId]);

  const loadClassData = async (
    targetClassId: string,
    targetSessionId: string,
    options?: { preserveLocalUnsavedEdits?: boolean }
  ): Promise<boolean> => {
    const normalizedClassId = targetClassId.trim().toUpperCase();
    const normalizedSessionId = targetSessionId.trim();
    const requestId = ++latestLoadRequestIdRef.current;
    if (!options?.preserveLocalUnsavedEdits) {
      unsavedDraftPatchRef.current = {};
      studentFieldEditVersionRef.current = {};
      studentFieldConfirmedVersionRef.current = {};
    }
    const editVersionsAtStart = new Map<string, number>(
      Object.entries(studentEditVersionRef.current).map(([k, v]) => [k, Number(v || 0)])
    );
    try {
      const res = await fetch(
        `/api/session-comments/list?classId=${encodeURIComponent(normalizedClassId)}&sessionId=${encodeURIComponent(normalizedSessionId)}`
      );
      if (res && typeof res.ok === "boolean" && !res.ok) {
        return false;
      }
      const json = await res.json();
      if (
        requestId !== latestLoadRequestIdRef.current ||
        activeClassIdRef.current !== normalizedClassId ||
        activeSessionIdRef.current !== normalizedSessionId
      ) {
        return false;
      }
      if (json.success && json.data) {
        if (
          normalizedClassId &&
          json.data.classId &&
          String(json.data.classId).trim().toUpperCase() !== normalizedClassId
        ) {
          return false;
        }
        let effectiveClassId = normalizedClassId;
        if (!effectiveClassId) {
          const inferredClassId = String(
            json.data.resolvedClassId ||
              json.data.classId ||
              json.data.students?.[0]?.classId ||
              (json.data.sessions?.[0]?.sessionId
                ? String(json.data.sessions[0].sessionId).replace(/_SESS_\d+$/i, "")
                : "") ||
              json.data.runningClasses?.[0]?.classCode ||
              ""
          )
            .trim()
            .toUpperCase();
          if (inferredClassId) {
            effectiveClassId = inferredClassId;
            activeClassIdRef.current = inferredClassId;
            setClassCode(inferredClassId);
            setClassId(inferredClassId);
            setQuickTagTrack(detectTrackByClassCode(inferredClassId));
          }
        }
        if (json.data.quickTags) setQuickTags(json.data.quickTags);
        if (json.data.syllabusList) setSyllabusList(json.data.syllabusList);
        if (
          json.data.classSyllabusOverrides &&
          typeof json.data.classSyllabusOverrides === "object" &&
          !Array.isArray(json.data.classSyllabusOverrides)
        ) {
          setClassSyllabusOverrides(json.data.classSyllabusOverrides);
        }
        setSyllabusPendingFromApi(Boolean(json.data.syllabusPendingVerification));
        setMatchedCourseResolutionFromApi(
          json.data.matchedCourseResolution && typeof json.data.matchedCourseResolution === "object"
            ? (json.data.matchedCourseResolution as MatchedCourseResolutionDto)
            : null
        );
        if (typeof json.data.timeSlot === "string") {
          setClassTimeSlot(json.data.timeSlot.trim());
        }
        setListStudyMaterialsUrl(
          typeof json.data.studyMaterialsUrl === "string"
            ? json.data.studyMaterialsUrl.trim()
            : ""
        );
        setListStudyMaterialsLabel(
          typeof json.data.studyMaterialsLabel === "string"
            ? json.data.studyMaterialsLabel.trim()
            : ""
        );
        setPendingClassroomLogsCount(Number(json.data.pendingClassroomLogsCount || 0));
        setCheckpointStageInfo(json.data.checkpointStageInfo || null);
        if (typeof json.data.lmsBaseUrl === "string" && json.data.lmsBaseUrl.trim()) {
          setLmsBaseUrl(json.data.lmsBaseUrl.trim());
        }
        const discoveredLmsIds: Record<string, string> = {};
        if (json.data.lmsClassIds && typeof json.data.lmsClassIds === "object") {
          for (const [k, v] of Object.entries(json.data.lmsClassIds)) {
            const codeKey = String(k || "").trim().toUpperCase();
            const idVal = typeof v === "string" ? v.trim() : "";
            if (codeKey && isValidLmsClassObjectIdInline(idVal)) {
              discoveredLmsIds[codeKey] = idVal;
            }
          }
        }
        if (
          effectiveClassId &&
          typeof json.data.lmsClassId === "string" &&
          isValidLmsClassObjectIdInline(json.data.lmsClassId)
        ) {
          discoveredLmsIds[effectiveClassId] = json.data.lmsClassId.trim();
        }
        if (Array.isArray(json.data.runningClasses) && json.data.runningClasses.length > 0) {
          for (const item of json.data.runningClasses) {
            const codeKey = String(item?.classCode || "").trim().toUpperCase();
            const idVal = typeof item?.lmsClassId === "string" ? item.lmsClassId.trim() : "";
            if (codeKey && isValidLmsClassObjectIdInline(idVal)) {
              discoveredLmsIds[codeKey] = idVal;
            }
          }
          setRunningClasses((prev) => {
            const map = new Map<string, RunningClassOption>();
            for (const item of json.data.runningClasses) {
              const code = String(item?.classCode || "").trim().toUpperCase();
              if (code) map.set(code, { ...item, classCode: code });
            }
            for (const p of prev) {
              const code = String(p?.classCode || "").trim().toUpperCase();
              if (code && !map.has(code)) map.set(code, p);
            }
            return Array.from(map.values());
          });
        }
        if (Object.keys(discoveredLmsIds).length > 0) {
          setLmsClassIdsByCode((prev) => ({ ...prev, ...discoveredLmsIds }));
        }

        if (!effectiveClassId) return false;

        const rawSessionsCount = Array.isArray(json.data.sessions)
          ? json.data.sessions.length
          : 0;
        const rawStudentsCount = Array.isArray(json.data.students)
          ? json.data.students.length
          : 0;

        let effectiveSessionId = normalizedSessionId;
        if (json.data.sessions && json.data.sessions.length > 0) {
          const rawSessionList: SessionItem[] = json.data.sessions;
          const sessionList = rawSessionList.filter((s) => Number(s.sessionNumber) < 14);
          setSessions(sessionList);

          if (sessionList.length === 0) {
            if (normalizedSessionId) {
              setSelectedSessionId("");
            }
            setStudents([]);
            return !normalizedSessionId;
          }

          const existsInClass = sessionList.some((s) => s.sessionId === normalizedSessionId);
          if (!normalizedSessionId || !existsInClass) {
            let urlMatchedSessionId = "";
            try {
              if (typeof window !== "undefined") {
                const urlParams = new URLSearchParams(window.location?.search || "");
                const urlClass = String(
                  urlParams.get("classId") || urlParams.get("classCode") || ""
                )
                  .trim()
                  .toUpperCase();
                const urlSessNum = Number(urlParams.get("sessionNumber") || 0);
                if (urlSessNum > 0 && (!urlClass || urlClass === effectiveClassId)) {
                  urlMatchedSessionId =
                    sessionList.find((s) => Number(s.sessionNumber) === urlSessNum)
                      ?.sessionId || "";
                }
              }
            } catch {}
            effectiveSessionId = urlMatchedSessionId || findLatestActiveSessionId(sessionList);
            if (effectiveSessionId && effectiveSessionId !== normalizedSessionId) {
              setSelectedSessionId(effectiveSessionId);
              return false; // useEffect will re-trigger loadClassData with the valid effectiveSessionId
            }
          }
        } else {
          setSessions([]);
          if (normalizedSessionId) {
            setSelectedSessionId("");
          }
          setStudents([]);
        }

        if (
          effectiveClassId &&
          (rawSessionsCount === 0 || rawStudentsCount === 0) &&
          !autoSyncedClassesRef.current.has(effectiveClassId)
        ) {
          autoSyncedClassesRef.current.add(effectiveClassId);
          setStatusMessage({
            type: "info",
            text: `🔄 Đang tự động tải danh sách học viên & buổi học lớp ${effectiveClassId} từ LMS...`,
          });
          void handleSyncFromLms(effectiveClassId);
          return false;
        }

        if (fromClassroomPendingRef.current) {
          fromClassroomPendingRef.current = false;
          setStatusMessage({
            type: "success",
            text: "✨ Đã nạp tự động Điểm danh, Thẻ đánh giá nhanh và tóm tắt vào ô 'Ghi chú của GV' từ trang Quản lý Giờ học (giữ nguyên bạn đã lưu LMS). Kiểm tra lại rồi bấm '✨ AI Soạn Nhận Xét'!",
          });
          try {
            if (typeof window !== "undefined" && typeof window.history?.replaceState === "function") {
              const cleanedUrl = new URL(window.location.href);
              cleanedUrl.searchParams.delete("fromClassroom");
              window.history.replaceState({}, "", cleanedUrl.pathname + cleanedUrl.search + cleanedUrl.hash);
            }
          } catch {}
        }

        if (json.data.students) {
          // Rule 2: Session comments strictly target Active students of the selected class
          const activeRawStudents = json.data.students.filter(
            (st: any) =>
              st.isActive !== false &&
              st.isActive !== 0 &&
              (!st.classId || String(st.classId).trim().toUpperCase() === effectiveClassId)
          );
          const feedbacks = json.data.feedbacks || [];
          const feedbackMap = new Map<string, any>(feedbacks.map((f: any) => [f.studentId, f]));
          const checkpointByStudent: Record<string, CheckpointStudentData> =
            json.data.checkpointByStudent || {};
          const previousQuickTagsMap: Record<
            string,
            { tags: string[]; fromSessionNumber?: number }
          > = json.data.previousQuickTagsByStudent || {};

          const nextServerMeta: Record<
            string,
            { rowVer: number; fields: Record<string, { ver: number; cid: string; rev: number }> }
          > = {};
          const refreshedFromServerIds = new Set<string>();

          const merged: StudentItem[] = activeRawStudents.map((st: any) => {
            const fb = feedbackMap.get(st.studentId);
            let hasExplicitQuickTagEdit = false;
            if (fb?.versionMetaJson) {
              try {
                const parsed = JSON.parse(fb.versionMetaJson);
                hasExplicitQuickTagEdit = Boolean(parsed?.fields?.quickTags);
                nextServerMeta[st.studentId] = {
                  rowVer:
                    typeof parsed?.rowVer === "number" && Number.isFinite(parsed.rowVer)
                      ? parsed.rowVer
                      : 0,
                  fields:
                    parsed?.fields &&
                    typeof parsed.fields === "object" &&
                    !Array.isArray(parsed.fields)
                      ? { ...parsed.fields }
                      : {},
                };
              } catch {}
            } else {
              nextServerMeta[st.studentId] = { rowVer: 0, fields: {} };
            }
            let tags: string[] = [];
            if (fb?.quickTagsJson) {
              try {
                tags = JSON.parse(fb.quickTagsJson);
              } catch {}
            }
            let inheritedFromSession: number | undefined = undefined;
            const prevEntry = previousQuickTagsMap[st.studentId];
            if (
              tags.length === 0 &&
              !hasExplicitQuickTagEdit &&
              (!fb ||
                (!fb.finalText &&
                  (!fb.status || fb.status === "DRAFT" || fb.status === "WAITING_APPROVAL"))) &&
              Array.isArray(prevEntry?.tags) &&
              prevEntry.tags.length > 0
            ) {
              tags = [...prevEntry.tags];
              inheritedFromSession = prevEntry.fromSessionNumber;
              studentEditVersionRef.current[`__qt_pending__${st.studentId}`] = 1;
            } else {
              delete studentEditVersionRef.current[`__qt_pending__${st.studentId}`];
            }
            if (options?.preserveLocalUnsavedEdits) {
              const hasActiveLocalEdit =
                Boolean(debouncedPayloadsRef.current[st.studentId]) ||
                Boolean(pendingSavePromisesRef.current[st.studentId]) ||
                Boolean(unsavedDraftPatchRef.current[st.studentId]) ||
                (studentEditVersionRef.current[st.studentId] || 0) !==
                  (editVersionsAtStart.get(st.studentId) || 0);
              if (hasActiveLocalEdit) {
                const localStu = studentsRef.current.find(
                  (item) =>
                    item.studentId === st.studentId &&
                    (!item.classId || item.classId.trim().toUpperCase() === effectiveClassId) &&
                    (!item.sessionId || item.sessionId.trim() === effectiveSessionId)
                );
                if (localStu) {
                  return {
                    ...localStu,
                    ...(unsavedDraftPatchRef.current[st.studentId]?.patch || {}),
                    ...(debouncedPayloadsRef.current[st.studentId]?.patch || {}),
                  };
                }
              }
            }
            refreshedFromServerIds.add(st.studentId);
            const rawMergedCp = safeMergeCpDataUi(
              safeParseCpDataUi(fb?.checkpointDataJson),
              checkpointByStudent[st.studentId] || null
            );
            const isLegoMergedCp = Boolean(
              rawMergedCp &&
                (rawMergedCp.isLego ||
                  json.data.checkpointStageInfo?.isLego ||
                  isLegoRoboticsClassCodeSafe(effectiveClassId))
            );
            const mergedCp = rawMergedCp
              ? isLegoMergedCp
                ? {
                    ...rawMergedCp,
                    isLego: true,
                    competencyAverage: rawMergedCp.competencyScores
                      ? safeCalcCompAvgForClassUi(rawMergedCp.competencyScores, effectiveClassId)
                      : rawMergedCp.competencyAverage,
                  }
                : rawMergedCp
              : null;
            let loadedFinalText = fb?.finalText || "";
            const fbStatusUpper = String(fb?.status || "DRAFT").trim().toUpperCase();
            if (
              mergedCp &&
              fbStatusUpper !== "APPROVED" &&
              fbStatusUpper !== "VERIFIED" &&
              fbStatusUpper !== "SAVING" &&
              loadedFinalText.trim().length > 0 &&
              !loadedFinalText.startsWith("Chưa đủ thông tin") &&
              /📊\s*\*\*Kết quả Checkpoint/i.test(loadedFinalText)
            ) {
              const refreshedHeader = safeFormatCpHeaderUi({
                cpStage: mergedCp.cpStage,
                theoryScore: mergedCp.theoryScore,
                practiceScore: mergedCp.practiceScore,
                competencyAverage: mergedCp.competencyAverage ?? null,
                isLego: isLegoMergedCp,
              });
              if (refreshedHeader) {
                loadedFinalText = safeUpsertCpHeaderUi(loadedFinalText, refreshedHeader);
              }
            }
            return {
              ...st,
              classId: effectiveClassId,
              sessionId: effectiveSessionId,
              isActive: true,
              attendanceStatus: fb?.attendanceStatus || "UNKNOWN",
              quickTags: tags,
              inheritedFromSession,
              quickTagsConfirmedToday: inheritedFromSession
                ? false
                : tags.length > 0
                  ? true
                  : undefined,
              isAutoDefaultTag: false,
              teacherNote: fb?.teacherNote || "",
              strengths: fb?.strengths || "",
              improvements: fb?.improvements || "",
              actionPlan: fb?.actionPlan || "",
              finalText: loadedFinalText,
              contentHash: fb?.contentHash || "",
              status: fb?.status || "DRAFT",
              verifiedAt: fb?.verifiedAt,
              errorMessage: fb?.errorMessage,
              reconciliationAlert:
                typeof fb?.reconciliationAlert === "string" && fb.reconciliationAlert.trim()
                  ? fb.reconciliationAlert
                  : null,
              checkpointData: mergedCp,
            };
          });

          if (options?.preserveLocalUnsavedEdits) {
            for (const st of activeRawStudents) {
              const sid = st.studentId;
              const prevMeta = studentServerMetaRef.current[sid];
              const nextMeta = nextServerMeta[sid];
              const unsavedEntry = unsavedDraftPatchRef.current[sid];
              const pendingEntry = debouncedPayloadsRef.current[sid];
              const editVerMap = studentFieldEditVersionRef.current[sid] || {};
              const confirmedVerMap = studentFieldConfirmedVersionRef.current[sid] || {};
              const unconfirmedKeys = new Set<string>([
                ...Object.keys(unsavedEntry?.patch || {}),
                ...Object.keys(pendingEntry?.patch || {}),
                ...Object.keys(editVerMap).filter(
                  (k) => (editVerMap[k] || 0) > (confirmedVerMap[k] || 0)
                ),
              ]);
              if (nextMeta && unconfirmedKeys.size > 0) {
                const mergedFields = { ...nextMeta.fields };
                for (const k of unconfirmedKeys) {
                  if (k !== "status" && unsavedEntry?.fieldReasons?.[k] !== "stale") {
                    if (prevMeta?.fields?.[k]) {
                      mergedFields[k] = prevMeta.fields[k];
                    } else {
                      delete mergedFields[k];
                    }
                  }
                }
                nextServerMeta[sid] = {
                  rowVer: nextMeta.rowVer,
                  fields: mergedFields,
                };
              }
            }
          } else {
            studentUnconfirmedBaseVerRef.current = {};
          }
          loadedScopeKeyRef.current = `${effectiveClassId}::${effectiveSessionId}`;
          studentAttendanceVersionRef.current = {};
          studentServerMetaRef.current = nextServerMeta;
          if (!options?.preserveLocalUnsavedEdits) {
            quickFixServerConflictRef.current = {};
          } else {
            for (const sid of refreshedFromServerIds) {
              delete quickFixServerConflictRef.current[sid];
            }
          }
          setStudents(merged);
        }
        return true;
      }
      return false;
    } catch (err) {
      if (requestId === latestLoadRequestIdRef.current) {
        console.error("Lỗi tải dữ liệu:", err);
      }
      return false;
    }
  };

  // Fetch all Running classes from LMS Classes table into dropdown
  const handleFetchRunningClasses = async (): Promise<string> => {
    setIsFetchingClasses(true);
    setStatusMessage({
      type: "info",
      text: "Đang vào trang Danh sách Lớp học LMS để quét các lớp đang học (Status: Running)...",
    });

    try {
      const currentUpper = classCode.trim().toUpperCase();
      const res = await fetch("/api/classes/refresh", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          scope: "running",
          ...(currentUpper ? { classCode: currentUpper } : {}),
        }),
      });
      const data = await res.json();

      if (res.ok !== false && data.success && Array.isArray(data.classes)) {
        const fetchedIds: Record<string, string> = {};
        const fetched: RunningClassOption[] = data.classes.map((c: any) => {
          const code = String(c.classCode || c.classId || "").trim().toUpperCase();
          const lid = typeof c.lmsClassId === "string" ? c.lmsClassId.trim() : "";
          if (code && isValidLmsClassObjectIdInline(lid)) {
            fetchedIds[code] = lid;
          }
          return {
            classCode: code,
            ...(isValidLmsClassObjectIdInline(lid) ? { lmsClassId: lid } : {}),
            courseName: c.courseName || c.className || "",
            center: c.center || "",
            status: c.status || "Running",
          };
        });
        setRunningClasses(fetched);
        if (Object.keys(fetchedIds).length > 0) {
          setLmsClassIdsByCode((prev) => ({ ...prev, ...fetchedIds }));
        }
        setIsManualClassInput(false);

        if (fetched.length > 0) {
          const hasCurrent = fetched.some((c) => c.classCode === currentUpper);
          const nextCode = hasCurrent ? currentUpper : fetched[0].classCode;
          setClassCode(nextCode);
          setClassId(nextCode);

          setStatusMessage({
            type: "success",
            text: `Đã lấy thành công ${fetched.length} lớp đang học (Running) từ LMS vào ô Mã lớp!`,
          });
          return nextCode;
        } else {
          setStatusMessage({
            type: "info",
            text: "Đã quét LMS thành công nhưng hiện chưa có lớp nào đang mở (Running).",
          });
          return "";
        }
      } else {
        setStatusMessage({
          type: "error",
          text: `Không lấy được danh sách lớp đang học: ${
            data.error || "Chưa tìm thấy lớp nào có trạng thái Running trên LMS."
          }`,
        });
        return "";
      }
    } catch (err: any) {
      setStatusMessage({
        type: "error",
        text: `Lỗi kết nối khi lấy danh sách lớp: ${err.message}`,
      });
      return "";
    } finally {
      setIsFetchingClasses(false);
    }
  };

  const handleSelectRunningClass = async (rawCode: string) => {
    if (rawCode === "__FETCH_RUNNING__") {
      const nextCode = await handleFetchRunningClasses();
      if (nextCode) {
        await handleSyncFromLms(nextCode);
      }
      return;
    }
    const selected = rawCode.trim().toUpperCase();
    if (!selected) return;
    setClassCode(selected);
    setClassId(selected);
    try {
      const res = await fetch(
        `/api/session-comments/list?classId=${encodeURIComponent(selected)}&sessionId=`
      );
      const json = await res.json();
      const hasLocalData =
        json?.success &&
        Array.isArray(json?.data?.sessions) &&
        json.data.sessions.length > 0 &&
        Array.isArray(json?.data?.students) &&
        json.data.students.length > 0;
      if (!hasLocalData && !autoSyncedClassesRef.current.has(selected)) {
        autoSyncedClassesRef.current.add(selected);
        await handleSyncFromLms(selected);
      }
    } catch {}
  };

  // Sync class (and discover running classes if needed) from LMS via Playwright
  const handleSyncFromLms = async (overrideClassCode?: string) => {
    let rawTarget = typeof overrideClassCode === "string" ? overrideClassCode : classCode;
    let normalizedCode = rawTarget.trim().toUpperCase();
    if (!normalizedCode || (runningClasses.length === 0 && typeof overrideClassCode !== "string")) {
      const discoveredCode = await handleFetchRunningClasses();
      if (!normalizedCode) {
        normalizedCode = discoveredCode;
      }
    }
    if (!normalizedCode) return;
    autoSyncedClassesRef.current.add(normalizedCode);
    setClassCode(normalizedCode);
    setIsSyncing(true);
    setStatusMessage({ type: "info", text: `Đang kết nối tới LMS để đồng bộ lớp ${normalizedCode}...` });

    try {
      const res = await fetch("/api/session-comments/sync", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ classCode: normalizedCode }),
      });
      const data = await res.json();

      if (data.success) {
        const syncedClassId = (data.classId || normalizedCode).trim().toUpperCase();
        const syncedLmsObjId =
          typeof data.lmsClassId === "string" && isValidLmsClassObjectIdInline(data.lmsClassId)
            ? data.lmsClassId.trim()
            : "";
        if (syncedLmsObjId) {
          setLmsClassIdsByCode((prev) => ({ ...prev, [syncedClassId]: syncedLmsObjId }));
        }
        const targetSessId =
          data.latestActiveSessionId ||
          (data.sessions && data.sessions.length > 0 ? findLatestActiveSessionId(data.sessions) : "");

        setRunningClasses((prev) => {
          if (prev.some((c) => c.classCode === syncedClassId)) {
            return syncedLmsObjId
              ? prev.map((c) =>
                  c.classCode === syncedClassId ? { ...c, lmsClassId: syncedLmsObjId } : c
                )
              : prev;
          }
          return [
            ...prev,
            {
              classCode: syncedClassId,
              ...(syncedLmsObjId ? { lmsClassId: syncedLmsObjId } : {}),
              status: "Running",
            },
          ];
        });
        setClassId(syncedClassId);
        if (targetSessId) {
          setSelectedSessionId(targetSessId);
        }

        const activeSlotNum = targetSessId.match(/(\d+)$/)?.[1] || "";
        setStatusMessage({
          type: "success",
          text: `Đồng bộ thành công lớp ${syncedClassId}! Tìm thấy ${data.sessionsCount} buổi học (đã tự động chọn Buổi ${activeSlotNum ? parseInt(activeSlotNum, 10) : 1}) và ${data.studentsCount} học viên.`,
        });
        await loadClassData(syncedClassId, targetSessId);
      } else {
        setStatusMessage({
          type: "error",
          text: `Đồng bộ thất bại: ${data.error || "Không thể mở lớp trên LMS"}`,
        });
      }
    } catch (err: any) {
      setStatusMessage({ type: "error", text: `Lỗi kết nối API: ${err.message}` });
    } finally {
      setIsSyncing(false);
    }
  };

  const normalizedActiveCode = String(classCode || classId || "").trim().toUpperCase();
  const activeRunningClassMeta = runningClasses.find(
    (c) => String(c?.classCode || "").trim().toUpperCase() === normalizedActiveCode
  );
  const isCurrentClassSubstitute = Boolean(activeRunningClassMeta?.isSubstitute);
  const currentSubstituteMainTeacher =
    activeRunningClassMeta?.substituteMainTeacher || "";

  const handleToggleSubstitute = async () => {
    if (!normalizedActiveCode || togglingSubstitute) return;
    const nextIsSubstitute = !isCurrentClassSubstitute;
    const currentSessObj = sessions.find((s) => s.sessionId === selectedSessionId);
    const activeSessNum = Number(currentSessObj?.sessionNumber || 0);
    setTogglingSubstitute(true);
    try {
      const res = await fetch("/api/classes/substitute", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "set_substitute",
          classCode: normalizedActiveCode,
          isSubstitute: nextIsSubstitute,
          ...(nextIsSubstitute && activeSessNum > 0
            ? { substituteSessions: [activeSessNum] }
            : {}),
        }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data?.success) {
        setStatusMessage({
          type: "error",
          text: data?.error || "Không thể cập nhật trạng thái Dạy thay.",
        });
        return;
      }
      const entry = data.entry;
      const resolvedFlag = Boolean(entry?.isSubstitute ?? nextIsSubstitute);
      const resolvedMainTeacher =
        entry?.mainTeacherName ?? currentSubstituteMainTeacher ?? "";
      const resolvedSessions = Array.isArray(entry?.substituteSessions)
        ? entry.substituteSessions
        : [];
      setRunningClasses((prev) => {
        const exists = prev.some(
          (c) => String(c.classCode || "").trim().toUpperCase() === normalizedActiveCode
        );
        if (!exists) {
          return [
            ...prev,
            {
              classCode: normalizedActiveCode,
              status: "Running",
              isSubstitute: resolvedFlag,
              substituteMainTeacher: resolvedMainTeacher,
              substituteSessions: resolvedSessions,
            },
          ];
        }
        return prev.map((c) =>
          String(c.classCode || "").trim().toUpperCase() === normalizedActiveCode
            ? {
                ...c,
                isSubstitute: resolvedFlag,
                substituteMainTeacher: resolvedMainTeacher,
                substituteSessions: resolvedSessions,
              }
            : c
        );
      });
      setStatusMessage({
        type: "success",
        text: resolvedFlag
          ? `Đã đánh dấu lớp ${normalizedActiveCode} là 🔁 Dạy thay (chỉ thực hiện trên MindX LMS).`
          : `Đã bỏ đánh dấu Dạy thay cho lớp ${normalizedActiveCode}.`,
      });
    } catch (err: any) {
      setStatusMessage({
        type: "error",
        text: `Lỗi kết nối khi cập nhật trạng thái Dạy thay: ${err?.message || String(err)}`,
      });
    } finally {
      setTogglingSubstitute(false);
    }
  };

  // Open the selected class directly in the MindX LMS Drawer Comments tab (tab=10)
  const handleOpenClassOnLms = async () => {
    const targetCode = String(classCode || classId || "").trim().toUpperCase();
    if (!targetCode) {
      setStatusMessage({
        type: "error",
        text: "Vui lòng chọn hoặc nhập mã lớp trước khi mở trang LMS.",
      });
      return;
    }

    const matchedRunning = runningClasses.find(
      (c) => String(c?.classCode || "").trim().toUpperCase() === targetCode
    );
    const cachedIdCandidate = String(
      lmsClassIdsByCode[targetCode] || matchedRunning?.lmsClassId || ""
    ).trim();
    const cachedId = isValidLmsClassObjectIdInline(cachedIdCandidate)
      ? cachedIdCandidate
      : "";

    if (typeof window === "undefined" || typeof window.open !== "function") {
      return;
    }

    // Fast path: cached LMS class ObjectId -> open exact Drawer + Comments tab synchronously (0ms)
    if (cachedId) {
      const directUrl = buildLmsClassCommentsUrlSafe({
        lmsBaseUrl,
        classCode: targetCode,
        lmsClassId: cachedId,
        tab: 10,
      });
      const popup = window.open(directUrl, "_blank");
      if (!popup) {
        setStatusMessage({
          type: "error",
          text: "Trình duyệt đã chặn cửa sổ bật lên (Popup). Thầy vui lòng cho phép mở tab mới cho trang này rồi bấm lại nhé.",
        });
        return;
      }
      try {
        popup.opener = null;
      } catch {}
      return;
    }

    // Uncached first-time path: claim popup synchronously inside click gesture, then redirect
    if (openingLmsInFlightRef.current) return;
    const fallbackSearchUrl = buildLmsClassCommentsUrlSafe({
      lmsBaseUrl,
      classCode: targetCode,
    });
    const popup = window.open("about:blank", "_blank");
    if (!popup) {
      setStatusMessage({
        type: "error",
        text: "Trình duyệt đã chặn cửa sổ bật lên (Popup). Thầy vui lòng cho phép mở tab mới cho trang này rồi bấm lại nhé.",
      });
      return;
    }
    try {
      popup.opener = null;
    } catch {}

    try {
      if (popup.document) {
        const safeCodeHtml = escapeHtmlInline(targetCode);
        popup.document.open();
        popup.document.write(
          `<!doctype html><html lang="vi"><head><meta charset="utf-8"><title>Đang mở lớp ${safeCodeHtml}...</title><style>body{font-family:system-ui,-apple-system,sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;background:#f8fafc;color:#1e293b}div{text-align:center;padding:24px;border-radius:12px;background:#fff;border:1px solid #cbd5e1;box-shadow:0 4px 12px rgba(15,23,42,.08);max-width:420px}h2{margin:0 0 8px;font-size:18px}p{margin:0;font-size:14px;color:#475569}</style></head><body><div><h2>Đang mở lớp ${safeCodeHtml} trên MindX LMS...</h2><p>Bot đang lấy đúng đường dẫn mục Nhận xét (Comments). Vui lòng đợi trong giây lát.</p></div></body></html>`
        );
        popup.document.close();
      }
    } catch {}

    openingLmsInFlightRef.current = true;
    setOpeningLmsClass(targetCode);
    const reqSeq = ++openingLmsReqSeqRef.current;

    try {
      const res = await fetch("/api/classes/lms-url", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ classCode: targetCode, tab: 10 }),
      });
      const json = await res.json().catch(() => null);
      if (json?.success && isValidLmsClassObjectIdInline(json?.lmsClassId)) {
        const resolvedId = String(json.lmsClassId).trim();
        setLmsClassIdsByCode((prev) => ({ ...prev, [targetCode]: resolvedId }));
        const finalUrl =
          typeof json.url === "string" && /^https?:\/\//i.test(json.url)
            ? json.url
            : buildLmsClassCommentsUrlSafe({
                lmsBaseUrl,
                classCode: targetCode,
                lmsClassId: resolvedId,
                tab: 10,
              });
        if (!popup.closed) {
          popup.location.replace(finalUrl);
        }
      } else {
        const fbUrl =
          typeof json?.fallbackSearchUrl === "string" &&
          /^https?:\/\//i.test(json.fallbackSearchUrl)
            ? json.fallbackSearchUrl
            : fallbackSearchUrl;
        if (!popup.closed) {
          popup.location.replace(fbUrl);
        }
        if (activeClassIdRef.current === targetCode) {
          setStatusMessage({
            type: "info",
            text: `Chưa lấy được mã định danh Drawer của lớp ${targetCode} từ LMS nên đã mở sẵn ô tìm kiếm lớp ${targetCode} trên MindX LMS.`,
          });
        }
      }
    } catch {
      try {
        if (!popup.closed) {
          popup.location.replace(fallbackSearchUrl);
        }
      } catch {}
      if (activeClassIdRef.current === targetCode) {
        setStatusMessage({
          type: "info",
          text: `Không kết nối được API tra cứu nhanh nên đã mở trang tìm kiếm lớp ${targetCode} trên MindX LMS.`,
        });
      }
    } finally {
      if (openingLmsReqSeqRef.current === reqSeq) {
        openingLmsInFlightRef.current = false;
        setOpeningLmsClass(null);
      }
    }
  };

  const handleTopicChange = (nextTopicVal: string) => {
    const normClass = (classId || classCode || "").trim().toUpperCase();
    const normSess = selectedSessionId.trim();
    if (normClass && normSess) {
      topicManualEditScopeRef.current = `${normClass}::${normSess}`;
    }
    setCurrentTopic(nextTopicVal);
  };

  const handleSelectClassSyllabusOverride = async (nextCourseCode: string) => {
    const targetClass = normalizedActiveCode;
    if (!targetClass || isSavingSyllabusOverride) return;
    const cleanCourse = String(nextCourseCode || "").trim().toUpperCase();
    setIsSavingSyllabusOverride(true);
    try {
      const res = await fetch("/api/config", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          section: "classSyllabusOverrides",
          classCode: targetClass,
          courseCode: cleanCourse || null,
        }),
      });
      const json = await res.json().catch(() => null);
      if (!res.ok || !json?.success) {
        setStatusMessage({
          type: "error",
          text: json?.error || "Không thể lưu lựa chọn giáo trình cho lớp.",
        });
        return;
      }
      if (json.classSyllabusOverrides && typeof json.classSyllabusOverrides === "object") {
        setClassSyllabusOverrides(json.classSyllabusOverrides);
      } else {
        setClassSyllabusOverrides((prev) => {
          const next = { ...prev };
          if (cleanCourse) next[targetClass] = cleanCourse;
          else delete next[targetClass];
          return next;
        });
      }
      setStatusMessage({
        type: "success",
        text: cleanCourse
          ? `Đã gắn giáo trình ${cleanCourse} cho lớp ${targetClass} (không thay đổi mã lớp LMS).`
          : `Đã gỡ ánh xạ giáo trình thủ công của lớp ${targetClass}.`,
      });
      if (selectedSessionId) {
        await loadClassData(targetClass, selectedSessionId, {
          preserveLocalUnsavedEdits: true,
        });
      }
    } catch (err: any) {
      setStatusMessage({
        type: "error",
        text: `Lỗi lưu giáo trình lớp: ${err?.message || String(err)}`,
      });
    } finally {
      setIsSavingSyllabusOverride(false);
    }
  };

  // Auto-detect lesson title & syllabus details whenever session/course changes:
  // 1. Strict 3-layer course resolution (override -> exact token -> NEEDS_SELECTION; ZERO PTA fallback!)
  // 2. NEVER pull PENDING_VERIFICATION syllabus content into topic/keyKnowledge/homeworkBrief!
  // 3. Prioritize real non-generic LMS topic (`sess.lmsTopic`) over verified syllabus topic
  // 4. NEVER overwrite teacher's manually edited topic when async refresh completes
  useEffect(() => {
    const sess = sessions.find((s) => s.sessionId === selectedSessionId);
    const sessionNum = sess?.sessionNumber || 1;
    const normClass = (classCode || classId || "").trim().toUpperCase();
    const normSess = selectedSessionId.trim();
    const scopeKey = normClass && normSess ? `${normClass}::${normSess}` : "";

    const resolution = safeResolveCourseSyllabusUi(normClass, syllabusList, classSyllabusOverrides);
    const matchedCourse = resolution.course || undefined;
    const rawLesson = matchedCourse?.sessions?.find((s) => s.sessionNumber === sessionNum);
    const lessonIsPending = Boolean(
      matchedCourse && safeIsSyllabusPendingUi(matchedCourse, rawLesson)
    );
    const lesson = lessonIsPending ? undefined : rawLesson;

    const rawLmsTopic = String(sess?.lmsTopic || "").trim();
    const hasRealLmsTopic = Boolean(rawLmsTopic && !isGenericLessonTopicUi(rawLmsTopic));
    const rawSessTopic = String(sess?.topic || "").trim();
    const hasRealSessTopic = Boolean(rawSessTopic && !isGenericLessonTopicUi(rawSessTopic));

    const resolvedTopic = hasRealLmsTopic
      ? rawLmsTopic
      : lesson?.topic
      ? String(lesson.topic).trim()
      : hasRealSessTopic
      ? rawSessTopic
      : rawSessTopic || `Buổi ${sessionNum}`;

    if (!scopeKey || topicManualEditScopeRef.current !== scopeKey) {
      setCurrentTopic(resolvedTopic);
    }

    if (matchedCourse && lesson && !lessonIsPending) {
      setCurrentKeyKnowledge(Array.isArray(lesson.keyKnowledge) ? lesson.keyKnowledge : []);
      setCurrentHomeworkBrief(lesson.homeworkBrief || "");
    } else {
      // Unmatched or PENDING_VERIFICATION course MUST NEVER pull unverified keyKnowledge or homeworkBrief
      setCurrentKeyKnowledge([]);
      setCurrentHomeworkBrief("");
    }
  }, [selectedSessionId, sessions, classCode, classId, syllabusList, classSyllabusOverrides]);

  const formatShortZaloName = (fullName: string) => {
    if (typeof sharedFormatShortZaloName === "function") {
      return sharedFormatShortZaloName(fullName);
    }
    const words = String(fullName || "")
      .trim()
      .split(/\s+/)
      .filter(Boolean);
    return words.length >= 3 ? words.slice(1).join(" ") : words.join(" ");
  };

  const addDaysToDdMmYyyy = (dateStr?: string, daysToAdd = 7): string => {
    if (typeof sharedAddDaysToDdMmYyyy === "function") {
      return sharedAddDaysToDdMmYyyy(dateStr, daysToAdd);
    }
    if (!dateStr) return "";
    const m = String(dateStr)
      .trim()
      .match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
    if (!m) return "";
    const day = parseInt(m[1], 10);
    const month = parseInt(m[2], 10);
    const year = parseInt(m[3], 10);
    const d = new Date(year, month - 1, day);
    if (
      Number.isNaN(d.getTime()) ||
      d.getFullYear() !== year ||
      d.getMonth() !== month - 1 ||
      d.getDate() !== day
    ) {
      return "";
    }
    d.setDate(d.getDate() + daysToAdd);
    const dd = String(d.getDate()).padStart(2, "0");
    const mm = String(d.getMonth() + 1).padStart(2, "0");
    const yyyy = String(d.getFullYear());
    const weekdays = [
      "Chủ nhật",
      "Thứ Hai",
      "Thứ Ba",
      "Thứ Tư",
      "Thứ Năm",
      "Thứ Sáu",
      "Thứ Bảy",
    ];
    return `${weekdays[d.getDay()] || ""}, ngày ${dd}/${mm}/${yyyy}`;
  };

  const activeCourseResolution = safeResolveCourseSyllabusUi(
    normalizedActiveCode,
    syllabusList,
    classSyllabusOverrides
  );
  const matchedCourseForActiveClass = activeCourseResolution.course || undefined;
  const parsedSelectedSessNumForMaterials = parseInt(
    selectedSessionId.match(/(?:^|[_-])SESS(?:ION)?[_-]?0*(\d+)$/i)?.[1] || "0",
    10
  );
  const activeSessionNumForMaterials =
    sessions.find((s) => s.sessionId === selectedSessionId)?.sessionNumber ||
    (parsedSelectedSessNumForMaterials > 0 ? parsedSelectedSessNumForMaterials : 0);
  const matchedSyllabusSessForActive =
    activeSessionNumForMaterials > 0 && Array.isArray(matchedCourseForActiveClass?.sessions)
      ? matchedCourseForActiveClass!.sessions.find(
          (s) => Number(s?.sessionNumber) === Number(activeSessionNumForMaterials)
        )
      : undefined;
  const isCurrentSyllabusPending = Boolean(
    (matchedCourseForActiveClass &&
      safeIsSyllabusPendingUi(matchedCourseForActiveClass, matchedSyllabusSessForActive)) ||
      (!matchedCourseForActiveClass && syllabusPendingFromApi)
  );
  const verifiedMatchedCourse = isCurrentSyllabusPending ? undefined : matchedCourseForActiveClass;
  const verifiedMatchedSyllabusSess = isCurrentSyllabusPending
    ? undefined
    : matchedSyllabusSessForActive;
  const effectiveStudyMaterialsUrl = verifiedMatchedCourse
    ? String(verifiedMatchedSyllabusSess?.studyMaterialsUrl || "").trim() ||
      String(verifiedMatchedCourse.studyMaterialsUrl || "").trim()
    : syllabusList.length > 0 || isCurrentSyllabusPending
    ? ""
    : String(listStudyMaterialsUrl || "").trim();
  const effectiveStudyMaterialsLabel = verifiedMatchedCourse
    ? String(verifiedMatchedSyllabusSess?.studyMaterialsLabel || "").trim() ||
      String(verifiedMatchedCourse.studyMaterialsLabel || "").trim()
    : syllabusList.length > 0 || isCurrentSyllabusPending
    ? ""
    : String(listStudyMaterialsLabel || "").trim();

  const buildAutoZaloBroadcastParams = (
    part2Override?: string,
    optionsOverride?: {
      includeCheckpointSummary?: boolean;
      includeGeneralUpdate?: boolean;
      includeSpckProgress?: boolean;
      includePart3MediaReminder?: boolean;
      replaceDefaultHomework?: boolean;
      templateMode?: ZaloBroadcastTemplateMode;
      includeParentQuestions?: boolean;
      includeStudentBookPages?: boolean;
    }
  ): BuildAutoZaloBroadcastParams => {
    const activePart2 = part2Override !== undefined ? part2Override : zaloBtvnPart2Text;
    const upperCode = (classCode || classId || "").trim().toUpperCase();
    const sess = sessions.find((s) => s.sessionId === selectedSessionId);
    const parsedSessNumFromId = parseInt(
      selectedSessionId.match(/(?:^|[_-])SESS(?:ION)?[_-]?0*(\d+)$/i)?.[1] || "0",
      10
    );
    const sessionNum =
      sess?.sessionNumber || (parsedSessNumFromId > 0 ? parsedSessNumFromId : 1);
    const nextSessionNum = sessionNum + 1;
    const nextSess = sessions.find((s) => s.sessionNumber === nextSessionNum);
    const courseRes = safeResolveCourseSyllabusUi(upperCode, syllabusList, classSyllabusOverrides);
    const matchedCourse = courseRes.course || undefined;
    const rawCurrentSyllabusSess =
      sessionNum > 0 && Array.isArray(matchedCourse?.sessions)
        ? matchedCourse!.sessions.find((s) => Number(s?.sessionNumber) === Number(sessionNum))
        : undefined;
    const isMatchedPending = Boolean(
      matchedCourse && safeIsSyllabusPendingUi(matchedCourse, rawCurrentSyllabusSess)
    );
    const currentSyllabusSess = isMatchedPending ? undefined : rawCurrentSyllabusSess;
    const verifiedCourse = isMatchedPending ? undefined : matchedCourse;
    const courseMaterialsUrl = verifiedCourse
      ? String(currentSyllabusSess?.studyMaterialsUrl || "").trim() ||
        String(verifiedCourse.studyMaterialsUrl || "").trim()
      : syllabusList.length > 0 || isMatchedPending
      ? ""
      : String(listStudyMaterialsUrl || "").trim();
    const courseMaterialsLabel = verifiedCourse
      ? String(currentSyllabusSess?.studyMaterialsLabel || "").trim() ||
        String(verifiedCourse.studyMaterialsLabel || "").trim()
      : syllabusList.length > 0 || isMatchedPending
      ? ""
      : String(listStudyMaterialsLabel || "").trim();
    const derivedNextTimeSlot =
      (nextSess?.startTime && nextSess?.endTime
        ? `${String(nextSess.startTime).trim()} - ${String(nextSess.endTime).trim()}`
        : "") ||
      classTimeSlot ||
      String(activeRunningClassMeta?.timeSlot || "").trim() ||
      (sess?.startTime && sess?.endTime
        ? `${String(sess.startTime).trim()} - ${String(sess.endTime).trim()}`
        : "");

    const effCheckpointSummary =
      optionsOverride?.includeCheckpointSummary !== undefined
        ? optionsOverride.includeCheckpointSummary
        : zaloIncludeCheckpointSummary;
    const effGeneralUpdate =
      optionsOverride?.includeGeneralUpdate !== undefined
        ? optionsOverride.includeGeneralUpdate
        : zaloIncludeGeneralUpdate;
    const effSpckProgress =
      optionsOverride?.includeSpckProgress !== undefined
        ? optionsOverride.includeSpckProgress
        : zaloIncludeSpckProgress;
    const effPart3Media =
      optionsOverride?.includePart3MediaReminder !== undefined
        ? optionsOverride.includePart3MediaReminder
        : zaloIncludePart3Media !== undefined
        ? zaloIncludePart3Media
        : Boolean(courseMaterialsUrl);
    const effReplaceDefaultHomework =
      optionsOverride?.replaceDefaultHomework !== undefined
        ? optionsOverride.replaceDefaultHomework
        : zaloReplaceDefaultHomework;
    const effTemplateMode: ZaloBroadcastTemplateMode =
      sessionNum === 1
        ? optionsOverride?.templateMode !== undefined
          ? optionsOverride.templateMode
          : zaloTemplateMode
        : "standard";
    const effParentQuestions =
      optionsOverride?.includeParentQuestions !== undefined
        ? optionsOverride.includeParentQuestions
        : zaloIncludeParentQuestions;
    const effStudentBookPages =
      optionsOverride?.includeStudentBookPages !== undefined
        ? optionsOverride.includeStudentBookPages
        : zaloIncludeStudentBookPages;

    return {
      classCode: upperCode,
      selectedSessionId,
      sessionNumber: sessionNum,
      sessions,
      students,
      currentTopic: isMatchedPending && !sess?.lmsTopic ? "" : currentTopic,
      currentKeyKnowledge: isMatchedPending ? [] : currentKeyKnowledge,
      currentHomeworkBrief: isMatchedPending ? "" : currentHomeworkBrief,
      replaceDefaultHomework: effReplaceDefaultHomework || undefined,
      nextSessionTimeSlot: derivedNextTimeSlot || undefined,
      studyMaterialsUrl: courseMaterialsUrl,
      studyMaterialsLabel: courseMaterialsLabel,
      syllabusList,
      classSyllabusOverrides,
      templateMode: effTemplateMode,
      includeParentQuestions: effParentQuestions,
      includeStudentBookPages: effStudentBookPages,
      part2Text: activePart2,
      includeCheckpointSummary: effCheckpointSummary,
      includeGeneralUpdate: effGeneralUpdate,
      includeSpckProgress: effSpckProgress,
      includePart3MediaReminder: effPart3Media,
    };
  };

  const buildAutoZaloBroadcastText = (
    part2Override?: string,
    optionsOverride?: {
      includeCheckpointSummary?: boolean;
      includeGeneralUpdate?: boolean;
      includeSpckProgress?: boolean;
      includePart3MediaReminder?: boolean;
      replaceDefaultHomework?: boolean;
      templateMode?: ZaloBroadcastTemplateMode;
      includeParentQuestions?: boolean;
      includeStudentBookPages?: boolean;
    }
  ) => sharedBuildAutoZaloBroadcastText(buildAutoZaloBroadcastParams(part2Override, optionsOverride));

  const buildAutoZaloNewHomeworkBlockUi = () => {
    const cleanParams = buildAutoZaloBroadcastParams("", {
      includeCheckpointSummary: false,
      includeGeneralUpdate: false,
      includeSpckProgress: false,
      includePart3MediaReminder: false,
      includeParentQuestions: false,
    });
    if (typeof sharedBuildAutoZaloNewHomeworkBlock === "function") {
      return sharedBuildAutoZaloNewHomeworkBlock(cleanParams);
    }
    const part1Only = sharedBuildAutoZaloBroadcastText(cleanParams);
    const extracted = safeExtractZaloNewHomeworkOnly(part1Only);
    return extracted.ok && !extracted.ambiguous ? extracted.text : "";
  };

  const handleUploadBtvnImage = async (file?: File | null) => {
    if (!file) return;
    const reqScopeClassId = classId.trim().toUpperCase();
    const reqClassCode = (classCode || reqScopeClassId).trim().toUpperCase();
    const reqSessionId = selectedSessionId.trim();
    const sess = sessions.find((s) => s.sessionId === reqSessionId);
    const reqSessNum =
      sess?.sessionNumber || parseInt(reqSessionId.match(/(\d+)(?!.*\d)/)?.[1] || "1", 10);
    const reqSeq = ++btvnReqSeqRef.current;
    const navEpoch = scopeNavEpochRef.current;

    const activeRosterNames = studentsRef.current
      .filter((s) => s.isActive !== false)
      .map((s) => String(s.fullName || "").trim())
      .filter(Boolean);

    setIsAnalyzingBtvnImage(true);
    setStatusMessage({
      type: "info",
      text: "Đang đọc ảnh chụp BTVN (chế độ xem trước — không tự ghi đè tin nhắn Zalo)...",
    });

    try {
      const base64DataUrl = await new Promise<string>((resolve, reject) => {
        if (typeof FileReader !== "function") {
          reject(new Error("Trình duyệt không hỗ trợ FileReader."));
          return;
        }
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ""));
        reader.onerror = () => reject(new Error("Không thể đọc file ảnh BTVN."));
        reader.readAsDataURL(file);
      });

      if (
        reqSeq !== btvnReqSeqRef.current ||
        navEpoch !== scopeNavEpochRef.current ||
        (reqScopeClassId && activeClassIdRef.current !== reqScopeClassId) ||
        activeSessionIdRef.current !== reqSessionId
      ) {
        return;
      }

      const res = await fetch("/api/session-comments/zalo-btvn-image", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          imageBase64: base64DataUrl,
          mimeType: file.type || "image/png",
          expectedActiveStudents: activeRosterNames.length || undefined,
          classRosterFullNames: activeRosterNames.length > 0 ? activeRosterNames : undefined,
        }),
      });
      const json = typeof res?.json === "function" ? await res.json().catch(() => null) : null;

      // Strict race guard (Q13/Q24): discard stale response on A -> B -> A or newer request
      if (
        reqSeq !== btvnReqSeqRef.current ||
        navEpoch !== scopeNavEpochRef.current ||
        (reqScopeClassId && activeClassIdRef.current !== reqScopeClassId) ||
        activeSessionIdRef.current !== reqSessionId
      ) {
        return;
      }

      const isHttpOk = res?.ok !== false && !(typeof res?.status === "number" && res.status >= 400);
      if (isHttpOk && json?.success && json?.data) {
        const part2 = typeof json.data.part2Text === "string" ? json.data.part2Text : "";
        const unsubmittedList: string[] = Array.isArray(json.data.unsubmittedShortNames)
          ? json.data.unsubmittedShortNames
          : [];
        const redoList: string[] = Array.isArray(json.data.redoShortNames)
          ? json.data.redoShortNames
          : [];
        const needsReviewList: BtvnNeedsReviewItem[] = Array.isArray(json.data.needsReviewStudents)
          ? json.data.needsReviewStudents
          : [];
        const ocrWarning =
          typeof json.data.warning === "string" && json.data.warning.trim()
            ? json.data.warning.trim()
            : undefined;

        // ALWAYS open Preview box for OCR image (previewOnly: true) — NEVER auto-overwrite Zalo text!
        setBtvnCacheMissBanner(null);
        setBtvnPreview({
          source: "IMAGE_OCR",
          classId: reqScopeClassId || reqClassCode,
          sessionId: reqSessionId,
          targetHomeworkSession: Math.max(1, reqSessNum - 1),
          status: "OCR_PREVIEW",
          scrapedAt: new Date().toISOString(),
          needsTeacherConfirm: true,
          warning: ocrWarning,
          unsubmittedDisplayNames: unsubmittedList,
          redoDisplayNames: redoList,
          needsReviewStudents: needsReviewList,
          part2Text: part2,
          canAttach: Boolean(part2.trim()),
          attached: false,
        });
        setStatusMessage({
          type: "info",
          text: part2.trim()
            ? `Đã đọc ảnh chụp BTVN (xem trước: ${unsubmittedList.length} chưa nộp, ${redoList.length} cần làm lại${
                needsReviewList.length > 0 ? `, ${needsReviewList.length} cần đối chiếu` : ""
              }). Thầy kiểm tra lại rồi bấm '✓ Gắn vào Zalo'.`
            : ocrWarning ||
              "Ảnh chụp BTVN chưa đủ cơ sở để tự gắn Phần 2. Thầy kiểm tra lại danh sách hoặc dùng '📥 Lấy BTVN LMS'.",
        });
      } else {
        setStatusMessage({
          type: "error",
          text: `Không thể phân tích ảnh BTVN: ${json?.error || `HTTP ${res?.status || 422}`}`,
        });
      }
    } catch (err: any) {
      if (
        reqSeq === btvnReqSeqRef.current &&
        navEpoch === scopeNavEpochRef.current &&
        (!reqScopeClassId || activeClassIdRef.current === reqScopeClassId) &&
        activeSessionIdRef.current === reqSessionId
      ) {
        setStatusMessage({
          type: "error",
          text: `Lỗi khi tải ảnh BTVN: ${err?.message || String(err)}`,
        });
      }
    } finally {
      if (reqSeq === btvnReqSeqRef.current) {
        setIsAnalyzingBtvnImage(false);
      }
      if (btvnImageInputRef.current) {
        btvnImageInputRef.current.value = "";
      }
    }
  };

  const handleFetchBtvnFromLms = async (
    forceLiveScrape = false,
    options?: { cacheOnly?: boolean; silent?: boolean }
  ) => {
    const isCacheOnly = options?.cacheOnly === true;
    const effectiveForceLive = isCacheOnly ? false : Boolean(forceLiveScrape);
    const reqScopeClassId = classId.trim().toUpperCase();
    const reqClassCode = (classCode || reqScopeClassId).trim().toUpperCase();
    const reqSessionId = selectedSessionId.trim();
    const sess = sessions.find((s) => s.sessionId === reqSessionId);
    const reqSessNum =
      sess?.sessionNumber || parseInt(reqSessionId.match(/(\d+)(?!.*\d)/)?.[1] || "1", 10);

    if (
      !reqClassCode ||
      !reqSessionId ||
      reqSessNum < 2 ||
      reqSessNum >= 14 ||
      isRoboticsClassCodeSafe(reqClassCode)
    ) {
      return;
    }
    if (!isCacheOnly && (isFetchingBtvnLms || isAnalyzingBtvnImage)) {
      return;
    }

    const reqSeq = ++btvnReqSeqRef.current;
    const navEpoch = scopeNavEpochRef.current;
    const manualSeqAtStart = zaloManualEditSeqRef.current;

    if (isCacheOnly) {
      setIsCheckingBtvnCache(true);
    } else {
      setIsFetchingBtvnLms(true);
      if (!options?.silent) {
        setStatusMessage({
          type: "info",
          text: effectiveForceLive
            ? `Đang quét mới bảng nộp BTVN Buổi ${reqSessNum - 1} trực tiếp từ MindX LMS...`
            : `Đang lấy kết quả BTVN Buổi ${reqSessNum - 1} từ MindX LMS...`,
        });
      }
    }

    try {
      const res = await fetch("/api/session-comments/btvn-from-lms", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          classId: reqClassCode,
          sessionNumber: reqSessNum,
          ...(isCacheOnly
            ? { cacheOnly: true }
            : effectiveForceLive
            ? { forceLiveScrape: true }
            : {}),
        }),
      });
      const json = typeof res?.json === "function" ? await res.json().catch(() => null) : null;

      // Strict race guard (Q13/Q24): blocks A -> B -> A & out-of-order response overwrites
      if (
        reqSeq !== btvnReqSeqRef.current ||
        navEpoch !== scopeNavEpochRef.current ||
        (reqScopeClassId && activeClassIdRef.current !== reqScopeClassId) ||
        activeSessionIdRef.current !== reqSessionId
      ) {
        return;
      }

      const isHttpOk = res?.ok !== false && !(typeof res?.status === "number" && res.status >= 400);
      if (!isHttpOk || !json?.success || !json?.data) {
        if (!isCacheOnly && !options?.silent) {
          setStatusMessage({
            type: "error",
            text: `Không lấy được BTVN từ LMS: ${json?.error || `HTTP ${res?.status || 500}`}`,
          });
        }
        return;
      }

      const d = json.data;
      const rawStatus = String(d.status || "").trim().toUpperCase();
      const hasPart2String = typeof d.part2Text === "string";
      // Bare mock response in stripped VM harness ({ success: true, data: {} })
      if (isCacheOnly && !rawStatus && !hasPart2String) {
        return;
      }

      const hwSess = Number(d.targetHomeworkSession || reqSessNum - 1);
      const statusMsg = typeof d.statusMessage === "string" ? d.statusMessage.trim() : "";
      const scopeKeyNow = `${reqScopeClassId || reqClassCode}::${reqSessionId}`;
      const isManuallyEditedNow =
        isZaloManuallyEditedRef.current ||
        zaloManualEditSeqRef.current !== manualSeqAtStart ||
        restoredManualLockRef.current === scopeKeyNow;
      const hasExistingPart2InEditor =
        Boolean(zaloBtvnPart2TextRef.current.trim()) ||
        zaloBroadcastTextRef.current.includes("📊 TÌNH TRẠNG BÀI TẬP VỀ NHÀ:");

      if (rawStatus === "NO_HOMEWORK_ASSIGNED") {
        setBtvnCacheMissBanner(null);
        setBtvnPreview(null);
        if (!isManuallyEditedNow) {
          restoredManualLockRef.current = "";
          setZaloBtvnPart2Text("");
          setZaloBroadcastText(buildAutoZaloBroadcastText(""));
          setBtvnStaleCopyWarning(null);
        } else if (hasExistingPart2InEditor) {
          setBtvnStaleCopyWarning(
            `⚠️ Buổi ${hwSess} không có cột BTVN trên LMS — mục BTVN cũ trong khung soạn Zalo không còn hiệu lực. Thầy vui lòng rà soát hoặc bấm "✕ Bỏ Phần 2" trước khi bấm Copy Zalo.`
          );
        } else {
          setBtvnStaleCopyWarning(null);
        }
        if (!isCacheOnly && !options?.silent) {
          setStatusMessage({
            type: "info",
            text: statusMsg || `Buổi ${hwSess} không có cột BTVN trên LMS.`,
          });
        }
        return;
      }

      if (rawStatus === "CACHE_MISS") {
        setBtvnPreview(null);
        setBtvnCacheMissBanner({
          classId: reqScopeClassId || reqClassCode,
          sessionId: reqSessionId,
          targetHomeworkSession: hwSess,
          message:
            statusMsg ||
            `Chưa có cache BTVN Buổi ${hwSess} trên máy — bấm "📥 Lấy BTVN LMS" để quét mới.`,
        });
        return;
      }

      setBtvnCacheMissBanner(null);

      const unsubmittedList: string[] = Array.isArray(d.unsubmittedDisplayNames)
        ? d.unsubmittedDisplayNames
        : Array.isArray(d.unsubmittedShortNames)
        ? d.unsubmittedShortNames
        : [];
      const redoList: string[] = Array.isArray(d.redoDisplayNames) ? d.redoDisplayNames : [];
      const needsReviewList: BtvnNeedsReviewItem[] = Array.isArray(d.needsReviewStudents)
        ? d.needsReviewStudents
        : [];
      const needsConfirm = Boolean(d.needsTeacherConfirm);
      const part2 = hasPart2String ? String(d.part2Text) : "";
      const scrapedAt = typeof d.scrapedAt === "string" ? d.scrapedAt : null;
      const resolvedStatus: BtvnPreviewState["status"] =
        rawStatus === "AMBIGUOUS_COLUMNS"
          ? "AMBIGUOUS_COLUMNS"
          : rawStatus === "NEEDS_REVIEW"
          ? "NEEDS_REVIEW"
          : "OK";
      const sourceKind: BtvnPreviewState["source"] =
        d.source === "LIVE_SCRAPE" ? "LMS_LIVE" : "LMS_CACHE";

      const mustConfirmInPreview =
        resolvedStatus === "AMBIGUOUS_COLUMNS" ||
        resolvedStatus === "NEEDS_REVIEW" ||
        needsConfirm ||
        needsReviewList.length > 0 ||
        redoList.length > 0 ||
        !part2.trim() ||
        isManuallyEditedNow;

      const isAmbiguousOrUnverifiedEmpty =
        resolvedStatus === "AMBIGUOUS_COLUMNS" || (mustConfirmInPreview && !part2.trim());

      if (mustConfirmInPreview) {
        if (isAmbiguousOrUnverifiedEmpty) {
          if (!isManuallyEditedNow) {
            restoredManualLockRef.current = "";
            setZaloBtvnPart2Text("");
            setZaloBroadcastText(buildAutoZaloBroadcastText(""));
            setBtvnStaleCopyWarning(null);
          } else {
            setBtvnStaleCopyWarning(
              resolvedStatus === "AMBIGUOUS_COLUMNS"
                ? `⚠️ Quét BTVN Buổi ${hwSess} phát hiện nhiều cột BTVN trùng lặp (chưa xác minh được danh sách). Thầy vui lòng rà soát hoặc bấm "✕ Bỏ Phần 2" trước khi bấm Copy Zalo.`
                : `⚠️ Quét BTVN Buổi ${hwSess} trả về dữ liệu chưa đủ cơ sở xác minh. Thầy vui lòng rà soát hoặc xóa phần BTVN cũ trong khung soạn Zalo trước khi bấm Copy Zalo.`
            );
          }
        } else if (!isManuallyEditedNow && hasExistingPart2InEditor) {
          restoredManualLockRef.current = "";
          setZaloBtvnPart2Text("");
          setZaloBroadcastText(buildAutoZaloBroadcastText(""));
          setBtvnStaleCopyWarning(null);
        } else if (
          isManuallyEditedNow &&
          hasExistingPart2InEditor &&
          part2.trim() !== zaloBtvnPart2TextRef.current.trim()
        ) {
          setBtvnStaleCopyWarning(
            `⚠️ Kết quả BTVN Buổi ${hwSess} mới nhất đã thay đổi và đang chờ đối chiếu. Thầy vui lòng rà soát mục BTVN cũ trong khung soạn Zalo trước khi bấm Copy Zalo.`
          );
        }

        const manualLockNote = isManuallyEditedNow
          ? "Tin nhắn Zalo đang được sửa tay nên Bot không tự ghi đè — kiểm tra rồi bấm '✓ Gắn vào Zalo' để ghép Phần 2."
          : undefined;
        setBtvnPreview({
          source: sourceKind,
          classId: reqScopeClassId || reqClassCode,
          sessionId: reqSessionId,
          targetHomeworkSession: hwSess,
          status: resolvedStatus,
          scrapedAt,
          needsTeacherConfirm: true,
          statusMessage: statusMsg || manualLockNote,
          warning: manualLockNote && statusMsg ? manualLockNote : undefined,
          unsubmittedDisplayNames: unsubmittedList,
          redoDisplayNames: redoList,
          needsReviewStudents: needsReviewList,
          part2Text: part2,
          canAttach: resolvedStatus !== "AMBIGUOUS_COLUMNS" && Boolean(part2.trim()),
          attached: false,
        });
        if (!isCacheOnly && !options?.silent) {
          setStatusMessage({
            type: "info",
            text:
              resolvedStatus === "AMBIGUOUS_COLUMNS"
                ? statusMsg ||
                  `Phát hiện nhiều cột BTVN trùng Buổi ${hwSess} trên LMS — vui lòng đối chiếu trước khi gắn vào Zalo.`
                : manualLockNote ||
                  `Đã tải BTVN Buổi ${hwSess} ở chế độ xem trước (${unsubmittedList.length} chưa nộp, ${redoList.length} cần làm lại, ${needsReviewList.length} cần đối chiếu). Thầy kiểm tra rồi bấm '✓ Gắn vào Zalo'.`,
          });
        }
        return;
      }

      // Clean OK & no review/redo items & not manually edited -> auto-attach Part 2 cleanly
      restoredManualLockRef.current = "";
      setBtvnStaleCopyWarning(null);
      setZaloBtvnPart2Text(part2);
      setZaloBroadcastText(buildAutoZaloBroadcastText(part2));
      setBtvnPreview({
        source: sourceKind,
        classId: reqScopeClassId || reqClassCode,
        sessionId: reqSessionId,
        targetHomeworkSession: hwSess,
        status: "OK",
        scrapedAt,
        needsTeacherConfirm: false,
        statusMessage: statusMsg || undefined,
        unsubmittedDisplayNames: unsubmittedList,
        redoDisplayNames: redoList,
        needsReviewStudents: [],
        part2Text: part2,
        canAttach: true,
        attached: true,
      });
      if (!isCacheOnly && !options?.silent) {
        const toastParts: string[] = [];
        if (unsubmittedList.length > 0) {
          toastParts.push(`${unsubmittedList.length} bạn chưa nộp: ${unsubmittedList.join(", ")}`);
        }
        if (redoList.length > 0) {
          toastParts.push(`${redoList.length} bạn cần làm lại: ${redoList.join(", ")}`);
        }
        setStatusMessage({
          type: "success",
          text:
            toastParts.length > 0
              ? `Đã lấy BTVN Buổi ${hwSess} từ LMS và gắn Phần 2 vào Zalo (${toastParts.join("; ")}).`
              : `Đã lấy BTVN Buổi ${hwSess} từ LMS: Cả lớp đã nộp đầy đủ BTVN! Đã gắn Phần 2 vào Zalo.`,
        });
      }
    } catch (err: any) {
      if (
        !isCacheOnly &&
        !options?.silent &&
        reqSeq === btvnReqSeqRef.current &&
        navEpoch === scopeNavEpochRef.current &&
        (!reqScopeClassId || activeClassIdRef.current === reqScopeClassId) &&
        activeSessionIdRef.current === reqSessionId
      ) {
        setStatusMessage({
          type: "error",
          text: `Lỗi khi lấy BTVN từ LMS: ${err?.message || String(err)}`,
        });
      }
    } finally {
      if (reqSeq === btvnReqSeqRef.current) {
        if (isCacheOnly) {
          setIsCheckingBtvnCache(false);
        } else {
          setIsFetchingBtvnLms(false);
        }
      }
    }
  };

  const handleConfirmAttachBtvnPreview = () => {
    const preview = btvnPreviewRef.current;
    if (!preview || !preview.canAttach || !preview.part2Text.trim()) return;
    const curClass = (classId || classCode || "").trim().toUpperCase();
    const curSess = selectedSessionId.trim();
    if (preview.classId !== curClass || preview.sessionId !== curSess) {
      setBtvnPreview(null);
      return;
    }

    const part2 = preview.part2Text.trim();
    setPendingZaloExtractReview(null);
    setBtvnStaleCopyWarning(null);
    setZaloBtvnPart2Text(part2);
    if (isZaloManuallyEditedRef.current) {
      // Preserve teacher's manual edits to Part 1 while splicing Part 2 cleanly
      setZaloBroadcastText((prev) => mergePart2IntoManualZaloText(prev, part2));
    } else {
      restoredManualLockRef.current = "";
      setZaloBroadcastText(buildAutoZaloBroadcastText(part2));
    }
    setBtvnPreview((prev) => (prev ? { ...prev, attached: true, needsTeacherConfirm: false } : null));
    setStatusMessage({
      type: "success",
      text: `Đã gắn Phần 2 tình trạng BTVN Buổi ${preview.targetHomeworkSession} vào thông báo Zalo.`,
    });
  };

  const handleClearZaloPart2 = () => {
    setPendingZaloExtractReview(null);
    const isManualNow = isZaloManuallyEditedRef.current || isZaloManuallyEdited;
    if (isManualNow) {
      const removal = removePart2FromManualZaloText(
        zaloBroadcastTextRef.current,
        zaloBtvnPart2TextRef.current
      );
      if (removal.removed) {
        setZaloBroadcastText(removal.text);
        setZaloBtvnPart2Text("");
        setBtvnStaleCopyWarning(null);
        setBtvnPreview((prev) => (prev ? { ...prev, attached: false } : null));
        setIsZaloManuallyEdited(true);
        zaloManualEditSeqRef.current++;
        setStatusMessage({
          type: "info",
          text: "Đã gỡ Phần 2 tình trạng BTVN và giữ nguyên nội dung Phần 1 thầy đã chỉnh sửa.",
        });
      } else {
        setZaloBtvnPart2Text("");
        setBtvnPreview((prev) => (prev ? { ...prev, attached: false } : null));
        setIsZaloManuallyEdited(true);
        setStatusMessage({
          type: "info",
          text: "Đã giữ nguyên nội dung thầy đã sửa tay (không nhận diện được ranh giới Phần 2 chuẩn). Thầy vui lòng xóa thủ công các dòng BTVN còn sót trong khung soạn Zalo nếu có.",
        });
      }
      return;
    }

    restoredManualLockRef.current = "";
    setZaloBtvnPart2Text("");
    setBtvnStaleCopyWarning(null);
    setIsZaloManuallyEdited(false);
    setBtvnPreview((prev) => (prev ? { ...prev, attached: false } : null));
    setZaloBroadcastText(buildAutoZaloBroadcastText(""));
  };

  // Restore persisted collapse state for Session & Topic card after mount (SSR- & VM-safe)
  useEffect(() => {
    if (readStoredSessionPanelCollapsed()) {
      setIsSessionPanelCollapsed(true);
    }
  }, []);

  const handleToggleSessionPanelCollapsed = () => {
    setIsSessionPanelCollapsed((prev) => {
      const next = !prev;
      writeStoredSessionPanelCollapsed(next);
      return next;
    });
  };

  // Auto-check cached BTVN (`cacheOnly: true`, ZERO live scrape / queue) when opening Coding Sessions 2..13
  useEffect(() => {
    const curClass = (classId || classCode || "").trim().toUpperCase();
    const curSess = selectedSessionId.trim();
    if (!curClass || !curSess) return;
    const scopeKey = `${curClass}::${curSess}`;
    if (loadedScopeKeyRef.current !== scopeKey) return;
    const sess = sessions.find((s) => s.sessionId === curSess);
    if (!sess) return;
    const sessNum = Number(sess.sessionNumber || 0);
    if (sessNum < 2 || sessNum >= 14) return;
    if (isRoboticsClassCodeSafe(curClass)) return;
    if (autoBtvnCacheLoadedScopeRef.current === scopeKey) return;
    autoBtvnCacheLoadedScopeRef.current = scopeKey;
    void handleFetchBtvnFromLms(false, { cacheOnly: true, silent: true });
  }, [classId, classCode, selectedSessionId, sessions, students]);

  const handleApplyClassroomLogsInline = async () => {
    const reqScopeClassId = classId.trim().toUpperCase();
    const reqClassCode = (classCode || reqScopeClassId).trim().toUpperCase();
    const reqSessionId = selectedSessionId.trim();
    const sess = sessions.find((s) => s.sessionId === reqSessionId);
    const reqSessNum =
      sess?.sessionNumber || parseInt(reqSessionId.match(/(\d+)(?!.*\d)/)?.[1] || "1", 10);

    if (
      !reqClassCode ||
      !reqSessionId ||
      reqSessNum <= 0 ||
      isApplyingClassroomLogs ||
      isGeneratingAi ||
      isSyncingCheckpoint
    ) {
      return;
    }
    invalidateQuickFixProposal();

    setIsApplyingClassroomLogs(true);
    setStatusMessage({
      type: "info",
      text: `Đang nạp dữ liệu Nhật ký Giờ học (Buổi ${reqSessNum}) vào nhận xét...`,
    });

    try {
      const flushedOk = await flushAllPendingDraftSaves();
      if (
        !flushedOk ||
        (reqScopeClassId && activeClassIdRef.current !== reqScopeClassId) ||
        activeSessionIdRef.current !== reqSessionId
      ) {
        return;
      }

      const res = await fetch("/api/classroom-manager/apply-to-comments", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          classId: reqClassCode,
          sessionNumber: reqSessNum,
          onlyPending: true,
          preserveManualEdits: true,
        }),
      });
      const json = await res.json().catch(() => null);
      if (
        (reqScopeClassId && activeClassIdRef.current !== reqScopeClassId) ||
        activeSessionIdRef.current !== reqSessionId
      ) {
        return;
      }

      if (!res.ok || !json?.success) {
        setStatusMessage({
          type: "error",
          text: `Không thể nạp Nhật ký Giờ học: ${json?.error || `HTTP ${res.status}`}`,
        });
        return;
      }

      const reloaded = await loadClassData(reqScopeClassId || reqClassCode, reqSessionId, {
        preserveLocalUnsavedEdits: true,
      });
      if (
        !reloaded ||
        (reqScopeClassId && activeClassIdRef.current !== reqScopeClassId) ||
        activeSessionIdRef.current !== reqSessionId
      ) {
        if (
          (!reqScopeClassId || activeClassIdRef.current === reqScopeClassId) &&
          activeSessionIdRef.current === reqSessionId
        ) {
          setStatusMessage({
            type: "error",
            text: "Đã nạp Nhật ký Giờ học nhưng tải lại danh sách thất bại. Vui lòng bấm tải lại hoặc thử lại.",
          });
        }
        return;
      }
      const appliedCount = Number(json.appliedCount || 0);
      const skippedLocked = Number(json.skippedLockedCount ?? json.skippedVerifiedCount ?? 0);
      const mergedManual = Number(json.mergedManualCount || 0);
      const detailParts: string[] = [];
      if (mergedManual > 0) detailParts.push(`gộp giữ chỉnh sửa tay của ${mergedManual} bạn`);
      if (skippedLocked > 0) detailParts.push(`giữ nguyên ${skippedLocked} bạn đã duyệt/lưu LMS`);
      setStatusMessage({
        type: "success",
        text:
          detailParts.length > 0
            ? `Đã nạp Nhật ký Giờ học (Buổi ${reqSessNum}) cho ${appliedCount} học viên (${detailParts.join(", ")}).`
            : `Đã nạp Nhật ký Giờ học (Buổi ${reqSessNum}) cho ${appliedCount} học viên.`,
      });
    } catch (err: any) {
      setStatusMessage({
        type: "error",
        text: `Lỗi khi nạp Nhật ký Giờ học: ${err?.message || String(err)}`,
      });
    } finally {
      setIsApplyingClassroomLogs(false);
    }
  };

  // Update Zalo broadcast template preview only when teacher has not manually edited it
  useEffect(() => {
    const curCode = (classId || classCode || "").trim().toUpperCase();
    const curSess = selectedSessionId.trim();
    const curScopeKey = curCode && curSess ? `${curCode}::${curSess}` : "";
    if (isZaloManuallyEdited) return;
    if (curScopeKey && restoredManualLockRef.current === curScopeKey) return;
    setZaloBroadcastText(buildAutoZaloBroadcastText());
  }, [
    isZaloManuallyEdited,
    classId,
    classCode,
    selectedSessionId,
    sessions,
    students,
    currentTopic,
    currentKeyKnowledge,
    currentHomeworkBrief,
    syllabusList,
    classSyllabusOverrides,
    classTimeSlot,
    listStudyMaterialsUrl,
    listStudyMaterialsLabel,
    zaloBtvnPart2Text,
    zaloIncludeCheckpointSummary,
    zaloIncludeGeneralUpdate,
    zaloIncludeSpckProgress,
    zaloIncludePart3Media,
    zaloReplaceDefaultHomework,
    zaloTemplateMode,
    zaloIncludeParentQuestions,
    zaloIncludeStudentBookPages,
  ]);

  // Persist Zalo draft (broadcastText, part2Text, isManuallyEdited) per class + session after client mount
  useEffect(() => {
    const persistCode = (classId || classCode || "").trim().toUpperCase();
    const persistSess = selectedSessionId.trim();
    const persistScopeKey = persistCode && persistSess ? `${persistCode}::${persistSess}` : "";
    if (!persistScopeKey || hydratedZaloScopeKey !== persistScopeKey) return;
    if (
      !isZaloManuallyEdited &&
      zaloBroadcastText.trim().length === 0 &&
      zaloBtvnPart2Text.trim().length === 0
    ) {
      return;
    }
    writeStoredZaloDraft(persistCode, persistSess, {
      broadcastText: zaloBroadcastText,
      part2Text: zaloBtvnPart2Text,
      isManuallyEdited: isZaloManuallyEdited,
    });
  }, [
    classId,
    classCode,
    selectedSessionId,
    hydratedZaloScopeKey,
    zaloBroadcastText,
    zaloBtvnPart2Text,
    isZaloManuallyEdited,
  ]);

  const invalidateQuickFixProposal = (studentId?: string) => {
    if (studentId) {
      quickFixReqSeqRef.current[studentId] = (quickFixReqSeqRef.current[studentId] || 0) + 1;
      if (quickFixProposalsRef.current[studentId]) {
        setQuickFixProposals((prev) => {
          if (!prev[studentId]) return prev;
          const next = { ...prev };
          delete next[studentId];
          return next;
        });
      }
      return;
    }
    const nextSeqs: Record<string, number> = {};
    for (const k of Object.keys(quickFixReqSeqRef.current)) {
      nextSeqs[k] = (quickFixReqSeqRef.current[k] || 0) + 1;
    }
    quickFixReqSeqRef.current = nextSeqs;
    if (Object.keys(quickFixProposalsRef.current).length > 0) {
      setQuickFixProposals({});
    }
  };

  // Handle Quick Tag Toggle (1-click radio swap for Level tags + multi-select for Note tags)
  const toggleQuickTag = async (studentId: string, tagLabel: string) => {
    invalidateQuickFixProposal(studentId);
    studentEditVersionRef.current[studentId] = ++editSequenceRef.current;
    const target = studentsRef.current.find((s) => s.studentId === studentId);
    const preEditSnapshot = target
      ? { ...target, quickTags: Array.isArray(target.quickTags) ? [...target.quickTags] : [] }
      : undefined;
    const currentTags = target?.quickTags || [];
    const isLevel = isQuickTagLevel(tagLabel, quickTags);
    const computedNewTags = currentTags.includes(tagLabel)
      ? currentTags.filter((t) => t !== tagLabel)
      : isLevel
      ? [tagLabel, ...currentTags.filter((t) => !isQuickTagLevel(t, quickTags))]
      : [...currentTags, tagLabel];
    const nextDraftStatus =
      target?.status === "APPROVED" || target?.status === "VERIFIED"
        ? "DRAFT"
        : target?.status || "DRAFT";

    setStudents((prev) =>
      prev.map((s) => {
        if (s.studentId !== studentId) return s;
        const tags = s.quickTags || [];
        const newTags = tags.includes(tagLabel)
          ? tags.filter((t) => t !== tagLabel)
          : isLevel
          ? [tagLabel, ...tags.filter((t) => !isQuickTagLevel(t, quickTags))]
          : [...tags, tagLabel];
        const demotedStatus =
          s.status === "APPROVED" || s.status === "VERIFIED" ? "DRAFT" : s.status;

        return {
          ...s,
          quickTags: newTags,
          inheritedFromSession: undefined,
          quickTagsConfirmedToday: true,
          isAutoDefaultTag: false,
          status: demotedStatus,
          contentHash: demotedStatus !== s.status ? undefined : s.contentHash,
        };
      })
    );
    await saveDraftToServer(
      studentId,
      { quickTags: computedNewTags, status: nextDraftStatus },
      preEditSnapshot
    );
  };

  const flushPendingDraftSave = async (
    studentId: string,
    options?: { keepalive?: boolean }
  ): Promise<boolean> => {
    const timer = debouncedTimersRef.current[studentId];
    if (timer !== undefined) {
      clearTimeout(timer);
      delete debouncedTimersRef.current[studentId];
    }
    const pendingPayload = debouncedPayloadsRef.current[studentId];
    const resolvers = debouncedResolversRef.current[studentId] || [];
    if (pendingPayload) {
      delete debouncedPayloadsRef.current[studentId];
      delete debouncedResolversRef.current[studentId];
      const priorUnsaved = unsavedDraftPatchRef.current[studentId];
      let retryablePriorPatch: Partial<StudentItem> = {};
      if (priorUnsaved) {
        const retainedStalePatch: Partial<StudentItem> = {};
        const retainedStaleVers: Record<string, number> = {};
        const retainedStaleReasons: Record<string, "error" | "stale"> = {};
        for (const k of Object.keys(priorUnsaved.patch)) {
          if (k === "status") continue;
          const val = (priorUnsaved.patch as any)[k];
          if (val === undefined) continue;
          const isStaleField =
            priorUnsaved.fieldReasons?.[k] === "stale" ||
            (!priorUnsaved.fieldReasons && priorUnsaved.reason === "stale");
          if (isStaleField && (pendingPayload.patch as any)[k] === undefined) {
            (retainedStalePatch as any)[k] = val;
            retainedStaleVers[k] = priorUnsaved.fieldVersions?.[k] || priorUnsaved.editVersion;
            retainedStaleReasons[k] = "stale";
          } else {
            (retryablePriorPatch as any)[k] = val;
          }
        }
        const retainedKeys = Object.keys(retainedStalePatch);
        if (retainedKeys.length > 0) {
          retainedStalePatch.status = "DRAFT";
          unsavedDraftPatchRef.current[studentId] = {
            ...priorUnsaved,
            patch: retainedStalePatch,
            fieldVersions: retainedStaleVers,
            fieldReasons: retainedStaleReasons,
            reason: "stale",
          };
        } else {
          delete unsavedDraftPatchRef.current[studentId];
        }
      }
      const mergedPatch = { ...retryablePriorPatch, ...pendingPayload.patch };
      const mergedSnapshot = priorUnsaved?.preEditSnapshot || pendingPayload.preEditSnapshot;
      const ok = await saveDraftToServer(
        studentId,
        mergedPatch,
        mergedSnapshot,
        options
      );
      let allInflightOk = ok;
      const remainingActive = activeSavePromisesByStudentRef.current[studentId];
      if (remainingActive && remainingActive.size > 0) {
        const activeResults = await Promise.all(Array.from(remainingActive));
        if (!activeResults.every(Boolean)) {
          allInflightOk = false;
        }
      }
      if (unsavedDraftPatchRef.current[studentId]) {
        allInflightOk = false;
      }
      for (const resolve of resolvers) {
        try {
          resolve(allInflightOk);
        } catch {}
      }
      return allInflightOk;
    }
    const activeSet = activeSavePromisesByStudentRef.current[studentId];
    if (activeSet && activeSet.size > 0) {
      const activeResults = await Promise.all(Array.from(activeSet));
      if (!activeResults.every(Boolean)) {
        return false;
      }
    } else {
      const inflight = pendingSavePromisesRef.current[studentId];
      if (inflight) {
        const inflightOk = await inflight;
        if (!inflightOk) return false;
      }
    }
    const unsaved = unsavedDraftPatchRef.current[studentId];
    if (unsaved) {
      const retryablePatch: Partial<StudentItem> = {};
      const retainedStalePatch: Partial<StudentItem> = {};
      const retainedStaleVers: Record<string, number> = {};
      const retainedStaleReasons: Record<string, "error" | "stale"> = {};
      for (const k of Object.keys(unsaved.patch)) {
        if (k === "status") continue;
        const val = (unsaved.patch as any)[k];
        if (val === undefined) continue;
        const isStaleField =
          unsaved.fieldReasons?.[k] === "stale" ||
          (!unsaved.fieldReasons && unsaved.reason === "stale");
        if (isStaleField) {
          (retainedStalePatch as any)[k] = val;
          retainedStaleVers[k] = unsaved.fieldVersions?.[k] || unsaved.editVersion;
          retainedStaleReasons[k] = "stale";
        } else {
          (retryablePatch as any)[k] = val;
        }
      }
      const retryKeys = Object.keys(retryablePatch);
      const staleKeys = Object.keys(retainedStalePatch);
      if (retryKeys.length === 0) {
        setStatusMessage({ type: "error", text: unsaved.errorText });
        return false;
      }
      if (staleKeys.length > 0) {
        retainedStalePatch.status = "DRAFT";
        unsavedDraftPatchRef.current[studentId] = {
          ...unsaved,
          patch: retainedStalePatch,
          fieldVersions: retainedStaleVers,
          fieldReasons: retainedStaleReasons,
          reason: "stale",
        };
      } else {
        delete unsavedDraftPatchRef.current[studentId];
      }
      retryablePatch.status = "DRAFT";
      const retryOk = await saveDraftToServer(
        studentId,
        retryablePatch,
        unsaved.preEditSnapshot,
        options
      );
      if (staleKeys.length > 0 || unsavedDraftPatchRef.current[studentId]) {
        setStatusMessage({ type: "error", text: unsaved.errorText });
        return false;
      }
      return retryOk;
    }
    return true;
  };

  const flushAllPendingDraftSaves = async (options?: {
    keepalive?: boolean;
  }): Promise<boolean> => {
    const pendingIds = Array.from(
      new Set([
        ...Object.keys(debouncedPayloadsRef.current),
        ...Object.keys(pendingSavePromisesRef.current),
        ...Object.keys(activeSavePromisesByStudentRef.current),
        ...Object.keys(unsavedDraftPatchRef.current),
      ])
    );
    if (pendingIds.length === 0) return true;
    const results = await Promise.all(
      pendingIds.map((id) => flushPendingDraftSave(id, options))
    );
    return results.every(Boolean);
  };

  useEffect(() => {
    try {
      if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
        const onBeforeUnload = (e?: any) => {
          const hasPending =
            Object.keys(debouncedPayloadsRef.current).length > 0 ||
            Object.keys(pendingSavePromisesRef.current).length > 0 ||
            Object.keys(activeSavePromisesByStudentRef.current).length > 0 ||
            Object.keys(unsavedDraftPatchRef.current).length > 0;
          if (hasPending) {
            void flushAllPendingDraftSaves({ keepalive: true });
            if (e && typeof e.preventDefault === "function") {
              e.preventDefault();
              e.returnValue = "";
            }
          }
        };
        window.addEventListener("beforeunload", onBeforeUnload);
        return () => {
          window.removeEventListener("beforeunload", onBeforeUnload);
        };
      }
    } catch {}
  }, [classId, selectedSessionId]);

  const scheduleDebouncedDraftSave = (
    studentId: string,
    patch: Partial<StudentItem>,
    preEditSnapshot?: StudentItem,
    debounceMs?: number
  ): Promise<boolean> => {
    const curVer = studentEditVersionRef.current[studentId] || 0;
    if (!studentFieldEditVersionRef.current[studentId]) {
      studentFieldEditVersionRef.current[studentId] = {};
    }
    if (!studentUnconfirmedBaseVerRef.current[studentId]) {
      studentUnconfirmedBaseVerRef.current[studentId] = {};
    }
    const curServerMeta = studentServerMetaRef.current[studentId];
    for (const k of Object.keys(patch)) {
      if (k !== "status" && (patch as any)[k] !== undefined) {
        if (studentUnconfirmedBaseVerRef.current[studentId][k] === undefined) {
          studentUnconfirmedBaseVerRef.current[studentId][k] =
            curServerMeta?.fields?.[k]?.ver ?? 0;
        }
        studentFieldEditVersionRef.current[studentId][k] = Math.max(
          studentFieldEditVersionRef.current[studentId][k] || 0,
          curVer
        );
      }
    }

    const effectiveDelay =
      typeof debounceMs === "number"
        ? debounceMs
        : typeof (globalThis as any).__MINDX_DEBOUNCE_MS__ === "number"
        ? Number((globalThis as any).__MINDX_DEBOUNCE_MS__)
        : typeof window !== "undefined"
        ? DRAFT_SAVE_DEBOUNCE_MS
        : 0;

    if (effectiveDelay <= 0) {
      const existingTimer = debouncedTimersRef.current[studentId];
      if (existingTimer !== undefined) {
        clearTimeout(existingTimer);
        delete debouncedTimersRef.current[studentId];
      }
      const prevPending = debouncedPayloadsRef.current[studentId];
      delete debouncedPayloadsRef.current[studentId];
      const mergedPatch = prevPending ? { ...prevPending.patch, ...patch } : patch;
      const mergedSnapshot = prevPending?.preEditSnapshot || preEditSnapshot;
      const prevResolvers = debouncedResolversRef.current[studentId] || [];
      delete debouncedResolversRef.current[studentId];
      return saveDraftToServer(studentId, mergedPatch, mergedSnapshot).then((ok) => {
        for (const resolve of prevResolvers) {
          try {
            resolve(ok);
          } catch {}
        }
        return ok;
      });
    }

    const existingTimer = debouncedTimersRef.current[studentId];
    if (existingTimer !== undefined) {
      clearTimeout(existingTimer);
    }

    const prevPending = debouncedPayloadsRef.current[studentId];
    debouncedPayloadsRef.current[studentId] = {
      patch: prevPending ? { ...prevPending.patch, ...patch } : { ...patch },
      preEditSnapshot: prevPending?.preEditSnapshot || preEditSnapshot,
    };

    const promise = new Promise<boolean>((resolve) => {
      const list = debouncedResolversRef.current[studentId] || [];
      list.push(resolve);
      debouncedResolversRef.current[studentId] = list;
    });

    syncPendingSavePromiseRef(studentId, promise);
    debouncedTimersRef.current[studentId] = setTimeout(() => {
      void flushPendingDraftSave(studentId);
    }, effectiveDelay);

    return promise;
  };

  // Handle Note Change with debounced auto-save (600ms + flush on blur/beforeunload)
  const handleNoteChange = (
    studentId: string,
    note: string,
    options?: { debounceMs?: number; immediate?: boolean }
  ) => {
    invalidateQuickFixProposal(studentId);
    studentEditVersionRef.current[studentId] = ++editSequenceRef.current;
    const existingUnsaved = unsavedDraftPatchRef.current[studentId];
    if (existingUnsaved) {
      const nextPatch = { ...existingUnsaved.patch };
      const nextFieldVers = { ...(existingUnsaved.fieldVersions || {}) };
      const nextFieldReasons = { ...(existingUnsaved.fieldReasons || {}) };
      delete nextPatch.teacherNote;
      delete nextFieldVers.teacherNote;
      delete nextFieldReasons.teacherNote;
      const remainingKeys = Object.keys(nextPatch).filter(
        (k) => k !== "status" && (nextPatch as any)[k] !== undefined
      );
      if (remainingKeys.length === 0) {
        delete unsavedDraftPatchRef.current[studentId];
      } else {
        const hasRemainingStale = remainingKeys.some((k) => nextFieldReasons[k] === "stale");
        unsavedDraftPatchRef.current[studentId] = {
          ...existingUnsaved,
          patch: nextPatch,
          fieldVersions: nextFieldVers,
          fieldReasons: nextFieldReasons,
          reason: hasRemainingStale ? "stale" : "error",
        };
      }
    }
    const target = studentsRef.current.find((s) => s.studentId === studentId);
    const preEditSnapshot = target
      ? { ...target, quickTags: Array.isArray(target.quickTags) ? [...target.quickTags] : [] }
      : undefined;
    const nextDraftStatus =
      target?.status === "APPROVED" || target?.status === "VERIFIED"
        ? "DRAFT"
        : target?.status || "DRAFT";

    setStudents((prev) =>
      prev.map((s) => {
        if (s.studentId !== studentId) return s;
        const demotedStatus =
          s.status === "APPROVED" || s.status === "VERIFIED" ? "DRAFT" : s.status;
        return {
          ...s,
          teacherNote: note,
          status: demotedStatus,
          contentHash: demotedStatus !== s.status ? undefined : s.contentHash,
        };
      })
    );
    void scheduleDebouncedDraftSave(
      studentId,
      {
        teacherNote: note,
        status: nextDraftStatus,
        ...(studentEditVersionRef.current[`__qt_pending__${studentId}`]
          ? { quickTags: Array.isArray(target?.quickTags) ? target.quickTags : [] }
          : target?.inheritedFromSession && target?.quickTags?.length
          ? { quickTags: target.quickTags }
          : {}),
      },
      preEditSnapshot,
      options?.immediate ? 0 : options?.debounceMs
    );
  };

  // Handle Attendance Change with instant auto-save and approval demotion
  const handleAttendanceChange = (
    studentId: string,
    explicitNextStatus?: StudentItem["attendanceStatus"]
  ) => {
    invalidateQuickFixProposal(studentId);
    studentEditVersionRef.current[studentId] = ++editSequenceRef.current;
    studentAttendanceVersionRef.current[studentId] =
      (studentAttendanceVersionRef.current[studentId] || 0) + 1;
    const target = studentsRef.current.find((s) => s.studentId === studentId);
    const preEditSnapshot = target
      ? { ...target, quickTags: Array.isArray(target.quickTags) ? [...target.quickTags] : [] }
      : undefined;
    const currentAtt = target?.attendanceStatus || "UNKNOWN";
    const isCurrentlyPresent = currentAtt === "PRESENT" || currentAtt === "LATE";
    const nextAttStatus: NonNullable<StudentItem["attendanceStatus"]> =
      explicitNextStatus ||
      (currentAtt === "UNKNOWN" ? "PRESENT" : isCurrentlyPresent ? "ABSENT" : "PRESENT");
    const nextDraftStatus =
      target?.status === "APPROVED" || target?.status === "VERIFIED"
        ? "DRAFT"
        : target?.status || "DRAFT";

    setStudents((prev) =>
      prev.map((s) => {
        if (s.studentId !== studentId) return s;
        const demotedStatus =
          s.status === "APPROVED" || s.status === "VERIFIED" ? "DRAFT" : s.status;
        return {
          ...s,
          attendanceStatus: nextAttStatus,
          status: demotedStatus,
          contentHash: demotedStatus !== s.status ? undefined : s.contentHash,
        };
      })
    );
    saveDraftToServer(
      studentId,
      {
        attendanceStatus: nextAttStatus,
        status: nextDraftStatus,
        ...(studentEditVersionRef.current[`__qt_pending__${studentId}`]
          ? { quickTags: Array.isArray(target?.quickTags) ? target.quickTags : [] }
          : target?.inheritedFromSession && target?.quickTags?.length
          ? { quickTags: target.quickTags }
          : {}),
      },
      preEditSnapshot
    );
  };

  // Handle text edit with debounced auto-save (600ms + flush on blur/beforeunload)
  const handleTextEdit = (
    studentId: string,
    field: "strengths" | "improvements" | "actionPlan" | "finalText",
    value: string,
    options?: { debounceMs?: number; immediate?: boolean }
  ) => {
    invalidateQuickFixProposal(studentId);
    studentEditVersionRef.current[studentId] = ++editSequenceRef.current;
    const existingUnsaved = unsavedDraftPatchRef.current[studentId];
    if (existingUnsaved) {
      const nextPatch = { ...existingUnsaved.patch };
      const nextFieldVers = { ...(existingUnsaved.fieldVersions || {}) };
      const nextFieldReasons = { ...(existingUnsaved.fieldReasons || {}) };
      for (const tf of ["strengths", "improvements", "actionPlan", "finalText"] as const) {
        if (nextFieldReasons[tf] === "stale") {
          delete (nextPatch as any)[tf];
          delete nextFieldVers[tf];
          delete nextFieldReasons[tf];
        }
      }
      const remainingKeys = Object.keys(nextPatch).filter(
        (k) => k !== "status" && (nextPatch as any)[k] !== undefined
      );
      if (remainingKeys.length === 0) {
        delete unsavedDraftPatchRef.current[studentId];
      } else {
        const hasRemainingStale = remainingKeys.some((k) => nextFieldReasons[k] === "stale");
        unsavedDraftPatchRef.current[studentId] = {
          ...existingUnsaved,
          patch: nextPatch,
          fieldVersions: nextFieldVers,
          fieldReasons: nextFieldReasons,
          reason: hasRemainingStale ? "stale" : "error",
        };
      }
    }
    const target = studentsRef.current.find((s) => s.studentId === studentId);
    if (!target) return;
    const preEditSnapshot: StudentItem = {
      ...target,
      quickTags: Array.isArray(target.quickTags) ? [...target.quickTags] : [],
    };
    const updated: StudentItem = { ...target, [field]: value };
    // Iron Rule 4: If previously approved or failed after approval, editing text demotes to DRAFT
    if (
      target.status === "APPROVED" ||
      target.status === "VERIFIED" ||
      target.status === "FAILED" ||
      (target.status === "INSUFFICIENT_INFO" && Boolean(value && value.trim()))
    ) {
      updated.status = "DRAFT";
      updated.contentHash = undefined;
    }
    setStudents((prev) => prev.map((s) => (s.studentId === studentId ? updated : s)));
    void scheduleDebouncedDraftSave(
      studentId,
      {
        strengths: updated.strengths,
        improvements: updated.improvements,
        actionPlan: updated.actionPlan,
        finalText: updated.finalText,
        status: updated.status,
      },
      preEditSnapshot,
      options?.immediate ? 0 : options?.debounceMs
    );
  };

  const saveDraftToServer = async (
    targetStudentId: string,
    patch: Partial<StudentItem>,
    preEditSnapshot?: StudentItem,
    options?: { keepalive?: boolean }
  ): Promise<boolean> => {
    const normalizedClassId = classId.trim().toUpperCase();
    const normalizedSessionId = selectedSessionId.trim();
    if (
      !normalizedClassId ||
      !normalizedSessionId ||
      activeClassIdRef.current !== normalizedClassId ||
      activeSessionIdRef.current !== normalizedSessionId
    ) {
      return false;
    }
    if (
      loadedScopeKeyRef.current &&
      loadedScopeKeyRef.current !== `${normalizedClassId}::${normalizedSessionId}`
    ) {
      return false;
    }
    const escapedClassId = normalizedClassId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const sessPrefixRe = new RegExp(`^${escapedClassId}(?:_SESS_|[^a-zA-Z0-9_-])`, "i");
    if (!sessPrefixRe.test(normalizedSessionId)) {
      return false;
    }
    const student = studentsRef.current.find((s) => s.studentId === targetStudentId);
    if (!student) return false;
    if (student.classId && student.classId.trim().toUpperCase() !== normalizedClassId) {
      return false;
    }
    if (student.sessionId && student.sessionId.trim() !== normalizedSessionId) {
      return false;
    }

    const snapshotBase = preEditSnapshot || student;
    const previousStudentSnapshot: StudentItem = {
      ...snapshotBase,
      quickTags: Array.isArray(snapshotBase.quickTags) ? [...snapshotBase.quickTags] : [],
    };

    const requestScopeKey = `${normalizedClassId}::${normalizedSessionId}`;
    const requestEditVersion = ++editSequenceRef.current;
    studentEditVersionRef.current[targetStudentId] = requestEditVersion;
    if (patch.quickTags !== undefined) {
      studentEditVersionRef.current[`__qt_pending__${targetStudentId}`] = requestEditVersion;
    }

    const isStaleSaveResponse = () =>
      activeClassIdRef.current !== normalizedClassId ||
      activeSessionIdRef.current !== normalizedSessionId ||
      (loadedScopeKeyRef.current !== "" && loadedScopeKeyRef.current !== requestScopeKey) ||
      (studentEditVersionRef.current[targetStudentId] || 0) !== requestEditVersion;

    const rawCandidateStatus = patch.status || student.status || "DRAFT";
    const safeDraftStatus: StudentItem["status"] =
      rawCandidateStatus === "APPROVED" || rawCandidateStatus === "VERIFIED"
        ? "DRAFT"
        : rawCandidateStatus;

    // Ensure local React state reflects the demoted DRAFT / WAITING_APPROVAL status and patched fields
    setStudents((prev) =>
      prev.map((s) => {
        if (s.studentId !== targetStudentId) return s;
        if (s.classId && s.classId.trim().toUpperCase() !== normalizedClassId) return s;
        if (s.sessionId && s.sessionId.trim() !== normalizedSessionId) return s;
        const wasApprovedOrVerified =
          s.status === "APPROVED" ||
          s.status === "VERIFIED" ||
          (patch.finalText !== undefined &&
            (s.status === "FAILED" ||
              (s.status === "INSUFFICIENT_INFO" && Boolean(patch.finalText.trim()))));
        const nextStatus: StudentItem["status"] =
          patch.status === "WAITING_APPROVAL"
            ? "WAITING_APPROVAL"
            : wasApprovedOrVerified
            ? "DRAFT"
            : patch.status
            ? safeDraftStatus
            : s.status;
        const shouldClearHash = wasApprovedOrVerified || patch.status === "WAITING_APPROVAL";
        return {
          ...s,
          ...(patch.attendanceStatus !== undefined
            ? { attendanceStatus: patch.attendanceStatus }
            : {}),
          ...(patch.quickTags !== undefined ? { quickTags: patch.quickTags } : {}),
          ...(patch.teacherNote !== undefined ? { teacherNote: patch.teacherNote } : {}),
          ...(patch.strengths !== undefined ? { strengths: patch.strengths } : {}),
          ...(patch.improvements !== undefined ? { improvements: patch.improvements } : {}),
          ...(patch.actionPlan !== undefined ? { actionPlan: patch.actionPlan } : {}),
          ...(patch.finalText !== undefined ? { finalText: patch.finalText } : {}),
          ...(patch.checkpointData !== undefined ? { checkpointData: patch.checkpointData } : {}),
          status: nextStatus,
          contentHash: shouldClearHash ? undefined : s.contentHash,
        };
      })
    );

    const payload: Record<string, any> = {
      classId: normalizedClassId,
      sessionId: normalizedSessionId,
      studentId: targetStudentId,
      status: safeDraftStatus,
    };
    if (patch.attendanceStatus !== undefined) {
      payload.attendanceStatus = patch.attendanceStatus;
    }
    if (patch.quickTags !== undefined) {
      payload.quickTags = patch.quickTags;
    }
    if (patch.teacherNote !== undefined) {
      payload.teacherNote = patch.teacherNote;
    }
    if (patch.strengths !== undefined) {
      payload.strengths = patch.strengths;
    }
    if (patch.improvements !== undefined) {
      payload.improvements = patch.improvements;
    }
    if (patch.actionPlan !== undefined) {
      payload.actionPlan = patch.actionPlan;
    }
    if (patch.finalText !== undefined) {
      payload.finalText = patch.finalText;
    } else if (patch.teacherNote !== undefined && student.finalText) {
      payload.finalText = student.finalText;
    }
    if (patch.checkpointData !== undefined) {
      payload.checkpointData = patch.checkpointData;
    }

    const serverMeta = studentServerMetaRef.current[targetStudentId];
    const baseRowVer = serverMeta?.rowVer ?? 0;
    const explicitFieldKeys = Object.keys(patch).filter(
      (k) => k !== "status" && (patch as any)[k] !== undefined
    );
    if (!studentFieldEditVersionRef.current[targetStudentId]) {
      studentFieldEditVersionRef.current[targetStudentId] = {};
    }
    if (!studentUnconfirmedBaseVerRef.current[targetStudentId]) {
      studentUnconfirmedBaseVerRef.current[targetStudentId] = {};
    }
    for (const k of explicitFieldKeys) {
      if (studentUnconfirmedBaseVerRef.current[targetStudentId][k] === undefined) {
        studentUnconfirmedBaseVerRef.current[targetStudentId][k] =
          serverMeta?.fields?.[k]?.ver ?? 0;
      }
      studentFieldEditVersionRef.current[targetStudentId][k] = Math.max(
        studentFieldEditVersionRef.current[targetStudentId][k] || 0,
        requestEditVersion
      );
    }
    const unconfirmedBaseMap = studentUnconfirmedBaseVerRef.current[targetStudentId] || {};
    const fbaseEntries = explicitFieldKeys.map((k) => {
      const baseVer =
        unconfirmedBaseMap[k] !== undefined
          ? unconfirmedBaseMap[k]
          : serverMeta?.fields?.[k]?.ver ?? 0;
      return `${k}:${baseVer}`;
    });

    const isTextOrNotePatch =
      patch.teacherNote !== undefined ||
      patch.finalText !== undefined ||
      patch.strengths !== undefined ||
      patch.improvements !== undefined ||
      patch.actionPlan !== undefined;

    const isScopeChanged = () =>
      activeClassIdRef.current !== normalizedClassId ||
      activeSessionIdRef.current !== normalizedSessionId ||
      (loadedScopeKeyRef.current !== "" && loadedScopeKeyRef.current !== requestScopeKey);

    const getUnconfirmedFields = (): string[] => {
      if (isScopeChanged()) return [];
      const confirmedMap = studentFieldConfirmedVersionRef.current[targetStudentId] || {};
      return explicitFieldKeys.filter((k) => (confirmedMap[k] || 0) < requestEditVersion);
    };

    const recordUnsavedFailure = (
      reason: "error" | "stale",
      errorText: string,
      failedFields: string[]
    ) => {
      if (failedFields.length === 0) return;
      const prevUnsaved = unsavedDraftPatchRef.current[targetStudentId];
      const nextPatch: Partial<StudentItem> = prevUnsaved ? { ...prevUnsaved.patch } : {};
      const nextFieldVersions: Record<string, number> = prevUnsaved?.fieldVersions
        ? { ...prevUnsaved.fieldVersions }
        : {};
      const nextFieldReasons: Record<string, "error" | "stale"> = prevUnsaved?.fieldReasons
        ? { ...prevUnsaved.fieldReasons }
        : {};
      const latestStu = studentsRef.current.find((s) => s.studentId === targetStudentId);
      const latestEditVerMap = studentFieldEditVersionRef.current[targetStudentId] || {};
      for (const k of failedFields) {
        const prevFieldVer = nextFieldVersions[k] || 0;
        if (requestEditVersion >= prevFieldVer) {
          const newestKnownVer = Math.max(requestEditVersion, latestEditVerMap[k] || 0);
          nextFieldVersions[k] = newestKnownVer;
          nextFieldReasons[k] = reason;
          const pendingDebouncedVal = (debouncedPayloadsRef.current[targetStudentId]?.patch as any)?.[
            k
          ];
          const latestVal =
            pendingDebouncedVal !== undefined
              ? pendingDebouncedVal
              : latestEditVerMap[k] && latestEditVerMap[k] > requestEditVersion && latestStu
              ? (latestStu as any)[k]
              : (patch as any)[k];
          (nextPatch as any)[k] = latestVal;
        }
      }
      nextPatch.status = "DRAFT";
      const remainingFieldKeys = Object.keys(nextPatch).filter(
        (k) => k !== "status" && (nextPatch as any)[k] !== undefined
      );
      const hasAnyStaleField = remainingFieldKeys.some(
        (k) => nextFieldReasons[k] === "stale"
      );
      unsavedDraftPatchRef.current[targetStudentId] = {
        patch: nextPatch,
        fieldVersions: nextFieldVersions,
        fieldReasons: nextFieldReasons,
        preEditSnapshot: prevUnsaved?.preEditSnapshot || previousStudentSnapshot,
        reason: hasAnyStaleField ? "stale" : reason,
        errorText:
          hasAnyStaleField && reason !== "stale" && prevUnsaved?.reason === "stale"
            ? prevUnsaved.errorText
            : errorText,
        editVersion: Math.max(prevUnsaved?.editVersion || 0, requestEditVersion),
      };
    };

    const runSaveRequest = async (): Promise<boolean> => {
      try {
        const serializedBody = JSON.stringify(payload);
        const useKeepalive = Boolean(options?.keepalive && serializedBody.length <= 60000);
        const res = await fetch(
          `/api/session-comments/save-draft?cid=${clientInstanceIdRef.current}&rev=${requestEditVersion}&base=${baseRowVer}&fbase=${encodeURIComponent(fbaseEntries.join(","))}&f=${encodeURIComponent(explicitFieldKeys.join(","))}`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "X-Client-Instance": clientInstanceIdRef.current,
              "X-Edit-Revision": String(requestEditVersion),
              "X-Base-Revision": String(baseRowVer),
              "X-Field-Base-Revisions": fbaseEntries.join(","),
              "X-Edited-Fields": explicitFieldKeys.join(","),
            },
            body: serializedBody,
            ...(useKeepalive ? { keepalive: true } : {}),
          }
        );
        const data = typeof res?.json === "function" ? await res.json().catch(() => null) : null;
        if (
          (typeof res?.status === "number" && res.status >= 400) ||
          res?.ok === false ||
          (data && data.success === false)
        ) {
          const unconfirmedFields = getUnconfirmedFields();
          if (unconfirmedFields.length > 0) {
            const errText = `Lỗi lưu nháp: ${data?.error || "Không thể lưu chỉnh sửa vào SQLite."}`;
            if (isTextOrNotePatch) {
              recordUnsavedFailure("error", errText, unconfirmedFields);
            } else if (!isStaleSaveResponse()) {
              setStudents((prev) =>
                prev.map((s) =>
                  s.studentId === targetStudentId &&
                  (!s.classId || s.classId.trim().toUpperCase() === normalizedClassId) &&
                  (!s.sessionId || s.sessionId.trim() === normalizedSessionId)
                    ? previousStudentSnapshot
                    : s
                )
              );
            }
            setStatusMessage({
              type: "error",
              text: errText,
            });
          }
          return false;
        }
        if (data?.versionMeta) {
          const prevMeta = studentServerMetaRef.current[targetStudentId];
          const curRowVer = prevMeta?.rowVer ?? 0;
          if ((data.versionMeta.rowVer ?? 0) >= curRowVer) {
            const mergedFields = {
              ...(prevMeta?.fields || {}),
              ...(data.versionMeta.fields || {}),
            };
            const existingUnsaved = unsavedDraftPatchRef.current[targetStudentId];
            const existingPending = debouncedPayloadsRef.current[targetStudentId];
            const editVerMap = studentFieldEditVersionRef.current[targetStudentId] || {};
            const confirmedVerMap = studentFieldConfirmedVersionRef.current[targetStudentId] || {};
            const unconfirmedFieldKeys = new Set<string>([
              ...Object.keys(existingUnsaved?.patch || {}),
              ...Object.keys(existingPending?.patch || {}),
              ...Object.keys(editVerMap).filter(
                (k) => (editVerMap[k] || 0) > (confirmedVerMap[k] || 0)
              ),
            ]);
            for (const k of unconfirmedFieldKeys) {
              if (
                k !== "status" &&
                !explicitFieldKeys.includes(k) &&
                existingUnsaved?.fieldReasons?.[k] !== "stale"
              ) {
                if (prevMeta?.fields?.[k]) {
                  mergedFields[k] = prevMeta.fields[k];
                } else {
                  delete mergedFields[k];
                }
              }
            }
            studentServerMetaRef.current[targetStudentId] = {
              rowVer: data.versionMeta.rowVer ?? curRowVer,
              fields: mergedFields,
            };
          }
        }
        const serverStaleList: string[] = Array.isArray(data?.staleFields)
          ? data.staleFields.map((f: any) => String(f))
          : data?.staleIgnored
          ? [...explicitFieldKeys]
          : [];
        const serverAcceptedList: string[] = Array.isArray(data?.acceptedFields)
          ? data.acceptedFields.map((f: any) => String(f))
          : [];
        const rejectedStaleKeys = explicitFieldKeys.filter((k) => {
          if (serverStaleList.includes(k)) return true;
          if (data?.staleIgnored) return true;
          if (serverAcceptedList.length > 0 && !serverAcceptedList.includes(k)) return true;
          const fieldMeta = data?.versionMeta?.fields?.[k];
          if (
            fieldMeta &&
            fieldMeta.cid &&
            clientInstanceIdRef.current &&
            fieldMeta.cid !== clientInstanceIdRef.current
          ) {
            return true;
          }
          return false;
        });
        const acceptedFieldKeys = explicitFieldKeys.filter(
          (k) => !rejectedStaleKeys.includes(k)
        );

        if (acceptedFieldKeys.length > 0) {
          if (!studentFieldConfirmedVersionRef.current[targetStudentId]) {
            studentFieldConfirmedVersionRef.current[targetStudentId] = {};
          }
          for (const k of acceptedFieldKeys) {
            studentFieldConfirmedVersionRef.current[targetStudentId][k] = Math.max(
              studentFieldConfirmedVersionRef.current[targetStudentId][k] || 0,
              requestEditVersion
            );
            if (
              (studentFieldEditVersionRef.current[targetStudentId]?.[k] || 0) <=
              requestEditVersion
            ) {
              delete studentUnconfirmedBaseVerRef.current[targetStudentId]?.[k];
            }
          }
          const existingUnsaved = unsavedDraftPatchRef.current[targetStudentId];
          if (existingUnsaved) {
            const nextUnsavedPatch: Partial<StudentItem> = { ...existingUnsaved.patch };
            const nextUnsavedFieldVers: Record<string, number> = {
              ...(existingUnsaved.fieldVersions || {}),
            };
            const nextUnsavedFieldReasons: Record<string, "error" | "stale"> = {
              ...(existingUnsaved.fieldReasons || {}),
            };
            for (const k of acceptedFieldKeys) {
              if ((nextUnsavedFieldVers[k] || 0) <= requestEditVersion) {
                delete (nextUnsavedPatch as any)[k];
                delete nextUnsavedFieldVers[k];
                delete nextUnsavedFieldReasons[k];
              }
            }
            const remainingKeys = Object.keys(nextUnsavedPatch).filter(
              (k) => k !== "status" && (nextUnsavedPatch as any)[k] !== undefined
            );
            if (remainingKeys.length === 0) {
              delete unsavedDraftPatchRef.current[targetStudentId];
            } else {
              const hasRemainingStale = remainingKeys.some(
                (k) => nextUnsavedFieldReasons[k] === "stale"
              );
              unsavedDraftPatchRef.current[targetStudentId] = {
                ...existingUnsaved,
                patch: nextUnsavedPatch,
                fieldVersions: nextUnsavedFieldVers,
                fieldReasons: nextUnsavedFieldReasons,
                reason: hasRemainingStale ? "stale" : "error",
              };
            }
          }
          if (
            acceptedFieldKeys.includes("quickTags") &&
            (studentEditVersionRef.current[`__qt_pending__${targetStudentId}`] || 0) <=
              requestEditVersion
          ) {
            delete studentEditVersionRef.current[`__qt_pending__${targetStudentId}`];
          }
        }

        if (rejectedStaleKeys.length > 0) {
          const confirmedMap = studentFieldConfirmedVersionRef.current[targetStudentId] || {};
          const unconfirmedStaleFields = isScopeChanged()
            ? []
            : rejectedStaleKeys.filter((k) => (confirmedMap[k] || 0) < requestEditVersion);
          if (unconfirmedStaleFields.length > 0) {
            for (const k of unconfirmedStaleFields) {
              delete studentUnconfirmedBaseVerRef.current[targetStudentId]?.[k];
            }
            let conflictMsg = `Xung đột phiên bản: Dữ liệu của học viên '${student.fullName}' đã được cập nhật ở tab hoặc phiên khác. Bản vừa nhập chưa được lưu và đang được giữ trên màn hình để so sánh.`;
            setStatusMessage({
              type: "error",
              text: conflictMsg,
            });
            try {
              const listRes = await fetch(
                `/api/session-comments/list?classId=${encodeURIComponent(normalizedClassId)}&sessionId=${encodeURIComponent(normalizedSessionId)}`
              );
              const listJson =
                typeof listRes?.json === "function" ? await listRes.json().catch(() => null) : null;
              const serverFb = Array.isArray(listJson?.data?.feedbacks)
                ? listJson.data.feedbacks.find((f: any) => f.studentId === targetStudentId)
                : null;
              if (serverFb && !isScopeChanged()) {
                if (serverFb.versionMetaJson) {
                  try {
                    const parsedMeta =
                      typeof serverFb.versionMetaJson === "string"
                        ? JSON.parse(serverFb.versionMetaJson)
                        : serverFb.versionMetaJson;
                    if (parsedMeta && typeof parsedMeta === "object") {
                      const prevMeta = studentServerMetaRef.current[targetStudentId];
                      const mergedFields = {
                        ...(prevMeta?.fields || {}),
                        ...(parsedMeta.fields || {}),
                      };
                      const existingUnsaved = unsavedDraftPatchRef.current[targetStudentId];
                      const existingPending = debouncedPayloadsRef.current[targetStudentId];
                      const editVerMap = studentFieldEditVersionRef.current[targetStudentId] || {};
                      const confirmedVerMap =
                        studentFieldConfirmedVersionRef.current[targetStudentId] || {};
                      const unconfirmedFieldKeys = new Set<string>([
                        ...Object.keys(existingUnsaved?.patch || {}),
                        ...Object.keys(existingPending?.patch || {}),
                        ...Object.keys(editVerMap).filter(
                          (k) => (editVerMap[k] || 0) > (confirmedVerMap[k] || 0)
                        ),
                      ]);
                      for (const k of unconfirmedFieldKeys) {
                        if (
                          k !== "status" &&
                          !explicitFieldKeys.includes(k) &&
                          existingUnsaved?.fieldReasons?.[k] !== "stale"
                        ) {
                          if (prevMeta?.fields?.[k]) {
                            mergedFields[k] = prevMeta.fields[k];
                          } else {
                            delete mergedFields[k];
                          }
                        }
                      }
                      studentServerMetaRef.current[targetStudentId] = {
                        rowVer: parsedMeta.rowVer ?? prevMeta?.rowVer ?? 0,
                        fields: mergedFields,
                      };
                    }
                  } catch {
                    // ignore
                  }
                }
                let parsedServerTags: string[] = [];
                if (serverFb.quickTagsJson) {
                  try {
                    const rawTags =
                      typeof serverFb.quickTagsJson === "string"
                        ? JSON.parse(serverFb.quickTagsJson)
                        : serverFb.quickTagsJson;
                    if (Array.isArray(rawTags)) {
                      parsedServerTags = rawTags.map((t) => String(t));
                    }
                  } catch {
                    // ignore
                  }
                }
                const serverVal =
                  unconfirmedStaleFields.includes("teacherNote")
                    ? serverFb.teacherNote || "(trống)"
                    : unconfirmedStaleFields.includes("quickTags")
                    ? parsedServerTags.length > 0
                      ? parsedServerTags.join(", ")
                      : "(trống)"
                    : unconfirmedStaleFields.includes("strengths")
                    ? serverFb.strengths || "(trống)"
                    : unconfirmedStaleFields.includes("improvements")
                    ? serverFb.improvements || "(trống)"
                    : unconfirmedStaleFields.includes("actionPlan")
                    ? serverFb.actionPlan || "(trống)"
                    : unconfirmedStaleFields.includes("finalText")
                    ? serverFb.finalText || "(trống)"
                    : unconfirmedStaleFields.includes("attendanceStatus")
                    ? serverFb.attendanceStatus || "(trống)"
                    : serverFb.teacherNote ||
                      (parsedServerTags.length > 0 ? parsedServerTags.join(", ") : "") ||
                      serverFb.finalText ||
                      serverFb.attendanceStatus ||
                      "(trống)";
                if (serverVal) {
                  conflictMsg = `Xung đột phiên bản: Dữ liệu của học viên '${student.fullName}' đã được cập nhật ở tab hoặc phiên khác (Bản đã lưu: "${serverVal}"). Bản vừa nhập chưa được lưu và đang được giữ trên màn hình để so sánh.`;
                  setStatusMessage({
                    type: "error",
                    text: conflictMsg,
                  });
                }
              }
            } catch {
              // ignore
            }
            recordUnsavedFailure("stale", conflictMsg, unconfirmedStaleFields);
          }
          return false;
        }
        return true;
      } catch (err: any) {
        console.error("Lỗi lưu nháp:", err);
        const unconfirmedFields = getUnconfirmedFields();
        if (unconfirmedFields.length > 0) {
          const errText = `Lỗi lưu nháp: ${err?.message || String(err)}`;
          if (isTextOrNotePatch) {
            recordUnsavedFailure("error", errText, unconfirmedFields);
          } else if (!isStaleSaveResponse()) {
            setStudents((prev) =>
              prev.map((s) =>
                s.studentId === targetStudentId &&
                (!s.classId || s.classId.trim().toUpperCase() === normalizedClassId) &&
                (!s.sessionId || s.sessionId.trim() === normalizedSessionId)
                  ? previousStudentSnapshot
                  : s
              )
            );
          }
          setStatusMessage({
            type: "error",
            text: errText,
          });
        }
        return false;
      }
    };

    const savePromise = runSaveRequest();
    if (!activeSavePromisesByStudentRef.current[targetStudentId]) {
      activeSavePromisesByStudentRef.current[targetStudentId] = new Set();
    }
    activeSavePromisesByStudentRef.current[targetStudentId].add(savePromise);
    syncPendingSavePromiseRef(targetStudentId);
    try {
      return await savePromise;
    } finally {
      activeSavePromisesByStudentRef.current[targetStudentId]?.delete(savePromise);
      if (activeSavePromisesByStudentRef.current[targetStudentId]?.size === 0) {
        delete activeSavePromisesByStudentRef.current[targetStudentId];
      }
      syncPendingSavePromiseRef(targetStudentId);
    }
  };

  const handleConfirmAllPresent = async (
    assignDefaultGoodTag = false,
    options?: { onlyUnknown?: boolean; silent?: boolean }
  ): Promise<boolean> => {
    const reqClassId = classId.trim().toUpperCase();
    const reqSessionId = selectedSessionId.trim();
    const reqScopeKey = `${reqClassId}::${reqSessionId}`;
    if (
      !reqClassId ||
      !reqSessionId ||
      activeClassIdRef.current !== reqClassId ||
      activeSessionIdRef.current !== reqSessionId
    ) {
      return false;
    }
    if (loadedScopeKeyRef.current && loadedScopeKeyRef.current !== reqScopeKey) {
      return false;
    }

    const activeStudents = studentsRef.current.filter(
      (s) =>
        s.isActive !== false &&
        (!s.classId || s.classId.trim().toUpperCase() === reqClassId) &&
        (!s.sessionId || s.sessionId.trim() === reqSessionId) &&
        (!options?.onlyUnknown || !s.attendanceStatus || s.attendanceStatus === "UNKNOWN")
    );
    if (activeStudents.length === 0) return true;
    invalidateQuickFixProposal();

    const defaultGoodLabel =
      quickTagTrack === "robotics" || detectTrackByClassCode(reqClassId) === "robotics"
        ? "🔧 Lắp ráp đúng mẫu"
        : "✅ Tiếp thu tốt";

    const initialAttendanceVersions = new Map<string, number>(
      activeStudents.map((s) => [s.studentId, studentAttendanceVersionRef.current[s.studentId] || 0])
    );

    interface PreparedBatchStudent {
      studentId: string;
      fullName: string;
      reqRev: number;
      shouldAddDefaultTag: boolean;
      previousAttendanceStatus: StudentItem["attendanceStatus"];
      previousQuickTags: string[];
      previousInheritedFromSession?: number;
      previousStatus: StudentItem["status"];
      previousContentHash?: string;
      payloadItem: Record<string, any>;
    }

    const preparedList: PreparedBatchStudent[] = [];
    let skippedConcurrentAttendanceCount = 0;

    for (const s of activeStudents) {
      if (
        (studentAttendanceVersionRef.current[s.studentId] || 0) !==
        initialAttendanceVersions.get(s.studentId)
      ) {
        skippedConcurrentAttendanceCount++;
        continue;
      }
      const curStu =
        studentsRef.current.find(
          (item) =>
            item.studentId === s.studentId &&
            (!item.classId || item.classId.trim().toUpperCase() === reqClassId) &&
            (!item.sessionId || item.sessionId.trim() === reqSessionId)
        ) || s;
      const hasPendingQuickTagsEdit = Boolean(
        studentEditVersionRef.current[`__qt_pending__${s.studentId}`]
      );
      const hasExistingOrInheritedTags = Boolean(
        curStu.quickTags && curStu.quickTags.length > 0
      );
      const shouldAddDefaultTag = Boolean(
        assignDefaultGoodTag && !hasExistingOrInheritedTags && !hasPendingQuickTagsEdit
      );
      const shouldPersistPendingOrInheritedTags = Boolean(
        hasPendingQuickTagsEdit || (hasExistingOrInheritedTags && curStu.inheritedFromSession)
      );
      const reqRev = ++editSequenceRef.current;
      studentEditVersionRef.current[s.studentId] = reqRev;
      const nextQuickTags = shouldAddDefaultTag
        ? [defaultGoodLabel]
        : shouldPersistPendingOrInheritedTags
        ? Array.isArray(curStu.quickTags)
          ? [...curStu.quickTags]
          : []
        : undefined;
      if (nextQuickTags !== undefined) {
        studentEditVersionRef.current[`__qt_pending__${s.studentId}`] = reqRev;
      }
      const rawCandidateStatus = curStu.status || "DRAFT";
      const safeDraftStatus: StudentItem["status"] =
        rawCandidateStatus === "APPROVED" || rawCandidateStatus === "VERIFIED"
          ? "DRAFT"
          : rawCandidateStatus;

      const serverMeta = studentServerMetaRef.current[s.studentId];
      const baseRowVer = serverMeta?.rowVer ?? 0;
      const explicitFields =
        nextQuickTags !== undefined ? ["attendanceStatus", "quickTags"] : ["attendanceStatus"];
      const fieldBaseMap: Record<string, number> = {};
      for (const f of explicitFields) {
        fieldBaseMap[f] = serverMeta?.fields?.[f]?.ver ?? 0;
      }

      preparedList.push({
        studentId: s.studentId,
        fullName: curStu.fullName || s.studentId,
        reqRev,
        shouldAddDefaultTag,
        previousAttendanceStatus: curStu.attendanceStatus,
        previousQuickTags: Array.isArray(curStu.quickTags) ? [...curStu.quickTags] : [],
        previousInheritedFromSession: curStu.inheritedFromSession,
        previousStatus: curStu.status,
        previousContentHash: curStu.contentHash,
        payloadItem: {
          classId: reqClassId,
          sessionId: reqSessionId,
          studentId: s.studentId,
          attendanceStatus: "PRESENT",
          status: safeDraftStatus,
          ...(nextQuickTags !== undefined ? { quickTags: nextQuickTags } : {}),
          clientInstanceId: clientInstanceIdRef.current,
          clientRevision: reqRev,
          baseRowVer,
          fieldBaseMap,
          explicitFields,
        },
      });
    }

    if (preparedList.length === 0) {
      return true;
    }

    const preparedById = new Map<string, PreparedBatchStudent>(
      preparedList.map((p) => [p.studentId, p])
    );

    setStudents((prev) =>
      prev.map((s) => {
        const prep = preparedById.get(s.studentId);
        if (!prep) return s;
        if (s.classId && s.classId.trim().toUpperCase() !== reqClassId) return s;
        if (s.sessionId && s.sessionId.trim() !== reqSessionId) return s;
        const wasApprovedOrVerified = s.status === "APPROVED" || s.status === "VERIFIED";
        return {
          ...s,
          attendanceStatus: "PRESENT",
          ...(prep.payloadItem.quickTags !== undefined
            ? { quickTags: prep.payloadItem.quickTags }
            : {}),
          ...(prep.shouldAddDefaultTag
            ? { isAutoDefaultTag: true, quickTagsConfirmedToday: false }
            : {}),
          status: wasApprovedOrVerified ? "DRAFT" : s.status || "DRAFT",
          contentHash: wasApprovedOrVerified ? undefined : s.contentHash,
        };
      })
    );

    const firstPrep = preparedList[0];
    const firstServerMeta = studentServerMetaRef.current[firstPrep.studentId];
    const firstBaseVer = firstServerMeta?.rowVer ?? 0;
    const firstExplicitFields: string[] = firstPrep.payloadItem.explicitFields || ["attendanceStatus"];
    const firstFbaseEntries = firstExplicitFields.map(
      (k) => `${k}:${firstServerMeta?.fields?.[k]?.ver ?? 0}`
    );

    const batchItems = preparedList.map((p) => p.payloadItem);
    const batchPayload: Record<string, any> = {
      classId: reqClassId,
      sessionId: reqSessionId,
      studentId: firstPrep.studentId,
      attendanceStatus: "PRESENT",
      status: firstPrep.payloadItem.status || "DRAFT",
      ...(firstPrep.payloadItem.quickTags !== undefined
        ? { quickTags: firstPrep.payloadItem.quickTags }
        : {}),
      items: batchItems,
    };

    let successCount = skippedConcurrentAttendanceCount;
    let taggedCount = 0;
    let failCount = 0;
    const failedIds = new Set<string>();
    const failedVersions = new Map<string, number>();
    const failedNames: string[] = [];

    const runBatchSave = async (): Promise<boolean> => {
      try {
        const res = await fetch(
          `/api/session-comments/save-draft?cid=${clientInstanceIdRef.current}&rev=${firstPrep.reqRev}&base=${firstBaseVer}&fbase=${encodeURIComponent(firstFbaseEntries.join(","))}&f=${encodeURIComponent(firstExplicitFields.join(","))}`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "X-Client-Instance": clientInstanceIdRef.current,
              "X-Edit-Revision": String(firstPrep.reqRev),
              "X-Base-Revision": String(firstBaseVer),
              "X-Field-Base-Revisions": firstFbaseEntries.join(","),
              "X-Edited-Fields": firstExplicitFields.join(","),
            },
            body: JSON.stringify(batchPayload),
          }
        );
        const data = typeof res?.json === "function" ? await res.json().catch(() => null) : null;

        if (Array.isArray(data?.results) && data.results.length > 0) {
          const resultByStudent = new Map<string, any>(
            data.results.map((r: any) => [String(r?.studentId || ""), r])
          );
          for (const prep of preparedList) {
            const itemRes = resultByStudent.get(prep.studentId);
            if (itemRes?.versionMeta) {
              const curRowVer = studentServerMetaRef.current[prep.studentId]?.rowVer ?? 0;
              if ((itemRes.versionMeta.rowVer ?? 0) >= curRowVer) {
                studentServerMetaRef.current[prep.studentId] = itemRes.versionMeta;
              }
            }
            if (itemRes && itemRes.success && !itemRes.staleIgnored) {
              successCount++;
              if (prep.shouldAddDefaultTag) {
                taggedCount++;
              }
              if (
                prep.payloadItem.quickTags !== undefined &&
                (studentEditVersionRef.current[`__qt_pending__${prep.studentId}`] || 0) <=
                  prep.reqRev
              ) {
                delete studentEditVersionRef.current[`__qt_pending__${prep.studentId}`];
              }
            } else {
              failCount++;
              failedIds.add(prep.studentId);
              failedVersions.set(prep.studentId, prep.reqRev);
              failedNames.push(prep.fullName);
            }
          }
        } else {
          const requestFailed =
            (typeof res?.status === "number" && res.status >= 400) ||
            res?.ok === false ||
            (data && data.success === false) ||
            Boolean(data?.staleIgnored);

          if (!requestFailed) {
            if (data?.versionMeta && preparedList.length === 1) {
              studentServerMetaRef.current[firstPrep.studentId] = data.versionMeta;
            }
            for (const prep of preparedList) {
              successCount++;
              if (prep.shouldAddDefaultTag) {
                taggedCount++;
              }
              if (
                prep.payloadItem.quickTags !== undefined &&
                (studentEditVersionRef.current[`__qt_pending__${prep.studentId}`] || 0) <=
                  prep.reqRev
              ) {
                delete studentEditVersionRef.current[`__qt_pending__${prep.studentId}`];
              }
            }
          } else {
            for (const prep of preparedList) {
              failCount++;
              failedIds.add(prep.studentId);
              failedVersions.set(prep.studentId, prep.reqRev);
              failedNames.push(prep.fullName);
            }
          }
        }
        return failCount === 0;
      } catch {
        for (const prep of preparedList) {
          failCount++;
          failedIds.add(prep.studentId);
          failedVersions.set(prep.studentId, prep.reqRev);
          failedNames.push(prep.fullName);
        }
        return false;
      }
    };

    const batchPromise = runBatchSave();
    for (const prep of preparedList) {
      pendingSavePromisesRef.current[prep.studentId] = batchPromise;
    }
    try {
      await batchPromise;
    } finally {
      for (const prep of preparedList) {
        if (pendingSavePromisesRef.current[prep.studentId] === batchPromise) {
          delete pendingSavePromisesRef.current[prep.studentId];
        }
      }
    }

    if (
      activeClassIdRef.current !== reqClassId ||
      activeSessionIdRef.current !== reqSessionId ||
      (loadedScopeKeyRef.current !== "" && loadedScopeKeyRef.current !== reqScopeKey)
    ) {
      return false;
    }

    if (failCount === 0) {
      setPendingUnknownConfirmCount(0);
      if (!options?.silent) {
        setStatusMessage({
          type: "success",
          text: assignDefaultGoodTag
            ? `Đã điểm danh 'Có mặt' (${successCount} học viên) và gắn thẻ mặc định "${defaultGoodLabel}" cho ${taggedCount} bạn chưa chọn thẻ! Thầy chỉ cần chỉnh lại vài bạn nổi bật hoặc cần lưu ý.`
            : `Đã xác nhận điểm danh 'Có mặt' cho toàn bộ ${successCount} học viên đang học.`,
        });
      }
      return true;
    }

    // Roll back failed items whose edit version has not changed since the batch request
    setStudents((prev) =>
      prev.map((s) => {
        if (!failedIds.has(s.studentId)) return s;
        if (s.classId && s.classId.trim().toUpperCase() !== reqClassId) return s;
        if (s.sessionId && s.sessionId.trim() !== reqSessionId) return s;
        if ((studentEditVersionRef.current[s.studentId] || 0) !== failedVersions.get(s.studentId)) {
          return s;
        }
        const prep = preparedById.get(s.studentId);
        if (!prep) return s;
        return {
          ...s,
          attendanceStatus: prep.previousAttendanceStatus,
          quickTags: prep.previousQuickTags,
          inheritedFromSession: prep.previousInheritedFromSession,
          status: prep.previousStatus,
          contentHash: prep.previousContentHash,
        };
      })
    );

    // Reconcile failed rows with server feedback truth if available without wiping rows or clobbering newer edits
    try {
      const res = await fetch(
        `/api/session-comments/list?classId=${encodeURIComponent(reqClassId)}&sessionId=${encodeURIComponent(reqSessionId)}`
      );
      const json = typeof res?.json === "function" ? await res.json().catch(() => null) : null;
      if (
        activeClassIdRef.current === reqClassId &&
        activeSessionIdRef.current === reqSessionId &&
        (loadedScopeKeyRef.current === "" || loadedScopeKeyRef.current === reqScopeKey) &&
        json?.success &&
        Array.isArray(json?.data?.feedbacks)
      ) {
        const fbMap = new Map<string, any>(
          json.data.feedbacks.map((f: any) => [f.studentId, f])
        );
        setStudents((prev) =>
          prev.map((s) => {
            if (!failedIds.has(s.studentId)) return s;
            if (s.classId && s.classId.trim().toUpperCase() !== reqClassId) return s;
            if (s.sessionId && s.sessionId.trim() !== reqSessionId) return s;
            if ((studentEditVersionRef.current[s.studentId] || 0) !== failedVersions.get(s.studentId)) {
              return s;
            }
            const fb = fbMap.get(s.studentId);
            if (!fb) return s;
            let serverTags = s.quickTags;
            if (fb.quickTagsJson) {
              try {
                const parsed = JSON.parse(fb.quickTagsJson);
                if (Array.isArray(parsed)) serverTags = parsed;
              } catch {}
            }
            return {
              ...s,
              attendanceStatus: fb.attendanceStatus || "UNKNOWN",
              quickTags: serverTags,
              contentHash: fb.contentHash || undefined,
              status: fb.status || "DRAFT",
              verifiedAt: fb.verifiedAt,
            };
          })
        );
      }
    } catch {}

    if (
      activeClassIdRef.current === reqClassId &&
      activeSessionIdRef.current === reqSessionId &&
      (loadedScopeKeyRef.current === "" || loadedScopeKeyRef.current === reqScopeKey)
    ) {
      setStatusMessage({
        type: "error",
        text: `Lỗi xác nhận điểm danh hàng loạt: thành công ${successCount}/${activeStudents.length}, thất bại ${failCount} học viên (${failedNames.join(", ")}).`,
      });
    }
    return false;
  };

  // AI Generate Batch Comments (with safe Classroom Manager auto-ingest, UNKNOWN attendance prompt & read-only Checkpoint guard)
  const handleGenerateAi = async (options?: { confirmUnknownAsPresent?: boolean }) => {
    if (isApplyingClassroomLogs || isSyncingCheckpoint || isGeneratingAi) {
      return;
    }

    const flushedOk = await flushAllPendingDraftSaves();
    if (!flushedOk) return;

    const reqClassId = classId.trim().toUpperCase();
    const reqClassCode = (classCode || reqClassId).trim().toUpperCase();
    const reqSessionId = selectedSessionId.trim();
    if (
      (reqClassId && activeClassIdRef.current && activeClassIdRef.current !== reqClassId) ||
      (reqSessionId && activeSessionIdRef.current && activeSessionIdRef.current !== reqSessionId)
    ) {
      return;
    }

    const reqSessObj = sessions.find((s) => s.sessionId === reqSessionId);
    const reqSessNum =
      reqSessObj?.sessionNumber ||
      parseInt(reqSessionId.match(/(\d+)(?!.*\d)/)?.[1] || "1", 10);

    // Step 2: Safely auto-ingest pending Classroom Manager logs BEFORE checking UNKNOWN attendance
    let autoAppliedClassroomSummary = "";
    if (pendingClassroomLogsCount > 0 && reqClassCode && reqSessionId && reqSessNum > 0) {
      setIsApplyingClassroomLogs(true);
      setStatusMessage({
        type: "info",
        text: `Đang tự nạp ${pendingClassroomLogsCount} nhật ký Quản lý Giờ học (Buổi ${reqSessNum}) trước khi AI soạn nhận xét...`,
      });
      try {
        const applyRes = await fetch("/api/classroom-manager/apply-to-comments", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            classId: reqClassCode,
            sessionNumber: reqSessNum,
            onlyPending: true,
            preserveManualEdits: true,
          }),
        });
        const applyJson = await applyRes.json().catch(() => null);
        if (
          (reqClassId && activeClassIdRef.current !== reqClassId) ||
          activeSessionIdRef.current !== reqSessionId
        ) {
          return;
        }
        const applyHttpOk = applyRes && typeof applyRes.ok === "boolean" ? applyRes.ok : true;
        if (!applyHttpOk || !applyJson || typeof applyJson !== "object" || !applyJson.success) {
          setStatusMessage({
            type: "error",
            text: `Không thể tự nạp Nhật ký Giờ học trước khi soạn AI: ${
              applyJson?.error || `HTTP ${applyRes?.status ?? "lỗi"}`
            }`,
          });
          return;
        }

        const reloaded = await loadClassData(reqClassId || reqClassCode, reqSessionId, {
          preserveLocalUnsavedEdits: true,
        });
        if (
          !reloaded ||
          (reqClassId && activeClassIdRef.current !== reqClassId) ||
          activeSessionIdRef.current !== reqSessionId
        ) {
          if (
            (!reqClassId || activeClassIdRef.current === reqClassId) &&
            activeSessionIdRef.current === reqSessionId
          ) {
            setStatusMessage({
              type: "error",
              text: "Đã nạp Nhật ký Giờ học nhưng tải lại danh sách nhận xét thất bại. Đã dừng gọi AI để tránh dùng dữ liệu cũ — vui lòng thử lại.",
            });
          }
          return;
        }

        const appliedCount = Number(applyJson.appliedCount || 0);
        const skippedLocked = Number(
          applyJson.skippedLockedCount ?? applyJson.skippedVerifiedCount ?? 0
        );
        const mergedManual = Number(applyJson.mergedManualCount || 0);
        const summaryParts: string[] = [];
        if (appliedCount > 0) summaryParts.push(`tự nạp ${appliedCount} nhật ký Giờ học`);
        if (mergedManual > 0) summaryParts.push(`gộp giữ chỉnh sửa tay ${mergedManual} bạn`);
        if (skippedLocked > 0) summaryParts.push(`giữ nguyên ${skippedLocked} bạn đã duyệt/lưu LMS`);
        if (summaryParts.length > 0) {
          autoAppliedClassroomSummary = ` (${summaryParts.join(", ")})`;
        }
      } catch (err: any) {
        if (
          (!reqClassId || activeClassIdRef.current === reqClassId) &&
          activeSessionIdRef.current === reqSessionId
        ) {
          setStatusMessage({
            type: "error",
            text: `Lỗi tự nạp Nhật ký Giờ học trước khi soạn AI: ${err?.message || String(err)}`,
          });
        }
        return;
      } finally {
        setIsApplyingClassroomLogs(false);
      }
    }

    // Step 3: Existing UNKNOWN attendance confirm prompt
    const activeInClass = studentsRef.current.filter(
      (s) =>
        s.isActive !== false &&
        (!s.classId || s.classId.trim().toUpperCase() === reqClassId) &&
        (!s.sessionId || s.sessionId.trim() === reqSessionId)
    );
    const unknownStudents = activeInClass.filter(
      (s) => !s.attendanceStatus || s.attendanceStatus === "UNKNOWN"
    );

    if (unknownStudents.length > 0) {
      const promptMsg = `Coi ${unknownStudents.length} bạn chưa điểm danh là Có mặt (giữ nguyên các bạn Nghỉ học)?`;
      let shouldMarkUnknownPresent: boolean | null = null;
      if (typeof options?.confirmUnknownAsPresent === "boolean") {
        shouldMarkUnknownPresent = options.confirmUnknownAsPresent;
      } else if (typeof window !== "undefined" && typeof window.confirm === "function") {
        shouldMarkUnknownPresent = Boolean(window.confirm(promptMsg));
      } else if (typeof (globalThis as any).confirm === "function") {
        shouldMarkUnknownPresent = Boolean((globalThis as any).confirm(promptMsg));
      }

      if (shouldMarkUnknownPresent === true) {
        setPendingUnknownConfirmCount(0);
        const ok = await handleConfirmAllPresent(true, { onlyUnknown: true, silent: true });
        if (
          !ok ||
          (reqClassId && activeClassIdRef.current !== reqClassId) ||
          activeSessionIdRef.current !== reqSessionId
        ) {
          return;
        }
      } else if (shouldMarkUnknownPresent === false) {
        setPendingUnknownConfirmCount(unknownStudents.length);
      } else {
        setPendingUnknownConfirmCount(unknownStudents.length);
      }
    } else {
      setPendingUnknownConfirmCount(0);
    }

    let eligibleStudents = studentsRef.current.filter(
      (s) =>
        s.isActive !== false &&
        (!s.classId || s.classId.trim().toUpperCase() === reqClassId) &&
        (!s.sessionId || s.sessionId.trim() === reqSessionId) &&
        (s.attendanceStatus === "PRESENT" || s.attendanceStatus === "LATE")
    );

    if (eligibleStudents.length === 0) {
      setStatusMessage({
        type: "error",
        text:
          unknownStudents.length > 0
            ? `Còn ${unknownStudents.length} bạn chưa điểm danh. Vui lòng xác nhận 'Coi ${unknownStudents.length} bạn chưa điểm danh là Có mặt' hoặc bấm '⚡ Điểm danh cả lớp Có mặt' trước khi gọi AI soạn nhận xét.`
            : "Chưa có học viên nào được xác nhận 'Có mặt'. Vui lòng điểm danh từng học viên hoặc bấm '⚡ Điểm danh cả lớp Có mặt' trước khi gọi AI soạn nhận xét.",
      });
      return;
    }

    // Step 4: Safe Checkpoint read-only completeness check (0 is VALID; null/undefined is missing; LEGO skips LT/TH)
    const effectiveCpForReq =
      reqClassCode && reqSessNum >= 1 && reqSessNum < 14
        ? Boolean(
            typeof sharedIsCheckpointSession === "function"
              ? sharedIsCheckpointSession(reqClassCode, reqSessNum, syllabusList)
              : isCurrentSessionCheckpoint
          )
        : false;
    const effectiveRoboticsForReq = isRoboticsClassCodeSafe(reqClassCode);
    const effectiveLegoForReq = Boolean(
      checkpointStageInfo?.isLego ??
        (effectiveCpForReq && isLegoRoboticsClassCodeSafe(reqClassCode))
    );

    if (effectiveCpForReq && !effectiveLegoForReq) {
      const hasValidCpScore = (score: unknown): boolean =>
        typeof score === "number" && Number.isFinite(score);
      const collectMissingCp = (list: StudentItem[]) => {
        const missing: Array<{
          studentId: string;
          fullName: string;
          missingParts: string[];
          hasUngradedPractice: boolean;
        }> = [];
        for (const s of list) {
          const cp = s.checkpointData;
          const hasTheory = hasValidCpScore(cp?.theoryScore);
          const hasPractice = hasValidCpScore(cp?.practiceScore);
          const ungradedPractice = Boolean(cp?.hasUngradedPractice && !cp?.userEditedPractice);
          const parts: string[] = [];
          if (!hasTheory) parts.push("LT");
          if (!hasPractice || ungradedPractice) parts.push("TH");
          if (parts.length > 0) {
            missing.push({
              studentId: s.studentId,
              fullName: s.fullName || s.studentId,
              missingParts: parts,
              hasUngradedPractice: ungradedPractice,
            });
          }
        }
        return missing;
      };

      const sessionRosterNow = studentsRef.current.filter(
        (s) =>
          s.isActive !== false &&
          (!s.classId || s.classId.trim().toUpperCase() === reqClassId) &&
          (!s.sessionId || s.sessionId.trim() === reqSessionId)
      );
      const hasAnyLockedInSession = sessionRosterNow.some(
        (s) => s.status === "APPROVED" || s.status === "VERIFIED" || s.status === "SAVING"
      );
      const eligibleNonLocked = eligibleStudents.filter(
        (s) => s.status !== "APPROVED" && s.status !== "VERIFIED" && s.status !== "SAVING"
      );
      const missingBefore = collectMissingCp(eligibleNonLocked);

      if (missingBefore.length > 0) {
        const missingSummary = missingBefore
          .map((m) => `${m.fullName} (thiếu ${m.missingParts.join("/")})`)
          .join(", ");

        if (effectiveRoboticsForReq) {
          setStatusMessage({
            type: "error",
            text: `Chưa đủ điểm Checkpoint Robotics (Buổi ${reqSessNum}) cho ${missingBefore.length} học viên: ${missingSummary}. Vui lòng nhập điểm Lý thuyết (LT) và Thực hành (TH) trực tiếp trên bảng trước khi bấm AI Soạn Nhận Xét (điểm 0 hợp lệ nếu nhập rõ 0).`,
          });
          return;
        }

        if (hasAnyLockedInSession) {
          setStatusMessage({
            type: "error",
            text: `Chưa đủ điểm Checkpoint (Buổi ${reqSessNum}) cho ${missingBefore.length} học viên: ${missingSummary}. Do buổi học đã có học viên ở trạng thái Đã duyệt / Đã lưu LMS, Bot không tự đồng bộ Checkpoint — vui lòng bấm '📥 Đọc điểm KT & Tính [ĐNL]' hoặc nhập/chấm đủ điểm rồi thử lại.`,
          });
          return;
        }

        // Coding Checkpoint with 0 locked rows in session: strictly read-only auto-check (0 DB writes to session_feedbacks)
        setIsSyncingCheckpoint(true);
        setStatusMessage({
          type: "info",
          text: `Đang tự kiểm tra điểm Checkpoint (Buổi ${reqSessNum}) chỉ-đọc từ LMS trước khi AI soạn nhận xét...`,
        });
        try {
          const cpRes = await fetch("/api/session-comments/checkpoint-sync", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              classCode: reqClassCode,
              sessionId: reqSessionId,
              syncFromLms: true,
              forceRecalculate: false,
              readOnly: true,
            }),
          });
          const cpData = await cpRes.json().catch(() => null);
          if (
            (reqClassId && activeClassIdRef.current !== reqClassId) ||
            activeSessionIdRef.current !== reqSessionId
          ) {
            return;
          }
          const cpHttpOk = cpRes && typeof cpRes.ok === "boolean" ? cpRes.ok : true;
          if (!cpHttpOk || !cpData || typeof cpData !== "object" || !cpData.success) {
            setStatusMessage({
              type: "error",
              text: `Không thể kiểm tra điểm Checkpoint từ LMS trước khi gọi AI: ${
                cpData?.error || `HTTP ${cpRes?.status ?? "lỗi"}`
              }`,
            });
            return;
          }

          const lockedDriftStudents: Array<{
            studentId?: string;
            fullName?: string;
            status?: string;
            storedTheoryScore?: number | null;
            storedPracticeScore?: number | null;
            freshTheoryScore?: number | null;
            freshPracticeScore?: number | null;
          }> = Array.isArray(cpData.lockedScoreDriftStudents)
            ? cpData.lockedScoreDriftStudents
            : [];

          const reloadedAfterCp = await loadClassData(reqClassId || reqClassCode, reqSessionId, {
            preserveLocalUnsavedEdits: true,
          });
          if (
            !reloadedAfterCp ||
            (reqClassId && activeClassIdRef.current !== reqClassId) ||
            activeSessionIdRef.current !== reqSessionId
          ) {
            if (
              (!reqClassId || activeClassIdRef.current === reqClassId) &&
              activeSessionIdRef.current === reqSessionId
            ) {
              setStatusMessage({
                type: "error",
                text: "Đã kiểm tra điểm Checkpoint từ LMS nhưng tải lại danh sách thất bại. Đã dừng gọi AI — vui lòng thử lại.",
              });
            }
            return;
          }

          if (lockedDriftStudents.length > 0) {
            const driftNames = lockedDriftStudents
              .map((d) => {
                const label = d.fullName || d.studentId || "Học viên";
                const oldLt = d.storedTheoryScore ?? "-";
                const oldTh = d.storedPracticeScore ?? "-";
                const newLt = d.freshTheoryScore ?? "-";
                const newTh = d.freshPracticeScore ?? "-";
                return `${label} (${oldLt}/${oldTh} → ${newLt}/${newTh})`;
              })
              .join(", ");
            setStatusMessage({
              type: "error",
              text: `Phát hiện điểm Checkpoint trên LMS đã thay đổi cho ${lockedDriftStudents.length} học viên Đã duyệt / Đã lưu LMS (${driftNames}). Bot giữ nguyên trạng thái đã khóa và tạm dừng gọi AI — vui lòng xem lại hoặc bấm '📥 Đọc điểm KT & Tính [ĐNL]' để cập nhật chủ động.`,
            });
            return;
          }

          const readOnlyByStudent: Record<string, CheckpointStudentData> =
            cpData?.byStudent &&
            typeof cpData.byStudent === "object" &&
            !Array.isArray(cpData.byStudent)
              ? (cpData.byStudent as Record<string, CheckpointStudentData>)
              : {};

          const refreshedEligible = studentsRef.current
            .filter(
              (s) =>
                s.isActive !== false &&
                (!s.classId || s.classId.trim().toUpperCase() === reqClassId) &&
                (!s.sessionId || s.sessionId.trim() === reqSessionId) &&
                (s.attendanceStatus === "PRESENT" || s.attendanceStatus === "LATE")
            )
            .map((s) => {
              const isLockedRow =
                s.status === "APPROVED" || s.status === "VERIFIED" || s.status === "SAVING";
              const freshRoCp = !isLockedRow ? readOnlyByStudent[s.studentId] : undefined;
              if (!freshRoCp) return s;
              const mergedRoCp = safeMergeCpDataUi(freshRoCp, s.checkpointData || null) || freshRoCp;
              return {
                ...s,
                checkpointData: {
                  ...mergedRoCp,
                  hasUngradedPractice: Boolean(freshRoCp.hasUngradedPractice),
                },
              };
            });
          const refreshedNonLocked = refreshedEligible.filter(
            (s) => s.status !== "APPROVED" && s.status !== "VERIFIED" && s.status !== "SAVING"
          );
          const missingAfter = collectMissingCp(refreshedNonLocked);
          const ungradedFromSync: string[] = Array.isArray(cpData.ungradedPracticeStudents)
            ? cpData.ungradedPracticeStudents.filter(
                (name: unknown) => typeof name === "string" && name.trim().length > 0
              )
            : [];
          const scrapeWarn =
            typeof cpData.scoreScrapeWarning === "string" && cpData.scoreScrapeWarning.trim()
              ? cpData.scoreScrapeWarning.trim()
              : "";

          if (scrapeWarn || ungradedFromSync.length > 0 || missingAfter.length > 0) {
            const warnParts: string[] = [];
            if (scrapeWarn) {
              warnParts.push(`Cảnh báo đọc mục Chấm bài LMS: ${scrapeWarn}`);
            }
            if (ungradedFromSync.length > 0) {
              warnParts.push(
                `Còn ${ungradedFromSync.length} học viên chưa chấm bài Thực hành trên LMS (${ungradedFromSync.join(", ")})`
              );
            }
            if (missingAfter.length > 0) {
              const afterSummary = missingAfter
                .map((m) => `${m.fullName} (thiếu ${m.missingParts.join("/")})`)
                .join(", ");
              warnParts.push(`Còn thiếu điểm Checkpoint: ${afterSummary}`);
            }
            setStatusMessage({
              type: "error",
              text: `Đã dừng AI Soạn Nhận Xét (Buổi ${reqSessNum}) vì chưa đủ điểm Checkpoint chuẩn: ${warnParts.join(". ")}. Vui lòng chấm/đồng bộ đủ điểm rồi bấm lại.`,
            });
            return;
          }

          if (Object.keys(readOnlyByStudent).length > 0) {
            const freshById = new Map(
              refreshedNonLocked
                .filter((s) => Boolean(s.checkpointData))
                .map((s) => [s.studentId, s.checkpointData!])
            );
            if (freshById.size > 0) {
              setStudents((prev) =>
                prev.map((s) => {
                  const cp = freshById.get(s.studentId);
                  if (
                    !cp ||
                    s.status === "APPROVED" ||
                    s.status === "VERIFIED" ||
                    s.status === "SAVING"
                  ) {
                    return s;
                  }
                  return { ...s, checkpointData: cp };
                })
              );
            }
          }

          eligibleStudents = refreshedEligible;
          if (eligibleStudents.length === 0) {
            return;
          }
        } catch (err: any) {
          if (
            (!reqClassId || activeClassIdRef.current === reqClassId) &&
            activeSessionIdRef.current === reqSessionId
          ) {
            setStatusMessage({
              type: "error",
              text: `Lỗi khi tự đọc điểm Checkpoint từ LMS: ${err?.message || String(err)}`,
            });
          }
          return;
        } finally {
          setIsSyncingCheckpoint(false);
        }
      }
    }

    const aiRequestId = ++latestAiRequestIdRef.current;
    invalidateQuickFixProposal();
    const initialStudentVersions = new Map<string, number>(
      eligibleStudents.map((s) => [s.studentId, studentEditVersionRef.current[s.studentId] || 0])
    );
    setIsGeneratingAi(true);
    setStatusMessage({
      type: "info",
      text: `Đang gọi Gemini 3.5 Flash Lite soạn nhận xét 3 phần cho ${eligibleStudents.length} học viên có mặt (đã ẩn danh)...`,
    });

    const sessionNumber = reqSessNum || 1;

    try {
      const res = await fetch("/api/session-comments/generate-ai", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          usePriorMemory: usePriorMemoryForAi,
          session: {
            classId: reqClassId,
            classCode: reqClassCode,
            sessionId: reqSessionId,
            sessionNumber,
            topic: currentTopic,
            keyKnowledge: currentKeyKnowledge,
            usePriorMemory: usePriorMemoryForAi,
          },
          students: eligibleStudents.map((s) => ({
            studentId: s.studentId,
            fullName: s.fullName,
            isActive: s.isActive,
            attendanceStatus: s.attendanceStatus,
            quickTags: s.quickTags || [],
            ...(s.inheritedFromSession ? { inheritedFromSession: s.inheritedFromSession } : {}),
            ...(typeof s.quickTagsConfirmedToday === "boolean"
              ? { quickTagsConfirmedToday: s.quickTagsConfirmedToday }
              : {}),
            ...(s.isAutoDefaultTag === true ? { isAutoDefaultTag: true } : {}),
            teacherNote: s.teacherNote || "",
            expectedRowVer: studentServerMetaRef.current[s.studentId]?.rowVer ?? 0,
            ...(s.checkpointData ? { checkpointData: s.checkpointData } : {}),
          })),
        }),
      });

      const data = await res.json();
      if (
        aiRequestId !== latestAiRequestIdRef.current ||
        activeClassIdRef.current !== reqClassId ||
        activeSessionIdRef.current !== reqSessionId
      ) {
        return;
      }
      if (data.success && Array.isArray(data.data)) {
        const resultMap = new Map(data.data.map((r: any) => [r.studentId, r]));
        let skippedEditedCount = 0;

        setStudents((prev) =>
          prev.map((s) => {
            if (s.classId && s.classId.trim().toUpperCase() !== reqClassId) return s;
            const resItem = resultMap.get(s.studentId) as any;
            if (!resItem) return s;
            const wasEditedDuringAi =
              (studentEditVersionRef.current[s.studentId] || 0) !==
              initialStudentVersions.get(s.studentId);
            if (
              wasEditedDuringAi ||
              resItem.staleIgnored ||
              s.isActive === false ||
              (s.attendanceStatus !== "PRESENT" && s.attendanceStatus !== "LATE")
            ) {
              skippedEditedCount++;
              if (resItem.versionMeta && !wasEditedDuringAi) {
                studentServerMetaRef.current[s.studentId] = resItem.versionMeta;
              }
              return s;
            }
            if (resItem.versionMeta) {
              studentServerMetaRef.current[s.studentId] = resItem.versionMeta;
            }
            if (resItem.status === "FAILED") {
              const hasExistingDraft = Boolean(s.finalText && s.finalText.trim().length > 0);
              return {
                ...s,
                status: hasExistingDraft ? s.status : "FAILED",
                errorMessage: resItem.errorMessage || "AI không trả về nhận xét hợp lệ.",
              };
            }
            return {
              ...s,
              status: resItem.status,
              strengths: resItem.strengths,
              improvements: resItem.improvements,
              actionPlan: resItem.actionPlan,
              finalText: resItem.formattedFullComment,
              errorMessage: resItem.errorMessage,
              ...(resItem.checkpointData ? { checkpointData: resItem.checkpointData } : {}),
            };
          })
        );

        const draftedCount = data.data.filter(
          (r: any) => r.status === "DRAFT" && !r.staleIgnored
        ).length;
        const insufficientCount = data.data.filter(
          (r: any) => r.status === "INSUFFICIENT_INFO" && !r.staleIgnored
        ).length;

        setStatusMessage({
          type: "success",
          text:
            skippedEditedCount > 0
              ? `Đã soạn xong nhận xét cho ${draftedCount} học sinh${autoAppliedClassroomSummary} (bỏ qua ${skippedEditedCount} học sinh vừa được giáo viên chỉnh sửa trong lúc chờ AI; cần xem lại nếu muốn tạo lại).`
              : `Đã soạn xong nhận xét cho ${draftedCount} học sinh${autoAppliedClassroomSummary}. (${insufficientCount} học sinh chưa có tags/ghi chú -> giữ Chưa đủ thông tin).`,
        });
      } else {
        setStatusMessage({
          type: "error",
          text: `Lỗi AI Generator: ${data.error || "Không thể sinh nhận xét"}`,
        });
      }
    } catch (err: any) {
      if (aiRequestId === latestAiRequestIdRef.current) {
        setStatusMessage({ type: "error", text: `Lỗi gọi API: ${err.message}` });
      }
    } finally {
      if (aiRequestId === latestAiRequestIdRef.current) {
        setIsGeneratingAi(false);
      }
    }
  };

  // Generate AI comment for a single PRESENT/LATE student without touching any other student
  const handleGenerateSingleAi = async (targetStudentId: string) => {
    const reqClassId = classId.trim().toUpperCase();
    const reqClassCode = (classCode || reqClassId).trim().toUpperCase();
    const reqSessionId = selectedSessionId.trim();
    if (
      !reqClassId ||
      !reqSessionId ||
      activeClassIdRef.current !== reqClassId ||
      activeSessionIdRef.current !== reqSessionId
    ) {
      return;
    }
    if (generatingSingleStudentId || isGeneratingAi) return;
    invalidateQuickFixProposal(targetStudentId);

    setGeneratingSingleStudentId(targetStudentId);
    try {
      const flushedOk = await flushPendingDraftSave(targetStudentId);
      if (
        !flushedOk ||
        activeClassIdRef.current !== reqClassId ||
        activeSessionIdRef.current !== reqSessionId
      ) {
        return;
      }

      const targetStudent = studentsRef.current.find((s) => s.studentId === targetStudentId);
      if (
        !targetStudent ||
        targetStudent.isActive === false ||
        (targetStudent.attendanceStatus !== "PRESENT" && targetStudent.attendanceStatus !== "LATE")
      ) {
        setStatusMessage({
          type: "error",
          text: "Chỉ có thể gọi AI riêng cho học viên đang học và đã điểm danh Có mặt / Đi muộn.",
        });
        return;
      }

      const wasApprovedOrVerified =
        targetStudent.status === "APPROVED" || targetStudent.status === "VERIFIED";
      if (wasApprovedOrVerified) {
        const demotedOk = await saveDraftToServer(targetStudentId, {
          finalText: targetStudent.finalText || "",
          quickTags: targetStudent.quickTags || [],
          teacherNote: targetStudent.teacherNote || "",
          status: "WAITING_APPROVAL",
        });
        if (
          !demotedOk ||
          activeClassIdRef.current !== reqClassId ||
          activeSessionIdRef.current !== reqSessionId
        ) {
          return;
        }
      }

      const freshStudent =
        studentsRef.current.find((s) => s.studentId === targetStudentId) || targetStudent;
      const initialStudentVersion = studentEditVersionRef.current[targetStudentId] || 0;
      const sess = sessions.find((s) => s.sessionId === reqSessionId);
      const sessionNumber = sess?.sessionNumber || 1;

      setStatusMessage({
        type: "info",
        text: `Đang gọi AI soạn lại nhận xét riêng cho ${freshStudent.fullName}...`,
      });

      const res = await fetch("/api/session-comments/generate-ai", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          usePriorMemory: usePriorMemoryForAi,
          session: {
            classId: reqClassId,
            classCode: reqClassCode,
            sessionId: reqSessionId,
            sessionNumber,
            topic: currentTopic,
            keyKnowledge: currentKeyKnowledge,
            usePriorMemory: usePriorMemoryForAi,
          },
          students: [
            {
              studentId: freshStudent.studentId,
              fullName: freshStudent.fullName,
              isActive: freshStudent.isActive,
              attendanceStatus: freshStudent.attendanceStatus,
              quickTags: freshStudent.quickTags || [],
              ...(freshStudent.inheritedFromSession
                ? { inheritedFromSession: freshStudent.inheritedFromSession }
                : {}),
              ...(typeof freshStudent.quickTagsConfirmedToday === "boolean"
                ? { quickTagsConfirmedToday: freshStudent.quickTagsConfirmedToday }
                : {}),
              ...(freshStudent.isAutoDefaultTag === true ? { isAutoDefaultTag: true } : {}),
              teacherNote: freshStudent.teacherNote || "",
              expectedRowVer: studentServerMetaRef.current[targetStudentId]?.rowVer ?? 0,
              ...(freshStudent.checkpointData
                ? { checkpointData: freshStudent.checkpointData }
                : {}),
            },
          ],
        }),
      });

      const data = await res.json();
      if (
        activeClassIdRef.current !== reqClassId ||
        activeSessionIdRef.current !== reqSessionId
      ) {
        return;
      }

      if (!data?.success || !Array.isArray(data.data)) {
        setStatusMessage({
          type: "error",
          text: `Lỗi AI riêng (${freshStudent.fullName}): ${data?.error || "Không thể sinh nhận xét"}`,
        });
        return;
      }

      const resItem =
        data.data.find((r: any) => r.studentId === targetStudentId) || data.data[0];
      if (!resItem) {
        setStatusMessage({
          type: "error",
          text: `Không nhận được kết quả AI cho ${freshStudent.fullName}.`,
        });
        return;
      }

      const wasEditedDuringAi =
        (studentEditVersionRef.current[targetStudentId] || 0) !== initialStudentVersion;
      if (wasEditedDuringAi || resItem.staleIgnored) {
        if (resItem.versionMeta && !wasEditedDuringAi) {
          studentServerMetaRef.current[targetStudentId] = resItem.versionMeta;
        }
        setStatusMessage({
          type: "info",
          text: `Đã bỏ qua kết quả AI riêng cho ${freshStudent.fullName} vì dữ liệu vừa được chỉnh sửa trong lúc chờ AI.`,
        });
        return;
      }

      if (resItem.versionMeta) {
        studentServerMetaRef.current[targetStudentId] = resItem.versionMeta;
      }

      if (resItem.status === "FAILED") {
        const hasExistingDraft = Boolean(
          freshStudent.finalText && freshStudent.finalText.trim().length > 0
        );
        setStudents((prev) =>
          prev.map((s) =>
            s.studentId === targetStudentId
              ? {
                  ...s,
                  status: hasExistingDraft ? s.status : "FAILED",
                  errorMessage: resItem.errorMessage || "AI không trả về nhận xét hợp lệ.",
                }
              : s
          )
        );
        setStatusMessage({
          type: "error",
          text: `AI riêng thất bại cho ${freshStudent.fullName}: ${resItem.errorMessage || "Lỗi sinh nhận xét"}`,
        });
        return;
      }

      const nextStatus: StudentItem["status"] =
        resItem.status === "INSUFFICIENT_INFO"
          ? "INSUFFICIENT_INFO"
          : wasApprovedOrVerified
          ? "WAITING_APPROVAL"
          : "DRAFT";

      setStudents((prev) =>
        prev.map((s) => {
          if (s.studentId !== targetStudentId) return s;
          if (s.classId && s.classId.trim().toUpperCase() !== reqClassId) return s;
          return {
            ...s,
            status: nextStatus,
            strengths: resItem.strengths,
            improvements: resItem.improvements,
            actionPlan: resItem.actionPlan,
            finalText: resItem.formattedFullComment,
            errorMessage: resItem.errorMessage,
            contentHash: undefined,
            ...(resItem.checkpointData ? { checkpointData: resItem.checkpointData } : {}),
          };
        })
      );

      if (resItem.status !== "INSUFFICIENT_INFO") {
        await saveDraftToServer(targetStudentId, {
          strengths: resItem.strengths,
          improvements: resItem.improvements,
          actionPlan: resItem.actionPlan,
          finalText: resItem.formattedFullComment,
          status: nextStatus,
          ...(resItem.checkpointData ? { checkpointData: resItem.checkpointData } : {}),
        });
      }

      setStatusMessage({
        type: nextStatus === "INSUFFICIENT_INFO" ? "info" : "success",
        text:
          nextStatus === "INSUFFICIENT_INFO"
            ? `${freshStudent.fullName} chưa chọn Quick Tag hoặc ghi chú -> giữ Chưa đủ thông tin.`
            : wasApprovedOrVerified
            ? `Đã soạn lại nhận xét riêng cho ${freshStudent.fullName} (hạ về Chờ duyệt để kiểm tra trước khi đẩy LMS).`
            : `Đã soạn & lưu nháp nhận xét riêng cho ${freshStudent.fullName}.`,
      });
    } catch (err: any) {
      if (
        activeClassIdRef.current === reqClassId &&
        activeSessionIdRef.current === reqSessionId
      ) {
        setStatusMessage({
          type: "error",
          text: `Lỗi gọi AI riêng: ${err?.message || String(err)}`,
        });
      }
    } finally {
      setGeneratingSingleStudentId((prev) => (prev === targetStudentId ? null : prev));
    }
  };

  // Approve a single comment
  const handleApprove = async (studentId: string): Promise<boolean> => {
    const reqClassId = classId.trim().toUpperCase();
    const reqSessionId = selectedSessionId.trim();
    if (
      !reqClassId ||
      !reqSessionId ||
      activeClassIdRef.current !== reqClassId ||
      activeSessionIdRef.current !== reqSessionId
    ) {
      return false;
    }
    if (
      loadedScopeKeyRef.current &&
      loadedScopeKeyRef.current !== `${reqClassId}::${reqSessionId}`
    ) {
      return false;
    }

    const flushedOk = await flushPendingDraftSave(studentId);
    if (
      !flushedOk ||
      activeClassIdRef.current !== reqClassId ||
      activeSessionIdRef.current !== reqSessionId
    ) {
      return false;
    }
    const editVersionSnapshot = studentEditVersionRef.current[studentId] || 0;

    const student = studentsRef.current.find((s) => s.studentId === studentId);
    if (!student || !student.finalText) return false;
    if (student.isActive === false) return false;
    if (student.attendanceStatus !== "PRESENT" && student.attendanceStatus !== "LATE") return false;
    if (student.classId && student.classId.trim().toUpperCase() !== reqClassId) return false;
    if (student.sessionId && student.sessionId.trim() !== reqSessionId) return false;

    const approvedTextSnapshot = student.finalText;
    invalidateQuickFixProposal(studentId);
    const expectedRowVer = studentServerMetaRef.current[studentId]?.rowVer ?? 0;

    try {
      const res = await fetch(
        `/api/session-comments/approve?cid=${clientInstanceIdRef.current}&rev=${editVersionSnapshot}&base=${expectedRowVer}`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Client-Instance": clientInstanceIdRef.current,
            "X-Edit-Revision": String(editVersionSnapshot),
            "X-Base-Revision": String(expectedRowVer),
          },
          body: JSON.stringify({
            classId: reqClassId,
            sessionId: reqSessionId,
            studentId,
            approvedText: approvedTextSnapshot,
            expectedRowVer,
            ...(student.checkpointData ? { checkpointData: student.checkpointData } : {}),
          }),
        }
      );
      const data = typeof res?.json === "function" ? await res.json().catch(() => null) : null;
      if (data?.versionMeta) {
        studentServerMetaRef.current[studentId] = data.versionMeta;
      }
      if (
        activeClassIdRef.current !== reqClassId ||
        activeSessionIdRef.current !== reqSessionId ||
        (studentEditVersionRef.current[studentId] || 0) !== editVersionSnapshot
      ) {
        if ((studentEditVersionRef.current[studentId] || 0) !== editVersionSnapshot) {
          const recoverySavedOk = await flushPendingDraftSave(studentId);
          setStatusMessage({
            type: "error",
            text: recoverySavedOk
              ? "Nhận xét đã được chỉnh sửa trong lúc duyệt. Đã chuyển về Bản nháp để xem lại trước khi đẩy LMS."
              : "Nhận xét đã được chỉnh sửa trong lúc duyệt nhưng lưu nháp phục hồi thất bại. Đang giữ bản mới trên màn hình để thử lại.",
          });
        }
        return false;
      }
      if (
        (typeof res?.status === "number" && res.status >= 400) ||
        res?.ok === false ||
        !data?.success
      ) {
        setStatusMessage({
          type: "error",
          text: `Lỗi duyệt nhận xét: ${data?.error || "Không thể duyệt nhận xét."}`,
        });
        return false;
      }
      setStudents((prev) =>
        prev.map((s) =>
          s.studentId === studentId &&
          s.finalText === approvedTextSnapshot &&
          (!s.classId || s.classId.trim().toUpperCase() === reqClassId) &&
          (!s.sessionId || s.sessionId.trim() === reqSessionId)
            ? { ...s, status: "APPROVED", contentHash: data.contentHash }
            : s
        )
      );
      return true;
    } catch (err: any) {
      console.error("Lỗi duyệt nhận xét:", err);
      setStatusMessage({
        type: "error",
        text: `Lỗi duyệt nhận xét: ${err?.message || String(err)}`,
      });
      return false;
    }
  };

  // Batch approve all valid drafts in a single POST /api/session-comments/approve call
  const handleApproveAll = async (options?: {
    silent?: boolean;
  }): Promise<{
    approvedCount: number;
    failCount: number;
    skippedInsufficientCount: number;
    flushFailed?: boolean;
    concurrentEditDetected?: boolean;
  }> => {
    const flushedOk = await flushAllPendingDraftSaves();
    if (!flushedOk) {
      return {
        approvedCount: 0,
        failCount: 1,
        skippedInsufficientCount: 0,
        flushFailed: true,
        concurrentEditDetected: false,
      };
    }

    const reqClassId = classId.trim().toUpperCase();
    const reqSessionId = selectedSessionId.trim();
    if (
      !reqClassId ||
      !reqSessionId ||
      activeClassIdRef.current !== reqClassId ||
      activeSessionIdRef.current !== reqSessionId
    ) {
      return {
        approvedCount: 0,
        failCount: 0,
        skippedInsufficientCount: 0,
        flushFailed: false,
        concurrentEditDetected: false,
      };
    }

    const presentOrLate = studentsRef.current.filter(
      (s) =>
        s.isActive !== false &&
        (!s.classId || s.classId.trim().toUpperCase() === reqClassId) &&
        (!s.sessionId || s.sessionId.trim() === reqSessionId) &&
        (s.attendanceStatus === "PRESENT" || s.attendanceStatus === "LATE")
    );

    const skippedInsufficientCount = presentOrLate.filter(
      (s) =>
        s.status === "INSUFFICIENT_INFO" ||
        !s.finalText ||
        !s.finalText.trim() ||
        s.finalText.trim().startsWith("Chưa đủ thông tin")
    ).length;

    const eligibleDrafts = presentOrLate.filter(
      (s) =>
        (s.status === "DRAFT" ||
          s.status === "WAITING_APPROVAL" ||
          (s.status === "VERIFIED" &&
            needsStudentCheckpointLmsTick(isCurrentSessionCheckpoint, s, reqClassId))) &&
        s.finalText &&
        s.finalText.trim().length > 0 &&
        !s.finalText.trim().startsWith("Chưa đủ thông tin")
    );
    if (eligibleDrafts.length === 0) {
      return {
        approvedCount: 0,
        failCount: 0,
        skippedInsufficientCount,
        flushFailed: false,
        concurrentEditDetected: false,
      };
    }
    invalidateQuickFixProposal();

    const initialEditVersions = new Map<string, number>(
      eligibleDrafts.map((s) => [s.studentId, studentEditVersionRef.current[s.studentId] || 0])
    );
    const snapshotTexts = new Map<string, string>(
      eligibleDrafts.map((s) => [s.studentId, s.finalText || ""])
    );

    const batchItems = eligibleDrafts.map((s) => ({
      classId: reqClassId,
      sessionId: reqSessionId,
      studentId: s.studentId,
      approvedText: s.finalText,
      attendanceStatus: s.attendanceStatus,
      expectedRowVer: studentServerMetaRef.current[s.studentId]?.rowVer ?? 0,
      clientInstanceId: clientInstanceIdRef.current,
      clientRevision: studentEditVersionRef.current[s.studentId] || 0,
      ...(s.checkpointData ? { checkpointData: s.checkpointData } : {}),
    }));

    let approvedCount = 0;
    let failCount = 0;
    let concurrentEditDetected = false;
    const concurrentlyEditedIds: string[] = [];

    try {
      const firstItem = batchItems[0];
      const res = await fetch(
        `/api/session-comments/approve?cid=${clientInstanceIdRef.current}&rev=${firstItem.clientRevision}&base=${firstItem.expectedRowVer}`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Client-Instance": clientInstanceIdRef.current,
            "X-Edit-Revision": String(firstItem.clientRevision),
            "X-Base-Revision": String(firstItem.expectedRowVer),
          },
          body: JSON.stringify({
            classId: reqClassId,
            sessionId: reqSessionId,
            studentId: firstItem.studentId,
            approvedText: firstItem.approvedText,
            expectedRowVer: firstItem.expectedRowVer,
            items: batchItems,
          }),
        }
      );
      const data = typeof res?.json === "function" ? await res.json().catch(() => null) : null;

      if (
        activeClassIdRef.current !== reqClassId ||
        activeSessionIdRef.current !== reqSessionId
      ) {
        return {
          approvedCount: 0,
          failCount: eligibleDrafts.length,
          skippedInsufficientCount,
          flushFailed: false,
          concurrentEditDetected: false,
        };
      }

      if (Array.isArray(data?.results) && data.results.length > 0) {
        const resultByStudent = new Map<string, any>(
          data.results.map((r: any) => [String(r?.studentId || ""), r])
        );
        const approvedHashByStudent = new Map<string, string>();
        for (const s of eligibleDrafts) {
          const itemRes = resultByStudent.get(s.studentId);
          if (itemRes?.versionMeta) {
            studentServerMetaRef.current[s.studentId] = itemRes.versionMeta;
          }
          const wasEditedConcurrently =
            (studentEditVersionRef.current[s.studentId] || 0) !==
            initialEditVersions.get(s.studentId);
          if (wasEditedConcurrently) {
            concurrentEditDetected = true;
            concurrentlyEditedIds.push(s.studentId);
            failCount++;
          } else if (itemRes && itemRes.success) {
            approvedCount++;
            approvedHashByStudent.set(s.studentId, String(itemRes.contentHash || ""));
          } else {
            failCount++;
          }
        }
        if (approvedHashByStudent.size > 0) {
          setStudents((prev) =>
            prev.map((s) => {
              const hash = approvedHashByStudent.get(s.studentId);
              if (!hash) return s;
              if (s.finalText !== snapshotTexts.get(s.studentId)) return s;
              if (s.classId && s.classId.trim().toUpperCase() !== reqClassId) return s;
              if (s.sessionId && s.sessionId.trim() !== reqSessionId) return s;
              return { ...s, status: "APPROVED", contentHash: hash };
            })
          );
        }
      } else if (
        !(typeof res?.status === "number" && res.status >= 400) &&
        res?.ok !== false &&
        data?.success
      ) {
        if (data?.versionMeta && eligibleDrafts.length === 1) {
          studentServerMetaRef.current[eligibleDrafts[0].studentId] = data.versionMeta;
        }
        for (const s of eligibleDrafts) {
          const wasEditedConcurrently =
            (studentEditVersionRef.current[s.studentId] || 0) !==
            initialEditVersions.get(s.studentId);
          if (wasEditedConcurrently) {
            concurrentEditDetected = true;
            concurrentlyEditedIds.push(s.studentId);
            failCount++;
          } else {
            approvedCount++;
          }
        }
        setStudents((prev) =>
          prev.map((s) => {
            if (!snapshotTexts.has(s.studentId)) return s;
            if (concurrentlyEditedIds.includes(s.studentId)) return s;
            if (s.finalText !== snapshotTexts.get(s.studentId)) return s;
            if (s.classId && s.classId.trim().toUpperCase() !== reqClassId) return s;
            if (s.sessionId && s.sessionId.trim() !== reqSessionId) return s;
            return { ...s, status: "APPROVED", contentHash: data?.contentHash || s.contentHash };
          })
        );
      } else {
        failCount = eligibleDrafts.length;
      }

      let recoveryAllOk = true;
      if (concurrentlyEditedIds.length > 0) {
        const recoveryResults = await Promise.all(
          concurrentlyEditedIds.map(async (editedId) => {
            if (
              debouncedPayloadsRef.current[editedId] ||
              pendingSavePromisesRef.current[editedId] ||
              unsavedDraftPatchRef.current[editedId]
            ) {
              return await flushPendingDraftSave(editedId);
            }
            const cur = studentsRef.current.find((st) => st.studentId === editedId);
            if (cur) {
              return await saveDraftToServer(editedId, {
                finalText: cur.finalText,
                teacherNote: cur.teacherNote,
                strengths: cur.strengths,
                improvements: cur.improvements,
                actionPlan: cur.actionPlan,
                status: "DRAFT",
              });
            }
            return true;
          })
        );
        recoveryAllOk = recoveryResults.every(Boolean);
      }

      if (!options?.silent) {
        if (failCount === 0) {
          setStatusMessage({
            type: "success",
            text: "Đã duyệt và băm mã SHA-256 cho toàn bộ nhận xét hợp lệ!",
          });
        } else {
          setStatusMessage({
            type: "error",
            text: concurrentEditDetected
              ? recoveryAllOk
                ? `Phát hiện nhận xét bị chỉnh sửa trong lúc duyệt (${concurrentlyEditedIds.length} học viên). Đã hạ về Bản nháp để giáo viên kiểm tra lại.`
                : `Phát hiện nhận xét bị chỉnh sửa trong lúc duyệt (${concurrentlyEditedIds.length} học viên) nhưng lưu nháp phục hồi thất bại. Đang giữ bản mới trên màn hình để thử lại.`
              : `Lỗi duyệt hàng loạt: thành công ${approvedCount}/${eligibleDrafts.length}, thất bại ${failCount} học viên.`,
          });
        }
      }
    } catch {
      failCount = eligibleDrafts.length;
      if (!options?.silent) {
        setStatusMessage({
          type: "error",
          text: `Lỗi duyệt hàng loạt: thành công ${approvedCount}/${eligibleDrafts.length}, thất bại ${failCount} học viên.`,
        });
      }
    }

    return {
      approvedCount,
      failCount,
      skippedInsufficientCount,
      flushFailed: false,
      concurrentEditDetected,
    };
  };

  const activeSessionObj = sessions.find((s) => s.sessionId === selectedSessionId);
  const activeSessionNumber =
    activeSessionObj?.sessionNumber ||
    parseInt(selectedSessionId.match(/(\d+)(?!.*\d)/)?.[1] || "1", 10);

  const upperCodeForCheckpoint = classCode.trim().toUpperCase();
  const effectiveCheckpointSessions =
    typeof sharedResolveCheckpointSessionsForClass === "function"
      ? sharedResolveCheckpointSessionsForClass(upperCodeForCheckpoint, syllabusList)
      : (() => {
          const isLegoClass = isLegoRoboticsClassCodeSafe(upperCodeForCheckpoint);
          const sortedSyllabusForCheckpoint = [...syllabusList].sort(
            (a, b) => (b.courseCode?.length || 0) - (a.courseCode?.length || 0)
          );
          const matchedCourseForCheckpoint = sortedSyllabusForCheckpoint.find((c) => {
            const cc = String(c.courseCode || "").trim().toUpperCase();
            if (!cc) return false;
            if (isLegoClass && cc === "ROB") return false;
            return upperCodeForCheckpoint.includes(cc);
          });
          const validCourseCheckpointNums = Array.isArray(
            matchedCourseForCheckpoint?.checkpointSessions
          )
            ? matchedCourseForCheckpoint.checkpointSessions
                .map((n) => Number(n))
                .filter((n) => Number.isInteger(n) && n >= 1 && n <= 13)
            : [];
          return validCourseCheckpointNums.length > 0
            ? validCourseCheckpointNums
            : isLegoClass
            ? [5, 9]
            : detectTrackByClassCode(upperCodeForCheckpoint) === "robotics"
            ? [4, 8]
            : [5, 9];
        })();
  const isCurrentSessionCheckpoint =
    typeof sharedIsCheckpointSession === "function"
      ? sharedIsCheckpointSession(upperCodeForCheckpoint, activeSessionNumber, syllabusList)
      : activeSessionNumber >= 1 &&
        activeSessionNumber < 14 &&
        effectiveCheckpointSessions.includes(activeSessionNumber);
  const isCurrentClassRobotics = isRoboticsClassCodeSafe(upperCodeForCheckpoint);
  const isCurrentSessionLego = Boolean(
    checkpointStageInfo?.isLego ??
      (isCurrentSessionCheckpoint && isLegoRoboticsClassCodeSafe(upperCodeForCheckpoint))
  );

  const handleCheckpointSync = async (syncFromLms = true) => {
    const reqClassId = (classCode || classId).trim().toUpperCase();
    const reqSessionId = selectedSessionId.trim();
    if (!reqClassId || !reqSessionId || isSyncingCheckpoint) return;
    invalidateQuickFixProposal();

    const flushedOk = await flushAllPendingDraftSaves();
    if (!flushedOk) return;

    setIsSyncingCheckpoint(true);
    setStatusMessage({
      type: "info",
      text: isCurrentSessionLego
        ? `Đang tự tính 7 ô [ĐNL] LEGO Robotics theo quá trình cho ${reqClassId}...`
        : syncFromLms
        ? `Đang kết nối LMS đọc điểm Lý thuyết & Thực hành rồi tự tính 9 ô [ĐNL] cho ${reqClassId}...`
        : `Đang tính lại 9 ô [ĐNL] từ lịch sử các buổi trước cho ${reqClassId}...`,
    });

    try {
      const res = await fetch("/api/session-comments/checkpoint-sync", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          classCode: reqClassId,
          sessionId: reqSessionId,
          syncFromLms,
          forceRecalculate: true,
        }),
      });
      const data = await res.json();
      if (!res.ok || !data?.success) {
        throw new Error(data?.error || "Không thể đồng bộ và tính [ĐNL] Checkpoint.");
      }

      await loadClassData(reqClassId, reqSessionId, { preserveLocalUnsavedEdits: false });

      const ungradedList: string[] = Array.isArray(data.ungradedPracticeStudents)
        ? data.ungradedPracticeStudents
        : [];
      const extraWarnParts: string[] = [];
      if (ungradedList.length > 0) {
        extraWarnParts.push(
          `⚠️ Lưu ý: Còn ${ungradedList.length} học viên đã nộp bài Thực hành bên Chấm bài LMS nhưng chưa chấm (${ungradedList.join(", ")}) — Bot để trống TH để tránh nhầm 0 điểm.`
        );
      }
      const affectedLockedList: Array<{ fullName?: string; studentId?: string }> = Array.isArray(
        data.affectedLockedStudents
      )
        ? data.affectedLockedStudents
        : [];
      if (affectedLockedList.length > 0) {
        const names = affectedLockedList.map((d) => d.fullName || d.studentId || "Học viên").join(", ");
        extraWarnParts.push(
          `⚠️ Lưu ý: ${affectedLockedList.length} học viên đã đổi điểm nên được đưa về Bản nháp để thầy duyệt lại (${names}).`
        );
      }
      if (data.scoreScrapeWarning) {
        extraWarnParts.push(`⚠️ Lưu ý đọc mục Chấm bài: ${data.scoreScrapeWarning}`);
      }
      const extraWarn = extraWarnParts.length > 0 ? ` ${extraWarnParts.join(" ")}` : "";

      setStatusMessage({
        type: "success",
        text: isCurrentSessionLego
          ? `✅ Đã tự tính 7 ô [ĐNL] LEGO Robotics theo quá trình cho ${data.updatedCount || 0} học viên (Buổi ${activeSessionNumber}).`
          : `✅ Đã cập nhật điểm Kiểm tra & tự tính 9 ô [ĐNL] theo quá trình cho ${data.updatedCount || 0} học viên (Buổi ${activeSessionNumber}).${extraWarn}`,
      });
    } catch (err: any) {
      setStatusMessage({
        type: "error",
        text: `Lỗi cập nhật Checkpoint: ${err?.message || String(err)}`,
      });
    } finally {
      setIsSyncingCheckpoint(false);
    }
  };

  const handleUpdateStudentCompetency = (
    studentId: string,
    key: keyof CompetencyScores,
    rating: number
  ) => {
    invalidateQuickFixProposal(studentId);
    const stu = studentsRef.current.find((s) => s.studentId === studentId);
    if (!stu || !stu.checkpointData) return;

    const rowClassCode = stu.classId || classCode || classId;
    const isRowLego = Boolean(
      stu.checkpointData.isLego ??
        checkpointStageInfo?.isLego ??
        isLegoRoboticsClassCodeSafe(rowClassCode)
    );
    const currentScores = safeParseCompScoresUi(stu.checkpointData.competencyScores || {});
    const nextScores: CompetencyScores = {
      ...currentScores,
      [key]: Math.max(1, Math.min(5, Math.round(rating))),
    };
    const nextAvg = safeCalcCompAvgForClassUi(nextScores, isRowLego ? "LEGO" : rowClassCode);
    const activeKeys =
      typeof sharedGetCompetencyKeysForClassPure === "function"
        ? sharedGetCompetencyKeysForClassPure(isRowLego ? "LEGO" : rowClassCode)
        : getFallbackCompetencyKeysUi(isRowLego);
    const nextSourceByKey: CompetencySourceByKey = {
      ...(stu.checkpointData.competencySourceByKey || {}),
      [key]: "MANUAL_UI",
    };
    const nextAggSource =
      typeof sharedDeriveAggregateCompetencySource === "function"
        ? sharedDeriveAggregateCompetencySource(nextSourceByKey, activeKeys)
        : "MANUAL_UI";
    const nextCp: CheckpointStudentData = {
      ...stu.checkpointData,
      competencyScores: nextScores,
      competencyAverage: nextAvg,
      competencySourceByKey: nextSourceByKey,
      ...(nextAggSource ? { competencySource: nextAggSource } : {}),
      ...(isRowLego ? { isLego: true } : {}),
      source: "MANUAL_UI",
      userEditedCompetency: true,
    };

    const nextPatch: Partial<StudentItem> = {
      checkpointData: nextCp,
    };
    if (
      stu.finalText &&
      stu.finalText.trim().length > 0 &&
      !stu.finalText.startsWith("Chưa đủ thông tin")
    ) {
      const headerLine = safeFormatCpHeaderUi({
        cpStage: nextCp.cpStage,
        theoryScore: nextCp.theoryScore,
        practiceScore: nextCp.practiceScore,
        competencyAverage: nextAvg,
        isLego: isRowLego,
      });
      nextPatch.finalText = safeUpsertCpHeaderUi(stu.finalText, headerLine);
    }

    void saveDraftToServer(studentId, nextPatch);
  };

  const modalTargetCp = editingCompetencyStudentId
    ? students.find((s) => s.studentId === editingCompetencyStudentId)?.checkpointData
    : undefined;
  const modalSyncedTheory = modalTargetCp?.theoryScore ?? null;
  const modalSyncedPractice = modalTargetCp?.practiceScore ?? null;

  useEffect(() => {
    if (!editingCompetencyStudentId) {
      setManualTheoryInput("");
      return;
    }
    setManualTheoryInput(formatCpScoreInputUi(modalSyncedTheory));
  }, [editingCompetencyStudentId, modalSyncedTheory]);

  useEffect(() => {
    if (!editingCompetencyStudentId) {
      setManualPracticeInput("");
      return;
    }
    setManualPracticeInput(formatCpScoreInputUi(modalSyncedPractice));
  }, [editingCompetencyStudentId, modalSyncedPractice]);

  const resolveCheckpointRowEditPolicyUi = (
    rowCp: CheckpointStudentData | null | undefined,
    rowClassCode?: string | null
  ) => {
    const rowIsLego = Boolean(
      rowCp?.isLego ?? checkpointStageInfo?.isLego ?? isLegoRoboticsClassCodeSafe(rowClassCode)
    );
    const rowIsRobotics =
      !rowIsLego &&
      Boolean(
        rowCp?.isRobotics ??
          checkpointStageInfo?.isRobotics ??
          isRoboticsClassCodeSafe(rowClassCode)
      );
    const slotLt =
      typeof rowCp?.slotTheoryScore === "number" && Number.isFinite(rowCp.slotTheoryScore)
        ? rowCp.slotTheoryScore
        : null;
    const slotTh =
      typeof rowCp?.slotPracticeScore === "number" && Number.isFinite(rowCp.slotPracticeScore)
        ? rowCp.slotPracticeScore
        : null;
    const hasLmsSlotScores = slotLt !== null || slotTh !== null;
    const hasCodingDeniseSyncedScore =
      !rowIsRobotics &&
      !rowIsLego &&
      (hasLmsSlotScores ||
        (!rowCp?.userEditedTheory &&
          typeof rowCp?.theoryScore === "number" &&
          Number.isFinite(rowCp.theoryScore)) ||
        (!rowCp?.userEditedPractice &&
          typeof rowCp?.practiceScore === "number" &&
          Number.isFinite(rowCp.practiceScore)));
    const canEditInlineScores = !rowIsLego && (rowIsRobotics || !hasCodingDeniseSyncedScore);

    const localLt =
      typeof rowCp?.theoryScore === "number" && Number.isFinite(rowCp.theoryScore)
        ? rowCp.theoryScore
        : null;
    const localTh =
      typeof rowCp?.practiceScore === "number" && Number.isFinite(rowCp.practiceScore)
        ? rowCp.practiceScore
        : null;
    const hasLocalScores = localLt !== null || localTh !== null;
    const ltDiffersFromLms =
      localLt !== null && slotLt !== null
        ? Math.abs(localLt - slotLt) > 0.001
        : localLt !== slotLt;
    const thDiffersFromLms =
      localTh !== null && slotTh !== null
        ? Math.abs(localTh - slotTh) > 0.001
        : localTh !== slotTh;
    const localTqr = safeSanitizeTheoryQResUi(
      (rowCp as any)?.theoryQuestionResults,
      safeTheoryQuestionCountUi
    );
    const lmsTqr = safeSanitizeTheoryQResUi(
      (rowCp as any)?.lmsTheoryQuestionResults,
      safeTheoryQuestionCountUi
    );
    const qResDiffersFromLms = Boolean(
      localTqr &&
        lmsTqr &&
        localTqr.length === lmsTqr.length &&
        localTqr.some((v, idx) => v !== lmsTqr[idx])
    );
    const differsFromLms = ltDiffersFromLms || thDiffersFromLms || qResDiffersFromLms;

    let syncPillKind: "WILL_WRITE" | "DIFFERS_LMS" | "MATCHES_LMS" | null = null;
    if (!rowIsLego && hasLocalScores && canEditInlineScores) {
      if (!hasLmsSlotScores) {
        syncPillKind = "WILL_WRITE";
      } else if (differsFromLms) {
        syncPillKind = "DIFFERS_LMS";
      } else {
        syncPillKind = "MATCHES_LMS";
      }
    }

    return {
      rowIsLego,
      rowIsRobotics,
      slotLt,
      slotTh,
      hasLmsSlotScores,
      hasCodingDeniseSyncedScore,
      canEditInlineScores,
      hasLocalScores,
      differsFromLms,
      syncPillKind,
    };
  };

  const clearInlineCpDraftField = (studentId: string, field: "theory" | "practice") => {
    setInlineCpDraftInputs((prev) => {
      const cur = prev[studentId];
      if (!cur || cur[field] === undefined) return prev;
      const nextEntry = { ...cur };
      delete nextEntry[field];
      const next = { ...prev };
      if (nextEntry.theory === undefined && nextEntry.practice === undefined) {
        delete next[studentId];
      } else {
        next[studentId] = nextEntry;
      }
      return next;
    });
  };

  const handleResetManualCpScore = async (
    studentId: string,
    field: "theory" | "practice"
  ) => {
    invalidateQuickFixProposal(studentId);
    const reqClassId = (classCode || classId).trim().toUpperCase();
    const reqSessionId = selectedSessionId.trim();
    if (!reqClassId || !reqSessionId || isSavingManualCpScore) {
      return;
    }

    const flushedOk = await flushAllPendingDraftSaves();
    if (
      !flushedOk ||
      activeClassIdRef.current !== reqClassId ||
      activeSessionIdRef.current !== reqSessionId
    ) {
      return;
    }

    const stu = studentsRef.current.find((s) => s.studentId === studentId);
    if (!stu || !stu.checkpointData) {
      return;
    }

    const cp = stu.checkpointData;
    const restoredScore =
      field === "theory"
        ? cp.slotTheoryScore !== undefined
          ? cp.slotTheoryScore
          : null
        : cp.slotPracticeScore !== undefined
          ? cp.slotPracticeScore
          : null;
    const restoredLmsTqr = safeSanitizeTheoryQResUi(
      (cp as any).lmsTheoryQuestionResults,
      safeTheoryQuestionCountUi
    );

    const nextCp: CheckpointStudentData = {
      ...cp,
      ...(field === "theory"
        ? {
            theoryScore: restoredScore,
            theoryQuestionResults: restoredLmsTqr ?? null,
            userEditedTheory: false,
          }
        : { practiceScore: restoredScore, userEditedPractice: false }),
      userEditedCompetency: Boolean(cp.userEditedCompetency),
      source: cp.userEditedCompetency ? "MANUAL_UI" : "AUTO_PROCESS",
    };

    const nextPatch: Partial<StudentItem> = {
      checkpointData: nextCp,
    };
    if (
      stu.finalText &&
      stu.finalText.trim().length > 0 &&
      !stu.finalText.startsWith("Chưa đủ thông tin")
    ) {
      const headerLine = safeFormatCpHeaderUi({
        cpStage: nextCp.cpStage,
        theoryScore: nextCp.theoryScore,
        practiceScore: nextCp.practiceScore,
        competencyAverage: nextCp.competencyAverage ?? null,
        isLego: Boolean(nextCp.isLego ?? isLegoRoboticsClassCodeSafe(reqClassId)),
      });
      nextPatch.finalText = safeUpsertCpHeaderUi(stu.finalText, headerLine);
    }

    clearInlineCpDraftField(studentId, field);
    if (editingCompetencyStudentId === studentId) {
      if (field === "theory") setManualTheoryInput(formatCpScoreInputUi(restoredScore));
      else setManualPracticeInput(formatCpScoreInputUi(restoredScore));
    }

    const syncSeq = (cpScoreSyncSeqRef.current[studentId] =
      (cpScoreSyncSeqRef.current[studentId] || 0) + 1);
    setIsSavingManualCpScore(true);
    try {
      const ok = await saveDraftToServer(studentId, nextPatch);
      if (ok && cpScoreSyncSeqRef.current[studentId] === syncSeq) {
        let syncWarning = "";
        let driftNotice = "";
        try {
          const syncRes = await fetch("/api/session-comments/checkpoint-sync", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              classCode: reqClassId,
              sessionId: reqSessionId,
              syncFromLms: false,
              forceRecalculate: false,
              targetStudentIds: [studentId],
            }),
          });
          const syncData = await syncRes.json().catch(() => null);
          if (!syncRes.ok || !syncData?.success) {
            syncWarning = syncData?.error || `HTTP ${syncRes.status}`;
          } else if (
            Array.isArray(syncData?.lockedScoreDriftStudents) &&
            syncData.lockedScoreDriftStudents.length > 0
          ) {
            const otherDrifts = syncData.lockedScoreDriftStudents.filter(
              (d: any) => d?.studentId !== studentId
            );
            if (otherDrifts.length > 0) {
              const driftNames = otherDrifts
                .map((d: any) => d?.fullName || d?.studentId || "Học viên")
                .join(", ");
              driftNotice = ` ⚠️ Lưu ý: Điểm LMS đang khác bản Đã duyệt/Đã lưu của ${driftNames} (Bot giữ nguyên các bạn đó, thầy kiểm tra lại nếu cần).`;
            }
          }
        } catch (syncErr: any) {
          syncWarning = syncErr?.message || String(syncErr);
        }
        if (cpScoreSyncSeqRef.current[studentId] === syncSeq) {
          await loadClassData(reqClassId, reqSessionId, { preserveLocalUnsavedEdits: true });
        }
        if (syncWarning) {
          setStatusMessage({
            type: "error",
            text: `Đã khôi phục điểm nhưng tính lại [ĐNL] thất bại: ${syncWarning}`,
          });
        } else {
          setStatusMessage({
            type: "success",
            text: `↺ Đã khôi phục điểm ${field === "theory" ? "Lý thuyết" : "Thực hành"} của ${stu.fullName} về dữ liệu LMS.${driftNotice}`,
          });
        }
      }
    } finally {
      setIsSavingManualCpScore(false);
    }
  };

  const handleCommitManualCpScore = async (
    studentId: string,
    field: "theory" | "practice",
    rawVal: string
  ) => {
    invalidateQuickFixProposal(studentId);
    const reqClassId = (classCode || classId).trim().toUpperCase();
    const reqSessionId = selectedSessionId.trim();
    if (!reqClassId || !reqSessionId || isSavingManualCpScore) {
      return;
    }

    const flushedOk = await flushAllPendingDraftSaves();
    if (
      !flushedOk ||
      activeClassIdRef.current !== reqClassId ||
      activeSessionIdRef.current !== reqSessionId
    ) {
      return;
    }

    const stu = studentsRef.current.find((s) => s.studentId === studentId);
    if (!stu || !stu.checkpointData) {
      return;
    }

    const cp = stu.checkpointData;
    const policy = resolveCheckpointRowEditPolicyUi(cp, reqClassId);
    const trimmed = String(rawVal || "").trim();
    if (!trimmed) {
      clearInlineCpDraftField(studentId, field);
      const hadManual =
        field === "theory" ? Boolean(cp.userEditedTheory) : Boolean(cp.userEditedPractice);
      if (hadManual) {
        await handleResetManualCpScore(studentId, field);
      } else {
        const curScore = field === "theory" ? cp.theoryScore : cp.practiceScore;
        const formattedCur = formatCpScoreInputUi(curScore);
        if (editingCompetencyStudentId === studentId) {
          if (field === "theory") setManualTheoryInput(formattedCur);
          else setManualPracticeInput(formattedCur);
        }
      }
      return;
    }

    const num = Number(trimmed.replace(",", "."));
    if (!Number.isFinite(num) || num < 0 || num > 5) {
      clearInlineCpDraftField(studentId, field);
      const curScore = field === "theory" ? cp.theoryScore : cp.practiceScore;
      const formattedCur = formatCpScoreInputUi(curScore);
      if (editingCompetencyStudentId === studentId) {
        if (field === "theory") setManualTheoryInput(formattedCur);
        else setManualPracticeInput(formattedCur);
      }
      setStatusMessage({
        type: "error",
        text: "Điểm Checkpoint sửa tay phải nằm trong khoảng 0.0 đến 5.0.",
      });
      return;
    }

    const mustBeHalfStepTheory =
      field === "theory" && (policy.rowIsRobotics || !policy.hasLmsSlotScores);
    if (mustBeHalfStepTheory && !safeIsTheoryScoreValidForQUi(num)) {
      clearInlineCpDraftField(studentId, field);
      const formattedCur = formatCpScoreInputUi(cp.theoryScore);
      if (editingCompetencyStudentId === studentId) {
        setManualTheoryInput(formattedCur);
      }
      setStatusMessage({
        type: "error",
        text: "Điểm Lý thuyết phải là bội số của 0.5 (0.0, 0.5, ..., 5.0 — tương ứng 10 câu × 0.5đ).",
      });
      return;
    }

    const rounded =
      field === "theory" && mustBeHalfStepTheory
        ? Math.round(num * 2) / 2
        : Math.round(num * 100) / 100;
    const curScore = field === "theory" ? cp.theoryScore : cp.practiceScore;
    const curManualFlag =
      field === "theory" ? Boolean(cp.userEditedTheory) : Boolean(cp.userEditedPractice);
    const hadExplicitTheoryQuestions =
      field === "theory" &&
      Array.isArray((cp as any).theoryQuestionResults) &&
      (cp as any).theoryQuestionResults.length === safeTheoryQuestionCountUi;

    if (curScore === rounded && !hadExplicitTheoryQuestions) {
      clearInlineCpDraftField(studentId, field);
      const formattedCur = formatCpScoreInputUi(rounded);
      if (editingCompetencyStudentId === studentId) {
        if (field === "theory") setManualTheoryInput(formattedCur);
        else setManualPracticeInput(formattedCur);
      }
      if (curManualFlag || curScore !== null) {
        return;
      }
    }

    const nextTheoryScore = field === "theory" ? rounded : cp.theoryScore;
    const nextPracticeScore = field === "practice" ? rounded : cp.practiceScore;
    const nextCp: CheckpointStudentData = {
      ...cp,
      theoryScore: nextTheoryScore,
      practiceScore: nextPracticeScore,
      ...(field === "theory"
        ? {
            // Typing LT directly resets custom checkboxes to null (auto-tick first N questions)
            theoryQuestionResults: null,
            userEditedTheory: true,
          }
        : { userEditedPractice: true, hasUngradedPractice: false }),
      userEditedCompetency: Boolean(cp.userEditedCompetency),
      source: cp.userEditedCompetency ? "MANUAL_UI" : cp.source || "AUTO_PROCESS",
    };

    const nextPatch: Partial<StudentItem> = {
      checkpointData: nextCp,
    };
    if (
      stu.finalText &&
      stu.finalText.trim().length > 0 &&
      !stu.finalText.startsWith("Chưa đủ thông tin")
    ) {
      const headerLine = safeFormatCpHeaderUi({
        cpStage: nextCp.cpStage,
        theoryScore: nextCp.theoryScore,
        practiceScore: nextCp.practiceScore,
        competencyAverage: nextCp.competencyAverage ?? null,
        isLego: Boolean(nextCp.isLego ?? isLegoRoboticsClassCodeSafe(reqClassId)),
      });
      nextPatch.finalText = safeUpsertCpHeaderUi(stu.finalText, headerLine);
    }

    clearInlineCpDraftField(studentId, field);
    if (editingCompetencyStudentId === studentId) {
      if (field === "theory") setManualTheoryInput(formatCpScoreInputUi(rounded));
      else setManualPracticeInput(formatCpScoreInputUi(rounded));
    }

    const syncSeq = (cpScoreSyncSeqRef.current[studentId] =
      (cpScoreSyncSeqRef.current[studentId] || 0) + 1);
    setIsSavingManualCpScore(true);
    try {
      const ok = await saveDraftToServer(studentId, nextPatch);
      if (ok && cpScoreSyncSeqRef.current[studentId] === syncSeq) {
        let syncWarning = "";
        let driftNotice = "";
        if (!cp.userEditedCompetency) {
          try {
            const syncRes = await fetch("/api/session-comments/checkpoint-sync", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                classCode: reqClassId,
                sessionId: reqSessionId,
                syncFromLms: false,
                forceRecalculate: false,
                targetStudentIds: [studentId],
              }),
            });
            const syncData = await syncRes.json().catch(() => null);
            if (!syncRes.ok || !syncData?.success) {
              syncWarning = syncData?.error || `HTTP ${syncRes.status}`;
            } else if (
              Array.isArray(syncData?.lockedScoreDriftStudents) &&
              syncData.lockedScoreDriftStudents.length > 0
            ) {
              const otherDrifts = syncData.lockedScoreDriftStudents.filter(
                (d: any) => d?.studentId !== studentId
              );
              if (otherDrifts.length > 0) {
                const driftNames = otherDrifts
                  .map((d: any) => d?.fullName || d?.studentId || "Học viên")
                  .join(", ");
                driftNotice = ` ⚠️ Lưu ý: Điểm LMS đang khác bản Đã duyệt/Đã lưu của ${driftNames} (Bot giữ nguyên các bạn đó, thầy kiểm tra lại nếu cần).`;
              }
            }
          } catch (syncErr: any) {
            syncWarning = syncErr?.message || String(syncErr);
          }
        }
        if (cpScoreSyncSeqRef.current[studentId] === syncSeq) {
          await loadClassData(reqClassId, reqSessionId, { preserveLocalUnsavedEdits: true });
        }
        const scoreLabel = formatCpScoreDisplayUi(rounded);
        if (syncWarning) {
          setStatusMessage({
            type: "error",
            text: `Đã lưu điểm ${field === "theory" ? "Lý thuyết" : "Thực hành"} (${scoreLabel}/5.0) nhưng đồng bộ lại [ĐNL] thất bại: ${syncWarning}`,
          });
        } else {
          setStatusMessage({
            type: "success",
            text: `✅ Đã lưu điểm ${field === "theory" ? "Lý thuyết" : "Thực hành"} (${scoreLabel}/5.0) cho ${stu.fullName}.${driftNotice}`,
          });
        }
      }
    } finally {
      setIsSavingManualCpScore(false);
    }
  };

  const handleToggleTheoryQuestion = async (studentId: string, questionIndex: number) => {
    invalidateQuickFixProposal(studentId);
    const reqClassId = (classCode || classId).trim().toUpperCase();
    const reqSessionId = selectedSessionId.trim();
    if (
      !reqClassId ||
      !reqSessionId ||
      questionIndex < 0 ||
      questionIndex >= safeTheoryQuestionCountUi
    ) {
      return;
    }

    const stu = studentsRef.current.find((s) => s.studentId === studentId);
    if (!stu || !stu.checkpointData) return;

    const cp = stu.checkpointData;
    const baseResults =
      safeSanitizeTheoryQResUi((cp as any).theoryQuestionResults, safeTheoryQuestionCountUi) ||
      safeMapTheoryScoreToQResUi(cp.theoryScore) ||
      Array.from({ length: safeTheoryQuestionCountUi }, () => false);
    const nextResults = [...baseResults];
    nextResults[questionIndex] = !nextResults[questionIndex];
    const nextTheoryScore = safeComputeTheoryScoreFromQResUi(nextResults);
    if (nextTheoryScore === null) return;

    const nextCp: CheckpointStudentData = {
      ...cp,
      theoryScore: nextTheoryScore,
      theoryQuestionResults: nextResults,
      userEditedTheory: true,
      userEditedCompetency: Boolean(cp.userEditedCompetency),
      source: cp.userEditedCompetency ? "MANUAL_UI" : cp.source || "AUTO_PROCESS",
    };

    const nextPatch: Partial<StudentItem> = {
      checkpointData: nextCp,
    };
    if (
      stu.finalText &&
      stu.finalText.trim().length > 0 &&
      !stu.finalText.startsWith("Chưa đủ thông tin")
    ) {
      const headerLine = safeFormatCpHeaderUi({
        cpStage: nextCp.cpStage,
        theoryScore: nextCp.theoryScore,
        practiceScore: nextCp.practiceScore,
        competencyAverage: nextCp.competencyAverage ?? null,
        isLego: Boolean(nextCp.isLego ?? isLegoRoboticsClassCodeSafe(reqClassId)),
      });
      nextPatch.finalText = safeUpsertCpHeaderUi(stu.finalText, headerLine);
    }

    clearInlineCpDraftField(studentId, "theory");
    if (editingCompetencyStudentId === studentId) {
      setManualTheoryInput(formatCpScoreInputUi(nextTheoryScore));
    }

    const syncSeq = (cpScoreSyncSeqRef.current[studentId] =
      (cpScoreSyncSeqRef.current[studentId] || 0) + 1);
    const ok = await saveDraftToServer(studentId, nextPatch);
    if (
      ok &&
      !cp.userEditedCompetency &&
      cpScoreSyncSeqRef.current[studentId] === syncSeq &&
      activeClassIdRef.current === reqClassId &&
      activeSessionIdRef.current === reqSessionId
    ) {
      try {
        const syncRes = await fetch("/api/session-comments/checkpoint-sync", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            classCode: reqClassId,
            sessionId: reqSessionId,
            syncFromLms: false,
            forceRecalculate: false,
            targetStudentIds: [studentId],
          }),
        });
        const syncData = await syncRes.json().catch(() => null);
        if (
          syncRes.ok &&
          cpScoreSyncSeqRef.current[studentId] === syncSeq &&
          activeClassIdRef.current === reqClassId &&
          activeSessionIdRef.current === reqSessionId
        ) {
          await loadClassData(reqClassId, reqSessionId, { preserveLocalUnsavedEdits: true });
          if (
            Array.isArray(syncData?.lockedScoreDriftStudents) &&
            syncData.lockedScoreDriftStudents.length > 0
          ) {
            const otherDrifts = syncData.lockedScoreDriftStudents.filter(
              (d: any) => d?.studentId !== studentId
            );
            if (otherDrifts.length > 0) {
              const driftNames = otherDrifts
                .map((d: any) => d?.fullName || d?.studentId || "Học viên")
                .join(", ");
              setStatusMessage({
                type: "info",
                text: `⚠️ Lưu ý: Đã cập nhật câu Lý thuyết cho ${stu.fullName}. Điểm LMS hiện khác bản Đã duyệt/Đã lưu của ${driftNames} (Bot giữ nguyên các bạn đó, thầy kiểm tra lại nếu cần).`,
              });
            }
          }
        }
      } catch {}
    }
  };

  const handleResetTheoryQuestionPattern = async (studentId: string) => {
    invalidateQuickFixProposal(studentId);
    const stu = studentsRef.current.find((s) => s.studentId === studentId);
    if (!stu || !stu.checkpointData) return;
    const cp = stu.checkpointData;
    const nextCp: CheckpointStudentData = {
      ...cp,
      theoryQuestionResults: null,
    };
    await saveDraftToServer(studentId, { checkpointData: nextCp });
  };

  const extractCheckpointScoreConflictsFromSaveLmsResponse = (
    data: any
  ): CheckpointScoreConflictDetail[] => {
    const conflicts: CheckpointScoreConflictDetail[] = [];
    const seen = new Set<string>();
    const addConflict = (raw: any, fallbackRow?: any) => {
      const sid = String(raw?.studentId || fallbackRow?.studentId || "").trim();
      if (!sid || seen.has(sid)) return;
      seen.add(sid);
      const localStu = studentsRef.current.find((s) => s.studentId === sid);
      conflicts.push({
        code: "CHECKPOINT_SCORE_OVERWRITE_CONFIRM_REQUIRED",
        studentId: sid,
        fullName: String(
          raw?.fullName ||
            raw?.studentName ||
            fallbackRow?.fullName ||
            fallbackRow?.studentName ||
            localStu?.fullName ||
            sid
        ),
        liveTheoryScore:
          typeof raw?.liveTheoryScore === "number" && Number.isFinite(raw.liveTheoryScore)
            ? raw.liveTheoryScore
            : null,
        livePracticeScore:
          typeof raw?.livePracticeScore === "number" && Number.isFinite(raw.livePracticeScore)
            ? raw.livePracticeScore
            : null,
        localTheoryScore:
          typeof raw?.localTheoryScore === "number" && Number.isFinite(raw.localTheoryScore)
            ? raw.localTheoryScore
            : localStu?.checkpointData?.theoryScore ?? null,
        localPracticeScore:
          typeof raw?.localPracticeScore === "number" && Number.isFinite(raw.localPracticeScore)
            ? raw.localPracticeScore
            : localStu?.checkpointData?.practiceScore ?? null,
        reason:
          typeof raw?.reason === "string" && raw.reason.trim()
            ? raw.reason.trim()
            : typeof fallbackRow?.error === "string" && fallbackRow.error.trim()
              ? fallbackRow.error.trim()
              : "Điểm Kiểm tra trên Bot khác điểm hiện có trên LMS.",
      });
    };
    if (Array.isArray(data?.checkpointScoreConflicts)) {
      for (const c of data.checkpointScoreConflicts) addConflict(c);
    }
    if (Array.isArray(data?.data?.checkpointScoreConflicts)) {
      for (const c of data.data.checkpointScoreConflicts) addConflict(c);
    }
    if (Array.isArray(data?.data?.results)) {
      for (const r of data.data.results) {
        if (
          r?.errorCode === "CHECKPOINT_SCORE_OVERWRITE_CONFIRM_REQUIRED" ||
          r?.checkpointScoreConflict
        ) {
          addConflict(r.checkpointScoreConflict || r, r);
        }
      }
    }
    return conflicts;
  };

  // Push to LMS (Single, Selected, or All — with Phương án 1 Checkpoint Overwrite Confirmation)
  const handleSaveToLms = async (
    targetStudentId?: string,
    summaryContext?: { skippedInsufficientCount?: number; approveFailedCount?: number },
    overwriteOptions?: {
      studentIds?: string[];
      confirmOverwriteCheckpointStudentIds?: string[];
      confirmOverwriteCheckpointSnapshots?: Record<string, ConfirmOverwriteCheckpointSnapshot>;
      isOverwriteRetry?: boolean;
    }
  ): Promise<{ hadConflicts: boolean; success: boolean }> => {
    if (targetStudentId) {
      invalidateQuickFixProposal(targetStudentId);
      setSavingStudentId(targetStudentId);
    } else {
      invalidateQuickFixProposal();
      setIsSavingLms(true);
    }

    setStatusMessage({
      type: "info",
      text: overwriteOptions?.isOverwriteRetry
        ? `Đang xác nhận ghi đè điểm Checkpoint & lưu LMS (Buổi ${activeSessionNumber})...`
        : targetStudentId
          ? `Đang điền Summary + Homework và lưu 1 học sinh lên LMS (Buổi ${activeSessionNumber})...`
          : `Đang điền Summary + Homework và đẩy toàn bộ nhận xét đã duyệt lên LMS (Buổi ${activeSessionNumber})...`,
    });

    try {
      const normalizedClassId = classId.trim().toUpperCase();
      const normalizedClassCode = (classCode.trim() || classId.trim()).toUpperCase();
      const saveScopeKey =
        normalizedClassId && selectedSessionId
          ? `${normalizedClassId}::${selectedSessionId.trim()}`
          : "";
      const allowVerifiedSlotTopic =
        !isCurrentSyllabusPending ||
        (saveScopeKey !== "" && topicManualEditScopeRef.current === saveScopeKey) ||
        Boolean(String(activeSessionObj?.lmsTopic || "").trim());
      const reqBody: Record<string, any> = {
        classId: normalizedClassId,
        classCode: normalizedClassCode,
        sessionId: selectedSessionId,
        ...(allowVerifiedSlotTopic ? { topic: currentTopic } : {}),
        ...(!isCurrentSyllabusPending
          ? { keyKnowledge: currentKeyKnowledge, homeworkBrief: currentHomeworkBrief }
          : {}),
      };
      if (targetStudentId) {
        reqBody.studentId = targetStudentId;
      } else if (
        Array.isArray(overwriteOptions?.studentIds) &&
        overwriteOptions.studentIds.length > 0
      ) {
        reqBody.studentIds = overwriteOptions.studentIds;
      }
      if (
        Array.isArray(overwriteOptions?.confirmOverwriteCheckpointStudentIds) &&
        overwriteOptions.confirmOverwriteCheckpointStudentIds.length > 0
      ) {
        reqBody.confirmOverwriteCheckpointStudentIds =
          overwriteOptions.confirmOverwriteCheckpointStudentIds;
      }
      if (
        overwriteOptions?.confirmOverwriteCheckpointSnapshots &&
        Object.keys(overwriteOptions.confirmOverwriteCheckpointSnapshots).length > 0
      ) {
        reqBody.confirmOverwriteCheckpointSnapshots =
          overwriteOptions.confirmOverwriteCheckpointSnapshots;
      }

      const res = await fetch("/api/session-comments/save-lms", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(reqBody),
      });
      const data = await res.json();
      const conflicts = extractCheckpointScoreConflictsFromSaveLmsResponse(data);

      if (conflicts.length > 0) {
        const alreadyVerifiedCount = Number(data?.data?.verifiedCount || 0);
        setCheckpointOverwriteModal({
          classId: normalizedClassId,
          classCode: normalizedClassCode,
          sessionId: selectedSessionId,
          conflicts,
          alreadyVerifiedCount,
          summaryContext,
          driftedOnRetry: Boolean(overwriteOptions?.isOverwriteRetry),
        });
        setStatusMessage({
          type: overwriteOptions?.isOverwriteRetry ? "error" : "info",
          text: overwriteOptions?.isOverwriteRetry
            ? `⚠️ Điểm trên LMS vừa thay đổi trong lúc xác nhận (${conflicts.length} học viên) — vui lòng kiểm tra lại bảng so sánh trước khi ghi đè.`
            : `⚠️ Phát hiện ${conflicts.length} học viên đã có điểm Kiểm tra khác trên LMS${
                alreadyVerifiedCount > 0 ? ` (đã lưu ${alreadyVerifiedCount} bạn khác)` : ""
              } — vui lòng xác nhận ghi đè trong hộp thoại.`,
        });
        await loadClassData(normalizedClassId, selectedSessionId, {
          preserveLocalUnsavedEdits: true,
        });
        return { hadConflicts: true, success: false };
      }

      if (overwriteOptions?.isOverwriteRetry) {
        setCheckpointOverwriteModal(null);
      }

      if (data.success && data.data) {
        const batchRes = data.data;
        const verifiedCount = Number(batchRes.verifiedCount || 0);
        const skippedVerifiedCount = Number(batchRes.skippedVerifiedCount || 0);
        const lmsFailedCount = Number(batchRes.failedCount || 0);
        const totalErrors = lmsFailedCount + Number(summaryContext?.approveFailedCount || 0);
        const skippedCount = Number(summaryContext?.skippedInsufficientCount || 0);
        const skippedVerifiedNote =
          skippedVerifiedCount > 0
            ? ` (bỏ qua ${skippedVerifiedCount} bạn đã lưu LMS trước đó)`
            : "";

        if (verifiedCount === 0 && skippedVerifiedCount > 0 && totalErrors === 0) {
          setStatusMessage({
            type: "info",
            text:
              summaryContext !== undefined
                ? `Đã bỏ qua ${skippedVerifiedCount} học viên đã lưu LMS ✓${
                    skippedCount > 0 ? ` và ${skippedCount} bạn thiếu thông tin` : ""
                  } (Buổi ${activeSessionNumber}) — toàn bộ dữ liệu trên LMS đã khớp.`
                : `Đã bỏ qua ${skippedVerifiedCount} học viên đã ở trạng thái Đã lưu LMS ✓ (Buổi ${activeSessionNumber}) — không cần đẩy lại.`,
          });
        } else if (verifiedCount > 0 && totalErrors === 0) {
          setStatusMessage({
            type: "success",
            text:
              summaryContext !== undefined
                ? `Đã lưu ${verifiedCount} / Bỏ qua ${skippedCount} (thiếu thông tin) / Lỗi 0 (Buổi ${activeSessionNumber}): ${verifiedCount}/${batchRes.totalCandidates} học viên đã lưu LMS ✓!${skippedVerifiedNote}`
                : `Đã lưu & đối chiếu (Buổi ${activeSessionNumber}): ${verifiedCount}/${batchRes.totalCandidates} học viên đã lưu LMS ✓!${skippedVerifiedNote}`,
          });
        } else {
          const firstError =
            batchRes.results?.find((r: any) => r.error)?.error ||
            "Không tìm thấy nhận xét đã duyệt hoặc lỗi đối chiếu trên LMS";
          setStatusMessage({
            type: "error",
            text:
              summaryContext !== undefined
                ? `Đã lưu ${verifiedCount} / Bỏ qua ${skippedCount} (thiếu thông tin) / Lỗi ${totalErrors} (Buổi ${activeSessionNumber}): ${firstError}${skippedVerifiedNote}`
                : `Lưu LMS (Buổi ${activeSessionNumber}) không đạt (${verifiedCount}/${batchRes.totalCandidates} đã lưu): ${firstError}${skippedVerifiedNote}`,
          });
        }
        await loadClassData(normalizedClassId, selectedSessionId, {
          preserveLocalUnsavedEdits: true,
        });
        return { hadConflicts: false, success: totalErrors === 0 };
      } else {
        setStatusMessage({
          type: "error",
          text: `Lưu thất bại: ${data.error || "Không thể ghi nhận xét lên LMS"}`,
        });
        return { hadConflicts: false, success: false };
      }
    } catch (err: any) {
      setStatusMessage({ type: "error", text: `Lỗi kết nối: ${err.message}` });
      return { hadConflicts: false, success: false };
    } finally {
      setIsSavingLms(false);
      setSavingStudentId(null);
    }
  };

  const handleConfirmOverwriteCheckpointScores = async () => {
    const modal = checkpointOverwriteModal;
    if (!modal || modal.conflicts.length === 0 || isConfirmingCpOverwrite) return;
    const confirmedIds = modal.conflicts.map((c) => c.studentId);
    const snapshots: Record<string, ConfirmOverwriteCheckpointSnapshot> = {};
    for (const c of modal.conflicts) {
      if (
        typeof c.localTheoryScore === "number" &&
        Number.isFinite(c.localTheoryScore) &&
        typeof c.localPracticeScore === "number" &&
        Number.isFinite(c.localPracticeScore)
      ) {
        snapshots[c.studentId] = {
          liveTheoryScore: c.liveTheoryScore ?? null,
          livePracticeScore: c.livePracticeScore ?? null,
          localTheoryScore: c.localTheoryScore,
          localPracticeScore: c.localPracticeScore,
        };
      }
    }
    setIsConfirmingCpOverwrite(true);
    try {
      await handleSaveToLms(
        confirmedIds.length === 1 ? confirmedIds[0] : undefined,
        modal.summaryContext,
        {
          ...(confirmedIds.length > 1 ? { studentIds: confirmedIds } : {}),
          confirmOverwriteCheckpointStudentIds: confirmedIds,
          confirmOverwriteCheckpointSnapshots: snapshots,
          isOverwriteRetry: true,
        }
      );
    } finally {
      setIsConfirmingCpOverwrite(false);
    }
  };

  // Primary 1-click: Batch Approve eligible drafts + Push to LMS (S3.3)
  const handleApproveAndSaveLms = async () => {
    if (isSavingLms || isSyncingCheckpoint || isGeneratingAi || isApplyingClassroomLogs) {
      return;
    }
    setIsSavingLms(true);
    try {
      const flushedOk = await flushAllPendingDraftSaves();
      if (!flushedOk) return;

      const reqClassId = classId.trim().toUpperCase();
      const reqSessionId = selectedSessionId.trim();

      const presentOrLate = studentsRef.current.filter(
        (s) =>
          s.isActive !== false &&
          (!s.classId || s.classId.trim().toUpperCase() === reqClassId) &&
          (!s.sessionId || s.sessionId.trim() === reqSessionId) &&
          (s.attendanceStatus === "PRESENT" || s.attendanceStatus === "LATE")
      );

      const skippedInsufficientCount = presentOrLate.filter(
        (s) =>
          s.status === "INSUFFICIENT_INFO" ||
          !s.finalText ||
          !s.finalText.trim() ||
          s.finalText.trim().startsWith("Chưa đủ thông tin")
      ).length;

      const preExistingFailedCount = presentOrLate.filter(
        (s) => s.status === "FAILED" && !s.contentHash
      ).length;

      const batchApproval = await handleApproveAll({ silent: true });
      if (batchApproval.flushFailed) {
        return;
      }
      if (
        batchApproval.concurrentEditDetected ||
        Object.keys(debouncedPayloadsRef.current).length > 0 ||
        Object.keys(pendingSavePromisesRef.current).length > 0 ||
        Object.keys(unsavedDraftPatchRef.current).length > 0
      ) {
        const recoverySavedOk =
          (await flushAllPendingDraftSaves()) &&
          Object.keys(unsavedDraftPatchRef.current).length === 0;
        setStatusMessage({
          type: "error",
          text: recoverySavedOk
            ? "Phát hiện nhận xét bị chỉnh sửa trong lúc duyệt. Đã lưu lại bản nháp mới nhất — vui lòng kiểm tra và bấm 'Duyệt & Đẩy LMS' lại."
            : "Phát hiện nhận xét bị chỉnh sửa trong lúc duyệt nhưng lưu nháp phục hồi thất bại. Đang giữ bản mới trên màn hình — vui lòng kiểm tra và thử lại.",
        });
        return;
      }

      const readyForLmsCount = studentsRef.current.filter(
        (s) =>
          s.isActive !== false &&
          (!s.classId || s.classId.trim().toUpperCase() === reqClassId) &&
          (!s.sessionId || s.sessionId.trim() === reqSessionId) &&
          (s.attendanceStatus === "PRESENT" || s.attendanceStatus === "LATE") &&
          (s.status === "APPROVED" || (s.status === "FAILED" && Boolean(s.contentHash)))
      ).length;

      const alreadyVerifiedCount = studentsRef.current.filter(
        (s) =>
          s.isActive !== false &&
          (!s.classId || s.classId.trim().toUpperCase() === reqClassId) &&
          (!s.sessionId || s.sessionId.trim() === reqSessionId) &&
          (s.attendanceStatus === "PRESENT" || s.attendanceStatus === "LATE") &&
          s.status === "VERIFIED"
      ).length;

      const totalApproveErrors = batchApproval.failCount + preExistingFailedCount;

      if (readyForLmsCount === 0) {
        if (alreadyVerifiedCount > 0 && totalApproveErrors === 0) {
          setStatusMessage({
            type: "info",
            text: `Đã bỏ qua ${alreadyVerifiedCount} học viên đã ở trạng thái Đã lưu LMS ✓${
              skippedInsufficientCount > 0
                ? ` (${skippedInsufficientCount} bạn thiếu thông tin)`
                : ""
            } — không cần đẩy lại lên LMS.`,
          });
        } else {
          setStatusMessage({
            type: "error",
            text: `Đã lưu 0 / Bỏ qua ${skippedInsufficientCount} (thiếu thông tin) / Lỗi ${totalApproveErrors}: Chưa có học viên nào đủ điều kiện duyệt & đẩy LMS.`,
          });
        }
        return;
      }

      await handleSaveToLms(undefined, {
        skippedInsufficientCount,
        approveFailedCount: totalApproveErrors,
      });
    } finally {
      setIsSavingLms(false);
    }
  };

  // Single-row combined action: Approve (if needed) & Save to LMS (S3.4)
  const handleApproveAndSaveSingle = async (studentId: string) => {
    if (
      savingStudentId ||
      isSavingLms ||
      isSyncingCheckpoint ||
      isGeneratingAi ||
      isApplyingClassroomLogs
    ) {
      return;
    }
    setSavingStudentId(studentId);
    try {
      const flushedOk = await flushPendingDraftSave(studentId);
      if (!flushedOk) return;
      const current = studentsRef.current.find((s) => s.studentId === studentId);
      if (!current) return;

      const canRetryDirectly =
        current.status === "APPROVED" ||
        (current.status === "FAILED" && Boolean(current.contentHash));

      if (!canRetryDirectly) {
        const approvedOk = await handleApprove(studentId);
        if (!approvedOk) return;
      }

      await handleSaveToLms(studentId);
    } finally {
      setSavingStudentId(null);
    }
  };

  const handleRequestAiQuickFix = async (targetStudentId: string): Promise<boolean> => {
    const reqClassId = (classId || classCode || "").trim().toUpperCase();
    const reqClassCode = (classCode || reqClassId).trim().toUpperCase();
    const reqSessionId = selectedSessionId.trim();
    if (
      !reqClassId ||
      !reqSessionId ||
      activeClassIdRef.current !== reqClassId ||
      activeSessionIdRef.current !== reqSessionId
    ) {
      return false;
    }
    if (activeSessionNumber === 14) {
      return false;
    }
    if (quickFixLoadingByStudent[targetStudentId] || quickFixApplyingByStudent[targetStudentId]) {
      return false;
    }
    if (quickFixServerConflictRef.current[targetStudentId]) {
      setStatusMessage({
        type: "error",
        text: "Xung đột dữ liệu (409): Dữ liệu học viên đã được cập nhật ở tab/phiên khác. Bản nháp hiện tại của thầy vẫn được giữ nguyên — vui lòng bấm 'Đồng bộ' hoặc tải lại dữ liệu trước khi thử ✨ AI sửa nhanh lại.",
      });
      return false;
    }

    const flushedOk = await flushPendingDraftSave(targetStudentId);
    if (
      !flushedOk ||
      activeClassIdRef.current !== reqClassId ||
      activeSessionIdRef.current !== reqSessionId
    ) {
      return false;
    }

    const freshStu = studentsRef.current.find((s) => s.studentId === targetStudentId);
    if (
      !freshStu ||
      freshStu.isActive === false ||
      (freshStu.attendanceStatus !== "PRESENT" && freshStu.attendanceStatus !== "LATE")
    ) {
      return false;
    }

    const currentCommentText =
      freshStu.finalText && !freshStu.finalText.startsWith("Chưa đủ thông tin")
        ? freshStu.finalText
        : freshStu.strengths || freshStu.improvements || freshStu.actionPlan
        ? [
            `- **Điểm mạnh của học viên:** ${freshStu.strengths || ""}`,
            "",
            `- **Điểm cần cải thiện:** ${freshStu.improvements || ""}`,
            "",
            `- **Lời khuyên:** ${freshStu.actionPlan || ""}`,
          ].join("\n")
        : "";

    if (!currentCommentText.trim()) {
      setStatusMessage({
        type: "info",
        text: "Học viên chưa có nội dung nhận xét để AI sửa nhanh. Hãy bấm '✨ AI riêng' để soạn mới.",
      });
      return false;
    }

    const allClassNames = studentsRef.current
      .map((s) => String(s.fullName || "").trim())
      .filter(Boolean);
    const qcBefore = safeInspectSessionCommentQc({
      commentText: currentCommentText,
      attendanceStatus: freshStu.attendanceStatus,
      isActive: freshStu.isActive,
      sessionNumber: activeSessionNumber,
      classCode: reqClassCode,
      isCheckpointSession: isCurrentSessionCheckpoint,
      checkpointSessions: effectiveCheckpointSessions,
      checkpointData: freshStu.checkpointData || null,
      allowedNames: allClassNames,
    });
    const textFixableWarnings = qcBefore.warnings.filter((w) => w.category === "TEXT_FIXABLE");
    if (textFixableWarnings.length === 0) {
      setStatusMessage({
        type: "info",
        text: "Không có lỗi câu chữ cần AI sửa nhanh (cảnh báo điểm Kiểm tra cần đồng bộ/nhập trực tiếp).",
      });
      return false;
    }

    const navEpoch = scopeNavEpochRef.current;
    const reqSeq = (quickFixReqSeqRef.current[targetStudentId] =
      (quickFixReqSeqRef.current[targetStudentId] || 0) + 1);
    const editVersionAtRequest = studentEditVersionRef.current[targetStudentId] || 0;
    const serverMetaAtRequest = studentServerMetaRef.current[targetStudentId];
    const clientRowVerAtRequest = serverMetaAtRequest?.rowVer ?? 0;
    const clientFieldBaseMapAtRequest: Record<string, number> = {
      strengths: serverMetaAtRequest?.fields?.strengths?.ver ?? 0,
      improvements: serverMetaAtRequest?.fields?.improvements?.ver ?? 0,
      actionPlan: serverMetaAtRequest?.fields?.actionPlan?.ver ?? 0,
      finalText: serverMetaAtRequest?.fields?.finalText?.ver ?? 0,
    };
    const clientStatusAtRequest = String(freshStu.status || "DRAFT").trim().toUpperCase();
    const clientReconciliationAlertAtRequest = freshStu.reconciliationAlert ?? null;
    const clientFinalTextAtRequest = String(freshStu.finalText || "");
    const clientTeacherNoteAtRequest = String(freshStu.teacherNote || "");
    const clientQuickTagsKeyAtRequest = JSON.stringify(
      Array.isArray(freshStu.quickTags) ? freshStu.quickTags : []
    );
    const clientAttendanceAtRequest = String(freshStu.attendanceStatus || "UNKNOWN");
    const clientCheckpointKeyAtRequest = serializeCheckpointPinForUi(freshStu.checkpointData);

    setQuickFixLoadingByStudent((prev) => ({ ...prev, [targetStudentId]: true }));
    setStatusMessage({
      type: "info",
      text: `Đang tạo đề xuất ✨ AI sửa nhanh cho ${freshStu.fullName} (chế độ xem trước — chưa ghi đè bản gốc)...`,
    });

    try {
      const res = await fetch("/api/session-comments/generate-ai", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          mode: "quick_fix",
          usePriorMemory: usePriorMemoryForAi,
          session: {
            classId: reqClassId,
            classCode: reqClassCode,
            sessionId: reqSessionId,
            sessionNumber: activeSessionNumber,
            topic: currentTopic,
            keyKnowledge: currentKeyKnowledge,
            isCheckpointSession: isCurrentSessionCheckpoint,
            usePriorMemory: usePriorMemoryForAi,
          },
          student: {
            studentId: freshStu.studentId,
            fullName: freshStu.fullName,
            isActive: true,
            attendanceStatus: freshStu.attendanceStatus,
            quickTags: Array.isArray(freshStu.quickTags) ? freshStu.quickTags : [],
            teacherNote: clientTeacherNoteAtRequest,
            currentCommentText,
            checkpointData: freshStu.checkpointData || null,
            expectedRowVer: clientRowVerAtRequest,
            status: clientStatusAtRequest,
            reconciliationAlert: clientReconciliationAlertAtRequest,
          },
          qcWarnings: textFixableWarnings,
          allClassStudentNames: allClassNames,
        }),
      });
      const data = typeof res?.json === "function" ? await res.json().catch(() => null) : null;

      // Strict stale proposal check (Q06): discard automatically on any navigation, edit, or state change
      const latestStu = studentsRef.current.find((s) => s.studentId === targetStudentId);
      const isStale =
        navEpoch !== scopeNavEpochRef.current ||
        reqSeq !== quickFixReqSeqRef.current[targetStudentId] ||
        activeClassIdRef.current !== reqClassId ||
        activeSessionIdRef.current !== reqSessionId ||
        (studentEditVersionRef.current[targetStudentId] || 0) !== editVersionAtRequest ||
        !latestStu ||
        String(latestStu.finalText || "") !== clientFinalTextAtRequest ||
        String(latestStu.teacherNote || "") !== clientTeacherNoteAtRequest ||
        JSON.stringify(Array.isArray(latestStu.quickTags) ? latestStu.quickTags : []) !==
          clientQuickTagsKeyAtRequest ||
        String(latestStu.attendanceStatus || "UNKNOWN") !== clientAttendanceAtRequest ||
        String(latestStu.status || "DRAFT").trim().toUpperCase() !== clientStatusAtRequest ||
        (latestStu.reconciliationAlert ?? null) !== clientReconciliationAlertAtRequest ||
        serializeCheckpointPinForUi(latestStu.checkpointData) !== clientCheckpointKeyAtRequest ||
        (studentServerMetaRef.current[targetStudentId]?.rowVer ?? 0) !== clientRowVerAtRequest;

      if (isStale) {
        return false;
      }

      const isHttpOk = res?.ok !== false && !(typeof res?.status === "number" && res.status >= 400);
      if (!isHttpOk || !data?.success || !data?.proposal?.formattedFullComment) {
        setStatusMessage({
          type: "error",
          text:
            data?.rejectedReason ||
            data?.error ||
            `Đề xuất AI sửa nhanh cho ${freshStu.fullName} không đạt kiểm tra an toàn — giữ nguyên bản gốc.`,
        });
        return false;
      }

      setQuickFixProposals((prev) => ({
        ...prev,
        [targetStudentId]: {
          studentId: targetStudentId,
          classId: reqClassId,
          sessionId: reqSessionId,
          navEpoch,
          requestSeq: reqSeq,
          editVersionAtRequest,
          originalText: currentCommentText,
          proposal: {
            strengths: String(data.proposal.strengths || ""),
            improvements: String(data.proposal.improvements || ""),
            actionPlan: String(data.proposal.actionPlan || ""),
            formattedFullComment: String(data.proposal.formattedFullComment || ""),
          },
          remainingWarnings: Array.isArray(data.remainingWarnings) ? data.remainingWarnings : [],
          contextPin: data.contextPin || {
            classId: reqClassId,
            sessionId: reqSessionId,
            studentId: targetStudentId,
            expectedRowVer: clientRowVerAtRequest,
            expectedStatus: clientStatusAtRequest,
            expectedReconciliationAlert: clientReconciliationAlertAtRequest,
            expectedDraftTextHash: "",
            expectedTeacherNoteHash: "",
            expectedQuickTagsHash: "",
            expectedAttendanceStatus: clientAttendanceAtRequest,
            expectedCheckpointCoreHash: null,
          },
          clientRowVerAtRequest,
          clientFieldBaseMapAtRequest,
          clientStatusAtRequest,
          clientReconciliationAlertAtRequest,
          clientFinalTextAtRequest,
          clientTeacherNoteAtRequest,
          clientQuickTagsKeyAtRequest,
          clientAttendanceAtRequest,
          clientCheckpointKeyAtRequest,
        },
      }));
      setStatusMessage({
        type: "info",
        text: `Đã có đề xuất ✨ AI sửa nhanh cho ${freshStu.fullName}. Thầy xem đối chiếu bên dưới rồi bấm '✓ Áp dụng' hoặc '✕ Bỏ qua'.`,
      });
      return true;
    } catch (err: any) {
      if (
        navEpoch === scopeNavEpochRef.current &&
        reqSeq === quickFixReqSeqRef.current[targetStudentId]
      ) {
        setStatusMessage({
          type: "error",
          text: `Lỗi khi gọi AI sửa nhanh: ${err?.message || String(err)}`,
        });
      }
      return false;
    } finally {
      setQuickFixLoadingByStudent((prev) => {
        if (!prev[targetStudentId]) return prev;
        const next = { ...prev };
        delete next[targetStudentId];
        return next;
      });
    }
  };

  const handleDiscardQuickFixProposal = (targetStudentId: string) => {
    invalidateQuickFixProposal(targetStudentId);
  };

  const handleApplyQuickFixProposal = async (targetStudentId: string): Promise<boolean> => {
    const prop = quickFixProposalsRef.current[targetStudentId];
    if (!prop || quickFixApplyingByStudent[targetStudentId]) return false;

    if (quickFixServerConflictRef.current[targetStudentId]) {
      invalidateQuickFixProposal(targetStudentId);
      setStatusMessage({
        type: "error",
        text: "Xung đột dữ liệu (409): Dữ liệu học viên đã được cập nhật ở tab/phiên khác. Bản nháp hiện tại của thầy vẫn được giữ nguyên — vui lòng bấm 'Đồng bộ' hoặc tải lại dữ liệu trước khi thử ✨ AI sửa nhanh lại.",
      });
      return false;
    }

    const latestStu = studentsRef.current.find((s) => s.studentId === targetStudentId);
    const hasPendingLocalEdit =
      Boolean(debouncedPayloadsRef.current[targetStudentId]) ||
      Boolean(unsavedDraftPatchRef.current[targetStudentId]);
    const isStaleLocally =
      prop.navEpoch !== scopeNavEpochRef.current ||
      activeClassIdRef.current !== prop.classId ||
      activeSessionIdRef.current !== prop.sessionId ||
      hasPendingLocalEdit ||
      (studentEditVersionRef.current[targetStudentId] || 0) !== prop.editVersionAtRequest ||
      !latestStu ||
      String(latestStu.finalText || "") !== prop.clientFinalTextAtRequest ||
      String(latestStu.teacherNote || "") !== prop.clientTeacherNoteAtRequest ||
      JSON.stringify(Array.isArray(latestStu.quickTags) ? latestStu.quickTags : []) !==
        prop.clientQuickTagsKeyAtRequest ||
      String(latestStu.attendanceStatus || "UNKNOWN") !== prop.clientAttendanceAtRequest ||
      String(latestStu.status || "DRAFT").trim().toUpperCase() !== prop.clientStatusAtRequest ||
      (latestStu.reconciliationAlert ?? null) !== prop.clientReconciliationAlertAtRequest ||
      serializeCheckpointPinForUi(latestStu.checkpointData) !== prop.clientCheckpointKeyAtRequest ||
      (studentServerMetaRef.current[targetStudentId]?.rowVer ?? 0) !== prop.clientRowVerAtRequest;

    if (isStaleLocally) {
      invalidateQuickFixProposal(targetStudentId);
      setStatusMessage({
        type: "error",
        text: "Đề xuất AI đã hết hiệu lực do dữ liệu vừa thay đổi. Bản nháp hiện tại của thầy được giữ nguyên.",
      });
      return false;
    }

    const applyEditRev = ++editSequenceRef.current;
    studentEditVersionRef.current[targetStudentId] = applyEditRev;
    setQuickFixApplyingByStudent((prev) => ({ ...prev, [targetStudentId]: true }));

    try {
      const res = await fetch("/api/session-comments/save-draft", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Client-Instance": clientInstanceIdRef.current,
          "X-Edit-Revision": String(applyEditRev),
          "X-Base-Revision": String(prop.clientRowVerAtRequest),
        },
        body: JSON.stringify({
          applyAiProposal: true,
          classId: prop.classId,
          sessionId: prop.sessionId,
          studentId: prop.studentId,
          strengths: prop.proposal.strengths,
          improvements: prop.proposal.improvements,
          actionPlan: prop.proposal.actionPlan,
          finalText: prop.proposal.formattedFullComment,
          status: "DRAFT",
          clientInstanceId: clientInstanceIdRef.current,
          clientRevision: applyEditRev,
          expectedRowVer: prop.contextPin.expectedRowVer ?? prop.clientRowVerAtRequest,
          fieldBaseMap: prop.clientFieldBaseMapAtRequest,
          contextPin: prop.contextPin,
        }),
      });
      const data = typeof res?.json === "function" ? await res.json().catch(() => null) : null;

      if (
        prop.navEpoch !== scopeNavEpochRef.current ||
        activeClassIdRef.current !== prop.classId ||
        activeSessionIdRef.current !== prop.sessionId
      ) {
        return false;
      }

      // HTTP 409 Conflict (e.g. another tab saved, score drifted, or L15 alert changed):
      // Keep teacher's current text untouched, discard stale proposal, pin studentServerMetaRef at Tab A's loaded version!
      const isConflict =
        res?.status === 409 ||
        data?.conflict === true ||
        data?.applied === false;
      if (
        isConflict ||
        res?.ok === false ||
        !data?.success
      ) {
        invalidateQuickFixProposal(targetStudentId);
        if (isConflict) {
          // UI-4: NEVER overwrite studentServerMetaRef with Tab B's newer rowVer while Tab A still holds stale text on screen!
          quickFixServerConflictRef.current[targetStudentId] = true;
        }
        if (data?.reconciliationAlert !== undefined) {
          setStudents((prev) =>
            prev.map((s) =>
              s.studentId === targetStudentId
                ? { ...s, reconciliationAlert: data.reconciliationAlert ?? null }
                : s
            )
          );
        }
        setStatusMessage({
          type: "error",
          text: isConflict
            ? "Xung đột dữ liệu (409): Dữ liệu học viên đã được cập nhật ở tab/phiên khác. Bản nháp hiện tại của thầy vẫn được giữ nguyên — vui lòng bấm 'Đồng bộ' hoặc tải lại dữ liệu trước khi thử ✨ AI sửa nhanh lại."
            : data?.error ||
              "Không thể áp dụng đề xuất AI sửa nhanh. Bản nháp hiện tại của thầy được giữ nguyên.",
        });
        return false;
      }

      if (data?.versionMeta) {
        const prevMeta = studentServerMetaRef.current[targetStudentId];
        const curRowVer = prevMeta?.rowVer ?? 0;
        const incomingRowVer =
          typeof data.versionMeta.rowVer === "number" && Number.isFinite(data.versionMeta.rowVer)
            ? data.versionMeta.rowVer
            : curRowVer;
        if (incomingRowVer >= curRowVer) {
          studentServerMetaRef.current[targetStudentId] = data.versionMeta;
        }
      }

      // UI-2: Re-check edit version after async apply fetch resolves!
      // If teacher typed new text while `✓ Áp dụng` was in flight, preserve their newer text!
      if ((studentEditVersionRef.current[targetStudentId] || 0) !== applyEditRev) {
        invalidateQuickFixProposal(targetStudentId);
        setStatusMessage({
          type: "info",
          text: `Đã giữ nguyên nội dung thầy vừa sửa mới cho ${latestStu.fullName} (không ghi đè bằng đề xuất AI cũ) và đang tự động lưu bản nháp mới nhất.`,
        });
        return false;
      }

      delete quickFixServerConflictRef.current[targetStudentId];

      // Atomic 4-field update; NEVER auto-approve or auto-push; preserves L15 reconciliationAlert!
      setStudents((prev) =>
        prev.map((s) => {
          if (s.studentId !== targetStudentId) return s;
          return {
            ...s,
            strengths: prop.proposal.strengths,
            improvements: prop.proposal.improvements,
            actionPlan: prop.proposal.actionPlan,
            finalText: prop.proposal.formattedFullComment,
            status: "DRAFT",
            contentHash: undefined,
            reconciliationAlert:
              data?.reconciliationAlert !== undefined
                ? data.reconciliationAlert
                : s.reconciliationAlert ?? null,
          };
        })
      );
      invalidateQuickFixProposal(targetStudentId);
      setStatusMessage({
        type: "success",
        text: `Đã áp dụng đề xuất ✨ AI sửa nhanh cho ${latestStu.fullName} vào bản nháp (chưa tự duyệt hoặc đẩy LMS).`,
      });
      return true;
    } catch (err: any) {
      setStatusMessage({
        type: "error",
        text: `Lỗi khi áp dụng đề xuất AI sửa nhanh: ${err?.message || String(err)}`,
      });
      return false;
    } finally {
      setQuickFixApplyingByStudent((prev) => {
        if (!prev[targetStudentId]) return prev;
        const next = { ...prev };
        delete next[targetStudentId];
        return next;
      });
    }
  };

  const handleDismissReconciliationAlert = async (targetStudentId: string): Promise<boolean> => {
    const reqClassId = (classId || classCode || "").trim().toUpperCase();
    const reqSessionId = selectedSessionId.trim();
    if (!reqClassId || !reqSessionId || dismissingAlertByStudent[targetStudentId]) {
      return false;
    }
    invalidateQuickFixProposal(targetStudentId);
    const targetStu = studentsRef.current.find((s) => s.studentId === targetStudentId);
    if (!targetStu) return false;

    const reqStatus =
      targetStu.status === "WAITING_APPROVAL"
        ? "WAITING_APPROVAL"
        : targetStu.status === "FAILED"
        ? "FAILED"
        : targetStu.status === "INSUFFICIENT_INFO"
        ? "INSUFFICIENT_INFO"
        : "DRAFT";

    setDismissingAlertByStudent((prev) => ({ ...prev, [targetStudentId]: true }));
    try {
      const res = await fetch("/api/session-comments/save-draft", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          classId: reqClassId,
          sessionId: reqSessionId,
          studentId: targetStudentId,
          status: reqStatus,
          clearReconciliationAlert: true,
        }),
      });
      const data = typeof res?.json === "function" ? await res.json().catch(() => null) : null;
      const isHttpOk = res?.ok !== false && !(typeof res?.status === "number" && res.status >= 400);
      if (!isHttpOk || !data?.success) {
        setStatusMessage({
          type: "error",
          text: data?.error || "Không thể gỡ cảnh báo đối chiếu LMS.",
        });
        return false;
      }
      if (data?.versionMeta) {
        studentServerMetaRef.current[targetStudentId] = data.versionMeta;
      }
      setStudents((prev) =>
        prev.map((s) =>
          s.studentId === targetStudentId
            ? { ...s, reconciliationAlert: null }
            : s
        )
      );
      setStatusMessage({
        type: "info",
        text: `Đã xác nhận đối chiếu cảnh báo LMS cho ${targetStu.fullName}.`,
      });
      return true;
    } catch (err: any) {
      setStatusMessage({
        type: "error",
        text: `Lỗi khi gỡ cảnh báo đối chiếu: ${err?.message || String(err)}`,
      });
      return false;
    } finally {
      setDismissingAlertByStudent((prev) => {
        if (!prev[targetStudentId]) return prev;
        const next = { ...prev };
        delete next[targetStudentId];
        return next;
      });
    }
  };

  const formatBtvnNeedsReviewReasonUi = (reason?: string | null): string => {
    if (typeof sharedFormatBtvnNeedsReviewReasonVi === "function") {
      return sharedFormatBtvnNeedsReviewReasonVi(reason);
    }
    const trimmed = String(reason || "").normalize("NFC").trim();
    if (!trimmed) return "Cần đối chiếu trên LMS";
    if (/^[A-Z][A-Z0-9_]{2,}$/.test(trimmed)) return "Cần đối chiếu lại trên LMS";
    return trimmed;
  };

  const copyTextViaExecCommandFallback = (textToCopy: string): boolean => {
    if (
      typeof document === "undefined" ||
      typeof document.createElement !== "function" ||
      typeof document.execCommand !== "function" ||
      !document.body ||
      typeof document.body.appendChild !== "function"
    ) {
      return false;
    }
    const prevActive =
      document.activeElement &&
      typeof (document.activeElement as HTMLElement).focus === "function"
        ? (document.activeElement as HTMLElement)
        : null;
    let textarea: HTMLTextAreaElement | null = null;
    try {
      textarea = document.createElement("textarea");
      textarea.value = textToCopy;
      if (typeof textarea.setAttribute === "function") {
        textarea.setAttribute("readonly", "");
      }
      textarea.readOnly = true;
      if (textarea.style) {
        textarea.style.position = "fixed";
        textarea.style.top = "-9999px";
        textarea.style.left = "-9999px";
        textarea.style.opacity = "0";
        textarea.style.pointerEvents = "none";
      }
      document.body.appendChild(textarea);
      if (typeof textarea.focus === "function") {
        textarea.focus();
      }
      if (typeof textarea.select === "function") {
        textarea.select();
      }
      if (typeof textarea.setSelectionRange === "function") {
        textarea.setSelectionRange(0, textToCopy.length);
      }
      return document.execCommand("copy") === true;
    } catch {
      return false;
    } finally {
      if (textarea) {
        try {
          if (typeof textarea.remove === "function") {
            textarea.remove();
          } else if (
            textarea.parentNode &&
            typeof textarea.parentNode.removeChild === "function"
          ) {
            textarea.parentNode.removeChild(textarea);
          } else if (document.body && typeof document.body.removeChild === "function") {
            document.body.removeChild(textarea);
          }
        } catch {
          // Ignore DOM cleanup error
        }
      }
      if (prevActive) {
        try {
          prevActive.focus();
        } catch {
          // Ignore focus restore error
        }
      }
    }
  };

  const copyToClipboard = async (text: string, studentId?: string): Promise<boolean> => {
    const cleanText = studentId
      ? text.replace(/^\s*\*\*[^*\n]+\*\*\s*\r?\n+(?=\s*[-•*]\s*\*\*Điểm mạnh)/i, "")
      : text;
    let copied = false;
    let primaryError: any = null;

    if (
      typeof navigator !== "undefined" &&
      navigator?.clipboard &&
      typeof navigator.clipboard.writeText === "function"
    ) {
      try {
        await navigator.clipboard.writeText(cleanText);
        copied = true;
      } catch (err: any) {
        primaryError = err;
      }
    } else {
      primaryError = new Error("Trình duyệt không hỗ trợ hoặc đã chặn quyền Clipboard.");
    }

    if (!copied) {
      copied = copyTextViaExecCommandFallback(cleanText);
    }

    if (copied) {
      if (studentId) {
        setCopiedStudentId(studentId);
        setTimeout(() => setCopiedStudentId(null), 2000);
      } else {
        setCopiedZalo(true);
        setTimeout(() => setCopiedZalo(false), 2000);
      }
      return true;
    }

    if (studentId) {
      setCopiedStudentId((prev) => (prev === studentId ? null : prev));
    } else {
      setCopiedZalo(false);
    }
    setStatusMessage({
      type: "error",
      text: `Không thể sao chép vào Clipboard: ${
        primaryError?.message ||
        "Trình duyệt từ chối quyền truy cập. Thầy vui lòng bôi đen và nhấn Ctrl+C."
      }`,
    });
    return false;
  };

  const classStudentNamesForQc = students
    .map((s) => String(s.fullName || "").trim())
    .filter(Boolean);
  const summaryTextForQc = [
    String(currentTopic || "").trim(),
    ...(Array.isArray(currentKeyKnowledge) ? currentKeyKnowledge : [])
      .map((k) => String(k || "").trim())
      .filter(Boolean),
  ]
    .filter(Boolean)
    .join("\n");
  const sessionSummaryQc =
    selectedSessionId && sessions.length > 0
      ? safeInspectSessionSummaryQc(summaryTextForQc, {
          allowedNames: classStudentNamesForQc,
        })
      : null;
  const hasExactStudyMaterialsUrlInZalo =
    Boolean(effectiveStudyMaterialsUrl) &&
    safeDoesZaloTextContainExactUrl(zaloBroadcastText, effectiveStudyMaterialsUrl);
  const activeSessionDate =
    activeSessionObj?.date || activeSessionObj?.sessionDate || activeSessionObj?.scheduledDate || "";
  const isPart3MediaEffective =
    zaloIncludePart3Media !== undefined
      ? zaloIncludePart3Media
      : Boolean(effectiveStudyMaterialsUrl);

  const verifiedSlideUrl = String(verifiedMatchedSyllabusSess?.slideUrl || "").trim();
  const verifiedStudentBookUrl = String(verifiedMatchedCourse?.studentBookUrl || "").trim();
  const verifiedReviewDocUrl = String(verifiedMatchedSyllabusSess?.reviewDocUrl || "").trim();
  const verifiedReviewDocLabel = String(verifiedMatchedSyllabusSess?.reviewDocLabel || "").trim();
  const verifiedBuildGuides = Array.isArray(verifiedMatchedSyllabusSess?.buildGuides)
    ? verifiedMatchedSyllabusSess!.buildGuides.filter(
        (g) => Boolean(g && typeof g.url === "string" && g.url.trim())
      )
    : [];
  const hasVerifiedSessionResources = Boolean(
    verifiedSlideUrl ||
      verifiedStudentBookUrl ||
      verifiedReviewDocUrl ||
      verifiedBuildGuides.length > 0
  );

  const verifiedParentQuestionsList = Array.isArray(
    verifiedMatchedSyllabusSess?.parentDiscussionQuestions
  )
    ? verifiedMatchedSyllabusSess!.parentDiscussionQuestions
        .map((q) => String(q || "").trim())
        .filter(Boolean)
    : [];
  const verifiedStudentBookPagesText = String(
    verifiedMatchedSyllabusSess?.studentBookPages || ""
  ).trim();
  const hasConfirmedZaloPart2Btvn = Boolean(
    zaloBtvnPart2Text.trim() ||
      zaloBroadcastText.includes("📊 TÌNH TRẠNG BÀI TẬP VỀ NHÀ:")
  );

  const needsLegoSyllabusSelection = Boolean(
    normalizedActiveCode &&
      !matchedCourseForActiveClass &&
      (activeCourseResolution.status === "NEEDS_SELECTION" ||
        matchedCourseResolutionFromApi?.status === "NEEDS_SELECTION")
  );
  const legoCandidateCourseCodes =
    activeCourseResolution.candidateCourseCodes.length > 0
      ? activeCourseResolution.candidateCourseCodes
      : Array.isArray(matchedCourseResolutionFromApi?.candidateCourseCodes) &&
          matchedCourseResolutionFromApi!.candidateCourseCodes.length > 0
        ? matchedCourseResolutionFromApi!.candidateCourseCodes
        : syllabusList
            .filter((c) => isLegoRoboticsClassCodeSafe(c.courseCode))
            .map((c) => c.courseCode);

  const requestZaloTemplateChange = (label: string, applyFn: () => void) => {
    setPendingZaloExtractReview(null);
    if (isZaloManuallyEditedRef.current) {
      setPendingZaloTemplateChange({
        label,
        apply: () => {
          restoredManualLockRef.current = "";
          setIsZaloManuallyEdited(false);
          setPendingZaloExtractReview(null);
          applyFn();
          setPendingZaloTemplateChange(null);
        },
      });
      return;
    }
    setPendingZaloTemplateChange(null);
    applyFn();
  };

  const handleCopyZaloRich = async () => {
    setIsZaloCopyMenuOpen(false);
    const res = await safeCopyZaloToClipboard(zaloBroadcastText, "rich");
    if (res.ok && res.actualMode === "rich") {
      setCopiedZalo(true);
      setTimeout(() => setCopiedZalo(false), 2000);
      setZaloCopyNotice({
        type: "success",
        text: "🎨 Đã sao chép Zalo có màu (dán trực tiếp vào Zalo PC giữ màu nổi bật).",
      });
      return;
    }
    if (res.ok && res.fallbackUsed) {
      setCopiedZalo(true);
      setTimeout(() => setCopiedZalo(false), 2000);
      setZaloCopyNotice({
        type: "warning",
        text: `⚠️ Trình duyệt không hỗ trợ copy màu HTML — đã tự chuyển sang copy văn bản thuần.${
          res.error ? ` (${res.error})` : ""
        }`,
      });
      return;
    }
    setCopiedZalo(false);
    setZaloCopyNotice({
      type: "error",
      text: `❌ Không thể sao chép vào Clipboard: ${res.error || "Trình duyệt từ chối quyền."}`,
    });
  };

  const handleCopyZaloNewHomeworkOnly = async () => {
    setIsZaloCopyMenuOpen(false);
    const rosterNames = (studentsRef.current || students || [])
      .map((s) => String(s?.fullName || "").trim())
      .filter(Boolean);
    const curCode = (classId || classCode || "").trim().toUpperCase();
    const curSess = selectedSessionId.trim();
    const curScopeKey = curCode && curSess ? `${curCode}::${curSess}` : "";
    const normalizeForCompare = (s: string) =>
      String(s || "").replace(/\r\n/g, "\n").replace(/\r/g, "\n").trim();
    const currentText = zaloBroadcastTextRef.current;
    const autoFullText = buildAutoZaloBroadcastText();
    const isManuallyEditedNow =
      isZaloManuallyEditedRef.current ||
      isZaloManuallyEdited ||
      Boolean(curScopeKey && restoredManualLockRef.current === curScopeKey) ||
      (Boolean(currentText.trim()) &&
        normalizeForCompare(currentText) !== normalizeForCompare(autoFullText));

    if (!isManuallyEditedNow) {
      const autoNewHomeworkBlock = buildAutoZaloNewHomeworkBlockUi();
      if (!autoNewHomeworkBlock.trim()) {
        setPendingZaloExtractReview(null);
        setZaloCopyNotice({
          type: "warning",
          text: "Thông báo hiện tại không có mục Bài tập mới để tách.",
        });
        return;
      }
      const verifiedAuto = safeExtractZaloNewHomeworkOnly(autoNewHomeworkBlock, {
        classRosterNames: rosterNames,
      });
      if (verifiedAuto.ok && !verifiedAuto.ambiguous && verifiedAuto.text) {
        setPendingZaloExtractReview(null);
        const ok = await copyToClipboard(verifiedAuto.text);
        if (ok) {
          setZaloCopyNotice({
            type: "success",
            text: "📝 Đã sao chép riêng mục Bài tập mới & hạn nộp (tuyệt đối không kèm tên HS BTVN cũ).",
          });
        } else {
          setZaloCopyNotice({
            type: "error",
            text: "❌ Không thể sao chép mục Bài tập mới vào Clipboard.",
          });
        }
        return;
      }
      setZaloCopyNotice(null);
      setPendingZaloExtractReview({
        mode: "new_homework",
        text: "",
        ambiguous: true,
        reason:
          verifiedAuto.reason ||
          "Không xác minh chắc chắn ranh giới mục Bài tập mới. Vui lòng bôi đen chọn thủ công để tránh sao chép nhầm.",
      });
      return;
    }

    // Manually edited or restored edited draft -> ALWAYS require preview review & explicit confirmation (0 silent copy)
    setZaloCopyNotice(null);
    const extracted = safeExtractZaloNewHomeworkOnly(currentText, {
      classRosterNames: rosterNames,
    });
    if (extracted.ok && !extracted.ambiguous && extracted.text) {
      setPendingZaloExtractReview({
        mode: "new_homework",
        text: extracted.text,
        ambiguous: false,
        reason:
          "Tin nhắn Zalo đã sửa tay hoặc khôi phục từ bản nháp — thầy vui lòng xem kỹ đoạn Bài tập mới bên dưới rồi bấm xác nhận để sao chép.",
      });
      return;
    }
    if (extracted.ambiguous) {
      setPendingZaloExtractReview({
        mode: "new_homework",
        text: "",
        ambiguous: true,
        reason:
          extracted.reason ||
          "Không xác định chắc chắn ranh giới mục Bài tập mới sau khi sửa tay. Vui lòng bôi đen chọn thủ công phần Bài tập mới để tránh sao chép nhầm tên học sinh.",
      });
      return;
    }
    setPendingZaloExtractReview(null);
    setZaloCopyNotice({
      type: "warning",
      text: extracted.reason || "Thông báo hiện tại không có mục Bài tập mới để tách.",
    });
  };

  const handleOpenCopyWithOldBtvnReview = () => {
    setIsZaloCopyMenuOpen(false);
    const part2Res = safeExtractZaloOldBtvnStatusOnly(zaloBroadcastText);
    const previewPart2 = part2Res.ok && part2Res.text ? part2Res.text : zaloBtvnPart2Text.trim();
    setPendingZaloExtractReview({
      mode: "old_btvn",
      text: previewPart2 || zaloBroadcastText,
      ambiguous: Boolean(part2Res.ambiguous && !previewPart2),
      reason: part2Res.reason,
    });
  };

  return (
    <div className="space-y-6">
      <div className="space-y-4">
      {/* 1. Hero Header & Class Selector (Neo-Brutalism) */}
      <div className="mindx-hero p-4 sm:p-5 rounded-2xl transition-all">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <span className="neo-title-icon w-10 h-10 rounded-xl flex items-center justify-center text-xl shrink-0">
              📝
            </span>
            <h1 className="text-xl sm:text-2xl font-black tracking-tight">
              Nhận xét Buổi học &amp; Zalo
            </h1>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {/* Hero ClassPicker theme fixtures: className="bg-transparent text-sm font-extrabold text-slate-900 dark:text-white focus:outline-none min-w-[180px] max-w-[320px] cursor-pointer" className="bg-transparent text-sm font-bold text-slate-900 dark:text-white focus:outline-none w-36 uppercase" */}
            <ClassPicker
              scope="running"
              variant="hero"
              value={classCode}
              classes={runningClasses}
              onChange={(code) => {
                void handleSelectRunningClass(code);
              }}
              onRefresh={async () => {
                await handleFetchRunningClasses();
              }}
              isRefreshing={isFetchingClasses || isSyncing}
              disabled={isSyncing || isFetchingClasses}
              showRefreshButton={false}
            />

            <button
              type="button"
              onClick={() => handleSyncFromLms(classCode)}
              disabled={isSyncing || isFetchingClasses}
              className="neo-btn-blue flex items-center gap-1.5 px-3.5 py-2 rounded-xl disabled:opacity-60 text-xs sm:text-sm font-black cursor-pointer mindx-dark-keep"
              title="Đồng bộ danh sách buổi học & học viên của lớp đang chọn từ LMS"
            >
              <RefreshCw
                className={`w-3.5 h-3.5 ${isSyncing || isFetchingClasses ? "animate-spin" : ""}`}
              />
              {isFetchingClasses
                ? "Đang quét lớp..."
                : isSyncing
                ? "Đang đồng bộ..."
                : "Đồng bộ lớp này"}
            </button>

            {isCurrentClassSubstitute && (
              <span
                data-testid="sc-substitute-badge"
                title={`${
                  currentSubstituteMainTeacher
                    ? `GV chính: ${currentSubstituteMainTeacher} • `
                    : ""
                }Lớp dạy thay (Chỉ làm trên LMS)`}
                className="px-2.5 py-1.5 rounded-xl text-xs font-black border-2 border-[#0f172a] bg-[#fef08a] text-[#0f172a] shadow-[2px_2px_0_#0f172a] dark:bg-amber-950 dark:text-amber-100 dark:border-amber-400 dark:shadow-[2px_2px_0_#020617] whitespace-nowrap"
              >
                🔁 Dạy thay
              </span>
            )}

            {normalizedActiveCode && (
              <button
                type="button"
                data-testid="sc-toggle-substitute-btn"
                onClick={() => void handleToggleSubstitute()}
                disabled={isSyncing || isFetchingClasses || togglingSubstitute}
                title={
                  isCurrentClassSubstitute
                    ? "Bỏ đánh dấu Dạy thay cho lớp này"
                    : "Đánh dấu lớp dạy thay (Chỉ làm trên MindX LMS)"
                }
                className="neo-btn-neutral px-3 py-2 rounded-xl disabled:opacity-60 text-xs font-black cursor-pointer whitespace-nowrap"
              >
                {togglingSubstitute
                  ? "..."
                  : isCurrentClassSubstitute
                  ? "Bỏ dạy thay"
                  : "Đánh dấu dạy thay"}
              </button>
            )}
          </div>
        </div>
      </div>

      {/* 2. Session & Syllabus Selection Card */}
      <div
        className={`neo-section-card ${
          isSessionPanelCollapsed ? "px-4 py-3 sm:px-5" : "p-4 sm:p-5"
        } rounded-2xl`}
      >
        {/* Status notification toast */}
        {statusMessage && (
          <div
            className={`mb-4 p-3 rounded-lg flex items-center justify-between text-sm ${
              statusMessage.type === "success"
                ? "bg-emerald-500/10 border border-emerald-500/30 text-emerald-400"
                : statusMessage.type === "error"
                ? "bg-rose-500/10 border border-rose-500/30 text-rose-400"
                : "bg-blue-500/10 border border-blue-500/30 text-blue-400"
            }`}
          >
            <div className="flex items-center gap-2">
              {statusMessage.type === "success" ? (
                <CheckCircle className="w-4 h-4" />
              ) : statusMessage.type === "error" ? (
                <AlertCircle className="w-4 h-4" />
              ) : (
                <Clock className="w-4 h-4" />
              )}
              <span>{statusMessage.text}</span>
            </div>
            <button
              onClick={() => setStatusMessage(null)}
              className="text-xs opacity-60 hover:opacity-100"
            >
              ✕
            </button>
          </div>
        )}

        {pendingUnknownConfirmCount > 0 && (
          <div className="mb-4 p-3 rounded-xl bg-amber-500/10 border border-amber-500/30 text-amber-300 text-xs flex flex-wrap items-center justify-between gap-2">
            <span>
              ⚡ Còn <strong>{pendingUnknownConfirmCount}</strong> bạn chưa điểm danh. Thầy có muốn coi các bạn chưa điểm danh là <strong>Có mặt</strong> (giữ nguyên bạn Nghỉ học) và gọi AI soạn nhận xét ngay không?
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => {
                  void handleGenerateAi({ confirmUnknownAsPresent: true });
                }}
                className="px-3 py-1 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white font-semibold cursor-pointer"
              >
                ✓ Coi là Có mặt &amp; Soạn AI
              </button>
              <button
                type="button"
                onClick={() => setPendingUnknownConfirmCount(0)}
                className="px-2 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 cursor-pointer"
              >
                Đóng
              </button>
            </div>
          </div>
        )}

        {isSessionPanelCollapsed ? (
          <div
            data-testid="collapsed-session-summary-bar"
            className="flex flex-wrap items-center justify-between gap-2.5"
          >
            <div className="flex flex-wrap items-center gap-2 min-w-0 flex-1">
              <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border-2 border-[#0f172a] dark:border-slate-500 bg-slate-100 dark:bg-slate-800 text-slate-900 dark:text-slate-100 text-xs font-black shrink-0">
                📅{" "}
                {sessions.length > 0 || selectedSessionId
                  ? `Buổi ${activeSessionNumber}${activeSessionDate ? ` (${activeSessionDate})` : ""}`
                  : "Chưa chọn buổi học"}
              </span>
              {isCurrentSessionCheckpoint && (
                <span className="px-2 py-0.5 rounded-md border-2 border-[#0f172a] dark:border-amber-400 bg-amber-200 text-amber-950 dark:bg-amber-950 dark:text-amber-100 text-[11px] font-black shrink-0">
                  [Checkpoint]
                </span>
              )}
              {isCurrentSyllabusPending && (
                <span
                  data-testid="syllabus-pending-verification-badge"
                  title="Giáo trình này đang ở trạng thái chờ xác minh — Bot không tự điền hay đẩy khung nội dung chưa xác minh lên LMS/Zalo."
                  className="px-2 py-0.5 rounded-md border-2 border-[#0f172a] dark:border-amber-400 bg-amber-200 text-amber-950 dark:bg-amber-950 dark:text-amber-100 text-[11px] font-black shrink-0"
                >
                  ⏳ Chờ xác minh giáo trình
                </span>
              )}
              {currentTopic.trim() && (
                <span
                  className="text-sm font-bold text-slate-900 dark:text-slate-100 truncate"
                  title={currentTopic.trim()}
                >
                  — {currentTopic.trim()}
                </span>
              )}
              {sessionSummaryQc && sessionSummaryQc.hasWarning && (
                <span
                  data-testid="collapsed-session-summary-qc-badge"
                  title={sessionSummaryQc.warnings.map((w) => w.message || w.label).join(" • ")}
                  className="px-2 py-0.5 rounded-md border-2 border-amber-600 bg-amber-100 text-amber-950 dark:bg-amber-950/90 dark:text-amber-100 dark:border-amber-400 text-[11px] font-black shrink-0"
                >
                  ⚠️ Gợi ý Summary
                </span>
              )}
            </div>
            <button
              type="button"
              data-testid="toggle-session-panel-btn"
              aria-expanded={false}
              onClick={handleToggleSessionPanelCollapsed}
              title="Mở rộng khung chọn Buổi học & Chủ đề buổi học"
              className="neo-btn-neutral px-3 py-1.5 rounded-lg text-xs font-black cursor-pointer whitespace-nowrap shrink-0"
            >
              Hiện chọn buổi ▾
            </button>
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            <div>
              <div className="min-h-[28px] flex items-center mb-1.5">
                <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 uppercase tracking-wider">
                  Chọn Buổi học
                </label>
              </div>
              <select
                value={selectedSessionId}
                onChange={(e) => setSelectedSessionId(e.target.value)}
                className="w-full bg-white dark:bg-slate-900 border-2 border-[#0f172a] dark:border-slate-600 rounded-xl px-3 py-2 text-sm font-bold text-slate-900 dark:text-white focus:outline-none focus:border-blue-600"
              >
                {sessions.length > 0 ? (
                  sessions
                    .filter((s) => Number(s.sessionNumber) < 14)
                    .map((s) => {
                      const dStr = s.date || s.sessionDate || s.scheduledDate;
                      const isCp = effectiveCheckpointSessions.includes(Number(s.sessionNumber));
                      const displaySessTopic =
                        s.lmsTopic && !isGenericLessonTopicUi(s.lmsTopic)
                          ? s.lmsTopic.trim()
                          : s.topic;
                      return (
                        <option key={s.sessionId} value={s.sessionId}>
                          Buổi {s.sessionNumber}
                          {isCp ? " [Checkpoint]" : ""}
                          {dStr ? ` (${dStr})` : ""}:{" "}
                          {displaySessTopic.length > 42
                            ? `${displaySessTopic.slice(0, 42)}...`
                            : displaySessTopic}
                        </option>
                      );
                    })
                ) : (
                  <option value="">(Chưa đồng bộ buổi học từ LMS)</option>
                )}
              </select>
            </div>

            <div className="md:col-span-2">
              <div className="min-h-[28px] flex items-center justify-between gap-2 mb-1.5">
                <div className="flex items-center flex-wrap gap-2">
                  <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 uppercase tracking-wider">
                    Chủ đề buổi học
                  </label>
                  {isCurrentSyllabusPending && (
                    <span
                      data-testid="syllabus-pending-verification-badge"
                      title="Giáo trình này đang ở trạng thái chờ xác minh — Bot không tự điền hay đẩy khung nội dung chưa xác minh lên LMS/Zalo."
                      className="px-2 py-0.5 rounded-md border-2 border-[#0f172a] dark:border-amber-400 bg-amber-200 text-amber-950 dark:bg-amber-950 dark:text-amber-100 text-[11px] font-black"
                    >
                      ⏳ Chờ xác minh giáo trình
                    </span>
                  )}
                </div>
                <button
                  type="button"
                  data-testid="toggle-session-panel-btn"
                  aria-expanded={true}
                  onClick={handleToggleSessionPanelCollapsed}
                  title="Thu gọn khung chọn Buổi học & Chủ đề buổi học để có thêm không gian chấm nhận xét"
                  className="neo-btn-neutral px-2.5 py-1 rounded-lg text-xs font-black cursor-pointer whitespace-nowrap shrink-0"
                >
                  Ẩn chọn buổi ▴
                </button>
              </div>
              <input
                type="text"
                data-testid="session-topic-input"
                value={currentTopic}
                onChange={(e) => handleTopicChange(e.target.value)}
                className="w-full bg-white dark:bg-slate-900 border-2 border-[#0f172a] dark:border-slate-600 rounded-xl px-3 py-2 text-sm font-semibold text-slate-900 dark:text-white focus:outline-none focus:border-blue-600"
                placeholder="Chủ đề buổi học hôm nay..."
              />
              {needsLegoSyllabusSelection && (
                <div
                  data-testid="lego-syllabus-override-picker"
                  className="mt-2 px-3 py-2 rounded-xl border-2 border-[#0f172a] dark:border-amber-400 bg-amber-100 text-[#0f172a] dark:bg-amber-950/80 dark:text-amber-100 text-xs flex flex-wrap items-center justify-between gap-2"
                >
                  <span className="font-black">
                    🧩 Chọn giáo trình LEGO cho {normalizedActiveCode}:
                  </span>
                  <select
                    data-testid="lego-syllabus-override-select"
                    aria-label={`Chọn giáo trình LEGO cho lớp ${normalizedActiveCode}`}
                    value={classSyllabusOverrides[normalizedActiveCode] || ""}
                    disabled={isSavingSyllabusOverride}
                    onChange={(e) => {
                      void handleSelectClassSyllabusOverride(e.target.value);
                    }}
                    className="bg-white text-[#0f172a] dark:bg-[#0b1324] dark:text-[#f8fafc] border-2 border-[#0f172a] dark:border-slate-500 rounded-lg px-2.5 py-1 text-xs font-extrabold cursor-pointer disabled:opacity-50"
                  >
                    <option value="">-- Chọn cấp độ LEGO --</option>
                    {legoCandidateCourseCodes.map((code) => {
                      const found = syllabusList.find(
                        (c) => String(c.courseCode || "").toUpperCase() === code.toUpperCase()
                      );
                      return (
                        <option key={code} value={code}>
                          {code}
                          {found?.courseName ? ` — ${found.courseName}` : ""}
                        </option>
                      );
                    })}
                  </select>
                </div>
              )}
              {sessionSummaryQc && sessionSummaryQc.hasWarning && (
                <div
                  data-testid="session-summary-qc-warning"
                  className="mt-2 px-3 py-1.5 rounded-lg border-2 border-amber-500 bg-amber-100 text-amber-950 dark:bg-amber-950/70 dark:text-amber-100 dark:border-amber-400 text-xs font-semibold flex flex-wrap items-center gap-2"
                  title="Góp ý mềm về nội dung Summary buổi học trước khi lưu LMS (không chặn lưu)"
                >
                  <span className="font-black">⚠️ Gợi ý Summary:</span>
                  {sessionSummaryQc.warnings.map((w, wIdx) => (
                    <span
                      key={`${w.code}-${wIdx}`}
                      title={w.message}
                      className="px-2 py-0.5 rounded bg-amber-200/90 text-amber-950 dark:bg-amber-900/80 dark:text-amber-100 text-[11px] font-bold"
                    >
                      {w.label}
                      {w.details && w.details.length > 0 ? `: ${w.details.join(", ")}` : ""}
                    </span>
                  ))}
                </div>
              )}
              {(currentKeyKnowledge.length > 0 ||
                hasVerifiedSessionResources ||
                activeCourseResolution.matchedBy === "override") && (
                <details
                  data-testid="session-syllabus-details-bar"
                  className="neo-details-bar mt-2.5 px-3 py-2 rounded-xl text-xs"
                >
                  <summary className="font-extrabold cursor-pointer select-none flex items-center justify-between gap-2">
                    <span>
                      📚 Nội dung buổi {activeSessionNumber} &amp; Học liệu
                      {currentKeyKnowledge.length > 0 ? ` (${currentKeyKnowledge.length} ý)` : ""}
                    </span>
                    <span className="text-[11px] font-bold opacity-80">Xem chi tiết ▾</span>
                  </summary>
                  <div className="mt-2 pt-2 border-t border-amber-500/30 space-y-2">
                    {hasVerifiedSessionResources && (
                      <div
                        data-testid="session-verified-resources-bar"
                        className="flex flex-wrap items-center gap-1.5"
                      >
                        {verifiedSlideUrl && (
                          <button
                            type="button"
                            data-testid="session-resource-slide-btn"
                            onClick={() =>
                              setQrModalTarget({
                                url: verifiedSlideUrl,
                                title: `Slide bài giảng — Buổi ${activeSessionNumber}`,
                                subtitle: verifiedMatchedCourse?.courseCode,
                              })
                            }
                            className="neo-btn-neutral px-2.5 py-1 rounded-lg text-xs font-extrabold cursor-pointer"
                            title="Mở Slide hoặc quét mã QR cục bộ"
                          >
                            🎞 Slide
                          </button>
                        )}
                        {verifiedStudentBookUrl && (
                          <button
                            type="button"
                            data-testid="session-resource-studentbook-btn"
                            onClick={() =>
                              setQrModalTarget({
                                url: verifiedStudentBookUrl,
                                title:
                                  verifiedMatchedCourse?.studentBookLabel ||
                                  `StudentBook — ${verifiedMatchedCourse?.courseCode || ""}`,
                                subtitle: verifiedStudentBookPagesText || undefined,
                              })
                            }
                            className="neo-btn-neutral px-2.5 py-1 rounded-lg text-xs font-extrabold cursor-pointer"
                            title="Mở StudentBook hoặc quét mã QR cục bộ"
                          >
                            📘 StudentBook
                          </button>
                        )}
                        {verifiedReviewDocUrl && (
                          <button
                            type="button"
                            data-testid="session-resource-review-btn"
                            onClick={() =>
                              setQrModalTarget({
                                url: verifiedReviewDocUrl,
                                title:
                                  verifiedReviewDocLabel ||
                                  `Tài liệu ôn tập — Buổi ${activeSessionNumber}`,
                                subtitle: verifiedMatchedCourse?.courseCode,
                              })
                            }
                            className="neo-btn-neutral px-2.5 py-1 rounded-lg text-xs font-extrabold cursor-pointer"
                            title="Mở tài liệu ôn tập hoặc quét mã QR cục bộ"
                          >
                            📄 Ôn tập
                          </button>
                        )}
                        {verifiedBuildGuides.map((guide, gIdx) => (
                          <button
                            key={`${guide.url}-${gIdx}`}
                            type="button"
                            data-testid={
                              gIdx === 0
                                ? "session-resource-qr-build-btn"
                                : `session-resource-qr-build-btn-${gIdx}`
                            }
                            onClick={() =>
                              setQrModalTarget({
                                url: guide.url,
                                title: guide.title || `Hướng dẫn lắp ráp — B${activeSessionNumber}`,
                                subtitle: verifiedMatchedCourse?.courseCode,
                              })
                            }
                            className="neo-btn-yellow mindx-dark-keep px-2.5 py-1 rounded-lg text-xs font-black cursor-pointer"
                            title={`Mở mã QR hướng dẫn lắp ráp: ${guide.title || guide.url}`}
                          >
                            📱 {verifiedBuildGuides.length > 1 && guide.title ? `QR: ${guide.title}` : "QR Lắp ráp"}
                          </button>
                        ))}
                      </div>
                    )}
                    {activeCourseResolution.matchedBy === "override" &&
                      matchedCourseForActiveClass && (
                        <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] font-bold">
                          <span>
                            🔗 Giáo trình gắn thủ công:{" "}
                            <strong>{matchedCourseForActiveClass.courseCode}</strong>
                          </span>
                          <button
                            type="button"
                            disabled={isSavingSyllabusOverride}
                            onClick={() => {
                              void handleSelectClassSyllabusOverride("");
                            }}
                            className="neo-btn-neutral px-2 py-0.5 rounded text-[11px] font-extrabold cursor-pointer disabled:opacity-50"
                          >
                            Đổi giáo trình
                          </button>
                        </div>
                      )}
                    {currentKeyKnowledge.length > 0 && (
                      <ul className="list-disc list-inside space-y-0.5">
                        {currentKeyKnowledge.map((item, idx) => (
                          <li key={idx}>{item}</li>
                        ))}
                      </ul>
                    )}
                    {currentHomeworkBrief && (
                      <div className="pt-1">
                        <span className="font-bold">BTVN:</span> {currentHomeworkBrief}
                      </div>
                    )}
                  </div>
                </details>
              )}
            </div>
          </div>
        )}

        {/* Checkpoint Session Banner (3.3 & v3.7.0 Auto [ĐNL] + Process Comment) */}
        {isCurrentSessionCheckpoint && (() => {
          const ungradedPracticeNames = students
            .filter((s) => {
              const att = String(s.attendanceStatus || "").toUpperCase();
              return (
                att !== "ABSENT" &&
                att !== "EXCUSED" &&
                Boolean(s.checkpointData?.hasUngradedPractice) &&
                !s.checkpointData?.userEditedPractice
              );
            })
            .map((s) => s.fullName);

          return (
            <div className="mt-3">
              <div className="mindx-warm-box px-3.5 py-2.5 rounded-xl text-xs flex flex-col md:flex-row md:items-center justify-between gap-2.5">
                <div className="flex items-center gap-2 font-black flex-wrap">
                  <span className="text-base">📌</span>
                  <span>Checkpoint — Buổi {activeSessionNumber}</span>
                  {isCurrentSessionLego && (
                    <span className="px-2 py-0.5 rounded-md bg-amber-200 text-amber-950 border border-[#0f172a] text-[11px] font-black">
                      🧩 LEGO 7 sao
                    </span>
                  )}
                </div>
                <div className="flex flex-wrap items-center gap-2 shrink-0">
                  <button
                    type="button"
                    data-testid="checkpoint-sync-btn"
                    onClick={() => {
                      void handleCheckpointSync(true);
                    }}
                    disabled={
                      isSyncingCheckpoint || isSyncing || isGeneratingAi || isApplyingClassroomLogs
                    }
                    className="neo-btn-yellow px-3 py-1.5 rounded-lg disabled:opacity-50 font-black text-xs flex items-center gap-1.5 cursor-pointer"
                    title={
                      isCurrentSessionLego
                        ? "Tính tự động 7 ô [ĐNL] LEGO Robotics theo quá trình trên lớp"
                        : "Kết nối LMS lấy điểm Lý thuyết/Thực hành mới nhất và tự động tính 9 ô [ĐNL]"
                    }
                  >
                    <RefreshCw className={`w-3.5 h-3.5 ${isSyncingCheckpoint ? "animate-spin" : ""}`} />
                    {isSyncingCheckpoint
                      ? isCurrentSessionLego
                        ? "Đang tính 7 ô [ĐNL]..."
                        : "Đang đọc KT & Tính [ĐNL]..."
                      : isCurrentSessionLego
                      ? "📥 Tính 7 ô [ĐNL]"
                      : "📥 Đọc điểm KT & Tính [ĐNL]"}
                  </button>
                  <button
                    type="button"
                    data-testid="checkpoint-recalc-btn"
                    onClick={() => {
                      void handleCheckpointSync(false);
                    }}
                    disabled={
                      isSyncingCheckpoint || isSyncing || isGeneratingAi || isApplyingClassroomLogs
                    }
                    className="neo-btn-neutral px-2.5 py-1.5 rounded-lg disabled:opacity-50 font-bold text-[11px] cursor-pointer"
                    title={
                      isCurrentSessionLego
                        ? "Tính lại nhanh 7 ô [ĐNL] từ lịch sử trên máy (không mở lại LMS)"
                        : "Tính lại nhanh 9 ô [ĐNL] từ lịch sử trên máy (không mở lại LMS)"
                    }
                  >
                    ↻ Tính lại [ĐNL]
                  </button>
                </div>
              </div>
              {ungradedPracticeNames.length > 0 && (
                <div
                  data-testid="checkpoint-ungraded-practice-warning"
                  className="mt-2 p-2.5 rounded-xl bg-amber-100 text-amber-950 border border-amber-400 dark:bg-amber-950/60 dark:text-amber-100 dark:border-amber-500/60 text-xs font-medium flex items-start gap-2"
                >
                  <span className="shrink-0">⚠️</span>
                  <span>
                    Còn <strong>{ungradedPracticeNames.length}</strong> học viên đã nộp bài Thực hành bên mục{" "}
                    <strong>Chấm bài LMS</strong> nhưng chưa chấm điểm ({ungradedPracticeNames.join(", ")}) — Bot đang để trống điểm TH để không tính nhầm 0 điểm.
                  </span>
                </div>
              )}
            </div>
          );
        })()}
      </div>

      {/* 3. Action Toolbar */}
      <div className="neo-section-card flex flex-wrap items-center justify-between gap-3 p-3.5 rounded-xl">
        <div className="flex flex-wrap items-center gap-2 text-xs font-bold">
          <span>
            Có mặt{" "}
            <strong className="text-emerald-600 dark:text-emerald-400">
              {
                students.filter(
                  (s) => s.attendanceStatus === "PRESENT" || s.attendanceStatus === "LATE"
                ).length
              }
              /{students.length}
            </strong>
          </span>
          <span>•</span>
          <span>
            Đã duyệt{" "}
            <strong className="text-indigo-600 dark:text-indigo-400">
              {students.filter((s) => s.status === "APPROVED" || s.status === "VERIFIED").length}
            </strong>
          </span>
          <span>•</span>
          <span>
            Đã lưu LMS{" "}
            <strong className="text-emerald-600 dark:text-emerald-400">
              {students.filter((s) => s.status === "VERIFIED").length}
            </strong>
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Link
            href={`/classroom-manager${
              (classCode || classId).trim()
                ? `?classId=${encodeURIComponent((classCode || classId).trim().toUpperCase())}&sessionNumber=${activeSessionNumber || 1}`
                : ""
            }`}
            data-testid="open-classroom-manager-link"
            className="neo-btn-neutral flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-extrabold"
            title="Mở trang Quản lý Giờ học để chấm sao, đếm lỗi hoặc chiếu bảng thi đua trên lớp"
          >
            ⭐ Quản lý Giờ học
          </Link>

          <button
            type="button"
            data-testid="open-class-lms-btn"
            onClick={() => {
              void handleOpenClassOnLms();
            }}
            disabled={
              (!classCode.trim() && !classId.trim()) || Boolean(openingLmsClass)
            }
            className="neo-btn-blue flex items-center gap-1.5 px-3 py-1.5 rounded-lg disabled:opacity-50 text-xs font-black cursor-pointer mindx-dark-keep"
            title={
              (classCode || classId).trim()
                ? `Mở trực tiếp lớp ${(classCode || classId).trim().toUpperCase()} (tab Comments) trên MindX LMS trong tab mới`
                : "Chọn lớp để mở trang MindX LMS"
            }
          >
            <ExternalLink
              className={`w-4 h-4 ${openingLmsClass ? "animate-pulse" : ""}`}
            />
            {openingLmsClass ? "Đang mở LMS..." : "Mở LMS"}
          </button>

          <button
            type="button"
            onClick={() => handleConfirmAllPresent(true)}
            disabled={students.length === 0}
            className="neo-btn-neutral flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-extrabold cursor-pointer"
            title="Điểm danh cả lớp Có mặt (giữ nguyên thẻ đã nhớ từ buổi trước, hoặc gắn thẻ Tiếp thu tốt cho bạn chưa có thẻ)"
          >
            <UserCheck className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />
            <span>Có mặt cả lớp</span>
            <span className="sr-only">⚡ Điểm danh cả lớp Có mặt</span>
          </button>

          <button
            type="button"
            data-testid="toggle-prior-memory-btn"
            aria-pressed={usePriorMemoryForAi}
            onClick={() => setUsePriorMemoryForAi((prev) => !prev)}
            disabled={isGeneratingAi || isApplyingClassroomLogs || isSyncingCheckpoint}
            className={`${
              usePriorMemoryForAi ? "neo-btn-yellow mindx-dark-keep" : "neo-btn-neutral"
            } flex items-center gap-1.5 px-3 py-1.5 rounded-lg disabled:opacity-50 text-xs font-extrabold cursor-pointer`}
            title="Tùy chọn (mặc định tắt): gửi trích lược nhận xét đã duyệt/lưu LMS các buổi trước để AI viết liền mạch hơn; không lặp lỗi cũ và không thay thế quan sát buổi hôm nay"
          >
            <span>{usePriorMemoryForAi ? "✓ 🧠 Nhớ buổi trước" : "🧠 Nhớ buổi trước"}</span>
          </button>

          <button
            onClick={() => handleGenerateAi()}
            disabled={
              isGeneratingAi || isApplyingClassroomLogs || isSyncingCheckpoint || students.length === 0
            }
            className="neo-btn-purple flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg disabled:opacity-50 text-xs sm:text-sm font-black cursor-pointer mindx-dark-keep"
          >
            <Sparkles className={`w-4 h-4 ${isGeneratingAi ? "animate-spin" : ""}`} />
            {isGeneratingAi ? "AI Đang Soạn..." : "AI Soạn Nhận Xét"}
          </button>

          <button
            onClick={() => handleApproveAndSaveLms()}
            disabled={
              isSavingLms ||
              isSyncingCheckpoint ||
              isGeneratingAi ||
              isApplyingClassroomLogs ||
              students.filter(
                (s) =>
                  (s.attendanceStatus === "PRESENT" || s.attendanceStatus === "LATE") &&
                  Boolean(s.finalText && s.finalText.trim()) &&
                  s.status !== "INSUFFICIENT_INFO" &&
                  (s.status !== "VERIFIED" ||
                    needsStudentCheckpointLmsTick(
                      isCurrentSessionCheckpoint,
                      s,
                      classCode || classId
                    ))
              ).length === 0
            }
            className="neo-btn-emerald flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg disabled:opacity-50 text-xs sm:text-sm font-black cursor-pointer mindx-dark-keep"
          >
            <Send className={`w-4 h-4 ${isSavingLms ? "animate-spin" : ""}`} />
            {isSavingLms
              ? `Đang Ghi LMS (B${activeSessionNumber})...`
              : `Duyệt & Đẩy LMS (B${activeSessionNumber})`}
          </button>
        </div>
      </div>

      {pendingClassroomLogsCount > 0 && (
        <div
          data-testid="pending-classroom-logs-bar"
          className="neo-details-bar px-3.5 py-2 rounded-xl flex items-center justify-between gap-3 text-xs font-bold"
        >
          <span className="truncate">
            ⭐ Có {pendingClassroomLogsCount} học viên mới chấm trong Quản lý Giờ học (Buổi {activeSessionNumber}) chưa nạp vào nhận xét.
          </span>
          <button
            type="button"
            data-testid="apply-classroom-logs-inline-btn"
            onClick={() => {
              void handleApplyClassroomLogsInline();
            }}
            disabled={isApplyingClassroomLogs || isGeneratingAi || isSyncingCheckpoint}
            className="neo-btn-blue shrink-0 px-3 py-1 rounded-lg disabled:opacity-50 text-xs font-black cursor-pointer mindx-dark-keep"
          >
            {isApplyingClassroomLogs ? "Đang nạp..." : "📥 Nạp Giờ học"}
          </button>
        </div>
      )}

      {/* 4. Student Comments Table */}
      <div className="neo-section-card rounded-2xl overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm text-slate-300">
            <thead className="mindx-thead text-xs uppercase font-bold border-b border-slate-800">
              <tr>
                <th className="px-4 py-3.5 w-44">Học viên &amp; Điểm danh</th>
                <th className="px-4 py-3.5 w-80">
                  <div className="flex items-center justify-between gap-1">
                    <span>Quick Tags</span>
                    <span
                      className={`text-[10px] px-2 py-0.5 rounded-full font-bold normal-case ${
                        quickTagTrack === "robotics"
                          ? "bg-amber-500 text-white"
                          : "bg-sky-500 text-white"
                      }`}
                    >
                      {quickTagTrack === "robotics" ? "🤖 Robotics" : "💻 Lập trình"}
                    </span>
                  </div>
                </th>
                <th className="px-4 py-3.5 w-52">Ghi chú của GV</th>
                <th className="px-4 py-3.5 min-w-[340px]">
                  <div className="flex flex-wrap items-center justify-between gap-1">
                    <span>Nhận xét 3 phần</span>
                  </div>
                </th>
                <th className="px-4 py-3.5 w-40 text-right">Trạng thái &amp; Lưu</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800">
              {students.length > 0 ? (
                students.map((student) => {
                  const attStatus = student.attendanceStatus || "UNKNOWN";
                  const isPresent = attStatus === "PRESENT" || attStatus === "LATE";
                  const isAbsent = attStatus === "ABSENT";
                  const isSavingThis = savingStudentId === student.studentId;

                  return (
                    <tr
                      key={student.studentId}
                      className={`border-l-4 transition ${
                        student.status === "VERIFIED"
                          ? "border-l-emerald-500 bg-emerald-950/10"
                          : student.status === "APPROVED"
                          ? "border-l-indigo-600 bg-indigo-950/10"
                          : "border-l-amber-500"
                      }`}
                    >
                      {/* Name & Attendance (3.6: No STT column, no studentId subtext) */}
                      <td className="px-4 py-4">
                        <div className="flex items-center justify-between gap-1.5">
                          <div className="flex items-center gap-2 min-w-0">
                            <span className="font-bold text-white truncate">{student.fullName}</span>
                            {!student.isActive && (
                              <span className="px-1.5 py-0.5 rounded text-[10px] font-medium bg-slate-800 text-slate-400 border border-slate-700 shrink-0">
                                Nghỉ/Bảo lưu
                              </span>
                            )}
                          </div>
                          <button
                            type="button"
                            data-testid={`open-student-progress-${student.studentId}`}
                            title="Xem Hồ sơ tiến độ 14 buổi"
                            aria-label={`Xem Hồ sơ tiến độ 14 buổi của ${student.fullName}`}
                            onClick={() =>
                              setProgressDrawerTarget({
                                studentId: student.studentId,
                                fullName: student.fullName,
                              })
                            }
                            className="neo-btn-neutral w-7 h-7 rounded-lg inline-flex items-center justify-center text-xs shrink-0 cursor-pointer"
                          >
                            📊
                          </button>
                        </div>
                        <div className="mt-2 flex items-center gap-1.5">
                          <button
                            onClick={() => handleAttendanceChange(student.studentId)}
                            className={`px-2.5 py-0.5 rounded-full text-[11px] font-bold transition cursor-pointer ${
                              isPresent
                                ? "bg-emerald-500 text-white shadow-sm"
                                : isAbsent
                                ? "bg-rose-500 text-white shadow-sm"
                                : "bg-amber-400 text-slate-950 shadow-sm"
                            }`}
                          >
                            {isPresent
                              ? "✓ Có mặt"
                              : isAbsent
                              ? "✕ Nghỉ học"
                              : "! Chưa điểm danh"}
                          </button>
                        </div>
                      </td>

                      {/* Quick Tags (3.2: Single compact row of 7 Coding or 6 Robotics tags) */}
                      <td className="px-4 py-4">
                        {(() => {
                          const rawVisible = quickTags.filter((tag) => {
                            const tagTrack = classifyQuickTagTrack(tag);
                            if (tagTrack === "session14") return false;
                            return tagTrack === "common" || tagTrack === quickTagTrack;
                          });

                          const seenLabels = new Set<string>();
                          const visibleTags: QuickTagItem[] = [];
                          for (const t of rawVisible) {
                            if (!seenLabels.has(t.label)) {
                              seenLabels.add(t.label);
                              visibleTags.push(t);
                            }
                          }

                          return (
                            <div className="flex flex-wrap gap-1.5">
                              {visibleTags.map((tag, tagIdx) => {
                                const isSelected = student.quickTags?.includes(tag.label);
                                const isConstructive =
                                  tag.sentiment === "constructive" ||
                                  tag.role === "slow" ||
                                  tag.role === "distracted" ||
                                  tag.role === "improve";

                                const unselectedClass =
                                  "bg-slate-800/80 text-slate-300 border-slate-700/80 hover:border-slate-500 hover:text-white";
                                const selectedClass = isConstructive
                                  ? "mindx-dark-btn bg-amber-600 text-white border-amber-500 font-bold shadow-sm"
                                  : "mindx-dark-btn bg-emerald-600 text-white border-emerald-500 font-bold shadow-sm";

                                return (
                                  <button
                                    key={tag.id || `tag-${tagIdx}`}
                                    type="button"
                                    title={
                                      tag.hint
                                        ? `AI sẽ hiểu: "${tag.hint}"`
                                        : tag.categoryName || tag.label
                                    }
                                    onClick={() => toggleQuickTag(student.studentId, tag.label)}
                                    className={`px-2 py-1 rounded text-xs transition border cursor-pointer ${
                                      isSelected ? selectedClass : unselectedClass
                                    }`}
                                  >
                                    {tag.label}
                                  </button>
                                );
                              })}
                            </div>
                          );
                        })()}
                      </td>

                      {/* Teacher Note */}
                      <td className="px-4 py-4">
                        <textarea
                          rows={5}
                          value={student.teacherNote || ""}
                          onChange={(e) =>
                            handleNoteChange(student.studentId, e.target.value, { debounceMs: 600 })
                          }
                          onBlur={() => {
                            void flushPendingDraftSave(student.studentId);
                          }}
                          placeholder="Ghi chú thêm cho học sinh..."
                          className="w-full bg-slate-950/90 border border-slate-700/90 rounded-lg p-2 text-xs text-white focus:outline-none focus:border-blue-500 resize-y leading-relaxed"
                        />
                      </td>

                      {/* Unified 3-Part Comment Editor (3.7: moved hint to table header) */}
                      <td className="px-4 py-4 space-y-2">
                        {(() => {
                          const levelInfo = resolveStudentSkillLevelLabel(
                            student.quickTags,
                            quickTags
                          );
                          const rawFinalText =
                            student.finalText &&
                            !student.finalText.startsWith("Chưa đủ thông tin")
                              ? student.finalText.replace(
                                  /^\s*\*\*[^*\n]+\*\*\s*\r?\n+(?=\s*[-•*]\s*\*\*Điểm mạnh)/i,
                                  ""
                                )
                              : "";
                          const displayValue = rawFinalText
                            ? rawFinalText
                            : student.strengths || student.improvements || student.actionPlan
                            ? [
                                `- **Điểm mạnh của học viên:** ${student.strengths || ""}`,
                                "",
                                `- **Điểm cần cải thiện:** ${student.improvements || ""}`,
                                "",
                                `- **Lời khuyên:** ${student.actionPlan || ""}`,
                              ].join("\n")
                            : "";

                          const rowQc = safeInspectSessionCommentQc({
                            commentText: displayValue,
                            attendanceStatus: student.attendanceStatus,
                            isActive: student.isActive,
                            sessionNumber: activeSessionNumber,
                            classCode: normalizedActiveCode,
                            isCheckpointSession: isCurrentSessionCheckpoint,
                            checkpointSessions: effectiveCheckpointSessions,
                            checkpointData: student.checkpointData || null,
                            allowedNames: classStudentNamesForQc,
                          });
                          const visibleQcWarnings = rowQc.skipped
                            ? []
                            : displayValue.trim().length > 0
                            ? rowQc.warnings
                            : rowQc.warnings.filter((w) => w.category === "SCORE_SYNC");
                          const hasRowTextFixable = visibleQcWarnings.some(
                            (w) => w.category === "TEXT_FIXABLE"
                          );
                          const hasRowScoreSync = visibleQcWarnings.some(
                            (w) => w.category === "SCORE_SYNC"
                          );
                          const activeProposal = quickFixProposals[student.studentId];
                          const isQuickFixingThis = Boolean(
                            quickFixLoadingByStudent[student.studentId]
                          );
                          const isApplyingQuickFixThis = Boolean(
                            quickFixApplyingByStudent[student.studentId]
                          );
                          const isDismissingAlertThis = Boolean(
                            dismissingAlertByStudent[student.studentId]
                          );

                          return (
                            <>
                              <div className="flex flex-wrap items-center justify-between gap-1.5">
                                <div className="flex flex-wrap items-center gap-1.5">
                                  <span
                                    className={`inline-flex items-center px-2 py-0.5 rounded text-[10px] font-bold border ${levelInfo.badgeClass}`}
                                    title="Tự động phân loại vào 1 trong 5 cấp độ chuẩn dựa trên Quick Tags đã tích chọn"
                                  >
                                    🎯{" "}
                                    {levelInfo.label
                                      .replace("Cấp độ ", "Cấp ")
                                      .replace(" - ", ": ")
                                      .replace("Khá nhưng mất tập trung", "Khá (mất tập trung)")}
                                  </span>
                                  {student.inheritedFromSession && (
                                    <span
                                      className="inline-flex items-center px-2 py-0.5 rounded text-[10px] font-semibold bg-indigo-500/15 text-indigo-300 border border-indigo-500/30"
                                      title={`Đã tự động nhớ bộ thẻ từ Buổi ${student.inheritedFromSession}. Thầy chỉ cần bấm đổi thẻ nếu buổi hôm nay bạn học khác đi.`}
                                    >
                                      ↺ Từ B{student.inheritedFromSession}
                                    </span>
                                  )}
                                  {isCurrentSessionCheckpoint && student.checkpointData && (() => {
                                    const rowCp = student.checkpointData;
                                    const rowClassCode = student.classId || classCode || classId;
                                    const rowPolicy = resolveCheckpointRowEditPolicyUi(
                                      rowCp,
                                      rowClassCode
                                    );
                                    const rowIsLego = rowPolicy.rowIsLego;
                                    const rowDnlCount = rowIsLego ? 7 : 9;
                                    const customQRes = safeSanitizeTheoryQResUi(
                                      (rowCp as any).theoryQuestionResults,
                                      safeTheoryQuestionCountUi
                                    );
                                    const effectiveQRes =
                                      customQRes ||
                                      safeMapTheoryScoreToQResUi(rowCp.theoryScore) ||
                                      Array.from({ length: safeTheoryQuestionCountUi }, () => false);
                                    const tickedQCount = effectiveQRes.filter(Boolean).length;
                                    const isQPopoverOpen =
                                      openTheoryQuestionsStudentId === student.studentId;
                                    const inlineDraft = inlineCpDraftInputs[student.studentId];
                                    const inlineLtVal =
                                      inlineDraft?.theory !== undefined
                                        ? inlineDraft.theory
                                        : formatCpScoreInputUi(rowCp.theoryScore);
                                    const inlineThVal =
                                      inlineDraft?.practice !== undefined
                                        ? inlineDraft.practice
                                        : formatCpScoreInputUi(rowCp.practiceScore);

                                    return (
                                      <div className="w-full space-y-1.5">
                                        <div className="inline-flex flex-wrap items-center gap-1.5">
                                          <span
                                            data-testid={`cp-score-badge-${student.studentId}`}
                                            className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-bold bg-amber-100 text-amber-900 border border-amber-300 dark:bg-amber-500/20 dark:text-amber-200 dark:border-amber-500/40"
                                            title={
                                              rowIsLego
                                                ? `Trung bình ${rowDnlCount} ô [ĐNL] LEGO Robotics Bot tính theo quá trình`
                                                : `Điểm Lý thuyết / Thực hành (từ LMS hoặc sửa tay) & Trung bình ${rowDnlCount} ô [ĐNL] Bot tính theo quá trình`
                                            }
                                          >
                                            {rowIsLego ? (
                                              <>
                                                📊 ĐNL:{" "}
                                                {rowCp.competencyAverage !== null
                                                  ? rowCp.competencyAverage.toFixed(2)
                                                  : "—"}
                                              </>
                                            ) : (
                                              <>
                                                📊 LT: {formatCpScoreDisplayUi(rowCp.theoryScore)} |
                                                TH: {formatCpScoreDisplayUi(rowCp.practiceScore)} |
                                                ĐNL:{" "}
                                                {rowCp.competencyAverage !== null
                                                  ? rowCp.competencyAverage.toFixed(2)
                                                  : "—"}
                                                {(rowCp.userEditedTheory ||
                                                  rowCp.userEditedPractice) && (
                                                  <span className="ml-0.5 text-amber-800 dark:text-amber-300">
                                                    ✎
                                                  </span>
                                                )}
                                              </>
                                            )}
                                          </span>
                                          <button
                                            type="button"
                                            data-testid={`edit-dnl-btn-${student.studentId}`}
                                            onClick={() =>
                                              setEditingCompetencyStudentId(student.studentId)
                                            }
                                            className="inline-flex items-center px-2 py-0.5 rounded text-[10px] font-semibold bg-sky-100 text-sky-900 border border-sky-300 hover:bg-sky-200 dark:bg-sky-500/20 dark:text-sky-200 dark:border-sky-500/40 dark:hover:bg-sky-500/30 transition cursor-pointer"
                                            title={`Xem chi tiết quá trình và chỉnh tay ${rowDnlCount} tiêu chí [ĐNL] (1..5 sao) trước khi đẩy LMS`}
                                          >
                                            ⚙️ {rowDnlCount} ô [ĐNL]
                                          </button>
                                          {hasMatchingCheckpointLmsCompetency(
                                            rowCp,
                                            classCode || classId
                                          ) ? (
                                            <span
                                              data-testid={`cp-lms-tick-status-${student.studentId}`}
                                              className="inline-flex items-center px-2 py-0.5 rounded text-[10px] font-semibold bg-emerald-100 text-emerald-900 border border-emerald-300 dark:bg-emerald-500/20 dark:text-emerald-200 dark:border-emerald-500/40"
                                              title={`Đã tích đủ ${rowDnlCount}/${rowDnlCount} [ĐNL] trên MindX LMS và xác minh thành công`}
                                            >
                                              ✓ Đã tích LMS
                                            </span>
                                          ) : (
                                            <span
                                              data-testid={`cp-lms-tick-status-${student.studentId}`}
                                              className="inline-flex items-center px-2 py-0.5 rounded text-[10px] font-semibold bg-amber-100 text-amber-900 border border-amber-300 dark:bg-amber-500/20 dark:text-amber-200 dark:border-amber-500/40"
                                              title={`Chưa tích đủ ${rowDnlCount}/${rowDnlCount} [ĐNL] trên MindX LMS`}
                                            >
                                              ⏳ Chưa tích LMS
                                            </span>
                                          )}
                                          {!rowIsLego && !rowPolicy.canEditInlineScores && (
                                            <span
                                              data-testid={`cp-readonly-denise-chip-${student.studentId}`}
                                              className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-bold border-2 border-[#0f172a] bg-slate-100 text-[#0f172a] dark:border-slate-500 dark:bg-slate-800 dark:text-slate-100"
                                              title="Lớp Lập trình ưu tiên giữ nguyên điểm Lý thuyết / Thực hành đồng bộ từ Denise/LMS (chế độ chỉ đọc — không khuyến khích ghi đè điểm Denise)"
                                            >
                                              🔒 Điểm Denise/LMS
                                            </span>
                                          )}
                                        </div>

                                        {!rowIsLego && rowPolicy.canEditInlineScores && (
                                          <div
                                            data-testid={`cp-inline-score-bar-${student.studentId}`}
                                            className="flex flex-wrap items-center gap-1.5"
                                          >
                                            <label
                                              className="inline-flex items-center gap-1 text-[10px] font-extrabold text-slate-900 dark:text-slate-100"
                                              title="Điểm Lý thuyết (0.0–5.0, bước 0.5 tương ứng 10 câu × 0.5đ). Gõ trực tiếp sẽ tự đánh dấu N câu đầu."
                                            >
                                              <span>LT</span>
                                              <input
                                                type="number"
                                                min={0}
                                                max={5}
                                                step={0.5}
                                                placeholder="—"
                                                data-testid={`cp-inline-lt-input-${student.studentId}`}
                                                aria-label={`Điểm Lý thuyết ${student.fullName}`}
                                                value={inlineLtVal}
                                                onChange={(e) => {
                                                  const v = e.target.value;
                                                  setInlineCpDraftInputs((prev) => ({
                                                    ...prev,
                                                    [student.studentId]: {
                                                      ...(prev[student.studentId] || {}),
                                                      theory: v,
                                                    },
                                                  }));
                                                  if (
                                                    editingCompetencyStudentId === student.studentId
                                                  ) {
                                                    setManualTheoryInput(v);
                                                  }
                                                }}
                                                onBlur={(e) => {
                                                  void handleCommitManualCpScore(
                                                    student.studentId,
                                                    "theory",
                                                    e.currentTarget.value
                                                  );
                                                }}
                                                onKeyDown={(e) => {
                                                  if (e.key === "Enter") {
                                                    e.preventDefault();
                                                    void handleCommitManualCpScore(
                                                      student.studentId,
                                                      "theory",
                                                      e.currentTarget.value
                                                    );
                                                  }
                                                }}
                                                disabled={isSavingManualCpScore}
                                                className="w-14 px-1.5 py-0.5 rounded-md border-2 border-[#0f172a] dark:border-slate-500 bg-white dark:bg-slate-900 text-[#0f172a] dark:text-white text-[11px] font-black shadow-[1px_1px_0_#0f172a] dark:shadow-[1px_1px_0_#020617] focus:outline-none focus:border-blue-600"
                                              />
                                            </label>

                                            <label
                                              className="inline-flex items-center gap-1 text-[10px] font-extrabold text-slate-900 dark:text-slate-100"
                                              title="Điểm Thực hành (0.0–5.0, hỗ trợ tối đa 2 chữ số thập phân như 3.75)"
                                            >
                                              <span>TH</span>
                                              <input
                                                type="number"
                                                min={0}
                                                max={5}
                                                step={0.01}
                                                placeholder="—"
                                                data-testid={`cp-inline-th-input-${student.studentId}`}
                                                aria-label={`Điểm Thực hành ${student.fullName}`}
                                                value={inlineThVal}
                                                onChange={(e) => {
                                                  const v = e.target.value;
                                                  setInlineCpDraftInputs((prev) => ({
                                                    ...prev,
                                                    [student.studentId]: {
                                                      ...(prev[student.studentId] || {}),
                                                      practice: v,
                                                    },
                                                  }));
                                                  if (
                                                    editingCompetencyStudentId === student.studentId
                                                  ) {
                                                    setManualPracticeInput(v);
                                                  }
                                                }}
                                                onBlur={(e) => {
                                                  void handleCommitManualCpScore(
                                                    student.studentId,
                                                    "practice",
                                                    e.currentTarget.value
                                                  );
                                                }}
                                                onKeyDown={(e) => {
                                                  if (e.key === "Enter") {
                                                    e.preventDefault();
                                                    void handleCommitManualCpScore(
                                                      student.studentId,
                                                      "practice",
                                                      e.currentTarget.value
                                                    );
                                                  }
                                                }}
                                                disabled={isSavingManualCpScore}
                                                className="w-14 px-1.5 py-0.5 rounded-md border-2 border-[#0f172a] dark:border-slate-500 bg-white dark:bg-slate-900 text-[#0f172a] dark:text-white text-[11px] font-black shadow-[1px_1px_0_#0f172a] dark:shadow-[1px_1px_0_#020617] focus:outline-none focus:border-blue-600"
                                              />
                                            </label>

                                            <button
                                              type="button"
                                              data-testid={`cp-theory-questions-toggle-${student.studentId}`}
                                              aria-expanded={isQPopoverOpen}
                                              onClick={() =>
                                                setOpenTheoryQuestionsStudentId((prev) =>
                                                  prev === student.studentId
                                                    ? null
                                                    : student.studentId
                                                )
                                              }
                                              className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md border-2 border-[#0f172a] dark:border-slate-500 text-[10px] font-black shadow-[2px_2px_0_#0f172a] dark:shadow-[2px_2px_0_#020617] cursor-pointer transition ${
                                                isQPopoverOpen || Boolean(customQRes)
                                                  ? "bg-[#facc15] text-[#0f172a]"
                                                  : "bg-slate-100 text-[#0f172a] hover:bg-slate-200 dark:bg-slate-800 dark:text-slate-100 dark:hover:bg-slate-700"
                                              }`}
                                              title="Chọn chi tiết 10 câu Lý thuyết (0.5đ/câu). Bỏ qua nếu muốn Bot tự đánh dấu N câu đầu theo tổng LT."
                                            >
                                              ☑{" "}
                                              {rowCp.theoryScore !== null || customQRes
                                                ? `Câu (${tickedQCount}/${safeTheoryQuestionCountUi})`
                                                : `${safeTheoryQuestionCountUi} câu`}
                                            </button>

                                            {rowPolicy.syncPillKind === "WILL_WRITE" && (
                                              <span
                                                data-testid={`cp-score-sync-pill-${student.studentId}`}
                                                className="inline-flex items-center px-2 py-0.5 rounded-md border-2 border-[#0f172a] bg-sky-200 text-[#0f172a] dark:border-sky-400 dark:bg-sky-900 dark:text-sky-100 text-[10px] font-black"
                                                title="LMS chưa có điểm Kiểm tra — sẽ tự động ghi LT/TH lên LMS khi bấm Đẩy LMS"
                                              >
                                                Sẽ ghi lên LMS
                                              </span>
                                            )}
                                            {rowPolicy.syncPillKind === "DIFFERS_LMS" && (
                                              <span
                                                data-testid={`cp-score-sync-pill-${student.studentId}`}
                                                className="inline-flex items-center px-2 py-0.5 rounded-md border-2 border-[#0f172a] bg-amber-300 text-[#0f172a] dark:border-amber-400 dark:bg-amber-900 dark:text-amber-100 text-[10px] font-black"
                                                title={`Điểm trên Bot (LT ${formatCpScoreDisplayUi(rowCp.theoryScore)} / TH ${formatCpScoreDisplayUi(rowCp.practiceScore)}) khác LMS (LT ${formatCpScoreDisplayUi(rowPolicy.slotLt)} / TH ${formatCpScoreDisplayUi(rowPolicy.slotTh)}) — sẽ hỏi xác nhận trước khi ghi đè`}
                                              >
                                                Khác LMS
                                              </span>
                                            )}
                                            {rowPolicy.syncPillKind === "MATCHES_LMS" && (
                                              <span
                                                data-testid={`cp-score-sync-pill-${student.studentId}`}
                                                className="inline-flex items-center px-2 py-0.5 rounded-md border-2 border-[#0f172a] bg-emerald-200 text-[#0f172a] dark:border-emerald-400 dark:bg-emerald-900 dark:text-emerald-100 text-[10px] font-black"
                                                title="Điểm LT/TH trên Bot khớp với MindX LMS"
                                              >
                                                ✓ Khớp LMS
                                              </span>
                                            )}
                                          </div>
                                        )}

                                        {!rowIsLego &&
                                          rowPolicy.canEditInlineScores &&
                                          isQPopoverOpen && (
                                            <div
                                              data-testid={`cp-theory-questions-popover-${student.studentId}`}
                                              className="p-2 rounded-lg border-2 border-[#0f172a] dark:border-slate-500 bg-white dark:bg-slate-900 shadow-[3px_3px_0_#0f172a] dark:shadow-[3px_3px_0_#020617] flex flex-wrap items-center gap-1"
                                            >
                                              {effectiveQRes.map((isChecked, qIdx) => (
                                                <label
                                                  key={qIdx}
                                                  className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded border-2 border-[#0f172a] dark:border-slate-500 text-[10px] font-black cursor-pointer select-none ${
                                                    isChecked
                                                      ? "bg-[#facc15] text-[#0f172a]"
                                                      : "bg-slate-50 text-[#0f172a] dark:bg-slate-800 dark:text-slate-100"
                                                  }`}
                                                  title={`Câu ${qIdx + 1} (${safeTheoryQuestionGradeUi}đ)`}
                                                >
                                                  <input
                                                    type="checkbox"
                                                    data-testid={`cp-theory-q-${student.studentId}-${qIdx + 1}`}
                                                    checked={isChecked}
                                                    onChange={() => {
                                                      void handleToggleTheoryQuestion(
                                                        student.studentId,
                                                        qIdx
                                                      );
                                                    }}
                                                    className="w-3 h-3 accent-[#0f172a] cursor-pointer"
                                                  />
                                                  <span>Q{qIdx + 1}</span>
                                                </label>
                                              ))}
                                              {customQRes && (
                                                <button
                                                  type="button"
                                                  onClick={() => {
                                                    void handleResetTheoryQuestionPattern(
                                                      student.studentId
                                                    );
                                                  }}
                                                  className="px-1.5 py-0.5 rounded border-2 border-[#0f172a] dark:border-slate-500 bg-slate-200 dark:bg-slate-800 text-[#0f172a] dark:text-slate-100 text-[10px] font-black cursor-pointer"
                                                  title="Đặt lại chế độ tự động đánh dấu N câu đầu theo tổng điểm LT"
                                                >
                                                  ↺ Auto
                                                </button>
                                              )}
                                              <button
                                                type="button"
                                                onClick={() =>
                                                  setOpenTheoryQuestionsStudentId(null)
                                                }
                                                className="ml-auto px-1.5 py-0.5 rounded border-2 border-[#0f172a] dark:border-slate-500 bg-slate-100 dark:bg-slate-800 text-[#0f172a] dark:text-slate-100 text-[10px] font-black cursor-pointer"
                                                title="Đóng bảng chọn 10 câu"
                                              >
                                                ✕
                                              </button>
                                            </div>
                                          )}
                                      </div>
                                    );
                                  })()}
                                </div>
                                {student.errorMessage && student.status !== "INSUFFICIENT_INFO" && (
                                  <span className="text-[11px] text-amber-300 font-medium">
                                    ⚠️ {student.errorMessage}
                                  </span>
                                )}
                              </div>

                              {student.status === "INSUFFICIENT_INFO" && (
                                <div className="p-2.5 rounded-lg bg-amber-500/10 border border-amber-500/20 text-amber-300 text-xs flex items-center gap-2">
                                  <AlertCircle className="w-4 h-4 shrink-0" />
                                  <span>
                                    {student.errorMessage ||
                                      "Chưa đủ thông tin (Cần chọn Quick Tag hoặc nhập ghi chú)."}
                                  </span>
                                </div>
                              )}

                              {student.reconciliationAlert && (
                                <div
                                  data-testid={`reconciliation-alert-${student.studentId}`}
                                  className="p-2.5 rounded-lg border-2 border-rose-500 bg-rose-100 text-rose-950 dark:bg-rose-950/70 dark:text-rose-100 dark:border-rose-400 text-xs flex flex-wrap items-center justify-between gap-2"
                                >
                                  <div className="flex items-start gap-1.5 font-semibold">
                                    <span className="shrink-0">🔔</span>
                                    <span>{student.reconciliationAlert}</span>
                                  </div>
                                  <button
                                    type="button"
                                    data-testid={`dismiss-reconciliation-alert-${student.studentId}`}
                                    onClick={() => {
                                      void handleDismissReconciliationAlert(student.studentId);
                                    }}
                                    disabled={isDismissingAlertThis}
                                    className="px-2 py-0.5 rounded-md border-2 border-[#0f172a] bg-white text-[#0f172a] hover:bg-rose-50 dark:bg-slate-900 dark:text-rose-100 dark:border-rose-400 text-[11px] font-black cursor-pointer disabled:opacity-50 shrink-0"
                                    title="Xác nhận thầy đã đối chiếu xong chênh lệch với LMS để gỡ cảnh báo này"
                                  >
                                    {isDismissingAlertThis ? "..." : "✓ Đã đối chiếu"}
                                  </button>
                                </div>
                              )}

                              {visibleQcWarnings.length > 0 && (
                                <div
                                  data-testid={`qc-warnings-${student.studentId}`}
                                  className="p-2 rounded-lg border-2 border-amber-500 bg-amber-100/95 text-amber-950 dark:bg-amber-950/60 dark:text-amber-100 dark:border-amber-400/80 text-[11px] flex flex-wrap items-center justify-between gap-1.5"
                                >
                                  <div className="flex flex-wrap items-center gap-1.5">
                                    {visibleQcWarnings.map((w, wIdx) => (
                                      <span
                                        key={`${w.code}-${wIdx}`}
                                        title={w.message}
                                        className={`inline-flex items-center gap-1 px-2 py-0.5 rounded font-bold border ${
                                          w.category === "SCORE_SYNC"
                                            ? "bg-sky-100 text-sky-950 border-sky-400 dark:bg-sky-900/70 dark:text-sky-100 dark:border-sky-400"
                                            : "bg-amber-200/90 text-amber-950 border-amber-500 dark:bg-amber-900/80 dark:text-amber-100 dark:border-amber-500"
                                        }`}
                                      >
                                        <span>{w.category === "SCORE_SYNC" ? "📊" : "⚠️"}</span>
                                        <span>{w.label}</span>
                                      </span>
                                    ))}
                                  </div>
                                  <div className="flex items-center gap-1.5 shrink-0">
                                    {hasRowScoreSync && isCurrentSessionCheckpoint && (
                                      <button
                                        type="button"
                                        data-testid={`qc-score-sync-btn-${student.studentId}`}
                                        onClick={() => {
                                          if (student.checkpointData) {
                                            setEditingCompetencyStudentId(student.studentId);
                                          } else {
                                            void handleCheckpointSync(true);
                                          }
                                        }}
                                        className="px-2 py-0.5 rounded-md border-2 border-[#0f172a] bg-sky-200 text-[#0f172a] hover:bg-sky-300 dark:bg-sky-800 dark:text-white dark:border-sky-400 text-[11px] font-black cursor-pointer"
                                        title="Mở bảng điểm Checkpoint để nhập tay hoặc đồng bộ điểm Lý thuyết / Thực hành từ LMS (không dùng AI tự bịa điểm)"
                                      >
                                        ⚙️ Điểm KT
                                      </button>
                                    )}
                                    {hasRowTextFixable &&
                                      isPresent &&
                                      student.isActive !== false &&
                                      activeSessionNumber !== 14 && (
                                        <button
                                          type="button"
                                          data-testid={`ai-quick-fix-btn-${student.studentId}`}
                                          onClick={() => {
                                            void handleRequestAiQuickFix(student.studentId);
                                          }}
                                          disabled={
                                            isQuickFixingThis ||
                                            isApplyingQuickFixThis ||
                                            isGeneratingAi ||
                                            Boolean(generatingSingleStudentId)
                                          }
                                          className="neo-btn-yellow px-2 py-0.5 rounded-md disabled:opacity-50 text-[11px] font-black cursor-pointer"
                                          title="Tạo bản xem trước AI sửa nhanh câu chữ (giữ nguyên 100% lỗi + số lần và điểm số, chỉ lưu khi thầy bấm Áp dụng)"
                                        >
                                          {isQuickFixingThis ? "Đang sửa..." : "✨ AI sửa nhanh"}
                                        </button>
                                      )}
                                  </div>
                                </div>
                              )}

                              {(student.status !== "INSUFFICIENT_INFO" ||
                                Boolean(displayValue.trim())) && (
                                <textarea
                                  rows={6}
                                  value={displayValue}
                                  onChange={(e) =>
                                    handleTextEdit(
                                      student.studentId,
                                      "finalText",
                                      e.target.value,
                                      { debounceMs: 600 }
                                    )
                                  }
                                  onBlur={() => {
                                    void flushPendingDraftSave(student.studentId);
                                  }}
                                  placeholder={`- **Điểm mạnh của học viên:** ...\n\n- **Điểm cần cải thiện:** ...\n  + ...\n\n- **Lời khuyên:** ...`}
                                  className="w-full bg-slate-950/90 border border-slate-700/90 rounded-lg p-3 text-xs text-slate-100 leading-relaxed focus:outline-none focus:border-blue-500 resize-y font-sans"
                                />
                              )}

                              {activeProposal && (
                                <div
                                  data-testid={`quick-fix-preview-${student.studentId}`}
                                  className="p-3 rounded-xl border-2 border-[#0f172a] dark:border-amber-400 bg-amber-50 dark:bg-slate-900 text-slate-900 dark:text-slate-100 shadow-[3px_3px_0_#0f172a] dark:shadow-[3px_3px_0_#020617] space-y-2 text-xs"
                                >
                                  <div className="flex flex-wrap items-center justify-between gap-2">
                                    <span className="font-black text-amber-950 dark:text-amber-200">
                                      ✨ Xem trước AI sửa nhanh
                                      {activeProposal.remainingWarnings.length > 0
                                        ? ` (còn ${activeProposal.remainingWarnings.length} lưu ý)`
                                        : " (đạt QC ✓)"}
                                    </span>
                                    <div className="flex items-center gap-1.5">
                                      <button
                                        type="button"
                                        data-testid={`quick-fix-apply-btn-${student.studentId}`}
                                        onClick={() => {
                                          void handleApplyQuickFixProposal(student.studentId);
                                        }}
                                        disabled={isApplyingQuickFixThis}
                                        className="neo-btn-emerald px-2.5 py-1 rounded-md disabled:opacity-50 text-[11px] font-black cursor-pointer mindx-dark-keep"
                                        title="Áp dụng nguyên tử đề xuất AI vào bản nháp (chưa tự duyệt hoặc đẩy LMS)"
                                      >
                                        {isApplyingQuickFixThis ? "Đang lưu..." : "✓ Áp dụng"}
                                      </button>
                                      <button
                                        type="button"
                                        data-testid={`quick-fix-discard-btn-${student.studentId}`}
                                        onClick={() => handleDiscardQuickFixProposal(student.studentId)}
                                        disabled={isApplyingQuickFixThis}
                                        className="neo-btn-neutral px-2.5 py-1 rounded-md disabled:opacity-50 text-[11px] font-black cursor-pointer"
                                        title="Bỏ qua đề xuất AI và giữ nguyên bản nháp gốc"
                                      >
                                        ✕ Bỏ qua
                                      </button>
                                    </div>
                                  </div>
                                  <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                                    <div className="p-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950/80">
                                      <div className="text-[10px] font-black uppercase text-slate-600 dark:text-slate-400 mb-1">
                                        Bản gốc
                                      </div>
                                      <pre className="whitespace-pre-wrap font-sans text-[11px] leading-relaxed text-slate-800 dark:text-slate-300 max-h-40 overflow-y-auto">
                                        {activeProposal.originalText}
                                      </pre>
                                    </div>
                                    <div className="p-2 rounded-lg border-2 border-emerald-500 bg-emerald-50/70 dark:bg-emerald-950/30">
                                      <div className="text-[10px] font-black uppercase text-emerald-800 dark:text-emerald-300 mb-1">
                                        Đề xuất AI
                                      </div>
                                      <pre className="whitespace-pre-wrap font-sans text-[11px] leading-relaxed text-slate-900 dark:text-emerald-50 max-h-40 overflow-y-auto">
                                        {activeProposal.proposal.formattedFullComment}
                                      </pre>
                                    </div>
                                  </div>
                                </div>
                              )}
                            </>
                          );
                        })()}
                      </td>

                      {/* Status & Actions (3.6: "Đã lưu LMS ✓" & "Duyệt") */}
                      <td className="px-4 py-4 text-right space-y-2">
                        <div>
                          {student.status === "VERIFIED" ? (
                            <span className="mindx-dark-keep inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-xs font-bold bg-emerald-700 text-white shadow-sm">
                              <ShieldCheck className="w-3.5 h-3.5" /> Đã lưu LMS ✓
                            </span>
                          ) : student.status === "APPROVED" ? (
                            <span className="mindx-dark-keep inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-xs font-semibold bg-indigo-700 text-white shadow-sm">
                              <Check className="w-3.5 h-3.5" /> Đã duyệt
                            </span>
                          ) : student.status === "WAITING_APPROVAL" ? (
                            <span className="mindx-dark-keep inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-xs font-bold bg-amber-700 text-white shadow-sm">
                              Chờ duyệt
                            </span>
                          ) : student.status === "SAVING" ? (
                            <span className="mindx-dark-keep inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-xs font-semibold bg-blue-700 text-white animate-pulse">
                              Đang lưu...
                            </span>
                          ) : student.status === "FAILED" ? (
                            <span className="mindx-dark-keep inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-xs font-semibold bg-rose-700 text-white">
                              Thất bại
                            </span>
                          ) : (
                            <span className="mindx-dark-keep inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-xs font-semibold bg-slate-700 text-white">
                              Bản nháp
                            </span>
                          )}
                        </div>

                        {isCurrentSessionCheckpoint && student.status === "APPROVED" && (
                          <p className="text-[11px] text-amber-300 font-medium leading-snug">
                            {Boolean(student.checkpointData?.isLego ?? isCurrentSessionLego)
                              ? "Kiểm tra 7 ô [ĐNL] hoặc bấm Đẩy lại để Bot tự tích & lưu LMS"
                              : "Kiểm tra 9 ô [ĐNL] hoặc bấm Đẩy lại để Bot tự tích & lưu LMS"}
                          </p>
                        )}

                        <div className="flex flex-col gap-1 items-end">
                          {isPresent && student.isActive !== false && (
                            <button
                              type="button"
                              data-testid={`ai-single-btn-${student.studentId}`}
                              onClick={() => {
                                void handleGenerateSingleAi(student.studentId);
                              }}
                              disabled={
                                isGeneratingAi ||
                                Boolean(generatingSingleStudentId) ||
                                isSavingThis
                              }
                              className="neo-btn-purple px-2.5 py-1 rounded-md disabled:opacity-40 text-xs font-bold flex items-center gap-1 cursor-pointer mindx-dark-keep"
                              title="Chỉ gọi AI soạn lại nhận xét riêng cho học viên này (giữ nguyên các bạn khác)"
                            >
                              {generatingSingleStudentId === student.studentId ? (
                                <>
                                  <RefreshCw className="w-3 h-3 animate-spin" />
                                  <span>Đang soạn...</span>
                                </>
                              ) : (
                                <span>✨ AI riêng</span>
                              )}
                            </button>
                          )}

                          {(student.status !== "VERIFIED" ||
                            needsStudentCheckpointLmsTick(
                              isCurrentSessionCheckpoint,
                              student,
                              classCode || classId
                            )) && (() => {
                            const needsTick =
                              student.status === "VERIFIED" &&
                              needsStudentCheckpointLmsTick(
                                isCurrentSessionCheckpoint,
                                student,
                                classCode || classId
                              );
                            const rowDnlCount = Boolean(
                              student.checkpointData?.isLego ?? isCurrentSessionLego
                            )
                              ? 7
                              : 9;
                            return (
                              <button
                                data-testid={`save-single-btn-${student.studentId}`}
                                onClick={() => handleApproveAndSaveSingle(student.studentId)}
                                disabled={
                                  isSavingThis ||
                                  isSavingLms ||
                                  isSyncingCheckpoint ||
                                  isGeneratingAi ||
                                  isApplyingClassroomLogs ||
                                  !isPresent ||
                                  !student.finalText ||
                                  student.status === "INSUFFICIENT_INFO"
                                }
                                className={`px-2.5 py-1 rounded-md disabled:opacity-40 text-white text-xs font-semibold transition flex items-center gap-1 cursor-pointer ${
                                  needsTick
                                    ? "bg-amber-600 hover:bg-amber-500"
                                    : "bg-emerald-600 hover:bg-emerald-500"
                                }`}
                                title={
                                  needsTick
                                    ? `Nhận xét đã lưu LMS nhưng chưa ghi nhận đủ ${rowDnlCount} ô [ĐNL] — bấm để Bot tích ${rowDnlCount} ô [ĐNL] và lưu lại lên LMS`
                                    : undefined
                                }
                              >
                                {isSavingThis ? (
                                  <RefreshCw className="w-3 h-3 animate-spin" />
                                ) : (
                                  <Send className="w-3 h-3" />
                                )}
                                {needsTick
                                  ? rowDnlCount === 7
                                    ? "Tích 7 ô [ĐNL] & Lưu"
                                    : "Tích 9 ô [ĐNL] & Lưu"
                                  : student.status === "FAILED"
                                  ? "Thử lại"
                                  : student.status === "APPROVED"
                                  ? `Đẩy lại (Buổi ${activeSessionNumber})`
                                  : "Duyệt & Lưu riêng"}
                              </button>
                            );
                          })()}

                          <button
                            onClick={() => {
                              void copyToClipboard(student.finalText || "", student.studentId);
                            }}
                            disabled={!student.finalText}
                            className="text-xs text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white flex items-center gap-1 transition cursor-pointer"
                          >
                            {copiedStudentId === student.studentId ? (
                              <Check className="w-3 h-3 text-emerald-500" />
                            ) : (
                              <Copy className="w-3 h-3" />
                            )}
                            {copiedStudentId === student.studentId ? "Đã copy!" : "Copy nhận xét"}
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })
              ) : (
                <tr>
                  <td colSpan={5} className="px-4 py-8 text-center text-slate-500">
                    Chưa có dữ liệu học viên. Vui lòng bấm <strong>&ldquo;Đồng bộ lớp&rdquo;</strong> ở trên.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* 5. Zalo Broadcast Preview Box */}
      <div className="neo-section-card p-5 rounded-2xl space-y-3">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <span className="neo-title-icon w-9 h-9 rounded-xl flex items-center justify-center text-lg shrink-0">
              📱
            </span>
            <h2 className="neo-title-text text-base font-black">
              Thông báo gửi Nhóm Zalo
            </h2>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {/* Các nút bật/tắt nhanh Đoạn 2 (Tổng kết Checkpoint, Tình hình chung, Tiến độ SPCK) & Đoạn 3 (Ảnh + Học liệu) */}
            {isCurrentSessionCheckpoint && (
              (() => {
                const isCpZaloActive =
                  zaloIncludeCheckpointSummary !== undefined
                    ? zaloIncludeCheckpointSummary
                    : true;
                return (
                  <button
                    type="button"
                    data-testid="toggle-zalo-checkpoint-btn"
                    onClick={() => {
                      const nextVal = !isCpZaloActive;
                      setPendingZaloExtractReview(null);
                      setZaloIncludeCheckpointSummary(nextVal);
                      setIsZaloManuallyEdited(false);
                      setZaloBroadcastText(
                        buildAutoZaloBroadcastText(undefined, {
                          includeCheckpointSummary: nextVal,
                        })
                      );
                    }}
                    className={`px-2.5 py-1.5 rounded-lg border text-xs font-semibold transition cursor-pointer ${
                      isCpZaloActive
                        ? "bg-amber-100 border-amber-400 text-amber-900 dark:bg-amber-500/20 dark:border-amber-500/50 dark:text-amber-200"
                        : "bg-slate-900 border-slate-700 text-slate-400 hover:text-slate-200"
                    }`}
                    title="Bật/tắt mục Tổng kết quá trình & Checkpoint trong thông báo Zalo (chỉ nêu tổng quan & tuyên dương, không liệt kê điểm từng bạn)"
                  >
                    {isCpZaloActive ? "✓ Tổng kết Checkpoint" : "+ Tổng kết Checkpoint"}
                  </button>
                );
              })()
            )}
            <button
              type="button"
              onClick={() => {
                const nextVal = !zaloIncludeGeneralUpdate;
                setPendingZaloExtractReview(null);
                setZaloIncludeGeneralUpdate(nextVal);
                setIsZaloManuallyEdited(false);
                setZaloBroadcastText(
                  buildAutoZaloBroadcastText(undefined, { includeGeneralUpdate: nextVal })
                );
              }}
              className={`px-2.5 py-1.5 rounded-lg border text-xs font-semibold transition cursor-pointer ${
                zaloIncludeGeneralUpdate
                  ? "bg-indigo-100 border-indigo-400 text-indigo-900 dark:bg-indigo-500/20 dark:border-indigo-500/50 dark:text-indigo-300"
                  : "bg-slate-900 border-slate-700 text-slate-400 hover:text-slate-200"
              }`}
              title="Bật/tắt mục 2a: Cập nhật tình hình chung (ghi nhận sự tiến bộ hoặc các bạn cần kèm thêm)"
            >
              {zaloIncludeGeneralUpdate ? "✓ " : "+ "}
              <span className="sr-only">2a. </span>Tình hình chung
            </button>

            {(() => {
              const currentSessNum =
                sessions.find((s) => s.sessionId === selectedSessionId)?.sessionNumber || 1;
              const isSpckActive =
                zaloIncludeSpckProgress !== undefined
                  ? zaloIncludeSpckProgress
                  : !isCurrentClassRobotics && currentSessNum >= 10 && currentSessNum <= 13;
              return (
                <button
                  type="button"
                  data-testid="toggle-zalo-spck-btn"
                  onClick={() => {
                    const nextVal = !isSpckActive;
                    setPendingZaloExtractReview(null);
                    setZaloIncludeSpckProgress(nextVal);
                    setIsZaloManuallyEdited(false);
                    setZaloBroadcastText(
                      buildAutoZaloBroadcastText(undefined, { includeSpckProgress: nextVal })
                    );
                  }}
                  className={`px-2.5 py-1.5 rounded-lg border text-xs font-semibold transition cursor-pointer ${
                    isSpckActive
                      ? "bg-purple-100 border-purple-400 text-purple-900 dark:bg-purple-500/20 dark:border-purple-500/50 dark:text-purple-300"
                      : "bg-slate-900 border-slate-700 text-slate-400 hover:text-slate-200"
                  }`}
                  title="Bật/tắt mục 2c: Tiến độ sản phẩm cuối khóa (Tự động bật cho Lập trình Buổi 10–13, tắt cho Robotics)"
                >
                  {isSpckActive ? "✓ " : "+ "}
                  <span className="sr-only">2c. </span>Tiến độ SPCK
                </button>
              );
            })()}

            <button
              type="button"
              data-testid="toggle-zalo-part3-btn"
              onClick={() => {
                const nextVal = !isPart3MediaEffective;
                setPendingZaloExtractReview(null);
                setZaloIncludePart3Media(nextVal);
                setIsZaloManuallyEdited(false);
                setZaloBroadcastText(
                  buildAutoZaloBroadcastText(undefined, { includePart3MediaReminder: nextVal })
                );
              }}
              className={`px-2.5 py-1.5 rounded-lg border text-xs font-semibold transition cursor-pointer ${
                isPart3MediaEffective
                  ? "bg-sky-100 border-sky-400 text-sky-900 dark:bg-sky-500/20 dark:border-sky-500/50 dark:text-sky-300"
                  : "bg-slate-900 border-slate-700 text-slate-400 hover:text-slate-200"
              }`}
              title={
                hasExactStudyMaterialsUrlInZalo
                  ? "Bật/tắt Đoạn 3: Gửi kèm ảnh hoạt động lớp học & link học liệu (Đã có link học liệu trong tin nhắn)"
                  : "Bật/tắt Đoạn 3: Gửi kèm ảnh hoạt động lớp học & link học liệu (Chưa có link học liệu trong tin nhắn — nhớ đính kèm file PDF/slide hoặc cài tại Cài đặt)"
              }
            >
              {isPart3MediaEffective ? "✓ " : "+ "}
              <span className="sr-only">3. </span>Gửi ảnh &amp; Học liệu
            </button>

            {!isCurrentClassRobotics && activeSessionNumber >= 2 && (
              <button
                type="button"
                data-testid="fetch-btvn-lms-btn"
                onClick={(e) => {
                  void handleFetchBtvnFromLms(e.shiftKey);
                }}
                disabled={isFetchingBtvnLms || isAnalyzingBtvnImage}
                className="neo-btn-blue flex items-center gap-1.5 px-3.5 py-2 rounded-lg disabled:opacity-50 text-xs font-black cursor-pointer mindx-dark-keep"
                title="Đọc trực tiếp bảng nộp BTVN từ MindX LMS cho buổi trước và gắn Phần 2 vào thông báo Zalo (giữ Shift + bấm để quét mới từ LMS)"
              >
                {isFetchingBtvnLms ? (
                  <>
                    <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                    <span>Đang lấy BTVN...</span>
                  </>
                ) : (
                  <span>📥 Lấy BTVN LMS</span>
                )}
              </button>
            )}

            <input
              ref={btvnImageInputRef}
              type="file"
              accept="image/*"
              className="hidden"
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) handleUploadBtvnImage(f);
              }}
            />

            {(zaloBtvnPart2Text || zaloBroadcastText.includes("📊 TÌNH TRẠNG BÀI TẬP VỀ NHÀ:")) && (
              <button
                type="button"
                data-testid="clear-zalo-part2-btn"
                onClick={handleClearZaloPart2}
                className="neo-btn-neutral px-3 py-2 rounded-lg text-xs font-black cursor-pointer"
                title="Xóa Phần 2 tình trạng BTVN khỏi thông báo Zalo (giữ nguyên Phần 1 đã sửa tay)"
              >
                ✕ Bỏ Phần 2
              </button>
            )}

            {/* Flexible Templates: Session 1 Opening, Verified Parent Questions & Opt-in StudentBook Pages */}
            {activeSessionNumber === 1 && (
              <button
                type="button"
                data-testid="toggle-zalo-opening-b1-btn"
                aria-pressed={zaloTemplateMode === "opening_b1"}
                onClick={() => {
                  const nextMode: ZaloBroadcastTemplateMode =
                    zaloTemplateMode === "opening_b1" ? "standard" : "opening_b1";
                  requestZaloTemplateChange(
                    nextMode === "opening_b1" ? "Mẫu Khai giảng Buổi 1" : "Mẫu Tổng kết chuẩn",
                    () => {
                      setZaloTemplateMode(nextMode);
                      setZaloBroadcastText(
                        buildAutoZaloBroadcastText(undefined, { templateMode: nextMode })
                      );
                    }
                  );
                }}
                className={`px-2.5 py-1.5 rounded-lg border-2 text-xs font-extrabold transition cursor-pointer ${
                  zaloTemplateMode === "opening_b1"
                    ? "neo-btn-yellow mindx-dark-keep"
                    : "neo-btn-neutral"
                }`}
                title="Chuyển giữa mẫu Chào mừng Khai giảng Buổi 1 và mẫu Tổng kết buổi học chuẩn"
              >
                {zaloTemplateMode === "opening_b1" ? "✓ 🎉 Mẫu Khai giảng" : "🎉 Mẫu Khai giảng"}
              </button>
            )}

            {!isCurrentSyllabusPending && verifiedParentQuestionsList.length > 0 && (
              <button
                type="button"
                data-testid="toggle-zalo-parent-questions-btn"
                aria-pressed={zaloIncludeParentQuestions}
                onClick={() => {
                  const nextVal = !zaloIncludeParentQuestions;
                  requestZaloTemplateChange(
                    nextVal ? "thêm Câu hỏi gợi ý phụ huynh" : "ẩn Câu hỏi gợi ý phụ huynh",
                    () => {
                      setZaloIncludeParentQuestions(nextVal);
                      setZaloBroadcastText(
                        buildAutoZaloBroadcastText(undefined, {
                          includeParentQuestions: nextVal,
                        })
                      );
                    }
                  );
                }}
                className={`px-2.5 py-1.5 rounded-lg border-2 text-xs font-extrabold transition cursor-pointer ${
                  zaloIncludeParentQuestions
                    ? "neo-btn-yellow mindx-dark-keep"
                    : "neo-btn-neutral"
                }`}
                title="Bật/tắt mục Gợi ý ba mẹ trò chuyện cùng con từ giáo trình đã xác minh"
              >
                {zaloIncludeParentQuestions ? "✓ 💬 Câu hỏi PH" : "💬 Câu hỏi PH"}
              </button>
            )}

            {!isCurrentSyllabusPending && Boolean(verifiedStudentBookPagesText) && (
              <button
                type="button"
                data-testid="toggle-zalo-studentbook-pages-btn"
                aria-pressed={zaloIncludeStudentBookPages}
                onClick={() => {
                  const nextVal = !zaloIncludeStudentBookPages;
                  requestZaloTemplateChange(
                    nextVal ? "thêm Trang StudentBook" : "ẩn Trang StudentBook",
                    () => {
                      setZaloIncludeStudentBookPages(nextVal);
                      setZaloBroadcastText(
                        buildAutoZaloBroadcastText(undefined, {
                          includeStudentBookPages: nextVal,
                        })
                      );
                    }
                  );
                }}
                className={`px-2.5 py-1.5 rounded-lg border-2 text-xs font-extrabold transition cursor-pointer ${
                  zaloIncludeStudentBookPages
                    ? "neo-btn-yellow mindx-dark-keep"
                    : "neo-btn-neutral"
                }`}
                title={`Tùy chọn (mặc định tắt): chèn ghi chú trang StudentBook (${verifiedStudentBookPagesText})`}
              >
                {zaloIncludeStudentBookPages ? "✓ 📘 Trang StudentBook" : "📘 Trang StudentBook"}
              </button>
            )}

            <button
              type="button"
              data-testid="toggle-zalo-color-preview-btn"
              aria-pressed={showZaloColorPreview}
              onClick={() => setShowZaloColorPreview((prev) => !prev)}
              className={`px-2.5 py-1.5 rounded-lg text-xs font-extrabold cursor-pointer ${
                showZaloColorPreview ? "neo-btn-yellow mindx-dark-keep" : "neo-btn-neutral"
              }`}
              title="Xem trước bố cục màu chuẩn WCAG AA khi dán Zalo PC (mặc định tắt)"
            >
              {showZaloColorPreview ? "✓ 👁 Xem màu" : "👁 Xem màu"}
            </button>

            <button
              type="button"
              data-testid="reset-zalo-template-btn"
              onClick={() => {
                restoredManualLockRef.current = "";
                setPendingZaloTemplateChange(null);
                setPendingZaloExtractReview(null);
                setZaloCopyNotice(null);
                const hadStaleWarning = Boolean(btvnStaleCopyWarning);
                if (hadStaleWarning) {
                  setZaloBtvnPart2Text("");
                  setBtvnStaleCopyWarning(null);
                  setBtvnPreview((prev) => (prev ? { ...prev, attached: false } : null));
                }
                setIsZaloManuallyEdited(false);
                setZaloBroadcastText(buildAutoZaloBroadcastText(hadStaleWarning ? "" : undefined));
              }}
              className="neo-btn-neutral px-3 py-2 rounded-lg text-xs font-black cursor-pointer"
              title="Đặt lại nội dung thông báo Zalo theo mẫu tự động của buổi học"
            >
              ↺ Đặt lại mẫu
            </button>

            <div className="relative inline-flex items-stretch">
              <button
                type="button"
                data-testid="copy-zalo-btn"
                onClick={() => {
                  setIsZaloCopyMenuOpen(false);
                  setZaloCopyNotice(null);
                  void copyToClipboard(zaloBroadcastText);
                }}
                className="neo-btn-emerald flex items-center gap-1.5 px-3.5 py-2 rounded-l-lg text-xs font-black cursor-pointer mindx-dark-keep"
                title="Sao chép văn bản thuần để dán vào Zalo"
              >
                {copiedZalo ? <Check className="w-4 h-4" /> : <Copy className="w-4 h-4" />}
                <span>{copiedZalo ? "Đã sao chép!" : "Copy Zalo"}</span>
              </button>
              <button
                type="button"
                data-testid="copy-zalo-menu-toggle"
                aria-expanded={isZaloCopyMenuOpen}
                aria-haspopup="menu"
                aria-label="Tùy chọn sao chép Zalo nâng cao"
                title="Tùy chọn copy có màu hoặc tách riêng bài tập mới"
                onClick={() => setIsZaloCopyMenuOpen((prev) => !prev)}
                className="neo-btn-emerald px-2.5 py-2 rounded-r-lg border-l-2 border-[#0f172a] text-xs font-black cursor-pointer mindx-dark-keep"
              >
                ▾
              </button>
              {isZaloCopyMenuOpen && (
                <div
                  role="menu"
                  data-testid="copy-zalo-menu"
                  className="absolute right-0 top-full mt-1.5 z-30 w-64 rounded-xl bg-white text-[#0f172a] border-2 border-[#0f172a] shadow-[3px_3px_0px_#0f172a] dark:bg-[#141f38] dark:text-[#f8fafc] dark:border-slate-500 dark:shadow-[3px_3px_0px_#020617] p-1.5 space-y-1"
                >
                  <button
                    type="button"
                    role="menuitem"
                    data-testid="copy-zalo-rich-btn"
                    onClick={() => {
                      void handleCopyZaloRich();
                    }}
                    className="w-full text-left px-3 py-2 rounded-lg text-xs font-extrabold hover:bg-amber-100 dark:hover:bg-slate-700 cursor-pointer"
                  >
                    🎨 Copy Zalo (Có màu)
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    data-testid="copy-zalo-homework-only-btn"
                    onClick={() => {
                      void handleCopyZaloNewHomeworkOnly();
                    }}
                    className="w-full text-left px-3 py-2 rounded-lg text-xs font-extrabold hover:bg-amber-100 dark:hover:bg-slate-700 cursor-pointer"
                  >
                    📝 Copy bài mới &amp; hạn nộp
                  </button>
                  {hasConfirmedZaloPart2Btvn && (
                    <button
                      type="button"
                      role="menuitem"
                      data-testid="copy-zalo-with-btvn-btn"
                      onClick={handleOpenCopyWithOldBtvnReview}
                      className="w-full text-left px-3 py-2 rounded-lg text-xs font-extrabold hover:bg-amber-100 dark:hover:bg-slate-700 cursor-pointer"
                    >
                      📊 Copy kèm tình trạng BTVN cũ
                    </button>
                  )}
                </div>
              )}
            </div>
          </div>
        </div>

        {/* Auto-Cache BTVN Miss Banner (Coding B2-13, cacheOnly: true) */}
        {btvnCacheMissBanner &&
          !isCurrentClassRobotics &&
          activeSessionNumber >= 2 &&
          activeSessionNumber < 14 && (
            <div
              data-testid="btvn-cache-miss-banner"
              className="rounded-xl border-2 border-amber-500 bg-amber-100 text-amber-950 dark:bg-amber-950/70 dark:text-amber-100 dark:border-amber-400 px-3.5 py-2 text-xs flex flex-wrap items-center justify-between gap-2 font-semibold"
            >
              <span>⚡ {btvnCacheMissBanner.message}</span>
            </div>
          )}

        {/* BTVN Preview / Freshness Box (LMS Cache / Live / OCR Image) */}
        {btvnPreview && (
          <div
            data-testid="btvn-preview-box"
            className={`rounded-xl border-2 p-3 text-xs space-y-2 ${
              btvnPreview.attached
                ? "border-emerald-600 bg-emerald-50 text-emerald-950 dark:bg-emerald-950/40 dark:text-emerald-100 dark:border-emerald-400"
                : "border-amber-500 bg-amber-50 text-amber-950 dark:bg-amber-950/50 dark:text-amber-100 dark:border-amber-400"
            }`}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2 font-black">
                <span>
                  {btvnPreview.source === "IMAGE_OCR"
                    ? "📷 Xem trước BTVN (Ảnh OCR)"
                    : btvnPreview.attached
                    ? `✅ Đã gắn BTVN Buổi ${btvnPreview.targetHomeworkSession} (${
                        btvnPreview.source === "LMS_LIVE" ? "LMS mới" : "Cache LMS"
                      })`
                    : `👀 Xem trước BTVN Buổi ${btvnPreview.targetHomeworkSession} (${
                        btvnPreview.source === "LMS_LIVE" ? "LMS mới" : "Cache LMS"
                      })`}
                </span>
                {btvnPreview.scrapedAt && (
                  <span className="px-2 py-0.5 rounded bg-white/80 dark:bg-slate-900/80 border border-current/20 text-[11px] font-bold">
                    Cập nhật: {formatBtvnScrapedAtLabel(btvnPreview.scrapedAt)}
                  </span>
                )}
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                {!btvnPreview.attached && btvnPreview.canAttach && (
                  <button
                    type="button"
                    data-testid="btvn-preview-attach-btn"
                    onClick={handleConfirmAttachBtvnPreview}
                    className="neo-btn-emerald px-2.5 py-1 rounded-lg text-xs font-black cursor-pointer mindx-dark-keep"
                  >
                    ✓ Gắn vào Zalo
                  </button>
                )}
                {!isCurrentClassRobotics &&
                  activeSessionNumber >= 2 &&
                  activeSessionNumber < 14 && (
                    <button
                      type="button"
                      data-testid="btvn-preview-refresh-btn"
                      onClick={() => {
                        void handleFetchBtvnFromLms(true);
                      }}
                      disabled={isFetchingBtvnLms || isAnalyzingBtvnImage}
                      className="neo-btn-neutral px-2.5 py-1 rounded-lg disabled:opacity-50 text-xs font-black cursor-pointer"
                      title="Quét mới bảng điểm BTVN trực tiếp từ MindX LMS"
                    >
                      {isFetchingBtvnLms ? "Đang quét..." : "↻ Lấy mới"}
                    </button>
                  )}
                <button
                  type="button"
                  data-testid="btvn-preview-close-btn"
                  onClick={() => setBtvnPreview(null)}
                  className="px-2 py-1 rounded-lg bg-black/10 dark:bg-white/10 hover:opacity-80 text-xs font-bold cursor-pointer"
                  title="Đóng khung xem trước BTVN"
                >
                  ✕
                </button>
              </div>
            </div>

            {btvnPreview.statusMessage || btvnPreview.warning ? (
              <div className="font-semibold">
                {btvnPreview.statusMessage || btvnPreview.warning}
              </div>
            ) : (
              !btvnPreview.attached &&
              !btvnPreview.canAttach &&
              btvnPreview.needsReviewStudents.length > 0 && (
                <div
                  data-testid="btvn-preview-unattached-note"
                  className="font-semibold"
                >
                  Đang có mục cần đối chiếu nên chưa thể gắn tự động Phần 2 — thầy bấm &apos;↻ Lấy mới&apos; hoặc đối chiếu trên LMS.
                </div>
              )
            )}

            <div className="flex flex-wrap gap-x-4 gap-y-1">
              <span data-testid="btvn-preview-unsubmitted">
                <strong>Chưa nộp ({btvnPreview.unsubmittedDisplayNames.length}):</strong>{" "}
                {btvnPreview.unsubmittedDisplayNames.length > 0
                  ? btvnPreview.unsubmittedDisplayNames.join(", ")
                  : "Không có"}
              </span>
              <span data-testid="btvn-preview-redo">
                <strong>Cần làm lại ({btvnPreview.redoDisplayNames.length}):</strong>{" "}
                {btvnPreview.redoDisplayNames.length > 0
                  ? btvnPreview.redoDisplayNames.join(", ")
                  : "Không có"}
              </span>
              {btvnPreview.needsReviewStudents.length > 0 && (
                <span data-testid="btvn-preview-needs-review" className="w-full font-bold">
                  <strong>
                    Cần đối chiếu ({btvnPreview.needsReviewStudents.length}):
                  </strong>{" "}
                  {btvnPreview.needsReviewStudents
                    .map((item) => {
                      const label = item.displayName || item.fullName || item.rawText || "";
                      const taskPrefix =
                        Array.isArray(item.taskIndices) && item.taskIndices.length > 0
                          ? `${item.taskIndices.map((n) => `bài ${n}`).join(", ")} - `
                          : "";
                      return `${label} (${taskPrefix}${formatBtvnNeedsReviewReasonUi(item.reason)})`;
                    })
                    .join("; ")}
                </span>
              )}
            </div>
          </div>
        )}

        <details
          data-testid="zalo-btvn-image-fallback-details"
          className="mb-3 rounded-lg border border-[var(--border-card)] bg-[var(--surface-subtle)] px-3 py-2"
        >
          <summary className="cursor-pointer select-none text-xs font-bold text-[var(--text-primary)] hover:opacity-85">
            📷 Dự phòng: Đọc danh sách BTVN từ ảnh chụp màn hình (khi không dùng Lấy BTVN LMS)
          </summary>
          <div className="mt-2 pt-2 border-t border-[var(--border-card)] flex flex-wrap items-center gap-2.5">
            <button
              type="button"
              data-testid="upload-btvn-image-btn"
              onClick={() => btvnImageInputRef.current?.click()}
              disabled={isAnalyzingBtvnImage || isFetchingBtvnLms}
              className="neo-btn-yellow flex items-center gap-1.5 px-3 py-1.5 rounded-lg disabled:opacity-50 text-xs font-black cursor-pointer"
              title="Dự phòng: tải ảnh chụp danh sách nộp BTVN (Denise/LMS) để AI lọc 'Not submitted' và nối Phần 2 vào tin nhắn Zalo"
            >
              {isAnalyzingBtvnImage ? (
                <>
                  <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                  <span>Đang đọc ảnh...</span>
                </>
              ) : (
                <span>📷 Tải ảnh chụp BTVN</span>
              )}
            </button>
            <span className="text-xs text-[var(--text-secondary)]">
              Chỉ dùng khi cần đọc từ ảnh chụp bảng điểm có sẵn; bình thường bấm{" "}
              <strong>📥 Lấy BTVN LMS</strong> phía trên.
            </span>
          </div>
        </details>

        {btvnStaleCopyWarning && (
          <div
            data-testid="zalo-stale-btvn-warning"
            role="alert"
            className="rounded-xl border-2 border-amber-500 bg-amber-100 text-amber-950 dark:bg-amber-950/70 dark:text-amber-100 dark:border-amber-400 px-3.5 py-2.5 text-xs font-semibold flex flex-wrap items-center justify-between gap-2"
          >
            <span>{btvnStaleCopyWarning}</span>
          </div>
        )}

        {zaloCopyNotice && (
          <div
            data-testid="zalo-copy-status-banner"
            role="status"
            className={`rounded-xl border-2 px-3.5 py-2 text-xs font-bold flex items-center justify-between gap-2 ${
              zaloCopyNotice.type === "success"
                ? "border-emerald-700 bg-emerald-100 text-emerald-950 dark:bg-emerald-950/70 dark:text-emerald-100 dark:border-emerald-400"
                : zaloCopyNotice.type === "error"
                  ? "border-rose-700 bg-rose-100 text-rose-950 dark:bg-rose-950/70 dark:text-rose-100 dark:border-rose-400"
                  : "border-amber-600 bg-amber-100 text-amber-950 dark:bg-amber-950/70 dark:text-amber-100 dark:border-amber-400"
            }`}
          >
            <span>{zaloCopyNotice.text}</span>
            <button
              type="button"
              onClick={() => setZaloCopyNotice(null)}
              className="px-2 py-0.5 rounded font-black cursor-pointer"
            >
              ✕
            </button>
          </div>
        )}

        {pendingZaloTemplateChange && (
          <div
            data-testid="zalo-manual-edit-confirm-bar"
            role="alert"
            className="rounded-xl border-2 border-[#0f172a] dark:border-amber-400 bg-amber-100 text-amber-950 dark:bg-amber-950/80 dark:text-amber-100 px-3.5 py-2.5 text-xs font-bold flex flex-wrap items-center justify-between gap-2"
          >
            <span>
              ⚠️ Bạn đang có nội dung Zalo sửa tay. Chuyển sang{" "}
              <strong>{pendingZaloTemplateChange.label}</strong> sẽ tạo lại bản tự động — xác nhận thay thế?
            </span>
            <div className="flex items-center gap-1.5 shrink-0">
              <button
                type="button"
                data-testid="zalo-manual-edit-confirm-yes"
                onClick={() => pendingZaloTemplateChange.apply()}
                className="neo-btn-yellow mindx-dark-keep px-2.5 py-1 rounded-lg text-xs font-black cursor-pointer"
              >
                ✓ Áp dụng mẫu mới
              </button>
              <button
                type="button"
                data-testid="zalo-manual-edit-confirm-no"
                onClick={() => setPendingZaloTemplateChange(null)}
                className="neo-btn-neutral px-2.5 py-1 rounded-lg text-xs font-extrabold cursor-pointer"
              >
                Giữ bản sửa tay
              </button>
            </div>
          </div>
        )}

        {pendingZaloExtractReview && (
          <div
            data-testid="zalo-extract-review-bar"
            role="alert"
            className="rounded-xl border-2 border-[#0f172a] dark:border-amber-400 bg-amber-100 text-amber-950 dark:bg-amber-950/80 dark:text-amber-100 p-3 text-xs space-y-2"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-black">
                {pendingZaloExtractReview.mode === "new_homework"
                  ? !pendingZaloExtractReview.ambiguous && pendingZaloExtractReview.text
                    ? "📝 Xác nhận sao chép riêng phần Bài tập mới"
                    : "⚠️ Cần chọn thủ công mục Bài tập mới trước khi sao chép"
                  : "📊 Xác nhận sao chép thông báo kèm Phần 2 (Tình trạng BTVN cũ)"}
              </span>
              <button
                type="button"
                onClick={() => setPendingZaloExtractReview(null)}
                className="neo-btn-neutral px-2 py-0.5 rounded text-xs font-black cursor-pointer"
              >
                ✕
              </button>
            </div>
            {pendingZaloExtractReview.reason && (
              <div className="font-bold">{pendingZaloExtractReview.reason}</div>
            )}
            {pendingZaloExtractReview.text && (
              <pre
                data-testid="zalo-extract-review-preview"
                className="whitespace-pre-wrap font-sans text-xs rounded-lg bg-white text-[#0f172a] dark:bg-[#0b1324] dark:text-[#f8fafc] border-2 border-[#0f172a] dark:border-slate-600 p-2.5 max-h-40 overflow-y-auto"
              >
                {pendingZaloExtractReview.text}
              </pre>
            )}
            {pendingZaloExtractReview.mode === "new_homework" &&
              !pendingZaloExtractReview.ambiguous &&
              pendingZaloExtractReview.text && (
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    data-testid="zalo-extract-confirm-copy-new-hw-btn"
                    onClick={() => {
                      const reviewedNewHw = pendingZaloExtractReview.text;
                      setPendingZaloExtractReview(null);
                      void copyToClipboard(reviewedNewHw).then((ok) => {
                        if (ok) {
                          setZaloCopyNotice({
                            type: "success",
                            text: "📝 Đã xác nhận sao chép đúng phần Bài tập mới đã kiểm tra.",
                          });
                        } else {
                          setZaloCopyNotice({
                            type: "error",
                            text: "❌ Không thể sao chép phần Bài tập mới vào Clipboard.",
                          });
                        }
                      });
                    }}
                    className="neo-btn-emerald mindx-dark-keep px-3 py-1.5 rounded-lg text-xs font-black cursor-pointer"
                  >
                    ✓ Xác nhận copy đúng phần Bài tập mới
                  </button>
                </div>
              )}
            {pendingZaloExtractReview.mode === "old_btvn" && (
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  data-testid="zalo-extract-confirm-copy-full-btn"
                  onClick={() => {
                    setPendingZaloExtractReview(null);
                    void copyToClipboard(zaloBroadcastText).then((ok) => {
                      if (ok) {
                        setZaloCopyNotice({
                          type: "success",
                          text: "📊 Đã xác nhận sao chép toàn bộ thông báo kèm tình trạng BTVN cũ.",
                        });
                      }
                    });
                  }}
                  className="neo-btn-emerald mindx-dark-keep px-3 py-1.5 rounded-lg text-xs font-black cursor-pointer"
                >
                  ✓ Xác nhận copy kèm BTVN cũ
                </button>
                {pendingZaloExtractReview.text &&
                  pendingZaloExtractReview.text !== zaloBroadcastText && (
                    <button
                      type="button"
                      data-testid="zalo-extract-confirm-copy-part2-only-btn"
                      onClick={() => {
                        const part2Only = pendingZaloExtractReview.text;
                        setPendingZaloExtractReview(null);
                        void copyToClipboard(part2Only).then((ok) => {
                          if (ok) {
                            setZaloCopyNotice({
                              type: "success",
                              text: "📊 Đã sao chép riêng Phần 2 (Tình trạng BTVN cũ).",
                            });
                          }
                        });
                      }}
                      className="neo-btn-neutral px-3 py-1.5 rounded-lg text-xs font-extrabold cursor-pointer"
                    >
                      Chỉ copy Phần 2 BTVN
                    </button>
                  )}
              </div>
            )}
          </div>
        )}

        {showZaloColorPreview && (
          <div
            data-testid="zalo-rich-color-preview"
            aria-label="Xem trước tin nhắn Zalo có màu"
            className="mindx-dark-keep rounded-xl bg-white text-[#1e293b] border-2 border-[#0f172a] dark:border-slate-500 shadow-[3px_3px_0px_#0f172a] p-4 max-h-96 overflow-y-auto"
            dangerouslySetInnerHTML={{
              __html: safeConvertZaloTextToRichHtml(zaloBroadcastText),
            }}
          />
        )}

        <div className="relative">
          <textarea
            rows={14}
            data-testid="zalo-broadcast-textarea"
            value={zaloBroadcastText}
            onChange={(e) => {
              restoredManualLockRef.current = "";
              zaloManualEditSeqRef.current++;
              setIsZaloManuallyEdited(true);
              setPendingZaloExtractReview(null);
              setZaloCopyNotice(null);
              setZaloBroadcastText(e.target.value);
            }}
            className="w-full bg-slate-950 border border-slate-800 rounded-xl p-4 font-sans text-sm text-slate-200 focus:outline-none focus:border-emerald-500 leading-relaxed resize-y"
          />
        </div>
      </div>

      {/* Checkpoint 9-[ĐNL] Process & Competency Inspector Modal */}
      {(() => {
        if (!editingCompetencyStudentId) return null;
        const targetStudent = students.find((s) => s.studentId === editingCompetencyStudentId);
        const cp = targetStudent?.checkpointData;
        if (!targetStudent || !cp) return null;
        const compScores = safeParseCompScoresUi(cp.competencyScores || {});
        const proc = cp.processSummary;
        const isModalLego = Boolean(
          cp.isLego ??
            checkpointStageInfo?.isLego ??
            isLegoRoboticsClassCodeSafe(classCode || classId)
        );
        const modalSpecs = safeGetCompSpecsForClassUi(
          isModalLego ? "LEGO" : classCode || classId
        );
        const modalDnlCount = modalSpecs.length || (isModalLego ? 7 : 9);
        const modalCompAvg = safeCalcCompAvgForClassUi(
          compScores,
          isModalLego ? "LEGO" : classCode || classId
        );

        return (
          <div
            data-testid="checkpoint-dnl-modal"
            className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/70 backdrop-blur-sm p-4"
            onClick={() => setEditingCompetencyStudentId(null)}
          >
            <div
              className="w-full max-w-2xl rounded-2xl bg-white dark:bg-slate-900 border-2 border-[#0f172a] dark:border-slate-600 shadow-[4px_4px_0_#0f172a] p-5 space-y-4 text-slate-900 dark:text-slate-100 max-h-[90vh] overflow-y-auto"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="flex items-center justify-between gap-3 border-b border-slate-200 dark:border-slate-800 pb-3">
                <h3 className="text-base font-bold text-slate-900 dark:text-white flex items-center gap-2 flex-wrap">
                  <span>
                    Bảng {modalDnlCount} ô Điểm Năng lực [ĐNL] — {targetStudent.fullName} (CP{cp.cpStage})
                  </span>
                  {isModalLego && (
                    <span className="px-2 py-0.5 rounded-md bg-amber-100 text-amber-900 border border-[#0f172a] text-[11px] font-black">
                      🧩 LEGO {modalDnlCount} sao
                    </span>
                  )}
                </h3>
                <button
                  type="button"
                  onClick={() => setEditingCompetencyStudentId(null)}
                  className="px-2.5 py-1 rounded-lg bg-slate-200 dark:bg-slate-800 hover:bg-slate-300 dark:hover:bg-slate-700 text-slate-800 dark:text-slate-200 text-xs font-semibold cursor-pointer"
                >
                  Đóng ✕
                </button>
              </div>

              <div className={isModalLego ? "grid grid-cols-1 gap-2 text-xs" : "grid grid-cols-3 gap-2 text-xs"}>
                {!isModalLego && (
                  <div className="p-2.5 rounded-xl bg-slate-100 dark:bg-slate-800/80 border border-slate-200 dark:border-slate-700">
                    <div className="flex items-center justify-between gap-1 text-slate-700 dark:text-slate-300">
                      <span>Lý thuyết</span>
                      {cp.userEditedTheory && (
                        <div className="flex items-center gap-1">
                          <span
                            data-testid="manual-lt-badge"
                            className="px-1.5 py-0.5 rounded bg-amber-200 text-amber-950 dark:bg-amber-500/30 dark:text-amber-200 text-[10px] font-semibold"
                          >
                            ✎ Sửa tay
                          </span>
                          <button
                            type="button"
                            data-testid="reset-manual-lt-btn"
                            onMouseDown={(e) => e.preventDefault()}
                            onClick={() => {
                              void handleResetManualCpScore(targetStudent.studentId, "theory");
                            }}
                            disabled={isSavingManualCpScore}
                            className="px-1.5 py-0.5 rounded bg-slate-200 hover:bg-slate-300 text-slate-800 dark:bg-slate-700 dark:hover:bg-slate-600 dark:text-slate-100 text-[10px] font-semibold cursor-pointer"
                            title="Bỏ sửa tay và lấy lại điểm Lý thuyết từ LMS"
                          >
                            ↺ LMS
                          </button>
                        </div>
                      )}
                    </div>
                    <div className="mt-1 flex items-center gap-1.5">
                      <input
                        type="number"
                        min={0}
                        max={5}
                        step={
                          resolveCheckpointRowEditPolicyUi(cp, classCode || classId).rowIsRobotics
                            ? 0.5
                            : 0.01
                        }
                        placeholder="Chưa chấm"
                        data-testid="manual-lt-input"
                        value={manualTheoryInput}
                        onChange={(e) => {
                          const v = e.target.value;
                          setManualTheoryInput(v);
                          setInlineCpDraftInputs((prev) => ({
                            ...prev,
                            [targetStudent.studentId]: {
                              ...(prev[targetStudent.studentId] || {}),
                              theory: v,
                            },
                          }));
                        }}
                        onBlur={(e) => {
                          void handleCommitManualCpScore(
                            targetStudent.studentId,
                            "theory",
                            e.currentTarget.value
                          );
                        }}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") {
                            e.preventDefault();
                            void handleCommitManualCpScore(
                              targetStudent.studentId,
                              "theory",
                              e.currentTarget.value
                            );
                          }
                        }}
                        disabled={isSavingManualCpScore}
                        className="w-24 px-2 py-1 rounded-lg bg-white text-slate-900 border border-slate-300 dark:bg-slate-900 dark:text-white dark:border-slate-600 text-sm font-bold focus:outline-none focus:ring-2 focus:ring-amber-500"
                      />
                      <span className="text-slate-600 dark:text-slate-400 font-medium">/ 5.0</span>
                    </div>
                  </div>
                )}
                {!isModalLego && (
                  <div className="p-2.5 rounded-xl bg-slate-100 dark:bg-slate-800/80 border border-slate-200 dark:border-slate-700">
                    <div className="flex items-center justify-between gap-1 text-slate-700 dark:text-slate-300">
                      <span>Thực hành</span>
                      {cp.userEditedPractice ? (
                        <div className="flex items-center gap-1">
                          <span
                            data-testid="manual-th-badge"
                            className="px-1.5 py-0.5 rounded bg-amber-200 text-amber-950 dark:bg-amber-500/30 dark:text-amber-200 text-[10px] font-semibold"
                          >
                            ✎ Sửa tay
                          </span>
                          <button
                            type="button"
                            data-testid="reset-manual-th-btn"
                            onMouseDown={(e) => e.preventDefault()}
                            onClick={() => {
                              void handleResetManualCpScore(targetStudent.studentId, "practice");
                            }}
                            disabled={isSavingManualCpScore}
                            className="px-1.5 py-0.5 rounded bg-slate-200 hover:bg-slate-300 text-slate-800 dark:bg-slate-700 dark:hover:bg-slate-600 dark:text-slate-100 text-[10px] font-semibold cursor-pointer"
                            title="Bỏ sửa tay và lấy lại điểm Thực hành từ LMS"
                          >
                            ↺ LMS
                          </button>
                        </div>
                      ) : cp.hasUngradedPractice ? (
                        <span
                          data-testid="waiting-th-badge"
                          className="px-1.5 py-0.5 rounded bg-amber-100 text-amber-900 dark:bg-amber-900/50 dark:text-amber-200 text-[10px] font-semibold"
                        >
                          Chờ chấm (#tab-3)
                        </span>
                      ) : null}
                    </div>
                    <div className="mt-1 flex items-center gap-1.5">
                      <input
                        type="number"
                        min={0}
                        max={5}
                        step={0.01}
                        placeholder={cp.hasUngradedPractice ? "Chờ chấm" : "Chưa chấm"}
                        data-testid="manual-th-input"
                        value={manualPracticeInput}
                        onChange={(e) => {
                          const v = e.target.value;
                          setManualPracticeInput(v);
                          setInlineCpDraftInputs((prev) => ({
                            ...prev,
                            [targetStudent.studentId]: {
                              ...(prev[targetStudent.studentId] || {}),
                              practice: v,
                            },
                          }));
                        }}
                        onBlur={(e) => {
                          void handleCommitManualCpScore(
                            targetStudent.studentId,
                            "practice",
                            e.currentTarget.value
                          );
                        }}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") {
                            e.preventDefault();
                            void handleCommitManualCpScore(
                              targetStudent.studentId,
                              "practice",
                              e.currentTarget.value
                            );
                          }
                        }}
                        disabled={isSavingManualCpScore}
                        className="w-24 px-2 py-1 rounded-lg bg-white text-slate-900 border border-slate-300 dark:bg-slate-900 dark:text-white dark:border-slate-600 text-sm font-bold focus:outline-none focus:ring-2 focus:ring-amber-500"
                      />
                      <span className="text-slate-600 dark:text-slate-400 font-medium">/ 5.0</span>
                    </div>
                  </div>
                )}
                <div className="p-2.5 rounded-xl bg-amber-50 dark:bg-amber-500/15 border border-amber-300 dark:border-amber-500/40 flex items-center justify-between gap-2">
                  <div>
                    <div className="text-amber-900 dark:text-amber-300 font-semibold">
                      TB {modalDnlCount} ô [ĐNL]
                    </div>
                    <div className="text-sm font-bold text-amber-950 dark:text-amber-200 mt-0.5">
                      {modalCompAvg.toFixed(2)} / 5.0
                    </div>
                  </div>
                  {isModalLego && (
                    <span className="text-[11px] font-bold text-amber-900 dark:text-amber-200">
                      Không chấm điểm số LT/TH
                    </span>
                  )}
                </div>
              </div>

              {!isModalLego &&
                resolveCheckpointRowEditPolicyUi(cp, classCode || classId).canEditInlineScores &&
                (() => {
                  const modalCustomQ = safeSanitizeTheoryQResUi(
                    (cp as any).theoryQuestionResults,
                    safeTheoryQuestionCountUi
                  );
                  const modalEffQ =
                    modalCustomQ ||
                    safeMapTheoryScoreToQResUi(cp.theoryScore) ||
                    Array.from({ length: safeTheoryQuestionCountUi }, () => false);
                  const modalTicked = modalEffQ.filter(Boolean).length;
                  return (
                    <div
                      data-testid="cp-modal-theory-questions-bar"
                      className="p-2.5 rounded-xl border-2 border-[#0f172a] dark:border-slate-600 bg-slate-50 dark:bg-slate-950/60 flex flex-wrap items-center gap-1.5 text-xs"
                    >
                      <span
                        className="font-black text-[#0f172a] dark:text-slate-100 mr-1"
                        title="Đồng bộ 1-1 với hàng học viên — tích/bỏ tích câu Lý thuyết (0.5đ/câu)"
                      >
                        ☑ Lý thuyết ({modalTicked}/{safeTheoryQuestionCountUi}):
                      </span>
                      {modalEffQ.map((checked, qIdx) => (
                        <label
                          key={qIdx}
                          className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded border-2 border-[#0f172a] dark:border-slate-500 text-[11px] font-black cursor-pointer select-none ${
                            checked
                              ? "bg-[#facc15] text-[#0f172a]"
                              : "bg-white text-[#0f172a] dark:bg-slate-800 dark:text-slate-100"
                          }`}
                        >
                          <input
                            type="checkbox"
                            data-testid={`cp-modal-theory-q-${qIdx + 1}`}
                            checked={checked}
                            onChange={() => {
                              void handleToggleTheoryQuestion(targetStudent.studentId, qIdx);
                            }}
                            className="w-3.5 h-3.5 accent-[#0f172a] cursor-pointer"
                          />
                          <span>Q{qIdx + 1}</span>
                        </label>
                      ))}
                    </div>
                  );
                })()}

              {proc && (
                <div className="p-3 rounded-xl bg-slate-100 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700/80 text-xs space-y-1">
                  <div className="font-semibold text-slate-800 dark:text-slate-200">
                    📈 Dữ liệu quá trình (Buổi {proc.stageStartSession}–{proc.stageEndSession}):
                  </div>
                  <div className="flex flex-wrap gap-x-4 gap-y-1 text-slate-700 dark:text-slate-300">
                    <span>Có mặt: <strong>{proc.presentCount}</strong> | Muộn: <strong>{proc.lateCount}</strong> | Vắng: <strong>{proc.absentCount}</strong></span>
                    <span>⭐ Sao: <strong>{proc.totalStars}</strong> | 🏅 Top 3: <strong>{proc.totalMedals}</strong> | Lỗi giờ học: <strong>{proc.totalIssues}</strong></span>
                    {proc.homeworkSummary && (
                      <span>
                        📝 BTVN Coding: <strong>{proc.homeworkSummary.completionRatePct}%</strong>
                        {proc.homeworkSummary.avgScore100 !== null ? ` (TB ${proc.homeworkSummary.avgScore100}/100)` : ""}
                      </span>
                    )}
                    {proc.previousCheckpoint && (
                      <span>
                        ⏮️ CP1 (B{proc.previousCheckpoint.sessionNumber}): LT {proc.previousCheckpoint.theoryScore ?? "—"} / TH {proc.previousCheckpoint.practiceScore ?? "—"}
                      </span>
                    )}
                  </div>
                </div>
              )}

              <div className="space-y-2">
                {modalSpecs.map((spec, specIdx) => {
                  const curVal = compScores[spec.key];
                  return (
                    <div
                      key={spec.key}
                      className="flex items-center justify-between gap-3 p-2 rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/60"
                    >
                      <span className="text-xs font-medium text-slate-800 dark:text-slate-200">
                        {specIdx + 1}. {spec.labelVi}
                      </span>
                      <div className="flex items-center gap-1 shrink-0">
                        {[1, 2, 3, 4, 5].map((rating) => {
                          const active = curVal === rating;
                          return (
                            <button
                              key={rating}
                              type="button"
                              onClick={() =>
                                handleUpdateStudentCompetency(
                                  targetStudent.studentId,
                                  spec.key,
                                  rating
                                )
                              }
                              className={`w-7 h-7 rounded-md text-xs font-bold border transition cursor-pointer ${
                                active
                                  ? "bg-amber-600 border-amber-500 text-white shadow-sm"
                                  : "bg-white dark:bg-slate-800 border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-300 hover:border-amber-400"
                              }`}
                            >
                              {rating}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          </div>
        );
      })()}

      {/* Phương án 1 — Checkpoint LMS Score Overwrite Confirmation Modal (v3.9.50) */}
      {checkpointOverwriteModal && checkpointOverwriteModal.conflicts.length > 0 && (
        <div
          data-testid="cp-overwrite-confirm-modal"
          role="dialog"
          aria-modal="true"
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/75 p-4"
          onClick={() => {
            if (!isConfirmingCpOverwrite) {
              setCheckpointOverwriteModal(null);
            }
          }}
        >
          <div
            className="w-full max-w-2xl rounded-2xl bg-white dark:bg-slate-900 border-2 border-[#0f172a] dark:border-amber-400 shadow-[4px_4px_0_#0f172a] dark:shadow-[4px_4px_0_#020617] p-5 space-y-4 text-[#0f172a] dark:text-slate-100 max-h-[85vh] overflow-y-auto"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between gap-3 border-b-2 border-[#0f172a] dark:border-slate-700 pb-3">
              <h3 className="text-base font-black text-[#0f172a] dark:text-white">
                ⚠️ Xác nhận ghi đè điểm Checkpoint lên LMS ({checkpointOverwriteModal.conflicts.length} học viên)
              </h3>
              <button
                type="button"
                disabled={isConfirmingCpOverwrite}
                onClick={() => {
                  setCheckpointOverwriteModal(null);
                  setStatusMessage({
                    type: "info",
                    text: "Đã hủy ghi đè — giữ nguyên điểm hiện có trên LMS.",
                  });
                }}
                className="neo-btn-neutral px-2.5 py-1 rounded-lg text-xs font-black cursor-pointer disabled:opacity-50"
              >
                ✕
              </button>
            </div>

            {checkpointOverwriteModal.driftedOnRetry && (
              <div
                data-testid="cp-overwrite-drift-alert"
                className="p-2.5 rounded-xl border-2 border-[#0f172a] dark:border-rose-400 bg-rose-100 text-rose-950 dark:bg-rose-950/70 dark:text-rose-100 text-xs font-bold"
              >
                ⚠️ Điểm trên LMS vừa thay đổi trong lúc xác nhận — vui lòng đối chiếu lại bảng dưới đây trước khi bấm ghi đè.
              </div>
            )}

            <div className="rounded-xl border-2 border-[#0f172a] dark:border-slate-600 overflow-hidden">
              <table className="w-full text-left text-xs">
                <thead className="mindx-thead font-black">
                  <tr>
                    <th className="px-3 py-2">Học viên</th>
                    <th className="px-3 py-2">Điểm hiện có trên LMS (LT / TH)</th>
                    <th className="px-3 py-2">Điểm mới trên Bot (LT / TH)</th>
                  </tr>
                </thead>
                <tbody>
                  {checkpointOverwriteModal.conflicts.map((conflict) => (
                    <tr
                      key={conflict.studentId}
                      data-testid={`cp-overwrite-row-${conflict.studentId}`}
                      className="border-t border-slate-200 dark:border-slate-700"
                    >
                      <td className="px-3 py-2 font-black text-[#0f172a] dark:text-white">
                        {conflict.fullName || conflict.studentId}
                      </td>
                      <td className="px-3 py-2 font-bold text-slate-700 dark:text-slate-300">
                        LT: {formatCpScoreDisplayUi(conflict.liveTheoryScore)} / TH:{" "}
                        {formatCpScoreDisplayUi(conflict.livePracticeScore)}
                      </td>
                      <td className="px-3 py-2 font-black text-amber-900 dark:text-amber-300">
                        LT: {formatCpScoreDisplayUi(conflict.localTheoryScore)} / TH:{" "}
                        {formatCpScoreDisplayUi(conflict.localPracticeScore)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
              <button
                type="button"
                data-testid="cp-overwrite-cancel-btn"
                disabled={isConfirmingCpOverwrite}
                onClick={() => {
                  setCheckpointOverwriteModal(null);
                  setStatusMessage({
                    type: "info",
                    text: "Đã hủy ghi đè — giữ nguyên điểm hiện có trên LMS.",
                  });
                }}
                className="neo-btn-neutral px-3.5 py-2 rounded-lg text-xs font-black cursor-pointer disabled:opacity-50"
              >
                Hủy (Giữ nguyên LMS)
              </button>
              <button
                type="button"
                data-testid="cp-overwrite-confirm-btn"
                disabled={isConfirmingCpOverwrite}
                onClick={() => {
                  void handleConfirmOverwriteCheckpointScores();
                }}
                className="neo-btn-yellow px-4 py-2 rounded-lg text-xs font-black cursor-pointer disabled:opacity-50"
              >
                {isConfirmingCpOverwrite
                  ? "Đang ghi đè LMS..."
                  : "Xác nhận ghi đè điểm lên LMS"}
              </button>
            </div>
          </div>
        </div>
      )}
      <SyllabusQrModal
        open={Boolean(qrModalTarget)}
        onClose={() => setQrModalTarget(null)}
        url={qrModalTarget?.url || ""}
        title={qrModalTarget?.title || ""}
        subtitle={qrModalTarget?.subtitle}
      />

      <StudentProgressDrawer
        open={Boolean(progressDrawerTarget)}
        onClose={() => setProgressDrawerTarget(null)}
        classId={normalizedActiveCode}
        studentId={progressDrawerTarget?.studentId || ""}
        studentName={progressDrawerTarget?.fullName || ""}
        upToSessionNumber={activeSessionNumber || 1}
      />
      </div>
    </div>
  );
}
