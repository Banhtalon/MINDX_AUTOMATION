import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";

export const REQUIRED_REAL_FIXTURE_FILES = [
  "jwt-teacher.fixture.json",
  "jwt-admin.fixture.json",
  "lms-class-and-session14.fixture.json",
  "teaching-schedule-and-cookies.fixture.json",
  "checkpoint.fixture.json",
  "btvn-submissions.fixture.json",
  "drive-spck-receipts.fixture.json",
] as const;

export type RealFixtureFileName = (typeof REQUIRED_REAL_FIXTURE_FILES)[number];

export interface FixtureEnvelope<T = unknown> {
  schemaVersion: 1;
  domain: string;
  source:
    | "LIVE_READONLY_HARVEST"
    | "LOCAL_SQLITE_READONLY_HARVEST"
    | "HYBRID_LIVE_AND_SQLITE_READONLY_HARVEST";
  harvestedAt: string;
  anonymized: true;
  sanitizerVersion: "1.0.0";
  verifiedContractNotes: string[];
  payload: T;
}

export class DeterministicAnonymizer {
  private readonly hex24Map = new Map<string, string>();
  private readonly uuidMap = new Map<string, string>();
  private readonly personMap = new Map<string, string>();
  private readonly emailMap = new Map<string, string>();
  private readonly classCodeMap = new Map<string, string>();
  private readonly driveIdMap = new Map<string, string>();
  private readonly genericIdMap = new Map<string, string>();

  private padHex(n: number, len: number): string {
    return n.toString(16).padStart(len, "0");
  }

  public mapHex24(raw: string, prefixHex = "aa000000"): string {
    const key = String(raw || "").trim().toLowerCase();
    if (!key) return "";
    const existing = this.hex24Map.get(key);
    if (existing) return existing;
    const idx = this.hex24Map.size + 1;
    const prefix = prefixHex.replace(/[^0-9a-f]/gi, "").toLowerCase().slice(0, 8).padEnd(8, "0");
    const fake = `${prefix}${this.padHex(idx, 16)}`;
    this.hex24Map.set(key, fake);
    return fake;
  }

  public mapUuid(raw: string): string {
    const key = String(raw || "").trim().toLowerCase();
    if (!key) return "";
    const existing = this.uuidMap.get(key);
    if (existing) return existing;
    const idx = this.uuidMap.size + 1;
    const tail = this.padHex(idx, 12);
    const fake = `00000000-0000-4000-8000-${tail}`;
    this.uuidMap.set(key, fake);
    return fake;
  }

  public mapOpaqueRoleId(raw: string): string {
    const trimmed = String(raw || "").trim();
    if (/^[0-9a-f]{24}$/i.test(trimmed)) {
      return this.mapHex24(trimmed, "651bd000");
    }
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(trimmed)) {
      return this.mapUuid(trimmed);
    }
    return trimmed;
  }

  public mapPerson(raw: string, rolePrefix: "STUDENT" | "TEACHER" | "TA" | "ADMIN" = "STUDENT"): string {
    const key = `${rolePrefix}::${String(raw || "").trim().toLowerCase()}`;
    if (!String(raw || "").trim()) return "";
    const existing = this.personMap.get(key);
    if (existing) return existing;
    let countForRole = 0;
    for (const k of this.personMap.keys()) {
      if (k.startsWith(`${rolePrefix}::`)) countForRole++;
    }
    const label = `${rolePrefix}_${String(countForRole + 1).padStart(2, "0")}`;
    this.personMap.set(key, label);
    return label;
  }

  public mapEmail(raw: string, rolePrefix = "user"): string {
    const key = String(raw || "").trim().toLowerCase();
    if (!key) return "";
    const existing = this.emailMap.get(key);
    if (existing) return existing;
    const idx = this.emailMap.size + 1;
    const fake = `${rolePrefix}.anon${String(idx).padStart(2, "0")}@mindx.test`;
    this.emailMap.set(key, fake);
    return fake;
  }

  /**
   * Maps a live MindX class code (e.g. VT-C4K-GI34, VT-JSA15, VT-ROB-SEMII05)
   * into a realistic course-preserving anonymous code (e.g. TEST-C4K-GI01, TEST-JSA01, TEST-ROB-SEMII01).
   */
  public mapClassCode(raw: string): string {
    const trimmed = String(raw || "").trim().toUpperCase();
    if (!trimmed) return "";
    const existing = this.classCodeMap.get(trimmed);
    if (existing) return existing;
    const idx = this.classCodeMap.size + 1;
    const numStr = String(idx).padStart(2, "0");
    // Preserve course prefix while replacing centre code + numeric cohort suffix
    const withoutCampus = trimmed.replace(/^[A-Z0-9]{2,6}-/, "");
    const stem = withoutCampus
      .replace(/\d+([A-Z0-9-]*)$/, "")
      .replace(/-+$/, "");
    const fake = stem ? `TEST-${stem}${numStr}` : `TEST-CLASS-${numStr}`;
    this.classCodeMap.set(trimmed, fake);
    return fake;
  }

  public mapDriveId(raw: string): string {
    const key = String(raw || "").trim();
    if (!key) return "";
    const existing = this.driveIdMap.get(key);
    if (existing) return existing;
    const idx = this.driveIdMap.size + 1;
    const fake = `ANON_DRIVE_ID_${String(idx).padStart(2, "0")}`;
    this.driveIdMap.set(key, fake);
    return fake;
  }

  public mapGenericId(raw: string, prefix = "ANON_ID"): string {
    const key = `${prefix}::${String(raw || "").trim()}`;
    if (!String(raw || "").trim()) return "";
    const existing = this.genericIdMap.get(key);
    if (existing) return existing;
    const idx = this.genericIdMap.size + 1;
    const fake = `${prefix}_${String(idx).padStart(2, "0")}`;
    this.genericIdMap.set(key, fake);
    return fake;
  }

  public mapIdPreservingShape(raw: string, prefixHex = "aa000000"): string {
    const trimmed = String(raw || "").trim();
    if (!trimmed) return "";
    if (/^[0-9a-f]{24}$/i.test(trimmed)) return this.mapHex24(trimmed, prefixHex);
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(trimmed)) {
      return this.mapUuid(trimmed);
    }
    return this.mapGenericId(trimmed);
  }

  public scrubUrl(raw: string): string {
    const trimmed = String(raw || "").trim();
    if (!trimmed) return "";
    if (/drive\.google\.com/i.test(trimmed)) {
      const m = trimmed.match(/(?:\/folders\/|\/d\/|[?&]id=)([A-Za-z0-9_-]{10,})/);
      const anonId = m ? this.mapDriveId(m[1]) : "ANON_DRIVE_ID_00";
      if (/\/folders\//i.test(trimmed)) {
        return `https://drive.google.com/drive/folders/${anonId}`;
      }
      return `https://drive.google.com/file/d/${anonId}/view`;
    }
    if (/youtube\.com|youtu\.be/i.test(trimmed)) {
      return "https://youtu.be/ANON_VID_01";
    }
    if (/^https?:\/\//i.test(trimmed)) {
      try {
        const u = new URL(trimmed);
        const ext = path.extname(u.pathname).slice(0, 10);
        const digest = crypto.createHash("sha256").update(trimmed).digest("hex").slice(0, 8);
        return `https://resources.mindx.test/anon/${digest}${ext || ".bin"}`;
      } catch {
        return "https://resources.mindx.test/anon/item";
      }
    }
    return trimmed;
  }

  public scrubTextTokens(raw: string): string {
    let text = String(raw || "");
    text = text.replace(
      /[A-Za-z0-9._%+-]+@(?!mindx\.test\b|example\.test\b)[A-Za-z0-9.-]+\.[A-Za-z]{2,}/gi,
      (m) => this.mapEmail(m, "redacted")
    );
    text = text.replace(/\b(?:\+?84|0)(?:3|5|7|8|9)\d{8}\b/g, "0900000001");
    text = text.replace(/https?:\/\/[^\s"'<>]+/gi, (m) => this.scrubUrl(m));
    text = text.replace(/\b[0-9a-f]{24}\b/gi, (m) => this.mapHex24(m, "bb000000"));
    return text;
  }

  public sanitizeJwtPayload(
    rawPayload: Record<string, unknown>,
    role: "TEACHER" | "ADMIN"
  ): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    const roleLower = role.toLowerCase();
    for (const [k, v] of Object.entries(rawPayload)) {
      const kl = k.toLowerCase();
      if (kl === "email") {
        out[k] = this.mapEmail(String(v || ""), roleLower);
      } else if (kl === "username" || kl === "preferred_username") {
        out[k] = `${roleLower}_anon`;
      } else if (kl === "name" || kl === "fullname" || kl === "displayname") {
        out[k] = role === "ADMIN" ? "ADMIN_01" : "TEACHER_01";
      } else if (kl === "sub" || kl === "user_id" || kl === "uid" || kl === "id" || kl === "_id") {
        out[k] = this.mapIdPreservingShape(String(v || ""), role === "ADMIN" ? "ad000000" : "7e000000");
      } else if (kl === "picture" || kl === "avatar") {
        out[k] = "https://resources.mindx.test/anon/avatar.png";
      } else if (kl === "phone" || kl === "phone_number") {
        out[k] = "0900000001";
      } else if (kl === "roles" || kl === "role") {
        out[k] = this.sanitizeRoleValue(v);
      } else if (kl === "firebase" && v && typeof v === "object" && !Array.isArray(v)) {
        const fb = v as Record<string, unknown>;
        const mappedEmail =
          typeof rawPayload.email === "string" && rawPayload.email.trim()
            ? this.mapEmail(rawPayload.email, roleLower)
            : `${roleLower}.anon01@mindx.test`;
        out[k] = {
          sign_in_provider: typeof fb.sign_in_provider === "string" ? fb.sign_in_provider : "custom",
          identities:
            fb.identities && typeof fb.identities === "object"
              ? Object.fromEntries(
                  Object.keys(fb.identities as Record<string, unknown>).map((ik) => [
                    ik,
                    ik === "email" ? [mappedEmail] : ["ANON_IDENTITY"],
                  ])
                )
              : {},
        };
      } else if (kl === "iss" || kl === "aud") {
        out[k] =
          typeof v === "string"
            ? v.replace(/mindx-edu-prod/gi, "mindx-edu-anon")
            : v;
      } else if (kl === "iat" || kl === "exp" || kl === "auth_time") {
        // Normalize timestamps to fixed deterministic epoch preserving relative window
        out[k] = kl === "exp" ? 1900003600 : 1900000000;
      } else if (typeof v === "boolean" || typeof v === "number" || v === null) {
        out[k] = v;
      } else if (typeof v === "string") {
        out[k] = this.mapIdPreservingShape(v, "cc000000");
      } else if (Array.isArray(v)) {
        out[k] = v.map((item) =>
          typeof item === "string"
            ? this.mapIdPreservingShape(item, "cc000000")
            : typeof item === "number" || typeof item === "boolean"
              ? item
              : "[REDACTED_OBJECT]"
        );
      } else if (v && typeof v === "object") {
        out[k] = { redactedObjectKeys: Object.keys(v as Record<string, unknown>) };
      }
    }
    return out;
  }

  private sanitizeRoleValue(val: unknown): unknown {
    if (typeof val === "string") {
      return this.mapOpaqueRoleId(val);
    }
    if (Array.isArray(val)) {
      return val.map((item) => this.sanitizeRoleValue(item));
    }
    if (val && typeof val === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
        const mappedKey = this.mapOpaqueRoleId(k);
        out[mappedKey] = this.sanitizeRoleValue(v);
      }
      return out;
    }
    return val;
  }
}

export interface LeakFinding {
  file: string;
  rule: string;
  sample: string;
}

/**
 * Loads local sensitive literals (real passwords, real emails/usernames from .env.local,
 * real class codes from data/running_classes.json) in-memory ONLY so the scanner can verify
 * zero real secrets/identifiers ever leaked into tests/fixtures/mindx-real/.
 */
export function collectLocalForbiddenLiterals(repoRoot: string): string[] {
  const forbidden = new Set<string>();
  const addLit = (raw: unknown, minLen = 5) => {
    const s = String(raw || "").trim();
    if (s.length >= minLen) forbidden.add(s);
  };

  const envPath = path.join(repoRoot, ".env.local");
  if (fs.existsSync(envPath)) {
    const raw = fs.readFileSync(envPath, "utf8");
    for (const line of raw.split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.+?)\s*$/);
      if (!m) continue;
      const key = m[1];
      const val = m[2].replace(/^["']|["']$/g, "").trim();
      if (
        val.length >= 4 &&
        /(PASSWORD|USERNAME|API_KEY|TOKEN|SECRET|CENTRE_IDS|CENTER_CODE)/i.test(key)
      ) {
        forbidden.add(val);
      }
      if (/^ALLOWED_LOCAL_DIRS$/i.test(key) && val) {
        for (const seg of val.split(/[;,]+/)) {
          const cleanSeg = seg.trim();
          if (cleanSeg.length >= 4) forbidden.add(cleanSeg);
        }
      }
    }
  }
  const runningPath = path.join(repoRoot, "data", "running_classes.json");
  if (fs.existsSync(runningPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(runningPath, "utf8"));
      const arr = Array.isArray(parsed) ? parsed : parsed?.classes || [];
      for (const item of arr) {
        addLit(item?.code || item?.classCode, 5);
      }
    } catch {
      // ignore malformed local file
    }
  }
  const classIdsPath = path.join(repoRoot, "data", "config", "lms_class_ids.json");
  if (fs.existsSync(classIdsPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(classIdsPath, "utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        for (const [code, lmsId] of Object.entries(parsed as Record<string, unknown>)) {
          addLit(code, 5);
          addLit(lmsId, 12);
        }
      }
    } catch {
      // ignore malformed local file
    }
  }
  // Also load real student / teacher / TA full names from an isolated TEMP copy of SQLite
  // so opening better-sqlite3 NEVER mutates live WAL reader-slot bytes in `data/mindx_bot.db-shm` (GATE-05).
  const dbPath = path.join(repoRoot, "data", "mindx_bot.db");
  if (fs.existsSync(dbPath)) {
    let db: Database.Database | null = null;
    let tmpCopyDir = "";
    try {
      tmpCopyDir = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-sanitizer-db-"));
      const tmpDbCopy = path.join(tmpCopyDir, "mindx_bot.db");
      fs.copyFileSync(dbPath, tmpDbCopy);
      const walPath = `${dbPath}-wal`;
      if (fs.existsSync(walPath)) {
        fs.copyFileSync(walPath, `${tmpDbCopy}-wal`);
      }
      db = new Database(tmpDbCopy, { readonly: true, fileMustExist: true });
      const stRows = db
        .prepare("SELECT fullName FROM students WHERE fullName IS NOT NULL")
        .all() as Array<{ fullName?: string }>;
      for (const r of stRows) addLit(r.fullName, 6);
      const admRows = db
        .prepare("SELECT mainTeacher, assistantTeacher FROM admin_center_classes")
        .all() as Array<{ mainTeacher?: string; assistantTeacher?: string }>;
      for (const r of admRows) {
        if (r.mainTeacher && !/^[-–—]+$/.test(r.mainTeacher.trim())) addLit(r.mainTeacher, 6);
        if (r.assistantTeacher && !/^[-–—]+$/.test(r.assistantTeacher.trim())) {
          addLit(r.assistantTeacher, 6);
        }
      }
    } catch {
      // ignore if sandbox has no SQLite DB or tables
    } finally {
      try {
        db?.close();
      } catch {}
      if (tmpCopyDir) {
        try {
          fs.rmSync(tmpCopyDir, { recursive: true, force: true });
        } catch {}
      }
    }
  }
  return Array.from(forbidden);
}

export function scanFixtureTextForLeaks(
  fileName: string,
  rawText: string,
  localForbiddenLiterals: string[] = []
): LeakFinding[] {
  const findings: LeakFinding[] = [];
  const push = (rule: string, sample: string) => {
    findings.push({ file: fileName, rule, sample: sample.slice(0, 48) });
  };

  // 1. Raw JWT token (3 segments) OR lone base64url JWT header/payload segment (`eyJ...`)
  const jwtMatch = rawText.match(
    /\beyJ[A-Za-z0-9_-]{12,}\.eyJ[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{8,}\b/
  );
  if (jwtMatch) {
    push("RAW_JWT_TOKEN", jwtMatch[0]);
  } else {
    const loneJwtSeg = rawText.match(
      /\beyJ(?:hbGci|hdG|zdWI|pc3M|lbWFpb|1c2Vy|0eXAi|uYW1l)[A-Za-z0-9_-]{10,}\b/
    );
    if (loneJwtSeg) push("RAW_JWT_SEGMENT", loneJwtSeg[0]);
  }

  // 2. Firebase / Google API keys
  const apiKeyMatch = rawText.match(/\bAIza[0-9A-Za-z_-]{25,}\b/);
  if (apiKeyMatch) push("GOOGLE_API_KEY", apiKeyMatch[0]);

  // 3. Real email domains (plain `@` AND URL-encoded `%40`; only @mindx.test / @example.test allowed)
  const emailMatches = rawText.matchAll(
    /[A-Za-z0-9._%+-]+(?:@|%40)([A-Za-z0-9.-]+\.[A-Za-z]{2,})/gi
  );
  for (const m of emailMatches) {
    const domain = m[1].toLowerCase();
    if (domain !== "mindx.test" && domain !== "example.test") {
      push("REAL_EMAIL_DOMAIN", m[0]);
      break;
    }
  }

  // 4. Real Vietnamese phone numbers (compact, spaced, dotted, or dashed; synthetic 090000000x allowed)
  const phoneMatches = rawText.matchAll(
    /(?:^|[^\d])((?:\+?84|0)[\s.-]?(?:3|5|7|8|9)\d[\s.-]?\d{3}[\s.-]?\d{4}|(?:\+?84|0)[\s.-]?(?:3|5|7|8|9)\d{2}[\s.-]?\d{3}[\s.-]?\d{3})(?!\d)/g
  );
  for (const m of phoneMatches) {
    const digitsOnly = m[1].replace(/\D/g, "");
    const normalized = digitsOnly.startsWith("84") ? "0" + digitsOnly.slice(2) : digitsOnly;
    if (normalized.length === 10 && !/^090000000\d$/.test(normalized)) {
      push("REAL_PHONE_NUMBER", m[1]);
      break;
    }
  }

  // 5. Real Google Drive folder/file IDs (both in URLs and in Drive ID JSON fields; must start with ANON_)
  const driveUrlMatches = rawText.matchAll(
    /drive\.google\.com\/(?:drive\/folders|file\/d)\/([A-Za-z0-9_-]{12,})/gi
  );
  let flaggedDrive = false;
  for (const m of driveUrlMatches) {
    if (!m[1].startsWith("ANON_")) {
      push("REAL_DRIVE_ID", m[1]);
      flaggedDrive = true;
      break;
    }
  }
  if (!flaggedDrive) {
    const rawDriveFieldMatches = rawText.matchAll(
      /"(?:parentDriveFolderId|classDriveFolderId|studentDriveFolderId|targetDriveFolderId|driveFolderId|driveFileId|folderId|fileId)"\s*:\s*"([A-Za-z0-9_-]{18,})"/g
    );
    for (const m of rawDriveFieldMatches) {
      if (!m[1].startsWith("ANON_")) {
        push("REAL_DRIVE_ID", m[1]);
        break;
      }
    }
  }

  // 6. Real Windows (any drive letter A:–Z:, excluding safe `C:\ANON_SPCK\` and `C:\Users\Anon\`) or Unix home/user paths
  const winPathMatches = rawText.matchAll(
    /(?:[A-Z]:(?:\\{1,2}|\/)[^"'\r\n\\\/]+(?:\\{1,2}|\/)|(?:^|[\s"'])\/(?:Users|home)\/(?!anon\/)[A-Za-z0-9._-]+\/)/gi
  );
  for (const m of winPathMatches) {
    const seg = m[0].trim();
    if (/^[A-Z]:(?:\\{1,2}|\/)ANON_SPCK(?:\\{1,2}|\/)$/i.test(seg)) continue;
    if (/^[A-Z]:(?:\\{1,2}|\/)Users(?:\\{1,2}|\/)$/i.test(seg)) {
      const tail = rawText.slice((m.index || 0) + m[0].length, (m.index || 0) + m[0].length + 12);
      if (/^Anon(?:\\{1,2}|\/)/i.test(tail)) continue;
    }
    push("REAL_LOCAL_PATH", seg);
    break;
  }

  // 7. Real local secrets/names/class codes/dirs (case-insensitive check)
  const lower = rawText.toLowerCase();
  for (const lit of localForbiddenLiterals) {
    if (lit.length >= 4 && lower.includes(lit.toLowerCase())) {
      push("LOCAL_SECRET_OR_PII_LITERAL", `[REDACTED len=${lit.length}]`);
      break;
    }
  }

  return findings;
}
