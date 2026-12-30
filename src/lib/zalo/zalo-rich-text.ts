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
  /(?:📊|tình\s+trạng\s+(?:btvn|bài\s+tập|làm\s+bài|nộp\s+bài)|btvn\s+(?:buổi|tuần)\s+trước|(?:những\s+bạn|danh\s+sách|học\s+sinh|các\s+bạn|bạn)?\s*(?:chưa\s+nộp|cần\s+bổ\s+sung|cần\s+làm\s+lại|thiếu\s+bài)\s*:?|em\s+xin\s+phép\s+cập\s+nhật\s+tình\s+trạng\s+làm\s+bài)/iu;

const HOMEWORK_DEADLINE_LINE_REGEX = /^⏰\s*Hạn\s+nộp\s*:/iu;
const CLOSING_THANKS_BOUNDARY_REGEX =
  /^(?:💖\s*)?(?:Giáo\s+viên\s+chân\s+thành\s+cảm\s+ơn|Em\s+xin\s+cảm\s+ơn|Cảm\s+ơn\s+(?:Quý\s+phụ\s+huynh|ba\s+mẹ|gia\s+đình)|Trân\s+trọng\s+cảm\s+ơn)/iu;
const ALLOWED_HOMEWORK_EMOJI_PREFIX_REGEX = /^(?:⏰|📖|🔹)/u;
const UNRECOGNIZED_SECTION_HEADER_REGEX =
  /^(?:[\p{Extended_Pictographic}]|[A-ZÀÁÂÃÈÉÊÌÍÒÓÔÕÙÚĂĐĨŨƠƯẠẢẤẦẨẪẬẮẰẲẴẶẸẺẼỀỂỄỆỈỊỌỎỐỒỔỖỘỚỜỞỠỢỤỦỨỪỬỮỰỲỴỶỸ0-9\s&/()-]{6,}:)/u;

const HOMEWORK_HINT_REGEX =
  /(?:Hạn\s+nộp\s*:|bài\s+tập\s+về\s+nhà\s+trên\s+Denise|10\s+câu\s+hỏi\s+trắc\s+nghiệm|2\s+bài\s+thực\s+hành|NHIỆM\s+VỤ\s+KHI\s+VỀ\s+NHÀ|BÀI\s+TẬP\s+VỀ\s+NHÀ)/iu;

/**
 * Extracts ONLY the new homework + deadline block from a full Zalo broadcast message.
 * NEVER includes Part 2 old BTVN student names; returns `{ ok: false, ambiguous: true }`
 * fail-closed when headers were edited, unrecognized headings/Part 2 markers appear,
 * or unexpected lines follow `⏰ Hạn nộp:`.
 */
export function extractZaloNewHomeworkOnly(fullText: string): ZaloSectionExtractResult {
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
  let seenDeadlineLine = false;

  for (let i = startIdx + 1; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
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
    if (seenDeadlineLine) {
      return {
        ok: false,
        text: "",
        ambiguous: true,
        reason:
          "Có nội dung không thuộc ranh giới chuẩn nằm ngay sau dòng '⏰ Hạn nộp:' (có thể là mục đã chỉnh sửa tiêu đề). Vui lòng kiểm tra và bôi đen copy thủ công.",
      };
    }
    if (
      !ALLOWED_HOMEWORK_EMOJI_PREFIX_REGEX.test(trimmed) &&
      UNRECOGNIZED_SECTION_HEADER_REGEX.test(trimmed)
    ) {
      return {
        ok: false,
        text: "",
        ambiguous: true,
        reason:
          "Phát hiện tiêu đề mục không chuẩn trong hoặc sau vùng Bài tập mới. Vui lòng kiểm tra lại để tránh sao chép nhầm Phần 2.",
      };
    }
    collected.push(trimmed);
    if (HOMEWORK_DEADLINE_LINE_REGEX.test(trimmed)) {
      seenDeadlineLine = true;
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
