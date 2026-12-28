import { sanitizeErrorMessage } from "../security/secret-redactor";
import { parseAndValidateGoogleFormUrl } from "./idempotency";
import type {
  GoogleFormFieldType,
  GoogleFormInspectResultDto,
  GoogleFormInspectedQuestionDto,
  GoogleFormSuggestedQuestionRole,
} from "./types";

const MAX_INSPECT_REDIRECT_HOPS = 3;
const MAX_INSPECT_HTML_BYTES = 2 * 1024 * 1024;
const DEFAULT_INSPECT_TIMEOUT_MS = 12_000;
const SHORT_FORMS_GLE_PATH_REGEX = /^\/[A-Za-z0-9_-]{4,64}\/?$/;
const ALLOWED_SHORT_LINK_QUERY_KEYS = new Set([
  "usp",
  "hl",
  "pli",
  "embedded",
  "fbzx",
  "vc",
  "c",
  "w",
  "flr",
  "ouid",
]);
const SUSPICIOUS_SHORT_LINK_QUERY_KEY_REGEX =
  /^(redirect|url|next|continue|goto|return|dest|destination|target|callback|q|r|entry\..+)$/i;

export type InspectGoogleFormErrorCode =
  | "INVALID_URL"
  | "UNSAFE_REDIRECT"
  | "TOO_MANY_REDIRECTS"
  | "LOGIN_REQUIRED"
  | "CAPTCHA_BLOCKED"
  | "HTTP_ERROR"
  | "RESPONSE_TOO_LARGE"
  | "PARSE_EMPTY"
  | "NETWORK_ERROR";

export type InspectGoogleFormResult =
  | {
      ok: true;
      inspection: GoogleFormInspectResultDto;
    }
  | {
      ok: false;
      httpStatus: number;
      code: InspectGoogleFormErrorCode;
      error: string;
    };

export interface ResolveAndInspectGoogleFormOptions {
  allowLocalTestOrigin?: boolean;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

function cleanText(raw: unknown, maxLen = 400): string {
  return String(raw ?? "")
    .normalize("NFC")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
}

function decodeHtmlEntities(raw: string): string {
  return String(raw || "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&#(\d+);/g, (_m, dec) => {
      const code = Number(dec);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : "";
    })
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : "";
    });
}

function stripHtmlTags(raw: string): string {
  return cleanText(decodeHtmlEntities(String(raw || "").replace(/<[^>]+>/g, " ")));
}

const EVALUATIVE_QUESTION_EXCLUSION_REGEX =
  /(?<![\p{L}\p{N}])(?:đánh\s*giá|cảm\s*nhận|cảm\s*thấy|hài\s*lòng|nhận\s*xét|mức\s*độ|chất\s*lượng|không\s*khí|vật\s*chất|thái\s*độ|điểm\s*số|sao|rate|rating|review|feedback|satisfaction|score|opinion)(?![\p{L}\p{N}])/iu;

const NON_STUDENT_PERSON_EXCLUSION_REGEX =
  /(?<![\p{L}\p{N}])(?:phụ\s*huynh|bố|mẹ|cha|người\s*giám\s*hộ|giáo\s*viên|thầy|cô|trợ\s*giảng|gv|ta|teacher|parent|mentor|coach)(?![\p{L}\p{N}])/iu;

/**
 * Identifies strictly administrative metadata roles (student name, class code, campus).
 * Intentionally NEVER suggests or fills subjective / rating / self-evaluation answers,
 * parent/teacher names, or radio/select inputs for studentName/classCode.
 */
export function detectSuggestedQuestionRole(
  questionText: string,
  fieldType?: GoogleFormFieldType | "unsupported"
): GoogleFormSuggestedQuestionRole {
  const norm = cleanText(questionText).toLowerCase();
  if (!norm) return null;
  if (EVALUATIVE_QUESTION_EXCLUSION_REGEX.test(norm)) {
    return null;
  }

  const isTextCompatible = fieldType === undefined || fieldType === "text";

  if (
    isTextCompatible &&
    !NON_STUDENT_PERSON_EXCLUSION_REGEX.test(norm) &&
    /(?<![\p{L}\p{N}])(?:họ\s*(?:và\s*)?tên|tên\s+(?:của\s+)?(?:em|học\s*viên|học\s*sinh)|student\s*name|full\s*name)(?![\p{L}\p{N}])/iu.test(
      norm
    )
  ) {
    return "studentName";
  }
  if (
    isTextCompatible &&
    /(?<![\p{L}\p{N}])(?:mã\s*lớp|tên\s*lớp|lớp\s+(?:của\s+)?(?:em|học\s*viên|học\s*sinh)|class\s*code)(?![\p{L}\p{N}])/iu.test(
      norm
    )
  ) {
    return "classCode";
  }
  if (
    fieldType !== "unsupported" &&
    /(?<![\p{L}\p{N}])(?:cơ\s*sở|trung\s*tâm|campus|centre|center)(?![\p{L}\p{N}])/iu.test(
      norm
    )
  ) {
    return "campus";
  }
  return null;
}

function mapGoogleFormTypeCode(
  typeCode: number
): { fieldType: GoogleFormFieldType | "unsupported"; supported: boolean } {
  if (typeCode === 0 || typeCode === 1) {
    return { fieldType: "text", supported: true };
  }
  if (typeCode === 2) {
    return { fieldType: "radio", supported: true };
  }
  if (typeCode === 3) {
    return { fieldType: "select", supported: true };
  }
  return { fieldType: "unsupported", supported: false };
}

/**
 * Extracts balanced JSON array literal starting right after `FB_PUBLIC_LOAD_DATA_ = [`.
 * Iterates across all occurrences so comments/decoys preceding the real payload cannot break parsing.
 * Strictly uses JSON.parse (NEVER eval / Function / vm).
 */
function extractPublicLoadDataJson(html: string): unknown[] | null {
  const markerRegex = /FB_PUBLIC_LOAD_DATA_\s*=\s*\[/g;
  let match: RegExpExecArray | null;

  while ((match = markerRegex.exec(html)) !== null) {
    const openBracketIdx = match.index + match[0].length - 1;
    let depth = 0;
    let inString = false;
    let escaped = false;
    let endIdx = -1;

    for (let i = openBracketIdx; i < html.length; i++) {
      const ch = html[i];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === "\\") {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }
      if (ch === '"') {
        inString = true;
      } else if (ch === "[") {
        depth += 1;
      } else if (ch === "]") {
        depth -= 1;
        if (depth === 0) {
          endIdx = i;
          break;
        }
      }
    }

    if (endIdx < 0) continue;
    const rawJson = html.slice(openBracketIdx, endIdx + 1);
    try {
      const parsed = JSON.parse(rawJson);
      if (Array.isArray(parsed) && Array.isArray(parsed[1])) {
        return parsed;
      }
    } catch {
      // keep scanning subsequent occurrences
    }
  }

  return null;
}

export function parseGoogleFormPublicLoadData(html: string): {
  title: string;
  questions: GoogleFormInspectedQuestionDto[];
} | null {
  const payload = extractPublicLoadDataJson(html);
  if (!payload) return null;

  const formMeta = Array.isArray(payload[1]) ? payload[1] : null;
  if (!formMeta) return null;

  const rawTitle =
    (typeof formMeta[8] === "string" && formMeta[8].trim()) ||
    (typeof payload[3] === "string" && payload[3].trim()) ||
    "";
  const title = cleanText(rawTitle, 200);

  const rawItems = Array.isArray(formMeta[1]) ? formMeta[1] : [];
  const questions: GoogleFormInspectedQuestionDto[] = [];
  const seenQuestions = new Set<string>();

  for (const item of rawItems) {
    if (!Array.isArray(item)) continue;
    const rawHeading = typeof item[1] === "string" ? item[1] : "";
    const question = cleanText(rawHeading.replace(/\s*\*\s*$/g, ""), 300);
    const typeCode = typeof item[3] === "number" ? item[3] : -1;

    // Non-input presentation blocks: 6 = title/text, 8 = section/page break, 11 = image, 12 = video
    if (
      typeCode === 6 ||
      typeCode === 8 ||
      typeCode === 11 ||
      typeCode === 12 ||
      !question
    ) {
      continue;
    }

    const mapped = mapGoogleFormTypeCode(typeCode);
    const fieldSpecs = Array.isArray(item[4]) ? item[4] : [];
    const primarySpec = Array.isArray(fieldSpecs[0]) ? fieldSpecs[0] : null;
    const required = Boolean(primarySpec && primarySpec[2] === 1);

    const options: string[] = [];
    if (primarySpec && Array.isArray(primarySpec[1])) {
      const seenOpt = new Set<string>();
      for (const optRow of primarySpec[1]) {
        if (!Array.isArray(optRow)) continue;
        const optVal = cleanText(optRow[0], 300);
        if (!optVal || seenOpt.has(optVal)) continue;
        seenOpt.add(optVal);
        options.push(optVal);
      }
    }

    const dedupKey = `${question.toLowerCase()}::${mapped.fieldType}`;
    if (seenQuestions.has(dedupKey)) continue;
    seenQuestions.add(dedupKey);

    questions.push({
      question,
      fieldType: mapped.fieldType,
      supported: mapped.supported,
      rawTypeCode: typeCode,
      required,
      options,
      suggestedRole: mapped.supported
        ? detectSuggestedQuestionRole(question, mapped.fieldType)
        : null,
    });
  }

  return { title, questions };
}

/**
 * Fallback static HTML parser for simplified or local loopback test forms that don't embed
 * `FB_PUBLIC_LOAD_DATA_` (zero JS execution, zero Playwright).
 */
export function parseGoogleFormHtmlDomFallback(html: string): {
  title: string;
  questions: GoogleFormInspectedQuestionDto[];
} {
  const markup = stripScriptAndStyleBlocks(html);
  const titleMatch = markup.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch ? stripHtmlTags(titleMatch[1]).slice(0, 200) : "";

  const questions: GoogleFormInspectedQuestionDto[] = [];
  const listItemRegex = /<div\b[^>]*\brole\s*=\s*["']listitem["'][^>]*>/gi;
  const starts: number[] = [];
  let m: RegExpExecArray | null;
  while ((m = listItemRegex.exec(markup)) !== null) {
    starts.push(m.index);
  }

  const seenQuestions = new Set<string>();
  for (let i = 0; i < starts.length; i++) {
    const start = starts[i];
    const end = i + 1 < starts.length ? starts[i + 1] : markup.length;
    const chunk = markup.slice(start, end);

    const headingMatch =
      chunk.match(/<div\b[^>]*\brole\s*=\s*["']heading["'][^>]*>([\s\S]*?)<\/div>/i) ||
      chunk.match(/<[^>]*\bclass\s*=\s*["'][^"']*\bM7eMe\b[^"']*["'][^>]*>([\s\S]*?)<\/[^>]+>/i);
    if (!headingMatch) continue;

    const rawHeading = stripHtmlTags(headingMatch[1]);
    const required = /\*\s*$/.test(rawHeading);
    const question = cleanText(rawHeading.replace(/\s*\*\s*$/g, ""), 300);
    if (!question) continue;

    const hasSelect =
      /<select\b/i.test(chunk) || /\brole\s*=\s*["']listbox["']/i.test(chunk);
    const hasRadio = /\brole\s*=\s*["']radio["']/i.test(chunk) || /type\s*=\s*["']radio["']/i.test(chunk);
    const hasText = /<input\b[^>]*type\s*=\s*["']text["']/i.test(chunk) || /<textarea\b/i.test(chunk);

    let fieldType: GoogleFormFieldType | "unsupported" = "unsupported";
    let supported = false;
    const options: string[] = [];

    if (hasSelect) {
      fieldType = "select";
      supported = true;
      const optRegex = /<option\b[^>]*>([\s\S]*?)<\/option>/gi;
      let om: RegExpExecArray | null;
      while ((om = optRegex.exec(chunk)) !== null) {
        const val = stripHtmlTags(om[1]);
        if (val && !/^(chọn|select|--)/i.test(val) && !options.includes(val)) {
          options.push(val);
        }
      }
      const roleOptRegex = /\brole\s*=\s*["']option["'][^>]*>([\s\S]*?)<\/[^>]+>/gi;
      while ((om = roleOptRegex.exec(chunk)) !== null) {
        const val = stripHtmlTags(om[1]);
        if (val && !options.includes(val)) options.push(val);
      }
    } else if (hasRadio) {
      fieldType = "radio";
      supported = true;
      const radioLabelRegex = /\brole\s*=\s*["']radio["'][^>]*\baria-label\s*=\s*["']([^"']+)["']/gi;
      let rm: RegExpExecArray | null;
      while ((rm = radioLabelRegex.exec(chunk)) !== null) {
        const val = cleanText(decodeHtmlEntities(rm[1]));
        if (val && !options.includes(val)) options.push(val);
      }
      if (options.length === 0) {
        const dataValRegex = /\brole\s*=\s*["']radio["'][^>]*\bdata-value\s*=\s*["']([^"']+)["']/gi;
        while ((rm = dataValRegex.exec(chunk)) !== null) {
          const val = cleanText(decodeHtmlEntities(rm[1]));
          if (val && !options.includes(val)) options.push(val);
        }
      }
    } else if (hasText) {
      fieldType = "text";
      supported = true;
    }

    const dedupKey = `${question.toLowerCase()}::${fieldType}`;
    if (seenQuestions.has(dedupKey)) continue;
    seenQuestions.add(dedupKey);

    questions.push({
      question,
      fieldType,
      supported,
      required,
      options,
      suggestedRole: supported
        ? detectSuggestedQuestionRole(question, fieldType)
        : null,
    });
  }

  return { title, questions };
}

function isAllowedInspectHopUrl(
  rawUrl: string,
  allowLocalTestOrigin: boolean
): {
  ok: true;
  url: URL;
  isShortLink: boolean;
} | {
  ok: false;
  code: InspectGoogleFormErrorCode;
  error: string;
} {
  const trimmed = String(rawUrl || "").trim();
  if (!trimmed || /[\x00-\x1F\x7F\s]/.test(trimmed)) {
    return {
      ok: false,
      code: "INVALID_URL",
      error: "Liên kết Google Form không hợp lệ hoặc chứa khoảng trắng.",
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return {
      ok: false,
      code: "INVALID_URL",
      error: "Định dạng liên kết Google Form không hợp lệ.",
    };
  }

  if (parsed.username || parsed.password) {
    return {
      ok: false,
      code: "UNSAFE_REDIRECT",
      error: "Từ chối liên kết chứa thông tin đăng nhập nhúng.",
    };
  }

  const protocol = parsed.protocol.toLowerCase();
  const host = parsed.hostname.toLowerCase();

  if (host === "accounts.google.com") {
    return {
      ok: false,
      code: "LOGIN_REQUIRED",
      error: "Biểu mẫu yêu cầu đăng nhập tài khoản Google — dừng quét an toàn.",
    };
  }

  if (protocol === "https:" && host === "forms.gle") {
    if (
      (parsed.port !== "" && parsed.port !== "443") ||
      !SHORT_FORMS_GLE_PATH_REGEX.test(parsed.pathname)
    ) {
      return {
        ok: false,
        code: "INVALID_URL",
        error: "Liên kết rút gọn forms.gle không đúng định dạng hợp lệ.",
      };
    }
    for (const key of parsed.searchParams.keys()) {
      const lowerKey = key.toLowerCase();
      if (
        SUSPICIOUS_SHORT_LINK_QUERY_KEY_REGEX.test(key) ||
        !ALLOWED_SHORT_LINK_QUERY_KEYS.has(lowerKey)
      ) {
        return {
          ok: false,
          code: "INVALID_URL",
          error: `Tham số URL '${key}' không được phép trong liên kết rút gọn forms.gle.`,
        };
      }
    }
    return {
      ok: true,
      url: new URL(`https://forms.gle${parsed.pathname}`),
      isShortLink: true,
    };
  }

  if (
    allowLocalTestOrigin &&
    protocol === "http:" &&
    host === "127.0.0.1" &&
    /^\/short-form\/[A-Za-z0-9_-]{1,64}\/?$/.test(parsed.pathname) &&
    /^\d{1,5}$/.test(parsed.port) &&
    Number(parsed.port) >= 1 &&
    Number(parsed.port) <= 65535
  ) {
    return {
      ok: true,
      url: parsed,
      isShortLink: true,
    };
  }

  const directCheck = parseAndValidateGoogleFormUrl(trimmed, { allowLocalTestOrigin });
  if (directCheck.ok) {
    return { ok: true, url: new URL(directCheck.canonicalUrl), isShortLink: false };
  }

  return {
    ok: false,
    code: "INVALID_URL",
    error: directCheck.error,
  };
}

async function readResponseTextBounded(
  res: Response,
  maxBytes: number,
  deadlineMs: number,
  controller: AbortController
): Promise<
  | { ok: true; text: string }
  | { ok: false; reason: "TOO_LARGE" | "TIMEOUT" | "STREAM_ERROR"; error?: unknown }
> {
  const declaredLen = Number(res.headers.get("content-length") || "0");
  if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
    await res.body?.cancel().catch(() => {});
    return { ok: false, reason: "TOO_LARGE" };
  }

  if (!res.body || typeof res.body.getReader !== "function") {
    try {
      const text = await res.text();
      if (Buffer.byteLength(text, "utf8") > maxBytes) {
        return { ok: false, reason: "TOO_LARGE" };
      }
      return { ok: true, text };
    } catch (err) {
      return {
        ok: false,
        reason: controller.signal.aborted ? "TIMEOUT" : "STREAM_ERROR",
        error: err,
      };
    }
  }

  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const remainingMs = deadlineMs - Date.now();
      if (remainingMs <= 0 || controller.signal.aborted) {
        controller.abort();
        await reader.cancel().catch(() => {});
        return { ok: false, reason: "TIMEOUT" };
      }
      let readTimer: ReturnType<typeof setTimeout> | null = null;
      const chunkRes = await Promise.race([
        reader.read(),
        new Promise<{ timedOut: true }>((resolve) => {
          readTimer = setTimeout(() => resolve({ timedOut: true }), remainingMs);
        }),
      ]).finally(() => {
        if (readTimer) clearTimeout(readTimer);
      });

      if ("timedOut" in chunkRes) {
        controller.abort();
        await reader.cancel().catch(() => {});
        return { ok: false, reason: "TIMEOUT" };
      }

      const { done, value } = chunkRes;
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          return { ok: false, reason: "TOO_LARGE" };
        }
        chunks.push(value);
      }
    }
  } catch (err) {
    await reader.cancel().catch(() => {});
    return {
      ok: false,
      reason: controller.signal.aborted ? "TIMEOUT" : "STREAM_ERROR",
      error: err,
    };
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // ignore if already released
    }
  }

  const merged = Buffer.concat(chunks.map((c) => Buffer.from(c)));
  return { ok: true, text: merged.toString("utf8") };
}

function stripScriptAndStyleBlocks(html: string): string {
  return String(html || "")
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ");
}

function htmlHasLoginWall(html: string): boolean {
  const markup = stripScriptAndStyleBlocks(html);
  return (
    /<input\b[^>]*\b(?:name=["']identifier["'][^>]*\btype=["']email["']|type=["']email["'][^>]*\bname=["']identifier["'])/i.test(
      markup
    ) ||
    /data-login-wall=["']true["']/i.test(markup) ||
    /<form\b[^>]*\baction=["']https:\/\/accounts\.google\.com\/(?:v3\/signin|ServiceLogin)/i.test(
      markup
    )
  );
}

function htmlHasCaptcha(html: string): boolean {
  const markup = stripScriptAndStyleBlocks(html);
  return (
    /<iframe\b[^>]*\bsrc=["'][^"']*(?:google\.com\/recaptcha|recaptcha\/api2|hcaptcha\.com|challenges\.cloudflare\.com)/i.test(
      markup
    ) ||
    /\bclass=["'][^"']*\b(?:g-recaptcha|h-captcha|cf-turnstile)\b/i.test(markup) ||
    /data-captcha-blocked=["']true["']/i.test(markup) ||
    /\bname=["']cf-turnstile-response["']/i.test(markup) ||
    /google\.com\/sorry\/index/i.test(markup)
  );
}

/**
 * 100% read-only Google Form URL resolver (`forms.gle` -> `docs.google.com/forms/.../viewform`)
 * and question structure inspector. Zero Playwright launches, zero form mutations, anti-SSRF
 * redirect allowlist, 2 MB response cap, and immediate fail-closed on login/CAPTCHA.
 */
export async function resolveAndInspectGoogleFormUrl(
  rawUrl: string,
  opts?: ResolveAndInspectGoogleFormOptions
): Promise<InspectGoogleFormResult> {
  const allowLocalTestOrigin = opts?.allowLocalTestOrigin === true;
  const fetchFn = opts?.fetchImpl ?? fetch;
  const timeoutMs =
    typeof opts?.timeoutMs === "number" && opts.timeoutMs >= 1000
      ? Math.min(30_000, Math.floor(opts.timeoutMs))
      : DEFAULT_INSPECT_TIMEOUT_MS;

  const initialHop = isAllowedInspectHopUrl(rawUrl, allowLocalTestOrigin);
  if (!initialHop.ok) {
    return {
      ok: false,
      httpStatus: 400,
      code: initialHop.code,
      error: initialHop.error,
    };
  }

  let currentUrl = initialHop.url.toString();
  let resolvedFromShortLink = initialHop.isShortLink;
  let finalResponse: Response | null = null;
  const deadlineMs = Date.now() + timeoutMs;
  const controller = new AbortController();
  const totalTimer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    for (let hop = 0; hop <= MAX_INSPECT_REDIRECT_HOPS; hop++) {
      if (Date.now() >= deadlineMs || controller.signal.aborted) {
        return {
          ok: false,
          httpStatus: 502,
          code: "NETWORK_ERROR",
          error: `Hết thời gian chờ khi đọc cấu trúc Google Form (${Math.round(timeoutMs / 1000)}s).`,
        };
      }
      let res: Response;
      try {
        res = await fetchFn(currentUrl, {
          method: "GET",
          redirect: "manual",
          signal: controller.signal,
          headers: {
            "User-Agent": "MindX-Automation-FormInspector/1.0 (read-only)",
            Accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8",
            "Accept-Language": "vi,en;q=0.8",
          },
        });
      } catch (err) {
        const msg =
          controller.signal.aborted || (err instanceof Error && err.name === "AbortError")
            ? `Hết thời gian chờ khi đọc cấu trúc Google Form (${Math.round(timeoutMs / 1000)}s).`
            : `Không thể kết nối tới Google Form để quét câu hỏi: ${sanitizeErrorMessage(err)}`;
        return {
          ok: false,
          httpStatus: 502,
          code: "NETWORK_ERROR",
          error: msg,
        };
      }

      if (res.status >= 300 && res.status < 400) {
        await res.body?.cancel().catch(() => {});
        if (hop >= MAX_INSPECT_REDIRECT_HOPS) {
          return {
            ok: false,
            httpStatus: 400,
            code: "TOO_MANY_REDIRECTS",
            error: "Liên kết Google Form chuyển hướng quá nhiều lần — dừng quét an toàn.",
          };
        }
        const loc = res.headers.get("location");
        if (!loc) {
          return {
            ok: false,
            httpStatus: 502,
            code: "UNSAFE_REDIRECT",
            error: "Phản hồi chuyển hướng thiếu tiêu đề Location.",
          };
        }
        let nextAbs: string;
        try {
          nextAbs = new URL(loc, currentUrl).toString();
        } catch {
          return {
            ok: false,
            httpStatus: 400,
            code: "UNSAFE_REDIRECT",
            error: "Đích chuyển hướng của liên kết Form không hợp lệ.",
          };
        }

        const hopCheck = isAllowedInspectHopUrl(nextAbs, allowLocalTestOrigin);
        if (!hopCheck.ok) {
          return {
            ok: false,
            httpStatus: hopCheck.code === "LOGIN_REQUIRED" ? 403 : 400,
            code: hopCheck.code === "LOGIN_REQUIRED" ? "LOGIN_REQUIRED" : "UNSAFE_REDIRECT",
            error:
              hopCheck.code === "LOGIN_REQUIRED"
                ? hopCheck.error
                : `Chặn chuyển hướng không an toàn ngoài miền Google Form (${hopCheck.error}).`,
          };
        }
        if (hopCheck.isShortLink) {
          resolvedFromShortLink = true;
        }
        currentUrl = hopCheck.url.toString();
        continue;
      }

      finalResponse = res;
      break;
    }

    if (!finalResponse) {
      return {
        ok: false,
        httpStatus: 502,
        code: "NETWORK_ERROR",
        error: "Không nhận được phản hồi hợp lệ từ Google Form.",
      };
    }

    const finalUrlCheck = parseAndValidateGoogleFormUrl(currentUrl, {
      allowLocalTestOrigin,
    });
    if (!finalUrlCheck.ok) {
      await finalResponse.body?.cancel().catch(() => {});
      return {
        ok: false,
        httpStatus: 400,
        code: "UNSAFE_REDIRECT",
        error: `Đích liên kết cuối cùng không phải trang Google Form hợp lệ: ${finalUrlCheck.error}`,
      };
    }

    if (finalResponse.status < 200 || finalResponse.status >= 300) {
      await finalResponse.body?.cancel().catch(() => {});
      return {
        ok: false,
        httpStatus: 502,
        code: "HTTP_ERROR",
        error: `Google Form trả về mã HTTP ${finalResponse.status} — không thể đọc câu hỏi.`,
      };
    }

    const bounded = await readResponseTextBounded(
      finalResponse,
      MAX_INSPECT_HTML_BYTES,
      deadlineMs,
      controller
    );
    if (!bounded.ok) {
      if (bounded.reason === "TOO_LARGE") {
        return {
          ok: false,
          httpStatus: 502,
          code: "RESPONSE_TOO_LARGE",
          error: "Trang Google Form vượt quá giới hạn đọc an toàn (2 MB).",
        };
      }
      return {
        ok: false,
        httpStatus: 502,
        code: "NETWORK_ERROR",
        error:
          bounded.reason === "TIMEOUT"
            ? `Hết thời gian chờ khi tải nội dung Google Form (${Math.round(timeoutMs / 1000)}s).`
            : `Lỗi luồng mạng khi đọc nội dung Google Form: ${sanitizeErrorMessage(bounded.error)}`,
      };
    }

    const html = bounded.text;
    if (htmlHasLoginWall(html)) {
      return {
        ok: false,
        httpStatus: 403,
        code: "LOGIN_REQUIRED",
        error:
          "Google Form này yêu cầu đăng nhập tài khoản Google (không công khai) — không thể quét câu hỏi tự động.",
      };
    }
    if (htmlHasCaptcha(html)) {
      return {
        ok: false,
        httpStatus: 403,
        code: "CAPTCHA_BLOCKED",
        error: "Phát hiện CAPTCHA khi đọc Google Form — dừng ngay lập tức theo nguyên tắc an toàn.",
      };
    }

    const fromPayload = parseGoogleFormPublicLoadData(html);
    const parsedForm =
      fromPayload && fromPayload.questions.length > 0
        ? { ...fromPayload, source: "html_payload" as const }
        : { ...parseGoogleFormHtmlDomFallback(html), source: "html_dom" as const };

    if (parsedForm.questions.length === 0) {
      return {
        ok: false,
        httpStatus: 422,
        code: "PARSE_EMPTY",
        error:
          "Đã xác thực link Google Form hợp lệ nhưng không trích xuất được câu hỏi nào từ trang (biểu mẫu trống hoặc đã đóng phản hồi).",
      };
    }

    const suggestedStudentNameQuestion =
      parsedForm.questions.find((q) => q.suggestedRole === "studentName")?.question ?? null;
    const suggestedClassCodeQuestion =
      parsedForm.questions.find((q) => q.suggestedRole === "classCode")?.question ?? null;
    const suggestedCampusQuestion =
      parsedForm.questions.find((q) => q.suggestedRole === "campus")?.question ?? null;

    return {
      ok: true,
      inspection: {
        formUrl: finalUrlCheck.canonicalUrl,
        formId: finalUrlCheck.formId,
        title: parsedForm.title,
        questions: parsedForm.questions,
        suggestedStudentNameQuestion,
        suggestedClassCodeQuestion,
        suggestedCampusQuestion,
        resolvedFromShortLink,
        source: parsedForm.source,
      },
    };
  } finally {
    clearTimeout(totalTimer);
  }
}
