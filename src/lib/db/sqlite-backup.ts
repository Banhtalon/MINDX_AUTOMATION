import Database from "better-sqlite3";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { assertPathAllowed, isPathAllowed } from "../security/path-allowlist";

export const DEFAULT_BACKUP_RETENTION_KEEP = 7;
export const MIN_BACKUP_RETENTION_KEEP = 1;
export const MAX_BACKUP_RETENTION_KEEP = 30;

export type SqliteBackupKind = "HOT_ONLINE" | "READONLY_PRE_MIGRATION";

export interface SqliteBackupMetadata {
  schemaVersion: 1;
  fileName: string;
  backupKind: SqliteBackupKind;
  createdAt: string;
  sourceFileName: string;
  sizeBytes: number;
  sha256: string;
  integrityCheck: "ok";
  foreignKeyViolations: number;
  tableCount: number;
  totalRows: number;
  tables: Record<string, number>;
  label?: string;
}

export interface SqliteBackupListEntry {
  fileName: string;
  sizeBytes: number;
  mtimeMs: number;
  metaStatus: "OK" | "MISSING" | "CORRUPT" | "SIZE_MISMATCH";
  valid: boolean;
  issues: string[];
  metadata: SqliteBackupMetadata | null;
}

export interface SqlitePathOptions {
  dbPath?: string;
  dataDir?: string;
  backupDir?: string;
  guardPath?: string;
}

export interface CreateSqliteBackupOptions extends SqlitePathOptions {
  keep?: number;
  label?: string;
  prune?: boolean;
}

export interface ReadOnlyPreMigrationBackupOptions {
  label?: string;
  keep?: number;
  prune?: boolean;
}

export interface CreateSqliteBackupResult {
  fileName: string;
  backupPath: string;
  metaPath: string;
  metadata: SqliteBackupMetadata;
  prunedFiles: string[];
}

export type SqliteRestoreDrillErrorCode =
  | "INVALID_FILENAME"
  | "SYMLINK_REJECTED"
  | "FILE_NOT_FOUND"
  | "META_MISSING"
  | "META_CORRUPT"
  | "SHA256_MISMATCH"
  | "INTEGRITY_FAILED"
  | "FOREIGN_KEY_FAILED"
  | "SCHEMA_OR_ROWCOUNT_MISMATCH"
  | "DRILL_ERROR";

export interface SqliteRestoreDrillResult {
  ok: boolean;
  fileName: string;
  verifiedAt: string;
  errorCode?: SqliteRestoreDrillErrorCode;
  error?: string;
  sha256?: string;
  expectedSha256?: string;
  sizeBytes?: number;
  integrityCheck?: string;
  foreignKeyViolations?: number;
  tableCount?: number;
  totalRows?: number;
  tables?: Record<string, number>;
  tableDiffs?: string[];
  drillTempDirCleaned: boolean;
}

export interface OutboundDispatchWatermarks {
  emailAuditMaxId: number;
  emailAuditCount: number;
  emailLastDispatchedAt: string | null;
  formSubmissionMaxId: number;
  formSubmissionCount: number;
  formLastSubmittedAt: string | null;
}

export interface OutboundDispatchWatermarkInput {
  emailAuditMaxId?: number;
  emailAuditCount?: number;
  emailLastDispatchedAt?: string | null;
  formSubmissionMaxId?: number;
  formSubmissionCount?: number;
  formLastSubmittedAt?: string | null;
}

export interface OutboundDispatchGuardState {
  schemaVersion: 1;
  locked: boolean;
  lockReason: string | null;
  lockedAt: string | null;
  restoredFromBackup: string | null;
  reconciledAt: string | null;
  reconciledBy: string | null;
  updatedAt: string;
  watermarks: OutboundDispatchWatermarks;
}

export interface OutboundDispatchGuardReadResult {
  status: "OK" | "MISSING" | "CORRUPT";
  filePath: string;
  state: OutboundDispatchGuardState | null;
  error?: string;
}

export type OutboundDispatchCheckStatus =
  | "ALLOWED"
  | "MISSING"
  | "CORRUPT"
  | "LOCKED"
  | "WATERMARK_LAG"
  | "INVALID_DB_WATERMARKS";

export interface OutboundDispatchGuardCheckResult {
  allowed: boolean;
  status: OutboundDispatchCheckStatus;
  reason: string;
  filePath: string;
  state: OutboundDispatchGuardState | null;
  dbWatermarks: OutboundDispatchWatermarks;
  lagDetails: string[];
}

export class OutboundDispatchLockedError extends Error {
  public readonly status: OutboundDispatchCheckStatus;
  public readonly lagDetails: string[];

  constructor(
    status: OutboundDispatchCheckStatus,
    message: string,
    lagDetails: string[] = []
  ) {
    super(message);
    this.name = "OutboundDispatchLockedError";
    this.status = status;
    this.lagDetails = lagDetails;
  }
}

// ============================================================================
// PATH VALIDATION & RESOLUTION (NEVER CALLS getDb())
// ============================================================================

function normalizePathWithRealAncestor(targetPath: string): string {
  let current = path.resolve(targetPath);
  const tail: string[] = [];

  while (!fs.existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) break;
    tail.unshift(path.basename(current));
    current = parent;
  }

  if (fs.existsSync(current)) {
    try {
      const realAncestor = fs.realpathSync(current);
      current = tail.length > 0 ? path.join(realAncestor, ...tail) : realAncestor;
    } catch {
      // Keep resolved path when realpath fails
    }
  }

  return process.platform === "win32" ? current.toLowerCase() : current;
}

function hasDanglingSymlinkComponent(targetPath: string): boolean {
  let current = path.resolve(targetPath);
  while (true) {
    try {
      const lstat = fs.lstatSync(current);
      if (lstat.isSymbolicLink() && !fs.existsSync(current)) {
        return true;
      }
    } catch {
      // Segment does not exist yet
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return false;
}

function isDedicatedSubdirOfOsTmpdir(targetPath: string): boolean {
  const normalizedTarget = normalizePathWithRealAncestor(targetPath);
  const normalizedTmpRoot = normalizePathWithRealAncestor(os.tmpdir()).replace(/[\\/]+$/, "");
  if (!normalizedTmpRoot) return false;
  const sep = process.platform === "win32" ? "\\" : "/";
  const prefix = normalizedTmpRoot + sep;
  return normalizedTarget.length > prefix.length && normalizedTarget.startsWith(prefix);
}

function isIsolatedTempRootPath(targetPath: string, kind: "dir" | "file"): boolean {
  if (!isDedicatedSubdirOfOsTmpdir(targetPath)) {
    return false;
  }
  if (kind === "file") {
    return isDedicatedSubdirOfOsTmpdir(path.dirname(targetPath));
  }
  return true;
}

function validatePathAllowedOrTmp(
  targetPath: string,
  allowTmpSubdir: boolean,
  kind: "dir" | "file" = "file"
): string {
  const raw = String(targetPath || "").trim();
  if (!raw || raw.includes("\0")) {
    throw new Error("[Security Exception] Đường dẫn tệp không hợp lệ.");
  }
  const resolved = path.resolve(process.cwd(), raw);
  if (hasDanglingSymlinkComponent(resolved)) {
    throw new Error(`[Security Exception] Đường dẫn chứa symlink gãy không hợp lệ: '${targetPath}'.`);
  }
  if (isPathAllowed(resolved)) {
    return assertPathAllowed(resolved);
  }
  if (allowTmpSubdir && isIsolatedTempRootPath(resolved, kind)) {
    return resolved;
  }
  return assertPathAllowed(resolved);
}

/**
 * Resolves the active SQLite DB path in strict priority order:
 *   1. explicit `options.dbPath`
 *   2. `MINDX_DB_PATH`
 *   3. explicit `options.dataDir` + `mindx_bot.db`
 *   4. `MINDX_DATA_DIR/mindx_bot.db`
 *   5. `<cwd>/data/mindx_bot.db`
 *
 * Strictly validated via `assertPathAllowed` or a dedicated isolated temp root inside `os.tmpdir()`
 * (never creates files or calls `getDb()`).
 */
export function resolveActiveDbPath(options?: SqlitePathOptions): string {
  const explicitDb = options?.dbPath?.trim();
  if (explicitDb) {
    return validatePathAllowedOrTmp(explicitDb, true, "file");
  }
  const envDb = process.env.MINDX_DB_PATH?.trim();
  if (envDb) {
    return validatePathAllowedOrTmp(envDb, true, "file");
  }
  const explicitDataDir = options?.dataDir?.trim();
  if (explicitDataDir) {
    const resolvedDir = validatePathAllowedOrTmp(explicitDataDir, true, "dir");
    return validatePathAllowedOrTmp(path.join(resolvedDir, "mindx_bot.db"), true, "file");
  }
  const envDataDir = process.env.MINDX_DATA_DIR?.trim();
  if (envDataDir) {
    const resolvedDir = validatePathAllowedOrTmp(envDataDir, true, "dir");
    return validatePathAllowedOrTmp(path.join(resolvedDir, "mindx_bot.db"), true, "file");
  }
  return validatePathAllowedOrTmp(path.resolve(process.cwd(), "data", "mindx_bot.db"), false, "file");
}

/**
 * Resolves the active data root directory (for `backups/` and `config/outbound_dispatch_guard.json`).
 * If only `MINDX_DB_PATH` is set (without `MINDX_DATA_DIR`), uses `path.dirname(MINDX_DB_PATH)`
 * so isolated DB runs never touch live `data/`.
 */
export function resolveActiveDataDir(options?: SqlitePathOptions): string {
  const explicitDataDir = options?.dataDir?.trim();
  if (explicitDataDir) {
    return validatePathAllowedOrTmp(explicitDataDir, true, "dir");
  }
  const envDataDir = process.env.MINDX_DATA_DIR?.trim();
  if (envDataDir) {
    return validatePathAllowedOrTmp(envDataDir, true, "dir");
  }
  const explicitDb = options?.dbPath?.trim();
  if (explicitDb) {
    const dbPath = validatePathAllowedOrTmp(explicitDb, true, "file");
    return validatePathAllowedOrTmp(path.dirname(dbPath), true, "dir");
  }
  const envDb = process.env.MINDX_DB_PATH?.trim();
  if (envDb) {
    const dbPath = validatePathAllowedOrTmp(envDb, true, "file");
    return validatePathAllowedOrTmp(path.dirname(dbPath), true, "dir");
  }
  return validatePathAllowedOrTmp(path.resolve(process.cwd(), "data"), false, "dir");
}

export function resolveBackupDir(options?: SqlitePathOptions): string {
  const explicitBackupDir = options?.backupDir?.trim();
  if (explicitBackupDir) {
    return validatePathAllowedOrTmp(explicitBackupDir, true, "dir");
  }
  return validatePathAllowedOrTmp(path.join(resolveActiveDataDir(options), "backups"), true, "dir");
}

export function resolveOutboundDispatchGuardPath(options?: SqlitePathOptions): string {
  const explicitGuardPath = options?.guardPath?.trim();
  if (explicitGuardPath) {
    return validatePathAllowedOrTmp(explicitGuardPath, true, "file");
  }
  return validatePathAllowedOrTmp(
    path.join(resolveActiveDataDir(options), "config", "outbound_dispatch_guard.json"),
    true,
    "file"
  );
}

export function clampBackupRetention(keep?: number): number {
  if (keep === undefined || keep === null) {
    return DEFAULT_BACKUP_RETENTION_KEEP;
  }
  if (typeof keep !== "number" || !Number.isFinite(keep)) {
    return DEFAULT_BACKUP_RETENTION_KEEP;
  }
  return Math.min(
    MAX_BACKUP_RETENTION_KEEP,
    Math.max(MIN_BACKUP_RETENTION_KEEP, Math.trunc(keep))
  );
}

// ============================================================================
// INTERNAL FILE / SQLITE VERIFICATION HELPERS
// ============================================================================

function computeFileSha256(filePath: string): string {
  const hash = crypto.createHash("sha256");
  const fd = fs.openSync(filePath, "r");
  try {
    const chunk = Buffer.allocUnsafe(64 * 1024);
    let bytesRead = 0;
    while ((bytesRead = fs.readSync(fd, chunk, 0, chunk.length, null)) > 0) {
      hash.update(bytesRead === chunk.length ? chunk : chunk.subarray(0, bytesRead));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest("hex");
}

function safeUnlink(filePath: string): void {
  try {
    fs.unlinkSync(filePath);
  } catch (err: any) {
    if (err?.code !== "ENOENT") {
      // Best-effort cleanup
    }
  }
}

function removeSidecarFiles(dbFilePath: string): void {
  safeUnlink(`${dbFilePath}-wal`);
  safeUnlink(`${dbFilePath}-shm`);
  safeUnlink(`${dbFilePath}-journal`);
}

function sanitizeBackupLabel(raw?: string): string | undefined {
  if (typeof raw !== "string") return undefined;
  const cleaned = raw
    .trim()
    .replace(/[^a-zA-Z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  return cleaned || undefined;
}

function formatUtcCompactTimestamp(date: Date): string {
  const yyyy = String(date.getUTCFullYear()).padStart(4, "0");
  const mm = String(date.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(date.getUTCDate()).padStart(2, "0");
  const hh = String(date.getUTCHours()).padStart(2, "0");
  const min = String(date.getUTCMinutes()).padStart(2, "0");
  const ss = String(date.getUTCSeconds()).padStart(2, "0");
  const ms = String(date.getUTCMilliseconds()).padStart(3, "0");
  return `${yyyy}${mm}${dd}T${hh}${min}${ss}${ms}Z`;
}

function quoteSqliteIdentifier(ident: string): string {
  return `"${ident.replace(/"/g, '""')}"`;
}

function inspectVerifiedSqliteFile(filePath: string): {
  integrityCheck: "ok";
  foreignKeyViolations: number;
  tableCount: number;
  totalRows: number;
  tables: Record<string, number>;
} {
  let db: Database.Database | null = null;
  try {
    db = new Database(filePath, { readonly: true, fileMustExist: true, timeout: 5000 });

    const integrityRows = db.pragma("integrity_check") as Array<{
      integrity_check?: string;
    }>;
    const integrityMessages = Array.isArray(integrityRows)
      ? integrityRows.map((r) => String(r?.integrity_check ?? "").trim()).filter(Boolean)
      : [];
    if (integrityMessages.length !== 1 || integrityMessages[0] !== "ok") {
      throw new Error(
        `SQLite integrity_check thất bại: ${integrityMessages.slice(0, 5).join("; ") || "unknown"}`
      );
    }

    const fkRows = db.pragma("foreign_key_check") as Array<{
      table?: string;
      rowid?: number;
      parent?: string;
      fkid?: number;
    }>;
    const fkViolations = Array.isArray(fkRows) ? fkRows.length : 0;
    if (fkViolations > 0) {
      const sampleTables = Array.from(
        new Set(fkRows.map((r) => String(r?.table || "unknown")))
      ).slice(0, 5);
      throw new Error(
        `SQLite foreign_key_check phát hiện ${fkViolations} vi phạm khóa ngoại (${sampleTables.join(", ")}).`
      );
    }

    const tableRows = db
      .prepare(
        `SELECT name FROM sqlite_master
         WHERE type = 'table' AND name NOT LIKE 'sqlite_%'
         ORDER BY name ASC`
      )
      .all() as Array<{ name: string }>;

    const tables: Record<string, number> = {};
    let totalRows = 0;
    for (const row of tableRows) {
      const tableName = String(row.name);
      const countRow = db
        .prepare(`SELECT COUNT(*) AS cnt FROM ${quoteSqliteIdentifier(tableName)}`)
        .get() as { cnt: number };
      const count = Number(countRow?.cnt ?? 0);
      if (!Number.isInteger(count) || count < 0) {
        throw new Error(`Số dòng không hợp lệ cho bảng '${tableName}'.`);
      }
      tables[tableName] = count;
      totalRows += count;
    }

    return {
      integrityCheck: "ok",
      foreignKeyViolations: 0,
      tableCount: tableRows.length,
      totalRows,
      tables,
    };
  } finally {
    if (db) {
      try {
        db.close();
      } catch {
        // ignore close error
      }
    }
  }
}

function convertTempBackupToStandaloneDeleteMode(tempBackupPath: string): void {
  let db: Database.Database | null = null;
  try {
    db = new Database(tempBackupPath, { fileMustExist: true, timeout: 5000 });
    db.pragma("journal_mode = DELETE");
  } finally {
    if (db) {
      try {
        db.close();
      } catch {
        // ignore close error
      }
    }
  }
  removeSidecarFiles(tempBackupPath);
}

function validateMetadataObject(
  raw: unknown,
  expectedFileName?: string
): { ok: true; metadata: SqliteBackupMetadata } | { ok: false; issues: string[] } {
  const issues: string[] = [];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, issues: ["Tệp .meta.json không phải JSON object hợp lệ."] };
  }
  const obj = raw as Record<string, unknown>;
  if (obj.schemaVersion !== 1) {
    issues.push("schemaVersion không hợp lệ.");
  }
  if (typeof obj.fileName !== "string" || !obj.fileName.trim()) {
    issues.push("Thiếu fileName trong metadata.");
  } else if (expectedFileName && obj.fileName !== expectedFileName) {
    issues.push(`fileName trong metadata ('${obj.fileName}') không khớp tệp '${expectedFileName}'.`);
  }
  if (obj.backupKind !== "HOT_ONLINE" && obj.backupKind !== "READONLY_PRE_MIGRATION") {
    issues.push("backupKind không hợp lệ.");
  }
  if (typeof obj.createdAt !== "string" || Number.isNaN(Date.parse(obj.createdAt))) {
    issues.push("createdAt không hợp lệ.");
  }
  if (typeof obj.sourceFileName !== "string" || !obj.sourceFileName.trim()) {
    issues.push("sourceFileName không hợp lệ.");
  }
  if (typeof obj.sizeBytes !== "number" || !Number.isInteger(obj.sizeBytes) || obj.sizeBytes <= 0) {
    issues.push("sizeBytes không hợp lệ.");
  }
  if (typeof obj.sha256 !== "string" || !/^[a-f0-9]{64}$/i.test(obj.sha256)) {
    issues.push("sha256 trong metadata không đúng định dạng 64 ký tự hex.");
  }
  if (obj.integrityCheck !== "ok") {
    issues.push("integrityCheck trong metadata không phải 'ok'.");
  }
  if (
    typeof obj.foreignKeyViolations !== "number" ||
    !Number.isInteger(obj.foreignKeyViolations) ||
    obj.foreignKeyViolations !== 0
  ) {
    issues.push("foreignKeyViolations phải bằng 0.");
  }
  if (
    typeof obj.tableCount !== "number" ||
    !Number.isInteger(obj.tableCount) ||
    obj.tableCount < 0
  ) {
    issues.push("tableCount không hợp lệ.");
  }
  if (
    typeof obj.totalRows !== "number" ||
    !Number.isInteger(obj.totalRows) ||
    obj.totalRows < 0
  ) {
    issues.push("totalRows không hợp lệ.");
  }
  if (!obj.tables || typeof obj.tables !== "object" || Array.isArray(obj.tables)) {
    issues.push("tables trong metadata không hợp lệ.");
  } else {
    const entries = Object.entries(obj.tables as Record<string, unknown>);
    let sum = 0;
    for (const [k, v] of entries) {
      if (!k || typeof v !== "number" || !Number.isInteger(v) || v < 0) {
        issues.push(`Số dòng bảng '${k}' không hợp lệ trong metadata.`);
        break;
      }
      sum += v;
    }
    if (typeof obj.tableCount === "number" && entries.length !== obj.tableCount) {
      issues.push("tableCount không khớp số bảng thực tế trong metadata.");
    }
    if (typeof obj.totalRows === "number" && sum !== obj.totalRows) {
      issues.push("totalRows không khớp tổng số dòng các bảng trong metadata.");
    }
  }

  if (issues.length > 0) {
    return { ok: false, issues };
  }

  const normalizedTables: Record<string, number> = {};
  for (const key of Object.keys(obj.tables as Record<string, number>).sort()) {
    normalizedTables[key] = (obj.tables as Record<string, number>)[key];
  }

  const metadata: SqliteBackupMetadata = {
    schemaVersion: 1,
    fileName: obj.fileName as string,
    backupKind: obj.backupKind as SqliteBackupKind,
    createdAt: obj.createdAt as string,
    sourceFileName: obj.sourceFileName as string,
    sizeBytes: obj.sizeBytes as number,
    sha256: (obj.sha256 as string).toLowerCase(),
    integrityCheck: "ok",
    foreignKeyViolations: 0,
    tableCount: obj.tableCount as number,
    totalRows: obj.totalRows as number,
    tables: normalizedTables,
    ...(typeof obj.label === "string" && obj.label.trim() ? { label: obj.label.trim() } : {}),
  };

  return { ok: true, metadata };
}

function getBackupMetaFilePath(backupDir: string, dbFileName: string): string {
  return path.join(backupDir, `${dbFileName}.meta.json`);
}

function assertBackupFileNameSafe(fileName: string): { ok: true; fileName: string } | { ok: false; error: string } {
  if (typeof fileName !== "string") {
    return { ok: false, error: "Tên tệp sao lưu phải là chuỗi ký tự." };
  }
  if (fileName.length === 0 || fileName !== fileName.trim()) {
    return { ok: false, error: "Tên tệp sao lưu không được để trống hoặc có khoảng trắng thừa." };
  }
  if (fileName.includes("\0")) {
    return { ok: false, error: "[Security Exception] Tên tệp sao lưu chứa ký tự null bị cấm." };
  }
  if (fileName.includes("/") || fileName.includes("\\") || fileName.includes("..")) {
    return {
      ok: false,
      error: "[Security Exception] Từ chối đường dẫn xuyên thư mục (path traversal) trong tên tệp sao lưu.",
    };
  }
  if (path.basename(fileName) !== fileName) {
    return { ok: false, error: "[Security Exception] Tên tệp sao lưu không hợp lệ." };
  }
  if (fileName.startsWith(".") || !fileName.endsWith(".db") || fileName.endsWith(".tmp")) {
    return { ok: false, error: "Tên tệp sao lưu phải kết thúc bằng .db và không phải tệp tạm." };
  }
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,160}\.db$/.test(fileName)) {
    return { ok: false, error: "[Security Exception] Tên tệp sao lưu chứa ký tự không được phép." };
  }
  return { ok: true, fileName };
}

function assertNonSymlinkFileInsideDir(filePath: string, expectedDirReal: string): {
  ok: true;
  stat: fs.Stats;
} | {
  ok: false;
  code: "FILE_NOT_FOUND" | "SYMLINK_REJECTED";
  error: string;
} {
  let lstat: fs.Stats;
  try {
    lstat = fs.lstatSync(filePath);
  } catch (err: any) {
    if (err?.code === "ENOENT") {
      return { ok: false, code: "FILE_NOT_FOUND", error: `Không tìm thấy tệp '${path.basename(filePath)}'.` };
    }
    return { ok: false, code: "SYMLINK_REJECTED", error: `Không thể kiểm tra tệp '${path.basename(filePath)}'.` };
  }

  if (lstat.isSymbolicLink() || !lstat.isFile()) {
    return {
      ok: false,
      code: "SYMLINK_REJECTED",
      error: `[Security Exception] Từ chối symlink hoặc đối tượng không phải tệp thường: '${path.basename(filePath)}'.`,
    };
  }

  const realFile = fs.realpathSync(filePath);
  const sep = process.platform === "win32" ? "\\" : "/";
  const normDir = (process.platform === "win32" ? expectedDirReal.toLowerCase() : expectedDirReal).replace(/[\\/]+$/, "");
  const normFile = process.platform === "win32" ? realFile.toLowerCase() : realFile;
  if (!normFile.startsWith(normDir + sep)) {
    return {
      ok: false,
      code: "SYMLINK_REJECTED",
      error: `[Security Exception] Đường dẫn thực tế của '${path.basename(filePath)}' thoát ra ngoài thư mục sao lưu.`,
    };
  }

  return { ok: true, stat: lstat };
}

const backupDirMutexChain = new Map<string, Promise<unknown>>();
let lastMonotonicBackupTimestampMs = 0;

function withBackupDirLock<T>(destDir: string, fn: () => Promise<T>): Promise<T> {
  const key = normalizePathWithRealAncestor(destDir);
  const previous = backupDirMutexChain.get(key) ?? Promise.resolve();
  const runPromise = previous.catch(() => undefined).then(fn);
  const tail = runPromise.then(
    () => undefined,
    () => undefined
  );
  backupDirMutexChain.set(key, tail);
  void tail.finally(() => {
    if (backupDirMutexChain.get(key) === tail) {
      backupDirMutexChain.delete(key);
    }
  });
  return runPromise;
}

function nextMonotonicBackupDate(): Date {
  const nowMs = Date.now();
  const nextMs = nowMs > lastMonotonicBackupTimestampMs ? nowMs : lastMonotonicBackupTimestampMs + 1;
  lastMonotonicBackupTimestampMs = nextMs;
  return new Date(nextMs);
}

function pruneOldBackupsAfterPublish(
  backupDir: string,
  keepCount: number,
  protectedFileName: string
): string[] {
  const clampedKeep = clampBackupRetention(keepCount);
  // P2-10a: Count and retain `keep` VALID verified backups only.
  // Invalid/corrupt `.db` files MUST NEVER count toward `keep` or evict valid backups.
  const validEntries = listSqliteBackups({ backupDir }).filter((entry) => entry.valid);
  if (validEntries.length <= clampedKeep) {
    return [];
  }

  const kept = new Set<string>([protectedFileName]);
  for (const entry of validEntries) {
    if (kept.size >= clampedKeep) break;
    kept.add(entry.fileName);
  }

  const prunedFiles: string[] = [];
  for (const entry of validEntries) {
    if (kept.has(entry.fileName)) continue;
    const dbPath = path.join(backupDir, entry.fileName);
    const metaPath = getBackupMetaFilePath(backupDir, entry.fileName);
    try {
      const dbLstat = fs.lstatSync(dbPath);
      if (dbLstat.isFile() && !dbLstat.isSymbolicLink()) {
        safeUnlink(dbPath);
        removeSidecarFiles(dbPath);
        prunedFiles.push(entry.fileName);
      }
    } catch {
      // Already deleted concurrently
    }
    try {
      const metaLstat = fs.lstatSync(metaPath);
      if (metaLstat.isFile() && !metaLstat.isSymbolicLink()) {
        safeUnlink(metaPath);
      }
    } catch {
      // Missing or already deleted
    }
  }

  return prunedFiles;
}

async function runOnlineBackupFromSourcePath(
  sourcePath: string,
  tempBackupPath: string,
  tempStagePath: string
): Promise<void> {
  const walPath = `${sourcePath}-wal`;
  const shmPath = `${sourcePath}-shm`;
  const hasSidecarsBefore = fs.existsSync(walPath) || fs.existsSync(shmPath);

  // P2-10c: When neither `-wal` nor `-shm` exists on disk (quiescent WAL/DELETE DB),
  // stage a read-only copy into `destDir` and run SQLite `.backup()` from the staged copy
  // so opening a WAL-header DB never creates phantom `-wal`/`-shm` sidecars next to the source DB.
  // If a live writer opens the DB or mutates it during copy, transparently fall back to direct
  // read-only SQLite Online Backup from `sourcePath` so uncommitted WAL frames are captured cleanly.
  if (!hasSidecarsBefore) {
    const statBefore = fs.statSync(sourcePath);
    fs.copyFileSync(sourcePath, tempStagePath);
    const statAfter = fs.statSync(sourcePath);
    const hasSidecarsAfter = fs.existsSync(walPath) || fs.existsSync(shmPath);

    if (
      !hasSidecarsAfter &&
      statAfter.size === statBefore.size &&
      statAfter.mtimeMs === statBefore.mtimeMs
    ) {
      let stageDb: Database.Database | null = null;
      try {
        stageDb = new Database(tempStagePath, {
          readonly: true,
          fileMustExist: true,
          timeout: 5000,
        });
        await stageDb.backup(tempBackupPath);
        return;
      } finally {
        if (stageDb) {
          try {
            stageDb.close();
          } catch {
            // ignore close error
          }
        }
        safeUnlink(tempStagePath);
        removeSidecarFiles(tempStagePath);
      }
    }

    safeUnlink(tempStagePath);
    removeSidecarFiles(tempStagePath);
  }

  // Active WAL/SHM exists (or writer started mid-copy): open strictly read-only & fileMustExist
  // directly so SQLite's online backup API captures all committed WAL frames without mutating live DB.
  let sourceDb: Database.Database | null = null;
  try {
    sourceDb = new Database(sourcePath, {
      readonly: true,
      fileMustExist: true,
      timeout: 5000,
    });
    await sourceDb.backup(tempBackupPath);
  } finally {
    if (sourceDb) {
      try {
        sourceDb.close();
      } catch {
        // ignore close error
      }
    }
  }
}

async function executeVerifiedOnlineBackup(params: {
  sourcePath: string;
  destDir: string;
  backupKind: SqliteBackupKind;
  label?: string;
  keep: number;
  prune: boolean;
}): Promise<CreateSqliteBackupResult> {
  const { sourcePath, destDir, backupKind, keep, prune } = params;
  const sanitizedLabel = sanitizeBackupLabel(params.label);

  // Verify source exists and is a regular file BEFORE acquiring lock / opening SQLite so we NEVER create a file!
  let sourceLstat: fs.Stats;
  try {
    sourceLstat = fs.lstatSync(sourcePath);
  } catch (err: any) {
    if (err?.code === "ENOENT") {
      throw new Error(`Không tìm thấy cơ sở dữ liệu nguồn để sao lưu: '${path.basename(sourcePath)}'.`);
    }
    throw err;
  }
  if (sourceLstat.isSymbolicLink() || !sourceLstat.isFile()) {
    throw new Error(
      `[Security Exception] Nguồn sao lưu phải là tệp SQLite thường (từ chối symlink/thư mục): '${path.basename(sourcePath)}'.`
    );
  }

  if (!fs.existsSync(destDir)) {
    fs.mkdirSync(destDir, { recursive: true });
  }
  const destLstat = fs.lstatSync(destDir);
  if (destLstat.isSymbolicLink() || !destLstat.isDirectory()) {
    throw new Error(
      `[Security Exception] Thư mục đích sao lưu phải là thư mục thực (từ chối symlink): '${destDir}'.`
    );
  }

  // P2-10b: Serialize backup + publish + prune per destination directory via in-process mutex
  // so concurrent same-second backups never race or prune each other's newly published backups.
  return withBackupDirLock(destDir, async () => {
    const now = nextMonotonicBackupDate();
    const stamp = formatUtcCompactTimestamp(now);
    const nonce = crypto.randomBytes(6).toString("hex");
    const labelSegment = sanitizedLabel ? `-${sanitizedLabel}` : "";
    const finalFileName = `mindx_bot${labelSegment}-${stamp}-${nonce}.db`;
    const finalBackupPath = path.join(destDir, finalFileName);
    const finalMetaPath = getBackupMetaFilePath(destDir, finalFileName);

    const tmpNonce = `${process.pid}-${crypto.randomBytes(6).toString("hex")}`;
    const tempStagePath = path.join(destDir, `.tmp-stage-${finalFileName}-${tmpNonce}.tmp`);
    const tempBackupPath = path.join(destDir, `.tmp-${finalFileName}-${tmpNonce}.tmp`);
    const tempMetaPath = path.join(destDir, `.tmp-${finalFileName}.meta-${tmpNonce}.tmp`);

    let publishedMeta = false;
    let publishedDb = false;

    try {
      // NEVER calls getDb(), NEVER creates missing files or runs schema migrations.
      await runOnlineBackupFromSourcePath(sourcePath, tempBackupPath, tempStagePath);

      // Normalize the standalone temp backup copy to DELETE journal mode so future read-only drills
      // never create -wal/-shm sidecars or mutate bytes.
      convertTempBackupToStandaloneDeleteMode(tempBackupPath);

      // Run full verification directly on the freshly created backup copy before publishing.
      const verified = inspectVerifiedSqliteFile(tempBackupPath);
      const stat = fs.statSync(tempBackupPath);
      const sha256 = computeFileSha256(tempBackupPath);

      const metadata: SqliteBackupMetadata = {
        schemaVersion: 1,
        fileName: finalFileName,
        backupKind,
        createdAt: now.toISOString(),
        sourceFileName: path.basename(sourcePath),
        sizeBytes: stat.size,
        sha256,
        integrityCheck: verified.integrityCheck,
        foreignKeyViolations: verified.foreignKeyViolations,
        tableCount: verified.tableCount,
        totalRows: verified.totalRows,
        tables: verified.tables,
        ...(sanitizedLabel ? { label: sanitizedLabel } : {}),
      };

      // Write metadata to unique temp file first, then publish .meta.json before .db so any concurrent
      // listSqliteBackups() never sees a published .db without its verified .meta.json.
      fs.writeFileSync(tempMetaPath, JSON.stringify(metadata, null, 2) + "\n", "utf8");
      fs.renameSync(tempMetaPath, finalMetaPath);
      publishedMeta = true;

      fs.renameSync(tempBackupPath, finalBackupPath);
      publishedDb = true;

      const prunedFiles = prune
        ? pruneOldBackupsAfterPublish(destDir, keep, finalFileName)
        : [];

      return {
        fileName: finalFileName,
        backupPath: finalBackupPath,
        metaPath: finalMetaPath,
        metadata,
        prunedFiles,
      };
    } catch (err) {
      if (publishedMeta && !publishedDb) {
        safeUnlink(finalMetaPath);
      }
      throw err;
    } finally {
      safeUnlink(tempStagePath);
      removeSidecarFiles(tempStagePath);
      safeUnlink(tempBackupPath);
      removeSidecarFiles(tempBackupPath);
      safeUnlink(tempMetaPath);
    }
  });
}

// ============================================================================
// PUBLIC BACKUP, LIST & RESTORE DRILL APIS
// ============================================================================

/**
 * Performs a strictly read-only pre-migration backup of an existing SQLite DB directly via
 * `new Database(sourcePath, { readonly: true, fileMustExist: true })`.
 * NEVER invokes `getDb()`, NEVER creates missing files, and NEVER runs schema migrations.
 */
export async function backupDatabaseReadOnlyPreMigration(
  sourcePath: string,
  destDir: string,
  options?: ReadOnlyPreMigrationBackupOptions
): Promise<CreateSqliteBackupResult> {
  const validatedSource = validatePathAllowedOrTmp(sourcePath, true, "file");
  const validatedDestDir = validatePathAllowedOrTmp(destDir, true, "dir");
  const keep = clampBackupRetention(options?.keep);
  const prune = options?.prune === true;

  return executeVerifiedOnlineBackup({
    sourcePath: validatedSource,
    destDir: validatedDestDir,
    backupKind: "READONLY_PRE_MIGRATION",
    label: options?.label ?? "pre-migration",
    keep,
    prune,
  });
}

/**
 * Performs an online WAL-safe hot SQLite backup of the active database into `<resolvedDataDir>/backups/`,
 * verifies `PRAGMA integrity_check` + `PRAGMA foreign_key_check` + exact per-table row counts + SHA-256,
 * publishes atomically, and ONLY prunes older backups after publication succeeds.
 */
export async function createHotSqliteBackup(
  options?: CreateSqliteBackupOptions
): Promise<CreateSqliteBackupResult> {
  const sourcePath = resolveActiveDbPath(options);
  const backupDir = resolveBackupDir(options);
  const keep = clampBackupRetention(options?.keep);
  const prune = options?.prune !== false;

  return executeVerifiedOnlineBackup({
    sourcePath,
    destDir: backupDir,
    backupKind: "HOT_ONLINE",
    label: options?.label,
    keep,
    prune,
  });
}

/**
 * Lists published SQLite backups in `<resolvedDataDir>/backups/`.
 * Skips incomplete `.tmp` files and symlinks; flags missing, corrupted, or size-mismatched `.meta.json`.
 */
export function listSqliteBackups(options?: SqlitePathOptions): SqliteBackupListEntry[] {
  const backupDir = resolveBackupDir(options);
  if (!fs.existsSync(backupDir)) {
    return [];
  }
  const dirLstat = fs.lstatSync(backupDir);
  if (dirLstat.isSymbolicLink() || !dirLstat.isDirectory()) {
    throw new Error(`[Security Exception] Thư mục sao lưu không hợp lệ: '${backupDir}'.`);
  }
  const realBackupDir = fs.realpathSync(backupDir);

  const entries = fs.readdirSync(backupDir, { withFileTypes: true });
  const results: SqliteBackupListEntry[] = [];

  for (const entry of entries) {
    const name = entry.name;
    // Skip hidden files, incomplete .tmp files, non-.db files, and non-regular files/symlinks
    if (name.startsWith(".") || name.endsWith(".tmp") || !name.endsWith(".db")) {
      continue;
    }
    if (entry.isSymbolicLink() || !entry.isFile()) {
      continue;
    }
    if (!assertBackupFileNameSafe(name).ok) {
      continue;
    }

    const dbPath = path.join(backupDir, name);
    const dbCheck = assertNonSymlinkFileInsideDir(dbPath, realBackupDir);
    if (!dbCheck.ok) {
      continue;
    }

    const metaPath = getBackupMetaFilePath(backupDir, name);
    const issues: string[] = [];
    let metaStatus: SqliteBackupListEntry["metaStatus"] = "OK";
    let metadata: SqliteBackupMetadata | null = null;

    if (!fs.existsSync(metaPath)) {
      metaStatus = "MISSING";
      issues.push("Thiếu tệp kiểm định .meta.json.");
    } else {
      const metaCheck = assertNonSymlinkFileInsideDir(metaPath, realBackupDir);
      if (!metaCheck.ok) {
        metaStatus = "CORRUPT";
        issues.push(metaCheck.error);
      } else {
        try {
          const parsed = JSON.parse(fs.readFileSync(metaPath, "utf8"));
          const validated = validateMetadataObject(parsed, name);
          if (!validated.ok) {
            metaStatus = "CORRUPT";
            issues.push(...validated.issues);
          } else {
            metadata = validated.metadata;
            if (dbCheck.stat.size !== metadata.sizeBytes) {
              metaStatus = "SIZE_MISMATCH";
              issues.push(
                `Kích thước tệp thực tế (${dbCheck.stat.size} bytes) không khớp metadata (${metadata.sizeBytes} bytes).`
              );
            }
          }
        } catch {
          metaStatus = "CORRUPT";
          issues.push("Tệp .meta.json bị hỏng hoặc không thể giải mã JSON.");
        }
      }
    }

    results.push({
      fileName: name,
      sizeBytes: dbCheck.stat.size,
      mtimeMs: dbCheck.stat.mtimeMs,
      metaStatus,
      valid: metaStatus === "OK" && issues.length === 0,
      issues,
      metadata,
    });
  }

  results.sort((a, b) => {
    const aTime = a.metadata ? Date.parse(a.metadata.createdAt) : a.mtimeMs;
    const bTime = b.metadata ? Date.parse(b.metadata.createdAt) : b.mtimeMs;
    if (bTime !== aTime) return bTime - aTime;
    if (b.mtimeMs !== a.mtimeMs) return b.mtimeMs - a.mtimeMs;
    return b.fileName.localeCompare(a.fileName);
  });

  return results;
}

/**
 * Executes an isolated non-destructive restore drill in a fresh `os.tmpdir()` folder:
 * - Rejects path traversal (`..`, slashes, null bytes, symlinks)
 * - Copies the backup into `os.tmpdir()` and checks SHA-256 & byte size against `.meta.json`
 * - Runs `PRAGMA integrity_check` and `PRAGMA foreign_key_check`
 * - Verifies exact table list & per-table row counts against metadata
 * - Cleans up the temp directory in `finally` and NEVER modifies the live database
 */
export async function runSqliteRestoreDrill(
  fileName: string,
  options?: SqlitePathOptions
): Promise<SqliteRestoreDrillResult> {
  const verifiedAt = new Date().toISOString();
  const safeNameCheck = assertBackupFileNameSafe(fileName);
  if (!safeNameCheck.ok) {
    return {
      ok: false,
      fileName: String(fileName ?? ""),
      verifiedAt,
      errorCode: "INVALID_FILENAME",
      error: safeNameCheck.error,
      drillTempDirCleaned: true,
    };
  }

  const backupDir = resolveBackupDir(options);
  if (!fs.existsSync(backupDir)) {
    return {
      ok: false,
      fileName,
      verifiedAt,
      errorCode: "FILE_NOT_FOUND",
      error: "Chưa có thư mục sao lưu cơ sở dữ liệu.",
      drillTempDirCleaned: true,
    };
  }

  const dirLstat = fs.lstatSync(backupDir);
  if (dirLstat.isSymbolicLink() || !dirLstat.isDirectory()) {
    return {
      ok: false,
      fileName,
      verifiedAt,
      errorCode: "SYMLINK_REJECTED",
      error: "[Security Exception] Thư mục sao lưu là symlink hoặc không hợp lệ.",
      drillTempDirCleaned: true,
    };
  }
  const realBackupDir = fs.realpathSync(backupDir);

  const backupPath = path.join(backupDir, fileName);
  const dbFileCheck = assertNonSymlinkFileInsideDir(backupPath, realBackupDir);
  if (!dbFileCheck.ok) {
    return {
      ok: false,
      fileName,
      verifiedAt,
      errorCode: dbFileCheck.code,
      error: dbFileCheck.error,
      drillTempDirCleaned: true,
    };
  }

  const metaPath = getBackupMetaFilePath(backupDir, fileName);
  const metaFileCheck = assertNonSymlinkFileInsideDir(metaPath, realBackupDir);
  if (!metaFileCheck.ok) {
    return {
      ok: false,
      fileName,
      verifiedAt,
      errorCode: metaFileCheck.code === "FILE_NOT_FOUND" ? "META_MISSING" : "SYMLINK_REJECTED",
      error:
        metaFileCheck.code === "FILE_NOT_FOUND"
          ? `Thiếu tệp kiểm định '${path.basename(metaPath)}' cho bản sao lưu '${fileName}'.`
          : metaFileCheck.error,
      drillTempDirCleaned: true,
    };
  }

  let metadata: SqliteBackupMetadata;
  try {
    const parsedMeta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
    const validatedMeta = validateMetadataObject(parsedMeta, fileName);
    if (!validatedMeta.ok) {
      return {
        ok: false,
        fileName,
        verifiedAt,
        errorCode: "META_CORRUPT",
        error: `Tệp kiểm định .meta.json không hợp lệ: ${validatedMeta.issues.join(" ")}`,
        drillTempDirCleaned: true,
      };
    }
    metadata = validatedMeta.metadata;
  } catch {
    return {
      ok: false,
      fileName,
      verifiedAt,
      errorCode: "META_CORRUPT",
      error: `Không thể đọc hoặc giải mã JSON từ tệp kiểm định '${path.basename(metaPath)}'.`,
      drillTempDirCleaned: true,
    };
  }

  let drillDir: string | null = null;
  let drillTempDirCleaned = true;

  try {
    drillDir = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-sqlite-drill-"));
    drillTempDirCleaned = false;
    if (!isDedicatedSubdirOfOsTmpdir(drillDir)) {
      throw new Error("[Security Exception] Thư mục tạm diễn tập không nằm trong os.tmpdir().");
    }

    const drillDbPath = path.join(drillDir, "drill.db");
    fs.copyFileSync(backupPath, drillDbPath);

    const copiedSize = fs.statSync(drillDbPath).size;
    const copiedSha256 = computeFileSha256(drillDbPath);

    if (copiedSize !== metadata.sizeBytes || copiedSha256 !== metadata.sha256) {
      return {
        ok: false,
        fileName,
        verifiedAt,
        errorCode: "SHA256_MISMATCH",
        error: `Sai lệch chữ ký SHA-256 hoặc dung lượng tệp sao lưu '${fileName}' (dữ liệu có thể đã bị sửa hoặc hỏng).`,
        sha256: copiedSha256,
        expectedSha256: metadata.sha256,
        sizeBytes: copiedSize,
        drillTempDirCleaned: true,
      };
    }

    let verified: ReturnType<typeof inspectVerifiedSqliteFile>;
    try {
      verified = inspectVerifiedSqliteFile(drillDbPath);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const errorCode: SqliteRestoreDrillErrorCode = msg.includes("foreign_key_check")
        ? "FOREIGN_KEY_FAILED"
        : "INTEGRITY_FAILED";
      return {
        ok: false,
        fileName,
        verifiedAt,
        errorCode,
        error: msg,
        sha256: copiedSha256,
        expectedSha256: metadata.sha256,
        sizeBytes: copiedSize,
        drillTempDirCleaned: true,
      };
    }

    const tableDiffs: string[] = [];
    const expectedTables = Object.keys(metadata.tables).sort();
    const actualTables = Object.keys(verified.tables).sort();
    const expectedSet = new Set(expectedTables);
    const actualSet = new Set(actualTables);

    for (const t of expectedTables) {
      if (!actualSet.has(t)) {
        tableDiffs.push(`Thiếu bảng '${t}' (kỳ vọng ${metadata.tables[t]} dòng).`);
      } else if (verified.tables[t] !== metadata.tables[t]) {
        tableDiffs.push(
          `Bảng '${t}' lệch số dòng: thực tế=${verified.tables[t]}, metadata=${metadata.tables[t]}.`
        );
      }
    }
    for (const t of actualTables) {
      if (!expectedSet.has(t)) {
        tableDiffs.push(`Phát sinh bảng lạ '${t}' (${verified.tables[t]} dòng) không có trong metadata.`);
      }
    }
    if (verified.tableCount !== metadata.tableCount) {
      tableDiffs.push(`Tổng số bảng lệch: thực tế=${verified.tableCount}, metadata=${metadata.tableCount}.`);
    }
    if (verified.totalRows !== metadata.totalRows) {
      tableDiffs.push(`Tổng số dòng lệch: thực tế=${verified.totalRows}, metadata=${metadata.totalRows}.`);
    }

    if (tableDiffs.length > 0) {
      return {
        ok: false,
        fileName,
        verifiedAt,
        errorCode: "SCHEMA_OR_ROWCOUNT_MISMATCH",
        error: `Bản sao lưu không khớp lược đồ/số dòng với metadata: ${tableDiffs.slice(0, 5).join(" ")}`,
        sha256: copiedSha256,
        expectedSha256: metadata.sha256,
        sizeBytes: copiedSize,
        integrityCheck: verified.integrityCheck,
        foreignKeyViolations: verified.foreignKeyViolations,
        tableCount: verified.tableCount,
        totalRows: verified.totalRows,
        tables: verified.tables,
        tableDiffs,
        drillTempDirCleaned: true,
      };
    }

    return {
      ok: true,
      fileName,
      verifiedAt,
      sha256: copiedSha256,
      expectedSha256: metadata.sha256,
      sizeBytes: copiedSize,
      integrityCheck: verified.integrityCheck,
      foreignKeyViolations: verified.foreignKeyViolations,
      tableCount: verified.tableCount,
      totalRows: verified.totalRows,
      tables: verified.tables,
      drillTempDirCleaned: true,
    };
  } catch (err) {
    return {
      ok: false,
      fileName,
      verifiedAt,
      errorCode: "DRILL_ERROR",
      error: err instanceof Error ? err.message : String(err),
      drillTempDirCleaned: true,
    };
  } finally {
    if (drillDir) {
      try {
        fs.rmSync(drillDir, { recursive: true, force: true });
        drillTempDirCleaned = !fs.existsSync(drillDir);
      } catch {
        drillTempDirCleaned = false;
      }
    }
  }
}

// ============================================================================
// OUTBOUND DISPATCH GUARD (FAIL-CLOSED ANTI-DUPLICATE PROTECTION AFTER RESTORE)
// ============================================================================

function createZeroWatermarks(): OutboundDispatchWatermarks {
  return {
    emailAuditMaxId: 0,
    emailAuditCount: 0,
    emailLastDispatchedAt: null,
    formSubmissionMaxId: 0,
    formSubmissionCount: 0,
    formLastSubmittedAt: null,
  };
}

function isNonNegativeSafeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && Number.isSafeInteger(value) && value >= 0;
}

function isValidNullableIso(value: unknown): value is string | null {
  if (value === null) return true;
  return typeof value === "string" && value.trim().length > 0 && !Number.isNaN(Date.parse(value));
}

function validateGuardState(raw: unknown): OutboundDispatchGuardState | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (obj.schemaVersion !== 1) return null;
  if (typeof obj.locked !== "boolean") return null;
  if (obj.lockReason !== null && typeof obj.lockReason !== "string") return null;
  if (!isValidNullableIso(obj.lockedAt)) return null;
  if (obj.restoredFromBackup !== null && typeof obj.restoredFromBackup !== "string") return null;
  if (!isValidNullableIso(obj.reconciledAt)) return null;
  if (obj.reconciledBy !== null && typeof obj.reconciledBy !== "string") return null;
  if (typeof obj.updatedAt !== "string" || Number.isNaN(Date.parse(obj.updatedAt))) return null;

  const wm = obj.watermarks as Record<string, unknown> | undefined;
  if (!wm || typeof wm !== "object" || Array.isArray(wm)) return null;
  if (
    !isNonNegativeSafeInt(wm.emailAuditMaxId) ||
    !isNonNegativeSafeInt(wm.emailAuditCount) ||
    !isValidNullableIso(wm.emailLastDispatchedAt) ||
    !isNonNegativeSafeInt(wm.formSubmissionMaxId) ||
    !isNonNegativeSafeInt(wm.formSubmissionCount) ||
    !isValidNullableIso(wm.formLastSubmittedAt)
  ) {
    return null;
  }

  return {
    schemaVersion: 1,
    locked: obj.locked,
    lockReason: obj.lockReason,
    lockedAt: obj.lockedAt,
    restoredFromBackup: obj.restoredFromBackup,
    reconciledAt: obj.reconciledAt,
    reconciledBy: obj.reconciledBy,
    updatedAt: obj.updatedAt,
    watermarks: {
      emailAuditMaxId: wm.emailAuditMaxId,
      emailAuditCount: wm.emailAuditCount,
      emailLastDispatchedAt: wm.emailLastDispatchedAt,
      formSubmissionMaxId: wm.formSubmissionMaxId,
      formSubmissionCount: wm.formSubmissionCount,
      formLastSubmittedAt: wm.formLastSubmittedAt,
    },
  };
}

function writeGuardStateAtomic(filePath: string, state: OutboundDispatchGuardState): void {
  const safeFilePath = validatePathAllowedOrTmp(filePath, true, "file");
  const configDir = validatePathAllowedOrTmp(path.dirname(safeFilePath), true, "dir");
  if (!fs.existsSync(configDir)) {
    fs.mkdirSync(configDir, { recursive: true });
  }
  const dirLstat = fs.lstatSync(configDir);
  if (dirLstat.isSymbolicLink() || !dirLstat.isDirectory()) {
    throw new Error(`[Security Exception] Thư mục cấu hình guard không hợp lệ: '${configDir}'.`);
  }
  if (fs.existsSync(safeFilePath) && fs.lstatSync(safeFilePath).isSymbolicLink()) {
    throw new Error(`[Security Exception] Từ chối ghi lên symlink: '${safeFilePath}'.`);
  }

  const nonce = `${process.pid}-${crypto.randomBytes(6).toString("hex")}`;
  const tempPath = validatePathAllowedOrTmp(
    path.join(configDir, `outbound_dispatch_guard.${nonce}.tmp`),
    true,
    "file"
  );
  try {
    fs.writeFileSync(tempPath, JSON.stringify(state, null, 2) + "\n", "utf8");
    fs.renameSync(tempPath, safeFilePath);
  } finally {
    safeUnlink(tempPath);
  }
}

function maxIsoTimestamp(a: string | null, b: string | null): string | null {
  if (!a) return b;
  if (!b) return a;
  const aMs = Date.parse(a);
  const bMs = Date.parse(b);
  if (Number.isNaN(aMs)) return b;
  if (Number.isNaN(bMs)) return a;
  return bMs >= aMs ? b : a;
}

function mergeWatermarksMonotonic(
  current: OutboundDispatchWatermarks,
  incoming?: OutboundDispatchWatermarkInput
): OutboundDispatchWatermarks {
  if (!incoming) return { ...current };
  const nextEmailMaxId =
    incoming.emailAuditMaxId !== undefined ? incoming.emailAuditMaxId : current.emailAuditMaxId;
  const nextEmailCount =
    incoming.emailAuditCount !== undefined ? incoming.emailAuditCount : current.emailAuditCount;
  const nextFormMaxId =
    incoming.formSubmissionMaxId !== undefined
      ? incoming.formSubmissionMaxId
      : current.formSubmissionMaxId;
  const nextFormCount =
    incoming.formSubmissionCount !== undefined
      ? incoming.formSubmissionCount
      : current.formSubmissionCount;

  if (
    !isNonNegativeSafeInt(nextEmailMaxId) ||
    !isNonNegativeSafeInt(nextEmailCount) ||
    !isNonNegativeSafeInt(nextFormMaxId) ||
    !isNonNegativeSafeInt(nextFormCount)
  ) {
    throw new Error("Mốc đối chiếu outbound_dispatch_guard phải là số nguyên không âm hợp lệ.");
  }

  const incomingEmailTs =
    incoming.emailLastDispatchedAt !== undefined ? incoming.emailLastDispatchedAt : null;
  const incomingFormTs =
    incoming.formLastSubmittedAt !== undefined ? incoming.formLastSubmittedAt : null;
  if (!isValidNullableIso(incomingEmailTs) || !isValidNullableIso(incomingFormTs)) {
    throw new Error("Mốc thời gian outbound_dispatch_guard không phải chuỗi ISO hợp lệ.");
  }

  return {
    emailAuditMaxId: Math.max(current.emailAuditMaxId, nextEmailMaxId),
    emailAuditCount: Math.max(current.emailAuditCount, nextEmailCount),
    emailLastDispatchedAt: maxIsoTimestamp(current.emailLastDispatchedAt, incomingEmailTs),
    formSubmissionMaxId: Math.max(current.formSubmissionMaxId, nextFormMaxId),
    formSubmissionCount: Math.max(current.formSubmissionCount, nextFormCount),
    formLastSubmittedAt: maxIsoTimestamp(current.formLastSubmittedAt, incomingFormTs),
  };
}

/**
 * Reads `<resolvedDataDir>/config/outbound_dispatch_guard.json` without mutating disk.
 * Reports `OK`, `MISSING`, or `CORRUPT` (never silently falls back on corruption!).
 */
export function readOutboundDispatchGuard(
  options?: SqlitePathOptions
): OutboundDispatchGuardReadResult {
  const filePath = resolveOutboundDispatchGuardPath(options);
  let lstat: fs.Stats;
  try {
    lstat = fs.lstatSync(filePath);
  } catch (err: any) {
    if (err?.code === "ENOENT") {
      return { status: "MISSING", filePath, state: null };
    }
    return {
      status: "CORRUPT",
      filePath,
      state: null,
      error: `Không đọc được tệp guard: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  if (lstat.isSymbolicLink() || !lstat.isFile()) {
    return {
      status: "CORRUPT",
      filePath,
      state: null,
      error: "[Security Exception] Tệp outbound_dispatch_guard.json là symlink hoặc không hợp lệ.",
    };
  }

  try {
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw);
    const validated = validateGuardState(parsed);
    if (!validated) {
      return {
        status: "CORRUPT",
        filePath,
        state: null,
        error: "Cấu trúc outbound_dispatch_guard.json không hợp lệ hoặc thiếu trường bắt buộc.",
      };
    }
    return { status: "OK", filePath, state: validated };
  } catch {
    return {
      status: "CORRUPT",
      filePath,
      state: null,
      error: "Không thể giải mã JSON từ outbound_dispatch_guard.json.",
    };
  }
}

/**
 * Explicitly initializes `<resolvedDataDir>/config/outbound_dispatch_guard.json` for a fresh
 * installation or first-time setup.
 *
 * Refuses to overwrite an existing or corrupted guard file (fail-closed) and ensures initial
 * watermarks are never lower than actual live DB outbound history.
 */
export function initializeOutboundDispatchGuard(
  params: {
    initializedBy: string;
    confirmInitialized: true;
    watermarks?: OutboundDispatchWatermarkInput;
  },
  options?: SqlitePathOptions
): OutboundDispatchGuardState {
  if (params.confirmInitialized !== true) {
    throw new Error("Cần xác nhận confirmInitialized=true để khởi tạo outbound_dispatch_guard.json.");
  }
  const operator = String(params.initializedBy || "").trim();
  if (!operator) {
    throw new Error("Cần ghi rõ người khởi tạo (initializedBy).");
  }

  const current = readOutboundDispatchGuard(options);
  if (current.status === "CORRUPT") {
    throw new OutboundDispatchLockedError(
      "CORRUPT",
      `Không thể khởi tạo vì tệp outbound_dispatch_guard.json đang bị hỏng: ${current.error || "corrupt"}. Cần đối chiếu thủ công bằng reconcileAndUnlockOutboundDispatch(...).`
    );
  }
  if (current.status === "OK" && current.state) {
    throw new Error(
      "Tệp outbound_dispatch_guard.json đã tồn tại — dùng recordOutboundDispatchWatermark(...) để cập nhật mốc tăng dần hoặc reconcileAndUnlockOutboundDispatch(...) để đối chiếu mở khóa."
    );
  }

  const nowIso = new Date().toISOString();
  const liveDbWatermarks = readDbOutboundWatermarksReadOnly(options);
  const nextWatermarks = mergeWatermarksMonotonic(liveDbWatermarks, params.watermarks);

  const nextState: OutboundDispatchGuardState = {
    schemaVersion: 1,
    locked: false,
    lockReason: null,
    lockedAt: null,
    restoredFromBackup: null,
    reconciledAt: nowIso,
    reconciledBy: operator,
    updatedAt: nowIso,
    watermarks: nextWatermarks,
  };

  writeGuardStateAtomic(current.filePath, nextState);
  return nextState;
}

/**
 * Atomically records monotonic outbound dispatch watermarks (Email SMTP + Google Form).
 *
 * P2-11a: Strictly fails closed when `outbound_dispatch_guard.json` is MISSING or CORRUPT
 * (never silently creates an unlocked guard file without explicit initialization), and preserves
 * any active restore lock.
 */
export function recordOutboundDispatchWatermark(
  incoming: OutboundDispatchWatermarkInput,
  options?: SqlitePathOptions
): OutboundDispatchGuardState {
  const current = readOutboundDispatchGuard(options);
  if (current.status === "CORRUPT") {
    throw new OutboundDispatchLockedError(
      "CORRUPT",
      `Không thể cập nhật mốc vì tệp outbound_dispatch_guard.json đang bị hỏng: ${current.error || "corrupt"}. Cần đối chiếu thủ công trước khi mở khóa.`
    );
  }
  if (current.status === "MISSING" || !current.state) {
    throw new OutboundDispatchLockedError(
      "MISSING",
      "Không thể ghi nhận mốc vì thiếu tệp outbound_dispatch_guard.json (fail-closed) — cần khởi tạo tường minh bằng initializeOutboundDispatchGuard(...) hoặc đối chiếu thủ công trước khi gửi."
    );
  }

  const nowIso = new Date().toISOString();
  const nextState: OutboundDispatchGuardState = {
    ...current.state,
    updatedAt: nowIso,
    watermarks: mergeWatermarksMonotonic(current.state.watermarks, incoming),
  };

  writeGuardStateAtomic(current.filePath, nextState);
  return nextState;
}

/**
 * Engages a hard fail-closed lock on all outbound Email & Google Form dispatch (e.g. during/after DB restore).
 * Preserves existing high-water marks when readable.
 */
export function lockOutboundDispatchForRestore(
  params: {
    reason: string;
    restoredFromBackup?: string | null;
    watermarks?: OutboundDispatchWatermarkInput;
  },
  options?: SqlitePathOptions
): OutboundDispatchGuardState {
  const current = readOutboundDispatchGuard(options);
  const nowIso = new Date().toISOString();
  const baseWatermarks = current.state?.watermarks ?? createZeroWatermarks();
  const cleanReason = String(params.reason || "").trim() || "Khóa an toàn sau khôi phục cơ sở dữ liệu.";
  const reasonWithNote =
    current.status === "CORRUPT"
      ? `${cleanReason} (Phát hiện tệp guard cũ bị hỏng trước khi khóa)`
      : cleanReason;

  const nextState: OutboundDispatchGuardState = {
    schemaVersion: 1,
    locked: true,
    lockReason: reasonWithNote,
    lockedAt: nowIso,
    restoredFromBackup: params.restoredFromBackup ?? current.state?.restoredFromBackup ?? null,
    reconciledAt: null,
    reconciledBy: null,
    updatedAt: nowIso,
    watermarks: mergeWatermarksMonotonic(baseWatermarks, params.watermarks),
  };

  writeGuardStateAtomic(current.filePath, nextState);
  return nextState;
}

/**
 * Explicitly reconciles and unlocks outbound dispatch after manual operator verification.
 *
 * P2-11b: Preserves monotonic high-water marks (`Math.max(existing, liveDb, provided)`) and REJECTS
 * any watermark regression (e.g. `5 -> 1`) unless the caller explicitly provides:
 *   - `allowWatermarkRegressionReset: true`
 *   - `confirmDbWatermarkReconciliation: true`
 *   - non-empty `regressionResetReason`
 * AND the target watermarks are `>=` the actual read-only live DB watermarks.
 */
export function reconcileAndUnlockOutboundDispatch(
  params: {
    reconciledBy: string;
    confirmReconciled: true;
    watermarks: OutboundDispatchWatermarkInput;
    allowWatermarkRegressionReset?: boolean;
    confirmDbWatermarkReconciliation?: boolean;
    regressionResetReason?: string;
  },
  options?: SqlitePathOptions
): OutboundDispatchGuardState {
  if (params.confirmReconciled !== true) {
    throw new Error("Cần xác nhận confirmReconciled=true sau khi đã đối chiếu thủ công.");
  }
  const operator = String(params.reconciledBy || "").trim();
  if (!operator) {
    throw new Error("Cần ghi rõ người xác nhận đối chiếu (reconciledBy).");
  }

  // Strictly validate incoming watermark field types/bounds before reading or mutating state
  const validatedIncoming = mergeWatermarksMonotonic(createZeroWatermarks(), params.watermarks);

  const current = readOutboundDispatchGuard(options);
  const existingWm = current.state?.watermarks ?? null;
  const liveDbWm = readDbOutboundWatermarksReadOnly(options);
  const nowIso = new Date().toISOString();

  // Detect any explicit numeric regression against existing guard high-water marks
  const regressionFields: string[] = [];
  if (existingWm) {
    if (
      params.watermarks.emailAuditMaxId !== undefined &&
      params.watermarks.emailAuditMaxId < existingWm.emailAuditMaxId
    ) {
      regressionFields.push(
        `emailAuditMaxId: ${existingWm.emailAuditMaxId} -> ${params.watermarks.emailAuditMaxId}`
      );
    }
    if (
      params.watermarks.emailAuditCount !== undefined &&
      params.watermarks.emailAuditCount < existingWm.emailAuditCount
    ) {
      regressionFields.push(
        `emailAuditCount: ${existingWm.emailAuditCount} -> ${params.watermarks.emailAuditCount}`
      );
    }
    if (
      params.watermarks.formSubmissionMaxId !== undefined &&
      params.watermarks.formSubmissionMaxId < existingWm.formSubmissionMaxId
    ) {
      regressionFields.push(
        `formSubmissionMaxId: ${existingWm.formSubmissionMaxId} -> ${params.watermarks.formSubmissionMaxId}`
      );
    }
    if (
      params.watermarks.formSubmissionCount !== undefined &&
      params.watermarks.formSubmissionCount < existingWm.formSubmissionCount
    ) {
      regressionFields.push(
        `formSubmissionCount: ${existingWm.formSubmissionCount} -> ${params.watermarks.formSubmissionCount}`
      );
    }
  }

  let nextWatermarks: OutboundDispatchWatermarks;

  if (regressionFields.length > 0) {
    const resetReason = String(params.regressionResetReason || "").trim();
    if (
      params.allowWatermarkRegressionReset !== true ||
      params.confirmDbWatermarkReconciliation !== true ||
      !resetReason
    ) {
      throw new OutboundDispatchLockedError(
        "WATERMARK_LAG",
        `Từ chối hạ mốc đối chiếu khi mở khóa (${regressionFields.join("; ")}) — giữ nguyên khóa để chống gửi trùng. Chỉ được hạ mốc khi xác nhận rõ allowWatermarkRegressionReset=true, confirmDbWatermarkReconciliation=true và lý do đối chiếu DB.`,
        regressionFields
      );
    }

    // Even under explicit reset, preserve omitted fields from existingWm and refuse dropping below actual live DB rows!
    const candidateReset: OutboundDispatchWatermarks = {
      emailAuditMaxId:
        params.watermarks.emailAuditMaxId ?? existingWm?.emailAuditMaxId ?? 0,
      emailAuditCount:
        params.watermarks.emailAuditCount ?? existingWm?.emailAuditCount ?? 0,
      emailLastDispatchedAt:
        params.watermarks.emailLastDispatchedAt !== undefined
          ? validatedIncoming.emailLastDispatchedAt
          : (existingWm?.emailLastDispatchedAt ?? null),
      formSubmissionMaxId:
        params.watermarks.formSubmissionMaxId ?? existingWm?.formSubmissionMaxId ?? 0,
      formSubmissionCount:
        params.watermarks.formSubmissionCount ?? existingWm?.formSubmissionCount ?? 0,
      formLastSubmittedAt:
        params.watermarks.formLastSubmittedAt !== undefined
          ? validatedIncoming.formLastSubmittedAt
          : (existingWm?.formLastSubmittedAt ?? null),
    };

    const belowDbIssues: string[] = [];
    if (candidateReset.emailAuditMaxId < liveDbWm.emailAuditMaxId) {
      belowDbIssues.push(
        `emailAuditMaxId (${candidateReset.emailAuditMaxId}) < DB hiện tại (${liveDbWm.emailAuditMaxId})`
      );
    }
    if (candidateReset.emailAuditCount < liveDbWm.emailAuditCount) {
      belowDbIssues.push(
        `emailAuditCount (${candidateReset.emailAuditCount}) < DB hiện tại (${liveDbWm.emailAuditCount})`
      );
    }
    if (candidateReset.formSubmissionMaxId < liveDbWm.formSubmissionMaxId) {
      belowDbIssues.push(
        `formSubmissionMaxId (${candidateReset.formSubmissionMaxId}) < DB hiện tại (${liveDbWm.formSubmissionMaxId})`
      );
    }
    if (candidateReset.formSubmissionCount < liveDbWm.formSubmissionCount) {
      belowDbIssues.push(
        `formSubmissionCount (${candidateReset.formSubmissionCount}) < DB hiện tại (${liveDbWm.formSubmissionCount})`
      );
    }
    if (belowDbIssues.length > 0) {
      throw new OutboundDispatchLockedError(
        "WATERMARK_LAG",
        `Từ chối đặt lại mốc thấp hơn dữ liệu thực tế trong DB hiện tại (${belowDbIssues.join("; ")}).`,
        belowDbIssues
      );
    }

    nextWatermarks = candidateReset;
  } else {
    // Normal monotonic reconciliation: preserve Math.max(existing, liveDb, provided)
    const baseline = existingWm
      ? mergeWatermarksMonotonic(existingWm, liveDbWm)
      : liveDbWm;
    nextWatermarks = mergeWatermarksMonotonic(baseline, params.watermarks);
  }

  const nextState: OutboundDispatchGuardState = {
    schemaVersion: 1,
    locked: false,
    lockReason: null,
    lockedAt: null,
    restoredFromBackup: null,
    reconciledAt: nowIso,
    reconciledBy: operator,
    updatedAt: nowIso,
    watermarks: nextWatermarks,
  };

  writeGuardStateAtomic(current.filePath, nextState);
  return nextState;
}

/**
 * Reads current outbound dispatch watermarks directly from the active SQLite DB in strict read-only mode
 * (returns zeroes cleanly if the DB file or outbound audit tables do not exist yet; NEVER calls `getDb()`
 * and NEVER creates absent `-wal`/`-shm` sidecars on quiescent WAL DBs).
 */
export function readDbOutboundWatermarksReadOnly(
  options?: SqlitePathOptions
): OutboundDispatchWatermarks {
  const dbPath = resolveActiveDbPath(options);
  const out = createZeroWatermarks();
  if (!fs.existsSync(dbPath)) {
    return out;
  }
  const lstat = fs.lstatSync(dbPath);
  if (lstat.isSymbolicLink() || !lstat.isFile()) {
    throw new Error(`[Security Exception] Cơ sở dữ liệu không hợp lệ: '${path.basename(dbPath)}'.`);
  }

  const hasSidecars = fs.existsSync(`${dbPath}-wal`) || fs.existsSync(`${dbPath}-shm`);
  let db: Database.Database | null = null;
  try {
    if (!hasSidecars) {
      // Read quiescent DB strictly via in-memory Buffer so SQLite never creates -wal/-shm sidecars on disk.
      const rawBuf = Buffer.from(fs.readFileSync(dbPath));
      if (
        rawBuf.length >= 100 &&
        rawBuf.subarray(0, 16).toString("ascii") === "SQLite format 3\0" &&
        rawBuf[18] === 2 &&
        rawBuf[19] === 2
      ) {
        rawBuf[18] = 1;
        rawBuf[19] = 1;
      }
      db = new Database(rawBuf);
    } else {
      db = new Database(dbPath, { readonly: true, fileMustExist: true, timeout: 5000 });
    }

    const tableSet = new Set(
      (
        db
          .prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`)
          .all() as Array<{ name: string }>
      ).map((r) => r.name)
    );

    if (tableSet.has("admin_email_audit_logs")) {
      const row = db
        .prepare(
          `SELECT COUNT(*) AS cnt, COALESCE(MAX(rowid), 0) AS maxRowId FROM "admin_email_audit_logs"`
        )
        .get() as { cnt: number; maxRowId: number };
      out.emailAuditCount = Number(row?.cnt ?? 0);
      out.emailAuditMaxId = Number(row?.maxRowId ?? 0);
    }

    if (tableSet.has("google_form_submissions")) {
      const gfCols = new Set(
        (
          db
            .prepare(`PRAGMA table_info("google_form_submissions")`)
            .all() as Array<{ name: string }>
        ).map((c) => c.name)
      );
      if (gfCols.has("executionMode") && gfCols.has("status")) {
        const row = db
          .prepare(
            `SELECT COUNT(*) AS cnt, COALESCE(MAX(rowid), 0) AS maxRowId
             FROM "google_form_submissions"
             WHERE executionMode = 'production'
               AND status IN ('SUBMITTING', 'SUCCESS', 'UNKNOWN')`
          )
          .get() as { cnt: number; maxRowId: number };
        out.formSubmissionCount = Number(row?.cnt ?? 0);
        out.formSubmissionMaxId = Number(row?.maxRowId ?? 0);
      } else {
        const row = db
          .prepare(
            `SELECT COUNT(*) AS cnt, COALESCE(MAX(rowid), 0) AS maxRowId FROM "google_form_submissions"`
          )
          .get() as { cnt: number; maxRowId: number };
        out.formSubmissionCount = Number(row?.cnt ?? 0);
        out.formSubmissionMaxId = Number(row?.maxRowId ?? 0);
      }
    }

    return out;
  } finally {
    if (db) {
      try {
        db.close();
      } catch {
        // ignore close error
      }
    }
  }
}

function normalizeDbWatermarksInput(
  input?: OutboundDispatchWatermarkInput,
  options?: SqlitePathOptions
): { ok: true; watermarks: OutboundDispatchWatermarks } | { ok: false; error: string } {
  const base = input ? createZeroWatermarks() : readDbOutboundWatermarksReadOnly(options);
  if (!input) {
    return { ok: true, watermarks: base };
  }
  const emailAuditMaxId = input.emailAuditMaxId ?? 0;
  const emailAuditCount = input.emailAuditCount ?? 0;
  const formSubmissionMaxId = input.formSubmissionMaxId ?? 0;
  const formSubmissionCount = input.formSubmissionCount ?? 0;
  const emailLastDispatchedAt = input.emailLastDispatchedAt ?? null;
  const formLastSubmittedAt = input.formLastSubmittedAt ?? null;

  if (
    !isNonNegativeSafeInt(emailAuditMaxId) ||
    !isNonNegativeSafeInt(emailAuditCount) ||
    !isNonNegativeSafeInt(formSubmissionMaxId) ||
    !isNonNegativeSafeInt(formSubmissionCount) ||
    !isValidNullableIso(emailLastDispatchedAt) ||
    !isValidNullableIso(formLastSubmittedAt)
  ) {
    return {
      ok: false,
      error: "Mốc dữ liệu hiện tại của DB không hợp lệ (fail-closed).",
    };
  }

  return {
    ok: true,
    watermarks: {
      emailAuditMaxId,
      emailAuditCount,
      emailLastDispatchedAt,
      formSubmissionMaxId,
      formSubmissionCount,
      formLastSubmittedAt,
    },
  };
}

/**
 * Non-throwing check of the outbound dispatch guard against current DB watermarks.
 * Strictly fail-closed when guard file is MISSING, CORRUPT, LOCKED, or when DB watermarks lag behind guard.
 */
export function checkOutboundDispatchGuard(
  dbWatermarksInput?: OutboundDispatchWatermarkInput,
  options?: SqlitePathOptions
): OutboundDispatchGuardCheckResult {
  const guardRead = readOutboundDispatchGuard(options);
  const parsedDb = normalizeDbWatermarksInput(dbWatermarksInput, options);

  if (!parsedDb.ok) {
    return {
      allowed: false,
      status: "INVALID_DB_WATERMARKS",
      reason: parsedDb.error,
      filePath: guardRead.filePath,
      state: guardRead.state,
      dbWatermarks: createZeroWatermarks(),
      lagDetails: [parsedDb.error],
    };
  }

  const dbWm = parsedDb.watermarks;

  if (guardRead.status === "CORRUPT") {
    return {
      allowed: false,
      status: "CORRUPT",
      reason:
        guardRead.error ||
        "Tệp bảo vệ chống gửi trùng outbound_dispatch_guard.json bị hỏng — đã khóa toàn bộ gửi Email và nộp Form.",
      filePath: guardRead.filePath,
      state: null,
      dbWatermarks: dbWm,
      lagDetails: ["outbound_dispatch_guard.json bị hỏng"],
    };
  }

  if (guardRead.status === "MISSING" || !guardRead.state) {
    return {
      allowed: false,
      status: "MISSING",
      reason:
        "Thiếu tệp đối chiếu outbound_dispatch_guard.json — khóa gửi Email và nộp Form theo chế độ an toàn (fail-closed) cho tới khi đối chiếu và khởi tạo mốc.",
      filePath: guardRead.filePath,
      state: null,
      dbWatermarks: dbWm,
      lagDetails: ["Thiếu tệp outbound_dispatch_guard.json"],
    };
  }

  if (guardRead.state.locked) {
    return {
      allowed: false,
      status: "LOCKED",
      reason:
        guardRead.state.lockReason ||
        "Đang bật khóa khôi phục dữ liệu — khóa toàn bộ gửi Email và nộp Form cho tới khi đối chiếu thủ công.",
      filePath: guardRead.filePath,
      state: guardRead.state,
      dbWatermarks: dbWm,
      lagDetails: [guardRead.state.lockReason || "Khóa khôi phục đang bật"],
    };
  }

  const gWm = guardRead.state.watermarks;
  const lagDetails: string[] = [];
  if (dbWm.emailAuditMaxId < gWm.emailAuditMaxId) {
    lagDetails.push(
      `DB emailAuditMaxId (${dbWm.emailAuditMaxId}) < guard (${gWm.emailAuditMaxId})`
    );
  }
  if (dbWm.emailAuditCount < gWm.emailAuditCount) {
    lagDetails.push(
      `DB emailAuditCount (${dbWm.emailAuditCount}) < guard (${gWm.emailAuditCount})`
    );
  }
  if (dbWm.formSubmissionMaxId < gWm.formSubmissionMaxId) {
    lagDetails.push(
      `DB formSubmissionMaxId (${dbWm.formSubmissionMaxId}) < guard (${gWm.formSubmissionMaxId})`
    );
  }
  if (dbWm.formSubmissionCount < gWm.formSubmissionCount) {
    lagDetails.push(
      `DB formSubmissionCount (${dbWm.formSubmissionCount}) < guard (${gWm.formSubmissionCount})`
    );
  }

  if (lagDetails.length > 0) {
    return {
      allowed: false,
      status: "WATERMARK_LAG",
      reason: `Phát hiện cơ sở dữ liệu lùi mốc so với outbound_dispatch_guard.json (${lagDetails.join("; ")}) — khóa toàn bộ gửi Email và nộp Form để chống gửi trùng.`,
      filePath: guardRead.filePath,
      state: guardRead.state,
      dbWatermarks: dbWm,
      lagDetails,
    };
  }

  return {
    allowed: true,
    status: "ALLOWED",
    reason: "Mốc đối chiếu outbound_dispatch_guard hợp lệ và khớp với cơ sở dữ liệu.",
    filePath: guardRead.filePath,
    state: guardRead.state,
    dbWatermarks: dbWm,
    lagDetails: [],
  };
}

/**
 * Asserts that outbound Email / Google Form dispatch is allowed.
 * Throws `OutboundDispatchLockedError` (fail-closed) if guard file is missing, corrupted, locked,
 * or if the current DB watermarks lag behind the persisted guard watermarks.
 */
export function assertOutboundDispatchAllowed(
  dbWatermarksInput?: OutboundDispatchWatermarkInput,
  options?: SqlitePathOptions
): OutboundDispatchGuardState {
  const check = checkOutboundDispatchGuard(dbWatermarksInput, options);
  if (!check.allowed || !check.state) {
    throw new OutboundDispatchLockedError(check.status, check.reason, check.lagDetails);
  }
  return check.state;
}
