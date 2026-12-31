import fs from "node:fs";
import path from "node:path";
import AdmZip from "adm-zip";
import { BrowserManager } from "./browser-manager";
import { authService } from "./auth";
import { LmsHelpers } from "./lms-helpers";
import { SELECTORS } from "./selectors";
import { createNetworkInterceptor } from "./network-interceptor";
import { ScoreScraper, type ClassScoreMatrixResult, type StudentScoreCell } from "./scrape-scores";
import {
  getDb,
  homeworkSubmissionRepo,
  scoreMatrixRepo,
  studentRepo,
  jobLogRepo,
  calculateSha256,
  computeLmsAttachmentsFingerprint,
  hasVerifiableLmsVersionMeta,
  isResubmissionStatusTransition,
  normalizeLmsAttachmentsFingerprint,
  normalizeLmsSubmissionStatus,
  normalizeLmsSubmittedAt,
  normalizeLmsSubmittedCount,
  isRoboticsClassCode,
  type HomeworkSubmissionRecord,
} from "../db/sqlite";
import { isAuthorizedManualParseErrorRecord } from "../lms/lms-homework-grade-helpers";
import { assertPathAllowed } from "../security/path-allowlist";
import { parseSubmissionFile, type ParsedSubmissionContent } from "../file-parsers";
import { config } from "../config";
import {
  NATIVE_GLOBAL_FETCH,
  fetchMindxResourceBuffer,
  fetchMindxResourceJson,
  isLmsApiReadEnabled,
  isLmsAuthFailureError,
  isLmsTransientAuthError,
  isQueueStoppedError,
  lmsHttpClient,
} from "../lms/lms-http-client";
import { resolveKnownLmsClassId } from "../lms/lms-class-id-store";
import { isValidLmsClassObjectId } from "../lms/lms-class-url";
import { normalizeVietnameseName } from "../utils/vietnamese-match";
import {
  classifySubmissionAttachments,
  isDedicatedCheckpointColumn,
  resolveCheckpointColumnStage,
  resolveTargetMatrixColumn,
  stripMindxUploadTimestampPrefix,
} from "../checkpoint/checkpoint-column-resolver";

const MAX_SINGLE_ATTACHMENT_DOWNLOAD_BYTES = 25 * 1024 * 1024; // 25 MB safety cap

function isPreservableAuthorizedManualParseError(
  rec: HomeworkSubmissionRecord | null | undefined
): boolean {
  if (!rec || rec.parseStatus !== "PARSE_ERROR") return false;
  if (
    rec.status !== "APPROVED" &&
    rec.status !== "VERIFIED" &&
    rec.status !== "PENDING_VERIFICATION"
  ) {
    return false;
  }
  return isAuthorizedManualParseErrorRecord(
    { ...rec, status: "APPROVED" },
    rec.decision === "REDO" ? "REDO" : "GRADE"
  );
}

function runImmediateDbTx<T>(fn: () => T): T {
  const db = getDb();
  if (typeof (db as any)?.transaction !== "function") {
    return fn();
  }
  const tx = db.transaction(fn);
  return db.inTransaction ? tx() : tx.immediate();
}

function evaluateExistingSubmissionVersionState(
  latestExisting: HomeworkSubmissionRecord | undefined,
  cand: {
    lmsSubmittedCount: number | null;
    lmsSubmittedAt: string | null;
    lmsAttachmentsFingerprint: string | null;
    lmsSubmissionStatus: string | null;
    taskStatus?: string;
  }
) {
  // Shared LMS version drift evaluation for both empty-attachment and file-attached re-downloads.
  // NEVER treat normal post-write status transition (`SUBMITTED -> MARKED`) on the same submission as drift!
  const existingCountNorm = normalizeLmsSubmittedCount(latestExisting?.lmsSubmittedCount);
  const existingAtNorm = normalizeLmsSubmittedAt(latestExisting?.lmsSubmittedAt);
  const existingFpNorm = normalizeLmsAttachmentsFingerprint(
    latestExisting?.lmsAttachmentsFingerprint
  );
  const existingLmsStatusNorm = normalizeLmsSubmissionStatus(
    latestExisting?.lmsSubmissionStatus
  );
  const hasExistingVersionMeta = hasVerifiableLmsVersionMeta(latestExisting);
  const lmsVersionChanged =
    Boolean(latestExisting) &&
    ((existingCountNorm !== null &&
      cand.lmsSubmittedCount !== null &&
      existingCountNorm !== cand.lmsSubmittedCount) ||
      (existingAtNorm !== null &&
        cand.lmsSubmittedAt !== null &&
        existingAtNorm !== cand.lmsSubmittedAt) ||
      (existingFpNorm !== null &&
        cand.lmsAttachmentsFingerprint !== null &&
        existingFpNorm !== cand.lmsAttachmentsFingerprint) ||
      isResubmissionStatusTransition(existingLmsStatusNorm, cand.lmsSubmissionStatus));
  const wasRedoNowResubmitted =
    latestExisting?.status === "VERIFIED" &&
    latestExisting?.decision === "REDO" &&
    cand.taskStatus === "SUBMITTED_UNGRADED";
  return {
    existingCountNorm,
    existingAtNorm,
    existingFpNorm,
    existingLmsStatusNorm,
    hasExistingVersionMeta,
    lmsVersionChanged,
    wasRedoNowResubmitted,
  };
}

export interface DownloadSubmissionsOptions {
  classId: string;
  classCode: string;
  sessionId: string;
  lessonId?: string;
  lessonKind?: "CHECKPOINT" | "HOMEWORK";
  sessionNumber?: number;
  studentId?: string; // Optional: download for a single student
  submissionId?: string; // Optional: download for a single specific submission/task
  forceScrapeMatrix?: boolean;
}

export interface DownloadedSubmissionItem {
  submissionId: string;
  studentId: string;
  fullName: string;
  lessonId: string;
  sessionId: string;
  originalFileName: string;
  localFilePath: string;
  fileHash: string;
  parseStatus: "PARSED" | "PARSE_ERROR";
  parseErrorReason: string | null;
  parsedContent?: ParsedSubmissionContent;
  success: boolean;
  error?: string;
}

export interface DownloadSubmissionsBatchResult {
  success: boolean;
  classId: string;
  classCode: string;
  sessionId: string;
  lessonId: string;
  totalCandidates: number;
  downloadedCount: number;
  parsedCount: number;
  parseErrorCount: number;
  failedCount: number;
  items: DownloadedSubmissionItem[];
  error?: string;
}

/**
 * Sanitizes a path segment (classId, lessonId, submissionId, fileName) to prevent
 * directory traversal (`..`, `/`, `\`) when building `./temp_submissions/...`.
 */
export function sanitizePathSegment(raw: string, fallback = "unknown"): string {
  const base = path.basename(String(raw || "").trim());
  const cleaned = base.replace(/[^a-zA-Z0-9._-]/g, "_").replace(/^\.+/, "");
  return cleaned || fallback;
}

function getTempSubmissionsRoot(): string {
  const override = process.env.MINDX_TEMP_SUBMISSIONS_DIR?.trim();
  const root = override ? path.resolve(override) : path.join(process.cwd(), "temp_submissions");
  return assertPathAllowed(root);
}

/**
 * Builds the canonical allowlisted local file path for a downloaded homework submission:
 * `./temp_submissions/{classId}/{lessonId}/{submissionId}_{fileName}`
 */
export function buildSubmissionFilePath(params: {
  classId: string;
  lessonId: string;
  submissionId: string;
  fileName: string;
}): string {
  const safeClass = sanitizePathSegment(params.classId.toUpperCase(), "CLASS");
  const safeLesson = sanitizePathSegment(params.lessonId, "LESSON");
  const safeSubId = sanitizePathSegment(params.submissionId, "SUB");
  const safeFile = sanitizePathSegment(params.fileName, "submission.bin");

  const tempRoot = getTempSubmissionsRoot();
  const lessonDir = assertPathAllowed(
    path.join(/*turbopackIgnore: true*/ tempRoot, safeClass, safeLesson)
  );
  const fullPath = assertPathAllowed(
    path.join(/*turbopackIgnore: true*/ lessonDir, `${safeSubId}_${safeFile}`)
  );
  return fullPath;
}

/**
 * Builds the allowlisted companion directory where multi-file submissions store their clean extracted files
 * (e.g. `main.ipynb` alongside `car-sales-data.csv` for isolated Python execution verification).
 */
export function buildSubmissionExtractedDir(params: {
  classId: string;
  lessonId: string;
  submissionId: string;
}): string {
  const safeClass = sanitizePathSegment(params.classId.toUpperCase(), "CLASS");
  const safeLesson = sanitizePathSegment(params.lessonId, "LESSON");
  const safeSubId = sanitizePathSegment(params.submissionId, "SUB");

  const tempRoot = getTempSubmissionsRoot();
  const extractedDir = assertPathAllowed(
    path.join(/*turbopackIgnore: true*/ tempRoot, safeClass, safeLesson, `${safeSubId}_files`)
  );
  return extractedDir;
}

/**
 * Builds a deterministic ZIP buffer from downloaded files (fixed epoch date + sorted order)
 * so identical student files always yield the exact same SHA-256 `fileHash`.
 */
export function buildDeterministicSubmissionZipBuffer(
  files: Array<{ entryName: string; buffer: Buffer }>
): Buffer {
  const zip = new AdmZip();
  const fixedDate = new Date(Date.UTC(2026, 0, 1, 0, 0, 0));
  const sorted = [...files].sort((a, b) => a.entryName.localeCompare(b.entryName));
  for (const item of sorted) {
    zip.addFile(item.entryName, item.buffer);
    const entry = zip.getEntry(item.entryName);
    if (entry && entry.header) {
      entry.header.time = fixedDate;
    }
  }
  return zip.toBuffer();
}

export class SubmissionDownloader {
  /**
   * Downloads valid homework or Checkpoint (CP1/CP2) submissions for a selected lesson/session on MindX LMS,
   * supports multi-file attachments via MindX LMS `get-presigned-url`, detects dataset-only upload mistakes,
   * locks `submissionId -> studentId -> localFilePath -> fileHash` into SQLite immediately,
   * and parses the downloaded file(s) via Multi-Subject File Parser Engine.
   */
  public static async downloadLessonSubmissions(
    options: DownloadSubmissionsOptions
  ): Promise<DownloadSubmissionsBatchResult> {
    const classId = String(options.classId || "").trim().toUpperCase();
    const classCode = String(options.classCode || "").trim().toUpperCase();
    const sessionId = String(options.sessionId || "").trim();
    const jobId = `download_subs_${classCode}_${sessionId}_${Date.now()}`;

    if (!classId || !classCode || classId !== classCode) {
      throw new Error(
        `[SubmissionDownloader] Mã định danh lớp không khớp (classId='${classId}' !== classCode='${classCode}'). Đã chặn thao tác.`
      );
    }

    const escapedClassId = classId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const exactSessionRegex = new RegExp(`^${escapedClassId}_SESS_(\\d+)$`, "i");
    const sessionMatch = sessionId.match(exactSessionRegex);
    if (!sessionMatch) {
      throw new Error(
        `[SubmissionDownloader] Mã buổi học '${sessionId}' không thuộc đúng lớp '${classId}' (Yêu cầu ${classId}_SESS_XX).`
      );
    }

    const parsedSessionNumber = parseInt(sessionMatch[1], 10);
    if (
      typeof options.sessionNumber === "number" &&
      options.sessionNumber !== parsedSessionNumber
    ) {
      throw new Error(
        `[SubmissionDownloader] Mâu thuẫn số buổi học: sessionId='${sessionId}' là Buổi ${parsedSessionNumber}, nhưng sessionNumber=${options.sessionNumber}.`
      );
    }
    const derivedSessionNumber = parsedSessionNumber;

    if (typeof isRoboticsClassCode === "function" && isRoboticsClassCode(classCode)) {
      const robMsg = `Lớp Robotics '${classCode}' kiểm tra trên giấy (giáo viên tự nhập điểm), không có bài nộp trực tuyến trên LMS.`;
      return {
        success: false,
        classId,
        classCode,
        sessionId,
        lessonId: options.lessonId || "",
        totalCandidates: 0,
        downloadedCount: 0,
        parsedCount: 0,
        parseErrorCount: 0,
        failedCount: 0,
        items: [],
        error: robMsg,
      };
    }

    jobLogRepo.add({
      jobId,
      jobType: "DOWNLOAD_SUBMISSIONS",
      classId,
      sessionId,
      level: "INFO",
      message: `Bắt đầu lọc và tải bài nộp cho lớp ${classCode} (${sessionId}, Buổi ${derivedSessionNumber})...`,
    });

    try {
      // 1. Obtain fresh score matrix from LMS before filtering candidates so newly submitted work is always discovered
      let matrix: ClassScoreMatrixResult | null = null;
      const liveVersionBySubId = new Map<
        string,
        {
          submittedCount: number | null;
          submittedAt: string | null;
          attachmentsFingerprint: string | null;
          status: string | null;
        }
      >();
      const recordLiveSubmissionVersions = (submissionsList: any[] | undefined) => {
        if (!Array.isArray(submissionsList)) return;
        for (const sub of submissionsList) {
          if (!sub || typeof sub !== "object") continue;
          const sid = String(sub.id ?? "").trim();
          if (!sid) continue;
          liveVersionBySubId.set(sid, {
            submittedCount: normalizeLmsSubmittedCount(sub.submittedCount),
            submittedAt: normalizeLmsSubmittedAt(sub.submittedAt),
            attachmentsFingerprint: computeLmsAttachmentsFingerprint(sub.content?.attachments),
            status: normalizeLmsSubmissionStatus(sub.status),
          });
        }
      };

      if (
        options.forceScrapeMatrix !== false &&
        typeof ScoreScraper?.scrapeClassScores === "function"
      ) {
        try {
          matrix = await ScoreScraper.scrapeClassScores(classCode);
        } catch (scrapeErr: any) {
          const msg = scrapeErr instanceof Error ? scrapeErr.message : String(scrapeErr);
          if (isQueueStoppedError(scrapeErr)) {
            throw scrapeErr;
          }
          if (!/Must use synthetic cache/i.test(msg)) {
            throw scrapeErr;
          }
        }
      }

      if (!matrix && typeof scoreMatrixRepo?.findByClass === "function") {
        const cached = scoreMatrixRepo.findByClass(classId);
        if (cached && cached.matrix && cached.matrix.rows?.length > 0) {
          matrix = cached.matrix as ClassScoreMatrixResult;
        }
      }

      if (
        !matrix &&
        options.forceScrapeMatrix === false &&
        isLmsApiReadEnabled() &&
        !isRoboticsClassCode(classCode)
      ) {
        try {
          const known = resolveKnownLmsClassId(classCode);
          if (known.lmsClassId && isValidLmsClassObjectId(known.lmsClassId)) {
            const subRes = await lmsHttpClient.findStudentSubmissionByClass(
              "TEACHER",
              known.lmsClassId
            );
            const gqlPayload = subRes.submissionGqlData;
            if (gqlPayload) {
              const subClassCode = String(
                gqlPayload?.classCode || gqlPayload?.class?.code || gqlPayload?.class?.name || ""
              )
                .trim()
                .toUpperCase();
              const subClassId = String(
                gqlPayload?.classId || gqlPayload?.class?.id || ""
              ).trim();
              if (
                (subClassCode && subClassCode !== classCode) ||
                (subClassId &&
                  subClassId !== known.lmsClassId &&
                  subClassId.toUpperCase() !== classCode)
              ) {
                throw new Error(
                  `[Integrity Violation] FindStudentSubmissionByClass trả về dữ liệu thuộc lớp khác ('${
                    subClassId || subClassCode
                  }' !== '${known.lmsClassId}').`
                );
              }
              if (Array.isArray(gqlPayload?.submissions)) {
                const mismatchSub = gqlPayload.submissions.find((s: any) => {
                  const cid = String(s?.classId || "").trim();
                  return Boolean(cid) && cid !== known.lmsClassId && cid.toUpperCase() !== classCode;
                });
                if (mismatchSub) {
                  throw new Error(
                    `[Integrity Violation] Phát hiện bài nộp thuộc lớp khác ('${mismatchSub.classId}' !== '${known.lmsClassId}').`
                  );
                }
              }
              recordLiveSubmissionVersions(gqlPayload.submissions);
              if (typeof (ScoreScraper as any)?.buildQuickMatrixFromSubmissionGql === "function") {
                matrix = await (ScoreScraper as any).buildQuickMatrixFromSubmissionGql({
                  classId,
                  classCode,
                  lmsClassId: known.lmsClassId,
                  submissionGqlData: gqlPayload,
                });
              }
            }
          }
        } catch (quickErr: any) {
          if (
            isQueueStoppedError(quickErr) ||
            isLmsAuthFailureError(quickErr) ||
            isLmsTransientAuthError(quickErr) ||
            (quickErr instanceof Error && quickErr.message.includes("Integrity Violation"))
          ) {
            throw quickErr;
          }
        }
      }

      if (!matrix || !matrix.success || !Array.isArray(matrix.columns) || matrix.columns.length === 0) {
        throw new Error(
          matrix?.error || `Không tìm thấy dữ liệu cột bài tập trên LMS cho lớp ${classCode}.`
        );
      }

      // 2. Match target lesson column (handles both regular Homework and Coding Checkpoint CP1=Buổi 5 / CP2=Buổi 9)
      const resolvedCol = resolveTargetMatrixColumn(
        matrix.columns,
        classCode,
        derivedSessionNumber,
        options.lessonId,
        options.lessonKind
      );
      if (resolvedCol.mismatchError) {
        throw new Error(resolvedCol.mismatchError);
      }
      const targetColumn = resolvedCol.column;

      if (!targetColumn) {
        throw new Error(
          `Không tìm thấy cột bài tập/Checkpoint tương ứng với Buổi ${derivedSessionNumber} (${options.lessonId || sessionId}) trong lớp ${classCode}.`
        );
      }

      const lessonId = String(targetColumn.lessonId || targetColumn.columnId);
      // Derive lessonKind strictly from `targetColumn` itself (NOT blindly from `options.lessonKind`,
      // since an explicit `options.lessonId` takes precedence in `resolveTargetMatrixColumn`).
      const resolvedLessonKind: "CHECKPOINT" | "HOMEWORK" =
        isDedicatedCheckpointColumn(targetColumn) ||
        resolveCheckpointColumnStage(targetColumn) !== null
          ? "CHECKPOINT"
          : "HOMEWORK";

      // 3. Filter all valid submissions in the lesson (skipping NOT_SUBMITTED / absent students)
      const candidates: Array<{
        studentId: string;
        fullName: string;
        cell: StudentScoreCell;
        submissionId: string;
        attachments: string[];
        primaryFileName: string;
        displayOriginalFileName: string;
        isDatasetOnlyMistake: boolean;
        taskIndex?: number;
        taskStatus?: string;
        lmsSubmittedCount: number | null;
        lmsSubmittedAt: string | null;
        lmsAttachmentsFingerprint: string | null;
        lmsSubmissionStatus: string | null;
      }> = [];

      const dbRoster =
        typeof studentRepo?.findByClass === "function"
          ? studentRepo.findByClass(classId, false) || []
          : [];
      const dbRosterIds = new Set(dbRoster.map((s) => s.studentId));

      for (const row of matrix.rows) {
        if (options.studentId && row.studentId !== options.studentId) {
          continue;
        }

        // Verify student belongs to this class roster if roster is synced
        if (dbRosterIds.size > 0 && !dbRosterIds.has(row.studentId)) {
          throw new Error(
            `[Integrity Violation] Học viên '${row.fullName}' (${row.studentId}) trong bảng điểm không thuộc danh sách lớp '${classId}'.`
          );
        }

        const cell = row.cells?.[targetColumn.columnId];
        if (!cell) {
          continue;
        }

        const taskEntries =
          Array.isArray(cell.practiceTasks) && cell.practiceTasks.length > 0
            ? cell.practiceTasks
            : cell.submissionId
            ? [
                {
                  submissionId: String(cell.submissionId).trim(),
                  category: "PRACTICE_TASK1",
                  taskIndex: 1,
                  status: cell.status,
                  score: cell.score,
                  attachments: Array.isArray(cell.attachments) ? cell.attachments : [],
                  teacherNote: cell.teacherNote || "",
                  submittedAt: cell.submittedAt || "",
                  submittedCount: cell.submittedCount ?? null,
                  rawLmsStatus: cell.rawLmsStatus,
                },
              ]
            : [];

        for (const task of taskEntries) {
          if (!task || task.status === "NOT_SUBMITTED" || !task.submissionId) {
            continue;
          }

          const submissionId = String(task.submissionId).trim();
          if (options.submissionId && submissionId !== String(options.submissionId).trim()) {
            continue;
          }

          // F11: In batch mode (no explicit studentId/submissionId), preserve submissions already graded on LMS
          // when no unverified local draft exists, so manual LMS grades are never overwritten.
          // Also skip REDO_REQUESTED ("Not resubmitted") in batch mode: MindX LMS locks MARK until the student
          // resubmits (RE_SUBMITTED -> SUBMITTED_UNGRADED), so batch AI grading must not overwrite REDO with GRADE.
          if (!options.studentId && !options.submissionId) {
            if (task.status === "GRADED") {
              const existingLocal = homeworkSubmissionRepo.findBySubmissionId(submissionId);
              if (!existingLocal || existingLocal.status === "VERIFIED") {
                continue;
              }
            } else if (task.status === "REDO_REQUESTED") {
              continue;
            }
          }
          const classified = classifySubmissionAttachments(task.attachments);
          const primaryRawName = classified.primaryFileName
            ? stripMindxUploadTimestampPrefix(classified.primaryFileName)
            : classified.cleanAttachments[0]
            ? stripMindxUploadTimestampPrefix(classified.cleanAttachments[0])
            : `${submissionId}.txt`;
          const cleanDisplayList = classified.cleanAttachments.map((a) =>
            stripMindxUploadTimestampPrefix(a)
          );
          const displayOriginalFileName =
            cleanDisplayList.length > 1
              ? cleanDisplayList.join(", ")
              : cleanDisplayList[0] || primaryRawName;

          const candAttachmentsFp = computeLmsAttachmentsFingerprint(classified.cleanAttachments);
          const liveMeta = liveVersionBySubId.get(submissionId);
          const canMergeLiveMeta = Boolean(
            liveMeta &&
              (liveMeta.attachmentsFingerprint === null ||
                candAttachmentsFp === null ||
                liveMeta.attachmentsFingerprint === candAttachmentsFp)
          );
          const lmsSubmittedCount =
            normalizeLmsSubmittedCount(
              (task as any).submittedCount ?? (cell as any).submittedCount
            ) ?? (canMergeLiveMeta ? liveMeta!.submittedCount : null);
          const lmsSubmittedAt =
            normalizeLmsSubmittedAt(task.submittedAt || cell.submittedAt) ??
            (canMergeLiveMeta ? liveMeta!.submittedAt : null);
          const fallbackRawStatus =
            task.status === "GRADED"
              ? "MARKED"
              : task.status === "REDO_REQUESTED"
              ? "REDO"
              : null;
          const lmsSubmissionStatus =
            normalizeLmsSubmissionStatus(
              (task as any).rawLmsStatus ?? (cell as any).rawLmsStatus
            ) ??
            (canMergeLiveMeta ? liveMeta!.status : null) ??
            fallbackRawStatus;

          candidates.push({
            studentId: row.studentId,
            fullName: row.fullName,
            cell,
            submissionId,
            attachments: classified.cleanAttachments,
            primaryFileName: primaryRawName,
            displayOriginalFileName,
            isDatasetOnlyMistake: classified.isDatasetOnlyMistake,
            taskIndex: typeof task.taskIndex === "number" ? task.taskIndex : undefined,
            taskStatus: task.status,
            lmsSubmittedCount,
            lmsSubmittedAt,
            lmsAttachmentsFingerprint:
              candAttachmentsFp ?? (canMergeLiveMeta ? liveMeta!.attachmentsFingerprint : null),
            lmsSubmissionStatus,
          });
        }
      }

      if (candidates.length === 0) {
        jobLogRepo.add({
          jobId,
          jobType: "DOWNLOAD_SUBMISSIONS",
          classId,
          sessionId,
          level: "WARN",
          message: `Không có học viên nào nộp bài hợp lệ trong ${targetColumn.title} (${lessonId}).`,
        });

        return {
          success: true,
          classId,
          classCode,
          sessionId,
          lessonId,
          totalCandidates: 0,
          downloadedCount: 0,
          parsedCount: 0,
          parseErrorCount: 0,
          failedCount: 0,
          items: [],
        };
      }

      let page: any = null;
      let interceptor: any = null;
      const ensureBrowserReady = async () => {
        if (!page) {
          const browserManager = BrowserManager.getInstance();
          page = await browserManager.getPage();
          interceptor = createNetworkInterceptor(page);
          await authService.ensureAuthenticated("LMS");
        }
        return { page, interceptor };
      };

      const items: DownloadedSubmissionItem[] = [];
      let downloadedCount = 0;
      let parsedCount = 0;
      let parseErrorCount = 0;
      let failedCount = 0;
      let openedDrawerForFallback = false;

      for (const cand of candidates) {
        const isMultiAttachment = cand.attachments.length > 1;
        const targetBundleName = isMultiAttachment
          ? `${sanitizePathSegment(path.parse(cand.primaryFileName).name, "submission")}_bundle.zip`
          : cand.primaryFileName;

        const localFilePath = buildSubmissionFilePath({
          classId,
          lessonId,
          submissionId: cand.submissionId,
          fileName: targetBundleName,
        });
        const companionDir = buildSubmissionExtractedDir({
          classId,
          lessonId,
          submissionId: cand.submissionId,
        });

        try {
          // Fast pre-download ownership check in SQLite before touching files (early abort only;
          // final merge/preservation ALWAYS re-reads latest SQLite state inside an immediate transaction).
          const preDownloadExistingSub = homeworkSubmissionRepo.findBySubmissionId(
            cand.submissionId
          );
          if (
            preDownloadExistingSub &&
            (preDownloadExistingSub.studentId !== cand.studentId ||
              preDownloadExistingSub.classId !== classId ||
              preDownloadExistingSub.sessionId !== sessionId)
          ) {
            throw new Error(
              `[Integrity Violation] submissionId '${cand.submissionId}' đã thuộc về (${preDownloadExistingSub.classId}, ${preDownloadExistingSub.sessionId}, ${preDownloadExistingSub.studentId}), không thể gán cho '${cand.studentId}'.`
            );
          }

          const targetDir = assertPathAllowed(path.dirname(localFilePath));
          if (!fs.existsSync(targetDir)) {
            fs.mkdirSync(targetDir, { recursive: true });
          }

          let fileReady = false;
          if (cand.attachments.length === 0) {
            // Submitted status without file attachments -> flag PARSE_ERROR so teacher inspects manually.
            // Re-read latest SQLite state inside an immediate transaction right before upsert so concurrent
            // teacher edits/approvals are never overwritten by a stale pre-download snapshot.
            const emptyReason = `[MISSING_CODE_FILE] Học viên bấm nộp bài trên LMS nhưng không có tệp đính kèm nào (${cand.submissionId}). Vui lòng kiểm tra thủ công.`;
            const persistedEmpty = runImmediateDbTx(() => {
              const latestExisting = homeworkSubmissionRepo.findBySubmissionId(cand.submissionId);
              if (
                latestExisting &&
                (latestExisting.studentId !== cand.studentId ||
                  latestExisting.classId !== classId ||
                  latestExisting.sessionId !== sessionId)
              ) {
                throw new Error(
                  `[Integrity Violation] submissionId '${cand.submissionId}' đã thuộc về (${latestExisting.classId}, ${latestExisting.sessionId}, ${latestExisting.studentId}), không thể gán cho '${cand.studentId}'.`
                );
              }
              const {
                existingFpNorm,
                hasExistingVersionMeta,
                lmsVersionChanged,
                wasRedoNowResubmitted,
              } = evaluateExistingSubmissionVersionState(latestExisting, cand);
              const sameEmptyDraftVersion =
                Boolean(latestExisting) &&
                !wasRedoNowResubmitted &&
                !lmsVersionChanged &&
                (existingFpNorm === null || existingFpNorm === cand.lmsAttachmentsFingerprint) &&
                String(latestExisting!.fileHash || "") === "";
              const preserveManualParseError =
                sameEmptyDraftVersion &&
                hasExistingVersionMeta &&
                isPreservableAuthorizedManualParseError(latestExisting);
              const preserveEmptyManualDraft =
                sameEmptyDraftVersion &&
                (latestExisting!.status === "WAITING_APPROVAL" ||
                  latestExisting!.status === "APPROVED" ||
                  latestExisting!.teacherOverrideScore !== null ||
                  Boolean(String(latestExisting!.feedbackHtml || "").trim()));
              const preserveEmptyFields = preserveManualParseError || preserveEmptyManualDraft;
              const nextOriginalFileName = preserveManualParseError
                ? latestExisting!.originalFileName || ""
                : "";
              const nextLocalFilePath = preserveManualParseError
                ? latestExisting!.localFilePath || ""
                : "";
              const nextFileHash = preserveManualParseError ? latestExisting!.fileHash || "" : "";
              const nextParseErrorReason = preserveEmptyFields
                ? latestExisting!.parseErrorReason ?? emptyReason
                : emptyReason;
              homeworkSubmissionRepo.upsert({
                classId,
                sessionId,
                studentId: cand.studentId,
                submissionId: cand.submissionId,
                originalFileName: nextOriginalFileName,
                localFilePath: nextLocalFilePath,
                fileHash: nextFileHash,
                parseStatus: "PARSE_ERROR",
                parseErrorReason: nextParseErrorReason,
                criteriaGradesJson: preserveEmptyFields
                  ? latestExisting!.criteriaGradesJson || "[]"
                  : "[]",
                calculatedScore: preserveEmptyFields ? latestExisting!.calculatedScore ?? 0 : 0,
                teacherOverrideScore: preserveEmptyFields
                  ? latestExisting!.teacherOverrideScore ?? null
                  : null,
                decision: preserveEmptyFields ? latestExisting!.decision || "GRADE" : "GRADE",
                feedbackHtml: preserveEmptyFields ? latestExisting!.feedbackHtml || "" : "",
                contentHash: preserveManualParseError ? latestExisting!.contentHash : "",
                status: preserveManualParseError
                  ? latestExisting!.status
                  : sameEmptyDraftVersion &&
                    (latestExisting!.status === "WAITING_APPROVAL" ||
                      latestExisting!.status === "APPROVED")
                  ? "WAITING_APPROVAL"
                  : "PENDING",
                verifiedAt: preserveManualParseError ? latestExisting!.verifiedAt : null,
                errorMessage: preserveManualParseError
                  ? latestExisting!.errorMessage ?? null
                  : emptyReason,
                lmsSubmittedCount: cand.lmsSubmittedCount,
                lmsSubmittedAt: cand.lmsSubmittedAt,
                lmsAttachmentsFingerprint: cand.lmsAttachmentsFingerprint,
                lmsSubmissionStatus: cand.lmsSubmissionStatus,
                lmsColumnId: targetColumn.columnId,
                lmsLessonId: lessonId,
                lessonKind: resolvedLessonKind,
              });
              return {
                originalFileName: nextOriginalFileName,
                localFilePath: nextLocalFilePath,
                fileHash: nextFileHash,
                parseErrorReason: nextParseErrorReason,
              };
            });
            parseErrorCount++;
            items.push({
              submissionId: cand.submissionId,
              studentId: cand.studentId,
              fullName: cand.fullName,
              lessonId,
              sessionId,
              originalFileName: persistedEmpty.originalFileName,
              localFilePath: persistedEmpty.localFilePath,
              fileHash: persistedEmpty.fileHash,
              parseStatus: "PARSE_ERROR",
              parseErrorReason: persistedEmpty.parseErrorReason,
              success: true,
            });
            continue;
          }

          // Download all attachments for this submission via MindX LMS Presigned URL API (or fallback modal)
          const downloadedBuffers: Array<{ entryName: string; buffer: Buffer }> = [];
          const usedEntryNames = new Set<string>();

          for (let aIdx = 0; aIdx < cand.attachments.length; aIdx++) {
            const attRef = cand.attachments[aIdx];
            const cleanBase = sanitizePathSegment(
              stripMindxUploadTimestampPrefix(attRef),
              `file_${aIdx + 1}`
            );
            let entryName = cleanBase;
            if (usedEntryNames.has(entryName.toLowerCase())) {
              const parsedExt = path.parse(cleanBase);
              entryName = `${parsedExt.name}_${aIdx + 1}${parsedExt.ext}`;
            }
            usedEntryNames.add(entryName.toLowerCase());

            const diag: { reason?: string } = {};
            let buf = await this.downloadViaPresignedUrl(page, attRef, diag);
            if (!buf) {
              const ready = await ensureBrowserReady();
              buf = await this.downloadViaPresignedUrl(ready.page, attRef, diag);
            }
            if (!buf) {
              const ready = await ensureBrowserReady();
              if (!openedDrawerForFallback) {
                await LmsHelpers.openClassDrawer(ready.page, classCode);
                await LmsHelpers.switchDrawerTab(ready.page, SELECTORS.tabs.grading);
                await ready.interceptor.dismissForbiddenToast();
                openedDrawerForFallback = true;
              }
              const tmpSinglePath = buildSubmissionFilePath({
                classId,
                lessonId,
                submissionId: cand.submissionId,
                fileName: entryName,
              });
              const okFallback = await this.downloadSingleAttachmentFromLms(
                ready.page,
                ready.interceptor,
                {
                  classCode,
                  studentId: cand.studentId,
                  fullName: cand.fullName,
                  submissionId: cand.submissionId,
                  attachmentRef: attRef,
                  fileName: path.basename(attRef),
                  taskIndex: cand.taskIndex,
                },
                targetColumn.colIndex,
                tmpSinglePath
              );
              if (okFallback && fs.existsSync(tmpSinglePath)) {
                buf = fs.readFileSync(assertPathAllowed(tmpSinglePath));
                if (isMultiAttachment && tmpSinglePath !== localFilePath) {
                  try {
                    fs.unlinkSync(assertPathAllowed(tmpSinglePath));
                  } catch {}
                }
              }
            }

            if (!buf || buf.length === 0) {
              const detailSuffix = diag.reason ? ` (${diag.reason})` : "";
              throw new Error(
                `Không thể tải tệp bài nộp '${path.basename(attRef)}' của học viên '${cand.fullName}' (${cand.submissionId}) từ LMS${detailSuffix}.`
              );
            }
            downloadedBuffers.push({ entryName, buffer: buf });
          }

          // Write companion extracted files so Python sandbox verifier can run .ipynb alongside .csv
          fs.mkdirSync(companionDir, { recursive: true });
          for (const existingEntry of fs.readdirSync(companionDir)) {
            const p = assertPathAllowed(path.join(companionDir, existingEntry));
            if (fs.statSync(p).isFile()) {
              fs.unlinkSync(p);
            }
          }
          for (const item of downloadedBuffers) {
            const dest = assertPathAllowed(path.join(companionDir, item.entryName));
            fs.writeFileSync(dest, item.buffer);
          }

          if (isMultiAttachment) {
            const zipBuf = buildDeterministicSubmissionZipBuffer(downloadedBuffers);
            fs.writeFileSync(assertPathAllowed(localFilePath), zipBuf);
            fileReady = true;
          } else {
            fs.writeFileSync(assertPathAllowed(localFilePath), downloadedBuffers[0].buffer);
            fileReady = true;
          }

          if (!fileReady || !fs.existsSync(localFilePath)) {
            throw new Error(
              `Không thể lưu tệp bài nộp '${cand.displayOriginalFileName}' của học viên '${cand.fullName}'.`
            );
          }

          const safeFilePath = assertPathAllowed(localFilePath);
          const fileBuf = fs.readFileSync(safeFilePath);
          const fileHash = calculateSha256(fileBuf);

          // Detect dataset-only upload mistake BEFORE marking PARSED (including single .zip containing only .csv/.tsv)
          let isZipDatasetOnly = false;
          if (
            !cand.isDatasetOnlyMistake &&
            !isMultiAttachment &&
            path.extname(safeFilePath).toLowerCase() === ".zip"
          ) {
            try {
              const zInspect = new AdmZip(fileBuf);
              const zEntries = zInspect
                .getEntries()
                .filter((e) => !e.isDirectory && !/(?:^|\/)__MACOSX\//i.test(e.entryName))
                .map((e) => path.basename(e.entryName));
              if (zEntries.length > 0 && classifySubmissionAttachments(zEntries).isDatasetOnlyMistake) {
                isZipDatasetOnly = true;
              }
            } catch {}
          }

          let parsedContent: ParsedSubmissionContent;
          if (cand.isDatasetOnlyMistake || isZipDatasetOnly) {
            const wrongFileReason = `[MISSING_CODE_FILE] Học viên chỉ nộp tệp dữ liệu ('${cand.displayOriginalFileName}'), không tìm thấy tệp bài làm/mã nguồn (.ipynb, .py...). Vui lòng kiểm tra lại với học viên trước khi chấm điểm.`;
            parsedContent = {
              parseStatus: "PARSE_ERROR",
              subjectType: "TEXT",
              fileName: path.basename(safeFilePath),
              extension: path.extname(safeFilePath).toLowerCase(),
              fileHash,
              byteSize: fileBuf.length,
              extractedText: "",
              inlineDataParts: [],
              metadata: { missingCodeFile: true, uploadedFiles: cand.displayOriginalFileName },
              parseErrorReason: wrongFileReason,
            };
          } else {
            parsedContent = parseSubmissionFile(safeFilePath);
          }

          // Atomically re-read the latest SQLite row + evaluate preservation/drift + upsert inside an
          // immediate transaction so concurrent teacher edits saved while attachments were downloading
          // are NEVER overwritten by a stale pre-download snapshot.
          runImmediateDbTx(() => {
            const latestExisting = homeworkSubmissionRepo.findBySubmissionId(cand.submissionId);
            if (
              latestExisting &&
              (latestExisting.studentId !== cand.studentId ||
                latestExisting.classId !== classId ||
                latestExisting.sessionId !== sessionId)
            ) {
              throw new Error(
                `[Integrity Violation] submissionId '${cand.submissionId}' đã thuộc về (${latestExisting.classId}, ${latestExisting.sessionId}, ${latestExisting.studentId}), không thể gán cho '${cand.studentId}'.`
              );
            }
            const {
              hasExistingVersionMeta,
              lmsVersionChanged,
              wasRedoNowResubmitted,
            } = evaluateExistingSubmissionVersionState(latestExisting, cand);
            const isAuthorizedManualParseError =
              isPreservableAuthorizedManualParseError(latestExisting);
            const preserveApproved =
              Boolean(latestExisting) &&
              hasExistingVersionMeta &&
              !wasRedoNowResubmitted &&
              !lmsVersionChanged &&
              (latestExisting!.status === "APPROVED" ||
                latestExisting!.status === "VERIFIED" ||
                latestExisting!.status === "PENDING_VERIFICATION") &&
              latestExisting!.fileHash === fileHash &&
              ((parsedContent.parseStatus === "PARSED" && latestExisting!.parseStatus === "PARSED") ||
                (parsedContent.parseStatus === "PARSE_ERROR" && isAuthorizedManualParseError));
            const sameDraftVersion =
              !wasRedoNowResubmitted && !lmsVersionChanged && latestExisting?.fileHash === fileHash;

            homeworkSubmissionRepo.upsert({
              classId,
              sessionId,
              studentId: cand.studentId,
              submissionId: cand.submissionId,
              originalFileName: cand.displayOriginalFileName,
              localFilePath: safeFilePath,
              fileHash,
              parseStatus: parsedContent.parseStatus,
              parseErrorReason: parsedContent.parseErrorReason,
              criteriaGradesJson: preserveApproved
                ? latestExisting!.criteriaGradesJson
                : sameDraftVersion
                ? latestExisting?.criteriaGradesJson || "[]"
                : "[]",
              calculatedScore: preserveApproved
                ? latestExisting!.calculatedScore
                : sameDraftVersion
                ? latestExisting?.calculatedScore ?? 0
                : 0,
              teacherOverrideScore: preserveApproved
                ? latestExisting!.teacherOverrideScore
                : sameDraftVersion
                ? latestExisting?.teacherOverrideScore ?? null
                : null,
              decision: preserveApproved
                ? latestExisting!.decision
                : sameDraftVersion
                ? latestExisting?.decision || "GRADE"
                : "GRADE",
              feedbackHtml: preserveApproved
                ? latestExisting!.feedbackHtml
                : sameDraftVersion
                ? latestExisting?.feedbackHtml || ""
                : "",
              contentHash: preserveApproved ? latestExisting!.contentHash : "",
              status: preserveApproved
                ? latestExisting!.status
                : sameDraftVersion &&
                  (latestExisting?.status === "WAITING_APPROVAL" ||
                    latestExisting?.status === "APPROVED") &&
                  (parsedContent.parseStatus === "PARSED" ||
                    (parsedContent.parseStatus === "PARSE_ERROR" &&
                      latestExisting?.parseStatus === "PARSE_ERROR" &&
                      (latestExisting.teacherOverrideScore !== null ||
                        Boolean(String(latestExisting.feedbackHtml || "").trim()))))
                ? "WAITING_APPROVAL"
                : "PENDING",
              verifiedAt: preserveApproved ? latestExisting!.verifiedAt : null,
              errorMessage: preserveApproved
                ? latestExisting!.errorMessage ?? null
                : parsedContent.parseErrorReason,
              lmsSubmittedCount: cand.lmsSubmittedCount,
              lmsSubmittedAt: cand.lmsSubmittedAt,
              lmsAttachmentsFingerprint: cand.lmsAttachmentsFingerprint,
              lmsSubmissionStatus: cand.lmsSubmissionStatus,
              lmsColumnId: targetColumn.columnId,
              lmsLessonId: lessonId,
              lessonKind: resolvedLessonKind,
            });
          });

          downloadedCount++;
          if (parsedContent.parseStatus === "PARSED") {
            parsedCount++;
          } else {
            parseErrorCount++;
          }

          jobLogRepo.add({
            jobId,
            jobType: "DOWNLOAD_SUBMISSIONS",
            classId,
            sessionId,
            studentId: cand.studentId,
            submissionId: cand.submissionId,
            level: parsedContent.parseStatus === "PARSED" ? "SUCCESS" : "WARN",
            message: `Đã khóa & tải bài của ${cand.fullName} (submissionId=${cand.submissionId}, files=${cand.displayOriginalFileName}, hash=${fileHash.slice(
              0,
              12
            )}..., parse=${parsedContent.parseStatus}).`,
          });

          items.push({
            submissionId: cand.submissionId,
            studentId: cand.studentId,
            fullName: cand.fullName,
            lessonId,
            sessionId,
            originalFileName: cand.displayOriginalFileName,
            localFilePath: safeFilePath,
            fileHash,
            parseStatus: parsedContent.parseStatus,
            parseErrorReason: parsedContent.parseErrorReason,
            parsedContent,
            success: true,
          });
        } catch (itemErr: any) {
          if (isQueueStoppedError(itemErr)) {
            throw itemErr;
          }
          failedCount++;
          const msg = itemErr instanceof Error ? itemErr.message : String(itemErr);
          jobLogRepo.add({
            jobId,
            jobType: "DOWNLOAD_SUBMISSIONS",
            classId,
            sessionId,
            studentId: cand.studentId,
            submissionId: cand.submissionId,
            level: "ERROR",
            message: `Lỗi tải bài của ${cand.fullName} (${cand.submissionId}): ${msg}`,
          });

          items.push({
            submissionId: cand.submissionId,
            studentId: cand.studentId,
            fullName: cand.fullName,
            lessonId,
            sessionId,
            originalFileName: cand.displayOriginalFileName,
            localFilePath,
            fileHash: "",
            parseStatus: "PARSE_ERROR",
            parseErrorReason: msg,
            success: false,
            error: msg,
          });
        }
      }

      const firstFailedErr = items.find((it) => !it.success && it.error)?.error;
      return {
        success: failedCount === 0,
        classId,
        classCode,
        sessionId,
        lessonId,
        totalCandidates: candidates.length,
        downloadedCount,
        parsedCount,
        parseErrorCount,
        failedCount,
        items,
        ...(failedCount > 0 && firstFailedErr
          ? {
              error: `Tải bài nộp thất bại (${failedCount} bài lỗi). Chi tiết: ${firstFailedErr}`,
            }
          : {}),
      };
    } catch (err: any) {
      const errMsg = err instanceof Error ? err.message : String(err);
      jobLogRepo.add({
        jobId,
        jobType: "DOWNLOAD_SUBMISSIONS",
        classId,
        sessionId,
        level: "ERROR",
        message: `Thất bại khi tải bài nộp lớp ${classCode}: ${errMsg}`,
      });
      return {
        success: false,
        classId,
        classCode,
        sessionId,
        lessonId: options.lessonId || "",
        totalCandidates: 0,
        downloadedCount: 0,
        parsedCount: 0,
        parseErrorCount: 0,
        failedCount: 0,
        items: [],
        error: errMsg,
      };
    }
  }

  private static isAllowedDownloadUrl(rawUrl: string): boolean {
    try {
      const u = new URL(rawUrl);
      if (u.protocol !== "https:") return false;
      // Reject embedded credentials (userinfo @) and non-standard ports to prevent SSRF/spoofing
      if (u.username || u.password) return false;
      if (u.port && u.port !== "443") return false;
      const h = u.hostname.toLowerCase();
      if (
        h === "localhost" ||
        h === "127.0.0.1" ||
        h === "0.0.0.0" ||
        h === "::1" ||
        h.startsWith("[") ||
        /^(?:10\.|127\.|169\.254\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(h)
      ) {
        return false;
      }
      if (h.endsWith(".mindx.local")) {
        return process.env.MINDX_ALLOW_TEST_HOSTS === "1";
      }
      return (
        h === "mindx.edu.vn" ||
        h.endsWith(".mindx.edu.vn") ||
        h.endsWith(".bfcplatform.vn") ||
        h.endsWith(".amazonaws.com") ||
        h.endsWith(".cloudflarestorage.com") ||
        h.endsWith(".googleapis.com") ||
        h.endsWith(".digitaloceanspaces.com")
      );
    } catch {
      return false;
    }
  }

  private static async readFetchBodyWithSizeCap(
    resp: Response,
    maxBytes: number,
    label: string
  ): Promise<Buffer> {
    const declaredLen = Number(resp.headers.get("content-length") || 0);
    if (declaredLen > maxBytes) {
      throw new Error(
        `Tệp '${label}' vượt quá dung lượng cho phép (${Math.round(
          declaredLen / (1024 * 1024)
        )}MB > 25MB).`
      );
    }
    const reader = resp.body?.getReader();
    if (!reader) {
      const arr = await resp.arrayBuffer();
      if (arr.byteLength > maxBytes) {
        throw new Error(`Tệp '${label}' vượt quá dung lượng tối đa 25MB.`);
      }
      return Buffer.from(arr);
    }
    const chunks: Buffer[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.byteLength > 0) {
          total += value.byteLength;
          if (total > maxBytes) {
            await reader.cancel().catch(() => {});
            throw new Error(`Tệp '${label}' vượt quá dung lượng tối đa 25MB.`);
          }
          chunks.push(Buffer.from(value));
        }
      }
    } finally {
      reader.releaseLock();
    }
    return Buffer.concat(chunks, total);
  }

  private static async fetchAllowedWithManualRedirects(
    initialUrl: string,
    label: string
  ): Promise<Buffer | null> {
    let currentUrl = initialUrl;
    for (let hop = 0; hop <= 3; hop++) {
      if (!this.isAllowedDownloadUrl(currentUrl)) {
        return null;
      }
      const resp = await globalThis.fetch(currentUrl, {
        method: "GET",
        redirect: "manual",
        signal: AbortSignal.timeout(20000),
      });
      if (resp.status >= 300 && resp.status < 400) {
        const loc = resp.headers.get("location");
        if (!loc || hop === 3) return null;
        currentUrl = new URL(loc, currentUrl).toString();
        continue;
      }
      if (!resp.ok) return null;
      const buf = await this.readFetchBodyWithSizeCap(
        resp,
        MAX_SINGLE_ATTACHMENT_DOWNLOAD_BYTES,
        label
      );
      return buf.length > 0 ? buf : null;
    }
    return null;
  }

  private static async requestCtxGetAllowedWithManualRedirects(
    requestCtx: any,
    initialUrl: string,
    label: string
  ): Promise<Buffer | null> {
    let currentUrl = initialUrl;
    for (let hop = 0; hop <= 3; hop++) {
      if (!this.isAllowedDownloadUrl(currentUrl)) {
        return null;
      }
      const fileResp = await requestCtx.get(currentUrl, {
        timeout: 20000,
        maxRedirects: 0,
      });
      if (!fileResp) return null;
      const status = typeof fileResp.status === "function" ? fileResp.status() : 200;
      const headers = typeof fileResp.headers === "function" ? fileResp.headers() : {};
      if (status >= 300 && status < 400) {
        const loc = headers?.location || headers?.Location;
        if (!loc || hop === 3) return null;
        currentUrl = new URL(String(loc), currentUrl).toString();
        continue;
      }
      if (typeof fileResp.ok === "function" && !fileResp.ok()) {
        return null;
      }
      const declaredLen = Number(headers?.["content-length"] || 0);
      if (declaredLen > MAX_SINGLE_ATTACHMENT_DOWNLOAD_BYTES) {
        throw new Error(
          `Tệp '${label}' vượt quá dung lượng cho phép (${Math.round(
            declaredLen / (1024 * 1024)
          )}MB > 25MB).`
        );
      }
      const bodyBuf: Buffer = await fileResp.body();
      if (!bodyBuf || bodyBuf.length === 0) return null;
      if (bodyBuf.length > MAX_SINGLE_ATTACHMENT_DOWNLOAD_BYTES) {
        throw new Error(`Tệp '${label}' vượt quá dung lượng tối đa 25MB.`);
      }
      return bodyBuf;
    }
    return null;
  }

  private static describeBlockedUrl(rawUrl: string): string {
    try {
      const u = new URL(rawUrl);
      return `Tên miền '${u.hostname}' (${u.protocol}) bị chặn bởi allowlist tải tệp an toàn`;
    } catch {
      return "URL tải tệp không hợp lệ";
    }
  }

  /**
   * Resolves MindX LMS attachment key via `https://resources.mindx.edu.vn/api/v1/get-presigned-url?key=...`
   * and downloads the verified file buffer directly with size cap & HTTPS host allowlist protection.
   */
  private static async downloadViaPresignedUrl(
    page: any,
    attachmentRef: string,
    diagOut?: { reason?: string }
  ): Promise<Buffer | null> {
    const cleanRef = String(attachmentRef || "").trim();
    if (!cleanRef || cleanRef.includes("..") || cleanRef.includes("./") || cleanRef.includes(".\\")) {
      if (diagOut) diagOut.reason = "Đường dẫn tệp đính kèm không hợp lệ";
      return null;
    }
    const label = path.basename(cleanRef);

    // Fast path: direct HTTPS fetch (no browser lock required)
    if (!page && (typeof globalThis.fetch !== "function" || globalThis.fetch === NATIVE_GLOBAL_FETCH)) {
      try {
        let downloadUrl = "";
        if (/^https:\/\//i.test(cleanRef)) {
          if (this.isAllowedDownloadUrl(cleanRef)) {
            downloadUrl = cleanRef;
          } else if (diagOut) {
            diagOut.reason = this.describeBlockedUrl(cleanRef);
          }
        } else {
          const cleanKey = cleanRef.replace(/^\/+/, "");
          const presignEndpoint = `https://resources.mindx.edu.vn/api/v1/get-presigned-url?key=${encodeURIComponent(
            cleanKey
          )}`;
          const presignRes = await fetchMindxResourceJson<{ url?: string }>(presignEndpoint, {
            timeoutMs: 12000,
            isAllowedUrl: (candidate) => this.isAllowedDownloadUrl(candidate),
          });
          if (presignRes.status < 200 || presignRes.status >= 300) {
            if (diagOut) diagOut.reason = `get-presigned-url trả về HTTP ${presignRes.status}`;
          } else if (presignRes.data && typeof presignRes.data.url === "string") {
            if (this.isAllowedDownloadUrl(presignRes.data.url)) {
              downloadUrl = presignRes.data.url;
            } else if (diagOut) {
              diagOut.reason = this.describeBlockedUrl(presignRes.data.url);
            }
          } else if (diagOut) {
            diagOut.reason = "get-presigned-url không trả về trường url hợp lệ";
          }
        }
        if (downloadUrl) {
          const buf = await fetchMindxResourceBuffer(downloadUrl, {
            label,
            maxBytes: MAX_SINGLE_ATTACHMENT_DOWNLOAD_BYTES,
            maxRedirects: 3,
            timeoutMs: 20000,
            isAllowedUrl: (candidate) => this.isAllowedDownloadUrl(candidate),
          });
          if (!buf && diagOut && !diagOut.reason) {
            diagOut.reason = `Không tải được nội dung từ ${new URL(downloadUrl).hostname}`;
          }
          return buf;
        }
      } catch (err: any) {
        if (
          isQueueStoppedError(err) ||
          (err instanceof Error && err.message.includes("25MB"))
        ) {
          throw err;
        }
        if (diagOut && !diagOut.reason) {
          diagOut.reason = err instanceof Error ? err.message : String(err);
        }
      }
      return null;
    }

    if (typeof globalThis.fetch === "function" && !page) {
      try {
        let downloadUrl = "";
        if (/^https:\/\//i.test(cleanRef)) {
          if (this.isAllowedDownloadUrl(cleanRef)) {
            downloadUrl = cleanRef;
          } else if (diagOut) {
            diagOut.reason = this.describeBlockedUrl(cleanRef);
          }
        } else {
          const cleanKey = cleanRef.replace(/^\/+/, "");
          const presignEndpoint = `https://resources.mindx.edu.vn/api/v1/get-presigned-url?key=${encodeURIComponent(
            cleanKey
          )}`;
          const presignResp = await globalThis.fetch(presignEndpoint, {
            method: "GET",
            headers: { Accept: "application/json", "Cache-Control": "no-cache" },
            redirect: "error",
            signal: AbortSignal.timeout(12000),
          });
          if (presignResp.ok) {
            const json: any = await presignResp.json().catch(() => null);
            if (json && typeof json.url === "string") {
              if (this.isAllowedDownloadUrl(json.url)) {
                downloadUrl = json.url;
              } else if (diagOut) {
                diagOut.reason = this.describeBlockedUrl(json.url);
              }
            } else if (diagOut) {
              diagOut.reason = "get-presigned-url không trả về trường url";
            }
          } else if (diagOut) {
            diagOut.reason = `get-presigned-url trả về HTTP ${presignResp.status}`;
          }
        }
        if (downloadUrl) {
          const buf = await this.fetchAllowedWithManualRedirects(downloadUrl, label);
          if (!buf && diagOut && !diagOut.reason) {
            diagOut.reason = `Không tải được nội dung từ ${new URL(downloadUrl).hostname}`;
          }
          return buf;
        }
      } catch (err: any) {
        if (err instanceof Error && err.message.includes("25MB")) {
          throw err;
        }
        if (diagOut && !diagOut.reason) {
          diagOut.reason = err instanceof Error ? err.message : String(err);
        }
      }
      return null;
    }

    const requestCtx =
      (typeof page?.context === "function" && page.context()?.request) || page?.request;
    if (!requestCtx || typeof requestCtx.get !== "function") {
      return null;
    }

    try {
      let downloadUrl = "";
      if (/^https:\/\//i.test(cleanRef)) {
        if (this.isAllowedDownloadUrl(cleanRef)) {
          downloadUrl = cleanRef;
        } else if (diagOut) {
          diagOut.reason = this.describeBlockedUrl(cleanRef);
        }
      } else {
        const cleanKey = cleanRef.replace(/^\/+/, "");
        const presignEndpoint = `https://resources.mindx.edu.vn/api/v1/get-presigned-url?key=${encodeURIComponent(
          cleanKey
        )}`;
        const presignResp = await requestCtx.get(presignEndpoint, {
          timeout: 12000,
          maxRedirects: 0,
          headers: { Accept: "application/json", "Cache-Control": "no-cache" },
        });
        if (presignResp && typeof presignResp.ok === "function" && presignResp.ok()) {
          const json = await presignResp.json().catch(() => null);
          if (json && typeof json.url === "string") {
            if (this.isAllowedDownloadUrl(json.url)) {
              downloadUrl = json.url;
            } else if (diagOut) {
              diagOut.reason = this.describeBlockedUrl(json.url);
            }
          } else if (diagOut) {
            diagOut.reason = "get-presigned-url không trả về trường url";
          }
        } else if (diagOut && !diagOut.reason) {
          const st = typeof presignResp?.status === "function" ? presignResp.status() : 0;
          diagOut.reason = `get-presigned-url (browser) trả về HTTP ${st}`;
        }
      }

      if (!downloadUrl) {
        return null;
      }

      const buf = await this.requestCtxGetAllowedWithManualRedirects(requestCtx, downloadUrl, label);
      if (!buf && diagOut && !diagOut.reason) {
        diagOut.reason = `Không tải được nội dung từ ${new URL(downloadUrl).hostname}`;
      }
      return buf;
    } catch (err: any) {
      if (err instanceof Error && err.message.includes("25MB")) {
        throw err;
      }
      if (diagOut && !diagOut.reason) {
        diagOut.reason = err instanceof Error ? err.message : String(err);
      }
      return null;
    }
  }

  /**
   * Fallback: Opens the student's submission modal on LMS or resolves candidate attachment URLs
   * to download the file into `localFilePath`.
   * Supports both legacy mock tables (`table tbody tr`) and real MindX LMS `#tabpanel-3` MUI div-grid.
   */
  private static async downloadSingleAttachmentFromLms(
    page: any,
    interceptor: any,
    cand: {
      classCode?: string;
      studentId: string;
      fullName: string;
      submissionId: string;
      attachmentRef: string;
      fileName: string;
      taskIndex?: number;
    },
    colIndex: number,
    localFilePath: string
  ): Promise<boolean> {
    const safeTarget = assertPathAllowed(localFilePath);

    const drawer = page
      .locator('div[aria-labelledby="class-detail"], .MuiDrawer-paperAnchorRight')
      .first();
    const panel3 = drawer.locator("#tabpanel-3").first();
    const context = (await panel3.isVisible().catch(() => false)) ? panel3 : drawer;

    const hasLegacyTable =
      (await context.locator("table tbody tr").count().catch(() => 0)) > 0;

    let openedModal = false;
    let downloadUrlFromDom = "";

    if (!hasLegacyTable && typeof context.evaluate === "function") {
      // Real MindX LMS #tabpanel-3 div-grid: locate student row by unique normalized Vietnamese name
      const targetNormName = normalizeVietnameseName(cand.fullName);
      if (!targetNormName) return false;

      const scannedRows: Array<{ idx: number; startText: string; cellCount: number }> =
        await context
          .evaluate((rootEl: Element) => {
            rootEl
              .querySelectorAll("[data-mindx-dl-row-idx]")
              .forEach((el) => el.removeAttribute("data-mindx-dl-row-idx"));
            const expandSel =
              'svg[data-testid="ExpandMoreIcon"], svg[data-testid="ExpandLessIcon"]';
            const divs = Array.from(rootEl.querySelectorAll("div"));
            const out: Array<{ idx: number; startText: string; cellCount: number }> = [];
            for (const el of divs) {
              if (
                el.children.length >= 2 &&
                Boolean(el.children[0].querySelector(expandSel)) &&
                !el.children[1].querySelector(expandSel)
              ) {
                const idx = out.length;
                el.setAttribute("data-mindx-dl-row-idx", String(idx));
                out.push({
                  idx,
                  startText: (el.children[0].textContent || "").trim(),
                  cellCount: el.children.length,
                });
              }
            }
            return out;
          })
          .catch(() => []);

      const matchingRows = scannedRows.filter(
        (r) => normalizeVietnameseName(r.startText) === targetNormName
      );
      if (matchingRows.length !== 1) {
        return false;
      }

      const matchedRow = matchingRows[0];
      if (colIndex + 1 >= matchedRow.cellCount) {
        return false;
      }

      const lmsCell = context
        .locator(`[data-mindx-dl-row-idx="${matchedRow.idx}"] > div`)
        .nth(colIndex + 1);
      await lmsCell.scrollIntoViewIfNeeded().catch(() => {});

      const actionBtnSelector = SELECTORS.grading.lmsTabPanel3.cellActionBtn;
      if ((await lmsCell.locator(actionBtnSelector).count().catch(() => 0)) === 0) {
        await lmsCell.click({ force: true }).catch(() => {});
        await page.waitForTimeout?.(350);
      }

      const actionBtns = lmsCell.locator(actionBtnSelector);
      const btnCount = await actionBtns.count().catch(() => 0);
      if (btnCount === 0) {
        return false;
      }

      const rawBaseToken = String(cand.fileName || "").trim().toLowerCase();
      const expectedToken = stripMindxUploadTimestampPrefix(cand.fileName).toLowerCase();
      const expectedClassUpper = String(cand.classCode || "").trim().toUpperCase();
      const expectedTaskIndex =
        typeof cand.taskIndex === "number" && cand.taskIndex >= 1 ? cand.taskIndex : undefined;
      const lmsDialogSelector = SELECTORS.grading.lmsTabPanel3.dialog;

      // Order buttons to try preferred task index first when available
      const btnOrder: number[] = [];
      if (expectedTaskIndex && expectedTaskIndex <= btnCount) {
        btnOrder.push(expectedTaskIndex - 1);
      }
      for (let i = 0; i < btnCount; i++) {
        if (!btnOrder.includes(i)) btnOrder.push(i);
      }

      for (const bIdx of btnOrder) {
        await actionBtns.nth(bIdx).click({ force: true }).catch(() => {});
        await page.waitForTimeout?.(350);
        const lmsDialog = page.locator(lmsDialogSelector).last();
        if (!(await lmsDialog.isVisible().catch(() => false))) {
          continue;
        }
        const modalText = (await lmsDialog.innerText().catch(() => "")).trim();
        const modalHrefs: string = await lmsDialog
          .locator("a[href]")
          .evaluateAll((els: Element[]) =>
            els.map((e) => e.getAttribute("href") || "").filter(Boolean).join(" ")
          )
          .catch(() => "");
        const combined = `${modalText} ${modalHrefs}`.toLowerCase();
        let combinedDecoded = combined;
        try {
          combinedDecoded = decodeURIComponent(combined);
        } catch {}

        const matchesIdentity =
          Boolean(modalText) &&
          normalizeVietnameseName(modalText).includes(targetNormName) &&
          (!expectedClassUpper || modalText.toUpperCase().includes(expectedClassUpper));

        let matchesTask = true;
        if (expectedTaskIndex) {
          const taskNumMatch = combined.match(
            /(?:practice\s*task|bài\s*thực\s*hành)\s*(?:\(\s*no\.?\s*)?(\d+)/i
          );
          if (taskNumMatch && Number(taskNumMatch[1]) !== expectedTaskIndex) {
            matchesTask = false;
          }
        }

        let matchesFile = false;
        if (btnCount === 1) {
          matchesFile = true;
        } else if (rawBaseToken && (combined.includes(rawBaseToken) || combinedDecoded.includes(rawBaseToken))) {
          matchesFile = true;
        } else if (rawBaseToken && /\b\d{12,14}-[a-z0-9._-]+/i.test(combinedDecoded)) {
          // Modal/href exposes a different timestamped attachment -> definitely another task
          matchesFile = false;
        } else if (!expectedToken) {
          matchesFile = true;
        } else {
          matchesFile = combined.includes(expectedToken) || combinedDecoded.includes(expectedToken);
        }

        if (matchesIdentity && matchesTask && matchesFile) {
          openedModal = true;
          const safeCssFileName = String(cand.fileName || "").replace(/["\\]/g, "\\$&");
          const linkLocator = lmsDialog
            .locator(
              `${SELECTORS.grading.modal.submissionFileLink}, a[href*="uploads"], a[href*="${safeCssFileName}"], a[href*="bfcplatform.vn"]`
            )
            .first();
          if ((await linkLocator.count().catch(() => 0)) > 0) {
            downloadUrlFromDom =
              (await linkLocator.getAttribute("href").catch(() => "")) || "";
          }

          const downloadBtn = lmsDialog
            .locator(
              `${SELECTORS.grading.modal.downloadButton}, ${SELECTORS.grading.modal.submissionFileLink}, button:has(svg[data-testid*="Download" i]), a[download]`
            )
            .first();
          if (
            (await downloadBtn.count().catch(() => 0)) > 0 &&
            typeof page.waitForEvent === "function"
          ) {
            try {
              const [download] = await Promise.all([
                page.waitForEvent("download", { timeout: 6000 }),
                downloadBtn.click({ force: true }),
              ]);
              if (download && typeof download.saveAs === "function") {
                await download.saveAs(safeTarget);
                await page.keyboard?.press?.("Escape").catch(() => {});
                if (fs.existsSync(safeTarget)) {
                  const sz = fs.statSync(safeTarget).size;
                  if (sz > MAX_SINGLE_ATTACHMENT_DOWNLOAD_BYTES) {
                    try {
                      fs.unlinkSync(safeTarget);
                    } catch {}
                    throw new Error(`Tệp '${cand.fileName}' vượt quá dung lượng tối đa 25MB.`);
                  }
                  if (sz > 0) return true;
                }
              }
            } catch (dlErr: any) {
              if (dlErr instanceof Error && dlErr.message.includes("25MB")) {
                throw dlErr;
              }
            }
          }
          await page.keyboard?.press?.("Escape").catch(() => {});
          break;
        }
        await page.keyboard?.press?.("Escape").catch(() => {});
        await page.waitForTimeout?.(200);
      }
    } else {
      // Legacy mock table fallback
      const escapedStuId = cand.studentId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const escapedSubId = cand.submissionId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const exactStuIdRegex = new RegExp(`(?<![\\p{L}\\p{N}_-])${escapedStuId}(?![\\p{L}\\p{N}_-])`, "iu");
      const exactSubIdRegex = new RegExp(`(?<![\\p{L}\\p{N}_-])${escapedSubId}(?![\\p{L}\\p{N}_-])`, "iu");

      const rowItems = context.locator(
        'div:has(> div > svg[data-testid="ExpandMoreIcon"]), div:has(> div > svg[data-testid="ExpandLessIcon"]), table tbody tr'
      );
      const rowCount = await rowItems.count().catch(() => 0);

      for (let r = 0; r < rowCount; r++) {
        const item = rowItems.nth(r);
        const rowContainer = (await item.locator("..").locator("..").count().catch(() => 0)) > 0
          ? item.locator("..").locator("..")
          : item;
        const rowText = (await rowContainer.innerText().catch(() => "")).trim();
        if (!exactStuIdRegex.test(rowText)) {
          continue;
        }

        const cells = rowContainer.locator("> div, > td");
        const cellCount = await cells.count().catch(() => 0);
        const targetCell =
          colIndex + 1 < cellCount ? cells.nth(colIndex + 1) : cells.last();

        await targetCell.scrollIntoViewIfNeeded().catch(() => {});
        await targetCell.click({ force: true }).catch(() => {});
        await page.waitForTimeout?.(500);

        const modal = page.locator(SELECTORS.grading.modal.container).first();
        if (await modal.isVisible().catch(() => false)) {
          const modalText = (await modal.innerText().catch(() => "")).trim();
          if (
            modalText &&
            exactStuIdRegex.test(modalText) &&
            exactSubIdRegex.test(modalText)
          ) {
            openedModal = true;

            const safeCssFileName = String(cand.fileName || "").replace(/["\\]/g, "\\$&");
            const linkLocator = modal
              .locator(
                `${SELECTORS.grading.modal.submissionFileLink}, a[href*="uploads"], a[href*="${safeCssFileName}"]`
              )
              .first();
            if ((await linkLocator.count().catch(() => 0)) > 0) {
              downloadUrlFromDom =
                (await linkLocator.getAttribute("href").catch(() => "")) || "";
            }

            const downloadBtn = modal
              .locator(
                `${SELECTORS.grading.modal.downloadButton}, ${SELECTORS.grading.modal.submissionFileLink}, button:has(svg[data-testid*="Download" i]), a[download]`
              )
              .first();

            if (
              (await downloadBtn.count().catch(() => 0)) > 0 &&
              typeof page.waitForEvent === "function"
            ) {
              try {
                const [download] = await Promise.all([
                  page.waitForEvent("download", { timeout: 6000 }),
                  downloadBtn.click({ force: true }),
                ]);
                if (download && typeof download.saveAs === "function") {
                  await download.saveAs(safeTarget);
                  await page.keyboard?.press?.("Escape").catch(() => {});
                  if (fs.existsSync(safeTarget)) {
                    const sz = fs.statSync(safeTarget).size;
                    if (sz > MAX_SINGLE_ATTACHMENT_DOWNLOAD_BYTES) {
                      try {
                        fs.unlinkSync(safeTarget);
                      } catch {}
                      throw new Error(`Tệp '${cand.fileName}' vượt quá dung lượng tối đa 25MB.`);
                    }
                    if (sz > 0) return true;
                  }
                }
              } catch {
                // Fall through to direct authenticated fetch
              }
            }
          } else {
            await page.keyboard?.press?.("Escape").catch(() => {});
            return false;
          }
          await page.keyboard?.press?.("Escape").catch(() => {});
        }
        break;
      }
    }

    if (!openedModal) {
      return false;
    }

    const candidateUrls: string[] = [];
    if (downloadUrlFromDom) {
      candidateUrls.push(downloadUrlFromDom);
    }
    if (cand.attachmentRef) {
      if (/^https?:\/\//i.test(cand.attachmentRef)) {
        candidateUrls.push(cand.attachmentRef);
      } else {
        const cleanRel = cand.attachmentRef.replace(/^\/+/, "");
        const baseOrigin = new URL(config.lmsUrl || "https://lms.mindx.edu.vn").origin;
        candidateUrls.push(
          `https://lms-api.mindx.edu.vn/${cleanRel}`,
          `${baseOrigin}/${cleanRel}`,
          `https://static.mindx.edu.vn/${cleanRel}`
        );
      }
    }

    if (page.request && typeof page.request.get === "function") {
      for (const url of candidateUrls) {
        if (!this.isAllowedDownloadUrl(url)) continue;
        try {
          const bodyBuf = await this.requestCtxGetAllowedWithManualRedirects(
            page.request,
            url,
            cand.fileName
          );
          if (bodyBuf && bodyBuf.length > 0) {
            fs.writeFileSync(safeTarget, bodyBuf);
            return true;
          }
        } catch (err: any) {
          if (err instanceof Error && err.message.includes("25MB")) {
            throw err;
          }
        }
      }
    }

    await interceptor?.dismissForbiddenToast?.();
    return false;
  }
}
