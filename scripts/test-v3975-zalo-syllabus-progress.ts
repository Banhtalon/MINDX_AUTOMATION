/**
 * ISOLATED COMPREHENSIVE VERIFICATION SUITE — v3.9.75 (Approved Plan v2)
 * Covers [G1] Course Progression / Extended Syllabus / Offline QR / Zalo Rich Text & Templates,
 *        [G2] Read-Only 14-Session Student Progress (Teacher/Substitute/Rotation Scope, Cutoff, Honesty, Dedupe),
 *        [G3] LEGO ROB4 Verified Schema, Empty `checkpointSessions: []`, & Unverified LMS Write Block,
 *        [G4] Opt-In AI Memory (`usePriorMemory` default OFF), Teacher-Scoped AI Summary, 5 INSUFFICIENT_INFO Cases,
 *             Adversarial Continuity Guard across ALL 3 AI Flows, & Real JSX `/session-comments` Wiring.
 *
 * 100% isolated in `os.tmpdir()` — ZERO writes to live `data/`, `playwright-auth/`, or real Gemini/LMS endpoints.
 */

import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";

const req = createRequire(import.meta.url);
const esbuild: any = req("esbuild");
const QRCode: any = req("qrcode");

function sha256File(filePath: string): string {
  return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

function makeLocalRequest(url: string, init?: RequestInit): Request {
  return new Request(url, {
    ...init,
    headers: {
      host: "127.0.0.1:3000",
      origin: "http://127.0.0.1:3000",
      ...(init?.headers || {}),
    },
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
    if (Array.isArray(item)) flattenChildren(item, out);
    else out.push(item);
  }
  return out;
}

function createVElement(type: any, props: any, ...rawChildren: any[]): any {
  const children = flattenChildren(rawChildren);
  if (typeof type === "function") {
    return type({ ...(props || {}), children });
  }
  return { type, props: { ...(props || {}), children }, children };
}

function isVNode(node: any): node is VNode {
  return Boolean(node && typeof node === "object" && "type" in node && "props" in node);
}

function findAllNodes(node: any, predicate: (n: VNode) => boolean, acc: VNode[] = []): VNode[] {
  if (!isVNode(node)) return acc;
  if (predicate(node)) acc.push(node);
  for (const child of node.children || []) findAllNodes(child, predicate, acc);
  return acc;
}

function findByTestId(tree: any, testId: string): VNode | undefined {
  return findAllNodes(tree, (n) => n.props?.["data-testid"] === testId)[0];
}

function getTextContent(node: any): string {
  if (node === null || node === undefined || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(getTextContent).join("");
  if (isVNode(node)) return (node.children || []).map(getTextContent).join("");
  return "";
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

interface MockLegoGqlState {
  classesById: Record<string, any>;
  updateCalls: Array<any>;
}

function startMockLegoLmsServer(
  state: MockLegoGqlState
): Promise<{ url: string; close: () => Promise<void> }> {
  return new Promise((resolve) => {
    const server = http.createServer((reqHttp, resHttp) => {
      let body = "";
      reqHttp.on("data", (chunk) => (body += chunk));
      reqHttp.on("end", () => {
        resHttp.setHeader("Content-Type", "application/json");
        let parsed: any = {};
        try {
          parsed = JSON.parse(body || "{}");
        } catch {}
        const op = String(parsed.operationName || "");
        const vars = parsed.variables || {};

        if (
          op === "GetClassWriteContext" ||
          op === "GetClassWriteContextSafe" ||
          op === "GetClassById" ||
          op === "GetClassByIdSafe"
        ) {
          const doc = state.classesById[String(vars.id || "")];
          resHttp.statusCode = 200;
          resHttp.end(JSON.stringify({ data: { classesById: doc || null } }));
          return;
        }

        if (op === "UpdateSlotComment") {
          const payload = vars.payload || {};
          state.updateCalls.push(JSON.parse(JSON.stringify(payload)));
          const doc = state.classesById[String(payload.classId || "")];
          if (doc && payload.studentComment) {
            const slot = (doc.slots || []).find(
              (s: any) => String(s._id) === String(payload.slotId)
            );
            const att = slot?.studentAttendance?.find(
              (a: any) => String(a._id) === String(payload.studentComment.studentAttendanceId)
            );
            if (att) {
              att.comment = payload.studentComment.content || att.comment;
              att.commentByAreas = JSON.parse(
                JSON.stringify(payload.studentComment.byAreas || [])
              );
            }
          }
          resHttp.statusCode = 200;
          resHttp.end(
            JSON.stringify({
              data: {
                classes: {
                  updateSlotComment: doc || { id: payload.classId, slots: [] },
                },
              },
            })
          );
          return;
        }

        resHttp.statusCode = 200;
        resHttp.end(JSON.stringify({ data: {} }));
      });
    });
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      resolve({
        url: `http://127.0.0.1:${port}/graphql`,
        close: () => new Promise<void>((r) => server.close(() => r())),
      });
    });
  });
}

async function main() {
  const repoRoot = process.cwd();
  const protectedPaths = [
    "data/mindx_bot.db",
    "data/mindx_bot.db-wal",
    "data/mindx_bot.db-shm",
    "data/running_classes.json",
    "data/config/lms_class_ids.json",
    "data/config/courses_syllabus.json",
    "playwright-auth/lms_token_teacher.json",
    "playwright-auth/lms_token_admin.json",
    "playwright-auth/mindx_role_state.json",
  ]
    .map((rel) => path.resolve(repoRoot, rel))
    .filter((abs) => fs.existsSync(abs))
    .map((abs) => ({ abs, sha: sha256File(abs) }));

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-v3975-suite-"));
  const tmpDataDir = path.join(tmpRoot, "data");
  const tmpConfigDir = path.join(tmpDataDir, "config");
  const tmpTokenDir = path.join(tmpRoot, "tokens");
  const tmpRoleStateDir = path.join(tmpRoot, "role-state");
  const tmpTeachingDir = path.join(tmpRoot, "teaching-session");
  const tmpDbPath = path.join(tmpDataDir, "mindx_bot.db");
  const tmpRunningClassesPath = path.join(tmpDataDir, "running_classes.json");
  const tmpLmsClassIdsPath = path.join(tmpConfigDir, "lms_class_ids.json");
  fs.mkdirSync(tmpConfigDir, { recursive: true });
  fs.mkdirSync(tmpTokenDir, { recursive: true });
  fs.mkdirSync(tmpRoleStateDir, { recursive: true });
  fs.mkdirSync(tmpTeachingDir, { recursive: true });

  // Copy real courses_syllabus.json into isolated tmpConfigDir so tests verify real 27-course data with 0 writes to repo
  const realSyllabusPath = path.resolve(repoRoot, "data/config/courses_syllabus.json");
  const realSyllabusRaw = fs.readFileSync(realSyllabusPath, "utf8");
  fs.writeFileSync(path.join(tmpConfigDir, "courses_syllabus.json"), realSyllabusRaw, "utf8");

  const origLmsUsername = process.env.LMS_USERNAME;
  const origTeachingUsername = process.env.TEACHING_USERNAME;
  const origGeminiKey = process.env.GEMINI_API_KEY;

  process.env.MINDX_DATA_DIR = tmpDataDir;
  process.env.MINDX_CONFIG_DIR = tmpConfigDir;
  process.env.MINDX_DB_PATH = tmpDbPath;
  process.env.MINDX_RUNNING_CLASSES_PATH = tmpRunningClassesPath;
  process.env.MINDX_LMS_CLASS_IDS_PATH = tmpLmsClassIdsPath;
  process.env.MINDX_LMS_TOKEN_DIR = tmpTokenDir;
  process.env.MINDX_ROLE_STATE_DIR = tmpRoleStateDir;
  process.env.MINDX_TEACHING_SESSION_DIR = tmpTeachingDir;
  process.env.ALLOWED_LOCAL_DIRS = tmpRoot;
  process.env.MINDX_ALLOWED_EXTRA_PATHS = tmpRoot;
  process.env.MINDX_ALLOW_TEST_HOSTS = "1";
  process.env.MINDX_LMS_API_WRITE = "true";
  process.env.LMS_USERNAME = "teacher_alpha";
  process.env.TEACHING_USERNAME = "teacher_alpha";
  process.env.GEMINI_API_KEY = "TEST_DUMMY_V3975_KEY";

  const { GoogleGenerativeAI } = await import("@google/generative-ai");
  const courseProgMod = await import("../src/lib/curriculum/course-progression");
  const zaloRichMod = await import("../src/lib/zalo/zalo-rich-text");
  const zaloSumMod = await import("../src/lib/zalo/zalo-summary");
  const cpColMod = await import("../src/lib/checkpoint/checkpoint-column-resolver");
  const cpCompMod = await import("../src/lib/checkpoint/checkpoint-competency");
  const compSpecsMod = await import("../src/lib/checkpoint/competency-specs");
  const quickTagMod = await import("../src/lib/quick-tags");
  const qcGuardMod = await import("../src/lib/comments/comment-qc-guard");
  const lmsClassUrlMod = await import("../src/lib/lms/lms-class-url");
  const hwCompMod = await import("../src/lib/report-card/homework-completion-helpers");
  const jsonConfigMod = await import("../src/lib/db/json-config");
  const sqliteMod = await import("../src/lib/db/sqlite");
  const subClassMod = await import("../src/lib/classes/substitute-classes");
  const progressSvcMod = await import("../src/lib/comments/student-progress-service");
  const commentGenMod = await import("../src/lib/gemini/comment-generator");
  const lmsWriteMod = await import("../src/lib/lms/lms-write-client");
  const saveCommentsMod = await import("../src/lib/playwright/save-comments");
  const syncClassMod = await import("../src/lib/playwright/sync-class");
  const classroomHelpersMod = await import("../src/lib/classroom/classroom-server-helpers");

  const { GET: progressGET } = await import("../src/app/api/student-progress/route");
  const { POST: progressAiPOST } = await import(
    "../src/app/api/student-progress/ai-summary/route"
  );
  const { GET: listGET } = await import("../src/app/api/session-comments/list/route");
  const { POST: saveLmsPOST } = await import("../src/app/api/session-comments/save-lms/route");
  const { POST: generateAiPOST } = await import(
    "../src/app/api/session-comments/generate-ai/route"
  );
  const { POST: configPOST } = await import("../src/app/api/config/route");

  const {
    calculateSha256,
    classSessionRepo,
    classroomSessionLogRepo,
    closeDb,
    extractCheckpointCoreSnapshotHash,
    getDb,
    scoreMatrixRepo,
    session14EvalRepo,
    sessionFeedbackRepo,
    studentProgressSummaryRepo,
    studentRepo,
  } = sqliteMod;

  const upsertLog = (item: any) => classroomSessionLogRepo.upsertBatch([item]);
  const origGetGenerativeModel = GoogleGenerativeAI.prototype.getGenerativeModel;
  let mockServer: { url: string; close: () => Promise<void> } | null = null;
  const closeMockServerIfOpen = async () => {
    const srv = mockServer;
    mockServer = null;
    if (srv) {
      await srv.close();
    }
  };
  let passed = 0;

  const check = async (name: string, fn: () => void | Promise<void>) => {
    await fn();
    passed++;
    console.log(`  PASS  ${name}`);
  };

  try {
    console.log(
      "=== [v3.9.75] COMPREHENSIVE ISOLATED TEST SUITE (G1 + G2 + G3 + G4 + UI) ==="
    );

    // Seed quick tags in isolated tmpConfigDir
    jsonConfigMod.saveQuickTags([
      {
        category: "regular_coding",
        categoryName: "Lập trình",
        track: "coding",
        tags: [
          { id: "c_good", label: "✅ Tiếp thu tốt", sentiment: "positive", role: "good", hint: "nắm bài tốt" },
          { id: "c_hw", label: "📝 Làm bài tập đầy đủ", sentiment: "positive", role: "good", hint: "hoàn thành bài tập" },
          { id: "c_dist", label: "👀 Mất tập trung", sentiment: "constructive", role: "distracted", hint: "cần tập trung hơn" },
        ],
      },
      {
        category: "regular_robotics",
        categoryName: "Robotics",
        track: "robotics",
        tags: [
          { id: "r_good", label: "🔧 Lắp ráp đúng mẫu", sentiment: "positive", role: "good", hint: "lắp ráp đúng mẫu" },
          { id: "r_dist", label: "👀 Cần nhắc tập trung", sentiment: "constructive", role: "distracted", hint: "cần tập trung hơn" },
        ],
      },
    ]);

    // =========================================================================
    // [G1] COURSE PROGRESSION, EXTENDED SYLLABUS, OFFLINE QR & ZALO RICH TEXT
    // =========================================================================
    console.log("\n--- [G1] Course Progression, Extended Syllabus, QR & Zalo ---");

    await check("[G1-01] course-progression.ts purity (0 server/Node/DB/Gemini imports) & progressions", () => {
      const cpSrc = fs.readFileSync(
        path.resolve(repoRoot, "src/lib/curriculum/course-progression.ts"),
        "utf8"
      );
      const forbiddenImportRe =
        /from\s+["'](?:node:|fs|path|crypto|better-sqlite3|@google\/generative-ai|.*\/db\/|.*\/gemini\/|.*\/playwright\/|.*\/lms\/)/;
      assert.equal(
        forbiddenImportRe.test(cpSrc),
        false,
        "course-progression.ts MUST NOT import Node/server/DB/Gemini modules"
      );

      // Approved progressions
      assert.equal(courseProgMod.resolveCourseProgression("VT-JSB15")?.nextCourseCode, "JSA");
      assert.equal(courseProgMod.resolveCourseProgression("VT-JSA15")?.nextCourseCode, "JSI");
      assert.equal(courseProgMod.resolveCourseProgression("VT-C4K-PTB02")?.nextCourseCode, "PTA");
      assert.equal(courseProgMod.resolveCourseProgression("VT-C4K-SB01")?.nextCourseCode, "SA");
      assert.equal(courseProgMod.resolveCourseProgression("VT-C4K-GB03")?.nextCourseCode, "GA");
      assert.equal(courseProgMod.resolveCourseProgression("VT-CSB01")?.nextCourseCode, "CSA");
      assert.equal(courseProgMod.resolveCourseProgression("VT-KIND-ROB4B04")?.nextCourseCode, "ROB4A");
      assert.equal(courseProgMod.resolveCourseProgression("VT-KIND-ROB4A02")?.nextCourseCode, "ROB4I");
      assert.equal(courseProgMod.resolveCourseProgression("VT-KIND-ROB4I01")?.nextCourseCode, "PREB");
      assert.equal(courseProgMod.resolveCourseProgression("VT-ROB-PREI03")?.nextCourseCode, "ARMB");
      assert.equal(courseProgMod.resolveCourseProgression("VT-ROB-ARMI03")?.nextCourseCode, "SEMIB");
      assert.equal(courseProgMod.resolveCourseProgression("VT-ROB-SEMIA01")?.nextCourseCode, "SEMII");

      // Terminal, ambiguous, unknown -> strictly null
      for (const noneCase of ["VT-JSI01", "VT-C4K-PTI12", "SI", "GI", "CSI", "SEMII", "VT-KIRO01", "VT-ROG01", "UNKNOWN99"]) {
        assert.equal(
          courseProgMod.resolveCourseProgression(noneCase),
          null,
          `Expected null progression for '${noneCase}'`
        );
      }
    });

    await check("[G1-02] courses_syllabus.json has exactly 27 courses (24 intact + ROB4B/A/I, 0 ROBOGEN), 14 sessions each", () => {
      const courses = JSON.parse(realSyllabusRaw);
      assert.equal(Array.isArray(courses), true);
      assert.equal(courses.length, 27, `Expected 27 courses, got ${courses.length}`);
      const codes = courses.map((c: any) => String(c.courseCode).toUpperCase());
      assert.equal(codes.includes("ROBOGEN"), false, "ROBOGEN must NOT exist in courses_syllabus.json");
      assert.equal(codes.includes("ROG"), false, "ROG must NOT exist in courses_syllabus.json");

      for (const c of courses) {
        assert.equal(
          Array.isArray(c.sessions) && c.sessions.length,
          14,
          `Course ${c.courseCode} must have 14 sessions`
        );
      }
      for (const legoCode of ["ROB4B", "ROB4A", "ROB4I"]) {
        const course = courses.find((c: any) => c.courseCode === legoCode);
        assert.ok(course, `Missing ${legoCode}`);
        assert.deepEqual(course.checkpointSessions, [5, 9]);
        assert.equal(course.contentStatus, "PENDING_VERIFICATION");
        assert.equal(course.platform, "LEGO Robotics 4+");
        assert.ok(
          course.sessions.every((s: any) => s.contentStatus === "PENDING_VERIFICATION"),
          `${legoCode} sessions must all be PENDING_VERIFICATION`
        );
      }
    });

    await check("[G1-03] convertZaloTextToRichHtml (WCAG #c2410c, anti-XSS, preserves *.py/a * b/x ** 2/__init__/URL)", () => {
      const sample = [
        "@All Kính gửi quý phụ huynh, tổng kết buổi 2",
        "Mã lớp: VT-PTB01",
        "📘 NỘI DUNG BUỔI HỌC:",
        "BÀI 2: BIẾN & TOÁN TỬ",
        "- Thực hành file *.py với biểu thức a * b, x ** 2 và hàm __init__.",
        "- Link: https://drive.google.com/file/d/AbCdEf/view?usp=sharing",
        "- Chặn XSS: <script>alert('xss')</script> <img src=x onerror=alert(1)>",
        "💖 Em xin cảm ơn Quý phụ huynh!",
      ].join("\n");

      assert.equal(zaloRichMod.ZALO_RICH_TEXT_COLORS.greetingOrange.hex, "#c2410c");
      const html = zaloRichMod.convertZaloTextToRichHtml(sample);
      assert.ok(html.startsWith("<!--StartFragment-->"));
      assert.ok(html.endsWith("<!--EndFragment-->"));
      assert.ok(html.includes("rgb(194, 65, 12)"), "Must use #c2410c RGB for greetings");
      assert.ok(html.includes("rgb(220, 38, 38)"), "Must use #dc2626 RGB for headings");
      assert.ok(html.includes("rgb(29, 78, 216)"), "Must use #1d4ed8 RGB for accent blue");
      assert.ok(html.includes("rgb(21, 128, 61)"), "Must use #15803d RGB for green thanks");
      assert.ok(html.includes("rgb(30, 41, 59)"), "Must use #1e293b RGB for body slate");
      assert.equal(html.includes("<script>"), false, "Must escape <script>");
      assert.equal(html.includes("<img "), false, "Must escape <img>");
      assert.ok(html.includes("&lt;script&gt;alert(&#39;xss&#39;)&lt;/script&gt;"));
      assert.ok(html.includes("*.py"));
      assert.ok(html.includes("a * b"));
      assert.ok(html.includes("x ** 2"));
      assert.ok(html.includes("__init__"));
      assert.ok(html.includes("https://drive.google.com/file/d/AbCdEf/view?usp=sharing"));
    });

    await check("[G1-04] extractZaloNewHomeworkOnly (excludes Part 2 names, ambiguous flag) & extractZaloOldBtvnStatusOnly", () => {
      const fullWithPart2 = [
        "@All Kính gửi quý phụ huynh, giáo viên xin phép tổng kết sau buổi học số 4 ngày 12/03/2026",
        "Mã lớp: VT-PTB01",
        "📘 NỘI DUNG BUỔI HỌC:",
        "BÀI 4: VÒNG LẶP",
        "- Tìm hiểu vòng lặp for.",
        "📝 NHIỆM VỤ KHI VỀ NHÀ:",
        "Làm bài tập về nhà trên Denise bao gồm:",
        "+ 10 câu hỏi trắc nghiệm.",
        "+ 2 bài thực hành (làm theo yêu cầu đề bài).",
        "⏰ Hạn nộp: Thứ Năm, ngày 19/03/2026",
        "📌 NỘI DUNG BUỔI HỌC KẾ TIẾP:",
        "Thời gian: 18:00 - 20:00 Thứ Năm, ngày 19/03/2026",
        "📊 TÌNH TRẠNG BÀI TẬP VỀ NHÀ:",
        "Em xin phép cập nhật tình trạng làm bài của các con:",
        "- Những bạn chưa nộp bài: Minh Khôi (bài 1), Gia An (bài 2)",
        "Em xin cảm ơn Quý phụ huynh!",
      ].join("\n");

      const hwOnly = zaloRichMod.extractZaloNewHomeworkOnly(fullWithPart2);
      assert.equal(hwOnly.ok, true);
      assert.equal(hwOnly.ambiguous, false);
      assert.ok(hwOnly.text.includes("10 câu hỏi trắc nghiệm"));
      assert.ok(hwOnly.text.includes("⏰ Hạn nộp: Thứ Năm, ngày 19/03/2026"));
      assert.equal(hwOnly.text.includes("Minh Khôi"), false, "MUST NEVER leak Part 2 student names");
      assert.equal(hwOnly.text.includes("Gia An"), false, "MUST NEVER leak Part 2 student names");
      assert.equal(hwOnly.text.includes("TÌNH TRẠNG BÀI TẬP VỀ NHÀ"), false);

      const oldBtvn = zaloRichMod.extractZaloOldBtvnStatusOnly(fullWithPart2);
      assert.equal(oldBtvn.ok, true);
      assert.equal(oldBtvn.ambiguous, false);
      assert.ok(oldBtvn.text.includes("Minh Khôi"));
      assert.equal(oldBtvn.text.includes("10 câu hỏi trắc nghiệm"), false);

      // Edited/unrecognized homework header -> fail-closed ambiguous: true
      const editedText = [
        "@All Tổng kết buổi 4",
        "BÀI TẬP TUẦN NÀY:",
        "+ 10 câu hỏi trắc nghiệm.",
        "⏰ Hạn nộp: 19/03/2026",
      ].join("\n");
      const amb = zaloRichMod.extractZaloNewHomeworkOnly(editedText);
      assert.equal(amb.ok, false);
      assert.equal(amb.ambiguous, true);
    });

    await check("[G1-05] buildAutoZaloBroadcastText: standard intact, opening_b1 honest, StudentBook opt-in, Parent Qs, PENDING excluded", () => {
      const verifiedCourse = {
        courseCode: "JSB",
        courseName: "Web Developer - Basic",
        contentStatus: "VERIFIED" as const,
        sessions: [
          {
            sessionNumber: 1,
            topic: "Giới thiệu HTML cơ bản",
            keyKnowledge: ["Cấu trúc thẻ HTML", "Tạo trang giới thiệu cá nhân"],
            homeworkBrief: "Hoàn thành bài tập trên Denise",
            studentBookPages: "Trang 4–11",
            parentDiscussionQuestions: ["Hôm nay con đã tạo được thẻ tiêu đề nào trên trang web?"],
            contentStatus: "VERIFIED" as const,
          },
          {
            sessionNumber: 2,
            topic: "CSS & Bố cục cơ bản",
            keyKnowledge: ["Định kiểu màu sắc"],
            homeworkBrief: "",
            contentStatus: "VERIFIED" as const,
          },
        ],
      };

      const pendingCourse = {
        courseCode: "ROB4B",
        courseName: "Robotics 4+ Basic",
        platform: "LEGO Robotics 4+",
        contentStatus: "PENDING_VERIFICATION" as const,
        sessions: [
          {
            sessionNumber: 1,
            topic: "KHUNG CHỜ XÁC MINH BUỔI 1 ROB4B",
            keyKnowledge: ["MỤC CHỜ XÁC MINH BÍ MẬT"],
            homeworkBrief: "BTVN CHỜ XÁC MINH",
            studentBookPages: "Trang 999 CHỜ XÁC MINH",
            parentDiscussionQuestions: ["CÂU HỎI CHỜ XÁC MINH?"],
            studyMaterialsUrl: "https://example.com/unverified-rob4b",
            contentStatus: "PENDING_VERIFICATION" as const,
          },
        ],
      };

      const baseParams = {
        classCode: "VT-JSB15",
        selectedSessionId: "VT-JSB15_SESS_1",
        sessionNumber: 1,
        sessions: [
          { sessionId: "VT-JSB15_SESS_1", sessionNumber: 1, topic: "Giới thiệu HTML cơ bản", date: "10/03/2026", startTime: "18:00", endTime: "20:00" },
          { sessionId: "VT-JSB15_SESS_2", sessionNumber: 2, topic: "CSS & Bố cục cơ bản", date: "17/03/2026" },
        ],
        students: [
          { studentId: "S1", fullName: "Nguyễn Minh An", attendanceStatus: "PRESENT" as const, isActive: true },
        ],
        syllabusList: [verifiedCourse, pendingCourse],
      };

      // Standard default: StudentBook & Parent Questions OFF
      const standardText = zaloSumMod.buildAutoZaloBroadcastText(baseParams);
      assert.ok(standardText.includes("@All Kính gửi quý phụ huynh"));
      assert.ok(standardText.includes("ổn định đầu giờ tốt"));
      assert.equal(standardText.includes("Trang 4–11"), false, "StudentBook must be opt-in (OFF by default)");
      assert.equal(standardText.includes("GỢI Ý BA MẸ"), false, "Parent questions must be opt-in (OFF by default)");

      // Opt-in StudentBook + Parent Questions ON
      const enrichedText = zaloSumMod.buildAutoZaloBroadcastText({
        ...baseParams,
        includeStudentBookPages: true,
        includeParentQuestions: true,
      });
      assert.ok(enrichedText.includes("Trang 4–11"));
      assert.ok(enrichedText.includes("💬 GỢI Ý BA MẸ TRÒ CHUYỆN CÙNG CON:"));
      assert.ok(enrichedText.includes("Hôm nay con đã tạo được thẻ tiêu đề nào trên trang web?"));

      // opening_b1 honest welcome
      const openingText = zaloSumMod.buildAutoZaloBroadcastText({
        ...baseParams,
        templateMode: "opening_b1",
        includeStudentBookPages: true,
        includeParentQuestions: true,
      });
      assert.ok(openingText.includes("🎉 CHÀO MỪNG KHAI GIẢNG KHÓA HỌC – VT-JSB15"));
      assert.ok(openingText.includes("Web Developer - Basic"));
      assert.ok(openingText.includes("10/03/2026"));
      assert.ok(openingText.includes("18:00 - 20:00"));
      assert.ok(openingText.includes("Trang 4–11"));
      assert.equal(openingText.includes("ổn định đầu giờ tốt"), false, "opening_b1 must NOT invent attendance praise");

      // PENDING_VERIFICATION course strictly excluded from parent Zalo!
      const pendingZalo = zaloSumMod.buildAutoZaloBroadcastText({
        classCode: "VT-KIND-ROB4B04",
        selectedSessionId: "VT-KIND-ROB4B04_SESS_1",
        sessionNumber: 1,
        sessions: [
          { sessionId: "VT-KIND-ROB4B04_SESS_1", sessionNumber: 1, topic: "", date: "10/03/2026" },
        ],
        students: [
          { studentId: "L1", fullName: "Bé Bảo Nam", attendanceStatus: "PRESENT", isActive: true },
        ],
        syllabusList: [verifiedCourse, pendingCourse],
        includeStudentBookPages: true,
        includeParentQuestions: true,
        includePart3MediaReminder: true,
      });
      assert.equal(pendingZalo.includes("KHUNG CHỜ XÁC MINH"), false);
      assert.equal(pendingZalo.includes("MỤC CHỜ XÁC MINH"), false);
      assert.equal(pendingZalo.includes("Trang 999"), false);
      assert.equal(pendingZalo.includes("CÂU HỎI CHỜ XÁC MINH"), false);
      assert.equal(pendingZalo.includes("unverified-rob4b"), false);
    });

    await check("[G1-06] LocalQrCode offline SVG generation (0 network calls)", async () => {
      const svg: string = await QRCode.toString("https://docs.google.com/presentation/d/test-slide", {
        type: "svg",
        errorCorrectionLevel: "M",
        margin: 2,
      });
      assert.ok(svg.includes("<svg") && svg.includes("</svg>"), "QR must generate valid offline SVG");
      assert.equal(svg.includes("api.qrserver.com"), false);
      assert.equal(svg.includes("chart.googleapis.com"), false);
    });

    // =========================================================================
    // [G2] READ-ONLY 14-SESSION STUDENT PROGRESS (SCOPED & CUTOFF)
    // =========================================================================
    console.log("\n--- [G2] Read-Only 14-Session Student Progress (Scoped & Cutoff) ---");

    await check("[G2-01] Class/Account isolation, Substitute & Rotation scope, Cutoff B6, 5-state attendance, BTVN honesty, Dedupe & S14 findOne (0 writes)", async () => {
      // Seed two classes with same student full name "Nguyễn Minh An"
      const clsA = "VT-JSB20";
      const clsB = "VT-JSB21";
      studentRepo.upsert({ studentId: "STU_A1", lmsStudentId: "LMS_A1", classId: clsA, fullName: "Nguyễn Minh An", isActive: 1 });
      studentRepo.upsert({ studentId: "STU_A2", lmsStudentId: "LMS_A2", classId: clsA, fullName: "Trần Gia Huy", isActive: 1 });
      studentRepo.upsert({ studentId: "STU_B1", lmsStudentId: "LMS_B1", classId: clsB, fullName: "Nguyễn Minh An", isActive: 1 });

      // Sessions 1..14 for clsA (B1..B10 past/started, B11..B14 future -> NOT_STARTED unless seeded)
      for (let s = 1; s <= 14; s++) {
        classSessionRepo.upsert({
          classId: clsA,
          className: clsA,
          sessionId: `${clsA}_SESS_${s}`,
          sessionNumber: s,
          topic: `Bài ${s} JSB`,
          date: s <= 10 ? `0${Math.min(9, s)}/01/2026` : "",
          scheduledDate: s <= 10 ? `2026-01-${String(s).padStart(2, "0")}` : `2099-05-${String(s).padStart(2, "0")}`,
        });
      }
      classSessionRepo.upsert({ classId: clsB, className: clsB, sessionId: `${clsB}_SESS_1`, sessionNumber: 1, topic: "Bài 1 B", date: "01/01/2026" });

      // B1 PRESENT, B2 LATE, B3 PRESENT + Dual-source issue "Nói chuyện riêng (2 lần)", B4 ABSENT, B5 UNKNOWN (class active on peer STU_A2, not STU_A1), B6 PRESENT, B7..B9 PRESENT (future relative to cutoff=6)
      sessionFeedbackRepo.upsert({
        classId: clsA,
        sessionId: `${clsA}_SESS_1`,
        studentId: "STU_A1",
        attendanceStatus: "PRESENT",
        finalText: "- **Điểm mạnh của học viên:** Con học rất tốt.\n\n- **Điểm cần cải thiện:** Cần thêm thực hành.\n\n- **Lời khuyên:** Tiếp tục phát huy.",
        status: "VERIFIED",
      });
      sessionFeedbackRepo.upsert({
        classId: clsA,
        sessionId: `${clsA}_SESS_2`,
        studentId: "STU_A1",
        attendanceStatus: "LATE",
        finalText: "- **Điểm mạnh của học viên:** Con hoàn thành bài.\n\n- **Điểm cần cải thiện:** Con đi học muộn.\n\n- **Lời khuyên:** Đi học đúng giờ hơn.",
        status: "APPROVED",
      });
      // Session 3: Dual-source issue recorded in BOTH classroom_session_logs AND session_feedbacks.teacherNote!
      upsertLog({
        classId: clsA,
        sessionNumber: 3,
        studentId: "STU_A1",
        attendanceStatus: "PRESENT",
        stars: 3,
        medals: 1,
        issueCountsJson: JSON.stringify({ noi_chuyen: 2 }),
        praiseCountsJson: JSON.stringify({ lam_tot: 1 }),
      });
      sessionFeedbackRepo.upsert({
        classId: clsA,
        sessionId: `${clsA}_SESS_3`,
        studentId: "STU_A1",
        attendanceStatus: "PRESENT",
        teacherNote: "Con nói chuyện riêng (2 lần) trong giờ làm bài.",
        finalText: "- **Điểm mạnh của học viên:** Con nắm bài tốt.\n\n- **Điểm cần cải thiện:** Trong giờ con nói chuyện riêng 2 lần.\n\n- **Lời khuyên:** Tập trung hơn nhé.",
        status: "VERIFIED",
      });
      // Session 4: ABSENT
      sessionFeedbackRepo.upsert({
        classId: clsA,
        sessionId: `${clsA}_SESS_4`,
        studentId: "STU_A1",
        attendanceStatus: "ABSENT",
        status: "DRAFT",
      });
      // Session 5: STU_A2 attended (so session started) while STU_A1 has NO record -> UNKNOWN
      sessionFeedbackRepo.upsert({
        classId: clsA,
        sessionId: `${clsA}_SESS_5`,
        studentId: "STU_A2",
        attendanceStatus: "PRESENT",
        status: "VERIFIED",
      });
      // Session 6: PRESENT + 2 stars
      upsertLog({
        classId: clsA,
        sessionNumber: 6,
        studentId: "STU_A1",
        attendanceStatus: "PRESENT",
        stars: 2,
        medals: 0,
      });
      // Session 8 (> cutoff 6!): 10 stars + issue + CP2 at Session 9 -> MUST BE EXCLUDED at cutoff=6!
      upsertLog({
        classId: clsA,
        sessionNumber: 8,
        studentId: "STU_A1",
        attendanceStatus: "PRESENT",
        stars: 10,
        medals: 1,
        issueCountsJson: JSON.stringify({ viec_rieng: 3 }),
      });
      sessionFeedbackRepo.upsert({
        classId: clsA,
        sessionId: `${clsA}_SESS_9`,
        studentId: "STU_A1",
        attendanceStatus: "PRESENT",
        status: "VERIFIED",
        finalText: "CP2 verified",
        checkpointDataJson: JSON.stringify({ cpStage: 2, theoryScore: 4.5, practiceScore: 4.0, competencyAverage: 4.4 }),
      });

      // Score matrix BTVN for clsA: B1 GRADED score 0 (real 0!), B2 SUBMITTED_UNGRADED, B3 NOT_SUBMITTED, B4 REDO, B8 GRADED score 100 (> cutoff 6)
      scoreMatrixRepo.save(clsA, {
        success: true,
        classId: clsA,
        scrapedAt: new Date().toISOString(),
        columns: [
          { columnId: "c1", sessionNumber: 1, title: "Homework 1" },
          { columnId: "c2", sessionNumber: 2, title: "Homework 2" },
          { columnId: "c3", sessionNumber: 3, title: "Homework 3" },
          { columnId: "c4", sessionNumber: 4, title: "Homework 4" },
          { columnId: "c8", sessionNumber: 8, title: "Homework 8" },
        ],
        rows: [
          {
            studentId: "STU_A1",
            studentUid: "LMS_A1",
            cells: {
              c1: { columnId: "c1", status: "GRADED", score: 0, maxScore: 100 },
              c2: { columnId: "c2", status: "SUBMITTED_UNGRADED", score: null, maxScore: 100 },
              c3: { columnId: "c3", status: "NOT_SUBMITTED", score: null, maxScore: 100 },
              c4: { columnId: "c4", status: "REDO_REQUESTED", score: null, maxScore: 100 },
              c8: { columnId: "c8", status: "GRADED", score: 100, maxScore: 100 },
            },
          },
        ],
      });

      // Different class B data for same-name student
      upsertLog({
        classId: clsB,
        sessionNumber: 1,
        studentId: "STU_B1",
        attendanceStatus: "PRESENT",
        stars: 99,
      });

      // Ensure 0 rows in spck_session14_evaluations before GET
      const db = getDb();
      const s14CountBefore = (
        db.prepare("SELECT COUNT(*) as c FROM spck_session14_evaluations").get() as { c: number }
      ).c;
      assert.equal(s14CountBefore, 0);

      // Call GET /api/student-progress?classId=VT-JSB20&studentId=STU_A1&upToSession=6
      const resCutoff6 = await progressGET(
        makeLocalRequest(
          `http://127.0.0.1:3000/api/student-progress?classId=${clsA}&studentId=STU_A1&upToSession=6`
        )
      );
      assert.equal(resCutoff6.status, 200);
      const body6 = await resCutoff6.json();
      assert.equal(body6.success, true);
      assert.equal(body6.upToSessionNumber, 6);
      assert.equal(body6.timeline.length, 6, "Cutoff=6 MUST exclude sessions 7..14 from timeline");
      assert.equal(body6.overview.rewards.totalStars, 5, "Cutoff=6 MUST exclude B8's 10 stars (3+2=5)");
      assert.equal(body6.overview.checkpoints.length, 1, "Cutoff=6 includes only CP1 (B5), NOT CP2 (B9)");
      assert.equal(body6.overview.session14, null);

      // Attendance 5 states check at full 14 sessions
      const profile14 = progressSvcMod.buildStudentProgressProfile({
        classId: clsA,
        studentId: "STU_A1",
        upToSessionNumber: 14,
        nowMs: Date.UTC(2026, 1, 1),
      });
      assert.equal(profile14.overview.attendance.presentCount >= 3, true);
      assert.equal(profile14.overview.attendance.lateCount, 1);
      assert.equal(profile14.overview.attendance.absentCount, 1);
      assert.equal(profile14.overview.attendance.unknownCount >= 1, true);
      assert.equal(profile14.overview.attendance.notStartedCount, 4, "B11..B14 future must be NOT_STARTED");

      // Dual-source issue deduplication on Session 3
      const sess3 = body6.timeline.find((t: any) => t.sessionNumber === 3);
      assert.equal(sess3.issues.length, 1, "Dual-source issue must be deduplicated into 1 record");
      assert.equal(sess3.issues[0].key, "noi_chuyen");
      assert.equal(sess3.issues[0].count, 2);
      assert.deepEqual(sess3.issues[0].sources, ["classroom_log", "session_note"]);

      // BTVN assigned-only at cutoff=6: 4 assigned (B1=0 graded, B2 ungraded, B3 not submitted, B4 redo); B8 excluded!
      assert.equal(body6.overview.btvn.assignedCount, 4);
      assert.equal(body6.overview.btvn.gradedCount, 1);
      assert.equal(body6.overview.btvn.submittedUngradedCount, 1);
      assert.equal(body6.overview.btvn.notSubmittedCount, 1);
      assert.equal(body6.overview.btvn.redoCount, 1);
      assert.equal(body6.overview.btvn.avgScore100, 0, "Real score 0 is graded=0, separate from ungraded/redo/not-submitted");

      // Verify 0 rows auto-created in spck_session14_evaluations on read!
      const s14CountAfter = (
        db.prepare("SELECT COUNT(*) as c FROM spck_session14_evaluations").get() as { c: number }
      ).c;
      assert.equal(s14CountAfter, 0, "GET /api/student-progress MUST NOT auto-create Session 14 eval rows");

      // Verify class B isolation (99 stars in clsB did not bleed into clsA)
      const profB = progressSvcMod.buildStudentProgressProfile({ classId: clsB, studentId: "STU_B1", upToSessionNumber: 14 });
      assert.equal(profB.overview.rewards.totalStars, 99);
      assert.equal(profile14.overview.rewards.totalStars, 15); // 3 + 2 + 10

      // Teacher account scope keys differ across teacher_alpha vs teacher_beta
      const scopeAlpha = progressSvcMod.resolveTeacherProgressScope(clsA, { teacherAccountOverride: "teacher_alpha" });
      const scopeBeta = progressSvcMod.resolveTeacherProgressScope(clsA, { teacherAccountOverride: "teacher_beta" });
      assert.notEqual(scopeAlpha.teacherScopeKey, scopeBeta.teacherScopeKey);

      // Substitute scope restricts sessions strictly
      const scopeSub = progressSvcMod.resolveTeacherProgressScope(clsA, {
        teacherAccountOverride: "teacher_sub",
        substituteMetaOverride: {
          classCode: clsA,
          role: "SUBSTITUTE",
          isSubstitute: true,
          source: "MANUAL",
          substituteSessions: [5, 6],
          myScheduledSessions: [5, 6],
          otherTeacherBySession: { "1": "GV Chính", "2": "GV Chính", "3": "GV Chính" },
          updatedAt: new Date().toISOString(),
        } as any,
      });
      assert.equal(scopeSub.isRestricted, true);
      assert.deepEqual(scopeSub.allowedSessionNumbers, [5, 6]);

      // Teacher rotation (MAIN with otherTeacherBySession on B3) & TRANSFERRED_OUT after session 4
      const scopeRotated = progressSvcMod.resolveTeacherProgressScope(clsA, {
        teacherAccountOverride: "teacher_alpha",
        substituteMetaOverride: {
          classCode: clsA,
          role: "MAIN",
          isSubstitute: false,
          source: "AUTO",
          substituteSessions: [],
          myScheduledSessions: [1, 2, 4, 5, 6],
          otherTeacherBySession: { "3": "GV Dạy Thay" },
          updatedAt: new Date().toISOString(),
        } as any,
      });
      assert.equal(scopeRotated.isRestricted, true);
      assert.equal(scopeRotated.allowedSessionNumbers?.includes(3), false, "Rotated-out session 3 must be excluded");

      const scopeTransferred = progressSvcMod.resolveTeacherProgressScope(clsA, {
        teacherAccountOverride: "teacher_old",
        substituteMetaOverride: {
          classCode: clsA,
          role: "TRANSFERRED_OUT",
          isSubstitute: false,
          isTransferredOut: true,
          source: "AUTO",
          substituteSessions: [],
          myScheduledSessions: [1, 2, 3, 4],
          transferredAfterSession: 4,
          otherTeacherBySession: {},
          updatedAt: new Date().toISOString(),
        } as any,
      });
      assert.deepEqual(scopeTransferred.allowedSessionNumbers, [1, 2, 3, 4]);

      // Live SUBSTITUTE file integration excludes out-of-scope sessions from timeline & overview
      subClassMod.setManualClassRole({ classCode: clsA, role: "SUBSTITUTE", substituteSessions: [6] });
      const profSub = progressSvcMod.buildStudentProgressProfile({
        classId: clsA,
        studentId: "STU_A1",
        upToSessionNumber: 10,
      });
      assert.deepEqual(profSub.timeline.map((t) => t.sessionNumber), [6]);
      assert.equal(profSub.overview.rewards.totalStars, 2);
      // Restore clsA back to MAIN clean
      subClassMod.setManualClassRole({ classCode: clsA, role: "MAIN" });

      // Ungraded-only BTVN class MUST have avgScore100 === null (never coerced to 0)
      scoreMatrixRepo.save(clsB, {
        success: true,
        classId: clsB,
        scrapedAt: new Date().toISOString(),
        columns: [
          { columnId: "b1", sessionNumber: 1, title: "Homework 1" },
          { columnId: "b2", sessionNumber: 2, title: "Homework 2" },
        ],
        rows: [
          {
            studentId: "STU_B1",
            studentUid: "LMS_B1",
            cells: {
              b1: { columnId: "b1", status: "SUBMITTED_UNGRADED", score: null, maxScore: 100 },
              b2: { columnId: "b2", status: "NOT_SUBMITTED", score: null, maxScore: 100 },
            },
          },
        ],
      });
      const profBUngraded = progressSvcMod.buildStudentProgressProfile({
        classId: clsB,
        studentId: "STU_B1",
        upToSessionNumber: 4,
      });
      assert.equal(profBUngraded.overview.btvn?.assignedCount, 2);
      assert.equal(profBUngraded.overview.btvn?.gradedCount, 0);
      assert.equal(profBUngraded.overview.btvn?.avgScore100, null, "Ungraded/not-submitted MUST NOT coerce avgScore100 to 0");

      // Robotics/LEGO omits BTVN cleanly (`null`)
      const legoCls = "VT-KIND-ROB4B04";
      studentRepo.upsert({ studentId: "LEGO_S1", lmsStudentId: "LMS_LEGO_S1", classId: legoCls, fullName: "Bé Gia Bảo", isActive: 1 });
      const profLego = progressSvcMod.buildStudentProgressProfile({
        classId: legoCls,
        studentId: "LEGO_S1",
        upToSessionNumber: 10,
      });
      assert.equal(profLego.overview.isLego, true);
      assert.equal(profLego.overview.btvn, null, "Robotics/LEGO must omit BTVN cleanly (null)");
      assert.deepEqual(
        profLego.overview.checkpoints.map((c) => c.sessionNumber),
        [5, 9],
        "LEGO progress checkpoints must be sessions 5 and 9"
      );
      assert.ok(profLego.overview.checkpoints.every((c) => c.isLego && !c.hasTheoryPractice && c.competencyCount === 7));
    });

    // =========================================================================
    // [G3] LEGO ROB4 VERIFIED SCHEMA, EMPTY checkpointSessions: [] & UNVERIFIED LMS BLOCK
    // =========================================================================
    console.log("\n--- [G3] LEGO ROB4 Schema, Empty checkpointSessions: [] & Unverified LMS Write Block ---");

    await check("[G3-01] Two-step separation (VT-KIND-ROB4B04 -> ROB4B, VT-KIRO01 -> NEEDS_SELECTION, VT-ROG01 -> UNMATCHED) + override API", async () => {
      const syllabusList = jsonConfigMod.getCoursesSyllabus();

      const rRob4b = courseProgMod.resolveCourseSyllabusForClass("VT-KIND-ROB4B04", syllabusList);
      assert.equal(rRob4b.status, "MATCHED");
      assert.equal(rRob4b.isLego, true);
      assert.equal(rRob4b.course?.courseCode, "ROB4B");

      const rKiro = courseProgMod.resolveCourseSyllabusForClass("VT-KIRO01", syllabusList);
      assert.equal(rKiro.isLego, true);
      assert.equal(rKiro.status, "NEEDS_SELECTION", "VT-KIRO01 MUST NOT guess B/A/I level");
      assert.equal(rKiro.course, null);
      assert.ok(rKiro.candidateCourseCodes.includes("ROB4B"));
      assert.ok(rKiro.candidateCourseCodes.includes("ROB4A"));
      assert.ok(rKiro.candidateCourseCodes.includes("ROB4I"));

      const rRog = courseProgMod.resolveCourseSyllabusForClass("VT-ROG01", syllabusList);
      assert.equal(rRog.isLego, false);
      assert.equal(rRog.status, "UNMATCHED", "VT-ROG01 MUST NOT guess ROBOGEN");
      assert.equal(rRog.course, null);

      // Persist manual override VT-KIRO01 -> ROB4A via POST /api/config
      const resBadTrack = await configPOST(
        makeLocalRequest("http://127.0.0.1:3000/api/config", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ section: "classSyllabusOverrides", classCode: "VT-KIRO01", courseCode: "PTB" }),
        })
      );
      assert.equal(resBadTrack.status, 400, "LEGO class must reject non-LEGO Coding override");

      const resOk = await configPOST(
        makeLocalRequest("http://127.0.0.1:3000/api/config", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ section: "classSyllabusOverrides", classCode: "VT-KIRO01", courseCode: "ROB4A" }),
        })
      );
      assert.equal(resOk.status, 200);
      const savedOverrides = jsonConfigMod.getClassSyllabusOverrides();
      assert.equal(savedOverrides["VT-KIRO01"], "ROB4A");
      const rKiroAfter = courseProgMod.resolveCourseSyllabusForClass("VT-KIRO01", syllabusList, savedOverrides);
      assert.equal(rKiroAfter.status, "MATCHED");
      assert.equal(rKiroAfter.matchedBy, "override");
      assert.equal(rKiroAfter.course?.courseCode, "ROB4A");
    });

    await check("[G3-02] checkpoint-column-resolver.ts: LEGO 5 & 9, VEX 4 & 8, Coding 5 & 9", () => {
      assert.equal(cpColMod.getCanonicalCheckpointSessionNumber(1, "VT-KIND-ROB4B04"), 5);
      assert.equal(cpColMod.getCanonicalCheckpointSessionNumber(2, "VT-KIND-ROB4B04"), 9);
      assert.equal(cpColMod.getCheckpointStageFromSessionNumber("VT-KIND-ROB4B04", 5), 1);
      assert.equal(cpColMod.getCheckpointStageFromSessionNumber("VT-KIND-ROB4B04", 9), 2);
      assert.equal(cpColMod.getCheckpointStageFromSessionNumber("VT-KIND-ROB4B04", 4), null);

      assert.equal(cpColMod.getCanonicalCheckpointSessionNumber(1, "VT-ROB-ARMB20"), 4);
      assert.equal(cpColMod.getCanonicalCheckpointSessionNumber(2, "VT-ROB-ARMB20"), 8);
      assert.equal(cpColMod.getCheckpointStageFromSessionNumber("VT-ROB-ARMB20", 4), 1);
      assert.equal(cpColMod.getCheckpointStageFromSessionNumber("VT-ROB-ARMB20", 8), 2);
      assert.equal(cpColMod.getCheckpointStageFromSessionNumber("VT-ROB-ARMB20", 5), null);

      assert.equal(cpColMod.getCanonicalCheckpointSessionNumber(1, "VT-JSB15"), 5);
      assert.equal(cpColMod.getCanonicalCheckpointSessionNumber(2, "VT-JSB15"), 9);
      assert.equal(cpColMod.getCheckpointStageFromSessionNumber("VT-JSB15", 5), 1);
      assert.equal(cpColMod.getCheckpointStageFromSessionNumber("VT-JSB15", 9), 2);
    });

    await check("[G3-03] Unverified PENDING_VERIFICATION syllabus blocked on list, save-lms, uploadSessionCommentsViaApi & CommentSaver", async () => {
      const rob4bCls = "VT-KIND-ROB4B04";
      const sessId = `${rob4bCls}_SESS_2`;
      const rob4bCourse = jsonConfigMod.getCoursesSyllabus().find((c) => c.courseCode === "ROB4B")!;
      const unverifiedSess2 = rob4bCourse.sessions.find((s) => s.sessionNumber === 2)!;

      classSessionRepo.upsert({
        classId: rob4bCls,
        className: rob4bCls,
        sessionId: sessId,
        sessionNumber: 2,
        topic: unverifiedSess2.topic,
        topicSource: "SYLLABUS",
        lmsTopic: "",
        date: "15/03/2026",
      });

      // 1) GET /api/session-comments/list MUST NOT leak unverified ROB4B syllabus text
      const listRes = await listGET(
        makeLocalRequest(
          `http://127.0.0.1:3000/api/session-comments/list?classId=${rob4bCls}&sessionId=${sessId}`
        )
      );
      assert.equal(listRes.status, 200);
      const listJson = await listRes.json();
      assert.equal(listJson.data.syllabusPendingVerification, true);
      assert.equal(listJson.data.resolvedSessionMeta.blockedUnverifiedSyllabus, true);
      assert.equal(listJson.data.resolvedSessionMeta.topic, "");
      assert.deepEqual(listJson.data.resolvedSessionMeta.keyKnowledge, []);
      assert.equal(listJson.data.sessions.find((s: any) => s.sessionId === sessId)?.topic, "");

      // 2) POST /api/session-comments/save-lms MUST return 400 UNVERIFIED_SYLLABUS_CONTENT_BLOCKED
      const saveRes = await saveLmsPOST(
        makeLocalRequest("http://127.0.0.1:3000/api/session-comments/save-lms", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            classId: rob4bCls,
            classCode: rob4bCls,
            sessionId: sessId,
            topic: unverifiedSess2.topic,
            keyKnowledge: unverifiedSess2.keyKnowledge,
            homeworkBrief: unverifiedSess2.homeworkBrief,
          }),
        })
      );
      assert.equal(saveRes.status, 400);
      const saveJson = await saveRes.json();
      assert.equal(saveJson.code, "UNVERIFIED_SYLLABUS_CONTENT_BLOCKED");

      // 3) Direct uploadSessionCommentsViaApi MUST fail-closed with UNVERIFIED_SYLLABUS_CONTENT_BLOCKED
      let apiErrCode = "";
      try {
        await lmsWriteMod.uploadSessionCommentsViaApi({
          classId: rob4bCls,
          classCode: rob4bCls,
          sessionId: sessId,
          topic: unverifiedSess2.topic,
          preferApiWrite: true,
        });
      } catch (e: any) {
        apiErrCode = String(e?.errorCode || e?.message || "");
      }
      assert.ok(apiErrCode.includes("UNVERIFIED_SYLLABUS_CONTENT_BLOCKED"));

      // 4) Direct CommentSaver.saveComments MUST fail-closed with UNVERIFIED_SYLLABUS_CONTENT_BLOCKED
      let pwErrCode = "";
      try {
        await saveCommentsMod.CommentSaver.saveComments({
          classId: rob4bCls,
          classCode: rob4bCls,
          sessionId: sessId,
          topic: unverifiedSess2.topic,
        });
      } catch (e: any) {
        pwErrCode = String(e?.errorCode || e?.message || "");
      }
      assert.ok(pwErrCode.includes("UNVERIFIED_SYLLABUS_CONTENT_BLOCKED"));

      // 5) Genuine teacher/LMS custom topic passes leak detector cleanly
      const verifiedCustom = courseProgMod.detectUnverifiedSyllabusPayloadLeak({
        classCode: rob4bCls,
        sessionNumber: 2,
        topic: "Lắp ráp xe cứu hỏa LEGO thực tế trên lớp",
        syllabusList: jsonConfigMod.getCoursesSyllabus(),
      });
      assert.equal(verifiedCustom.blocked, false);
    });

    await check("[G3-04] Empty checkpointSessions: [] live LEGO ROB4 write (uploadSessionCommentsViaApi + CommentSaver) writes 7 LEGO RATE + CONTENT + RaW cleanly", async () => {
      const legoCls = "VT-KIND-ROB4B04";
      const lmsClassId = "69b5668c63c93e1e6f990488";
      const sess5Id = `${legoCls}_SESS_5`;
      const lmsStuId = "670000000000000000000501";

      const legoComp7 = {
        knowledgeInClass: 5,
        skillComputational: 4,
        skillProblemSolving: 4,
        skillCreativity: 5,
        skillComputerUse: 4,
        skillCommunication: 4,
        attitudeInClass: 5,
      };
      const legoAvg = compSpecsMod.calculateCompetencyAverageForClassPure(legoComp7, legoCls);
      const header = cpCompMod.formatCheckpointScoreHeaderLine({
        cpStage: 1,
        theoryScore: null,
        practiceScore: null,
        competencyAverage: legoAvg,
        isLego: true,
      });
      const finalText =
        `${header}\n` +
        `- **Điểm mạnh của học viên:** Con lắp ráp mô hình LEGO chắc chắn và hợp tác tốt với bạn.\n\n` +
        `- **Điểm cần cải thiện:** Con có thể thử thêm phương án gia cố khung bánh xe.\n\n` +
        `- **Lời khuyên:** Ba mẹ khích lệ con chia sẻ cách lắp ráp mô hình sau mỗi buổi học.`;

      const cpCore = {
        cpStage: 1,
        isLego: true,
        isRobotics: true,
        theoryScore: null,
        practiceScore: null,
        competencyScores: legoComp7,
        competencyAverage: legoAvg,
      };
      const snapHash = extractCheckpointCoreSnapshotHash(JSON.stringify(cpCore), legoCls);

      const seedLegoApproved = () => {
        studentRepo.upsert({
          studentId: lmsStuId,
          lmsStudentId: lmsStuId,
          classId: legoCls,
          fullName: "STUDENT_LEGO_01",
          isActive: 1,
        });
        sessionFeedbackRepo.upsert({
          classId: legoCls,
          sessionId: sess5Id,
          studentId: lmsStuId,
          attendanceStatus: "PRESENT",
          finalText,
          contentHash: calculateSha256(finalText),
          status: "APPROVED",
          checkpointDataJson: JSON.stringify({ ...cpCore, approvedSnapshotHash: snapHash }),
        });
      };

      const legoRateAreas = compSpecsMod.LEGO_COMPETENCY_AREA_SPECS.map((spec) => ({
        id: spec.commentAreaId,
        name: `[RBT 4+ và 6+ Lego] ${spec.labelVi}`,
        type: "RATE",
      }));

      const makeLiveLegoDoc = () => ({
        id: lmsClassId,
        name: legoCls,
        status: "RUNNING",
        centre: { id: "ctr_lego" },
        courseProcessId: "69b5668c63c93e1e6f990488",
        courseProcess: {
          id: "69b5668c63c93e1e6f990488",
          name: "[New] Robotics 4+ (Lego)",
          checkpointSessions: [],
          checkpointGradeTrees: [],
          specificSessions: [
            {
              session: 5,
              evaluations: [
                { id: "ev_lego_1", title: "ĐÁNH GIÁ LEGO", commentAreas: legoRateAreas },
              ],
              otherComments: [
                { id: "67b54307f79c7bc326e017ff", name: "Đánh giá chung", type: "CONTENT" },
              ],
            },
          ],
          defaultCommentAreas: [
            { id: "67b54307f79c7bc326e017ff", name: "Đánh giá chung", type: "CONTENT" },
          ],
        },
        students: [
          { activeInClass: true, student: { id: lmsStuId, fullName: "STUDENT_LEGO_01" } },
        ],
        slots: [
          {
            _id: "slot_lego_5",
            index: 4, // Slot index 4 = Buổi 5!
            studentAttendance: [
              {
                _id: "att_lego_1",
                status: "ATTENDED",
                comment: "",
                student: { id: lmsStuId, fullName: "STUDENT_LEGO_01" },
                commentByAreas: [],
              },
            ],
          },
        ],
      });

      const mockLegoState: MockLegoGqlState = {
        classesById: { [lmsClassId]: makeLiveLegoDoc() },
        updateCalls: [],
      };
      mockServer = await startMockLegoLmsServer(mockLegoState);

      // Part A: uploadSessionCommentsViaApi directly
      seedLegoApproved();
      const apiRes = await lmsWriteMod.uploadSessionCommentsViaApi({
        classId: legoCls,
        classCode: legoCls,
        sessionId: sess5Id,
        preferApiWrite: true,
        lmsClassIdOverride: lmsClassId,
        graphqlEndpoint: mockServer.url,
        authTokenOverride: "mock-lego-token",
      });
      assert.equal(apiRes.verifiedCount, 1);
      assert.equal(apiRes.failedCount, 0);
      assert.equal(mockLegoState.updateCalls.length, 1);
      const sent1 = mockLegoState.updateCalls[0];
      assert.equal(sent1.slotType, undefined, "LEGO empty checkpointSessions:[] MUST NOT force slotType:'CheckPoint'");
      const sentByAreas1 = sent1.studentComment.byAreas as any[];
      const sentRates1 = sentByAreas1.filter((a) => a.type === "RATE");
      const sentContent1 = sentByAreas1.find((a) => a.type === "CONTENT");
      const sentCp1 = sentByAreas1.find((a) => a.type === "CHECKPOINT");
      assert.equal(sentRates1.length, 7, "Must write all 7 LEGO RATE areas");
      assert.ok(sentContent1 && sentContent1.content.includes("Điểm mạnh của học viên"));
      assert.equal(sentCp1, undefined, "LEGO must NOT emit CHECKPOINT/LT/TH area");
      assert.equal(sessionFeedbackRepo.findOne(legoCls, sess5Id, lmsStuId)?.status, "VERIFIED");

      // Part B: CommentSaver.saveComments on fresh doc
      mockLegoState.classesById[lmsClassId] = makeLiveLegoDoc();
      mockLegoState.updateCalls = [];
      seedLegoApproved();
      const saverRes = await saveCommentsMod.CommentSaver.saveComments({
        classId: legoCls,
        classCode: legoCls,
        sessionId: sess5Id,
        preferApiWrite: true,
        lmsClassIdOverride: lmsClassId,
        graphqlEndpoint: mockServer.url,
        authTokenOverride: "mock-lego-token",
      });
      assert.equal(saverRes.verifiedCount, 1);
      assert.equal(saverRes.failedCount, 0);
      assert.equal(mockLegoState.updateCalls.length, 1);
      assert.equal(
        mockLegoState.updateCalls[0].studentComment.byAreas.filter((a: any) => a.type === "RATE").length,
        7
      );
      assert.equal(mockLegoState.updateCalls[0].slotType, undefined);

      await closeMockServerIfOpen();
    });

    // =========================================================================
    // [G4] OPT-IN AI MEMORY & TEACHER-SCOPED AI SUMMARY
    // =========================================================================
    console.log("\n--- [G4] Opt-In AI Memory, Teacher-Scoped AI Summary, 5 INSUFFICIENT_INFO & Continuity Guard ---");

    const memCls = "VT-PTB09";
    studentRepo.upsert({ studentId: "MEM_S1", lmsStudentId: "LMS_MEM_S1", classId: memCls, fullName: "Phạm Bảo Châu", isActive: 1 });
    studentRepo.upsert({ studentId: "MEM_S2", lmsStudentId: "LMS_MEM_S2", classId: memCls, fullName: "Lê Hoàng Minh", isActive: 1 });
    for (let s = 1; s <= 6; s++) {
      classSessionRepo.upsert({
        classId: memCls,
        className: memCls,
        sessionId: `${memCls}_SESS_${s}`,
        sessionNumber: s,
        topic: `Bài ${s} Python`,
        date: `0${s}/02/2026`,
      });
    }
    // Seed Session 5 VERIFIED comment with "mất tập trung 2 lần" + classroom log
    upsertLog({
      classId: memCls,
      sessionNumber: 5,
      studentId: "MEM_S1",
      attendanceStatus: "PRESENT",
      stars: 1,
      issueCountsJson: JSON.stringify({ khong_chu_y: 2 }),
    });
    sessionFeedbackRepo.upsert({
      classId: memCls,
      sessionId: `${memCls}_SESS_5`,
      studentId: "MEM_S1",
      attendanceStatus: "PRESENT",
      teacherNote: "Con mất tập trung (2 lần).",
      finalText:
        "- **Điểm mạnh của học viên:** Con hiểu ý tưởng bài toán tốt.\n\n" +
        "- **Điểm cần cải thiện:** Trong giờ thực hành hôm nay con còn **mất tập trung 2 lần** khiến tốc độ gõ lệnh bị chậm lại.\n\n" +
        "- **Lời khuyên:** Ba mẹ nhắc con giữ tập trung khi làm bài tại nhà.",
      status: "VERIFIED",
    });

    const capturedPrompts: string[] = [];
    let nextGeminiResponder: (prompt: string) => Promise<string> | string = () => "{}";

    GoogleGenerativeAI.prototype.getGenerativeModel = function () {
      const genFn = async (prompt: any) => {
        const textPrompt = typeof prompt === "string" ? prompt : JSON.stringify(prompt);
        capturedPrompts.push(textPrompt);
        const reply = await nextGeminiResponder(textPrompt);
        return { response: { text: () => reply } };
      };
      return {
        generateContent: genFn,
        __rawGenerateContent: genFn,
      } as any;
    };

    await check("[G4-01] usePriorMemory defaults OFF (0 priorMemoryContext in prompt) & PENDING_VERIFICATION excluded from AI prompts", async () => {
      capturedPrompts.length = 0;
      nextGeminiResponder = () =>
        JSON.stringify({
          feedbacks: [
            {
              anonymousId: "STUDENT_01",
              strengths: "Con tiếp thu kiến thức mới rất nhanh và chủ động hoàn thành bài tập Python.",
              improvements: "Con có thể thử viết thêm các trường hợp kiểm thử để mã nguồn gọn hơn.",
              actionPlan: "Ba mẹ khuyến khích con ôn lại cấu trúc hàm trong tuần này.",
              formattedFullComment:
                "- **Điểm mạnh của học viên:** Con tiếp thu kiến thức mới rất nhanh và chủ động hoàn thành bài tập Python.\n\n" +
                "- **Điểm cần cải thiện:** Con có thể thử viết thêm các trường hợp kiểm thử để mã nguồn gọn hơn.\n\n" +
                "- **Lời khuyên:** Ba mẹ khuyến khích con ôn lại cấu trúc hàm trong tuần này.",
            },
          ],
        });

      // 1) Default API call without usePriorMemory -> 0 priorMemoryContext
      const resDefault = await generateAiPOST(
        makeLocalRequest("http://127.0.0.1:3000/api/session-comments/generate-ai", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            session: {
              classId: memCls,
              classCode: memCls,
              sessionId: `${memCls}_SESS_6`,
              sessionNumber: 6,
              topic: "Hàm trong Python",
              keyKnowledge: ["Định nghĩa hàm def"],
            },
            students: [
              {
                studentId: "MEM_S1",
                fullName: "Phạm Bảo Châu",
                isActive: true,
                attendanceStatus: "PRESENT",
                quickTags: ["✅ Tiếp thu tốt"],
                teacherNote: "Con hoàn thành bài đúng yêu cầu.",
              },
            ],
          }),
        })
      );
      assert.equal(resDefault.status, 200);
      assert.equal(capturedPrompts.length, 1);
      assert.equal(
        capturedPrompts[0].includes("priorMemoryContext"),
        false,
        "usePriorMemory default OFF MUST NOT inject priorMemoryContext"
      );

      // 2) PENDING_VERIFICATION syllabus topic/keyKnowledge excluded from AI prompt
      const rob4bCls = "VT-KIND-ROB4B04";
      const rob4bCourse = jsonConfigMod.getCoursesSyllabus().find((c) => c.courseCode === "ROB4B")!;
      const rob4bSess3 = rob4bCourse.sessions.find((s) => s.sessionNumber === 3)!;
      studentRepo.upsert({ studentId: "LEGO_AI_1", classId: rob4bCls, fullName: "Bé Gia Khánh", isActive: 1 });
      classSessionRepo.upsert({ classId: rob4bCls, className: rob4bCls, sessionId: `${rob4bCls}_SESS_3`, sessionNumber: 3, topic: "", lmsTopic: "" });

      capturedPrompts.length = 0;
      await commentGenMod.CommentGenerator.generateBatchComments(
        {
          classId: rob4bCls,
          classCode: rob4bCls,
          sessionId: `${rob4bCls}_SESS_3`,
          sessionNumber: 3,
          topic: rob4bSess3.topic,
          keyKnowledge: rob4bSess3.keyKnowledge,
        },
        [
          {
            studentId: "LEGO_AI_1",
            fullName: "Bé Gia Khánh",
            isActive: true,
            attendanceStatus: "PRESENT",
            quickTags: ["🔧 Lắp ráp đúng mẫu"],
            quickTagsConfirmedToday: true,
            teacherNote: "Con lắp ráp chắc chắn.",
          },
        ]
      );
      assert.equal(capturedPrompts.length, 1);
      assert.equal(
        capturedPrompts[0].includes(rob4bSess3.topic),
        false,
        "PENDING_VERIFICATION ROB4B syllabus topic MUST NOT enter Gemini prompt"
      );
    });

    await check("[G4-02] Progress AI Summary: mandatory version/scope tokens, re-anonymization, pre-cache 409, account switch fail-closed & TOCTOU guard", async () => {
      process.env.LMS_USERNAME = "teacher_alpha";
      process.env.TEACHING_USERNAME = "teacher_alpha";
      capturedPrompts.length = 0;
      let geminiCalls = 0;

      nextGeminiResponder = () => {
        geminiCalls++;
        return JSON.stringify({
          strengthsHighlight: "Con có nền tảng tư duy logic tốt và chủ động hoàn thành bài thực hành.",
          progressTrendAndNotes: "Qua các buổi đầu, con giữ được thái độ học tập tích cực và đều đặn.",
          parentGuidance: "Ba mẹ đồng hành nhắc con ôn lại khái niệm hàm trước buổi học tới.",
        });
      };

      const dirtyCustomExcerpt =
        "Phạm Bảo Châu học cùng Lê Hoàng Minh, SĐT phụ huynh 0912345678, email parent@example.com, đã hoàn thành bài tốt.";

      // 0) Fetch fresh GET profile for teacher_alpha -> verify top-level classId & canAnalyzeAi
      const getAlphaRes1 = await progressGET(
        makeLocalRequest(
          `http://127.0.0.1:3000/api/student-progress?classId=${memCls}&studentId=MEM_S1&upToSession=6`
        )
      );
      assert.equal(getAlphaRes1.status, 200);
      const getAlphaJson1 = await getAlphaRes1.json();
      assert.equal(getAlphaJson1.classId, memCls, "GET /api/student-progress must return top-level classId");
      assert.equal(getAlphaJson1.canAnalyzeAi, true);
      const alphaFp1 = getAlphaJson1.historyFingerprint;
      const alphaScopeKey1 = getAlphaJson1.scope.teacherScopeKey;

      // 1) Missing or malformed expectedHistoryFingerprint / expectedTeacherScopeKey -> HTTP 400 (0 Gemini calls)
      const missingFpRes = await progressAiPOST(
        makeLocalRequest("http://127.0.0.1:3000/api/student-progress/ai-summary", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            classId: memCls,
            studentId: "MEM_S1",
            upToSession: 6,
            expectedTeacherScopeKey: alphaScopeKey1,
          }),
        })
      );
      assert.equal(missingFpRes.status, 400, "Missing expectedHistoryFingerprint must return 400");
      assert.equal(geminiCalls, 0);

      const missingScopeRes = await progressAiPOST(
        makeLocalRequest("http://127.0.0.1:3000/api/student-progress/ai-summary", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            classId: memCls,
            studentId: "MEM_S1",
            upToSession: 6,
            expectedHistoryFingerprint: alphaFp1,
          }),
        })
      );
      assert.equal(missingScopeRes.status, 400, "Missing expectedTeacherScopeKey must return 400");
      assert.equal(geminiCalls, 0);

      // Wrong tokens -> HTTP 409 STALE_PROGRESS_DATA (0 Gemini calls)
      const wrongFpRes = await progressAiPOST(
        makeLocalRequest("http://127.0.0.1:3000/api/student-progress/ai-summary", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            classId: memCls,
            studentId: "MEM_S1",
            upToSession: 6,
            expectedHistoryFingerprint: "stale_fp_mismatch",
            expectedTeacherScopeKey: alphaScopeKey1,
          }),
        })
      );
      assert.equal(wrongFpRes.status, 409, "Wrong expectedHistoryFingerprint must return 409");
      assert.equal((await wrongFpRes.json()).code, "STALE_PROGRESS_DATA");
      assert.equal(geminiCalls, 0);

      const wrongScopeRes = await progressAiPOST(
        makeLocalRequest("http://127.0.0.1:3000/api/student-progress/ai-summary", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            classId: memCls,
            studentId: "MEM_S1",
            upToSession: 6,
            expectedHistoryFingerprint: alphaFp1,
            expectedTeacherScopeKey: "scope_wrong_key",
          }),
        })
      );
      assert.equal(wrongScopeRes.status, 409, "Wrong expectedTeacherScopeKey must return 409");
      assert.equal((await wrongScopeRes.json()).code, "STALE_PROGRESS_DATA");
      assert.equal(geminiCalls, 0);

      // 2) Valid first POST with exact fingerprint + scope + customExcerpt -> 200 & PII scrubbed
      const aiRes1 = await progressAiPOST(
        makeLocalRequest("http://127.0.0.1:3000/api/student-progress/ai-summary", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            classId: memCls,
            studentId: "MEM_S1",
            upToSession: 6,
            customExcerpt: dirtyCustomExcerpt,
            expectedHistoryFingerprint: alphaFp1,
            expectedTeacherScopeKey: alphaScopeKey1,
          }),
        })
      );
      assert.equal(aiRes1.status, 200);
      const aiJson1 = await aiRes1.json();
      assert.equal(aiJson1.success, true);
      assert.equal(aiJson1.cached, false);
      assert.equal(geminiCalls, 1);

      // Verify server re-anonymized customExcerpt BEFORE Gemini call (0 PII!)
      for (const pii of ["Phạm Bảo Châu", "Lê Hoàng Minh", "0912345678", "parent@example.com"]) {
        assert.equal(capturedPrompts[0].includes(pii), false, `Prompt leaked PII: ${pii}`);
        assert.equal(aiJson1.anonymizedExcerpt.includes(pii), false, `anonymizedExcerpt leaked PII: ${pii}`);
      }

      // 3) Second identical call returns cached instantly (0 Gemini calls)
      const aiRes2 = await progressAiPOST(
        makeLocalRequest("http://127.0.0.1:3000/api/student-progress/ai-summary", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            classId: memCls,
            studentId: "MEM_S1",
            upToSession: 6,
            customExcerpt: dirtyCustomExcerpt,
            expectedHistoryFingerprint: alphaFp1,
            expectedTeacherScopeKey: alphaScopeKey1,
          }),
        })
      );
      assert.equal(aiRes2.status, 200);
      const aiJson2 = await aiRes2.json();
      assert.equal(aiJson2.cached, true);
      assert.equal(geminiCalls, 1, "Cache hit MUST NOT call Gemini again");

      // 4) Pre-cache stale guard: mutate DB BEFORE POST -> GET hides stale cache, POST rejects 409 (normal & forceRefresh)
      upsertLog({
        classId: memCls,
        sessionNumber: 6,
        studentId: "MEM_S1",
        attendanceStatus: "PRESENT",
        stars: 2,
      });
      const getAlphaAfterMutRes = await progressGET(
        makeLocalRequest(
          `http://127.0.0.1:3000/api/student-progress?classId=${memCls}&studentId=MEM_S1&upToSession=6`
        )
      );
      assert.equal(getAlphaAfterMutRes.status, 200);
      const getAlphaAfterMutJson = await getAlphaAfterMutRes.json();
      assert.equal(
        getAlphaAfterMutJson.cachedAiSummary,
        null,
        "GET /api/student-progress MUST return cachedAiSummary: null once historyFingerprint changes"
      );
      assert.equal(getAlphaAfterMutJson.cachedAiSummaryStale, true);

      for (const forceFlag of [false, true]) {
        const preCacheStaleRes = await progressAiPOST(
          makeLocalRequest("http://127.0.0.1:3000/api/student-progress/ai-summary", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              classId: memCls,
              studentId: "MEM_S1",
              upToSession: 6,
              customExcerpt: dirtyCustomExcerpt,
              forceRefresh: forceFlag,
              expectedHistoryFingerprint: alphaFp1,
              expectedTeacherScopeKey: alphaScopeKey1,
            }),
          })
        );
        assert.equal(
          preCacheStaleRes.status,
          409,
          `Stale fingerprint (forceRefresh=${forceFlag}) must return 409 BEFORE cache/Gemini`
        );
        assert.equal((await preCacheStaleRes.json()).code, "STALE_PROGRESS_DATA");
        assert.equal(geminiCalls, 1, "Pre-cache 409 MUST make 0 Gemini calls");
      }

      // 5) Account switch: teacher_beta MUST NOT see teacher_alpha's cached summary AND fails closed until LMS-verified!
      process.env.LMS_USERNAME = "teacher_beta";
      process.env.TEACHING_USERNAME = "teacher_beta";
      const getBetaUnverifiedRes = await progressGET(
        makeLocalRequest(
          `http://127.0.0.1:3000/api/student-progress?classId=${memCls}&studentId=MEM_S1&upToSession=6`
        )
      );
      assert.equal(getBetaUnverifiedRes.status, 200);
      const getBetaUnverifiedJson = await getBetaUnverifiedRes.json();
      assert.equal(getBetaUnverifiedJson.cachedAiSummary, null, "teacher_beta MUST NOT see teacher_alpha's cached AI summary");
      assert.deepEqual(
        getBetaUnverifiedJson.scope.allowedSessionNumbers,
        [],
        "Unverified account switch MUST fail-closed to allowedSessionNumbers=[]"
      );
      assert.equal(getBetaUnverifiedJson.canAnalyzeAi, false);

      // Even with matching empty tokens + old customExcerpt + forceRefresh -> HTTP 400 (0 Gemini calls)
      const unverifiedBetaPostRes = await progressAiPOST(
        makeLocalRequest("http://127.0.0.1:3000/api/student-progress/ai-summary", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            classId: memCls,
            studentId: "MEM_S1",
            upToSession: 6,
            customExcerpt: dirtyCustomExcerpt,
            forceRefresh: true,
            expectedHistoryFingerprint: getBetaUnverifiedJson.historyFingerprint,
            expectedTeacherScopeKey: getBetaUnverifiedJson.scope.teacherScopeKey,
          }),
        })
      );
      assert.equal(unverifiedBetaPostRes.status, 400, "Unverified empty scope MUST return 400");
      assert.equal(geminiCalls, 1, "Empty scope 400 MUST make 0 Gemini calls");

      // 6) Once teacher_beta is LMS-verified for memCls, verify mid-flight TOCTOU 409 guard!
      subClassMod.recordLmsVerifiedClassesForActiveAccount([memCls], { mode: "merge" });
      const getBetaRes = await progressGET(
        makeLocalRequest(
          `http://127.0.0.1:3000/api/student-progress?classId=${memCls}&studentId=MEM_S1&upToSession=6`
        )
      );
      assert.equal(getBetaRes.status, 200);
      const getBetaJson = await getBetaRes.json();
      assert.equal(getBetaJson.cachedAiSummary, null);
      assert.equal(getBetaJson.canAnalyzeAi, true);

      const betaScopeKey = getBetaJson.scope.teacherScopeKey;
      const betaFp = getBetaJson.historyFingerprint;
      assert.equal(studentProgressSummaryRepo.findOne(betaScopeKey, memCls, "MEM_S1", 6), undefined);
      nextGeminiResponder = () => {
        // Mutate underlying DB data mid-flight while Gemini is running!
        upsertLog({
          classId: memCls,
          sessionNumber: 6,
          studentId: "MEM_S1",
          attendanceStatus: "PRESENT",
          stars: 5,
        });
        return JSON.stringify({
          strengthsHighlight: "Con có tiến bộ tốt.",
          progressTrendAndNotes: "Nhịp học ổn định.",
          parentGuidance: "Ba mẹ tiếp tục khích lệ con.",
        });
      };

      const staleRes = await progressAiPOST(
        makeLocalRequest("http://127.0.0.1:3000/api/student-progress/ai-summary", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            classId: memCls,
            studentId: "MEM_S1",
            upToSession: 6,
            expectedHistoryFingerprint: betaFp,
            expectedTeacherScopeKey: betaScopeKey,
          }),
        })
      );
      assert.equal(staleRes.status, 409, "Mid-flight DB mutation MUST return HTTP 409");
      const staleJson = await staleRes.json();
      assert.equal(staleJson.code, "STALE_PROGRESS_DATA");
      assert.equal(
        studentProgressSummaryRepo.findOne(betaScopeKey, memCls, "MEM_S1", 6),
        undefined,
        "Stale AI result MUST NOT be persisted to SQLite cache"
      );

      // Clean up temporary teacher_beta verified-classes test file and restore teacher_alpha
      const verifiedFile = path.join(tmpConfigDir, "teacher_verified_classes.json");
      if (fs.existsSync(verifiedFile)) fs.unlinkSync(verifiedFile);
      process.env.LMS_USERNAME = "teacher_alpha";
      process.env.TEACHING_USERNAME = "teacher_alpha";
    });

    await check("[G4-03] All 5 INSUFFICIENT_INFO cases (a: inherited, b: default, c: empty, d: CP score-only, e: confirmed)", async () => {
      let geminiCalled = 0;
      nextGeminiResponder = () => {
        geminiCalled++;
        return JSON.stringify({
          feedbacks: [
            {
              anonymousId: "STUDENT_01",
              strengths: "Con tiếp thu kiến thức tốt và chủ động hoàn thành các bài tập trên lớp.",
              improvements: "Con có thể thử viết thêm các chức năng mở rộng cho bài thực hành.",
              actionPlan: "Ba mẹ khích lệ con ôn tập đều đặn tại nhà.",
              formattedFullComment:
                "- **Điểm mạnh của học viên:** Con tiếp thu kiến thức tốt và chủ động hoàn thành các bài tập trên lớp.\n\n" +
                "- **Điểm cần cải thiện:** Con có thể thử viết thêm các chức năng mở rộng cho bài thực hành.\n\n" +
                "- **Lời khuyên:** Ba mẹ khích lệ con ôn tập đều đặn tại nhà.",
            },
          ],
        });
      };

      const regSession = {
        classId: memCls,
        classCode: memCls,
        sessionId: `${memCls}_SESS_6`,
        sessionNumber: 6,
        topic: "Hàm Python",
        usePriorMemory: true,
      };

      // (a) Unconfirmed auto-inherited tags -> INSUFFICIENT_INFO
      geminiCalled = 0;
      const resA = await commentGenMod.CommentGenerator.generateBatchComments(regSession, [
        {
          studentId: "MEM_S1",
          fullName: "Phạm Bảo Châu",
          isActive: true,
          attendanceStatus: "PRESENT",
          quickTags: ["✅ Tiếp thu tốt"],
          inheritedFromSession: 5,
          teacherNote: "",
        },
      ]);
      assert.equal(resA[0].status, "INSUFFICIENT_INFO", "Case (a) unconfirmed inherited tags must stay INSUFFICIENT_INFO");
      assert.equal(geminiCalled, 0);

      // (b) Unconfirmed batch-default tags -> INSUFFICIENT_INFO
      geminiCalled = 0;
      const resB = await commentGenMod.CommentGenerator.generateBatchComments(regSession, [
        {
          studentId: "MEM_S1",
          fullName: "Phạm Bảo Châu",
          isActive: true,
          attendanceStatus: "PRESENT",
          quickTags: ["✅ Tiếp thu tốt"],
          isAutoDefaultTag: true,
          teacherNote: "",
        },
      ]);
      assert.equal(resB[0].status, "INSUFFICIENT_INFO", "Case (b) unconfirmed batch-default tags must stay INSUFFICIENT_INFO");
      assert.equal(geminiCalled, 0);

      // (c) Empty regular session (even with rich verified prior memory) -> INSUFFICIENT_INFO
      geminiCalled = 0;
      const resC = await commentGenMod.CommentGenerator.generateBatchComments(regSession, [
        {
          studentId: "MEM_S1",
          fullName: "Phạm Bảo Châu",
          isActive: true,
          attendanceStatus: "PRESENT",
          quickTags: [],
          teacherNote: "",
        },
      ]);
      assert.equal(resC[0].status, "INSUFFICIENT_INFO", "Case (c) empty regular session must stay INSUFFICIENT_INFO");
      assert.equal(geminiCalled, 0);

      // (d) Checkpoint score-only (0 tags, empty note, has theory/practice scores -> hasCpEvidence preserved!)
      geminiCalled = 0;
      const cpSession = {
        classId: memCls,
        classCode: memCls,
        sessionId: `${memCls}_SESS_5`,
        sessionNumber: 5,
        topic: "Checkpoint 1 Python",
        isCheckpointSession: true,
        usePriorMemory: true,
      };
      // Use MEM_S2 (not VERIFIED on S5)
      const resD = await commentGenMod.CommentGenerator.generateBatchComments(cpSession, [
        {
          studentId: "MEM_S2",
          fullName: "Lê Hoàng Minh",
          isActive: true,
          attendanceStatus: "PRESENT",
          quickTags: [],
          teacherNote: "",
          checkpointData: {
            cpStage: 1,
            isRobotics: false,
            theoryScore: 4.5,
            practiceScore: 4.0,
            competencyScores: {
              knowledgeSelfStudy: 4,
              knowledgeInClass: 4,
              skillCommunication: 4,
              skillComputerUse: 4,
              skillProblemSolving: 4,
              skillCreativity: 4,
              skillComputational: 4,
              attitudeHomework: 4,
              attitudeInClass: 4,
            },
            competencyAverage: 4.0,
          },
        },
      ]);
      assert.equal(
        resD[0].status,
        "DRAFT",
        `Case (d) Checkpoint score-only must preserve hasCpEvidence and generate DRAFT (got: ${JSON.stringify(resD[0])})`
      );
      assert.equal(geminiCalled, 1);

      // (e) Teacher-confirmed tags with usePriorMemory=true -> generates DRAFT + injects priorMemoryContext!
      capturedPrompts.length = 0;
      geminiCalled = 0;
      const resE = await commentGenMod.CommentGenerator.generateBatchComments(regSession, [
        {
          studentId: "MEM_S1",
          fullName: "Phạm Bảo Châu",
          isActive: true,
          attendanceStatus: "PRESENT",
          quickTags: ["✅ Tiếp thu tốt"],
          quickTagsConfirmedToday: true,
          teacherNote: "",
        },
      ]);
      assert.equal(resE[0].status, "DRAFT", "Case (e) confirmed tags must generate DRAFT");
      assert.equal(geminiCalled, 1);
      assert.ok(capturedPrompts[0].includes("priorMemoryContext"), "Confirmed tags + usePriorMemory must inject priorMemoryContext");
    });

    await check("[G4-04] Adversarial continuity guard across ALL 3 AI flows (batch, single regenerate, quick_fix): blocks old 2 faults & false overclaim BEFORE SQLite write", async () => {
      const s6Id = `${memCls}_SESS_6`;
      const baselineSafeDraft =
        "- **Điểm mạnh của học viên:** Con hoàn thành bài tập Python tốt.\n\n" +
        "- **Điểm cần cải thiện:** Cần tối ưu thêm cách đặt tên biến.\n\n" +
        "- **Lời khuyên:** Ba mẹ đồng hành cùng con luyện thêm bài tập.";

      const seedBaselineS6 = () => {
        sessionFeedbackRepo.upsert({
          classId: memCls,
          sessionId: s6Id,
          studentId: "MEM_S1",
          attendanceStatus: "PRESENT",
          quickTagsJson: JSON.stringify(["✅ Tiếp thu tốt"]),
          teacherNote: "Con hoàn thành bài tập Python đúng yêu cầu.",
          finalText: baselineSafeDraft,
          status: "DRAFT",
        });
      };

      const badBleedOutput = {
        anonymousId: "STUDENT_01",
        strengths: "Con hoàn thành bài tập Python đúng yêu cầu trong buổi hôm nay.",
        improvements:
          "Trong giờ học hôm nay con còn **mất tập trung 2 lần** khiến tiến độ làm bài bị chậm lại.",
        actionPlan: "Ba mẹ nhắc con tập trung hơn ở buổi học tới.",
        formattedFullComment:
          "- **Điểm mạnh của học viên:** Con hoàn thành bài tập Python đúng yêu cầu trong buổi hôm nay.\n\n" +
          "- **Điểm cần cải thiện:** Trong giờ học hôm nay con còn **mất tập trung 2 lần** khiến tiến độ làm bài bị chậm lại.\n\n" +
          "- **Lời khuyên:** Ba mẹ nhắc con tập trung hơn ở buổi học tới.",
      };
      const badOverclaimOutput = {
        anonymousId: "STUDENT_01",
        strengths:
          "Con hoàn thành bài tập Python đúng yêu cầu và đã khắc phục hoàn toàn tình trạng mất tập trung.",
        improvements: "Con có thể thử viết thêm các chức năng nâng cao cho chương trình.",
        actionPlan: "Ba mẹ tiếp tục khích lệ con phát huy tinh thần học tập.",
        formattedFullComment:
          "- **Điểm mạnh của học viên:** Con hoàn thành bài tập Python đúng yêu cầu và đã khắc phục hoàn toàn tình trạng mất tập trung.\n\n" +
          "- **Điểm cần cải thiện:** Con có thể thử viết thêm các chức năng nâng cao cho chương trình.\n\n" +
          "- **Lời khuyên:** Ba mẹ tiếp tục khích lệ con phát huy tinh thần học tập.",
      };

      // --- Flow 1: Batch generateBatchComments ---
      for (const [label, badObj] of [
        ["old fault bleed (2 lần)", badBleedOutput],
        ["overclaim (khắc phục hoàn toàn)", badOverclaimOutput],
      ] as const) {
        seedBaselineS6();
        nextGeminiResponder = () => JSON.stringify({ feedbacks: [badObj] });
        const batchRes = await commentGenMod.CommentGenerator.generateBatchComments(
          {
            classId: memCls,
            classCode: memCls,
            sessionId: s6Id,
            sessionNumber: 6,
            topic: "Hàm Python",
            usePriorMemory: true,
          },
          [
            {
              studentId: "MEM_S1",
              fullName: "Phạm Bảo Châu",
              isActive: true,
              attendanceStatus: "PRESENT",
              quickTags: ["✅ Tiếp thu tốt"],
              quickTagsConfirmedToday: true,
              teacherNote: "Con hoàn thành bài tập Python đúng yêu cầu.",
            },
          ]
        );
        assert.equal(batchRes[0].status, "FAILED", `Batch must block ${label}`);
        assert.equal(batchRes[0].memoryGuardRejected, true, `Batch must flag memoryGuardRejected for ${label}`);
        const dbAfter = sessionFeedbackRepo.findOne(memCls, s6Id, "MEM_S1");
        assert.equal(
          dbAfter?.finalText,
          baselineSafeDraft,
          `Batch rejected output (${label}) MUST NOT overwrite SQLite!`
        );
      }

      // --- Flow 2: Single-student regenerate via POST /api/session-comments/generate-ai ---
      for (const [label, badObj] of [
        ["old fault bleed (2 lần)", badBleedOutput],
        ["overclaim (khắc phục hoàn toàn)", badOverclaimOutput],
      ] as const) {
        seedBaselineS6();
        nextGeminiResponder = () => JSON.stringify({ feedbacks: [badObj] });
        const singleRes = await generateAiPOST(
          makeLocalRequest("http://127.0.0.1:3000/api/session-comments/generate-ai", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              usePriorMemory: true,
              session: {
                classId: memCls,
                classCode: memCls,
                sessionId: s6Id,
                sessionNumber: 6,
                topic: "Hàm Python",
                usePriorMemory: true,
              },
              students: [
                {
                  studentId: "MEM_S1",
                  fullName: "Phạm Bảo Châu",
                  isActive: true,
                  attendanceStatus: "PRESENT",
                  quickTags: ["✅ Tiếp thu tốt"],
                  quickTagsConfirmedToday: true,
                  teacherNote: "Con hoàn thành bài tập Python đúng yêu cầu.",
                },
              ],
            }),
          })
        );
        assert.equal(singleRes.status, 200);
        const singleJson = await singleRes.json();
        assert.equal(singleJson.data[0].status, "FAILED", `Single regenerate must block ${label}`);
        assert.equal(singleJson.data[0].memoryGuardRejected, true);
        assert.equal(
          sessionFeedbackRepo.findOne(memCls, s6Id, "MEM_S1")?.finalText,
          baselineSafeDraft,
          `Single regenerate rejected output (${label}) MUST NOT touch SQLite`
        );
      }

      // --- Flow 3: Quick-Fix via POST /api/session-comments/generate-ai (mode: "quick_fix") ---
      const draftWithMissingBullet =
        "- **Điểm mạnh của học viên:** Con hoàn thành bài tập Python đúng yêu cầu.\n\n- **Điểm cần cải thiện:** Cần ôn thêm hàm.";
      sessionFeedbackRepo.upsert({
        classId: memCls,
        sessionId: s6Id,
        studentId: "MEM_S1",
        attendanceStatus: "PRESENT",
        quickTagsJson: JSON.stringify(["✅ Tiếp thu tốt"]),
        teacherNote: "Con hoàn thành bài tập Python đúng yêu cầu.",
        finalText: draftWithMissingBullet,
        status: "DRAFT",
      });
      const dbBeforeQf = sessionFeedbackRepo.findOne(memCls, s6Id, "MEM_S1")!;
      const rowVerBeforeQf = (() => {
        try {
          return JSON.parse(dbBeforeQf.versionMetaJson || "{}").rowVer ?? 0;
        } catch {
          return 0;
        }
      })();

      for (const [label, badObj] of [
        ["old fault bleed (2 lần)", badBleedOutput],
        ["overclaim (khắc phục hoàn toàn)", badOverclaimOutput],
      ] as const) {
        nextGeminiResponder = () =>
          JSON.stringify({
            strengths: badObj.strengths,
            improvements: badObj.improvements,
            actionPlan: badObj.actionPlan,
            formattedFullComment: badObj.formattedFullComment,
          });
        const qfRes = await generateAiPOST(
          makeLocalRequest("http://127.0.0.1:3000/api/session-comments/generate-ai", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              mode: "quick_fix",
              usePriorMemory: true,
              session: {
                classId: memCls,
                classCode: memCls,
                sessionId: s6Id,
                sessionNumber: 6,
                topic: "Hàm Python",
                usePriorMemory: true,
              },
              student: {
                studentId: "MEM_S1",
                fullName: "Phạm Bảo Châu",
                isActive: true,
                attendanceStatus: "PRESENT",
                quickTags: ["✅ Tiếp thu tốt"],
                teacherNote: "Con hoàn thành bài tập Python đúng yêu cầu.",
                currentCommentText: draftWithMissingBullet,
                expectedRowVer: rowVerBeforeQf,
                status: "DRAFT",
              },
            }),
          })
        );
        assert.equal(qfRes.status, 422, `quick_fix must reject ${label} with HTTP 422`);
        const qfJson = await qfRes.json();
        assert.equal(qfJson.rejected, true);
        assert.equal(
          sessionFeedbackRepo.findOne(memCls, s6Id, "MEM_S1")?.finalText,
          draftWithMissingBullet
        );
      }
    });

    // =========================================================================
    // [UI] REAL TRANSPILED JSX VERIFICATION FOR `/session-comments` NEW WIRING
    // =========================================================================
    console.log("\n--- [UI] Real JSX Wiring Verification for src/app/session-comments/page.tsx ---");

    await check("[UI-01] session-comments/page.tsx Zalo rich preview, copy menu, opening_b1, manual-edit confirm, prior-memory default OFF, progress drawer & LEGO picker", async () => {
      const pagePath = path.resolve(repoRoot, "src/app/session-comments/page.tsx");
      const pageSource = fs.readFileSync(pagePath, "utf8").replaceAll("\r\n", "\n");
      const marker = '\n  return (\n    <div className="space-y-6">';
      assert.ok(pageSource.includes(marker));

      const instrumented = pageSource.replace(
        marker,
        `\n  (globalThis as any).__scApi = {
    classCode, setClassCode, classId, setClassId,
    selectedSessionId, setSelectedSessionId,
    usePriorMemoryForAi, setUsePriorMemoryForAi,
    zaloBroadcastText, setZaloBroadcastText,
    isZaloManuallyEdited, setIsZaloManuallyEdited,
    showZaloColorPreview, pendingZaloTemplateChange,
    progressDrawerTarget, qrModalTarget,
    loadClassData,
  };\n${marker}`
      );
      const transpiled: string = esbuild.transformSync(instrumented, {
        loader: "tsx",
        jsx: "transform",
        format: "cjs",
        target: "es2022",
        sourcefile: "page.tsx",
      }).code;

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
            (val: any) => {
              const next = typeof val === "function" ? val(slots[i]) : val;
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
          if (!effects[i] || !deps || deps.some((v: any, j: number) => !Object.is(v, effects[i][j]))) {
            effects[i] = deps;
            pendingEffects.push(fn);
          }
        },
      };

      const lucideProxy = new Proxy(
        {},
        { get: (_t, prop: string) => (props: any) => createVElement("svg", { ...props, "data-icon": String(prop) }) }
      );
      const moduleRegistry: Record<string, any> = {
        react: { __esModule: true, default: ReactStub, ...ReactStub },
        "next/link": { __esModule: true, default: (p: any) => createVElement("a", p, ...(p?.children || [])) },
        "lucide-react": lucideProxy,
        "@/components/class-picker": { ClassPicker: (p: any) => createVElement("div", { "data-testid": "class-picker-stub", ...p }) },
        "@/components/syllabus-qr-modal": {
          SyllabusQrModal: (p: any) => (p?.open ? createVElement("div", { "data-testid": "syllabus-qr-modal-open", ...p }) : null),
        },
        "@/components/student-progress-drawer": {
          StudentProgressDrawer: (p: any) => (p?.open ? createVElement("div", { "data-testid": "student-progress-drawer-open", ...p }) : null),
        },
        "@/lib/lms/lms-class-url": lmsClassUrlMod,
        "@/lib/zalo/zalo-summary": zaloSumMod,
        "@/lib/zalo/zalo-rich-text": zaloRichMod,
        "@/lib/curriculum/course-progression": courseProgMod,
        "@/lib/comments/comment-qc-guard": qcGuardMod,
        "@/lib/quick-tags": quickTagMod,
        "@/lib/checkpoint/checkpoint-competency": cpCompMod,
        "@/lib/report-card/homework-completion-helpers": hwCompMod,
      };

      const verifiedJsbSyllabus = [
        {
          courseCode: "JSB",
          courseName: "Web Developer - Basic",
          studentBookUrl: "https://example.com/jsb-book",
          contentStatus: "VERIFIED",
          sessions: [
            {
              sessionNumber: 1,
              topic: "HTML Cơ bản",
              keyKnowledge: ["Thẻ HTML"],
              homeworkBrief: "Làm BTVN trên Denise",
              slideUrl: "https://example.com/jsb-s1-slide",
              reviewDocUrl: "https://example.com/jsb-s1-review",
              buildGuides: [{ title: "Mô hình mẫu", url: "https://example.com/build-1" }],
              parentDiscussionQuestions: ["Con đã tạo trang web gì hôm nay?"],
              studentBookPages: "Trang 2–8",
              contentStatus: "VERIFIED",
            },
          ],
        },
        ...jsonConfigMod.getCoursesSyllabus().filter((c) => c.courseCode.startsWith("ROB4")),
      ];

      let copiedText = "";
      const modObj: any = { exports: {} };
      const sandbox: any = {
        exports: modObj.exports,
        module: modObj,
        require: (id: string) => {
          if (id in moduleRegistry) return moduleRegistry[id];
          throw new Error(`Unexpected require: ${id}`);
        },
        React: ReactStub,
        window: { localStorage: createMockStorage(), location: { search: "" } },
        document: {},
        navigator: {
          clipboard: {
            writeText: async (t: string) => {
              copiedText = t;
            },
          },
        },
        fetch: async (url: string) => {
          if (String(url).includes("/api/session-comments/list")) {
            return Response.json({
              success: true,
              data: {
                resolvedClassId: "VT-JSB15",
                sessions: [
                  { sessionId: "VT-JSB15_SESS_1", sessionNumber: 1, topic: "HTML Cơ bản", date: "10/03/2026" },
                ],
                students: [{ studentId: "UI_S1", classId: "VT-JSB15", fullName: "Nguyễn Minh An", isActive: 1 }],
                feedbacks: [],
                quickTags: [],
                syllabusList: verifiedJsbSyllabus,
                classSyllabusOverrides: {},
                syllabusPendingVerification: false,
                matchedCourseResolution: { status: "MATCHED", isLego: false, courseCode: "JSB", candidateCourseCodes: [] },
                runningClasses: [{ classCode: "VT-JSB15", status: "Running" }],
              },
            });
          }
          return Response.json({ success: true, data: {} });
        },
        console, Date, Math, Map, Set, JSON, RegExp, Error, Array, Object, Number, String, Boolean, Promise, URL, URLSearchParams, encodeURIComponent, decodeURIComponent, setTimeout, clearTimeout,
      };

      vm.createContext(sandbox);
      vm.runInContext(transpiled, sandbox);
      const Component = modObj.exports.default;
      const flush = async (rounds = 14) => {
        for (let r = 0; r < rounds; r++) {
          await new Promise((res) => setImmediate(res));
          if (dirty) {
            dirty = false;
            cursor = 0;
            lastTree = Component();
            const jobs = pendingEffects;
            pendingEffects = [];
            for (const fn of jobs) fn();
          }
        }
        return lastTree;
      };

      await flush();
      const api = () => sandbox.__scApi;

      // 1) usePriorMemory defaults strictly to FALSE
      assert.equal(api().usePriorMemoryForAi, false, "usePriorMemoryForAi MUST default OFF (false)");
      const memToggle = findByTestId(lastTree, "toggle-prior-memory-btn");
      assert.ok(memToggle, "Missing toggle-prior-memory-btn");
      assert.equal(memToggle.props["aria-pressed"], false);

      // 2) Student progress icon button opens StudentProgressDrawer with upToSessionNumber=1
      const progBtn = findByTestId(lastTree, "open-student-progress-UI_S1");
      assert.ok(progBtn, "Missing open-student-progress-UI_S1");
      progBtn.props.onClick();
      await flush();
      const drawerNode = findByTestId(lastTree, "student-progress-drawer-open");
      assert.ok(drawerNode, "StudentProgressDrawer must open on 📊 click");
      assert.equal(drawerNode.props.upToSessionNumber, 1);

      // 3) Verified session resources inside collapsible bar open SyllabusQrModal
      const qrBtn = findByTestId(lastTree, "session-resource-qr-build-btn");
      assert.ok(qrBtn, "Missing session-resource-qr-build-btn");
      qrBtn.props.onClick();
      await flush();
      const qrModal = findByTestId(lastTree, "syllabus-qr-modal-open");
      assert.ok(qrModal && qrModal.props.url === "https://example.com/build-1");

      // 4) Zalo template pills: opening_b1 (S1), parent Qs, StudentBook opt-in + color preview toggle (default OFF)
      assert.equal(findByTestId(lastTree, "zalo-rich-color-preview"), undefined, "Color preview must be OFF by default");
      const previewToggle = findByTestId(lastTree, "toggle-zalo-color-preview-btn");
      assert.ok(previewToggle);
      previewToggle.props.onClick();
      await flush();
      const colorPreview = findByTestId(lastTree, "zalo-rich-color-preview");
      assert.ok(colorPreview, "Color preview must render when toggled ON");
      assert.ok(String(colorPreview.props.dangerouslySetInnerHTML?.__html || "").includes("rgb(194, 65, 12)"));

      // 5) Manual-edit protection: toggling opening_b1 while manually edited shows confirmation bar and preserves manual text!
      api().setIsZaloManuallyEdited(true);
      api().setZaloBroadcastText("Bản sửa tay quý giá của giáo viên");
      await flush();
      const openingBtn = findByTestId(lastTree, "toggle-zalo-opening-b1-btn");
      assert.ok(openingBtn, "Session 1 must show opening_b1 pill");
      openingBtn.props.onClick();
      await flush();
      assert.ok(findByTestId(lastTree, "zalo-manual-edit-confirm-bar"), "Must show confirmation bar instead of wiping manual edit");
      assert.equal(api().zaloBroadcastText, "Bản sửa tay quý giá của giáo viên");

      // Confirming applies opening_b1 template cleanly
      findByTestId(lastTree, "zalo-manual-edit-confirm-yes")!.props.onClick();
      await flush();
      assert.ok(api().zaloBroadcastText.includes("CHÀO MỪNG KHAI GIẢNG KHÓA HỌC"));

      // 6) Copy menu toggle opens rich + homework-only options
      findByTestId(lastTree, "copy-zalo-menu-toggle")!.props.onClick();
      await flush();
      assert.ok(findByTestId(lastTree, "copy-zalo-rich-btn"));
      assert.ok(findByTestId(lastTree, "copy-zalo-homework-only-btn"));
      await findByTestId(lastTree, "copy-zalo-btn")!.props.onClick();
      assert.ok(copiedText.includes("CHÀO MỪNG KHAI GIẢNG"));

      // 7) Ambiguous LEGO class (VT-KIRO01) renders inline lego-syllabus-override-picker
      api().setClassCode("VT-KIRO01");
      api().setClassId("VT-KIRO01");
      await flush();
      assert.ok(
        findByTestId(lastTree, "lego-syllabus-override-picker"),
        "Ambiguous LEGO class VT-KIRO01 must display inline lego-syllabus-override-picker"
      );

      // 8) PENDING_VERIFICATION LEGO class (VT-KIND-ROB4B04) renders amber pending badge
      api().setClassCode("VT-KIND-ROB4B04");
      api().setClassId("VT-KIND-ROB4B04");
      await flush();
      assert.ok(
        findByTestId(lastTree, "syllabus-pending-verification-badge"),
        "PENDING_VERIFICATION ROB4B class must display syllabus-pending-verification-badge"
      );
    });

    // =========================================================================
    // [R1] ROUND-1 ADVERSARIAL REVIEW REGRESSIONS ([P1-1]..[P2-3])
    // =========================================================================
    console.log("\n--- [R1] Round-1 Adversarial Review Regressions ([P1-1]..[P2-3]) ---");

    await check("[R1-P1-1] Default usePriorMemory=false preserves inherited & batch-default tags; opt-in true still blocks unconfirmed", async () => {
      let geminiCalled = 0;
      nextGeminiResponder = () => {
        geminiCalled++;
        return JSON.stringify({
          feedbacks: [
            {
              anonymousId: "STUDENT_01",
              strengths: "Con tiếp thu kiến thức tốt và hoàn thành đầy đủ bài thực hành trong buổi.",
              improvements: "Con có thể thử viết thêm các chức năng mở rộng cho bài tập Python.",
              actionPlan: "Ba mẹ khích lệ con ôn lại bài học trước buổi kế tiếp.",
              formattedFullComment:
                "- **Điểm mạnh của học viên:** Con tiếp thu kiến thức tốt và hoàn thành đầy đủ bài thực hành trong buổi.\n\n" +
                "- **Điểm cần cải thiện:** Con có thể thử viết thêm các chức năng mở rộng cho bài tập Python.\n\n" +
                "- **Lời khuyên:** Ba mẹ khích lệ con ôn lại bài học trước buổi kế tiếp.",
            },
          ],
        });
      };

      const defaultOffSession = {
        classId: memCls,
        classCode: memCls,
        sessionId: `${memCls}_SESS_6`,
        sessionNumber: 6,
        topic: "Hàm Python",
        usePriorMemory: false,
      };

      // Default OFF + inheritedFromSession + quickTagsConfirmedToday:false -> MUST generate DRAFT (backward compatible!)
      geminiCalled = 0;
      const resInheritedOff = await commentGenMod.CommentGenerator.generateBatchComments(
        defaultOffSession,
        [
          {
            studentId: "MEM_S2",
            fullName: "Lê Hoàng Minh",
            isActive: true,
            attendanceStatus: "PRESENT",
            quickTags: ["✅ Tiếp thu tốt"],
            inheritedFromSession: 5,
            quickTagsConfirmedToday: false,
            teacherNote: "",
          },
        ]
      );
      assert.equal(
        resInheritedOff[0].status,
        "DRAFT",
        `Default usePriorMemory=false MUST allow inherited tags (got ${resInheritedOff[0].status})`
      );
      assert.equal(geminiCalled, 1);

      // Default OFF + isAutoDefaultTag:true + quickTagsConfirmedToday:false ("Có mặt cả lớp") -> MUST generate DRAFT!
      geminiCalled = 0;
      const resAutoDefaultOff = await commentGenMod.CommentGenerator.generateBatchComments(
        defaultOffSession,
        [
          {
            studentId: "MEM_S2",
            fullName: "Lê Hoàng Minh",
            isActive: true,
            attendanceStatus: "PRESENT",
            quickTags: ["✅ Tiếp thu tốt"],
            isAutoDefaultTag: true,
            quickTagsConfirmedToday: false,
            teacherNote: "",
          },
        ]
      );
      assert.equal(
        resAutoDefaultOff[0].status,
        "DRAFT",
        `Default usePriorMemory=false MUST allow 1-click auto-default tags (got ${resAutoDefaultOff[0].status})`
      );
      assert.equal(geminiCalled, 1);

      // Opt-in ON + quickTagsConfirmedToday:false -> MUST still block as INSUFFICIENT_INFO!
      geminiCalled = 0;
      const resOptInBlocked = await commentGenMod.CommentGenerator.generateBatchComments(
        { ...defaultOffSession, usePriorMemory: true },
        [
          {
            studentId: "MEM_S2",
            fullName: "Lê Hoàng Minh",
            isActive: true,
            attendanceStatus: "PRESENT",
            quickTags: ["✅ Tiếp thu tốt"],
            isAutoDefaultTag: true,
            quickTagsConfirmedToday: false,
            teacherNote: "",
          },
        ]
      );
      assert.equal(resOptInBlocked[0].status, "INSUFFICIENT_INFO");
      assert.equal(geminiCalled, 0);
    });

    await check("[R1-P1-2A] ClassSyncer & buildAutoZaloBroadcastText block PENDING_VERIFICATION syllabus topic leaks (current & next)", () => {
      const rob4bCls = "VT-KIND-ROB4B04";
      const allSyllabus = jsonConfigMod.getCoursesSyllabus();
      const rob4bCourse = allSyllabus.find((c) => c.courseCode === "ROB4B")!;
      const rob4bS2Topic = rob4bCourse.sessions.find((s) => s.sessionNumber === 2)!.topic;
      const rob4bS3Topic = rob4bCourse.sessions.find((s) => s.sessionNumber === 3)!.topic;

      // 1) ClassSyncer.buildSessionsFromGetClassById must NEVER populate pending syllabus topic into DB session rows
      const built = syncClassMod.ClassSyncer.buildSessionsFromGetClassById(
        {
          slots: [
            { _id: "slot-1", index: 0, date: "2026-03-01T00:00:00Z" },
            { _id: "slot-2", index: 1, date: "2026-03-08T00:00:00Z" },
          ],
        },
        rob4bCls,
        rob4bCls
      );
      const s2Built = built.sessions.find((s) => s.sessionNumber === 2)!;
      assert.equal(
        String(s2Built.topic || "").includes(rob4bS2Topic),
        false,
        `ClassSyncer leaked PENDING_VERIFICATION topic into session.topic: ${s2Built.topic}`
      );
      assert.equal(s2Built.topicSource, "");

      // 2) buildAutoZaloBroadcastText must sanitize stale pending DB sess.topic & nextSess.topic & currentTopic
      const zaloOut = zaloSumMod.buildAutoZaloBroadcastText({
        classCode: rob4bCls,
        sessionNumber: 2,
        sessionDate: "08/03/2026",
        currentTopic: `BÀI 2: ${rob4bS2Topic}`,
        sessions: [
          { sessionNumber: 2, topic: rob4bS2Topic, lmsTopic: "" },
          { sessionNumber: 3, topic: rob4bS3Topic, lmsTopic: "" },
        ],
        syllabusList: allSyllabus,
        students: [
          {
            studentId: "R1_S1",
            fullName: "Bé Gia Khánh",
            attendanceStatus: "PRESENT",
            isActive: true,
          },
        ],
      });
      assert.equal(zaloOut.includes(rob4bS2Topic), false, "Zalo leaked pending current DB topic");
      assert.equal(zaloOut.includes(rob4bS3Topic), false, "Zalo leaked pending next DB topic");
      assert.equal(zaloOut.includes("Chờ xác minh"), false, "Zalo leaked pending marker");
    });

    await check("[R1-P1-2B] list/route.ts & buildClassroomSessionsList sanitize per-session pending rows across ALL 14 sessions", async () => {
      const hybridCls = "VT-HYBRID-PENDING01";
      const allSyllabus = jsonConfigMod.getCoursesSyllabus();
      const rob4bCourse = allSyllabus.find((c) => c.courseCode === "ROB4B")!;
      const rob4bS2Topic = rob4bCourse.sessions.find((s) => s.sessionNumber === 2)!.topic;
      const rob4bS3Topic = rob4bCourse.sessions.find((s) => s.sessionNumber === 3)!.topic;

      // Clone ROB4B with Session 1 VERIFIED and Session 2/3 PENDING_VERIFICATION into isolated config
      const hybridCourse = {
        ...JSON.parse(JSON.stringify(rob4bCourse)),
        courseCode: "HYBPEND",
        contentStatus: "VERIFIED",
        sessions: rob4bCourse.sessions.map((s: any) => ({
          ...s,
          contentStatus: s.sessionNumber === 1 ? "VERIFIED" : "PENDING_VERIFICATION",
        })),
      };
      jsonConfigMod.saveCoursesSyllabus([...allSyllabus, hybridCourse]);
      jsonConfigMod.saveClassSyllabusOverrides({
        ...jsonConfigMod.getClassSyllabusOverrides(),
        [hybridCls]: "HYBPEND",
      });

      try {
        studentRepo.upsert({ studentId: "HYB_S1", classId: hybridCls, fullName: "Bé An Nhiên", isActive: 1 });
        // Session 1 verified; Session 2 pending with empty topicSource; Session 3 pending with non-empty lmsTopic AND pending topic!
        classSessionRepo.upsert({
          classId: hybridCls,
          className: hybridCls,
          sessionId: `${hybridCls}_SESS_01`,
          sessionNumber: 1,
          topic: "Bài 1 Đã xác minh",
          lmsTopic: "Bài 1 Đã xác minh",
          topicSource: "LMS",
        });
        classSessionRepo.upsert({
          classId: hybridCls,
          className: hybridCls,
          sessionId: `${hybridCls}_SESS_02`,
          sessionNumber: 2,
          topic: rob4bS2Topic,
          lmsTopic: "",
          topicSource: "",
        });
        classSessionRepo.upsert({
          classId: hybridCls,
          className: hybridCls,
          sessionId: `${hybridCls}_SESS_03`,
          sessionNumber: 3,
          topic: rob4bS3Topic,
          lmsTopic: "Tên bài thật trên LMS Buổi 3",
          topicSource: "LMS",
        });

        // Query Session 1 (verified!) -> list/route.ts MUST STILL sanitize Session 2 & 3 rows in `data.sessions`!
        const listRes = await listGET(
          makeLocalRequest(
            `http://127.0.0.1:3000/api/session-comments/list?classId=${hybridCls}&sessionId=${hybridCls}_SESS_01`
          )
        );
        assert.equal(listRes.status, 200);
        const listJson = await listRes.json();
        const rows = listJson.data.sessions as any[];
        const row2 = rows.find((r) => r.sessionNumber === 2);
        const row3 = rows.find((r) => r.sessionNumber === 3);
        assert.equal(row2.topic, "", "Pending Session 2 with empty topicSource MUST be sanitized even when loading verified Session 1");
        assert.equal(
          row3.topic,
          "Tên bài thật trên LMS Buổi 3",
          "Pending Session 3 with non-empty lmsTopic MUST replace leaked pending syllabus topic with verified lmsTopic"
        );

        // buildClassroomSessionsList MUST also sanitize pending topics stored in DB
        const clsSessions = classroomHelpersMod.buildClassroomSessionsList(hybridCls);
        const clsRow2 = clsSessions.find((r) => r.sessionNumber === 2)!;
        const clsRow3 = clsSessions.find((r) => r.sessionNumber === 3)!;
        assert.equal(clsRow2.topic.includes(rob4bS2Topic), false, "buildClassroomSessionsList leaked pending S2 topic");
        assert.equal(clsRow3.topic, "Tên bài thật trên LMS Buổi 3");
      } finally {
        jsonConfigMod.saveCoursesSyllabus(allSyllabus);
        const restoredOverrides = { ...jsonConfigMod.getClassSyllabusOverrides() };
        delete restoredOverrides[hybridCls];
        jsonConfigMod.saveClassSyllabusOverrides(restoredOverrides);
      }
    });

    await check("[R1-P1-2C] student-progress-service & comment-generator strip prefixed/placeholder/candidate-LEGO pending topics", () => {
      const kiroCls = "VT-KIRO01";
      const allSyllabus = jsonConfigMod.getCoursesSyllabus();
      const rob4bCourse = allSyllabus.find((c) => c.courseCode === "ROB4B")!;
      const rob4bS2Topic = rob4bCourse.sessions.find((s) => s.sessionNumber === 2)!.topic;
      const strippedCore = rob4bS2Topic.replace(/\s*\(Chờ xác minh\)\s*$/i, "").trim();

      // 1) comment-generator sanitizer strips prefixed pending topic, stripped core, placeholder, and VT-KIRO01 candidate ROB4B topic
      const s1 = commentGenMod.sanitizeTopicAndKnowledgeAgainstPendingSyllabus({
        classId: "VT-KIND-ROB4B04",
        classCode: "VT-KIND-ROB4B04",
        sessionId: "VT-KIND-ROB4B04_SESS_2",
        sessionNumber: 2,
        rawTopic: `BÀI 2: ${strippedCore}`,
        rawKeyKnowledge: ["Nội dung đang chờ xác minh từ giáo trình"],
        syllabusList: allSyllabus,
      });
      assert.equal(s1.suppressedPendingSyllabus, true);
      assert.equal(s1.topic.includes(strippedCore), false);
      assert.equal(s1.keyKnowledge.some((k) => k.includes("chờ xác minh")), false);

      const s2 = commentGenMod.sanitizeTopicAndKnowledgeAgainstPendingSyllabus({
        classId: kiroCls,
        classCode: kiroCls,
        sessionId: `${kiroCls}_SESS_2`,
        sessionNumber: 2,
        rawTopic: rob4bS2Topic,
        rawKeyKnowledge: [rob4bCourse.sessions.find((s) => s.sessionNumber === 2)!.keyKnowledge[0]],
        syllabusList: allSyllabus,
      });
      assert.equal(s2.suppressedPendingSyllabus, true, "Ambiguous LEGO class VT-KIRO01 MUST suppress candidate ROB4B pending topic");
      assert.equal(s2.topic.includes(strippedCore), false);

      // 2) student-progress-service safeLmsOrDbTopic strips prefixed pending topic & placeholder
      studentRepo.upsert({ studentId: "KIRO_S1", classId: kiroCls, fullName: "Bé Minh Khang", isActive: 1 });
      classSessionRepo.upsert({
        classId: kiroCls,
        className: kiroCls,
        sessionId: `${kiroCls}_SESS_2`,
        sessionNumber: 2,
        topic: `BÀI 2: ${rob4bS2Topic}`,
        lmsTopic: "",
      });
      const prog = progressSvcMod.buildStudentProgressProfile({
        classId: kiroCls,
        studentId: "KIRO_S1",
        upToSessionNumber: 2,
      });
      const t2 = prog.timeline.find((t) => t.sessionNumber === 2)!;
      assert.equal(t2.topic.includes(strippedCore), false, `student-progress leaked pending topic: ${t2.topic}`);
      assert.equal(t2.topic, "Buổi 2");
    });

    await check("[R1-P1-2D] detectUnverifiedSyllabusPayloadLeak handles course===null + stripped core; LMS writers rethrow ConfigFileCorruptError", async () => {
      const allSyllabus = jsonConfigMod.getCoursesSyllabus();
      const rob4bCourse = allSyllabus.find((c) => c.courseCode === "ROB4B")!;
      const rob4bS2 = rob4bCourse.sessions.find((s) => s.sessionNumber === 2)!;
      const strippedCore = rob4bS2.topic.replace(/\s*\(Chờ xác minh\)\s*$/i, "").trim();

      // 1) course === null (unknown/ambiguous class) with explicit placeholder marker -> BLOCKED!
      const nullCoursePlaceholder = courseProgMod.detectUnverifiedSyllabusPayloadLeak({
        classCode: "VT-KIRO01",
        sessionNumber: 2,
        topic: "Khung giáo trình (Chờ xác minh)",
        syllabusList: allSyllabus,
      });
      assert.equal(nullCoursePlaceholder.blocked, true, "Placeholder text MUST be blocked even when course === null");

      // 2) Ambiguous LEGO VT-KIRO01 carrying candidate ROB4B stripped core -> BLOCKED!
      const kiroCoreLeak = courseProgMod.detectUnverifiedSyllabusPayloadLeak({
        classCode: "VT-KIRO01",
        sessionNumber: 2,
        topic: strippedCore,
        syllabusList: allSyllabus,
      });
      assert.equal(kiroCoreLeak.blocked, true, "Ambiguous LEGO class MUST block candidate ROB4B stripped frame core");

      // 3) Stripped "(Chờ xác minh)" core on VT-KIND-ROB4B04 -> BLOCKED!
      const rob4bStripped = courseProgMod.detectUnverifiedSyllabusPayloadLeak({
        classCode: "VT-KIND-ROB4B04",
        sessionNumber: 2,
        topic: `BÀI 2: ${strippedCore}`,
        syllabusList: allSyllabus,
      });
      assert.equal(rob4bStripped.blocked, true, "Stripped (Chờ xác minh) core MUST still be blocked on ROB4B");

      // 4) Corrupt class_syllabus_overrides.json MUST fail-closed (throw ConfigFileCorruptError) in BOTH uploadSessionCommentsViaApi & CommentSaver!
      const overridesFile = path.join(tmpConfigDir, "class_syllabus_overrides.json");
      const prevOverridesRaw = fs.existsSync(overridesFile) ? fs.readFileSync(overridesFile, "utf8") : null;
      fs.writeFileSync(overridesFile, "{ corrupt json !!!", "utf8");
      try {
        await assert.rejects(
          () =>
            lmsWriteMod.uploadSessionCommentsViaApi({
              classId: "VT-KIND-ROB4B04",
              classCode: "VT-KIND-ROB4B04",
              sessionId: "VT-KIND-ROB4B04_SESS_2",
              topic: "Chủ đề giáo viên tự nhập",
              preferApiWrite: true,
            }),
          (err: any) =>
            err instanceof jsonConfigMod.ConfigFileCorruptError || err?.name === "ConfigFileCorruptError",
          "uploadSessionCommentsViaApi MUST fail-closed with ConfigFileCorruptError on corrupt overrides config"
        );
        await assert.rejects(
          () =>
            saveCommentsMod.CommentSaver.saveComments({
              classId: "VT-KIND-ROB4B04",
              classCode: "VT-KIND-ROB4B04",
              sessionId: "VT-KIND-ROB4B04_SESS_2",
              topic: "Chủ đề giáo viên tự nhập",
              preferApiWrite: true,
            }),
          (err: any) =>
            err instanceof jsonConfigMod.ConfigFileCorruptError || err?.name === "ConfigFileCorruptError",
          "CommentSaver.saveComments MUST fail-closed with ConfigFileCorruptError on corrupt overrides config"
        );
      } finally {
        if (prevOverridesRaw === null) {
          try {
            fs.unlinkSync(overridesFile);
          } catch {}
        } else {
          fs.writeFileSync(overridesFile, prevOverridesRaw, "utf8");
        }
      }
    });

    await check("[R1-P1-3] extractZaloNewHomeworkOnly fail-closed on edited Part 2 headings & trailing lines after deadline", () => {
      const editedPart2Text = [
        "📝 NHIỆM VỤ KHI VỀ NHÀ:",
        "+ 10 câu hỏi trắc nghiệm.",
        "+ 2 bài thực hành (làm theo yêu cầu đề bài).",
        "⏰ Hạn nộp: Thứ 7, ngày 21/03/2026",
        "",
        "📊 TÌNH TRẠNG BTVN BUỔI TRƯỚC:",
        "- Chưa nộp: Minh Khôi, Gia An",
      ].join("\n");
      const r1 = zaloRichMod.extractZaloNewHomeworkOnly(editedPart2Text);
      assert.equal(r1.ok, false, "Edited Part 2 heading with student names MUST be flagged ambiguous");
      assert.equal(r1.ambiguous, true);
      assert.equal(r1.text, "");

      const trailingAfterDeadline = [
        "📝 NHIỆM VỤ KHI VỀ NHÀ:",
        "+ Hoàn thiện dự án cá nhân.",
        "⏰ Hạn nộp: Chủ nhật, ngày 22/03/2026",
        "Các bạn chưa làm bài cũ: Bảo Trâm, Đức Anh",
      ].join("\n");
      const r2 = zaloRichMod.extractZaloNewHomeworkOnly(trailingAfterDeadline);
      assert.equal(r2.ok, false, "Unexpected trailing line after ⏰ Hạn nộp MUST be flagged ambiguous");
      assert.equal(r2.ambiguous, true);
      assert.equal(r2.text, "");

      // Clean single-section homework with closing thank-you MUST still succeed cleanly!
      const cleanClosing = [
        "📝 NHIỆM VỤ KHI VỀ NHÀ:",
        "+ 10 câu hỏi trắc nghiệm.",
        "+ 2 bài thực hành.",
        "⏰ Hạn nộp: Thứ 7, ngày 21/03/2026",
        "Cảm ơn ba mẹ đã luôn đồng hành cùng các con!",
      ].join("\n");
      const r3 = zaloRichMod.extractZaloNewHomeworkOnly(cleanClosing);
      assert.equal(r3.ok, true);
      assert.equal(r3.ambiguous, false);
      assert.ok(r3.text.includes("⏰ Hạn nộp:"));
      assert.equal(r3.text.includes("Minh Khôi"), false);
    });

    await check("[R1-P2-1] Memory guard covers actionPlan + 'sao nhãng'/'lơ đãng' AND prior scanner ignores routine advice 'ôn BTVN 2 lần/tuần'", () => {
      // 1) Action-plan discipline bleed + "sao nhãng"/"lơ đãng" phrasing MUST be caught!
      const actionPlanBleedComment = [
        "- **Điểm mạnh của học viên:** Con hoàn thành tốt bài thực hành Python hôm nay.",
        "- **Điểm cần cải thiện:** Con có thể rèn thêm kỹ năng kiểm tra lại kết quả sau khi chạy.",
        "- **Lời khuyên:** Ba mẹ nhắc con tránh sao nhãng và hạn chế lơ đãng trong giờ học tới.",
      ].join("\n\n");
      const guardRes = qcGuardMod.validateMemoryCommentAgainstTodayEvidence({
        commentText: actionPlanBleedComment,
        todayRecordedIssues: [],
        todayQuickTags: ["✅ Tiếp thu tốt"],
        todayTeacherNote: "Con hoàn thành bài đúng yêu cầu.",
        priorIssueCategories: ["khong_chu_y"],
        priorIssueCounts: { khong_chu_y: 2 },
      });
      assert.equal(
        guardRes.valid,
        false,
        "Unbacked 'sao nhãng'/'lơ đãng' in - **Lời khuyên:** MUST be rejected by continuity guard"
      );

      // 2) Clean prior comment with routine homework advice ("ôn bài tập về nhà 2 lần/tuần") MUST NOT create phantom `chua_btvn` count 2!
      const cleanAdviceCls = "VT-PTB99";
      studentRepo.upsert({ studentId: "ADV_S1", classId: cleanAdviceCls, fullName: "Trần Minh Quân", isActive: 1 });
      classSessionRepo.upsert({ classId: cleanAdviceCls, className: cleanAdviceCls, sessionId: `${cleanAdviceCls}_SESS_1`, sessionNumber: 1, topic: "Biến Python" });
      sessionFeedbackRepo.upsert({
        classId: cleanAdviceCls,
        sessionId: `${cleanAdviceCls}_SESS_1`,
        studentId: "ADV_S1",
        attendanceStatus: "PRESENT",
        finalText:
          "- **Điểm mạnh của học viên:** Con hiểu bài nhanh và hoàn thành đầy đủ bài tập về nhà.\n\n" +
          "- **Điểm cần cải thiện:** Con cần rèn thêm tốc độ gõ phím để thao tác tự tin hơn.\n\n" +
          "- **Lời khuyên:** Ba mẹ nhắc con ôn bài tập về nhà 2 lần/tuần để ghi nhớ cú pháp.",
        status: "VERIFIED",
      });
      const priorMem = progressSvcMod.buildPriorMemoryForSessionAi({
        classId: cleanAdviceCls,
        studentId: "ADV_S1",
        currentSessionNumber: 2,
        targetFullName: "Trần Minh Quân",
      });
      assert.equal(
        priorMem.priorIssueCategories.includes("chua_btvn"),
        false,
        `Routine BTVN advice MUST NOT emit phantom chua_btvn (got: ${JSON.stringify(priorMem.priorIssueCategories)})`
      );
      assert.equal(
        priorMem.priorIssueCounts.chua_btvn,
        undefined,
        `Routine '2 lần/tuần' advice MUST NOT record chua_btvn count (got: ${JSON.stringify(priorMem.priorIssueCounts)})`
      );
    });

    await check("[R1-P2-2 & P2-3] Path Allowlist enforced on student-progress-service.ts & isolated DB snapshot in fixture-sanitizer.ts", () => {
      const progressSvcSrc = fs.readFileSync(
        path.resolve(repoRoot, "src/lib/comments/student-progress-service.ts"),
        "utf8"
      );
      assert.ok(progressSvcSrc.includes("assertPathAllowed"), "student-progress-service.ts must import & use assertPathAllowed");
      const readSyncLines = progressSvcSrc
        .split(/\r?\n/)
        .map((line, idx) => ({ line, num: idx + 1 }))
        .filter((x) => /fs\.readFileSync\s*\(/.test(x.line));
      assert.equal(
        readSyncLines.length,
        0,
        `student-progress-service.ts should delegate token reading to substitute-classes.ts (0 raw fs.readFileSync), found: ${JSON.stringify(readSyncLines)}`
      );

      const subClassSrc = fs.readFileSync(
        path.resolve(repoRoot, "src/lib/classes/substitute-classes.ts"),
        "utf8"
      );
      assert.ok(subClassSrc.includes("assertPathAllowed"), "substitute-classes.ts must enforce assertPathAllowed");
      const subReadSyncLines = subClassSrc
        .split(/\r?\n/)
        .map((line, idx) => ({ line, num: idx + 1 }))
        .filter((x) => /fs\.readFileSync\s*\(/.test(x.line));
      assert.ok(subReadSyncLines.length >= 1, "substitute-classes.ts must read allowlist-validated files");
      for (const r of subReadSyncLines) {
        assert.ok(
          r.line.includes("safeTokenPath") || r.line.includes("filePath"),
          `Every fs.readFileSync in substitute-classes.ts must use allowlist-validated path, got: ${r.line}`
        );
      }

      const sanitizerSrc = fs.readFileSync(
        path.resolve(repoRoot, "scripts/lib/fixture-sanitizer.ts"),
        "utf8"
      );
      assert.ok(
        sanitizerSrc.includes("mkdtempSync") && sanitizerSrc.includes("copyFileSync"),
        "fixture-sanitizer.ts must copy mindx_bot.db into isolated os.tmpdir() snapshot so GATE-02 never mutates data/mindx_bot.db-shm"
      );
    });

    console.log(`\n✅ ALL v3.9.75 COMPREHENSIVE TESTS PASSED (${passed}/${passed}) — 0 REAL-DATA DRIFT!`);
  } finally {
    GoogleGenerativeAI.prototype.getGenerativeModel = origGetGenerativeModel;
    try {
      await closeMockServerIfOpen();
    } catch {}
    if (origLmsUsername === undefined) delete process.env.LMS_USERNAME;
    else process.env.LMS_USERNAME = origLmsUsername;
    if (origTeachingUsername === undefined) delete process.env.TEACHING_USERNAME;
    else process.env.TEACHING_USERNAME = origTeachingUsername;
    if (origGeminiKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = origGeminiKey;

    try {
      closeDb();
    } catch {}
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    } catch {}

    // Verify 100% SHA-256 preservation of all protected real data files
    for (const item of protectedPaths) {
      const afterSha = sha256File(item.abs);
      assert.equal(
        afterSha,
        item.sha,
        `CRITICAL: Protected file mutated during test: ${item.abs}`
      );
    }
  }
}

main().catch((err) => {
  console.error("\n❌ v3.9.75 TEST SUITE FAILED:", err);
  process.exit(1);
});
