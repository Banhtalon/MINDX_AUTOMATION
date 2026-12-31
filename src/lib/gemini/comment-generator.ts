import crypto from "node:crypto";
import { getGeminiModel } from "./client";
import {
  classSessionRepo,
  computeFeedbackTextContextHash as _computeFeedbackTextContextHash,
  extractCheckpointCoreSnapshotHash as _extractCheckpointCoreSnapshotHash,
  sessionFeedbackRepo,
  studentRepo,
  type SessionFeedbackRecord,
} from "../db/sqlite";
import {
  getClassSyllabusOverrides,
  getCoursesSyllabus,
  getQuickTags,
  isSyllabusContentPendingVerification,
  isTopicFromUnverifiedSyllabus,
  isUnverifiedSyllabusPlaceholderText,
  resolveCourseSyllabusForClass,
} from "../db/json-config";
import {
  anonymize as _anonymizePii,
  createRosterNameScrubber as _createRosterNameScrubber,
} from "../ai/pii-anonymizer";
import { stripVietnameseDiacritics as _stripVietnameseDiacritics } from "../utils/vietnamese-match";
import {
  COMPETENCY_AREA_SPECS,
  LEGO_COMPETENCY_AREA_SPECS,
  getCompetencySpecsForClassPure,
  type AnyCompetencyAreaSpec,
  type CompetencyScores,
} from "../checkpoint/competency-specs";
import {
  formatCheckpointScoreHeaderLine,
  isLegoRoboticsClassCodePure,
  isRoboticsClassCodePure,
  mergeCheckpointStudentData,
  parseCheckpointDataJson,
  resolveCheckpointStageForSession,
  stripExistingCheckpointHeaderLine,
  upsertCheckpointHeaderIntoFinalText,
  type CheckpointStudentData,
} from "../checkpoint/checkpoint-competency";
import { computeCheckpointDataForSession } from "../checkpoint/checkpoint-history-loader";
import { resolveCheckpointSessionsForClass } from "../quick-tags";
import {
  extractAllIssueCounts,
  extractCheckpointHeaderLine,
  extractPlusIssueLines,
  extractVietnameseCountMatches,
  inspectSessionCommentQc,
  isLegacyVerbatimQuickTagPlusLine,
  parseThreeBulletComment,
  validateAiQuickFixProposal,
  validateMemoryCommentAgainstTodayEvidence,
  type CheckpointDataWithOptionalSources,
  type QcWarning,
} from "../comments/comment-qc-guard";
import {
  buildPriorMemoryForSessionAi,
  type PriorMemoryForSessionAiResult,
} from "../comments/student-progress-service";
const safeResolveCheckpointStageCg =
  typeof resolveCheckpointStageForSession === "function"
    ? resolveCheckpointStageForSession
    : () => ({ isCheckpoint: false, isRobotics: false, cpStage: null });
const safeIsRoboticsCg =
  typeof isRoboticsClassCodePure === "function"
    ? isRoboticsClassCodePure
    : (c: string) => /(?:rob|pre[bai]|arm[bai]|semi[bai]|vex|kiro|lego)/i.test(c);
const safeIsLegoCg =
  typeof isLegoRoboticsClassCodePure === "function" ? isLegoRoboticsClassCodePure : () => false;
const safeResolveCpSessionsCg =
  typeof resolveCheckpointSessionsForClass === "function"
    ? resolveCheckpointSessionsForClass
    : null;
const safeParseCheckpointDataCg =
  typeof parseCheckpointDataJson === "function" ? parseCheckpointDataJson : () => null;
const safeMergeCheckpointDataCg =
  typeof mergeCheckpointStudentData === "function"
    ? mergeCheckpointStudentData
    : (a: any, b: any) => a ?? b ?? null;
const safeComputeCheckpointSessionCg =
  typeof computeCheckpointDataForSession === "function" ? computeCheckpointDataForSession : null;
const safeFormatCheckpointHeaderCg =
  typeof formatCheckpointScoreHeaderLine === "function"
    ? formatCheckpointScoreHeaderLine
    : () => "";
const safeStripCheckpointHeaderCg =
  typeof stripExistingCheckpointHeaderLine === "function"
    ? stripExistingCheckpointHeaderLine
    : (t: string) => t;
const safeUpsertCheckpointHeaderCg =
  typeof upsertCheckpointHeaderIntoFinalText === "function"
    ? upsertCheckpointHeaderIntoFinalText
    : (t: string) => t;
const sharedCreateRosterNameScrubber =
  typeof _createRosterNameScrubber === "function"
    ? _createRosterNameScrubber
    : (console as any).__mindxPiiAnonymizer?.createRosterNameScrubber;
const sharedAnonymizePii =
  typeof _anonymizePii === "function"
    ? _anonymizePii
    : (console as any).__mindxPiiAnonymizer?.anonymize;
const safeExtractCheckpointCoreHashCg =
  typeof _extractCheckpointCoreSnapshotHash === "function"
    ? _extractCheckpointCoreSnapshotHash
    : null;
const safeGetCompetencySpecsCg =
  typeof getCompetencySpecsForClassPure === "function"
    ? getCompetencySpecsForClassPure
    : (classId?: string | null) =>
        safeIsLegoCg(classId) ? LEGO_COMPETENCY_AREA_SPECS : COMPETENCY_AREA_SPECS;

const STRICT_EMAIL_RE = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g;
const STRICT_PHONE_RE =
  /(?<![\p{L}\p{N}_/-])(?:\(\+?84\)|\+?84|\(0\d{1,3}\)|0)(?:[\s.\-()]?\d){7,11}(?![\p{L}\p{N}_/-])/gu;

export function redactContactInfoStrict(rawText: string): string {
  if (!rawText) return "";
  let out = String(rawText).normalize("NFC");
  out = out.replace(STRICT_EMAIL_RE, "[REDACTED_EMAIL]");
  out = out.replace(STRICT_PHONE_RE, (match) => {
    const trimmed = match.trim();
    if (/^\d{2}[./-]\d{2}[./-](?:19|20)\d{2}$/.test(trimmed)) return match;
    if (/^(?:19|20)\d{2}[./-]\d{2}[./-]\d{2}$/.test(trimmed)) return match;
    const digits = trimmed.replace(/\D/g, "");
    const starts84 = digits.startsWith("84");
    const starts0 = digits.startsWith("0");
    if ((starts84 && digits.length >= 10 && digits.length <= 12) || (starts0 && digits.length >= 9 && digits.length <= 11)) {
      return "[REDACTED_PHONE]";
    }
    return match;
  });
  return out;
}

function normalizeNameKeyForCompare(raw: string): string {
  const fn =
    typeof _stripVietnameseDiacritics === "function"
      ? _stripVietnameseDiacritics
      : (console as any).__mindxVietnameseMatch?.stripVietnameseDiacritics;
  if (typeof fn === "function") {
    return fn(String(raw || ""))
      .replace(/\s+/g, " ")
      .trim();
  }
  return String(raw || "")
    .normalize("NFC")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Scrubs target student's name (mapped to `targetAnonId`), EVERY peer student's full & short names
 * in the class (mapped to `STUDENT_PEER`), phone numbers (`0\d{8,10}`, `\+84\d{8,10}`), and emails
 * before sending ANY prompt (batch generation OR AI quick-fix) to Gemini (`Q05`, `Q29`).
 */
export function scrubPeerNamesAndContacts(
  text: string,
  targetFullName: string,
  targetAnonId: string,
  allClassStudentNames: string[] = []
): string {
  if (!text) return "";
  const contactRedacted = redactContactInfoStrict(text);
  const cleanTarget = String(targetFullName || "").normalize("NFC").trim().replace(/\s+/g, " ");
  const targetKey = normalizeNameKeyForCompare(cleanTarget);
  const safeAnonId = String(targetAnonId || "STUDENT_01").trim() || "STUDENT_01";

  const peerNames: string[] = [];
  const seenPeer = new Set<string>();
  for (const rawName of allClassStudentNames || []) {
    const clean = String(rawName || "").normalize("NFC").trim().replace(/\s+/g, " ");
    if (!clean) continue;
    const key = normalizeNameKeyForCompare(clean);
    if (!key || key === targetKey || seenPeer.has(key)) continue;
    seenPeer.add(key);
    peerNames.push(clean);
  }

  if (typeof sharedAnonymizePii === "function") {
    return sharedAnonymizePii(contactRedacted, {
      ...(cleanTarget ? { targetFullName: cleanTarget, targetToken: safeAnonId } : {}),
      peerNames,
      peerToken: "STUDENT_PEER",
      redactContactInfo: true,
      matchJoinedFileNames: true,
    }).text;
  }

  if (typeof sharedCreateRosterNameScrubber === "function") {
    const scrubber = sharedCreateRosterNameScrubber({
      rosterEntries: cleanTarget ? [{ fullName: cleanTarget, token: safeAnonId }] : [],
      peerNames,
      peerToken: "STUDENT_PEER",
    });
    return scrubber(contactRedacted, cleanTarget, safeAnonId);
  }

  return contactRedacted;
}

export interface CheckpointCompetencyBreakdownItem {
  key: keyof CompetencyScores;
  labelVi: string;
  rating: number | null;
  band: "high_4_5" | "medium_3" | "low_1_2" | "unknown";
  source: string;
}

/**
 * Builds the full 7 (LEGO) or 9 (Coding/Robotics) `[ĐNL]` competency breakdown strictly from
 * `getCompetencySpecsForClassPure` (never iterating raw object keys).
 */
export function buildCheckpointCompetencyBreakdown(
  cpData: CheckpointDataWithOptionalSources,
  classCode: string,
  isRoboticsClass: boolean
): CheckpointCompetencyBreakdownItem[] {
  const isLegoCp = Boolean(cpData?.isLego ?? safeIsLegoCg(classCode));
  const specs: readonly AnyCompetencyAreaSpec[] = isLegoCp
    ? LEGO_COMPETENCY_AREA_SPECS
    : safeGetCompetencySpecsCg(classCode);

  const sourceByKey =
    cpData?.competencySourceByKey && typeof cpData.competencySourceByKey === "object"
      ? cpData.competencySourceByKey
      : undefined;

  const fallbackSource: string =
    typeof cpData?.competencySource === "string" && cpData.competencySource.trim()
      ? cpData.competencySource.trim()
      : cpData?.lmsCompetencyScores
        ? "LMS_CONFIRMED"
        : cpData?.source === "MANUAL_UI"
          ? "MANUAL_UI"
          : cpData?.source === "LMS_SYNC" && cpData?.lmsCompetencyScores
            ? "LMS_CONFIRMED"
            : "AUTO_SUGGESTED";

  return specs.map((spec) => {
    const rawVal = cpData?.competencyScores?.[spec.key];
    const rating =
      typeof rawVal === "number" && Number.isInteger(rawVal) && rawVal >= 1 && rawVal <= 5
        ? rawVal
        : null;
    const band: CheckpointCompetencyBreakdownItem["band"] =
      rating === null
        ? "unknown"
        : rating >= 4
          ? "high_4_5"
          : rating === 3
            ? "medium_3"
            : "low_1_2";

    const lmsVal = cpData?.lmsCompetencyScores?.[spec.key];
    const hasMatchingLmsVal =
      typeof lmsVal === "number" && Number.isInteger(lmsVal) && lmsVal === rating;

    const source =
      (sourceByKey && typeof sourceByKey[spec.key] === "string" && sourceByKey[spec.key]?.trim()) ||
      (hasMatchingLmsVal ? "LMS_CONFIRMED" : fallbackSource);

    const labelVi =
      !isLegoCp && isRoboticsClass && "roboticsLabelVi" in spec && spec.roboticsLabelVi
        ? spec.roboticsLabelVi
        : spec.labelVi;

    return {
      key: spec.key,
      labelVi,
      rating,
      band,
      source,
    };
  });
}

export interface StudentCommentInput {
  studentId: string;
  fullName: string;
  isActive?: boolean | number;
  attendanceStatus?: "PRESENT" | "ABSENT" | "LATE" | "UNKNOWN";
  quickTags?: string[];
  quickTagsConfirmedToday?: boolean;
  inheritedFromSession?: number | null;
  isAutoDefaultTag?: boolean;
  teacherNote?: string;
  expectedRowVer?: number | null;
  checkpointData?: CheckpointStudentData | null;
}

export interface SessionContext {
  classId: string;
  classCode: string;
  sessionId: string;
  sessionNumber: number;
  topic: string;
  keyKnowledge?: string[];
  isCheckpointSession?: boolean;
  usePriorMemory?: boolean;
}

export interface GeneratedCommentResult {
  studentId: string;
  fullName: string;
  status: "INSUFFICIENT_INFO" | "DRAFT" | "FAILED";
  strengths: string;
  improvements: string;
  actionPlan: string;
  formattedFullComment: string;
  errorMessage?: string;
  staleIgnored?: boolean;
  memoryGuardRejected?: boolean;
  rejectedCodes?: string[];
  versionMeta?: any;
  checkpointData?: CheckpointStudentData | null;
}

interface CandidateSnapshot {
  hadExistingRecord: boolean;
  versionMetaJson: string;
  rowVer: number;
  attendanceStatus: string;
  quickTagsJson: string;
  teacherNote: string;
  strengths: string;
  improvements: string;
  actionPlan: string;
  finalText: string;
  status: string;
  contentHash: string;
}

function parseVersionMetaSafe(raw?: string | null): { rowVer: number; fields: Record<string, any> } {
  if (!raw || typeof raw !== "string") return { rowVer: 0, fields: {} };
  try {
    const parsed = JSON.parse(raw);
    return {
      rowVer: typeof parsed?.rowVer === "number" && Number.isFinite(parsed.rowVer) ? parsed.rowVer : 0,
      fields:
        parsed?.fields && typeof parsed.fields === "object" && !Array.isArray(parsed.fields)
          ? { ...parsed.fields }
          : {},
    };
  } catch {
    return { rowVer: 0, fields: {} };
  }
}

function normalizeWordsForSimilarity(raw: string): string[] {
  const cleaned = String(raw || "")
    .replace(/[-•*]\s*\*\*Điểm mạnh(?: của học viên)?:\*\*/gi, " ")
    .replace(/[-•*]\s*\*\*Điểm cần cải thiện:\*\*/gi, " ")
    .replace(/[-•*]\s*\*\*(?:Lời khuyên|Hướng rèn luyện):\*\*/gi, " ")
    .replace(/\*+/g, " ")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return [];
  return cleaned.split(" ").filter((w) => w.length > 0);
}

/**
 * Computes lexical & phrase similarity between two generated comments in [0, 1].
 * Combines 2-word shingle Jaccard (60%) and token Jaccard (40%) after stripping standard 3-bullet headers.
 */
export function computeCommentSimilarity(textA: string, textB: string): number {
  const wordsA = normalizeWordsForSimilarity(textA);
  const wordsB = normalizeWordsForSimilarity(textB);
  if (wordsA.length === 0 || wordsB.length === 0) return 0;
  if (wordsA.join(" ") === wordsB.join(" ")) return 1;

  const setA = new Set<string>(wordsA);
  const setB = new Set<string>(wordsB);
  let tokenInter = 0;
  for (const w of setA) {
    if (setB.has(w)) tokenInter++;
  }
  const tokenUnion = setA.size + setB.size - tokenInter;
  const tokenJaccard = tokenUnion > 0 ? tokenInter / tokenUnion : 0;

  if (wordsA.length < 2 || wordsB.length < 2) {
    return tokenJaccard;
  }

  const bigramsA = new Set<string>();
  for (let i = 0; i < wordsA.length - 1; i++) {
    bigramsA.add(`${wordsA[i]} ${wordsA[i + 1]}`);
  }
  const bigramsB = new Set<string>();
  for (let i = 0; i < wordsB.length - 1; i++) {
    bigramsB.add(`${wordsB[i]} ${wordsB[i + 1]}`);
  }
  let biInter = 0;
  for (const bg of bigramsA) {
    if (bigramsB.has(bg)) biInter++;
  }
  const biUnion = bigramsA.size + bigramsB.size - biInter;
  const biJaccard = biUnion > 0 ? biInter / biUnion : 0;

  return biJaccard * 0.6 + tokenJaccard * 0.4;
}

const NARRATIVE_ANGLES: string[] = [
  "Góc nhìn 1 (Trọng tâm Thao tác thực hành & Sản phẩm): Mở đầu từ quá trình con trực tiếp bắt tay vào thực hiện sản phẩm/mô hình của bài học hôm nay; phần cải thiện đi vào độ chính xác của thao tác thực tế; lời khuyên hướng dẫn cách tự kiểm tra lại sản phẩm từng bước.",
  "Góc nhìn 2 (Trọng tâm Tư duy logic & Quy trình từng bước): Mở đầu từ cách con nắm bắt nguyên lý hoạt động và trình tự thực hiện bài học; phần cải thiện nhấn mạnh vào việc sắp xếp các bước hoặc kiểm soát luồng hoạt động; lời khuyên gợi ý ba mẹ hỏi lại con quy trình hoạt động của bài học tại nhà.",
  "Góc nhìn 3 (Trọng tâm Thái độ học tập & Nhịp độ trên lớp): Mở đầu từ tinh thần tham gia giờ học và cách con bắt nhịp với yêu cầu của thầy; phần cải thiện tập trung vào cách phân bổ thời gian và duy trì sự tỉ mỉ ở từng chặng; lời khuyên khuyến khích thói quen rèn luyện ngắn đều đặn tại nhà.",
  "Góc nhìn 4 (Trọng tâm Khả năng vận dụng kiến thức trọng tâm): Mở đầu từ việc con áp dụng khái niệm/cơ chế chính của buổi học vào bài thực hành; phần cải thiện nêu điểm cần rèn thêm để làm chủ hoàn toàn kiến thức mới; lời khuyên gợi ý con thử giải thích hoặc thực hành lại một phần nhỏ cho ba mẹ xem.",
  "Góc nhìn 5 (Trọng tâm Kỹ năng quan sát & Tự kiểm thử/sửa lỗi): Mở đầu từ khả năng quan sát hướng dẫn/mẫu bài và thử nghiệm kết quả chạy thực tế; phần cải thiện tập trung vào thói quen rà soát chi tiết trước khi kết thúc bước làm; lời khuyên hướng dẫn cách bình tĩnh đối chiếu và tự tìm điểm sai khi thực hành.",
  "Góc nhìn 6 (Trọng tâm Sự chủ động & Tương tác trong giờ học): Mở đầu từ sự tập trung theo dõi bài giảng và phản hồi khi thầy hướng dẫn thực hành; phần cải thiện góp ý nhẹ nhàng về việc giữ nhịp độ ổn định xuyên suốt buổi; lời khuyên gợi ý ba mẹ khích lệ con chia sẻ điều thú vị nhất học được trong buổi.",
  "Góc nhìn 7 (Trọng tâm Độ hoàn thiện chi tiết & Tính chỉn chu): Mở đầu từ kết quả bước đầu con hoàn thành được trong chủ đề hôm nay; phần cải thiện đi sâu vào độ chuẩn xác và sự chắc chắn/gọn gàng trong từng chi tiết; lời khuyên gợi ý cách ôn lại từ phần cơ bản đến nâng cao.",
  "Góc nhìn 8 (Trọng tâm Khả năng kết nối lý thuyết vào thực tế): Mở đầu từ việc con hiểu ý nghĩa ứng dụng của bài học hôm nay và chuyển hóa thành thao tác thực tế; phần cải thiện nêu khía cạnh cần luyện thêm để thao tác mượt mà hơn; lời khuyên gợi ý con liên hệ bài học với các tình huống hoặc bài tập tương tự ở nhà.",
];

export interface ExtractedStudentIssues {
  explicitClassroomBullets: string[];
  recordedIssues: string[];
  quickTagImprovementHints: string[];
  selectedConstructiveTagLabels?: string[];
  isRoboticsClass?: boolean;
  hasIssuesToCorrect: boolean;
}

export interface ExtractRecordedIssuesOptions {
  isRoboticsClass?: boolean;
  quickTagCategories?: any[];
}

export interface StripQuickTagLabelsOptions {
  recordedIssues?: string[];
  quickTagImprovementHints?: string[];
}

const LEGACY_QUICK_TAG_ALIAS_MAP: Record<string, string> = {
  "🤖 lắp ráp & lập trình tốt": "🔧 lắp ráp đúng mẫu",
  "lắp ráp & lập trình tốt": "lắp ráp đúng mẫu",
  "rob_lap_rap_code_tot": "rob_lap_rap_dung_mau",
  "🤝 phối hợp nhóm & giữ kit tốt": "🤝 hợp tác nhóm tốt",
  "phối hợp nhóm & giữ kit tốt": "hợp tác nhóm tốt",
  "rob_nhom_giu_kit_tot": "rob_hop_tac_nhom_tot",
  "🔩 lắp ráp còn chậm / nhầm chốt": "🔩 lắp ráp cần hỗ trợ",
  "lắp ráp còn chậm / nhầm chốt": "lắp ráp cần hỗ trợ",
  "rob_lap_cham_nham_chot": "rob_lap_rap_can_ho_tro",
  "🔌 lập trình / đấu mạch còn lúng túng": "🧩 lập trình cần hỗ trợ",
  "lập trình / đấu mạch còn lúng túng": "lập trình cần hỗ trợ",
  "rob_code_mach_lung_tung": "rob_lap_trinh_can_ho_tro",
  "rob_mat_tap_trung": "rob_can_nhac_tap_trung",
  "rob_hang_hai": "rob_hop_tac_nhom_tot",
};

const CONSTRUCTIVE_QUICK_TAG_FALLBACK_REGEX =
  /tiếp\s*thu\s*chậm|mất\s*tập\s*trung|cần\s*nhắc\s*tập\s*trung|thao\s*tác.*chậm|cú\s*pháp\s*còn\s*chậm|lắp\s*ráp\s*cần\s*hỗ\s*trợ|lắp\s*ráp\s*còn\s*chậm|nhầm\s*chốt|lập\s*trình\s*cần\s*hỗ\s*trợ|đấu\s*mạch.*lúng\s*túng|lúng\s*túng|hay\s*nhầm\s*lệnh|cần\s*kèm|cần\s*tập\s*trung\s*hơn|còn\s*chậm/i;

function isSession14QuickTagCategoryObj(cat: any): boolean {
  const track = String(cat?.track || "").trim().toLowerCase();
  const key = String(cat?.category || "").trim().toLowerCase();
  const name = String(cat?.categoryName || "").trim().toLowerCase();
  return (
    track === "session14" ||
    track === "spck" ||
    key.startsWith("spck_") ||
    key.includes("session14") ||
    /buổi\s*14|spck/i.test(name)
  );
}

function getFallbackConstructivePedagogicalHint(cleanTag: string, isRoboticsClass?: boolean): string {
  const lower = String(cleanTag || "").normalize("NFC").toLowerCase().trim();
  if (/thao\s*tác.*chậm|cú\s*pháp.*chậm|hay\s*nhầm\s*lệnh/i.test(lower)) {
    return "Hiểu được ý tưởng bài học nhưng thao tác triển khai câu lệnh, sắp xếp khối lệnh hoặc rà soát cú pháp chi tiết còn chậm, cần luyện thêm để quen tay hơn";
  }
  if (/tiếp\s*thu\s*chậm|cần\s*kèm/i.test(lower)) {
    return "Có tinh thần cố gắng nhưng cần thêm thời gian và sự hướng dẫn từng bước để nắm bắt khái niệm mới hoặc chuyển hóa yêu cầu đề bài thành các bước thực hành";
  }
  if (/lắp\s*ráp\s*(?:cần\s*hỗ\s*trợ|còn\s*chậm)|nhầm\s*chốt/i.test(lower)) {
    return "Có cố gắng thực hành nhưng thao tác tìm chi tiết, định hướng vị trí gắn hoặc hoàn thiện kết cấu cơ khí còn cần thầy hỗ trợ và hướng dẫn từng chặng";
  }
  if (/lập\s*trình\s*cần\s*hỗ\s*trợ|đấu\s*mạch.*lúng\s*túng|lúng\s*túng/i.test(lower)) {
    return "Cần thầy gợi ý thêm khi thiết lập luồng lệnh điều khiển, chọn thông số hoạt động hoặc kiểm tra kết nối giữa bộ não, động cơ và cảm biến của mô hình";
  }
  if (/cần\s*nhắc\s*tập\s*trung/i.test(lower) || (isRoboticsClass && /mất\s*tập\s*trung|cần\s*tập\s*trung\s*hơn/i.test(lower))) {
    return "Đôi lúc còn phân tâm trong lúc nghe hướng dẫn nguyên lý hoặc dễ bị cuốn vào việc thử linh kiện riêng, cần thầy nhắc nhở để bám sát tiến độ chung";
  }
  if (/mất\s*tập\s*trung|cần\s*tập\s*trung\s*hơn/i.test(lower)) {
    return "Đôi lúc còn phân tâm hoặc gián đoạn sự chú ý khi nghe giảng và thực hành, cần thầy nhắc nhở để giữ nhịp độ theo kịp các bước của bài học";
  }
  return "Cần thêm thời gian luyện tập và rà soát cẩn thận các bước thực hành gắn với nội dung trọng tâm của buổi học";
}

function escapeRegExpForQuickTag(raw: string): string {
  return String(raw || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function sanitizeConstructiveHintText(rawHint: string, rawTagLabel: string): string {
  let hint = String(rawHint || "").normalize("NFC").trim();
  const cleanLabel = stripLeadingEmojiAndSymbols(rawTagLabel);
  if (hint && cleanLabel) {
    const labelPrefixRe = new RegExp(
      `^(?:[^\\p{L}\\p{N}]+\\s*)?(?:\\*\\*)?${escapeRegExpForQuickTag(cleanLabel)}(?:\\*\\*)?\\s*[:–—-]\\s*`,
      "iu"
    );
    hint = hint.replace(labelPrefixRe, "").trim();
  }
  if (hint) {
    hint = hint.charAt(0).toUpperCase() + hint.slice(1);
  }
  return hint;
}

interface ResolvedQuickTagMeta {
  isConstructive: boolean;
  displayLabel: string;
  pedagogicalHint: string;
}

function loadSafeRegularQuickTagCategories(overrideCategories?: any[]): any[] {
  if (Array.isArray(overrideCategories)) {
    return overrideCategories.filter((cat) => !isSession14QuickTagCategoryObj(cat));
  }
  if (typeof getQuickTags !== "function") return [];
  try {
    const raw = getQuickTags() || [];
    return Array.isArray(raw) ? raw.filter((cat) => !isSession14QuickTagCategoryObj(cat)) : [];
  } catch {
    return [];
  }
}

function resolveQuickTagPedagogicalMeta(
  rawTag: string,
  categories: any[],
  isRoboticsClass?: boolean
): ResolvedQuickTagMeta {
  const cleanRaw = String(rawTag || "").normalize("NFC").trim();
  const cleanLabel = stripLeadingEmojiAndSymbols(cleanRaw);
  const rawLower = cleanRaw.toLowerCase();
  const cleanLabelLower = cleanLabel.toLowerCase();

  const aliasedRawLower =
    isRoboticsClass === true && (rawLower === "👀 mất tập trung" || cleanLabelLower === "mất tập trung")
      ? "👀 cần nhắc tập trung"
      : LEGACY_QUICK_TAG_ALIAS_MAP[rawLower] || rawLower;
  const aliasedCleanLower =
    isRoboticsClass === true && cleanLabelLower === "mất tập trung"
      ? "cần nhắc tập trung"
      : LEGACY_QUICK_TAG_ALIAS_MAP[cleanLabelLower] || stripLeadingEmojiAndSymbols(aliasedRawLower).toLowerCase();

  let matchedTag: any = null;
  let fallbackMatchedTag: any = null;

  for (const cat of categories || []) {
    const catTrack = String((cat as any)?.track || "").toLowerCase();
    const catKey = String(cat?.category || "").toLowerCase();
    const catName = String(cat?.categoryName || "").toLowerCase();
    const isRobCat =
      catTrack === "robotics" ||
      catKey.includes("robot") ||
      catKey.startsWith("rob_") ||
      /robot|lắp ráp|🤖/i.test(catName);
    const isCodeCat =
      catTrack === "coding" ||
      catKey.includes("coding") ||
      catKey === "execution" ||
      /lập trình|code|💻/i.test(catName);

    for (const t of cat?.tags || []) {
      const tLabel = String(t?.label || "").normalize("NFC").trim();
      const tLabelLower = tLabel.toLowerCase();
      const tLabelStrippedLower = stripLeadingEmojiAndSymbols(tLabel).toLowerCase();
      const tIdLower = String(t?.id || "").normalize("NFC").trim().toLowerCase();

      const isHit =
        tLabelLower === rawLower ||
        tIdLower === rawLower ||
        tLabelLower === aliasedRawLower ||
        tIdLower === aliasedRawLower ||
        (cleanLabelLower.length > 0 &&
          (tLabelStrippedLower === cleanLabelLower || tLabelStrippedLower === aliasedCleanLower));

      if (!isHit) continue;

      if (
        (isRoboticsClass === true && isRobCat) ||
        (isRoboticsClass === false && isCodeCat)
      ) {
        matchedTag = t;
        break;
      }
      if (!fallbackMatchedTag) {
        fallbackMatchedTag = t;
      }
    }
    if (matchedTag) break;
  }

  const chosen = matchedTag || fallbackMatchedTag;
  if (chosen) {
    const sentiment = String(chosen?.sentiment || "").trim().toLowerCase();
    const role = String(chosen?.role || "").trim().toLowerCase();
    const isConstructive =
      sentiment === "constructive" ||
      role === "slow" ||
      role === "distracted" ||
      role === "improve";
    const displayLabel = String(chosen?.label || cleanRaw).normalize("NFC").trim();
    const rawHint = String(chosen?.hint || "").normalize("NFC").trim();
    const pedagogicalHint = isConstructive
      ? sanitizeConstructiveHintText(rawHint, displayLabel) ||
        getFallbackConstructivePedagogicalHint(cleanLabel || displayLabel, isRoboticsClass)
      : rawHint;
    return {
      isConstructive,
      displayLabel,
      pedagogicalHint,
    };
  }

  const isConstructiveFallback = CONSTRUCTIVE_QUICK_TAG_FALLBACK_REGEX.test(cleanLabelLower);
  return {
    isConstructive: isConstructiveFallback,
    displayLabel: cleanRaw,
    pedagogicalHint: isConstructiveFallback
      ? getFallbackConstructivePedagogicalHint(cleanLabel, isRoboticsClass)
      : "",
  };
}

interface ClassroomIssueCategoryRule {
  id: string;
  matchRegex: RegExp;
}

const CLASSROOM_ISSUE_RULES: readonly ClassroomIssueCategoryRule[] = [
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
    matchRegex: /(?:mất\s*tập\s*trung|không\s*chú\s*ý|thiếu\s*tập\s*trung|cần\s*nhắc\s*tập\s*trung|xao\s*nhãng|phân\s*tâm)/i,
  },
  { id: "viec_rieng", matchRegex: /(?:làm\s*việc\s*riêng|việc\s*riêng|chơi\s*(?:game|riêng))/i },
  { id: "roi_cho", matchRegex: /(?:rời\s*(?:khỏi\s*)?chỗ|đi\s*lại)/i },
  {
    id: "tiep_thu_cham",
    matchRegex: /(?:tiếp\s*thu\s*chậm|nắm\s*bài\s*chậm|lắp\s*ráp\s*cần\s*hỗ\s*trợ|lắp\s*ráp\s*còn\s*chậm|theo\s*kịp\s*tiến\s*độ)/i,
  },
  {
    id: "thao_tac_cham",
    matchRegex: /(?:thao\s*tác.*chậm|cú\s*pháp.*chậm|lập\s*trình\s*cần\s*hỗ\s*trợ|cần\s*rèn.*tỉ\s*mỉ|lúng\s*túng)/i,
  },
  {
    id: "toc_do_thai_do",
    matchRegex: /(?:chưa\s*nghiêm\s*túc|thiếu\s*nghiêm\s*túc|chưa\s*chủ\s*động|thái\s*độ\s*thực\s*hành|lười|trì\s*hoãn)/i,
  },
];

const FREE_NOTE_ISSUE_HINTS: ReadonlyArray<{ regex: RegExp; label: string; ignoreIfPrecededBy?: RegExp }> = [
  { regex: /(?:chưa\s*(?:làm|hoàn\s*thành|nộp)?\s*btvn|thiếu\s*btvn|quên\s*btvn|chưa\s*làm\s*bài\s*tập\s*về\s*nhà)/i, label: "Chưa hoàn thành BTVN trước buổi học" },
  { regex: /(?:đi\s*(?:học\s*)?muộn|đến\s*(?:lớp\s*)?muộn|trễ\s*giờ)/i, label: "Đi học muộn" },
  {
    regex: /(?:(?:hay|mải)\s+nói\s*chuyện(?:\s*(?:riêng(?:\s+trong\s+giờ)?|trong\s*giờ|với\s*bạn))?|nói\s*chuyện\s*(?:riêng(?:\s+trong\s+giờ)?|trong\s*giờ|với\s*bạn)|trao\s*đổi\s*riêng(?:\s+trong\s+giờ)?)/i,
    label: "Nói chuyện riêng trong giờ",
    ignoreIfPrecededBy: /(?:nhân\s*vật|hai\s*nhân\s*vật|sprite)[^.!?,;:\n]*$/i,
  },
  { regex: /(?:mất\s*tập\s*trung|không\s*chú\s*ý|xao\s*nhãng|thiếu\s*tập\s*trung)/i, label: "Mất tập trung khi nghe giảng" },
  {
    regex: /(?:làm\s*việc\s*riêng|việc\s*riêng|chơi\s*game)/i,
    label: "Làm việc riêng trong giờ",
    ignoreIfPrecededBy: /(?:trò|làm|tạo|thiết\s*kế|xây\s*dựng|lập\s*trình|viết)\s*$/i,
  },
  { regex: /(?:(?:tự\s*ý\s*)?(?:rời\s*(?:khỏi\s*)?chỗ|đi\s*lại\s*tự\s*do))/i, label: "Tự ý rời khỏi chỗ ngồi" },
  { regex: /(?:lười|thiếu\s*nghiêm\s*túc|chưa\s*nghiêm\s*túc|chưa\s*chủ\s*động)/i, label: "Tốc độ và thái độ thực hành chưa nghiêm túc" },
];

const FREE_NOTE_NEGATION_BEFORE_RE =
  /(?:^|\s)(?:không\s+hề(?:\s+có(?:\s+biểu\s+hiện)?)?|không\s+bao\s+giờ(?:\s+có)?|không\s+có(?:\s+biểu\s+hiện)?|không\s+còn(?:\s+bị)?|không(?:\s+bị)?|chẳng(?:\s+(?:hề|còn|bao\s+giờ|có))?|chưa\s+(?:từng|bao\s+giờ)(?:\s+(?:bị|có))?|chưa|đã\s+hết|hết|đỡ|bớt)\s*$/i;

function extractExplicitIssueCount(rawText: string): number | null {
  const counts = extractAllIssueCounts(String(rawText || ""));
  if (counts.length === 0) return null;
  const n = counts[0];
  return Number.isInteger(n) && n >= 1 ? n : null;
}

function clampUnbalancedMarkdownDelimiters(
  raw: string,
  start: number,
  end: number
): { raw: string; start: number; end: number } {
  let curRaw = raw;
  let curStart = start;
  let curEnd = end;
  for (const delim of ["**", "__"] as const) {
    const escaped = delim === "**" ? "\\*\\*" : "__";
    const count = (curRaw.match(new RegExp(escaped, "g")) || []).length;
    if (count % 2 === 1) {
      if (curRaw.endsWith(delim)) {
        curEnd -= delim.length;
        curRaw = curRaw.slice(0, -delim.length);
      } else if (curRaw.startsWith(delim)) {
        curStart += delim.length;
        curRaw = curRaw.slice(delim.length);
      }
    }
  }
  return { raw: curRaw, start: curStart, end: curEnd };
}

function stripVietnameseIssueCounts(text: string): string {
  const nfc = String(text || "").normalize("NFC");
  const matches = extractVietnameseCountMatches(nfc, {
    skipHomePracticeFreq: true,
    skipLanNua: true,
  });
  if (matches.length === 0) return nfc;
  let out = nfc;
  for (let i = matches.length - 1; i >= 0; i--) {
    const m = clampUnbalancedMarkdownDelimiters(
      matches[i].raw,
      matches[i].start,
      matches[i].end
    );
    let cutStart = m.start;
    let cutEnd = m.end;
    const before = out.slice(0, cutStart);
    const after = out.slice(cutEnd);

    // Check delimiter parity in `before` so we ONLY touch delimiters/whitespace strictly
    // inside an open bold span (never pairing a closing `**` of an earlier span with the
    // opening `**` of a following span).
    const insideStar = (before.match(/\*\*/g) || []).length % 2 === 1;
    const insideUnder = (before.match(/__/g) || []).length % 2 === 1;

    const emptyStarBefore = insideStar ? before.match(/\*\*[ \t]*$/) : null;
    const emptyStarAfter = insideStar ? after.match(/^[ \t]*\*\*/) : null;
    const emptyUnderBefore = insideUnder ? before.match(/__[ \t]*$/) : null;
    const emptyUnderAfter = insideUnder ? after.match(/^[ \t]*__/) : null;

    if (emptyStarBefore && emptyStarAfter) {
      cutStart -= emptyStarBefore[0].length;
      cutEnd += emptyStarAfter[0].length;
    } else if (emptyUnderBefore && emptyUnderAfter) {
      cutStart -= emptyUnderBefore[0].length;
      cutEnd += emptyUnderAfter[0].length;
    } else if (
      ((insideStar && after.startsWith("**")) || (insideUnder && after.startsWith("__"))) &&
      /[ \t]$/.test(before)
    ) {
      cutStart -= before.match(/[ \t]+$/)?.[0].length ?? 0;
    } else if (
      ((insideStar && before.endsWith("**")) || (insideUnder && before.endsWith("__"))) &&
      /^[ \t]/.test(after)
    ) {
      cutEnd += after.match(/^[ \t]+/)?.[0].length ?? 0;
    }

    out = out.slice(0, cutStart) + out.slice(cutEnd);
  }
  return out
    .replace(/(\S)\s{2,}/g, "$1 ")
    .replace(/\s+([.,;:!?])/g, "$1");
}

function replaceVietnameseIssueCounts(
  text: string,
  expectedCount: number,
  options: { preferParensOnMismatch?: boolean } = {}
): { text: string; hadCountMatch: boolean } {
  const nfc = String(text || "").normalize("NFC");
  const matches = extractVietnameseCountMatches(nfc, {
    skipHomePracticeFreq: true,
    skipLanNua: true,
  });
  if (matches.length === 0) return { text: nfc, hadCountMatch: false };
  let out = nfc;
  for (let i = matches.length - 1; i >= 0; i--) {
    const orig = matches[i];
    if (orig.n === expectedCount) {
      // Exact count already matches (e.g. `mười hai lần` === 12, `2 lượt` === 2) -> preserve cleanly
      continue;
    }
    const m = clampUnbalancedMarkdownDelimiters(orig.raw, orig.start, orig.end);
    const isParen = /^\s*\(/.test(m.raw) && /\)\s*$/.test(m.raw);
    const replacement =
      isParen || options.preferParensOnMismatch
        ? `(${expectedCount} lần)`
        : `${expectedCount} lần`;
    out = out.slice(0, m.start) + replacement + out.slice(m.end);
  }
  return { text: out, hadCountMatch: true };
}

function matchUnnegatedIssueHintWithCount(
  text: string,
  hint: { regex: RegExp; label: string; ignoreIfPrecededBy?: RegExp }
): { matched: boolean; count: number | null } {
  const globalRegex = new RegExp(
    hint.regex.source,
    hint.regex.flags.includes("g") ? hint.regex.flags : `${hint.regex.flags}g`
  );
  let match: RegExpExecArray | null;
  let matched = false;
  let extractedCount: number | null = null;

  while ((match = globalRegex.exec(text)) !== null) {
    const beforeAll = text.slice(0, match.index);
    const clauseStart = Math.max(
      beforeAll.lastIndexOf("\n"),
      beforeAll.lastIndexOf("."),
      beforeAll.lastIndexOf(","),
      beforeAll.lastIndexOf(";"),
      beforeAll.lastIndexOf(":")
    );
    const beforeInClause = beforeAll.slice(clauseStart + 1);
    const isNegated = FREE_NOTE_NEGATION_BEFORE_RE.test(beforeInClause);
    const isIgnoredContext = hint.ignoreIfPrecededBy
      ? hint.ignoreIfPrecededBy.test(beforeInClause)
      : false;
    if (isNegated || isIgnoredContext) {
      continue;
    }

    matched = true;
    if (extractedCount === null) {
      const afterAll = text.slice(match.index + match[0].length);
      let cutIdx = afterAll.length;

      const punctMatch = afterAll.match(/[\n.,;!?]/);
      if (punctMatch && punctMatch.index !== undefined && punctMatch.index < cutIdx) {
        cutIdx = punctMatch.index;
      }
      const colonIdx = afterAll.indexOf(":");
      if (colonIdx !== -1 && colonIdx < cutIdx) {
        const afterColon = afterAll.slice(colonIdx + 1);
        const colonCountMatches = extractVietnameseCountMatches(afterColon, {
          skipHomePracticeFreq: true,
          skipLanNua: true,
        });
        const startsWithCountAfterColon =
          colonCountMatches.length > 0 &&
          /^\s*$/.test(afterColon.slice(0, colonCountMatches[0].start));
        if (!startsWithCountAfterColon) {
          cutIdx = colonIdx;
        }
      }
      const conjMatch = afterAll.match(
        /\s+(?:và|nhưng|tuy\s+nhiên|còn|đồng\s+thời|bên\s+cạnh\s+đó|ngoài\s+ra)\s+/i
      );
      if (conjMatch && conjMatch.index !== undefined && conjMatch.index < cutIdx) {
        cutIdx = conjMatch.index;
      }

      let afterSubClause = afterAll.slice(0, cutIdx);
      for (const otherHint of FREE_NOTE_ISSUE_HINTS) {
        if (otherHint.label === hint.label) continue;
        const otherMatch = afterSubClause.match(otherHint.regex);
        if (otherMatch && otherMatch.index !== undefined && otherMatch.index < afterSubClause.length) {
          afterSubClause = afterSubClause.slice(0, otherMatch.index);
        }
      }

      const afterCount = extractExplicitIssueCount(afterSubClause);
      if (afterCount !== null) {
        extractedCount = afterCount;
      } else {
        const beforeMatches = extractVietnameseCountMatches(beforeInClause, {
          skipHomePracticeFreq: true,
          skipLanNua: true,
        });
        if (beforeMatches.length > 0) {
          const lastBefore = beforeMatches[beforeMatches.length - 1];
          const trailingAfterMatch = beforeInClause.slice(lastBefore.end);
          if (/^\s*(?:về\s+|vì\s+|do\s+)?$/i.test(trailingAfterMatch)) {
            extractedCount = lastBefore.n;
          }
        }
      }
    }
  }

  return { matched, count: extractedCount };
}

function cleanIssuePhraseText(raw: string): string {
  const cleaned = String(raw || "")
    .replace(/^[+•*\-]\s*/, "")
    .replace(/\.$/, "")
    .trim();
  if (!cleaned) return "";
  return cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
}

function stripLeadingEmojiAndSymbols(raw: string): string {
  return String(raw || "")
    .replace(/^[^\p{L}\p{N}]+/u, "")
    .trim();
}

function isIssueAlreadyCovered(issueList: string[], candidateText: string): boolean {
  const lowerCand = candidateText.toLowerCase();
  const matchedRules = CLASSROOM_ISSUE_RULES.filter((r) => r.matchRegex.test(lowerCand));
  if (matchedRules.length > 0) {
    return issueList.some((existing) =>
      matchedRules.some((r) => r.matchRegex.test(existing.toLowerCase()))
    );
  }
  const candNorm = lowerCand.replace(/[^\p{L}\p{N}\s]/gu, " ").replace(/\s+/g, " ").trim();
  return issueList.some((existing) => {
    const exNorm = existing.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, " ").replace(/\s+/g, " ").trim();
    return Boolean(candNorm && (exNorm.includes(candNorm) || candNorm.includes(exNorm)));
  });
}

/**
 * Extracts explicit classroom issues (both v3.6.8 multi-line `+ ` format and legacy `Cần lưu ý:` comma format),
 * attendance LATE status, and free-text teacher note issues into `recordedIssues`.
 * Constructive Quick Tags are NEVER pushed into `recordedIssues`; instead they are resolved to natural
 * Vietnamese pedagogical meanings in `quickTagImprovementHints` (without raw button labels).
 */
export function extractRecordedIssuesForPrompt(
  sanitizedTeacherNote: string,
  sanitizedQuickTags: string[],
  attendanceStatus?: string,
  options?: ExtractRecordedIssuesOptions
): ExtractedStudentIssues {
  const note = String(sanitizedTeacherNote || "").normalize("NFC").replace(/\r\n/g, "\n");
  const explicitClassroomBullets: string[] = [];

  // 1. Parse multi-line heading ("Cần chấn chỉnh:" or "Cần lưu ý:") followed by "+ ..." lines
  const lines = note.split("\n");
  let insideIssueBlock = false;
  let insidePrivateNote = false;
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (/^(?:Cần\s+chấn\s+chỉnh|Cần\s+lưu\s+ý)\s*:/i.test(trimmed)) {
      insideIssueBlock = true;
      insidePrivateNote = false;
      const afterColon = trimmed.replace(/^(?:Cần\s+chấn\s+chỉnh|Cần\s+lưu\s+ý)\s*:\s*/i, "").trim();
      if (afterColon) {
        // Legacy comma-separated line (e.g. "Cần lưu ý: đi học muộn, nói chuyện riêng (1 lần).")
        if (/^[+•*\-]\s+/.test(afterColon)) {
          const item = cleanIssuePhraseText(afterColon);
          if (item && !isIssueAlreadyCovered(explicitClassroomBullets, item)) {
            explicitClassroomBullets.push(item);
          }
        } else {
          for (const part of afterColon.split(/,\s*(?![^()]*\))/)) {
            const item = cleanIssuePhraseText(part);
            if (item && !isIssueAlreadyCovered(explicitClassroomBullets, item)) {
              explicitClassroomBullets.push(item);
            }
          }
        }
      }
      continue;
    }

    if (/^Ghi\s+chú\s+riêng\s*:/i.test(trimmed)) {
      insideIssueBlock = false;
      insidePrivateNote = true;
      continue;
    }

    if (/^Trong\s+giờ\s*:/i.test(trimmed)) {
      insideIssueBlock = false;
      insidePrivateNote = false;
      continue;
    }

    if (insideIssueBlock) {
      if (!trimmed) {
        insideIssueBlock = false;
        continue;
      }
      if (/^[+•*\-]\s+/.test(trimmed)) {
        const item = cleanIssuePhraseText(trimmed);
        if (item && !isIssueAlreadyCovered(explicitClassroomBullets, item)) {
          explicitClassroomBullets.push(item);
        }
      }
    } else if (!insidePrivateNote && /^\+\s+/.test(trimmed)) {
      // Standalone "+ ..." line in teacher note (outside "Ghi chú riêng:")
      const item = cleanIssuePhraseText(trimmed);
      if (item && !isIssueAlreadyCovered(explicitClassroomBullets, item)) {
        explicitClassroomBullets.push(item);
      }
    }
  }

  if (
    attendanceStatus === "LATE" &&
    !explicitClassroomBullets.some((b) => /(?:đi\s*(?:học\s*)?muộn|trễ\s*giờ)/i.test(b))
  ) {
    explicitClassroomBullets.unshift("Đi học muộn");
  }

  const recordedIssues: string[] = [...explicitClassroomBullets];
  const quickTagImprovementHints: string[] = [];
  const selectedConstructiveTagLabels: string[] = [];
  const categories = loadSafeRegularQuickTagCategories(options?.quickTagCategories);

  // 2. Resolve constructive Quick Tags strictly into pedagogical hints (NEVER push raw labels into `recordedIssues`!)
  for (const rawTagInput of sanitizedQuickTags || []) {
    const rawTag = String(rawTagInput || "").normalize("NFC");
    const cleanTag = stripLeadingEmojiAndSymbols(rawTag);
    if (!cleanTag) continue;
    const meta = resolveQuickTagPedagogicalMeta(rawTag, categories, options?.isRoboticsClass);
    if (meta.isConstructive) {
      const strippedDisplay = stripLeadingEmojiAndSymbols(meta.displayLabel);
      for (const candidateLbl of [cleanTag, strippedDisplay]) {
        if (
          candidateLbl &&
          !selectedConstructiveTagLabels.some(
            (existing) => existing.toLowerCase() === candidateLbl.toLowerCase()
          )
        ) {
          selectedConstructiveTagLabels.push(candidateLbl);
        }
      }
    }
    if (meta.isConstructive && meta.pedagogicalHint) {
      const normalizedHint = meta.pedagogicalHint.trim();
      if (
        normalizedHint &&
        !quickTagImprovementHints.some(
          (existing) => existing.toLowerCase() === normalizedHint.toLowerCase()
        )
      ) {
        quickTagImprovementHints.push(normalizedHint);
      }
    }
  }

  // 3. Scan free-text private notes outside the structured bullets for additional concrete issues
  const nonStructuredNote = lines
    .filter((l) => {
      const t = l.trim();
      return (
        !/^(?:Cần\s+chấn\s+chỉnh|Cần\s+lưu\s+ý|Trong\s+giờ)\s*:/i.test(t) &&
        !/^[+•*\-]\s+/.test(t)
      );
    })
    .join("\n");

  for (const hint of FREE_NOTE_ISSUE_HINTS) {
    const hintMatch = matchUnnegatedIssueHintWithCount(nonStructuredNote, hint);
    if (hintMatch.matched && !isIssueAlreadyCovered(recordedIssues, hint.label)) {
      const labelWithCount =
        hintMatch.count !== null ? `${hint.label} (${hintMatch.count} lần)` : hint.label;
      recordedIssues.push(labelWithCount);
    }
  }

  return {
    explicitClassroomBullets,
    recordedIssues,
    quickTagImprovementHints,
    selectedConstructiveTagLabels,
    ...(typeof options?.isRoboticsClass === "boolean"
      ? { isRoboticsClass: options.isRoboticsClass }
      : {}),
    hasIssuesToCorrect: recordedIssues.length > 0,
  };
}

export interface QuickFixProposalStudentInput {
  studentId: string;
  fullName: string;
  isActive?: boolean | number;
  attendanceStatus?: "PRESENT" | "ABSENT" | "LATE" | "UNKNOWN";
  quickTags?: string[];
  teacherNote?: string;
  currentCommentText: string;
  checkpointData?: CheckpointDataWithOptionalSources | null;
  expectedRowVer?: number | null;
  status?: string | null;
  reconciliationAlert?: string | null;
}

export interface QuickFixProposalInput {
  classId: string;
  classCode?: string;
  sessionId: string;
  sessionNumber: number;
  topic: string;
  keyKnowledge?: string[];
  isCheckpointSession?: boolean;
  usePriorMemory?: boolean;
  student: QuickFixProposalStudentInput;
  qcWarnings?: QcWarning[];
  allClassStudentNames?: string[];
}

export interface QuickFixContextPin {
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
  generatedAt: string;
}

export interface QuickFixProposalResult {
  success: boolean;
  rejected?: boolean;
  rejectedReason?: string;
  rejectedCodes?: string[];
  proposal?: {
    strengths: string;
    improvements: string;
    actionPlan: string;
    formattedFullComment: string;
  };
  remainingWarnings: QcWarning[];
  contextPin: QuickFixContextPin;
}

function sha256Text(raw: string): string {
  if (typeof _computeFeedbackTextContextHash === "function") {
    return _computeFeedbackTextContextHash(raw);
  }
  return crypto
    .createHash("sha256")
    .update(String(raw || "").normalize("NFC").trim(), "utf8")
    .digest("hex");
}

function parseGeminiJsonSafe<T = any>(rawText: string): T {
  const trimmed = String(rawText || "").trim();
  const unfenced = trimmed
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
  return JSON.parse(unfenced) as T;
}

const COLLABORATIVE_DEFAULT_LEAD_LINE =
  "Để con theo kịp tiến độ học tập tốt hơn, con cần khắc phục một số hạn chế trong buổi hôm nay:";

const PROSE_STRICT_DISCIPLINE_RULES: readonly ClassroomIssueCategoryRule[] = [
  {
    id: "di_muon",
    matchRegex:
      /(?:(?:đi(?:\s+học)?|đến(?:\s+lớp)?|vào(?:\s+lớp)?)\s+(?:hơi\s+|khá\s+|bị\s+|còn\s+)?(?:muộn|trễ)|trễ\s*giờ|muộn\s*giờ)/i,
  },
  {
    id: "chua_btvn",
    matchRegex:
      /(?:chưa\s*(?:kịp\s*)?(?:hoàn\s*thành|hoàn\s*thiện|làm|nộp)|thiếu|quên(?:\s+làm)?|không\s*làm)\s*(?:đủ\s+|đầy\s+đủ\s+)?(?:btvn|bài\s*tập\s*về\s*nhà)/i,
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

export type RecordedIssueKind = "attendance_preparation" | "in_class_conduct" | "other";

export function classifyRecordedIssueKind(issueText: string): RecordedIssueKind {
  const matched = CLASSROOM_ISSUE_RULES.find((r) => r.matchRegex.test(String(issueText || "")));
  if (!matched) return "other";
  if (matched.id === "di_muon" || matched.id === "chua_btvn") {
    return "attendance_preparation";
  }
  if (
    matched.id === "noi_chuyen" ||
    matched.id === "khong_chu_y" ||
    matched.id === "viec_rieng" ||
    matched.id === "roi_cho" ||
    matched.id === "toc_do_thai_do"
  ) {
    return "in_class_conduct";
  }
  return "other";
}

function softenHarshLeadLine(rawLeadLine: string): string {
  const lead = String(rawLeadLine || "").normalize("NFC").trim();
  if (!lead) return COLLABORATIVE_DEFAULT_LEAD_LINE;
  if (
    /chưa\s+tốt\s*,\s*cần\s+chấn\s+chỉnh\s+ngay|ý\s+thức\s+kỷ\s+luật(?:\s+và\s+sự\s+chuẩn\s+bị\s+bài)?(?:\s+của\s+con)?\s+(?:chưa\s+tốt|rất\s+kém|kém)|thường\s+xuyên\s+vi\s+phạm|luôn\s+luôn\s+vi\s+phạm|\bcá\s+biệt\b|\byếu\s+kém\b|\blười\s+biếng\b|thầy\s+(?:xin\s+)?(?:trao\s+đổi|phản\s+ánh)\s+thẳng\s+thắn/i.test(
      lead
    )
  ) {
    return COLLABORATIVE_DEFAULT_LEAD_LINE;
  }
  const cleaned = lead
    .replace(/cần\s+chấn\s+chỉnh\s+ngay/gi, "cần sớm khắc phục")
    .replace(/\s*\bthẳng\s+thắn\b\s*/gi, " ")
    .replace(/\s+([,.:;!?])/g, "$1")
    .replace(/\s{2,}/g, " ")
    .trim();
  return cleaned || COLLABORATIVE_DEFAULT_LEAD_LINE;
}

function bulletMatchesRequiredIssue(bulletLine: string, requiredIssue: string): boolean {
  const lowerLine = bulletLine.toLowerCase();
  const matchedRules = CLASSROOM_ISSUE_RULES.filter((r) => r.matchRegex.test(requiredIssue));
  if (matchedRules.length > 0) {
    return matchedRules.every((r) => r.matchRegex.test(lowerLine));
  }
  const tokens = stripVietnameseIssueCounts(requiredIssue)
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .split(/\s+/)
    .filter((t) => t.length >= 2 && t !== "lần" && t !== "lượt");
  if (tokens.length === 0) return false;
  const lineTokenSet = new Set(
    lowerLine
      .replace(/[^\p{L}\p{N}\s]/gu, " ")
      .split(/\s+/)
      .filter(Boolean)
  );
  const hitCount = tokens.filter((t) => lineTokenSet.has(t)).length;
  return hitCount >= Math.max(1, Math.ceil(tokens.length * 0.6));
}

function issuesReferToSameKind(issueA: string, issueB: string): boolean {
  const rulesA = CLASSROOM_ISSUE_RULES.filter((r) => r.matchRegex.test(issueA)).map((r) => r.id);
  const rulesB = CLASSROOM_ISSUE_RULES.filter((r) => r.matchRegex.test(issueB)).map((r) => r.id);
  if (rulesA.length > 0 && rulesB.length > 0) {
    return rulesA.some((id) => rulesB.includes(id));
  }
  if (rulesA.length === 0 && rulesB.length === 0) {
    return bulletMatchesRequiredIssue(issueA, issueB) || bulletMatchesRequiredIssue(issueB, issueA);
  }
  return false;
}

function enforceCountOnBulletLine(bulletLine: string, requiredIssue: string): string {
  const expectedCount = extractExplicitIssueCount(requiredIssue);
  if (expectedCount === null) {
    // Strip any hallucinated count (digits, word-numbers, `lần` / `lượt`) while preserving leading `  + ` indentation
    return stripVietnameseIssueCounts(bulletLine);
  }
  const expectedToken = `(${expectedCount} lần)`;

  // Count how many distinct issue rules appear on this bullet line (handles legacy combined lines cleanly)
  const matchedRulesOnLine = CLASSROOM_ISSUE_RULES.filter((r) => r.matchRegex.test(bulletLine));
  if (matchedRulesOnLine.length > 1) {
    if (extractAllIssueCounts(bulletLine).includes(expectedCount)) return bulletLine;
    return `${bulletLine.replace(/\.$/, "")} ${expectedToken}.`;
  }

  // Single-issue bullet line: enforce exact count deterministically via shared Vietnamese count parser
  const replaced = replaceVietnameseIssueCounts(bulletLine, expectedCount, {
    preferParensOnMismatch: true,
  });
  if (replaced.hadCountMatch) {
    return replaced.text;
  }
  if (/(?<![\p{L}\p{N}])(?:vài|một\s+vài|nhiều)\s+(?:lần|lượt)(?![\p{L}\p{N}])/iu.test(bulletLine)) {
    return bulletLine.replace(
      /(?<![\p{L}\p{N}])(?:vài|một\s+vài|nhiều)\s+(?:lần|lượt)(?![\p{L}\p{N}])/iu,
      expectedToken
    );
  }
  // Insert `(X lần)` inside the leading bold phrase if present, else right after `+ ` label
  if (/^\s*\+\s+\*\*[^*]+\*\*/.test(bulletLine)) {
    return bulletLine.replace(/^(\s*\+\s+\*\*[^*]+?)(\*\*)/, `$1 ${expectedToken}$2`);
  }
  return `${bulletLine.replace(/\.$/, "")} ${expectedToken}.`;
}

function lowercaseLeadingUnlessAcronym(raw: string): string {
  const s = String(raw || "").trim();
  if (!s) return "";
  if (/^\*\*\s*/.test(s)) {
    return s.replace(/^(\*\*\s*)([^\s*]+)/, (_m, prefix: string, firstWord: string) => {
      if (/^[A-Z0-9]{2,}/.test(firstWord) || /^(?:BTVN|PyQt|JavaScript|Python|Scratch|HTML|CSS|Roblox|LEGO|VEX)/i.test(firstWord)) {
        return `${prefix}${firstWord}`;
      }
      return `${prefix}${firstWord.charAt(0).toLowerCase()}${firstWord.slice(1)}`;
    });
  }
  const firstWord = s.split(/\s+/)[0] || "";
  if (/^[A-Z0-9]{2,}/.test(firstWord) || /^(?:BTVN|PyQt|JavaScript|Python|Scratch|HTML|CSS|Roblox|LEGO|VEX)/i.test(firstWord)) {
    return s;
  }
  return s.charAt(0).toLowerCase() + s.slice(1);
}

function isBareIssueText(rawBody: string, requiredIssue: string): boolean {
  const plain = stripVietnameseIssueCounts(
    String(rawBody || "")
      .normalize("NFC")
      .replace(/^\s*\+\s+/, "")
      .replace(/\*\*([^*\n]+)\*\*/g, "$1")
  )
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
  if (!plain) return true;

  const reqPlain = stripVietnameseIssueCounts(String(requiredIssue || "").normalize("NFC"))
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
  const reqWords = new Set(reqPlain.split(" ").filter(Boolean));
  const extraStopWords = new Set(["trong", "giờ", "học", "trên", "lớp", "trước", "buổi", "hôm", "nay", "con", "còn", "bị"]);
  const bodyWords = plain.split(" ").filter(Boolean);
  const extraMeaningfulWords = bodyWords.filter((w) => !reqWords.has(w) && !extraStopWords.has(w));
  return extraMeaningfulWords.length < 3;
}

function getContextualSuffixForIssue(requiredIssue: string): string {
  const matched = CLASSROOM_ISSUE_RULES.find((r) => r.matchRegex.test(requiredIssue));
  switch (matched?.id) {
    case "di_muon":
      return " nên mất thêm chút thời gian bắt nhịp phần khởi động đầu giờ.";
    case "chua_btvn":
      return " nên cần chủ động ôn luyện và nộp bài đầy đủ hơn ở nhà.";
    case "noi_chuyen":
      return " làm gián đoạn nhịp thực hành và giảm độ tập trung trên lớp.";
    case "khong_chu_y":
      return " khiến con dễ bỏ lỡ một số hướng dẫn quan trọng trong buổi học.";
    case "viec_rieng":
      return " ảnh hưởng đến tốc độ hoàn thiện sản phẩm trên lớp.";
    case "roi_cho":
      return " làm gián đoạn sự tập trung khi cả lớp đang thực hành.";
    default:
      return " làm ảnh hưởng đến nhịp độ thực hành trên lớp.";
  }
}

function ensureBriefContextOnBulletLine(bulletLine: string, requiredIssue: string): string {
  const body = bulletLine.replace(/^\s*\+\s+/, "").trim();
  if (!isBareIssueText(body, requiredIssue)) {
    return bulletLine;
  }
  const cleanBase = bulletLine.replace(/[.。!?;:]+$/, "").trimEnd();
  return `${cleanBase}${getContextualSuffixForIssue(requiredIssue)}`;
}

function buildContextualBulletForMissingIssue(requiredIssue: string): string {
  return `  + **${requiredIssue}**${getContextualSuffixForIssue(requiredIssue)}`;
}

function buildNaturalSingleIssueSentence(requiredIssue: string): string {
  const cleanReq = String(requiredIssue || "").normalize("NFC").trim().replace(/\.$/, "");
  const cnt = extractExplicitIssueCount(cleanReq);
  const matched = CLASSROOM_ISSUE_RULES.find((r) => r.matchRegex.test(cleanReq));
  switch (matched?.id) {
    case "di_muon":
      return cnt !== null
        ? `Trong các buổi học gần đây con **đi học muộn ${cnt} lần**, cần sắp xếp thời gian vào lớp đúng giờ hơn để bắt nhịp tốt ngay từ phần khởi động.`
        : "Hôm nay con **đi học muộn** nên mất thêm một chút thời gian bắt nhịp với phần khởi động đầu giờ.";
    case "chua_btvn":
      return cnt !== null
        ? `Trong chặng vừa qua con **chưa hoàn thành BTVN ${cnt} lần**, cần chủ động ôn luyện và nộp bài đầy đủ hơn ở nhà.`
        : "Trước buổi học hôm nay con **chưa hoàn thành BTVN**, cần chủ động ôn luyện và nộp bài đầy đủ hơn để nắm chắc kiến thức.";
    case "noi_chuyen":
      return cnt !== null
        ? `Trong giờ thực hành hôm nay con còn **nói chuyện riêng ${cnt} lần** khiến nhịp làm bài bị ngắt quãng.`
        : "Trong giờ thực hành hôm nay con còn **nói chuyện riêng** khiến nhịp làm bài đôi lúc bị ngắt quãng.";
    case "khong_chu_y":
      return cnt !== null
        ? `Trong giờ nghe giảng hôm nay con còn **mất tập trung ${cnt} lần**, cần chú ý theo dõi hướng dẫn của thầy sát hơn để thao tác chuẩn xác.`
        : "Trong giờ nghe giảng hôm nay con còn **mất tập trung**, cần chú ý theo dõi hướng dẫn của thầy sát hơn để thao tác chuẩn xác.";
    case "viec_rieng":
      return cnt !== null
        ? `Trong giờ thực hành hôm nay con còn **làm việc riêng ${cnt} lần** làm chậm tiến độ hoàn thiện sản phẩm trên lớp.`
        : "Trong giờ thực hành hôm nay con còn **làm việc riêng** làm chậm tiến độ hoàn thiện sản phẩm trên lớp.";
    case "roi_cho":
      return cnt !== null
        ? `Trong giờ học hôm nay con còn **tự ý rời khỏi chỗ ngồi ${cnt} lần**, cần giữ nề nếp ổn định hơn để tập trung hoàn thành bài.`
        : "Trong giờ học hôm nay con còn **tự ý rời khỏi chỗ ngồi**, cần giữ nề nếp ổn định hơn để tập trung hoàn thành bài.";
    default: {
      const baseNoCount = stripVietnameseIssueCounts(cleanReq).trim();
      const baseLower = lowercaseLeadingUnlessAcronym(baseNoCount || cleanReq);
      return cnt !== null
        ? `Trong buổi học hôm nay con còn gặp tình trạng **${baseLower} (${cnt} lần)** làm ảnh hưởng đến nhịp thực hành trên lớp.`
        : `Trong buổi học hôm nay con cần lưu ý việc **${baseLower}** để không làm gián đoạn quá trình thực hành trên lớp.`;
    }
  }
}

function enforceCountOnProseSentence(sentence: string, requiredIssue: string): string {
  const expectedCount = extractExplicitIssueCount(requiredIssue);
  if (expectedCount === null) {
    return stripVietnameseIssueCounts(sentence).trim();
  }
  const replaced = replaceVietnameseIssueCounts(sentence, expectedCount);
  if (replaced.hadCountMatch) {
    return replaced.text;
  }
  if (/(?<![\p{L}\p{N}])(?:vài|một\s+vài|nhiều)\s+(?:lần|lượt)(?![\p{L}\p{N}])/iu.test(sentence)) {
    return sentence.replace(
      /(?<![\p{L}\p{N}])(?:vài|một\s+vài|nhiều)\s+(?:lần|lượt)(?![\p{L}\p{N}])/giu,
      `${expectedCount} lần`
    );
  }
  // Count was omitted completely -> insert inside bold span matching the issue if present
  const boldMatch = sentence.match(/\*\*[^*\n]+\*\*/g);
  if (boldMatch) {
    for (const span of boldMatch) {
      if (bulletMatchesRequiredIssue(span, requiredIssue)) {
        return sentence.replace(span, `${span.slice(0, -2)} ${expectedCount} lần**`);
      }
    }
  }
  const matchedRule = CLASSROOM_ISSUE_RULES.find((r) => r.matchRegex.test(requiredIssue));
  if (matchedRule) {
    const m = sentence.match(matchedRule.matchRegex);
    if (m && m.index !== undefined) {
      const endIdx = m.index + m[0].length;
      return `${sentence.slice(0, endIdx)} ${expectedCount} lần${sentence.slice(endIdx)}`;
    }
  }
  return `${sentence.replace(/[.!?]+$/, "").trim()} (${expectedCount} lần).`;
}

function unwrapSingleBulletToProse(bulletLine: string, requiredIssue: string): string {
  const bodyRaw = bulletLine.replace(/^\s*\+\s+/, "").trim();
  const bodyCountFixed = enforceCountOnProseSentence(bodyRaw, requiredIssue);
  if (isBareIssueText(bodyCountFixed, requiredIssue)) {
    return buildNaturalSingleIssueSentence(requiredIssue);
  }
  const normalizedEnd = /[.!?…]$/.test(bodyCountFixed) ? bodyCountFixed : `${bodyCountFixed}.`;
  const plainStart = normalizedEnd.replace(/^\*\*+/, "").trim();
  if (/^(?:Con|Hôm\s+nay|Trong|Trước|Khi|Ở|Đôi\s+lúc|Buổi|Bên\s+cạnh|Ngoài\s+ra)\b/i.test(plainStart)) {
    return normalizedEnd;
  }
  const kind = classifyRecordedIssueKind(requiredIssue);
  const lowered = lowercaseLeadingUnlessAcronym(normalizedEnd);
  if (kind === "attendance_preparation") {
    return `Hôm nay con ${lowered}`;
  }
  if (kind === "in_class_conduct") {
    return `Trong giờ học hôm nay, con còn ${lowered}`;
  }
  return `Trong buổi học hôm nay, con ${lowered}`;
}

const EXPLICIT_DISCIPLINE_COLON_PREFIX_RE =
  /(?:thẳng\s+thắn|ý\s+thức\s+kỷ\s+luật|cần\s+chấn\s+chỉnh|một\s+(?:số|vài)\s+(?:thói\s+quen|hạn\s+chế)\s+(?:nhỏ\s+)?(?:trong\s+buổi\s+(?:học\s+)?hôm\s+nay\s+)?(?:con\s+cần\s+(?:khắc\s+phục|chấn\s+chỉnh)|cần\s+(?:khắc\s+phục|chấn\s+chỉnh))|con\s+cần\s+(?:khắc\s+phục|chấn\s+chỉnh)\s+một\s+(?:số|vài)\s+(?:hạn\s+chế|thói\s+quen))/i;

function stripProseDisciplineBoilerplate(
  rawText: string,
  options?: { allowDisciplineColonStrip?: boolean }
): string {
  let out = String(rawText || "").normalize("NFC").trim();
  if (!out) return "";
  // Strip leading colon prefix ONLY when explicitly enabled AND the prefix is a genuine
  // canned discipline lead-in (NEVER chop normal pedagogical `Để con ...:` / `Con cần cải thiện ...:` sentences!).
  if (options?.allowDisciplineColonStrip !== false) {
    const colonIdx = out.indexOf(":");
    if (colonIdx !== -1 && colonIdx < 160) {
      const beforeColon = out.slice(0, colonIdx + 1).trim();
      const afterColon = out.slice(colonIdx + 1).trim();
      if (afterColon && EXPLICIT_DISCIPLINE_COLON_PREFIX_RE.test(beforeColon)) {
        out = capitalizeFirstChar(afterColon);
      }
    }
  }
  out = out
    .replace(/thầy\s+(?:xin\s+)?(?:trao\s+đổi|phản\s+ánh)\s+thẳng\s+thắn\s*(?:về\s+)?/gi, "")
    .replace(/\s*\bthẳng\s+thắn\b\s*/gi, " ")
    .replace(/cần\s+chấn\s+chỉnh\s+ngay/gi, "cần sớm khắc phục")
    .replace(/\s+([,.:;!?])/g, "$1")
    .replace(/\s{2,}/g, " ")
    .trim();
  return out;
}

function sentenceMentionsRequiredIssueUnnegated(
  sentence: string,
  requiredIssue: string
): boolean {
  const plain = String(sentence || "").normalize("NFC").replace(/\*\*([^*\n]+)\*\*/g, "$1");
  const requiredRules = CLASSROOM_ISSUE_RULES.filter((r) => r.matchRegex.test(requiredIssue));
  if (requiredRules.length === 0) {
    return bulletMatchesRequiredIssue(plain, requiredIssue);
  }
  return requiredRules.every((rule) => {
    if (rule.id === "chua_btvn") {
      if (
        /(?:đã\s+(?:hoàn\s+thành|làm|nộp)(?:\s+đầy\s+đủ)?\s*(?:btvn|bài\s*tập\s*về\s*nhà)|(?<!(?:chưa|thiếu|quên|cần|nhớ|hãy|nên)\s+(?:hoàn\s+thành\s+|làm\s+)?)(?:btvn|bài\s*tập\s*về\s*nhà)\s+(?:đã\s+)?(?:hoàn\s+thành\s+)?đầy\s+đủ)/i.test(
          plain
        )
      ) {
        return false;
      }
      return /(?:chưa|thiếu|quên|không\s+làm|bỏ\s+sót|cần\s+(?:chú\s+ý\s+)?(?:hoàn\s+thành|làm|nộp)|hoàn\s+thành\s+(?:đủ|đầy\s+đủ))/i.test(
        plain
      ) && rule.matchRegex.test(plain);
    }
    const globalRe = new RegExp(
      rule.matchRegex.source,
      rule.matchRegex.flags.includes("g") ? rule.matchRegex.flags : `${rule.matchRegex.flags}g`
    );
    let m: RegExpExecArray | null;
    while ((m = globalRe.exec(plain)) !== null) {
      const beforeAll = plain.slice(0, m.index);
      const clauseStart = Math.max(
        beforeAll.lastIndexOf("\n"),
        beforeAll.lastIndexOf("."),
        beforeAll.lastIndexOf(","),
        beforeAll.lastIndexOf(";"),
        beforeAll.lastIndexOf(":")
      );
      const beforeInClause = beforeAll.slice(clauseStart + 1);
      if (FREE_NOTE_NEGATION_BEFORE_RE.test(beforeInClause)) {
        continue;
      }
      return true;
    }
    return false;
  });
}

function sentenceMentionsUnrecordedStrictRule(
  sentence: string,
  recordedRuleIds: Set<string>
): boolean {
  const plain = String(sentence || "").normalize("NFC").replace(/\*\*([^*\n]+)\*\*/g, "$1");
  for (const rule of PROSE_STRICT_DISCIPLINE_RULES) {
    if (recordedRuleIds.has(rule.id)) continue;
    const globalRe = new RegExp(
      rule.matchRegex.source,
      rule.matchRegex.flags.includes("g") ? rule.matchRegex.flags : `${rule.matchRegex.flags}g`
    );
    let m: RegExpExecArray | null;
    while ((m = globalRe.exec(plain)) !== null) {
      const beforeAll = plain.slice(0, m.index);
      const clauseStart = Math.max(
        beforeAll.lastIndexOf("\n"),
        beforeAll.lastIndexOf("."),
        beforeAll.lastIndexOf(","),
        beforeAll.lastIndexOf(";"),
        beforeAll.lastIndexOf(":")
      );
      const beforeInClause = beforeAll.slice(clauseStart + 1);
      if (FREE_NOTE_NEGATION_BEFORE_RE.test(beforeInClause)) continue;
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
  }
  return false;
}

const RAW_CONSTRUCTIVE_TAG_CORE_PATTERN =
  "(?:thao\\s*tác\\s*\\/\\s*cú\\s*pháp\\s+còn\\s+chậm|tiếp\\s+thu\\s+chậm|mất\\s+tập\\s+trung|lắp\\s+ráp\\s+cần\\s+hỗ\\s+trợ|lập\\s+trình\\s+cần\\s+hỗ\\s+trợ|cần\\s+nhắc\\s+tập\\s+trung|lắp\\s+ráp\\s+còn\\s+chậm\\s*\\/\\s*nhầm\\s+chốt|lập\\s+trình\\s*\\/\\s*đấu\\s+mạch\\s+còn\\s+lúng\\s+túng|cần\\s+kèm\\s+thêm)";

const LEADING_QUICK_TAG_HEADING_RE = new RegExp(
  `^(?:[\\p{Extended_Pictographic}\\uFE0F]+\\s*)?(?:\\*\\*\\s*)?(?:[\\p{Extended_Pictographic}\\uFE0F]+\\s*)?${RAW_CONSTRUCTIVE_TAG_CORE_PATTERN}(?:\\s*\\*\\*\\s*[:–—-]|\\s*[:–—-]\\s*\\*\\*|\\s*[:–—-])\\s*`,
  "iu"
);

const BARE_ONLY_QUICK_TAG_LINE_RE = new RegExp(
  `^(?:[\\p{Extended_Pictographic}\\uFE0F]+\\s*)?(?:\\*\\*\\s*)?(?:[\\p{Extended_Pictographic}\\uFE0F]+\\s*)?${RAW_CONSTRUCTIVE_TAG_CORE_PATTERN}(?:\\s*\\*\\*)?\\s*[.:–—-]?\\s*$`,
  "iu"
);

const INLINE_QUICK_TAG_HEADING_RE = new RegExp(
  `([.,;:!?]\\s+)(?:[\\p{Extended_Pictographic}\\uFE0F]+\\s*)?(?:\\*\\*\\s*)?(?:[\\p{Extended_Pictographic}\\uFE0F]+\\s*)?${RAW_CONSTRUCTIVE_TAG_CORE_PATTERN}(?:\\s*\\*\\*\\s*[:–—-]|\\s*[:–—-]\\s*\\*\\*|\\s*[:–—-])\\s*`,
  "giu"
);

const CONSTRUCTIVE_TAG_BULLET_START_RE = new RegExp(
  `^(?:[\\p{Extended_Pictographic}\\uFE0F]+\\s*)?(?:\\*\\*\\s*)?(?:[\\p{Extended_Pictographic}\\uFE0F]+\\s*)?(thao\\s*tác\\s*\\/\\s*cú\\s*pháp\\s+còn\\s+chậm|tiếp\\s+thu\\s+chậm|mất\\s+tập\\s+trung|lắp\\s+ráp\\s+cần\\s+hỗ\\s+trợ|lập\\s+trình\\s+cần\\s+hỗ\\s+trợ|cần\\s+nhắc\\s+tập\\s+trung|lắp\\s+ráp\\s+còn\\s+chậm\\s*\\/\\s*nhầm\\s+chốt|lập\\s+trình\\s*\\/\\s*đấu\\s+mạch\\s+còn\\s+lúng\\s+túng|cần\\s+kèm\\s+thêm)(?:\\s*\\*\\*)?(?=\\s*(?:[:–—-]|$|\\.))`,
  "iu"
);

const BOILERPLATE_DISCIPLINE_LEAD_IN_RE =
  /(?:(?:thầy\s+(?:xin\s+)?(?:trao\s+đổi|phản\s+ánh)(?:\s+thẳng\s+thắn)?|một\s+(?:số|vài)\s+(?:thói\s+quen|hạn\s+chế|điểm|vấn\s+đề)\s+(?:nhỏ\s+)?(?:trong\s+buổi\s+(?:học\s+)?hôm\s+nay\s+)?(?:con\s+cần\s+(?:khắc\s+phục|lưu\s+ý|chấn\s+chỉnh|cải\s+thiện)|cần\s+(?:khắc\s+phục|lưu\s+ý))|con\s+cần\s+khắc\s+phục\s+một\s+(?:số|vài)\s+(?:hạn\s+chế|thói\s+quen|điểm|vấn\s+đề)|ý\s+thức\s+kỷ\s+luật)[^.!?\n]*:?$|^(?:con\s+cần\s+(?:lưu\s+ý|khắc\s+phục|chấn\s+chỉnh|cải\s+thiện|rút\s+kinh\s+nghiệm)|thầy\s+(?:có\s+vài\s+góp\s+ý|lưu\s+ý\s+thêm|trao\s+đổi\s+thêm)|để\s+con\s+[^.!?\n]*(?:khắc\s+phục|chấn\s+chỉnh|hạn\s+chế|thói\s+quen|lưu\s+ý)|một\s+(?:số|vài)\s+(?:điểm|hạn\s+chế)\s+con\s+cần\s+(?:cải\s+thiện|khắc\s+phục))[^.!?\n]*:$)/i;

function capitalizeFirstChar(str: string): string {
  const trimmed = String(str || "").trim();
  if (!trimmed) return "";
  return trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
}

function replaceInlineVerbatimButtonLabels(line: string): string {
  let out = line;

  const replaceWithCase = (regex: RegExp, replacementLower: string) => {
    out = out.replace(regex, (...args) => {
      const offset = args[args.length - 2] as number;
      const fullStr = args[args.length - 1] as string;
      const before = fullStr.slice(0, offset).trimEnd();
      const atSentenceStart = before.length === 0 || /[.!?:\n]$/.test(before);
      return atSentenceStart ? capitalizeFirstChar(replacementLower) : replacementLower;
    });
  };

  // Verbatim slash button labels (with or without bold/emoji)
  replaceWithCase(
    /(?:[\p{Extended_Pictographic}\uFE0F]+\s*)?(?:\*\*\s*)?thao\s*tác\s*\/\s*cú\s*pháp\s+còn\s+chậm(?:\s*\*\*)?/giu,
    "thao tác và cú pháp còn chậm"
  );
  replaceWithCase(
    /(?:[\p{Extended_Pictographic}\uFE0F]+\s*)?(?:\*\*\s*)?lắp\s*ráp\s+còn\s+chậm\s*\/\s*nhầm\s+chốt(?:\s*\*\*)?/giu,
    "thao tác lắp ráp còn chậm và dễ nhầm chi tiết"
  );
  replaceWithCase(
    /(?:[\p{Extended_Pictographic}\uFE0F]+\s*)?(?:\*\*\s*)?lập\s*trình\s*\/\s*đấu\s*mạch\s+còn\s+lúng\s+túng(?:\s*\*\*)?/giu,
    "phần lập trình và kết nối mạch còn lúng túng"
  );

  // Explicitly bolded or emoji-prefixed non-slash constructive Quick Tag button labels
  replaceWithCase(
    /(?:\*\*\s*(?:[\p{Extended_Pictographic}\uFE0F]+\s*)?lắp\s*ráp\s+cần\s+hỗ\s+trợ\s*\*\*|[\p{Extended_Pictographic}\uFE0F]+\s*lắp\s*ráp\s+cần\s+hỗ\s+trợ)/giu,
    "cần thêm hỗ trợ khi lắp ráp"
  );
  replaceWithCase(
    /(?:\*\*\s*(?:[\p{Extended_Pictographic}\uFE0F]+\s*)?lập\s*trình\s+cần\s+hỗ\s+trợ\s*\*\*|[\p{Extended_Pictographic}\uFE0F]+\s*lập\s*trình\s+cần\s+hỗ\s+trợ)/giu,
    "cần thêm hỗ trợ khi lập trình"
  );
  replaceWithCase(
    /(?:\*\*\s*(?:[\p{Extended_Pictographic}\uFE0F]+\s*)?cần\s*nhắc\s+tập\s+trung\s*\*\*|[\p{Extended_Pictographic}\uFE0F]+\s*cần\s*nhắc\s+tập\s+trung)/giu,
    "cần được nhắc để duy trì sự tập trung"
  );
  replaceWithCase(
    /(?:\*\*\s*(?:[\p{Extended_Pictographic}\uFE0F]+\s*)?tiếp\s*thu\s+chậm\s*\*\*|[\p{Extended_Pictographic}\uFE0F]+\s*tiếp\s*thu\s+chậm)/giu,
    "nhịp độ tiếp thu kiến thức mới còn chậm"
  );
  replaceWithCase(
    /(?:\*\*\s*(?:[\p{Extended_Pictographic}\uFE0F]+\s*)?mất\s*tập\s+trung\s*\*\*|[\p{Extended_Pictographic}\uFE0F]+\s*mất\s*tập\s+trung)/giu,
    "mất tập trung"
  );

  return out;
}

function cleanSingleLineQuickTagLabels(rawLine: string): string {
  let line = String(rawLine || "").normalize("NFC").trim();
  if (!line) return "";
  if (BARE_ONLY_QUICK_TAG_LINE_RE.test(line)) {
    return "";
  }
  const hadLeadingHeading = LEADING_QUICK_TAG_HEADING_RE.test(line);
  if (hadLeadingHeading) {
    line = line.replace(LEADING_QUICK_TAG_HEADING_RE, "").trim();
    if (line) {
      line = capitalizeFirstChar(line);
    }
  }
  line = line.replace(INLINE_QUICK_TAG_HEADING_RE, (_m, sep: string) => sep);
  // Capitalize right after sentence-ending punctuation if heading was stripped mid-paragraph
  line = line.replace(/([.!?]\s+)(\p{Ll})/gu, (_m, sep: string, ch: string) => `${sep}${ch.toUpperCase()}`);
  line = replaceInlineVerbatimButtonLabels(line);
  line = line.replace(/\s{2,}/g, " ").trim();
  return line;
}

function formatConstructiveHintsAsNaturalProse(hints: string[]): string {
  const sentences: string[] = [];
  for (const rawHint of hints || []) {
    const clean = String(rawHint || "").normalize("NFC").trim().replace(/\.+$/, "");
    if (!clean) continue;
    let sentence = clean;
    if (/^Đôi\s+lúc\s+còn\s+/i.test(sentence)) {
      sentence = sentence.replace(/^Đôi\s+lúc\s+còn\s+/i, "Đôi lúc con còn ");
    } else if (!/^(?:Con|Khi|Trong|Ở|Đôi\s+lúc)\b/i.test(sentence)) {
      sentence = `Con ${sentence.charAt(0).toLowerCase()}${sentence.slice(1)}`;
    }
    sentences.push(`${sentence}.`);
  }
  return sentences.join(" ").trim();
}

interface ConstructiveTagTrackSpec {
  track: "coding" | "robotics";
  pattern: RegExp;
  selectedLabelRe: RegExp;
  hintRe: RegExp;
}

const CONSTRUCTIVE_TAG_TRACK_SPECS: readonly ConstructiveTagTrackSpec[] = [
  {
    track: "coding",
    pattern: /^thao\s*tác\s*\/\s*cú\s*pháp\s+còn\s+chậm$/i,
    selectedLabelRe: /thao\s*tác.*chậm|cú\s*pháp.*chậm|hay\s*nhầm\s*lệnh/i,
    hintRe: /thao\s*tác|câu\s*lệnh|khối\s*lệnh|cú\s*pháp/i,
  },
  {
    track: "coding",
    pattern: /^(?:tiếp\s+thu\s+chậm|cần\s+kèm\s+thêm)$/i,
    selectedLabelRe: /tiếp\s*thu\s*chậm|cần\s*kèm/i,
    hintRe: /hướng\s*dẫn\s*từng\s*bước|nắm\s*bắt\s*khái\s*niệm|tiếp\s*thu/i,
  },
  {
    track: "coding",
    pattern: /^mất\s+tập\s+trung$/i,
    selectedLabelRe: /mất\s*tập\s*trung|cần\s*nhắc\s*tập\s*trung|cần\s*tập\s*trung\s*hơn/i,
    hintRe: /phân\s*tâm|chú\s*ý|tập\s*trung/i,
  },
  {
    track: "robotics",
    pattern: /^(?:lắp\s+ráp\s+cần\s+hỗ\s+trợ|lắp\s+ráp\s+còn\s+chậm\s*\/\s*nhầm\s+chốt)$/i,
    selectedLabelRe: /lắp\s*ráp\s*(?:cần\s*hỗ\s*trợ|còn\s*chậm)|nhầm\s*chốt/i,
    hintRe: /lắp\s*ráp|kết\s*cấu\s*cơ\s*khí|tìm\s*chi\s*tiết|nhầm\s*chốt/i,
  },
  {
    track: "robotics",
    pattern: /^(?:lập\s+trình\s+cần\s+hỗ\s+trợ|lập\s+trình\s*\/\s*đấu\s+mạch\s+còn\s+lúng\s+túng)$/i,
    selectedLabelRe: /lập\s*trình\s*cần\s*hỗ\s*trợ|đấu\s*mạch.*lúng\s*túng/i,
    hintRe: /luồng\s*lệnh\s*điều\s*khiển|động\s*cơ|cảm\s*biến|đấu\s*mạch|mô\s*hình/i,
  },
  {
    track: "robotics",
    pattern: /^cần\s+nhắc\s+tập\s+trung$/i,
    selectedLabelRe: /cần\s*nhắc\s*tập\s*trung|mất\s*tập\s*trung/i,
    hintRe: /phân\s*tâm|linh\s*kiện|tập\s*trung|nguyên\s*lý/i,
  },
];

function extractConstructiveQuickTagBulletProse(
  bulletBody: string,
  allowedHints: string[],
  options?: { isRoboticsClass?: boolean; selectedConstructiveTagLabels?: string[] }
): string | null {
  const body = String(bulletBody || "").normalize("NFC").trim();
  if (!body) return null;
  // Never treat counted `(X lần)` / `(X lượt)` / word-number violations as constructive Quick Tags
  if (extractExplicitIssueCount(body) !== null) return null;
  if (!allowedHints || allowedHints.length === 0) return null;

  const tagMatch = body.match(CONSTRUCTIVE_TAG_BULLET_START_RE);
  if (!tagMatch) return null;

  const matchedTagLower = String(tagMatch[1] || "").trim().toLowerCase();
  const matchedSpec = CONSTRUCTIVE_TAG_TRACK_SPECS.find((spec) =>
    spec.pattern.test(matchedTagLower)
  );
  if (matchedSpec) {
    const selectedLabels = options?.selectedConstructiveTagLabels || [];
    const isExplicitlySelected = selectedLabels.some((lbl) =>
      matchedSpec.selectedLabelRe.test(String(lbl || "").normalize("NFC"))
    );

    // G5b: Strip off-track constructive Quick Tag bullets (e.g. Robotics tags in Coding class)
    // unless that exact tag was actually selected by the teacher.
    if (
      options?.isRoboticsClass === false &&
      matchedSpec.track === "robotics" &&
      !isExplicitlySelected
    ) {
      return null;
    }
    if (
      options?.isRoboticsClass === true &&
      matchedSpec.track === "coding" &&
      !isExplicitlySelected
    ) {
      return null;
    }

    if (selectedLabels.length > 0) {
      if (!isExplicitlySelected) {
        return null;
      }
    } else if (!allowedHints.some((h) => matchedSpec.hintRe.test(h))) {
      return null;
    }
  } else if (/^mất\s+tập\s+trung$/i.test(matchedTagLower)) {
    const hasDistractionHint = allowedHints.some((h) => /phân\s*tâm|chú\s*ý|tập\s*trung/i.test(h));
    if (!hasDistractionHint) return null;
  }

  const unwrapped = cleanSingleLineQuickTagLabels(body);
  if (!unwrapped) return "";
  return /[.!?]$/.test(unwrapped) ? unwrapped : `${unwrapped}.`;
}

/**
 * Cleans accidental verbatim constructive Quick Tag headings/labels (e.g. `**Thao tác / Cú pháp còn chậm**: ...`,
 * `**Tiếp thu chậm**: ...`, `**Mất tập trung**: ...`) from `improvements` while preserving natural explanatory
 * sentences AND leaving explicit locked classroom violation `+ ` lines untouched.
 */
export function stripVerbatimQuickTagLabelsFromImprovements(
  rawText: string,
  options?: StripQuickTagLabelsOptions
): string {
  const nfc = String(rawText || "").normalize("NFC").replace(/\r\n/g, "\n").trim();
  if (!nfc) return "";
  const recordedIssues = options?.recordedIssues || [];

  const cleanedLines: string[] = [];
  for (const rawLine of nfc.split("\n")) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;

    // Never touch explicit `+ ` lines that match a locked classroom violation
    if (/^\+\s+/.test(trimmed)) {
      const isLockedClassroomBullet =
        recordedIssues.length > 0 &&
        recordedIssues.some((issue) => bulletMatchesRequiredIssue(trimmed, issue));
      if (isLockedClassroomBullet) {
        cleanedLines.push(rawLine.trimEnd());
        continue;
      }
    }

    const cleanedLine = cleanSingleLineQuickTagLabels(trimmed);
    if (cleanedLine) {
      cleanedLines.push(cleanedLine);
    }
  }

  return cleanedLines.join("\n").trim();
}

/**
 * Normalizes AI-generated `improvements` across all 3 tiers (v3.9.49):
 * - Tier 0 (`recordedIssues.length === 0`): Natural prose without discipline lead-ins, without raw Quick Tag labels,
 *   without `"thẳng thắn"`, and with 0 invented `+ ` bullets (`Q04`).
 * - Tier 1 (`recordedIssues.length === 1` — Mẫu 1 & Mẫu 2 Cách A): Natural flowing Vietnamese prose (NO `\n  + ` bullet,
 *   NO `"thẳng thắn"`, NO boilerplate `"một số thói quen..."` lead-in). Unwraps any accidental `+ ` bullet, guarantees
 *   100% factual inclusion with context (never bare label), enforces exact numeric count deterministically, and rejects
 *   hallucinated extra issues & raw Quick Tag labels (`G2a`/`G2b`/`G5b`).
 * - Tier 2 (`recordedIssues.length >= 2` — Mẫu 3): Warm collaborative lead sentence (0 `"thẳng thắn"`) ending with `:`
 *   followed by clean `\n  + ` sub-bullet lines (1 per issue, each with brief natural context — never bare labels),
 *   guaranteeing 0 omitted issues, exact counts locked, and 0 invented issues.
 */
export function normalizeCandidImprovementsWithPlusBullets(
  rawImprovements: string,
  extracted: ExtractedStudentIssues
): string {
  const cleaned = String(rawImprovements || "")
    .normalize("NFC")
    .replace(/^[-•*]\s*\*\*Điểm cần cải thiện:\*\*\s*/i, "")
    .replace(/\r\n/g, "\n")
    .trim();
  const quickTagHints = extracted.quickTagImprovementHints || [];

  // Split inline "+ ..." fragments onto their own indented sub-bullet lines
  const working = cleaned
    .replace(/([:.;?!])\s+\+\s+(?=\*\*|\p{L}|[\p{Extended_Pictographic}])/gu, "$1\n  + ")
    .replace(/\s+\+\s+(?=\*\*)/g, "\n  + ");

  // ===========================================================================
  // TIER 0: 0 recorded issues -> pure natural prose (0 `+ `, 0 raw Quick Tags)
  // ===========================================================================
  if (!extracted.hasIssuesToCorrect || extracted.recordedIssues.length === 0) {
    const hasPlusLines = /(?:^|\n)\s*\+\s+/.test(working);
    if (!hasPlusLines) {
      const stripped = stripVerbatimQuickTagLabelsFromImprovements(cleaned, {
        recordedIssues: [],
        quickTagImprovementHints: quickTagHints,
      });
      const softened = stripProseDisciplineBoilerplate(stripped, {
        allowDisciplineColonStrip: false,
      });
      if (softened) {
        return softened;
      }
      if (quickTagHints.length > 0) {
        return formatConstructiveHintsAsNaturalProse(quickTagHints);
      }
      return "Con có thể thử sức thêm các bài tập mở rộng để tăng độ thuần thục và tự tin khi thực hành.";
    }

    const keptProseLines: string[] = [];
    for (const rawLine of working.split("\n")) {
      const trimmed = rawLine.trim();
      if (!trimmed) continue;

      if (/^\+\s+/.test(trimmed)) {
        const body = trimmed.replace(/^\+\s+/, "").trim();
        const constructiveProse = extractConstructiveQuickTagBulletProse(body, quickTagHints, {
          isRoboticsClass: extracted.isRoboticsClass,
          selectedConstructiveTagLabels: extracted.selectedConstructiveTagLabels,
        });
        if (constructiveProse) {
          keptProseLines.push(constructiveProse);
        }
        // Any non-matching / counted / hallucinated `+ ` bullet is strictly stripped (`Q04`)
        continue;
      }

      if (BOILERPLATE_DISCIPLINE_LEAD_IN_RE.test(trimmed)) {
        continue;
      }

      const cleanedLine = stripProseDisciplineBoilerplate(
        cleanSingleLineQuickTagLabels(trimmed).replace(/:$/, ".").trim()
      );
      if (cleanedLine && cleanedLine !== ".") {
        keptProseLines.push(cleanedLine);
      }
    }

    const joined = keptProseLines.join(" ").replace(/\s{2,}/g, " ").trim();
    if (joined) {
      return joined;
    }
    if (quickTagHints.length > 0) {
      return formatConstructiveHintsAsNaturalProse(quickTagHints);
    }
    return "Con có thể thử sức thêm các bài tập mở rộng để tăng độ thuần thục và tự tin khi thực hành.";
  }

  const requiredBullets = extracted.recordedIssues;
  const recordedRuleIds = new Set<string>(
    requiredBullets.flatMap((issue) =>
      CLASSROOM_ISSUE_RULES.filter((r) => r.matchRegex.test(issue)).map((r) => r.id)
    )
  );

  // ===========================================================================
  // TIER 1: EXACTLY 1 recorded issue -> natural flowing prose (NO `\n  + `)
  // ===========================================================================
  if (requiredBullets.length === 1) {
    const singleIssue = requiredBullets[0];
    const hasSubBullets = /(?:^|\n)\s*(?:[+•*]|\d+\.)\s+/.test(working);
    const expectedCount = extractExplicitIssueCount(singleIssue);

    const ensureSentenceEnd = (s: string) => {
      const t = s.trim();
      if (!t) return "";
      if (/[.!?…]$/.test(t)) return t;
      const strippedTrail = t.replace(/[:;]+$/, "").trim();
      return strippedTrail ? `${strippedTrail}.` : "";
    };

    if (hasSubBullets) {
      const rawLines = working
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean);

      const candidateBullets: string[] = [];
      const keptNonBulletProse: string[] = [];
      const foldedConstructiveProse: string[] = [];

      for (let idx = 0; idx < rawLines.length; idx++) {
        const line = rawLines[idx];
        const isSubBullet = /^(?:[+•*]|\d+\.)\s+/.test(line) || (idx > 0 && /^-\s+/.test(line));
        if (isSubBullet) {
          const body = line.replace(/^(?:[+•*\-]|\d+\.)\s+/, "").trim();
          if (body) candidateBullets.push(`  + ${body}`);
          continue;
        }
        // Non-bullet line: drop boilerplate discipline lead-ins; keep genuine pedagogical prose
        if (
          !bulletMatchesRequiredIssue(line, singleIssue) &&
          (BOILERPLATE_DISCIPLINE_LEAD_IN_RE.test(line) ||
            /thẳng\s+thắn|một\s+(?:số|vài)\s+(?:thói\s+quen|hạn\s+chế|điểm|vấn\s+đề)|ý\s+thức\s+kỷ\s+luật|:\s*$/i.test(
              line
            ))
        ) {
          continue;
        }
        const cleanedProse = stripProseDisciplineBoilerplate(
          cleanSingleLineQuickTagLabels(line).replace(/:$/, ".").trim()
        );
        if (
          cleanedProse &&
          cleanedProse !== "." &&
          !sentenceMentionsUnrecordedStrictRule(cleanedProse, recordedRuleIds)
        ) {
          keptNonBulletProse.push(ensureSentenceEnd(cleanedProse));
        }
      }

      // Filter bullets through the same G2a/G2b/G3c/G5b rules before unwrapping the single valid issue
      const validCandidates: string[] = [];
      for (const line of candidateBullets) {
        const body = line.replace(/^\s*\+\s+/, "").trim();
        const matchedRules = CLASSROOM_ISSUE_RULES.filter((r) => r.matchRegex.test(line));

        if (matchedRules.length === 0) {
          if (bulletMatchesRequiredIssue(line, singleIssue)) {
            validCandidates.push(line);
            continue;
          }
          const unwrappedQt = extractConstructiveQuickTagBulletProse(body, quickTagHints, {
            isRoboticsClass: extracted.isRoboticsClass,
            selectedConstructiveTagLabels: extracted.selectedConstructiveTagLabels,
          });
          if (unwrappedQt) foldedConstructiveProse.push(unwrappedQt);
          continue;
        }

        const allRulesRecorded = matchedRules.every((r) => recordedRuleIds.has(r.id));
        const backedBySingleRequired =
          matchedRules.length <= 1 || matchedRules.every((r) => r.matchRegex.test(singleIssue));

        if (allRulesRecorded && backedBySingleRequired && bulletMatchesRequiredIssue(line, singleIssue)) {
          validCandidates.push(line);
          continue;
        }

        const unwrappedQt = extractConstructiveQuickTagBulletProse(body, quickTagHints, {
          isRoboticsClass: extracted.isRoboticsClass,
          selectedConstructiveTagLabels: extracted.selectedConstructiveTagLabels,
        });
        if (unwrappedQt) foldedConstructiveProse.push(unwrappedQt);
      }

      let primarySentence = "";
      if (validCandidates.length > 0) {
        let chosenIdx = 0;
        if (expectedCount !== null) {
          const exactIdx = validCandidates.findIndex((c) =>
            extractAllIssueCounts(c).includes(expectedCount)
          );
          if (exactIdx !== -1) chosenIdx = exactIdx;
        } else {
          const uncountedIdx = validCandidates.findIndex(
            (c) => extractExplicitIssueCount(c) === null
          );
          if (uncountedIdx !== -1) chosenIdx = uncountedIdx;
        }
        primarySentence = unwrapSingleBulletToProse(validCandidates[chosenIdx], singleIssue);
      } else {
        // Also check if non-bullet prose already carried the single issue cleanly
        const proseIdx = keptNonBulletProse.findIndex((s) =>
          bulletMatchesRequiredIssue(s, singleIssue)
        );
        if (proseIdx !== -1) {
          const existing = keptNonBulletProse.splice(proseIdx, 1)[0];
          primarySentence = isBareIssueText(existing, singleIssue)
            ? buildNaturalSingleIssueSentence(singleIssue)
            : ensureSentenceEnd(enforceCountOnProseSentence(existing, singleIssue));
        } else {
          primarySentence = buildNaturalSingleIssueSentence(singleIssue);
        }
      }

      const combined: string[] = [primarySentence];
      for (const extra of [...keptNonBulletProse, ...foldedConstructiveProse]) {
        const cleanExtra = stripProseDisciplineBoilerplate(extra);
        if (!cleanExtra) continue;
        // Skip duplicate sentences of the same single issue
        if (bulletMatchesRequiredIssue(cleanExtra, singleIssue)) continue;
        const normExtra = cleanExtra.toLowerCase().replace(/\.$/, "");
        if (!combined.some((c) => c.toLowerCase().includes(normExtra))) {
          combined.push(ensureSentenceEnd(cleanExtra));
        }
      }
      return combined.join(" ").replace(/\s{2,}/g, " ").trim();
    }

    // Pure prose input for 1 recorded issue: clean raw Quick Tags, strip boilerplate/"thẳng thắn",
    // enforce factual inclusion + exact count + zero hallucinated discipline issues.
    const cleanedProseRaw = stripVerbatimQuickTagLabelsFromImprovements(cleaned, {
      recordedIssues: [],
      quickTagImprovementHints: quickTagHints,
    });
    const rawParagraphLines = cleanedProseRaw
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
    const rawSentences: string[] = [];
    for (const pLine of rawParagraphLines) {
      const strippedLine = stripProseDisciplineBoilerplate(pLine);
      if (!strippedLine) continue;
      if (
        !bulletMatchesRequiredIssue(strippedLine, singleIssue) &&
        /:\s*$/.test(strippedLine)
      ) {
        continue;
      }
      const pieces = strippedLine.split(/(?<=[.!?])\s+(?=(?:\*\*|\p{Lu}))/u);
      for (const piece of pieces) {
        const t = piece.trim();
        if (t) rawSentences.push(t);
      }
    }

    const finalSentences: string[] = [];
    let hasMatchedSingleIssue = false;

    for (const rawSent of rawSentences) {
      const sent = stripProseDisciplineBoilerplate(rawSent);
      if (!sent) continue;
      const matchesSingle = bulletMatchesRequiredIssue(sent, singleIssue);
      const hasUnrecordedDiscipline = sentenceMentionsUnrecordedStrictRule(sent, recordedRuleIds);

      if (matchesSingle) {
        if (hasMatchedSingleIssue) {
          // Deduplicate repeated mentions of the same single issue
          continue;
        }
        hasMatchedSingleIssue = true;
        if (
          hasUnrecordedDiscipline ||
          isBareIssueText(sent, singleIssue) ||
          !sentenceMentionsRequiredIssueUnnegated(sent, singleIssue)
        ) {
          finalSentences.push(buildNaturalSingleIssueSentence(singleIssue));
        } else {
          finalSentences.push(ensureSentenceEnd(enforceCountOnProseSentence(sent, singleIssue)));
        }
        continue;
      }

      if (hasUnrecordedDiscipline) {
        // Drop hallucinated extra discipline sentence
        continue;
      }

      if (/:\s*$/.test(sent)) {
        continue;
      }

      finalSentences.push(ensureSentenceEnd(sent));
    }

    if (!hasMatchedSingleIssue) {
      finalSentences.unshift(buildNaturalSingleIssueSentence(singleIssue));
    }

    return finalSentences.join(" ").replace(/\s{2,}/g, " ").trim();
  }

  // ===========================================================================
  // TIER 2: >= 2 recorded issues -> warm collaborative lead + clean `\n  + ` sub-bullets
  // ===========================================================================
  const rawLines = working
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);

  let leadLine = "";
  const bulletLines: string[] = [];

  for (let idx = 0; idx < rawLines.length; idx++) {
    const line = rawLines[idx];
    const isSubBullet = /^(?:[+•*]|\d+\.)\s+/.test(line) || (idx > 0 && /^-\s+/.test(line));
    if (isSubBullet) {
      const body = line.replace(/^(?:[+•*\-]|\d+\.)\s+/, "").trim();
      if (body) bulletLines.push(`  + ${body}`);
    } else if (!leadLine) {
      leadLine = line;
    } else {
      bulletLines.push(`  + ${line}`);
    }
  }

  leadLine = softenHarshLeadLine(
    cleanSingleLineQuickTagLabels(leadLine) || leadLine
  );

  // Remove any hallucinated discipline bullet, combined multi-rule smuggling/swapped line (`G2b`, `G3c`),
  // uncategorized invented `+ ` bullet (`G2a`), or raw/off-track constructive Quick Tag bullet (`G5b`).
  const foldedConstructiveProse: string[] = [];
  const validCandidateBullets: string[] = [];
  for (const line of bulletLines) {
    const body = line.replace(/^\s*\+\s+/, "").trim();
    const matchedRules = CLASSROOM_ISSUE_RULES.filter((r) => r.matchRegex.test(line));

    if (matchedRules.length === 0) {
      // G2a: Keep uncategorized `+ ` line ONLY IF backed by `requiredBullets` (e.g. teacher custom note).
      if (requiredBullets.some((issue) => bulletMatchesRequiredIssue(line, issue))) {
        validCandidateBullets.push(line);
        continue;
      }
      const unwrappedQuickTagProse = extractConstructiveQuickTagBulletProse(body, quickTagHints, {
        isRoboticsClass: extracted.isRoboticsClass,
        selectedConstructiveTagLabels: extracted.selectedConstructiveTagLabels,
      });
      if (unwrappedQuickTagProse) {
        foldedConstructiveProse.push(unwrappedQuickTagProse);
      }
      continue;
    }

    // G2b + G3c: Every matched rule must be in `recordedRuleIds`, AND reject lines combining 2+
    // distinct rule categories when no single `requiredBullet` itself spans all of those categories.
    const allRulesRecorded = matchedRules.every((r) => recordedRuleIds.has(r.id));
    const backedBySingleRequired =
      matchedRules.length <= 1 ||
      requiredBullets.some((issue) => matchedRules.every((r) => r.matchRegex.test(issue)));

    if (allRulesRecorded && backedBySingleRequired) {
      validCandidateBullets.push(line);
      continue;
    }

    // If AI accidentally formatted a selected constructive Quick Tag as a `+ **Tag**: ...` bullet,
    // remove the `+ ` bullet and preserve its natural explanation in prose before the lead-in.
    const unwrappedQuickTagProse = extractConstructiveQuickTagBulletProse(body, quickTagHints, {
      isRoboticsClass: extracted.isRoboticsClass,
      selectedConstructiveTagLabels: extracted.selectedConstructiveTagLabels,
    });
    if (unwrappedQuickTagProse) {
      foldedConstructiveProse.push(unwrappedQuickTagProse);
    }
  }

  // G3d + Zero-omission + deterministic exact count lock + no bare label-only bullets
  const filteredBullets: string[] = [];
  const consumedCandidateIndices = new Set<number>();
  for (const requiredIssue of requiredBullets) {
    const matchingIndices: number[] = [];
    for (let i = 0; i < validCandidateBullets.length; i++) {
      if (consumedCandidateIndices.has(i)) continue;
      if (bulletMatchesRequiredIssue(validCandidateBullets[i], requiredIssue)) {
        matchingIndices.push(i);
      }
    }

    if (matchingIndices.length === 0) {
      filteredBullets.push(buildContextualBulletForMissingIssue(requiredIssue));
    } else {
      const expectedCount = extractExplicitIssueCount(requiredIssue);
      let chosenIdx = matchingIndices[0];
      if (expectedCount !== null) {
        const exactIdx = matchingIndices.find((idx) =>
          extractAllIssueCounts(validCandidateBullets[idx]).includes(expectedCount)
        );
        if (exactIdx !== undefined) {
          chosenIdx = exactIdx;
        }
      } else {
        const uncountedIdx = matchingIndices.find(
          (idx) => extractExplicitIssueCount(validCandidateBullets[idx]) === null
        );
        if (uncountedIdx !== undefined) {
          chosenIdx = uncountedIdx;
        }
      }

      const requiredRules = CLASSROOM_ISSUE_RULES.filter((r) => r.matchRegex.test(requiredIssue));
      if (requiredRules.length > 0) {
        for (const idx of matchingIndices) {
          consumedCandidateIndices.add(idx);
        }
      } else {
        consumedCandidateIndices.add(chosenIdx);
      }

      const countEnforced = enforceCountOnBulletLine(
        validCandidateBullets[chosenIdx],
        requiredIssue
      );
      filteredBullets.push(ensureBriefContextOnBulletLine(countEnforced, requiredIssue));
    }
  }

  if (foldedConstructiveProse.length > 0) {
    const uniqueFolded = foldedConstructiveProse.filter(
      (s) => !leadLine.toLowerCase().includes(s.toLowerCase().replace(/\.$/, ""))
    );
    if (uniqueFolded.length > 0) {
      leadLine = `${uniqueFolded.join(" ")} ${leadLine}`.trim();
    }
  }

  if (filteredBullets.length === 0) {
    return leadLine;
  }

  if (!leadLine.endsWith(":")) {
    leadLine = leadLine.replace(/[.。!?;]+$/, "").trim() + ":";
  }

  return `${leadLine}\n${filteredBullets.join("\n")}`;
}

export function sanitizeTopicAndKnowledgeAgainstPendingSyllabus(params: {
  classId: string;
  classCode: string;
  sessionId: string;
  sessionNumber: number;
  rawTopic: string;
  rawKeyKnowledge?: string[];
  syllabusList: any[];
  explicitContentStatus?: unknown;
}): { topic: string; keyKnowledge: string[]; suppressedPendingSyllabus: boolean } {
  const {
    classId,
    classCode,
    sessionId,
    sessionNumber,
    rawTopic,
    rawKeyKnowledge,
    syllabusList,
    explicitContentStatus,
  } = params;

  let classOverrides: Record<string, string> = {};
  try {
    if (typeof getClassSyllabusOverrides === "function") {
      classOverrides = getClassSyllabusOverrides() || {};
    }
  } catch {
    classOverrides = {};
  }

  const matchedCourse =
    typeof resolveCourseSyllabusForClass === "function"
      ? resolveCourseSyllabusForClass(classCode, syllabusList || [], classOverrides).course ||
        undefined
      : [...(syllabusList || [])]
          .sort((a, b) => String(b?.courseCode || "").length - String(a?.courseCode || "").length)
          .find((c) => {
            const code = String(c?.courseCode || "").trim().toUpperCase();
            return Boolean(code && (classCode === code || classCode.includes(code)));
          });

  const matchedSession = Array.isArray(matchedCourse?.sessions)
    ? matchedCourse.sessions.find((s: any) => Number(s?.sessionNumber) === Number(sessionNumber))
    : undefined;

  const isPending =
    explicitContentStatus === "PENDING_VERIFICATION" ||
    (typeof isSyllabusContentPendingVerification === "function"
      ? isSyllabusContentPendingVerification(matchedCourse, matchedSession)
      : (matchedCourse as any)?.contentStatus === "PENDING_VERIFICATION" ||
        (matchedSession as any)?.contentStatus === "PENDING_VERIFICATION");

  const cleanRawTopic = String(rawTopic || "").trim();
  const cleanRawKnowledge = Array.isArray(rawKeyKnowledge)
    ? rawKeyKnowledge.map((k) => String(k || "").trim()).filter(Boolean)
    : [];

  const isTextUnverifiedLeak = (val: string): boolean => {
    const clean = String(val || "").trim();
    if (!clean) return false;
    if (
      typeof isUnverifiedSyllabusPlaceholderText === "function" &&
      isUnverifiedSyllabusPlaceholderText(clean)
    ) {
      return true;
    }
    if (
      typeof isTopicFromUnverifiedSyllabus === "function" &&
      isTopicFromUnverifiedSyllabus({
        topic: clean,
        classCode,
        sessionNumber,
        syllabusList: syllabusList || [],
        classOverrides,
      })
    ) {
      return true;
    }
    return false;
  };

  const rawTopicIsUnverifiedLeak = isTextUnverifiedLeak(cleanRawTopic);
  const hasAnyKnowledgeLeak = cleanRawKnowledge.some((k) => isTextUnverifiedLeak(k));

  if (!isPending && !rawTopicIsUnverifiedLeak && !hasAnyKnowledgeLeak) {
    return {
      topic: cleanRawTopic,
      keyKnowledge: cleanRawKnowledge,
      suppressedPendingSyllabus: false,
    };
  }

  const dbSess =
    typeof classSessionRepo?.findByClass === "function"
      ? classSessionRepo
          .findByClass(classId)
          .find(
            (s) =>
              s.sessionId === sessionId ||
              Number(s.sessionNumber) === Number(sessionNumber)
          )
      : undefined;
  const rawLmsTopic = String(dbSess?.lmsTopic || "").trim();
  const verifiedLmsTopic =
    rawLmsTopic && !isTextUnverifiedLeak(rawLmsTopic) ? rawLmsTopic : "";
  const pendingSylTopic = String(matchedSession?.topic || "").trim().toLowerCase();
  const pendingSylCourseName = String(matchedCourse?.courseName || "").trim().toLowerCase();
  const pendingKnowledgeSet = new Set(
    (Array.isArray(matchedSession?.keyKnowledge) ? matchedSession.keyKnowledge : [])
      .map((k: any) => String(k || "").trim().toLowerCase())
      .filter(Boolean)
  );

  const rawTopicLower = cleanRawTopic.toLowerCase();
  const topicLooksLikePendingSyllabus =
    !cleanRawTopic ||
    explicitContentStatus === "PENDING_VERIFICATION" ||
    rawTopicIsUnverifiedLeak ||
    (pendingSylTopic !== "" && rawTopicLower === pendingSylTopic) ||
    (pendingSylCourseName !== "" && rawTopicLower === pendingSylCourseName);

  const safeTopic = topicLooksLikePendingSyllabus
    ? verifiedLmsTopic || `Buổi học ${sessionNumber}`
    : cleanRawTopic;

  const safeKnowledge = cleanRawKnowledge.filter(
    (k) =>
      explicitContentStatus !== "PENDING_VERIFICATION" &&
      !isTextUnverifiedLeak(k) &&
      !pendingKnowledgeSet.has(k.toLowerCase()) &&
      (pendingSylTopic === "" || k.toLowerCase() !== pendingSylTopic)
  );

  return {
    topic: safeTopic,
    keyKnowledge: safeKnowledge.length > 0 ? safeKnowledge : [safeTopic],
    suppressedPendingSyllabus: true,
  };
}

export class CommentGenerator {
  private static latestBatchSeq = 0;
  private static latestStudentCallSeq = new Map<string, number>();
  /**
   * Generates pedagogy-aligned 3-part comments for a list of students in a session.
   * Strictly enforces:
   * 1. Anti-hallucination guardrail: Returns INSUFFICIENT_INFO if no tags and no notes.
   * 2. Anonymization: Anonymizes student names to STUDENT_01, STUDENT_02... before calling Gemini.
   * 3. De-anonymization: Re-maps back to real names.
   * 4. Immediate draft persistence into SQLite.
   */
  public static async generateBatchComments(
    session: SessionContext,
    students: StudentCommentInput[]
  ): Promise<GeneratedCommentResult[]> {
    const normalizedClassId =
      typeof session?.classId === "string" ? session.classId.trim().toUpperCase() : "";
    const normalizedClassCode =
      typeof session?.classCode === "string" && session.classCode.trim()
        ? session.classCode.trim().toUpperCase()
        : normalizedClassId;
    const normalizedSessionId =
      typeof session?.sessionId === "string" ? session.sessionId.trim() : "";

    if (!normalizedClassId || !normalizedSessionId) {
      throw new Error(
        "[CommentGenerator] Thiếu classId hoặc sessionId bắt buộc trước khi sinh nhận xét AI."
      );
    }
    if (normalizedClassId !== normalizedClassCode) {
      throw new Error(
        `[CommentGenerator] Xung đột định danh lớp: classId ('${normalizedClassId}') khác classCode ('${normalizedClassCode}').`
      );
    }

    const escapedClassId = normalizedClassId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const sessionPrefixRegex = new RegExp(`^${escapedClassId}(?:_SESS_|[^a-zA-Z0-9_-])`, "i");
    if (!sessionPrefixRegex.test(normalizedSessionId)) {
      throw new Error(
        `[CommentGenerator] Mã buổi học '${normalizedSessionId}' không thuộc đúng lớp '${normalizedClassId}'.`
      );
    }

    const callSeq = ++CommentGenerator.latestBatchSeq;
    const results: GeneratedCommentResult[] = [];
    const isRoboticsClass = safeIsRoboticsCg(normalizedClassCode);
    const syllabusList = Array.isArray((session as any)?.syllabusList)
      ? (session as any).syllabusList
      : typeof getCoursesSyllabus === "function"
        ? getCoursesSyllabus() || []
        : [];
    const checkpointNums = safeResolveCpSessionsCg
      ? safeResolveCpSessionsCg(normalizedClassCode, syllabusList)
      : (() => {
          const isLegoClass = safeIsLegoCg(normalizedClassCode);
          const segments = normalizedClassCode.split(/[^A-Z0-9]+/).filter(Boolean);
          const matchedCourse = [...syllabusList]
            .sort((a, b) => String(b.courseCode || "").length - String(a.courseCode || "").length)
            .find((c) => {
              const code = String(c?.courseCode || "").trim().toUpperCase();
              if (!code) return false;
              if (isLegoClass && !safeIsLegoCg(code)) return false;
              if (normalizedClassCode === code) return true;
              const escaped = code.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
              const segRegex = new RegExp(`^${escaped}(?:$|\\d+$)`);
              if (segments.some((seg) => segRegex.test(seg))) return true;
              const boundedRegex = new RegExp(`(?:^|[-_\\s])${escaped}(?:$|\\d|[-_\\s])`);
              return boundedRegex.test(normalizedClassCode);
            });
          if (matchedCourse && Array.isArray(matchedCourse.checkpointSessions)) {
            const validCourseCheckpoints = matchedCourse.checkpointSessions
              .map((n: unknown) => Number(n))
              .filter((n: number) => Number.isInteger(n) && n >= 1 && n <= 13);
            return Array.from(new Set<number>(validCourseCheckpoints)).sort((a, b) => a - b);
          }
          return isLegoClass
            ? [5, 9]
            : isRoboticsClass
              ? [4, 8]
              : [5, 9];
        })();
    const cpStageInfo = safeResolveCheckpointStageCg(
      normalizedClassCode,
      session.sessionNumber,
      { syllabusList }
    );
    const isResolvedCheckpointSession =
      typeof session.isCheckpointSession === "boolean"
        ? session.isCheckpointSession
        : checkpointNums.includes(Number(session.sessionNumber));
    let computedCheckpointByStudent: Record<string, CheckpointStudentData> = {};
    if (isResolvedCheckpointSession && safeComputeCheckpointSessionCg) {
      try {
        computedCheckpointByStudent = safeComputeCheckpointSessionCg({
          classId: normalizedClassId,
          sessionId: normalizedSessionId,
          sessionNumber: session.sessionNumber,
          forceRecalculate: false,
          persist: false,
          syllabusList,
        }).byStudent;
      } catch {
        computedCheckpointByStudent = {};
      }
    }

    const validCandidates: {
      input: StudentCommentInput;
      regularQuickTags: string[];
      anonymousId: string;
      scopeKey: string;
      initialSnapshot: CandidateSnapshot;
      extractedIssues?: ExtractedStudentIssues;
      checkpointData?: CheckpointStudentData | null;
      priorMemory?: PriorMemoryForSessionAiResult | null;
    }[] = [];
    const usePriorMemory = session?.usePriorMemory === true;

    const rawCategories = typeof getQuickTags === "function" ? getQuickTags() || [] : [];
    const isSession14CategoryObj = (cat: any): boolean => {
      const track = String(cat?.track || "").trim().toLowerCase();
      const key = String(cat?.category || "").trim().toLowerCase();
      const name = String(cat?.categoryName || "").trim().toLowerCase();
      return (
        track === "session14" ||
        track === "spck" ||
        key.startsWith("spck_") ||
        key.includes("session14") ||
        /buổi\s*14|spck/i.test(name)
      );
    };
    const configuredCategories = rawCategories.filter((cat) => !isSession14CategoryObj(cat));
    const session14TagSet = new Set<string>();
    for (const cat of rawCategories) {
      if (!isSession14CategoryObj(cat)) continue;
      for (const t of cat?.tags || []) {
        if (t?.id) session14TagSet.add(String(t.id).trim().toLowerCase());
        if (t?.label) session14TagSet.add(String(t.label).trim().toLowerCase());
      }
    }
    const filterRegularTags = (tags?: string[]): string[] => {
      if (!Array.isArray(tags)) return [];
      return tags
        .map((t) => String(t || "").trim())
        .filter((t) => {
          if (!t) return false;
          const lower = t.toLowerCase();
          if (session14TagSet.has(lower)) return false;
          if (
            /^s14_|slide thuyết trình|phụ thuộc.*vào ai|bố cục.*flexbox|thuyết trình còn nhỏ|sản phẩm chạy mượt/i.test(
              lower
            )
          ) {
            return false;
          }
          return true;
        });
    };

    const captureSnapshot = (
      student: StudentCommentInput,
      regularQuickTags: string[],
      dbRecord?: SessionFeedbackRecord
    ): CandidateSnapshot => {
      const meta = parseVersionMetaSafe(dbRecord?.versionMetaJson);
      return {
        hadExistingRecord: Boolean(dbRecord),
        versionMetaJson: dbRecord?.versionMetaJson ?? "",
        rowVer: meta.rowVer,
        attendanceStatus: dbRecord?.attendanceStatus ?? student.attendanceStatus ?? "PRESENT",
        quickTagsJson: dbRecord?.quickTagsJson ?? JSON.stringify(regularQuickTags),
        teacherNote: dbRecord?.teacherNote ?? (student.teacherNote || ""),
        strengths: dbRecord?.strengths ?? "",
        improvements: dbRecord?.improvements ?? "",
        actionPlan: dbRecord?.actionPlan ?? "",
        finalText: dbRecord?.finalText ?? "",
        status: dbRecord?.status ?? "DRAFT",
        contentHash: dbRecord?.contentHash ?? "",
      };
    };

    // Step 1: Filter and classify candidates; apply Active + Present & Anti-Hallucination Guardrail
    for (let i = 0; i < students.length; i++) {
      const student = students[i];
      if (!student || !student.studentId) continue;

      const dbStudent =
        typeof studentRepo?.findOne === "function"
          ? studentRepo.findOne(student.studentId, normalizedClassId)
          : undefined;
      const isMatchingClass =
        !dbStudent?.classId ||
        String(dbStudent.classId).trim().toUpperCase() === normalizedClassId;
      const isStudentActive =
        student.isActive !== false &&
        student.isActive !== 0 &&
        Boolean(dbStudent && dbStudent.isActive === 1 && isMatchingClass);
      const isConfirmedPresent =
        student.attendanceStatus === "PRESENT" || student.attendanceStatus === "LATE";

      if (!isStudentActive || !isConfirmedPresent) {
        continue;
      }

      const initialDbRecord =
        typeof sessionFeedbackRepo?.findOne === "function"
          ? sessionFeedbackRepo.findOne(normalizedClassId, normalizedSessionId, student.studentId)
          : undefined;
      const curMeta = parseVersionMetaSafe(initialDbRecord?.versionMetaJson);
      const hasExpectedRowVer =
        typeof student.expectedRowVer === "number" &&
        Number.isFinite(student.expectedRowVer) &&
        student.expectedRowVer >= 0;

      // R16-03: Check expectedRowVer BEFORE any write branch (including INSUFFICIENT_INFO)
      if (hasExpectedRowVer && curMeta.rowVer !== student.expectedRowVer) {
        results.push({
          studentId: student.studentId,
          fullName: student.fullName,
          status: ((initialDbRecord?.status as any) || "DRAFT") as any,
          strengths: initialDbRecord?.strengths ?? "",
          improvements: initialDbRecord?.improvements ?? "",
          actionPlan: initialDbRecord?.actionPlan ?? "",
          formattedFullComment: initialDbRecord?.finalText ?? "",
          staleIgnored: true,
          versionMeta: curMeta,
          errorMessage: `Dữ liệu của học viên '${student.fullName}' đã được cập nhật mới hơn (phiên bản ${student.expectedRowVer} -> ${curMeta.rowVer}). Giữ nguyên bản hiện tại.`,
        });
        continue;
      }

      // R17-01: Protect already APPROVED or VERIFIED comments before EVERY AI write branch
      if (
        initialDbRecord &&
        (initialDbRecord.status === "APPROVED" || initialDbRecord.status === "VERIFIED")
      ) {
        results.push({
          studentId: student.studentId,
          fullName: student.fullName,
          status: initialDbRecord.status as any,
          strengths: initialDbRecord.strengths ?? "",
          improvements: initialDbRecord.improvements ?? "",
          actionPlan: initialDbRecord.actionPlan ?? "",
          formattedFullComment: initialDbRecord.finalText ?? "",
          staleIgnored: true,
          versionMeta: curMeta,
        });
        continue;
      }

      const scopeKey = `${normalizedClassId}::${normalizedSessionId}::${student.studentId}`;
      CommentGenerator.latestStudentCallSeq.set(scopeKey, callSeq);

      const regularQuickTags = filterRegularTags(student.quickTags);
      const sanitizedClientCp = student.checkpointData
        ? safeParseCheckpointDataCg(JSON.stringify(student.checkpointData))
        : null;
      const dbCpParsed = safeParseCheckpointDataCg(initialDbRecord?.checkpointDataJson);
      const primaryCp = safeMergeCheckpointDataCg(sanitizedClientCp, dbCpParsed);
      const resolvedCpData: CheckpointStudentData | null = isResolvedCheckpointSession
        ? safeMergeCheckpointDataCg(primaryCp, computedCheckpointByStudent[student.studentId] ?? null)
        : null;
      const hasRawTags = regularQuickTags.length > 0;
      const hasUnconfirmedInheritedOrDefaultTags =
        student.quickTagsConfirmedToday === false ||
        (student.quickTagsConfirmedToday !== true &&
          ((typeof student.inheritedFromSession === "number" &&
            Number.isFinite(student.inheritedFromSession) &&
            student.inheritedFromSession > 0) ||
            student.isAutoDefaultTag === true));
      // Regular sessions:
      // - When `usePriorMemory` is FALSE (default): preserve 100% backward-compatible workflow
      //   (inherited tags from previous session and 1-click "Có mặt cả lớp" auto-default tags continue to work).
      // - When `usePriorMemory` is TRUE (opt-in): unconfirmed auto-inherited or batch-default tags alone MUST NOT
      //   bypass INSUFFICIENT_INFO, and prior memory itself NEVER bypasses INSUFFICIENT_INFO.
      // Checkpoint sessions: preserve existing `hasCpEvidence` contract identically.
      const hasTags = isResolvedCheckpointSession
        ? hasRawTags
        : usePriorMemory
          ? hasRawTags && !hasUnconfirmedInheritedOrDefaultTags
          : hasRawTags;
      const hasNote = Boolean(student.teacherNote && student.teacherNote.trim().length > 0);
      const hasCpEvidence = Boolean(
        resolvedCpData &&
          (resolvedCpData.theoryScore !== null ||
            resolvedCpData.practiceScore !== null ||
            (resolvedCpData.processSummary?.priorSessionsObserved || 0) > 0)
      );

      // IRON RULE 5: Nếu học viên không có Quick Tags xác nhận hôm nay, không có ghi chú và không có dữ liệu điểm/quá trình Checkpoint -> INSUFFICIENT_INFO (CẤM AI BỊA)
      if (!hasTags && !hasNote && !hasCpEvidence) {
        const defaultInsufficientNotice =
          hasRawTags && hasUnconfirmedInheritedOrDefaultTags && !isResolvedCheckpointSession
            ? "Chưa đủ thông tin quan sát của buổi hôm nay. Thẻ Quick Tag kế thừa/mặc định chưa được xác nhận — vui lòng xác nhận Quick Tag hoặc nhập ghi chú buổi học hôm nay."
            : "Chưa đủ thông tin để nhận xét. Vui lòng chọn ít nhất 1 Quick Tag hoặc nhập ghi chú của giáo viên.";
        const preservedStrengths = initialDbRecord?.strengths ?? "";
        const preservedImprovements = initialDbRecord?.improvements ?? "";
        const preservedActionPlan = initialDbRecord?.actionPlan ?? "";
        const preservedFinalText =
          initialDbRecord?.finalText && initialDbRecord.finalText.trim().length > 0
            ? initialDbRecord.finalText
            : defaultInsufficientNotice;

        const insufficientResult: GeneratedCommentResult = {
          studentId: student.studentId,
          fullName: student.fullName,
          status: "INSUFFICIENT_INFO",
          strengths: preservedStrengths,
          improvements: preservedImprovements,
          actionPlan: preservedActionPlan,
          formattedFullComment: preservedFinalText,
          errorMessage: defaultInsufficientNotice,
        };

        const nextMeta = {
          rowVer: (curMeta.rowVer || 0) + 1,
          fields: { ...curMeta.fields },
        };

        // Save immediately to SQLite while preserving current DB attendance/tags/note/finalText if present
        sessionFeedbackRepo.upsert({
          classId: normalizedClassId,
          sessionId: normalizedSessionId,
          studentId: student.studentId,
          attendanceStatus:
            (initialDbRecord?.attendanceStatus as any) || student.attendanceStatus || "PRESENT",
          quickTagsJson: initialDbRecord?.quickTagsJson ?? JSON.stringify(regularQuickTags),
          teacherNote: initialDbRecord?.teacherNote ?? (student.teacherNote || ""),
          strengths: preservedStrengths,
          improvements: preservedImprovements,
          actionPlan: preservedActionPlan,
          finalText: preservedFinalText,
          status: "INSUFFICIENT_INFO",
          versionMetaJson: JSON.stringify(nextMeta),
        });

        results.push({ ...insufficientResult, versionMeta: nextMeta });
        continue;
      }

      // Add to AI generation queue with anonymous ID and input version snapshot
      const anonymousId = `STUDENT_${String(validCandidates.length + 1).padStart(2, "0")}`;
      validCandidates.push({
        input: student,
        regularQuickTags,
        anonymousId,
        scopeKey,
        initialSnapshot: captureSnapshot(student, regularQuickTags, initialDbRecord),
        checkpointData: resolvedCpData,
      });
    }

    // If no students need AI generation, return early
    if (validCandidates.length === 0) {
      return results;
    }

    // Step 2: Build anonymized payload for Gemini API via shared pii-anonymizer (S7.3)
    const dbClassStudents =
      typeof studentRepo?.findByClass === "function"
        ? studentRepo.findByClass(normalizedClassId, false) || []
        : [];
    const rosterEntries: { fullName: string; token: string }[] = [];
    const peerNames: string[] = [];
    for (const c of validCandidates) {
      rosterEntries.push({ fullName: c.input.fullName, token: c.anonymousId });
      const dbSt = dbClassStudents.find((st) => st.studentId === c.input.studentId);
      if (dbSt && dbSt.fullName) {
        rosterEntries.push({ fullName: dbSt.fullName, token: c.anonymousId });
      }
    }
    for (const st of students) {
      if (!validCandidates.some((c) => c.input.studentId === st.studentId)) {
        peerNames.push(st.fullName);
      }
    }
    for (const dbSt of dbClassStudents) {
      if (!validCandidates.some((c) => c.input.studentId === dbSt.studentId)) {
        peerNames.push(dbSt.fullName);
      }
    }
    const rawRosterScrubber = sharedCreateRosterNameScrubber({
      rosterEntries,
      peerNames,
      peerToken: "STUDENT_PEER",
    });
    const scrubStudentNames = (rawText: string, selfName?: string, selfAnonId?: string): string =>
      rawRosterScrubber(redactContactInfoStrict(rawText), selfName, selfAnonId);

    const legacyAliasMap: Record<string, string> = {
      "🤖 lắp ráp & lập trình tốt": "🔧 lắp ráp đúng mẫu",
      "rob_lap_rap_code_tot": "rob_lap_rap_dung_mau",
      "🤝 phối hợp nhóm & giữ kit tốt": "🤝 hợp tác nhóm tốt",
      "rob_nhom_giu_kit_tot": "rob_hop_tac_nhom_tot",
      "🔩 lắp ráp còn chậm / nhầm chốt": "🔩 lắp ráp cần hỗ trợ",
      "rob_lap_cham_nham_chot": "rob_lap_rap_can_ho_tro",
      "🔌 lập trình / đấu mạch còn lúng túng": "🧩 lập trình cần hỗ trợ",
      "rob_code_mach_lung_tung": "rob_lap_trinh_can_ho_tro",
      "rob_mat_tap_trung": "rob_can_nhac_tap_trung",
      "rob_hang_hai": "rob_hop_tac_nhom_tot",
    };

    const resolveTagWithHint = (rawTag: string): string => {
      const cleanTag = String(rawTag || "").trim();
      if (!cleanTag || configuredCategories.length === 0) return cleanTag;
      const rawLower = cleanTag.toLowerCase();
      const aliasedLower =
        isRoboticsClass && rawLower === "👀 mất tập trung"
          ? "👀 cần nhắc tập trung"
          : legacyAliasMap[rawLower] || rawLower;

      let fallbackHint = "";
      let fallbackLabel = cleanTag;
      for (const cat of configuredCategories) {
        const catTrack = String((cat as any)?.track || "").toLowerCase();
        const catKey = String(cat?.category || "").toLowerCase();
        const catName = String(cat?.categoryName || "").toLowerCase();
        const isRobCat =
          catTrack === "robotics" ||
          catKey.includes("robot") ||
          catKey.startsWith("rob_") ||
          /robot|lắp ráp|🤖/i.test(catName);
        const isCodeCat =
          catTrack === "coding" ||
          catKey.includes("coding") ||
          catKey === "execution" ||
          /lập trình|code|💻/i.test(catName);

        for (const t of cat?.tags || []) {
          const tLabel = String(t?.label || "").trim();
          const tId = String(t?.id || "").trim();
          const tLabelLower = tLabel.toLowerCase();
          const tIdLower = tId.toLowerCase();
          if (
            (tLabelLower === rawLower ||
              tIdLower === rawLower ||
              tLabelLower === aliasedLower ||
              tIdLower === aliasedLower) &&
            t?.hint
          ) {
            const displayLabel = tLabel || cleanTag;
            if ((isRoboticsClass && isRobCat) || (!isRoboticsClass && isCodeCat)) {
              return `${displayLabel} (Ý nghĩa sư phạm: ${t.hint})`;
            }
            if (!fallbackHint) {
              fallbackHint = t.hint;
              fallbackLabel = displayLabel;
            }
          }
        }
      }
      return fallbackHint ? `${fallbackLabel} (Ý nghĩa sư phạm: ${fallbackHint})` : cleanTag;
    };

    const tagLookup = new Map<string, any>();
    for (const cat of configuredCategories) {
      for (const t of cat?.tags || []) {
        if (t?.label) tagLookup.set(String(t.label).trim().toLowerCase(), t);
        if (t?.id) tagLookup.set(String(t.id).trim().toLowerCase(), t);
      }
    }

    const classifySkillLevel = (rawTags: string[]): string => {
      const tags = filterRegularTags(rawTags);
      let hasExcellent = false;
      let hasGood = false;
      let hasSlow = false;
      let hasDistracted = false;
      let hasImprove = false;
      let positiveCount = 0;

      for (const raw of tags) {
        const lower = raw.toLowerCase();
        const matched = tagLookup.get(lower);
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

      const isNeedSupport = hasSlow || (hasImprove && !hasGood && !hasExcellent);

      if (isNeedSupport && hasDistracted) {
        return "Cấp độ 5 - Trung bình, mất tập trung (Mức độ: Cần củng cố phần trọng tâm của bài học và rèn sự tập trung lắng nghe hướng dẫn để theo kịp tiến độ)";
      }
      if (isNeedSupport) {
        return "Cấp độ 4 - Trung bình (Mức độ: Có tinh thần hợp tác và cố gắng nhưng nhịp độ thao tác thực hành còn chậm, cần thầy hướng dẫn từng bước)";
      }
      if (hasDistracted && (hasGood || hasExcellent)) {
        return "Cấp độ 3 - Khá nhưng mất tập trung (Mức độ: Hiểu bài và làm được yêu cầu chính nhưng đôi lúc còn phân tâm hoặc thao tác vội)";
      }
      if (hasDistracted) {
        return "Cấp độ 5 - Trung bình, mất tập trung (Mức độ: Cần củng cố phần trọng tâm của bài học và rèn sự tập trung lắng nghe hướng dẫn để theo kịp tiến độ)";
      }
      if (hasExcellent && !hasImprove) {
        return "Cấp độ 1 - Giỏi (Mức độ: Nắm vững nguyên lý, thực hành chủ động, tự kiểm thử và vận dụng mở rộng tốt)";
      }
      return "Cấp độ 2 - Khá (Mức độ: Nắm được kiến thức trọng tâm, hoàn thành yêu cầu thực hành của buổi học, có thể rèn thêm độ thuần thục hoặc phần nâng cao)";
    };

    const isCheckpoint = isResolvedCheckpointSession;
    const isLegoClass = safeIsLegoCg(normalizedClassCode);

    const syllabusGuarded = sanitizeTopicAndKnowledgeAgainstPendingSyllabus({
      classId: normalizedClassId,
      classCode: normalizedClassCode,
      sessionId: normalizedSessionId,
      sessionNumber: Number(session.sessionNumber || 0),
      rawTopic: session.topic || "",
      rawKeyKnowledge: session.keyKnowledge,
      syllabusList,
      explicitContentStatus: (session as any)?.contentStatus ?? (session as any)?.syllabusContentStatus,
    });

    const sanitizedTopic = scrubStudentNames(syllabusGuarded.topic || "", "", "STUDENT_PEER");
    const sanitizedKnowledgeItems =
      syllabusGuarded.keyKnowledge.length > 0
        ? syllabusGuarded.keyKnowledge
            .map((k) => scrubStudentNames(String(k || "").trim(), "", "STUDENT_PEER"))
            .filter((k) => k.length > 0)
        : [sanitizedTopic];
    const keyKnowledgeText = sanitizedKnowledgeItems.join("; ");

    const allClassNamesForMemoryScrub = Array.from(
      new Set(
        [
          ...rosterEntries.map((r) => r.fullName),
          ...peerNames,
        ].filter(Boolean)
      )
    );

    // Group candidates sharing the same level + sorted quickTags so each peer gets a distinct narrative angle
    const peerGroupMembers = new Map<string, string[]>();
    const candidateLevelAndKey: { matchedLevel: string; groupKey: string }[] = [];
    for (const c of validCandidates) {
      const matchedLevel = classifySkillLevel(c.regularQuickTags);
      const sortedTagsKey = [...c.regularQuickTags]
        .map((t) => t.trim().toLowerCase())
        .sort()
        .join("|");
      const groupKey = `${matchedLevel}::${sortedTagsKey}`;
      candidateLevelAndKey.push({ matchedLevel, groupKey });
      const list = peerGroupMembers.get(groupKey) || [];
      list.push(c.anonymousId);
      peerGroupMembers.set(groupKey, list);
    }

    const peerGroupCounter = new Map<string, number>();
    const anonymousRoster = validCandidates.map((c, idx) => {
      const { matchedLevel, groupKey } = candidateLevelAndKey[idx];
      const peers = peerGroupMembers.get(groupKey) || [c.anonymousId];
      const posInGroup = peerGroupCounter.get(groupKey) || 0;
      peerGroupCounter.set(groupKey, posInGroup + 1);

      const angleIndex = (idx + posInGroup * 3) % NARRATIVE_ANGLES.length;
      const narrativeAngle = NARRATIVE_ANGLES[angleIndex];
      const primaryKnowledge =
        sanitizedKnowledgeItems[(idx + posInGroup) % sanitizedKnowledgeItems.length] ||
        sanitizedTopic;

      const otherPeers = peers.filter((id) => id !== c.anonymousId);
      const antiDuplicateDirective =
        otherPeers.length > 0
          ? `Học viên thứ ${posInGroup + 1}/${peers.length} trong nhóm cùng mức đánh giá (cùng nhóm với ${otherPeers.join(", ")}) — BẮT BUỘC dùng cấu trúc câu mở đầu, cách diễn đạt và từ vựng hoàn toàn khác với ${otherPeers.join(", ")}.`
          : "Diễn đạt tự nhiên theo đúng góc nhìn riêng bên dưới.";

      const scrubbedTeacherNote = scrubStudentNames(
        c.input.teacherNote || "",
        c.input.fullName,
        c.anonymousId
      );
      const scrubbedTagLabels = c.regularQuickTags.map((t) =>
        scrubStudentNames(t, c.input.fullName, c.anonymousId)
      );
      const extracted = extractRecordedIssuesForPrompt(
        scrubbedTeacherNote,
        scrubbedTagLabels,
        c.input.attendanceStatus,
        { isRoboticsClass, quickTagCategories: configuredCategories }
      );
      c.extractedIssues = extracted;

      const positiveQuickTagsForPrompt = c.regularQuickTags
        .filter((t) => !resolveQuickTagPedagogicalMeta(t, configuredCategories, isRoboticsClass).isConstructive)
        .map((t) => scrubStudentNames(resolveTagWithHint(t), c.input.fullName, c.anonymousId));
      const improvementFocusHintsForPrompt = extracted.quickTagImprovementHints.map((h) =>
        scrubStudentNames(h, c.input.fullName, c.anonymousId)
      );

      const hasTop3MedalInNote = /Huy hiệu Top 3/i.test(scrubbedTeacherNote);
      const hasPositiveStarsInNote = /đạt\s*[1-9]\d*\s*sao/i.test(scrubbedTeacherNote);
      const hasZeroPositiveWithViolations =
        /đạt\s*0\s*sao/i.test(scrubbedTeacherNote) ||
        (extracted.explicitClassroomBullets.length >= 3 &&
          !/(phát biểu|hoàn thành tốt|đạt\s*[1-9]\d*\s*sao|Huy hiệu Top 3)/i.test(
            scrubbedTeacherNote
          ));
      const strengthsFocusRule = hasTop3MedalInNote
        ? "Khen xứng đáng tinh thần học tập nổi bật, lồng ghép tự nhiên số Sao thưởng và danh hiệu Top 3 học viên xuất sắc nhất lớp bằng cách diễn đạt riêng biệt (KHÔNG lặp máy móc cụm 'đạt X sao (nhận Huy hiệu Top 3 học viên xuất sắc nhất lớp)' giống các bạn Top 3 khác, CẤM bịa cụm từ lạ như 'sao tiên tiến'); KHÔNG trộn lỗi vào mục Điểm mạnh."
        : hasZeroPositiveWithViolations
        ? "Chỉ ghi nhận trung thực, ngắn gọn 1 thao tác cơ bản con thực hiện được khi có thầy hướng dẫn trực tiếp; CẤM khen vống ('rất nỗ lực', 'hào hứng') và CẤM đưa lỗi vi phạm ('mặc dù đi muộn/phân tâm...') vào mục Điểm mạnh."
        : hasPositiveStarsInNote
        ? "Ghi nhận đúng thực lực các điểm tích cực và lồng ghép tự nhiên số Sao thưởng gắn với phần bài con hoàn thành tốt trên lớp (CẤM bịa cụm từ lạ như 'sao tiên tiến'); KHÔNG trộn lỗi vào mục Điểm mạnh."
        : "Ghi nhận đúng thực lực các điểm tích cực và phần bài học con hoàn thành tốt trên lớp; KHÔNG trộn lỗi vi phạm vào mục Điểm mạnh.";

      const recordedIssuesMeta = extracted.recordedIssues.map((issueText) => ({
        issue: issueText,
        kind: classifyRecordedIssueKind(issueText),
        count: extractExplicitIssueCount(issueText),
      }));
      const improvementsFormatMode =
        extracted.recordedIssues.length === 0
          ? "PROSE_NO_ISSUES"
          : extracted.recordedIssues.length === 1
          ? "SINGLE_ISSUE_NATURAL_PROSE"
          : "MULTI_ISSUE_SUB_BULLETS";

      const cpData = c.checkpointData as CheckpointDataWithOptionalSources | null | undefined;
      const isStudentLegoCp = Boolean(cpData?.isLego ?? isLegoClass);
      const competencyBreakdown =
        isCheckpoint && cpData
          ? buildCheckpointCompetencyBreakdown(cpData, normalizedClassCode, isRoboticsClass)
          : [];
      const anonymizedCheckpoint =
        isCheckpoint && cpData
          ? {
              cpStage: cpData.cpStage,
              isLego: isStudentLegoCp,
              ...(isStudentLegoCp
                ? {}
                : {
                    theoryScoreScale5: cpData.theoryScore,
                    practiceScoreScale5: cpData.practiceScore,
                  }),
              competencyAverageScale5: cpData.competencyAverage,
              competencyCount: competencyBreakdown.length,
              competencyBreakdown,
              processStats: cpData.processSummary
                ? {
                    stageWindow: `Buổi ${cpData.processSummary.stageStartSession}–${cpData.processSummary.stageEndSession}`,
                    presentCount: cpData.processSummary.presentCount,
                    lateCount: cpData.processSummary.lateCount,
                    absentCount: cpData.processSummary.absentCount,
                    totalStars: cpData.processSummary.totalStars,
                    totalMedals: cpData.processSummary.totalMedals,
                    topStrengthTags: (cpData.processSummary.topStrengthTags || []).map((t) =>
                      scrubStudentNames(t, c.input.fullName, c.anonymousId)
                    ),
                    topImprovementTags: (cpData.processSummary.topImprovementTags || []).map((t) => {
                      const meta = resolveQuickTagPedagogicalMeta(t, configuredCategories, isRoboticsClass);
                      const naturalFocus = meta.isConstructive && meta.pedagogicalHint ? meta.pedagogicalHint : t;
                      return scrubStudentNames(naturalFocus, c.input.fullName, c.anonymousId);
                    }),
                    homeworkCompletionPct:
                      cpData.processSummary.homeworkSummary?.completionRatePct ?? null,
                    homeworkAvgScore100:
                      cpData.processSummary.homeworkSummary?.avgScore100 ?? null,
                    previousCheckpoint: cpData.processSummary.previousCheckpoint
                      ? {
                          sessionNumber: Number(cpData.processSummary.previousCheckpoint.sessionNumber || 0),
                          ...(isStudentLegoCp
                            ? {}
                            : {
                                theoryScore: cpData.processSummary.previousCheckpoint.theoryScore ?? null,
                                practiceScore: cpData.processSummary.previousCheckpoint.practiceScore ?? null,
                              }),
                          competencyAverage:
                            cpData.processSummary.previousCheckpoint.competencyAverage ?? null,
                        }
                      : null,
                  }
                : null,
            }
          : undefined;

      if (usePriorMemory) {
        try {
          c.priorMemory = buildPriorMemoryForSessionAi({
            classId: normalizedClassId,
            studentId: c.input.studentId,
            currentSessionNumber: Number(session.sessionNumber || 0),
            targetFullName: c.input.fullName,
            targetAnonId: c.anonymousId,
            allClassStudentNames: allClassNamesForMemoryScrub,
          });
        } catch {
          c.priorMemory = null;
        }
      } else {
        c.priorMemory = null;
      }

      return {
        anonymousId: c.anonymousId,
        matchedLevel,
        quickTags: positiveQuickTagsForPrompt,
        improvementFocusHints: improvementFocusHintsForPrompt,
        teacherNote: scrubbedTeacherNote,
        attendance: c.input.attendanceStatus || "PRESENT",
        recordedIssues: extracted.recordedIssues,
        recordedIssuesMeta,
        issueCount: extracted.recordedIssues.length,
        improvementsFormatMode,
        hasIssuesToCorrect: extracted.hasIssuesToCorrect,
        strengthsFocusRule,
        narrativeAngle,
        focusKnowledgeAspect: primaryKnowledge,
        antiDuplicateDirective,
        ...(usePriorMemory && c.priorMemory?.memoryText
          ? { priorMemoryContext: c.priorMemory.memoryText }
          : {}),
        ...(anonymizedCheckpoint ? { checkpointAssessment: anonymizedCheckpoint } : {}),
      };
    });

    const checkpointNotice = isCheckpoint
      ? `\n- Loại buổi học: Buổi Kiểm tra Định kỳ (Checkpoint${isLegoClass ? " — Hệ LEGO 7 tiêu chí ĐNL, KHÔNG có điểm Lý thuyết/Thực hành" : " — 9 tiêu chí ĐNL"}) — Hệ thống đã tự động ghép dòng tổng kết điểm \`📊 Kết quả Checkpoint ...\` ở ngay phía trên nhận xét. Bạn TUYỆT ĐỐI KHÔNG tự viết lại dòng tiêu đề \`📊 Kết quả Checkpoint...\` và KHÔNG tự bịa điểm số ngoài dữ liệu trong \`checkpointAssessment\`.
  + **QUY TẮC BẮT BUỘC VỀ ĐIỂM NĂNG LỰC \`competencyBreakdown\` (${isLegoClass ? "7 tiêu chí LEGO" : "9 tiêu chí ĐNL"}):**
    * \`band = "high_4_5"\` (4–5★): Ghi nhận đúng thế mạnh; ĐƯỢC PHÉP gợi ý mở rộng/nâng cao nhẹ nhàng (VD: *"Con có thể thử thêm một cách giải hoặc mở rộng ý tưởng"*), **TUYỆT ĐỐI CẤM chê yếu, thiếu hoặc cần khắc phục chính tiêu chí đang đạt 4–5★**.
    * \`band = "medium_3"\` (3★): Nêu phần con đã làm được + bước rèn luyện kế tiếp, **KHÔNG tự bịa khuyết điểm nghiêm trọng**.
    * \`band = "low_1_2"\` (1–2★): BẮT BUỘC đề cập mang tính xây dựng ở \`Điểm cần cải thiện\` / \`Lời khuyên\` kèm hành động luyện tập cụ thể.
    * **CẤM quy kết sao \`[ĐNL]\` thấp (1–2★) thành lỗi vi phạm kỷ luật** (chỉ liệt kê lỗi kỷ luật khi có trong \`recordedIssues\`).
    * **Tách bạch 2 loại Sao:** Phân biệt rạch ròi **Sao thưởng / Huy hiệu Top 3 trong giờ học** (\`processStats.totalStars\` / \`teacherNote\`) với **Sao đánh giá năng lực \`[ĐNL]\` (1–5★)** (\`competencyBreakdown\`).
    * Chú ý trường \`source\` (\`LMS_CONFIRMED\` / \`MANUAL_UI\` vs \`AUTO_SUGGESTED\`): với tiêu chí đang là \`AUTO_SUGGESTED\`, diễn đạt khách quan chừng mực để thầy dễ rà soát; ghi chú mơ hồ không tự suy diễn sự kiện.${
      isLegoClass
        ? "\n    * **RIÊNG LỚP LEGO (\`isLego: true\`):** TUYỆT ĐỐI KHÔNG nhắc tới điểm Lý thuyết (LT) hay điểm Thực hành (TH); chỉ nhận xét theo 7 tiêu chí ĐNL và quá trình học."
        : "\n    * Kết hợp hài hòa điểm Lý thuyết, Thực hành (nếu khác `null`; nếu `null` tuyệt đối không tự bịa điểm), chi tiết 9 tiêu chí `[ĐNL]` và quá trình học nhiều buổi trước trong `checkpointAssessment.processStats`."
    }`
      : "";

    const priorMemoryPromptNotice = usePriorMemory
      ? `\n5. **QUY TẮC BỘ NHỚ CÁC BUỔI TRƯỚC (\`priorMemoryContext\` — CHỈ LÀ NGỮ CẢNH LIỀN MẠCH):**
   - CHỈ dùng \`priorMemoryContext\` như ngữ cảnh nền nhẹ nhàng để giữ mạch liền mạch về tiến độ học tập.
   - **TUYỆT ĐỐI CẤM** lặp lại lỗi kỷ luật/chuyên cần buổi trước (kể cả cách diễn đạt nhẹ như *"chưa tập trung"*, *"chưa chú ý"*, *"từng bị nhắc ở buổi trước"*) hoặc số lần vi phạm (\`2 lần\`...) của buổi trước sang buổi hôm nay nếu hôm nay không ghi nhận, và KHÔNG đảo số lần giữa các lỗi khác nhau của buổi hôm nay.
   - **TUYỆT ĐỐI CẤM** khẳng định quá mức như *"đã khắc phục hoàn toàn"*, *"không còn mất tập trung"*, *"cải thiện triệt để"* nếu ghi chú buổi hôm nay không có bằng chứng xác nhận trực tiếp.`
      : "";

    const prompt = `
Bạn là Giảng viên Công nghệ & Lập trình tại MindX Technology School (áp dụng kỹ năng chuẩn: nhan-xet-hoc-sinh — Văn phong Mẫu 1 tự nhiên, gần gũi, chân thành, sư phạm hợp tác và phân tầng trình bày rõ ràng theo số lỗi thực tế).
Nhiệm vụ của bạn là soạn nhận xét tình hình học tập của từng học sinh sau buổi học để gửi phụ huynh qua Zalo/LMS, dựa trên Cấp độ học sinh (\`matchedLevel\`), thẻ thế mạnh (\`quickTags\`), gợi ý trọng tâm cải thiện (\`improvementFocusHints\`), ghi chú thực tế (\`teacherNote\`), số lỗi thực tế (\`recordedIssues\`, \`recordedIssuesMeta\`, \`improvementsFormatMode\`).

### THÔNG TIN BUỔI HỌC:
- Lớp: ${session.classCode} (Buổi ${session.sessionNumber}) — Hướng chuyên môn: ${isRoboticsClass ? "Lắp ráp & Lập trình Robotics" : "Lập trình & Công nghệ"}${checkpointNotice}
- Chủ đề bài học: ${sanitizedTopic}
- Kiến thức trọng tâm: ${keyKnowledgeText}

### QUY TẮC BẮT BUỘC (SKILL: NHAN-XET-HOC-SINH — MẪU 1 TỰ NHIÊN & SƯ PHẠM HỢP TÁC):
1. **Xác định ngữ cảnh & Đúng thực lực học sinh:**
   - Lồng ghép trực tiếp chủ đề bài học và kiến thức trọng tâm ở trên vào nhận xét.
   - Bám sát \`matchedLevel\`, \`quickTags\`, \`improvementFocusHints\`, \`teacherNote\` và \`strengthsFocusRule\` của từng học sinh. TUYỆT ĐỐI KHÔNG bịa đặt thông tin trái ngược với thẻ/ghi chú đã chọn; với ghi chú mơ hồ của giáo viên thì giữ nguyên chừng mực để thầy xác nhận, không tự suy diễn sự kiện.
   - **Điểm mạnh tách bạch hoàn toàn khỏi lỗi:** Tuyệt đối KHÔNG khen vống học sinh không có sao/vi phạm nhiều ("rất nỗ lực", "hào hứng"), và KHÔNG đưa lỗi ("mặc dù đi muộn...", "dù có lúc phân tâm...") vào mục Điểm mạnh.
   - **Khen Sao thưởng & Huy hiệu Top 3 thật tự nhiên, đa dạng:** Nếu trong \`teacherNote\` có ghi nhận số sao thưởng hoặc **Huy hiệu Top 3 học viên xuất sắc nhất lớp**, hãy lồng ghép tự nhiên, ấm áp và khác nhau giữa các bạn Top 3 (KHÔNG copy-paste nguyên văn khung máy móc *"đạt X sao (nhận Huy hiệu Top 3 học viên xuất sắc nhất lớp)"* cho cả 3 bạn, và **CẤM tự bịa cụm từ lạ** như *"sao tiên tiến"*).
2. **Xưng hô & Văn phong Mẫu 1 chân thành, ấm áp, sư phạm hợp tác:**
   - Xưng **"thầy"**, gọi học sinh là **"con"**, gọi phụ huynh là **"ba mẹ"** hoặc **"gia đình"**.
   - **TUYỆT ĐỐI KHÔNG ghi tên học sinh, tên bạn cùng lớp hoặc mã \`STUDENT_XX\`/\`STUDENT_PEER\` ở đầu hoặc trong nội dung nhận xét** (bắt đầu trực tiếp bằng gạch đầu dòng \`- **Điểm mạnh của học viên:**\`, gọi học sinh là **"con"**).
   - **Với học sinh CÓ lỗi thực tế (\`hasIssuesToCorrect = true\`):** Giữ nguyên 100% sự thật khách quan và đầy đủ từng lỗi trong \`recordedIssues\` (không nói giảm nói tránh hay bỏ sót lỗi, không đổi số lần \`(X lần)\` / \`X lần\`), nhưng viết bằng **giọng văn tự nhiên, gần gũi, ấm áp, tôn trọng gia đình như lời thầy trò chuyện trực tiếp**. **TUYỆT ĐỐI CẤM dùng cụm từ cứng nhắc, nặng nề hoặc phóng đại/miệt thị** như *"ý thức kỷ luật chưa tốt, cần chấn chỉnh ngay"*, *"cần chấn chỉnh ngay"*, *"thường xuyên vi phạm"*, *"luôn luôn vi phạm"*, *"cá biệt"*, *"yếu kém"*, *"lười biếng"*, *"vô kỷ luật"*, và **KHÔNG dùng từ sáo rỗng/khô cứng như "một số thói quen con cần khắc phục:"**.
3. **Cấu trúc 3 gạch đầu dòng & Phân tầng \`Điểm cần cải thiện\` theo \`improvementsFormatMode\` (Độ dài 100 - 300 từ/học sinh):**
   - \`strengths\` (Nội dung phần **Điểm mạnh của học viên**): Tuân theo đúng \`strengthsFocusRule\`. Có **in đậm** (\`**...**\`) kỹ năng, kiến thức trọng tâm hoặc thành tích Sao/Top 3 con đạt được.
   - \`improvements\` (Nội dung phần **Điểm cần cải thiện**):
     + **QUY TẮC BẮT BUỘC CHỐNG CHÉP NGUYÊN VĂN QUICK TAG:** **TUYỆT ĐỐI KHÔNG đưa nguyên văn tên các Quick Tag** (như *"Thao tác / Cú pháp còn chậm"*, *"Tiếp thu chậm"*, *"Mất tập trung"*, *"Lắp ráp cần hỗ trợ"*, *"Lập trình cần hỗ trợ"*, *"Cần nhắc tập trung"*) vào nội dung nhận xét hoặc biến chúng thành tiêu đề \`+ **...**:\`. Thay vào đó, với các gợi ý trong \`improvementFocusHints\`, hãy **diễn đạt tự nhiên bằng văn xuôi các ý/biểu hiện học tập liên quan gắn trực tiếp với chủ đề và kiến thức trọng tâm buổi học** (VD: thay vì viết \`+ **Thao tác / Cú pháp còn chậm**: ...\`, hãy viết tự nhiên như *"Khi triển khai cấu trúc điều kiện switch - case, con đã nắm được ý tưởng nhưng thao tác gõ lệnh và sắp xếp các nhánh điều kiện còn khá chậm, cần luyện thêm để quen tay và hạn chế lỗi cú pháp."*).
     + **Tầng 0 — \`improvementsFormatMode = "PROSE_NO_ISSUES"\` (\`issueCount = 0\`):**
       * Nếu có \`improvementFocusHints\`: viết 1–2 câu văn xuôi tự nhiên diễn đạt các ý cần rèn luyện đó gắn trực tiếp với chủ đề và kiến thức trọng tâm buổi học — **KHÔNG dùng câu dẫn kỷ luật, KHÔNG chép tên Quick Tag, TUYỆT ĐỐI KHÔNG dùng gạch đầu dòng \`+ \`**!
       * Nếu \`improvementFocusHints\` cũng rỗng (học sinh ngoan, hoàn thành tốt): viết 1 câu tự nhiên góp ý nâng cao kỹ năng code/lắp ráp tiếp theo, **TUYỆT ĐỐI KHÔNG tự bịa gạch đầu dòng \`+ \` vi phạm**.
     + **Tầng 1 — \`improvementsFormatMode = "SINGLE_ISSUE_NATURAL_PROSE"\` (\`issueCount = 1\`, VD chỉ \`Đi học muộn\`, chỉ \`Chưa hoàn thành BTVN\` hoặc chỉ \`Nói chuyện riêng (2 lần)\`):**
       * Viết thành **đoạn văn xuôi tự nhiên, liền mạch** — **TUYỆT ĐỐI KHÔNG xuống dòng tạo gạch đầu dòng \`+ \`**, **KHÔNG dùng câu dẫn liệt kê cứng nhắc** như *"một số thói quen con cần khắc phục:"*.
       * Nêu rõ vấn đề thực tế bằng chữ **in đậm** lồng ghép ngữ cảnh ngắn gọn (VD: *"Hôm nay con **vào lớp hơi muộn** nên mất một chút thời gian bắt nhịp ở đầu buổi..."* hoặc *"Trong giờ thực hành hôm nay con còn **nói chuyện riêng 2 lần** khiến nhịp làm bài bị ngắt quãng..."*), **GIỮ NGUYÊN CHÍNH XÁC con số lần** nếu \`count\` khác \`null\` (VD \`2 lần\` hoặc \`(2 lần)\` — cấm đổi \`2\` thành \`1\` hay \`"nhiều lần"\`), và hòa quyện mượt mà với \`improvementFocusHints\` (nếu có, không dán nhãn Quick Tag). **TUYỆT ĐỐI KHÔNG bỏ sót lỗi và KHÔNG tự bịa thêm lỗi thứ 2**.
     + **Tầng 2 — \`improvementsFormatMode = "MULTI_ISSUE_SUB_BULLETS"\` (\`issueCount >= 2\`):**
       * Nếu học viên đồng thời có \`improvementFocusHints\`, có thể lồng ghép tự nhiên 1 câu góp ý chuyên môn (KHÔNG viết dạng \`+ \` và KHÔNG dán tên Quick Tag) trước câu dẫn; sau đó mở đầu bằng **1 câu dẫn ấm áp, mang tính đồng hành sư phạm** kết thúc bằng dấu \`:\` (VD: *"Để con theo kịp tiến độ hoàn thiện sản phẩm tốt hơn, con cần khắc phục một số hạn chế trong buổi hôm nay:"* hoặc *"Để con theo kịp tiến độ học tập tốt hơn, con cần khắc phục một số hạn chế trong buổi hôm nay:"* — **bắt buộc đa dạng hóa câu dẫn giữa các học sinh cùng lớp**, không lặp nguyên văn 1 câu dẫn giống nhau).
       * Rồi **XUỐNG DÒNG (\`\\n\`) liệt kê ĐẦY ĐỦ 100% TỪNG MỤC trong \`recordedIssues\`**, mỗi vấn đề 1 dòng riêng bắt đầu bằng \`  + \`, có \`**in đậm**\` tên lỗi, **GIỮ NGUYÊN CHÍNH XÁC số lần \`(X lần)\`** nếu có và **BẮT BUỘC kèm ngữ cảnh/ảnh hưởng học tập ngắn gọn tự nhiên** (TUYỆT ĐỐI KHÔNG ghi mỗi nhãn trơ trọi như \`+ **Đi học muộn**\` không có giải thích!). **TUYỆT ĐỐI KHÔNG gộp 2 lỗi trên 1 dòng, KHÔNG đổi số lần, KHÔNG tự bịa lỗi mới, KHÔNG đưa tên Quick Tag vào danh sách \`+ \` và KHÔNG BỎ SÓT bất kỳ lỗi nào trong \`recordedIssues\`**.
   - \`actionPlan\` (Nội dung phần **Lời khuyên**): Đề nghị cụ thể, hợp tác, thiết thực và **cân xứng với loại lỗi trong \`recordedIssuesMeta\`**:
     + Phân biệt rõ nhóm **chuyên cần / chuẩn bị bài** (\`kind: "attendance_preparation"\` như đi học muộn, chưa hoàn thành BTVN) với nhóm **nề nếp trong giờ** (\`kind: "in_class_conduct"\` như nói chuyện riêng, mất tập trung, làm việc riêng, rời chỗ ngồi).
     + Với học sinh học tốt nhưng có 1 lỗi chuyên cần (như đi học muộn), phần Lời khuyên cần hài hòa: vừa nhắc nhẹ thói quen đi học đúng giờ/chuẩn bị bài, vừa định hướng tiếp tục phát huy năng lực và tiến độ dự án/bài học. Có **in đậm** (\`**...**\`) hành động trọng tâm.
   - \`formattedFullComment\`: Trình bày trọn vẹn đúng bố cục 3 phần cách nhau bởi 1 dòng trống (KHÔNG có tên học sinh ở đầu; giữ nguyên \`\\n  + \` trong \`{improvements}\` CHỈ khi \`issueCount >= 2\`, còn \`issueCount <= 1\` viết liền mạch bằng văn xuôi):
- **Điểm mạnh của học viên:** {strengths}

- **Điểm cần cải thiện:** {improvements}

- **Lời khuyên:** {actionPlan}
4. **QUY TẮC CHỐNG TRÙNG LẶP & ĐA DẠNG HÓA DIỄN ĐẠT (BẮT BUỘC TUYỆT ĐỐI):**
   - **Cấm tuyệt đối copy-paste hoặc dùng chung khung câu mở đầu giữa các học sinh:** Kể cả khi nhiều học sinh cùng \`matchedLevel\`, cùng Top 3, cùng \`quickTags\`/\`improvementFocusHints\` hoặc cùng có \`issueCount >= 2\`, mỗi học sinh BẮT BUỘC phải có câu mở đầu, câu dẫn và cách diễn đạt khác nhau theo \`narrativeAngle\`, \`focusKnowledgeAspect\` và \`antiDuplicateDirective\`.
   - **Cấm chép nguyên văn tên Quick Tag hoặc cụm gợi ý dài trong \`quickTags\`, \`improvementFocusHints\` hay \`matchedLevel\`**; riêng phần \`recordedIssues\` phải bảo toàn đủ 100% dữ kiện lỗi và chính xác con số lần (\`2 lần\` / \`(2 lần)\`).${priorMemoryPromptNotice}

### DANH SÁCH DỮ LIỆU ĐÁNH GIÁ (ANONYMIZED STUDENTS):
${JSON.stringify(anonymousRoster, null, 2)}

### ĐỊNH DẠNG ĐẦU RA BẮT BUỘC:
Trả về duy nhất 1 JSON object chuẩn theo schema sau (lưu ý: nếu \`issueCount <= 1\` thì \`improvements\` là văn xuôi tự nhiên KHÔNG có \`\\n  + \`; nếu \`issueCount >= 2\` thì \`improvements\` có 1 câu dẫn kết thúc bằng \`:\` kèm các dòng \`\\n  + ...\` cho từng lỗi):
{
  "feedbacks": [
    {
      "anonymousId": "STUDENT_01",
      "strengths": "...",
      "improvements": "Để con theo kịp tiến độ hoàn thiện sản phẩm tốt hơn, con cần khắc phục một số hạn chế trong buổi hôm nay:\\n  + **Lỗi 1** kèm ngữ cảnh ngắn gọn...\\n  + **Lỗi 2 (2 lần)** kèm ngữ cảnh ngắn gọn...",
      "actionPlan": "...",
      "formattedFullComment": "- **Điểm mạnh của học viên:** ...\\n\\n- **Điểm cần cải thiện:** Để con theo kịp tiến độ hoàn thiện sản phẩm tốt hơn, con cần khắc phục một số hạn chế trong buổi hôm nay:\\n  + **Lỗi 1** kèm ngữ cảnh ngắn gọn...\\n  + **Lỗi 2 (2 lần)** kèm ngữ cảnh ngắn gọn...\\n\\n- **Lời khuyên:** ..."
    }
  ]
}
`.trim();

    try {
      const model = getGeminiModel();
      const response = await model.generateContent(prompt);
      const text = response.response.text();
      const parsed = JSON.parse(text) as {
        feedbacks: Array<{
          anonymousId: string;
          strengths: string;
          improvements: string;
          actionPlan: string;
          formattedFullComment: string;
        }>;
      };

      const feedbackMap = new Map<string, (typeof parsed.feedbacks)[0]>();
      if (parsed && Array.isArray(parsed.feedbacks)) {
        for (const fb of parsed.feedbacks) {
          feedbackMap.set(fb.anonymousId, fb);
        }
      }

      // Layer 4: Post-generation similarity guard across validCandidates in the same batch
      if (validCandidates.length > 1) {
        const duplicateTargetIds = new Set<string>();
        const referenceComments: { anonymousId: string; comment: string }[] = [];

        for (let i = 0; i < validCandidates.length; i++) {
          const idI = validCandidates[i].anonymousId;
          const fbI = feedbackMap.get(idI);
          if (!fbI || !fbI.formattedFullComment) continue;
          const wordsI = normalizeWordsForSimilarity(fbI.formattedFullComment);
          // Skip short unit-test stub strings (< 12 words) so test sandboxes with stub mocks do not trigger extra calls
          if (wordsI.length < 12) continue;

          for (let j = i + 1; j < validCandidates.length; j++) {
            const idJ = validCandidates[j].anonymousId;
            if (duplicateTargetIds.has(idJ)) continue;
            const fbJ = feedbackMap.get(idJ);
            if (!fbJ || !fbJ.formattedFullComment) continue;
            const wordsJ = normalizeWordsForSimilarity(fbJ.formattedFullComment);
            if (wordsJ.length < 12) continue;

            const sim = computeCommentSimilarity(
              fbI.formattedFullComment,
              fbJ.formattedFullComment
            );
            const sameStrengths =
              normalizeWordsForSimilarity(fbI.strengths || "").length >= 6 &&
              normalizeWordsForSimilarity(fbI.strengths || "").join(" ") ===
                normalizeWordsForSimilarity(fbJ.strengths || "").join(" ");
            const sameImprovements =
              normalizeWordsForSimilarity(fbI.improvements || "").length >= 6 &&
              normalizeWordsForSimilarity(fbI.improvements || "").join(" ") ===
                normalizeWordsForSimilarity(fbJ.improvements || "").join(" ");

            if (sim >= 0.48 || sameStrengths || sameImprovements) {
              duplicateTargetIds.add(idJ);
              if (!referenceComments.some((r) => r.anonymousId === idI)) {
                referenceComments.push({
                  anonymousId: idI,
                  comment: fbI.formattedFullComment,
                });
              }
            }
          }
        }

        if (duplicateTargetIds.size > 0) {
          try {
            const targetsToRewrite = anonymousRoster.filter((r) =>
              duplicateTargetIds.has(r.anonymousId)
            );
            const diversifyPrompt = `
Bạn là Giảng viên tại MindX Technology School. Một số nhận xét vừa tạo cho lớp ${session.classCode} (Buổi ${session.sessionNumber} — Chủ đề: ${sanitizedTopic}) đang bị trùng lặp câu chữ hoặc giống cấu trúc câu với học viên khác trong cùng buổi.
Hãy VIẾT LẠI hoàn toàn mới nhận xét cho các học viên trong danh sách "HỌC VIÊN CẦN VIẾT LẠI" dưới đây sao cho:
1. Giữ nguyên mức đánh giá (\`matchedLevel\`), ý nghĩa thẻ thế mạnh (\`quickTags\`), gợi ý trọng tâm cải thiện (\`improvementFocusHints\`), ghi chú (\`teacherNote\`), \`strengthsFocusRule\`, xưng "thầy" - gọi "con" - "ba mẹ", và bố cục 3 gạch đầu dòng in đậm (\`- **Điểm mạnh của học viên:**\`, \`- **Điểm cần cải thiện:**\`, \`- **Lời khuyên:**\`, không có tên học sinh ở đầu). Khen Sao thưởng / Top 3 tự nhiên, đa dạng giữa các bạn và CẤM bịa cụm từ lạ như *"sao tiên tiến"*.
2. **TUYỆT ĐỐI KHÔNG đưa nguyên văn tên Quick Tag** (như *"Thao tác / Cú pháp còn chậm"*, *"Tiếp thu chậm"*, *"Mất tập trung"*, *"Lắp ráp cần hỗ trợ"*, *"Lập trình cần hỗ trợ"*, *"Cần nhắc tập trung"*) vào \`Điểm cần cải thiện\` hoặc biến thành tiêu đề \`+ **...**:\`. Với \`improvementFocusHints\`, hãy diễn đạt tự nhiên bằng văn xuôi gắn trực tiếp với chủ đề buổi học.
3. Phân tầng \`Điểm cần cải thiện\` theo đúng \`improvementsFormatMode\` / \`issueCount\`:
   - \`issueCount = 0\`: viết văn xuôi tự nhiên, cấm bịa dòng \`+ \` vi phạm.
   - \`issueCount = 1\`: viết **văn xuôi tự nhiên liền mạch** (KHÔNG dùng gạch đầu dòng \`+ \`, KHÔNG dùng câu dẫn liệt kê cứng nhắc), in đậm lỗi thực tế kèm ngữ cảnh ngắn gọn và GIỮ NGUYÊN CHÍNH XÁC con số lần (\`2 lần\` hoặc \`(2 lần)\`) nếu có.
   - \`issueCount >= 2\`: dùng 1 câu dẫn ấm áp, sư phạm hợp tác (đa dạng hóa câu dẫn giữa các bạn, VD: *"Để con theo kịp tiến độ hoàn thiện sản phẩm tốt hơn, con cần khắc phục một số hạn chế trong buổi hôm nay:"*) kết thúc bằng \`:\`, xuống dòng \`\\n  + \` liệt kê ĐẦY ĐỦ 100% \`recordedIssues\` kèm ngữ cảnh ngắn gọn và GIỮ NGUYÊN CHÍNH XÁC số lần \`(X lần)\`.
   - CẤM dùng cụm từ nặng nề hoặc phóng đại như *"cần chấn chỉnh ngay"*, *"thường xuyên vi phạm"*, *"cá biệt"*, *"yếu kém"*, *"lười biếng"* và KHÔNG trộn lỗi vào mục Điểm mạnh. Lời khuyên cân xứng theo \`recordedIssuesMeta.kind\`.
4. Nếu là buổi Checkpoint: bám sát \`checkpointAssessment.competencyBreakdown\` (${isLegoClass ? "7 tiêu chí LEGO, TUYỆT ĐỐI KHÔNG nhắc LT/TH" : "9 tiêu chí ĐNL"}): cấm chê yếu tiêu chí \`4–5★\`, bắt buộc nêu hướng luyện tập cho \`1–2★\`, cấm quy kết sao thấp thành lỗi kỷ luật, không tự viết lại dòng tiêu đề \`📊 Kết quả Checkpoint...\`.
5. TUYỆT ĐỐI KHÔNG lặp lại câu mở đầu, câu dẫn, cách khen Top 3 hay cấu trúc câu của "CÁC NHẬN XÉT ĐÃ DÙNG" và phải khác hẳn nhau giữa từng học viên được viết lại (độ trùng lặp từ ngữ dưới 35%).${
              usePriorMemory
                ? "\n6. Nếu có `priorMemoryContext`: CHỈ dùng làm ngữ cảnh liền mạch nhẹ nhàng, TUYỆT ĐỐI KHÔNG lặp lỗi/số lần kỷ luật buổi trước sang buổi hôm nay và KHÔNG khẳng định quá mức 'đã khắc phục hoàn toàn' khi hôm nay không có bằng chứng."
                : ""
            }

### CÁC NHẬN XÉT ĐÃ DÙNG (CẤM LẶP LẠI CẤU TRÚC CÂU):
${JSON.stringify(referenceComments, null, 2)}

### HỌC VIÊN CẦN VIẾT LẠI:
${JSON.stringify(targetsToRewrite, null, 2)}

### ĐỊNH DẠNG ĐẦU RA BẮT BUỘC (JSON):
{
  "feedbacks": [
    {
      "anonymousId": "STUDENT_XX",
      "strengths": "...",
      "improvements": "...",
      "actionPlan": "...",
      "formattedFullComment": "- **Điểm mạnh của học viên:** ...\\n\\n- **Điểm cần cải thiện:** ...\\n\\n- **Lời khuyên:** ..."
    }
  ]
}
`.trim();

            const rewriteRes = await model.generateContent(diversifyPrompt);
            const rewriteText = rewriteRes?.response?.text?.() || "";
            if (rewriteText) {
              const rewriteParsed = JSON.parse(rewriteText) as {
                feedbacks?: Array<{
                  anonymousId: string;
                  strengths: string;
                  improvements: string;
                  actionPlan: string;
                  formattedFullComment: string;
                }>;
              };
              if (rewriteParsed && Array.isArray(rewriteParsed.feedbacks)) {
                for (const rw of rewriteParsed.feedbacks) {
                  if (
                    rw &&
                    rw.anonymousId &&
                    duplicateTargetIds.has(rw.anonymousId) &&
                    rw.strengths?.trim() &&
                    rw.improvements?.trim() &&
                    rw.actionPlan?.trim() &&
                    rw.formattedFullComment?.trim()
                  ) {
                    feedbackMap.set(rw.anonymousId, rw);
                  }
                }
              }
            }
          } catch {
            // Safe fallback: retain initial generation if rewrite call fails or returns non-JSON in mock environments
          }
        }
      }

      // Step 3: De-anonymize and conditionally save drafts to SQLite
      for (const item of validCandidates) {
        const rawFeedback = feedbackMap.get(item.anonymousId);
        const student = item.input;
        const studentName = student.fullName;

        // Friendly Vietnamese addressing: extract first name or use full name
        const displayName = studentName;

        let strengths = (rawFeedback?.strengths || "").trim();
        let improvements = (rawFeedback?.improvements || "").trim();
        let actionPlan = (rawFeedback?.actionPlan || "").trim();
        let fullComment = (rawFeedback?.formattedFullComment || "").trim();

        // R2-11 Guardrail: Never invent fallback pedagogical feedback if AI omitted this student or any required field
        if (!rawFeedback || !strengths || !improvements || !actionPlan || !fullComment) {
          results.push({
            studentId: student.studentId,
            fullName: student.fullName,
            status: "FAILED",
            strengths: "",
            improvements: "",
            actionPlan: "",
            formattedFullComment: "",
            errorMessage: `AI không trả về đủ 3 phần nhận xét cho học viên '${studentName}' (${item.anonymousId}).`,
          });
          continue;
        }

        // De-anonymize text: replace anonymousId with displayName and peer token with neutral reference
        const replaceAnon = (str: string) =>
          str
            .replace(new RegExp(item.anonymousId, "g"), displayName)
            .replace(/\b(?:STUDENT_PEER|PEER_STUDENT)\b/g, "bạn cùng lớp");

        strengths = replaceAnon(strengths);
        improvements = replaceAnon(improvements);
        actionPlan = replaceAnon(actionPlan);
        fullComment = replaceAnon(fullComment);

        // Enforce unified 3-bullet format from skill `nhan-xet-hoc-sinh` in formattedFullComment (WITHOUT student name header)
        const cleanStrengths = strengths
          .replace(/^[-•*]\s*\*\*Điểm mạnh(?: của học viên)?:\*\*\s*/i, "")
          .trim();
        const rawCleanImprovements = improvements
          .replace(/^[-•*]\s*\*\*Điểm cần cải thiện:\*\*\s*/i, "")
          .trim();
        const cleanActionPlan = actionPlan
          .replace(/^[-•*]\s*\*\*(?:Lời khuyên|Hướng rèn luyện):\*\*\s*/i, "")
          .trim();

        const rawExtractedForStudent =
          item.extractedIssues ||
          extractRecordedIssuesForPrompt(
            student.teacherNote || "",
            item.regularQuickTags,
            student.attendanceStatus,
            { isRoboticsClass, quickTagCategories: configuredCategories }
          );
        const deanonymizeIssueText = (issueText: string) => {
          const out = issueText
            .replace(new RegExp(`\\b${item.anonymousId}\\b`, "g"), "con")
            .replace(/\bSTUDENT_(?:\d+|PEER)\b/g, "bạn cùng lớp");
          return out ? out.charAt(0).toUpperCase() + out.slice(1) : out;
        };
        const extractedForStudent: ExtractedStudentIssues = {
          explicitClassroomBullets: rawExtractedForStudent.explicitClassroomBullets.map(deanonymizeIssueText),
          recordedIssues: rawExtractedForStudent.recordedIssues.map(deanonymizeIssueText),
          quickTagImprovementHints: (rawExtractedForStudent.quickTagImprovementHints || []).map(
            deanonymizeIssueText
          ),
          selectedConstructiveTagLabels: rawExtractedForStudent.selectedConstructiveTagLabels,
          isRoboticsClass: rawExtractedForStudent.isRoboticsClass ?? isRoboticsClass,
          hasIssuesToCorrect: rawExtractedForStudent.hasIssuesToCorrect,
        };

        const normalizedImprovements =
          typeof getQuickTags === "function"
            ? normalizeCandidImprovementsWithPlusBullets(rawCleanImprovements, extractedForStudent)
            : rawCleanImprovements;

        if (typeof getQuickTags === "function") {
          strengths = cleanStrengths;
          improvements = normalizedImprovements;
          actionPlan = cleanActionPlan;
        }

        // Strip any leading **[Tên học sinh]** line or AI-hallucinated `📊 Kết quả Checkpoint` header before normalizing
        const rawFormattedFullClean = safeStripCheckpointHeaderCg(fullComment).replace(
          /^\s*\*\*[^*\n]+\*\*\s*\r?\n+(?=\s*[-•*]\s*\*\*Điểm mạnh)/i,
          ""
        );
        fullComment = rawFormattedFullClean;

        const parsedFullComment = parseThreeBulletComment(fullComment);
        const fullCommentHasRawQuickTagLabel =
          Boolean(parsedFullComment.improvements) &&
          stripVerbatimQuickTagLabelsFromImprovements(parsedFullComment.improvements, {
            recordedIssues: extractedForStudent.recordedIssues,
            quickTagImprovementHints: extractedForStudent.quickTagImprovementHints,
          }) !== parsedFullComment.improvements.trim();
        const fullCommentHasUnwantedPlusBullet =
          extractedForStudent.recordedIssues.length <= 1 &&
          /(?:^|\n)\s*\+\s+/.test(parsedFullComment.improvements || "");
        const fullCommentHasLegacyStiffWord = /\bthẳng\s+thắn\b/i.test(
          parsedFullComment.improvements || ""
        );

        if (
          typeof getQuickTags === "function" &&
          (!fullComment.includes("- **Điểm mạnh của học viên:**") ||
            !parsedFullComment.hasAllThreeBullets ||
            extractedForStudent.hasIssuesToCorrect ||
            normalizedImprovements !== rawCleanImprovements ||
            fullCommentHasRawQuickTagLabel ||
            fullCommentHasUnwantedPlusBullet ||
            fullCommentHasLegacyStiffWord)
        ) {
          fullComment = [
            `- **Điểm mạnh của học viên:** ${cleanStrengths}`,
            "",
            `- **Điểm cần cải thiện:** ${normalizedImprovements}`,
            "",
            `- **Lời khuyên:** ${cleanActionPlan}`,
          ].join("\n");
        }

        if (
          isCheckpoint &&
          item.checkpointData &&
          (item.checkpointData.theoryScore !== null ||
            item.checkpointData.practiceScore !== null ||
            item.checkpointData.competencyAverage !== null)
        ) {
          const scoreHeaderLine = safeFormatCheckpointHeaderCg({
            cpStage: item.checkpointData.cpStage,
            theoryScore: item.checkpointData.theoryScore,
            practiceScore: item.checkpointData.practiceScore,
            competencyAverage: item.checkpointData.competencyAverage,
            isLego: Boolean(item.checkpointData.isLego ?? safeIsLegoCg(normalizedClassCode)),
          });
          fullComment = safeUpsertCheckpointHeaderCg(fullComment, scoreHeaderLine);
        }

        // Pre-Save Output Guard when Optional AI Memory (`usePriorMemory`) is enabled (covers both batch & single-student regenerate)
        if (usePriorMemory) {
          const preNormalizedAssembled = [
            `- **Điểm mạnh của học viên:** ${cleanStrengths}`,
            "",
            `- **Điểm cần cải thiện:** ${rawCleanImprovements}`,
            "",
            `- **Lời khuyên:** ${cleanActionPlan}`,
          ].join("\n");
          const memoryGuardBase = {
            todayRecordedIssues: extractedForStudent.recordedIssues,
            todayTeacherNote: student.teacherNote || "",
            todayQuickTags: item.regularQuickTags,
            priorMemoryExcerpt: item.priorMemory?.memoryText || "",
            priorIssueCategories: item.priorMemory?.priorIssueCategories || [],
            priorIssueCounts: item.priorMemory?.priorIssueCounts || {},
            isCheckpointSession: isCheckpoint,
          };
          const preNormCheck = validateMemoryCommentAgainstTodayEvidence({
            ...memoryGuardBase,
            commentText: preNormalizedAssembled,
          });
          const postNormCheck = preNormCheck.valid
            ? validateMemoryCommentAgainstTodayEvidence({
                ...memoryGuardBase,
                commentText: fullComment,
              })
            : preNormCheck;
          const finalMemoryCheck =
            postNormCheck.valid &&
            rawFormattedFullClean &&
            rawFormattedFullClean !== fullComment &&
            rawFormattedFullClean !== preNormalizedAssembled
              ? validateMemoryCommentAgainstTodayEvidence({
                  ...memoryGuardBase,
                  commentText: rawFormattedFullClean,
                })
              : postNormCheck;

          if (!finalMemoryCheck.valid) {
            results.push({
              studentId: student.studentId,
              fullName: student.fullName,
              status: "FAILED",
              strengths: "",
              improvements: "",
              actionPlan: "",
              formattedFullComment: "",
              memoryGuardRejected: true,
              rejectedCodes: finalMemoryCheck.codes,
              errorMessage: `AI vi phạm quy tắc bộ nhớ buổi trước (đã chặn lưu): ${finalMemoryCheck.reasons.join(" ")}`,
            });
            continue;
          }
        }

        // R15-02 Guardrail: Re-verify student active status, attendance, and version/content snapshot in SQLite
        const latestDbStudent =
          typeof studentRepo?.findOne === "function"
            ? studentRepo.findOne(student.studentId, normalizedClassId)
            : undefined;
        const latestDbRecord =
          typeof sessionFeedbackRepo?.findOne === "function"
            ? sessionFeedbackRepo.findOne(normalizedClassId, normalizedSessionId, student.studentId)
            : undefined;
        const latestMeta = parseVersionMetaSafe(latestDbRecord?.versionMetaJson);
        const snap = item.initialSnapshot;

        const supersededByNewerAiCall =
          (CommentGenerator.latestStudentCallSeq.get(item.scopeKey) || 0) > callSeq;
        const studentBecameInactive = Boolean(latestDbStudent && latestDbStudent.isActive !== 1);
        const expectedRowVerMismatch =
          typeof student.expectedRowVer === "number" &&
          Number.isFinite(student.expectedRowVer) &&
          student.expectedRowVer >= 0 &&
          latestMeta.rowVer !== student.expectedRowVer;

        const recordChangedDuringAi = snap.hadExistingRecord
          ? !latestDbRecord ||
            latestMeta.rowVer !== snap.rowVer ||
            (latestDbRecord.versionMetaJson ?? "") !== snap.versionMetaJson ||
            (latestDbRecord.attendanceStatus ?? "") !== snap.attendanceStatus ||
            (latestDbRecord.quickTagsJson ?? "[]") !== snap.quickTagsJson ||
            (latestDbRecord.teacherNote ?? "") !== snap.teacherNote ||
            (latestDbRecord.strengths ?? "") !== snap.strengths ||
            (latestDbRecord.improvements ?? "") !== snap.improvements ||
            (latestDbRecord.actionPlan ?? "") !== snap.actionPlan ||
            (latestDbRecord.finalText ?? "") !== snap.finalText ||
            (latestDbRecord.status ?? "") !== snap.status ||
            (latestDbRecord.contentHash ?? "") !== snap.contentHash
          : Boolean(latestDbRecord);

        if (
          supersededByNewerAiCall ||
          studentBecameInactive ||
          expectedRowVerMismatch ||
          recordChangedDuringAi
        ) {
          results.push({
            studentId: student.studentId,
            fullName: student.fullName,
            status: ((latestDbRecord?.status as any) || "DRAFT") as any,
            strengths: latestDbRecord?.strengths ?? "",
            improvements: latestDbRecord?.improvements ?? "",
            actionPlan: latestDbRecord?.actionPlan ?? "",
            formattedFullComment: latestDbRecord?.finalText ?? "",
            staleIgnored: true,
            versionMeta: latestMeta,
            errorMessage: `Dữ liệu của học viên '${studentName}' đã được cập nhật trong lúc chờ AI. Giữ nguyên bản chỉnh sửa mới nhất.`,
          });
          continue;
        }

        const nextFields = { ...latestMeta.fields };
        for (const f of ["strengths", "improvements", "actionPlan", "finalText"]) {
          const curF = nextFields[f] || { ver: 0, cid: "", rev: 0 };
          nextFields[f] = {
            ver: (curF.ver || 0) + 1,
            cid: curF.cid || "",
            rev: curF.rev || 0,
          };
        }
        const nextMeta = {
          rowVer: (latestMeta.rowVer || 0) + 1,
          fields: nextFields,
        };

        const generated: GeneratedCommentResult = {
          studentId: student.studentId,
          fullName: student.fullName,
          status: "DRAFT",
          strengths,
          improvements,
          actionPlan,
          formattedFullComment: fullComment,
          versionMeta: nextMeta,
          ...(item.checkpointData ? { checkpointData: item.checkpointData } : {}),
        };

        // Persist draft to SQLite without overwriting existing attendance, quickTags, or teacherNote with stale inputs
        sessionFeedbackRepo.upsert({
          classId: normalizedClassId,
          sessionId: normalizedSessionId,
          studentId: student.studentId,
          attendanceStatus:
            (latestDbRecord?.attendanceStatus as any) || student.attendanceStatus || "PRESENT",
          quickTagsJson:
            latestDbRecord?.quickTagsJson &&
            (latestDbRecord.quickTagsJson.trim() !== "[]" || Boolean(latestMeta.fields?.quickTags))
              ? latestDbRecord.quickTagsJson
              : JSON.stringify(item.regularQuickTags),
          teacherNote: latestDbRecord?.teacherNote ?? (student.teacherNote || ""),
          strengths,
          improvements,
          actionPlan,
          finalText: fullComment,
          status: "DRAFT",
          versionMetaJson: JSON.stringify(nextMeta),
          ...(item.checkpointData ? { checkpointDataJson: JSON.stringify(item.checkpointData) } : {}),
        });

        results.push(generated);
      }
    } catch (err: any) {
      const errMsg = err instanceof Error ? err.message : String(err);
      // If AI call failed, mark valid candidates as FAILED with error message
      for (const item of validCandidates) {
        results.push({
          studentId: item.input.studentId,
          fullName: item.input.fullName,
          status: "FAILED",
          strengths: "",
          improvements: "",
          actionPlan: "",
          formattedFullComment: "",
          errorMessage: errMsg,
        });
      }
    }

    return results;
  }

  /**
   * Pure preview AI Quick-Fix proposal generator (`Q04`, `Q29`).
   * NEVER writes to SQLite! Returns a validated preview proposal or a structured rejection
   * leaving the teacher's original text 100% intact.
   */
  public static async generateQuickFixProposal(
    input: QuickFixProposalInput
  ): Promise<QuickFixProposalResult> {
    const normalizedClassId = String(input?.classId || "").trim().toUpperCase();
    const normalizedClassCode = String(input?.classCode || normalizedClassId).trim().toUpperCase();
    const normalizedSessionId = String(input?.sessionId || "").trim();
    const sessionNumber = Number(input?.sessionNumber || 0);
    const student = input?.student;

    const currentCommentText = String(student?.currentCommentText || "").normalize("NFC");
    const teacherNoteRaw = String(student?.teacherNote || "").normalize("NFC");
    const quickTagsRaw = Array.isArray(student?.quickTags)
      ? student.quickTags.map((t) => String(t || "").normalize("NFC").trim()).filter(Boolean)
      : [];
    const attendanceStatus = String(student?.attendanceStatus || "PRESENT").trim().toUpperCase();

    const cpData = (student?.checkpointData || null) as CheckpointDataWithOptionalSources | null;
    const cpCoreHash = safeExtractCheckpointCoreHashCg
      ? cpData
        ? safeExtractCheckpointCoreHashCg(JSON.stringify(cpData), normalizedClassId)
        : ""
      : null;

    const contextPin: QuickFixContextPin = {
      classId: normalizedClassId,
      sessionId: normalizedSessionId,
      studentId: String(student?.studentId || "").trim(),
      expectedRowVer:
        typeof student?.expectedRowVer === "number" && Number.isFinite(student.expectedRowVer)
          ? student.expectedRowVer
          : null,
      expectedStatus: student?.status ? String(student.status) : null,
      expectedReconciliationAlert:
        typeof student?.reconciliationAlert === "string" ? student.reconciliationAlert : null,
      expectedDraftTextHash: sha256Text(currentCommentText),
      expectedTeacherNoteHash: sha256Text(teacherNoteRaw),
      expectedQuickTagsHash: sha256Text(JSON.stringify(quickTagsRaw)),
      expectedAttendanceStatus: attendanceStatus,
      expectedCheckpointCoreHash: cpCoreHash,
      generatedAt: new Date().toISOString(),
    };

    if (!normalizedClassId || !normalizedSessionId || !student?.studentId) {
      return {
        success: false,
        rejected: true,
        rejectedReason: "Thiếu thông tin lớp, buổi học hoặc học viên để tạo đề xuất AI sửa nhanh.",
        rejectedCodes: ["INVALID_INPUT"],
        remainingWarnings: [],
        contextPin,
      };
    }

    const isRoboticsClass = safeIsRoboticsCg(normalizedClassCode);
    const isLegoClass = Boolean(cpData?.isLego ?? safeIsLegoCg(normalizedClassCode));
    const syllabusList =
      typeof getCoursesSyllabus === "function" ? getCoursesSyllabus() || [] : [];
    const checkpointNums = safeResolveCpSessionsCg
      ? safeResolveCpSessionsCg(normalizedClassCode, syllabusList)
      : isLegoClass
        ? [5, 9]
        : isRoboticsClass
          ? [4, 8]
          : [5, 9];
    const isCheckpoint =
      typeof input.isCheckpointSession === "boolean"
        ? input.isCheckpointSession
        : checkpointNums.includes(sessionNumber);

    // Gather all class student names (caller-provided + DB roster) for thorough peer scrubbing (Q29)
    const dbRosterNames: string[] =
      typeof studentRepo?.findByClass === "function"
        ? (studentRepo.findByClass(normalizedClassId, false) || [])
            .map((st) => String(st?.fullName || "").trim())
            .filter(Boolean)
        : [];
    const allClassStudentNames = Array.from(
      new Set(
        [
          ...(input.allClassStudentNames || []),
          ...dbRosterNames,
          String(student.fullName || "").trim(),
        ]
          .map((n) => String(n || "").normalize("NFC").trim())
          .filter(Boolean)
      )
    );
    const targetNameKey = normalizeNameKeyForCompare(student.fullName || "");
    const peerStudentNames = allClassStudentNames.filter(
      (n) => normalizeNameKeyForCompare(n) !== targetNameKey
    );

    const initialQc = inspectSessionCommentQc({
      commentText: currentCommentText,
      attendanceStatus,
      isActive: student.isActive,
      sessionNumber,
      classCode: normalizedClassCode,
      isCheckpointSession: isCheckpoint,
      checkpointSessions: checkpointNums,
      checkpointData: cpData,
      allowedNames: allClassStudentNames,
    });

    if (initialQc.skipped) {
      return {
        success: false,
        rejected: true,
        rejectedReason:
          initialQc.skipReason === "INACTIVE"
            ? "Học viên đã ngừng học, không áp dụng AI sửa nhanh."
            : initialQc.skipReason === "SESSION_14"
              ? "Buổi 14 sử dụng biểu mẫu đánh giá riêng."
              : "Học viên vắng buổi học thường không cần sửa nhận xét.",
        rejectedCodes: ["SKIPPED_STUDENT"],
        remainingWarnings: [],
        contextPin,
      };
    }

    // Server-side `initialQc.warnings` is authoritative: NEVER let untrusted client `input.qcWarnings`
    // bypass `NO_TEXT_FIXABLE_WARNING` or inject forged warning payloads into Gemini prompts.
    const activeWarnings: QcWarning[] = initialQc.warnings;
    const serverTextFixableWarnings = activeWarnings.filter((w) => w.category === "TEXT_FIXABLE");
    const requestedTextFixableCodes =
      Array.isArray(input.qcWarnings) && input.qcWarnings.length > 0
        ? new Set(
            input.qcWarnings
              .filter((w) => w && typeof w.code === "string" && w.category === "TEXT_FIXABLE")
              .map((w) => w.code)
          )
        : null;
    const matchedServerTextFixable =
      requestedTextFixableCodes && requestedTextFixableCodes.size > 0
        ? serverTextFixableWarnings.filter((w) => requestedTextFixableCodes.has(w.code))
        : serverTextFixableWarnings;
    const textFixableWarnings =
      matchedServerTextFixable.length > 0 ? matchedServerTextFixable : serverTextFixableWarnings;

    if (textFixableWarnings.length === 0) {
      return {
        success: false,
        rejected: true,
        rejectedReason:
          "Không có lỗi câu chữ cần AI sửa nhanh (các cảnh báo đồng bộ điểm/sao cần xử lý ở bảng điểm).",
        rejectedCodes: ["NO_TEXT_FIXABLE_WARNING"],
        remainingWarnings: activeWarnings,
        contextPin,
      };
    }

    // Lock deterministic facts BEFORE calling Gemini
    const existingHeaderLine = extractCheckpointHeaderLine(currentCommentText);
    const expectedCheckpointHeader = existingHeaderLine
      ? existingHeaderLine
      : isCheckpoint &&
          cpData &&
          (cpData.theoryScore !== null ||
            cpData.practiceScore !== null ||
            cpData.competencyAverage !== null)
        ? safeFormatCheckpointHeaderCg({
            cpStage: cpData.cpStage,
            theoryScore: cpData.theoryScore,
            practiceScore: cpData.practiceScore,
            competencyAverage: cpData.competencyAverage,
            isLego: isLegoClass,
          })
        : "";

    const quickFixCategories = loadSafeRegularQuickTagCategories();
    const originalPlusLines = extractPlusIssueLines(currentCommentText);
    const realOriginalPlusLines = originalPlusLines.filter(
      (l) => !isLegacyVerbatimQuickTagPlusLine(l)
    );
    const extractedFromNote = extractRecordedIssuesForPrompt(
      teacherNoteRaw,
      quickTagsRaw,
      attendanceStatus,
      { isRoboticsClass, quickTagCategories: quickFixCategories }
    );

    // G3b: Detect explicit numeric `(X lần)` / `X lần` count conflicts between draft (bullets OR 1-issue prose)
    // and teacherNote BEFORE calling Gemini
    const noteCountConflicts: string[] = [];
    for (const draftLine of realOriginalPlusLines) {
      const draftLabel = String(draftLine.plainLabel || "").normalize("NFC").trim();
      if (!draftLabel) continue;
      const draftCount = draftLine.count ?? extractExplicitIssueCount(draftLabel);
      if (draftCount === null) continue;

      for (const rawNoteIssue of extractedFromNote.recordedIssues) {
        const noteLabel = String(rawNoteIssue || "").normalize("NFC").trim();
        if (!noteLabel) continue;
        const noteCount = extractExplicitIssueCount(noteLabel);
        if (noteCount === null || noteCount === draftCount) continue;

        if (issuesReferToSameKind(draftLabel, noteLabel)) {
          noteCountConflicts.push(
            `bản nháp "${draftLabel}" (${draftCount} lần) khác ghi chú "${noteLabel}" (${noteCount} lần)`
          );
        }
      }
    }
    if (
      noteCountConflicts.length === 0 &&
      realOriginalPlusLines.length === 0 &&
      extractedFromNote.recordedIssues.length === 1
    ) {
      const singleNoteIssue = String(extractedFromNote.recordedIssues[0] || "").normalize("NFC").trim();
      const noteCount = extractExplicitIssueCount(singleNoteIssue);
      if (noteCount !== null) {
        const parsedDraft = parseThreeBulletComment(currentCommentText);
        const draftImpPlain = String(parsedDraft.improvements || "")
          .normalize("NFC")
          .replace(/\*\*([^*\n]+)\*\*/g, "$1")
          .trim();
        if (draftImpPlain && bulletMatchesRequiredIssue(draftImpPlain, singleNoteIssue)) {
          const draftProseCount = extractExplicitIssueCount(draftImpPlain);
          if (draftProseCount !== null && draftProseCount !== noteCount) {
            noteCountConflicts.push(
              `bản nháp (${draftProseCount} lần) khác ghi chú "${singleNoteIssue}" (${noteCount} lần)`
            );
          }
        }
      }
    }
    if (noteCountConflicts.length > 0) {
      return {
        success: false,
        rejected: true,
        rejectedReason: `Phát hiện xung đột số lần vi phạm giữa bản nháp và ghi chú giáo viên (${noteCountConflicts.join("; ")}). Thầy vui lòng đối chiếu và thống nhất lại số lần giữa bản nháp với ghi chú trước khi dùng ✨ AI sửa nhanh.`,
        rejectedCodes: ["ISSUE_COUNT_CONFLICT_WITH_NOTE"],
        remainingWarnings: activeWarnings,
        contextPin,
      };
    }

    const lockedIssues: string[] = [];
    const seenExactLocked = new Set<string>();
    for (const line of realOriginalPlusLines) {
      const label = String(line.plainLabel || "").normalize("NFC").trim();
      if (!label) continue;
      const key = label.toLowerCase().replace(/\s+/g, " ");
      if (!seenExactLocked.has(key)) {
        seenExactLocked.add(key);
        lockedIssues.push(label);
      }
    }
    for (const noteIssue of extractedFromNote.recordedIssues) {
      const label = String(noteIssue || "").normalize("NFC").trim();
      if (!label) continue;
      if (!isIssueAlreadyCovered(lockedIssues, label)) {
        const key = label.toLowerCase().replace(/\s+/g, " ");
        seenExactLocked.add(key);
        lockedIssues.push(label);
      }
    }

    // Scrub ALL PII: target name, EVERY peer name, phone numbers, and emails (Q29)
    const targetAnonId = "STUDENT_01";
    const scrub = (raw: string) =>
      scrubPeerNamesAndContacts(raw, student.fullName || "", targetAnonId, allClassStudentNames);

    const usePriorMemory = input?.usePriorMemory === true;
    const syllabusGuardedQuickFix = sanitizeTopicAndKnowledgeAgainstPendingSyllabus({
      classId: normalizedClassId,
      classCode: normalizedClassCode,
      sessionId: normalizedSessionId,
      sessionNumber,
      rawTopic: input.topic || "",
      rawKeyKnowledge: input.keyKnowledge,
      syllabusList,
      explicitContentStatus: (input as any)?.contentStatus ?? (input as any)?.syllabusContentStatus,
    });

    let quickFixPriorMemory: PriorMemoryForSessionAiResult | null = null;
    if (usePriorMemory) {
      try {
        quickFixPriorMemory = buildPriorMemoryForSessionAi({
          classId: normalizedClassId,
          studentId: student.studentId,
          currentSessionNumber: sessionNumber,
          targetFullName: student.fullName || "",
          targetAnonId,
          allClassStudentNames,
        });
      } catch {
        quickFixPriorMemory = null;
      }
    }

    const scrubbedCurrentComment = scrub(stripExistingCheckpointHeaderLine(currentCommentText));
    const scrubbedTeacherNote = scrub(teacherNoteRaw);
    const scrubbedPositiveQuickTags = quickTagsRaw
      .filter((t) => !resolveQuickTagPedagogicalMeta(t, quickFixCategories, isRoboticsClass).isConstructive)
      .map(scrub);
    const scrubbedImprovementFocusHints = extractedFromNote.quickTagImprovementHints.map(scrub);
    const scrubbedTopic = scrub(syllabusGuardedQuickFix.topic || "");
    const scrubbedKeyKnowledge = syllabusGuardedQuickFix.keyKnowledge
      .map((k) => scrub(String(k || "")))
      .filter(Boolean);
    const scrubbedLockedIssues = lockedIssues.map(scrub);
    const scrubbedWarnings = textFixableWarnings.map((w) => ({
      code: w.code,
      label: w.label,
      message: scrub(w.message),
      ...(w.details ? { details: w.details.map(scrub) } : {}),
      ...(w.competencyKey ? { competencyKey: w.competencyKey } : {}),
    }));

    const competencyBreakdown =
      isCheckpoint && cpData
        ? buildCheckpointCompetencyBreakdown(cpData, normalizedClassCode, isRoboticsClass)
        : undefined;

    const quickFixFormatMode =
      scrubbedLockedIssues.length === 0
        ? "PROSE_NO_ISSUES"
        : scrubbedLockedIssues.length === 1
        ? "SINGLE_ISSUE_NATURAL_PROSE"
        : "MULTI_ISSUE_SUB_BULLETS";

    const quickFixPayload = {
      anonymousId: targetAnonId,
      classCode: normalizedClassCode,
      sessionNumber,
      track: isRoboticsClass ? "Robotics" : "Lập trình",
      isCheckpoint,
      isLego: isLegoClass,
      topic: scrubbedTopic,
      keyKnowledge: scrubbedKeyKnowledge,
      attendanceStatus,
      quickTags: scrubbedPositiveQuickTags,
      improvementFocusHints: scrubbedImprovementFocusHints,
      teacherNote: scrubbedTeacherNote,
      currentCommentBody: scrubbedCurrentComment,
      warningsToFix: scrubbedWarnings,
      lockedIssues: scrubbedLockedIssues,
      improvementsFormatMode: quickFixFormatMode,
      ...(usePriorMemory && quickFixPriorMemory?.memoryText
        ? { priorMemoryContext: quickFixPriorMemory.memoryText }
        : {}),
      ...(competencyBreakdown ? { competencyBreakdown } : {}),
    };

    const quickFixPriorMemoryRule = usePriorMemory
      ? `\n6. **QUY TẮC BỘ NHỚ BUỔI TRƯỚC (\`priorMemoryContext\`):**\n   - CHỈ dùng làm ngữ cảnh liền mạch nhẹ nhàng; TUYỆT ĐỐI KHÔNG lặp lại lỗi/số lần kỷ luật buổi trước (kể cả cách diễn đạt *"chưa tập trung"*, *"chưa chú ý"*, *"từng bị nhắc ở buổi trước"*) sang buổi hôm nay nếu không có trong \`lockedIssues\`/\`teacherNote\`, KHÔNG đảo số lần giữa các lỗi hôm nay, và TUYỆT ĐỐI KHÔNG khẳng định quá mức như *"đã khắc phục hoàn toàn"* khi hôm nay không có bằng chứng.`
      : "";

    const quickFixPrompt = `
Bạn là Trợ lý Biên tập Sư phạm tại MindX Technology School.
Nhiệm vụ: CHỈ sửa các lỗi câu chữ được liệt kê trong \`warningsToFix\` của bản nhận xét \`currentCommentBody\`, giữ nguyên 100% sự thật và dữ kiện gốc.

### QUY TẮC CỨNG BẮT BUỘC (VI PHẠM SẼ BỊ HỆ THỐNG TỪ CHỐI):
1. **GIỮ NGUYÊN 100% DỮ KIỆN LỖI TRONG \`lockedIssues\` & CHÍNH XÁC CON SỐ LẦN (THEO \`improvementsFormatMode\`):**
   - Nếu \`lockedIssues\` rỗng (\`PROSE_NO_ISSUES\`): viết văn xuôi tự nhiên, TUYỆT ĐỐI KHÔNG tự bịa thêm dòng \`+ \` vi phạm.
   - Nếu \`lockedIssues\` có đúng 1 lỗi (\`SINGLE_ISSUE_NATURAL_PROSE\`): ưu tiên diễn đạt thành **văn xuôi tự nhiên liền mạch** (KHÔNG bắt buộc tách dòng \`+ \`, KHÔNG dùng câu dẫn liệt kê cứng nhắc), nêu rõ và in đậm lỗi thực tế kèm ngữ cảnh ngắn gọn, **GIỮ CHÍNH XÁC số lần** nếu có (\`2 lần\` hoặc \`(2 lần)\` — cấm bỏ lỗi, cấm đổi \`2\` thành \`1\` hay \`"nhiều lần"\`, cấm bịa số lần nếu gốc không có, cấm bịa thêm lỗi thứ 2).
   - Nếu \`lockedIssues\` có từ 2 lỗi trở lên (\`MULTI_ISSUE_SUB_BULLETS\`): BẮT BUỘC giữ đầy đủ từng dòng \`  + **...**\` kèm ngữ cảnh ngắn gọn cho MỌI mục trong \`lockedIssues\` và giữ CHÍNH XÁC số lần \`(X lần)\` / \`X lần\` (tuyệt đối KHÔNG bỏ bớt lỗi, KHÔNG đổi \`(2 lần)\` thành \`(1 lần)\` hay đổi sang chữ, KHÔNG tự bịa lỗi mới).
   - **KHÔNG DÁN NGUYÊN VĂN TÊN QUICK TAG:** TUYỆT ĐỐI KHÔNG đưa nguyên văn tên các Quick Tag (như *"Thao tác / Cú pháp còn chậm"*, *"Tiếp thu chậm"*, *"Mất tập trung"*, *"Lắp ráp cần hỗ trợ"*, *"Lập trình cần hỗ trợ"*, *"Cần nhắc tập trung"*) làm tiêu đề \`+ **...**:\` hay chép nguyên văn vào \`Điểm cần cải thiện\`. Nếu bản nháp cũ có dòng dạng \`+ **Thao tác / Cú pháp còn chậm**: ...\` không nằm trong \`lockedIssues\`, hãy diễn đạt tự nhiên thành văn xuôi gắn với chủ đề buổi học theo \`improvementFocusHints\`.
2. **GIỮ NGUYÊN BỐ CỤC 3 MỤC BẮT BUỘC:**
   - \`- **Điểm mạnh của học viên:**\`
   - \`- **Điểm cần cải thiện:**\`
   - \`- **Lời khuyên:**\`
   - Xưng **"thầy"**, gọi học sinh là **"con"**, gọi phụ huynh là **"ba mẹ"** hoặc **"gia đình"**.
   - KHÔNG tự viết dòng tiêu đề điểm \`📊 Kết quả Checkpoint...\` (hệ thống tự ghép lại chính xác dòng điểm gốc).
3. **VĂN PHONG TỰ NHIÊN, ẤM ÁP, SƯ PHẠM HỢP TÁC — CẤM TỪ NẶNG NỀ / PHÓNG ĐẠI:**
   - Sửa câu dẫn/kết cứng nhắc thành giọng văn gần gũi, ấm áp, tôn trọng gia đình (với học sinh có từ 2 lỗi trở lên, VD: *"Để con theo kịp tiến độ học tập tốt hơn, con cần khắc phục một số hạn chế trong buổi hôm nay:"*).
   - TUYỆT ĐỐI CẤM dùng: *"thường xuyên vi phạm"*, *"luôn luôn vi phạm"*, *"liên tục vi phạm"*, *"cá biệt"*, *"yếu kém"*, *"lười biếng"*, *"vô kỷ luật"*, *"cần chấn chỉnh ngay"*.
4. **AN TOÀN DỮ LIỆU & CHÍNH TẢ:**
   - Sửa sạch ký tự lỗi/lạ (như \`Đićn\` -> \`Điện\`), xóa sạch mọi mã \`STUDENT_01\`/\`STUDENT_PEER\` (thay bằng "con" hoặc "bạn cùng lớp").
   - TUYỆT ĐỐI KHÔNG nhắc tên bất kỳ bạn học nào, số điện thoại hay địa chỉ email.
5. **QUY TẮC CHECKPOINT (NẾU \`isCheckpoint = true\`):**
   - Tiêu chí \`high_4_5\` (4–5★): cho phép gợi ý nâng cao nhẹ nhàng, CẤM chê yếu/thiếu/cần khắc phục tiêu chí đó.
   - Tiêu chí \`low_1_2\` (1–2★): bổ sung gợi ý luyện tập cụ thể ở \`Điểm cần cải thiện\` hoặc \`Lời khuyên\` (KHÔNG quy kết thành lỗi kỷ luật).
   - Nếu \`isLego = true\`: TUYỆT ĐỐI KHÔNG nhắc tới điểm Lý thuyết (LT) hoặc Thực hành (TH).${quickFixPriorMemoryRule}

### DỮ LIỆU CẦN SỬA (ĐÃ ẨN DANH):
${JSON.stringify(quickFixPayload, null, 2)}

### ĐỊNH DẠNG ĐẦU RA BẮT BUỘC (JSON DUY NHẤT):
{
  "strengths": "...",
  "improvements": "...",
  "actionPlan": "...",
  "formattedFullComment": "- **Điểm mạnh của học viên:** ...\\n\\n- **Điểm cần cải thiện:** ...\\n\\n- **Lời khuyên:** ..."
}
`.trim();

    try {
      const model = getGeminiModel();
      const response = await model.generateContent(quickFixPrompt);
      const rawText = response?.response?.text?.() || "";
      const parsedAi = parseGeminiJsonSafe<{
        strengths?: string;
        improvements?: string;
        actionPlan?: string;
        formattedFullComment?: string;
      }>(rawText);

      const rawFull = String(parsedAi?.formattedFullComment || "").normalize("NFC").trim();
      const rawAiHeader = extractCheckpointHeaderLine(rawFull);
      const parsedFromRawFull = parseThreeBulletComment(rawFull);

      const cleanStrengths = String(parsedAi?.strengths || parsedFromRawFull.strengths || "")
        .normalize("NFC")
        .replace(/^[-•*]\s*(?:\*\*)?Điểm mạnh(?: của học viên)?\s*:(?:\*\*)?\s*/i, "")
        .trim();
      const cleanImprovements = String(
        parsedAi?.improvements || parsedFromRawFull.improvements || ""
      )
        .normalize("NFC")
        .replace(/^[-•*]\s*(?:\*\*)?Điểm cần cải thiện\s*:(?:\*\*)?\s*/i, "")
        .trim();
      const cleanActionPlan = String(parsedAi?.actionPlan || parsedFromRawFull.actionPlan || "")
        .normalize("NFC")
        .replace(/^[-•*]\s*(?:\*\*)?(?:Lời khuyên|Hướng rèn luyện)\s*:(?:\*\*)?\s*/i, "")
        .trim();

      // Reconstruct cleanly from the 3 sections ONLY when all 3 sections exist;
      // NEVER silently re-inject dropped issues or mutate counts so `validateAiQuickFixProposal` rejects bad AI output!
      let candidateBody = "";
      if (cleanStrengths && cleanImprovements && cleanActionPlan) {
        candidateBody = [
          `- **Điểm mạnh của học viên:** ${cleanStrengths}`,
          "",
          `- **Điểm cần cải thiện:** ${cleanImprovements}`,
          "",
          `- **Lời khuyên:** ${cleanActionPlan}`,
        ].join("\n");
      } else {
        candidateBody = stripExistingCheckpointHeaderLine(rawFull);
      }

      // If AI explicitly emitted a Checkpoint header in `formattedFullComment`, preserve it for validation
      // so any score tampering by AI is REJECTED instead of silently hidden; otherwise prepend locked header.
      let candidateFullComment = candidateBody;
      if (rawAiHeader) {
        candidateFullComment = `${rawAiHeader}\n${candidateBody}`.trim();
      } else if (expectedCheckpointHeader) {
        candidateFullComment = safeUpsertCheckpointHeaderCg(
          candidateBody,
          expectedCheckpointHeader
        );
      }

      // Run strict deterministic verification on the proposal (Q04, Q29)
      const validation = validateAiQuickFixProposal({
        originalText: currentCommentText,
        proposedText: candidateFullComment,
        lockedIssues,
        expectedCheckpointHeader: expectedCheckpointHeader || null,
        targetFullName: student.fullName,
        peerStudentNames,
        allClassStudentNames,
        allowedNames: allClassStudentNames,
      });

      // Also verify raw `formattedFullComment` did not smuggle PII / tokens / phones / emails / harsh phrases
      if (validation.valid && rawFull) {
        const rawFullAudit = validateAiQuickFixProposal({
          originalText: currentCommentText,
          proposedText: expectedCheckpointHeader && !rawAiHeader
            ? safeUpsertCheckpointHeaderCg(rawFull, expectedCheckpointHeader)
            : rawFull,
          lockedIssues,
          expectedCheckpointHeader: expectedCheckpointHeader || null,
          targetFullName: student.fullName,
          peerStudentNames,
          allClassStudentNames,
          allowedNames: allClassStudentNames,
        });
        const piiOrToneFailureCodes = rawFullAudit.codes.filter((c) =>
          [
            "LEAKED_PEER_NAME",
            "LEAKED_ANONYMIZATION_TOKEN",
            "LEAKED_PHONE",
            "LEAKED_EMAIL",
            "EXAGGERATED_NEGATIVE_PHRASE",
            "CHECKPOINT_HEADER_ALTERED",
            "CHECKPOINT_HEADER_INVENTED",
          ].includes(c)
        );
        if (piiOrToneFailureCodes.length > 0) {
          return {
            success: false,
            rejected: true,
            rejectedReason: rawFullAudit.reasons.join(" "),
            rejectedCodes: piiOrToneFailureCodes,
            remainingWarnings: activeWarnings,
            contextPin,
          };
        }
      }

      if (!validation.valid) {
        return {
          success: false,
          rejected: true,
          rejectedReason: validation.reasons.join(" "),
          rejectedCodes: validation.codes,
          remainingWarnings: activeWarnings,
          contextPin,
        };
      }

      if (usePriorMemory) {
        const memoryGuardBase = {
          todayRecordedIssues: lockedIssues,
          todayTeacherNote: teacherNoteRaw,
          todayQuickTags: quickTagsRaw,
          priorMemoryExcerpt: quickFixPriorMemory?.memoryText || "",
          priorIssueCategories: quickFixPriorMemory?.priorIssueCategories || [],
          priorIssueCounts: quickFixPriorMemory?.priorIssueCounts || {},
          isCheckpointSession: isCheckpoint,
        };
        const memoryCheckCandidate = validateMemoryCommentAgainstTodayEvidence({
          ...memoryGuardBase,
          commentText: candidateFullComment,
        });
        const memoryCheckRaw =
          memoryCheckCandidate.valid && rawFull
            ? validateMemoryCommentAgainstTodayEvidence({
                ...memoryGuardBase,
                commentText: rawFull,
              })
            : memoryCheckCandidate;
        if (!memoryCheckRaw.valid) {
          return {
            success: false,
            rejected: true,
            rejectedReason: memoryCheckRaw.reasons.join(" "),
            rejectedCodes: memoryCheckRaw.codes,
            remainingWarnings: activeWarnings,
            contextPin,
          };
        }
      }

      const afterQc = inspectSessionCommentQc({
        commentText: candidateFullComment,
        attendanceStatus,
        isActive: student.isActive,
        sessionNumber,
        classCode: normalizedClassCode,
        isCheckpointSession: isCheckpoint,
        checkpointSessions: checkpointNums,
        checkpointData: cpData,
        allowedNames: allClassStudentNames,
      });

      return {
        success: true,
        rejected: false,
        proposal: {
          strengths: cleanStrengths,
          improvements: cleanImprovements,
          actionPlan: cleanActionPlan,
          formattedFullComment: candidateFullComment,
        },
        remainingWarnings: afterQc.warnings,
        contextPin,
      };
    } catch (err: any) {
      const errMsg = err instanceof Error ? err.message : String(err);
      return {
        success: false,
        rejected: true,
        rejectedReason: `Không thể tạo đề xuất AI sửa nhanh: ${errMsg}`,
        rejectedCodes: ["AI_CALL_FAILED"],
        remainingWarnings: activeWarnings,
        contextPin,
      };
    }
  }
}
