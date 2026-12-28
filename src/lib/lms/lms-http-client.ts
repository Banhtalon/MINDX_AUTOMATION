import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import net from "node:net";
import dnsCallback from "node:dns";
import dnsPromises from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import zlib from "node:zlib";
import {
  config,
  getDynamicAdminConfig,
  getDynamicLmsApiReadEnvValue,
} from "../config";
import { isQueueStoppedError, taskQueue } from "../queue/task-queue";
export { isQueueStoppedError };
import { assertPathAllowed } from "../security/path-allowlist";
import { redactSecrets, sanitizeErrorMessage } from "../security/secret-redactor";
import { ensureQueueNotStopped } from "../teaching/teaching-http-client";
import {
  authService,
  matchesExpectedLmsIdentity,
  resolveLmsCredentialsForRole,
  type LmsAuthRole,
} from "../playwright/auth";
import { BrowserManager } from "../playwright/browser-manager";
import {
  LMS_CLASS_FIELD_BY_ID_MINIMAL_QUERY,
  LMS_CLASS_FIELD_BY_ID_QUERY,
  LMS_FIND_ALL_STUDENT_WORKS_MINIMAL_QUERY,
  LMS_FIND_ALL_STUDENT_WORKS_QUERY,
  LMS_FIND_STUDENT_LETTERS_BY_CLASS_QUERY,
  LMS_FIND_STUDENT_SUBMISSION_BY_CLASS_LEGACY_QUERY,
  LMS_FIND_STUDENT_SUBMISSION_BY_CLASS_QUERY,
  LMS_FIND_TEACHER_SCHEDULE_QUERY,
  LMS_GET_CLASS_BY_ID_MINIMAL_QUERY,
  LMS_GET_CLASS_BY_ID_QUERY,
  LMS_GET_CLASS_BY_ID_SAFE_QUERY,
  LMS_GET_CLASSES_MINIMAL_QUERY,
  LMS_GET_CLASSES_QUERY,
  LMS_MISS_ATTEND_CLASSES_QUERY,
  LMS_MISS_ATTEND_MINIMAL_QUERY,
  LMS_TEACHER_BY_USER_ID_QUERY,
} from "./lms-graphql-queries";
import { normalizeLmsBaseOrigin } from "./lms-class-url";

export const DEFAULT_MINDX_LMS_API_URL = "https://lms-api.mindx.edu.vn/";
export const DEFAULT_MINDX_BASE_API_URL = "https://base-api.mindx.edu.vn/graphql";
export const DEFAULT_FIREBASE_IDENTITY_BASE_URL = "https://identitytoolkit.googleapis.com/v1";
export const DEFAULT_MINDX_LMS_IP = "103.109.43.92";
export const DEFAULT_MINDX_RESOURCES_IP = "45.117.83.246";
export const MINDX_AUTH_NAMESERVERS = ["115.84.177.33", "115.84.182.199"];
const DNS_CACHE_TTL_MS = 5 * 60 * 1000;
const TOKEN_EXPIRY_SAFETY_MARGIN_MS = 5 * 60 * 1000;
const DEFAULT_HTTP_TIMEOUT_MS = 25000;
const DEFAULT_RESOURCE_MAX_BYTES = 25 * 1024 * 1024;
const DEFAULT_BATCH_PACE_MS = 300;
const KEEP_ALIVE_IDLE_TTL_MS = 20_000;
export const LMS_STUDENT_WORKS_HARD_CAP = 20;

export const MINDX_LOGIN_WITH_USERNAME_MUTATION = `
  mutation loginWithUsername($username: String!, $password: String!) {
    users {
      loginWithUsername(loginWithUsernameInput: { username: $username, password: $password }) {
        customToken
      }
    }
  }
`;

export interface FindAllStudentWorksOptions {
  timeoutMs?: number;
  noPlaywrightBootstrap?: boolean;
  classSessionId?: string;
  studentId?: string;
  classSessionIds?: string[];
  sessionIdToNumber?: Record<string, number>;
  studentIds?: string[];
  sessionScopeIncomplete?: boolean;
  expectedMinStudentCount?: number;
  strictSingleSlotCapCheck?: boolean;
}

function dedupeNonEmptyStrings(values?: string[]): string[] {
  if (!Array.isArray(values) || values.length === 0) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of values) {
    const clean = String(raw || "").trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

function mergeDedupeStudentWorks(lists: any[][]): any[] {
  const merged: any[] = [];
  const seenIds = new Set<string>();
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const w of list) {
      if (!w || typeof w !== "object") continue;
      const idKey = String(w.id ?? w._id ?? "").trim();
      if (idKey) {
        if (seenIds.has(idKey)) continue;
        seenIds.add(idKey);
      }
      merged.push(w);
    }
  }
  return merged;
}

export const NATIVE_GLOBAL_FETCH: typeof globalThis.fetch | undefined =
  typeof globalThis.fetch === "function" ? globalThis.fetch : undefined;

export interface CachedLmsFirebaseToken {
  role: LmsAuthRole;
  username: string;
  email: string;
  userId: string;
  firebaseApiKey: string;
  idToken: string;
  refreshToken: string;
  expiresAtMs: number;
  updatedAt: string;
}

export interface LmsHttpTransportResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
}

export type LmsHttpTransportFn = (params: {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: string | Buffer;
  timeoutMs: number;
  signal?: AbortSignal;
  useKeepAlive?: boolean;
}) => Promise<LmsHttpTransportResponse>;

export type LmsBootstrapFn = (role: LmsAuthRole) => Promise<CachedLmsFirebaseToken>;

export type LmsResponseErrorClass =
  | "NONE"
  | "TOKEN_EXPIRED_OR_INVALID"
  | "PERMISSION_FORBIDDEN"
  | "TRANSIENT_NETWORK"
  | "OTHER";

export interface TeacherProfileByTokenResult {
  id: string;
  username: string;
  fullName: string;
  email?: string;
}

export interface TeacherScheduleSlotMapResult {
  teacherId: string;
  username: string;
  fullName: string;
  slotIdsByClassCode: Map<string, Set<string>>;
  upcomingSlotIdsByClassCode: Map<string, Set<string>>;
}

export interface LmsTeacherDirectoryEntry {
  id: string;
  fullName: string;
  username: string;
  workEmail: string;
  isActive: boolean;
}

export interface LmsTeachersDirectoryResult {
  teachers: LmsTeacherDirectoryEntry[];
  directoryComplete: boolean;
  pagesFetched: number;
  totalReported?: number;
  error?: string;
}

const LMS_WORK_EMAIL_REGEX = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;

function sanitizeValidatedWorkEmail(raw: unknown): string {
  const clean = String(raw || "").trim().toLowerCase();
  if (!clean || clean.length > 254 || /[\r\n\s]/.test(clean)) return "";
  return LMS_WORK_EMAIL_REGEX.test(clean) ? clean : "";
}

const LMS_TEACHERS_DIRECTORY_QUERY_WITH_PAGINATION = `
  query LmsTeachersDirectory($centres: [String], $pageIndex: Int) {
    teachers(payload: { centres_in: $centres, pageIndex: $pageIndex, itemsPerPage: 100 }) {
      data {
        id
        fullName
        username
        email
        isActive
      }
      pagination {
        total
      }
    }
  }
`;

const LMS_TEACHERS_DIRECTORY_QUERY_NO_PAGINATION = `
  query LmsTeachersDirectory($centres: [String], $pageIndex: Int) {
    teachers(payload: { centres_in: $centres, pageIndex: $pageIndex, itemsPerPage: 100 }) {
      data {
        id
        fullName
        username
        email
        isActive
      }
    }
  }
`;

const TEACHER_PROFILE_CACHE_TTL_MS = 10 * 60 * 1000;
const TEACHER_SCHEDULE_CACHE_TTL_MS = 2 * 60 * 1000;

const globalForLmsHttp = globalThis as unknown as {
  __mindxLmsDnsCache?: { lmsIp: string; resourcesIp: string; resolvedAtMs: number };
  __mindxLmsDnsInFlight?: Promise<{ lmsIp: string; resourcesIp: string }> | null;
  __mindxLmsHttpTransportForTest?: LmsHttpTransportFn | null;
  __mindxLmsBootstrapForTest?: LmsBootstrapFn | null;
  __mindxLmsDirectAuthForTest?: boolean | null;
  __mindxLmsPublicFirebaseApiKey?: string | null;
  __mindxLmsPublicFirebaseApiKeyInFlight?: Promise<string> | null;
  __mindxLmsAuthInFlightByRole?: Map<LmsAuthRole, Promise<CachedLmsFirebaseToken>>;
  __mindxLmsRefreshInFlightByRole?: Map<LmsAuthRole, Promise<CachedLmsFirebaseToken>>;
  __mindxLmsBootstrapInFlightByRole?: Map<LmsAuthRole, Promise<CachedLmsFirebaseToken>>;
  __mindxLmsTokenEpochByRole?: Map<LmsAuthRole, number>;
  __mindxLmsKeepAliveHttpsAgent?: https.Agent | null;
  __mindxLmsKeepAliveHttpAgent?: http.Agent | null;
  __mindxLmsKeepAliveIdleTimers?: Map<
    net.Socket,
    { timer: ReturnType<typeof setTimeout>; onClose: () => void }
  >;
  __mindxLmsTeacherProfileCache?: Map<
    string,
    {
      profile: TeacherProfileByTokenResult;
      cachedAtMs: number;
      transportRef: LmsHttpTransportFn | null;
    }
  >;
  __mindxLmsTeacherScheduleCache?: Map<
    string,
    {
      data: TeacherScheduleSlotMapResult;
      cachedAtMs: number;
      transportRef: LmsHttpTransportFn | null;
    }
  >;
};

export const LMS_TOKEN_BOOTSTRAP_REQUIRED_PREFIX = "[Token Bootstrap Required]";

export function isLmsTokenBootstrapRequiredError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? "");
  return msg.includes(LMS_TOKEN_BOOTSTRAP_REQUIRED_PREFIX);
}

/**
 * Returns true when an error represents an explicit LMS login / SSO / credential / role-mismatch
 * failure where falling back to Playwright would only repeat the exact same failing login loop.
 * Strictly returns false for `QUEUE_STOPPED`, `[Token Bootstrap Required]`, transient network errors,
 * or non-auth API/schema errors.
 */
export function isLmsAuthFailureError(err: unknown): boolean {
  if (!err || isQueueStoppedError(err) || isLmsTokenBootstrapRequiredError(err)) {
    return false;
  }
  const msg = err instanceof Error ? err.message : String(err ?? "");
  if (!msg.trim()) return false;
  return (
    /\[Auth Error\]|\[Auth Role Mismatch\]|\[Auth Restore Error\]/i.test(msg) ||
    /\b(?:USER_DISABLED|MFA_REQUIRED|CAPTCHA_REQUIRED|wrongLoginCredentials|INVALID_LOGIN_CREDENTIALS|INVALID_PASSWORD|EMAIL_NOT_FOUND|TOO_MANY_ATTEMPTS_TRY_LATER)\b/i.test(
      msg
    ) ||
    /Chưa cấu hình tài khoản|Sai tài khoản hoặc mật khẩu|Không thể xác thực LMS|Lỗi đăng nhập LMS|Đã gửi form đăng nhập\s+(?:LMS|TEACHING)\s+nhưng chưa phát hiện phiên thành công|yêu cầu xác thực 2 lớp/i.test(
      msg
    )
  );
}

/**
 * Returns true ONLY when an error represents a transient network / HTTP 429 / 5xx
 * failure during LMS authentication (Direct Auth) or Firebase token refresh (`securetoken`),
 * so outer callers abort cleanly with 0 Playwright fallback.
 * Strictly returns false for `QUEUE_STOPPED`, `[Token Bootstrap Required]`, and normal
 * GraphQL data-query / protocol / schema errors after authentication succeeded.
 */
export function isLmsTransientAuthError(err: unknown): boolean {
  if (
    !err ||
    typeof err !== "object" ||
    isQueueStoppedError(err) ||
    isLmsTokenBootstrapRequiredError(err)
  ) {
    return false;
  }
  const anyErr = err as any;
  return (
    anyErr.isTransientDirectAuthError === true ||
    anyErr.isTransientRefreshError === true
  );
}

function markAsTransientAuthError(
  err: unknown,
  flag: "isTransientDirectAuthError" | "isTransientRefreshError"
): unknown {
  if (err && typeof err === "object") {
    try {
      (err as any)[flag] = true;
      return err;
    } catch {
      const wrapped: any = new Error(err instanceof Error ? err.message : String(err));
      if (typeof (err as any)?.code === "string") wrapped.code = (err as any).code;
      if (typeof (err as any)?.httpStatus === "number") wrapped.httpStatus = (err as any).httpStatus;
      wrapped[flag] = true;
      return wrapped;
    }
  }
  const wrapped: any = new Error(String(err || "Transient auth error"));
  wrapped[flag] = true;
  return wrapped;
}

const TRANSIENT_LMS_NET_ERROR_CODES = new Set([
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

export function isTransientLmsNetworkError(err: unknown): boolean {
  if (!err || isQueueStoppedError(err)) return false;
  const anyErr = err as any;
  const codes = [
    String(anyErr?.code || "").trim().toUpperCase(),
    String(anyErr?.cause?.code || "").trim().toUpperCase(),
  ].filter(Boolean);
  if (codes.some((c) => TRANSIENT_LMS_NET_ERROR_CODES.has(c))) {
    return true;
  }
  const msg = err instanceof Error ? err.message : String(err);
  return /\b(ECONNRESET|ETIMEDOUT|EPIPE|ECONNREFUSED|EAI_AGAIN|ENOTFOUND|EHOSTUNREACH|ENETUNREACH)\b|socket hang up|TLS socket disconnected|Client network socket disconnected|Quá thời gian chờ/i.test(
    msg
  );
}

export function isGraphqlMutationQuery(query: string): boolean {
  const src = String(query || "");
  const len = src.length;
  let i = 0;
  let braceDepth = 0;
  let parenDepth = 0;
  let prevTopBoundary = true;

  while (i < len) {
    const ch = src[i];
    // Skip GraphQL ignored tokens: whitespace, BOM, insignificant commas
    if (
      ch === " " ||
      ch === "\t" ||
      ch === "\n" ||
      ch === "\r" ||
      ch === "\uFEFF" ||
      ch === ","
    ) {
      i++;
      continue;
    }
    // Comment (# to end of line) — only outside strings
    if (ch === "#") {
      while (i < len && src[i] !== "\n" && src[i] !== "\r") i++;
      continue;
    }
    // Block string ("""..."""), honoring escaped \"""
    if (ch === '"' && src[i + 1] === '"' && src[i + 2] === '"') {
      i += 3;
      while (i < len) {
        if (
          src[i] === "\\" &&
          src[i + 1] === '"' &&
          src[i + 2] === '"' &&
          src[i + 3] === '"'
        ) {
          i += 4;
          continue;
        }
        if (src[i] === '"' && src[i + 1] === '"' && src[i + 2] === '"') {
          i += 3;
          break;
        }
        i++;
      }
      if (braceDepth === 0 && parenDepth === 0) prevTopBoundary = false;
      continue;
    }
    // Regular string literal ("...")
    if (ch === '"') {
      i++;
      while (i < len) {
        if (src[i] === "\\") {
          i += 2;
          continue;
        }
        if (src[i] === '"' || src[i] === "\n" || src[i] === "\r") {
          i++;
          break;
        }
        i++;
      }
      if (braceDepth === 0 && parenDepth === 0) prevTopBoundary = false;
      continue;
    }
    if (ch === "{") {
      braceDepth++;
      i++;
      continue;
    }
    if (ch === "}") {
      if (braceDepth > 0) braceDepth--;
      if (braceDepth === 0 && parenDepth === 0) prevTopBoundary = true;
      i++;
      continue;
    }
    if (ch === "(") {
      parenDepth++;
      i++;
      continue;
    }
    if (ch === ")") {
      if (parenDepth > 0) parenDepth--;
      i++;
      continue;
    }
    // GraphQL Name token: /[_A-Za-z][_0-9A-Za-z]*/
    if (
      (ch >= "A" && ch <= "Z") ||
      (ch >= "a" && ch <= "z") ||
      ch === "_"
    ) {
      const start = i;
      i++;
      while (i < len) {
        const c = src[i];
        if (
          (c >= "A" && c <= "Z") ||
          (c >= "a" && c <= "z") ||
          (c >= "0" && c <= "9") ||
          c === "_"
        ) {
          i++;
        } else {
          break;
        }
      }
      if (braceDepth === 0 && parenDepth === 0) {
        const word = src.slice(start, i);
        if (prevTopBoundary && word === "mutation") {
          return true;
        }
        prevTopBoundary = false;
      }
      continue;
    }
    if (braceDepth === 0 && parenDepth === 0) {
      prevTopBoundary = false;
    }
    i++;
  }
  return false;
}

/**
 * Checks whether pure-Node LMS GraphQL/HTTP reading is enabled.
 * Always honors explicit `MINDX_LMS_API_READ` (`true`/`false`), falls back to Playwright when disabled,
 * and auto-disables during legacy offline test runs unless explicitly opted in.
 */
export function isLmsApiReadEnabled(options?: {
  forcePlaywright?: boolean;
  testPage?: unknown;
}): boolean {
  if (options?.forcePlaywright || options?.testPage) {
    return false;
  }
  const raw = getDynamicLmsApiReadEnvValue();
  if (raw !== undefined && String(raw).trim() !== "") {
    const trimmed = String(raw).trim().toLowerCase();
    if (/^(?:false|0|off|no)$/.test(trimmed)) return false;
    if (/^(?:true|1|on|yes)$/.test(trimmed)) return true;
  }
  if (
    process.env.NODE_ENV === "test" ||
    Boolean(process.env.MINDX_DB_PATH?.trim()) ||
    Boolean(process.env.MINDX_DATA_DIR?.trim()) ||
    Boolean(process.env.MINDX_ROLE_STATE_DIR?.trim())
  ) {
    return false;
  }
  return true;
}

export function setLmsHttpTransportForTest(fn: LmsHttpTransportFn | null): void {
  globalForLmsHttp.__mindxLmsHttpTransportForTest = fn;
}

export function setLmsBootstrapHandlerForTest(fn: LmsBootstrapFn | null): void {
  globalForLmsHttp.__mindxLmsBootstrapForTest = fn;
}

export function setLmsDirectAuthEnabledForTest(enabled: boolean | null): void {
  globalForLmsHttp.__mindxLmsDirectAuthForTest = enabled;
}

export function clearPublicFirebaseApiKeyCacheForTest(): void {
  globalForLmsHttp.__mindxLmsPublicFirebaseApiKey = null;
  globalForLmsHttp.__mindxLmsPublicFirebaseApiKeyInFlight = null;
}

export function getLmsTokenEpochForTest(role: LmsAuthRole): number {
  return getTokenEpoch(role);
}

export function resetLmsAuthCoordinatorForTest(): void {
  globalForLmsHttp.__mindxLmsAuthInFlightByRole?.clear();
  globalForLmsHttp.__mindxLmsRefreshInFlightByRole?.clear();
  globalForLmsHttp.__mindxLmsBootstrapInFlightByRole?.clear();
  globalForLmsHttp.__mindxLmsTokenEpochByRole?.clear();
  clearPublicFirebaseApiKeyCacheForTest();
}

export function isLmsDirectAuthEnabled(): boolean {
  const rawEnv = process.env.MINDX_LMS_DIRECT_AUTH;
  if (rawEnv !== undefined && String(rawEnv).trim() !== "") {
    const trimmed = String(rawEnv).trim().toLowerCase();
    if (/^(?:false|0|off|no)$/.test(trimmed)) return false;
    if (/^(?:true|1|on|yes)$/.test(trimmed)) return true;
  }
  if (typeof globalForLmsHttp.__mindxLmsDirectAuthForTest === "boolean") {
    return globalForLmsHttp.__mindxLmsDirectAuthForTest;
  }
  // Preserve 100% backward compatibility with legacy test suites that install a mock bootstrap handler
  // without mocking Direct Auth endpoints unless Direct Auth is explicitly enabled in the test.
  if (globalForLmsHttp.__mindxLmsBootstrapForTest) {
    return false;
  }
  return true;
}

export function clearMindxDnsCacheForTest(): void {
  globalForLmsHttp.__mindxLmsDnsCache = undefined;
  globalForLmsHttp.__mindxLmsDnsInFlight = null;
}

function getKeepAliveIdleTimerMap(): Map<
  net.Socket,
  { timer: ReturnType<typeof setTimeout>; onClose: () => void }
> {
  if (!globalForLmsHttp.__mindxLmsKeepAliveIdleTimers) {
    globalForLmsHttp.__mindxLmsKeepAliveIdleTimers = new Map();
  }
  return globalForLmsHttp.__mindxLmsKeepAliveIdleTimers;
}

function clearKeepAliveSocketIdleTimer(socket: net.Socket | null | undefined): void {
  if (!socket) return;
  const timers = globalForLmsHttp.__mindxLmsKeepAliveIdleTimers;
  if (!timers) return;
  const existing = timers.get(socket);
  if (existing) {
    clearTimeout(existing.timer);
    socket.removeListener("close", existing.onClose);
    timers.delete(socket);
  }
}

function attachShortTtlIdleCleanup(agent: http.Agent | https.Agent): void {
  const timers = getKeepAliveIdleTimerMap();
  agent.on("free", (socket: net.Socket) => {
    clearKeepAliveSocketIdleTimer(socket);
    socket.unref?.();
    const onClose = () => {
      clearKeepAliveSocketIdleTimer(socket);
    };
    const timer = setTimeout(() => {
      clearKeepAliveSocketIdleTimer(socket);
      if (!socket.destroyed) {
        socket.destroy();
      }
    }, KEEP_ALIVE_IDLE_TTL_MS);
    timer.unref?.();
    timers.set(socket, { timer, onClose });
    socket.once("close", onClose);
  });
}

function getMindxKeepAliveAgent(isHttps: boolean): http.Agent | https.Agent {
  if (isHttps) {
    if (!globalForLmsHttp.__mindxLmsKeepAliveHttpsAgent) {
      const agent = new https.Agent({
        keepAlive: true,
        keepAliveMsecs: 4000,
        maxSockets: 6,
        maxFreeSockets: 4,
      });
      attachShortTtlIdleCleanup(agent);
      globalForLmsHttp.__mindxLmsKeepAliveHttpsAgent = agent;
    }
    return globalForLmsHttp.__mindxLmsKeepAliveHttpsAgent;
  }
  if (!globalForLmsHttp.__mindxLmsKeepAliveHttpAgent) {
    const agent = new http.Agent({
      keepAlive: true,
      keepAliveMsecs: 4000,
      maxSockets: 6,
      maxFreeSockets: 4,
    });
    attachShortTtlIdleCleanup(agent);
    globalForLmsHttp.__mindxLmsKeepAliveHttpAgent = agent;
  }
  return globalForLmsHttp.__mindxLmsKeepAliveHttpAgent;
}

export function destroyMindxKeepAliveAgentsForTest(): void {
  const timers = globalForLmsHttp.__mindxLmsKeepAliveIdleTimers;
  if (timers) {
    for (const [socket, entry] of timers.entries()) {
      clearTimeout(entry.timer);
      try {
        socket.removeListener("close", entry.onClose);
      } catch {
        // ignore listener cleanup errors
      }
    }
    timers.clear();
  }
  if (globalForLmsHttp.__mindxLmsKeepAliveHttpsAgent) {
    try {
      globalForLmsHttp.__mindxLmsKeepAliveHttpsAgent.destroy();
    } catch {
      // ignore destroy errors
    }
    globalForLmsHttp.__mindxLmsKeepAliveHttpsAgent = null;
  }
  if (globalForLmsHttp.__mindxLmsKeepAliveHttpAgent) {
    try {
      globalForLmsHttp.__mindxLmsKeepAliveHttpAgent.destroy();
    } catch {
      // ignore destroy errors
    }
    globalForLmsHttp.__mindxLmsKeepAliveHttpAgent = null;
  }
}

/**
 * Resolves `lms.mindx.edu.vn` / `lms-api.mindx.edu.vn` and `resources.mindx.edu.vn` IPs
 * via MindX authoritative nameservers so Cloudflare WARP (`1.1.1.1`) SERVFAIL never blocks Node HTTP requests.
 */
export async function resolveMindxAuthoritativeIps(): Promise<{
  lmsIp: string;
  resourcesIp: string;
}> {
  const cached = globalForLmsHttp.__mindxLmsDnsCache;
  if (cached && Date.now() - cached.resolvedAtMs < DNS_CACHE_TTL_MS) {
    return { lmsIp: cached.lmsIp, resourcesIp: cached.resourcesIp };
  }
  if (globalForLmsHttp.__mindxLmsDnsInFlight) {
    return globalForLmsHttp.__mindxLmsDnsInFlight;
  }

  const job = (async () => {
    let lmsIp = DEFAULT_MINDX_LMS_IP;
    let resourcesIp = DEFAULT_MINDX_RESOURCES_IP;
    try {
      const resolver = new dnsPromises.Resolver({ timeout: 2000, tries: 1 });
      resolver.setServers(MINDX_AUTH_NAMESERVERS);
      const [lmsIps, resIps] = await Promise.all([
        resolver.resolve4("lms-api.mindx.edu.vn").catch(() => []),
        resolver.resolve4("resources.mindx.edu.vn").catch(() => []),
      ]);
      if (lmsIps.length > 0 && /^\d+\.\d+\.\d+\.\d+$/.test(lmsIps[0])) {
        lmsIp = lmsIps[0];
      }
      if (resIps.length > 0 && /^\d+\.\d+\.\d+\.\d+$/.test(resIps[0])) {
        resourcesIp = resIps[0];
      }
    } catch {
      // Fallback safely to known MindX IPs
    }
    const result = { lmsIp, resourcesIp, resolvedAtMs: Date.now() };
    globalForLmsHttp.__mindxLmsDnsCache = result;
    return { lmsIp, resourcesIp };
  })();

  globalForLmsHttp.__mindxLmsDnsInFlight = job;
  try {
    return await job;
  } finally {
    globalForLmsHttp.__mindxLmsDnsInFlight = null;
  }
}

/**
 * Creates a `net.connect` / `https.request` compatible `lookup` function that bypasses
 * Cloudflare WARP DNS issues for `*.mindx.edu.vn` while preserving TLS SNI & certificate checks.
 */
export function createMindxDnsLookup(ips: { lmsIp: string; resourcesIp: string }) {
  return (hostname: string, optionsOrCb: any, maybeCb?: any): void => {
    const cb = typeof optionsOrCb === "function" ? optionsOrCb : maybeCb;
    const opts = typeof optionsOrCb === "function" ? {} : optionsOrCb || {};
    const lower = String(hostname || "").trim().toLowerCase();

    let overrideIp: string | null = null;
    if (lower === "resources.mindx.edu.vn" || lower === "resources.mindx.vn") {
      overrideIp = ips.resourcesIp;
    } else if (lower === "mindx.edu.vn" || lower.endsWith(".mindx.edu.vn")) {
      overrideIp = ips.lmsIp;
    }

    if (overrideIp) {
      if (opts && opts.all) {
        cb(null, [{ address: overrideIp, family: 4 }]);
      } else {
        cb(null, overrideIp, 4);
      }
      return;
    }

    (dnsCallback.lookup as any)(hostname, opts, cb);
  };
}

function getHeaderSingle(
  headers: Record<string, string | string[] | undefined>,
  name: string
): string {
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers || {})) {
    if (k.toLowerCase() === target) {
      return Array.isArray(v) ? String(v[0] || "") : String(v || "");
    }
  }
  return "";
}

/**
 * [LMS-1] Returns true if a GraphQL response payload already carries a committed mutation result
 * (e.g., `studentWorks.{create|update|upsert|del}.id` or another non-null object with a non-empty `id`/`_id`).
 * Used to forbid auth-refresh / Playwright-bootstrap retries after a server-committed mutation returned
 * a field-level auth error (like Unauthorized/UNAUTHENTICATED on a child field).
 */
export function hasCommittedMutationPayload(parsed: any): boolean {
  if (!parsed || typeof parsed !== "object") return false;
  const data = (parsed as any).data;
  if (!data || typeof data !== "object") return false;
  const sw = (data as any).studentWorks;
  if (sw && typeof sw === "object") {
    for (const key of ["create", "update", "upsert", "del", "delete", "remove"]) {
      const node = sw[key];
      if (node && typeof node === "object") {
        if (String(node.id || "").trim()) return true;
        if (
          node.isDeleted === true ||
          String(node.isDeleted || "").toLowerCase() === "true"
        ) {
          return true;
        }
      }
    }
  }
  const seen = new Set<unknown>();
  const hasIdDeep = (node: unknown, depth: number): boolean => {
    if (!node || typeof node !== "object" || depth > 4 || seen.has(node)) return false;
    seen.add(node);
    if (Array.isArray(node)) {
      return node.some((item) => hasIdDeep(item, depth + 1));
    }
    const rec = node as Record<string, unknown>;
    if (
      (typeof rec.id === "string" && rec.id.trim().length > 0) ||
      (typeof rec._id === "string" && rec._id.trim().length > 0)
    ) {
      return true;
    }
    for (const val of Object.values(rec)) {
      if (hasIdDeep(val, depth + 1)) return true;
    }
    return false;
  };
  return hasIdDeep(data, 0);
}

export function hasAnyNonNullLeafData(data: unknown, depth = 0): boolean {
  if (data === null || data === undefined) return false;
  if (typeof data !== "object") return true;
  if (depth > 6) return true;
  if (Array.isArray(data)) {
    return data.some((item) => hasAnyNonNullLeafData(item, depth + 1));
  }
  for (const val of Object.values(data as Record<string, unknown>)) {
    if (hasAnyNonNullLeafData(val, depth + 1)) return true;
  }
  return false;
}

const LMS_MUTATION_NAMESPACE_ROOTS = new Set([
  "studentWorks",
  "classes",
  "studentLetters",
  "studentHomework",
  "homework",
  "students",
  "users",
  "comments",
]);

/**
 * [F01 v3.9.31] Returns true when a GraphQL response contains ANY error whose `path` descends
 * below the mutation operation root (e.g. `["studentWorks", "create", "latestData", "thumbnail"]`
 * where non-null bubbling collapsed `data.studentWorks.create` to `null` AFTER the record was
 * already persisted on LMS, or a flat mutation child path like `["createStudentWork", "latestData"]`).
 * Such responses prove server-side mutation execution already ran, so they MUST NEVER be treated
 * as definite pre-execution auth rejections and MUST NEVER trigger auth/bootstrap mutation retries.
 */
export function hasNestedMutationExecutionError(parsed: any): boolean {
  if (!parsed || typeof parsed !== "object") return false;
  const errors = Array.isArray(parsed.errors) ? parsed.errors : [];
  if (errors.length === 0) return false;
  for (const err of errors) {
    const errPath = err?.path;
    if (!Array.isArray(errPath) || errPath.length < 2) continue;
    if (errPath.length > 2) return true;
    const firstSeg = String(errPath[0] ?? "").trim();
    if (!LMS_MUTATION_NAMESPACE_ROOTS.has(firstSeg)) {
      return true;
    }
  }
  return false;
}

function normalizeTextForPostWriteAmbiguity(raw: string): string {
  return String(raw || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[đĐ]/g, "d")
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const POST_WRITE_AMBIGUITY_SIGNAL_REGEX =
  /\b(saved|created|updated|inserted|written|persisted|mutated|committed|completed|succeeded|successful|applied|stored|recorded|partial(?:\s+(?:write|commit|save|update|create|mutation|success))?|after\s+write|post\s+write|(?:insert(?:ed)?|write|operation|mutation|create|update|save)\s+(?:completed|succeeded|successful|committed|persisted|applied)|succeeded\s+but|while\s+returning|returning\s+(?:the\s+)?result|denied\s+on\s+response|response\s+denied|(?:view|read)\s+response|token\s+refresh|refresh\s+failed|rows?\s+affected|affected\s+rows?|insert\s+id|da\s+(?:luu|tao|cap\s+nhat|ghi|xoa|hoan\s+tat|thuc\s+thi)|(?:luu|tao|cap\s+nhat|ghi|xoa)\s+thanh\s+cong|thanh\s+cong|sau\s+khi\s+(?:luu|tao|cap\s+nhat|ghi|xoa)|khong\s+co\s+quyen\s+(?:xem|doc)\s+ket\s+qua)\b/i;

const POST_WRITE_AMBIGUITY_KEY_REGEX =
  /(write|commit|saved|created|updated|inserted|insertid|persisted|partial|mutated|affected|rowsaffected|affectedrows|rowcount|modifiedcount|insertedcount|matchedcount|upsertedid|upsertedcount|deletedcount|workid|recordid|documentid|entityid)/i;

const ALLOWED_PRE_EXEC_EXTENSION_KEYS = new Set([
  "code",
  "status",
  "statuscode",
  "http",
  "exception",
  "originalerror",
  "timestamp",
  "requestid",
  "traceid",
  "service",
  "servicename",
  "response",
]);

const STRICT_PRE_EXEC_AUTH_CODE_REGEX =
  /^(UNAUTHENTICATED|FORBIDDEN|UNAUTHORIZED|AUTH_ERROR|TOKEN_EXPIRED|INVALID_TOKEN|ID_TOKEN_EXPIRED)$/i;

const STRICT_PRE_EXEC_REST_AUTH_MESSAGE_REGEX =
  /^(?:authentication\s+(?:token\s+is\s+missing|failed|required)|unauthenticated|unauthorized|forbidden(?:\s+resource)?|access\s+denied|permission\s+denied|invalid\s+(?:id\s+)?token|expired\s+(?:id\s+)?token|(?:firebase\s+)?(?:id\s+)?token\s+(?:has\s+)?(?:expired|is\s+invalid|is\s+missing|is\s+revoked|revoked|missing|invalid)(?:\.\s*get\s+a\s+fresh\s+id\s+token[^.]*)?|decoding\s+firebase\s+id\s+token\s+failed|jwt\s+(?:expired|invalid|malformed|missing)|id-token-expired|failed\s+to\s+build\s+auth\s+user)(?:[\s.:!,-]*)$/i;

function isTruthyPostWriteKeyValue(val: unknown): boolean {
  if (val === true) return true;
  if (typeof val === "number") return Number.isFinite(val) && val > 0;
  if (typeof val === "string") {
    const trimmed = val.trim();
    return trimmed.length > 0 && !/^(false|0|no)$/i.test(trimmed);
  }
  if (Array.isArray(val)) return val.length > 0;
  if (val && typeof val === "object") return Object.keys(val as Record<string, unknown>).length > 0;
  return false;
}

function hasPostWriteAmbiguityInValue(
  val: unknown,
  depth = 0,
  seen: Set<unknown> = new Set()
): boolean {
  if (val === null || val === undefined) return false;
  if (typeof val === "string") {
    return POST_WRITE_AMBIGUITY_SIGNAL_REGEX.test(normalizeTextForPostWriteAmbiguity(val));
  }
  if (typeof val !== "object") return false;
  if (depth > 8) return true;
  if (seen.has(val)) return false;
  seen.add(val);

  if (Array.isArray(val)) {
    return val.some((item) => hasPostWriteAmbiguityInValue(item, depth + 1, seen));
  }

  for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
    if (POST_WRITE_AMBIGUITY_KEY_REGEX.test(k) && isTruthyPostWriteKeyValue(v)) {
      return true;
    }
    if (hasPostWriteAmbiguityInValue(v, depth + 1, seen)) {
      return true;
    }
  }
  return false;
}

function hasUnexpectedTruthyExtensionKeys(ext: unknown): boolean {
  if (!ext || typeof ext !== "object" || Array.isArray(ext)) return false;
  for (const [k, v] of Object.entries(ext as Record<string, unknown>)) {
    if (!ALLOWED_PRE_EXEC_EXTENSION_KEYS.has(k.toLowerCase()) && isTruthyPostWriteKeyValue(v)) {
      return true;
    }
  }
  return false;
}

/**
 * [H01 v3.9.35 + I09 v3.9.36] Recursively inspects a parsed LMS response (`extensions`,
 * `errors[i].extensions`, messages, codes, and extra metadata) for ANY post-write / partial-write /
 * write-committed signal (including underscore tokens like `MUTATION_COMMITTED`, `rowsAffected`,
 * `insertId`, `"successful"`, and Vietnamese post-commit phrases).
 * Used to forbid mutation retries and forbid clearing in-flight UNVERIFIED receipts on contradictory
 * 400/401/403/200 replies.
 */
export function hasPostWriteAmbiguitySignal(parsed: any): boolean {
  if (!parsed || typeof parsed !== "object") return false;
  if (hasPostWriteAmbiguityInValue(parsed.extensions)) return true;
  const topFieldsToInspect: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
    if (k === "data" || k === "errors" || k === "extensions") continue;
    topFieldsToInspect[k] = v;
  }
  if (hasPostWriteAmbiguityInValue(topFieldsToInspect)) return true;

  if (Array.isArray(parsed.errors)) {
    for (const errItem of parsed.errors) {
      if (!errItem || typeof errItem !== "object") continue;
      if (hasPostWriteAmbiguityInValue(errItem.extensions)) return true;
      const errFieldsToInspect: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(errItem as Record<string, unknown>)) {
        if (k === "locations" || k === "path" || k === "extensions") continue;
        errFieldsToInspect[k] = v;
      }
      if (hasPostWriteAmbiguityInValue(errFieldsToInspect)) return true;
    }
  }
  return false;
}

function isSingleGraphqlAuthError(e: any): boolean {
  if (!e || typeof e !== "object") return false;
  const code = String(e?.extensions?.code || "").trim();
  const msg = String(e?.message || "").trim();
  // [G04 v3.9.34 + H01 v3.9.35 + I09 v3.9.36] Never classify an error mentioning post-write /
  // partial-write / write-committed / token-refresh signals or unexpected truthy extension metadata
  // as a definite pre-execution auth rejection, even if it carries UNAUTHENTICATED/FORBIDDEN code.
  if (
    (msg && POST_WRITE_AMBIGUITY_SIGNAL_REGEX.test(normalizeTextForPostWriteAmbiguity(msg))) ||
    (code && POST_WRITE_AMBIGUITY_SIGNAL_REGEX.test(normalizeTextForPostWriteAmbiguity(code))) ||
    hasPostWriteAmbiguityInValue(e?.extensions) ||
    hasUnexpectedTruthyExtensionKeys(e?.extensions)
  ) {
    return false;
  }
  const extraErrFields: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(e as Record<string, unknown>)) {
    if (k === "locations" || k === "path" || k === "extensions" || k === "message") continue;
    extraErrFields[k] = v;
  }
  if (hasPostWriteAmbiguityInValue(extraErrFields)) {
    return false;
  }
  if (code && !STRICT_PRE_EXEC_AUTH_CODE_REGEX.test(code)) {
    return false;
  }
  if (msg) {
    return (
      STRICT_PRE_EXEC_REST_AUTH_MESSAGE_REGEX.test(msg) ||
      STRICT_PRE_EXEC_AUTH_CODE_REGEX.test(msg)
    );
  }
  return Boolean(code && STRICT_PRE_EXEC_AUTH_CODE_REGEX.test(code));
}

/**
 * [P1-LMS2-401-DEADLOCK + P1-1 + F01 + F04 + G04 + H01 + I09] Returns true ONLY when MindX LMS
 * definitively rejected the request at auth/permission middleware BEFORE executing the mutation:
 * - HTTP status in 200..499 (NEVER 5xx)
 * - Parsed JSON object body (NEVER non-JSON HTML/text proxy 401/403 replies)
 * - No committed mutation payload, no non-null data leaves, and no nested child-field path
 * - No post-write / partial-write / write-committed signals anywhere in top-level fields,
 *   `parsed.extensions`, or `errors[i].extensions` (recursive inspection + unexpected extension guard)
 * - If `errors` is present and non-null, it MUST be a non-empty Array (rejects object payloads
 *   like `errors: { code: "PARTIAL_WRITE" }`), and EVERY entry must be a definite pre-exec auth error
 *   whose message/code/extensions pass strict pre-execution allowlists.
 * - When `errors` is absent on HTTP 401/403, rejects ANY post-write/partial-write/token-refresh
 *   ambiguity signal and requires an exact known pre-execution auth code or message (never loose
 *   substrings like `token` or `auth`).
 */
export function isDefinitePreExecAuthRejection(status: number, parsed: any): boolean {
  if (!Number.isFinite(status) || status < 200 || status >= 500) return false;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
  if (hasCommittedMutationPayload(parsed)) return false;
  if (hasNestedMutationExecutionError(parsed)) return false;
  if (hasAnyNonNullLeafData(parsed.data)) return false;

  // [G04 v3.9.34] Reject non-array `errors` shapes (e.g. `errors: { code: "PARTIAL_WRITE" }`)
  // and empty `errors: []` arrays immediately instead of falling through to REST 401/403 checks.
  if (parsed.errors !== undefined && parsed.errors !== null) {
    if (!Array.isArray(parsed.errors) || parsed.errors.length === 0) {
      return false;
    }
  }

  // [H01 v3.9.35 + I09 v3.9.36] Reject ANY post-write / committed / partial-write signal or
  // unexpected truthy top-level extensions before considering auth retry or receipt clear!
  if (hasPostWriteAmbiguitySignal(parsed) || hasUnexpectedTruthyExtensionKeys(parsed.extensions)) {
    return false;
  }

  const topMessage = typeof parsed.message === "string" ? parsed.message.trim() : "";
  const topErrorStr = typeof parsed.error === "string" ? parsed.error.trim() : "";
  const nestedErrorMsg =
    parsed.error && typeof parsed.error === "object" && typeof parsed.error.message === "string"
      ? parsed.error.message.trim()
      : "";
  const topCode = String(
    parsed.code ??
      parsed.errorCode ??
      (parsed.error && typeof parsed.error === "object" ? parsed.error.code ?? "" : "")
  ).trim();
  const topDetail = typeof parsed.detail === "string" ? parsed.detail.trim() : "";

  const allTopStrings = [topMessage, topErrorStr, nestedErrorMsg, topCode, topDetail].filter(Boolean);
  if (
    allTopStrings.some((s) =>
      POST_WRITE_AMBIGUITY_SIGNAL_REGEX.test(normalizeTextForPostWriteAmbiguity(s))
    )
  ) {
    return false;
  }

  const errors = Array.isArray(parsed.errors) ? parsed.errors : [];
  if (errors.length > 0) {
    if (!errors.every((e: any) => isSingleGraphqlAuthError(e))) {
      return false;
    }
    if (status === 401 || status === 403) return true;
    if (status >= 200 && status < 300) return true;
    return false;
  }

  if (status === 401 || status === 403) {
    if (topCode && !STRICT_PRE_EXEC_AUTH_CODE_REGEX.test(topCode)) {
      return false;
    }
    const candidateMessages = [topMessage, nestedErrorMsg, topErrorStr].filter(Boolean);
    if (candidateMessages.length > 0) {
      return candidateMessages.every(
        (m) =>
          STRICT_PRE_EXEC_REST_AUTH_MESSAGE_REGEX.test(m) ||
          STRICT_PRE_EXEC_AUTH_CODE_REGEX.test(m)
      );
    }
    if (topCode && STRICT_PRE_EXEC_AUTH_CODE_REGEX.test(topCode)) {
      return true;
    }
    return false;
  }

  return false;
}

/**
 * Low-level HTTP/HTTPS transport using MindX authoritative DNS lookup, strict TLS verification,
 * request timeout, AbortSignal support, and immediate `Stop Bot` queue cancellation.
 */
export async function mindxNodeHttpRequest(params: {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string | Buffer;
  timeoutMs?: number;
  maxBytes?: number;
  signal?: AbortSignal;
  useKeepAlive?: boolean;
  beforeDispatch?: () => void;
  onBeforeTransportSend?: () => void;
}): Promise<LmsHttpTransportResponse> {
  ensureQueueNotStopped();

  const method = String(params.method || "GET").toUpperCase();
  const headers = { ...(params.headers || {}) };
  const timeoutMs = params.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
  const useKeepAlive = params.useKeepAlive === true;

  if (globalForLmsHttp.__mindxLmsHttpTransportForTest) {
    if (params.beforeDispatch) {
      params.beforeDispatch();
    }
    if (params.signal?.aborted) {
      const reason = params.signal.reason;
      throw reason instanceof Error
        ? reason
        : new Error(String(reason || "Yêu cầu mạng LMS đã bị hủy."));
    }
    if (params.onBeforeTransportSend) {
      params.onBeforeTransportSend();
    }
    const testResp = await globalForLmsHttp.__mindxLmsHttpTransportForTest({
      url: params.url,
      method,
      headers,
      body: params.body,
      timeoutMs,
      signal: params.signal,
      useKeepAlive,
    });
    ensureQueueNotStopped();
    if (typeof params.maxBytes === "number" && params.maxBytes > 0) {
      const declaredLen = Number(getHeaderSingle(testResp.headers, "content-length") || 0);
      if (
        (Number.isFinite(declaredLen) && declaredLen > params.maxBytes) ||
        testResp.body.byteLength > params.maxBytes
      ) {
        const overMb = Math.round(
          Math.max(Number.isFinite(declaredLen) ? declaredLen : 0, testResp.body.byteLength) /
            (1024 * 1024)
        );
        throw new Error(
          `Dữ liệu tải về vượt quá giới hạn cho phép (${overMb}MB > ${Math.round(
            params.maxBytes / (1024 * 1024)
          )}MB).`
        );
      }
    }
    return testResp;
  }

  const parsed = new URL(params.url);
  const isHttps = parsed.protocol === "https:";
  const isHttp = parsed.protocol === "http:";
  if (!isHttps && !isHttp) {
    throw new Error(`Giao thức URL không được hỗ trợ: ${parsed.protocol}`);
  }

  const lowerHost = parsed.hostname.toLowerCase();
  const needsMindxDns =
    lowerHost === "mindx.edu.vn" ||
    lowerHost.endsWith(".mindx.edu.vn") ||
    lowerHost === "resources.mindx.vn";
  const ips = needsMindxDns
    ? await resolveMindxAuthoritativeIps()
    : { lmsIp: DEFAULT_MINDX_LMS_IP, resourcesIp: DEFAULT_MINDX_RESOURCES_IP };
  ensureQueueNotStopped();
  if (params.beforeDispatch) {
    params.beforeDispatch();
  }
  if (params.signal?.aborted) {
    const reason = params.signal.reason;
    throw reason instanceof Error
      ? reason
      : new Error(String(reason || "Yêu cầu mạng LMS đã bị hủy."));
  }
  if (params.onBeforeTransportSend) {
    params.onBeforeTransportSend();
  }

  return await new Promise<LmsHttpTransportResponse>((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let unsubscribeQueue: (() => void) | null = null;
    let req: http.ClientRequest | null = null;

    const cleanup = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (unsubscribeQueue) {
        unsubscribeQueue();
        unsubscribeQueue = null;
      }
      if (params.signal) {
        params.signal.removeEventListener("abort", onExternalAbort);
      }
    };

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (req && !req.destroyed) {
        req.destroy();
      }
      reject(err);
    };

    const onExternalAbort = () => {
      const reason = params.signal?.reason;
      fail(
        reason instanceof Error
          ? reason
          : new Error(String(reason || "Yêu cầu mạng LMS đã bị hủy."))
      );
    };

    if (params.signal?.aborted) {
      onExternalAbort();
      return;
    }

    const bareHost = lowerHost.replace(/^\[|\]$/g, "");
    const isLoopbackHost =
      bareHost === "localhost" ||
      bareHost === "127.0.0.1" ||
      bareHost === "::1";
    const shouldForceIpv4 =
      !needsMindxDns && !isLoopbackHost && net.isIPv6(bareHost) === false;

    const finalHeaders: Record<string, string> = {
      Host: parsed.host,
      ...headers,
    };
    if (params.body !== undefined && params.body !== null) {
      const hasContentLength = Object.keys(finalHeaders).some(
        (k) => k.toLowerCase() === "content-length"
      );
      const hasTransferEncoding = Object.keys(finalHeaders).some(
        (k) => k.toLowerCase() === "transfer-encoding"
      );
      if (!hasContentLength && !hasTransferEncoding) {
        const byteLen = Buffer.isBuffer(params.body)
          ? params.body.byteLength
          : Buffer.byteLength(String(params.body), "utf8");
        finalHeaders["Content-Length"] = String(byteLen);
      }
    }

    const reqOptions: https.RequestOptions = {
      protocol: parsed.protocol,
      hostname: parsed.hostname,
      port: parsed.port ? Number(parsed.port) : isHttps ? 443 : 80,
      path: `${parsed.pathname}${parsed.search}`,
      method,
      // Keep-Alive ONLY for explicitly marked idempotent reads; writes/mutations always use fresh socket (agent: false).
      ...(useKeepAlive
        ? { agent: getMindxKeepAliveAgent(isHttps) }
        : { agent: false }),
      headers: finalHeaders,
      ...(isHttps
        ? {
            servername: parsed.hostname,
            rejectUnauthorized: true,
          }
        : {}),
      ...(needsMindxDns
        ? { lookup: createMindxDnsLookup(ips) as any }
        : shouldForceIpv4
          ? { family: 4 }
          : {}),
    };

    const transportModule = isHttps ? https : http;
    req = transportModule.request(reqOptions, (res) => {
      const status = Number(res.statusCode || 0);
      const declaredLen = Number(res.headers["content-length"] || 0);
      if (
        typeof params.maxBytes === "number" &&
        params.maxBytes > 0 &&
        Number.isFinite(declaredLen) &&
        declaredLen > params.maxBytes
      ) {
        res.destroy();
        fail(
          new Error(
            `Dữ liệu tải về vượt quá giới hạn cho phép (${Math.round(
              declaredLen / (1024 * 1024)
            )}MB > ${Math.round(params.maxBytes / (1024 * 1024))}MB).`
          )
        );
        return;
      }

      const chunks: Buffer[] = [];
      let totalBytes = 0;

      res.on("data", (chunk: Buffer) => {
        if (settled) return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        totalBytes += buf.byteLength;
        if (
          typeof params.maxBytes === "number" &&
          params.maxBytes > 0 &&
          totalBytes > params.maxBytes
        ) {
          res.destroy();
          fail(
            new Error(
              `Dữ liệu tải về vượt quá dung lượng tối đa ${Math.round(
                params.maxBytes / (1024 * 1024)
              )}MB.`
            )
          );
          return;
        }
        chunks.push(buf);
      });

      res.on("end", () => {
        if (settled) return;
        settled = true;
        cleanup();
        try {
          ensureQueueNotStopped();
        } catch (stopErr: any) {
          reject(stopErr);
          return;
        }
        resolve({
          status,
          headers: res.headers as Record<string, string | string[] | undefined>,
          body: Buffer.concat(chunks, totalBytes),
        });
      });

      res.on("error", (err) => {
        fail(err instanceof Error ? err : new Error(String(err)));
      });
    });

    req.on("error", (err) => {
      fail(err instanceof Error ? err : new Error(String(err)));
    });

    if (useKeepAlive) {
      req.on("socket", (socket: net.Socket) => {
        clearKeepAliveSocketIdleTimer(socket);
      });
    }

    if (params.signal) {
      params.signal.addEventListener("abort", onExternalAbort, { once: true });
    }

    unsubscribeQueue = taskQueue.subscribeStatus((st) => {
      if (st.isStopped || (process as any).__mindxQueueStopped) {
        fail(new Error("QUEUE_STOPPED: Tác vụ đã bị dừng khẩn cấp (Stop Bot)."));
      }
    });

    if ((process as any).__mindxQueueStopped || taskQueue.getStatus().isStopped) {
      fail(new Error("QUEUE_STOPPED: Tác vụ đã bị dừng khẩn cấp (Stop Bot)."));
      return;
    }

    timer = setTimeout(() => {
      fail(
        new Error(
          `Quá thời gian chờ (${timeoutMs}ms) khi kết nối tới ${parsed.hostname}.`
        )
      );
    }, timeoutMs);

    if (params.body !== undefined && params.body !== null) {
      req.write(params.body);
    }
    req.end();
  });
}

/**
 * Fetches JSON from MindX `resources.mindx.edu.vn` with WARP-safe DNS lookup and redirect block.
 */
export async function fetchMindxResourceJson<T = any>(
  url: string,
  options?: {
    timeoutMs?: number;
    isAllowedUrl?: (candidateUrl: string) => boolean;
  }
): Promise<{ status: number; data: T | null }> {
  if (options?.isAllowedUrl && !options.isAllowedUrl(url)) {
    return { status: 0, data: null };
  }
  let resp!: LmsHttpTransportResponse;
  for (let attemptIdx = 0; attemptIdx < 2; attemptIdx++) {
    try {
      resp = await mindxNodeHttpRequest({
        url,
        method: "GET",
        headers: {
          Accept: "application/json",
          "Cache-Control": "no-cache",
        },
        timeoutMs: options?.timeoutMs ?? 12000,
        maxBytes: 2 * 1024 * 1024,
        useKeepAlive: true,
      });
      break;
    } catch (netErr) {
      if (attemptIdx >= 1 || !isStaleKeepAliveSocketError(netErr)) {
        throw netErr;
      }
    }
  }
  if (resp.status >= 300 && resp.status < 400) {
    return { status: resp.status, data: null };
  }
  if (resp.status < 200 || resp.status >= 300) {
    return { status: resp.status, data: null };
  }
  try {
    return { status: resp.status, data: JSON.parse(resp.body.toString("utf8")) as T };
  } catch {
    return { status: resp.status, data: null };
  }
}

/**
 * Downloads a binary attachment buffer with manual redirect validation (max 3 hops),
 * host allowlist check at every hop, WARP-safe MindX DNS, and strict streaming byte cap (25MB).
 */
export async function fetchMindxResourceBuffer(
  initialUrl: string,
  options?: {
    label?: string;
    maxBytes?: number;
    maxRedirects?: number;
    timeoutMs?: number;
    isAllowedUrl?: (candidateUrl: string) => boolean;
  }
): Promise<Buffer | null> {
  const label = options?.label || "attachment";
  const maxBytes = options?.maxBytes ?? DEFAULT_RESOURCE_MAX_BYTES;
  const maxRedirects = options?.maxRedirects ?? 3;
  const timeoutMs = options?.timeoutMs ?? 20000;

  let currentUrl = initialUrl;
  for (let hop = 0; hop <= maxRedirects; hop++) {
    if (options?.isAllowedUrl && !options.isAllowedUrl(currentUrl)) {
      return null;
    }
    let resp!: LmsHttpTransportResponse;
    try {
      for (let attemptIdx = 0; attemptIdx < 2; attemptIdx++) {
        try {
          resp = await mindxNodeHttpRequest({
            url: currentUrl,
            method: "GET",
            timeoutMs,
            maxBytes,
            useKeepAlive: true,
          });
          break;
        } catch (netErr) {
          if (attemptIdx >= 1 || !isStaleKeepAliveSocketError(netErr)) {
            throw netErr;
          }
        }
      }
    } catch (err: any) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes("vượt quá") || msg.includes("QUEUE_STOPPED")) {
        throw new Error(
          msg.includes("QUEUE_STOPPED")
            ? msg
            : `Tệp '${label}' vượt quá dung lượng tối đa ${Math.round(
                maxBytes / (1024 * 1024)
              )}MB.`
        );
      }
      return null;
    }

    if (resp.status >= 300 && resp.status < 400) {
      const loc = getHeaderSingle(resp.headers, "location");
      if (!loc || hop === maxRedirects) {
        return null;
      }
      try {
        currentUrl = new URL(loc, currentUrl).toString();
      } catch {
        return null;
      }
      continue;
    }
    if (resp.status < 200 || resp.status >= 300) {
      return null;
    }
    return resp.body.length > 0 ? resp.body : null;
  }
  return null;
}

/**
 * Light batch pacing between MindX API requests (~300ms) that aborts immediately on Stop Bot.
 */
export async function paceLmsBatchRequest(delayMs: number = DEFAULT_BATCH_PACE_MS): Promise<void> {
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

export function resolveLmsTokenDir(): string {
  const resolveAllowedOrTmp = (rawDir: string): string => {
    const resolved = path.resolve(process.cwd(), rawDir);
    const tmpRoot = path.resolve(os.tmpdir());
    const normResolved = process.platform === "win32" ? resolved.toLowerCase() : resolved;
    const normTmp = process.platform === "win32" ? tmpRoot.toLowerCase() : tmpRoot;
    const sep = path.sep.toLowerCase();
    if (normResolved === normTmp || normResolved.startsWith(normTmp + sep)) {
      return resolved;
    }
    return assertPathAllowed(resolved);
  };

  const custom = process.env.MINDX_LMS_TOKEN_DIR?.trim();
  if (custom) {
    return resolveAllowedOrTmp(custom);
  }

  // Anti-leak test guard: if a test isolated MINDX_ROLE_STATE_DIR or installed mocked LMS
  // transport/bootstrap (or NODE_ENV=test / MINDX_DB_PATH) without explicitly setting
  // MINDX_LMS_TOKEN_DIR, NEVER read/write real `playwright-auth/lms_token_*.json`!
  const roleStateDir = process.env.MINDX_ROLE_STATE_DIR?.trim();
  if (roleStateDir) {
    return resolveAllowedOrTmp(roleStateDir);
  }
  if (
    globalForLmsHttp.__mindxLmsHttpTransportForTest ||
    globalForLmsHttp.__mindxLmsBootstrapForTest ||
    process.env.NODE_ENV === "test" ||
    Boolean(process.env.MINDX_DB_PATH?.trim()) ||
    Boolean(process.env.MINDX_DATA_DIR?.trim())
  ) {
    return path.join(os.tmpdir(), `mindx-lms-tokens-test-${process.pid}`);
  }

  return assertPathAllowed(path.resolve(process.cwd(), "playwright-auth"));
}

export function resolveLmsTokenFilePath(role: LmsAuthRole): string {
  const dir = resolveLmsTokenDir();
  const fileName = role === "ADMIN" ? "lms_token_admin.json" : "lms_token_teacher.json";
  return path.join(dir, fileName);
}

export function decodeJwtPayloadUnsafe(token: string): Record<string, unknown> | null {
  const clean = String(token || "")
    .trim()
    .replace(/^"+|"+$/g, "")
    .replace(/^Bearer\s+/i, "")
    .trim();
  const parts = clean.split(".");
  if (parts.length !== 3) return null;
  try {
    const b64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
    const json = Buffer.from(padded, "base64").toString("utf8");
    const parsed = JSON.parse(json);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function readCachedLmsTokenRaw(role: LmsAuthRole): CachedLmsFirebaseToken | null {
  try {
    const filePath = resolveLmsTokenFilePath(role);
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return null;
    if (parsed.role !== role) return null;
    const idToken = String(parsed.idToken || "").trim();
    const refreshToken = String(parsed.refreshToken || "").trim();
    if (!idToken && !refreshToken) return null;
    return {
      role,
      username: String(parsed.username || "").trim(),
      email: String(parsed.email || "").trim().toLowerCase(),
      userId: String(parsed.userId || "").trim(),
      firebaseApiKey: String(parsed.firebaseApiKey || "").trim(),
      idToken,
      refreshToken,
      expiresAtMs: Number(parsed.expiresAtMs || 0),
      updatedAt: String(parsed.updatedAt || ""),
    };
  } catch {
    return null;
  }
}

function readCachedLmsToken(role: LmsAuthRole): CachedLmsFirebaseToken | null {
  const raw = readCachedLmsTokenRaw(role);
  if (!raw) return null;
  if (!isCachedTokenRoleValid(role, raw)) return null;
  return raw;
}

function isStaleKeepAliveSocketError(err: unknown): boolean {
  if (!err || isQueueStoppedError(err)) return false;
  const anyErr = err as any;
  const code = String(anyErr?.code || anyErr?.cause?.code || "")
    .trim()
    .toUpperCase();
  if (code === "ECONNRESET" || code === "EPIPE" || code === "UND_ERR_SOCKET") {
    return true;
  }
  const msg = err instanceof Error ? err.message : String(err);
  return /\b(ECONNRESET|EPIPE)\b|socket hang up|TLS socket disconnected|Client network socket disconnected/i.test(
    msg
  );
}

function getTokenEpochMap(): Map<LmsAuthRole, number> {
  if (!globalForLmsHttp.__mindxLmsTokenEpochByRole) {
    globalForLmsHttp.__mindxLmsTokenEpochByRole = new Map();
  }
  return globalForLmsHttp.__mindxLmsTokenEpochByRole;
}

function getTokenEpoch(role: LmsAuthRole): number {
  return getTokenEpochMap().get(role) ?? 0;
}

function bumpTokenEpoch(role: LmsAuthRole): number {
  const map = getTokenEpochMap();
  const next = (map.get(role) ?? 0) + 1;
  map.set(role, next);
  return next;
}

function writeCachedLmsToken(token: CachedLmsFirebaseToken): number {
  const filePath = resolveLmsTokenFilePath(token.role);
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${crypto
    .randomBytes(4)
    .toString("hex")}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(token, null, 2), {
    encoding: "utf8",
    mode: 0o600,
  });
  fs.renameSync(tmpPath, filePath);
  return bumpTokenEpoch(token.role);
}

export function resetTeacherScheduleCacheForTest(): void {
  globalForLmsHttp.__mindxLmsTeacherProfileCache?.clear();
  globalForLmsHttp.__mindxLmsTeacherScheduleCache?.clear();
}

function clearRoleDerivedCaches(role: LmsAuthRole): void {
  const roleMarker = `::${role}::`;
  for (const key of Array.from(globalForLmsHttp.__mindxLmsTeacherProfileCache?.keys() || [])) {
    if (key.includes(roleMarker)) {
      globalForLmsHttp.__mindxLmsTeacherProfileCache?.delete(key);
    }
  }
  for (const key of Array.from(globalForLmsHttp.__mindxLmsTeacherScheduleCache?.keys() || [])) {
    if (key.includes(roleMarker)) {
      globalForLmsHttp.__mindxLmsTeacherScheduleCache?.delete(key);
    }
  }
}

export function invalidateCachedLmsToken(role: LmsAuthRole): void {
  try {
    const filePath = resolveLmsTokenFilePath(role);
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
    }
  } catch {
    // ignore cleanup error
  }
  bumpTokenEpoch(role);
  clearRoleDerivedCaches(role);
}

/**
 * Stale-safe invalidation guard: deletes the cached token on disk ONLY when no concurrent
 * request has already bumped the role epoch or written a different valid token.
 * Returns `true` if invalidated, `false` if skipped to protect a newer token.
 */
function invalidateCachedLmsTokenIfMatching(
  role: LmsAuthRole,
  guard: {
    expectedIdToken?: string;
    expectedRefreshToken?: string;
    expectedEpoch?: number;
  }
): boolean {
  const currentEpoch = getTokenEpoch(role);
  if (
    typeof guard.expectedEpoch === "number" &&
    Number.isFinite(guard.expectedEpoch) &&
    currentEpoch > guard.expectedEpoch
  ) {
    return false;
  }
  const currentDisk = readCachedLmsTokenRaw(role);
  if (currentDisk) {
    if (
      guard.expectedIdToken &&
      currentDisk.idToken &&
      currentDisk.idToken !== guard.expectedIdToken
    ) {
      return false;
    }
    if (
      guard.expectedRefreshToken &&
      currentDisk.refreshToken &&
      currentDisk.refreshToken !== guard.expectedRefreshToken
    ) {
      return false;
    }
  }
  invalidateCachedLmsToken(role);
  return true;
}

function doesTokenMatchExpectedUsername(
  token: Pick<CachedLmsFirebaseToken, "username" | "email" | "idToken">,
  expectedUsername: string
): boolean {
  const exp = String(expectedUsername || "").trim();
  if (!exp) return true;
  const jwtPayload = token.idToken ? decodeJwtPayloadUnsafe(token.idToken) : null;
  const jwtEmail = String(jwtPayload?.email || "").trim().toLowerCase();
  if (jwtEmail) {
    return matchesExpectedLmsIdentity(jwtEmail, exp);
  }
  const jwtUser = String(jwtPayload?.username || jwtPayload?.preferred_username || "")
    .trim()
    .toLowerCase();
  if (jwtUser) {
    return matchesExpectedLmsIdentity(jwtUser, exp);
  }
  const fallbackIdentity = token.email || token.username;
  return fallbackIdentity ? matchesExpectedLmsIdentity(fallbackIdentity, exp) : false;
}

function isTokenWithinValidWindow(token: CachedLmsFirebaseToken): boolean {
  if (!token.idToken) return false;
  let expiresAtMs = token.expiresAtMs;
  if (!Number.isFinite(expiresAtMs) || expiresAtMs <= 0) {
    const jwt = decodeJwtPayloadUnsafe(token.idToken);
    const expSec = Number(jwt?.exp || 0);
    if (Number.isFinite(expSec) && expSec > 0) {
      expiresAtMs = expSec * 1000;
    }
  }
  if (!Number.isFinite(expiresAtMs) || expiresAtMs <= 0) return false;
  return Date.now() < expiresAtMs - TOKEN_EXPIRY_SAFETY_MARGIN_MS;
}

const EXPLICIT_TOKEN_INVALID_CODE_RE =
  /\b(?:UNAUTHENTICATED|TOKEN_EXPIRED|INVALID_TOKEN|ID_TOKEN_EXPIRED)\b/i;

const EXPLICIT_TOKEN_INVALID_MSG_RE =
  /authentication\s+(?:token\s+is\s+missing|failed|required)|unauthenticated|\b(?:firebase\s+)?(?:id\s+)?token\b[^.\n]{0,40}\b(?:expired|invalid|missing|revoked|malformed)\b|\b(?:expired|invalid|revoked|missing)\s+(?:firebase\s+)?(?:id\s+)?token\b|decoding\s+firebase\s+id\s+token\s+failed|jwt\s+(?:expired|invalid|malformed|missing)|id-token-expired|failed\s+to\s+build\s+auth\s+user/i;

const PERMANENT_FIREBASE_REFRESH_ERROR_CODES = new Set([
  "TOKEN_EXPIRED",
  "USER_DISABLED",
  "USER_NOT_FOUND",
  "INVALID_REFRESH_TOKEN",
  "INVALID_GRANT",
  "PROJECT_NUMBER_MISMATCH",
  "INVALID_ID_TOKEN",
  "API_KEY_INVALID",
  "API_KEY_HTTP_REFERRER_BLOCKED",
  "API_KEY_SERVICE_BLOCKED",
  "INVALID_GRANT_TYPE",
  "MISSING_REFRESH_TOKEN",
]);

const TRANSIENT_FIREBASE_REFRESH_ERROR_CODES = new Set([
  "QUOTA_EXCEEDED",
  "TOO_MANY_ATTEMPTS_TRY_LATER",
  "RESOURCE_EXHAUSTED",
  "RATE_LIMIT_EXCEEDED",
  "UNAVAILABLE",
  "INTERNAL",
  "DEADLINE_EXCEEDED",
  "BACKEND_ERROR",
  "SERVICE_UNAVAILABLE",
]);

const TRANSIENT_DIRECT_AUTH_ERROR_CODES = new Set([
  "RESOURCE_EXHAUSTED",
  "QUOTA_EXCEEDED",
  "RATE_LIMIT_EXCEEDED",
  "UNAVAILABLE",
  "SERVICE_UNAVAILABLE",
  "INTERNAL",
  "INTERNAL_SERVER_ERROR",
  "BACKEND_ERROR",
  "DEADLINE_EXCEEDED",
]);

export function isFirebaseApiKeyErrorCode(code: string): boolean {
  return /^API_KEY_[A-Z0-9_]+$/.test(String(code || "").trim().toUpperCase());
}

function extractFirebaseApiKeyErrorCode(fbCode: string, parsed: any): string {
  if (isFirebaseApiKeyErrorCode(fbCode)) {
    return String(fbCode).trim().toUpperCase();
  }
  const details = Array.isArray(parsed?.error?.details) ? parsed.error.details : [];
  for (const d of details) {
    const reason = String(d?.reason || "").trim().toUpperCase();
    if (isFirebaseApiKeyErrorCode(reason)) return reason;
  }
  const rawJoined = [
    typeof parsed?.error === "string" ? parsed.error : "",
    parsed?.error?.message,
    parsed?.error_description,
  ]
    .filter(Boolean)
    .join(" ")
    .toUpperCase();
  const match = rawJoined.match(/\b(API_KEY_[A-Z0-9_]+)\b/);
  return match ? match[1] : "";
}

function isTransientDirectAuthPayload(status: number, fbCode: string, parsed: any): boolean {
  if (!Number.isFinite(status) || status === 0 || status === 429 || status >= 500) {
    return true;
  }
  const upperCode = String(fbCode || "").trim().toUpperCase();
  if (upperCode && TRANSIENT_DIRECT_AUTH_ERROR_CODES.has(upperCode)) {
    return true;
  }
  const statusStr = String(parsed?.error?.status || "").trim().toUpperCase();
  if (statusStr && TRANSIENT_DIRECT_AUTH_ERROR_CODES.has(statusStr)) {
    return true;
  }
  const details = Array.isArray(parsed?.error?.details) ? parsed.error.details : [];
  for (const d of details) {
    const reason = String(d?.reason || "").trim().toUpperCase();
    if (reason && TRANSIENT_DIRECT_AUTH_ERROR_CODES.has(reason)) {
      return true;
    }
  }
  const gqlErrors = Array.isArray(parsed?.errors) ? parsed.errors : [];
  for (const e of gqlErrors) {
    const extCode = String(e?.extensions?.code || e?.code || "").trim().toUpperCase();
    if (extCode && TRANSIENT_DIRECT_AUTH_ERROR_CODES.has(extCode)) {
      return true;
    }
  }
  return false;
}

const TEACHER_COMPATIBLE_JWT_ROLE_EXACT = new Set([
  "TEACHER",
  "INSTRUCTOR",
  "LECTURER",
  "MENTOR",
  "TA",
  "TEACHING_ASSISTANT",
  "ROLE_TEACHER",
  "ROLE_INSTRUCTOR",
  "ROLE_LECTURER",
  "ROLE_MENTOR",
  "ROLE_TA",
  "ROLE_TEACHING_ASSISTANT",
]);

const TEACHER_COMPATIBLE_JWT_ROLE_TOKENS = new Set([
  "TEACHER",
  "INSTRUCTOR",
  "LECTURER",
  "MENTOR",
  "TA",
]);

const ADMIN_COMPATIBLE_JWT_ROLE_TOKENS = new Set([
  "ADMIN",
  "SUPERADMIN",
  "ADMINISTRATOR",
  "MANAGER",
  "STAFF",
  "OPERATOR",
  "OPERATION",
  "OPERATIONS",
  "OPS",
  "CX",
  "CS",
  "CM",
  "CENTER",
  "CENTRE",
  "ACADEMIC",
  "EC",
  "OM",
  "LEAD",
  "HEAD",
  "DIRECTOR",
  "SYSTEM",
  "OWNER",
  "MOD",
  "MODERATOR",
]);

const JWT_OPAQUE_OBJECT_ID_RE = /^[0-9A-F]{24}$/i;
const JWT_OPAQUE_UUID_RE =
  /^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/i;

const NON_MAP_JWT_ROLE_OBJ_KEYS = new Set([
  "id",
  "_id",
  "roleid",
  "role_id",
  "code",
  "name",
  "role",
  "shortname",
  "type",
]);

/**
 * Recognizes unambiguous opaque MindX/MongoDB/UUID role identifiers:
 * - 24-hex MongoDB ObjectId (e.g. `"651bd18ee457f6ccb2397d9d"` on live MindX Firebase JWTs)
 * - Standard 36-char hyphenated UUID (`8-4-4-4-12` hex)
 * Never matches short hex English words (e.g. `"CAFE"`, `"DEAD"`, `"FACADE"`, `"DEADBEEF"`).
 */
export function isOpaqueJwtRoleId(roleStr: string): boolean {
  const trimmed = String(roleStr || "").trim();
  if (!trimmed) return false;
  return JWT_OPAQUE_OBJECT_ID_RE.test(trimmed) || JWT_OPAQUE_UUID_RE.test(trimmed);
}

export function extractNormalizedJwtRoles(
  jwtPayload: Record<string, unknown> | null | undefined
): { hasClaim: boolean; roles: string[] } {
  if (!jwtPayload || typeof jwtPayload !== "object") {
    return { hasClaim: false, roles: [] };
  }
  const hasClaim = jwtPayload.roles !== undefined || jwtPayload.role !== undefined;
  if (!hasClaim) {
    return { hasClaim: false, roles: [] };
  }

  const collected: string[] = [];
  const seen = new Set<string>();
  const pushNormalized = (raw: string) => {
    for (const part of raw.split(/[,;|]+/)) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const norm = isOpaqueJwtRoleId(trimmed)
        ? trimmed.toUpperCase()
        : trimmed.toUpperCase().replace(/[\s-]+/g, "_");
      if (!norm || seen.has(norm)) continue;
      seen.add(norm);
      collected.push(norm);
    }
  };
  const collectFromValue = (val: unknown, depth = 0) => {
    if (depth > 4) return;
    if (typeof val === "string") {
      pushNormalized(val);
      return;
    }
    if (Array.isArray(val)) {
      for (const item of val) {
        collectFromValue(item, depth + 1);
      }
      return;
    }
    if (val && typeof val === "object") {
      const obj = val as Record<string, unknown>;
      let matchedNamedField = false;
      for (const field of ["code", "name", "role", "shortName", "type"]) {
        const fv = obj[field];
        if (typeof fv === "string" && fv.trim()) {
          pushNormalized(fv);
          matchedNamedField = true;
        }
      }
      if (matchedNamedField) return;

      let matchedIdField = false;
      for (const field of ["id", "_id", "roleId", "role_id"]) {
        const fv = obj[field];
        if (typeof fv === "string" && fv.trim()) {
          pushNormalized(fv);
          matchedIdField = true;
        }
      }
      if (matchedIdField) return;

      for (const [k, v] of Object.entries(obj)) {
        if (!v) continue;
        const keyLower = k.trim().toLowerCase();
        if (typeof v === "boolean" || typeof v === "number") {
          if (!NON_MAP_JWT_ROLE_OBJ_KEYS.has(keyLower)) {
            pushNormalized(k);
          }
        } else if (typeof v === "string") {
          const trimmedVal = v.trim();
          if (!trimmedVal || /^(?:false|0|no)$/i.test(trimmedVal)) continue;
          if (/^(?:true|1|yes)$/i.test(trimmedVal)) {
            if (!NON_MAP_JWT_ROLE_OBJ_KEYS.has(keyLower)) {
              pushNormalized(k);
            }
          } else {
            pushNormalized(trimmedVal);
          }
        } else if (typeof v === "object") {
          collectFromValue(v, depth + 1);
        }
      }
    }
  };

  if (jwtPayload.roles !== undefined) {
    collectFromValue(jwtPayload.roles);
  }
  if (jwtPayload.role !== undefined) {
    collectFromValue(jwtPayload.role);
  }
  return { hasClaim: true, roles: collected };
}

function isTeacherCompatibleJwtRole(roleStr: string): boolean {
  const norm = String(roleStr || "").trim().toUpperCase();
  if (!norm) return false;
  if (TEACHER_COMPATIBLE_JWT_ROLE_EXACT.has(norm)) return true;
  const tokens = norm.split("_").filter(Boolean);
  if (tokens.some((t) => TEACHER_COMPATIBLE_JWT_ROLE_TOKENS.has(t))) return true;
  if (tokens.includes("TEACHING") && tokens.includes("ASSISTANT")) return true;
  return false;
}

function isAdminCompatibleJwtRole(roleStr: string): boolean {
  const norm = String(roleStr || "").trim().toUpperCase();
  if (!norm) return false;
  if (norm === "SUPER_ADMIN") return true;
  const tokens = norm.split("_").filter(Boolean);
  return tokens.some((t) => ADMIN_COMPATIBLE_JWT_ROLE_TOKENS.has(t));
}

/**
 * Unified Teacher/Admin JWT role & cross-role identity check shared across ALL FOUR
 * token-acceptance paths: Direct Auth, Firebase token refresh, disk token reload, and Playwright bootstrap.
 * - Keeps 100% compatibility with live MindX ADMIN JWTs that omit `roles`/`role`
 *   (`hasClaim === false` -> valid) AND live MindX TEACHER/ADMIN JWTs whose `roles` claim carries
 *   opaque 24-hex MongoDB ObjectIds (e.g. `["651bd18ee457f6ccb2397d9d"]`) or standard UUIDs
 *   (`namedRoles.length === 0 && opaqueRoleIds.length > 0` -> pass JWT stage, verified by identity + live LMS).
 * - Rejects explicitly present empty role claims (`roles: []`/`""`/`{}`/`{ teacher: false }`) and any
 *   non-empty named role set lacking a compatible role (including mixed `["<objectId>", "STUDENT"]` /
 *   `["<objectId>", "ADMIN"]` for TEACHER and `["<objectId>", "TEACHER"]` for ADMIN).
 * - Enforces symmetric cross-role identity collision guard when TEACHER and ADMIN accounts differ.
 */
export function validateJwtRoleClaimsForRole(
  role: LmsAuthRole,
  jwtPayload: Record<string, unknown> | null | undefined,
  primaryIdentity = ""
): { ok: true } | { ok: false; reason: string } {
  const effectiveIdentity =
    String(primaryIdentity || "").trim().toLowerCase() ||
    String(
      jwtPayload?.email || jwtPayload?.username || jwtPayload?.preferred_username || ""
    )
      .trim()
      .toLowerCase();
  const displayIdentity = effectiveIdentity || "<unknown>";
  const extractedJwtRoles = extractNormalizedJwtRoles(jwtPayload);

  const adminCreds = resolveLmsCredentialsForRole("ADMIN");
  const teacherCreds = resolveLmsCredentialsForRole("TEACHER");
  const expectedAdminUsername = String(adminCreds.username || "").trim();
  const expectedTeacherUsername = String(teacherCreds.username || "").trim();
  const adminDiffersFromTeacher =
    Boolean(expectedAdminUsername && expectedTeacherUsername) &&
    !matchesExpectedLmsIdentity(expectedAdminUsername, expectedTeacherUsername);

  if (role === "ADMIN") {
    if (
      effectiveIdentity &&
      adminDiffersFromTeacher &&
      !matchesExpectedLmsIdentity(effectiveIdentity, expectedAdminUsername) &&
      matchesExpectedLmsIdentity(effectiveIdentity, expectedTeacherUsername)
    ) {
      return {
        ok: false,
        reason: `[Auth Role Mismatch] Token Admin ("${displayIdentity}") trùng tài khoản Giáo viên ("${expectedTeacherUsername}").`,
      };
    }
  } else {
    if (
      effectiveIdentity &&
      adminDiffersFromTeacher &&
      !matchesExpectedLmsIdentity(effectiveIdentity, expectedTeacherUsername) &&
      matchesExpectedLmsIdentity(effectiveIdentity, expectedAdminUsername)
    ) {
      return {
        ok: false,
        reason: `[Auth Role Mismatch] Token Giáo viên ("${displayIdentity}") trùng tài khoản Admin ("${expectedAdminUsername}").`,
      };
    }
  }

  if (extractedJwtRoles.hasClaim) {
    if (extractedJwtRoles.roles.length === 0) {
      return {
        ok: false,
        reason:
          role === "ADMIN"
            ? `[Auth Role Mismatch] Token Admin "${displayIdentity}" không mang vai trò quản trị hợp lệ (roles=[]).`
            : `[Auth Role Mismatch] Token Giáo viên "${displayIdentity}" không mang vai trò giáo viên hợp lệ (roles=[]).`,
      };
    }

    const namedRoles: string[] = [];
    const opaqueRoleIds: string[] = [];
    for (const r of extractedJwtRoles.roles) {
      if (isOpaqueJwtRoleId(r)) {
        opaqueRoleIds.push(r);
      } else {
        namedRoles.push(r);
      }
    }

    if (namedRoles.length > 0) {
      const hasCompatibleNamedRole =
        role === "ADMIN"
          ? namedRoles.some((r) => isAdminCompatibleJwtRole(r))
          : namedRoles.some((r) => isTeacherCompatibleJwtRole(r));
      if (!hasCompatibleNamedRole) {
        return {
          ok: false,
          reason:
            role === "ADMIN"
              ? `[Auth Role Mismatch] Token Admin "${displayIdentity}" không mang vai trò quản trị hợp lệ (roles=[${extractedJwtRoles.roles.join(", ")}]).`
              : `[Auth Role Mismatch] Token Giáo viên "${displayIdentity}" không mang vai trò giáo viên hợp lệ (roles=[${extractedJwtRoles.roles.join(", ")}]).`,
        };
      }
    }
    // Else: namedRoles.length === 0 && opaqueRoleIds.length > 0 -> opaque MindX role ID(s) pass JWT claim stage;
    // identity checks + live LMS verification (`verifyDirectAuthTokenAgainstLmsUnlocked`) validate actual access.
  }

  return { ok: true };
}

function isCachedTokenRoleValid(
  role: LmsAuthRole,
  token: Pick<CachedLmsFirebaseToken, "idToken" | "email" | "username">
): boolean {
  const idToken = String(token.idToken || "").trim();
  if (!idToken) return true;
  const jwtPayload = decodeJwtPayloadUnsafe(idToken);
  const primaryIdentity =
    String(
      jwtPayload?.email ||
        jwtPayload?.username ||
        jwtPayload?.preferred_username ||
        token.email ||
        token.username ||
        ""
    )
      .trim()
      .toLowerCase();
  return validateJwtRoleClaimsForRole(role, jwtPayload, primaryIdentity).ok;
}

/**
 * 3-way LMS HTTP/GraphQL error classifier:
 * - `TOKEN_EXPIRED_OR_INVALID`: HTTP 401; GraphQL `UNAUTHENTICATED`/`TOKEN_EXPIRED`/`INVALID_TOKEN`/`ID_TOKEN_EXPIRED`
 *   or explicit token-expired/invalid/revoked/missing/jwt-expired/failed-to-build-auth-user messages;
 *   HTTP 403 ONLY when the response body explicitly states token expired/invalid/revoked/unauthenticated.
 * - `PERMISSION_FORBIDDEN`: HTTP 403 or GraphQL `FORBIDDEN` without explicit token-invalid/expired keywords
 *   (NEVER triggers token refresh/re-login and NEVER deletes cached token on disk).
 * - `TRANSIENT_NETWORK`: HTTP 429 / 5xx / 0 (NEVER deletes cached token on disk).
 */
export function classifyLmsHttpResponseError(
  status: number,
  bodyObj: any
): LmsResponseErrorClass {
  if (!Number.isFinite(status) || status === 0 || status === 429 || status >= 500) {
    return "TRANSIENT_NETWORK";
  }
  if (status === 401) {
    return "TOKEN_EXPIRED_OR_INVALID";
  }

  const errors = Array.isArray(bodyObj?.errors) ? bodyObj.errors : [];
  const gqlCodes = errors.map((e: any) => String(e?.extensions?.code || "")).join(" ");
  const gqlMsgs = errors.map((e: any) => String(e?.message || "")).join(" ");

  const topCodes =
    bodyObj && typeof bodyObj === "object"
      ? [
          bodyObj.code,
          bodyObj.errorCode,
          typeof bodyObj.error === "object" ? bodyObj.error?.code : "",
        ]
          .filter(Boolean)
          .map(String)
          .join(" ")
      : "";
  const topMsgs =
    typeof bodyObj === "string"
      ? bodyObj
      : bodyObj && typeof bodyObj === "object"
        ? [
            bodyObj.message,
            typeof bodyObj.error === "string" ? bodyObj.error : bodyObj.error?.message,
            bodyObj.detail,
          ]
            .filter(Boolean)
            .map(String)
            .join(" ")
        : "";

  const allCodes = `${gqlCodes} ${topCodes}`.trim();
  const allMsgs = `${gqlMsgs} ${topMsgs}`.trim();

  if (status === 403) {
    if (
      EXPLICIT_TOKEN_INVALID_CODE_RE.test(allCodes) ||
      EXPLICIT_TOKEN_INVALID_MSG_RE.test(allMsgs)
    ) {
      return "TOKEN_EXPIRED_OR_INVALID";
    }
    return "PERMISSION_FORBIDDEN";
  }

  if (errors.length > 0) {
    if (
      EXPLICIT_TOKEN_INVALID_CODE_RE.test(gqlCodes) ||
      EXPLICIT_TOKEN_INVALID_MSG_RE.test(gqlMsgs)
    ) {
      return "TOKEN_EXPIRED_OR_INVALID";
    }
    if (/\bFORBIDDEN\b/i.test(gqlCodes)) {
      return "PERMISSION_FORBIDDEN";
    }
    if (/\bunauthorized\b/i.test(gqlMsgs)) {
      return "TOKEN_EXPIRED_OR_INVALID";
    }
    if (/\b(?:forbidden|access\s+denied|permission\s+denied)\b/i.test(gqlMsgs)) {
      return "PERMISSION_FORBIDDEN";
    }
    return "OTHER";
  }

  if (status >= 200 && status < 300) {
    return "NONE";
  }
  return "OTHER";
}

function parseStrictFirebaseCodeToken(
  raw: unknown,
  allowLowerSnakeFull: boolean = false
): string {
  const str = String(raw || "").trim();
  if (!str) return "";
  const firstRaw = str.split(/[\s:]+/)[0].trim();
  if (
    firstRaw &&
    /^[A-Z][A-Z0-9_]{2,}$/.test(firstRaw) &&
    (firstRaw.includes("_") || firstRaw === str)
  ) {
    return firstRaw;
  }
  if (
    allowLowerSnakeFull &&
    /^[a-z][a-z0-9_]{2,}$/.test(str) &&
    str.includes("_")
  ) {
    return str.toUpperCase();
  }
  return "";
}

export function extractFirebaseErrorCode(parsed: any): string {
  // Priority 1: Structured RPC ErrorInfo `details[].reason` (e.g. `API_KEY_INVALID`, `USER_DISABLED`)
  if (Array.isArray(parsed?.error?.details)) {
    for (const d of parsed.error.details) {
      const hit = parseStrictFirebaseCodeToken(d?.reason);
      if (hit) return hit;
    }
    for (const d of parsed.error.details) {
      const hit = parseStrictFirebaseCodeToken(d?.message);
      if (hit) return hit;
    }
  }

  // Priority 2: Firebase `error.errors[]` entries (`message` before generic lowercase `reason`)
  if (Array.isArray(parsed?.error?.errors)) {
    for (const e of parsed.error.errors) {
      const hit = parseStrictFirebaseCodeToken(e?.message);
      if (hit) return hit;
    }
    for (const e of parsed.error.errors) {
      const hit = parseStrictFirebaseCodeToken(e?.reason);
      if (hit) return hit;
    }
  }

  // Priority 3: Top-level `error.message` & `error_description` (strict raw uppercase codes only — never English prose)
  for (const raw of [parsed?.error?.message, parsed?.error_description]) {
    const hit = parseStrictFirebaseCodeToken(raw);
    if (hit) return hit;
  }

  // Priority 4: OAuth2 string `error` (e.g. `"invalid_grant"` or `"TOKEN_EXPIRED"`)
  if (typeof parsed?.error === "string") {
    const hit = parseStrictFirebaseCodeToken(parsed.error, true);
    if (hit) return hit;
  }

  // Priority 5: Known English prose Google API key message when structured `details` is omitted
  const rawMessageStr = String(parsed?.error?.message || "");
  if (/\bapi\s+key\s+not\s+valid\b/i.test(rawMessageStr)) {
    return "API_KEY_INVALID";
  }

  // Priority 6: Generic RPC `error.status` fallback (checked last so specific reasons always win)
  return parseStrictFirebaseCodeToken(parsed?.error?.status);
}

/**
 * Returns `true` ONLY for allowlisted permanent / self-healable Firebase `securetoken` errors:
 * - Explicit dead/revoked token codes (`TOKEN_EXPIRED`, `USER_DISABLED`, `USER_NOT_FOUND`,
 *   `INVALID_REFRESH_TOKEN`, `INVALID_GRANT`, `PROJECT_NUMBER_MISMATCH`, `INVALID_ID_TOKEN`,
 *   `INVALID_GRANT_TYPE`, `MISSING_REFRESH_TOKEN`)
 * - Explicit API key error codes (`API_KEY_*`, e.g. `API_KEY_INVALID`, `API_KEY_HTTP_REFERRER_BLOCKED`,
 *   `API_KEY_SERVICE_BLOCKED`, including when wrapped under `error.status === "PERMISSION_DENIED"`).
 * Strictly returns `false` (TRANSIENT — NEVER delete cached token, NEVER trigger Playwright fallback) for:
 * - network errors (`status === 0`), `status === 429`, `status >= 500`
 * - opaque non-JSON HTML/text proxy/WAF replies (`parsed === null`)
 * - explicit transient Firebase/RPC codes (`QUOTA_EXCEEDED`, `TOO_MANY_ATTEMPTS_TRY_LATER`,
 *   `RESOURCE_EXHAUSTED`, `RATE_LIMIT_EXCEEDED`, `UNAVAILABLE`, `INTERNAL`, `DEADLINE_EXCEEDED`,
 *   `BACKEND_ERROR`, `SERVICE_UNAVAILABLE`)
 * - generic `PERMISSION_DENIED` (without specific `API_KEY_*` reason), `FORBIDDEN`, and any
 *   unknown/unlisted 400/401/403 error code.
 */
export function isPermanentFirebaseRefreshError(status: number, parsed: any): boolean {
  if (!Number.isFinite(status) || status === 0 || status === 429 || status >= 500) {
    return false;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return false;
  }

  const code = extractFirebaseErrorCode(parsed);
  if (code && TRANSIENT_FIREBASE_REFRESH_ERROR_CODES.has(code)) {
    return false;
  }

  const details = Array.isArray(parsed?.error?.details) ? parsed.error.details : [];
  for (const d of details) {
    const reason = String(d?.reason || "").trim().toUpperCase();
    if (reason && TRANSIENT_FIREBASE_REFRESH_ERROR_CODES.has(reason)) {
      return false;
    }
  }

  const statusCodeStr = String(parsed?.error?.status || "").trim().toUpperCase();
  if (statusCodeStr && TRANSIENT_FIREBASE_REFRESH_ERROR_CODES.has(statusCodeStr)) {
    return false;
  }

  const rawJoined = [
    typeof parsed?.error === "string" ? parsed.error : "",
    parsed?.error?.message,
    parsed?.error_description,
  ]
    .filter(Boolean)
    .join(" ")
    .toUpperCase();
  for (const trans of TRANSIENT_FIREBASE_REFRESH_ERROR_CODES) {
    if (new RegExp(`\\b${trans}\\b`).test(rawJoined)) {
      return false;
    }
  }

  if (code && (PERMANENT_FIREBASE_REFRESH_ERROR_CODES.has(code) || isFirebaseApiKeyErrorCode(code))) {
    return true;
  }
  for (const d of details) {
    const reason = String(d?.reason || "").trim().toUpperCase();
    if (
      reason &&
      (PERMANENT_FIREBASE_REFRESH_ERROR_CODES.has(reason) || isFirebaseApiKeyErrorCode(reason))
    ) {
      return true;
    }
  }
  for (const perm of PERMANENT_FIREBASE_REFRESH_ERROR_CODES) {
    if (new RegExp(`\\b${perm}\\b`).test(rawJoined)) {
      return true;
    }
  }
  if (/\bAPI_KEY_[A-Z0-9_]+\b/.test(rawJoined)) {
    return true;
  }

  return false;
}

/**
 * Extracts MindX's production public Firebase Web API key from HTML/JS bundle text,
 * prioritizing `mindx-edu-prod` over `dev`/`staging` Firebase projects embedded in the same bundle.
 */
export function extractFirebaseApiKeyFromBundleText(text: string): string {
  const src = String(text || "");
  if (!src) return "";
  const scored: Array<{ key: string; score: number }> = [];
  const apiKeyRe = /apiKey\s*[:=]\s*["'](AIza[0-9A-Za-z_-]{20,50})["']/g;
  let match: RegExpExecArray | null;
  while ((match = apiKeyRe.exec(src)) !== null) {
    const key = match[1];
    const minStart = Math.max(0, match.index - 260);
    const maxEnd = Math.min(src.length, match.index + match[0].length + 340);
    // Clip context to the enclosing `{ ... }` config object so neighboring dev/prod configs never bleed!
    const prevOpenBrace = src.lastIndexOf("{", match.index);
    const prevCloseBrace = src.lastIndexOf("}", match.index);
    const start =
      prevOpenBrace >= minStart && prevOpenBrace > prevCloseBrace
        ? prevOpenBrace
        : Math.max(minStart, prevCloseBrace >= 0 ? prevCloseBrace + 1 : minStart);
    const nextCloseBrace = src.indexOf("}", match.index + match[0].length);
    const nextOpenBrace = src.indexOf("{", match.index + match[0].length);
    let end = maxEnd;
    if (nextCloseBrace !== -1 && nextCloseBrace < end) {
      end = nextCloseBrace + 1;
    }
    if (nextOpenBrace !== -1 && nextOpenBrace < end) {
      end = nextOpenBrace;
    }
    const ctx = src.slice(start, end).toLowerCase();
    let score = 10;
    if (ctx.includes("mindx-edu-prod")) {
      score = 100;
    } else if (
      (ctx.includes("authdomain") || ctx.includes("projectid") || ctx.includes("firebaseapp")) &&
      ctx.includes("prod") &&
      !ctx.includes("dev") &&
      !ctx.includes("staging")
    ) {
      score = 80;
    } else if (
      (ctx.includes("authdomain") || ctx.includes("projectid") || ctx.includes("firebaseapp")) &&
      !ctx.includes("mindx-edu-dev") &&
      !ctx.includes("-dev.firebaseapp")
    ) {
      score = 50;
    } else if (ctx.includes("mindx-edu-dev") || ctx.includes("-dev.firebaseapp")) {
      score = 5;
    }
    scored.push({ key, score });
  }
  if (scored.length > 0) {
    scored.sort((a, b) => b.score - a.score);
    return scored[0].key;
  }
  const fallbackMatch = src.match(/\b(AIza[0-9A-Za-z_-]{30,45})\b/);
  return fallbackMatch?.[1] || "";
}

function decodePublicBundleBody(
  resp: LmsHttpTransportResponse,
  maxOutputLength = 10 * 1024 * 1024
): string {
  const ce = getHeaderSingle(resp.headers, "content-encoding").trim().toLowerCase();
  let buf = resp.body;
  if (ce.includes("gzip")) {
    buf = zlib.gunzipSync(buf, { maxOutputLength });
  } else if (ce.includes("br")) {
    buf = zlib.brotliDecompressSync(buf, { maxOutputLength });
  } else if (ce.includes("deflate")) {
    buf = zlib.inflateSync(buf, { maxOutputLength });
  }
  return buf.toString("utf8");
}

/**
 * Fetches MindX's public Firebase Web API key once from `https://lms.mindx.edu.vn` /
 * `https://base.mindx.edu.vn` (and linked same-origin JS bundles) and caches it in memory.
 */
export async function fetchPublicMindxFirebaseApiKey(): Promise<string> {
  ensureQueueNotStopped();
  if (globalForLmsHttp.__mindxLmsPublicFirebaseApiKey) {
    return globalForLmsHttp.__mindxLmsPublicFirebaseApiKey;
  }
  if (globalForLmsHttp.__mindxLmsPublicFirebaseApiKeyInFlight) {
    return await globalForLmsHttp.__mindxLmsPublicFirebaseApiKeyInFlight;
  }

  const job = (async () => {
    const explicitBaseWebUrl = process.env.MINDX_BASE_WEB_URL?.trim();
    const baseWebUrl = (explicitBaseWebUrl || "https://base.mindx.edu.vn/").trim();
    const lmsWebUrl = `${normalizeLmsBaseOrigin(config.lmsUrl)}/`;
    // Prefer `lms.mindx.edu.vn` (gzip-compressed ~787KB, ~1.6s) before `base.mindx.edu.vn` (~4.2MB uncompressed, 8-12s),
    // unless `MINDX_BASE_WEB_URL` is explicitly overridden by environment config.
    const candidatePages = Array.from(
      new Set(explicitBaseWebUrl ? [baseWebUrl, lmsWebUrl] : [lmsWebUrl, baseWebUrl])
    );
    let hadTransientError = false;
    let lastTransientDetail = "";
    let lastTransientStatus: number | undefined;

    for (const pageUrl of candidatePages) {
      ensureQueueNotStopped();
      let pageResp: LmsHttpTransportResponse;
      try {
        pageResp = await mindxNodeHttpRequest({
          url: pageUrl,
          method: "GET",
          headers: {
            Accept: "text/html,application/javascript,*/*",
            "Accept-Encoding": "gzip, deflate",
          },
          timeoutMs: 12000,
          maxBytes: 4 * 1024 * 1024,
          useKeepAlive: true,
        });
      } catch (err) {
        if (isQueueStoppedError(err)) throw err;
        if (isTransientLmsNetworkError(err)) {
          hadTransientError = true;
          lastTransientDetail = err instanceof Error ? err.message : String(err);
        }
        continue;
      }
      if (pageResp.status === 0 || pageResp.status === 429 || pageResp.status >= 500) {
        hadTransientError = true;
        lastTransientStatus = pageResp.status;
        lastTransientDetail = `HTTP ${pageResp.status}`;
        continue;
      }
      if (pageResp.status < 200 || pageResp.status >= 300) continue;
      let html = "";
      try {
        html = decodePublicBundleBody(pageResp, 4 * 1024 * 1024);
      } catch {
        continue;
      }
      const inlineKey = extractFirebaseApiKeyFromBundleText(html);
      if (inlineKey) {
        globalForLmsHttp.__mindxLmsPublicFirebaseApiKey = inlineKey;
        return inlineKey;
      }

      const scriptSrcs = Array.from(
        html.matchAll(/<script[^>]+src=["']([^"']+)["']/gi),
        (m) => String(m[1] || "").trim()
      )
        .filter((s) => Boolean(s) && !/google|gtag|analytics|facebook|hotjar|sentry/i.test(s))
        .slice(0, 4);

      let pageOrigin = "";
      try {
        pageOrigin = new URL(pageUrl).origin;
      } catch {
        pageOrigin = "";
      }

      for (const src of scriptSrcs) {
        ensureQueueNotStopped();
        let scriptUrl = "";
        try {
          scriptUrl = new URL(src, pageUrl).toString();
        } catch {
          continue;
        }
        try {
          const parsedScript = new URL(scriptUrl);
          const sameOrigin = Boolean(pageOrigin && parsedScript.origin === pageOrigin);
          const isMindxHost =
            parsedScript.hostname.toLowerCase() === "mindx.edu.vn" ||
            parsedScript.hostname.toLowerCase().endsWith(".mindx.edu.vn");
          if (!sameOrigin && !isMindxHost) continue;
        } catch {
          continue;
        }
        try {
          const jsResp = await mindxNodeHttpRequest({
            url: scriptUrl,
            method: "GET",
            headers: {
              Accept: "application/javascript,*/*",
              "Accept-Encoding": "gzip, deflate",
            },
            timeoutMs: 25000,
            maxBytes: 10 * 1024 * 1024,
            useKeepAlive: true,
          });
          if (jsResp.status === 0 || jsResp.status === 429 || jsResp.status >= 500) {
            hadTransientError = true;
            lastTransientStatus = jsResp.status;
            lastTransientDetail = `HTTP ${jsResp.status}`;
            continue;
          }
          if (jsResp.status < 200 || jsResp.status >= 300) continue;
          const jsText = decodePublicBundleBody(jsResp, 10 * 1024 * 1024);
          const found = extractFirebaseApiKeyFromBundleText(jsText);
          if (found) {
            globalForLmsHttp.__mindxLmsPublicFirebaseApiKey = found;
            return found;
          }
        } catch (err) {
          if (isQueueStoppedError(err)) throw err;
          if (isTransientLmsNetworkError(err)) {
            hadTransientError = true;
            lastTransientDetail = err instanceof Error ? err.message : String(err);
          }
          continue;
        }
      }
    }
    if (hadTransientError) {
      const transErr: any = new Error(
        `[Direct Auth Transient] Lỗi tạm thời khi tải Firebase Web API key từ MindX (${
          lastTransientDetail || "transient network error"
        }).`
      );
      transErr.isTransientDirectAuthError = true;
      if (typeof lastTransientStatus === "number" && lastTransientStatus > 0) {
        transErr.httpStatus = lastTransientStatus;
      }
      throw transErr;
    }
    return "";
  })();

  globalForLmsHttp.__mindxLmsPublicFirebaseApiKeyInFlight = job;
  try {
    return await job;
  } finally {
    if (globalForLmsHttp.__mindxLmsPublicFirebaseApiKeyInFlight === job) {
      globalForLmsHttp.__mindxLmsPublicFirebaseApiKeyInFlight = null;
    }
  }
}

export const READ_FIREBASE_IDB_SCRIPT = `(() => {
  return new Promise((resolve) => {
    try {
      var pickRecord = function(rec) {
        if (!rec || typeof rec !== "object") return null;
        var v = rec.value && typeof rec.value === "object" ? rec.value : rec;
        var stm = v.stsTokenManager && typeof v.stsTokenManager === "object" ? v.stsTokenManager : v;
        var idToken = String(stm.accessToken || v.accessToken || v.idToken || "").trim();
        var refreshToken = String(stm.refreshToken || v.refreshToken || "").trim();
        var expRaw = Number(stm.expirationTime || v.expirationTime || 0);
        var apiKey = String(v.apiKey || "").trim();
        if (!apiKey && typeof rec.fbase_key === "string") {
          var m = rec.fbase_key.match(/^firebase:authUser:([^:]+):/);
          if (m && m[1]) apiKey = m[1];
        }
        var email = String(v.email || "").trim().toLowerCase();
        var uid = String(v.uid || "").trim();
        if (!idToken && !refreshToken) return null;
        return {
          idToken: idToken,
          refreshToken: refreshToken,
          firebaseApiKey: apiKey,
          expiresAtMs: expRaw,
          email: email,
          uid: uid
        };
      };
      var req = window.indexedDB.open("firebaseLocalStorageDb");
      req.onerror = function() { resolve([]); };
      req.onsuccess = function(ev) {
        try {
          var db = ev.target.result;
          if (!db.objectStoreNames || !db.objectStoreNames.contains("firebaseLocalStorage")) {
            try { db.close(); } catch (e) {}
            resolve([]);
            return;
          }
          var tx = db.transaction(["firebaseLocalStorage"], "readonly");
          var store = tx.objectStore("firebaseLocalStorage");
          var getAll = store.getAll();
          getAll.onerror = function() { try { db.close(); } catch (e) {} resolve([]); };
          getAll.onsuccess = function() {
            var rows = Array.isArray(getAll.result) ? getAll.result : [];
            var out = [];
            for (var i = 0; i < rows.length; i++) {
              var cand = pickRecord(rows[i]);
              if (cand) out.push(cand);
            }
            try { db.close(); } catch (e) {}
            resolve(out);
          };
        } catch (err) {
          resolve([]);
        }
      };
    } catch (e) {
      resolve([]);
    }
  });
})()`;

export function selectBestFirebaseIdbCandidate(
  rawList: unknown,
  expectedUsername?: string,
  capturedAuthHeader?: string
): { picked: any | null; mismatchedEmails: string[] } {
  const expected = String(expectedUsername || "").trim();
  const list = Array.isArray(rawList)
    ? rawList
    : rawList && typeof rawList === "object"
      ? [rawList]
      : [];
  if (list.length === 0) return { picked: null, mismatchedEmails: [] };
  const scored = list
    .filter((c: any) => c && typeof c === "object")
    .map((cand: any) => {
      const jp = cand.idToken ? decodeJwtPayloadUnsafe(String(cand.idToken)) : null;
      const candEmail = String(jp?.email || cand.email || "")
        .trim()
        .toLowerCase();
      const matchesHeader = Boolean(
        capturedAuthHeader &&
          cand.idToken &&
          String(cand.idToken).trim() === capturedAuthHeader
      );
      const matchesExpected = expected
        ? Boolean(candEmail && matchesExpectedLmsIdentity(candEmail, expected))
        : true;
      return { cand, candEmail, matchesHeader, matchesExpected };
    });

  if (expected) {
    const matched =
      scored.find((s) => s.matchesExpected && s.matchesHeader && s.cand.refreshToken) ||
      scored.find((s) => s.matchesExpected && s.cand.refreshToken) ||
      scored.find((s) => s.matchesExpected);
    if (matched) {
      return { picked: matched.cand, mismatchedEmails: [] };
    }
    const mismatchedEmails = scored
      .map((s) => s.candEmail)
      .filter((em) => Boolean(em));
    if (mismatchedEmails.length === 0 && scored.length === 1) {
      return { picked: scored[0].cand, mismatchedEmails: [] };
    }
    return { picked: null, mismatchedEmails };
  }

  const anyBest =
    scored.find((s) => s.matchesHeader && s.cand.refreshToken) ||
    scored.find((s) => s.cand.refreshToken) ||
    scored[0];
  return { picked: anyBest?.cand || null, mismatchedEmails: [] };
}

function buildLmsSearchCandidatesPure(classCode: string): string[] {
  const code = String(classCode || "").trim().toUpperCase();
  if (!code) return [];
  const out: string[] = [];
  const add = (candidate: string) => {
    const clean = String(candidate || "").trim().toUpperCase();
    if (!clean || clean === "HB" || clean === "VT" || clean.length < 4) return;
    if (!out.includes(clean)) out.push(clean);
  };
  add(code);
  const withoutHb = code.replace(/-HB$/i, "");
  add(withoutHb);
  for (const base of [code, withoutHb]) {
    add(base.replace(/^VT-(?:C4K-|ROB-|KIND-)?/i, ""));
    add(base.replace(/^VT-/i, ""));
    const dashParts = base.split("-").filter(Boolean);
    add(dashParts[dashParts.length - 1] || "");
  }
  return out;
}

export class LmsHttpClient {
  private readonly lmsApiUrl: string;

  constructor(lmsApiUrl?: string) {
    this.lmsApiUrl = (lmsApiUrl || DEFAULT_MINDX_LMS_API_URL).trim();
  }

  private resolveSecureTokenUrl(apiKey: string): string {
    const customBase = process.env.MINDX_FIREBASE_SECURETOKEN_URL?.trim();
    if (customBase) {
      const sep = customBase.includes("?") ? "&" : "?";
      return `${customBase}${sep}key=${encodeURIComponent(apiKey)}`;
    }
    return `https://securetoken.googleapis.com/v1/token?key=${encodeURIComponent(apiKey)}`;
  }

  private resolveFirebaseIdentityUrl(
    action: "accounts:signInWithPassword" | "accounts:signInWithCustomToken",
    apiKey: string
  ): string {
    const customBase = (
      process.env.MINDX_FIREBASE_IDENTITY_BASE_URL?.trim() || DEFAULT_FIREBASE_IDENTITY_BASE_URL
    ).replace(/\/+$/, "");
    return `${customBase}/${action}?key=${encodeURIComponent(apiKey)}`;
  }

  private resolveBaseApiUrl(): string {
    return (process.env.MINDX_BASE_API_URL?.trim() || DEFAULT_MINDX_BASE_API_URL).trim();
  }

  private getAuthInFlightMap(): Map<LmsAuthRole, Promise<CachedLmsFirebaseToken>> {
    if (!globalForLmsHttp.__mindxLmsAuthInFlightByRole) {
      globalForLmsHttp.__mindxLmsAuthInFlightByRole = new Map();
    }
    return globalForLmsHttp.__mindxLmsAuthInFlightByRole;
  }

  private getRefreshMap(): Map<LmsAuthRole, Promise<CachedLmsFirebaseToken>> {
    if (!globalForLmsHttp.__mindxLmsRefreshInFlightByRole) {
      globalForLmsHttp.__mindxLmsRefreshInFlightByRole = new Map();
    }
    return globalForLmsHttp.__mindxLmsRefreshInFlightByRole;
  }

  private getBootstrapMap(): Map<LmsAuthRole, Promise<CachedLmsFirebaseToken>> {
    if (!globalForLmsHttp.__mindxLmsBootstrapInFlightByRole) {
      globalForLmsHttp.__mindxLmsBootstrapInFlightByRole = new Map();
    }
    return globalForLmsHttp.__mindxLmsBootstrapInFlightByRole;
  }

  private createDirectAuthProtocolFallbackError(message: string, secrets: string[] = []): Error {
    const err: any = new Error(redactSecrets(`[Direct Auth Fallback] ${message}`, secrets));
    err.isDirectAuthProtocolFallback = true;
    return err;
  }

  private createDefinitiveDirectAuthError(message: string, secrets: string[] = []): Error {
    const prefixed = /^\[Auth(?: Role Mismatch| Error)\]/i.test(message)
      ? message
      : `[Auth Error] ${message}`;
    const err: any = new Error(redactSecrets(prefixed, secrets));
    err.isDefinitiveDirectAuthError = true;
    return err;
  }

  private createTransientDirectAuthError(
    message: string,
    secrets: string[] = [],
    httpStatus?: number
  ): Error {
    const err: any = new Error(redactSecrets(`[Direct Auth Transient] ${message}`, secrets));
    err.isTransientDirectAuthError = true;
    if (typeof httpStatus === "number" && Number.isFinite(httpStatus) && httpStatus > 0) {
      err.httpStatus = httpStatus;
    }
    return err;
  }

  /**
   * Unified per-role single-flight auth transition coordinator.
   * Coordinates refresh, Direct Auth, and Playwright bootstrap across `__mindxLmsAuthInFlightByRole`,
   * `__mindxLmsRefreshInFlightByRole`, and `__mindxLmsBootstrapInFlightByRole` with anti-stale-overwrite
   * checks and zero re-entrancy deadlock (all internal workers run strictly unlocked).
   */
  private async runWithRoleAuthLock(
    role: LmsAuthRole,
    kind: "refresh" | "bootstrap" | "auth",
    options: {
      failedIdToken?: string;
      staleCheckEpoch?: number;
      adoptNewerTokenIfAvailable?: boolean;
      noPlaywrightBootstrap?: boolean;
      allowDirectAuth?: boolean;
    },
    fn: (startEpoch: number) => Promise<CachedLmsFirebaseToken>
  ): Promise<CachedLmsFirebaseToken> {
    const authMap = this.getAuthInFlightMap();
    const refreshMap = this.getRefreshMap();
    const bootstrapMap = this.getBootstrapMap();
    const expectedCreds = resolveLmsCredentialsForRole(role);
    const allowAdopt = options.adoptNewerTokenIfAvailable !== false;
    let retriedAfterBootstrapRequired = false;

    const canAdoptToken = (cand: CachedLmsFirebaseToken | null): cand is CachedLmsFirebaseToken => {
      if (!allowAdopt || !cand) return false;
      if (!doesTokenMatchExpectedUsername(cand, expectedCreds.username)) return false;
      if (!isCachedTokenRoleValid(role, cand)) return false;
      if (!isTokenWithinValidWindow(cand)) return false;
      if (options.failedIdToken && cand.idToken === options.failedIdToken) return false;
      return true;
    };

    while (true) {
      ensureQueueNotStopped();
      if (kind === "refresh") {
        const existingRefresh = refreshMap.get(role);
        if (existingRefresh) {
          return await existingRefresh;
        }
      } else if (kind === "bootstrap") {
        const existingBoot = bootstrapMap.get(role);
        if (existingBoot) {
          return await existingBoot;
        }
      } else {
        const existingAuth = authMap.get(role);
        if (existingAuth) {
          try {
            return await existingAuth;
          } catch (existingErr) {
            const canRetryAuthLocally =
              !options.noPlaywrightBootstrap ||
              (Boolean(options.allowDirectAuth) && !retriedAfterBootstrapRequired);
            if (
              canRetryAuthLocally &&
              (isLmsTokenBootstrapRequiredError(existingErr) ||
                (existingErr as any)?.isPermanentRefreshError === true)
            ) {
              // In-flight caller could not bootstrap (e.g. `noPlaywrightBootstrap: true` without `allowDirectAuth`);
              // this caller permits Direct Auth / Playwright -> loop and acquire the lock cleanly.
              retriedAfterBootstrapRequired = true;
              continue;
            }
            if (
              options.noPlaywrightBootstrap &&
              (existingErr as any)?.isPermanentRefreshError === true
            ) {
              throw new Error(
                `${LMS_TOKEN_BOOTSTRAP_REQUIRED_PREFIX} Không gia hạn được Firebase token LMS (${role}) ở chế độ thuần API; cần đăng nhập lại trong hàng đợi.`
              );
            }
            throw existingErr;
          }
        }
      }

      const activeOther = authMap.get(role);
      if (activeOther) {
        try {
          const settled = await activeOther;
          if (canAdoptToken(settled)) {
            return settled;
          }
        } catch (otherErr) {
          if (
            isQueueStoppedError(otherErr) ||
            isLmsAuthFailureError(otherErr) ||
            isLmsTransientAuthError(otherErr)
          ) {
            throw otherErr;
          }
          // Prior different-kind transition failed (e.g. refresh failed before bootstrap) -> loop and take lock
        }
        continue;
      }

      // Re-check disk before acquiring work: if a concurrent transition already bumped epoch / replaced failedIdToken
      // with a newer valid token, adopt it immediately instead of running redundant refresh/login!
      const currentEpoch = getTokenEpoch(role);
      const hasStaleSignal =
        Boolean(options.failedIdToken) ||
        (typeof options.staleCheckEpoch === "number" && currentEpoch > options.staleCheckEpoch);
      if (allowAdopt && hasStaleSignal) {
        const diskNow = readCachedLmsToken(role);
        if (canAdoptToken(diskNow)) {
          return diskNow;
        }
      }

      const startEpoch = getTokenEpoch(role);
      const job = fn(startEpoch);
      authMap.set(role, job);
      if (kind === "refresh") {
        refreshMap.set(role, job);
      } else if (kind === "bootstrap") {
        bootstrapMap.set(role, job);
      }

      try {
        return await job;
      } finally {
        if (authMap.get(role) === job) {
          authMap.delete(role);
        }
        if (refreshMap.get(role) === job) {
          refreshMap.delete(role);
        }
        if (bootstrapMap.get(role) === job) {
          bootstrapMap.delete(role);
        }
      }
    }
  }

  /**
   * Internal unlocked Firebase `securetoken` refresh worker (never acquires per-role auth lock).
   * ONLY invalidates cached token on permanent Firebase refresh errors (`TOKEN_EXPIRED`, `USER_DISABLED`,
   * `USER_NOT_FOUND`, `INVALID_REFRESH_TOKEN`, `INVALID_GRANT`, `PROJECT_NUMBER_MISMATCH`,
   * `INVALID_ID_TOKEN`, `API_KEY_INVALID`) using stale-safe invalidation; NEVER deletes cached token
   * on transient 429/5xx/network/unknown 403.
   */
  private async refreshFirebaseIdTokenUnlocked(
    role: LmsAuthRole,
    cached: CachedLmsFirebaseToken,
    callerEpoch: number
  ): Promise<CachedLmsFirebaseToken> {
    ensureQueueNotStopped();
    if (!cached.refreshToken || !cached.firebaseApiKey) {
      throw new Error("Thiếu refreshToken hoặc firebaseApiKey để gia hạn phiên LMS.");
    }

    const expectedCreds = resolveLmsCredentialsForRole(role);
    const activeSecrets = [
      cached.idToken,
      cached.refreshToken,
      cached.firebaseApiKey,
      expectedCreds.password,
    ];

    const tokenUrl = this.resolveSecureTokenUrl(cached.firebaseApiKey);
    const bodyStr = new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: cached.refreshToken,
    }).toString();

    let resp!: LmsHttpTransportResponse;
    const maxRefreshAttempts = 2;
    for (let attemptIdx = 0; attemptIdx < maxRefreshAttempts; attemptIdx++) {
      try {
        resp = await mindxNodeHttpRequest({
          url: tokenUrl,
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            Accept: "application/json",
          },
          body: bodyStr,
          timeoutMs: 15000,
          useKeepAlive: true,
        });
        break;
      } catch (netErr) {
        if (
          attemptIdx + 1 >= maxRefreshAttempts ||
          !isTransientLmsNetworkError(netErr)
        ) {
          if (isTransientLmsNetworkError(netErr)) {
            throw markAsTransientAuthError(netErr, "isTransientRefreshError");
          }
          throw netErr;
        }
        const retryDelayMs = globalForLmsHttp.__mindxLmsHttpTransportForTest ? 10 : 400;
        await paceLmsBatchRequest(retryDelayMs);
      }
    }

    const parsed = (() => {
      try {
        return JSON.parse(resp.body.toString("utf8"));
      } catch {
        return null;
      }
    })();

    if (resp.status < 200 || resp.status >= 300 || !parsed?.id_token) {
      const fbCode = extractFirebaseErrorCode(parsed);
      const errDetail = parsed?.error?.message || fbCode || `HTTP ${resp.status}`;
      const isPermanent = isPermanentFirebaseRefreshError(resp.status, parsed);
      if (isPermanent) {
        const apiKeyErrCode = extractFirebaseApiKeyErrorCode(fbCode, parsed);
        const isApiKeyErr = Boolean(apiKeyErrCode);
        // Only invalidate cached token on disk for explicit dead/revoked token failures;
        // for API_KEY_* errors the refreshToken itself may still be valid, so keep the cached
        // file intact until Direct Auth / Playwright recovery succeeds and atomically replaces it.
        if (!isApiKeyErr) {
          invalidateCachedLmsTokenIfMatching(role, {
            expectedIdToken: cached.idToken,
            expectedRefreshToken: cached.refreshToken,
            expectedEpoch: callerEpoch,
          });
        }
        if (fbCode === "USER_DISABLED") {
          throw this.createDefinitiveDirectAuthError(
            `Tài khoản LMS (${role}) đang bị vô hiệu hóa trên MindX SSO (USER_DISABLED).`,
            activeSecrets
          );
        }
        const permErr: any = new Error(
          redactSecrets(
            `Không gia hạn được Firebase token LMS (${role}): ${errDetail}`,
            activeSecrets
          )
        );
        permErr.httpStatus = resp.status;
        permErr.firebaseErrorCode = apiKeyErrCode || fbCode;
        permErr.isPermanentRefreshError = true;
        if (isApiKeyErr) {
          permErr.isFirebaseApiKeyError = true;
        }
        throw permErr;
      }

      // Transient 429 / 5xx / PERMISSION_DENIED / FORBIDDEN / RATE_LIMIT_EXCEEDED / unknown 4xx -> NEVER delete cached token!
      const transErr: any = new Error(
        redactSecrets(
          `Lỗi tạm thời khi gia hạn Firebase token LMS (${role}): ${errDetail}`,
          activeSecrets
        )
      );
      transErr.httpStatus = resp.status;
      transErr.firebaseErrorCode = fbCode;
      transErr.isTransientRefreshError = true;
      throw transErr;
    }

    const newIdToken = String(parsed.id_token).trim();
    const newRefreshToken = String(parsed.refresh_token || cached.refreshToken).trim();
    const jwtPayload = decodeJwtPayloadUnsafe(newIdToken);
    const jwtExpSec = Number(jwtPayload?.exp || 0);
    const expiresInSec = Number(parsed.expires_in || 3600);
    const expiresAtMs =
      Number.isFinite(jwtExpSec) && jwtExpSec > 0
        ? jwtExpSec * 1000
        : Date.now() + (Number.isFinite(expiresInSec) ? expiresInSec : 3600) * 1000;
    const jwtEmail = String(jwtPayload?.email || "").trim().toLowerCase();
    const jwtUsername = String(jwtPayload?.username || jwtPayload?.preferred_username || "")
      .trim()
      .toLowerCase();
    const email = jwtEmail || String(cached.email || "").trim().toLowerCase();
    const primaryIdentity =
      jwtEmail || jwtUsername || email || String(cached.username || "").trim().toLowerCase();
    const userId = String(
      jwtPayload?.id || jwtPayload?.user_id || jwtPayload?.sub || parsed.user_id || cached.userId || ""
    ).trim();

    if (
      expectedCreds.username &&
      primaryIdentity &&
      !matchesExpectedLmsIdentity(primaryIdentity, expectedCreds.username)
    ) {
      invalidateCachedLmsTokenIfMatching(role, {
        expectedIdToken: cached.idToken,
        expectedRefreshToken: cached.refreshToken,
        expectedEpoch: callerEpoch,
      });
      throw new Error(
        redactSecrets(
          `[Auth Role Mismatch] Token sau gia hạn thuộc tài khoản "${primaryIdentity}", không khớp "${expectedCreds.username}".`,
          [...activeSecrets, newIdToken, newRefreshToken]
        )
      );
    }

    const refreshRoleCheck = validateJwtRoleClaimsForRole(role, jwtPayload, primaryIdentity);
    if (!refreshRoleCheck.ok) {
      invalidateCachedLmsTokenIfMatching(role, {
        expectedIdToken: cached.idToken,
        expectedRefreshToken: cached.refreshToken,
        expectedEpoch: callerEpoch,
      });
      throw new Error(
        redactSecrets(refreshRoleCheck.reason, [...activeSecrets, newIdToken, newRefreshToken])
      );
    }

    const updated: CachedLmsFirebaseToken = {
      role,
      username: expectedCreds.username || cached.username || email,
      email: email || cached.email,
      userId,
      firebaseApiKey: cached.firebaseApiKey,
      idToken: newIdToken,
      refreshToken: newRefreshToken,
      expiresAtMs,
      updatedAt: new Date().toISOString(),
    };
    // Defense-in-depth anti-stale-overwrite guard before persisting to disk
    if (getTokenEpoch(role) > callerEpoch) {
      const newerDisk = readCachedLmsToken(role);
      if (
        newerDisk &&
        doesTokenMatchExpectedUsername(newerDisk, expectedCreds.username) &&
        isTokenWithinValidWindow(newerDisk)
      ) {
        return newerDisk;
      }
    }
    writeCachedLmsToken(updated);
    return updated;
  }

  /**
   * Exchanges a Firebase `refreshToken` for a fresh `idToken` via `securetoken.googleapis.com`
   * using pure Node.js HTTPS (no Chromium), protected by per-role single-flight lock and
   * anti-stale-overwrite checks.
   */
  public async refreshFirebaseIdToken(
    role: LmsAuthRole,
    cached: CachedLmsFirebaseToken
  ): Promise<CachedLmsFirebaseToken> {
    ensureQueueNotStopped();
    if (!cached.refreshToken || !cached.firebaseApiKey) {
      throw new Error("Thiếu refreshToken hoặc firebaseApiKey để gia hạn phiên LMS.");
    }

    const expectedCreds = resolveLmsCredentialsForRole(role);
    return await this.runWithRoleAuthLock(
      role,
      "refresh",
      {
        failedIdToken: cached.idToken,
        adoptNewerTokenIfAvailable: true,
      },
      async (startEpoch) => {
        // Anti-stale check: if another request already wrote a different valid token, adopt it instead of overwriting!
        const diskNow = readCachedLmsToken(role);
        if (
          diskNow &&
          cached.idToken &&
          diskNow.idToken &&
          diskNow.idToken !== cached.idToken &&
          doesTokenMatchExpectedUsername(diskNow, expectedCreds.username) &&
          isTokenWithinValidWindow(diskNow)
        ) {
          return diskNow;
        }
        return await this.refreshFirebaseIdTokenUnlocked(role, cached, startEpoch);
      }
    );
  }

  private async resolveDirectAuthFirebaseApiKey(
    role: LmsAuthRole,
    cachedApiKeyHint?: string,
    options?: { forceFreshApiKey?: boolean; rejectedApiKey?: string }
  ): Promise<string> {
    const rejectedKey = String(options?.rejectedApiKey || "").trim();
    if (options?.forceFreshApiKey) {
      const envKey = process.env.MINDX_FIREBASE_API_KEY?.trim();
      if (envKey && envKey !== rejectedKey) return envKey;
      return await fetchPublicMindxFirebaseApiKey();
    }

    const hintKey = String(cachedApiKeyHint || "").trim();
    if (hintKey && hintKey !== rejectedKey) return hintKey;

    const ownCached = readCachedLmsToken(role);
    if (ownCached?.firebaseApiKey && ownCached.firebaseApiKey !== rejectedKey) {
      return ownCached.firebaseApiKey;
    }

    const envKey = process.env.MINDX_FIREBASE_API_KEY?.trim();
    if (envKey && envKey !== rejectedKey) return envKey;

    const siblingRole: LmsAuthRole = role === "ADMIN" ? "TEACHER" : "ADMIN";
    const siblingCached = readCachedLmsToken(siblingRole);
    if (siblingCached?.firebaseApiKey && siblingCached.firebaseApiKey !== rejectedKey) {
      return siblingCached.firebaseApiKey;
    }

    return await fetchPublicMindxFirebaseApiKey();
  }

  /**
   * Verifies a freshly obtained Direct Auth `idToken` against live `lms-api.mindx.edu.vn`
   * (read-only unlocked GraphQL query, never re-entering auth lock) BEFORE saving to disk.
   */
  private async verifyDirectAuthTokenAgainstLmsUnlocked(params: {
    role: LmsAuthRole;
    idToken: string;
    userId: string;
    expectedUsername: string;
    activeSecrets: string[];
  }): Promise<void> {
    const { role, idToken, userId, expectedUsername, activeSecrets } = params;

    const runReadOnlyVerifyQuery = async (
      query: string,
      variables: Record<string, unknown>,
      operationName: string
    ) => {
      const resp = await mindxNodeHttpRequest({
        url: this.lmsApiUrl,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          authorization: idToken,
          "Content-Language": "vi",
        },
        body: JSON.stringify({ query, variables, operationName }),
        timeoutMs: 15000,
        useKeepAlive: true,
      });
      let parsed: any = null;
      try {
        parsed = JSON.parse(resp.body.toString("utf8"));
      } catch {
        parsed = null;
      }
      return { status: resp.status, parsed };
    };

    if (role === "ADMIN") {
      const adminCfg = getDynamicAdminConfig();
      const verifyPayload: Record<string, unknown> = {
        pageIndex: 0,
        itemsPerPage: 1,
        ...(adminCfg.adminLmsCentreIds.length > 0
          ? { centre_in: adminCfg.adminLmsCentreIds }
          : {}),
      };
      const res = await runReadOnlyVerifyQuery(
        LMS_GET_CLASSES_MINIMAL_QUERY,
        { payload: verifyPayload },
        "LmsGetClassesMinimal"
      );
      const errClass = classifyLmsHttpResponseError(res.status, res.parsed);
      if (errClass === "TOKEN_EXPIRED_OR_INVALID" || errClass === "PERMISSION_FORBIDDEN") {
        throw this.createDefinitiveDirectAuthError(
          `[Auth Role Mismatch] Tài khoản Admin "${expectedUsername}" bị từ chối quyền truy cập LMS khi xác minh phiên (HTTP ${res.status}).`,
          activeSecrets
        );
      }
      if (
        errClass === "TRANSIENT_NETWORK" ||
        isTransientDirectAuthPayload(res.status, "", res.parsed)
      ) {
        throw this.createTransientDirectAuthError(
          `LMS tạm thời không phản hồi khi xác minh phiên ADMIN (HTTP ${res.status}).`,
          activeSecrets,
          res.status
        );
      }
      const hasErrors = Array.isArray(res.parsed?.errors) && res.parsed.errors.length > 0;
      const rows = res.parsed?.data?.classes?.data;
      if (res.status !== 200 || hasErrors || !Array.isArray(rows)) {
        const detail = hasErrors
          ? String(res.parsed.errors[0]?.message || "")
          : `HTTP ${res.status}`;
        if (/forbidden|unauthenticated|unauthorized|permission|quyền|denied/i.test(detail)) {
          throw this.createDefinitiveDirectAuthError(
            `[Auth Role Mismatch] Xác minh quyền Admin trên LMS thất bại cho "${expectedUsername}": ${detail}`,
            activeSecrets
          );
        }
        throw this.createDirectAuthProtocolFallbackError(
          `Phản hồi xác minh LMS ADMIN không đúng định dạng (${detail}).`,
          activeSecrets
        );
      }

      const totalClasses = Number(res.parsed?.data?.classes?.pagination?.total || 0);
      if (rows.length > 0 || (Number.isFinite(totalClasses) && totalClasses > 0)) {
        return;
      }

      // If `classes` returned 0 items & total === 0 for ADMIN, verify with lightweight admin-scoped read query
      const missAttendVars: Record<string, unknown> = {
        pageIndex: 0,
        itemsPerPage: 1,
        ...(adminCfg.adminLmsCentreIds.length > 0
          ? { centres: adminCfg.adminLmsCentreIds }
          : {}),
      };
      const missRes = await runReadOnlyVerifyQuery(
        LMS_MISS_ATTEND_CLASSES_QUERY,
        missAttendVars,
        "classesMissAttendOrComment"
      );
      const missErrClass = classifyLmsHttpResponseError(missRes.status, missRes.parsed);
      if (missErrClass === "TOKEN_EXPIRED_OR_INVALID" || missErrClass === "PERMISSION_FORBIDDEN") {
        throw this.createDefinitiveDirectAuthError(
          `[Auth Role Mismatch] Tài khoản Admin "${expectedUsername}" bị từ chối quyền quản trị (classesMissAttendOrComment, HTTP ${missRes.status}).`,
          activeSecrets
        );
      }
      if (
        missErrClass === "TRANSIENT_NETWORK" ||
        isTransientDirectAuthPayload(missRes.status, "", missRes.parsed)
      ) {
        throw this.createTransientDirectAuthError(
          `LMS tạm thời không phản hồi khi xác minh quyền ADMIN (HTTP ${missRes.status}).`,
          activeSecrets,
          missRes.status
        );
      }
      const missHasErrors =
        Array.isArray(missRes.parsed?.errors) && missRes.parsed.errors.length > 0;
      const missRows = missRes.parsed?.data?.classesMissAttendOrComment?.data;
      if (missRes.status === 200 && !missHasErrors && Array.isArray(missRows)) {
        return;
      }
      const missDetail = missHasErrors
        ? String(missRes.parsed.errors[0]?.message || "")
        : `HTTP ${missRes.status}`;
      if (
        /forbidden|unauthenticated|unauthorized|permission|quyền|denied/i.test(missDetail) ||
        (missRes.status === 200 && !missHasErrors && !Array.isArray(missRows))
      ) {
        throw this.createDefinitiveDirectAuthError(
          `[Auth Role Mismatch] Xác minh quyền quản trị ADMIN (classesMissAttendOrComment) thất bại cho "${expectedUsername}": ${missDetail}`,
          activeSecrets
        );
      }
      throw this.createDirectAuthProtocolFallbackError(
        `Phản hồi xác minh quyền ADMIN (classesMissAttendOrComment) không đúng định dạng (${missDetail}).`,
        activeSecrets
      );
    }

    // TEACHER read-only verification: accept directly ONLY when `classes.data.length > 0`;
    // when `classes.data.length === 0` (teacher with 0 active classes) or schema differs,
    // verify `teacherByUserId` before accepting.
    const clsRes = await runReadOnlyVerifyQuery(
      LMS_GET_CLASSES_MINIMAL_QUERY,
      { payload: { pageIndex: 0, itemsPerPage: 1 } },
      "LmsGetClassesMinimal"
    );
    const clsErrClass = classifyLmsHttpResponseError(clsRes.status, clsRes.parsed);
    if (clsErrClass === "TOKEN_EXPIRED_OR_INVALID" || clsErrClass === "PERMISSION_FORBIDDEN") {
      throw this.createDefinitiveDirectAuthError(
        `[Auth Role Mismatch] Tài khoản Giáo viên "${expectedUsername}" bị từ chối quyền đọc LMS khi xác minh phiên (HTTP ${clsRes.status}).`,
        activeSecrets
      );
    }
    if (
      clsErrClass === "TRANSIENT_NETWORK" ||
      isTransientDirectAuthPayload(clsRes.status, "", clsRes.parsed)
    ) {
      throw this.createTransientDirectAuthError(
        `LMS tạm thời không phản hồi khi xác minh phiên TEACHER (HTTP ${clsRes.status}).`,
        activeSecrets,
        clsRes.status
      );
    }
    const clsHasErrors = Array.isArray(clsRes.parsed?.errors) && clsRes.parsed.errors.length > 0;
    const clsRows = clsRes.parsed?.data?.classes?.data;
    if (clsRes.status === 200 && !clsHasErrors && Array.isArray(clsRows) && clsRows.length > 0) {
      return;
    }

    const clsReturnedEmptyValidList =
      clsRes.status === 200 && !clsHasErrors && Array.isArray(clsRows) && clsRows.length === 0;

    if (!userId) {
      if (clsReturnedEmptyValidList) {
        throw this.createDefinitiveDirectAuthError(
          `[Auth Role Mismatch] Tài khoản Giáo viên "${expectedUsername}" không có lớp nào và thiếu userId để xác minh teacherByUserId.`,
          activeSecrets
        );
      }
    } else {
      const profRes = await runReadOnlyVerifyQuery(
        LMS_TEACHER_BY_USER_ID_QUERY,
        { user: userId },
        "teacherByUserId"
      );
      const profErrClass = classifyLmsHttpResponseError(profRes.status, profRes.parsed);
      if (profErrClass === "TOKEN_EXPIRED_OR_INVALID" || profErrClass === "PERMISSION_FORBIDDEN") {
        throw this.createDefinitiveDirectAuthError(
          `[Auth Role Mismatch] Tài khoản Giáo viên "${expectedUsername}" không qua được bước xác minh teacherByUserId (HTTP ${profRes.status}).`,
          activeSecrets
        );
      }
      if (
        profErrClass === "TRANSIENT_NETWORK" ||
        isTransientDirectAuthPayload(profRes.status, "", profRes.parsed)
      ) {
        throw this.createTransientDirectAuthError(
          `LMS tạm thời không phản hồi khi xác minh teacherByUserId cho TEACHER (HTTP ${profRes.status}).`,
          activeSecrets,
          profRes.status
        );
      }
      const profHasErrors =
        Array.isArray(profRes.parsed?.errors) && profRes.parsed.errors.length > 0;
      const teacherObj = profRes.parsed?.data?.teacherByUserId;
      const hasValidTeacherObj = Boolean(
        teacherObj &&
          typeof teacherObj === "object" &&
          !Array.isArray(teacherObj) &&
          String(
            teacherObj.id || teacherObj.username || teacherObj.email || teacherObj.fullName || ""
          ).trim()
      );
      if (profRes.status === 200 && !profHasErrors && hasValidTeacherObj) {
        const returnedEmail = String(teacherObj.email || "").trim().toLowerCase();
        const returnedUsername = String(teacherObj.username || "").trim().toLowerCase();
        if (expectedUsername && (returnedEmail || returnedUsername)) {
          const identityOk = expectedUsername.includes("@")
            ? returnedEmail
              ? matchesExpectedLmsIdentity(returnedEmail, expectedUsername)
              : matchesExpectedLmsIdentity(returnedUsername, expectedUsername)
            : (returnedUsername && matchesExpectedLmsIdentity(returnedUsername, expectedUsername)) ||
              (returnedEmail && matchesExpectedLmsIdentity(returnedEmail, expectedUsername));
          if (!identityOk) {
            throw this.createDefinitiveDirectAuthError(
              `[Auth Role Mismatch] Hồ sơ teacherByUserId ("${
                returnedEmail || returnedUsername
              }") không khớp tài khoản Giáo viên "${expectedUsername}".`,
              activeSecrets
            );
          }
        }
        return;
      }
      if (profRes.status === 200 && !profHasErrors && !hasValidTeacherObj) {
        throw this.createDefinitiveDirectAuthError(
          `[Auth Role Mismatch] Tài khoản "${expectedUsername}" không có hồ sơ Giáo viên (teacherByUserId rỗng) trên LMS.`,
          activeSecrets
        );
      }
      if (profHasErrors) {
        const profDetail = String(profRes.parsed.errors[0]?.message || "");
        if (
          /forbidden|unauthenticated|unauthorized|permission|quyền|denied|teacher\s+not\s+found|not\s+found/i.test(
            profDetail
          )
        ) {
          throw this.createDefinitiveDirectAuthError(
            `[Auth Role Mismatch] Xác minh hồ sơ Giáo viên (teacherByUserId) thất bại cho "${expectedUsername}": ${profDetail}`,
            activeSecrets
          );
        }
      }
    }

    const detail = clsHasErrors
      ? String(clsRes.parsed.errors[0]?.message || "")
      : `HTTP ${clsRes.status}`;
    throw this.createDirectAuthProtocolFallbackError(
      `Phản hồi xác minh LMS TEACHER không đúng định dạng (${detail}).`,
      activeSecrets
    );
  }

  /**
   * Internal unlocked MindX Base Direct Auth worker (never acquires per-role auth lock).
   */
  private async loginViaDirectAuthApiUnlocked(
    role: LmsAuthRole,
    startEpoch: number,
    cachedApiKeyHint?: string,
    keyOptions?: { forceFreshApiKey?: boolean; rejectedApiKey?: string }
  ): Promise<CachedLmsFirebaseToken> {
    ensureQueueNotStopped();
    const expectedCreds = resolveLmsCredentialsForRole(role);
    const username = expectedCreds.username.trim();
    const password = expectedCreds.password;
    const activeSecrets: string[] = [password];

    if (!username || !password) {
      throw this.createDefinitiveDirectAuthError(
        role === "ADMIN"
          ? "Chưa cấu hình tài khoản ADMIN_LMS_USERNAME / ADMIN_LMS_PASSWORD trong .env.local."
          : "Chưa cấu hình tài khoản hoặc mật khẩu LMS trong .env.local.",
        activeSecrets
      );
    }

    let apiKey = await this.resolveDirectAuthFirebaseApiKey(role, cachedApiKeyHint, keyOptions);
    if (!apiKey) {
      throw this.createDirectAuthProtocolFallbackError(
        `Không tìm thấy Firebase Web API key cho vai trò ${role}.`,
        activeSecrets
      );
    }
    activeSecrets.push(apiKey);

    type DirectSignInRaw = {
      idToken: string;
      refreshToken: string;
      expiresInSec: number;
      localId: string;
      email: string;
    };

    const parseJsonSafe = (buf: Buffer): any => {
      try {
        return JSON.parse(buf.toString("utf8"));
      } catch {
        return null;
      }
    };

    const classifyDefinitiveFirebaseSignInError = (
      fbCode: string,
      rawMsg: string,
      parsed: any
    ): Error | null => {
      const upper = `${fbCode} ${rawMsg}`.toUpperCase();
      if (fbCode === "USER_DISABLED" || /\bUSER_DISABLED\b/.test(upper)) {
        return this.createDefinitiveDirectAuthError(
          `Tài khoản LMS "${username}" đang bị vô hiệu hóa trên MindX SSO (USER_DISABLED).`,
          activeSecrets
        );
      }
      if (
        fbCode === "MFA_REQUIRED" ||
        Boolean(parsed?.mfaPendingCredential) ||
        /\b(?:MFA_REQUIRED|SECOND_FACTOR_REQUIRED|TOTP)\b/.test(upper)
      ) {
        return this.createDefinitiveDirectAuthError(
          `Tài khoản LMS "${username}" yêu cầu xác thực 2 lớp (MFA_REQUIRED).`,
          activeSecrets
        );
      }
      if (
        fbCode === "CAPTCHA_REQUIRED" ||
        /\b(?:CAPTCHA_REQUIRED|RECAPTCHA|TURNSTILE)\b/.test(upper)
      ) {
        return this.createDefinitiveDirectAuthError(
          `Đăng nhập LMS cho "${username}" yêu cầu xác minh CAPTCHA (CAPTCHA_REQUIRED).`,
          activeSecrets
        );
      }
      if (
        fbCode === "TOO_MANY_ATTEMPTS_TRY_LATER" ||
        /\bTOO_MANY_ATTEMPTS_TRY_LATER\b/.test(upper)
      ) {
        return this.createDefinitiveDirectAuthError(
          `Tài khoản LMS "${username}" tạm bị khóa do đăng nhập sai quá nhiều lần (TOO_MANY_ATTEMPTS_TRY_LATER).`,
          activeSecrets
        );
      }
      return null;
    };

    const trySignInWithCustomToken = async (
      customToken: string,
      activeKey: string
    ): Promise<DirectSignInRaw> => {
      activeSecrets.push(customToken, activeKey);
      const url = this.resolveFirebaseIdentityUrl("accounts:signInWithCustomToken", activeKey);
      const resp = await mindxNodeHttpRequest({
        url,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({
          token: customToken,
          returnSecureToken: true,
        }),
        timeoutMs: 15000,
        useKeepAlive: false,
      });
      const parsed = parseJsonSafe(resp.body);
      if (resp.status >= 200 && resp.status < 300 && parsed?.idToken && parsed?.refreshToken) {
        return {
          idToken: String(parsed.idToken).trim(),
          refreshToken: String(parsed.refreshToken).trim(),
          expiresInSec: Number(parsed.expiresIn || 3600),
          localId: String(parsed.localId || "").trim(),
          email: String(parsed.email || "").trim().toLowerCase(),
        };
      }
      const fbCode = extractFirebaseErrorCode(parsed);
      const rawMsg = String(parsed?.error?.message || `HTTP ${resp.status}`);
      const defErr = classifyDefinitiveFirebaseSignInError(fbCode, rawMsg, parsed);
      if (defErr) throw defErr;
      if (isTransientDirectAuthPayload(resp.status, fbCode, parsed)) {
        throw this.createTransientDirectAuthError(
          `Firebase signInWithCustomToken tạm thời lỗi (${fbCode || `HTTP ${resp.status}`}).`,
          activeSecrets,
          resp.status
        );
      }
      const err: any = this.createDirectAuthProtocolFallbackError(
        `signInWithCustomToken thất bại (${fbCode || rawMsg}).`,
        activeSecrets
      );
      err.firebaseErrorCode = fbCode;
      throw err;
    };

    const signInViaBaseUsername = async (
      bareUsername: string,
      activeKey: string
    ): Promise<DirectSignInRaw> => {
      const baseUrl = this.resolveBaseApiUrl();
      const resp = await mindxNodeHttpRequest({
        url: baseUrl,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          Origin: "https://base.mindx.edu.vn",
          Referer: "https://base.mindx.edu.vn/",
        },
        body: JSON.stringify({
          operationName: "loginWithUsername",
          query: MINDX_LOGIN_WITH_USERNAME_MUTATION,
          variables: {
            username: bareUsername,
            password,
          },
        }),
        timeoutMs: 15000,
        useKeepAlive: false,
      });
      const parsed = parseJsonSafe(resp.body);
      if (resp.status === 0 || resp.status === 429 || resp.status >= 500) {
        throw this.createTransientDirectAuthError(
          `MindX Base loginWithUsername tạm thời không phản hồi (HTTP ${resp.status}).`,
          activeSecrets,
          resp.status
        );
      }
      if (!parsed || typeof parsed !== "object") {
        throw this.createDirectAuthProtocolFallbackError(
          `MindX Base API trả về phản hồi không phải JSON (HTTP ${resp.status}).`,
          activeSecrets
        );
      }
      const errors = Array.isArray(parsed.errors) ? parsed.errors : [];
      if (errors.length > 0) {
        const joinedMsgs = errors.map((e: any) => String(e?.message || "")).join(" | ");
        const joinedCodes = errors
          .map((e: any) => String(e?.extensions?.code || e?.code || ""))
          .join(" ");
        const combined = `${joinedCodes} ${joinedMsgs}`;

        if (
          /cannot query field|unknown field|unknown argument|field .* doesn'?t exist|not defined by type|graphql_validation_failed/i.test(
            combined
          )
        ) {
          throw this.createDirectAuthProtocolFallbackError(
            `Lược đồ GraphQL loginWithUsername thay đổi: ${joinedMsgs}`,
            activeSecrets
          );
        }
        if (/USER_DISABLED|userDisabled|bị khóa|vô hiệu hóa/i.test(combined)) {
          throw this.createDefinitiveDirectAuthError(
            `Tài khoản LMS "${username}" đang bị vô hiệu hóa trên MindX Base (USER_DISABLED).`,
            activeSecrets
          );
        }
        if (/MFA_REQUIRED|totp|xác thực 2 lớp|two[- ]factor|\b2fa\b/i.test(combined)) {
          throw this.createDefinitiveDirectAuthError(
            `Tài khoản LMS "${username}" yêu cầu xác thực 2 lớp (MFA_REQUIRED).`,
            activeSecrets
          );
        }
        if (/CAPTCHA_REQUIRED|captcha|turnstile|not a robot/i.test(combined)) {
          throw this.createDefinitiveDirectAuthError(
            `MindX Base yêu cầu xác minh CAPTCHA cho "${username}" (CAPTCHA_REQUIRED).`,
            activeSecrets
          );
        }
        if (/TOO_MANY_ATTEMPTS_TRY_LATER|too many attempts|quá nhiều lần/i.test(combined)) {
          throw this.createDefinitiveDirectAuthError(
            `Tài khoản LMS "${username}" tạm bị khóa do thử đăng nhập quá nhiều lần (TOO_MANY_ATTEMPTS_TRY_LATER).`,
            activeSecrets
          );
        }
        if (
          /wrongLoginCredentials|INVALID_LOGIN_CREDENTIALS|INVALID_PASSWORD|EMAIL_NOT_FOUND|USER_NOT_FOUND|WRONG_CREDENTIALS|INVALID_CREDENTIALS|wrong\s+password|login\s+failed|authentication\s+failed|invalid\s+(?:username|email|password|credentials)|incorrect\s+(?:username|email|password)|username\s+or\s+password|user\s+not\s+found|sai\s+(?:tài\s+khoản|email|tên\s+đăng\s+nhập|mật\s+khẩu)|không\s+chính\s+xác|tài\s+khoản\s+không\s+tồn\s+tại|\b(?:BAD_USER_INPUT|UNAUTHENTICATED)\b/i.test(
            combined
          )
        ) {
          throw this.createDefinitiveDirectAuthError(
            `Sai tài khoản hoặc mật khẩu đăng nhập LMS cho "${username}" (INVALID_LOGIN_CREDENTIALS).`,
            activeSecrets
          );
        }
        if (
          isTransientDirectAuthPayload(resp.status, "", parsed) ||
          /\b(?:RESOURCE_EXHAUSTED|QUOTA_EXCEEDED|RATE_LIMIT_EXCEEDED|SERVICE_UNAVAILABLE|UNAVAILABLE|INTERNAL_SERVER_ERROR|BACKEND_ERROR|DEADLINE_EXCEEDED)\b|\binternal\s+server\s+error\b|\bservice\s+unavailable\b|\btoo\s+many\s+requests\b/i.test(
            combined
          )
        ) {
          throw this.createTransientDirectAuthError(
            `MindX Base loginWithUsername lỗi tạm thời: ${joinedMsgs || `HTTP ${resp.status}`}`,
            activeSecrets,
            resp.status
          );
        }
        throw this.createDirectAuthProtocolFallbackError(
          `MindX Base loginWithUsername lỗi giao thức: ${joinedMsgs || `HTTP ${resp.status}`}`,
          activeSecrets
        );
      }

      if (resp.status < 200 || resp.status >= 300) {
        throw this.createDirectAuthProtocolFallbackError(
          `MindX Base loginWithUsername trả về HTTP ${resp.status}.`,
          activeSecrets
        );
      }

      const customToken = String(parsed?.data?.users?.loginWithUsername?.customToken || "").trim();
      if (!customToken) {
        throw this.createDirectAuthProtocolFallbackError(
          "MindX Base loginWithUsername không trả về customToken.",
          activeSecrets
        );
      }
      return await trySignInWithCustomToken(customToken, activeKey);
    };

    const runDirectSignInAttempt = async (activeKey: string): Promise<DirectSignInRaw> => {
      if (!username.includes("@")) {
        return await signInViaBaseUsername(username, activeKey);
      }

      const url = this.resolveFirebaseIdentityUrl("accounts:signInWithPassword", activeKey);
      const resp = await mindxNodeHttpRequest({
        url,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({
          email: username,
          password,
          returnSecureToken: true,
        }),
        timeoutMs: 15000,
        useKeepAlive: false,
      });
      const parsed = parseJsonSafe(resp.body);
      if (resp.status >= 200 && resp.status < 300 && parsed?.idToken && parsed?.refreshToken) {
        return {
          idToken: String(parsed.idToken).trim(),
          refreshToken: String(parsed.refreshToken).trim(),
          expiresInSec: Number(parsed.expiresIn || 3600),
          localId: String(parsed.localId || "").trim(),
          email: String(parsed.email || "").trim().toLowerCase(),
        };
      }

      const fbCode = extractFirebaseErrorCode(parsed);
      const rawMsg = String(parsed?.error?.message || `HTTP ${resp.status}`);
      const defErr = classifyDefinitiveFirebaseSignInError(fbCode, rawMsg, parsed);
      if (defErr) throw defErr;
      if (isTransientDirectAuthPayload(resp.status, fbCode, parsed)) {
        throw this.createTransientDirectAuthError(
          `Firebase signInWithPassword tạm thời lỗi (${fbCode || `HTTP ${resp.status}`}).`,
          activeSecrets,
          resp.status
        );
      }

      const isEmailCredRejection =
        fbCode === "INVALID_LOGIN_CREDENTIALS" ||
        fbCode === "EMAIL_NOT_FOUND" ||
        fbCode === "INVALID_EMAIL" ||
        fbCode === "INVALID_PASSWORD" ||
        fbCode === "USER_NOT_FOUND";

      if (isEmailCredRejection) {
        const bareUsername = username.split("@")[0].trim();
        if (!bareUsername) {
          throw this.createDefinitiveDirectAuthError(
            `Sai tài khoản hoặc mật khẩu đăng nhập LMS cho "${username}" (${fbCode}).`,
            activeSecrets
          );
        }
        try {
          return await signInViaBaseUsername(bareUsername, activeKey);
        } catch (bareErr) {
          if (
            isQueueStoppedError(bareErr) ||
            isLmsAuthFailureError(bareErr) ||
            (bareErr as any)?.isDefinitiveDirectAuthError === true ||
            (bareErr as any)?.isTransientDirectAuthError === true ||
            isTransientLmsNetworkError(bareErr)
          ) {
            throw bareErr;
          }
          // If Firebase already definitively confirmed password wrong for an existing email account, stop immediately.
          if (fbCode === "INVALID_PASSWORD") {
            throw this.createDefinitiveDirectAuthError(
              `Sai mật khẩu đăng nhập LMS cho "${username}" (INVALID_PASSWORD).`,
              activeSecrets
            );
          }
          throw bareErr;
        }
      }

      const protoErr: any = this.createDirectAuthProtocolFallbackError(
        `Firebase signInWithPassword thất bại (${fbCode || rawMsg}).`,
        activeSecrets
      );
      protoErr.firebaseErrorCode = fbCode;
      throw protoErr;
    };

    let signInRaw: DirectSignInRaw;
    try {
      signInRaw = await runDirectSignInAttempt(apiKey);
    } catch (firstErr: any) {
      // If cached API key became stale/blocked (`API_KEY_INVALID`, `API_KEY_HTTP_REFERRER_BLOCKED`, `API_KEY_SERVICE_BLOCKED`),
      // try fetching fresh public MindX key once
      if (
        isFirebaseApiKeyErrorCode(firstErr?.firebaseErrorCode) &&
        !process.env.MINDX_FIREBASE_API_KEY?.trim()
      ) {
        clearPublicFirebaseApiKeyCacheForTest();
        const refreshedKey = await fetchPublicMindxFirebaseApiKey();
        if (refreshedKey && refreshedKey !== apiKey) {
          apiKey = refreshedKey;
          activeSecrets.push(apiKey);
          signInRaw = await runDirectSignInAttempt(apiKey);
        } else {
          throw firstErr;
        }
      } else {
        throw firstErr;
      }
    }

    activeSecrets.push(signInRaw.idToken, signInRaw.refreshToken);

    // Mandatory JWT & field validation BEFORE saving to disk
    if (!signInRaw.idToken || !signInRaw.refreshToken) {
      throw this.createDirectAuthProtocolFallbackError(
        `Direct Auth không nhận đủ idToken/refreshToken cho ${role}.`,
        activeSecrets
      );
    }

    const jwtPayload = decodeJwtPayloadUnsafe(signInRaw.idToken);
    if (!jwtPayload) {
      throw this.createDirectAuthProtocolFallbackError(
        `idToken từ Direct Auth không giải mã được JWT hợp lệ cho ${role}.`,
        activeSecrets
      );
    }

    const jwtExpSec = Number(jwtPayload.exp || 0);
    if (!Number.isFinite(jwtExpSec) || jwtExpSec <= 0 || jwtExpSec * 1000 <= Date.now()) {
      throw this.createDirectAuthProtocolFallbackError(
        `JWT từ Direct Auth thiếu hoặc hết hạn exp cho ${role}.`,
        activeSecrets
      );
    }

    const userId = String(
      jwtPayload.id || jwtPayload.user_id || jwtPayload.sub || signInRaw.localId || ""
    ).trim();
    if (!userId) {
      throw this.createDirectAuthProtocolFallbackError(
        `JWT từ Direct Auth thiếu userId cho ${role}.`,
        activeSecrets
      );
    }

    const jwtEmail = String(jwtPayload.email || "").trim().toLowerCase();
    const jwtUsername = String(jwtPayload.username || jwtPayload.preferred_username || "")
      .trim()
      .toLowerCase();
    const effectiveEmail = jwtEmail || signInRaw.email || "";
    const primaryIdentity = jwtEmail || jwtUsername || signInRaw.email || "";

    if (!primaryIdentity || !matchesExpectedLmsIdentity(primaryIdentity, username)) {
      throw this.createDefinitiveDirectAuthError(
        `[Auth Role Mismatch] Token Direct Auth thuộc tài khoản "${
          primaryIdentity || "<thiếu danh tính>"
        }", không khớp "${username}".`,
        activeSecrets
      );
    }

    const directRoleCheck = validateJwtRoleClaimsForRole(role, jwtPayload, primaryIdentity);
    if (!directRoleCheck.ok) {
      throw this.createDefinitiveDirectAuthError(directRoleCheck.reason, activeSecrets);
    }

    // Live read-only LMS verification query BEFORE saving token to disk
    await this.verifyDirectAuthTokenAgainstLmsUnlocked({
      role,
      idToken: signInRaw.idToken,
      userId,
      expectedUsername: username,
      activeSecrets,
    });

    const verifiedToken: CachedLmsFirebaseToken = {
      role,
      username,
      email: effectiveEmail,
      userId,
      firebaseApiKey: apiKey,
      idToken: signInRaw.idToken,
      refreshToken: signInRaw.refreshToken,
      expiresAtMs: jwtExpSec * 1000,
      updatedAt: new Date().toISOString(),
    };
    // Defense-in-depth anti-stale-overwrite guard before persisting to disk
    if (getTokenEpoch(role) > startEpoch) {
      const newerDisk = readCachedLmsToken(role);
      if (
        newerDisk &&
        doesTokenMatchExpectedUsername(newerDisk, expectedCreds.username) &&
        isTokenWithinValidWindow(newerDisk)
      ) {
        return newerDisk;
      }
    }
    writeCachedLmsToken(verifiedToken);
    return verifiedToken;
  }

  /**
   * Authenticates directly against MindX Base / Firebase Identity HTTPS APIs (0 Playwright),
   * verifies exact account identity AND live LMS role access before persisting token to disk.
   */
  public async loginViaDirectAuthApi(
    role: LmsAuthRole,
    options?: { cachedApiKeyHint?: string }
  ): Promise<CachedLmsFirebaseToken> {
    ensureQueueNotStopped();
    const rawEnv = process.env.MINDX_LMS_DIRECT_AUTH;
    if (rawEnv !== undefined && /^(?:false|0|off|no)$/i.test(String(rawEnv).trim())) {
      throw this.createDirectAuthProtocolFallbackError(
        "Direct Auth đã bị tắt qua MINDX_LMS_DIRECT_AUTH=false."
      );
    }
    return await this.runWithRoleAuthLock(
      role,
      "bootstrap",
      { adoptNewerTokenIfAvailable: false },
      async (startEpoch) => {
        try {
          return await this.loginViaDirectAuthApiUnlocked(
            role,
            startEpoch,
            options?.cachedApiKeyHint
          );
        } catch (directErr) {
          if (!isQueueStoppedError(directErr) && isTransientLmsNetworkError(directErr)) {
            throw markAsTransientAuthError(directErr, "isTransientDirectAuthError");
          }
          throw directErr;
        }
      }
    );
  }

  /**
   * Internal unlocked Playwright SSO bootstrap worker (never acquires per-role auth lock;
   * calls `refreshFirebaseIdTokenUnlocked` if IDB returned only `refreshToken`, guaranteeing 0 deadlock).
   */
  private async bootstrapFirebaseTokenViaPlaywrightUnlocked(
    role: LmsAuthRole,
    startEpoch: number
  ): Promise<CachedLmsFirebaseToken> {
    ensureQueueNotStopped();

    if (globalForLmsHttp.__mindxLmsBootstrapForTest) {
      const mocked = await globalForLmsHttp.__mindxLmsBootstrapForTest!(role);
      writeCachedLmsToken(mocked);
      return mocked;
    }

    const expectedCreds = resolveLmsCredentialsForRole(role);
    const activeSecrets = [expectedCreds.password];

    const extractFromLivePage = async (page: any): Promise<CachedLmsFirebaseToken> => {
      const lmsOrigin = normalizeLmsBaseOrigin(config.lmsUrl);
      let capturedAuthHeader = "";

      const onRequest = (req: any) => {
        try {
          const u = String(req?.url?.() || "").toLowerCase();
          if (!u.includes("lms-api.mindx.edu.vn")) return;
          const h = typeof req.headers === "function" ? req.headers() : {};
          const authVal = String(h?.authorization || h?.Authorization || "").trim();
          if (authVal && authVal.split(".").length === 3) {
            const cleanHdr = authVal.replace(/^Bearer\s+/i, "").trim();
            const hdrJwt = decodeJwtPayloadUnsafe(cleanHdr);
            const hdrEmail = String(hdrJwt?.email || "").trim().toLowerCase();
            if (
              !expectedCreds.username ||
              !hdrEmail ||
              matchesExpectedLmsIdentity(hdrEmail, expectedCreds.username)
            ) {
              capturedAuthHeader = cleanHdr;
            }
          }
        } catch {}
      };

      if (typeof page?.on === "function") {
        page.on("request", onRequest);
      }
      try {
        const currentUrl = typeof page?.url === "function" ? String(page.url()) : "";
        if (!currentUrl.includes("lms.mindx.edu.vn") || currentUrl.includes("/login")) {
          await page
            .goto(`${lmsOrigin}/admin/classes`, {
              waitUntil: "domcontentloaded",
              timeout: 25000,
            })
            .catch(() => {});
        } else if (!currentUrl.includes("/admin/classes")) {
          await page
            .goto(`${lmsOrigin}/admin/classes`, {
              waitUntil: "domcontentloaded",
              timeout: 25000,
            })
            .catch(() => {});
        }

        let extracted: any = null;
        let lastMismatchedEmails: string[] = [];
        for (let attempt = 0; attempt < 18; attempt++) {
          ensureQueueNotStopped();
          const rawCandidates = await page.evaluate(READ_FIREBASE_IDB_SCRIPT).catch(() => []);
          const selected = selectBestFirebaseIdbCandidate(
            rawCandidates,
            expectedCreds.username,
            capturedAuthHeader
          );
          extracted = selected.picked;
          lastMismatchedEmails = selected.mismatchedEmails;
          if (extracted && extracted.refreshToken && (extracted.idToken || capturedAuthHeader)) {
            break;
          }
          await page.waitForTimeout(350);
        }

        if (!extracted && lastMismatchedEmails.length > 0 && expectedCreds.username) {
          throw new Error(
            redactSecrets(
              `[Auth Role Mismatch] IndexedDB chỉ có phiên (${lastMismatchedEmails.join(
                ", "
              )}), không khớp tài khoản "${expectedCreds.username}".`,
              [...activeSecrets, capturedAuthHeader]
            )
          );
        }

        const effectiveIdToken = String(extracted?.idToken || capturedAuthHeader || "").trim();
        const effectiveRefresh = String(extracted?.refreshToken || "").trim();
        const effectiveApiKey = String(extracted?.firebaseApiKey || "").trim();

        if (!effectiveRefresh && !effectiveIdToken) {
          throw new Error(
            `Không đọc được Firebase Token từ trình duyệt LMS cho vai trò ${role}.`
          );
        }

        const jwtPayload = effectiveIdToken ? decodeJwtPayloadUnsafe(effectiveIdToken) : null;
        const jwtExpSec = Number(jwtPayload?.exp || 0);
        const expiresAtMs =
          Number(extracted?.expiresAtMs || 0) > 0
            ? Number(extracted.expiresAtMs)
            : Number.isFinite(jwtExpSec) && jwtExpSec > 0
              ? jwtExpSec * 1000
              : Date.now() + 55 * 60 * 1000;
        const jwtEmail = String(jwtPayload?.email || "").trim().toLowerCase();
        const jwtUsername = String(jwtPayload?.username || jwtPayload?.preferred_username || "")
          .trim()
          .toLowerCase();
        const email = jwtEmail || String(extracted?.email || "").trim().toLowerCase();
        const primaryIdentity = jwtEmail || jwtUsername || email;
        const userId = String(
          jwtPayload?.id || jwtPayload?.user_id || jwtPayload?.sub || extracted?.uid || ""
        ).trim();

        if (
          expectedCreds.username &&
          (!primaryIdentity || !matchesExpectedLmsIdentity(primaryIdentity, expectedCreds.username))
        ) {
          if (primaryIdentity || extracted) {
            throw new Error(
              redactSecrets(
                `[Auth Role Mismatch] Phiên trình duyệt LMS (${
                  primaryIdentity || "<thiếu email>"
                }) không khớp tài khoản "${expectedCreds.username}".`,
                [...activeSecrets, effectiveIdToken, effectiveRefresh, effectiveApiKey]
              )
            );
          }
        }

        if (effectiveIdToken && jwtPayload) {
          const bootRoleCheck = validateJwtRoleClaimsForRole(
            role,
            jwtPayload,
            primaryIdentity || expectedCreds.username
          );
          if (!bootRoleCheck.ok) {
            throw new Error(
              redactSecrets(bootRoleCheck.reason, [
                ...activeSecrets,
                effectiveIdToken,
                effectiveRefresh,
                effectiveApiKey,
              ])
            );
          }
        }

        let finalToken: CachedLmsFirebaseToken = {
          role,
          username: expectedCreds.username || email,
          email,
          userId,
          firebaseApiKey: effectiveApiKey,
          idToken: effectiveIdToken,
          refreshToken: effectiveRefresh,
          expiresAtMs,
          updatedAt: new Date().toISOString(),
        };

        if (!finalToken.idToken && finalToken.refreshToken && finalToken.firebaseApiKey) {
          // Call UNLOCKED internal refresh helper so bootstrap never deadlocks on per-role lock!
          finalToken = await this.refreshFirebaseIdTokenUnlocked(role, finalToken, startEpoch);
        } else {
          writeCachedLmsToken(finalToken);
        }
        return finalToken;
      } finally {
        if (typeof page?.off === "function") {
          page.off("request", onRequest);
        }
      }
    };

    if (role === "ADMIN") {
      return await authService.withAdminLmsSession(async (page) => {
        return await extractFromLivePage(page);
      });
    }
    await authService.ensureAuthenticated("LMS", { role: "TEACHER" });
    const page = await BrowserManager.getInstance().getPage();
    return await extractFromLivePage(page);
  }

  /**
   * Opens Playwright ONLY when cached refreshToken is missing/revoked and Direct Auth is disabled
   * or incompatible, extracting `{ idToken, refreshToken, firebaseApiKey }` from `firebaseLocalStorageDb`.
   */
  public async bootstrapFirebaseTokenViaPlaywright(
    role: LmsAuthRole
  ): Promise<CachedLmsFirebaseToken> {
    ensureQueueNotStopped();
    return await this.runWithRoleAuthLock(
      role,
      "bootstrap",
      { adoptNewerTokenIfAvailable: false },
      async (startEpoch) => await this.bootstrapFirebaseTokenViaPlaywrightUnlocked(role, startEpoch)
    );
  }

  /**
   * Internal unlocked re-authentication helper: tries Direct Auth API first (when enabled),
   * stops immediately on definitive auth/credential/MFA/CAPTCHA/role-mismatch errors,
   * and falls back cleanly to Playwright ONLY on protocol/endpoint incompatibility or missing API key.
   */
  private async reauthenticateRoleUnlocked(
    role: LmsAuthRole,
    startEpoch: number,
    options?: {
      cachedApiKeyHint?: string;
      forceFreshApiKey?: boolean;
      rejectedApiKey?: string;
      noPlaywrightFallback?: boolean;
    }
  ): Promise<CachedLmsFirebaseToken> {
    ensureQueueNotStopped();
    if (isLmsDirectAuthEnabled()) {
      try {
        return await this.loginViaDirectAuthApiUnlocked(
          role,
          startEpoch,
          options?.cachedApiKeyHint,
          options?.forceFreshApiKey || options?.rejectedApiKey
            ? {
                forceFreshApiKey: options?.forceFreshApiKey,
                rejectedApiKey: options?.rejectedApiKey,
              }
            : undefined
        );
      } catch (directErr) {
        if (isQueueStoppedError(directErr)) {
          throw directErr;
        }
        if (isTransientLmsNetworkError(directErr)) {
          throw markAsTransientAuthError(directErr, "isTransientDirectAuthError");
        }
        if (
          isLmsAuthFailureError(directErr) ||
          (directErr as any)?.isDefinitiveDirectAuthError === true ||
          isLmsTransientAuthError(directErr)
        ) {
          throw directErr;
        }
        // Protocol / endpoint incompatibility or missing API key -> fall back cleanly to Playwright SSO bootstrap
      }
    }
    if (options?.noPlaywrightFallback) {
      throw new Error(
        `${LMS_TOKEN_BOOTSTRAP_REQUIRED_PREFIX} Không thể đăng nhập LMS (${role}) qua Direct Auth API ở chế độ không mở trình duyệt.`
      );
    }
    return await this.bootstrapFirebaseTokenViaPlaywrightUnlocked(role, startEpoch);
  }

  /**
   * Pure local disk check (0 network, 0 Playwright) indicating whether a cached LMS Firebase
   * token matching the configured role username & JWT role claims is currently valid or refreshable via Google API.
   */
  public hasCachedOrRefreshableToken(role: LmsAuthRole): boolean {
    const expectedCreds = resolveLmsCredentialsForRole(role);
    const cached = readCachedLmsToken(role);
    if (!cached) return false;
    if (!doesTokenMatchExpectedUsername(cached, expectedCreds.username)) {
      return false;
    }
    if (!isCachedTokenRoleValid(role, cached)) {
      return false;
    }
    return isTokenWithinValidWindow(cached) || Boolean(cached.refreshToken && cached.firebaseApiKey);
  }

  /**
   * Returns a valid Firebase `idToken` for `TEACHER` or `ADMIN`, refreshing via Google API
   * when near expiry, authenticating via Direct Auth API when needed, and falling back to
   * Playwright ONLY on protocol incompatibility or when Direct Auth is disabled.
   * When `options?.noPlaywrightBootstrap` is `true`, NEVER opens Playwright and instead throws
   * a lightweight `[Token Bootstrap Required]` error if no valid/refreshable token is available.
   */
  public async getValidTokenRecord(
    role: LmsAuthRole,
    options?: { forceRefresh?: boolean; noPlaywrightBootstrap?: boolean; allowDirectAuth?: boolean }
  ): Promise<CachedLmsFirebaseToken> {
    ensureQueueNotStopped();
    const expectedCreds = resolveLmsCredentialsForRole(role);
    const initialCached = readCachedLmsToken(role);

    if (
      initialCached &&
      !options?.forceRefresh &&
      doesTokenMatchExpectedUsername(initialCached, expectedCreds.username) &&
      isCachedTokenRoleValid(role, initialCached) &&
      isTokenWithinValidWindow(initialCached)
    ) {
      return initialCached;
    }

    if (options?.noPlaywrightBootstrap && !options?.allowDirectAuth && !initialCached) {
      throw new Error(
        `${LMS_TOKEN_BOOTSTRAP_REQUIRED_PREFIX} Chưa có Firebase token LMS (${role}) hợp lệ trên đĩa để chạy chế độ thuần API không trình duyệt.`
      );
    }

    return await this.runWithRoleAuthLock(
      role,
      "auth",
      {
        adoptNewerTokenIfAvailable: !options?.forceRefresh,
        noPlaywrightBootstrap: Boolean(options?.noPlaywrightBootstrap),
        allowDirectAuth: Boolean(options?.allowDirectAuth),
      },
      async (startEpoch) => {
        let cached = readCachedLmsToken(role);
        let effectiveEpoch = startEpoch;
        if (!cached) {
          const rawDisk = readCachedLmsTokenRaw(role);
          if (rawDisk && !isCachedTokenRoleValid(role, rawDisk)) {
            invalidateCachedLmsTokenIfMatching(role, {
              expectedIdToken: rawDisk.idToken,
              expectedRefreshToken: rawDisk.refreshToken,
              expectedEpoch: startEpoch,
            });
            effectiveEpoch = getTokenEpoch(role);
          }
        }
        let apiKeyHint = cached?.firebaseApiKey || "";
        let forceFreshApiKey = false;
        let rejectedApiKey = "";

        if (cached && !doesTokenMatchExpectedUsername(cached, expectedCreds.username)) {
          invalidateCachedLmsTokenIfMatching(role, {
            expectedIdToken: cached.idToken,
            expectedRefreshToken: cached.refreshToken,
            expectedEpoch: effectiveEpoch,
          });
          effectiveEpoch = getTokenEpoch(role);
          cached = null;
        }

        if (cached && !options?.forceRefresh && isTokenWithinValidWindow(cached)) {
          return cached;
        }

        if (cached && cached.refreshToken && cached.firebaseApiKey) {
          try {
            return await this.refreshFirebaseIdTokenUnlocked(role, cached, effectiveEpoch);
          } catch (refreshErr) {
            if (isQueueStoppedError(refreshErr)) throw refreshErr;
            if (isLmsAuthFailureError(refreshErr)) throw refreshErr;
            if (isTransientLmsNetworkError(refreshErr)) {
              // Transient network error during refresh -> NEVER delete cached token or trigger login loop!
              throw markAsTransientAuthError(refreshErr, "isTransientRefreshError");
            }
            if (isLmsTransientAuthError(refreshErr)) {
              // Transient 429 / 5xx / PERMISSION_DENIED / FORBIDDEN / RATE_LIMIT_EXCEEDED / unknown 4xx
              // -> NEVER delete cached token or trigger login loop!
              throw refreshErr;
            }
            if (options?.noPlaywrightBootstrap && !options?.allowDirectAuth) {
              throw new Error(
                `${LMS_TOKEN_BOOTSTRAP_REQUIRED_PREFIX} Không gia hạn được Firebase token LMS (${role}) ở chế độ thuần API; cần đăng nhập lại trong hàng đợi.`
              );
            }
            if (
              isFirebaseApiKeyErrorCode((refreshErr as any)?.firebaseErrorCode) ||
              (refreshErr as any)?.isFirebaseApiKeyError === true
            ) {
              rejectedApiKey = cached.firebaseApiKey;
              apiKeyHint = "";
              forceFreshApiKey = true;
              clearPublicFirebaseApiKeyCacheForTest();
            }
            // Permanent refresh error -> proceed to Direct Auth / Playwright (API_KEY_* kept cached file intact until replacement)
          }
        }

        if (options?.noPlaywrightBootstrap && !options?.allowDirectAuth) {
          throw new Error(
            `${LMS_TOKEN_BOOTSTRAP_REQUIRED_PREFIX} Chưa có Firebase token LMS (${role}) hợp lệ trên đĩa để chạy chế độ thuần API không trình duyệt.`
          );
        }

        return await this.reauthenticateRoleUnlocked(role, effectiveEpoch, {
          cachedApiKeyHint: apiKeyHint,
          forceFreshApiKey,
          rejectedApiKey: rejectedApiKey || undefined,
          noPlaywrightFallback: Boolean(options?.noPlaywrightBootstrap),
        });
      }
    );
  }

  /**
   * Executes a MindX LMS GraphQL request with automatic auth refresh/re-auth:
   * - HTTP 403 / GraphQL `FORBIDDEN` without explicit token-invalid keywords is treated as
   *   `PERMISSION_FORBIDDEN` (NEVER deletes cached token, NEVER triggers refresh/re-login).
   * - Transient 5xx / 429 / network errors NEVER delete cached token.
   * - Reads (Queries) use dedicated short-TTL Keep-Alive (`useKeepAlive: true`) + transient socket retry;
   *   Writes (Mutations) ALWAYS use fresh socket (`agent: false`, `useKeepAlive: false`) + `maxTransportAttempts = 1`.
   * - If LMS returns `TOKEN_EXPIRED_OR_INVALID` (and for mutations ONLY when `isDefinitePreExecAuthRejection` is true):
   *   1) Coordinated single-flight refresh (or adopt newer token already refreshed by concurrent caller) & retry once.
   *   2) If still failing, stale-safe invalidate -> Direct Auth API (with Playwright fallback only on protocol mismatch),
   *      unless `noPlaywrightBootstrap: true`.
   */
  public async gql<T = any>(params: {
    role: LmsAuthRole;
    query: string;
    variables?: Record<string, unknown>;
    operationName?: string;
    timeoutMs?: number;
    noPlaywrightBootstrap?: boolean;
    beforeDispatch?: () => void;
    onBeforeTransportSend?: () => void;
  }): Promise<{ status: number; data: T | null; errors?: any[]; rawJson: any }> {
    ensureQueueNotStopped();
    const expectedCreds = resolveLmsCredentialsForRole(params.role);
    let tokenRec = await this.getValidTokenRecord(params.role, {
      noPlaywrightBootstrap: params.noPlaywrightBootstrap,
    });
    let tokenEpoch = getTokenEpoch(params.role);
    const activeSecrets = [
      expectedCreds.password,
      tokenRec.idToken,
      tokenRec.refreshToken,
      tokenRec.firebaseApiKey,
    ];

    const isMutationRequest = isGraphqlMutationQuery(params.query);
    const allowTransientRetry = !isMutationRequest;

    const executeWithToken = async (rec: CachedLmsFirebaseToken) => {
      activeSecrets.push(rec.idToken, rec.refreshToken, rec.firebaseApiKey);
      const bodyStr = JSON.stringify({
        query: params.query,
        ...(params.variables !== undefined ? { variables: params.variables } : {}),
        ...(params.operationName ? { operationName: params.operationName } : {}),
      });
      // Mutations strictly keep maxTransportAttempts = 1 and agent: false (useKeepAlive: false)!
      const maxTransportAttempts = allowTransientRetry ? 3 : 1;
      let resp!: LmsHttpTransportResponse;
      for (let attemptIdx = 0; attemptIdx < maxTransportAttempts; attemptIdx++) {
        try {
          if (params.beforeDispatch) {
            params.beforeDispatch();
          }
          resp = await mindxNodeHttpRequest({
            url: this.lmsApiUrl,
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Accept: "application/json",
              authorization: rec.idToken,
              "Content-Language": "vi",
            },
            body: bodyStr,
            timeoutMs: params.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS,
            useKeepAlive: allowTransientRetry,
            beforeDispatch: params.beforeDispatch,
            onBeforeTransportSend: params.onBeforeTransportSend,
          });
          break;
        } catch (netErr) {
          if (
            (netErr as any)?.isStrictWriteError === true ||
            attemptIdx + 1 >= maxTransportAttempts ||
            !isTransientLmsNetworkError(netErr)
          ) {
            throw netErr;
          }
          const retryDelayMs = globalForLmsHttp.__mindxLmsHttpTransportForTest
            ? 10
            : attemptIdx === 0
              ? 400
              : 1000;
          await paceLmsBatchRequest(retryDelayMs);
        }
      }
      let parsed: any = null;
      try {
        parsed = JSON.parse(resp.body.toString("utf8"));
      } catch {
        parsed = null;
      }
      return { status: resp.status, parsed };
    };

    try {
      // [P1-1] Check committed mutation payload across ALL HTTP statuses (200, 401, 403, 500, 502, 503...):
      // if a mutation ALREADY committed an ID in `data`, NEVER retry auth/bootstrap and NEVER discard `data`!
      const isCommittedMutationAttempt = (att: { status: number; parsed: any }) =>
        isMutationRequest && hasCommittedMutationPayload(att.parsed);
      // [A04 v3.9.32] For GraphQL mutations, ONLY retry auth refresh / re-auth when the
      // server response is BOTH a `TOKEN_EXPIRED_OR_INVALID` auth error AND a DEFINITE pre-execution rejection
      // (`isDefinitePreExecAuthRejection === true`: no committed payload, no non-null data leaves,
      // no nested child-field path, and not 5xx).
      const canRetryAuthOnAttempt = (att: { status: number; parsed: any }) => {
        if (classifyLmsHttpResponseError(att.status, att.parsed) !== "TOKEN_EXPIRED_OR_INVALID") {
          return false;
        }
        if (isMutationRequest) {
          return isDefinitePreExecAuthRejection(att.status, att.parsed);
        }
        return true;
      };

      let lastAttemptWasPreExecAuthRejected = false;
      const runAttempt = async (rec: CachedLmsFirebaseToken) => {
        // [P1-LMS2-401-DEADLOCK] Reset BEFORE dispatching each new attempt so if Retry #2 IS sent
        // and then hits a socket hang up / timeout / 5xx, the in-flight receipt MUST stay UNVERIFIED!
        lastAttemptWasPreExecAuthRejected = false;
        const att = await executeWithToken(rec);
        lastAttemptWasPreExecAuthRejected = isDefinitePreExecAuthRejection(att.status, att.parsed);
        return att;
      };

      const attachPreExecMetaIfNeeded = (err: unknown, httpStatus: number) => {
        if (lastAttemptWasPreExecAuthRejected && err && typeof err === "object") {
          (err as any).preExecAuthRejected = true;
          (err as any).httpStatus = httpStatus;
          (err as any).hasData = false;
        }
      };

      let attempt = await runAttempt(tokenRec);
      if (canRetryAuthOnAttempt(attempt)) {
        const failedTokenBeforeRetry1 = tokenRec;
        const failedEpochBeforeRetry1 = tokenEpoch;

        // Retry 1: Coordinated single-flight refresh (or adopt newer valid token already refreshed concurrently)
        let refreshedOk = false;
        let lastRefreshErr: unknown = null;
        try {
          const recovered = await this.runWithRoleAuthLock(
            params.role,
            "refresh",
            {
              failedIdToken: failedTokenBeforeRetry1.idToken,
              staleCheckEpoch: failedEpochBeforeRetry1,
              adoptNewerTokenIfAvailable: true,
            },
            async (startEpoch) => {
              const diskNow = readCachedLmsToken(params.role);
              if (
                diskNow &&
                diskNow.idToken &&
                diskNow.idToken !== failedTokenBeforeRetry1.idToken &&
                doesTokenMatchExpectedUsername(diskNow, expectedCreds.username) &&
                isTokenWithinValidWindow(diskNow)
              ) {
                return diskNow;
              }
              const targetToRefresh =
                diskNow &&
                diskNow.refreshToken &&
                diskNow.firebaseApiKey &&
                doesTokenMatchExpectedUsername(diskNow, expectedCreds.username)
                  ? diskNow
                  : failedTokenBeforeRetry1;
              if (!targetToRefresh.refreshToken || !targetToRefresh.firebaseApiKey) {
                const missingErr: any = new Error(
                  "Thiếu refreshToken hoặc firebaseApiKey để gia hạn phiên LMS."
                );
                missingErr.isMissingRefreshCreds = true;
                throw missingErr;
              }
              return await this.refreshFirebaseIdTokenUnlocked(
                params.role,
                targetToRefresh,
                startEpoch
              );
            }
          );
          tokenRec = recovered;
          tokenEpoch = getTokenEpoch(params.role);
          refreshedOk = true;
        } catch (refreshErr) {
          lastRefreshErr = refreshErr;
          if (isQueueStoppedError(refreshErr)) {
            throw refreshErr;
          }
          if (isTransientLmsNetworkError(refreshErr)) {
            const tagged = markAsTransientAuthError(refreshErr, "isTransientRefreshError");
            attachPreExecMetaIfNeeded(tagged, attempt.status);
            throw tagged;
          }
          if (isLmsAuthFailureError(refreshErr) || isLmsTransientAuthError(refreshErr)) {
            attachPreExecMetaIfNeeded(refreshErr, attempt.status);
            throw refreshErr;
          }
        }

        if (refreshedOk) {
          attempt = await runAttempt(tokenRec);
        }

        // Retry 2: If refresh failed permanently or LMS still rejects token with `TOKEN_EXPIRED_OR_INVALID`,
        // run coordinated re-auth (Direct Auth API -> Playwright fallback), unless `noPlaywrightBootstrap: true`.
        const stillNeedsReauth = isMutationRequest
          ? !refreshedOk
            ? lastAttemptWasPreExecAuthRejected
            : canRetryAuthOnAttempt(attempt)
          : !refreshedOk || canRetryAuthOnAttempt(attempt);

        if (stillNeedsReauth) {
          const failedTokenBeforeRetry2 = tokenRec;
          const failedEpochBeforeRetry2 = tokenEpoch;

          if (params.noPlaywrightBootstrap) {
            // Check if a concurrent request already wrote a newer valid token before invalidating!
            const diskNow = readCachedLmsToken(params.role);
            const hasConcurrentNewer =
              Boolean(diskNow && diskNow.idToken && diskNow.idToken !== failedTokenBeforeRetry2.idToken) &&
              getTokenEpoch(params.role) > failedEpochBeforeRetry2 &&
              doesTokenMatchExpectedUsername(diskNow!, expectedCreds.username) &&
              isTokenWithinValidWindow(diskNow!);

            if (hasConcurrentNewer && diskNow) {
              tokenRec = diskNow;
              tokenEpoch = getTokenEpoch(params.role);
              attempt = await runAttempt(tokenRec);
            } else {
              if (
                !refreshedOk &&
                lastRefreshErr &&
                (isLmsAuthFailureError(lastRefreshErr) ||
                  isLmsTransientAuthError(lastRefreshErr) ||
                  isTransientLmsNetworkError(lastRefreshErr))
              ) {
                const toThrow = isTransientLmsNetworkError(lastRefreshErr)
                  ? markAsTransientAuthError(lastRefreshErr, "isTransientRefreshError")
                  : lastRefreshErr;
                attachPreExecMetaIfNeeded(toThrow, attempt.status);
                throw toThrow;
              }
              const refreshFailedWithApiKeyErrNoBoot =
                !refreshedOk &&
                (isFirebaseApiKeyErrorCode((lastRefreshErr as any)?.firebaseErrorCode) ||
                  (lastRefreshErr as any)?.isFirebaseApiKeyError === true);
              if (!refreshFailedWithApiKeyErrNoBoot) {
                invalidateCachedLmsTokenIfMatching(params.role, {
                  expectedIdToken: failedTokenBeforeRetry2.idToken,
                  expectedRefreshToken: failedTokenBeforeRetry2.refreshToken,
                  expectedEpoch: failedEpochBeforeRetry2,
                });
              }
              const bootReqErr: any = new Error(
                `${LMS_TOKEN_BOOTSTRAP_REQUIRED_PREFIX} Phiên Firebase LMS (${params.role}) cần đăng nhập lại qua trình duyệt trong hàng đợi.`
              );
              attachPreExecMetaIfNeeded(bootReqErr, attempt.status);
              throw bootReqErr;
            }
          } else {
            try {
              tokenRec = await this.runWithRoleAuthLock(
                params.role,
                "bootstrap",
                {
                  failedIdToken: failedTokenBeforeRetry2.idToken,
                  staleCheckEpoch: failedEpochBeforeRetry2,
                  adoptNewerTokenIfAvailable: true,
                },
                async (startEpoch) => {
                  const diskNow = readCachedLmsToken(params.role);
                  if (
                    diskNow &&
                    diskNow.idToken &&
                    diskNow.idToken !== failedTokenBeforeRetry2.idToken &&
                    doesTokenMatchExpectedUsername(diskNow, expectedCreds.username) &&
                    isTokenWithinValidWindow(diskNow)
                  ) {
                    return diskNow;
                  }
                  const refreshFailedWithApiKeyErr =
                    !refreshedOk &&
                    (isFirebaseApiKeyErrorCode((lastRefreshErr as any)?.firebaseErrorCode) ||
                      (lastRefreshErr as any)?.isFirebaseApiKeyError === true);
                  if (refreshFailedWithApiKeyErr) {
                    clearPublicFirebaseApiKeyCacheForTest();
                  }
                  const previousApiKey =
                    diskNow?.firebaseApiKey || failedTokenBeforeRetry2.firebaseApiKey || "";
                  const apiKeyHint = refreshFailedWithApiKeyErr ? "" : previousApiKey;
                  if (!refreshFailedWithApiKeyErr) {
                    invalidateCachedLmsTokenIfMatching(params.role, {
                      expectedIdToken: failedTokenBeforeRetry2.idToken,
                      expectedRefreshToken: failedTokenBeforeRetry2.refreshToken,
                      expectedEpoch: startEpoch,
                    });
                  }
                  return await this.reauthenticateRoleUnlocked(params.role, getTokenEpoch(params.role), {
                    cachedApiKeyHint: apiKeyHint,
                    forceFreshApiKey: refreshFailedWithApiKeyErr,
                    rejectedApiKey: refreshFailedWithApiKeyErr ? previousApiKey || undefined : undefined,
                  });
                }
              );
              tokenEpoch = getTokenEpoch(params.role);
            } catch (bootErr) {
              attachPreExecMetaIfNeeded(bootErr, attempt.status);
              throw bootErr;
            }
            attempt = await runAttempt(tokenRec);
          }
        }
      }

      const hasGraphqlErrors =
        Boolean(attempt.parsed && typeof attempt.parsed === "object") &&
        Array.isArray(attempt.parsed.errors) &&
        attempt.parsed.errors.length > 0;
      const isApolloValidation400 = attempt.status === 400 && hasGraphqlErrors;
      const isCommittedMutationNon2xx = isCommittedMutationAttempt(attempt);

      if (
        (attempt.status < 200 || attempt.status >= 300) &&
        !isApolloValidation400 &&
        !isCommittedMutationNon2xx
      ) {
        const errMsg = hasGraphqlErrors && attempt.parsed.errors[0]?.message
          ? String(attempt.parsed.errors[0].message)
          : `LMS GraphQL HTTP ${attempt.status}`;
        const httpErr: any = new Error(redactSecrets(errMsg, activeSecrets));
        httpErr.httpStatus = attempt.status;
        httpErr.errorClass = classifyLmsHttpResponseError(attempt.status, attempt.parsed);
        httpErr.hasData = hasAnyNonNullLeafData(attempt.parsed?.data);
        if (hasNestedMutationExecutionError(attempt.parsed)) {
          httpErr.hasNestedExecutionError = true;
        }
        if (hasPostWriteAmbiguitySignal(attempt.parsed)) {
          httpErr.hasPostWriteAmbiguity = true;
        }
        if (isDefinitePreExecAuthRejection(attempt.status, attempt.parsed)) {
          httpErr.preExecAuthRejected = true;
        }
        throw httpErr;
      }

      if (!attempt.parsed || typeof attempt.parsed !== "object") {
        throw new Error(
          redactSecrets(
            `LMS GraphQL phản hồi không phải JSON hợp lệ (HTTP ${attempt.status}).`,
            activeSecrets
          )
        );
      }

      const redactErrorValue = (val: unknown): any => {
        if (typeof val === "string") {
          return redactSecrets(val, activeSecrets);
        }
        if (Array.isArray(val)) {
          return val.map((item) => redactErrorValue(item));
        }
        if (val && typeof val === "object") {
          const out: Record<string, any> = {};
          for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
            out[k] = redactErrorValue(v);
          }
          return out;
        }
        return val;
      };

      const safeErrors = hasGraphqlErrors
        ? (attempt.parsed.errors as any[]).map((e) => redactErrorValue(e))
        : undefined;
      const safeRawJson = safeErrors
        ? { ...attempt.parsed, errors: safeErrors }
        : attempt.parsed;

      return {
        status: attempt.status,
        data: (attempt.parsed.data ?? null) as T | null,
        ...(safeErrors ? { errors: safeErrors } : {}),
        rawJson: safeRawJson,
      };
    } catch (err) {
      if (
        isQueueStoppedError(err) ||
        isLmsTokenBootstrapRequiredError(err) ||
        (err as any)?.isStrictWriteError === true
      ) {
        throw err;
      }
      const wrapped: any = new Error(
        redactSecrets(sanitizeErrorMessage(err, activeSecrets), activeSecrets)
      );
      if (typeof (err as any)?.code === "string") {
        wrapped.code = (err as any).code;
      }
      if (typeof (err as any)?.httpStatus === "number") {
        wrapped.httpStatus = (err as any).httpStatus;
      }
      if (typeof (err as any)?.errorClass === "string") {
        wrapped.errorClass = (err as any).errorClass;
      }
      if (typeof (err as any)?.firebaseErrorCode === "string") {
        wrapped.firebaseErrorCode = (err as any).firebaseErrorCode;
      }
      if (typeof (err as any)?.hasData === "boolean") {
        wrapped.hasData = (err as any).hasData;
      }
      if ((err as any)?.hasNestedExecutionError === true) {
        wrapped.hasNestedExecutionError = true;
      }
      if ((err as any)?.hasPostWriteAmbiguity === true) {
        wrapped.hasPostWriteAmbiguity = true;
      }
      if ((err as any)?.preExecAuthRejected === true) {
        wrapped.preExecAuthRejected = true;
      }
      if ((err as any)?.isTransientRefreshError === true) {
        wrapped.isTransientRefreshError = true;
      }
      if ((err as any)?.isDefinitiveDirectAuthError === true) {
        wrapped.isDefinitiveDirectAuthError = true;
      }
      if ((err as any)?.isTransientDirectAuthError === true) {
        wrapped.isTransientDirectAuthError = true;
      }
      throw wrapped;
    }
  }

  public async listClasses(
    role: LmsAuthRole,
    payload: Record<string, unknown>,
    options?: {
      allowMinimalFallback?: boolean;
      timeoutMs?: number;
      noPlaywrightBootstrap?: boolean;
    }
  ): Promise<{
    data: any[];
    total: number | null;
    errors?: any[];
  }> {
    let res = await this.gql<any>({
      role,
      query: LMS_GET_CLASSES_QUERY,
      variables: { payload },
      operationName: "LmsGetClasses",
      timeoutMs: options?.timeoutMs,
      noPlaywrightBootstrap: options?.noPlaywrightBootstrap,
    });

    if (
      options?.allowMinimalFallback !== false &&
      ((Array.isArray(res.errors) && res.errors.length > 0) || !Array.isArray(res.data?.classes?.data))
    ) {
      res = await this.gql<any>({
        role,
        query: LMS_GET_CLASSES_MINIMAL_QUERY,
        variables: { payload },
        operationName: "LmsGetClassesMinimal",
        timeoutMs: options?.timeoutMs,
        noPlaywrightBootstrap: options?.noPlaywrightBootstrap,
      });
    }

    if (Array.isArray(res.errors) && res.errors.length > 0) {
      return { data: [], total: null, errors: res.errors };
    }

    const conn = res.data?.classes;
    const rows = Array.isArray(conn?.data) ? conn.data : [];
    const rawTotal = conn?.pagination?.total;
    const total =
      typeof rawTotal === "number" && Number.isFinite(rawTotal)
        ? rawTotal
        : typeof rawTotal === "string" && rawTotal.trim() !== "" && Number.isFinite(Number(rawTotal))
          ? Number(rawTotal)
          : null;

    return { data: rows, total };
  }

  public async findClassByCode(
    role: LmsAuthRole,
    rawClassCode: string,
    searchCandidates?: string[],
    options?: { timeoutMs?: number; noPlaywrightBootstrap?: boolean }
  ): Promise<any | null> {
    const normTarget = String(rawClassCode || "").trim().toUpperCase();
    if (!normTarget) return null;
    const candidates =
      Array.isArray(searchCandidates) && searchCandidates.length > 0
        ? searchCandidates
        : buildLmsSearchCandidatesPure(normTarget);
    const activeSecrets = [resolveLmsCredentialsForRole(role).password];

    for (const cand of candidates) {
      ensureQueueNotStopped();
      const res = await this.listClasses(
        role,
        {
          filter_textSearch: cand,
          pageIndex: 0,
          itemsPerPage: 20,
        },
        options
      );
      if (Array.isArray(res.errors) && res.errors.length > 0) {
        throw new Error(
          redactSecrets(
            String(res.errors[0]?.message || `GraphQL error tìm lớp ${normTarget}`),
            activeSecrets
          )
        );
      }
      const matched = res.data.find(
        (c: any) => String(c?.name || c?.code || "").trim().toUpperCase() === normTarget
      );
      if (matched) return matched;
    }
    return null;
  }

  public async getClassById(
    role: LmsAuthRole,
    lmsClassId: string,
    options?: {
      allowClassFieldFallback?: boolean;
      timeoutMs?: number;
      noPlaywrightBootstrap?: boolean;
    }
  ): Promise<{ clsPayload: any | null; error?: string }> {
    const cleanId = String(lmsClassId || "").trim();
    if (!cleanId) return { clsPayload: null, error: "Thiếu lmsClassId." };
    const activeSecrets = [resolveLmsCredentialsForRole(role).password];

    const attempts: Array<[string, string]> = [
      [LMS_GET_CLASS_BY_ID_QUERY, "GetClassById"],
      [LMS_GET_CLASS_BY_ID_SAFE_QUERY, "GetClassByIdSafe"],
      [LMS_GET_CLASS_BY_ID_MINIMAL_QUERY, "GetClassByIdMinimal"],
      ...(options?.allowClassFieldFallback
        ? ([
            [LMS_CLASS_FIELD_BY_ID_QUERY, "AdminGetClassFieldById"],
            [LMS_CLASS_FIELD_BY_ID_MINIMAL_QUERY, "AdminGetClassFieldByIdMinimal"],
          ] as Array<[string, string]>)
        : []),
    ];

    let lastErr = "";
    for (const [qText, opName] of attempts) {
      ensureQueueNotStopped();
      const res = await this.gql<any>({
        role,
        query: qText,
        variables: { id: cleanId },
        operationName: opName,
        timeoutMs: options?.timeoutMs,
        noPlaywrightBootstrap: options?.noPlaywrightBootstrap,
      });
      const payload =
        res.data?.classesById || res.data?.class || res.data?.getClassById || null;
      const hasErr = Array.isArray(res.errors) && res.errors.length > 0;
      if (!hasErr && payload && typeof payload === "object") {
        return { clsPayload: payload };
      }
      if (hasErr && !lastErr) {
        lastErr = String(res.errors![0]?.message || "GraphQL GetClassById error");
      }
    }

    return {
      clsPayload: null,
      error: redactSecrets(
        lastErr || "Không đọc được chi tiết lớp từ LMS GraphQL.",
        activeSecrets
      ),
    };
  }

  public async findStudentSubmissionByClass(
    role: LmsAuthRole,
    lmsClassId: string,
    options?: { timeoutMs?: number; noPlaywrightBootstrap?: boolean }
  ): Promise<{ submissionGqlData: any | null; error?: string }> {
    const cleanId = String(lmsClassId || "").trim();
    if (!cleanId) return { submissionGqlData: null, error: "Thiếu lmsClassId." };
    const activeSecrets = [resolveLmsCredentialsForRole(role).password];

    let res = await this.gql<any>({
      role,
      query: LMS_FIND_STUDENT_SUBMISSION_BY_CLASS_QUERY,
      variables: { payload: { classId: cleanId } },
      operationName: "FindStudentSubmissionByClass",
      timeoutMs: options?.timeoutMs,
      noPlaywrightBootstrap: options?.noPlaywrightBootstrap,
    });

    if (
      (Array.isArray(res.errors) && res.errors.length > 0) ||
      !res.data?.findStudentSubmissionByClass
    ) {
      const legacy = await this.gql<any>({
        role,
        query: LMS_FIND_STUDENT_SUBMISSION_BY_CLASS_LEGACY_QUERY,
        variables: { classId: cleanId },
        operationName: "FindStudentSubmissionByClassLegacy",
        timeoutMs: options?.timeoutMs,
        noPlaywrightBootstrap: options?.noPlaywrightBootstrap,
      });
      if (
        (!Array.isArray(legacy.errors) || legacy.errors.length === 0) &&
        legacy.data?.findStudentSubmissionByClass
      ) {
        res = legacy;
      }
    }

    if (Array.isArray(res.errors) && res.errors.length > 0) {
      return {
        submissionGqlData: null,
        error: redactSecrets(
          String(res.errors[0]?.message || "GraphQL FindStudentSubmissionByClass error"),
          activeSecrets
        ),
      };
    }

    return {
      submissionGqlData: res.data?.findStudentSubmissionByClass || null,
    };
  }

  /**
   * Fetches `StudentWork` rows via `findAllStudentWorks` with MindX LMS 20-item hard-cap bypass:
   * - Single-scope (`classSessionId` / `studentId`): queries that exact filter directly.
   *   If only `classSessionId` is provided and raw items `>= 20` (checked BEFORE filtering soft-deleted rows)
   *   and `studentIds` is provided, adaptively fans out by `studentId` and dedupes by `id`.
   * - Class-wide (`classSessionIds` / `studentIds`): runs 1 fast-path unfiltered query first; if `< 20` raw items,
   *   returns immediately in 1 HTTP call. If `>= 20`, fans out by `classSessionIds` (and fans out any overflowed
   *   session `>= 20` by `studentIds`), or directly by `studentIds` when `classSessionIds` is omitted.
   * - Fail-closed: if ANY query/sub-query fails (GraphQL error, invalid `data`, or network error), returns
   *   `{ works: null, error }` so callers NEVER mistake partial results for missing student works.
   */
  public async findAllStudentWorks(
    role: LmsAuthRole,
    lmsClassId: string,
    options?: FindAllStudentWorksOptions
  ): Promise<{
    works: any[] | null;
    error?: string;
    usedMinimalSchema?: boolean;
    truncated?: boolean;
    rosterCoverageWarning?: string;
    unverifiedExternalMissingSession?: boolean;
  }> {
    const cleanId = String(lmsClassId || "").trim();
    if (!cleanId) return { works: null, error: "Thiếu lmsClassId." };
    const activeSecrets = [resolveLmsCredentialsForRole(role).password];

    const singleSessionId = String(options?.classSessionId || "").trim();
    const singleStudentId = String(options?.studentId || "").trim();
    const sessionIdList = dedupeNonEmptyStrings(options?.classSessionIds);
    const sessionIdToNumber: Record<string, number> =
      options?.sessionIdToNumber && typeof options.sessionIdToNumber === "object"
        ? options.sessionIdToNumber
        : {};
    const studentIdList = dedupeNonEmptyStrings(options?.studentIds);
    const strictSingleSlotCapCheck = Boolean(options?.strictSingleSlotCapCheck);
    const expectedMinStudentCount =
      typeof options?.expectedMinStudentCount === "number" &&
      Number.isFinite(options.expectedMinStudentCount) &&
      options.expectedMinStudentCount > 0
        ? Math.floor(options.expectedMinStudentCount)
        : 0;
    const hasAuthoritativeRosterCount =
      expectedMinStudentCount > 0 && studentIdList.length >= expectedMinStudentCount;
    const studentIdSet = new Set(studentIdList);

    const SINGLE_SLOT_CAP_UNVERIFIED_ERR = `[Truncated] Buổi SPCK chạm trần cứng ${LMS_STUDENT_WORKS_HARD_CAP} bản ghi nhưng LMS không cung cấp tổng sĩ số/phân trang độc lập, nên không thể chứng minh đã đọc đủ học viên ngoài danh sách.`;
    const SINGLE_SESSION_MERGED_CAP_UNVERIFIED_ERR = `[Truncated] Buổi SPCK chạm trần cứng ${LMS_STUDENT_WORKS_HARD_CAP} bản ghi (gồm cả bản ghi thiếu classSessionId) nhưng LMS không cung cấp tổng sĩ số/phân trang độc lập, nên không thể chứng minh đã đọc đủ học viên ngoài danh sách.`;
    const ROSTER_COVERAGE_WARNING_MSG =
      "Lớp vượt mốc 20 sản phẩm và LMS chưa trả tổng sĩ số — chưa thể kiểm chứng bài thiếu mã buổi của học viên ngoài danh sách.";

    const countDistinctRawWorksPerSpckSession = (
      rows: any[]
    ): Record<12 | 13 | 14, number> => {
      const counts: Record<12 | 13 | 14, number> = { 12: 0, 13: 0, 14: 0 };
      for (const w of rows || []) {
        if (!w || typeof w !== "object") continue;
        const wSid = String(w.classSessionId || "").trim();
        let mappedSn: number | null = null;
        if (wSid && Object.prototype.hasOwnProperty.call(sessionIdToNumber, wSid)) {
          const candidate = Number(sessionIdToNumber[wSid]);
          if (Number.isInteger(candidate) && candidate > 0) mappedSn = candidate;
        }
        let explicitSn: number | null = null;
        const rawExplicit = w.classSessionNumber;
        if (
          rawExplicit !== null &&
          rawExplicit !== undefined &&
          String(rawExplicit).trim() !== ""
        ) {
          const parsed = Number(rawExplicit);
          if (Number.isInteger(parsed) && parsed > 0) explicitSn = parsed;
        }
        const targets = new Set<12 | 13 | 14>();
        if (mappedSn !== null && explicitSn !== null && mappedSn !== explicitSn) {
          if (mappedSn === 12 || mappedSn === 13 || mappedSn === 14) targets.add(mappedSn);
          if (explicitSn === 12 || explicitSn === 13 || explicitSn === 14) targets.add(explicitSn);
        } else if (mappedSn !== null) {
          if (mappedSn === 12 || mappedSn === 13 || mappedSn === 14) targets.add(mappedSn);
        } else if (explicitSn !== null) {
          if (explicitSn === 12 || explicitSn === 13 || explicitSn === 14) targets.add(explicitSn);
        }
        for (const sn of targets) {
          counts[sn]++;
        }
      }
      return counts;
    };

    const extractServerWorksTotal = (payload: any): number | null => {
      for (const raw of [
        payload?.pagination?.total,
        payload?.total,
        payload?.totalCount,
        payload?.count,
      ]) {
        if (raw === null || raw === undefined || raw === "") continue;
        const n = Number(raw);
        if (Number.isInteger(n) && n >= 0) return n;
      }
      return null;
    };

    const isRawWorkDeleted = (w: any): boolean => {
      if (!w || typeof w !== "object") return true;
      return (
        w.isDeleted === true ||
        String(w.isDeleted || "").trim().toLowerCase() === "true" ||
        String(w.status || "").trim().toUpperCase() === "DELETED"
      );
    };

    const findUnlistedStudentIds = (
      rows: any[],
      opts?: { activeOnly?: boolean }
    ): string[] => {
      if (studentIdSet.size === 0) return [];
      const missing: string[] = [];
      const seenMissing = new Set<string>();
      for (const w of rows || []) {
        if (opts?.activeOnly && isRawWorkDeleted(w)) continue;
        const sid = String(w?.studentId || "").trim();
        if (sid && !studentIdSet.has(sid) && !seenMissing.has(sid)) {
          seenMissing.add(sid);
          missing.push(sid);
        }
      }
      return missing;
    };

    let fullSchemaConfirmed = false;
    let useMinimalOnly = false;

    const makeOkResult = (
      lists: any[][],
      extra?: {
        rosterCoverageWarning?: string;
        unverifiedExternalMissingSession?: boolean;
      }
    ) => ({
      works: mergeDedupeStudentWorks(lists),
      usedMinimalSchema: useMinimalOnly,
      truncated: false,
      ...(extra?.rosterCoverageWarning
        ? { rosterCoverageWarning: extra.rosterCoverageWarning }
        : {}),
      ...(extra?.unverifiedExternalMissingSession
        ? { unverifiedExternalMissingSession: true }
        : {}),
    });
    const makeErrResult = (err?: string) => ({
      works: null as any[] | null,
      usedMinimalSchema: useMinimalOnly,
      error: err || "GraphQL findAllStudentWorks error",
    });
    const makeTruncatedResult = (customError?: string) => ({
      works: null as any[] | null,
      truncated: true,
      usedMinimalSchema: useMinimalOnly,
      error:
        customError ||
        `[Truncated] Phản hồi findAllStudentWorks chạm giới hạn ${LMS_STUDENT_WORKS_HARD_CAP} bản ghi (không thể xác minh đầy đủ).`,
    });
    const makeIncompleteRosterResult = (detail: string) =>
      makeTruncatedResult(
        `[Truncated] Danh sách học viên lớp chưa đầy đủ khi vượt trần ${LMS_STUDENT_WORKS_HARD_CAP} bản ghi (${detail}).`
      );
    const makeIncompleteRosterUnderCapResult = (unlistedCount: number) => ({
      works: null as any[] | null,
      truncated: false,
      usedMinimalSchema: useMinimalOnly,
      error: `[Incomplete Roster] Danh sách học viên lớp chưa đầy đủ (phát hiện ${unlistedCount} học viên có bài SPCK hoạt động ngoài danh sách lớp).`,
    });

    const queryOnce = async (scope: {
      classSessionId?: string;
      studentId?: string;
    }): Promise<{ rawWorks: any[] | null; serverTotal: number | null; error?: string }> => {
      ensureQueueNotStopped();
      const variables: Record<string, string> = { classId: cleanId };
      if (scope.classSessionId) variables.classSessionId = scope.classSessionId;
      if (scope.studentId) variables.studentId = scope.studentId;

      const runQuery = async (minimal: boolean) =>
        await this.gql<any>({
          role,
          query: minimal
            ? LMS_FIND_ALL_STUDENT_WORKS_MINIMAL_QUERY
            : LMS_FIND_ALL_STUDENT_WORKS_QUERY,
          variables,
          operationName: minimal ? "AdminFindWorksMinimal" : "AdminFindWorks",
          timeoutMs: options?.timeoutMs,
          noPlaywrightBootstrap: options?.noPlaywrightBootstrap,
        });

      try {
        let res = await runQuery(useMinimalOnly);
        const firstFailed =
          (Array.isArray(res.errors) && res.errors.length > 0) ||
          !Array.isArray(res.data?.findAllStudentWorks?.data);

        if (!firstFailed) {
          if (!useMinimalOnly) fullSchemaConfirmed = true;
          return {
            rawWorks: res.data.findAllStudentWorks.data,
            serverTotal: extractServerWorksTotal(res.data.findAllStudentWorks),
          };
        }

        // Only fall back to minimal schema on initial schema mismatch (never downgrade mid-fan-out)
        if (!useMinimalOnly && !fullSchemaConfirmed) {
          res = await runQuery(true);
          const minFailed =
            (Array.isArray(res.errors) && res.errors.length > 0) ||
            !Array.isArray(res.data?.findAllStudentWorks?.data);
          if (!minFailed) {
            useMinimalOnly = true;
            return {
              rawWorks: res.data.findAllStudentWorks.data,
              serverTotal: extractServerWorksTotal(res.data.findAllStudentWorks),
            };
          }
        }

        const errMsg =
          Array.isArray(res.errors) && res.errors.length > 0
            ? String(res.errors[0]?.message || "GraphQL findAllStudentWorks error")
            : "Phản hồi danh sách SPCK (findAllStudentWorks.data) từ LMS không hợp lệ.";
        return {
          rawWorks: null,
          serverTotal: null,
          error: redactSecrets(errMsg, activeSecrets),
        };
      } catch (err) {
        if (
          isQueueStoppedError(err) ||
          isLmsAuthFailureError(err) ||
          isLmsTransientAuthError(err)
        ) {
          throw err;
        }
        return {
          rawWorks: null,
          serverTotal: null,
          error: redactSecrets(sanitizeErrorMessage(err, activeSecrets), activeSecrets),
        };
      }
    };

    // Case 1: Single student + single session (leaf query -> fail-closed if >= 20)
    if (singleSessionId && singleStudentId) {
      const single = await queryOnce({
        classSessionId: singleSessionId,
        studentId: singleStudentId,
      });
      if (single.error || !single.rawWorks) {
        return makeErrResult(single.error);
      }
      if (single.rawWorks.length >= LMS_STUDENT_WORKS_HARD_CAP) {
        return makeTruncatedResult();
      }
      return makeOkResult([single.rawWorks]);
    }

    // Case 2: Single student (always query without classSessionId so works missing classSessionId are never hidden; fail-closed if >= 20)
    if (singleStudentId) {
      const single = await queryOnce({ studentId: singleStudentId });
      if (single.error || !single.rawWorks) {
        return makeErrResult(single.error);
      }
      if (single.rawWorks.length >= LMS_STUDENT_WORKS_HARD_CAP) {
        return makeTruncatedResult();
      }
      return makeOkResult([single.rawWorks]);
    }

    // Case 3: Single session (with adaptive student fan-out if raw items >= 20; fail-closed on leaf >= 20 or missing studentIds)
    if (singleSessionId) {
      const sessRes = await queryOnce({ classSessionId: singleSessionId });
      if (sessRes.error || !sessRes.rawWorks) {
        return makeErrResult(sessRes.error);
      }
      if (sessRes.rawWorks.length < LMS_STUDENT_WORKS_HARD_CAP) {
        if (studentIdList.length > 0) {
          const unlistedActive = findUnlistedStudentIds(sessRes.rawWorks, {
            activeOnly: true,
          });
          if (unlistedActive.length > 0) {
            return makeIncompleteRosterUnderCapResult(unlistedActive.length);
          }
        }
        return makeOkResult([sessRes.rawWorks]);
      }
      if (studentIdList.length === 0) {
        return makeTruncatedResult();
      }
      if (expectedMinStudentCount > 0 && studentIdList.length < expectedMinStudentCount) {
        return makeIncompleteRosterResult(
          `chỉ có ${studentIdList.length}/${expectedMinStudentCount} học viên trong danh sách lớp`
        );
      }
      const sessUnlisted = findUnlistedStudentIds(sessRes.rawWorks);
      if (sessUnlisted.length > 0) {
        return makeIncompleteRosterResult(
          `phát hiện ${sessUnlisted.length} học viên ngoài danh sách lớp`
        );
      }
      if (
        strictSingleSlotCapCheck &&
        !hasAuthoritativeRosterCount &&
        sessRes.serverTotal === null
      ) {
        return makeTruncatedResult(SINGLE_SLOT_CAP_UNVERIFIED_ERR);
      }
      const chunks: any[][] = [sessRes.rawWorks];
      for (const stuId of studentIdList) {
        const sub = await queryOnce({
          classSessionId: singleSessionId,
          studentId: stuId,
        });
        if (sub.error || !sub.rawWorks) {
          return makeErrResult(sub.error);
        }
        if (sub.rawWorks.length >= LMS_STUDENT_WORKS_HARD_CAP) {
          return makeTruncatedResult();
        }
        chunks.push(sub.rawWorks);
      }
      if (sessRes.serverTotal !== null) {
        const mergedSlot = mergeDedupeStudentWorks(chunks);
        if (mergedSlot.length < sessRes.serverTotal) {
          return makeTruncatedResult(
            `[Truncated] Buổi SPCK chỉ đọc được ${mergedSlot.length}/${sessRes.serverTotal} bản ghi so với tổng phân trang LMS (có thể còn học viên ngoài danh sách).`
          );
        }
      }
      return makeOkResult(chunks);
    }

    // Case 4: Class-wide query — fast-path 1 call when total raw works < 20
    const initial = await queryOnce({});
    if (initial.error || !initial.rawWorks) {
      return makeErrResult(initial.error);
    }
    if (initial.rawWorks.length < LMS_STUDENT_WORKS_HARD_CAP) {
      if (studentIdList.length > 0) {
        const unlistedActive = findUnlistedStudentIds(initial.rawWorks, {
          activeOnly: true,
        });
        if (unlistedActive.length > 0) {
          return makeIncompleteRosterUnderCapResult(unlistedActive.length);
        }
      }
      return makeOkResult([initial.rawWorks]);
    }

    // Hit 20-item hard cap (checked on raw data BEFORE filtering soft-deleted rows).
    // A8: Never stop after querying only `classSessionIds`, because works missing `classSessionId`
    // (e.g. `classSessionId: ""`, `classSessionNumber: 14`) would be invisible to session-scoped queries!
    // Require `studentIdList` to fan out WITHOUT `classSessionId` (fail-closed if empty or any student >= 20).
    if (studentIdList.length === 0) {
      return makeTruncatedResult();
    }
    if (expectedMinStudentCount > 0 && studentIdList.length < expectedMinStudentCount) {
      return makeIncompleteRosterResult(
        `chỉ có ${studentIdList.length}/${expectedMinStudentCount} học viên trong danh sách lớp`
      );
    }
    const initialUnlisted = findUnlistedStudentIds(initial.rawWorks);
    if (initialUnlisted.length > 0) {
      return makeIncompleteRosterResult(
        `phát hiện ${initialUnlisted.length} học viên ngoài danh sách lớp`
      );
    }

    const collectedLists: any[][] = [initial.rawWorks];
    // Always inspect every known SPCK session slot first (even if another slot ID is missing)
    // so unlisted students hidden past item #20 in any known slot are caught immediately (B7b),
    // and under strictSingleSlotCapCheck (Admin Center R3a/R3c), fail closed if any single slot
    // hits 20 without an authoritative independent total count.
    if (sessionIdList.length > 0) {
      const overflowSlots: Array<{
        slotId: string;
        initialRows: any[];
        serverTotal: number | null;
      }> = [];
      for (const slotId of sessionIdList) {
        const slotRes = await queryOnce({ classSessionId: slotId });
        if (slotRes.error || !slotRes.rawWorks) {
          return makeErrResult(slotRes.error);
        }
        const slotUnlisted = findUnlistedStudentIds(slotRes.rawWorks);
        if (slotUnlisted.length > 0) {
          return makeIncompleteRosterResult(
            `phát hiện ${slotUnlisted.length} học viên ngoài danh sách lớp`
          );
        }
        collectedLists.push(slotRes.rawWorks);
        if (slotRes.rawWorks.length >= LMS_STUDENT_WORKS_HARD_CAP) {
          if (
            strictSingleSlotCapCheck &&
            !hasAuthoritativeRosterCount &&
            slotRes.serverTotal === null
          ) {
            return makeTruncatedResult(SINGLE_SLOT_CAP_UNVERIFIED_ERR);
          }
          overflowSlots.push({
            slotId,
            initialRows: slotRes.rawWorks,
            serverTotal: slotRes.serverTotal,
          });
        }
      }
      for (const { slotId, initialRows, serverTotal } of overflowSlots) {
        const slotChunks: any[][] = [initialRows];
        for (const stuId of studentIdList) {
          const stuRes = await queryOnce({
            classSessionId: slotId,
            studentId: stuId,
          });
          if (stuRes.error || !stuRes.rawWorks) {
            return makeErrResult(stuRes.error);
          }
          if (stuRes.rawWorks.length >= LMS_STUDENT_WORKS_HARD_CAP) {
            return makeTruncatedResult();
          }
          slotChunks.push(stuRes.rawWorks);
          collectedLists.push(stuRes.rawWorks);
        }
        if (serverTotal !== null) {
          const mergedSlot = mergeDedupeStudentWorks(slotChunks);
          if (mergedSlot.length < serverTotal) {
            return makeTruncatedResult(
              `[Truncated] Buổi SPCK chỉ đọc được ${mergedSlot.length}/${serverTotal} bản ghi so với tổng phân trang LMS (có thể còn học viên ngoài danh sách).`
            );
          }
        }
      }
    }

    // Always fan out across all `studentIdList` WITHOUT `classSessionId` so works with missing
    // `classSessionId` (or belonging to a missing slot) are ALWAYS retrieved, failing closed if any student >= 20.
    for (const stuId of studentIdList) {
      const stuRes = await queryOnce({ studentId: stuId });
      if (stuRes.error || !stuRes.rawWorks) {
        return makeErrResult(stuRes.error);
      }
      if (stuRes.rawWorks.length >= LMS_STUDENT_WORKS_HARD_CAP) {
        return makeTruncatedResult();
      }
      collectedLists.push(stuRes.rawWorks);
    }

    const mergedAll = mergeDedupeStudentWorks(collectedLists);
    if (initial.serverTotal !== null) {
      if (mergedAll.length < initial.serverTotal) {
        return makeTruncatedResult(
          `[Truncated] Chỉ đọc được ${mergedAll.length}/${initial.serverTotal} bản ghi SPCK so với tổng phân trang LMS (có thể còn học viên ngoài danh sách).`
        );
      }
      return {
        works: mergedAll,
        usedMinimalSchema: useMinimalOnly,
        truncated: false,
      };
    }
    if (hasAuthoritativeRosterCount) {
      return {
        works: mergedAll,
        usedMinimalSchema: useMinimalOnly,
        truncated: false,
      };
    }
    if (strictSingleSlotCapCheck) {
      const sessionRawCounts = countDistinctRawWorksPerSpckSession(mergedAll);
      if (
        sessionRawCounts[12] >= LMS_STUDENT_WORKS_HARD_CAP ||
        sessionRawCounts[13] >= LMS_STUDENT_WORKS_HARD_CAP ||
        sessionRawCounts[14] >= LMS_STUDENT_WORKS_HARD_CAP
      ) {
        return makeTruncatedResult(SINGLE_SESSION_MERGED_CAP_UNVERIFIED_ERR);
      }
    }
    return {
      works: mergedAll,
      usedMinimalSchema: useMinimalOnly,
      truncated: false,
      rosterCoverageWarning: ROSTER_COVERAGE_WARNING_MSG,
      unverifiedExternalMissingSession: true,
    };
  }

  public async findClassesMissAttendOrComment(
    role: LmsAuthRole,
    variables: Record<string, unknown>,
    options?: { timeoutMs?: number; noPlaywrightBootstrap?: boolean }
  ): Promise<{ data: any[]; error?: string }> {
    const activeSecrets = [resolveLmsCredentialsForRole(role).password];
    let res = await this.gql<any>({
      role,
      query: LMS_MISS_ATTEND_CLASSES_QUERY,
      variables,
      operationName: "classesMissAttendOrComment",
      timeoutMs: options?.timeoutMs,
      noPlaywrightBootstrap: options?.noPlaywrightBootstrap,
    });

    if (
      (Array.isArray(res.errors) && res.errors.length > 0) ||
      !Array.isArray(res.data?.classesMissAttendOrComment?.data)
    ) {
      res = await this.gql<any>({
        role,
        query: LMS_MISS_ATTEND_MINIMAL_QUERY,
        variables,
        operationName: "classesMissAttendOrCommentMinimal",
        timeoutMs: options?.timeoutMs,
        noPlaywrightBootstrap: options?.noPlaywrightBootstrap,
      });
    }

    if (Array.isArray(res.errors) && res.errors.length > 0) {
      return {
        data: [],
        error: redactSecrets(
          String(res.errors[0]?.message || "GraphQL classesMissAttendOrComment error"),
          activeSecrets
        ),
      };
    }

    const list = res.data?.classesMissAttendOrComment?.data;
    return {
      data: Array.isArray(list) ? list : [],
    };
  }

  public async getTeacherByUserId(
    role: LmsAuthRole,
    userId: string,
    options?: { timeoutMs?: number; noPlaywrightBootstrap?: boolean }
  ): Promise<{
    id: string;
    username?: string;
    fullName?: string;
    email?: string;
    mainCentre?: { id: string; name: string };
  } | null> {
    const cleanUser = String(userId || "").trim();
    if (!cleanUser) return null;
    const res = await this.gql<any>({
      role,
      query: LMS_TEACHER_BY_USER_ID_QUERY,
      variables: { user: cleanUser },
      operationName: "teacherByUserId",
      timeoutMs: options?.timeoutMs,
      noPlaywrightBootstrap: options?.noPlaywrightBootstrap,
    });
    if (Array.isArray(res.errors) && res.errors.length > 0) {
      return null;
    }
    return res.data?.teacherByUserId || null;
  }

  public async getTeacherProfileByCurrentToken(
    role: LmsAuthRole = "TEACHER",
    options?: { timeoutMs?: number; forceRefresh?: boolean; noPlaywrightBootstrap?: boolean }
  ): Promise<TeacherProfileByTokenResult | null> {
    ensureQueueNotStopped();
    try {
      const tokenRec = await this.getValidTokenRecord(role, {
        noPlaywrightBootstrap: options?.noPlaywrightBootstrap,
      });
      const userId = String(tokenRec?.userId || "").trim();
      if (!userId) return null;

      const cacheKey = `${this.lmsApiUrl}::${role}::${userId}`;
      const currentTransport = globalForLmsHttp.__mindxLmsHttpTransportForTest || null;
      if (!globalForLmsHttp.__mindxLmsTeacherProfileCache) {
        globalForLmsHttp.__mindxLmsTeacherProfileCache = new Map();
      }
      const cached = globalForLmsHttp.__mindxLmsTeacherProfileCache.get(cacheKey);
      if (
        !options?.forceRefresh &&
        cached &&
        cached.transportRef === currentTransport &&
        Date.now() - cached.cachedAtMs < TEACHER_PROFILE_CACHE_TTL_MS
      ) {
        return cached.profile;
      }

      const rawTeacher = await this.getTeacherByUserId(role, userId, {
        timeoutMs: options?.timeoutMs,
        noPlaywrightBootstrap: options?.noPlaywrightBootstrap,
      });
      const tid = String(rawTeacher?.id || "").trim();
      if (!tid) return null;

      const profile: TeacherProfileByTokenResult = {
        id: tid,
        username: String(rawTeacher?.username || tokenRec.username || "").trim(),
        fullName: String(rawTeacher?.fullName || "").trim(),
        ...(rawTeacher?.email ? { email: String(rawTeacher.email).trim().toLowerCase() } : {}),
      };
      globalForLmsHttp.__mindxLmsTeacherProfileCache.set(cacheKey, {
        profile,
        cachedAtMs: Date.now(),
        transportRef: currentTransport,
      });
      return profile;
    } catch (err) {
      if (
        isQueueStoppedError(err) ||
        isLmsAuthFailureError(err) ||
        isLmsTransientAuthError(err)
      ) {
        throw err;
      }
      return null;
    }
  }

  /**
   * Fetches the paginated LMS Teacher Directory scoped strictly to the specified `centreIds`.
   * - Fail-closed on empty `centreIds` (never treats unscoped directory as verified/complete).
   * - Queries ONLY work `email` (never `personalEmail`).
   * - Falls back cleanly if the GraphQL schema rejects `pagination { total }`.
   * - Marks `directoryComplete = true` ONLY when zero GraphQL errors occurred and pagination
   *   terminally proved the end of the result set (`items.length < 100` or `collected >= total`).
   * - Respects `options.noPlaywrightBootstrap` so background HTTP-only sync never launches Playwright.
   */
  public async fetchTeachersDirectory(
    role: LmsAuthRole,
    centreIds: string[],
    options?: {
      timeoutMs?: number;
      noPlaywrightBootstrap?: boolean;
      maxPages?: number;
    }
  ): Promise<LmsTeachersDirectoryResult> {
    const cleanCentres = dedupeNonEmptyStrings(centreIds);
    if (cleanCentres.length === 0) {
      return {
        teachers: [],
        directoryComplete: false,
        pagesFetched: 0,
        error:
          "Thiếu phạm vi cơ sở (centreIds) khi tải danh bạ giáo viên LMS — bắt buộc chỉ định ít nhất 1 mã cơ sở.",
      };
    }

    const ITEMS_PER_PAGE = 100;
    const rawMaxPages = options?.maxPages;
    const maxPages =
      rawMaxPages !== undefined && Number.isFinite(Number(rawMaxPages))
        ? Math.max(1, Math.min(50, Math.floor(Number(rawMaxPages))))
        : 10;
    const activeSecrets = [resolveLmsCredentialsForRole(role).password];
    const queryVariants = [
      LMS_TEACHERS_DIRECTORY_QUERY_WITH_PAGINATION,
      LMS_TEACHERS_DIRECTORY_QUERY_NO_PAGINATION,
    ];

    const isGraphqlSchemaFieldError = (errors?: any[]): boolean => {
      if (!Array.isArray(errors) || errors.length === 0) return false;
      const combined = errors.map((e) => String(e?.message || "")).join(" | ");
      return /cannot query field|unknown field|unknown argument|did you mean|field .* doesn'?t exist|not defined by type|graphql_validation_failed/i.test(
        combined
      );
    };

    const extractDirectoryTotal = (conn: any): number | undefined => {
      const raw = conn?.pagination?.total;
      if (raw === null || raw === undefined || typeof raw === "boolean" || raw === "") {
        return undefined;
      }
      const n = Number(raw);
      return Number.isInteger(n) && n >= 0 ? n : undefined;
    };

    const collected: LmsTeacherDirectoryEntry[] = [];
    const seenIds = new Set<string>();
    let pagesFetched = 0;
    let totalReported: number | undefined = undefined;
    let activeVariantIdx = 0;
    let skippedMissingIdCount = 0;

    try {
      for (let pageIndex = 0; pageIndex < maxPages; pageIndex++) {
        ensureQueueNotStopped();
        let res = await this.gql<any>({
          role,
          query: queryVariants[activeVariantIdx],
          variables: {
            centres: cleanCentres,
            pageIndex,
          },
          operationName: "LmsTeachersDirectory",
          timeoutMs: options?.timeoutMs,
          noPlaywrightBootstrap: options?.noPlaywrightBootstrap,
        });

        while (
          pageIndex === 0 &&
          activeVariantIdx + 1 < queryVariants.length &&
          Array.isArray(res.errors) &&
          res.errors.length > 0 &&
          isGraphqlSchemaFieldError(res.errors)
        ) {
          activeVariantIdx++;
          res = await this.gql<any>({
            role,
            query: queryVariants[activeVariantIdx],
            variables: {
              centres: cleanCentres,
              pageIndex,
            },
            operationName: "LmsTeachersDirectory",
            timeoutMs: options?.timeoutMs,
            noPlaywrightBootstrap: options?.noPlaywrightBootstrap,
          });
        }

        if (Array.isArray(res.errors) && res.errors.length > 0) {
          return {
            teachers: collected,
            directoryComplete: false,
            pagesFetched,
            ...(totalReported !== undefined ? { totalReported } : {}),
            error: redactSecrets(
              String(res.errors[0]?.message || "GraphQL teachers directory error"),
              activeSecrets
            ),
          };
        }

        if (typeof res.status === "number" && (res.status < 200 || res.status >= 300)) {
          return {
            teachers: collected,
            directoryComplete: false,
            pagesFetched,
            ...(totalReported !== undefined ? { totalReported } : {}),
            error: `HTTP ${res.status} khi tải danh bạ giáo viên LMS (teachers).`,
          };
        }

        const conn = res.data?.teachers;
        const pageList = conn?.data;
        if (!conn || typeof conn !== "object" || !Array.isArray(pageList)) {
          return {
            teachers: collected,
            directoryComplete: false,
            pagesFetched,
            ...(totalReported !== undefined ? { totalReported } : {}),
            error: "Phản hồi danh bạ giáo viên LMS (teachers.data) không hợp lệ.",
          };
        }

        pagesFetched++;
        const pageTotal = extractDirectoryTotal(conn);
        if (pageTotal !== undefined) {
          totalReported =
            totalReported === undefined ? pageTotal : Math.max(totalReported, pageTotal);
        }

        let addedOnThisPage = 0;
        for (const item of pageList) {
          if (!item || typeof item !== "object") {
            skippedMissingIdCount++;
            continue;
          }
          const id = String((item as any).id ?? "").trim();
          if (!id) {
            skippedMissingIdCount++;
            continue;
          }
          if (seenIds.has(id)) continue;
          seenIds.add(id);
          collected.push({
            id,
            fullName: String((item as any).fullName ?? "").normalize("NFC").trim(),
            username: String((item as any).username ?? "").trim(),
            workEmail: sanitizeValidatedWorkEmail((item as any).email),
            isActive:
              (item as any).isActive !== false &&
              (item as any).isActive !== 0 &&
              String((item as any).isActive ?? "").trim().toLowerCase() !== "false",
          });
          addedOnThisPage++;
        }

        if (skippedMissingIdCount > 0) {
          return {
            teachers: collected,
            directoryComplete: false,
            pagesFetched,
            ...(totalReported !== undefined ? { totalReported } : {}),
            error: `Danh bạ giáo viên LMS có ${skippedMissingIdCount} bản ghi thiếu mã giáo viên (id) — không thể xác nhận đầy đủ.`,
          };
        }

        const makeEmptyDirectoryResult = (): LmsTeachersDirectoryResult => ({
          teachers: [],
          directoryComplete: false,
          pagesFetched,
          ...(totalReported !== undefined ? { totalReported } : {}),
          error:
            "Danh bạ giáo viên LMS trả về 0 giáo viên cho cơ sở này — từ chối xác nhận đầy đủ để bảo vệ danh bạ đã lưu.",
        });

        if (totalReported !== undefined && collected.length >= totalReported) {
          if (collected.length === 0) {
            return makeEmptyDirectoryResult();
          }
          return {
            teachers: collected,
            directoryComplete: true,
            pagesFetched,
            totalReported,
          };
        }

        if (pageList.length === 0) {
          if (totalReported !== undefined && collected.length < totalReported) {
            return {
              teachers: collected,
              directoryComplete: false,
              pagesFetched,
              totalReported,
              error: `Danh bạ giáo viên LMS chưa đủ (${collected.length}/${totalReported}) — trang ${pageIndex} trả rỗng sớm.`,
            };
          }
          if (collected.length === 0) {
            return makeEmptyDirectoryResult();
          }
          return {
            teachers: collected,
            directoryComplete: true,
            pagesFetched,
            ...(totalReported !== undefined ? { totalReported } : {}),
          };
        }

        if (addedOnThisPage === 0) {
          return {
            teachers: collected,
            directoryComplete: false,
            pagesFetched,
            ...(totalReported !== undefined ? { totalReported } : {}),
            error: `Phân trang danh bạ giáo viên LMS bị lặp dữ liệu tại trang ${pageIndex} (thu được ${collected.length}${totalReported !== undefined ? `/${totalReported}` : ""} giáo viên).`,
          };
        }

        if (pageList.length < ITEMS_PER_PAGE) {
          if (totalReported !== undefined && collected.length < totalReported) {
            continue;
          }
          if (collected.length === 0) {
            return makeEmptyDirectoryResult();
          }
          return {
            teachers: collected,
            directoryComplete: true,
            pagesFetched,
            ...(totalReported !== undefined ? { totalReported } : {}),
          };
        }
      }

      if (totalReported !== undefined && collected.length >= totalReported) {
        if (collected.length === 0) {
          return {
            teachers: [],
            directoryComplete: false,
            pagesFetched,
            totalReported,
            error:
              "Danh bạ giáo viên LMS trả về 0 giáo viên cho cơ sở này — từ chối xác nhận đầy đủ để bảo vệ danh bạ đã lưu.",
          };
        }
        return {
          teachers: collected,
          directoryComplete: true,
          pagesFetched,
          totalReported,
        };
      }

      return {
        teachers: collected,
        directoryComplete: false,
        pagesFetched,
        ...(totalReported !== undefined ? { totalReported } : {}),
        error: `Phân trang danh bạ giáo viên LMS chạm giới hạn ${maxPages} trang (thu được ${collected.length}${totalReported !== undefined ? `/${totalReported}` : ""} giáo viên, chưa xác nhận đủ danh bạ).`,
      };
    } catch (err) {
      if (
        isQueueStoppedError(err) ||
        isLmsAuthFailureError(err) ||
        isLmsTransientAuthError(err)
      ) {
        throw err;
      }
      return {
        teachers: collected,
        directoryComplete: false,
        pagesFetched,
        ...(totalReported !== undefined ? { totalReported } : {}),
        error: redactSecrets(
          err instanceof Error ? err.message : String(err || "Unknown error"),
          activeSecrets
        ),
      };
    }
  }

  /**
   * Fetches the current teacher's official LMS schedule (`findTeacherSchedule`) across past and upcoming months
   * and indexes `slotIdsByClassCode` (`classCode -> Set<slot._id>`).
   * Fail-safe: returns `null` on any GraphQL/network error so class sync falls back cleanly to slot attendance.
   */
  public async fetchMyTeacherScheduleSlotMap(options?: {
    role?: LmsAuthRole;
    lookbackDays?: number;
    lookaheadDays?: number;
    forceRefresh?: boolean;
    timeoutMs?: number;
  }): Promise<TeacherScheduleSlotMapResult | null> {
    ensureQueueNotStopped();
    const role: LmsAuthRole = options?.role || "TEACHER";
    const lookbackDays =
      typeof options?.lookbackDays === "number" && Number.isFinite(options.lookbackDays)
        ? Math.max(0, options.lookbackDays)
        : 120;
    const lookaheadDays =
      typeof options?.lookaheadDays === "number" && Number.isFinite(options.lookaheadDays)
        ? Math.max(0, options.lookaheadDays)
        : 150;

    try {
      const profile = await this.getTeacherProfileByCurrentToken(role, {
        timeoutMs: options?.timeoutMs,
        forceRefresh: options?.forceRefresh,
      });
      if (!profile?.id) return null;

      const cacheKey = `${this.lmsApiUrl}::${role}::${profile.id}::${lookbackDays}:${lookaheadDays}`;
      const currentTransport = globalForLmsHttp.__mindxLmsHttpTransportForTest || null;
      if (!globalForLmsHttp.__mindxLmsTeacherScheduleCache) {
        globalForLmsHttp.__mindxLmsTeacherScheduleCache = new Map();
      }
      const cached = globalForLmsHttp.__mindxLmsTeacherScheduleCache.get(cacheKey);
      if (
        !options?.forceRefresh &&
        cached &&
        cached.transportRef === currentTransport &&
        Date.now() - cached.cachedAtMs < TEACHER_SCHEDULE_CACHE_TTL_MS
      ) {
        return cached.data;
      }

      const nowMs = Date.now();
      const dateGte = new Date(nowMs - lookbackDays * 86_400_000).toISOString();
      const dateLte = new Date(nowMs + lookaheadDays * 86_400_000).toISOString();

      const res = await this.gql<any>({
        role,
        query: LMS_FIND_TEACHER_SCHEDULE_QUERY,
        variables: {
          payload: {
            teacherId_eq: profile.id,
            date_gte: dateGte,
            date_lte: dateLte,
          },
        },
        operationName: "FindTeacherSchedule",
        timeoutMs: options?.timeoutMs,
      });

      if (Array.isArray(res.errors) && res.errors.length > 0) {
        return null;
      }
      const rows = res.data?.findTeacherSchedule?.data;
      if (!Array.isArray(rows)) {
        return null;
      }

      const VN_OFFSET_MS = 7 * 60 * 60 * 1000;
      const formatVnYmd = (ms: number): string => {
        const vn = new Date(ms + VN_OFFSET_MS);
        const y = String(vn.getUTCFullYear()).padStart(4, "0");
        const m = String(vn.getUTCMonth() + 1).padStart(2, "0");
        const d = String(vn.getUTCDate()).padStart(2, "0");
        return `${y}-${m}-${d}`;
      };
      const parseRowVnYmd = (row: any): string => {
        for (const raw of [row?.date, row?.startTime, row?.endTime]) {
          if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
            return formatVnYmd(raw > 1e12 ? raw : raw * 1000);
          }
          const text = String(raw ?? "").trim();
          if (!text) continue;
          const dmyMatch = text.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/);
          if (dmyMatch) {
            return `${dmyMatch[3]}-${dmyMatch[2].padStart(2, "0")}-${dmyMatch[1].padStart(2, "0")}`;
          }
          if (/^\d{4}-\d{2}-\d{2}$/.test(text)) {
            return text;
          }
          const parsedMs = Date.parse(text);
          if (Number.isFinite(parsedMs)) {
            return formatVnYmd(parsedMs);
          }
        }
        return "";
      };

      const todayVnYmd = formatVnYmd(nowMs);
      const slotIdsByClassCode = new Map<string, Set<string>>();
      const upcomingSlotIdsByClassCode = new Map<string, Set<string>>();
      for (const row of rows) {
        const classNameRaw = row?.classSite?.class?.name || row?.classSite?.name || "";
        const classCode = String(classNameRaw).trim().toUpperCase();
        const slotId = String(row?.classSite?.slotId || "").trim();
        if (!classCode || !slotId) continue;
        let set = slotIdsByClassCode.get(classCode);
        if (!set) {
          set = new Set<string>();
          slotIdsByClassCode.set(classCode, set);
        }
        set.add(slotId);

        const rowVnYmd = parseRowVnYmd(row);
        if (!rowVnYmd || rowVnYmd >= todayVnYmd) {
          let upcomingSet = upcomingSlotIdsByClassCode.get(classCode);
          if (!upcomingSet) {
            upcomingSet = new Set<string>();
            upcomingSlotIdsByClassCode.set(classCode, upcomingSet);
          }
          upcomingSet.add(slotId);
        }
      }

      const result: TeacherScheduleSlotMapResult = {
        teacherId: profile.id,
        username: profile.username,
        fullName: profile.fullName,
        slotIdsByClassCode,
        upcomingSlotIdsByClassCode,
      };
      globalForLmsHttp.__mindxLmsTeacherScheduleCache.set(cacheKey, {
        data: result,
        cachedAtMs: Date.now(),
        transportRef: currentTransport,
      });
      return result;
    } catch (err) {
      if (
        isQueueStoppedError(err) ||
        isLmsAuthFailureError(err) ||
        isLmsTransientAuthError(err)
      ) {
        throw err;
      }
      return null;
    }
  }

  /**
   * Fetches all Session 14 student letters (`findStudentLettersPagination`) for a class with
   * full pagination, deduplication, GraphQL schema fallback, and strict completeness classification
   * (`COMPLETE` | `INCOMPLETE` | `ERROR`).
   */
  public async findStudentLettersByClass(
    role: LmsAuthRole,
    lmsClassId: string,
    options?: {
      timeoutMs?: number;
      itemsPerPage?: number;
      maxPages?: number;
      noPlaywrightBootstrap?: boolean;
    }
  ): Promise<{
    letters: any[];
    status: "COMPLETE" | "INCOMPLETE" | "ERROR";
    complete: boolean;
    total?: number;
    error?: string;
  }> {
    const cleanId = String(lmsClassId || "").trim();
    if (!cleanId) {
      return {
        letters: [],
        status: "ERROR",
        complete: false,
        error: "Thiếu mã lớp LMS (lmsClassId) khi tải danh sách Thư từ MindX.",
      };
    }

    const itemsPerPage = Math.max(
      1,
      Math.min(200, Math.floor(Number(options?.itemsPerPage) || 100))
    );
    const maxPages = Math.max(
      1,
      Math.min(50, Math.floor(Number(options?.maxPages) || 20))
    );

    const queryVariants = [
      LMS_FIND_STUDENT_LETTERS_BY_CLASS_QUERY,
      `
        query FindStudentLettersByClass($classId: String!, $pageIndex: Int = 0, $itemsPerPage: Int = 100) {
          findStudentLettersPagination(
            payload: { classId_equals: $classId, pageIndex: $pageIndex, itemsPerPage: $itemsPerPage }
          ) {
            data {
              id
              classId
              studentId
              status
              content
              approvedContent
              sourceContent
              macros {
                key
                value
              }
            }
            total
          }
        }
      `,
      `
        query FindStudentLettersByClass($classId: String!, $pageIndex: Int = 0, $itemsPerPage: Int = 100) {
          findStudentLettersPagination(
            payload: { classId_equals: $classId, pageIndex: $pageIndex, itemsPerPage: $itemsPerPage }
          ) {
            data {
              id
              classId
              studentId
              status
              content
              approvedContent
              sourceContent
              macros {
                key
                value
              }
            }
          }
        }
      `,
      `
        query FindStudentLettersByClass($classId: String!, $pageIndex: Int = 0, $itemsPerPage: Int = 100) {
          findStudentLettersPagination(
            payload: { classId_equals: $classId, pageIndex: $pageIndex, itemsPerPage: $itemsPerPage }
          ) {
            data {
              id
              studentId
              status
              content
              approvedContent
              macros {
                key
                value
              }
            }
          }
        }
      `,
    ];

    const isGraphqlSchemaFieldError = (errors?: any[]): boolean => {
      if (!Array.isArray(errors) || errors.length === 0) return false;
      const combined = errors.map((e) => String(e?.message || "")).join(" | ");
      return /cannot query field|unknown field|unknown argument|did you mean|field .* doesn'?t exist|not defined by type|graphql_validation_failed/i.test(
        combined
      );
    };

    const extractLettersTotal = (conn: any): number | null => {
      for (const raw of [
        conn?.total,
        conn?.pagination?.total,
        conn?.totalCount,
        conn?.count,
      ]) {
        if (raw === null || raw === undefined || typeof raw === "boolean" || raw === "") {
          continue;
        }
        const n = Number(raw);
        if (Number.isInteger(n) && n >= 0) return n;
      }
      return null;
    };

    const makeLetterDedupeKey = (letter: any): string => {
      const id = String(letter?.id || letter?._id || "").trim();
      if (id) return `id:${id}`;
      const cid = String(letter?.classId || "").trim();
      const sid = String(letter?.studentId || "").trim();
      const st = String(letter?.status || "").trim();
      const content = String(letter?.content || "").slice(0, 120);
      const approved = String(letter?.approvedContent || "").slice(0, 120);
      const macrosSig = Array.isArray(letter?.macros)
        ? letter.macros
            .map((m: any) => `${String(m?.key || "")}=${String(m?.value || "").slice(0, 40)}`)
            .join(";")
        : "";
      return `fb:${cid}|${sid}|${st}|${content}|${approved}|${macrosSig}`;
    };

    const collected: any[] = [];
    const seenKeys = new Set<string>();
    let knownTotal: number | null = null;
    let activeVariantIdx = 0;

    try {
      for (let pageIndex = 0; pageIndex < maxPages; pageIndex++) {
        let res = await this.gql<any>({
          role,
          query: queryVariants[activeVariantIdx],
          variables: {
            classId: cleanId,
            pageIndex,
            itemsPerPage,
          },
          operationName: "FindStudentLettersByClass",
          timeoutMs: options?.timeoutMs,
          noPlaywrightBootstrap: options?.noPlaywrightBootstrap,
        });

        // On page 0, gracefully fall back across optional schema fields (`pagination.total`, `total`, `classId`, `sourceContent`)
        // ONLY when the server returns a GraphQL schema validation error.
        while (
          pageIndex === 0 &&
          activeVariantIdx + 1 < queryVariants.length &&
          Array.isArray(res.errors) &&
          res.errors.length > 0 &&
          isGraphqlSchemaFieldError(res.errors)
        ) {
          activeVariantIdx++;
          res = await this.gql<any>({
            role,
            query: queryVariants[activeVariantIdx],
            variables: {
              classId: cleanId,
              pageIndex,
              itemsPerPage,
            },
            operationName: "FindStudentLettersByClass",
            timeoutMs: options?.timeoutMs,
            noPlaywrightBootstrap: options?.noPlaywrightBootstrap,
          });
        }

        if (Array.isArray(res.errors) && res.errors.length > 0) {
          return {
            letters: collected,
            status: "ERROR",
            complete: false,
            ...(knownTotal !== null ? { total: knownTotal } : {}),
            error: String(
              res.errors[0]?.message || "GraphQL findStudentLettersPagination error"
            ),
          };
        }

        if (typeof res.status === "number" && (res.status < 200 || res.status >= 300)) {
          return {
            letters: collected,
            status: "ERROR",
            complete: false,
            ...(knownTotal !== null ? { total: knownTotal } : {}),
            error: `HTTP ${res.status} khi tải danh sách Thư từ MindX (findStudentLettersPagination).`,
          };
        }

        const conn = res.data?.findStudentLettersPagination;
        const pageList = conn?.data;
        if (!conn || typeof conn !== "object" || !Array.isArray(pageList)) {
          return {
            letters: collected,
            status: "ERROR",
            complete: false,
            ...(knownTotal !== null ? { total: knownTotal } : {}),
            error:
              "Phản hồi danh sách Thư từ MindX (findStudentLettersPagination.data) từ LMS không hợp lệ.",
          };
        }

        const pageTotal = extractLettersTotal(conn);
        if (pageTotal !== null) {
          knownTotal = knownTotal === null ? pageTotal : Math.max(knownTotal, pageTotal);
        }

        let addedOnThisPage = 0;
        for (const item of pageList) {
          if (!item || typeof item !== "object") continue;
          const key = makeLetterDedupeKey(item);
          if (!seenKeys.has(key)) {
            seenKeys.add(key);
            collected.push(item);
            addedOnThisPage++;
          }
        }

        if (knownTotal !== null && collected.length >= knownTotal) {
          return {
            letters: collected,
            status: "COMPLETE",
            complete: true,
            total: knownTotal,
          };
        }

        if (pageList.length === 0) {
          if (knownTotal !== null && collected.length < knownTotal) {
            return {
              letters: collected,
              status: "INCOMPLETE",
              complete: false,
              total: knownTotal,
              error: `Danh sách Thư từ MindX chưa đủ (${collected.length}/${knownTotal}) — trang ${pageIndex} trả rỗng sớm.`,
            };
          }
          return {
            letters: collected,
            status: "COMPLETE",
            complete: true,
            ...(knownTotal !== null ? { total: knownTotal } : {}),
          };
        }

        if (pageIndex > 0 && addedOnThisPage === 0) {
          return {
            letters: collected,
            status: "INCOMPLETE",
            complete: false,
            ...(knownTotal !== null ? { total: knownTotal } : {}),
            error: `Phân trang findStudentLettersPagination bị lặp dữ liệu tại trang ${pageIndex} (thu được ${collected.length}${knownTotal !== null ? `/${knownTotal}` : ""} thư).`,
          };
        }

        if (pageList.length < itemsPerPage) {
          if (knownTotal !== null && collected.length < knownTotal) {
            // Server returned a smaller page cap than requested `itemsPerPage` while `total` indicates more pages.
            continue;
          }
          return {
            letters: collected,
            status: "COMPLETE",
            complete: true,
            ...(knownTotal !== null ? { total: knownTotal } : {}),
          };
        }
      }

      if (knownTotal !== null && collected.length >= knownTotal) {
        return {
          letters: collected,
          status: "COMPLETE",
          complete: true,
          total: knownTotal,
        };
      }

      return {
        letters: collected,
        status: "INCOMPLETE",
        complete: false,
        ...(knownTotal !== null ? { total: knownTotal } : {}),
        error: `Phân trang findStudentLettersPagination chạm giới hạn ${maxPages} trang (thu được ${collected.length}${knownTotal !== null ? `/${knownTotal}` : ""} thư, chưa xác nhận đủ toàn lớp).`,
      };
    } catch (err) {
      if (
        isQueueStoppedError(err) ||
        isLmsAuthFailureError(err) ||
        isLmsTransientAuthError(err)
      ) {
        throw err;
      }
      return {
        letters: collected,
        status: "ERROR",
        complete: false,
        ...(knownTotal !== null ? { total: knownTotal } : {}),
        error: err instanceof Error ? err.message : String(err || "Unknown error"),
      };
    }
  }
}

export const lmsHttpClient = new LmsHttpClient();
