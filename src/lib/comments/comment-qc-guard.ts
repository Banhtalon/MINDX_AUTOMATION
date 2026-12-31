/**
 * MINDX AUTOMATION BOT — ISOMORPHIC SESSION COMMENT QC GUARD (v3.9.42)
 * Pure TypeScript (browser + server safe, ZERO Node-only imports).
 *
 * Provides:
 * 1. `inspectSuspiciousCharacters`: NFC-first suspicious diacritic / replacement / control / token leak scanner
 *    (zero false positives on valid decomposed NFD Vietnamese, URLs, code tokens/filenames, or class student names).
 * 2. `inspectSessionCommentQc`: Non-blocking advisory QC checks for session comments (regular & Checkpoint),
 *    categorizing each warning into `TEXT_FIXABLE | SCORE_SYNC | INFO`.
 * 3. `inspectSessionSummaryQc`: Class-level Session Summary QC check (rendered once next to Summary box).
 * 4. `validateAiQuickFixProposal`: Deterministic verification guard rejecting unsafe AI quick-fix proposals
 *    that drop/alter `+ ` issues or `(X lần)` counts, alter Checkpoint score headers, leak PII/tokens/contacts,
 *    introduce harsh/exaggerated phrasing, or omit any of the 3 mandatory bullets.
 */

import {
  COMPETENCY_AREA_SPECS,
  LEGO_COMPETENCY_AREA_SPECS,
  getCompetencySpecsForClassPure,
  isLegoRoboticsClassCodePure,
  type AnyCompetencyAreaSpec,
  type CompetencyScores,
} from "../checkpoint/competency-specs";
import {
  resolveCheckpointStageForSession,
  stripExistingCheckpointHeaderLine,
  type CheckpointStudentData,
} from "../checkpoint/checkpoint-competency";
import { escapeRegExp } from "../ai/pii-anonymizer";
import { stripVietnameseDiacritics } from "../utils/vietnamese-match";

export type QcWarningCategory = "TEXT_FIXABLE" | "SCORE_SYNC" | "INFO";
export type QcWarningSeverity = "warning" | "info";

export type QcWarningCode =
  | "SUSPICIOUS_CHARACTERS"
  | "ANONYMIZATION_TOKEN_LEAK"
  | "MISSING_BULLET_STRUCTURE"
  | "COMMENT_TOO_BRIEF"
  | "NEGATIVE_TONE"
  | "CHECKPOINT_STAR_CONTRADICTION"
  | "CHECKPOINT_LOW_STAR_UNMENTIONED"
  | "CHECKPOINT_SCORE_MISSING"
  | "SUMMARY_EMPTY"
  | "SUMMARY_TOO_SHORT"
  | "SUMMARY_SUSPICIOUS_CHARS";

export interface QcWarning {
  code: QcWarningCode;
  category: QcWarningCategory;
  severity: QcWarningSeverity;
  label: string;
  message: string;
  details?: string[];
  competencyKey?: keyof CompetencyScores;
}

export interface SuspiciousCharacterInspection {
  hasSuspiciousChars: boolean;
  hasLeakedTokens: boolean;
  label: string;
  suspiciousTokens: string[];
  leakedTokens: string[];
  hasReplacementChar: boolean;
  hasControlChar: boolean;
}

export type CheckpointDataWithOptionalSources = CheckpointStudentData & {
  competencySourceByKey?: Partial<Record<keyof CompetencyScores, string>>;
  competencySource?: string;
};

export interface InspectSessionCommentQcParams {
  commentText: string;
  attendanceStatus?: string | null;
  isActive?: boolean | number | null;
  sessionNumber?: number | null;
  classCode?: string | null;
  isCheckpointSession?: boolean;
  checkpointSessions?: number[];
  checkpointData?: CheckpointDataWithOptionalSources | null;
  allowedNames?: string[];
}

export interface SessionCommentQcResult {
  skipped: boolean;
  skipReason?: "INACTIVE" | "ABSENT_REGULAR" | "ABSENT_CHECKPOINT_EMPTY" | "SESSION_14";
  warnings: QcWarning[];
  hasTextFixableIssue: boolean;
  hasScoreSyncIssue: boolean;
  suspiciousInspection: SuspiciousCharacterInspection;
}

export interface SessionSummaryQcResult {
  warnings: QcWarning[];
  hasWarning: boolean;
  visibleLength: number;
  suspiciousInspection: SuspiciousCharacterInspection;
}

export interface ParsedThreeBulletComment {
  checkpointHeaderLine: string;
  hasStrengthsHeader: boolean;
  hasImprovementsHeader: boolean;
  hasActionPlanHeader: boolean;
  strengths: string;
  improvements: string;
  actionPlan: string;
  missingSections: string[];
  hasAllThreeBullets: boolean;
}

export interface ExtractedPlusIssueLine {
  rawLine: string;
  bodyText: string;
  plainLabel: string;
  count: number | null;
  categoryId: string | null;
}

export interface ValidateAiQuickFixProposalParams {
  originalText: string;
  proposedText: string;
  lockedIssues?: string[];
  expectedCheckpointHeader?: string | null;
  targetFullName?: string;
  peerStudentNames?: string[];
  allClassStudentNames?: string[];
  allowedNames?: string[];
}

export interface ValidateAiQuickFixProposalResult {
  valid: boolean;
  reasons: string[];
  codes: string[];
}

export const SUSPICIOUS_CHAR_LABEL = "Nghi vấn ký tự lạ/chính tả";

// Exact precomposed Vietnamese (134 accented letters) + ASCII A-Z/a-z allowlist in NFC.
const STANDARD_VI_ASCII_LETTER_RE =
  /^[A-Za-zÀÁÂÃÈÉÊÌÍÒÓÔÕÙÚÝàáâãèéêìíòóôõùúýĂăĐđĨĩŨũƠơƯư\u1EA0-\u1EF9]$/;

// Combining diacritical marks that should never remain uncomposed after NFC on standard Vietnamese.
// Explicitly excludes emoji variation selectors (\uFE0E, \uFE0F) and keycap (\u20E3).
const DANGLING_COMBINING_MARK_RE =
  /[\u0300-\u036f\u1AB0-\u1AFF\u1DC0-\u1DFF\uFE20-\uFE2F]/;

// Control characters (excluding \t, \n, \r).
const CONTROL_CHAR_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/;

const ANONYMIZATION_TOKEN_RE =
  /\b(?:STUDENT_(?:\d{1,3}|PEER)|PEER_STUDENT|\[REDACTED_(?:EMAIL|PHONE|SANDBOX_TAG)\])\b/gi;

const EMAIL_RE = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g;

// Matches Vietnamese phone numbers: 0\d{8,10}, +84\d{8,10}, or grouped digits like 0912 345 678 / 0912-345-678.
// Carefully avoids dates like 17/12/2026 or 2026-12-17 and scores like 4.5/5.0.
const PHONE_CANDIDATE_RE =
  /(?<![\p{L}\p{N}_/-])(?:\(\+?84\)|\+?84|\(0\d{1,3}\)|0)(?:[\s.\-()]?\d){7,11}(?![\p{L}\p{N}_/-])/gu;

const CHECKPOINT_HEADER_LINE_RE = /^\s*(📊\s*(?:\*\*)?Kết quả Checkpoint[^\n]*)/im;

const HARSH_NEGATIVE_TONE_RULES: ReadonlyArray<{ pattern: RegExp; label: string }> = [
  { pattern: /chưa\s+tốt\s*,\s*cần\s+chấn\s+chỉnh\s+ngay/i, label: "chưa tốt, cần chấn chỉnh ngay" },
  { pattern: /cần\s+chấn\s+chỉnh\s+ngay/i, label: "cần chấn chỉnh ngay" },
  { pattern: /ý\s+thức\s+kỷ\s+luật(?:\s+và\s+sự\s+chuẩn\s+bị\s+bài)?(?:\s+của\s+con)?\s+(?:chưa\s+tốt|rất\s+kém|kém)/i, label: "ý thức kỷ luật chưa tốt/kém" },
  { pattern: /thường\s+xuyên\s+vi\s+phạm/i, label: "thường xuyên vi phạm" },
  { pattern: /luôn\s+luôn\s+vi\s+phạm/i, label: "luôn luôn vi phạm" },
  { pattern: /liên\s+tục\s+vi\s+phạm/i, label: "liên tục vi phạm" },
  { pattern: /\bcá\s+biệt\b/i, label: "cá biệt" },
  { pattern: /\byếu\s+kém\b/i, label: "yếu kém" },
  { pattern: /\bkém\s+cỏi\b/i, label: "kém cỏi" },
  { pattern: /\blười\s+biếng\b/i, label: "lười biếng" },
  { pattern: /\bvô\s+kỷ\s+luật\b/i, label: "vô kỷ luật" },
];

const QUICK_FIX_FORBIDDEN_PHRASES: ReadonlyArray<{ pattern: RegExp; label: string }> = [
  { pattern: /thường\s+xuyên\s+vi\s+phạm/i, label: "thường xuyên vi phạm" },
  { pattern: /luôn\s+luôn\s+vi\s+phạm/i, label: "luôn luôn vi phạm" },
  { pattern: /liên\s+tục\s+vi\s+phạm/i, label: "liên tục vi phạm" },
  { pattern: /\bcá\s+biệt\b/i, label: "cá biệt" },
  { pattern: /\byếu\s+kém\b/i, label: "yếu kém" },
  { pattern: /\bkém\s+cỏi\b/i, label: "kém cỏi" },
  { pattern: /\blười\s+biếng\b/i, label: "lười biếng" },
  { pattern: /\bvô\s+kỷ\s+luật\b/i, label: "vô kỷ luật" },
  { pattern: /chưa\s+tốt\s*,\s*cần\s+chấn\s+chỉnh\s+ngay/i, label: "chưa tốt, cần chấn chỉnh ngay" },
  { pattern: /cần\s+chấn\s+chỉnh\s+ngay/i, label: "cần chấn chỉnh ngay" },
];

interface IssueCategoryRule {
  id: string;
  matchRegex: RegExp;
}

const QC_ISSUE_CATEGORY_RULES: readonly IssueCategoryRule[] = [
  {
    id: "di_muon",
    matchRegex:
      /(?:(?:đi(?:\s+học)?|đến(?:\s+lớp)?|vào(?:\s+lớp)?)\s+(?:hơi\s+|khá\s+|bị\s+|còn\s+)?(?:muộn|trễ)|trễ\s*giờ|muộn\s*giờ)/i,
  },
  {
    id: "chua_btvn",
    matchRegex: /(?:btvn|bài\s*tập\s*về\s*nhà|chưa\s*(?:hoàn\s*thành|làm)\s*bài\s*tập)/i,
  },
  { id: "noi_chuyen", matchRegex: /(?:nói\s*chuyện|trò\s*chuyện\s*riêng|trao\s*đổi\s*riêng|làm\s*ồn)/i },
  {
    id: "khong_chu_y",
    matchRegex:
      /(?:mất\s*tập\s*trung|không\s*chú\s*ý|thiếu\s*tập\s*trung|cần\s*nhắc\s*tập\s*trung|xao\s*nhãng|phân\s*tâm)/i,
  },
  { id: "viec_rieng", matchRegex: /(?:làm\s*việc\s*riêng|việc\s*riêng|chơi\s*(?:game|riêng))/i },
  { id: "roi_cho", matchRegex: /(?:rời\s*(?:khỏi\s*)?chỗ|đi\s*lại)/i },
  {
    id: "tiep_thu_cham",
    matchRegex:
      /(?:tiếp\s*thu\s*chậm|nắm\s*bài\s*chậm|lắp\s*ráp\s*cần\s*hỗ\s*trợ|lắp\s*ráp\s*còn\s*chậm|theo\s*kịp\s*tiến\s*độ)/i,
  },
  {
    id: "thao_tac_cham",
    matchRegex:
      /(?:thao\s*tác.*chậm|cú\s*pháp.*chậm|lập\s*trình\s*cần\s*hỗ\s*trợ|cần\s*rèn.*tỉ\s*mỉ|lúng\s*túng)/i,
  },
  {
    id: "toc_do_thai_do",
    matchRegex:
      /(?:chưa\s*nghiêm\s*túc|thiếu\s*nghiêm\s*túc|chưa\s*chủ\s*động|thái\s*độ\s*thực\s*hành|lười|trì\s*hoãn)/i,
  },
];

// Core phrases for detecting direct contradiction on 4–5★ ratings (strict, low false-positive)
const COMPETENCY_STRICT_PHRASES: Record<keyof CompetencyScores, readonly string[]> = {
  knowledgeInClass: [
    "kien thuc tai lop",
    "kien thuc da duoc hoc",
    "kien thuc co ban",
    "kien thuc nen tang",
    "kien thuc trong tam",
  ],
  knowledgeSelfStudy: ["kien thuc tu hoc", "kha nang tu hoc", "ky nang tu hoc", "tu hoc"],
  skillCommunication: [
    "ky nang giao tiep",
    "giao tiep hop tac",
    "giao tiep",
    "hop tac nhom",
    "lam viec nhom",
  ],
  skillComputerUse: [
    "ky nang su dung may tinh",
    "su dung may tinh",
    "su dung cong nghe",
    "thao tac may tinh",
  ],
  skillProblemSolving: ["ky nang giai quyet van de", "giai quyet van de", "tu duy giai quyet van de"],
  skillCreativity: [
    "tu duy sang tao",
    "sang tao mo hinh",
    "kha nang sang tao",
    "tinh sang tao",
    "sang tao",
  ],
  skillComputational: [
    "tu duy may tinh",
    "tu duy thuat toan",
    "tu duy lap trinh",
    "thao tac lenh",
  ],
  attitudeHomework: [
    "thai do luyen tap ve nha",
    "luyen tap ve nha",
    "bai tap ve nha",
    "btvn",
  ],
  attitudeInClass: [
    "thai do hoc tap tren lop",
    "thai do hoc tap",
    "thai do tren lop",
    "y thuc hoc tap",
  ],
};

// Broader topic phrases for detecting whether a 1–2★ competency was mentioned in Improvements / ActionPlan
const COMPETENCY_MENTION_PHRASES: Record<keyof CompetencyScores, readonly string[]> = {
  knowledgeInClass: [
    "kien thuc",
    "ly thuyet",
    "bai hoc",
    "nam bai",
    "on tap lai",
    "cung co nen tang",
    "khai niem",
  ],
  knowledgeSelfStudy: [
    "tu hoc",
    "tu nghien cuu",
    "tu tim hieu",
    "tu on",
    "chu dong tim hieu",
    "tu luyen",
  ],
  skillCommunication: [
    "giao tiep",
    "hop tac",
    "lam viec nhom",
    "phoi hop",
    "trao doi",
    "trinh bay",
    "dat cau hoi",
    "chia se",
  ],
  skillComputerUse: [
    "may tinh",
    "cong nghe",
    "thao tac",
    "ban phim",
    "go phim",
    "chuot",
    "cong cu",
    "phan mem",
  ],
  skillProblemSolving: [
    "giai quyet van de",
    "sua loi",
    "tim loi",
    "debug",
    "xu ly loi",
    "go roi",
    "phan tich loi",
    "xu ly tinh huong",
  ],
  skillCreativity: [
    "sang tao",
    "y tuong",
    "cai tien",
    "mo hinh",
    "mo rong",
    "tu thiet ke",
    "bien tau",
  ],
  skillComputational: [
    "tu duy may tinh",
    "thuat toan",
    "logic",
    "lap trinh",
    "lenh",
    "cu phap",
    "quy trinh",
    "cau truc",
    "viet code",
  ],
  attitudeHomework: [
    "btvn",
    "bai tap ve nha",
    "luyen tap ve nha",
    "ve nha",
    "tai nha",
    "o nha",
    "hoan thanh bai tap",
  ],
  attitudeInClass: [
    "thai do",
    "tap trung",
    "chu y",
    "nghe giang",
    "ky luat",
    "nghiem tuc",
    "noi chuyen",
    "viec rieng",
    "di hoc muon",
    "tren lop",
  ],
};

// Explicit weakness predicates for 4–5★ contradiction check (NEVER matches enrichment like "có thể thử thêm")
const WEAKNESS_PREDICATE_BEFORE_RE =
  /(?:^|[\s,:(])(?:con\s+yeu|yeu\s+(?:ve|o|trong)?|con\s+kem|kem\s+(?:ve|o)?|thieu(?:\s+hut)?|chua\s+co|can\s+khac\s+phuc|han\s+che\s+(?:ve|o)|con\s+han\s+che(?:\s+(?:ve|o))?|chua\s+vung(?:\s+(?:ve|o))?|chua\s+tot(?:\s+(?:ve|o))?|con\s+lung\s+tung(?:\s+(?:ve|o))?|gap\s+kho\s+khan\s+(?:ve|o))\s*(?:phan\s+|mat\s+|ve\s+|o\s+)?$/i;

const WEAKNESS_PREDICATE_AFTER_RE =
  /^\s*(?:cua\s+con\s+)?(?:hien\s+)?(?:con\s+yeu|rat\s+yeu|yeu\b|con\s+kem|kem\b|con\s+han\s+che|han\s+che\b|chua\s+tot\b|chua\s+dat\b|chua\s+vung\b|can\s+khac\s+phuc\b|rat\s+thap\b|thieu\s+on\s+dinh\b)/i;

const NEGATED_WEAKNESS_RE =
  /(?:khong\s+(?:he\s+)?(?:yeu|kem|thieu|han\s+che)|khong\s+con\s+(?:yeu|kem|lung\s+tung))\s*$/i;

const ENRICHMENT_CLAUSE_RE =
  /\b(?:co\s+the\s+thu\s+them|thu\s+them\s+mot\s+cach|thu\s+suc\s+them|mo\s+rong\s+them|phat\s+trien\s+them|nang\s+cao\s+them|toi\s+uu\s+hon|khuyen\s+khich\s+con\s+thu|phat\s+huy\s+them)\b/i;

const VIET_COMMON_CAPITALIZED_WORDS = new Set<string>([
  "con",
  "thầy",
  "cô",
  "điểm",
  "lời",
  "buổi",
  "bài",
  "lớp",
  "nhờ",
  "ba",
  "mẹ",
  "gia",
  "đình",
  "hôm",
  "nay",
  "khi",
  "trong",
  "cần",
  "nên",
  "bên",
  "cạnh",
  "để",
  "với",
  "tuy",
  "nhiên",
  "nhưng",
  "ngoài",
  "sau",
  "trước",
  "chúc",
  "mừng",
  "huy",
  "hiệu",
  "top",
  "kết",
  "quả",
  "checkpoint",
  "lý",
  "thuyết",
  "thực",
  "hành",
  "năng",
  "lực",
  "chưa",
  "đạt",
  "tốt",
  "khá",
  "giỏi",
  "trung",
  "bình",
  "đi",
  "học",
  "muộn",
  "nói",
  "chuyện",
  "mất",
  "tập",
  "làm",
  "việc",
  "riêng",
  "tự",
  "ý",
  "rời",
  "chỗ",
  "ngồi",
  "hoàn",
  "thành",
  "btvn",
]);

function stripVietnameseForMatch(raw: string): string {
  return stripVietnameseDiacritics(String(raw || ""))
    .replace(/\s+/g, " ")
    .trim();
}

function stripMarkdownBold(raw: string): string {
  return String(raw || "").replace(/\*\*([^*\n]+)\*\*/g, "$1").replace(/__([^_\n]+)__/g, "$1");
}

function cleanSpecLabel(labelVi: string): string {
  return String(labelVi || "")
    .replace(/^\[(?:ROB-)?ĐNL\]\s*/i, "")
    .replace(/\.ROB\.ĐNL\d+$/i, "")
    .trim();
}

function isValidStarInteger(val: unknown): val is number {
  return typeof val === "number" && Number.isInteger(val) && val >= 1 && val <= 5;
}

function extractPhoneMatches(text: string): string[] {
  const nfc = String(text || "").normalize("NFC");
  const found: string[] = [];
  const re = new RegExp(PHONE_CANDIDATE_RE.source, PHONE_CANDIDATE_RE.flags);
  let m: RegExpExecArray | null;
  while ((m = re.exec(nfc)) !== null) {
    const raw = m[0].trim();
    if (/^\d{2}[./-]\d{2}[./-](?:19|20)\d{2}$/.test(raw)) continue;
    if (/^(?:19|20)\d{2}[./-]\d{2}[./-]\d{2}$/.test(raw)) continue;
    const digits = raw.replace(/\D/g, "");
    const starts84 = digits.startsWith("84");
    const starts0 = digits.startsWith("0");
    if (starts84 && digits.length >= 10 && digits.length <= 12) {
      found.push(raw);
    } else if (starts0 && digits.length >= 9 && digits.length <= 11) {
      found.push(raw);
    }
  }
  return Array.from(new Set(found));
}

function maskIgnoredSpansForCharScan(nfcText: string, allowedNames?: string[]): string {
  let working = nfcText;

  // Mask fenced & inline code spans
  working = working.replace(/```[\s\S]*?```/g, " ");
  working = working.replace(/`[^`\n]+`/g, " ");

  // Mask URLs
  working = working.replace(/https?:\/\/[^\s<>()]+/gi, " ");
  working = working.replace(/\bwww\.[^\s<>()]+/gi, " ");

  // Mask filenames & glob patterns (*.sb3, main.py, app.tsx, slide.pptx, etc.)
  working = working.replace(
    /(?:\*|\b[\w\-]+)\.(?:sb3|py|ipynb|js|ts|tsx|jsx|html|css|scss|json|xml|md|txt|csv|sql|db|cpp|c|h|hpp|java|cs|rb|go|rs|php|gml|yy|yyp|zip|rar|7z|pdf|pptx?|docx?|xlsx?|png|jpe?g|gif|svg|webp|mp4|mov|webm|wav|mp3|ev3|llsp3?|iqblocks|vexblocks)\b/gi,
    " "
  );

  // Mask technical / code tokens (C++, C#, PyQt6, getElementById, __init__, HTML, JSON, CSS)
  working = working.replace(/\b(?:C\+\+|C#|F#|PyQt\d*|HTML5?|CSS3?|JSON|SQL|API|DOM|GUI|CLI|IDE)\b/g, " ");
  working = working.replace(/\b__[A-Za-z0-9_]+__\b/g, " ");
  working = working.replace(/\b[A-Za-z_][A-Za-z0-9]*_[A-Za-z0-9_]+\b/g, " ");
  working = working.replace(/\b[a-z]+[A-Z][A-Za-z0-9]*\b/g, " ");
  working = working.replace(/\b[A-Z][a-z]+[A-Z][A-Za-z0-9]*\b/g, " ");

  // Mask allowed class student names (NFC, longest first, case-insensitive)
  if (Array.isArray(allowedNames) && allowedNames.length > 0) {
    const namePhrases = new Set<string>();
    for (const rawName of allowedNames) {
      const cleaned = String(rawName || "").normalize("NFC").trim().replace(/\s+/g, " ");
      if (cleaned.length < 2) continue;
      namePhrases.add(cleaned);
      // Also allow individual foreign-script tokens from an allowed student name (e.g. "Zoë" from "Zoë Müller")
      for (const word of cleaned.split(/\s+/)) {
        if (
          word.length >= 2 &&
          Array.from(word).some((ch) => /\p{L}/u.test(ch) && !STANDARD_VI_ASCII_LETTER_RE.test(ch))
        ) {
          namePhrases.add(word);
        }
      }
    }
    const cleanedNames = Array.from(namePhrases).sort((a, b) => b.length - a.length);

    for (const name of cleanedNames) {
      const re = new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(name)}(?![\\p{L}\\p{N}])`, "giu");
      working = working.replace(re, " ");
    }
  }

  return working;
}

/**
 * Inspects text for suspicious non-Vietnamese Latin diacritics, replacement chars (\uFFFD),
 * control characters, and leaked anonymization tokens (`STUDENT_01`, `STUDENT_PEER`).
 * Normalizes NFC FIRST so valid decomposed Vietnamese (`NFD`) never causes false positives (`Q05`).
 */
export function inspectSuspiciousCharacters(
  text: string,
  options?: { allowedNames?: string[] }
): SuspiciousCharacterInspection {
  const nfcText = String(text || "").normalize("NFC");
  if (!nfcText.trim()) {
    return {
      hasSuspiciousChars: false,
      hasLeakedTokens: false,
      label: SUSPICIOUS_CHAR_LABEL,
      suspiciousTokens: [],
      leakedTokens: [],
      hasReplacementChar: false,
      hasControlChar: false,
    };
  }

  const leakedTokens = Array.from(
    new Set(
      (nfcText.match(ANONYMIZATION_TOKEN_RE) || []).map((t) => t.trim())
    )
  );
  const hasReplacementChar = nfcText.includes("\uFFFD");
  const hasControlChar = CONTROL_CHAR_RE.test(nfcText);

  const masked = maskIgnoredSpansForCharScan(nfcText, options?.allowedNames);
  const suspiciousTokensSet = new Set<string>();

  // Scan word-like chunks so we report the exact garbled token (e.g. "Đićn")
  const tokens = masked.split(/[\s,.;:!?()[\]{}"'“”‘’/\\|<>+=*~`]+/).filter(Boolean);
  for (const token of tokens) {
    const chars = Array.from(token);
    let tokenFlagged = false;
    for (const ch of chars) {
      if (ch === "\uFFFD" || CONTROL_CHAR_RE.test(ch)) {
        tokenFlagged = true;
        break;
      }
      if (DANGLING_COMBINING_MARK_RE.test(ch)) {
        tokenFlagged = true;
        break;
      }
      if (/\p{L}/u.test(ch) && !STANDARD_VI_ASCII_LETTER_RE.test(ch)) {
        tokenFlagged = true;
        break;
      }
    }
    if (tokenFlagged) {
      suspiciousTokensSet.add(token);
    }
  }

  const suspiciousTokens = Array.from(suspiciousTokensSet);
  const hasSuspiciousChars =
    suspiciousTokens.length > 0 || hasReplacementChar || hasControlChar;

  return {
    hasSuspiciousChars,
    hasLeakedTokens: leakedTokens.length > 0,
    label: SUSPICIOUS_CHAR_LABEL,
    suspiciousTokens,
    leakedTokens,
    hasReplacementChar,
    hasControlChar,
  };
}

/**
 * Extracts the Checkpoint score header line (`📊 **Kết quả Checkpoint ...**`) if present at start of text.
 */
export function extractCheckpointHeaderLine(commentText: string): string {
  const nfc = String(commentText || "").normalize("NFC");
  const m = nfc.match(CHECKPOINT_HEADER_LINE_RE);
  return m ? m[1].trim() : "";
}

/**
 * Parses a MindX 3-bullet session comment into structured parts.
 */
export function parseThreeBulletComment(commentText: string): ParsedThreeBulletComment {
  const nfc = String(commentText || "").normalize("NFC").replace(/\r\n/g, "\n");
  const checkpointHeaderLine = extractCheckpointHeaderLine(nfc);
  const bodyOnly = stripExistingCheckpointHeaderLine(nfc).trim();

  let hasStrengthsHeader = false;
  let hasImprovementsHeader = false;
  let hasActionPlanHeader = false;
  const strengthsLines: string[] = [];
  const improvementsLines: string[] = [];
  const actionPlanLines: string[] = [];

  type SectionKey = "none" | "strengths" | "improvements" | "actionPlan";
  let current: SectionKey = "none";

  const strengthsRe =
    /^\s*(?:[-•*]\s*)?(?:\*\*)?Điểm mạnh(?: của học viên)?\s*:(?:\*\*)?\s*(.*)$/i;
  const improvementsRe =
    /^\s*(?:[-•*]\s*)?(?:\*\*)?Điểm cần cải thiện\s*:(?:\*\*)?\s*(.*)$/i;
  const actionPlanRe =
    /^\s*(?:[-•*]\s*)?(?:\*\*)?(?:Lời khuyên|Hướng rèn luyện)\s*:(?:\*\*)?\s*(.*)$/i;

  for (const rawLine of bodyOnly.split("\n")) {
    const trimmed = rawLine.trim();
    const sMatch = trimmed.match(strengthsRe);
    if (sMatch) {
      hasStrengthsHeader = true;
      current = "strengths";
      if (sMatch[1].trim()) strengthsLines.push(sMatch[1].trim());
      continue;
    }
    const iMatch = trimmed.match(improvementsRe);
    if (iMatch) {
      hasImprovementsHeader = true;
      current = "improvements";
      if (iMatch[1].trim()) improvementsLines.push(iMatch[1].trim());
      continue;
    }
    const aMatch = trimmed.match(actionPlanRe);
    if (aMatch) {
      hasActionPlanHeader = true;
      current = "actionPlan";
      if (aMatch[1].trim()) actionPlanLines.push(aMatch[1].trim());
      continue;
    }

    if (current === "strengths") {
      if (trimmed) strengthsLines.push(rawLine.trimEnd());
    } else if (current === "improvements") {
      if (trimmed) improvementsLines.push(rawLine.trimEnd());
    } else if (current === "actionPlan") {
      if (trimmed) actionPlanLines.push(rawLine.trimEnd());
    }
  }

  const strengths = strengthsLines.join("\n").trim();
  const improvements = improvementsLines.join("\n").trim();
  const actionPlan = actionPlanLines.join("\n").trim();

  const missingSections: string[] = [];
  if (!hasStrengthsHeader || !strengths) missingSections.push("Điểm mạnh của học viên");
  if (!hasImprovementsHeader || !improvements) missingSections.push("Điểm cần cải thiện");
  if (!hasActionPlanHeader || !actionPlan) missingSections.push("Lời khuyên");

  return {
    checkpointHeaderLine,
    hasStrengthsHeader,
    hasImprovementsHeader,
    hasActionPlanHeader,
    strengths,
    improvements,
    actionPlan,
    missingSections,
    hasAllThreeBullets: missingSections.length === 0,
  };
}

function classifyIssueCategory(text: string): string | null {
  for (const rule of QC_ISSUE_CATEGORY_RULES) {
    if (rule.matchRegex.test(text)) return rule.id;
  }
  return null;
}

function classifyAllIssueCategories(text: string): string[] {
  const ids: string[] = [];
  for (const rule of QC_ISSUE_CATEGORY_RULES) {
    if (rule.matchRegex.test(text)) {
      ids.push(rule.id);
    }
  }
  return ids;
}

const VI_SINGLE_NUMBER_WORDS: Readonly<Record<string, number>> = {
  một: 1,
  mốt: 1,
  hai: 2,
  ba: 3,
  bốn: 4,
  tư: 4,
  năm: 5,
  lăm: 5,
  sáu: 6,
  bảy: 7,
  bẩy: 7,
  tám: 8,
  chín: 9,
  mười: 10,
};

const VI_TENS_WORD_RE_PART =
  "(?:hai|ba|bốn|năm|sáu|bảy|bẩy|tám|chín)\\s+mươi(?:\\s+(?:mốt|một|hai|ba|tư|bốn|lăm|năm|sáu|bảy|bẩy|tám|chín))?";
const VI_TEENS_WORD_RE_PART =
  "mười\\s+(?:một|hai|ba|tư|bốn|lăm|năm|sáu|bảy|bẩy|tám|chín)";
const VI_UNITS_WORD_RE_PART = "(?:mười|một|hai|ba|bốn|năm|sáu|bảy|bẩy|tám|chín)";
const VI_WORD_COUNT_RE_PART = `(?:${VI_TENS_WORD_RE_PART}|${VI_TEENS_WORD_RE_PART}|${VI_UNITS_WORD_RE_PART})`;
const VI_COUNT_UNIT_RE_PART = "(?:lần|lượt)";

const VI_COUNT_UNIT_MATCH_RE = new RegExp(
  [
    // 1. Parenthesized count + unit: `(2 lần)`, `(2 lượt)`, `(**2** lượt)`, `(hai lần)`, `(mười hai lượt)`
    `\\(\\s*(?:\\*\\*|__)?(\\d+|${VI_WORD_COUNT_RE_PART})(?:\\*\\*|__)?\\s*(${VI_COUNT_UNIT_RE_PART})(?:\\*\\*|__)?\\s*\\)`,
    // 2. Parenthesized count immediately followed by unit: `(2) lần`, `(2) lượt`, `(hai) lần`
    `\\(\\s*(?:\\*\\*|__)?(\\d+|${VI_WORD_COUNT_RE_PART})(?:\\*\\*|__)?\\s*\\)\\s*(?:\\*\\*|__)?(${VI_COUNT_UNIT_RE_PART})(?:\\*\\*|__)?(?![\\p{L}\\p{N}])`,
    // 3. Plain/bold digit + unit: `2 lần`, `2lần`, `**2** lượt`, `**2 lần**`
    `(?<![\\p{L}\\p{N}.,])(?:\\*\\*|__)?(\\d+)(?:\\*\\*|__)?\\s*(?:\\*\\*|__)?(${VI_COUNT_UNIT_RE_PART})(?:\\*\\*|__)?(?![\\p{L}\\p{N}])`,
    // 4. Plain/bold Vietnamese word-number (longest-first compound before unit) + unit: `mười hai lần`, `hai lần`, `**hai** lượt`
    `(?<![\\p{L}\\p{N}.,])(?:\\*\\*|__)?(${VI_WORD_COUNT_RE_PART})(?:\\*\\*|__)?\\s+(?:\\*\\*|__)?(${VI_COUNT_UNIT_RE_PART})(?:\\*\\*|__)?(?![\\p{L}\\p{N}])`,
  ].join("|"),
  "giu"
);

const MEMORY_HOME_PRACTICE_FREQ_RE =
  /^\s*(?:\/\s*(?:tuần|ngày|tháng)|mỗi\s+(?:tuần|ngày|tháng)|trong\s+(?:tuần|ngày|tháng)|(?:một|1)\s+(?:tuần|ngày|tháng))/i;

const VI_WEEKDAY_PREFIX_RE = /(?<![\p{L}\p{N}])thứ\s+$/iu;
const VI_LAN_NUA_SUFFIX_RE = /^\s*nữa(?![\p{L}\p{N}])/iu;

export interface VietnameseCountMatch {
  n: number;
  unit: "lần" | "lượt";
  start: number;
  end: number;
  raw: string;
}

/**
 * Shared deterministic parser for Vietnamese count tokens (digits or Vietnamese number words 1..99,
 * including compounds like `mười hai` -> 12, `hai mươi mốt` -> 21, and optional markdown/parens).
 */
export function parseVietnameseCountToken(rawToken: string): number | null {
  const cleaned = String(rawToken || "")
    .normalize("NFC")
    .replace(/[*_`()]/g, " ")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
  if (!cleaned) return null;

  if (/^\d+$/.test(cleaned)) {
    const n = Number(cleaned);
    return Number.isSafeInteger(n) && n >= 1 ? n : null;
  }

  const words = cleaned.split(" ");
  if (words.length === 1) {
    if (words[0] === "mốt" || words[0] === "tư" || words[0] === "lăm") return null;
    const val = VI_SINGLE_NUMBER_WORDS[words[0]];
    return val !== undefined ? val : null;
  }

  if (words.length === 2 && words[0] === "mười") {
    const unitWord = words[1];
    if (unitWord === "mốt" || unitWord === "mười") return null;
    const unit = VI_SINGLE_NUMBER_WORDS[unitWord];
    return unit !== undefined && unit >= 1 && unit <= 9 ? 10 + unit : null;
  }

  if (words.length === 2 && words[1] === "mươi") {
    const tensWord = words[0];
    if (
      tensWord === "một" ||
      tensWord === "mốt" ||
      tensWord === "tư" ||
      tensWord === "lăm" ||
      tensWord === "mười"
    ) {
      return null;
    }
    const tens = VI_SINGLE_NUMBER_WORDS[tensWord];
    return tens !== undefined && tens >= 2 && tens <= 9 ? tens * 10 : null;
  }

  if (words.length === 3 && words[1] === "mươi") {
    const tensWord = words[0];
    const unitWord = words[2];
    if (
      tensWord === "một" ||
      tensWord === "mốt" ||
      tensWord === "tư" ||
      tensWord === "lăm" ||
      tensWord === "mười" ||
      unitWord === "mười"
    ) {
      return null;
    }
    const tens = VI_SINGLE_NUMBER_WORDS[tensWord];
    const unit = VI_SINGLE_NUMBER_WORDS[unitWord];
    return tens !== undefined && tens >= 2 && tens <= 9 && unit !== undefined && unit >= 1 && unit <= 9
      ? tens * 10 + unit
      : null;
  }

  return null;
}

export function extractVietnameseCountMatches(
  text: string,
  options?: { skipHomePracticeFreq?: boolean; skipLanNua?: boolean }
): VietnameseCountMatch[] {
  const nfc = String(text || "").normalize("NFC");
  if (!nfc.trim()) return [];
  const matches: VietnameseCountMatch[] = [];
  const re = new RegExp(VI_COUNT_UNIT_MATCH_RE.source, VI_COUNT_UNIT_MATCH_RE.flags);
  let m: RegExpExecArray | null;
  while ((m = re.exec(nfc)) !== null) {
    const rawNumToken = m[1] ?? m[3] ?? m[5] ?? m[7];
    const rawUnit = String(m[2] ?? m[4] ?? m[6] ?? m[8] ?? "lần").toLowerCase();
    if (!rawNumToken) continue;

    // Avoid misreading weekday phrases like "thứ hai lần đầu..." as a fault count
    if (!/^\d+$/.test(rawNumToken.trim())) {
      const beforeSlice = nfc.slice(Math.max(0, m.index - 12), m.index);
      if (VI_WEEKDAY_PREFIX_RE.test(beforeSlice)) continue;
    }

    const n = parseVietnameseCountToken(rawNumToken);
    if (n === null) continue;

    const unit: "lần" | "lượt" = rawUnit === "lượt" ? "lượt" : "lần";
    const end = m.index + m[0].length;
    const afterSlice = nfc.slice(end, end + 32);
    if (options?.skipHomePracticeFreq && MEMORY_HOME_PRACTICE_FREQ_RE.test(afterSlice)) {
      continue;
    }
    if (options?.skipLanNua && unit === "lần" && VI_LAN_NUA_SUFFIX_RE.test(afterSlice)) {
      continue;
    }
    matches.push({ n, unit, start: m.index, end, raw: m[0] });
  }
  return matches;
}

function parseIssueCount(text: string): number | null {
  const first = extractVietnameseCountMatches(stripMarkdownBold(text), {
    skipHomePracticeFreq: true,
    skipLanNua: true,
  })[0];
  return first ? first.n : null;
}

export function extractAllIssueCounts(text: string): number[] {
  return extractVietnameseCountMatches(stripMarkdownBold(text), {
    skipHomePracticeFreq: true,
    skipLanNua: true,
  }).map((m) => m.n);
}

const LEGACY_VERBATIM_QUICK_TAG_HEADING_RE =
  /^(?:[^\p{L}\p{N}]+\s*)?(?:thao\s*tác\s*\/\s*cú\s*pháp\s+còn\s+chậm|tiếp\s+thu\s+chậm|lắp\s+ráp\s+cần\s+hỗ\s+trợ|lập\s+trình\s+cần\s+hỗ\s+trợ|cần\s+nhắc\s+tập\s+trung|lắp\s+ráp\s+còn\s+chậm\s*\/\s*nhầm\s+chốt|lập\s+trình\s*\/\s*đấu\s+mạch\s+còn\s+lúng\s+túng|cần\s+kèm\s+thêm)(?:\s*(?:[:–—-]|$|\.)|\s+ảnh\s+hưởng\s+trực\s+tiếp\s+đến\s+tiến\s+độ\s+học\s+tập)/iu;

const LEGACY_VERBATIM_DISTRACTION_TAG_HEADING_RE =
  /^(?:[\p{Extended_Pictographic}\uFE0F\u200D]+\s*mất\s+tập\s+trung(?:\s*(?:[:–—-]|$|\.)|\s+ảnh\s+hưởng\s+trực\s+tiếp\s+đến\s+tiến\s+độ\s+học\s+tập)|mất\s+tập\s+trung(?:\s*[.:–—-]?\s*$|\s+ảnh\s+hưởng\s+trực\s+tiếp\s+đến\s+tiến\s+độ\s+học\s+tập|\s*[:–—-]\s*(?:con\s+)?đôi\s+lúc(?:\s+con)?\s+còn\s+phân\s+tâm\b))/iu;

/**
 * Returns true ONLY when a `+ ` line in a legacy draft is an uncounted verbatim constructive Quick Tag
 * heading (e.g. `+ **Thao tác / Cú pháp còn chậm**: ...`, emoji-prefixed `+ **👀 Mất tập trung**: ...`,
 * or exact legacy auto-injected/hint distraction tag phrases), NEVER a counted `(X lần)` violation or a
 * custom uncounted teacher note like `+ **Mất tập trung**: hay quay ngang nhìn bạn trong giờ`.
 */
export function isLegacyVerbatimQuickTagPlusLine(line: ExtractedPlusIssueLine): boolean {
  if (!line || line.count !== null) return false;
  const plain = String(line.plainLabel || "").normalize("NFC").trim();
  if (!plain) return false;
  return (
    LEGACY_VERBATIM_QUICK_TAG_HEADING_RE.test(plain) ||
    LEGACY_VERBATIM_DISTRACTION_TAG_HEADING_RE.test(plain)
  );
}

/**
 * Extracts explicit `+ <issue>` lines from comment or note text with parsed `(X lần)` count & category.
 */
export function extractPlusIssueLines(text: string): ExtractedPlusIssueLine[] {
  const nfc = String(text || "").normalize("NFC").replace(/\r\n/g, "\n");
  const lines: ExtractedPlusIssueLine[] = [];
  for (const rawLine of nfc.split("\n")) {
    const m = rawLine.match(/^\s*\+\s+(.+)$/);
    if (!m) continue;
    const bodyText = m[1].trim();
    if (!bodyText) continue;
    const plainLabel = stripMarkdownBold(bodyText).replace(/\.$/, "").trim();
    lines.push({
      rawLine: rawLine.trim(),
      bodyText,
      plainLabel,
      count: parseIssueCount(plainLabel),
      categoryId: classifyIssueCategory(plainLabel),
    });
  }
  return lines;
}

function detectHarshTonePhrases(
  text: string,
  rules: ReadonlyArray<{ pattern: RegExp; label: string }>
): string[] {
  const nfc = String(text || "").normalize("NFC");
  const matched: string[] = [];
  for (const rule of rules) {
    if (rule.pattern.test(nfc)) {
      if (!matched.includes(rule.label)) {
        matched.push(rule.label);
      }
    }
  }
  return matched;
}

function clauseHasContradictionForCompetency(
  clauseNorm: string,
  competencyKey: keyof CompetencyScores
): boolean {
  if (!clauseNorm) return false;
  if (ENRICHMENT_CLAUSE_RE.test(clauseNorm)) return false;

  const phrases = COMPETENCY_STRICT_PHRASES[competencyKey] || [];
  for (const phrase of phrases) {
    let searchIdx = 0;
    while (searchIdx < clauseNorm.length) {
      const idx = clauseNorm.indexOf(phrase, searchIdx);
      if (idx === -1) break;
      searchIdx = idx + phrase.length;

      // Ensure token boundaries around the matched phrase
      const prevCh = idx > 0 ? clauseNorm[idx - 1] : " ";
      const nextCh = idx + phrase.length < clauseNorm.length ? clauseNorm[idx + phrase.length] : " ";
      if (/[a-z0-9]/.test(prevCh) || /[a-z0-9]/.test(nextCh)) continue;

      const before = clauseNorm.slice(Math.max(0, idx - 48), idx);
      const after = clauseNorm.slice(idx + phrase.length, idx + phrase.length + 48);

      if (NEGATED_WEAKNESS_RE.test(before)) continue;

      if (WEAKNESS_PREDICATE_BEFORE_RE.test(before) || WEAKNESS_PREDICATE_AFTER_RE.test(after)) {
        return true;
      }
    }
  }
  return false;
}

function textMentionsCompetencyTopic(
  textNorm: string,
  competencyKey: keyof CompetencyScores
): boolean {
  if (!textNorm) return false;
  const phrases = [
    ...(COMPETENCY_STRICT_PHRASES[competencyKey] || []),
    ...(COMPETENCY_MENTION_PHRASES[competencyKey] || []),
  ];
  for (const phrase of phrases) {
    const re = new RegExp(`(?<![a-z0-9])${escapeRegExp(phrase)}(?![a-z0-9])`, "i");
    if (re.test(textNorm)) return true;
  }
  return false;
}

/**
 * Advisory non-blocking QC inspection for a single student's session comment.
 * Categorizes each warning as `TEXT_FIXABLE`, `SCORE_SYNC`, or `INFO`.
 */
export function inspectSessionCommentQc(
  params: InspectSessionCommentQcParams
): SessionCommentQcResult {
  const emptySuspicious: SuspiciousCharacterInspection = {
    hasSuspiciousChars: false,
    hasLeakedTokens: false,
    label: SUSPICIOUS_CHAR_LABEL,
    suspiciousTokens: [],
    leakedTokens: [],
    hasReplacementChar: false,
    hasControlChar: false,
  };

  // Q03: Inactive students are always skipped cleanly
  if (params.isActive === false || params.isActive === 0) {
    return {
      skipped: true,
      skipReason: "INACTIVE",
      warnings: [],
      hasTextFixableIssue: false,
      hasScoreSyncIssue: false,
      suspiciousInspection: emptySuspicious,
    };
  }

  // Session 14 uses its own evaluation form
  if (Number(params.sessionNumber) === 14) {
    return {
      skipped: true,
      skipReason: "SESSION_14",
      warnings: [],
      hasTextFixableIssue: false,
      hasScoreSyncIssue: false,
      suspiciousInspection: emptySuspicious,
    };
  }

  const isCheckpoint =
    typeof params.isCheckpointSession === "boolean"
      ? params.isCheckpointSession
      : Array.isArray(params.checkpointSessions) && Number.isInteger(Number(params.sessionNumber))
        ? params.checkpointSessions.includes(Number(params.sessionNumber))
        : params.classCode && params.sessionNumber
          ? resolveCheckpointStageForSession(params.classCode, params.sessionNumber).isCheckpoint
          : Boolean(params.checkpointData);

  const attUpper = String(params.attendanceStatus || "").trim().toUpperCase();
  const isAbsent = attUpper === "ABSENT" || attUpper === "EXCUSED";

  // Q03: Skip ABSENT students on regular sessions completely (never warn missing 3 bullets)
  if (isAbsent && !isCheckpoint) {
    return {
      skipped: true,
      skipReason: "ABSENT_REGULAR",
      warnings: [],
      hasTextFixableIssue: false,
      hasScoreSyncIssue: false,
      suspiciousInspection: emptySuspicious,
    };
  }

  const nfcText = String(params.commentText || "").normalize("NFC");
  const trimmedText = nfcText.trim();

  // Absent student on Checkpoint with empty comment (awaiting makeup test): don't nag missing bullets/scores
  if (isAbsent && isCheckpoint && !trimmedText) {
    return {
      skipped: true,
      skipReason: "ABSENT_CHECKPOINT_EMPTY",
      warnings: [],
      hasTextFixableIssue: false,
      hasScoreSyncIssue: false,
      suspiciousInspection: emptySuspicious,
    };
  }

  const warnings: QcWarning[] = [];
  const suspiciousInspection = inspectSuspiciousCharacters(nfcText, {
    allowedNames: params.allowedNames,
  });

  // (a) Leaked anonymization tokens & suspicious characters
  if (suspiciousInspection.hasLeakedTokens) {
    warnings.push({
      code: "ANONYMIZATION_TOKEN_LEAK",
      category: "TEXT_FIXABLE",
      severity: "warning",
      label: "Lộ mã ẩn danh",
      message: `Nhận xét còn chứa mã ẩn danh (${suspiciousInspection.leakedTokens.join(", ")}). Cần thay bằng cách xưng hô tự nhiên ("con" / "bạn cùng lớp").`,
      details: suspiciousInspection.leakedTokens,
    });
  }

  if (suspiciousInspection.hasSuspiciousChars) {
    const parts: string[] = [];
    if (suspiciousInspection.suspiciousTokens.length > 0) {
      parts.push(suspiciousInspection.suspiciousTokens.join(", "));
    }
    if (suspiciousInspection.hasReplacementChar) {
      parts.push("ký tự lỗi mã hóa ()");
    }
    if (suspiciousInspection.hasControlChar) {
      parts.push("ký tự điều khiển ẩn");
    }
    warnings.push({
      code: "SUSPICIOUS_CHARACTERS",
      category: "TEXT_FIXABLE",
      severity: "warning",
      label: SUSPICIOUS_CHAR_LABEL,
      message: `${SUSPICIOUS_CHAR_LABEL}: phát hiện ${parts.join("; ")}. Thầy kiểm tra lại chính tả trước khi lưu.`,
      details: suspiciousInspection.suspiciousTokens,
    });
  }

  // (b) 3 mandatory bullets structure & brevity
  const parsed = parseThreeBulletComment(nfcText);
  if (!parsed.hasAllThreeBullets) {
    warnings.push({
      code: "MISSING_BULLET_STRUCTURE",
      category: "TEXT_FIXABLE",
      severity: "warning",
      label: "Thiếu bố cục 3 mục chuẩn",
      message: `Nhận xét đang thiếu mục bắt buộc: ${parsed.missingSections.join(", ")}.`,
      details: parsed.missingSections,
    });
  } else {
    const bodyPlain = stripMarkdownBold(
      `${parsed.strengths} ${parsed.improvements} ${parsed.actionPlan}`
    )
      .replace(/\s+/g, " ")
      .trim();
    const wordCount = bodyPlain ? bodyPlain.split(" ").filter(Boolean).length : 0;
    if (bodyPlain.length < 45 || wordCount < 10) {
      warnings.push({
        code: "COMMENT_TOO_BRIEF",
        category: "TEXT_FIXABLE",
        severity: "warning",
        label: "Nhận xét quá ngắn",
        message: `Nội dung nhận xét hiện quá ngắn (${wordCount} từ), nên bổ sung chi tiết cụ thể hơn cho phụ huynh dễ nắm bắt.`,
      });
    }
  }

  // (c) Harsh negative tone phrasing
  const harshMatches = detectHarshTonePhrases(nfcText, HARSH_NEGATIVE_TONE_RULES);
  if (harshMatches.length > 0) {
    warnings.push({
      code: "NEGATIVE_TONE",
      category: "TEXT_FIXABLE",
      severity: "warning",
      label: "Giọng văn dễ gây căng thẳng",
      message: `Phát hiện cụm từ nặng nề (${harshMatches.join(", ")}). Nên giữ nguyên dữ kiện lỗi nhưng diễn đạt theo hướng sư phạm hợp tác.`,
      details: harshMatches,
    });
  }

  // (d) Checkpoint-specific checks (strictly 7 specs for LEGO, 9 specs for Coding/Robotics)
  if (isCheckpoint && params.checkpointData) {
    const cp = params.checkpointData;
    const isLego = Boolean(cp.isLego ?? isLegoRoboticsClassCodePure(params.classCode));
    const specs: readonly AnyCompetencyAreaSpec[] = isLego
      ? LEGO_COMPETENCY_AREA_SPECS
      : getCompetencySpecsForClassPure(params.classCode);

    // Q02: Missing LT/TH check ONLY for non-LEGO Checkpoint sessions; 0 is a valid score (NEVER missing!)
    if (!isLego && !isAbsent) {
      const missingParts: string[] = [];
      if (cp.theoryScore === null || cp.theoryScore === undefined) {
        missingParts.push("Lý thuyết (LT)");
      }
      if (cp.practiceScore === null || cp.practiceScore === undefined) {
        missingParts.push("Thực hành (TH)");
      }
      if (missingParts.length > 0) {
        warnings.push({
          code: "CHECKPOINT_SCORE_MISSING",
          category: "SCORE_SYNC",
          severity: "warning",
          label: "Thiếu điểm Kiểm tra Checkpoint",
          message: `Chưa có điểm ${missingParts.join(" và ")} trên hệ thống. Thầy hãy đồng bộ hoặc nhập điểm trực tiếp (không dùng AI tự bịa điểm).`,
          details: missingParts,
        });
      }
    }

    // Iterate strictly over the class's active competency specs (7 for LEGO, 9 for Coding/Robotics)
    if (cp.competencyScores && trimmedText) {
      const bodyWithoutHeader = stripExistingCheckpointHeaderLine(nfcText);
      const clauses = bodyWithoutHeader
        .split(/[.\n;!?]+/)
        .map((c) => stripVietnameseForMatch(stripMarkdownBold(c)))
        .filter(Boolean);

      const improveActionNorm = stripVietnameseForMatch(
        stripMarkdownBold(
          parsed.hasAllThreeBullets
            ? `${parsed.improvements}\n${parsed.actionPlan}`
            : bodyWithoutHeader
        )
      );

      for (const spec of specs) {
        const star = cp.competencyScores[spec.key];
        if (!isValidStarInteger(star)) continue;
        const displayLabel = cleanSpecLabel(spec.labelVi);
        const keySource =
          cp.competencySourceByKey?.[spec.key] ||
          cp.competencySource ||
          (cp.lmsCompetencyScores ? "LMS_CONFIRMED" : "AUTO_SUGGESTED");
        const sourceHint =
          keySource === "AUTO_SUGGESTED" ? " (sao gợi ý tự động — thầy kiểm tra lại sao hoặc sửa chữ)" : "";

        if (star >= 4) {
          const contradicted = clauses.some((cl) =>
            clauseHasContradictionForCompetency(cl, spec.key)
          );
          if (contradicted) {
            warnings.push({
              code: "CHECKPOINT_STAR_CONTRADICTION",
              category: "TEXT_FIXABLE",
              severity: "warning",
              label: "Mâu thuẫn nhận xét với sao ĐNL",
              message: `Tiêu chí "${displayLabel}" đang đạt ${star}★ nhưng văn bản nhận xét lại chê yếu/thiếu tiêu chí này${sourceHint}.`,
              details: [`${displayLabel}: ${star}★`],
              competencyKey: spec.key,
            });
          }
        } else if (star <= 2) {
          const mentioned = textMentionsCompetencyTopic(improveActionNorm, spec.key);
          if (!mentioned) {
            warnings.push({
              code: "CHECKPOINT_LOW_STAR_UNMENTIONED",
              category: "TEXT_FIXABLE",
              severity: "warning",
              label: "Tiêu chí ĐNL 1–2★ chưa được đề cập",
              message: `Tiêu chí "${displayLabel}" ở mức ${star}★ nhưng chưa thấy nêu hướng luyện tập tương ứng trong phần Điểm cần cải thiện hoặc Lời khuyên${sourceHint}.`,
              details: [`${displayLabel}: ${star}★`],
              competencyKey: spec.key,
            });
          }
        }
      }
    }
  }

  const hasTextFixableIssue = warnings.some((w) => w.category === "TEXT_FIXABLE");
  const hasScoreSyncIssue = warnings.some((w) => w.category === "SCORE_SYNC");

  return {
    skipped: false,
    warnings,
    hasTextFixableIssue,
    hasScoreSyncIssue,
    suspiciousInspection,
  };
}

/**
 * Class-level Session Summary QC check.
 * Rendered ONCE next to the Summary input box (never duplicated per student).
 */
export function inspectSessionSummaryQc(
  summaryText: string,
  options?: { allowedNames?: string[] }
): SessionSummaryQcResult {
  const raw = String(summaryText || "")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .normalize("NFC");
  const cleaned = raw.replace(/\s+/g, " ").trim();
  const visibleLength = Array.from(cleaned).length;
  const warnings: QcWarning[] = [];
  const suspiciousInspection = inspectSuspiciousCharacters(cleaned, {
    allowedNames: options?.allowedNames,
  });

  if (visibleLength === 0) {
    warnings.push({
      code: "SUMMARY_EMPTY",
      category: "INFO",
      severity: "warning",
      label: "Chưa nhập Summary buổi học",
      message: "Ô Summary (Tổng kết buổi học) đang để trống. Thầy nên nhập tóm tắt nội dung bài học trước khi lưu LMS.",
    });
  } else if (visibleLength <= 10) {
    warnings.push({
      code: "SUMMARY_TOO_SHORT",
      category: "INFO",
      severity: "warning",
      label: "Summary buổi học quá ngắn",
      message: `Summary buổi học hiện quá ngắn (${visibleLength} ký tự). Nên ghi rõ tên bài học và nội dung chính của buổi.`,
    });
  }

  if (suspiciousInspection.hasSuspiciousChars || suspiciousInspection.hasLeakedTokens) {
    const details = [
      ...suspiciousInspection.suspiciousTokens,
      ...suspiciousInspection.leakedTokens,
    ];
    warnings.push({
      code: "SUMMARY_SUSPICIOUS_CHARS",
      category: "INFO",
      severity: "warning",
      label: SUSPICIOUS_CHAR_LABEL,
      message: `${SUSPICIOUS_CHAR_LABEL} trong Summary buổi học${details.length > 0 ? `: ${details.join(", ")}` : ""}.`,
      details,
    });
  }

  return {
    warnings,
    hasWarning: warnings.length > 0,
    visibleLength,
    suspiciousInspection,
  };
}

function issueMatchesLine(
  requiredPlain: string,
  requiredCategory: string | null,
  candidateLine: ExtractedPlusIssueLine
): boolean {
  const candCategories = classifyAllIssueCategories(candidateLine.plainLabel);
  if (
    requiredCategory &&
    (candidateLine.categoryId === requiredCategory || candCategories.includes(requiredCategory))
  ) {
    return true;
  }
  const reqNorm = stripVietnameseForMatch(requiredPlain).replace(/\(\s*\d+\s*lan\s*\)/g, "").trim();
  const candNorm = stripVietnameseForMatch(candidateLine.plainLabel)
    .replace(/\(\s*\d+\s*lan\s*\)/g, "")
    .trim();
  if (!reqNorm || !candNorm) return false;
  if (candNorm.includes(reqNorm) || reqNorm.includes(candNorm)) return true;

  const stopWords = new Set(["trong", "gio", "khi", "truoc", "buoi", "hoc", "con", "cua", "lan"]);
  const reqTokens = reqNorm
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((t) => t.length >= 2 && !stopWords.has(t));
  if (reqTokens.length === 0) return false;
  const candTokenSet = new Set(
    candNorm
      .replace(/[^a-z0-9\s]/g, " ")
      .split(/\s+/)
      .filter(Boolean)
  );
  const hitCount = reqTokens.filter((t) => candTokenSet.has(t)).length;
  return hitCount >= Math.max(1, Math.ceil(reqTokens.length * 0.6));
}

const QC_INVENTED_PROSE_DISCIPLINE_RULES: readonly IssueCategoryRule[] = [
  {
    id: "di_muon",
    matchRegex:
      /(?:(?:đi(?:\s+học)?|đến(?:\s+lớp)?|vào(?:\s+lớp)?)\s+(?:hơi\s+|khá\s+|bị\s+|còn\s+)?(?:muộn|trễ)|trễ\s*giờ|muộn\s*giờ)/i,
  },
  {
    id: "chua_btvn",
    matchRegex:
      /(?:(?:chưa\s*(?:kịp\s*)?(?:hoàn\s*thành|hoàn\s*thiện|làm(?:\s+(?:xong|hết|đủ|đầy\s+đủ))?|nộp(?:\s+(?:đủ|đầy\s+đủ))?)|(?:làm|nộp)\s+thiếu|thiếu|quên(?:\s+(?:làm|nộp))?|không\s*(?:làm|nộp))\s*(?:đủ\s+|đầy\s+đủ\s+|hết\s+|xong\s+)?(?:btvn|bài\s*tập\s*về\s*nhà))/i,
  },
  {
    id: "noi_chuyen",
    matchRegex:
      /(?:(?:hay|mải|còn)\s+nói\s*chuyện|nói\s*chuyện\s*(?:riêng|trong\s*giờ|với\s*bạn)|trò\s*chuyện\s*riêng|trao\s*đổi\s*riêng|làm\s*ồn)/i,
  },
  { id: "viec_rieng", matchRegex: /(?:làm\s*việc\s*riêng|việc\s*riêng|chơi\s*(?:game|riêng))/i },
  { id: "roi_cho", matchRegex: /(?:rời\s*(?:khỏi\s*)?chỗ|đi\s*lại\s*tự\s*do)/i },
  {
    id: "toc_do_thai_do",
    matchRegex: /(?:chưa\s*nghiêm\s*túc|thiếu\s*nghiêm\s*túc|\blười(?:\s+biếng)?\b|trì\s*hoãn)/i,
  },
];

const QC_PROSE_NEGATION_BEFORE_RE =
  /(?:^|\s)(?:không\s+hề(?:\s+có(?:\s+biểu\s+hiện)?)?|không\s+bao\s+giờ(?:\s+có)?|không\s+có(?:\s+biểu\s+hiện)?|không\s+còn(?:\s+bị)?|không(?:\s+bị)?|chẳng(?:\s+(?:hề|còn|bao\s+giờ|có))?|chưa\s+(?:từng|bao\s+giờ)(?:\s+(?:bị|có))?|đã\s+hết|hết)(?:\s+tự\s+ý)?\s*$/i;

const QC_BTVN_POSITIVE_BEFORE_RE =
  /(?:đã\s+(?:hoàn\s+thành|làm|nộp)(?:\s+đầy\s+đủ)?|hoàn\s+thành\s+đầy\s+đủ|làm\s+đầy\s+đủ)\s*$/i;

const QC_RAW_PROSE_QUICK_TAG_SLASH_RE =
  /(?:thao\s*tác\s*\/\s*cú\s*pháp\s+còn\s+chậm|lắp\s*ráp\s+còn\s+chậm\s*\/\s*nhầm\s+chốt|lập\s*trình\s*\/\s*đấu\s+mạch\s+còn\s+lúng\s+túng)/iu;

const QC_RAW_PROSE_QUICK_TAG_HEADING_RE =
  /(?:(?:^|[.\n;!?]\s*)(?:[\p{Extended_Pictographic}\uFE0F]+\s*)?(?:\*\*\s*)?(?:[\p{Extended_Pictographic}\uFE0F]+\s*)?(?:tiếp\s+thu\s+chậm|lắp\s+ráp\s+cần\s+hỗ\s+trợ|lập\s+trình\s+cần\s+hỗ\s+trợ|cần\s+nhắc\s+tập\s+trung|cần\s+kèm\s+thêm)(?:\s*\*\*)?\s*[:–—-]|[\p{Extended_Pictographic}\uFE0F]+\s*(?:\*\*\s*)?(?:tiếp\s+thu\s+chậm|mất\s+tập\s+trung|lắp\s+ráp\s+cần\s+hỗ\s+trợ|lập\s+trình\s+cần\s+hỗ\s+trợ|cần\s+nhắc\s+tập\s+trung))/iu;

const QC_BTVN_CONTRADICTION_RE =
  /(?:đã\s+(?:hoàn\s+thành|làm|nộp)(?:\s+đầy\s+đủ)?\s*(?:btvn|bài\s*tập\s*về\s*nhà)|(?:btvn|bài\s*tập\s*về\s*nhà)\s+(?:đã\s+)?(?:được\s+)?(?:hoàn\s+thành\s+)?đầy\s+đủ)/i;

const QC_BTVN_MISSING_OR_DUTY_CONTEXT_RE =
  /(?:chưa|thiếu|quên|không\s+làm|bỏ\s+sót|cần\s+(?:chú\s+ý\s+)?(?:hoàn\s+thành|làm|nộp)|hoàn\s+thành\s+(?:đủ|đầy\s+đủ))/i;

function proseMentionsCategoryUnnegated(prosePlain: string, rule: IssueCategoryRule): boolean {
  const nfc = String(prosePlain || "").normalize("NFC");
  if (!nfc.trim()) return false;

  // For missing-BTVN check, reject immediately if ANY clause explicitly contradicts missing BTVN
  // (e.g. "đã hoàn thành BTVN đầy đủ" even if a later clause says "ôn lại bài tập về nhà").
  if (rule.id === "chua_btvn") {
    const clauses = nfc.split(/[\n.,;!?]+/);
    for (const cl of clauses) {
      if (
        QC_BTVN_CONTRADICTION_RE.test(cl) &&
        !/(?:chưa|thiếu|quên|cần|nhớ|hãy|nên)/i.test(cl)
      ) {
        return false;
      }
    }
  }

  const globalRe = new RegExp(
    rule.matchRegex.source,
    rule.matchRegex.flags.includes("g") ? rule.matchRegex.flags : `${rule.matchRegex.flags}g`
  );
  let m: RegExpExecArray | null;
  while ((m = globalRe.exec(nfc)) !== null) {
    const beforeAll = nfc.slice(0, m.index);
    const clauseStart = Math.max(
      beforeAll.lastIndexOf("\n"),
      beforeAll.lastIndexOf("."),
      beforeAll.lastIndexOf(","),
      beforeAll.lastIndexOf(";"),
      beforeAll.lastIndexOf(":"),
      beforeAll.lastIndexOf("!"),
      beforeAll.lastIndexOf("?")
    );
    const beforeInClause = beforeAll.slice(clauseStart + 1);
    const afterAll = nfc.slice(m.index + m[0].length);
    const afterClauseEnd = afterAll.search(/[\n.,;!?]/);
    const afterInClause = afterClauseEnd === -1 ? afterAll : afterAll.slice(0, afterClauseEnd);

    if (rule.id === "chua_btvn") {
      if (QC_BTVN_POSITIVE_BEFORE_RE.test(beforeInClause)) {
        continue;
      }
      if (
        /^\s*(?:đã\s+)?(?:hoàn\s+thành\s+)?đầy\s+đủ\b/i.test(afterInClause) &&
        !/(?:chưa|thiếu|quên|cần|nhớ|hãy|nên)/i.test(beforeInClause)
      ) {
        continue;
      }
      const clauseText = `${beforeInClause}${m[0]}${afterInClause}`;
      if (!QC_BTVN_MISSING_OR_DUTY_CONTEXT_RE.test(clauseText)) {
        continue;
      }
      return true;
    }

    if (QC_PROSE_NEGATION_BEFORE_RE.test(beforeInClause)) {
      continue;
    }

    if (
      rule.id === "noi_chuyen" &&
      /(?:nhân\s*vật|hai\s*nhân\s*vật|sprite)[^.!?,;:\n]*$/i.test(beforeInClause)
    ) {
      continue;
    }

    if (
      rule.id === "viec_rieng" &&
      /chơi\s*game/i.test(m[0]) &&
      /(?:trò|làm|tạo|thiết\s*kế|xây\s*dựng|lập\s*trình|viết)\s*$/i.test(beforeInClause)
    ) {
      continue;
    }

    return true;
  }
  return false;
}

function prosePreservesSingleLockedIssue(
  improvementsPlain: string,
  locked: { label: string; categoryId: string | null; categories: string[] }
): boolean {
  if (locked.categories.length > 0) {
    return locked.categories.every((catId) => {
      const rule = QC_ISSUE_CATEGORY_RULES.find((r) => r.id === catId);
      return rule ? proseMentionsCategoryUnnegated(improvementsPlain, rule) : false;
    });
  }
  return issueMatchesLine(locked.label, null, {
    rawLine: improvementsPlain,
    bodyText: improvementsPlain,
    plainLabel: improvementsPlain,
    count: null,
    categoryId: null,
  });
}

function detectLeakedPeerNames(
  proposedText: string,
  targetFullName: string | undefined,
  peerNames: string[]
): string[] {
  const nfcProposed = String(proposedText || "").normalize("NFC");
  if (!nfcProposed.trim() || peerNames.length === 0) return [];

  const targetNorm = stripVietnameseForMatch(targetFullName || "");
  const targetTokens = new Set(targetNorm.split(" ").filter(Boolean));
  const targetLastTwo = targetNorm.split(" ").filter(Boolean).slice(-2).join(" ");
  const targetGiven = targetNorm.split(" ").filter(Boolean).slice(-1)[0] || "";

  const leaked = new Set<string>();

  for (const rawPeer of peerNames) {
    const cleanPeer = String(rawPeer || "").normalize("NFC").trim().replace(/\s+/g, " ");
    if (!cleanPeer) continue;
    const peerNorm = stripVietnameseForMatch(cleanPeer);
    if (!peerNorm || peerNorm === targetNorm) continue;

    const peerWords = cleanPeer.split(" ").filter(Boolean);
    const peerAscii = peerNorm;

    // 1. Full peer name (accented & ascii, case-insensitive, word boundary)
    if (peerWords.length >= 2) {
      const fullRe = new RegExp(
        `(?<![\\p{L}\\p{N}])${escapeRegExp(cleanPeer)}(?![\\p{L}\\p{N}])`,
        "iu"
      );
      if (fullRe.test(nfcProposed)) {
        leaked.add(cleanPeer);
        continue;
      }
      const proposedNorm = stripVietnameseForMatch(nfcProposed);
      const asciiFullRe = new RegExp(`(?<![a-z0-9])${escapeRegExp(peerAscii)}(?![a-z0-9])`, "i");
      if (asciiFullRe.test(proposedNorm)) {
        leaked.add(cleanPeer);
        continue;
      }
    }

    // 2. Two-word call name (last 2 words of 3+ word name, when not identical to target's last 2 words)
    if (peerWords.length >= 3) {
      const lastTwoAccented = peerWords.slice(-2).join(" ");
      const lastTwoNorm = stripVietnameseForMatch(lastTwoAccented);
      if (lastTwoNorm && lastTwoNorm !== targetLastTwo) {
        const callRe = new RegExp(
          `(?<![\\p{L}\\p{N}])${escapeRegExp(lastTwoAccented)}(?![\\p{L}\\p{N}])`,
          "iu"
        );
        if (callRe.test(nfcProposed)) {
          leaked.add(lastTwoAccented);
          continue;
        }
        const proposedNorm = stripVietnameseForMatch(nfcProposed);
        const callAsciiRe = new RegExp(`(?<![a-z0-9])${escapeRegExp(lastTwoNorm)}(?![a-z0-9])`, "i");
        if (callAsciiRe.test(proposedNorm)) {
          leaked.add(lastTwoAccented);
          continue;
        }
      }
    }

    // 3. Peer given name preceded by "bạn / em / học viên / cùng" OR capitalized mid-sentence
    const givenWord = peerWords[peerWords.length - 1] || "";
    const givenNorm = stripVietnameseForMatch(givenWord);
    if (
      givenWord.length >= 2 &&
      givenNorm &&
      givenNorm !== targetGiven &&
      !targetTokens.has(givenNorm) &&
      !VIET_COMMON_CAPITALIZED_WORDS.has(givenWord.toLowerCase())
    ) {
      const explicitPeerRefRe = new RegExp(
        `(?:bạn|em|học\\s+viên|cùng)\\s+${escapeRegExp(givenWord)}(?![\\p{L}\\p{N}])`,
        "iu"
      );
      if (explicitPeerRefRe.test(nfcProposed)) {
        leaked.add(givenWord);
        continue;
      }
      // Capitalized given name appearing mid-sentence (after lowercase word or comma)
      const capMidSentenceRe = new RegExp(
        `[\\p{Ll},]\\s+${escapeRegExp(givenWord)}(?![\\p{L}\\p{N}])`,
        "u"
      );
      if (/^\p{Lu}/u.test(givenWord) && capMidSentenceRe.test(nfcProposed)) {
        leaked.add(givenWord);
      }
    }
  }

  return Array.from(leaked);
}

/**
 * Deterministic verification guard (`Q04`, `Q29`) that REJECTS an AI quick-fix proposal if:
 * 1. Any original `+ <issue>` line or `(X lần)` count was dropped or altered (or fake `+ ` issues invented).
 * 2. The Checkpoint score header line was altered, deleted, or hallucinated.
 * 3. Any `STUDENT_XX` / `STUDENT_PEER` token, peer student name, phone number, or email leaked into output.
 * 4. Harsh/exaggerated negative phrasing (`"thường xuyên vi phạm"`, `"cá biệt"`, `"yếu kém"`, etc.) appears.
 * 5. Output is missing any of the 3 mandatory bullets.
 * 6. Output still contains suspicious garbled characters (`Đićn`, `\uFFFD`, control chars).
 */
export function validateAiQuickFixProposal(
  params: ValidateAiQuickFixProposalParams
): ValidateAiQuickFixProposalResult {
  const reasons: string[] = [];
  const codes: string[] = [];
  const addReject = (code: string, reason: string) => {
    if (!codes.includes(code)) codes.push(code);
    reasons.push(reason);
  };

  const originalNfc = String(params.originalText || "").normalize("NFC");
  const proposedNfc = String(params.proposedText || "").normalize("NFC");

  if (!proposedNfc.trim()) {
    addReject("EMPTY_PROPOSAL", "Đề xuất AI trả về trống.");
    return { valid: false, reasons, codes };
  }

  // 1. Mandatory 3-bullet structure check
  const parsedProposed = parseThreeBulletComment(proposedNfc);
  if (!parsedProposed.hasAllThreeBullets) {
    addReject(
      "MISSING_MANDATORY_BULLETS",
      `Đề xuất AI thiếu mục bắt buộc: ${parsedProposed.missingSections.join(", ")}.`
    );
  }

  // 2. Checkpoint score header lock
  const origHeader = extractCheckpointHeaderLine(originalNfc);
  const expectedHeader =
    params.expectedCheckpointHeader !== undefined
      ? String(params.expectedCheckpointHeader || "").normalize("NFC").trim()
      : origHeader;
  const proposedHeader = extractCheckpointHeaderLine(proposedNfc);

  const normalizeHeaderCmp = (h: string) => h.normalize("NFC").replace(/\s+/g, " ").trim();
  if (expectedHeader) {
    if (!proposedHeader) {
      addReject(
        "CHECKPOINT_HEADER_DELETED",
        "Đề xuất AI đã xóa mất dòng tiêu đề điểm Checkpoint gốc."
      );
    } else if (normalizeHeaderCmp(proposedHeader) !== normalizeHeaderCmp(expectedHeader)) {
      addReject(
        "CHECKPOINT_HEADER_ALTERED",
        "Đề xuất AI đã tự ý thay đổi nội dung/điểm số ở dòng tiêu đề Checkpoint."
      );
    }
  } else if (proposedHeader && !origHeader) {
    addReject(
      "CHECKPOINT_HEADER_INVENTED",
      "Đề xuất AI đã tự bịa dòng tiêu đề điểm Checkpoint khi bản gốc không có."
    );
  }

  // 3. Original `+ <issue>` lines & `(X lần)` counts lock (Q04)
  // Legacy uncounted verbatim constructive Quick Tag headings (e.g. `+ **Thao tác / Cú pháp còn chậm**: ...`)
  // are NOT locked as classroom violations so AI quick-fix can rewrite them into natural prose.
  const originalPlusLines = extractPlusIssueLines(originalNfc);
  const proposedPlusLines = extractPlusIssueLines(proposedNfc);

  const legacyOriginalQuickTagLines = originalPlusLines.filter((orig) =>
    isLegacyVerbatimQuickTagPlusLine(orig)
  );

  const lockedItems: Array<{
    label: string;
    count: number | null;
    categoryId: string | null;
    categories: string[];
  }> = [];
  for (const orig of originalPlusLines) {
    if (isLegacyVerbatimQuickTagPlusLine(orig)) {
      continue;
    }
    lockedItems.push({
      label: orig.plainLabel,
      count: orig.count,
      categoryId: orig.categoryId,
      categories: classifyAllIssueCategories(orig.plainLabel),
    });
  }
  for (const rawLocked of params.lockedIssues || []) {
    const plain = stripMarkdownBold(String(rawLocked || "").replace(/^\s*\+\s*/, "")).trim();
    if (!plain) continue;
    const cat = classifyIssueCategory(plain);
    const alreadyCovered = lockedItems.some((item) =>
      issueMatchesLine(plain, cat, {
        rawLine: `+ ${item.label}`,
        bodyText: item.label,
        plainLabel: item.label,
        count: item.count,
        categoryId: item.categoryId,
      })
    );
    if (!alreadyCovered) {
      lockedItems.push({
        label: plain,
        count: parseIssueCount(plain),
        categoryId: cat,
        categories: classifyAllIssueCategories(plain),
      });
    }
  }

  const lockedCategories = new Set<string>();
  for (const item of lockedItems) {
    for (const catId of item.categories) {
      lockedCategories.add(catId);
    }
  }

  const hasExactIssueCount = (text: string, expectedCount: number): boolean =>
    extractAllIssueCounts(text).includes(expectedCount);

  if (lockedItems.length === 1) {
    // v3.9.49: Single recorded issue may be rewritten into natural flowing prose (preferred) OR kept as a bullet.
    // Validate semantically across `parsedProposed.improvements` (or `proposedNfc`) AND lock exact numeric count + 0 invented issues!
    const locked = lockedItems[0];
    const matchingLines = proposedPlusLines.filter((cand) =>
      issueMatchesLine(locked.label, locked.categoryId, cand)
    );
    const improvementsSource = parsedProposed.improvements || proposedNfc;
    const improvementsPlain = stripMarkdownBold(improvementsSource);

    if (matchingLines.length > 0) {
      const allCountsAcrossMatching = matchingLines.flatMap((line) =>
        extractAllIssueCounts(line.plainLabel)
      );
      if (locked.count !== null) {
        const hasExactCount = matchingLines.some((line) =>
          hasExactIssueCount(line.plainLabel, locked.count!)
        );
        const hasWrongNumericCount = allCountsAcrossMatching.some((c) => c !== locked.count);
        const hasExtraLineWithoutExactCount =
          matchingLines.length > 1 &&
          matchingLines.some((line) => !hasExactIssueCount(line.plainLabel, locked.count!));
        if (!hasExactCount || hasWrongNumericCount || hasExtraLineWithoutExactCount) {
          addReject(
            "ALTERED_ISSUE_COUNT",
            `Đề xuất AI đã làm sai lệch số lần "${locked.count} lần" ở lỗi "${locked.label}".`
          );
        }
      } else if (
        matchingLines.some((line) => line.count !== null) ||
        allCountsAcrossMatching.length > 0
      ) {
        addReject(
          "ALTERED_ISSUE_COUNT",
          `Đề xuất AI đã tự bịa thêm số lần cho lỗi "${locked.label}" khi dữ liệu gốc không có số lần.`
        );
      }
    } else {
      const preservedInProse = prosePreservesSingleLockedIssue(improvementsPlain, locked);
      if (!preservedInProse) {
        addReject(
          "DROPPED_ISSUE_BULLET",
          `Đề xuất AI đã làm mất lỗi gốc: "${locked.label}".`
        );
      } else {
        const proseCounts = extractAllIssueCounts(improvementsPlain);
        if (locked.count !== null) {
          const hasExactCount = proseCounts.includes(locked.count);
          const hasWrongNumericCount = proseCounts.some((c) => c !== locked.count);
          if (!hasExactCount || hasWrongNumericCount) {
            addReject(
              "ALTERED_ISSUE_COUNT",
              `Đề xuất AI đã làm sai lệch số lần "${locked.count} lần" ở lỗi "${locked.label}".`
            );
          }
        } else if (proseCounts.length > 0) {
          addReject(
            "ALTERED_ISSUE_COUNT",
            `Đề xuất AI đã tự bịa thêm số lần cho lỗi "${locked.label}" khi dữ liệu gốc không có số lần.`
          );
        }
      }
    }

    // Check prose in `improvementsPlain` (excluding `+ ` lines already checked below) for invented second discipline issues
    const nonBulletImprovementsPlain = stripMarkdownBold(
      improvementsSource
        .split("\n")
        .filter((l) => !/^\s*\+\s+/.test(l))
        .join("\n")
    );
    for (const rule of QC_INVENTED_PROSE_DISCIPLINE_RULES) {
      if (lockedCategories.has(rule.id)) continue;
      if (proseMentionsCategoryUnnegated(nonBulletImprovementsPlain, rule)) {
        addReject(
          "INVENTED_ISSUE_BULLET",
          `Đề xuất AI đã tự bịa thêm lỗi mới không có trong dữ liệu gốc trong phần Điểm cần cải thiện.`
        );
        break;
      }
    }
  } else {
    for (const locked of lockedItems) {
      const matchingLines = proposedPlusLines.filter((cand) =>
        issueMatchesLine(locked.label, locked.categoryId, cand)
      );
      if (matchingLines.length === 0) {
        addReject(
          "DROPPED_ISSUE_BULLET",
          `Đề xuất AI đã làm mất dòng lỗi gốc: "${locked.label}".`
        );
        continue;
      }

      const sameLockedCount = lockedItems.filter((item) =>
        locked.categoryId ? item.categoryId === locked.categoryId : item.label === locked.label
      ).length;
      const allCountsAcrossMatching = matchingLines.flatMap((line) =>
        extractAllIssueCounts(line.plainLabel)
      );

      if (locked.count !== null) {
        const hasExactCount = matchingLines.some((line) =>
          hasExactIssueCount(line.plainLabel, locked.count!)
        );
        const hasWrongNumericCount = allCountsAcrossMatching.some((c) => c !== locked.count);
        const hasExtraLineWithoutExactCount =
          matchingLines.length > sameLockedCount &&
          matchingLines.some((line) => !hasExactIssueCount(line.plainLabel, locked.count!));
        if (!hasExactCount || hasWrongNumericCount || hasExtraLineWithoutExactCount) {
          addReject(
            "ALTERED_ISSUE_COUNT",
            `Đề xuất AI đã làm sai lệch số lần "(${locked.count} lần)" ở lỗi "${locked.label}".`
          );
        }
      } else if (
        matchingLines.some((line) => line.count !== null) ||
        allCountsAcrossMatching.length > 0
      ) {
        addReject(
          "ALTERED_ISSUE_COUNT",
          `Đề xuất AI đã tự bịa thêm số lần cho lỗi "${locked.label}" khi dữ liệu gốc không có số lần.`
        );
      }
    }
  }

  const matchesLegacyOriginalQuickTag = (cand: ExtractedPlusIssueLine): boolean =>
    isLegacyVerbatimQuickTagPlusLine(cand) &&
    legacyOriginalQuickTagLines.some((orig) =>
      issueMatchesLine(orig.plainLabel, orig.categoryId, cand)
    );

  const isBackedByRealUncountedLockedNote = (cand: ExtractedPlusIssueLine): boolean =>
    lockedItems.some(
      (item) => item.count === null && issueMatchesLine(item.label, item.categoryId, cand)
    );

  // Reject raw verbatim Quick Tag labels retained in non-bullet prose of `improvements`
  const nonBulletImprovementsRaw = (parsedProposed.improvements || "")
    .split("\n")
    .filter((l) => !/^\s*\+\s+/.test(l))
    .join("\n")
    .trim();
  if (
    nonBulletImprovementsRaw &&
    (QC_RAW_PROSE_QUICK_TAG_SLASH_RE.test(nonBulletImprovementsRaw) ||
      QC_RAW_PROSE_QUICK_TAG_HEADING_RE.test(nonBulletImprovementsRaw))
  ) {
    addReject(
      "RETAINED_RAW_QUICK_TAG_LABEL",
      "Đề xuất AI vẫn giữ nguyên nhãn Quick Tag thô trong phần Điểm cần cải thiện thay vì diễn đạt tự nhiên."
    );
  }

  for (const cand of proposedPlusLines) {
    // G5a: Reject uncounted verbatim Quick Tag `+ ` labels STILL present in proposed output
    // (unless backed by a real uncounted classroom note in `lockedItems`).
    if (isLegacyVerbatimQuickTagPlusLine(cand) && !isBackedByRealUncountedLockedNote(cand)) {
      addReject(
        "RETAINED_RAW_QUICK_TAG_LABEL",
        `Đề xuất AI vẫn giữ nguyên nhãn Quick Tag thô "${cand.plainLabel}" dưới dạng dòng '+ ' thay vì diễn đạt tự nhiên.`
      );
      if (!matchesLegacyOriginalQuickTag(cand)) {
        addReject(
          "INVENTED_ISSUE_BULLET",
          `Đề xuất AI đã tự bịa thêm dòng lỗi '+ ' không có trong dữ liệu gốc: "${cand.plainLabel}".`
        );
      }
      continue;
    }

    // Reject AI-invented discipline `+ ` lines when original had none (and no locked issues)
    if (lockedItems.length === 0) {
      addReject(
        "INVENTED_ISSUE_BULLET",
        "Đề xuất AI đã tự bịa thêm dòng lỗi '+ ' trong khi bản gốc không có lỗi vi phạm."
      );
      continue;
    }

    // G2qb: Compute ALL matching categories on `cand` (not just first) so combined smuggling
    // like `"nói chuyện riêng và chơi game"` is rejected cleanly.
    const candCategories = classifyAllIssueCategories(cand.plainLabel);
    if (candCategories.length > 0) {
      const hasUnrecordedCategory = candCategories.some((catId) => !lockedCategories.has(catId));
      if (hasUnrecordedCategory) {
        addReject(
          "INVENTED_ISSUE_BULLET",
          `Đề xuất AI đã tự bịa thêm lỗi mới không có trong dữ liệu gốc: "${cand.plainLabel}".`
        );
      }
    } else {
      // G2qa: Uncategorized `+ ` line must match at least one item in `lockedItems`
      // (keeps valid custom teacher notes like `+ Quên mang sạc máy tính`, rejects invented `+ Gian lận...`).
      const matchesLockedCustomNote = lockedItems.some((item) =>
        issueMatchesLine(item.label, item.categoryId, cand)
      );
      if (!matchesLockedCustomNote) {
        addReject(
          "INVENTED_ISSUE_BULLET",
          `Đề xuất AI đã tự bịa thêm lỗi mới không có trong dữ liệu gốc: "${cand.plainLabel}".`
        );
      }
    }
  }

  // 4. PII / Token / Contact leak checks (Q29)
  const leakedTokens = Array.from(
    new Set((proposedNfc.match(ANONYMIZATION_TOKEN_RE) || []).map((t) => t.trim()))
  );
  if (leakedTokens.length > 0) {
    addReject(
      "LEAKED_ANONYMIZATION_TOKEN",
      `Đề xuất AI làm lộ mã ẩn danh: ${leakedTokens.join(", ")}.`
    );
  }

  const leakedEmails = Array.from(new Set(proposedNfc.match(EMAIL_RE) || []));
  if (leakedEmails.length > 0) {
    addReject("LEAKED_EMAIL", `Đề xuất AI làm lộ địa chỉ email: ${leakedEmails.join(", ")}.`);
  }

  const leakedPhones = extractPhoneMatches(proposedNfc);
  if (leakedPhones.length > 0) {
    addReject("LEAKED_PHONE", `Đề xuất AI làm lộ số điện thoại: ${leakedPhones.join(", ")}.`);
  }

  const targetNorm = stripVietnameseForMatch(params.targetFullName || "");
  const combinedPeers = Array.from(
    new Set(
      [...(params.peerStudentNames || []), ...(params.allClassStudentNames || [])]
        .map((n) => String(n || "").normalize("NFC").trim())
        .filter((n) => Boolean(n) && stripVietnameseForMatch(n) !== targetNorm)
    )
  );
  const leakedPeers = detectLeakedPeerNames(proposedNfc, params.targetFullName, combinedPeers);
  if (leakedPeers.length > 0) {
    addReject(
      "LEAKED_PEER_NAME",
      `Đề xuất AI làm lộ tên học viên khác trong lớp: ${leakedPeers.join(", ")}.`
    );
  }

  // 5. Exaggerated / harsh negative phrasing check
  const forbiddenMatches = detectHarshTonePhrases(proposedNfc, QUICK_FIX_FORBIDDEN_PHRASES);
  if (forbiddenMatches.length > 0) {
    addReject(
      "EXAGGERATED_NEGATIVE_PHRASE",
      `Đề xuất AI chứa cụm từ phóng đại/nặng nề bị cấm: ${forbiddenMatches.join(", ")}.`
    );
  }

  // 6. Suspicious characters check on proposal
  const suspicious = inspectSuspiciousCharacters(proposedNfc, {
    allowedNames: [
      ...(params.allowedNames || []),
      ...(params.targetFullName ? [params.targetFullName] : []),
    ],
  });
  if (suspicious.hasSuspiciousChars) {
    addReject(
      "INTRODUCED_SUSPICIOUS_CHARS",
      `Đề xuất AI vẫn còn ký tự lỗi/lạ: ${suspicious.suspiciousTokens.join(", ") || "ký tự lỗi mã hóa"}.`
    );
  }

  return {
    valid: reasons.length === 0,
    reasons,
    codes,
  };
}

export interface ValidateMemoryCommentAgainstTodayEvidenceParams {
  commentText: string;
  todayRecordedIssues: string[];
  todayTeacherNote?: string;
  todayQuickTags?: string[];
  priorMemoryExcerpt?: string;
  priorIssueCategories?: string[];
  priorIssueCounts?: Record<string, number>;
  isCheckpointSession?: boolean;
}

export interface ValidateMemoryCommentAgainstTodayEvidenceResult {
  valid: boolean;
  reasons: string[];
  codes: string[];
}

export const MEMORY_DISCIPLINE_BLEED_RULES: readonly IssueCategoryRule[] = [
  {
    id: "di_muon",
    matchRegex:
      /(?:(?:đi(?:\s+học)?|đến(?:\s+lớp)?|vào(?:\s+lớp)?)\s+(?:hơi\s+|khá\s+|bị\s+|còn\s+)?(?:muộn|trễ)|trễ\s*giờ|muộn\s*giờ|chưa\s+(?:đi\s+học\s+|đến\s+lớp\s+|vào\s+lớp\s+)?đúng\s+giờ)/i,
  },
  {
    id: "chua_btvn",
    matchRegex:
      /(?:(?:chưa\s*(?:kịp\s*)?(?:hoàn\s*thành|hoàn\s*thiện|làm(?:\s+(?:xong|hết|đủ|đầy\s+đủ))?|nộp(?:\s+(?:đủ|đầy\s+đủ))?)|(?:làm|nộp)\s+thiếu|thiếu|quên(?:\s+(?:làm|nộp))?|không\s*(?:làm|nộp))\s*(?:đủ\s+|đầy\s+đủ\s+|hết\s+|xong\s+)?(?:btvn|bài\s*tập\s*về\s*nhà))/i,
  },
  {
    id: "noi_chuyen",
    matchRegex:
      /(?:(?:hay|mải|còn|vẫn|đôi\s*lúc|thỉnh\s*thoảng)\s+nói\s*chuyện|nói\s*chuyện\s*(?:riêng|trong\s*giờ|với\s*bạn)|trò\s*chuyện\s*riêng|trao\s*đổi\s*riêng|làm\s*ồn|(?:gây\s+)?mất\s*trật\s*tự)/i,
  },
  {
    id: "viec_rieng",
    matchRegex:
      /(?:làm\s*việc\s*riêng|việc\s*riêng|chơi\s*(?:game|riêng)|xem\s*(?:youtube|video\s*riêng))/i,
  },
  {
    id: "roi_cho",
    matchRegex: /(?:rời\s*(?:khỏi\s*)?chỗ|đi\s*lại\s*tự\s*do|tự\s*ý\s*đi\s*lại)/i,
  },
  {
    id: "toc_do_thai_do",
    matchRegex:
      /(?:chưa\s*(?:thực\s*sự\s+|thật\s*sự\s+|thật\s+)?nghiêm\s*túc|thiếu\s*nghiêm\s*túc|\blười(?:\s+biếng)?\b|trì\s*hoãn)/i,
  },
  {
    id: "khong_chu_y",
    matchRegex:
      /(?:mất\s*(?:sự\s+)?(?:tập\s*trung|chú\s*ý|chú\s*tâm)|(?:thiếu|chưa\s+có|không\s+có|giảm|kém)\s*(?:thực\s*sự\s+|thật\s*sự\s+|đủ\s+)?(?:sự\s+|tính\s+)?(?:tập\s*trung|chú\s*ý|chú\s*tâm)|cần\s*nhắc(?:\s*nhở)?\s*(?:để\s+)?(?:tập\s*trung|chú\s*ý|chú\s*tâm)|[sx]ao\s*nhãng|lơ\s*(?:đãng|là)|(?:hay\s+|dễ\s+)?(?:bị\s+)?phân\s*tâm|(?:(?:dễ|hay|còn|vẫn)\s+)?(?:bị\s+)?phân\s*tán(?:\s+(?:tư\s*tưởng|chú\s*ý|tập\s*trung|khi|trong))?|(?:chưa|không|khó|ít)\s+(?:(?:có\s+)?thể\s+|dễ\s+|thực\s+sự\s+|thật\s+sự\s+)?(?:duy\s+trì|giữ|đảm\s+bảo|đạt|dành)(?:\s+được)?(?:\s+tốt|\s+ổn\s+định|\s+lâu|\s+đủ|\s+nhiều)?(?:\s+sự|\s+tính|\s+khả\s+năng|\s+mức\s+độ)?\s+(?:tập\s*trung|chú\s*ý|chú\s*tâm)|(?:chưa|không|khó)\s+(?:có\s+)?thể\s+(?:thực\s+sự\s+|thật\s+sự\s+)?(?:tập\s*trung|chú\s*ý|chú\s*tâm)|(?:chưa|không|giảm|kém|khó|ít)\s*(?:thực\s*sự\s+|thật\s*sự\s+|thật\s+|đủ\s+|được\s+)?(?:sự\s+|tính\s+)?(?:tập\s*trung|chú\s*ý|chú\s*tâm)|(?:(?:sự|khả\s+năng|mức\s+độ|độ|tinh\s+thần)\s+)?(?:tập\s*trung|chú\s*ý|chú\s*tâm)(?:\s+(?:của\s+(?:con|học\s+viên|bé|em)|trong\s+(?:giờ(?:\s+học)?|buổi(?:\s+học)?|lúc\s+học)|khi\s+(?:học|làm\s+bài|thực\s+hành|nghe\s+giảng))){0,2}\s+(?:(?:hôm\s+nay|trong\s+buổi\s+học|của\s+con)\s+)?(?:còn\s+|vẫn\s+|hơi\s+|khá\s+|tương\s+đối\s+)?(?:chưa\s+(?:thực\s+sự\s+|thật\s+sự\s+|được\s+)?(?:cao|tốt|đủ|ổn\s*định|đều|lâu|bền|sâu)|không\s+(?:cao|tốt|đủ|ổn\s*định|đều|lâu)|hạn\s*chế|kém|yếu|thấp))/i,
  },
];

const MEMORY_DISCIPLINE_CATEGORY_LABELS: Record<string, string> = {
  di_muon: "đi học muộn",
  chua_btvn: "chưa hoàn thành BTVN",
  noi_chuyen: "nói chuyện riêng",
  khong_chu_y: "mất tập trung",
  viec_rieng: "làm việc riêng",
  roi_cho: "tự ý rời chỗ",
  toc_do_thai_do: "thái độ chưa nghiêm túc",
};

const MEMORY_ABSOLUTE_OVERCLAIM_RULES: ReadonlyArray<{ pattern: RegExp; label: string }> = [
  {
    pattern: /(?:đã\s+)?khắc\s+phục\s+(?:được\s+)?hoàn\s+toàn/i,
    label: "đã khắc phục hoàn toàn",
  },
  {
    pattern:
      /(?:đã\s+)?(?:hết|chấm\s+dứt|loại\s+bỏ|sửa(?:\s+chữa|\s+được)?|cải\s+thiện|thay\s+đổi|vượt\s+qua)\s+(?:được\s+)?hoàn\s+toàn/i,
    label: "cải thiện/chấm dứt hoàn toàn",
  },
  {
    pattern: /hoàn\s+toàn\s+(?:khắc\s+phục|chấm\s+dứt|hết|không\s+còn|bỏ\s+được|sửa\s+được)/i,
    label: "hoàn toàn khắc phục/không còn",
  },
  {
    pattern: /(?:khắc\s+phục|cải\s+thiện|xử\s+lý)\s+(?:một\s+cách\s+)?triệt\s+để/i,
    label: "khắc phục triệt để",
  },
  {
    pattern: /đã\s+bỏ\s+hẳn/i,
    label: "đã bỏ hẳn",
  },
  {
    pattern: /đã\s+hoàn\s+toàn\s+(?:tập\s+trung|nghiêm\s+túc|đúng\s+giờ)/i,
    label: "đã hoàn toàn tập trung/nghiêm túc",
  },
];

const MEMORY_SPECIFIC_RESOLUTION_CLAIM_RE =
  /(?:không\s+còn\s+(?:bị\s+|gặp\s+|mắc\s+)?(?:tình\s+trạng\s+|lỗi\s+|biểu\s+hiện\s+)?(?:mất\s*(?:sự\s+)?(?:tập\s+trung|chú\s+ý|chú\s+tâm)|(?:chưa|không|khó)\s+(?:(?:có\s+)?thể\s+|dễ\s+)?(?:duy\s+trì|giữ|đảm\s+bảo|đạt|dành)(?:\s+được)?(?:\s+đủ)?(?:\s+sự|\s+tính|\s+khả\s+năng|\s+mức\s+độ)?\s+(?:tập\s*trung|chú\s*ý|chú\s*tâm)|(?:(?:sự|khả\s+năng|mức\s+độ)\s+)?(?:tập\s*trung|chú\s*ý|chú\s*tâm)(?:\s+của\s+con)?\s+(?:còn\s+)?(?:chưa\s+(?:cao|tốt|ổn\s*định)|hạn\s*chế|kém)|(?:chưa|không|khó)\s+(?:có\s+)?thể\s+(?:thực\s+sự\s+|thật\s+sự\s+)?(?:tập\s*trung|chú\s*ý|chú\s*tâm)|chưa\s+(?:thực\s+sự\s+|thật\s+sự\s+|thật\s+|có\s+)?(?:sự\s+)?(?:tập\s+trung|chú\s+ý|chú\s+tâm)|không\s+(?:có\s+)?(?:sự\s+)?(?:tập\s+trung|chú\s+ý|chú\s+tâm)|thiếu\s+(?:sự\s+|tính\s+)?(?:tập\s+trung|chú\s+ý|chú\s+tâm)|[sx]ao\s+nhãng|lơ\s+(?:đãng|là)|phân\s+tâm|phân\s+tán(?:\s+(?:tư\s+tưởng|chú\s+ý|tập\s+trung))?|nói\s+chuyện\s+riêng|đi\s+học\s+muộn|đi\s+muộn|làm\s+việc\s+riêng|rời\s+chỗ|chưa\s+(?:làm(?:\s+xong)?|hoàn\s+thành)\s+btvn)|đã\s+khắc\s+phục\s+(?:được\s+)?(?:tình\s+trạng\s+|lỗi\s+|hạn\s+chế\s+|nhược\s+điểm\s+)?(?:mất\s*(?:sự\s+)?(?:tập\s+trung|chú\s+ý|chú\s+tâm)|(?:chưa|không|khó)\s+(?:(?:có\s+)?thể\s+|dễ\s+)?(?:duy\s+trì|giữ|đảm\s+bảo|đạt|dành)(?:\s+được)?(?:\s+đủ)?(?:\s+sự|\s+tính|\s+khả\s+năng|\s+mức\s+độ)?\s+(?:tập\s*trung|chú\s*ý|chú\s*tâm)|(?:(?:sự|khả\s+năng|mức\s+độ)\s+)?(?:tập\s*trung|chú\s*ý|chú\s*tâm)(?:\s+của\s+con)?\s+(?:còn\s+)?(?:chưa\s+(?:cao|tốt|ổn\s*định)|hạn\s*chế|kém)|(?:chưa|không|khó)\s+(?:có\s+)?thể\s+(?:thực\s+sự\s+|thật\s+sự\s+)?(?:tập\s*trung|chú\s*ý|chú\s*tâm)|chưa\s+(?:thực\s+sự\s+|thật\s+sự\s+|thật\s+|có\s+)?(?:sự\s+)?(?:tập\s+trung|chú\s+ý|chú\s+tâm)|không\s+(?:có\s+)?(?:sự\s+)?(?:tập\s+trung|chú\s+ý|chú\s+tâm)|thiếu\s+(?:sự\s+|tính\s+)?(?:tập\s+trung|chú\s+ý|chú\s+tâm)|[sx]ao\s+nhãng|lơ\s+(?:đãng|là)|phân\s+tâm|phân\s+tán(?:\s+(?:tư\s+tưởng|chú\s+ý|tập\s+trung))?|nói\s+chuyện\s+riêng|đi\s+học\s+muộn|đi\s+muộn|làm\s+việc\s+riêng|rời\s+chỗ|chưa\s+(?:làm(?:\s+xong)?|hoàn\s+thành)\s+btvn|(?:ở|từ|của)\s+(?:các\s+)?buổi\s+trước))/i;

const MEMORY_PRIOR_RECALL_MARKER_RE =
  /(?:(?:ở|từ|của|so\s+với|như)\s+(?:các\s+)?buổi\s+(?:trước|học\s+trước|\d+)|buổi\s+(?:trước|học\s+trước|\d+)\s+(?:con\s+)?(?:từng|đã|bị|còn)|lần\s+trước|hôm\s+trước|trước\s+đó\s+con\s+(?:từng|bị|còn))/i;

const MEMORY_GENERIC_PAST_DISCIPLINE_RE =
  /(?:(?:từng|đã)\s+(?:bị\s+(?:thầy\s+)?nhắc(?:\s*nhở)?|mắc\s+lỗi|vi\s+phạm|gặp\s+lỗi\s+(?:nề\s+nếp|kỷ\s+luật))|bị\s+(?:thầy\s+)?nhắc(?:\s*nhở)?\s+(?:về\s+(?:nề\s+nếp|kỷ\s+luật|ý\s+thức)|ở\s+(?:các\s+)?buổi\s+trước|nhiều\s+lần)|lỗi\s+(?:kỷ\s+luật|nề\s+nếp)|vi\s+phạm\s+(?:nề\s+nếp|nội\s+quy|kỷ\s+luật))/i;

const MEMORY_CLAUSE_CONJUNCTION_RE =
  /(?:,|;|\s+(?:và|đồng\s+thời|cũng\s+như|nhưng|tuy\s+nhiên|ngoài\s+ra|bên\s+cạnh\s+đó|hơn\s+nữa)\s+)/gi;

function classifyMemoryDisciplineCategories(text: string, unnegatedOnly: boolean): string[] {
  const ids: string[] = [];
  for (const rule of MEMORY_DISCIPLINE_BLEED_RULES) {
    const matched = unnegatedOnly
      ? proseMentionsCategoryUnnegated(text, rule)
      : rule.matchRegex.test(text);
    if (matched) {
      ids.push(rule.id);
    }
  }
  return ids;
}

function findAssociatedCategoriesForCountMatch(
  hardSeg: string,
  matchStart: number,
  matchEnd: number,
  prevCountEnd: number,
  nextCountStart: number,
  unnegatedOnly: boolean
): string[] {
  const rawLeft = hardSeg.slice(prevCountEnd, matchStart);
  let lastConjEnd = 0;
  const leftConjRe = new RegExp(MEMORY_CLAUSE_CONJUNCTION_RE.source, MEMORY_CLAUSE_CONJUNCTION_RE.flags);
  let cm: RegExpExecArray | null;
  while ((cm = leftConjRe.exec(rawLeft)) !== null) {
    lastConjEnd = cm.index + cm[0].length;
  }
  const leftAfterLastConj = rawLeft.slice(lastConjEnd);
  const leftTightCats = classifyMemoryDisciplineCategories(leftAfterLastConj, unnegatedOnly);
  if (leftTightCats.length > 0) {
    return leftTightCats;
  }

  const rawRight = hardSeg.slice(matchEnd, nextCountStart);
  const rightConjRe = new RegExp(MEMORY_CLAUSE_CONJUNCTION_RE.source, MEMORY_CLAUSE_CONJUNCTION_RE.flags);
  const rightConjMatch = rightConjRe.exec(rawRight);
  const rightBeforeFirstConj = rightConjMatch ? rawRight.slice(0, rightConjMatch.index) : rawRight;
  const rightTightCats = classifyMemoryDisciplineCategories(rightBeforeFirstConj, unnegatedOnly);
  if (rightTightCats.length > 0) {
    return rightTightCats;
  }

  // Fallback for single-issue modifier phrase before count (e.g. "Mất tập trung, hay quay ngang (2 lần)")
  // ONLY when rawLeft did not end right after a conjunction leading into a new clause
  if (leftAfterLastConj.trim().length > 0) {
    return classifyMemoryDisciplineCategories(rawLeft, unnegatedOnly);
  }
  return [];
}

function addCountToCategoryMap(map: Map<string, Set<number>>, cat: string, count: number): void {
  let set = map.get(cat);
  if (!set) {
    set = new Set<number>();
    map.set(cat, set);
  }
  set.add(count);
}

function collectExplicitCountsFromText(
  text: string,
  byCategory: Map<string, Set<number>>,
  allCounts: Set<number>,
  uncategorizedCounts: Set<number>,
  unnegatedOnly: boolean
): void {
  const nfc = stripMarkdownBold(String(text || "")).normalize("NFC");
  if (!nfc.trim()) return;

  for (const hardSeg of nfc.split(/[\n.!?]+/)) {
    if (!hardSeg.trim()) continue;
    const matches = extractVietnameseCountMatches(hardSeg, {
      skipHomePracticeFreq: true,
      skipLanNua: true,
    });
    for (let idx = 0; idx < matches.length; idx++) {
      const cur = matches[idx];
      const prevEnd = idx > 0 ? matches[idx - 1].end : 0;
      const nextStart = idx + 1 < matches.length ? matches[idx + 1].start : hardSeg.length;
      const cats = findAssociatedCategoriesForCountMatch(
        hardSeg,
        cur.start,
        cur.end,
        prevEnd,
        nextStart,
        unnegatedOnly
      );
      allCounts.add(cur.n);
      if (cats.length > 0) {
        for (const cat of cats) {
          addCountToCategoryMap(byCategory, cat, cur.n);
        }
      } else {
        uncategorizedCounts.add(cur.n);
      }
    }
  }
}

/**
 * Deterministic pre-save output guard for Optional AI Memory (`usePriorMemory = true`).
 * Enforced across batch generation, single-student regenerate, and quick_fix BEFORE saving/returning.
 *
 * Blocks:
 * 1. Repeating prior-session disciplinary issues (e.g. "mất tập trung 2 lần", "chưa tập trung", "không tập trung",
 *    "chưa chú ý", or past-discipline recall clauses) when today's observation has 0 such issues.
 * 2. Leaking old numeric fault counts (`2 lần` / `(2 lần)`) OR swapping counts across categories
 *    (e.g. today: mất tập trung 1 lần + nói chuyện riêng 2 lần -> AI writes mất tập trung 2 lần + nói chuyện riêng 1 lần).
 * 3. Overclaiming resolution ("đã khắc phục hoàn toàn", "không còn mất tập trung"...) without explicit today evidence.
 * 4. Inventing `+ ` disciplinary bullets not present in today's recorded issues.
 */
export function validateMemoryCommentAgainstTodayEvidence(
  params: ValidateMemoryCommentAgainstTodayEvidenceParams
): ValidateMemoryCommentAgainstTodayEvidenceResult {
  const reasons: string[] = [];
  const codes: string[] = [];
  const addReject = (code: string, reason: string) => {
    if (!codes.includes(code)) codes.push(code);
    reasons.push(reason);
  };

  const commentNfc = String(params.commentText || "").normalize("NFC");
  if (!commentNfc.trim()) {
    return { valid: true, reasons: [], codes: [] };
  }

  const todayRecordedIssues = Array.isArray(params.todayRecordedIssues)
    ? params.todayRecordedIssues.map((s) => String(s || "").normalize("NFC").trim()).filter(Boolean)
    : [];
  const todayTeacherNote = String(params.todayTeacherNote || "").normalize("NFC");
  const todayTeacherNoteNorm = stripVietnameseForMatch(todayTeacherNote);
  const todayQuickTags = Array.isArray(params.todayQuickTags)
    ? params.todayQuickTags.map((t) => String(t || "").normalize("NFC").trim()).filter(Boolean)
    : [];
  const priorMemoryExcerpt = String(params.priorMemoryExcerpt || "").normalize("NFC");

  const todayAllowedCategories = new Set<string>();
  const todayEvidenceCategoriesFromIssuesOrNote = new Set<string>();
  for (const issue of todayRecordedIssues) {
    const issueCats = Array.from(
      new Set([
        ...classifyAllIssueCategories(issue),
        ...classifyMemoryDisciplineCategories(issue, false),
      ])
    );
    for (const cat of issueCats) {
      todayAllowedCategories.add(cat);
      todayEvidenceCategoriesFromIssuesOrNote.add(cat);
    }
  }
  for (const rule of MEMORY_DISCIPLINE_BLEED_RULES) {
    if (proseMentionsCategoryUnnegated(todayTeacherNote, rule)) {
      todayAllowedCategories.add(rule.id);
      todayEvidenceCategoriesFromIssuesOrNote.add(rule.id);
    }
  }
  for (const tag of todayQuickTags) {
    const tagLower = tag.toLowerCase();
    if (
      /mất\s*tập\s*trung|cần\s*nhắc\s*tập\s*trung|chưa\s*(?:thực\s*sự\s+|thật\s*sự\s+)?(?:tập\s*trung|chú\s*ý)|không\s*(?:tập\s*trung|chú\s*ý)|[sx]ao\s*nhãng|lơ\s*(?:đãng|là)|phân\s*tâm|phân\s*tán/i.test(
        tagLower
      )
    ) {
      todayAllowedCategories.add("khong_chu_y");
    }
  }

  // Per-category count tracking (+ uncategorized fallback) so swapped counts between categories are strictly caught
  const todayAllowedCountsByCategory = new Map<string, Set<number>>();
  const todayAllAllowedCounts = new Set<number>();
  const todayUncategorizedAllowedCounts = new Set<number>();

  // Pass 1: collect all EXPLICIT numeric counts tied to their exact categories from today's recorded issues & teacher note
  for (const issue of todayRecordedIssues) {
    const issueCats = classifyMemoryDisciplineCategories(issue, false);
    const issueCounts = extractAllIssueCounts(issue);
    if (issueCats.length === 1 && issueCounts.length > 0) {
      for (const c of issueCounts) {
        addCountToCategoryMap(todayAllowedCountsByCategory, issueCats[0], c);
        todayAllAllowedCounts.add(c);
      }
    } else if (issueCounts.length > 0) {
      collectExplicitCountsFromText(
        issue,
        todayAllowedCountsByCategory,
        todayAllAllowedCounts,
        todayUncategorizedAllowedCounts,
        false
      );
    }
  }
  collectExplicitCountsFromText(
    todayTeacherNote,
    todayAllowedCountsByCategory,
    todayAllAllowedCounts,
    todayUncategorizedAllowedCounts,
    true
  );

  // Pass 2: for categories observed in today's recordedIssues/teacherNote WITHOUT any explicit numeric count,
  // allow implicit single occurrence `{1}` (so mentioning "1 lần" is accepted while inflating to "2 lần" is rejected).
  for (const cat of todayEvidenceCategoriesFromIssuesOrNote) {
    const existing = todayAllowedCountsByCategory.get(cat);
    if (!existing || existing.size === 0) {
      addCountToCategoryMap(todayAllowedCountsByCategory, cat, 1);
      todayAllAllowedCounts.add(1);
    }
  }
  // Uncategorized custom recorded issues without explicit numeric count also allow implicit single occurrence `{1}`
  for (const issue of todayRecordedIssues) {
    const issueCats = classifyMemoryDisciplineCategories(issue, false);
    const issueCounts = extractAllIssueCounts(issue);
    if (issueCats.length === 0 && issueCounts.length === 0) {
      todayUncategorizedAllowedCounts.add(1);
      todayAllAllowedCounts.add(1);
    }
  }

  const priorCategories = new Set<string>();
  for (const rawCat of params.priorIssueCategories || []) {
    const clean = String(rawCat || "").trim();
    if (clean) priorCategories.add(clean);
  }
  if (params.priorIssueCounts && typeof params.priorIssueCounts === "object") {
    for (const [cat, cnt] of Object.entries(params.priorIssueCounts)) {
      if (cat && Number(cnt) > 0) priorCategories.add(cat);
    }
  }
  if (priorMemoryExcerpt.trim()) {
    for (const rule of MEMORY_DISCIPLINE_BLEED_RULES) {
      if (rule.matchRegex.test(priorMemoryExcerpt)) {
        priorCategories.add(rule.id);
      }
    }
  }

  const priorCounts = new Set<number>();
  if (params.priorIssueCounts && typeof params.priorIssueCounts === "object") {
    for (const cnt of Object.values(params.priorIssueCounts)) {
      const n = Math.trunc(Number(cnt));
      if (Number.isInteger(n) && n >= 1) priorCounts.add(n);
    }
  }
  for (const c of extractAllIssueCounts(priorMemoryExcerpt)) {
    priorCounts.add(c);
  }

  const parsed = parseThreeBulletComment(commentNfc);
  const bodyWithoutHeader = stripExistingCheckpointHeaderLine(commentNfc);
  const fullBodyPlain = stripMarkdownBold(bodyWithoutHeader);
  const hasAnySectionHeader =
    parsed.hasStrengthsHeader || parsed.hasImprovementsHeader || parsed.hasActionPlanHeader;
  const improvementsPlain = stripMarkdownBold(parsed.improvements || "");
  const strengthsPlain = stripMarkdownBold(parsed.strengths || "");
  const actionPlanPlain = stripMarkdownBold(parsed.actionPlan || "");

  // 1. Check `+ ` bullets against today's recorded issues
  const plusLines = extractPlusIssueLines(bodyWithoutHeader);
  for (const line of plusLines) {
    if (isLegacyVerbatimQuickTagPlusLine(line)) continue;
    if (todayRecordedIssues.length === 0) {
      addReject(
        "MEMORY_INVENTED_PLUS_BULLET",
        `Nhận xét chứa dòng lỗi '+ ${line.plainLabel}' dù buổi học hôm nay không ghi nhận lỗi nào.`
      );
      break;
    }
    const lineCats = Array.from(
      new Set([
        ...classifyAllIssueCategories(line.plainLabel),
        ...classifyMemoryDisciplineCategories(line.plainLabel, false),
      ])
    );
    const unbackedCat = lineCats.find((c) => !todayAllowedCategories.has(c));
    if (unbackedCat) {
      addReject(
        "MEMORY_PRIOR_DISCIPLINE_BLEED",
        `Nhận xét lặp lại lỗi '${MEMORY_DISCIPLINE_CATEGORY_LABELS[unbackedCat] || unbackedCat}' không có trong dữ liệu buổi học hôm nay.`
      );
    }
  }

  // 2. Check prose in all 3 sections (plus unheadered fallback) for unbacked disciplinary issues & past-discipline recall
  for (const rule of MEMORY_DISCIPLINE_BLEED_RULES) {
    if (todayAllowedCategories.has(rule.id)) continue;

    if (hasAnySectionHeader) {
      if (proseMentionsCategoryUnnegated(improvementsPlain, rule)) {
        addReject(
          "MEMORY_PRIOR_DISCIPLINE_BLEED",
          `Phần Điểm cần cải thiện nêu lỗi '${MEMORY_DISCIPLINE_CATEGORY_LABELS[rule.id] || rule.id}' không được ghi nhận trong buổi học hôm nay.`
        );
        continue;
      }

      if (proseMentionsCategoryUnnegated(strengthsPlain, rule)) {
        addReject(
          "MEMORY_PRIOR_DISCIPLINE_BLEED",
          `Phần Điểm mạnh nhắc lỗi '${MEMORY_DISCIPLINE_CATEGORY_LABELS[rule.id] || rule.id}' không có trong buổi học hôm nay.`
        );
        continue;
      }

      if (proseMentionsCategoryUnnegated(actionPlanPlain, rule)) {
        addReject(
          "MEMORY_PRIOR_DISCIPLINE_BLEED",
          `Phần Lời khuyên nhắc khắc phục lỗi '${MEMORY_DISCIPLINE_CATEGORY_LABELS[rule.id] || rule.id}' không được ghi nhận trong buổi học hôm nay.`
        );
        continue;
      }
    } else if (proseMentionsCategoryUnnegated(fullBodyPlain, rule)) {
      addReject(
        "MEMORY_PRIOR_DISCIPLINE_BLEED",
        `Nhận xét nêu lỗi '${MEMORY_DISCIPLINE_CATEGORY_LABELS[rule.id] || rule.id}' không được ghi nhận trong buổi học hôm nay.`
      );
      continue;
    }

    // Even if framed as past recall (e.g., "so với lỗi chưa tập trung ở buổi trước"), block old disciplinary recall
    const clauses = fullBodyPlain.split(/[\n.!?]+/);
    for (const clause of clauses) {
      if (rule.matchRegex.test(clause) && MEMORY_PRIOR_RECALL_MARKER_RE.test(clause)) {
        addReject(
          "MEMORY_PRIOR_DISCIPLINE_BLEED",
          `Nhận xét nhắc lại lỗi kỷ luật '${MEMORY_DISCIPLINE_CATEGORY_LABELS[rule.id] || rule.id}' của buổi học trước khi buổi hôm nay không có dữ liệu liên quan.`
        );
        break;
      }
    }
  }

  // 2b. Generic past-discipline recall clauses when today has 0 discipline issues (e.g. "ở buổi trước con từng bị nhắc/mắc lỗi")
  if (
    !codes.includes("MEMORY_PRIOR_DISCIPLINE_BLEED") &&
    todayRecordedIssues.length === 0 &&
    todayAllowedCategories.size === 0 &&
    !MEMORY_PRIOR_RECALL_MARKER_RE.test(todayTeacherNote)
  ) {
    const clauses = fullBodyPlain.split(/[\n.!?]+/);
    for (const clause of clauses) {
      if (
        MEMORY_PRIOR_RECALL_MARKER_RE.test(clause) &&
        MEMORY_GENERIC_PAST_DISCIPLINE_RE.test(clause)
      ) {
        addReject(
          "MEMORY_PRIOR_DISCIPLINE_BLEED",
          "Nhận xét nhắc lại lỗi/nhắc nhở kỷ luật của buổi học trước dù buổi học hôm nay không ghi nhận lỗi nào."
        );
        break;
      }
    }
  }

  // 3. Check fault counts (digits, Vietnamese word numbers, `lần` / `lượt`) strictly PER CATEGORY across all 3 sections
  const checkSectionCounts = (sectionText: string, isImprovementsSection: boolean) => {
    const nfcSeg = String(sectionText || "").normalize("NFC");
    if (!nfcSeg.trim()) return;

    for (const hardSeg of nfcSeg.split(/[\n.!?]+/)) {
      if (!hardSeg.trim()) continue;
      const matches = extractVietnameseCountMatches(hardSeg, {
        skipHomePracticeFreq: !isImprovementsSection,
        skipLanNua: false,
      });

      for (let idx = 0; idx < matches.length; idx++) {
        const cur = matches[idx];
        const prevEnd = idx > 0 ? matches[idx - 1].end : 0;
        const nextStart = idx + 1 < matches.length ? matches[idx + 1].start : hardSeg.length;
        const associatedCats = findAssociatedCategoriesForCountMatch(
          hardSeg,
          cur.start,
          cur.end,
          prevEnd,
          nextStart,
          false
        );

        if (associatedCats.length > 0) {
          for (const cat of associatedCats) {
            const allowedForCat = todayAllowedCountsByCategory.get(cat);
            if (!allowedForCat || !allowedForCat.has(cur.n)) {
              addReject(
                "MEMORY_PRIOR_COUNT_LEAK",
                `Nhận xét nêu số lần '${cur.n} ${cur.unit}' cho lỗi '${MEMORY_DISCIPLINE_CATEGORY_LABELS[cat] || cat}' không khớp với dữ liệu quan sát buổi học hôm nay.`
              );
              return;
            }
          }
          continue;
        }

        // Exempt benign non-disciplinary "một lần nữa" in Strengths / Action Plan (e.g. "kiểm tra bài một lần nữa")
        const afterCur = hardSeg.slice(cur.end, cur.end + 16);
        if (!isImprovementsSection && cur.unit === "lần" && VI_LAN_NUA_SUFFIX_RE.test(afterCur)) {
          continue;
        }

        // Uncategorized count fallback: allow if present in today's counts; reject if disciplinary/prior
        if (todayAllAllowedCounts.has(cur.n) || todayUncategorizedAllowedCounts.has(cur.n)) {
          continue;
        }

        const windowStart = Math.max(0, cur.start - 60);
        const windowEnd = Math.min(hardSeg.length, cur.end + 40);
        const surrounding = hardSeg.slice(windowStart, windowEnd);
        const looksDisciplinaryOrPrior =
          isImprovementsSection ||
          priorCounts.has(cur.n) ||
          MEMORY_DISCIPLINE_BLEED_RULES.some((r) => r.matchRegex.test(surrounding)) ||
          /vi\s*phạm|nhắc\s*nhở|bị\s*nhắc|lỗi|buổi\s*trước/i.test(surrounding);

        if (looksDisciplinaryOrPrior) {
          addReject(
            "MEMORY_PRIOR_COUNT_LEAK",
            `Nhận xét nêu số lần '${cur.n} ${cur.unit}' không có trong dữ liệu quan sát buổi học hôm nay.`
          );
          return;
        }
      }
    }
  };

  if (hasAnySectionHeader) {
    checkSectionCounts(improvementsPlain, true);
    if (!codes.includes("MEMORY_PRIOR_COUNT_LEAK")) {
      checkSectionCounts(strengthsPlain, false);
    }
    if (!codes.includes("MEMORY_PRIOR_COUNT_LEAK")) {
      checkSectionCounts(actionPlanPlain, false);
    }
  } else {
    checkSectionCounts(fullBodyPlain, true);
  }

  // 4. Check overclaiming resolution without explicit today evidence
  const todayHasAbsoluteResolutionWord =
    /\b(?:hoan\s+toan|triet\s+de|bo\s+han|cham\s+dut\s+hoan\s+toan)\b/i.test(todayTeacherNoteNorm);

  if (!todayHasAbsoluteResolutionWord) {
    for (const rule of MEMORY_ABSOLUTE_OVERCLAIM_RULES) {
      if (rule.pattern.test(fullBodyPlain)) {
        addReject(
          "MEMORY_OVERCLAIM_RESOLVED",
          `Nhận xét khẳng định quá mức ("${rule.label}") khi ghi chú buổi học hôm nay không có bằng chứng xác nhận.`
        );
        break;
      }
    }
  }

  if (!codes.includes("MEMORY_OVERCLAIM_RESOLVED")) {
    const specificMatch = fullBodyPlain.match(MEMORY_SPECIFIC_RESOLUTION_CLAIM_RE);
    if (specificMatch) {
      const todayExplicitlyConfirmsImprovement =
        /\b(?:khac\s+phuc|khong\s+con|tap\s+trung\s+hon|dung\s+gio\s+hon|tien\s+bo\s+ve\s+ne\s+nep|cai\s+thien\s+tap\s+trung|het\s+mat\s+tap\s+trung|het\s+noi\s+chuyen)\b/i.test(
          todayTeacherNoteNorm
        );
      if (!todayExplicitlyConfirmsImprovement) {
        addReject(
          "MEMORY_OVERCLAIM_RESOLVED",
          `Nhận xét tự suy diễn con "${specificMatch[0].trim()}" khi ghi chú buổi hôm nay không ghi nhận sự khắc phục này.`
        );
      }
    }
  }

  return {
    valid: reasons.length === 0,
    reasons,
    codes,
  };
}

// Re-export spec constants for UI convenience
export { COMPETENCY_AREA_SPECS, LEGO_COMPETENCY_AREA_SPECS };
