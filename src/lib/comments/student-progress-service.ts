/**
 * MINDX AUTOMATION BOT — READ-ONLY 14-SESSION STUDENT PROGRESS & PRIOR MEMORY SERVICE (v3.9.75)
 *
 * Strictly READ-ONLY:
 * - 0 AI calls
 * - 0 SQLite writes (reads Session 14 strictly via `session14EvalRepo.findOne`, NEVER `getOrInit`)
 * - 0 LMS network calls / 0 Playwright calls
 * - 0 disk writes
 *
 * Enforces:
 * - Deterministic `teacherScopeKey` & `allowedSessionNumbers` across MAIN / SUBSTITUTE / TRANSFERRED_OUT & rotated sessions
 * - Strict temporal cutoff (`upToSessionNumber`) on BOTH `timeline[]` and ALL `overview` aggregates
 * - Honest 5-state attendance (`NOT_STARTED | UNKNOWN | PRESENT | LATE | ABSENT`)
 * - Honest BTVN status separation for Coding (`GRADED` incl. real `0` vs `SUBMITTED_UNGRADED` vs `NOT_SUBMITTED` vs `REDO`); omitted (`null`) for Robotics/LEGO
 * - Dual-source issue deduplication (`classroom_log` + `session_note`) with original evidence provenance
 * - LEGO 7-[ĐNL] (no LT/TH) vs Coding/VEX (LT/TH + 9-[ĐNL]) Checkpoint accuracy
 * - Safe `PENDING_VERIFICATION` syllabus filtering (never leaks pending syllabus content into summaries/prompts)
 * - Strict PII anonymization via `scrubPeerNamesAndContacts` for all AI excerpts & prior memory
 */

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { config } from "../config";
import { assertPathAllowed } from "../security/path-allowlist";
import {
  classSessionRepo,
  classroomSessionLogRepo,
  getDb,
  reportCardRepo,
  scoreMatrixRepo,
  session14EvalRepo,
  sessionFeedbackRepo,
  studentRepo,
  type ClassSessionRecord,
  type ClassroomSessionLogRecord,
  type SessionFeedbackRecord,
  type SpckSession14EvaluationRecord,
} from "../db/sqlite";
import {
  getClassSyllabusOverrides,
  getCoursesSyllabus,
  getRunningClasses,
  resolveConfigDir,
  type CourseSession,
  type CourseSyllabus,
} from "../db/json-config";
import {
  isSyllabusContentPendingVerification,
  isTopicFromUnverifiedSyllabus,
  isUnverifiedSyllabusPlaceholderText,
  resolveCourseSyllabusForClass,
} from "../curriculum/course-progression";
import {
  getSubstituteClassMeta,
  normalizeTeacherUsername,
  type SubstituteClassEntry,
  type TeacherClassRole,
} from "../classes/substitute-classes";
import { resolveLmsTokenFilePath } from "../lms/lms-http-client";
import {
  calculateCompetencyAverageForClassPure,
  isDedicatedCheckpointLessonPure,
  isLegoRoboticsClassCodePure,
  isRoboticsClassCodePure,
  parseCheckpointDataJson,
  resolveCheckpointColumnStagePure,
  resolveCheckpointStageForSession,
  stripExistingCheckpointHeaderLine,
  type CheckpointStudentData,
} from "../checkpoint/checkpoint-competency";
import { extractCheckpointSubmissionScoresForClass } from "../checkpoint/checkpoint-history-loader";
import {
  CLASSROOM_ISSUE_ITEMS,
  parseClassroomCountsRecord,
  reconcileTop3ClassMedals,
  type ClassroomAttendanceStatus,
  type ClassroomIssueKey,
  type ClassroomStoredPraiseKey,
  type ClassroomStudentState,
} from "../classroom/classroom-manager-helpers";
import {
  extractRecordedIssuesForPrompt,
  scrubPeerNamesAndContacts,
} from "../gemini/comment-generator";
import { parseThreeBulletComment } from "./comment-qc-guard";
import { stripVietnameseDiacritics } from "../utils/vietnamese-match";

export const PROGRESS_AI_TEMPLATE_VERSION = "v1";
export const DEFAULT_PRIOR_MEMORY_MAX_CHARS = 600;
export const DEFAULT_PROGRESS_EXCERPT_MAX_CHARS = 3200;

export type ProgressAttendanceStatus =
  | "NOT_STARTED"
  | "UNKNOWN"
  | "PRESENT"
  | "LATE"
  | "ABSENT";

export type ProgressBtvnStatus =
  | "GRADED"
  | "SUBMITTED_UNGRADED"
  | "NOT_SUBMITTED"
  | "REDO";

export type IssueEvidenceSource = "classroom_log" | "session_note";

export interface TeacherProgressScope {
  teacherScopeKey: string;
  role: TeacherClassRole;
  isRestricted: boolean;
  allowedSessionNumbers: number[] | null;
  excludedSessionNumbers: number[];
  mainTeacherName?: string;
  transferredAfterSession?: number;
  otherTeacherBySession: Record<string, string>;
}

export interface StudentProgressDeduplicatedIssue {
  key: string;
  label: string;
  count: number;
  sources: IssueEvidenceSource[];
  evidenceSnippets: string[];
}

export interface StudentProgressSessionBtvn {
  status: ProgressBtvnStatus;
  score: number | null;
  maxScore: number | null;
  title?: string;
}

export interface StudentProgressSessionCheckpoint {
  cpStage: 1 | 2;
  isLego: boolean;
  hasTheoryPractice: boolean;
  theoryScore: number | null;
  practiceScore: number | null;
  competencyAverage: number | null;
  competencyCount: 7 | 9;
}

export interface StudentProgressSession14Summary {
  status: string;
  demoTotalScore: number | null;
  competencyTotalScore: number | null;
  awardRanking: string;
  verifiedAt: string | null;
}

export interface StudentProgressTimelineItem {
  sessionNumber: number;
  sessionId: string;
  date: string;
  topic: string;
  topicPendingVerification: boolean;
  attendanceStatus: ProgressAttendanceStatus;
  stars: number;
  medals: number;
  issues: StudentProgressDeduplicatedIssue[];
  btvn: StudentProgressSessionBtvn | null;
  checkpoint: StudentProgressSessionCheckpoint | null;
  session14: StudentProgressSession14Summary | null;
  commentStatus: string | null;
  hasVerifiedOrApprovedComment: boolean;
}

export interface StudentProgressBtvnOverview {
  assignedCount: number;
  gradedCount: number;
  submittedUngradedCount: number;
  notSubmittedCount: number;
  redoCount: number;
  avgScore100: number | null;
  submissionRatePct: number | null;
}

export interface StudentProgressOverview {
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
    byCategory: Record<string, { label: string; count: number; sessions: number[] }>;
  };
  btvn: StudentProgressBtvnOverview | null;
  checkpoints: Array<{
    sessionNumber: number;
    cpStage: 1 | 2;
    isLego: boolean;
    hasTheoryPractice: boolean;
    theoryScore: number | null;
    practiceScore: number | null;
    competencyAverage: number | null;
    competencyCount: 7 | 9;
  }>;
  session14: StudentProgressSession14Summary | null;
  verifiedOrApprovedCommentsCount: number;
}

export interface StudentProgressProfile {
  classId: string;
  studentId: string;
  studentName: string;
  isActive: boolean;
  upToSessionNumber: number;
  scope: TeacherProgressScope;
  overview: StudentProgressOverview;
  timeline: StudentProgressTimelineItem[];
  historyFingerprint: string;
  previewExcerpt: string;
  previewExcerptHash: string;
}

export interface BuildStudentProgressParams {
  classId: string;
  studentId: string;
  upToSessionNumber?: number | null;
  teacherAccountOverride?: string;
  nowMs?: number;
}

export interface BuildPriorMemoryParams {
  classId: string;
  studentId: string;
  currentSessionNumber: number;
  targetFullName: string;
  targetAnonId?: string;
  allClassStudentNames?: string[];
  teacherAccountOverride?: string;
  maxChars?: number;
}

export interface PriorMemoryForSessionAiResult {
  memoryText: string;
  includedSessions: number[];
  priorIssueCategories: string[];
  priorIssueCounts: Record<string, number>;
  teacherScopeKey: string;
  isRestrictedScope: boolean;
}

const STORED_PRAISE_KEYS: readonly ClassroomStoredPraiseKey[] = [
  "phat_bieu",
  "lam_tot",
  "huy_hieu",
  "huy_hieu_off",
];
const ISSUE_KEYS = CLASSROOM_ISSUE_ITEMS.map((i) => i.key) as readonly ClassroomIssueKey[];

const CANONICAL_ISSUE_LABELS: Record<string, string> = {
  di_muon: "Đi học muộn",
  chua_btvn: "Chưa hoàn thành BTVN",
  noi_chuyen: "Nói chuyện riêng",
  khong_chu_y: "Mất tập trung",
  viec_rieng: "Làm việc riêng",
  roi_cho: "Tự ý rời chỗ",
  toc_do_thai_do: "Thái độ thực hành chưa nghiêm túc",
};

const ISSUE_CLASSIFY_RULES: ReadonlyArray<{ key: string; re: RegExp }> = [
  {
    key: "di_muon",
    re: /(?:(?:đi(?:\s+học)?|đến(?:\s+lớp)?|vào(?:\s+lớp)?)\s+(?:hơi\s+|khá\s+|bị\s+|còn\s+)?(?:muộn|trễ)|trễ\s*giờ|muộn\s*giờ)/i,
  },
  {
    key: "chua_btvn",
    re: /(?:(?:chưa|không|quên|thiếu|bỏ\s*sót)\s*(?:hoàn\s*thành|làm|nộp|mang|gửi)?\s*(?:đủ\s*|hết\s*)?(?:btvn|bài\s*tập\s*về\s*nhà|bài\s*tập)|(?:btvn|bài\s*tập\s*về\s*nhà)\s*(?:chưa\s*(?:hoàn\s*thành|làm|nộp|xong|đủ)|còn\s*thiếu|bị\s*thiếu|chưa\s*đạt))/i,
  },
  {
    key: "noi_chuyen",
    re: /(?:nói\s*chuyện|trò\s*chuyện\s*riêng|trao\s*đổi\s*riêng|làm\s*ồn)/i,
  },
  {
    key: "khong_chu_y",
    re: /(?:mất\s*tập\s*trung|không\s*chú\s*ý|thiếu\s*tập\s*trung|cần\s*nhắc\s*tập\s*trung|[sx]ao\s*nhãng|lơ\s*(?:đãng|là)|phân\s*tâm)/i,
  },
  {
    key: "viec_rieng",
    re: /(?:làm\s*việc\s*riêng|việc\s*riêng|chơi\s*(?:game|riêng))/i,
  },
  {
    key: "roi_cho",
    re: /(?:rời\s*(?:khỏi\s*)?chỗ|đi\s*lại)/i,
  },
  {
    key: "toc_do_thai_do",
    re: /(?:chưa\s*nghiêm\s*túc|thiếu\s*nghiêm\s*túc|lười|trì\s*hoãn)/i,
  },
];

const STARTUP_TEACHER_USERNAME = normalizeTeacherUsername(
  config.lmsUsername || config.teachingUsername || ""
);

function sha256Hex(raw: string): string {
  return crypto.createHash("sha256").update(raw).digest("hex");
}

/**
 * Safely checks the shared `PENDING_VERIFICATION` contract on CourseSyllabus or CourseSession
 * without assuming the optional property exists.
 */
export function isSyllabusPendingVerification(
  course?: unknown,
  sess?: unknown
): boolean {
  return isSyllabusContentPendingVerification(
    course as Pick<CourseSyllabus, "contentStatus"> | null | undefined,
    sess as Pick<CourseSession, "contentStatus"> | null | undefined
  );
}

function assertReadablePathWithinAllowlistOrTmp(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  const realTarget = fs.existsSync(resolved) ? fs.realpathSync(resolved) : resolved;
  try {
    const realTmp = fs.realpathSync(os.tmpdir());
    const normReal = process.platform === "win32" ? realTarget.toLowerCase() : realTarget;
    const normTmp = process.platform === "win32" ? realTmp.toLowerCase() : realTmp;
    if (normReal === normTmp || normReal.startsWith(normTmp + path.sep)) {
      return realTarget;
    }
  } catch {
    // Fall through to strict Path Allowlist verification
  }
  return assertPathAllowed(realTarget);
}

/**
 * Pure read-only syllabus loader that NEVER creates files on disk when `courses_syllabus.json` is absent.
 */
function readSyllabusListReadOnly(): CourseSyllabus[] {
  try {
    const cfgDir = resolveConfigDir();
    const syllabusPath = assertPathAllowed(path.join(cfgDir, "courses_syllabus.json"));
    if (!fs.existsSync(syllabusPath)) {
      return [];
    }
    return getCoursesSyllabus() || [];
  } catch {
    return [];
  }
}

/**
 * Pure read-only override map loader that NEVER creates files on disk when absent
 * and delegates parsing/allowlist enforcement to `getClassSyllabusOverrides`.
 */
function readClassSyllabusOverridesReadOnly(): Record<string, string> {
  try {
    const cfgDir = resolveConfigDir();
    const overridesPath = assertPathAllowed(path.join(cfgDir, "class_syllabus_overrides.json"));
    if (!fs.existsSync(overridesPath)) {
      return {};
    }
    return getClassSyllabusOverrides() || {};
  } catch {
    return {};
  }
}

function findMatchedCourseInSyllabus(
  classCode: string,
  syllabusList: readonly CourseSyllabus[]
): CourseSyllabus | undefined {
  const overrides = readClassSyllabusOverridesReadOnly();
  const res = resolveCourseSyllabusForClass(classCode, syllabusList, overrides);
  return res.course || undefined;
}

interface SafeTeacherTokenIdentity {
  username: string;
  email: string;
  userId: string;
}

/**
 * Reads non-secret identity metadata (`username`, `email`, `userId`) from cached LMS teacher token file
 * without ever reading or exposing `idToken`, `refreshToken`, `firebaseApiKey`, or launching Playwright.
 */
function readSafeTeacherTokenMetadata(): SafeTeacherTokenIdentity | null {
  try {
    const tokenPath = resolveLmsTokenFilePath("TEACHER");
    if (!tokenPath) return null;
    const safeTokenPath = assertReadablePathWithinAllowlistOrTmp(tokenPath);
    if (!fs.existsSync(safeTokenPath)) return null;
    const raw = fs.readFileSync(safeTokenPath, "utf-8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    if (parsed.role && String(parsed.role).toUpperCase() !== "TEACHER") return null;

    const username = normalizeTeacherUsername(parsed.username || "");
    const email = String(parsed.email || "").trim().toLowerCase();
    const userId = String(parsed.userId || "").trim();
    if (!username && !email && !userId) return null;
    return { username, email, userId };
  } catch {
    return null;
  }
}

function resolveActiveTeacherAccountSignature(override?: string): string {
  const cleanOverride = normalizeTeacherUsername(override || "");
  if (cleanOverride) {
    return `override:${cleanOverride}`;
  }

  const liveEnvRaw = (
    process.env.LMS_USERNAME ||
    process.env.TEACHING_USERNAME ||
    process.env.MINDX_USERNAME ||
    ""
  ).trim();
  const liveEnvNorm = normalizeTeacherUsername(liveEnvRaw);
  const envMutatedSinceStartup =
    Boolean(liveEnvNorm) && liveEnvNorm !== STARTUP_TEACHER_USERNAME;

  const tokenMeta = readSafeTeacherTokenMetadata();
  const hasExplicitTokenDir = Boolean(
    process.env.MINDX_LMS_TOKEN_DIR?.trim() || process.env.MINDX_ROLE_STATE_DIR?.trim()
  );

  if (tokenMeta) {
    const tokenUserNorm =
      tokenMeta.username || normalizeTeacherUsername(tokenMeta.email);
    const tokenMatchesEnv =
      !liveEnvNorm ||
      (tokenUserNorm !== "" && tokenUserNorm === liveEnvNorm) ||
      (tokenMeta.email !== "" && tokenMeta.email === liveEnvRaw.toLowerCase());

    if ((hasExplicitTokenDir && !envMutatedSinceStartup) || tokenMatchesEnv) {
      const parts = [
        tokenMeta.userId ? `uid:${tokenMeta.userId}` : "",
        tokenUserNorm ? `u:${tokenUserNorm}` : "",
        tokenMeta.email ? `e:${tokenMeta.email}` : "",
      ].filter(Boolean);
      if (parts.length > 0) {
        return parts.join("|");
      }
    }
  }

  if (liveEnvNorm) {
    const envEmail = liveEnvRaw.includes("@") ? liveEnvRaw.toLowerCase() : "";
    return envEmail ? `u:${liveEnvNorm}|e:${envEmail}` : `u:${liveEnvNorm}`;
  }

  if (STARTUP_TEACHER_USERNAME) {
    return `u:${STARTUP_TEACHER_USERNAME}`;
  }

  return "local:default_teacher";
}

function normalizeValidSessionNumbers(nums?: readonly number[] | null): number[] {
  if (!Array.isArray(nums)) return [];
  const out = new Set<number>();
  for (const raw of nums) {
    const n = Math.trunc(Number(raw));
    if (Number.isInteger(n) && n >= 1 && n <= 14) {
      out.add(n);
    }
  }
  return Array.from(out).sort((a, b) => a - b);
}

/**
 * Resolves the active teacher's deterministic progress scope & allowed sessions for `classId`.
 * - `allowedSessionNumbers === null`: full access (MAIN owner of an unchanged class with 0 other-teacher sessions).
 * - `allowedSessionNumbers === number[]`: strictly restricted subset for SUBSTITUTE, TRANSFERRED_OUT, or rotated/covered sessions.
 * - Deterministic `teacherScopeKey`: SHA-256 over normalized account + role + allowedSessions signature (0 raw PII/secrets).
 */
export function resolveTeacherProgressScope(
  classId: string,
  options?: {
    teacherAccountOverride?: string;
    substituteMetaOverride?: SubstituteClassEntry | null;
  }
): TeacherProgressScope {
  const normalizedClassId = String(classId || "").trim().toUpperCase();
  const accountSignature = resolveActiveTeacherAccountSignature(
    options?.teacherAccountOverride
  );
  const subMeta =
    options?.substituteMetaOverride !== undefined
      ? options.substituteMetaOverride
      : normalizedClassId
        ? getSubstituteClassMeta(normalizedClassId)
        : null;

  const otherTeacherBySession: Record<string, string> = {};
  const otherSessionSet = new Set<number>();
  if (subMeta?.otherTeacherBySession && typeof subMeta.otherTeacherBySession === "object") {
    for (const [k, v] of Object.entries(subMeta.otherTeacherBySession)) {
      const n = Math.trunc(Number(k));
      const teacherName = String(v || "").trim();
      if (Number.isInteger(n) && n >= 1 && n <= 14 && teacherName) {
        otherTeacherBySession[String(n)] = teacherName;
        otherSessionSet.add(n);
      }
    }
  }

  const role: TeacherClassRole =
    subMeta?.role === "TRANSFERRED_OUT" || subMeta?.isTransferredOut
      ? "TRANSFERRED_OUT"
      : subMeta?.role === "SUBSTITUTE" || subMeta?.isSubstitute
        ? "SUBSTITUTE"
        : "MAIN";

  const substituteSessions = normalizeValidSessionNumbers(subMeta?.substituteSessions);
  const myScheduledSessions = normalizeValidSessionNumbers(subMeta?.myScheduledSessions);
  const transferredAfter =
    typeof subMeta?.transferredAfterSession === "number" &&
    Number.isFinite(subMeta.transferredAfterSession)
      ? Math.max(0, Math.min(14, Math.trunc(subMeta.transferredAfterSession)))
      : undefined;

  let allowedSessionNumbers: number[] | null = null;

  if (role === "SUBSTITUTE") {
    const allowedSet = new Set<number>(substituteSessions);
    for (const s of myScheduledSessions) {
      if (!otherSessionSet.has(s)) {
        allowedSet.add(s);
      }
    }
    allowedSessionNumbers = Array.from(allowedSet).sort((a, b) => a - b);
  } else if (role === "TRANSFERRED_OUT") {
    if (myScheduledSessions.length > 0) {
      allowedSessionNumbers = myScheduledSessions.filter((s) => {
        if (otherSessionSet.has(s)) return false;
        if (transferredAfter !== undefined && transferredAfter > 0 && s > transferredAfter) {
          return false;
        }
        return true;
      });
    } else if (transferredAfter !== undefined) {
      const list: number[] = [];
      for (let s = 1; s <= transferredAfter; s++) {
        if (!otherSessionSet.has(s)) {
          list.push(s);
        }
      }
      allowedSessionNumbers = list;
    } else {
      // Fail-closed when transferred out with unknown handover point
      allowedSessionNumbers = [];
    }
  } else {
    // MAIN role: if another teacher taught some sessions (mid-course takeover or substitute coverage),
    // restrict to sessions NOT taught solely by another teacher.
    if (otherSessionSet.size > 0) {
      const mySet = new Set<number>(myScheduledSessions);
      const allowed: number[] = [];
      for (let s = 1; s <= 14; s++) {
        if (!otherSessionSet.has(s) || mySet.has(s)) {
          allowed.push(s);
        }
      }
      allowedSessionNumbers = allowed;
    } else {
      allowedSessionNumbers = null;
    }
  }

  const excludedSessionNumbers: number[] = [];
  if (allowedSessionNumbers !== null) {
    const allowedSet = new Set(allowedSessionNumbers);
    for (let s = 1; s <= 14; s++) {
      if (!allowedSet.has(s)) {
        excludedSessionNumbers.push(s);
      }
    }
  }

  const scopeCanonical = JSON.stringify({
    v: 1,
    account: accountSignature,
    role,
    allowed: allowedSessionNumbers === null ? "ALL" : allowedSessionNumbers,
  });
  const teacherScopeKey = `scope_${sha256Hex(scopeCanonical).slice(0, 32)}`;

  return {
    teacherScopeKey,
    role,
    isRestricted: allowedSessionNumbers !== null,
    allowedSessionNumbers,
    excludedSessionNumbers,
    ...(subMeta?.mainTeacherName ? { mainTeacherName: subMeta.mainTeacherName } : {}),
    ...(role === "TRANSFERRED_OUT" && transferredAfter !== undefined
      ? { transferredAfterSession: transferredAfter }
      : {}),
    otherTeacherBySession,
  };
}

function parseSessionNumberSafe(sessionId: string, dbNum?: number | null): number {
  if (typeof dbNum === "number" && Number.isInteger(dbNum) && dbNum >= 1 && dbNum <= 14) {
    return dbNum;
  }
  const m = String(sessionId || "")
    .trim()
    .match(/(?:^|[_-])SESS(?:ION)?[_-]?0*(\d+)$/i);
  if (!m) return 0;
  const parsed = Number(m[1]);
  return Number.isInteger(parsed) && parsed >= 1 && parsed <= 14 ? parsed : 0;
}

function parseDateEndOfDayMsSafe(rawDate?: string | null): number | null {
  const s = String(rawDate || "").trim();
  if (!s) return null;
  const dmy = s.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/);
  if (dmy) {
    const dd = Number(dmy[1]);
    const mm = Number(dmy[2]);
    const yyyy = Number(dmy[3]);
    const ms = Date.UTC(yyyy, mm - 1, dd, 16, 59, 59, 999); // 23:59:59 VN (UTC+7)
    return Number.isFinite(ms) ? ms : null;
  }
  const ymd = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (ymd) {
    const yyyy = Number(ymd[1]);
    const mm = Number(ymd[2]);
    const dd = Number(ymd[3]);
    const ms = Date.UTC(yyyy, mm - 1, dd, 16, 59, 59, 999);
    return Number.isFinite(ms) ? ms : null;
  }
  const parsed = Date.parse(s);
  return Number.isFinite(parsed) ? parsed : null;
}

function normalizeExplicitAttendance(
  raw?: string | null
): "PRESENT" | "LATE" | "ABSENT" | null {
  const upper = String(raw || "").trim().toUpperCase();
  if (upper === "PRESENT") return "PRESENT";
  if (upper === "LATE") return "LATE";
  if (upper === "ABSENT" || upper === "EXCUSED") return "ABSENT";
  return null;
}

function parseIssueCountFromText(raw: string): number {
  const m = String(raw || "").match(/(?:\(\s*(\d+)\s*lần\s*\)|(?<![\d.,])\b(\d+)\s*lần\b)/i);
  if (!m) return 1;
  const n = Number(m[1] ?? m[2]);
  return Number.isInteger(n) && n >= 1 ? Math.min(99, n) : 1;
}

function classifyCanonicalIssueKey(rawIssueText: string): { key: string; label: string } {
  const cleaned = String(rawIssueText || "")
    .normalize("NFC")
    .replace(/\*\*([^*\n]+)\*\*/g, "$1")
    .replace(/\(\s*\d+\s*lần\s*\)/gi, "")
    .replace(/(?<![\d.,])\b\d+\s*lần\b/gi, "")
    .replace(/^\s*[+•-]\s*/, "")
    .replace(/[:.\s]+$/, "")
    .trim();

  for (const rule of ISSUE_CLASSIFY_RULES) {
    if (rule.re.test(cleaned)) {
      return {
        key: rule.key,
        label: CANONICAL_ISSUE_LABELS[rule.key] || cleaned,
      };
    }
  }

  const slug = stripVietnameseDiacritics(cleaned)
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 48);
  return {
    key: slug ? `custom:${slug}` : "custom:other",
    label: cleaned || "Lỗi ghi nhận khác",
  };
}

function deduplicateIssuesForSession(params: {
  classroomLog?: ClassroomSessionLogRecord;
  feedback?: SessionFeedbackRecord;
  effectiveAttendance: ProgressAttendanceStatus;
  isRobotics: boolean;
  scrub: (text: string) => string;
}): StudentProgressDeduplicatedIssue[] {
  const { classroomLog, feedback, effectiveAttendance, isRobotics, scrub } = params;
  if (effectiveAttendance === "ABSENT" || effectiveAttendance === "NOT_STARTED") {
    return [];
  }

  const merged = new Map<
    string,
    {
      key: string;
      label: string;
      count: number;
      sources: Set<IssueEvidenceSource>;
      snippets: Set<string>;
    }
  >();

  const registerIssue = (
    key: string,
    label: string,
    count: number,
    source: IssueEvidenceSource,
    snippet: string
  ) => {
    const safeCount = Math.max(1, Math.min(99, Math.trunc(Number(count) || 1)));
    const safeSnippet = scrub(snippet).trim();
    const existing = merged.get(key);
    if (existing) {
      existing.count = Math.max(existing.count, safeCount);
      existing.sources.add(source);
      if (safeSnippet) existing.snippets.add(safeSnippet);
    } else {
      merged.set(key, {
        key,
        label,
        count: safeCount,
        sources: new Set<IssueEvidenceSource>([source]),
        snippets: new Set<string>(safeSnippet ? [safeSnippet] : []),
      });
    }
  };

  // Source 1: classroom_session_logs
  if (classroomLog) {
    const issueCounts = parseClassroomCountsRecord(classroomLog.issueCountsJson, ISSUE_KEYS);
    for (const def of CLASSROOM_ISSUE_ITEMS) {
      const cnt = Number(issueCounts[def.key] || 0);
      if (cnt > 0) {
        const snippet =
          cnt > 1 ? `${def.label} (${cnt} lần)` : def.label;
        registerIssue(
          def.key,
          CANONICAL_ISSUE_LABELS[def.key] || def.label,
          cnt,
          "classroom_log",
          snippet
        );
      }
    }
    if (
      normalizeExplicitAttendance(classroomLog.attendanceStatus) === "LATE" &&
      !merged.has("di_muon")
    ) {
      registerIssue("di_muon", CANONICAL_ISSUE_LABELS.di_muon, 1, "classroom_log", "Đi muộn");
    }
    const quickNote = String(classroomLog.teacherQuickNote || "").trim();
    if (quickNote) {
      const extractedQuick = extractRecordedIssuesForPrompt(
        quickNote,
        [],
        classroomLog.attendanceStatus,
        { isRoboticsClass: isRobotics, quickTagCategories: [] }
      );
      for (const issueText of extractedQuick.recordedIssues) {
        const { key, label } = classifyCanonicalIssueKey(issueText);
        const cnt = parseIssueCountFromText(issueText);
        registerIssue(key, label, cnt, "classroom_log", issueText);
      }
    }
  }

  // Source 2: session_feedbacks.teacherNote (+ LATE attendance on feedback if not yet logged)
  if (feedback) {
    const note = String(feedback.teacherNote || "").trim();
    if (note) {
      const extractedNote = extractRecordedIssuesForPrompt(
        note,
        [],
        feedback.attendanceStatus,
        { isRoboticsClass: isRobotics, quickTagCategories: [] }
      );
      for (const issueText of extractedNote.recordedIssues) {
        const { key, label } = classifyCanonicalIssueKey(issueText);
        const cnt = parseIssueCountFromText(issueText);
        registerIssue(key, label, cnt, "session_note", issueText);
      }
    } else if (
      normalizeExplicitAttendance(feedback.attendanceStatus) === "LATE" &&
      !merged.has("di_muon")
    ) {
      registerIssue("di_muon", CANONICAL_ISSUE_LABELS.di_muon, 1, "session_note", "Đi muộn");
    }
  }

  const displayOrder = [
    "di_muon",
    "chua_btvn",
    "noi_chuyen",
    "khong_chu_y",
    "viec_rieng",
    "roi_cho",
    "toc_do_thai_do",
  ];

  return Array.from(merged.values())
    .sort((a, b) => {
      const idxA = displayOrder.indexOf(a.key);
      const idxB = displayOrder.indexOf(b.key);
      const rankA = idxA >= 0 ? idxA : 99;
      const rankB = idxB >= 0 ? idxB : 99;
      if (rankA !== rankB) return rankA - rankB;
      return a.key.localeCompare(b.key);
    })
    .map((item) => ({
      key: item.key,
      label: item.label,
      count: item.count,
      sources: Array.from(item.sources).sort() as IssueEvidenceSource[],
      evidenceSnippets: Array.from(item.snippets).slice(0, 3),
    }));
}

interface ScopedBtvnExtractionResult {
  bySession: Map<number, StudentProgressSessionBtvn>;
  overview: StudentProgressBtvnOverview;
}

function extractScopedCodingBtvn(params: {
  classId: string;
  studentId: string;
  lmsStudentId?: string;
  scopedSessionSet: Set<number>;
}): ScopedBtvnExtractionResult {
  const { classId, studentId, lmsStudentId, scopedSessionSet } = params;
  const items: Array<{
    sessionNumber: number;
    status: ProgressBtvnStatus;
    score: number | null;
    maxScore: number | null;
    title?: string;
  }> = [];
  const coveredSessions = new Set<number>();

  // 1. Primary source: score_matrix_cache
  try {
    const cached =
      typeof scoreMatrixRepo?.findByClass === "function"
        ? scoreMatrixRepo.findByClass(classId)
        : null;
    const matrix = cached?.matrix;
    if (matrix && Array.isArray(matrix.columns) && Array.isArray(matrix.rows)) {
      const studentRow = matrix.rows.find((row: any) => {
        const sid = String(row?.studentId || "").trim();
        const uid = String(row?.studentUid || "").trim();
        return (
          sid === studentId ||
          uid === studentId ||
          (Boolean(lmsStudentId) && (sid === lmsStudentId || uid === lmsStudentId))
        );
      });

      for (const col of matrix.columns) {
        const isCpCol =
          isDedicatedCheckpointLessonPure({
            title: col?.title,
            lessonType: col?.lessonType,
          }) ||
          resolveCheckpointColumnStagePure({
            id: col?.lessonId || col?.columnId,
            title: col?.title,
            lessonType: col?.lessonType,
          }) !== null;
        if (isCpCol) continue;

        const sNum = Math.trunc(Number(col?.sessionNumber || 0));
        if (!scopedSessionSet.has(sNum)) continue;

        const colId = String(col?.columnId || "").trim();
        if (!colId) continue;

        const cell = studentRow?.cells?.[colId];
        const rawStatus = String(cell?.status || "NOT_SUBMITTED").trim().toUpperCase();
        const maxScore =
          typeof cell?.maxScore === "number" && Number.isFinite(cell.maxScore) && cell.maxScore > 0
            ? cell.maxScore
            : 100;

        let status: ProgressBtvnStatus;
        let score: number | null = null;

        if (rawStatus === "GRADED") {
          status = "GRADED";
          score =
            typeof cell?.score === "number" && Number.isFinite(cell.score)
              ? cell.score
              : null;
        } else if (rawStatus === "SUBMITTED_UNGRADED") {
          status = "SUBMITTED_UNGRADED";
          score = null;
        } else if (rawStatus === "REDO_REQUESTED" || rawStatus === "REDO") {
          status = "REDO";
          score = null;
        } else {
          status = "NOT_SUBMITTED";
          score = null;
        }

        items.push({
          sessionNumber: sNum,
          status,
          score,
          maxScore,
          title: typeof col?.title === "string" ? col.title.trim() : undefined,
        });
        coveredSessions.add(sNum);
      }
    }
  } catch {
    // ignore stripped env
  }

  // 2. Fallback source A: homework_submissions table for sessions not covered by score_matrix_cache
  try {
    const db = typeof getDb === "function" ? getDb() : null;
    if (typeof (db as any)?.prepare === "function") {
      const hwRows = (db as any)
        .prepare(
          `SELECT sessionId, decision, calculatedScore, teacherOverrideScore, status, lmsSubmissionStatus
           FROM homework_submissions
           WHERE classId = ? AND studentId = ?
           ORDER BY id DESC`
        )
        .all(classId, studentId) as Array<{
        sessionId: string;
        decision?: string;
        calculatedScore?: number | null;
        teacherOverrideScore?: number | null;
        status?: string;
        lmsSubmissionStatus?: string | null;
      }>;

      for (const row of hwRows) {
        const sNum = parseSessionNumberSafe(row.sessionId);
        if (!scopedSessionSet.has(sNum) || coveredSessions.has(sNum)) continue;

        const decisionUpper = String(row.decision || "").trim().toUpperCase();
        const statusUpper = String(row.status || "").trim().toUpperCase();
        const lmsStatusUpper = String(row.lmsSubmissionStatus || "").trim().toUpperCase();

        let status: ProgressBtvnStatus;
        let score: number | null = null;
        if (decisionUpper === "REDO" || lmsStatusUpper === "REDO") {
          status = "REDO";
        } else if (
          statusUpper === "VERIFIED" ||
          statusUpper === "APPROVED" ||
          statusUpper === "GRADED" ||
          lmsStatusUpper === "MARKED" ||
          lmsStatusUpper === "GRADED"
        ) {
          status = "GRADED";
          const effectiveScore =
            typeof row.teacherOverrideScore === "number" &&
            Number.isFinite(row.teacherOverrideScore)
              ? row.teacherOverrideScore
              : typeof row.calculatedScore === "number" && Number.isFinite(row.calculatedScore)
                ? row.calculatedScore
                : null;
          score = effectiveScore;
        } else {
          status = "SUBMITTED_UNGRADED";
        }

        items.push({
          sessionNumber: sNum,
          status,
          score,
          maxScore: 100,
        });
        coveredSessions.add(sNum);
      }
    }
  } catch {
    // ignore stripped env
  }

  // 3. Fallback source B: class_report_cards LMS snapshot for uncovered sessions
  try {
    const rc =
      typeof reportCardRepo?.findOne === "function"
        ? reportCardRepo.findOne(classId)
        : undefined;
    if (rc?.lmsSnapshotJson) {
      const snap = JSON.parse(rc.lmsSnapshotJson);
      const studentsArr = Array.isArray(snap?.students) ? snap.students : [];
      const stu = studentsArr.find(
        (s: any) =>
          String(s?.studentId || "").trim() === studentId ||
          (Boolean(lmsStudentId) && String(s?.studentId || "").trim() === lmsStudentId)
      );
      const btvnList = Array.isArray(stu?.btvnSessions) ? stu.btvnSessions : [];
      for (const b of btvnList) {
        const sNum = Math.trunc(Number(b?.sessionNumber || 0));
        if (!scopedSessionSet.has(sNum) || coveredSessions.has(sNum)) continue;
        const maxScore =
          typeof b?.maxScore === "number" && Number.isFinite(b.maxScore) && b.maxScore > 0
            ? b.maxScore
            : 100;
        const rawStatus = String(b?.status || "").trim().toUpperCase();
        let status: ProgressBtvnStatus;
        let score: number | null = null;
        if (rawStatus === "REDO" || rawStatus === "REDO_REQUESTED") {
          status = "REDO";
        } else if (typeof b?.score === "number" && Number.isFinite(b.score)) {
          status = "GRADED";
          score = b.score;
        } else if (b?.submitted || rawStatus === "SUBMITTED_UNGRADED") {
          status = "SUBMITTED_UNGRADED";
        } else {
          status = "NOT_SUBMITTED";
        }
        items.push({ sessionNumber: sNum, status, score, maxScore });
        coveredSessions.add(sNum);
      }
    }
  } catch {
    // ignore malformed snapshot
  }

  let gradedCount = 0;
  let submittedUngradedCount = 0;
  let notSubmittedCount = 0;
  let redoCount = 0;
  let score100Sum = 0;
  let score100Samples = 0;

  const bySession = new Map<number, StudentProgressSessionBtvn>();
  for (const item of items) {
    if (item.status === "GRADED") {
      gradedCount++;
      if (typeof item.score === "number" && Number.isFinite(item.score)) {
        const max = item.maxScore && item.maxScore > 0 ? item.maxScore : 100;
        score100Sum += (item.score / max) * 100;
        score100Samples++;
      }
    } else if (item.status === "SUBMITTED_UNGRADED") {
      submittedUngradedCount++;
    } else if (item.status === "REDO") {
      redoCount++;
    } else {
      notSubmittedCount++;
    }

    // Store representative per-session BTVN status (preferring GRADED / REDO / SUBMITTED_UNGRADED over NOT_SUBMITTED if multiple columns exist in same session)
    const prev = bySession.get(item.sessionNumber);
    if (!prev || prev.status === "NOT_SUBMITTED") {
      bySession.set(item.sessionNumber, {
        status: item.status,
        score: item.score,
        maxScore: item.maxScore,
        ...(item.title ? { title: item.title } : {}),
      });
    }
  }

  const assignedCount = items.length;
  const submittedTotal = gradedCount + submittedUngradedCount + redoCount;

  return {
    bySession,
    overview: {
      assignedCount,
      gradedCount,
      submittedUngradedCount,
      notSubmittedCount,
      redoCount,
      avgScore100:
        score100Samples > 0 ? Math.round((score100Sum / score100Samples) * 10) / 10 : null,
      submissionRatePct:
        assignedCount > 0 ? Math.round((submittedTotal / assignedCount) * 100) : null,
    },
  };
}

function computeReconciledRewardsBySession(params: {
  allClassStudents: Array<{ studentId: string; fullName: string }>;
  allLogs: ClassroomSessionLogRecord[];
  targetStudentId: string;
  scopedSessionSet: Set<number>;
}): Map<number, { stars: number; medals: number }> {
  const { allClassStudents, allLogs, targetStudentId, scopedSessionSet } = params;
  const out = new Map<number, { stars: number; medals: number }>();

  const logsBySession = new Map<number, Map<string, ClassroomSessionLogRecord>>();
  const courseStarsInScope = new Map<string, number>();

  for (const log of allLogs) {
    const sNum = Math.trunc(Number(log.sessionNumber || 0));
    if (!scopedSessionSet.has(sNum)) continue;
    let map = logsBySession.get(sNum);
    if (!map) {
      map = new Map();
      logsBySession.set(sNum, map);
    }
    map.set(log.studentId, log);
    const att = normalizeExplicitAttendance(log.attendanceStatus);
    if (att !== "ABSENT") {
      courseStarsInScope.set(
        log.studentId,
        (courseStarsInScope.get(log.studentId) || 0) + Math.max(0, Math.floor(Number(log.stars || 0)))
      );
    }
  }

  for (const [sNum, sessMap] of logsBySession.entries()) {
    const targetLog = sessMap.get(targetStudentId);
    if (!targetLog) continue;

    const rosterSeed: ClassroomStudentState[] = allClassStudents.map((st) => {
      const l = sessMap.get(st.studentId);
      const rawAtt = normalizeExplicitAttendance(l?.attendanceStatus) || "PRESENT";
      return {
        studentId: st.studentId,
        fullName: st.fullName,
        attendanceStatus: rawAtt as ClassroomAttendanceStatus,
        stars: Math.max(0, Math.floor(Number(l?.stars || 0))),
        medals: Math.max(0, Math.floor(Number(l?.medals || 0))),
        courseTotalStars: courseStarsInScope.get(st.studentId) || 0,
        praiseCounts: parseClassroomCountsRecord(l?.praiseCountsJson, STORED_PRAISE_KEYS),
        issueCounts: parseClassroomCountsRecord(l?.issueCountsJson, ISSUE_KEYS),
        teacherQuickNote: "",
      };
    });

    if (!rosterSeed.some((r) => r.studentId === targetStudentId)) {
      const rawAtt = normalizeExplicitAttendance(targetLog.attendanceStatus) || "PRESENT";
      rosterSeed.push({
        studentId: targetStudentId,
        fullName: targetStudentId,
        attendanceStatus: rawAtt as ClassroomAttendanceStatus,
        stars: Math.max(0, Math.floor(Number(targetLog.stars || 0))),
        medals: Math.max(0, Math.floor(Number(targetLog.medals || 0))),
        courseTotalStars: courseStarsInScope.get(targetStudentId) || 0,
        praiseCounts: parseClassroomCountsRecord(targetLog.praiseCountsJson, STORED_PRAISE_KEYS),
        issueCounts: parseClassroomCountsRecord(targetLog.issueCountsJson, ISSUE_KEYS),
        teacherQuickNote: "",
      });
    }

    const reconciled = reconcileTop3ClassMedals(rosterSeed);
    const matched = reconciled.find((r) => r.studentId === targetStudentId);
    if (matched) {
      const isAbsent = matched.attendanceStatus === "ABSENT";
      out.set(sNum, {
        stars: isAbsent ? 0 : Math.max(0, Math.floor(matched.stars || 0)),
        medals: isAbsent ? 0 : Math.max(0, Math.floor(matched.medals || 0)),
      });
    }
  }

  return out;
}

function normalizeCommentForDedupe(raw: string): string {
  return stripVietnameseDiacritics(
    stripExistingCheckpointHeaderLine(String(raw || ""))
      .replace(/\*\*([^*\n]+)\*\*/g, "$1")
      .replace(/[^\p{L}\p{N}\s]/gu, " ")
      .replace(/\s+/g, " ")
      .trim()
  );
}

function compactVerifiedCommentSnippet(
  rawFinalText: string,
  maxChars: number
): string {
  const withoutHeader = stripExistingCheckpointHeaderLine(String(rawFinalText || "")).trim();
  if (!withoutHeader) return "";
  const parsed = parseThreeBulletComment(withoutHeader);
  const compact = parsed.hasAllThreeBullets
    ? [
        parsed.strengths ? `Mạnh: ${parsed.strengths}` : "",
        parsed.improvements ? `Cần cải thiện: ${parsed.improvements}` : "",
      ]
        .filter(Boolean)
        .join(" | ")
    : withoutHeader;
  const flat = compact
    .replace(/\*\*([^*\n]+)\*\*/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
  if (flat.length <= maxChars) return flat;
  return `${flat.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

function isVerifiedOrApprovedStatus(status?: string | null): boolean {
  const upper = String(status || "").trim().toUpperCase();
  return upper === "VERIFIED" || upper === "APPROVED";
}

/**
 * Builds an anonymized, read-only excerpt from a scoped `StudentProgressProfile` for optional AI progress analysis.
 * - Includes ONLY `VERIFIED` or `APPROVED` prior session comments (NEVER raw `teacherNote`, NEVER draft/unverified comments).
 * - Deduplicates repeated comments.
 * - NEVER includes `PENDING_VERIFICATION` syllabus topics.
 * - Passes ALL text through `scrubPeerNamesAndContacts` (0 target name, 0 peer names, 0 phone/email).
 */
export function buildProgressSummaryExcerpt(params: {
  classId: string;
  targetFullName: string;
  allClassStudentNames: string[];
  overview: StudentProgressOverview;
  timeline: StudentProgressTimelineItem[];
  verifiedCommentBySession: Map<number, string>;
  session14Eval?: SpckSession14EvaluationRecord;
  maxChars?: number;
}): { excerptText: string; excerptHash: string } {
  const {
    classId,
    targetFullName,
    allClassStudentNames,
    overview,
    timeline,
    verifiedCommentBySession,
    session14Eval,
  } = params;
  const maxChars = Math.max(600, params.maxChars ?? DEFAULT_PROGRESS_EXCERPT_MAX_CHARS);
  const scrub = (raw: string) =>
    scrubPeerNamesAndContacts(raw, targetFullName, "STUDENT_01", allClassStudentNames);

  const lines: string[] = [];
  const trackLabel = overview.isLego
    ? "LEGO Robotics (7 tiêu chí ĐNL, không có điểm LT/TH)"
    : overview.isRobotics
      ? "Robotics"
      : "Lập trình (Coding)";

  lines.push(`Hồ sơ tiến độ STUDENT_01 · Lớp ${classId} (${trackLabel}) · Phạm vi đến Buổi ${overview.upToSessionNumber}`);
  lines.push(
    `Chuyên cần (trong phạm vi): Có mặt đúng giờ ${overview.attendance.presentCount}, Đi muộn ${overview.attendance.lateCount}, Vắng ${overview.attendance.absentCount}, Chưa điểm danh ${overview.attendance.unknownCount}, Chưa học ${overview.attendance.notStartedCount}.`
  );
  lines.push(
    `Ghi nhận giờ học: Tổng ${overview.rewards.totalStars} sao, ${overview.rewards.totalMedals} lần Top 3; Tổng ${overview.issues.totalIssueOccurrences} lượt lỗi đã khử trùng trên ${overview.issues.sessionsWithIssuesCount} buổi.`
  );

  if (overview.issues.totalUniqueIssueRecords > 0) {
    const issueSummary = Object.values(overview.issues.byCategory)
      .map((item) => `${item.label} (${item.count} lượt, B${item.sessions.join("/B")})`)
      .join("; ");
    lines.push(`Chi tiết lỗi đã khử trùng: ${scrub(issueSummary)}.`);
  }

  if (!overview.isRobotics && overview.btvn && overview.btvn.assignedCount > 0) {
    const avgPart =
      overview.btvn.avgScore100 !== null ? `, TB bài đã chấm ${overview.btvn.avgScore100}/100` : "";
    lines.push(
      `BTVN (${overview.btvn.assignedCount} buổi có giao): Đã chấm ${overview.btvn.gradedCount}${avgPart}, Đã nộp chưa chấm ${overview.btvn.submittedUngradedCount}, Yêu cầu làm lại ${overview.btvn.redoCount}, Chưa nộp ${overview.btvn.notSubmittedCount}.`
    );
  }

  if (overview.checkpoints.length > 0) {
    const cpParts = overview.checkpoints.map((cp) => {
      if (cp.isLego) {
        return `Checkpoint ${cp.cpStage} (B${cp.sessionNumber}): ĐNL ${cp.competencyAverage !== null ? `${cp.competencyAverage.toFixed(2)}/5.0` : "chưa có"}`;
      }
      const lt = cp.theoryScore !== null ? `${cp.theoryScore}/5` : "chưa có";
      const th = cp.practiceScore !== null ? `${cp.practiceScore}/5` : "chưa có";
      const comp = cp.competencyAverage !== null ? `${cp.competencyAverage.toFixed(2)}/5.0` : "chưa có";
      return `Checkpoint ${cp.cpStage} (B${cp.sessionNumber}): LT ${lt}, TH ${th}, ĐNL ${comp}`;
    });
    lines.push(`Điểm Checkpoint: ${cpParts.join(" | ")}.`);
  }

  if (overview.session14 && isVerifiedOrApprovedStatus(overview.session14.status)) {
    const s14Parts: string[] = [];
    if (overview.session14.demoTotalScore !== null) {
      s14Parts.push(`Demo ${overview.session14.demoTotalScore}`);
    }
    if (overview.session14.competencyTotalScore !== null) {
      s14Parts.push(`ĐNL ${overview.session14.competencyTotalScore}`);
    }
    if (overview.session14.awardRanking) {
      s14Parts.push(`Xếp loại ${scrub(overview.session14.awardRanking)}`);
    }
    if (s14Parts.length > 0) {
      lines.push(`Đánh giá Buổi 14 (${overview.session14.status}): ${s14Parts.join(", ")}.`);
    }
    if (session14Eval) {
      const s14Text = [session14Eval.learnedFromMindx, session14Eval.suggestionsFromMindx]
        .map((x) => String(x || "").trim())
        .filter(Boolean)
        .join(" | ");
      if (s14Text) {
        lines.push(`Tổng kết B14 đã duyệt: ${scrub(s14Text.slice(0, 260))}`);
      }
    }
  }

  // Verified/Approved session comments (deduplicated, newest sessions prioritized if long)
  const seenCommentNorms = new Set<string>();
  const commentEntries: Array<{ sessionNumber: number; line: string }> = [];

  for (const item of [...timeline].reverse()) {
    const rawComment = verifiedCommentBySession.get(item.sessionNumber);
    if (!rawComment || !rawComment.trim()) continue;
    const normKey = normalizeCommentForDedupe(rawComment);
    if (!normKey || seenCommentNorms.has(normKey)) continue;
    seenCommentNorms.add(normKey);

    const safeTopicPart =
      item.topic && !item.topicPendingVerification && item.topic !== `Buổi ${item.sessionNumber}`
        ? ` (${scrub(item.topic)})`
        : "";
    const snippet = compactVerifiedCommentSnippet(scrub(rawComment), 220);
    if (!snippet) continue;
    commentEntries.push({
      sessionNumber: item.sessionNumber,
      line: `- B${item.sessionNumber}${safeTopicPart}: ${snippet}`,
    });
  }

  // Keep chronological order for readable narrative while staying inside maxChars
  const selectedCommentLines: string[] = [];
  let currentLength = lines.join("\n").length + 32;
  for (const entry of commentEntries) {
    if (currentLength + entry.line.length + 1 > maxChars) {
      continue;
    }
    selectedCommentLines.push(entry.line);
    currentLength += entry.line.length + 1;
  }
  selectedCommentLines.reverse();

  if (selectedCommentLines.length > 0) {
    lines.push("Trích lược nhận xét các buổi đã duyệt/xác minh:");
    lines.push(...selectedCommentLines);
  }

  const finalText = scrub(lines.join("\n")).slice(0, maxChars).trim();
  return {
    excerptText: finalText,
    excerptHash: sha256Hex(finalText),
  };
}

/**
 * Main READ-ONLY service assembling a student's 14-session progress profile within teacher scope & temporal cutoff.
 */
export function buildStudentProgressProfile(
  params: BuildStudentProgressParams
): StudentProgressProfile {
  const classId = String(params.classId || "").trim().toUpperCase();
  const studentId = String(params.studentId || "").trim();
  if (!classId || !studentId) {
    throw new Error("Thiếu classId hoặc studentId hợp lệ.");
  }

  const rawCutoff = params.upToSessionNumber;
  let upToSessionNumber = 14;
  if (rawCutoff !== undefined && rawCutoff !== null) {
    const n = Number(rawCutoff);
    if (!Number.isInteger(n) || n < 1 || n > 14) {
      throw new Error("Tham số upToSession phải là số nguyên từ 1 đến 14.");
    }
    upToSessionNumber = n;
  }

  const nowMs =
    typeof params.nowMs === "number" && Number.isFinite(params.nowMs)
      ? params.nowMs
      : Date.now();
  const todayEndMs = (() => {
    const d = new Date(nowMs + 7 * 60 * 60 * 1000);
    return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 16, 59, 59, 999);
  })();

  const scope = resolveTeacherProgressScope(classId, {
    teacherAccountOverride: params.teacherAccountOverride,
  });

  const dbStudent = studentRepo.findOne(studentId, classId);
  if (!dbStudent) {
    throw new Error(`Không tìm thấy học viên '${studentId}' trong lớp '${classId}'.`);
  }

  const allClassStudents = studentRepo.findByClass(classId, false) || [];
  const allClassStudentNames = Array.from(
    new Set(
      [
        ...allClassStudents.map((s) => String(s?.fullName || "").trim()),
        String(dbStudent.fullName || "").trim(),
      ].filter(Boolean)
    )
  );
  const scrub = (raw: string) =>
    scrubPeerNamesAndContacts(raw, dbStudent.fullName, "STUDENT_01", allClassStudentNames);

  const isRobotics = isRoboticsClassCodePure(classId);
  const isLego = isLegoRoboticsClassCodePure(classId);

  // Scoped session list strictly <= upToSessionNumber AND within allowedSessionNumbers
  const scopedSessions: number[] = [];
  const allowedSet =
    scope.allowedSessionNumbers !== null ? new Set(scope.allowedSessionNumbers) : null;
  for (let s = 1; s <= upToSessionNumber; s++) {
    if (allowedSet === null || allowedSet.has(s)) {
      scopedSessions.push(s);
    }
  }
  const scopedSessionSet = new Set<number>(scopedSessions);

  // Load class data strictly READ-ONLY
  const dbSessions = classSessionRepo.findByClass(classId) || [];
  const sessionByNum = new Map<number, ClassSessionRecord>();
  const sessNumBySessionId = new Map<string, number>();
  for (const s of dbSessions) {
    const num = parseSessionNumberSafe(s.sessionId, s.sessionNumber);
    if (num >= 1 && num <= 14) {
      if (!sessionByNum.has(num)) sessionByNum.set(num, s);
      sessNumBySessionId.set(s.sessionId, num);
    }
  }

  const allClassFeedbacks = sessionFeedbackRepo.findByClass(classId) || [];
  const studentFeedbackByNum = new Map<number, SessionFeedbackRecord>();
  const sessionsWithClassFeedbackActivity = new Set<number>();

  for (const fb of allClassFeedbacks) {
    const num = parseSessionNumberSafe(fb.sessionId, sessNumBySessionId.get(fb.sessionId));
    if (num < 1 || num > 14) continue;
    if (
      normalizeExplicitAttendance(fb.attendanceStatus) !== null ||
      String(fb.finalText || "").trim() !== "" ||
      String(fb.teacherNote || "").trim() !== ""
    ) {
      sessionsWithClassFeedbackActivity.add(num);
    }
    if (fb.studentId === studentId && scopedSessionSet.has(num)) {
      studentFeedbackByNum.set(num, fb);
    }
  }

  const allClassLogs = classroomSessionLogRepo.findByClassAllSessions(classId) || [];
  const studentLogByNum = new Map<number, ClassroomSessionLogRecord>();
  const sessionsWithClassLogActivity = new Set<number>();

  for (const log of allClassLogs) {
    const num = Math.trunc(Number(log.sessionNumber || 0));
    if (num < 1 || num > 14) continue;
    sessionsWithClassLogActivity.add(num);
    if (log.studentId === studentId && scopedSessionSet.has(num)) {
      studentLogByNum.set(num, log);
    }
  }

  const reconciledRewardsBySession = computeReconciledRewardsBySession({
    allClassStudents: allClassStudents.map((s) => ({
      studentId: s.studentId,
      fullName: s.fullName,
    })),
    allLogs: allClassLogs,
    targetStudentId: studentId,
    scopedSessionSet,
  });

  // Check if class is explicitly marked Finished in running_classes.json (read-only)
  const runningClassEntry = getRunningClasses().find(
    (c) => String(c?.classCode || "").trim().toUpperCase() === classId
  );
  const isClassFinished =
    String(runningClassEntry?.status || "").trim().toUpperCase() === "FINISHED";

  // Syllabus (read-only, checking PENDING_VERIFICATION safely)
  const syllabusList = readSyllabusListReadOnly();
  const classSyllabusOverrides = readClassSyllabusOverridesReadOnly();
  const matchedCourse = resolveCourseSyllabusForClass(
    classId,
    syllabusList,
    classSyllabusOverrides
  ).course || undefined;
  const syllabusSessionByNum = new Map<number, CourseSession>();
  if (matchedCourse && Array.isArray(matchedCourse.sessions)) {
    for (const s of matchedCourse.sessions) {
      const n = Math.trunc(Number(s?.sessionNumber || 0));
      if (n >= 1 && n <= 14) syllabusSessionByNum.set(n, s);
    }
  }

  // Coding BTVN (strictly omitted for Robotics/LEGO)
  const btvnResult = isRobotics
    ? null
    : extractScopedCodingBtvn({
        classId,
        studentId,
        lmsStudentId: dbStudent.lmsStudentId,
        scopedSessionSet,
      });

  // Coding #tab-3 checkpoint submission scores (read-only, for Checkpoint sessions without stored slot scores)
  const subCpStage1 = isRobotics
    ? null
    : extractCheckpointSubmissionScoresForClass(classId, 1, false);
  const subCpStage2 = isRobotics
    ? null
    : extractCheckpointSubmissionScoresForClass(classId, 2, false);

  // Session 14 evaluation strictly via findOne (NEVER getOrInit!) and ONLY when session 14 is in scope & cutoff
  const session14Eval = scopedSessionSet.has(14)
    ? session14EvalRepo.findOne(classId, studentId)
    : undefined;

  const timeline: StudentProgressTimelineItem[] = [];
  const verifiedCommentBySession = new Map<number, string>();

  let presentCount = 0;
  let lateCount = 0;
  let absentCount = 0;
  let unknownCount = 0;
  let notStartedCount = 0;
  let totalStars = 0;
  let totalMedals = 0;
  let totalUniqueIssueRecords = 0;
  let totalIssueOccurrences = 0;
  let sessionsWithIssuesCount = 0;
  let verifiedOrApprovedCommentsCount = 0;

  const issueByCategory: Record<
    string,
    { label: string; count: number; sessions: number[] }
  > = {};
  const overviewCheckpoints: StudentProgressOverview["checkpoints"] = [];
  let overviewSession14: StudentProgressSession14Summary | null = null;

  for (const sNum of scopedSessions) {
    const dbSess = sessionByNum.get(sNum);
    const fb = studentFeedbackByNum.get(sNum);
    const log = studentLogByNum.get(sNum);
    const syllabusSess = syllabusSessionByNum.get(sNum);
    const topicPendingVerification = isSyllabusPendingVerification(
      matchedCourse,
      syllabusSess
    );

    const safeLmsOrDbTopic = (() => {
      const lmsT = String(dbSess?.lmsTopic || "").trim();
      const dbT = String(dbSess?.topic || "").trim();
      const sylT = String(syllabusSess?.topic || "").trim();
      const isUnverifiedCandidate = (val: string): boolean => {
        if (!val) return false;
        if (isUnverifiedSyllabusPlaceholderText(val)) return true;
        return isTopicFromUnverifiedSyllabus({
          topic: val,
          classCode: classId,
          sessionNumber: sNum,
          syllabusList,
          classOverrides: classSyllabusOverrides,
        });
      };
      const cleanLmsT = lmsT && !isUnverifiedCandidate(lmsT) ? lmsT : "";
      const cleanDbT = dbT && !isUnverifiedCandidate(dbT) ? dbT : "";
      if (topicPendingVerification) {
        if (cleanLmsT) return cleanLmsT;
        if (cleanDbT && cleanDbT !== sylT) return cleanDbT;
        return `Buổi ${sNum}`;
      }
      return cleanDbT || cleanLmsT || (!isUnverifiedCandidate(sylT) ? sylT : "") || `Buổi ${sNum}`;
    })();

    const dateStr = String(dbSess?.date || dbSess?.scheduledDate || "").trim();
    const dateMs = parseDateEndOfDayMsSafe(dbSess?.date || "");
    const scheduledMs = parseDateEndOfDayMsSafe(dbSess?.scheduledDate || "");

    // Determine honest 5-state attendance
    const logAtt = normalizeExplicitAttendance(log?.attendanceStatus);
    const fbAtt = normalizeExplicitAttendance(fb?.attendanceStatus);
    let attendanceStatus: ProgressAttendanceStatus;

    if (logAtt && fbAtt) {
      if (logAtt === "LATE" && fbAtt === "PRESENT") {
        attendanceStatus = "LATE";
      } else if (isVerifiedOrApprovedStatus(fb?.status)) {
        attendanceStatus = fbAtt;
      } else {
        attendanceStatus = logAtt;
      }
    } else if (logAtt) {
      attendanceStatus = logAtt;
    } else if (fbAtt) {
      attendanceStatus = fbAtt;
    } else {
      const hasStudentActivity =
        Boolean(String(fb?.finalText || "").trim()) ||
        Boolean(String(fb?.teacherNote || "").trim()) ||
        (sNum === 14 && Boolean(session14Eval));
      const hasSessionStarted =
        isClassFinished ||
        hasStudentActivity ||
        sessionsWithClassLogActivity.has(sNum) ||
        sessionsWithClassFeedbackActivity.has(sNum) ||
        (Boolean(String(dbSess?.date || "").trim()) &&
          (dateMs === null || dateMs <= todayEndMs)) ||
        (scheduledMs !== null && scheduledMs <= todayEndMs);

      attendanceStatus = hasSessionStarted ? "UNKNOWN" : "NOT_STARTED";
    }

    if (attendanceStatus === "PRESENT") presentCount++;
    else if (attendanceStatus === "LATE") lateCount++;
    else if (attendanceStatus === "ABSENT") absentCount++;
    else if (attendanceStatus === "UNKNOWN") unknownCount++;
    else notStartedCount++;

    // Rewards (strictly 0 when ABSENT or NOT_STARTED)
    const rewards = reconciledRewardsBySession.get(sNum);
    const stars =
      attendanceStatus === "ABSENT" || attendanceStatus === "NOT_STARTED"
        ? 0
        : rewards?.stars ?? 0;
    const medals =
      attendanceStatus === "ABSENT" || attendanceStatus === "NOT_STARTED"
        ? 0
        : rewards?.medals ?? 0;
    totalStars += stars;
    totalMedals += medals;

    // Dual-source deduplicated issues
    const issues = deduplicateIssuesForSession({
      classroomLog: log,
      feedback: fb,
      effectiveAttendance: attendanceStatus,
      isRobotics,
      scrub,
    });
    if (issues.length > 0) {
      sessionsWithIssuesCount++;
      totalUniqueIssueRecords += issues.length;
      for (const issue of issues) {
        totalIssueOccurrences += issue.count;
        const cat = issueByCategory[issue.key];
        if (cat) {
          cat.count += issue.count;
          if (!cat.sessions.includes(sNum)) cat.sessions.push(sNum);
        } else {
          issueByCategory[issue.key] = {
            label: issue.label,
            count: issue.count,
            sessions: [sNum],
          };
        }
      }
    }

    // BTVN (Coding only)
    const btvn = btvnResult ? btvnResult.bySession.get(sNum) ?? null : null;

    // Checkpoint metrics (LEGO 7-[ĐNL] vs Coding/VEX LT/TH + 9-[ĐNL])
    let checkpoint: StudentProgressSessionCheckpoint | null = null;
    const cpStage = resolveCheckpointStageForSession(classId, sNum, { syllabusList });
    if (cpStage.isCheckpoint && cpStage.cpStage) {
      const parsedCp: CheckpointStudentData | null = parseCheckpointDataJson(
        fb?.checkpointDataJson
      );
      const effectiveIsLego = Boolean(parsedCp?.isLego ?? isLego);
      const subCpMap = cpStage.cpStage === 1 ? subCpStage1 : subCpStage2;
      const subCp =
        subCpMap?.get(studentId) ||
        (dbStudent.lmsStudentId ? subCpMap?.get(dbStudent.lmsStudentId) : undefined);

      const theoryScore = effectiveIsLego
        ? null
        : parsedCp?.theoryScore !== undefined && parsedCp?.theoryScore !== null
          ? parsedCp.theoryScore
          : subCp?.subTheory ?? null;
      const practiceScore = effectiveIsLego
        ? null
        : parsedCp?.practiceScore !== undefined && parsedCp?.practiceScore !== null
          ? parsedCp.practiceScore
          : subCp?.subPractice ?? null;
      const competencyAverage = parsedCp?.competencyScores
        ? calculateCompetencyAverageForClassPure(parsedCp.competencyScores, classId)
        : parsedCp?.competencyAverage ?? null;

      checkpoint = {
        cpStage: cpStage.cpStage,
        isLego: effectiveIsLego,
        hasTheoryPractice: !effectiveIsLego,
        theoryScore,
        practiceScore,
        competencyAverage,
        competencyCount: effectiveIsLego ? 7 : 9,
      };
      overviewCheckpoints.push({
        sessionNumber: sNum,
        ...checkpoint,
      });
    }

    // Session 14 evaluation (only when sNum === 14 and existing record found via findOne)
    let session14: StudentProgressSession14Summary | null = null;
    if (sNum === 14 && session14Eval) {
      session14 = {
        status: String(session14Eval.status || "DRAFT"),
        demoTotalScore:
          typeof session14Eval.demoTotalScore === "number" &&
          Number.isFinite(session14Eval.demoTotalScore)
            ? session14Eval.demoTotalScore
            : null,
        competencyTotalScore:
          typeof session14Eval.competencyTotalScore === "number" &&
          Number.isFinite(session14Eval.competencyTotalScore)
            ? session14Eval.competencyTotalScore
            : null,
        awardRanking: String(session14Eval.awardRanking || "").trim(),
        verifiedAt: session14Eval.verifiedAt ?? null,
      };
      overviewSession14 = session14;
    }

    // Comment status & verified/approved tracking
    const commentStatus =
      sNum === 14
        ? session14?.status ?? null
        : fb?.status
          ? String(fb.status)
          : null;
    const hasVerifiedOrApprovedComment =
      sNum <= 13 &&
      isVerifiedOrApprovedStatus(fb?.status) &&
      Boolean(String(fb?.finalText || "").trim());
    if (hasVerifiedOrApprovedComment && fb?.finalText) {
      verifiedOrApprovedCommentsCount++;
      verifiedCommentBySession.set(sNum, fb.finalText);
    }

    timeline.push({
      sessionNumber: sNum,
      sessionId: dbSess?.sessionId || `${classId}_SESS_${sNum}`,
      date: dateStr,
      topic: safeLmsOrDbTopic,
      topicPendingVerification,
      attendanceStatus,
      stars,
      medals,
      issues,
      btvn,
      checkpoint,
      session14,
      commentStatus,
      hasVerifiedOrApprovedComment,
    });
  }

  const overview: StudentProgressOverview = {
    isRobotics,
    isLego,
    upToSessionNumber,
    attendance: {
      totalScopedSessions: scopedSessions.length,
      startedSessions: presentCount + lateCount + absentCount + unknownCount,
      presentCount,
      lateCount,
      absentCount,
      unknownCount,
      notStartedCount,
      attendedCount: presentCount + lateCount,
    },
    rewards: {
      totalStars,
      totalMedals,
    },
    issues: {
      totalUniqueIssueRecords,
      totalIssueOccurrences,
      sessionsWithIssuesCount,
      byCategory: issueByCategory,
    },
    btvn: btvnResult ? btvnResult.overview : null,
    checkpoints: overviewCheckpoints,
    session14: overviewSession14,
    verifiedOrApprovedCommentsCount,
  };

  const { excerptText: previewExcerpt, excerptHash: previewExcerptHash } =
    buildProgressSummaryExcerpt({
      classId,
      targetFullName: dbStudent.fullName,
      allClassStudentNames,
      overview,
      timeline,
      verifiedCommentBySession,
      session14Eval,
    });

  // Deterministic SHA-256 historyFingerprint over scoped cutoff data
  const verifiedCommentHashes = scopedSessions
    .filter((s) => verifiedCommentBySession.has(s))
    .map((s) => [s, sha256Hex(verifiedCommentBySession.get(s) || "")]);

  const fingerprintPayload = JSON.stringify({
    v: 1,
    scopeKey: scope.teacherScopeKey,
    classId,
    studentId,
    upToSessionNumber,
    overview,
    timeline,
    verifiedCommentHashes,
    session14ContentHash: session14Eval?.contentHash || "",
    session14UpdatedAt: session14Eval?.updatedAt || "",
  });
  const historyFingerprint = sha256Hex(fingerprintPayload);

  return {
    classId,
    studentId,
    studentName: dbStudent.fullName,
    isActive: dbStudent.isActive === 1,
    upToSessionNumber,
    scope,
    overview,
    timeline,
    historyFingerprint,
    previewExcerpt,
    previewExcerptHash,
  };
}

/**
 * Builds anonymized prior-session continuity memory for Session Comments AI (`usePriorMemory = true`).
 * Strictly:
 * - Only sessions `< currentSessionNumber`
 * - Strictly within active teacher's `resolveTeacherProgressScope(classId)`
 * - ONLY `VERIFIED` or `APPROVED` prior session comments (NEVER raw `teacherNote`, NEVER draft/unverified comments)
 * - NEVER `PENDING_VERIFICATION` syllabus content
 * - Deduplicates identical/repeated comments
 * - Scrubs ALL PII via `scrubPeerNamesAndContacts`
 * - Capped cleanly at `maxChars` (~600 chars)
 */
export function buildPriorMemoryForSessionAi(
  params: BuildPriorMemoryParams
): PriorMemoryForSessionAiResult {
  const classId = String(params.classId || "").trim().toUpperCase();
  const studentId = String(params.studentId || "").trim();
  const currentSessionNumber = Math.trunc(Number(params.currentSessionNumber || 0));
  const maxChars = Math.max(120, Math.min(1200, params.maxChars ?? DEFAULT_PRIOR_MEMORY_MAX_CHARS));
  const targetAnonId = String(params.targetAnonId || "STUDENT_01").trim() || "STUDENT_01";

  const scope = resolveTeacherProgressScope(classId, {
    teacherAccountOverride: params.teacherAccountOverride,
  });

  if (!classId || !studentId || currentSessionNumber <= 1) {
    return {
      memoryText: "",
      includedSessions: [],
      priorIssueCategories: [],
      priorIssueCounts: {},
      teacherScopeKey: scope.teacherScopeKey,
      isRestrictedScope: scope.isRestricted,
    };
  }

  const cutoff = Math.min(13, currentSessionNumber - 1);
  const allowedSet =
    scope.allowedSessionNumbers !== null ? new Set(scope.allowedSessionNumbers) : null;

  const dbClassStudents =
    typeof studentRepo?.findByClass === "function"
      ? studentRepo.findByClass(classId, false) || []
      : [];
  const allNames = Array.from(
    new Set(
      [
        ...(params.allClassStudentNames || []),
        ...dbClassStudents.map((s) => String(s?.fullName || "").trim()),
        String(params.targetFullName || "").trim(),
      ].filter(Boolean)
    )
  );
  const scrub = (raw: string) =>
    scrubPeerNamesAndContacts(raw, params.targetFullName, targetAnonId, allNames);

  const isRobotics = isRoboticsClassCodePure(classId);
  const dbSessions = classSessionRepo.findByClass(classId) || [];
  const sessNumById = new Map<string, number>();
  for (const s of dbSessions) {
    const n = parseSessionNumberSafe(s.sessionId, s.sessionNumber);
    if (n >= 1 && n <= 14) sessNumById.set(s.sessionId, n);
  }

  const allFeedbacks = sessionFeedbackRepo.findByClass(classId) || [];
  const priorVerifiedFeedbacks: Array<{ sessionNumber: number; record: SessionFeedbackRecord }> = [];
  const priorIssueCategoriesSet = new Set<string>();
  const priorIssueCounts: Record<string, number> = {};

  const recordPriorIssueMeta = (catKey: string, count: number) => {
    priorIssueCategoriesSet.add(catKey);
    priorIssueCounts[catKey] = Math.max(priorIssueCounts[catKey] || 0, count);
  };

  for (const fb of allFeedbacks) {
    if (fb.studentId !== studentId) continue;
    const sNum = parseSessionNumberSafe(fb.sessionId, sessNumById.get(fb.sessionId));
    if (sNum < 1 || sNum > cutoff) continue;
    if (allowedSet !== null && !allowedSet.has(sNum)) continue;

    if (isVerifiedOrApprovedStatus(fb.status) && String(fb.finalText || "").trim()) {
      priorVerifiedFeedbacks.push({ sessionNumber: sNum, record: fb });

      // Parse 3-bullet comment and scan ONLY `- **Điểm cần cải thiện:**` (NEVER `- **Lời khuyên:**` or `- **Điểm mạnh:**`)
      // so routine advice like "Ba mẹ nhắc con ôn bài tập về nhà 2 lần/tuần" never creates phantom prior issues!
      const parsedPrior = parseThreeBulletComment(fb.finalText || "");
      const issueScanSource = parsedPrior.hasAllThreeBullets
        ? parsedPrior.improvements
        : String(fb.finalText || "");

      const extractedPrior = extractRecordedIssuesForPrompt(
        issueScanSource,
        [],
        fb.attendanceStatus,
        { isRoboticsClass: isRobotics, quickTagCategories: [] }
      );
      for (const issueText of extractedPrior.recordedIssues) {
        const { key } = classifyCanonicalIssueKey(issueText);
        recordPriorIssueMeta(key, parseIssueCountFromText(issueText));
      }

      // Clause-local discipline scan on improvements text (skip negated/praise clauses and schedule frequencies like "2 lần/tuần")
      const NEGATED_OR_PRAISE_CLAUSE_RE =
        /(?:không\s+(?:còn\s+|bị\s+|hề\s+)?(?:mất\s*tập\s*trung|nói\s*chuyện|đi\s*muộn|làm\s*việc\s*riêng|rời\s*chỗ|[sx]ao\s*nhãng|lơ\s*(?:đãng|là)|vi\s*phạm|mắc\s*lỗi)|không\s+có\s+lỗi\s+nào|chưa\s+ghi\s+nhận\s+lỗi|duy\s+trì\s+nề\s+nếp\s+tốt|tập\s+trung\s+tốt|hoàn\s+thành\s+(?:đầy\s+đủ|tốt)\s*(?:btvn|bài\s*tập))/i;
      const clauses = issueScanSource
        .split(/\r?\n|[.;!?]+/)
        .map((c) => c.replace(/\*\*/g, "").replace(/^[-•+*]+\s*/, "").trim())
        .filter(Boolean);

      for (const clause of clauses) {
        if (NEGATED_OR_PRAISE_CLAUSE_RE.test(clause)) continue;
        const clauseNoScheduleFreq = clause.replace(
          /\b\d+\s*lần\s*(?:\/|mỗi\s+|trên\s+)(?:tuần|ngày|tháng|buổi)\b/gi,
          ""
        );
        const matchedRules = ISSUE_CLASSIFY_RULES.filter((rule) =>
          rule.re.test(clauseNoScheduleFreq)
        );
        for (const rule of matchedRules) {
          let parsedCnt = 1;
          if (matchedRules.length === 1) {
            parsedCnt = parseIssueCountFromText(clauseNoScheduleFreq);
          } else {
            const matchObj = rule.re.exec(clauseNoScheduleFreq);
            if (matchObj && typeof matchObj.index === "number") {
              const localWindow = clauseNoScheduleFreq.slice(
                Math.max(0, matchObj.index - 12),
                Math.min(clauseNoScheduleFreq.length, matchObj.index + matchObj[0].length + 28)
              );
              parsedCnt = parseIssueCountFromText(localWindow);
            }
          }
          recordPriorIssueMeta(rule.key, parsedCnt);
        }
      }
    }
  }

  // Also inspect scoped prior classroom_session_logs strictly for guard awareness (NOT leaked into prompt text!)
  const allLogs = classroomSessionLogRepo.findByClassAllSessions(classId) || [];
  for (const log of allLogs) {
    if (log.studentId !== studentId) continue;
    const sNum = Math.trunc(Number(log.sessionNumber || 0));
    if (sNum < 1 || sNum > cutoff) continue;
    if (allowedSet !== null && !allowedSet.has(sNum)) continue;
    const counts = parseClassroomCountsRecord(log.issueCountsJson, ISSUE_KEYS);
    for (const [k, cnt] of Object.entries(counts)) {
      if (cnt && cnt > 0) {
        recordPriorIssueMeta(k, cnt);
      }
    }
  }

  if (priorVerifiedFeedbacks.length === 0) {
    return {
      memoryText: "",
      includedSessions: [],
      priorIssueCategories: Array.from(priorIssueCategoriesSet),
      priorIssueCounts,
      teacherScopeKey: scope.teacherScopeKey,
      isRestrictedScope: scope.isRestricted,
    };
  }

  // Sort most recent first for recency priority, deduplicate identical comments, cap at maxChars
  priorVerifiedFeedbacks.sort((a, b) => b.sessionNumber - a.sessionNumber);
  const seenNorms = new Set<string>();
  const picked: Array<{ sessionNumber: number; line: string }> = [];
  let totalLen = 0;

  for (const item of priorVerifiedFeedbacks) {
    const rawText = String(item.record.finalText || "").trim();
    const normKey = normalizeCommentForDedupe(rawText);
    if (!normKey || seenNorms.has(normKey)) continue;
    seenNorms.add(normKey);

    const scrubbedRaw = scrub(rawText);
    const snippet = compactVerifiedCommentSnippet(scrubbedRaw, 180);
    if (!snippet) continue;
    const line = `B${item.sessionNumber}: ${snippet}`;
    const projectedLen = totalLen + (picked.length > 0 ? 1 : 0) + line.length;
    if (projectedLen > maxChars) {
      if (picked.length === 0) {
        const truncated = `${line.slice(0, Math.max(20, maxChars - 1)).trimEnd()}…`;
        picked.push({ sessionNumber: item.sessionNumber, line: truncated });
      }
      break;
    }
    picked.push({ sessionNumber: item.sessionNumber, line });
    totalLen = projectedLen;
  }

  // Present chronologically for clear trajectory
  picked.sort((a, b) => a.sessionNumber - b.sessionNumber);
  const memoryText = scrub(picked.map((p) => p.line).join("\n")).slice(0, maxChars).trim();

  return {
    memoryText,
    includedSessions: picked.map((p) => p.sessionNumber),
    priorIssueCategories: Array.from(priorIssueCategoriesSet),
    priorIssueCounts,
    teacherScopeKey: scope.teacherScopeKey,
    isRestrictedScope: scope.isRestricted,
  };
}
