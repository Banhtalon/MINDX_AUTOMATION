/**
 * MINDX AUTOMATION BOT - AI DEMO SHEET PRE-GRADER & BGK Q&A GENERATOR (v3.5.1)
 * Uses gemini-3.5-flash-lite with strict PII anonymization (`STUDENT_01`, ...) and
 * read-only path allowlist validation to:
 *   1. Inspect each student's SPCK source code, UI files, Scratch/GameMaker assets, slides & screenshots.
 *   2. Pre-grade ONLY observable product/code criteria in Column D ("Tốt" | "Hoàn thành" | "Chưa đạt"),
 *      strictly keeping live-judge presentation/Q&A criteria (Group 3, BGK interaction) and missing
 *      Slide/Video items at the template default "Tốt" ("Giám khảo tự chấm trực tiếp").
 *   3. Generate concise Column G evidence notes and 2–3 practical, project-specific BGK Q&A questions.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import AdmZip from "adm-zip";
import { anonymizeSpckText, deAnonymizeSpckText } from "../ai/pii-anonymizer";
import { getDb, spckUploadRepo, studentRepo } from "../db/sqlite";
import { parseSubmissionFile } from "../file-parsers";
import {
  parseSharedStringsXml,
  parseWorksheetCells,
} from "../local-files/spck-demo-score-reader";
import { assertPathAllowed } from "../security/path-allowlist";
import { detectSpckCourseProfile } from "../spck/spck-quick-tags";
import {
  matchFoldersToStudents,
  normalizeVietnameseName,
  stripVietnameseDiacritics,
  type StudentCandidate,
} from "../utils/vietnamese-match";
import {
  callGeminiWithRetry,
  getGeminiModel,
  isTransientGeminiError,
  sleepAbortable,
  summarizeSafeGeminiErrorForLog,
  type GeminiRetryOptions,
} from "./client";
import {
  buildMultimodalImageParts,
  buildPreliminaryProjectSummary,
} from "./spck-comment";

export type DemoCriterionGradeValue = "Tốt" | "Hoàn thành" | "Chưa đạt";

export type DemoCriterionScorability =
  | "AI_PRODUCT_SCORABLE"
  | "CONDITIONAL_SLIDE"
  | "CONDITIONAL_VIDEO_OR_LINK"
  | "LIVE_JUDGE_ONLY";

export interface DemoRubricCriterionRow {
  rowNumber: number;
  categoryIndex: number;
  categoryLabel: string;
  content: string;
  maxPoints: number;
  defaultRating: DemoCriterionGradeValue;
  scorability: DemoCriterionScorability;
}

export interface DemoLoFormulaCell {
  ref: string;
  startRow: number;
  endRow: number;
}

export interface DemoTemplateRubricStructure {
  headerRow: number;
  totalScoreCellRef: string;
  summaryCellRef: string;
  nhanXetRow: number;
  categorySpans: Array<[number, number]>;
  criteriaRows: DemoRubricCriterionRow[];
  loFormulaCells: DemoLoFormulaCell[];
}

export interface StudentDemoAiCriterionAnnotation {
  rowNumber: number;
  rating: DemoCriterionGradeValue;
  isAiScored: boolean;
  columnGNote: string;
}

export interface StudentDemoAiPreScoreResult {
  studentId: string;
  skippedReason?: string;
  criteriaByRow: Record<number, StudentDemoAiCriterionAnnotation>;
  bgkQuestions: string[];
}

export interface DemoSheetAiSkipReasons {
  noEvidenceCount: number;
  parseErrorCount: number;
  aiErrorCount: number;
  ownershipDriftCount?: number;
}

export interface DemoSheetSkippedStudentDetail {
  studentId: string;
  fullName: string;
  tabName: string;
  reason: "NO_PROJECT_EVIDENCE" | "PARSE_ERROR" | "AI_ERROR" | "OWNERSHIP_DRIFT";
  /** Strictly non-secret, non-PII error summary from summarizeSafeGeminiErrorForLog or drift tag */
  errorSummary?: string;
}

export interface DemoSheetRetryOptions extends GeminiRetryOptions {
  interStudentDelayMs?: number;
  /** Enable automatic end-of-batch second pass for students who hit transient 503/429/network errors (default: true). */
  enableRecoveryPass?: boolean;
  /** Cooldown before starting Pass 2 recovery (default: 5000ms live; 0ms when _testAiScorerOverride is provided). */
  recoveryCooldownMs?: number;
  /** Max retries per student during Pass 2 recovery (default: min(2, pass1MaxRetries)). */
  recoveryMaxRetries?: number;
  /** Decoded image byte ceiling above which Pass 2 drops heavy images to text-only/light fallback (default: 1.5 MB). */
  heavyImageFallbackThresholdBytes?: number;
}

export const DEMO_SHEET_HEAVY_IMAGE_FALLBACK_BYTES = Math.round(1.5 * 1024 * 1024);

const TRIMMED_LMS_ARCHIVE_RE = /[\\/]spck_lms_trim_[^\\/]+\.zip$/i;
const SLIDE_ONLY_EXTS = new Set([".pptx", ".ppt", ".pdf"]);
const PROJECT_IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp"]);
const PROJECT_VIDEO_EXTS = new Set([".mp4", ".mov", ".webm", ".mkv", ".avi"]);

function isExistingNonSymlinkFileSafe(rawPath: string): boolean {
  try {
    const resolved = path.resolve(rawPath);
    const safePath = assertPathAllowed(resolved);
    if (!fs.existsSync(safePath)) return false;
    const lstat = fs.lstatSync(safePath);
    if (lstat.isSymbolicLink() || !lstat.isFile()) return false;
    return lstat.size > 0;
  } catch {
    return false;
  }
}

/**
 * Deduplicates candidate project files from local folder scan + DB attachments (case-insensitively on Windows)
 * and omits redundant `temp_submissions/spck_lms_trim_*.zip` archives whenever a real non-slide source/project
 * file (e.g., `.yyz`, `.yyp`, `.sb3`, `.py`, `.js`) already exists, preventing double-parsing & prompt bloat.
 * Keeps `spck_lms_trim_*.zip` intact when it is the sole surviving code source (e.g., folder only has slides).
 */
export function dedupeDemoCandidateFiles(
  folderFiles: string[],
  dbAttachments: string[],
  options?: { verifyDbAttachmentExists?: boolean }
): string[] {
  const verifyDbExists = options?.verifyDbAttachmentExists !== false;
  const seenKeys = new Set<string>();
  const uniqueEntries: Array<{ rawPath: string; fromFolder: boolean }> = [];

  const pushUnique = (raw: string, fromFolder: boolean) => {
    const trimmed = String(raw || "").trim();
    if (!trimmed) return;
    const resolved = path.resolve(trimmed);
    const dedupeKey = process.platform === "win32" ? resolved.toLowerCase() : resolved;
    if (seenKeys.has(dedupeKey)) return;
    seenKeys.add(dedupeKey);
    uniqueEntries.push({ rawPath: trimmed, fromFolder });
  };

  for (const p of folderFiles || []) pushUnique(p, true);
  for (const p of dbAttachments || []) pushUnique(p, false);

  const hasNonTrimmedCodeOrProjectFile = uniqueEntries.some(({ rawPath, fromFolder }) => {
    if (TRIMMED_LMS_ARCHIVE_RE.test(rawPath)) return false;
    const ext = path.extname(rawPath).toLowerCase();
    if (
      SLIDE_ONLY_EXTS.has(ext) ||
      PROJECT_VIDEO_EXTS.has(ext) ||
      PROJECT_IMAGE_EXTS.has(ext)
    ) {
      return false;
    }
    if (fromFolder) return true;
    return verifyDbExists ? isExistingNonSymlinkFileSafe(rawPath) : true;
  });

  if (!hasNonTrimmedCodeOrProjectFile) {
    return uniqueEntries.map((e) => e.rawPath);
  }

  return uniqueEntries
    .filter((e) => !TRIMMED_LMS_ARCHIVE_RE.test(e.rawPath))
    .map((e) => e.rawPath);
}

/**
 * Computes exact decoded byte size from a base64 image string in O(1) without allocating a Buffer.
 */
export function estimateImagePartDecodedBytes(base64Data: string): number {
  const trimmed = String(base64Data || "").trim();
  if (!trimmed) return 0;
  const padding = trimmed.endsWith("==") ? 2 : trimmed.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((trimmed.length * 3) / 4) - padding);
}

export function estimateImagePartsDecodedBytes(
  imageParts: Array<{ inlineData: { data: string; mimeType: string } }>
): number {
  let total = 0;
  for (const part of imageParts || []) {
    total += estimateImagePartDecodedBytes(part?.inlineData?.data || "");
  }
  return total;
}

/**
 * Selects multimodal image parts for Pass 2 recovery after a transient Pass 1 failure:
 * - If total decoded image size <= threshold (default 1.5 MB), preserves images unchanged.
 * - If > threshold and code/project/link text evidence exists, drops all images to run lightweight text-only scoring.
 * - If > threshold and NO code/link evidence exists (e.g. visual-only Robotics), keeps at most 1 light image (<= threshold),
 *   or drops to `parts: []` with `hasRemainingEvidence: false` if all images exceed the threshold (caller must skip Gemini).
 */
export function selectRecoveryImageParts(params: {
  imageParts: Array<{ inlineData: { data: string; mimeType: string } }>;
  hasCodeOrLinkEvidence: boolean;
  thresholdBytes?: number;
}): {
  parts: Array<{ inlineData: { data: string; mimeType: string } }>;
  droppedHeavyImages: boolean;
  originalBytes: number;
  hasRemainingEvidence: boolean;
} {
  const threshold =
    typeof params.thresholdBytes === "number" &&
    Number.isFinite(params.thresholdBytes) &&
    params.thresholdBytes >= 0
      ? params.thresholdBytes
      : DEMO_SHEET_HEAVY_IMAGE_FALLBACK_BYTES;
  const nonEmptyParts = (params.imageParts || []).filter(
    (part) => estimateImagePartDecodedBytes(part?.inlineData?.data || "") > 0
  );
  const originalBytes = estimateImagePartsDecodedBytes(nonEmptyParts);
  if (nonEmptyParts.length === 0 || originalBytes <= threshold) {
    return {
      parts: nonEmptyParts,
      droppedHeavyImages: false,
      originalBytes,
      hasRemainingEvidence: params.hasCodeOrLinkEvidence || originalBytes > 0,
    };
  }

  if (params.hasCodeOrLinkEvidence) {
    return {
      parts: [],
      droppedHeavyImages: true,
      originalBytes,
      hasRemainingEvidence: true,
    };
  }

  const lightCandidates = nonEmptyParts
    .map((part) => ({ part, bytes: estimateImagePartDecodedBytes(part.inlineData.data) }))
    .filter((item) => item.bytes > 0 && item.bytes <= threshold)
    .sort((a, b) => a.bytes - b.bytes);

  const selectedParts = lightCandidates.length > 0 ? [lightCandidates[0].part] : [];
  return {
    parts: selectedParts,
    droppedHeavyImages: true,
    originalBytes,
    hasRemainingEvidence: selectedParts.length > 0,
  };
}

export type DemoSheetAiScorerOverride = (input: {
  classId: string;
  anonymousToken: string;
  courseProfile: string;
  promptText: string;
  imagePartsCount: number;
  scorableCriteria: DemoRubricCriterionRow[];
}) => Promise<{
  criteria: Array<{
    rowNumber: number;
    rating: DemoCriterionGradeValue;
    evidenceNote: string;
  }>;
  bgkQuestions: string[];
}>;

const IGNORED_PROJECT_DIRS = new Set([
  "__pycache__",
  "node_modules",
  ".git",
  ".venv",
  "venv",
  "dist",
  "build",
  "_spck_prev_backup",
  "_spck_temp",
  "_synth_assets",
]);

const PROJECT_CODE_AND_DOC_EXTS = new Set([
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
  ".ipynb",
  ".sql",
  ".sb3",
  ".yyz",
  ".yyp",
  ".gml",
  ".yy",
  ".json",
  ".pptx",
  ".ppt",
  ".pdf",
]);

/**
 * Classifies whether a Demo rubric row can be pre-graded by AI from static code/assets,
 * requires slides/links to exist first, or must remain strictly for live Demo judges.
 */
export function classifyDemoCriterion(
  content: string,
  categoryIndex: number
): DemoCriterionScorability {
  if (categoryIndex === 2) {
    // Group 3: Kỹ năng giao tiếp & hợp tác -> 100% live judge assessment
    return "LIVE_JUDGE_ONLY";
  }

  const trimmed = String(content || "").trim();
  if (
    /thuyết\s*trình|trình\s*bày\s*(?:tự\s*tin|dự\s*án|rõ\s*ràng|mạch\s*lạc|trôi\s*chảy|tính\s*ứng\s*dụng)|trả\s*lời\s*(?:được\s*)?(?:các\s*)?(?:câu\s*hỏi|vấn\s*đề)|giám\s*khảo|BGK\s*(?:đặt\s*ra|nhận\s*xét|góp\s*ý)|nhận\s*(?:chia\s*sẻ\s*(?:và\s*)?)?góp\s*ý|tương\s*tác\s*với|lắng\s*nghe|tác\s*phong|ánh\s*mắt|giọng\s*nói|phản\s*biện|giao\s*tiếp\s*với|khán\s*giả\s*yêu\s*thích|phụ\s*huynh\s*bình\s*chọn|bình\s*chọn\s*của\s*khán\s*giả/i.test(
      trimmed
    )
  ) {
    return "LIVE_JUDGE_ONLY";
  }

  if (/bài\s*trình\s*chiếu|\bslide\b|powerpoint|\bcanva\b/i.test(trimmed)) {
    return "CONDITIONAL_SLIDE";
  }

  if (
    /video\s*demo|đường\s*dẫn\s*trải\s*nghiệm|deploy|github|xuất\s*bản/i.test(trimmed)
  ) {
    return "CONDITIONAL_VIDEO_OR_LINK";
  }

  return "AI_PRODUCT_SCORABLE";
}

/**
 * Parses category merges, header/summary cells, criteria rows, and bottom "Nhận xét" row
 * from any MindX Demo `.xlsx` template buffer.
 */
export function extractDemoTemplateRubricStructure(
  templateBuffer: Buffer
): DemoTemplateRubricStructure {
  const zip = new AdmZip(templateBuffer);
  const sheetEntry =
    zip.getEntry("xl/worksheets/sheet1.xml") ||
    zip.getEntries().find((e) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(e.entryName));
  if (!sheetEntry) {
    throw new Error("Tệp mẫu bảng chấm điểm Demo không chứa worksheet hợp lệ.");
  }

  const sheetXml = sheetEntry.getData().toString("utf8");
  const ssEntry = zip.getEntry("xl/sharedStrings.xml");
  const sharedStrings = ssEntry ? parseSharedStringsXml(ssEntry.getData().toString("utf8")) : [];
  const cells = parseWorksheetCells(sheetXml, sharedStrings);

  // Extract the 5 category spans from `<mergeCell ref="A...:A..."/>` starting at row >= 8
  const categorySpans: Array<[number, number]> = [];
  const mergeRegex = /<mergeCell\b[^>]*?\bref="A(\d+):A(\d+)"/gi;
  let m: RegExpExecArray | null;
  while ((m = mergeRegex.exec(sheetXml)) !== null) {
    const startRow = parseInt(m[1], 10);
    const endRow = parseInt(m[2], 10);
    if (Number.isFinite(startRow) && Number.isFinite(endRow) && startRow >= 8 && endRow >= startRow) {
      categorySpans.push([startRow, endRow]);
    }
  }
  categorySpans.sort((a, b) => a[0] - b[0]);

  let headerRow = 6;
  for (const r of [6, 7]) {
    const aText = String(cells.get(`A${r}`)?.stringValue || "");
    if (/tiêu\s*chí/i.test(aText)) {
      headerRow = r;
      break;
    }
  }

  let totalScoreCellRef = "F8";
  for (const ref of ["F8", "F9"]) {
    const f = cells.get(ref)?.formula || "";
    if (/SUM\(/i.test(f)) {
      totalScoreCellRef = ref;
      break;
    }
  }

  let summaryCellRef = "B5";
  for (const ref of ["B5", "B6"]) {
    const f = cells.get(ref)?.formula || "";
    if (/\/\s*5/.test(f) || /ROUND\(/i.test(f)) {
      summaryCellRef = ref;
      break;
    }
  }

  const criteriaRows: DemoRubricCriterionRow[] = [];
  const spansToScan =
    categorySpans.length >= 5
      ? categorySpans.slice(0, 5)
      : ([
          [8, 13],
          [14, 17],
          [18, 19],
          [20, 22],
          [23, 27],
        ] as Array<[number, number]>);

  spansToScan.forEach(([startRow, endRow], catIdx) => {
    const catLabel = String(cells.get(`A${startRow}`)?.stringValue || `Nhóm ${catIdx + 1}`)
      .replace(/\s+/g, " ")
      .trim();
    for (let r = startRow; r <= endRow; r++) {
      const content = String(cells.get(`B${r}`)?.stringValue || "").trim();
      const maxPts = cells.get(`C${r}`)?.numericValue;
      if (!content || maxPts === null || maxPts === undefined || !Number.isFinite(maxPts) || maxPts <= 0) {
        continue;
      }
      if (/^(?:Nhận\s*xét|BGK\s*\d*|Tổng\s*Điểm)$/i.test(content)) continue;

      const dRaw = String(cells.get(`D${r}`)?.stringValue || "").trim();
      const defaultRating: DemoCriterionGradeValue =
        dRaw === "Hoàn thành" || dRaw === "Chưa đạt" ? dRaw : "Tốt";

      criteriaRows.push({
        rowNumber: r,
        categoryIndex: catIdx,
        categoryLabel: catLabel,
        content,
        maxPoints: maxPts,
        defaultRating,
        scorability: classifyDemoCriterion(content, catIdx),
      });
    }
  });

  const maxCritRow =
    criteriaRows.length > 0
      ? criteriaRows.reduce((mx, row) => Math.max(mx, row.rowNumber), 0)
      : 27;
  let nhanXetRow = maxCritRow + 1;
  for (let r = maxCritRow + 1; r <= maxCritRow + 5; r++) {
    const aText = String(cells.get(`A${r}`)?.stringValue || "").trim();
    const bText = String(cells.get(`B${r}`)?.stringValue || "").trim();
    if (/nhận\s*xét/i.test(aText) || /nhận\s*xét/i.test(bText)) {
      nhanXetRow = r;
      break;
    }
  }

  const loFormulaCells: DemoLoFormulaCell[] = [];
  for (let r = Math.max(27, maxCritRow + 1); r <= 42; r++) {
    for (const colLetter of ["B", "A"]) {
      const ref = `${colLetter}${r}`;
      const f = cells.get(ref)?.formula || "";
      const sumMatch = f.match(/SUM\(\s*E(\d+)\s*:\s*E(\d+)\s*\)/i);
      if (sumMatch) {
        loFormulaCells.push({
          ref,
          startRow: parseInt(sumMatch[1], 10),
          endRow: parseInt(sumMatch[2], 10),
        });
      }
    }
  }

  return {
    headerRow,
    totalScoreCellRef,
    summaryCellRef,
    nhanXetRow,
    categorySpans: spansToScan,
    criteriaRows,
    loFormulaCells,
  };
}

function walkStudentFilesSafe(
  rootDir: string,
  maxDepth = 3,
  excludedDirKeys?: Set<string>
): {
  codeAndDocFiles: string[];
  imageFiles: string[];
  videoFiles: string[];
} {
  const safeRoot = assertPathAllowed(path.resolve(rootDir));
  const codeAndDocFiles: string[] = [];
  const imageFiles: string[] = [];
  const videoFiles: string[] = [];

  let realSafeRoot: string;
  try {
    const rootLstat = fs.lstatSync(safeRoot);
    if (rootLstat.isSymbolicLink() || !rootLstat.isDirectory()) {
      return { codeAndDocFiles, imageFiles, videoFiles };
    }
    realSafeRoot = fs.realpathSync(safeRoot);
  } catch {
    return { codeAndDocFiles, imageFiles, videoFiles };
  }

  const rootDirKey = process.platform === "win32" ? realSafeRoot.toLowerCase() : realSafeRoot;
  if (excludedDirKeys?.has(rootDirKey)) {
    return { codeAndDocFiles, imageFiles, videoFiles };
  }

  const visit = (dir: string, depth: number) => {
    if (depth > maxDepth) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name, "en"));

    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      if (entry.isSymbolicLink()) continue;
      const fullPath = path.join(dir, entry.name);
      let lstat: fs.Stats;
      let realChild: string;
      try {
        assertPathAllowed(fullPath);
        lstat = fs.lstatSync(fullPath);
        if (lstat.isSymbolicLink()) continue;
        realChild = fs.realpathSync(fullPath);
        const rel = path.relative(realSafeRoot, realChild);
        if (rel.startsWith("..") || path.isAbsolute(rel)) continue;
      } catch {
        continue;
      }
      if (lstat.isDirectory()) {
        if (IGNORED_PROJECT_DIRS.has(entry.name.toLowerCase())) continue;
        const childDirKey = process.platform === "win32" ? realChild.toLowerCase() : realChild;
        if (excludedDirKeys?.has(childDirKey)) continue;
        visit(fullPath, depth + 1);
      } else if (lstat.isFile()) {
        // Never treat 0-byte video/image/code files (e.g. 0-byte empty.mp4) as usable evidence
        if (lstat.size <= 0) continue;
        const ext = path.extname(entry.name).toLowerCase();
        if (PROJECT_CODE_AND_DOC_EXTS.has(ext)) {
          codeAndDocFiles.push(fullPath);
        } else if (
          PROJECT_IMAGE_EXTS.has(ext) &&
          !/default-spck-thumbnail\.png$/i.test(entry.name)
        ) {
          imageFiles.push(fullPath);
        } else if (PROJECT_VIDEO_EXTS.has(ext)) {
          videoFiles.push(fullPath);
        }
      }
    }
  };

  visit(safeRoot, 0);
  return { codeAndDocFiles, imageFiles, videoFiles };
}

export interface DemoSessionFolderBinding {
  studentId: string;
  sessionNumber?: number;
  localFolderPath?: string | null;
  isConfirmedByTeacher?: number | boolean | null;
}

export interface ClassDemoStudentFolderMapParams {
  studentTabs: Array<{ studentId: string; fullName: string }>;
  allClassStudents?: Array<{ studentId: string; fullName: string; isActive?: number }>;
  dbRecords?: Array<{
    studentId: string;
    localFolderPath?: string | null;
    isConfirmedByTeacher?: number | boolean | null;
  }>;
  sessionFolderBindings?: DemoSessionFolderBinding[];
  dbByStudentId?: Map<
    string,
    {
      studentId?: string;
      localFolderPath?: string | null;
      isConfirmedByTeacher?: number | boolean | null;
    }
  >;
  localClassFolderPath?: string;
}

function resolveValidatedLocalDirectory(
  rawPath?: string | null
): { safePath: string; key: string } | null {
  const trimmed = String(rawPath || "").trim();
  if (!trimmed) return null;
  try {
    const resolved = path.resolve(trimmed);
    const safePath = assertPathAllowed(resolved);
    if (!fs.existsSync(safePath)) return null;
    const lstat = fs.lstatSync(safePath);
    if (lstat.isSymbolicLink() || !lstat.isDirectory()) return null;
    const realPath = fs.realpathSync(safePath);
    assertPathAllowed(realPath);
    const key = process.platform === "win32" ? realPath.toLowerCase() : realPath;
    return { safePath, key };
  } catch {
    return null;
  }
}

/**
 * Collects normalized directory keys claimed by >= 2 distinct students across teacher-confirmed
 * `spck_uploads` rows and `spck_session_submissions` rows (`isConfirmedByTeacher === 1`).
 * Such contested directories MUST NEVER be assigned or leak stale attachments/screenshots/links into any student,
 * while a single student holding different folders across sessions remains valid and uncontested.
 */
export function collectContestedConfirmedDbFolderKeys(
  dbRecords?: Array<{
    studentId: string;
    localFolderPath?: string | null;
    isConfirmedByTeacher?: number | boolean | null;
  }>,
  sessionFolderBindings?: DemoSessionFolderBinding[]
): Set<string> {
  const uniqueByStudent = new Map<
    string,
    { localFolderPath?: string | null; isConfirmedByTeacher?: number | boolean | null }
  >();
  for (const rec of dbRecords || []) {
    if (rec?.studentId) {
      uniqueByStudent.set(rec.studentId, rec);
    }
  }
  const claimantsByKey = new Map<string, Set<string>>();
  const recordClaimant = (studentId: string, key: string) => {
    let set = claimantsByKey.get(key);
    if (!set) {
      set = new Set<string>();
      claimantsByKey.set(key, set);
    }
    set.add(studentId);
  };
  for (const [studentId, rec] of uniqueByStudent.entries()) {
    if (Number(rec.isConfirmedByTeacher) !== 1) continue;
    const validated = resolveValidatedLocalDirectory(rec.localFolderPath);
    if (!validated) continue;
    recordClaimant(studentId, validated.key);
  }
  for (const sessRec of sessionFolderBindings || []) {
    if (!sessRec?.studentId || Number(sessRec.isConfirmedByTeacher) !== 1) continue;
    const validated = resolveValidatedLocalDirectory(sessRec.localFolderPath);
    if (!validated) continue;
    recordClaimant(sessRec.studentId, validated.key);
  }
  const contested = new Set<string>();
  for (const [key, claimants] of claimantsByKey.entries()) {
    if (claimants.size >= 2) {
      contested.add(key);
    }
  }
  return contested;
}

export function isFileInsideAnyDirectoryKey(rawFilePath: string, dirKeys: Set<string>): boolean {
  if (!rawFilePath || dirKeys.size === 0) return false;
  const trimmed = String(rawFilePath || "").trim();
  if (!trimmed) return false;
  const candidatePaths = new Set<string>();
  try {
    const resolved = path.resolve(trimmed);
    candidatePaths.add(resolved);
    if (fs.existsSync(resolved)) {
      candidatePaths.add(fs.realpathSync(resolved));
    }
  } catch {
    try {
      candidatePaths.add(path.resolve(trimmed));
    } catch {
      return false;
    }
  }
  for (const candidate of candidatePaths) {
    const normCandidate = process.platform === "win32" ? candidate.toLowerCase() : candidate;
    for (const dirKey of dirKeys) {
      if (
        normCandidate === dirKey ||
        normCandidate.startsWith(dirKey + path.sep) ||
        normCandidate.startsWith(dirKey + "/") ||
        normCandidate.startsWith(dirKey + "\\")
      ) {
        return true;
      }
    }
  }
  return false;
}

export function collectClassSubdirectoryKeys(localClassFolderPath?: string | null): Set<string> {
  const keys = new Set<string>();
  const validatedClassRoot = resolveValidatedLocalDirectory(localClassFolderPath);
  if (!validatedClassRoot) return keys;
  try {
    const realClassRoot = fs.realpathSync(validatedClassRoot.safePath);
    const entries = fs.readdirSync(validatedClassRoot.safePath, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name.startsWith(".") || entry.name.startsWith("_")) continue;
      if (entry.isSymbolicLink()) continue;
      const validatedChild = resolveValidatedLocalDirectory(
        path.join(validatedClassRoot.safePath, entry.name)
      );
      if (!validatedChild) continue;
      const realChild = fs.realpathSync(validatedChild.safePath);
      const rel = path.relative(realClassRoot, realChild);
      if (rel.startsWith("..") || path.isAbsolute(rel)) continue;
      keys.add(validatedChild.key);
    }
  } catch {
    // Ignore unreadable class directory
  }
  return keys;
}

function isDirKeyStrictAncestorOf(ancestorKey: string, descendantKey: string): boolean {
  if (!ancestorKey || !descendantKey || ancestorKey === descendantKey) return false;
  return (
    descendantKey.startsWith(ancestorKey + path.sep) ||
    descendantKey.startsWith(ancestorKey + "/") ||
    descendantKey.startsWith(ancestorKey + "\\")
  );
}

/**
 * Computes the directory keys to exclude when walking inside `validatedAssignedDir` or checking
 * files already inside `validatedAssignedDir`: excludes any forbidden sibling/child/contested key
 * while NOT falsely excluding a broader ancestor directory (e.g., parent folder `outer/` owned by P
 * must NEVER block Q's own files inside nested child folder `outer/inner/`).
 */
export function buildNonAncestorForbiddenDirKeys(
  assignedKey: string | null,
  forbiddenDirKeys: Set<string>
): Set<string> {
  if (!assignedKey || forbiddenDirKeys.size === 0) {
    return new Set<string>(forbiddenDirKeys);
  }
  const filtered = new Set<string>();
  for (const dirKey of forbiddenDirKeys) {
    if (!isDirKeyStrictAncestorOf(dirKey, assignedKey)) {
      filtered.add(dirKey);
    }
  }
  return filtered;
}

/**
 * Defense-in-depth file-ownership guard for Demo AI pre-scoring:
 *   - NEVER allows any DB attachment/screenshot/thumbnail inside a more-specific forbidden directory
 *     (e.g., nested child folder `outer/inner/` owned by Q when evaluating parent folder `outer/` owned by P),
 *     a contested folder, or any external/ancestor/other-student folder.
 *   - Symmetrically allows Q's own files inside `outer/inner/` even when P owns ancestor `outer/`,
 *     while rejecting `outer/parent.py` for Q and rejecting `outer/inner/child.py` for P.
 */
export function isDemoDbFileAllowedForStudent(params: {
  filePath: string;
  validatedAssignedDir: { safePath: string; key: string } | null;
  forbiddenDirKeys: Set<string>;
}): boolean {
  const trimmed = String(params.filePath || "").trim();
  if (!trimmed) return false;
  const assignedKey = params.validatedAssignedDir?.key || null;

  if (assignedKey) {
    const insideAssigned = isFileInsideAnyDirectoryKey(trimmed, new Set([assignedKey]));
    if (insideAssigned) {
      const nonAncestorForbidden = buildNonAncestorForbiddenDirKeys(
        assignedKey,
        params.forbiddenDirKeys
      );
      return !isFileInsideAnyDirectoryKey(trimmed, nonAncestorForbidden);
    }
    if (isFileInsideAnyDirectoryKey(trimmed, params.forbiddenDirKeys)) {
      return false;
    }
    return TRIMMED_LMS_ARCHIVE_RE.test(trimmed);
  }

  if (isFileInsideAnyDirectoryKey(trimmed, params.forbiddenDirKeys)) {
    return false;
  }
  return true;
}

export interface TrustedDemoStudentDbContext<TRec> {
  trustedDbRec: TRec | undefined;
  isContestedDbFolder: boolean;
  isMismatchedDbFolder: boolean;
}

/**
 * Resolves whether a student's SQLite SPCK record may contribute attachments, screenshots, thumbnail,
 * links, or title to Demo AI pre-scoring:
 *   - If `dbRec.localFolderPath` is non-empty, `dbRec` is ONLY trusted when:
 *       1) `validatedDbDir` exists & is NOT in `contestedFolderKeys`, AND
 *       2) `validatedAssignedDir` exists AND `validatedDbDir.key === validatedAssignedDir.key`.
 *     This blocks BOTH unconfirmed DB guesses AND confirmed-but-contested DB rows even when Pass 2
 *     later finds a fresh personal folder on disk for one of the students.
 */
export function resolveTrustedDemoStudentDbContext<
  TRec extends {
    localFolderPath?: string | null;
    isConfirmedByTeacher?: number | boolean | null;
  }
>(params: {
  dbRec?: TRec;
  assignedFolderPath: string | null;
  contestedFolderKeys: Set<string>;
}): TrustedDemoStudentDbContext<TRec> {
  const { dbRec, assignedFolderPath, contestedFolderKeys } = params;
  if (!dbRec) {
    return {
      trustedDbRec: undefined,
      isContestedDbFolder: false,
      isMismatchedDbFolder: false,
    };
  }
  const rawDbFolder = String(dbRec.localFolderPath || "").trim();
  if (!rawDbFolder) {
    return {
      trustedDbRec: dbRec,
      isContestedDbFolder: false,
      isMismatchedDbFolder: false,
    };
  }
  const validatedDbDir = resolveValidatedLocalDirectory(rawDbFolder);
  const validatedAssignedDir = assignedFolderPath
    ? resolveValidatedLocalDirectory(assignedFolderPath)
    : null;
  const isContestedDbFolder = Boolean(validatedDbDir && contestedFolderKeys.has(validatedDbDir.key));
  const isMismatchedDbFolder =
    !validatedDbDir || !validatedAssignedDir || validatedDbDir.key !== validatedAssignedDir.key;
  if (isContestedDbFolder || isMismatchedDbFolder) {
    return {
      trustedDbRec: undefined,
      isContestedDbFolder,
      isMismatchedDbFolder,
    };
  }
  return {
    trustedDbRec: dbRec,
    isContestedDbFolder: false,
    isMismatchedDbFolder: false,
  };
}

/**
 * Builds a strictly 1-to-1 injective mapping from `studentId` -> local SPCK folder path (or `null`)
 * for the whole class before AI pre-scoring:
 *   - Pass 1: Accepts ONLY teacher-confirmed DB bindings (`isConfirmedByTeacher === 1` with an existing
 *     non-symlink directory inside Path Allowlist). If >= 2 DB rows anomalously claim the exact same
 *     normalized folder path, fails closed (neither student receives it, and the folder stays claimed).
 *   - Pass 2: Runs `matchFoldersToStudents` on unclaimed non-symlink subdirectories of `localClassFolderPath`
 *     against the FULL class student roster and assigns ONLY strict `autoConfirmed === true &&
 *     requiresManualConfirmation === false` matches with zero duplicates, collisions, or ties.
 *     NEVER auto-matches any fuzzy 85-95% candidate (`requiresManualConfirmation === true`).
 */
export function buildClassDemoStudentFolderMap(
  params: ClassDemoStudentFolderMapParams
): Map<string, string | null> {
  const folderByStudentId = new Map<string, string | null>();
  for (const stu of params.studentTabs || []) {
    if (stu?.studentId) {
      folderByStudentId.set(stu.studentId, null);
    }
  }

  // Deduplicate DB records by studentId
  const unifiedDbRecords = new Map<
    string,
    {
      studentId: string;
      localFolderPath?: string | null;
      isConfirmedByTeacher?: number | boolean | null;
    }
  >();
  for (const rec of params.dbRecords || []) {
    if (rec?.studentId) {
      unifiedDbRecords.set(rec.studentId, rec);
    }
  }
  if (params.dbByStudentId) {
    for (const [stuId, rec] of params.dbByStudentId.entries()) {
      const effectiveId = rec?.studentId || stuId;
      if (effectiveId && !unifiedDbRecords.has(effectiveId)) {
        unifiedDbRecords.set(effectiveId, {
          studentId: effectiveId,
          localFolderPath: rec?.localFolderPath,
          isConfirmedByTeacher: rec?.isConfirmedByTeacher,
        });
      }
    }
  }

  // Pass 1: Collect strictly teacher-confirmed DB folders and detect anomalous shared claims
  // across BOTH `spck_uploads` and per-session `spck_session_submissions` bindings.
  const dbClaimsByKey = new Map<string, Array<{ studentId: string; safePath: string }>>();
  const allConfirmedClaimantsByKey = new Map<string, Set<string>>();
  const addConfirmedClaimant = (folderKey: string, studentId: string) => {
    let set = allConfirmedClaimantsByKey.get(folderKey);
    if (!set) {
      set = new Set<string>();
      allConfirmedClaimantsByKey.set(folderKey, set);
    }
    set.add(studentId);
  };
  for (const [studentId, rec] of unifiedDbRecords.entries()) {
    if (Number(rec.isConfirmedByTeacher) !== 1) continue;
    const validated = resolveValidatedLocalDirectory(rec.localFolderPath);
    if (!validated) continue;
    const list = dbClaimsByKey.get(validated.key) || [];
    list.push({ studentId, safePath: validated.safePath });
    dbClaimsByKey.set(validated.key, list);
    addConfirmedClaimant(validated.key, studentId);
  }

  const claimedFolderKeys = new Set<string>();
  for (const sessRec of params.sessionFolderBindings || []) {
    if (!sessRec?.studentId || Number(sessRec.isConfirmedByTeacher) !== 1) continue;
    const validated = resolveValidatedLocalDirectory(sessRec.localFolderPath);
    if (!validated) continue;
    claimedFolderKeys.add(validated.key);
    addConfirmedClaimant(validated.key, sessRec.studentId);
  }

  const dbConfirmedStudentIds = new Set<string>();
  for (const [folderKey, claimants] of dbClaimsByKey.entries()) {
    // Always mark folderKey claimed so Pass 2 never hands out a DB-claimed or contested folder
    claimedFolderKeys.add(folderKey);
    const allClaimants = allConfirmedClaimantsByKey.get(folderKey);
    const isContestedAcrossSessions = Boolean(allClaimants && allClaimants.size >= 2);
    if (!isContestedAcrossSessions && claimants.length === 1) {
      const { studentId, safePath } = claimants[0];
      dbConfirmedStudentIds.add(studentId);
      if (folderByStudentId.has(studentId)) {
        folderByStudentId.set(studentId, safePath);
      }
    }
    // If claimants.length >= 2 or contested across sessions: fail-closed (do not share)
  }

  // Defense-in-depth: if a student had no confirmed folder in `spck_uploads` (e.g. empty/unconfirmed),
  // fall back to their teacher-confirmed, uncontested Session 14 folder binding when present.
  for (const sessRec of params.sessionFolderBindings || []) {
    if (
      !sessRec?.studentId ||
      Number(sessRec.sessionNumber) !== 14 ||
      Number(sessRec.isConfirmedByTeacher) !== 1 ||
      dbConfirmedStudentIds.has(sessRec.studentId)
    ) {
      continue;
    }
    const validated = resolveValidatedLocalDirectory(sessRec.localFolderPath);
    if (!validated) continue;
    const allClaimants = allConfirmedClaimantsByKey.get(validated.key);
    if (!allClaimants || allClaimants.size !== 1 || !allClaimants.has(sessRec.studentId)) {
      continue;
    }
    dbConfirmedStudentIds.add(sessRec.studentId);
    if (folderByStudentId.has(sessRec.studentId)) {
      folderByStudentId.set(sessRec.studentId, validated.safePath);
    }
  }

  // Pass 2: Unclaimed non-symlink subdirectories of localClassFolderPath -> strict 100% autoConfirmed only
  const validatedClassRoot = resolveValidatedLocalDirectory(params.localClassFolderPath);
  if (!validatedClassRoot) {
    return folderByStudentId;
  }

  let realClassRoot: string;
  let entries: fs.Dirent[];
  try {
    realClassRoot = fs.realpathSync(validatedClassRoot.safePath);
    entries = fs.readdirSync(validatedClassRoot.safePath, { withFileTypes: true });
  } catch {
    return folderByStudentId;
  }

  entries.sort((a, b) => a.name.localeCompare(b.name, "en"));

  const unclaimedSubfolders: Array<{ folderName: string; folderPath: string; folderKey: string }> =
    [];
  for (const entry of entries) {
    if (entry.name.startsWith(".") || entry.name.startsWith("_")) continue;
    if (entry.isSymbolicLink()) continue;
    const childFullPath = path.join(validatedClassRoot.safePath, entry.name);
    const validatedChild = resolveValidatedLocalDirectory(childFullPath);
    if (!validatedChild) continue;
    try {
      const realChild = fs.realpathSync(validatedChild.safePath);
      const rel = path.relative(realClassRoot, realChild);
      if (rel.startsWith("..") || path.isAbsolute(rel)) continue;
    } catch {
      continue;
    }
    if (claimedFolderKeys.has(validatedChild.key)) continue;
    unclaimedSubfolders.push({
      folderName: entry.name,
      folderPath: validatedChild.safePath,
      folderKey: validatedChild.key,
    });
  }

  if (unclaimedSubfolders.length === 0) {
    return folderByStudentId;
  }

  // Build FULL class student roster so duplicate-name / near-name collision guards always fire
  const classStudentById = new Map<string, StudentCandidate>();
  for (const stu of params.allClassStudents || []) {
    if (stu?.studentId && stu.fullName) {
      classStudentById.set(stu.studentId, {
        studentId: stu.studentId,
        fullName: stu.fullName,
        isActive: stu.isActive,
      });
    }
  }
  for (const stu of params.studentTabs || []) {
    if (stu?.studentId && stu.fullName && !classStudentById.has(stu.studentId)) {
      classStudentById.set(stu.studentId, {
        studentId: stu.studentId,
        fullName: stu.fullName,
      });
    }
  }

  const allClassStudents = Array.from(classStudentById.values());
  if (allClassStudents.length === 0) {
    return folderByStudentId;
  }

  const keyByFolderPath = new Map(unclaimedSubfolders.map((f) => [f.folderPath, f.folderKey]));
  const matches = matchFoldersToStudents(
    unclaimedSubfolders.map((f) => ({ folderName: f.folderName, folderPath: f.folderPath })),
    allClassStudents
  );

  const assignedStudentIds = new Set<string>(dbConfirmedStudentIds);
  for (const match of matches) {
    if (
      match.autoConfirmed !== true ||
      match.requiresManualConfirmation !== false ||
      match.hasDuplicateNameInClass ||
      match.hasFolderCollision ||
      match.hasTiedCandidates ||
      !match.suggestedStudentId
    ) {
      continue;
    }
    if (assignedStudentIds.has(match.suggestedStudentId)) {
      continue;
    }
    const folderKey = keyByFolderPath.get(match.folderPath);
    if (!folderKey || claimedFolderKeys.has(folderKey)) {
      continue;
    }
    claimedFolderKeys.add(folderKey);
    assignedStudentIds.add(match.suggestedStudentId);
    if (folderByStudentId.has(match.suggestedStudentId)) {
      folderByStudentId.set(match.suggestedStudentId, match.folderPath);
    }
  }

  return folderByStudentId;
}

function scrubContiguousNameSlugs(
  rawText: string,
  fullName: string,
  anonymousToken: string,
  peerNames: string[] = []
): string {
  if (!rawText) return "";
  let output = String(rawText).normalize("NFC");

  const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const cleanTarget = String(fullName || "")
    .normalize("NFC")
    .trim()
    .toLowerCase();

  const entries: Array<{ name: string; token: string }> = [];
  if (cleanTarget) {
    entries.push({ name: fullName, token: anonymousToken });
  }
  const seenPeers = new Set<string>();
  for (const peer of peerNames) {
    const cleanPeer = String(peer || "")
      .normalize("NFC")
      .trim();
    if (!cleanPeer || cleanPeer.toLowerCase() === cleanTarget) continue;
    if (seenPeers.has(cleanPeer.toLowerCase())) continue;
    seenPeers.add(cleanPeer.toLowerCase());
    entries.push({ name: cleanPeer, token: "STUDENT_PEER" });
  }

  const replacements: Array<{ pattern: string; token: string; allowSubstring: boolean }> = [];
  const seenPatterns = new Set<string>();

  const addPhraseVariants = (words: string[], token: string, allowConcatSubstr: boolean) => {
    if (words.length < 2) return;
    for (const sep of ["-", "_", ".", "+", " ", ""]) {
      const joined = words.join(sep).trim();
      if (joined.length < 4) continue;
      const key = `${token}::${joined.toLowerCase()}`;
      if (seenPatterns.has(key)) continue;
      seenPatterns.add(key);
      const allowSubstring =
        sep === "" ? joined.length >= (allowConcatSubstr ? 5 : 6) : joined.length >= 6;
      replacements.push({ pattern: joined, token, allowSubstring });
    }
  };

  for (const entry of entries) {
    const nfcWords = entry.name
      .normalize("NFC")
      .trim()
      .split(/\s+/)
      .filter(Boolean);
    const asciiWords = stripVietnameseDiacritics(entry.name)
      .trim()
      .split(/\s+/)
      .filter(Boolean);

    for (const words of [nfcWords, asciiWords]) {
      if (words.length >= 2) {
        addPhraseVariants(words, entry.token, true);
        addPhraseVariants(words.slice(-2), entry.token, false);
        addPhraseVariants(words.slice(0, 2), entry.token, false);
        if (words.length >= 3) {
          addPhraseVariants([words[0], words[words.length - 1]], entry.token, false);
        }
      }
    }
  }

  replacements.sort((a, b) => b.pattern.length - a.pattern.length);
  for (const item of replacements) {
    const re = item.allowSubstring
      ? new RegExp(escapeRe(item.pattern), "giu")
      : new RegExp(`(?<![\\p{L}\\p{N}])${escapeRe(item.pattern)}(?![\\p{L}\\p{N}])`, "giu");
    output = output.replace(re, item.token);
  }

  output = output
    .replace(new RegExp(`(${escapeRe(anonymousToken)})(?:[-_+\\s]+${escapeRe(anonymousToken)})+`, "g"), anonymousToken)
    .replace(/(STUDENT_PEER)(?:[-_+\s]+STUDENT_PEER)+/g, "STUDENT_PEER");

  return output;
}

/**
 * Redacts student/peer names (including percent-encoded, hyphenated, underscore, and concatenated slugs)
 * and credential components from related link URLs before building any AI prompt.
 */
export function sanitizeRelatedLinkUrlForPrompt(
  rawUrl: string,
  fullName: string,
  anonymousToken: string,
  peerNames: string[] = []
): string {
  let candidate = String(rawUrl || "").trim();
  if (!candidate) return "";

  try {
    const parsed = new URL(candidate);
    if (parsed.username || parsed.password) {
      parsed.username = "";
      parsed.password = "";
      candidate = parsed.toString();
    }
  } catch {
    // Strip embedded credentials even from malformed URLs (e.g. missing TLD or invalid port)
    candidate = candidate.replace(/([a-z][a-z0-9+.-]*:\/\/)[^/\s@]+@/gi, "$1");
  }

  for (let pass = 0; pass < 2; pass++) {
    candidate = candidate.replace(/(?:%[0-9A-Fa-f]{2})+/g, (seg) => {
      try {
        return decodeURIComponent(seg);
      } catch {
        return seg;
      }
    });
  }

  const slugScrubbed = scrubContiguousNameSlugs(
    candidate,
    fullName,
    anonymousToken,
    peerNames
  );
  return anonymizeSpckText(slugScrubbed, fullName, anonymousToken, peerNames);
}

function redactPathStudentName(
  filePath: string,
  fullName: string,
  anonymousToken: string,
  peerNames: string[] = []
): string {
  const slugScrubbed = scrubContiguousNameSlugs(filePath, fullName, anonymousToken, peerNames);
  const normalized = anonymizeSpckText(slugScrubbed, fullName, anonymousToken, peerNames);
  return normalized.length > 160 ? `...${normalized.slice(-150)}` : normalized;
}

function parseStrictRubricRowNumber(raw: unknown): number | null {
  if (typeof raw === "number") {
    return Number.isInteger(raw) && raw > 0 ? raw : null;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!/^\d+$/.test(trimmed)) return null;
    const parsed = Number(trimmed);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

function parseValidGeminiRating(raw: unknown): DemoCriterionGradeValue | null {
  const norm = normalizeVietnameseName(String(raw ?? ""));
  if (norm === "tot") return "Tốt";
  if (norm === "hoan thanh") return "Hoàn thành";
  if (norm === "chua dat") return "Chưa đạt";
  return null;
}

class DemoSheetAiUnscoredError extends Error {
  readonly safeSummary: string;
  constructor(safeSummary: string) {
    super(`Demo sheet AI returned 0 valid scorable criteria (${safeSummary}).`);
    this.name = "DemoSheetAiUnscoredError";
    this.safeSummary = safeSummary;
  }
}

export class DemoSheetOwnershipReadError extends Error {
  readonly isOwnershipReadError = true;
  readonly attempts: number;
  readonly causeMessage: string;

  constructor(message: string, attempts: number, causeMessage: string) {
    super(message);
    this.name = "DemoSheetOwnershipReadError";
    this.attempts = attempts;
    this.causeMessage = causeMessage;
  }
}

export function isDemoSheetOwnershipReadError(
  err: unknown
): err is DemoSheetOwnershipReadError {
  if (!err || typeof err !== "object") return false;
  return (
    err instanceof DemoSheetOwnershipReadError ||
    (err as any).isOwnershipReadError === true ||
    (err as any).name === "DemoSheetOwnershipReadError" ||
    /\[Ownership Read Error\]/i.test(String((err as any).message || ""))
  );
}

export class DemoSheetOwnershipDriftError extends Error {
  readonly isOwnershipDriftError = true;
  readonly driftedStudentIds: string[];

  constructor(message: string, driftedStudentIds: string[]) {
    super(message);
    this.name = "DemoSheetOwnershipDriftError";
    this.driftedStudentIds = driftedStudentIds;
  }
}

export function isDemoSheetOwnershipDriftError(
  err: unknown
): err is DemoSheetOwnershipDriftError {
  if (!err || typeof err !== "object") return false;
  return (
    err instanceof DemoSheetOwnershipDriftError ||
    (err as any).isOwnershipDriftError === true ||
    (err as any).name === "DemoSheetOwnershipDriftError" ||
    /\[Ownership Drift\]/i.test(String((err as any).message || ""))
  );
}

function isTransientSqliteLockError(err: unknown): boolean {
  const code = String((err as any)?.code || "");
  const msg = String((err as any)?.message || err || "");
  return /SQLITE_BUSY|SQLITE_LOCKED|database is locked|database table is locked/i.test(
    `${code} ${msg}`
  );
}

export async function readDemoOwnershipSourceWithRetry<T>(params: {
  sourceLabel: string;
  reader: () => T;
  checkAborted: () => boolean;
  retryOptions?: DemoSheetRetryOptions;
  maxAttempts?: number;
}): Promise<T> {
  const maxAttempts = params.maxAttempts ?? 3;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (params.checkAborted()) {
      throw new Error(
        "Đã dừng tác vụ tạo Google Trang tính chấm điểm Demo theo lệnh Dừng khẩn cấp (Stop Bot)."
      );
    }
    try {
      return params.reader();
    } catch (ownershipReadErr: any) {
      const canRetryTransient =
        attempt < maxAttempts && isTransientSqliteLockError(ownershipReadErr);
      if (canRetryTransient) {
        const retryDelayMs = params.retryOptions ? 5 : 60 * attempt;
        await sleepAbortable(retryDelayMs, params.retryOptions?.shouldAbort);
        continue;
      }
      const rawErrSummary = String(
        ownershipReadErr?.message || ownershipReadErr || "SQLite read failed"
      )
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 220);
      throw new DemoSheetOwnershipReadError(
        `[Ownership Read Error] Không thể đọc ${params.sourceLabel} từ SQLite${
          attempt > 1 ? ` sau ${attempt} lần thử` : ""
        } (${rawErrSummary}). Đã dừng chấm Demo để tránh chấm nhầm tệp/ảnh giữa các học viên.`,
        attempt,
        rawErrSummary
      );
    }
  }
  throw new DemoSheetOwnershipReadError(
    `[Ownership Read Error] Không thể đọc ${params.sourceLabel} từ SQLite. Đã dừng chấm Demo để tránh chấm nhầm tệp/ảnh giữa các học viên.`,
    maxAttempts,
    "exhausted"
  );
}

export interface DemoSessionMetaBinding extends DemoSessionFolderBinding {
  draftVersion?: number;
  updatedAt?: string | null;
}

export interface DemoClassOwnershipSnapshot {
  dbRows: ReturnType<typeof spckUploadRepo.findByClass>;
  dbByStudentId: Map<string, ReturnType<typeof spckUploadRepo.findByClass>[number]>;
  allClassDbStudents: ReturnType<typeof studentRepo.findByClass>;
  sessionFolderBindings: DemoSessionFolderBinding[];
  sessionMetaBindings: DemoSessionMetaBinding[];
  contestedFolderKeys: Set<string>;
  studentFolderMap: Map<string, string | null>;
  allClassSubdirKeys: Set<string>;
  validatedAssignedDirByStudent: Map<string, { safePath: string; key: string } | null>;
  signatureByStudentId: Map<string, string>;
  classRosterSignature: string;
}

const MAX_FULL_EVIDENCE_HASH_BYTES = 20 * 1024 * 1024;

function hashSingleDemoEvidenceFileSafe(rawFilePath: string): string {
  const trimmed = String(rawFilePath || "").trim();
  if (!trimmed) return "EMPTY";
  try {
    const safePath = assertPathAllowed(path.resolve(trimmed));
    const lstat = fs.lstatSync(safePath);
    if (lstat.isSymbolicLink() || !lstat.isFile()) {
      return "NON_FILE";
    }
    const realPath = fs.realpathSync(safePath);
    assertPathAllowed(realPath);
    if (lstat.size <= MAX_FULL_EVIDENCE_HASH_BYTES) {
      const sha256 = crypto
        .createHash("sha256")
        .update(fs.readFileSync(realPath))
        .digest("hex");
      return `sha256:${lstat.size}:${sha256}`;
    }
    const sliceSize = 64 * 1024;
    const hasher = crypto.createHash("sha256");
    hasher.update(`${lstat.size}:${Math.trunc(lstat.mtimeMs)}:`);
    const fd = fs.openSync(realPath, "r");
    try {
      const buf = Buffer.allocUnsafe(sliceSize);
      for (const offset of [
        0,
        Math.max(0, Math.floor((lstat.size - sliceSize) / 2)),
        Math.max(0, lstat.size - sliceSize),
      ]) {
        const bytesRead = fs.readSync(fd, buf, 0, sliceSize, offset);
        if (bytesRead > 0) {
          hasher.update(buf.subarray(0, bytesRead));
        }
      }
    } finally {
      fs.closeSync(fd);
    }
    return `sampled:${lstat.size}:${hasher.digest("hex")}`;
  } catch (err: any) {
    return `ERR:${String(err?.code || "READ_FAILED")}`;
  }
}

function computeStudentEvidenceContentDigest(params: {
  studentId: string;
  assignedFolderPath: string | null;
  validatedAssignedDir: { safePath: string; key: string } | null;
  dbRec?: ReturnType<typeof spckUploadRepo.findByClass>[number];
  contestedFolderKeys: Set<string>;
  validatedAssignedDirByStudent: Map<string, { safePath: string; key: string } | null>;
  folderKeyOwners: Array<{ studentId: string; key: string }>;
  allClassSubdirKeys: Set<string>;
}): string {
  const {
    studentId,
    assignedFolderPath,
    validatedAssignedDir,
    dbRec,
    contestedFolderKeys,
    validatedAssignedDirByStudent,
    folderKeyOwners,
    allClassSubdirKeys,
  } = params;

  const forbiddenDirKeys = new Set<string>(contestedFolderKeys);
  for (const [otherStuId, otherDir] of validatedAssignedDirByStudent.entries()) {
    if (otherStuId !== studentId && otherDir) {
      forbiddenDirKeys.add(otherDir.key);
    }
  }
  for (const owner of folderKeyOwners) {
    if (owner.studentId !== studentId) {
      forbiddenDirKeys.add(owner.key);
    }
  }
  for (const subdirKey of allClassSubdirKeys) {
    forbiddenDirKeys.add(subdirKey);
  }
  if (validatedAssignedDir && !contestedFolderKeys.has(validatedAssignedDir.key)) {
    forbiddenDirKeys.delete(validatedAssignedDir.key);
  }

  const walkExcludedDirKeys = buildNonAncestorForbiddenDirKeys(
    validatedAssignedDir?.key || null,
    forbiddenDirKeys
  );
  const folderScan = assignedFolderPath
    ? walkStudentFilesSafe(assignedFolderPath, 3, walkExcludedDirKeys)
    : { codeAndDocFiles: [], imageFiles: [], videoFiles: [] };

  const { trustedDbRec } = resolveTrustedDemoStudentDbContext({
    dbRec,
    assignedFolderPath,
    contestedFolderKeys,
  });

  const candidateByKey = new Map<string, string>();
  const registerCandidate = (rawPath: string) => {
    const trimmed = String(rawPath || "").trim();
    if (!trimmed || /default-spck-thumbnail\.png$/i.test(trimmed)) return;
    let normKey: string;
    try {
      const resolved = path.resolve(trimmed);
      normKey = process.platform === "win32" ? resolved.toLowerCase() : resolved;
    } catch {
      normKey = trimmed;
    }
    if (!candidateByKey.has(normKey)) {
      candidateByKey.set(normKey, trimmed);
    }
  };

  for (const p of folderScan.codeAndDocFiles) registerCandidate(p);
  for (const p of folderScan.imageFiles) registerCandidate(p);

  if (trustedDbRec) {
    const collectJsonPaths = (rawJson?: string | null) => {
      try {
        const parsed = JSON.parse(rawJson || "[]");
        if (!Array.isArray(parsed)) return;
        for (const item of parsed) {
          if (
            typeof item === "string" &&
            isDemoDbFileAllowedForStudent({
              filePath: item,
              validatedAssignedDir,
              forbiddenDirKeys,
            })
          ) {
            registerCandidate(item);
          }
        }
      } catch {
        // Ignore malformed JSON array
      }
    };
    collectJsonPaths(trustedDbRec.attachmentsJson);
    collectJsonPaths(trustedDbRec.screenshotsJson);
    if (
      trustedDbRec.thumbnailPath?.trim() &&
      isDemoDbFileAllowedForStudent({
        filePath: trustedDbRec.thumbnailPath,
        validatedAssignedDir,
        forbiddenDirKeys,
      })
    ) {
      registerCandidate(trustedDbRec.thumbnailPath);
    }
  }

  if (candidateByKey.size === 0) return "";

  const entries = Array.from(candidateByKey.entries())
    .sort((a, b) => a[0].localeCompare(b[0], "en"))
    .map(([key, filePath]) => `${key}=>${hashSingleDemoEvidenceFileSafe(filePath)}`);

  return crypto.createHash("sha256").update(entries.join("\n")).digest("hex");
}

export async function loadDemoOwnershipSnapshot(params: {
  classId: string;
  studentTabs: Array<{ studentId: string; fullName: string; tabName?: string }>;
  localClassFolderPath?: string;
  checkAborted: () => boolean;
  retryOptions?: DemoSheetRetryOptions;
}): Promise<DemoClassOwnershipSnapshot> {
  const normalizedClassId = String(params.classId || "").trim().toUpperCase();
  const dbRows = await readDemoOwnershipSourceWithRetry({
    sourceLabel: "bảng phân thư mục chung SPCK (spck_uploads)",
    reader: () => spckUploadRepo.findByClass(normalizedClassId),
    checkAborted: params.checkAborted,
    retryOptions: params.retryOptions,
  });
  const dbByStudentId = new Map(dbRows.map((r) => [r.studentId, r]));
  const allClassDbStudents = await readDemoOwnershipSourceWithRetry({
    sourceLabel: "danh sách học viên lớp (students)",
    reader: () => studentRepo.findByClass(normalizedClassId, false),
    checkAborted: params.checkAborted,
    retryOptions: params.retryOptions,
  });
  const sessionFolderBindings = await readDemoOwnershipSourceWithRetry({
    sourceLabel: "bảng phân thư mục SPCK theo buổi",
    reader: () =>
      getDb()
        .prepare(
          `SELECT studentId, sessionNumber, localFolderPath, isConfirmedByTeacher
           FROM spck_session_submissions
           WHERE classId = ? AND TRIM(COALESCE(localFolderPath, '')) != ''`
        )
        .all(normalizedClassId) as DemoSessionFolderBinding[],
    checkAborted: params.checkAborted,
    retryOptions: params.retryOptions,
  });
  const sessionMetaBindings = await readDemoOwnershipSourceWithRetry({
    sourceLabel: "phiên bản phân thư mục SPCK theo buổi",
    reader: () =>
      getDb()
        .prepare(
          `SELECT studentId, sessionNumber, localFolderPath, isConfirmedByTeacher, draftVersion, updatedAt
           FROM spck_session_submissions
           WHERE classId = ?
           ORDER BY studentId ASC, sessionNumber ASC`
        )
        .all(normalizedClassId) as DemoSessionMetaBinding[],
    checkAborted: params.checkAborted,
    retryOptions: params.retryOptions,
  });

  const contestedFolderKeys = collectContestedConfirmedDbFolderKeys(
    dbRows,
    sessionFolderBindings
  );
  const studentFolderMap = buildClassDemoStudentFolderMap({
    studentTabs: params.studentTabs,
    allClassStudents: allClassDbStudents,
    dbRecords: dbRows,
    sessionFolderBindings,
    localClassFolderPath: params.localClassFolderPath,
  });
  const allClassSubdirKeys = collectClassSubdirectoryKeys(params.localClassFolderPath);
  const validatedAssignedDirByStudent = new Map<string, { safePath: string; key: string } | null>();
  for (const [stuId, assignedPath] of studentFolderMap.entries()) {
    validatedAssignedDirByStudent.set(
      stuId,
      assignedPath ? resolveValidatedLocalDirectory(assignedPath) : null
    );
  }

  // Precompute validated folder keys claimed by every student across `spck_uploads` + `spck_session_submissions`
  // so per-student ownership signatures also capture cross-student reassignment and nested child folder claims.
  const folderKeyOwners: Array<{ studentId: string; key: string }> = [];
  for (const row of dbRows) {
    if (!row?.studentId) continue;
    const validated = resolveValidatedLocalDirectory(row.localFolderPath);
    if (validated) {
      folderKeyOwners.push({ studentId: row.studentId, key: validated.key });
    }
  }
  for (const sRow of sessionFolderBindings) {
    if (!sRow?.studentId) continue;
    const validated = resolveValidatedLocalDirectory(sRow.localFolderPath);
    if (validated) {
      folderKeyOwners.push({ studentId: sRow.studentId, key: validated.key });
    }
  }

  const sessionMetaByStudent = new Map<string, DemoSessionMetaBinding[]>();
  for (const row of sessionMetaBindings) {
    if (!row?.studentId) continue;
    let list = sessionMetaByStudent.get(row.studentId);
    if (!list) {
      list = [];
      sessionMetaByStudent.set(row.studentId, list);
    }
    list.push(row);
  }

  const rosterEntries = allClassDbStudents
    .map((s) => [
      String(s.studentId || "").trim(),
      String(s.fullName || "").replace(/\s+/g, " ").trim(),
      Number(s.isActive ?? 1),
    ])
    .sort((a, b) => String(a[0]).localeCompare(String(b[0]), "en"));
  const rosterStudentIds = new Set(rosterEntries.map((e) => String(e[0])));
  const extraSpckStudentIds = dbRows
    .map((r) => String(r.studentId || "").trim())
    .filter((id) => id && !rosterStudentIds.has(id))
    .sort((a, b) => a.localeCompare(b, "en"));
  const classRosterSignature = JSON.stringify({
    students: rosterEntries,
    extraSpckStudentIds,
  });

  const signatureByStudentId = new Map<string, string>();
  const allTargetStudentIds = new Set<string>();
  for (const stu of params.studentTabs) {
    if (stu?.studentId) allTargetStudentIds.add(stu.studentId);
  }
  for (const stuId of allTargetStudentIds) {
    const validatedAssignedDir = validatedAssignedDirByStudent.get(stuId) ?? null;
    const assignedKey = validatedAssignedDir?.key || "";
    const assignedFolderPath = studentFolderMap.get(stuId) ?? null;
    const dbRec = dbByStudentId.get(stuId);
    const dbFolderValidated = resolveValidatedLocalDirectory(dbRec?.localFolderPath);
    const dbFolderSig = dbFolderValidated?.key || String(dbRec?.localFolderPath || "").trim();
    const stuSessions = (sessionMetaByStudent.get(stuId) || []).map((s) => {
      const sValidated = resolveValidatedLocalDirectory(s.localFolderPath);
      return [
        Number(s.sessionNumber || 0),
        sValidated?.key || String(s.localFolderPath || "").trim(),
        Number(s.isConfirmedByTeacher || 0),
        Number(s.draftVersion || 0),
        String(s.updatedAt || ""),
      ];
    });
    const otherOverlapOwners = assignedKey
      ? Array.from(
          new Set(
            folderKeyOwners
              .filter(
                (item) =>
                  item.studentId !== stuId &&
                  (item.key === assignedKey || isDirKeyStrictAncestorOf(assignedKey, item.key))
              )
              .map((item) => `${item.studentId}::${item.key}`)
          )
        ).sort()
      : [];
    const evidenceContentDigest = computeStudentEvidenceContentDigest({
      studentId: stuId,
      assignedFolderPath,
      validatedAssignedDir,
      dbRec,
      contestedFolderKeys,
      validatedAssignedDirByStudent,
      folderKeyOwners,
      allClassSubdirKeys,
    });
    const sigPayload = {
      assignedKey,
      isContested: Boolean(assignedKey && contestedFolderKeys.has(assignedKey)),
      dbFolderSig,
      dbConfirmed: Number(dbRec?.isConfirmedByTeacher || 0),
      dbDraftSeq: Number(dbRec?.draftSeq || 0),
      dbProjectTitle: String(dbRec?.projectTitle || ""),
      dbThumb: String(dbRec?.thumbnailPath || ""),
      dbAttachments: String(dbRec?.attachmentsJson || "[]"),
      dbScreenshots: String(dbRec?.screenshotsJson || "[]"),
      dbYoutube: String(dbRec?.youtubeUrlsJson || "[]"),
      dbLinks: String(dbRec?.relatedLinksJson || "[]"),
      stuSessions,
      otherOverlapOwners,
      evidenceContentDigest,
    };
    signatureByStudentId.set(stuId, JSON.stringify(sigPayload));
  }

  return {
    dbRows,
    dbByStudentId,
    allClassDbStudents,
    sessionFolderBindings,
    sessionMetaBindings,
    contestedFolderKeys,
    studentFolderMap,
    allClassSubdirKeys,
    validatedAssignedDirByStudent,
    signatureByStudentId,
    classRosterSignature,
  };
}

export function hasClassRosterDrifted(
  expectedSnapshot: DemoClassOwnershipSnapshot,
  freshSnapshot: DemoClassOwnershipSnapshot
): boolean {
  return (
    String(expectedSnapshot.classRosterSignature || "") !==
    String(freshSnapshot.classRosterSignature || "")
  );
}

export function hasStudentOwnershipDrifted(
  studentId: string,
  expectedSnapshot: DemoClassOwnershipSnapshot,
  freshSnapshot: DemoClassOwnershipSnapshot
): boolean {
  const expectedSig = expectedSnapshot.signatureByStudentId.get(studentId) ?? "";
  const freshSig = freshSnapshot.signatureByStudentId.get(studentId) ?? "";
  if (expectedSig !== freshSig) {
    return true;
  }
  const expectedKey = expectedSnapshot.validatedAssignedDirByStudent.get(studentId)?.key || "";
  const freshKey = freshSnapshot.validatedAssignedDirByStudent.get(studentId)?.key || "";
  if (expectedKey !== freshKey) {
    return true;
  }
  if (expectedKey && freshSnapshot.contestedFolderKeys.has(expectedKey)) {
    return true;
  }
  return false;
}

export function stripLeadingAiSuggestionLabel(rawNote: string): string {
  // Strip system badge prefixes (`[AI gợi ý: Tốt]`, `(Gợi ý của AI: ...)`, `Theo AI: ...`, `AI gợi ý: ...`)
  // while preserving valid student project descriptions (e.g., "AI gợi ý món ăn...", "AI gợi ý tốt cho người dùng...").
  return String(rawNote || "")
    .replace(
      /^(?:\s*(?:[\[(]\s*(?:Theo\s*AI(?![\p{L}\p{N}_])|(?:AI|Hệ\s*thống)\s*(?:gợi\s*ý|đánh\s*giá|chấm(?:\s*nháp)?|nhận\s*xét)(?![\p{L}\p{N}_])|Gợi\s*ý(?:\s*nhanh)?\s*(?:của|từ)\s*AI(?![\p{L}\p{N}_]))[^\])]*[\])]\s*(?:[:\-–—]\s*|\s+|$)|(?:Theo\s*AI(?![\p{L}\p{N}_])|(?:AI|Hệ\s*thống)\s*(?:gợi\s*ý|đánh\s*giá|chấm(?:\s*nháp)?|nhận\s*xét)(?![\p{L}\p{N}_])|Gợi\s*ý(?:\s*nhanh)?\s*(?:của|từ)\s*AI(?![\p{L}\p{N}_]))(?:\s*[:\-–—]\s*(?:(?:Tốt|Hoàn\s*thành|Chưa\s*đạt)(?![\p{L}\p{N}_])\s*(?:[:\-–—]\s*|\s+|$))?|\s+(?:Tốt|Hoàn\s*thành|Chưa\s*đạt)(?![\p{L}\p{N}_])\s*(?:[:\-–—]\s*|$))))+/iu,
      ""
    )
    .trim();
}

function parseJsonObjectFromModelText(rawText: string): any {
  const cleaned = String(rawText || "").trim();
  const fenced = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : cleaned;
  const firstBrace = candidate.indexOf("{");
  const lastBrace = candidate.lastIndexOf("}");
  if (firstBrace < 0 || lastBrace <= firstBrace) {
    throw new Error("Phản hồi AI không chứa JSON hợp lệ.");
  }
  const parsed = JSON.parse(candidate.slice(firstBrace, lastBrace + 1));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Phản hồi JSON của AI không đúng cấu trúc object.");
  }
  return parsed;
}

function buildDefaultAnnotationsResult(
  studentId: string,
  structure: DemoTemplateRubricStructure,
  skippedReason: string,
  hintText: string
): StudentDemoAiPreScoreResult {
  const criteriaByRow: Record<number, StudentDemoAiCriterionAnnotation> = {};
  for (const row of structure.criteriaRows) {
    criteriaByRow[row.rowNumber] = {
      rowNumber: row.rowNumber,
      rating: row.defaultRating,
      isAiScored: false,
      columnGNote:
        row.scorability === "LIVE_JUDGE_ONLY"
          ? "[GK chấm trực tiếp khi con thuyết trình & trả lời vấn đáp]"
          : `[Mặc định '${row.defaultRating}'] ${hintText}`,
    };
  }
  return {
    studentId,
    skippedReason,
    criteriaByRow,
    bgkQuestions: [],
  };
}

/**
 * Generates AI pre-scores (Column D for observable product criteria ONLY) and practical
 * BGK Q&A suggestions (Column G) for every student tab in a class Demo scoring sheet.
 * Strict guardrails:
 *   - All text/code sent to Gemini is PII-anonymized (`STUDENT_01`, ...).
 *   - `LIVE_JUDGE_ONLY` (Group 3, BGK answers) and missing Slide/Video criteria ALWAYS keep template default `"Tốt"`.
 *   - `PARSE_ERROR` or empty folders NEVER get downgraded to `"Chưa đạt"`; all rows stay `"Tốt"`.
 */
export async function generateDemoSheetAiPreScoresForClass(params: {
  classId: string;
  studentTabs: Array<{ studentId: string; fullName: string; tabName: string }>;
  templateBuffer: Buffer;
  localClassFolderPath?: string;
  _testAiScorerOverride?: DemoSheetAiScorerOverride;
  _testRetryOptions?: DemoSheetRetryOptions;
}): Promise<{
  byTabName: Record<string, StudentDemoAiPreScoreResult>;
  preScoredCount: number;
  skippedCount: number;
  skipReasons: DemoSheetAiSkipReasons;
  skippedStudents: DemoSheetSkippedStudentDetail[];
  recoveredInSecondPassCount: number;
  textOnlyFallbackCount: number;
  ownershipDriftStudentIds: string[];
  initialOwnershipSnapshot: DemoClassOwnershipSnapshot;
}> {
  const normalizedClassId = String(params.classId || "").trim().toUpperCase();
  const structure = extractDemoTemplateRubricStructure(params.templateBuffer);
  const courseProfile = detectSpckCourseProfile(normalizedClassId);

  const checkAborted = () =>
    (process as any)?.__mindxQueueStopped === true ||
    Boolean(params._testRetryOptions?.shouldAbort?.());

  const initialSnapshot = await loadDemoOwnershipSnapshot({
    classId: normalizedClassId,
    studentTabs: params.studentTabs,
    localClassFolderPath: params.localClassFolderPath,
    checkAborted,
    retryOptions: params._testRetryOptions,
  });

  const peerNameSet = new Set<string>();
  for (const s of params.studentTabs) {
    if (s.fullName && s.fullName.trim()) peerNameSet.add(s.fullName.trim());
  }
  for (const s of initialSnapshot.allClassDbStudents) {
    if (s.fullName && s.fullName.trim()) peerNameSet.add(s.fullName.trim());
  }
  const peerNames = Array.from(peerNameSet);

  const byTabName: Record<string, StudentDemoAiPreScoreResult> = {};
  let preScoredCount = 0;
  let skippedCount = 0;
  const skipReasons: DemoSheetAiSkipReasons = {
    noEvidenceCount: 0,
    parseErrorCount: 0,
    aiErrorCount: 0,
    ownershipDriftCount: 0,
  };
  const skippedStudents: DemoSheetSkippedStudentDetail[] = [];
  const ownershipDriftStudentIds = new Set<string>();
  let recoveredInSecondPassCount = 0;
  let textOnlyFallbackCount = 0;
  let liveGeminiCallCount = 0;

  const recordStudentOwnershipDrift = (
    stu: { studentId: string; fullName: string; tabName: string },
    driftStage: string
  ) => {
    ownershipDriftStudentIds.add(stu.studentId);
    skippedCount += 1;
    skipReasons.ownershipDriftCount = (skipReasons.ownershipDriftCount || 0) + 1;
    skippedStudents.push({
      studentId: stu.studentId,
      fullName: stu.fullName,
      tabName: stu.tabName,
      reason: "OWNERSHIP_DRIFT",
      errorSummary: driftStage,
    });
    byTabName[stu.tabName] = buildDefaultAnnotationsResult(
      stu.studentId,
      structure,
      "OWNERSHIP_DRIFT",
      "Phân công thư mục/dữ liệu SPCK đã thay đổi trong lúc chấm — đã hủy kết quả cũ, vui lòng tải lại và chạy lại."
    );
  };

  const interStudentDelayMs =
    params._testRetryOptions?.interStudentDelayMs ??
    (params._testAiScorerOverride ? 0 : 800);
  const recoveryPassEnabled = params._testRetryOptions?.enableRecoveryPass !== false;

  interface QueuedTransientStudent {
    stu: { studentId: string; fullName: string; tabName: string };
    anonymousToken: string;
    promptSections: string;
    systemInstruction: string;
    scorableCriteria: DemoRubricCriterionRow[];
    hasSlideFileOrLink: boolean;
    hasVideoOrExperienceLink: boolean;
    imageParts: Array<{ inlineData: { data: string; mimeType: string } }>;
    hasCodeOrLinkEvidence: boolean;
    pass1ErrorSummary: string;
    expectedSnapshot: DemoClassOwnershipSnapshot;
  }
  const transientRetryQueue: QueuedTransientStudent[] = [];

  const invokeStudentDemoPreScore = async (input: {
    stu: { studentId: string; fullName: string; tabName: string };
    anonymousToken: string;
    promptSections: string;
    systemInstruction: string;
    scorableCriteria: DemoRubricCriterionRow[];
    hasSlideFileOrLink: boolean;
    hasVideoOrExperienceLink: boolean;
    imageParts: Array<{ inlineData: { data: string; mimeType: string } }>;
    retryConfig: GeminiRetryOptions;
  }): Promise<StudentDemoAiPreScoreResult> => {
    let parsedOutput: {
      criteria: Array<{ rowNumber: number; rating: unknown; evidenceNote?: string }>;
      bgkQuestions: string[];
    };

    if (params._testAiScorerOverride) {
      parsedOutput = await callGeminiWithRetry(
        () =>
          params._testAiScorerOverride!({
            classId: normalizedClassId,
            anonymousToken: input.anonymousToken,
            courseProfile: String(courseProfile),
            promptText: input.promptSections,
            imagePartsCount: input.imageParts.length,
            scorableCriteria: input.scorableCriteria,
          }),
        input.retryConfig
      );
    } else {
      const model = getGeminiModel(undefined, 0.2, input.systemInstruction);
      const rawGen = ((model as any).__rawGenerateContent ||
        model.generateContent.bind(model)) as typeof model.generateContent;
      const userParts: any[] = [{ text: input.promptSections }, ...input.imageParts];

      const invokeLiveRawText = async (temperature: number): Promise<string> => {
        const result = await callGeminiWithRetry(
          () =>
            rawGen({
              contents: [{ role: "user", parts: userParts }],
              generationConfig: {
                temperature,
                responseMimeType: "application/json",
              },
            }),
          input.retryConfig
        );
        return result.response.text();
      };

      const firstRawText = await invokeLiveRawText(0.2);
      try {
        parsedOutput = parseJsonObjectFromModelText(firstRawText);
      } catch (jsonErr) {
        if (checkAborted()) {
          throw jsonErr;
        }
        await sleepAbortable(400, params._testRetryOptions?.shouldAbort);
        const repairedRawText = await invokeLiveRawText(0.1);
        parsedOutput = parseJsonObjectFromModelText(repairedRawText);
      }
    }

    const scorableMap = new Map(input.scorableCriteria.map((c) => [c.rowNumber, c]));
    const rawCriteriaList = Array.isArray(parsedOutput?.criteria) ? parsedOutput.criteria : [];
    const aiCriterionMap = new Map<
      number,
      { rating: DemoCriterionGradeValue; evidenceNote: string }
    >();
    for (const item of rawCriteriaList) {
      const rowNum = parseStrictRubricRowNumber(item?.rowNumber);
      if (rowNum === null || !scorableMap.has(rowNum)) continue;
      const rating = parseValidGeminiRating(item?.rating);
      if (!rating) continue;
      const noteRaw = deAnonymizeSpckText(
        String(item?.evidenceNote || "").trim(),
        input.anonymousToken,
        input.stu.fullName
      ).replace(/\r?\n+/g, " ");
      const cleanNote = stripLeadingAiSuggestionLabel(noteRaw);
      aiCriterionMap.set(rowNum, {
        rating,
        evidenceNote: cleanNote || "Đã đối chiếu mã nguồn/tư liệu dự án.",
      });
    }

    const criteriaByRow: Record<number, StudentDemoAiCriterionAnnotation> = {};
    let aiScoredCriteriaCount = 0;
    for (const row of structure.criteriaRows) {
      if (row.scorability === "LIVE_JUDGE_ONLY") {
        criteriaByRow[row.rowNumber] = {
          rowNumber: row.rowNumber,
          rating: "Tốt",
          isAiScored: false,
          columnGNote: "[GK chấm trực tiếp khi con thuyết trình & trả lời vấn đáp]",
        };
        continue;
      }
      if (row.scorability === "CONDITIONAL_SLIDE" && !input.hasSlideFileOrLink) {
        criteriaByRow[row.rowNumber] = {
          rowNumber: row.rowNumber,
          rating: "Tốt",
          isAiScored: false,
          columnGNote: "[Chưa có Slide trong thư mục - GK chấm trực tiếp]",
        };
        continue;
      }
      if (
        row.scorability === "CONDITIONAL_VIDEO_OR_LINK" &&
        !input.hasVideoOrExperienceLink
      ) {
        criteriaByRow[row.rowNumber] = {
          rowNumber: row.rowNumber,
          rating: "Tốt",
          isAiScored: false,
          columnGNote: "[Chưa có Video/Link trải nghiệm - GK kiểm tra trực tiếp]",
        };
        continue;
      }

      const aiPick = aiCriterionMap.get(row.rowNumber);
      if (aiPick) {
        aiScoredCriteriaCount += 1;
        criteriaByRow[row.rowNumber] = {
          rowNumber: row.rowNumber,
          rating: aiPick.rating,
          isAiScored: true,
          columnGNote: aiPick.evidenceNote,
        };
      } else {
        criteriaByRow[row.rowNumber] = {
          rowNumber: row.rowNumber,
          rating: row.defaultRating,
          isAiScored: false,
          columnGNote: `[Mặc định '${row.defaultRating}'] GK xem thêm trực tiếp khi demo.`,
        };
      }
    }

    if (aiScoredCriteriaCount === 0) {
      const safeReason =
        rawCriteriaList.length === 0
          ? "no_valid_ai_criteria (empty_criteria)"
          : "no_valid_ai_criteria (invalid_criteria_rows)";
      throw new DemoSheetAiUnscoredError(safeReason);
    }

    const cleanQuestions = (
      Array.isArray(parsedOutput?.bgkQuestions) ? parsedOutput.bgkQuestions : []
    )
      .map((q) =>
        stripLeadingAiSuggestionLabel(
          deAnonymizeSpckText(
            String(q || "").trim(),
            input.anonymousToken,
            input.stu.fullName
          ).replace(/\r?\n+/g, " ")
        )
      )
      .filter(Boolean)
      .slice(0, 3);

    return {
      studentId: input.stu.studentId,
      criteriaByRow,
      bgkQuestions: cleanQuestions,
    };
  };

  for (let idx = 0; idx < params.studentTabs.length; idx++) {
    if (checkAborted()) {
      throw new Error(
        "Đã dừng tác vụ tạo Google Trang tính chấm điểm Demo theo lệnh Dừng khẩn cấp (Stop Bot)."
      );
    }
    const stu = params.studentTabs[idx];
    const anonymousToken = `STUDENT_${String(idx + 1).padStart(2, "0")}`;

    // Checkpoint 1 (P1-4): Re-read fresh ownership BEFORE scanning/reading files on disk for this student.
    // On idx === 0, `initialSnapshot` was just read with 0 intervening awaits.
    const preReadSnapshot =
      idx === 0
        ? initialSnapshot
        : await loadDemoOwnershipSnapshot({
            classId: normalizedClassId,
            studentTabs: params.studentTabs,
            localClassFolderPath: params.localClassFolderPath,
            checkAborted,
            retryOptions: params._testRetryOptions,
          });
    if (
      idx > 0 &&
      hasStudentOwnershipDrifted(stu.studentId, initialSnapshot, preReadSnapshot)
    ) {
      recordStudentOwnershipDrift(stu, "ownership_changed_before_disk_read");
      continue;
    }

    const {
      dbRows,
      dbByStudentId,
      sessionFolderBindings,
      contestedFolderKeys,
      studentFolderMap,
      allClassSubdirKeys,
      validatedAssignedDirByStudent,
    } = preReadSnapshot;

    const dbRec = dbByStudentId.get(stu.studentId);
    const folderPath = studentFolderMap.get(stu.studentId) ?? null;
    const validatedAssignedDir =
      validatedAssignedDirByStudent.get(stu.studentId) ??
      (folderPath ? resolveValidatedLocalDirectory(folderPath) : null);

    // Build strict per-student forbidden directory set:
    //   1) contested confirmed folders (across both `spck_uploads` and `spck_session_submissions`)
    //   2) any other student's assigned, `spck_uploads`, or `spck_session_submissions` folder
    //   3) any subdirectory of localClassFolderPath that is NOT this student's exclusively assigned folder
    const forbiddenDirKeys = new Set<string>(contestedFolderKeys);
    for (const [otherStuId, otherDir] of validatedAssignedDirByStudent.entries()) {
      if (otherStuId !== stu.studentId && otherDir) {
        forbiddenDirKeys.add(otherDir.key);
      }
    }
    for (const otherDbRow of dbRows) {
      if (!otherDbRow || otherDbRow.studentId === stu.studentId) continue;
      const otherValidated = resolveValidatedLocalDirectory(otherDbRow.localFolderPath);
      if (otherValidated) {
        forbiddenDirKeys.add(otherValidated.key);
      }
    }
    for (const otherSessRow of sessionFolderBindings) {
      if (!otherSessRow || otherSessRow.studentId === stu.studentId) continue;
      const otherValidated = resolveValidatedLocalDirectory(otherSessRow.localFolderPath);
      if (otherValidated) {
        forbiddenDirKeys.add(otherValidated.key);
      }
    }
    for (const subdirKey of allClassSubdirKeys) {
      forbiddenDirKeys.add(subdirKey);
    }
    if (validatedAssignedDir && !contestedFolderKeys.has(validatedAssignedDir.key)) {
      forbiddenDirKeys.delete(validatedAssignedDir.key);
    }

    // Never leak file paths/links from an unconfirmed local-folder DB guess, a folder-identity mismatch,
    // or a multi-student contested confirmed DB folder binding (even if Pass 2 later finds a fresh personal folder).
    const { trustedDbRec } = resolveTrustedDemoStudentDbContext({
      dbRec,
      assignedFolderPath: folderPath,
      contestedFolderKeys,
    });

    let relatedLinks: Array<{ name: string; url: string }> = [];
    let dbAttachments: string[] = [];
    let dbScreenshots: string[] = [];
    let dbYoutubeUrls: string[] = [];

    if (trustedDbRec) {
      try {
        const parsedLinks = JSON.parse(trustedDbRec.relatedLinksJson || "[]");
        relatedLinks = Array.isArray(parsedLinks)
          ? parsedLinks
              .filter(
                (l): l is { name: string; url: string } =>
                  Boolean(l && typeof l.url === "string" && l.url.trim().length > 0)
              )
              .map((l) => ({
                name: String(l.name || "").trim(),
                url: l.url.trim(),
              }))
          : [];
      } catch {
        relatedLinks = [];
      }
      try {
        const parsedAtt = JSON.parse(trustedDbRec.attachmentsJson || "[]");
        dbAttachments = Array.isArray(parsedAtt)
          ? parsedAtt.filter(
              (p): p is string =>
                typeof p === "string" &&
                isDemoDbFileAllowedForStudent({
                  filePath: p,
                  validatedAssignedDir,
                  forbiddenDirKeys,
                })
            )
          : [];
      } catch {
        dbAttachments = [];
      }
      try {
        const parsedShots = JSON.parse(trustedDbRec.screenshotsJson || "[]");
        dbScreenshots = Array.isArray(parsedShots)
          ? parsedShots.filter(
              (p): p is string =>
                typeof p === "string" &&
                isDemoDbFileAllowedForStudent({
                  filePath: p,
                  validatedAssignedDir,
                  forbiddenDirKeys,
                })
            )
          : [];
      } catch {
        dbScreenshots = [];
      }
      try {
        const parsedYt = JSON.parse(trustedDbRec.youtubeUrlsJson || "[]");
        dbYoutubeUrls = Array.isArray(parsedYt)
          ? parsedYt
              .filter((u): u is string => typeof u === "string" && u.trim().length > 0)
              .map((u) => u.trim())
          : [];
      } catch {
        dbYoutubeUrls = [];
      }
    }

    const trustedThumbnailPath =
      trustedDbRec?.thumbnailPath?.trim() &&
      isDemoDbFileAllowedForStudent({
        filePath: trustedDbRec.thumbnailPath,
        validatedAssignedDir,
        forbiddenDirKeys,
      })
        ? trustedDbRec.thumbnailPath.trim()
        : "";

    const walkExcludedDirKeys = buildNonAncestorForbiddenDirKeys(
      validatedAssignedDir?.key || null,
      forbiddenDirKeys
    );
    const folderScan = folderPath
      ? walkStudentFilesSafe(folderPath, 3, walkExcludedDirKeys)
      : { codeAndDocFiles: [], imageFiles: [], videoFiles: [] };

    const allCandidateFiles = dedupeDemoCandidateFiles(
      folderScan.codeAndDocFiles,
      dbAttachments
    );
    const validDbScreenshots = dbScreenshots.filter(
      (p) => !/default-spck-thumbnail\.png$/i.test(p) && isExistingNonSymlinkFileSafe(p)
    );
    const hasCustomThumbnail =
      Boolean(trustedThumbnailPath) &&
      !/default-spck-thumbnail\.png$/i.test(trustedThumbnailPath) &&
      isExistingNonSymlinkFileSafe(trustedThumbnailPath);
    // Local .mp4/.mov video files are never sent to Gemini without extracted frames,
    // so they MUST NOT count as usable AI evidence by themselves.
    const hasLinksOrMedia =
      relatedLinks.length > 0 ||
      dbYoutubeUrls.length > 0 ||
      folderScan.imageFiles.length > 0 ||
      validDbScreenshots.length > 0 ||
      hasCustomThumbnail;

    if (allCandidateFiles.length === 0 && !hasLinksOrMedia) {
      skippedCount += 1;
      skipReasons.noEvidenceCount += 1;
      skippedStudents.push({
        studentId: stu.studentId,
        fullName: stu.fullName,
        tabName: stu.tabName,
        reason: "NO_PROJECT_EVIDENCE",
      });
      byTabName[stu.tabName] = buildDefaultAnnotationsResult(
        stu.studentId,
        structure,
        "NO_PROJECT_EVIDENCE",
        "Chưa có thư mục/tệp bài nộp SPCK — GK tự chấm trực tiếp."
      );
      continue;
    }

    // Parse code/project files safely via Path Allowlist
    const parsedOkSnippets: string[] = [];
    let parseSuccessCount = 0;
    let parseErrorCount = 0;
    let hasSlideFileOrLink = relatedLinks.some((l) =>
      /canva\.com|docs\.google\.com\/presentation|slides|powerpoint|\.ppt/i.test(
        `${l.name} ${l.url}`
      )
    );
    // Only real YouTube links or live/experience URLs unlock CONDITIONAL_VIDEO_OR_LINK.
    // Raw local video files (0-byte or unsent .mp4) are never watched by Gemini and stay for live judges.
    const hasVideoOrExperienceLink =
      dbYoutubeUrls.length > 0 ||
      relatedLinks.some((l) =>
        /youtu\.?be|github\.io|drive\.google\.com|itch\.io|vercel\.app|netlify\.app|http/i.test(
          l.url
        )
      );

    for (const filePath of allCandidateFiles.slice(0, 14)) {
      const ext = path.extname(filePath).toLowerCase();
      if (
        (ext === ".pptx" || ext === ".ppt" || ext === ".pdf") &&
        isExistingNonSymlinkFileSafe(filePath)
      ) {
        hasSlideFileOrLink = true;
      }
      if (ext === ".json" && path.basename(filePath).toLowerCase() === "package.json") {
        // lightweight metadata allowed
      }
      if (ext === ".yyp") {
        try {
          const safeYyp = assertPathAllowed(path.resolve(filePath));
          if (fs.lstatSync(safeYyp).isSymbolicLink()) {
            parseErrorCount += 1;
            continue;
          }
          const rawYyp = fs.readFileSync(safeYyp, "utf8").slice(0, 3000);
          if (rawYyp.trim().length > 0) {
            parseSuccessCount += 1;
            const anonName = redactPathStudentName(filePath, stu.fullName, anonymousToken, peerNames);
            parsedOkSnippets.push(
              `[GameMaker Project ${anonName}]\n${anonymizeSpckText(
                rawYyp,
                stu.fullName,
                anonymousToken,
                peerNames
              )}`
            );
          } else {
            parseErrorCount += 1;
          }
        } catch {
          parseErrorCount += 1;
        }
        continue;
      }

      try {
        const safeFile = assertPathAllowed(path.resolve(filePath));
        if (fs.existsSync(safeFile) && fs.lstatSync(safeFile).isSymbolicLink()) {
          parseErrorCount += 1;
          continue;
        }
        const parsed = parseSubmissionFile(filePath);
        if (parsed.parseStatus === "PARSE_ERROR") {
          parseErrorCount += 1;
        } else {
          const textBody = (parsed.extractedText || "").trim().slice(0, 1400);
          if (textBody) {
            parseSuccessCount += 1;
            const anonName = redactPathStudentName(filePath, stu.fullName, anonymousToken, peerNames);
            parsedOkSnippets.push(
              `[Tệp ${anonName} (${parsed.subjectType})]\n${anonymizeSpckText(
                textBody,
                stu.fullName,
                anonymousToken,
                peerNames
              )}`
            );
          } else {
            parseErrorCount += 1;
          }
        }
      } catch {
        parseErrorCount += 1;
      }
    }

    // Build real multimodal image evidence BEFORE summary & PARSE_ERROR guards so
    // prompt counts and zero-evidence checks reflect ONLY actual usable evidence sent to Gemini.
    const seenShotKeys = new Set<string>();
    const candidateScreenshots: string[] = [];
    for (const rawShot of [...folderScan.imageFiles, ...validDbScreenshots]) {
      const trimmed = String(rawShot || "").trim();
      if (!trimmed || /default-spck-thumbnail\.png$/i.test(trimmed)) continue;
      const resolved = path.resolve(trimmed);
      const key = process.platform === "win32" ? resolved.toLowerCase() : resolved;
      if (seenShotKeys.has(key)) continue;
      seenShotKeys.add(key);
      candidateScreenshots.push(trimmed);
    }

    const imageParts = buildMultimodalImageParts(
      trustedThumbnailPath || undefined,
      candidateScreenshots
    );
    const hasUsablePass1ImageEvidence = estimateImagePartsDecodedBytes(imageParts) > 0;
    const hasCodeOrLinkEvidence =
      (parseSuccessCount > 0 && parsedOkSnippets.length > 0) ||
      relatedLinks.length > 0 ||
      dbYoutubeUrls.length > 0;

    // Rule 5 PARSE_ERROR Guard: if project files failed to parse and no valid parsed summary, links, or usable images exist, keep all default "Tốt"
    if (
      parseSuccessCount === 0 &&
      parseErrorCount > 0 &&
      !hasCodeOrLinkEvidence &&
      !hasUsablePass1ImageEvidence
    ) {
      skippedCount += 1;
      skipReasons.parseErrorCount += 1;
      skippedStudents.push({
        studentId: stu.studentId,
        fullName: stu.fullName,
        tabName: stu.tabName,
        reason: "PARSE_ERROR",
      });
      byTabName[stu.tabName] = buildDefaultAnnotationsResult(
        stu.studentId,
        structure,
        "PARSE_ERROR",
        "PARSE_ERROR: Tệp dự án không đọc được tự động — giữ mặc định 'Tốt' để GK kiểm tra trực tiếp."
      );
      continue;
    }

    const effectiveScreenshotCount = hasUsablePass1ImageEvidence
      ? Math.max(candidateScreenshots.length, imageParts.length)
      : 0;
    const prelim = buildPreliminaryProjectSummary(
      allCandidateFiles,
      stu.fullName,
      anonymousToken,
      peerNames,
      folderPath || undefined,
      {
        youtubeCount: dbYoutubeUrls.length,
        screenshotCount: effectiveScreenshotCount,
      }
    );

    const scorableCriteria: DemoRubricCriterionRow[] = [];
    for (const row of structure.criteriaRows) {
      if (row.scorability === "AI_PRODUCT_SCORABLE") {
        scorableCriteria.push(row);
      } else if (row.scorability === "CONDITIONAL_SLIDE" && hasSlideFileOrLink) {
        scorableCriteria.push(row);
      } else if (
        row.scorability === "CONDITIONAL_VIDEO_OR_LINK" &&
        hasVideoOrExperienceLink
      ) {
        scorableCriteria.push(row);
      }
    }

    const linksSummary = relatedLinks
      .map(
        (l) =>
          `- ${anonymizeSpckText(
            l.name,
            stu.fullName,
            anonymousToken,
            peerNames
          )}: ${sanitizeRelatedLinkUrlForPrompt(
            l.url,
            stu.fullName,
            anonymousToken,
            peerNames
          )}`
      )
      .join("\n");

    const youtubeLinksSummary = dbYoutubeUrls
      .map(
        (u) =>
          `- YouTube Demo: ${sanitizeRelatedLinkUrlForPrompt(
            u,
            stu.fullName,
            anonymousToken,
            peerNames
          )}`
      )
      .join("\n");

    const promptSections = [
      `MÃ HỌC VIÊN ẨN DANH: ${anonymousToken}`,
      `MÃ LỚP / CHỦ ĐỀ KHÓA HỌC: ${normalizedClassId} (${courseProfile})`,
      trustedDbRec?.projectTitle
        ? `TÊN DỰ ÁN: ${anonymizeSpckText(
            trustedDbRec.projectTitle,
            stu.fullName,
            anonymousToken,
            peerNames
          )}`
        : "",
      `TRẠNG THÁI TƯ LIỆU: Slide=${hasSlideFileOrLink ? "CÓ" : "CHƯA CÓ"}; Video/Link trải nghiệm=${
        hasVideoOrExperienceLink ? "CÓ" : "CHƯA CÓ"
      }; Ảnh giao diện=${effectiveScreenshotCount}`,
      linksSummary ? `CÁC ĐƯỜNG DẪN LIÊN QUAN:\n${linksSummary}` : "",
      youtubeLinksSummary ? `VIDEO DEMO YOUTUBE:\n${youtubeLinksSummary}` : "",
      `TÓM TẮT CẤU TRÚC DỰ ÁN:\n${prelim.summaryText}`,
      parsedOkSnippets.length > 0
        ? `TRÍCH ĐOẠN MÃ NGUỒN / TÀI NGUYÊN (ĐÃ ẨN DANH):\n${parsedOkSnippets
            .slice(0, 6)
            .join("\n---\n")
            .slice(0, 5200)}`
        : "",
      `DANH SÁCH TIÊU CHÍ SẢN PHẨM CẦN AI ĐÁNH GIÁ NHÁP (${scorableCriteria.length} tiêu chí):`,
      ...scorableCriteria.map(
        (c) => `- Row ${c.rowNumber} [${c.categoryLabel}, Tối đa ${c.maxPoints}đ]: ${c.content}`
      ),
    ]
      .filter(Boolean)
      .join("\n\n");

    const systemInstruction = `Bạn là Trợ lý Ban Giám Khảo (BGK) buổi Demo Sản Phẩm Cuối Khóa tại MindX Technology School.
Nhiệm vụ của bạn gồm 2 việc:
1. Chấm nháp các tiêu chí SẢN PHẨM/MÃ NGUỒN trong danh sách được giao (dựa strictly vào bằng chứng code, asset, giao diện, đường dẫn có thật của học viên ${anonymousToken}):
   - Chỉ chọn đúng 1 trong 3 giá trị: "Tốt", "Hoàn thành", hoặc "Chưa đạt".
   - Nguyên tắc công bằng & thận trọng: chỉ đánh "Chưa đạt" khi có bằng chứng rõ ràng tính năng/file hoàn toàn không tồn tại hoặc hỏng nặng; nếu đã có triển khai nhưng còn đơn giản/thiếu sâu sắc hoặc cần kiểm tra thêm khi chạy thật thì chọn "Hoàn thành"; đạt rõ yêu cầu thì chọn "Tốt".
   - Mỗi tiêu chí viết evidenceNote thật ngắn gọn (1 câu <= 18 từ) chỉ rõ tên hàm/file/nhân vật/màn hình quan sát được (KHÔNG thêm nhãn "[AI gợi ý: ...]" hay "AI gợi ý:" ở đầu câu).
2. Gợi ý 2 đến 3 CÂU HỎI VẤN ĐÁP THỰC TẾ, HAY & ĐÚNG TRỌNG TÂM DỰ ÁN cho Giám khảo hỏi trực tiếp học viên khi con demo:
   - Câu hỏi phải gắn cụ thể với đúng sản phẩm học viên làm (hỏi về cơ chế/luồng chạy, xử lý lỗi thực tế khi gặp tình huống bất ngờ, hoặc hướng nâng cấp tính năng cụ thể — KHÔNG hỏi lý thuyết suông).
   - Mỗi mục ghi theo mẫu: "Hỏi: [Câu hỏi cụ thể gắn tên màn hình/hàm/luật chơi] -> Gợi ý đáp án mong đợi: [1 câu ngắn]" (KHÔNG thêm nhãn "[AI gợi ý]" hay "Gợi ý của AI:" ở đầu câu).
   - TUYỆT ĐỐI không nhắc tên thật học viên (chỉ gọi "con" hoặc "học viên").

TRẢ VỀ DUY NHẤT JSON HỢP LỆ THEO ĐỊNH DẠNG:
{
  "criteria": [
    { "rowNumber": 8, "rating": "Tốt", "evidenceNote": "..." }
  ],
  "bgkQuestions": [
    "Hỏi: ... -> Gợi ý đáp án mong đợi: ...",
    "Hỏi: ... -> Gợi ý đáp án mong đợi: ..."
  ]
}`;

    if ((!hasCodeOrLinkEvidence && !hasUsablePass1ImageEvidence) || scorableCriteria.length === 0) {
      const skipReason: "PARSE_ERROR" | "NO_PROJECT_EVIDENCE" =
        !hasCodeOrLinkEvidence && !hasUsablePass1ImageEvidence && parseErrorCount > 0
          ? "PARSE_ERROR"
          : "NO_PROJECT_EVIDENCE";
      skippedCount += 1;
      if (skipReason === "PARSE_ERROR") {
        skipReasons.parseErrorCount += 1;
      } else {
        skipReasons.noEvidenceCount += 1;
      }
      skippedStudents.push({
        studentId: stu.studentId,
        fullName: stu.fullName,
        tabName: stu.tabName,
        reason: skipReason,
      });
      byTabName[stu.tabName] = buildDefaultAnnotationsResult(
        stu.studentId,
        structure,
        skipReason,
        skipReason === "PARSE_ERROR"
          ? "PARSE_ERROR: Tệp dự án không đọc được tự động và không có ảnh hợp lệ — giữ mặc định 'Tốt' để GK kiểm tra trực tiếp."
          : "Chưa có mã nguồn, đường dẫn hoặc ảnh hợp lệ để chấm tự động — GK tự chấm trực tiếp."
      );
      continue;
    }

    try {
      if (liveGeminiCallCount > 0 && interStudentDelayMs > 0) {
        await sleepAbortable(interStudentDelayMs, params._testRetryOptions?.shouldAbort);
      }

      // Checkpoint 2 (P1-4): Re-verify ownership immediately BEFORE invoking AI
      // (catches any drift during disk read or inter-student delay).
      const preAiSnapshot = await loadDemoOwnershipSnapshot({
        classId: normalizedClassId,
        studentTabs: params.studentTabs,
        localClassFolderPath: params.localClassFolderPath,
        checkAborted,
        retryOptions: params._testRetryOptions,
      });
      if (
        hasStudentOwnershipDrifted(stu.studentId, preReadSnapshot, preAiSnapshot) ||
        hasStudentOwnershipDrifted(stu.studentId, initialSnapshot, preAiSnapshot)
      ) {
        recordStudentOwnershipDrift(stu, "ownership_changed_before_ai_call");
        continue;
      }

      liveGeminiCallCount += 1;

      const pass1RetryConfig: GeminiRetryOptions = {
        maxRetries: 5,
        baseDelayMs: 2000,
        maxDelayMs: 12000,
        ...params._testRetryOptions,
        label: `demo-scorer:${normalizedClassId}/${anonymousToken}`,
      };

      const pass1AiResult = await invokeStudentDemoPreScore({
        stu,
        anonymousToken,
        promptSections,
        systemInstruction,
        scorableCriteria,
        hasSlideFileOrLink,
        hasVideoOrExperienceLink,
        imageParts,
        retryConfig: pass1RetryConfig,
      });

      // Checkpoint 3a (P1-4): Re-verify ownership immediately AFTER Pass 1 AI response.
      // If ownership changed while AI was running, discard the stale AI result cleanly!
      const postAiSnapshot = await loadDemoOwnershipSnapshot({
        classId: normalizedClassId,
        studentTabs: params.studentTabs,
        localClassFolderPath: params.localClassFolderPath,
        checkAborted,
        retryOptions: params._testRetryOptions,
      });
      if (
        hasStudentOwnershipDrifted(stu.studentId, preAiSnapshot, postAiSnapshot) ||
        hasStudentOwnershipDrifted(stu.studentId, initialSnapshot, postAiSnapshot)
      ) {
        recordStudentOwnershipDrift(stu, "ownership_changed_during_ai_pass1");
        continue;
      }

      byTabName[stu.tabName] = pass1AiResult;
      preScoredCount += 1;
    } catch (err) {
      if (
        isDemoSheetOwnershipReadError(err) ||
        isDemoSheetOwnershipDriftError(err) ||
        checkAborted() ||
        /dừng khẩn cấp|đã dừng tác vụ/i.test(err instanceof Error ? err.message : String(err))
      ) {
        throw err;
      }
      const isUnscoredError = err instanceof DemoSheetAiUnscoredError;
      const safeErrSummary = isUnscoredError
        ? err.safeSummary
        : summarizeSafeGeminiErrorForLog(err);
      const isTransient = !isUnscoredError && isTransientGeminiError(err);
      if (isTransient && recoveryPassEnabled) {
        console.warn(
          `[spck-demo-sheet-scorer] AI pre-score pass-1 transient failure (queued for recovery) for ${normalizedClassId}/${anonymousToken}: ${safeErrSummary}`
        );
        transientRetryQueue.push({
          stu,
          anonymousToken,
          promptSections,
          systemInstruction,
          scorableCriteria,
          hasSlideFileOrLink,
          hasVideoOrExperienceLink,
          imageParts,
          hasCodeOrLinkEvidence,
          pass1ErrorSummary: safeErrSummary,
          expectedSnapshot: preReadSnapshot,
        });
      } else {
        console.warn(
          `[spck-demo-sheet-scorer] AI pre-score fallback for ${normalizedClassId}/${anonymousToken}: ${safeErrSummary}`
        );
        skippedCount += 1;
        skipReasons.aiErrorCount += 1;
        skippedStudents.push({
          studentId: stu.studentId,
          fullName: stu.fullName,
          tabName: stu.tabName,
          reason: "AI_ERROR",
          errorSummary: safeErrSummary,
        });
        byTabName[stu.tabName] = buildDefaultAnnotationsResult(
          stu.studentId,
          structure,
          "AI_ERROR",
          isUnscoredError
            ? "Chưa có tiêu chí hợp lệ được chấm tự động — giữ mặc định 'Tốt' để GK chấm trực tiếp."
            : "Chưa chấm nháp tự động — giữ mặc định 'Tốt' để GK chấm trực tiếp."
        );
      }
    }
  }

  // Pass 2 Recovery: after the full class pass, retry students who hit transient 503/429/network errors,
  // automatically dropping heavy images (> 1.5 MB) to lightweight text-only/light fallback — and skipping
  // Gemini cleanly whenever dropping heavy images leaves zero usable evidence.
  if (transientRetryQueue.length > 0 && recoveryPassEnabled) {
    if (checkAborted()) {
      throw new Error(
        "Đã dừng tác vụ tạo Google Trang tính chấm điểm Demo theo lệnh Dừng khẩn cấp (Stop Bot)."
      );
    }

    const preparedRecoveryQueue = transientRetryQueue.map((item) => ({
      item,
      recoveryImg: selectRecoveryImageParts({
        imageParts: item.imageParts,
        hasCodeOrLinkEvidence: item.hasCodeOrLinkEvidence,
        thresholdBytes: params._testRetryOptions?.heavyImageFallbackThresholdBytes,
      }),
    }));

    const hasAnyRetryableInPass2 = preparedRecoveryQueue.some(
      (entry) => entry.recoveryImg.hasRemainingEvidence
    );

    if (hasAnyRetryableInPass2) {
      const recoveryCooldownMs =
        params._testRetryOptions?.recoveryCooldownMs ??
        (params._testAiScorerOverride ? 0 : 5000);
      if (recoveryCooldownMs > 0) {
        await sleepAbortable(recoveryCooldownMs, params._testRetryOptions?.shouldAbort);
      }
    }

    const pass1ConfiguredMaxRetries =
      typeof params._testRetryOptions?.maxRetries === "number" &&
      Number.isFinite(params._testRetryOptions.maxRetries)
        ? params._testRetryOptions.maxRetries
        : 5;
    const recoveryMaxRetries =
      typeof params._testRetryOptions?.recoveryMaxRetries === "number" &&
      Number.isFinite(params._testRetryOptions.recoveryMaxRetries)
        ? Math.max(0, Math.floor(params._testRetryOptions.recoveryMaxRetries))
        : Math.min(2, Math.max(0, Math.floor(pass1ConfiguredMaxRetries)));

    let pass2GeminiCallCount = 0;
    for (let qIdx = 0; qIdx < preparedRecoveryQueue.length; qIdx++) {
      if (checkAborted()) {
        throw new Error(
          "Đã dừng tác vụ tạo Google Trang tính chấm điểm Demo theo lệnh Dừng khẩn cấp (Stop Bot)."
        );
      }

      const { item, recoveryImg } = preparedRecoveryQueue[qIdx];
      if (!recoveryImg.hasRemainingEvidence) {
        const safeNoEvidenceSummary = item.pass1ErrorSummary
          ? `${item.pass1ErrorSummary}; heavy_image_no_fallback_evidence`
          : "heavy_image_no_fallback_evidence";
        console.warn(
          `[spck-demo-sheet-scorer] AI pre-score pass-2 skipped (no evidence left after heavy-image drop) for ${normalizedClassId}/${item.anonymousToken}: ${safeNoEvidenceSummary}`
        );
        skippedCount += 1;
        skipReasons.aiErrorCount += 1;
        skippedStudents.push({
          studentId: item.stu.studentId,
          fullName: item.stu.fullName,
          tabName: item.stu.tabName,
          reason: "AI_ERROR",
          errorSummary: safeNoEvidenceSummary,
        });
        byTabName[item.stu.tabName] = buildDefaultAnnotationsResult(
          item.stu.studentId,
          structure,
          "AI_ERROR",
          "Chưa chấm nháp tự động (ảnh > 1,5 MB và không có mã nguồn để chấm bù) — giữ mặc định 'Tốt' để GK chấm trực tiếp."
        );
        continue;
      }

      if (pass2GeminiCallCount > 0 && interStudentDelayMs > 0) {
        await sleepAbortable(interStudentDelayMs, params._testRetryOptions?.shouldAbort);
      }

      // Checkpoint 3b (P1-4): Re-verify ownership BEFORE re-invoking AI in Pass 2 recovery.
      const prePass2Snapshot = await loadDemoOwnershipSnapshot({
        classId: normalizedClassId,
        studentTabs: params.studentTabs,
        localClassFolderPath: params.localClassFolderPath,
        checkAborted,
        retryOptions: params._testRetryOptions,
      });
      if (
        hasStudentOwnershipDrifted(item.stu.studentId, item.expectedSnapshot, prePass2Snapshot) ||
        hasStudentOwnershipDrifted(item.stu.studentId, initialSnapshot, prePass2Snapshot)
      ) {
        recordStudentOwnershipDrift(item.stu, "ownership_changed_before_ai_pass2");
        continue;
      }

      pass2GeminiCallCount += 1;

      const pass2RetryConfig: GeminiRetryOptions = {
        maxRetries: recoveryMaxRetries,
        baseDelayMs: params._testRetryOptions?.baseDelayMs ?? 2000,
        maxDelayMs: params._testRetryOptions?.maxDelayMs ?? 12000,
        maxRetryHintMs: params._testRetryOptions?.maxRetryHintMs,
        shouldAbort: params._testRetryOptions?.shouldAbort,
        label: `demo-scorer-p2:${normalizedClassId}/${item.anonymousToken}`,
      };

      try {
        const pass2AiResult = await invokeStudentDemoPreScore({
          stu: item.stu,
          anonymousToken: item.anonymousToken,
          promptSections: item.promptSections,
          systemInstruction: item.systemInstruction,
          scorableCriteria: item.scorableCriteria,
          hasSlideFileOrLink: item.hasSlideFileOrLink,
          hasVideoOrExperienceLink: item.hasVideoOrExperienceLink,
          imageParts: recoveryImg.parts,
          retryConfig: pass2RetryConfig,
        });

        // Checkpoint 3c (P1-4): Re-verify ownership immediately AFTER Pass 2 AI response.
        const postPass2Snapshot = await loadDemoOwnershipSnapshot({
          classId: normalizedClassId,
          studentTabs: params.studentTabs,
          localClassFolderPath: params.localClassFolderPath,
          checkAborted,
          retryOptions: params._testRetryOptions,
        });
        if (
          hasStudentOwnershipDrifted(item.stu.studentId, prePass2Snapshot, postPass2Snapshot) ||
          hasStudentOwnershipDrifted(item.stu.studentId, initialSnapshot, postPass2Snapshot)
        ) {
          recordStudentOwnershipDrift(item.stu, "ownership_changed_during_ai_pass2");
          continue;
        }

        byTabName[item.stu.tabName] = pass2AiResult;
        preScoredCount += 1;
        recoveredInSecondPassCount += 1;
        if (recoveryImg.droppedHeavyImages && recoveryImg.parts.length === 0) {
          textOnlyFallbackCount += 1;
        }
      } catch (err2) {
        if (
          isDemoSheetOwnershipReadError(err2) ||
          isDemoSheetOwnershipDriftError(err2) ||
          checkAborted() ||
          /dừng khẩn cấp|đã dừng tác vụ/i.test(err2 instanceof Error ? err2.message : String(err2))
        ) {
          throw err2;
        }
        const isUnscoredError2 = err2 instanceof DemoSheetAiUnscoredError;
        const safeErr2 = isUnscoredError2
          ? err2.safeSummary
          : summarizeSafeGeminiErrorForLog(err2);
        console.warn(
          `[spck-demo-sheet-scorer] AI pre-score fallback (after recovery pass) for ${normalizedClassId}/${item.anonymousToken}: ${safeErr2}`
        );
        skippedCount += 1;
        skipReasons.aiErrorCount += 1;
        skippedStudents.push({
          studentId: item.stu.studentId,
          fullName: item.stu.fullName,
          tabName: item.stu.tabName,
          reason: "AI_ERROR",
          errorSummary: safeErr2,
        });
        byTabName[item.stu.tabName] = buildDefaultAnnotationsResult(
          item.stu.studentId,
          structure,
          "AI_ERROR",
          isUnscoredError2
            ? "Chưa có tiêu chí hợp lệ được chấm tự động — giữ mặc định 'Tốt' để GK chấm trực tiếp."
            : "Chưa chấm nháp tự động — giữ mặc định 'Tốt' để GK chấm trực tiếp."
        );
      }
    }
  }

  // Final reconciliation pass (P1-4): if an earlier student's ownership drifted AFTER their own turn
  // (e.g., stuA was scored at idx=0 and reassigned while stuB was scored at idx=1), invalidate stuA's
  // stale result right here so even direct callers of `generateDemoSheetAiPreScoresForClass` never receive
  // stale AI scores alongside `ownershipDriftStudentIds`.
  if (params.studentTabs.length > 1 && preScoredCount > 0) {
    const finalSnapshot = await loadDemoOwnershipSnapshot({
      classId: normalizedClassId,
      studentTabs: params.studentTabs,
      localClassFolderPath: params.localClassFolderPath,
      checkAborted,
      retryOptions: params._testRetryOptions,
    });
    for (const stu of params.studentTabs) {
      if (ownershipDriftStudentIds.has(stu.studentId)) continue;
      if (hasStudentOwnershipDrifted(stu.studentId, initialSnapshot, finalSnapshot)) {
        const prevEntry = byTabName[stu.tabName];
        const wasAlreadyScored = Boolean(prevEntry && !prevEntry.skippedReason);
        if (wasAlreadyScored) {
          preScoredCount = Math.max(0, preScoredCount - 1);
          recordStudentOwnershipDrift(stu, "ownership_changed_after_student_scored");
        } else {
          ownershipDriftStudentIds.add(stu.studentId);
        }
      }
    }
  }

  return {
    byTabName,
    preScoredCount,
    skippedCount,
    skipReasons,
    skippedStudents,
    recoveredInSecondPassCount,
    textOnlyFallbackCount,
    ownershipDriftStudentIds: Array.from(ownershipDriftStudentIds),
    initialOwnershipSnapshot: initialSnapshot,
  };
}
