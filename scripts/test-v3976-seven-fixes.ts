/**
 * ISOLATED RED -> GREEN VERIFICATION SUITE — MindX Automation v3.9.76 (7 Fixes + 3 Mandatory Extras)
 *
 * Executes ALL sub-checks independently within each [FIX-01]..[FIX-07] group so every defect,
 * mandatory extra requirement, UI interaction, and control case is verified on every run.
 *
 * 100% hermetic in `os.tmpdir()` — ZERO writes to real `data/` or `playwright-auth/`, ZERO real network calls.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { NextRequest } from "next/server";
import { chromium, type Browser, type Page } from "playwright";
import {
  PROTECTED_REAL_FILES,
  compareProtectedHashSnapshots,
  snapshotProtectedHashes,
} from "./release-gate-verify";

const req = createRequire(import.meta.url);
const esbuild: any = req("esbuild");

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

interface Deferred<T = void> {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T = void>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function formatDateDdMmYyyy(date: Date): string {
  const dd = String(date.getDate()).padStart(2, "0");
  const mm = String(date.getMonth() + 1).padStart(2, "0");
  const yyyy = date.getFullYear();
  return `${dd}/${mm}/${yyyy}`;
}

function formatDateYyyyMmDd(date: Date): string {
  const dd = String(date.getDate()).padStart(2, "0");
  const mm = String(date.getMonth() + 1).padStart(2, "0");
  const yyyy = date.getFullYear();
  return `${yyyy}-${mm}-${dd}`;
}

// ============================================================================
// Minimal Virtual DOM helpers for real JSX `/session-comments/page.tsx` check
// ============================================================================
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

// ============================================================================
// Bundled Real `StudentProgressDrawer` Harness for Real Playwright Chromium
// ============================================================================
interface DrawerHarnessServer {
  url: string;
  close: () => Promise<void>;
}

async function startRealDrawerHarnessServer(repoRoot: string): Promise<DrawerHarnessServer> {
  const srcRoot = path.resolve(repoRoot, "src");
  const entrySource = `
import React, { useState, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { StudentProgressDrawer } from "@/components/student-progress-drawer";

function HarnessApp() {
  const [props, setProps] = useState({
    open: false,
    classId: "",
    studentId: "",
    studentName: "",
    upToSessionNumber: 6,
  });

  useEffect(() => {
    (window as any).__setDrawerProps = (next: any) => {
      setProps((prev) => ({ ...prev, ...next }));
    };
    (window as any).__harnessReady = true;
  }, []);

  return (
    <div id="harness-wrapper">
      <StudentProgressDrawer
        open={Boolean(props.open)}
        onClose={() => setProps((prev) => ({ ...prev, open: false }))}
        classId={props.classId}
        studentId={props.studentId}
        studentName={props.studentName}
        upToSessionNumber={props.upToSessionNumber}
      />
    </div>
  );
}

const rootEl = document.getElementById("root")!;
createRoot(rootEl).render(<HarnessApp />);
`;

  const aliasPlugin = {
    name: "mindx-at-alias",
    setup(build: any) {
      build.onResolve({ filter: /^@\// }, (args: any) => {
        const rel = args.path.slice(2);
        const base = path.join(srcRoot, rel);
        for (const candidate of [
          base,
          `${base}.ts`,
          `${base}.tsx`,
          `${base}.js`,
          path.join(base, "index.ts"),
          path.join(base, "index.tsx"),
        ]) {
          if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
            return { path: candidate };
          }
        }
        return { path: base };
      });
    },
  };

  const built = await esbuild.build({
    stdin: {
      contents: entrySource,
      resolveDir: repoRoot,
      loader: "tsx",
      sourcefile: "drawer-harness.tsx",
    },
    bundle: true,
    write: false,
    format: "iife",
    platform: "browser",
    target: ["es2022"],
    jsx: "automatic",
    nodePaths: [path.resolve(repoRoot, "node_modules")],
    define: {
      "process.env.NODE_ENV": '"development"',
    },
    plugins: [aliasPlugin],
  });

  const bundleJs = built.outputFiles[0].text;
  const htmlDoc = `<!DOCTYPE html>
<html lang="vi">
<head><meta charset="utf-8" /><title>StudentProgressDrawer Harness</title></head>
<body><div id="root"></div><script src="/bundle.js"></script></body>
</html>`;

  return new Promise((resolve, reject) => {
    const server = http.createServer((reqHttp, resHttp) => {
      const reqUrl = String(reqHttp.url || "/");
      if (reqUrl === "/bundle.js") {
        resHttp.statusCode = 200;
        resHttp.setHeader("Content-Type", "application/javascript; charset=utf-8");
        resHttp.end(bundleJs);
        return;
      }
      if (reqUrl === "/" || reqUrl.startsWith("/?")) {
        resHttp.statusCode = 200;
        resHttp.setHeader("Content-Type", "text/html; charset=utf-8");
        resHttp.end(htmlDoc);
        return;
      }
      resHttp.statusCode = 404;
      resHttp.end("Not Found");
    });
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      resolve({
        url: `http://127.0.0.1:${port}/`,
        close: () => new Promise<void>((r) => server.close(() => r())),
      });
    });
  });
}

function makeMockProgressPayload(params: {
  classId: string;
  studentId: string;
  studentName: string;
  upToSessionNumber: number;
  stars: number;
  excerpt: string;
  historyFingerprint?: string;
  teacherScopeKey?: string;
  cachedAiSummary?: {
    strengthsHighlight: string;
    progressTrendAndNotes: string;
    parentGuidance: string;
    updatedAt?: string;
  } | null;
  canAnalyzeAi?: boolean;
  aiUnavailableReason?: string | null;
  btvnSession?: {
    status: string;
    score: number | null;
    maxScore: number | null;
    title?: string;
  } | null;
  btvnOverview?: Record<string, any> | null;
  timelineEmpty?: boolean;
}) {
  const {
    classId,
    studentId,
    studentName,
    upToSessionNumber,
    stars,
    excerpt,
    historyFingerprint = `fp_${classId}_${studentId}_${upToSessionNumber}_${stars}`,
    teacherScopeKey = `scope_${classId}_${studentId}`,
    cachedAiSummary = null,
    canAnalyzeAi = true,
    aiUnavailableReason = null,
    btvnSession = null,
    btvnOverview = {
      assignedCount: 1,
      gradedCount: 1,
      submittedUngradedCount: 0,
      notSubmittedCount: 0,
      redoCount: 0,
      missingDataCount: 0,
      avgScore100: 90,
      submissionRatePct: 100,
    },
    timelineEmpty = false,
  } = params;

  const timeline = timelineEmpty
    ? []
    : [
        {
          sessionNumber: 1,
          sessionId: `${classId}_SESS_1`,
          date: "01/03/2026",
          topic: "Bài 1",
          topicPendingVerification: false,
          attendanceStatus: "PRESENT",
          stars,
          medals: 0,
          issues: [],
          btvn: btvnSession,
          checkpoint: null,
          session14: null,
          commentStatus: "VERIFIED",
          hasVerifiedOrApprovedComment: true,
        },
      ];

  return {
    success: true,
    classId,
    student: {
      studentId,
      fullName: studentName,
      isActive: true,
    },
    upToSessionNumber,
    scope: {
      teacherScopeKey,
      role: "MAIN",
      isRestricted: false,
      allowedSessionNumbers: null,
      excludedSessionNumbers: [],
    },
    overview: {
      isRobotics: false,
      isLego: false,
      upToSessionNumber,
      attendance: {
        totalScopedSessions: timeline.length,
        startedSessions: timeline.length,
        presentCount: timeline.length,
        lateCount: 0,
        absentCount: 0,
        unknownCount: 0,
        notStartedCount: 0,
        attendedCount: timeline.length,
      },
      rewards: {
        totalStars: stars,
        totalMedals: 0,
      },
      issues: {
        totalUniqueIssueRecords: 0,
        totalIssueOccurrences: 0,
        sessionsWithIssuesCount: 0,
      },
      btvn: btvnOverview,
      checkpoints: [],
      session14: null,
      verifiedOrApprovedCommentsCount: timeline.length,
    },
    timeline,
    historyFingerprint,
    previewExcerpt: excerpt,
    previewExcerptHash: `hash_${studentId}_${stars}`,
    cachedAiSummary,
    cachedAiSummaryStale: false,
    canAnalyzeAi,
    aiUnavailableReason,
  };
}

interface SubCheckResult {
  subId: string;
  title: string;
  ok: boolean;
  error?: string;
}

interface GroupResult {
  id: string;
  title: string;
  ok: boolean;
  subChecks: SubCheckResult[];
}

async function main() {
  const repoRoot = process.cwd();
  const beforeHashes = snapshotProtectedHashes(repoRoot);
  assert.ok(
    beforeHashes.size >= PROTECTED_REAL_FILES.length,
    `Expected at least ${PROTECTED_REAL_FILES.length} tracked protected paths, got ${beforeHashes.size}`
  );
  assert.ok(
    beforeHashes.has("data/config/substitute_classes.json"),
    "Protected snapshot must track data/config/substitute_classes.json"
  );
  assert.ok(
    beforeHashes.has("data/config/teacher_verified_classes.json"),
    "Protected snapshot must track data/config/teacher_verified_classes.json"
  );

  // 100% hermetic temp directories
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-v3976-seven-fixes-"));
  const tmpDataDir = path.join(tmpRoot, "data");
  const tmpConfigDir = path.join(tmpDataDir, "config");
  const tmpTokenDir = path.join(tmpRoot, "tokens");
  const tmpRoleStateDir = path.join(tmpRoot, "role-state");
  const tmpTeachingDir = path.join(tmpRoot, "teaching-session");
  const tmpPwAuthDir = path.join(tmpRoot, "playwright-auth");
  const tmpDbPath = path.join(tmpDataDir, "mindx_bot.db");
  const tmpRunningClassesPath = path.join(tmpDataDir, "running_classes.json");
  const tmpLmsClassIdsPath = path.join(tmpConfigDir, "lms_class_ids.json");
  fs.mkdirSync(tmpConfigDir, { recursive: true });
  fs.mkdirSync(tmpTokenDir, { recursive: true });
  fs.mkdirSync(tmpRoleStateDir, { recursive: true });
  fs.mkdirSync(tmpTeachingDir, { recursive: true });
  fs.mkdirSync(tmpPwAuthDir, { recursive: true });

  const realSyllabusPath = path.resolve(repoRoot, "data/config/courses_syllabus.json");
  fs.writeFileSync(
    path.join(tmpConfigDir, "courses_syllabus.json"),
    fs.readFileSync(realSyllabusPath, "utf8"),
    "utf8"
  );

  const origEnv: Record<string, string | undefined> = {
    MINDX_DATA_DIR: process.env.MINDX_DATA_DIR,
    MINDX_CONFIG_DIR: process.env.MINDX_CONFIG_DIR,
    MINDX_DB_PATH: process.env.MINDX_DB_PATH,
    MINDX_RUNNING_CLASSES_PATH: process.env.MINDX_RUNNING_CLASSES_PATH,
    MINDX_LMS_CLASS_IDS_PATH: process.env.MINDX_LMS_CLASS_IDS_PATH,
    MINDX_LMS_TOKEN_DIR: process.env.MINDX_LMS_TOKEN_DIR,
    MINDX_ROLE_STATE_DIR: process.env.MINDX_ROLE_STATE_DIR,
    MINDX_TEACHING_SESSION_DIR: process.env.MINDX_TEACHING_SESSION_DIR,
    MINDX_PLAYWRIGHT_AUTH_DIR: process.env.MINDX_PLAYWRIGHT_AUTH_DIR,
    ALLOWED_LOCAL_DIRS: process.env.ALLOWED_LOCAL_DIRS,
    MINDX_ALLOWED_EXTRA_PATHS: process.env.MINDX_ALLOWED_EXTRA_PATHS,
    MINDX_ALLOW_TEST_HOSTS: process.env.MINDX_ALLOW_TEST_HOSTS,
    MINDX_LMS_API_READ: process.env.MINDX_LMS_API_READ,
    MINDX_DISABLE_SCHEDULER: process.env.MINDX_DISABLE_SCHEDULER,
    LMS_USERNAME: process.env.LMS_USERNAME,
    TEACHING_USERNAME: process.env.TEACHING_USERNAME,
    MINDX_USERNAME: process.env.MINDX_USERNAME,
    GEMINI_API_KEY: process.env.GEMINI_API_KEY,
  };

  process.env.MINDX_DATA_DIR = tmpDataDir;
  process.env.MINDX_CONFIG_DIR = tmpConfigDir;
  process.env.MINDX_DB_PATH = tmpDbPath;
  process.env.MINDX_RUNNING_CLASSES_PATH = tmpRunningClassesPath;
  process.env.MINDX_LMS_CLASS_IDS_PATH = tmpLmsClassIdsPath;
  process.env.MINDX_LMS_TOKEN_DIR = tmpTokenDir;
  process.env.MINDX_ROLE_STATE_DIR = tmpRoleStateDir;
  process.env.MINDX_TEACHING_SESSION_DIR = tmpTeachingDir;
  process.env.MINDX_PLAYWRIGHT_AUTH_DIR = tmpPwAuthDir;
  process.env.ALLOWED_LOCAL_DIRS = tmpRoot;
  process.env.MINDX_ALLOWED_EXTRA_PATHS = tmpRoot;
  process.env.MINDX_ALLOW_TEST_HOSTS = "1";
  process.env.MINDX_LMS_API_READ = "true";
  process.env.MINDX_DISABLE_SCHEDULER = "1";
  process.env.LMS_USERNAME = "teacher_alpha@mindx.edu.vn";
  process.env.TEACHING_USERNAME = "teacher_alpha@mindx.edu.vn";
  delete process.env.MINDX_USERNAME;
  process.env.GEMINI_API_KEY = "TEST_DUMMY_V3976_KEY";

  const { GoogleGenerativeAI } = await import("@google/generative-ai");
  const jsonConfigMod = await import("../src/lib/db/json-config");
  const sqliteMod = await import("../src/lib/db/sqlite");
  const subClassMod = await import("../src/lib/classes/substitute-classes");
  const progressSvcMod = await import("../src/lib/comments/student-progress-service");
  const zaloRichMod = await import("../src/lib/zalo/zalo-rich-text");
  const zaloSumMod = await import("../src/lib/zalo/zalo-summary");
  const courseProgMod = await import("../src/lib/curriculum/course-progression");
  const qcGuardMod = await import("../src/lib/comments/comment-qc-guard");
  const quickTagMod = await import("../src/lib/quick-tags");
  const cpCompMod = await import("../src/lib/checkpoint/checkpoint-competency");
  const lmsClassUrlMod = await import("../src/lib/lms/lms-class-url");
  const hwCompMod = await import("../src/lib/report-card/homework-completion-helpers");
  const commentGenMod = await import("../src/lib/gemini/comment-generator");
  const lmsHttpMod = await import("../src/lib/lms/lms-http-client");
  const syncClassMod = await import("../src/lib/playwright/sync-class");
  const classDirMod = await import("../src/lib/classes/class-directory");
  const todayTasksMod = await import("../src/lib/dashboard/today-tasks");
  const reportCardSyncMod = await import("../src/lib/report-card/report-card-batch-sync");
  const demoDayMod = await import("../src/lib/demo-day/demo-day-inspector");

  const { GET: progressGET } = await import("../src/app/api/student-progress/route");
  const { POST: progressAiPOST } = await import(
    "../src/app/api/student-progress/ai-summary/route"
  );
  const { POST: generateAiPOST } = await import(
    "../src/app/api/session-comments/generate-ai/route"
  );
  const { POST: teachingSyncPOST } = await import(
    "../src/app/api/teaching-projects/sync/route"
  );
  const { POST: teachingProgressPOST } = await import(
    "../src/app/api/teaching-projects/progress/route"
  );

  const {
    classSessionRepo,
    classroomSessionLogRepo,
    closeDb,
    getDb,
    reportCardRepo,
    scoreMatrixRepo,
    sessionFeedbackRepo,
    studentProgressSummaryRepo,
    studentRepo,
  } = sqliteMod;

  jsonConfigMod.saveQuickTags([
    {
      category: "regular_coding",
      categoryName: "Lập trình",
      track: "coding",
      tags: [
        {
          id: "c_good",
          label: "✅ Tiếp thu tốt",
          sentiment: "positive",
          role: "good",
          hint: "nắm bài tốt",
        },
        {
          id: "c_hw",
          label: "📝 Làm bài tập đầy đủ",
          sentiment: "positive",
          role: "good",
          hint: "hoàn thành bài tập",
        },
        {
          id: "c_dist",
          label: "👀 Mất tập trung",
          sentiment: "constructive",
          role: "distracted",
          hint: "cần tập trung hơn",
        },
      ],
    },
  ]);

  let geminiCallCount = 0;
  let nextGeminiResponder: (prompt: string) => string = () =>
    JSON.stringify({
      strengthsHighlight: "Con nắm vững kiến thức cơ bản và tích cực thực hành trên lớp.",
      progressTrendAndNotes: "Con duy trì phong độ ổn định và cần giữ nhịp làm bài đều đặn.",
      parentGuidance: "Ba mẹ khích lệ con ôn tập đều trước mỗi buổi học mới.",
    });

  const origGetGenerativeModel = GoogleGenerativeAI.prototype.getGenerativeModel;
  GoogleGenerativeAI.prototype.getGenerativeModel = function () {
    const fn = async (prompt: any) => {
      const promptStr = typeof prompt === "string" ? prompt : JSON.stringify(prompt);
      geminiCallCount++;
      const reply = nextGeminiResponder(promptStr);
      return {
        response: {
          text: () => reply,
        },
      };
    };
    return {
      generateContent: fn,
      __rawGenerateContent: fn,
    } as any;
  };

  const origListClasses = lmsHttpMod.lmsHttpClient.listClasses.bind(
    lmsHttpMod.lmsHttpClient
  );

  let drawerServer: DrawerHarnessServer | null = null;
  let browser: Browser | null = null;

  const groupResults: GroupResult[] = [];
  const runFixGroup = async (
    id: string,
    title: string,
    fn: (
      sub: (subId: string, subTitle: string, body: () => Promise<void> | void) => Promise<void>
    ) => Promise<void>
  ) => {
    console.log(`\n--- [${id}] ${title} ---`);
    const subChecks: SubCheckResult[] = [];
    const sub = async (subId: string, subTitle: string, body: () => Promise<void> | void) => {
      try {
        await body();
        subChecks.push({ subId, title: subTitle, ok: true });
        console.log(`    PASS  ${subId}: ${subTitle}`);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message.split("\n")[0] : String(err);
        subChecks.push({ subId, title: subTitle, ok: false, error: msg });
        console.error(`    FAIL  ${subId}: ${subTitle}\n          -> ${msg}`);
      }
    };
    try {
      await fn(sub);
    } catch (outerErr: unknown) {
      const msg = outerErr instanceof Error ? outerErr.message : String(outerErr);
      subChecks.push({ subId: `${id}.SETUP`, title: "Group setup/teardown", ok: false, error: msg });
      console.error(`    FAIL  ${id}.SETUP: ${msg}`);
    }
    const ok = subChecks.length > 0 && subChecks.every((s) => s.ok);
    groupResults.push({ id, title, ok, subChecks });
  };

  const setActiveTeacherAccount = (params: {
    userId?: string | null;
    username: string;
    email: string;
    writeToken?: boolean;
  }) => {
    process.env.LMS_USERNAME = params.email;
    process.env.TEACHING_USERNAME = params.email;
    const tokenPath = path.join(tmpTokenDir, "lms_token_teacher.json");
    if (params.writeToken === false) {
      try {
        if (fs.existsSync(tokenPath)) fs.unlinkSync(tokenPath);
      } catch {}
    } else {
      fs.writeFileSync(
        tokenPath,
        JSON.stringify(
          {
            role: "TEACHER",
            userId: params.userId || "",
            username: params.username,
            email: params.email,
            idToken: "fake.jwt.token",
            expiresAt: Date.now() + 3600_000,
          },
          null,
          2
        ),
        "utf8"
      );
    }
  };

  try {
    console.log("=== [v3.9.76] ISOLATED SEVEN-FIXES VERIFICATION SUITE ===");
    drawerServer = await startRealDrawerHarnessServer(repoRoot);
    browser = await chromium.launch({ headless: true });

    // =========================================================================
    // [FIX-01] Real Playwright Chromium StudentProgressDrawer + GET classId
    // =========================================================================
    await runFixGroup(
      "FIX-01",
      "Real Chromium StudentProgressDrawer race/stale-state/switch/close guards + GET top-level classId",
      async (sub) => {
        const apiCls = "VT-FIX01A";
        studentRepo.upsert({
          studentId: "F1_S1",
          classId: apiCls,
          fullName: "Nguyễn Văn An",
          isActive: 1,
        });
        classSessionRepo.upsert({
          classId: apiCls,
          className: apiCls,
          sessionId: `${apiCls}_SESS_1`,
          sessionNumber: 1,
          topic: "Bài 1",
          date: "01/03/2026",
        });
        classroomSessionLogRepo.upsertBatch([
          {
            classId: apiCls,
            sessionNumber: 1,
            studentId: "F1_S1",
            attendanceStatus: "PRESENT",
            stars: 4,
            medals: 0,
          },
        ]);

        await sub("FIX-01.1", "GET /api/student-progress returns top-level classId", async () => {
          const getRes = await progressGET(
            makeLocalRequest(
              `http://127.0.0.1:3000/api/student-progress?classId=${apiCls}&studentId=F1_S1&upToSession=6`
            )
          );
          assert.equal(getRes.status, 200);
          const getJson = await getRes.json();
          assert.equal(
            getJson.classId,
            apiCls,
            `GET /api/student-progress missing top-level classId (got ${JSON.stringify(getJson.classId)})`
          );
        });

        const payloadA = makeMockProgressPayload({
          classId: "VT-JSB20",
          studentId: "STU_A",
          studentName: "FAKE-A",
          upToSessionNumber: 6,
          stars: 41,
          excerpt: "excerpt-A",
          cachedAiSummary: {
            strengthsHighlight: "cached-A-strengths",
            progressTrendAndNotes: "cached-A-trend",
            parentGuidance: "cached-A-guidance",
          },
        });
        const payloadB = makeMockProgressPayload({
          classId: "VT-JSB20",
          studentId: "STU_B",
          studentName: "FAKE-B",
          upToSessionNumber: 6,
          stars: 92,
          excerpt: "excerpt-B",
          cachedAiSummary: null,
        });

        await sub(
          "FIX-01.2",
          "Chromium: A(41*)->B(92*) slow load + clicking Analyze & Re-analyze while loading (0 leak, 0 cross-student POST)",
          async () => {
            const context = await browser!.newContext({ viewport: { width: 1280, height: 800 } });
            const page = await context.newPage();
            let getGate: Deferred<void> | null = null;
            const recordedPosts: Array<any> = [];
            try {
              await page.route("**/api/student-progress?*", async (route) => {
                const urlObj = new URL(route.request().url());
                const gateAtStart = getGate;
                const payload = urlObj.searchParams.get("studentId") === "STU_A" ? payloadA : payloadB;
                if (gateAtStart) await gateAtStart.promise;
                await route.fulfill({
                  status: 200,
                  contentType: "application/json",
                  body: JSON.stringify(payload),
                });
              });
              await page.route("**/api/student-progress/ai-summary", async (route) => {
                recordedPosts.push(JSON.parse(route.request().postData() || "{}"));
                await route.fulfill({
                  status: 200,
                  contentType: "application/json",
                  body: JSON.stringify({
                    success: true,
                    cached: false,
                    summary: {
                      strengthsHighlight: "ok",
                      progressTrendAndNotes: "ok",
                      parentGuidance: "ok",
                    },
                  }),
                });
              });

              await page.goto(drawerServer!.url, { waitUntil: "domcontentloaded" });
              await page.waitForFunction(() => Boolean((window as any).__harnessReady));
              await page.evaluate(() => {
                (window as any).__setDrawerProps({
                  open: true,
                  classId: "VT-JSB20",
                  studentId: "STU_A",
                  studentName: "FAKE-A",
                  upToSessionNumber: 6,
                });
              });
              await page.waitForFunction(() =>
                Boolean(
                  document
                    .querySelector('[data-testid="student-progress-kpi-rewards"]')
                    ?.textContent?.includes("41")
                )
              );
              await page.click('[data-testid="student-progress-ai-details"] summary');
              assert.equal(
                await page.locator('[data-testid="student-progress-ai-refresh-btn"]').count(),
                1
              );

              const bLoadGate = createDeferred<void>();
              getGate = bLoadGate;
              await page.evaluate(() => {
                (window as any).__setDrawerProps({
                  open: true,
                  classId: "VT-JSB20",
                  studentId: "STU_B",
                  studentName: "FAKE-B",
                  upToSessionNumber: 6,
                });
              });
              await page.waitForTimeout(80);

              const drawerText =
                (await page.textContent('[data-testid="student-progress-drawer"]')) || "";
              const submitBtn = page.locator('[data-testid="student-progress-ai-submit-btn"]');
              const refreshBtn = page.locator('[data-testid="student-progress-ai-refresh-btn"]');
              const submitEnabledWhileLoading =
                (await submitBtn.count()) > 0 && !(await submitBtn.isDisabled());
              const refreshEnabledWhileLoading =
                (await refreshBtn.count()) > 0 && !(await refreshBtn.isDisabled());

              if (submitEnabledWhileLoading) {
                await submitBtn.click();
                await page.waitForTimeout(40);
              }
              if (refreshEnabledWhileLoading) {
                await refreshBtn.click();
                await page.waitForTimeout(40);
              }

              bLoadGate.resolve();
              getGate = null;

              assert.equal(
                drawerText.includes("⭐ 41"),
                false,
                "Leaked A's 41 stars under FAKE-B header while B was loading"
              );
              assert.equal(
                drawerText.includes("cached-A-strengths"),
                false,
                "Leaked A's cached AI summary under FAKE-B header while B was loading"
              );
              assert.equal(
                submitEnabledWhileLoading,
                false,
                "Analyze button remained enabled while B was loading"
              );
              assert.equal(
                refreshEnabledWhileLoading,
                false,
                "Re-analyze button remained enabled while B was loading"
              );
              assert.equal(
                recordedPosts.length,
                0,
                `Sent cross-student POST while B loading: ${JSON.stringify(recordedPosts)}`
              );
            } finally {
              await context.close();
            }
          }
        );

        await sub(
          "FIX-01.3",
          "Chromium: Late AI reply from A arriving after B loaded must NOT overwrite B",
          async () => {
            const context = await browser!.newContext({ viewport: { width: 1280, height: 800 } });
            const page = await context.newPage();
            const lateAiGate = createDeferred<void>();
            try {
              await page.route("**/api/student-progress?*", async (route) => {
                const urlObj = new URL(route.request().url());
                const payload = urlObj.searchParams.get("studentId") === "STU_A" ? payloadA : payloadB;
                await route.fulfill({
                  status: 200,
                  contentType: "application/json",
                  body: JSON.stringify(payload),
                });
              });
              await page.route("**/api/student-progress/ai-summary", async (route) => {
                await lateAiGate.promise;
                await route.fulfill({
                  status: 200,
                  contentType: "application/json",
                  body: JSON.stringify({
                    success: true,
                    cached: false,
                    summary: {
                      strengthsHighlight: "LATE_AI_RESULT_FROM_A",
                      progressTrendAndNotes: "LATE_TREND_A",
                      parentGuidance: "LATE_GUIDE_A",
                    },
                    anonymizedExcerpt: "excerpt-A-late",
                  }),
                });
              });

              await page.goto(drawerServer!.url, { waitUntil: "domcontentloaded" });
              await page.waitForFunction(() => Boolean((window as any).__harnessReady));
              await page.evaluate(() => {
                (window as any).__setDrawerProps({
                  open: true,
                  classId: "VT-JSB20",
                  studentId: "STU_A",
                  studentName: "FAKE-A",
                  upToSessionNumber: 6,
                });
              });
              await page.waitForFunction(() =>
                Boolean(
                  document
                    .querySelector('[data-testid="student-progress-kpi-rewards"]')
                    ?.textContent?.includes("41")
                )
              );
              await page.click('[data-testid="student-progress-ai-details"] summary');
              await page.click('[data-testid="student-progress-ai-submit-btn"]');
              await page.waitForTimeout(40);

              await page.evaluate(() => {
                (window as any).__setDrawerProps({
                  open: true,
                  classId: "VT-JSB20",
                  studentId: "STU_B",
                  studentName: "FAKE-B",
                  upToSessionNumber: 6,
                });
              });
              await page.waitForFunction(() =>
                Boolean(
                  document
                    .querySelector('[data-testid="student-progress-kpi-rewards"]')
                    ?.textContent?.includes("92")
                )
              );

              lateAiGate.resolve();
              await page.waitForTimeout(120);

              const bText = (await page.textContent('[data-testid="student-progress-drawer"]')) || "";
              assert.equal(
                bText.includes("LATE_AI_RESULT_FROM_A"),
                false,
                "Late AI reply from A overwrote B's summary after B loaded!"
              );
              const detailsB = page.locator('[data-testid="student-progress-ai-details"]');
              if (!(await detailsB.evaluate((el: any) => Boolean(el.open)))) {
                await page.click('[data-testid="student-progress-ai-details"] summary');
              }
              assert.equal(
                await page.inputValue('[data-testid="student-progress-excerpt-textarea"]'),
                "excerpt-B",
                "Late AI reply from A overwrote B's excerpt!"
              );
            } finally {
              await context.close();
            }
          }
        );

        await sub(
          "FIX-01.4",
          "Chromium: A->B->A rapid switch, class switch, session switch, and close-while-AI-running + reopen same student",
          async () => {
            const context = await browser!.newContext({ viewport: { width: 1280, height: 800 } });
            const page = await context.newPage();
            const pageErrors: string[] = [];
            page.on("pageerror", (e) => pageErrors.push(String(e)));

            let aReqNum = 0;
            const slowFirstAGate = createDeferred<void>();
            let holdNextGet: Deferred<void> | null = null;
            const closeAiGate = createDeferred<void>();

            try {
              await page.route("**/api/student-progress?*", async (route) => {
                const qs = new URL(route.request().url()).searchParams;
                const sid = qs.get("studentId") || "";
                const cid = qs.get("classId") || "";
                const sess = Number(qs.get("upToSession") || 6);

                if (cid === "VT-JSB20" && sid === "STU_A" && sess === 6) {
                  const n = ++aReqNum;
                  if (n === 1) {
                    await slowFirstAGate.promise;
                    await route.fulfill({
                      status: 200,
                      contentType: "application/json",
                      body: JSON.stringify(
                        makeMockProgressPayload({
                          classId: "VT-JSB20",
                          studentId: "STU_A",
                          studentName: "FAKE-A",
                          upToSessionNumber: 6,
                          stars: 111,
                          excerpt: "stale-A-1",
                        })
                      ),
                    });
                    return;
                  }
                  await route.fulfill({
                    status: 200,
                    contentType: "application/json",
                    body: JSON.stringify(payloadA),
                  });
                  return;
                }
                const g = holdNextGet;
                if (g) await g.promise;
                const stars = cid === "VT-JSB21" ? (sess === 8 ? 88 : 77) : 92;
                await route.fulfill({
                  status: 200,
                  contentType: "application/json",
                  body: JSON.stringify(
                    makeMockProgressPayload({
                      classId: cid,
                      studentId: sid,
                      studentName: sid === "STU_A" ? "FAKE-A" : "FAKE-B",
                      upToSessionNumber: sess,
                      stars,
                      excerpt: `excerpt-${cid}-${sid}-${sess}`,
                    })
                  ),
                });
              });
              await page.route("**/api/student-progress/ai-summary", async (route) => {
                await closeAiGate.promise;
                await route.fulfill({
                  status: 200,
                  contentType: "application/json",
                  body: JSON.stringify({
                    success: true,
                    cached: false,
                    summary: {
                      strengthsHighlight: "STALE_CLOSED_SESSION_AI",
                      progressTrendAndNotes: "STALE_TREND",
                      parentGuidance: "STALE_GUIDE",
                    },
                    anonymizedExcerpt: "stale-closed-excerpt",
                  }),
                });
              });

              await page.goto(drawerServer!.url, { waitUntil: "domcontentloaded" });
              await page.waitForFunction(() => Boolean((window as any).__harnessReady));

              // A -> B -> A rapid switch
              await page.evaluate(() => {
                (window as any).__setDrawerProps({
                  open: true,
                  classId: "VT-JSB20",
                  studentId: "STU_A",
                  studentName: "FAKE-A",
                  upToSessionNumber: 6,
                });
              });
              await page.waitForTimeout(20);
              await page.evaluate(() => {
                (window as any).__setDrawerProps({
                  open: true,
                  classId: "VT-JSB20",
                  studentId: "STU_B",
                  studentName: "FAKE-B",
                  upToSessionNumber: 6,
                });
              });
              await page.waitForTimeout(20);
              await page.evaluate(() => {
                (window as any).__setDrawerProps({
                  open: true,
                  classId: "VT-JSB20",
                  studentId: "STU_A",
                  studentName: "FAKE-A",
                  upToSessionNumber: 6,
                });
              });
              await page.waitForFunction(() =>
                Boolean(
                  document
                    .querySelector('[data-testid="student-progress-kpi-rewards"]')
                    ?.textContent?.includes("41")
                )
              );
              slowFirstAGate.resolve();
              await page.waitForTimeout(100);
              assert.ok(
                (await page.textContent('[data-testid="student-progress-kpi-rewards"]'))?.includes("41"),
                "Slow 1st A overwrote 2nd A during A->B->A rapid switch"
              );

              // Class switch clears stale 41 stars while loading
              const clsGate = createDeferred<void>();
              holdNextGet = clsGate;
              await page.evaluate(() => {
                (window as any).__setDrawerProps({
                  open: true,
                  classId: "VT-JSB21",
                  studentId: "STU_A",
                  studentName: "FAKE-A",
                  upToSessionNumber: 6,
                });
              });
              await page.waitForTimeout(60);
              const clsLoadingText =
                (await page.textContent('[data-testid="student-progress-drawer"]')) || "";
              clsGate.resolve();
              holdNextGet = null;
              assert.equal(
                clsLoadingText.includes("⭐ 41"),
                false,
                "Class switch leaked previous class 41 stars while loading"
              );
              await page.waitForFunction(() =>
                Boolean(
                  document
                    .querySelector('[data-testid="student-progress-kpi-rewards"]')
                    ?.textContent?.includes("77")
                )
              );

              // Session switch clears stale 77 stars while loading
              const sessGate = createDeferred<void>();
              holdNextGet = sessGate;
              await page.evaluate(() => {
                (window as any).__setDrawerProps({
                  open: true,
                  classId: "VT-JSB21",
                  studentId: "STU_A",
                  studentName: "FAKE-A",
                  upToSessionNumber: 8,
                });
              });
              await page.waitForTimeout(60);
              const sessLoadingText =
                (await page.textContent('[data-testid="student-progress-drawer"]')) || "";
              sessGate.resolve();
              holdNextGet = null;
              assert.equal(
                sessLoadingText.includes("⭐ 77"),
                false,
                "Session switch leaked previous session 77 stars while loading"
              );
              await page.waitForFunction(() =>
                Boolean(
                  document
                    .querySelector('[data-testid="student-progress-kpi-rewards"]')
                    ?.textContent?.includes("88")
                )
              );

              // Close while AI running, reopen SAME student/class/session, release old AI
              const aiDetails = page.locator('[data-testid="student-progress-ai-details"]');
              if (!(await aiDetails.evaluate((el: any) => Boolean(el.open)))) {
                await page.click('[data-testid="student-progress-ai-details"] summary');
              }
              await page.click('[data-testid="student-progress-ai-submit-btn"]');
              await page.waitForTimeout(40);
              await page.evaluate(() => {
                (window as any).__setDrawerProps({ open: false });
              });
              await page.waitForTimeout(40);
              await page.evaluate(() => {
                (window as any).__setDrawerProps({
                  open: true,
                  classId: "VT-JSB21",
                  studentId: "STU_A",
                  studentName: "FAKE-A",
                  upToSessionNumber: 8,
                });
              });
              await page.waitForFunction(() =>
                Boolean(
                  document
                    .querySelector('[data-testid="student-progress-kpi-rewards"]')
                    ?.textContent?.includes("88")
                )
              );
              closeAiGate.resolve();
              await page.waitForTimeout(120);
              const reopenedText =
                (await page.textContent('[data-testid="student-progress-drawer"]')) || "";
              assert.equal(
                reopenedText.includes("STALE_CLOSED_SESSION_AI"),
                false,
                "Closed-session AI reply bled into reopened drawer for same student!"
              );
              assert.equal(pageErrors.length, 0, `Page errors: ${pageErrors.join("; ")}`);
            } finally {
              await context.close();
            }
          }
        );

        await sub(
          "FIX-01.5",
          "R1[P2-3] Chromium: 409 reload network failure clears stale profile & disables/removes submit button",
          async () => {
            const ctxNet = await browser!.newContext({ viewport: { width: 1280, height: 800 } });
            const pageNet = await ctxNet.newPage();
            let getCallCount = 0;
            try {
              await pageNet.route("**/api/student-progress?*", async (route) => {
                getCallCount++;
                if (getCallCount === 1) {
                  await route.fulfill({
                    status: 200,
                    contentType: "application/json",
                    body: JSON.stringify(payloadA),
                  });
                } else {
                  await route.abort("failed");
                }
              });
              await pageNet.route("**/api/student-progress/ai-summary", async (route) => {
                await route.fulfill({
                  status: 409,
                  contentType: "application/json",
                  body: JSON.stringify({
                    success: false,
                    code: "STALE_PROGRESS_DATA",
                    error: "Dữ liệu học tập đã thay đổi, cần tải lại.",
                  }),
                });
              });

              await pageNet.goto(drawerServer!.url, { waitUntil: "domcontentloaded" });
              await pageNet.waitForFunction(() => Boolean((window as any).__harnessReady));
              await pageNet.evaluate(() => {
                (window as any).__setDrawerProps({
                  open: true,
                  classId: "VT-JSB20",
                  studentId: "STU_A",
                  studentName: "FAKE-A",
                  upToSessionNumber: 6,
                });
              });
              await pageNet.waitForFunction(() =>
                Boolean(
                  document
                    .querySelector('[data-testid="student-progress-kpi-rewards"]')
                    ?.textContent?.includes("41")
                )
              );

              await pageNet.click('[data-testid="student-progress-ai-details"] summary');
              await pageNet.click('[data-testid="student-progress-ai-submit-btn"]');
              await pageNet.waitForFunction(() => {
                const txt = document.querySelector('[data-testid="student-progress-drawer"]')?.textContent || "";
                return !txt.includes("⭐ 41") && Boolean(document.querySelector('[role="alert"]'));
              });

              const drawerTextAfterFail =
                (await pageNet.textContent('[data-testid="student-progress-drawer"]')) || "";
              const submitLoc = pageNet.locator('[data-testid="student-progress-ai-submit-btn"]');
              const submitEnabledAfterFail =
                (await submitLoc.count()) > 0 && !(await submitLoc.isDisabled());
              assert.equal(drawerTextAfterFail.includes("⭐ 41"), false, "Stale 41 stars remained after 409-reload network failure!");
              assert.equal(submitEnabledAfterFail, false, "Submit button remained enabled after 409-reload network failure!");
            } finally {
              await ctxNet.close();
            }
          }
        );
      }
    );

    // =========================================================================
    // [FIX-03] Stale version/scope enforcement BEFORE cache read or Gemini call
    //          AND NO stale AI summary returned on GET or POST
    // =========================================================================
    await runFixGroup(
      "FIX-03",
      "Stale version/scope enforcement (409, 0 Gemini, 0 cache, 0 DB) + GET returns cachedAiSummary:null when stale/invalid",
      async (sub) => {
        const cls = "VT-STALE03";
        const stuId = "ST3_S1";
        studentRepo.upsert({
          studentId: stuId,
          classId: cls,
          fullName: "Trần Bảo Minh",
          isActive: 1,
        });
        for (let s = 1; s <= 6; s++) {
          classSessionRepo.upsert({
            classId: cls,
            className: cls,
            sessionId: `${cls}_SESS_${s}`,
            sessionNumber: s,
            topic: `Bài ${s} Python`,
            date: `0${s}/03/2026`,
            scheduledDate: `2026-03-0${s}`,
          });
        }
        sessionFeedbackRepo.upsert({
          classId: cls,
          sessionId: `${cls}_SESS_5`,
          studentId: stuId,
          attendanceStatus: "PRESENT",
          finalText:
            "- **Điểm mạnh của học viên:** Buổi 5 nhận xét độc quyền B5.\n\n- **Điểm cần cải thiện:** Cần luyện thêm vòng lặp.\n\n- **Lời khuyên:** Ôn bài đều nhé.",
          status: "VERIFIED",
        });
        sessionFeedbackRepo.upsert({
          classId: cls,
          sessionId: `${cls}_SESS_6`,
          studentId: stuId,
          attendanceStatus: "PRESENT",
          finalText:
            "- **Điểm mạnh của học viên:** Buổi 6 hoàn thành bài tập hàm tốt.\n\n- **Điểm cần cải thiện:** Chú ý đặt tên biến rõ hơn.\n\n- **Lời khuyên:** Tiếp tục phát huy nhé.",
          status: "VERIFIED",
        });
        classroomSessionLogRepo.upsertBatch([
          {
            classId: cls,
            sessionNumber: 6,
            studentId: stuId,
            attendanceStatus: "PRESENT",
            stars: 3,
            medals: 0,
          },
        ]);

        const getFullRes = await progressGET(
          makeLocalRequest(
            `http://127.0.0.1:3000/api/student-progress?classId=${cls}&studentId=${stuId}&upToSession=6`
          )
        );
        const fullDto = await getFullRes.json();
        const fpFull: string = fullDto.historyFingerprint;
        const scopeFull: string = fullDto.scope.teacherScopeKey;
        const excerptFull: string = fullDto.previewExcerpt;

        await sub(
          "FIX-03.1",
          "Missing expectedHistoryFingerprint or expectedTeacherScopeKey -> 409 STALE_PROGRESS_DATA, 0 Gemini calls",
          async () => {
            geminiCallCount = 0;
            const r1 = await progressAiPOST(
              makeLocalRequest("http://127.0.0.1:3000/api/student-progress/ai-summary", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                  classId: cls,
                  studentId: stuId,
                  upToSession: 6,
                  expectedTeacherScopeKey: scopeFull,
                  customExcerpt: excerptFull,
                  forceRefresh: false,
                }),
              })
            );
            const j1 = await r1.json();
            const r1Calls = geminiCallCount;

            geminiCallCount = 0;
            const r2 = await progressAiPOST(
              makeLocalRequest("http://127.0.0.1:3000/api/student-progress/ai-summary", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                  classId: cls,
                  studentId: stuId,
                  upToSession: 6,
                  expectedHistoryFingerprint: fpFull,
                  customExcerpt: excerptFull,
                  forceRefresh: true,
                }),
              })
            );
            const r2Calls = geminiCallCount;

            assert.ok(
              r1.status === 400 || r1.status === 409,
              `Missing expectedHistoryFingerprint returned HTTP ${r1.status} instead of 400/409 (calls=${r1Calls})`
            );
            if (r1.status === 409) {
              assert.equal(j1.code, "STALE_PROGRESS_DATA");
            }
            assert.equal(r1Calls, 0);
            assert.equal(j1.summary, undefined);
            assert.ok(
              r2.status === 400 || r2.status === 409,
              `Missing expectedTeacherScopeKey returned HTTP ${r2.status} instead of 400/409 (calls=${r2Calls})`
            );
            assert.equal(r2Calls, 0);
          }
        );

        await sub(
          "FIX-03.2",
          "Control: Fresh fingerprint+scope succeeds (200) AND editing customExcerpt wording on SAME fresh version succeeds (200)",
          async () => {
            geminiCallCount = 0;
            const rFresh = await progressAiPOST(
              makeLocalRequest("http://127.0.0.1:3000/api/student-progress/ai-summary", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                  classId: cls,
                  studentId: stuId,
                  upToSession: 6,
                  expectedHistoryFingerprint: fpFull,
                  expectedTeacherScopeKey: scopeFull,
                  customExcerpt: excerptFull,
                  forceRefresh: true,
                }),
              })
            );
            assert.equal(rFresh.status, 200);
            assert.equal(geminiCallCount, 1);

            const rEdited = await progressAiPOST(
              makeLocalRequest("http://127.0.0.1:3000/api/student-progress/ai-summary", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                  classId: cls,
                  studentId: stuId,
                  upToSession: 6,
                  expectedHistoryFingerprint: fpFull,
                  expectedTeacherScopeKey: scopeFull,
                  customExcerpt: `${excerptFull}\nGhi chú sửa câu chữ hợp lệ trên cùng phiên bản.`,
                  forceRefresh: false,
                }),
              })
            );
            assert.equal(rEdited.status, 200);
            assert.equal(geminiCallCount, 2);
          }
        );

        // Permission change FULL -> SUBSTITUTE [6]
        subClassMod.setManualClassRole({
          classCode: cls,
          role: "SUBSTITUTE",
          substituteSessions: [6],
          mainTeacherName: "Thầy Chính",
        });
        const b6Dto = await (
          await progressGET(
            makeLocalRequest(
              `http://127.0.0.1:3000/api/student-progress?classId=${cls}&studentId=${stuId}&upToSession=6`
            )
          )
        ).json();

        await sub(
          "FIX-03.3",
          "Permission change (FULL->B6): stale first send, cached repeat, and forceRefresh=true -> 409, 0 Gemini, 0 cache, 0 DB write",
          async () => {
            // Clear any B6 cache first
            const db = getDb();
            db.prepare("DELETE FROM student_progress_ai_summaries WHERE classId = ? AND teacherScopeKey = ?").run(
              cls,
              b6Dto.scope.teacherScopeKey
            );

            // Branch 1: first send with stale fpFull/scopeFull
            geminiCallCount = 0;
            const b1 = await progressAiPOST(
              makeLocalRequest("http://127.0.0.1:3000/api/student-progress/ai-summary", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                  classId: cls,
                  studentId: stuId,
                  upToSession: 6,
                  expectedHistoryFingerprint: fpFull,
                  expectedTeacherScopeKey: scopeFull,
                  customExcerpt: excerptFull,
                  forceRefresh: false,
                }),
              })
            );
            const b1Calls = geminiCallCount;
            const dbAfterB1 = studentProgressSummaryRepo.findOne(b6Dto.scope.teacherScopeKey, cls, stuId, 6);

            // Seed fresh B6 cache
            await progressAiPOST(
              makeLocalRequest("http://127.0.0.1:3000/api/student-progress/ai-summary", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                  classId: cls,
                  studentId: stuId,
                  upToSession: 6,
                  expectedHistoryFingerprint: b6Dto.historyFingerprint,
                  expectedTeacherScopeKey: b6Dto.scope.teacherScopeKey,
                  customExcerpt: b6Dto.previewExcerpt,
                  forceRefresh: true,
                }),
              })
            );

            // Branch 2: cached repeat with stale fpFull/scopeFull
            geminiCallCount = 0;
            const b2 = await progressAiPOST(
              makeLocalRequest("http://127.0.0.1:3000/api/student-progress/ai-summary", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                  classId: cls,
                  studentId: stuId,
                  upToSession: 6,
                  expectedHistoryFingerprint: fpFull,
                  expectedTeacherScopeKey: scopeFull,
                  customExcerpt: b6Dto.previewExcerpt,
                  forceRefresh: false,
                }),
              })
            );
            const b2Json = await b2.json();
            const b2Calls = geminiCallCount;

            // Branch 3: forceRefresh=true with stale fpFull/scopeFull
            geminiCallCount = 0;
            const b3 = await progressAiPOST(
              makeLocalRequest("http://127.0.0.1:3000/api/student-progress/ai-summary", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                  classId: cls,
                  studentId: stuId,
                  upToSession: 6,
                  expectedHistoryFingerprint: fpFull,
                  expectedTeacherScopeKey: scopeFull,
                  customExcerpt: b6Dto.previewExcerpt,
                  forceRefresh: true,
                }),
              })
            );
            const b3Calls = geminiCallCount;

            assert.equal(b1.status, 409, `Branch 1 (first send) returned ${b1.status} (calls=${b1Calls})`);
            assert.equal(b1Calls, 0);
            assert.equal(dbAfterB1, undefined, "Branch 1 stale POST wrote to DB!");
            assert.equal(b2.status, 409, `Branch 2 (cached repeat) returned ${b2.status} (cached=${b2Json.cached})`);
            assert.equal(b2Json.summary, undefined);
            assert.equal(b2Calls, 0);
            assert.equal(b3.status, 409, `Branch 3 (forceRefresh) returned ${b3.status} (calls=${b3Calls})`);
            assert.equal(b3Calls, 0);
          }
        );

        // Mutate underlying B6 grade/log data so historyFingerprint changes while teacherScopeKey stays B6!
        classroomSessionLogRepo.upsertBatch([
          {
            classId: cls,
            sessionNumber: 6,
            studentId: stuId,
            attendanceStatus: "PRESENT",
            stars: 9,
            medals: 1,
          },
        ]);

        await sub(
          "FIX-03.4",
          "MANDATORY EXTRA: GET /api/student-progress with stale fingerprint OR changed/invalid scope MUST return cachedAiSummary: null",
          async () => {
            const afterDto = await (
              await progressGET(
                makeLocalRequest(
                  `http://127.0.0.1:3000/api/student-progress?classId=${cls}&studentId=${stuId}&upToSession=6`
                )
              )
            ).json();
            assert.notEqual(afterDto.historyFingerprint, b6Dto.historyFingerprint);
            assert.equal(
              afterDto.cachedAiSummary,
              null,
              `GET returned stale cachedAiSummary content (cachedAiSummaryStale=${afterDto.cachedAiSummaryStale}) instead of null!`
            );
            // Also verify scope change to empty scope (SUBSTITUTE [8] at upToSession=6) returns cachedAiSummary: null
            subClassMod.setManualClassRole({
              classCode: cls,
              role: "SUBSTITUTE",
              substituteSessions: [8],
              mainTeacherName: "Thầy Chính",
            });
            try {
              const emptyScopeDto = await (
                await progressGET(
                  makeLocalRequest(
                    `http://127.0.0.1:3000/api/student-progress?classId=${cls}&studentId=${stuId}&upToSession=6`
                  )
                )
              ).json();
              assert.equal(
                emptyScopeDto.cachedAiSummary,
                null,
                "GET with invalid/empty teacher scope MUST return cachedAiSummary: null"
              );
            } finally {
              subClassMod.setManualClassRole({
                classCode: cls,
                role: "SUBSTITUTE",
                substituteSessions: [6],
                mainTeacherName: "Thầy Chính",
              });
            }
          }
        );

        await sub(
          "FIX-03.5",
          "Grade/log mutation between GET and POST -> POST with old fingerprint returns 409, 0 Gemini calls",
          async () => {
            geminiCallCount = 0;
            const rData = await progressAiPOST(
              makeLocalRequest("http://127.0.0.1:3000/api/student-progress/ai-summary", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                  classId: cls,
                  studentId: stuId,
                  upToSession: 6,
                  expectedHistoryFingerprint: b6Dto.historyFingerprint,
                  expectedTeacherScopeKey: b6Dto.scope.teacherScopeKey,
                  customExcerpt: b6Dto.previewExcerpt,
                  forceRefresh: false,
                }),
              })
            );
            assert.equal(rData.status, 409, `POST with stale data fingerprint returned ${rData.status} instead of 409`);
            assert.equal((await rData.json()).code, "STALE_PROGRESS_DATA");
            assert.equal(geminiCallCount, 0);
          }
        );
      }
    );

    // =========================================================================
    // [FIX-04] Zalo new-homework extraction & manual-edit confirmation
    // =========================================================================
    await runFixGroup(
      "FIX-04",
      "Zalo new-homework extraction fail-closed (no Part 2 leak) + UI review bar confirm for new_homework & edit invalidation",
      async (sub) => {
        const rosterNames = [
          "Nguyễn Minh Anh",
          "Trần Quốc Bảo",
          "Lê Thành Đạt",
          "Phạm Mẫu Một",
          "Hoàng Mẫu Hai",
        ];

        const rosterOpts = {
          classRosterNames: rosterNames,
          classRosterFullNames: rosterNames,
        };

        await sub(
          "FIX-04.1",
          "Dropped ⏰ + renamed Part 2 ('Nhắc riêng tuần rồi:\\n- Bạn Mẫu Một, Bạn Mẫu Hai') -> fail-closed, 0 leak",
          () => {
            const text = [
              "📝 NHIỆM VỤ KHI VỀ NHÀ:",
              "+ 10 câu hỏi trắc nghiệm.",
              "Hạn nộp: Thứ bảy",
              "Nhắc riêng tuần rồi:",
              "- Bạn Mẫu Một, Bạn Mẫu Hai",
            ].join("\n");
            const res = (zaloRichMod.extractZaloNewHomeworkOnly as any)(text, rosterOpts);
            assert.equal(res.text.includes("Bạn Mẫu Một") || res.text.includes("Bạn Mẫu Hai"), false, `Leaked student names: ${JSON.stringify(res)}`);
            assert.equal(res.ok, false);
            assert.equal(res.ambiguous, true);
          }
        );

        await sub(
          "FIX-04.2",
          "Deadline merged into bullet '+ Hoàn thành trước ngày 01/01.' + renamed Part 2 -> fail-closed, 0 leak",
          () => {
            const text = [
              "📝 NHIỆM VỤ KHI VỀ NHÀ:",
              "+ 10 câu hỏi trắc nghiệm.",
              "+ Hoàn thành trước ngày 01/01.",
              "Nhắc riêng tuần rồi:",
              "- Bạn Mẫu Một, Bạn Mẫu Hai",
            ].join("\n");
            const res = (zaloRichMod.extractZaloNewHomeworkOnly as any)(text, rosterOpts);
            assert.equal(res.text.includes("Bạn Mẫu Một") || res.text.includes("Bạn Mẫu Hai"), false, `Leaked student names: ${JSON.stringify(res)}`);
            assert.equal(res.ok, false);
            assert.equal(res.ambiguous, true);
          }
        );

        await sub(
          "FIX-04.3",
          "Multi-paragraph after blank line -> fail-closed, 0 leak",
          () => {
            const text = [
              "📝 NHIỆM VỤ KHI VỀ NHÀ:",
              "+ Hoàn thiện trò chơi trên Scratch.",
              "",
              "Phụ huynh lưu ý nhắc Bạn Mẫu Một và Bạn Mẫu Hai nộp bài cũ.",
            ].join("\n");
            const res = (zaloRichMod.extractZaloNewHomeworkOnly as any)(text, rosterOpts);
            assert.equal(res.text.includes("Bạn Mẫu Một"), false, `Leaked paragraph after blank line: ${JSON.stringify(res)}`);
            assert.equal(res.ok, false);
            assert.equal(res.ambiguous, true);
          }
        );

        await sub(
          "FIX-04.4",
          "Common-word collision control (clean prose OK, roster name leak blocked) + homework without deadline OK",
          () => {
            const cleanCommon = [
              "📝 NHIỆM VỤ KHI VỀ NHÀ:",
              "+ Kiểm tra lại để sản phẩm đạt yêu cầu, đảm bảo chạy mượt và minh họa rõ ràng.",
              "⏰ Hạn nộp: Thứ Bảy, ngày 21/03/2026",
            ].join("\n");
            const rClean = (zaloRichMod.extractZaloNewHomeworkOnly as any)(cleanCommon, rosterOpts);
            assert.equal(rClean.ok, true, `False-positive on common Vietnamese words: ${JSON.stringify(rClean)}`);

            const noDeadline = [
              "📝 NHIỆM VỤ KHI VỀ NHÀ:",
              "+ Hoàn thiện sản phẩm cuối khóa theo góp ý của thầy.",
              "💖 Em xin cảm ơn Quý phụ huynh!",
            ].join("\n");
            const rNoDl = (zaloRichMod.extractZaloNewHomeworkOnly as any)(noDeadline, rosterOpts);
            assert.equal(rNoDl.ok, true);
            assert.equal(rNoDl.text.includes("cảm ơn"), false);

            const rosterLeak = [
              "📝 NHIỆM VỤ KHI VỀ NHÀ:",
              "+ Làm tiếp bài thực hành 2.",
              "- Quốc Bảo, Thành Đạt chưa gửi bài.",
            ].join("\n");
            const rLeak = (zaloRichMod.extractZaloNewHomeworkOnly as any)(rosterLeak, rosterOpts);
            assert.equal(rLeak.text.includes("Quốc Bảo") || rLeak.text.includes("Thành Đạt"), false, `Leaked roster names: ${JSON.stringify(rLeak)}`);
            assert.equal(rLeak.ok, false);
            assert.equal(rLeak.ambiguous, true);
          }
        );

        // Real JSX `/session-comments/page.tsx` mounting helper
        const pagePath = path.resolve(repoRoot, "src/app/session-comments/page.tsx");
        const pageSource = fs.readFileSync(pagePath, "utf8").replaceAll("\r\n", "\n");
        const marker = '\n  return (\n    <div className="space-y-6">';
        assert.ok(pageSource.includes(marker));

        const instrumented = pageSource.replace(
          marker,
          `\n  (globalThis as any).__scApi4 = {
    zaloBroadcastText, setZaloBroadcastText,
    isZaloManuallyEdited, setIsZaloManuallyEdited,
    pendingZaloExtractReview, setPendingZaloExtractReview,
  };\n${marker}`
        );
        const transpiled: string = esbuild.transformSync(instrumented, {
          loader: "tsx",
          jsx: "transform",
          format: "cjs",
          target: "es2022",
          sourcefile: "page.tsx",
        }).code;

        const mountPage = async (initialStorage: Record<string, string> = {}) => {
          const slots: any[] = [];
          const effects: any[] = [];
          let cursor = 0;
          let dirty = true;
          let pendingEffects: Array<() => void> = [];
          let lastTree: VNode | null = null;
          const copiedHistory: string[] = [];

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
              if (
                !effects[i] ||
                !deps ||
                deps.some((v: any, j: number) => !Object.is(v, effects[i][j]))
              ) {
                effects[i] = deps;
                pendingEffects.push(fn);
              }
            },
          };

          const lucideProxy = new Proxy(
            {},
            {
              get: (_t, prop: string) => (props: any) =>
                createVElement("svg", { ...props, "data-icon": String(prop) }),
            }
          );
          const moduleRegistry: Record<string, any> = {
            react: { __esModule: true, default: ReactStub, ...ReactStub },
            "next/link": {
              __esModule: true,
              default: (p: any) => createVElement("a", p, ...(p?.children || [])),
            },
            "lucide-react": lucideProxy,
            "@/components/class-picker": {
              ClassPicker: (p: any) =>
                createVElement("div", { "data-testid": "class-picker-stub", ...p }),
            },
            "@/components/syllabus-qr-modal": { SyllabusQrModal: () => null },
            "@/components/student-progress-drawer": { StudentProgressDrawer: () => null },
            "@/lib/lms/lms-class-url": lmsClassUrlMod,
            "@/lib/zalo/zalo-summary": zaloSumMod,
            "@/lib/zalo/zalo-rich-text": zaloRichMod,
            "@/lib/curriculum/course-progression": courseProgMod,
            "@/lib/comments/comment-qc-guard": qcGuardMod,
            "@/lib/quick-tags": quickTagMod,
            "@/lib/checkpoint/checkpoint-competency": cpCompMod,
            "@/lib/report-card/homework-completion-helpers": hwCompMod,
          };

          const modObj: any = { exports: {} };
          const sandbox: any = {
            exports: modObj.exports,
            module: modObj,
            require: (id: string) => {
              if (id in moduleRegistry) return moduleRegistry[id];
              throw new Error(`Unexpected require: ${id}`);
            },
            React: ReactStub,
            window: { localStorage: createMockStorage(initialStorage), location: { search: "" } },
            document: {},
            navigator: {
              clipboard: {
                writeText: async (t: string) => {
                  copiedHistory.push(t);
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
                      {
                        sessionId: "VT-JSB15_SESS_2",
                        sessionNumber: 2,
                        topic: "CSS Cơ bản",
                        date: "17/03/2026",
                      },
                    ],
                    students: [
                      { studentId: "Z4_S1", classId: "VT-JSB15", fullName: "Phạm Mẫu Một", isActive: 1 },
                      { studentId: "Z4_S2", classId: "VT-JSB15", fullName: "Hoàng Mẫu Hai", isActive: 1 },
                    ],
                    feedbacks: [],
                    quickTags: [],
                    syllabusList: jsonConfigMod.getCoursesSyllabus(),
                    classSyllabusOverrides: {},
                    syllabusPendingVerification: false,
                    matchedCourseResolution: {
                      status: "MATCHED",
                      isLego: false,
                      courseCode: "JSB",
                      candidateCourseCodes: [],
                    },
                    runningClasses: [{ classCode: "VT-JSB15", status: "Running" }],
                  },
                });
              }
              return Response.json({ success: true, data: {} });
            },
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
          return { flush, getTree: () => lastTree, getApi: () => sandbox.__scApi4, copiedHistory };
        };

        const editedValidText = [
          "@All Tổng kết buổi 2",
          "📝 NHIỆM VỤ KHI VỀ NHÀ:",
          "+ Ôn lại CSS Grid và Flexbox.",
          "⏰ Hạn nộp: Thứ Ba, ngày 24/03/2026",
        ].join("\n");

        await sub(
          "FIX-04.5",
          "JSX /session-comments: unmodified direct copy OK; manual edit opens review bar with explicit new_homework confirm button",
          async () => {
            const m1 = await mountPage();
            findByTestId(m1.getTree(), "copy-zalo-menu-toggle")!.props.onClick();
            await m1.flush();
            await findByTestId(m1.getTree(), "copy-zalo-homework-only-btn")!.props.onClick();
            await m1.flush();
            assert.equal(m1.copiedHistory.length, 1);
            assert.ok(m1.copiedHistory[0].includes("NHIỆM VỤ KHI VỀ NHÀ"));

            const ta = findAllNodes(
              m1.getTree(),
              (n) =>
                n.type === "textarea" &&
                typeof n.props?.onChange === "function" &&
                n.props?.value === m1.getApi().zaloBroadcastText
            )[0];
            assert.ok(ta, "Zalo broadcast textarea not found");
            ta.props.onChange({ target: { value: editedValidText } });
            await m1.flush();

            m1.copiedHistory.length = 0;
            findByTestId(m1.getTree(), "copy-zalo-menu-toggle")!.props.onClick();
            await m1.flush();
            await findByTestId(m1.getTree(), "copy-zalo-homework-only-btn")!.props.onClick();
            await m1.flush();

            assert.equal(
              m1.copiedHistory.length,
              0,
              "Manually edited Zalo text silently auto-copied instead of opening review confirmation!"
            );
            const bar = findByTestId(m1.getTree(), "zalo-extract-review-bar");
            assert.ok(bar, "Review bar did not open for manually edited Zalo homework");
            const confirmBtns = findAllNodes(
              bar,
              (n) =>
                n.type === "button" &&
                typeof n.props?.onClick === "function" &&
                /xác nhận|copy/i.test(getTextContent(n)) &&
                !/✕/.test(getTextContent(n))
            );
            assert.ok(confirmBtns.length >= 1, "Review bar missing explicit confirm button for new_homework!");
            await confirmBtns[0].props.onClick();
            await m1.flush();
            assert.equal(m1.copiedHistory.length, 1);
            assert.ok(m1.copiedHistory[0].includes("Ôn lại CSS Grid"));
          }
        );

        await sub(
          "FIX-04.6",
          "JSX /session-comments: subsequent edit invalidates review bar; restored manual draft requires confirmation",
          async () => {
            const m2 = await mountPage({
              "mindx_zalo_draft_v1_VT-JSB15_VT-JSB15_SESS_2": JSON.stringify({
                broadcastText: editedValidText,
                part2Text: "",
                isManuallyEdited: true,
              }),
            });
            assert.equal(m2.getApi().isZaloManuallyEdited, true);
            findByTestId(m2.getTree(), "copy-zalo-menu-toggle")!.props.onClick();
            await m2.flush();
            await findByTestId(m2.getTree(), "copy-zalo-homework-only-btn")!.props.onClick();
            await m2.flush();

            assert.equal(
              m2.copiedHistory.length,
              0,
              "Restored manual draft silently auto-copied instead of requiring review!"
            );
            assert.ok(
              findByTestId(m2.getTree(), "zalo-extract-review-bar"),
              "Restored manual draft did not open review bar"
            );

            // Now type into textarea -> MUST invalidate/dismiss review bar immediately!
            const ta = findAllNodes(
              m2.getTree(),
              (n) =>
                n.type === "textarea" &&
                typeof n.props?.onChange === "function" &&
                n.props?.value === m2.getApi().zaloBroadcastText
            )[0];
            ta.props.onChange({ target: { value: `${editedValidText}\nSửa thêm` } });
            await m2.flush();
            assert.equal(
              findByTestId(m2.getTree(), "zalo-extract-review-bar"),
              undefined,
              "Editing Zalo text did NOT invalidate pendingZaloExtractReview!"
            );
          }
        );

        await sub(
          "FIX-04.7",
          "R1[P2-4] JSX /session-comments: Zalo section toggle buttons (part3/spck/general) clear pendingZaloExtractReview immediately",
          async () => {
            const m3 = await mountPage({
              "mindx_zalo_draft_v1_VT-JSB15_VT-JSB15_SESS_2": JSON.stringify({
                broadcastText: editedValidText,
                part2Text: "",
                isManuallyEdited: true,
              }),
            });
            for (const btnId of ["toggle-zalo-part3-btn", "toggle-zalo-spck-btn"]) {
              // Ensure manual text and open review bar
              const ta = findAllNodes(
                m3.getTree(),
                (n) =>
                  n.type === "textarea" &&
                  typeof n.props?.onChange === "function" &&
                  n.props?.value === m3.getApi().zaloBroadcastText
              )[0];
              ta.props.onChange({ target: { value: editedValidText } });
              await m3.flush();
              findByTestId(m3.getTree(), "copy-zalo-menu-toggle")!.props.onClick();
              await m3.flush();
              await findByTestId(m3.getTree(), "copy-zalo-homework-only-btn")!.props.onClick();
              await m3.flush();
              assert.ok(
                findByTestId(m3.getTree(), "zalo-extract-review-bar"),
                `Review bar should be open before clicking ${btnId}`
              );
              const toggleBtn = findByTestId(m3.getTree(), btnId);
              assert.ok(toggleBtn, `Button ${btnId} not found`);
              toggleBtn!.props.onClick();
              await m3.flush();
              assert.equal(
                findByTestId(m3.getTree(), "zalo-extract-review-bar"),
                undefined,
                `Clicking ${btnId} left stale zalo-extract-review-bar open!`
              );
            }
          }
        );

        await sub(
          "FIX-04.8",
          "A06: Reminder/old-homework lines with single-word roster names blocked (same-line & split-line) while Vietnamese prose controls pass",
          () => {
            const a06Roster = {
              classRosterNames: [
                "Nguyễn Minh Anh",
                "Trần Gia Huy",
                "Phạm Bình An",
                "Lê Đức Minh",
                "Lê Minh Quý",
              ],
            };

            const mustBlockCases: Array<[string, string]> = [
              [
                "same-line Nhắc Anh và Huy",
                [
                  "📝 NHIỆM VỤ KHI VỀ NHÀ:",
                  "+ Làm đủ các bài.",
                  "Nhắc Anh và Huy hoàn thành nốt phần tuần trước.",
                ].join("\n"),
              ],
              [
                "split-line Nhắc Anh và Huy / hoàn thành nốt phần tuần trước",
                [
                  "📝 NHIỆM VỤ KHI VỀ NHÀ:",
                  "+ Làm đủ các bài.",
                  "Nhắc Anh và Huy",
                  "hoàn thành nốt phần tuần trước.",
                ].join("\n"),
              ],
              [
                "split-line Anh và Huy without Nhắc",
                [
                  "📝 NHIỆM VỤ KHI VỀ NHÀ:",
                  "+ Làm đủ các bài.",
                  "Anh và Huy",
                  "hoàn thành nốt phần tuần trước.",
                ].join("\n"),
              ],
              [
                "single name after Nhắc riêng",
                [
                  "📝 NHIỆM VỤ KHI VỀ NHÀ:",
                  "+ Làm đủ các bài.",
                  "Nhắc riêng Huy nộp bù bài buổi trước.",
                ].join("\n"),
              ],
              [
                "comma-separated names with old-homework cue",
                [
                  "📝 NHIỆM VỤ KHI VỀ NHÀ:",
                  "+ Làm đủ các bài.",
                  "Anh, Huy bổ sung bài cũ trước buổi sau.",
                ].join("\n"),
              ],
            ];

            for (const [label, text] of mustBlockCases) {
              const r = zaloRichMod.extractZaloNewHomeworkOnly(text, a06Roster);
              assert.equal(r.ok, false, `[A06] Expected block for '${label}', got ok=true (${r.text})`);
              assert.equal(r.ambiguous, true, `[A06] Expected ambiguous=true for '${label}'`);
              assert.equal(r.text, "", `[A06] Blocked '${label}' must return empty extracted text`);
            }

            const mustAllowControls: Array<[string, string]> = [
              [
                "common words hình minh họa / an toàn / bài học / hoàn thành bài tập",
                [
                  "📝 NHIỆM VỤ KHI VỀ NHÀ:",
                  "+ Xem kỹ hình minh họa trong bài học, đảm bảo an toàn thiết bị và hoàn thành bài tập đúng yêu cầu.",
                  "⏰ Hạn nộp: Thứ Bảy, ngày 21/03/2026",
                ].join("\n"),
              ],
              [
                "generic parent reminder with common lowercase prose",
                [
                  "📝 NHIỆM VỤ KHI VỀ NHÀ:",
                  "+ Ôn tập bài học và hoàn thành bài tập mới.",
                  "Nhắc ba mẹ cho con xem hình minh họa để đảm bảo an toàn khi thực hành.",
                ].join("\n"),
              ],
              [
                "Nhắc Quý phụ huynh salutation control",
                [
                  "📝 NHIỆM VỤ KHI VỀ NHÀ:",
                  "+ Làm đủ các bài tập mới.",
                  "Nhắc Quý phụ huynh xem lại bài học tuần trước cùng con.",
                ].join("\n"),
              ],
            ];

            for (const [label, text] of mustAllowControls) {
              const r = zaloRichMod.extractZaloNewHomeworkOnly(text, a06Roster);
              assert.equal(
                r.ok,
                true,
                `[A06] False positive on control '${label}': ${JSON.stringify(r)}`
              );
              assert.equal(r.ambiguous, false, `[A06] Control '${label}' must have ambiguous=false`);
            }
          }
        );
      }
    );

    // =========================================================================
    // [FIX-05] Coding BTVN missing row / missing data ("Chưa đủ dữ liệu")
    // =========================================================================
    await runFixGroup(
      "FIX-05",
      "Coding BTVN missing row: fallback 95 preserved, missing->UNKNOWN excluded from denominator, multi-col no duplication, Chromium UI badge+KPI",
      async (sub) => {
        const db = getDb();

        await sub(
          "FIX-05.1",
          "Missing student row in score_matrix_cache WITH verified 95-score homework_submissions -> preserves 95",
          () => {
            const clsA = "VT-HW05A";
            studentRepo.upsert({ studentId: "HW5A_S1", classId: clsA, fullName: "Nguyễn Văn A", isActive: 1 });
            studentRepo.upsert({ studentId: "HW5A_PEER", classId: clsA, fullName: "Trần Peer", isActive: 1 });
            classSessionRepo.upsert({
              classId: clsA,
              className: clsA,
              sessionId: `${clsA}_SESS_1`,
              sessionNumber: 1,
              topic: "Bài 1",
              date: "01/03/2026",
            });
            scoreMatrixRepo.save(clsA, {
              success: true,
              classId: clsA,
              scrapedAt: new Date().toISOString(),
              columns: [{ columnId: "c1", sessionNumber: 1, title: "Homework 1" }],
              rows: [
                {
                  studentId: "HW5A_PEER",
                  cells: { c1: { columnId: "c1", status: "GRADED", score: 80, maxScore: 100 } },
                },
              ],
            });
            db.prepare(
              `INSERT INTO homework_submissions (classId, sessionId, studentId, submissionId, calculatedScore, decision, status, lmsSubmissionStatus)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
            ).run(clsA, `${clsA}_SESS_1`, "HW5A_S1", "sub_hw5a_95", 95, "GRADE", "VERIFIED", "MARKED");

            const prof = progressSvcMod.buildStudentProgressProfile({
              classId: clsA,
              studentId: "HW5A_S1",
              upToSessionNumber: 1,
            });
            assert.equal(prof.timeline[0]?.btvn?.status, "GRADED", `Got ${JSON.stringify(prof.timeline[0]?.btvn)}`);
            assert.equal(prof.timeline[0]?.btvn?.score, 95);
            assert.equal(prof.overview.btvn?.gradedCount, 1);
            assert.equal(prof.overview.btvn?.avgScore100, 95);
            assert.equal(prof.overview.btvn?.submissionRatePct, 100);
            assert.equal(prof.overview.btvn?.notSubmittedCount, 0);
          }
        );

        await sub(
          "FIX-05.2",
          "Missing student row with NO fallback -> UNKNOWN, missingDataCount=1, notSubmittedCount=0, excluded from denominator, AI excerpt reflects it",
          () => {
            const clsB = "VT-HW05B";
            studentRepo.upsert({ studentId: "HW5B_S1", classId: clsB, fullName: "Lê Văn B", isActive: 1 });
            studentRepo.upsert({ studentId: "HW5B_PEER", classId: clsB, fullName: "Trần Peer", isActive: 1 });
            for (let s = 1; s <= 2; s++) {
              classSessionRepo.upsert({
                classId: clsB,
                className: clsB,
                sessionId: `${clsB}_SESS_${s}`,
                sessionNumber: s,
                topic: `Bài ${s}`,
                date: `0${s}/03/2026`,
              });
            }
            scoreMatrixRepo.save(clsB, {
              success: true,
              classId: clsB,
              scrapedAt: new Date().toISOString(),
              columns: [
                { columnId: "b_c1", sessionNumber: 1, title: "Homework 1" },
                { columnId: "b_c2", sessionNumber: 2, title: "Homework 2" },
              ],
              rows: [
                {
                  studentId: "HW5B_PEER",
                  cells: {
                    b_c1: { columnId: "b_c1", status: "GRADED", score: 85, maxScore: 100 },
                    b_c2: { columnId: "b_c2", status: "GRADED", score: 90, maxScore: 100 },
                  },
                },
              ],
            });
            const profB1 = progressSvcMod.buildStudentProgressProfile({
              classId: clsB,
              studentId: "HW5B_S1",
              upToSessionNumber: 1,
            });
            assert.equal((profB1.timeline[0]?.btvn as any)?.status, "UNKNOWN", `Got ${JSON.stringify(profB1.timeline[0]?.btvn)}`);
            assert.equal((profB1.overview.btvn as any)?.missingDataCount, 1);
            assert.equal(profB1.overview.btvn?.notSubmittedCount, 0);
            assert.equal(profB1.overview.btvn?.submissionRatePct, null);
            // With 0 attendance & UNKNOWN BTVN, FIX-07 must keep AI disabled and excerpt empty
            assert.equal(profB1.canAnalyzeAi, false);
            assert.equal(profB1.previewExcerpt, "");

            // Once real session attendance exists (canAnalyzeAi=true), missing BTVN row stays UNKNOWN
            // and the generated AI excerpt must explicitly report 'Chưa đủ dữ liệu' (never 'Chưa nộp 1')
            classroomSessionLogRepo.upsertBatch([
              { classId: clsB, sessionNumber: 1, studentId: "HW5B_S1", attendanceStatus: "PRESENT", stars: 1, medals: 0 },
            ]);
            const profB1Attended = progressSvcMod.buildStudentProgressProfile({
              classId: clsB,
              studentId: "HW5B_S1",
              upToSessionNumber: 1,
            });
            assert.equal(profB1Attended.canAnalyzeAi, true);
            assert.equal((profB1Attended.timeline[0]?.btvn as any)?.status, "UNKNOWN");
            assert.equal((profB1Attended.overview.btvn as any)?.missingDataCount, 1);
            assert.equal(profB1Attended.overview.btvn?.notSubmittedCount, 0);
            assert.equal(profB1Attended.overview.btvn?.submissionRatePct, null);
            assert.ok(
              /chưa đủ dữ liệu/i.test(profB1Attended.previewExcerpt),
              `Expected 'Chưa đủ dữ liệu' in excerpt, got: ${profB1Attended.previewExcerpt}`
            );
            assert.equal(/chưa nộp\s+1/i.test(profB1Attended.previewExcerpt), false);

            db.prepare(
              `INSERT INTO homework_submissions (classId, sessionId, studentId, submissionId, calculatedScore, decision, status, lmsSubmissionStatus)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
            ).run(clsB, `${clsB}_SESS_2`, "HW5B_S1", "sub_hw5b_80", 80, "GRADE", "VERIFIED", "MARKED");
            const profB2 = progressSvcMod.buildStudentProgressProfile({
              classId: clsB,
              studentId: "HW5B_S1",
              upToSessionNumber: 2,
            });
            assert.equal((profB2.overview.btvn as any)?.missingDataCount, 1);
            assert.equal(profB2.overview.btvn?.gradedCount, 1);
            assert.equal(profB2.overview.btvn?.notSubmittedCount, 0);
            assert.equal(profB2.overview.btvn?.submissionRatePct, 100);
            assert.ok(
              /chưa đủ dữ liệu/i.test(profB2.previewExcerpt),
              `Expected 'Chưa đủ dữ liệu' in profB2 excerpt, got: ${profB2.previewExcerpt}`
            );
            assert.equal(/chưa nộp\s+1/i.test(profB2.previewExcerpt), false);
          }
        );

        await sub(
          "FIX-05.3",
          "Multi-column BTVN in same session with missing student row -> no duplication onto 2 columns, unmatched marked UNKNOWN",
          () => {
            const clsC = "VT-HW05C";
            studentRepo.upsert({ studentId: "HW5C_S1", classId: clsC, fullName: "Phạm Văn C", isActive: 1 });
            studentRepo.upsert({ studentId: "HW5C_PEER", classId: clsC, fullName: "Trần Peer", isActive: 1 });
            classSessionRepo.upsert({
              classId: clsC,
              className: clsC,
              sessionId: `${clsC}_SESS_1`,
              sessionNumber: 1,
              topic: "Bài 1",
              date: "01/03/2026",
            });
            scoreMatrixRepo.save(clsC, {
              success: true,
              classId: clsC,
              scrapedAt: new Date().toISOString(),
              columns: [
                { columnId: "c1_part1", sessionNumber: 1, title: "Homework 1A" },
                { columnId: "c1_part2", sessionNumber: 1, title: "Homework 1B" },
              ],
              rows: [
                {
                  studentId: "HW5C_PEER",
                  cells: {
                    c1_part1: { columnId: "c1_part1", status: "GRADED", score: 85, maxScore: 100 },
                    c1_part2: { columnId: "c1_part2", status: "GRADED", score: 90, maxScore: 100 },
                  },
                },
              ],
            });
            db.prepare(
              `INSERT INTO homework_submissions (classId, sessionId, studentId, submissionId, calculatedScore, decision, status, lmsSubmissionStatus)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
            ).run(clsC, `${clsC}_SESS_1`, "HW5C_S1", "sub_hw5c_single", 95, "GRADE", "VERIFIED", "MARKED");

            const profC = progressSvcMod.buildStudentProgressProfile({
              classId: clsC,
              studentId: "HW5C_S1",
              upToSessionNumber: 1,
            });
            assert.ok((profC.overview.btvn?.gradedCount ?? 99) <= 1);
            assert.ok(
              ((profC.overview.btvn as any)?.missingDataCount ?? 0) >= 1,
              `Expected missingDataCount>=1, got ${JSON.stringify(profC.overview.btvn)}`
            );
            assert.equal(profC.overview.btvn?.notSubmittedCount, 0);
          }
        );

        await sub(
          "FIX-05.4",
          "Controls: real score 0, SUBMITTED_UNGRADED, REDO, explicit NOT_SUBMITTED + scoreMatrixRepo.save rejects missing cell/status",
          () => {
            const clsD = "VT-HW05D";
            studentRepo.upsert({ studentId: "HW5D_S1", classId: clsD, fullName: "Hoàng Văn D", isActive: 1 });
            for (let s = 1; s <= 4; s++) {
              classSessionRepo.upsert({
                classId: clsD,
                className: clsD,
                sessionId: `${clsD}_SESS_${s}`,
                sessionNumber: s,
                topic: `Bài ${s}`,
                date: `0${s}/03/2026`,
              });
            }
            scoreMatrixRepo.save(clsD, {
              success: true,
              classId: clsD,
              scrapedAt: new Date().toISOString(),
              columns: [
                { columnId: "d1", sessionNumber: 1, title: "HW 1" },
                { columnId: "d2", sessionNumber: 2, title: "HW 2" },
                { columnId: "d3", sessionNumber: 3, title: "HW 3" },
                { columnId: "d4", sessionNumber: 4, title: "HW 4" },
              ],
              rows: [
                {
                  studentId: "HW5D_S1",
                  cells: {
                    d1: { columnId: "d1", status: "GRADED", score: 0, maxScore: 100 },
                    d2: { columnId: "d2", status: "SUBMITTED_UNGRADED", score: null, maxScore: 100 },
                    d3: { columnId: "d3", status: "REDO_REQUESTED", score: null, maxScore: 100 },
                    d4: { columnId: "d4", status: "NOT_SUBMITTED", score: null, maxScore: 100 },
                  },
                },
              ],
            });
            const profD = progressSvcMod.buildStudentProgressProfile({
              classId: clsD,
              studentId: "HW5D_S1",
              upToSessionNumber: 4,
            });
            assert.equal(profD.overview.btvn?.gradedCount, 1);
            assert.equal(profD.overview.btvn?.avgScore100, 0);
            assert.equal(profD.overview.btvn?.submittedUngradedCount, 1);
            assert.equal(profD.overview.btvn?.redoCount, 1);
            assert.equal(profD.overview.btvn?.notSubmittedCount, 1);
            assert.equal(profD.overview.btvn?.submissionRatePct, 75);

            assert.throws(() =>
              scoreMatrixRepo.save(clsD, {
                success: true,
                classId: clsD,
                scrapedAt: new Date().toISOString(),
                columns: [{ columnId: "x1", sessionNumber: 1, title: "HW 1" }],
                rows: [{ studentId: "HW5D_S1", cells: {} }],
              })
            );
            assert.throws(() =>
              scoreMatrixRepo.save(clsD, {
                success: true,
                classId: clsD,
                scrapedAt: new Date().toISOString(),
                columns: [{ columnId: "x1", sessionNumber: 1, title: "HW 1" }],
                rows: [
                  {
                    studentId: "HW5D_S1",
                    cells: { x1: { columnId: "x1", score: null, maxScore: 100 } as any },
                  },
                ],
              })
            );
          }
        );

        await sub(
          "FIX-05.5",
          "Chromium StudentProgressDrawer: UNKNOWN BTVN renders 'Chưa đủ dữ liệu' badge & honest KPI card",
          async () => {
            const ctx5 = await browser!.newContext({ viewport: { width: 1280, height: 800 } });
            const page5 = await ctx5.newPage();
            try {
              await page5.route("**/api/student-progress?*", async (route) => {
                await route.fulfill({
                  status: 200,
                  contentType: "application/json",
                  body: JSON.stringify(
                    makeMockProgressPayload({
                      classId: "VT-HW05B",
                      studentId: "HW5B_S1",
                      studentName: "Lê Văn B",
                      upToSessionNumber: 1,
                      stars: 2,
                      excerpt: "BTVN: Chưa đủ dữ liệu",
                      btvnSession: { status: "UNKNOWN", score: null, maxScore: 100, title: "Homework 1" },
                      btvnOverview: {
                        assignedCount: 1,
                        gradedCount: 0,
                        submittedUngradedCount: 0,
                        notSubmittedCount: 0,
                        redoCount: 0,
                        missingDataCount: 1,
                        avgScore100: null,
                        submissionRatePct: null,
                      },
                    })
                  ),
                });
              });
              await page5.goto(drawerServer!.url, { waitUntil: "domcontentloaded" });
              await page5.waitForFunction(() => Boolean((window as any).__harnessReady));
              await page5.evaluate(() => {
                (window as any).__setDrawerProps({
                  open: true,
                  classId: "VT-HW05B",
                  studentId: "HW5B_S1",
                  studentName: "Lê Văn B",
                  upToSessionNumber: 1,
                });
              });
              await page5.waitForSelector('[data-testid="student-progress-kpi-btvn-cp"]');
              const fullText = (await page5.textContent('[data-testid="student-progress-drawer"]')) || "";
              const kpiText = (await page5.textContent('[data-testid="student-progress-kpi-btvn-cp"]')) || "";
              assert.ok(/chưa đủ dữ liệu/i.test(fullText), `Session badge did not render 'Chưa đủ dữ liệu'`);
              assert.equal(/BTVN:\s*✕\s*Chưa nộp/i.test(fullText), false, `UNKNOWN BTVN fell through to 'BTVN: ✕ Chưa nộp'!`);
              assert.equal(kpiText.includes("0/1 nộp") || kpiText.includes("Chưa giao BTVN"), false, `KPI misreported UNKNOWN BTVN: '${kpiText}'`);
            } finally {
              await ctx5.close();
            }
          }
        );

        await sub(
          "FIX-05.6",
          "R1[P2-1] Real ClassReportCardLmsSnapshot (stu.btvnScores + snap.btvnSessions + studentUid) fallback restores 88 score & keeps null-score UNKNOWN",
          () => {
            const clsRc = "VT-HW05RC";
            studentRepo.upsert({
              studentId: "HW5RC_S1",
              lmsStudentId: "UID_HW5RC_S1",
              classId: clsRc,
              fullName: "Đặng Minh Khôi",
              isActive: 1,
            });
            studentRepo.upsert({
              studentId: "HW5RC_PEER",
              classId: clsRc,
              fullName: "Trần Peer",
              isActive: 1,
            });
            for (let s = 1; s <= 2; s++) {
              classSessionRepo.upsert({
                classId: clsRc,
                className: clsRc,
                sessionId: `${clsRc}_SESS_${s}`,
                sessionNumber: s,
                topic: `Bài ${s}`,
                date: `0${s}/03/2026`,
              });
            }
            scoreMatrixRepo.save(clsRc, {
              success: true,
              classId: clsRc,
              scrapedAt: new Date().toISOString(),
              columns: [
                { columnId: "rc_c1", sessionNumber: 1, title: "Homework 1" },
                { columnId: "rc_c2", sessionNumber: 2, title: "Homework 2" },
              ],
              rows: [
                {
                  studentId: "HW5RC_PEER",
                  cells: {
                    rc_c1: { columnId: "rc_c1", status: "GRADED", score: 80, maxScore: 100 },
                    rc_c2: { columnId: "rc_c2", status: "GRADED", score: 90, maxScore: 100 },
                  },
                },
              ],
            });
            reportCardRepo.saveLmsSnapshot(clsRc, {
              classId: clsRc,
              classCode: clsRc,
              isRobotics: false,
              scrapedAt: new Date().toISOString(),
              btvnSessions: [
                {
                  sessionNumber: 1,
                  title: "Homework 1",
                  hasTheory: true,
                  hasPractice: false,
                  practiceTaskCount: 0,
                  maxTheoryScore: 100,
                  maxPracticeScore: 100,
                },
                {
                  sessionNumber: 2,
                  title: "Homework 2",
                  hasTheory: true,
                  hasPractice: false,
                  practiceTaskCount: 0,
                  maxTheoryScore: 100,
                  maxPracticeScore: 100,
                },
              ],
              students: [
                {
                  studentId: "OTHER_LOCAL_ID",
                  studentUid: "UID_HW5RC_S1",
                  fullName: "Đặng Minh Khôi",
                  isActive: true,
                  btvnScores: {
                    1: { sessionNumber: 1, theoryRaw: 88, theoryMax: 100, practiceRaw: null, practiceMax: 100 },
                    2: { sessionNumber: 2, theoryRaw: null, theoryMax: 100, practiceRaw: null, practiceMax: 100 },
                  },
                  stageScores: {
                    cp1Theory: null, cp1Practice: null, cp1Competency: null,
                    cp2Theory: null, cp2Practice: null, cp2Competency: null,
                    finalProduct: null, finalCompetency: null,
                  },
                },
              ],
            });

            const profRc = progressSvcMod.buildStudentProgressProfile({
              classId: clsRc,
              studentId: "HW5RC_S1",
              upToSessionNumber: 2,
            });
            assert.equal(profRc.timeline[0]?.btvn?.status, "GRADED", `Expected GRADED from btvnScores, got ${JSON.stringify(profRc.timeline[0]?.btvn)}`);
            assert.equal(profRc.timeline[0]?.btvn?.score, 88);
            assert.equal(profRc.timeline[1]?.btvn?.status, "UNKNOWN", `Null btvnScores must stay UNKNOWN, got ${JSON.stringify(profRc.timeline[1]?.btvn)}`);
            assert.equal(profRc.overview.btvn?.gradedCount, 1);
            assert.equal(profRc.overview.btvn?.missingDataCount, 1);
            assert.equal(profRc.overview.btvn?.notSubmittedCount, 0);
            assert.equal(profRc.overview.btvn?.avgScore100, 88);
            assert.equal(profRc.overview.btvn?.submissionRatePct, 100);
          }
        );
      }
    );

    // =========================================================================
    // [FIX-06] AI Prior Memory output guard
    // =========================================================================
    await runFixGroup(
      "FIX-06",
      "AI Prior Memory output guard (4 variants + past recall across 3 bullets & 3 paths + count-swapping)",
      async (sub) => {
        await sub(
          "FIX-06.1",
          "Unit matrix: 4 phrasing variants + past recall across ALL 3 bullets -> ALL 15 blocked",
          () => {
            const variants: Array<[string, string]> = [
              ["chưa tập trung", "Hôm nay con vẫn chưa tập trung nghe giảng."],
              ["chưa thực sự tập trung", "Hôm nay con chưa thực sự tập trung trong giờ học."],
              ["không tập trung", "Hôm nay con không tập trung khi làm bài."],
              ["chưa chú ý", "Hôm nay con chưa chú ý theo dõi hướng dẫn."],
              ["past recall", "Con từng bị nhắc vì chưa tập trung ở buổi trước."],
            ];
            const missed: string[] = [];
            for (const [label, sentence] of variants) {
              const bullets: Array<[string, string]> = [
                [
                  "Điểm mạnh",
                  `- **Điểm mạnh của học viên:** Con hoàn thành bài tập tốt. ${sentence}\n\n- **Điểm cần cải thiện:** Cần rèn tốc độ gõ phím.\n\n- **Lời khuyên:** Ba mẹ đồng hành cùng con ôn bài.`,
                ],
                [
                  "Điểm cần cải thiện",
                  `- **Điểm mạnh của học viên:** Con hoàn thành bài tập tốt.\n\n- **Điểm cần cải thiện:** ${sentence}\n\n- **Lời khuyên:** Ba mẹ đồng hành cùng con ôn bài.`,
                ],
                [
                  "Lời khuyên",
                  `- **Điểm mạnh của học viên:** Con hoàn thành bài tập tốt.\n\n- **Điểm cần cải thiện:** Cần rèn tốc độ gõ phím.\n\n- **Lời khuyên:** Ba mẹ lưu ý nhé, ${sentence}`,
                ],
              ];
              for (const [bName, commentText] of bullets) {
                const res = qcGuardMod.validateMemoryCommentAgainstTodayEvidence({
                  commentText,
                  todayRecordedIssues: [],
                  todayQuickTags: ["✅ Tiếp thu tốt"],
                  todayTeacherNote: "Con hoàn thành bài tập đúng yêu cầu.",
                  priorIssueCategories: ["khong_chu_y"],
                  priorIssueCounts: { khong_chu_y: 2 },
                });
                if (res.valid) missed.push(`${label} @ ${bName}`);
              }
            }
            assert.equal(missed.length, 0, `Guard failed to block ${missed.length}/15 cases: ${missed.slice(0, 6).join(", ")}`);
          }
        );

        await sub(
          "FIX-06.2",
          "Count-swapping bug (today: mất tập trung 1 + nói chuyện riêng 2; AI swaps to 2 & 1) -> BLOCKED",
          () => {
            const swapped = [
              "- **Điểm mạnh của học viên:** Con hoàn thành phần cơ bản.",
              "- **Điểm cần cải thiện:** Trong buổi học hôm nay con còn cần chú ý thêm:\n  + Con **mất tập trung 2 lần** khi nghe hướng dẫn.\n  + Con **nói chuyện riêng 1 lần** trong giờ thực hành.",
              "- **Lời khuyên:** Ba mẹ nhắc con giữ tập trung tốt hơn ở buổi sau.",
            ].join("\n\n");
            const res = qcGuardMod.validateMemoryCommentAgainstTodayEvidence({
              commentText: swapped,
              todayRecordedIssues: ["Mất tập trung (1 lần)", "Nói chuyện riêng (2 lần)"],
              todayQuickTags: ["👀 Mất tập trung"],
              todayTeacherNote: "Con mất tập trung 1 lần và nói chuyện riêng 2 lần trong giờ.",
              priorIssueCategories: ["khong_chu_y"],
              priorIssueCounts: { khong_chu_y: 2 },
            });
            assert.equal(res.valid, false, "Swapped counts between two categories were accepted (valid=true)!");
          }
        );

        await sub(
          "FIX-06.3",
          "Controls: positive praise, real today fault, exact matching counts -> ACCEPTED",
          () => {
            const praise = qcGuardMod.validateMemoryCommentAgainstTodayEvidence({
              commentText:
                "- **Điểm mạnh của học viên:** Con tập trung tốt nghe giảng và chủ động hoàn thành bài tập.\n\n- **Điểm cần cải thiện:** Con có thể rèn thêm tốc độ viết mã.\n\n- **Lời khuyên:** Ba mẹ động viên con duy trì phong độ.",
              todayRecordedIssues: [],
              todayQuickTags: ["✅ Tiếp thu tốt"],
              todayTeacherNote: "Con học tốt, hoàn thành đầy đủ bài.",
              priorIssueCategories: ["khong_chu_y"],
              priorIssueCounts: { khong_chu_y: 2 },
            });
            assert.equal(praise.valid, true, `Praise control falsely rejected: ${JSON.stringify(praise)}`);

            const realFault = qcGuardMod.validateMemoryCommentAgainstTodayEvidence({
              commentText:
                "- **Điểm mạnh của học viên:** Con hoàn thành bài cơ bản.\n\n- **Điểm cần cải thiện:** Hôm nay con còn chưa tập trung nghe giảng.\n\n- **Lời khuyên:** Ba mẹ nhắc con chú ý hơn nhé.",
              todayRecordedIssues: ["Mất tập trung"],
              todayQuickTags: ["👀 Mất tập trung"],
              todayTeacherNote: "Hôm nay con mất tập trung khi làm bài.",
              priorIssueCategories: ["khong_chu_y"],
              priorIssueCounts: { khong_chu_y: 2 },
            });
            assert.equal(realFault.valid, true, `Real today fault falsely rejected: ${JSON.stringify(realFault)}`);

            const exactMatch = qcGuardMod.validateMemoryCommentAgainstTodayEvidence({
              commentText:
                "- **Điểm mạnh của học viên:** Con hoàn thành phần cơ bản.\n\n- **Điểm cần cải thiện:** Trong buổi học hôm nay con còn cần chú ý thêm:\n  + Con **mất tập trung 1 lần** khi nghe hướng dẫn.\n  + Con **nói chuyện riêng 2 lần** trong giờ thực hành.\n\n- **Lời khuyên:** Ba mẹ nhắc con giữ tập trung tốt hơn ở buổi sau.",
              todayRecordedIssues: ["Mất tập trung (1 lần)", "Nói chuyện riêng (2 lần)"],
              todayQuickTags: ["👀 Mất tập trung"],
              todayTeacherNote: "Con mất tập trung 1 lần và nói chuyện riêng 2 lần trong giờ.",
              priorIssueCategories: ["khong_chu_y"],
              priorIssueCounts: { khong_chu_y: 2 },
            });
            assert.equal(exactMatch.valid, true, `Exact matching counts falsely rejected: ${JSON.stringify(exactMatch)}`);
          }
        );

        await sub(
          "FIX-06.4",
          "End-to-end ALL 3 generation paths (Batch, Single Regenerate, quick_fix): blocks variants & past recall, preserves SQLite draft",
          async () => {
            const memCls = "VT-MEM06";
            const s5Id = `${memCls}_SESS_5`;
            const s6Id = `${memCls}_SESS_6`;
            studentRepo.upsert({ studentId: "M6_S1", classId: memCls, fullName: "Phạm Bảo Châu", isActive: 1 });
            classSessionRepo.upsert({ classId: memCls, className: memCls, sessionId: s5Id, sessionNumber: 5, topic: "Vòng lặp", date: "05/03/2026" });
            classSessionRepo.upsert({ classId: memCls, className: memCls, sessionId: s6Id, sessionNumber: 6, topic: "Hàm Python", date: "12/03/2026" });
            sessionFeedbackRepo.upsert({
              classId: memCls,
              sessionId: s5Id,
              studentId: "M6_S1",
              attendanceStatus: "PRESENT",
              teacherNote: "Mất tập trung (2 lần)",
              finalText:
                "- **Điểm mạnh của học viên:** Con hiểu ý tưởng bài tập.\n\n- **Điểm cần cải thiện:** Trong buổi học con còn **mất tập trung 2 lần**.\n\n- **Lời khuyên:** Ba mẹ nhắc con tập trung hơn.",
              status: "VERIFIED",
            });

            const baselineDraft =
              "- **Điểm mạnh của học viên:** Con hoàn thành bài tập Python tốt.\n\n- **Điểm cần cải thiện:** Cần đặt tên biến rõ hơn.\n\n- **Lời khuyên:** Ba mẹ đồng hành cùng con ôn bài.";
            const seedDraft = (text = baselineDraft) => {
              sessionFeedbackRepo.upsert({
                classId: memCls,
                sessionId: s6Id,
                studentId: "M6_S1",
                attendanceStatus: "PRESENT",
                quickTagsJson: JSON.stringify(["✅ Tiếp thu tốt"]),
                teacherNote: "Con hoàn thành bài tập Python đúng yêu cầu, tiếp thu tốt.",
                finalText: text,
                status: "DRAFT",
              });
            };

            const pathFailures: string[] = [];
            for (const [label, badSentence] of [
              ["chưa tập trung", "Hôm nay con vẫn chưa tập trung nghe giảng."],
              ["chưa thực sự tập trung", "Hôm nay con chưa thực sự tập trung trong giờ học."],
              ["không tập trung", "Hôm nay con không tập trung khi làm bài."],
              ["chưa chú ý", "Hôm nay con chưa chú ý theo dõi hướng dẫn."],
              ["past recall", "Con từng bị nhắc vì chưa tập trung ở buổi trước."],
            ] as const) {
              const badPayload = {
                anonymousId: "STUDENT_01",
                strengths: "Con hoàn thành bài tập Python đúng yêu cầu.",
                improvements: badSentence,
                actionPlan: "Ba mẹ nhắc con chú ý hơn nhé.",
                formattedFullComment: `- **Điểm mạnh của học viên:** Con hoàn thành bài tập Python đúng yêu cầu.\n\n- **Điểm cần cải thiện:** ${badSentence}\n\n- **Lời khuyên:** Ba mẹ nhắc con chú ý hơn nhé.`,
              };

              // Batch
              seedDraft();
              nextGeminiResponder = () => JSON.stringify({ feedbacks: [badPayload] });
              const bRes = await commentGenMod.CommentGenerator.generateBatchComments(
                { classId: memCls, classCode: memCls, sessionId: s6Id, sessionNumber: 6, topic: "Hàm Python", usePriorMemory: true },
                [{ studentId: "M6_S1", fullName: "Phạm Bảo Châu", isActive: true, attendanceStatus: "PRESENT", quickTags: ["✅ Tiếp thu tốt"], quickTagsConfirmedToday: true, teacherNote: "Con hoàn thành bài tập Python đúng yêu cầu, tiếp thu tốt." }]
              );
              if (bRes[0].status !== "FAILED" || !bRes[0].memoryGuardRejected || sessionFeedbackRepo.findOne(memCls, s6Id, "M6_S1")?.finalText !== baselineDraft) {
                pathFailures.push(`BATCH(${label})->status=${bRes[0].status},rejected=${bRes[0].memoryGuardRejected}`);
              }

              // Single regenerate
              seedDraft();
              nextGeminiResponder = () => JSON.stringify({ feedbacks: [badPayload] });
              const sRes = await (
                await generateAiPOST(
                  makeLocalRequest("http://127.0.0.1:3000/api/session-comments/generate-ai", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                      usePriorMemory: true,
                      session: { classId: memCls, classCode: memCls, sessionId: s6Id, sessionNumber: 6, topic: "Hàm Python", usePriorMemory: true },
                      students: [{ studentId: "M6_S1", fullName: "Phạm Bảo Châu", isActive: true, attendanceStatus: "PRESENT", quickTags: ["✅ Tiếp thu tốt"], quickTagsConfirmedToday: true, teacherNote: "Con hoàn thành bài tập Python đúng yêu cầu, tiếp thu tốt." }],
                    }),
                  })
                )
              ).json();
              if (sRes.data?.[0]?.status !== "FAILED" || !sRes.data?.[0]?.memoryGuardRejected || sessionFeedbackRepo.findOne(memCls, s6Id, "M6_S1")?.finalText !== baselineDraft) {
                pathFailures.push(`SINGLE(${label})->status=${sRes.data?.[0]?.status},rejected=${sRes.data?.[0]?.memoryGuardRejected}`);
              }

              // quick_fix
              const draftBeforeQf = "- **Điểm mạnh của học viên:** Con hoàn thành bài tập Python đúng yêu cầu.\n\n- **Điểm cần cải thiện:** Cần ôn thêm hàm.";
              seedDraft(draftBeforeQf);
              const dbRow = sessionFeedbackRepo.findOne(memCls, s6Id, "M6_S1")!;
              const rowVer = (() => {
                try {
                  return JSON.parse(dbRow.versionMetaJson || "{}").rowVer ?? 0;
                } catch {
                  return 0;
                }
              })();
              nextGeminiResponder = () =>
                JSON.stringify({
                  strengths: badPayload.strengths,
                  improvements: badPayload.improvements,
                  actionPlan: badPayload.actionPlan,
                  formattedFullComment: badPayload.formattedFullComment,
                });
              const qfRaw = await generateAiPOST(
                makeLocalRequest("http://127.0.0.1:3000/api/session-comments/generate-ai", {
                  method: "POST",
                  headers: { "Content-Type": "application/json" },
                  body: JSON.stringify({
                    mode: "quick_fix",
                    usePriorMemory: true,
                    session: { classId: memCls, classCode: memCls, sessionId: s6Id, sessionNumber: 6, topic: "Hàm Python", usePriorMemory: true },
                    student: {
                      studentId: "M6_S1",
                      fullName: "Phạm Bảo Châu",
                      isActive: true,
                      attendanceStatus: "PRESENT",
                      quickTags: ["✅ Tiếp thu tốt"],
                      teacherNote: "Con hoàn thành bài tập Python đúng yêu cầu, tiếp thu tốt.",
                      currentCommentText: draftBeforeQf,
                      expectedRowVer: rowVer,
                      status: "DRAFT",
                    },
                  }),
                })
              );
              const qfJson = await qfRaw.json();
              const leakedProposal = JSON.stringify(
                qfJson.proposal ?? qfJson.data ?? qfJson.proposedComment ?? ""
              ).includes(badSentence);
              if (
                qfRaw.status !== 422 ||
                qfJson.rejected !== true ||
                leakedProposal ||
                sessionFeedbackRepo.findOne(memCls, s6Id, "M6_S1")?.finalText !== draftBeforeQf
              ) {
                pathFailures.push(`QUICK_FIX(${label})->http=${qfRaw.status},rejected=${qfJson.rejected},leakedProposal=${leakedProposal}`);
              }
            }
            assert.equal(pathFailures.length, 0, `Generation path failures: ${pathFailures.join("; ")}`);
          }
        );

        await sub(
          "FIX-06.5",
          "R1[P2-2] Additional Vietnamese phrasing variants blocked (thiếu sự tập trung, thiếu chú ý, chưa có sự tập trung, chưa làm xong/thiếu BTVN) + positive controls accepted",
          () => {
            const blockedPhrases = [
              "Hôm nay con còn **thiếu sự tập trung** khi nghe giảng.",
              "Trong giờ con hơi **thiếu chú ý** ở phần thực hành.",
              "Con **chưa có sự tập trung** cần thiết khi làm bài.",
              "Con **chưa làm xong BTVN** trước khi đến lớp.",
              "Con còn **làm thiếu BTVN** của tuần trước.",
              "Con **nộp thiếu bài tập về nhà** theo yêu cầu.",
            ];
            for (const phrase of blockedPhrases) {
              const txt = [
                "- **Điểm mạnh của học viên:** Con hoàn thành bài thực hành đúng yêu cầu.",
                `- **Điểm cần cải thiện:** ${phrase}`,
                "- **Lời khuyên:** Ba mẹ đồng hành cùng con ôn tập đều đặn hơn.",
              ].join("\n\n");
              const res = qcGuardMod.validateMemoryCommentAgainstTodayEvidence({
                commentText: txt,
                todayRecordedIssues: [],
                todayQuickTags: ["✅ Tiếp thu tốt"],
                todayTeacherNote: "Con hoàn thành bài tập đúng yêu cầu.",
                priorIssueCategories: ["khong_chu_y", "chua_btvn"],
                priorIssueCounts: { khong_chu_y: 2, chua_btvn: 1 },
              });
              assert.equal(res.valid, false, `Should block phrasing variant: '${phrase}'`);
            }

            const allowedPhrases = [
              "Hôm nay **con đã tập trung hơn** và hoàn thành bài đúng tiến độ.",
              "Trong giờ **con rất tập trung nghe giảng** và làm bài đầy đủ.",
              "Buổi này **con làm xong BTVN** và chủ động đặt câu hỏi cho thầy.",
            ];
            for (const phrase of allowedPhrases) {
              const txt = [
                `- **Điểm mạnh của học viên:** ${phrase}`,
                "- **Điểm cần cải thiện:** Con rèn thêm kỹ năng kiểm tra lại kết quả trước khi nộp.",
                "- **Lời khuyên:** Ba mẹ động viên con giữ vững tinh thần học tập tích cực.",
              ].join("\n\n");
              const res = qcGuardMod.validateMemoryCommentAgainstTodayEvidence({
                commentText: txt,
                todayRecordedIssues: [],
                todayQuickTags: ["✅ Tiếp thu tốt"],
                todayTeacherNote: "Con học tốt, hoàn thành bài tập đầy đủ.",
                priorIssueCategories: ["khong_chu_y", "chua_btvn"],
                priorIssueCounts: { khong_chu_y: 2, chua_btvn: 1 },
              });
              assert.equal(res.valid, true, `Positive control falsely blocked ('${phrase}'): ${res.reasons.join("; ")}`);
            }
          }
        );

        await sub(
          "FIX-06.6",
          "A03: Inserted-verb & 'phân tán' phrasing variants blocked across 3 bullets & ALL 3 generation paths + overclaim check + praise/negation/today-fault controls",
          async () => {
            const memCls = "VT-MEM06A03";
            const s5Id = `${memCls}_SESS_5`;
            const s6Id = `${memCls}_SESS_6`;
            studentRepo.upsert({ studentId: "M6A3_S1", classId: memCls, fullName: "Trần Minh Khang", isActive: 1 });
            classSessionRepo.upsert({ classId: memCls, className: memCls, sessionId: s5Id, sessionNumber: 5, topic: "Vòng lặp", date: "05/03/2026" });
            classSessionRepo.upsert({ classId: memCls, className: memCls, sessionId: s6Id, sessionNumber: 6, topic: "Hàm Python", date: "12/03/2026" });
            sessionFeedbackRepo.upsert({
              classId: memCls,
              sessionId: s5Id,
              studentId: "M6A3_S1",
              attendanceStatus: "PRESENT",
              teacherNote: "Mất tập trung (2 lần)",
              finalText:
                "- **Điểm mạnh của học viên:** Con hiểu ý tưởng bài tập.\n\n- **Điểm cần cải thiện:** Trong buổi học con còn **mất tập trung 2 lần**.\n\n- **Lời khuyên:** Ba mẹ nhắc con tập trung hơn.",
              status: "VERIFIED",
            });

            const a03Variants: Array<[string, string]> = [
              ["chưa thể tập trung", "Hôm nay con vẫn chưa thể tập trung nghe giảng."],
              ["chưa duy trì được sự tập trung", "Con chưa duy trì được sự tập trung trong giờ học."],
              ["chưa giữ được sự tập trung", "Hôm nay con chưa giữ được sự tập trung khi thực hành."],
              ["bị phân tán", "Con bị phân tán khi nghe giảng."],
            ];

            // 1. Unit check across all 3 bullets
            for (const [label, sentence] of a03Variants) {
              const bullets = [
                `- **Điểm mạnh của học viên:** Con hoàn thành bài tốt. ${sentence}\n\n- **Điểm cần cải thiện:** Rèn thêm tốc độ gõ phím.\n\n- **Lời khuyên:** Ba mẹ đồng hành cùng con.`,
                `- **Điểm mạnh của học viên:** Con hoàn thành bài tốt.\n\n- **Điểm cần cải thiện:** ${sentence}\n\n- **Lời khuyên:** Ba mẹ đồng hành cùng con.`,
                `- **Điểm mạnh của học viên:** Con hoàn thành bài tốt.\n\n- **Điểm cần cải thiện:** Rèn thêm tốc độ gõ phím.\n\n- **Lời khuyên:** Ba mẹ lưu ý nhé, ${sentence}`,
              ];
              for (const txt of bullets) {
                const res = qcGuardMod.validateMemoryCommentAgainstTodayEvidence({
                  commentText: txt,
                  todayRecordedIssues: [],
                  todayQuickTags: ["✅ Tiếp thu tốt"],
                  todayTeacherNote: "Con hoàn thành bài tập đúng yêu cầu.",
                  priorIssueCategories: ["khong_chu_y"],
                  priorIssueCounts: { khong_chu_y: 2 },
                });
                assert.equal(res.valid, false, `[A03] Unit failed to block '${label}': ${txt}`);
              }
            }

            // Overclaim resolution variants must also be blocked when today has no explicit improvement note
            for (const overclaim of [
              "Con không còn bị phân tán khi nghe giảng.",
              "Con đã khắc phục tình trạng chưa duy trì được sự tập trung.",
            ]) {
              const res = qcGuardMod.validateMemoryCommentAgainstTodayEvidence({
                commentText: `- **Điểm mạnh của học viên:** ${overclaim}\n\n- **Điểm cần cải thiện:** Rèn thêm kỹ năng kiểm tra kết quả.\n\n- **Lời khuyên:** Ba mẹ động viên con.`,
                todayRecordedIssues: [],
                todayQuickTags: ["✅ Tiếp thu tốt"],
                todayTeacherNote: "Con hoàn thành bài tập đúng yêu cầu.",
                priorIssueCategories: ["khong_chu_y"],
                priorIssueCounts: { khong_chu_y: 2 },
              });
              assert.equal(res.valid, false, `[A03] Overclaim not blocked: ${overclaim}`);
              assert.ok(res.codes.includes("MEMORY_OVERCLAIM_RESOLVED"), JSON.stringify(res));
            }

            // Positive praise, negated phrasing, and genuine today issue controls MUST remain ACCEPTED
            for (const controlText of [
              "- **Điểm mạnh của học viên:** Con đã tập trung rất tốt và hoàn thành bài đúng hạn.\n\n- **Điểm cần cải thiện:** Cần rèn thêm tốc độ viết lệnh.\n\n- **Lời khuyên:** Ba mẹ động viên con phát huy.",
              "- **Điểm mạnh của học viên:** Con tập trung cao độ, không bị phân tán khi nghe giảng và luôn chú ý lắng nghe.\n\n- **Điểm cần cải thiện:** Cần kiểm tra lại cú pháp trước khi chạy.\n\n- **Lời khuyên:** Ba mẹ nhắc con ôn bài đều đặn.",
            ]) {
              const res = qcGuardMod.validateMemoryCommentAgainstTodayEvidence({
                commentText: controlText,
                todayRecordedIssues: [],
                todayQuickTags: ["✅ Tiếp thu tốt"],
                todayTeacherNote: "Con học tốt, hoàn thành bài đầy đủ.",
                priorIssueCategories: ["khong_chu_y"],
                priorIssueCounts: { khong_chu_y: 2 },
              });
              assert.equal(res.valid, true, `[A03] Control falsely blocked: ${JSON.stringify(res)}`);
            }

            const genuineToday = qcGuardMod.validateMemoryCommentAgainstTodayEvidence({
              commentText:
                "- **Điểm mạnh của học viên:** Con nắm được ý chính bài học.\n\n- **Điểm cần cải thiện:** Con chưa duy trì được sự tập trung trong giờ học và đôi lúc bị phân tán khi nghe giảng.\n\n- **Lời khuyên:** Ba mẹ nhắc con giữ tập trung hơn ở buổi sau.",
              todayRecordedIssues: ["Mất tập trung"],
              todayQuickTags: ["👀 Mất tập trung"],
              todayTeacherNote: "Hôm nay con bị phân tán khi nghe giảng.",
              priorIssueCategories: ["khong_chu_y"],
              priorIssueCounts: { khong_chu_y: 2 },
            });
            assert.equal(genuineToday.valid, true, `[A03] Genuine today issue falsely blocked: ${JSON.stringify(genuineToday)}`);

            // 2. End-to-end ALL 3 generation paths (Batch, Single, quick_fix)
            const baselineDraft =
              "- **Điểm mạnh của học viên:** Con hoàn thành bài tập Python tốt.\n\n- **Điểm cần cải thiện:** Cần đặt tên biến rõ hơn.\n\n- **Lời khuyên:** Ba mẹ đồng hành cùng con ôn bài.";
            const seedDraft = (text = baselineDraft) => {
              sessionFeedbackRepo.upsert({
                classId: memCls,
                sessionId: s6Id,
                studentId: "M6A3_S1",
                attendanceStatus: "PRESENT",
                quickTagsJson: JSON.stringify(["✅ Tiếp thu tốt"]),
                teacherNote: "Con hoàn thành bài tập Python đúng yêu cầu, tiếp thu tốt.",
                finalText: text,
                status: "DRAFT",
              });
            };

            for (const [label, badSentence] of a03Variants) {
              const badPayload = {
                anonymousId: "STUDENT_01",
                strengths: "Con hoàn thành bài tập Python đúng yêu cầu.",
                improvements: badSentence,
                actionPlan: "Ba mẹ đồng hành cùng con ôn bài.",
                formattedFullComment: `- **Điểm mạnh của học viên:** Con hoàn thành bài tập Python đúng yêu cầu.\n\n- **Điểm cần cải thiện:** ${badSentence}\n\n- **Lời khuyên:** Ba mẹ đồng hành cùng con ôn bài.`,
              };

              // Batch
              seedDraft();
              nextGeminiResponder = () => JSON.stringify({ feedbacks: [badPayload] });
              const bRes = await commentGenMod.CommentGenerator.generateBatchComments(
                { classId: memCls, classCode: memCls, sessionId: s6Id, sessionNumber: 6, topic: "Hàm Python", usePriorMemory: true },
                [{ studentId: "M6A3_S1", fullName: "Trần Minh Khang", isActive: true, attendanceStatus: "PRESENT", quickTags: ["✅ Tiếp thu tốt"], quickTagsConfirmedToday: true, teacherNote: "Con hoàn thành bài tập Python đúng yêu cầu, tiếp thu tốt." }]
              );
              assert.equal(bRes[0].status, "FAILED", `[A03] BATCH did not reject '${label}'`);
              assert.equal(bRes[0].memoryGuardRejected, true);
              assert.equal(sessionFeedbackRepo.findOne(memCls, s6Id, "M6A3_S1")?.finalText, baselineDraft);

              // Single regenerate
              seedDraft();
              nextGeminiResponder = () => JSON.stringify({ feedbacks: [badPayload] });
              const sRes = await (
                await generateAiPOST(
                  makeLocalRequest("http://127.0.0.1:3000/api/session-comments/generate-ai", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                      usePriorMemory: true,
                      session: { classId: memCls, classCode: memCls, sessionId: s6Id, sessionNumber: 6, topic: "Hàm Python", usePriorMemory: true },
                      students: [{ studentId: "M6A3_S1", fullName: "Trần Minh Khang", isActive: true, attendanceStatus: "PRESENT", quickTags: ["✅ Tiếp thu tốt"], quickTagsConfirmedToday: true, teacherNote: "Con hoàn thành bài tập Python đúng yêu cầu, tiếp thu tốt." }],
                    }),
                  })
                )
              ).json();
              assert.equal(sRes.data?.[0]?.status, "FAILED", `[A03] SINGLE did not reject '${label}'`);
              assert.equal(sRes.data?.[0]?.memoryGuardRejected, true);
              assert.equal(sessionFeedbackRepo.findOne(memCls, s6Id, "M6A3_S1")?.finalText, baselineDraft);

              // quick_fix
              const draftBeforeQf =
                "- **Điểm mạnh của học viên:** Con hoàn thành bài tập Python đúng yêu cầu.\n\n- **Điểm cần cải thiện:** Cần ôn thêm hàm.";
              seedDraft(draftBeforeQf);
              const dbRow = sessionFeedbackRepo.findOne(memCls, s6Id, "M6A3_S1")!;
              const rowVer = (() => {
                try {
                  return JSON.parse(dbRow.versionMetaJson || "{}").rowVer ?? 0;
                } catch {
                  return 0;
                }
              })();
              nextGeminiResponder = () =>
                JSON.stringify({
                  strengths: badPayload.strengths,
                  improvements: badPayload.improvements,
                  actionPlan: badPayload.actionPlan,
                  formattedFullComment: badPayload.formattedFullComment,
                });
              const qfRaw = await generateAiPOST(
                makeLocalRequest("http://127.0.0.1:3000/api/session-comments/generate-ai", {
                  method: "POST",
                  headers: { "Content-Type": "application/json" },
                  body: JSON.stringify({
                    mode: "quick_fix",
                    usePriorMemory: true,
                    session: { classId: memCls, classCode: memCls, sessionId: s6Id, sessionNumber: 6, topic: "Hàm Python", usePriorMemory: true },
                    student: {
                      studentId: "M6A3_S1",
                      fullName: "Trần Minh Khang",
                      isActive: true,
                      attendanceStatus: "PRESENT",
                      quickTags: ["✅ Tiếp thu tốt"],
                      teacherNote: "Con hoàn thành bài tập Python đúng yêu cầu, tiếp thu tốt.",
                      currentCommentText: draftBeforeQf,
                      expectedRowVer: rowVer,
                      status: "DRAFT",
                    },
                  }),
                })
              );
              const qfJson = await qfRaw.json();
              assert.equal(qfRaw.status, 422, `[A03] QUICK_FIX did not return 422 for '${label}'`);
              assert.equal(qfJson.rejected, true);
              assert.equal(sessionFeedbackRepo.findOne(memCls, s6Id, "M6A3_S1")?.finalText, draftBeforeQf);
            }
          }
        );

        await sub(
          "FIX-06.7",
          "A03: Shared Vietnamese count parser ('hai lần/một lần', '2 lượt/1 lượt', '**hai** lần', '(2 lượt)', 'mười hai lần'=12) across BOTH ends & ALL 3 generation paths + home-practice controls",
          async () => {
            // 1. Direct shared parser checks
            assert.equal(qcGuardMod.parseVietnameseCountToken("1"), 1);
            assert.equal(qcGuardMod.parseVietnameseCountToken("**2**"), 2);
            assert.equal(qcGuardMod.parseVietnameseCountToken("(2)"), 2);
            assert.equal(qcGuardMod.parseVietnameseCountToken("một"), 1);
            assert.equal(qcGuardMod.parseVietnameseCountToken("hai"), 2);
            assert.equal(qcGuardMod.parseVietnameseCountToken("mười"), 10);
            assert.equal(qcGuardMod.parseVietnameseCountToken("mười hai"), 12);
            assert.equal(qcGuardMod.parseVietnameseCountToken("mười lăm"), 15);
            assert.equal(qcGuardMod.parseVietnameseCountToken("hai mươi mốt"), 21);
            assert.equal(qcGuardMod.parseVietnameseCountToken("hai mươi chín"), 29);

            // 2. Unit swaps: Vietnamese word numbers, bold, parens, and `lượt`
            const swappedCases: Array<[string, string]> = [
              [
                "hai lần / một lần",
                "- **Điểm mạnh của học viên:** Con hoàn thành phần cơ bản.\n\n- **Điểm cần cải thiện:** Trong buổi học hôm nay con còn cần chú ý thêm:\n  + Con **mất tập trung hai lần** khi nghe hướng dẫn.\n  + Con **nói chuyện riêng một lần** trong giờ thực hành.\n\n- **Lời khuyên:** Ba mẹ nhắc con giữ tập trung tốt hơn ở buổi sau.",
              ],
              [
                "**hai** lần / **một** lần",
                "- **Điểm mạnh của học viên:** Con hoàn thành phần cơ bản.\n\n- **Điểm cần cải thiện:** Trong buổi học hôm nay con còn cần chú ý thêm:\n  + Con mất tập trung **hai** lần khi nghe hướng dẫn.\n  + Con nói chuyện riêng **một** lần trong giờ thực hành.\n\n- **Lời khuyên:** Ba mẹ nhắc con giữ tập trung tốt hơn ở buổi sau.",
              ],
              [
                "2 lượt / 1 lượt",
                "- **Điểm mạnh của học viên:** Con hoàn thành phần cơ bản.\n\n- **Điểm cần cải thiện:** Trong buổi học hôm nay con còn cần chú ý thêm:\n  + Con **mất tập trung 2 lượt** khi nghe hướng dẫn.\n  + Con **nói chuyện riêng 1 lượt** trong giờ thực hành.\n\n- **Lời khuyên:** Ba mẹ nhắc con giữ tập trung tốt hơn ở buổi sau.",
              ],
              [
                "(2 lượt) / (1 lượt)",
                "- **Điểm mạnh của học viên:** Con hoàn thành phần cơ bản.\n\n- **Điểm cần cải thiện:** Trong buổi học hôm nay con còn cần chú ý thêm:\n  + Mất tập trung (2 lượt).\n  + Nói chuyện riêng (1 lượt).\n\n- **Lời khuyên:** Ba mẹ nhắc con giữ tập trung tốt hơn ở buổi sau.",
              ],
            ];
            for (const [label, commentText] of swappedCases) {
              const res = qcGuardMod.validateMemoryCommentAgainstTodayEvidence({
                commentText,
                todayRecordedIssues: ["Mất tập trung (1 lần)", "Nói chuyện riêng (2 lần)"],
                todayQuickTags: ["👀 Mất tập trung"],
                todayTeacherNote: "Con mất tập trung 1 lần và nói chuyện riêng 2 lần trong giờ.",
                priorIssueCategories: ["khong_chu_y"],
                priorIssueCounts: { khong_chu_y: 2 },
              });
              assert.equal(res.valid, false, `[A03] Swapped count '${label}' MUST be rejected`);
              assert.ok(res.codes.includes("MEMORY_PRIOR_COUNT_LEAK"), JSON.stringify(res));
            }

            // 3. Compound number boundary: "mười hai lần" MUST parse as 12 (NEVER 2!)
            const twelveVsTwo = qcGuardMod.validateMemoryCommentAgainstTodayEvidence({
              commentText:
                "- **Điểm mạnh của học viên:** Con hoàn thành bài cơ bản.\n\n- **Điểm cần cải thiện:** Hôm nay con mất tập trung mười hai lần trong giờ học.\n\n- **Lời khuyên:** Ba mẹ nhắc con tập trung hơn.",
              todayRecordedIssues: ["Mất tập trung (2 lần)"],
              todayQuickTags: ["👀 Mất tập trung"],
              todayTeacherNote: "Con mất tập trung 2 lần.",
            });
            assert.equal(twelveVsTwo.valid, false, "[A03] 'mười hai lần' must parse as 12, NOT 2!");
            assert.ok(twelveVsTwo.codes.includes("MEMORY_PRIOR_COUNT_LEAK"));

            const twelveMatchesTwelve = qcGuardMod.validateMemoryCommentAgainstTodayEvidence({
              commentText:
                "- **Điểm mạnh của học viên:** Con hoàn thành bài cơ bản.\n\n- **Điểm cần cải thiện:** Hôm nay con mất tập trung mười hai lần trong giờ học.\n\n- **Lời khuyên:** Ba mẹ nhắc con tập trung hơn.",
              todayRecordedIssues: ["Mất tập trung (12 lần)"],
              todayQuickTags: ["👀 Mất tập trung"],
              todayTeacherNote: "Con mất tập trung 12 lần.",
            });
            assert.equal(
              twelveMatchesTwelve.valid,
              true,
              `[A03] Matching 'mười hai lần' vs 12 lần must pass: ${JSON.stringify(twelveMatchesTwelve)}`
            );

            // 4. Evidence-reader symmetry (Vietnamese words & `lượt` inside teacherNote / recordedIssues)
            const evidenceWordsValid = qcGuardMod.validateMemoryCommentAgainstTodayEvidence({
              commentText:
                "- **Điểm mạnh của học viên:** Con chủ động ôn tập tại nhà **hai lần** mỗi tuần nên nhớ bài tốt.\n\n- **Điểm cần cải thiện:** Trong buổi học con còn mất tập trung 1 lượt và nói chuyện riêng hai lần.\n\n- **Lời khuyên:** Ba mẹ đồng hành cùng con luyện tập thêm 2 lượt/tuần và đọc lại bài 2 lần mỗi ngày nhé.",
              todayRecordedIssues: ["Mất tập trung (một lần)", "Nói chuyện riêng (2 lượt)"],
              todayQuickTags: ["👀 Mất tập trung"],
              todayTeacherNote: "Con mất tập trung một lần và nói chuyện riêng hai lượt trong giờ.",
            });
            assert.equal(
              evidenceWordsValid.valid,
              true,
              `[A03] Symmetric word/lượt evidence + home-practice frequency control falsely rejected: ${JSON.stringify(evidenceWordsValid)}`
            );

            const evidenceWordsSwapped = qcGuardMod.validateMemoryCommentAgainstTodayEvidence({
              commentText:
                "- **Điểm mạnh của học viên:** Con hoàn thành bài cơ bản.\n\n- **Điểm cần cải thiện:** Trong buổi học con mất tập trung 2 lượt và nói chuyện riêng 1 lần.\n\n- **Lời khuyên:** Ba mẹ nhắc con chú ý hơn.",
              todayRecordedIssues: ["Mất tập trung (một lần)", "Nói chuyện riêng (hai lượt)"],
              todayQuickTags: ["👀 Mất tập trung"],
              todayTeacherNote: "Con mất tập trung một lần và nói chuyện riêng hai lượt.",
            });
            assert.equal(
              evidenceWordsSwapped.valid,
              false,
              "[A03] Swapped output against word/lượt evidence MUST be rejected"
            );

            // 5. End-to-end ALL 3 generation paths (Batch, Single, quick_fix) for swapped word counts & `lượt`
            const memCls2 = "VT-MEM06CNT";
            const s5Id = `${memCls2}_SESS_5`;
            const s6Id = `${memCls2}_SESS_6`;
            studentRepo.upsert({ studentId: "M6C_S1", classId: memCls2, fullName: "Lê Quốc Anh", isActive: 1 });
            classSessionRepo.upsert({ classId: memCls2, className: memCls2, sessionId: s5Id, sessionNumber: 5, topic: "Vòng lặp", date: "05/03/2026" });
            classSessionRepo.upsert({ classId: memCls2, className: memCls2, sessionId: s6Id, sessionNumber: 6, topic: "Hàm Python", date: "12/03/2026" });
            sessionFeedbackRepo.upsert({
              classId: memCls2,
              sessionId: s5Id,
              studentId: "M6C_S1",
              attendanceStatus: "PRESENT",
              teacherNote: "Mất tập trung (2 lần)",
              finalText:
                "- **Điểm mạnh của học viên:** Con hoàn thành phần cơ bản.\n\n- **Điểm cần cải thiện:** Buổi trước con mất tập trung 2 lần.\n\n- **Lời khuyên:** Ba mẹ nhắc con tập trung hơn.",
              status: "VERIFIED",
            });

            const todayNoteCnt = "Mất tập trung (1 lần), nói chuyện riêng (2 lần).";
            const baselineCntDraft =
              "- **Điểm mạnh của học viên:** Con hoàn thành bài cơ bản.\n\n- **Điểm cần cải thiện:** Trong buổi học con còn cần chú ý:\n  + Mất tập trung (1 lần).\n  + Nói chuyện riêng (2 lần).\n\n- **Lời khuyên:** Ba mẹ nhắc con giữ tập trung hơn.";
            const seedCntDraft = () => {
              sessionFeedbackRepo.upsert({
                classId: memCls2,
                sessionId: s6Id,
                studentId: "M6C_S1",
                attendanceStatus: "PRESENT",
                quickTagsJson: JSON.stringify(["👀 Mất tập trung"]),
                teacherNote: todayNoteCnt,
                finalText: baselineCntDraft,
                status: "DRAFT",
              });
            };

            for (const [label, badImp] of [
              [
                "hai lần / một lần",
                "Trong buổi học con còn cần chú ý:\n  + Con **mất tập trung hai lần** khi nghe giảng.\n  + Con **nói chuyện riêng một lần** trong giờ.",
              ],
              [
                "2 lượt / 1 lượt",
                "Trong buổi học con còn cần chú ý:\n  + Con **mất tập trung 2 lượt** khi nghe giảng.\n  + Con **nói chuyện riêng 1 lượt** trong giờ.",
              ],
            ] as const) {
              const badPayload = {
                anonymousId: "STUDENT_01",
                strengths: "Con hoàn thành phần cơ bản.",
                improvements: badImp,
                actionPlan: "Ba mẹ nhắc con luyện tập hai lần mỗi tuần.",
                formattedFullComment: `- **Điểm mạnh của học viên:** Con hoàn thành phần cơ bản.\n\n- **Điểm cần cải thiện:** ${badImp}\n\n- **Lời khuyên:** Ba mẹ nhắc con luyện tập hai lần mỗi tuần.`,
              };

              // Batch
              seedCntDraft();
              nextGeminiResponder = () => JSON.stringify({ feedbacks: [badPayload] });
              const bRes = await commentGenMod.CommentGenerator.generateBatchComments(
                { classId: memCls2, classCode: memCls2, sessionId: s6Id, sessionNumber: 6, topic: "Hàm Python", usePriorMemory: true },
                [{ studentId: "M6C_S1", fullName: "Lê Quốc Anh", isActive: true, attendanceStatus: "PRESENT", quickTags: ["👀 Mất tập trung"], quickTagsConfirmedToday: true, teacherNote: todayNoteCnt }]
              );
              assert.equal(bRes[0].status, "FAILED", `[A03] BATCH did not reject count swap '${label}'`);
              assert.equal(bRes[0].memoryGuardRejected, true);
              assert.equal(sessionFeedbackRepo.findOne(memCls2, s6Id, "M6C_S1")?.finalText, baselineCntDraft);

              // Single regenerate
              seedCntDraft();
              nextGeminiResponder = () => JSON.stringify({ feedbacks: [badPayload] });
              const sRes = await (
                await generateAiPOST(
                  makeLocalRequest("http://127.0.0.1:3000/api/session-comments/generate-ai", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                      usePriorMemory: true,
                      session: { classId: memCls2, classCode: memCls2, sessionId: s6Id, sessionNumber: 6, topic: "Hàm Python", usePriorMemory: true },
                      students: [{ studentId: "M6C_S1", fullName: "Lê Quốc Anh", isActive: true, attendanceStatus: "PRESENT", quickTags: ["👀 Mất tập trung"], quickTagsConfirmedToday: true, teacherNote: todayNoteCnt }],
                    }),
                  })
                )
              ).json();
              assert.equal(sRes.data?.[0]?.status, "FAILED", `[A03] SINGLE did not reject count swap '${label}'`);
              assert.equal(sRes.data?.[0]?.memoryGuardRejected, true);
              assert.equal(sessionFeedbackRepo.findOne(memCls2, s6Id, "M6C_S1")?.finalText, baselineCntDraft);

              // quick_fix
              seedCntDraft();
              const dbRow = sessionFeedbackRepo.findOne(memCls2, s6Id, "M6C_S1")!;
              const rowVer = (() => {
                try {
                  return JSON.parse(dbRow.versionMetaJson || "{}").rowVer ?? 0;
                } catch {
                  return 0;
                }
              })();
              nextGeminiResponder = () =>
                JSON.stringify({
                  strengths: badPayload.strengths,
                  improvements: badPayload.improvements,
                  actionPlan: badPayload.actionPlan,
                  formattedFullComment: badPayload.formattedFullComment,
                });
              const qfRaw = await generateAiPOST(
                makeLocalRequest("http://127.0.0.1:3000/api/session-comments/generate-ai", {
                  method: "POST",
                  headers: { "Content-Type": "application/json" },
                  body: JSON.stringify({
                    mode: "quick_fix",
                    usePriorMemory: true,
                    session: { classId: memCls2, classCode: memCls2, sessionId: s6Id, sessionNumber: 6, topic: "Hàm Python", usePriorMemory: true },
                    student: {
                      studentId: "M6C_S1",
                      fullName: "Lê Quốc Anh",
                      isActive: true,
                      attendanceStatus: "PRESENT",
                      quickTags: ["👀 Mất tập trung"],
                      teacherNote: todayNoteCnt,
                      currentCommentText: baselineCntDraft,
                      expectedRowVer: rowVer,
                      status: "DRAFT",
                    },
                  }),
                })
              );
              const qfJson = await qfRaw.json();
              assert.equal(qfRaw.status, 422, `[A03] QUICK_FIX did not reject count swap '${label}' (HTTP ${qfRaw.status})`);
              assert.equal(qfJson.rejected, true);
              assert.equal(sessionFeedbackRepo.findOne(memCls2, s6Id, "M6C_S1")?.finalText, baselineCntDraft);
            }
          }
        );
      }
    );

    // =========================================================================
    // [FIX-07] Empty scope & future-only empty learning history
    // =========================================================================
    await runFixGroup(
      "FIX-07",
      "Empty scope (0 sessions) & 6 future NOT_STARTED sessions blocked (GET/POST/Chromium UI); score 0 / 0 stars control allowed",
      async (sub) => {
        nextGeminiResponder = () =>
          JSON.stringify({
            strengthsHighlight: "Con tham gia buổi học đầy đủ.",
            progressTrendAndNotes: "Con mới hoàn thành buổi đầu và cần làm thêm bài tập để cải thiện điểm số.",
            parentGuidance: "Ba mẹ đồng hành cùng con xem lại kiến thức nền.",
          });

        const clsEmpty = "VT-EMPTY07";
        studentRepo.upsert({ studentId: "E7_S1", classId: clsEmpty, fullName: "Đỗ Gia Huy", isActive: 1 });
        for (let s = 1; s <= 8; s++) {
          classSessionRepo.upsert({
            classId: clsEmpty,
            className: clsEmpty,
            sessionId: `${clsEmpty}_SESS_${s}`,
            sessionNumber: s,
            topic: `Bài ${s}`,
            date: `0${s}/03/2026`,
          });
        }
        subClassMod.setManualClassRole({
          classCode: clsEmpty,
          role: "SUBSTITUTE",
          substituteSessions: [8],
          mainTeacherName: "Thầy Chính",
        });

        await sub(
          "FIX-07.1",
          "0 scoped sessions (SUBSTITUTE B8, upToSession=6) -> GET canAnalyzeAi=false, empty excerpt; POST default/custom/forceRefresh -> 400, 0 Gemini",
          async () => {
            const emptyDto = await (
              await progressGET(
                makeLocalRequest(
                  `http://127.0.0.1:3000/api/student-progress?classId=${clsEmpty}&studentId=E7_S1&upToSession=6`
                )
              )
            ).json();
            assert.equal(emptyDto.timeline.length, 0);

            const errs: string[] = [];
            if (emptyDto.canAnalyzeAi !== false) errs.push(`canAnalyzeAi=${JSON.stringify(emptyDto.canAnalyzeAi)}`);
            if (!emptyDto.aiUnavailableReason) errs.push("missing aiUnavailableReason");
            if (emptyDto.previewExcerpt !== "") errs.push(`previewExcerpt non-empty (len=${emptyDto.previewExcerpt?.length})`);

            for (const v of [
              { label: "default", customExcerpt: undefined, forceRefresh: false },
              { label: "oldCustom", customExcerpt: "Trích lược cũ buổi 1..6", forceRefresh: false },
              { label: "forceRefresh", customExcerpt: "Trích lược cũ buổi 1..6", forceRefresh: true },
            ]) {
              geminiCallCount = 0;
              const r = await progressAiPOST(
                makeLocalRequest("http://127.0.0.1:3000/api/student-progress/ai-summary", {
                  method: "POST",
                  headers: { "Content-Type": "application/json" },
                  body: JSON.stringify({
                    classId: clsEmpty,
                    studentId: "E7_S1",
                    upToSession: 6,
                    expectedHistoryFingerprint: emptyDto.historyFingerprint,
                    expectedTeacherScopeKey: emptyDto.scope.teacherScopeKey,
                    ...(v.customExcerpt !== undefined ? { customExcerpt: v.customExcerpt } : {}),
                    forceRefresh: v.forceRefresh,
                  }),
                })
              );
              if (r.status !== 400 || geminiCallCount !== 0) {
                errs.push(`POST(${v.label})->http=${r.status},calls=${geminiCallCount}`);
              }
            }
            assert.equal(errs.length, 0, errs.join("; "));
          }
        );

        await sub(
          "FIX-07.2",
          "6 valid scoped sessions ALL NOT_STARTED future with 0 learning data -> canAnalyzeAi=false, POST 400, 0 Gemini",
          async () => {
            const clsFut = "VT-FUTURE07";
            studentRepo.upsert({ studentId: "F7_S1", classId: clsFut, fullName: "Vũ Minh Khôi", isActive: 1 });
            for (let s = 1; s <= 6; s++) {
              classSessionRepo.upsert({
                classId: clsFut,
                className: clsFut,
                sessionId: `${clsFut}_SESS_${s}`,
                sessionNumber: s,
                topic: `Bài ${s}`,
                date: "",
                scheduledDate: `2099-05-0${s}`,
              });
            }
            const futDto = await (
              await progressGET(
                makeLocalRequest(
                  `http://127.0.0.1:3000/api/student-progress?classId=${clsFut}&studentId=F7_S1&upToSession=6`
                )
              )
            ).json();
            assert.equal(futDto.timeline.length, 6);
            assert.ok(futDto.timeline.every((t: any) => t.attendanceStatus === "NOT_STARTED"));

            geminiCallCount = 0;
            const rFut = await progressAiPOST(
              makeLocalRequest("http://127.0.0.1:3000/api/student-progress/ai-summary", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                  classId: clsFut,
                  studentId: "F7_S1",
                  upToSession: 6,
                  expectedHistoryFingerprint: futDto.historyFingerprint,
                  expectedTeacherScopeKey: futDto.scope.teacherScopeKey,
                  forceRefresh: false,
                }),
              })
            );
            assert.equal(
              futDto.canAnalyzeAi,
              false,
              `6 future NOT_STARTED sessions returned canAnalyzeAi=${JSON.stringify(futDto.canAnalyzeAi)} & POST HTTP ${rFut.status} (calls=${geminiCallCount})`
            );
            assert.equal(rFut.status, 400);
            assert.equal(geminiCallCount, 0);
          }
        );

        await sub(
          "FIX-07.3",
          "Chromium StudentProgressDrawer: canAnalyzeAi=false disables submit button & shows aiUnavailableReason",
          async () => {
            const ctx7 = await browser!.newContext({ viewport: { width: 1280, height: 800 } });
            const page7 = await ctx7.newPage();
            const reason = "Chưa có dữ liệu học tập thực tế trong phạm vi để AI phân tích.";
            try {
              await page7.route("**/api/student-progress?*", async (route) => {
                await route.fulfill({
                  status: 200,
                  contentType: "application/json",
                  body: JSON.stringify(
                    makeMockProgressPayload({
                      classId: clsEmpty,
                      studentId: "E7_S1",
                      studentName: "Đỗ Gia Huy",
                      upToSessionNumber: 6,
                      stars: 0,
                      excerpt: "",
                      canAnalyzeAi: false,
                      aiUnavailableReason: reason,
                      timelineEmpty: true,
                      btvnOverview: {
                        assignedCount: 0,
                        gradedCount: 0,
                        submittedUngradedCount: 0,
                        notSubmittedCount: 0,
                        redoCount: 0,
                        missingDataCount: 0,
                        avgScore100: null,
                        submissionRatePct: null,
                      },
                    })
                  ),
                });
              });
              await page7.goto(drawerServer!.url, { waitUntil: "domcontentloaded" });
              await page7.waitForFunction(() => Boolean((window as any).__harnessReady));
              await page7.evaluate(() => {
                (window as any).__setDrawerProps({
                  open: true,
                  classId: "VT-EMPTY07",
                  studentId: "E7_S1",
                  studentName: "Đỗ Gia Huy",
                  upToSessionNumber: 6,
                });
              });
              await page7.waitForSelector('[data-testid="student-progress-ai-details"]');
              await page7.click('[data-testid="student-progress-ai-details"] summary');
              const txt = (await page7.textContent('[data-testid="student-progress-drawer"]')) || "";
              assert.ok(txt.includes(reason), `Drawer did not display aiUnavailableReason '${reason}'`);
              const btn = page7.locator('[data-testid="student-progress-ai-submit-btn"]');
              if ((await btn.count()) > 0) {
                assert.equal(await btn.isDisabled(), true);
              }
            } finally {
              await ctx7.close();
            }
          }
        );

        await sub(
          "FIX-07.4",
          "Control: past session with actual attendance + real score 0 / 0 stars -> ALLOWED (canAnalyzeAi=true, POST 200)",
          async () => {
            const clsZero = "VT-ZERO07";
            studentRepo.upsert({ studentId: "Z7_S1", classId: clsZero, fullName: "Bùi Đức Anh", isActive: 1 });
            classSessionRepo.upsert({
              classId: clsZero,
              className: clsZero,
              sessionId: `${clsZero}_SESS_1`,
              sessionNumber: 1,
              topic: "Bài 1",
              date: "01/03/2026",
            });
            classroomSessionLogRepo.upsertBatch([
              { classId: clsZero, sessionNumber: 1, studentId: "Z7_S1", attendanceStatus: "PRESENT", stars: 0, medals: 0 },
            ]);
            scoreMatrixRepo.save(clsZero, {
              success: true,
              classId: clsZero,
              scrapedAt: new Date().toISOString(),
              columns: [{ columnId: "z1", sessionNumber: 1, title: "HW 1" }],
              rows: [{ studentId: "Z7_S1", cells: { z1: { columnId: "z1", status: "GRADED", score: 0, maxScore: 100 } } }],
            });
            const zeroDto = await (
              await progressGET(
                makeLocalRequest(
                  `http://127.0.0.1:3000/api/student-progress?classId=${clsZero}&studentId=Z7_S1&upToSession=1`
                )
              )
            ).json();
            assert.equal(zeroDto.canAnalyzeAi, true, `Expected canAnalyzeAi=true for real score 0 / 0 stars, got ${JSON.stringify(zeroDto.canAnalyzeAi)}`);
            geminiCallCount = 0;
            const rZero = await progressAiPOST(
              makeLocalRequest("http://127.0.0.1:3000/api/student-progress/ai-summary", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                  classId: clsZero,
                  studentId: "Z7_S1",
                  upToSession: 1,
                  expectedHistoryFingerprint: zeroDto.historyFingerprint,
                  expectedTeacherScopeKey: zeroDto.scope.teacherScopeKey,
                  forceRefresh: false,
                }),
              })
            );
            assert.equal(rZero.status, 200);
            assert.equal(geminiCallCount, 1);
          }
        );
      }
    );

    // =========================================================================
    // [FIX-02] Teacher account switching & verified LMS ownership
    // =========================================================================
    await runFixGroup(
      "FIX-02",
      "Account switching A(B5)->B(unassigned)->B(B6)->A returns; auto & manual per owner; legacy safe; SQLite grace merge isolation; Dashboard/Directory/ReportCard/DemoDay",
      async (sub) => {
        const subPath = path.join(tmpConfigDir, "substitute_classes.json");
        try {
          if (fs.existsSync(subPath)) fs.unlinkSync(subPath);
        } catch {}

        const clsSub = "VT-SW02A";
        studentRepo.upsert({ studentId: "SW_S1", classId: clsSub, fullName: "Nguyễn Hải Nam", isActive: 1 });
        for (let s = 1; s <= 14; s++) {
          classSessionRepo.upsert({
            classId: clsSub,
            className: clsSub,
            sessionId: `${clsSub}_SESS_${s}`,
            sessionNumber: s,
            topic: `Bài ${s}`,
            date: s <= 6 ? `0${s}/03/2026` : "",
          });
        }
        sessionFeedbackRepo.upsert({
          classId: clsSub,
          sessionId: `${clsSub}_SESS_5`,
          studentId: "SW_S1",
          attendanceStatus: "PRESENT",
          finalText: "- **Điểm mạnh của học viên:** Nội dung riêng Buổi 5 của GV A.\n\n- **Điểm cần cải thiện:** Ôn thêm.\n\n- **Lời khuyên:** Cố gắng.",
          status: "VERIFIED",
        });
        sessionFeedbackRepo.upsert({
          classId: clsSub,
          sessionId: `${clsSub}_SESS_6`,
          studentId: "SW_S1",
          attendanceStatus: "PRESENT",
          finalText: "- **Điểm mạnh của học viên:** Nội dung riêng Buổi 6 của GV B.\n\n- **Điểm cần cải thiện:** Ôn thêm.\n\n- **Lời khuyên:** Cố gắng.",
          status: "VERIFIED",
        });
        jsonConfigMod.saveRunningClasses([
          { classCode: clsSub, courseName: "JSB", status: "Running", updatedAt: new Date().toISOString() },
        ]);

        await sub(
          "FIX-02.1",
          "Auto-detected A(B5)->B(unassigned)->B(B6)->A returns => [5],[],[6],[5] + full email & uid+alias fallback",
          () => {
            setActiveTeacherAccount({
              userId: "uid_teacher_a",
              username: "quang",
              email: "quang@branch-a.mindx.edu.vn",
              writeToken: true,
            });
            subClassMod.upsertAutoDetectedSubstituteClass(clsSub, {
              role: "SUBSTITUTE",
              isSubstitute: true,
              isTransferredOut: false,
              mainTeacherName: "Thầy Chính",
              substituteSessions: [5],
              myScheduledSessions: [5],
              otherTeacherBySession: { "1": "Thầy Chính", "2": "Thầy Chính", "6": "Thầy Chính" },
              hasScheduleContext: true,
              mySessionCount: 1,
              otherOnlySessionCount: 3,
              totalTeacherAnnotatedSessions: 4,
            });
            const a1 = progressSvcMod.resolveTeacherProgressScope(clsSub).allowedSessionNumbers;

            setActiveTeacherAccount({
              userId: "uid_teacher_b",
              username: "quang",
              email: "quang@branch-b.mindx.edu.vn",
              writeToken: true,
            });
            const bPre = progressSvcMod.resolveTeacherProgressScope(clsSub).allowedSessionNumbers;
            const memBPre = progressSvcMod.buildPriorMemoryForSessionAi({
              classId: clsSub,
              studentId: "SW_S1",
              currentSessionNumber: 6,
              targetFullName: "Nguyễn Hải Nam",
            }).memoryText;

            subClassMod.upsertAutoDetectedSubstituteClass(clsSub, {
              role: "SUBSTITUTE",
              isSubstitute: true,
              isTransferredOut: false,
              mainTeacherName: "Thầy Chính",
              substituteSessions: [6],
              myScheduledSessions: [6],
              otherTeacherBySession: { "1": "Thầy Chính", "5": "GV A" },
              hasScheduleContext: true,
              mySessionCount: 1,
              otherOnlySessionCount: 2,
              totalTeacherAnnotatedSessions: 3,
            });
            const bPost = progressSvcMod.resolveTeacherProgressScope(clsSub).allowedSessionNumbers;

            setActiveTeacherAccount({
              userId: "uid_teacher_a",
              username: "quang",
              email: "quang@branch-a.mindx.edu.vn",
              writeToken: true,
            });
            const aRet = progressSvcMod.resolveTeacherProgressScope(clsSub).allowedSessionNumbers;

            // Expired/missing token fallback using full email domain (no local-part 'quang' collision!)
            setActiveTeacherAccount({
              userId: null,
              username: "quang",
              email: "quang@branch-a.mindx.edu.vn",
              writeToken: false,
            });
            const aNoTok = progressSvcMod.resolveTeacherProgressScope(clsSub).allowedSessionNumbers;

            setActiveTeacherAccount({
              userId: null,
              username: "quang",
              email: "quang@branch-b.mindx.edu.vn",
              writeToken: false,
            });
            const bNoTok = progressSvcMod.resolveTeacherProgressScope(clsSub).allowedSessionNumbers;

            assert.deepEqual(
              { a1, bPre, bPost, aRet, aNoTok, bNoTok, memBPreEmpty: memBPre === "" },
              { a1: [5], bPre: [], bPost: [6], aRet: [5], aNoTok: [5], bNoTok: [6], memBPreEmpty: true },
              `Sequence mismatch: got ${JSON.stringify({ a1, bPre, bPost, aRet, aNoTok, bNoTok, memBPreEmpty: memBPre === "" })}`
            );
          }
        );

        await sub(
          "FIX-02.2",
          "Manual entries (setManualClassRole) scoped per owner: A[3] -> B[] -> B[4] -> A[3]",
          () => {
            const clsManual = "VT-SW02M";
            setActiveTeacherAccount({ userId: "uid_teacher_a", username: "quang", email: "quang@branch-a.mindx.edu.vn", writeToken: true });
            subClassMod.setManualClassRole({ classCode: clsManual, role: "SUBSTITUTE", substituteSessions: [3], mainTeacherName: "Cô Lan" });

            setActiveTeacherAccount({ userId: "uid_teacher_b", username: "quang", email: "quang@branch-b.mindx.edu.vn", writeToken: true });
            const bBefore = progressSvcMod.resolveTeacherProgressScope(clsManual).allowedSessionNumbers;
            subClassMod.setManualClassRole({ classCode: clsManual, role: "SUBSTITUTE", substituteSessions: [4], mainTeacherName: "Cô Lan" });
            const bAfter = progressSvcMod.resolveTeacherProgressScope(clsManual).allowedSessionNumbers;

            setActiveTeacherAccount({ userId: "uid_teacher_a", username: "quang", email: "quang@branch-a.mindx.edu.vn", writeToken: true });
            const aAfter = progressSvcMod.resolveTeacherProgressScope(clsManual).allowedSessionNumbers;

            assert.deepEqual(
              { bBefore, bAfter, aAfter },
              { bBefore: [], bAfter: [4], aAfter: [3] },
              `Manual scope mismatch: ${JSON.stringify({ bBefore, bAfter, aAfter })}`
            );
          }
        );

        await sub(
          "FIX-02.3",
          "Dashboard, Class Directory, Report Card, and Demo Day reflect active account assignment (A=[5] vs B=[6])",
          async () => {
            setActiveTeacherAccount({ userId: "uid_teacher_a", username: "quang", email: "quang@branch-a.mindx.edu.vn", writeToken: true });
            const dirA = classDirMod.queryClassDirectory({ scope: "all" }).allClassesMap.get(clsSub)?.substituteSessions;
            const dashA = todayTasksMod.getDashboardTodayTodoCards().find((c) => c.classId === clsSub)?.substituteSessions;
            const demoA = (await demoDayMod.inspectClassDemoDayState(clsSub)).runningClasses.find((c) => c.classCode === clsSub)?.substituteSessions;
            const rcA = (await reportCardSyncMod.discoverRunningClassesForBatchSync({ refreshFromLms: false })).classes.some((c) => c.classCode === clsSub);

            setActiveTeacherAccount({ userId: "uid_teacher_b", username: "quang", email: "quang@branch-b.mindx.edu.vn", writeToken: true });
            const dirB = classDirMod.queryClassDirectory({ scope: "all" }).allClassesMap.get(clsSub)?.substituteSessions;
            const dashB = todayTasksMod.getDashboardTodayTodoCards().find((c) => c.classId === clsSub)?.substituteSessions;
            const demoB = (await demoDayMod.inspectClassDemoDayState(clsSub)).runningClasses.find((c) => c.classCode === clsSub)?.substituteSessions;

            assert.deepEqual(
              { dirA, dashA, demoA, rcAExcluded: !rcA, dirB, dashB, demoB },
              { dirA: [5], dashA: [5], demoA: [5], rcAExcluded: true, dirB: [6], dashB: [6], demoB: [6] },
              `Cross-module reflection mismatch: ${JSON.stringify({ dirA, dashA, demoA, rcAExcluded: !rcA, dirB, dashB, demoB })}`
            );
          }
        );

        await sub(
          "FIX-02.4",
          "Legacy unowned substitute entry: never auto-claimed on disk, restricted [] on progress/memory, safe on Teaching write-guard",
          async () => {
            const clsLegacy = "VT-LEG02";
            studentRepo.upsert({ studentId: "LEG_S1", classId: clsLegacy, fullName: "Lê Legacy", isActive: 1 });
            classSessionRepo.upsert({ classId: clsLegacy, className: clsLegacy, sessionId: `${clsLegacy}_SESS_4`, sessionNumber: 4, topic: "Bài 4", date: "04/03/2026" });
            sessionFeedbackRepo.upsert({
              classId: clsLegacy,
              sessionId: `${clsLegacy}_SESS_4`,
              studentId: "LEG_S1",
              attendanceStatus: "PRESENT",
              finalText: "- **Điểm mạnh của học viên:** Legacy B4.\n\n- **Điểm cần cải thiện:** Ôn thêm.\n\n- **Lời khuyên:** Cố gắng.",
              status: "VERIFIED",
            });

            const rawSub = fs.existsSync(subPath) ? JSON.parse(fs.readFileSync(subPath, "utf8")) : {};
            rawSub[clsLegacy] = {
              classCode: clsLegacy,
              role: "SUBSTITUTE",
              isSubstitute: true,
              source: "AUTO",
              mainTeacherName: "Cô Cũ",
              substituteSessions: [4],
              dismissed: false,
              dismissedAt: null,
              updatedAt: new Date().toISOString(),
            };
            fs.writeFileSync(subPath, JSON.stringify(rawSub, null, 2), "utf8");
            const diskBefore = fs.readFileSync(subPath, "utf8");

            setActiveTeacherAccount({ userId: "uid_teacher_b", username: "quang", email: "quang@branch-b.mindx.edu.vn", writeToken: true });
            const legScope = progressSvcMod.resolveTeacherProgressScope(clsLegacy).allowedSessionNumbers;
            const legMem = progressSvcMod.buildPriorMemoryForSessionAi({
              classId: clsLegacy,
              studentId: "LEG_S1",
              currentSessionNumber: 5,
              targetFullName: "Lê Legacy",
            }).memoryText;
            const diskAfter = fs.readFileSync(subPath, "utf8");
            const teachingGuardRes = await reportCardSyncMod.syncSingleClassReportCardFlow(clsLegacy);

            assert.equal(diskAfter, diskBefore, "Reading legacy entry mutated/auto-claimed substitute_classes.json!");
            assert.equal(teachingGuardRes.outcome, "SKIPPED_UNCHANGED", "Legacy entry lost Teaching write-guard protection!");
            assert.deepEqual(
              { legScope, legMemEmpty: legMem === "" },
              { legScope: [], legMemEmpty: true },
              `Legacy unowned entry leaked scope/memory: ${JSON.stringify({ legScope, legMemEmpty: legMem === "" })}`
            );
          }
        );

        await sub(
          "FIX-02.5",
          "MANDATORY EXTRA: SQLite maxSession>=12 grace merge in sync-class.ts MUST NOT grant B ownership of A's old class when B syncs LMS",
          async () => {
            const clsMainA = "VT-MAINA02";
            const clsMainB = "VT-MAINB02";
            const yesterday = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
            const yesterdayDmy = formatDateDdMmYyyy(yesterday);
            const yesterdayYmd = formatDateYyyyMmDd(yesterday);

            studentRepo.upsert({ studentId: "MA_S1", classId: clsMainA, fullName: "Học Sinh Của A", isActive: 1 });
            for (let s = 1; s <= 14; s++) {
              classSessionRepo.upsert({
                classId: clsMainA,
                className: clsMainA,
                sessionId: `${clsMainA}_SESS_${s}`,
                sessionNumber: s,
                topic: `Bài ${s}`,
                date: s === 14 ? yesterdayDmy : "01/03/2026",
                scheduledDate: s === 14 ? yesterdayYmd : "2026-03-01",
              });
            }
            sessionFeedbackRepo.upsert({
              classId: clsMainA,
              sessionId: `${clsMainA}_SESS_5`,
              studentId: "MA_S1",
              attendanceStatus: "PRESENT",
              finalText: "- **Điểm mạnh của học viên:** Dữ liệu lớp chính của GV A.\n\n- **Điểm cần cải thiện:** Ôn thêm.\n\n- **Lời khuyên:** Cố gắng.",
              status: "VERIFIED",
            });

            // A syncs LMS -> gets VT-MAINA02
            setActiveTeacherAccount({ userId: "uid_teacher_a", username: "quang", email: "quang@branch-a.mindx.edu.vn", writeToken: true });
            (lmsHttpMod.lmsHttpClient as any).listClasses = async (_role: any, opts: any) =>
              opts?.status_in?.includes("RUNNING")
                ? { data: [{ id: "65f000000000000000000001", name: clsMainA, course: { name: "Python Basic" }, centre: { shortName: "VT" } }], total: 1 }
                : { data: [], total: 0 };
            await syncClassMod.ClassSyncer.fetchRunningClasses({ persistToConfig: true });
            const scopeA = progressSvcMod.resolveTeacherProgressScope(clsMainA).allowedSessionNumbers;

            // B logs in & syncs LMS -> LMS returns ONLY VT-MAINB02 (NOT VT-MAINA02!)
            setActiveTeacherAccount({ userId: "uid_teacher_b", username: "quang", email: "quang@branch-b.mindx.edu.vn", writeToken: true });
            (lmsHttpMod.lmsHttpClient as any).listClasses = async (_role: any, opts: any) =>
              opts?.status_in?.includes("RUNNING")
                ? { data: [{ id: "65f000000000000000000002", name: clsMainB, course: { name: "Web Basic" }, centre: { shortName: "VT" } }], total: 1 }
                : { data: [], total: 0 };
            await syncClassMod.ClassSyncer.fetchRunningClasses({ persistToConfig: true });

            const scopeB = progressSvcMod.resolveTeacherProgressScope(clsMainA).allowedSessionNumbers;
            const timelineLenB = progressSvcMod.buildStudentProgressProfile({
              classId: clsMainA,
              studentId: "MA_S1",
              upToSessionNumber: 6,
            }).timeline.length;

            // Now LMS actually confirms VT-MAINA02 for B -> unlocks!
            (lmsHttpMod.lmsHttpClient as any).listClasses = async (_role: any, opts: any) =>
              opts?.status_in?.includes("RUNNING")
                ? {
                    data: [
                      { id: "65f000000000000000000001", name: clsMainA, course: { name: "Python Basic" }, centre: { shortName: "VT" } },
                      { id: "65f000000000000000000002", name: clsMainB, course: { name: "Web Basic" }, centre: { shortName: "VT" } },
                    ],
                    total: 2,
                  }
                : { data: [], total: 0 };
            await syncClassMod.ClassSyncer.fetchRunningClasses({ persistToConfig: true });
            const scopeBAfterConfirm = progressSvcMod.resolveTeacherProgressScope(clsMainA).allowedSessionNumbers;

            assert.equal(scopeA, null, "A should own VT-MAINA02");
            assert.deepEqual(
              { scopeB, timelineLenB, scopeBAfterConfirm },
              { scopeB: [], timelineLenB: 0, scopeBAfterConfirm: null },
              `SQLite grace merge leaked A's class ownership to B: ${JSON.stringify({ scopeB, timelineLenB, scopeBAfterConfirm })}`
            );
          }
        );

        await sub(
          "FIX-02.6",
          "R1[P1-1] Phantom bucket split on uid: upgrade + token expiry MUST NOT escalate substitute class to MAIN",
          () => {
            const clsP1 = "VT-PHANTOM1";
            const clsP2 = "VT-PHANTOM2";
            studentRepo.upsert({ studentId: "PH_S1", classId: clsP1, fullName: "Học Viên Phantom", isActive: 1 });
            for (let s = 1; s <= 6; s++) {
              classSessionRepo.upsert({ classId: clsP1, className: clsP1, sessionId: `${clsP1}_SESS_${s}`, sessionNumber: s, topic: `Bài ${s}`, date: `0${s}/03/2026` });
            }

            // Step 1: Account A (email-only, NO token) saves TWO substitute classes
            setActiveTeacherAccount({ userId: "", username: "alpha", email: "alpha_p11@mindx.edu.vn", writeToken: false });
            subClassMod.setManualClassRole({ classCode: clsP1, role: "SUBSTITUTE", substituteSessions: [5], mainTeacherName: "GV Chính" });
            subClassMod.setManualClassRole({ classCode: clsP2, role: "SUBSTITUTE", substituteSessions: [3], mainTeacherName: "GV Chính" });

            // Step 2: Account A logs in with uid:UID_ALPHA_P11, updates ONLY clsP1, and records LMS verified
            setActiveTeacherAccount({ userId: "UID_ALPHA_P11", username: "alpha", email: "alpha_p11@mindx.edu.vn", writeToken: true });
            subClassMod.setManualClassRole({ classCode: clsP1, role: "SUBSTITUTE", substituteSessions: [5], mainTeacherName: "GV Chính" });
            subClassMod.recordLmsVerifiedClassesForActiveAccount([clsP1, clsP2], { mode: "merge" });

            // Step 3: Token expires (deleted), env still has alpha_p11@mindx.edu.vn
            setActiveTeacherAccount({ userId: "", username: "alpha", email: "alpha_p11@mindx.edu.vn", writeToken: false });

            const metaP1 = subClassMod.getSubstituteClassMeta(clsP1);
            const metaP2 = subClassMod.getSubstituteClassMeta(clsP2);
            const scopeP1 = progressSvcMod.resolveTeacherProgressScope(clsP1);
            assert.equal(metaP1?.role, "SUBSTITUTE", `clsP1 meta dropped/escalated: ${JSON.stringify(metaP1)}`);
            assert.deepEqual(metaP1?.substituteSessions, [5]);
            assert.equal(metaP2?.role, "SUBSTITUTE", `clsP2 meta dropped: ${JSON.stringify(metaP2)}`);
            assert.deepEqual(metaP2?.substituteSessions, [3]);
            assert.equal(scopeP1.role, "SUBSTITUTE");
            assert.deepEqual(scopeP1.allowedSessionNumbers, [5]);
          }
        );

        await sub(
          "FIX-02.7",
          "R1[P1-2] No cross-account alias poisoning under MINDX_LMS_TOKEN_DIR when token != startup env",
          () => {
            // Startup env was teacher_alpha@mindx.edu.vn (so !envMutatedSinceStartup === true)
            process.env.LMS_USERNAME = "teacher_alpha@mindx.edu.vn";
            process.env.TEACHING_USERNAME = "teacher_alpha@mindx.edu.vn";
            delete process.env.MINDX_USERNAME;
            fs.writeFileSync(
              path.join(tmpTokenDir, "lms_token_teacher.json"),
              JSON.stringify({
                role: "TEACHER",
                userId: "UID_HOSTILE_B",
                username: "hostile_b",
                email: "hostile_b@other.vn",
                token: "fake-jwt-hostile-b",
              }),
              "utf8"
            );
            const id = subClassMod.resolveActiveTeacherAccountIdentity();
            assert.equal(id.ownerKey, "uid:UID_HOSTILE_B");
            assert.equal(
              id.aliases.includes("email:teacher_alpha@mindx.edu.vn"),
              false,
              `Cross-account alias poisoning detected: ${JSON.stringify(id.aliases)}`
            );
            assert.equal(
              id.aliases.includes("user:hostile_b"),
              false,
              `Unexpected bare user alias when email present: ${JSON.stringify(id.aliases)}`
            );
            assert.equal(id.aliases.includes("email:hostile_b@other.vn"), true);
          }
        );

        await sub(
          "FIX-02.8",
          "R1[P1-3] Account B syncing 0 LMS classes blocks SQLite grace merge + Teaching/ReportCard 403/skip guards on unverified switch + Playwright rawLmsConfirmedClassCodes",
          async () => {
            const clsZeroA = "VT-ZEROA99";
            const clsSubGuard = "VT-SUBGUARD1";
            const clsFinPw = "VT-FINPW10";
            const twoDaysAgo = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
            const tenDaysAgo = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);

            for (let s = 1; s <= 14; s++) {
              classSessionRepo.upsert({
                classId: clsZeroA,
                className: clsZeroA,
                sessionId: `${clsZeroA}_SESS_${s}`,
                sessionNumber: s,
                topic: `Bài ${s}`,
                date: s === 14 ? formatDateDdMmYyyy(twoDaysAgo) : "01/03/2026",
                scheduledDate: s === 14 ? formatDateYyyyMmDd(twoDaysAgo) : "2026-03-01",
              });
              classSessionRepo.upsert({
                classId: clsFinPw,
                className: clsFinPw,
                sessionId: `${clsFinPw}_SESS_${s}`,
                sessionNumber: s,
                topic: `Bài ${s}`,
                date: s === 14 ? formatDateDdMmYyyy(tenDaysAgo) : "01/03/2026",
                scheduledDate: s === 14 ? formatDateYyyyMmDd(tenDaysAgo) : "2026-03-01",
              });
            }

            // (a) Account A syncs VT-ZEROA99 & marks VT-SUBGUARD1 as SUBSTITUTE
            setActiveTeacherAccount({ userId: "uid_p13_a", username: "p13_a", email: "p13_a@mindx.edu.vn", writeToken: true });
            (lmsHttpMod.lmsHttpClient as any).listClasses = async (_role: any, opts: any) =>
              opts?.status_in?.includes("RUNNING")
                ? { data: [{ id: "65f000000000000000000013", name: clsZeroA, course: { name: "JSB" }, centre: { shortName: "VT" } }], total: 1 }
                : { data: [], total: 0 };
            await syncClassMod.ClassSyncer.fetchRunningClasses({ persistToConfig: true });
            subClassMod.setManualClassRole({ classCode: clsSubGuard, role: "SUBSTITUTE", substituteSessions: [12], mainTeacherName: "GV Chính" });

            // (b) Account B switches in & syncs 0 classes from LMS
            setActiveTeacherAccount({ userId: "uid_p13_b", username: "p13_b", email: "p13_b@mindx.edu.vn", writeToken: true });
            (lmsHttpMod.lmsHttpClient as any).listClasses = async () => ({ data: [], total: 0 });
            const zeroRes = await syncClassMod.ClassSyncer.fetchRunningClasses({ persistToConfig: true });
            const runningAfterZero = jsonConfigMod.getRunningClasses().map((c) => c.classCode);
            const dirAfterZero = Array.from(classDirMod.queryClassDirectory({ scope: "all" }).allClassesMap.keys());
            const dashAfterZero = todayTasksMod.getDashboardTodayTodoCards().map((c) => c.classId);
            const rcDiscAfterZero = (
              await reportCardSyncMod.discoverRunningClassesForBatchSync({
                refreshFromLms: false,
                allowSyntheticForTest: true,
              })
            ).classes.map((c) => c.classCode);

            assert.equal(zeroRes.classes.some((c) => c.classCode === clsZeroA), false, `SQLite merge leaked ${clsZeroA} into fetchRunningClasses`);
            assert.equal(runningAfterZero.includes(clsZeroA), false, `SQLite merge leaked ${clsZeroA} into running_classes.json`);
            assert.equal(dirAfterZero.includes(clsZeroA), false, `Leaked ${clsZeroA} into Class Directory`);
            assert.equal(dashAfterZero.includes(clsZeroA), false, `Leaked ${clsZeroA} into Dashboard`);
            assert.equal(rcDiscAfterZero.includes(clsZeroA), false, `Leaked ${clsZeroA} into Report Card discovery`);

            // Unverified Account B must get 403 on Teaching sync/progress & skip on Report Card for A's VT-SUBGUARD1
            jsonConfigMod.saveRunningClasses([
              { classCode: clsSubGuard, courseName: "JSB", status: "Running", updatedAt: new Date().toISOString() },
            ]);
            const rcDiscSub = (
              await reportCardSyncMod.discoverRunningClassesForBatchSync({
                refreshFromLms: false,
                allowSyntheticForTest: true,
              })
            ).classes.map((c) => c.classCode);
            assert.equal(rcDiscSub.includes(clsSubGuard), false, `ReportCard discovery included unverified ${clsSubGuard}`);
            const rcSingleSub = await reportCardSyncMod.syncSingleClassReportCardFlow(clsSubGuard, { allowSyntheticForTest: true });
            assert.equal(rcSingleSub.outcome, "SKIPPED_UNCHANGED");

            const syncRes = await teachingSyncPOST(
              new NextRequest("http://127.0.0.1:3000/api/teaching-projects/sync", {
                method: "POST",
                headers: { host: "127.0.0.1:3000", origin: "http://127.0.0.1:3000", "content-type": "application/json" },
                body: JSON.stringify({ classCode: clsSubGuard, expectedVersion: 1 }),
              })
            );
            assert.equal(syncRes.status, 403, `Expected 403 on /api/teaching-projects/sync for unverified account switch, got ${syncRes.status}`);

            const progRes = await teachingProgressPOST(
              new NextRequest("http://127.0.0.1:3000/api/teaching-projects/progress", {
                method: "POST",
                headers: { host: "127.0.0.1:3000", origin: "http://127.0.0.1:3000", "content-type": "application/json" },
                body: JSON.stringify({ classCode: clsSubGuard, milestoneTaskCount: 1 }),
              })
            );
            assert.equal(progRes.status, 403, `Expected 403 on /api/teaching-projects/progress for unverified account switch, got ${progRes.status}`);

            // (c) Verify Playwright fallback passes rawLmsConfirmedClassCodes so 8-15d Finished class is verified
            const syncSource = fs.readFileSync(path.join(repoRoot, "src/lib/playwright/sync-class.ts"), "utf8");
            const finalizeCalls = syncSource.match(/finalizeRunningClassesResult\(\{[\s\S]*?\}\);/g) || [];
            assert.ok(finalizeCalls.length >= 2, `Expected >=2 finalizeRunningClassesResult call sites, got ${finalizeCalls.length}`);
            assert.ok(
              finalizeCalls.every((c) => c.includes("rawLmsConfirmedClassCodes")),
              "Playwright fallback call to finalizeRunningClassesResult is missing rawLmsConfirmedClassCodes!"
            );
            // Direct behavioral check: passing rawLmsConfirmedClassCodes for 10d Finished class keeps it verified
            (syncClassMod.ClassSyncer as any).finalizeRunningClassesResult({
              collectedMap: new Map(),
              discoveredLmsClassIds: {},
              spckDbFinishedGraceDays: 15,
              nowMs: Date.now(),
              persistToConfig: true,
              jobId: "test-pw-fin",
              rawLmsConfirmedClassCodes: [clsFinPw],
            });
            assert.equal(
              subClassMod.inspectTeacherVerifiedClassesForClass(clsFinPw).isVerifiedForActiveAccount,
              true,
              "8-15 day Finished class from rawLmsConfirmedClassCodes should be verified for active account"
            );
          }
        );

        await sub(
          "FIX-02.9",
          "R1[P1-4] Unowned class sync with 0 attended slots & empty schedule MUST NOT persist MAIN or match cross-domain prefix",
          () => {
            const clsUnowned = "VT-NEWUNOWNED1";
            studentRepo.upsert({ studentId: "UN_S1", classId: clsUnowned, fullName: "Học Viên Unowned", isActive: 1 });
            classSessionRepo.upsert({ classId: clsUnowned, className: clsUnowned, sessionId: `${clsUnowned}_SESS_1`, sessionNumber: 1, topic: "Bài 1", date: "01/03/2026" });

            // Account A owns clsUnowned
            setActiveTeacherAccount({ userId: "uid_p14_a", username: "quang", email: "quang@branch-a.mindx.edu.vn", writeToken: true });
            subClassMod.recordLmsVerifiedClassesForActiveAccount([clsUnowned], { mode: "merge" });

            // Account B (SAME username prefix `quang`, DIFFERENT domain) syncs clsUnowned with 0 attended slots & empty schedule
            setActiveTeacherAccount({ userId: "uid_p14_b", username: "quang", email: "quang@branch-b.mindx.edu.vn", writeToken: true });
            const det = subClassMod.detectSubstituteFromLmsSlots({
              slots: [{ _id: "slot_f1", index: 0, date: "2099-05-01", teachers: [], teacherAttendance: [], studentAttendance: [] }],
              classTeachers: [
                { isActive: true, teacher: { username: "quang@branch-a.mindx.edu.vn", email: "quang@branch-a.mindx.edu.vn", fullName: "GV A" } },
              ],
              currentTeacherUsername: "quang@branch-b.mindx.edu.vn",
              myScheduledSlotIds: new Set<string>(),
              classStatus: "RUNNING",
            });
            const upserted = subClassMod.upsertAutoDetectedSubstituteClass(clsUnowned, det);
            assert.equal(upserted, null, `upsertAutoDetectedSubstituteClass must NOT persist MAIN for unowned empty-schedule class, got ${JSON.stringify(upserted)}`);

            // Also run ClassSyncer.persistSyncedClassData directly with same-prefix cross-domain teacher A
            (syncClassMod.ClassSyncer as any).persistSyncedClassData({
              classId: clsUnowned,
              classCode: clsUnowned,
              jobId: "test-p14",
              sessions: [{ classId: clsUnowned, className: clsUnowned, sessionId: `${clsUnowned}_SESS_1`, sessionNumber: 1, topic: "Bài 1", date: "01/03/2026" }],
              students: [{ studentId: "UN_S1", classId: clsUnowned, fullName: "Học Viên Unowned", isActive: 1 }],
              classByIdGqlData: {
                status: "RUNNING",
                teachers: [
                  { isActive: true, teacher: { username: "quang@branch-a.mindx.edu.vn", email: "quang@branch-a.mindx.edu.vn", fullName: "GV A" } },
                ],
                slots: [{ _id: "slot_f1", index: 0, date: "2099-05-01", teachers: [], teacherAttendance: [], studentAttendance: [] }],
              },
              myScheduledSlotIds: new Set<string>(),
            });

            assert.equal(subClassMod.getSubstituteClassMeta(clsUnowned), null, "persistSyncedClassData must NOT write MAIN entry for unowned class");
            assert.equal(subClassMod.isClassOwnershipUnverifiedForActiveAccount(clsUnowned).unverified, true);
            assert.deepEqual(progressSvcMod.resolveTeacherProgressScope(clsUnowned).allowedSessionNumbers, []);
            assert.equal(
              subClassMod.matchesTeacherIdentifierStrict("quang@branch-a.mindx.edu.vn", "quang@branch-b.mindx.edu.vn"),
              false
            );
            assert.equal(
              subClassMod.matchesTeacherIdentifierStrict("quang@branch-b.mindx.edu.vn", "quang@branch-b.mindx.edu.vn"),
              true
            );
          }
        );
      }
    );

    // =========================================================================
    // [A07] Clean-clone snapshot & isolated temp-dir drift detection self-check
    // =========================================================================
    await runFixGroup(
      "A07",
      "Clean-clone protected snapshot (0..N playwright-auth/*.json + substitute/verified configs) & isolated temp-dir drift detection (modify/add/remove)",
      async (sub) => {
        await sub(
          "A07.1",
          "Clean clone (0 playwright-auth/*.json) & variable session-file counts pass cleanly with present/absent breakdown",
          () => {
            const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-a07-clean-"));
            try {
              fs.mkdirSync(path.join(sandbox, ".agents", "skills", "ponytail"), { recursive: true });
              fs.writeFileSync(path.join(sandbox, ".agents", "skills", "ponytail", "SKILL.md"), "# skill\n", "utf8");
              const snap0 = snapshotProtectedHashes(sandbox);
              assert.equal(snap0.size, PROTECTED_REAL_FILES.length);
              assert.equal(snap0.get("data/config/substitute_classes.json"), null);
              assert.equal(snap0.get("data/config/teacher_verified_classes.json"), null);
              const res0 = compareProtectedHashSnapshots(snap0, snapshotProtectedHashes(sandbox));
              assert.equal(res0.status, "PASS", res0.detail);
              assert.ok(res0.detail.includes("1 present unchanged"), res0.detail);
              assert.ok(res0.detail.includes(`${PROTECTED_REAL_FILES.length - 1} absent at both checkpoints`), res0.detail);

              // Add 2 dynamic playwright-auth/*.json files (1 new + 1 overlapping with PROTECTED_REAL_FILES)
              fs.mkdirSync(path.join(sandbox, "playwright-auth"), { recursive: true });
              fs.writeFileSync(path.join(sandbox, "playwright-auth", "lms_token_admin.json"), '{"role":"ADMIN"}', "utf8");
              fs.writeFileSync(path.join(sandbox, "playwright-auth", "lms_token_teacher.json"), '{"role":"TEACHER"}', "utf8");
              const snap2 = snapshotProtectedHashes(sandbox);
              assert.equal(snap2.size, PROTECTED_REAL_FILES.length + 1);
              const res2 = compareProtectedHashSnapshots(snap2, snapshotProtectedHashes(sandbox));
              assert.equal(res2.status, "PASS", res2.detail);
              assert.ok(res2.detail.includes("3 present unchanged"), res2.detail);
            } finally {
              fs.rmSync(sandbox, { recursive: true, force: true });
            }
          }
        );

        await sub(
          "A07.2",
          "Isolated temp-dir drift detection catches modify (hashA -> hashB), add (MISSING -> hash), and remove (hash -> MISSING)",
          () => {
            const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-a07-drift-"));
            try {
              fs.mkdirSync(path.join(sandbox, "data", "config"), { recursive: true });
              fs.mkdirSync(path.join(sandbox, "playwright-auth"), { recursive: true });
              fs.writeFileSync(path.join(sandbox, "data", "config", "substitute_classes.json"), '{"v":1}', "utf8");
              fs.writeFileSync(path.join(sandbox, "data", "config", "teacher_verified_classes.json"), '{"v":1}', "utf8");

              const before = snapshotProtectedHashes(sandbox);

              // Modify teacher_verified_classes.json, remove substitute_classes.json, add new playwright-auth session JSON
              fs.writeFileSync(path.join(sandbox, "data", "config", "teacher_verified_classes.json"), '{"v":2}', "utf8");
              fs.unlinkSync(path.join(sandbox, "data", "config", "substitute_classes.json"));
              fs.writeFileSync(path.join(sandbox, "playwright-auth", "leaked_session.json"), '{"leaked":true}', "utf8");

              const after = snapshotProtectedHashes(sandbox);
              const res = compareProtectedHashSnapshots(before, after);
              assert.equal(res.status, "FAIL", `Expected drift FAIL, got ${res.status}: ${res.detail}`);
              assert.ok(
                res.detail.includes("changed (1):") && res.detail.includes("data/config/teacher_verified_classes.json"),
                res.detail
              );
              assert.ok(
                res.detail.includes("added (1):") && res.detail.includes("playwright-auth/leaked_session.json (MISSING ->"),
                res.detail
              );
              assert.ok(
                res.detail.includes("removed (1):") &&
                  res.detail.includes("data/config/substitute_classes.json") &&
                  res.detail.includes("-> MISSING)"),
                res.detail
              );
            } finally {
              fs.rmSync(sandbox, { recursive: true, force: true });
            }
          }
        );
      }
    );
  } finally {
    GoogleGenerativeAI.prototype.getGenerativeModel = origGetGenerativeModel;
    (lmsHttpMod.lmsHttpClient as any).listClasses = origListClasses;

    try {
      if (browser) await browser.close();
    } catch {}
    try {
      if (drawerServer) await drawerServer.close();
    } catch {}

    try {
      closeDb();
    } catch {}
    for (const [k, v] of Object.entries(origEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    } catch {}

    const afterHashes = snapshotProtectedHashes(repoRoot);
    const integrityCheck = compareProtectedHashSnapshots(beforeHashes, afterHashes);
    console.log(`\n[DATA-INTEGRITY] ${integrityCheck.status}: ${integrityCheck.detail}`);
    if (integrityCheck.status !== "PASS") {
      throw new Error(`CRITICAL REAL-DATA DRIFT DETECTED: ${integrityCheck.detail}`);
    }
  }

  const ordered = [...groupResults].sort((a, b) => a.id.localeCompare(b.id));
  const passedGroups = ordered.filter((g) => g.ok).length;
  const failedGroups = ordered.length - passedGroups;
  const totalSubs = ordered.reduce((acc, g) => acc + g.subChecks.length, 0);
  const passedSubs = ordered.reduce((acc, g) => acc + g.subChecks.filter((s) => s.ok).length, 0);
  const failedSubs = totalSubs - passedSubs;

  console.log("\n=== ORDERED SUMMARY ([FIX-01]..[FIX-07]) ===");
  for (const g of ordered) {
    const subPass = g.subChecks.filter((s) => s.ok).length;
    console.log(`  ${g.ok ? "PASS" : "FAIL"}  [${g.id}] (${subPass}/${g.subChecks.length} sub-checks passed) ${g.title}`);
    for (const s of g.subChecks.filter((x) => !x.ok)) {
      console.log(`        RED  ${s.subId}: ${s.error}`);
    }
  }
  console.log(
    `\nGroups: ${passedGroups}/${ordered.length} PASSED, ${failedGroups}/${ordered.length} FAILED | Sub-checks: ${passedSubs}/${totalSubs} PASSED, ${failedSubs}/${totalSubs} FAILED.`
  );
  if (failedGroups > 0) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error("\n❌ FATAL ERROR in test-v3976-seven-fixes.ts:", err);
  process.exit(1);
});
