/**
 * Isolated Test Suite for v3.9.64 — Parent Study Materials (15 Coding Course PDFs + 118 Robotics Per-Session Slides)
 *
 * Runs 100% inside os.tmpdir() with ZERO writes to real data/ or protected files.
 * Verifies SHA-256 of protected production files before & after execution.
 *
 * Suites:
 * - [SM-01] Data Integrity (`data/config/courses_syllabus.json`, read-only):
 *   - 15 Coding courses have exact course-level Drive PDF URLs and 0 session-level URLs.
 *   - 9 Official Robotics courses have exact per-session Drive slide counts (total 118),
 *     0 course-level URLs, exact 8 missing sessions empty, and exact PREI B14 URL.
 *   - Legacy `ROB` (if present) remains untouched (0 course/session URLs).
 *   - All 133 Drive IDs are 100% unique (0 duplicates), match strict Drive view URL regex,
 *     0 `studyMaterialsLabel` keys anywhere, and 0 empty session topics.
 * - [SM-02] Zalo & Resolution Engine (`resolveSessionStudyMaterials` + `buildAutoZaloBroadcastText`):
 *   - Precedence `session > course > ""`, whitespace trimming, fallback on empty/invalid sessionNumber.
 *   - Coding `PTA` B1 & `GI` B5 embed exact course PDF URL + default label `"Tài liệu / học liệu khóa học"`.
 *   - Robotics `PREB` B1 vs `PREB` B2 embed 2 distinct exact session slide URLs + default label.
 *   - Robotics missing sessions (`PREA` B14, `PREI` B13, `ARMA` B13/B14) omit study-materials link (0 leak).
 *   - Robotics `PREI` B14 embeds exact `1PE6ADdFMIwT1PWchRE8l38AoPa9hlMDS` URL.
 *   - Explicit session URL overrides course URL; empty session URL falls back to course URL.
 * - [SM-03] `POST /api/config` Round-Trip & Security Guards (isolated tempConfigDir):
 *   - Round-trip preserves 100% of `session.studyMaterialsUrl`, trims whitespace, omits empty keys on disk.
 *   - Rejects invalid `session.studyMaterialsUrl` (`javascript:`, space in URL, `ftp:`, non-string)
 *     and invalid `session.studyMaterialsLabel` (> 200 chars, non-string) with HTTP 400 and 0 disk mutation.
 *   - Concurrent edit on `session.studyMaterialsUrl` triggers HTTP 409 Conflict (both with stale
 *     `expectedRevision` AND without token via snapshot-revert check), preserving newer write on disk.
 * - [SM-04] `GET /api/session-comments/list` & `session-comments/page.tsx` Anti-Leak Contract:
 *   - Isolated SQLite + temp `courses_syllabus.json`: `VT-PREA01` B1/B2 return distinct slide URLs,
 *     B14 returns `""`; `VT-PTA01` B1/B5 both return exact `PTA` course PDF URL.
 *   - Real esbuild-transpiled `session-comments/page.tsx` harness (with authoritative shared builder):
 *     verifies switching `VT-PREA01` B1 -> B2 -> B14 NEVER leaks stale `listStudyMaterialsUrl` even
 *     before the B14 `/list` fetch resolves, clears `listStudyMaterialsUrl` on empty server response,
 *     and embeds exact course PDF URL for Coding `VT-PTA01`.
 */

import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";

const req = createRequire(import.meta.url);
const esbuild: any = req("esbuild");

const DRIVE_VIEW_URL_REGEX =
  /^https:\/\/drive\.google\.com\/file\/d\/([A-Za-z0-9_-]+)\/view\?usp=drive_link$/;

const DEFAULT_STUDY_MATERIALS_LABEL = "Tài liệu / học liệu khóa học";

const EXPECTED_CODING_DRIVE_IDS: Record<string, string> = {
  SB: "1KEht4y-cw2ynXnf6tJCXKxDu_8GqWBbJ",
  SA: "1cg4ATUu-5fiTA6Re3FMi807dcFb-uajy",
  SI: "12p8sHSFUmlrbyEkyTFKBOAw4V_ZSYmpc",
  GB: "1w8e19k2eh8e_ARZKEC3sRfhKDpcNS68l",
  GA: "1vMB1MimP6w8ks6vvQLKYmMNXrCmgLGC7",
  GI: "1eWlRg7K57bMwAAdKzYy4LBseoSxu9XJP",
  PTB: "1M3-AQx-mI6oH5Un4SejRNT2-Ig2H4QUK",
  PTA: "176xv8AqZVlbyYdL77kpLnb_tqu4hO0l0",
  PTI: "1sr-RI2MjHgEyW2CG6ciaQDmLJf1Ta4nF",
  JSB: "1-ax539cpJ9FFD1Cb0PqmXA9bW9b_57k0",
  JSA: "1Hk6tYnpqeu4NtXJ2gMt3_RJKH4SatGdc",
  JSI: "1WzibLByh1kH-iey-COOJS5t_e6N_dgmr",
  CSB: "1SUzv6ukUqGh8v7bP5AOm1OeGf2gbX6uS",
  CSA: "1aU1FhR7rSD9qM7Ix8DF5Et5VvtQumcjk",
  CSI: "1P68L4Zo6o6NziuMb9RcilooExNgrnhsY",
};

const EXPECTED_ROBOTICS_SPEC: Record<
  string,
  { expectedCount: number; missingSessions: number[] }
> = {
  PREB: { expectedCount: 14, missingSessions: [] },
  PREA: { expectedCount: 13, missingSessions: [14] },
  PREI: { expectedCount: 13, missingSessions: [13] },
  ARMB: { expectedCount: 14, missingSessions: [] },
  ARMA: { expectedCount: 12, missingSessions: [13, 14] },
  ARMI: { expectedCount: 13, missingSessions: [14] },
  SEMIB: { expectedCount: 13, missingSessions: [14] },
  SEMIA: { expectedCount: 13, missingSessions: [14] },
  SEMII: { expectedCount: 13, missingSessions: [14] },
};

const EXPECTED_PREI_B14_URL =
  "https://drive.google.com/file/d/1PE6ADdFMIwT1PWchRE8l38AoPa9hlMDS/view?usp=drive_link";

function buildDriveUrl(fileId: string): string {
  return `https://drive.google.com/file/d/${fileId}/view?usp=drive_link`;
}

function sha256File(filePath: string): string {
  return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

function hasOwn(obj: unknown, key: string): boolean {
  return Boolean(obj && typeof obj === "object" && Object.prototype.hasOwnProperty.call(obj, key));
}

function makeLocalGet(url: string): Request {
  return new Request(url, {
    method: "GET",
    headers: { host: "127.0.0.1:3000" },
  });
}

function makeLocalPost(url: string, body: unknown): Request {
  return new Request(url, {
    method: "POST",
    headers: {
      host: "127.0.0.1:3000",
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
}

interface VNode {
  type: any;
  props: Record<string, any>;
  children: any[];
}

function flattenChildren(items: any[], out: any[] = []): any[] {
  for (const item of items) {
    if (item === null || item === undefined || typeof item === "boolean") continue;
    if (Array.isArray(item)) {
      flattenChildren(item, out);
    } else {
      out.push(item);
    }
  }
  return out;
}

function createVElement(type: any, props: any, ...rawChildren: any[]): VNode {
  const children = flattenChildren(rawChildren);
  return {
    type,
    props: { ...(props || {}), children },
    children,
  };
}

function isVNode(node: any): node is VNode {
  return Boolean(node && typeof node === "object" && "type" in node && "props" in node);
}

function findAllNodes(node: any, predicate: (n: VNode) => boolean, acc: VNode[] = []): VNode[] {
  if (!isVNode(node)) return acc;
  if (predicate(node)) acc.push(node);
  for (const child of node.children || []) {
    findAllNodes(child, predicate, acc);
  }
  return acc;
}

function findByTestId(tree: any, testId: string): VNode | undefined {
  return findAllNodes(tree, (n) => n.props?.["data-testid"] === testId)[0];
}

function createMockStorage(initial: Record<string, string> = {}) {
  const map = new Map<string, string>(Object.entries(initial));
  return {
    getItem(key: string) {
      return map.has(key) ? map.get(key)! : null;
    },
    setItem(key: string, value: string) {
      map.set(key, String(value));
    },
    removeItem(key: string) {
      map.delete(key);
    },
    clear() {
      map.clear();
    },
  };
}

async function main() {
  const repoRoot = process.cwd();
  const realSyllabusPath = path.resolve(repoRoot, "data", "config", "courses_syllabus.json");
  assert.equal(
    fs.existsSync(realSyllabusPath),
    true,
    "data/config/courses_syllabus.json must exist"
  );

  // Snapshot real production files so we prove 0 mutations at the end of the run
  const protectedFiles = [
    "data/config/courses_syllabus.json",
    "data/mindx_bot.db",
    "data/mindx_bot.db-wal",
    "data/mindx_bot.db-shm",
    "data/running_classes.json",
    "data/config/lms_class_ids.json",
  ];
  const baselineHashes = protectedFiles
    .map((rel) => path.resolve(repoRoot, rel))
    .filter((abs) => fs.existsSync(abs))
    .map((abs) => ({ abs, sha: sha256File(abs) }));

  // Set isolated temp paths BEFORE dynamically importing DB / config / API modules
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-v3964-study-materials-"));
  const tmpDataDir = path.join(tmpRoot, "data");
  const tmpConfigDir = path.join(tmpDataDir, "config");
  const tmpDbPath = path.join(tmpDataDir, "mindx_bot.db");
  const tmpRunningClassesPath = path.join(tmpDataDir, "running_classes.json");
  const tmpLmsClassIdsPath = path.join(tmpDataDir, "lms_class_ids.json");
  fs.mkdirSync(tmpConfigDir, { recursive: true });

  process.env.MINDX_DATA_DIR = tmpDataDir;
  process.env.MINDX_CONFIG_DIR = tmpConfigDir;
  process.env.MINDX_DB_PATH = tmpDbPath;
  process.env.MINDX_RUNNING_CLASSES_PATH = tmpRunningClassesPath;
  process.env.MINDX_LMS_CLASS_IDS_PATH = tmpLmsClassIdsPath;
  process.env.ALLOWED_LOCAL_DIRS = tmpRoot;
  process.env.MINDX_ALLOWED_EXTRA_PATHS = tmpRoot;
  process.env.MINDX_ALLOW_TEST_HOSTS = "1";

  const sqliteMod = await import("../src/lib/db/sqlite");
  const jsonConfigMod = await import("../src/lib/db/json-config");
  const zaloMod = await import("../src/lib/zalo/zalo-summary");
  const qcGuardMod = await import("../src/lib/comments/comment-qc-guard");
  const quickTagMod = await import("../src/lib/quick-tags");
  const cpCompMod = await import("../src/lib/checkpoint/checkpoint-competency");
  const lmsClassUrlMod = await import("../src/lib/lms/lms-class-url");
  const hwCompMod = await import("../src/lib/report-card/homework-completion-helpers");
  const configRouteMod = await import("../src/app/api/config/route");
  const listRouteMod = await import("../src/app/api/session-comments/list/route");

  const { classSessionRepo, closeDb, studentRepo } = sqliteMod;
  const {
    resolveSessionStudyMaterials,
    saveQuickTags,
    saveRunningClasses,
    saveZaloTemplates,
  } = jsonConfigMod;
  const { buildAutoZaloBroadcastText, doesZaloTextContainExactUrl } = zaloMod;
  const { GET: configGET, POST: configPOST } = configRouteMod;
  const { GET: listGET } = listRouteMod;

  assert.equal(
    typeof resolveSessionStudyMaterials,
    "function",
    "resolveSessionStudyMaterials must be exported from src/lib/db/json-config.ts"
  );

  // Read real syllabus strictly read-only
  const rawRealSyllabusText = fs.readFileSync(realSyllabusPath, "utf8");
  const realCourses: any[] = JSON.parse(rawRealSyllabusText);
  assert.ok(Array.isArray(realCourses) && realCourses.length > 0, "courses_syllabus.json must be non-empty array");

  const courseByCode = new Map<string, any>();
  for (const c of realCourses) {
    const code = String(c?.courseCode || "").trim().toUpperCase();
    assert.ok(code, "Every course must have non-empty courseCode");
    courseByCode.set(code, c);
  }

  try {
    console.log("=== BẮT ĐẦU KIỂM THỬ CÔ LẬP v3.9.64 (PARENT STUDY MATERIALS: 15 CODING + 118 ROBOTICS) ===");

    // =========================================================================
    // [SM-01] Data Integrity (`data/config/courses_syllabus.json`, read-only)
    // =========================================================================
    console.log("\n[SM-01] Kiểm tra toàn vẹn dữ liệu data/config/courses_syllabus.json (read-only)...");
    {
      const seenDriveIds = new Map<string, string>();
      let codingLinkCount = 0;
      let roboticsLinkCount = 0;

      // 1) Verify all 15 Coding courses
      for (const [code, expectedId] of Object.entries(EXPECTED_CODING_DRIVE_IDS)) {
        const course = courseByCode.get(code);
        assert.ok(course, `Coding course '${code}' must exist in courses_syllabus.json`);
        const expectedUrl = buildDriveUrl(expectedId);
        assert.equal(
          course.studyMaterialsUrl,
          expectedUrl,
          `Coding course '${code}' must have exact course-level studyMaterialsUrl`
        );
        const match = String(course.studyMaterialsUrl).match(DRIVE_VIEW_URL_REGEX);
        assert.ok(match, `Coding course '${code}' URL must match strict Drive view regex`);
        assert.equal(match[1], expectedId);
        assert.equal(
          seenDriveIds.has(expectedId),
          false,
          `Duplicate Drive ID '${expectedId}' on course '${code}' (already seen at ${seenDriveIds.get(expectedId)})`
        );
        seenDriveIds.set(expectedId, `${code}:course`);
        codingLinkCount++;

        assert.equal(
          hasOwn(course, "studyMaterialsLabel"),
          false,
          `Coding course '${code}' must NOT have studyMaterialsLabel key`
        );
        assert.ok(Array.isArray(course.sessions) && course.sessions.length > 0, `${code} must have sessions`);
        for (const s of course.sessions) {
          assert.equal(
            hasOwn(s, "studyMaterialsUrl"),
            false,
            `Coding course '${code}' B${s.sessionNumber} must NOT have session-level studyMaterialsUrl`
          );
          assert.equal(
            hasOwn(s, "studyMaterialsLabel"),
            false,
            `Coding course '${code}' B${s.sessionNumber} must NOT have session-level studyMaterialsLabel`
          );
        }
      }
      assert.equal(codingLinkCount, 15, "Must verify exactly 15 Coding course-level PDF links");

      // 2) Verify all 9 official Robotics courses (118 per-session slides, 8 missing)
      for (const [code, spec] of Object.entries(EXPECTED_ROBOTICS_SPEC)) {
        const course = courseByCode.get(code);
        assert.ok(course, `Robotics course '${code}' must exist in courses_syllabus.json`);
        assert.equal(
          hasOwn(course, "studyMaterialsUrl"),
          false,
          `Robotics course '${code}' must NOT have course-level studyMaterialsUrl`
        );
        assert.equal(
          hasOwn(course, "studyMaterialsLabel"),
          false,
          `Robotics course '${code}' must NOT have course-level studyMaterialsLabel`
        );
        assert.ok(
          Array.isArray(course.sessions) && course.sessions.length === 14,
          `Robotics course '${code}' must have 14 sessions`
        );

        const missingSet = new Set(spec.missingSessions);
        let presentCount = 0;

        for (const s of course.sessions) {
          const sNum = Number(s.sessionNumber);
          assert.equal(
            hasOwn(s, "studyMaterialsLabel"),
            false,
            `Robotics course '${code}' B${sNum} must NOT have studyMaterialsLabel key`
          );

          if (missingSet.has(sNum)) {
            assert.equal(
              hasOwn(s, "studyMaterialsUrl"),
              false,
              `Missing Robotics session ${code} B${sNum} must NOT have studyMaterialsUrl key`
            );
          } else {
            assert.equal(
              typeof s.studyMaterialsUrl,
              "string",
              `Robotics session ${code} B${sNum} must have string studyMaterialsUrl`
            );
            const match = s.studyMaterialsUrl.match(DRIVE_VIEW_URL_REGEX);
            assert.ok(
              match,
              `Robotics session ${code} B${sNum} URL '${s.studyMaterialsUrl}' must match strict Drive view regex`
            );
            const fileId = match[1];
            assert.equal(
              seenDriveIds.has(fileId),
              false,
              `Duplicate Drive ID '${fileId}' at ${code} B${sNum} (already seen at ${seenDriveIds.get(fileId)})`
            );
            seenDriveIds.set(fileId, `${code}:B${sNum}`);
            presentCount++;
            roboticsLinkCount++;
          }
        }

        assert.equal(
          presentCount,
          spec.expectedCount,
          `Robotics course '${code}' expected ${spec.expectedCount} session links, got ${presentCount}`
        );
      }
      assert.equal(roboticsLinkCount, 118, "Total Robotics per-session slide links must equal 118");

      // 3) Spot-check PREI B14 exact URL
      const preiCourse = courseByCode.get("PREI");
      const preiB14 = preiCourse.sessions.find((s: any) => Number(s.sessionNumber) === 14);
      assert.ok(preiB14, "PREI B14 session must exist");
      assert.equal(
        preiB14.studyMaterialsUrl,
        EXPECTED_PREI_B14_URL,
        "PREI B14 must match exact verified Drive slide URL"
      );

      // 4) Legacy ROB (if present) remains untouched
      const robCourse = courseByCode.get("ROB");
      if (robCourse) {
        assert.equal(
          hasOwn(robCourse, "studyMaterialsUrl"),
          false,
          "Legacy ROB must NOT have course-level studyMaterialsUrl"
        );
        for (const s of robCourse.sessions || []) {
          assert.equal(
            hasOwn(s, "studyMaterialsUrl"),
            false,
            `Legacy ROB B${s.sessionNumber} must NOT have session-level studyMaterialsUrl`
          );
        }
      }

      // 5) Global invariants across ALL courses & sessions
      let totalDriveLinksAcrossFile = 0;
      for (const course of realCourses) {
        assert.equal(
          hasOwn(course, "studyMaterialsLabel"),
          false,
          `Course '${course.courseCode}' must NOT carry studyMaterialsLabel`
        );
        if (course.studyMaterialsUrl) {
          assert.ok(
            DRIVE_VIEW_URL_REGEX.test(String(course.studyMaterialsUrl)),
            `Course '${course.courseCode}' studyMaterialsUrl must match Drive regex`
          );
          totalDriveLinksAcrossFile++;
        }
        assert.ok(
          Array.isArray(course.sessions) && course.sessions.length > 0,
          `Course '${course.courseCode}' must have non-empty sessions`
        );
        for (const s of course.sessions) {
          assert.equal(
            hasOwn(s, "studyMaterialsLabel"),
            false,
            `Course '${course.courseCode}' B${s.sessionNumber} must NOT carry studyMaterialsLabel`
          );
          assert.ok(
            typeof s.topic === "string" && s.topic.trim().length > 0,
            `Course '${course.courseCode}' B${s.sessionNumber} must have non-empty topic`
          );
          if (s.studyMaterialsUrl) {
            assert.ok(
              DRIVE_VIEW_URL_REGEX.test(String(s.studyMaterialsUrl)),
              `Course '${course.courseCode}' B${s.sessionNumber} studyMaterialsUrl must match Drive regex`
            );
            totalDriveLinksAcrossFile++;
          }
        }
      }
      assert.equal(totalDriveLinksAcrossFile, 133, "Total Drive links across courses_syllabus.json must equal 133 (15 + 118)");
      assert.equal(seenDriveIds.size, 133, "All 133 Drive file IDs must be strictly unique (0 duplicates)");
      console.log("  ✓ [SM-01] PASS (15 Coding + 118 Robotics = 133 unique Drive URLs, 8 exact missing sessions, legacy ROB clean/removed, 0 labels, 0 empty topics)");
    }

    // =========================================================================
    // [SM-02] Zalo & Resolution Engine (`resolveSessionStudyMaterials` + `buildAutoZaloBroadcastText`)
    // =========================================================================
    console.log("\n[SM-02] Kiểm tra resolveSessionStudyMaterials & buildAutoZaloBroadcastText...");
    {
      const prebCourse = courseByCode.get("PREB");
      const preaCourse = courseByCode.get("PREA");
      const preiCourse = courseByCode.get("PREI");
      const armaCourse = courseByCode.get("ARMA");
      const ptaCourse = courseByCode.get("PTA");
      const giCourse = courseByCode.get("GI");

      const prebB1Url = prebCourse.sessions.find((s: any) => s.sessionNumber === 1).studyMaterialsUrl;
      const prebB2Url = prebCourse.sessions.find((s: any) => s.sessionNumber === 2).studyMaterialsUrl;
      const ptaUrl = buildDriveUrl(EXPECTED_CODING_DRIVE_IDS.PTA);
      const giUrl = buildDriveUrl(EXPECTED_CODING_DRIVE_IDS.GI);
      assert.notEqual(prebB1Url, prebB2Url, "PREB B1 and B2 must have distinct Drive URLs");

      // Direct unit checks on resolveSessionStudyMaterials
      assert.deepEqual(resolveSessionStudyMaterials(prebCourse, 1), {
        url: prebB1Url,
        label: "",
        source: "session",
      });
      assert.deepEqual(resolveSessionStudyMaterials(prebCourse, 2), {
        url: prebB2Url,
        label: "",
        source: "session",
      });
      assert.deepEqual(resolveSessionStudyMaterials(preaCourse, 14), {
        url: "",
        label: "",
        source: "none",
      });
      assert.deepEqual(resolveSessionStudyMaterials(armaCourse, 13), {
        url: "",
        label: "",
        source: "none",
      });
      assert.deepEqual(resolveSessionStudyMaterials(preiCourse, 14), {
        url: EXPECTED_PREI_B14_URL,
        label: "",
        source: "session",
      });
      assert.deepEqual(resolveSessionStudyMaterials(ptaCourse, 1), {
        url: ptaUrl,
        label: "",
        source: "course",
      });
      assert.deepEqual(resolveSessionStudyMaterials(ptaCourse, 5), {
        url: ptaUrl,
        label: "",
        source: "course",
      });
      assert.deepEqual(resolveSessionStudyMaterials(null, 1), {
        url: "",
        label: "",
        source: "none",
      });
      assert.deepEqual(resolveSessionStudyMaterials(undefined, 1), {
        url: "",
        label: "",
        source: "none",
      });
      // Invalid sessionNumber falls back to course URL (or none for Robotics)
      assert.deepEqual(resolveSessionStudyMaterials(ptaCourse, 0), {
        url: ptaUrl,
        label: "",
        source: "course",
      });
      assert.deepEqual(resolveSessionStudyMaterials(ptaCourse, Number.NaN), {
        url: ptaUrl,
        label: "",
        source: "course",
      });
      assert.deepEqual(resolveSessionStudyMaterials(prebCourse, 0), {
        url: "",
        label: "",
        source: "none",
      });

      // Precedence: session > course > "" + whitespace trimming
      const syntheticCourse = {
        courseCode: "SYNTH",
        courseName: "Synthetic Course",
        description: "Test precedence",
        studyMaterialsUrl: "  https://drive.google.com/file/d/COURSE_FALLBACK_01/view?usp=drive_link  ",
        studyMaterialsLabel: "  Học liệu khóa SYNTH  ",
        sessions: [
          {
            sessionNumber: 1,
            topic: "Buổi 1 Override",
            keyKnowledge: ["Kiến thức 1"],
            homeworkBrief: "",
            studyMaterialsUrl: "  https://drive.google.com/file/d/SESSION_OVERRIDE_01/view?usp=drive_link  ",
            studyMaterialsLabel: "  Slide riêng buổi 1  ",
          },
          {
            sessionNumber: 2,
            topic: "Buổi 2 Fallback",
            keyKnowledge: ["Kiến thức 2"],
            homeworkBrief: "",
            studyMaterialsUrl: "   ",
          },
        ],
      };
      assert.deepEqual(resolveSessionStudyMaterials(syntheticCourse, 1), {
        url: "https://drive.google.com/file/d/SESSION_OVERRIDE_01/view?usp=drive_link",
        label: "Slide riêng buổi 1",
        source: "session",
      });
      assert.deepEqual(resolveSessionStudyMaterials(syntheticCourse, 2), {
        url: "https://drive.google.com/file/d/COURSE_FALLBACK_01/view?usp=drive_link",
        label: "Học liệu khóa SYNTH",
        source: "course",
      });

      const dummyStudents = [
        { studentId: "S1", fullName: "Nguyễn Minh An", attendanceStatus: "PRESENT" as const, isActive: true },
      ];

      // Coding PTA B1 & GI B5
      const zaloPtaB1 = buildAutoZaloBroadcastText({
        classCode: "VT-PTA01",
        sessionNumber: 1,
        sessionDate: "10/12/2026",
        students: dummyStudents,
        syllabusList: realCourses,
        includePart3MediaReminder: true,
      });
      assert.equal(
        doesZaloTextContainExactUrl(zaloPtaB1, ptaUrl),
        true,
        "Coding PTA B1 Zalo text must embed exact PTA course PDF URL"
      );
      assert.ok(
        zaloPtaB1.includes(`- ${DEFAULT_STUDY_MATERIALS_LABEL}: ${ptaUrl}`),
        "Coding PTA B1 Zalo text must use default label 'Tài liệu / học liệu khóa học'"
      );

      const zaloGiB5 = buildAutoZaloBroadcastText({
        classCode: "VT-GI02",
        sessionNumber: 5,
        sessionDate: "12/12/2026",
        students: dummyStudents,
        syllabusList: realCourses,
        includePart3MediaReminder: true,
      });
      assert.equal(
        doesZaloTextContainExactUrl(zaloGiB5, giUrl),
        true,
        "Coding GI B5 Zalo text must embed exact GI course PDF URL"
      );
      assert.ok(
        zaloGiB5.includes(`- ${DEFAULT_STUDY_MATERIALS_LABEL}: ${giUrl}`),
        "Coding GI B5 Zalo text must use default label"
      );

      // Robotics PREB B1 vs PREB B2 -> 2 distinct exact session slide URLs
      const zaloPrebB1 = buildAutoZaloBroadcastText({
        classCode: "VT-PREB01",
        sessionNumber: 1,
        sessionDate: "10/12/2026",
        students: dummyStudents,
        syllabusList: realCourses,
        includePart3MediaReminder: true,
      });
      const zaloPrebB2 = buildAutoZaloBroadcastText({
        classCode: "VT-PREB01",
        sessionNumber: 2,
        sessionDate: "17/12/2026",
        students: dummyStudents,
        syllabusList: realCourses,
        includePart3MediaReminder: true,
      });
      assert.equal(doesZaloTextContainExactUrl(zaloPrebB1, prebB1Url), true, "PREB B1 must contain B1 URL");
      assert.equal(doesZaloTextContainExactUrl(zaloPrebB1, prebB2Url), false, "PREB B1 must NOT leak B2 URL");
      assert.ok(zaloPrebB1.includes(`- ${DEFAULT_STUDY_MATERIALS_LABEL}: ${prebB1Url}`));

      assert.equal(doesZaloTextContainExactUrl(zaloPrebB2, prebB2Url), true, "PREB B2 must contain B2 URL");
      assert.equal(doesZaloTextContainExactUrl(zaloPrebB2, prebB1Url), false, "PREB B2 must NOT leak B1 URL");
      assert.ok(zaloPrebB2.includes(`- ${DEFAULT_STUDY_MATERIALS_LABEL}: ${prebB2Url}`));

      // Robotics missing sessions (PREA B14, PREI B13, ARMA B13, ARMA B14) -> 0 Drive URLs!
      for (const [clsCode, sessNum] of [
        ["VT-PREA01", 14],
        ["VT-PREI01", 13],
        ["VT-ARMA01", 13],
        ["VT-ARMA01", 14],
      ] as const) {
        const text = buildAutoZaloBroadcastText({
          classCode: clsCode,
          sessionNumber: sessNum,
          sessionDate: "20/12/2026",
          students: dummyStudents,
          syllabusList: realCourses,
          includePart3MediaReminder: true,
        });
        assert.ok(
          text.includes("📸 HÌNH ẢNH & TÀI LIỆU BUỔI HỌC:"),
          `${clsCode} B${sessNum} should still render Part 3 header when includePart3MediaReminder=true`
        );
        assert.equal(
          /drive\.google\.com/i.test(text),
          false,
          `${clsCode} B${sessNum} (missing slide) must NOT leak any Drive URL`
        );
        assert.equal(
          text.includes(`- ${DEFAULT_STUDY_MATERIALS_LABEL}:`),
          false,
          `${clsCode} B${sessNum} (missing slide) must omit material link line`
        );
      }

      // Robotics PREI B14 DOES have a Drive URL -> must embed it!
      const zaloPreiB14 = buildAutoZaloBroadcastText({
        classCode: "VT-PREI01",
        sessionNumber: 14,
        sessionDate: "24/12/2026",
        students: dummyStudents,
        syllabusList: realCourses,
        includePart3MediaReminder: true,
      });
      assert.equal(
        doesZaloTextContainExactUrl(zaloPreiB14, EXPECTED_PREI_B14_URL),
        true,
        "PREI B14 Zalo text must embed exact PREI B14 slide URL"
      );

      // Precedence inside buildAutoZaloBroadcastText: session > course > "" + explicit override
      const zaloSynthS1 = buildAutoZaloBroadcastText({
        classCode: "VT-SYNTH01",
        sessionNumber: 1,
        sessionDate: "10/12/2026",
        students: dummyStudents,
        syllabusList: [syntheticCourse],
        includePart3MediaReminder: true,
      });
      assert.equal(
        doesZaloTextContainExactUrl(
          zaloSynthS1,
          "https://drive.google.com/file/d/SESSION_OVERRIDE_01/view?usp=drive_link"
        ),
        true,
        "Session studyMaterialsUrl must take precedence over course studyMaterialsUrl"
      );
      assert.equal(
        doesZaloTextContainExactUrl(
          zaloSynthS1,
          "https://drive.google.com/file/d/COURSE_FALLBACK_01/view?usp=drive_link"
        ),
        false,
        "Course URL must NOT appear when session URL overrides it"
      );
      assert.ok(zaloSynthS1.includes("- Slide riêng buổi 1: https://drive.google.com/file/d/SESSION_OVERRIDE_01/view?usp=drive_link"));

      const zaloSynthS2 = buildAutoZaloBroadcastText({
        classCode: "VT-SYNTH01",
        sessionNumber: 2,
        sessionDate: "17/12/2026",
        students: dummyStudents,
        syllabusList: [syntheticCourse],
        includePart3MediaReminder: true,
      });
      assert.equal(
        doesZaloTextContainExactUrl(
          zaloSynthS2,
          "https://drive.google.com/file/d/COURSE_FALLBACK_01/view?usp=drive_link"
        ),
        true,
        "Empty session studyMaterialsUrl must fall back to course studyMaterialsUrl"
      );

      // Explicit params.studyMaterialsUrl="" overrides syllabus and suppresses link
      const zaloSuppressed = buildAutoZaloBroadcastText({
        classCode: "VT-PTA01",
        sessionNumber: 1,
        sessionDate: "10/12/2026",
        students: dummyStudents,
        syllabusList: realCourses,
        studyMaterialsUrl: "",
        includePart3MediaReminder: true,
      });
      assert.equal(
        /drive\.google\.com/i.test(zaloSuppressed),
        false,
        "Explicit studyMaterialsUrl='' param must suppress material link"
      );

      console.log("  ✓ [SM-02] PASS (resolveSessionStudyMaterials + Coding/Robotics/Missing/Precedence Zalo generation verified)");
    }

    // =========================================================================
    // [SM-03] `POST /api/config` Round-Trip & Security Guards (isolated tempConfigDir)
    // =========================================================================
    console.log("\n[SM-03] Kiểm tra GET/POST /api/config (round-trip, validation 400, conflict 409)...");
    {
      const tmpSyllabusPath = path.join(tmpConfigDir, "courses_syllabus.json");
      fs.writeFileSync(tmpSyllabusPath, rawRealSyllabusText, "utf8");

      // 1) Initial GET /api/config
      const getRes1 = await configGET(makeLocalGet("http://127.0.0.1:3000/api/config"));
      assert.equal(getRes1.status, 200);
      const getJson1: any = await getRes1.json();
      assert.equal(getJson1.success, true);
      assert.ok(Array.isArray(getJson1.courses) && getJson1.courses.length === realCourses.length);
      const rev1 = String(getJson1.revisions?.courses || "");
      assert.ok(rev1.length > 0, "GET /api/config must return courses revision");

      // 2) Round-trip POST: preserve all 133 links, trim surrounding spaces, omit empty keys
      const clonedForRoundTrip = JSON.parse(JSON.stringify(getJson1.courses));
      const rtPreb = clonedForRoundTrip.find((c: any) => c.courseCode === "PREB");
      const rtPrebB1 = rtPreb.sessions.find((s: any) => s.sessionNumber === 1);
      const origPrebB1Url = rtPrebB1.studyMaterialsUrl;
      rtPrebB1.studyMaterialsUrl = `   ${origPrebB1Url}   `;
      rtPrebB1.studyMaterialsLabel = "   Slide bài giảng PREB B1   ";

      const rtPrea = clonedForRoundTrip.find((c: any) => c.courseCode === "PREA");
      const rtPreaB14 = rtPrea.sessions.find((s: any) => s.sessionNumber === 14);
      rtPreaB14.studyMaterialsUrl = "    ";
      rtPreaB14.studyMaterialsLabel = "   ";

      const postRtRes = await configPOST(
        makeLocalPost("http://127.0.0.1:3000/api/config", {
          section: "courses",
          courses: clonedForRoundTrip,
          expectedRevision: rev1,
        })
      );
      assert.equal(postRtRes.status, 200, "Valid round-trip POST /api/config must return 200");
      const postRtJson: any = await postRtRes.json();
      assert.equal(postRtJson.success, true);
      const rev2 = String(postRtJson.revision || postRtJson.revisions?.courses || "");
      assert.ok(rev2.length > 0);

      // Verify on disk: trimmed values, omitted empty keys, 100% links preserved
      const diskAfterRt: any[] = JSON.parse(fs.readFileSync(tmpSyllabusPath, "utf8"));
      const diskPreb = diskAfterRt.find((c) => c.courseCode === "PREB");
      const diskPrebB1 = diskPreb.sessions.find((s: any) => s.sessionNumber === 1);
      assert.equal(diskPrebB1.studyMaterialsUrl, origPrebB1Url, "Trimmed session URL must be saved cleanly");
      assert.equal(diskPrebB1.studyMaterialsLabel, "Slide bài giảng PREB B1", "Trimmed session label must be saved cleanly");

      const diskPrea = diskAfterRt.find((c) => c.courseCode === "PREA");
      const diskPreaB14 = diskPrea.sessions.find((s: any) => s.sessionNumber === 14);
      assert.equal(hasOwn(diskPreaB14, "studyMaterialsUrl"), false, "Whitespace-only session URL key must be omitted on disk");
      assert.equal(hasOwn(diskPreaB14, "studyMaterialsLabel"), false, "Whitespace-only session label key must be omitted on disk");

      // Count all links preserved after round-trip
      let rtCourseUrls = 0;
      let rtSessionUrls = 0;
      for (const c of diskAfterRt) {
        if (c.studyMaterialsUrl) rtCourseUrls++;
        for (const s of c.sessions || []) {
          if (s.studyMaterialsUrl) rtSessionUrls++;
        }
      }
      assert.equal(rtCourseUrls, 15, "All 15 Coding course URLs must survive POST round-trip");
      assert.equal(rtSessionUrls, 118, "All 118 Robotics session URLs must survive POST round-trip");

      // Clear temporary label on PREB B1 and confirm omitted
      const clonedClearLabel = JSON.parse(JSON.stringify(diskAfterRt));
      clonedClearLabel
        .find((c: any) => c.courseCode === "PREB")
        .sessions.find((s: any) => s.sessionNumber === 1).studyMaterialsLabel = "";
      const clearRes = await configPOST(
        makeLocalPost("http://127.0.0.1:3000/api/config", {
          section: "courses",
          courses: clonedClearLabel,
          expectedRevision: rev2,
        })
      );
      assert.equal(clearRes.status, 200);
      const clearJson: any = await clearRes.json();
      const revClean = String(clearJson.revision || clearJson.revisions?.courses || "");
      const diskClean: any[] = JSON.parse(fs.readFileSync(tmpSyllabusPath, "utf8"));
      assert.equal(
        hasOwn(
          diskClean.find((c) => c.courseCode === "PREB").sessions.find((s: any) => s.sessionNumber === 1),
          "studyMaterialsLabel"
        ),
        false,
        "Empty session studyMaterialsLabel must be omitted after clearing"
      );

      // 3) Security & Validation Guards -> HTTP 400 + 0 disk byte mutation
      const shaBeforeInvalid = sha256File(tmpSyllabusPath);
      const invalidMutations: Array<{ name: string; mutate: (courses: any[]) => void }> = [
        {
          name: "javascript: URL",
          mutate: (cs) => {
            cs.find((c) => c.courseCode === "PREB").sessions[0].studyMaterialsUrl = "javascript:alert(1)";
          },
        },
        {
          name: "URL containing internal whitespace",
          mutate: (cs) => {
            cs.find((c) => c.courseCode === "PREB").sessions[0].studyMaterialsUrl =
              "https://drive.google.com/file/d/abc def/view";
          },
        },
        {
          name: "ftp: protocol URL",
          mutate: (cs) => {
            cs.find((c) => c.courseCode === "PREB").sessions[0].studyMaterialsUrl =
              "ftp://files.example.com/slide.pdf";
          },
        },
        {
          name: "non-string session.studyMaterialsUrl (number)",
          mutate: (cs) => {
            cs.find((c) => c.courseCode === "PREB").sessions[0].studyMaterialsUrl = 12345;
          },
        },
        {
          name: "session.studyMaterialsLabel > 200 chars",
          mutate: (cs) => {
            cs.find((c) => c.courseCode === "PREB").sessions[0].studyMaterialsLabel = "A".repeat(201);
          },
        },
        {
          name: "non-string session.studyMaterialsLabel (object)",
          mutate: (cs) => {
            cs.find((c) => c.courseCode === "PREB").sessions[0].studyMaterialsLabel = { bad: true };
          },
        },
      ];

      for (const tc of invalidMutations) {
        const badPayload = JSON.parse(JSON.stringify(diskClean));
        tc.mutate(badPayload);
        const res = await configPOST(
          makeLocalPost("http://127.0.0.1:3000/api/config", {
            section: "courses",
            courses: badPayload,
            expectedRevision: revClean,
          })
        );
        assert.equal(res.status, 400, `Invalid case '${tc.name}' must return HTTP 400`);
        const json: any = await res.json();
        assert.equal(json.success, false, `Invalid case '${tc.name}' must return success=false`);
        assert.equal(
          sha256File(tmpSyllabusPath),
          shaBeforeInvalid,
          `Invalid case '${tc.name}' must produce 0 byte mutations on disk`
        );
      }

      // 4) Concurrent Modification 409 Conflict on session.studyMaterialsUrl
      // Case 4a: Explicit stale expectedRevision
      const concurrentUrlB1 = "https://drive.google.com/file/d/CONCURRENT_TAB_B_1/view?usp=drive_link";
      const tabB1Payload = JSON.parse(JSON.stringify(diskClean));
      tabB1Payload
        .find((c: any) => c.courseCode === "PREA")
        .sessions.find((s: any) => s.sessionNumber === 1).studyMaterialsUrl = concurrentUrlB1;

      const tabB1Res = await configPOST(
        makeLocalPost("http://127.0.0.1:3000/api/config", {
          section: "courses",
          courses: tabB1Payload,
          expectedRevision: revClean,
        })
      );
      assert.equal(tabB1Res.status, 200, "Tab B update with fresh expectedRevision must succeed");

      const tabA1Payload = JSON.parse(JSON.stringify(diskClean));
      tabA1Payload
        .find((c: any) => c.courseCode === "PREA")
        .sessions.find((s: any) => s.sessionNumber === 1).studyMaterialsUrl =
        "https://drive.google.com/file/d/STALE_TAB_A_1/view?usp=drive_link";

      const tabA1Res = await configPOST(
        makeLocalPost("http://127.0.0.1:3000/api/config", {
          section: "courses",
          courses: tabA1Payload,
          expectedRevision: revClean, // stale!
        })
      );
      assert.equal(tabA1Res.status, 409, "Stale expectedRevision after concurrent session URL edit must return 409");
      const tabA1Json: any = await tabA1Res.json();
      assert.equal(tabA1Json.conflict, true);

      const diskAfter4a: any[] = JSON.parse(fs.readFileSync(tmpSyllabusPath, "utf8"));
      assert.equal(
        diskAfter4a
          .find((c) => c.courseCode === "PREA")
          .sessions.find((s: any) => s.sessionNumber === 1).studyMaterialsUrl,
        concurrentUrlB1,
        "409 conflict must preserve Tab B's newer session.studyMaterialsUrl on disk"
      );

      // Case 4b: Without expectedRevision (recentCoursesSnapshots revert detection)
      const getResBefore4b = await configGET(makeLocalGet("http://127.0.0.1:3000/api/config"));
      const baseFor4b = (await getResBefore4b.json()).courses;

      const concurrentUrlB2 = "https://drive.google.com/file/d/CONCURRENT_TAB_B_2/view?usp=drive_link";
      const tabB2Payload = JSON.parse(JSON.stringify(baseFor4b));
      tabB2Payload
        .find((c: any) => c.courseCode === "PREB")
        .sessions.find((s: any) => s.sessionNumber === 2).studyMaterialsUrl = concurrentUrlB2;

      const tabB2Res = await configPOST(
        makeLocalPost("http://127.0.0.1:3000/api/config", {
          section: "courses",
          courses: tabB2Payload,
        })
      );
      assert.equal(tabB2Res.status, 200, "Tab B session URL update (tokenless) must succeed");

      // Tab A sends stale baseFor4b (changing SB description while silently reverting PREB B2 URL)
      const tabA2Payload = JSON.parse(JSON.stringify(baseFor4b));
      tabA2Payload.find((c: any) => c.courseCode === "SB").description = "Edited by stale Tab A";
      const tabA2Res = await configPOST(
        makeLocalPost("http://127.0.0.1:3000/api/config", {
          section: "courses",
          courses: tabA2Payload,
        })
      );
      assert.equal(
        tabA2Res.status,
        409,
        "Tokenless concurrent POST reverting a newer session.studyMaterialsUrl must return 409"
      );
      const tabA2Json: any = await tabA2Res.json();
      assert.equal(tabA2Json.conflict, true);

      const diskAfter4b: any[] = JSON.parse(fs.readFileSync(tmpSyllabusPath, "utf8"));
      assert.equal(
        diskAfter4b
          .find((c) => c.courseCode === "PREB")
          .sessions.find((s: any) => s.sessionNumber === 2).studyMaterialsUrl,
        concurrentUrlB2,
        "Tokenless 409 conflict must preserve Tab B's newer session.studyMaterialsUrl on disk"
      );

      // Case 4c: Tokenless same-course cross-session revert (Tab B edits PREB B2 URL, Tab A edits PREB B3 topic with stale B2 URL)
      const tabA3Payload = JSON.parse(JSON.stringify(baseFor4b));
      tabA3Payload
        .find((c: any) => c.courseCode === "PREB")
        .sessions.find((s: any) => s.sessionNumber === 3).topic = "Edited PREB B3 by stale Tab A";
      const tabA3Res = await configPOST(
        makeLocalPost("http://127.0.0.1:3000/api/config", {
          section: "courses",
          courses: tabA3Payload,
        })
      );
      assert.equal(
        tabA3Res.status,
        409,
        "Same-course cross-session stale POST reverting another session's studyMaterialsUrl must return 409"
      );
      const diskAfter4c: any[] = JSON.parse(fs.readFileSync(tmpSyllabusPath, "utf8"));
      assert.equal(
        diskAfter4c
          .find((c) => c.courseCode === "PREB")
          .sessions.find((s: any) => s.sessionNumber === 2).studyMaterialsUrl,
        concurrentUrlB2,
        "Same-course 409 conflict must preserve Tab B's newer session.studyMaterialsUrl on disk"
      );

      console.log("  ✓ [SM-03] PASS (round-trip trim/omit, 6x HTTP 400 with 0 disk mutation, 3x HTTP 409 concurrent guards)");
    }

    // =========================================================================
    // [SM-04] `GET /api/session-comments/list` & `session-comments/page.tsx` Anti-Leak Contract
    // =========================================================================
    console.log("\n[SM-04] Kiểm tra GET /api/session-comments/list & session-comments/page.tsx anti-leak...");
    {
      // Restore pristine syllabus copy in tmpConfigDir + minimal quick tags / templates / running classes
      const tmpSyllabusPath = path.join(tmpConfigDir, "courses_syllabus.json");
      fs.writeFileSync(tmpSyllabusPath, rawRealSyllabusText, "utf8");
      saveQuickTags([
        {
          category: "regular_coding",
          categoryName: "Lập trình",
          track: "coding",
          tags: [
            { id: "code_good", label: "✅ Tiếp thu tốt", sentiment: "positive", role: "good", hint: "Tiếp thu tốt" },
          ],
        },
        {
          category: "regular_robotics",
          categoryName: "Robotics",
          track: "robotics",
          tags: [
            { id: "rob_good", label: "✅ Lắp ráp tốt", sentiment: "positive", role: "good", hint: "Lắp ráp tốt" },
          ],
        },
      ]);
      saveZaloTemplates([]);

      const preaClass = "VT-PREA01";
      const preiClass = "VT-PREI01";
      const ptaClass = "VT-PTA01";
      saveRunningClasses([
        {
          classCode: preaClass,
          courseName: "PREA",
          status: "Running",
          startDate: "01/12/2026",
          endDate: "01/04/2027",
        },
        {
          classCode: preiClass,
          courseName: "PREI",
          status: "Running",
          startDate: "01/12/2026",
          endDate: "01/04/2027",
        },
        {
          classCode: ptaClass,
          courseName: "PTA",
          status: "Running",
          startDate: "01/12/2026",
          endDate: "01/04/2027",
        },
      ]);

      const preaS1 = `${preaClass}_SESS_01`;
      const preaS2 = `${preaClass}_SESS_02`;
      const preaS14 = `${preaClass}_SESS_14`;
      const preiS1 = `${preiClass}_SESS_01`;
      const preiS2 = `${preiClass}_SESS_02`;
      const preiS13 = `${preiClass}_SESS_13`;
      const preiS14 = `${preiClass}_SESS_14`;
      const ptaS1 = `${ptaClass}_SESS_01`;
      const ptaS5 = `${ptaClass}_SESS_05`;

      classSessionRepo.upsert({
        classId: preaClass,
        className: preaClass,
        sessionId: preaS1,
        sessionNumber: 1,
        topic: "Buổi 1 PREA",
        date: "05/12/2026",
      });
      classSessionRepo.upsert({
        classId: preaClass,
        className: preaClass,
        sessionId: preaS2,
        sessionNumber: 2,
        topic: "Buổi 2 PREA",
        date: "12/12/2026",
      });
      classSessionRepo.upsert({
        classId: preaClass,
        className: preaClass,
        sessionId: preaS14,
        sessionNumber: 14,
        topic: "Buổi 14 PREA",
        date: "27/02/2027",
      });
      classSessionRepo.upsert({
        classId: preiClass,
        className: preiClass,
        sessionId: preiS1,
        sessionNumber: 1,
        topic: "Buổi 1 PREI",
        date: "05/12/2026",
      });
      classSessionRepo.upsert({
        classId: preiClass,
        className: preiClass,
        sessionId: preiS2,
        sessionNumber: 2,
        topic: "Buổi 2 PREI",
        date: "12/12/2026",
      });
      classSessionRepo.upsert({
        classId: preiClass,
        className: preiClass,
        sessionId: preiS13,
        sessionNumber: 13,
        topic: "Buổi 13 PREI",
        date: "20/02/2027",
      });
      classSessionRepo.upsert({
        classId: preiClass,
        className: preiClass,
        sessionId: preiS14,
        sessionNumber: 14,
        topic: "Buổi 14 PREI",
        date: "27/02/2027",
      });
      classSessionRepo.upsert({
        classId: ptaClass,
        className: ptaClass,
        sessionId: ptaS1,
        sessionNumber: 1,
        topic: "Buổi 1 PTA",
        date: "05/12/2026",
      });
      classSessionRepo.upsert({
        classId: ptaClass,
        className: ptaClass,
        sessionId: ptaS5,
        sessionNumber: 5,
        topic: "Buổi 5 PTA",
        date: "02/01/2027",
      });

      studentRepo.upsert({ studentId: "STU_PREA_1", classId: preaClass, fullName: "Nguyễn Gia Huy", isActive: 1 });
      studentRepo.upsert({ studentId: "STU_PREA_2", classId: preaClass, fullName: "Trần Ngọc Mai", isActive: 1 });
      studentRepo.upsert({ studentId: "STU_PREI_1", classId: preiClass, fullName: "Phạm Quốc Bảo", isActive: 1 });
      studentRepo.upsert({ studentId: "STU_PTA_1", classId: ptaClass, fullName: "Lê Minh Khôi", isActive: 1 });

      const preaCourse = courseByCode.get("PREA");
      const preiCourse = courseByCode.get("PREI");
      const expectedPreAB1Url = preaCourse.sessions.find((s: any) => s.sessionNumber === 1).studyMaterialsUrl;
      const expectedPreAB2Url = preaCourse.sessions.find((s: any) => s.sessionNumber === 2).studyMaterialsUrl;
      const expectedPreIB1Url = preiCourse.sessions.find((s: any) => s.sessionNumber === 1).studyMaterialsUrl;
      const expectedPreIB2Url = preiCourse.sessions.find((s: any) => s.sessionNumber === 2).studyMaterialsUrl;
      const expectedPtaUrl = buildDriveUrl(EXPECTED_CODING_DRIVE_IDS.PTA);
      assert.ok(DRIVE_VIEW_URL_REGEX.test(expectedPreAB1Url));
      assert.ok(DRIVE_VIEW_URL_REGEX.test(expectedPreAB2Url));
      assert.notEqual(expectedPreAB1Url, expectedPreAB2Url);
      assert.ok(DRIVE_VIEW_URL_REGEX.test(expectedPreIB1Url));
      assert.ok(DRIVE_VIEW_URL_REGEX.test(expectedPreIB2Url));
      assert.notEqual(expectedPreIB1Url, expectedPreIB2Url);

      // 1) Direct GET /api/session-comments/list API checks
      const fetchListData = async (cid: string, sid: string) => {
        const res = await listGET(
          makeLocalGet(
            `http://127.0.0.1:3000/api/session-comments/list?classId=${encodeURIComponent(cid)}&sessionId=${encodeURIComponent(sid)}`
          )
        );
        assert.equal(res.status, 200, `GET list ${cid}/${sid} must return 200`);
        const json: any = await res.json();
        assert.equal(json.success, true);
        return json.data;
      };

      const dataPreAB1 = await fetchListData(preaClass, preaS1);
      assert.equal(dataPreAB1.studyMaterialsUrl, expectedPreAB1Url, "list API for PREA B1 must return B1 slide URL");
      assert.equal(dataPreAB1.studyMaterialsLabel, "", "list API for PREA B1 must return empty label");

      const dataPreAB2 = await fetchListData(preaClass, preaS2);
      assert.equal(dataPreAB2.studyMaterialsUrl, expectedPreAB2Url, "list API for PREA B2 must return B2 slide URL");
      assert.notEqual(dataPreAB2.studyMaterialsUrl, expectedPreAB1Url);

      const dataPreAB14 = await fetchListData(preaClass, preaS14);
      assert.equal(dataPreAB14.studyMaterialsUrl, "", "list API for PREA B14 (missing slide) must return empty string");

      const dataPreIB1 = await fetchListData(preiClass, preiS1);
      assert.equal(dataPreIB1.studyMaterialsUrl, expectedPreIB1Url, "list API for PREI B1 must return B1 slide URL");

      const dataPreIB2 = await fetchListData(preiClass, preiS2);
      assert.equal(dataPreIB2.studyMaterialsUrl, expectedPreIB2Url, "list API for PREI B2 must return B2 slide URL");

      const dataPreIB13 = await fetchListData(preiClass, preiS13);
      assert.equal(dataPreIB13.studyMaterialsUrl, "", "list API for PREI B13 (missing slide) must return empty string");

      const dataPreIB14 = await fetchListData(preiClass, preiS14);
      assert.equal(dataPreIB14.studyMaterialsUrl, EXPECTED_PREI_B14_URL, "list API for PREI B14 must return verified B14 slide URL");

      const dataPtaB1 = await fetchListData(ptaClass, ptaS1);
      assert.equal(dataPtaB1.studyMaterialsUrl, expectedPtaUrl, "list API for PTA B1 must return course PDF URL");

      const dataPtaB5 = await fetchListData(ptaClass, ptaS5);
      assert.equal(dataPtaB5.studyMaterialsUrl, expectedPtaUrl, "list API for PTA B5 must return course PDF URL");

      // 2) Real esbuild-transpiled `src/app/session-comments/page.tsx` Harness (Shared Zalo Builder)
      const pagePath = path.resolve(repoRoot, "src/app/session-comments/page.tsx");
      const pageSource = fs.readFileSync(pagePath, "utf8").replaceAll("\r\n", "\n");
      const marker = '\n  return (\n    <div className="space-y-6">';
      assert.equal(
        pageSource.includes(marker),
        true,
        "session-comments/page.tsx must keep canonical return marker"
      );

      const instrumentedSource = pageSource.replace(
        marker,
        `\n  (globalThis as any).__scApi = {
    classCode, classId, setClassCode, setClassId,
    sessions, selectedSessionId, setSelectedSessionId,
    syllabusList,
    listStudyMaterialsUrl, listStudyMaterialsLabel,
    effectiveStudyMaterialsUrl, effectiveStudyMaterialsLabel,
    zaloBroadcastText, setZaloBroadcastText,
    loadClassData, buildAutoZaloBroadcastText,
  };\n${marker}`
      );

      const transpiled: string = esbuild.transformSync(instrumentedSource, {
        loader: "tsx",
        jsx: "transform",
        format: "cjs",
        target: "es2022",
        sourcefile: "page.tsx",
      }).code;

      const runPageAntiLeakScenario = async () => {
        let holdSession13Fetch = false;
        let releaseSession13Fetch: (() => void) | null = null;

        const slots: any[] = [];
        const effects: any[] = [];
        let cursor = 0;
        let dirty = true;
        let pendingEffects: Array<() => void> = [];
        let lastTree: VNode | null = null;

        const ReactStub = {
          Fragment: Symbol("Fragment"),
          createElement: createVElement,
          useState(initial: any) {
            const i = cursor++;
            if (!(i in slots)) slots[i] = typeof initial === "function" ? initial() : initial;
            return [
              slots[i],
              (value: any) => {
                const next = typeof value === "function" ? value(slots[i]) : value;
                if (!Object.is(next, slots[i])) {
                  slots[i] = next;
                  dirty = true;
                }
              },
            ];
          },
          useRef(initial: any) {
            const i = cursor++;
            if (!(i in slots)) slots[i] = { current: initial };
            return slots[i];
          },
          useEffect(fn: any, deps: any) {
            const i = cursor++;
            if (
              !effects[i] ||
              !deps ||
              deps.some((v: any, j: number) => !Object.is(v, effects[i][j]))
            ) {
              effects[i] = deps;
              pendingEffects.push(fn);
            }
          },
          useMemo(fn: any) {
            return fn();
          },
          useCallback(fn: any) {
            return fn;
          },
        };

        const IconStub = (name: string) => (props: any) =>
          createVElement("svg", { ...props, "data-icon": name });
        const lucideProxy = new Proxy(
          {},
          {
            get(_t, prop: string) {
              return IconStub(String(prop));
            },
          }
        );

        const moduleRegistry: Record<string, any> = {
          react: { __esModule: true, default: ReactStub, ...ReactStub },
          "next/link": {
            __esModule: true,
            default: (props: any) => createVElement("a", props, ...(props?.children || [])),
          },
          "lucide-react": lucideProxy,
          "@/components/class-picker": {
            ClassPicker: (props: any) =>
              createVElement("div", { "data-testid": "class-picker-stub", ...props }),
          },
          "@/lib/lms/lms-class-url": lmsClassUrlMod,
          "@/lib/zalo/zalo-summary": zaloMod,
          "@/lib/zalo/zalo-rich-text": await import("../src/lib/zalo/zalo-rich-text"),
          "@/lib/curriculum/course-progression": await import("../src/lib/curriculum/course-progression"),
          "@/components/syllabus-qr-modal": {
            SyllabusQrModal: (props: any) =>
              props?.open ? createVElement("div", { "data-testid": "syllabus-qr-modal-stub", ...props }) : null,
          },
          "@/components/student-progress-drawer": {
            StudentProgressDrawer: (props: any) =>
              props?.open ? createVElement("div", { "data-testid": "student-progress-drawer-stub", ...props }) : null,
          },
          "@/lib/comments/comment-qc-guard": qcGuardMod,
          "@/lib/quick-tags": quickTagMod,
          "@/lib/checkpoint/checkpoint-competency": cpCompMod,
          "@/lib/report-card/homework-completion-helpers": hwCompMod,
        };

        const fetchImpl = async (url: string) => {
          const full = url.startsWith("http") ? url : `http://127.0.0.1:3000${url}`;
          if (full.includes("/api/session-comments/list")) {
            if (holdSession13Fetch && full.includes(preiS13)) {
              await new Promise<void>((resolve) => {
                releaseSession13Fetch = resolve;
              });
            }
            return listGET(makeLocalGet(full));
          }
          return Response.json({ success: true, data: {} });
        };

        const mockWindow = {
          localStorage: createMockStorage(),
          location: { search: "" },
        };

        const modObj: any = { exports: {} };
        const sandbox: any = {
          exports: modObj.exports,
          module: modObj,
          require: (id: string) => {
            if (id in moduleRegistry) return moduleRegistry[id];
            if (id.startsWith("@/")) {
              return req(path.resolve(repoRoot, "src", id.slice(2)));
            }
            throw new Error(`Unexpected require in page harness: ${id}`);
          },
          React: ReactStub,
          window: mockWindow,
          document: {},
          console,
          Date,
          Math,
          Map,
          Set,
          JSON,
          RegExp,
          Error,
          Array,
          Object,
          Number,
          String,
          Boolean,
          Promise,
          URL,
          URLSearchParams,
          encodeURIComponent,
          decodeURIComponent,
          setTimeout,
          clearTimeout,
          fetch: fetchImpl,
          __MINDX_DEBOUNCE_MS__: 0,
        };

        vm.createContext(sandbox);
        vm.runInContext(transpiled, sandbox);
        const Component = modObj.exports.default;
        assert.equal(typeof Component, "function");

        const flush = async (maxRounds = 18) => {
          for (let round = 0; round < maxRounds; round++) {
            await new Promise((r) => setImmediate(r));
            if (dirty) {
              dirty = false;
              cursor = 0;
              lastTree = Component();
              const jobs = pendingEffects;
              pendingEffects = [];
              for (const fn of jobs) {
                fn();
              }
            }
          }
          return lastTree;
        };

        const getApi = () => sandbox.__scApi;
        const modeTag = "shared-zalo-builder";

        // Step A: Load PREI B1 (session < 14 with slide)
        await flush();
        getApi().setClassCode(preiClass);
        getApi().setClassId(preiClass);
        getApi().setSelectedSessionId(preiS1);
        await flush();

        assert.equal(
          getApi().effectiveStudyMaterialsUrl,
          expectedPreIB1Url,
          `[${modeTag}] PREI B1 effectiveStudyMaterialsUrl must match B1 slide URL`
        );
        assert.equal(
          getApi().listStudyMaterialsUrl,
          expectedPreIB1Url,
          `[${modeTag}] PREI B1 listStudyMaterialsUrl must match B1 slide URL`
        );
        let textareaVal = String(findByTestId(lastTree, "zalo-broadcast-textarea")?.props?.value || "");
        assert.equal(
          doesZaloTextContainExactUrl(textareaVal, expectedPreIB1Url),
          true,
          `[${modeTag}] PREI B1 Zalo textarea must embed exact B1 slide URL`
        );
        assert.ok(
          textareaVal.includes(`- ${DEFAULT_STUDY_MATERIALS_LABEL}: ${expectedPreIB1Url}`),
          `[${modeTag}] PREI B1 Zalo textarea must include default label + B1 URL`
        );

        // Step B: Switch to PREI B2 -> distinct B2 URL, no B1 leak
        getApi().setSelectedSessionId(preiS2);
        await flush();

        assert.equal(
          getApi().effectiveStudyMaterialsUrl,
          expectedPreIB2Url,
          `[${modeTag}] PREI B2 effectiveStudyMaterialsUrl must match B2 slide URL`
        );
        assert.equal(
          getApi().listStudyMaterialsUrl,
          expectedPreIB2Url,
          `[${modeTag}] PREI B2 listStudyMaterialsUrl must match B2 slide URL`
        );
        textareaVal = String(findByTestId(lastTree, "zalo-broadcast-textarea")?.props?.value || "");
        assert.equal(
          doesZaloTextContainExactUrl(textareaVal, expectedPreIB2Url),
          true,
          `[${modeTag}] PREI B2 Zalo textarea must embed exact B2 slide URL`
        );
        assert.equal(
          doesZaloTextContainExactUrl(textareaVal, expectedPreIB1Url),
          false,
          `[${modeTag}] PREI B2 Zalo textarea must NOT leak B1 slide URL`
        );

        // Step C (CRITICAL ANTI-LEAK): Switch from B2 -> B13 (missing slide, < 14) while B13 /list fetch is STILL IN FLIGHT!
        // `listStudyMaterialsUrl` still holds B2's URL during the transition, yet `effectiveStudyMaterialsUrl`
        // AND `zaloBroadcastText` MUST ALREADY be empty (0 leak of stale B2 URL)!
        holdSession13Fetch = true;
        getApi().setSelectedSessionId(preiS13);
        await flush();

        assert.equal(
          getApi().listStudyMaterialsUrl,
          expectedPreIB2Url,
          `[${modeTag}] Precondition check: stale listStudyMaterialsUrl still holds B2 URL while B13 fetch is paused`
        );
        assert.equal(
          getApi().effectiveStudyMaterialsUrl,
          "",
          `[${modeTag}] Switching PREI B2 -> B13 must immediately resolve effectiveStudyMaterialsUrl='' even while B13 fetch is in flight`
        );
        textareaVal = String(findByTestId(lastTree, "zalo-broadcast-textarea")?.props?.value || "");
        assert.equal(
          /drive\.google\.com/i.test(textareaVal),
          false,
          `[${modeTag}] PREI B13 mid-transition Zalo textarea must NEVER leak stale B2 Drive URL`
        );

        // Now resolve the deferred B13 /list fetch -> server returns "" -> listStudyMaterialsUrl MUST clear to ""
        holdSession13Fetch = false;
        assert.ok(releaseSession13Fetch, `[${modeTag}] Deferred B13 /list fetch must have been initiated`);
        {
          const fn: () => void = releaseSession13Fetch;
          releaseSession13Fetch = null;
          fn();
        }
        await flush();

        assert.equal(
          getApi().selectedSessionId,
          preiS13,
          `[${modeTag}] Active session must remain PREI B13 after /list resolves`
        );
        assert.equal(
          getApi().listStudyMaterialsUrl,
          "",
          `[${modeTag}] Server empty studyMaterialsUrl on PREI B13 must clear listStudyMaterialsUrl to ''`
        );
        assert.equal(
          getApi().effectiveStudyMaterialsUrl,
          "",
          `[${modeTag}] After B13 fetch resolves, effectiveStudyMaterialsUrl must remain ''`
        );
        textareaVal = String(findByTestId(lastTree, "zalo-broadcast-textarea")?.props?.value || "");
        assert.equal(
          /drive\.google\.com/i.test(textareaVal),
          false,
          `[${modeTag}] After B13 fetch resolves, Zalo textarea must contain 0 Drive URLs`
        );

        // Step D: Switch to Coding class VT-PTA01 B1 & B5 -> both embed exact PTA course PDF URL
        getApi().setClassCode(ptaClass);
        getApi().setClassId(ptaClass);
        getApi().setSelectedSessionId(ptaS1);
        await flush();

        assert.equal(
          getApi().effectiveStudyMaterialsUrl,
          expectedPtaUrl,
          `[${modeTag}] Coding PTA B1 effectiveStudyMaterialsUrl must match PTA course PDF URL`
        );
        textareaVal = String(findByTestId(lastTree, "zalo-broadcast-textarea")?.props?.value || "");
        assert.equal(
          doesZaloTextContainExactUrl(textareaVal, expectedPtaUrl),
          true,
          `[${modeTag}] Coding PTA B1 Zalo textarea must embed exact PTA course PDF URL`
        );

        getApi().setSelectedSessionId(ptaS5);
        await flush();
        assert.equal(
          getApi().effectiveStudyMaterialsUrl,
          expectedPtaUrl,
          `[${modeTag}] Coding PTA B5 effectiveStudyMaterialsUrl must match PTA course PDF URL`
        );
        textareaVal = String(findByTestId(lastTree, "zalo-broadcast-textarea")?.props?.value || "");
        assert.equal(
          doesZaloTextContainExactUrl(textareaVal, expectedPtaUrl),
          true,
          `[${modeTag}] Coding PTA B5 Zalo textarea must embed exact PTA course PDF URL`
        );
      };

      await runPageAntiLeakScenario();

      console.log("  ✓ [SM-04] PASS (live list API + real rendered page.tsx shared Zalo builder anti-leak verified)");
    }

    console.log("\n✅ ALL v3.9.64 STUDY MATERIALS TESTS PASSED (SM-01, SM-02, SM-03, SM-04)!");
  } finally {
    try {
      closeDb();
    } catch {
      // ignore close errors during cleanup
    }
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    } catch {
      // ignore temp cleanup errors
    }

    // Verify 100% SHA-256 preservation of all real production files
    for (const item of baselineHashes) {
      assert.equal(
        sha256File(item.abs),
        item.sha,
        `CRITICAL: Protected real file mutated during test run: ${item.abs}`
      );
    }
  }
}

main().catch((err) => {
  console.error("❌ v3.9.64 study materials test failed:", err);
  process.exit(1);
});
