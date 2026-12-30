import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Agent } from "undici";
import { config } from "../config";
import { isQueueStoppedError, taskQueue } from "../queue/task-queue";
import { assertPathAllowed } from "../security/path-allowlist";
import { TEACHING_VERIFICATION_MESSAGE } from "./teaching-verification";

export interface SharedRemoteTeachingStudent {
  id: number;
  student_name: string;
  class_code: string;
  status: string;
}

export interface TeachingCookieRecord {
  name: string;
  value: string;
  expiresAtMs: number | null;
}

interface PersistedTeachingSessionFile {
  origin: string;
  username: string;
  savedAt: string;
  cookies: TeachingCookieRecord[];
}

interface ParsedSetCookieUpdate {
  name: string;
  value: string;
  expiresAtMs: number | null;
  deleteCookie: boolean;
}

interface SharedSessionEntry {
  cookies: Map<string, TeachingCookieRecord>;
  cookieHeader: string;
  hadPersistentCookie: boolean;
  loginPromise: Promise<void> | null;
  csrfToken: string | null;
  csrfFetched: boolean;
  csrfPromise: Promise<string | null> | null;
  sessionVersion: number;
  csrfVersion: number;
  csrfCookieVersion: number;
  requestSeq: number;
  cookieVersion: number;
  lastCookieWriterReqSeq: number;
  lastCookieServerDateMs: number;
  fetchRef: typeof globalThis.fetch;
}

interface CookieCaptureContext {
  expectedSessionVersion: number;
  reqSeq: number;
  cookieVerBefore: number;
}

interface CachedStudentsEntry {
  rawPayload: unknown;
  cachedAt: number;
  fetchRef: typeof globalThis.fetch;
  username: string;
}

const COOKIE_EXPIRY_SAFETY_MARGIN_MS = 30_000;
const SESSION_ONLY_DISK_MAX_AGE_MS = 20 * 60 * 1000;

// A request's AbortController cannot extend the connection deadline in Node fetch.
// Keep the longer connection window local to Teaching and reuse its connections.
const teachingAgent = new Agent({ connectTimeout: 25_000 });
const TEACHING_REQUEST_TIMEOUT_MS = 40_000;

async function readTeachingText(res: Response): Promise<string> {
  const text = typeof res.text === "function" ? await res.text() : "";
  const html = text.trimStart();
  // Student notes in JSON can mention verification or contain fragments of HTML.
  if (
    res.headers.get("cf-mitigated")?.trim().toLowerCase() === "challenge" ||
    (html.startsWith("<") && (
      /<title\b[^>]*>\s*(?:One moment,? please|Just a moment)\s*[.!…]*\s*<\/title>/i.test(html) ||
      /Please wait while your request is being verified/i.test(html) ||
      /\b(?:cf-browser-verification|cf-turnstile|g-recaptcha|h-captcha)\b|challenges\.cloudflare\.com|(?:www\.)?hcaptcha\.com\/1\/api\.js/i.test(html)
    ))
  ) {
    throw new Error(TEACHING_VERIFICATION_MESSAGE);
  }
  return text;
}

const NATIVE_GLOBAL_FETCH: typeof globalThis.fetch | undefined =
  typeof globalThis.fetch === "function" ? globalThis.fetch : undefined;

const TRANSIENT_TEACHING_NET_ERROR_CODES = new Set([
  "ECONNRESET",
  "ETIMEDOUT",
  "EPIPE",
  "ECONNREFUSED",
  "EAI_AGAIN",
  "ENOTFOUND",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ERR_SOCKET_CONNECTION_TIMEOUT",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_SOCKET",
]);

const sharedSessions = new Map<string, SharedSessionEntry>();
const sharedStudentCache = new Map<string, CachedStudentsEntry>();

export function isTransientTeachingNetworkError(err: unknown): boolean {
  if (!err || isQueueStoppedError(err)) return false;
  if ((process as any).__mindxQueueStopped || taskQueue.getStatus().isStopped) {
    return false;
  }
  const msg = err instanceof Error ? err.message : String(err);
  if (
    /Quá thời gian chờ|\[Teaching Auth Error\]|\[Teaching Protocol Error\]|\[Security Exception\]/i.test(
      msg
    )
  ) {
    return false;
  }
  const anyErr = err as any;
  const codes = [
    String(anyErr?.code || "").trim().toUpperCase(),
    String(anyErr?.cause?.code || "").trim().toUpperCase(),
    String(anyErr?.cause?.cause?.code || "").trim().toUpperCase(),
  ].filter(Boolean);
  if (codes.some((c) => TRANSIENT_TEACHING_NET_ERROR_CODES.has(c))) {
    return true;
  }
  const causeMsg =
    anyErr?.cause instanceof Error ? anyErr.cause.message : String(anyErr?.cause || "");
  const combinedMsg = `${msg} ${causeMsg}`;
  return /\b(ECONNRESET|ETIMEDOUT|EPIPE|ECONNREFUSED|EAI_AGAIN|ENOTFOUND|EHOSTUNREACH|ENETUNREACH|UND_ERR_SOCKET|UND_ERR_CONNECT_TIMEOUT)\b|fetch failed|socket hang up|TLS socket disconnected|Client network socket disconnected/i.test(
    combinedMsg
  );
}

async function sleepWithStopGuard(delayMs: number): Promise<void> {
  ensureQueueNotStopped();
  if (!Number.isFinite(delayMs) || delayMs <= 0) return;
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let unsub: (() => void) | null = null;
    const cleanup = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (unsub) {
        unsub();
        unsub = null;
      }
    };
    unsub = taskQueue.subscribeStatus((st) => {
      if (settled) return;
      if (st.isStopped || (process as any).__mindxQueueStopped) {
        settled = true;
        cleanup();
        reject(new Error("QUEUE_STOPPED: Tác vụ đã bị dừng khẩn cấp (Stop Bot)."));
      }
    });
    if ((process as any).__mindxQueueStopped || taskQueue.getStatus().isStopped) {
      settled = true;
      cleanup();
      reject(new Error("QUEUE_STOPPED: Tác vụ đã bị dừng khẩn cấp (Stop Bot)."));
      return;
    }
    timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    }, delayMs);
  });
}

function isIsolatedTestEnvWithoutSessionDir(): boolean {
  return (
    process.env.NODE_ENV === "test" ||
    Boolean(process.env.MINDX_DB_PATH?.trim()) ||
    Boolean(process.env.MINDX_DATA_DIR?.trim()) ||
    Boolean(process.env.MINDX_RUNNING_CLASSES_PATH?.trim()) ||
    Boolean(process.env.MINDX_ROLE_STATE_DIR?.trim()) ||
    Boolean(process.env.MINDX_CONFIG_DIR?.trim()) ||
    Boolean(process.env.MINDX_LMS_TOKEN_DIR?.trim())
  );
}

function shouldUseDiskSessionPersistence(): boolean {
  if (process.env.MINDX_TEACHING_SESSION_DIR?.trim()) {
    return true;
  }
  if (isIsolatedTestEnvWithoutSessionDir()) {
    return false;
  }
  if (NATIVE_GLOBAL_FETCH && globalThis.fetch !== NATIVE_GLOBAL_FETCH) {
    return false;
  }
  return true;
}

function isPathWithinDirectory(targetPath: string, rootDir: string): boolean {
  const norm = (p: string) =>
    process.platform === "win32" ? path.resolve(p).toLowerCase() : path.resolve(p);
  const sep = process.platform === "win32" ? "\\" : path.sep;
  const resolvedTarget = norm(targetPath);
  const resolvedRoot = norm(rootDir);
  if (resolvedTarget === resolvedRoot || resolvedTarget.startsWith(resolvedRoot + sep)) {
    return true;
  }
  try {
    const realRoot = norm(fs.realpathSync(rootDir));
    let probe = path.resolve(targetPath);
    const tail: string[] = [];
    while (!fs.existsSync(probe)) {
      const parent = path.dirname(probe);
      if (parent === probe) break;
      tail.unshift(path.basename(probe));
      probe = parent;
    }
    const realTarget = fs.existsSync(probe)
      ? norm(tail.length > 0 ? path.join(fs.realpathSync(probe), ...tail) : fs.realpathSync(probe))
      : resolvedTarget;
    return realTarget === realRoot || realTarget.startsWith(realRoot + sep);
  } catch {
    return false;
  }
}

export function resolveTeachingSessionDir(): string {
  const custom = process.env.MINDX_TEACHING_SESSION_DIR?.trim();
  if (custom) {
    const resolved = path.resolve(process.cwd(), custom);
    if (isPathWithinDirectory(resolved, os.tmpdir())) {
      return resolved;
    }
    return assertPathAllowed(resolved);
  }
  return assertPathAllowed(path.resolve(process.cwd(), "playwright-auth"));
}

export function resolveTeachingSessionFilePath(origin: string, username: string): string {
  const dir = resolveTeachingSessionDir();
  const normalizedOrigin = String(origin || "").trim().replace(/\/+$/, "");
  const normalizedUser = String(username || "").trim();
  const hash = crypto
    .createHash("sha256")
    .update(`${normalizedOrigin}::${normalizedUser}`)
    .digest("hex")
    .slice(0, 12);
  return path.join(dir, `teaching_session_${hash}.json`);
}

export function parseSetCookieHeader(
  rawCookie: string,
  nowMs: number = Date.now()
): ParsedSetCookieUpdate | null {
  const parts = String(rawCookie || "")
    .split(";")
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length === 0) return null;

  const pair = parts[0];
  const eqIdx = pair.indexOf("=");
  if (eqIdx <= 0) return null;

  const name = pair.slice(0, eqIdx).trim();
  const value = pair.slice(eqIdx + 1).trim();
  if (!name) return null;

  let maxAgeSec: number | null = null;
  let expiresAttrMs: number | null = null;

  for (let i = 1; i < parts.length; i++) {
    const attr = parts[i];
    const aEq = attr.indexOf("=");
    if (aEq <= 0) continue;
    const attrName = attr.slice(0, aEq).trim().toLowerCase();
    const attrVal = attr.slice(aEq + 1).trim();

    if (attrName === "max-age") {
      if (/^-?\d+$/.test(attrVal)) {
        maxAgeSec = Number.parseInt(attrVal, 10);
      }
    } else if (attrName === "expires") {
      const parsedMs = Date.parse(attrVal);
      if (Number.isFinite(parsedMs)) {
        expiresAttrMs = parsedMs;
      }
    }
  }

  let expiresAtMs: number | null = null;
  let deleteCookie = !value;

  // Honor Max-Age first per RFC 6265 Section 5.3
  if (maxAgeSec !== null) {
    if (maxAgeSec <= 0) {
      deleteCookie = true;
      expiresAtMs = 0;
    } else {
      expiresAtMs = nowMs + maxAgeSec * 1000;
    }
  } else if (expiresAttrMs !== null) {
    expiresAtMs = expiresAttrMs;
    if (expiresAttrMs <= nowMs) {
      deleteCookie = true;
    }
  }

  return {
    name,
    value,
    expiresAtMs,
    deleteCookie,
  };
}

function extractRawSetCookieHeaders(res: Response): string[] {
  const hdrs = res.headers as unknown as {
    getSetCookie?: () => string[];
    get: (name: string) => string | null;
  };
  if (typeof hdrs.getSetCookie === "function") {
    const list = hdrs.getSetCookie();
    if (Array.isArray(list)) {
      return list.map((s) => String(s || "").trim()).filter(Boolean);
    }
  }
  const single = hdrs.get("set-cookie");
  if (!single) return [];
  return String(single)
    .split(/,(?=\s*[^;=,\s]+=)/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function isCookieExpiredForReuse(
  cookie: TeachingCookieRecord,
  nowMs: number = Date.now()
): boolean {
  return (
    cookie.expiresAtMs !== null &&
    nowMs >= cookie.expiresAtMs - COOKIE_EXPIRY_SAFETY_MARGIN_MS
  );
}

function mergeSetCookieHeadersIntoMap(
  target: Map<string, TeachingCookieRecord>,
  rawHeaders: string[],
  nowMs: number = Date.now()
): boolean {
  let changed = false;
  for (const rawCookie of rawHeaders) {
    const parsed = parseSetCookieHeader(rawCookie, nowMs);
    if (!parsed) continue;
    if (parsed.deleteCookie) {
      if (target.delete(parsed.name)) {
        changed = true;
      }
      continue;
    }
    const prev = target.get(parsed.name);
    if (
      !prev ||
      prev.value !== parsed.value ||
      prev.expiresAtMs !== parsed.expiresAtMs
    ) {
      target.set(parsed.name, {
        name: parsed.name,
        value: parsed.value,
        expiresAtMs: parsed.expiresAtMs,
      });
      changed = true;
    }
  }
  return changed;
}

function formatCookieHeader(cookies: Map<string, TeachingCookieRecord>): string {
  return Array.from(cookies.values())
    .filter((c) => Boolean(c.name && c.value))
    .map((c) => `${c.name}=${c.value}`)
    .join("; ");
}

function deletePersistedTeachingSessionFile(origin: string, username: string): void {
  try {
    const filePath = resolveTeachingSessionFilePath(origin, username);
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
    }
  } catch (err) {
    if (err instanceof Error && err.message.includes("[Security Exception]")) {
      throw err;
    }
    // ignore non-security cleanup errors
  }
}

function writePersistedTeachingSessionFile(
  origin: string,
  username: string,
  cookies: Map<string, TeachingCookieRecord>,
  nowMs: number = Date.now()
): void {
  const validCookies = Array.from(cookies.values()).filter(
    (c) =>
      Boolean(c.name && c.value) &&
      (c.expiresAtMs === null || c.expiresAtMs > nowMs)
  );
  if (validCookies.length === 0) return;

  const filePath = resolveTeachingSessionFilePath(origin, username);
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const payload: PersistedTeachingSessionFile = {
    origin: String(origin || "").trim().replace(/\/+$/, ""),
    username: String(username || "").trim(),
    savedAt: new Date(nowMs).toISOString(),
    cookies: validCookies,
  };
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${crypto
    .randomBytes(4)
    .toString("hex")}.tmp`;
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2), {
      encoding: "utf8",
      mode: 0o600,
    });
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) {
        fs.unlinkSync(tmpPath);
      }
    } catch {
      // ignore temp cleanup error
    }
    if (err instanceof Error && err.message.includes("[Security Exception]")) {
      throw err;
    }
    // non-fatal disk persistence write failure (RAM session still works)
  }
}

function readPersistedTeachingSessionFile(
  origin: string,
  username: string,
  nowMs: number = Date.now()
): { cookies: TeachingCookieRecord[]; hadPersistentCookie: boolean } | null {
  let filePath: string;
  try {
    filePath = resolveTeachingSessionFilePath(origin, username);
  } catch (err) {
    if (err instanceof Error && err.message.includes("[Security Exception]")) {
      throw err;
    }
    return null;
  }
  if (!fs.existsSync(filePath)) return null;

  try {
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw) as Partial<PersistedTeachingSessionFile>;
    if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.cookies)) {
      return null;
    }
    const expectedOrigin = String(origin || "").trim().replace(/\/+$/, "");
    const expectedUser = String(username || "").trim();
    if (
      String(parsed.origin || "").trim().replace(/\/+$/, "") !== expectedOrigin ||
      String(parsed.username || "").trim() !== expectedUser
    ) {
      return null;
    }

    const validPersistent: TeachingCookieRecord[] = [];
    const sessionOnly: TeachingCookieRecord[] = [];
    let expiredPersistentCount = 0;

    for (const item of parsed.cookies) {
      if (!item || typeof item !== "object") continue;
      const name = String((item as any).name || "").trim();
      const value = String((item as any).value || "").trim();
      if (!name || !value) continue;

      const rawExp = (item as any).expiresAtMs;
      const expiresAtMs =
        rawExp === null || rawExp === undefined
          ? null
          : typeof rawExp === "number" && Number.isFinite(rawExp)
          ? rawExp
          : NaN;
      if (Number.isNaN(expiresAtMs)) continue;

      const rec: TeachingCookieRecord = { name, value, expiresAtMs };
      if (expiresAtMs !== null) {
        if (isCookieExpiredForReuse(rec, nowMs)) {
          expiredPersistentCount++;
        } else {
          validPersistent.push(rec);
        }
      } else {
        sessionOnly.push(rec);
      }
    }

    if (validPersistent.length > 0) {
      const merged = [...sessionOnly, ...validPersistent];
      if (expiredPersistentCount > 0) {
        const prunedMap = new Map<string, TeachingCookieRecord>();
        for (const c of merged) prunedMap.set(c.name, c);
        writePersistedTeachingSessionFile(origin, username, prunedMap, nowMs);
      }
      return { cookies: merged, hadPersistentCookie: true };
    }

    // All persistent cookies expired -> do NOT trust leftover session-only cookies (e.g. old PHPSESSID)
    if (expiredPersistentCount > 0) {
      deletePersistedTeachingSessionFile(origin, username);
      return null;
    }

    // Session-only cookies (server emitted no Max-Age/Expires) -> allow reuse only while recently saved
    if (sessionOnly.length > 0) {
      const savedAtMs = Date.parse(String(parsed.savedAt || ""));
      if (
        Number.isFinite(savedAtMs) &&
        nowMs - savedAtMs <= SESSION_ONLY_DISK_MAX_AGE_MS &&
        nowMs >= savedAtMs - 60_000
      ) {
        return { cookies: sessionOnly, hadPersistentCookie: false };
      }
      deletePersistedTeachingSessionFile(origin, username);
      return null;
    }

    return null;
  } catch {
    return null;
  }
}

function cloneJsonPayload<T>(value: T): T {
  if (value === null || value === undefined || typeof value !== "object") {
    return value;
  }
  try {
    return structuredClone(value);
  } catch {
    return JSON.parse(JSON.stringify(value));
  }
}

export function extractTeachingCsrfTokenFromHtml(html: string): string | null {
  if (typeof html !== "string" || !html) return null;
  const patterns: RegExp[] = [
    /\b(?:const|let|var)\s+csrfToken\s*=\s*["']([A-Za-z0-9._~+/=-]{16,256})["']/i,
    /<meta\b[^>]*\bname\s*=\s*["']csrf[-_]?token["'][^>]*\bcontent\s*=\s*["']([A-Za-z0-9._~+/=-]{16,256})["'][^>]*>/i,
    /<meta\b[^>]*\bcontent\s*=\s*["']([A-Za-z0-9._~+/=-]{16,256})["'][^>]*\bname\s*=\s*["']csrf[-_]?token["'][^>]*>/i,
    /<input\b[^>]*\bname\s*=\s*["']csrf[-_]?token["'][^>]*\bvalue\s*=\s*["']([A-Za-z0-9._~+/=-]{16,256})["'][^>]*>/i,
    /<input\b[^>]*\bvalue\s*=\s*["']([A-Za-z0-9._~+/=-]{16,256})["'][^>]*\bname\s*=\s*["']csrf[-_]?token["'][^>]*>/i,
  ];
  for (const re of patterns) {
    const match = html.match(re);
    const token = match?.[1]?.trim();
    if (token) return token;
  }
  return null;
}

const CSRF_REJECTION_TEXT_RE = new RegExp(
  [
    "(?<![\\p{L}\\p{N}])(?:invalid|expired|missing|mismatched?|bad|wrong|rejected|stale|unverified|failed|thi[eế]u|sai|l[oỗ]i|kh[oô]ng[\\s_-]+[dđ][uú]ng)(?:[\\s_-]+[\\p{L}\\p{N}]{1,20}){0,3}[\\s_-]+(?:c|x)srf(?![\\p{L}\\p{N}])",
    "(?<![\\p{L}\\p{N}])(?:c|x)srf(?:[\\s_-]+[\\p{L}\\p{N}]{1,20}){0,3}[\\s_-]+(?:invalid|expired|missing|mismatched?|fail(?:ed|ure)?|reject(?:ed)?|denied|required|bad|wrong|error|stale|unverified|not[\\s_-]+(?:valid|found|matched|provided)|kh[oô]ng[\\s_-]+h[oợ]p[\\s_-]+l[eệ]|h[eế]t[\\s_-]+h[aạ]n|kh[oô]ng[\\s_-]+[dđ][uú]ng|kh[oô]ng[\\s_-]+kh[oớ]p|b[iị][\\s_-]+t[uừ][\\s_-]+ch[oố]i)(?![\\p{L}\\p{N}])",
    "(?<![\\p{L}\\p{N}])(?:invalid|expired|missing|mismatched?)(?:[\\s_-]+(?:security|auth|form|request|session))?[\\s_-]+token(?![\\p{L}\\p{N}])",
    "(?<![\\p{L}\\p{N}])token(?:[\\s_-]+[\\p{L}\\p{N}]{1,20}){0,3}[\\s_-]+(?:invalid|expired|missing|mismatched?|kh[oô]ng[\\s_-]+h[oợ]p[\\s_-]+l[eệ]|h[eế]t[\\s_-]+h[aạ]n)(?![\\p{L}\\p{N}])",
  ].join("|"),
  "iu"
);

function looksLikeCsrfRejectionText(rawText: string): boolean {
  const raw = String(rawText || "").slice(0, 32_768).trim();
  if (!raw) return false;
  const visibleText = raw
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!visibleText) return false;
  return CSRF_REJECTION_TEXT_RE.test(visibleText);
}

const COMMITTED_RECORD_ID_KEYS = [
  "id",
  "project_id",
  "projectId",
  "task_id",
  "taskId",
  "record_id",
  "recordId",
  "inserted_id",
  "insertedId",
  "created_id",
  "createdId",
] as const;

const COMMITTED_WRITE_FLAG_KEYS = [
  "created",
  "saved",
  "inserted",
  "updated",
] as const;

function isCommittedRecordIdValue(val: unknown): boolean {
  if (typeof val === "number") {
    return Number.isFinite(val) && val > 0;
  }
  if (typeof val === "string") {
    const trimmed = val.trim();
    if (!trimmed) return false;
    if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) {
      const num = Number(trimmed);
      return Number.isFinite(num) && num > 0;
    }
    return true;
  }
  return false;
}

function hasCommittedRecordSignalInObject(
  rec: Record<string, unknown>
): boolean {
  for (const key of COMMITTED_RECORD_ID_KEYS) {
    if (isCommittedRecordIdValue(rec[key])) {
      return true;
    }
  }
  for (const flag of COMMITTED_WRITE_FLAG_KEYS) {
    if (rec[flag] === true) {
      return true;
    }
  }
  return false;
}

function hasCommittedRecordSignal(obj: Record<string, unknown>): boolean {
  if (hasCommittedRecordSignalInObject(obj)) {
    return true;
  }
  const data = obj.data;
  if (data && typeof data === "object" && !Array.isArray(data)) {
    if (hasCommittedRecordSignalInObject(data as Record<string, unknown>)) {
      return true;
    }
  }
  return false;
}

function looksLikeCsrfRejectionPayload(
  parsed: unknown,
  assumeFailureStatus: boolean = false
): boolean {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return false;
  }
  const obj = parsed as Record<string, unknown>;
  if (obj.success === true || obj.ok === true) {
    return false;
  }
  if (hasCommittedRecordSignal(obj)) {
    return false;
  }
  const hasNonEmptyError =
    typeof obj.error === "string" && obj.error.trim().length > 0;
  const isFailure =
    assumeFailureStatus ||
    obj.success === false ||
    obj.ok === false ||
    obj.status === "error" ||
    hasNonEmptyError;
  if (!isFailure) return false;
  const msg = `${typeof obj.message === "string" ? obj.message : ""} ${
    hasNonEmptyError ? String(obj.error) : ""
  } ${typeof obj.code === "string" ? obj.code : ""}`.trim();
  if (!msg) return false;
  return CSRF_REJECTION_TEXT_RE.test(msg);
}

export function clearSharedTeachingSession(): void {
  sharedSessions.clear();
  sharedStudentCache.clear();
}

export function resolveTeachingBaseOrigin(): string {
  const raw = String(config.teachingUrl || "").trim();
  try {
    if (raw) {
      const parsed = new URL(raw);
      if (parsed.hostname.includes("teachingmindx.top")) {
        return parsed.origin;
      }
    }
  } catch {
    // ignore invalid URL
  }
  return "https://teachingmindx.top";
}

export function ensureQueueNotStopped(): void {
  if ((process as any).__mindxQueueStopped || taskQueue.getStatus().isStopped) {
    throw new Error("QUEUE_STOPPED: Tác vụ đã bị dừng khẩn cấp (Stop Bot).");
  }
}

export async function runWithStopGuard<T>(operation: () => Promise<T>): Promise<T> {
  ensureQueueNotStopped();
  let unsubscribe: (() => void) | null = null;
  try {
    let rejectStop!: (err: Error) => void;
    const stopPromise = new Promise<never>((_resolve, reject) => {
      rejectStop = reject;
    });
    unsubscribe = taskQueue.subscribeStatus((st) => {
      if (st.isStopped || (process as any).__mindxQueueStopped) {
        rejectStop(
          new Error("QUEUE_STOPPED: Tác vụ đã bị dừng khẩn cấp (Stop Bot).")
        );
      }
    });
    if ((process as any).__mindxQueueStopped || taskQueue.getStatus().isStopped) {
      rejectStop(
        new Error("QUEUE_STOPPED: Tác vụ đã bị dừng khẩn cấp (Stop Bot).")
      );
    }
    const result = await Promise.race([operation(), stopPromise]);
    ensureQueueNotStopped();
    return result;
  } finally {
    if (unsubscribe) {
      unsubscribe();
    }
  }
}

export function requireTeachingArrayPayload<T>(
  parsed: unknown,
  endpointName: string
): T[] {
  if (Array.isArray(parsed)) {
    return parsed as T[];
  }
  if (parsed && typeof parsed === "object") {
    const obj = parsed as Record<string, unknown>;
    const hasNonEmptyError =
      typeof obj.error === "string" && obj.error.trim().length > 0;
    if (
      obj.success === true &&
      !hasNonEmptyError &&
      obj.ok !== false &&
      obj.status !== "error" &&
      Array.isArray(obj.data)
    ) {
      return obj.data as T[];
    }
    if (
      obj.success === false ||
      obj.ok === false ||
      obj.status === "error" ||
      hasNonEmptyError
    ) {
      const errMsg =
        typeof obj.message === "string" && obj.message.trim()
          ? obj.message.trim()
          : hasNonEmptyError
          ? String(obj.error).trim()
          : `Teaching từ chối truy cập dữ liệu (${endpointName}).`;
      throw new Error(`[Teaching Protocol Error] ${errMsg}`);
    }
  }
  throw new Error(
    `[Teaching Protocol Error] Phản hồi từ Teaching (${endpointName}) không phải danh sách mảng hợp lệ.`
  );
}

export function requireTeachingMutationAck(
  parsed: unknown,
  actionName: string
): { success: boolean; message?: string; id?: number } {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(
      `[Teaching Protocol Error] Phản hồi từ Teaching (${actionName}) không đúng định dạng JSON object.`
    );
  }
  const obj = parsed as Record<string, unknown>;
  const hasNonEmptyError =
    typeof obj.error === "string" && obj.error.trim().length > 0;
  if (
    obj.success === true &&
    !hasNonEmptyError &&
    obj.ok !== false &&
    obj.status !== "error"
  ) {
    const idVal =
      obj.id !== undefined && obj.id !== null && Number.isFinite(Number(obj.id))
        ? Number(obj.id)
        : undefined;
    return {
      success: true,
      message: typeof obj.message === "string" ? obj.message : undefined,
      ...(idVal !== undefined ? { id: idVal } : {}),
    };
  }
  if (
    obj.success === false ||
    obj.ok === false ||
    obj.status === "error" ||
    hasNonEmptyError
  ) {
    const msg =
      typeof obj.message === "string" && obj.message.trim()
        ? obj.message.trim()
        : hasNonEmptyError
        ? String(obj.error).trim()
        : `Thao tác ${actionName} trên Teaching thất bại.`;
    return { success: false, message: msg };
  }
  throw new Error(
    `[Teaching Protocol Error] Phản hồi từ Teaching (${actionName}) thiếu xác nhận success=true.`
  );
}

export class TeachingHttpClient {
  public readonly baseOrigin: string;
  public readonly requestTimeoutMs: number;
  private readonly customUsername?: string;
  private readonly customPassword?: string;

  constructor(
    baseOrigin?: string,
    requestTimeoutMs: number = TEACHING_REQUEST_TIMEOUT_MS,
    credentials?: { username?: string; password?: string }
  ) {
    this.baseOrigin = (baseOrigin || resolveTeachingBaseOrigin()).replace(/\/+$/, "");
    this.requestTimeoutMs = requestTimeoutMs;
    this.customUsername = credentials?.username?.trim() || undefined;
    this.customPassword = credentials?.password || undefined;
  }

  private resolveAuthCredentials(): { username: string; password: string } {
    return {
      username: (this.customUsername || config.teachingUsername || "").trim(),
      password: this.customPassword || config.teachingPassword || "",
    };
  }

  private getSessionKey(): string {
    const { username } = this.resolveAuthCredentials();
    return `${this.baseOrigin}::${username}`;
  }

  private getOrInitSessionEntry(): SharedSessionEntry {
    const key = this.getSessionKey();
    const currentFetch = globalThis.fetch;
    const existing = sharedSessions.get(key);
    if (existing && existing.fetchRef === currentFetch) {
      return existing;
    }
    const fresh: SharedSessionEntry = {
      cookies: new Map<string, TeachingCookieRecord>(),
      cookieHeader: "",
      hadPersistentCookie: false,
      loginPromise: null,
      csrfToken: null,
      csrfFetched: false,
      csrfPromise: null,
      sessionVersion: 0,
      csrfVersion: 0,
      csrfCookieVersion: -1,
      requestSeq: 0,
      cookieVersion: 0,
      lastCookieWriterReqSeq: 0,
      lastCookieServerDateMs: 0,
      fetchRef: currentFetch,
    };
    sharedSessions.set(key, fresh);
    return fresh;
  }

  private beginRequestCookieContext(): CookieCaptureContext {
    const entry = this.getOrInitSessionEntry();
    return {
      expectedSessionVersion: entry.sessionVersion,
      reqSeq: ++entry.requestSeq,
      cookieVerBefore: entry.cookieVersion,
    };
  }

  private hasUsableInMemorySession(
    entry: SharedSessionEntry,
    nowMs: number = Date.now()
  ): boolean {
    if (entry.cookies.size === 0) {
      entry.cookieHeader = "";
      return false;
    }

    let expiredPersistentCount = 0;
    let validPersistentCount = 0;
    let changed = false;

    for (const [name, rec] of entry.cookies.entries()) {
      if (!rec.value) {
        entry.cookies.delete(name);
        changed = true;
        continue;
      }
      if (rec.expiresAtMs !== null) {
        if (isCookieExpiredForReuse(rec, nowMs)) {
          entry.cookies.delete(name);
          expiredPersistentCount++;
          changed = true;
        } else {
          validPersistentCount++;
        }
      }
    }

    if (
      entry.hadPersistentCookie &&
      validPersistentCount === 0 &&
      expiredPersistentCount > 0
    ) {
      entry.cookies.clear();
      entry.cookieHeader = "";
      entry.hadPersistentCookie = false;
      if (shouldUseDiskSessionPersistence()) {
        const { username } = this.resolveAuthCredentials();
        deletePersistedTeachingSessionFile(this.baseOrigin, username);
      }
      return false;
    }

    if (entry.cookies.size === 0) {
      entry.cookieHeader = "";
      entry.hadPersistentCookie = false;
      return false;
    }

    entry.cookieHeader = formatCookieHeader(entry.cookies);
    if (changed && shouldUseDiskSessionPersistence()) {
      const { username } = this.resolveAuthCredentials();
      writePersistedTeachingSessionFile(this.baseOrigin, username, entry.cookies, nowMs);
    }
    return Boolean(entry.cookieHeader);
  }

  private tryLoadSessionFromDisk(entry: SharedSessionEntry): boolean {
    if (!shouldUseDiskSessionPersistence()) return false;
    const { username } = this.resolveAuthCredentials();
    if (!username) return false;
    const loaded = readPersistedTeachingSessionFile(this.baseOrigin, username);
    if (!loaded || loaded.cookies.length === 0) return false;

    entry.cookies = new Map<string, TeachingCookieRecord>();
    for (const rec of loaded.cookies) {
      entry.cookies.set(rec.name, rec);
    }
    entry.hadPersistentCookie = loaded.hadPersistentCookie;
    entry.cookieHeader = formatCookieHeader(entry.cookies);
    entry.sessionVersion++;
    entry.csrfVersion++;
    entry.requestSeq = 0;
    entry.cookieVersion = 0;
    entry.lastCookieWriterReqSeq = 0;
    entry.lastCookieServerDateMs = 0;
    entry.csrfToken = null;
    entry.csrfFetched = false;
    entry.csrfCookieVersion = -1;
    entry.csrfPromise = null;
    return Boolean(entry.cookieHeader);
  }

  private captureResponseCookies(
    res: Response,
    ctx: CookieCaptureContext
  ): void {
    const rawSetCookies = extractRawSetCookieHeaders(res);
    if (rawSetCookies.length === 0) return;

    const entry = this.getOrInitSessionEntry();
    if (entry.sessionVersion !== ctx.expectedSessionVersion) {
      // Stale response from an older session must NEVER pollute a newer rotated session
      return;
    }

    const rawDate = res.headers.get("date");
    const parsedDateMs = rawDate ? Date.parse(rawDate) : NaN;
    const hasResDate = Number.isFinite(parsedDateMs) && parsedDateMs > 0;
    const hasLastDate =
      Number.isFinite(entry.lastCookieServerDateMs) &&
      entry.lastCookieServerDateMs > 0;

    if (hasResDate && hasLastDate && parsedDateMs < entry.lastCookieServerDateMs) {
      // Stale response with an older server Date must NEVER overwrite newer cookies
      return;
    }
    const isStrictlyNewerServerDate =
      hasResDate && hasLastDate && parsedDateMs > entry.lastCookieServerDateMs;
    if (!isStrictlyNewerServerDate) {
      if (
        ctx.reqSeq < entry.lastCookieWriterReqSeq ||
        (entry.cookieVersion !== ctx.cookieVerBefore &&
          ctx.reqSeq <= entry.lastCookieWriterReqSeq)
      ) {
        // Out-of-order response from an earlier request must NEVER overwrite newer cookies
        return;
      }
    }

    const nowMs = Date.now();
    const changed = mergeSetCookieHeadersIntoMap(entry.cookies, rawSetCookies, nowMs);
    if (!changed) return;

    // Prune any newly expired cookies
    for (const [k, rec] of entry.cookies.entries()) {
      if (!rec.value || (rec.expiresAtMs !== null && rec.expiresAtMs <= nowMs)) {
        entry.cookies.delete(k);
      }
    }
    entry.hadPersistentCookie =
      entry.hadPersistentCookie ||
      Array.from(entry.cookies.values()).some((c) => c.expiresAtMs !== null);
    entry.cookieHeader = formatCookieHeader(entry.cookies);
    entry.cookieVersion++;
    entry.lastCookieWriterReqSeq = Math.max(
      entry.lastCookieWriterReqSeq,
      ctx.reqSeq
    );
    if (hasResDate) {
      entry.lastCookieServerDateMs = Math.max(
        entry.lastCookieServerDateMs,
        parsedDateMs
      );
    }

    if (shouldUseDiskSessionPersistence()) {
      const { username } = this.resolveAuthCredentials();
      if (entry.cookies.size > 0) {
        writePersistedTeachingSessionFile(this.baseOrigin, username, entry.cookies, nowMs);
      } else {
        deletePersistedTeachingSessionFile(this.baseOrigin, username);
      }
    }
  }

  private async executeReadWithTransientRetry<T>(
    operation: () => Promise<T>
  ): Promise<T> {
    const isMockFetch = Boolean(
      NATIVE_GLOBAL_FETCH && globalThis.fetch !== NATIVE_GLOBAL_FETCH
    );
    const backoffDelaysMs = isMockFetch ? [10, 10] : [250, 600];
    let attempt = 0;
    while (true) {
      ensureQueueNotStopped();
      try {
        return await operation();
      } catch (err) {
        if (
          !isTransientTeachingNetworkError(err) ||
          attempt >= backoffDelaysMs.length
        ) {
          throw err;
        }
        const delayMs = backoffDelaysMs[attempt];
        attempt++;
        await sleepWithStopGuard(delayMs);
      }
    }
  }

  public invalidateCsrfToken(): void {
    const entry = this.getOrInitSessionEntry();
    entry.csrfVersion++;
    entry.csrfToken = null;
    entry.csrfFetched = false;
    entry.csrfCookieVersion = -1;
    entry.csrfPromise = null;
  }

  public invalidateSession(
    expectedSessionVersion?: number,
    expectedCookieVersion?: number
  ): void {
    const sessionKey = this.getSessionKey();
    const entry = this.getOrInitSessionEntry();
    if (
      expectedSessionVersion !== undefined &&
      entry.sessionVersion !== expectedSessionVersion
    ) {
      return;
    }
    if (
      expectedCookieVersion !== undefined &&
      entry.cookieVersion !== expectedCookieVersion
    ) {
      return;
    }
    entry.sessionVersion++;
    entry.csrfVersion++;
    entry.requestSeq = 0;
    entry.cookieVersion = 0;
    entry.lastCookieWriterReqSeq = 0;
    entry.lastCookieServerDateMs = 0;
    entry.cookies.clear();
    entry.cookieHeader = "";
    entry.hadPersistentCookie = false;
    entry.loginPromise = null;
    entry.csrfToken = null;
    entry.csrfFetched = false;
    entry.csrfCookieVersion = -1;
    entry.csrfPromise = null;
    for (const key of Array.from(sharedStudentCache.keys())) {
      if (key.startsWith(`${sessionKey}::`)) {
        sharedStudentCache.delete(key);
      }
    }
    if (shouldUseDiskSessionPersistence()) {
      const { username } = this.resolveAuthCredentials();
      deletePersistedTeachingSessionFile(this.baseOrigin, username);
    }
  }

  public getCookieHeader(): string {
    const entry = this.getOrInitSessionEntry();
    this.hasUsableInMemorySession(entry);
    return entry.cookieHeader;
  }

  public async fetchWithStopAndTimeout<T = Response>(
    url: string,
    init?: RequestInit,
    consumeResponse?: (res: Response) => Promise<T>
  ): Promise<T> {
    ensureQueueNotStopped();
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | null = null;
    let unsubscribe: (() => void) | null = null;

    try {
      const abortPromise = new Promise<never>((_resolve, reject) => {
        const onAbort = () => {
          const reason = controller.signal.reason;
          reject(
            reason instanceof Error
              ? reason
              : new Error(String(reason || "Yêu cầu mạng Teaching đã bị hủy."))
          );
        };
        if (controller.signal.aborted) {
          onAbort();
          return;
        }
        controller.signal.addEventListener("abort", onAbort, { once: true });
      });

      unsubscribe = taskQueue.subscribeStatus((st) => {
        if (st.isStopped || (process as any).__mindxQueueStopped) {
          controller.abort(
            new Error("QUEUE_STOPPED: Tác vụ đã bị dừng khẩn cấp (Stop Bot).")
          );
        }
      });

      if ((process as any).__mindxQueueStopped || taskQueue.getStatus().isStopped) {
        controller.abort(
          new Error("QUEUE_STOPPED: Tác vụ đã bị dừng khẩn cấp (Stop Bot).")
        );
      }

      timer = setTimeout(() => {
        controller.abort(
          new Error(
            `Quá thời gian chờ (${this.requestTimeoutMs}ms) khi kết nối tới Teaching (${url}).`
          )
        );
      }, this.requestTimeoutMs);

      const operationPromise = (async (): Promise<T> => {
        const options = {
          ...init,
          dispatcher: teachingAgent,
          signal: controller.signal,
        };
        const res = await fetch(url, options);
        ensureQueueNotStopped();
        if (consumeResponse) {
          const consumed = await consumeResponse(res);
          ensureQueueNotStopped();
          return consumed;
        }
        return res as unknown as T;
      })();

      return await Promise.race([operationPromise, abortPromise]);
    } finally {
      if (timer) clearTimeout(timer);
      if (unsubscribe) unsubscribe();
    }
  }

  public async ensureLoggedIn(): Promise<void> {
    let entry = this.getOrInitSessionEntry();
    if (this.hasUsableInMemorySession(entry)) return;

    if (entry.loginPromise) {
      await entry.loginPromise;
      entry = this.getOrInitSessionEntry();
      if (this.hasUsableInMemorySession(entry)) return;
      if (entry.loginPromise) {
        await entry.loginPromise;
        return;
      }
    }

    // Attempt cold reload of persisted cookies from disk before logging in
    if (this.tryLoadSessionFromDisk(entry)) {
      return;
    }

    const sessionKey = this.getSessionKey();
    const loginStartVersion = entry.sessionVersion;

    const doLogin = (async () => {
      const { username, password } = this.resolveAuthCredentials();
      if (!username || !password) {
        throw new Error(
          "Chưa cấu hình tài khoản hoặc mật khẩu TEACHING trong file .env.local."
        );
      }

      const loginUrl = `${this.baseOrigin}/login.php`;
      const r1Result = await this.executeReadWithTransientRetry(async () => {
        return await this.fetchWithStopAndTimeout<{
          status: number;
          setCookies: string[];
        }>(
          loginUrl,
          { redirect: "manual" },
          async (res) => {
            // A verification page can return HTTP 200. Stop before submitting credentials.
            await readTeachingText(res);
            if (res.status < 200 || res.status >= 400) {
              throw new Error(
                `HTTP ${res.status} khi truy cập trang đăng nhập Teaching (${loginUrl}).`
              );
            }
            return {
              status: res.status,
              setCookies: extractRawSetCookieHeaders(res),
            };
          }
        );
      });

      const initialJar = new Map<string, TeachingCookieRecord>();
      mergeSetCookieHeadersIntoMap(initialJar, r1Result.setCookies);
      const initialCookie = formatCookieHeader(initialJar);

      const body = new URLSearchParams({
        username,
        password,
        remember: "on",
        redirect: "/hocsinh.php",
      });

      const r2Result = await this.fetchWithStopAndTimeout<{
        status: number;
        location: string | null;
        bodyText: string;
        setCookies: string[];
      }>(
        loginUrl,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            ...(initialCookie ? { Cookie: initialCookie } : {}),
          },
          body: body.toString(),
          redirect: "manual",
        },
        async (res) => {
          const bodyText = await readTeachingText(res);
          if (res.status < 200 || res.status >= 400) {
            throw new Error(
              `HTTP ${res.status} khi xác thực đăng nhập trên hệ thống Teaching (${loginUrl}).`
            );
          }
          const location = res.headers.get("location");
          const setCookies = extractRawSetCookieHeaders(res);
          return {
            status: res.status,
            location,
            bodyText,
            setCookies,
          };
        }
      );

      if (TeachingHttpClient.isRedirectStatus(r2Result.status)) {
        if (
          TeachingHttpClient.isExplicitAuthRedirectLocation(
            r2Result.location,
            this.baseOrigin
          )
        ) {
          throw new Error(
            "[Teaching Auth Error] Sai tài khoản hoặc mật khẩu Teaching (máy chủ chuyển hướng về trang đăng nhập). Vui lòng kiểm tra lại cấu hình tài khoản Teaching."
          );
        }
        const rawLocation = String(r2Result.location || "").trim();
        let hasValidSameOriginRedirect = false;
        if (rawLocation) {
          try {
            const expectedOrigin = new URL(this.baseOrigin).origin;
            const parsedLoc = new URL(rawLocation, expectedOrigin);
            if (parsedLoc.origin !== expectedOrigin) {
              throw new Error(
                `[Teaching Auth Error] Phản hồi đăng nhập Teaching chuyển hướng sang nguồn lạ (${rawLocation}). Vui lòng kiểm tra lại cấu hình tài khoản Teaching.`
              );
            }
            hasValidSameOriginRedirect = true;
          } catch (err) {
            if (
              err instanceof Error &&
              err.message.includes("[Teaching Auth Error]")
            ) {
              throw err;
            }
            throw new Error(
              `[Teaching Auth Error] Phản hồi đăng nhập Teaching có tiêu đề Location không hợp lệ (${rawLocation}). Vui lòng kiểm tra lại cấu hình tài khoản Teaching.`
            );
          }
        }
        const checkNowMs = Date.now();
        const hasNewLoginCookie = r2Result.setCookies.some((raw) => {
          const parsedCookie = parseSetCookieHeader(raw, checkNowMs);
          return Boolean(
            parsedCookie && !parsedCookie.deleteCookie && parsedCookie.value
          );
        });
        if (!hasValidSameOriginRedirect && !hasNewLoginCookie) {
          throw new Error(
            "[Teaching Auth Error] Phản hồi đăng nhập Teaching không xác nhận thành công (HTTP chuyển hướng thiếu Location hợp lệ và không cấp cookie phiên mới). Vui lòng kiểm tra lại cấu hình tài khoản Teaching."
          );
        }
      } else if (r2Result.status >= 200 && r2Result.status < 300) {
        if (TeachingHttpClient.looksLikeLoginHtml(r2Result.bodyText)) {
          throw new Error(
            "[Teaching Auth Error] Sai tài khoản hoặc mật khẩu Teaching (máy chủ trả về trang đăng nhập). Vui lòng kiểm tra lại cấu hình tài khoản Teaching."
          );
        }
        const trimmedBody = r2Result.bodyText.replace(/^\uFEFF/, "").trim();
        let isExplicitJsonLoginSuccess = false;
        if (trimmedBody.startsWith("{")) {
          let parsedBody: unknown = null;
          try {
            parsedBody = JSON.parse(trimmedBody);
          } catch {
            parsedBody = null;
          }
          if (
            parsedBody &&
            typeof parsedBody === "object" &&
            !Array.isArray(parsedBody)
          ) {
            const obj = parsedBody as Record<string, unknown>;
            const hasNonEmptyError =
              typeof obj.error === "string" && obj.error.trim().length > 0;
            if (
              obj.success === false ||
              obj.ok === false ||
              obj.status === "error" ||
              hasNonEmptyError
            ) {
              const detail =
                typeof obj.message === "string" && obj.message.trim()
                  ? obj.message.trim()
                  : hasNonEmptyError
                  ? String(obj.error).trim()
                  : "";
              throw new Error(
                detail
                  ? `[Teaching Auth Error] Đăng nhập Teaching thất bại: ${detail}`
                  : "[Teaching Auth Error] Sai tài khoản hoặc mật khẩu Teaching (máy chủ từ chối đăng nhập). Vui lòng kiểm tra lại cấu hình tài khoản Teaching."
              );
            }
            isExplicitJsonLoginSuccess =
              obj.success === true || obj.ok === true;
          }
        }
        const checkNowMs = Date.now();
        const hasNewLoginCookie = r2Result.setCookies.some((raw) => {
          const parsedCookie = parseSetCookieHeader(raw, checkNowMs);
          return Boolean(
            parsedCookie && !parsedCookie.deleteCookie && parsedCookie.value
          );
        });
        if (!hasNewLoginCookie && !isExplicitJsonLoginSuccess) {
          throw new Error(
            "[Teaching Auth Error] Phản hồi đăng nhập Teaching không xác nhận thành công (HTTP 200 không cấp cookie phiên mới và không có xác nhận success=true). Vui lòng kiểm tra lại cấu hình tài khoản Teaching."
          );
        }
      } else {
        throw new Error(
          `[Teaching Auth Error] Phản hồi đăng nhập Teaching không hợp lệ (HTTP ${r2Result.status}).`
        );
      }

      const nowMs = Date.now();
      const finalJar = new Map<string, TeachingCookieRecord>();
      mergeSetCookieHeadersIntoMap(
        finalJar,
        [...r1Result.setCookies, ...r2Result.setCookies],
        nowMs
      );
      for (const [name, rec] of finalJar.entries()) {
        if (!rec.value || (rec.expiresAtMs !== null && rec.expiresAtMs <= nowMs)) {
          finalJar.delete(name);
        }
      }

      const combined = formatCookieHeader(finalJar);
      if (!combined) {
        throw new Error(
          "Không nhận được phiên đăng nhập (Cookie) từ hệ thống Teaching."
        );
      }

      const latestEntry = sharedSessions.get(sessionKey);
      if (latestEntry === entry && entry.sessionVersion === loginStartVersion) {
        entry.cookies = finalJar;
        entry.hadPersistentCookie = Array.from(finalJar.values()).some(
          (c) => c.expiresAtMs !== null
        );
        entry.cookieHeader = combined;
        entry.sessionVersion++;
        entry.csrfVersion++;
        entry.requestSeq = 0;
        entry.cookieVersion = 0;
        entry.lastCookieWriterReqSeq = 0;
        entry.lastCookieServerDateMs = 0;
        entry.csrfToken = null;
        entry.csrfFetched = false;
        entry.csrfCookieVersion = -1;
        entry.csrfPromise = null;
        if (shouldUseDiskSessionPersistence()) {
          writePersistedTeachingSessionFile(this.baseOrigin, username, finalJar, nowMs);
        }
      }
    })();

    entry.loginPromise = doLogin;
    try {
      await doLogin;
    } finally {
      if (entry.loginPromise === doLogin) {
        entry.loginPromise = null;
      }
    }
  }

  private static isRedirectStatus(status: number): boolean {
    return (
      status === 301 ||
      status === 302 ||
      status === 303 ||
      status === 307 ||
      status === 308
    );
  }

  private static isLoginRedirectLocation(
    location: string | null,
    expectedBaseOrigin?: string
  ): boolean {
    const raw = String(location || "").trim();
    if (!raw) return false;
    try {
      const expectedOrigin = new URL(
        expectedBaseOrigin || "https://teachingmindx.top"
      ).origin;
      const parsed = new URL(raw, expectedOrigin);
      if (parsed.origin !== expectedOrigin) {
        return false;
      }
      return /(?:^|\/)login\.php\/?$/i.test(parsed.pathname);
    } catch {
      return false;
    }
  }

  private static isExplicitAuthRedirectLocation(
    location: string | null,
    expectedBaseOrigin?: string
  ): boolean {
    const raw = String(location || "").trim();
    if (!raw) return false;
    if (TeachingHttpClient.isLoginRedirectLocation(raw, expectedBaseOrigin)) {
      return true;
    }
    try {
      const expectedOrigin = new URL(
        expectedBaseOrigin || "https://teachingmindx.top"
      ).origin;
      const parsed = new URL(raw, expectedOrigin);
      if (parsed.origin !== expectedOrigin) {
        return false;
      }
      return (
        /(?:^|\/)(?:login|signin|sign-in)(?:\.php)?\/?$/i.test(
          parsed.pathname
        ) ||
        /(?:^|\/)auth\/(?:login|signin|sign-in)(?:\.php)?\/?$/i.test(
          parsed.pathname
        )
      );
    } catch {
      return false;
    }
  }

  private static isSessionExpiredResponse(
    res: Response,
    strictWrite: boolean = false,
    expectedBaseOrigin?: string
  ): boolean {
    if (res.status === 401) return true;
    if (TeachingHttpClient.isRedirectStatus(res.status)) {
      const loc = res.headers.get("location");
      if (!loc || !loc.trim()) {
        return !strictWrite;
      }
      return TeachingHttpClient.isExplicitAuthRedirectLocation(
        loc,
        expectedBaseOrigin
      );
    }
    return false;
  }

  public async getJson<T>(
    query: string,
    errorContext: string = "đọc dữ liệu từ Teaching"
  ): Promise<T> {
    await this.ensureLoggedIn();
    const url = `${this.baseOrigin}/hocsinh.php${
      query.startsWith("?") ? query : `?${query}`
    }`;

    const attemptGetJson = async (): Promise<
      | { expired: true; sessionVerBefore: number; cookieVerBefore: number }
      | { expired: false; data: T }
    > => {
      return await this.executeReadWithTransientRetry(async () => {
        const cookieCtx = this.beginRequestCookieContext();
        const sessionVerBefore = cookieCtx.expectedSessionVersion;
        const cookieVerBefore = cookieCtx.cookieVerBefore;
        return await this.fetchWithStopAndTimeout<
          | { expired: true; sessionVerBefore: number; cookieVerBefore: number }
          | { expired: false; data: T }
        >(
          url,
          {
            method: "GET",
            headers: {
              Cookie: this.getCookieHeader(),
              Accept: "application/json, text/plain, */*",
            },
            redirect: "manual",
          },
          async (res) => {
            const rawText = await readTeachingText(res);
            if (
              TeachingHttpClient.isSessionExpiredResponse(
                res,
                false,
                this.baseOrigin
              )
            ) {
              return { expired: true, sessionVerBefore, cookieVerBefore };
            }
            if (res.status === 403) {
              throw new Error(`HTTP 403 khi ${errorContext} (${query}).`);
            }
            if (!res.ok) {
              throw new Error(`HTTP ${res.status} khi ${errorContext} (${query}).`);
            }
            if (typeof res.text === "function") {
              if (TeachingHttpClient.looksLikeLoginHtml(rawText)) {
                return { expired: true, sessionVerBefore, cookieVerBefore };
              }
              this.captureResponseCookies(res, cookieCtx);
              try {
                return { expired: false, data: JSON.parse(rawText) as T };
              } catch {
                throw new Error(
                  `[Teaching Protocol Error] Phản hồi từ Teaching khi ${errorContext} (${query}) không phải JSON hợp lệ.`
                );
              }
            }
            this.captureResponseCookies(res, cookieCtx);
            return { expired: false, data: (await res.json()) as T };
          }
        );
      });
    };

    const firstAttempt = await attemptGetJson();
    if (!firstAttempt.expired) {
      return firstAttempt.data;
    }

    // Anti-stale-session: only invalidate if nobody else already rotated the session or cookies
    this.invalidateSession(
      firstAttempt.sessionVerBefore,
      firstAttempt.cookieVerBefore
    );
    await this.ensureLoggedIn();

    const retryAttempt = await attemptGetJson();
    if (retryAttempt.expired) {
      throw new Error(
        `[Teaching Auth Error] Phiên đăng nhập Teaching không hợp lệ hoặc đã hết hạn khi ${errorContext} (${query}).`
      );
    }
    return retryAttempt.data;
  }

  private static looksLikeLoginHtml(html: string): boolean {
    const lower = String(html || "").toLowerCase();
    const hasPasswordField =
      lower.includes('name="password"') || lower.includes("name='password'");
    const hasUsernameField =
      lower.includes('name="username"') || lower.includes("name='username'");
    if (!hasPasswordField || !hasUsernameField) return false;
    return (
      lower.includes("login.php") ||
      lower.includes("đăng nhập") ||
      lower.includes("dang nhap") ||
      lower.includes("sign in") ||
      /<form\b[^>]*action\s*=\s*["'][^"']*login/i.test(lower)
    );
  }

  public async getHtmlPage(
    relativePathWithQuery: string,
    errorContext: string = "đọc trang Teaching"
  ): Promise<string> {
    await this.ensureLoggedIn();
    const normalizedPath = relativePathWithQuery.startsWith("/")
      ? relativePathWithQuery
      : `/${relativePathWithQuery}`;
    const url = `${this.baseOrigin}${normalizedPath}`;

    const attemptFetch = async (): Promise<
      | { redirected: true; sessionVerBefore: number; cookieVerBefore: number }
      | { redirected: false; html: string }
    > => {
      return await this.executeReadWithTransientRetry(async () => {
        const cookieCtx = this.beginRequestCookieContext();
        const sessionVerBefore = cookieCtx.expectedSessionVersion;
        const cookieVerBefore = cookieCtx.cookieVerBefore;
        return await this.fetchWithStopAndTimeout(
          url,
          {
            method: "GET",
            headers: {
              Cookie: this.getCookieHeader(),
              Accept:
                "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
            },
            redirect: "manual",
          },
          async (res) => {
            const html = await readTeachingText(res);
            if (
              TeachingHttpClient.isSessionExpiredResponse(
                res,
                false,
                this.baseOrigin
              )
            ) {
              return { redirected: true, sessionVerBefore, cookieVerBefore };
            }
            if (!res.ok) {
              throw new Error(
                `HTTP ${res.status} khi ${errorContext} (${normalizedPath}).`
              );
            }
            if (TeachingHttpClient.looksLikeLoginHtml(html)) {
              return { redirected: true, sessionVerBefore, cookieVerBefore };
            }
            this.captureResponseCookies(res, cookieCtx);
            return { redirected: false, html };
          }
        );
      });
    };

    const first = await attemptFetch();
    if (!first.redirected) {
      return first.html;
    }

    this.invalidateSession(first.sessionVerBefore, first.cookieVerBefore);
    await this.ensureLoggedIn();
    const retry = await attemptFetch();
    if (retry.redirected) {
      throw new Error(
        `[Teaching Auth Error] Phiên đăng nhập Teaching không hợp lệ hoặc bị chuyển hướng login khi ${errorContext}.`
      );
    }
    return retry.html;
  }

  public async ensureCsrfToken(forceRefresh: boolean = false): Promise<string | null> {
    await this.ensureLoggedIn();
    const entry = this.getOrInitSessionEntry();
    if (!forceRefresh && entry.csrfFetched) {
      return entry.csrfToken;
    }
    if (!forceRefresh && entry.csrfPromise) {
      return await entry.csrfPromise;
    }
    if (forceRefresh) {
      entry.csrfVersion++;
      entry.csrfToken = null;
      entry.csrfFetched = false;
      entry.csrfCookieVersion = -1;
      entry.csrfPromise = null;
    }

    let expectedSessionVer = entry.sessionVersion;
    let expectedCsrfVer = entry.csrfVersion;
    const url = `${this.baseOrigin}/hocsinh.php`;

    const fetchCsrfPage = async (): Promise<
      | { redirected: true; sessionVerBefore: number; cookieVerBefore: number }
      | { redirected: false; token: string | null }
    > => {
      return await this.executeReadWithTransientRetry(async () => {
        const cookieCtx = this.beginRequestCookieContext();
        const sessionVerBefore = cookieCtx.expectedSessionVersion;
        const cookieVerBefore = cookieCtx.cookieVerBefore;
        return await this.fetchWithStopAndTimeout(
          url,
          {
            method: "GET",
            headers: {
              Cookie: this.getCookieHeader(),
              Accept:
                "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
            },
            redirect: "manual",
          },
          async (res) => {
            const html = await readTeachingText(res);
            if (
              TeachingHttpClient.isSessionExpiredResponse(
                res,
                false,
                this.baseOrigin
              )
            ) {
              return { redirected: true, sessionVerBefore, cookieVerBefore };
            }
            if (!res.ok) {
              throw new Error(
                `HTTP ${res.status} khi lấy mã xác thực bảo mật (CSRF) từ Teaching (/hocsinh.php).`
              );
            }
            if (TeachingHttpClient.looksLikeLoginHtml(html)) {
              return { redirected: true, sessionVerBefore, cookieVerBefore };
            }
            this.captureResponseCookies(res, cookieCtx);
            return {
              redirected: false,
              token: extractTeachingCsrfTokenFromHtml(html),
            };
          }
        );
      });
    };

    const commitIfCurrent = (
      targetEntry: SharedSessionEntry,
      sessionVer: number,
      csrfVer: number,
      token: string | null
    ): string | null => {
      const latest = this.getOrInitSessionEntry();
      if (
        latest === targetEntry &&
        latest.sessionVersion === sessionVer &&
        latest.csrfVersion === csrfVer
      ) {
        latest.csrfToken = token;
        latest.csrfFetched = true;
        latest.csrfCookieVersion = latest.cookieVersion;
        return token;
      }
      return latest.csrfFetched ? latest.csrfToken : token;
    };

    const doFetch = (async (): Promise<string | null> => {
      const first = await fetchCsrfPage();
      if (!first.redirected) {
        return commitIfCurrent(entry, expectedSessionVer, expectedCsrfVer, first.token);
      }

      this.invalidateSession(first.sessionVerBefore, first.cookieVerBefore);
      await this.ensureLoggedIn();
      const refreshedEntry = this.getOrInitSessionEntry();
      if (
        refreshedEntry === entry &&
        refreshedEntry.sessionVersion !== expectedSessionVer &&
        refreshedEntry.csrfFetched
      ) {
        return refreshedEntry.csrfToken;
      }
      expectedSessionVer = refreshedEntry.sessionVersion;
      expectedCsrfVer = refreshedEntry.csrfVersion;

      const retry = await fetchCsrfPage();
      if (retry.redirected) {
        throw new Error(
          "[Teaching Auth Error] Phiên đăng nhập Teaching không hợp lệ khi lấy mã xác thực bảo mật (/hocsinh.php)."
        );
      }
      return commitIfCurrent(refreshedEntry, expectedSessionVer, expectedCsrfVer, retry.token);
    })();

    entry.csrfPromise = doFetch;
    try {
      return await doFetch;
    } finally {
      if (entry.csrfPromise === doFetch) {
        entry.csrfPromise = null;
      }
    }
  }

  public async postForm<T>(
    formParams: URLSearchParams,
    errorContext: string = "gửi dữ liệu lên Teaching"
  ): Promise<T> {
    await this.ensureLoggedIn();
    const url = `${this.baseOrigin}/hocsinh.php`;

    type PostAttemptResult =
      | {
          retryReason: "auth";
          sessionVerBefore: number;
          cookieVerBefore: number;
          csrfVerBefore: number;
        }
      | {
          retryReason: "csrf_403";
          sessionVerBefore: number;
          cookieVerBefore: number;
          csrfVerBefore: number;
        }
      | {
          retryReason: "csrf_payload";
          data: T;
          sessionVerBefore: number;
          cookieVerBefore: number;
          csrfVerBefore: number;
        }
      | { retryReason: null; data: T };

    // CRITICAL WRITE SAFETY: NEVER auto-retry postForm on transient network errors, socket resets,
    // timeouts, or 5xx. Only retry once on definite pre-execution auth expiry or CSRF rejection.
    const sendPostOnce = async (
      csrfToken: string | null
    ): Promise<PostAttemptResult> => {
      const cookieCtx = this.beginRequestCookieContext();
      const sessionVerBefore = cookieCtx.expectedSessionVersion;
      const cookieVerBefore = cookieCtx.cookieVerBefore;
      const csrfVerBefore = this.getOrInitSessionEntry().csrfVersion;
      const bodyParams = new URLSearchParams(formParams);
      const headers: Record<string, string> = {
        "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
        Cookie: this.getCookieHeader(),
        Accept: "application/json, text/plain, */*",
      };
      if (csrfToken) {
        headers["X-CSRF-TOKEN"] = csrfToken;
        bodyParams.set("csrf_token", csrfToken);
      }

      return await this.fetchWithStopAndTimeout<PostAttemptResult>(
        url,
        {
          method: "POST",
          headers,
          body: bodyParams.toString(),
          redirect: "manual",
        },
        async (res) => {
          const rawText = await readTeachingText(res);
          if (
            TeachingHttpClient.isSessionExpiredResponse(
              res,
              true,
              this.baseOrigin
            )
          ) {
            return {
              retryReason: "auth",
              sessionVerBefore,
              cookieVerBefore,
              csrfVerBefore,
            };
          }
          if (TeachingHttpClient.isRedirectStatus(res.status)) {
            const loc = (res.headers.get("location") || "").trim();
            throw new Error(
              loc
                ? `[Teaching Protocol Error] Phản hồi chuyển hướng không xác định (HTTP ${res.status} -> ${loc}) khi ${errorContext}; dừng để tránh ghi trùng dữ liệu.`
                : `[Teaching Protocol Error] Phản hồi chuyển hướng thiếu Location (HTTP ${res.status}) khi ${errorContext}; dừng để tránh ghi trùng dữ liệu.`
            );
          }
          if (res.status === 403) {
            if (TeachingHttpClient.looksLikeLoginHtml(rawText)) {
              return {
                retryReason: "auth",
                sessionVerBefore,
                cookieVerBefore,
                csrfVerBefore,
              };
            }
            const trimmed403 = rawText.replace(/^\uFEFF/, "").trim();
            if (trimmed403.startsWith("{")) {
              let parsed403: unknown = null;
              try {
                parsed403 = JSON.parse(trimmed403);
              } catch {
                parsed403 = null;
              }
              if (
                parsed403 &&
                typeof parsed403 === "object" &&
                !Array.isArray(parsed403)
              ) {
                if (looksLikeCsrfRejectionPayload(parsed403, true)) {
                  return {
                    retryReason: "csrf_403",
                    sessionVerBefore,
                    cookieVerBefore,
                    csrfVerBefore,
                  };
                }
                // Non-CSRF HTTP 403 JSON permission denial -> NEVER wipe session cookie or retry
                const errObj = parsed403 as Record<string, unknown>;
                const detail =
                  typeof errObj.message === "string" && errObj.message.trim()
                    ? errObj.message.trim()
                    : typeof errObj.error === "string" && errObj.error.trim()
                    ? errObj.error.trim()
                    : "";
                throw new Error(
                  detail
                    ? `HTTP 403 khi ${errorContext}: ${detail}`
                    : `HTTP 403 khi ${errorContext}.`
                );
              }
            }
            if (looksLikeCsrfRejectionText(trimmed403)) {
              return {
                retryReason: "csrf_403",
                sessionVerBefore,
                cookieVerBefore,
                csrfVerBefore,
              };
            }
            // Generic/WAF/Nginx HTML or plain-text HTTP 403 (e.g. "Forbidden") -> NEVER retry or wipe session cookie
            throw new Error(`HTTP 403 khi ${errorContext}.`);
          }
          if (!res.ok) {
            throw new Error(`HTTP ${res.status} khi ${errorContext}.`);
          }
          if (TeachingHttpClient.looksLikeLoginHtml(rawText)) {
            return {
              retryReason: "auth",
              sessionVerBefore,
              cookieVerBefore,
              csrfVerBefore,
            };
          }
          let data: T;
          try {
            data = JSON.parse(rawText.replace(/^\uFEFF/, "")) as T;
          } catch {
            throw new Error(
              `[Teaching Protocol Error] Phản hồi từ Teaching khi ${errorContext} không phải JSON hợp lệ.`
            );
          }
          if (looksLikeCsrfRejectionPayload(data)) {
            return {
              retryReason: "csrf_payload",
              data,
              sessionVerBefore,
              cookieVerBefore,
              csrfVerBefore,
            };
          }
          this.captureResponseCookies(res, cookieCtx);
          return { retryReason: null, data };
        }
      );
    };

    let initialToken = await this.ensureCsrfToken(false);
    if (!this.getOrInitSessionEntry().csrfFetched) {
      initialToken = await this.ensureCsrfToken(false);
    }
    const firstAttempt = await sendPostOnce(initialToken);
    if (firstAttempt.retryReason === null) {
      return firstAttempt.data;
    }

    // Single retry after refreshing session and CSRF token (avoid wiping an already-rotated session or cookie)
    const curEntry = this.getOrInitSessionEntry();
    const alreadyRotated =
      curEntry.sessionVersion !== firstAttempt.sessionVerBefore ||
      curEntry.cookieVersion !== firstAttempt.cookieVerBefore;
    if (!alreadyRotated) {
      this.invalidateSession(
        firstAttempt.sessionVerBefore,
        firstAttempt.cookieVerBefore
      );
    }
    await this.ensureLoggedIn();
    const postLoginEntry = this.getOrInitSessionEntry();
    const csrfUpdatedAfterRotation =
      postLoginEntry.csrfVersion !== firstAttempt.csrfVerBefore &&
      postLoginEntry.csrfFetched &&
      postLoginEntry.csrfCookieVersion === postLoginEntry.cookieVersion;
    const shouldForceRefreshCsrf =
      firstAttempt.retryReason !== "auth" ||
      !alreadyRotated ||
      !csrfUpdatedAfterRotation;
    const refreshedToken = await this.ensureCsrfToken(shouldForceRefreshCsrf);
    const retryAttempt = await sendPostOnce(refreshedToken);

    if (retryAttempt.retryReason === "auth") {
      throw new Error(
        `[Teaching Auth Error] Phiên đăng nhập Teaching đã hết hạn khi ${errorContext}.`
      );
    }
    if (retryAttempt.retryReason === "csrf_403") {
      throw new Error(
        `HTTP 403 khi ${errorContext} (mã xác thực bảo mật Teaching bị từ chối sau khi làm mới).`
      );
    }
    return retryAttempt.data;
  }

  private formatStudentsPayload<T>(
    rawPayload: unknown,
    classCode: string,
    strictArrayProtocol?: boolean
  ): T[] {
    const cloned = cloneJsonPayload(rawPayload);
    if (strictArrayProtocol) {
      return requireTeachingArrayPayload<T>(cloned, "get_students_of_class");
    }
    if (!Array.isArray(cloned)) {
      return [];
    }
    return cloned
      .map((s: any) => ({
        id: Number(s?.id),
        student_name: String(s?.student_name || "").trim(),
        class_code: String(s?.class_code || classCode).trim(),
        status: String(s?.status || "đang học").trim(),
      }))
      .filter(
        (s) =>
          Number.isInteger(s.id) && s.id > 0 && s.student_name.length > 0
      ) as unknown as T[];
  }

  public async getStudentsOfClass<T = SharedRemoteTeachingStudent>(
    classCode: string,
    options?: {
      useCache?: boolean;
      ttlMs?: number;
      strictArrayProtocol?: boolean;
      sanitizeForProject?: boolean;
      errorContext?: string;
    }
  ): Promise<T[]> {
    const normCode = String(classCode || "").trim().toUpperCase();
    const { username } = this.resolveAuthCredentials();
    const cacheKey = `${this.getSessionKey()}::${normCode}`;
    const ttlMs = options?.ttlMs ?? 15000;
    const useCache = options?.useCache !== false;
    const currentFetch = globalThis.fetch;

    if (useCache) {
      const hit = sharedStudentCache.get(cacheKey);
      if (
        hit &&
        hit.fetchRef === currentFetch &&
        hit.username === username &&
        Date.now() - hit.cachedAt <= ttlMs
      ) {
        return this.formatStudentsPayload<T>(
          hit.rawPayload,
          classCode,
          options?.strictArrayProtocol
        );
      }
    }

    const data = await this.getJson<unknown>(
      `?get_students_of_class=1&class_code=${encodeURIComponent(classCode)}`,
      options?.errorContext || "đọc dữ liệu học sinh từ Teaching"
    );

    const isCacheableArrayPayload =
      Array.isArray(data) ||
      Boolean(
        data &&
          typeof data === "object" &&
          (data as Record<string, unknown>).success === true &&
          Array.isArray((data as Record<string, unknown>).data)
      );

    if (isCacheableArrayPayload) {
      sharedStudentCache.set(cacheKey, {
        rawPayload: cloneJsonPayload(data),
        cachedAt: Date.now(),
        fetchRef: currentFetch,
        username,
      });
    }

    return this.formatStudentsPayload<T>(
      data,
      classCode,
      options?.strictArrayProtocol
    );
  }
}
