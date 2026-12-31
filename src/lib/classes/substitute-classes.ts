import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { config } from "../config";
import { resolveConfigDir } from "../db/json-config";
import { resolveLmsTokenFilePath } from "../lms/lms-http-client";
import { assertPathAllowed } from "../security/path-allowlist";

export type TeacherClassRole = "MAIN" | "SUBSTITUTE" | "TRANSFERRED_OUT";

export const DASHBOARD_HANDOVER_GRACE_DAYS = 7;
const HANDOVER_ONE_DAY_MS = 24 * 60 * 60 * 1000;

export interface ActiveTeacherAccountIdentity {
  /** Stable canonical owner key (NEVER derived from session list!) */
  ownerKey: string;
  /** All canonical aliases belonging to this active account (for matching across token expiry) */
  aliases: string[];
  userId?: string;
  email?: string;
  username?: string;
}

export interface SubstituteClassEntry {
  classCode: string;
  role?: TeacherClassRole;
  isSubstitute: boolean;
  isTransferredOut?: boolean;
  source: "AUTO" | "MANUAL";
  verificationTier?: "STRONG_V2" | "LEGACY_AUTO";
  ownershipRevoked?: boolean;
  mainTeacherName?: string;
  substituteSessions: number[];
  myScheduledSessions?: number[];
  otherTeacherBySession?: Record<string, string>;
  transferredAfterSession?: number;
  transferredAt?: string | null;
  dismissed?: boolean;
  dismissedAt?: string | null;
  archived?: boolean;
  archivedAt?: string | null;
  ownerAccountKey?: string;
  accountAliases?: string[];
  /** Runtime-only flag: true when entry came from a legacy unowned top-level record (never auto-claimed on read) */
  isLegacyUnowned?: boolean;
  updatedAt: string;
}

export interface SubstituteClassStoreInspection {
  activeIdentity: ActiveTeacherAccountIdentity;
  matchedBucketOwnerKey: string | null;
  activeEntry: SubstituteClassEntry | null;
  legacyUnownedEntry: SubstituteClassEntry | null;
  hasOtherAccountEntryForClass: boolean;
  hasAnyOtherAccountInSubstituteStore: boolean;
  isAmbiguousMatch: boolean;
}

export interface TeacherVerifiedClassesInspection {
  activeIdentity: ActiveTeacherAccountIdentity;
  matchedBucketOwnerKey: string | null;
  isVerifiedForActiveAccount: boolean;
  isV2VerifiedForActiveAccount: boolean;
  activeHasLmsRefresh: boolean;
  activeVerifiedSchemaVersion: number;
  activeLmsTeacherIds: string[];
  otherAccountLmsTeacherIds: string[];
  hasAnyOtherAccountInVerifiedStore: boolean;
  activeVerifiedClassCodes: string[];
  activeV2VerifiedClassCodes: string[];
  isAmbiguousMatch: boolean;
}

export interface SubstituteDetectionResult {
  role: TeacherClassRole;
  isSubstitute: boolean;
  isTransferredOut: boolean;
  mainTeacherName: string;
  substituteSessions: number[];
  myScheduledSessions: number[];
  otherTeacherBySession: Record<string, string>;
  transferredAfterSession?: number;
  hasScheduleContext: boolean;
  mySessionCount: number;
  otherOnlySessionCount: number;
  totalTeacherAnnotatedSessions: number;
}

const SUBSTITUTE_CLASSES_FILENAME = "substitute_classes.json";
const TEACHER_VERIFIED_CLASSES_FILENAME = "teacher_verified_classes.json";
const SAFE_CLASS_CODE_REGEX = /^[A-Z0-9][A-Z0-9_-]{1,63}$/;
const STARTUP_TEACHER_RAW = String(
  config.lmsUsername || config.teachingUsername || ""
)
  .trim()
  .toLowerCase();

export function isValidSubstituteClassCode(raw: unknown): boolean {
  const code = String(raw ?? "").trim().toUpperCase();
  return Boolean(code && SAFE_CLASS_CODE_REGEX.test(code));
}

function normalizeClassCode(raw: unknown): string {
  return String(raw ?? "").trim().toUpperCase();
}

export function normalizeTeacherUsername(raw: unknown): string {
  const str = String(raw ?? "").trim().toLowerCase();
  if (!str) return "";
  const atIdx = str.indexOf("@");
  return (atIdx >= 0 ? str.slice(0, atIdx) : str).trim();
}

/**
 * Compares two teacher identifiers (email or bare username).
 * When BOTH sides carry `@`, compares full lowercase email strictly so
 * `quang@mindx.edu.vn` NEVER matches `quang@other.vn`.
 */
export function matchesTeacherIdentifierStrict(
  rawCandidate: unknown,
  rawCurrent: unknown
): boolean {
  const candRaw = String(rawCandidate ?? "").trim().toLowerCase();
  const curRaw = String(rawCurrent ?? "").trim().toLowerCase();
  if (!candRaw || !curRaw) return false;
  if (candRaw.includes("@") && curRaw.includes("@")) {
    return candRaw === curRaw;
  }
  const candNorm = normalizeTeacherUsername(candRaw);
  const curNorm = normalizeTeacherUsername(curRaw);
  return Boolean(candNorm && curNorm && candNorm === curNorm);
}

export interface StrictTeacherRecordMatchParams {
  /** LMS `teacher.id` on the candidate record (NEVER account/Firebase `userId`) */
  candidateTeacherId?: string | null;
  candidateEmail?: string | null;
  candidateUsername?: string | null;
  /** Active teacher's LMS `teacher.id` from `teacherByUserId` / schedule (NEVER `userId`) */
  currentTeacherId?: string | null;
  /** Known LMS `teacher.id`s previously confirmed for the active account */
  currentTeacherIds?: readonly string[] | null;
  currentEmail?: string | null;
  currentUsername?: string | null;
  /** Known LMS `teacher.id`s confirmed for OTHER accounts on this machine */
  otherAccountTeacherIds?: ReadonlySet<string> | readonly string[] | null;
  /** True on multi-account machines or when verifying an unverified/conflicting class */
  hasMultiAccountOrConflictContext?: boolean;
  /**
   * Default `true`: rejects bare-username-only match when candidate carries a `candidateTeacherId`
   * while `currentTeacherId`/`currentTeacherIds` is unknown or unmatched.
   */
  rejectBareUsernameWhenCandidateHasUnmatchedId?: boolean;
}

/**
 * Shared strict teacher matcher used across `classTeachers`, `slots[].teachers`,
 * `slots[].teacherAttendance`, `detectSubstituteFromLmsSlots`, and `sync-class.ts`.
 *
 * Strictly separates `teacher.id` (`lmsTeacherId`) from account `userId`.
 * Evaluates strong conflicts FIRST (any conflict immediately returns `false`, with ZERO fallback
 * to bare username), then strong positive matches (`teacher.id` or full `@` email), and only
 * allows bare-username fallback in conflict-free single-teacher contexts.
 */
export function matchesActiveTeacherRecordStrict(
  params: StrictTeacherRecordMatchParams
): boolean {
  const candId = String(params.candidateTeacherId ?? "").trim();
  const candEmailRaw = String(params.candidateEmail ?? "").trim().toLowerCase();
  const candUserRaw = String(params.candidateUsername ?? "").trim().toLowerCase();
  const candFullEmail = candEmailRaw.includes("@")
    ? candEmailRaw
    : candUserRaw.includes("@")
      ? candUserRaw
      : "";
  const candBare = normalizeTeacherUsername(candUserRaw || candEmailRaw);

  const curIdSet = new Set<string>();
  const singleCurId = String(params.currentTeacherId ?? "").trim();
  if (singleCurId) curIdSet.add(singleCurId);
  if (Array.isArray(params.currentTeacherIds)) {
    for (const id of params.currentTeacherIds) {
      const clean = String(id ?? "").trim();
      if (clean) curIdSet.add(clean);
    }
  }

  const otherIdSet = new Set<string>();
  if (params.otherAccountTeacherIds instanceof Set) {
    for (const id of params.otherAccountTeacherIds) {
      const clean = String(id ?? "").trim();
      if (clean) otherIdSet.add(clean);
    }
  } else if (Array.isArray(params.otherAccountTeacherIds)) {
    for (const id of params.otherAccountTeacherIds) {
      const clean = String(id ?? "").trim();
      if (clean) otherIdSet.add(clean);
    }
  }

  const curEmailRaw = String(params.currentEmail ?? "").trim().toLowerCase();
  const curUserRaw = String(params.currentUsername ?? "").trim().toLowerCase();
  const curFullEmail = curEmailRaw.includes("@")
    ? curEmailRaw
    : curUserRaw.includes("@")
      ? curUserRaw
      : "";
  const curBare = normalizeTeacherUsername(curUserRaw || curEmailRaw);

  // 1. Strong conflict checks FIRST (any conflict -> false immediately, NO fallback to bare username)
  if (candId && curIdSet.size > 0 && !curIdSet.has(candId)) {
    return false;
  }
  if (candId && otherIdSet.has(candId)) {
    return false;
  }
  if (candFullEmail && curFullEmail && candFullEmail !== curFullEmail) {
    return false;
  }

  // 2. Strong positive matches (guaranteed conflict-free by Step 1)
  if (candId && curIdSet.has(candId)) {
    return true;
  }
  if (candFullEmail && curFullEmail && candFullEmail === curFullEmail) {
    return true;
  }

  // 3. Bare username fallback (no `@` match on both sides)
  if (!candBare || !curBare || candBare !== curBare) {
    return false;
  }
  if (params.hasMultiAccountOrConflictContext) {
    return false;
  }
  const rejectUnmatchedId =
    params.rejectBareUsernameWhenCandidateHasUnmatchedId !== false;
  if (rejectUnmatchedId && candId) {
    return false;
  }
  return true;
}

function matchesExpectedOwnerKey(
  activeIdentity: ActiveTeacherAccountIdentity,
  expectedOwnerKey?: string | null
): boolean {
  const clean = String(expectedOwnerKey ?? "").trim();
  if (!clean) return true;
  const normExpected = normalizeOwnerAlias(clean);
  if (!normExpected) return true;
  return doesAccountIdentityMatch(activeIdentity, normExpected, [normExpected]);
}

function normalizeOwnerAlias(raw: unknown): string {
  const str = String(raw ?? "").trim();
  if (!str) return "";
  if (str.startsWith("uid:")) {
    const id = str.slice(4).trim();
    return id ? `uid:${id}` : "";
  }
  const lower = str.toLowerCase();
  if (lower.startsWith("email:")) {
    const em = lower.slice(6).trim();
    return em && em.includes("@") ? `email:${em}` : "";
  }
  if (lower.startsWith("user:")) {
    const u = lower.slice(5).trim();
    return u ? `user:${u}` : "";
  }
  if (lower.startsWith("local:")) {
    return lower;
  }
  if (lower.includes("@")) {
    return `email:${lower}`;
  }
  return `user:${lower}`;
}

function normalizeOwnerAliases(raw: unknown, primaryOwnerKey?: string): string[] {
  const out = new Set<string>();
  const cleanPrimary = primaryOwnerKey ? normalizeOwnerAlias(primaryOwnerKey) : "";
  if (cleanPrimary) out.add(cleanPrimary);
  if (Array.isArray(raw)) {
    for (const item of raw) {
      const norm = normalizeOwnerAlias(item);
      if (norm) out.add(norm);
    }
  }
  return Array.from(out);
}

function assertReadablePathWithinAllowlistOrTmp(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  const realTarget = fs.existsSync(resolved) ? fs.realpathSync(resolved) : resolved;
  try {
    const realTmp = fs.realpathSync(os.tmpdir());
    const normReal = process.platform === "win32" ? realTarget.toLowerCase() : realTarget;
    const normTmp = process.platform === "win32" ? realTmp.toLowerCase() : realTmp;
    if (normReal === normTmp || normReal.startsWith(normTmp + path.sep)) {
      return realTarget;
    }
  } catch {
    // Fall through to strict Path Allowlist verification
  }
  return assertPathAllowed(realTarget);
}

interface SafeTeacherTokenIdentity {
  username: string;
  email: string;
  userId: string;
}

/**
 * Pure read-only reader for non-secret identity metadata (`userId`, `email`, `username`)
 * from cached LMS teacher token file (never reads secrets or launches Playwright).
 */
function readSafeTeacherTokenMetadata(): SafeTeacherTokenIdentity | null {
  try {
    const tokenPath = resolveLmsTokenFilePath("TEACHER");
    if (!tokenPath) return null;
    const safeTokenPath = assertReadablePathWithinAllowlistOrTmp(tokenPath);
    if (!fs.existsSync(safeTokenPath)) return null;
    const raw = fs.readFileSync(safeTokenPath, "utf-8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    if (parsed.role && String(parsed.role).toUpperCase() !== "TEACHER") return null;

    const username = normalizeTeacherUsername(parsed.username || "");
    const email = String(parsed.email || "").trim().toLowerCase();
    const userId = String(parsed.userId || "").trim();
    if (!username && !email && !userId) return null;
    return { username, email, userId };
  } catch {
    return null;
  }
}

/**
 * Resolves a stable owner account identity (NEVER derived from session list!).
 * Priority:
 * 1. Explicit `override` (preserves full email `email:<full>` or `uid:<id>` or `user:<name>`).
 * 2. LMS `uid:<userId>` when teacher token matches active env/account, carrying full-email
 *    (and bare-username only when env is bare or email absent) in `aliases` so token expiry
 *    never locks out the rightful owner while strictly separating distinct accounts.
 * 3. Active env full lowercase email (`email:<full-email>`) or bare username (`user:<username>`).
 */
export function resolveActiveTeacherAccountIdentity(
  override?: string
): ActiveTeacherAccountIdentity {
  const rawOverride = String(override ?? "").trim();
  if (rawOverride) {
    const norm = normalizeOwnerAlias(rawOverride);
    if (norm) {
      return {
        ownerKey: norm,
        aliases: [norm],
        ...(norm.startsWith("uid:") ? { userId: norm.slice(4) } : {}),
        ...(norm.startsWith("email:") ? { email: norm.slice(6) } : {}),
        ...(norm.startsWith("user:") ? { username: norm.slice(5) } : {}),
      };
    }
  }

  const liveEnvRaw = String(
    process.env.LMS_USERNAME ||
      process.env.TEACHING_USERNAME ||
      process.env.MINDX_USERNAME ||
      ""
  )
    .trim()
    .toLowerCase();
  const liveEnvIsEmail = liveEnvRaw.includes("@");
  const liveEnvBare = liveEnvRaw && !liveEnvIsEmail ? liveEnvRaw : "";
  const envMutatedSinceStartup =
    Boolean(liveEnvRaw) && liveEnvRaw !== STARTUP_TEACHER_RAW;

  const tokenMeta = readSafeTeacherTokenMetadata();
  const hasExplicitTokenDir = Boolean(
    process.env.MINDX_LMS_TOKEN_DIR?.trim() || process.env.MINDX_ROLE_STATE_DIR?.trim()
  );

  if (tokenMeta) {
    const tokenEmail = tokenMeta.email;
    const tokenUser = tokenMeta.username || normalizeTeacherUsername(tokenEmail);
    const tokenMatchesEnv =
      !liveEnvRaw ||
      (liveEnvIsEmail
        ? tokenEmail
          ? tokenEmail === liveEnvRaw
          : false
        : (tokenUser !== "" && tokenUser === liveEnvBare) ||
          (tokenEmail !== "" && normalizeTeacherUsername(tokenEmail) === liveEnvBare));

    if ((hasExplicitTokenDir && !envMutatedSinceStartup) || tokenMatchesEnv) {
      const aliases = new Set<string>();
      const hasTokenEmail = Boolean(tokenEmail && tokenEmail.includes("@"));
      if (tokenMeta.userId) aliases.add(`uid:${tokenMeta.userId}`);
      if (hasTokenEmail) aliases.add(`email:${tokenEmail}`);
      if (tokenMatchesEnv) {
        if (liveEnvIsEmail) aliases.add(`email:${liveEnvRaw}`);
        if (liveEnvBare) aliases.add(`user:${liveEnvBare}`);
      }
      if (!hasTokenEmail && !(tokenMatchesEnv && liveEnvIsEmail) && tokenUser) {
        aliases.add(`user:${tokenUser}`);
      }

      const ownerKey = tokenMeta.userId
        ? `uid:${tokenMeta.userId}`
        : hasTokenEmail
          ? `email:${tokenEmail}`
          : tokenMatchesEnv && liveEnvIsEmail
            ? `email:${liveEnvRaw}`
            : tokenUser
              ? `user:${tokenUser}`
              : "local:default_teacher";

      aliases.add(ownerKey);
      return {
        ownerKey,
        aliases: Array.from(aliases),
        ...(tokenMeta.userId ? { userId: tokenMeta.userId } : {}),
        ...(hasTokenEmail
          ? { email: tokenEmail }
          : tokenMatchesEnv && liveEnvIsEmail
            ? { email: liveEnvRaw }
            : {}),
        ...(tokenUser ? { username: tokenUser } : {}),
      };
    }
  }

  if (liveEnvRaw) {
    const ownerKey = liveEnvIsEmail ? `email:${liveEnvRaw}` : `user:${liveEnvRaw}`;
    return {
      ownerKey,
      aliases: [ownerKey],
      ...(liveEnvIsEmail ? { email: liveEnvRaw } : { username: liveEnvRaw }),
    };
  }

  if (STARTUP_TEACHER_RAW) {
    const isStartupEmail = STARTUP_TEACHER_RAW.includes("@");
    const ownerKey = isStartupEmail
      ? `email:${STARTUP_TEACHER_RAW}`
      : `user:${STARTUP_TEACHER_RAW}`;
    return {
      ownerKey,
      aliases: [ownerKey],
      ...(isStartupEmail
        ? { email: STARTUP_TEACHER_RAW }
        : { username: STARTUP_TEACHER_RAW }),
    };
  }

  return {
    ownerKey: "local:default_teacher",
    aliases: ["local:default_teacher"],
  };
}

/**
 * Checks whether an active identity matches a stored owner record via aliases,
 * while strictly separating distinct `uid:` or distinct full `email:` accounts.
 */
export function doesAccountIdentityMatch(
  active: ActiveTeacherAccountIdentity,
  storedOwnerKey: string,
  storedAliases?: readonly string[] | null
): boolean {
  const activeSet = new Set(normalizeOwnerAliases(active.aliases, active.ownerKey));
  const storedSet = new Set(normalizeOwnerAliases(storedAliases, storedOwnerKey));
  if (activeSet.size === 0 || storedSet.size === 0) return false;

  const extractByPrefix = (set: Set<string>, prefix: string): string[] =>
    Array.from(set).filter((v) => v.startsWith(prefix));

  // Hard conflict checks: distinct LMS uids or distinct full emails NEVER match
  const activeUids = extractByPrefix(activeSet, "uid:");
  const storedUids = extractByPrefix(storedSet, "uid:");
  if (
    activeUids.length > 0 &&
    storedUids.length > 0 &&
    !activeUids.some((u) => storedSet.has(u))
  ) {
    return false;
  }

  const activeEmails = extractByPrefix(activeSet, "email:");
  const storedEmails = extractByPrefix(storedSet, "email:");
  if (
    activeEmails.length > 0 &&
    storedEmails.length > 0 &&
    !activeEmails.some((e) => storedSet.has(e))
  ) {
    return false;
  }

  for (const key of activeSet) {
    if (storedSet.has(key)) return true;
  }
  return false;
}

function normalizeSessionNumbers(raw: unknown): number[] {
  if (!Array.isArray(raw)) return [];
  const unique = new Set<number>();
  for (const item of raw) {
    const num = Number(item);
    if (Number.isInteger(num) && num >= 1 && num <= 30) {
      unique.add(num);
    }
  }
  return Array.from(unique).sort((a, b) => a - b);
}

function isAssistantRoleName(rawRole: unknown): boolean {
  const roleName = String(rawRole ?? "").trim().toLowerCase();
  if (!roleName) return false;
  return (
    roleName === "ta" ||
    /\bta\b/.test(roleName) ||
    roleName.includes("assistant") ||
    roleName.includes("trợ") ||
    roleName.includes("mentor") ||
    roleName.includes("tutor")
  );
}

function isPlaceholderTeacherName(rawName: string): boolean {
  const norm = rawName.trim().toLowerCase();
  return !norm || norm === "teaching staff" || norm === "mindx staff" || norm === "staff";
}

/**
 * Resolves the config directory for `substitute_classes.json`.
 * Auto-isolates into a temp config folder whenever `MINDX_CONFIG_DIR`, `MINDX_DATA_DIR`,
 * or `MINDX_DB_PATH` is set (so tests setting only `MINDX_DB_PATH` never touch real `data/config/`).
 */
export function resolveSubstituteConfigDir(): string {
  const customConfigDir = process.env.MINDX_CONFIG_DIR?.trim();
  if (customConfigDir) {
    return path.resolve(process.cwd(), customConfigDir);
  }
  const customDataDir = process.env.MINDX_DATA_DIR?.trim();
  if (customDataDir) {
    return path.resolve(process.cwd(), customDataDir, "config");
  }
  const customDbPath = process.env.MINDX_DB_PATH?.trim();
  if (customDbPath) {
    const resolvedDb = path.resolve(process.cwd(), customDbPath);
    return path.join(path.dirname(resolvedDb), "config");
  }
  return resolveConfigDir();
}

function resolveSubstituteFilePathReadOnly(): string {
  const allowedDir = assertPathAllowed(resolveSubstituteConfigDir());
  return assertPathAllowed(path.join(allowedDir, SUBSTITUTE_CLASSES_FILENAME));
}

function resolveSubstituteFilePathWritable(): string {
  const allowedDir = assertPathAllowed(resolveSubstituteConfigDir());
  if (!fs.existsSync(allowedDir)) {
    fs.mkdirSync(allowedDir, { recursive: true });
  }
  return assertPathAllowed(path.join(allowedDir, SUBSTITUTE_CLASSES_FILENAME));
}

function resolveVerifiedClassesFilePathReadOnly(): string {
  const allowedDir = assertPathAllowed(resolveSubstituteConfigDir());
  return assertPathAllowed(
    path.join(allowedDir, TEACHER_VERIFIED_CLASSES_FILENAME)
  );
}

function resolveVerifiedClassesFilePathWritable(): string {
  const allowedDir = assertPathAllowed(resolveSubstituteConfigDir());
  if (!fs.existsSync(allowedDir)) {
    fs.mkdirSync(allowedDir, { recursive: true });
  }
  return assertPathAllowed(
    path.join(allowedDir, TEACHER_VERIFIED_CLASSES_FILENAME)
  );
}

function writeJsonAtomic(filePath: string, payload: unknown): void {
  const tempPath = assertPathAllowed(
    `${filePath}.${process.pid}.${Date.now()}.tmp`
  );
  try {
    fs.writeFileSync(tempPath, JSON.stringify(payload, null, 2), "utf-8");
    fs.renameSync(tempPath, filePath);
  } catch (err) {
    try {
      if (fs.existsSync(tempPath)) {
        fs.unlinkSync(tempPath);
      }
    } catch {
      // ignore temp cleanup failure
    }
    throw err;
  }
}

interface StoredAccountSubstituteBucket {
  ownerKey: string;
  accountAliases: string[];
  updatedAt: string;
  classes: Record<string, SubstituteClassEntry>;
}

interface ParsedSubstituteStore {
  accounts: Record<string, StoredAccountSubstituteBucket>;
  legacyUnowned: Record<string, SubstituteClassEntry>;
  topLevelMirrors: Record<string, SubstituteClassEntry>;
}

function stripRuntimeFlags(entry: SubstituteClassEntry): SubstituteClassEntry {
  const copy = { ...entry };
  delete copy.isLegacyUnowned;
  return copy;
}

function saveSubstituteStore(store: ParsedSubstituteStore): void {
  const filePath = resolveSubstituteFilePathWritable();
  const output: Record<string, unknown> = {
    __schemaVersion: 2,
    __byAccount: store.accounts,
  };
  // Preserve legacy unowned entries in place without assigning them an owner
  for (const [code, entry] of Object.entries(store.legacyUnowned)) {
    output[code] = stripRuntimeFlags(entry);
  }
  // Mirror owned entries at top level for backward-compatible flat readers
  for (const [code, entry] of Object.entries(store.topLevelMirrors)) {
    output[code] = stripRuntimeFlags(entry);
  }
  writeJsonAtomic(filePath, output);
}

function normalizeOtherTeacherBySession(
  raw: unknown
): Record<string, string> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, string> = {};
  const entries = Object.entries(raw as Record<string, unknown>).sort(
    ([a], [b]) => Number(a) - Number(b)
  );
  for (const [k, v] of entries) {
    const num = Number(k);
    if (!Number.isInteger(num) || num < 1 || num > 30) continue;
    const name = typeof v === "string" ? v.trim() : "";
    if (!name) continue;
    out[String(num)] = name;
  }
  return out;
}

function resolveStoredRole(
  rawRole: unknown,
  isSubstitute: boolean,
  isTransferredOut: boolean
): TeacherClassRole {
  if (
    rawRole === "MAIN" ||
    rawRole === "SUBSTITUTE" ||
    rawRole === "TRANSFERRED_OUT"
  ) {
    return rawRole;
  }
  if (isTransferredOut) return "TRANSFERRED_OUT";
  if (isSubstitute) return "SUBSTITUTE";
  return "MAIN";
}

function sanitizeStoredEntry(
  fallbackCode: string,
  raw: unknown
): SubstituteClassEntry | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const code = normalizeClassCode(obj.classCode || fallbackCode);
  if (!isValidSubstituteClassCode(code)) return null;
  const source: "AUTO" | "MANUAL" = obj.source === "MANUAL" ? "MANUAL" : "AUTO";
  const verificationTier: "STRONG_V2" | "LEGACY_AUTO" | undefined =
    obj.verificationTier === "STRONG_V2"
      ? "STRONG_V2"
      : obj.verificationTier === "LEGACY_AUTO"
        ? "LEGACY_AUTO"
        : undefined;
  const ownershipRevoked = Boolean(obj.ownershipRevoked);
  const rawRole =
    obj.role === "MAIN" ||
    obj.role === "SUBSTITUTE" ||
    obj.role === "TRANSFERRED_OUT"
      ? obj.role
      : undefined;
  const role: TeacherClassRole = resolveStoredRole(
    rawRole,
    Boolean(obj.isSubstitute),
    Boolean(obj.isTransferredOut)
  );
  const isSubstitute = role === "SUBSTITUTE";
  const isTransferredOut = role === "TRANSFERRED_OUT";
  const mainTeacherName =
    typeof obj.mainTeacherName === "string" && obj.mainTeacherName.trim()
      ? obj.mainTeacherName.trim()
      : undefined;
  const substituteSessions = normalizeSessionNumbers(obj.substituteSessions);
  const myScheduledSessions = normalizeSessionNumbers(obj.myScheduledSessions);
  const otherTeacherBySession = normalizeOtherTeacherBySession(
    obj.otherTeacherBySession
  );
  const rawTransferredAfter = Number(obj.transferredAfterSession);
  const transferredAfterSession =
    Number.isInteger(rawTransferredAfter) &&
    rawTransferredAfter >= 0 &&
    rawTransferredAfter <= 30
      ? rawTransferredAfter
      : undefined;
  const transferredAt =
    isTransferredOut &&
    typeof obj.transferredAt === "string" &&
    obj.transferredAt.trim()
      ? obj.transferredAt.trim()
      : undefined;
  const archived = (isSubstitute || isTransferredOut) && Boolean(obj.archived);
  const archivedAt =
    archived && typeof obj.archivedAt === "string" && obj.archivedAt.trim()
      ? obj.archivedAt.trim()
      : null;
  const dismissed = archived || Boolean(obj.dismissed);
  const dismissedAt =
    typeof obj.dismissedAt === "string" && obj.dismissedAt.trim()
      ? obj.dismissedAt.trim()
      : archived
      ? archivedAt
      : null;
  const ownerAccountKey =
    typeof obj.ownerAccountKey === "string" && obj.ownerAccountKey.trim()
      ? normalizeOwnerAlias(obj.ownerAccountKey)
      : undefined;
  const accountAliases = ownerAccountKey
    ? normalizeOwnerAliases(obj.accountAliases, ownerAccountKey)
    : undefined;
  const updatedAt =
    typeof obj.updatedAt === "string" && obj.updatedAt.trim()
      ? obj.updatedAt.trim()
      : new Date().toISOString();

  return {
    classCode: code,
    role,
    isSubstitute,
    ...(isTransferredOut ? { isTransferredOut: true } : {}),
    source,
    ...(verificationTier ? { verificationTier } : {}),
    ...(ownershipRevoked ? { ownershipRevoked: true } : {}),
    ...(mainTeacherName ? { mainTeacherName } : {}),
    substituteSessions,
    ...(myScheduledSessions.length > 0 ? { myScheduledSessions } : {}),
    ...(Object.keys(otherTeacherBySession).length > 0
      ? { otherTeacherBySession }
      : {}),
    ...(transferredAfterSession !== undefined
      ? { transferredAfterSession }
      : {}),
    ...(transferredAt ? { transferredAt } : {}),
    dismissed,
    dismissedAt,
    ...(archived ? { archived: true, archivedAt } : {}),
    ...(ownerAccountKey ? { ownerAccountKey } : {}),
    ...(accountAliases && accountAliases.length > 0 ? { accountAliases } : {}),
    updatedAt,
  };
}

function loadSubstituteStoreReadOnly(): ParsedSubstituteStore {
  const empty: ParsedSubstituteStore = {
    accounts: {},
    legacyUnowned: {},
    topLevelMirrors: {},
  };
  try {
    const filePath = resolveSubstituteFilePathReadOnly();
    if (!fs.existsSync(filePath)) {
      return empty;
    }
    const raw = fs.readFileSync(filePath, "utf-8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return empty;
    }
    const parsedObj = parsed as Record<string, unknown>;

    const accounts: Record<string, StoredAccountSubstituteBucket> = {};
    const rawByAccount = parsedObj.__byAccount;
    if (rawByAccount && typeof rawByAccount === "object" && !Array.isArray(rawByAccount)) {
      for (const [rawKey, rawBucket] of Object.entries(
        rawByAccount as Record<string, unknown>
      )) {
        if (!rawBucket || typeof rawBucket !== "object" || Array.isArray(rawBucket)) {
          continue;
        }
        const bObj = rawBucket as Record<string, unknown>;
        const ownerKey = normalizeOwnerAlias(bObj.ownerKey || rawKey);
        if (!ownerKey) continue;
        const accountAliases = normalizeOwnerAliases(bObj.accountAliases, ownerKey);
        const classes: Record<string, SubstituteClassEntry> = {};
        if (bObj.classes && typeof bObj.classes === "object" && !Array.isArray(bObj.classes)) {
          for (const [cKey, cVal] of Object.entries(
            bObj.classes as Record<string, unknown>
          )) {
            const entry = sanitizeStoredEntry(cKey, cVal);
            if (!entry) continue;
            const entryOwner = entry.ownerAccountKey || ownerKey;
            classes[entry.classCode] = {
              ...entry,
              ownerAccountKey: entryOwner,
              accountAliases: normalizeOwnerAliases(
                [...(entry.accountAliases || []), ...accountAliases],
                entryOwner
              ),
            };
          }
        }
        accounts[ownerKey] = {
          ownerKey,
          accountAliases,
          updatedAt:
            typeof bObj.updatedAt === "string" && bObj.updatedAt.trim()
              ? bObj.updatedAt.trim()
              : new Date().toISOString(),
          classes,
        };
      }
    }

    const legacyUnowned: Record<string, SubstituteClassEntry> = {};
    const topLevelMirrors: Record<string, SubstituteClassEntry> = {};

    for (const [key, val] of Object.entries(parsedObj)) {
      if (key.startsWith("__")) continue;
      const entry = sanitizeStoredEntry(key, val);
      if (!entry) continue;

      if (!entry.ownerAccountKey) {
        // Legacy unowned entry — NEVER auto-assigned to the first reader!
        legacyUnowned[entry.classCode] = entry;
      } else {
        topLevelMirrors[entry.classCode] = entry;
        // Reconcile any direct external edit on top-level entry strictly within its own owner bucket.
        // Match existing buckets via `findMatchingBucketKey` (using `doesAccountIdentityMatch`) so
        // pre-upgrade `email:` mirrors NEVER recreate phantom buckets after `uid:` upgrade!
        const ownerKey = entry.ownerAccountKey;
        const entryAliases = normalizeOwnerAliases(entry.accountAliases, ownerKey);
        const mirrorIdentity: ActiveTeacherAccountIdentity = {
          ownerKey,
          aliases: entryAliases,
          ...(ownerKey.startsWith("uid:") ? { userId: ownerKey.slice(4) } : {}),
          ...(ownerKey.startsWith("email:") ? { email: ownerKey.slice(6) } : {}),
          ...(ownerKey.startsWith("user:") ? { username: ownerKey.slice(5) } : {}),
        };
        const matchedBucketKey =
          (accounts[ownerKey] ? ownerKey : null) ??
          findMatchingBucketKey(accounts, mirrorIdentity);
        const existingBucket = matchedBucketKey ? accounts[matchedBucketKey] : undefined;
        if (!existingBucket) {
          accounts[ownerKey] = {
            ownerKey,
            accountAliases: entryAliases,
            updatedAt: entry.updatedAt,
            classes: { [entry.classCode]: entry },
          };
        } else {
          const bucketEntry = existingBucket.classes[entry.classCode];
          const isStalePreUpgradeMirror =
            entry.ownerAccountKey !== existingBucket.ownerKey &&
            existingBucket.ownerKey.startsWith("uid:");
          if (
            !bucketEntry ||
            (!isStalePreUpgradeMirror &&
              JSON.stringify(stripRuntimeFlags(bucketEntry)) !==
                JSON.stringify(stripRuntimeFlags(entry)))
          ) {
            existingBucket.classes[entry.classCode] = {
              ...entry,
              ownerAccountKey: existingBucket.ownerKey,
              accountAliases: normalizeOwnerAliases(
                [...(entry.accountAliases || []), ...existingBucket.accountAliases],
                existingBucket.ownerKey
              ),
            };
          }
        }
      }
    }

    return { accounts, legacyUnowned, topLevelMirrors };
  } catch (err) {
    if (err instanceof Error && err.message.includes("[Security Exception]")) {
      throw err;
    }
    return empty;
  }
}

function resolveMatchingBucket<T extends { ownerKey: string; accountAliases: string[] }>(
  accounts: Record<string, T>,
  activeIdentity: ActiveTeacherAccountIdentity
): { matchedKey: string | null; isAmbiguous: boolean; collidingKeys: string[] } {
  const matchedKeys: string[] = [];
  for (const [key, bucket] of Object.entries(accounts)) {
    if (doesAccountIdentityMatch(activeIdentity, bucket.ownerKey, bucket.accountAliases)) {
      matchedKeys.push(key);
    }
  }
  if (matchedKeys.length === 0) {
    return { matchedKey: null, isAmbiguous: false, collidingKeys: [] };
  }
  if (matchedKeys.length === 1) {
    return { matchedKey: matchedKeys[0], isAmbiguous: false, collidingKeys: [] };
  }
  // If multiple distinct stored buckets match a weak bare-username identity (ambiguous!),
  // fail closed (`matchedKey: null, isAmbiguous: true`) unless exactly ONE matches the primary uid:/email: key.
  const exactStrongKeys = matchedKeys.filter((k) => {
    const b = accounts[k];
    return (
      (Boolean(activeIdentity.userId) &&
        (b.ownerKey === `uid:${activeIdentity.userId}` ||
          b.accountAliases.includes(`uid:${activeIdentity.userId}`))) ||
      (Boolean(activeIdentity.email) &&
        (b.ownerKey === `email:${activeIdentity.email}` ||
          b.accountAliases.includes(`email:${activeIdentity.email}`)))
    );
  });
  if (exactStrongKeys.length === 1) {
    return { matchedKey: exactStrongKeys[0], isAmbiguous: false, collidingKeys: [] };
  }
  return { matchedKey: null, isAmbiguous: true, collidingKeys: matchedKeys };
}

function findMatchingBucketKey<T extends { ownerKey: string; accountAliases: string[] }>(
  accounts: Record<string, T>,
  activeIdentity: ActiveTeacherAccountIdentity
): string | null {
  return resolveMatchingBucket(accounts, activeIdentity).matchedKey;
}

function commitEntryForActiveAccount(
  code: string,
  entry: SubstituteClassEntry,
  options?: { teacherAccountOverride?: string }
): SubstituteClassEntry {
  const store = loadSubstituteStoreReadOnly();
  const activeIdentity = resolveActiveTeacherAccountIdentity(
    options?.teacherAccountOverride
  );
  const existingKey = findMatchingBucketKey(store.accounts, activeIdentity);
  const existingBucket = existingKey ? store.accounts[existingKey] : undefined;

  // Prefer stable `uid:` key when upgrading a previously email/user-only bucket
  const targetOwnerKey = activeIdentity.ownerKey.startsWith("uid:")
    ? activeIdentity.ownerKey
    : existingBucket?.ownerKey || activeIdentity.ownerKey;
  const mergedAliases = normalizeOwnerAliases(
    [...(existingBucket?.accountAliases || []), ...activeIdentity.aliases],
    targetOwnerKey
  );

  const ownedEntry: SubstituteClassEntry = {
    ...stripRuntimeFlags(entry),
    classCode: code,
    ownerAccountKey: targetOwnerKey,
    accountAliases: mergedAliases,
  };

  if (existingKey && existingKey !== targetOwnerKey) {
    delete store.accounts[existingKey];
  }

  const nextClasses: Record<string, SubstituteClassEntry> = {
    ...(existingBucket?.classes || {}),
    [code]: ownedEntry,
  };
  // Keep ownerAccountKey & mergedAliases fresh on all entries in the upgraded bucket
  for (const [k, v] of Object.entries(nextClasses)) {
    nextClasses[k] = {
      ...stripRuntimeFlags(v),
      ownerAccountKey: targetOwnerKey,
      accountAliases: mergedAliases,
    };
  }

  store.accounts[targetOwnerKey] = {
    ownerKey: targetOwnerKey,
    accountAliases: mergedAliases,
    updatedAt: ownedEntry.updatedAt,
    classes: nextClasses,
  };
  // Replace top-level entry with mirrored owned entry for backward-compatible flat readers,
  // refresh mirrors of ALL classes migrated from `existingKey` -> `targetOwnerKey` (preventing
  // phantom bucket splits on token expiry), while leaving untouched entries of other accounts intact!
  delete store.legacyUnowned[code];
  store.topLevelMirrors[code] = ownedEntry;
  if (existingKey && existingKey !== targetOwnerKey) {
    for (const [k, migratedEntry] of Object.entries(nextClasses)) {
      if (k === code) continue;
      const existingMirror = store.topLevelMirrors[k];
      if (
        existingMirror &&
        (existingMirror.ownerAccountKey === existingKey ||
          doesAccountIdentityMatch(
            activeIdentity,
            existingMirror.ownerAccountKey || "",
            existingMirror.accountAliases
          ))
      ) {
        store.topLevelMirrors[k] = migratedEntry;
      }
    }
  }

  saveSubstituteStore(store);
  return ownedEntry;
}

/**
 * Inspects per-account ownership state of `substitute_classes.json` for `classCode` (100% read-only).
 */
export function inspectSubstituteStoreForClass(
  classCode: string,
  options?: { teacherAccountOverride?: string }
): SubstituteClassStoreInspection {
  const code = normalizeClassCode(classCode);
  const activeIdentity = resolveActiveTeacherAccountIdentity(
    options?.teacherAccountOverride
  );
  const store = loadSubstituteStoreReadOnly();
  const { matchedKey: matchedBucketKey, isAmbiguous } = resolveMatchingBucket(
    store.accounts,
    activeIdentity
  );
  const activeBucket = matchedBucketKey ? store.accounts[matchedBucketKey] : undefined;
  const activeEntry =
    code && activeBucket?.classes[code] ? activeBucket.classes[code] : null;
  const legacyUnownedEntry =
    code && store.legacyUnowned[code]
      ? { ...store.legacyUnowned[code], isLegacyUnowned: true }
      : null;

  let hasOtherAccountEntryForClass = false;
  let hasAnyOtherAccountInSubstituteStore = isAmbiguous;
  for (const [bucketKey, bucket] of Object.entries(store.accounts)) {
    if (bucketKey === matchedBucketKey) continue;
    // Only skip a bucket when the identity match is unambiguous; on an ambiguous multi-bucket
    // collision (`isAmbiguous === true`), every bucket belongs to a potentially different account.
    if (
      !isAmbiguous &&
      doesAccountIdentityMatch(activeIdentity, bucket.ownerKey, bucket.accountAliases)
    ) {
      continue;
    }
    if (Object.keys(bucket.classes).length > 0) {
      hasAnyOtherAccountInSubstituteStore = true;
      if (code && bucket.classes[code]) {
        hasOtherAccountEntryForClass = true;
      }
    }
  }

  return {
    activeIdentity,
    matchedBucketOwnerKey: activeBucket?.ownerKey ?? null,
    activeEntry,
    legacyUnownedEntry,
    hasOtherAccountEntryForClass,
    hasAnyOtherAccountInSubstituteStore,
    isAmbiguousMatch: isAmbiguous,
  };
}

/**
 * Pure read-only loader for `substitute_classes.json` scoped strictly to the active account
 * plus any legacy unowned entries (marked `isLegacyUnowned: true`, never auto-assigned on read)
 * so Teaching/Report Card write-blocking safety shields stay intact while entries belonging
 * to OTHER accounts are NEVER leaked to the active account.
 * When `activeIdentity` ambiguously collides with >= 2 buckets (e.g. bare username after token
 * expiry), fail-closed `SUBSTITUTE` / `TRANSFERRED_OUT` write-blocking shields from colliding
 * buckets are preserved (read-only) so Teaching write-guards NEVER fail open.
 */
export function getSubstituteClassesMap(options?: {
  teacherAccountOverride?: string;
}): Record<string, SubstituteClassEntry> {
  const store = loadSubstituteStoreReadOnly();
  const activeIdentity = resolveActiveTeacherAccountIdentity(
    options?.teacherAccountOverride
  );
  const {
    matchedKey: matchedBucketKey,
    isAmbiguous,
    collidingKeys,
  } = resolveMatchingBucket(store.accounts, activeIdentity);
  const out: Record<string, SubstituteClassEntry> = {};

  // 1. Legacy unowned entries (read-only safety shield; never mutates disk)
  for (const [code, entry] of Object.entries(store.legacyUnowned)) {
    out[code] = { ...entry, isLegacyUnowned: true };
  }

  // 2. Active account's own entries (always take precedence over legacy)
  if (matchedBucketKey && store.accounts[matchedBucketKey]) {
    for (const [code, entry] of Object.entries(
      store.accounts[matchedBucketKey].classes
    )) {
      out[code] = stripRuntimeFlags(entry);
    }
  } else if (isAmbiguous && collidingKeys.length > 1) {
    // Ambiguous bare-username collision across >= 2 accounts: NEVER drop SUBSTITUTE / TRANSFERRED_OUT
    // write-block shields to null/MAIN; surface read-only fail-closed shields without leaking MAIN entries.
    for (const k of collidingKeys) {
      const bucket = store.accounts[k];
      if (!bucket) continue;
      for (const [code, entry] of Object.entries(bucket.classes)) {
        if (
          entry.isTransferredOut ||
          entry.role === "TRANSFERRED_OUT" ||
          entry.isSubstitute ||
          entry.role === "SUBSTITUTE"
        ) {
          const existing = out[code];
          const shouldOverwrite =
            !existing ||
            (!existing.isTransferredOut &&
              (entry.isTransferredOut || entry.role === "TRANSFERRED_OUT"));
          if (shouldOverwrite) {
            out[code] = { ...stripRuntimeFlags(entry), isLegacyUnowned: true };
          }
        }
      }
    }
  }

  return out;
}

export function getSubstituteClassMeta(
  classCode: string,
  options?: { teacherAccountOverride?: string }
): SubstituteClassEntry | null {
  const code = normalizeClassCode(classCode);
  if (!isValidSubstituteClassCode(code)) return null;
  const map = getSubstituteClassesMap(options);
  return map[code] ?? null;
}

// =============================================================================
// LMS-VERIFIED CLASS OWNERSHIP STORE (`teacher_verified_classes.json`)
// Records ONLY class codes confirmed directly by MindX LMS per teacher account
// (NEVER SQLite-merged fallback classes, NEVER alters `running_classes.json`).
// =============================================================================

interface TeacherVerifiedClassesAccountRecord {
  ownerKey: string;
  accountAliases: string[];
  verifiedClassCodes: string[];
  v2VerifiedClassCodes?: string[];
  lmsTeacherIds?: string[];
  verifiedSchemaVersion?: number;
  lastLmsRefreshAt?: string | null;
  updatedAt: string;
}

interface TeacherVerifiedClassesStoreFile {
  schemaVersion: 1 | 2;
  lastActiveOwnerKey?: string;
  lastActiveAliases?: string[];
  accounts: Record<string, TeacherVerifiedClassesAccountRecord>;
}

function normalizeLmsTeacherIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const set = new Set<string>();
  for (const item of raw) {
    const clean = String(item ?? "").trim();
    if (clean) set.add(clean);
  }
  return Array.from(set).sort();
}

function loadVerifiedClassesStoreReadOnly(): TeacherVerifiedClassesStoreFile {
  const empty: TeacherVerifiedClassesStoreFile = {
    schemaVersion: 2,
    accounts: {},
  };
  try {
    const filePath = resolveVerifiedClassesFilePathReadOnly();
    if (!fs.existsSync(filePath)) return empty;
    const raw = fs.readFileSync(filePath, "utf-8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return empty;
    }
    const obj = parsed as Record<string, unknown>;
    const fileSchemaVersion: 1 | 2 = Number(obj.schemaVersion) >= 2 ? 2 : 1;
    const accounts: Record<string, TeacherVerifiedClassesAccountRecord> = {};
    if (obj.accounts && typeof obj.accounts === "object" && !Array.isArray(obj.accounts)) {
      for (const [rawKey, rawRec] of Object.entries(
        obj.accounts as Record<string, unknown>
      )) {
        if (!rawRec || typeof rawRec !== "object" || Array.isArray(rawRec)) continue;
        const r = rawRec as Record<string, unknown>;
        const ownerKey = normalizeOwnerAlias(r.ownerKey || rawKey);
        if (!ownerKey) continue;
        const verifiedClassCodes = Array.isArray(r.verifiedClassCodes)
          ? Array.from(
              new Set(
                r.verifiedClassCodes
                  .map((c) => normalizeClassCode(c))
                  .filter((c) => isValidSubstituteClassCode(c))
              )
            ).sort()
          : [];
        const lmsTeacherIds = normalizeLmsTeacherIds(r.lmsTeacherIds);
        const rawRecSchema = Number(r.verifiedSchemaVersion);
        const verifiedSchemaVersion =
          Number.isInteger(rawRecSchema) && rawRecSchema >= 1
            ? rawRecSchema
            : 1;
        // Track v2 confirmation strictly per class code so `mode: "merge"` on a single legitimate
        // class NEVER promotes pre-upgrade v1 `verifiedClassCodes` on a multi-account machine.
        const v2VerifiedClassCodes = Array.isArray(r.v2VerifiedClassCodes)
          ? Array.from(
              new Set(
                r.v2VerifiedClassCodes
                  .map((c) => normalizeClassCode(c))
                  .filter((c) => isValidSubstituteClassCode(c))
              )
            ).sort()
          : verifiedSchemaVersion >= 2
            ? [...verifiedClassCodes]
            : [];
        accounts[ownerKey] = {
          ownerKey,
          accountAliases: normalizeOwnerAliases(r.accountAliases, ownerKey),
          verifiedClassCodes,
          v2VerifiedClassCodes,
          ...(lmsTeacherIds.length > 0 ? { lmsTeacherIds } : {}),
          verifiedSchemaVersion,
          lastLmsRefreshAt:
            typeof r.lastLmsRefreshAt === "string" && r.lastLmsRefreshAt.trim()
              ? r.lastLmsRefreshAt.trim()
              : null,
          updatedAt:
            typeof r.updatedAt === "string" && r.updatedAt.trim()
              ? r.updatedAt.trim()
              : new Date().toISOString(),
        };
      }
    }
    return {
      schemaVersion: fileSchemaVersion,
      ...(typeof obj.lastActiveOwnerKey === "string" && obj.lastActiveOwnerKey.trim()
        ? { lastActiveOwnerKey: normalizeOwnerAlias(obj.lastActiveOwnerKey) }
        : {}),
      ...(Array.isArray(obj.lastActiveAliases)
        ? { lastActiveAliases: normalizeOwnerAliases(obj.lastActiveAliases) }
        : {}),
      accounts,
    };
  } catch (err) {
    if (err instanceof Error && err.message.includes("[Security Exception]")) {
      throw err;
    }
    return empty;
  }
}

/**
 * Persists an LMS `teacher.id` (from `teacherByUserId`, schedule, or strong full-email match)
 * strictly under the active account's bucket in `teacher_verified_classes.json`.
 * NEVER accepts or stores account/Firebase `userId` here.
 */
export function recordLmsTeacherIdForActiveAccount(
  lmsTeacherId: string,
  options?: {
    teacherAccountOverride?: string;
    expectedOwnerKey?: string;
  }
): string[] {
  const cleanTeacherId = String(lmsTeacherId ?? "").trim();
  if (!cleanTeacherId) return [];

  const activeIdentity = resolveActiveTeacherAccountIdentity(
    options?.teacherAccountOverride
  );
  if (!matchesExpectedOwnerKey(activeIdentity, options?.expectedOwnerKey)) {
    return [];
  }

  const store = loadVerifiedClassesStoreReadOnly();
  const existingKey = findMatchingBucketKey(store.accounts, activeIdentity);
  const existingRec = existingKey ? store.accounts[existingKey] : undefined;

  const targetOwnerKey = activeIdentity.ownerKey.startsWith("uid:")
    ? activeIdentity.ownerKey
    : existingRec?.ownerKey || activeIdentity.ownerKey;
  const mergedAliases = normalizeOwnerAliases(
    [...(existingRec?.accountAliases || []), ...activeIdentity.aliases],
    targetOwnerKey
  );
  const nextTeacherIds = Array.from(
    new Set([...(existingRec?.lmsTeacherIds || []), cleanTeacherId])
  ).sort();

  const nowIso = new Date().toISOString();
  if (existingKey && existingKey !== targetOwnerKey) {
    delete store.accounts[existingKey];
  }

  store.schemaVersion = 2;
  store.accounts[targetOwnerKey] = {
    ownerKey: targetOwnerKey,
    accountAliases: mergedAliases,
    verifiedClassCodes: existingRec?.verifiedClassCodes || [],
    v2VerifiedClassCodes: existingRec?.v2VerifiedClassCodes || [],
    lmsTeacherIds: nextTeacherIds,
    verifiedSchemaVersion: existingRec?.verifiedSchemaVersion ?? 1,
    lastLmsRefreshAt: existingRec?.lastLmsRefreshAt ?? null,
    updatedAt: nowIso,
  };
  store.lastActiveOwnerKey = targetOwnerKey;
  store.lastActiveAliases = mergedAliases;

  const filePath = resolveVerifiedClassesFilePathWritable();
  writeJsonAtomic(filePath, store);
  return nextTeacherIds;
}

/**
 * Records ONLY class codes confirmed directly by MindX LMS for the active teacher account.
 * - `mode: "replace"`: used after full LMS class-list refresh (raw LMS response BEFORE SQLite merge).
 *   Also reconciles the active account's `substitute_classes.json` `AUTO` entries: preserves `MANUAL`
 *   and `STRONG_V2` `SUBSTITUTE`/`TRANSFERRED_OUT` entries, upgrades confirmed classes, and revokes
 *   stale legacy `AUTO` or absent `MAIN` entries.
 * - `mode: "merge"`: used when single-class `syncClass` confirms teacher is scheduled/listed on LMS.
 */
export function recordLmsVerifiedClassesForActiveAccount(
  classCodes: readonly string[],
  options?: {
    mode?: "replace" | "merge";
    teacherAccountOverride?: string;
    expectedOwnerKey?: string;
  }
): string[] {
  const mode = options?.mode ?? "merge";
  const cleanCodes = Array.from(
    new Set(
      (Array.isArray(classCodes) ? classCodes : [])
        .map((c) => normalizeClassCode(c))
        .filter((c) => isValidSubstituteClassCode(c))
    )
  ).sort();

  const activeIdentity = resolveActiveTeacherAccountIdentity(
    options?.teacherAccountOverride
  );
  if (!matchesExpectedOwnerKey(activeIdentity, options?.expectedOwnerKey)) {
    return [];
  }

  const store = loadVerifiedClassesStoreReadOnly();
  const existingKey = findMatchingBucketKey(store.accounts, activeIdentity);
  const existingRec = existingKey ? store.accounts[existingKey] : undefined;

  const targetOwnerKey = activeIdentity.ownerKey.startsWith("uid:")
    ? activeIdentity.ownerKey
    : existingRec?.ownerKey || activeIdentity.ownerKey;
  const mergedAliases = normalizeOwnerAliases(
    [...(existingRec?.accountAliases || []), ...activeIdentity.aliases],
    targetOwnerKey
  );

  const nextCodes =
    mode === "replace"
      ? cleanCodes
      : Array.from(
          new Set([...(existingRec?.verifiedClassCodes || []), ...cleanCodes])
        ).sort();
  const nextV2Codes =
    mode === "replace"
      ? cleanCodes
      : Array.from(
          new Set([...(existingRec?.v2VerifiedClassCodes || []), ...cleanCodes])
        ).sort();

  const nowIso = new Date().toISOString();
  if (existingKey && existingKey !== targetOwnerKey) {
    delete store.accounts[existingKey];
  }

  const preservedLmsTeacherIds = normalizeLmsTeacherIds(existingRec?.lmsTeacherIds);
  store.schemaVersion = 2;
  store.accounts[targetOwnerKey] = {
    ownerKey: targetOwnerKey,
    accountAliases: mergedAliases,
    verifiedClassCodes: nextCodes,
    v2VerifiedClassCodes: nextV2Codes,
    ...(preservedLmsTeacherIds.length > 0
      ? { lmsTeacherIds: preservedLmsTeacherIds }
      : {}),
    verifiedSchemaVersion: 2,
    lastLmsRefreshAt:
      mode === "replace" ? nowIso : existingRec?.lastLmsRefreshAt ?? null,
    updatedAt: nowIso,
  };
  store.lastActiveOwnerKey = targetOwnerKey;
  store.lastActiveAliases = mergedAliases;

  const filePath = resolveVerifiedClassesFilePathWritable();
  writeJsonAtomic(filePath, store);

  if (mode === "replace") {
    const subStore = loadSubstituteStoreReadOnly();
    const subBucketKey = findMatchingBucketKey(subStore.accounts, activeIdentity);
    if (subBucketKey && subStore.accounts[subBucketKey]) {
      const bucket = subStore.accounts[subBucketKey];
      const nextCodeSet = new Set(nextCodes);
      let subDirty = false;
      for (const [code, entry] of Object.entries(bucket.classes)) {
        if (entry.source === "MANUAL") continue;
        if (nextCodeSet.has(code)) {
          if (entry.ownershipRevoked || entry.verificationTier !== "STRONG_V2") {
            const nextEntry: SubstituteClassEntry = {
              ...stripRuntimeFlags(entry),
              verificationTier: "STRONG_V2",
              updatedAt: nowIso,
            };
            delete nextEntry.ownershipRevoked;
            bucket.classes[code] = nextEntry;
            if (
              subStore.topLevelMirrors[code] &&
              doesAccountIdentityMatch(
                activeIdentity,
                subStore.topLevelMirrors[code].ownerAccountKey || "",
                subStore.topLevelMirrors[code].accountAliases
              )
            ) {
              subStore.topLevelMirrors[code] = nextEntry;
            }
            subDirty = true;
          }
        } else {
          // Preserve STRONG_V2 SUBSTITUTE / TRANSFERRED_OUT history even when no longer Running
          const preserveStrongHistory =
            entry.verificationTier === "STRONG_V2" &&
            (entry.role === "SUBSTITUTE" ||
              entry.isSubstitute ||
              entry.role === "TRANSFERRED_OUT" ||
              entry.isTransferredOut);
          if (!preserveStrongHistory && !entry.ownershipRevoked) {
            const revokedEntry: SubstituteClassEntry = {
              ...stripRuntimeFlags(entry),
              ownershipRevoked: true,
              updatedAt: nowIso,
            };
            bucket.classes[code] = revokedEntry;
            if (
              subStore.topLevelMirrors[code] &&
              doesAccountIdentityMatch(
                activeIdentity,
                subStore.topLevelMirrors[code].ownerAccountKey || "",
                subStore.topLevelMirrors[code].accountAliases
              )
            ) {
              subStore.topLevelMirrors[code] = revokedEntry;
            }
            subDirty = true;
          }
        }
      }
      if (subDirty) {
        bucket.updatedAt = nowIso;
        saveSubstituteStore(subStore);
      }
    }
  }

  return nextCodes;
}

/**
 * Revokes auto-verified ownership of `classCode` for the active account when an explicit
 * LMS single-class sync returns real teacher/slot data contradicting or failing to confirm
 * the active teacher (NEVER called on network errors).
 * - Removes `classCode` from the active account's `verifiedClassCodes`.
 * - Marks any `AUTO` entry for `classCode` in the active account's `substitute_classes.json`
 *   bucket as `ownershipRevoked: true` (preserving Teaching write-guard flags and NEVER deleting
 *   or altering `MANUAL` entries).
 */
export function revokeAutoVerifiedOwnershipForActiveAccount(
  classCode: string,
  options?: {
    teacherAccountOverride?: string;
    expectedOwnerKey?: string;
  }
): { removedFromVerified: boolean; revokedSubstituteEntry: boolean } {
  const code = normalizeClassCode(classCode);
  if (!isValidSubstituteClassCode(code)) {
    return { removedFromVerified: false, revokedSubstituteEntry: false };
  }

  const activeIdentity = resolveActiveTeacherAccountIdentity(
    options?.teacherAccountOverride
  );
  if (!matchesExpectedOwnerKey(activeIdentity, options?.expectedOwnerKey)) {
    return { removedFromVerified: false, revokedSubstituteEntry: false };
  }

  const nowIso = new Date().toISOString();
  let removedFromVerified = false;
  let revokedSubstituteEntry = false;

  const verifiedStore = loadVerifiedClassesStoreReadOnly();
  const verifiedKey = findMatchingBucketKey(verifiedStore.accounts, activeIdentity);
  if (verifiedKey && verifiedStore.accounts[verifiedKey]) {
    const rec = verifiedStore.accounts[verifiedKey];
    const inVerified = rec.verifiedClassCodes.includes(code);
    const existingV2 = rec.v2VerifiedClassCodes || [];
    const inV2Verified = existingV2.includes(code);
    if (inVerified || inV2Verified) {
      rec.verifiedClassCodes = rec.verifiedClassCodes.filter((c) => c !== code);
      rec.v2VerifiedClassCodes = existingV2.filter((c) => c !== code);
      rec.updatedAt = nowIso;
      verifiedStore.schemaVersion = 2;
      const filePath = resolveVerifiedClassesFilePathWritable();
      writeJsonAtomic(filePath, verifiedStore);
      removedFromVerified = true;
    }
  }

  const subStore = loadSubstituteStoreReadOnly();
  const subKey = findMatchingBucketKey(subStore.accounts, activeIdentity);
  if (subKey && subStore.accounts[subKey]) {
    const bucket = subStore.accounts[subKey];
    const existing = bucket.classes[code];
    if (existing && existing.source === "AUTO" && !existing.ownershipRevoked) {
      const revokedEntry: SubstituteClassEntry = {
        ...stripRuntimeFlags(existing),
        ownershipRevoked: true,
        updatedAt: nowIso,
      };
      bucket.classes[code] = revokedEntry;
      bucket.updatedAt = nowIso;
      if (
        subStore.topLevelMirrors[code] &&
        doesAccountIdentityMatch(
          activeIdentity,
          subStore.topLevelMirrors[code].ownerAccountKey || "",
          subStore.topLevelMirrors[code].accountAliases
        )
      ) {
        subStore.topLevelMirrors[code] = revokedEntry;
      }
      saveSubstituteStore(subStore);
      revokedSubstituteEntry = true;
    }
  }

  return { removedFromVerified, revokedSubstituteEntry };
}

/**
 * Pure read-only inspection of `teacher_verified_classes.json` for `classCode`.
 */
export function inspectTeacherVerifiedClassesForClass(
  classCode: string,
  options?: { teacherAccountOverride?: string }
): TeacherVerifiedClassesInspection {
  const code = normalizeClassCode(classCode);
  const activeIdentity = resolveActiveTeacherAccountIdentity(
    options?.teacherAccountOverride
  );
  const store = loadVerifiedClassesStoreReadOnly();
  const { matchedKey, isAmbiguous } = resolveMatchingBucket(
    store.accounts,
    activeIdentity
  );
  const activeRec = matchedKey ? store.accounts[matchedKey] : undefined;

  let hasAnyOtherAccountInVerifiedStore = isAmbiguous;
  const otherLmsTeacherIdSet = new Set<string>();
  for (const [key, rec] of Object.entries(store.accounts)) {
    if (key === matchedKey) continue;
    // Never skip colliding buckets when `isAmbiguous === true` (e.g. bare `user:teacher` after token expiry)
    if (
      !isAmbiguous &&
      doesAccountIdentityMatch(activeIdentity, rec.ownerKey, rec.accountAliases)
    ) {
      continue;
    }
    hasAnyOtherAccountInVerifiedStore = true;
    for (const tid of rec.lmsTeacherIds || []) {
      const clean = String(tid || "").trim();
      if (clean) otherLmsTeacherIdSet.add(clean);
    }
  }
  if (
    !hasAnyOtherAccountInVerifiedStore &&
    store.lastActiveOwnerKey &&
    !doesAccountIdentityMatch(
      activeIdentity,
      store.lastActiveOwnerKey,
      store.lastActiveAliases
    )
  ) {
    hasAnyOtherAccountInVerifiedStore = true;
  }

  const activeVerifiedClassCodes = activeRec?.verifiedClassCodes || [];
  const activeV2VerifiedClassCodes = activeRec?.v2VerifiedClassCodes || [];
  const activeLmsTeacherIds = normalizeLmsTeacherIds(activeRec?.lmsTeacherIds);
  const activeVerifiedSchemaVersion = activeRec
    ? activeRec.verifiedSchemaVersion ?? 1
    : 0;
  const isVerifiedForActiveAccount = Boolean(
    code && activeVerifiedClassCodes.includes(code)
  );
  const isV2VerifiedForActiveAccount = Boolean(
    code && activeV2VerifiedClassCodes.includes(code)
  );

  return {
    activeIdentity,
    matchedBucketOwnerKey: activeRec?.ownerKey ?? null,
    isVerifiedForActiveAccount,
    isV2VerifiedForActiveAccount,
    activeHasLmsRefresh: Boolean(activeRec?.lastLmsRefreshAt),
    activeVerifiedSchemaVersion,
    activeLmsTeacherIds,
    otherAccountLmsTeacherIds: Array.from(otherLmsTeacherIdSet).sort(),
    hasAnyOtherAccountInVerifiedStore,
    activeVerifiedClassCodes,
    activeV2VerifiedClassCodes,
    isAmbiguousMatch: isAmbiguous,
  };
}

/**
 * Checks whether `classCode` fails ownership verification for the active teacher account
 * (legacy unowned substitute record, revoked auto entry, pre-upgrade unverified auto record
 * on a multi-account machine, ambiguous bare-username collision across >= 2 accounts,
 * OR account switch / unverified class after LMS refresh).
 */
export function isClassOwnershipUnverifiedForActiveAccount(
  classCode: string,
  options?: { teacherAccountOverride?: string }
): {
  unverified: boolean;
  reason?: "LEGACY_UNVERIFIED_OWNER" | "UNVERIFIED_ACCOUNT_SCOPE";
  guidance?: string;
} {
  const subInfo = inspectSubstituteStoreForClass(classCode, options);
  const verifiedInfo = inspectTeacherVerifiedClassesForClass(classCode, options);
  const unverifiedGuidance =
    "Tài khoản giáo viên hiện tại chưa được xác minh quyền phụ trách lớp này từ MindX LMS. Vui lòng đồng bộ danh sách lớp từ LMS trước khi xem hồ sơ tiến độ.";

  // Fail closed immediately on ambiguous multi-account bare-username collision (e.g. token expired)
  if (subInfo.isAmbiguousMatch || verifiedInfo.isAmbiguousMatch) {
    return {
      unverified: true,
      reason: "UNVERIFIED_ACCOUNT_SCOPE",
      guidance: unverifiedGuidance,
    };
  }

  const isMultiAccountMachine =
    subInfo.hasOtherAccountEntryForClass ||
    subInfo.hasAnyOtherAccountInSubstituteStore ||
    verifiedInfo.hasAnyOtherAccountInVerifiedStore;

  if (subInfo.activeEntry) {
    if (subInfo.activeEntry.ownershipRevoked === true) {
      return {
        unverified: true,
        reason: "UNVERIFIED_ACCOUNT_SCOPE",
        guidance: unverifiedGuidance,
      };
    }
    if (subInfo.activeEntry.source === "MANUAL") {
      return { unverified: false };
    }
    if (subInfo.activeEntry.verificationTier === "STRONG_V2") {
      return { unverified: false };
    }
    // Pre-upgrade AUTO entry without STRONG_V2 (`LEGACY_AUTO`):
    // - Single-teacher machine: preserve backward compatibility.
    // - Multi-account machine: require per-class v2 LMS confirmation (do NOT blindly trust legacy AUTO!).
    if (!isMultiAccountMachine) {
      return { unverified: false };
    }
    if (verifiedInfo.isV2VerifiedForActiveAccount) {
      return { unverified: false };
    }
    return {
      unverified: true,
      reason: "UNVERIFIED_ACCOUNT_SCOPE",
      guidance: unverifiedGuidance,
    };
  }
  if (subInfo.legacyUnownedEntry) {
    return {
      unverified: true,
      reason: "LEGACY_UNVERIFIED_OWNER",
      guidance:
        "Dữ liệu phân công dạy thay cũ của lớp này chưa gắn chủ tài khoản. Vui lòng đồng bộ lại lớp từ MindX LMS để xác minh quyền xem hồ sơ tiến độ.",
    };
  }
  if (verifiedInfo.isVerifiedForActiveAccount) {
    // Pre-upgrade v1 verified entry on a multi-account machine may have been granted by
    // bare-username collision before v3.9.77 -> require per-class v2 LMS confirmation!
    if (isMultiAccountMachine && !verifiedInfo.isV2VerifiedForActiveAccount) {
      return {
        unverified: true,
        reason: "UNVERIFIED_ACCOUNT_SCOPE",
        guidance: unverifiedGuidance,
      };
    }
    return { unverified: false };
  }
  if (isMultiAccountMachine || verifiedInfo.activeHasLmsRefresh) {
    return {
      unverified: true,
      reason: "UNVERIFIED_ACCOUNT_SCOPE",
      guidance: unverifiedGuidance,
    };
  }
  return { unverified: false };
}

interface ExtractedSlotTeacher {
  key: string;
  teacherId: string;
  usernameNorm: string;
  fullName: string;
  isCurrent: boolean;
  isAssistant: boolean;
  hasExplicitRole: boolean;
}

interface ExtractTeacherMatchContext {
  currentTeacherId?: string | null;
  currentTeacherIds?: readonly string[] | null;
  currentEmail?: string | null;
  currentUsername?: string | null;
  otherAccountTeacherIds?: ReadonlySet<string> | readonly string[] | null;
  hasMultiAccountOrConflictContext?: boolean;
  rejectBareUsernameWhenCandidateHasUnmatchedId?: boolean;
}

function extractTeacherRecord(
  rawEntry: any,
  checkIsActive: boolean,
  matchCtx: ExtractTeacherMatchContext
): ExtractedSlotTeacher | null {
  if (!rawEntry || typeof rawEntry !== "object") return null;
  if (checkIsActive && rawEntry.isActive === false) return null;

  const teacherObj =
    rawEntry.teacher && typeof rawEntry.teacher === "object"
      ? rawEntry.teacher
      : rawEntry;

  const teacherId = String(
    teacherObj?.id ?? teacherObj?._id ?? rawEntry?.teacherId ?? ""
  ).trim();
  const usernameRaw = teacherObj?.username ?? rawEntry?.username ?? "";
  const emailRaw = teacherObj?.email ?? rawEntry?.email ?? "";
  const fullNameRaw = teacherObj?.fullName ?? rawEntry?.fullName ?? "";
  const usernameNorm = normalizeTeacherUsername(usernameRaw || emailRaw);
  const fullName = String(fullNameRaw || "").trim();

  if (!usernameNorm && !fullName && !teacherId) {
    return null;
  }

  const roleRaw =
    rawEntry?.role?.name ??
    rawEntry?.role?.shortName ??
    (typeof rawEntry?.role === "string" ? rawEntry.role : "");
  const hasExplicitRole = Boolean(String(roleRaw || "").trim());
  const isAssistant = hasExplicitRole ? isAssistantRoleName(roleRaw) : false;
  const isCurrent = matchesActiveTeacherRecordStrict({
    candidateTeacherId: teacherId,
    candidateEmail: emailRaw,
    candidateUsername: usernameRaw,
    currentTeacherId: matchCtx.currentTeacherId,
    currentTeacherIds: matchCtx.currentTeacherIds,
    currentEmail: matchCtx.currentEmail,
    currentUsername: matchCtx.currentUsername,
    otherAccountTeacherIds: matchCtx.otherAccountTeacherIds,
    hasMultiAccountOrConflictContext: matchCtx.hasMultiAccountOrConflictContext,
    rejectBareUsernameWhenCandidateHasUnmatchedId:
      matchCtx.rejectBareUsernameWhenCandidateHasUnmatchedId,
  });
  const key = usernameNorm
    ? `u:${usernameNorm}`
    : teacherId
      ? `id:${teacherId}`
      : `n:${fullName.toLowerCase()}`;

  return {
    key,
    teacherId,
    usernameNorm,
    fullName,
    isCurrent,
    isAssistant,
    hasExplicitRole,
  };
}

const VN_OFFSET_MS = 7 * 60 * 60 * 1000;

function formatVnDateYmdFromMs(ms: number): string {
  const d = new Date(ms + VN_OFFSET_MS);
  const y = String(d.getUTCFullYear()).padStart(4, "0");
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function parseSlotVnDateYmd(rawSlot: any): string {
  const candidates = [rawSlot?.date, rawSlot?.startTime, rawSlot?.endTime];
  for (const raw of candidates) {
    if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
      const ms = raw > 1e12 ? raw : raw * 1000;
      return formatVnDateYmdFromMs(ms);
    }
    const text = String(raw ?? "").trim();
    if (!text) continue;
    const dmyMatch = text.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/);
    if (dmyMatch) {
      const dd = dmyMatch[1].padStart(2, "0");
      const mm = dmyMatch[2].padStart(2, "0");
      const yyyy = dmyMatch[3];
      return `${yyyy}-${mm}-${dd}`;
    }
    const bareYmdMatch = text.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (bareYmdMatch) {
      return text;
    }
    const parsedMs = Date.parse(text);
    if (Number.isFinite(parsedMs)) {
      return formatVnDateYmdFromMs(parsedMs);
    }
  }
  return "";
}

function hasMarkedSlotStudentAttendance(slot: any): boolean {
  const arr = Array.isArray(slot?.studentAttendance) ? slot.studentAttendance : [];
  return arr.some(
    (a: any) =>
      Boolean(String(a?.status || "").trim()) ||
      Boolean(String(a?.comment || "").trim())
  );
}

/**
 * Pure classifier detecting a teacher's role for a class (`MAIN` | `SUBSTITUTE` | `TRANSFERRED_OUT`)
 * plus per-session other teacher map (`otherTeacherBySession`) based on LMS `slots`, `teachers`,
 * and (when available) the teacher's official LMS schedule (`myScheduledSlotIds` / `myScheduledSessions`).
 */
export function detectSubstituteFromLmsSlots(params: {
  slots?: any[] | null;
  classTeachers?: any[] | null;
  currentTeacherUsername?: string | null;
  currentTeacherEmail?: string | null;
  currentTeacherId?: string | null;
  currentTeacherIds?: readonly string[] | null;
  otherAccountTeacherIds?: ReadonlySet<string> | readonly string[] | null;
  hasMultiAccountOrConflictContext?: boolean;
  strictTeacherIdMatch?: boolean;
  myScheduledSlotIds?: Set<string> | string[] | null;
  myScheduledSessions?: number[] | null;
  classStatus?: string | null;
  nowMs?: number;
}): SubstituteDetectionResult {
  const hasScheduleContext =
    params?.myScheduledSlotIds !== undefined && params?.myScheduledSlotIds !== null
      ? true
      : params?.myScheduledSessions !== undefined && params?.myScheduledSessions !== null;

  const emptyResult: SubstituteDetectionResult = {
    role: "MAIN",
    isSubstitute: false,
    isTransferredOut: false,
    mainTeacherName: "",
    substituteSessions: [],
    myScheduledSessions: [],
    otherTeacherBySession: {},
    hasScheduleContext,
    mySessionCount: 0,
    otherOnlySessionCount: 0,
    totalTeacherAnnotatedSessions: 0,
  };

  const currentTeacherRaw = String(params?.currentTeacherUsername ?? "").trim().toLowerCase();
  const currentTeacherEmailRaw = String(params?.currentTeacherEmail ?? "").trim().toLowerCase();
  const currentEmail = currentTeacherEmailRaw.includes("@")
    ? currentTeacherEmailRaw
    : currentTeacherRaw.includes("@")
      ? currentTeacherRaw
      : "";
  const currentUsernameNorm = normalizeTeacherUsername(
    currentTeacherRaw || currentEmail
  );
  const currentTeacherId = String(params?.currentTeacherId ?? "").trim();
  const currentTeacherIds = Array.isArray(params?.currentTeacherIds)
    ? params.currentTeacherIds
    : [];
  if (!currentUsernameNorm && !currentTeacherId && currentTeacherIds.length === 0) {
    return emptyResult;
  }

  const hasMultiAccountOrConflictContext = Boolean(
    params?.hasMultiAccountOrConflictContext
  );
  const hasAnyOtherTeacherIds =
    params?.otherAccountTeacherIds instanceof Set
      ? params.otherAccountTeacherIds.size > 0
      : Array.isArray(params?.otherAccountTeacherIds)
        ? params.otherAccountTeacherIds.length > 0
        : false;
  const defaultStrictTeacherIdMatch =
    params?.strictTeacherIdMatch !== undefined
      ? Boolean(params.strictTeacherIdMatch)
      : hasMultiAccountOrConflictContext ||
        Boolean(currentEmail) ||
        Boolean(currentTeacherId) ||
        currentTeacherIds.length > 0 ||
        hasAnyOtherTeacherIds;

  const baseMatchCtx: ExtractTeacherMatchContext = {
    currentTeacherId: currentTeacherId || undefined,
    currentTeacherIds,
    currentEmail: currentEmail || undefined,
    currentUsername: currentTeacherRaw || currentUsernameNorm || undefined,
    otherAccountTeacherIds: params?.otherAccountTeacherIds,
    hasMultiAccountOrConflictContext,
    rejectBareUsernameWhenCandidateHasUnmatchedId: defaultStrictTeacherIdMatch,
  };

  const slots = Array.isArray(params?.slots) ? params.slots : [];
  const classTeachers = Array.isArray(params?.classTeachers)
    ? params.classTeachers
    : [];

  const scheduledSlotIdSet = new Set<string>();
  if (params?.myScheduledSlotIds instanceof Set) {
    for (const id of params.myScheduledSlotIds) {
      const clean = String(id || "").trim();
      if (clean) scheduledSlotIdSet.add(clean);
    }
  } else if (Array.isArray(params?.myScheduledSlotIds)) {
    for (const id of params.myScheduledSlotIds) {
      const clean = String(id || "").trim();
      if (clean) scheduledSlotIdSet.add(clean);
    }
  }

  const scheduledSessionInputSet = new Set<number>(
    normalizeSessionNumbers(params?.myScheduledSessions)
  );

  // Index class-level teacher roles & fullNames to help disambiguate main teacher vs TA
  const knownTeacherMeta = new Map<
    string,
    { fullName: string; hasMainRole: boolean; hasAssistantRole: boolean }
  >();
  const registerTeacherMeta = (rec: ExtractedSlotTeacher) => {
    const existing = knownTeacherMeta.get(rec.key) || {
      fullName: "",
      hasMainRole: false,
      hasAssistantRole: false,
    };
    if (
      rec.fullName &&
      (!existing.fullName ||
        (isPlaceholderTeacherName(existing.fullName) &&
          !isPlaceholderTeacherName(rec.fullName)))
    ) {
      existing.fullName = rec.fullName;
    }
    if (rec.hasExplicitRole) {
      if (rec.isAssistant) existing.hasAssistantRole = true;
      else existing.hasMainRole = true;
    }
    knownTeacherMeta.set(rec.key, existing);
  };

  for (const ct of classTeachers) {
    const rec = extractTeacherRecord(ct, true, baseMatchCtx);
    if (rec) registerTeacherMeta(rec);
  }

  const myAttendedSet = new Set<number>();
  const myScheduledSet = new Set<number>(scheduledSessionInputSet);
  const otherOnlySessionSet = new Set<number>();
  const otherTeachersPerSession = new Map<
    number,
    Map<string, ExtractedSlotTeacher>
  >();
  const slotInfoList: Array<{
    sessionNumber: number;
    slotVnDateYmd: string;
    hasTeacherAttendance: boolean;
    hasMarkedStudentAttendance: boolean;
  }> = [];

  for (let idx = 0; idx < slots.length; idx++) {
    const slot = slots[idx];
    if (!slot || typeof slot !== "object") continue;

    const sessionNumber =
      typeof slot.index === "number" &&
      Number.isFinite(slot.index) &&
      slot.index >= 0
        ? Math.floor(slot.index) + 1
        : idx + 1;

    const slotObjectId = String(slot._id || slot.id || "").trim();
    const isSlotExplicitlyScheduledForMe = Boolean(
      (slotObjectId && scheduledSlotIdSet.has(slotObjectId)) ||
        scheduledSessionInputSet.has(sessionNumber)
    );
    if (slotObjectId && scheduledSlotIdSet.has(slotObjectId)) {
      myScheduledSet.add(sessionNumber);
    }

    const hasTeacherAtt =
      Array.isArray(slot.teacherAttendance) && slot.teacherAttendance.length > 0;
    const hasStuAtt = hasMarkedSlotStudentAttendance(slot);
    slotInfoList.push({
      sessionNumber,
      slotVnDateYmd: parseSlotVnDateYmd(slot),
      hasTeacherAttendance: hasTeacherAtt,
      hasMarkedStudentAttendance: hasStuAtt,
    });

    // When LMS schedule explicitly assigns this slot to the active teacher on a single-teacher
    // machine (0 conflicts), bare username on this scheduled slot still matches while keeping
    // all 3 strong conflict checks (teacherId mismatch, otherAccountTeacherIds, email mismatch) active.
    const slotMatchCtx: ExtractTeacherMatchContext =
      isSlotExplicitlyScheduledForMe && !hasMultiAccountOrConflictContext
        ? {
            ...baseMatchCtx,
            rejectBareUsernameWhenCandidateHasUnmatchedId: false,
          }
        : baseMatchCtx;

    const slotTeachers: ExtractedSlotTeacher[] = [];
    if (Array.isArray(slot.teacherAttendance)) {
      for (const ta of slot.teacherAttendance) {
        const rec = extractTeacherRecord(ta, true, slotMatchCtx);
        if (rec) slotTeachers.push(rec);
      }
    }
    if (Array.isArray(slot.teachers)) {
      for (const st of slot.teachers) {
        const rec = extractTeacherRecord(st, true, slotMatchCtx);
        if (rec) slotTeachers.push(rec);
      }
    }

    if (slotTeachers.length === 0) {
      continue;
    }

    let hasCurrent = false;
    const otherMap = new Map<string, ExtractedSlotTeacher>();
    for (const rec of slotTeachers) {
      registerTeacherMeta(rec);
      if (rec.isCurrent) {
        hasCurrent = true;
      } else {
        const prev = otherMap.get(rec.key);
        if (
          !prev ||
          (!prev.fullName && rec.fullName) ||
          (isPlaceholderTeacherName(prev.fullName) &&
            !isPlaceholderTeacherName(rec.fullName))
        ) {
          otherMap.set(rec.key, rec);
        }
      }
    }

    if (hasCurrent) {
      myAttendedSet.add(sessionNumber);
      // If an earlier duplicate slot entry put this session in otherOnly, current teacher presence wins
      otherOnlySessionSet.delete(sessionNumber);
      otherTeachersPerSession.delete(sessionNumber);
    } else if (otherMap.size > 0 && !myAttendedSet.has(sessionNumber)) {
      otherOnlySessionSet.add(sessionNumber);
      const mergedSessionOthers =
        otherTeachersPerSession.get(sessionNumber) ||
        new Map<string, ExtractedSlotTeacher>();
      for (const [k, v] of otherMap.entries()) {
        if (
          !mergedSessionOthers.has(k) ||
          (!mergedSessionOthers.get(k)!.fullName && v.fullName)
        ) {
          mergedSessionOthers.set(k, v);
        }
      }
      otherTeachersPerSession.set(sessionNumber, mergedSessionOthers);
    }
  }

  const myAttendedSessions = Array.from(myAttendedSet).sort((a, b) => a - b);
  const myScheduledSessions = Array.from(myScheduledSet).sort((a, b) => a - b);
  const otherOnlySessions = Array.from(otherOnlySessionSet).sort(
    (a, b) => a - b
  );
  const effectiveMySet = new Set<number>(myAttendedSessions);
  for (const s of myScheduledSessions) {
    effectiveMySet.add(s);
  }
  const effectiveMySessions = Array.from(effectiveMySet).sort((a, b) => a - b);

  // Build per-session display name(s) of other non-TA teachers
  const otherTeacherBySession: Record<string, string> = {};
  for (const sessNum of otherOnlySessions) {
    const mapForSess = otherTeachersPerSession.get(sessNum);
    if (!mapForSess) continue;
    const candidates: Array<{ name: string; isTa: boolean }> = [];
    for (const [key, rec] of mapForSess.entries()) {
      const meta = knownTeacherMeta.get(key);
      const bestName =
        (meta?.fullName && !isPlaceholderTeacherName(meta.fullName)
          ? meta.fullName
          : "") ||
        (!isPlaceholderTeacherName(rec.fullName) ? rec.fullName : "") ||
        rec.usernameNorm;
      if (!bestName) continue;
      const isTa = Boolean(
        meta ? meta.hasAssistantRole && !meta.hasMainRole : rec.isAssistant
      );
      candidates.push({ name: bestName, isTa });
    }
    const nonTa = candidates.filter((c) => !c.isTa).map((c) => c.name);
    const chosen = nonTa.length > 0 ? nonTa : candidates.map((c) => c.name);
    const uniqueNames = Array.from(new Set(chosen)).slice(0, 2);
    if (uniqueNames.length > 0) {
      otherTeacherBySession[String(sessNum)] = uniqueNames.join(" & ");
    }
  }

  // Compute dominant other teacher across otherOnlySessions
  const otherCounts = new Map<
    string,
    { key: string; count: number; displayName: string; isAssistantOnly: boolean }
  >();
  for (const sessNum of otherOnlySessions) {
    const mapForSess = otherTeachersPerSession.get(sessNum);
    if (!mapForSess) continue;
    for (const [key, rec] of mapForSess.entries()) {
      const meta = knownTeacherMeta.get(key);
      const bestName =
        (meta?.fullName && !isPlaceholderTeacherName(meta.fullName)
          ? meta.fullName
          : "") ||
        rec.fullName ||
        rec.usernameNorm;
      const isAssistantOnly = Boolean(
        meta ? meta.hasAssistantRole && !meta.hasMainRole : rec.isAssistant
      );
      const curr = otherCounts.get(key);
      if (curr) {
        curr.count += 1;
        if (
          bestName &&
          (!curr.displayName ||
            (isPlaceholderTeacherName(curr.displayName) &&
              !isPlaceholderTeacherName(bestName)))
        ) {
          curr.displayName = bestName;
        }
        curr.isAssistantOnly = curr.isAssistantOnly && isAssistantOnly;
      } else {
        otherCounts.set(key, {
          key,
          count: 1,
          displayName: bestName,
          isAssistantOnly,
        });
      }
    }
  }

  let dominantOtherTeacher = "";
  const rankedOthers = Array.from(otherCounts.values()).sort((a, b) => {
    const aPlaceholder = isPlaceholderTeacherName(a.displayName) ? 1 : 0;
    const bPlaceholder = isPlaceholderTeacherName(b.displayName) ? 1 : 0;
    if (aPlaceholder !== bPlaceholder) return aPlaceholder - bPlaceholder;
    const aTa = a.isAssistantOnly ? 1 : 0;
    const bTa = b.isAssistantOnly ? 1 : 0;
    if (aTa !== bTa) return aTa - bTa;
    if (b.count !== a.count) return b.count - a.count;
    return a.displayName.localeCompare(b.displayName);
  });
  if (rankedOthers.length > 0) {
    dominantOtherTeacher = rankedOthers[0].displayName;
  } else if (classTeachers.length > 0) {
    for (const ct of classTeachers) {
      const rec = extractTeacherRecord(ct, true, baseMatchCtx);
      if (
        rec &&
        !rec.isCurrent &&
        !rec.isAssistant &&
        !isPlaceholderTeacherName(rec.fullName)
      ) {
        dominantOtherTeacher = rec.fullName;
        break;
      }
    }
  }

  const totalTeacherAnnotatedSessions =
    myAttendedSessions.length + otherOnlySessions.length;

  // Branch A: Official schedule context available (`findTeacherSchedule` / explicit `myScheduledSessions`)
  if (hasScheduleContext) {
    const nowMs =
      typeof params?.nowMs === "number" && Number.isFinite(params.nowMs)
        ? params.nowMs
        : Date.now();
    const todayVnStr = formatVnDateYmdFromMs(nowMs);
    const isFinished = /finish|completed|done/i.test(
      String(params?.classStatus || "")
    );

    let latestOccurredSessionNumber = 0;
    for (const info of slotInfoList) {
      const isPastByDate = Boolean(info.slotVnDateYmd && info.slotVnDateYmd < todayVnStr);
      if (
        info.hasTeacherAttendance ||
        info.hasMarkedStudentAttendance ||
        isPastByDate
      ) {
        latestOccurredSessionNumber = Math.max(
          latestOccurredSessionNumber,
          info.sessionNumber
        );
      }
    }

    const upcomingSet = new Set<number>();
    const pastMySet = new Set<number>(myAttendedSessions);
    for (const info of slotInfoList) {
      const isUpcoming =
        !isFinished &&
        (info.slotVnDateYmd
          ? info.slotVnDateYmd >= todayVnStr
          : info.sessionNumber > latestOccurredSessionNumber &&
            !info.hasTeacherAttendance &&
            !info.hasMarkedStudentAttendance);
      if (isUpcoming) {
        upcomingSet.add(info.sessionNumber);
      } else if (
        myScheduledSet.has(info.sessionNumber) &&
        (info.slotVnDateYmd ? info.slotVnDateYmd < todayVnStr : true)
      ) {
        pastMySet.add(info.sessionNumber);
      }
    }

    const upcomingClassSessions = Array.from(upcomingSet).sort((a, b) => a - b);
    const myUpcomingSessions = upcomingClassSessions.filter((s) =>
      myScheduledSet.has(s)
    );
    const myPastSessions = Array.from(pastMySet).sort((a, b) => a - b);

    let role: TeacherClassRole = "MAIN";
    let transferredAfterSession: number | undefined = undefined;

    if (
      !isFinished &&
      upcomingClassSessions.length >= 1 &&
      myUpcomingSessions.length === 0 &&
      (myPastSessions.length >= 1 || otherOnlySessions.length >= 1)
    ) {
      const firstMyPastSession =
        myPastSessions.length > 0 ? myPastSessions[0] : 0;
      const otherSessionsBeforeMyFirst =
        firstMyPastSession > 0
          ? otherOnlySessions.filter((s) => s < firstMyPastSession).length
          : 0;
      const isMidCourseSubstituteCover =
        myPastSessions.length >= 1 &&
        myPastSessions.length <= 3 &&
        otherSessionsBeforeMyFirst >= 2 &&
        myPastSessions.length <=
          Math.max(
            3,
            Math.floor(
              (myPastSessions.length + otherOnlySessions.length) * 0.35
            )
          );
      if (isMidCourseSubstituteCover) {
        role = "SUBSTITUTE";
      } else {
        role = "TRANSFERRED_OUT";
        transferredAfterSession =
          myPastSessions.length > 0 ? Math.max(...myPastSessions) : 0;
      }
    } else if (
      (myUpcomingSessions.length >= 2 &&
        myUpcomingSessions.length >=
          Math.ceil(upcomingClassSessions.length * 0.6)) ||
      (effectiveMySessions.length >= 4 &&
        effectiveMySessions.length > otherOnlySessions.length) ||
      (effectiveMySessions.length === 0 && otherOnlySessions.length === 0)
    ) {
      role = "MAIN";
    } else if (
      effectiveMySessions.length >= 1 &&
      otherOnlySessions.length >= 1 &&
      effectiveMySessions.length <=
        Math.max(
          3,
          Math.floor(
            (effectiveMySessions.length + otherOnlySessions.length) * 0.35
          )
        )
    ) {
      role = "SUBSTITUTE";
    } else {
      role = "MAIN";
    }

    const isSubstitute = role === "SUBSTITUTE";
    const isTransferredOut = role === "TRANSFERRED_OUT";
    const substituteSessions = isSubstitute
      ? myAttendedSessions.length > 0
        ? myAttendedSessions
        : myScheduledSessions
      : [];

    return {
      role,
      isSubstitute,
      isTransferredOut,
      mainTeacherName:
        isSubstitute || isTransferredOut ? dominantOtherTeacher : "",
      substituteSessions,
      myScheduledSessions: effectiveMySessions,
      otherTeacherBySession,
      ...(transferredAfterSession !== undefined ? { transferredAfterSession } : {}),
      hasScheduleContext: true,
      mySessionCount: myAttendedSessions.length,
      otherOnlySessionCount: otherOnlySessions.length,
      totalTeacherAnnotatedSessions,
    };
  }

  // Branch B: Legacy fallback (no schedule context available)
  if (totalTeacherAnnotatedSessions === 0) {
    return emptyResult;
  }

  const isSubstitute =
    (otherOnlySessions.length >= 2 &&
      myAttendedSessions.length <=
        Math.max(
          3,
          Math.floor(
            (myAttendedSessions.length + otherOnlySessions.length) * 0.35
          )
        )) ||
    (otherOnlySessions.length >= 1 &&
      myAttendedSessions.length <= 1 &&
      otherOnlySessions.includes(1) &&
      !myAttendedSessions.includes(1));

  return {
    role: isSubstitute ? "SUBSTITUTE" : "MAIN",
    isSubstitute,
    isTransferredOut: false,
    mainTeacherName: isSubstitute ? dominantOtherTeacher : "",
    substituteSessions: isSubstitute ? myAttendedSessions : [],
    myScheduledSessions: [],
    otherTeacherBySession,
    hasScheduleContext: false,
    mySessionCount: myAttendedSessions.length,
    otherOnlySessionCount: otherOnlySessions.length,
    totalTeacherAnnotatedSessions,
  };
}

function areNumberArraysEqual(a: number[], b: number[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function areStringMapsEqual(
  a: Record<string, string>,
  b: Record<string, string>
): boolean {
  const keysA = Object.keys(a).sort();
  const keysB = Object.keys(b).sort();
  if (keysA.length !== keysB.length) return false;
  for (let i = 0; i < keysA.length; i++) {
    const k = keysA[i];
    if (k !== keysB[i] || a[k] !== b[k]) return false;
  }
  return true;
}

/**
 * Persists an auto-detected teacher class role (`MAIN` | `SUBSTITUTE` | `TRANSFERRED_OUT`)
 * and per-session teacher metadata for `classCode`.
 * - If existing entry is `MANUAL`: preserves `role`, `isSubstitute`, `isTransferredOut`, and `dismissed`,
 *   only refreshing reference metadata (`myScheduledSessions`, `otherTeacherBySession`, and empty `mainTeacherName` / `substituteSessions`).
 * - If existing entry is `AUTO`: self-heals misclassified entries (e.g. `SUBSTITUTE -> MAIN`),
 *   updates `TRANSFERRED_OUT` / `MAIN` / `SUBSTITUTE`, and auto un-dismisses `AUTO` `SUBSTITUTE`
 *   when a NEW higher substitute session appears beyond prior recorded sessions.
 */
export function upsertAutoDetectedSubstituteClass(
  classCode: string,
  detection: SubstituteDetectionResult,
  options?: {
    teacherAccountOverride?: string;
    expectedOwnerKey?: string;
    verificationTier?: "STRONG_V2" | "LEGACY_AUTO";
  }
): SubstituteClassEntry | null {
  const code = normalizeClassCode(classCode);
  if (!isValidSubstituteClassCode(code)) {
    return null;
  }

  const activeIdentity = resolveActiveTeacherAccountIdentity(
    options?.teacherAccountOverride
  );
  if (!matchesExpectedOwnerKey(activeIdentity, options?.expectedOwnerKey)) {
    return null;
  }

  const targetVerificationTier: "STRONG_V2" | "LEGACY_AUTO" =
    options?.verificationTier ?? "STRONG_V2";
  const inspection = inspectSubstituteStoreForClass(code, options);
  const existing =
    inspection.activeEntry ??
    (!inspection.hasAnyOtherAccountInSubstituteStore
      ? inspection.legacyUnownedEntry
      : null);
  const nowIso = new Date().toISOString();
  const detectedRole: TeacherClassRole = resolveStoredRole(
    detection.role,
    Boolean(detection.isSubstitute),
    Boolean(detection.isTransferredOut)
  );
  const detectedSessions = normalizeSessionNumbers(detection.substituteSessions);
  const detectedMyScheduled = normalizeSessionNumbers(detection.myScheduledSessions);
  const detectedOtherTeachers = normalizeOtherTeacherBySession(
    detection.otherTeacherBySession
  );
  const detectedMainTeacher = String(detection.mainTeacherName || "").trim();
  const detectedTransferredAfter =
    typeof detection.transferredAfterSession === "number" &&
    Number.isInteger(detection.transferredAfterSession) &&
    detection.transferredAfterSession >= 0
      ? detection.transferredAfterSession
      : undefined;

  if (!existing) {
    // NEVER persist an auto-detected `MAIN` entry when LMS returned ZERO sessions attended
    // or scheduled for the active teacher (prevents unowned classes with unannotated future
    // slots & empty schedule from creating an activeEntry and bypassing ownership checks!).
    if (
      detectedRole === "MAIN" &&
      detection.mySessionCount === 0 &&
      detectedMyScheduled.length === 0
    ) {
      return null;
    }
    if (
      detectedRole === "MAIN" &&
      !detection.hasScheduleContext &&
      Object.keys(detectedOtherTeachers).length === 0
    ) {
      return null;
    }
    const created: SubstituteClassEntry = {
      classCode: code,
      role: detectedRole,
      isSubstitute: detectedRole === "SUBSTITUTE",
      ...(detectedRole === "TRANSFERRED_OUT" ? { isTransferredOut: true } : {}),
      source: "AUTO",
      verificationTier: targetVerificationTier,
      ...(detectedMainTeacher ? { mainTeacherName: detectedMainTeacher } : {}),
      substituteSessions: detectedRole === "SUBSTITUTE" ? detectedSessions : [],
      ...(detectedMyScheduled.length > 0
        ? { myScheduledSessions: detectedMyScheduled }
        : {}),
      ...(Object.keys(detectedOtherTeachers).length > 0
        ? { otherTeacherBySession: detectedOtherTeachers }
        : {}),
      ...(detectedRole === "TRANSFERRED_OUT" &&
      detectedTransferredAfter !== undefined
        ? { transferredAfterSession: detectedTransferredAfter }
        : {}),
      ...(detectedRole === "TRANSFERRED_OUT" ? { transferredAt: nowIso } : {}),
      dismissed: false,
      dismissedAt: null,
      updatedAt: nowIso,
    };
    return commitEntryForActiveAccount(code, created, options);
  }

  if (existing.source === "MANUAL") {
    let changed = false;
    const nextMainTeacher =
      existing.mainTeacherName?.trim() || detectedMainTeacher || undefined;
    if (nextMainTeacher !== existing.mainTeacherName) {
      changed = true;
    }
    const nextSessions =
      existing.substituteSessions.length > 0
        ? existing.substituteSessions
        : detectedSessions;
    if (!areNumberArraysEqual(nextSessions, existing.substituteSessions)) {
      changed = true;
    }

    const prevScheduled = normalizeSessionNumbers(existing.myScheduledSessions);
    const nextScheduled =
      detection.hasScheduleContext && detectedMyScheduled.length > 0
        ? detectedMyScheduled
        : prevScheduled;
    if (!areNumberArraysEqual(nextScheduled, prevScheduled)) {
      changed = true;
    }

    const prevOther = normalizeOtherTeacherBySession(
      existing.otherTeacherBySession
    );
    const nextOther =
      Object.keys(detectedOtherTeachers).length > 0
        ? detectedOtherTeachers
        : prevOther;
    if (!areStringMapsEqual(nextOther, prevOther)) {
      changed = true;
    }

    if (!changed && !existing.isLegacyUnowned) {
      return existing;
    }

    const manualRole = resolveStoredRole(
      existing.role,
      existing.isSubstitute,
      Boolean(existing.isTransferredOut)
    );
    const updatedManual: SubstituteClassEntry = {
      ...stripRuntimeFlags(existing),
      role: manualRole,
      ...(nextMainTeacher ? { mainTeacherName: nextMainTeacher } : {}),
      substituteSessions: nextSessions,
      ...(nextScheduled.length > 0 ? { myScheduledSessions: nextScheduled } : {}),
      ...(Object.keys(nextOther).length > 0
        ? { otherTeacherBySession: nextOther }
      : {}),
      updatedAt: nowIso,
    };
    return commitEntryForActiveAccount(code, updatedManual, options);
  }

  // Existing source === "AUTO"
  const needsVerificationRefresh =
    Boolean(existing.ownershipRevoked) ||
    (targetVerificationTier === "STRONG_V2" &&
      existing.verificationTier !== "STRONG_V2");
  if (
    !detection.hasScheduleContext &&
    detection.totalTeacherAnnotatedSessions === 0 &&
    Object.keys(detectedOtherTeachers).length === 0
  ) {
    if (!needsVerificationRefresh) {
      return existing;
    }
    const refreshed: SubstituteClassEntry = {
      ...stripRuntimeFlags(existing),
      verificationTier: targetVerificationTier,
      updatedAt: nowIso,
    };
    delete refreshed.ownershipRevoked;
    return commitEntryForActiveAccount(code, refreshed, options);
  }

  const prevMaxSession =
    existing.substituteSessions.length > 0
      ? Math.max(...existing.substituteSessions)
      : 0;
  const hasNewHigherSession =
    detectedRole === "SUBSTITUTE" &&
    detectedSessions.some((s) => s > prevMaxSession);

  const prevTransferredAfter =
    typeof existing.transferredAfterSession === "number" &&
    Number.isFinite(existing.transferredAfterSession)
      ? existing.transferredAfterSession
      : 0;
  const hasNewHigherTransferredSession =
    existing.role === "TRANSFERRED_OUT" &&
    detectedRole === "TRANSFERRED_OUT" &&
    typeof detectedTransferredAfter === "number" &&
    detectedTransferredAfter > prevTransferredAfter;

  let nextDismissed = Boolean(existing.dismissed);
  let nextDismissedAt = existing.dismissedAt ?? null;
  let nextArchived = Boolean(existing.archived);
  let nextArchivedAt = existing.archivedAt ?? null;
  let nextTransferredAt: string | undefined = undefined;

  if (detectedRole === "SUBSTITUTE") {
    if (existing.role !== "SUBSTITUTE" || hasNewHigherSession) {
      nextDismissed = false;
      nextDismissedAt = null;
      nextArchived = false;
      nextArchivedAt = null;
    }
  } else if (detectedRole === "TRANSFERRED_OUT") {
    if (existing.role !== "TRANSFERRED_OUT" || hasNewHigherTransferredSession) {
      nextDismissed = false;
      nextDismissedAt = null;
      nextArchived = false;
      nextArchivedAt = null;
      nextTransferredAt = nowIso;
    } else {
      // Preserve dismissed/archived state and original transfer timestamp across unchanged re-syncs
      nextTransferredAt =
        existing.transferredAt || existing.dismissedAt || existing.updatedAt || nowIso;
    }
  } else {
    nextDismissed = false;
    nextDismissedAt = null;
    nextArchived = false;
    nextArchivedAt = null;
  }

  const nextMainTeacher =
    detectedRole === "SUBSTITUTE" || detectedRole === "TRANSFERRED_OUT"
      ? detectedMainTeacher || existing.mainTeacherName || undefined
      : undefined;
  const nextSessions = detectedRole === "SUBSTITUTE" ? detectedSessions : [];
  const nextAutoScheduled = detection.hasScheduleContext
    ? detectedMyScheduled
    : normalizeSessionNumbers(existing.myScheduledSessions);

  const updatedAuto: SubstituteClassEntry = {
    classCode: code,
    role: detectedRole,
    isSubstitute: detectedRole === "SUBSTITUTE",
    ...(detectedRole === "TRANSFERRED_OUT" ? { isTransferredOut: true } : {}),
    source: "AUTO",
    verificationTier: targetVerificationTier,
    ...(nextMainTeacher ? { mainTeacherName: nextMainTeacher } : {}),
    substituteSessions: nextSessions,
    ...(nextAutoScheduled.length > 0
      ? { myScheduledSessions: nextAutoScheduled }
      : {}),
    ...(Object.keys(detectedOtherTeachers).length > 0
      ? { otherTeacherBySession: detectedOtherTeachers }
      : {}),
    ...(detectedRole === "TRANSFERRED_OUT" &&
    detectedTransferredAfter !== undefined
      ? { transferredAfterSession: detectedTransferredAfter }
      : {}),
    ...(nextTransferredAt ? { transferredAt: nextTransferredAt } : {}),
    dismissed: nextDismissed,
    dismissedAt: nextDismissedAt,
    ...(nextArchived ? { archived: true, archivedAt: nextArchivedAt } : {}),
    updatedAt: nowIso,
  };

  return commitEntryForActiveAccount(code, updatedAuto, options);
}

export function setManualClassRole(params: {
  classCode: string;
  role: TeacherClassRole;
  substituteSessions?: number[];
  mainTeacherName?: string;
  dismissed?: boolean;
  archived?: boolean;
  teacherAccountOverride?: string;
}): SubstituteClassEntry {
  const code = normalizeClassCode(params.classCode);
  if (!isValidSubstituteClassCode(code)) {
    throw new Error(`Mã lớp không hợp lệ: '${params.classCode}'`);
  }

  const opts = params.teacherAccountOverride
    ? { teacherAccountOverride: params.teacherAccountOverride }
    : undefined;
  const inspection = inspectSubstituteStoreForClass(code, opts);
  const existing =
    inspection.activeEntry ??
    (!inspection.hasAnyOtherAccountInSubstituteStore
      ? inspection.legacyUnownedEntry
      : null);
  const nowIso = new Date().toISOString();
  const role: TeacherClassRole = resolveStoredRole(
    params.role,
    params.role === "SUBSTITUTE",
    params.role === "TRANSFERRED_OUT"
  );
  const isSubstitute = role === "SUBSTITUTE";
  const isTransferredOut = role === "TRANSFERRED_OUT";

  const substituteSessions =
    params.substituteSessions !== undefined
      ? normalizeSessionNumbers(params.substituteSessions)
      : existing?.substituteSessions || [];

  const mainTeacherName =
    params.mainTeacherName !== undefined
      ? String(params.mainTeacherName || "").trim() || undefined
      : existing?.mainTeacherName;

  const archived =
    role === "MAIN"
      ? false
      : typeof params.archived === "boolean"
      ? params.archived
      : false;
  const archivedAt = archived
    ? existing?.archived && existing.archivedAt
      ? existing.archivedAt
      : nowIso
    : null;

  const dismissed =
    role === "MAIN"
      ? false
      : archived
      ? true
      : typeof params.dismissed === "boolean"
      ? params.dismissed
      : isTransferredOut
      ? true
      : Boolean(existing?.dismissed);
  const dismissedAt = dismissed
    ? existing?.dismissed && existing.dismissedAt
      ? existing.dismissedAt
      : nowIso
    : null;
  const transferredAt = isTransferredOut
    ? existing?.isTransferredOut && existing.transferredAt
      ? existing.transferredAt
      : nowIso
    : undefined;

  const existingScheduled = normalizeSessionNumbers(existing?.myScheduledSessions);
  const existingOther = normalizeOtherTeacherBySession(
    existing?.otherTeacherBySession
  );

  const entry: SubstituteClassEntry = {
    classCode: code,
    role,
    isSubstitute,
    ...(isTransferredOut ? { isTransferredOut: true } : {}),
    source: "MANUAL",
    ...(mainTeacherName ? { mainTeacherName } : {}),
    substituteSessions,
    ...(existingScheduled.length > 0
      ? { myScheduledSessions: existingScheduled }
      : {}),
    ...(Object.keys(existingOther).length > 0
      ? { otherTeacherBySession: existingOther }
      : {}),
    ...(isTransferredOut &&
    typeof existing?.transferredAfterSession === "number"
      ? { transferredAfterSession: existing.transferredAfterSession }
      : {}),
    ...(transferredAt ? { transferredAt } : {}),
    dismissed,
    dismissedAt,
    ...(archived ? { archived: true, archivedAt } : {}),
    updatedAt: nowIso,
  };

  return commitEntryForActiveAccount(code, entry, opts);
}

export function setManualSubstituteClass(params: {
  classCode: string;
  isSubstitute: boolean;
  substituteSessions?: number[];
  mainTeacherName?: string;
  dismissed?: boolean;
  teacherAccountOverride?: string;
}): SubstituteClassEntry {
  return setManualClassRole({
    classCode: params.classCode,
    role: params.isSubstitute ? "SUBSTITUTE" : "MAIN",
    substituteSessions: params.substituteSessions,
    mainTeacherName: params.mainTeacherName,
    dismissed: params.dismissed,
    teacherAccountOverride: params.teacherAccountOverride,
  });
}

export function setSubstituteDismissed(
  classCode: string,
  dismissed: boolean,
  options?: { teacherAccountOverride?: string }
): SubstituteClassEntry {
  const code = normalizeClassCode(classCode);
  if (!isValidSubstituteClassCode(code)) {
    throw new Error(`Mã lớp không hợp lệ: '${classCode}'`);
  }

  const inspection = inspectSubstituteStoreForClass(code, options);
  const existing =
    inspection.activeEntry ??
    (!inspection.hasAnyOtherAccountInSubstituteStore
      ? inspection.legacyUnownedEntry
      : null);
  const nowIso = new Date().toISOString();
  const nextDismissed = Boolean(dismissed);

  if (existing?.isTransferredOut && !nextDismissed) {
    return setManualClassRole({
      classCode: code,
      role: "MAIN",
      dismissed: false,
      teacherAccountOverride: options?.teacherAccountOverride,
    });
  }

  const nextDismissedAt = nextDismissed
    ? existing?.dismissed && existing.dismissedAt
      ? existing.dismissedAt
      : nowIso
    : null;

  let entry: SubstituteClassEntry;
  if (existing) {
    const rest = stripRuntimeFlags(existing);
    if (!nextDismissed) {
      delete rest.archived;
      delete rest.archivedAt;
    }
    entry = {
      ...rest,
      role: resolveStoredRole(
        existing.role,
        existing.isSubstitute,
        Boolean(existing.isTransferredOut)
      ),
      dismissed: nextDismissed,
      dismissedAt: nextDismissedAt,
      updatedAt: nowIso,
    };
  } else {
    entry = {
      classCode: code,
      role: "SUBSTITUTE",
      isSubstitute: true,
      source: "MANUAL",
      substituteSessions: [],
      dismissed: nextDismissed,
      dismissedAt: nextDismissedAt,
      updatedAt: nowIso,
    };
  }

  return commitEntryForActiveAccount(code, entry, options);
}

/**
 * Permanently hides (`archived: true`) a `SUBSTITUTE` or `TRANSFERRED_OUT` class from the
 * Dashboard handover strip while preserving `source` (so `AUTO` entries can still self-restore
 * if LMS assigns upcoming sessions later) and preserving all Teaching write-block shields.
 */
export function setSubstituteArchived(
  classCode: string,
  archived: boolean,
  options?: { teacherAccountOverride?: string }
): SubstituteClassEntry {
  const code = normalizeClassCode(classCode);
  if (!isValidSubstituteClassCode(code)) {
    throw new Error(`Mã lớp không hợp lệ: '${classCode}'`);
  }

  const inspection = inspectSubstituteStoreForClass(code, options);
  const existing =
    inspection.activeEntry ??
    (!inspection.hasAnyOtherAccountInSubstituteStore
      ? inspection.legacyUnownedEntry
      : null);
  if (!existing || (!existing.isSubstitute && !existing.isTransferredOut)) {
    throw new Error(
      `Lớp ${code} không ở trạng thái dạy thay hoặc đã chuyển GV nên không thể ẩn hẳn.`
    );
  }

  const nowIso = new Date().toISOString();
  const nextArchived = Boolean(archived);
  const nextArchivedAt = nextArchived
    ? existing.archived && existing.archivedAt
      ? existing.archivedAt
      : nowIso
    : null;
  const nextDismissed = nextArchived ? true : Boolean(existing.dismissed);
  const nextDismissedAt = nextDismissed
    ? existing.dismissed && existing.dismissedAt
      ? existing.dismissedAt
      : nowIso
    : null;

  const rest = stripRuntimeFlags(existing);
  delete rest.archived;
  delete rest.archivedAt;

  const entry: SubstituteClassEntry = {
    ...rest,
    role: resolveStoredRole(
      existing.role,
      existing.isSubstitute,
      Boolean(existing.isTransferredOut)
    ),
    dismissed: nextDismissed,
    dismissedAt: nextDismissedAt,
    ...(nextArchived ? { archived: true, archivedAt: nextArchivedAt } : {}),
    updatedAt: nowIso,
  };

  return commitEntryForActiveAccount(code, entry, options);
}

/**
 * Determines whether a `TRANSFERRED_OUT` class should be hidden from the Dashboard
 * active task list.
 */
export function shouldHideTransferredOutClassFromDashboard(params: {
  entry?: SubstituteClassEntry | null;
  currentSessionNumber: number;
  lastTaughtSessionVerified?: boolean;
}): boolean {
  const entry = params?.entry;
  if (!entry || !entry.isTransferredOut) return false;
  if (entry.archived === true) return true;
  if (entry.dismissed === true) return true;
  const afterSess =
    typeof entry.transferredAfterSession === "number" &&
    Number.isFinite(entry.transferredAfterSession)
      ? entry.transferredAfterSession
      : 0;
  if (afterSess <= 0) return true;
  if (params.currentSessionNumber > afterSess) return true;
  if (params.lastTaughtSessionVerified === true) return true;
  return false;
}

/**
 * Determines whether a handed-over / transferred-out class should be excluded from
 * active class dropdowns (`scope: "running"` / `scope: "spck"`), while still retained
 * in `allClassesMap` and `scope: "all"` for direct URL access and Teaching write guards.
 */
export function isClassExcludedFromActiveDirectory(params: {
  entry?: SubstituteClassEntry | null;
  currentSessionNumber: number;
}): boolean {
  const entry = params?.entry;
  if (!entry) return false;
  if (entry.archived === true) return true;
  if (entry.isSubstitute === true && entry.dismissed === true) {
    return true;
  }
  if (entry.isTransferredOut === true) {
    return shouldHideTransferredOutClassFromDashboard({
      entry,
      currentSessionNumber: params.currentSessionNumber,
      lastTaughtSessionVerified: false,
    });
  }
  return false;
}

function parseIsoTimestampMs(raw?: string | null): number | null {
  const s = String(raw ?? "").trim();
  if (!s) return null;
  const ms = Date.parse(s);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Determines whether a dismissed substitute or transferred-out class should still be
 * displayed in the Dashboard collapsible handover/restore strip, auto-retiring classes
 * that were explicitly archived, finished outside grace window, moved 2+ sessions past
 * handover, or exceeded the 7-day handover undo window.
 */
export function shouldShowInDashboardHandoverStrip(params: {
  entry?: SubstituteClassEntry | null;
  currentSessionNumber: number;
  lastTaughtSessionVerified?: boolean;
  lastTaughtSessionDateMs?: number | null;
  isFinishedOutsideGraceOrSuperseded?: boolean;
  nowMs?: number;
  graceDays?: number;
}): boolean {
  const entry = params?.entry;
  if (!entry) return false;
  if (entry.archived === true) return false;
  if (params.isFinishedOutsideGraceOrSuperseded === true) return false;

  const nowMs =
    typeof params.nowMs === "number" && Number.isFinite(params.nowMs)
      ? params.nowMs
      : Date.now();
  const graceDays =
    typeof params.graceDays === "number" && Number.isFinite(params.graceDays)
      ? Math.max(0, params.graceDays)
      : DASHBOARD_HANDOVER_GRACE_DAYS;
  const graceMs = graceDays * HANDOVER_ONE_DAY_MS;

  if (entry.isSubstitute === true && entry.dismissed === true) {
    const anchorMs =
      parseIsoTimestampMs(entry.dismissedAt) ??
      parseIsoTimestampMs(entry.updatedAt);
    if (anchorMs !== null && nowMs - anchorMs > graceMs) {
      return false;
    }
    return true;
  }

  if (entry.isTransferredOut === true) {
    const isHidden = shouldHideTransferredOutClassFromDashboard({
      entry,
      currentSessionNumber: params.currentSessionNumber,
      lastTaughtSessionVerified: params.lastTaughtSessionVerified,
    });
    if (!isHidden) return false;

    const afterSess =
      typeof entry.transferredAfterSession === "number" &&
      Number.isFinite(entry.transferredAfterSession)
        ? entry.transferredAfterSession
        : 0;

    if (entry.source === "MANUAL") {
      const anchorMs =
        parseIsoTimestampMs(entry.dismissedAt) ??
        parseIsoTimestampMs(entry.transferredAt) ??
        parseIsoTimestampMs(entry.updatedAt);
      if (anchorMs !== null && nowMs - anchorMs > graceMs) {
        return false;
      }
      return true;
    }

    // AUTO TRANSFERRED_OUT: retire once class has progressed 2+ sessions past handover
    if (afterSess > 0 && params.currentSessionNumber >= afterSess + 2) {
      return false;
    }
    // Retire once > (graceDays + 7) days have passed since the teacher's last taught session
    if (
      typeof params.lastTaughtSessionDateMs === "number" &&
      Number.isFinite(params.lastTaughtSessionDateMs) &&
      nowMs - params.lastTaughtSessionDateMs > graceMs + 7 * HANDOVER_ONE_DAY_MS
    ) {
      return false;
    }
    const anchorMs =
      parseIsoTimestampMs(entry.dismissedAt) ??
      parseIsoTimestampMs(entry.transferredAt) ??
      parseIsoTimestampMs(entry.updatedAt);
    if (anchorMs !== null && nowMs - anchorMs > graceMs) {
      return false;
    }
    return true;
  }

  return false;
}
