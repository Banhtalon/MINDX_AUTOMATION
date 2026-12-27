import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getDynamicAdminConfig } from "../config";
import { adminCenterRepo } from "../db/sqlite";
import { taskQueue } from "../queue/task-queue";
import { assertPathAllowed } from "../security/path-allowlist";
import { redactSecrets, sanitizeErrorMessage } from "../security/secret-redactor";
import type {
  AdminAutoSyncActiveLockDto,
  AdminAutoSyncConfigDto,
  AdminAutoSyncRunDto,
  AdminAutoSyncStatusDto,
} from "./admin-types";

export const ADMIN_AUTO_SYNC_TIMEZONE = "Asia/Ho_Chi_Minh";
export const ADMIN_AUTO_SYNC_DEFAULT_TIMES = ["08:00", "20:30"] as const;
export const ADMIN_AUTO_SYNC_MAX_SLOTS = 6;
export const ADMIN_AUTO_SYNC_TICK_INTERVAL_MS = 30_000;

const VN_UTC_OFFSET_MS = 7 * 60 * 60 * 1000;
const STRICT_24H_HH_MM_REGEX = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const SCHEDULE_FILENAME = "admin_auto_sync_schedule.json";

export class AdminAutoSyncValidationError extends Error {
  public readonly statusCode = 400;
  public readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "AdminAutoSyncValidationError";
    this.code = code;
  }
}

export interface VietnamClockParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  ymd: string;
  hm: string;
  slotKey: string;
  minuteStartMs: number;
}

export interface AutoSyncScanRunnerParams {
  scope: "ALL";
  centerCode: string;
  includeMakeup: boolean;
  isBackgroundAutoSync: true;
  httpOnlyNoPlaywright: true;
}

export interface AutoSyncScanRunnerResult {
  success: boolean;
  runId: string;
  status: "COMPLETED" | "PARTIAL" | "STOPPED" | "FAILED";
  scannedCount: number;
  error?: string;
  warnings?: string[];
}

export interface EvaluateAutoSyncTickOptions {
  nowMs?: number;
  lastSeenTickMs?: number | null;
  centerCode?: string;
  dataDir?: string;
  scanRunner?: (params: AutoSyncScanRunnerParams) => Promise<AutoSyncScanRunnerResult>;
  queueStatusProvider?: () => {
    isRunning: boolean;
    isStopped: boolean;
    pendingCount?: number;
  };
  scanProgressProvider?: () => { isRunning: boolean };
  hasSessionCheck?: () =>
    | boolean
    | { ok: boolean; reason?: string }
    | Promise<boolean | { ok: boolean; reason?: string }>;
}

export interface EvaluateAutoSyncTickResult {
  action:
    | "DISABLED"
    | "NO_SLOT_DUE"
    | "MISSED_ONLY"
    | "ALREADY_CLAIMED"
    | "SKIPPED"
    | "COMPLETED"
    | "PARTIAL"
    | "FAILED";
  centerCode: string;
  slotKey: string | null;
  missedSlotKeys: string[];
  skippedReason: "QUEUE_BUSY" | "QUEUE_STOPPED" | "SCAN_LOCKED" | "SLOT_ALREADY_CLAIMED" | null;
  runId?: string | null;
  error?: string | null;
}

interface AdminAutoSyncSchedulerGlobalState {
  timer: ReturnType<typeof setInterval> | null;
  running: boolean;
  timerTickInFlight: boolean;
  lastSeenTickMs: number | null;
  configMutationSeq: number;
  activeRunningSlotKeys: Set<string>;
  intervalMs: number;
}

const globalForAutoSync = globalThis as unknown as {
  __mindxAdminAutoSyncScheduler?: AdminAutoSyncSchedulerGlobalState;
};

function getSchedulerState(): AdminAutoSyncSchedulerGlobalState {
  if (!globalForAutoSync.__mindxAdminAutoSyncScheduler) {
    globalForAutoSync.__mindxAdminAutoSyncScheduler = {
      timer: null,
      running: false,
      timerTickInFlight: false,
      lastSeenTickMs: null,
      configMutationSeq: 0,
      activeRunningSlotKeys: new Set<string>(),
      intervalMs: ADMIN_AUTO_SYNC_TICK_INTERVAL_MS,
    };
  }
  if (!globalForAutoSync.__mindxAdminAutoSyncScheduler.activeRunningSlotKeys) {
    globalForAutoSync.__mindxAdminAutoSyncScheduler.activeRunningSlotKeys = new Set<string>();
  }
  return globalForAutoSync.__mindxAdminAutoSyncScheduler;
}

/**
 * Recovers stale `RUNNING` auto-sync rows left behind by a crashed/restarted process
 * ONLY when no active `admin_scan_locks` lease exists for the center (and excluding
 * any slot currently executing in this process). Performs 0 catch-up execution.
 */
export function recoverStaleAutoSyncRunsIfUnlocked(
  centerCode?: string,
  nowIso?: string
): { recoveredCount: number; recoveredSlotKeys: string[] } {
  const resolvedCenter = resolveDefaultCenterCode(centerCode);
  const resolvedNowIso =
    typeof nowIso === "string" && nowIso.trim() ? nowIso.trim() : new Date().toISOString();
  try {
    const activeLock = adminCenterRepo.getActiveAdminScanLock(
      resolvedCenter,
      resolvedNowIso
    );
    if (activeLock) {
      return { recoveredCount: 0, recoveredSlotKeys: [] };
    }
    const state = getSchedulerState();
    return adminCenterRepo.recoverStaleRunningAutoSyncRuns(resolvedCenter, {
      excludeSlotKeys: Array.from(state.activeRunningSlotKeys),
      reason: "INTERRUPTED_BEFORE_COMPLETION",
      nowIso: resolvedNowIso,
    });
  } catch {
    return { recoveredCount: 0, recoveredSlotKeys: [] };
  }
}

function normalizePathForPrefixCheck(rawPath: string): string {
  const resolved = path.resolve(rawPath);
  let real = resolved;
  try {
    if (fs.existsSync(resolved)) {
      real = fs.realpathSync(resolved);
    } else {
      const parent = path.dirname(resolved);
      if (fs.existsSync(parent)) {
        real = path.join(fs.realpathSync(parent), path.basename(resolved));
      }
    }
  } catch {
    real = resolved;
  }
  return process.platform === "win32" ? real.toLowerCase() : real;
}

function isPathInsideOsTmpdir(rawPath: string | undefined): boolean {
  const trimmed = String(rawPath || "").trim();
  if (!trimmed) return false;
  const candidate = normalizePathForPrefixCheck(path.resolve(process.cwd(), trimmed));
  const tmpRoots = Array.from(
    new Set([
      normalizePathForPrefixCheck(os.tmpdir()),
      process.platform === "win32"
        ? path.resolve(os.tmpdir()).toLowerCase()
        : path.resolve(os.tmpdir()),
    ])
  );
  for (const root of tmpRoots) {
    const cleanRoot = root.replace(/[\\/]+$/, "");
    if (!cleanRoot) continue;
    if (candidate === cleanRoot || candidate.startsWith(cleanRoot + path.sep)) {
      return true;
    }
  }
  return false;
}

export function isAutoSyncSchedulerDisabledByEnv(): boolean {
  const disableFlag = String(process.env.MINDX_DISABLE_SCHEDULER || "").trim();
  if (disableFlag === "1" || /^(?:true|yes|on)$/i.test(disableFlag)) {
    return true;
  }
  if (process.env.NODE_ENV === "test") {
    return true;
  }
  if (isPathInsideOsTmpdir(process.env.MINDX_DB_PATH)) {
    return true;
  }
  if (isPathInsideOsTmpdir(process.env.MINDX_DATA_DIR)) {
    return true;
  }
  return false;
}

function resolveDefaultCenterCode(explicitCenterCode?: string): string {
  const explicit = String(explicitCenterCode || "").trim().toUpperCase();
  if (explicit) return explicit;
  const adminCfg = getDynamicAdminConfig();
  return String(adminCfg.adminCenterCode || "205ALHP").trim().toUpperCase() || "205ALHP";
}

/**
 * Resolves `<resolvedDataDir>/config/admin_auto_sync_schedule.json` strictly through `assertPathAllowed`.
 * Priority: explicit `dataDir` > `MINDX_DATA_DIR` > `dirname(MINDX_DB_PATH)` > `<cwd>/data`.
 */
export function resolveAutoSyncConfigPath(explicitDataDir?: string): string {
  const explicitDir = String(explicitDataDir || "").trim();
  const envDataDir = String(process.env.MINDX_DATA_DIR || "").trim();
  const envDbPath = String(process.env.MINDX_DB_PATH || "").trim();

  let baseDataDir: string;
  if (explicitDir) {
    baseDataDir = path.resolve(process.cwd(), explicitDir);
  } else if (envDataDir) {
    baseDataDir = path.resolve(process.cwd(), envDataDir);
  } else if (envDbPath) {
    baseDataDir = path.dirname(path.resolve(process.cwd(), envDbPath));
  } else {
    baseDataDir = path.resolve(process.cwd(), "data");
  }

  const allowedDataDir = assertPathAllowed(baseDataDir);
  const configDir = assertPathAllowed(path.join(allowedDataDir, "config"));
  return assertPathAllowed(path.join(configDir, SCHEDULE_FILENAME));
}

export function getVietnamClockParts(nowMs: number = Date.now()): VietnamClockParts {
  const safeNowMs = Number.isFinite(nowMs) ? Math.floor(nowMs) : Date.now();
  const vnDate = new Date(safeNowMs + VN_UTC_OFFSET_MS);
  const year = vnDate.getUTCFullYear();
  const month = vnDate.getUTCMonth() + 1;
  const day = vnDate.getUTCDate();
  const hour = vnDate.getUTCHours();
  const minute = vnDate.getUTCMinutes();
  const second = vnDate.getUTCSeconds();

  const ymd = `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(
    day
  ).padStart(2, "0")}`;
  const hm = `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
  const minuteStartMs = Date.UTC(year, month - 1, day, hour, minute, 0, 0) - VN_UTC_OFFSET_MS;

  return {
    year,
    month,
    day,
    hour,
    minute,
    second,
    ymd,
    hm,
    slotKey: `${ymd} ${hm}`,
    minuteStartMs,
  };
}

export function vietnamSlotToEpochMs(ymd: string, hm: string): number {
  const dateMatch = String(ymd || "").trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
  const timeMatch = String(hm || "").trim().match(/^(\d{2}):(\d{2})$/);
  if (!dateMatch || !timeMatch) {
    return Number.NaN;
  }
  const year = Number(dateMatch[1]);
  const month = Number(dateMatch[2]);
  const day = Number(dateMatch[3]);
  const hour = Number(timeMatch[1]);
  const minute = Number(timeMatch[2]);
  return Date.UTC(year, month - 1, day, hour, minute, 0, 0) - VN_UTC_OFFSET_MS;
}

function addVietnamDaysToYmd(year: number, month: number, day: number, addDays: number): string {
  const dt = new Date(Date.UTC(year, month - 1, day + addDays, 0, 0, 0, 0));
  const y = String(dt.getUTCFullYear()).padStart(4, "0");
  const m = String(dt.getUTCMonth() + 1).padStart(2, "0");
  const d = String(dt.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function computeNextAutoSyncSlot(
  config: AdminAutoSyncConfigDto,
  nowMs: number = Date.now()
): {
  nextScheduledSlotKey: string | null;
  nextScheduledAtIso: string | null;
} {
  if (!config.enabled || !Array.isArray(config.times) || config.times.length === 0) {
    return {
      nextScheduledSlotKey: null,
      nextScheduledAtIso: null,
    };
  }

  const validTimes = Array.from(
    new Set(
      config.times
        .map((t) => String(t || "").trim())
        .filter((t) => STRICT_24H_HH_MM_REGEX.test(t))
    )
  ).sort();

  if (validTimes.length === 0) {
    return {
      nextScheduledSlotKey: null,
      nextScheduledAtIso: null,
    };
  }

  const clock = getVietnamClockParts(nowMs);
  for (const hm of validTimes) {
    const slotMs = vietnamSlotToEpochMs(clock.ymd, hm);
    if (Number.isFinite(slotMs) && slotMs > nowMs) {
      return {
        nextScheduledSlotKey: `${clock.ymd} ${hm}`,
        nextScheduledAtIso: new Date(slotMs).toISOString(),
      };
    }
  }

  const tomorrowYmd = addVietnamDaysToYmd(clock.year, clock.month, clock.day, 1);
  const firstHm = validTimes[0];
  const tomorrowMs = vietnamSlotToEpochMs(tomorrowYmd, firstHm);
  return {
    nextScheduledSlotKey: `${tomorrowYmd} ${firstHm}`,
    nextScheduledAtIso: Number.isFinite(tomorrowMs) ? new Date(tomorrowMs).toISOString() : null,
  };
}

export function createDefaultAutoSyncConfig(): AdminAutoSyncConfigDto {
  return {
    enabled: false,
    times: [...ADMIN_AUTO_SYNC_DEFAULT_TIMES],
    includeMakeupClasses: true,
    timezone: ADMIN_AUTO_SYNC_TIMEZONE,
    updatedAt: null,
  };
}

export function validateAutoSyncConfigInput(
  input: {
    enabled: unknown;
    times: unknown;
    includeMakeupClasses?: unknown;
  },
  fallbackIncludeMakeup: boolean = true
): {
  enabled: boolean;
  times: string[];
  includeMakeupClasses: boolean;
} {
  if (typeof input.enabled !== "boolean") {
    throw new AdminAutoSyncValidationError(
      "INVALID_ENABLED",
      "Trường 'enabled' phải là kiểu boolean (true/false)."
    );
  }

  if (!Array.isArray(input.times)) {
    throw new AdminAutoSyncValidationError(
      "INVALID_TIMES",
      "Trường 'times' phải là danh sách chuỗi giờ theo định dạng 24h HH:MM (ví dụ: [\"08:00\", \"20:30\"])."
    );
  }

  const cleanedSet = new Set<string>();
  for (const rawItem of input.times) {
    if (typeof rawItem !== "string") {
      throw new AdminAutoSyncValidationError(
        "INVALID_TIME_FORMAT",
        "Mỗi khung giờ trong 'times' phải là chuỗi định dạng 24h HH:MM (00:00–23:59)."
      );
    }
    const trimmed = rawItem.trim();
    if (!STRICT_24H_HH_MM_REGEX.test(trimmed)) {
      throw new AdminAutoSyncValidationError(
        "INVALID_TIME_FORMAT",
        `Khung giờ không hợp lệ: "${trimmed}". Chỉ chấp nhận định dạng 24h HH:MM từ 00:00 đến 23:59.`
      );
    }
    cleanedSet.add(trimmed);
  }

  const sortedTimes = Array.from(cleanedSet).sort();

  if (sortedTimes.length > ADMIN_AUTO_SYNC_MAX_SLOTS) {
    throw new AdminAutoSyncValidationError(
      "TOO_MANY_SLOTS",
      `Chỉ cho phép tối đa ${ADMIN_AUTO_SYNC_MAX_SLOTS} khung giờ tự quét mỗi ngày.`
    );
  }

  if (input.enabled && sortedTimes.length === 0) {
    throw new AdminAutoSyncValidationError(
      "EMPTY_TIMES_WHEN_ENABLED",
      "Cần cấu hình ít nhất 1 khung giờ hợp lệ (HH:MM) khi bật lịch tự quét."
    );
  }

  if (
    input.includeMakeupClasses !== undefined &&
    typeof input.includeMakeupClasses !== "boolean"
  ) {
    throw new AdminAutoSyncValidationError(
      "INVALID_INCLUDE_MAKEUP",
      "Trường 'includeMakeupClasses' phải là kiểu boolean (true/false)."
    );
  }

  return {
    enabled: input.enabled,
    times: sortedTimes,
    includeMakeupClasses:
      input.includeMakeupClasses !== undefined
        ? input.includeMakeupClasses
        : Boolean(fallbackIncludeMakeup),
  };
}

/**
 * Reads user preferences ONLY from `<resolvedDataDir>/config/admin_auto_sync_schedule.json`.
 * Never creates or modifies files on disk when missing.
 */
export function readAdminAutoSyncConfig(options?: {
  dataDir?: string;
}): AdminAutoSyncConfigDto {
  const defaults = createDefaultAutoSyncConfig();
  try {
    const filePath = resolveAutoSyncConfigPath(options?.dataDir);
    if (!fs.existsSync(filePath)) {
      return defaults;
    }
    const lstat = fs.lstatSync(filePath);
    if (lstat.isSymbolicLink() || !lstat.isFile()) {
      return defaults;
    }
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return defaults;
    }

    const rawTimes: unknown[] = Array.isArray(parsed.times)
      ? parsed.times
      : [...defaults.times];
    const validTimes: string[] = Array.from(
      new Set<string>(
        rawTimes
          .filter((item): item is string => typeof item === "string")
          .map((item) => item.trim())
          .filter((item) => STRICT_24H_HH_MM_REGEX.test(item))
      )
    )
      .sort()
      .slice(0, ADMIN_AUTO_SYNC_MAX_SLOTS);

    const enabled = Boolean(parsed.enabled === true && validTimes.length > 0);
    const includeMakeupClasses =
      typeof parsed.includeMakeupClasses === "boolean"
        ? parsed.includeMakeupClasses
        : defaults.includeMakeupClasses;
    const updatedAt =
      typeof parsed.updatedAt === "string" && parsed.updatedAt.trim()
        ? parsed.updatedAt.trim()
        : null;

    return {
      enabled,
      times: validTimes,
      includeMakeupClasses,
      timezone: ADMIN_AUTO_SYNC_TIMEZONE,
      updatedAt,
    };
  } catch {
    return defaults;
  }
}

function writeAdminAutoSyncConfigAtomic(
  cfg: AdminAutoSyncConfigDto,
  options?: { dataDir?: string }
): AdminAutoSyncConfigDto {
  const filePath = resolveAutoSyncConfigPath(options?.dataDir);
  const configDir = assertPathAllowed(path.dirname(filePath));

  if (fs.existsSync(filePath)) {
    const lstat = fs.lstatSync(filePath);
    if (lstat.isSymbolicLink() || !lstat.isFile()) {
      throw new Error(
        "[Security Exception] Tệp cấu hình lịch tự quét admin_auto_sync_schedule.json không hợp lệ hoặc là symlink."
      );
    }
  }

  fs.mkdirSync(configDir, { recursive: true });

  // Persist user preferences ONLY — never store run ledger or volatile runtime state here!
  const persistedPayload = {
    enabled: Boolean(cfg.enabled),
    times: [...cfg.times],
    includeMakeupClasses: Boolean(cfg.includeMakeupClasses),
    updatedAt: cfg.updatedAt,
  };

  const nonce = `${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString("hex")}`;
  const tempPath = assertPathAllowed(
    path.join(configDir, `admin_auto_sync_schedule.${nonce}.tmp`)
  );

  try {
    fs.writeFileSync(tempPath, `${JSON.stringify(persistedPayload, null, 2)}\n`, "utf8");
    fs.renameSync(tempPath, filePath);
  } catch (err) {
    try {
      if (fs.existsSync(tempPath)) {
        fs.unlinkSync(tempPath);
      }
    } catch {
      // ignore cleanup error
    }
    throw err;
  }

  return {
    ...persistedPayload,
    timezone: ADMIN_AUTO_SYNC_TIMEZONE,
  };
}

export function getAdminAutoSyncStatus(
  centerCode?: string,
  nowMs?: number,
  options?: { dataDir?: string }
): AdminAutoSyncStatusDto {
  const resolvedCenter = resolveDefaultCenterCode(centerCode);
  const effectiveNowMs =
    typeof nowMs === "number" && Number.isFinite(nowMs) ? nowMs : Date.now();
  const nowIso = new Date(effectiveNowMs).toISOString();
  const config = readAdminAutoSyncConfig({ dataDir: options?.dataDir });
  const { nextScheduledSlotKey, nextScheduledAtIso } = computeNextAutoSyncSlot(
    config,
    effectiveNowMs
  );

  let activeLock: AdminAutoSyncActiveLockDto | null = null;
  let recentRuns: AdminAutoSyncRunDto[] = [];
  try {
    const lockRec = adminCenterRepo.getActiveAdminScanLock(resolvedCenter, nowIso);
    if (lockRec) {
      activeLock = {
        lockKey: lockRec.lockKey,
        ownerId: lockRec.ownerId,
        ownerPid: Number(lockRec.ownerPid),
        mode: lockRec.mode,
        fencingToken: Number(lockRec.fencingToken),
        acquiredAt: lockRec.acquiredAt,
        leaseExpiresAt: lockRec.leaseExpiresAt,
        heartbeatAt: lockRec.heartbeatAt,
      };
    } else {
      recoverStaleAutoSyncRunsIfUnlocked(resolvedCenter, nowIso);
    }
    const rawRuns = adminCenterRepo.listAutoSyncRuns(resolvedCenter, 20);
    recentRuns = rawRuns.map((row) => ({
      id: row.id,
      centerCode: row.centerCode,
      slotKey: row.slotKey,
      status: row.status,
      reason: redactSecrets(row.reason || ""),
      runId: row.runId ?? null,
      includeMakeupClasses: Boolean(row.includeMakeupClasses),
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    }));
  } catch {
    activeLock = null;
    recentRuns = [];
  }

  const state = getSchedulerState();
  return {
    centerCode: resolvedCenter,
    config,
    schedulerRunning: Boolean(state.running && state.timer !== null),
    nextScheduledSlotKey,
    nextScheduledAtIso,
    activeLock,
    recentRuns,
  };
}

export function updateAdminAutoSyncConfig(
  input: {
    enabled: unknown;
    times: unknown;
    includeMakeupClasses?: unknown;
  },
  options?: { centerCode?: string; dataDir?: string; nowMs?: number }
): AdminAutoSyncStatusDto {
  const existing = readAdminAutoSyncConfig({ dataDir: options?.dataDir });
  const validated = validateAutoSyncConfigInput(input, existing.includeMakeupClasses);
  const effectiveNowMs =
    typeof options?.nowMs === "number" && Number.isFinite(options.nowMs)
      ? options.nowMs
      : Date.now();
  const updatedAt = new Date(effectiveNowMs).toISOString();

  writeAdminAutoSyncConfigAtomic(
    {
      enabled: validated.enabled,
      times: validated.times,
      includeMakeupClasses: validated.includeMakeupClasses,
      timezone: ADMIN_AUTO_SYNC_TIMEZONE,
      updatedAt,
    },
    { dataDir: options?.dataDir }
  );

  // Reset in-memory lastSeenTickMs and bump configMutationSeq so any in-flight tick
  // cannot restore a stale pre-edit lastSeenTickMs or falsely mark newly added earlier slots MISSED.
  const state = getSchedulerState();
  state.configMutationSeq += 1;
  state.lastSeenTickMs = null;

  return getAdminAutoSyncStatus(options?.centerCode, effectiveNowMs, {
    dataDir: options?.dataDir,
  });
}

/**
 * Evaluates a single scheduler tick in Asia/Ho_Chi_Minh (UTC+7) time.
 * - Records missed slots earlier today after `lastSeenTickMs` as `MISSED` WITHOUT executing any catch-up burst.
 * - Atomically claims `(centerCode, slotKey)` in SQLite `admin_auto_sync_runs` to deduplicate across restarts/processes.
 * - Skips cleanly with `SKIPPED_LOCKED` (`QUEUE_BUSY` / `QUEUE_STOPPED` / `SCAN_LOCKED`) if queue/scan/lock is busy.
 * - Runs STRICTLY read-only HTTP-only scan (`scope: "ALL", isBackgroundAutoSync: true, httpOnlyNoPlaywright: true`).
 * - NEVER double-enqueues into `taskQueue`, NEVER triggers email, Google Form, BTVN/SPCK writes, or class pruning.
 */
export async function evaluateAutoSyncTickOnce(
  options?: EvaluateAutoSyncTickOptions
): Promise<EvaluateAutoSyncTickResult> {
  const state = getSchedulerState();
  const tickStartConfigSeq = state.configMutationSeq;
  const nowMs =
    typeof options?.nowMs === "number" && Number.isFinite(options.nowMs)
      ? Math.floor(options.nowMs)
      : Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const centerCode = resolveDefaultCenterCode(options?.centerCode);
  const cfg = readAdminAutoSyncConfig({ dataDir: options?.dataDir });
  const clock = getVietnamClockParts(nowMs);
  const prevSeenMs =
    options?.lastSeenTickMs !== undefined ? options.lastSeenTickMs : state.lastSeenTickMs;

  const missedSlotKeys: string[] = [];
  let activeClaimedSlotKey: string | null = null;

  try {
    // Item #11: Recover any orphaned RUNNING rows from prior crashed runs when no active scan lock exists (0 catch-up!).
    recoverStaleAutoSyncRunsIfUnlocked(centerCode, nowIso);

    if (!cfg.enabled || cfg.times.length === 0) {
      return {
        action: "DISABLED",
        centerCode,
        slotKey: null,
        missedSlotKeys,
        skippedReason: null,
      };
    }

    // 1. Detect missed slots across midnight (up to 48h back from lastSeenTickMs or latest DB run)
    //    and record MISSED ONLY (0 catch-up burst!).
    const MISSED_LOOKBACK_MAX_MS = 48 * 60 * 60 * 1000;
    const cfgUpdatedMs = cfg.updatedAt ? Date.parse(cfg.updatedAt) : Number.NaN;
    let effectiveMissedStartMs: number | null =
      prevSeenMs !== null && Number.isFinite(prevSeenMs) ? prevSeenMs : null;

    // Cold-restart recovery (only when caller did not explicitly pass lastSeenTickMs):
    // fall back to the latest recorded auto-sync slot in SQLite (bounded by config.updatedAt when <= nowMs),
    // or to config.updatedAt when 0 prior runs exist so the first missed slot after enabling is recorded.
    if (effectiveMissedStartMs === null && options?.lastSeenTickMs === undefined) {
      const latestRuns = adminCenterRepo.listAutoSyncRuns(centerCode, 1);
      if (latestRuns.length > 0) {
        const latestSlot = String(latestRuns[0].slotKey || "").trim();
        const slotParts = latestSlot.match(/^(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2})$/);
        const latestSlotMs = slotParts
          ? vietnamSlotToEpochMs(slotParts[1], slotParts[2])
          : Date.parse(latestRuns[0].updatedAt);
        if (Number.isFinite(latestSlotMs) && latestSlotMs < nowMs) {
          effectiveMissedStartMs = latestSlotMs;
        }
      } else if (Number.isFinite(cfgUpdatedMs) && cfgUpdatedMs < nowMs) {
        effectiveMissedStartMs = cfgUpdatedMs;
      }
    }

    // Always clamp missed-slot lookback start by cfg.updatedAt (when <= nowMs) so slots earlier
    // than the latest config save are NEVER falsely marked MISSED (even when prevSeenMs !== null).
    if (
      effectiveMissedStartMs !== null &&
      Number.isFinite(cfgUpdatedMs) &&
      cfgUpdatedMs > effectiveMissedStartMs &&
      cfgUpdatedMs <= nowMs
    ) {
      effectiveMissedStartMs = cfgUpdatedMs;
    }

    if (
      effectiveMissedStartMs !== null &&
      Number.isFinite(effectiveMissedStartMs) &&
      nowMs > effectiveMissedStartMs
    ) {
      const boundedStartMs = Math.max(effectiveMissedStartMs, nowMs - MISSED_LOOKBACK_MAX_MS);
      // Iterate Vietnam dates from 2 days ago through today (full 48h span, chronological order).
      const candidateYmds = [
        addVietnamDaysToYmd(clock.year, clock.month, clock.day, -2),
        addVietnamDaysToYmd(clock.year, clock.month, clock.day, -1),
        clock.ymd,
      ];
      for (const ymd of candidateYmds) {
        for (const hm of cfg.times) {
          const slotEpochMs = vietnamSlotToEpochMs(ymd, hm);
          if (!Number.isFinite(slotEpochMs)) continue;
          if (slotEpochMs > boundedStartMs && slotEpochMs < clock.minuteStartMs) {
            const missedSlotKey = `${ymd} ${hm}`;
            const claimMissed = adminCenterRepo.tryClaimAutoSyncSlot({
              centerCode,
              slotKey: missedSlotKey,
              includeMakeupClasses: cfg.includeMakeupClasses,
              status: "MISSED",
              reason: "MISSED_DURING_DOWNTIME_OR_SLEEP",
              nowIso,
            });
            if (claimMissed.claimed) {
              missedSlotKeys.push(missedSlotKey);
            }
          }
        }
      }
    }

    // 2. Check whether current Asia/Ho_Chi_Minh HH:MM matches a configured slot.
    if (!cfg.times.includes(clock.hm)) {
      return {
        action: missedSlotKeys.length > 0 ? "MISSED_ONLY" : "NO_SLOT_DUE",
        centerCode,
        slotKey: null,
        missedSlotKeys,
        skippedReason: null,
      };
    }

    // 3. Atomically claim (centerCode, slotKey) via SQLite UNIQUE constraint.
    const claim = adminCenterRepo.tryClaimAutoSyncSlot({
      centerCode,
      slotKey: clock.slotKey,
      includeMakeupClasses: cfg.includeMakeupClasses,
      status: "RUNNING",
      reason: "SCHEDULED_AUTO_SYNC_STARTED",
      nowIso,
    });
    if (!claim.claimed) {
      return {
        action: "ALREADY_CLAIMED",
        centerCode,
        slotKey: clock.slotKey,
        missedSlotKeys,
        skippedReason: "SLOT_ALREADY_CLAIMED",
      };
    }
    activeClaimedSlotKey = clock.slotKey;
    state.activeRunningSlotKeys.add(activeClaimedSlotKey);

    // 4. Pre-run concurrency / emergency-stop / lease-lock checks.
    const qStatus = options?.queueStatusProvider
      ? options.queueStatusProvider()
      : taskQueue.getStatus();

    if (qStatus.isStopped) {
      adminCenterRepo.updateAutoSyncSlotResult({
        centerCode,
        slotKey: clock.slotKey,
        status: "SKIPPED_LOCKED",
        reason: "QUEUE_STOPPED",
        nowIso,
      });
      return {
        action: "SKIPPED",
        centerCode,
        slotKey: clock.slotKey,
        missedSlotKeys,
        skippedReason: "QUEUE_STOPPED",
      };
    }

    if (qStatus.isRunning || (qStatus.pendingCount ?? 0) > 0) {
      adminCenterRepo.updateAutoSyncSlotResult({
        centerCode,
        slotKey: clock.slotKey,
        status: "SKIPPED_LOCKED",
        reason: "QUEUE_BUSY",
        nowIso,
      });
      return {
        action: "SKIPPED",
        centerCode,
        slotKey: clock.slotKey,
        missedSlotKeys,
        skippedReason: "QUEUE_BUSY",
      };
    }

    let scannerModule: typeof import("./admin-lms-scanner") | null = null;
    const getScannerModule = async () => {
      if (!scannerModule) {
        scannerModule = await import("./admin-lms-scanner");
      }
      return scannerModule;
    };

    const progressState = options?.scanProgressProvider
      ? options.scanProgressProvider()
      : (await getScannerModule()).getAdminScanProgressState();
    if (progressState.isRunning) {
      adminCenterRepo.updateAutoSyncSlotResult({
        centerCode,
        slotKey: clock.slotKey,
        status: "SKIPPED_LOCKED",
        reason: "SCAN_LOCKED",
        nowIso,
      });
      return {
        action: "SKIPPED",
        centerCode,
        slotKey: clock.slotKey,
        missedSlotKeys,
        skippedReason: "SCAN_LOCKED",
      };
    }

    const activeLock = adminCenterRepo.getActiveAdminScanLock(centerCode, nowIso);
    if (activeLock) {
      adminCenterRepo.updateAutoSyncSlotResult({
        centerCode,
        slotKey: clock.slotKey,
        status: "SKIPPED_LOCKED",
        reason: "SCAN_LOCKED",
        nowIso,
      });
      return {
        action: "SKIPPED",
        centerCode,
        slotKey: clock.slotKey,
        missedSlotKeys,
        skippedReason: "SCAN_LOCKED",
      };
    }

    if (options?.hasSessionCheck) {
      const sessRes = await options.hasSessionCheck();
      const sessionOk =
        typeof sessRes === "boolean" ? sessRes : Boolean(sessRes && sessRes.ok);
      if (!sessionOk) {
        const sessReason = redactSecrets(
          (typeof sessRes === "object" && sessRes?.reason) || "HTTP_ONLY_SESSION_REQUIRED"
        );
        adminCenterRepo.updateAutoSyncSlotResult({
          centerCode,
          slotKey: clock.slotKey,
          status: "FAILED",
          reason: sessReason,
          nowIso,
        });
        return {
          action: "FAILED",
          centerCode,
          slotKey: clock.slotKey,
          missedSlotKeys,
          skippedReason: null,
          error: sessReason,
        };
      }
    }

    // 5. Invoke read-only HTTP-only scan (scanAdminCenterClasses already enqueues into taskQueue!).
    const runner =
      options?.scanRunner ||
      (async (params: AutoSyncScanRunnerParams) => {
        const mod = await getScannerModule();
        return await mod.scanAdminCenterClasses(params);
      });

    try {
      const scanRes = await runner({
        scope: "ALL",
        centerCode,
        includeMakeup: cfg.includeMakeupClasses,
        isBackgroundAutoSync: true,
        httpOnlyNoPlaywright: true,
      });

      const finishedIso = new Date(
        typeof options?.nowMs === "number" ? options.nowMs : Date.now()
      ).toISOString();

      if (scanRes.status === "COMPLETED") {
        adminCenterRepo.updateAutoSyncSlotResult({
          centerCode,
          slotKey: clock.slotKey,
          status: "COMPLETED",
          reason: `Quét nền HTTP-only hoàn tất (${scanRes.scannedCount} lớp).`,
          runId: scanRes.runId || null,
          nowIso: finishedIso,
        });
        return {
          action: "COMPLETED",
          centerCode,
          slotKey: clock.slotKey,
          missedSlotKeys,
          skippedReason: null,
          runId: scanRes.runId || null,
        };
      }

      if (scanRes.status === "PARTIAL") {
        const partialReason = redactSecrets(
          scanRes.error || scanRes.warnings?.[0] || "Quét nền hoàn tất một phần."
        );
        adminCenterRepo.updateAutoSyncSlotResult({
          centerCode,
          slotKey: clock.slotKey,
          status: "PARTIAL",
          reason: partialReason,
          runId: scanRes.runId || null,
          nowIso: finishedIso,
        });
        return {
          action: "PARTIAL",
          centerCode,
          slotKey: clock.slotKey,
          missedSlotKeys,
          skippedReason: null,
          runId: scanRes.runId || null,
          error: partialReason,
        };
      }

      const failReason = redactSecrets(
        scanRes.status === "STOPPED"
          ? "QUEUE_STOPPED"
          : scanRes.error || scanRes.warnings?.[0] || `Quét nền thất bại (${scanRes.status}).`
      );
      adminCenterRepo.updateAutoSyncSlotResult({
        centerCode,
        slotKey: clock.slotKey,
        status: "FAILED",
        reason: failReason,
        runId: scanRes.runId || null,
        nowIso: finishedIso,
      });
      return {
        action: "FAILED",
        centerCode,
        slotKey: clock.slotKey,
        missedSlotKeys,
        skippedReason: null,
        runId: scanRes.runId || null,
        error: failReason,
      };
    } catch (runErr: unknown) {
      const errMsg = sanitizeErrorMessage(runErr);
      const finishedIso = new Date(
        typeof options?.nowMs === "number" ? options.nowMs : Date.now()
      ).toISOString();

      if (/SCAN_LOCK_HELD|giữ khóa/i.test(errMsg)) {
        adminCenterRepo.updateAutoSyncSlotResult({
          centerCode,
          slotKey: clock.slotKey,
          status: "SKIPPED_LOCKED",
          reason: "SCAN_LOCKED",
          nowIso: finishedIso,
        });
        return {
          action: "SKIPPED",
          centerCode,
          slotKey: clock.slotKey,
          missedSlotKeys,
          skippedReason: "SCAN_LOCKED",
          error: errMsg,
        };
      }

      if (/QUEUE_STOPPED/i.test(errMsg)) {
        adminCenterRepo.updateAutoSyncSlotResult({
          centerCode,
          slotKey: clock.slotKey,
          status: "SKIPPED_LOCKED",
          reason: "QUEUE_STOPPED",
          nowIso: finishedIso,
        });
        return {
          action: "SKIPPED",
          centerCode,
          slotKey: clock.slotKey,
          missedSlotKeys,
          skippedReason: "QUEUE_STOPPED",
          error: errMsg,
        };
      }

      adminCenterRepo.updateAutoSyncSlotResult({
        centerCode,
        slotKey: clock.slotKey,
        status: "FAILED",
        reason: errMsg,
        nowIso: finishedIso,
      });
      return {
        action: "FAILED",
        centerCode,
        slotKey: clock.slotKey,
        missedSlotKeys,
        skippedReason: null,
        error: errMsg,
      };
    }
  } finally {
    if (activeClaimedSlotKey) {
      state.activeRunningSlotKeys.delete(activeClaimedSlotKey);
    }
    if (options?.lastSeenTickMs === undefined) {
      const latestCfg = readAdminAutoSyncConfig({ dataDir: options?.dataDir });
      const latestCfgUpdatedMs = latestCfg.updatedAt
        ? Date.parse(latestCfg.updatedAt)
        : Number.NaN;
      const cfgAdvancedPastTick =
        Number.isFinite(latestCfgUpdatedMs) && latestCfgUpdatedMs > nowMs;
      if (state.configMutationSeq === tickStartConfigSeq && !cfgAdvancedPastTick) {
        state.lastSeenTickMs =
          state.lastSeenTickMs === null ? nowMs : Math.max(state.lastSeenTickMs, nowMs);
      }
    }
  }
}

export function startAdminAutoSyncScheduler(options?: {
  intervalMs?: number;
}): { started: boolean; alreadyRunning?: boolean; reason?: string } {
  if (isAutoSyncSchedulerDisabledByEnv()) {
    return { started: false, reason: "DISABLED_BY_ENV" };
  }

  const state = getSchedulerState();
  if (state.timer !== null && state.running) {
    return { started: true, alreadyRunning: true };
  }

  const safeIntervalMs =
    typeof options?.intervalMs === "number" &&
    Number.isFinite(options.intervalMs) &&
    options.intervalMs >= 5_000
      ? Math.floor(options.intervalMs)
      : ADMIN_AUTO_SYNC_TICK_INTERVAL_MS;

  state.intervalMs = safeIntervalMs;
  state.running = true;
  state.timerTickInFlight = false;

  const timer = setInterval(() => {
    if (isAutoSyncSchedulerDisabledByEnv()) {
      stopAdminAutoSyncScheduler();
      return;
    }
    if (state.timerTickInFlight) {
      return;
    }
    state.timerTickInFlight = true;
    void evaluateAutoSyncTickOnce()
      .catch((err) => {
        console.error(
          "[admin-auto-sync-scheduler] Tick error:",
          sanitizeErrorMessage(err)
        );
      })
      .finally(() => {
        state.timerTickInFlight = false;
      });
  }, safeIntervalMs);

  if (typeof (timer as any).unref === "function") {
    (timer as any).unref();
  }

  state.timer = timer;
  return { started: true, alreadyRunning: false };
}

export function stopAdminAutoSyncScheduler(): void {
  const state = getSchedulerState();
  if (state.timer !== null) {
    clearInterval(state.timer);
    state.timer = null;
  }
  state.running = false;
  state.timerTickInFlight = false;
}

export function resetAdminAutoSyncSchedulerForTest(): void {
  stopAdminAutoSyncScheduler();
  const state = getSchedulerState();
  state.lastSeenTickMs = null;
  state.configMutationSeq = 0;
  state.activeRunningSlotKeys.clear();
  state.intervalMs = ADMIN_AUTO_SYNC_TICK_INTERVAL_MS;
}
