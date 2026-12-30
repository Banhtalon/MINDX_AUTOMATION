/**
 * MINDX AUTOMATION BOT - CHECKPOINT COLUMN & SUBMISSION CLASSIFIER HELPERS
 * Pure, deterministic helpers for mapping Coding Checkpoint 1 (Session 5) & Checkpoint 2 (Session 9)
 * columns in MindX LMS `FindStudentSubmissionByClass` / `score_matrix_cache`, and detecting
 * dataset-only upload mistakes (e.g. student only uploaded `car-sales-data.csv` without `.ipynb`/`.py`).
 */

import {
  isLegoRoboticsClassCodePure,
  isRoboticsClassCodePure,
} from "./competency-specs";

function getPureBasename(raw: string): string {
  const cleaned = String(raw || "").replace(/[\\/]+$/, "");
  if (!cleaned) return "";
  const idx = Math.max(cleaned.lastIndexOf("/"), cleaned.lastIndexOf("\\"));
  return idx >= 0 ? cleaned.slice(idx + 1) : cleaned;
}

function getPureExtname(base: string): string {
  const name = getPureBasename(base);
  const dotIdx = name.lastIndexOf(".");
  if (dotIdx <= 0) return "";
  return name.slice(dotIdx);
}

export interface MatrixColumnLike {
  colIndex?: number;
  columnId: string;
  lessonId?: string;
  title?: string;
  sessionNumber?: number;
  lessonType?: string;
}

const DATA_ONLY_EXTENSIONS = new Set([".csv", ".tsv"]);

const ANSWER_OR_CODE_EXTENSIONS = new Set([
  ".ipynb",
  ".py",
  ".ui",
  ".qss",
  ".html",
  ".htm",
  ".css",
  ".js",
  ".ts",
  ".jsx",
  ".tsx",
  ".sql",
  ".sb3",
  ".yyz",
  ".yyp",
  ".gml",
  ".yy",
  ".zip",
  ".rar",
  ".7z",
  ".docx",
  ".doc",
  ".pdf",
  ".txt",
  ".md",
  ".json",
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
]);

/**
 * Returns true ONLY for dedicated Checkpoint columns (e.g. `lessonType === "CHECKPOINT"`
 * or `"Bài kiểm tra định kỳ lần 1 - CP1"` / `"KIỂM TRA ĐỊNH KỲ LẦN 2"`),
 * strictly excluding regular Homework columns such as `"Homework 5 - Hàm & Checkpoint 1"`.
 */
export function isDedicatedCheckpointColumn(col?: MatrixColumnLike | null): boolean {
  if (!col || typeof col !== "object") return false;
  const lessonType = String(col.lessonType || "").trim().toUpperCase();
  if (lessonType === "CHECKPOINT") return true;
  const title = String(col.title || "").trim();
  if (!title || /^(?:homework|bài\s*tập|btvn)\b/i.test(title)) {
    return false;
  }
  return /(?:bài\s*kiểm\s*tra|kiểm\s*tra\s*định\s*kỳ|^checkpoint\b|\bcp\s*[-_#]?\s*0?[12]\b)/i.test(
    title
  );
}

/**
 * Resolves whether a dedicated Checkpoint column corresponds to Checkpoint 1 (`1`) or Checkpoint 2 (`2`).
 */
export function resolveCheckpointColumnStage(col?: MatrixColumnLike | null): 1 | 2 | null {
  if (!isDedicatedCheckpointColumn(col)) return null;
  const titleStr = String(col?.title || "").trim();
  const idStr = String(col?.lessonId || col?.columnId || "").trim();
  const combined = `${titleStr} ${idStr}`.trim();

  if (
    /(?:checkpoint|check\s*[-_]?\s*point|cp|lần|định\s*kỳ(?:\s*lần)?)\s*[-_#]?\s*0?2\b/i.test(
      combined
    ) ||
    /(?:buổi|bài|session|slot|lesson)\s*0?(?:8|9)\b/i.test(titleStr)
  ) {
    return 2;
  }
  if (
    /(?:checkpoint|check\s*[-_]?\s*point|cp|lần|định\s*kỳ(?:\s*lần)?)\s*[-_#]?\s*0?1\b/i.test(
      combined
    ) ||
    /(?:buổi|bài|session|slot|lesson)\s*0?(?:4|5)\b/i.test(titleStr)
  ) {
    return 1;
  }
  if (Number(col?.sessionNumber) === 2 || Number(col?.sessionNumber) === 8 || Number(col?.sessionNumber) === 9) {
    return 2;
  }
  if (Number(col?.sessionNumber) === 1 || Number(col?.sessionNumber) === 4 || Number(col?.sessionNumber) === 5) {
    return 1;
  }
  return null;
}

/**
 * Maps Checkpoint stage (`1` or `2`) to the canonical session number of the class
 * (LEGO Robotics 4+/6+: `5` & `9`; VEX Robotics: `4` & `8`; Coding: `5` & `9`).
 * Checks `isLegoRoboticsClassCodePure` BEFORE `isRoboticsClassCodePure` because LEGO is a subset of Robotics.
 */
export function getCanonicalCheckpointSessionNumber(
  stage: 1 | 2,
  classCode?: string | null
): number {
  if (isLegoRoboticsClassCodePure(classCode || "")) {
    return stage === 1 ? 5 : 9;
  }
  const isRob = isRoboticsClassCodePure(classCode || "");
  if (isRob) return stage === 1 ? 4 : 8;
  return stage === 1 ? 5 : 9;
}

/**
 * Returns the Checkpoint stage (`1` or `2`) if `sessionNumber` is a Checkpoint session for `classCode`
 * (LEGO Robotics 4+/6+: `5` & `9`; VEX Robotics: `4` & `8`; Coding: `5` & `9`).
 */
export function getCheckpointStageFromSessionNumber(
  classCode: string | null | undefined,
  sessionNumber: number
): 1 | 2 | null {
  if (isLegoRoboticsClassCodePure(classCode || "")) {
    if (sessionNumber === 5) return 1;
    if (sessionNumber === 9) return 2;
    return null;
  }
  const isRob = isRoboticsClassCodePure(classCode || "");
  if (isRob) {
    if (sessionNumber === 4) return 1;
    if (sessionNumber === 8) return 2;
    return null;
  }
  if (sessionNumber === 5) return 1;
  if (sessionNumber === 9) return 2;
  return null;
}

/**
 * Checks whether a matrix column legitimately belongs to `targetSessionNumber` for `classCode`
 * (including backward compatibility with cached CP1/CP2 columns whose `sessionNumber` was parsed as `1`/`2`).
 */
export function doesColumnMatchSessionNumber(
  col: MatrixColumnLike,
  classCode: string,
  targetSessionNumber: number
): boolean {
  if (isDedicatedCheckpointColumn(col)) {
    const stage = resolveCheckpointColumnStage(col);
    if (stage) {
      return getCanonicalCheckpointSessionNumber(stage, classCode) === targetSessionNumber;
    }
  }
  return Number(col.sessionNumber) === targetSessionNumber;
}

/**
 * Resolves the authoritative matrix column for `(classCode, sessionNumber)` and optional `explicitLessonId`.
 * - For Coding Checkpoint sessions (`5` -> CP1, `9` -> CP2): prefers the dedicated `CHECKPOINT` column
 *   even if an empty `"Homework 5"` column also exists, and seamlessly handles legacy caches where CP1/CP2 had `sessionNumber: 1|2`.
 * - For regular Homework sessions: excludes dedicated `CHECKPOINT` columns so legacy `CP1 (sessionNumber=1)` never collides with `Homework 1`.
 */
export function resolveTargetMatrixColumn<T extends MatrixColumnLike>(
  columns: T[],
  classCode: string,
  sessionNumber: number,
  explicitLessonId?: string,
  preferredLessonKind?: "CHECKPOINT" | "HOMEWORK"
): { column: T | null; mismatchError?: string } {
  if (!Array.isArray(columns) || columns.length === 0) {
    return { column: null };
  }

  if (explicitLessonId) {
    const cleanLessonId = String(explicitLessonId).trim();
    const byLesson = columns.find(
      (c) => c.columnId === cleanLessonId || c.lessonId === cleanLessonId
    );
    if (!byLesson) {
      return {
        column: null,
        mismatchError: `Không tìm thấy cột bài tập có lessonId='${cleanLessonId}' trong lớp ${classCode}.`,
      };
    }
    if (!doesColumnMatchSessionNumber(byLesson, classCode, sessionNumber)) {
      const actualSession = isDedicatedCheckpointColumn(byLesson)
        ? getCanonicalCheckpointSessionNumber(resolveCheckpointColumnStage(byLesson) || 1, classCode)
        : byLesson.sessionNumber;
      return {
        column: null,
        mismatchError: `[Integrity Violation] lessonId '${cleanLessonId}' thuộc Buổi ${actualSession}, không khớp với Buổi ${sessionNumber}.`,
      };
    }
    return { column: byLesson };
  }

  if (preferredLessonKind === "HOMEWORK") {
    const regularMatch = columns.find(
      (c) => !isDedicatedCheckpointColumn(c) && Number(c.sessionNumber) === sessionNumber
    );
    return { column: regularMatch || null };
  }

  const cpStage = getCheckpointStageFromSessionNumber(classCode, sessionNumber);
  if (cpStage !== null) {
    const dedicatedCp = columns.find(
      (c) => isDedicatedCheckpointColumn(c) && resolveCheckpointColumnStage(c) === cpStage
    );
    if (dedicatedCp) {
      return { column: dedicatedCp };
    }
    if (preferredLessonKind === "CHECKPOINT") {
      return { column: null };
    }
    const fallbackSameSession = columns.find(
      (c) => !isDedicatedCheckpointColumn(c) && Number(c.sessionNumber) === sessionNumber
    );
    return { column: fallbackSameSession || null };
  }

  const regularMatch = columns.find(
    (c) => !isDedicatedCheckpointColumn(c) && Number(c.sessionNumber) === sessionNumber
  );
  return { column: regularMatch || null };
}

function matchesCourseTokenPure(classCode: string, courseCode: string): boolean {
  const cleanClass = String(classCode || "").trim().toUpperCase();
  const cleanCourse = String(courseCode || "").trim().toUpperCase();
  if (!cleanClass || !cleanCourse) return false;
  if (cleanClass === cleanCourse) return true;
  const escaped = cleanCourse.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const tokenRegex = new RegExp(`^${escaped}(?:$|\\d+$)`);
  const segments = cleanClass.split(/[^A-Z0-9]+/).filter(Boolean);
  return segments.some((seg) => tokenRegex.test(seg));
}

export function extractCourseCodeFromClassCode(classCode: string): string {
  const upper = String(classCode || "").trim().toUpperCase();
  const known = [
    "ROB4B",
    "ROB4A",
    "ROB4I",
    "SEMIA",
    "SEMIB",
    "SEMII",
    "PREB",
    "PREA",
    "PREI",
    "ARMI",
    "ARMA",
    "ARMB",
    "PTB",
    "PTA",
    "PTI",
    "CSB",
    "CSA",
    "CSI",
    "JSB",
    "JSA",
    "JSI",
    "GMB",
    "GMA",
    "GMI",
    "GB",
    "GA",
    "GI",
    "SB",
    "SA",
    "SI",
  ];
  for (const code of known) {
    if (matchesCourseTokenPure(upper, code)) {
      return code;
    }
  }
  const segs = upper.split(/[^A-Z0-9]+/).filter(Boolean);
  const candidate =
    segs.find((s) => !/^VT$|^HN$|^HCM$|^C4K$|^ROB$|^HB$|^KIND$/i.test(s)) || segs[0] || "CODING";
  const cleaned = (candidate.replace(/\d+$/, "") || candidate).replace(/[^A-Z0-9]/g, "");
  return cleaned || "CODING";
}

export interface RubricLike {
  rubricId: string;
  courseCode: string;
  sessionNumber: number;
  lessonKind?: "CHECKPOINT" | "HOMEWORK";
}

export interface RubricScopeValidationResult {
  valid: boolean;
  reason?: string;
  resolvedLessonKind?: "CHECKPOINT" | "HOMEWORK";
}

export function isHomeworkRubricId(rubricId?: string | null): boolean {
  return /_HW_\d+$/i.test(String(rubricId || "").trim());
}

/**
 * Deterministically infers a rubric's lesson kind (`CHECKPOINT` vs `HOMEWORK`).
 * Returns `null` if `lessonKind` is an invalid non-empty value or contradicts a `*_HW_XX` rubricId.
 */
export function inferRubricLessonKind(
  rubric: Partial<RubricLike> | null | undefined
): "CHECKPOINT" | "HOMEWORK" | null {
  if (!rubric || typeof rubric !== "object") return null;

  const hasLessonKind = rubric.lessonKind !== undefined && rubric.lessonKind !== null;
  if (hasLessonKind && typeof rubric.lessonKind !== "string") {
    return null;
  }
  const rawKind = hasLessonKind ? String(rubric.lessonKind).trim().toUpperCase() : "";
  const isHwId = isHomeworkRubricId(rubric.rubricId);

  if (rawKind) {
    if (rawKind !== "CHECKPOINT" && rawKind !== "HOMEWORK") {
      return null;
    }
    if (rawKind === "CHECKPOINT" && isHwId) {
      return null;
    }
    return rawKind as "CHECKPOINT" | "HOMEWORK";
  }

  if (isHwId) return "HOMEWORK";
  const sessNum = Number(rubric.sessionNumber);
  if (sessNum === 5 || sessNum === 9) {
    return "CHECKPOINT";
  }
  if (Number.isInteger(sessNum) && sessNum >= 1) {
    return "HOMEWORK";
  }
  return null;
}

/**
 * Validates that a rubric strictly matches the target grading scope:
 * course (`classCode` or `courseCode`), `sessionNumber`, and `lessonKind` (when specified).
 */
export function validateRubricMatchesTarget(
  rubric: Partial<RubricLike> | null | undefined,
  target: {
    classCode?: string;
    courseCode?: string;
    sessionNumber: number;
    lessonKind?: "CHECKPOINT" | "HOMEWORK";
  }
): RubricScopeValidationResult {
  if (!rubric || typeof rubric !== "object") {
    return { valid: false, reason: "Barem chấm điểm không hợp lệ." };
  }

  const rubricIdLabel = String(rubric.rubricId || "").trim();
  const rubricCourse = String(rubric.courseCode || "").trim().toUpperCase();
  const targetClass = String(target.classCode || "").trim().toUpperCase();
  const targetCourse = String(target.courseCode || "").trim().toUpperCase();

  if (!rubricCourse) {
    return {
      valid: false,
      reason: `Barem '${rubricIdLabel}' thiếu mã khóa học (courseCode).`,
    };
  }

  if (targetClass) {
    if (!matchesCourseTokenPure(targetClass, rubricCourse)) {
      return {
        valid: false,
        reason: `Barem '${rubricIdLabel}' thuộc khóa '${rubricCourse}', không khớp với lớp '${targetClass}'.`,
      };
    }
  } else if (targetCourse) {
    if (rubricCourse !== targetCourse) {
      return {
        valid: false,
        reason: `Barem '${rubricIdLabel}' thuộc khóa '${rubricCourse}', không khớp với khóa '${targetCourse}'.`,
      };
    }
  } else {
    return {
      valid: false,
      reason: "Thiếu mã lớp (classCode) hoặc mã khóa học (courseCode) mục tiêu để đối chiếu Barem.",
    };
  }

  const rubricSession = Number(rubric.sessionNumber);
  const targetSession = Number(target.sessionNumber);
  if (
    !Number.isInteger(rubricSession) ||
    !Number.isInteger(targetSession) ||
    rubricSession !== targetSession
  ) {
    return {
      valid: false,
      reason: `Barem '${rubricIdLabel}' thuộc Buổi ${rubric.sessionNumber ?? "?"}, không khớp với Buổi ${target.sessionNumber}.`,
    };
  }

  const resolvedKind = inferRubricLessonKind(rubric);
  if (!resolvedKind) {
    return {
      valid: false,
      reason: `Barem '${rubricIdLabel}' có loại bài (lessonKind) không hợp lệ hoặc mâu thuẫn với mã Barem.`,
    };
  }

  if (target.lessonKind && resolvedKind !== target.lessonKind) {
    return {
      valid: false,
      reason: `Barem '${rubricIdLabel}' thuộc loại '${resolvedKind}', không khớp với mục tiêu chấm '${target.lessonKind}' (Buổi ${targetSession}).`,
    };
  }

  return { valid: true, resolvedLessonKind: resolvedKind };
}

/**
 * Builds canonical rubric ID separating regular Homework (`<COURSE>_HW_XX`) from Checkpoint
 * (`<COURSE>_SESSION_05` / `<COURSE>_SESSION_09`) so Homework 5/9 never collides with CP1/CP2.
 */
export function buildCanonicalRubricId(
  courseCode: string,
  sessionNumber: number,
  lessonKind?: "CHECKPOINT" | "HOMEWORK"
): string {
  const cleanCourse = String(courseCode || "").trim().toUpperCase().replace(/[^A-Z0-9_-]/g, "") || "CODING";
  const pad = String(Math.max(1, Math.round(Number(sessionNumber) || 1))).padStart(2, "0");
  if (lessonKind === "HOMEWORK") {
    return `${cleanCourse}_HW_${pad}`;
  }
  return `${cleanCourse}_SESSION_${pad}`;
}

/**
 * Resolves the authoritative rubric for a class/course + session + lessonKind,
 * keeping full backward compatibility with legacy `<COURSE>_SESSION_XX` rubrics
 * while strictly isolating Homework 5/9 from Checkpoint CP1/CP2 (`_SESSION_05` / `_SESSION_09`)
 * and failing closed whenever an explicit `rubricId` does not exist or mismatches target scope.
 */
export function resolveRubricForTarget<T extends RubricLike>(
  allRubrics: T[],
  params: {
    classCode?: string;
    courseCode?: string;
    sessionNumber: number;
    rubricId?: string;
    lessonKind?: "CHECKPOINT" | "HOMEWORK";
  }
): T | null {
  if (!Array.isArray(allRubrics) || allRubrics.length === 0) return null;

  const classCode = String(params.classCode || "").trim().toUpperCase();
  const courseCode = String(params.courseCode || "").trim().toUpperCase();
  const sessionNumber = Number(params.sessionNumber);
  const targetScope = {
    classCode,
    courseCode,
    sessionNumber,
    lessonKind: params.lessonKind,
  };

  const cleanRubricId = String(params.rubricId || "").trim();
  if (cleanRubricId) {
    const exactById = allRubrics.find((r) => r.rubricId === cleanRubricId);
    if (!exactById) return null;
    const scopeCheck = validateRubricMatchesTarget(exactById, targetScope);
    return scopeCheck.valid ? exactById : null;
  }

  const sorted = [...allRubrics].sort(
    (a, b) => (b.courseCode?.length || 0) - (a.courseCode?.length || 0)
  );

  const matchingRubrics = sorted.filter(
    (r) => validateRubricMatchesTarget(r, targetScope).valid
  );
  if (matchingRubrics.length === 0) return null;

  const isDedicatedHw = (r: T) => r.lessonKind === "HOMEWORK" || isHomeworkRubricId(r.rubricId);
  const isCpSessionNum = sessionNumber === 5 || sessionNumber === 9;

  if (params.lessonKind === "HOMEWORK") {
    return matchingRubrics.find((r) => isDedicatedHw(r)) || matchingRubrics[0] || null;
  }

  if (params.lessonKind === "CHECKPOINT") {
    return (
      matchingRubrics.find((r) => r.lessonKind === "CHECKPOINT") ||
      matchingRubrics[0] ||
      null
    );
  }

  // Legacy unspecified lessonKind: preserve prior behavior (prefer CHECKPOINT on session 5/9)
  if (isCpSessionNum) {
    return (
      matchingRubrics.find((r) => inferRubricLessonKind(r) === "CHECKPOINT") ||
      matchingRubrics[0] ||
      null
    );
  }
  return matchingRubrics.find((r) => isDedicatedHw(r)) || matchingRubrics[0] || null;
}

/**
 * Strips MindX LMS upload timestamp prefix (e.g. `1795323429624-CSA04_thien_Checkpoint1.ipynb` -> `CSA04_thien_Checkpoint1.ipynb`).
 */
export function stripMindxUploadTimestampPrefix(rawFileName: string): string {
  const base = getPureBasename(String(rawFileName || "").trim());
  const stripped = base.replace(/^\d{10,16}-/, "").trim();
  return stripped || base;
}

/**
 * Classifies attachment filenames to detect dataset-only upload mistakes (e.g. student only uploaded `car-sales-data.csv`
 * without any `.ipynb` / `.py` / code / document file) and pick the primary display filename.
 */
export function classifySubmissionAttachments(attachments?: string[] | null): {
  cleanAttachments: string[];
  primaryFileName: string;
  hasCodeOrAnswerFile: boolean;
  isDatasetOnlyMistake: boolean;
  datasetFiles: string[];
  codeOrAnswerFiles: string[];
} {
  const cleanAttachments = Array.isArray(attachments)
    ? attachments.map((a) => String(a || "").trim()).filter(Boolean)
    : [];

  const datasetFiles: string[] = [];
  const codeOrAnswerFiles: string[] = [];

  for (const att of cleanAttachments) {
    const base = getPureBasename(att);
    const ext = getPureExtname(base).toLowerCase();
    if (DATA_ONLY_EXTENSIONS.has(ext)) {
      datasetFiles.push(base);
    } else if (ANSWER_OR_CODE_EXTENSIONS.has(ext) || ext.length > 0 || (ext === "" && base.length > 0)) {
      codeOrAnswerFiles.push(base);
    }
  }

  const hasCodeOrAnswerFile = codeOrAnswerFiles.length > 0;
  const isDatasetOnlyMistake = datasetFiles.length > 0 && !hasCodeOrAnswerFile;
  const primaryFileName =
    codeOrAnswerFiles[0] || datasetFiles[0] || "";

  return {
    cleanAttachments,
    primaryFileName,
    hasCodeOrAnswerFile,
    isDatasetOnlyMistake,
    datasetFiles,
    codeOrAnswerFiles,
  };
}
