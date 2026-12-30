import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { assertPathAllowed } from "../security/path-allowlist";
import {
  detectUnverifiedSyllabusPayloadLeak,
  doesClassCodeMatchCourseCodePure,
  isSyllabusContentPendingVerification,
  isTopicFromUnverifiedSyllabus,
  isUnverifiedSyllabusPlaceholderText,
  resolveCourseSyllabusForClass,
  type CourseSyllabusResolution,
  type CourseSyllabusResolutionStatus,
  type SyllabusContentStatus,
  type UnverifiedSyllabusLeakResult,
} from "../curriculum/course-progression";
import type { GradingCriterion, GradingRubric } from "../types";
export type {
  CourseSyllabusResolution,
  CourseSyllabusResolutionStatus,
  GradingCriterion,
  GradingRubric,
  SyllabusContentStatus,
  UnverifiedSyllabusLeakResult,
};
export {
  detectUnverifiedSyllabusPayloadLeak,
  isSyllabusContentPendingVerification,
  isTopicFromUnverifiedSyllabus,
  isUnverifiedSyllabusPlaceholderText,
  resolveCourseSyllabusForClass,
};

const DEFAULT_CONFIG_DIR = path.resolve(process.cwd(), "data", "config");

export class ConfigFileCorruptError extends Error {
  public readonly fileName: string;
  public readonly reason: "IO_ERROR" | "INVALID_JSON" | "INVALID_ROOT_TYPE";

  constructor(
    fileName: string,
    reason: "IO_ERROR" | "INVALID_JSON" | "INVALID_ROOT_TYPE",
    detail?: string
  ) {
    super(
      `[CONFIG_FILE_CORRUPT] Tệp cấu hình '${fileName}' bị hỏng hoặc không đọc được (${reason}${
        detail ? `: ${detail}` : ""
      }). Hệ thống đã dừng thao tác để bảo toàn nguyên vẹn tệp trên đĩa (không ghi đè rỗng). ` +
        `Vui lòng kiểm tra cú pháp JSON của tệp 'data/config/${fileName}' hoặc khôi phục từ bản sao lưu trước khi thử lại.`
    );
    this.name = "ConfigFileCorruptError";
    this.fileName = fileName;
    this.reason = reason;
  }
}

export function resolveConfigDir(): string {
  const customDir = process.env.MINDX_CONFIG_DIR?.trim();
  if (customDir) {
    return path.resolve(process.cwd(), customDir);
  }
  const customDataDir = process.env.MINDX_DATA_DIR?.trim();
  if (customDataDir) {
    return path.resolve(process.cwd(), customDataDir, "config");
  }
  return DEFAULT_CONFIG_DIR;
}

function resolveSafeConfigFilePath(fileName: string): string {
  const safeBaseName = path.basename(fileName);
  if (!safeBaseName || safeBaseName !== fileName || fileName.includes("..")) {
    throw new Error(`[Security Exception] Invalid config file name: '${fileName}'`);
  }
  const allowedDir = assertPathAllowed(resolveConfigDir());
  if (!fs.existsSync(allowedDir)) {
    fs.mkdirSync(allowedDir, { recursive: true });
  }
  return assertPathAllowed(path.join(allowedDir, safeBaseName));
}

function readJsonFile<T>(fileName: string, fallback: T): T {
  const filePath = resolveSafeConfigFilePath(fileName);
  const safeReadPath = assertPathAllowed(filePath);
  let raw: string;
  try {
    raw = fs.readFileSync(safeReadPath, "utf-8");
  } catch (err: unknown) {
    if (err instanceof Error && err.message.includes("[Security Exception]")) {
      throw err;
    }
    const errCode =
      err && typeof err === "object" && "code" in err && typeof (err as { code?: unknown }).code === "string"
        ? (err as { code: string }).code
        : "";
    if (errCode === "ENOENT") {
      // Distinguish genuinely missing file from a broken symlink occupying the path
      let entryExistsAsBrokenLink = false;
      try {
        fs.lstatSync(safeReadPath);
        entryExistsAsBrokenLink = true;
      } catch {
        entryExistsAsBrokenLink = false;
      }
      if (entryExistsAsBrokenLink) {
        throw new ConfigFileCorruptError(
          fileName,
          "IO_ERROR",
          "Liên kết tượng trưng (symlink) tới tệp cấu hình bị đứt"
        );
      }
      writeJsonFile(fileName, fallback);
      return fallback;
    }
    const detail = errCode || (err instanceof Error ? err.message : String(err));
    console.error(`[json-config] Error reading ${fileName}:`, err);
    throw new ConfigFileCorruptError(fileName, "IO_ERROR", detail);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err: unknown) {
    const detail = err instanceof Error ? err.message : String(err);
    console.error(`[json-config] Invalid JSON in ${fileName}:`, err);
    throw new ConfigFileCorruptError(fileName, "INVALID_JSON", detail);
  }

  if (Array.isArray(fallback)) {
    if (!Array.isArray(parsed)) {
      const gotType = parsed === null ? "null" : typeof parsed;
      console.error(`[json-config] Expected array root in ${fileName}, got ${gotType}.`);
      throw new ConfigFileCorruptError(
        fileName,
        "INVALID_ROOT_TYPE",
        `Cần mảng JSON ([...]) nhưng đọc được kiểu '${gotType}'`
      );
    }
  } else if (fallback !== null && typeof fallback === "object") {
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      const gotType = Array.isArray(parsed) ? "array" : parsed === null ? "null" : typeof parsed;
      console.error(`[json-config] Expected object root in ${fileName}, got ${gotType}.`);
      throw new ConfigFileCorruptError(
        fileName,
        "INVALID_ROOT_TYPE",
        `Cần đối tượng JSON ({...}) nhưng đọc được kiểu '${gotType}'`
      );
    }
  }

  return parsed as T;
}

function writeJsonFile<T>(fileName: string, data: T): void {
  const filePath = resolveSafeConfigFilePath(fileName);
  const tempSuffix = `${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString("hex")}`;
  const tempPath = assertPathAllowed(`${filePath}.${tempSuffix}.tmp`);
  try {
    fs.writeFileSync(tempPath, JSON.stringify(data, null, 2), "utf-8");
    fs.renameSync(tempPath, filePath);
  } catch (err) {
    try {
      if (fs.existsSync(tempPath)) {
        fs.unlinkSync(tempPath);
      }
    } catch {}
    throw err;
  }
}

// ==========================================
// 1. COURSES & SYLLABUS
// ==========================================

export interface CourseSessionBuildGuide {
  title: string;
  url: string;
}

export interface CourseSession {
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
  buildGuides?: CourseSessionBuildGuide[];
  parentDiscussionQuestions?: string[];
  studentBookPages?: string;
  contentStatus?: SyllabusContentStatus;
}

export interface CourseSyllabus {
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
  sessions: CourseSession[];
}

export function getCoursesSyllabus(): CourseSyllabus[] {
  return readJsonFile<CourseSyllabus[]>("courses_syllabus.json", []);
}

export function saveCoursesSyllabus(courses: CourseSyllabus[]): void {
  writeJsonFile("courses_syllabus.json", courses);
}

const CLASS_SYLLABUS_OVERRIDES_FILENAME = "class_syllabus_overrides.json";

/**
 * Loads manual per-class syllabus override map (`{ [CLASS_CODE]: COURSE_CODE }`) from
 * `class_syllabus_overrides.json` inside `resolveConfigDir()`.
 * - Returns `{}` with 0 disk writes when file genuinely does not exist (`ENOENT`, not broken symlink).
 * - Preserves `ConfigFileCorruptError` fail-closed behavior on broken symlink / IO / JSON / root-type errors.
 */
export function getClassSyllabusOverrides(): Record<string, string> {
  const filePath = resolveSafeConfigFilePath(CLASS_SYLLABUS_OVERRIDES_FILENAME);
  const safeReadPath = assertPathAllowed(filePath);
  let raw: string;
  try {
    raw = fs.readFileSync(safeReadPath, "utf-8");
  } catch (err: unknown) {
    if (err instanceof Error && err.message.includes("[Security Exception]")) {
      throw err;
    }
    const errCode =
      err && typeof err === "object" && "code" in err && typeof (err as { code?: unknown }).code === "string"
        ? (err as { code: string }).code
        : "";
    if (errCode === "ENOENT") {
      let entryExistsAsBrokenLink = false;
      try {
        fs.lstatSync(safeReadPath);
        entryExistsAsBrokenLink = true;
      } catch {
        entryExistsAsBrokenLink = false;
      }
      if (entryExistsAsBrokenLink) {
        throw new ConfigFileCorruptError(
          CLASS_SYLLABUS_OVERRIDES_FILENAME,
          "IO_ERROR",
          "Liên kết tượng trưng (symlink) tới tệp ánh xạ giáo trình theo lớp bị đứt"
        );
      }
      return {};
    }
    const detail = errCode || (err instanceof Error ? err.message : String(err));
    throw new ConfigFileCorruptError(CLASS_SYLLABUS_OVERRIDES_FILENAME, "IO_ERROR", detail);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err: unknown) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new ConfigFileCorruptError(CLASS_SYLLABUS_OVERRIDES_FILENAME, "INVALID_JSON", detail);
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    const gotType = Array.isArray(parsed) ? "array" : parsed === null ? "null" : typeof parsed;
    throw new ConfigFileCorruptError(
      CLASS_SYLLABUS_OVERRIDES_FILENAME,
      "INVALID_ROOT_TYPE",
      `Cần đối tượng JSON ({...}) nhưng đọc được kiểu '${gotType}'`
    );
  }

  const out: Record<string, string> = {};
  for (const [rawClass, rawCourse] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof rawCourse !== "string") {
      throw new ConfigFileCorruptError(
        CLASS_SYLLABUS_OVERRIDES_FILENAME,
        "INVALID_ROOT_TYPE",
        `Giá trị ánh xạ cho lớp '${rawClass}' phải là chuỗi mã khóa học.`
      );
    }
    const cls = String(rawClass || "").trim().toUpperCase();
    const crs = rawCourse.trim().toUpperCase();
    if (cls && crs) {
      out[cls] = crs;
    }
  }
  return out;
}

/**
 * Atomically persists per-class manual syllabus overrides to `class_syllabus_overrides.json`.
 */
export function saveClassSyllabusOverrides(overrides: Record<string, string>): void {
  const normalized: Record<string, string> = {};
  for (const [rawClass, rawCourse] of Object.entries(overrides || {})) {
    const cls = String(rawClass || "").trim().toUpperCase();
    const crs = String(rawCourse || "").trim().toUpperCase();
    if (cls && crs) {
      normalized[cls] = crs;
    }
  }
  writeJsonFile(CLASS_SYLLABUS_OVERRIDES_FILENAME, normalized);
}

export function doesClassCodeMatchCourseCode(
  classCode: string,
  courseCode: string
): boolean {
  return doesClassCodeMatchCourseCodePure(classCode, courseCode);
}

export interface ResolvedStudyMaterials {
  url: string;
  label: string;
  source: "session" | "course" | "none";
}

export function resolveSessionStudyMaterials(
  course?: Pick<CourseSyllabus, "studyMaterialsUrl" | "studyMaterialsLabel" | "sessions"> | null,
  sessionNumber?: number | null
): ResolvedStudyMaterials {
  if (!course) {
    return { url: "", label: "", source: "none" };
  }
  const num = Number(sessionNumber);
  const matchedSession =
    Number.isFinite(num) && num > 0 && Array.isArray(course.sessions)
      ? course.sessions.find((s) => Number(s?.sessionNumber) === num)
      : undefined;
  const sessionUrl =
    typeof matchedSession?.studyMaterialsUrl === "string"
      ? matchedSession.studyMaterialsUrl.trim()
      : "";
  const courseUrl =
    typeof course.studyMaterialsUrl === "string" ? course.studyMaterialsUrl.trim() : "";
  const sessionLabel =
    typeof matchedSession?.studyMaterialsLabel === "string"
      ? matchedSession.studyMaterialsLabel.trim()
      : "";
  const courseLabel =
    typeof course.studyMaterialsLabel === "string" ? course.studyMaterialsLabel.trim() : "";

  const url = sessionUrl || courseUrl || "";
  const label = sessionLabel || courseLabel || "";
  const source: "session" | "course" | "none" = sessionUrl
    ? "session"
    : courseUrl
    ? "course"
    : "none";
  return { url, label, source };
}

export function findLessonInSyllabus(
  classCode: string,
  sessionNumber: number
): CourseSession | undefined {
  const allCourses = getCoursesSyllabus();
  const overrides = getClassSyllabusOverrides();
  const resolution = resolveCourseSyllabusForClass(classCode, allCourses, overrides);
  const matched = resolution.course;
  if (!matched) return undefined;
  const sess = matched.sessions.find((s) => s.sessionNumber === sessionNumber);
  if (!sess) return undefined;
  if (isSyllabusContentPendingVerification(matched, sess)) {
    return undefined;
  }
  return sess;
}

// ==========================================
// 2. GRADING RUBRICS
// ==========================================

export function getGradingRubrics(): GradingRubric[] {
  return readJsonFile<GradingRubric[]>("grading_rubrics.json", []);
}

export function saveGradingRubrics(rubrics: GradingRubric[]): void {
  writeJsonFile("grading_rubrics.json", rubrics);
}

// ==========================================
// 3. QUICK TAGS
// ==========================================

export interface QuickTag {
  id: string;
  label: string;
  sentiment: "positive" | "constructive" | "neutral";
  role?: "excellent" | "good" | "positive" | "slow" | "distracted" | "improve" | string;
  hint: string;
  category?: string;
  categoryName?: string;
  track?: string;
}

export interface QuickTagCategory {
  category:
    | "regular_coding"
    | "regular_robotics"
    | "spck_session14_presentation"
    | "spck_session14_product"
    | "attitude"
    | "comprehension"
    | "execution"
    | "robotics"
    | "presentation"
    | string;
  categoryName: string;
  track?: "coding" | "robotics" | "session14" | string;
  tags: QuickTag[];
}

export function getQuickTags(): QuickTagCategory[] {
  return readJsonFile<QuickTagCategory[]>("quick_tags.json", []);
}

export function saveQuickTags(categories: QuickTagCategory[]): void {
  writeJsonFile("quick_tags.json", categories);
}

// ==========================================
// 4. ZALO BROADCAST TEMPLATES
// ==========================================

export interface ZaloTemplate {
  id: string;
  name: string;
  template: string;
}

export function getZaloTemplates(): ZaloTemplate[] {
  return readJsonFile<ZaloTemplate[]>("zalo_templates.json", []);
}

export function saveZaloTemplates(templates: ZaloTemplate[]): void {
  writeJsonFile("zalo_templates.json", templates);
}

// ==========================================
// 5. RUNNING CLASSES CACHE (FROM LMS)
// ==========================================

export interface RunningClassItem {
  classCode: string;
  lmsClassId?: string;
  courseName?: string;
  center?: string;
  status: string;
  startDate?: string;
  endDate?: string;
  updatedAt?: string;
}

const RUNNING_CLASSES_FILE = path.resolve(process.cwd(), "data", "running_classes.json");

export function resolveRunningClassesFilePath(): string {
  const customPath = process.env.MINDX_RUNNING_CLASSES_PATH?.trim();
  if (customPath) {
    return assertPathAllowed(path.resolve(process.cwd(), customPath));
  }
  const customDataDir = process.env.MINDX_DATA_DIR?.trim();
  if (customDataDir) {
    return assertPathAllowed(
      path.join(path.resolve(process.cwd(), customDataDir), "running_classes.json")
    );
  }
  const customDbPath = process.env.MINDX_DB_PATH?.trim();
  if (customDbPath) {
    const resolvedDb = path.resolve(process.cwd(), customDbPath);
    return assertPathAllowed(path.join(path.dirname(resolvedDb), "running_classes.json"));
  }
  return assertPathAllowed(RUNNING_CLASSES_FILE);
}

export function getRunningClasses(): RunningClassItem[] {
  try {
    const safePath = resolveRunningClassesFilePath();
    if (!fs.existsSync(safePath)) {
      return [];
    }
    const raw = fs.readFileSync(safePath, "utf-8");
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is RunningClassItem =>
        Boolean(item && typeof item === "object" && typeof item.classCode === "string" && item.classCode.trim())
    );
  } catch (err) {
    if (err instanceof Error && err.message.includes("[Security Exception]")) {
      throw err;
    }
    return [];
  }
}

export function saveRunningClasses(classes: RunningClassItem[]): void {
  const safePath = resolveRunningClassesFilePath();
  const targetDir = assertPathAllowed(path.dirname(safePath));
  if (!fs.existsSync(targetDir)) {
    fs.mkdirSync(targetDir, { recursive: true });
  }
  const tempPath = assertPathAllowed(`${safePath}.tmp`);
  fs.writeFileSync(tempPath, JSON.stringify(classes, null, 2), "utf-8");
  fs.renameSync(tempPath, safePath);
}

// ==========================================
// 6. LMS CLASS OBJECT ID CACHE (lms_class_ids.json)
// ==========================================

const LMS_CLASS_IDS_FILENAME = "lms_class_ids.json";

function isSafeLmsConfigClassCode(raw: unknown): boolean {
  const normalized = String(raw ?? "")
    .trim()
    .toUpperCase();
  return Boolean(normalized && /^[A-Z0-9][A-Z0-9_-]{1,63}$/.test(normalized));
}

function isSafeLmsConfigObjectId(raw: unknown): boolean {
  const normalized = String(raw ?? "").trim();
  if (!normalized) return false;
  const lower = normalized.toLowerCase();
  if (
    lower === "undefined" ||
    lower === "null" ||
    lower === "true" ||
    lower === "false" ||
    lower === "nan" ||
    lower === "infinity"
  ) {
    return false;
  }
  return /^[a-zA-Z0-9_-]{8,64}$/.test(normalized);
}

/**
 * Pure read-only loader for cached LMS class ObjectIds (`lms_class_ids.json`).
 * Returns `{}` without creating any directories or files when absent.
 */
export function getLmsClassIdsMap(): Record<string, string> {
  try {
    const allowedDir = assertPathAllowed(resolveConfigDir());
    const filePath = assertPathAllowed(path.join(allowedDir, LMS_CLASS_IDS_FILENAME));
    if (!fs.existsSync(filePath)) {
      return {};
    }
    const raw = fs.readFileSync(filePath, "utf-8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed)) {
      const code = String(k || "").trim().toUpperCase();
      const id = typeof v === "string" ? v.trim() : "";
      if (isSafeLmsConfigClassCode(code) && isSafeLmsConfigObjectId(id)) {
        out[code] = id;
      }
    }
    return out;
  } catch (err) {
    if (err instanceof Error && err.message.includes("[Security Exception]")) {
      throw err;
    }
    return {};
  }
}

/**
 * Atomically merges and persists discovered `{ [CLASS_CODE]: lmsClassId }` mappings
 * into `lms_class_ids.json` inside `resolveConfigDir()`.
 */
export function saveLmsClassIdMappingsBatch(entries: Record<string, string>): void {
  if (!entries || typeof entries !== "object") return;
  const cleanEntries: Record<string, string> = {};
  for (const [k, v] of Object.entries(entries)) {
    const code = String(k || "").trim().toUpperCase();
    const id = typeof v === "string" ? v.trim() : "";
    if (isSafeLmsConfigClassCode(code) && isSafeLmsConfigObjectId(id)) {
      cleanEntries[code] = id;
    }
  }
  if (Object.keys(cleanEntries).length === 0) return;

  const existing = getLmsClassIdsMap();
  let changed = false;
  const merged: Record<string, string> = { ...existing };
  for (const [code, id] of Object.entries(cleanEntries)) {
    if (merged[code] !== id) {
      merged[code] = id;
      changed = true;
    }
  }
  const allowedDir = assertPathAllowed(resolveConfigDir());
  const existingPath = assertPathAllowed(path.join(allowedDir, LMS_CLASS_IDS_FILENAME));
  if (!changed && fs.existsSync(existingPath)) {
    return;
  }
  writeJsonFile(LMS_CLASS_IDS_FILENAME, merged);
}

/**
 * Persists a single `{ classCode -> lmsClassId }` mapping atomically.
 */
export function saveLmsClassIdMapping(classCode: string, lmsClassId: string): void {
  saveLmsClassIdMappingsBatch({ [classCode]: lmsClassId });
}
