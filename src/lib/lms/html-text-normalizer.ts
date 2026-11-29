/**
 * Single Source of Truth for HTML-to-PlainText & Read-after-Write Normalization
 *
 * Dùng chung cho:
 * - `src/lib/lms/lms-write-client.ts` (Buổi 1..13, Checkpoint, Buổi 14, Summary/Homework)
 * - `src/lib/playwright/save-comments.ts` (Playwright fallback Pass 2 & Network Interceptor)
 * - `src/lib/playwright/sync-class.ts` (Đồng bộ nhận xét LMS -> SQLite)
 * - `src/lib/playwright/session14-eval-uploader.ts` (Playwright fallback Buổi 14)
 */

// Safe quoted-attribute fragment so `title="a > b"` never terminates a tag early (linear-time, no ReDoS)
const TAG_TAIL = `(?:\\s(?:[^>"']|"[^"]*"|'[^']*')*|\\/)?>`;

const HTML_COMMENT_RE = /<!--[\s\S]*?-->/g;
const BR_TAG_RE = new RegExp(`<br${TAG_TAIL}`, "gi");
const BLOCK_TAG_RE = new RegExp(
  `<\\/?(?:p|div|li|ul|ol|tr|h[1-6]|blockquote|section|article)${TAG_TAIL}`,
  "gi"
);
const BLOCK_OPEN_AFTER_TEXT_RE = new RegExp(
  `([^\\n])<(?:p|div|li|tr|h[1-6]|blockquote|section|article)${TAG_TAIL}`,
  "gi"
);
const BLOCK_CLOSE_LINE_RE = new RegExp(
  `<\\/(?:p|div|li|tr|h[1-6]|blockquote|section|article)${TAG_TAIL}`,
  "gi"
);
const BLOCK_CONTAINER_RE = new RegExp(
  `<\\/?(?:p|div|li|ul|ol|tr|h[1-6]|blockquote|section|article)${TAG_TAIL}`,
  "gi"
);
// Inline formatting tags MUST strip to "" (never " ") so `<strong>Mất tập trung</strong>:` or
// `<strong>Grid.</strong>,` never gains a spurious space before punctuation.
const INLINE_TAG_RE = new RegExp(
  `<\\/?(?:strong|b|em|i|u|s|strike|del|ins|mark|sub|sup|code|small|span|a|font|kbd|abbr|var|samp|cite|q|time|label|bdi|bdo|wbr)${TAG_TAIL}`,
  "gi"
);
// Match remaining real HTML tags (`<td>`, `<hr />`, `<img ...>`) without swallowing plain math like `a < b && c > d`
const OTHER_HTML_TAG_RE = new RegExp(`<\\/?[a-z][a-z0-9:-]*${TAG_TAIL}`, "gi");
const ZERO_WIDTH_RE = /[\u200B\uFEFF]/g;
const LEADING_GENERAL_PREFIX_RE =
  /^-\s*(?:Đánh giá chung|General assessment|Nhận xét chung)\s*:\s*/i;

/**
 * Single-pass HTML entity decoder.
 * Prevents double-decoding (`&amp;lt;` -> `&lt;`, never `<`) and guards against
 * invalid surrogate / out-of-range code points so `String.fromCodePoint` never throws.
 */
export function decodeHtmlEntitiesSinglePass(raw: string): string {
  return String(raw || "").replace(
    /&(?:nbsp|amp|lt|gt|quot|apos|#\d+|#x[0-9a-f]+);/gi,
    (entity) => {
      const lower = entity.toLowerCase();
      if (lower === "&nbsp;") return " ";
      if (lower === "&amp;") return "&";
      if (lower === "&lt;") return "<";
      if (lower === "&gt;") return ">";
      if (lower === "&quot;") return '"';
      if (lower === "&apos;") return "'";
      if (lower.startsWith("&#x")) {
        const code = parseInt(lower.slice(3, -1), 16);
        if (code === 0x09 || code === 0x0a || code === 0x0d || code === 0xa0) return " ";
        return Number.isFinite(code) &&
          code >= 0x20 &&
          code <= 0x10ffff &&
          (code < 0xd800 || code > 0xdfff)
          ? String.fromCodePoint(code)
          : entity;
      }
      if (lower.startsWith("&#")) {
        const code = parseInt(lower.slice(2, -1), 10);
        if (code === 9 || code === 10 || code === 13 || code === 160) return " ";
        return Number.isFinite(code) &&
          code >= 0x20 &&
          code <= 0x10ffff &&
          (code < 0xd800 || code > 0xdfff)
          ? String.fromCodePoint(code)
          : entity;
      }
      return entity;
    }
  );
}

/**
 * Strips HTML markup to plain text while preserving block/line boundaries as `\n`
 * and stripping inline formatting tags to `""` (zero spurious spaces).
 */
export function stripHtmlTagsToPlainText(rawHtml: string): string {
  return decodeHtmlEntitiesSinglePass(
    String(rawHtml || "")
      .replace(HTML_COMMENT_RE, "")
      .replace(BR_TAG_RE, "\n")
      .replace(BLOCK_TAG_RE, "\n")
      .replace(INLINE_TAG_RE, "")
      .replace(OTHER_HTML_TAG_RE, " ")
  ).replace(ZERO_WIDTH_RE, "");
}

/**
 * Converts LMS HTML comment content into clean multi-line plain text suitable for
 * syncing into SQLite / displaying in teacher textareas (`<p>A</p><p>B</p>` -> `A\nB`).
 */
export function stripLmsHtmlToDisplayLines(rawHtml?: string | null): string {
  return decodeHtmlEntitiesSinglePass(
    String(rawHtml || "")
      .replace(HTML_COMMENT_RE, "")
      .replace(BR_TAG_RE, "\n")
      .replace(BLOCK_CLOSE_LINE_RE, "\n")
      .replace(BLOCK_OPEN_AFTER_TEXT_RE, "$1\n")
      .replace(BLOCK_CONTAINER_RE, "")
      .replace(INLINE_TAG_RE, "")
      .replace(OTHER_HTML_TAG_RE, " ")
  )
    .replace(ZERO_WIDTH_RE, "")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * Normalizes an **HTML** string (from LMS GraphQL / Quill / rendered HTML) into
 * single-line plain text for strict Read-after-Write equality checks.
 */
export function normalizePlainTextForEval(rawHtml: string): string {
  return stripHtmlTagsToPlainText(rawHtml)
    .normalize("NFC")
    .replace(/\*\*([^*\n]+)\*\*/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Normalizes a **RAW PLAIN TEXT / MARKDOWN** string (NOT HTML-escaped!) for
 * comparison against HTML normalized by `normalizePlainTextForEval`.
 * Never strips literal `<tags>` or decodes literal `&entities;` from teacher/Web text.
 */
export function normalizeRawPlainTextForEval(rawPlain: string): string {
  return String(rawPlain || "")
    .replace(ZERO_WIDTH_RE, "")
    .normalize("NFC")
    .replace(/\*\*([^*\n]+)\*\*/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Canonical LMS HTML comment normalizer shared across API Write (`lms-write-client.ts`)
 * and Playwright fallback (`save-comments.ts`).
 */
export function normalizeLmsCommentHtmlForCompare(rawHtml: string): string {
  return normalizePlainTextForEval(rawHtml)
    .replace(LEADING_GENERAL_PREFIX_RE, "")
    .trim();
}
