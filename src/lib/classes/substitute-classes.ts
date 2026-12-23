import fs from "node:fs";
import path from "node:path";
import { resolveConfigDir } from "../db/json-config";
import { assertPathAllowed } from "../security/path-allowlist";

export type TeacherClassRole = "MAIN" | "SUBSTITUTE" | "TRANSFERRED_OUT";

export const DASHBOARD_HANDOVER_GRACE_DAYS = 7;
const HANDOVER_ONE_DAY_MS = 24 * 60 * 60 * 1000;

export interface SubstituteClassEntry {
  classCode: string;
  role?: TeacherClassRole;
  isSubstitute: boolean;
  isTransferredOut?: boolean;
  source: "AUTO" | "MANUAL";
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
  updatedAt: string;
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

  const currentUsernameNorm = normalizeTeacherUsername(
    params?.currentTeacherUsername
  );
  if (!currentUsernameNorm) {
    return emptyResult;
  }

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
    const rec = extractTeacherRecord(ct, currentUsernameNorm, true);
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
  detection: SubstituteDetectionResult
): SubstituteClassEntry | null {
  const code = normalizeClassCode(classCode);
  if (!isValidSubstituteClassCode(code)) {
    return null;
  }

  const map = getSubstituteClassesMap();
  const existing = map[code];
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

    if (!changed) {
      return existing;
    }

    const manualRole = resolveStoredRole(
      existing.role,
      existing.isSubstitute,
      Boolean(existing.isTransferredOut)
    );
    const updatedManual: SubstituteClassEntry = {
      ...existing,
      role: manualRole,
      ...(nextMainTeacher ? { mainTeacherName: nextMainTeacher } : {}),
      substituteSessions: nextSessions,
      ...(nextScheduled.length > 0 ? { myScheduledSessions: nextScheduled } : {}),
      ...(Object.keys(nextOther).length > 0
        ? { otherTeacherBySession: nextOther }
      : {}),
      updatedAt: nowIso,
    };
    map[code] = updatedManual;
    saveSubstituteClassesMap(map);
    return updatedManual;
  }

  // Existing source === "AUTO"
  if (
    !detection.hasScheduleContext &&
    detection.totalTeacherAnnotatedSessions === 0 &&
    Object.keys(detectedOtherTeachers).length === 0
  ) {
    return existing;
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

  map[code] = updatedAuto;
  saveSubstituteClassesMap(map);
  return updatedAuto;
}

export function setManualClassRole(params: {
  classCode: string;
  role: TeacherClassRole;
  substituteSessions?: number[];
  mainTeacherName?: string;
  dismissed?: boolean;
  archived?: boolean;
}): SubstituteClassEntry {
  const code = normalizeClassCode(params.classCode);
  if (!isValidSubstituteClassCode(code)) {
    throw new Error(`Mã lớp không hợp lệ: '${params.classCode}'`);
  }

  const map = getSubstituteClassesMap();
  const existing = map[code];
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

  map[code] = entry;
  saveSubstituteClassesMap(map);
  return entry;
}

export function setManualSubstituteClass(params: {
  classCode: string;
  isSubstitute: boolean;
  substituteSessions?: number[];
  mainTeacherName?: string;
  dismissed?: boolean;
}): SubstituteClassEntry {
  return setManualClassRole({
    classCode: params.classCode,
    role: params.isSubstitute ? "SUBSTITUTE" : "MAIN",
    substituteSessions: params.substituteSessions,
    mainTeacherName: params.mainTeacherName,
    dismissed: params.dismissed,
  });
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

  if (existing?.isTransferredOut && !nextDismissed) {
    return setManualClassRole({
      classCode: code,
      role: "MAIN",
      dismissed: false,
    });
  }

  const nextDismissedAt = nextDismissed
    ? existing?.dismissed && existing.dismissedAt
      ? existing.dismissedAt
      : nowIso
    : null;

  let entry: SubstituteClassEntry;
  if (existing) {
    const rest = { ...existing };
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

  map[code] = entry;
  saveSubstituteClassesMap(map);
  return entry;
}

/**
 * Permanently hides (`archived: true`) a `SUBSTITUTE` or `TRANSFERRED_OUT` class from the
 * Dashboard handover strip while preserving `source` (so `AUTO` entries can still self-restore
 * if LMS assigns upcoming sessions later) and preserving all Teaching write-block shields.
 */
export function setSubstituteArchived(
  classCode: string,
  archived: boolean
): SubstituteClassEntry {
  const code = normalizeClassCode(classCode);
  if (!isValidSubstituteClassCode(code)) {
    throw new Error(`Mã lớp không hợp lệ: '${classCode}'`);
  }

  const map = getSubstituteClassesMap();
  const existing = map[code];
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

  const rest = { ...existing };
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

  map[code] = entry;
  saveSubstituteClassesMap(map);
  return entry;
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
