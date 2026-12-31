/**
 * MINDX AUTOMATION BOT — ZALO RICH TEXT (WCAG AA) & SECTION EXTRACTORS (v3.9.75)
 *
 * Strictly pure client/isomorphic module (ZERO server / Node / fs / DB imports).
 * Provides:
 *  - `escapeHtmlStrict`: anti-XSS HTML escaping preserving `*.py`, `a * b`, `x ** 2`, `__init__`, URLs.
 *  - `convertZaloTextToRichHtml`: WCAG AA (>= 4.5:1 on white) HTML clipboard fragment for Zalo PC.
 *  - `copyZaloToClipboard`: dual-format (`text/html` + `text/plain`) clipboard copy with graceful fallback.
 *  - `extractZaloNewHomeworkOnly` / `extractZaloOldBtvnStatusOnly`: fail-closed section splitters.
 */

export const ZALO_RICH_TEXT_COLORS = {
  /** #c2410c — 5.18:1 contrast on #ffffff (greetings / openings) */
  greetingOrange: { hex: "#c2410c", rgb: "rgb(194, 65, 12)" },
  /** #dc2626 — 4.83:1 contrast on #ffffff (section headings) */
  headingRed: { hex: "#dc2626", rgb: "rgb(220, 38, 38)" },
  /** #1d4ed8 — 6.70:1 contrast on #ffffff (lesson title, class code, time/deadline) */
  accentBlue: { hex: "#1d4ed8", rgb: "rgb(29, 78, 216)" },
  /** #15803d — 5.13:1 contrast on #ffffff (thanks / checkmarks) */
  positiveGreen: { hex: "#15803d", rgb: "rgb(21, 128, 61)" },
  /** #1e293b — 14.68:1 contrast on #ffffff (body text, 12pt) */
  bodySlate: { hex: "#1e293b", rgb: "rgb(30, 41, 59)" },
} as const;

export type ZaloCopyMode = "plain" | "rich";

export interface CopyZaloClipboardResult {
  ok: boolean;
  actualMode: "rich" | "plain" | "failed";
  fallbackUsed: boolean;
  error?: string;
}

export interface ZaloSectionExtractResult {
  ok: boolean;
  text: string;
  ambiguous: boolean;
  reason?: string;
}

export interface ExtractZaloNewHomeworkOptions {
  /** Optional class roster full names used to fail-closed if any student name leaks into extracted homework lines. */
  classRosterNames?: string[];
}

/**
 * Strict anti-XSS HTML escaping for text nodes.
 * Preserves technical tokens (`*.py`, `a * b`, `x ** 2`, `__init__`, URLs) verbatim
 * without running Markdown parsers or injecting raw HTML tags.
 */
export function escapeHtmlStrict(raw: string): string {
  return String(raw ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const GREETING_LINE_REGEX =
  /^(?:@All\b|📢\s*TỔNG\s+KẾT|🎉\s*CHÀO\s+MỪNG|Kính\s+gửi\s+[Qq]uý\s+[Pp]hụ\s+huynh)/iu;

const HEADING_LINE_REGEX =
  /^(?:📘\s*NỘI\s+DUNG\s+BUỔI\s+HỌC|📝\s*NỘI\s+DUNG\s+BUỔI\s+HỌC|📍\s*NHỮNG\s+ĐIỂM\s+CẦN\s+LƯU\s+Ý|📝\s*NHIỆM\s+VỤ\s+KHI\s+VỀ\s+NHÀ|📝\s*DẶN\s+DÒ\s+SAU\s+KHÓA\s+HỌC|🏡\s*BÀI\s+TẬP\s+VỀ\s+NHÀ|🏡\s*DẶN\s+DÒ\s+SAU\s+KHÓA\s+HỌC|📌\s*NỘI\s+DUNG\s+BUỔI\s+HỌC\s+KẾ\s+TIẾP|🗓\s*BUỔI\s+HỌC\s+TIẾP\s+THEO|🗓\s*THÔNG\s+TIN\s+LỚP\s+HỌC|🎓\s*TỔNG\s+KẾT\s+KHÓA\s+HỌC|🎯\s*ĐÁNH\s+GIÁ\s+QUÁ\s+TRÌNH|🌟\s*CẬP\s+NHẬT\s+TÌNH\s+HÌNH\s+CHUNG|🌟\s*TÌNH\s+HÌNH\s+HỌC\s+TẬP|🚀\s*TIẾN\s+ĐỘ\s+SẢN\s+PHẨM|📊\s*TÌNH\s+TRẠNG\s+BÀI\s+TẬP\s+VỀ\s+NHÀ|📸\s*HÌNH\s+ẢNH\s*&\s*TÀI\s+LIỆU|💬\s*GỢI\s+Ý\s+BA\s+MẸ|🎒\s*CHUẨN\s+BỊ\s+BUỔI\s+HỌC)/iu;

const ACCENT_BLUE_LINE_REGEX =
  /^(?:Mã\s+lớp\s*:|BÀI\s+\d+\s*:|📚\s*Bài\s+\d+\s*:|📚\s*Nội\s+dung\s*:|📚\s*Định\s+hướng\s+lộ\s+trình|Nội\s+dung\s+bài\s+học\s*:|Thời\s+gian\s*:|⏰|📖\s*Sách\s+học\s+viên)/iu;

const POSITIVE_GREEN_LINE_REGEX =
  /^(?:💖|✅|Em\s+xin\s+cảm\s+ơn|Giáo\s+viên\s+chân\s+thành\s+cảm\s+ơn|Chân\s+thành\s+cảm\s+ơn|Cảm\s+ơn\s+Quý\s+[Pp]hụ\s+huynh)/iu;

function classifyLineStyle(trimmedLine: string): { colorRgb: string; bold: boolean } {
  if (GREETING_LINE_REGEX.test(trimmedLine)) {
    return { colorRgb: ZALO_RICH_TEXT_COLORS.greetingOrange.rgb, bold: true };
  }
  if (HEADING_LINE_REGEX.test(trimmedLine)) {
    return { colorRgb: ZALO_RICH_TEXT_COLORS.headingRed.rgb, bold: true };
  }
  if (ACCENT_BLUE_LINE_REGEX.test(trimmedLine)) {
    return { colorRgb: ZALO_RICH_TEXT_COLORS.accentBlue.rgb, bold: true };
  }
  if (POSITIVE_GREEN_LINE_REGEX.test(trimmedLine)) {
    return { colorRgb: ZALO_RICH_TEXT_COLORS.positiveGreen.rgb, bold: true };
  }
  return { colorRgb: ZALO_RICH_TEXT_COLORS.bodySlate.rgb, bold: false };
}

/**
 * Converts plain-text Zalo broadcast content into an inline-styled HTML clipboard fragment
 * wrapped in `<!--StartFragment-->...<!--EndFragment-->` using WCAG AA (>= 4.5:1) RGB colors on white.
 */
export function convertZaloTextToRichHtml(plainText: string): string {
  const normalized = String(plainText ?? "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n");
  const lines = normalized.split("\n");

  const htmlLines = lines.map((line) => {
    const trimmed = line.trim();
    if (!trimmed) {
      return `<div style="font-size: 12pt; line-height: 1.5; color: ${ZALO_RICH_TEXT_COLORS.bodySlate.rgb};"><br /></div>`;
    }
    const { colorRgb, bold } = classifyLineStyle(trimmed);
    const weightRule = bold ? " font-weight: 700;" : "";
    const escaped = escapeHtmlStrict(line);
    return `<div style="font-size: 12pt; line-height: 1.5; color: ${colorRgb};${weightRule}">${escaped}</div>`;
  });

  return `<!--StartFragment--><div style="font-family: Arial, Helvetica, sans-serif; font-size: 12pt; line-height: 1.5; color: ${ZALO_RICH_TEXT_COLORS.bodySlate.rgb};">${htmlLines.join(
    ""
  )}</div><!--EndFragment-->`;
}

function copyPlainViaExecCommand(text: string): boolean {
  if (typeof document === "undefined" || !document?.body) return false;
  let textarea: HTMLTextAreaElement | null = null;
  try {
    textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.setAttribute("readonly", "true");
    textarea.style.position = "fixed";
    textarea.style.top = "-9999px";
    textarea.style.left = "-9999px";
    textarea.style.opacity = "0";
    document.body.appendChild(textarea);
    textarea.focus();
    textarea.select();
    const ok = typeof document.execCommand === "function" && document.execCommand("copy");
    return Boolean(ok);
  } catch {
    return false;
  } finally {
    if (textarea && textarea.parentNode) {
      textarea.parentNode.removeChild(textarea);
    }
  }
}

/**
 * Copies Zalo text to clipboard in either `'plain'` or `'rich'` mode.
 * - `'rich'`: writes BOTH `text/html` (WCAG AA rich fragment) and `text/plain` via `ClipboardItem`,
 *   falling back gracefully to `writeText` / `execCommand('copy')` when rich clipboard is unsupported.
 * - ALWAYS returns `{ ok, actualMode, fallbackUsed, error? }` (never throws unhandled).
 */
export async function copyZaloToClipboard(
  plainText: string,
  mode: ZaloCopyMode = "plain"
): Promise<CopyZaloClipboardResult> {
  const text = String(plainText ?? "");
  let lastError = "";

  if (mode === "rich") {
    const richHtml = convertZaloTextToRichHtml(text);
    const nav = typeof navigator !== "undefined" ? navigator : undefined;
    const ClipboardItemCtor =
      typeof ClipboardItem !== "undefined" ? ClipboardItem : undefined;
    const BlobCtor = typeof Blob !== "undefined" ? Blob : undefined;

    if (
      nav?.clipboard &&
      typeof nav.clipboard.write === "function" &&
      ClipboardItemCtor &&
      BlobCtor
    ) {
      try {
        const item = new ClipboardItemCtor({
          "text/html": new BlobCtor([richHtml], { type: "text/html" }),
          "text/plain": new BlobCtor([text], { type: "text/plain" }),
        });
        await nav.clipboard.write([item]);
        return { ok: true, actualMode: "rich", fallbackUsed: false };
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
      }
    } else {
      lastError = "Trình duyệt không hỗ trợ ghi định dạng HTML (ClipboardItem).";
    }

    // Graceful fallback to plain text
    if (nav?.clipboard && typeof nav.clipboard.writeText === "function") {
      try {
        await nav.clipboard.writeText(text);
        return {
          ok: true,
          actualMode: "plain",
          fallbackUsed: true,
          error: lastError || undefined,
        };
      } catch (plainErr) {
        lastError = plainErr instanceof Error ? plainErr.message : String(plainErr);
      }
    }

    if (copyPlainViaExecCommand(text)) {
      return {
        ok: true,
        actualMode: "plain",
        fallbackUsed: true,
        error: lastError || undefined,
      };
    }

    return {
      ok: false,
      actualMode: "failed",
      fallbackUsed: true,
      error: lastError || "Không thể sao chép nội dung vào clipboard.",
    };
  }

  // Plain mode
  const nav = typeof navigator !== "undefined" ? navigator : undefined;
  if (nav?.clipboard && typeof nav.clipboard.writeText === "function") {
    try {
      await nav.clipboard.writeText(text);
      return { ok: true, actualMode: "plain", fallbackUsed: false };
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
  }

  if (copyPlainViaExecCommand(text)) {
    return {
      ok: true,
      actualMode: "plain",
      fallbackUsed: true,
      ...(lastError ? { error: lastError } : {}),
    };
  }

  return {
    ok: false,
    actualMode: "failed",
    fallbackUsed: false,
    error: lastError || "Không thể sao chép nội dung vào clipboard.",
  };
}

// =========================================================================
// FAIL-CLOSED ZALO SECTION EXTRACTORS (NEW HOMEWORK vs OLD BTVN STATUS)
// =========================================================================

const NEW_HOMEWORK_HEADER_REGEX =
  /^(?:📝\s*(?:NHIỆM\s+VỤ\s+KHI\s+VỀ\s+NHÀ|DẶN\s+DÒ\s+SAU\s+KHÓA\s+HỌC)|🏡\s*(?:BÀI\s+TẬP\s+VỀ\s+NHÀ|DẶN\s+DÒ\s+SAU\s+KHÓA\s+HỌC))\s*:?\s*$/iu;

const OLD_BTVN_STATUS_HEADER_REGEX =
  /^(?:📊\s*)?TÌNH\s+TRẠNG\s+BÀI\s+TẬP\s+VỀ\s+NHÀ\s*:?\s*$/iu;

const MAJOR_SECTION_BOUNDARY_REGEX =
  /^(?:📘\s*NỘI\s+DUNG\s+BUỔI\s+HỌC|📝\s*NỘI\s+DUNG\s+BUỔI\s+HỌC|📍\s*NHỮNG\s+ĐIỂM\s+CẦN\s+LƯU\s+Ý|📝\s*NHIỆM\s+VỤ\s+KHI\s+VỀ\s+NHÀ|📝\s*DẶN\s+DÒ\s+SAU\s+KHÓA\s+HỌC|🏡\s*BÀI\s+TẬP\s+VỀ\s+NHÀ|🏡\s*DẶN\s+DÒ\s+SAU\s+KHÓA\s+HỌC|📌\s*NỘI\s+DUNG\s+BUỔI\s+HỌC\s+KẾ\s+TIẾP|🗓\s*BUỔI\s+HỌC\s+TIẾP\s+THEO|🎓\s*TỔNG\s+KẾT\s+KHÓA\s+HỌC|💖\s*Giáo\s+viên\s+chân\s+thành\s+cảm\s+ơn|🎯\s*ĐÁNH\s+GIÁ\s+QUÁ\s+TRÌNH|🌟\s*CẬP\s+NHẬT\s+TÌNH\s+HÌNH\s+CHUNG|🌟\s*TÌNH\s+HÌNH\s+HỌC\s+TẬP|🚀\s*TIẾN\s+ĐỘ\s+SẢN\s+PHẨM|📊\s*TÌNH\s+TRẠNG\s+BÀI\s+TẬP\s+VỀ\s+NHÀ|📸\s*HÌNH\s+ẢNH\s*&\s*TÀI\s+LIỆU|💬\s*GỢI\s+Ý\s+BA\s+MẸ)/iu;

const PART2_LEAK_GUARD_REGEX =
  /(?:📊|tình\s+trạng\s+(?:btvn|bài\s+tập|làm\s+bài|nộp\s+bài)|btvn\s+(?:buổi|tuần)\s+trước|nhắc\s+riêng\s+(?:tuần|buổi)\s+(?:rồi|trước)|(?:những\s+bạn|các\s+bạn|danh\s+sách|học\s+sinh|bạn)\s+(?:chưa\s+(?:nộp|làm|hoàn\s+thành)|cần\s+(?:bổ\s+sung|làm\s+lại|hoàn\s+thiện\s+lại)|thiếu\s+bài)|(?:^|[\s\-•+])(?:chưa\s+nộp|cần\s+bổ\s+sung|cần\s+làm\s+lại|thiếu\s+bài)\s*:|em\s+xin\s+phép\s+cập\s+nhật\s+tình\s+trạng\s+làm\s+bài)/iu;

const HOMEWORK_STANDALONE_DEADLINE_LINE_REGEX =
  /^(?:[+\-•🔹]\s*)?(?:⏰\s*)?(?:Hạn\s+(?:nộp(?:\s+bài)?|chót)|Deadline)\s*:/iu;

const STUDENT_BOOK_LINE_REGEX = /^📖\s*Sách\s+học\s+viên\b/iu;

const ALLOWED_HOMEWORK_INTRO_COLON_REGEX =
  /^(?:Làm\s+bài\s+tập(?:\s+về\s+nhà)?(?:\s+trên\s+\S+)?\s+bao\s+gồm|Bài\s+tập(?:\s+về\s+nhà)?(?:\s+trên\s+\S+)?\s+bao\s+gồm|Nhiệm\s+vụ(?:\s+về\s+nhà|\s+khi\s+về\s+nhà)?\s+bao\s+gồm|Nội\s+dung\s+bài\s+tập(?:\s+về\s+nhà)?\s+bao\s+gồm|Yêu\s+cầu(?:\s+bài\s+tập)?(?:\s+bao\s+gồm)?|Hướng\s+dẫn(?:\s+làm\s+bài)?|Bao\s+gồm)\s*:$/iu;

const HOMEWORK_BULLET_PREFIX_REGEX = /^(?:\+|🔹)\s+/u;
const URL_IN_LINE_REGEX = /https?:\/\/\S+/i;
const STUDENT_LIST_DASH_LINE_REGEX = /^[-•]\s+(?:Bạn|Các\s+bạn|Em|Bé)\s+\p{Lu}/u;

const CLOSING_THANKS_BOUNDARY_REGEX =
  /^(?:💖\s*)?(?:Giáo\s+viên\s+chân\s+thành\s+cảm\s+ơn|Em\s+xin\s+cảm\s+ơn|Cảm\s+ơn\s+(?:Quý\s+phụ\s+huynh|ba\s+mẹ|gia\s+đình)|Trân\s+trọng\s+cảm\s+ơn)/iu;
const ALLOWED_HOMEWORK_EMOJI_PREFIX_REGEX = /^(?:⏰|📖|🔹)/u;
const UNRECOGNIZED_SECTION_HEADER_REGEX =
  /^(?:[\p{Extended_Pictographic}]|[A-ZÀÁÂÃÈÉÊÌÍÒÓÔÕÙÚĂĐĨŨƠƯẠẢẤẦẨẪẬẮẰẲẴẶẸẺẼỀỂỄỆỈỊỌỎỐỒỔỖỘỚỜỞỠỢỤỦỨỪỬỮỰỲỴỶỸ0-9\s&/()-]{6,}:)/u;

const HOMEWORK_HINT_REGEX =
  /(?:Hạn\s+nộp\s*:|bài\s+tập\s+về\s+nhà\s+trên\s+Denise|10\s+câu\s+hỏi\s+trắc\s+nghiệm|2\s+bài\s+thực\s+hành|NHIỆM\s+VỤ\s+KHI\s+VỀ\s+NHÀ|BÀI\s+TẬP\s+VỀ\s+NHÀ)/iu;

const VIETNAMESE_WEEKDAY_PHRASE_REGEX =
  /^(?:thứ\s+(?:hai|ba|tư|bốn|năm|sáu|bảy|bẩy)|chủ\s+nhật)$/iu;

function escapeRegexLiteral(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isWordCapitalizedVi(word: string): boolean {
  return /^\p{Lu}/u.test(word);
}

function isMergedHomeworkDeadlineLine(trimmedLine: string): boolean {
  const text = trimmedLine.normalize("NFC").trim();
  if (!text) return false;
  if (HOMEWORK_STANDALONE_DEADLINE_LINE_REGEX.test(text)) return true;
  if (/(?:hạn\s*(?:nộp|chót)|deadline)\s*(?::|\s)/iu.test(text)) return true;

  const hasSlashOrDashDate =
    /(?<![\d/.-])\b(?:0?[1-9]|[12]\d|3[01])([\/\-])(?:0?[1-9]|1[0-2])(?:\1(?:\d{4}|\d{2}))?\b(?![\/\-]\d)/.test(
      text
    );
  const hasThreePartDotDate =
    /(?<![\d.])\b(?:0?[1-9]|[12]\d|3[01])\.(?:0?[1-9]|1[0-2])\.(?:\d{4}|\d{2})\b(?!\.\d)/.test(
      text
    );
  const hasExplicitDayDotDate =
    /(?:^|[^\p{L}\p{N}])ngày\s+(?:0?[1-9]|[12]\d|3[01])\.(?:0?[1-9]|1[0-2])(?:\.(?:\d{4}|\d{2}))?\b(?!\.\d)/iu.test(
      text
    );
  const hasDate = hasSlashOrDashDate || hasThreePartDotDate || hasExplicitDayDotDate;

  if (
    hasDate &&
    /(?:hạn\s*(?:nộp|chót)|deadline|(?:hoàn\s*thành|nộp(?:\s+bài)?|gửi(?:\s+bài)?|làm\s*xong)\s*.*?\b(?:trước|muộn\s*nhất|chậm\s*nhất|vào|đến)|trước\s*(?:(?:\d{1,2}\s*(?:h\d{0,2}|g\d{0,2}|giờ(?:\s*\d{1,2})?|:\d{2})\s*)?(?:(?:sáng|trưa|chiều|tối|đêm)\s+)?)?(?:ngày\s*)?(?:0?[1-9]|[12]\d|3[01])[\/.\-](?:0?[1-9]|1[0-2]))/iu.test(
      text
    )
  ) {
    return true;
  }

  return /(?:hạn\s*(?:nộp|chót)|deadline|(?:hoàn\s*thành|nộp(?:\s+bài)?|gửi(?:\s+bài)?|làm\s*xong)\s*(?:trước|muộn\s*nhất|chậm\s*nhất|vào|đến))\s*(?:(?:lúc|vào|ngày|đến|muộn\s*nhất|chậm\s*nhất)\s*)*(?:(?:\d{1,2}\s*(?:h\d{0,2}|g\d{0,2}|giờ(?:\s*\d{1,2})?|:\d{2})\s*)?(?:(?:sáng|trưa|chiều|tối|đêm)\s+)?(?:thứ\s*(?:[2-7]|hai|ba|tư|bốn|năm|sáu|bảy|bẩy)(?![\p{L}\p{N}])|chủ\s*nhật(?![\p{L}\p{N}])|cn(?![\p{L}\p{N}])|t[2-7](?![\p{L}\p{N}])|buổi\s+học\s+(?:kế\s+tiếp|tiếp\s+theo|sau)|tối\s*nay|hôm\s*nay|ngày\s*mai|tối\s*mai|sáng\s*mai|chiều\s*mai|cuối\s*tuần)|\d{1,2}\s*(?:h\d{0,2}|g\d{0,2}|giờ(?:\s*\d{1,2})?|:\d{2})(?:\s*(?:sáng|trưa|chiều|tối|đêm))?(?:\s*(?:nay|mai|hôm\s*nay|ngày\s*mai|tối\s*nay|tối\s*mai))?)/iu.test(
    text
  );
}

function isOrdinaryCaseTrailingHeading(trimmedLine: string): boolean {
  if (!trimmedLine.endsWith(":")) return false;
  if (HOMEWORK_STANDALONE_DEADLINE_LINE_REGEX.test(trimmedLine)) return false;
  if (STUDENT_BOOK_LINE_REGEX.test(trimmedLine)) return false;
  if (HOMEWORK_BULLET_PREFIX_REGEX.test(trimmedLine)) return false;
  if (URL_IN_LINE_REGEX.test(trimmedLine)) return false;
  if (ALLOWED_HOMEWORK_INTRO_COLON_REGEX.test(trimmedLine)) return false;
  return true;
}

function buildWholePhraseRegex(phrase: string, caseInsensitive: boolean): RegExp {
  const escapedWords = phrase
    .normalize("NFC")
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map(escapeRegexLiteral)
    .join("\\s+");
  return new RegExp(
    `(?<![\\p{L}\\p{N}])${escapedWords}(?![\\p{L}\\p{N}])`,
    caseInsensitive ? "giu" : "gu"
  );
}

function hasCapitalizedPhraseMatch(text: string, phrase: string): boolean {
  if (VIETNAMESE_WEEKDAY_PHRASE_REGEX.test(phrase.trim())) return false;
  const re = buildWholePhraseRegex(phrase, true);
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const matchedWords = m[0].trim().split(/\s+/).filter(Boolean);
    if (matchedWords.length >= 2 && matchedWords.every(isWordCapitalizedVi)) {
      return true;
    }
  }
  return false;
}

const OLD_HOMEWORK_OR_PERSONAL_REMINDER_CUE_REGEX =
  /(?:(?<![\p{L}\p{N}])(?:nhắc(?:\s+nhở|\s+riêng|\s+lại|\s+thêm)?|nhờ\s+(?:ba\s+mẹ|phụ\s+huynh|gia\s+đình))(?![\p{L}\p{N}])|hoàn\s+thành\s+nốt|làm\s+nốt|bổ\s+sung\s+bài|nộp\s+bù|phần\s+tuần\s+trước|tuần\s+trước|buổi\s+trước|bài\s+cũ|chưa\s+nộp|thiếu\s+bài)/iu;

const REMINDER_SALUTATION_EXCLUSION_REGEX =
  /^(?:quý\s+phụ\s+huynh|ba\s+mẹ|phụ\s+huynh|gia\s+đình|thầy\b|cô\b)/iu;

const WEEKDAY_BEFORE_NAME_REGEX = /(?<![\p{L}\p{N}])(?:chủ|thứ)\s+$/iu;

function detectLeakedRosterNameInLines(lines: string[], classRosterNames?: string[]): string | null {
  if (!Array.isArray(classRosterNames) || classRosterNames.length === 0) return null;
  const bodyLines = lines.slice(1);
  if (bodyLines.length === 0) return null;
  const joinedBody = bodyLines.join("\n").normalize("NFC");
  const rosterGivenNameMap = new Map<string, string>();

  for (const rawName of classRosterNames) {
    const cleanFull = String(rawName || "").normalize("NFC").trim().replace(/\s+/g, " ");
    if (!cleanFull) continue;
    const parts = cleanFull.split(" ").filter(Boolean);
    if (parts.length === 0) continue;

    // 1. 3+ word full name -> unambiguous match anywhere in extracted body
    if (parts.length >= 3) {
      if (buildWholePhraseRegex(cleanFull, true).test(joinedBody)) {
        return cleanFull;
      }
      const shortCallName = parts.slice(-2).join(" ");
      // 2-word call name (Tên đệm + Tên): require Title Case / ALL CAPS in normal prose to avoid false positives like "Minh họa"
      if (hasCapitalizedPhraseMatch(joinedBody, shortCallName)) {
        return shortCallName;
      }
      // Or explicit student-reference context (case-insensitive for 2+ word call name)
      const shortCallPattern = parts.slice(-2).map(escapeRegexLiteral).join("\\s+");
      const explicitShortRefRe = new RegExp(
        `(?:^|[\\s,(;:\\-•+])(?:bạn|các\\s+bạn|em|bé|hs|học\\s+sinh|học\\s+viên)\\s+${shortCallPattern}(?=$|[\\s,.;:)!?])`,
        "iu"
      );
      if (explicitShortRefRe.test(joinedBody)) {
        return shortCallName;
      }
    } else if (parts.length === 2) {
      if (hasCapitalizedPhraseMatch(joinedBody, cleanFull)) {
        return cleanFull;
      }
      const twoWordPattern = parts.map(escapeRegexLiteral).join("\\s+");
      const explicitTwoWordRefRe = new RegExp(
        `(?:^|[\\s,(;:\\-•+])(?:bạn|các\\s+bạn|em|bé|hs|học\\s+sinh|học\\s+viên)\\s+${twoWordPattern}(?=$|[\\s,.;:)!?])`,
        "iu"
      );
      if (explicitTwoWordRefRe.test(joinedBody)) {
        return cleanFull;
      }
    }

    // 2. Single-word given name ONLY in explicit student-reference context with capitalized name (avoids "bạn học", "hình minh họa", "an toàn")
    const givenName = parts[parts.length - 1];
    const givenPattern = escapeRegexLiteral(givenName);
    if (givenName.length >= 2) {
      const lowerGivenKey = givenName.toLocaleLowerCase("vi-VN");
      if (!rosterGivenNameMap.has(lowerGivenKey)) {
        rosterGivenNameMap.set(lowerGivenKey, cleanFull);
      }
      const refGivenRe = new RegExp(
        `(?:^|[\\s,(;:\\-•+])(?:bạn|các\\s+bạn|em|bé|hs|học\\s+sinh|học\\s+viên)\\s+(${givenPattern})(?=$|[\\s,.;:)!?])`,
        "giu"
      );
      let refMatch: RegExpExecArray | null;
      while ((refMatch = refGivenRe.exec(joinedBody)) !== null) {
        if (isWordCapitalizedVi(refMatch[1])) {
          return cleanFull;
        }
      }
    }

    // 3. Dash/bullet student-list line (`- Minh Khôi, Gia An` or `- Minh, An`)
    const lowerFull = cleanFull.toLocaleLowerCase("vi-VN");
    const lowerShort = (parts.length >= 2 ? parts.slice(-2).join(" ") : cleanFull).toLocaleLowerCase("vi-VN");
    const lowerGiven = givenName.toLocaleLowerCase("vi-VN");
    for (const line of bodyLines) {
      const dashMatch = line.match(/^\s*[-•]\s+(.+)$/u);
      if (!dashMatch) continue;
      const segments = dashMatch[1]
        .split(/[,;]+/)
        .map((seg) =>
          seg
            .trim()
            .replace(/^(?:bạn|các\s+bạn|em|bé)\s+/iu, "")
            .replace(/\s*\([^)]*\)\s*$/u, "")
            .trim()
        )
        .filter(Boolean);
      for (const seg of segments) {
        const segNorm = seg.replace(/\s+/g, " ");
        const segLower = segNorm.toLocaleLowerCase("vi-VN");
        if (
          (parts.length >= 2 && (segLower === lowerFull || segLower === lowerShort)) ||
          (givenName.length >= 2 &&
            segLower === lowerGiven &&
            isWordCapitalizedVi(segNorm) &&
            segments.length >= 2)
        ) {
          return cleanFull;
        }
      }
    }
  }

  // 4. Reminder / old-homework single-line OR adjacent-line pair containing capitalized single-word roster given names:
  //    (a) right after reminder/address cues (`Nhắc`/`Nhắc lại`/`Nhắc riêng`/`Nhắc nhở`/`Nhắc thêm`,
  //        `Nhắc/Nhờ ba mẹ/phụ huynh [bạn/em]? <Name>`, `Lưu ý [riêng]? <Name>`, `Riêng <Name>`, `Còn <Name>`)
  //    (b) >= 2 capitalized roster given names connected by `và` / `,` / `&` / `cùng` / `với` (same or adjacent line)
  //    (c) `<CapitalizedGivenName>` directly preceding personal old-homework predicates (`chưa nộp`, `thiếu bài`,
  //        `nộp bù`, `bổ sung bài`, `làm nốt`, `hoàn thành nốt`)
  //    Strictly skips common lowercase Vietnamese prose ("hình minh họa", "an toàn", "bài học", "hoàn thành bài tập")
  //    and Vietnamese weekdays ("Chủ Nhật", "Thứ Hai"...).
  if (rosterGivenNameMap.size > 0) {
    const windows: string[] = [];
    for (let i = 0; i < bodyLines.length; i++) {
      const cur = bodyLines[i].normalize("NFC");
      windows.push(cur);
      if (i + 1 < bodyLines.length) {
        windows.push(`${cur}\n${bodyLines[i + 1].normalize("NFC")}`);
      }
    }

    const sortedGivenPatterns = Array.from(rosterGivenNameMap.keys())
      .sort((a, b) => b.length - a.length)
      .map(escapeRegexLiteral);
    const givenUnion = sortedGivenPatterns.join("|");

    const afterCueRe = new RegExp(
      `(?:^|[\\s,(;:\\-•+])(?:nhắc(?:\\s+nhở|\\s+riêng|\\s+lại|\\s+thêm)?(?:\\s+(?:ba\\s+mẹ|phụ\\s+huynh|gia\\s+đình))?|nhờ\\s+(?:ba\\s+mẹ|phụ\\s+huynh|gia\\s+đình)|lưu\\s+ý(?:\\s+riêng)?|riêng|còn)\\s*:?\\s+(?:(?:bạn|các\\s+bạn|em|bé|con)\\s+)?(${givenUnion})(?=$|[\\s,.;:)!?])`,
      "giu"
    );
    const pairedGivenNamesRe = new RegExp(
      `(?<![\\p{L}\\p{N}])(${givenUnion})\\s*(?:,\\s*|\\s+và\\s+|\\s*&\\s*|\\s+cùng\\s+|\\s+với\\s+)(?:(?:bạn|em|bé)\\s+)?(${givenUnion})(?![\\p{L}\\p{N}])`,
      "giu"
    );
    const beforeOldHwPredicateRe = new RegExp(
      `(?<![\\p{L}\\p{N}])(${givenUnion})(?:\\s+(?:cần|vui\\s+lòng|nhớ|sớm|hãy|cố\\s+gắng))?\\s+(?:chưa\\s+nộp|thiếu\\s+bài|nộp\\s+bù|bổ\\s+sung\\s+bài|làm\\s+nốt|hoàn\\s+thành\\s+nốt)(?![\\p{L}\\p{N}])`,
      "giu"
    );

    const isWeekdayTokenAt = (src: string, tokenStart: number): boolean => {
      const before = src.slice(Math.max(0, tokenStart - 8), tokenStart);
      return WEEKDAY_BEFORE_NAME_REGEX.test(before);
    };

    for (const win of windows) {
      if (!OLD_HOMEWORK_OR_PERSONAL_REMINDER_CUE_REGEX.test(win)) continue;

      afterCueRe.lastIndex = 0;
      let mA: RegExpExecArray | null;
      while ((mA = afterCueRe.exec(win)) !== null) {
        const matchedWord = mA[1];
        if (!isWordCapitalizedVi(matchedWord)) continue;
        const tokenStart = mA.index + mA[0].length - matchedWord.length;
        if (isWeekdayTokenAt(win, tokenStart)) continue;
        const fromNameSlice = win.slice(tokenStart);
        if (REMINDER_SALUTATION_EXCLUSION_REGEX.test(fromNameSlice)) continue;
        const ownerFull = rosterGivenNameMap.get(matchedWord.toLocaleLowerCase("vi-VN"));
        if (ownerFull) return ownerFull;
      }

      pairedGivenNamesRe.lastIndex = 0;
      let mB: RegExpExecArray | null;
      while ((mB = pairedGivenNamesRe.exec(win)) !== null) {
        const firstWord = mB[1];
        const secondWord = mB[2];
        if (!isWordCapitalizedVi(firstWord) || !isWordCapitalizedVi(secondWord)) continue;
        if (isWeekdayTokenAt(win, mB.index)) continue;
        const firstLower = firstWord.toLocaleLowerCase("vi-VN");
        const secondLower = secondWord.toLocaleLowerCase("vi-VN");
        if (firstLower === secondLower) continue;
        const ownerFull = rosterGivenNameMap.get(firstLower);
        if (ownerFull) return ownerFull;
      }

      beforeOldHwPredicateRe.lastIndex = 0;
      let mC: RegExpExecArray | null;
      while ((mC = beforeOldHwPredicateRe.exec(win)) !== null) {
        const matchedWord = mC[1];
        if (!isWordCapitalizedVi(matchedWord)) continue;
        if (isWeekdayTokenAt(win, mC.index)) continue;
        const fromNameSlice = win.slice(mC.index);
        if (REMINDER_SALUTATION_EXCLUSION_REGEX.test(fromNameSlice)) continue;
        const ownerFull = rosterGivenNameMap.get(matchedWord.toLocaleLowerCase("vi-VN"));
        if (ownerFull) return ownerFull;
      }
    }
  }

  return null;
}

/**
 * Extracts ONLY the new homework + deadline block from a full Zalo broadcast message.
 * NEVER includes Part 2 old BTVN student names; returns `{ ok: false, ambiguous: true }`
 * fail-closed when headers were edited, blank lines separate trailing non-boundary paragraphs,
 * ordinary-case trailing headings appear, unexpected lines follow standalone/merged deadlines,
 * or class roster student names leak into the extracted block.
 */
export function extractZaloNewHomeworkOnly(
  fullText: string,
  options?: ExtractZaloNewHomeworkOptions
): ZaloSectionExtractResult {
  const normalized = String(fullText ?? "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .trim();
  if (!normalized) {
    return {
      ok: false,
      text: "",
      ambiguous: false,
      reason: "Nội dung thông báo Zalo đang trống.",
    };
  }

  const lines = normalized.split("\n");
  const startIndices: number[] = [];
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    if (OLD_BTVN_STATUS_HEADER_REGEX.test(trimmed)) continue;
    if (NEW_HOMEWORK_HEADER_REGEX.test(trimmed)) {
      startIndices.push(i);
    }
  }

  if (startIndices.length === 0) {
    // Strip Part 2 lines before checking for edited homework hints so Part 2 alone doesn't trigger false ambiguity
    const withoutPart2 = lines
      .filter((l) => !PART2_LEAK_GUARD_REGEX.test(l))
      .join("\n");
    const hasEditedHomeworkHint = HOMEWORK_HINT_REGEX.test(withoutPart2);
    return {
      ok: false,
      text: "",
      ambiguous: hasEditedHomeworkHint,
      reason: hasEditedHomeworkHint
        ? "Không nhận diện chắc chắn tiêu đề mục Bài tập mới (có thể giáo viên đã sửa tiêu đề). Vui lòng bôi đen copy thủ công để tránh cắt nhầm."
        : "Thông báo hiện tại không có mục Bài tập về nhà mới.",
    };
  }

  if (startIndices.length > 1) {
    return {
      ok: false,
      text: "",
      ambiguous: true,
      reason:
        "Phát hiện nhiều mục Bài tập về nhà trong cùng thông báo nên không tách tự động để tránh nhầm lẫn.",
    };
  }

  const startIdx = startIndices[0];
  const collected: string[] = [lines[startIdx].trim()];
  let seenStandaloneDeadline = false;
  let seenMergedDeadline = false;
  let seenBlankLineAfterContent = false;

  for (let i = startIdx + 1; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed) {
      if (collected.length > 1) {
        seenBlankLineAfterContent = true;
      }
      continue;
    }
    if (MAJOR_SECTION_BOUNDARY_REGEX.test(trimmed)) {
      break;
    }
    if (PART2_LEAK_GUARD_REGEX.test(trimmed)) {
      return {
        ok: false,
        text: "",
        ambiguous: true,
        reason:
          "Phát hiện nội dung hoặc tiêu đề Phần 2 (tình trạng BTVN buổi trước) ngay sau mục Bài tập mới; đã chặn tách tự động để tuyệt đối không lộ tên học sinh.",
      };
    }
    if (CLOSING_THANKS_BOUNDARY_REGEX.test(trimmed)) {
      break;
    }
    if (seenBlankLineAfterContent) {
      return {
        ok: false,
        text: "",
        ambiguous: true,
        reason:
          "Phát hiện đoạn văn bản lạ nằm sau dòng trống ngăn cách với mục Bài tập mới (không phải tiêu đề mục chuẩn). Vui lòng kiểm tra và chọn thủ công để tránh sao chép nhầm tên học sinh.",
      };
    }
    const isStandaloneDeadlineNow = HOMEWORK_STANDALONE_DEADLINE_LINE_REGEX.test(trimmed);
    if (seenStandaloneDeadline) {
      return {
        ok: false,
        text: "",
        ambiguous: true,
        reason:
          "Có nội dung không thuộc ranh giới chuẩn nằm ngay sau dòng hạn nộp (có thể là mục đã chỉnh sửa tiêu đề). Vui lòng kiểm tra và bôi đen copy thủ công.",
      };
    }
    if (
      seenMergedDeadline &&
      !isStandaloneDeadlineNow &&
      !STUDENT_BOOK_LINE_REGEX.test(trimmed)
    ) {
      return {
        ok: false,
        text: "",
        ambiguous: true,
        reason:
          "Có nội dung không thuộc ranh giới chuẩn nằm sau câu chứa hạn nộp bài tập mới. Vui lòng kiểm tra và bôi đen copy thủ công.",
      };
    }
    if (
      (!ALLOWED_HOMEWORK_EMOJI_PREFIX_REGEX.test(trimmed) &&
        UNRECOGNIZED_SECTION_HEADER_REGEX.test(trimmed)) ||
      isOrdinaryCaseTrailingHeading(trimmed)
    ) {
      return {
        ok: false,
        text: "",
        ambiguous: true,
        reason:
          "Phát hiện tiêu đề mục không chuẩn trong hoặc sau vùng Bài tập mới. Vui lòng kiểm tra lại để tránh sao chép nhầm Phần 2.",
      };
    }
    if (STUDENT_LIST_DASH_LINE_REGEX.test(trimmed)) {
      return {
        ok: false,
        text: "",
        ambiguous: true,
        reason:
          "Phát hiện dòng liệt kê tên học sinh nằm ngay trong vùng Bài tập mới; đã chặn tách tự động để không lộ tên học sinh.",
      };
    }

    collected.push(trimmed);
    if (isStandaloneDeadlineNow) {
      seenStandaloneDeadline = true;
    } else if (isMergedHomeworkDeadlineLine(trimmed)) {
      seenMergedDeadline = true;
    }
  }

  if (collected.length <= 1) {
    return {
      ok: false,
      text: "",
      ambiguous: true,
      reason: "Mục Bài tập về nhà mới không có nội dung chi tiết bên dưới tiêu đề.",
    };
  }

  const joined = collected.join("\n");
  if (PART2_LEAK_GUARD_REGEX.test(joined)) {
    return {
      ok: false,
      text: "",
      ambiguous: true,
      reason:
        "Phát hiện nội dung tình trạng BTVN buổi trước nằm trong vùng Bài tập mới; đã chặn tách tự động để không lộ tên học sinh.",
    };
  }

  const leakedRosterName = detectLeakedRosterNameInLines(collected, options?.classRosterNames);
  if (leakedRosterName) {
    return {
      ok: false,
      text: "",
      ambiguous: true,
      reason:
        "Phát hiện tên học sinh trong lớp xuất hiện trong vùng Bài tập mới; đã chặn tách tự động để tuyệt đối không lộ tên học sinh.",
    };
  }

  return {
    ok: true,
    text: joined,
    ambiguous: false,
  };
}

/**
 * Extracts ONLY Part 2 (`📊 TÌNH TRẠNG BÀI TẬP VỀ NHÀ:`) when requested separately.
 * Fails closed (`ambiguous: true`) if headers were altered or duplicated.
 */
export function extractZaloOldBtvnStatusOnly(fullText: string): ZaloSectionExtractResult {
  const normalized = String(fullText ?? "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .trim();
  if (!normalized) {
    return {
      ok: false,
      text: "",
      ambiguous: false,
      reason: "Nội dung thông báo Zalo đang trống.",
    };
  }

  const lines = normalized.split("\n");
  const startIndices: number[] = [];
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (OLD_BTVN_STATUS_HEADER_REGEX.test(trimmed)) {
      startIndices.push(i);
    }
  }

  if (startIndices.length === 0) {
    const hasPart2Body =
      /(?:Những\s+bạn\s+chưa\s+nộp\s+bài|Những\s+bạn\s+cần\s+bổ\s+sung|Em\s+xin\s+phép\s+cập\s+nhật\s+tình\s+trạng\s+làm\s+bài)/iu.test(
        normalized
      );
    return {
      ok: false,
      text: "",
      ambiguous: hasPart2Body,
      reason: hasPart2Body
        ? "Không nhận diện chắc chắn tiêu đề Phần 2 (Tình trạng bài tập về nhà) do tiêu đề đã bị chỉnh sửa."
        : "Thông báo hiện tại không có Phần 2 (Tình trạng bài tập về nhà).",
    };
  }

  if (startIndices.length > 1) {
    return {
      ok: false,
      text: "",
      ambiguous: true,
      reason: "Phát hiện nhiều khối Tình trạng bài tập về nhà trong cùng thông báo.",
    };
  }

  const startIdx = startIndices[0];
  const collected: string[] = [lines[startIdx].trim()];
  for (let i = startIdx + 1; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    if (MAJOR_SECTION_BOUNDARY_REGEX.test(trimmed)) {
      break;
    }
    collected.push(trimmed);
  }

  if (collected.length <= 1) {
    return {
      ok: false,
      text: "",
      ambiguous: true,
      reason: "Khối Tình trạng bài tập về nhà không có nội dung chi tiết.",
    };
  }

  return {
    ok: true,
    text: collected.join("\n"),
    ambiguous: false,
  };
}
