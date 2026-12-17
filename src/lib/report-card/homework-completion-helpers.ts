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
}

export interface EvaluateZaloHomeworkCellResult {
  status: ZaloHomeworkCellStatus;
  reason: string;
  practiceDone: boolean;
  quizDone: boolean;
  missingQuiz?: boolean;
  incompleteTaskCount?: number;
  expectedPracticeTasks?: number;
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
  submittedAt?: string;
  attachments?: string[];
}): boolean {
  return (
    (typeof item.submittedCount === "number" &&
      Number.isFinite(item.submittedCount) &&
      item.submittedCount > 0) ||
    Boolean(String(item.submittedAt || "").trim()) ||
    (Array.isArray(item.attachments) && item.attachments.length > 0)
  );
}

/**
 * Strict Zalo BTVN cell evaluator (v3.9.42 — V01-V04, D01-D07, R01-R03).
 * Never alters report-card scoring (`resolveHomeworkCompletionState`).
 * Distinguishes:
 *  - "DONE": ALL required practice tasks are GRADED/SUBMITTED_UNGRADED (and quizDone if requireQuiz === true).
 *  - "REDO_REQUESTED": ANY required practice task (or cell) is REDO_REQUESTED (strictly order-invariant).
 *  - "NOT_SUBMITTED": ONLY when explicitly observed as not submitted (never blank/dash/unrecognized/report-card inferred/legacy missing observationKind).
 *  - "NEEDS_REVIEW": ambiguous, empty, unrecognized, report-card inferred, IN_PROGRESS without submission evidence, missing tasks, or missing required quiz.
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
  const expectedTasks = Math.max(
    typeof options?.expectedPracticeTasks === "number" && Number.isFinite(options.expectedPracticeTasks)
      ? options.expectedPracticeTasks
      : 0,
    typeof cell.expectedPracticeTaskCount === "number" && Number.isFinite(cell.expectedPracticeTaskCount)
      ? cell.expectedPracticeTaskCount
      : 0,
    practiceTasks.length,
    ratio ? ratio.total : 0
  );

  if (practiceTasks.length > 0) {
    let hasRedo = false;
    let hasInProgressUnverified = false;
    let hasExplicitNotSubmitted = false;
    let hasUnverifiedNotSubmitted = false;
    let doneCount = 0;

    for (const task of practiceTasks) {
      const tStatus = String(task?.status || "").trim().toUpperCase();
      const tRaw = String(task?.rawLmsStatus || "").trim().toUpperCase();
      const tEvidence = hasSubmissionEvidence(task || {});

      if (tStatus === "REDO_REQUESTED" || tRaw === "REDO") {
        hasRedo = true;
      } else if (tRaw === "IN_PROGRESS" && !tEvidence) {
        hasInProgressUnverified = true;
      } else if (tStatus === "GRADED" || tStatus === "SUBMITTED_UNGRADED") {
        doneCount++;
      } else if (tStatus === "NOT_SUBMITTED") {
        if (
          tRaw === "NOT_SUBMITTED" ||
          tRaw === "UNSUBMITTED" ||
          tRaw === "NO_SUBMISSION" ||
          obsKind === "EXPLICIT_NOT_SUBMITTED"
        ) {
          hasExplicitNotSubmitted = true;
        } else {
          hasUnverifiedNotSubmitted = true;
        }
      } else {
        hasUnverifiedNotSubmitted = true;
      }
    }

    // Order-invariant priority: REDO > IN_PROGRESS_UNVERIFIED / missing tasks > NOT_SUBMITTED > Quiz check > DONE
    if (hasRedo) {
      return {
        status: "REDO_REQUESTED",
        reason: "PRACTICE_TASK_REDO_REQUESTED",
        practiceDone: false,
        quizDone,
        incompleteTaskCount: Math.max(1, expectedTasks - doneCount),
        expectedPracticeTasks: expectedTasks,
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
      };
    }

    if (hasExplicitNotSubmitted) {
      return {
        status: "NOT_SUBMITTED",
        reason:
          doneCount === 0
            ? "EXPLICIT_NOT_SUBMITTED"
            : "PARTIAL_PRACTICE_TASK_NOT_SUBMITTED",
        practiceDone: false,
        quizDone,
        incompleteTaskCount: Math.max(1, expectedTasks - doneCount),
        expectedPracticeTasks: expectedTasks,
      };
    }

    if (expectedTasks > 0 && doneCount < expectedTasks) {
      return {
        status: "NEEDS_REVIEW",
        reason: "MISSING_EXPECTED_PRACTICE_TASKS",
        practiceDone: false,
        quizDone,
        incompleteTaskCount: expectedTasks - doneCount,
        expectedPracticeTasks: expectedTasks,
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
    };
  }

  if (rawLmsUp === "IN_PROGRESS" && !hasSubmissionEvidence(cell)) {
    return {
      status: "NEEDS_REVIEW",
      reason: "IN_PROGRESS_UNVERIFIED",
      practiceDone: false,
      quizDone,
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
    if (obsKind === "EXPLICIT_NOT_SUBMITTED") {
      return {
        status: "NOT_SUBMITTED",
        reason: "EXPLICIT_NOT_SUBMITTED",
        practiceDone: false,
        quizDone,
      };
    }
    // Legacy cache cell missing observationKind (or ambiguous) -> NEVER blindly blame as NOT_SUBMITTED!
    return {
      status: "NEEDS_REVIEW",
      reason: "LEGACY_OR_UNVERIFIED_NOT_SUBMITTED",
      practiceDone: false,
      quizDone,
    };
  }

  return {
    status: "NEEDS_REVIEW",
    reason: "UNKNOWN_CELL_STATUS",
    practiceDone: false,
    quizDone,
  };
}
