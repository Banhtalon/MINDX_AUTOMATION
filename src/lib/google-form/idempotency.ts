import crypto from "node:crypto";
import {
  type GoogleFormApprovedBatchSnapshotInput,
  type GoogleFormApprovedRowSnapshotInput,
  type GoogleFormMappingInput,
  type GoogleFormObligationResolution,
  type ParseGoogleFormUrlResult,
  type ValidatePeriodKeyResult,
  isGoogleFormExecutionMode,
  isGoogleFormFieldType,
} from "./types";

const PERIOD_KEY_REGEX = /^[A-Z0-9][A-Z0-9._-]{1,47}$/i;

const GOOGLE_FORM_PUBLISHED_PATH_REGEX = /^\/forms\/d\/e\/([A-Za-z0-9_-]{8,160})\/viewform\/?$/;
const GOOGLE_FORM_DIRECT_PATH_REGEX = /^\/forms\/d\/([A-Za-z0-9_-]{8,160})\/viewform\/?$/;

const LOCAL_TEST_PUBLISHED_PATH_REGEX = /^\/forms\/d\/e\/([A-Za-z0-9_-]{4,160})\/viewform\/?$/;
const LOCAL_TEST_DIRECT_PATH_REGEX = /^\/forms\/d\/([A-Za-z0-9_-]{4,160})\/viewform\/?$/;
const LOCAL_TEST_SIMPLE_PATH_REGEX = /^\/forms\/([A-Za-z0-9_-]{2,160})(\/viewform)?\/?$/;

const ALLOWED_GOOGLE_FORM_QUERY_KEYS = new Set([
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

const SUSPICIOUS_QUERY_KEY_REGEX =
  /^(redirect|url|next|continue|goto|return|dest|destination|target|callback|q|r|entry\..+)$/i;

function hasUnsafePathSegments(rawUrl: string, pathname: string): boolean {
  const lowerRaw = rawUrl.toLowerCase();
  if (
    lowerRaw.includes("\\") ||
    lowerRaw.includes("%5c") ||
    lowerRaw.includes("%2f") ||
    lowerRaw.includes("%2e") ||
    lowerRaw.includes("\0")
  ) {
    return true;
  }
  if (pathname.includes("..") || pathname.includes("//")) {
    return true;
  }
  return false;
}

/**
 * Strictly validates a Google Form URL and extracts canonical `formId` and normalized `canonicalUrl`.
 *
 * Production allowlist:
 *   - `https://docs.google.com/forms/d/e/<id>/viewform`
 *   - `https://docs.google.com/forms/d/<id>/viewform`
 *
 * Local test harness allowlist (ONLY when `opts.allowLocalTestOrigin === true`):
 *   - `http://127.0.0.1:<port>/forms/d/e/<id>/viewform`
 *   - `http://127.0.0.1:<port>/forms/d/<id>/viewform`
 *   - `http://127.0.0.1:<port>/forms/<id>[/viewform]`
 *
 * Rejects HTTP for Google hosts, `forms.gle` / shortener / redirect URLs, `javascript:`, `data:`,
 * `/formResponse`, `/edit`, `/prefill`, embedded credentials, path traversal, and unsafe query params.
 */
export function parseAndValidateGoogleFormUrl(
  rawUrl: string,
  opts?: { allowLocalTestOrigin?: boolean }
): ParseGoogleFormUrlResult {
  if (typeof rawUrl !== "string") {
    return {
      ok: false,
      code: "EMPTY_URL",
      error: "Liên kết Google Form phải là chuỗi ký tự hợp lệ.",
    };
  }

  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return {
      ok: false,
      code: "EMPTY_URL",
      error: "Chưa nhập liên kết Google Form.",
    };
  }

  if (/[\x00-\x1F\x7F]/.test(trimmed) || /\s/.test(trimmed)) {
    return {
      ok: false,
      code: "INVALID_URL",
      error: "Liên kết Google Form chứa khoảng trắng hoặc ký tự điều khiển không hợp lệ.",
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
      code: "UNSAFE_URL_PARAMETERS",
      error: "Từ chối liên kết chứa thông tin đăng nhập nhúng trong URL.",
    };
  }

  const protocol = parsed.protocol.toLowerCase();
  const hostname = parsed.hostname.toLowerCase();
  const allowLocalTest = opts?.allowLocalTestOrigin === true;

  // Check local test origin first ONLY when explicitly opted in
  if (allowLocalTest && protocol === "http:") {
    if (hostname !== "127.0.0.1") {
      return {
        ok: false,
        code: "UNSUPPORTED_HOST",
        error: "Chế độ kiểm thử cục bộ chỉ cho phép origin http://127.0.0.1:<port>/forms/...",
      };
    }

    if (!/^\d{1,5}$/.test(parsed.port)) {
      return {
        ok: false,
        code: "UNSUPPORTED_HOST",
        error: "Liên kết kiểm thử cục bộ phải chỉ rõ cổng hợp lệ (1..65535).",
      };
    }
    const portNum = Number(parsed.port);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      return {
        ok: false,
        code: "UNSUPPORTED_HOST",
        error: "Cổng của liên kết kiểm thử cục bộ không hợp lệ.",
      };
    }

    if (hasUnsafePathSegments(trimmed, parsed.pathname)) {
      return {
        ok: false,
        code: "UNSUPPORTED_PATH",
        error: "Đường dẫn kiểm thử cục bộ chứa ký tự xuyên thư mục không hợp lệ.",
      };
    }

    for (const key of parsed.searchParams.keys()) {
      if (SUSPICIOUS_QUERY_KEY_REGEX.test(key)) {
        return {
          ok: false,
          code: "UNSAFE_URL_PARAMETERS",
          error: `Từ chối tham số truy vấn không an toàn '${key}'.`,
        };
      }
    }

    const pubMatch = parsed.pathname.match(LOCAL_TEST_PUBLISHED_PATH_REGEX);
    if (pubMatch) {
      const formId = pubMatch[1];
      return {
        ok: true,
        formId,
        canonicalUrl: `http://127.0.0.1:${portNum}/forms/d/e/${formId}/viewform`,
        isLocalTestOrigin: true,
        isPublishedForm: true,
      };
    }

    const directMatch = parsed.pathname.match(LOCAL_TEST_DIRECT_PATH_REGEX);
    if (directMatch && directMatch[1].toLowerCase() !== "e") {
      const formId = directMatch[1];
      return {
        ok: true,
        formId,
        canonicalUrl: `http://127.0.0.1:${portNum}/forms/d/${formId}/viewform`,
        isLocalTestOrigin: true,
        isPublishedForm: false,
      };
    }

    const simpleMatch = parsed.pathname.match(LOCAL_TEST_SIMPLE_PATH_REGEX);
    if (
      simpleMatch &&
      simpleMatch[1].toLowerCase() !== "d" &&
      simpleMatch[1].toLowerCase() !== "e" &&
      simpleMatch[1].toLowerCase() !== "formresponse"
    ) {
      const formId = simpleMatch[1];
      const suffix = simpleMatch[2] ? "/viewform" : "";
      return {
        ok: true,
        formId,
        canonicalUrl: `http://127.0.0.1:${portNum}/forms/${formId}${suffix}`,
        isLocalTestOrigin: true,
        isPublishedForm: false,
      };
    }

    return {
      ok: false,
      code: "UNSUPPORTED_PATH",
      error: "Đường dẫn kiểm thử cục bộ phải có dạng /forms/<id>[/viewform] hoặc /forms/d/[e/]<id>/viewform.",
    };
  }

  // Production / standard Google Forms URL must be strictly HTTPS
  if (protocol !== "https:") {
    return {
      ok: false,
      code: "UNSUPPORTED_PROTOCOL",
      error: "Chỉ chấp nhận liên kết HTTPS tới docs.google.com/forms/...",
    };
  }

  if (hostname !== "docs.google.com") {
    return {
      ok: false,
      code: "UNSUPPORTED_HOST",
      error:
        "Chỉ chấp nhận liên kết trực tiếp từ https://docs.google.com/forms/... (không chấp nhận link rút gọn forms.gle hay link chuyển hướng).",
    };
  }

  if (parsed.port !== "" && parsed.port !== "443") {
    return {
      ok: false,
      code: "UNSUPPORTED_HOST",
      error: "Cổng URL không hợp lệ cho docs.google.com.",
    };
  }

  if (hasUnsafePathSegments(trimmed, parsed.pathname)) {
    return {
      ok: false,
      code: "UNSUPPORTED_PATH",
      error: "Đường dẫn Google Form chứa thành phần không an toàn.",
    };
  }

  for (const key of parsed.searchParams.keys()) {
    const lowerKey = key.toLowerCase();
    if (SUSPICIOUS_QUERY_KEY_REGEX.test(key) || !ALLOWED_GOOGLE_FORM_QUERY_KEYS.has(lowerKey)) {
      return {
        ok: false,
        code: "UNSAFE_URL_PARAMETERS",
        error: `Tham số URL '${key}' không được phép trong liên kết Google Form đã duyệt.`,
      };
    }
  }

  const pubMatch = parsed.pathname.match(GOOGLE_FORM_PUBLISHED_PATH_REGEX);
  if (pubMatch) {
    const formId = pubMatch[1];
    return {
      ok: true,
      formId,
      canonicalUrl: `https://docs.google.com/forms/d/e/${formId}/viewform`,
      isLocalTestOrigin: false,
      isPublishedForm: true,
    };
  }

  const directMatch = parsed.pathname.match(GOOGLE_FORM_DIRECT_PATH_REGEX);
  if (directMatch) {
    const formId = directMatch[1];
    if (formId.toLowerCase() === "e") {
      return {
        ok: false,
        code: "INVALID_FORM_ID",
        error: "Mã biểu mẫu (formId) không hợp lệ.",
      };
    }
    return {
      ok: true,
      formId,
      canonicalUrl: `https://docs.google.com/forms/d/${formId}/viewform`,
      isLocalTestOrigin: false,
      isPublishedForm: false,
    };
  }

  return {
    ok: false,
    code: "UNSUPPORTED_PATH",
    error:
      "Đường dẫn phải có dạng https://docs.google.com/forms/d/e/<id>/viewform hoặc https://docs.google.com/forms/d/<id>/viewform.",
  };
}

/**
 * Validates and normalizes a canonical server-side period key (e.g. `2026-W52`, `2026-12-B14`).
 */
export function validatePeriodKey(rawPeriodKey: string): ValidatePeriodKeyResult {
  if (typeof rawPeriodKey !== "string") {
    return { ok: false, error: "Mã kỳ nộp (periodKey) phải là chuỗi ký tự hợp lệ." };
  }
  const trimmed = rawPeriodKey.trim();
  if (!trimmed) {
    return { ok: false, error: "Chưa nhập mã kỳ nộp (periodKey)." };
  }
  if (/[\x00-\x1F\x7F]/.test(trimmed) || /\s/.test(trimmed)) {
    return {
      ok: false,
      error: "Mã kỳ nộp (periodKey) không được chứa khoảng trắng hoặc ký tự điều khiển.",
    };
  }
  if (trimmed.includes("..")) {
    return { ok: false, error: "Mã kỳ nộp (periodKey) không được chứa chuỗi '..'." };
  }
  if (!PERIOD_KEY_REGEX.test(trimmed)) {
    return {
      ok: false,
      error:
        "Mã kỳ nộp (periodKey) phải gồm 2–48 ký tự chữ, số, '.', '_' hoặc '-' và bắt đầu bằng chữ/số (ví dụ: 2026-W52).",
    };
  }
  return { ok: true, periodKey: trimmed.toUpperCase() };
}

export function sha256Hex(input: string | Buffer): string {
  return crypto.createHash("sha256").update(input).digest("hex");
}

function canonicalizeValue(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") return value.normalize("NFC");
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : String(value);
  }
  if (typeof value === "boolean") return value;
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeValue(item));
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    const sortedKeys = Object.keys(record).sort();
    const out: Record<string, unknown> = {};
    for (const key of sortedKeys) {
      if (record[key] === undefined) continue;
      out[key.normalize("NFC")] = canonicalizeValue(record[key]);
    }
    return out;
  }
  return String(value);
}

/**
 * Deterministic canonical JSON representation (recursively sorted object keys + NFC string normalization).
 */
export function stableCanonicalJson(value: unknown): string {
  return JSON.stringify(canonicalizeValue(value));
}

/**
 * Hashes an incoming browser/client request idempotency key for Tier-1 double-click protection.
 */
export function hashRequestIdempotencyKey(rawKey: string): string {
  if (typeof rawKey !== "string") {
    throw new Error("Khóa chống bấm đúp (Idempotency Key) không hợp lệ.");
  }
  const trimmed = rawKey.trim();
  if (!trimmed || trimmed.length > 256 || /[\x00-\x1F\x7F]/.test(trimmed)) {
    throw new Error(
      "Khóa chống bấm đúp (Idempotency Key) phải dài 1–256 ký tự và không chứa ký tự điều khiển."
    );
  }
  return sha256Hex(`gf-req-v1:${trimmed}`);
}

/**
 * Computes a deterministic SHA-256 digest of a request payload for Tier-1 replay vs 409 conflict detection.
 */
export function computeRequestPayloadHash(payload: unknown): string {
  return sha256Hex(`gf-payload-v1:${stableCanonicalJson(payload)}`);
}

function normalizeStringRecord(
  record?: Record<string, string>,
  uppercaseKeys = false
): Record<string, string> {
  if (!record || typeof record !== "object") return {};
  const entries: Array<[string, string]> = [];
  for (const [k, v] of Object.entries(record)) {
    const cleanKey = uppercaseKeys
      ? String(k || "").normalize("NFC").trim().toUpperCase()
      : String(k || "").normalize("NFC").trim();
    if (!cleanKey) continue;
    entries.push([cleanKey, String(v ?? "").normalize("NFC").trim()]);
  }
  entries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const out: Record<string, string> = {};
  for (const [k, v] of entries) {
    out[k] = v;
  }
  return out;
}

function normalizeMappingsForHash(mappings: GoogleFormMappingInput[]) {
  return [...(Array.isArray(mappings) ? mappings : [])]
    .map((m) => {
      if (!isGoogleFormFieldType(m.fieldType)) {
        throw new Error(`fieldType không hợp lệ khi tính hash lô duyệt: '${String(m.fieldType)}'`);
      }
      return {
        sortOrder: Number.isFinite(Number(m.sortOrder)) ? Math.trunc(Number(m.sortOrder)) : 0,
        question: String(m.question || "").normalize("NFC").trim(),
        fieldType: m.fieldType,
        value: String(m.value ?? "").normalize("NFC").trim(),
      };
    })
    .sort((a, b) => {
      if (a.sortOrder !== b.sortOrder) return a.sortOrder - b.sortOrder;
      if (a.question !== b.question) return a.question < b.question ? -1 : 1;
      if (a.fieldType !== b.fieldType) return a.fieldType < b.fieldType ? -1 : 1;
      if (a.value !== b.value) return a.value < b.value ? -1 : 1;
      return 0;
    });
}

function normalizeRowsForHash(rows: GoogleFormApprovedRowSnapshotInput[]) {
  return [...(Array.isArray(rows) ? rows : [])]
    .map((r) => ({
      obligationClassId: String(r.obligationClassId || "").trim(),
      lmsStudentId: String(r.lmsStudentId || "").trim(),
      actualClassId: String(r.actualClassId || "").trim(),
      actualClassCode: String(r.actualClassCode || "").normalize("NFC").trim().toUpperCase(),
      studentName: String(r.studentName || "").normalize("NFC").trim(),
      campusValue: String(r.campusValue ?? "").normalize("NFC").trim(),
      answers: normalizeStringRecord(r.answers, false),
    }))
    .sort((a, b) => {
      if (a.obligationClassId !== b.obligationClassId) {
        return a.obligationClassId < b.obligationClassId ? -1 : 1;
      }
      if (a.lmsStudentId !== b.lmsStudentId) {
        return a.lmsStudentId < b.lmsStudentId ? -1 : 1;
      }
      if (a.actualClassId !== b.actualClassId) {
        return a.actualClassId < b.actualClassId ? -1 : 1;
      }
      if (a.actualClassCode !== b.actualClassCode) {
        return a.actualClassCode < b.actualClassCode ? -1 : 1;
      }
      if (a.studentName !== b.studentName) {
        return a.studentName < b.studentName ? -1 : 1;
      }
      return 0;
    });
}

function normalizeResolutionsForHash(resolutions?: GoogleFormObligationResolution[]) {
  if (!Array.isArray(resolutions) || resolutions.length === 0) return [];
  return [...resolutions]
    .map((res) => ({
      lmsStudentId: String(res.lmsStudentId || "").trim(),
      resolutionKind: res.resolutionKind,
      obligationClassId: String(res.obligationClassId ?? "").trim(),
      actualClassIds: Array.from(
        new Set(
          (Array.isArray(res.actualClassIds) ? res.actualClassIds : [])
            .map((id) => String(id || "").trim())
            .filter(Boolean)
        )
      ).sort(),
    }))
    .sort((a, b) => {
      if (a.lmsStudentId !== b.lmsStudentId) {
        return a.lmsStudentId < b.lmsStudentId ? -1 : 1;
      }
      if (a.resolutionKind !== b.resolutionKind) {
        return a.resolutionKind < b.resolutionKind ? -1 : 1;
      }
      if (a.obligationClassId !== b.obligationClassId) {
        return a.obligationClassId < b.obligationClassId ? -1 : 1;
      }
      const aIds = a.actualClassIds.join(",");
      const bIds = b.actualClassIds.join(",");
      return aIds < bIds ? -1 : aIds > bIds ? 1 : 0;
    });
}

/**
 * Tier-2 approved batch snapshot hash:
 * Deterministic and strictly order-independent across rows (sorted by `(obligationClassId, lmsStudentId)`),
 * mappings, campus map keys, custom answers, and obligation resolutions.
 */
export function computeApprovedBatchSnapshotHash(
  input: GoogleFormApprovedBatchSnapshotInput
): string {
  if (!isGoogleFormExecutionMode(input.executionMode)) {
    throw new Error(`executionMode không hợp lệ: '${String(input.executionMode)}'`);
  }
  const periodCheck = validatePeriodKey(input.periodKey);
  if (!periodCheck.ok) {
    throw new Error(periodCheck.error);
  }
  if (!Number.isInteger(input.profileId) || input.profileId < 1) {
    throw new Error("profileId phải là số nguyên dương.");
  }
  if (!Number.isInteger(input.configVersion) || input.configVersion < 1) {
    throw new Error("configVersion phải là số nguyên dương.");
  }

  const canonicalSnapshot = {
    schemaVersion: 1,
    profileId: input.profileId,
    profileKey: String(input.profileKey ?? "").trim(),
    formId: String(input.formId || "").trim(),
    formUrl: String(input.formUrl || "").trim(),
    configVersion: input.configVersion,
    periodKey: periodCheck.periodKey,
    executionMode: input.executionMode,
    studentNameQuestion: String(input.studentNameQuestion || "").normalize("NFC").trim(),
    classCodeQuestion: String(input.classCodeQuestion || "").normalize("NFC").trim(),
    campusAutoMap: normalizeStringRecord(input.campusAutoMap, true),
    mappings: normalizeMappingsForHash(input.mappings),
    rows: normalizeRowsForHash(input.rows),
    obligationResolutions: normalizeResolutionsForHash(input.obligationResolutions),
  };

  return sha256Hex(`gf-approved-batch-v1:${stableCanonicalJson(canonicalSnapshot)}`);
}
