import fs from "node:fs";
import path from "node:path";
import { resolveConfigDir } from "../db/json-config";
import { assertPathAllowed } from "../security/path-allowlist";

export interface SubstituteClassEntry {
  classCode: string;
  isSubstitute: boolean;
  source: "AUTO" | "MANUAL";
  mainTeacherName?: string;
  substituteSessions: number[];
  dismissed?: boolean;
  dismissedAt?: string | null;
  updatedAt: string;
}

export interface SubstituteDetectionResult {
  isSubstitute: boolean;
  mainTeacherName: string;
  substituteSessions: number[];
  mySessionCount: number;
  otherOnlySessionCount: number;
  totalTeacherAnnotatedSessions: number;
}

const SUBSTITUTE_CLASSES_FILENAME = "substitute_classes.json";
const SAFE_CLASS_CODE_REGEX = /^[A-Z0-9][A-Z0-9_-]{1,63}$/;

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

function saveSubstituteClassesMap(map: Record<string, SubstituteClassEntry>): void {
  const filePath = resolveSubstituteFilePathWritable();
  const tempPath = assertPathAllowed(
    `${filePath}.${process.pid}.${Date.now()}.tmp`
  );
  try {
    fs.writeFileSync(tempPath, JSON.stringify(map, null, 2), "utf-8");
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

function sanitizeStoredEntry(
  fallbackCode: string,
  raw: unknown
): SubstituteClassEntry | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const code = normalizeClassCode(obj.classCode || fallbackCode);
  if (!isValidSubstituteClassCode(code)) return null;
  const source: "AUTO" | "MANUAL" = obj.source === "MANUAL" ? "MANUAL" : "AUTO";
  const isSubstitute = Boolean(obj.isSubstitute);
  const mainTeacherName =
    typeof obj.mainTeacherName === "string" && obj.mainTeacherName.trim()
      ? obj.mainTeacherName.trim()
      : undefined;
  const substituteSessions = normalizeSessionNumbers(obj.substituteSessions);
  const dismissed = Boolean(obj.dismissed);
  const dismissedAt =
    typeof obj.dismissedAt === "string" && obj.dismissedAt.trim()
      ? obj.dismissedAt.trim()
      : null;
  const updatedAt =
    typeof obj.updatedAt === "string" && obj.updatedAt.trim()
      ? obj.updatedAt.trim()
      : new Date().toISOString();

  return {
    classCode: code,
    isSubstitute,
    source,
    ...(mainTeacherName ? { mainTeacherName } : {}),
    substituteSessions,
    dismissed,
    dismissedAt,
    updatedAt,
  };
}

/**
 * Pure read-only loader for `substitute_classes.json`.
 * Returns `{}` without creating any directory or file when absent.
 */
export function getSubstituteClassesMap(): Record<string, SubstituteClassEntry> {
  try {
    const filePath = resolveSubstituteFilePathReadOnly();
    if (!fs.existsSync(filePath)) {
      return {};
    }
    const raw = fs.readFileSync(filePath, "utf-8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }
    const out: Record<string, SubstituteClassEntry> = {};
    for (const [key, val] of Object.entries(parsed)) {
      const entry = sanitizeStoredEntry(key, val);
      if (entry) {
        out[entry.classCode] = entry;
      }
    }
    return out;
  } catch (err) {
    if (err instanceof Error && err.message.includes("[Security Exception]")) {
      throw err;
    }
    return {};
  }
}

export function getSubstituteClassMeta(
  classCode: string
): SubstituteClassEntry | null {
  const code = normalizeClassCode(classCode);
  if (!isValidSubstituteClassCode(code)) return null;
  const map = getSubstituteClassesMap();
  return map[code] ?? null;
}

interface ExtractedSlotTeacher {
  key: string;
  usernameNorm: string;
  fullName: string;
  isCurrent: boolean;
  isAssistant: boolean;
  hasExplicitRole: boolean;
}

function extractTeacherRecord(
  rawEntry: any,
  currentUsernameNorm: string,
  checkIsActive: boolean
): ExtractedSlotTeacher | null {
  if (!rawEntry || typeof rawEntry !== "object") return null;
  if (checkIsActive && rawEntry.isActive === false) return null;

  const teacherObj =
    rawEntry.teacher && typeof rawEntry.teacher === "object"
      ? rawEntry.teacher
      : rawEntry;

  const usernameRaw = teacherObj?.username ?? rawEntry?.username ?? "";
  const fullNameRaw = teacherObj?.fullName ?? rawEntry?.fullName ?? "";
  const usernameNorm = normalizeTeacherUsername(usernameRaw);
  const fullName = String(fullNameRaw || "").trim();

  if (!usernameNorm && !fullName) {
    return null;
  }

  const roleRaw =
    rawEntry?.role?.name ??
    rawEntry?.role?.shortName ??
    (typeof rawEntry?.role === "string" ? rawEntry.role : "");
  const hasExplicitRole = Boolean(String(roleRaw || "").trim());
  const isAssistant = hasExplicitRole ? isAssistantRoleName(roleRaw) : false;
  const isCurrent = Boolean(usernameNorm && usernameNorm === currentUsernameNorm);
  const key = usernameNorm ? `u:${usernameNorm}` : `n:${fullName.toLowerCase()}`;

  return {
    key,
    usernameNorm,
    fullName,
    isCurrent,
    isAssistant,
    hasExplicitRole,
  };
}

/**
 * Pure heuristic detecting whether a class is a Substitute class (`Lớp Dạy Thay`)
 * for `currentTeacherUsername` based on MindX LMS `GetClassById` `slots` and `teachers`.
 */
export function detectSubstituteFromLmsSlots(params: {
  slots?: any[] | null;
  classTeachers?: any[] | null;
  currentTeacherUsername?: string | null;
}): SubstituteDetectionResult {
  const currentUsernameNorm = normalizeTeacherUsername(
    params?.currentTeacherUsername
  );
  if (!currentUsernameNorm) {
    return {
      isSubstitute: false,
      mainTeacherName: "",
      substituteSessions: [],
      mySessionCount: 0,
      otherOnlySessionCount: 0,
      totalTeacherAnnotatedSessions: 0,
    };
  }

  const slots = Array.isArray(params?.slots) ? params.slots : [];
  const classTeachers = Array.isArray(params?.classTeachers)
    ? params.classTeachers
    : [];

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
    const rec = extractTeacherRecord(ct, currentUsernameNorm, true);
    if (rec) registerTeacherMeta(rec);
  }

  const mySessionSet = new Set<number>();
  const otherOnlySessionSet = new Set<number>();
  const otherTeachersPerSession = new Map<
    number,
    Map<string, ExtractedSlotTeacher>
  >();

  for (let idx = 0; idx < slots.length; idx++) {
    const slot = slots[idx];
    if (!slot || typeof slot !== "object") continue;

    const sessionNumber =
      typeof slot.index === "number" &&
      Number.isFinite(slot.index) &&
      slot.index >= 0
        ? Math.floor(slot.index) + 1
        : idx + 1;

    const slotTeachers: ExtractedSlotTeacher[] = [];
    if (Array.isArray(slot.teacherAttendance)) {
      for (const ta of slot.teacherAttendance) {
        const rec = extractTeacherRecord(ta, currentUsernameNorm, true);
        if (rec) slotTeachers.push(rec);
      }
    }
    if (Array.isArray(slot.teachers)) {
      for (const st of slot.teachers) {
        const rec = extractTeacherRecord(st, currentUsernameNorm, true);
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
      mySessionSet.add(sessionNumber);
      // If an earlier duplicate slot entry put this session in otherOnly, current teacher presence wins
      otherOnlySessionSet.delete(sessionNumber);
      otherTeachersPerSession.delete(sessionNumber);
    } else if (otherMap.size > 0 && !mySessionSet.has(sessionNumber)) {
      otherOnlySessionSet.add(sessionNumber);
      const mergedSessionOthers =
        otherTeachersPerSession.get(sessionNumber) ||
        new Map<string, ExtractedSlotTeacher>();
      for (const [k, v] of otherMap.entries()) {
        if (!mergedSessionOthers.has(k) || (!mergedSessionOthers.get(k)!.fullName && v.fullName)) {
          mergedSessionOthers.set(k, v);
        }
      }
      otherTeachersPerSession.set(sessionNumber, mergedSessionOthers);
    }
  }

  const mySessions = Array.from(mySessionSet).sort((a, b) => a - b);
  const otherOnlySessions = Array.from(otherOnlySessionSet).sort(
    (a, b) => a - b
  );
  const totalTeacherAnnotatedSessions =
    mySessions.length + otherOnlySessions.length;

  if (totalTeacherAnnotatedSessions === 0) {
    return {
      isSubstitute: false,
      mainTeacherName: "",
      substituteSessions: [],
      mySessionCount: 0,
      otherOnlySessionCount: 0,
      totalTeacherAnnotatedSessions: 0,
    };
  }

  const isSubstitute =
    (otherOnlySessions.length >= 2 &&
      mySessions.length <=
        Math.max(
          3,
          Math.floor((mySessions.length + otherOnlySessions.length) * 0.35)
        )) ||
    (otherOnlySessions.length >= 1 &&
      mySessions.length <= 1 &&
      otherOnlySessions.includes(1) &&
      !mySessions.includes(1));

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
  } else if (isSubstitute && classTeachers.length > 0) {
    for (const ct of classTeachers) {
      const rec = extractTeacherRecord(ct, currentUsernameNorm, true);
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

  return {
    isSubstitute,
    mainTeacherName: isSubstitute ? dominantOtherTeacher : "",
    substituteSessions: isSubstitute ? mySessions : [],
    mySessionCount: mySessions.length,
    otherOnlySessionCount: otherOnlySessions.length,
    totalTeacherAnnotatedSessions,
  };
}

/**
 * Persists an auto-detected substitute classification for `classCode`.
 * - If existing entry is `MANUAL`: preserves `isSubstitute` and `dismissed`,
 *   only filling `mainTeacherName` if empty and merging `substituteSessions` if empty.
 * - If existing entry is `AUTO`: updates fields; if previously `dismissed: true`
 *   and a NEW higher substitute session appeared beyond prior recorded sessions,
 *   auto un-dismisses (`dismissed: false`), otherwise preserves `dismissed`.
 */
export function upsertAutoDetectedSubstituteClass(
  classCode: string,
  detection: SubstituteDetectionResult
): SubstituteClassEntry | null {
  const code = normalizeClassCode(classCode);
  if (!isValidSubstituteClassCode(code)) {
    return null;
  }

  const map = getSubstituteClassesMap();
  const existing = map[code];
  const nowIso = new Date().toISOString();
  const detectedSessions = normalizeSessionNumbers(detection.substituteSessions);
  const detectedMainTeacher = String(detection.mainTeacherName || "").trim();

  if (!existing) {
    if (!detection.isSubstitute) {
      return null;
    }
    const created: SubstituteClassEntry = {
      classCode: code,
      isSubstitute: true,
      source: "AUTO",
      ...(detectedMainTeacher ? { mainTeacherName: detectedMainTeacher } : {}),
      substituteSessions: detectedSessions,
      dismissed: false,
      dismissedAt: null,
      updatedAt: nowIso,
    };
    map[code] = created;
    saveSubstituteClassesMap(map);
    return created;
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
    if (
      nextSessions.length !== existing.substituteSessions.length ||
      nextSessions.some((s, i) => s !== existing.substituteSessions[i])
    ) {
      changed = true;
    }

    if (!changed) {
      return existing;
    }

    const updatedManual: SubstituteClassEntry = {
      ...existing,
      ...(nextMainTeacher ? { mainTeacherName: nextMainTeacher } : {}),
      substituteSessions: nextSessions,
      updatedAt: nowIso,
    };
    map[code] = updatedManual;
    saveSubstituteClassesMap(map);
    return updatedManual;
  }

  // Existing source === "AUTO"
  if (detection.totalTeacherAnnotatedSessions === 0) {
    return existing;
  }

  const prevMaxSession =
    existing.substituteSessions.length > 0
      ? Math.max(...existing.substituteSessions)
      : 0;
  const hasNewHigherSession =
    detection.isSubstitute &&
    detectedSessions.some((s) => s > prevMaxSession);

  let nextDismissed = Boolean(existing.dismissed);
  let nextDismissedAt = existing.dismissedAt ?? null;
  if (nextDismissed && hasNewHigherSession) {
    nextDismissed = false;
    nextDismissedAt = null;
  } else if (!detection.isSubstitute) {
    nextDismissed = false;
    nextDismissedAt = null;
  }

  const nextMainTeacher = detection.isSubstitute
    ? detectedMainTeacher || existing.mainTeacherName || undefined
    : undefined;
  const nextSessions = detection.isSubstitute ? detectedSessions : [];

  const updatedAuto: SubstituteClassEntry = {
    classCode: code,
    isSubstitute: detection.isSubstitute,
    source: "AUTO",
    ...(nextMainTeacher ? { mainTeacherName: nextMainTeacher } : {}),
    substituteSessions: nextSessions,
    dismissed: nextDismissed,
    dismissedAt: nextDismissedAt,
    updatedAt: nowIso,
  };

  map[code] = updatedAuto;
  saveSubstituteClassesMap(map);
  return updatedAuto;
}

export function setManualSubstituteClass(params: {
  classCode: string;
  isSubstitute: boolean;
  substituteSessions?: number[];
  mainTeacherName?: string;
  dismissed?: boolean;
}): SubstituteClassEntry {
  const code = normalizeClassCode(params.classCode);
  if (!isValidSubstituteClassCode(code)) {
    throw new Error(`Mã lớp không hợp lệ: '${params.classCode}'`);
  }

  const map = getSubstituteClassesMap();
  const existing = map[code];
  const nowIso = new Date().toISOString();
  const isSubstitute = Boolean(params.isSubstitute);

  const substituteSessions =
    params.substituteSessions !== undefined
      ? normalizeSessionNumbers(params.substituteSessions)
      : isSubstitute
      ? existing?.substituteSessions || []
      : [];

  const mainTeacherName =
    params.mainTeacherName !== undefined
      ? String(params.mainTeacherName || "").trim() || undefined
      : existing?.mainTeacherName;

  const dismissed =
    typeof params.dismissed === "boolean"
      ? params.dismissed
      : isSubstitute
      ? Boolean(existing?.dismissed)
      : false;
  const dismissedAt = dismissed
    ? existing?.dismissed && existing.dismissedAt
      ? existing.dismissedAt
      : nowIso
    : null;

  const entry: SubstituteClassEntry = {
    classCode: code,
    isSubstitute,
    source: "MANUAL",
    ...(mainTeacherName ? { mainTeacherName } : {}),
    substituteSessions,
    dismissed,
    dismissedAt,
    updatedAt: nowIso,
  };

  map[code] = entry;
  saveSubstituteClassesMap(map);
  return entry;
}

export function setSubstituteDismissed(
  classCode: string,
  dismissed: boolean
): SubstituteClassEntry {
  const code = normalizeClassCode(classCode);
  if (!isValidSubstituteClassCode(code)) {
    throw new Error(`Mã lớp không hợp lệ: '${classCode}'`);
  }

  const map = getSubstituteClassesMap();
  const existing = map[code];
  const nowIso = new Date().toISOString();
  const nextDismissed = Boolean(dismissed);
  const nextDismissedAt = nextDismissed
    ? existing?.dismissed && existing.dismissedAt
      ? existing.dismissedAt
      : nowIso
    : null;

  const entry: SubstituteClassEntry = existing
    ? {
        ...existing,
        dismissed: nextDismissed,
        dismissedAt: nextDismissedAt,
        updatedAt: nowIso,
      }
    : {
        classCode: code,
        isSubstitute: true,
        source: "MANUAL",
        substituteSessions: [],
        dismissed: nextDismissed,
        dismissedAt: nextDismissedAt,
        updatedAt: nowIso,
      };

  map[code] = entry;
  saveSubstituteClassesMap(map);
  return entry;
}
