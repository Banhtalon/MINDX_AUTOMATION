import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Cookie, Page } from "playwright";
import { browserManager } from "./browser-manager";
import { SELECTORS } from "./selectors";
import { config, getDynamicAdminConfig } from "../config";
import { createNetworkInterceptor } from "./network-interceptor";
import { assertPathAllowed } from "../security/path-allowlist";
import { redactSecrets, sanitizeErrorMessage } from "../security/secret-redactor";
import { ensureQueueNotStopped } from "../teaching/teaching-http-client";

export type LmsAuthRole = "TEACHER" | "ADMIN";

export interface AuthOptions {
  role?: LmsAuthRole;
  /** Inspect current page without calling page.goto() so in-flight SSO callbacks are never aborted. */
  skipNavigation?: boolean;
  /** Override SPA hydration poll attempts (500ms each). */
  maxPollAttempts?: number;
  /** Skip the initial pre-login checkAuthStatus() call when caller (e.g. ensureAuthenticated) already checked. */
  skipPreAuthCheck?: boolean;
}

export interface AuthStatusResult {
  system: "TEACHING" | "LMS";
  isAuthenticated: boolean;
  currentUrl: string;
  username: string;
  role?: LmsAuthRole;
  detectedIdentity?: string;
}

export interface MindxRoleSessionSnapshot {
  role: LmsAuthRole;
  username: string;
  cookies: Cookie[];
  localStorage: Record<string, string>;
  savedAt: string;
}

export interface MindxRoleStateFile {
  TEACHER?: MindxRoleSessionSnapshot;
  ADMIN?: MindxRoleSessionSnapshot;
}

export interface AdminRoleSessionAdapter {
  getCredentials(role: LmsAuthRole): { username: string; password: string };
  captureCurrentSnapshot(expectedRole: LmsAuthRole): Promise<MindxRoleSessionSnapshot>;
  restoreSnapshot(snapshot: MindxRoleSessionSnapshot): Promise<void>;
  ensureRoleAuthenticated(role: LmsAuthRole): Promise<{
    page: Page | null;
    detectedIdentity: string;
  }>;
  verifyActiveIdentity(expectedUsername: string): Promise<string>;
}

export function isMindxAuthDomain(domainOrHost: string): boolean {
  const clean = String(domainOrHost || "")
    .trim()
    .replace(/^\.+/, "")
    .toLowerCase();
  if (!clean) return false;
  return /(^|\.)mindx\.(edu|net|com)\.vn$/i.test(clean);
}

export function filterMindxCookiesForBackup(cookies: Cookie[]): Cookie[] {
  if (!Array.isArray(cookies)) return [];
  return cookies.filter((c) => isMindxAuthDomain(c?.domain || ""));
}

export function resolveLmsCredentialsForRole(role: LmsAuthRole = "TEACHER"): {
  username: string;
  password: string;
} {
  if (role === "ADMIN") {
    const adminCfg = getDynamicAdminConfig();
    return {
      username: adminCfg.adminLmsUsername,
      password: adminCfg.adminLmsPassword,
    };
  }
  return {
    username: (process.env.LMS_USERNAME || process.env.MINDX_USERNAME || config.lmsUsername || "").trim(),
    password: process.env.LMS_PASSWORD || process.env.MINDX_PASSWORD || config.lmsPassword || "",
  };
}

export function matchesExpectedLmsIdentity(
  detectedIdentity: string,
  expectedUsername: string
): boolean {
  const det = String(detectedIdentity || "").trim().toLowerCase();
  const exp = String(expectedUsername || "").trim().toLowerCase();
  if (!det || !exp) return false;
  if (det === exp) return true;
  if (det.includes("@") && exp.includes("@")) {
    return false;
  }

  const detLocal = det.includes("@") ? det.split("@")[0] : det;
  const expLocal = exp.includes("@") ? exp.split("@")[0] : exp;
  if (!detLocal || !expLocal) return false;
  return detLocal === expLocal;
}

function tryDecodeJwtPayload(token: string): Record<string, unknown> | null {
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

function pickIdentityFromObject(obj: unknown, depth: number = 0): string {
  if (!obj || typeof obj !== "object" || depth > 4) return "";
  const rec = obj as Record<string, unknown>;
  const directKeys = ["email", "preferred_username", "upn", "username", "userName", "unique_name"];
  for (const key of directKeys) {
    const val = rec[key];
    if (typeof val === "string" && val.trim() && val.trim().length <= 120) {
      return val.trim().toLowerCase();
    }
  }
  if (typeof rec.sub === "string" && rec.sub.includes("@")) {
    return rec.sub.trim().toLowerCase();
  }
  for (const nestedKey of ["profile", "user", "account", "idTokenClaims"]) {
    if (rec[nestedKey] && typeof rec[nestedKey] === "object") {
      const hit = pickIdentityFromObject(rec[nestedKey], depth + 1);
      if (hit) return hit;
    }
  }
  return "";
}

export function extractIdentityFromJwtOrStorageDump(
  storageDump: Record<string, string>,
  authHeader?: string
): string {
  if (authHeader) {
    const jwtObj = tryDecodeJwtPayload(authHeader);
    const hit = pickIdentityFromObject(jwtObj);
    if (hit) return hit;
  }
  if (!storageDump || typeof storageDump !== "object") return "";
  for (const [key, rawVal] of Object.entries(storageDump)) {
    const val = String(rawVal || "").trim();
    if (!val) continue;
    const directJwt = tryDecodeJwtPayload(val);
    if (directJwt) {
      const hit = pickIdentityFromObject(directJwt);
      if (hit) return hit;
    }
    if (val.startsWith("{") || val.startsWith("[")) {
      try {
        const parsed = JSON.parse(val);
        if (parsed && typeof parsed === "object") {
          for (const k of Object.keys(parsed as Record<string, unknown>)) {
            const v = (parsed as Record<string, unknown>)[k];
            if (typeof v === "string" && v.split(".").length === 3) {
              const jwtObj = tryDecodeJwtPayload(v);
              const hit = pickIdentityFromObject(jwtObj);
              if (hit) return hit;
            }
          }
          const direct = pickIdentityFromObject(parsed);
          if (direct) return direct;
        }
      } catch {
        // ignore non-JSON entries
      }
    }
    if (key.toLowerCase().includes("email") && val.includes("@")) {
      return val.toLowerCase();
    }
  }
  return "";
}

export function resolveRoleStateFilePath(): string {
  const customDir = process.env.MINDX_ROLE_STATE_DIR?.trim();
  if (customDir) {
    return assertPathAllowed(
      path.join(path.resolve(process.cwd(), customDir), "mindx_role_state.json")
    );
  }
  if (
    process.env.NODE_ENV === "test" ||
    Boolean(process.env.MINDX_DB_PATH?.trim()) ||
    Boolean(process.env.MINDX_DATA_DIR?.trim())
  ) {
    // Anti-leak test guard (v3.9.52): mirror resolveLmsTokenDir() — never read/write
    // live `playwright-auth/mindx_role_state.json` when isolated via NODE_ENV=test,
    // MINDX_DB_PATH, or MINDX_DATA_DIR without an explicit MINDX_ROLE_STATE_DIR.
    return path.join(
      os.tmpdir(),
      `mindx-role-state-test-${process.pid}`,
      "mindx_role_state.json"
    );
  }
  return assertPathAllowed(
    path.join(path.resolve(process.cwd(), "playwright-auth"), "mindx_role_state.json")
  );
}

function readRoleStateFile(): MindxRoleStateFile {
  const filePath = resolveRoleStateFilePath();
  if (!fs.existsSync(filePath)) return {};
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? (parsed as MindxRoleStateFile) : {};
  } catch {
    return {};
  }
}

function writeRoleStateSnapshot(snapshot: MindxRoleSessionSnapshot): void {
  const filePath = resolveRoleStateFilePath();
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const current = readRoleStateFile();
  current[snapshot.role] = {
    ...snapshot,
    cookies: filterMindxCookiesForBackup(snapshot.cookies),
  };
  fs.writeFileSync(filePath, JSON.stringify(current, null, 2), "utf8");
}

export function invalidateRoleStateSnapshot(role: LmsAuthRole): void {
  try {
    const filePath = resolveRoleStateFilePath();
    if (!fs.existsSync(filePath)) return;
    const current = readRoleStateFile();
    if (role in current) {
      delete current[role];
      fs.writeFileSync(filePath, JSON.stringify(current, null, 2), "utf8");
    }
  } catch {
    // ignore snapshot cleanup errors
  }
}

export function parseUrlParts(rawUrl: string): { hostname: string; pathname: string } {
  try {
    const parsed = new URL(rawUrl);
    return {
      hostname: parsed.hostname.toLowerCase(),
      pathname: parsed.pathname.toLowerCase(),
    };
  } catch {
    return { hostname: "", pathname: "" };
  }
}

export function isLoginHostOrPath(rawUrl: string, targetHost: string): boolean {
  const { hostname, pathname } = parseUrlParts(rawUrl);
  if (!hostname) return false;
  const normalizedTargetHost = targetHost.toLowerCase();
  if (
    hostname.includes("base.mindx.edu.vn") ||
    hostname.includes("id.mindx.edu.vn") ||
    hostname.startsWith("auth.") ||
    hostname.startsWith("sso.") ||
    hostname.startsWith("login.")
  ) {
    return true;
  }
  if (
    pathname.includes("/login") ||
    pathname.includes("/signin") ||
    pathname.includes("/auth")
  ) {
    return true;
  }
  return hostname !== normalizedTargetHost;
}

type SsoLoginErrorCode =
  | "USER_DISABLED"
  | "MFA_REQUIRED"
  | "WRONG_CREDENTIALS"
  | "CAPTCHA_REQUIRED";

function getAuthDebugScreenshotPath(system: "TEACHING" | "LMS"): string {
  const filename = `debug_auth_${system}_failed.png`;
  const overrideDir = process.env.MINDX_DEBUG_SCREENSHOT_DIR?.trim();
  return overrideDir ? `${overrideDir.replace(/[\\/]+$/, "")}/${filename}` : `data/${filename}`;
}

function formatRedactedUrlHostPath(rawUrl: string, extraSecrets: string[] = []): string {
  const { hostname, pathname } = parseUrlParts(rawUrl);
  const hostPath = hostname
    ? `${hostname}${pathname || "/"}`
    : String(rawUrl || "").split("?")[0].split("#")[0];
  return redactSecrets(hostPath || "<unknown>", extraSecrets);
}

async function saveAuthFailureScreenshotSafely(
  page: any,
  system: "TEACHING" | "LMS"
): Promise<void> {
  if (typeof page?.screenshot !== "function") return;
  try {
    await page.screenshot({ path: getAuthDebugScreenshotPath(system) });
  } catch {
    // ignore debug screenshot errors
  }
}

async function detectSsoLoginError(page: {
  url: () => string;
  evaluate: <T>(fn: () => T) => Promise<T>;
  locator?: (selector: string) => any;
}): Promise<SsoLoginErrorCode | null> {
  try {
    const currentUrl = String(page.url() || "").toLowerCase();
    const isSsoOrLoginPage =
      currentUrl.includes("/login") ||
      currentUrl.includes("/signin") ||
      currentUrl.includes("/auth") ||
      currentUrl.includes("base.mindx.edu.vn") ||
      currentUrl.includes("id.mindx.edu.vn") ||
      currentUrl.includes("auth.") ||
      currentUrl.includes("sso.");
    if (!isSsoOrLoginPage) {
      return null;
    }
    const bodyText = await page.evaluate(() => document.body?.innerText || "").catch(() => "");
    if (/USER_DISABLED|userDisabled|bị khóa|vô hiệu hóa/i.test(bodyText)) {
      return "USER_DISABLED";
    }
    if (
      /totp-enrollment-required|otpauth:\/\/totp|xác thực 2 lớp|two[- ]factor|2fa\b|authenticator\s+code|mã\s+xác\s+thực\s+otp|nhập\s+mã\s+otp/i.test(
        bodyText
      )
    ) {
      return "MFA_REQUIRED";
    }
    if (
      /wrongLoginCredentials|INVALID_LOGIN_CREDENTIALS|invalid\s+(?:email|username|password|credentials)|incorrect\s+(?:email|username|password)|sai\s+(?:tài\s+khoản|email|tên\s+đăng\s+nhập|mật\s+khẩu)|không\s+chính\s+xác|tài\s+khoản\s+không\s+tồn\s+tại/i.test(
        bodyText
      )
    ) {
      return "WRONG_CREDENTIALS";
    }
    if (
      /verify\s+you\s+are\s+human|i'?m\s+not\s+a\s+robot|xác\s+minh\s+bạn\s+không\s+phải\s+robot|vui\s+lòng\s+xác\s+nhận\s+captcha|cloudflare\s+turnstile/i.test(
        bodyText
      )
    ) {
      return "CAPTCHA_REQUIRED";
    }
    if (typeof page.locator === "function") {
      const captchaVisible = await page
        .locator(
          'iframe[src*="recaptcha/api2/bframe"], iframe[src*="hcaptcha.com/captcha"], iframe[src*="challenges.cloudflare.com/turnstile"]'
        )
        .first()
        .isVisible()
        .catch(() => false);
      if (captchaVisible) {
        return "CAPTCHA_REQUIRED";
      }
    }
    return null;
  } catch {
    return null;
  }
}

function formatSsoLoginErrorMessage(code: SsoLoginErrorCode, username: string): string {
  if (code === "USER_DISABLED") {
    return `Tài khoản LMS "${username}" đang bị vô hiệu hóa trên MindX SSO (USER_DISABLED). Vui lòng kiểm tra đúng tên miền tài khoản đang hoạt động (@mindx.com.vn / @mindx.edu.vn / @mindx.net.vn) trong .env.local.`;
  }
  if (code === "MFA_REQUIRED") {
    return `Tài khoản LMS "${username}" yêu cầu xác thực 2 lớp (TOTP MFA), không thể tự động đăng nhập ngầm (MFA_REQUIRED).`;
  }
  if (code === "CAPTCHA_REQUIRED") {
    return `Trang đăng nhập LMS yêu cầu xác minh CAPTCHA cho "${username}", không thể tự động đăng nhập ngầm (CAPTCHA_REQUIRED). Vui lòng mở trình duyệt xác minh thủ công.`;
  }
  return `Sai tài khoản hoặc mật khẩu đăng nhập LMS cho "${username}" (wrongLoginCredentials). Vui lòng kiểm tra lại trong .env.local.`;
}

const PREFERRED_LMS_AUTH_COOKIE_NAMES = [
  "session",
  "id_token",
  "access_token",
  "lms_token",
  "auth_token",
  "token",
];

export function extractIdentityFromMindxCookies(cookies: Cookie[]): string {
  const mindxCookies = [...filterMindxCookiesForBackup(cookies)].sort((a, b) => {
    const ai = PREFERRED_LMS_AUTH_COOKIE_NAMES.indexOf(String(a?.name || "").toLowerCase());
    const bi = PREFERRED_LMS_AUTH_COOKIE_NAMES.indexOf(String(b?.name || "").toLowerCase());
    return (ai === -1 ? 99 : ai) - (bi === -1 ? 99 : bi);
  });
  for (const c of mindxCookies) {
    const raw = String(c?.value || "").trim();
    if (!raw) continue;
    let decoded = raw;
    try {
      decoded = decodeURIComponent(raw).trim();
    } catch {
      decoded = raw;
    }
    const cookieKey = String(c?.name || "cookie");
    const hit = extractIdentityFromJwtOrStorageDump({ [cookieKey]: decoded }, decoded);
    if (hit) return hit;
  }
  return "";
}

async function isAnyMatchingLocatorVisible(
  page: { locator: (selector: string) => any },
  selector: string,
  maxElementsToCheck: number = 10
): Promise<boolean> {
  try {
    const loc = page.locator(selector);
    if (!loc) return false;
    const firstVisible = await loc.first().isVisible().catch(() => false);
    if (firstVisible) return true;
    if (typeof loc.count === "function" && typeof loc.nth === "function") {
      const total = await loc.count().catch(() => 0);
      const limit = Math.min(total, maxElementsToCheck);
      for (let idx = 1; idx < limit; idx++) {
        const visible = await loc.nth(idx).isVisible().catch(() => false);
        if (visible) return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

export class AuthService {
  /**
   * Captures current MindX localStorage on lms.mindx.edu.vn safely (esbuild __name safe).
   */
  public async readLmsStorageDump(page: Page): Promise<{
    localStorage: Record<string, string>;
    domIdentityHint: string;
  }> {
    await page.evaluate("window.__name = window.__name || function(f){ return f; }").catch(() => {});
    return await page
      .evaluate(() => {
        const out: Record<string, string> = {};
        try {
          for (let i = 0; i < window.localStorage.length; i++) {
            const k = window.localStorage.key(i);
            if (k) out[k] = window.localStorage.getItem(k) || "";
          }
        } catch {
          // ignore storage errors
        }
        let domHint = "";
        try {
          const bodyText = document.body?.innerText || "";
          const emailMatch = bodyText.match(/[a-zA-Z0-9._%+-]+@mindx\.(?:edu|net|com)\.vn/i);
          if (emailMatch) domHint = emailMatch[0].toLowerCase();
        } catch {
          // ignore DOM read errors
        }
        return { localStorage: out, domIdentityHint: domHint };
      })
      .catch(() => ({ localStorage: {}, domIdentityHint: "" }));
  }

  public async detectActiveLmsIdentity(page: Page): Promise<string> {
    const { hostname } = parseUrlParts(page.url());
    const targetHost = parseUrlParts(config.lmsUrl).hostname;
    if (hostname !== targetHost) {
      return "";
    }
    const { localStorage, domIdentityHint } = await this.readLmsStorageDump(page);
    const fromStorage = extractIdentityFromJwtOrStorageDump(localStorage);
    if (fromStorage) return fromStorage;

    try {
      const cookies = await page.context().cookies();
      const hit = extractIdentityFromMindxCookies(cookies);
      if (hit) return hit;
    } catch {
      // ignore cookie read errors
    }

    return domIdentityHint || "";
  }

  public async captureMindxRoleSnapshot(
    role: LmsAuthRole,
    expectedUsername?: string
  ): Promise<MindxRoleSessionSnapshot> {
    const page = await browserManager.getPage();
    const context = page.context();
    const allCookies = await context.cookies();
    const mindxCookies = filterMindxCookiesForBackup(allCookies);
    const { hostname } = parseUrlParts(page.url());
    const lmsHost = parseUrlParts(config.lmsUrl).hostname;
    const { localStorage } =
      hostname === lmsHost
        ? await this.readLmsStorageDump(page)
        : { localStorage: {} as Record<string, string> };
    const detected =
      extractIdentityFromJwtOrStorageDump(localStorage) ||
      extractIdentityFromMindxCookies(mindxCookies);
    return {
      role,
      username: (detected || expectedUsername || resolveLmsCredentialsForRole(role).username || "").trim(),
      cookies: mindxCookies,
      localStorage,
      savedAt: new Date().toISOString(),
    };
  }

  public async applyMindxRoleSnapshot(snapshot: MindxRoleSessionSnapshot): Promise<void> {
    const page = await browserManager.getPage();
    const context = page.context();
    // Selective MindX-only cookie wipe: leaves Google Drive & other domain sessions 100% intact
    await context.clearCookies({ domain: /(^|\.)mindx\.(edu|net|com)\.vn$/i });

    const cookiesToRestore = filterMindxCookiesForBackup(snapshot.cookies);
    if (cookiesToRestore.length > 0) {
      await context.addCookies(cookiesToRestore);
    }

    const lmsOrigin = `${new URL(config.lmsUrl).origin}/`;
    const currentHost = parseUrlParts(page.url()).hostname;
    const targetHost = parseUrlParts(config.lmsUrl).hostname;
    if (currentHost !== targetHost) {
      await page.goto(lmsOrigin, { waitUntil: "domcontentloaded", timeout: 25000 }).catch(() => {});
    }

    await page.evaluate("window.__name = window.__name || function(f){ return f; }").catch(() => {});
    await page
      .evaluate((storageEntries: Record<string, string>) => {
        try {
          window.localStorage.clear();
          window.sessionStorage.clear();
          for (const [k, v] of Object.entries(storageEntries || {})) {
            window.localStorage.setItem(k, String(v));
          }
        } catch {
          // ignore storage errors
        }
      }, snapshot.localStorage || {})
      .catch(() => {});

    await page.goto(`${config.lmsUrl.replace(/\/$/, "")}/admin/classes`, {
      waitUntil: "domcontentloaded",
      timeout: 25000,
    }).catch(() => {});
    for (let waitAttempt = 0; waitAttempt < 8; waitAttempt++) {
      await page.waitForTimeout(500);
      const hasPwd = await page
        .locator(SELECTORS.auth.lms.passwordInput)
        .first()
        .isVisible()
        .catch(() => false);
      if (hasPwd) {
        break;
      }
      if (parseUrlParts(page.url()).hostname === targetHost) {
        await page.waitForTimeout(500);
        break;
      }
    }
  }

  public async clearMindxAuthState(): Promise<void> {
    const page = await browserManager.getPage();
    const context = page.context();
    await context.clearCookies({ domain: /(^|\.)mindx\.(edu|net|com)\.vn$/i });
    const currentHost = parseUrlParts(page.url()).hostname;
    if (isMindxAuthDomain(currentHost)) {
      await page.evaluate("window.__name = window.__name || function(f){ return f; }").catch(() => {});
      await page
        .evaluate(() => {
          try {
            window.localStorage.clear();
            window.sessionStorage.clear();
          } catch {
            // ignore
          }
        })
        .catch(() => {});
    }
  }

  /**
   * Checks whether the user is already authenticated on LMS or Teaching
   * using the persistent browser context.
   * Strictly parses hostname and pathname (never trusting query strings like ?callbackUrl=...)
   * and waits for client-side SSO redirects to settle before concluding authenticated status.
   */
  public async checkAuthStatus(
    system: "TEACHING" | "LMS",
    options?: AuthOptions
  ): Promise<AuthStatusResult> {
    const page = await browserManager.getPage();
    const role: LmsAuthRole = options?.role ?? "TEACHER";
    const targetUrl = system === "TEACHING" ? config.teachingUrl : config.lmsUrl;
    const creds = system === "LMS" ? resolveLmsCredentialsForRole(role) : null;
    const username = system === "TEACHING" ? config.teachingUsername : creds!.username;
    const targetHost = parseUrlParts(targetUrl).hostname;

    const pwdSelector =
      system === "TEACHING"
        ? SELECTORS.auth.teaching.passwordInput
        : SELECTORS.auth.lms.passwordInput;
    const indicatorSelector =
      system === "TEACHING"
        ? SELECTORS.auth.teaching.loggedInIndicator
        : SELECTORS.auth.lms.loggedInIndicator;

    try {
      const currentUrl = page.url();
      const currentParts = parseUrlParts(currentUrl);

      // If already sitting on a visible login form for this flow, return false immediately
      const initialHasPwd = await isAnyMatchingLocatorVisible(page, pwdSelector);
      if (initialHasPwd && currentParts.hostname) {
        const isRelevantLoginHost =
          system === "LMS"
            ? isMindxAuthDomain(currentParts.hostname)
            : currentParts.hostname === targetHost;
        if (isRelevantLoginHost) {
          return { system, isAuthenticated: false, currentUrl, username, role };
        }
      }

      // Navigate to target system if not currently on targetHost (skip while awaiting an in-flight SSO redirect)
      if (
        !options?.skipNavigation &&
        (currentParts.hostname !== targetHost || isLoginHostOrPath(currentUrl, targetHost))
      ) {
        await page.goto(targetUrl, { waitUntil: "domcontentloaded", timeout: 25000 });
        await page.waitForTimeout(1000);
      }

      // Poll to let client-side SPA session checks / Vite chunks / SSO redirects settle
      const maxPollAttempts =
        typeof options?.maxPollAttempts === "number" && options.maxPollAttempts > 0
          ? Math.floor(options.maxPollAttempts)
          : system === "LMS"
            ? 24
            : 12;
      for (let attempt = 0; attempt < maxPollAttempts; attempt++) {
        ensureQueueNotStopped();
        const activeUrl = page.url();
        const { hostname } = parseUrlParts(activeUrl);

        const hasPasswordInput = await isAnyMatchingLocatorVisible(page, pwdSelector);

        if (hasPasswordInput || isLoginHostOrPath(activeUrl, targetHost)) {
          return { system, isAuthenticated: false, currentUrl: activeUrl, username, role };
        }

        const hasIndicator = await isAnyMatchingLocatorVisible(page, indicatorSelector);

        const hasAppContent = await isAnyMatchingLocatorVisible(
          page,
          'table, nav, aside, .MuiDrawer-paper, .MuiDrawer-paperAnchorDockedLeft, .MuiAppBar-root, .MuiAvatar-root, [data-testid="sidebar"] .MuiDrawer-paper, .MuiSimpleTreeView-root, [role="tree"], .ant-layout-sider, .ant-menu, a[href*="class"], .class-card, .avatar, [data-testid="user-profile"], button:has-text("Đăng xuất")'
        );

        if (hostname === targetHost && (hasIndicator || hasAppContent) && !hasPasswordInput) {
          // Wait briefly to confirm no in-flight client-side redirect to base.mindx.edu.vn/login
          await page.waitForTimeout(500);
          const confirmUrl = page.url();
          const confirmHasPwd = await isAnyMatchingLocatorVisible(page, pwdSelector);
          if (!confirmHasPwd && !isLoginHostOrPath(confirmUrl, targetHost)) {
            let detectedIdentity = "";
            if (system === "LMS") {
              detectedIdentity = await this.detectActiveLmsIdentity(page);
              if (
                detectedIdentity &&
                username &&
                !matchesExpectedLmsIdentity(detectedIdentity, username)
              ) {
                return {
                  system,
                  isAuthenticated: false,
                  currentUrl: confirmUrl,
                  username,
                  role,
                  detectedIdentity,
                };
              }
            }
            return {
              system,
              isAuthenticated: true,
              currentUrl: confirmUrl,
              username,
              role,
              ...(detectedIdentity ? { detectedIdentity } : {}),
            };
          }
          return {
            system,
            isAuthenticated: false,
            currentUrl: confirmUrl,
            username,
            role,
          };
        }

        await page.waitForTimeout(500);
      }

      return {
        system,
        isAuthenticated: false,
        currentUrl: page.url(),
        username,
        role,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err ?? "");
      if (/QUEUE_STOPPED/i.test(msg)) {
        throw err;
      }
      return {
        system,
        isAuthenticated: false,
        currentUrl: page.url(),
        username,
        role,
      };
    }
  }

  /**
   * Attempts automatic login for LMS or Teaching using credentials from environment.
   */
  public async login(
    system: "TEACHING" | "LMS",
    options?: AuthOptions
  ): Promise<{ success: boolean; message: string; detectedIdentity?: string }> {
    const page = await browserManager.getPage();
    const interceptor = createNetworkInterceptor(page);
    const role: LmsAuthRole = options?.role ?? "TEACHER";

    const targetUrl = system === "TEACHING" ? config.teachingUrl : config.lmsUrl;
    const creds = system === "LMS" ? resolveLmsCredentialsForRole(role) : null;
    const username = system === "TEACHING" ? config.teachingUsername : creds!.username;
    const password = system === "TEACHING" ? config.teachingPassword : creds!.password;

    if (!username || !password) {
      return {
        success: false,
        message:
          system === "LMS" && role === "ADMIN"
            ? "Chưa cấu hình tài khoản ADMIN_LMS_USERNAME / ADMIN_LMS_PASSWORD trong .env.local."
            : `Chưa cấu hình tài khoản hoặc mật khẩu ${system} trong .env.local`,
      };
    }

    const userInputSelector =
      system === "TEACHING"
        ? SELECTORS.auth.teaching.emailInput
        : SELECTORS.auth.lms.usernameInput;
    const passwordSelector =
      system === "TEACHING"
        ? SELECTORS.auth.teaching.passwordInput
        : SELECTORS.auth.lms.passwordInput;
    const submitSelector =
      system === "TEACHING"
        ? SELECTORS.auth.teaching.submitButton
        : SELECTORS.auth.lms.submitButton;

    try {
      // If switching LMS role and saved snapshot exists in role cache, try restoring it first
      if (system === "LMS") {
        if (!options?.skipPreAuthCheck) {
          const preStatus = await this.checkAuthStatus("LMS", { role });
          if (preStatus.isAuthenticated) {
            const snap = await this.captureMindxRoleSnapshot(role, username);
            writeRoleStateSnapshot(snap);
            return {
              success: true,
              message: `Đã đăng nhập sẵn trên LMS (${role})`,
              detectedIdentity: preStatus.detectedIdentity,
            };
          }
        }

        const roleState = readRoleStateFile();
        const cached = roleState[role];
        const cachedMatches = Boolean(
          cached &&
            matchesExpectedLmsIdentity(cached.username, username) &&
            (!cached.username.includes("@") ||
              !username.includes("@") ||
              cached.username.trim().toLowerCase() === username.trim().toLowerCase())
        );
        if (cached && !cachedMatches) {
          invalidateRoleStateSnapshot(role);
        }
        if (cached && cachedMatches) {
          await this.applyMindxRoleSnapshot(cached);
          const restoredStatus = await this.checkAuthStatus("LMS", { role });
          if (restoredStatus.isAuthenticated) {
            return {
              success: true,
              message: `Đã khôi phục phiên LMS (${role}) cho ${username}`,
              detectedIdentity: restoredStatus.detectedIdentity,
            };
          }
        }

        // Different role active or session expired -> wipe only MindX auth state before SSO login
        await this.clearMindxAuthState();
      }

      const currentUrl = page.url();
      const { hostname: currentHost } = parseUrlParts(currentUrl);
      const targetHost = parseUrlParts(targetUrl).hostname;
      const isAlreadyOnRelevantLoginForm =
        (await isAnyMatchingLocatorVisible(page, passwordSelector)) &&
        (system === "LMS"
          ? isMindxAuthDomain(currentHost)
          : currentHost === targetHost);

      if (!isAlreadyOnRelevantLoginForm) {
        await page.goto(targetUrl, { waitUntil: "domcontentloaded", timeout: 30000 });
        await page.waitForTimeout(1000);

        const status = await this.checkAuthStatus(system, {
          role,
          skipNavigation: true,
          maxPollAttempts: system === "LMS" ? 4 : 6,
        });
        if (status.isAuthenticated) {
          if (system === "LMS") {
            const snap = await this.captureMindxRoleSnapshot(role, username);
            writeRoleStateSnapshot(snap);
          }
          return {
            success: true,
            message: `Đã đăng nhập sẵn trên ${system}`,
            detectedIdentity: status.detectedIdentity,
          };
        }
      }

      // If LMS is on an intermediate landing screen with a Login button before redirecting to SSO form, click it
      const passwordInput = page.locator(passwordSelector).first();
      const isPwdReadySoon = await passwordInput
        .waitFor({ state: "visible", timeout: 4000 })
        .then(() => true)
        .catch(() => false);

      if (!isPwdReadySoon) {
        const ssoEntryBtn = page
          .locator(
            'button:has-text("Đăng nhập"), button:has-text("Login"), a:has-text("Đăng nhập"), a:has-text("Login")'
          )
          .first();
        if (await ssoEntryBtn.isVisible().catch(() => false)) {
          await ssoEntryBtn.click().catch(() => {});
          await page.waitForTimeout(1500);
        }
      }

      const fillAndSubmit = async (loginUser: string) => {
        const usernameInput = page.locator(userInputSelector).first();
        await usernameInput.waitFor({ state: "visible", timeout: 25000 });
        await usernameInput.click({ force: true }).catch(() => {});
        await usernameInput.fill("");
        await usernameInput.fill(loginUser);
        if ((await usernameInput.inputValue().catch(() => "")).trim() !== loginUser.trim()) {
          await usernameInput.pressSequentially(loginUser, { delay: 15 });
        }

        await passwordInput.waitFor({ state: "visible", timeout: 25000 });
        await passwordInput.click({ force: true }).catch(() => {});
        await passwordInput.fill("");
        await passwordInput.fill(password);
        if (!(await passwordInput.inputValue().catch(() => ""))) {
          await passwordInput.pressSequentially(password, { delay: 15 });
        }

        await interceptor.dismissForbiddenToast();

        const submitBtn = page.locator(submitSelector).first();
        await submitBtn.waitFor({ state: "visible", timeout: 10000 });
        await submitBtn.click();
      };

      await fillAndSubmit(username);

      let triedBareRetry = false;
      const checkSsoErrorWithRetry = async (): Promise<{
        success: false;
        message: string;
      } | null> => {
        let ssoErr = await detectSsoLoginError(page);
        if (
          ssoErr === "WRONG_CREDENTIALS" &&
          system === "LMS" &&
          username.includes("@") &&
          !triedBareRetry
        ) {
          const bareUser = username.split("@")[0].trim();
          if (bareUser) {
            triedBareRetry = true;
            await fillAndSubmit(bareUser);
            await page.waitForTimeout(1200);
            ssoErr = await detectSsoLoginError(page);
          }
        }
        if (ssoErr) {
          return {
            success: false,
            message: formatSsoLoginErrorMessage(ssoErr, username),
          };
        }
        return null;
      };

      // Catch fast SSO toast errors (e.g. USER_DISABLED disappears after ~3s)
      await page.waitForTimeout(1000);
      const fastErr = await checkSsoErrorWithRetry();
      if (fastErr) return fastErr;

      // Wait for SSO navigation / redirect and SPA hydration (~32-35s worst-case) without aborting in-flight redirects
      for (let attempt = 0; attempt < 10; attempt++) {
        ensureQueueNotStopped();
        await page.waitForTimeout(1200);
        const allowSingleFallbackGoto = attempt === 7;
        const postStatus = await this.checkAuthStatus(system, {
          role,
          skipNavigation: !allowSingleFallbackGoto,
          maxPollAttempts: 3,
        });
        if (postStatus.isAuthenticated) {
          if (system === "LMS") {
            const detected =
              postStatus.detectedIdentity || (await this.detectActiveLmsIdentity(page));
            if (detected && !matchesExpectedLmsIdentity(detected, username)) {
              return {
                success: false,
                message: `[Auth Role Mismatch] Phiên LMS sau đăng nhập thuộc về "${detected}", không khớp tài khoản yêu cầu "${username}".`,
                detectedIdentity: detected,
              };
            }
            const snap = await this.captureMindxRoleSnapshot(role, detected || username);
            writeRoleStateSnapshot(snap);
          }
          return {
            success: true,
            message: `Đăng nhập ${system} (${role}) thành công!`,
            detectedIdentity: postStatus.detectedIdentity,
          };
        }

        const loopErr = await checkSsoErrorWithRetry();
        if (loopErr) return loopErr;
      }

      await saveAuthFailureScreenshotSafely(page, system);
      const stuckLocation = formatRedactedUrlHostPath(
        typeof page?.url === "function" ? page.url() : "",
        [password]
      );
      return {
        success: false,
        message: redactSecrets(
          `Đã gửi form đăng nhập ${system} nhưng chưa phát hiện phiên thành công (URL: ${stuckLocation}). Vui lòng kiểm tra lại tài khoản.`,
          [password]
        ),
      };
    } catch (err) {
      const errMsg = sanitizeErrorMessage(err, [password]);
      if (/QUEUE_STOPPED/i.test(errMsg)) {
        return {
          success: false,
          message: errMsg,
        };
      }
      await saveAuthFailureScreenshotSafely(page, system);
      const failedLocation = formatRedactedUrlHostPath(
        typeof page?.url === "function" ? page.url() : "",
        [password]
      );
      return {
        success: false,
        message: redactSecrets(
          `Lỗi đăng nhập ${system} (URL: ${failedLocation}): ${errMsg}`,
          [password]
        ),
      };
    }
  }

  /**
   * Guarantees that the session is authenticated before proceeding with actions.
   */
  public async ensureAuthenticated(
    system: "TEACHING" | "LMS",
    options?: AuthOptions
  ): Promise<void> {
    const role: LmsAuthRole = options?.role ?? "TEACHER";
    const status = await this.checkAuthStatus(system, { role });
    if (!status.isAuthenticated) {
      const loginRes = await this.login(system, { role, skipPreAuthCheck: true });
      if (!loginRes.success) {
        throw new Error(
          redactSecrets(`[Auth Error] Không thể xác thực ${system} (${role}): ${loginRes.message}`)
        );
      }
    } else if (system === "LMS") {
      const creds = resolveLmsCredentialsForRole(role);
      const snap = await this.captureMindxRoleSnapshot(
        role,
        status.detectedIdentity || creds.username
      );
      if (snap.cookies.length > 0 || Object.keys(snap.localStorage).length > 0) {
        writeRoleStateSnapshot(snap);
      }
    }
  }

  /**
   * Executes an operation using the Admin LMS account inside the single persistent
   * Playwright BrowserContext (`./playwright-auth`), then unconditionally restores
   * the previous Teacher (`TEACHER`) MindX session in a `finally` block.
   */
  public async withAdminLmsSession<T>(
    fn: (page: Page) => Promise<T>,
    options?: { roleAdapter?: AdminRoleSessionAdapter }
  ): Promise<T> {
    const adapter: AdminRoleSessionAdapter = options?.roleAdapter || {
      getCredentials: (r) => resolveLmsCredentialsForRole(r),
      captureCurrentSnapshot: (expectedRole) =>
        this.captureMindxRoleSnapshot(expectedRole),
      restoreSnapshot: (snapshot) => this.applyMindxRoleSnapshot(snapshot),
      ensureRoleAuthenticated: async (r) => {
        await this.ensureAuthenticated("LMS", { role: r });
        const page = await browserManager.getPage();
        const detectedIdentity = await this.detectActiveLmsIdentity(page);
        return { page, detectedIdentity };
      },
      verifyActiveIdentity: async (expectedUsername) => {
        const page = await browserManager.getPage();
        const detected = await this.detectActiveLmsIdentity(page);
        if (!detected || !matchesExpectedLmsIdentity(detected, expectedUsername)) {
          throw new Error(
            redactSecrets(
              `[Auth Role Mismatch] Phiên LMS hiện tại là "${detected || "<chưa xác định>"}", không khớp tài khoản "${expectedUsername}".`
            )
          );
        }
        return detected;
      },
    };

    const adminCreds = adapter.getCredentials("ADMIN");
    const teacherCreds = adapter.getCredentials("TEACHER");
    const authSecrets = [adminCreds.password, teacherCreds.password];
    if (!adminCreds.username || !adminCreds.password) {
      throw new Error(
        "[Auth Error] Chưa cấu hình tài khoản ADMIN_LMS_USERNAME / ADMIN_LMS_PASSWORD trong .env.local."
      );
    }

    ensureQueueNotStopped();

    let restoreTeacherSnapshot: MindxRoleSessionSnapshot | null = null;
    try {
      const captured = await adapter.captureCurrentSnapshot("TEACHER");
      const capturedIsAdmin =
        Boolean(captured.username) &&
        matchesExpectedLmsIdentity(captured.username, adminCreds.username) &&
        !matchesExpectedLmsIdentity(captured.username, teacherCreds.username);
      if (
        !capturedIsAdmin &&
        (captured.cookies.length > 0 || Object.keys(captured.localStorage).length > 0)
      ) {
        restoreTeacherSnapshot = {
          ...captured,
          role: "TEACHER",
          username: captured.username || teacherCreds.username,
        };
        if (!options?.roleAdapter) {
          writeRoleStateSnapshot(restoreTeacherSnapshot);
        }
      } else if (!options?.roleAdapter) {
        const fileState = readRoleStateFile();
        if (fileState.TEACHER) {
          restoreTeacherSnapshot = fileState.TEACHER;
        }
      }
    } catch {
      if (!options?.roleAdapter) {
        const fileState = readRoleStateFile();
        if (fileState.TEACHER) {
          restoreTeacherSnapshot = fileState.TEACHER;
        }
      }
    }

    let fnResult!: T;
    let hasFnResult = false;
    let primaryError: unknown = null;

    try {
      ensureQueueNotStopped();
      const { page, detectedIdentity } = await adapter.ensureRoleAuthenticated("ADMIN");
      const verifiedIdentity = await adapter.verifyActiveIdentity(adminCreds.username);
      const effectiveIdentity = String(verifiedIdentity || detectedIdentity || "").trim();

      if (
        !effectiveIdentity ||
        !matchesExpectedLmsIdentity(effectiveIdentity, adminCreds.username) ||
        (detectedIdentity &&
          !matchesExpectedLmsIdentity(detectedIdentity, adminCreds.username))
      ) {
        invalidateRoleStateSnapshot("ADMIN");
        if (!options?.roleAdapter) {
          await this.clearMindxAuthState().catch(() => {});
        }
        throw new Error(
          redactSecrets(
            `[Auth Role Mismatch] Tài khoản LMS đang hoạt động ("${detectedIdentity || effectiveIdentity || "<chưa xác định>"}") không khớp Admin ("${adminCreds.username}").`,
            authSecrets
          )
        );
      }

      ensureQueueNotStopped();
      fnResult = await fn(page as Page);
      hasFnResult = true;
    } catch (err) {
      primaryError = err;
    }

    // Unconditionally restore Teacher MindX cookies & storage and verify identity
    let restoreFailure: Error | null = null;
    if (restoreTeacherSnapshot) {
      const expectedTeacher = String(
        restoreTeacherSnapshot.username || teacherCreds.username || ""
      ).trim();
      try {
        await adapter.restoreSnapshot(restoreTeacherSnapshot);
        const restoredIdentity = String(
          (await adapter.verifyActiveIdentity(expectedTeacher)) || ""
        ).trim();
        if (
          !restoredIdentity ||
          (expectedTeacher
            ? !matchesExpectedLmsIdentity(restoredIdentity, expectedTeacher)
            : matchesExpectedLmsIdentity(restoredIdentity, adminCreds.username))
        ) {
          throw new Error(
            `Danh tính LMS sau khôi phục là "${restoredIdentity || "<chưa xác định>"}", không khớp phiên Giáo viên ("${expectedTeacher || "non-admin"}").`
          );
        }
      } catch (restoreErr) {
        const restoreErrMsg = String((restoreErr as any)?.message || restoreErr || "");
        const canFallbackLogin =
          !options?.roleAdapter &&
          !restoreErrMsg.includes("QUEUE_STOPPED") &&
          Boolean(teacherCreds.username && teacherCreds.password);

        let recoveredByRelogin = false;
        let activeFailureErr: unknown = restoreErr;

        if (canFallbackLogin) {
          try {
            ensureQueueNotStopped();
            invalidateRoleStateSnapshot("ADMIN");
            invalidateRoleStateSnapshot("TEACHER");
            await this.clearMindxAuthState().catch(() => {});
            const reloginRes = await this.login("LMS", { role: "TEACHER", skipPreAuthCheck: true });
            if (!reloginRes.success) {
              throw new Error(reloginRes.message);
            }
            const targetTeacher = expectedTeacher || teacherCreds.username;
            const reloginIdentity = String(
              (await adapter.verifyActiveIdentity(targetTeacher)) || ""
            ).trim();
            if (
              !reloginIdentity ||
              !matchesExpectedLmsIdentity(reloginIdentity, targetTeacher)
            ) {
              throw new Error(
                `Danh tính LMS sau đăng nhập lại là "${reloginIdentity || "<chưa xác định>"}", không khớp phiên Giáo viên ("${targetTeacher}").`
              );
            }
            recoveredByRelogin = true;
          } catch (reloginErr) {
            activeFailureErr = reloginErr;
          }
        }

        if (!recoveredByRelogin) {
          invalidateRoleStateSnapshot("ADMIN");
          if (!options?.roleAdapter) {
            await this.clearMindxAuthState().catch(() => {});
          }
          const safeRestoreMsg = sanitizeErrorMessage(activeFailureErr, authSecrets);
          restoreFailure = new Error(
            `[Auth Restore Error] Khôi phục phiên LMS Giáo viên thất bại: ${safeRestoreMsg}`
          );
          console.error("[AuthService.withAdminLmsSession]", restoreFailure.message);
        }
      }
    } else if (!options?.roleAdapter) {
      // Never leave Admin MindX credentials dangling as default if no Teacher snapshot existed
      invalidateRoleStateSnapshot("ADMIN");
      await this.clearMindxAuthState().catch(() => {});
      if (teacherCreds.username && teacherCreds.password) {
        try {
          ensureQueueNotStopped();
          const reloginRes = await this.login("LMS", { role: "TEACHER", skipPreAuthCheck: true });
          if (!reloginRes.success) {
            throw new Error(reloginRes.message);
          }
          const reloginIdentity = String(
            (await adapter.verifyActiveIdentity(teacherCreds.username)) || ""
          ).trim();
          if (
            !reloginIdentity ||
            !matchesExpectedLmsIdentity(reloginIdentity, teacherCreds.username)
          ) {
            throw new Error(
              `Danh tính LMS sau đăng nhập lại là "${reloginIdentity || "<chưa xác định>"}", không khớp phiên Giáo viên ("${teacherCreds.username}").`
            );
          }
        } catch (reloginErr) {
          await this.clearMindxAuthState().catch(() => {});
          const safeRestoreMsg = sanitizeErrorMessage(reloginErr, authSecrets);
          restoreFailure = new Error(
            `[Auth Restore Error] Khôi phục phiên LMS Giáo viên thất bại: ${safeRestoreMsg}`
          );
          console.error("[AuthService.withAdminLmsSession]", restoreFailure.message);
        }
      }
    }

    if (primaryError !== null) {
      const safePrimary = sanitizeErrorMessage(primaryError, authSecrets);
      if (restoreFailure) {
        throw new Error(`${safePrimary} | ${restoreFailure.message}`);
      }
      if (primaryError instanceof Error) {
        primaryError.message = safePrimary;
        if (primaryError.stack) {
          primaryError.stack = redactSecrets(primaryError.stack, authSecrets);
        }
        throw primaryError;
      }
      throw new Error(safePrimary);
    }

    if (restoreFailure) {
      throw restoreFailure;
    }

    if (!hasFnResult) {
      throw new Error("[Auth Error] Không thu được kết quả phiên Admin LMS.");
    }

    return fnResult;
  }
}

export const authService = new AuthService();
