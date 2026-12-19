export type HomeworkViewMode = "practice" | "both" | "quiz";

export interface HomeworkCellInput {
  status?: "GRADED" | "SUBMITTED_UNGRADED" | "NOT_SUBMITTED" | "REDO_REQUESTED" | string;
  score?: number | null;
  quizScore?: number | null;
}

export interface HomeworkCompletionItem {
  key: "practice" | "quiz";
  prefix: "TH" | "Q" | null;
  done: boolean;
  label: "Đã làm" | "Chưa làm";
}

export type ZaloHomeworkCellStatus =
  | "DONE"
  | "REDO_REQUESTED"
  | "NOT_SUBMITTED"
  | "NEEDS_REVIEW";

export interface ZaloHomeworkTaskInput {
  submissionId?: string;
  category?: string;
  taskIndex?: number;
  status?: "GRADED" | "SUBMITTED_UNGRADED" | "NOT_SUBMITTED" | "REDO_REQUESTED" | string;
  score?: number | null;
  attachments?: string[];
  submittedAt?: string;
  submittedCount?: number | null;
  rawLmsStatus?: string;
}

export interface ZaloHomeworkCellInput extends HomeworkCellInput {
  observationKind?:
    | "EXPLICIT_NOT_SUBMITTED"
    | "EMPTY_CELL"
    | "UNRECOGNIZED_TEXT"
    | "EXPLICIT_STATUS"
    | "INFERRED_FROM_REPORT_CARD"
    | string;
  expectedPracticeTaskCount?: number;
  hasQuizTask?: boolean;
  practiceTasks?: ZaloHomeworkTaskInput[];
  rawLmsStatus?: string;
  rawText?: string;
  gradedCountText?: string;
  submittedAt?: string;
  submittedCount?: number | null;
  attachments?: string[];
  needsReviewReason?: string;
}

export interface EvaluateZaloHomeworkCellOptions {
  requireQuiz?: boolean;
  expectedPracticeTasks?: number;
  expectedPracticeTaskIndices?: number[];
}

export interface EvaluateZaloHomeworkCellResult {
  status: ZaloHomeworkCellStatus;
  reason: string;
  needsReviewReason?: string;
  practiceDone: boolean;
  quizDone: boolean;
  missingQuiz?: boolean;
  incompleteTaskCount?: number;
  expectedPracticeTasks?: number;
  redoTaskIndices?: number[];
  unsubmittedTaskIndices?: number[];
  needsReviewTaskIndices?: number[];
}

/**
 * Shortens verbose LMS column titles (e.g. "Homework 12" -> "HW 12")
 * so all homework sessions fit compactly in the matrix and exported PNG.
 */
export function getHomeworkColumnShortLabel(title?: string, sessionNumber?: number): string {
  const clean = String(title || "").trim();
  if (!/^(?:homework|bài\s*tập|btvn)\b/i.test(clean)) {
    if (
      /(?:checkpoint|check\s*[-_]?\s*point|cp|bài\s*kiểm\s*tra(?:\s*định\s*kỳ)?(?:\s*lần)?|kiểm\s*tra\s*định\s*kỳ(?:\s*lần)?)\s*[-_#]?\s*0?2\b/i.test(
        clean
      )
    ) {
      return "CP 2";
    }
    if (
      /(?:checkpoint|check\s*[-_]?\s*point|cp|bài\s*kiểm\s*tra(?:\s*định\s*kỳ)?(?:\s*lần)?|kiểm\s*tra\s*định\s*kỳ(?:\s*lần)?)\s*[-_#]?\s*0?1\b/i.test(
        clean
      )
    ) {
      return "CP 1";
    }
  }
  const hwMatch = clean.match(/^homework\s*(\d+)$/i);
  if (hwMatch) {
    return `HW ${hwMatch[1]}`;
  }
  const buoiMatch = clean.match(/^(?:buổi|b)\s*(\d+)$/i);
  if (buoiMatch) {
    return `HW ${buoiMatch[1]}`;
  }
  if (clean.length > 0 && clean.length <= 10) {
    return clean;
  }
  if (typeof sessionNumber === "number" && Number.isFinite(sessionNumber) && sessionNumber > 0) {
    return `HW ${sessionNumber}`;
  }
  return clean.slice(0, 10) || "HW";
}

/**
 * Resolves whether practice and quiz parts of a homework cell are completed.
 * Submitted-ungraded LMS entries count as completed ("Đã làm") for practice.
 */
export function resolveHomeworkCompletionState(cell?: HomeworkCellInput | null): {
  practiceDone: boolean;
  quizDone: boolean;
} {
  if (!cell) {
    return { practiceDone: false, quizDone: false };
  }
  const practiceDone = cell.status === "GRADED" || cell.status === "SUBMITTED_UNGRADED";
  const quizDone = typeof cell.quizScore === "number" && Number.isFinite(cell.quizScore);
  return { practiceDone, quizDone };
}

/**
 * Builds the exact list of completion badges for a cell based on the active viewMode.
 * In "both" mode (Cách A), returns two separate items: Practice (TH) and Quiz (Q).
 */
export function getHomeworkCompletionItems(
  cell: HomeworkCellInput | null | undefined,
  viewMode: HomeworkViewMode
): HomeworkCompletionItem[] {
  const { practiceDone, quizDone } = resolveHomeworkCompletionState(cell);

  if (viewMode === "practice") {
    return [
      {
        key: "practice",
        prefix: null,
        done: practiceDone,
        label: practiceDone ? "Đã làm" : "Chưa làm",
      },
    ];
  }

  if (viewMode === "quiz") {
    return [
      {
        key: "quiz",
        prefix: null,
        done: quizDone,
        label: quizDone ? "Đã làm" : "Chưa làm",
      },
    ];
  }

  return [
    {
      key: "practice",
      prefix: "TH",
      done: practiceDone,
      label: practiceDone ? "Đã làm" : "Chưa làm",
    },
    {
      key: "quiz",
      prefix: "Q",
      done: quizDone,
      label: quizDone ? "Đã làm" : "Chưa làm",
    },
  ];
}

function parseGradedRatio(raw?: string): { graded: number; total: number } | null {
  if (typeof raw !== "string") return null;
  const m = raw.trim().match(/^(\d+)\s*\/\s*(\d+)$/);
  if (!m) return null;
  const graded = parseInt(m[1], 10);
  const total = parseInt(m[2], 10);
  if (!Number.isFinite(graded) || !Number.isFinite(total) || total <= 0) return null;
  return { graded, total };
}

function hasSubmissionEvidence(item: {
  submittedCount?: number | null;
  submittedAt?: string | null;
  attachments?: string[];
  content?: { attachments?: unknown[] } | null;
}): boolean {
  const topAttachments = Array.isArray(item.attachments) ? item.attachments.filter(Boolean) : [];
  const contentAttachments = Array.isArray(item.content?.attachments)
    ? item.content!.attachments.filter(Boolean)
    : [];
  return (
    (typeof item.submittedCount === "number" &&
      Number.isFinite(item.submittedCount) &&
      item.submittedCount > 0) ||
    Boolean(String(item.submittedAt || "").trim()) ||
    topAttachments.length > 0 ||
    contentAttachments.length > 0
  );
}

/**
 * Verified live MindX LMS contract (`v3.9.49`): `findStudentSubmissionByClass` NEVER emits
 * `status: "NOT_SUBMITTED"`. Unsubmitted practice tasks return `IN_PROGRESS` with explicit
 * integer `submittedCount === 0` and zero submission evidence (no attachments, blank/null `submittedAt`).
 * Fail-closed: `IN_PROGRESS` missing `submittedCount` (`undefined`/`null`) returns `false`
 * so ambiguous/incomplete payloads remain `NEEDS_REVIEW`.
 */
export function isConfirmedUnsubmittedInProgress(item?: {
  rawLmsStatus?: string | null;
  status?: string | null;
  submittedCount?: number | null;
  submittedAt?: string | null;
  attachments?: string[];
  content?: { attachments?: unknown[] } | null;
} | null): boolean {
  if (!item || typeof item !== "object") return false;
  const raw = String(
    item.rawLmsStatus !== undefined && item.rawLmsStatus !== null
      ? item.rawLmsStatus
      : item.status || ""
  )
    .trim()
    .toUpperCase();
  if (raw !== "IN_PROGRESS") return false;
  if (hasSubmissionEvidence(item)) return false;
  return (
    typeof item.submittedCount === "number" &&
    Number.isInteger(item.submittedCount) &&
    item.submittedCount === 0
  );
}

const BTVN_NEEDS_REVIEW_REASON_VI_MAP: Record<string, string> = {
  PRACTICE_TASK_IN_PROGRESS_UNVERIFIED: "Bài thực hành đang mở nhưng chưa xác minh lượt nộp",
  IN_PROGRESS_UNVERIFIED: "Bài đang mở nhưng chưa xác minh lượt nộp",
  EMPTY_CELL: "Ô trống trên LMS",
  MISSING_CELL_DATA: "Thiếu dữ liệu ô điểm",
  UNRECOGNIZED_TEXT: "Trạng thái chưa nhận diện được",
  INFERRED_FROM_REPORT_CARD: "Suy luận từ Phiếu điểm (chưa đối chiếu LMS)",
  DUPLICATE_TASK_CONFLICT: "Bản ghi bài thực hành trùng và mâu thuẫn",
  CONFLICTING_SUBMISSION_EVIDENCE: "Trạng thái nộp mâu thuẫn với tệp/lượt nộp",
  PRACTICE_TASK_UNVERIFIED_NOT_SUBMITTED: "Chưa xác minh được trạng thái chưa nộp",
  MISSING_EXPECTED_PRACTICE_TASKS: "Thiếu bài thực hành bắt buộc của lớp",
  MIXED_TASK_NEEDS_REVIEW: "Có bài thực hành chưa xác minh được",
  UNKNOWN_OR_CONFLICTING_SUBMISSION_STATUS: "Trạng thái bài nộp lạ hoặc mâu thuẫn trên LMS",
  EXTRA_ACTIVE_STUDENT_ON_LMS: "Học viên mới trên LMS chưa đồng bộ vào lớp",
  DUPLICATE_FULL_NAME_IN_CLASS: "Trùng họ tên trong danh sách lớp",
  AMBIGUOUS_SHORT_NAME_IN_CLASS: "Tên ngắn bị trùng với bạn khác trong lớp",
  NOT_ON_CLASS_ROSTER: "Không khớp danh sách lớp",
  MISSING_QUIZ_SCORE: "Chưa có điểm trắc nghiệm (Quiz)",
  PARTIAL_GRADED_WITHOUT_TASK_DETAILS: "Chấm chưa đủ bài và thiếu chi tiết từng bài",
  LEGACY_OR_UNVERIFIED_NOT_SUBMITTED: "Dữ liệu cache cũ chưa xác minh trạng thái chưa nộp",
  UNKNOWN_CELL_STATUS: "Trạng thái ô điểm không xác định",
  REPORT_CARD_SCORE_CONFLICTS_WITH_LOCAL_REDO: "Điểm Phiếu điểm mâu thuẫn với yêu cầu làm lại",
  MISSING_SCORE_ROW: "Thiếu dòng điểm của học viên trên bảng điểm",
  INACTIVE_ROW_CONTRADICTS_ACTIVE_ROSTER: "Trạng thái nghỉ/chuyển lớp lệch danh sách lớp",
  DUPLICATE_ROW_CONFLICT: "Trùng dòng học viên với kết quả mâu thuẫn",
  ROW_ID_COLLISION: "Trùng mã định danh học viên trên LMS",
  ROW_ID_NAME_MISMATCH: "Mã định danh và họ tên trên LMS không khớp",
  ONE_ROW_MULTIPLE_STUDENTS: "Một dòng bảng điểm khớp nhiều học viên",
  PRACTICE_TASK_REDO_REQUESTED: "Bài thực hành cần làm lại",
  CELL_REDO_REQUESTED: "Bài tập cần làm lại",
  PARTIAL_PRACTICE_TASK_NOT_SUBMITTED: "Còn bài thực hành chưa nộp",
  EXPLICIT_NOT_SUBMITTED: "Chưa nộp bài",
  ALL_REQUIRED_TASKS_DONE: "Đã hoàn thành đủ bài",
  CELL_GRADED: "Đã chấm điểm",
  CELL_SUBMITTED_UNGRADED: "Đã nộp (chờ chấm)",
};

/**
 * Formats internal BTVN / OCR `needsReviewReason` machine codes into concise,
 * teacher-friendly Vietnamese. Preserves already-human Vietnamese messages and
 * never leaks raw English ALL_CAPS codes to the UI.
 */
export function formatBtvnNeedsReviewReasonVi(reason?: string | null): string {
  const trimmed = String(reason || "").normalize("NFC").trim();
  if (!trimmed) {
    return "Cần đối chiếu trên LMS";
  }
  const upper = trimmed.toUpperCase();
  if (Object.prototype.hasOwnProperty.call(BTVN_NEEDS_REVIEW_REASON_VI_MAP, upper)) {
    return BTVN_NEEDS_REVIEW_REASON_VI_MAP[upper];
  }
  // Never leak any future/unknown internal ALL_CAPS machine code to teachers
  if (/^[A-Z][A-Z0-9_]{2,}$/.test(trimmed)) {
    return "Cần đối chiếu lại trên LMS";
  }
  return trimmed;
}

function normalizePositiveTaskIndices(indices?: number[] | null): number[] {
  if (!Array.isArray(indices) || indices.length === 0) return [];
  const unique = new Set<number>();
  for (const val of indices) {
    if (typeof val === "number" && Number.isInteger(val) && val > 0) {
      unique.add(val);
    }
  }
  return Array.from(unique).sort((a, b) => a - b);
}

/**
 * Extracts a 1-based practice task index ONLY from explicit positive integer `taskIndex`
 * or trailing digits of `category` (e.g. `PRACTICE_TASK2` -> `2`, `TASK_1` -> `1`).
 * Never fabricates a task number from array position when unnumbered/null (`B4` — v3.9.44).
 */
export function extractPracticeTaskIndex(
  task?: Pick<ZaloHomeworkTaskInput, "taskIndex" | "category"> | null,
  _fallbackIndex?: number
): number | null {
  if (
    task &&
    typeof task.taskIndex === "number" &&
    Number.isInteger(task.taskIndex) &&
    task.taskIndex > 0
  ) {
    return task.taskIndex;
  }
  const cat = String(task?.category || "").trim().toUpperCase();
  if (cat) {
    const m = cat.match(/(\d+)$/);
    if (m) {
      const parsed = parseInt(m[1], 10);
      if (Number.isInteger(parsed) && parsed > 0) {
        return parsed;
      }
    }
  }
  return null;
}

/**
 * Formats a public Zalo student display name with practice task numbers ONLY
 * (never appends Quiz / trắc nghiệm text):
 * - `[1]` -> `Hoàng Long (bài 1)`
 * - `[2, 1, 2]` -> `Minh Quân (bài 1, bài 2)`
 * - `[]` / `undefined` -> `Hoàng Long` (clean, no `()`)
 */
export function formatBtvnStudentWithTasks(
  displayName: string,
  taskIndices?: number[]
): string {
  const cleanName = String(displayName || "").normalize("NFC").trim();
  if (!cleanName) return "";
  const nums = normalizePositiveTaskIndices(taskIndices);
  if (nums.length === 0) return cleanName;
  return `${cleanName} (${nums.map((n) => `bài ${n}`).join(", ")})`;
}

/**
 * Strict Zalo BTVN cell evaluator (v3.9.42 / v3.9.43 — V01-V04, D01-D07, R01-R03).
 * Never alters report-card scoring (`resolveHomeworkCompletionState`).
 * Distinguishes:
 *  - "DONE": ALL required practice tasks are GRADED/SUBMITTED_UNGRADED (and quizDone if requireQuiz === true).
 *  - "REDO_REQUESTED": ANY required practice task (or cell) is REDO_REQUESTED (strictly order-invariant);
 *    also populates `unsubmittedTaskIndices` if another task in the same cell is explicitly NOT_SUBMITTED.
 *  - "NOT_SUBMITTED": ONLY when explicitly observed as not submitted (including live MindX LMS `IN_PROGRESS` with explicit integer `submittedCount === 0` and zero submission evidence; never blank/dash/unrecognized/report-card inferred/legacy missing observationKind).
 *  - "NEEDS_REVIEW": ambiguous, empty, unrecognized, report-card inferred, `IN_PROGRESS` without submission evidence AND missing `submittedCount`, missing tasks, or missing required quiz.
 */
export function evaluateZaloHomeworkCellStatus(
  cell?: ZaloHomeworkCellInput | null,
  options?: EvaluateZaloHomeworkCellOptions
): EvaluateZaloHomeworkCellResult {
  if (!cell) {
    return {
      status: "NEEDS_REVIEW",
      reason: "MISSING_CELL_DATA",
      practiceDone: false,
      quizDone: false,
    };
  }

  const quizDone = typeof cell.quizScore === "number" && Number.isFinite(cell.quizScore);
  const requireQuiz = options?.requireQuiz === true;

  if (cell.needsReviewReason && String(cell.needsReviewReason).trim()) {
    return {
      status: "NEEDS_REVIEW",
      reason: String(cell.needsReviewReason).trim(),
      practiceDone: false,
      quizDone,
    };
  }

  const obsKind = String(cell.observationKind || "").trim().toUpperCase();
  if (
    obsKind === "EMPTY_CELL" ||
    obsKind === "UNRECOGNIZED_TEXT" ||
    obsKind === "INFERRED_FROM_REPORT_CARD"
  ) {
    return {
      status: "NEEDS_REVIEW",
      reason: obsKind,
      practiceDone: false,
      quizDone,
    };
  }

  const ratio = parseGradedRatio(cell.gradedCountText);
  const practiceTasks = Array.isArray(cell.practiceTasks) ? cell.practiceTasks : [];
  const explicitExpectedIndices = normalizePositiveTaskIndices(
    options?.expectedPracticeTaskIndices
  );

  // Count distinct practice task keys so duplicate entries for the same taskIndex (B3)
  // do NOT inflate expectedTasks!
  const distinctObservedKeys = new Set<string>();
  let hasAnyUnnumberedPracticeTask = false;
  let hasAnyNumberedPracticeTask = false;
  for (let idx = 0; idx < practiceTasks.length; idx++) {
    const t = practiceTasks[idx];
    const explicitIdx = extractPracticeTaskIndex(t);
    if (explicitIdx !== null) {
      hasAnyNumberedPracticeTask = true;
      distinctObservedKeys.add(`IDX:${explicitIdx}`);
    } else {
      hasAnyUnnumberedPracticeTask = true;
      const subId = t?.submissionId ? String(t.submissionId).trim() : "";
      distinctObservedKeys.add(subId ? `SUB:${subId}` : `UNNUM:${idx}`);
    }
  }

  const expectedTasks = Math.max(
    typeof options?.expectedPracticeTasks === "number" && Number.isFinite(options.expectedPracticeTasks)
      ? Math.floor(options.expectedPracticeTasks)
      : 0,
    typeof cell.expectedPracticeTaskCount === "number" && Number.isFinite(cell.expectedPracticeTaskCount)
      ? Math.floor(cell.expectedPracticeTaskCount)
      : 0,
    distinctObservedKeys.size,
    ratio && practiceTasks.length === distinctObservedKeys.size ? ratio.total : 0,
    explicitExpectedIndices.length
  );

  const expectedTaskIndicesSet = new Set<number>(explicitExpectedIndices);
  if (
    !hasAnyUnnumberedPracticeTask &&
    (explicitExpectedIndices.length > 0 || hasAnyNumberedPracticeTask) &&
    expectedTaskIndicesSet.size < expectedTasks
  ) {
    for (let k = 1; k <= expectedTasks; k++) {
      if (expectedTaskIndicesSet.size >= expectedTasks) break;
      expectedTaskIndicesSet.add(k);
    }
  }
  const expectedTaskIndices = Array.from(expectedTaskIndicesSet).sort((a, b) => a - b);

  if (practiceTasks.length > 0) {
    let hasUnnumberedRedo = false;
    let hasUnnumberedExplicitNotSubmitted = false;
    let hasInProgressUnverified = false;
    let hasUnverifiedNotSubmitted = false;
    let hasConflictingSubmissionEvidence = false;
    let doneUnnumberedCount = 0;

    const observedTaskIndices = new Set<number>();
    const doneNumberedIndices = new Set<number>();
    const redoSet = new Set<number>();
    const unsubmittedSet = new Set<number>();
    const needsReviewSet = new Set<number>();
    const bucketsByTaskIndex = new Map<number, Set<string>>();
    const bucketsBySubId = new Map<string, Set<string>>();

    const recordTaskBucket = (tIdx: number | null, subId: string, bucket: string) => {
      if (tIdx !== null) {
        let bSet = bucketsByTaskIndex.get(tIdx);
        if (!bSet) {
          bSet = new Set<string>();
          bucketsByTaskIndex.set(tIdx, bSet);
        }
        bSet.add(bucket);
      } else if (subId) {
        let sSet = bucketsBySubId.get(subId);
        if (!sSet) {
          sSet = new Set<string>();
          bucketsBySubId.set(subId, sSet);
        }
        sSet.add(bucket);
      }
    };

    for (let idx = 0; idx < practiceTasks.length; idx++) {
      const task = practiceTasks[idx];
      const taskIndex = extractPracticeTaskIndex(task);
      const subId = task?.submissionId ? String(task.submissionId).trim() : "";
      if (taskIndex !== null) {
        observedTaskIndices.add(taskIndex);
      }

      const tStatus = String(task?.status || "").trim().toUpperCase();
      const tRaw = String(task?.rawLmsStatus || "").trim().toUpperCase();
      const tEvidence = hasSubmissionEvidence(task || {});
      const isExplicitNotSubRaw =
        tRaw === "NOT_SUBMITTED" ||
        tRaw === "UNSUBMITTED" ||
        tRaw === "NO_SUBMISSION" ||
        tRaw === "ASSIGNED" ||
        tRaw === "NEW";
      const isKnownTaskRaw =
        tRaw === "" ||
        tRaw === "MARKED" ||
        tRaw === "REDO" ||
        tRaw === "SUBMITTED" ||
        tRaw === "RE_SUBMITTED" ||
        tRaw === "RESUBMITTED" ||
        tRaw === "IN_PROGRESS" ||
        isExplicitNotSubRaw;

      if (tStatus === "REDO_REQUESTED" || tRaw === "REDO") {
        recordTaskBucket(taskIndex, subId, "REDO");
        if (taskIndex !== null) {
          redoSet.add(taskIndex);
        } else {
          hasUnnumberedRedo = true;
        }
      } else if (tRaw === "IN_PROGRESS" && !tEvidence) {
        if (
          (tStatus === "" || tStatus === "NOT_SUBMITTED" || tStatus === "IN_PROGRESS") &&
          isConfirmedUnsubmittedInProgress(task)
        ) {
          recordTaskBucket(taskIndex, subId, "NOT_SUBMITTED");
          if (taskIndex !== null) {
            unsubmittedSet.add(taskIndex);
          } else {
            hasUnnumberedExplicitNotSubmitted = true;
          }
        } else {
          recordTaskBucket(taskIndex, subId, "IN_PROGRESS_UNVERIFIED");
          hasInProgressUnverified = true;
          if (taskIndex !== null) needsReviewSet.add(taskIndex);
        }
      } else if (
        tEvidence &&
        (tStatus === "NOT_SUBMITTED" || tRaw === "MISSING_STATUS" || !isKnownTaskRaw)
      ) {
        // B2 (v3.9.44): Submission evidence conflicts with NOT_SUBMITTED or unknown/missing status
        recordTaskBucket(taskIndex, subId, "CONFLICTING_EVIDENCE");
        hasConflictingSubmissionEvidence = true;
        if (taskIndex !== null) needsReviewSet.add(taskIndex);
      } else if (tStatus === "GRADED" || tStatus === "SUBMITTED_UNGRADED") {
        recordTaskBucket(taskIndex, subId, "DONE");
        if (taskIndex !== null) {
          doneNumberedIndices.add(taskIndex);
        } else {
          doneUnnumberedCount++;
        }
      } else if (tStatus === "NOT_SUBMITTED") {
        if (isExplicitNotSubRaw || (tRaw === "" && obsKind === "EXPLICIT_NOT_SUBMITTED")) {
          recordTaskBucket(taskIndex, subId, "NOT_SUBMITTED");
          if (taskIndex !== null) {
            unsubmittedSet.add(taskIndex);
          } else {
            hasUnnumberedExplicitNotSubmitted = true;
          }
        } else {
          recordTaskBucket(taskIndex, subId, "UNVERIFIED");
          hasUnverifiedNotSubmitted = true;
          if (taskIndex !== null) needsReviewSet.add(taskIndex);
        }
      } else {
        recordTaskBucket(taskIndex, subId, "UNVERIFIED");
        hasUnverifiedNotSubmitted = true;
        if (taskIndex !== null) needsReviewSet.add(taskIndex);
      }
    }

    // B3 (v3.9.44): Detect duplicate entries sharing the same explicit taskIndex (or same submissionId)
    // with contradictory outcome buckets (order-invariant!). Quarantine completely into needsReviewSet.
    const duplicateConflictSet = new Set<number>();
    for (const [tIdx, buckets] of bucketsByTaskIndex.entries()) {
      if (buckets.size > 1) {
        duplicateConflictSet.add(tIdx);
      }
    }
    let hasUnnumberedDuplicateConflict = false;
    for (const buckets of bucketsBySubId.values()) {
      if (buckets.size > 1) {
        hasUnnumberedDuplicateConflict = true;
      }
    }
    for (const dupIdx of duplicateConflictSet) {
      redoSet.delete(dupIdx);
      unsubmittedSet.delete(dupIdx);
      doneNumberedIndices.delete(dupIdx);
      needsReviewSet.add(dupIdx);
    }

    const hasDuplicateTaskConflict =
      duplicateConflictSet.size > 0 || hasUnnumberedDuplicateConflict;
    const hasRedo = redoSet.size > 0 || hasUnnumberedRedo;
    const hasExplicitNotSubmitted =
      unsubmittedSet.size > 0 || hasUnnumberedExplicitNotSubmitted;
    const doneCount = doneNumberedIndices.size + doneUnnumberedCount;

    // Track any expected practice task slots missing from observed `practiceTasks`
    const missingExpectedTaskIndices: number[] = [];
    for (const expIdx of expectedTaskIndices) {
      if (!observedTaskIndices.has(expIdx)) {
        missingExpectedTaskIndices.push(expIdx);
        needsReviewSet.add(expIdx);
      }
    }

    // Ensure the same task index never contradicts itself between REDO and NOT_SUBMITTED
    for (const rIdx of redoSet) {
      unsubmittedSet.delete(rIdx);
    }

    const redoTaskIndices = Array.from(redoSet).sort((a, b) => a - b);
    const unsubmittedTaskIndices = Array.from(unsubmittedSet).sort((a, b) => a - b);
    const needsReviewTaskIndices = Array.from(needsReviewSet).sort((a, b) => a - b);
    const secondaryNeedsReviewReason =
      needsReviewTaskIndices.length > 0 || hasDuplicateTaskConflict || hasConflictingSubmissionEvidence
        ? hasDuplicateTaskConflict
          ? "DUPLICATE_TASK_CONFLICT"
          : hasConflictingSubmissionEvidence
            ? "CONFLICTING_SUBMISSION_EVIDENCE"
            : hasInProgressUnverified
              ? "PRACTICE_TASK_IN_PROGRESS_UNVERIFIED"
              : hasUnverifiedNotSubmitted
                ? "PRACTICE_TASK_UNVERIFIED_NOT_SUBMITTED"
                : missingExpectedTaskIndices.length > 0
                  ? "MISSING_EXPECTED_PRACTICE_TASKS"
                  : "MIXED_TASK_NEEDS_REVIEW"
        : undefined;

    // Order-invariant priority:
    // DUPLICATE_TASK_CONFLICT > CONFLICTING_SUBMISSION_EVIDENCE > REDO > IN_PROGRESS_UNVERIFIED / UNVERIFIED_NOT_SUBMITTED > EXPLICIT_NOT_SUBMITTED > MISSING_EXPECTED_PRACTICE_TASKS > Quiz check > DONE
    if (hasDuplicateTaskConflict) {
      return {
        status: "NEEDS_REVIEW",
        reason: "DUPLICATE_TASK_CONFLICT",
        practiceDone: false,
        quizDone,
        incompleteTaskCount: Math.max(1, expectedTasks - doneCount),
        expectedPracticeTasks: expectedTasks,
        ...(redoTaskIndices.length > 0 ? { redoTaskIndices } : {}),
        ...(unsubmittedTaskIndices.length > 0 ? { unsubmittedTaskIndices } : {}),
        ...(needsReviewTaskIndices.length > 0 ? { needsReviewTaskIndices } : {}),
      };
    }

    if (hasConflictingSubmissionEvidence) {
      return {
        status: "NEEDS_REVIEW",
        reason: "CONFLICTING_SUBMISSION_EVIDENCE",
        practiceDone: false,
        quizDone,
        incompleteTaskCount: Math.max(1, expectedTasks - doneCount),
        expectedPracticeTasks: expectedTasks,
        ...(redoTaskIndices.length > 0 ? { redoTaskIndices } : {}),
        ...(unsubmittedTaskIndices.length > 0 ? { unsubmittedTaskIndices } : {}),
        ...(needsReviewTaskIndices.length > 0 ? { needsReviewTaskIndices } : {}),
      };
    }

    if (hasRedo) {
      return {
        status: "REDO_REQUESTED",
        reason: "PRACTICE_TASK_REDO_REQUESTED",
        ...(secondaryNeedsReviewReason ? { needsReviewReason: secondaryNeedsReviewReason } : {}),
        practiceDone: false,
        quizDone,
        incompleteTaskCount: Math.max(1, expectedTasks - doneCount),
        expectedPracticeTasks: expectedTasks,
        ...(redoTaskIndices.length > 0 ? { redoTaskIndices } : {}),
        ...(unsubmittedTaskIndices.length > 0 ? { unsubmittedTaskIndices } : {}),
        ...(needsReviewTaskIndices.length > 0 ? { needsReviewTaskIndices } : {}),
      };
    }

    if (hasInProgressUnverified) {
      return {
        status: "NEEDS_REVIEW",
        reason: "PRACTICE_TASK_IN_PROGRESS_UNVERIFIED",
        practiceDone: false,
        quizDone,
        incompleteTaskCount: Math.max(1, expectedTasks - doneCount),
        expectedPracticeTasks: expectedTasks,
        ...(redoTaskIndices.length > 0 ? { redoTaskIndices } : {}),
        ...(unsubmittedTaskIndices.length > 0 ? { unsubmittedTaskIndices } : {}),
        ...(needsReviewTaskIndices.length > 0 ? { needsReviewTaskIndices } : {}),
      };
    }

    if (hasUnverifiedNotSubmitted) {
      return {
        status: "NEEDS_REVIEW",
        reason: "PRACTICE_TASK_UNVERIFIED_NOT_SUBMITTED",
        practiceDone: false,
        quizDone,
        incompleteTaskCount: Math.max(1, expectedTasks - doneCount),
        expectedPracticeTasks: expectedTasks,
        ...(redoTaskIndices.length > 0 ? { redoTaskIndices } : {}),
        ...(unsubmittedTaskIndices.length > 0 ? { unsubmittedTaskIndices } : {}),
        ...(needsReviewTaskIndices.length > 0 ? { needsReviewTaskIndices } : {}),
      };
    }

    if (hasExplicitNotSubmitted) {
      return {
        status: "NOT_SUBMITTED",
        reason:
          doneCount === 0
            ? "EXPLICIT_NOT_SUBMITTED"
            : "PARTIAL_PRACTICE_TASK_NOT_SUBMITTED",
        ...(secondaryNeedsReviewReason ? { needsReviewReason: secondaryNeedsReviewReason } : {}),
        practiceDone: false,
        quizDone,
        incompleteTaskCount: Math.max(1, expectedTasks - doneCount),
        expectedPracticeTasks: expectedTasks,
        ...(unsubmittedTaskIndices.length > 0 ? { unsubmittedTaskIndices } : {}),
        ...(needsReviewTaskIndices.length > 0 ? { needsReviewTaskIndices } : {}),
      };
    }

    if (
      (expectedTasks > 0 && doneCount < expectedTasks) ||
      missingExpectedTaskIndices.length > 0
    ) {
      return {
        status: "NEEDS_REVIEW",
        reason: "MISSING_EXPECTED_PRACTICE_TASKS",
        practiceDone: false,
        quizDone,
        incompleteTaskCount: Math.max(
          expectedTasks - doneCount,
          missingExpectedTaskIndices.length
        ),
        expectedPracticeTasks: expectedTasks,
        ...(needsReviewTaskIndices.length > 0 ? { needsReviewTaskIndices } : {}),
      };
    }

    if (requireQuiz && !quizDone) {
      return {
        status: "NEEDS_REVIEW",
        reason: "MISSING_QUIZ_SCORE",
        practiceDone: true,
        quizDone: false,
        missingQuiz: true,
        expectedPracticeTasks: expectedTasks,
      };
    }

    return {
      status: "DONE",
      reason: "ALL_REQUIRED_TASKS_DONE",
      practiceDone: true,
      quizDone,
      expectedPracticeTasks: expectedTasks,
    };
  }

  // No practiceTasks array: evaluate summary cell strictly
  const statusUp = String(cell.status || "").trim().toUpperCase();
  const rawLmsUp = String(cell.rawLmsStatus || "").trim().toUpperCase();

  if (statusUp === "REDO_REQUESTED" || rawLmsUp === "REDO") {
    return {
      status: "REDO_REQUESTED",
      reason: "CELL_REDO_REQUESTED",
      practiceDone: false,
      quizDone,
      ...(expectedTasks > 0 ? { expectedPracticeTasks: expectedTasks } : {}),
      ...(expectedTaskIndices.length === 1 ? { redoTaskIndices: expectedTaskIndices } : {}),
    };
  }

  if (rawLmsUp === "IN_PROGRESS" && !hasSubmissionEvidence(cell)) {
    if (
      (statusUp === "" || statusUp === "NOT_SUBMITTED" || statusUp === "IN_PROGRESS") &&
      isConfirmedUnsubmittedInProgress(cell)
    ) {
      return {
        status: "NOT_SUBMITTED",
        reason: "EXPLICIT_NOT_SUBMITTED",
        practiceDone: false,
        quizDone,
        ...(expectedTasks > 0 ? { expectedPracticeTasks: expectedTasks } : {}),
        ...(expectedTaskIndices.length > 0
          ? { unsubmittedTaskIndices: expectedTaskIndices }
          : {}),
      };
    }
    return {
      status: "NEEDS_REVIEW",
      reason: "IN_PROGRESS_UNVERIFIED",
      practiceDone: false,
      quizDone,
      ...(expectedTasks > 0 ? { expectedPracticeTasks: expectedTasks } : {}),
      ...(expectedTaskIndices.length > 0 ? { needsReviewTaskIndices: expectedTaskIndices } : {}),
    };
  }

  if (statusUp === "GRADED" || statusUp === "SUBMITTED_UNGRADED") {
    // If gradedCountText indicates partial completion (e.g. 1/2) without practiceTasks to verify remaining task(s)
    if (statusUp === "GRADED" && ratio && ratio.graded < ratio.total) {
      return {
        status: "NEEDS_REVIEW",
        reason: "PARTIAL_GRADED_WITHOUT_TASK_DETAILS",
        practiceDone: false,
        quizDone,
        incompleteTaskCount: ratio.total - ratio.graded,
        expectedPracticeTasks: ratio.total,
      };
    }
    if (requireQuiz && !quizDone) {
      return {
        status: "NEEDS_REVIEW",
        reason: "MISSING_QUIZ_SCORE",
        practiceDone: true,
        quizDone: false,
        missingQuiz: true,
      };
    }
    return {
      status: "DONE",
      reason: statusUp === "GRADED" ? "CELL_GRADED" : "CELL_SUBMITTED_UNGRADED",
      practiceDone: true,
      quizDone,
    };
  }

  if (statusUp === "NOT_SUBMITTED") {
    const cellHasEvidence = hasSubmissionEvidence(cell);
    const isCellExplicitNotSubRaw =
      rawLmsUp === "" ||
      rawLmsUp === "NOT_SUBMITTED" ||
      rawLmsUp === "UNSUBMITTED" ||
      rawLmsUp === "NO_SUBMISSION" ||
      rawLmsUp === "ASSIGNED" ||
      rawLmsUp === "NEW";
    if (cellHasEvidence) {
      return {
        status: "NEEDS_REVIEW",
        reason: "CONFLICTING_SUBMISSION_EVIDENCE",
        practiceDone: false,
        quizDone,
        ...(expectedTasks > 0 ? { expectedPracticeTasks: expectedTasks } : {}),
        ...(expectedTaskIndices.length > 0 ? { needsReviewTaskIndices: expectedTaskIndices } : {}),
      };
    }
    if (!isCellExplicitNotSubRaw) {
      return {
        status: "NEEDS_REVIEW",
        reason: "UNKNOWN_CELL_STATUS",
        practiceDone: false,
        quizDone,
        ...(expectedTasks > 0 ? { expectedPracticeTasks: expectedTasks } : {}),
        ...(expectedTaskIndices.length > 0 ? { needsReviewTaskIndices: expectedTaskIndices } : {}),
      };
    }
    if (obsKind === "EXPLICIT_NOT_SUBMITTED") {
      return {
        status: "NOT_SUBMITTED",
        reason: "EXPLICIT_NOT_SUBMITTED",
        practiceDone: false,
        quizDone,
        ...(expectedTasks > 0 ? { expectedPracticeTasks: expectedTasks } : {}),
        ...(expectedTaskIndices.length > 0
          ? { unsubmittedTaskIndices: expectedTaskIndices }
          : {}),
      };
    }
    // Legacy cache cell missing observationKind (or ambiguous) -> NEVER blindly blame as NOT_SUBMITTED!
    return {
      status: "NEEDS_REVIEW",
      reason: "LEGACY_OR_UNVERIFIED_NOT_SUBMITTED",
      practiceDone: false,
      quizDone,
      ...(expectedTasks > 0 ? { expectedPracticeTasks: expectedTasks } : {}),
      ...(expectedTaskIndices.length > 0 ? { needsReviewTaskIndices: expectedTaskIndices } : {}),
    };
  }

  return {
    status: "NEEDS_REVIEW",
    reason: "UNKNOWN_CELL_STATUS",
    practiceDone: false,
    quizDone,
  };
}
