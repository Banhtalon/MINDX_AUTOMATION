/**
 * Pure helper (L07 v3.9.40) for deciding whether Session 14 Class Summary
 * should be uploaded during an evaluation upload request.
 *
 * Keeps upload-scope rules deterministic and shared without adding any
 * non-route exports to Next.js API route handlers.
 */

export interface Session14ClassSummaryUploadScopeInput {
  uploadClassSummary?: boolean;
  explicitSummaryHtml?: string;
  hasExplicitStudentIdsParam: boolean;
  targetRowsCount: number;
  isLiveLms: boolean;
}

/**
 * Determines whether Slot 14 Class Summary upload should execute:
 * 1. `uploadClassSummary === false` ALWAYS disables Class Summary upload,
 *    even when `explicitSummaryHtml` is non-empty (`summary/disabled-html`).
 * 2. When explicit `studentIds` matched 0 evaluation rows (`targetRowsCount === 0`),
 *    NEVER upload Class Summary (`summary/unknown`, `summary/known-no-eval`).
 * 3. Otherwise, allow upload when `explicitSummaryHtml` is non-empty,
 *    `uploadClassSummary === true` (preserving Owner decision `N1` for DRAFT
 *    summaries when HTML is omitted), or live LMS default (`uploadClassSummary !== false`).
 */
export function resolveSession14ClassSummaryUploadScope(
  input: Session14ClassSummaryUploadScopeInput
): boolean {
  if (input.uploadClassSummary === false) {
    return false;
  }
  if (input.hasExplicitStudentIdsParam && input.targetRowsCount <= 0) {
    return false;
  }
  const cleanExplicitHtml = String(input.explicitSummaryHtml || "").trim();
  return (
    cleanExplicitHtml.length > 0 ||
    input.uploadClassSummary === true ||
    (input.isLiveLms && input.uploadClassSummary !== false)
  );
}
