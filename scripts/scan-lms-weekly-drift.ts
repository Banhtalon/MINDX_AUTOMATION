/**
 * 100% READ-ONLY Weekly MindX LMS & Teaching Drift Scanner (Zero Writes, Zero PII in Baseline).
 *
 * Detects external contract drift across MindX LMS and Teaching before it breaks teacher workflows:
 *   1. Teacher & Admin Firebase JWT role claim shapes (`validateJwtRoleClaimsForRole`)
 *   2. Teaching `/index.php` schedule HTML markup & persistent cookie jar attributes
 *   3. LMS `LMS_GET_CLASS_WRITE_CONTEXT_QUERY` GraphQL schema & `courseProcess` contracts
 *      (Checkpoint questions/grades, `[ĐNL]` competency counts, `checkpointGradeTrees` required items,
 *      single-option vs multi-option required surveys, Session 14 Demo criteria & rank thresholds)
 *   4. LMS `FindStudentSubmissionByClass` BTVN & Checkpoint matrix contracts
 *      (known vs new statuses/types/lessonTypes, `IN_PROGRESS.submittedCount` presence, 24-hex `id`/`studentUid`)
 *   5. LMS Session 14 Demo / StudentWorks / StudentLetters macro contracts
 *   6. Local running classes readiness cross-check (read-only SQLite: missing `lmsClassId`,
 *      unbound `STU_*` students missing 24-hex `lmsStudentId`, duplicate `lmsStudentId`)
 *
 * Isolation & Safety Guarantees:
 *   - Uses fresh `os.tmpdir()` directories for LMS tokens & Teaching cookie jar (`0` touches to `playwright-auth/`).
 *   - Disables Playwright browser bootstrap (`0` browser launches).
 *   - Opens `data/mindx_bot.db` strictly `{ readonly: true, fileMustExist: true }` (`0` mutations to `data/`).
 *   - Executes ZERO GraphQL mutations and ZERO Teaching write POSTs.
 *   - Runs `scanFixtureTextForLeaks()` before atomically saving `--update-baseline`.
 */
import dotenv from "dotenv";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import {
  collectLocalForbiddenLiterals,
  scanFixtureTextForLeaks,
} from "./lib/fixture-sanitizer";
import { parseTeachingWeeklyScheduleHtml } from "../src/lib/admin-center/admin-teaching-scraper";
import {
  isDedicatedCheckpointLessonPure,
  resolveCheckpointColumnStagePure,
} from "../src/lib/checkpoint/checkpoint-competency";
import { LMS_GET_CLASS_WRITE_CONTEXT_QUERY } from "../src/lib/lms/lms-graphql-queries";
import {
  extractNormalizedJwtRoles,
  isOpaqueJwtRoleId,
  validateJwtRoleClaimsForRole,
} from "../src/lib/lms/lms-http-client";

export const HEX_24_RE = /^[0-9a-f]{24}$/i;

export const KNOWN_SUBMISSION_STATUSES = new Set<string>([
  "IN_PROGRESS",
  "MARKED",
  "REDO",
  "SUBMITTED",
  "RE_SUBMITTED",
  "RESUBMITTED",
  "NOT_SUBMITTED",
  "GRADED",
  "COMPLETED",
  "PENDING",
]);

export const KNOWN_SUBMISSION_TYPES = new Set<string>([
  "QUIZ",
  "PRACTICE",
  "UPLOAD_FILE",
  "TEXT",
  "LINK",
  "CODING",
  "MULTIPLE_CHOICE",
]);

export const REQUIRED_LETTER_MACROS = [
  "@learnedFromMindx",
  "@suggestionsFromMindx",
  "@futureDirection",
] as const;

const KNOWN_CHECKPOINT_SCORE_PARTS = new Set<string>(["QUIZ", "PRACTICE"]);
const GENERAL_ASSESSMENT_NAME_RE =
  /đánh giá chung|nhận xét chung|general\s*(?:assessment|comment)/i;

function parseFiniteNumber(raw: unknown): number | null {
  if (
    raw === null ||
    raw === undefined ||
    typeof raw === "boolean" ||
    String(raw).trim() === ""
  ) {
    return null;
  }
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

function redactValidationReason(reason: string | undefined, rawJwt: Record<string, unknown>): string | undefined {
  if (!reason) return undefined;
  let out = String(reason);
  for (const key of ["email", "username", "preferred_username", "name", "sub", "user_id"]) {
    const v = String(rawJwt[key] || "").trim();
    if (v.length >= 3) {
      const escaped = v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      out = out.replace(new RegExp(escaped, "gi"), "[REDACTED]");
    }
  }
  out = out.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/gi, "[REDACTED_EMAIL]");
  out = out.replace(/'[^']{3,}'/g, "'[REDACTED]'");
  out = out.replace(/"[^"]{3,}"/g, '"[REDACTED]"');
  return out.slice(0, 220);
}

export const DEFAULT_BASELINE_REL_PATH = path.join(
  "tests",
  "fixtures",
  "mindx-real",
  "lms-weekly-baseline.json"
);

export type DriftSeverity = "CRITICAL" | "WARNING" | "INFO";
export type DriftVerdict = "STABLE" | "DRIFT_DETECTED" | "CRITICAL_BREAK" | "INCOMPLETE";

export interface JwtFingerprint {
  role: "TEACHER" | "ADMIN";
  claimKeys: string[];
  hasRolesClaim: boolean;
  rolesJsType: string;
  hasOpaque24HexRoleId: boolean;
  roleValidationOk: boolean;
  roleValidationReason?: string;
}

export interface TeachingFingerprint {
  cookieNames: string[];
  cookieCount: number;
  persistentCookieCount: number;
  detectedMarkupStyles: string[];
  rawRegularCardCount: number;
  parsedCardCount: number;
  unnormalizedTripleDashCount: number;
}

export interface CheckpointSessionSchemaFingerprint {
  session: number;
  hasCheckpointCommentArea: boolean;
  checkpointQuestionCount: number;
  checkpointQuestionGrades: number[];
  checkpointGradeFrom: number | null;
  checkpointGradeTo: number | null;
  competencyRateCount: number;
  requiredOtherRateAreas: Array<{
    name: string;
    rateCount: number;
    rateValues: number[];
    handledSingleOption: boolean;
  }>;
  unhandledRequiredTreeAreaCount: number;
  unhandledRequiredTreeAreaHints: string[];
}

export interface CourseProcessFingerprint {
  courseProcessKey: string;
  defaultCommentAreaTypes: string[];
  rankLabels: string[];
  rankThresholdCount: number;
  checkpointSessions: CheckpointSessionSchemaFingerprint[];
  finalDemoQuestionCount: number;
  finalDemoTotalMaxScore: number | null;
  finalEvaluationRateCount: number;
}

export interface SubmissionMatrixFingerprint {
  classesProbed: number;
  observedStatuses: string[];
  unknownStatuses: string[];
  observedSubmissionTypes: string[];
  unknownSubmissionTypes: string[];
  observedLessonTypes: string[];
  inProgressTotal: number;
  inProgressMissingSubmittedCount: number;
  studentsInspected: number;
  studentsWithHex24Id: number;
  studentsWithHex24Uid: number;
  studentsWithDistinctIdAndUid: number;
  checkpointClassesVerified: number;
  checkpointSelectorBrokenCount: number;
}

export interface Session14Fingerprint {
  slotCount: number | null;
  demoRecordsObserved: number;
  demoTruncatedIntegerObserved: boolean;
  demoMissingQuestionsCount: number;
  studentWorksFetchOk: boolean;
  studentWorksObserved: number;
  studentWorksHasExpectedFields: boolean;
  studentLettersFetchStatus: string;
  studentLettersMacroKeys: string[];
  missingRequiredLetterMacros: string[];
}

export interface WeeklyStructuralSnapshot {
  schemaVersion: 1;
  anonymized: true;
  capturedAt: string;
  jwtTeacher: JwtFingerprint | null;
  jwtAdmin: JwtFingerprint | null;
  teaching: TeachingFingerprint | null;
  courseProcesses: Record<string, CourseProcessFingerprint>;
  courseProcessDivergences?: string[];
  submissionMatrix: SubmissionMatrixFingerprint | null;
  session14: Session14Fingerprint | null;
}

export interface DriftFinding {
  domain: string;
  severity: DriftSeverity;
  code: string;
  summaryVi: string;
  detail: string;
}

export interface LocalClassReadinessIssue {
  classCode: string;
  severity: "WARNING" | "INFO";
  code:
    | "MISSING_LMS_CLASS_ID"
    | "DB_UNAVAILABLE"
    | "UNSYNCED_EMPTY_ROSTER"
    | "UNBOUND_STU_STUDENTS"
    | "INVALID_LMS_STUDENT_ID"
    | "CONFLICTING_LMS_STUDENT_ID"
    | "DUPLICATE_LMS_STUDENT_ID";
  summaryVi: string;
}

export interface LocalReadinessReport {
  checkedRunningClasses: number;
  readyClasses: number;
  skippedTransferredClasses?: string[];
  issues: LocalClassReadinessIssue[];
}

export interface ProbeError {
  domain: string;
  transient: boolean;
  message: string;
}

export interface WeeklyDriftReport {
  verdict: DriftVerdict;
  exitCode: 0 | 1 | 2;
  scannedAt: string;
  baselineFound: boolean;
  baselineCapturedAt: string | null;
  baselineUpdated: boolean;
  durationMs: number;
  findings: DriftFinding[];
  probeErrors: ProbeError[];
  localReadiness: LocalReadinessReport;
  snapshot: WeeklyStructuralSnapshot;
}

export interface CliOptions {
  json: boolean;
  updateBaseline: boolean;
  baselinePath: string;
  maxClasses: number;
}

export function parseCliArgs(argv: string[], repoRoot: string = process.cwd()): CliOptions {
  let json = false;
  let updateBaseline = false;
  let baselinePath = path.join(repoRoot, DEFAULT_BASELINE_REL_PATH);
  let maxClasses = 8;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--json") {
      json = true;
    } else if (arg === "--update-baseline") {
      updateBaseline = true;
    } else if (arg === "--baseline") {
      const next = String(argv[i + 1] ?? "").trim();
      if (!next || next.startsWith("-")) {
        throw new Error("Missing path after --baseline");
      }
      baselinePath = path.resolve(repoRoot, next);
      i++;
    } else if (arg === "--max-classes") {
      const next = String(argv[i + 1] ?? "");
      if (!/^\d+$/.test(next)) {
        throw new Error("--max-classes must be a canonical integer between 1 and 15");
      }
      const n = Number(next);
      if (!Number.isInteger(n) || n < 1 || n > 15) {
        throw new Error("--max-classes must be a canonical integer between 1 and 15");
      }
      maxClasses = n;
      i++;
    } else {
      throw new Error(`Unknown CLI argument: '${arg}'`);
    }
  }

  return { json, updateBaseline, baselinePath, maxClasses };
}

export function decodeJwtPayloadUnsafe(jwt: string): Record<string, unknown> | null {
  const parts = String(jwt || "").split(".");
  if (parts.length < 2) return null;
  try {
    const base64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = base64 + "=".repeat((4 - (base64.length % 4)) % 4);
    const parsed = JSON.parse(Buffer.from(padded, "base64").toString("utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function extractJwtFingerprint(
  role: "TEACHER" | "ADMIN",
  rawJwtPayload: Record<string, unknown>
): JwtFingerprint {
  const claimKeys = Object.keys(rawJwtPayload).sort();
  const hasRolesClaim = "roles" in rawJwtPayload || "role" in rawJwtPayload;
  const rolesRaw = rawJwtPayload.roles ?? rawJwtPayload.role;
  const rolesJsType = Array.isArray(rolesRaw)
    ? "array"
    : rolesRaw === null
      ? "null"
      : typeof rolesRaw;

  const extracted = extractNormalizedJwtRoles(rawJwtPayload);
  const hasOpaque24HexRoleId = extracted.roles.some((r) => isOpaqueJwtRoleId(r));
  const validation = validateJwtRoleClaimsForRole(role, rawJwtPayload);

  return {
    role,
    claimKeys,
    hasRolesClaim,
    rolesJsType,
    hasOpaque24HexRoleId,
    roleValidationOk: validation.ok,
    roleValidationReason: validation.ok
      ? undefined
      : redactValidationReason(validation.reason, rawJwtPayload),
  };
}

export function extractTeachingFingerprint(
  rawScheduleHtml: string,
  cookies: Array<{ name?: string; expiresAtMs?: number | null }>
): TeachingFingerprint {
  const cookieNames = Array.from(
    new Set(cookies.map((c) => String(c?.name || "").trim()).filter(Boolean))
  ).sort();
  const persistentCookieCount = cookies.filter(
    (c) => typeof c?.expiresAtMs === "number" && Number.isFinite(c.expiresAtMs) && c.expiresAtMs > 0
  ).length;

  const detectedMarkupStyles: string[] = [];
  if (/detail-label/i.test(rawScheduleHtml) && /detail-value/i.test(rawScheduleHtml)) {
    detectedMarkupStyles.push("D+_1.2_DETAIL_LABEL_VALUE");
  }
  if (/regular-class/i.test(rawScheduleHtml)) {
    detectedMarkupStyles.push("REGULAR_CLASS_CARD");
  }
  if (/---/.test(rawScheduleHtml)) {
    detectedMarkupStyles.push("TRIPLE_DASH_PLACEHOLDER");
  }
  detectedMarkupStyles.sort();

  const rawRegularCardMatches = rawScheduleHtml.match(
    /<div\b[^>]*class="[^"]*\bregular-class\b[^"]*"[^>]*>/gi
  );
  const rawRegularCardCount = rawRegularCardMatches ? rawRegularCardMatches.length : 0;
  const parsedCards = parseTeachingWeeklyScheduleHtml(rawScheduleHtml);
  const unnormalizedTripleDashCount = parsedCards.filter(
    (c) => String(c.assistantTeacher || "").trim() === "---"
  ).length;

  return {
    cookieNames,
    cookieCount: cookies.length,
    persistentCookieCount,
    detectedMarkupStyles,
    rawRegularCardCount,
    parsedCardCount: parsedCards.length,
    unnormalizedTripleDashCount,
  };
}

export function extractCourseProcessFingerprint(clsPayload: any): CourseProcessFingerprint | null {
  const cp = clsPayload?.courseProcess;
  if (!cp || typeof cp !== "object") return null;

  const courseProcessKey =
    String(cp.name || clsPayload?.course?.shortName || clsPayload?.course?.name || "").trim() ||
    "UNKNOWN_COURSE_PROCESS";

  const defaultAreas: any[] = Array.isArray(cp.defaultCommentAreas) ? cp.defaultCommentAreas : [];
  const defaultCommentAreaTypes = Array.from(
    new Set(defaultAreas.map((a) => String(a?.type || "").trim().toUpperCase()).filter(Boolean))
  ).sort();

  const defaultAreaIds = new Set<string>(
    defaultAreas.map((a) => String(a?.id || a?._id || "").trim().toLowerCase()).filter(Boolean)
  );
  const defaultAreaById = new Map<string, any>();
  for (const a of defaultAreas) {
    const aid = String(a?.id || a?._id || "").trim().toLowerCase();
    if (aid) defaultAreaById.set(aid, a);
  }
  const specificAreas: any[] = Array.isArray(cp.specificSessions)
    ? cp.specificSessions.flatMap((s: any) => (Array.isArray(s?.commentAreas) ? s.commentAreas : []))
    : [];
  for (const a of specificAreas) {
    const aid = String(a?.id || a?._id || "").trim().toLowerCase();
    if (aid) {
      defaultAreaIds.add(aid);
      if (!defaultAreaById.has(aid)) defaultAreaById.set(aid, a);
    }
  }

  const evalRanks: any[] = Array.isArray(cp?.configEvaluationRank?.evaluationRanks)
    ? cp.configEvaluationRank.evaluationRanks
    : [];
  const rankLabels = Array.from(
    new Set(evalRanks.map((r) => String(r?.rank || "").trim()).filter(Boolean))
  ).sort();

  const gradeTrees: any[] = Array.isArray(cp.checkpointGradeTrees) ? cp.checkpointGradeTrees : [];
  const cpSessionsRaw: any[] = (Array.isArray(cp.checkpointSessions) ? cp.checkpointSessions : []).filter(
    (cs: any) => {
      if (!cs || typeof cs !== "object") return false;
      const n = parseFiniteNumber(cs.session);
      return n !== null && n > 0;
    }
  );

  const checkpointSessions: CheckpointSessionSchemaFingerprint[] = cpSessionsRaw
    .map((cs: any) => {
      const sessionNum = parseFiniteNumber(cs.session)!;
      const cpArea = cs?.checkpointCommentArea || null;
      const cpAreaId = String(cpArea?.id || cpArea?._id || "").trim().toLowerCase();
      const rawQuestions: any[] = Array.isArray(cpArea?.checkpoint?.questions)
        ? cpArea.checkpoint.questions
        : [];
      const checkpointQuestionGrades = Array.from(
        new Set<number>(
          rawQuestions
            .map((q) => parseFiniteNumber(q?.grade))
            .filter((g): g is number => g !== null)
        )
      ).sort((a, b) => a - b);

      const evalAreaIds = new Set<string>();
      const evaluations: any[] = Array.isArray(cs?.evaluations) ? cs.evaluations : [];
      let competencyRateCount = 0;
      for (const ev of evaluations) {
        const areas: any[] = Array.isArray(ev?.commentAreas) ? ev.commentAreas : [];
        for (const a of areas) {
          const aid = String(a?.id || a?._id || "").trim().toLowerCase();
          if (aid) evalAreaIds.add(aid);
          if (String(a?.type || "").trim().toUpperCase() === "RATE") {
            competencyRateCount++;
          }
        }
      }

      const requiredTreeAreaIds = new Set<string>();
      const unhandledScorePartHints: string[] = [];
      const matchedTrees = gradeTrees.filter((t: any) => parseFiniteNumber(t?.slot) === sessionNum);
      for (const tree of matchedTrees) {
        for (const cat of Array.isArray(tree?.categories) ? tree.categories : []) {
          for (const item of Array.isArray(cat?.items) ? cat.items : []) {
            if (item?.required !== true) continue;
            const aid = String(item?.commentAreaId || "").trim().toLowerCase();
            const rawScorePart =
              item?.scorePart !== null && item?.scorePart !== undefined
                ? String(item.scorePart).trim().toUpperCase()
                : "";
            if (rawScorePart) {
              if (!cpAreaId || aid !== cpAreaId || !KNOWN_CHECKPOINT_SCORE_PARTS.has(rawScorePart)) {
                unhandledScorePartHints.push(`SCORE_PART:${rawScorePart}`);
              }
              continue;
            }
            if (aid) requiredTreeAreaIds.add(aid);
          }
        }
      }

      const otherComments: any[] = (Array.isArray(cs?.otherComments) ? cs.otherComments : []).filter(
        (oc: any) => Boolean(oc && typeof oc === "object")
      );
      const otherById = new Map<string, any>();
      for (const oc of otherComments) {
        const aid = String(oc?.id || oc?._id || "").trim().toLowerCase();
        if (aid) otherById.set(aid, oc);
      }

      const requiredOtherRateAreas: CheckpointSessionSchemaFingerprint["requiredOtherRateAreas"] =
        [];
      const requiredOtherRateById = new Map<
        string,
        { name: string; rateCount: number; handledSingleOption: boolean }
      >();
      const seenOtherRate = new Set<string>();
      const unhandledDirectOtherHints: string[] = [];
      const requiredContentAreas: Array<{ id: string; name: string }> = [];
      const seenContentIds = new Set<string>();

      for (const oc of otherComments) {
        const aid = String(oc?.id || oc?._id || "").trim().toLowerCase();
        if (!aid || evalAreaIds.has(aid) || aid === cpAreaId) continue;
        const typeUpper = String(oc?.type || "").trim().toUpperCase();
        const isReq = requiredTreeAreaIds.has(aid) || oc?.isRequired === true;
        if (!isReq) continue;
        const ocName = String(oc?.name || oc?.title || "unnamed").trim();

        if (typeUpper === "RATE") {
          if (seenOtherRate.has(aid)) continue;
          seenOtherRate.add(aid);
          const rateValues: number[] = Array.from(
            new Set<number>(
              (Array.isArray(oc?.rates) ? oc.rates : [])
                .map((r: any) => parseFiniteNumber(r?.value))
                .filter((n: number | null): n is number => n !== null)
            )
          ).sort((a, b) => a - b);
          const entry = {
            name: String(oc?.name || oc?.title || "UNKNOWN_OTHER_RATE").trim(),
            rateCount: rateValues.length,
            rateValues,
            handledSingleOption: rateValues.length === 1,
          };
          requiredOtherRateAreas.push(entry);
          requiredOtherRateById.set(aid, {
            name: entry.name,
            rateCount: entry.rateCount,
            handledSingleOption: entry.handledSingleOption,
          });
        } else if (typeUpper === "CONTENT") {
          if (!seenContentIds.has(aid)) {
            seenContentIds.add(aid);
            requiredContentAreas.push({ id: aid, name: ocName });
          }
        } else if (oc?.isRequired === true && !requiredTreeAreaIds.has(aid)) {
          // Required non-RATE/non-CONTENT area declared directly on otherComments
          unhandledDirectOtherHints.push(`${typeUpper || "UNKNOWN"}:${ocName}`);
        }
      }
      requiredOtherRateAreas.sort((a, b) => a.name.localeCompare(b.name));

      // Also include required CONTENT areas coming from defaultCommentAreas / specificSessions
      for (const reqId of requiredTreeAreaIds) {
        if (seenContentIds.has(reqId)) continue;
        const defArea = defaultAreaById.get(reqId);
        if (defArea && String(defArea?.type || "").trim().toUpperCase() === "CONTENT") {
          seenContentIds.add(reqId);
          requiredContentAreas.push({
            id: reqId,
            name: String(defArea?.name || defArea?.title || "unnamed").trim(),
          });
        }
      }

      const unhandledRequiredTreeAreaHints: string[] = [
        ...unhandledScorePartHints,
        ...unhandledDirectOtherHints,
      ];

      // Enforce at most 1 required general-assessment CONTENT area (extra or non-general CONTENT fails Bot write)
      if (requiredContentAreas.length > 1) {
        for (const ca of requiredContentAreas) {
          if (!GENERAL_ASSESSMENT_NAME_RE.test(ca.name)) {
            unhandledRequiredTreeAreaHints.push(`EXTRA_CONTENT:${ca.name}`);
          }
        }
        if (requiredContentAreas.every((ca) => GENERAL_ASSESSMENT_NAME_RE.test(ca.name))) {
          unhandledRequiredTreeAreaHints.push(
            `AMBIGUOUS_MULTIPLE_CONTENT:${requiredContentAreas.length}`
          );
        }
      } else if (requiredContentAreas.length === 1) {
        const only = requiredContentAreas[0];
        if (!GENERAL_ASSESSMENT_NAME_RE.test(only.name) && !defaultAreaIds.has(only.id)) {
          unhandledRequiredTreeAreaHints.push(`NON_GENERAL_CONTENT:${only.name}`);
        }
      }

      for (const reqId of requiredTreeAreaIds) {
        if (reqId === cpAreaId) continue;
        if (evalAreaIds.has(reqId)) continue;
        if (defaultAreaIds.has(reqId)) continue;
        const matchedOther = otherById.get(reqId);
        if (matchedOther) {
          const t = String(matchedOther?.type || "").trim().toUpperCase();
          if (t === "CONTENT") continue; // already validated above via requiredContentAreas
          if (t === "RATE") {
            const spec = requiredOtherRateById.get(reqId);
            if (spec?.handledSingleOption) continue;
            unhandledRequiredTreeAreaHints.push(
              `RATE:${String(matchedOther?.name || "unnamed").trim()}(rates=${spec?.rateCount ?? 0})`
            );
            continue;
          }
          unhandledRequiredTreeAreaHints.push(
            `${t || "UNKNOWN"}:${String(matchedOther?.name || "unnamed").trim()}`
          );
          continue;
        }
        unhandledRequiredTreeAreaHints.push("UNMAPPED_AREA_ID");
      }
      unhandledRequiredTreeAreaHints.sort();

      return {
        session: sessionNum,
        hasCheckpointCommentArea: Boolean(cpArea),
        checkpointQuestionCount: rawQuestions.length,
        checkpointQuestionGrades,
        checkpointGradeFrom: parseFiniteNumber(cpArea?.checkpoint?.gradeFrom),
        checkpointGradeTo: parseFiniteNumber(cpArea?.checkpoint?.gradeTo),
        competencyRateCount,
        requiredOtherRateAreas,
        unhandledRequiredTreeAreaCount: unhandledRequiredTreeAreaHints.length,
        unhandledRequiredTreeAreaHints,
      };
    })
    .sort((a, b) => a.session - b.session);

  // Session 14 Demo & Final Evaluations schema
  const demoCommentAreas: any[] = Array.isArray(cp?.finalSession?.demoScore?.commentAreas)
    ? cp.finalSession.demoScore.commentAreas
    : [];
  const demoItems = demoCommentAreas.flatMap((a: any) =>
    Array.isArray(a?.demo) ? a.demo : []
  );
  const finalDemoQuestionCount = demoItems.length;
  const maxScores = demoItems
    .map((d: any) => parseFiniteNumber(d?.maxScore))
    .filter((n: number | null): n is number => n !== null);
  const finalDemoTotalMaxScore =
    maxScores.length > 0
      ? Math.round(maxScores.reduce((acc, v) => acc + v, 0) * 100) / 100
      : null;

  const finalEvals: any[] = Array.isArray(cp?.finalSession?.finalEvaluations)
    ? cp.finalSession.finalEvaluations
    : [];
  let finalEvaluationRateCount = 0;
  for (const fe of finalEvals) {
    for (const a of Array.isArray(fe?.commentAreas) ? fe.commentAreas : []) {
      if (String(a?.type || "").trim().toUpperCase() === "RATE") {
        finalEvaluationRateCount++;
      }
    }
  }

  return {
    courseProcessKey,
    defaultCommentAreaTypes,
    rankLabels,
    rankThresholdCount: evalRanks.length,
    checkpointSessions,
    finalDemoQuestionCount,
    finalDemoTotalMaxScore,
    finalEvaluationRateCount,
  };
}

export function extractSubmissionMatrixFingerprint(
  rawMatrices: any[]
): SubmissionMatrixFingerprint {
  const statusSet = new Set<string>();
  const unknownStatusSet = new Set<string>();
  const typeSet = new Set<string>();
  const unknownTypeSet = new Set<string>();
  const lessonTypeSet = new Set<string>();

  let classesProbed = 0;
  let inProgressTotal = 0;
  let inProgressMissingSubmittedCount = 0;
  let studentsInspected = 0;
  let studentsWithHex24Id = 0;
  let studentsWithHex24Uid = 0;
  let studentsWithDistinctIdAndUid = 0;
  let checkpointClassesVerified = 0;
  let checkpointSelectorBrokenCount = 0;

  for (const rawSub of rawMatrices) {
    if (!rawSub || typeof rawSub !== "object" || Array.isArray(rawSub)) continue;
    classesProbed++;
    const lessons: any[] = Array.isArray(rawSub.lessons) ? rawSub.lessons : [];
    const students: any[] = Array.isArray(rawSub.students) ? rawSub.students : [];
    const submissions: any[] = Array.isArray(rawSub.submissions) ? rawSub.submissions : [];

    let explicitCheckpointLessons = 0;
    const resolvedStageSet = new Set<number>();
    let classSelectorBroken = false;
    for (const l of lessons) {
      const lt = String(l?.type || l?.lessonType || "").trim().toUpperCase();
      if (lt) lessonTypeSet.add(lt);
      const title = String(l?.name || l?.title || "").trim();
      if (lt === "CHECKPOINT") {
        explicitCheckpointLessons++;
        const isDed = isDedicatedCheckpointLessonPure({ title, lessonType: lt });
        const stage = resolveCheckpointColumnStagePure({
          id: String(l?.id || ""),
          title,
          lessonType: lt,
        });
        if (!isDed || (stage !== 1 && stage !== 2) || resolvedStageSet.has(stage)) {
          classSelectorBroken = true;
        } else {
          resolvedStageSet.add(stage);
        }
      }
    }
    if (explicitCheckpointLessons > 0) {
      checkpointClassesVerified++;
      if (classSelectorBroken || resolvedStageSet.size < explicitCheckpointLessons) {
        checkpointSelectorBrokenCount++;
      }
    }

    for (const st of students) {
      studentsInspected++;
      const id = String(st?.id || "").trim();
      const uid = String(st?.studentUid || "").trim();
      if (HEX_24_RE.test(id)) studentsWithHex24Id++;
      if (HEX_24_RE.test(uid)) studentsWithHex24Uid++;
      if (id && uid && id.toLowerCase() !== uid.toLowerCase()) {
        studentsWithDistinctIdAndUid++;
      }
    }

    for (const sub of submissions) {
      const stUpper = String(sub?.status || "").trim().toUpperCase();
      if (stUpper) {
        statusSet.add(stUpper);
        if (!KNOWN_SUBMISSION_STATUSES.has(stUpper)) {
          unknownStatusSet.add(stUpper);
        }
      }
      const tpUpper = String(sub?.type || "").trim().toUpperCase();
      if (tpUpper) {
        typeSet.add(tpUpper);
        if (!KNOWN_SUBMISSION_TYPES.has(tpUpper)) {
          unknownTypeSet.add(tpUpper);
        }
      }
      if (stUpper === "IN_PROGRESS") {
        inProgressTotal++;
        if (
          typeof sub?.submittedCount !== "number" ||
          !Number.isInteger(sub.submittedCount) ||
          sub.submittedCount < 0
        ) {
          inProgressMissingSubmittedCount++;
        }
      }
    }
  }

  return {
    classesProbed,
    observedStatuses: Array.from(statusSet).sort(),
    unknownStatuses: Array.from(unknownStatusSet).sort(),
    observedSubmissionTypes: Array.from(typeSet).sort(),
    unknownSubmissionTypes: Array.from(unknownTypeSet).sort(),
    observedLessonTypes: Array.from(lessonTypeSet).sort(),
    inProgressTotal,
    inProgressMissingSubmittedCount,
    studentsInspected,
    studentsWithHex24Id,
    studentsWithHex24Uid,
    studentsWithDistinctIdAndUid,
    checkpointClassesVerified,
    checkpointSelectorBrokenCount,
  };
}

export function extractSession14Fingerprint(params: {
  liveClassDoc: any;
  worksResult: { works?: any[] | null; error?: string; truncated?: boolean } | null;
  lettersResult: { status?: string; letters?: any[] | null; error?: string } | null;
}): Session14Fingerprint {
  const slots: any[] = Array.isArray(params.liveClassDoc?.slots) ? params.liveClassDoc.slots : [];
  const slot14 = slots[13] || slots[slots.length - 1] || null;
  const attendances: any[] = Array.isArray(slot14?.studentAttendance)
    ? slot14.studentAttendance
    : [];

  let demoRecordsObserved = 0;
  let demoTruncatedIntegerObserved = false;
  let demoMissingQuestionsCount = 0;

  for (const att of attendances) {
    const areas: any[] = Array.isArray(att?.commentByAreas) ? att.commentByAreas : [];
    const demoArea = areas.find((a) => String(a?.type || "").toUpperCase() === "DEMO");
    if (!demoArea) continue;
    demoRecordsObserved++;
    const demoQuestions: any[] = Array.isArray(demoArea.demoQuestions)
      ? demoArea.demoQuestions
      : [];
    if (demoQuestions.length === 0) {
      demoMissingQuestionsCount++;
    } else {
      const qSum =
        Math.round(
          demoQuestions.reduce((acc, q) => acc + (Number(q?.score) || 0), 0) * 100
        ) / 100;
      if (
        typeof demoArea.grade === "number" &&
        Math.abs(demoArea.grade - qSum) > 0.02 &&
        demoArea.grade === Math.floor(qSum + 1e-6)
      ) {
        demoTruncatedIntegerObserved = true;
      }
    }
  }

  const studentWorksFetchOk =
    Array.isArray(params.worksResult?.works) &&
    !params.worksResult?.error &&
    !params.worksResult?.truncated;
  const works: any[] = Array.isArray(params.worksResult?.works) ? params.worksResult!.works : [];
  const studentWorksHasExpectedFields =
    studentWorksFetchOk &&
    (works.length === 0 ||
      works.every(
        (w) =>
          Boolean(w?.id || w?._id) &&
          ("studentId" in w || "classSessionId" in w)
      ));

  const letters: any[] = Array.isArray(params.lettersResult?.letters)
    ? params.lettersResult!.letters
    : [];
  const macroKeySet = new Set<string>();
  for (const l of letters) {
    for (const m of Array.isArray(l?.macros) ? l.macros : []) {
      const k = String(m?.key || "").trim();
      if (k) macroKeySet.add(k);
    }
  }
  const studentLettersMacroKeys = Array.from(macroKeySet).sort();
  const missingRequiredLetterMacros =
    letters.length > 0
      ? REQUIRED_LETTER_MACROS.filter((k) => !macroKeySet.has(k))
      : [];

  return {
    slotCount: slots.length || null,
    demoRecordsObserved,
    demoTruncatedIntegerObserved,
    demoMissingQuestionsCount,
    studentWorksFetchOk,
    studentWorksObserved: works.length,
    studentWorksHasExpectedFields,
    studentLettersFetchStatus: String(params.lettersResult?.status || "UNKNOWN"),
    studentLettersMacroKeys,
    missingRequiredLetterMacros,
  };
}

function arraySetDiff(prev: string[], curr: string[]): { added: string[]; removed: string[] } {
  const prevSet = new Set(prev);
  const currSet = new Set(curr);
  return {
    added: curr.filter((x) => !prevSet.has(x)),
    removed: prev.filter((x) => !currSet.has(x)),
  };
}

export function diffWeeklySnapshots(
  baseline: WeeklyStructuralSnapshot | null,
  current: WeeklyStructuralSnapshot,
  probeErrors: ProbeError[] = []
): {
  verdict: DriftVerdict;
  exitCode: 0 | 1 | 2;
  findings: DriftFinding[];
} {
  const findings: DriftFinding[] = [];
  const push = (
    domain: string,
    severity: DriftSeverity,
    code: string,
    summaryVi: string,
    detail: string
  ) => {
    findings.push({ domain, severity, code, summaryVi, detail });
  };

  // -------------------------------------------------------------------------
  // 1. JWT Teacher & Admin
  // -------------------------------------------------------------------------
  for (const [key, label] of [
    ["jwtTeacher", "Đăng nhập LMS Giáo viên"],
    ["jwtAdmin", "Đăng nhập LMS Quản lý"],
  ] as const) {
    const cur = current[key];
    const base = baseline?.[key] || null;
    if (!cur) continue;
    if (!cur.roleValidationOk) {
      push(
        key,
        "CRITICAL",
        `${key.toUpperCase()}_ROLE_VALIDATION_FAILED`,
        `${label} bị thay đổi định dạng quyền (JWT), Bot có nguy cơ không đăng nhập được.`,
        `reason=${cur.roleValidationReason || "unknown"}; rolesJsType=${cur.rolesJsType}; hasRolesClaim=${cur.hasRolesClaim}`
      );
    }
    if (base) {
      if (
        base.hasRolesClaim !== cur.hasRolesClaim ||
        base.rolesJsType !== cur.rolesJsType ||
        base.hasOpaque24HexRoleId !== cur.hasOpaque24HexRoleId
      ) {
        push(
          key,
          "WARNING",
          `${key.toUpperCase()}_ROLE_SHAPE_CHANGED`,
          `${label} có thay đổi cấu trúc trường phân quyền so với tuần trước.`,
          `baseline=(hasRoles=${base.hasRolesClaim}, type=${base.rolesJsType}, hex24=${base.hasOpaque24HexRoleId}) -> current=(hasRoles=${cur.hasRolesClaim}, type=${cur.rolesJsType}, hex24=${cur.hasOpaque24HexRoleId})`
        );
      }
      const keyDiff = arraySetDiff(base.claimKeys, cur.claimKeys);
      if (keyDiff.added.length > 0 || keyDiff.removed.length > 0) {
        push(
          key,
          "INFO",
          `${key.toUpperCase()}_CLAIM_KEYS_SHIFTED`,
          `${label} có thay đổi danh sách trường phụ trong mã phiên đăng nhập.`,
          `added=[${keyDiff.added.join(", ")}] removed=[${keyDiff.removed.join(", ")}]`
        );
      }
    }
  }

  // -------------------------------------------------------------------------
  // 2. Teaching Portal
  // -------------------------------------------------------------------------
  if (current.teaching) {
    const cur = current.teaching;
    const base = baseline?.teaching || null;
    if (
      (cur.rawRegularCardCount > 0 && cur.parsedCardCount === 0) ||
      (base && base.parsedCardCount > 0 && cur.parsedCardCount === 0)
    ) {
      push(
        "teaching",
        "CRITICAL",
        "TEACHING_SCHEDULE_PARSER_BROKEN",
        "Trang Teaching vừa đổi giao diện lịch học khiến Bot đọc được 0 lớp.",
        `rawRegularCardCount=${cur.rawRegularCardCount}, parsedCardCount=0, baselineParsed=${base?.parsedCardCount ?? "n/a"}`
      );
    }
    if (cur.cookieCount === 0 || cur.persistentCookieCount === 0) {
      push(
        "teaching",
        "WARNING",
        "TEACHING_PERSISTENT_COOKIE_MISSING",
        "Trang Teaching không còn trả cookie lưu phiên dài hạn như trước (có thể phải đăng nhập lại nhiều hơn).",
        `cookieCount=${cur.cookieCount}, persistentCookieCount=${cur.persistentCookieCount}`
      );
    }
    if (cur.unnormalizedTripleDashCount > 0) {
      push(
        "teaching",
        "WARNING",
        "TEACHING_TRIPLE_DASH_UNNORMALIZED",
        "Phát hiện ký tự '---' chưa được lọc sạch khi đọc tên trợ giảng từ Teaching.",
        `unnormalizedTripleDashCount=${cur.unnormalizedTripleDashCount}`
      );
    }
    if (base) {
      const styleDiff = arraySetDiff(base.detectedMarkupStyles, cur.detectedMarkupStyles);
      if (styleDiff.removed.length > 0 || styleDiff.added.length > 0) {
        push(
          "teaching",
          "WARNING",
          "TEACHING_MARKUP_STYLE_DRIFT",
          "Cấu trúc giao diện trang lịch Teaching thay đổi so với bản mốc tuần trước.",
          `added=[${styleDiff.added.join(", ")}] removed=[${styleDiff.removed.join(", ")}]`
        );
      }
      const cookieDiff = arraySetDiff(base.cookieNames, cur.cookieNames);
      if (cookieDiff.removed.length > 0 || cookieDiff.added.length > 0) {
        push(
          "teaching",
          "INFO",
          "TEACHING_COOKIE_NAMES_CHANGED",
          "Danh sách tên cookie đăng nhập của trang Teaching thay đổi nhẹ.",
          `added=[${cookieDiff.added.join(", ")}] removed=[${cookieDiff.removed.join(", ")}]`
        );
      }
    }
  }

  // -------------------------------------------------------------------------
  // 3. LMS CourseProcess / Checkpoint / Final Session Schema
  // -------------------------------------------------------------------------
  const baseCourseProcesses: Record<string, CourseProcessFingerprint> =
    baseline?.courseProcesses &&
    typeof baseline.courseProcesses === "object" &&
    !Array.isArray(baseline.courseProcesses)
      ? baseline.courseProcesses
      : {};
  const curCourseProcesses: Record<string, CourseProcessFingerprint> =
    current.courseProcesses &&
    typeof current.courseProcesses === "object" &&
    !Array.isArray(current.courseProcesses)
      ? current.courseProcesses
      : {};

  if (Array.isArray(current.courseProcessDivergences) && current.courseProcessDivergences.length > 0) {
    push(
      "courseProcess",
      "WARNING",
      "COURSE_PROCESS_VARIANT_DIVERGENCE",
      `Phát hiện các lớp dùng cùng chương trình học nhưng cấu trúc biểu mẫu LMS khác nhau: ${current.courseProcessDivergences.join(", ")}.`,
      `divergentKeys=[${current.courseProcessDivergences.join(", ")}]`
    );
  }

  for (const baseKey of Object.keys(baseCourseProcesses)) {
    if (!curCourseProcesses[baseKey]) {
      push(
        "courseProcess",
        "WARNING",
        "BASELINE_COURSE_PROCESS_MISSING",
        `Chương trình '${baseKey}' có trong bản mốc tuần trước nhưng không xuất hiện trong lượt quét tuần này (nếu lớp đã kết thúc, hãy cập nhật bản mốc).`,
        `missingCourseProcess=${baseKey}`
      );
    }
  }

  for (const [cpKey, curCp] of Object.entries(curCourseProcesses)) {
    // Live contract invariants (independent of baseline)
    for (const cs of curCp.checkpointSessions) {
      if (cs.unhandledRequiredTreeAreaCount > 0) {
        push(
          "courseProcess",
          "CRITICAL",
          "UNHANDLED_REQUIRED_CHECKPOINT_AREA",
          `Chương trình '${cpKey}' (Buổi ${cs.session}) có mục bắt buộc mới trên LMS mà Bot chưa hỗ trợ — đẩy nhận xét Checkpoint sẽ bị chặn!`,
          `unhandled=[${cs.unhandledRequiredTreeAreaHints.join(", ")}]`
        );
      }
      for (const reqOther of cs.requiredOtherRateAreas) {
        if (!reqOther.handledSingleOption) {
          push(
            "courseProcess",
            "CRITICAL",
            "REQUIRED_CHECKPOINT_SURVEY_MULTI_OPTION",
            `Mục khảo sát bắt buộc '${reqOther.name}' ở '${cpKey}' (Buổi ${cs.session}) có ${reqOther.rateCount} mức chọn (không còn 1 lựa chọn duy nhất), Bot sẽ dừng an toàn khi đẩy.`,
            `rates=[${reqOther.rateValues.join(", ")}]`
          );
        }
      }
    }

    const baseCp = baseCourseProcesses[cpKey] || null;
    if (!baseCp) {
      if (baseline) {
        push(
          "courseProcess",
          "INFO",
          "NEW_COURSE_PROCESS_OBSERVED",
          `Xuất hiện chương trình học mới '${cpKey}' chưa có trong bản mốc tuần trước (đã kiểm tra hợp đồng sống không có mục bắt buộc lỗi).`,
          `checkpointSessions=${curCp.checkpointSessions.length}, finalDemoQuestions=${curCp.finalDemoQuestionCount}`
        );
      }
      continue;
    }

    // Compare Checkpoint sessions against baseline (detect both additions and removals)
    const baseSessions = Array.isArray(baseCp.checkpointSessions) ? baseCp.checkpointSessions : [];
    const curBySess = new Map(curCp.checkpointSessions.map((s) => [s.session, s]));
    for (const bcs of baseSessions) {
      if (!curBySess.has(bcs.session)) {
        push(
          "courseProcess",
          "CRITICAL",
          "CHECKPOINT_SESSION_SLOT_REMOVED",
          `Cấu hình Checkpoint Buổi ${bcs.session} của '${cpKey}' biến mất khỏi lược đồ LMS so với bản mốc tuần trước!`,
          `removedSession=${bcs.session}`
        );
      }
    }

    const baseBySess = new Map(baseSessions.map((s) => [s.session, s]));
    for (const cs of curCp.checkpointSessions) {
      const bcs = baseBySess.get(cs.session);
      if (!bcs) {
        push(
          "courseProcess",
          "WARNING",
          "CHECKPOINT_SESSION_SLOT_ADDED",
          `Chương trình '${cpKey}' xuất hiện thêm cấu hình Checkpoint ở Buổi ${cs.session}.`,
          `session=${cs.session}`
        );
        continue;
      }
      if (
        bcs.hasCheckpointCommentArea !== cs.hasCheckpointCommentArea ||
        bcs.checkpointQuestionCount !== cs.checkpointQuestionCount ||
        JSON.stringify(bcs.checkpointQuestionGrades) !==
          JSON.stringify(cs.checkpointQuestionGrades) ||
        bcs.checkpointGradeFrom !== cs.checkpointGradeFrom ||
        bcs.checkpointGradeTo !== cs.checkpointGradeTo
      ) {
        push(
          "courseProcess",
          "CRITICAL",
          "CHECKPOINT_SCORE_SCHEMA_CHANGED",
          `Biểu mẫu điểm Checkpoint của '${cpKey}' (Buổi ${cs.session}) vừa bị LMS thay đổi số câu hỏi hoặc thang điểm!`,
          `baseline=(hasArea=${bcs.hasCheckpointCommentArea}, q=${bcs.checkpointQuestionCount}, grades=[${bcs.checkpointQuestionGrades}], range=${bcs.checkpointGradeFrom}..${bcs.checkpointGradeTo}) -> current=(hasArea=${cs.hasCheckpointCommentArea}, q=${cs.checkpointQuestionCount}, grades=[${cs.checkpointQuestionGrades}], range=${cs.checkpointGradeFrom}..${cs.checkpointGradeTo})`
        );
      }
      if (bcs.competencyRateCount !== cs.competencyRateCount) {
        push(
          "courseProcess",
          "CRITICAL",
          "CHECKPOINT_COMPETENCY_COUNT_CHANGED",
          `Số tiêu chí đánh giá năng lực [ĐNL] của '${cpKey}' (Buổi ${cs.session}) đổi từ ${bcs.competencyRateCount} sang ${cs.competencyRateCount}.`,
          `baseline=${bcs.competencyRateCount} -> current=${cs.competencyRateCount}`
        );
      }
      const baseReqByName = new Map(bcs.requiredOtherRateAreas.map((r) => [r.name, r]));
      for (const req of cs.requiredOtherRateAreas) {
        const baseReq = baseReqByName.get(req.name);
        if (
          baseReq &&
          JSON.stringify(baseReq.rateValues) !== JSON.stringify(req.rateValues)
        ) {
          push(
            "courseProcess",
            "CRITICAL",
            "CHECKPOINT_REQUIRED_SURVEY_VALUE_CHANGED",
            `Giá trị điểm của mục khảo sát bắt buộc '${req.name}' ở '${cpKey}' (Buổi ${cs.session}) vừa đổi từ [${baseReq.rateValues.join(", ")}] sang [${req.rateValues.join(", ")}] — có thể làm lệch bảo vệ điểm khảo sát 0đ!`,
            `baselineRates=[${baseReq.rateValues.join(", ")}] -> currentRates=[${req.rateValues.join(", ")}]`
          );
        }
      }
      const baseReqSigs = bcs.requiredOtherRateAreas
        .map((r) => `${r.name}(${r.rateCount}:[${r.rateValues.join(",")}])`)
        .sort();
      const curReqSigs = cs.requiredOtherRateAreas
        .map((r) => `${r.name}(${r.rateCount}:[${r.rateValues.join(",")}])`)
        .sort();
      if (JSON.stringify(baseReqSigs) !== JSON.stringify(curReqSigs)) {
        push(
          "courseProcess",
          "WARNING",
          "CHECKPOINT_REQUIRED_OTHER_AREAS_CHANGED",
          `Danh sách mục khảo sát phụ bắt buộc ở '${cpKey}' (Buổi ${cs.session}) thay đổi so với tuần trước.`,
          `baseline=[${baseReqSigs.join("; ")}] -> current=[${curReqSigs.join("; ")}]`
        );
      }
    }

    // Compare Session 14 Demo / Final Evaluations & Rank Thresholds
    if (
      baseCp.finalDemoQuestionCount !== curCp.finalDemoQuestionCount ||
      baseCp.finalDemoTotalMaxScore !== curCp.finalDemoTotalMaxScore
    ) {
      push(
        "courseProcess",
        "CRITICAL",
        "FINAL_DEMO_SCHEMA_CHANGED",
        `Cấu trúc tiêu chí chấm Demo Buổi 14 của '${cpKey}' thay đổi so với tuần trước!`,
        `baseline=(questions=${baseCp.finalDemoQuestionCount}, maxScore=${baseCp.finalDemoTotalMaxScore}) -> current=(questions=${curCp.finalDemoQuestionCount}, maxScore=${curCp.finalDemoTotalMaxScore})`
      );
    }
    if (baseCp.finalEvaluationRateCount !== curCp.finalEvaluationRateCount) {
      push(
        "courseProcess",
        "CRITICAL",
        "FINAL_EVALUATION_COUNT_CHANGED",
        `Số tiêu chí đánh giá năng lực Buổi 14 của '${cpKey}' đổi từ ${baseCp.finalEvaluationRateCount} sang ${curCp.finalEvaluationRateCount}.`,
        `baseline=${baseCp.finalEvaluationRateCount} -> current=${curCp.finalEvaluationRateCount}`
      );
    }
    if (
      JSON.stringify(baseCp.rankLabels) !== JSON.stringify(curCp.rankLabels) ||
      baseCp.rankThresholdCount !== curCp.rankThresholdCount
    ) {
      push(
        "courseProcess",
        "WARNING",
        "EVALUATION_RANK_CONFIG_CHANGED",
        `Bảng xếp loại A/B/C/D của '${cpKey}' thay đổi so với tuần trước.`,
        `baseline=(ranks=[${baseCp.rankLabels}], count=${baseCp.rankThresholdCount}) -> current=(ranks=[${curCp.rankLabels}], count=${curCp.rankThresholdCount})`
      );
    }
    const areaTypeDiff = arraySetDiff(baseCp.defaultCommentAreaTypes, curCp.defaultCommentAreaTypes);
    if (areaTypeDiff.added.length > 0 || areaTypeDiff.removed.length > 0) {
      push(
        "courseProcess",
        "WARNING",
        "DEFAULT_COMMENT_AREA_TYPES_CHANGED",
        `Các loại ô nhận xét buổi học thường của '${cpKey}' thay đổi so với tuần trước.`,
        `added=[${areaTypeDiff.added.join(", ")}] removed=[${areaTypeDiff.removed.join(", ")}]`
      );
    }
  }

  // -------------------------------------------------------------------------
  // 4. BTVN & Checkpoint Submission Matrix
  // -------------------------------------------------------------------------
  if (current.submissionMatrix) {
    const cur = current.submissionMatrix;
    const base = baseline?.submissionMatrix || null;

    if (cur.unknownStatuses.length > 0) {
      push(
        "submissionMatrix",
        "WARNING",
        "NEW_UNKNOWN_SUBMISSION_STATUS",
        `LMS vừa xuất hiện trạng thái nộp bài BTVN/Checkpoint mới chưa từng gặp: ${cur.unknownStatuses.join(", ")}.`,
        `unknownStatuses=[${cur.unknownStatuses.join(", ")}]; all=[${cur.observedStatuses.join(", ")}]`
      );
    }
    if (cur.unknownSubmissionTypes.length > 0) {
      push(
        "submissionMatrix",
        "WARNING",
        "NEW_UNKNOWN_SUBMISSION_TYPE",
        `LMS vừa xuất hiện loại bài tập mới: ${cur.unknownSubmissionTypes.join(", ")}.`,
        `unknownSubmissionTypes=[${cur.unknownSubmissionTypes.join(", ")}]`
      );
    }
    if (cur.inProgressMissingSubmittedCount > 0) {
      push(
        "submissionMatrix",
        "CRITICAL",
        "IN_PROGRESS_MISSING_SUBMITTED_COUNT",
        `Phát hiện ${cur.inProgressMissingSubmittedCount}/${cur.inProgressTotal} bài trạng thái IN_PROGRESS bị mất trường số lần nộp (submittedCount) — có thể làm lệch lọc học sinh chưa làm BTVN!`,
        `inProgressTotal=${cur.inProgressTotal}, missing=${cur.inProgressMissingSubmittedCount}`
      );
    }
    if (
      cur.studentsInspected > 0 &&
      (cur.studentsWithHex24Id < cur.studentsInspected ||
        cur.studentsWithHex24Uid < cur.studentsInspected)
    ) {
      push(
        "submissionMatrix",
        "CRITICAL",
        "ROSTER_HEX24_IDENTITY_DRIFT",
        "Định dạng mã học sinh (id / studentUid 24 ký tự) trên bảng điểm LMS bị thay đổi — khóa chống chấm nhầm học sinh có nguy cơ bị ảnh hưởng!",
        `inspected=${cur.studentsInspected}, hex24Id=${cur.studentsWithHex24Id}, hex24Uid=${cur.studentsWithHex24Uid}`
      );
    }
    if (cur.checkpointSelectorBrokenCount > 0) {
      push(
        "submissionMatrix",
        "CRITICAL",
        "CHECKPOINT_COLUMN_SELECTOR_BROKEN",
        "Tên hoặc kiểu cột Checkpoint trên LMS thay đổi khiến bộ nhận diện CP1/CP2 của Bot không khớp hết cột.",
        `checkpointClassesVerified=${cur.checkpointClassesVerified}, broken=${cur.checkpointSelectorBrokenCount}`
      );
    }
    if (cur.classesProbed === 0) {
      push(
        "submissionMatrix",
        "CRITICAL",
        "SUBMISSION_MATRIX_EMPTY",
        "Không đọc được ma trận nộp bài BTVN/Checkpoint hợp lệ nào từ LMS.",
        "classesProbed=0"
      );
    }
    if (base) {
      if (base.studentsInspected > 0 && cur.studentsInspected === 0) {
        push(
          "submissionMatrix",
          "CRITICAL",
          "SUBMISSION_MATRIX_ROSTER_COLLAPSED",
          "Bảng nộp bài BTVN/Checkpoint trên LMS trả về 0 học sinh (có thể LMS vừa đổi tên trường danh sách học sinh)!",
          `baselineStudents=${base.studentsInspected} -> currentStudents=0`
        );
      }
      if (base.checkpointClassesVerified > 0 && cur.checkpointClassesVerified === 0) {
        push(
          "submissionMatrix",
          "CRITICAL",
          "CHECKPOINT_LESSONS_DISAPPEARED",
          "Không còn thấy cột bài kiểu CHECKPOINT trên ma trận LMS (có thể LMS vừa đổi tên kiểu cột kiểm tra)!",
          `baselineCheckpointClasses=${base.checkpointClassesVerified} -> current=0`
        );
      }
      if (base.observedStatuses.length > 0 && cur.observedStatuses.length === 0) {
        push(
          "submissionMatrix",
          "CRITICAL",
          "SUBMISSION_MATRIX_EMPTY",
          "Bảng nộp bài BTVN/Checkpoint trên LMS trả về 0 bản ghi bài nộp (nghi đổi tên trường submissions)!",
          `baselineStatuses=[${base.observedStatuses.join(", ")}] -> current=[]`
        );
      }
      const lessonTypeDiff = arraySetDiff(base.observedLessonTypes, cur.observedLessonTypes);
      if (lessonTypeDiff.added.length > 0) {
        push(
          "submissionMatrix",
          "WARNING",
          "NEW_LESSON_TYPE_OBSERVED",
          `LMS xuất hiện kiểu cột bài học mới: ${lessonTypeDiff.added.join(", ")}.`,
          `added=[${lessonTypeDiff.added.join(", ")}]`
        );
      }
      if (lessonTypeDiff.removed.length > 0) {
        push(
          "submissionMatrix",
          "WARNING",
          "LESSON_TYPE_REMOVED",
          `Kiểu cột bài học quen thuộc biến mất trên LMS: ${lessonTypeDiff.removed.join(", ")}.`,
          `removed=[${lessonTypeDiff.removed.join(", ")}]`
        );
      }
    }
  }

  // -------------------------------------------------------------------------
  // 5. Session 14 Demo / Works / Letters
  // -------------------------------------------------------------------------
  if (current.session14) {
    const cur = current.session14;
    const base = baseline?.session14 || null;
    if (cur.studentWorksFetchOk === false) {
      push(
        "session14",
        "CRITICAL",
        "STUDENT_WORKS_FETCH_FAILED",
        "Truy vấn danh sách sản phẩm SPCK trên LMS trả về lỗi hoặc bị cắt cụt — không thể xác minh cấu trúc SPCK!",
        `studentWorksFetchOk=false, studentWorksObserved=${cur.studentWorksObserved}`
      );
    }
    if (cur.studentLettersFetchStatus === "ERROR") {
      push(
        "session14",
        "CRITICAL",
        "STUDENT_LETTERS_FETCH_ERROR",
        "Truy vấn thư nhận xét cuối khóa Buổi 14 trên LMS báo lỗi (có thể LMS vừa đổi cấu trúc GraphQL thư cuối khóa)!",
        `status=${cur.studentLettersFetchStatus}`
      );
    } else if (cur.studentLettersFetchStatus !== "COMPLETE") {
      push(
        "session14",
        "WARNING",
        "STUDENT_LETTERS_FETCH_INCOMPLETE",
        `Truy vấn thư nhận xét cuối khóa Buổi 14 chưa hoàn tất (trạng thái: ${cur.studentLettersFetchStatus}).`,
        `status=${cur.studentLettersFetchStatus}`
      );
    }
    if (base?.slotCount && cur.slotCount !== base.slotCount) {
      push(
        "session14",
        "CRITICAL",
        "SESSION14_SLOT_COUNT_DRIFT",
        `Số buổi học của lớp Buổi 14 trả về từ LMS đổi từ ${base.slotCount} sang ${cur.slotCount ?? 0}!`,
        `baselineSlots=${base.slotCount} -> currentSlots=${cur.slotCount}`
      );
    }
    if (cur.missingRequiredLetterMacros.length > 0) {
      push(
        "session14",
        "CRITICAL",
        "MISSING_REQUIRED_LETTER_MACROS",
        `Thư nhận xét cuối khóa Buổi 14 bị thiếu trường mẫu bắt buộc trên LMS: ${cur.missingRequiredLetterMacros.join(", ")}.`,
        `observedMacros=[${cur.studentLettersMacroKeys.join(", ")}]`
      );
    }
    if (cur.studentWorksFetchOk !== false && !cur.studentWorksHasExpectedFields) {
      push(
        "session14",
        "CRITICAL",
        "STUDENT_WORKS_SCHEMA_BROKEN",
        "Cấu trúc dữ liệu danh sách sản phẩm SPCK trả về từ LMS bị thiếu trường nhận diện học sinh/buổi học.",
        `studentWorksObserved=${cur.studentWorksObserved}`
      );
    }
    if (base && base.studentWorksObserved > 0 && cur.studentWorksObserved === 0 && cur.studentWorksFetchOk !== false) {
      push(
        "session14",
        "WARNING",
        "STUDENT_WORKS_COLLAPSED_TO_ZERO",
        `Số lượng sản phẩm SPCK đọc được ở lớp mẫu giảm từ ${base.studentWorksObserved} xuống 0.`,
        `baselineWorks=${base.studentWorksObserved} -> currentWorks=0`
      );
    }
    if (cur.demoRecordsObserved > 0 && cur.demoMissingQuestionsCount > 0) {
      push(
        "session14",
        "WARNING",
        "DEMO_QUESTIONS_MISSING_ON_SESSION14",
        `Có ${cur.demoMissingQuestionsCount}/${cur.demoRecordsObserved} bản ghi điểm Demo Buổi 14 bị thiếu chi tiết tiêu chí (demoQuestions), Bot có thể khó đối chiếu điểm lẻ.`,
        `demoRecordsObserved=${cur.demoRecordsObserved}, missingQuestions=${cur.demoMissingQuestionsCount}`
      );
    }
  }

  const hasCritical = findings.some((f) => f.severity === "CRITICAL");
  const hasWarning = findings.some((f) => f.severity === "WARNING");
  const missingCoreSection = Boolean(
    baseline &&
      ((baseline.jwtTeacher && !current.jwtTeacher) ||
        (baseline.jwtAdmin && !current.jwtAdmin) ||
        (baseline.teaching && !current.teaching) ||
        (baseline.submissionMatrix && !current.submissionMatrix) ||
        (baseline.session14 && !current.session14) ||
        (Object.keys(baseCourseProcesses).length > 0 &&
          Object.keys(curCourseProcesses).length === 0))
  );

  if (hasCritical) {
    return { verdict: "CRITICAL_BREAK", exitCode: 2, findings };
  }
  if (probeErrors.length > 0 || !baseline || missingCoreSection) {
    return { verdict: "INCOMPLETE", exitCode: 2, findings };
  }
  if (hasWarning) {
    return { verdict: "DRIFT_DETECTED", exitCode: 2, findings };
  }
  return { verdict: "STABLE", exitCode: 0, findings };
}

function loadExcludedTransferredClassCodes(substituteClassesPath?: string): Set<string> {
  const excluded = new Set<string>();
  if (!substituteClassesPath || !fs.existsSync(substituteClassesPath)) {
    return excluded;
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(substituteClassesPath, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return excluded;
    }
    for (const [key, entry] of Object.entries(parsed as Record<string, unknown>)) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const obj = entry as Record<string, unknown>;
      const roleUpper = String(obj.role || "").trim().toUpperCase();
      const isTransferredOut = roleUpper === "TRANSFERRED_OUT" || obj.isTransferredOut === true;
      const isDismissedSubstitute =
        (roleUpper === "SUBSTITUTE" || obj.isSubstitute === true) && obj.dismissed === true;
      if (isTransferredOut || isDismissedSubstitute) {
        const keyNorm = key.trim().toUpperCase();
        const codeNorm = String(obj.classCode || "").trim().toUpperCase();
        if (keyNorm) excluded.add(keyNorm);
        if (codeNorm) excluded.add(codeNorm);
      }
    }
  } catch {
    return excluded;
  }
  return excluded;
}

export function auditLocalRunningClassesReadiness(params: {
  runningClassesPath: string;
  lmsClassIdsPath: string;
  dbPath: string;
  substituteClassesPath?: string;
}): LocalReadinessReport {
  const issues: LocalClassReadinessIssue[] = [];
  if (!fs.existsSync(params.runningClassesPath)) {
    return { checkedRunningClasses: 0, readyClasses: 0, issues };
  }

  let runningCodes: string[] = [];
  try {
    const raw = JSON.parse(fs.readFileSync(params.runningClassesPath, "utf8"));
    const arr: any[] = Array.isArray(raw) ? raw : Array.isArray(raw?.classes) ? raw.classes : [];
    runningCodes = Array.from(
      new Set(
        arr
          .map((item) => String(item?.code || item?.classCode || "").trim())
          .filter(Boolean)
      )
    );
  } catch {
    return { checkedRunningClasses: 0, readyClasses: 0, issues };
  }

  const excludedCodes = loadExcludedTransferredClassCodes(params.substituteClassesPath);
  const skippedTransferredClasses: string[] = [];
  const activeRunningCodes: string[] = [];
  for (const code of runningCodes) {
    if (excludedCodes.has(code.toUpperCase())) {
      skippedTransferredClasses.push(code);
    } else {
      activeRunningCodes.push(code);
    }
  }

  let lmsClassIdMap: Record<string, string> = {};
  if (fs.existsSync(params.lmsClassIdsPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(params.lmsClassIdsPath, "utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        lmsClassIdMap = parsed as Record<string, string>;
      }
    } catch {
      // ignore malformed JSON
    }
  }

  let db: Database.Database | null = null;
  if (fs.existsSync(params.dbPath)) {
    try {
      db = new Database(params.dbPath, { readonly: true, fileMustExist: true });
    } catch {
      db = null;
    }
  }

  let readyClasses = 0;
  try {
    for (const classCode of activeRunningCodes) {
      let classHasIssue = false;
      const mappedLmsClassId = String(lmsClassIdMap[classCode] || "").trim();
      if (!mappedLmsClassId || !HEX_24_RE.test(mappedLmsClassId)) {
        classHasIssue = true;
        issues.push({
          classCode,
          severity: "WARNING",
          code: "MISSING_LMS_CLASS_ID",
          summaryVi: `Lớp ${classCode} chưa có mã lớp LMS hợp lệ — cần bấm 'Đồng bộ lớp' trước khi đẩy điểm/nhận xét.`,
        });
      }

      if (!db) {
        classHasIssue = true;
        issues.push({
          classCode,
          severity: "WARNING",
          code: "DB_UNAVAILABLE",
          summaryVi: `Không mở được cơ sở dữ liệu cục bộ để xác minh mã học sinh lớp ${classCode}.`,
        });
      } else {
        let rows: Array<{
          studentId?: string;
          lmsStudentId?: string | null;
          isActive?: number | null;
        }> = [];
        let dbQueryFailed = false;
        try {
          rows = db
            .prepare("SELECT studentId, lmsStudentId, isActive FROM students WHERE classId = ?")
            .all(classCode) as Array<{
            studentId?: string;
            lmsStudentId?: string | null;
            isActive?: number | null;
          }>;
        } catch {
          dbQueryFailed = true;
        }

        if (dbQueryFailed) {
          classHasIssue = true;
          issues.push({
            classCode,
            severity: "WARNING",
            code: "DB_UNAVAILABLE",
            summaryVi: `Không đọc được bảng danh sách học sinh cục bộ của lớp ${classCode}.`,
          });
        } else {
          const activeRows = rows.filter(
            (r) => r.isActive === undefined || r.isActive === null || Number(r.isActive) === 1
          );

          if (activeRows.length === 0) {
            classHasIssue = true;
            issues.push({
              classCode,
              severity: "WARNING",
              code: "UNSYNCED_EMPTY_ROSTER",
              summaryVi: `Lớp ${classCode} chưa có danh sách học sinh trong máy — cần bấm 'Đồng bộ lớp' trước khi làm việc.`,
            });
          }

          let unboundStuCount = 0;
          let invalidHexCount = 0;
          let conflictingHexCount = 0;
          const seenLmsIds = new Set<string>();
          let dupCount = 0;

          for (const r of rows) {
            const stuId = String(r.studentId || "").trim();
            const lmsId = String(r.lmsStudentId || "").trim();
            const isActive =
              r.isActive === undefined || r.isActive === null || Number(r.isActive) === 1;
            const effectiveBoundId = lmsId
              ? HEX_24_RE.test(lmsId)
                ? lmsId.toLowerCase()
                : ""
              : HEX_24_RE.test(stuId)
                ? stuId.toLowerCase()
                : "";
            if (effectiveBoundId) {
              if (seenLmsIds.has(effectiveBoundId)) dupCount++;
              else seenLmsIds.add(effectiveBoundId);
            }
            if (lmsId) {
              if (!HEX_24_RE.test(lmsId)) {
                if (isActive) invalidHexCount++;
              } else if (isActive && HEX_24_RE.test(stuId) && stuId.toLowerCase() !== lmsId.toLowerCase()) {
                conflictingHexCount++;
              }
            } else if (isActive && !HEX_24_RE.test(stuId)) {
              unboundStuCount++;
            }
          }

          if (unboundStuCount > 0) {
            classHasIssue = true;
            issues.push({
              classCode,
              severity: "WARNING",
              code: "UNBOUND_STU_STUDENTS",
              summaryVi: `Lớp ${classCode} có ${unboundStuCount}/${activeRows.length} học sinh chưa gắn mã LMS — cần bấm 'Đồng bộ lớp' trước khi đẩy điểm BTVN/Checkpoint.`,
            });
          }
          if (invalidHexCount > 0) {
            classHasIssue = true;
            issues.push({
              classCode,
              severity: "WARNING",
              code: "INVALID_LMS_STUDENT_ID",
              summaryVi: `Lớp ${classCode} có ${invalidHexCount} học sinh mang mã LMS sai định dạng — cần bấm 'Đồng bộ lớp' để sửa.`,
            });
          }
          if (conflictingHexCount > 0) {
            classHasIssue = true;
            issues.push({
              classCode,
              severity: "WARNING",
              code: "CONFLICTING_LMS_STUDENT_ID",
              summaryVi: `Lớp ${classCode} có ${conflictingHexCount} học sinh bị lệch mã gốc 24-hex với mã LMS — cần bấm 'Đồng bộ lớp' để đối chiếu lại.`,
            });
          }
          if (dupCount > 0) {
            classHasIssue = true;
            issues.push({
              classCode,
              severity: "WARNING",
              code: "DUPLICATE_LMS_STUDENT_ID",
              summaryVi: `Lớp ${classCode} có ${dupCount} mã LMS bị gán trùng giữa các học sinh — cần kiểm tra lại danh sách lớp.`,
            });
          }
        }
      }

      if (!classHasIssue) readyClasses++;
    }
  } finally {
    try {
      db?.close();
    } catch {}
  }

  return {
    checkedRunningClasses: activeRunningCodes.length,
    readyClasses,
    skippedTransferredClasses,
    issues,
  };
}

export function writeSanitizedBaseline(params: {
  baselinePath: string;
  snapshot: WeeklyStructuralSnapshot;
  forbiddenLiterals: string[];
}): void {
  const serialized = JSON.stringify(params.snapshot, null, 2) + "\n";
  const fileName = path.basename(params.baselinePath);
  const leaks = scanFixtureTextForLeaks(fileName, serialized, params.forbiddenLiterals);
  if (leaks.length > 0) {
    throw new Error(
      `[PII/Secret Leak Blocked] Refusing to save baseline ${fileName}: ${JSON.stringify(leaks)}`
    );
  }
  const dir = path.dirname(params.baselinePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(dir, `.${fileName}.${process.pid}.${Date.now()}.tmp`);
  try {
    fs.writeFileSync(tmpPath, serialized, "utf8");
    fs.renameSync(tmpPath, params.baselinePath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {}
    throw err;
  }
}

export function formatVietnameseDriftReport(report: WeeklyDriftReport): string {
  const lines: string[] = [];
  const verdictLabel: Record<DriftVerdict, string> = {
    STABLE: "✅ ỔN ĐỊNH — LMS & Teaching không có thay đổi ảnh hưởng đến Bot",
    DRIFT_DETECTED: "⚠️ PHÁT HIỆN THAY ĐỔI NHẸ — Cần theo dõi hoặc cập nhật bản mốc",
    CRITICAL_BREAK: "🚨 CẢNH BÁO NGHIÊM TRỌNG — LMS/Teaching vừa đổi cấu trúc, nên vá trước khi đẩy bài!",
    INCOMPLETE: "⏸️ QUÉT CHƯA ĐỦ DỮ LIỆU — Cần kiểm tra mạng/tài khoản hoặc lưu bản mốc đầu tiên",
  };

  lines.push("======================================================================");
  lines.push("BÁO CÁO QUÉT THAY ĐỔI MINDX LMS & TEACHING (100% CHỈ-ĐỌC)");
  lines.push("======================================================================");
  lines.push(`Kết luận: ${verdictLabel[report.verdict]}`);
  lines.push(`VERDICT: ${report.verdict} (exit ${report.exitCode})`);
  lines.push(
    `Thời gian quét: ${report.scannedAt} (${(report.durationMs / 1000).toFixed(1)}s) | Bản mốc trước: ${
      report.baselineFound ? report.baselineCapturedAt : "Chưa có (hãy chạy kèm --update-baseline)"
    }${report.baselineUpdated ? " [ĐÃ CẬP NHẬT BẢN MỐC MỚI]" : ""}`
  );

  lines.push("");
  lines.push("A. THAY ĐỔI TỪ PHÍA MINDX LMS & TEACHING:");
  if (report.findings.length === 0 && report.probeErrors.length === 0) {
    lines.push("  ✅ Không phát hiện thay đổi bất thường nào so với bản mốc chuẩn.");
  } else {
    for (const f of report.findings) {
      const icon = f.severity === "CRITICAL" ? "🚨" : f.severity === "WARNING" ? "⚠️" : "ℹ️";
      lines.push(`  ${icon} [${f.severity}/${f.code}] ${f.summaryVi}`);
      lines.push(`     Chi tiết kỹ thuật: ${f.detail}`);
    }
    for (const pe of report.probeErrors) {
      lines.push(
        `  ⏸️ [PROBE_ERROR/${pe.domain}] Không đọc được mục '${pe.domain}'${
          pe.transient ? " (lỗi mạng/tạm thời)" : ""
        }: ${pe.message}`
      );
    }
  }

  lines.push("");
  lines.push("B. KIỂM TRA SẴN SÀNG CÁC LỚP THẦY ĐANG DẠY (CỤC BỘ CHỈ-ĐỌC):");
  lines.push(
    `  Tổng quan: ${report.localReadiness.readyClasses}/${report.localReadiness.checkedRunningClasses} lớp đã sẵn sàng đẩy điểm/nhận xét.`
  );
  const skipped = report.localReadiness.skippedTransferredClasses;
  if (Array.isArray(skipped) && skipped.length > 0) {
    lines.push(
      `  ℹ️ Đã tự bỏ qua ${skipped.length} lớp đã chuyển GV/ẩn: ${skipped.join(", ")}.`
    );
  }
  if (report.localReadiness.issues.length === 0) {
    lines.push("  ✅ Toàn bộ các lớp đang dạy đã đồng bộ đầy đủ mã lớp & mã học sinh LMS.");
  } else {
    for (const issue of report.localReadiness.issues) {
      lines.push(`  ⚠️ [${issue.code}] ${issue.summaryVi}`);
    }
  }

  const cpCount = Object.keys(report.snapshot.courseProcesses).length;
  lines.push("");
  lines.push(
    `Phạm vi đã quét: JWT Teacher/Admin, Teaching (${report.snapshot.teaching?.parsedCardCount ?? 0} thẻ lịch), ${cpCount} chương trình học LMS, ${
      report.snapshot.submissionMatrix?.classesProbed ?? 0
    } ma trận BTVN/Checkpoint, Buổi 14 SPCK/Thư/Demo. (0 ghi LMS, 0 mở trình duyệt, 0 sửa dữ liệu thật).`
  );
  return lines.join("\n");
}

function selectRepresentativeRunningClasses(params: {
  runningClassesPath: string;
  lmsClassIdsPath: string;
  maxClasses: number;
  substituteClassesPath?: string;
}): Array<{ code: string; lmsId: string }> {
  let lmsClassIdMap: Record<string, string> = {};
  if (fs.existsSync(params.lmsClassIdsPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(params.lmsClassIdsPath, "utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        lmsClassIdMap = parsed as Record<string, string>;
      }
    } catch {
      lmsClassIdMap = {};
    }
  }

  let runningCodes: string[] = [];
  if (fs.existsSync(params.runningClassesPath)) {
    try {
      const raw = JSON.parse(fs.readFileSync(params.runningClassesPath, "utf8"));
      const arr: any[] = Array.isArray(raw) ? raw : Array.isArray(raw?.classes) ? raw.classes : [];
      runningCodes = arr
        .map((c) => String(c?.code || c?.classCode || "").trim())
        .filter((code) => Boolean(code && HEX_24_RE.test(String(lmsClassIdMap[code] || ""))));
    } catch {
      runningCodes = [];
    }
  }

  const excludedCodes = loadExcludedTransferredClassCodes(params.substituteClassesPath);
  if (excludedCodes.size > 0 && runningCodes.length > 0) {
    const filtered = runningCodes.filter((code) => !excludedCodes.has(code.toUpperCase()));
    if (filtered.length > 0) {
      runningCodes = filtered;
    }
  }

  if (runningCodes.length === 0) {
    runningCodes = Object.entries(lmsClassIdMap)
      .filter(([, id]) => HEX_24_RE.test(String(id || "")))
      .map(([code]) => code);
  }

  // Pick diverse course tracks first (Robotics, C4K, JSA, CSA, CSI, etc.)
  const picked: Array<{ code: string; lmsId: string }> = [];
  const seenTracks = new Set<string>();
  const seenCodes = new Set<string>();

  const extractTrack = (code: string): string => {
    const clean = code.toUpperCase().replace(/^[A-Z0-9]{2,6}-/, "");
    return clean.replace(/\d.*$/, "").replace(/-+$/, "") || clean;
  };

  for (const code of runningCodes) {
    if (picked.length >= params.maxClasses) break;
    const track = extractTrack(code);
    if (!seenTracks.has(track) && !seenCodes.has(code)) {
      seenTracks.add(track);
      seenCodes.add(code);
      picked.push({ code, lmsId: lmsClassIdMap[code] });
    }
  }
  for (const code of runningCodes) {
    if (picked.length >= params.maxClasses) break;
    if (!seenCodes.has(code)) {
      seenCodes.add(code);
      picked.push({ code, lmsId: lmsClassIdMap[code] });
    }
  }
  return picked;
}

export async function runWeeklyDriftScan(
  opts: CliOptions,
  repoRoot: string = process.cwd()
): Promise<WeeklyDriftReport> {
  const t0 = Date.now();
  dotenv.config({ path: path.join(repoRoot, ".env.local") });
  dotenv.config({ path: path.join(repoRoot, ".env") });

  const runningClassesPath = path.join(repoRoot, "data", "running_classes.json");
  const lmsClassIdsPath = path.join(repoRoot, "data", "config", "lms_class_ids.json");
  const substituteClassesPath = path.join(repoRoot, "data", "config", "substitute_classes.json");
  const dbPath = path.join(repoRoot, "data", "mindx_bot.db");

  let baseline: WeeklyStructuralSnapshot | null = null;
  if (fs.existsSync(opts.baselinePath)) {
    const parsed = JSON.parse(fs.readFileSync(opts.baselinePath, "utf8"));
    if (
      !parsed ||
      typeof parsed !== "object" ||
      Array.isArray(parsed) ||
      parsed.schemaVersion !== 1 ||
      parsed.anonymized !== true ||
      !parsed.courseProcesses ||
      typeof parsed.courseProcesses !== "object" ||
      Array.isArray(parsed.courseProcesses)
    ) {
      throw new Error(`Invalid baseline schema in ${opts.baselinePath}`);
    }
    baseline = parsed as WeeklyStructuralSnapshot;
  }

  const localReadiness = auditLocalRunningClassesReadiness({
    runningClassesPath,
    lmsClassIdsPath,
    dbPath,
    substituteClassesPath,
  });

  const probeErrors: ProbeError[] = [];
  const dynamicForbidden = new Set<string>(collectLocalForbiddenLiterals(repoRoot));
  const addForbidden = (v: unknown) => {
    const s = String(v || "").trim();
    if (s.length >= 5) dynamicForbidden.add(s);
  };

  const snapshot: WeeklyStructuralSnapshot = {
    schemaVersion: 1,
    anonymized: true,
    capturedAt: new Date().toISOString(),
    jwtTeacher: null,
    jwtAdmin: null,
    teaching: null,
    courseProcesses: {},
    submissionMatrix: null,
    session14: null,
  };

  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-weekly-drift-"));
  const prevLmsDir = process.env.MINDX_LMS_TOKEN_DIR;
  const prevTeachDir = process.env.MINDX_TEACHING_SESSION_DIR;
  const tempLmsDir = path.join(tempRoot, "lms");
  const tempTeachDir = path.join(tempRoot, "teaching");
  fs.mkdirSync(tempLmsDir, { recursive: true });
  fs.mkdirSync(tempTeachDir, { recursive: true });
  process.env.MINDX_LMS_TOKEN_DIR = tempLmsDir;
  process.env.MINDX_TEACHING_SESSION_DIR = tempTeachDir;

  try {
    const {
      lmsHttpClient,
      isLmsTransientAuthError,
      isTransientLmsNetworkError,
      setLmsDirectAuthEnabledForTest,
      setLmsBootstrapHandlerForTest,
      destroyMindxKeepAliveAgentsForTest,
    } = await import("../src/lib/lms/lms-http-client");
    const {
      TeachingHttpClient,
      clearSharedTeachingSession,
      isTransientTeachingNetworkError,
    } = await import("../src/lib/teaching/teaching-http-client");

    setLmsDirectAuthEnabledForTest(true);
    setLmsBootstrapHandlerForTest(async (role) => {
      throw new Error(`Playwright disabled in read-only weekly drift scan (${role})`);
    });

    const isTransientErr = (err: unknown): boolean => {
      const msg = String((err as any)?.message || err || "");
      return (
        isLmsTransientAuthError(err) ||
        isTransientLmsNetworkError(err) ||
        isTransientTeachingNetworkError(err) ||
        /ENOTFOUND|ECONNRESET|ETIMEDOUT|EAI_AGAIN|fetch failed|429|503/i.test(msg)
      );
    };

    try {
      // 1. JWT Teacher
      try {
        const teacherToken = await lmsHttpClient.getValidTokenRecord("TEACHER");
        const rawJwt = decodeJwtPayloadUnsafe(teacherToken.idToken);
        if (!rawJwt) throw new Error("Empty/invalid Teacher JWT payload");
        addForbidden(rawJwt.email);
        addForbidden(rawJwt.name);
        addForbidden(rawJwt.username);
        addForbidden(rawJwt.sub);
        snapshot.jwtTeacher = extractJwtFingerprint("TEACHER", rawJwt);
      } catch (err: any) {
        probeErrors.push({
          domain: "jwtTeacher",
          transient: isTransientErr(err),
          message: String(err?.message || err).slice(0, 220),
        });
      }

      // 2. JWT Admin
      try {
        const adminToken = await lmsHttpClient.getValidTokenRecord("ADMIN");
        const rawJwt = decodeJwtPayloadUnsafe(adminToken.idToken);
        if (!rawJwt) throw new Error("Empty/invalid Admin JWT payload");
        addForbidden(rawJwt.email);
        addForbidden(rawJwt.name);
        addForbidden(rawJwt.username);
        addForbidden(rawJwt.sub);
        snapshot.jwtAdmin = extractJwtFingerprint("ADMIN", rawJwt);
      } catch (err: any) {
        probeErrors.push({
          domain: "jwtAdmin",
          transient: isTransientErr(err),
          message: String(err?.message || err).slice(0, 220),
        });
      }

      // 3. Teaching Portal
      try {
        clearSharedTeachingSession();
        const teachingClient = new TeachingHttpClient();
        await teachingClient.ensureLoggedIn();
        const rawHtml = await teachingClient.getHtmlPage(
          "/index.php",
          "weekly read-only drift scan"
        );
        const cookieFiles = fs
          .readdirSync(tempTeachDir)
          .filter((f) => f.startsWith("teaching_session_") && f.endsWith(".json"));
        let rawCookies: Array<{ name?: string; expiresAtMs?: number | null }> = [];
        if (cookieFiles.length > 0) {
          const saved = JSON.parse(
            fs.readFileSync(path.join(tempTeachDir, cookieFiles[0]), "utf8")
          );
          rawCookies = Array.isArray(saved?.cookies)
            ? saved.cookies
            : saved?.cookies && typeof saved.cookies === "object"
              ? Object.values(saved.cookies)
              : [];
        }
        snapshot.teaching = extractTeachingFingerprint(rawHtml, rawCookies);
        clearSharedTeachingSession();
      } catch (err: any) {
        probeErrors.push({
          domain: "teaching",
          transient: isTransientErr(err),
          message: String(err?.message || err).slice(0, 220),
        });
      }

      const targets = selectRepresentativeRunningClasses({
        runningClassesPath,
        lmsClassIdsPath,
        maxClasses: opts.maxClasses,
        substituteClassesPath,
      });

      // 4. LMS CourseProcess / Checkpoint / Final Session Schema across representative running classes
      if (targets.length === 0) {
        probeErrors.push({
          domain: "courseProcesses",
          transient: false,
          message: "No running classes with valid 24-hex lmsClassId found to probe LMS schema.",
        });
      } else {
        for (const t of targets) {
          addForbidden(t.code);
          addForbidden(t.lmsId);
          try {
            const gqlRes = await lmsHttpClient.gql<any>({
              role: "TEACHER",
              query: LMS_GET_CLASS_WRITE_CONTEXT_QUERY,
              variables: { id: t.lmsId },
              operationName: "GetClassWriteContext",
              noPlaywrightBootstrap: true,
            });
            if (Array.isArray(gqlRes?.errors) && gqlRes.errors.length > 0) {
              throw new Error(
                `GraphQL errors on LMS_GET_CLASS_WRITE_CONTEXT_QUERY: ${gqlRes.errors
                  .map((e: any) => e?.message || "err")
                  .join("; ")}`
              );
            }
            const clsPayload = gqlRes?.data?.classesById;
            if (!clsPayload) {
              throw new Error("Empty classesById response");
            }
            const fp = extractCourseProcessFingerprint(clsPayload);
            if (!fp) {
              throw new Error("classesById.courseProcess is null or missing");
            }
            const existing = snapshot.courseProcesses[fp.courseProcessKey];
            if (!existing) {
              snapshot.courseProcesses[fp.courseProcessKey] = fp;
            } else if (JSON.stringify(existing) !== JSON.stringify(fp)) {
              const divSet = new Set(snapshot.courseProcessDivergences || []);
              divSet.add(fp.courseProcessKey);
              snapshot.courseProcessDivergences = Array.from(divSet).sort();
            }
          } catch (err: any) {
            probeErrors.push({
              domain: `courseProcess(${t.code})`,
              transient: isTransientErr(err),
              message: String(err?.message || err).slice(0, 220),
            });
          }
        }
      }

      // 5. BTVN & Checkpoint Submission Matrix (up to 3 non-Robotics classes first, fallback to any)
      const codingTargets = targets.filter((t) => !/ROB/i.test(t.code));
      const matrixTargets = (codingTargets.length > 0 ? codingTargets : targets).slice(0, 3);
      if (matrixTargets.length > 0) {
        const rawMatrices: any[] = [];
        for (const t of matrixTargets) {
          try {
            const subRes = await lmsHttpClient.findStudentSubmissionByClass("TEACHER", t.lmsId, {
              noPlaywrightBootstrap: true,
            });
            if (subRes?.submissionGqlData) {
              rawMatrices.push(subRes.submissionGqlData);
            } else {
              throw new Error(subRes?.error || "Empty submissionGqlData");
            }
          } catch (err: any) {
            probeErrors.push({
              domain: `submissionMatrix(${t.code})`,
              transient: isTransientErr(err),
              message: String(err?.message || err).slice(0, 220),
            });
          }
        }
        if (rawMatrices.length > 0) {
          snapshot.submissionMatrix = extractSubmissionMatrixFingerprint(rawMatrices);
        }
      }

      // 6. Session 14 Demo / Works / Letters (prefer active running class furthest along in SQLite, fallback to targets)
      let s14Target: { code: string; lmsId: string } | null = null;
      if (fs.existsSync(dbPath) && fs.existsSync(lmsClassIdsPath)) {
        let roDb: Database.Database | null = null;
        try {
          const idMap: Record<string, string> = JSON.parse(
            fs.readFileSync(lmsClassIdsPath, "utf8")
          );
          const runningCodeSet = new Set<string>();
          if (fs.existsSync(runningClassesPath)) {
            const rawRunning = JSON.parse(fs.readFileSync(runningClassesPath, "utf8"));
            const arr: any[] = Array.isArray(rawRunning)
              ? rawRunning
              : Array.isArray(rawRunning?.classes)
                ? rawRunning.classes
                : [];
            for (const item of arr) {
              const code = String(item?.code || item?.classCode || "").trim();
              if (code) runningCodeSet.add(code);
            }
          }
          roDb = new Database(dbPath, { readonly: true, fileMustExist: true });
          const maxRows = roDb
            .prepare(
              "SELECT classId, MAX(sessionNumber) AS maxSess FROM classes_sessions GROUP BY classId ORDER BY maxSess DESC"
            )
            .all() as Array<{ classId?: string; maxSess?: number }>;
          for (const r of maxRows) {
            const c = String(r.classId || "").trim();
            const lid = String(idMap[c] || "").trim();
            if (
              c &&
              HEX_24_RE.test(lid) &&
              Number(r.maxSess || 0) >= 12 &&
              (runningCodeSet.size === 0 || runningCodeSet.has(c))
            ) {
              s14Target = { code: c, lmsId: lid };
              break;
            }
          }
        } catch {
          // ignore and fall back to targets
        } finally {
          try {
            roDb?.close();
          } catch {}
        }
      }
      if (!s14Target) {
        s14Target =
          targets.find((t) => /C4K-GI34|C4K-PTI|CSA|JSA/i.test(t.code)) || targets[0] || null;
      }
      if (s14Target) {
        addForbidden(s14Target.code);
        addForbidden(s14Target.lmsId);
        try {
          const liveClassRes = await lmsHttpClient.getClassById("TEACHER", s14Target.lmsId, {
            noPlaywrightBootstrap: true,
          });
          const liveClassDoc: any = liveClassRes?.clsPayload || null;
          if (!liveClassDoc) {
            throw new Error(liveClassRes?.error || "Empty getClassById payload");
          }
          for (const s of Array.isArray(liveClassDoc.students) ? liveClassDoc.students : []) {
            addForbidden(s?.fullName || s?.name || s?.student?.fullName);
          }
          const slots: any[] = Array.isArray(liveClassDoc.slots) ? liveClassDoc.slots : [];
          const spckSlotIds = [11, 12, 13]
            .map((i) => String(slots[i]?._id || slots[i]?.id || ""))
            .filter(Boolean);
          const studentIds = (Array.isArray(liveClassDoc.students) ? liveClassDoc.students : [])
            .map((s: any) => String(s?.student?.id || s?.student?._id || s?.id || ""))
            .filter(Boolean);

          const worksResult = await lmsHttpClient.findAllStudentWorks("TEACHER", s14Target.lmsId, {
            classSessionIds: spckSlotIds,
            studentIds,
          });
          const lettersResult = await lmsHttpClient.findStudentLettersByClass(
            "TEACHER",
            s14Target.lmsId
          );
          if (
            !worksResult ||
            worksResult.works === null ||
            Boolean(worksResult.error) ||
            Boolean(worksResult.truncated)
          ) {
            probeErrors.push({
              domain: `session14:studentWorks(${s14Target.code})`,
              transient: isTransientErr(worksResult?.error || ""),
              message: String(
                worksResult?.error ||
                  (worksResult?.truncated ? "studentWorks truncated" : "studentWorks returned null")
              ).slice(0, 220),
            });
          }
          if (!lettersResult || lettersResult.status !== "COMPLETE" || Boolean(lettersResult.error)) {
            probeErrors.push({
              domain: `session14:studentLetters(${s14Target.code})`,
              transient: isTransientErr(lettersResult?.error || ""),
              message: String(
                lettersResult?.error || `studentLetters status=${lettersResult?.status || "UNKNOWN"}`
              ).slice(0, 220),
            });
          }
          snapshot.session14 = extractSession14Fingerprint({
            liveClassDoc,
            worksResult,
            lettersResult,
          });
        } catch (err: any) {
          probeErrors.push({
            domain: `session14(${s14Target.code})`,
            transient: isTransientErr(err),
            message: String(err?.message || err).slice(0, 220),
          });
        }
      }
    } finally {
      setLmsBootstrapHandlerForTest(null);
      setLmsDirectAuthEnabledForTest(null);
      destroyMindxKeepAliveAgentsForTest();
      clearSharedTeachingSession();
    }
  } finally {
    if (prevLmsDir === undefined) delete process.env.MINDX_LMS_TOKEN_DIR;
    else process.env.MINDX_LMS_TOKEN_DIR = prevLmsDir;
    if (prevTeachDir === undefined) delete process.env.MINDX_TEACHING_SESSION_DIR;
    else process.env.MINDX_TEACHING_SESSION_DIR = prevTeachDir;
    try {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    } catch {}
  }

  // Sort courseProcesses keys deterministically for clean diffs
  const sortedCourseProcesses: Record<string, CourseProcessFingerprint> = {};
  for (const k of Object.keys(snapshot.courseProcesses).sort()) {
    sortedCourseProcesses[k] = snapshot.courseProcesses[k];
  }
  snapshot.courseProcesses = sortedCourseProcesses;

  let diffRes = diffWeeklySnapshots(baseline, snapshot, probeErrors);
  let baselineUpdated = false;

  if (opts.updateBaseline) {
    if (probeErrors.length > 0) {
      throw new Error(
        `Refusing to --update-baseline while ${probeErrors.length} live probe(s) failed: ${probeErrors
          .map((e) => `${e.domain}: ${e.message}`)
          .join("; ")}`
      );
    }
    const missingSections: string[] = [];
    if (!snapshot.jwtTeacher) missingSections.push("jwtTeacher");
    if (!snapshot.jwtAdmin) missingSections.push("jwtAdmin");
    if (!snapshot.teaching) missingSections.push("teaching");
    if (Object.keys(snapshot.courseProcesses).length === 0) missingSections.push("courseProcesses");
    if (!snapshot.submissionMatrix) missingSections.push("submissionMatrix");
    if (!snapshot.session14) missingSections.push("session14");
    if (missingSections.length > 0) {
      throw new Error(
        `Refusing to --update-baseline with incomplete snapshot (missing: ${missingSections.join(", ")}).`
      );
    }
    if (diffRes.verdict === "CRITICAL_BREAK") {
      const critCodes = diffRes.findings
        .filter((f) => f.severity === "CRITICAL")
        .map((f) => f.code)
        .join(", ");
      throw new Error(
        `Refusing to --update-baseline while CRITICAL drift/contract break is active (${critCodes}). Fix the Bot parser/handler first instead of saving a broken baseline.`
      );
    }
    if (baseline !== null && diffRes.verdict === "INCOMPLETE") {
      throw new Error(
        "Refusing to --update-baseline while scan verdict is INCOMPLETE."
      );
    }
    writeSanitizedBaseline({
      baselinePath: opts.baselinePath,
      snapshot,
      forbiddenLiterals: Array.from(dynamicForbidden),
    });
    baselineUpdated = true;
    // Re-evaluate against newly saved baseline only if there was no prior baseline (initial bootstrap)
    if (!baseline) {
      diffRes = diffWeeklySnapshots(snapshot, snapshot, probeErrors);
    }
  }

  return {
    verdict: diffRes.verdict,
    exitCode: diffRes.exitCode,
    scannedAt: snapshot.capturedAt,
    baselineFound: Boolean(baseline),
    baselineCapturedAt: baseline?.capturedAt || null,
    baselineUpdated,
    durationMs: Date.now() - t0,
    findings: diffRes.findings,
    probeErrors,
    localReadiness,
    snapshot,
  };
}

function getRealPathNormalized(p: string): string {
  const resolved = path.resolve(p);
  let real = resolved;
  try {
    real = fs.realpathSync.native(resolved);
  } catch {}
  return process.platform === "win32" ? real.toLowerCase() : real;
}

const THIS_FILE = fileURLToPath(import.meta.url);
const isDirectEntry =
  Boolean(process.argv[1]) &&
  getRealPathNormalized(process.argv[1]) === getRealPathNormalized(THIS_FILE);

if (isDirectEntry) {
  (async () => {
    const opts = parseCliArgs(process.argv.slice(2), process.cwd());
    const report = await runWeeklyDriftScan(opts, process.cwd());
    if (opts.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(formatVietnameseDriftReport(report));
    }
    process.exit(report.exitCode);
  })().catch((err) => {
    console.error(`❌ LMS weekly drift scan failed: ${String(err?.message || err)}`);
    process.exit(1);
  });
}
