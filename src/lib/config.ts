import fs from "node:fs";
import path from "node:path";
import dotenv from "dotenv";

const envLocalPath = path.resolve(process.cwd(), ".env.local");
const envBasePath = path.resolve(process.cwd(), ".env");

function readEnvFileMap(filePath: string): Record<string, string> {
  try {
    if (fs.existsSync(filePath)) {
      return dotenv.parse(fs.readFileSync(filePath, "utf8"));
    }
  } catch {
    // ignore transient env read errors
  }
  return {};
}

const startupEnvLocalMap = readEnvFileMap(envLocalPath);
const startupEnvBaseMap = readEnvFileMap(envBasePath);

const HOT_RELOAD_ADMIN_ENV_KEYS = [
  "ADMIN_LMS_USERNAME",
  "ADMIN_LMS_PASSWORD",
  "ADMIN_TEACHING_USERNAME",
  "ADMIN_TEACHING_PASSWORD",
  "ADMIN_CENTER_CODE",
  "ADMIN_LMS_CENTRE_IDS",
] as const;

const HOT_RELOAD_RUNTIME_FLAG_KEYS = [
  "MINDX_LMS_API_READ",
  "MINDX_LMS_API_WRITE",
] as const;

const HOT_RELOAD_SMTP_EMAIL_ENV_KEYS = [
  "SMTP_HOST",
  "SMTP_PORT",
  "SMTP_USERNAME",
  "SMTP_PASSWORD",
  "SMTP_FROM",
  "SMTP_USE_TLS",
  "ADMIN_EMAIL_TRIAL_TO",
  "ADMIN_EMAIL_MANAGER_ALLOWLIST",
] as const;

const ALL_HOT_RELOAD_ENV_KEYS = [
  ...HOT_RELOAD_ADMIN_ENV_KEYS,
  ...HOT_RELOAD_RUNTIME_FLAG_KEYS,
  ...HOT_RELOAD_SMTP_EMAIL_ENV_KEYS,
] as const;

function detectPreseededAdminTestEnv(): boolean {
  if (
    process.env.MINDX_ROLE_STATE_DIR !== undefined ||
    process.env.MINDX_CONFIG_DIR !== undefined ||
    process.env.MINDX_DB_PATH !== undefined ||
    process.env.MINDX_DATA_DIR !== undefined ||
    process.env.MINDX_RUNNING_CLASSES_PATH !== undefined ||
    process.env.MINDX_LMS_CLASS_IDS_PATH !== undefined ||
    process.env.MINDX_LMS_TOKEN_DIR !== undefined ||
    process.env.NODE_ENV === "test"
  ) {
    return true;
  }
  // Note: Next.js (@next/env) injects .env.local/.env into process.env BEFORE this module loads.
  // Treat process.env keys as test-preseeded if they don't exist in .env.local/.env or have an explicit non-matching override.
  for (const key of ALL_HOT_RELOAD_ENV_KEYS) {
    const currentVal = process.env[key];
    if (currentVal === undefined) continue;
    const inLocal = Object.prototype.hasOwnProperty.call(startupEnvLocalMap, key);
    const inBase = Object.prototype.hasOwnProperty.call(startupEnvBaseMap, key);
    if (!inLocal && !inBase) {
      return true;
    }
    const expectedFromFiles = inLocal ? startupEnvLocalMap[key] : startupEnvBaseMap[key];
    if (!String(expectedFromFiles || "").includes("$") && expectedFromFiles !== currentVal) {
      return true;
    }
  }
  return false;
}

const hasPreseededAdminTestEnv = detectPreseededAdminTestEnv();

// Load .env.local / .env if available (especially when running via scripts / tsx)
dotenv.config({ path: envLocalPath });
dotenv.config({ path: envBasePath });

let lastEnvLocalMtimeMs: number | null = null;
let lastEnvBaseMtimeMs: number | null = null;
let didHotReloadEnvLocal = false;
try {
  if (fs.existsSync(envLocalPath)) {
    lastEnvLocalMtimeMs = fs.statSync(envLocalPath).mtimeMs;
  }
} catch {
  lastEnvLocalMtimeMs = null;
}
try {
  if (fs.existsSync(envBasePath)) {
    lastEnvBaseMtimeMs = fs.statSync(envBasePath).mtimeMs;
  }
} catch {
  lastEnvBaseMtimeMs = null;
}

export const DEFAULT_ADMIN_LMS_CENTRE_IDS_BY_CENTER: Record<string, string[]> = {
  "205ALHP": ["644346f794300678908f79bc"],
};

export function isCentreFilterExplicitlyDisabled(raw: string | undefined): boolean {
  if (raw === undefined) return false;
  return /^(?:NONE|-)$/i.test(String(raw).trim());
}

export function parseCentreIdsList(
  raw: string | undefined,
  centerCode: string
): string[] {
  const normalizedCenter = String(centerCode || "205ALHP")
    .trim()
    .toUpperCase();
  if (raw !== undefined) {
    const trimmed = String(raw).trim();
    if (/^(?:NONE|-)$/i.test(trimmed)) {
      return [];
    }
    if (trimmed.length > 0) {
      const tokens = Array.from(
        new Set(
          trimmed
            .split(/[\s,;]+/)
            .map((id) => id.trim())
            .filter(Boolean)
        )
      );
      if (tokens.length > 0) {
        return tokens;
      }
    }
  }
  return [...(DEFAULT_ADMIN_LMS_CENTRE_IDS_BY_CENTER[normalizedCenter] || [])];
}

export interface AppConfig {
  teachingUrl: string;
  teachingUsername: string;
  teachingPassword: string;
  lmsUrl: string;
  lmsUsername: string;
  lmsPassword: string;
  adminLmsUsername: string;
  adminLmsPassword: string;
  adminTeachingUsername: string;
  adminTeachingPassword: string;
  adminCenterCode: string;
  adminLmsCentreIds: string[];
  geminiApiKey: string;
  geminiModel: string;
  headlessMode: boolean;
  allowedLocalDirs: string[];
}

const initialAdminCenterCode = (process.env.ADMIN_CENTER_CODE || "205ALHP")
  .trim()
  .toUpperCase();

export const config: AppConfig = {
  teachingUrl: process.env.TEACHING_URL || "https://teaching.mindx.edu.vn",
  teachingUsername:
    process.env.TEACHING_USERNAME || process.env.MINDX_USERNAME || "",
  teachingPassword:
    process.env.TEACHING_PASSWORD || process.env.MINDX_PASSWORD || "",

  lmsUrl: process.env.LMS_URL || "https://lms.mindx.edu.vn",
  lmsUsername:
    process.env.LMS_USERNAME || process.env.MINDX_USERNAME || "",
  lmsPassword:
    process.env.LMS_PASSWORD || process.env.MINDX_PASSWORD || "",

  adminLmsUsername: process.env.ADMIN_LMS_USERNAME || "",
  adminLmsPassword: process.env.ADMIN_LMS_PASSWORD || "",
  adminTeachingUsername:
    process.env.ADMIN_TEACHING_USERNAME ||
    process.env.TEACHING_USERNAME ||
    process.env.MINDX_USERNAME ||
    "",
  adminTeachingPassword:
    process.env.ADMIN_TEACHING_PASSWORD ||
    process.env.TEACHING_PASSWORD ||
    process.env.MINDX_PASSWORD ||
    "",
  adminCenterCode: initialAdminCenterCode,
  adminLmsCentreIds: parseCentreIdsList(
    process.env.ADMIN_LMS_CENTRE_IDS,
    initialAdminCenterCode
  ),

  geminiApiKey: process.env.GEMINI_API_KEY || "",
  geminiModel: process.env.GEMINI_MODEL || "gemini-3.5-flash-lite",
  headlessMode: process.env.HEADLESS_MODE === "true",
  allowedLocalDirs: (process.env.ALLOWED_LOCAL_DIRS || "")
    .split(/[;,]/)
    .map((dir) => dir.trim())
    .filter(Boolean),
};

function hotReloadEnvIfNeeded(): void {
  if (hasPreseededAdminTestEnv) return;
  try {
    const currentLocalMtimeMs = fs.existsSync(envLocalPath)
      ? fs.statSync(envLocalPath).mtimeMs
      : null;
    const currentBaseMtimeMs = fs.existsSync(envBasePath)
      ? fs.statSync(envBasePath).mtimeMs
      : null;

    if (
      lastEnvLocalMtimeMs !== currentLocalMtimeMs ||
      lastEnvBaseMtimeMs !== currentBaseMtimeMs
    ) {
      const parsedLocal = currentLocalMtimeMs !== null ? readEnvFileMap(envLocalPath) : {};
      const parsedBase = currentBaseMtimeMs !== null ? readEnvFileMap(envBasePath) : {};
      for (const key of ALL_HOT_RELOAD_ENV_KEYS) {
        if (Object.prototype.hasOwnProperty.call(parsedLocal, key)) {
          process.env[key] = parsedLocal[key];
        } else if (Object.prototype.hasOwnProperty.call(parsedBase, key)) {
          process.env[key] = parsedBase[key];
        } else {
          delete process.env[key];
        }
      }
      lastEnvLocalMtimeMs = currentLocalMtimeMs;
      lastEnvBaseMtimeMs = currentBaseMtimeMs;
      didHotReloadEnvLocal = true;
    }
  } catch {
    // ignore transient .env.local / .env read errors
  }
}

/**
 * Returns the live value of `MINDX_LMS_API_READ` (supporting hot-reload from `.env.local`).
 */
export function getDynamicLmsApiReadEnvValue(): string | undefined {
  hotReloadEnvIfNeeded();
  return process.env.MINDX_LMS_API_READ;
}

/**
 * Returns the live value of `MINDX_LMS_API_WRITE` (supporting hot-reload from `.env.local`).
 */
export function getDynamicLmsApiWriteEnvValue(): string | undefined {
  hotReloadEnvIfNeeded();
  return process.env.MINDX_LMS_API_WRITE;
}

export function getDynamicAdminConfig() {
  hotReloadEnvIfNeeded();

  const useStartupFallback = !didHotReloadEnvLocal;
  const adminLmsUsername = (
    process.env.ADMIN_LMS_USERNAME ?? (useStartupFallback ? config.adminLmsUsername : "")
  ).trim();
  const adminLmsPassword =
    process.env.ADMIN_LMS_PASSWORD ?? (useStartupFallback ? config.adminLmsPassword : "");
  const adminTeachingUsername = (
    process.env.ADMIN_TEACHING_USERNAME ||
    process.env.TEACHING_USERNAME ||
    process.env.MINDX_USERNAME ||
    (useStartupFallback ? config.adminTeachingUsername : "") ||
    config.teachingUsername ||
    ""
  ).trim();
  const adminTeachingPassword =
    process.env.ADMIN_TEACHING_PASSWORD ||
    process.env.TEACHING_PASSWORD ||
    process.env.MINDX_PASSWORD ||
    (useStartupFallback ? config.adminTeachingPassword : "") ||
    config.teachingPassword ||
    "";
  const adminCenterCode = (
    process.env.ADMIN_CENTER_CODE ||
    (useStartupFallback ? config.adminCenterCode : "") ||
    "205ALHP"
  )
    .trim()
    .toUpperCase();
  const rawCentreIds = process.env.ADMIN_LMS_CENTRE_IDS;
  const adminLmsCentreFilterDisabled = isCentreFilterExplicitlyDisabled(rawCentreIds);
  const adminLmsCentreIds = parseCentreIdsList(rawCentreIds, adminCenterCode);

  return {
    adminLmsUsername,
    adminLmsPassword,
    adminTeachingUsername,
    adminTeachingPassword,
    adminCenterCode,
    adminLmsCentreIds,
    adminLmsCentreFilterDisabled,
  };
}

export type SmtpTlsMode = "tls" | "starttls" | "disabled";

export interface DynamicSmtpAndEmailConfig {
  host: string;
  port: number;
  username: string;
  password: string;
  /** Raw unstripped SMTP_PASSWORD (for internal secret redaction only; NEVER serialize or expose). */
  rawPassword: string;
  passwordWasGmailAppPasswordNormalized: boolean;
  from: string;
  fromAddress: string;
  tlsMode: SmtpTlsMode;
  secure: boolean;
  requireTLS: boolean;
  ignoreTLS: boolean;
  isConfigured: boolean;
  configIssues: string[];
  /** Validated single trial recipient email, or "" by default (ZERO hardcoded personal emails). */
  trialRecipient: string;
  trialRecipientMasked: string;
  hasTrialRecipient: boolean;
  trialRecipientIssue: string | null;
  /** Deduplicated validated lowercase manager emails, or [] by default (ZERO hardcoded personal emails). */
  managerAllowlist: string[];
  managerAllowlistMasked: string[];
  managerAllowlistCount: number;
  invalidManagerAllowlistCount: number;
}

export const GMAIL_APP_PASSWORD_4X4_REGEX =
  /^[A-Za-z0-9]{4}(?:\s+[A-Za-z0-9]{4}){3}$/;

const STRICT_EMAIL_REGEX =
  /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;

const SMTP_HOSTNAME_REGEX =
  /^(?:\[[0-9a-fA-F:]+\]|[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*)$/;

const PLACEHOLDER_EMAIL_EXACT = new Set([
  "your_email@gmail.com",
  "youremail@gmail.com",
  "your.email@gmail.com",
  "your_smtp_email@gmail.com",
  "your_email@mindx.edu.vn",
  "your_teaching_email@mindx.edu.vn",
  "your_lms_email@mindx.edu.vn",
  "example@gmail.com",
  "example@example.com",
  "email@example.com",
  "user@example.com",
  "your_email@example.com",
  "changeme@gmail.com",
  "placeholder@gmail.com",
]);

const PLACEHOLDER_EMAIL_LOCAL_RE =
  /^(?:example|your[_.-]?(?:email|smtp|gmail|account|admin|teaching|lms|mail)|placeholder|changeme|change[_.-]?me|replace[_.-]?me|xxxx+)$/i;

const PLACEHOLDER_EMAIL_DOMAINS = new Set([
  "yourdomain.com",
  "your-domain.com",
  "yourcompany.com",
  "placeholder.local",
  "xxx.com",
]);

const PLACEHOLDER_SMTP_PASSWORD_EXACT = new Set([
  "your_smtp_password",
  "your_password",
  "your_app_password",
  "your_gmail_app_password",
  "your_teaching_password",
  "your_lms_password",
  "smtp_password",
  "app_password",
  "password",
  "changeme",
  "change_me",
  "replace_me",
  "placeholder",
  "example_password",
  "your_secret",
]);

const PLACEHOLDER_SMTP_HOST_RE =
  /^(?:your[_.-]?smtp[_.-]?host|smtp[_.-]?host|placeholder|changeme|<[^>]+>)$/i;

const PLACEHOLDER_SMTP_USERNAME_RE =
  /^(?:your[_.-]?(?:smtp[_.-]?)?(?:user(?:name)?|email|account|admin)|placeholder|changeme|<[^>]+>)$/i;

export function isValidEmailAddress(raw: string): boolean {
  const clean = String(raw || "").trim();
  if (!clean || clean.length > 254 || /[\r\n\s]/.test(clean)) return false;
  if (clean.includes("..")) return false;
  return STRICT_EMAIL_REGEX.test(clean);
}

export function isPlaceholderEmailAddress(raw: string): boolean {
  const clean = String(raw || "").trim().toLowerCase();
  if (!clean) return false;
  if (PLACEHOLDER_EMAIL_EXACT.has(clean)) return true;
  const atIdx = clean.lastIndexOf("@");
  if (atIdx <= 0) return false;
  const local = clean.slice(0, atIdx);
  const domain = clean.slice(atIdx + 1);
  if (PLACEHOLDER_EMAIL_LOCAL_RE.test(local)) return true;
  if (PLACEHOLDER_EMAIL_DOMAINS.has(domain)) return true;
  return false;
}

export function isPlaceholderSmtpPassword(raw: string): boolean {
  const trimmed = String(raw || "").trim();
  if (!trimmed) return false;
  const lower = trimmed.toLowerCase();
  if (PLACEHOLDER_SMTP_PASSWORD_EXACT.has(lower)) return true;
  if (/^your[_-]?.*(?:pass(?:word)?|pwd|secret|key|token)$/i.test(lower)) return true;
  if (/^x{4}(?:\s+x{4}){3}$/i.test(trimmed)) return true;
  if (/^[x*]{8,}$/i.test(trimmed.replace(/\s+/g, ""))) return true;
  if (/^<[^>]+>$/.test(trimmed)) return true;
  return false;
}

/**
 * Normalizes `SMTP_PASSWORD`: strips internal spaces ONLY when matching the exact
 * Gmail App Password 4x4 format (`/^[A-Za-z0-9]{4}(?:\s+[A-Za-z0-9]{4}){3}$/`).
 * Ordinary passwords (including spaces) are preserved verbatim.
 */
export function normalizeSmtpPassword(rawPassword: string): {
  password: string;
  wasGmailAppPasswordNormalized: boolean;
} {
  if (GMAIL_APP_PASSWORD_4X4_REGEX.test(rawPassword)) {
    return {
      password: rawPassword.replace(/\s+/g, ""),
      wasGmailAppPasswordNormalized: true,
    };
  }
  return {
    password: rawPassword,
    wasGmailAppPasswordNormalized: false,
  };
}

function parseSmtpFromValue(rawFrom: string): {
  valid: boolean;
  from: string;
  fromAddress: string;
  isPlaceholder: boolean;
} {
  const clean = String(rawFrom || "").trim();
  if (!clean || /[\r\n]/.test(clean)) {
    return { valid: false, from: "", fromAddress: "", isPlaceholder: false };
  }

  const angleMatch = clean.match(/^([^<>]+)<([^<>]+)>$/);
  if (angleMatch) {
    const displayName = angleMatch[1].trim();
    const addr = angleMatch[2].trim().toLowerCase();
    if (!isValidEmailAddress(addr)) {
      return { valid: false, from: "", fromAddress: "", isPlaceholder: false };
    }
    if (isPlaceholderEmailAddress(addr)) {
      return { valid: false, from: "", fromAddress: "", isPlaceholder: true };
    }
    return {
      valid: true,
      from: displayName ? `${displayName} <${addr}>` : addr,
      fromAddress: addr,
      isPlaceholder: false,
    };
  }

  const addr = clean.toLowerCase();
  if (!isValidEmailAddress(addr)) {
    return { valid: false, from: "", fromAddress: "", isPlaceholder: false };
  }
  if (isPlaceholderEmailAddress(addr)) {
    return { valid: false, from: "", fromAddress: "", isPlaceholder: true };
  }
  return {
    valid: true,
    from: addr,
    fromAddress: addr,
    isPlaceholder: false,
  };
}

export function maskEmailAddress(email: string): string {
  const clean = String(email || "").trim().toLowerCase();
  if (!clean) return "";
  const atIdx = clean.indexOf("@");
  if (atIdx <= 0) return "***";
  const local = clean.slice(0, atIdx);
  const domain = clean.slice(atIdx);
  const prefix = local.length >= 2 ? local.slice(0, 2) : local.slice(0, 1);
  return `${prefix}***${domain}`;
}

export function maskSmtpHost(host: string): string {
  const clean = String(host || "").trim();
  if (!clean) return "";
  const parts = clean.split(".");
  if (parts.length >= 2) {
    const first = parts[0];
    const last = parts[parts.length - 1];
    const prefix = first.length > 2 ? first.slice(0, 2) : first.slice(0, 1);
    return `${prefix}***${parts.length > 2 ? ".***" : ""}.${last}`;
  }
  return clean.length > 3 ? `${clean.slice(0, 2)}***${clean.slice(-1)}` : "***";
}

/**
 * Returns live SMTP and Admin Email allowlist configuration (hot-reloading `.env.local` / `.env`).
 * - Rejects placeholder emails/passwords/hosts.
 * - Strips spaces from `SMTP_PASSWORD` ONLY for exact Gmail App Password 4x4 format.
 * - Distinguishes explicit TLS (`secure: true`) vs mandatory STARTTLS (`secure: false, requireTLS: true`) vs disabled.
 * - Defaults `trialRecipient` to `""` and `managerAllowlist` to `[]` with zero hardcoded personal emails.
 */
export function getDynamicSmtpAndEmailConfig(): DynamicSmtpAndEmailConfig {
  hotReloadEnvIfNeeded();

  const configIssues: string[] = [];

  // 1. SMTP_HOST
  const rawHost = String(process.env.SMTP_HOST ?? "").trim();
  let host = "";
  let hostValid = false;
  if (!rawHost) {
    configIssues.push("Chưa cấu hình SMTP_HOST.");
  } else if (
    /[\r\n\s]/.test(rawHost) ||
    PLACEHOLDER_SMTP_HOST_RE.test(rawHost) ||
    !SMTP_HOSTNAME_REGEX.test(rawHost)
  ) {
    configIssues.push("SMTP_HOST không hợp lệ hoặc đang là giá trị mẫu.");
  } else {
    host = rawHost;
    hostValid = true;
  }

  // 2. SMTP_PORT (default 587)
  const rawPort = String(process.env.SMTP_PORT ?? "").trim();
  let port = 587;
  let portValid = true;
  if (rawPort !== "") {
    if (/^\d+$/.test(rawPort)) {
      const parsedPort = Number(rawPort);
      if (Number.isSafeInteger(parsedPort) && parsedPort >= 1 && parsedPort <= 65535) {
        port = parsedPort;
      } else {
        portValid = false;
        configIssues.push("SMTP_PORT phải nằm trong khoảng 1–65535.");
      }
    } else {
      portValid = false;
      configIssues.push("SMTP_PORT không phải số nguyên hợp lệ.");
    }
  }

  // 3. SMTP_USE_TLS (default starttls for port 587 / tls for port 465)
  const rawTls = String(process.env.SMTP_USE_TLS ?? "").trim().toLowerCase();
  let tlsMode: SmtpTlsMode = port === 465 ? "tls" : "starttls";
  let secure = port === 465;
  let requireTLS = port !== 465;
  let ignoreTLS = false;
  let tlsValid = true;

  if (rawTls === "" || rawTls === "true" || rawTls === "1" || rawTls === "yes" || rawTls === "on") {
    if (port === 465) {
      tlsMode = "tls";
      secure = true;
      requireTLS = false;
      ignoreTLS = false;
    } else {
      tlsMode = "starttls";
      secure = false;
      requireTLS = true;
      ignoreTLS = false;
    }
  } else if (rawTls === "tls" || rawTls === "smtps" || rawTls === "ssl") {
    tlsMode = "tls";
    secure = true;
    requireTLS = false;
    ignoreTLS = false;
  } else if (rawTls === "starttls") {
    tlsMode = "starttls";
    secure = false;
    requireTLS = true;
    ignoreTLS = false;
  } else if (
    rawTls === "false" ||
    rawTls === "0" ||
    rawTls === "no" ||
    rawTls === "off" ||
    rawTls === "none" ||
    rawTls === "disabled"
  ) {
    tlsMode = "disabled";
    secure = false;
    requireTLS = false;
    ignoreTLS = true;
  } else {
    tlsValid = false;
    configIssues.push("SMTP_USE_TLS không hợp lệ (chỉ hỗ trợ starttls, tls, true hoặc false).");
  }

  // 4. SMTP_USERNAME
  const rawUsername = String(process.env.SMTP_USERNAME ?? "").trim();
  let username = "";
  let usernameValid = false;
  if (!rawUsername) {
    configIssues.push("Chưa cấu hình SMTP_USERNAME.");
  } else if (/[\r\n]/.test(rawUsername)) {
    configIssues.push("SMTP_USERNAME chứa ký tự xuống dòng không hợp lệ.");
  } else if (rawUsername.includes("@")) {
    if (!isValidEmailAddress(rawUsername) || isPlaceholderEmailAddress(rawUsername)) {
      configIssues.push("SMTP_USERNAME không phải email hợp lệ hoặc đang là giá trị mẫu.");
    } else {
      username = rawUsername;
      usernameValid = true;
    }
  } else if (PLACEHOLDER_SMTP_USERNAME_RE.test(rawUsername)) {
    configIssues.push("SMTP_USERNAME đang là giá trị mẫu.");
  } else {
    username = rawUsername;
    usernameValid = true;
  }

  // 5. SMTP_PASSWORD (preserve ordinary passwords verbatim; strip spaces ONLY for exact 4x4 Gmail App Password)
  const rawPassword =
    typeof process.env.SMTP_PASSWORD === "string" ? process.env.SMTP_PASSWORD : "";
  let password = "";
  let passwordWasGmailAppPasswordNormalized = false;
  let passwordValid = false;
  if (!rawPassword.trim()) {
    configIssues.push("Chưa cấu hình SMTP_PASSWORD.");
  } else if (/[\r\n]/.test(rawPassword)) {
    configIssues.push("SMTP_PASSWORD chứa ký tự xuống dòng không hợp lệ.");
  } else if (isPlaceholderSmtpPassword(rawPassword)) {
    configIssues.push("SMTP_PASSWORD đang chứa giá trị mẫu (placeholder).");
  } else {
    const normalized = normalizeSmtpPassword(rawPassword);
    password = normalized.password;
    passwordWasGmailAppPasswordNormalized = normalized.wasGmailAppPasswordNormalized;
    passwordValid = password.length > 0;
  }

  // 6. SMTP_FROM (fallback to valid email SMTP_USERNAME when omitted)
  const rawFrom = String(process.env.SMTP_FROM ?? "").trim();
  let from = "";
  let fromAddress = "";
  let fromValid = false;
  if (rawFrom) {
    const parsedFrom = parseSmtpFromValue(rawFrom);
    if (parsedFrom.valid) {
      from = parsedFrom.from;
      fromAddress = parsedFrom.fromAddress;
      fromValid = true;
    } else if (parsedFrom.isPlaceholder) {
      configIssues.push("SMTP_FROM đang chứa địa chỉ email mẫu.");
    } else {
      configIssues.push("SMTP_FROM không phải địa chỉ email hợp lệ.");
    }
  } else if (usernameValid && isValidEmailAddress(username) && !isPlaceholderEmailAddress(username)) {
    from = username.toLowerCase();
    fromAddress = username.toLowerCase();
    fromValid = true;
  } else {
    configIssues.push("Chưa cấu hình SMTP_FROM hợp lệ.");
  }

  // 7. ADMIN_EMAIL_TRIAL_TO (default "" — ZERO hardcoded personal emails)
  const rawTrial = String(process.env.ADMIN_EMAIL_TRIAL_TO ?? "").trim();
  let trialRecipient = "";
  let trialRecipientIssue: string | null = null;
  if (rawTrial) {
    if (isValidEmailAddress(rawTrial) && !isPlaceholderEmailAddress(rawTrial)) {
      trialRecipient = rawTrial.toLowerCase();
    } else {
      trialRecipientIssue =
        "ADMIN_EMAIL_TRIAL_TO không phải 1 địa chỉ email hợp lệ hoặc đang là giá trị mẫu.";
    }
  }

  // 8. ADMIN_EMAIL_MANAGER_ALLOWLIST (default [] — ZERO hardcoded personal emails)
  const rawAllowlist = String(process.env.ADMIN_EMAIL_MANAGER_ALLOWLIST ?? "").trim();
  const managerAllowlist: string[] = [];
  const seenManagers = new Set<string>();
  let invalidManagerAllowlistCount = 0;
  if (rawAllowlist) {
    const tokens = rawAllowlist
      .split(/[,;\r\n\s]+/)
      .map((item) => item.trim())
      .filter(Boolean);
    for (const token of tokens) {
      if (isValidEmailAddress(token) && !isPlaceholderEmailAddress(token)) {
        const lower = token.toLowerCase();
        if (!seenManagers.has(lower)) {
          seenManagers.add(lower);
          managerAllowlist.push(lower);
        }
      } else {
        invalidManagerAllowlistCount += 1;
      }
    }
  }

  const isConfigured = Boolean(
    hostValid &&
      portValid &&
      tlsValid &&
      usernameValid &&
      passwordValid &&
      fromValid &&
      host &&
      username &&
      password &&
      fromAddress
  );

  return {
    host,
    port,
    username,
    password,
    rawPassword,
    passwordWasGmailAppPasswordNormalized,
    from,
    fromAddress,
    tlsMode,
    secure,
    requireTLS,
    ignoreTLS,
    isConfigured,
    configIssues,
    trialRecipient,
    trialRecipientMasked: maskEmailAddress(trialRecipient),
    hasTrialRecipient: Boolean(trialRecipient),
    trialRecipientIssue,
    managerAllowlist,
    managerAllowlistMasked: managerAllowlist.map((email) => maskEmailAddress(email)),
    managerAllowlistCount: managerAllowlist.length,
    invalidManagerAllowlistCount,
  };
}

function maskUsername(u: string): string {
  if (!u) return "";
  if (u.includes("@")) {
    return u.replace(/^(.{2})(.*)(@.*)$/, "$1***$3");
  }
  return u.length > 3 ? `${u.slice(0, 2)}***${u.slice(-1)}` : "***";
}

/**
 * Returns safe environment settings for client display (never leaks passwords, API keys, or raw allowlists)
 */
export function getSafePublicConfig() {
  const adminCfg = getDynamicAdminConfig();
  const smtpCfg = getDynamicSmtpAndEmailConfig();
  const rawApiRead = getDynamicLmsApiReadEnvValue();
  const lmsApiReadFlag =
    rawApiRead === undefined || rawApiRead.trim() === ""
      ? true
      : !/^(?:false|0|off|no)$/i.test(rawApiRead.trim());
  return {
    teachingUrl: config.teachingUrl,
    teachingUsernameMasked: maskUsername(config.teachingUsername),
    lmsUrl: config.lmsUrl,
    lmsUsernameMasked: maskUsername(config.lmsUsername),
    adminCenterCode: adminCfg.adminCenterCode,
    adminLmsUsernameMasked: maskUsername(adminCfg.adminLmsUsername),
    adminTeachingUsernameMasked: maskUsername(adminCfg.adminTeachingUsername),
    hasTeachingAuth: Boolean(config.teachingUsername && config.teachingPassword),
    hasLmsAuth: Boolean(config.lmsUsername && config.lmsPassword),
    hasAdminLmsAuth: Boolean(
      adminCfg.adminLmsUsername && adminCfg.adminLmsPassword
    ),
    hasAdminTeachingAuth: Boolean(
      adminCfg.adminTeachingUsername && adminCfg.adminTeachingPassword
    ),
    hasGeminiKey: Boolean(config.geminiApiKey),
    geminiModel: config.geminiModel,
    headlessMode: config.headlessMode,
    lmsApiReadFlag,
    hasSmtpConfig: smtpCfg.isConfigured,
    smtpHostMasked: maskSmtpHost(smtpCfg.host),
    hasTrialEmail: smtpCfg.hasTrialRecipient,
    managerAllowlistCount: smtpCfg.managerAllowlistCount,
  };
}
