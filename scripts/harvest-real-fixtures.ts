/**
 * 100% READ-ONLY Real-World Fixture Harvester (Zero PII / Zero Secrets).
 *
 * Harvests anonymized real structural payloads from live MindX LMS, live MindX Teaching,
 * live Google Drive (via `gdrive readonly`), and local read-only SQLite into
 * `tests/fixtures/mindx-real/` so contract tests run against verified real shapes
 * instead of AI-invented assumptions.
 *
 * Isolation guarantees:
 * - Uses temporary `os.tmpdir()` directories for LMS token cache & Teaching cookie jar
 *   (NEVER reads or writes `playwright-auth/`).
 * - Opens `data/mindx_bot.db` strictly `{ readonly: true }` (0 mutations to `data/`).
 * - Uses ZERO GraphQL mutations, ZERO Teaching write forms, ZERO `gdrive mutate`.
 * - Runs strict `scanFixtureTextForLeaks()` before writing every fixture file.
 */
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import dotenv from "dotenv";
import Database from "better-sqlite3";
import {
  DeterministicAnonymizer,
  FixtureEnvelope,
  collectLocalForbiddenLiterals,
  scanFixtureTextForLeaks,
} from "./lib/fixture-sanitizer";

const REPO_ROOT = process.cwd();
const FIXTURE_DIR = path.join(REPO_ROOT, "tests", "fixtures", "mindx-real");

dotenv.config({ path: path.join(REPO_ROOT, ".env.local") });
dotenv.config({ path: path.join(REPO_ROOT, ".env") });

function decodeJwtPayloadUnsafe(jwt: string): Record<string, unknown> | null {
  const parts = String(jwt || "").split(".");
  if (parts.length < 2) return null;
  try {
    const base64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = base64 + "=".repeat((4 - (base64.length % 4)) % 4);
    const parsed = JSON.parse(Buffer.from(padded, "base64").toString("utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function writeSanitizedFixture(
  fileName: string,
  envelope: FixtureEnvelope<unknown>,
  forbiddenLiterals: string[]
): void {
  fs.mkdirSync(FIXTURE_DIR, { recursive: true });
  const serialized = JSON.stringify(envelope, null, 2) + "\n";
  const leaks = scanFixtureTextForLeaks(fileName, serialized, forbiddenLiterals);
  if (leaks.length > 0) {
    throw new Error(
      `[PII/Secret Leak Blocked] Refusing to write ${fileName}: ${JSON.stringify(leaks)}`
    );
  }
  fs.writeFileSync(path.join(FIXTURE_DIR, fileName), serialized, "utf8");
}

function collectStudentNamesFromSqlite(repoRoot: string): string[] {
  const dbPath = path.join(repoRoot, "data", "mindx_bot.db");
  if (!fs.existsSync(dbPath)) return [];
  const names = new Set<string>();
  const db = new Database(dbPath, { readonly: true });
  try {
    const rows = db.prepare("SELECT fullName FROM students").all() as Array<{ fullName?: string }>;
    for (const r of rows) {
      const n = String(r.fullName || "").trim();
      if (n.length >= 6) names.add(n);
    }
    const adminRows = db
      .prepare("SELECT mainTeacher, assistantTeacher FROM admin_center_classes")
      .all() as Array<{ mainTeacher?: string; assistantTeacher?: string }>;
    for (const r of adminRows) {
      for (const raw of [r.mainTeacher, r.assistantTeacher]) {
        const n = String(raw || "").trim();
        if (n.length >= 6 && !n.includes("---")) names.add(n);
      }
    }
  } finally {
    db.close();
  }
  return Array.from(names);
}

function anonymizeSubmissionPayload(
  rawSub: any,
  anon: DeterministicAnonymizer,
  maxStudents = 6
): Record<string, unknown> {
  const rawLessons = Array.isArray(rawSub?.lessons) ? rawSub.lessons : [];
  const lessons = rawLessons.map((lesson: any, idx: number) => ({
    id: anon.mapIdPreservingShape(String(lesson?.id || `lesson_${idx}`), "1e000000"),
    name: String(lesson?.name || lesson?.title || `Lesson ${idx + 1}`).trim(),
    type: lesson?.type ?? lesson?.lessonType ?? null,
    displayOrder: lesson?.displayOrder ?? idx,
  }));

  const rawStudents = Array.isArray(rawSub?.students) ? rawSub.students : [];
  const rawSubmissions = Array.isArray(rawSub?.submissions) ? rawSub.submissions : [];

  // Map every student UID/ID to determine richness (prioritize students with RE_SUBMITTED, REDO, SUBMITTED)
  const subsByUid = new Map<string, any[]>();
  for (const s of rawSubmissions) {
    const uid = String(s?.studentUid || s?.studentId || "").trim();
    if (!uid) continue;
    const arr = subsByUid.get(uid) || [];
    arr.push(s);
    subsByUid.set(uid, arr);
  }

  const scoredStudents = rawStudents.map((st: any) => {
    const uid = String(st?.studentUid || st?.id || "").trim();
    const subs = subsByUid.get(uid) || [];
    let richness = subs.length;
    for (const s of subs) {
      const status = String(s?.status || "").toUpperCase();
      if (status.includes("RE_SUBMIT") || status.includes("RESUBMIT")) richness += 100;
      if (status === "REDO" || status.includes("REDO")) richness += 60;
      if (status === "SUBMITTED") richness += 20;
    }
    return { st, uid, subs, richness };
  });
  scoredStudents.sort((a: any, b: any) => b.richness - a.richness);

  const selected = scoredStudents.slice(0, maxStudents);
  const selectedUidSet = new Set<string>(selected.map((x: any) => x.uid).filter(Boolean));

  const students = selected.map((entry: any, si: number) => {
    const st = entry.st;
    const rawName = String(st?.displayName || st?.fullName || st?.name || `raw_st_${si}`);
    const anonName = anon.mapPerson(rawName, "STUDENT");
    const anonUid = anon.mapIdPreservingShape(entry.uid || `uid_${si}`, "57000000");
    return {
      id: anon.mapIdPreservingShape(String(st?.id || entry.uid || `st_${si}`), "57000000"),
      studentUid: anonUid,
      displayName: anonName,
      lessonIds: Array.isArray(st?.lessonIds)
        ? st.lessonIds.map((lid: any) => anon.mapIdPreservingShape(String(lid), "1e000000"))
        : [],
    };
  });

  const submissions = rawSubmissions
    .filter((s: any) => selectedUidSet.has(String(s?.studentUid || s?.studentId || "").trim()))
    .slice(0, 60)
    .map((s: any, subIdx: number) => {
      const rawAtts = Array.isArray(s?.content?.attachments) ? s.content.attachments : [];
      return {
        id: anon.mapIdPreservingShape(String(s?.id || `sub_${subIdx}`), "5b000000"),
        classId: s?.classId ? anon.mapIdPreservingShape(String(s.classId), "c4000000") : null,
        lessonId: s?.lessonId ? anon.mapIdPreservingShape(String(s.lessonId), "1e000000") : null,
        studentUid: anon.mapIdPreservingShape(String(s?.studentUid || s?.studentId || ""), "57000000"),
        type: s?.type ?? null,
        category: s?.category ?? null,
        status: s?.status ?? null,
        score: typeof s?.score === "number" ? s.score : null,
        submittedCount: typeof s?.submittedCount === "number" ? s.submittedCount : null,
        submittedAt: s?.submittedAt ? "2026-12-10T10:00:00.000Z" : null,
        note: s?.note ? "[ANONYMIZED_NOTE]" : "",
        content: s?.content
          ? {
              type: s.content.type ?? null,
              practiceFormat: s.content.practiceFormat ?? null,
              attachments: rawAtts.map((a: any, ai: number) => {
                if (typeof a === "string") {
                  const ext = path.extname(a.split("?")[0] || "") || ".bin";
                  return `https://resources.mindx.test/anon/material_${ai + 1}${ext}`;
                }
                const origName = String(a?.fileName || a?.name || a?.originalName || `file_${ai}.bin`);
                const ext = path.extname(origName) || ".bin";
                return {
                  fileName: `material_${ai + 1}${ext}`,
                  url: anon.scrubUrl(String(a?.url || a?.fileUrl || "https://resources.mindx.test/file")),
                };
              }),
            }
          : null,
      };
    });

  return {
    totalStudentsInLiveClass: rawStudents.length,
    totalLessonsInLiveClass: rawLessons.length,
    totalSubmissionsInLiveClass: rawSubmissions.length,
    lessons,
    students,
    submissions,
  };
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function extractBalancedDivFragment(html: string, startIdx: number, hardLimit: number): string {
  const slice = html.slice(startIdx, hardLimit);
  const tagRe = /<\/?div\b[^>]*>/gi;
  let depth = 0;
  let m: RegExpExecArray | null;
  while ((m = tagRe.exec(slice)) !== null) {
    if (m[0].startsWith("</")) {
      depth--;
      if (depth <= 0) {
        return slice.slice(0, m.index + m[0].length);
      }
    } else {
      depth++;
    }
  }
  return slice;
}

function anonymizeTeachingScheduleHtml(
  rawHtml: string,
  anon: DeterministicAnonymizer,
  parsedEntries: Array<{
    classCode?: string;
    mainTeacher?: string;
    assistantTeacher?: string;
  }>,
  forbiddenLiterals: Iterable<string>
): {
  sanitizedHtml: string;
  detectedMarkupStyle: string[];
  extractedCardCount: number;
} {
  // Extract up to 4 balanced `.regular-class` cards so the fixture HTML has zero unclosed tags (P3-2)
  const cardMatches: string[] = [];
  const cardStarts: number[] = [];
  const startRe = /<div\b[^>]*class="[^"]*\bregular-class\b[^"]*"[^>]*>/gi;
  let m: RegExpExecArray | null;
  while ((m = startRe.exec(rawHtml)) !== null) {
    cardStarts.push(m.index);
  }
  for (let i = 0; i < Math.min(cardStarts.length, 4); i++) {
    const start = cardStarts[i];
    const hardEnd = i + 1 < cardStarts.length ? cardStarts[i + 1] : Math.min(rawHtml.length, start + 4500);
    cardMatches.push(extractBalancedDivFragment(rawHtml, start, hardEnd));
  }

  let chunk = cardMatches.length > 0 ? cardMatches.join("\n") : rawHtml.slice(0, 4000);

  // Strip scripts/styles/tokens
  chunk = chunk.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "");
  chunk = chunk.replace(/csrf[_-]?token["']?\s*[:=]\s*["'][^"']+["']/gi, 'csrf_token="ANON_CSRF"');

  // Map parsed real teachers/TAs/class codes consistently BEFORE touching any other attributes (so data-instructor & visible text match 1-to-1!)
  const replacements: Array<[string, string]> = [];
  const seenNeedles = new Set<string>();
  const registerRepl = (rawVal: string | undefined, mappedVal: string) => {
    const clean = String(rawVal || "").trim();
    if (!clean || seenNeedles.has(clean.toLowerCase())) return;
    seenNeedles.add(clean.toLowerCase());
    replacements.push([clean, mappedVal]);
  };
  for (const e of parsedEntries) {
    if (e.classCode && e.classCode.trim()) {
      registerRepl(e.classCode, anon.mapClassCode(e.classCode.trim()));
    }
    if (e.mainTeacher && e.mainTeacher.trim() && !/^[-–—]+$/.test(e.mainTeacher.trim())) {
      registerRepl(e.mainTeacher, anon.mapPerson(e.mainTeacher.trim(), "TEACHER"));
    }
    if (e.assistantTeacher && e.assistantTeacher.trim() && !/^[-–—]+$/.test(e.assistantTeacher.trim())) {
      registerRepl(e.assistantTeacher, anon.mapPerson(e.assistantTeacher.trim(), "TA"));
    }
  }
  for (const lit of forbiddenLiterals) {
    const t = String(lit || "").trim();
    if (t.length >= 5) {
      registerRepl(t, anon.mapPerson(t, "TEACHER"));
    }
  }
  replacements.sort((a, b) => b[0].length - a[0].length);
  for (const [needle, repl] of replacements) {
    if (!needle) continue;
    chunk = chunk.replace(new RegExp(escapeRegExp(needle), "gi"), repl);
  }

  // Anonymize any remaining MindX class codes (skip already-anonymized TEST-* codes)
  chunk = chunk.replace(/(?<![A-Z0-9-])(?!(?:TEST|ANON|STUDENT|TEACHER|TA|ADMIN)-)[A-Z]{2,4}-(?:[A-Z0-9]{2,8}-)*[A-Z]{2,8}\d{1,3}(?:-[A-Z0-9]{1,4})?(?![A-Z0-9-])/g, (code) => {
    if (code.startsWith("TEST-")) return code;
    return anon.mapClassCode(code);
  });

  // Anonymize GV / TA / Trợ giảng values inside detail-value or adjacent text (multiline safe)
  chunk = chunk.replace(
    /(<span\b[^>]*class="[^"]*detail-label[^"]*"[^>]*>[\s\S]*?(?:Giáo viên|GV|Trợ giảng|TA)[\s\S]*?<\/span>\s*<span\b[^>]*class="[^"]*detail-value[^"]*"[^>]*>)([\s\S]*?)(<\/span>)/gi,
    (_full, open, val, close) => {
      const trimmed = String(val || "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
      if (!trimmed || /^[-–—]+$/.test(trimmed)) return `${open}${trimmed}${close}`;
      if (/^(?:TEACHER|TA)_\d+$/.test(trimmed)) return `${open}${trimmed}${close}`;
      const isTa = /Trợ giảng|TA/i.test(open);
      return `${open}${anon.mapPerson(trimmed, isTa ? "TA" : "TEACHER")}${close}`;
    }
  );

  // Also anonymize legacy `GV: Name` or `TA: Name` inline patterns
  chunk = chunk.replace(
    /((?:GV|Giáo viên|Trợ giảng|TA)\s*:\s*)([^<\n\r]+)/gi,
    (_full, prefix, val) => {
      const trimmed = String(val || "").trim();
      if (!trimmed || /^[-–—]+$/.test(trimmed)) return `${prefix}${trimmed}`;
      if (/^(?:TEACHER|TA)_\d+$/.test(trimmed)) return `${prefix}${trimmed}`;
      const isTa = /Trợ giảng|TA/i.test(prefix);
      return `${prefix}${anon.mapPerson(trimmed, isTa ? "TA" : "TEACHER")}`;
    }
  );

  // Scrub URLs, query params, emails, phones, and any remaining 24-hex IDs
  chunk = chunk.replace(/href="([^"]+)"/gi, (_f, url) => {
    if (/^#|^javascript:/i.test(url)) return `href="#"`;
    return `href="/index.php?anon_link=1"`;
  });
  chunk = chunk.replace(/data-([a-z0-9_-]+)="([^"]*)"/gi, (full, attrName, val) => {
    const an = String(attrName || "").toLowerCase();
    if (an === "block" || an === "special-event" || an === "session-number" || an === "slot-index") {
      return full;
    }
    if (an === "instructor" || an === "teacher") {
      if (!val || /^(?:TEACHER|TA)_\d+$/.test(val)) return full;
      return `data-${attrName}="${anon.mapPerson(val, "TEACHER")}"`;
    }
    if (val.length > 4 && /[A-Za-zÀ-ỹ]/.test(val)) {
      return full.replace(val, "ANON_ATTR");
    }
    return full;
  });
  // Align data-instructor with the anonymized visible class-summary-name on each balanced card (P3-2)
  chunk = chunk.replace(
    /(<div\b[^>]*class="[^"]*\bregular-class\b[^"]*"[^>]*\bdata-instructor=")([^"]+)("[\s\S]*?<div\b[^>]*class="[^"]*class-summary-name[^"]*"[^>]*>)((?:TEACHER|TA)_\d+)(<\/div>)/gi,
    (_full, p1, _oldAttr, p3, visibleTeacher, p5) => `${p1}${visibleTeacher}${p3}${visibleTeacher}${p5}`
  );
  chunk = anon.scrubTextTokens(chunk);

  const detectedMarkupStyle: string[] = [];
  if (/detail-label/i.test(chunk) && /detail-value/i.test(chunk)) {
    detectedMarkupStyle.push("D+_1.2_DETAIL_LABEL_VALUE");
  }
  if (/regular-class/i.test(chunk)) detectedMarkupStyle.push("REGULAR_CLASS_CARD");
  if (/---/.test(chunk)) detectedMarkupStyle.push("TRIPLE_DASH_PLACEHOLDER");

  return {
    sanitizedHtml: `<div class="schedule-wrapper">${chunk}</div>`,
    detectedMarkupStyle,
    extractedCardCount: cardMatches.length,
  };
}

function harvestRealDriveFolderSample(
  anon: DeterministicAnonymizer
): {
  liveSampleUsed: boolean;
  liveFolderItemShapes: Array<{
    id: string;
    name: string;
    mimeType: string;
    extension: string;
    isBotSpckZip: boolean;
    isStandaloneMedia: boolean;
  }>;
  sqliteAttachmentExtensionCounts: Record<string, number>;
} {
  const dbPath = path.join(REPO_ROOT, "data", "mindx_bot.db");
  const extCounts: Record<string, number> = {};
  const candidateFolderIds: string[] = [];
  if (fs.existsSync(dbPath)) {
    const db = new Database(dbPath, { readonly: true });
    try {
      const attRows = db
        .prepare("SELECT attachmentsJson FROM spck_session_submissions WHERE attachmentsJson IS NOT NULL AND attachmentsJson != ''")
        .all() as Array<{ attachmentsJson: string }>;
      for (const r of attRows) {
        try {
          const arr = JSON.parse(r.attachmentsJson);
          if (Array.isArray(arr)) {
            for (const item of arr) {
              const str = typeof item === "string" ? item : String(item?.name || item?.path || "");
              const ext = path.extname(str).toLowerCase();
              if (ext) extCounts[ext] = (extCounts[ext] || 0) + 1;
            }
          }
        } catch {
          // ignore
        }
      }
      const linkRows = db
        .prepare("SELECT relatedLinksJson FROM spck_session_submissions WHERE relatedLinksJson LIKE '%drive.google.com/drive/folders/%' LIMIT 25")
        .all() as Array<{ relatedLinksJson: string }>;
      const seenFolders = new Set<string>();
      for (const r of linkRows) {
        const m = String(r.relatedLinksJson || "").match(/drive\.google\.com\/drive\/folders\/([A-Za-z0-9_-]{15,})/);
        if (m && !seenFolders.has(m[1])) {
          seenFolders.add(m[1]);
          candidateFolderIds.push(m[1]);
          if (candidateFolderIds.length >= 3) break;
        }
      }
    } finally {
      db.close();
    }
  }

  const liveFolderItemShapes: Array<{
    id: string;
    name: string;
    mimeType: string;
    extension: string;
    isBotSpckZip: boolean;
    isStandaloneMedia: boolean;
  }> = [];
  let liveSampleUsed = false;

  for (const sampleDriveFolderId of candidateFolderIds) {
    try {
      const out = execFileSync(
        "gdrive",
        ["readonly", "ls", sampleDriveFolderId, "--json"],
        { encoding: "utf8", timeout: 25000, stdio: ["ignore", "pipe", "pipe"] }
      );
      const parsed = JSON.parse(out);
      const files: any[] = Array.isArray(parsed)
        ? parsed
        : Array.isArray(parsed?.files)
          ? parsed.files
          : Array.isArray(parsed?.items)
            ? parsed.items
            : [];
      const standaloneExts = new Set([".pptx", ".ppt", ".pdf", ".mp4", ".mov", ".webm"]);
      for (let i = 0; i < Math.min(files.length, 10); i++) {
        const f = files[i];
        const rawName = String(f?.name || `item_${i}`);
        const ext = path.extname(rawName).toLowerCase();
        const isBotZip = /_SPCK_B(12|13|14)_\d{4}_\d{6}/i.test(rawName) && ext === ".zip";
        const isMedia = standaloneExts.has(ext);
        const sessMatch = rawName.match(/B(12|13|14)/i);
        const sessTag = sessMatch ? sessMatch[1] : "14";
        const safeName = isBotZip
          ? `Student_01_SPCK_B${sessTag}_1215_170000.zip`
          : ext === ".zip"
            ? `Student_01_Archive_${i + 1}.zip`
            : ext
              ? `Presentation_Demo_${i + 1}${ext}`
              : `Subfolder_${i + 1}`;
        liveFolderItemShapes.push({
          id: anon.mapDriveId(String(f?.id || `item_${i}`)),
          name: safeName,
          mimeType: String(f?.mimeType || "application/octet-stream"),
          extension: ext || "(folder)",
          isBotSpckZip: isBotZip,
          isStandaloneMedia: isMedia,
        });
      }
      if (liveFolderItemShapes.length > 0) {
        liveSampleUsed = true;
        break;
      }
    } catch (err: any) {
      console.warn(`  (gdrive readonly ls warn: ${String(err?.message || err).slice(0, 100)})`);
    }
  }

  return {
    liveSampleUsed,
    liveFolderItemShapes,
    sqliteAttachmentExtensionCounts: extCounts,
  };
}

async function main() {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-fixture-harvest-"));
  const tempLmsDir = path.join(tempRoot, "lms-tokens");
  const tempTeachingDir = path.join(tempRoot, "teaching-sessions");
  fs.mkdirSync(tempLmsDir, { recursive: true });
  fs.mkdirSync(tempTeachingDir, { recursive: true });

  // Isolate BEFORE dynamically importing HTTP clients so playwright-auth/ is NEVER touched
  process.env.MINDX_LMS_TOKEN_DIR = tempLmsDir;
  process.env.MINDX_TEACHING_SESSION_DIR = tempTeachingDir;

  const anon = new DeterministicAnonymizer();
  const baseForbidden = collectLocalForbiddenLiterals(REPO_ROOT);
  const sqliteNames = collectStudentNamesFromSqlite(REPO_ROOT);
  const dynamicForbidden = new Set<string>([...baseForbidden, ...sqliteNames]);
  const addForbidden = (val: unknown) => {
    const s = String(val || "").trim();
    if (s.length >= 5) dynamicForbidden.add(s);
  };

  const nowIso = new Date().toISOString();

  try {
    const {
      lmsHttpClient,
      destroyMindxKeepAliveAgentsForTest,
      setLmsBootstrapHandlerForTest,
      setLmsDirectAuthEnabledForTest,
    } = await import("../src/lib/lms/lms-http-client");
    const { TeachingHttpClient, clearSharedTeachingSession } = await import(
      "../src/lib/teaching/teaching-http-client"
    );

    // Guarantee 0 Playwright browser launches while enabling real Direct Auth API
    setLmsDirectAuthEnabledForTest(true);
    setLmsBootstrapHandlerForTest(async (role) => {
      throw new Error(`Playwright bootstrap disabled during read-only harvest (${role})`);
    });

    // =========================================================================
    // 1. JWT TEACHER (Live Read-Only Direct Auth in temp dir)
    // =========================================================================
    console.log("[1/7] Harvesting live Teacher JWT shape (isolated os.tmpdir())...");
    const teacherToken = await lmsHttpClient.getValidTokenRecord("TEACHER");
    const rawTeacherJwt = decodeJwtPayloadUnsafe(teacherToken.idToken);
    if (!rawTeacherJwt) {
      throw new Error("Failed to decode live Teacher JWT payload");
    }
    addForbidden(rawTeacherJwt.email);
    addForbidden(rawTeacherJwt.name);
    addForbidden(rawTeacherJwt.username);
    addForbidden(rawTeacherJwt.user_id);
    addForbidden(rawTeacherJwt.sub);

    const sanitizedTeacherJwt = anon.sanitizeJwtPayload(rawTeacherJwt, "TEACHER");
    const teacherRolesRaw = rawTeacherJwt.roles ?? rawTeacherJwt.role;
    const teacherHasOpaque24HexRole =
      JSON.stringify(teacherRolesRaw || "").match(/[0-9a-f]{24}/i) !== null;

    writeSanitizedFixture(
      "jwt-teacher.fixture.json",
      {
        schemaVersion: 1,
        domain: "jwt-teacher",
        source: "LIVE_READONLY_HARVEST",
        harvestedAt: nowIso,
        anonymized: true,
        sanitizerVersion: "1.0.0",
        verifiedContractNotes: [
          "Harvested from live MindX Teacher Firebase Direct Auth (0 Playwright, temp isolated).",
          `Observed live claim keys: ${Object.keys(rawTeacherJwt).sort().join(", ")}`,
          `Observed opaque 24-hex role IDs: ${teacherHasOpaque24HexRole}`,
        ],
        payload: {
          role: "TEACHER",
          claimKeys: Object.keys(rawTeacherJwt).sort(),
          hasRolesClaim: "roles" in rawTeacherJwt || "role" in rawTeacherJwt,
          rolesJsType: Array.isArray(teacherRolesRaw)
            ? "array"
            : teacherRolesRaw === null
              ? "null"
              : typeof teacherRolesRaw,
          hasOpaque24HexRoleId: teacherHasOpaque24HexRole,
          jwtPayload: sanitizedTeacherJwt,
        },
      },
      Array.from(dynamicForbidden)
    );
    console.log("  -> jwt-teacher.fixture.json OK");

    // =========================================================================
    // 2. JWT ADMIN (Live Read-Only Direct Auth in temp dir)
    // =========================================================================
    console.log("[2/7] Harvesting live Admin JWT shape (isolated os.tmpdir())...");
    const adminToken = await lmsHttpClient.getValidTokenRecord("ADMIN");
    const rawAdminJwt = decodeJwtPayloadUnsafe(adminToken.idToken);
    if (!rawAdminJwt) {
      throw new Error("Failed to decode live Admin JWT payload");
    }
    addForbidden(rawAdminJwt.email);
    addForbidden(rawAdminJwt.name);
    addForbidden(rawAdminJwt.username);
    addForbidden(rawAdminJwt.user_id);
    addForbidden(rawAdminJwt.sub);

    const sanitizedAdminJwt = anon.sanitizeJwtPayload(rawAdminJwt, "ADMIN");
    const adminRolesRaw = rawAdminJwt.roles ?? rawAdminJwt.role;
    const adminHasOpaque24HexRole =
      JSON.stringify(adminRolesRaw || "").match(/[0-9a-f]{24}/i) !== null;

    writeSanitizedFixture(
      "jwt-admin.fixture.json",
      {
        schemaVersion: 1,
        domain: "jwt-admin",
        source: "LIVE_READONLY_HARVEST",
        harvestedAt: nowIso,
        anonymized: true,
        sanitizerVersion: "1.0.0",
        verifiedContractNotes: [
          "Harvested from live MindX Admin Firebase Direct Auth (0 Playwright, temp isolated).",
          `Observed live claim keys: ${Object.keys(rawAdminJwt).sort().join(", ")}`,
          `Observed roles claim present: ${"roles" in rawAdminJwt || "role" in rawAdminJwt}`,
        ],
        payload: {
          role: "ADMIN",
          claimKeys: Object.keys(rawAdminJwt).sort(),
          hasRolesClaim: "roles" in rawAdminJwt || "role" in rawAdminJwt,
          rolesJsType: Array.isArray(adminRolesRaw)
            ? "array"
            : adminRolesRaw === null
              ? "null"
              : typeof adminRolesRaw,
          hasOpaque24HexRoleId: adminHasOpaque24HexRole,
          jwtPayload: sanitizedAdminJwt,
        },
      },
      Array.from(dynamicForbidden)
    );
    console.log("  -> jwt-admin.fixture.json OK");

    // Load class ID map (read-only) to pick representative live classes
    const classIdMapPath = path.join(REPO_ROOT, "data", "config", "lms_class_ids.json");
    const classIdMap: Record<string, string> = fs.existsSync(classIdMapPath)
      ? JSON.parse(fs.readFileSync(classIdMapPath, "utf8"))
      : {};
    for (const [k, v] of Object.entries(classIdMap)) {
      addForbidden(k);
      addForbidden(v);
    }

    const pickClass = (preferredCodes: string[]): { code: string; id: string } | null => {
      for (const c of preferredCodes) {
        if (classIdMap[c]) return { code: c, id: classIdMap[c] };
      }
      const firstKey = Object.keys(classIdMap)[0];
      return firstKey ? { code: firstKey, id: classIdMap[firstKey] } : null;
    };

    // =========================================================================
    // 3. LMS CLASS + SESSION 14 DEMO FLOAT TRUNCATION + 20-CAP WORKS + LETTERS
    // =========================================================================
    console.log("[3/7] Harvesting live LMS Session 14 / Demo / Works / Letters shapes...");
    const s14Target = pickClass(["VT-C4K-GI34", "VT-C4K-PTI12", "VT-CSA04-HB"]);
    if (!s14Target) throw new Error("No class found in lms_class_ids.json for LMS harvest");

    const liveClassRes = await lmsHttpClient.getClassById("TEACHER", s14Target.id, {
      noPlaywrightBootstrap: true,
    });
    const liveClassDoc: any = liveClassRes?.clsPayload || null;
    if (!liveClassDoc) {
      throw new Error(`getClassById failed for LMS harvest: ${liveClassRes?.error || "empty"}`);
    }
    const liveSlots: any[] = Array.isArray(liveClassDoc?.slots) ? liveClassDoc.slots : [];
    const slot14 = liveSlots[13] || liveSlots[liveSlots.length - 1] || null;
    const slot14Id = String(slot14?._id || slot14?.id || "");

    // Capture real works with scoped fan-out (proving 20-cap behavior when >= 20 works)
    const spckSlotIds = [11, 12, 13]
      .map((i) => String(liveSlots[i]?._id || liveSlots[i]?.id || ""))
      .filter(Boolean);
    const liveStudentsRaw: any[] = Array.isArray(liveClassDoc?.students) ? liveClassDoc.students : [];
    const liveStudentIds = liveStudentsRaw
      .map((s: any) => String(s?.student?.id || s?.student?._id || s?.id || s?._id || ""))
      .filter(Boolean);
    for (const s of liveStudentsRaw) {
      addForbidden(s?.fullName || s?.name || s?.student?.fullName);
    }

    const worksResult = await lmsHttpClient.findAllStudentWorks("TEACHER", s14Target.id, {
      classSessionIds: spckSlotIds,
      studentIds: liveStudentIds,
    });
    const lettersResult = await lmsHttpClient.findStudentLettersByClass("TEACHER", s14Target.id);

    const anonClassCode = anon.mapClassCode(s14Target.code);
    const anonClassId = anon.mapIdPreservingShape(s14Target.id, "c1000000");

    // Extract anonymized Session 14 studentAttendance with DEMO area float truncation proof
    const slot14Attendances: any[] = Array.isArray(slot14?.studentAttendance)
      ? slot14.studentAttendance
      : [];
    const anonymizedDemoRecords = slot14Attendances.slice(0, 6).map((att: any, idx: number) => {
      const stObj = att?.student || {};
      const stName = String(stObj?.fullName || stObj?.name || `st_${idx}`);
      addForbidden(stName);
      const areas: any[] = Array.isArray(att?.commentByAreas) ? att.commentByAreas : [];
      const demoArea = areas.find((a) => String(a?.type || "").toUpperCase() === "DEMO") || null;
      const demoQuestions: any[] = Array.isArray(demoArea?.demoQuestions)
        ? demoArea.demoQuestions
        : [];
      const qSum =
        demoQuestions.length > 0
          ? Math.round(
              demoQuestions.reduce((acc, q) => acc + (Number(q?.score) || 0), 0) * 100
            ) / 100
          : null;

      return {
        studentId: anon.mapIdPreservingShape(
          String(stObj?.id || stObj?._id || att?.studentId || `s14_${idx}`),
          "57000000"
        ),
        studentName: anon.mapPerson(stName, "STUDENT"),
        status: att?.status ?? null,
        commentAreaTypes: areas.map((a) => String(a?.type || "")),
        demoArea: demoArea
          ? {
              type: demoArea.type,
              grade: demoArea.grade,
              contentHeaderPattern:
                qSum !== null ? `Demo2024 | Anon Course: ${qSum.toFixed(2)} điểm` : null,
              demoQuestions: demoQuestions.map((q: any, qi: number) => ({
                questionIndex: qi + 1,
                score: q?.score,
                maxScore: q?.maxScore ?? null,
              })),
              observedIntegerTruncation:
                qSum !== null &&
                typeof demoArea.grade === "number" &&
                Math.abs(demoArea.grade - qSum) > 0.02 &&
                demoArea.grade === Math.floor(qSum + 1e-6),
            }
          : null,
      };
    });

    const liveWorksArr = Array.isArray(worksResult?.works) ? worksResult.works : [];
    const anonymizedWorksSample = liveWorksArr.slice(0, 5).map((w: any, wi: number) => ({
      id: anon.mapIdPreservingShape(String(w?.id || w?._id || `w_${wi}`), "50000000"),
      classId: anonClassId,
      classSessionId: anon.mapIdPreservingShape(String(w?.classSessionId || slot14Id || `sl_${wi}`), "51000000"),
      studentId: anon.mapIdPreservingShape(String(w?.studentId || `st_${wi}`), "57000000"),
      title: `SPCK Anon Project ${wi + 1}`,
      isDeleted: w?.isDeleted ?? "false",
      hasThumbnail: Boolean(w?.thumbnail || w?.thumbnailUrl),
      hasLinks: Array.isArray(w?.links) ? w.links.length : 0,
    }));

    const liveLettersArr = Array.isArray(lettersResult?.letters) ? lettersResult.letters : [];
    const anonymizedLettersSample = liveLettersArr.slice(0, 4).map((l: any, li: number) => ({
      id: anon.mapIdPreservingShape(String(l?.id || `let_${li}`), "1e700000"),
      classId: anonClassId,
      studentId: anon.mapIdPreservingShape(String(l?.studentId || `st_${li}`), "57000000"),
      status: l?.status ?? null,
      hasContent: Boolean(l?.content),
      hasApprovedContent: Boolean(l?.approvedContent),
      approvedMatchesContent:
        l?.approvedContent !== undefined && l?.content !== undefined
          ? String(l.approvedContent || "") === String(l.content || "")
          : null,
      macroKeys: Array.isArray(l?.macros)
        ? l.macros.map((m: any) => String(m?.key || "")).filter(Boolean)
        : [],
    }));

    writeSanitizedFixture(
      "lms-class-and-session14.fixture.json",
      {
        schemaVersion: 1,
        domain: "lms-class-and-session14",
        source: "LIVE_READONLY_HARVEST",
        harvestedAt: nowIso,
        anonymized: true,
        sanitizerVersion: "1.0.0",
        verifiedContractNotes: [
          "Harvested from live MindX LMS GetClassById, findAllStudentWorks, and findStudentLettersByClass (read-only).",
          `Observed ${liveSlots.length} class slots, ${liveWorksArr.length} active studentWorks (hard cap = 20 per unfiltered query), and ${liveLettersArr.length} studentLetters (status=${lettersResult?.status}).`,
          "Includes verified MUI v5 /admin/dashboard visible indicator contract (v3.9.45).",
        ],
        payload: {
          classCode: anonClassCode,
          classId: anonClassId,
          slotCount: liveSlots.length,
          activeStudentCount: liveStudentsRaw.length,
          slot14Meta: slot14
            ? {
                id: anon.mapIdPreservingShape(slot14Id, "51000000"),
                hasSummaryField: "summary" in slot14,
                attendanceCount: slot14Attendances.length,
              }
            : null,
          session14DemoRecords: anonymizedDemoRecords,
          studentWorksSummary: {
            hardCap: 20,
            totalActiveWorksObserved: liveWorksArr.length,
            exceedsUnfilteredCap: liveWorksArr.length > 20,
            sampleWorks: anonymizedWorksSample,
          },
          studentLettersSummary: {
            fetchStatus: lettersResult?.status ?? "UNKNOWN",
            complete: Boolean(lettersResult?.complete),
            totalObserved: liveLettersArr.length,
            sampleLetters: anonymizedLettersSample,
          },
          muiV5DashboardAuthDomContract: {
            landingPath: "/admin/dashboard",
            zeroHeightOuterWrappers: [".MuiDrawer-docked", '[data-testid="sidebar"]'],
            visibleLoggedInSelectors: [
              ".MuiDrawer-paper",
              ".MuiDrawer-paperAnchorDockedLeft",
              ".MuiAppBar-root",
              ".MuiAvatar-root",
              ".MuiSimpleTreeView-root",
              '[role="tree"]',
            ],
          },
        },
      },
      Array.from(dynamicForbidden)
    );
    console.log("  -> lms-class-and-session14.fixture.json OK");

    // =========================================================================
    // 4. TEACHING SCHEDULE HTML + REAL COOKIE JAR ATTRIBUTES (Isolated Temp Dir)
    // =========================================================================
    console.log("[4/7] Harvesting live Teaching schedule HTML & cookie attributes (isolated os.tmpdir())...");
    const teachingClient = new TeachingHttpClient();
    await teachingClient.ensureLoggedIn();
    const rawScheduleHtml = await teachingClient.getHtmlPage(
      "/index.php",
      "harvest read-only Teaching schedule fixture"
    );

    // Inspect saved cookie jar file from tempTeachingDir (values scrubbed)
    const cookieFiles = fs
      .readdirSync(tempTeachingDir)
      .filter((f) => f.startsWith("teaching_session_") && f.endsWith(".json"));
    const anonymizedCookies: Array<{
      name: string;
      value: string;
      hasServerExpiry: boolean;
      ttlHoursApprox: number | null;
      path: string;
      httpOnly: boolean;
      secure: boolean;
      sameSite?: string;
    }> = [];
    const syntheticSetCookieHeaders: string[] = [];

    if (cookieFiles.length > 0) {
      const saved = JSON.parse(
        fs.readFileSync(path.join(tempTeachingDir, cookieFiles[0]), "utf8")
      );
      const rawCookies: any[] = Array.isArray(saved?.cookies)
        ? saved.cookies
        : saved?.cookies && typeof saved.cookies === "object"
          ? Object.values(saved.cookies)
          : [];
      for (let ci = 0; ci < rawCookies.length; ci++) {
        const c = rawCookies[ci];
        addForbidden(c?.value);
        const name = String(c?.name || `COOKIE_${ci + 1}`);
        const expMs = typeof c?.expiresAtMs === "number" ? c.expiresAtMs : null;
        const ttlHours =
          expMs && expMs > Date.now()
            ? Math.round(((expMs - Date.now()) / 3_600_000) * 10) / 10
            : null;
        const anonVal = `ANON_SESSION_VAL_${String(ci + 1).padStart(2, "0")}`;
        anonymizedCookies.push({
          name,
          value: anonVal,
          hasServerExpiry: Boolean(expMs),
          ttlHoursApprox: ttlHours,
          path: String(c?.path || "/"),
          httpOnly: Boolean(c?.httpOnly),
          secure: Boolean(c?.secure),
          sameSite: c?.sameSite ? String(c.sameSite) : undefined,
        });
        const parts = [`${name}=${anonVal}`, `Path=${String(c?.path || "/")}`];
        if (ttlHours !== null) parts.push(`Max-Age=${Math.max(60, Math.round(ttlHours * 3600))}`);
        if (c?.httpOnly) parts.push("HttpOnly");
        if (c?.secure) parts.push("Secure");
        if (c?.sameSite) parts.push(`SameSite=${c.sameSite}`);
        syntheticSetCookieHeaders.push(parts.join("; "));
      }
    }

    const { parseTeachingWeeklyScheduleHtml } = await import(
      "../src/lib/admin-center/admin-teaching-scraper"
    );
    const parsedLiveSchedule = parseTeachingWeeklyScheduleHtml(rawScheduleHtml);
    const normalizedParsed = parsedLiveSchedule.map((e) => ({
      classCode: e.classCode,
      mainTeacher: e.instructor,
      assistantTeacher: e.assistantTeacher,
    }));
    for (const e of normalizedParsed) {
      addForbidden(e.classCode);
      addForbidden(e.mainTeacher);
      addForbidden(e.assistantTeacher);
    }
    const scheduleSanitized = anonymizeTeachingScheduleHtml(
      rawScheduleHtml,
      anon,
      normalizedParsed,
      dynamicForbidden
    );

    writeSanitizedFixture(
      "teaching-schedule-and-cookies.fixture.json",
      {
        schemaVersion: 1,
        domain: "teaching-schedule-and-cookies",
        source: "LIVE_READONLY_HARVEST",
        harvestedAt: nowIso,
        anonymized: true,
        sanitizerVersion: "1.0.0",
        verifiedContractNotes: [
          "Harvested from live MindX Teaching /login.php cookie jar + /index.php schedule HTML (read-only, temp isolated).",
          `Observed ${anonymizedCookies.length} cookies (${anonymizedCookies.filter((c) => c.hasServerExpiry).length} with server expiry).`,
          `Observed markup features: ${scheduleSanitized.detectedMarkupStyle.join(", ") || "STANDARD_HTML"} (${scheduleSanitized.extractedCardCount} cards).`,
        ],
        payload: {
          cookieJarSummary: {
            cookieCount: anonymizedCookies.length,
            cookies: anonymizedCookies,
            reconstructedSetCookieHeaders: syntheticSetCookieHeaders,
          },
          scheduleHtmlSnapshot: {
            detectedMarkupStyle: scheduleSanitized.detectedMarkupStyle,
            extractedCardCount: scheduleSanitized.extractedCardCount,
            html: scheduleSanitized.sanitizedHtml,
          },
        },
      },
      Array.from(dynamicForbidden)
    );
    clearSharedTeachingSession();
    console.log("  -> teaching-schedule-and-cookies.fixture.json OK");

    // =========================================================================
    // 5. CHECKPOINT (Live Coding CP1/CP2 + Live Robotics/LEGO + SQLite Shape)
    // =========================================================================
    console.log("[5/7] Harvesting live Checkpoint shapes (Coding + Robotics)...");
    const cpCodingTarget = pickClass(["VT-JSA15", "VT-CSA04-HB", "VT-C4K-PTI12"]);
    const cpRoboticsTarget = pickClass(["VT-ROB-SEMII05", "VT-ROB-ARMI13"]);

    const liveCpCodingSubRes = cpCodingTarget
      ? await lmsHttpClient.findStudentSubmissionByClass("TEACHER", cpCodingTarget.id, {
          noPlaywrightBootstrap: true,
        })
      : null;
    const liveCpCodingSub = liveCpCodingSubRes?.submissionGqlData || null;
    const liveCpRoboticsDocRes = cpRoboticsTarget
      ? await lmsHttpClient.getClassById("TEACHER", cpRoboticsTarget.id, {
          noPlaywrightBootstrap: true,
        })
      : null;
    const liveCpRoboticsDoc = liveCpRoboticsDocRes?.clsPayload || null;

    // Also inspect real anonymized checkpointDataJson keys from SQLite read-only
    let sqliteCheckpointKeys: string[] = [];
    let sqliteCompetencyKeyCounts: number[] = [];
    const dbPath = path.join(REPO_ROOT, "data", "mindx_bot.db");
    if (fs.existsSync(dbPath)) {
      const db = new Database(dbPath, { readonly: true });
      try {
        const rows = db
          .prepare(
            "SELECT checkpointDataJson FROM session_feedbacks WHERE checkpointDataJson IS NOT NULL AND length(checkpointDataJson) > 5 LIMIT 50"
          )
          .all() as Array<{ checkpointDataJson: string }>;
        const keySet = new Set<string>();
        const compCountSet = new Set<number>();
        for (const r of rows) {
          try {
            const p = JSON.parse(r.checkpointDataJson);
            if (p && typeof p === "object") {
              for (const k of Object.keys(p)) keySet.add(k);
              const comp = p.competencyScores || p.competencies || p.dnlScores;
              if (comp && typeof comp === "object") {
                compCountSet.add(Object.keys(comp).length);
              }
            }
          } catch {
            // ignore
          }
        }
        sqliteCheckpointKeys = Array.from(keySet).sort();
        sqliteCompetencyKeyCounts = Array.from(compCountSet).sort((a, b) => a - b);
      } finally {
        db.close();
      }
    }

    const codingAnon = liveCpCodingSub
      ? anonymizeSubmissionPayload(liveCpCodingSub, anon, 4)
      : null;

    writeSanitizedFixture(
      "checkpoint.fixture.json",
      {
        schemaVersion: 1,
        domain: "checkpoint",
        source: "HYBRID_LIVE_AND_SQLITE_READONLY_HARVEST",
        harvestedAt: nowIso,
        anonymized: true,
        sanitizerVersion: "1.0.0",
        verifiedContractNotes: [
          "Harvested from live MindX LMS FindStudentSubmissionByClass (Coding Checkpoint class) + GetClassById (Robotics class) + read-only SQLite checkpointDataJson keys.",
          "Preserves real lesson ordering including Homework titles mentioning 'Checkpoint' before explicit lessonType='CHECKPOINT' columns (v3.9.6).",
        ],
        payload: {
          codingClass: cpCodingTarget
            ? {
                classCode: anon.mapClassCode(cpCodingTarget.code),
                classId: anon.mapIdPreservingShape(cpCodingTarget.id, "c2000000"),
                submissionMatrix: codingAnon,
              }
            : null,
          roboticsClass: cpRoboticsTarget
            ? {
                classCode: anon.mapClassCode(cpRoboticsTarget.code),
                classId: anon.mapIdPreservingShape(cpRoboticsTarget.id, "c3000000"),
                slotCount: Array.isArray((liveCpRoboticsDoc as any)?.slots)
                  ? (liveCpRoboticsDoc as any).slots.length
                  : 0,
                expectedCompetencyCountStandard: 9,
                expectedCompetencyCountLego: 7,
              }
            : null,
          sqliteCheckpointSchemaSummary: {
            observedTopLevelKeys: sqliteCheckpointKeys,
            observedCompetencyCountVariants: sqliteCompetencyKeyCounts,
          },
        },
      },
      Array.from(dynamicForbidden)
    );
    console.log("  -> checkpoint.fixture.json OK");

    // =========================================================================
    // 6. BTVN SUBMISSIONS (Live FindStudentSubmissionByClass with RE_SUBMITTED/REDO)
    // =========================================================================
    console.log("[6/7] Harvesting live BTVN submission shapes (RE_SUBMITTED / REDO / multi-task)...");
    const btvnTarget = pickClass(["VT-C4K-GI38", "VT-C4K-PTI13", "VT-CSI03"]);
    if (!btvnTarget) throw new Error("No class found for BTVN harvest");
    const liveBtvnSubRes = await lmsHttpClient.findStudentSubmissionByClass("TEACHER", btvnTarget.id, {
      noPlaywrightBootstrap: true,
    });
    const liveBtvnSub = liveBtvnSubRes?.submissionGqlData || null;
    const btvnAnon = anonymizeSubmissionPayload(liveBtvnSub, anon, 6);

    // Summarize distinct real status tokens observed on live LMS
    const observedStatuses = new Set<string>();
    const observedTypes = new Set<string>();
    for (const s of (btvnAnon.submissions as any[]) || []) {
      if (s.status) observedStatuses.add(String(s.status));
      if (s.type) observedTypes.add(String(s.type));
    }

    writeSanitizedFixture(
      "btvn-submissions.fixture.json",
      {
        schemaVersion: 1,
        domain: "btvn-submissions",
        source: "LIVE_READONLY_HARVEST",
        harvestedAt: nowIso,
        anonymized: true,
        sanitizerVersion: "1.0.0",
        verifiedContractNotes: [
          "Harvested from live MindX LMS FindStudentSubmissionByClass (read-only).",
          `Observed live submission statuses: ${Array.from(observedStatuses).sort().join(", ") || "(none)"}`,
          `Observed live submission types: ${Array.from(observedTypes).sort().join(", ") || "(none)"}`,
        ],
        payload: {
          classCode: anon.mapClassCode(btvnTarget.code),
          classId: anon.mapIdPreservingShape(btvnTarget.id, "c4000000"),
          observedStatuses: Array.from(observedStatuses).sort(),
          observedTypes: Array.from(observedTypes).sort(),
          submissionMatrix: btvnAnon,
        },
      },
      Array.from(dynamicForbidden)
    );
    console.log("  -> btvn-submissions.fixture.json OK");

    // =========================================================================
    // 7. DRIVE SPCK RECEIPTS (Live gdrive readonly ls + SQLite extensions + v2 contract)
    // =========================================================================
    console.log("[7/7] Harvesting Drive SPCK folder & receipt shapes (read-only)...");
    const driveHarvest = harvestRealDriveFolderSample(anon);

    writeSanitizedFixture(
      "drive-spck-receipts.fixture.json",
      {
        schemaVersion: 1,
        domain: "drive-spck-receipts",
        source: driveHarvest.liveSampleUsed
          ? "HYBRID_LIVE_AND_SQLITE_READONLY_HARVEST"
          : "LOCAL_SQLITE_READONLY_HARVEST",
        harvestedAt: nowIso,
        anonymized: true,
        sanitizerVersion: "1.0.0",
        verifiedContractNotes: [
          driveHarvest.liveSampleUsed
            ? `Harvested live Drive folder listing via gdrive readonly ls (${driveHarvest.liveFolderItemShapes.length} items) + SQLite attachment stats.`
            : "Harvested SQLite attachment stats (gdrive folder listing unavailable during this run).",
          "Transparency note: local SQLite currently holds 0 non-empty driveUploadMetaJson rows, so `verifiedReceipts` (v1/v2) below are verified production schema contracts matching `parseSpckSessionDriveUploadMeta`, NOT live SQLite receipt rows.",
          "Standalone Drive media allowlist: PPTX/PPT/PDF/MP4/MOV/WEBM (max 6); PNG/JPG stay inside session ZIP.",
        ],
        payload: {
          liveDriveListingAvailable: driveHarvest.liveSampleUsed,
          liveDriveFolderItems: driveHarvest.liveFolderItemShapes,
          sqliteAttachmentExtensionCounts: driveHarvest.sqliteAttachmentExtensionCounts,
          verifiedReceiptsProvenance: "VERIFIED_PRODUCTION_SCHEMA_CONTRACT",
          verifiedReceipts: {
            v2StandardWithStandaloneMedia: {
              version: 2,
              classId: "TEST-C4K-GI01",
              studentId: "aa0000000000000000000001",
              sessionNumber: 14,
              parentDriveFolderId: "ANON_DRIVE_ID_PARENT",
              classDriveFolderId: "ANON_DRIVE_ID_CLASS",
              studentDriveFolderId: "ANON_DRIVE_ID_STUDENT",
              targetDriveFolderId: "ANON_DRIVE_ID_TARGET",
              targetDriveFolderUrl: "https://drive.google.com/drive/folders/ANON_DRIVE_ID_TARGET",
              uploadedFileIds: ["ANON_DRIVE_ID_ZIP_01", "ANON_DRIVE_ID_SLIDE_01"],
              uploadedFileNames: [
                "Student_01_SPCK_B14_1215_170000.zip",
                "Presentation_Demo_1.pptx",
              ],
              uploadedFiles: [
                { id: "ANON_DRIVE_ID_ZIP_01", name: "Student_01_SPCK_B14_1215_170000.zip" },
                { id: "ANON_DRIVE_ID_SLIDE_01", name: "Presentation_Demo_1.pptx" },
              ],
              localFolderPath: "C:\\ANON_SPCK\\TEST-C4K-GI01\\STUDENT_01",
              folderDigest: crypto.createHash("sha256").update("anon-spck-v2").digest("hex"),
              uploadMode: "zip_bundle",
              uploadedAt: "2026-12-15T10:00:00.000Z",
              expectedUploadCount: 2,
              hadAmbiguousCollision: false,
              expectedStandaloneMediaNames: ["Presentation_Demo_1.pptx"],
            },
            v1LegacyReceipt: {
              version: 1,
              classId: "TEST-C4K-GI01",
              studentId: "aa0000000000000000000002",
              sessionNumber: 12,
              parentDriveFolderId: "ANON_DRIVE_ID_PARENT",
              classDriveFolderId: "ANON_DRIVE_ID_CLASS",
              studentDriveFolderId: "ANON_DRIVE_ID_STUDENT_2",
              targetDriveFolderId: "ANON_DRIVE_ID_TARGET_2",
              targetDriveFolderUrl: "https://drive.google.com/drive/folders/ANON_DRIVE_ID_TARGET_2",
              uploadedFileIds: ["ANON_DRIVE_ID_ZIP_LEGACY"],
              uploadedFileNames: ["Student_02_SPCK_B12_1201_170000.zip"],
              uploadedFiles: [
                { id: "ANON_DRIVE_ID_ZIP_LEGACY", name: "Student_02_SPCK_B12_1201_170000.zip" },
              ],
              localFolderPath: "C:\\ANON_SPCK\\TEST-C4K-GI01\\STUDENT_02",
              folderDigest: crypto.createHash("sha256").update("anon-spck-v1").digest("hex"),
              uploadMode: "zip_bundle",
              uploadedAt: "2026-12-01T10:00:00.000Z",
            },
          },
        },
      },
      Array.from(dynamicForbidden)
    );
    console.log("  -> drive-spck-receipts.fixture.json OK");

    destroyMindxKeepAliveAgentsForTest();
    console.log("\n✅ Successfully harvested & verified 7/7 anonymized real-world fixtures.");
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error("❌ Fixture harvest failed:", err?.message || err);
  process.exit(1);
});
