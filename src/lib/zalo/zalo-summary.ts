import {
  buildCheckpointZaloSummaryBlock,
  formatShortZaloName,
  isLegoRoboticsClassCodePure,
  isRoboticsClassCodePure,
  resolveCheckpointStageForSession,
  type CheckpointStudentData,
} from "../checkpoint/checkpoint-competency";
import {
  isSyllabusContentPendingVerification,
  isTopicFromUnverifiedSyllabus,
  isUnverifiedSyllabusPlaceholderText,
  resolveCourseProgression,
  resolveCourseSyllabusForClass,
  type SyllabusContentStatus,
} from "../curriculum/course-progression";
export { formatShortZaloName };

const safeResolveCheckpointStageZalo =
  typeof resolveCheckpointStageForSession === "function"
    ? resolveCheckpointStageForSession
    : () => ({ isCheckpoint: false, isRobotics: false, cpStage: null });
const safeBuildCheckpointZaloBlock =
  typeof buildCheckpointZaloSummaryBlock === "function" ? buildCheckpointZaloSummaryBlock : null;
const safeIsRoboticsZalo =
  typeof isRoboticsClassCodePure === "function"
    ? isRoboticsClassCodePure
    : (c: string) =>
        /\b(ROB|ROBOTICS|PREB|PREA|PREI|ARMB|ARMA|ARMI|SEMIB|SEMIA|SEMII|VEX|KIRO|LEGO)\w*/i.test(c) ||
        /(?:-|_)ROB|[A-Z]*ROB\d/i.test(c);
const safeIsLegoZalo =
  typeof isLegoRoboticsClassCodePure === "function" ? isLegoRoboticsClassCodePure : () => false;

export interface ZaloSessionItemInput {
  sessionId?: string;
  sessionNumber: number;
  topic?: string;
  lmsTopic?: string;
  topicSource?: string;
  date?: string;
  sessionDate?: string;
  scheduledDate?: string;
  startTime?: string;
  endTime?: string;
}

export interface ZaloStudentItemInput {
  studentId?: string;
  fullName: string;
  isActive?: boolean;
  attendanceStatus?: "PRESENT" | "ABSENT" | "LATE" | "EXCUSED" | "UNKNOWN" | string;
  quickTags?: string[];
  teacherNote?: string;
  checkpointData?: CheckpointStudentData | null;
}

export interface ZaloSyllabusSessionInput {
  sessionNumber: number;
  topic: string;
  keyKnowledge?: string[];
  homeworkBrief?: string;
  studyMaterialsUrl?: string;
  studyMaterialsLabel?: string;
  slideUrl?: string;
  reviewDocUrl?: string;
  reviewDocLabel?: string;
  parentDiscussionQuestions?: string[];
  studentBookPages?: string;
  contentStatus?: SyllabusContentStatus;
}

export interface ZaloSyllabusCourseInput {
  courseCode: string;
  courseName?: string;
  platform?: string;
  checkpointSessions?: number[];
  studyMaterialsUrl?: string;
  studyMaterialsLabel?: string;
  studentBookUrl?: string;
  studentBookLabel?: string;
  contentStatus?: SyllabusContentStatus;
  sessions: ZaloSyllabusSessionInput[];
}

export type ZaloBroadcastTemplateMode = "standard" | "opening_b1";

export interface BuildBtvnPart2Input {
  unsubmittedNames?: string[];
  redoNames?: string[];
  hasConfirmedDeadlineTiming?: boolean;
  totalExpectedStudents?: number;
  /** Set true when names are already formatted/disambiguated by caller */
  preformattedNames?: boolean;
  /** Optional class roster full names used to disambiguate colliding short names */
  classRosterFullNames?: string[];
}

export interface BuildAutoZaloBroadcastParams {
  classCode: string;
  selectedSessionId?: string;
  sessionNumber?: number;
  sessionDate?: string;
  sessions?: ZaloSessionItemInput[];
  students?: ZaloStudentItemInput[];
  attendanceCountOverride?: string;
  generalFeedbackOverride?: string;
  currentTopic?: string;
  currentKeyKnowledge?: string[];
  currentHomeworkBrief?: string;
  /** Explicitly replace default Denise 10+2 homework block with currentHomeworkBrief */
  replaceDefaultHomework?: boolean;
  keyNotesOverride?: string[];
  nextSessionTimeOverride?: string;
  /** Optional time slot for next session, e.g. "18:00 - 20:00" */
  nextSessionTimeSlot?: string;
  /** True when the next session is postponed/cancelled/rescheduled */
  isNextSessionCancelledOrPostponed?: boolean;
  nextSessionTopicOverride?: string;
  /**
   * Optional explicit deadline override for Coding homework.
   * Precedence (v3.9.45):
   * 1. Explicitly no homework assigned -> always omits `⏰ Hạn nộp:` (even if override is passed).
   * 2. Non-empty override -> emits `⏰ Hạn nộp: <override>` unless the exact override string is already stated in custom homework text.
   * 3. Default next-session deadline -> emitted only when custom homework does not already state an explicit deadline.
   */
  homeworkDeadlineOverride?: string;
  syllabusList?: ZaloSyllabusCourseInput[];
  part2Text?: string;
  /** Bật/tắt mục Tổng kết quá trình & Checkpoint (Mặc định tự động bật ở buổi Checkpoint của khóa; không liệt kê điểm từng bạn) */
  includeCheckpointSummary?: boolean;
  checkpointSummaryOverride?: string;
  /** Bật/tắt mục 2c: Tiến độ sản phẩm cuối khóa (Mặc định tự động bật cho Coding Buổi 10–13, tắt cho Robotics) */
  includeSpckProgress?: boolean;
  spckProgressOverride?: string;
  /** Bật/tắt mục 2a: Cập nhật tình hình chung nâng cao */
  includeGeneralUpdate?: boolean;
  generalUpdateOverride?: string;
  /** Bật/tắt Đoạn 3: Hình ảnh hoạt động & tài liệu học tập */
  includePart3MediaReminder?: boolean;
  part3TextOverride?: string;
  /** Link học liệu/tài liệu của khóa học để nhúng nguyên văn vào Đoạn 3 */
  studyMaterialsUrl?: string;
  /** Nhãn hiển thị tùy chọn cho link học liệu */
  studyMaterialsLabel?: string;
  /** Chế độ mẫu thông báo Zalo: mặc định `'standard'`, hoặc `'opening_b1'` cho tin chào mừng khai giảng Buổi 1 */
  templateMode?: ZaloBroadcastTemplateMode;
  /** Opt-in: chỉ hiển thị `💬 GỢI Ý BA MẸ TRÒ CHUYỆN CÙNG CON:` khi buổi học đã xác minh có câu hỏi gợi ý */
  includeParentQuestions?: boolean;
  /** Opt-in: chỉ nối ghi chú trang sách học viên khi buổi học đã xác minh có `studentBookPages` */
  includeStudentBookPages?: boolean;
  /** Opt-in (Buổi 14): chèn gợi ý khóa học kế tiếp CHỈ khi `resolveCourseProgression` trả về lộ trình được duyệt */
  includeNextCourseSuggestion?: boolean;
  /** Tùy chọn ánh xạ giáo trình thủ công theo mã lớp (`{ [CLASS_CODE]: COURSE_CODE }`) */
  classSyllabusOverrides?: Record<string, string>;
}

function normalizeExactViNameKey(name: string): string {
  return String(name || "")
    .normalize("NFC")
    .trim()
    .replace(/\s+/g, " ")
    .toLocaleLowerCase("vi-VN");
}

export interface DisambiguatedZaloNameEntry {
  fullName: string;
  shortName: string;
  displayName: string;
  hasDuplicateShortName: boolean;
  hasDuplicateFullName: boolean;
}

/**
 * Resolves safe public Zalo display names for a class roster:
 * - Unique short name -> short name ("Minh An")
 * - Colliding short name across distinct full names -> full name ("Nguyễn Minh An", "Lê Minh An")
 * - Identical full names -> flagged with `hasDuplicateFullName: true` (caller moves to needsReview, never exposes studentId!)
 */
export function disambiguateZaloNames(
  fullNames: string[]
): DisambiguatedZaloNameEntry[] {
  const cleaned = (fullNames || []).map((n) => String(n || "").normalize("NFC").trim());
  const fullCounts = new Map<string, number>();
  const shortCounts = new Map<string, number>();

  for (const full of cleaned) {
    if (!full) continue;
    const fk = normalizeExactViNameKey(full);
    const sk = normalizeExactViNameKey(formatShortZaloName(full));
    if (fk) fullCounts.set(fk, (fullCounts.get(fk) || 0) + 1);
    if (sk) shortCounts.set(sk, (shortCounts.get(sk) || 0) + 1);
  }

  return cleaned.map((full) => {
    const shortName = formatShortZaloName(full);
    const fk = normalizeExactViNameKey(full);
    const sk = normalizeExactViNameKey(shortName);
    const hasDuplicateFullName = Boolean(fk && (fullCounts.get(fk) || 0) > 1);
    const hasDuplicateShortName = Boolean(sk && (shortCounts.get(sk) || 0) > 1);
    const displayName = hasDuplicateShortName ? full : shortName;
    return {
      fullName: full,
      shortName,
      displayName,
      hasDuplicateShortName,
      hasDuplicateFullName,
    };
  });
}

function isValidHttpUrl(raw?: string | null): boolean {
  const trimmed = String(raw || "").trim();
  if (!trimmed || /\s/.test(trimmed)) return false;
  try {
    const u = new URL(trimmed);
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
}

function canonicalizeExactUrlForCompare(raw?: string | null): string | null {
  const trimmed = String(raw || "").trim();
  if (!trimmed || /\s/.test(trimmed)) return null;
  try {
    const u = new URL(trimmed);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    const pathPart = u.pathname === "/" && !u.search && !u.hash ? "" : u.pathname;
    return `${u.protocol}//${u.host}${pathPart}${u.search}${u.hash}`;
  } catch {
    return null;
  }
}

/**
 * Checks whether `text` contains the exact `targetUrl` as a standalone URL token
 * (never substring `.includes()` matching, preserves case-sensitive path/query/hash).
 */
export function doesZaloTextContainExactUrl(
  text: string,
  targetUrl?: string | null
): boolean {
  const expectedCanon = canonicalizeExactUrlForCompare(targetUrl);
  if (!expectedCanon) return false;
  const expectedTrimmed = String(targetUrl || "").trim();
  const matches = String(text || "").match(/https?:\/\/[^\s<>()]+/gi);
  if (!matches || matches.length === 0) return false;

  for (const rawToken of matches) {
    if (rawToken === expectedTrimmed) return true;
    const strippedPunct = rawToken.replace(/[.,;:!?'"\]）}>]+$/, "");
    if (strippedPunct === expectedTrimmed) return true;
    const canonRaw = canonicalizeExactUrlForCompare(rawToken);
    if (canonRaw && canonRaw === expectedCanon) return true;
    const canonStripped = canonicalizeExactUrlForCompare(strippedPunct);
    if (canonStripped && canonStripped === expectedCanon) return true;
  }
  return false;
}

/**
 * Safely strips Markdown emphasis (`**text**`, `*text*`, `__text__`) for plain-text Zalo
 * while 100% preserving:
 * - case-sensitive URLs (`https://example.org/a*b?x=Y`)
 * - glob patterns (`*.sb3`, `*.py`)
 * - math/multiplication expressions (`a * b`, `x ** 2`)
 * - Python dunder identifiers (`__init__`, `__name__`)
 * - camelCase/mixed-case identifiers (`getElementById`)
 */
export function sanitizeZaloPlainText(text: string): string {
  const input = String(text ?? "");
  if (!input) return "";

  const protectedSpans: string[] = [];
  const protect = (match: string): string => {
    const idx = protectedSpans.length;
    protectedSpans.push(match);
    return `\uE000ZALOPROT${idx}\uE001`;
  };

  let working = input;
  // 1. Protect URLs first (including URLs containing `*` or `_` or mixed-case query params)
  working = working.replace(/https?:\/\/[^\s<>()]+/gi, protect);
  // 2. Protect Python/JS dunder identifiers like __init__, __main__, __proto__
  working = working.replace(/\b__[A-Za-z_][A-Za-z0-9_]*__\b/g, protect);
  // 3. Protect glob patterns like *.sb3, *.py, **/*.ts
  working = working.replace(
    /(?:^|(?<=[\s(\["'`,;:+\-]))\*+(?:\/\*+)*\.[A-Za-z0-9_]+(?=$|[\s)\]"'`,;:.!?])/g,
    protect
  );

  // Strip Markdown bold **...** (never matches `x ** 2` because spaces touch **)
  working = working.replace(/\*\*(?!\s)([^*\n]+?)(?<!\s)\*\*/g, "$1");
  // Strip Markdown bold __...__ (dunders already protected above)
  working = working.replace(
    /(?<![\p{L}\p{N}_])__(?!\s)([^_\n]+?)(?<!\s)__(?![\p{L}\p{N}_])/gu,
    "$1"
  );
  // Strip Markdown italic *...* (never matches `a * b`, `a*b`, `*.py`, `x ** 2`)
  working = working.replace(
    /(?<![\p{L}\p{N}_*])\*(?!\s)([^*\n]+?)(?<!\s)\*(?![\p{L}\p{N}_*])/gu,
    "$1"
  );

  // Restore protected spans verbatim
  return working.replace(/\uE000ZALOPROT(\d+)\uE001/g, (_full, idxStr) => {
    const idx = Number(idxStr);
    return protectedSpans[idx] ?? "";
  });
}

function stripLeadingBulletOnly(raw: string): string {
  return String(raw || "")
    .trim()
    .replace(/^(?:(?:[-•🔹+]|\*(?=\s))\s*)+/, "")
    .trim();
}

function normalizeZaloDashBullet(raw: string): string {
  const t = String(raw || "").trim();
  if (!t) return "";
  if (/^-\s+/.test(t)) return t;
  if (/^(?:•|\*)\s+/.test(t)) {
    return `- ${t.replace(/^(?:•|\*)\s+/, "").trim()}`;
  }
  return `- ${t}`;
}

function stripSessionPrefixFromTopic(raw: string): string {
  return String(raw || "")
    .trim()
    .replace(/^(?:BÀI|BUỔI)\s+\d+\s*[-:–.]\s*/i, "")
    .trim();
}

/**
 * Uppercases Vietnamese/plain topic words for Coding Zalo headings while preserving
 * case-sensitive URLs, globs (`*.py`, `*.sb3`), dunders (`__init__`), filenames,
 * and mixed-case technical identifiers (`getElementById`, `PyQt6`, `GameMaker`).
 */
function uppercaseTopicPreservingTechnicalTokens(rawTopic: string): string {
  const cleaned = stripSessionPrefixFromTopic(rawTopic);
  if (!cleaned) return "";

  const protectedSpans: string[] = [];
  const protect = (match: string): string => {
    const idx = protectedSpans.length;
    protectedSpans.push(match);
    return `\uE000TOP${idx}\uE001`;
  };

  let working = cleaned;
  working = working.replace(/https?:\/\/[^\s<>()]+/gi, protect);
  working = working.replace(/\b__[A-Za-z_][A-Za-z0-9_]*__\b/g, protect);
  working = working.replace(
    /(?:^|(?<=[\s(\["'`,;:+\-]))\*+(?:\/\*+)*\.[A-Za-z0-9_]+(?=$|[\s)\]"'`,;:.!?])/g,
    protect
  );
  // Protect mixed-case technical tokens (camelCase/PascalCase like getElementById, PyQt6, innerHTML, GameMaker)
  working = working.replace(
    /\b(?:[a-z]+[A-Z][A-Za-z0-9_]*|[A-Z][a-z]+[A-Z][A-Za-z0-9_]*)\b/g,
    protect
  );
  // Protect code/asset filenames like index.html, main.py, app.tsx, game.sb3
  working = working.replace(
    /\b[A-Za-z0-9_-]+\.(?:py|js|mjs|cjs|ts|tsx|jsx|html|htm|css|scss|json|xml|yaml|yml|sql|sb3|gmz|yyz|cpp|c|h|cs|java|ino|md|txt|csv|pdf|pptx|ppt|png|jpg|jpeg|mp4|mov|webm|zip)\b/gi,
    protect
  );

  const upper = working.toLocaleUpperCase("vi-VN");
  return upper.replace(/\uE000TOP(\d+)\uE001/g, (_full, idxStr) => {
    const idx = Number(idxStr);
    return protectedSpans[idx] ?? "";
  });
}

/**
 * Nguyên tắc Tịnh tiến Thời gian: Cộng thêm số ngày (mặc định +7 ngày) từ mốc dd/mm/yyyy
 * và trả về Thứ trong tuần kèm ngày dd/mm/yyyy.
 * Từ chối tuyệt đối ngày không tồn tại trên lịch thực (VD: 31/02/2027 -> null).
 */
export function addDaysToDdMmYyyyDetailed(
  dateStr?: string,
  daysToAdd = 7
): { dateFormatted: string; weekdayLabel: string; fullLabel: string } | null {
  if (!dateStr) return null;
  const m = String(dateStr)
    .trim()
    .match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (!m) return null;

  const day = parseInt(m[1], 10);
  const month = parseInt(m[2], 10);
  const year = parseInt(m[3], 10);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;

  const d = new Date(year, month - 1, day);
  if (
    Number.isNaN(d.getTime()) ||
    d.getFullYear() !== year ||
    d.getMonth() !== month - 1 ||
    d.getDate() !== day
  ) {
    return null;
  }

  d.setDate(d.getDate() + daysToAdd);

  const dd = String(d.getDate()).padStart(2, "0");
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const yyyy = String(d.getFullYear());
  const dateFormatted = `${dd}/${mm}/${yyyy}`;

  const weekdays = [
    "Chủ nhật",
    "Thứ Hai",
    "Thứ Ba",
    "Thứ Tư",
    "Thứ Năm",
    "Thứ Sáu",
    "Thứ Bảy",
  ];
  const weekdayLabel = weekdays[d.getDay()] || "";
  return {
    dateFormatted,
    weekdayLabel,
    fullLabel: `${weekdayLabel}, ngày ${dateFormatted}`,
  };
}

export function addDaysToDdMmYyyy(dateStr?: string, daysToAdd = 7): string {
  return addDaysToDdMmYyyyDetailed(dateStr, daysToAdd)?.fullLabel || "";
}

export function buildCourseKeyNotes(
  classCode: string,
  keyKnowledge?: string[]
): string[] {
  const upperCode = String(classCode || "").trim().toUpperCase();
  const isGameMakerCourse = /\b(GA|GB|GI)\d*/i.test(upperCode);

  if (isGameMakerCourse) {
    return [
      "- Trình bày được mối liên hệ giữa giao diện, nhân vật và luật chơi trong vòng lặp chơi chính.",
      "- Thực hiện lập trình ổn định các cơ chế điều khiển và chức năng cốt lõi của sản phẩm.",
      "- Thực hiện kiểm thử từng chức năng sau khi hoàn thành để đảm bảo chương trình vận hành mượt mà.",
    ];
  }

  if (Array.isArray(keyKnowledge) && keyKnowledge.length > 0 && String(keyKnowledge[0] || "").trim()) {
    const cleanFirst = stripLeadingBulletOnly(String(keyKnowledge[0] || ""));
    return [
      `- Trình bày được ý nghĩa và vận dụng kiến thức trọng tâm: ${cleanFirst}`,
      "- Thực hiện viết code/xây dựng sản phẩm và kiểm thử từng chức năng để đảm bảo chương trình vận hành ổn định.",
      "- Thực hiện hoàn thiện dự án cá nhân và rèn luyện tư duy giải quyết vấn đề.",
    ];
  }

  return [
    "- Trình bày được các khái niệm và cấu trúc lệnh trọng tâm đã học trong buổi.",
    "- Thực hiện kiểm thử từng chức năng của sản phẩm để đảm bảo chương trình vận hành ổn định.",
    "- Thực hiện phát triển thêm các tính năng mở rộng cho dự án.",
  ];
}

/**
 * Xây dựng Phần 2b (Nhận xét tình trạng làm BTVN) — thuần văn bản Zalo (0 ký tự `*`/`**`).
 * Hỗ trợ cả chữ ký cũ `string[]` lẫn đối tượng cấu trúc `{ unsubmittedNames, redoNames, hasConfirmedDeadlineTiming, totalExpectedStudents }`.
 */
export function buildBtvnPart2(input: string[] | BuildBtvnPart2Input): string {
  const isArr = Array.isArray(input);
  const rawUnsubmitted = isArr ? input : input?.unsubmittedNames || [];
  const rawRedo = isArr ? [] : input?.redoNames || [];
  const hasConfirmedDeadlineTiming = isArr ? false : Boolean(input?.hasConfirmedDeadlineTiming);
  const preformattedNames = isArr ? false : Boolean(input?.preformattedNames);
  const classRosterFullNames = isArr ? undefined : input?.classRosterFullNames;

  const splitPracticeTaskSuffix = (
    raw: string
  ): { baseName: string; taskSuffix: string } => {
    const m = raw.match(/^(.*?)\s*(\(bài\s+\d+(?:,\s*bài\s+\d+)*\))$/iu);
    if (m && m[1].trim()) {
      return { baseName: m[1].trim(), taskSuffix: m[2].trim() };
    }
    return { baseName: raw, taskSuffix: "" };
  };

  const formatList = (names: string[], referencePool: string[]): string[] => {
    const cleanInput = (names || [])
      .map((n) => sanitizeZaloPlainText(String(n || "")).trim())
      .filter(Boolean);
    if (cleanInput.length === 0) return [];
    if (preformattedNames) {
      return Array.from(new Set(cleanInput));
    }
    const pool = (referencePool.length > 0 ? referencePool : cleanInput).map(
      (n) => splitPracticeTaskSuffix(sanitizeZaloPlainText(String(n || "")).trim()).baseName
    );
    const disambiguated = disambiguateZaloNames(pool);
    const displayByExactFull = new Map<string, string>();
    for (const entry of disambiguated) {
      const k = normalizeExactViNameKey(entry.fullName);
      if (k && !displayByExactFull.has(k)) {
        displayByExactFull.set(k, entry.displayName);
      }
    }
    const out: string[] = [];
    const seen = new Set<string>();
    for (const rawName of cleanInput) {
      const { baseName, taskSuffix } = splitPracticeTaskSuffix(rawName);
      const k = normalizeExactViNameKey(baseName);
      const shortBase = displayByExactFull.get(k) || formatShortZaloName(baseName);
      const formatted = taskSuffix ? `${shortBase} ${taskSuffix}` : shortBase;
      if (formatted && !seen.has(formatted)) {
        seen.add(formatted);
        out.push(formatted);
      }
    }
    return out;
  };

  const disambiguationPool =
    Array.isArray(classRosterFullNames) && classRosterFullNames.length > 0
      ? classRosterFullNames
      : Array.from(
          new Map(
            [...rawUnsubmitted, ...rawRedo]
              .map(
                (n) =>
                  splitPracticeTaskSuffix(sanitizeZaloPlainText(String(n || "")).trim()).baseName
              )
              .filter(Boolean)
              .map((base) => [normalizeExactViNameKey(base), base] as const)
          ).values()
        );

  const unsubmittedNames = formatList(rawUnsubmitted, disambiguationPool);
  const redoNames = formatList(rawRedo, disambiguationPool);

  if (unsubmittedNames.length === 0 && redoNames.length === 0) {
    const completionSentence = hasConfirmedDeadlineTiming
      ? "Em xin phép cập nhật tình trạng làm bài của các con: Cả lớp đã nộp đầy đủ bài tập về nhà buổi trước và đúng hạn, rất đáng khen ngợi!"
      : "Em xin phép cập nhật tình trạng làm bài của các con: Cả lớp đã nộp đầy đủ bài tập về nhà buổi trước, rất đáng khen ngợi!";
    return [
      "📊 TÌNH TRẠNG BÀI TẬP VỀ NHÀ:",
      completionSentence,
      "Phụ huynh tiếp tục khích lệ các con duy trì tinh thần tự giác ôn tập bài cũ để chuẩn bị tốt cho các nội dung học tập ở buổi tiếp theo.",
      "Em xin cảm ơn Quý phụ huynh!",
    ].join("\n");
  }

  const lines: string[] = [
    "📊 TÌNH TRẠNG BÀI TẬP VỀ NHÀ:",
    "Em xin phép cập nhật tình trạng làm bài của các con:",
  ];
  if (unsubmittedNames.length > 0) {
    lines.push(`- Những bạn chưa nộp bài: ${unsubmittedNames.join(", ")}`);
  }
  if (redoNames.length > 0) {
    lines.push(`- Những bạn cần bổ sung/hoàn thiện lại bài: ${redoNames.join(", ")}`);
  }
  lines.push(
    "Phụ huynh nhắc nhở các con hoàn thành đầy đủ bài tập và ôn tập bài cũ thật kỹ để củng cố kiến thức, chuẩn bị tốt cho các nội dung học tập ở buổi tiếp theo."
  );
  lines.push("Em xin cảm ơn Quý phụ huynh!");

  return lines.join("\n");
}

/**
 * Xây dựng mục 2a: Cập nhật tình hình chung (trung thực theo dữ liệu thật; tuyệt đối KHÔNG nêu tên học sinh gắn khuyết điểm/mất tập trung và KHÔNG bịa lời khen hay hành động giáo viên khi thiếu dữ liệu).
 */
export function buildGeneralClassUpdateSection(
  students: ZaloStudentItemInput[],
  sessionNumber: number,
  overrideText?: string
): string {
  const custom = sanitizeZaloPlainText(String(overrideText || "")).trim();
  if (custom) {
    return `🌟 CẬP NHẬT TÌNH HÌNH CHUNG:\n- ${stripLeadingBulletOnly(custom)}`;
  }

  const activeStudents = (students || []).filter((s) => s.isActive !== false);
  const confirmedPresent = activeStudents.filter(
    (s) => s.attendanceStatus === "PRESENT" || s.attendanceStatus === "LATE"
  );

  const disambiguatedRoster = disambiguateZaloNames(activeStudents.map((s) => s.fullName));
  const displayInfoByExactName = new Map<string, DisambiguatedZaloNameEntry>();
  for (const entry of disambiguatedRoster) {
    const k = normalizeExactViNameKey(entry.fullName);
    if (k) displayInfoByExactName.set(k, entry);
  }

  let hasAnyTagOrNote = false;
  let supportCount = 0;
  let distractedCount = 0;
  const praiseNames: string[] = [];

  for (const st of confirmedPresent) {
    const tags = Array.isArray(st.quickTags)
      ? st.quickTags.map((t) => String(t || "").trim()).filter(Boolean)
      : [];
    const note = String(st.teacherNote || "").trim();
    if (tags.length > 0 || note) {
      hasAnyTagOrNote = true;
    }
    const tagsJoined = tags.join(" ").toLowerCase();
    const hasSupport =
      /tiếp thu chậm|thao tác.*chậm|cần hỗ trợ|lúng túng|cần kèm|trung bình|chưa kịp/i.test(
        tagsJoined
      );
    const hasDistracted =
      /mất tập trung|xao nhãng|nói chuyện riêng|cần nhắc tập trung/i.test(tagsJoined);
    const hasStrongPositive =
      /tiếp thu nhanh|xuất sắc|tích cực|năng nổ|sáng tạo|tự giác|top\s*3|chủ động|hoàn thành tốt/i.test(
        tagsJoined
      );

    if (hasSupport) supportCount++;
    if (hasDistracted) distractedCount++;
    if (hasStrongPositive && !hasSupport && !hasDistracted) {
      const k = normalizeExactViNameKey(st.fullName);
      const entry = displayInfoByExactName.get(k);
      if (entry && !entry.hasDuplicateFullName && entry.displayName) {
        if (!praiseNames.includes(entry.displayName)) {
          praiseNames.push(entry.displayName);
        }
      }
    }
  }

  if (confirmedPresent.length === 0 || !hasAnyTagOrNote) {
    return [
      "🌟 CẬP NHẬT TÌNH HÌNH CHUNG:",
      `- Lớp đã hoàn thành nội dung học tập buổi ${sessionNumber} theo kế hoạch.`,
    ].join("\n");
  }

  const lines: string[] = [];
  if (praiseNames.length > 0) {
    lines.push(
      `- Ghi nhận tinh thần học tập tích cực trong buổi học của các bạn: ${praiseNames.join(", ")}.`
    );
  } else {
    lines.push(
      `- Lớp đã hoàn thành các nội dung học tập và thực hành buổi ${sessionNumber} theo kế hoạch.`
    );
  }

  if (supportCount > 0) {
    lines.push(
      "- Một số phần thao tác thực hành cần thêm thời gian luyện tập; phụ huynh khích lệ các con ôn lại các bước cơ bản tại nhà để làm bài tự tin hơn."
    );
  }
  if (distractedCount > 0) {
    lines.push(
      "- Lớp cần duy trì sự tập trung đều hơn trong giờ thực hành để bám sát tiến độ bài học."
    );
  }

  return `🌟 CẬP NHẬT TÌNH HÌNH CHUNG:\n${lines.join("\n")}`;
}

/**
 * Xây dựng mục 2c: Tiến độ sản phẩm cuối khóa (SPCK) theo mục tiêu lộ trình thực tế (không tự bịa tỷ lệ %).
 */
export function buildSpckProgressSection(
  sessionNumber: number,
  overrideText?: string
): string {
  const custom = sanitizeZaloPlainText(String(overrideText || "")).trim();
  if (custom) {
    return `🚀 TIẾN ĐỘ SẢN PHẨM CUỐI KHÓA (SPCK):\n- ${stripLeadingBulletOnly(custom)}`;
  }

  if (sessionNumber === 10) {
    return [
      "🚀 TIẾN ĐỘ SẢN PHẨM CUỐI KHÓA (SPCK):",
      "- Mục tiêu lộ trình buổi 10: Các con bắt đầu định hình ý tưởng, chọn chủ đề và lập kế hoạch cho Sản phẩm cuối khóa.",
      "- Ba mẹ khích lệ các con suy nghĩ thêm ý tưởng và chuẩn bị nội dung cần thiết cho dự án cá nhân.",
    ].join("\n");
  }
  if (sessionNumber === 11) {
    return [
      "🚀 TIẾN ĐỘ SẢN PHẨM CUỐI KHÓA (SPCK):",
      "- Mục tiêu lộ trình buổi 11: Các con hoàn thiện ý tưởng, phác thảo cấu trúc và chuẩn bị tài nguyên cho Sản phẩm cuối khóa.",
      "- Ba mẹ nhắc các con chuẩn bị đầy đủ hình ảnh và nội dung để triển khai xây dựng dự án ở buổi tiếp theo.",
    ].join("\n");
  }
  if (sessionNumber === 12) {
    return [
      "🚀 TIẾN ĐỘ SẢN PHẨM CUỐI KHÓA (SPCK):",
      "- Mục tiêu lộ trình buổi 12: Các con triển khai xây dựng giao diện và lập trình các chức năng cốt lõi (Giai đoạn 1) của Sản phẩm cuối khóa.",
      "- Về nhà các con tiếp tục hoàn thiện các tính năng chính để chuẩn bị kiểm thử và mở rộng ở buổi tiếp theo.",
    ].join("\n");
  }
  if (sessionNumber === 13) {
    return [
      "🚀 TIẾN ĐỘ SẢN PHẨM CUỐI KHÓA (SPCK):",
      "- Mục tiêu lộ trình buổi 13: Các con hoàn thiện các chức năng còn lại (Giai đoạn 2), kiểm thử lỗi sản phẩm và chuẩn bị slide/kịch bản thuyết trình.",
      "- Ba mẹ khích lệ các con luyện tập trước phần trình bày ở nhà để thật tự tin trong buổi Bảo vệ dự án cuối khóa (Demo Day) tuần tới.",
    ].join("\n");
  }
  if (sessionNumber >= 14) {
    return [
      "🚀 TIẾN ĐỘ SẢN PHẨM CUỐI KHÓA (SPCK):",
      "- Các con tham gia tổng kết và thuyết trình giới thiệu Sản phẩm cuối khóa trong buổi Demo Day.",
    ].join("\n");
  }

  return [
    "🚀 TIẾN ĐỘ SẢN PHẨM CUỐI KHÓA (SPCK):",
    `- Các con thực hiện các hạng mục của Sản phẩm cuối khóa theo lộ trình buổi ${sessionNumber}.`,
  ].join("\n");
}

/**
 * Xây dựng Đoạn 3: Hình ảnh hoạt động & tài liệu/học liệu (không tự khẳng định "được gửi kèm ngay bên dưới" khi chưa có tệp đính kèm; nhúng đúng URL học liệu khóa học khi có).
 */
export function buildPart3MediaAndMaterialsSection(
  isRobotics: boolean,
  overrideText?: string,
  options?: {
    studyMaterialsUrl?: string;
    studyMaterialsLabel?: string;
  }
): string {
  const custom = sanitizeZaloPlainText(String(overrideText || "")).trim();
  if (custom) {
    return custom;
  }

  const rawUrl = String(options?.studyMaterialsUrl || "").trim();
  const validUrl = isValidHttpUrl(rawUrl) ? rawUrl : "";
  const label =
    sanitizeZaloPlainText(String(options?.studyMaterialsLabel || "")).trim() ||
    "Tài liệu / học liệu khóa học";

  const lines: string[] = ["📸 HÌNH ẢNH & TÀI LIỆU BUỔI HỌC:"];
  if (validUrl) {
    lines.push(`- ${label}: ${validUrl}`);
  }
  if (isRobotics) {
    lines.push(
      "- Giáo viên sẽ chia sẻ hình ảnh hoạt động lắp ráp, thực hành của các con tại nhóm lớp để Quý Phụ huynh tiện theo dõi."
    );
    if (!validUrl) {
      lines.push(
        "- Quý Phụ huynh và các con xem lại nội dung tóm tắt kiến thức buổi học để ôn tập tại nhà."
      );
    }
  } else {
    lines.push(
      "- Giáo viên sẽ chia sẻ hình ảnh hoạt động học tập, thực hành của các con tại nhóm lớp để ba mẹ tiện theo dõi."
    );
    if (!validUrl) {
      lines.push(
        "- Ba mẹ và các con xem lại nội dung trọng tâm buổi học để thuận tiện ôn tập tại nhà."
      );
    }
  }
  return lines.join("\n");
}

/**
 * Chuẩn hóa ngắt dòng cho tin nhắn Zalo: loại bỏ các dòng trống thừa (quãng xuống dòng xa)
 * để mỗi mục xuống dòng gọn gàng khi xem trước và dán trực tiếp vào Zalo.
 */
export function compactZaloBlankLines(text: string): string {
  return String(text || "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .replace(/\n(?:[^\S\n]*\n)+/g, "\n")
    .trim();
}

export const DEFAULT_STANDARD_ZALO_TEMPLATE = `@All Kính gửi quý phụ huynh, giáo viên xin phép tổng kết sau buổi học số {{sessionNumber}} ngày {{sessionDate}}
Mã lớp: {{className}}
- Lớp sĩ số {{attendanceCount}}
📘 NỘI DUNG BUỔI HỌC:
BÀI {{sessionNumber}}: {{lessonTopic}}
{{keyKnowledge}}
📍 NHỮNG ĐIỂM CẦN LƯU Ý:
{{keyNotes}}
📝 NHIỆM VỤ KHI VỀ NHÀ:
Làm bài tập về nhà trên Denise bao gồm:
{{homeworkSummary}}
⏰ Hạn nộp: {{homeworkDeadline}}
📌 NỘI DUNG BUỔI HỌC KẾ TIẾP:
Thời gian: {{nextSessionTime}}
Nội dung bài học: BUỔI {{nextSessionNumber}}: {{nextSessionTopic}}`;

export const DEFAULT_ROBOTICS_ZALO_TEMPLATE = `📢 TỔNG KẾT BUỔI HỌC SỐ {{sessionNumberPad2}} – {{className}}
@All Kính gửi quý phụ huynh, giáo viên xin phép tổng kết sau buổi học số {{sessionNumberPad2}} ngày {{sessionDate}}.
👥 Sĩ số: {{totalStudentsPad2}} học viên | ✅ Hiện diện: {{presentStudentsPad2}} học viên
📝 NỘI DUNG BUỔI HỌC
📚 Bài {{sessionNumber}}: {{lessonTopicCasePreserved}}
{{roboticsKeyKnowledge}}
🏡 BÀI TẬP VỀ NHÀ
{{roboticsHomeworkLines}}
🗓 BUỔI HỌC TIẾP THEO – BUỔI {{nextSessionNumberPad2}}
⏰ {{roboticsNextSessionTime}}
📚 Nội dung: Bài {{nextSessionNumber}} – {{nextSessionTopicCasePreserved}}
💖 Giáo viên chân thành cảm ơn Quý Phụ huynh đã luôn đồng hành và hỗ trợ các con trong quá trình học tập!`;

/**
 * Nhận diện lớp Robotics để xuất đúng mẫu Thông báo Zalo Robotics.
 */
export function isRoboticsClassForZalo(classCode: string): boolean {
  const upper = String(classCode || "").trim().toUpperCase();
  if (!upper) return false;
  return (
    safeIsRoboticsZalo(upper) ||
    /\b(ROB|ROBOTICS|PREB|PREA|PREI|ARMB|ARMA|ARMI|SEMIB|SEMIA|SEMII|VEX|KIRO|LEGO)\w*/i.test(
      upper
    ) ||
    /(?:-|_)ROB|[A-Z]*ROB\d/i.test(upper)
  );
}

function formatRoboticsHomeworkLines(rawHomework: string): string {
  const trimmed = String(rawHomework || "").trim();
  if (!trimmed) {
    return [
      "Ôn tập các câu lệnh và nguyên lý lắp ráp đã học trong buổi học.",
      "Chuẩn bị bài cho buổi học tiếp theo.",
    ].join("\n");
  }
  const existingLines = trimmed
    .split(/\r?\n/)
    .map((l) => stripLeadingBulletOnly(l))
    .filter(Boolean);
  if (existingLines.length > 1) {
    return existingLines.join("\n");
  }
  const singleLine = existingLines[0] || trimmed;
  const sentences = singleLine
    .split(
      /(?<=[.!?])\s+(?=[A-ZÀÁẠẢÃÂẦẤẬẨẪĂẰẮẶẲẴÈÉẸẺẼÊỀẾỆỂỄÌÍỊỈĨÒÓỌỎÕÔỒỐỘỔỖƠỜỚỢỞỠÙÚỤỦŨƯỪỨỰỬỮỲÝỴỶỸĐ])/
    )
    .map((s) => s.trim())
    .filter(Boolean);
  return (sentences.length > 0 ? sentences : [singleLine]).join("\n");
}

function isExplicitNoHomeworkInstruction(cleanHomework: string): boolean {
  if (!cleanHomework) return false;
  return /^(?:không\s+(?:giao|có)\s+(?:bài|btvn)|nghỉ\s+bài|miễn\s+bài)/iu.test(
    cleanHomework.normalize("NFC").trim()
  );
}

function isExplicitReplacementHomework(cleanHomework: string): boolean {
  if (!cleanHomework) return false;
  return (
    isExplicitNoHomeworkInstruction(cleanHomework) ||
    /^(?:chỉ(?:\s|$|[.,;:!?])|thay\s+bằng(?:\s|$))/iu.test(cleanHomework.normalize("NFC").trim())
  );
}

function doesHomeworkTextStateExplicitDeadline(cleanHomework: string): boolean {
  if (!cleanHomework) return false;
  const text = cleanHomework.normalize("NFC").trim();
  if (/hạn\s*nộp\s*:/iu.test(text)) {
    return true;
  }
  // Z2c (v3.9.44): Match numeric dates with `/` or `-` (e.g. 20/12/2026, 20-12-2026, 20/12, 20-12).
  // For `.`-separated dates, require either a 3-part date with 2/4-digit year (`20.12.2026`)
  // OR explicit `ngày 20.12` so bare decimal exercise numbers like `bài 1.2` NEVER suppress `⏰ Hạn nộp:`.
  const hasSlashOrDashDate =
    /(?<![\d/.-])\b(?:0?[1-9]|[12]\d|3[01])([\/\-])(?:0?[1-9]|1[0-2])(?:\1(?:\d{4}|\d{2}))?\b(?![\/\-]\d)/.test(
      text
    );
  const hasThreePartDotDate =
    /(?<![\d.])\b(?:0?[1-9]|[12]\d|3[01])\.(?:0?[1-9]|1[0-2])\.(?:\d{4}|\d{2})\b(?!\.\d)/.test(
      text
    );
  const hasExplicitDayDotDate =
    /(?:^|[^\p{L}\p{N}])ngày\s+(?:0?[1-9]|[12]\d|3[01])\.(?:0?[1-9]|1[0-2])(?:\.(?:\d{4}|\d{2}))?\b(?!\.\d)/iu.test(
      text
    );
  const hasDate = hasSlashOrDashDate || hasThreePartDotDate || hasExplicitDayDotDate;
  if (
    hasDate &&
    /(?:hạn\s*nộp|nộp\s*(?:bài\s*)?(?:trước|muộn\s*nhất|chậm\s*nhất|vào|đến)|deadline|trước\s*(?:(?:\d{1,2}\s*(?:h\d{0,2}|g\d{0,2}|giờ(?:\s*\d{1,2})?|:\d{2})\s*)?(?:(?:sáng|trưa|chiều|tối|đêm)\s+)?)?(?:(?:ngày\s*)?(?:0?[1-9]|[12]\d|3[01])[\/\-](?:0?[1-9]|1[0-2])|ngày\s+(?:0?[1-9]|[12]\d|3[01])\.(?:0?[1-9]|1[0-2])|(?:ngày\s*)?(?:0?[1-9]|[12]\d|3[01])\.(?:0?[1-9]|1[0-2])\.(?:\d{4}|\d{2}))|hoàn\s*thành\s*trước)/iu.test(
      text
    )
  ) {
    return true;
  }
  // Z2b (v3.9.44): Match explicit weekday / clock-time / relative-day deadlines without numeric date
  // (e.g. "Nộp trước 20h tối thứ Sáu.", "nộp trước thứ 7", "trước chủ nhật", "trước 21h tối nay")
  if (
    /(?:hạn\s*nộp|deadline|(?:nộp(?:\s+bài)?|hoàn\s*thành)\s*(?:trước|muộn\s*nhất|chậm\s*nhất|vào|đến)|trước)\s*(?:(?:lúc|vào|ngày|đến|muộn\s*nhất|chậm\s*nhất)\s*)*(?:(?:\d{1,2}\s*(?:h\d{0,2}|g\d{0,2}|giờ(?:\s*\d{1,2})?|:\d{2})\s*)?(?:(?:sáng|trưa|chiều|tối|đêm)\s+)?(?:thứ\s*(?:[2-7]|hai|ba|tư|bốn|năm|sáu|bảy|bẩy)(?![\p{L}\p{N}])|chủ\s*nhật(?![\p{L}\p{N}])|cn(?![\p{L}\p{N}])|t[2-7](?![\p{L}\p{N}])|tối\s*nay|hôm\s*nay|ngày\s*mai|tối\s*mai|sáng\s*mai|chiều\s*mai|cuối\s*tuần)|\d{1,2}\s*(?:h\d{0,2}|g\d{0,2}|giờ(?:\s*\d{1,2})?|:\d{2})(?:\s*(?:sáng|trưa|chiều|tối|đêm))?(?:\s*(?:nay|mai|hôm\s*nay|ngày\s*mai|tối\s*nay|tối\s*mai))?)/iu.test(
      text
    )
  ) {
    return true;
  }
  return false;
}

export interface BuildAutoZaloBroadcastPartsResult {
  fullText: string;
  /** Clean Part 1 new-homework + deadline block for this class/session (0% Part 2 leakage; empty string when session has no new homework block). */
  newHomeworkBlock: string;
}

/**
 * Xây dựng đồng thời toàn văn Thông báo Zalo Tổng kết Buổi học (`fullText`) và khối Bài tập mới thuần Part 1 (`newHomeworkBlock`)
 * theo quy chuẩn 3 đoạn v3.9.42–v3.9.76.
 */
export function buildAutoZaloBroadcastParts(
  params: BuildAutoZaloBroadcastParams
): BuildAutoZaloBroadcastPartsResult {
  const sessions = Array.isArray(params.sessions) ? params.sessions : [];
  const students = Array.isArray(params.students) ? params.students : [];
  const syllabusList = Array.isArray(params.syllabusList) ? params.syllabusList : [];
  const currentKeyKnowledge = Array.isArray(params.currentKeyKnowledge)
    ? params.currentKeyKnowledge.filter((k) => Boolean(String(k || "").trim()))
    : [];

  const sess = params.selectedSessionId
    ? sessions.find((s) => s.sessionId === params.selectedSessionId)
    : undefined;
  const sessionNum =
    typeof params.sessionNumber === "number" && params.sessionNumber > 0
      ? params.sessionNumber
      : sess?.sessionNumber || 1;
  const isFinalSession14 = sessionNum >= 14;

  const rawSessionDateInput = (
    params.sessionDate ||
    sess?.date ||
    sess?.sessionDate ||
    ""
  ).trim();
  const parsedCurrentSessionDate = rawSessionDateInput
    ? addDaysToDdMmYyyyDetailed(rawSessionDateInput, 0)
    : null;
  const sessionDate = parsedCurrentSessionDate
    ? rawSessionDateInput
    : rawSessionDateInput && rawSessionDateInput !== "chưa xác nhận ngày học"
    ? ""
    : "chưa xác nhận ngày học";
  const hasConfirmedDate = Boolean(parsedCurrentSessionDate);

  const activeStudents = students.filter((s) => s.isActive !== false);
  const totalStudents = activeStudents.length;
  const unknownStudentsCount = activeStudents.filter(
    (s) => !s.attendanceStatus || s.attendanceStatus === "UNKNOWN"
  ).length;
  const hasUnconfirmedAttendance = totalStudents === 0 || unknownStudentsCount > 0;
  const presentStudents = activeStudents.filter(
    (s) => s.attendanceStatus === "PRESENT" || s.attendanceStatus === "LATE"
  ).length;
  const absentStudents = activeStudents.filter((s) => s.attendanceStatus === "ABSENT");

  const disambiguatedRoster = disambiguateZaloNames(activeStudents.map((s) => s.fullName));
  const displayNameByExactFull = new Map<string, string>();
  for (const entry of disambiguatedRoster) {
    const k = normalizeExactViNameKey(entry.fullName);
    if (k) displayNameByExactFull.set(k, entry.displayName);
  }
  const absentDisplayNames = absentStudents
    .map((s) => displayNameByExactFull.get(normalizeExactViNameKey(s.fullName)) || formatShortZaloName(s.fullName))
    .filter(Boolean);

  const nextSessionNum = sessionNum + 1;
  const nextSess = sessions.find((s) => s.sessionNumber === nextSessionNum);
  const upperCode = String(params.classCode || "").trim().toUpperCase();
  const courseResolution = resolveCourseSyllabusForClass(
    upperCode,
    syllabusList,
    params.classSyllabusOverrides
  );
  const matchedCourse = courseResolution.course || undefined;
  const rawCurrentSyllabusSess = matchedCourse?.sessions.find(
    (s) => Number(s.sessionNumber) === Number(sessionNum)
  );
  const rawNextSyllabusSess = matchedCourse?.sessions.find(
    (s) => Number(s.sessionNumber) === Number(nextSessionNum)
  );

  // CRITICAL: NEVER auto-fill parent Zalo content from PENDING_VERIFICATION courses/sessions!
  const isCoursePending = Boolean(
    matchedCourse && isSyllabusContentPendingVerification(matchedCourse, null)
  );
  const isCurrentSyllabusPending = Boolean(
    matchedCourse && isSyllabusContentPendingVerification(matchedCourse, rawCurrentSyllabusSess)
  );
  const isNextSyllabusPending = Boolean(
    matchedCourse && isSyllabusContentPendingVerification(matchedCourse, rawNextSyllabusSess)
  );
  const currentSyllabusSess = isCurrentSyllabusPending ? undefined : rawCurrentSyllabusSess;
  const nextSyllabusSess = isNextSyllabusPending ? undefined : rawNextSyllabusSess;
  const verifiedCourse = isCoursePending ? undefined : matchedCourse;

  const sanitizeUnverifiedZaloTopic = (rawTopic: unknown, targetSessNum: number): string => {
    const clean = String(rawTopic || "").trim();
    if (!clean) return "";
    if (
      isUnverifiedSyllabusPlaceholderText(clean) ||
      isTopicFromUnverifiedSyllabus({
        topic: clean,
        classCode: upperCode,
        sessionNumber: targetSessNum,
        syllabusList,
        classOverrides: params.classSyllabusOverrides,
      })
    ) {
      return "";
    }
    return clean;
  };

  const safeParamCurrentTopic = sanitizeUnverifiedZaloTopic(params.currentTopic, sessionNum);
  const safeDbCurrentTopic = sanitizeUnverifiedZaloTopic(sess?.topic, sessionNum);
  const safeDbNextTopic = sanitizeUnverifiedZaloTopic(nextSess?.topic, nextSessionNum);
  const safeCurrentKeyKnowledge = currentKeyKnowledge.filter(
    (k) =>
      !isUnverifiedSyllabusPlaceholderText(k) &&
      !isTopicFromUnverifiedSyllabus({
        topic: k,
        classCode: upperCode,
        sessionNumber: sessionNum,
        syllabusList,
        classOverrides: params.classSyllabusOverrides,
      })
  );

  const effectiveTopic =
    safeParamCurrentTopic ||
    (sess?.lmsTopic && sess.lmsTopic.trim()) ||
    currentSyllabusSess?.topic ||
    safeDbCurrentTopic ||
    `Buổi ${sessionNum}`;
  const effectiveKnowledge =
    safeCurrentKeyKnowledge.length > 0
      ? safeCurrentKeyKnowledge
      : Array.isArray(currentSyllabusSess?.keyKnowledge) &&
        currentSyllabusSess!.keyKnowledge!.length > 0
      ? currentSyllabusSess!.keyKnowledge!
      : [effectiveTopic];

  // Resolve next session date strictly (reject invalid dates like 31/02/2027; mark +7d inferred dates with (dự kiến))
  const rawNextDateCandidate = (
    nextSess?.scheduledDate ||
    nextSess?.date ||
    nextSess?.sessionDate ||
    ""
  ).trim();
  const hasExplicitNextDateInput = Boolean(rawNextDateCandidate);
  const validatedExplicitNextDate = hasExplicitNextDateInput
    ? addDaysToDdMmYyyyDetailed(rawNextDateCandidate, 0)
    : null;
  const inferredNextDate =
    !hasExplicitNextDateInput && hasConfirmedDate
      ? addDaysToDdMmYyyyDetailed(sessionDate, 7)
      : null;

  const nextDateDisplayLabel = validatedExplicitNextDate
    ? validatedExplicitNextDate.fullLabel
    : inferredNextDate
    ? `${inferredNextDate.fullLabel} (dự kiến)`
    : "";

  const derivedNextSlotFromSession =
    nextSess?.startTime && nextSess?.endTime
      ? `${String(nextSess.startTime).trim()} - ${String(nextSess.endTime).trim()}`
      : "";
  const effectiveNextTimeSlot = String(
    params.nextSessionTimeSlot || derivedNextSlotFromSession || ""
  ).trim();

  const rawHw =
    params.currentHomeworkBrief !== undefined
      ? params.currentHomeworkBrief
      : currentSyllabusSess?.homeworkBrief || "";

  const isRobotics = isRoboticsClassForZalo(upperCode);
  const cpStageInfo = (safeResolveCheckpointStageZalo as any)(
    upperCode,
    sessionNum,
    { syllabusList }
  );

  // Xây dựng các mục của Đoạn 2 (nếu có) và Đoạn 3 (nếu bật)
  const section2Blocks: string[] = [];
  const shouldIncludeCheckpointSummary =
    params.includeCheckpointSummary !== undefined
      ? Boolean(params.includeCheckpointSummary)
      : Boolean(cpStageInfo?.isCheckpoint);
  if (shouldIncludeCheckpointSummary && cpStageInfo?.cpStage && safeBuildCheckpointZaloBlock) {
    const customCp = String(params.checkpointSummaryOverride || "").trim();
    section2Blocks.push(
      customCp ||
        safeBuildCheckpointZaloBlock({
          cpStage: cpStageInfo.cpStage,
          isRobotics,
          isLego: Boolean(cpStageInfo.isLego ?? safeIsLegoZalo(upperCode)),
          students,
        })
    );
  }
  if (params.includeGeneralUpdate) {
    section2Blocks.push(
      buildGeneralClassUpdateSection(students, sessionNum, params.generalUpdateOverride)
    );
  }
  const shouldIncludeSpck =
    params.includeSpckProgress !== undefined
      ? Boolean(params.includeSpckProgress)
      : !isRobotics && sessionNum >= 10 && sessionNum <= 13;
  if (shouldIncludeSpck) {
    section2Blocks.push(
      buildSpckProgressSection(sessionNum, params.spckProgressOverride)
    );
  }
  const activePart2 = String(params.part2Text || "").trim();
  if (activePart2) {
    section2Blocks.push(activePart2);
  }

  const effectiveStudyMaterialsUrl =
    params.studyMaterialsUrl !== undefined
      ? String(params.studyMaterialsUrl || "").trim()
      : String(currentSyllabusSess?.studyMaterialsUrl || "").trim() ||
        String(verifiedCourse?.studyMaterialsUrl || "").trim();
  const effectiveStudyMaterialsLabel =
    params.studyMaterialsLabel !== undefined
      ? String(params.studyMaterialsLabel || "").trim()
      : String(currentSyllabusSess?.studyMaterialsLabel || "").trim() ||
        String(verifiedCourse?.studyMaterialsLabel || "").trim();

  const verifiedParentQuestions =
    params.includeParentQuestions === true &&
    !isCurrentSyllabusPending &&
    Array.isArray(currentSyllabusSess?.parentDiscussionQuestions)
      ? currentSyllabusSess!.parentDiscussionQuestions
          .map((q) => stripLeadingBulletOnly(String(q || "")))
          .filter(Boolean)
      : [];
  if (verifiedParentQuestions.length > 0) {
    section2Blocks.push(
      [
        "💬 GỢI Ý BA MẸ TRÒ CHUYỆN CÙNG CON:",
        ...verifiedParentQuestions.map((q) => `- ${q}`),
      ].join("\n")
    );
  }

  const verifiedStudentBookPages =
    params.includeStudentBookPages === true &&
    !isCurrentSyllabusPending &&
    typeof currentSyllabusSess?.studentBookPages === "string"
      ? currentSyllabusSess.studentBookPages.trim()
      : "";

  const section3Block =
    params.includePart3MediaReminder === true
      ? buildPart3MediaAndMaterialsSection(isRobotics, params.part3TextOverride, {
          studyMaterialsUrl: effectiveStudyMaterialsUrl,
          studyMaterialsLabel: effectiveStudyMaterialsLabel,
        })
      : "";

  // =========================================================================
  // Nhánh 0: Mẫu Chào mừng Khai giảng Buổi 1 (templateMode === 'opening_b1')
  // Trung thực 100%: không bịa sĩ số/điểm danh/lời khen, không dùng giáo trình chờ xác minh.
  // =========================================================================
  if (params.templateMode === "opening_b1") {
    const curSlotTime =
      sess?.startTime && sess?.endTime
        ? `${String(sess.startTime).trim()} - ${String(sess.endTime).trim()}`
        : effectiveNextTimeSlot;
    const verifiedCourseLabel = verifiedCourse?.courseName
      ? String(verifiedCourse.courseName).trim()
      : "";
    const openingTopic =
      safeParamCurrentTopic ||
      (sess?.lmsTopic && sess.lmsTopic.trim()) ||
      currentSyllabusSess?.topic?.trim() ||
      safeDbCurrentTopic ||
      "";
    const openingLines: string[] = [
      `🎉 CHÀO MỪNG KHAI GIẢNG KHÓA HỌC – ${upperCode}`,
      `@All Kính gửi Quý Phụ huynh, giáo viên xin gửi lời chào mừng các con đến với buổi học đầu tiên của lớp ${upperCode}.`,
      "🗓 THÔNG TIN LỚP HỌC:",
      `- Mã lớp: ${upperCode}`,
      ...(verifiedCourseLabel ? [`- Chương trình: ${verifiedCourseLabel}`] : []),
      ...(hasConfirmedDate ? [`- Ngày khai giảng (Buổi 1): ${sessionDate}`] : []),
      ...(curSlotTime ? [`- Khung giờ học: ${curSlotTime}`] : []),
      ...(openingTopic ? [`- Nội dung buổi 1: ${stripSessionPrefixFromTopic(openingTopic)}`] : []),
      ...(verifiedStudentBookPages
        ? [`- 📖 Sách học viên (Student Book): ${verifiedStudentBookPages}`]
        : []),
      "🎒 CHUẨN BỊ BUỔI HỌC:",
      isRobotics
        ? "- Quý Phụ huynh nhắc các con đến lớp đúng giờ để ổn định chỗ ngồi và làm quen bộ dụng cụ thực hành."
        : "- Quý Phụ huynh nhắc các con đến lớp đúng giờ, mang đầy đủ đồ dùng học tập theo hướng dẫn của trung tâm.",
      "- Giáo viên sẽ cập nhật tình hình học tập của lớp sau mỗi buổi học tại nhóm Zalo này.",
      "💖 Giáo viên rất mong nhận được sự đồng hành của Quý Phụ huynh để các con có một khóa học thật vui và hiệu quả!",
    ];
    const openingExtras: string[] = [];
    if (verifiedParentQuestions.length > 0) {
      openingExtras.push(
        [
          "💬 GỢI Ý BA MẸ TRÒ CHUYỆN CÙNG CON:",
          ...verifiedParentQuestions.map((q) => `- ${q}`),
        ].join("\n")
      );
    }
    if (section3Block) {
      openingExtras.push(section3Block);
    }
    return {
      fullText: compactZaloBlankLines(
        sanitizeZaloPlainText([openingLines.join("\n"), ...openingExtras].filter(Boolean).join("\n"))
      ),
      newHomeworkBlock: "",
    };
  }

  const approvedNextCourseForS14 =
    isFinalSession14 && params.includeNextCourseSuggestion === true
      ? resolveCourseProgression(upperCode)
      : null;

  // =========================================================================
  // Nhánh 1: Mẫu Thông báo Zalo chuyên biệt cho lớp Robotics / LEGO
  // =========================================================================
  if (isRobotics) {
    const sessionNumPad2 = String(sessionNum).padStart(2, "0");
    const nextSessionNumPad2 = String(nextSessionNum).padStart(2, "0");
    const totalPad2 = totalStudents > 0 ? String(totalStudents).padStart(2, "0") : "..";
    // STRICT T02 FIX: count ONLY PRESENT/LATE as present; NEVER count UNKNOWN as present!
    const effectivePresentCount = presentStudents;
    const presentPad2 =
      totalStudents > 0 ? String(effectivePresentCount).padStart(2, "0") : "..";

    let roboticsAttendanceLine: string;
    if (params.attendanceCountOverride) {
      roboticsAttendanceLine = `👥 ${params.attendanceCountOverride}`;
    } else if (totalStudents === 0) {
      roboticsAttendanceLine = "👥 Sĩ số: chưa có dữ liệu học viên | ⏳ Điểm danh: chờ xác nhận";
    } else if (hasUnconfirmedAttendance) {
      const absentPart =
        absentDisplayNames.length > 0 ? ` | Vắng: ${absentDisplayNames.join(", ")}` : "";
      roboticsAttendanceLine = `👥 Sĩ số: ${totalPad2} học viên | ✅ Hiện diện: ${presentPad2}/${totalPad2} học viên (${unknownStudentsCount} bạn chờ xác nhận điểm danh)${absentPart}`;
    } else {
      const absentSuffix =
        absentDisplayNames.length > 0 ? ` (Vắng: ${absentDisplayNames.join(", ")})` : "";
      roboticsAttendanceLine = `👥 Sĩ số: ${totalPad2} học viên | ✅ Hiện diện: ${presentPad2} học viên${absentSuffix}`;
    }

    const cleanTopicCasePreserved =
      stripSessionPrefixFromTopic(String(effectiveTopic || `Bài ${sessionNum}`)) ||
      `Bài học buổi ${sessionNum}`;

    const roboticsKnowledgeLines = effectiveKnowledge
      .map((item) => {
        const cleanItem = stripLeadingBulletOnly(String(item || ""));
        return cleanItem ? `🔹 ${cleanItem}` : "";
      })
      .filter(Boolean)
      .join("\n");

    const explicitRoboticsGeneralFeedback = String(params.generalFeedbackOverride || "").trim();

    const roboticsPart1Lines: string[] = [
      `📢 TỔNG KẾT BUỔI HỌC SỐ ${sessionNumPad2} – ${upperCode}`,
      `@All Kính gửi quý phụ huynh, giáo viên xin phép tổng kết sau buổi học số ${sessionNumPad2}${
        hasConfirmedDate ? ` ngày ${sessionDate}` : ""
      }.`,
      roboticsAttendanceLine,
      "📝 NỘI DUNG BUỔI HỌC",
      `📚 Bài ${sessionNum}: ${cleanTopicCasePreserved}`,
      roboticsKnowledgeLines,
      ...(explicitRoboticsGeneralFeedback
        ? ["🌟 TÌNH HÌNH HỌC TẬP", explicitRoboticsGeneralFeedback]
        : []),
    ];

    const roboticsNewHomeworkLines: string[] = [];

    if (isFinalSession14) {
      const explicitCustomHw14 =
        params.currentHomeworkBrief !== undefined
          ? String(params.currentHomeworkBrief || "").trim()
          : "";
      if (explicitCustomHw14) {
        roboticsNewHomeworkLines.push(
          "🏡 DẶN DÒ SAU KHÓA HỌC",
          formatRoboticsHomeworkLines(explicitCustomHw14)
        );
        roboticsPart1Lines.push(...roboticsNewHomeworkLines);
      }
      roboticsPart1Lines.push("🎓 TỔNG KẾT KHÓA HỌC");
      roboticsPart1Lines.push(
        "Buổi học số 14 khép lại hành trình khóa học với phần tổng kết và trình bày dự án cuối khóa của các con."
      );
      if (approvedNextCourseForS14) {
        roboticsPart1Lines.push(
          `📚 Định hướng lộ trình tiếp theo: Sau khóa học này, các con có thể tiếp tục phát triển lên ${approvedNextCourseForS14.nextCourseLabel}.`
        );
      }
      roboticsPart1Lines.push(
        "💖 Giáo viên chân thành cảm ơn Quý Phụ huynh đã luôn đồng hành, tin tưởng và ủng hộ các con trong suốt khóa học!"
      );
    } else {
      const roboticsHomeworkBlock = formatRoboticsHomeworkLines(rawHw);
      const cleanNextTopicCasePreserved =
        stripSessionPrefixFromTopic(
          String(
            params.nextSessionTopicOverride ||
              (nextSess?.lmsTopic && nextSess.lmsTopic.trim()) ||
              nextSyllabusSess?.topic ||
              safeDbNextTopic ||
              `Nội dung buổi ${nextSessionNum}`
          )
        ) || `Nội dung buổi ${nextSessionNum}`;

      let roboticsNextTimeLine: string;
      if (params.nextSessionTimeOverride) {
        roboticsNextTimeLine = params.nextSessionTimeOverride;
      } else if (params.isNextSessionCancelledOrPostponed) {
        roboticsNextTimeLine =
          "Buổi học kế tiếp đang được điều chỉnh/tạm hoãn (giáo viên sẽ thông báo lịch học bù cụ thể sau).";
      } else if (nextDateDisplayLabel) {
        roboticsNextTimeLine = effectiveNextTimeSlot
          ? `${effectiveNextTimeSlot} | ${nextDateDisplayLabel}`
          : nextDateDisplayLabel;
      } else if (effectiveNextTimeSlot) {
        roboticsNextTimeLine = `${effectiveNextTimeSlot} (chưa xác nhận ngày cụ thể)`;
      } else {
        roboticsNextTimeLine = "Theo lịch học cố định của lớp (chưa xác nhận ngày cụ thể)";
      }

      roboticsNewHomeworkLines.push("🏡 BÀI TẬP VỀ NHÀ", roboticsHomeworkBlock);
      if (verifiedStudentBookPages) {
        roboticsNewHomeworkLines.push(`📖 Sách học viên (Student Book): ${verifiedStudentBookPages}`);
      }
      roboticsPart1Lines.push(...roboticsNewHomeworkLines);
      roboticsPart1Lines.push(`🗓 BUỔI HỌC TIẾP THEO – BUỔI ${nextSessionNumPad2}`);
      roboticsPart1Lines.push(`⏰ ${roboticsNextTimeLine}`);
      roboticsPart1Lines.push(
        `📚 Nội dung: Bài ${nextSessionNum} – ${cleanNextTopicCasePreserved}`
      );
      roboticsPart1Lines.push(
        "💖 Giáo viên chân thành cảm ơn Quý Phụ huynh đã luôn đồng hành và hỗ trợ các con trong quá trình học tập!"
      );
    }

    const rawCombined = [roboticsPart1Lines.join("\n"), ...section2Blocks, section3Block]
      .filter(Boolean)
      .join("\n");
    return {
      fullText: compactZaloBlankLines(sanitizeZaloPlainText(rawCombined)),
      newHomeworkBlock:
        roboticsNewHomeworkLines.length > 0
          ? compactZaloBlankLines(sanitizeZaloPlainText(roboticsNewHomeworkLines.join("\n")))
          : "",
    };
  }

  // =========================================================================
  // Nhánh 2: Mẫu Thông báo Zalo chuẩn cho lớp Lập trình (Coding)
  // =========================================================================
  let attendanceStr: string;
  if (params.attendanceCountOverride) {
    attendanceStr = params.attendanceCountOverride;
  } else if (totalStudents === 0) {
    attendanceStr = "chưa có dữ liệu điểm danh.";
  } else if (hasUnconfirmedAttendance) {
    const absentPart =
      absentDisplayNames.length > 0 ? `, vắng bạn ${absentDisplayNames.join(", ")}` : "";
    attendanceStr = `${presentStudents}/${totalStudents} (còn ${unknownStudentsCount} bạn chờ xác nhận điểm danh${absentPart}).`;
  } else if (presentStudents === totalStudents) {
    attendanceStr = `${totalStudents}/${totalStudents} (đi học đầy đủ) ổn định đầu giờ tốt.`;
  } else {
    attendanceStr = `${presentStudents}/${totalStudents} (vắng bạn ${
      absentDisplayNames.length > 0
        ? absentDisplayNames.join(", ")
        : `${totalStudents - presentStudents} bạn`
    }) ổn định đầu giờ tốt.`;
  }

  const explicitCodingGeneralFeedback = stripLeadingBulletOnly(
    String(params.generalFeedbackOverride || "")
  );

  const keyKnowledgeText = effectiveKnowledge
    .map((item) => normalizeZaloDashBullet(String(item || "")))
    .filter(Boolean)
    .join("\n");

  const rawKeyNotes =
    Array.isArray(params.keyNotesOverride) && params.keyNotesOverride.length > 0
      ? params.keyNotesOverride
      : buildCourseKeyNotes(upperCode, currentKeyKnowledge);
  const keyNotesText = rawKeyNotes
    .map((line) => normalizeZaloDashBullet(String(line || "")))
    .filter(Boolean)
    .join("\n");

  const cleanTopicHeading =
    uppercaseTopicPreservingTechnicalTokens(String(effectiveTopic || `Buổi ${sessionNum}`)) ||
    `BUỔI ${sessionNum}`;

  const codingPart1Lines: string[] = [
    `@All Kính gửi quý phụ huynh, giáo viên xin phép tổng kết sau buổi học số ${sessionNum}${
      hasConfirmedDate ? ` ngày ${sessionDate}` : ""
    }`,
    `Mã lớp: ${upperCode}`,
    `- Lớp sĩ số ${attendanceStr}`,
    ...(explicitCodingGeneralFeedback ? [`- ${explicitCodingGeneralFeedback}`] : []),
    "📘 NỘI DUNG BUỔI HỌC:",
    `BÀI ${sessionNum}: ${cleanTopicHeading}`,
    keyKnowledgeText,
    "📍 NHỮNG ĐIỂM CẦN LƯU Ý:",
    keyNotesText,
  ];

  const codingNewHomeworkLines: string[] = [];

  if (isFinalSession14) {
    const explicitCustomHw14 =
      params.currentHomeworkBrief !== undefined
        ? String(params.currentHomeworkBrief || "").trim()
        : "";
    if (explicitCustomHw14) {
      const hw14Lines = explicitCustomHw14
        .split(/\r?\n/)
        .map((l) => stripLeadingBulletOnly(l))
        .filter(Boolean)
        .map((l) => `+ ${l}`);
      if (hw14Lines.length > 0) {
        codingNewHomeworkLines.push("📝 DẶN DÒ SAU KHÓA HỌC:", hw14Lines.join("\n"));
        codingPart1Lines.push(...codingNewHomeworkLines);
      }
    }
    codingPart1Lines.push("🎓 TỔNG KẾT KHÓA HỌC:");
    codingPart1Lines.push(
      "- Buổi học số 14 khép lại hành trình khóa học với phần tổng kết và trình bày Sản phẩm cuối khóa của các con."
    );
    if (approvedNextCourseForS14) {
      codingPart1Lines.push(
        `- Định hướng lộ trình tiếp theo: Sau khóa học này, các con có thể tiếp tục phát triển lên ${approvedNextCourseForS14.nextCourseLabel}.`
      );
    }
    codingPart1Lines.push(
      "💖 Giáo viên chân thành cảm ơn Quý Phụ huynh đã luôn đồng hành, tin tưởng và ủng hộ các con trong suốt khóa học!"
    );
  } else {
    const defaultDeniseLines = [
      "+ 10 câu hỏi trắc nghiệm.",
      "+ 2 bài thực hành (làm theo yêu cầu đề bài).",
    ];
    const customHwLines = String(rawHw || "")
      .split(/\r?\n/)
      .map((l) => stripLeadingBulletOnly(l))
      .filter(Boolean);
    const customHwJoined = customHwLines.join("\n");
    const shouldReplaceDenise =
      params.replaceDefaultHomework === true ||
      isExplicitReplacementHomework(customHwJoined);

    codingNewHomeworkLines.push("📝 NHIỆM VỤ KHI VỀ NHÀ:");
    if (shouldReplaceDenise && customHwLines.length > 0) {
      codingNewHomeworkLines.push(customHwLines.map((l) => `+ ${l}`).join("\n"));
    } else if (shouldReplaceDenise && customHwLines.length === 0) {
      codingNewHomeworkLines.push("+ Không giao thêm bài tập về nhà mới.");
    } else {
      codingNewHomeworkLines.push("Làm bài tập về nhà trên Denise bao gồm:");
      const combinedHwLines =
        customHwLines.length > 0
          ? [...defaultDeniseLines, ...customHwLines.map((l) => `+ ${l}`)]
          : defaultDeniseLines;
      codingNewHomeworkLines.push(combinedHwLines.join("\n"));
    }
    if (verifiedStudentBookPages) {
      codingNewHomeworkLines.push(`📖 Sách học viên (Student Book): ${verifiedStudentBookPages}`);
    }

    // Z2a/Z2c/Z2d (v3.9.45): Explicit 3-tier precedence for `⏰ Hạn nộp:`:
    // 1. Explicitly no homework assigned -> ALWAYS omit `⏰ Hạn nộp:` (even if homeworkDeadlineOverride is supplied).
    // 2. Non-empty homeworkDeadlineOverride -> honor explicit override UNLESS custom homework text already contains that exact string.
    // 3. Otherwise -> emit default next-session deadline only when custom homework does not already state an explicit deadline.
    const isNoHomeworkAssigned =
      isExplicitNoHomeworkInstruction(customHwJoined) ||
      (shouldReplaceDenise && customHwLines.length === 0);
    const customHasExplicitDeadline = doesHomeworkTextStateExplicitDeadline(customHwJoined);
    const normalizedDeadlineOverride = String(params.homeworkDeadlineOverride || "")
      .normalize("NFC")
      .replace(/\s+/g, " ")
      .trim();
    if (!isNoHomeworkAssigned) {
      if (normalizedDeadlineOverride) {
        const normalizedCustomLower = customHwJoined
          .normalize("NFC")
          .replace(/\s+/g, " ")
          .toLowerCase();
        const normalizedOverrideLower = normalizedDeadlineOverride.toLowerCase();
        const escapedOverride = normalizedOverrideLower.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const startGuard = /^[\p{L}\p{N}]/u.test(normalizedOverrideLower)
          ? "(?<![\\p{L}\\p{N}/\\-])(?<!\\d\\.)(?<!\\d:)"
          : "";
        const endGuard = /[\p{L}\p{N}]$/u.test(normalizedOverrideLower)
          ? "(?![\\p{L}\\p{N}/\\-])(?!\\.\\d)(?!:\\d)"
          : "";
        const exactOverridePattern = new RegExp(`${startGuard}${escapedOverride}${endGuard}`, "u");
        if (!exactOverridePattern.test(normalizedCustomLower)) {
          codingNewHomeworkLines.push(`⏰ Hạn nộp: ${normalizedDeadlineOverride}`);
        }
      } else if (!customHasExplicitDeadline) {
        const deadlineLine = params.isNextSessionCancelledOrPostponed
          ? "Trước buổi học kế tiếp (theo lịch học bù sẽ thông báo sau)"
          : nextDateDisplayLabel || "Trước buổi học kế tiếp";
        codingNewHomeworkLines.push(`⏰ Hạn nộp: ${deadlineLine}`);
      }
    }
    codingPart1Lines.push(...codingNewHomeworkLines);

    const nextTopicHeading =
      uppercaseTopicPreservingTechnicalTokens(
        String(
          params.nextSessionTopicOverride ||
            (nextSess?.lmsTopic && nextSess.lmsTopic.trim()) ||
            nextSyllabusSess?.topic ||
            safeDbNextTopic ||
            `NỘI DUNG BUỔI ${nextSessionNum}`
        )
      ) || `NỘI DUNG BUỔI ${nextSessionNum}`;

    let nextTimeLine: string;
    if (params.nextSessionTimeOverride) {
      nextTimeLine = params.nextSessionTimeOverride;
    } else if (params.isNextSessionCancelledOrPostponed) {
      nextTimeLine =
        "Buổi học kế tiếp đang được điều chỉnh/tạm hoãn (giáo viên sẽ thông báo lịch học bù cụ thể sau).";
    } else if (nextDateDisplayLabel) {
      nextTimeLine = effectiveNextTimeSlot
        ? `${effectiveNextTimeSlot}, ${nextDateDisplayLabel}`
        : nextDateDisplayLabel;
    } else if (effectiveNextTimeSlot) {
      nextTimeLine = `${effectiveNextTimeSlot} (chưa xác nhận ngày cụ thể)`;
    } else {
      nextTimeLine = "Theo lịch học cố định của lớp (chưa xác nhận ngày cụ thể)";
    }

    codingPart1Lines.push("📌 NỘI DUNG BUỔI HỌC KẾ TIẾP:");
    codingPart1Lines.push(`Thời gian: ${nextTimeLine}`);
    codingPart1Lines.push(`Nội dung bài học: BUỔI ${nextSessionNum}: ${nextTopicHeading}`);
  }

  const rawCombined = [codingPart1Lines.join("\n"), ...section2Blocks, section3Block]
    .filter(Boolean)
    .join("\n");
  return {
    fullText: compactZaloBlankLines(sanitizeZaloPlainText(rawCombined)),
    newHomeworkBlock:
      codingNewHomeworkLines.length > 0
        ? compactZaloBlankLines(sanitizeZaloPlainText(codingNewHomeworkLines.join("\n")))
        : "",
  };
}

/**
 * Xây dựng nội dung Thông báo Zalo Tổng kết Buổi học theo quy chuẩn 3 đoạn v3.9.42:
 * - Trung thực 100% theo dữ liệu thực tế (không bịa lời khen, không đếm UNKNOWN thành hiện diện, không bịa % SPCK, không tạo Buổi 15, không dùng ngày sai lịch).
 * - Loại bỏ Markdown emphasis (`*`/`**`) an toàn nhưng bảo toàn nguyên vẹn `*.sb3`, `*.py`, `a * b`, `x ** 2`, `__init__`, `getElementById` và URL.
 */
export function buildAutoZaloBroadcastText(params: BuildAutoZaloBroadcastParams): string {
  return buildAutoZaloBroadcastParts(params).fullText;
}

/**
 * Xuất trực tiếp khối Bài tập mới & hạn nộp sạch từ nguồn tạo thông báo Part 1 của đúng lớp + buổi
 * (`part2Text = ""` — tuyệt đối 0 khả năng lẫn tên học sinh Phần 2 BTVN cũ).
 */
export function buildAutoZaloNewHomeworkBlock(params: BuildAutoZaloBroadcastParams): string {
  return buildAutoZaloBroadcastParts({
    ...params,
    part2Text: "",
    includeCheckpointSummary: false,
    includeGeneralUpdate: false,
    includeSpckProgress: false,
    includePart3MediaReminder: false,
    includeParentQuestions: false,
    includeNextCourseSuggestion: false,
  }).newHomeworkBlock;
}
