import path from "path";
import type { Page, Locator } from "playwright";
import { BrowserManager } from "./browser-manager";
import { authService } from "./auth";
import { LmsHelpers } from "./lms-helpers";
import { SELECTORS } from "./selectors";
import { createNetworkInterceptor } from "./network-interceptor";
import {
  sessionFeedbackRepo,
  studentRepo,
  jobLogRepo,
  verifyContentIntegrity,
  extractCheckpointCoreSnapshotHash,
  verifyCheckpointSnapshotHash,
  syncVerifiedCheckpointToReportCardSnapshot,
  type SessionFeedbackRecord,
} from "../db/sqlite";
import {
  ConfigFileCorruptError,
  detectUnverifiedSyllabusPayloadLeak,
  getClassSyllabusOverrides,
  getCoursesSyllabus,
  isSyllabusContentPendingVerification,
  resolveCourseSyllabusForClass,
  type UnverifiedSyllabusLeakResult,
} from "../db/json-config";
import { config } from "../config";
import { markSaveCommentsSessionRunning } from "../queue/task-queue";
import {
  COMPETENCY_AREA_SPECS,
  DEFAULT_CHECKPOINT_THEORY_QUESTION_COUNT,
  DEFAULT_CHECKPOINT_THEORY_QUESTION_GRADE,
  LEGO_COMPETENCY_AREA_SPECS,
  clampCompetencyRating,
  computeTheoryScoreFromQuestionResults,
  formatCheckpointScoreDisplay,
  hasMatchingCheckpointLmsCompetency,
  isCheckpointScoreEquivalentToLiveLms,
  isLegoRoboticsClassCodePure,
  isRoboticsClassCodePure,
  mapTheoryScoreToQuestionResults,
  normalizeCheckpointAutoScaleTo5,
  parseCheckpointDataJson,
  parseCompetencyScoresForClassPure,
  parseCompetencyScoresPure,
  resolveCheckpointStageForSession,
  sanitizeTheoryQuestionResults,
  type CheckpointScoreConflictDetail,
  type CompetencyScores,
  type ConfirmOverwriteCheckpointSnapshot,
} from "../checkpoint/checkpoint-competency";
import {
  isLmsApiWriteEnabled,
  isRecoverableLmsApiWriteError,
  uploadSessionCommentsViaApi,
} from "../lms/lms-write-client";
import {
  normalizeLmsCommentHtmlForCompare,
  normalizeRawPlainTextForEval,
} from "../lms/html-text-normalizer";
import { resolveKnownLmsClassId } from "../lms/lms-class-id-store";

const safeCompetencyAreaSpecs =
  typeof COMPETENCY_AREA_SPECS !== "undefined" ? COMPETENCY_AREA_SPECS : [];
const safeLegoCompetencyAreaSpecs =
  typeof LEGO_COMPETENCY_AREA_SPECS !== "undefined" ? LEGO_COMPETENCY_AREA_SPECS : [];
const safeIsLegoRoboticsClassCode =
  typeof isLegoRoboticsClassCodePure === "function" ? isLegoRoboticsClassCodePure : () => false;
const safeIsRoboticsClassCodeSc =
  typeof isRoboticsClassCodePure === "function"
    ? isRoboticsClassCodePure
    : (code?: string | null) =>
        /(?:^|[-_\s])(?:ROB|ROBO|ROBOT|ROBOTICS|PREB|PREA|PREI|ARM|ARMA|ARMB|ARMI|SEM|SEMA|SEMB|SEMI|VEX|LEGO|KIRO)[A-Z0-9]*\b/i.test(
          String(code || "").trim().toUpperCase()
        );
const safeDefaultCpQuestionCountSc =
  typeof DEFAULT_CHECKPOINT_THEORY_QUESTION_COUNT === "number"
    ? DEFAULT_CHECKPOINT_THEORY_QUESTION_COUNT
    : 10;
const safeDefaultCpQuestionGradeSc =
  typeof DEFAULT_CHECKPOINT_THEORY_QUESTION_GRADE === "number"
    ? DEFAULT_CHECKPOINT_THEORY_QUESTION_GRADE
    : 0.5;
const safeFormatCpScoreDisplaySc =
  typeof formatCheckpointScoreDisplay === "function"
    ? formatCheckpointScoreDisplay
    : (score: number): string =>
        Math.abs(score * 10 - Math.round(score * 10)) > 0.001
          ? score.toFixed(2)
          : score.toFixed(1);
const safeIsCpScoreEquivLiveSc =
  typeof isCheckpointScoreEquivalentToLiveLms === "function"
    ? isCheckpointScoreEquivalentToLiveLms
    : (
        live: number | null | undefined,
        stored: number | null | undefined,
        opts?: { allowLegacy1dpRounding?: boolean }
      ): boolean => {
        if (typeof live !== "number" || typeof stored !== "number") {
          return (live === null || live === undefined) && (stored === null || stored === undefined);
        }
        if (Math.abs(live - stored) <= 0.011) return true;
        if (!opts?.allowLegacy1dpRounding) return false;
        const storedIs1dp = Math.abs(stored * 10 - Math.round(stored * 10)) <= 1e-6;
        const liveHas2nd = Math.abs(live * 10 - Math.round(live * 10)) > 0.001;
        return storedIs1dp && liveHas2nd && Math.abs(Math.round(live * 10) / 10 - stored) <= 0.001;
      };
const safeSanitizeTheoryQuestionResultsSc =
  typeof sanitizeTheoryQuestionResults === "function"
    ? sanitizeTheoryQuestionResults
    : (raw: unknown, expectedLen = safeDefaultCpQuestionCountSc): boolean[] | null =>
        Array.isArray(raw) && raw.length === expectedLen && raw.every((x) => typeof x === "boolean")
          ? [...raw]
          : null;
const safeComputeTheoryScoreFromQuestionsSc =
  typeof computeTheoryScoreFromQuestionResults === "function"
    ? computeTheoryScoreFromQuestionResults
    : (results: readonly boolean[]): number | null =>
        Array.isArray(results) && results.length > 0 && results.every((x) => typeof x === "boolean")
          ? Math.round(results.filter(Boolean).length * safeDefaultCpQuestionGradeSc * 100) / 100
          : null;
const safeMapTheoryScoreToQuestionsSc =
  typeof mapTheoryScoreToQuestionResults === "function"
    ? mapTheoryScoreToQuestionResults
    : (theoryScore: number | null | undefined, questionGrades?: readonly number[]): boolean[] | null => {
        if (typeof theoryScore !== "number" || !Number.isFinite(theoryScore) || theoryScore < 0) {
          return null;
        }
        const len = questionGrades?.length || safeDefaultCpQuestionCountSc;
        const step = questionGrades?.[0] || safeDefaultCpQuestionGradeSc;
        const cnt = Math.round(theoryScore / step);
        if (cnt < 0 || cnt > len || Math.abs(cnt * step - theoryScore) > 0.001) return null;
        return Array.from({ length: len }, (_, i) => i < cnt);
      };
const safeClampCompetencyRating =
  typeof clampCompetencyRating === "function"
    ? clampCompetencyRating
    : (value: unknown, fallback = 4) => {
        const num = Number(value);
        return Number.isFinite(num) ? Math.max(1, Math.min(5, Math.round(num))) : fallback;
      };
const safeNormalizeCheckpointAutoScaleTo5 = (raw: unknown): number | null => {
  if (typeof normalizeCheckpointAutoScaleTo5 === "function") {
    return normalizeCheckpointAutoScaleTo5(raw);
  }
  if (raw === null || raw === undefined || typeof raw === "boolean" || raw === "") return null;
  const cleaned = typeof raw === "string" ? raw.replace(",", ".").trim() : raw;
  if (cleaned === "") return null;
  const val = Number(cleaned);
  if (!Number.isFinite(val) || val < 0) return null;
  let scaled = val;
  if (val > 10 && val <= 100) {
    scaled = val / 20;
  } else if (val > 5 && val <= 10) {
    scaled = val / 2;
  } else if (val > 100) {
    return null;
  }
  const clamped = Math.max(0, Math.min(5, scaled));
  return Math.round(clamped * 10) / 10;
};
const safeParseCheckpointDataJson =
  typeof parseCheckpointDataJson === "function" ? parseCheckpointDataJson : () => null;
const safeParseCompScoresSc =
  typeof parseCompetencyScoresForClassPure === "function"
    ? parseCompetencyScoresForClassPure
    : typeof parseCompetencyScoresPure === "function"
      ? (raw: unknown) => parseCompetencyScoresPure(raw)
      : (x: any) => x;
const isConfigFileCorruptErrorSc = (err: unknown): boolean =>
  Boolean(
    (typeof ConfigFileCorruptError === "function" && err instanceof ConfigFileCorruptError) ||
      (err && typeof err === "object" && (err as { name?: unknown }).name === "ConfigFileCorruptError")
  );
const getSafeSyllabusListSc = () => {
  try {
    return typeof getCoursesSyllabus === "function" ? getCoursesSyllabus() || [] : [];
  } catch {
    return [];
  }
};
const getSafeClassSyllabusOverridesSc = () => {
  try {
    return typeof getClassSyllabusOverrides === "function"
      ? getClassSyllabusOverrides() || {}
      : {};
  } catch {
    return {};
  }
};
const getStrictSyllabusConfigForOutgoingMetaSc = () => {
  let syllabusList: ReturnType<typeof getCoursesSyllabus> = [];
  if (typeof getCoursesSyllabus === "function") {
    try {
      syllabusList = getCoursesSyllabus() || [];
    } catch (err) {
      if (isConfigFileCorruptErrorSc(err)) throw err;
      syllabusList = [];
    }
  }
  let classOverrides: Record<string, string> = {};
  if (typeof getClassSyllabusOverrides === "function") {
    try {
      classOverrides = getClassSyllabusOverrides() || {};
    } catch (err) {
      if (isConfigFileCorruptErrorSc(err)) throw err;
      classOverrides = {};
    }
  }
  return { syllabusList, classOverrides };
};
const safeDetectUnverifiedSyllabusLeakSc =
  typeof detectUnverifiedSyllabusPayloadLeak === "function"
    ? detectUnverifiedSyllabusPayloadLeak
    : (): UnverifiedSyllabusLeakResult => ({
        blocked: false,
        isPendingVerification: false,
        matchedFields: [],
      });
const safeResolveCourseSyllabusSc =
  typeof resolveCourseSyllabusForClass === "function" ? resolveCourseSyllabusForClass : null;
const safeIsSyllabusPendingSc =
  typeof isSyllabusContentPendingVerification === "function"
    ? isSyllabusContentPendingVerification
    : (course?: { contentStatus?: string } | null, sess?: { contentStatus?: string } | null) =>
        String(course?.contentStatus || "").toUpperCase() === "PENDING_VERIFICATION" ||
        String(sess?.contentStatus || "").toUpperCase() === "PENDING_VERIFICATION";
const safeResolveCheckpointStageSc =
  typeof resolveCheckpointStageForSession === "function"
    ? resolveCheckpointStageForSession
    : () => ({ isCheckpoint: false, isRobotics: false, isLego: false, cpStage: null });
const safeHasMatchingCheckpointLmsCompetency =
  typeof hasMatchingCheckpointLmsCompetency === "function"
    ? hasMatchingCheckpointLmsCompetency
    : (cp: any) => {
        if (!cp?.lmsCompetencyScores) return false;
        if (!cp?.competencyScores) return true;
        return Object.keys(cp.competencyScores).every(
          (k) => cp.competencyScores[k] === cp.lmsCompetencyScores[k]
        );
      };
const safeExtractCheckpointHash =
  typeof extractCheckpointCoreSnapshotHash === "function"
    ? extractCheckpointCoreSnapshotHash
    : null;
const safeVerifyCheckpointHashSc = (
  raw: string | null | undefined,
  expectedHash: string | null | undefined,
  classHint: string
): boolean => {
  if (!expectedHash) return true;
  if (typeof verifyCheckpointSnapshotHash === "function") {
    return verifyCheckpointSnapshotHash(raw, expectedHash, classHint);
  }
  if (safeExtractCheckpointHash) {
    return safeExtractCheckpointHash(raw, classHint) === expectedHash;
  }
  return true;
};
const safeIsLmsApiWriteEnabledSc =
  typeof isLmsApiWriteEnabled === "function" ? isLmsApiWriteEnabled : () => false;
const safeUploadSessionCommentsViaApi =
  typeof uploadSessionCommentsViaApi === "function" ? uploadSessionCommentsViaApi : null;
const safeIsRecoverableLmsApiWriteErrorSc =
  typeof isRecoverableLmsApiWriteError === "function"
    ? isRecoverableLmsApiWriteError
    : () => true;
const safeSyncVerifiedCheckpointToReportCardSc =
  typeof syncVerifiedCheckpointToReportCardSnapshot === "function"
    ? syncVerifiedCheckpointToReportCardSnapshot
    : null;
const safeResolveKnownLmsClassIdSc =
  typeof resolveKnownLmsClassId === "function"
    ? resolveKnownLmsClassId
    : () => ({ lmsClassId: null, source: "NONE" as const });
const safeNormalizeRawPlainTextForEval = (rawPlain: string): string =>
  typeof normalizeRawPlainTextForEval === "function"
    ? normalizeRawPlainTextForEval(rawPlain)
    : String(rawPlain || "")
        .replace(/[\u200B\uFEFF]/g, "")
        .normalize("NFC")
        .replace(/\*\*([^*\n]+)\*\*/g, "$1")
        .replace(/\s+/g, " ")
        .trim();
const safeNormalizeLmsCommentHtmlForCompare = (rawHtml: string): string =>
  typeof normalizeLmsCommentHtmlForCompare === "function"
    ? normalizeLmsCommentHtmlForCompare(rawHtml)
    : String(rawHtml || "")
        .replace(/<!--[\s\S]*?-->/g, "")
        .replace(/<br\s*\/?>/gi, "\n")
        .replace(/<\/?(?:p|div|li|ul|ol|tr|h[1-6]|blockquote|section|article)\b[^>]*>/gi, "\n")
        .replace(/<\/?(?:strong|b|em|i|u|s|strike|del|ins|mark|sub|sup|code|small|span|a|font)\b[^>]*>/gi, "")
        .replace(/<\/?[a-z][a-z0-9:-]*\b[^>]*>/gi, " ")
        .replace(/&nbsp;/gi, " ")
        .replace(/&amp;/gi, "&")
        .replace(/&lt;/gi, "<")
        .replace(/&gt;/gi, ">")
        .replace(/&quot;/gi, '"')
        .replace(/&apos;|&#39;/gi, "'")
        .replace(/[\u200B\uFEFF]/g, "")
        .normalize("NFC")
        .replace(/\*\*([^*\n]+)\*\*/g, "$1")
        .replace(/\s+/g, " ")
        .replace(/^-\s*(?:Đánh giá chung|General assessment|Nhận xét chung)\s*:\s*/i, "")
        .trim();

interface PlaywrightCourseAreaMeta {
  id: string;
  name: string;
  type: string;
}

function collectPlaywrightCourseAreaMetaMap(
  classDoc: any,
  sessionNumber?: number
): Map<string, PlaywrightCourseAreaMeta> {
  const map = new Map<string, PlaywrightCourseAreaMeta>();
  const priorityByKey = new Map<string, number>();
  const processes: any[] = [];
  if (classDoc?.courseProcess && typeof classDoc.courseProcess === "object") {
    processes.push(classDoc.courseProcess);
  }
  if (Array.isArray(classDoc?.courseProcesses)) {
    processes.push(...classDoc.courseProcesses);
  } else if (classDoc?.courseProcesses && typeof classDoc.courseProcesses === "object") {
    processes.push(classDoc.courseProcesses);
  }
  if (classDoc?.course?.courseProcess && typeof classDoc.course.courseProcess === "object") {
    processes.push(classDoc.course.courseProcess);
  }

  const registerArea = (entry: PlaywrightCourseAreaMeta, priority: number) => {
    const cleanId = String(entry.id || "").trim();
    if (!cleanId) return;
    const key = cleanId.toLowerCase();
    const prevPri = priorityByKey.get(key);
    if (prevPri !== undefined) {
      if (priority < prevPri) return;
      if (priority === prevPri && priority < 4) return;
    }
    priorityByKey.set(key, priority);
    map.set(key, {
      id: cleanId,
      name: String(entry.name || ""),
      type: String(entry.type || "").toUpperCase(),
    });
  };

  const registerEvalList = (evalList: any[], priority: number) => {
    for (const ev of evalList) {
      const areas = Array.isArray(ev?.commentAreas) ? ev.commentAreas : [];
      for (const ca of areas) {
        const id = String(ca?.id || ca?._id || "").trim();
        if (!id) continue;
        registerArea(
          {
            id,
            name: String(ca?.name || ca?.title || ""),
            type: String(ca?.type || "").toUpperCase(),
          },
          priority
        );
      }
    }
  };

  for (const cp of processes) {
    if (!cp || typeof cp !== "object") continue;
    if (Array.isArray(cp.defaultCommentAreas)) {
      for (const da of cp.defaultCommentAreas) {
        const id = String(da?.id || da?._id || "").trim();
        if (!id) continue;
        registerArea(
          {
            id,
            name: String(da?.name || da?.title || ""),
            type: String(da?.type || "").toUpperCase(),
          },
          0
        );
      }
    }
    if (Array.isArray(cp.specificSessions) && sessionNumber !== undefined) {
      for (const ss of cp.specificSessions) {
        if (Number(ss?.session) !== sessionNumber) continue;
        const ssAreas = Array.isArray(ss?.commentAreas) ? ss.commentAreas : [];
        for (const sa of ssAreas) {
          const id = String(sa?.id || sa?._id || "").trim();
          if (!id) continue;
          registerArea(
            {
              id,
              name: String(sa?.name || sa?.title || ""),
              type: String(sa?.type || "").toUpperCase(),
            },
            2
          );
        }
      }
    }
    if (Array.isArray(cp.finalSession?.finalEvaluations)) {
      registerEvalList(cp.finalSession.finalEvaluations, 1);
    }
    if (Array.isArray(cp.checkpointEvaluations)) {
      registerEvalList(cp.checkpointEvaluations, 4);
    }
    if (Array.isArray(cp.checkpointSessions)) {
      const orderedSessions =
        sessionNumber !== undefined
          ? [
              ...cp.checkpointSessions.filter((cs: any) => Number(cs?.session) === sessionNumber),
              ...cp.checkpointSessions.filter((cs: any) => Number(cs?.session) !== sessionNumber),
            ]
          : cp.checkpointSessions;
      for (const cs of orderedSessions) {
        const isExact = sessionNumber === undefined || Number(cs?.session) === sessionNumber;
        const pri = isExact ? 4 : 3;
        if (Array.isArray(cs?.evaluations)) {
          registerEvalList(cs.evaluations, pri);
        }
        if (Array.isArray(cs?.otherComments)) {
          for (const oc of cs.otherComments) {
            const id = String(oc?.id || oc?._id || "").trim();
            if (!id) continue;
            registerArea(
              {
                id,
                name: String(oc?.name || oc?.title || ""),
                type: String(oc?.type || "").toUpperCase(),
              },
              pri
            );
          }
        }
      }
    }
    if (Array.isArray(cp.checkpoints)) {
      for (const ck of cp.checkpoints) {
        if (Array.isArray(ck?.checkpointEvaluations)) {
          registerEvalList(ck.checkpointEvaluations, 3);
        }
        if (Array.isArray(ck?.evaluations)) {
          registerEvalList(ck.evaluations, 3);
        }
      }
    }
  }
  return map;
}

interface CapturedLmsClassIdentity {
  lmsClassId: string | null;
  slotIdsByNumber: Map<number, string>;
  studentIdsByLocalId: Map<string, string>;
  attendanceIdsBySlotAndLocalId: Map<string, string>;
  latestClassPayload: Record<string, any> | null;
  courseAreaMetaMap: Map<string, PlaywrightCourseAreaMeta>;
  receivedAnyClassPayloadResponse: boolean;
  stickyCheckpointDriftBySlotAndStudent: Map<string, string>;
  stickyNullSlotsLatched: boolean;
  stickyNullAttendanceSlots: Set<number>;
}

const capturedLmsClassIdentityByPage =
  typeof WeakMap === "function"
    ? new WeakMap<object, Map<string, CapturedLmsClassIdentity>>()
    : null;

export interface SaveCommentMutationCheckContext {
  classId: string;
  classCode: string;
  sessionId: string;
  slotNumber: number;
  studentId: string;
  commentText: string;
  isCheckpointModal: boolean;
  resolvedLmsClassId?: string | null;
  resolvedLmsSlotId?: string | null;
  resolvedLmsStudentId?: string | null;
  resolvedLmsAttendanceId?: string | null;
  expectedCompetencyScores?: CompetencyScores | null;
  expectedRateByAreaId?: Record<string, number> | null;
  expectedCheckpointScores?: { theoryScore: number; practiceScore: number } | null;
}

const isPlainJsonObject = (val: unknown): val is Record<string, any> =>
  Boolean(val && typeof val === "object" && !Array.isArray(val));

const isHexObjectId24 = (v: string): boolean => /^[a-f0-9]{24}$/i.test(v);

function parseStrictCompetencyRateGrade(raw: unknown): number | null {
  if (raw === null || raw === undefined || typeof raw === "boolean") return null;
  const str = typeof raw === "string" ? raw.trim() : String(raw);
  if (!str) return null;
  const num = Number(str);
  if (!Number.isInteger(num) || num < 1 || num > 5) return null;
  return num;
}

function normalizeAreaLabelAscii(raw: string): string {
  return String(raw || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/đ/g, "d")
    .replace(/Đ/g, "D")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

function extractExpectedCompetencyEntries(
  classCode: string,
  expectedScores: CompetencyScores
): Array<{
  key: keyof CompetencyScores;
  commentAreaId: string;
  aliasIds: string[];
  labelNorms: string[];
  keywordsNorm: string[];
  expectedGrade: number;
}> {
  const isLego = safeIsLegoRoboticsClassCode(classCode);
  const specs: readonly any[] =
    isLego && safeLegoCompetencyAreaSpecs.length > 0
      ? safeLegoCompetencyAreaSpecs
      : safeCompetencyAreaSpecs;
  const out: Array<{
    key: keyof CompetencyScores;
    commentAreaId: string;
    aliasIds: string[];
    labelNorms: string[];
    keywordsNorm: string[];
    expectedGrade: number;
  }> = [];
  for (const spec of specs) {
    if (!spec || !spec.key) continue;
    const expectedGrade = parseStrictCompetencyRateGrade((expectedScores as any)[spec.key]);
    if (expectedGrade === null) continue;
    const aliasIds: string[] = [];
    if (spec.commentAreaId) aliasIds.push(String(spec.commentAreaId).trim().toLowerCase());
    if (Array.isArray(spec.aliasCommentAreaIds)) {
      for (const a of spec.aliasCommentAreaIds) {
        if (a) aliasIds.push(String(a).trim().toLowerCase());
      }
    }
    const labelNorms: string[] = [];
    if (spec.labelVi) labelNorms.push(normalizeAreaLabelAscii(spec.labelVi));
    if (spec.roboticsLabelVi) labelNorms.push(normalizeAreaLabelAscii(spec.roboticsLabelVi));
    out.push({
      key: spec.key as keyof CompetencyScores,
      commentAreaId: String(spec.commentAreaId || "").trim(),
      aliasIds,
      labelNorms: labelNorms.filter(Boolean),
      keywordsNorm: Array.isArray(spec.keywordsNorm) ? spec.keywordsNorm : [],
      expectedGrade,
    });
  }
  return out;
}

export function resolveDebugScreenshotPath(filename: string): string {
  const safeName = String(filename || "debug_save_comment_error.png").replace(/[\\/]/g, "");
  try {
    if (
      typeof process !== "undefined" &&
      process &&
      typeof process.env === "object" &&
      process.env &&
      typeof path !== "undefined" &&
      path &&
      typeof path.join === "function" &&
      typeof path.resolve === "function"
    ) {
      const trimmedDataDir =
        typeof process.env.MINDX_DATA_DIR === "string"
          ? process.env.MINDX_DATA_DIR.trim()
          : "";
      const baseDir = trimmedDataDir
        ? path.resolve(trimmedDataDir)
        : typeof process.cwd === "function"
          ? path.join(process.cwd(), "data")
          : "data";
      return path.join(baseDir, safeName);
    }
  } catch {
    // VM-sandbox safe fallback
  }
  return `data/${safeName}`;
}

function isNonCompetencyZeroGradeSurveyRateArea(
  rawId: string,
  labelNorm: string,
  rawGrade: unknown
): boolean {
  const isStrictZero =
    (typeof rawGrade === "number" && Object.is(rawGrade, 0)) ||
    (typeof rawGrade === "string" && rawGrade.trim() === "0");
  if (!isStrictZero) return false;
  const idLower = String(rawId || "").trim().toLowerCase();
  if (!idLower) return false;

  // NEVER exempt any known 9/7 [ĐNL] competency ID, alias, or key — even if a crafted label mentions survey words!
  const allCompSpecs: readonly any[] = [
    ...safeCompetencyAreaSpecs,
    ...safeLegoCompetencyAreaSpecs,
  ];
  for (const spec of allCompSpecs) {
    if (!spec) continue;
    if (spec.key && String(spec.key).trim().toLowerCase() === idLower) return false;
    if (spec.commentAreaId && String(spec.commentAreaId).trim().toLowerCase() === idLower) {
      return false;
    }
    if (Array.isArray(spec.aliasCommentAreaIds)) {
      for (const alias of spec.aliasCommentAreaIds) {
        if (alias && String(alias).trim().toLowerCase() === idLower) return false;
      }
    }
  }

  // Exact MindX LMS parent service survey RATE area ID (verified live across Robotics & Coding)
  if (idLower === "670777c055bde44038509a1b") return true;

  // For any other non-empty non-competency ID, require the full parent-survey phrase AND zero [ĐNL]/competency markers
  if (!labelNorm) return false;
  if (/\[?(?:rob-)?dnl\d*\]?/i.test(labelNorm)) return false;
  for (const spec of allCompSpecs) {
    if (!spec) continue;
    if (spec.labelVi && labelNorm.includes(normalizeAreaLabelAscii(spec.labelVi))) return false;
    if (spec.roboticsLabelVi && labelNorm.includes(normalizeAreaLabelAscii(spec.roboticsLabelVi))) {
      return false;
    }
    if (Array.isArray(spec.keywordsNorm)) {
      for (const kw of spec.keywordsNorm) {
        if (kw && labelNorm.includes(kw)) return false;
      }
    }
  }
  return /khao\s*sat.*(?:chat\s*luong\s*dich\s*vu|phu\s*huynh)|danh\s*cho\s*phu\s*huynh/i.test(
    labelNorm
  );
}

function validateCheckpointRateAreasList(
  areas: unknown[],
  ctx: SaveCommentMutationCheckContext,
  opts: { requireWhenEmpty: boolean }
): string | null {
  for (const item of areas) {
    if (!isPlainJsonObject(item)) {
      return "Chứa phần tử không hợp lệ trong danh sách vùng nhận xét.";
    }
  }

  const rateItems: Array<{
    rawId: string;
    labelNorm: string;
    grade: number | null;
  }> = [];
  for (const area of areas as Record<string, any>[]) {
    const rawType = String(area.type ?? area.commentArea?.type ?? "").trim().toUpperCase();
    const hasGradeOrRateProp =
      Object.prototype.hasOwnProperty.call(area, "grade") ||
      Object.prototype.hasOwnProperty.call(area, "rate");
    const isRate =
      rawType === "RATE" ||
      (!rawType &&
        hasGradeOrRateProp &&
        !Object.prototype.hasOwnProperty.call(area, "content"));
    if (!isRate) continue;

    const rawGrade = Object.prototype.hasOwnProperty.call(area, "grade")
      ? area.grade
      : area.rate;
    const rawId = String(
      area.commentAreaId ??
        area.criteriaId ??
        area.areaId ??
        area.commentArea?._id ??
        area.commentArea?.id ??
        area.id ??
        ""
    ).trim();
    const labelNorm = normalizeAreaLabelAscii(
      String(
        area.commentArea?.name ??
          area.commentArea?.title ??
          area.name ??
          area.title ??
          area.label ??
          ""
      )
    );
    // MindX LMS checkpointGradeTrees parent-service survey RATE (670777c055bde44038509a1b) has sole valid grade=0
    // and is NOT one of the 9/7 [ĐNL] competency criteria (which still strictly require integer 1..5).
    if (isNonCompetencyZeroGradeSurveyRateArea(rawId, labelNorm, rawGrade)) {
      continue;
    }
    const grade = parseStrictCompetencyRateGrade(rawGrade);
    rateItems.push({ rawId, labelNorm, grade });
  }

  const expectedRateEntries = ctx.expectedRateByAreaId
    ? Object.entries(ctx.expectedRateByAreaId)
    : [];
  const hasExpectedRateMap = expectedRateEntries.length > 0;
  const hasExpectedCompScores = Boolean(ctx.expectedCompetencyScores);

  if (rateItems.length === 0) {
    if (opts.requireWhenEmpty && ctx.isCheckpointModal && (hasExpectedCompScores || hasExpectedRateMap)) {
      return "Thiếu toàn bộ tiêu chí Điểm Năng lực RATE [ĐNL] cho buổi Checkpoint.";
    }
    return null;
  }

  // Every RATE item must carry a valid integer rating 1..5
  for (let i = 0; i < rateItems.length; i++) {
    if (rateItems[i].grade === null) {
      return `Tiêu chí RATE thứ ${i + 1} (${rateItems[i].rawId || "không rõ mã"}) có điểm không hợp lệ (cần số nguyên 1..5).`;
    }
  }

  // If outgoing request supplied explicit RATE areaId -> grade pairs, enforce exact match
  if (hasExpectedRateMap) {
    const actualById = new Map<string, number>();
    for (const item of rateItems) {
      if (!item.rawId) {
        return "Tiêu chí RATE thiếu commentAreaId/criteriaId để đối chiếu với yêu cầu đã gửi.";
      }
      const keyLower = item.rawId.toLowerCase();
      const prev = actualById.get(keyLower);
      if (prev !== undefined && prev !== item.grade) {
        return `Tiêu chí RATE '${item.rawId}' xuất hiện trùng lặp với điểm mâu thuẫn (${prev} vs ${item.grade}).`;
      }
      actualById.set(keyLower, item.grade as number);
    }
    for (const [expId, expGrade] of expectedRateEntries) {
      const actual = actualById.get(expId.toLowerCase());
      if (actual === undefined) {
        return `Thiêu tiêu chí RATE '${expId}' (kỳ vọng điểm ${expGrade}).`;
      }
      if (actual !== expGrade) {
        return `Tiêu chí RATE '${expId}' lệch điểm (thực tế=${actual}, kỳ vọng=${expGrade}).`;
      }
    }
  }

  if (ctx.isCheckpointModal && ctx.expectedCompetencyScores) {
    const expectedEntries = extractExpectedCompetencyEntries(
      ctx.classCode,
      ctx.expectedCompetencyScores
    );
    if (expectedEntries.length === 0) {
      return "Thiếu cấu hình chuẩn tiêu chí [ĐNL] để đối chiếu điểm RATE.";
    }

    const matchToSpec = (item: { rawId: string; labelNorm: string }) => {
      const idLower = item.rawId.toLowerCase();
      if (idLower) {
        const byKey = expectedEntries.find((e) => e.key.toLowerCase() === idLower);
        if (byKey) return byKey;
        const byAlias = expectedEntries.find((e) => e.aliasIds.includes(idLower));
        if (byAlias) return byAlias;
      }
      if (item.labelNorm) {
        const byLabel = expectedEntries.find((e) => e.labelNorms.includes(item.labelNorm));
        if (byLabel) return byLabel;
        const byKw = expectedEntries.find((e) =>
          e.keywordsNorm.some((kw) => kw && item.labelNorm.includes(kw))
        );
        if (byKw) return byKw;
      }
      return null;
    };

    const matchedGradeByKey = new Map<keyof CompetencyScores, number>();
    let knownMatchedCount = 0;
    for (const item of rateItems) {
      const matched = matchToSpec(item);
      if (!matched) continue;
      knownMatchedCount++;
      const prev = matchedGradeByKey.get(matched.key);
      if (prev !== undefined && prev !== item.grade) {
        return `Tiêu chí [ĐNL] '${matched.key}' có giá trị RATE mâu thuẫn (${prev} vs ${item.grade}).`;
      }
      matchedGradeByKey.set(matched.key, item.grade as number);
    }

    if (knownMatchedCount > 0) {
      for (const entry of expectedEntries) {
        const actual = matchedGradeByKey.get(entry.key);
        if (actual === undefined) {
          return `Thiếu tiêu chí [ĐNL] '${entry.key}' trong danh sách RATE.`;
        }
        if (actual !== entry.expectedGrade) {
          return `Tiêu chí [ĐNL] '${entry.key}' lệch điểm RATE (thực tế=${actual}, kỳ vọng=${entry.expectedGrade}).`;
        }
      }
    } else {
      // Synthetic/opaque areaIds (e.g. "r0".."r8"): require exact count, distinct non-empty IDs, and exact order match
      if (rateItems.length !== expectedEntries.length) {
        return `Số lượng tiêu chí RATE (${rateItems.length}) không khớp số tiêu chí [ĐNL] kỳ vọng (${expectedEntries.length}).`;
      }
      const seenIds = new Set<string>();
      for (let i = 0; i < expectedEntries.length; i++) {
        const item = rateItems[i];
        const expected = expectedEntries[i];
        if (!item.rawId) {
          return `Tiêu chí RATE thứ ${i + 1} thiếu commentAreaId/criteriaId.`;
        }
        const idLower = item.rawId.toLowerCase();
        if (seenIds.has(idLower)) {
          return `Tiêu chí RATE bị trùng mã '${item.rawId}'.`;
        }
        seenIds.add(idLower);
        if (item.grade !== expected.expectedGrade) {
          return `Tiêu chí RATE '${item.rawId}' (${expected.key}) lệch điểm (thực tế=${item.grade}, kỳ vọng=${expected.expectedGrade}).`;
        }
      }
    }
  }

  return null;
}

function extractValidatedRateByAreaIdFromRequest(postData: string): Record<string, number> | null {
  try {
    const parsed = JSON.parse(postData);
    const rawVars = parsed?.variables;
    if (!isPlainJsonObject(rawVars)) return null;
    const scopes = [rawVars, rawVars.payload, rawVars.input].filter(isPlainJsonObject);
    const areaArrays: unknown[][] = [];
    for (const scope of scopes) {
      if (Array.isArray(scope.byAreas)) areaArrays.push(scope.byAreas);
      if (isPlainJsonObject(scope.studentComment) && Array.isArray(scope.studentComment.byAreas)) {
        areaArrays.push(scope.studentComment.byAreas);
      }
    }
    const out: Record<string, number> = {};
    let count = 0;
    for (const arr of areaArrays) {
      for (const area of arr) {
        if (!isPlainJsonObject(area)) continue;
        const rawType = String(area.type ?? area.commentArea?.type ?? "").trim().toUpperCase();
        if (rawType !== "RATE") continue;
        const rawId = String(
          area.commentAreaId ??
            area.criteriaId ??
            area.areaId ??
            area.commentArea?._id ??
            area.commentArea?.id ??
            area.id ??
            ""
        ).trim();
        const rawGrade = Object.prototype.hasOwnProperty.call(area, "grade")
          ? area.grade
          : area.rate;
        const labelNorm = normalizeAreaLabelAscii(
          String(
            area.commentArea?.name ??
              area.commentArea?.title ??
              area.name ??
              area.title ??
              area.label ??
              ""
          )
        );
        if (isNonCompetencyZeroGradeSurveyRateArea(rawId, labelNorm, rawGrade)) {
          continue;
        }
        const grade = parseStrictCompetencyRateGrade(rawGrade);
        if (!rawId || grade === null) return null;
        out[rawId] = grade;
        count++;
      }
    }
    return count > 0 ? out : null;
  } catch {
    return null;
  }
}

/**
 * Strictly validates that an intercepted LMS GraphQL save-comment mutation belongs to the
 * exact target class, session/slot, student, and approved comment content (plus Checkpoint RATE grades).
 *
 * Security invariants (Audit v3.9.32 F13 + v3.9.35 I20):
 * - Validates nested `studentComment.{studentId,studentUid,userId,student,studentAttendanceId}`
 *   against the expected target student — never accepts arbitrary non-empty strings.
 * - Rejects unmapped/arbitrary 24-hex ObjectIds for `classId`, `slotId`, and `studentId`
 *   unless they exactly match the verified resolved LMS IDs for this class/slot/student.
 * - Requires positive proof of student identity, session/slot identity, class-level scope
 *   (explicit class identifier or class-bound session/slot ID), matching comment content
 *   (every non-empty CONTENT area must match), AND matching Checkpoint RATE criteria grades.
 */
export function matchesSaveCommentMutationPayload(
  postData: string,
  ctx: SaveCommentMutationCheckContext
): boolean {
  if (!postData) return false;
  try {
    const parsed = JSON.parse(postData);
    const op = String(parsed?.operationName || "").trim();
    if (!/^(UpdateSlotComment|CreateSlotComment|SaveSlotComment|CommentMakeup)$/i.test(op)) {
      return false;
    }
    const rawVars = parsed?.variables;
    if (!isPlainJsonObject(rawVars)) {
      return false;
    }
    if (
      Object.prototype.hasOwnProperty.call(rawVars, "payload") &&
      !isPlainJsonObject(rawVars.payload)
    ) {
      return false;
    }
    if (
      Object.prototype.hasOwnProperty.call(rawVars, "input") &&
      !isPlainJsonObject(rawVars.input)
    ) {
      return false;
    }

    const topScopes: Record<string, any>[] = [
      rawVars,
      rawVars.payload,
      rawVars.input,
    ].filter(isPlainJsonObject);

    const studentCommentScopes: Record<string, any>[] = [];
    for (const scope of topScopes) {
      if (Object.prototype.hasOwnProperty.call(scope, "studentComment")) {
        if (!isPlainJsonObject(scope.studentComment)) {
          return false;
        }
        if (!studentCommentScopes.includes(scope.studentComment)) {
          studentCommentScopes.push(scope.studentComment);
        }
      }
    }

    const expectedClassCode = String(ctx.classCode || "").trim().toUpperCase();
    const expectedClassId = String(ctx.classId || "").trim().toUpperCase();
    const expectedSessionIdUpper = String(ctx.sessionId || "").trim().toUpperCase();
    const expectedLmsClassIdUpper = String(ctx.resolvedLmsClassId || "").trim().toUpperCase();
    const expectedLmsSlotIdUpper = String(ctx.resolvedLmsSlotId || "").trim().toUpperCase();
    const expectedRecordStudentId = String(ctx.studentId || "").trim();
    const expectedLmsStudentId = String(ctx.resolvedLmsStudentId || "").trim();
    const expectedLmsAttendanceId = String(ctx.resolvedLmsAttendanceId || "").trim();

    const matchesExpectedIdList = (candidate: string, allowed: string[]): boolean => {
      const c = candidate.trim();
      if (!c) return false;
      for (const rawExp of allowed) {
        const exp = rawExp.trim();
        if (!exp) continue;
        if (c === exp) return true;
        if (isHexObjectId24(c) && isHexObjectId24(exp) && c.toLowerCase() === exp.toLowerCase()) {
          return true;
        }
      }
      return false;
    };

    const LEADING_STRUCTURED_LABEL_RE =
      /^(?:[-•]\s*)?(?:Đánh giá chung|General assessment|Nhận xét chung)\s*:\s*/i;
    const expectedCommentRawNorm = String(ctx.commentText || "")
      .replace(/[\u200B\uFEFF]/g, "")
      .normalize("NFC")
      .replace(/\s+/g, " ")
      .trim();
    const expectedCommentRawStripped = expectedCommentRawNorm
      .replace(LEADING_STRUCTURED_LABEL_RE, "")
      .trim();
    const expectedCommentPlainNorm = safeNormalizeRawPlainTextForEval(String(ctx.commentText || ""));
    const expectedCommentPlainStripped = expectedCommentPlainNorm
      .replace(LEADING_STRUCTURED_LABEL_RE, "")
      .trim();
    const normalizeCommentPayloadText = (rawStr: string) =>
      safeNormalizeLmsCommentHtmlForCompare(rawStr);

    // [Audit v3.9.33 G11] NEVER allow arbitrary substring `.includes()` on Checkpoint comments
    // (which would accept unapproved appended text like `longer-text`). Require exact normalized
    // equality, stripping only the known structured general-assessment label prefix if present.
    const matchesExpectedCommentText = (normalizedVal: string): boolean => {
      if (!normalizedVal) return false;
      const strippedVal = normalizedVal.replace(LEADING_STRUCTURED_LABEL_RE, "").trim();
      if (
        expectedCommentRawNorm.length > 0 &&
        (normalizedVal === expectedCommentRawNorm ||
          (strippedVal.length > 0 && strippedVal === expectedCommentRawStripped))
      ) {
        return true;
      }
      if (
        expectedCommentPlainNorm.length > 0 &&
        (normalizedVal === expectedCommentPlainNorm ||
          (strippedVal.length > 0 && strippedVal === expectedCommentPlainStripped))
      ) {
        return true;
      }
      return false;
    };

    let hasClassIdentifier = false;
    let hasSessionIdentifier = false;
    let hasClassBoundSessionIdentifier = false;
    let hasStudentIdentifier = false;
    let hasVerifiedCommentContent = false;

    const validateEntityIdentifiers = (scope: Record<string, any>): boolean => {
      for (const k of ["classCode", "classId", "className"]) {
        if (Object.prototype.hasOwnProperty.call(scope, k)) {
          const raw = scope[k];
          if (typeof raw !== "string") return false;
          const val = raw.trim().toUpperCase();
          if (!val) return false;
          const isMatchedClass =
            val === expectedClassCode ||
            val === expectedClassId ||
            (k === "classId" &&
              Boolean(expectedLmsClassIdUpper) &&
              val === expectedLmsClassIdUpper);
          if (!isMatchedClass) {
            return false;
          }
          hasClassIdentifier = true;
        }
      }

      const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const hasBoundedClassToken = (candidateUpper: string): boolean => {
        for (const clsToken of [expectedClassCode, expectedClassId]) {
          if (!clsToken) continue;
          const rx = new RegExp(`(?:^|[^A-Z0-9-])${escapeRegExp(clsToken)}(?:$|[^A-Z0-9-])`);
          if (rx.test(candidateUpper)) return true;
        }
        return false;
      };

      for (const k of ["sessionId", "slotId"]) {
        if (Object.prototype.hasOwnProperty.call(scope, k)) {
          const raw = scope[k];
          if (typeof raw !== "string") return false;
          const val = raw.trim().toUpperCase();
          if (!val) return false;
          const matchedExpectedSessionId =
            Boolean(expectedSessionIdUpper) && val === expectedSessionIdUpper;
          const matchedResolvedSlotId =
            k === "slotId" &&
            Boolean(expectedLmsSlotIdUpper) &&
            val === expectedLmsSlotIdUpper;
          if (!matchedExpectedSessionId && !matchedResolvedSlotId) {
            return false;
          }
          hasSessionIdentifier = true;
          if (matchedResolvedSlotId || isHexObjectId24(val) || hasBoundedClassToken(val)) {
            hasClassBoundSessionIdentifier = true;
          }
        }
      }

      for (const k of ["slotNumber", "sessionNumber"]) {
        if (Object.prototype.hasOwnProperty.call(scope, k)) {
          const raw = scope[k];
          if (typeof raw !== "number" && typeof raw !== "string") return false;
          const rawVal = String(raw).trim();
          const num = Number(rawVal);
          if (!rawVal || !Number.isFinite(num) || num !== ctx.slotNumber) {
            return false;
          }
          hasSessionIdentifier = true;
        }
      }

      if (Object.prototype.hasOwnProperty.call(scope, "slotIndex")) {
        const raw = scope.slotIndex;
        if (typeof raw !== "number" && typeof raw !== "string") return false;
        const rawVal = String(raw).trim();
        const idx = Number(rawVal);
        if (!rawVal || !Number.isFinite(idx) || idx + 1 !== ctx.slotNumber) {
          return false;
        }
        hasSessionIdentifier = true;
      }

      for (const k of ["studentId", "studentUid", "userId"]) {
        if (Object.prototype.hasOwnProperty.call(scope, k)) {
          const raw = scope[k];
          if (typeof raw !== "string") return false;
          const val = raw.trim();
          if (
            !val ||
            !matchesExpectedIdList(val, [expectedRecordStudentId, expectedLmsStudentId])
          ) {
            return false;
          }
          hasStudentIdentifier = true;
        }
      }

      if (Object.prototype.hasOwnProperty.call(scope, "student")) {
        if (!isPlainJsonObject(scope.student)) return false;
        for (const sk of ["id", "_id", "studentId", "studentUid", "userId"]) {
          if (Object.prototype.hasOwnProperty.call(scope.student, sk)) {
            const raw = scope.student[sk];
            if (typeof raw !== "string") return false;
            const val = raw.trim();
            if (
              !val ||
              !matchesExpectedIdList(val, [expectedRecordStudentId, expectedLmsStudentId])
            ) {
              return false;
            }
            hasStudentIdentifier = true;
          }
        }
      }

      // [Audit v3.9.33 G11] Reject any unverified `studentAttendanceId` (both when
      // resolvedLmsAttendanceId is unknown AND when it mismatches) so a mixed payload carrying
      // a valid studentId alongside another student's attendanceId can never pass!
      if (Object.prototype.hasOwnProperty.call(scope, "studentAttendanceId")) {
        const raw = scope.studentAttendanceId;
        if (typeof raw !== "string") return false;
        const val = raw.trim();
        if (!val) return false;
        if (
          !expectedLmsAttendanceId ||
          !matchesExpectedIdList(val, [expectedLmsAttendanceId])
        ) {
          return false;
        }
        hasStudentIdentifier = true;
      }

      return true;
    };

    for (const scope of topScopes) {
      if (!validateEntityIdentifiers(scope)) {
        return false;
      }
    }
    for (const sc of studentCommentScopes) {
      if (!validateEntityIdentifiers(sc)) {
        return false;
      }
    }

    const validateByAreasPayload = (
      byAreasList: unknown[]
    ): { ok: boolean; matchedContent: boolean; hasContentAreas: boolean } => {
      for (const areaItem of byAreasList) {
        if (!isPlainJsonObject(areaItem)) {
          return { ok: false, matchedContent: false, hasContentAreas: false };
        }
      }
      const contentAreas = (byAreasList as Record<string, any>[]).filter(
        (area) => !area.type || String(area.type).trim().toUpperCase() === "CONTENT"
      );
      const seenContentIds = new Set<string>();
      const nonEmptyNormalizedContents: string[] = [];
      for (const ca of contentAreas) {
        if (
          Object.prototype.hasOwnProperty.call(ca, "content") &&
          ca.content !== undefined &&
          typeof ca.content !== "string"
        ) {
          return { ok: false, matchedContent: false, hasContentAreas: true };
        }
        const caId = String(
          ca.commentAreaId ?? ca.criteriaId ?? ca.areaId ?? ca.commentArea?._id ?? ""
        )
          .trim()
          .toLowerCase();
        if (caId) {
          if (seenContentIds.has(caId)) {
            return { ok: false, matchedContent: false, hasContentAreas: true };
          }
          seenContentIds.add(caId);
        }
        if (typeof ca.content === "string") {
          const norm = normalizeCommentPayloadText(ca.content);
          if (norm.length > 0) {
            nonEmptyNormalizedContents.push(norm);
          }
        }
      }

      if (
        nonEmptyNormalizedContents.length > 0 &&
        !nonEmptyNormalizedContents.every((c) => matchesExpectedCommentText(c))
      ) {
        return { ok: false, matchedContent: false, hasContentAreas: true };
      }

      // Validate Checkpoint RATE criteria whenever RATE entries are present in outgoing request (`cp/bad-grade-request`)
      const rateErr = validateCheckpointRateAreasList(byAreasList, ctx, {
        requireWhenEmpty: false,
      });
      if (rateErr) {
        return { ok: false, matchedContent: false, hasContentAreas: contentAreas.length > 0 };
      }

      if (ctx.isCheckpointModal && ctx.expectedCheckpointScores) {
        const cpAreas = byAreasList.filter(
          (a): a is Record<string, any> =>
            isPlainJsonObject(a) &&
            (String(a.type || "").trim().toUpperCase() === "CHECKPOINT" || isPlainJsonObject(a.checkpoint))
        );
        if (cpAreas.length !== 1 || !isPlainJsonObject(cpAreas[0].checkpoint)) {
          return { ok: false, matchedContent: false, hasContentAreas: contentAreas.length > 0 };
        }
        const actLt = Number(cpAreas[0].checkpoint.checkpointScore);
        const actTh = Number(cpAreas[0].checkpoint.practiceScore);
        if (
          !Number.isFinite(actLt) ||
          !Number.isFinite(actTh) ||
          Math.abs(actLt - ctx.expectedCheckpointScores.theoryScore) > 0.011 ||
          Math.abs(actTh - ctx.expectedCheckpointScores.practiceScore) > 0.011
        ) {
          return { ok: false, matchedContent: false, hasContentAreas: contentAreas.length > 0 };
        }
      }

      return {
        ok: true,
        matchedContent:
          nonEmptyNormalizedContents.length > 0 &&
          nonEmptyNormalizedContents.every((c) => matchesExpectedCommentText(c)),
        hasContentAreas: contentAreas.length > 0,
      };
    };

    for (const sc of studentCommentScopes) {
      if (Object.prototype.hasOwnProperty.call(sc, "byAreas") && !Array.isArray(sc.byAreas)) {
        return false;
      }
      const byAreasCheck = Array.isArray(sc.byAreas)
        ? validateByAreasPayload(sc.byAreas)
        : { ok: true, matchedContent: false, hasContentAreas: false };
      if (!byAreasCheck.ok) {
        return false;
      }

      const hasContentProp = Object.prototype.hasOwnProperty.call(sc, "content");
      if (hasContentProp && typeof sc.content !== "string") {
        return false;
      }
      if (hasContentProp || byAreasCheck.hasContentAreas) {
        const cleanedHtmlContent =
          typeof sc.content === "string" ? normalizeCommentPayloadText(sc.content) : "";
        const directContentMatches =
          cleanedHtmlContent.length > 0 && matchesExpectedCommentText(cleanedHtmlContent);
        if (cleanedHtmlContent.length > 0 && !directContentMatches) {
          return false;
        }
        if (directContentMatches || byAreasCheck.matchedContent) {
          hasVerifiedCommentContent = true;
        } else {
          return false;
        }
      }

      for (const ck of ["comment", "note", "feedback"]) {
        if (Object.prototype.hasOwnProperty.call(sc, ck)) {
          const raw = sc[ck];
          if (typeof raw !== "string") return false;
          const val = normalizeCommentPayloadText(raw);
          if (!val || !matchesExpectedCommentText(val)) {
            return false;
          }
          hasVerifiedCommentContent = true;
        }
      }
    }

    for (const scope of topScopes) {
      if (Object.prototype.hasOwnProperty.call(scope, "byAreas")) {
        if (!Array.isArray(scope.byAreas)) return false;
        const topByAreasCheck = validateByAreasPayload(scope.byAreas);
        if (!topByAreasCheck.ok) return false;
        if (topByAreasCheck.matchedContent) {
          hasVerifiedCommentContent = true;
        }
      }
      for (const ck of ["comment", "content", "note", "feedback"]) {
        if (Object.prototype.hasOwnProperty.call(scope, ck)) {
          const raw = scope[ck];
          if (typeof raw !== "string") return false;
          const val = normalizeCommentPayloadText(raw);
          if (!val || !matchesExpectedCommentText(val)) {
            return false;
          }
          hasVerifiedCommentContent = true;
        }
      }
    }

    if (
      !hasStudentIdentifier ||
      !hasSessionIdentifier ||
      (!hasClassIdentifier && !hasClassBoundSessionIdentifier) ||
      !hasVerifiedCommentContent
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Strictly validates the parsed JSON response body of a GraphQL save-comment mutation
 * (`Audit v3.9.33 G11`).
 *
 * Guarantees:
 * - Rejects non-object/null bodies, GraphQL `errors`, `{ data: null }`, and null/empty/false
 *   mutation results (`{ data: { updateSlotComment: null } }`, `{ data: {} }`).
 * - Walks returned mutation result objects (including nested `studentComment` and class-shaped
 *   `classes.updateSlotComment { id, name, slots }` responses) and rejects ANY returned identity
 *   or comment field (`studentId`, `studentUid`, `userId`, `student`, `studentAttendanceId`,
 *   `slotNumber`, `sessionNumber`, `slotIndex`, `slotId`, `sessionId`, `classCode`, `classId`,
 *   `className`, `comment`/`content`/`note`/`feedback`) that contradicts the expected target.
 */
export function validateSaveCommentApiResponseBody(
  respBody: unknown,
  ctx: SaveCommentMutationCheckContext
): { valid: boolean; reason?: string; graphqlErrorText?: string } {
  if (!isPlainJsonObject(respBody)) {
    return {
      valid: false,
      reason: "Phản hồi API không phải đối tượng JSON hợp lệ.",
    };
  }
  if (Array.isArray(respBody.errors) && respBody.errors.length > 0) {
    const graphqlErrorText = respBody.errors
      .map((e: any) => String(e?.message || ""))
      .join("; ");
    return {
      valid: false,
      graphqlErrorText,
      reason: `GraphQL trả về lỗi: ${graphqlErrorText || "Unknown GraphQL error"}`,
    };
  }
  if (!isPlainJsonObject(respBody.data)) {
    return {
      valid: false,
      reason: "Phản hồi GraphQL thiếu trường data hợp lệ (data null hoặc rỗng).",
    };
  }

  const dataObj = respBody.data;
  const dataEntries = Object.entries(dataObj).filter(([k]) => k !== "__typename");
  if (dataEntries.length === 0) {
    return {
      valid: false,
      reason: "Phản hồi GraphQL trả về data rỗng ({}) hoặc chỉ có __typename.",
    };
  }

  // [Audit v3.9.34 H03f/H03g] Ignore GraphQL meta key `__typename` everywhere and NEVER treat
  // boolean `false` or empty/whitespace strings as truthy mutation payload at any depth.
  const hasTruthyMutationPayload = (node: unknown, seen = new Set<object>()): boolean => {
    if (node === null || node === undefined) return false;
    if (typeof node === "boolean") {
      return node === true;
    }
    if (typeof node === "string") {
      return node.trim().length > 0;
    }
    if (typeof node === "number") {
      return Number.isFinite(node);
    }
    if (Array.isArray(node)) {
      if (seen.has(node)) return false;
      seen.add(node);
      return node.length > 0 && node.some((item) => hasTruthyMutationPayload(item, seen));
    }
    if (isPlainJsonObject(node)) {
      if (seen.has(node)) return false;
      seen.add(node);
      if (node.ok === false || node.success === false) {
        return false;
      }
      const meaningfulEntries = Object.entries(node).filter(([k]) => k !== "__typename");
      if (meaningfulEntries.length === 0) return false;
      return meaningfulEntries.some(([, v]) => hasTruthyMutationPayload(v, seen));
    }
    return false;
  };

  const EXPLICIT_MUTATION_KEY_RE =
    /^(updateSlotComment|createSlotComment|saveSlotComment|commentMakeup|updateComment|saveComment|updateClassSlot)$/i;

  const collectPlainObjectsFromArray = (
    arr: unknown[],
    out: Record<string, any>[],
    seen = new Set<object>()
  ) => {
    if (seen.has(arr)) return;
    seen.add(arr);
    for (const item of arr) {
      if (isPlainJsonObject(item)) {
        out.push(item);
      } else if (Array.isArray(item)) {
        collectPlainObjectsFromArray(item, out, seen);
      }
    }
  };

  // Unwrap & strictly validate recognized comment mutation result field(s) from data
  // (supports flat `data.updateSlotComment`, nested `data.classes.updateSlotComment`, and
  // `data.studentComments.updateSlotComment`). Reject unknown-only envelopes like
  // `{ data: { serverTime: "..." } }` (`cp/other-field`).
  const mutEntries: Array<{ node: Record<string, any>; fromClassesNamespace: boolean }> = [];
  let hasValidMutationResult = false;
  for (const [k, v] of dataEntries) {
    const isClassesNs = k === "classes";
    const isCommentNs = k === "studentComments" || k === "slotComments";
    const isExplicitMutKey = EXPLICIT_MUTATION_KEY_RE.test(k);
    if (!isClassesNs && !isCommentNs && !isExplicitMutKey) {
      continue;
    }

    if (v === null || v === undefined || v === false) {
      return {
        valid: false,
        reason: `Phản hồi GraphQL trả về trường mutation '${k}' không thành công (${String(v)}).`,
      };
    }
    if (isClassesNs || isCommentNs) {
      if (isPlainJsonObject(v)) {
        const nsEntries = Object.entries(v).filter(([ck]) => ck !== "__typename");
        if (nsEntries.length === 0) {
          return {
            valid: false,
            reason: `Phản hồi GraphQL ${k} rỗng hoặc chỉ chứa __typename.`,
          };
        }
        const isDirectClassObject = isClassesNs && Array.isArray(v.slots);
        let foundNestedMutation = false;
        for (const [ck, cv] of nsEntries) {
          if (EXPLICIT_MUTATION_KEY_RE.test(ck)) {
            if (cv === null || cv === undefined || cv === false) {
              return {
                valid: false,
                reason: `Phản hồi GraphQL ${k}.${ck} trả về ${String(cv)}.`,
              };
            }
            if (!hasTruthyMutationPayload(cv)) {
              return {
                valid: false,
                reason: `Phản hồi GraphQL ${k}.${ck} không chứa kết quả mutation hợp lệ.`,
              };
            }
            if (isPlainJsonObject(cv)) {
              mutEntries.push({ node: cv, fromClassesNamespace: isClassesNs });
            } else if (Array.isArray(cv)) {
              const collected: Record<string, any>[] = [];
              collectPlainObjectsFromArray(cv, collected);
              for (const item of collected) {
                mutEntries.push({ node: item, fromClassesNamespace: isClassesNs });
              }
            }
            foundNestedMutation = true;
            hasValidMutationResult = true;
          }
        }
        if (!foundNestedMutation) {
          if (!isDirectClassObject) {
            return {
              valid: false,
              reason: `Phản hồi GraphQL ${k} không chứa trường kết quả mutation nhận xét hợp lệ.`,
            };
          }
          if (!hasTruthyMutationPayload(v)) {
            return {
              valid: false,
              reason: `Phản hồi GraphQL ${k} không chứa dữ liệu hợp lệ.`,
            };
          }
          mutEntries.push({ node: v, fromClassesNamespace: true });
          hasValidMutationResult = true;
        }
      } else {
        return {
          valid: false,
          reason: `Phản hồi GraphQL trường '${k}' không phải đối tượng hợp lệ.`,
        };
      }
    } else {
      if (!hasTruthyMutationPayload(v)) {
        return {
          valid: false,
          reason: `Phản hồi GraphQL trường '${k}' không chứa kết quả mutation hợp lệ.`,
        };
      }
      if (isPlainJsonObject(v)) {
        mutEntries.push({ node: v, fromClassesNamespace: false });
      } else if (Array.isArray(v)) {
        const collected: Record<string, any>[] = [];
        collectPlainObjectsFromArray(v, collected);
        for (const item of collected) {
          mutEntries.push({ node: item, fromClassesNamespace: false });
        }
      }
      hasValidMutationResult = true;
    }
  }

  if (!hasValidMutationResult) {
    return {
      valid: false,
      reason: `Phản hồi GraphQL không có trường kết quả mutation nhận xét hợp lệ (chỉ nhận được: ${dataEntries
        .map(([k]) => k)
        .join(", ")}).`,
    };
  }

  const expectedClassCode = String(ctx.classCode || "").trim().toUpperCase();
  const expectedClassId = String(ctx.classId || "").trim().toUpperCase();
  const expectedSessionIdUpper = String(ctx.sessionId || "").trim().toUpperCase();
  const expectedLmsClassIdUpper = String(ctx.resolvedLmsClassId || "").trim().toUpperCase();
  const expectedLmsSlotIdUpper = String(ctx.resolvedLmsSlotId || "").trim().toUpperCase();
  const expectedRecordStudentId = String(ctx.studentId || "").trim();
  const expectedLmsStudentId = String(ctx.resolvedLmsStudentId || "").trim();
  const expectedLmsAttendanceId = String(ctx.resolvedLmsAttendanceId || "").trim();

  const matchesExpectedIdList = (candidate: string, allowed: string[]): boolean => {
    const c = candidate.trim();
    if (!c) return false;
    for (const rawExp of allowed) {
      const exp = rawExp.trim();
      if (!exp) continue;
      if (c === exp) return true;
      if (isHexObjectId24(c) && isHexObjectId24(exp) && c.toLowerCase() === exp.toLowerCase()) {
        return true;
      }
    }
    return false;
  };

  const LEADING_STRUCTURED_LABEL_RE =
    /^(?:[-•]\s*)?(?:Đánh giá chung|General assessment|Nhận xét chung)\s*:\s*/i;
  const expectedCommentRawNorm = String(ctx.commentText || "")
    .replace(/[\u200B\uFEFF]/g, "")
    .normalize("NFC")
    .replace(/\s+/g, " ")
    .trim();
  const expectedCommentRawStripped = expectedCommentRawNorm
    .replace(LEADING_STRUCTURED_LABEL_RE, "")
    .trim();
  const expectedCommentPlainNorm = safeNormalizeRawPlainTextForEval(String(ctx.commentText || ""));
  const expectedCommentPlainStripped = expectedCommentPlainNorm
    .replace(LEADING_STRUCTURED_LABEL_RE, "")
    .trim();
  const hasExpectedComment =
    expectedCommentRawNorm.length > 0 || expectedCommentPlainNorm.length > 0;

  const matchesExpectedCommentText = (normalizedVal: string): boolean => {
    if (!normalizedVal) return false;
    const strippedVal = normalizedVal.replace(LEADING_STRUCTURED_LABEL_RE, "").trim();
    if (
      expectedCommentRawNorm.length > 0 &&
      (normalizedVal === expectedCommentRawNorm ||
        (strippedVal.length > 0 && strippedVal === expectedCommentRawStripped))
    ) {
      return true;
    }
    if (
      expectedCommentPlainNorm.length > 0 &&
      (normalizedVal === expectedCommentPlainNorm ||
        (strippedVal.length > 0 && strippedVal === expectedCommentPlainStripped))
    ) {
      return true;
    }
    return false;
  };

  const validateResponseScope = (
    scope: Record<string, any>,
    activeScopes = new Set<object>()
  ): string | null => {
    if (activeScopes.has(scope)) return null;
    activeScopes.add(scope);

    if (scope.ok === false || scope.success === false) {
      return "Phản hồi API chứa cờ thất bại (ok/success = false).";
    }
    if (
      (Array.isArray(scope.errors) && scope.errors.length > 0) ||
      (Array.isArray(scope.userErrors) && scope.userErrors.length > 0)
    ) {
      return "Phản hồi API chứa mảng errors/userErrors không rỗng.";
    }

    for (const k of ["classCode", "classId", "className"]) {
      if (Object.prototype.hasOwnProperty.call(scope, k) && scope[k] !== undefined && scope[k] !== null) {
        if (typeof scope[k] !== "string") {
          return `Trường phản hồi ${k} không hợp lệ.`;
        }
        const val = scope[k].trim().toUpperCase();
        if (!val) return `Trường phản hồi ${k} bị rỗng.`;
        const ok =
          val === expectedClassCode ||
          val === expectedClassId ||
          (k === "classId" &&
            Boolean(expectedLmsClassIdUpper) &&
            val === expectedLmsClassIdUpper);
        if (!ok) {
          return `Phản hồi API lệch lớp (${k}='${scope[k]}', kỳ vọng '${ctx.classCode}').`;
        }
      }
    }

    for (const k of ["sessionId", "slotId"]) {
      if (Object.prototype.hasOwnProperty.call(scope, k) && scope[k] !== undefined && scope[k] !== null) {
        if (typeof scope[k] !== "string") {
          return `Trường phản hồi ${k} không hợp lệ.`;
        }
        const val = scope[k].trim().toUpperCase();
        if (!val) return `Trường phản hồi ${k} bị rỗng.`;
        const ok =
          (Boolean(expectedSessionIdUpper) && val === expectedSessionIdUpper) ||
          (k === "slotId" &&
            Boolean(expectedLmsSlotIdUpper) &&
            val === expectedLmsSlotIdUpper);
        if (!ok) {
          return `Phản hồi API lệch buổi học (${k}='${scope[k]}').`;
        }
      }
    }

    for (const k of ["slotNumber", "sessionNumber"]) {
      if (Object.prototype.hasOwnProperty.call(scope, k) && scope[k] !== undefined && scope[k] !== null) {
        if (typeof scope[k] !== "number" && typeof scope[k] !== "string") {
          return `Trường phản hồi ${k} không hợp lệ.`;
        }
        const rawVal = String(scope[k]).trim();
        const num = Number(rawVal);
        if (!rawVal || !Number.isFinite(num) || num !== ctx.slotNumber) {
          return `Phản hồi API lệch số buổi (${k}=${scope[k]}, kỳ vọng ${ctx.slotNumber}).`;
        }
      }
    }

    if (
      Object.prototype.hasOwnProperty.call(scope, "slotIndex") &&
      scope.slotIndex !== undefined &&
      scope.slotIndex !== null
    ) {
      if (typeof scope.slotIndex !== "number" && typeof scope.slotIndex !== "string") {
        return "Trường phản hồi slotIndex không hợp lệ.";
      }
      const rawVal = String(scope.slotIndex).trim();
      const idx = Number(rawVal);
      if (!rawVal || !Number.isFinite(idx) || idx + 1 !== ctx.slotNumber) {
        return `Phản hồi API lệch slotIndex (${scope.slotIndex}, kỳ vọng ${ctx.slotNumber - 1}).`;
      }
    }

    for (const k of ["studentId", "studentUid", "userId"]) {
      if (Object.prototype.hasOwnProperty.call(scope, k) && scope[k] !== undefined && scope[k] !== null) {
        if (typeof scope[k] !== "string") {
          return `Trường phản hồi ${k} không hợp lệ.`;
        }
        const val = scope[k].trim();
        if (!val || !matchesExpectedIdList(val, [expectedRecordStudentId, expectedLmsStudentId])) {
          return `Phản hồi API lệch học viên (${k}='${scope[k]}', kỳ vọng '${ctx.studentId}').`;
        }
      }
    }

    if (Object.prototype.hasOwnProperty.call(scope, "student") && scope.student !== undefined && scope.student !== null) {
      if (!isPlainJsonObject(scope.student)) {
        return "Trường phản hồi student không hợp lệ.";
      }
      for (const sk of ["id", "_id", "studentId", "studentUid", "userId"]) {
        if (
          Object.prototype.hasOwnProperty.call(scope.student, sk) &&
          scope.student[sk] !== undefined &&
          scope.student[sk] !== null
        ) {
          if (typeof scope.student[sk] !== "string") {
            return `Trường phản hồi student.${sk} không hợp lệ.`;
          }
          const val = scope.student[sk].trim();
          if (!val || !matchesExpectedIdList(val, [expectedRecordStudentId, expectedLmsStudentId])) {
            return `Phản hồi API lệch học viên (student.${sk}='${scope.student[sk]}', kỳ vọng '${ctx.studentId}').`;
          }
        }
      }
    }

    if (
      Object.prototype.hasOwnProperty.call(scope, "slot") &&
      scope.slot !== undefined &&
      scope.slot !== null
    ) {
      if (!isPlainJsonObject(scope.slot)) {
        return "Trường phản hồi slot không hợp lệ.";
      }
      for (const sk of ["id", "_id", "slotId", "sessionId"]) {
        if (
          Object.prototype.hasOwnProperty.call(scope.slot, sk) &&
          scope.slot[sk] !== undefined &&
          scope.slot[sk] !== null
        ) {
          if (typeof scope.slot[sk] !== "string") {
            return `Trường phản hồi slot.${sk} không hợp lệ.`;
          }
          const val = scope.slot[sk].trim().toUpperCase();
          const ok =
            Boolean(val) &&
            ((Boolean(expectedSessionIdUpper) && val === expectedSessionIdUpper) ||
              (Boolean(expectedLmsSlotIdUpper) && val === expectedLmsSlotIdUpper));
          if (!ok) {
            return `Phản hồi API lệch buổi học (slot.${sk}='${scope.slot[sk]}').`;
          }
        }
      }
      for (const nk of ["slotNumber", "sessionNumber", "number"]) {
        if (
          Object.prototype.hasOwnProperty.call(scope.slot, nk) &&
          scope.slot[nk] !== undefined &&
          scope.slot[nk] !== null
        ) {
          if (typeof scope.slot[nk] !== "number" && typeof scope.slot[nk] !== "string") {
            return `Trường phản hồi slot.${nk} không hợp lệ.`;
          }
          const rawVal = String(scope.slot[nk]).trim();
          const num = Number(rawVal);
          if (!rawVal || !Number.isFinite(num) || num !== ctx.slotNumber) {
            return `Phản hồi API lệch số buổi (slot.${nk}=${scope.slot[nk]}, kỳ vọng ${ctx.slotNumber}).`;
          }
        }
      }
      for (const ik of ["index", "slotIndex"]) {
        if (
          Object.prototype.hasOwnProperty.call(scope.slot, ik) &&
          scope.slot[ik] !== undefined &&
          scope.slot[ik] !== null
        ) {
          if (typeof scope.slot[ik] !== "number" && typeof scope.slot[ik] !== "string") {
            return `Trường phản hồi slot.${ik} không hợp lệ.`;
          }
          const rawVal = String(scope.slot[ik]).trim();
          const idx = Number(rawVal);
          if (!rawVal || !Number.isFinite(idx) || idx + 1 !== ctx.slotNumber) {
            return `Phản hồi API lệch chỉ số buổi (slot.${ik}=${scope.slot[ik]}, kỳ vọng ${ctx.slotNumber - 1}).`;
          }
        }
      }
    }

    if (
      Object.prototype.hasOwnProperty.call(scope, "session") &&
      scope.session !== undefined &&
      scope.session !== null
    ) {
      if (!isPlainJsonObject(scope.session)) {
        return "Trường phản hồi session không hợp lệ.";
      }
      for (const sk of ["id", "_id", "sessionId", "slotId"]) {
        if (
          Object.prototype.hasOwnProperty.call(scope.session, sk) &&
          scope.session[sk] !== undefined &&
          scope.session[sk] !== null
        ) {
          if (typeof scope.session[sk] !== "string") {
            return `Trường phản hồi session.${sk} không hợp lệ.`;
          }
          const val = scope.session[sk].trim().toUpperCase();
          const ok =
            Boolean(val) &&
            ((Boolean(expectedSessionIdUpper) && val === expectedSessionIdUpper) ||
              (Boolean(expectedLmsSlotIdUpper) && val === expectedLmsSlotIdUpper));
          if (!ok) {
            return `Phản hồi API lệch buổi học (session.${sk}='${scope.session[sk]}').`;
          }
        }
      }
      for (const nk of ["sessionNumber", "slotNumber", "number"]) {
        if (
          Object.prototype.hasOwnProperty.call(scope.session, nk) &&
          scope.session[nk] !== undefined &&
          scope.session[nk] !== null
        ) {
          if (typeof scope.session[nk] !== "number" && typeof scope.session[nk] !== "string") {
            return `Trường phản hồi session.${nk} không hợp lệ.`;
          }
          const rawVal = String(scope.session[nk]).trim();
          const num = Number(rawVal);
          if (!rawVal || !Number.isFinite(num) || num !== ctx.slotNumber) {
            return `Phản hồi API lệch số buổi (session.${nk}=${scope.session[nk]}, kỳ vọng ${ctx.slotNumber}).`;
          }
        }
      }
      for (const ik of ["index", "slotIndex"]) {
        if (
          Object.prototype.hasOwnProperty.call(scope.session, ik) &&
          scope.session[ik] !== undefined &&
          scope.session[ik] !== null
        ) {
          if (typeof scope.session[ik] !== "number" && typeof scope.session[ik] !== "string") {
            return `Trường phản hồi session.${ik} không hợp lệ.`;
          }
          const rawVal = String(scope.session[ik]).trim();
          const idx = Number(rawVal);
          if (!rawVal || !Number.isFinite(idx) || idx + 1 !== ctx.slotNumber) {
            return `Phản hồi API lệch chỉ số buổi (session.${ik}=${scope.session[ik]}, kỳ vọng ${ctx.slotNumber - 1}).`;
          }
        }
      }
    }

    for (const clsKey of ["class", "classInfo"]) {
      if (
        Object.prototype.hasOwnProperty.call(scope, clsKey) &&
        scope[clsKey] !== undefined &&
        scope[clsKey] !== null
      ) {
        const clsObj = scope[clsKey];
        if (!isPlainJsonObject(clsObj)) {
          return `Trường phản hồi ${clsKey} không hợp lệ.`;
        }
        for (const ck of ["code", "name", "classCode", "className"]) {
          if (
            Object.prototype.hasOwnProperty.call(clsObj, ck) &&
            clsObj[ck] !== undefined &&
            clsObj[ck] !== null
          ) {
            if (typeof clsObj[ck] !== "string") {
              return `Trường phản hồi ${clsKey}.${ck} không hợp lệ.`;
            }
            const val = clsObj[ck].trim().toUpperCase();
            if (!val || (val !== expectedClassCode && val !== expectedClassId)) {
              return `Phản hồi API lệch lớp (${clsKey}.${ck}='${clsObj[ck]}', kỳ vọng '${ctx.classCode}').`;
            }
          }
        }
        for (const ik of ["id", "_id", "classId"]) {
          if (
            Object.prototype.hasOwnProperty.call(clsObj, ik) &&
            clsObj[ik] !== undefined &&
            clsObj[ik] !== null
          ) {
            if (typeof clsObj[ik] !== "string") {
              return `Trường phản hồi ${clsKey}.${ik} không hợp lệ.`;
            }
            const val = clsObj[ik].trim().toUpperCase();
            const ok =
              Boolean(val) &&
              (val === expectedClassCode ||
                val === expectedClassId ||
                (Boolean(expectedLmsClassIdUpper) && val === expectedLmsClassIdUpper));
            if (!ok) {
              return `Phản hồi API lệch mã lớp (${clsKey}.${ik}='${clsObj[ik]}').`;
            }
          }
        }
      }
    }

    if (
      Object.prototype.hasOwnProperty.call(scope, "studentAttendance") &&
      isPlainJsonObject(scope.studentAttendance)
    ) {
      for (const ak of ["_id", "id"]) {
        if (
          Object.prototype.hasOwnProperty.call(scope.studentAttendance, ak) &&
          scope.studentAttendance[ak] !== undefined &&
          scope.studentAttendance[ak] !== null
        ) {
          if (typeof scope.studentAttendance[ak] !== "string") {
            return `Trường phản hồi studentAttendance.${ak} không hợp lệ.`;
          }
          const val = scope.studentAttendance[ak].trim();
          if (
            !val ||
            !expectedLmsAttendanceId ||
            !matchesExpectedIdList(val, [expectedLmsAttendanceId])
          ) {
            return `Phản hồi API lệch hoặc không xác minh được studentAttendance.${ak} ('${scope.studentAttendance[ak]}').`;
          }
        }
      }
      const nestedAttErr = validateResponseScope(scope.studentAttendance, activeScopes);
      if (nestedAttErr) return nestedAttErr;
    }

    if (
      Object.prototype.hasOwnProperty.call(scope, "studentAttendanceId") &&
      scope.studentAttendanceId !== undefined &&
      scope.studentAttendanceId !== null
    ) {
      if (typeof scope.studentAttendanceId !== "string") {
        return "Trường phản hồi studentAttendanceId không hợp lệ.";
      }
      const val = scope.studentAttendanceId.trim();
      if (
        !val ||
        !expectedLmsAttendanceId ||
        !matchesExpectedIdList(val, [expectedLmsAttendanceId])
      ) {
        return `Phản hồi API lệch hoặc không xác minh được studentAttendanceId ('${scope.studentAttendanceId}').`;
      }
    }

    // [Audit v3.9.34 H03c + v3.9.35 I20] Whenever a comment field is present on the response
    // scope/record AND ctx.commentText is non-empty, `null`, non-string, or empty/whitespace-only
    // strings MUST FAIL verification (`cp/null-comment`, `cp/malformed-feedback`).
    for (const ck of ["comment", "content", "note", "feedback"]) {
      if (Object.prototype.hasOwnProperty.call(scope, ck) && scope[ck] !== undefined) {
        if (scope[ck] === null) {
          if (hasExpectedComment) {
            return `Phản hồi API trả về trường nhận xét (${ck}) bằng null trong khi bản đã duyệt có nội dung.`;
          }
          continue;
        }
        if (typeof scope[ck] !== "string") {
          return `Trường phản hồi ${ck} không phải chuỗi hợp lệ.`;
        }
        const normalizedVal = safeNormalizeLmsCommentHtmlForCompare(scope[ck]);
        if (hasExpectedComment) {
          if (!normalizedVal) {
            return `Phản hồi API trả về nội dung nhận xét (${ck}) rỗng trong khi bản đã duyệt có nội dung.`;
          }
          if (!matchesExpectedCommentText(normalizedVal)) {
            return `Phản hồi API trả về nội dung nhận xét (${ck}) không khớp với bản đã duyệt.`;
          }
        } else if (normalizedVal.length > 0 && !matchesExpectedCommentText(normalizedVal)) {
          return `Phản hồi API trả về nội dung nhận xét (${ck}) không khớp với bản đã duyệt.`;
        }
      }
    }

    // [Audit v3.9.35 I20] Strictly validate `byAreas` / `commentByAreas`:
    // - Reject null/non-array, empty arrays (`cp/malformed-feedback`), non-object items,
    //   null/non-string CONTENT.content (`cp/null-comment`), duplicate CONTENT area IDs,
    //   and ANY non-empty CONTENT entry that mismatches (`cp/mixed-content` — no `.some()` bypass!).
    // - Validate EVERY expected Checkpoint `RATE` criterion (`criteriaId`/`commentAreaId` + `grade`/`rate`)
    //   against the approved 9 (or 7 Lego) [ĐNL] scores (`cp/wrong-rates`, `cp/bad-grade-request`).
    for (const areaKey of ["byAreas", "commentByAreas"]) {
      if (Object.prototype.hasOwnProperty.call(scope, areaKey) && scope[areaKey] !== undefined) {
        const rawAreasVal = scope[areaKey];
        if (!Array.isArray(rawAreasVal)) {
          return `Phản hồi API chứa trường ${areaKey} không phải mảng hợp lệ.`;
        }
        const hasExpectedRates = Boolean(
          ctx.isCheckpointModal &&
            (ctx.expectedCompetencyScores ||
              (ctx.expectedRateByAreaId && Object.keys(ctx.expectedRateByAreaId).length > 0))
        );
        if (rawAreasVal.length === 0 && (hasExpectedComment || hasExpectedRates)) {
          return `Phản hồi API trả về mảng ${areaKey} rỗng.`;
        }
        for (const areaItem of rawAreasVal) {
          if (!isPlainJsonObject(areaItem)) {
            return `Phản hồi API chứa phần tử không hợp lệ trong ${areaKey}.`;
          }
        }

        const contentAreas = rawAreasVal.filter(
          (a: Record<string, any>) =>
            !a.type || String(a.type).trim().toUpperCase() === "CONTENT"
        );
        const seenContentAreaIds = new Set<string>();
        const nonEmptyNormalizedContentAreas: string[] = [];
        for (const ca of contentAreas) {
          if (
            Object.prototype.hasOwnProperty.call(ca, "content") &&
            ca.content !== undefined &&
            typeof ca.content !== "string"
          ) {
            return `Phản hồi API chứa mục ${areaKey} CONTENT có trường content không hợp lệ (${String(
              ca.content
            )}).`;
          }
          const caId = String(
            ca.commentAreaId ?? ca.criteriaId ?? ca.areaId ?? ca.commentArea?._id ?? ""
          )
            .trim()
            .toLowerCase();
          if (caId) {
            if (seenContentAreaIds.has(caId)) {
              return `Phản hồi API chứa nhiều mục ${areaKey} CONTENT trùng mã vùng '${caId}'.`;
            }
            seenContentAreaIds.add(caId);
          }
          if (typeof ca.content === "string") {
            const norm = safeNormalizeLmsCommentHtmlForCompare(ca.content);
            if (norm.length > 0) {
              nonEmptyNormalizedContentAreas.push(norm);
            }
          }
        }
        if (contentAreas.length > 0) {
          if (hasExpectedComment) {
            if (nonEmptyNormalizedContentAreas.length === 0) {
              return `Phản hồi API trả về ${areaKey} CONTENT rỗng trong khi bản đã duyệt có nội dung.`;
            }
            if (!nonEmptyNormalizedContentAreas.every((c) => matchesExpectedCommentText(c))) {
              return `Phản hồi API trả về ${areaKey} CONTENT chứa nội dung không khớp với bản đã duyệt.`;
            }
          } else if (
            nonEmptyNormalizedContentAreas.length > 0 &&
            !nonEmptyNormalizedContentAreas.every((c) => matchesExpectedCommentText(c))
          ) {
            return `Phản hồi API trả về ${areaKey} CONTENT không khớp với bản đã duyệt.`;
          }
        }

        const rateErr = validateCheckpointRateAreasList(rawAreasVal, ctx, {
          requireWhenEmpty: hasExpectedRates,
        });
        if (rateErr) {
          return `Phản hồi API (${areaKey}): ${rateErr}`;
        }
      }
    }

    return null;
  };

  // [Audit v3.9.34 H03b/H03e] Inspect ALL present slot identifiers on a slot record so any
  // slot matching ANY target identifier must have ALL present identifiers agree (zero contradictions).
  const inspectSlotRecordIdentity = (slot: Record<string, any>) => {
    let hasAnyIdentityField = false;
    let matchedAny = false;
    const contradictions: string[] = [];

    for (const k of ["_id", "id", "slotId", "sessionId"]) {
      if (Object.prototype.hasOwnProperty.call(slot, k) && slot[k] !== undefined && slot[k] !== null) {
        hasAnyIdentityField = true;
        if (typeof slot[k] !== "string") {
          contradictions.push(`${k}=${String(slot[k])}`);
          continue;
        }
        const val = slot[k].trim().toUpperCase();
        const ok =
          Boolean(val) &&
          ((Boolean(expectedLmsSlotIdUpper) && val === expectedLmsSlotIdUpper) ||
            (Boolean(expectedSessionIdUpper) && val === expectedSessionIdUpper));
        if (ok) {
          matchedAny = true;
        } else {
          contradictions.push(`${k}='${slot[k]}'`);
        }
      }
    }

    for (const k of ["index", "slotIndex"]) {
      if (Object.prototype.hasOwnProperty.call(slot, k) && slot[k] !== undefined && slot[k] !== null) {
        hasAnyIdentityField = true;
        if (typeof slot[k] !== "number" && typeof slot[k] !== "string") {
          contradictions.push(`${k}=${String(slot[k])}`);
          continue;
        }
        const rawVal = String(slot[k]).trim();
        const idx = Number(rawVal);
        if (rawVal && Number.isFinite(idx) && idx + 1 === ctx.slotNumber) {
          matchedAny = true;
        } else {
          contradictions.push(`${k}=${slot[k]}`);
        }
      }
    }

    for (const k of ["slotNumber", "sessionNumber", "number"]) {
      if (Object.prototype.hasOwnProperty.call(slot, k) && slot[k] !== undefined && slot[k] !== null) {
        hasAnyIdentityField = true;
        if (typeof slot[k] !== "number" && typeof slot[k] !== "string") {
          contradictions.push(`${k}=${String(slot[k])}`);
          continue;
        }
        const rawVal = String(slot[k]).trim();
        const num = Number(rawVal);
        if (rawVal && Number.isFinite(num) && num === ctx.slotNumber) {
          matchedAny = true;
        } else {
          contradictions.push(`${k}=${slot[k]}`);
        }
      }
    }

    return { hasAnyIdentityField, matchedAny, contradictions };
  };

  // [Audit v3.9.34 H03a/H03d] Inspect ALL present attendance & student identifiers on an
  // attendance record: unrelated roster entries (matching neither attendance nor student) are
  // safely ignored, while ANY record matching at least one target identifier MUST have ALL
  // present identifiers agree (zero contradictions).
  const inspectAttendanceRecordIdentity = (att: Record<string, any>) => {
    let hasAnyIdentityField = false;
    let matchedAny = false;
    const contradictions: string[] = [];

    for (const k of ["_id", "id", "studentAttendanceId"]) {
      if (Object.prototype.hasOwnProperty.call(att, k) && att[k] !== undefined && att[k] !== null) {
        hasAnyIdentityField = true;
        if (typeof att[k] !== "string") {
          contradictions.push(`${k}=${String(att[k])}`);
          continue;
        }
        const val = att[k].trim();
        if (
          val &&
          expectedLmsAttendanceId &&
          matchesExpectedIdList(val, [expectedLmsAttendanceId])
        ) {
          matchedAny = true;
        } else {
          contradictions.push(`${k}='${att[k]}'`);
        }
      }
    }

    for (const k of ["studentId", "studentUid", "userId"]) {
      if (Object.prototype.hasOwnProperty.call(att, k) && att[k] !== undefined && att[k] !== null) {
        hasAnyIdentityField = true;
        if (typeof att[k] !== "string") {
          contradictions.push(`${k}=${String(att[k])}`);
          continue;
        }
        const val = att[k].trim();
        if (val && matchesExpectedIdList(val, [expectedRecordStudentId, expectedLmsStudentId])) {
          matchedAny = true;
        } else {
          contradictions.push(`${k}='${att[k]}'`);
        }
      }
    }

    if (
      Object.prototype.hasOwnProperty.call(att, "student") &&
      att.student !== undefined &&
      att.student !== null
    ) {
      hasAnyIdentityField = true;
      if (!isPlainJsonObject(att.student)) {
        contradictions.push("student=<invalid>");
      } else {
        for (const sk of ["id", "_id", "studentId", "studentUid", "userId"]) {
          if (
            Object.prototype.hasOwnProperty.call(att.student, sk) &&
            att.student[sk] !== undefined &&
            att.student[sk] !== null
          ) {
            if (typeof att.student[sk] !== "string") {
              contradictions.push(`student.${sk}=${String(att.student[sk])}`);
              continue;
            }
            const val = att.student[sk].trim();
            if (
              val &&
              matchesExpectedIdList(val, [expectedRecordStudentId, expectedLmsStudentId])
            ) {
              matchedAny = true;
            } else {
              contradictions.push(`student.${sk}='${att.student[sk]}'`);
            }
          }
        }
      }
    }

    return { hasAnyIdentityField, matchedAny, contradictions };
  };

  // [Audit v3.9.34 P2-G11-NESTED-RESPONSE-DEPTH + H03h] Recursively collect nested plain objects
  // AND non-roster arrays of plain objects (e.g. `results`, `items`, `comments`) up to depth 6,
  // skipping roster/metadata keys handled by dedicated entity/array checks.
  const SKIP_RECURSIVE_RESPONSE_KEYS = new Set([
    "slots",
    "studentAttendance",
    "byAreas",
    "commentByAreas",
    "student",
    "slot",
    "session",
    "class",
    "classInfo",
    "teachers",
    "teacherAttendance",
    "demoQuestions",
    "checkpointQuestions",
  ]);
  const MAX_RESPONSE_WALK_DEPTH = 6;

  const collectNestedScopesInto = (
    node: unknown,
    depth: number,
    out: Record<string, any>[],
    visited: Set<object>
  ) => {
    if (depth > MAX_RESPONSE_WALK_DEPTH || !node || typeof node !== "object") return;
    if (visited.has(node)) return;
    visited.add(node);
    if (Array.isArray(node)) {
      for (const item of node) {
        if (item && typeof item === "object") {
          collectNestedScopesInto(item, depth + 1, out, visited);
        }
      }
      return;
    }
    const obj = node as Record<string, any>;
    out.push(obj);
    if (depth >= MAX_RESPONSE_WALK_DEPTH) return;
    const isClassWithSlots = Array.isArray(obj.slots);
    for (const [childKey, childVal] of Object.entries(obj)) {
      if (SKIP_RECURSIVE_RESPONSE_KEYS.has(childKey)) continue;
      if (isClassWithSlots && childKey === "students") continue;
      if (childVal && typeof childVal === "object") {
        collectNestedScopesInto(childVal, depth + 1, out, visited);
      }
    }
  };

  const validateClassObjectIdentity = (sc: Record<string, any>): string | null => {
    for (const ck of ["name", "code"]) {
      if (Object.prototype.hasOwnProperty.call(sc, ck) && sc[ck] !== undefined) {
        if (typeof sc[ck] !== "string") {
          return `Phản hồi classes.updateSlotComment chứa trường ${ck} không hợp lệ.`;
        }
        const val = sc[ck].trim().toUpperCase();
        if (!val || (val !== expectedClassCode && val !== expectedClassId)) {
          return `Phản hồi classes.updateSlotComment lệch lớp (${ck}='${sc[ck]}', kỳ vọng '${ctx.classCode}').`;
        }
      }
    }
    for (const ik of ["id", "_id"]) {
      if (Object.prototype.hasOwnProperty.call(sc, ik) && sc[ik] !== undefined) {
        if (typeof sc[ik] !== "string") {
          return `Phản hồi classes.updateSlotComment chứa trường ${ik} không hợp lệ.`;
        }
        const mutClsId = sc[ik].trim().toUpperCase();
        if (!mutClsId) {
          return `Phản hồi classes.updateSlotComment chứa ${ik} rỗng.`;
        }
        if (expectedLmsClassIdUpper) {
          if (
            mutClsId !== expectedLmsClassIdUpper &&
            mutClsId !== expectedClassId &&
            mutClsId !== expectedClassCode
          ) {
            return `Phản hồi classes.updateSlotComment lệch class ${ik} ('${mutClsId}', kỳ vọng '${expectedLmsClassIdUpper}').`;
          }
        } else if (isHexObjectId24(mutClsId)) {
          return `Phản hồi classes.updateSlotComment chứa class ${ik} 24-hex ('${mutClsId}') chưa được ánh xạ xác minh.`;
        } else if (mutClsId !== expectedClassId && mutClsId !== expectedClassCode) {
          return `Phản hồi classes.updateSlotComment lệch class ${ik} ('${mutClsId}', kỳ vọng '${ctx.classCode}').`;
        }
      }
    }
    return null;
  };

  for (const { node: mutNode, fromClassesNamespace } of mutEntries) {
    // [Audit v3.9.35 I20] Validate class-level id/name on `classes.*` mutation responses
    // EVEN WHEN `slots` is omitted (`cp/class-id-only`).
    if (fromClassesNamespace) {
      const clsIdErr = validateClassObjectIdentity(mutNode);
      if (clsIdErr) {
        return { valid: false, reason: clsIdErr };
      }
    }

    const scopesToCheck: Record<string, any>[] = [];
    const visitedScopes = new Set<object>();
    collectNestedScopesInto(mutNode, 0, scopesToCheck, visitedScopes);

    for (const sc of scopesToCheck) {
      const err = validateResponseScope(sc);
      if (err) {
        return { valid: false, reason: err };
      }
    }

    const validateStudentAttendanceArray = (attArray: unknown[]): string | null => {
      if (attArray.length === 0) {
        return `Phản hồi classes.updateSlotComment trả về mảng studentAttendance rỗng (thiếu học viên '${ctx.studentId}').`;
      }
      const attInspections = attArray
        .filter(isPlainJsonObject)
        .map((a: Record<string, any>) => ({
          att: a,
          check: inspectAttendanceRecordIdentity(a),
        }));
      if (attInspections.length === 0) {
        return `Phản hồi classes.updateSlotComment chứa mảng studentAttendance không có đối tượng hợp lệ.`;
      }
      const attsHaveIdentity = attInspections.some((entry) => entry.check.hasAnyIdentityField);

      // [Audit v3.9.35 I20] Reject un-ID'd `studentAttendance` arrays even when length === 1 (`cp/one-unknown`).
      if (!attsHaveIdentity) {
        return `Phản hồi classes.updateSlotComment chứa mảng studentAttendance thiếu định danh học viên/điểm danh (không thể xác minh bản ghi thuộc '${ctx.studentId}').`;
      }

      const matchedAtts: Record<string, any>[] = [];
      for (const { att, check } of attInspections) {
        if (!check.matchedAny) continue;
        if (check.contradictions.length > 0) {
          return `Phản hồi classes.updateSlotComment có định danh học viên/điểm danh mâu thuẫn trên cùng bản ghi (${check.contradictions.join(", ")}).`;
        }
        matchedAtts.push(att);
      }
      if (matchedAtts.length === 0) {
        return `Phản hồi classes.updateSlotComment không chứa bản ghi điểm danh của học viên '${ctx.studentId}'.`;
      }
      if (matchedAtts.length > 1) {
        return `Phản hồi classes.updateSlotComment chứa nhiều bản ghi điểm danh trùng cho học viên '${ctx.studentId}'.`;
      }
      const matchedAtt = matchedAtts[0];

      const attScopes: Record<string, any>[] = [];
      const attVisited = new Set<object>();
      collectNestedScopesInto(matchedAtt, 0, attScopes, attVisited);
      for (const attSc of attScopes) {
        const attErr = validateResponseScope(attSc);
        if (attErr) {
          return attErr;
        }
      }
      return null;
    };

    // Also validate direct `studentAttendance` arrays/nulls on any non-slot scope
    for (const sc of scopesToCheck) {
      if (Array.isArray(sc.studentAttendance)) {
        const directAttErr = validateStudentAttendanceArray(sc.studentAttendance);
        if (directAttErr) {
          return { valid: false, reason: directAttErr };
        }
      } else if (
        Object.prototype.hasOwnProperty.call(sc, "studentAttendance") &&
        sc.studentAttendance !== undefined &&
        !isPlainJsonObject(sc.studentAttendance)
      ) {
        return {
          valid: false,
          reason: "Phản hồi API chứa trường studentAttendance không hợp lệ (null hoặc sai kiểu).",
        };
      }
    }

    // Class-shaped real MindX GraphQL response (`classes.updateSlotComment { id, name, slots }`)
    for (const sc of scopesToCheck) {
      if (
        Object.prototype.hasOwnProperty.call(sc, "slots") &&
        sc.slots !== undefined &&
        !Array.isArray(sc.slots)
      ) {
        return {
          valid: false,
          reason: "Phản hồi classes.updateSlotComment chứa trường slots không phải mảng hợp lệ (null hoặc sai kiểu).",
        };
      }
      if (!Array.isArray(sc.slots)) continue;
      const scClassIdErr = validateClassObjectIdentity(sc);
      if (scClassIdErr) {
        return { valid: false, reason: scClassIdErr };
      }

      // [Audit v3.9.35 P2-H03-EMPTY-OR-UNIDED-ARRAYS + I20] Fail closed when `slots` is empty or
      // lacks slot identity fields.
      if (sc.slots.length === 0) {
        return {
          valid: false,
          reason: `Phản hồi classes.updateSlotComment trả về mảng slots rỗng (thiếu buổi đích #${ctx.slotNumber}).`,
        };
      }

      const slotInspections = sc.slots
        .filter(isPlainJsonObject)
        .map((s: Record<string, any>) => ({
          slot: s,
          check: inspectSlotRecordIdentity(s),
        }));
      if (slotInspections.length === 0) {
        return {
          valid: false,
          reason: "Phản hồi classes.updateSlotComment chứa mảng slots không có đối tượng hợp lệ.",
        };
      }
      const slotsHaveIdentity = slotInspections.some((entry) => entry.check.hasAnyIdentityField);
      if (!slotsHaveIdentity) {
        return {
          valid: false,
          reason: `Phản hồi classes.updateSlotComment chứa bản ghi slots thiếu định danh buổi học (không thể xác định buổi đích #${ctx.slotNumber}).`,
        };
      }

      const matchedSlots: Record<string, any>[] = [];
      for (const { slot, check } of slotInspections) {
        if (!check.matchedAny) continue;
        if (check.contradictions.length > 0) {
          return {
            valid: false,
            reason: `Phản hồi classes.updateSlotComment có định danh buổi học mâu thuẫn trên cùng bản ghi slot (${check.contradictions.join(", ")}).`,
          };
        }
        matchedSlots.push(slot);
      }
      if (matchedSlots.length === 0) {
        return {
          valid: false,
          reason: `Phản hồi classes.updateSlotComment không chứa buổi đích #${ctx.slotNumber}.`,
        };
      }
      if (matchedSlots.length > 1) {
        return {
          valid: false,
          reason: `Phản hồi classes.updateSlotComment chứa nhiều bản ghi trùng buổi đích #${ctx.slotNumber}.`,
        };
      }
      const matchedSlot = matchedSlots[0];

      const slotScopes: Record<string, any>[] = [];
      const slotVisited = new Set<object>();
      collectNestedScopesInto(matchedSlot, 0, slotScopes, slotVisited);
      for (const slotSc of slotScopes) {
        const matchedSlotScopeErr = validateResponseScope(slotSc);
        if (matchedSlotScopeErr) {
          return { valid: false, reason: matchedSlotScopeErr };
        }
      }

      if (
        Object.prototype.hasOwnProperty.call(matchedSlot, "studentAttendance") &&
        matchedSlot.studentAttendance !== undefined
      ) {
        if (Array.isArray(matchedSlot.studentAttendance)) {
          const attErr = validateStudentAttendanceArray(matchedSlot.studentAttendance);
          if (attErr) {
            return { valid: false, reason: attErr };
          }
        } else if (!isPlainJsonObject(matchedSlot.studentAttendance)) {
          return {
            valid: false,
            reason: "Phản hồi classes.updateSlotComment chứa trường studentAttendance không hợp lệ (null hoặc sai kiểu).",
          };
        }
      }
    }
  }

  return { valid: true };
}

export interface SaveCommentOptions {
  classId: string;
  classCode: string;
  sessionId: string;
  studentId?: string; // If provided, only saves for this 1 student (Lưu thử 1 học viên)
  studentIds?: string[]; // Optional explicit list of students to save
  topic?: string;
  keyKnowledge?: string[];
  homeworkBrief?: string;
  forcePlaywright?: boolean;
  preferApiWrite?: boolean;
  lmsClassIdOverride?: string;
  graphqlEndpoint?: string;
  authTokenOverride?: string;
  confirmOverwriteCheckpointStudentIds?: string[];
  confirmOverwriteCheckpointSnapshots?: Record<string, ConfirmOverwriteCheckpointSnapshot>;
}

export interface SaveCommentItemResult {
  studentId: string;
  fullName: string;
  success: boolean;
  verified: boolean;
  error?: string;
  errorCode?: string;
  checkpointScoreConflict?: CheckpointScoreConflictDetail;
}

export interface SaveCommentsBatchResult {
  classCode: string;
  sessionId: string;
  totalCandidates: number;
  savedCount: number;
  verifiedCount: number;
  failedCount: number;
  skippedVerifiedCount?: number;
  metaFailed?: boolean;
  metaSummaryVerified?: boolean;
  metaHomeworkVerified?: boolean;
  metaError?: string;
  checkpointScoreConflicts?: CheckpointScoreConflictDetail[];
  results: SaveCommentItemResult[];
}

interface ResolvedCompetencyRadioGroup {
  key: keyof CompetencyScores;
  labelVi: string;
  radioGlobalIndices: number[]; // length 5 ordered by rating 1..5
}

const RESOLVE_CP_RADIOS_BROWSER_SCRIPT = `
  var allRadios = Array.prototype.slice.call(rootEl.querySelectorAll('input[type="radio"]'));
  var minRequiredRadios = specs.length * 5;
  if (allRadios.length < minRequiredRadios) return null;

  function norm(str) {
    return String(str || "")
      .normalize("NFD")
      .replace(/[\\u0300-\\u036f]/g, "")
      .replace(/đ/g, "d")
      .replace(/Đ/g, "D")
      .toLowerCase()
      .replace(/\\s+/g, " ")
      .trim();
  }

  function hasDnlMarker(normText) {
    var t = String(normText || "").trim();
    if (!t) return false;
    if (/^\\[?(?:[a-z0-9]+-)?dnl\\d*\\]?\\s*checkpoint$/i.test(t)) return false;
    return /\\[(?:[a-z0-9]+-)?dnl\\d*\\]|\\.(?:rob\\.)?dnl\\d*/i.test(t);
  }

  function getCleanElementText(node) {
    if (!node) return "";
    if (node.nodeType === 3) return node.textContent || "";
    if (node.nodeType !== 1) return "";
    var tag = node.tagName;
    if (
      tag === "TEXTAREA" ||
      tag === "INPUT" ||
      tag === "SELECT" ||
      tag === "OPTION" ||
      tag === "BUTTON" ||
      tag === "SCRIPT" ||
      tag === "STYLE" ||
      (node.classList && node.classList.contains("ql-editor")) ||
      (node.getAttribute && node.getAttribute("contenteditable") === "true")
    ) {
      return "";
    }
    var out = "";
    var children = node.childNodes;
    for (var i = 0; i < children.length; i++) {
      out += " " + getCleanElementText(children[i]);
    }
    return out;
  }

  function matchesSpecKeywords(normText, spec) {
    if (!normText || !spec || !spec.keywordsNorm) return false;
    for (var i = 0; i < spec.keywordsNorm.length; i++) {
      if (normText.indexOf(spec.keywordsNorm[i]) !== -1) return true;
    }
    return false;
  }

  function countMatchingSpecs(normText, allSpecs) {
    var count = 0;
    for (var i = 0; i < allSpecs.length; i++) {
      if (matchesSpecKeywords(normText, allSpecs[i])) count++;
    }
    return count;
  }

  function isValidFiveRadioGroup(radios, containerEl, candHasDnl, allSpecs, candNormText) {
    if (!radios || radios.length !== 5) return false;
    for (var i = 0; i < radios.length; i++) {
      if (radios[i].disabled) return false;
    }
    if (containerEl.querySelectorAll('input[type="number"], input[type="checkbox"], .ql-editor').length > 0) {
      return false;
    }
    for (var i = 0; i < radios.length; i++) {
      var r = radios[i];
      if (
        r.getAttribute("data-kind") === "question" ||
        /^(?:q_|question|cp_question)/i.test(String(r.name || ""))
      ) {
        return false;
      }
    }
    var distinctNames = {};
    var namesCount = 0;
    for (var i = 0; i < radios.length; i++) {
      var rName = String(radios[i].name || "").trim();
      if (rName && !distinctNames[rName]) {
        distinctNames[rName] = true;
        namesCount++;
      }
    }
    if (namesCount > 1) return false;

    var rawAttrVals = [];
    for (var i = 0; i < radios.length; i++) {
      var av = radios[i].getAttribute("value");
      var trimmedAv = String(av === null || av === undefined ? "" : av).trim();
      if (trimmedAv !== "" && trimmedAv !== "on") {
        rawAttrVals.push(trimmedAv);
      }
    }
    if (rawAttrVals.length > 0) {
      if (rawAttrVals.length !== 5) return false;
      var seenNums = {};
      var distinctValCount = 0;
      for (var i = 0; i < rawAttrVals.length; i++) {
        if (!/^[1-5]$/.test(rawAttrVals[i])) return false;
        if (!seenNums[rawAttrVals[i]]) {
          seenNums[rawAttrVals[i]] = true;
          distinctValCount++;
        }
      }
      if (distinctValCount !== 5) return false;
      if (candNormText !== null && candNormText !== undefined) {
        if (countMatchingSpecs(candNormText, allSpecs) !== 1) return false;
        if (countMatchingSpecs(norm(getCleanElementText(containerEl)), allSpecs) > 1) {
          return false;
        }
      } else if (countMatchingSpecs(norm(getCleanElementText(containerEl)), allSpecs) !== 1) {
        return false;
      }
    } else {
      var containerCleanNorm = norm(getCleanElementText(containerEl));
      var hasNumericScale = /(?:^|\\D)1\\s*2\\s*3\\s*4\\s*5(?:\\D|$)/.test(containerCleanNorm);
      if (!(namesCount === 1 || candHasDnl || hasNumericScale)) {
        return false;
      }
      var containerSpecCount = countMatchingSpecs(containerCleanNorm, allSpecs);
      if (candNormText !== null && candNormText !== undefined && containerSpecCount === 0) {
        if (countMatchingSpecs(candNormText, allSpecs) !== 1) return false;
      } else {
        if (containerSpecCount !== 1) return false;
      }
    }
    return true;
  }

  var allElements = Array.prototype.slice.call(rootEl.querySelectorAll("*"));
  var anyDnlHeadingExists = false;
  for (var eIdx = 0; eIdx < allElements.length; eIdx++) {
    var elCheck = allElements[eIdx];
    if (elCheck.closest('textarea, input, select, option, .ql-editor, [contenteditable="true"], button, script, style')) {
      continue;
    }
    var cleanCheck = norm(getCleanElementText(elCheck));
    if (cleanCheck.length > 0 && cleanCheck.length <= 260 && hasDnlMarker(cleanCheck) && countMatchingSpecs(cleanCheck, specs) > 0) {
      anyDnlHeadingExists = true;
      break;
    }
  }

  var results = [];
  var usedGroupRadioSets = {};

  for (var sIdx = 0; sIdx < specs.length; sIdx++) {
    var spec = specs[sIdx];
    var specLabelNorm = norm(spec.labelVi);
    var specRoboticsNorm = spec.roboticsLabelVi ? norm(spec.roboticsLabelVi) : "";
    var candidates = [];

    for (var i = 0; i < allElements.length; i++) {
      var el = allElements[i];
      if (el.closest('textarea, input, select, option, .ql-editor, [contenteditable="true"], button, script, style')) {
        continue;
      }
      if (el.querySelectorAll('input[type="radio"]').length > 5) continue;
      var t = norm(getCleanElementText(el));
      if (!t || t.length > 260) continue;
      if (!matchesSpecKeywords(t, spec)) continue;
      if (countMatchingSpecs(t, specs) !== 1) continue;

      var candHasDnl = hasDnlMarker(t);
      if (!candHasDnl && anyDnlHeadingExists) continue;
      if (/(?:^|\\b)(?:cau hoi|trac nghiem|question)\\b/i.test(t) && !candHasDnl) continue;

      var tier =
        (t === specLabelNorm || (specRoboticsNorm && t === specRoboticsNorm))
          ? 3
          : candHasDnl
          ? 2
          : 1;

      var depth = 0;
      var cur = el;
      while (cur && cur !== rootEl) {
        depth++;
        cur = cur.parentElement;
      }
      candidates.push({ el: el, tier: tier, textLen: t.length, depth: depth, candHasDnl: candHasDnl, normText: t });
    }

    candidates.sort(function(a, b) {
      return (b.tier - a.tier) || (b.depth - a.depth) || (a.textLen - b.textLen);
    });

    var matchedRadios = null;
    for (var cIdx = 0; cIdx < candidates.length; cIdx++) {
      var cand = candidates[cIdx];
      var container = cand.el;
      while (container && container !== rootEl) {
        var containerRadios = Array.prototype.slice.call(container.querySelectorAll('input[type="radio"]'));
        if (
          containerRadios.length === 5 &&
          isValidFiveRadioGroup(containerRadios, container, cand.candHasDnl, specs, null)
        ) {
          var sigIndices = [];
          for (var rIdx = 0; rIdx < containerRadios.length; rIdx++) {
            sigIndices.push(allRadios.indexOf(containerRadios[rIdx]));
          }
          var sig = sigIndices.join(",");
          if (!usedGroupRadioSets[sig]) {
            matchedRadios = containerRadios;
            usedGroupRadioSets[sig] = true;
            break;
          }
        }
        if (containerRadios.length > 5) {
          var prevBranch = cand.el;
          while (prevBranch && prevBranch.parentElement && prevBranch.parentElement !== container) {
            prevBranch = prevBranch.parentElement;
          }
          var sib = prevBranch ? prevBranch.nextElementSibling : null;
          while (sib) {
            var sibText = norm(getCleanElementText(sib));
            if (hasDnlMarker(sibText) || countMatchingSpecs(sibText, specs) > 0) break;
            var sibRadios = Array.prototype.slice.call(sib.querySelectorAll('input[type="radio"]'));
            if (
              sibRadios.length === 5 &&
              isValidFiveRadioGroup(sibRadios, sib, cand.candHasDnl, specs, cand.normText)
            ) {
              var sibSigIndices = [];
              for (var srIdx = 0; srIdx < sibRadios.length; srIdx++) {
                sibSigIndices.push(allRadios.indexOf(sibRadios[srIdx]));
              }
              var sibSig = sibSigIndices.join(",");
              if (!usedGroupRadioSets[sibSig]) {
                matchedRadios = sibRadios;
                usedGroupRadioSets[sibSig] = true;
                break;
              }
            }
            sib = sib.nextElementSibling;
          }
          break;
        }
        container = container.parentElement;
      }
      if (matchedRadios) break;
    }

    if (!matchedRadios || matchedRadios.length !== 5) {
      return null;
    }

    var byVal = {};
    var byValCount = 0;
    for (var j = 0; j < matchedRadios.length; j++) {
      var mr = matchedRadios[j];
      var attrVal = mr.getAttribute("value");
      var rawV = String(attrVal === null || attrVal === undefined ? "" : attrVal).trim();
      if (/^[1-5]$/.test(rawV)) {
        var numV = parseInt(rawV, 10);
        if (!byVal[numV]) {
          byVal[numV] = mr;
          byValCount++;
        }
      }
    }
    var ordered = matchedRadios;
    if (byValCount === 5) {
      ordered = [byVal[1], byVal[2], byVal[3], byVal[4], byVal[5]];
    }

    var globalIndices = [];
    for (var oIdx = 0; oIdx < ordered.length; oIdx++) {
      var gIdx = allRadios.indexOf(ordered[oIdx]);
      if (gIdx < 0) return null;
      globalIndices.push(gIdx);
    }
    results.push({
      key: spec.key,
      labelVi: spec.labelVi,
      radioGlobalIndices: globalIndices
    });
  }

  return results.length === specs.length ? results : null;
`;

function buildCompetencySpecsForDom(classCode?: string): Array<{
  key: keyof CompetencyScores;
  labelVi: string;
  roboticsLabelVi: string;
  keywordsNorm: string[];
}> {
  const isLego = safeIsLegoRoboticsClassCode(classCode);
  if (isLego && safeLegoCompetencyAreaSpecs.length === 7) {
    const fallbackKeywordsByKey: Record<string, string[]> = {
      knowledgeInClass: ["kien thuc tai lop", "da duoc hoc tai lop", "hoc tai lop"],
      skillComputational: ["tu duy may tinh", "tu duy thuat toan", "thao tac lenh"],
      skillProblemSolving: ["giai quyet van de"],
      skillCreativity: ["sang tao"],
      skillComputerUse: ["su dung cong nghe", "su dung may tinh", "cong cu lap trinh"],
      skillCommunication: ["giao tiep"],
      attitudeInClass: ["hoc tap tren lop", "tren lop"],
    };
    return safeLegoCompetencyAreaSpecs.map((s) => {
      const baseSpec = safeCompetencyAreaSpecs.find((b) => b.key === s.key);
      return {
        key: s.key,
        labelVi: s.labelVi,
        roboticsLabelVi: baseSpec?.roboticsLabelVi || s.labelVi,
        keywordsNorm: fallbackKeywordsByKey[s.key] || baseSpec?.keywordsNorm || [],
      };
    });
  }
  return safeCompetencyAreaSpecs.map((s) => ({
    key: s.key,
    labelVi: s.labelVi,
    roboticsLabelVi: s.roboticsLabelVi || "",
    keywordsNorm: s.keywordsNorm,
  }));
}

/**
 * Resolves the 9 (or 7 for LEGO) `[ĐNL]` radio button groups in a Checkpoint modal strictly by
 * Vietnamese competency section labels (`COMPETENCY_AREA_SPECS` / `LEGO_COMPETENCY_AREA_SPECS`),
 * falling back to flat DOM indexing ONLY for pure non-DOM unit mocks without evaluate()
 * (never touching question checkboxes or LT/TH number inputs).
 */
async function resolveCheckpointCompetencyRadioGroups(
  dialogLoc: any,
  classCode?: string
): Promise<{
  method: "LABEL_GROUPED" | "FLAT_45" | "NONE";
  totalRadios: number;
  groups: ResolvedCompetencyRadioGroup[];
  evalError?: string;
}> {
  const targetSpecs = buildCompetencySpecsForDom(classCode);
  const expectedCount = targetSpecs.length;
  const minTotalRadios = expectedCount * 5;
  if (expectedCount === 0) {
    return { method: "NONE", totalRadios: 0, groups: [] };
  }

  const radios = dialogLoc.locator('input[type="radio"]');
  const totalRadios =
    typeof (radios as any).count === "function"
      ? await (radios as any).count().catch(() => 0)
      : 0;

  if (totalRadios < minTotalRadios) {
    return { method: "NONE", totalRadios, groups: [] };
  }

  let labelMapped: ResolvedCompetencyRadioGroup[] | null = null;
  let evalError = "";
  const hasDomEvaluate = typeof (dialogLoc as any).evaluate === "function";
  if (hasDomEvaluate && targetSpecs.length === expectedCount) {
    try {
      labelMapped = await (dialogLoc as any).evaluate(
        (rootEl: HTMLElement, payload: { script: string; specs: typeof targetSpecs }) =>
          new Function("rootEl", "specs", payload.script)(rootEl, payload.specs),
        { script: RESOLVE_CP_RADIOS_BROWSER_SCRIPT, specs: targetSpecs }
      );
    } catch (err) {
      evalError = err instanceof Error ? err.message : String(err);
      labelMapped = null;
    }
  }

  if (Array.isArray(labelMapped) && labelMapped.length === expectedCount) {
    return {
      method: "LABEL_GROUPED",
      totalRadios,
      groups: labelMapped as ResolvedCompetencyRadioGroup[],
    };
  }

  // Fallback FLAT ONLY for pure non-DOM unit mocks without evaluate()
  if (!hasDomEvaluate && totalRadios === minTotalRadios && targetSpecs.length === expectedCount) {
    return {
      method: "FLAT_45",
      totalRadios,
      groups: targetSpecs.map((s, idx) => ({
        key: s.key,
        labelVi: s.labelVi,
        radioGlobalIndices: [idx * 5, idx * 5 + 1, idx * 5 + 2, idx * 5 + 3, idx * 5 + 4],
      })),
    };
  }

  return { method: "NONE", totalRadios, groups: [], ...(evalError ? { evalError } : {}) };
}

async function applyCheckpointCompetencyRadios(
  dialogLoc: any,
  desiredScores: CompetencyScores,
  classCode?: string
): Promise<{ appliedCount: number; clickedCount: number }> {
  const expectedCount = buildCompetencySpecsForDom(classCode).length || 9;
  const resolved = await resolveCheckpointCompetencyRadioGroups(dialogLoc, classCode);
  if (resolved.method === "NONE" || resolved.groups.length !== expectedCount) {
    const evalDetail = resolved.evalError ? ` (evalError: ${resolved.evalError})` : "";
    throw new Error(
      `CHECKPOINT_COMPETENCY_DOM_MISMATCH: Modal Checkpoint có ${resolved.totalRadios} radio nhưng không định vị an toàn được đủ ${expectedCount} nhóm [ĐNL] để tích tự động (tuyệt đối không chạm các ô điểm/câu hỏi khác).${evalDetail}`
    );
  }

  const radios = dialogLoc.locator('input[type="radio"]');
  let clickedCount = 0;

  for (const group of resolved.groups) {
    const rating = safeClampCompetencyRating(desiredScores[group.key], 4);
    const targetIdx = group.radioGlobalIndices[rating - 1];
    const targetRadio = radios.nth(targetIdx);
    const alreadyChecked = await targetRadio.isChecked().catch(() => false);
    if (!alreadyChecked) {
      await targetRadio.scrollIntoViewIfNeeded().catch(() => {});
      await targetRadio.click({ force: true });
      clickedCount++;
    }
  }

  return { appliedCount: expectedCount, clickedCount };
}

async function verifyCheckpointCompetencyRadios(
  dialogLoc: any,
  desiredScores: CompetencyScores,
  classCode?: string
): Promise<{ matched: boolean; mismatches: string[] }> {
  const expectedCount = buildCompetencySpecsForDom(classCode).length || 9;
  const resolved = await resolveCheckpointCompetencyRadioGroups(dialogLoc, classCode);
  if (resolved.method === "NONE" || resolved.groups.length !== expectedCount) {
    return {
      matched: false,
      mismatches: [
        `Không đọc lại được đủ ${expectedCount} nhóm radio [ĐNL] khi xác minh Read-after-Write.`,
      ],
    };
  }

  const radios = dialogLoc.locator('input[type="radio"]');
  const mismatches: string[] = [];

  for (const group of resolved.groups) {
    const expectedRating = safeClampCompetencyRating(desiredScores[group.key], 4);
    let actualRating: number | null = null;
    for (let optIdx = 0; optIdx < 5; optIdx++) {
      const checked = await radios
        .nth(group.radioGlobalIndices[optIdx])
        .isChecked()
        .catch(() => false);
      if (checked) {
        actualRating = optIdx + 1;
        break;
      }
    }
    if (actualRating !== expectedRating) {
      mismatches.push(
        `${group.labelVi}: kỳ vọng=${expectedRating}, đọc lại=${actualRating ?? "chưa chọn"}`
      );
    }
  }

  return { matched: mismatches.length === 0, mismatches };
}

interface PlaywrightCheckpointModalControlsInfo {
  practiceInputGlobalIndex: number | null;
  practiceInputCount: number;
  practiceCurrentValue: string;
  theoryCheckboxGlobalIndices: number[];
  theoryCheckboxStates: boolean[];
}

async function inspectPlaywrightCheckpointModalControls(
  dialogLoc: any,
  expectedCheckboxCount: number = safeDefaultCpQuestionCountSc
): Promise<PlaywrightCheckpointModalControlsInfo> {
  const empty: PlaywrightCheckpointModalControlsInfo = {
    practiceInputGlobalIndex: null,
    practiceInputCount: 0,
    practiceCurrentValue: "",
    theoryCheckboxGlobalIndices: [],
    theoryCheckboxStates: [],
  };
  if (!dialogLoc || typeof dialogLoc.evaluate !== "function") return empty;
  try {
    const inspected = await dialogLoc.evaluate(
      (rootEl: HTMLElement, expectedCount: number) => {
        const allNums = Array.from(
          rootEl.querySelectorAll('input[type="number"]')
        ) as HTMLInputElement[];
        const matchedPracticeIndices: number[] = [];
        for (let i = 0; i < allNums.length; i++) {
          const inp = allNums[i];
          if (inp.disabled) continue;
          let labelText = "";
          try {
            if (inp.labels && inp.labels.length > 0) {
              labelText = Array.from(inp.labels)
                .map((l) => l.textContent || "")
                .join(" ");
            }
            if (!labelText.trim()) {
              let cur: HTMLElement | null = inp.parentElement;
              for (let depth = 0; depth < 3 && cur; depth++) {
                if (cur.querySelectorAll('input[type="number"]').length === 1) {
                  const txt = (cur.textContent || "").trim();
                  if (txt && txt.length <= 160) {
                    labelText = txt;
                    break;
                  }
                }
                cur = cur.parentElement;
              }
            }
          } catch {}
          const attrStr = `${inp.id || ""} ${inp.name || ""} ${inp.getAttribute("aria-label") || ""} ${inp.getAttribute("placeholder") || ""}`;
          const isTheory =
            /(?:^|[-_\s])(?:lt|theory)(?:$|[-_\s])|checkpoint.?score|theory.?score|lý\s*thuyết|trắc\s*nghiệm/i.test(
              `${attrStr} ${labelText}`
            );
          const isPractice =
            !isTheory &&
            /(?:^|[-_\s])(?:th|practice)(?:$|[-_\s])|practice.?score|thực\s*hành/i.test(
              `${attrStr} ${labelText}`
            );
          if (isPractice) matchedPracticeIndices.push(i);
        }

        const allCheckboxes = Array.from(
          rootEl.querySelectorAll('input[type="checkbox"]')
        ) as HTMLInputElement[];
        const questionCheckboxes: Array<{ idx: number; checked: boolean }> = [];
        for (let i = 0; i < allCheckboxes.length; i++) {
          const cb = allCheckboxes[i];
          if (cb.disabled) continue;
          const roleAttr = String(cb.getAttribute("role") || "").toLowerCase();
          const ariaLabel = String(cb.getAttribute("aria-label") || "").toLowerCase();
          if (roleAttr === "switch" || /manual mode|switch/i.test(ariaLabel)) continue;
          const parentSwitch = cb.closest(".MuiSwitch-root");
          if (parentSwitch) continue;
          questionCheckboxes.push({ idx: i, checked: Boolean(cb.checked) });
        }

        const selectedCbs =
          questionCheckboxes.length === expectedCount
            ? questionCheckboxes
            : questionCheckboxes.filter(({ idx }) => {
                const cb = allCheckboxes[idx];
                const wrapTxt = String(cb.closest("label, div")?.textContent || "").trim();
                return /^\s*\d+\s*\./.test(wrapTxt) || /câu\s*\d+/i.test(wrapTxt);
              });

        const finalCbs = selectedCbs.length > 0 ? selectedCbs : questionCheckboxes;
        return {
          practiceInputGlobalIndex:
            matchedPracticeIndices.length === 1 ? matchedPracticeIndices[0] : null,
          practiceInputCount: matchedPracticeIndices.length,
          practiceCurrentValue:
            matchedPracticeIndices.length === 1
              ? String(allNums[matchedPracticeIndices[0]].value ?? "")
              : "",
          theoryCheckboxGlobalIndices: finalCbs.map((x) => x.idx),
          theoryCheckboxStates: finalCbs.map((x) => x.checked),
        };
      },
      expectedCheckboxCount
    );
    return inspected || empty;
  } catch {
    return empty;
  }
}

async function applyCheckpointRequiredSingleOptionSurveyRadios(
  dialogLoc: any
): Promise<number> {
  if (!dialogLoc || typeof dialogLoc.evaluate !== "function") return 0;
  try {
    const targetIndices: number[] = await dialogLoc.evaluate((root: HTMLElement) => {
      const radios = Array.from(root.querySelectorAll('input[type="radio"]')) as HTMLInputElement[];
      if (radios.length === 0) return [];
      const indicesToClick: number[] = [];
      for (let idx = 0; idx < radios.length; idx++) {
        const el = radios[idx];
        if (el.checked || el.disabled) continue;
        // Live MindX LMS MUI K_/G_ renders <input type="radio"> WITHOUT name or value="0" (so el.value === "on"),
        // nested 5-6 levels under div.container > (div.name "KHẢO SÁT..." + div.inputContainer > div > label > span > input).
        // Walk upward up to 8 ancestors; stop immediately if an ancestor holds > 1 radio (proving it's a multi-option group!).
        let anc: HTMLElement | null = el.parentElement;
        let matched = false;
        for (let depth = 0; depth < 8 && anc && anc !== root; depth++) {
          const radiosInAnc = anc.querySelectorAll('input[type="radio"]').length;
          if (radiosInAnc > 1) break;
          const ctxText = String(anc.textContent || "")
            .normalize("NFD")
            .replace(/[\u0300-\u036f]/g, "")
            .replace(/đ/g, "d")
            .replace(/Đ/g, "D")
            .toLowerCase()
            .replace(/\s+/g, " ")
            .trim();
          const hasSurveyLabel =
            /khao\s*sat.*(?:chat\s*luong\s*dich\s*vu|phu\s*huynh)|danh\s*cho\s*phu\s*huynh/i.test(
              ctxText
            );
          const hasDnlMarker = /\[?(?:rob-)?dnl\d*\]?/i.test(ctxText);
          if (hasSurveyLabel && !hasDnlMarker) {
            matched = true;
            break;
          }
          anc = anc.parentElement;
        }
        if (matched) {
          indicesToClick.push(idx);
        }
      }
      return indicesToClick;
    });

    if (!Array.isArray(targetIndices) || targetIndices.length === 0) return 0;
    const allRadios = dialogLoc.locator('input[type="radio"]');
    let clicked = 0;
    for (const rIdx of targetIndices) {
      const rLoc = allRadios.nth(rIdx);
      const isCheckedNow = await rLoc.isChecked().catch(() => false);
      if (!isCheckedNow) {
        await rLoc.scrollIntoViewIfNeeded().catch(() => {});
        await rLoc.click({ force: true });
        clicked++;
      }
    }
    return clicked;
  } catch {
    return 0;
  }
}

async function applyCheckpointLtThInModal(
  dialogLoc: any,
  plan: { practiceScore: number; theoryScore: number; theoryQuestionResults: boolean[] }
): Promise<void> {
  const inspected = await inspectPlaywrightCheckpointModalControls(
    dialogLoc,
    plan.theoryQuestionResults.length
  );
  if (inspected.practiceInputCount !== 1 || inspected.practiceInputGlobalIndex === null) {
    throw new Error(
      `CHECKPOINT_SCORE_DOM_MISMATCH: Không định vị duy nhất ô nhập 'Điểm thực hành' trong modal Checkpoint (tìm thấy ${inspected.practiceInputCount} ô).`
    );
  }
  if (inspected.theoryCheckboxGlobalIndices.length !== plan.theoryQuestionResults.length) {
    throw new Error(
      `CHECKPOINT_SCORE_DOM_MISMATCH: Modal Checkpoint có ${inspected.theoryCheckboxGlobalIndices.length} checkbox câu hỏi Lý thuyết, không khớp kỳ vọng ${plan.theoryQuestionResults.length} câu.`
    );
  }

  const practiceInput = dialogLoc
    .locator('input[type="number"]')
    .nth(inspected.practiceInputGlobalIndex);
  await practiceInput.scrollIntoViewIfNeeded().catch(() => {});
  if (typeof practiceInput.fill === "function") {
    await practiceInput.fill(String(plan.practiceScore));
  } else {
    await practiceInput.evaluate((el: HTMLInputElement, val: string) => {
      el.value = val;
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
    }, String(plan.practiceScore));
  }

  const checkboxes = dialogLoc.locator('input[type="checkbox"]');
  for (let i = 0; i < plan.theoryQuestionResults.length; i++) {
    const targetIdx = inspected.theoryCheckboxGlobalIndices[i];
    const desired = Boolean(plan.theoryQuestionResults[i]);
    const cbLoc = checkboxes.nth(targetIdx);
    const currentChecked = await cbLoc.isChecked().catch(() => false);
    if (currentChecked !== desired) {
      await cbLoc.scrollIntoViewIfNeeded().catch(() => {});
      await cbLoc.click({ force: true });
    }
  }
}

async function verifyCheckpointLtThInModal(
  dialogLoc: any,
  plan: { practiceScore: number; theoryScore: number; theoryQuestionResults: boolean[] }
): Promise<{ matched: boolean; mismatches: string[] }> {
  const mismatches: string[] = [];
  const inspected = await inspectPlaywrightCheckpointModalControls(
    dialogLoc,
    plan.theoryQuestionResults.length
  );
  if (
    inspected.practiceInputCount === 1 &&
    inspected.practiceInputGlobalIndex !== null &&
    inspected.theoryCheckboxGlobalIndices.length === plan.theoryQuestionResults.length
  ) {
    const actualTh = safeNormalizeCheckpointAutoScaleTo5(inspected.practiceCurrentValue);
    if (actualTh === null || Math.abs(actualTh - plan.practiceScore) > 0.011) {
      mismatches.push(
        `Điểm Thực hành đọc lại trên DOM (${inspected.practiceCurrentValue || "trống"}) != ${plan.practiceScore}`
      );
    }
    const checkboxes = dialogLoc.locator('input[type="checkbox"]');
    const actualStates: boolean[] = [];
    for (let i = 0; i < plan.theoryQuestionResults.length; i++) {
      const checked = await checkboxes
        .nth(inspected.theoryCheckboxGlobalIndices[i])
        .isChecked()
        .catch(() => false);
      actualStates.push(checked);
      if (checked !== plan.theoryQuestionResults[i]) {
        mismatches.push(
          `Câu hỏi Lý thuyết #${i + 1}: đọc lại=${checked}, kỳ vọng=${plan.theoryQuestionResults[i]}`
        );
      }
    }
    const sumLt = safeComputeTheoryScoreFromQuestionsSc(actualStates);
    if (sumLt === null || Math.abs(sumLt - plan.theoryScore) > 0.011) {
      mismatches.push(`Tổng điểm Lý thuyết đọc lại (${sumLt ?? "lỗi"}) != ${plan.theoryScore}`);
    }
    return { matched: mismatches.length === 0, mismatches };
  }

  // Fallback for view-mode table text ("Điểm thực hành: X" / "Điểm trắc nghiệm: Y")
  const rawText = String(await dialogLoc.innerText().catch(() => ""));
  const thMatch = rawText.match(/Điểm\s*thực\s*hành\s*:\s*(\d+(?:[.,]\d+)?)/i);
  const ltMatch = rawText.match(/Điểm\s*(?:trắc\s*nghiệm|lý\s*thuyết)\s*:\s*(\d+(?:[.,]\d+)?)/i);
  const parsedTh = thMatch ? safeNormalizeCheckpointAutoScaleTo5(thMatch[1]) : null;
  const parsedLt = ltMatch ? safeNormalizeCheckpointAutoScaleTo5(ltMatch[1]) : null;
  if (parsedTh === null || Math.abs(parsedTh - plan.practiceScore) > 0.011) {
    mismatches.push(`Điểm Thực hành hiển thị (${parsedTh ?? "không tìm thấy"}) != ${plan.practiceScore}`);
  }
  if (parsedLt === null || Math.abs(parsedLt - plan.theoryScore) > 0.011) {
    mismatches.push(`Điểm Lý thuyết hiển thị (${parsedLt ?? "không tìm thấy"}) != ${plan.theoryScore}`);
  }
  return { matched: mismatches.length === 0, mismatches };
}

export class CommentSaver {
  /**
   * Pushes approved comments to LMS and performs Read-after-Write Verification.
   * Can save a single student (dry run test) or the whole class batch.
   */
  public static async saveComments(
    options: SaveCommentOptions
  ): Promise<SaveCommentsBatchResult> {
    const classId = (options.classId || "").trim().toUpperCase();
    const classCode = (options.classCode || "").trim().toUpperCase();
    const sessionId = (options.sessionId || "").trim();
    const jobId = `save_comment_${classCode}_${sessionId}_${Date.now()}`;

    // [Audit v3.9.35 I17] Distinguish omitted studentId/studentIds (valid batch)
    // from explicitly passed blank/null/whitespace/empty values -> fail closed with 0 writes.
    const hasExplicitStudentId =
      Object.prototype.hasOwnProperty.call(options, "studentId") &&
      options.studentId !== undefined;
    let studentId: string | undefined;
    if (hasExplicitStudentId) {
      if (typeof options.studentId !== "string" || options.studentId.trim().length === 0) {
        const invalidStudentIdMsg =
          "Mã học viên (studentId) được truyền nhưng rỗng/không hợp lệ — đã chặn để tránh tự động mở rộng sang gửi cả buổi.";
        jobLogRepo.add({
          jobId,
          jobType: "SAVE_COMMENTS",
          classId,
          sessionId,
          level: "ERROR",
          message: invalidStudentIdMsg,
        });
        throw new Error(invalidStudentIdMsg);
      }
      studentId = options.studentId.trim();
    }

    const hasExplicitStudentIds =
      Object.prototype.hasOwnProperty.call(options, "studentIds") &&
      options.studentIds !== undefined;
    let normalizedStudentIds: string[] | undefined;
    if (hasExplicitStudentIds) {
      if (
        !Array.isArray(options.studentIds) ||
        options.studentIds.length === 0 ||
        options.studentIds.some(
          (id: unknown) => typeof id !== "string" || id.trim().length === 0
        )
      ) {
        const invalidStudentIdsMsg =
          "Danh sách mã học viên (studentIds) được truyền nhưng rỗng/không hợp lệ — đã chặn để tránh tự động mở rộng sang gửi cả buổi.";
        jobLogRepo.add({
          jobId,
          jobType: "SAVE_COMMENTS",
          classId,
          sessionId,
          level: "ERROR",
          message: invalidStudentIdsMsg,
        });
        throw new Error(invalidStudentIdsMsg);
      }
      normalizedStudentIds = Array.from(
        new Set(options.studentIds.map((id) => id.trim()))
      );
    }

    // Strict Guardrail 1: classId and classCode must be identical and non-empty
    if (!classId || !classCode || classId !== classCode) {
      const mismatchClassMsg = `Mã định danh lớp (classId='${classId}') không đồng nhất với mã lớp mở LMS (classCode='${classCode}')! Đã chặn thao tác để tránh ghi nhầm lớp.`;
      jobLogRepo.add({
        jobId,
        jobType: "SAVE_COMMENTS",
        classId,
        sessionId,
        level: "ERROR",
        message: mismatchClassMsg,
      });
      throw new Error(mismatchClassMsg);
    }

    // Strict Guardrail 2: sessionId must belong strictly to this exact classId (no prefix collision like CLASS_A vs CLASS_A1)
    const escapedClassId = classId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const exactSessionRegex = new RegExp(`^${escapedClassId}_SESS_(\\d+)$`, "i");
    const sessionMatch = sessionId.match(exactSessionRegex);
    if (!sessionMatch) {
      const mismatchMsg = `Mã buổi học (${sessionId}) không thuộc đúng lớp ${classCode} (Yêu cầu định dạng ${classId}_SESS_XX)! Đã chặn thao tác để tránh ghi nhầm buổi học.`;
      jobLogRepo.add({
        jobId,
        jobType: "SAVE_COMMENTS",
        classId,
        sessionId,
        level: "ERROR",
        message: mismatchMsg,
      });
      throw new Error(mismatchMsg);
    }

    const parsedSessionNumEarly = parseInt(sessionMatch[1], 10);
    if (parsedSessionNumEarly === 14) {
      const s14BlockMsg = `Buổi 14 (${sessionId}) là buổi Tổng kết cuối khóa (gồm Điểm Năng lực, Điểm Demo và Thư từ MindX 3 phần), không sử dụng luồng nhận xét buổi học thường kỳ. Vui lòng thực hiện tại Màn hình 3 — Sản phẩm cuối khóa (Tab SPCK — Buổi 14).`;
      jobLogRepo.add({
        jobId,
        jobType: "SAVE_COMMENTS",
        classId,
        sessionId,
        level: "ERROR",
        message: s14BlockMsg,
      });
      throw new Error(s14BlockMsg);
    }

    // Fail-closed guard: block pushing unverified PENDING_VERIFICATION syllabus content to LMS Summary/Homework
    if (
      Boolean(options.topic?.trim()) ||
      (Array.isArray(options.keyKnowledge) && options.keyKnowledge.some((k) => String(k || "").trim().length > 0)) ||
      Boolean(options.homeworkBrief?.trim())
    ) {
      const { syllabusList: strictSyllabusListSc, classOverrides: strictOverridesSc } =
        getStrictSyllabusConfigForOutgoingMetaSc();
      const leakCheckSc = safeDetectUnverifiedSyllabusLeakSc({
        classCode,
        sessionNumber: parsedSessionNumEarly,
        topic: options.topic,
        keyKnowledge: options.keyKnowledge,
        homeworkBrief: options.homeworkBrief,
        syllabusList: strictSyllabusListSc,
        classOverrides: strictOverridesSc,
      });
      if (leakCheckSc.blocked) {
        const blockMsg =
          leakCheckSc.reason ||
          "[UNVERIFIED_SYLLABUS_CONTENT_BLOCKED] Đã chặn ghi nội dung giáo trình chưa xác minh lên LMS.";
        jobLogRepo.add({
          jobId,
          jobType: "SAVE_COMMENTS",
          classId,
          sessionId,
          level: "ERROR",
          message: blockMsg,
        });
        const err = new Error(blockMsg) as Error & { errorCode?: string };
        err.errorCode = "UNVERIFIED_SYLLABUS_CONTENT_BLOCKED";
        throw err;
      }
    }

    jobLogRepo.add({
      jobId,
      jobType: "SAVE_COMMENTS",
      classId,
      sessionId,
      level: "INFO",
      message: `Bắt đầu lưu nhận xét cho lớp ${classCode} (Buổi: ${sessionId})...`,
    });

    // 1. Fetch records to save from SQLite
    let candidateFeedbacks: SessionFeedbackRecord[] = [];
    const explicitTargetIds: string[] = studentId
      ? [studentId]
      : normalizedStudentIds
        ? [...normalizedStudentIds]
        : [];
    const hasExplicitTargetStudents = explicitTargetIds.length > 0;
    const missingOrUnactionableResults: SaveCommentItemResult[] = [];

    if (hasExplicitTargetStudents) {
      for (const sid of explicitTargetIds) {
        const fb = sessionFeedbackRepo.findOne(classId, sessionId, sid);
        const stu =
          typeof studentRepo.findOne === "function"
            ? studentRepo.findOne(sid, classId)
            : undefined;
        const displayName = stu?.fullName || sid;
        if (!fb) {
          missingOrUnactionableResults.push({
            studentId: sid,
            fullName: displayName,
            success: false,
            verified: false,
            error: !stu
              ? `Học viên '${sid}' không tồn tại trong lớp ${classCode} hoặc chưa có bản ghi nhận xét tại buổi ${sessionId}.`
              : `Không tìm thấy bản ghi nhận xét của học viên '${displayName}' (${sid}) tại buổi ${sessionId}.`,
          });
          continue;
        }
        const isActionable =
          fb.status === "APPROVED" ||
          fb.status === "VERIFIED" ||
          ((fb.status === "FAILED" || fb.status === "SAVING") && Boolean(fb.contentHash));
        if (!isActionable) {
          missingOrUnactionableResults.push({
            studentId: sid,
            fullName: displayName,
            success: false,
            verified: false,
            error: `Nhận xét của học viên '${displayName}' (${sid}) đang ở trạng thái '${fb.status}' (chưa được duyệt hoặc thiếu mã băm hợp lệ) nên không thể lưu lên LMS.`,
          });
          continue;
        }
        candidateFeedbacks.push(fb);
      }
    } else {
      candidateFeedbacks = sessionFeedbackRepo.findBySession(classId, sessionId);
    }

    // Process APPROVED or VERIFIED records, or FAILED/SAVING records for retry (hash integrity will be checked next)
    const rawValidRecords = candidateFeedbacks.filter(
      (r) =>
        r.status === "APPROVED" ||
        r.status === "VERIFIED" ||
        ((r.status === "FAILED" || r.status === "SAVING") && r.contentHash)
    );

    const parsedSessionNum = parseInt(sessionMatch[1], 10);
    const stageForSkipCheck = safeResolveCheckpointStageSc(classCode, parsedSessionNum, {
      syllabusList: getSafeSyllabusListSc(),
    });
    let skippedVerifiedCount = 0;
    const validRecords = rawValidRecords.filter((r) => {
      if (hasExplicitTargetStudents) return true;
      if (r.status !== "VERIFIED") return true;
      if (!verifyContentIntegrity(r.finalText || "", r.contentHash)) return true;
      const cpParsed = safeParseCheckpointDataJson(r.checkpointDataJson);
      const cpSnapshotDrift = Boolean(
        cpParsed?.approvedSnapshotHash &&
          !safeVerifyCheckpointHashSc(
            r.checkpointDataJson,
            cpParsed.approvedSnapshotHash,
            cpParsed.isLego ? "LEGO" : classCode
          )
      );
      if (cpSnapshotDrift) return true;
      if (stageForSkipCheck.isCheckpoint || Boolean(cpParsed?.competencyScores)) {
        if (!safeHasMatchingCheckpointLmsCompetency(cpParsed, classCode)) {
          return true;
        }
      }
      skippedVerifiedCount++;
      return false;
    });

    if (skippedVerifiedCount > 0) {
      jobLogRepo.add({
        jobId,
        jobType: "SAVE_COMMENTS",
        classId,
        sessionId,
        level: "INFO",
        message: `Đã bỏ qua ${skippedVerifiedCount} học viên đã ở trạng thái VERIFIED hợp lệ (không cần đẩy lại lên LMS).`,
      });
    }

    if (validRecords.length === 0) {
      if (missingOrUnactionableResults.length > 0) {
        for (const miss of missingOrUnactionableResults) {
          jobLogRepo.add({
            jobId,
            jobType: "SAVE_COMMENTS",
            classId,
            sessionId,
            studentId: miss.studentId,
            level: "WARN",
            message: miss.error || `Không thể lưu nhận xét cho học viên '${miss.studentId}'.`,
          });
        }
      } else if (skippedVerifiedCount === 0) {
        jobLogRepo.add({
          jobId,
          jobType: "SAVE_COMMENTS",
          classId,
          sessionId,
          level: "WARN",
          message: "Không tìm thấy nhận xét nào ở trạng thái ĐÃ DUYỆT (APPROVED) để lưu lên LMS.",
        });
      }
      return {
        classCode,
        sessionId,
        totalCandidates: hasExplicitTargetStudents
          ? explicitTargetIds.length
          : candidateFeedbacks.length,
        savedCount: 0,
        verifiedCount: 0,
        failedCount: missingOrUnactionableResults.length,
        skippedVerifiedCount,
        results: missingOrUnactionableResults,
      };
    }

    // Pure-Node LMS GraphQL Write API first (Buổi 1..13) with strict CAS/Read-after-Write & safe Playwright fallback
    let fellBackFromLmsApiWrite = false;
    if (safeIsLmsApiWriteEnabledSc(options) && safeUploadSessionCommentsViaApi) {
      try {
        if (normalizedStudentIds && !studentId) {
          const aggResults: SaveCommentItemResult[] = [];
          let aggSaved = 0;
          let aggVerified = 0;
          let aggFailed = 0;
          let aggSkipped = 0;
          let aggMetaFailed = false;
          let aggMetaSummaryVerified: boolean | undefined;
          let aggMetaHomeworkVerified: boolean | undefined;
          let aggMetaError: string | undefined;
          const validIdsToProcess = validRecords.map((r) => r.studentId);
          for (let idx = 0; idx < validIdsToProcess.length; idx++) {
            const sid = validIdsToProcess[idx];
            const singleRes = await safeUploadSessionCommentsViaApi({
              ...options,
              studentId: sid,
              ...(idx > 0
                ? {
                    topic: undefined,
                    keyKnowledge: undefined,
                    homeworkBrief: undefined,
                    syncSlotMeta: false,
                  }
                : {}),
            });
            aggSaved += Number(singleRes.savedCount || 0);
            aggVerified += Number(singleRes.verifiedCount || 0);
            aggFailed += Number(singleRes.failedCount || 0);
            aggSkipped += Number(singleRes.skippedVerifiedCount || 0);
            if (singleRes.metaFailed) {
              aggMetaFailed = true;
              if (!aggMetaError && singleRes.metaError) aggMetaError = singleRes.metaError;
            }
            if (singleRes.metaSummaryVerified !== undefined) {
              aggMetaSummaryVerified = singleRes.metaSummaryVerified;
            }
            if (singleRes.metaHomeworkVerified !== undefined) {
              aggMetaHomeworkVerified = singleRes.metaHomeworkVerified;
            }
            if (Array.isArray(singleRes.results)) {
              aggResults.push(...singleRes.results);
            }
          }
          if (missingOrUnactionableResults.length > 0) {
            aggResults.push(...missingOrUnactionableResults);
            aggFailed += missingOrUnactionableResults.length;
          }
          const aggConflicts = aggResults
            .map((r) => r.checkpointScoreConflict)
            .filter((c): c is CheckpointScoreConflictDetail => Boolean(c));
          return {
            classCode,
            sessionId,
            totalCandidates: explicitTargetIds.length,
            savedCount: aggSaved,
            verifiedCount: aggVerified,
            failedCount: aggFailed,
            skippedVerifiedCount: aggSkipped,
            ...(aggConflicts.length > 0 ? { checkpointScoreConflicts: aggConflicts } : {}),
            ...(aggMetaFailed ||
            aggMetaSummaryVerified !== undefined ||
            aggMetaHomeworkVerified !== undefined
              ? {
                  metaFailed: aggMetaFailed,
                  metaSummaryVerified: aggMetaSummaryVerified,
                  metaHomeworkVerified: aggMetaHomeworkVerified,
                  ...(aggMetaError ? { metaError: aggMetaError } : {}),
                }
              : {}),
            results: aggResults,
          };
        }
        return await safeUploadSessionCommentsViaApi({
          ...options,
          ...(studentId !== undefined ? { studentId } : {}),
        });
      } catch (apiErr) {
        if (!safeIsRecoverableLmsApiWriteErrorSc(apiErr)) {
          const strictMsg = apiErr instanceof Error ? apiErr.message : String(apiErr);
          jobLogRepo.add({
            jobId,
            jobType: "SAVE_COMMENTS",
            classId,
            sessionId,
            level: "ERROR",
            message: `[LMS API Write Error] ${strictMsg}`,
          });
          throw apiErr;
        }
        fellBackFromLmsApiWrite = true;
        jobLogRepo.add({
          jobId,
          jobType: "SAVE_COMMENTS",
          classId,
          sessionId,
          level: "WARN",
          message: `[LMS API Write -> Fallback Playwright] ${
            apiErr instanceof Error ? apiErr.message : String(apiErr)
          }`,
        });
      }
    }

    // Helper to fetch the freshest feedback record from DB (supports both findOne and findBySession mocks)
    const getLatestFeedbackRecord = (targetStudentId: string): SessionFeedbackRecord | undefined => {
      if (typeof sessionFeedbackRepo.findOne === "function") {
        return sessionFeedbackRepo.findOne(classId, sessionId, targetStudentId);
      }
      if (typeof sessionFeedbackRepo.findBySession === "function") {
        const allInSess = sessionFeedbackRepo.findBySession(classId, sessionId) || [];
        return allInSess.find((r) => r.studentId === targetStudentId);
      }
      return undefined;
    };

    const browserManager = BrowserManager.getInstance();
    const page = await browserManager.getPage();
    const interceptor = createNetworkInterceptor(page);

    const results: SaveCommentItemResult[] = [];

    const toIdentityLookupSlug = (rawName: string): string =>
      String(rawName || "")
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "")
        .replace(/đ/g, "d")
        .replace(/Đ/g, "D")
        .toUpperCase()
        .replace(/[^A-Z0-9]+/g, "_")
        .replace(/^_+|_+$/g, "");

    let initialKnownLmsClassId: string | null = String(options.lmsClassIdOverride || "").trim() || null;
    if (!initialKnownLmsClassId) {
      try {
        const lookup = safeResolveKnownLmsClassIdSc(classCode);
        const candidate = String(lookup?.lmsClassId || "").trim();
        if (candidate && candidate.toUpperCase() !== classCode) {
          initialKnownLmsClassId = candidate;
        }
      } catch {
        initialKnownLmsClassId = null;
      }
    }

    const targetSlotMatchForIdentity = sessionId.match(/(\d+)(?!.*\d)/);
    const targetSlotNumberForIdentity = targetSlotMatchForIdentity
      ? parseInt(targetSlotMatchForIdentity[1], 10)
      : 1;

    const isSameLmsIdValue = (a: string, b: string): boolean => {
      const ca = String(a || "").trim();
      const cb = String(b || "").trim();
      if (!ca || !cb) return false;
      if (ca === cb) return true;
      return isHexObjectId24(ca) && isHexObjectId24(cb) && ca.toLowerCase() === cb.toLowerCase();
    };

    const createFreshCapturedIdentity = (seedClassId: string | null): CapturedLmsClassIdentity => ({
      lmsClassId: seedClassId,
      slotIdsByNumber: new Map<number, string>(),
      studentIdsByLocalId: new Map<string, string>(),
      attendanceIdsBySlotAndLocalId: new Map<string, string>(),
      latestClassPayload: null,
      courseAreaMetaMap: new Map<string, { id: string; name: string; type: string }>(),
      receivedAnyClassPayloadResponse: false,
      stickyCheckpointDriftBySlotAndStudent: new Map<string, string>(),
      stickyNullSlotsLatched: false,
      stickyNullAttendanceSlots: new Set<number>(),
    });

    let capturedIdentity = createFreshCapturedIdentity(initialKnownLmsClassId);
    if (capturedLmsClassIdentityByPage && page && typeof page === "object") {
      let pageMap = capturedLmsClassIdentityByPage.get(page);
      if (!pageMap) {
        pageMap = new Map<string, CapturedLmsClassIdentity>();
        capturedLmsClassIdentityByPage.set(page, pageMap);
      }
      const existingCached = pageMap.get(classCode);
      if (
        existingCached &&
        (!initialKnownLmsClassId ||
          !existingCached.lmsClassId ||
          existingCached.lmsClassId.toLowerCase() === initialKnownLmsClassId.toLowerCase())
      ) {
        capturedIdentity = existingCached;
        // [Round 2 P1 #2 v3.9.40] Reset stale payload snapshots at the start of every saveComments
        // run on the reused singleton Playwright Page so prior-run roster/slots NEVER bypass fresh
        // L09/L10 live guards, while retaining resolved IDs and sticky drift/null latches.
        capturedIdentity.latestClassPayload = null;
        capturedIdentity.courseAreaMetaMap = new Map();
        capturedIdentity.receivedAnyClassPayloadResponse = false;
        if (!capturedIdentity.stickyCheckpointDriftBySlotAndStudent) {
          capturedIdentity.stickyCheckpointDriftBySlotAndStudent = new Map<string, string>();
        }
        if (typeof capturedIdentity.stickyNullSlotsLatched !== "boolean") {
          capturedIdentity.stickyNullSlotsLatched = false;
        }
        if (!capturedIdentity.stickyNullAttendanceSlots) {
          capturedIdentity.stickyNullAttendanceSlots = new Set<number>();
        }
        if (initialKnownLmsClassId && !capturedIdentity.lmsClassId) {
          capturedIdentity.lmsClassId = initialKnownLmsClassId;
        }
      } else {
        pageMap.set(classCode, capturedIdentity);
      }
    }

    let receivedAnyClassPayloadResponse = false;
    let receivedFreshRosterThisRun = false;
    const observedClassPayloadsThisRun: Array<{
      payload: Record<string, any>;
      courseAreaMetaMap: Map<string, PlaywrightCourseAreaMeta>;
    }> = [];

    const ingestClassPayloadIntoIdentity = (clsPayload: any) => {
      if (!isPlainJsonObject(clsPayload)) return;
      const payloadCode = String(
        clsPayload.name || clsPayload.code || clsPayload.classCode || ""
      )
        .trim()
        .toUpperCase();
      const payloadClassId = String(clsPayload.id || clsPayload._id || "").trim();
      if (payloadCode) {
        if (payloadCode !== classCode && payloadCode !== classId) {
          return;
        }
      } else if (
        !payloadClassId ||
        !capturedIdentity.lmsClassId ||
        payloadClassId.toLowerCase() !== capturedIdentity.lmsClassId.toLowerCase()
      ) {
        return;
      }
      if (
        capturedIdentity.lmsClassId &&
        payloadClassId &&
        payloadClassId.toLowerCase() !== capturedIdentity.lmsClassId.toLowerCase()
      ) {
        return;
      }
      if (payloadClassId) {
        capturedIdentity.lmsClassId = payloadClassId;
      }
      receivedAnyClassPayloadResponse = true;
      capturedIdentity.receivedAnyClassPayloadResponse = true;
      if (Array.isArray(clsPayload.students)) {
        receivedFreshRosterThisRun = true;
      } else if (
        Object.prototype.hasOwnProperty.call(clsPayload, "students") &&
        clsPayload.students !== undefined
      ) {
        receivedFreshRosterThisRun = false;
      }

      // [v3.9.39 Audit Item 08 + Round 1 P1 + v3.9.40 L09/L10 + Round 2 P1 #2] Store latest merged live clsPayload:
      // (A) Carry forward prior courseProcess/courseProcesses/course.courseProcess ONLY when clsPayload
      //     supplies NONE of those three; when clsPayload supplies any fresh shape, clear stale alternate
      //     shapes so a stale singular `courseProcess` never shadows a fresh plural `courseProcesses`.
      // (B) Carry forward prior `students` ONLY when clsPayload OMITS `students` (`undefined`); explicit
      //     `students: null` (or non-array) MUST overwrite so L09 `null-roster` is never masked by stale data.
      // (C) Carry forward prior `slots` ONLY when clsPayload OMITS `slots` (`undefined`); explicit
      //     `slots: null` MUST stay `null` in `mergedPayload.slots` (and latch `stickyNullSlotsLatched`)
      //     so L10 `slots: null` is never masked by stale data across runs on a reused singleton Page.
      //     When merging `clsPayload.slots` over `prevPayload.slots`, preserve ALL previously observed
      //     slots not present in a partial follow-up (`slots: []`, `[otherSlot]`) AND preserve conflicting
      //     slot IDs for the same slot number so L10 `partial-slots`/`partial-other`/`dup-slot` cannot
      //     erase drift evidence or duplicate slot conflicts; preserve `studentAttendance` / `commentByAreas`
      //     ONLY when omitted (`undefined`), never hiding explicit `[]` or `null`.
      const prevPayload = capturedIdentity.latestClassPayload;
      const mergedPayload: Record<string, any> = {
        ...(prevPayload || {}),
        ...clsPayload,
      };
      const hasIncomingSingularCp = isPlainJsonObject(clsPayload.courseProcess);
      const hasIncomingPluralCp =
        (Array.isArray(clsPayload.courseProcesses) && clsPayload.courseProcesses.length > 0) ||
        isPlainJsonObject(clsPayload.courseProcesses);
      const hasIncomingNestedCp = isPlainJsonObject(clsPayload.course?.courseProcess);
      const hasAnyIncomingCp =
        hasIncomingSingularCp || hasIncomingPluralCp || hasIncomingNestedCp;

      if (hasAnyIncomingCp) {
        if (!hasIncomingSingularCp) {
          delete mergedPayload.courseProcess;
        }
        if (!hasIncomingPluralCp) {
          delete mergedPayload.courseProcesses;
        }
        if (!hasIncomingNestedCp && isPlainJsonObject(mergedPayload.course)) {
          const cleanedCourse = { ...mergedPayload.course };
          delete cleanedCourse.courseProcess;
          mergedPayload.course = cleanedCourse;
        }
      } else {
        if (isPlainJsonObject(prevPayload?.courseProcess)) {
          mergedPayload.courseProcess = prevPayload!.courseProcess;
        }
        if (
          (Array.isArray(prevPayload?.courseProcesses) && prevPayload!.courseProcesses.length > 0) ||
          isPlainJsonObject(prevPayload?.courseProcesses)
        ) {
          mergedPayload.courseProcesses = prevPayload!.courseProcesses;
        }
        if (isPlainJsonObject(prevPayload?.course?.courseProcess)) {
          mergedPayload.course = {
            ...(isPlainJsonObject(clsPayload.course) ? clsPayload.course : prevPayload!.course),
            courseProcess: prevPayload!.course.courseProcess,
          };
        }
      }

      const hasOwnIncomingStudents = Object.prototype.hasOwnProperty.call(clsPayload, "students");
      if (
        (!hasOwnIncomingStudents || clsPayload.students === undefined) &&
        Array.isArray(prevPayload?.students)
      ) {
        mergedPayload.students = prevPayload!.students;
      }

      const hasOwnIncomingSlots = Object.prototype.hasOwnProperty.call(clsPayload, "slots");
      if (hasOwnIncomingSlots && clsPayload.slots === null) {
        capturedIdentity.stickyNullSlotsLatched = true;
      }
      if (
        (!hasOwnIncomingSlots || clsPayload.slots === undefined) &&
        Array.isArray(prevPayload?.slots)
      ) {
        mergedPayload.slots = prevPayload!.slots;
      } else if (Array.isArray(clsPayload.slots) && Array.isArray(prevPayload?.slots)) {
        const prevSlots: any[] = prevPayload!.slots;
        const prevAllLackIdx = prevSlots.every((s: any) => !s || typeof s.index !== "number");
        const nextAllLackIdx = clsPayload.slots.every((s: any) => !s || typeof s.index !== "number");
        const getSlotNumForMerge = (s: any, idx: number, allLackIdx: boolean): number | null => {
          if (!s || typeof s !== "object") return null;
          if (typeof s.index === "number" && Number.isFinite(s.index)) return s.index + 1;
          if (typeof s.sessionNumber === "number" && Number.isFinite(s.sessionNumber)) {
            return s.sessionNumber;
          }
          if (typeof s.slotNumber === "number" && Number.isFinite(s.slotNumber)) {
            return s.slotNumber;
          }
          return allLackIdx ? idx + 1 : null;
        };

        const consumedPrevSlotIndices = new Set<number>();

        const mergedIncomingSlots = clsPayload.slots.map((nextSlot: any, nextIdx: number) => {
          if (!nextSlot || typeof nextSlot !== "object") return nextSlot;
          const nextSlotId = String(nextSlot._id || nextSlot.id || "").trim();
          const nextSlotNum = getSlotNumForMerge(nextSlot, nextIdx, nextAllLackIdx);

          let matchedPrevEntries: Array<{ slot: any; idx: number }> = [];
          if (nextSlotId) {
            matchedPrevEntries = prevSlots
              .map((ps: any, pIdx: number) => ({ slot: ps, idx: pIdx }))
              .filter(({ slot: ps }) =>
                isSameLmsIdValue(String(ps?._id || ps?.id || "").trim(), nextSlotId)
              );
          }
          if (matchedPrevEntries.length === 0 && nextSlotNum !== null) {
            matchedPrevEntries = prevSlots
              .map((ps: any, pIdx: number) => ({ slot: ps, idx: pIdx }))
              .filter(({ slot: ps, idx: pIdx }) => {
                if (getSlotNumForMerge(ps, pIdx, prevAllLackIdx) !== nextSlotNum) return false;
                const prevSlotId = String(ps?._id || ps?.id || "").trim();
                // Do not collapse two distinct non-empty slot IDs sharing the same slot number
                if (nextSlotId && prevSlotId && !isSameLmsIdValue(prevSlotId, nextSlotId)) {
                  return false;
                }
                return true;
              });
          }
          if (matchedPrevEntries.length !== 1) return nextSlot;
          const { slot: prevSlot, idx: matchedPrevIdx } = matchedPrevEntries[0];
          consumedPrevSlotIndices.add(matchedPrevIdx);

          const nextOmittedAtts =
            !Object.prototype.hasOwnProperty.call(nextSlot, "studentAttendance") ||
            nextSlot.studentAttendance === undefined;
          if (nextOmittedAtts && Array.isArray(prevSlot?.studentAttendance)) {
            return { ...nextSlot, studentAttendance: prevSlot.studentAttendance };
          }
          if (!Array.isArray(nextSlot.studentAttendance) || !Array.isArray(prevSlot?.studentAttendance)) {
            return nextSlot;
          }

          const prevAtts: any[] = prevSlot.studentAttendance;
          const mergedAtts = nextSlot.studentAttendance.map((nextAtt: any) => {
            if (!nextAtt || typeof nextAtt !== "object") return nextAtt;
            const omittedAreas =
              !Object.prototype.hasOwnProperty.call(nextAtt, "commentByAreas") ||
              nextAtt.commentByAreas === undefined;
            if (!omittedAreas) return nextAtt;

            const nextAttId = String(nextAtt._id || nextAtt.id || "").trim();
            const nextStuId = String(
              nextAtt?.student?.id || nextAtt?.student?._id || nextAtt?.studentId || ""
            ).trim();

            let matchedPrevAtts: any[] = [];
            if (nextAttId) {
              matchedPrevAtts = prevAtts.filter((pa: any) =>
                isSameLmsIdValue(String(pa?._id || pa?.id || "").trim(), nextAttId)
              );
            }
            if (matchedPrevAtts.length === 0 && nextStuId) {
              matchedPrevAtts = prevAtts.filter((pa: any) =>
                isSameLmsIdValue(
                  String(pa?.student?.id || pa?.student?._id || pa?.studentId || "").trim(),
                  nextStuId
                )
              );
            }
            if (matchedPrevAtts.length !== 1) return nextAtt;
            const prevAtt = matchedPrevAtts[0];
            if (
              Object.prototype.hasOwnProperty.call(prevAtt, "commentByAreas") &&
              prevAtt.commentByAreas !== undefined
            ) {
              return { ...nextAtt, commentByAreas: prevAtt.commentByAreas };
            }
            return nextAtt;
          });

          return { ...nextSlot, studentAttendance: mergedAtts };
        });

        const preservedUnmatchedPrevSlots = prevSlots.filter(
          (_ps: any, pIdx: number) => !consumedPrevSlotIndices.has(pIdx)
        );
        mergedPayload.slots = [...mergedIncomingSlots, ...preservedUnmatchedPrevSlots];
      }

      capturedIdentity.latestClassPayload = mergedPayload;
      capturedIdentity.courseAreaMetaMap = collectPlaywrightCourseAreaMetaMap(
        mergedPayload,
        targetSlotNumberForIdentity
      );
      observedClassPayloadsThisRun.push({
        payload: clsPayload,
        courseAreaMetaMap: new Map(capturedIdentity.courseAreaMetaMap),
      });
      if (observedClassPayloadsThisRun.length > 64) {
        observedClassPayloadsThisRun.shift();
      }

      const localRoster =
        typeof studentRepo.findByClass === "function"
          ? studentRepo.findByClass(classId, false) || []
          : [];
      const localIdExactMap = new Map<string, string>();
      const localIdHexLowerMap = new Map<string, string>();
      const localIdsBySlug = new Map<string, string[]>();
      const localIdsByBoundLmsId = new Map<string, string[]>();
      const localBoundLmsIdByLocalId = new Map<string, string>();
      for (const st of localRoster) {
        const sid = String(st?.studentId || "").trim();
        if (!sid) continue;
        localIdExactMap.set(sid, sid);
        if (isHexObjectId24(sid)) {
          localIdHexLowerMap.set(sid.toLowerCase(), sid);
        }
        const boundLmsId = String((st as any)?.lmsStudentId || "").trim();
        if (boundLmsId) {
          localBoundLmsIdByLocalId.set(sid, boundLmsId);
          const boundKey = isHexObjectId24(boundLmsId) ? boundLmsId.toLowerCase() : boundLmsId;
          const arr = localIdsByBoundLmsId.get(boundKey) || [];
          arr.push(sid);
          localIdsByBoundLmsId.set(boundKey, arr);
        }
        const slug = toIdentityLookupSlug(st?.fullName || "");
        if (slug) {
          const arr = localIdsBySlug.get(slug) || [];
          arr.push(sid);
          localIdsBySlug.set(slug, arr);
        }
      }

      // Collect all distinct CRM student IDs per normalized name slug across roster + slots to prevent duplicate-name aliasing
      const crmIdsBySlug = new Map<string, Set<string>>();
      const recordCrmEntryForSlug = (crmId: string, fullName: string) => {
        const slug = toIdentityLookupSlug(fullName);
        if (!slug || !crmId) return;
        let set = crmIdsBySlug.get(slug);
        if (!set) {
          set = new Set<string>();
          crmIdsBySlug.set(slug, set);
        }
        set.add(isHexObjectId24(crmId) ? crmId.toLowerCase() : crmId);
      };

      const rosterArr: any[] = Array.isArray(clsPayload.students) ? clsPayload.students : [];
      for (const entry of rosterArr) {
        const crmId = String(entry?.student?.id || entry?.student?._id || entry?.studentId || entry?.id || "").trim();
        const crmName = String(entry?.student?.fullName || entry?.fullName || "").trim();
        recordCrmEntryForSlug(crmId, crmName);
      }

      const slotsArr: any[] = Array.isArray(clsPayload.slots) ? clsPayload.slots : [];
      for (const s of slotsArr) {
        const atts: any[] = Array.isArray(s?.studentAttendance) ? s.studentAttendance : [];
        for (const att of atts) {
          const crmId = String(att?.student?.id || att?.student?._id || att?.studentId || "").trim();
          const crmName = String(att?.student?.fullName || att?.fullName || "").trim();
          recordCrmEntryForSlug(crmId, crmName);
        }
      }

      const resolveLocalIdForCrmStudent = (crmId: string, crmName: string): string | null => {
        if (crmId) {
          if (localIdExactMap.has(crmId)) return localIdExactMap.get(crmId)!;
          if (isHexObjectId24(crmId) && localIdHexLowerMap.has(crmId.toLowerCase())) {
            return localIdHexLowerMap.get(crmId.toLowerCase())!;
          }
          const boundKey = isHexObjectId24(crmId) ? crmId.toLowerCase() : crmId;
          const boundMatches = localIdsByBoundLmsId.get(boundKey) || [];
          if (boundMatches.length === 1) return boundMatches[0];
          if (boundMatches.length > 1) return null;
        }
        const slug = toIdentityLookupSlug(crmName);
        if (slug) {
          const matchedLocalIds = localIdsBySlug.get(slug) || [];
          const matchedCrmIds = crmIdsBySlug.get(slug);
          if (matchedLocalIds.length === 1 && (!matchedCrmIds || matchedCrmIds.size <= 1)) {
            const candidateLocalId = matchedLocalIds[0];
            const existingBound = localBoundLmsIdByLocalId.get(candidateLocalId) || "";
            if (existingBound && crmId && !isSameLmsIdValue(existingBound, crmId)) {
              return null;
            }
            return candidateLocalId;
          }
        }
        return null;
      };

      for (const entry of rosterArr) {
        const crmId = String(entry?.student?.id || entry?.student?._id || entry?.studentId || entry?.id || "").trim();
        const crmName = String(entry?.student?.fullName || entry?.fullName || "").trim();
        const localId = resolveLocalIdForCrmStudent(crmId, crmName);
        if (localId && crmId) {
          capturedIdentity.studentIdsByLocalId.set(localId, crmId);
        }
      }

      const allSlotsLackIndex = slotsArr.every((s: any) => !s || typeof s.index !== "number");
      for (let arrIdx = 0; arrIdx < slotsArr.length; arrIdx++) {
        const s = slotsArr[arrIdx];
        if (!s || typeof s !== "object") continue;
        let sNum: number | null = null;
        if (typeof s.index === "number" && Number.isFinite(s.index)) {
          sNum = s.index + 1;
        } else if (typeof s.sessionNumber === "number" && Number.isFinite(s.sessionNumber)) {
          sNum = s.sessionNumber;
        } else if (typeof s.slotNumber === "number" && Number.isFinite(s.slotNumber)) {
          sNum = s.slotNumber;
        } else if (allSlotsLackIndex) {
          sNum = arrIdx + 1;
        }
        if (sNum === null || sNum < 1) continue;

        const slotOid = String(s._id || s.id || "").trim();
        if (slotOid) {
          capturedIdentity.slotIdsByNumber.set(sNum, slotOid);
        }
        const atts: any[] = Array.isArray(s.studentAttendance) ? s.studentAttendance : [];
        for (const att of atts) {
          if (!att || typeof att !== "object") continue;
          const crmId = String(att?.student?.id || att?.student?._id || att?.studentId || "").trim();
          const crmName = String(att?.student?.fullName || att?.fullName || "").trim();
          const localId = resolveLocalIdForCrmStudent(crmId, crmName);
          if (!localId) continue;
          if (crmId) {
            capturedIdentity.studentIdsByLocalId.set(localId, crmId);
          }
          const attId = String(att._id || att.id || "").trim();
          if (attId) {
            capturedIdentity.attendanceIdsBySlotAndLocalId.set(`${sNum}:${localId}`, attId);
          }
        }
      }
    };

    let disposedIdentityListener = false;
    const pendingIdentityParses = new Set<Promise<void>>();
    const onClassIdentityResponse = (res: any) => {
      if (disposedIdentityListener) return;
      try {
        const req = typeof res?.request === "function" ? res.request() : null;
        const url = typeof res?.url === "function" ? String(res.url()) : "";
        if (!/lms-api\.mindx\.edu\.vn|graphql/i.test(url)) return;
        const method = typeof req?.method === "function" ? String(req.method()).toUpperCase() : "";
        if (method && method !== "POST") return;
        const status = typeof res?.status === "function" ? Number(res.status()) : 0;
        if (status !== 200 && status !== 201) return;
        const postData = typeof req?.postData === "function" ? String(req.postData() || "") : "";
        let isClassQuery = false;
        if (postData) {
          try {
            const parsedReq = JSON.parse(postData);
            const opName = String(parsedReq?.operationName || "").trim();
            const qStr = String(parsedReq?.query || "");
            if (/^(Get)?Class(ById(Minimal|Safe)?|Detail|WriteContext)?$/i.test(opName)) {
              isClassQuery = true;
            } else if (
              !opName &&
              qStr &&
              !/^\s*(?:mutation|subscription)\b/i.test(qStr) &&
              /\b(?:classesById|classById|getClassById)\b/i.test(qStr)
            ) {
              isClassQuery = true;
            }
          } catch {}
        }
        if (!isClassQuery || typeof res?.json !== "function") return;

        const parseTask = (async () => {
          try {
            const json = await res.json().catch(() => null);
            if (disposedIdentityListener || !isPlainJsonObject(json)) return;
            if (Array.isArray(json.errors) && json.errors.length > 0) return;
            const clsObj =
              json?.data?.classesById ||
              json?.data?.classById ||
              json?.data?.getClassById ||
              json?.data?.class;
            if (clsObj) {
              ingestClassPayloadIntoIdentity(clsObj);
            }
          } catch {}
        })().finally(() => {
          pendingIdentityParses.delete(parseTask);
        });
        pendingIdentityParses.add(parseTask);
      } catch {}
    };

    const canListenPageResponses = typeof (page as any).on === "function";
    if (canListenPageResponses) {
      (page as any).on("response", onClassIdentityResponse);
    }

    const flushPendingIdentityParses = async (waitIfMissingRosterMs = 0) => {
      for (let pass = 0; pass < 2 && pendingIdentityParses.size > 0; pass++) {
        await Promise.race([
          Promise.allSettled(Array.from(pendingIdentityParses)),
          typeof page.waitForTimeout === "function"
            ? page.waitForTimeout(500).catch(() => {})
            : Promise.resolve(),
        ]);
      }
      if (
        waitIfMissingRosterMs > 0 &&
        (!receivedFreshRosterThisRun ||
          !capturedIdentity.latestClassPayload ||
          !Array.isArray(capturedIdentity.latestClassPayload.students)) &&
        typeof page.waitForTimeout === "function"
      ) {
        const deadline = Date.now() + waitIfMissingRosterMs;
        let waitIterations = 0;
        while (Date.now() < deadline && waitIterations < 20) {
          waitIterations++;
          if (pendingIdentityParses.size > 0) {
            const sliceMs = Math.max(20, Math.min(100, deadline - Date.now()));
            await Promise.race([
              Promise.allSettled(Array.from(pendingIdentityParses)),
              page.waitForTimeout(sliceMs).catch(() => {}),
            ]);
          }
          if (
            receivedFreshRosterThisRun &&
            capturedIdentity.latestClassPayload &&
            Array.isArray(capturedIdentity.latestClassPayload.students)
          ) {
            break;
          }
          const remaining = deadline - Date.now();
          if (remaining <= 0) break;
          await page.waitForTimeout(Math.min(50, remaining)).catch(() => {});
        }
        if (pendingIdentityParses.size > 0) {
          await Promise.race([
            Promise.allSettled(Array.from(pendingIdentityParses)),
            page.waitForTimeout(100).catch(() => {}),
          ]);
        }
      }
    };

    const resolveTargetLmsStudentIdForLiveGuard = (
      targetStudentId: string,
      studentRow?: any
    ): {
      explicitBoundLmsId: string;
      resolvedLmsId: string;
      mismatchReason: string | null;
    } => {
      const explicitFromDb = String((studentRow as any)?.lmsStudentId || "").trim();
      const explicitFromLocalId = isHexObjectId24(String(targetStudentId || "").trim())
        ? String(targetStudentId).trim()
        : "";
      if (explicitFromDb && explicitFromLocalId && !isSameLmsIdValue(explicitFromDb, explicitFromLocalId)) {
        return {
          explicitBoundLmsId: explicitFromDb,
          resolvedLmsId: explicitFromDb,
          mismatchReason: `[Identity Guard] Mã LMS cố định '${explicitFromDb}' không khớp mã học viên cục bộ '${explicitFromLocalId}'. Đã chặn lưu nhận xét.`,
        };
      }
      const explicitBoundLmsId = explicitFromDb || explicitFromLocalId;
      const mappedLmsId = capturedIdentity.studentIdsByLocalId.get(targetStudentId) || "";
      return {
        explicitBoundLmsId,
        resolvedLmsId: explicitBoundLmsId || mappedLmsId,
        mismatchReason: null,
      };
    };

    const verifyLivePlaywrightRosterGuard = (params: {
      targetStudentId: string;
      targetStudentName: string;
      studentRow?: any;
      slotNum: number;
    }): { ok: true } | { ok: false; demoteToDraft: boolean; reason: string } => {
      const livePayload = capturedIdentity.latestClassPayload;
      const hasReceivedClassPayload =
        receivedAnyClassPayloadResponse || capturedIdentity.receivedAnyClassPayloadResponse;

      // [L09 v3.9.40 + P2.3 v3.9.41] Strict-roster (O4): fail closed BEFORE Save on BOTH
      // API-fallback AND direct Playwright (`MINDX_LMS_API_WRITE=false` / `forcePlaywright: true`)
      // with ZERO exemptions when GetClassById omitted/invalidated `students` (`no-roster` /
      // `null-roster`) OR when no FRESH live GetClassById payload with a valid `students` array
      // arrived during THIS run (`receivedFreshRosterThisRun`), never reusing a stale prior-run
      // roster cached on the singleton Playwright Page (`no-payload`).
      if (hasReceivedClassPayload && !Array.isArray(livePayload?.students)) {
        return {
          ok: false,
          demoteToDraft: true,
          reason: `[Active Guard] Danh sách học viên lớp trên LMS (classDoc.students) bị thiếu hoặc không hợp lệ. Đã chặn lưu nhận xét Buổi #${params.slotNum} và hạ về DRAFT để kiểm tra lại.`,
        };
      }

      if (!receivedFreshRosterThisRun || !livePayload || !Array.isArray(livePayload.students)) {
        return {
          ok: false,
          demoteToDraft: true,
          reason: `[Active Guard] Không nhận được danh sách lớp (GetClassById) tươi hợp lệ trên trình duyệt${
            fellBackFromLmsApiWrite ? " sau khi chuyển nhánh dự phòng" : ""
          }. Đã chặn lưu nhận xét Buổi #${params.slotNum} và hạ về DRAFT để kiểm tra lại.`,
        };
      }
      const { resolvedLmsId, mismatchReason } = resolveTargetLmsStudentIdForLiveGuard(
        params.targetStudentId,
        params.studentRow
      );
      if (mismatchReason) {
        return { ok: false, demoteToDraft: true, reason: mismatchReason };
      }

      const liveStudents: any[] = livePayload.students;
      const extractRosterEntryId = (entry: any): string =>
        String(entry?.student?.id || entry?.student?._id || entry?.studentId || entry?.id || "").trim();
      const extractRosterEntryName = (entry: any): string =>
        String(entry?.student?.fullName || entry?.fullName || "").trim();

      if (resolvedLmsId) {
        const matchedEntries = liveStudents.filter((entry: any) =>
          isSameLmsIdValue(extractRosterEntryId(entry), resolvedLmsId)
        );
        if (matchedEntries.length === 0) {
          return {
            ok: false,
            demoteToDraft: true,
            reason: `[Active Guard] Học viên '${params.targetStudentName}' (${resolvedLmsId}) không còn nằm trong danh sách lớp hiện tại trên LMS (classDoc.students). Đã chặn lưu nhận xét Buổi #${params.slotNum}.`,
          };
        }
        if (matchedEntries.some((entry: any) => entry?.activeInClass === false)) {
          return {
            ok: false,
            demoteToDraft: true,
            reason: `[Active Guard] Học viên '${params.targetStudentName}' (${resolvedLmsId}) đang ở trạng thái ngừng hoạt động hoặc có bản ghi trạng thái mâu thuẫn trên LMS (activeInClass = false). Đã chặn lưu nhận xét Buổi #${params.slotNum}.`,
          };
        }
        if (matchedEntries.length !== 1) {
          return {
            ok: false,
            demoteToDraft: true,
            reason: `[Active Guard] Phát hiện ${matchedEntries.length} bản ghi trùng mã '${resolvedLmsId}' cho học viên '${params.targetStudentName}' trong danh sách lớp hiện tại trên LMS. Đã chặn lưu nhận xét Buổi #${params.slotNum}.`,
          };
        }
        return { ok: true };
      }

      // Unbound local student without unique LMS ID mapping: check live roster by normalized name
      const targetSlug = toIdentityLookupSlug(params.targetStudentName);
      const matchedByName = targetSlug
        ? liveStudents.filter(
            (entry: any) => toIdentityLookupSlug(extractRosterEntryName(entry)) === targetSlug
          )
        : [];
      if (matchedByName.length === 0) {
        return {
          ok: false,
          demoteToDraft: true,
          reason: `[Active Guard] Học viên '${params.targetStudentName}' (${params.targetStudentId}) không còn nằm trong danh sách lớp hiện tại trên LMS (classDoc.students). Đã chặn lưu nhận xét Buổi #${params.slotNum}.`,
        };
      }
      const distinctMatchedIds = new Set(
        matchedByName
          .map((e: any) => {
            const id = extractRosterEntryId(e);
            return isHexObjectId24(id) ? id.toLowerCase() : id;
          })
          .filter(Boolean)
      );
      if (distinctMatchedIds.size > 1) {
        return {
          ok: false,
          demoteToDraft: false,
          reason: `[Identity Guard] Phát hiện ${distinctMatchedIds.size} học viên trùng tên '${params.targetStudentName}' với mã LMS khác nhau trong danh sách lớp và hồ sơ cục bộ chưa gắn mã cố định. Đã chặn lưu nhận xét Buổi #${params.slotNum}.`,
        };
      }
      if (matchedByName.some((entry: any) => entry?.activeInClass === false)) {
        return {
          ok: false,
          demoteToDraft: true,
          reason: `[Active Guard] Học viên '${params.targetStudentName}' đang ở trạng thái ngừng hoạt động hoặc có bản ghi trạng thái mâu thuẫn trên LMS (activeInClass = false). Đã chặn lưu nhận xét Buổi #${params.slotNum}.`,
        };
      }
      if (matchedByName.length !== 1) {
        return {
          ok: false,
          demoteToDraft: true,
          reason: `[Active Guard] Phát hiện ${matchedByName.length} bản ghi trùng lặp cho học viên '${params.targetStudentName}' trong danh sách lớp hiện tại trên LMS. Đã chặn lưu nhận xét Buổi #${params.slotNum}.`,
        };
      }
      const localRosterForGuard =
        typeof studentRepo.findByClass === "function"
          ? studentRepo.findByClass(classId, false) || []
          : [];
      const localSameNameCount = localRosterForGuard.filter(
        (st: any) => toIdentityLookupSlug(st?.fullName || "") === targetSlug
      ).length;
      if (localSameNameCount > 1) {
        return {
          ok: false,
          demoteToDraft: false,
          reason: `[Identity Guard] Có ${localSameNameCount} hồ sơ cục bộ trùng tên '${params.targetStudentName}' chưa gắn mã LMS cố định nên đã chặn lưu nhận xét Buổi #${params.slotNum}.`,
        };
      }
      return { ok: true };
    };

    const readModalDomCheckpointLtTh = async (
      dialogLoc: any
    ): Promise<{
      theoryScores: number[];
      practiceScores: number[];
      theoryEmptyCount: number;
      practiceEmptyCount: number;
      foundAnyExplicitInput: boolean;
    }> => {
      const out = {
        theoryScores: [] as number[],
        practiceScores: [] as number[],
        theoryEmptyCount: 0,
        practiceEmptyCount: 0,
        foundAnyExplicitInput: false,
      };
      if (!dialogLoc || typeof dialogLoc.locator !== "function") return out;
      try {
        const numLoc = dialogLoc.locator('input[type="number"]');
        const numCount =
          typeof (numLoc as any).count === "function"
            ? await (numLoc as any).count().catch(() => 0)
            : 0;
        if (numCount <= 0 || typeof (numLoc as any).evaluateAll !== "function") {
          return out;
        }
        const rawInputs: Array<{
          id: string;
          name: string;
          ariaLabel: string;
          placeholder: string;
          value: string;
          labelText: string;
        }> = await (numLoc as any)
          .evaluateAll((els: Element[]) =>
            els.map((el) => {
              const inp = el as HTMLInputElement;
              let labelText = "";
              try {
                if (inp.labels && inp.labels.length > 0) {
                  labelText = Array.from(inp.labels)
                    .map((l) => l.textContent || "")
                    .join(" ");
                }
                if (!labelText.trim()) {
                  let cur: HTMLElement | null = inp.parentElement;
                  for (let depth = 0; depth < 3 && cur; depth++) {
                    const siblingNums = cur.querySelectorAll('input[type="number"]').length;
                    if (siblingNums === 1) {
                      const txt = (cur.textContent || "").trim();
                      if (txt && txt.length <= 160) {
                        labelText = txt;
                        break;
                      }
                    }
                    cur = cur.parentElement;
                  }
                }
              } catch {}
              return {
                id: String(inp.id || ""),
                name: String(inp.name || ""),
                ariaLabel: String(inp.getAttribute("aria-label") || ""),
                placeholder: String(inp.getAttribute("placeholder") || ""),
                value: String(inp.value ?? ""),
                labelText: String(labelText || ""),
              };
            })
          )
          .catch(() => []);

        for (const info of rawInputs) {
          const attrStr = `${info.id} ${info.name} ${info.ariaLabel} ${info.placeholder}`.trim();
          const isTheoryAttr =
            /(?:^|[-_\s])(?:lt|theory)(?:$|[-_\s])|checkpoint.?score|theory.?score|lý\s*thuyết|trắc\s*nghiệm/i.test(
              attrStr
            );
          const isPracticeAttr =
            !isTheoryAttr &&
            /(?:^|[-_\s])(?:th|practice)(?:$|[-_\s])|practice.?score|thực\s*hành/i.test(attrStr);
          const isTheoryLabel =
            !isTheoryAttr &&
            !isPracticeAttr &&
            /lý\s*thuyết|trắc\s*nghiệm|theory/i.test(info.labelText) &&
            !/thực\s*hành|practice/i.test(info.labelText);
          const isPracticeLabel =
            !isTheoryAttr &&
            !isPracticeAttr &&
            !isTheoryLabel &&
            /thực\s*hành|practice/i.test(info.labelText) &&
            !/lý\s*thuyết|trắc\s*nghiệm|theory/i.test(info.labelText);

          if (isTheoryAttr || isTheoryLabel) {
            out.foundAnyExplicitInput = true;
            const trimmed = info.value.trim();
            if (!trimmed) {
              out.theoryEmptyCount++;
            } else {
              const norm = safeNormalizeCheckpointAutoScaleTo5(trimmed);
              if (norm !== null) out.theoryScores.push(norm);
              else out.theoryEmptyCount++;
            }
          } else if (isPracticeAttr || isPracticeLabel) {
            out.foundAnyExplicitInput = true;
            const trimmed = info.value.trim();
            if (!trimmed) {
              out.practiceEmptyCount++;
            } else {
              const norm = safeNormalizeCheckpointAutoScaleTo5(trimmed);
              if (norm !== null) out.practiceScores.push(norm);
              else out.practiceEmptyCount++;
            }
          }
        }
        return out;
      } catch {
        return out;
      }
    };

    const verifyLivePlaywrightCheckpointScoresGuard = async (params: {
      targetStudentId: string;
      targetStudentName: string;
      studentRow?: any;
      slotNum: number;
      commentTextVal: string;
      desiredCpDataVal: any;
      isCheckpointHint: boolean;
      dialogLoc?: any;
      includeDom: boolean;
      alreadyAppliedCheckpointWrite?: boolean;
    }): Promise<
      | {
          ok: true;
          writePlan?: {
            practiceScore: number;
            theoryScore: number;
            theoryQuestionResults: boolean[];
          } | null;
        }
      | {
          ok: false;
          demoteToDraft: boolean;
          reason: string;
          errorCode?: string;
          checkpointScoreConflict?: CheckpointScoreConflictDetail;
        }
    > => {
      const stageInfoSc = safeResolveCheckpointStageSc(classCode, params.slotNum, {
        syllabusList: getSafeSyllabusListSc(),
      });
      const isLegoSc = Boolean(stageInfoSc.isLego || safeIsLegoRoboticsClassCode(classCode));
      const isRoboticsSc = Boolean(
        stageInfoSc.isRobotics || isLegoSc || safeIsRoboticsClassCodeSc(classCode)
      );
      const localLtSc =
        typeof params.desiredCpDataVal?.theoryScore === "number" &&
        Number.isFinite(params.desiredCpDataVal.theoryScore)
          ? params.desiredCpDataVal.theoryScore
          : null;
      const localThSc =
        typeof params.desiredCpDataVal?.practiceScore === "number" &&
        Number.isFinite(params.desiredCpDataVal.practiceScore)
          ? params.desiredCpDataVal.practiceScore
          : null;
      const localCustomQuestionsSc: boolean[] | null = Array.isArray(
        params.desiredCpDataVal?.theoryQuestionResults
      )
        ? params.desiredCpDataVal.theoryQuestionResults
        : null;
      const headerLtMatch = params.commentTextVal.match(
        /Lý\s*thuyết\s*:?\s*\*{0,2}\s*(\d+(?:[.,]\d+)?)\s*(?:\/\s*5(?:\.0)?)?\s*\*{0,2}/i
      );
      const headerThMatch = params.commentTextVal.match(
        /Thực\s*hành\s*:?\s*\*{0,2}\s*(\d+(?:[.,]\d+)?)\s*(?:\/\s*5(?:\.0)?)?\s*\*{0,2}/i
      );
      const headerLtScore = headerLtMatch ? safeNormalizeCheckpointAutoScaleTo5(headerLtMatch[1]) : null;
      const headerThScore = headerThMatch ? safeNormalizeCheckpointAutoScaleTo5(headerThMatch[1]) : null;
      const headerLtExplicitPending =
        !headerLtMatch &&
        /Lý\s*thuyết\s*:?\s*\*{0,2}\s*(?:Chưa\s*(?:nhập|có\s*điểm)|--)\s*\*{0,2}/i.test(
          params.commentTextVal
        );
      const headerThExplicitPending =
        !headerThMatch &&
        /Thực\s*hành\s*:?\s*\*{0,2}\s*(?:Chưa\s*(?:nhập|có\s*điểm)|--)\s*\*{0,2}/i.test(
          params.commentTextVal
        );

      const expectedLtScores: number[] = [];
      if (localLtSc !== null) {
        expectedLtScores.push(localLtSc);
      }
      if (
        headerLtScore !== null &&
        !expectedLtScores.some((v) => Math.abs(v - headerLtScore) <= 0.001)
      ) {
        expectedLtScores.push(headerLtScore);
      }

      const expectedThScores: number[] = [];
      if (localThSc !== null) {
        expectedThScores.push(localThSc);
      }
      if (
        headerThScore !== null &&
        !expectedThScores.some((v) => Math.abs(v - headerThScore) <= 0.001)
      ) {
        expectedThScores.push(headerThScore);
      }

      const hasScoreExpectation =
        expectedLtScores.length > 0 ||
        expectedThScores.length > 0 ||
        headerLtExplicitPending ||
        headerThExplicitPending;

      let isCheckpointCase =
        params.isCheckpointHint ||
        stageInfoSc.isCheckpoint ||
        Boolean(params.desiredCpDataVal?.competencyScores) ||
        hasScoreExpectation;

      const doesPwSnapshotMatch = (args: {
        snap?: ConfirmOverwriteCheckpointSnapshot;
        liveLt: number | null;
        liveTh: number | null;
        localLt: number;
        localTh: number;
      }): boolean => {
        if (!args.snap || typeof args.snap !== "object") return false;
        const liveLtOk =
          args.snap.liveTheoryScore === null
            ? args.liveLt === null
            : typeof args.snap.liveTheoryScore === "number" &&
              Number.isFinite(args.snap.liveTheoryScore) &&
              args.liveLt !== null &&
              Math.abs(args.snap.liveTheoryScore - args.liveLt) <= 0.011;
        const liveThOk =
          args.snap.livePracticeScore === null
            ? args.liveTh === null
            : typeof args.snap.livePracticeScore === "number" &&
              Number.isFinite(args.snap.livePracticeScore) &&
              args.liveTh !== null &&
              Math.abs(args.snap.livePracticeScore - args.liveTh) <= 0.011;
        const localLtOk =
          typeof args.snap.localTheoryScore === "number" &&
          Number.isFinite(args.snap.localTheoryScore) &&
          Math.abs(args.snap.localTheoryScore - args.localLt) <= 0.011;
        const localThOk =
          typeof args.snap.localPracticeScore === "number" &&
          Number.isFinite(args.snap.localPracticeScore) &&
          Math.abs(args.snap.localPracticeScore - args.localTh) <= 0.011;
        return liveLtOk && liveThOk && localLtOk && localThOk;
      };

      const evaluatePwCheckpointWriteMode = (args: {
        hasLiveScore: boolean;
        liveLt: number | null;
        liveTh: number | null;
        liveQuestions: boolean[] | null;
        hasSchemaOrDomControls: boolean;
        expectedQuestionCount: number;
      }):
        | { handled: false }
        | {
            handled: true;
            ok: true;
            writePlan: {
              practiceScore: number;
              theoryScore: number;
              theoryQuestionResults: boolean[];
            } | null;
          }
        | {
            handled: true;
            ok: false;
            demoteToDraft: boolean;
            reason: string;
            errorCode?: string;
            checkpointScoreConflict?: CheckpointScoreConflictDetail;
          } => {
        const roboticsAllowed = isRoboticsSc && (!isLegoSc || args.hasSchemaOrDomControls);
        const codingManualNewAllowed =
          !isRoboticsSc &&
          !args.hasLiveScore &&
          (params.desiredCpDataVal?.userEditedTheory === true ||
            params.desiredCpDataVal?.userEditedPractice === true);
        if (
          !isCheckpointCase ||
          (!roboticsAllowed && !codingManualNewAllowed) ||
          (localLtSc === null && localThSc === null)
        ) {
          return { handled: false };
        }

        if (
          (localLtSc !== null &&
            ((headerLtScore !== null && Math.abs(headerLtScore - localLtSc) > 0.011) ||
              headerLtExplicitPending)) ||
          (localThSc !== null &&
            ((headerThScore !== null && Math.abs(headerThScore - localThSc) > 0.011) ||
              headerThExplicitPending))
        ) {
          return {
            handled: true,
            ok: false,
            demoteToDraft: true,
            reason: `[Integrity Guard] Điểm Lý thuyết/Thực hành của '${params.targetStudentName}' không khớp dòng điểm đầu nhận xét. Vui lòng cập nhật nhận xét và duyệt lại.`,
          };
        }

        if (localLtSc === null || localThSc === null) {
          return {
            handled: true,
            ok: false,
            demoteToDraft: true,
            reason: `[Integrity Guard] Thiếu điểm ${localLtSc === null ? "Lý thuyết (LT)" : "Thực hành (TH)"} Checkpoint của '${params.targetStudentName}'. Vui lòng nhập đủ cả 2 điểm (điểm 0 hợp lệ) trước khi ghi lên LMS.`,
          };
        }

        const qCount = args.expectedQuestionCount > 0 ? args.expectedQuestionCount : safeDefaultCpQuestionCountSc;
        let targetQuestions: boolean[];
        if (localCustomQuestionsSc !== null) {
          const cleanQ = safeSanitizeTheoryQuestionResultsSc(localCustomQuestionsSc, qCount);
          const sumQ = cleanQ ? safeComputeTheoryScoreFromQuestionsSc(cleanQ) : null;
          if (!cleanQ || sumQ === null || Math.abs(sumQ - localLtSc) > 0.001) {
            return {
              handled: true,
              ok: false,
              demoteToDraft: true,
              reason: `[Integrity Guard] Danh sách câu hỏi Lý thuyết Checkpoint của '${params.targetStudentName}' không hợp lệ hoặc không khớp điểm Lý thuyết (${localLtSc}).`,
            };
          }
          targetQuestions = cleanQ;
        } else {
          const grades = Array.from({ length: qCount }, () => safeDefaultCpQuestionGradeSc);
          const mapped = safeMapTheoryScoreToQuestionsSc(localLtSc, grades);
          if (!mapped) {
            return {
              handled: true,
              ok: false,
              demoteToDraft: true,
              reason: `[Integrity Guard] Điểm Lý thuyết ${localLtSc}/5.0 của '${params.targetStudentName}' không thể quy đổi chính xác sang ${qCount} câu trắc nghiệm (bước 0.5đ).`,
            };
          }
          targetQuestions = mapped;
        }

        if (!args.hasLiveScore) {
          return {
            handled: true,
            ok: true,
            writePlan: {
              practiceScore: localThSc,
              theoryScore: localLtSc,
              theoryQuestionResults: targetQuestions,
            },
          };
        }

        const ltSame =
          args.liveLt !== null &&
          safeIsCpScoreEquivLiveSc(args.liveLt, localLtSc, {
            allowLegacy1dpRounding: params.desiredCpDataVal?.userEditedTheory !== true,
          });
        const thSame =
          args.liveTh !== null &&
          safeIsCpScoreEquivLiveSc(args.liveTh, localThSc, {
            allowLegacy1dpRounding: params.desiredCpDataVal?.userEditedPractice !== true,
          });
        const questionsSame =
          localCustomQuestionsSc === null ||
          (args.liveQuestions !== null &&
            args.liveQuestions.length === targetQuestions.length &&
            args.liveQuestions.every((v, i) => v === targetQuestions[i]));
        if (ltSame && thSame && questionsSame) {
          return { handled: true, ok: true, writePlan: null };
        }

        const confirmIds = new Set(
          (options.confirmOverwriteCheckpointStudentIds || [])
            .map((id) => String(id || "").trim())
            .filter(Boolean)
        );
        const hasSnapMap = Boolean(
          options.confirmOverwriteCheckpointSnapshots &&
            typeof options.confirmOverwriteCheckpointSnapshots === "object" &&
            !Array.isArray(options.confirmOverwriteCheckpointSnapshots)
        );
        const pinnedSnap = hasSnapMap
          ? options.confirmOverwriteCheckpointSnapshots![params.targetStudentId]
          : undefined;
        const isConfirmed = confirmIds.has(params.targetStudentId);
        const snapOk =
          !hasSnapMap ||
          doesPwSnapshotMatch({
            snap: pinnedSnap,
            liveLt: args.liveLt,
            liveTh: args.liveTh,
            localLt: localLtSc,
            localTh: localThSc,
          });

        if (!isConfirmed || !snapOk) {
          const liveLtStr = args.liveLt !== null ? `${args.liveLt}` : "Chưa có";
          const liveThStr = args.liveTh !== null ? `${args.liveTh}` : "Chưa có";
          const reason =
            isConfirmed && !snapOk
              ? `Điểm Checkpoint của '${params.targetStudentName}' trên LMS (LT ${liveLtStr} / TH ${liveThStr}) hoặc bản nháp Bot vừa thay đổi sau khi xác nhận ghi đè.`
              : `Trên LMS đã có điểm Checkpoint khác cho '${params.targetStudentName}' (LMS: LT ${liveLtStr} / TH ${liveThStr} — Bot: LT ${localLtSc} / TH ${localThSc}). Cần xác nhận trước khi ghi đè điểm lên LMS.`;
          return {
            handled: true,
            ok: false,
            demoteToDraft: false,
            reason,
            errorCode: "CHECKPOINT_SCORE_OVERWRITE_CONFIRM_REQUIRED",
            checkpointScoreConflict: {
              code: "CHECKPOINT_SCORE_OVERWRITE_CONFIRM_REQUIRED",
              studentId: params.targetStudentId,
              fullName: params.targetStudentName,
              liveTheoryScore: args.liveLt,
              livePracticeScore: args.liveTh,
              localTheoryScore: localLtSc,
              localPracticeScore: localThSc,
              reason,
            },
          };
        }

        return {
          handled: true,
          ok: true,
          writePlan: {
            practiceScore: localThSc,
            theoryScore: localLtSc,
            theoryQuestionResults: targetQuestions,
          },
        };
      };

      const evaluateScoreSets = (args: {
        liveTheoryScores: number[];
        livePracticeScores: number[];
        liveTheoryMissingOrEmptyCount: number;
        livePracticeMissingOrEmptyCount: number;
        checkMissingTheoryWhenEmpty: boolean;
        checkMissingPracticeWhenEmpty: boolean;
      }): string[] => {
        const allowLegacy1dpLt = params.desiredCpDataVal?.userEditedTheory !== true;
        const allowLegacy1dpTh = params.desiredCpDataVal?.userEditedPractice !== true;
        const mismatches: string[] = [];
        if (
          args.liveTheoryScores.length > 1 &&
          Math.max(...args.liveTheoryScores) - Math.min(...args.liveTheoryScores) > 0.011
        ) {
          mismatches.push(
            `Phát hiện nhiều vùng điểm Lý thuyết Checkpoint mâu thuẫn trên LMS (${args.liveTheoryScores
              .map((v) => `${safeFormatCpScoreDisplaySc(v)}/5.0`)
              .join(" vs ")})`
          );
        } else if (args.liveTheoryScores.length >= 1 && args.liveTheoryMissingOrEmptyCount >= 1) {
          mismatches.push(
            `Phát hiện nhiều vùng điểm Lý thuyết Checkpoint không đồng nhất trên LMS (có vùng có điểm và vùng bị trống)`
          );
        }
        if (
          args.livePracticeScores.length > 1 &&
          Math.max(...args.livePracticeScores) - Math.min(...args.livePracticeScores) > 0.011
        ) {
          mismatches.push(
            `Phát hiện nhiều vùng điểm Thực hành Checkpoint mâu thuẫn trên LMS (${args.livePracticeScores
              .map((v) => `${safeFormatCpScoreDisplaySc(v)}/5.0`)
              .join(" vs ")})`
          );
        } else if (
          args.livePracticeScores.length >= 1 &&
          args.livePracticeMissingOrEmptyCount >= 1
        ) {
          mismatches.push(
            `Phát hiện nhiều vùng điểm Thực hành Checkpoint không đồng nhất trên LMS (có vùng có điểm và vùng bị trống)`
          );
        }

        if (args.liveTheoryScores.length > 0) {
          for (const liveLt of args.liveTheoryScores) {
            for (const expLt of expectedLtScores) {
              if (
                !safeIsCpScoreEquivLiveSc(liveLt, expLt, {
                  allowLegacy1dpRounding: allowLegacy1dpLt,
                })
              ) {
                mismatches.push(
                  `Lý thuyết trên LMS hiện là ${safeFormatCpScoreDisplaySc(liveLt)}/5.0 nhưng bản đã duyệt ghi ${safeFormatCpScoreDisplaySc(expLt)}/5.0`
                );
              }
            }
            if (expectedLtScores.length === 0 && headerLtExplicitPending && liveLt > 0) {
              mismatches.push(
                `Lý thuyết trên LMS hiện đã có điểm ${safeFormatCpScoreDisplaySc(liveLt)}/5.0 nhưng bản đã duyệt ghi chưa nhập`
              );
            }
          }
        } else if (
          args.checkMissingTheoryWhenEmpty &&
          expectedLtScores.length > 0 &&
          params.desiredCpDataVal?.userEditedTheory !== true &&
          params.desiredCpDataVal?.slotTheoryScore !== null
        ) {
          mismatches.push(
            `Không tìm thấy điểm Lý thuyết trên LMS (thiếu trường/vùng điểm hoặc đã bị xóa trống) nhưng bản đã duyệt ghi ${safeFormatCpScoreDisplaySc(expectedLtScores[0])}/5.0`
          );
        }

        if (args.livePracticeScores.length > 0) {
          for (const liveTh of args.livePracticeScores) {
            for (const expTh of expectedThScores) {
              if (
                !safeIsCpScoreEquivLiveSc(liveTh, expTh, {
                  allowLegacy1dpRounding: allowLegacy1dpTh,
                })
              ) {
                mismatches.push(
                  `Thực hành trên LMS hiện là ${safeFormatCpScoreDisplaySc(liveTh)}/5.0 nhưng bản đã duyệt ghi ${safeFormatCpScoreDisplaySc(expTh)}/5.0`
                );
              }
            }
            if (expectedThScores.length === 0 && headerThExplicitPending && liveTh > 0) {
              mismatches.push(
                `Thực hành trên LMS hiện đã có điểm ${safeFormatCpScoreDisplaySc(liveTh)}/5.0 nhưng bản đã duyệt ghi chưa nhập`
              );
            }
          }
        } else if (
          args.checkMissingPracticeWhenEmpty &&
          expectedThScores.length > 0 &&
          params.desiredCpDataVal?.userEditedPractice !== true &&
          params.desiredCpDataVal?.slotPracticeScore !== null
        ) {
          mismatches.push(
            `Không tìm thấy điểm Thực hành trên LMS (thiếu trường/vùng điểm hoặc đã bị xóa trống) nhưng bản đã duyệt ghi ${safeFormatCpScoreDisplaySc(expectedThScores[0])}/5.0`
          );
        }
        return mismatches;
      };

      // Source 1: Live captured GetClassById payload(s) (slots -> studentAttendance -> commentByAreas)
      // [L10 v3.9.40] Enforce unique slot matching (.filter), explicit `studentAttendance: null` /
      // `slots: null` fail-closed handling, and a per-(slotNum, student) sticky Checkpoint drift latch
      // that ONLY a complete, unambiguous matching payload for that exact slot & student can clear.
      const findMatchingSlotsForNumber = (slotsList: any[], targetSlotNum: number): any[] => {
        const allLackIdx = slotsList.every((s: any) => !s || typeof s.index !== "number");
        return slotsList.filter((s: any, idx: number) => {
          if (!s || typeof s !== "object") return false;
          if (typeof s.index === "number" && Number.isFinite(s.index)) return s.index + 1 === targetSlotNum;
          if (typeof s.sessionNumber === "number" && Number.isFinite(s.sessionNumber)) {
            return s.sessionNumber === targetSlotNum;
          }
          if (typeof s.slotNumber === "number" && Number.isFinite(s.slotNumber)) {
            return s.slotNumber === targetSlotNum;
          }
          return allLackIdx && idx + 1 === targetSlotNum;
        });
      };

      const livePayload = capturedIdentity.latestClassPayload;
      if (livePayload && Array.isArray(livePayload.slots)) {
        const mergedMatchedSlots = findMatchingSlotsForNumber(livePayload.slots, params.slotNum);
        if (mergedMatchedSlots.length > 1) {
          return {
            ok: false,
            demoteToDraft: true,
            reason: `[Identity Guard] Phát hiện ${mergedMatchedSlots.length} buổi học trùng số thứ tự Buổi #${params.slotNum} trên LMS. Đã chặn lưu nhận xét và hạ về DRAFT để kiểm tra lại.`,
          };
        }
      }

      const { resolvedLmsId } = resolveTargetLmsStudentIdForLiveGuard(
        params.targetStudentId,
        params.studentRow
      );
      const targetSlug = toIdentityLookupSlug(params.targetStudentName);
      const latchStudentKey = resolvedLmsId
        ? isHexObjectId24(resolvedLmsId)
          ? resolvedLmsId.toLowerCase()
          : resolvedLmsId
        : params.targetStudentId;
      const latchKey = `${params.slotNum}:${latchStudentKey}`;
      let latchedDriftReason: string | null =
        capturedIdentity.stickyCheckpointDriftBySlotAndStudent.get(latchKey) || null;
      if (!latchedDriftReason && isCheckpointCase && capturedIdentity.stickyNullSlotsLatched) {
        latchedDriftReason = `[Checkpoint Score Drift] Danh sách buổi học Checkpoint (slots) tại Buổi #${params.slotNum} trên LMS đã trả về null trước đó và chưa có dữ liệu đầy đủ thay thế. Đã chặn lưu nhận xét và hạ về DRAFT — vui lòng đồng bộ lại điểm rồi thử lại.`;
      }
      if (
        !latchedDriftReason &&
        isCheckpointCase &&
        capturedIdentity.stickyNullAttendanceSlots.has(params.slotNum)
      ) {
        latchedDriftReason = `[Checkpoint Score Drift] Danh sách điểm danh Checkpoint (studentAttendance) tại Buổi #${params.slotNum} trên LMS đã trả về null trước đó và chưa có dữ liệu đầy đủ thay thế. Đã chặn lưu nhận xét và hạ về DRAFT — vui lòng đồng bộ lại điểm rồi thử lại.`;
      }

      const snapshotsToInspect =
        observedClassPayloadsThisRun.length > 0
          ? observedClassPayloadsThisRun
          : livePayload
            ? [
                {
                  payload: livePayload,
                  courseAreaMetaMap: collectPlaywrightCourseAreaMetaMap(livePayload, params.slotNum),
                },
              ]
            : [];

      let observedPwLiveHasScore = false;
      let observedPwLiveLt: number | null = null;
      let observedPwLiveTh: number | null = null;
      let observedPwLiveQuestions: boolean[] | null = null;
      let observedPwHasSchemaCpArea = false;
      let observedPwAnyPayloadForStudent = false;
      let pendingWriteModeConflict: {
        reason: string;
        demoteToDraft: boolean;
        errorCode?: string;
        checkpointScoreConflict?: CheckpointScoreConflictDetail;
      } | null = null;
      let approvedWritePlanFromPayload: {
        practiceScore: number;
        theoryScore: number;
        theoryQuestionResults: boolean[];
      } | null = null;

      for (const snap of snapshotsToInspect) {
        const snapPayload = snap.payload;
        if (!isPlainJsonObject(snapPayload)) continue;

        const hasExplicitNullSlots =
          Object.prototype.hasOwnProperty.call(snapPayload, "slots") &&
          snapPayload.slots === null;
        if (hasExplicitNullSlots) {
          capturedIdentity.stickyNullSlotsLatched = true;
          if (isCheckpointCase && !latchedDriftReason) {
            const nullSlotMismatches = evaluateScoreSets({
              liveTheoryScores: [],
              livePracticeScores: [],
              liveTheoryMissingOrEmptyCount: 1,
              livePracticeMissingOrEmptyCount: 1,
              checkMissingTheoryWhenEmpty: true,
              checkMissingPracticeWhenEmpty: true,
            });
            const suffix =
              nullSlotMismatches.length > 0 ? ` (${nullSlotMismatches.join("; ")})` : "";
            latchedDriftReason = `[Checkpoint Score Drift] Danh sách buổi học Checkpoint (slots) tại Buổi #${params.slotNum} trên LMS trả về null${suffix}. Đã chặn lưu nhận xét và hạ về DRAFT — vui lòng đồng bộ lại điểm rồi thử lại.`;
          }
          continue;
        }

        if (!Array.isArray(snapPayload.slots)) {
          // Omitted `slots` (`undefined`) is a partial payload — never clears an active drift latch.
          continue;
        }

        const matchedSlots = findMatchingSlotsForNumber(snapPayload.slots, params.slotNum);
        if (matchedSlots.length > 1) {
          return {
            ok: false,
            demoteToDraft: true,
            reason: `[Identity Guard] Phát hiện ${matchedSlots.length} buổi học trùng số thứ tự Buổi #${params.slotNum} trên LMS. Đã chặn lưu nhận xét và hạ về DRAFT để kiểm tra lại.`,
          };
        }

        if (matchedSlots.length === 0) {
          // Partial follow-up (`slots: []` or only other slots) — never clears an active drift latch.
          continue;
        }

        const matchedSlot = matchedSlots[0];
        const hasExplicitNullAttendance =
          Object.prototype.hasOwnProperty.call(matchedSlot, "studentAttendance") &&
          matchedSlot.studentAttendance === null;
        if (hasExplicitNullAttendance) {
          capturedIdentity.stickyNullAttendanceSlots.add(params.slotNum);
          if (isCheckpointCase && !latchedDriftReason) {
            const nullAttMismatches = evaluateScoreSets({
              liveTheoryScores: [],
              livePracticeScores: [],
              liveTheoryMissingOrEmptyCount: 1,
              livePracticeMissingOrEmptyCount: 1,
              checkMissingTheoryWhenEmpty: true,
              checkMissingPracticeWhenEmpty: true,
            });
            const suffix =
              nullAttMismatches.length > 0 ? ` (${nullAttMismatches.join("; ")})` : "";
            latchedDriftReason = `[Checkpoint Score Drift] Danh sách điểm danh Checkpoint (studentAttendance) tại Buổi #${params.slotNum} trên LMS trả về null${suffix}. Đã chặn lưu nhận xét và hạ về DRAFT — vui lòng đồng bộ lại điểm, tạo lại nhận xét rồi duyệt lại.`;
          }
          continue;
        }

        if (!Array.isArray(matchedSlot.studentAttendance)) {
          // Omitted `studentAttendance` (`undefined`) is a partial payload — never clears an active drift latch.
          continue;
        }

        const matchedAtts = matchedSlot.studentAttendance.filter((att: any) => {
          if (!att || typeof att !== "object") return false;
          const attStuId = String(att?.student?.id || att?.student?._id || att?.studentId || "").trim();
          if (resolvedLmsId) {
            return isSameLmsIdValue(attStuId, resolvedLmsId);
          }
          const attStuName = String(att?.student?.fullName || att?.fullName || "").trim();
          return Boolean(targetSlug && toIdentityLookupSlug(attStuName) === targetSlug);
        });

        if (matchedAtts.length > 1) {
          return {
            ok: false,
            demoteToDraft: true,
            reason: `[Identity Guard] Phát hiện ${matchedAtts.length} bản ghi điểm danh trùng nhau tại Buổi #${params.slotNum} cho học viên '${params.targetStudentName}'. Đã chặn lưu nhận xét.`,
          };
        }

        if (matchedAtts.length === 1) {
          const liveAtt = matchedAtts[0];
          const hasExplicitNullAreas =
            Object.prototype.hasOwnProperty.call(liveAtt, "commentByAreas") &&
            liveAtt.commentByAreas === null;
          if (Array.isArray(liveAtt.commentByAreas)) {
            const existingAreas: any[] = liveAtt.commentByAreas;
            const hasCpAreaInPayload = existingAreas.some((a: any) => {
              const t = String(a?.type || "").trim().toUpperCase();
              return t === "CHECKPOINT" || t === "NUMBER" || t === "RATE" || Boolean(a?.checkpoint);
            });
            if (hasCpAreaInPayload) isCheckpointCase = true;

            if (isCheckpointCase) {
              const metaMap = snap.courseAreaMetaMap;
              const liveTheoryScores: number[] = [];
              const livePracticeScores: number[] = [];
              let liveTheoryMissingOrEmptyCount = 0;
              let livePracticeMissingOrEmptyCount = 0;

              for (const area of existingAreas) {
                if (!area || typeof area !== "object") continue;
                const areaType = String(area?.type || "").trim().toUpperCase();
                const areaId = String(area?.commentAreaId || area?.id || "").trim();
                const meta = areaId ? metaMap.get(areaId.toLowerCase()) : undefined;
                const areaTitle = String(
                  area?.commentArea?.name ||
                    area?.commentArea?.title ||
                    area?.name ||
                    area?.title ||
                    meta?.name ||
                    ""
                );

                if (area?.checkpoint && typeof area.checkpoint === "object") {
                  const rawLt = area.checkpoint.checkpointScore;
                  const rawTh = area.checkpoint.practiceScore;
                  if (rawLt !== undefined && rawLt !== null && String(rawLt).trim() !== "") {
                    const normLt = safeNormalizeCheckpointAutoScaleTo5(rawLt);
                    if (normLt !== null) liveTheoryScores.push(normLt);
                    else liveTheoryMissingOrEmptyCount++;
                  } else {
                    liveTheoryMissingOrEmptyCount++;
                  }
                  if (rawTh !== undefined && rawTh !== null && String(rawTh).trim() !== "") {
                    const normTh = safeNormalizeCheckpointAutoScaleTo5(rawTh);
                    if (normTh !== null) livePracticeScores.push(normTh);
                    else livePracticeMissingOrEmptyCount++;
                  } else {
                    livePracticeMissingOrEmptyCount++;
                  }
                } else if (areaType === "CHECKPOINT") {
                  if (area?.content && typeof area.content === "string") {
                    const ltMatch = area.content.match(
                      /Điểm\s*(?:trắc\s*nghiệm|lý\s*thuyết)\s*:\s*(\d+(?:[.,]\d+)?)/i
                    );
                    const thMatch = area.content.match(
                      /Điểm\s*thực\s*hành\s*:\s*(\d+(?:[.,]\d+)?)/i
                    );
                    const normLt = ltMatch ? safeNormalizeCheckpointAutoScaleTo5(ltMatch[1]) : null;
                    const normTh = thMatch ? safeNormalizeCheckpointAutoScaleTo5(thMatch[1]) : null;
                    if (normLt !== null) liveTheoryScores.push(normLt);
                    else liveTheoryMissingOrEmptyCount++;
                    if (normTh !== null) livePracticeScores.push(normTh);
                    else livePracticeMissingOrEmptyCount++;
                  } else {
                    liveTheoryMissingOrEmptyCount++;
                    livePracticeMissingOrEmptyCount++;
                  }
                } else if (areaType === "NUMBER") {
                  const isTheoryNum = /lý\s*thuyết|trắc\s*nghiệm|theory/i.test(areaTitle);
                  const isPracticeNum = !isTheoryNum && /thực\s*hành|practice/i.test(areaTitle);
                  const rawGrade = area?.grade;
                  const hasRaw =
                    rawGrade !== undefined && rawGrade !== null && String(rawGrade).trim() !== "";
                  const normNum = hasRaw ? safeNormalizeCheckpointAutoScaleTo5(rawGrade) : null;
                  if (isTheoryNum) {
                    if (normNum !== null) liveTheoryScores.push(normNum);
                    else liveTheoryMissingOrEmptyCount++;
                  } else if (isPracticeNum) {
                    if (normNum !== null) livePracticeScores.push(normNum);
                    else livePracticeMissingOrEmptyCount++;
                  }
                }
              }

              const payloadMismatches = evaluateScoreSets({
                liveTheoryScores,
                livePracticeScores,
                liveTheoryMissingOrEmptyCount,
                livePracticeMissingOrEmptyCount,
                checkMissingTheoryWhenEmpty: true,
                checkMissingPracticeWhenEmpty: true,
              });
              const hasInternalConflict =
                (liveTheoryScores.length > 1 &&
                  Math.max(...liveTheoryScores) - Math.min(...liveTheoryScores) > 0.011) ||
                (liveTheoryScores.length >= 1 && liveTheoryMissingOrEmptyCount >= 1) ||
                (livePracticeScores.length > 1 &&
                  Math.max(...livePracticeScores) - Math.min(...livePracticeScores) > 0.011) ||
                (livePracticeScores.length >= 1 && livePracticeMissingOrEmptyCount >= 1);
              const existingCpInSnap = existingAreas.find(
                (a: any) =>
                  a &&
                  typeof a === "object" &&
                  (String(a?.type || "").trim().toUpperCase() === "CHECKPOINT" || Boolean(a?.checkpoint))
              );
              const snapQs = Array.isArray(existingCpInSnap?.checkpoint?.checkpointQuestions)
                ? existingCpInSnap.checkpoint.checkpointQuestions
                : [];
              const snapLiveQs =
                snapQs.length > 0 &&
                snapQs.length <= 50 &&
                snapQs.every((q: any) => typeof q?.result === "boolean")
                  ? snapQs.map((q: any) => q.result as boolean)
                  : null;
              const snapHasSchemaCpArea = Boolean(
                existingCpInSnap ||
                  (Array.isArray(snapPayload?.courseProcess?.checkpointSessions) &&
                    snapPayload.courseProcess.checkpointSessions.some(
                      (cs: any) =>
                        Number(cs?.session) === params.slotNum && Boolean(cs?.checkpointCommentArea)
                    ))
              );
              observedPwAnyPayloadForStudent = true;
              observedPwHasSchemaCpArea = observedPwHasSchemaCpArea || snapHasSchemaCpArea;
              observedPwLiveHasScore = liveTheoryScores.length > 0 || livePracticeScores.length > 0;
              observedPwLiveLt = liveTheoryScores.length > 0 ? liveTheoryScores[0] : null;
              observedPwLiveTh = livePracticeScores.length > 0 ? livePracticeScores[0] : null;
              observedPwLiveQuestions = snapLiveQs;

              const writeModeEval = !hasInternalConflict
                ? evaluatePwCheckpointWriteMode({
                    hasLiveScore: observedPwLiveHasScore,
                    liveLt: observedPwLiveLt,
                    liveTh: observedPwLiveTh,
                    liveQuestions: observedPwLiveQuestions,
                    hasSchemaOrDomControls: snapHasSchemaCpArea,
                    expectedQuestionCount: snapLiveQs?.length || safeDefaultCpQuestionCountSc,
                  })
                : ({ handled: false } as const);

              if (writeModeEval.handled) {
                if (writeModeEval.ok) {
                  approvedWritePlanFromPayload = writeModeEval.writePlan;
                  pendingWriteModeConflict = null;
                  latchedDriftReason = null;
                  capturedIdentity.stickyNullSlotsLatched = false;
                  capturedIdentity.stickyNullAttendanceSlots.delete(params.slotNum);
                } else {
                  approvedWritePlanFromPayload = null;
                  pendingWriteModeConflict = {
                    reason: writeModeEval.reason,
                    demoteToDraft: writeModeEval.demoteToDraft,
                    errorCode: writeModeEval.errorCode,
                    checkpointScoreConflict: writeModeEval.checkpointScoreConflict,
                  };
                  latchedDriftReason = null;
                }
              } else if (payloadMismatches.length > 0) {
                pendingWriteModeConflict = null;
                latchedDriftReason = `[Checkpoint Score Drift] Điểm Kiểm tra Checkpoint của '${params.targetStudentName}' trên LMS đã thay đổi hoặc bị xóa (${payloadMismatches.join("; ")}). Đã chặn lưu nhận xét và hạ về DRAFT — vui lòng đồng bộ lại điểm, tạo lại nhận xét rồi duyệt lại.`;
              } else {
                pendingWriteModeConflict = null;
                const needsLiveLt =
                  expectedLtScores.length > 0 &&
                  params.desiredCpDataVal?.userEditedTheory !== true &&
                  params.desiredCpDataVal?.slotTheoryScore !== null;
                const needsLiveTh =
                  expectedThScores.length > 0 &&
                  params.desiredCpDataVal?.userEditedPractice !== true &&
                  params.desiredCpDataVal?.slotPracticeScore !== null;
                const hasCompleteUnambiguousMatch =
                  (!needsLiveLt ||
                    (liveTheoryScores.length > 0 && liveTheoryMissingOrEmptyCount === 0)) &&
                  (!needsLiveTh ||
                    (livePracticeScores.length > 0 && livePracticeMissingOrEmptyCount === 0)) &&
                  (needsLiveLt || needsLiveTh || existingAreas.length > 0);
                if (hasCompleteUnambiguousMatch) {
                  latchedDriftReason = null;
                  capturedIdentity.stickyNullSlotsLatched = false;
                  capturedIdentity.stickyNullAttendanceSlots.delete(params.slotNum);
                }
              }
            } else {
              capturedIdentity.stickyNullSlotsLatched = false;
              capturedIdentity.stickyNullAttendanceSlots.delete(params.slotNum);
            }
          } else if (hasExplicitNullAreas && isCheckpointCase) {
            const nullAreaMismatches = evaluateScoreSets({
              liveTheoryScores: [],
              livePracticeScores: [],
              liveTheoryMissingOrEmptyCount: 1,
              livePracticeMissingOrEmptyCount: 1,
              checkMissingTheoryWhenEmpty: true,
              checkMissingPracticeWhenEmpty: true,
            });
            if (nullAreaMismatches.length > 0) {
              latchedDriftReason =
                latchedDriftReason ||
                `[Checkpoint Score Drift] Vùng điểm Checkpoint (commentByAreas) của '${params.targetStudentName}' trên LMS đã bị xóa trống (null) (${nullAreaMismatches.join("; ")}). Đã chặn lưu nhận xét và hạ về DRAFT — vui lòng đồng bộ lại điểm, tạo lại nhận xét rồi duyệt lại.`;
            }
          }
          // Omitted `commentByAreas` (`undefined`) is a partial payload — never clears an active drift latch.
        } else if (isCheckpointCase && hasScoreExpectation) {
          const missingRecordMismatches = evaluateScoreSets({
            liveTheoryScores: [],
            livePracticeScores: [],
            liveTheoryMissingOrEmptyCount: 1,
            livePracticeMissingOrEmptyCount: 1,
            checkMissingTheoryWhenEmpty: true,
            checkMissingPracticeWhenEmpty: true,
          });
          if (missingRecordMismatches.length > 0) {
            latchedDriftReason =
              latchedDriftReason ||
              `[Checkpoint Score Drift] Không tìm thấy bản ghi điểm danh Checkpoint của '${params.targetStudentName}' tại Buổi #${params.slotNum} trên LMS (${missingRecordMismatches.join("; ")}). Đã chặn lưu nhận xét và hạ về DRAFT.`;
          }
        }
      }

      if (pendingWriteModeConflict) {
        return {
          ok: false,
          demoteToDraft: pendingWriteModeConflict.demoteToDraft,
          reason: pendingWriteModeConflict.reason,
          ...(pendingWriteModeConflict.errorCode
            ? { errorCode: pendingWriteModeConflict.errorCode }
            : {}),
          ...(pendingWriteModeConflict.checkpointScoreConflict
            ? { checkpointScoreConflict: pendingWriteModeConflict.checkpointScoreConflict }
            : {}),
        };
      }

      if (latchedDriftReason) {
        capturedIdentity.stickyCheckpointDriftBySlotAndStudent.set(latchKey, latchedDriftReason);
        return {
          ok: false,
          demoteToDraft: true,
          reason: latchedDriftReason,
        };
      }
      capturedIdentity.stickyCheckpointDriftBySlotAndStudent.delete(latchKey);

      // Source 2: Live modal DOM LT/TH inspection (+ Phương án 1 write eligibility when modal is open)
      if (params.includeDom && params.dialogLoc && isCheckpointCase) {
        const modalControls = await inspectPlaywrightCheckpointModalControls(params.dialogLoc);
        const hasDomWriteControls =
          modalControls.practiceInputCount === 1 &&
          modalControls.theoryCheckboxGlobalIndices.length > 0;
        const domScores = await readModalDomCheckpointLtTh(params.dialogLoc);

        if (!params.alreadyAppliedCheckpointWrite) {
          const domThVal =
            hasDomWriteControls && modalControls.practiceCurrentValue.trim() !== ""
              ? safeNormalizeCheckpointAutoScaleTo5(modalControls.practiceCurrentValue)
              : domScores.practiceScores.length > 0
                ? domScores.practiceScores[0]
                : null;
          const domCheckedAny =
            hasDomWriteControls && modalControls.theoryCheckboxStates.some((v) => v === true);
          const domLtVal =
            hasDomWriteControls && (domCheckedAny || domThVal !== null)
              ? safeComputeTheoryScoreFromQuestionsSc(modalControls.theoryCheckboxStates)
              : domScores.theoryScores.length > 0
                ? domScores.theoryScores[0]
                : null;
          const domHasScore = domThVal !== null || domCheckedAny || domScores.theoryScores.length > 0;

          const effectiveHasLiveScore = observedPwAnyPayloadForStudent
            ? observedPwLiveHasScore || domHasScore
            : domHasScore;
          const effectiveLiveLt =
            observedPwLiveLt !== null ? observedPwLiveLt : domLtVal;
          const effectiveLiveTh =
            observedPwLiveTh !== null ? observedPwLiveTh : domThVal;
          const effectiveLiveQuestions =
            observedPwLiveQuestions ??
            (hasDomWriteControls && domHasScore ? modalControls.theoryCheckboxStates : null);

          const domWriteModeEval = evaluatePwCheckpointWriteMode({
            hasLiveScore: effectiveHasLiveScore,
            liveLt: effectiveLiveLt,
            liveTh: effectiveLiveTh,
            liveQuestions: effectiveLiveQuestions,
            hasSchemaOrDomControls: observedPwHasSchemaCpArea || hasDomWriteControls,
            expectedQuestionCount: hasDomWriteControls
              ? modalControls.theoryCheckboxGlobalIndices.length
              : observedPwLiveQuestions?.length || safeDefaultCpQuestionCountSc,
          });
          if (domWriteModeEval.handled) {
            if (!domWriteModeEval.ok) {
              return {
                ok: false,
                demoteToDraft: domWriteModeEval.demoteToDraft,
                reason: domWriteModeEval.reason,
                ...(domWriteModeEval.errorCode ? { errorCode: domWriteModeEval.errorCode } : {}),
                ...(domWriteModeEval.checkpointScoreConflict
                  ? { checkpointScoreConflict: domWriteModeEval.checkpointScoreConflict }
                  : {}),
              };
            }
            return {
              ok: true,
              writePlan: hasDomWriteControls ? domWriteModeEval.writePlan : null,
            };
          }
        }

        if (domScores.foundAnyExplicitInput) {
          const domMismatches = evaluateScoreSets({
            liveTheoryScores: domScores.theoryScores,
            livePracticeScores: domScores.practiceScores,
            liveTheoryMissingOrEmptyCount: domScores.theoryEmptyCount,
            livePracticeMissingOrEmptyCount: domScores.practiceEmptyCount,
            checkMissingTheoryWhenEmpty:
              domScores.theoryScores.length > 0 || domScores.theoryEmptyCount > 0,
            checkMissingPracticeWhenEmpty:
              domScores.practiceScores.length > 0 || domScores.practiceEmptyCount > 0,
          });
          if (domMismatches.length > 0) {
            return {
              ok: false,
              demoteToDraft: true,
              reason: `[Checkpoint Score Drift] Điểm Kiểm tra Checkpoint trên giao diện LMS của '${params.targetStudentName}' đã thay đổi hoặc bị xóa (${domMismatches.join("; ")}). Đã chặn bấm Save và hạ về DRAFT — vui lòng đồng bộ lại điểm, tạo lại nhận xét rồi duyệt lại.`,
            };
          }
        }
      }

      return { ok: true, writePlan: approvedWritePlanFromPayload };
    };

    if (typeof markSaveCommentsSessionRunning === "function") {
      markSaveCommentsSessionRunning(classId, sessionId, true);
    }

    try {
      // 2. Ensure authenticated on LMS
      await authService.ensureAuthenticated("LMS");

      // 3. Open class drawer
      await LmsHelpers.openClassDrawer(page, classCode);

      // 4. Navigate to Comments tab in drawer
      await LmsHelpers.switchDrawerTab(page, SELECTORS.tabs.comments);
      await page.waitForTimeout(700);
      await interceptor.dismissForbiddenToast();

      const drawer = page
        .locator('div[aria-labelledby="class-detail"], .MuiDrawer-paperAnchorRight')
        .first();

      // 5. Select target slot in carousel and STRICTLY verify it becomes .active
      // e.g. "VT-C4K-GA38_SESS_10" -> slotNumber = 10 -> slotIndex = 9
      const slotMatch = sessionId.match(/(\d+)(?!.*\d)/);
      const slotNumber = slotMatch ? parseInt(slotMatch[1], 10) : 1;
      const slotIndex = Math.max(0, slotNumber - 1);

      const slotItem = drawer
        .locator(`[id="class-comments-slot-carousel-${slotIndex}"]`)
        .first();

      await slotItem.waitFor({ state: "attached", timeout: 10000 });

      const slotClassAttr = (await slotItem.getAttribute("class").catch(() => "")) || "";
      if (slotClassAttr.includes("disabled")) {
        throw new Error(
          `Buổi học số ${slotNumber} (#${slotNumber}) đang bị khóa (disabled) trên LMS, chưa thể nhập nhận xét.`
        );
      }

      let isSlotActive = await slotItem
        .evaluate((el) => el.classList.contains("active"))
        .catch(() => false);

      if (!isSlotActive) {
        const infoContainer = slotItem.locator(".info-container").first();
        for (let attempt = 1; attempt <= 3 && !isSlotActive; attempt++) {
          await slotItem.scrollIntoViewIfNeeded().catch(() => {});
          await page.waitForTimeout(200);

          if (await infoContainer.isVisible().catch(() => false)) {
            await infoContainer.click({ force: true });
          } else {
            await slotItem.click({ force: true });
          }

          await page.waitForTimeout(1200);
          isSlotActive = await slotItem
            .evaluate((el) => el.classList.contains("active"))
            .catch(() => false);
        }
      }

      if (!isSlotActive) {
        throw new Error(
          `Không thể kích hoạt Buổi học số ${slotNumber} (#${slotNumber}) trên LMS (slot chưa chuyển sang trạng thái active). Đã hủy thao tác để tránh ghi nhầm sang buổi học khác!`
        );
      }

      jobLogRepo.add({
        jobId,
        jobType: "SAVE_COMMENTS",
        classId,
        sessionId,
        level: "INFO",
        message: `Đã chọn và xác nhận kích hoạt đúng Buổi #${slotNumber} (slotIndex=${slotIndex}) trên LMS.`,
      });

      // Wait for student table to be loaded
      const studentTable = drawer.locator('.comment-list-table table, table').first();
      await studentTable.waitFor({ state: "visible", timeout: 10000 }).catch(() => {});
      await page.waitForTimeout(250);

      // 5.5. Automatically fill Slot Summary (Title + Key Knowledge) and Slot Homework (Homework Brief)
      try {
        let resolvedTopic = (options.topic || "").trim();
        let resolvedKeyKnowledge = Array.isArray(options.keyKnowledge)
          ? options.keyKnowledge.map((k) => String(k || "").trim()).filter(Boolean)
          : [];
        let resolvedHomeworkBrief = (options.homeworkBrief || "").trim();

        if (
          (!resolvedTopic || resolvedKeyKnowledge.length === 0 || !resolvedHomeworkBrief) &&
          typeof getCoursesSyllabus === "function"
        ) {
          const { syllabusList, classOverrides } = getStrictSyllabusConfigForOutgoingMetaSc();
          const matchedCourse = safeResolveCourseSyllabusSc
            ? safeResolveCourseSyllabusSc(classCode, syllabusList, classOverrides).course
            : (() => {
                const upperClassCode = classCode.trim().toUpperCase();
                const isClassLego = safeIsLegoRoboticsClassCode(upperClassCode);
                const segments = upperClassCode.split(/[^A-Z0-9]+/).filter(Boolean);
                return [...syllabusList]
                  .sort(
                    (a, b) =>
                      String(b?.courseCode || "").length - String(a?.courseCode || "").length
                  )
                  .find((c) => {
                    const code = String(c?.courseCode || "").trim().toUpperCase();
                    if (!code) return false;
                    if (isClassLego && !safeIsLegoRoboticsClassCode(code)) return false;
                    if (upperClassCode === code) return true;
                    const escaped = code.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
                    const tokenRe = new RegExp(`^${escaped}(?:$|\\d+$)`);
                    return segments.some((seg) => tokenRe.test(seg));
                  });
              })();
          const matchedSess = matchedCourse?.sessions?.find((s) => s.sessionNumber === slotNumber);
          const isUnverifiedSyllabus = Boolean(
            matchedCourse && safeIsSyllabusPendingSc(matchedCourse, matchedSess)
          );
          if (matchedSess && !isUnverifiedSyllabus) {
            if (!resolvedTopic && matchedSess.topic) {
              resolvedTopic = String(matchedSess.topic).trim();
            }
            if (resolvedKeyKnowledge.length === 0 && Array.isArray(matchedSess.keyKnowledge)) {
              resolvedKeyKnowledge = matchedSess.keyKnowledge
                .map((k) => String(k || "").trim())
                .filter(Boolean);
            }
            const sessHw = (matchedSess as any).homeworkBrief || (matchedSess as any).homeworkSummary;
            if (!resolvedHomeworkBrief && sessHw) {
              resolvedHomeworkBrief = String(sessHw).trim();
            }
          }
        }

        const summaryLines: string[] = [];
        if (resolvedTopic) {
          const formattedTitle = /^(?:BÀI|BUỔI)\s+\d+/i.test(resolvedTopic)
            ? resolvedTopic.toUpperCase()
            : `BÀI ${slotNumber}: ${resolvedTopic.toUpperCase()}`;
          summaryLines.push(formattedTitle);
        }
        for (const kItem of resolvedKeyKnowledge) {
          summaryLines.push(kItem);
        }

        const homeworkLines: string[] = resolvedHomeworkBrief ? [resolvedHomeworkBrief] : [];

        const fillSlotSection = async (sectionLabel: "Summary" | "Homework", targetLines: string[]) => {
          if (targetLines.length === 0) return;
          // Exclude any container that wraps the Drawer's top [role="tablist"] (which also has a "Homework" tab)
          const sectionCard = drawer
            .locator(
              `div:has(> div > div > div > span:text-is("${sectionLabel}")):not(:has([role="tablist"])):not(:has([role="tab"]))`
            )
            .first();
          const hasSection = await sectionCard.isVisible().catch(() => false);
          if (!hasSection) return;
          const isTabHeaderMatch = await sectionCard
            .evaluate((el) =>
              Boolean(
                el.closest('[role="tablist"]') ||
                  el.querySelector('[role="tablist"], [role="tab"]')
              )
            )
            .catch(() => false);
          if (isTabHeaderMatch) return;

          const expandMoreIcon = sectionCard.locator('[data-testid="ExpandMoreIcon"]').first();
          if (await expandMoreIcon.isVisible().catch(() => false)) {
            await expandMoreIcon.click({ force: true }).catch(() => {});
            await page.waitForTimeout(400);
          }

          const sectionBody = sectionCard.locator("> div").nth(1);
          if (!(await sectionBody.isVisible().catch(() => false))) return;

          const existingBodyText = (await sectionBody.innerText().catch(() => ""))
            .replace(/\s+/g, " ")
            .trim();
          const expectedBodyText = targetLines.join(" ").replace(/\s+/g, " ").trim();

          if (existingBodyText === expectedBodyText) {
            return;
          }

          const clickableArea = sectionBody.locator("> div > div").first();
          await clickableArea.scrollIntoViewIfNeeded().catch(() => {});
          await clickableArea.click({ force: true });
          await page.waitForTimeout(450);

          const inlineEditor = sectionBody.locator('.ql-editor[contenteditable="true"]').first();
          if (!(await inlineEditor.isVisible().catch(() => false))) {
            await clickableArea.click({ force: true }).catch(() => {});
            await page.waitForTimeout(450);
          }
          if (await inlineEditor.isVisible().catch(() => false)) {
            await inlineEditor.click({ force: true }).catch(() => {});
            await inlineEditor.evaluate((el, linesToFill: string[]) => {
              if (
                typeof document !== "undefined" &&
                typeof (el as HTMLElement).replaceChildren === "function"
              ) {
                (el as HTMLElement).replaceChildren();
                for (const lineStr of linesToFill) {
                  const pEl = document.createElement("p");
                  pEl.appendChild(document.createTextNode(lineStr));
                  el.appendChild(pEl);
                }
              } else {
                el.textContent = linesToFill.join("\n");
              }
              el.dispatchEvent(new Event("input", { bubbles: true }));
              el.dispatchEvent(new Event("change", { bubbles: true }));
              if (typeof (el as HTMLElement).blur === "function") {
                (el as HTMLElement).blur();
              }
            }, targetLines);

            // Trigger ClickAwayListener & auto-save (UpdateSlotComment) by clicking the student table header
            // outside the section card — NEVER click slotItem while it is already .active, because clicking an
            // active slot on MindX LMS toggles it back to .inactive and hides the entire student table!
            const slotSaveResPromise = page
              .waitForResponse(
                (res) => {
                  const url = res.url().toLowerCase();
                  if (!url.includes("graphql") && !url.includes("lms-api.mindx.edu.vn")) {
                    return false;
                  }
                  const postData = res.request().postData() || "";
                  return /UpdateSlotComment|updateSlot/i.test(postData);
                },
                { timeout: 6000 }
              )
              .catch(() => null);

            const outsideHeader = drawer.locator('th:has-text("student"), th:has-text("Comment")').first();
            if (await outsideHeader.isVisible().catch(() => false)) {
              await outsideHeader.click({ force: true, timeout: 2500 }).catch(() => {});
            }
            await page.waitForTimeout(250);
            if (await inlineEditor.isVisible().catch(() => false)) {
              await page
                .evaluate(() => {
                  const target =
                    document.querySelector('.comment-list-table th') ||
                    document.querySelector('[aria-labelledby="class-detail"]') ||
                    document.body;
                  if (target) {
                    target.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
                    target.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, cancelable: true }));
                    target.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
                  }
                })
                .catch(() => {});
            }
            const slotSaveRes = await slotSaveResPromise;
            await page.waitForTimeout(600);

            const afterBodyText = (await sectionBody.innerText().catch(() => ""))
              .replace(/\s+/g, " ")
              .trim();
            const apiOk = !slotSaveRes || (slotSaveRes.status() >= 200 && slotSaveRes.status() < 300);
            const domVerified = afterBodyText === expectedBodyText;

            if (apiOk && domVerified) {
              jobLogRepo.add({
                jobId,
                jobType: "SAVE_COMMENTS",
                classId,
                sessionId,
                level: "SUCCESS",
                message: `Đã tự động điền và xác minh mục ${sectionLabel} cho Buổi #${slotNumber} trên LMS.`,
              });
            } else {
              jobLogRepo.add({
                jobId,
                jobType: "SAVE_COMMENTS",
                classId,
                sessionId,
                level: "WARN",
                message: `Chưa thể xác minh mục ${sectionLabel} cho Buổi #${slotNumber} sau khi lưu trên LMS.`,
              });
            }
          }
        };

        await fillSlotSection("Summary", summaryLines);
        await fillSlotSection("Homework", homeworkLines);
      } catch (slotMetaErr) {
        if (isConfigFileCorruptErrorSc(slotMetaErr)) {
          throw slotMetaErr;
        }
        jobLogRepo.add({
          jobId,
          jobType: "SAVE_COMMENTS",
          classId,
          sessionId,
          level: "WARN",
          message: `Không thể tự động điền Summary/Homework cho buổi học: ${
            slotMetaErr instanceof Error ? slotMetaErr.message : String(slotMetaErr)
          }`,
        });
      }

      // Ensure the target slot is still .active after Summary/Homework auto-save before reading student rows (must throw if slot is missing or cannot be re-activated)
      const slotCountAfterMeta =
        typeof (slotItem as any).count === "function"
          ? await (slotItem as any).count().catch(() => 0)
          : 1;
      const stillActiveAfterMeta =
        slotCountAfterMeta > 0 &&
        (await slotItem.evaluate((el) => el.classList.contains("active")).catch(() => false));
      if (!stillActiveAfterMeta && typeof LmsHelpers?.ensureCommentsSlotReady === "function") {
        await LmsHelpers.ensureCommentsSlotReady(page, classCode, slotNumber, {
          reopenDrawerIfClosed: false,
          waitForTableMs: 5000,
        });
      }
      await studentTable.waitFor({ state: "visible", timeout: 8000 }).catch(() => {});

      const classRoster =
        typeof studentRepo.findByClass === "function"
          ? studentRepo.findByClass(classId, false) || []
          : [];

      const preSaveRetryEligibleIds = new Set<string>();
      const postSaveTimeoutReconcileIds = new Set<string>();
      const pendingBatchVerifyIds = new Set<string>();
      let lastProcessedWasTimeout = false;
      let detectedAnyCheckpointSession = false;

      const isWaitForResponseTimeoutError = (msg?: string): boolean => {
        if (!msg) return false;
        return /waitForResponse:\s*Timeout\b/i.test(msg);
      };

      const normalizeDomCandidateText = (rawStr: string): string =>
        String(rawStr || "")
          .replace(/[\u200B\uFEFF]/g, "")
          .normalize("NFC")
          .replace(/\s+/g, " ")
          .trim()
          .replace(/^-\s*(?:Đánh giá chung|General assessment|Nhận xét chung)\s*:\s*/i, "")
          .trim();

      const normalizeExpectedComment = (approvedTextVal: string) => {
        const commentText = approvedTextVal.replace(
          /^\s*\*\*[^*\n]+\*\*\s*\r?\n+(?=\s*[-•*]\s*\*\*Điểm mạnh)/i,
          ""
        );
        const expectedRawNorm = commentText
          .replace(/[\u200B\uFEFF]/g, "")
          .normalize("NFC")
          .replace(/\s+/g, " ")
          .trim();
        const expectedPlainNorm = safeNormalizeRawPlainTextForEval(commentText);
        return { commentText, expectedRawNorm, expectedPlainNorm };
      };

      const hasStudentRepoCheck = typeof studentRepo.findOne === "function";

      const checkEligibilityAndCas = (params: {
        targetStudentId: string;
        targetStudentName: string;
        approvedTextVal: string;
        approvedHashVal: string;
        fallbackStudent?: any;
        requireNonDraft: boolean;
      }):
        | { ok: true; latestRec?: SessionFeedbackRecord }
        | { ok: false; reason: string; demoteToDraft: boolean; latestRec?: SessionFeedbackRecord } => {
        const latestRec = getLatestFeedbackRecord(params.targetStudentId);
        const latestStu = hasStudentRepoCheck
          ? studentRepo.findOne(params.targetStudentId, classId)
          : params.fallbackStudent;
        const rosterOk =
          !hasStudentRepoCheck ||
          (Boolean(latestStu) &&
            (!latestStu?.classId || latestStu.classId === classId) &&
            latestStu?.isActive === 1);
        const att = latestRec?.attendanceStatus;
        const attOk =
          att === undefined || att === null || att === "PRESENT" || att === "LATE";

        if (!rosterOk || !attOk) {
          return {
            ok: false,
            demoteToDraft: Boolean(latestRec && latestRec.status !== "DRAFT"),
            latestRec,
            reason:
              "Học viên đã ngừng hoạt động hoặc chuyển sang vắng mặt trong lúc đang lưu.",
          };
        }

        const latestCpParsed = safeParseCheckpointDataJson(latestRec?.checkpointDataJson);
        const cpSnapshotDrift = Boolean(
          latestCpParsed?.approvedSnapshotHash &&
            !safeVerifyCheckpointHashSc(
              latestRec?.checkpointDataJson,
              latestCpParsed.approvedSnapshotHash,
              latestCpParsed.isLego ? "LEGO" : classCode
            )
        );

        if (
          latestRec &&
          (latestRec.contentHash !== params.approvedHashVal ||
            (latestRec.finalText || "") !== params.approvedTextVal ||
            cpSnapshotDrift ||
            (params.requireNonDraft && latestRec.status === "DRAFT") ||
            !verifyContentIntegrity(params.approvedTextVal, params.approvedHashVal))
        ) {
          return {
            ok: false,
            demoteToDraft: cpSnapshotDrift && latestRec.status !== "DRAFT",
            latestRec,
            reason: cpSnapshotDrift
              ? "Bảng điểm Checkpoint [ĐNL] đã bị thay đổi sau khi duyệt. Giữ nguyên trạng thái DRAFT."
              : "Nhận xét đã bị giáo viên chỉnh sửa thành bản nháp mới trong lúc đang lưu. Giữ nguyên trạng thái DRAFT.",
          };
        }

        return { ok: true, latestRec };
      };

      const closeModalSafely = async (modalLoc: any, settleWaitMs = 250) => {
        if (typeof page.keyboard?.press === "function") {
          await page.keyboard.press("Escape").catch(() => {});
        }
        await modalLoc.waitFor({ state: "hidden", timeout: 4000 }).catch(async () => {
          const backdrop = page.locator('.MuiBackdrop-root, [role="presentation"] > div').first();
          if (await backdrop.isVisible().catch(() => false)) {
            await backdrop.click({ force: true, position: { x: 20, y: 20 } }).catch(() => {});
          }
        });
        if (settleWaitMs > 0) {
          await page.waitForTimeout(settleWaitMs);
        }
      };

      const resolveRichEditorInDialog = async (dialogLoc: any, isCheckpointHint: boolean) => {
        const allRichEditors = dialogLoc.locator(
          '.ql-editor[contenteditable="true"], .ql-editor, .ck-content, [contenteditable="true"]'
        );
        let target = allRichEditors.first();
        if (isCheckpointHint && typeof (allRichEditors as any).count === "function") {
          const qlCount = await (allRichEditors as any).count().catch(() => 1);
          if (qlCount > 1) {
            const generalEditor = dialogLoc
              .locator(
                'div:has(> p:has-text("Đánh giá chung")) .ql-editor[contenteditable="true"], div:has(> label:has-text("Đánh giá chung")) .ql-editor[contenteditable="true"]'
              )
              .first();
            if (await generalEditor.isVisible().catch(() => false)) {
              target = generalEditor;
            } else if (typeof (allRichEditors as any).last === "function") {
              target = (allRichEditors as any).last();
            }
          }
        }
        return target;
      };

      const readDialogCommentCandidates = async (dialogLoc: any, isCheckpointHint: boolean) => {
        const candidates: string[] = [];
        let detectedCheckpoint = isCheckpointHint;
        let editorLoc = detectedCheckpoint
          ? await resolveRichEditorInDialog(dialogLoc, true)
          : dialogLoc.locator('.ql-editor[contenteditable="true"], .comment-content').first();
        let isVerifyEditorVisible = await editorLoc.isVisible().catch(() => false);
        if (isVerifyEditorVisible) {
          const editorReadback = await editorLoc.innerText().catch(() => "");
          if (editorReadback) candidates.push(editorReadback);
        }

        const cell2Loc = dialogLoc.locator("table tbody tr td:nth-child(2)").first();
        const cell2Visible = await cell2Loc.isVisible().catch(() => false);
        const cell2Readback = cell2Visible ? await cell2Loc.innerText().catch(() => "") : "";

        const cell1Loc = dialogLoc.locator("table tbody tr td").first();
        const cell1Visible = await cell1Loc.isVisible().catch(() => false);
        const rawCell1 = cell1Visible ? await cell1Loc.innerText().catch(() => "") : "";

        const isCheckpointSummaryTable =
          detectedCheckpoint ||
          /Điểm\s+năng\s+lực|Điểm\s+lý\s+thuyết|Điểm\s+thực\s+hành|Competency\s+Score|\[(?:[A-Z0-9]+-)?ĐNL\d*\]|\.(?:ROB\.)?ĐNL\d*/i.test(
            `${cell2Readback} ${rawCell1}`
          );

        if (isCheckpointSummaryTable) {
          detectedCheckpoint = true;
          if (!isVerifyEditorVisible) {
            const verifySavedRow = dialogLoc.locator("table tbody tr").first();
            if (await verifySavedRow.isVisible().catch(() => false)) {
              await verifySavedRow.hover().catch(() => {});
              await page.waitForTimeout(200);
              const verifyEditBtn = dialogLoc
                .locator(
                  'button:has([data-testid="EditIcon"]), [aria-label="Edit"] button, button:has-text("Edit")'
                )
                .first();
              if (await verifyEditBtn.isVisible().catch(() => false)) {
                await verifyEditBtn.click({ force: true });
              } else {
                await verifySavedRow.click({ force: true });
              }
              await page.waitForTimeout(700);
              editorLoc = await resolveRichEditorInDialog(dialogLoc, true);
              isVerifyEditorVisible = await editorLoc.isVisible().catch(() => false);
              if (isVerifyEditorVisible) {
                const expandedEditorReadback = await editorLoc.innerText().catch(() => "");
                if (expandedEditorReadback) candidates.push(expandedEditorReadback);
              }
            }
          }
        } else {
          if (cell2Readback) {
            candidates.push(cell2Readback);
          }
          if (candidates.length === 0 && rawCell1) {
            const strippedCell1 = rawCell1
              .replace(/^-\s*(?:Đánh giá chung|General assessment|Nhận xét chung)\s*:\s*/i, "")
              .trim();
            if (strippedCell1) candidates.push(strippedCell1);
          }
        }

        const normalizedCandidates = candidates
          .map((c) => normalizeDomCandidateText(c))
          .filter(Boolean);

        return { normalizedCandidates, detectedCheckpoint };
      };

      const decodeHtmlEntitiesAndNormalizeComment = (rawStr: string): string =>
        safeNormalizeLmsCommentHtmlForCompare(rawStr);

      const toStudentLookupSlug = (rawName: string): string =>
        String(rawName || "")
          .normalize("NFD")
          .replace(/[\u0300-\u036f]/g, "")
          .replace(/đ/g, "d")
          .replace(/Đ/g, "D")
          .toUpperCase()
          .replace(/[^A-Z0-9]+/g, "_")
          .replace(/^_+|_+$/g, "");

      const isRetryablePreSaveUiError = (msg?: string): boolean => {
        if (!msg) return false;
        if (
          msg.includes("Hash drift") ||
          msg.includes("IN_FLIGHT_DRIFT") ||
          msg.includes("[Active Guard]") ||
          msg.includes("[Identity Guard]") ||
          msg.includes("[Checkpoint Score Drift]") ||
          msg.includes("[Integrity Guard]") ||
          msg.includes("CHECKPOINT_COMPETENCY_REQUIRED") ||
          msg.includes("Buổi Kiểm tra (Checkpoint)") ||
          msg.includes("Read-after-Write check failed") ||
          msg.includes("không còn thuộc danh sách active") ||
          msg.includes("trạng thái điểm danh") ||
          msg.includes("trùng tên") ||
          msg.includes("Không thể kích hoạt Buổi học") ||
          msg.includes("không còn ở trạng thái .active") ||
          msg.includes("không còn tồn tại") ||
          msg.includes("Không tìm thấy ô Buổi học") ||
          msg.includes("đang bị khóa (disabled)") ||
          msg.includes("Không thể đóng hộp thoại")
        ) {
          return false;
        }
        return (
          /số dòng khớp\s*=\s*0/i.test(msg) ||
          /role=["']dialog["']/i.test(msg) ||
          /Timeout.*exceeded/i.test(msg) ||
          msg.includes("Không tìm thấy ô soạn thảo") ||
          msg.includes("Không tìm thấy nút 'Save'")
        );
      };

      // 6. Process a single student record (used for both Pass 1 and Auto-Retry Pass 2)
      const processSingleStudentRecord = async (
        record: SessionFeedbackRecord,
        isRetryPass = false
      ): Promise<SaveCommentItemResult> => {
        const student =
          typeof studentRepo.findOne === "function"
            ? studentRepo.findOne(record.studentId, classId)
            : undefined;
        const studentName = student?.fullName || record.studentId;

        // Re-check latest state in DB before starting browser interaction
        const preSaveRecord = getLatestFeedbackRecord(record.studentId) || record;
        const approvedText = preSaveRecord.finalText || "";
        const approvedHash = preSaveRecord.contentHash || "";

        // R15-04: Re-verify active roster membership and attendance eligibility before saving
        const hasStudentRepoCheck = typeof studentRepo.findOne === "function";
        const isRosterEligible =
          !hasStudentRepoCheck ||
          (Boolean(student) &&
            (!student?.classId || student.classId === classId) &&
            student?.isActive === 1);
        const currentAttendance = preSaveRecord.attendanceStatus;
        const isAttendanceEligible =
          currentAttendance === undefined ||
          currentAttendance === null ||
          currentAttendance === "PRESENT" ||
          currentAttendance === "LATE";

        if (!isRosterEligible || !isAttendanceEligible) {
          const eligibilityReason = !isRosterEligible
            ? `Học viên '${studentName}' không còn thuộc danh sách active của lớp ${classId}.`
            : `Học viên '${studentName}' đang có trạng thái điểm danh '${currentAttendance}' (không đủ điều kiện lưu nhận xét LMS).`;

          if (preSaveRecord.status !== "DRAFT") {
            sessionFeedbackRepo.updateStatus(
              classId,
              sessionId,
              record.studentId,
              "DRAFT",
              null,
              eligibilityReason,
              approvedHash
            );
          }

          return {
            studentId: record.studentId,
            fullName: studentName,
            success: false,
            verified: false,
            error: eligibilityReason,
          };
        }

        // IRON RULE 4: Hash Drift Protection (text + checkpointDataJson snapshot)
        const desiredCpData = safeParseCheckpointDataJson(preSaveRecord.checkpointDataJson);
        const desiredCompetencyScores = desiredCpData?.competencyScores ?? null;
        const cpHashClassHintSc = desiredCpData?.isLego ? "LEGO" : classCode;
        const cpSnapshotMatches =
          !desiredCpData?.approvedSnapshotHash ||
          safeVerifyCheckpointHashSc(
            preSaveRecord.checkpointDataJson,
            desiredCpData.approvedSnapshotHash,
            cpHashClassHintSc
          );
        const isHashIntact =
          (preSaveRecord.status === "APPROVED" ||
            preSaveRecord.status === "VERIFIED" ||
            ((preSaveRecord.status === "FAILED" || preSaveRecord.status === "SAVING") &&
              Boolean(approvedHash))) &&
          verifyContentIntegrity(approvedText, approvedHash) &&
          cpSnapshotMatches;

        if (!isHashIntact) {
          // Demote to DRAFT only if not already edited into a new DRAFT
          if (preSaveRecord.status !== "DRAFT") {
            sessionFeedbackRepo.updateStatus(
              classId,
              sessionId,
              record.studentId,
              "DRAFT",
              null,
              "Nội dung nhận xét bị chỉnh sửa sau khi duyệt (Hash drift). Bắt buộc duyệt lại trước khi lưu.",
              approvedHash
            );
          }

          return {
            studentId: record.studentId,
            fullName: studentName,
            success: false,
            verified: false,
            error: "Hash drift: Nội dung đã bị thay đổi sau khi duyệt.",
          };
        }

        // Set status to SAVING locked by approvedHash
        const prevStatusBeforeSavingPw = preSaveRecord.status;
        sessionFeedbackRepo.updateStatus(
          classId,
          sessionId,
          record.studentId,
          "SAVING",
          null,
          null,
          approvedHash
        );

        let saveMutationDispatched = false;
        let appliedCheckpointWritePlanPw: {
          practiceScore: number;
          theoryScore: number;
          theoryQuestionResults: boolean[];
        } | null = null;

        try {
          // [v3.9.39 Audit Item 08 + v3.9.40 L09/L10 + v3.9.41 P2.3] Await captured GetClassById
          // parses (bounded 400ms wait whenever fresh roster has not yet arrived on BOTH API-fallback
          // and direct Playwright) and enforce strict live LMS roster (O4) & live Checkpoint LT/TH
          // payload guards (J07/K08) BEFORE opening or mutating the student's modal.
          await flushPendingIdentityParses(400);
          const preModalLiveRosterGuard = verifyLivePlaywrightRosterGuard({
            targetStudentId: record.studentId,
            targetStudentName: studentName,
            studentRow: student,
            slotNum: slotNumber,
          });
          const preModalCommentText = approvedText.replace(
            /^\s*\*\*[^*\n]+\*\*\s*\r?\n+(?=\s*[-•*]\s*\*\*Điểm mạnh)/i,
            ""
          );
          if (!preModalLiveRosterGuard.ok) {
            let combinedReason = preModalLiveRosterGuard.reason;
            let shouldDemote = preModalLiveRosterGuard.demoteToDraft;
            if (
              capturedIdentity.stickyNullSlotsLatched ||
              capturedIdentity.stickyNullAttendanceSlots.has(slotNumber) ||
              capturedIdentity.stickyCheckpointDriftBySlotAndStudent.size > 0
            ) {
              const latchedCpGuard = await verifyLivePlaywrightCheckpointScoresGuard({
                targetStudentId: record.studentId,
                targetStudentName: studentName,
                studentRow: student,
                slotNum: slotNumber,
                commentTextVal: preModalCommentText,
                desiredCpDataVal: desiredCpData,
                isCheckpointHint: false,
                includeDom: false,
              });
              if (!latchedCpGuard.ok) {
                combinedReason = `${preModalLiveRosterGuard.reason} | ${latchedCpGuard.reason}`;
                shouldDemote = shouldDemote || latchedCpGuard.demoteToDraft;
              }
            }
            const latestBeforeDemote = getLatestFeedbackRecord(record.studentId);
            if (shouldDemote && latestBeforeDemote && latestBeforeDemote.status !== "DRAFT") {
              sessionFeedbackRepo.updateStatus(
                classId,
                sessionId,
                record.studentId,
                "DRAFT",
                null,
                combinedReason,
                approvedHash
              );
            }
            throw new Error(combinedReason);
          }
          const preModalLiveCpGuard = await verifyLivePlaywrightCheckpointScoresGuard({
            targetStudentId: record.studentId,
            targetStudentName: studentName,
            studentRow: student,
            slotNum: slotNumber,
            commentTextVal: preModalCommentText,
            desiredCpDataVal: desiredCpData,
            isCheckpointHint: false,
            includeDom: false,
          });
          if (!preModalLiveCpGuard.ok) {
            const latestBeforeDemote = getLatestFeedbackRecord(record.studentId);
            if (
              preModalLiveCpGuard.demoteToDraft &&
              latestBeforeDemote &&
              latestBeforeDemote.status !== "DRAFT"
            ) {
              sessionFeedbackRepo.updateStatus(
                classId,
                sessionId,
                record.studentId,
                "DRAFT",
                null,
                preModalLiveCpGuard.reason,
                approvedHash
              );
            }
            const guardErr: any = new Error(preModalLiveCpGuard.reason);
            if (preModalLiveCpGuard.errorCode) guardErr.errorCode = preModalLiveCpGuard.errorCode;
            if (preModalLiveCpGuard.checkpointScoreConflict) {
              guardErr.checkpointScoreConflict = preModalLiveCpGuard.checkpointScoreConflict;
            }
            throw guardErr;
          }

          const escapedStudentId = record.studentId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
          const escapedName = studentName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

          // Self-Healing UI before each student: close any dangling modal/toast and re-activate slot if it is not .active
          if (typeof LmsHelpers?.ensureCleanDialogAndToast === "function") {
            await LmsHelpers.ensureCleanDialogAndToast(page, interceptor);
          }
          const currentSlotCount =
            typeof (slotItem as any).count === "function"
              ? await (slotItem as any).count().catch(() => 0)
              : 1;
          const isSlotCurrentlyActive =
            currentSlotCount > 0 &&
            (await slotItem.evaluate((el) => el.classList.contains("active")).catch(() => false));
          if (
            (!isSlotCurrentlyActive || isRetryPass) &&
            typeof LmsHelpers?.ensureCommentsSlotReady === "function"
          ) {
            await LmsHelpers.ensureCommentsSlotReady(page, classCode, slotNumber, {
              reopenDrawerIfClosed: isRetryPass,
              waitForTableMs: 5000,
            });
          }

          const allRows = drawer.locator('.comment-list-table table tbody tr, table tbody tr, tr');

          // 1. Try locating row by explicit studentId attribute first (check count() first to avoid 30s timeout when attribute doesn't exist in DOM)
          const idAttrRow = drawer
            .locator(
              `tr[data-student-id="${record.studentId}"], tr[data-id="${record.studentId}"], [data-student-id="${record.studentId}"]`
            )
            .first();
          const idAttrRowCount =
            typeof (idAttrRow as any).count === "function"
              ? await (idAttrRow as any).count().catch(() => 0)
              : 1;
          const explicitAttrVal =
            idAttrRowCount > 0
              ? (await idAttrRow.getAttribute("data-student-id", { timeout: 500 } as any).catch(() => null)) ||
                (await idAttrRow.getAttribute("data-id", { timeout: 500 } as any).catch(() => null))
              : null;
          const hasExplicitIdRow = explicitAttrVal === record.studentId;

          // Guard against duplicate student names in the same class roster when row has no explicit studentId attribute
          if (!hasExplicitIdRow && classRoster.length > 1) {
            const normTarget = studentName.trim().toLowerCase();
            const sameNameCount = classRoster.filter(
              (s) => (s.fullName || "").trim().toLowerCase() === normTarget
            ).length;
            if (sameNameCount > 1) {
              throw new Error(
                `Phát hiện ${sameNameCount} học viên trùng tên '${studentName}' trong lớp ${classCode} và DOM không có thuộc tính studentId riêng. Đã dừng tự động điền để tránh ghi nhầm học viên.`
              );
            }
          }

          // 2. Locate student row: require full-line name match (terminated by newline/tab/pipe/EOF, NEVER horizontal space that could prefix-match a longer name like "Nguyễn An Bình")
          const exactNameLineRegex = new RegExp(
            `(?:^|[\\r\\n\\t|]|\\b${escapedStudentId}[ \\t]+)${escapedName}(?:$|[\\r\\n\\t|])`,
            "i"
          );
          const filteredRows = allRows.filter({ hasText: exactNameLineRegex });
          let matchedRowCount =
            typeof (filteredRows as any).count === "function"
              ? await (filteredRows as any).count().catch(() => 1)
              : 1;

          let fallbackMatchedRow: any = null;
          const scanBodyRowsByLine = async () => {
            const bodyRows = drawer.locator('.comment-list-table table tbody tr, table tbody tr');
            const totalBodyRows =
              typeof (bodyRows as any).count === "function"
                ? await (bodyRows as any).count().catch(() => 0)
                : 0;
            const matchedIndices: number[] = [];
            for (let rIdx = 0; rIdx < totalBodyRows; rIdx++) {
              const candidateRow = bodyRows.nth(rIdx);
              const rawRowText = (await candidateRow.innerText().catch(() => "")).normalize("NFC");
              const cleanedMultiline = rawRowText
                .split(/[\r\n\t|]+/)
                .map((line: string) => line.replace(/\s+/g, " ").trim())
                .filter(Boolean)
                .join("\n");
              if (exactNameLineRegex.test(cleanedMultiline)) {
                matchedIndices.push(rIdx);
              }
            }
            matchedRowCount = matchedIndices.length;
            if (matchedRowCount === 1) {
              fallbackMatchedRow = bodyRows.nth(matchedIndices[0]);
            }
          };

          if (!hasExplicitIdRow && matchedRowCount === 0) {
            await scanBodyRowsByLine();
          }

          // Self-healing fallback: if 0 rows matched on first check, re-verify slot active state once and re-scan
          if (!hasExplicitIdRow && matchedRowCount === 0) {
            if (typeof LmsHelpers?.ensureCommentsSlotReady === "function") {
              await LmsHelpers.ensureCommentsSlotReady(page, classCode, slotNumber, {
                reopenDrawerIfClosed: true,
                waitForTableMs: 3000,
              });
            }
            await scanBodyRowsByLine();
          }

          if (!hasExplicitIdRow && matchedRowCount !== 1) {
            throw new Error(
              `Không xác định được duy nhất 1 dòng cho học viên '${studentName}' (${record.studentId}) trên bảng nhận xét (số dòng khớp=${matchedRowCount}).`
            );
          }

          const studentRow = hasExplicitIdRow
            ? idAttrRow
            : fallbackMatchedRow || filteredRows.first();

          await studentRow.scrollIntoViewIfNeeded().catch(() => {});
          const prevTimedOut = lastProcessedWasTimeout;
          lastProcessedWasTimeout = false;
          await page.waitForTimeout(prevTimedOut ? 400 : 120);

          const openCommentBtn = studentRow
            .locator('button:has-text("Nhận xét học sinh"), button:has-text("Nhận xét")')
            .first();

          // Wait for comment dialog to appear (with resilient retry if backdrop/toast/re-render swallows first click)
          const dialog = page.locator('[role="dialog"]').first();
          let openDialogErr: unknown = null;
          for (let openAttempt = 1; openAttempt <= 3; openAttempt++) {
            try {
              if (openAttempt > 1) {
                await interceptor.dismissForbiddenToast();
                await page.waitForTimeout(300);
              }
              await openCommentBtn.scrollIntoViewIfNeeded().catch(() => {});
              await page.waitForTimeout(100);
              await openCommentBtn.waitFor({ state: "visible", timeout: 8000 });
              await openCommentBtn.click({ force: true });
              await dialog.waitFor({ state: "visible", timeout: 5000 });
              openDialogErr = null;
              break;
            } catch (err) {
              openDialogErr = err;
              if (openAttempt >= 2) {
                await openCommentBtn
                  .evaluate((el: any) => {
                    if (el && typeof (el as HTMLElement).click === "function") {
                      (el as HTMLElement).click();
                    }
                  })
                  .catch(() => {});
                try {
                  await dialog.waitFor({ state: "visible", timeout: 4000 });
                  openDialogErr = null;
                  break;
                } catch (evalErr) {
                  openDialogErr = evalErr;
                }
              }
            }
          }
          if (openDialogErr) {
            throw openDialogErr;
          }
          await page.waitForTimeout(250);

          const commentText = approvedText.replace(
            /^\s*\*\*[^*\n]+\*\*\s*\r?\n+(?=\s*[-•*]\s*\*\*Điểm mạnh)/i,
            ""
          );
          const normalizedExpectedRaw = commentText.normalize("NFC").replace(/\s+/g, " ").trim();
          const normalizedExpectedPlain = commentText
            .replace(/\*\*([^*\n]+)\*\*/g, "$1")
            .normalize("NFC")
            .replace(/\s+/g, " ")
            .trim();

          const checkIfCheckpointModal = async (): Promise<boolean> => {
            const radioLoc = dialog.locator('input[type="radio"]');
            const textareaLoc = dialog.locator("textarea");
            const rCount =
              typeof (radioLoc as any).count === "function"
                ? await (radioLoc as any).count().catch(() => 0)
                : 0;
            const tCount =
              typeof (textareaLoc as any).count === "function"
                ? await (textareaLoc as any).count().catch(() => 0)
                : 0;
            if (rCount >= 5 || tCount >= 2) return true;
            const savedRowLoc = dialog.locator("table tbody tr").first();
            if (await savedRowLoc.isVisible().catch(() => false)) {
              const rowTxt = await savedRowLoc.innerText().catch(() => "");
              if (
                /Điểm\s+năng\s+lực|Điểm\s+lý\s+thuyết|Điểm\s+thực\s+hành|Competency\s+Score|\[(?:[A-Z0-9]+-)?ĐNL\d*\]|\.(?:ROB\.)?ĐNL\d*/i.test(
                  rowTxt
                )
              ) {
                return true;
              }
            }
            return false;
          };

          let isCheckpointModal = await checkIfCheckpointModal();

          // Locate Quill rich text editor ("Đánh giá chung *") WITHOUT including <textarea> (which on Checkpoint modals are competency [ĐNL] notes)
          const resolveRichEditor = async () => {
            const allRichEditors = dialog.locator(
              '.ql-editor[contenteditable="true"], .ql-editor, .ck-content, [contenteditable="true"]'
            );
            let target = allRichEditors.first();
            if (isCheckpointModal && typeof (allRichEditors as any).count === "function") {
              const qlCount = await (allRichEditors as any).count().catch(() => 1);
              if (qlCount > 1) {
                const generalEditor = dialog
                  .locator(
                    'div:has(> p:has-text("Đánh giá chung")) .ql-editor[contenteditable="true"], div:has(> label:has-text("Đánh giá chung")) .ql-editor[contenteditable="true"]'
                  )
                  .first();
                if (await generalEditor.isVisible().catch(() => false)) {
                  target = generalEditor;
                } else if (typeof (allRichEditors as any).last === "function") {
                  target = (allRichEditors as any).last();
                }
              }
            }
            return target;
          };

          let editor = await resolveRichEditor();

          let isEditorVisible = await editor.isVisible().catch(() => false);
          let alreadySavedAndVerifiedInViewMode = false;
          let wasSwitchedFromViewMode = false;

          if (!isEditorVisible) {
            // Case A: Comment already saved (dialog opens in view mode showing existing comment in table row)
            const savedRow = dialog.locator('table tbody tr').first();
            if (await savedRow.isVisible().catch(() => false)) {
              const existingCandidates: string[] = [];
              const existingCell2 = dialog.locator("table tbody tr td:nth-child(2)").first();
              if (await existingCell2.isVisible().catch(() => false)) {
                const raw2 = await existingCell2.innerText().catch(() => "");
                if (raw2) existingCandidates.push(raw2);
              }
              if (existingCandidates.length === 0) {
                const existingCell1 = dialog.locator("table tbody tr td").first();
                if (await existingCell1.isVisible().catch(() => false)) {
                  const raw1 = await existingCell1.innerText().catch(() => "");
                  if (raw1) existingCandidates.push(raw1);
                }
              }
              const joinedExistingRaw = existingCandidates.join(" ");
              if (
                /Điểm\s+năng\s+lực|Điểm\s+lý\s+thuyết|Điểm\s+thực\s+hành|Competency\s+Score|\[(?:[A-Z0-9]+-)?ĐNL\d*\]|\.(?:ROB\.)?ĐNL\d*/i.test(
                  joinedExistingRaw
                )
              ) {
                isCheckpointModal = true;
              }
              const normExisting = existingCandidates
                .map((c) =>
                  c
                    .normalize("NFC")
                    .replace(/\s+/g, " ")
                    .trim()
                    .replace(/^-\s*(?:Đánh giá chung|General assessment|Nhận xét chung)\s*:\s*/i, "")
                    .trim()
                )
                .filter(Boolean);

              if (
                !isCheckpointModal &&
                !desiredCompetencyScores &&
                preSaveRecord.status === "VERIFIED" &&
                !isRetryPass &&
                normalizedExpectedPlain.length > 0 &&
                normExisting.length > 0 &&
                normExisting.every(
                  (actual) =>
                    actual === normalizedExpectedPlain || actual === normalizedExpectedRaw
                )
              ) {
                alreadySavedAndVerifiedInViewMode = true;
              } else {
                await savedRow.hover().catch(() => {});
                await page.waitForTimeout(300);

                const editBtn = dialog
                  .locator('button:has([data-testid="EditIcon"]), [aria-label="Edit"] button, button:has-text("Edit")')
                  .first();

                if (await editBtn.isVisible().catch(() => false)) {
                  await editBtn.click({ force: true });
                } else {
                  await savedRow.click({ force: true });
                }
                wasSwitchedFromViewMode = true;
                await page.waitForTimeout(800);
                isCheckpointModal = isCheckpointModal || (await checkIfCheckpointModal());
                editor = await resolveRichEditor();
              }
            }

            // Case B: In by-areas mode (new comment on regular sessions ONLY; never click switch on Checkpoint modals)
            if (!alreadySavedAndVerifiedInViewMode) {
              isEditorVisible = await editor.isVisible().catch(() => false);
              if (!isEditorVisible && !isCheckpointModal) {
                const switchRoot = dialog
                  .locator('[aria-label*="switch to manual mode" i]')
                  .first();
                if (await switchRoot.isVisible().catch(() => false)) {
                  await switchRoot.click({ force: true });
                  await page.waitForTimeout(800);

                  const confirmYes = page.locator('button:has-text("Yes"), button:has-text("Đồng ý")').first();
                  if (await confirmYes.isVisible().catch(() => false)) {
                    await confirmYes.click({ force: true });
                    await page.waitForTimeout(1200);
                  }
                }
              }
              // Fallback to textarea ONLY on non-Checkpoint modals if richEditor is still not visible
              isEditorVisible = await editor.isVisible().catch(() => false);
              if (!isEditorVisible && !isCheckpointModal) {
                editor = dialog
                  .locator('.ql-editor[contenteditable="true"], .ck-content, [contenteditable="true"], textarea')
                  .first();
              }
            }
          }

          if (alreadySavedAndVerifiedInViewMode) {
            await closeModalSafely(dialog, 250);
          } else {
          try {
            await editor.waitFor({ state: "visible", timeout: 8000 });
          } catch {
            const editorShotPath = resolveDebugScreenshotPath("debug_editor_not_found.png");
            await page.screenshot({ path: editorShotPath }).catch(() => {});
            throw new Error(`Không tìm thấy ô soạn thảo nhận xét cho học viên '${studentName}'. (Ảnh: ${editorShotPath})`);
          }

          // [v3.9.39 Audit Item 08] Check live Checkpoint LT/TH scores (payload + DOM inputs)
          // BEFORE ticking 9 [ĐNL] radios or mutating the modal editor.
          await flushPendingIdentityParses();
          const preEditLiveCpGuard = await verifyLivePlaywrightCheckpointScoresGuard({
            targetStudentId: record.studentId,
            targetStudentName: studentName,
            studentRow: student,
            slotNum: slotNumber,
            commentTextVal: commentText,
            desiredCpDataVal: desiredCpData,
            isCheckpointHint: isCheckpointModal,
            dialogLoc: dialog,
            includeDom: true,
          });
          if (!preEditLiveCpGuard.ok) {
            const latestBeforeDemote = getLatestFeedbackRecord(record.studentId);
            if (preEditLiveCpGuard.demoteToDraft && latestBeforeDemote && latestBeforeDemote.status !== "DRAFT") {
              sessionFeedbackRepo.updateStatus(
                classId,
                sessionId,
                record.studentId,
                "DRAFT",
                null,
                preEditLiveCpGuard.reason,
                approvedHash
              );
            }
            const guardErr: any = new Error(preEditLiveCpGuard.reason);
            if (preEditLiveCpGuard.errorCode) guardErr.errorCode = preEditLiveCpGuard.errorCode;
            if (preEditLiveCpGuard.checkpointScoreConflict) {
              guardErr.checkpointScoreConflict = preEditLiveCpGuard.checkpointScoreConflict;
            }
            throw guardErr;
          }

          if (isCheckpointModal && preEditLiveCpGuard.writePlan) {
            await applyCheckpointLtThInModal(dialog, preEditLiveCpGuard.writePlan);
            appliedCheckpointWritePlanPw = preEditLiveCpGuard.writePlan;
            await page.waitForTimeout(150);
          }

          if (isCheckpointModal && desiredCompetencyScores) {
            await applyCheckpointCompetencyRadios(dialog, desiredCompetencyScores, classCode);
            await page.waitForTimeout(150);
          }

          if (isCheckpointModal) {
            const surveyClicked = await applyCheckpointRequiredSingleOptionSurveyRadios(dialog);
            if (surveyClicked > 0) {
              await page.waitForTimeout(120);
            }
          }

          // Fill comment into editor safely via DOM TextNodes + <strong> elements for **bold** (immune to HTML/XSS injection)
          await editor.click();
          await editor.evaluate((el, text) => {
            const rawText = String(text || "");
            if (typeof document !== "undefined" && typeof (el as HTMLElement).replaceChildren === "function") {
              (el as HTMLElement).replaceChildren();
              const lines = rawText
                .split(/\r?\n/)
                .map((l: string) => l.trim())
                .filter((l: string) => l.length > 0);
              const blocks = lines.length > 0 ? lines : [rawText];
              for (const line of blocks) {
                const pEl = document.createElement("p");
                const parts = line.split(/(\*\*[^*\n]+\*\*)/g);
                for (const part of parts) {
                  if (!part) continue;
                  if (part.startsWith("**") && part.endsWith("**") && part.length > 4) {
                    const strongEl = document.createElement("strong");
                    strongEl.appendChild(document.createTextNode(part.slice(2, -2)));
                    pEl.appendChild(strongEl);
                  } else {
                    pEl.appendChild(document.createTextNode(part));
                  }
                }
                el.appendChild(pEl);
              }
            } else {
              el.textContent = rawText.replace(/\*\*([^*\n]+)\*\*/g, "$1");
            }
            el.dispatchEvent(new Event("input", { bubbles: true }));
            el.dispatchEvent(new Event("change", { bubbles: true }));
          }, commentText);

          if ((wasSwitchedFromViewMode || isCheckpointModal) && typeof page.keyboard?.insertText === "function") {
            await page.keyboard.press("End").catch(() => {});
            await page.keyboard.insertText(" ").catch(() => {});
            await page.keyboard.press("Backspace").catch(() => {});
          }

          await page.waitForTimeout(250);

          // Find save button
          const saveBtn = dialog.locator('button:has-text("Save"), button:has-text("Lưu")').first();
          if (!(await saveBtn.isVisible().catch(() => false))) {
            throw new Error(`Không tìm thấy nút 'Save' trong modal nhận xét của học viên '${studentName}'.`);
          }

          await interceptor.dismissForbiddenToast();

          // R16-05: Re-verify active roster, attendance eligibility, and CAS hash/content/status immediately before clicking Save
          const preClickRecord = getLatestFeedbackRecord(record.studentId);
          const preClickStudent = hasStudentRepoCheck
            ? studentRepo.findOne(record.studentId, classId)
            : student;
          const preClickRosterEligible =
            !hasStudentRepoCheck ||
            (Boolean(preClickStudent) &&
              (!preClickStudent?.classId || preClickStudent.classId === classId) &&
              preClickStudent?.isActive === 1);
          const preClickAttendance = preClickRecord?.attendanceStatus;
          const preClickAttendanceEligible =
            preClickAttendance === undefined ||
            preClickAttendance === null ||
            preClickAttendance === "PRESENT" ||
            preClickAttendance === "LATE";

          if (!preClickRosterEligible || !preClickAttendanceEligible) {
            if (preClickRecord && preClickRecord.status !== "DRAFT") {
              sessionFeedbackRepo.updateStatus(
                classId,
                sessionId,
                record.studentId,
                "DRAFT",
                null,
                "Học viên đã ngừng hoạt động hoặc chuyển sang vắng mặt trước khi bấm Save LMS.",
                approvedHash
              );
            }
            throw new Error(
              "IN_FLIGHT_DRIFT: Học viên đã ngừng hoạt động hoặc chuyển sang vắng mặt trước khi bấm Save LMS. Đã chặn gửi LMS và hạ về DRAFT."
            );
          }

          const preClickCpParsed = safeParseCheckpointDataJson(preClickRecord?.checkpointDataJson);
          const preClickCpDrift = Boolean(
            desiredCpData?.approvedSnapshotHash &&
              preClickRecord &&
              !safeVerifyCheckpointHashSc(
                preClickRecord.checkpointDataJson,
                desiredCpData.approvedSnapshotHash,
                cpHashClassHintSc
              )
          );
          if (
            preClickRecord &&
            (preClickRecord.contentHash !== approvedHash ||
              (preClickRecord.finalText || "") !== approvedText ||
              preClickCpDrift ||
              (preClickCpParsed?.approvedSnapshotHash &&
                !safeVerifyCheckpointHashSc(
                  preClickRecord.checkpointDataJson,
                  preClickCpParsed.approvedSnapshotHash,
                  preClickCpParsed.isLego ? "LEGO" : cpHashClassHintSc
                )) ||
              preClickRecord.status === "DRAFT")
          ) {
            throw new Error(
              "IN_FLIGHT_DRIFT: Nhận xét hoặc điểm [ĐNL] đã bị chỉnh sửa hoặc hạ về bản nháp trước khi bấm Save LMS. Đã chặn gửi LMS."
            );
          }

          const preClickSlotCount =
            typeof (slotItem as any).count === "function"
              ? await (slotItem as any).count().catch(() => 0)
              : 1;
          const preClickSlotActive =
            preClickSlotCount > 0 &&
            (await slotItem.evaluate((el) => el.classList.contains("active")).catch(() => false));
          if (!preClickSlotActive) {
            throw new Error(
              `Buổi học số ${slotNumber} (#class-comments-slot-carousel-${slotIndex}) không còn tồn tại hoặc không còn ở trạng thái .active ngay trước khi bấm Save cho học viên '${studentName}'. Đã chặn thao tác để tránh lưu nhầm buổi học!`
            );
          }

          // [v3.9.39 Audit Item 08] Flush any in-flight GetClassById response and re-verify
          // strict live LMS roster (O4) & Checkpoint LT/TH drift/clear (J07/K08) BEFORE clicking Save!
          await flushPendingIdentityParses();
          const preClickLiveRosterGuard = verifyLivePlaywrightRosterGuard({
            targetStudentId: record.studentId,
            targetStudentName: studentName,
            studentRow: preClickStudent || student,
            slotNum: slotNumber,
          });
          if (!preClickLiveRosterGuard.ok) {
            if (preClickLiveRosterGuard.demoteToDraft && preClickRecord && preClickRecord.status !== "DRAFT") {
              sessionFeedbackRepo.updateStatus(
                classId,
                sessionId,
                record.studentId,
                "DRAFT",
                null,
                preClickLiveRosterGuard.reason,
                approvedHash
              );
            }
            throw new Error(preClickLiveRosterGuard.reason);
          }
          const preClickLiveCpGuard = await verifyLivePlaywrightCheckpointScoresGuard({
            targetStudentId: record.studentId,
            targetStudentName: studentName,
            studentRow: preClickStudent || student,
            slotNum: slotNumber,
            commentTextVal: commentText,
            desiredCpDataVal: desiredCpData,
            isCheckpointHint: isCheckpointModal,
            dialogLoc: dialog,
            includeDom: true,
            alreadyAppliedCheckpointWrite: Boolean(appliedCheckpointWritePlanPw),
          });
          if (!preClickLiveCpGuard.ok) {
            if (preClickLiveCpGuard.demoteToDraft && preClickRecord && preClickRecord.status !== "DRAFT") {
              sessionFeedbackRepo.updateStatus(
                classId,
                sessionId,
                record.studentId,
                "DRAFT",
                null,
                preClickLiveCpGuard.reason,
                approvedHash
              );
            }
            const guardErr: any = new Error(preClickLiveCpGuard.reason);
            if (preClickLiveCpGuard.errorCode) guardErr.errorCode = preClickLiveCpGuard.errorCode;
            if (preClickLiveCpGuard.checkpointScoreConflict) {
              guardErr.checkpointScoreConflict = preClickLiveCpGuard.checkpointScoreConflict;
            }
            throw guardErr;
          }

          // Mark that Save mutation is being dispatched — never auto-retry in Pass 2 after this point
          saveMutationDispatched = true;

          let checkpointCheckedRadios = -1;
          if (isCheckpointModal) {
            const checkedRadioLoc = dialog.locator('input[type="radio"]:checked');
            checkpointCheckedRadios =
              typeof (checkedRadioLoc as any).count === "function"
                ? await (checkedRadioLoc as any).count().catch(() => -1)
                : -1;
          }

          const resolvedLmsClassId = capturedIdentity.lmsClassId || initialKnownLmsClassId || null;
          const resolvedLmsSlotId = capturedIdentity.slotIdsByNumber.get(slotNumber) || null;
          const explicitBoundForMutation = String(
            ((preClickStudent || student) as any)?.lmsStudentId || ""
          ).trim();
          const resolvedLmsStudentId =
            explicitBoundForMutation ||
            capturedIdentity.studentIdsByLocalId.get(record.studentId) ||
            null;
          const resolvedLmsAttendanceId =
            capturedIdentity.attendanceIdsBySlotAndLocalId.get(
              `${slotNumber}:${record.studentId}`
            ) || null;

          const saveMutationCheckCtx: SaveCommentMutationCheckContext = {
            classId,
            classCode,
            sessionId,
            slotNumber,
            studentId: record.studentId,
            commentText,
            isCheckpointModal,
            resolvedLmsClassId,
            resolvedLmsSlotId,
            resolvedLmsStudentId,
            resolvedLmsAttendanceId,
            expectedCompetencyScores:
              isCheckpointModal && desiredCompetencyScores ? desiredCompetencyScores : null,
            ...(appliedCheckpointWritePlanPw
              ? {
                  expectedCheckpointScores: {
                    theoryScore: appliedCheckpointWritePlanPw.theoryScore,
                    practiceScore: appliedCheckpointWritePlanPw.practiceScore,
                  },
                }
              : {}),
          };

          const saveMutationPredicate = (postData: string) =>
            matchesSaveCommentMutationPayload(postData, saveMutationCheckCtx);

          const saveMutationOpRegex = /^(UpdateSlotComment|CreateSlotComment|SaveSlotComment|CommentMakeup)$/i;
          let apiResponse: any = null;
          try {
            // Wait strictly for the business API mutation response upon clicking save (16s primary + 5s spinner grace; timeout triggers end-of-batch GetClassById reconciliation with 0 duplicate Save clicks)
            [apiResponse] = await Promise.all([
              interceptor.waitForApiResponse(/lms-api\.mindx\.edu\.vn/i, {
                method: "POST",
                timeoutMs: 16000,
                operationName: saveMutationOpRegex,
                requestPredicate: saveMutationPredicate,
              }),
              saveBtn.click({ force: true }),
            ]);
          } catch (saveWaitErr) {
            const saveWaitMsg =
              saveWaitErr instanceof Error ? saveWaitErr.message : String(saveWaitErr);
            const isExplicitCompetencyError =
              /competency|năng\s+lực|required|bắt\s+buộc|score|điểm|validation|chưa\s+nhập|chưa\s+chọn/i.test(
                saveWaitMsg
              );
            const expectedMinCompCount = safeIsLegoRoboticsClassCode(classCode) ? 7 : 9;
            const isPartialCompetencyTimeout =
              checkpointCheckedRadios === 0 ||
              (!desiredCompetencyScores &&
                checkpointCheckedRadios > 0 &&
                checkpointCheckedRadios < expectedMinCompCount &&
                isWaitForResponseTimeoutError(saveWaitMsg));
            if (isCheckpointModal && (isExplicitCompetencyError || isPartialCompetencyTimeout)) {
              throw new Error(
                `CHECKPOINT_COMPETENCY_REQUIRED: Buổi Kiểm tra (Checkpoint): Vui lòng tích Điểm Năng lực [ĐNL] & Điểm kiểm tra cho học viên '${studentName}' trên LMS trước khi bấm Đẩy nhận xét.`
              );
            }

            // If waitForResponse timed out while MUI's Save CircularProgress spinner is STILL actively spinning in place of the Save button
            // (exact ARMI13 Session 3 peak-latency condition), wait one extra 20s grace window WITHOUT clicking Save a second time.
            let recoveredDuringSpinnerGrace = false;
            if (isWaitForResponseTimeoutError(saveWaitMsg)) {
              const isDialogStillOpen = await dialog.isVisible().catch(() => false);
              const isSaveBtnHiddenNow = !(await saveBtn.isVisible().catch(() => false));
              const spinnerLoc = dialog
                .locator('[role="progressbar"], .MuiCircularProgress-root')
                .first();
              const isSpinnerVisible =
                isDialogStillOpen &&
                isSaveBtnHiddenNow &&
                (await spinnerLoc.isVisible().catch(() => false));
              if (isSpinnerVisible) {
                jobLogRepo.add({
                  jobId,
                  jobType: "SAVE_COMMENTS",
                  classId,
                  sessionId,
                  studentId: record.studentId,
                  level: "INFO",
                  message: `Máy chủ LMS đang xử lý lưu nhận xét của '${studentName}' chậm hơn bình thường (biểu tượng xoay vẫn đang chạy), chờ thêm tối đa 5 giây...`,
                });
                try {
                  apiResponse = await interceptor.waitForApiResponse(
                    /lms-api\.mindx\.edu\.vn/i,
                    {
                      method: "POST",
                      timeoutMs: 5000,
                      operationName: saveMutationOpRegex,
                      requestPredicate: saveMutationPredicate,
                    }
                  );
                  recoveredDuringSpinnerGrace = true;
                } catch {
                  recoveredDuringSpinnerGrace = false;
                }
              }
            }

            if (!recoveredDuringSpinnerGrace) {
              throw saveWaitErr;
            }
          }

          // Check HTTP status AND strictly validate JSON body, non-null GraphQL mutation result,
          // and any returned student/session/class/comment/RATE identity fields (Audit v3.9.33 G11 + v3.9.35 I20).
          let apiSuccess = Boolean(
            apiResponse && (apiResponse.status() === 200 || apiResponse.status() === 201)
          );
          let graphqlErrorText = "";
          let apiValidationErrorReason = "";
          if (apiSuccess) {
            if (typeof (apiResponse as any).json === "function") {
              let jsonParseFailed = false;
              const respBody = await (apiResponse as any).json().catch(() => {
                jsonParseFailed = true;
                return null;
              });
              if (jsonParseFailed) {
                apiSuccess = false;
                apiValidationErrorReason = "Phản hồi API HTTP 200/201 không phải JSON hợp lệ.";
              } else {
                let capturedReqRateMap: Record<string, number> | null = null;
                if (isCheckpointModal && desiredCompetencyScores) {
                  try {
                    const matchedReq =
                      typeof (apiResponse as any).request === "function"
                        ? (apiResponse as any).request()
                        : null;
                    const matchedPostData =
                      matchedReq && typeof matchedReq.postData === "function"
                        ? matchedReq.postData()
                        : "";
                    if (typeof matchedPostData === "string" && matchedPostData) {
                      capturedReqRateMap = extractValidatedRateByAreaIdFromRequest(matchedPostData);
                    }
                  } catch {
                    capturedReqRateMap = null;
                  }
                }
                const responseCheckCtx: SaveCommentMutationCheckContext = {
                  ...saveMutationCheckCtx,
                  ...(capturedReqRateMap ? { expectedRateByAreaId: capturedReqRateMap } : {}),
                };
                const bodyCheck = validateSaveCommentApiResponseBody(
                  respBody,
                  responseCheckCtx
                );
                if (!bodyCheck.valid) {
                  apiSuccess = false;
                  graphqlErrorText = bodyCheck.graphqlErrorText || "";
                  apiValidationErrorReason =
                    bodyCheck.reason || "Phản hồi API không hợp lệ hoặc không khớp mục tiêu lưu.";
                }
              }
            } else if (isCheckpointModal) {
              apiSuccess = false;
              apiValidationErrorReason =
                "Phản hồi API Checkpoint thiếu phương thức đọc JSON để xác minh.";
            }
          }
          if (
            !apiSuccess &&
            isCheckpointModal &&
            (checkpointCheckedRadios === 0 ||
              /competency|năng\s+lực|required|bắt\s+buộc|score|điểm/i.test(graphqlErrorText))
          ) {
            throw new Error(
              `CHECKPOINT_COMPETENCY_REQUIRED: Buổi Kiểm tra (Checkpoint): Vui lòng tích Điểm Năng lực [ĐNL] & Điểm kiểm tra cho học viên '${studentName}' trên LMS trước khi bấm Đẩy nhận xét.`
            );
          }

          if (isCheckpointModal) {
            detectedAnyCheckpointSession = true;
          }
          const useDeferredBatchVerify = validRecords.length >= 2 && !isCheckpointModal;

          if (useDeferredBatchVerify) {
            if (!apiSuccess) {
              const reasonSuffix = apiValidationErrorReason ? ` | ${apiValidationErrorReason}` : "";
              throw new Error(
                `Không thể xác minh nội dung sau khi lưu (Read-after-Write check failed: apiSuccess=${apiSuccess}, deferredBatch=true${reasonSuffix}).`
              );
            }

            await dialog.waitFor({ state: "hidden", timeout: 3000 }).catch(async () => {
              await closeModalSafely(dialog, 0);
            });
            await interceptor.dismissForbiddenToast();
            await page.waitForTimeout(300);

            const preDeferCas = checkEligibilityAndCas({
              targetStudentId: record.studentId,
              targetStudentName: studentName,
              approvedTextVal: approvedText,
              approvedHashVal: approvedHash,
              fallbackStudent: student,
              requireNonDraft: true,
            });
            if (!preDeferCas.ok) {
              if (preDeferCas.demoteToDraft && preDeferCas.latestRec && preDeferCas.latestRec.status !== "DRAFT") {
                sessionFeedbackRepo.updateStatus(
                  classId,
                  sessionId,
                  record.studentId,
                  "DRAFT",
                  null,
                  preDeferCas.reason,
                  approvedHash
                );
              }
              throw new Error(`IN_FLIGHT_DRIFT: ${preDeferCas.reason}`);
            }

            pendingBatchVerifyIds.add(record.studentId);
            jobLogRepo.add({
              jobId,
              jobType: "SAVE_COMMENTS",
              classId,
              sessionId,
              studentId: record.studentId,
              level: "INFO",
              message: `Đã bấm Lưu nhận xét của '${studentName}' (LMS phản hồi thành công). Chờ đối chiếu gộp cuối lớp.`,
            });

            return {
              studentId: record.studentId,
              fullName: studentName,
              success: true,
              verified: false,
            };
          }

          await page.waitForTimeout(300);

          // 7. READ-AFTER-WRITE VERIFICATION (Iron Rule 3) — inline mode for single student or Checkpoint
          // Re-open the comment modal, read back the rendered comment from the LMS DOM,
          // and strictly verify the ENTIRE normalized content equals approvedText (exact equality, never substring/includes or partial line split).
          await dialog.waitFor({ state: "hidden", timeout: 5000 }).catch(() => {});
          await interceptor.dismissForbiddenToast();
          await page.waitForTimeout(250);

          const resolveVerifyOpenBtn = async () => {
            if (fallbackMatchedRow !== null) {
              const postSaveRows = drawer.locator('.comment-list-table table tbody tr, table tbody tr');
              const postSaveCount =
                typeof (postSaveRows as any).count === "function"
                  ? await (postSaveRows as any).count().catch(() => 0)
                  : 0;
              for (let rIdx = 0; rIdx < postSaveCount; rIdx++) {
                const candidateRow = postSaveRows.nth(rIdx);
                const rawRowText = (await candidateRow.innerText().catch(() => "")).normalize("NFC");
                const cleanedMultiline = rawRowText
                  .split(/[\r\n\t|]+/)
                  .map((line: string) => line.replace(/\s+/g, " ").trim())
                  .filter(Boolean)
                  .join("\n");
                if (exactNameLineRegex.test(cleanedMultiline)) {
                  return candidateRow
                    .locator('button:has-text("Nhận xét học sinh"), button:has-text("Nhận xét")')
                    .first();
                }
              }
            }
            return openCommentBtn;
          };

          let verifyDialogErr: unknown = null;
          for (let verifyAttempt = 1; verifyAttempt <= 3; verifyAttempt++) {
            try {
              if (verifyAttempt > 1) {
                await interceptor.dismissForbiddenToast();
                await page.waitForTimeout(350);
              }
              const verifyOpenBtn = await resolveVerifyOpenBtn();
              await verifyOpenBtn.scrollIntoViewIfNeeded().catch(() => {});
              await page.waitForTimeout(150);
              await verifyOpenBtn.click({ force: true });
              await dialog.waitFor({ state: "visible", timeout: 5000 });
              verifyDialogErr = null;
              break;
            } catch (err) {
              verifyDialogErr = err;
              if (verifyAttempt >= 2) {
                const fallbackBtn = await resolveVerifyOpenBtn();
                await fallbackBtn
                  .evaluate((el: any) => {
                    if (el && typeof (el as HTMLElement).click === "function") {
                      (el as HTMLElement).click();
                    }
                  })
                  .catch(() => {});
                try {
                  await dialog.waitFor({ state: "visible", timeout: 4000 });
                  verifyDialogErr = null;
                  break;
                } catch (evalErr) {
                  verifyDialogErr = evalErr;
                }
              }
            }
          }
          if (verifyDialogErr) {
            throw verifyDialogErr;
          }
          await page.waitForTimeout(250);

          const domReadRes = await readDialogCommentCandidates(dialog, isCheckpointModal);
          isCheckpointModal = domReadRes.detectedCheckpoint;
          const normalizedCandidates = domReadRes.normalizedCandidates;

          const isTextMatch =
            normalizedExpectedPlain.length > 0 &&
            normalizedCandidates.length > 0 &&
            normalizedCandidates.every(
              (actual) =>
                actual === normalizedExpectedPlain || actual === normalizedExpectedRaw
            );

          let isCompetencyMatch = true;
          let competencyMismatches: string[] = [];
          if (isCheckpointModal && desiredCompetencyScores) {
            const minVerifyRadios = safeIsLegoRoboticsClassCode(classCode) ? 35 : 45;
            const verifyRadiosLoc = dialog.locator('input[type="radio"]');
            const waitStart = Date.now();
            while (Date.now() - waitStart < 2500) {
              const rCount =
                typeof (verifyRadiosLoc as any).count === "function"
                  ? await (verifyRadiosLoc as any).count().catch(() => 0)
                  : minVerifyRadios;
              if (rCount >= minVerifyRadios) break;
              await page.waitForTimeout(200);
            }
            const compVerifyRes = await verifyCheckpointCompetencyRadios(
              dialog,
              desiredCompetencyScores,
              classCode
            );
            isCompetencyMatch = compVerifyRes.matched;
            competencyMismatches = compVerifyRes.mismatches;
          }

          let isCheckpointScoreMatch = true;
          let checkpointScoreMismatches: string[] = [];
          if (isCheckpointModal && appliedCheckpointWritePlanPw) {
            const cpScoreVerifyRes = await verifyCheckpointLtThInModal(
              dialog,
              appliedCheckpointWritePlanPw
            );
            isCheckpointScoreMatch = cpScoreVerifyRes.matched;
            checkpointScoreMismatches = cpScoreVerifyRes.mismatches;
          }

          const isMatch = isTextMatch && isCompetencyMatch && isCheckpointScoreMatch;

          await closeModalSafely(dialog, 250);

          // BOTH business API response AND full DOM readback must succeed
          if (!apiSuccess || !isMatch) {
            const compErrNote =
              !isCompetencyMatch && competencyMismatches.length > 0
                ? ` | Lệch [ĐNL]: ${competencyMismatches.slice(0, 3).join("; ")}`
                : "";
            const cpScoreErrNote =
              !isCheckpointScoreMatch && checkpointScoreMismatches.length > 0
                ? ` | Lệch điểm LT/TH: ${checkpointScoreMismatches.slice(0, 3).join("; ")}`
                : "";
            const apiErrNote =
              !apiSuccess && apiValidationErrorReason ? ` | API: ${apiValidationErrorReason}` : "";
            throw new Error(
              `Không thể xác minh nội dung sau khi lưu (Read-after-Write check failed: apiSuccess=${apiSuccess}, isContentMatch=${isTextMatch}, isCompetencyMatch=${isCompetencyMatch}, isCheckpointScoreMatch=${isCheckpointScoreMatch}${compErrNote}${cpScoreErrNote}${apiErrNote}).`
            );
          }
          }

          // Re-verify in-flight CAS hash lock and roster/attendance eligibility before marking VERIFIED
          const postCas = checkEligibilityAndCas({
            targetStudentId: record.studentId,
            targetStudentName: studentName,
            approvedTextVal: approvedText,
            approvedHashVal: approvedHash,
            fallbackStudent: student,
            requireNonDraft: true,
          });
          if (!postCas.ok) {
            if (postCas.demoteToDraft && postCas.latestRec && postCas.latestRec.status !== "DRAFT") {
              sessionFeedbackRepo.updateStatus(
                classId,
                sessionId,
                record.studentId,
                "DRAFT",
                null,
                postCas.reason,
                approvedHash
              );
            }
            throw new Error(`IN_FLIGHT_DRIFT: ${postCas.reason}`);
          }

          // Mark as VERIFIED in SQLite locked by approvedHash
          const verifiedAt = new Date().toISOString();
          sessionFeedbackRepo.updateStatus(
            classId,
            sessionId,
            record.studentId,
            "VERIFIED",
            verifiedAt,
            null,
            approvedHash
          );
          if (
            isCheckpointModal &&
            desiredCompetencyScores &&
            typeof (sessionFeedbackRepo as any).markCheckpointLmsCompetencyVerified === "function"
          ) {
            if (appliedCheckpointWritePlanPw) {
              (sessionFeedbackRepo as any).markCheckpointLmsCompetencyVerified(
                classId,
                sessionId,
                record.studentId,
                safeParseCompScoresSc(desiredCompetencyScores, cpHashClassHintSc),
                verifiedAt,
                approvedHash,
                {
                  slotTheoryScore: appliedCheckpointWritePlanPw.theoryScore,
                  slotPracticeScore: appliedCheckpointWritePlanPw.practiceScore,
                  lmsTheoryQuestionResults: appliedCheckpointWritePlanPw.theoryQuestionResults,
                }
              );
            } else {
              (sessionFeedbackRepo as any).markCheckpointLmsCompetencyVerified(
                classId,
                sessionId,
                record.studentId,
                safeParseCompScoresSc(desiredCompetencyScores, cpHashClassHintSc),
                verifiedAt,
                approvedHash
              );
            }
          }

          jobLogRepo.add({
            jobId,
            jobType: "SAVE_COMMENTS",
            classId,
            sessionId,
            studentId: record.studentId,
            level: "SUCCESS",
            message: `Đã lưu & đối chiếu VERIFIED nhận xét của học viên '${studentName}'.`,
          });

          return {
            studentId: record.studentId,
            fullName: studentName,
            success: true,
            verified: true,
          };
        } catch (itemErr: any) {
          if (saveMutationDispatched) {
            await page.waitForTimeout(350).catch(() => {});
          }
          await page
            .screenshot({ path: resolveDebugScreenshotPath("debug_save_comment_error.png") })
            .catch(() => {});
          // Only press Escape if a comment modal dialog is actually open (pressing Escape when no modal is open closes the MUI Class Drawer!)
          if (typeof LmsHelpers?.ensureCleanDialogAndToast === "function") {
            await LmsHelpers.ensureCleanDialogAndToast(page, interceptor).catch(() => {});
          }
          const rawErrMsg = itemErr instanceof Error ? itemErr.message : String(itemErr);
          const itemErrCodePw =
            itemErr && typeof itemErr === "object" && typeof itemErr.errorCode === "string"
              ? itemErr.errorCode
              : undefined;
          const itemConflictPw: CheckpointScoreConflictDetail | undefined =
            itemErr && typeof itemErr === "object" && itemErr.checkpointScoreConflict
              ? itemErr.checkpointScoreConflict
              : undefined;
          const isOverwriteConfirmRequiredPw =
            itemErrCodePw === "CHECKPOINT_SCORE_OVERWRITE_CONFIRM_REQUIRED";
          const isCheckpointMissingCompetency = rawErrMsg.startsWith(
            "CHECKPOINT_COMPETENCY_REQUIRED:"
          );
          const errMsg = rawErrMsg.replace(/^CHECKPOINT_COMPETENCY_REQUIRED:\s*/i, "");

          // Only update status if the record was NOT concurrently edited into a new DRAFT while saving
          const latestOnError = getLatestFeedbackRecord(record.studentId);
          const wasEditedDuringSave =
            latestOnError &&
            (latestOnError.contentHash !== approvedHash ||
              (latestOnError.finalText || "") !== approvedText ||
              latestOnError.status === "DRAFT");

          if (!wasEditedDuringSave) {
            if (isOverwriteConfirmRequiredPw) {
              sessionFeedbackRepo.updateStatus(
                classId,
                sessionId,
                record.studentId,
                prevStatusBeforeSavingPw === "SAVING" ? "APPROVED" : prevStatusBeforeSavingPw,
                preSaveRecord.verifiedAt ?? null,
                preSaveRecord.errorMessage ?? null,
                approvedHash
              );
            } else {
              sessionFeedbackRepo.updateStatus(
                classId,
                sessionId,
                record.studentId,
                isCheckpointMissingCompetency ? "APPROVED" : "FAILED",
                null,
                errMsg,
                approvedHash
              );
            }
          }

          jobLogRepo.add({
            jobId,
            jobType: "SAVE_COMMENTS",
            classId,
            sessionId,
            studentId: record.studentId,
            level: isOverwriteConfirmRequiredPw ? "WARN" : isRetryPass ? "ERROR" : "WARN",
            message: `${isOverwriteConfirmRequiredPw ? "Chờ xác nhận ghi đè điểm Checkpoint" : "Lỗi khi lưu nhận xét"} của '${studentName}'${isRetryPass ? " (Lượt 2)" : ""}: ${errMsg}`,
          });

          if (
            !isRetryPass &&
            !saveMutationDispatched &&
            !isCheckpointMissingCompetency &&
            !isOverwriteConfirmRequiredPw &&
            isRetryablePreSaveUiError(rawErrMsg)
          ) {
            preSaveRetryEligibleIds.add(record.studentId);
          } else {
            preSaveRetryEligibleIds.delete(record.studentId);
          }

          if (
            saveMutationDispatched &&
            !isCheckpointMissingCompetency &&
            !isOverwriteConfirmRequiredPw &&
            !wasEditedDuringSave &&
            isWaitForResponseTimeoutError(rawErrMsg)
          ) {
            postSaveTimeoutReconcileIds.add(record.studentId);
            lastProcessedWasTimeout = true;
          } else {
            lastProcessedWasTimeout = false;
          }

          return {
            studentId: record.studentId,
            fullName: studentName,
            success: false,
            verified: false,
            error: errMsg,
            ...(itemErrCodePw ? { errorCode: itemErrCodePw } : {}),
            ...(itemConflictPw ? { checkpointScoreConflict: itemConflictPw } : {}),
          };
        }
      };

      // Pass 1: Run through all candidate records
      for (const record of validRecords) {
        const itemRes = await processSingleStudentRecord(record, false);
        results.push(itemRes);
      }

      // Pass 2 (Auto-Retry): Automatically retry ONLY records that failed before Save was clicked
      const retryCandidates = validRecords.filter((rec) => {
        const resItem = results.find((r) => r.studentId === rec.studentId);
        return (
          resItem &&
          !resItem.success &&
          preSaveRetryEligibleIds.has(rec.studentId) &&
          isRetryablePreSaveUiError(resItem.error)
        );
      });

      if (retryCandidates.length > 0) {
        jobLogRepo.add({
          jobId,
          jobType: "SAVE_COMMENTS",
          classId,
          sessionId,
          level: "INFO",
          message: `Đang tự động chạy vét lại (Lượt 2) cho ${retryCandidates.length} học viên bị nghẽn giao diện ở lượt đầu...`,
        });
        if (typeof LmsHelpers?.ensureCleanDialogAndToast === "function") {
          await LmsHelpers.ensureCleanDialogAndToast(page, interceptor);
        }
        if (typeof LmsHelpers?.ensureCommentsSlotReady === "function") {
          await LmsHelpers.ensureCommentsSlotReady(page, classCode, slotNumber, {
            reopenDrawerIfClosed: true,
            waitForTableMs: 5000,
          });
        }
        for (const rec of retryCandidates) {
          const retryRes = await processSingleStudentRecord(rec, true);
          const idx = results.findIndex((r) => r.studentId === rec.studentId);
          if (idx >= 0) {
            results[idx] = retryRes;
          }
        }
      }

      // Unified End-of-Batch 1-Shot Verification + Post-Timeout Server Reconciliation (0 extra Save clicks):
      // 1) Multi-student fast-sequential batches verify all pending students with ONE GetClassById call
      //    (trying In-Drawer Refresh first, then Drawer close/re-open if needed) instead of re-opening N modals.
      // 2) Lazy View-Mode DOM Read-after-Write is invoked ONLY for fallback cases:
      //    - GetClassById unavailable/invalid, replica-lag empty server comment, or ambiguous duplicate-name match
      //    - Post-timeout reconciliation candidates (which always require BOTH GetClassById + View-Mode DOM Read-after-Write).
      const batchVerifyCandidates = validRecords.filter((rec) => {
        const resItem = results.find((r) => r.studentId === rec.studentId);
        return Boolean(
          resItem && resItem.success && !resItem.verified && pendingBatchVerifyIds.has(rec.studentId)
        );
      });
      const postTimeoutCandidates = validRecords.filter((rec) => {
        const resItem = results.find((r) => r.studentId === rec.studentId);
        return Boolean(
          resItem && !resItem.success && postSaveTimeoutReconcileIds.has(rec.studentId)
        );
      });

      if (batchVerifyCandidates.length > 0 || postTimeoutCandidates.length > 0) {
        try {
          if (typeof LmsHelpers?.ensureCleanDialogAndToast === "function") {
            await LmsHelpers.ensureCleanDialogAndToast(page, interceptor).catch(() => {});
          }

          const parseValidClassPayload = async (freshClassResponse: any) => {
            const freshStatus =
              freshClassResponse && typeof freshClassResponse.status === "function"
                ? freshClassResponse.status()
                : 0;
            const freshJson =
              (freshStatus === 200 || freshStatus === 201) &&
              freshClassResponse &&
              typeof (freshClassResponse as any).json === "function"
                ? await (freshClassResponse as any).json().catch(() => null)
                : null;
            const hasNoGqlErrors =
              Boolean(freshJson) &&
              (!Array.isArray(freshJson.errors) || freshJson.errors.length === 0);
            const clsPayload = hasNoGqlErrors
              ? freshJson?.data?.classesById ||
                freshJson?.data?.class ||
                freshJson?.data?.getClassById
              : null;
            const payloadClassCode = String(
              clsPayload?.name || clsPayload?.code || clsPayload?.classCode || ""
            )
              .trim()
              .toUpperCase();
            const isValid =
              Boolean(clsPayload && typeof clsPayload === "object") &&
              (!payloadClassCode || payloadClassCode === classCode || payloadClassCode === classId);
            return isValid ? clsPayload : null;
          };

          const waitForDispatchedGetClassResponse = async (
            triggerFn: () => Promise<void>,
            dispatchWaitMs = 600,
            responseTimeoutMs = 15000
          ): Promise<any | null> => {
            if (typeof interceptor?.waitForApiResponse !== "function") {
              await triggerFn();
              return null;
            }
            const dispatchedReqs = new Set<any>();
            const onReq = (req: any) => {
              try {
                const url = typeof req?.url === "function" ? String(req.url()) : "";
                const method = typeof req?.method === "function" ? String(req.method()) : "";
                if (!/lms-api\.mindx\.edu\.vn/i.test(url) || method.toUpperCase() !== "POST") return;
                const postData = typeof req?.postData === "function" ? req.postData() : "";
                if (
                  typeof postData === "string" &&
                  /operationName["']?\s*:\s*["']GetClassById["']/i.test(postData)
                ) {
                  dispatchedReqs.add(req);
                }
              } catch {
                // ignore malformed request in listener
              }
            };
            const canListenReq = typeof (page as any).on === "function";
            if (canListenReq) {
              (page as any).on("request", onReq);
            }
            const respPromise = interceptor
              .waitForApiResponse(/lms-api\.mindx\.edu\.vn/i, {
                method: "POST",
                timeoutMs: responseTimeoutMs,
                operationName: /^GetClassById$/i,
              })
              .catch(() => null);
            try {
              await triggerFn();
              if (canListenReq) {
                const startWait = Date.now();
                while (dispatchedReqs.size === 0 && Date.now() - startWait < dispatchWaitMs) {
                  const raceRes = await Promise.race([
                    respPromise.then((r) => ({ tag: "resp" as const, r })),
                    page.waitForTimeout(80).then(() => ({ tag: "tick" as const })),
                  ]);
                  if (raceRes.tag === "resp") {
                    return raceRes.r;
                  }
                }
                if (dispatchedReqs.size === 0) {
                  return null;
                }
              }
              return await respPromise;
            } finally {
              if (canListenReq && typeof (page as any).off === "function") {
                (page as any).off("request", onReq);
              }
            }
          };

          let clsPayload: any = null;
          let didReopenDrawer = false;

          // Attempt 1: In-Drawer Refresh button (fastest, 0 Drawer teardown)
          const currentDrawer = page
            .locator('div[aria-labelledby="class-detail"], .MuiDrawer-paperAnchorRight')
            .first();
          if (await currentDrawer.isVisible().catch(() => false)) {
            const refreshBtn = currentDrawer
              .locator(
                'button:has([data-testid="RefreshIcon"]), button[aria-label*="refresh" i], button[aria-label*="làm mới" i], button[title*="Làm mới" i]'
              )
              .first();
            if (await refreshBtn.isVisible().catch(() => false)) {
              const refreshResp = await waitForDispatchedGetClassResponse(
                async () => {
                  await refreshBtn.click({ force: true }).catch(() => {});
                  await page.waitForTimeout(120);
                },
                600,
                15000
              );
              clsPayload = await parseValidClassPayload(refreshResp);
            }
          }

          // Attempt 2: Close existing Drawer and re-open via LmsHelpers.openClassDrawer to trigger fresh GetClassById
          if (!clsPayload && typeof LmsHelpers?.openClassDrawer === "function") {
            const existingDrawer = page
              .locator('div[aria-labelledby="class-detail"], .MuiDrawer-paperAnchorRight')
              .first();
            if (await existingDrawer.isVisible().catch(() => false)) {
              const backBtn = existingDrawer.locator('button:has-text("Back")').first();
              if (await backBtn.isVisible().catch(() => false)) {
                await backBtn.click({ force: true }).catch(() => {});
              } else if (typeof page.keyboard?.press === "function") {
                await page.keyboard.press("Escape").catch(() => {});
              }
              await page.waitForTimeout(300);
              if (await existingDrawer.isVisible().catch(() => false)) {
                const backdrop = page.locator(".MuiBackdrop-root").first();
                if (await backdrop.isVisible().catch(() => false)) {
                  await backdrop.click({ position: { x: 10, y: 10 }, force: true }).catch(() => {});
                  await page.waitForTimeout(350);
                }
              }
            }
            const reopenResp = await waitForDispatchedGetClassResponse(
              async () => {
                await LmsHelpers.openClassDrawer(page, classCode);
              },
              600,
              15000
            );
            didReopenDrawer = true;
            clsPayload = await parseValidClassPayload(reopenResp);
          }

          if (clsPayload) {
            ingestClassPayloadIntoIdentity(clsPayload);
          }

          const slotsArr = Array.isArray(clsPayload?.slots) ? clsPayload.slots : [];
          const matchedServerSlot = clsPayload
            ? slotsArr.find(
                (s: any) => s && typeof s.index === "number" && s.index + 1 === slotNumber
              ) ||
              (slotsArr.length > slotIndex &&
              slotsArr.every((s: any) => !s || typeof s.index !== "number")
                ? slotsArr[slotIndex]
                : null)
            : null;
          const serverAttendances: any[] = Array.isArray(matchedServerSlot?.studentAttendance)
            ? matchedServerSlot.studentAttendance
            : [];
          const isValidServerClassPayload =
            Boolean(clsPayload && typeof clsPayload === "object") && serverAttendances.length > 0;

          const rosterSlugCounts = new Map<string, number>();
          for (const st of classRoster) {
            const slug = toStudentLookupSlug(st.fullName || "");
            if (slug) {
              rosterSlugCounts.set(slug, (rosterSlugCounts.get(slug) || 0) + 1);
            }
          }

          let commentsTablePrepared = false;
          const ensureCommentsTableReadyOnce = async () => {
            if (commentsTablePrepared) return;
            commentsTablePrepared = true;
            const reconcileDrawer = page
              .locator('div[aria-labelledby="class-detail"], .MuiDrawer-paperAnchorRight')
              .first();
            const existingRowsCount =
              typeof (reconcileDrawer.locator(".comment-list-table table tbody tr, table tbody tr") as any)
                .count === "function"
                ? await reconcileDrawer
                    .locator(".comment-list-table table tbody tr, table tbody tr")
                    .count()
                    .catch(() => 0)
                : 0;
            if (didReopenDrawer || existingRowsCount === 0) {
              if (typeof LmsHelpers?.switchDrawerTab === "function") {
                await LmsHelpers.switchDrawerTab(page, SELECTORS.tabs.comments).catch(() => {});
                await page.waitForTimeout(350);
              }
              if (typeof LmsHelpers?.ensureCommentsSlotReady === "function") {
                await LmsHelpers.ensureCommentsSlotReady(page, classCode, slotNumber, {
                  reopenDrawerIfClosed: true,
                  waitForTableMs: 5000,
                });
              }
            }
          };

          const verifyStudentInViewModeDom = async (rec: SessionFeedbackRecord): Promise<{
            matched: boolean;
            competencyVerified?: boolean;
            errorMsg?: string;
          }> => {
            try {
              await ensureCommentsTableReadyOnce();
              const student = hasStudentRepoCheck
                ? studentRepo.findOne(rec.studentId, classId)
                : undefined;
              const studentName = student?.fullName || rec.studentId;
              const approvedText = rec.finalText || "";
              const { expectedRawNorm, expectedPlainNorm } = normalizeExpectedComment(approvedText);

              const targetSlug = toStudentLookupSlug(studentName);
              const isUniqueSlug =
                Boolean(targetSlug) && (rosterSlugCounts.get(targetSlug) || 0) <= 1;
              const escapedStudentId = rec.studentId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
              const escapedName = studentName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
              const exactNameLineRegex = new RegExp(
                `(?:^|[\\r\\n\\t|]|\\b${escapedStudentId}[ \\t]+)${escapedName}(?:$|[\\r\\n\\t|])`,
                "i"
              );

              const reconcileDrawer = page
                .locator('div[aria-labelledby="class-detail"], .MuiDrawer-paperAnchorRight')
                .first();
              const idRow = reconcileDrawer
                .locator(
                  `tr[data-student-id="${rec.studentId}"], tr[data-id="${rec.studentId}"], [data-student-id="${rec.studentId}"]`
                )
                .first();
              const idRowCount =
                typeof (idRow as any).count === "function"
                  ? await (idRow as any).count().catch(() => 0)
                  : 0;
              const explicitAttr =
                idRowCount > 0
                  ? (await idRow
                      .getAttribute("data-student-id", { timeout: 500 } as any)
                      .catch(() => null)) ||
                    (await idRow
                      .getAttribute("data-id", { timeout: 500 } as any)
                      .catch(() => null))
                  : null;

              let targetRow: any = explicitAttr === rec.studentId ? idRow : null;
              if (!targetRow) {
                if (!isUniqueSlug && classRoster.length > 1) {
                  return {
                    matched: false,
                    errorMsg: `Không xác định được duy nhất dòng của học viên '${studentName}' (trùng tên không có ID rõ ràng).`,
                  };
                }
                const bodyRows = reconcileDrawer.locator(
                  ".comment-list-table table tbody tr, table tbody tr"
                );
                const rowCount =
                  typeof (bodyRows as any).count === "function"
                    ? await (bodyRows as any).count().catch(() => 0)
                    : 0;
                const matchedIndices: number[] = [];
                for (let rIdx = 0; rIdx < rowCount; rIdx++) {
                  const candidateRow = bodyRows.nth(rIdx);
                  const rawRowText = (await candidateRow.innerText().catch(() => "")).normalize("NFC");
                  const cleanedMultiline = rawRowText
                    .split(/[\r\n\t|]+/)
                    .map((line: string) => line.replace(/\s+/g, " ").trim())
                    .filter(Boolean)
                    .join("\n");
                  if (exactNameLineRegex.test(cleanedMultiline)) {
                    matchedIndices.push(rIdx);
                  }
                }
                if (matchedIndices.length === 1) {
                  targetRow = bodyRows.nth(matchedIndices[0]);
                }
              }

              if (!targetRow) {
                return {
                  matched: false,
                  errorMsg: `Không tìm thấy dòng của học viên '${studentName}' khi đối chiếu lại DOM.`,
                };
              }

              await targetRow.scrollIntoViewIfNeeded().catch(() => {});
              await page.waitForTimeout(120);
              const verifyBtn = targetRow
                .locator('button:has-text("Nhận xét học sinh"), button:has-text("Nhận xét")')
                .first();
              const dialog = page.locator('[role="dialog"]').first();

              let openErr: unknown = null;
              for (let attempt = 1; attempt <= 2; attempt++) {
                try {
                  if (attempt > 1) {
                    await interceptor.dismissForbiddenToast();
                    await page.waitForTimeout(300);
                  }
                  await verifyBtn.click({ force: true });
                  await dialog.waitFor({ state: "visible", timeout: 5000 });
                  openErr = null;
                  break;
                } catch (err) {
                  openErr = err;
                }
              }
              if (openErr) {
                return {
                  matched: false,
                  errorMsg: `Không mở được modal xem lại của '${studentName}': ${
                    openErr instanceof Error ? openErr.message : String(openErr)
                  }`,
                };
              }
              await page.waitForTimeout(250);

              const recCpData = safeParseCheckpointDataJson(rec.checkpointDataJson);
              const recDesiredComp = recCpData?.competencyScores ?? null;
              const isCpHintForRec = detectedAnyCheckpointSession || Boolean(recDesiredComp);
              const {
                normalizedCandidates: normDomCandidates,
                detectedCheckpoint: domDetectedCp,
              } = await readDialogCommentCandidates(dialog, isCpHintForRec);

              let isCompMatch = true;
              let compMismatchNote = "";
              let compVerifiedForRec = false;
              if (domDetectedCp && recDesiredComp) {
                const minVerifyRadios = safeIsLegoRoboticsClassCode(classCode) ? 35 : 45;
                const verifyRadiosLoc = dialog.locator('input[type="radio"]');
                const waitStart = Date.now();
                while (Date.now() - waitStart < 2500) {
                  const rCount =
                    typeof (verifyRadiosLoc as any).count === "function"
                      ? await (verifyRadiosLoc as any).count().catch(() => 0)
                      : minVerifyRadios;
                  if (rCount >= minVerifyRadios) break;
                  await page.waitForTimeout(200);
                }
                const compVerifyRes = await verifyCheckpointCompetencyRadios(
                  dialog,
                  recDesiredComp,
                  classCode
                );
                isCompMatch = compVerifyRes.matched;
                compVerifiedForRec = compVerifyRes.matched;
                if (!isCompMatch && compVerifyRes.mismatches.length > 0) {
                  compMismatchNote = ` | Lệch [ĐNL]: ${compVerifyRes.mismatches.slice(0, 3).join("; ")}`;
                }
              }

              await closeModalSafely(dialog, 250);

              const domExactMatch =
                expectedPlainNorm.length > 0 &&
                normDomCandidates.length > 0 &&
                normDomCandidates.every(
                  (actual) => actual === expectedPlainNorm || actual === expectedRawNorm
                );

              return domExactMatch && isCompMatch
                ? { matched: true, competencyVerified: compVerifiedForRec }
                : {
                    matched: false,
                    errorMsg: !isCompMatch
                      ? `Nội dung hoặc 9 ô [ĐNL] đọc lại trên LMS DOM của '${studentName}' không khớp với bản đã duyệt${compMismatchNote}.`
                      : `Nội dung đọc lại trên LMS DOM của '${studentName}' không khớp với bản đã duyệt.`,
                  };
            } catch (domErr) {
              if (typeof LmsHelpers?.ensureCleanDialogAndToast === "function") {
                await LmsHelpers.ensureCleanDialogAndToast(page, interceptor).catch(() => {});
              }
              return {
                matched: false,
                errorMsg: domErr instanceof Error ? domErr.message : String(domErr),
              };
            }
          };

          const inspectServerAttendanceForRecord = (rec: SessionFeedbackRecord, studentName: string) => {
            const approvedText = rec.finalText || "";
            const { expectedRawNorm, expectedPlainNorm } = normalizeExpectedComment(approvedText);
            const targetSlug = toStudentLookupSlug(studentName);
            const isUniqueSlug =
              Boolean(targetSlug) && (rosterSlugCounts.get(targetSlug) || 0) <= 1;

            const matchedServerAtts = serverAttendances.filter((att: any) => {
              if (!att || typeof att !== "object") return false;
              const crmId = String(att?.student?.id || att?.studentId || "").trim();
              if (crmId && crmId === rec.studentId) return true;
              const crmName = String(att?.student?.fullName || att?.fullName || "").trim();
              const crmSlug = toStudentLookupSlug(crmName);
              return Boolean(isUniqueSlug && crmSlug && crmSlug === targetSlug);
            });

            if (matchedServerAtts.length !== 1) {
              return { status: "AMBIGUOUS_OR_MISSING" as const };
            }

            const serverAtt = matchedServerAtts[0];
            const rawAreas: any[] = Array.isArray(serverAtt.commentByAreas)
              ? serverAtt.commentByAreas
              : [];
            const rawContentAreas = rawAreas.filter(
              (a: any) =>
                isPlainJsonObject(a) &&
                (!a.type || String(a.type).toUpperCase() === "CONTENT")
            );
            const hasMalformedContentArea = rawContentAreas.some(
              (a: any) =>
                Object.prototype.hasOwnProperty.call(a, "content") &&
                a.content !== undefined &&
                typeof a.content !== "string"
            );
            if (hasMalformedContentArea) {
              return { status: "MISMATCH" as const };
            }
            const serverAreaTexts = rawContentAreas
              .map((a: any) =>
                typeof a.content === "string"
                  ? decodeHtmlEntitiesAndNormalizeComment(a.content)
                  : ""
              )
              .filter(Boolean);
            const directServerText =
              typeof serverAtt.comment === "string"
                ? decodeHtmlEntitiesAndNormalizeComment(serverAtt.comment)
                : "";
            const hasAnyServerText = Boolean(directServerText || serverAreaTexts.length > 0);
            const directMatches =
              !directServerText ||
              directServerText === expectedPlainNorm ||
              directServerText === expectedRawNorm;
            const areasAllMatch =
              serverAreaTexts.length === 0 ||
              serverAreaTexts.every(
                (t: string) => t === expectedPlainNorm || t === expectedRawNorm
              );

            const recCpDataForServer = safeParseCheckpointDataJson(rec.checkpointDataJson);
            const recDesiredCompForServer = recCpDataForServer?.competencyScores ?? null;
            if (recDesiredCompForServer) {
              const rateErr = validateCheckpointRateAreasList(
                rawAreas,
                {
                  classId,
                  classCode,
                  sessionId,
                  slotNumber,
                  studentId: rec.studentId,
                  commentText: approvedText,
                  isCheckpointModal: true,
                  expectedCompetencyScores: recDesiredCompForServer,
                },
                { requireWhenEmpty: true }
              );
              if (rateErr) {
                return { status: hasAnyServerText ? ("MISMATCH" as const) : ("EMPTY_LAG" as const) };
              }
            }

            const serverExactMatch =
              expectedPlainNorm.length > 0 &&
              hasAnyServerText &&
              directMatches &&
              areasAllMatch;

            if (serverExactMatch) {
              return { status: "EXACT_MATCH" as const };
            }
            if (hasAnyServerText) {
              return { status: "MISMATCH" as const };
            }
            return { status: "EMPTY_LAG" as const };
          };

          const markBatchCandidateVerified = (
            rec: SessionFeedbackRecord,
            studentName: string,
            studentObj: any,
            sourceLabel: string,
            competencyVerified = false
          ) => {
            const approvedText = rec.finalText || "";
            const approvedHash = rec.contentHash || "";
            const postCas = checkEligibilityAndCas({
              targetStudentId: rec.studentId,
              targetStudentName: studentName,
              approvedTextVal: approvedText,
              approvedHashVal: approvedHash,
              fallbackStudent: studentObj,
              requireNonDraft: true,
            });
            const resIdx = results.findIndex((r) => r.studentId === rec.studentId);
            if (!postCas.ok) {
              if (postCas.demoteToDraft && postCas.latestRec && postCas.latestRec.status !== "DRAFT") {
                sessionFeedbackRepo.updateStatus(
                  classId,
                  sessionId,
                  rec.studentId,
                  "DRAFT",
                  null,
                  postCas.reason,
                  approvedHash
                );
              }
              if (resIdx >= 0) {
                results[resIdx] = {
                  studentId: rec.studentId,
                  fullName: studentName,
                  success: false,
                  verified: false,
                  error: `IN_FLIGHT_DRIFT: ${postCas.reason}`,
                };
              }
              return false;
            }
            const verifiedAt = new Date().toISOString();
            sessionFeedbackRepo.updateStatus(
              classId,
              sessionId,
              rec.studentId,
              "VERIFIED",
              verifiedAt,
              null,
              approvedHash
            );
            const recCpData = safeParseCheckpointDataJson(rec.checkpointDataJson);
            const recDesiredComp = recCpData?.competencyScores ?? null;
            if (
              competencyVerified &&
              recDesiredComp &&
              typeof (sessionFeedbackRepo as any).markCheckpointLmsCompetencyVerified === "function"
            ) {
              (sessionFeedbackRepo as any).markCheckpointLmsCompetencyVerified(
                classId,
                sessionId,
                rec.studentId,
                safeParseCompScoresSc(recDesiredComp, recCpData?.isLego ? "LEGO" : classCode),
                verifiedAt,
                approvedHash
              );
            }
            jobLogRepo.add({
              jobId,
              jobType: "SAVE_COMMENTS",
              classId,
              sessionId,
              studentId: rec.studentId,
              level: "SUCCESS",
              message: `Đã lưu & đối chiếu (${sourceLabel}) VERIFIED nhận xét của học viên '${studentName}'.`,
            });
            if (resIdx >= 0) {
              results[resIdx] = {
                studentId: rec.studentId,
                fullName: studentName,
                success: true,
                verified: true,
              };
            }
            return true;
          };

          const markBatchCandidateFailed = (
            rec: SessionFeedbackRecord,
            studentName: string,
            errMsg: string
          ) => {
            const approvedText = rec.finalText || "";
            const approvedHash = rec.contentHash || "";
            const latestOnError = getLatestFeedbackRecord(rec.studentId);
            const wasEditedDuringSave =
              latestOnError &&
              (latestOnError.contentHash !== approvedHash ||
                (latestOnError.finalText || "") !== approvedText ||
                latestOnError.status === "DRAFT");
            if (!wasEditedDuringSave) {
              sessionFeedbackRepo.updateStatus(
                classId,
                sessionId,
                rec.studentId,
                "FAILED",
                null,
                errMsg,
                approvedHash
              );
            }
            jobLogRepo.add({
              jobId,
              jobType: "SAVE_COMMENTS",
              classId,
              sessionId,
              studentId: rec.studentId,
              level: "ERROR",
              message: `Đối chiếu cuối lớp thất bại cho học viên '${studentName}': ${errMsg}`,
            });
            const resIdx = results.findIndex((r) => r.studentId === rec.studentId);
            if (resIdx >= 0) {
              results[resIdx] = {
                studentId: rec.studentId,
                fullName: studentName,
                success: false,
                verified: false,
                error: errMsg,
              };
            }
          };

          // Step A: Reconcile fast-sequential deferred batch candidates (1-shot GetClassById first, lazy DOM fallback only if needed)
          const fallbackDomQueue: Array<{
            rec: SessionFeedbackRecord;
            studentName: string;
            studentObj: any;
            reasonLabel: string;
          }> = [];

          for (const rec of batchVerifyCandidates) {
            const studentObj = hasStudentRepoCheck
              ? studentRepo.findOne(rec.studentId, classId)
              : undefined;
            const studentName = studentObj?.fullName || rec.studentId;
            const approvedText = rec.finalText || "";
            const approvedHash = rec.contentHash || "";

            const preCas = checkEligibilityAndCas({
              targetStudentId: rec.studentId,
              targetStudentName: studentName,
              approvedTextVal: approvedText,
              approvedHashVal: approvedHash,
              fallbackStudent: studentObj,
              requireNonDraft: true,
            });
            if (!preCas.ok) {
              if (preCas.demoteToDraft && preCas.latestRec && preCas.latestRec.status !== "DRAFT") {
                sessionFeedbackRepo.updateStatus(
                  classId,
                  sessionId,
                  rec.studentId,
                  "DRAFT",
                  null,
                  preCas.reason,
                  approvedHash
                );
              }
              const resIdx = results.findIndex((r) => r.studentId === rec.studentId);
              if (resIdx >= 0) {
                results[resIdx] = {
                  studentId: rec.studentId,
                  fullName: studentName,
                  success: false,
                  verified: false,
                  error: `IN_FLIGHT_DRIFT: ${preCas.reason}`,
                };
              }
              continue;
            }

            if (!isValidServerClassPayload) {
              fallbackDomQueue.push({
                rec,
                studentName,
                studentObj,
                reasonLabel: "DOM Read-after-Write dự phòng",
              });
              continue;
            }

            const serverCheck = inspectServerAttendanceForRecord(rec, studentName);
            if (serverCheck.status === "EXACT_MATCH") {
              markBatchCandidateVerified(
                rec,
                studentName,
                studentObj,
                "GetClassById đối chiếu gộp 1 lần"
              );
            } else if (serverCheck.status === "MISMATCH") {
              markBatchCandidateFailed(
                rec,
                studentName,
                "Đối chiếu gộp cuối lớp (GetClassById) phát hiện nội dung trên LMS không khớp với bản đã duyệt."
              );
            } else {
              fallbackDomQueue.push({
                rec,
                studentName,
                studentObj,
                reasonLabel:
                  serverCheck.status === "EMPTY_LAG"
                    ? "DOM Read-after-Write bù trễ máy chủ"
                    : "DOM Read-after-Write xác định ID dòng",
              });
            }
          }

          // Run lazy View-Mode DOM Read-after-Write ONLY for students needing fallback
          for (const fbItem of fallbackDomQueue) {
            const domRes = await verifyStudentInViewModeDom(fbItem.rec);
            if (domRes.matched) {
              markBatchCandidateVerified(
                fbItem.rec,
                fbItem.studentName,
                fbItem.studentObj,
                fbItem.reasonLabel,
                Boolean(domRes.competencyVerified)
              );
            } else {
              markBatchCandidateFailed(
                fbItem.rec,
                fbItem.studentName,
                domRes.errorMsg ||
                  `Không thể xác minh nội dung sau khi lưu cho '${fbItem.studentName}'.`
              );
            }
          }

          // Step B: Reconcile Pass 2B post-timeout candidates (MUST pass BOTH GetClassById EXACT_MATCH + View-Mode DOM Read-after-Write)
          if (postTimeoutCandidates.length > 0 && isValidServerClassPayload) {
            for (const rec of postTimeoutCandidates) {
              const studentObj = hasStudentRepoCheck
                ? studentRepo.findOne(rec.studentId, classId)
                : undefined;
              const studentName = studentObj?.fullName || rec.studentId;
              const approvedText = rec.finalText || "";
              const approvedHash = rec.contentHash || "";

              const preCas = checkEligibilityAndCas({
                targetStudentId: rec.studentId,
                targetStudentName: studentName,
                approvedTextVal: approvedText,
                approvedHashVal: approvedHash,
                fallbackStudent: studentObj,
                requireNonDraft: true,
              });
              if (!preCas.ok) {
                continue;
              }

              const serverCheck = inspectServerAttendanceForRecord(rec, studentName);
              if (serverCheck.status !== "EXACT_MATCH") {
                continue;
              }

              const domRes = await verifyStudentInViewModeDom(rec);
              if (!domRes.matched) {
                continue;
              }

              markBatchCandidateVerified(
                rec,
                studentName,
                studentObj,
                "GetClassById + DOM Read-after-Write sau phản hồi chậm",
                Boolean(domRes.competencyVerified)
              );
            }
          }
        } catch {
          // Best-effort end-of-batch verification & post-timeout reconciliation; preserve fail-closed statuses
          for (const rec of batchVerifyCandidates) {
            const resItem = results.find((r) => r.studentId === rec.studentId);
            if (resItem && resItem.success && !resItem.verified) {
              const studentObj = hasStudentRepoCheck
                ? studentRepo.findOne(rec.studentId, classId)
                : undefined;
              const studentName = studentObj?.fullName || rec.studentId;
              const approvedText = rec.finalText || "";
              const approvedHash = rec.contentHash || "";
              const latestOnErr = getLatestFeedbackRecord(rec.studentId);
              const wasEdited =
                latestOnErr &&
                (latestOnErr.contentHash !== approvedHash ||
                  (latestOnErr.finalText || "") !== approvedText ||
                  latestOnErr.status === "DRAFT");
              const errMsg = "Không thể đối chiếu cuối lớp với LMS sau khi bấm Lưu.";
              if (!wasEdited) {
                sessionFeedbackRepo.updateStatus(
                  classId,
                  sessionId,
                  rec.studentId,
                  "FAILED",
                  null,
                  errMsg,
                  approvedHash
                );
              }
              const resIdx = results.findIndex((r) => r.studentId === rec.studentId);
              if (resIdx >= 0) {
                results[resIdx] = {
                  studentId: rec.studentId,
                  fullName: studentName,
                  success: false,
                  verified: false,
                  error: errMsg,
                };
              }
            }
          }
        }
      }
    } catch (err: any) {
      const globalError = err instanceof Error ? err.message : String(err);
      for (const rec of validRecords) {
        try {
          const latest = getLatestFeedbackRecord(rec.studentId);
          if (latest && latest.status === "SAVING") {
            const expectedHash = rec.contentHash || latest.contentHash || "";
            const wasEdited =
              Boolean(rec.contentHash && latest.contentHash !== rec.contentHash) ||
              Boolean(rec.finalText && (latest.finalText || "") !== rec.finalText);
            if (!wasEdited && typeof sessionFeedbackRepo?.updateStatus === "function") {
              sessionFeedbackRepo.updateStatus(
                classId,
                sessionId,
                rec.studentId,
                "FAILED",
                null,
                `Quá trình lưu/đối chiếu bị gián đoạn (${globalError}). Bấm "Thử lại" hoặc "Đồng bộ buổi học" để kiểm tra lại.`,
                expectedHash || undefined
              );
            }
          }
        } catch {
          // Never mask globalError if a mock/DB call throws
        }
      }
      jobLogRepo.add({
        jobId,
        jobType: "SAVE_COMMENTS",
        classId,
        sessionId,
        level: "ERROR",
        message: `Lỗi toàn cục trong quá trình lưu nhận xét: ${globalError}`,
      });
      throw new Error(globalError);
    } finally {
      disposedIdentityListener = true;
      if (canListenPageResponses) {
        if (typeof (page as any).off === "function") {
          (page as any).off("response", onClassIdentityResponse);
        } else if (typeof (page as any).removeListener === "function") {
          (page as any).removeListener("response", onClassIdentityResponse);
        }
      }
      if (typeof markSaveCommentsSessionRunning === "function") {
        markSaveCommentsSessionRunning(classId, sessionId, false);
      }
    }

    if (missingOrUnactionableResults.length > 0) {
      results.push(...missingOrUnactionableResults);
    }

    const savedCount = results.filter((r) => r.success).length;
    const verifiedCount = results.filter((r) => r.verified).length;
    const failedCount = results.filter((r) => !r.success).length;
    const checkpointScoreConflicts = results
      .map((r) => r.checkpointScoreConflict)
      .filter((c): c is CheckpointScoreConflictDetail => Boolean(c));

    if (
      stageForSkipCheck.isCheckpoint &&
      verifiedCount > 0 &&
      safeSyncVerifiedCheckpointToReportCardSc
    ) {
      try {
        safeSyncVerifiedCheckpointToReportCardSc(classId);
      } catch {}
    }

    return {
      classCode,
      sessionId,
      totalCandidates: hasExplicitTargetStudents
        ? explicitTargetIds.length
        : validRecords.length,
      savedCount,
      verifiedCount,
      failedCount,
      skippedVerifiedCount,
      ...(checkpointScoreConflicts.length > 0 ? { checkpointScoreConflicts } : {}),
      results,
    };
  }
}
