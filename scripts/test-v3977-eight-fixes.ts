/**
 * ISOLATED RED -> GREEN VERIFICATION SUITE — MindX Automation v3.9.77 (8 Findings: A01..A08)
 *
 * Clean-clone safe (ZERO hardcoded protected file count).
 * 100% hermetic in `os.tmpdir()` — ZERO writes to real `data/` or `playwright-auth/`, ZERO real network calls.
 *
 * Covers ALL 8 audit findings from `audit_review_v3.9.76.md`, `fix_plan_v3.9.77.md`, and `review_fix_plan_v3.9.77.md`:
 * - [A01]: Account ownership separation (userId !== teacherId, bare username collision, pre-upgrade
 *          wrongly-granted permissions in both classTeachers-only & teacherAttendance scenarios,
 *          mid-sync account switch guard, plus single-teacher / STRONG_V2 / MANUAL / token-expiry / legacy Teaching controls)
 * - [A02]: Coding BTVN vs Checkpoint isolation (Session 5 & 9 both orders 95->28 & 28->95, CP-only 28,
 *          missing ENTIRE score_matrix_cache at S5/S9, shared lessonId & columnId/lessonId conflict,
 *          pre-v3.9.77 SQLite DB idempotent migration x2 + preservation + non-duplicate migration error throw,
 *          plus regular Session 1 BTVN 95 control)
 * - [A03]: AI Prior Memory guard (4 phrasing variants across all 3 paths + draft preservation + 0 proposal leak,
 *          Vietnamese word-numbers & `lượt` + bold variants across all 3 paths, both-ends `"mười hai lần"` === 12,
 *          plus home-practice frequency / positive praise / exact word-count controls)
 * - [A04]: Future Session 1 (01/01/2099) with default NOT_SUBMITTED BTVN cell blocked (GET/POST/0 Gemini/0 cache)
 *          plus real score=0, early SUBMITTED_UNGRADED/REDO, and attended session controls
 * - [A05]: Real Playwright Chromium StudentProgressDrawer: textarea locked while AI POST pending,
 *          late response (cached:false & cached:true) never overwrites user edit, unlocks on success/error/abort/switch
 * - [A06]: Zalo new-homework extraction fail-closed for 1-word roster names in reminder prose (same-line & split-line)
 *          + preview/confirm block + safe controls (`hình minh họa`, `an toàn`, `bài học`)
 * - [A07]: `release-gate-verify.ts` PROTECTED_REAL_FILES includes substitute & verified JSONs,
 *          `compareProtectedHashSnapshots` explicitly reports present/absent/added/removed/changed & catches drift,
 *          `test-v3976-seven-fixes.ts` has NO hardcoded `=== 11` assertion
 * - [A08]: `test-substitute-class-v393.ts` isolates SUB-01 config dir so SUB-01..SUB-04 passes cleanly
 *          with empty `LMS_USERNAME=""` and different `LMS_USERNAME="other_teacher@mindx.edu.vn"`
 */

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import Database from "better-sqlite3";
import { NextRequest } from "next/server";
import { chromium, type Browser } from "playwright";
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

function sha256FileSafe(fullPath: string): string | null {
  if (!fs.existsSync(fullPath)) return null;
  return crypto.createHash("sha256").update(fs.readFileSync(fullPath)).digest("hex");
}

/**
 * Clean-clone safe real-data SHA-256 snapshot covering ALL protected files
 * (including `substitute_classes.json`, `teacher_verified_classes.json`, and any existing `playwright-auth/*.json`).
 */
function captureFullRealDataSnapshot(repoRoot: string): Map<string, string | null> {
  const targets = new Set<string>([
    ...PROTECTED_REAL_FILES,
    "data/config/substitute_classes.json",
    "data/config/teacher_verified_classes.json",
  ]);
  const pwAuthDir = path.join(repoRoot, "playwright-auth");
  if (fs.existsSync(pwAuthDir)) {
    for (const entry of fs.readdirSync(pwAuthDir, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.toLowerCase().endsWith(".json")) {
        targets.add(`playwright-auth/${entry.name}`);
      }
    }
  }
  const map = new Map<string, string | null>();
  for (const rel of Array.from(targets).sort()) {
    map.set(rel, sha256FileSafe(path.join(repoRoot, rel)));
  }
  return map;
}

function assertZeroRealDataDrift(
  before: Map<string, string | null>,
  after: Map<string, string | null>
): { presentCount: number; absentCount: number } {
  const allKeys = Array.from(new Set([...before.keys(), ...after.keys()])).sort();
  const drifted: string[] = [];
  let presentCount = 0;
  let absentCount = 0;
  for (const rel of allKeys) {
    const b = before.get(rel) ?? null;
    const a = after.get(rel) ?? null;
    if (b !== a) {
      drifted.push(`${rel} (${b?.slice(0, 10) || "ABSENT"} -> ${a?.slice(0, 10) || "ABSENT"})`);
    } else if (a !== null) {
      presentCount++;
    } else {
      absentCount++;
    }
  }
  if (drifted.length > 0) {
    throw new Error(`CRITICAL REAL-DATA DRIFT DETECTED: ${drifted.join(", ")}`);
  }
  return { presentCount, absentCount };
}

// ============================================================================
// Minimal Virtual DOM helpers for `/session-comments/page.tsx` preview check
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
      sourcefile: "drawer-harness-v3977.tsx",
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
<head><meta charset="utf-8" /><title>StudentProgressDrawer Harness v3.9.77</title></head>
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
}) {
  const { classId, studentId, studentName, upToSessionNumber, stars, excerpt } = params;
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
      teacherScopeKey: `scope_${classId}_${studentId}`,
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
        totalScopedSessions: 1,
        startedSessions: 1,
        presentCount: 1,
        lateCount: 0,
        absentCount: 0,
        unknownCount: 0,
        notStartedCount: 0,
        attendedCount: 1,
      },
      rewards: { totalStars: stars, totalMedals: 0 },
      issues: {
        totalUniqueIssueRecords: 0,
        totalIssueOccurrences: 0,
        sessionsWithIssuesCount: 0,
      },
      btvn: {
        assignedCount: 1,
        gradedCount: 1,
        submittedUngradedCount: 0,
        notSubmittedCount: 0,
        redoCount: 0,
        missingDataCount: 0,
        avgScore100: 90,
        submissionRatePct: 100,
      },
      checkpoints: [],
      session14: null,
      verifiedOrApprovedCommentsCount: 1,
    },
    timeline: [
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
        btvn: { status: "GRADED", score: 90, maxScore: 100, title: "Homework 1" },
        checkpoint: null,
        session14: null,
        commentStatus: "VERIFIED",
        hasVerifiedOrApprovedComment: true,
      },
    ],
    historyFingerprint: `fp_${classId}_${studentId}_${upToSessionNumber}_${stars}`,
    previewExcerpt: excerpt,
    previewExcerptHash: `hash_${studentId}_${stars}`,
    cachedAiSummary: null,
    cachedAiSummaryStale: false,
    canAnalyzeAi: true,
    aiUnavailableReason: null,
  };
}

/**
 * Helper to execute `scripts/test-substitute-class-v393.ts` up through `[SUB-04] PASSED!`
 * (stopping right before `[SUB-05]` boots a Next.js dev server) with isolated env & temp dirs.
 */
async function runSub01ToSub04InChild(params: {
  repoRoot: string;
  childTmpDir: string;
  lmsUsername: string;
}): Promise<{ ok: boolean; output: string; exitCode: number | null }> {
  const { repoRoot, childTmpDir, lmsUsername } = params;
  const emptyTokDir = path.join(childTmpDir, "tok");
  const emptyRoleDir = path.join(childTmpDir, "role");
  const innerTmp = path.join(childTmpDir, "tmp");
  fs.mkdirSync(emptyTokDir, { recursive: true });
  fs.mkdirSync(emptyRoleDir, { recursive: true });
  fs.mkdirSync(innerTmp, { recursive: true });

  return new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      ["--import", "tsx", path.join(repoRoot, "scripts", "test-substitute-class-v393.ts")],
      {
        cwd: repoRoot,
        env: {
          ...process.env,
          LMS_USERNAME: lmsUsername,
          TEACHING_USERNAME: lmsUsername,
          MINDX_USERNAME: lmsUsername,
          MINDX_LMS_TOKEN_DIR: emptyTokDir,
          MINDX_ROLE_STATE_DIR: emptyRoleDir,
          TMP: innerTmp,
          TEMP: innerTmp,
          TMPDIR: innerTmp,
        },
        stdio: ["ignore", "pipe", "pipe"],
      }
    );

    let output = "";
    let finished = false;
    let passedSub04 = false;

    const terminateChild = () => {
      try {
        if (child.pid && process.platform === "win32") {
          spawnSync("taskkill", ["/F", "/T", "/PID", String(child.pid)], { stdio: "ignore" });
        } else {
          child.kill("SIGKILL");
        }
      } catch {
        // ignore
      }
    };

    const done = (ok: boolean, code: number | null) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      resolve({ ok, output, exitCode: code });
    };

    const timer = setTimeout(() => {
      terminateChild();
      done(false, -1);
    }, 45_000);

    const onChunk = (chunk: Buffer) => {
      output += chunk.toString("utf8");
      if (!passedSub04 && output.includes("✅ [SUB-04] PASSED!")) {
        passedSub04 = true;
        terminateChild();
        done(true, 0);
      }
    };

    child.stdout?.on("data", onChunk);
    child.stderr?.on("data", onChunk);
    child.on("close", (code) => {
      done(passedSub04 || code === 0, code);
    });
    child.on("error", (err) => {
      output += `\nSPAWN_ERROR: ${err.message}`;
      done(false, -1);
    });
  });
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
  const beforeRealHashes = captureFullRealDataSnapshot(repoRoot);

  // 100% hermetic temp directories
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-v3977-eight-fixes-"));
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
    LMS_USERNAME: process.env.LMS_USERNAME,
    TEACHING_USERNAME: process.env.TEACHING_USERNAME,
    MINDX_USERNAME: process.env.MINDX_USERNAME,
    GEMINI_API_KEY: process.env.GEMINI_API_KEY,
    MINDX_ALLOW_TEST_HOSTS: process.env.MINDX_ALLOW_TEST_HOSTS,
    MINDX_LMS_API_READ: process.env.MINDX_LMS_API_READ,
    MINDX_DISABLE_SCHEDULER: process.env.MINDX_DISABLE_SCHEDULER,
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
  process.env.LMS_USERNAME = "teacher@a.example.org";
  process.env.TEACHING_USERNAME = "teacher@a.example.org";
  delete process.env.MINDX_USERNAME;
  process.env.GEMINI_API_KEY = "AIzaSyTestFakeKeyForV3977IsolatedOnly000000";

  // Dynamically import modules AFTER isolated env is configured
  const { GoogleGenerativeAI } = await import("@google/generative-ai");
  const sqliteMod = await import("../src/lib/db/sqlite");
  const jsonConfigMod = await import("../src/lib/db/json-config");
  const subClassMod = await import("../src/lib/classes/substitute-classes");
  const syncClassMod = await import("../src/lib/playwright/sync-class");
  const lmsHttpMod = await import("../src/lib/lms/lms-http-client");
  const progressSvcMod = await import("../src/lib/comments/student-progress-service");
  const qcGuardMod = await import("../src/lib/comments/comment-qc-guard");
  const commentGenMod = await import("../src/lib/gemini/comment-generator");
  const zaloRichMod = await import("../src/lib/zalo/zalo-rich-text");
  const zaloSumMod = await import("../src/lib/zalo/zalo-summary");
  const courseProgMod = await import("../src/lib/curriculum/course-progression");
  const quickTagMod = await import("../src/lib/quick-tags");
  const cpCompMod = await import("../src/lib/checkpoint/checkpoint-competency");
  const lmsClassUrlMod = await import("../src/lib/lms/lms-class-url");
  const hwCompMod = await import("../src/lib/report-card/homework-completion-helpers");
  const reportCardSyncMod = await import("../src/lib/report-card/report-card-batch-sync");
  const rcTeachingSyncMod = await import("../src/lib/playwright/teaching-report-card-sync");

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
  const { POST: reportCardSyncTeachingPOST } = await import(
    "../src/app/api/report-card/sync-teaching/route"
  );

  const {
    classSessionRepo,
    classroomSessionLogRepo,
    closeDb,
    computeHomeworkContentHash,
    computeReportCardContentHash,
    getDb,
    homeworkSubmissionRepo,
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

  const origListClasses = lmsHttpMod.lmsHttpClient.listClasses.bind(lmsHttpMod.lmsHttpClient);
  const origFindClassByCode = lmsHttpMod.lmsHttpClient.findClassByCode.bind(lmsHttpMod.lmsHttpClient);
  const origGetClassById = lmsHttpMod.lmsHttpClient.getClassById.bind(lmsHttpMod.lmsHttpClient);
  const origFetchSchedule = lmsHttpMod.lmsHttpClient.fetchMyTeacherScheduleSlotMap.bind(
    lmsHttpMod.lmsHttpClient
  );
  const origGetTeacherProfile = lmsHttpMod.lmsHttpClient.getTeacherProfileByCurrentToken.bind(
    lmsHttpMod.lmsHttpClient
  );

  let drawerServer: DrawerHarnessServer | null = null;
  let browser: Browser | null = null;

  const groupResults: GroupResult[] = [];
  const runGroup = async (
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
    tokenDir?: string;
  }) => {
    const dir = params.tokenDir || tmpTokenDir;
    process.env.LMS_USERNAME = params.email;
    process.env.TEACHING_USERNAME = params.email;
    delete process.env.MINDX_USERNAME;
    const tokenPath = path.join(dir, "lms_token_teacher.json");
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

  const resetConfigStoreFiles = (cfgDir = tmpConfigDir) => {
    for (const f of ["substitute_classes.json", "teacher_verified_classes.json"]) {
      const p = path.join(cfgDir, f);
      if (fs.existsSync(p)) fs.unlinkSync(p);
    }
  };

  try {
    console.log("=== [v3.9.77] ISOLATED EIGHT-FIXES VERIFICATION SUITE ([A01]..[A08]) ===");
    drawerServer = await startRealDrawerHarnessServer(repoRoot);
    browser = await chromium.launch({ headless: true });

    // =========================================================================
    // [A01] Account Ownership Isolation, userId !== teacherId, Pre-Upgrade Quarantine & Mid-Sync Guard
    // =========================================================================
    await runGroup(
      "A01",
      "Account ownership separation (bare username collision, userId!=teacherId, pre-upgrade quarantine, mid-sync switch, controls)",
      async (sub) => {
        const subPath = path.join(tmpConfigDir, "substitute_classes.json");
        const verPath = path.join(tmpConfigDir, "teacher_verified_classes.json");

        await sub(
          "A01.1",
          "Bare username 'teacher' across distinct emails/userIds/teacherIds (TID_A != UID_A): B stays unverified (0 sessions, hidden name, AI 400, 0 calls)",
          async () => {
            resetConfigStoreFiles();
            const cls = "VT-A01BARE";
            const stuId = "A01_S1";
            studentRepo.upsert({
              studentId: stuId,
              classId: cls,
              fullName: "Nguyễn Văn Hùng",
              isActive: 1,
            });
            classSessionRepo.upsert({
              classId: cls,
              className: cls,
              sessionId: `${cls}_SESS_1`,
              sessionNumber: 1,
              topic: "Bài 1",
              date: "01/03/2026",
            });
            classroomSessionLogRepo.upsertBatch([
              {
                classId: cls,
                sessionNumber: 1,
                studentId: stuId,
                attendanceStatus: "PRESENT",
                stars: 3,
                medals: 0,
              },
            ]);

            // Account A owns class (UID_A !== TID_A)
            setActiveTeacherAccount({
              userId: "UID_A",
              username: "teacher",
              email: "teacher@a.example.org",
              writeToken: true,
            });
            (syncClassMod.ClassSyncer as any).persistSyncedClassData({
              jobId: "a01_sync_a",
              classId: cls,
              classCode: cls,
              sessions: [
                {
                  classId: cls,
                  className: cls,
                  sessionId: `${cls}_SESS_1`,
                  sessionNumber: 1,
                  topic: "Bài 1",
                  date: "01/03/2026",
                },
              ],
              students: [
                { studentId: stuId, classId: cls, fullName: "Nguyễn Văn Hùng", isActive: 1 },
              ],
              classByIdGqlData: {
                status: "RUNNING",
                teachers: [
                  {
                    isActive: true,
                    teacher: {
                      id: "TID_A",
                      username: "teacher",
                      email: "teacher@a.example.org",
                      fullName: "Thầy A",
                    },
                  },
                ],
                slots: [
                  {
                    _id: "slot_a01_1",
                    index: 0,
                    date: "2026-03-01",
                    teachers: [
                      {
                        isActive: true,
                        teacher: {
                          id: "TID_A",
                          username: "teacher",
                          email: "teacher@a.example.org",
                          fullName: "Thầy A",
                        },
                      },
                    ],
                    teacherAttendance: [],
                    studentAttendance: [],
                  },
                ],
              },
              myScheduledSlotIds: new Set(["slot_a01_1"]),
              currentTeacherId: "TID_A",
            });

            // Switch to Account B (same short username 'teacher', distinct email/UID_B/TID_B)
            setActiveTeacherAccount({
              userId: "UID_B",
              username: "teacher",
              email: "teacher@b.example.org",
              writeToken: true,
            });

            // Before B syncs: student.fullName MUST be hidden on unverified GET /api/student-progress
            const getBefore = await (
              await progressGET(
                makeLocalRequest(
                  `http://127.0.0.1:3000/api/student-progress?classId=${cls}&studentId=${stuId}&upToSession=1`
                )
              )
            ).json();
            const a01Errors: string[] = [];
            if (getBefore.timeline.length !== 0) {
              a01Errors.push(`B before sync saw ${getBefore.timeline.length} sessions`);
            }
            if (getBefore.student.fullName !== "") {
              a01Errors.push(`before-sync fullName='${getBefore.student.fullName}' (expected '')`);
            }

            // B runs class sync receiving A's teacher.id=TID_A with bare username="teacher" (NO email field!)
            (syncClassMod.ClassSyncer as any).persistSyncedClassData({
              jobId: "a01_sync_b",
              classId: cls,
              classCode: cls,
              sessions: [
                {
                  classId: cls,
                  className: cls,
                  sessionId: `${cls}_SESS_1`,
                  sessionNumber: 1,
                  topic: "Bài 1",
                  date: "01/03/2026",
                },
              ],
              students: [
                { studentId: stuId, classId: cls, fullName: "Nguyễn Văn Hùng", isActive: 1 },
              ],
              classByIdGqlData: {
                status: "RUNNING",
                teachers: [
                  {
                    isActive: true,
                    teacher: {
                      id: "TID_A",
                      username: "teacher",
                      fullName: "Thầy A",
                    },
                  },
                ],
                slots: [
                  {
                    _id: "slot_a01_1",
                    index: 0,
                    date: "2026-03-01",
                    teachers: [
                      {
                        isActive: true,
                        teacher: {
                          id: "TID_A",
                          username: "teacher",
                          fullName: "Thầy A",
                        },
                      },
                    ],
                    teacherAttendance: [
                      {
                        teacher: {
                          id: "TID_A",
                          username: "teacher",
                          fullName: "Thầy A",
                        },
                        status: "PRESENT",
                      },
                    ],
                    studentAttendance: [],
                  },
                ],
              },
              myScheduledSlotIds: new Set<string>(),
              currentTeacherId: "TID_B",
            });

            const unvAfter = subClassMod.isClassOwnershipUnverifiedForActiveAccount(cls);
            const getAfter = await (
              await progressGET(
                makeLocalRequest(
                  `http://127.0.0.1:3000/api/student-progress?classId=${cls}&studentId=${stuId}&upToSession=1`
                )
              )
            ).json();
            geminiCallCount = 0;
            const postAfter = await progressAiPOST(
              makeLocalRequest("http://127.0.0.1:3000/api/student-progress/ai-summary", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                  classId: cls,
                  studentId: stuId,
                  upToSession: 1,
                  expectedHistoryFingerprint: getAfter.historyFingerprint,
                  expectedTeacherScopeKey: getAfter.scope.teacherScopeKey,
                  forceRefresh: false,
                }),
              })
            );

            if (unvAfter.unverified !== true) {
              a01Errors.push(`after-sync unverified=${unvAfter.unverified}`);
            }
            if (getAfter.timeline.length !== 0) {
              a01Errors.push(`after-sync sessions=${getAfter.timeline.length} (stars=${getAfter.overview?.rewards?.totalStars})`);
            }
            if (getAfter.student.fullName !== "") {
              a01Errors.push(`after-sync fullName='${getAfter.student.fullName}'`);
            }
            if (getAfter.canAnalyzeAi !== false) {
              a01Errors.push(`after-sync canAnalyzeAi=${getAfter.canAnalyzeAi}`);
            }
            if (postAfter.status !== 400 || geminiCallCount !== 0) {
              a01Errors.push(`after-sync AI POST http=${postAfter.status}, calls=${geminiCallCount}`);
            }
            assert.equal(a01Errors.length, 0, a01Errors.join("; "));
          }
        );

        await sub(
          "A01.2",
          "Pre-upgrade v3.9.76 wrongly-granted permissions (a: classTeachers only & b: with teacherAttendance, no STRONG_V2): B sees 0 sessions, fullName='', cachedAiSummary=null, AI 400; A still works",
          async () => {
            resetConfigStoreFiles();
            const clsAOnly = "VT-A01PREA";
            const clsWithAtt = "VT-A01PREB";
            const stuA = "PRE_S1";
            const stuB = "PRE_S2";

            for (const [cls, stuId, fullName] of [
              [clsAOnly, stuA, "Trần Minh Quân"],
              [clsWithAtt, stuB, "Lê Hoàng Phúc"],
            ] as const) {
              studentRepo.upsert({ studentId: stuId, classId: cls, fullName, isActive: 1 });
              classSessionRepo.upsert({
                classId: cls,
                className: cls,
                sessionId: `${cls}_SESS_1`,
                sessionNumber: 1,
                topic: "Bài 1",
                date: "01/03/2026",
              });
              classroomSessionLogRepo.upsertBatch([
                {
                  classId: cls,
                  sessionNumber: 1,
                  studentId: stuId,
                  attendanceStatus: "PRESENT",
                  stars: 3,
                  medals: 0,
                },
              ]);
            }

            // Construct EXACT pre-v3.9.77 disk state where B was wrongly granted permissions
            // in BOTH scenario (a) classTeachers-only (verified store v1 only)
            // and scenario (b) teacherAttendance (verified store v1 + substitute_classes AUTO without verificationTier:"STRONG_V2")
            const nowIso = new Date().toISOString();
            fs.writeFileSync(
              verPath,
              JSON.stringify(
                {
                  schemaVersion: 1,
                  lastActiveOwnerKey: "uid:UID_B",
                  lastActiveAliases: ["uid:UID_B", "email:teacher@b.example.org"],
                  accounts: {
                    "uid:UID_A": {
                      ownerKey: "uid:UID_A",
                      accountAliases: ["uid:UID_A", "email:teacher@a.example.org"],
                      verifiedClassCodes: [clsAOnly, clsWithAtt],
                      lastLmsRefreshAt: nowIso,
                      updatedAt: nowIso,
                    },
                    "uid:UID_B": {
                      ownerKey: "uid:UID_B",
                      accountAliases: ["uid:UID_B", "email:teacher@b.example.org"],
                      verifiedClassCodes: [clsAOnly, clsWithAtt],
                      lastLmsRefreshAt: nowIso,
                      updatedAt: nowIso,
                    },
                  },
                },
                null,
                2
              ),
              "utf8"
            );

            fs.writeFileSync(
              subPath,
              JSON.stringify(
                {
                  __schemaVersion: 2,
                  __byAccount: {
                    "uid:UID_A": {
                      ownerKey: "uid:UID_A",
                      accountAliases: ["uid:UID_A", "email:teacher@a.example.org"],
                      updatedAt: nowIso,
                      classes: {
                        [clsWithAtt]: {
                          classCode: clsWithAtt,
                          role: "MAIN",
                          isSubstitute: false,
                          source: "AUTO",
                          substituteSessions: [],
                          myScheduledSessions: [1],
                          ownerAccountKey: "uid:UID_A",
                          accountAliases: ["uid:UID_A", "email:teacher@a.example.org"],
                          updatedAt: nowIso,
                        },
                      },
                    },
                    "uid:UID_B": {
                      ownerKey: "uid:UID_B",
                      accountAliases: ["uid:UID_B", "email:teacher@b.example.org"],
                      updatedAt: nowIso,
                      classes: {
                        // Pre-v3.9.77 wrongly-granted AUTO entry (NO verificationTier: "STRONG_V2")
                        [clsWithAtt]: {
                          classCode: clsWithAtt,
                          role: "MAIN",
                          isSubstitute: false,
                          source: "AUTO",
                          substituteSessions: [],
                          myScheduledSessions: [1],
                          ownerAccountKey: "uid:UID_B",
                          accountAliases: ["uid:UID_B", "email:teacher@b.example.org"],
                          updatedAt: nowIso,
                        },
                      },
                    },
                  },
                },
                null,
                2
              ),
              "utf8"
            );

            // Seed old cached AI summary rows for B under both classes to ensure cachedAiSummary === null
            setActiveTeacherAccount({
              userId: "UID_B",
              username: "teacher",
              email: "teacher@b.example.org",
              writeToken: true,
            });
            for (const [cls, stuId] of [
              [clsAOnly, stuA],
              [clsWithAtt, stuB],
            ] as const) {
              const scopeKey = `uid:UID_B|MAIN|ALL`;
              studentProgressSummaryRepo.upsert({
                teacherScopeKey: scopeKey,
                classId: cls,
                studentId: stuId,
                upToSessionNumber: 1,
                templateVersion: progressSvcMod.PROGRESS_AI_TEMPLATE_VERSION,
                historyFingerprint: "old_fp",
                excerptHash: "old_hash",
                summaryJson: JSON.stringify({
                  strengthsHighlight: "OLD_LEAKED_SUMMARY",
                  progressTrendAndNotes: "OLD_LEAKED_TREND",
                  parentGuidance: "OLD_LEAKED_GUIDANCE",
                }),
              });
            }

            // Check B immediately after upgrade AND after B receives empty LMS class list (`mode: "replace"`)
            for (const phase of ["immediate_post_upgrade", "after_empty_replace"] as const) {
              if (phase === "after_empty_replace") {
                subClassMod.recordLmsVerifiedClassesForActiveAccount([], { mode: "replace" });
              }
              for (const [label, cls, stuId] of [
                ["scenario_a_classTeachers", clsAOnly, stuA],
                ["scenario_b_teacherAttendance", clsWithAtt, stuB],
              ] as const) {
                const dto = await (
                  await progressGET(
                    makeLocalRequest(
                      `http://127.0.0.1:3000/api/student-progress?classId=${cls}&studentId=${stuId}&upToSession=1`
                    )
                  )
                ).json();
                geminiCallCount = 0;
                const aiRes = await progressAiPOST(
                  makeLocalRequest("http://127.0.0.1:3000/api/student-progress/ai-summary", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                      classId: cls,
                      studentId: stuId,
                      upToSession: 1,
                      expectedHistoryFingerprint: dto.historyFingerprint,
                      expectedTeacherScopeKey: dto.scope.teacherScopeKey,
                      forceRefresh: false,
                    }),
                  })
                );
                assert.equal(
                  dto.timeline.length,
                  0,
                  `[${phase}/${label}] B still saw ${dto.timeline.length} sessions!`
                );
                assert.equal(
                  dto.student.fullName,
                  "",
                  `[${phase}/${label}] B still saw fullName='${dto.student.fullName}'!`
                );
                assert.equal(
                  dto.cachedAiSummary,
                  null,
                  `[${phase}/${label}] B received non-null cachedAiSummary!`
                );
                assert.equal(
                  dto.canAnalyzeAi,
                  false,
                  `[${phase}/${label}] B still had canAnalyzeAi=${dto.canAnalyzeAi}`
                );
                assert.equal(
                  aiRes.status,
                  400,
                  `[${phase}/${label}] Expected AI POST 400 for B, got ${aiRes.status}`
                );
                assert.equal(geminiCallCount, 0);
              }
            }

            // Meanwhile A syncs with A's real LMS data (UID_A !== TID_A) and works normally!
            setActiveTeacherAccount({
              userId: "UID_A",
              username: "teacher",
              email: "teacher@a.example.org",
              writeToken: true,
            });
            for (const [cls, stuId, fullName] of [
              [clsAOnly, stuA, "Trần Minh Quân"],
              [clsWithAtt, stuB, "Lê Hoàng Phúc"],
            ] as const) {
              (syncClassMod.ClassSyncer as any).persistSyncedClassData({
                jobId: `a01_a_resync_${cls}`,
                classId: cls,
                classCode: cls,
                sessions: [
                  {
                    classId: cls,
                    className: cls,
                    sessionId: `${cls}_SESS_1`,
                    sessionNumber: 1,
                    topic: "Bài 1",
                    date: "01/03/2026",
                  },
                ],
                students: [{ studentId: stuId, classId: cls, fullName, isActive: 1 }],
                classByIdGqlData: {
                  status: "RUNNING",
                  teachers: [
                    {
                      isActive: true,
                      teacher: {
                        id: "TID_A",
                        username: "teacher",
                        email: "teacher@a.example.org",
                        fullName: "Thầy A",
                      },
                    },
                  ],
                  slots: [
                    {
                      _id: `slot_${cls}_1`,
                      index: 0,
                      date: "2026-03-01",
                      teachers: [
                        {
                          isActive: true,
                          teacher: {
                            id: "TID_A",
                            username: "teacher",
                            email: "teacher@a.example.org",
                            fullName: "Thầy A",
                          },
                        },
                      ],
                      teacherAttendance: [],
                      studentAttendance: [],
                    },
                  ],
                },
                myScheduledSlotIds: new Set([`slot_${cls}_1`]),
                currentTeacherId: "TID_A",
              });

              const aDto = await (
                await progressGET(
                  makeLocalRequest(
                    `http://127.0.0.1:3000/api/student-progress?classId=${cls}&studentId=${stuId}&upToSession=1`
                  )
                )
              ).json();
              assert.equal(aDto.timeline.length, 1, `Rightful owner A lost session access for ${cls}`);
              assert.equal(aDto.student.fullName, fullName, `Rightful owner A lost student fullName`);
              assert.equal(aDto.canAnalyzeAi, true, `Rightful owner A must have canAnalyzeAi=true`);
            }
          }
        );

        await sub(
          "A01.3",
          "Account switch mid-sync (expectedOwnerAccountKey mismatch): A starts scan, switches to B before persist -> A's class is NOT persisted to B",
          async () => {
            resetConfigStoreFiles();
            const clsMidList = "VT-A01MIDL";
            const clsMidSingle = "VT-A01MIDS";
            const stuMid = "MID_S1";

            studentRepo.upsert({
              studentId: stuMid,
              classId: clsMidSingle,
              fullName: "Đặng Minh Khôi",
              isActive: 1,
            });
            classSessionRepo.upsert({
              classId: clsMidSingle,
              className: clsMidSingle,
              sessionId: `${clsMidSingle}_SESS_1`,
              sessionNumber: 1,
              topic: "Bài 1",
              date: "01/03/2026",
            });

            // 1) Mid-sync account switch during fetchRunningClasses
            setActiveTeacherAccount({
              userId: "UID_A",
              username: "teacher",
              email: "teacher@a.example.org",
              writeToken: true,
            });
            (lmsHttpMod.lmsHttpClient as any).listClasses = async (_role: any, opts: any) => {
              // Account switches from A -> B right before LMS returns A's classes!
              setActiveTeacherAccount({
                userId: "UID_B",
                username: "teacher",
                email: "teacher@b.example.org",
                writeToken: true,
              });
              return opts?.status_in?.includes("RUNNING")
                ? {
                    data: [
                      {
                        id: "65f0000000000000000000a1",
                        name: clsMidList,
                        course: { name: "Python Basic" },
                        centre: { shortName: "VT" },
                      },
                    ],
                    total: 1,
                  }
                : { data: [], total: 0 };
            };
            await syncClassMod.ClassSyncer.fetchRunningClasses({ persistToConfig: true });

            // B MUST NOT have received clsMidList!
            const bVerifiedAfterList = subClassMod.inspectTeacherVerifiedClassesForClass(clsMidList);
            assert.equal(
              bVerifiedAfterList.isVerifiedForActiveAccount,
              false,
              `Mid-sync account switch persisted A's class ${clsMidList} into B's teacher_verified_classes.json!`
            );

            // 2) Direct expectedOwnerKey guard on recordLmsVerifiedClassesForActiveAccount
            setActiveTeacherAccount({
              userId: "UID_B",
              username: "teacher",
              email: "teacher@b.example.org",
              writeToken: true,
            });
            (subClassMod.recordLmsVerifiedClassesForActiveAccount as any)(["VT-A01DIRECT"], {
              mode: "merge",
              expectedOwnerKey: "uid:UID_A",
            });
            assert.equal(
              subClassMod.inspectTeacherVerifiedClassesForClass("VT-A01DIRECT")
                .isVerifiedForActiveAccount,
              false,
              "recordLmsVerifiedClassesForActiveAccount persisted class despite expectedOwnerKey mismatch!"
            );

            // 3) Direct expectedOwnerAccountKey guard on persistSyncedClassData
            (syncClassMod.ClassSyncer as any).persistSyncedClassData({
              jobId: "a01_mid_single",
              classId: clsMidSingle,
              classCode: clsMidSingle,
              expectedOwnerAccountKey: "uid:UID_A",
              currentTeacherId: "TID_A",
              sessions: [
                {
                  classId: clsMidSingle,
                  className: clsMidSingle,
                  sessionId: `${clsMidSingle}_SESS_1`,
                  sessionNumber: 1,
                  topic: "Bài 1",
                  date: "01/03/2026",
                },
              ],
              students: [
                { studentId: stuMid, classId: clsMidSingle, fullName: "Đặng Minh Khôi", isActive: 1 },
              ],
              classByIdGqlData: {
                status: "RUNNING",
                teachers: [
                  {
                    isActive: true,
                    teacher: {
                      id: "TID_A",
                      username: "teacher",
                      email: "teacher@a.example.org",
                      fullName: "Thầy A",
                    },
                  },
                ],
                slots: [
                  {
                    _id: "slot_mid_1",
                    index: 0,
                    date: "2026-03-01",
                    teachers: [
                      {
                        isActive: true,
                        teacher: {
                          id: "TID_A",
                          username: "teacher",
                          email: "teacher@a.example.org",
                          fullName: "Thầy A",
                        },
                      },
                    ],
                    teacherAttendance: [],
                    studentAttendance: [],
                  },
                ],
              },
              myScheduledSlotIds: new Set(["slot_mid_1"]),
            });
            assert.equal(
              subClassMod.inspectTeacherVerifiedClassesForClass(clsMidSingle)
                .isVerifiedForActiveAccount,
              false,
              `persistSyncedClassData persisted A's class ${clsMidSingle} to B despite expectedOwnerAccountKey mismatch!`
            );
            assert.equal(
              subClassMod.getSubstituteClassMeta(clsMidSingle),
              null,
              `persistSyncedClassData wrote substitute entry for B despite expectedOwnerAccountKey mismatch!`
            );
          }
        );

        await sub(
          "A01.4",
          "Controls: valid single-teacher machine, valid SUBSTITUTE (STRONG_V2) & MANUAL preserved, token expiry (UID_A!=TID_A) no self-lock, legacy unowned Teaching write-guard intact",
          async () => {
            // (a) Valid single-teacher machine in fresh isolated config dir
            const singleCfgDir = path.join(tmpRoot, "a01-single-teacher-cfg");
            const singleTokDir = path.join(tmpRoot, "a01-single-teacher-tok");
            fs.mkdirSync(singleCfgDir, { recursive: true });
            fs.mkdirSync(singleTokDir, { recursive: true });
            fs.copyFileSync(realSyllabusPath, path.join(singleCfgDir, "courses_syllabus.json"));
            const prevCfg = process.env.MINDX_CONFIG_DIR;
            const prevTok = process.env.MINDX_LMS_TOKEN_DIR;
            try {
              process.env.MINDX_CONFIG_DIR = singleCfgDir;
              process.env.MINDX_LMS_TOKEN_DIR = singleTokDir;
              const clsSingle = "VT-A01SOLO";
              studentRepo.upsert({
                studentId: "SOLO_S1",
                classId: clsSingle,
                fullName: "Nguyễn Solo",
                isActive: 1,
              });
              classSessionRepo.upsert({
                classId: clsSingle,
                className: clsSingle,
                sessionId: `${clsSingle}_SESS_1`,
                sessionNumber: 1,
                topic: "Bài 1",
                date: "01/03/2026",
              });
              classroomSessionLogRepo.upsertBatch([
                {
                  classId: clsSingle,
                  sessionNumber: 1,
                  studentId: "SOLO_S1",
                  attendanceStatus: "PRESENT",
                  stars: 2,
                  medals: 0,
                },
              ]);
              setActiveTeacherAccount({
                userId: "UID_SOLO",
                username: "solo_gv",
                email: "solo_gv@mindx.edu.vn",
                writeToken: true,
                tokenDir: singleTokDir,
              });
              (syncClassMod.ClassSyncer as any).persistSyncedClassData({
                jobId: "a01_solo",
                classId: clsSingle,
                classCode: clsSingle,
                sessions: [
                  {
                    classId: clsSingle,
                    className: clsSingle,
                    sessionId: `${clsSingle}_SESS_1`,
                    sessionNumber: 1,
                    topic: "Bài 1",
                    date: "01/03/2026",
                  },
                ],
                students: [
                  { studentId: "SOLO_S1", classId: clsSingle, fullName: "Nguyễn Solo", isActive: 1 },
                ],
                classByIdGqlData: {
                  status: "RUNNING",
                  teachers: [{ isActive: true, teacher: { username: "solo_gv", fullName: "GV Solo" } }],
                  slots: [
                    {
                      _id: "slot_solo_1",
                      index: 0,
                      date: "2026-03-01",
                      teachers: [{ isActive: true, teacher: { username: "solo_gv", fullName: "GV Solo" } }],
                      teacherAttendance: [],
                      studentAttendance: [],
                    },
                  ],
                },
                myScheduledSlotIds: new Set(["slot_solo_1"]),
              });
              const soloDto = await (
                await progressGET(
                  makeLocalRequest(
                    `http://127.0.0.1:3000/api/student-progress?classId=${clsSingle}&studentId=SOLO_S1&upToSession=1`
                  )
                )
              ).json();
              assert.equal(soloDto.timeline.length, 1, `Single-teacher machine must work normally (got ${soloDto.timeline.length} sessions)`);
              assert.equal(soloDto.overview.rewards.totalStars, 2);
              assert.equal(soloDto.canAnalyzeAi, true);
            } finally {
              process.env.MINDX_CONFIG_DIR = prevCfg;
              process.env.MINDX_LMS_TOKEN_DIR = prevTok;
            }

            // (b) Valid SUBSTITUTE (STRONG_V2) & MANUAL preserved across replace([]) + (c) token expiry of A (UID_A!=TID_A)
            resetConfigStoreFiles();
            const clsMainA = "VT-A01OWN";
            const clsSubV2 = "VT-A01SUBV2";
            const clsMan = "VT-A01MAN";
            const clsLegacy = "VT-A01LEG";
            for (const [cls, sid] of [
              [clsMainA, "OWN_S1"],
              [clsSubV2, "SUBV2_S1"],
              [clsMan, "MAN_S1"],
            ] as const) {
              studentRepo.upsert({ studentId: sid, classId: cls, fullName: "Học Viên Control", isActive: 1 });
              for (let s = 1; s <= 6; s++) {
                classSessionRepo.upsert({
                  classId: cls,
                  className: cls,
                  sessionId: `${cls}_SESS_${s}`,
                  sessionNumber: s,
                  topic: `Bài ${s}`,
                  date: `0${s}/03/2026`,
                });
              }
              classroomSessionLogRepo.upsertBatch([
                {
                  classId: cls,
                  sessionNumber: 5,
                  studentId: sid,
                  attendanceStatus: "PRESENT",
                  stars: 2,
                  medals: 0,
                },
              ]);
            }

            setActiveTeacherAccount({
              userId: "UID_A",
              username: "teacher",
              email: "teacher@a.example.org",
              writeToken: true,
            });
            // Sync clsMainA strongly for A
            (syncClassMod.ClassSyncer as any).persistSyncedClassData({
              jobId: "a01_ctrl_main",
              classId: clsMainA,
              classCode: clsMainA,
              currentTeacherId: "TID_A",
              sessions: [
                { classId: clsMainA, className: clsMainA, sessionId: `${clsMainA}_SESS_5`, sessionNumber: 5, topic: "Bài 5", date: "05/03/2026" },
              ],
              students: [{ studentId: "OWN_S1", classId: clsMainA, fullName: "Học Viên Control", isActive: 1 }],
              classByIdGqlData: {
                status: "RUNNING",
                teachers: [{ isActive: true, teacher: { id: "TID_A", username: "teacher", email: "teacher@a.example.org", fullName: "GV A" } }],
                slots: [{ _id: "slot_own_5", index: 4, date: "2026-03-05", teachers: [{ isActive: true, teacher: { id: "TID_A", username: "teacher", email: "teacher@a.example.org", fullName: "GV A" } }], teacherAttendance: [], studentAttendance: [] }],
              },
              myScheduledSlotIds: new Set(["slot_own_5"]),
            });
            // Sync clsSubV2 as SUBSTITUTE (STRONG_V2) on Session 5
            (syncClassMod.ClassSyncer as any).persistSyncedClassData({
              jobId: "a01_ctrl_subv2",
              classId: clsSubV2,
              classCode: clsSubV2,
              currentTeacherId: "TID_A",
              sessions: [
                { classId: clsSubV2, className: clsSubV2, sessionId: `${clsSubV2}_SESS_5`, sessionNumber: 5, topic: "Bài 5", date: "05/03/2026" },
              ],
              students: [{ studentId: "SUBV2_S1", classId: clsSubV2, fullName: "Học Viên Control", isActive: 1 }],
              classByIdGqlData: {
                status: "RUNNING",
                teachers: [{ isActive: true, teacher: { id: "TID_OTHER", username: "gv_chinh", email: "gv_chinh@mindx.edu.vn", fullName: "GV Chính" } }],
                slots: [
                  { _id: "slot_sub_1", index: 0, date: "2026-03-01", teachers: [{ isActive: true, teacher: { id: "TID_OTHER", username: "gv_chinh", email: "gv_chinh@mindx.edu.vn", fullName: "GV Chính" } }], teacherAttendance: [], studentAttendance: [] },
                  { _id: "slot_sub_2", index: 1, date: "2026-03-02", teachers: [{ isActive: true, teacher: { id: "TID_OTHER", username: "gv_chinh", email: "gv_chinh@mindx.edu.vn", fullName: "GV Chính" } }], teacherAttendance: [], studentAttendance: [] },
                  { _id: "slot_sub_5", index: 4, date: "2026-03-05", teachers: [{ isActive: true, teacher: { id: "TID_A", username: "teacher", email: "teacher@a.example.org", fullName: "GV A" } }], teacherAttendance: [], studentAttendance: [] },
                ],
              },
              myScheduledSlotIds: new Set(["slot_sub_5"]),
            });
            // Manual SUBSTITUTE entry
            subClassMod.setManualClassRole({
              classCode: clsMan,
              role: "SUBSTITUTE",
              substituteSessions: [5],
              mainTeacherName: "GV Chính",
            });

            // Replace verified list with only clsMainA (simulating full LMS refresh where substitute class ended/not listed)
            subClassMod.recordLmsVerifiedClassesForActiveAccount([clsMainA], { mode: "replace" });

            assert.deepEqual(
              progressSvcMod.resolveTeacherProgressScope(clsSubV2).allowedSessionNumbers,
              [5],
              "Valid STRONG_V2 SUBSTITUTE must be preserved across replace()"
            );
            assert.deepEqual(
              progressSvcMod.resolveTeacherProgressScope(clsMan).allowedSessionNumbers,
              [5],
              "MANUAL substitute entry must be preserved across replace()"
            );

            // (c) Token expiry of rightful owner A (UID_A !== TID_A, token deleted, env keeps email)
            setActiveTeacherAccount({
              userId: null,
              username: "teacher",
              email: "teacher@a.example.org",
              writeToken: false,
            });
            assert.equal(
              subClassMod.isClassOwnershipUnverifiedForActiveAccount(clsMainA).unverified,
              false,
              "Token expiry of rightful owner A (UID_A!=TID_A) must NOT self-lock A"
            );
            const aExpiredDto = await (
              await progressGET(
                makeLocalRequest(
                  `http://127.0.0.1:3000/api/student-progress?classId=${clsMainA}&studentId=OWN_S1&upToSession=6`
                )
              )
            ).json();
            assert.equal(aExpiredDto.timeline.length, 6);
            assert.equal(aExpiredDto.canAnalyzeAi, true);

            // (d) Legacy unowned substitute entry retains Teaching write-guard
            const rawSub = fs.existsSync(subPath) ? JSON.parse(fs.readFileSync(subPath, "utf8")) : {};
            rawSub[clsLegacy] = {
              classCode: clsLegacy,
              role: "SUBSTITUTE",
              isSubstitute: true,
              source: "AUTO",
              mainTeacherName: "Cô Cũ",
              substituteSessions: [12],
              dismissed: false,
              dismissedAt: null,
              updatedAt: new Date().toISOString(),
            };
            fs.writeFileSync(subPath, JSON.stringify(rawSub, null, 2), "utf8");
            const rcSkip = await reportCardSyncMod.syncSingleClassReportCardFlow(clsLegacy, {
              allowSyntheticForTest: true,
            });
            assert.equal(rcSkip.outcome, "SKIPPED_UNCHANGED");
            const syncGuardRes = await teachingSyncPOST(
              new NextRequest("http://127.0.0.1:3000/api/teaching-projects/sync", {
                method: "POST",
                headers: {
                  host: "127.0.0.1:3000",
                  origin: "http://127.0.0.1:3000",
                  "content-type": "application/json",
                },
                body: JSON.stringify({ classCode: clsLegacy, expectedVersion: 1 }),
              })
            );
            assert.equal(syncGuardRes.status, 403, "Legacy unowned substitute Teaching sync must stay 403");
            const progGuardRes = await teachingProgressPOST(
              new NextRequest("http://127.0.0.1:3000/api/teaching-projects/progress", {
                method: "POST",
                headers: {
                  host: "127.0.0.1:3000",
                  origin: "http://127.0.0.1:3000",
                  "content-type": "application/json",
                },
                body: JSON.stringify({ classCode: clsLegacy, milestoneTaskCount: 1 }),
              })
            );
            assert.equal(
              progGuardRes.status,
              403,
              "Legacy unowned substitute Teaching progress must stay 403"
            );
          }
        );

        await sub(
          "A01.5",
          "R1[P1-1]: Multi-account pre-upgrade v1 quarantine stays intact when Account B syncs 1 legitimate class (mode: 'merge')",
          async () => {
            resetConfigStoreFiles();
            const clsW1 = "VT-R1P11W1";
            const clsW2 = "VT-R1P11W2";
            const clsOwnB = "VT-R1P11B1";
            for (const [cls, stuId, fullName] of [
              [clsW1, "P11_S1", "Nguyễn Bí Mật Một"],
              [clsW2, "P11_S2", "Trần Bí Mật Hai"],
              [clsOwnB, "P11_SB", "Lê Học Viên B"],
            ] as const) {
              studentRepo.upsert({ studentId: stuId, classId: cls, fullName, isActive: 1 });
              classSessionRepo.upsert({
                classId: cls,
                className: cls,
                sessionId: `${cls}_SESS_1`,
                sessionNumber: 1,
                topic: "Bài 1",
                date: "01/03/2026",
              });
              classroomSessionLogRepo.upsertBatch([
                {
                  classId: cls,
                  sessionNumber: 1,
                  studentId: stuId,
                  attendanceStatus: "PRESENT",
                  stars: 3,
                  medals: 0,
                },
              ]);
              sessionFeedbackRepo.upsert({
                classId: cls,
                sessionId: `${cls}_SESS_1`,
                studentId: stuId,
                attendanceStatus: "PRESENT",
                finalText:
                  "- **Điểm mạnh của học viên:** Con học tốt.\n\n- **Điểm cần cải thiện:** Con cần rèn thêm.\n\n- **Lời khuyên:** Ba mẹ đồng hành cùng con.",
                status: "VERIFIED",
              });
            }

            // Seed multi-account pre-upgrade v1 stores: Account A owns W1/W2, Account B wrongly got W1/W2 in v1
            const verifiedPath = path.join(tmpConfigDir, "teacher_verified_classes.json");
            fs.writeFileSync(
              verifiedPath,
              JSON.stringify(
                {
                  schemaVersion: 1,
                  lastActiveOwnerKey: "uid:UID_A",
                  accounts: {
                    "uid:UID_A": {
                      ownerKey: "uid:UID_A",
                      accountAliases: ["uid:UID_A", "email:teacher@a.example.org"],
                      verifiedClassCodes: [clsW1, clsW2],
                      verifiedSchemaVersion: 2,
                      lmsTeacherIds: ["TID_A"],
                      lastLmsRefreshAt: new Date().toISOString(),
                      updatedAt: new Date().toISOString(),
                    },
                    "uid:UID_B": {
                      ownerKey: "uid:UID_B",
                      accountAliases: ["uid:UID_B", "email:teacher@b.example.org"],
                      verifiedClassCodes: [clsW1, clsW2],
                      verifiedSchemaVersion: 1,
                      lastLmsRefreshAt: new Date().toISOString(),
                      updatedAt: new Date().toISOString(),
                    },
                  },
                },
                null,
                2
              ),
              "utf8"
            );
            const subPath = path.join(tmpConfigDir, "substitute_classes.json");
            fs.writeFileSync(
              subPath,
              JSON.stringify(
                {
                  schemaVersion: 2,
                  __byAccount: {
                    "uid:UID_B": {
                      ownerKey: "uid:UID_B",
                      accountAliases: ["uid:UID_B", "email:teacher@b.example.org"],
                      updatedAt: new Date().toISOString(),
                      classes: {
                        [clsW2]: {
                          classCode: clsW2,
                          role: "MAIN",
                          isSubstitute: false,
                          source: "AUTO",
                          mainTeacherName: "GV A",
                          substituteSessions: [],
                          dismissed: false,
                          dismissedAt: null,
                          updatedAt: new Date().toISOString(),
                        },
                      },
                    },
                  },
                },
                null,
                2
              ),
              "utf8"
            );

            setActiveTeacherAccount({
              userId: "UID_B",
              username: "teacher",
              email: "teacher@b.example.org",
              writeToken: true,
            });
            // B syncs ONE legitimate class of B's own via `mode: "merge"`
            subClassMod.recordLmsVerifiedClassesForActiveAccount([clsOwnB], { mode: "merge" });

            assert.equal(
              subClassMod.isClassOwnershipUnverifiedForActiveAccount(clsOwnB).unverified,
              false,
              "B's own merged v2 class must be verified"
            );
            for (const [cls, stuId] of [
              [clsW1, "P11_S1"],
              [clsW2, "P11_S2"],
            ] as const) {
              assert.equal(
                subClassMod.isClassOwnershipUnverifiedForActiveAccount(cls).unverified,
                true,
                `Pre-upgrade v1 class ${cls} MUST stay quarantined after B merged ${clsOwnB}!`
              );
              const dto = await (
                await progressGET(
                  makeLocalRequest(
                    `http://127.0.0.1:3000/api/student-progress?classId=${cls}&studentId=${stuId}&upToSession=2`
                  )
                )
              ).json();
              assert.equal(dto.timeline.length, 0, `${cls} leaked timeline sessions to B!`);
              assert.equal(dto.student.fullName, "", `${cls} leaked student fullName to B!`);
              assert.equal(dto.canAnalyzeAi, false, `${cls} unlocked AI for B!`);
              geminiCallCount = 0;
              const aiRes = await progressAiPOST(
                makeLocalRequest("http://127.0.0.1:3000/api/student-progress/ai-summary", {
                  method: "POST",
                  headers: { "Content-Type": "application/json" },
                  body: JSON.stringify({
                    classId: cls,
                    studentId: stuId,
                    upToSession: 2,
                    expectedHistoryFingerprint: dto.historyFingerprint,
                    expectedTeacherScopeKey: dto.scope.teacherScopeKey,
                    forceRefresh: false,
                  }),
                })
              );
              assert.equal(aiRes.status, 400);
              assert.equal(geminiCallCount, 0);
              const mem = progressSvcMod.buildPriorMemoryForSessionAi({
                classId: cls,
                studentId: stuId,
                currentSessionNumber: 2,
                targetFullName: "Secret",
                allClassStudentNames: ["Secret"],
              });
              assert.equal(mem.memoryText, "", `${cls} leaked prior memory to B!`);
            }

            // Revoking B's own class must clear both verifiedClassCodes & v2VerifiedClassCodes
            subClassMod.revokeAutoVerifiedOwnershipForActiveAccount(clsOwnB);
            assert.equal(
              subClassMod.isClassOwnershipUnverifiedForActiveAccount(clsOwnB).unverified,
              true,
              "Revoked class must be removed from v2VerifiedClassCodes too"
            );
          }
        );

        await sub(
          "A01.6",
          "R1[P1-2]: Single-class Report Card Teaching sync enforces 403 for SUBSTITUTE/TRANSFERRED_OUT and unverified accounts (0 Teaching HTTP calls)",
          async () => {
            resetConfigStoreFiles();
            const clsRc = "VT-R1RC01";
            setActiveTeacherAccount({
              userId: "UID_A",
              username: "teacher",
              email: "teacher@a.example.org",
              writeToken: true,
            });
            subClassMod.recordLmsVerifiedClassesForActiveAccount([clsRc], { mode: "replace" });

            const snap = {
              classId: clsRc,
              classCode: clsRc,
              isRobotics: false,
              scrapedAt: new Date().toISOString(),
              btvnSessions: [
                {
                  sessionNumber: 1,
                  title: "Bài 1",
                  hasTheory: true,
                  hasPractice: true,
                  practiceTaskCount: 1,
                  maxTheoryScore: 100,
                  maxPracticeScore: 100,
                },
              ],
              students: [
                {
                  studentId: "R1RC_S1",
                  fullName: "Nguyễn Văn An",
                  isActive: true,
                  btvnScores: {
                    1: {
                      sessionNumber: 1,
                      theoryRaw: 90,
                      theoryMax: 100,
                      practiceRaw: 85,
                      practiceMax: 100,
                    },
                  },
                  stageScores: {
                    cp1Theory: null,
                    cp1Practice: null,
                    cp1Competency: null,
                    cp2Theory: null,
                    cp2Practice: null,
                    cp2Competency: null,
                    finalProduct: null,
                    finalCompetency: null,
                  },
                },
              ],
            };
            reportCardRepo.saveLmsSnapshot(clsRc, snap as any);
            const draft = reportCardRepo.findOne(clsRc)!;
            const approved = reportCardRepo.approveReportCard(clsRc, draft.draftVersion);
            assert.equal(approved.success, true);

            let transportCalls = 0;
            const countingTransport = {
              async getStudents() {
                transportCalls++;
                return [{ id: 101, student_name: "Nguyễn Văn An", class_code: clsRc, status: "đang học" }];
              },
              async getExercises() {
                transportCalls++;
                return [];
              },
              async getScores() {
                transportCalls++;
                return [];
              },
              async addMultiExercise() {
                transportCalls++;
                return { success: true };
              },
              async saveScores() {
                transportCalls++;
                return { success: true };
              },
            };

            // Switch to unverified Account B (empty LMS refresh)
            setActiveTeacherAccount({
              userId: "UID_B",
              username: "teacher",
              email: "teacher@b.example.org",
              writeToken: true,
            });
            subClassMod.recordLmsVerifiedClassesForActiveAccount([], { mode: "replace" });

            const svcUnverified = await rcTeachingSyncMod.TeachingReportCardSyncService.syncReportCardToTeaching(
              clsRc,
              { expectedVersion: approved.record.draftVersion, transport: countingTransport as any }
            );
            assert.equal(svcUnverified.success, false);
            assert.equal(svcUnverified.statusCode, 403, `Expected 403 for unverified B, got ${svcUnverified.statusCode}`);
            assert.equal(transportCalls, 0, "Unverified B must make 0 Teaching HTTP calls");

            const apiUnverified = await reportCardSyncTeachingPOST(
              new NextRequest("http://127.0.0.1:3000/api/report-card/sync-teaching", {
                method: "POST",
                headers: {
                  host: "127.0.0.1:3000",
                  origin: "http://127.0.0.1:3000",
                  "content-type": "application/json",
                },
                body: JSON.stringify({ classId: clsRc, expectedVersion: approved.record.draftVersion }),
              })
            );
            assert.equal(apiUnverified.status, 403, "POST /api/report-card/sync-teaching must return 403 for unverified B");

            // Account A with SUBSTITUTE / TRANSFERRED_OUT manual role must also get 403 with 0 Teaching calls
            setActiveTeacherAccount({
              userId: "UID_A",
              username: "teacher",
              email: "teacher@a.example.org",
              writeToken: true,
            });
            subClassMod.setManualClassRole({ classCode: clsRc, role: "SUBSTITUTE" });
            const svcSub = await rcTeachingSyncMod.TeachingReportCardSyncService.syncReportCardToTeaching(
              clsRc,
              { expectedVersion: approved.record.draftVersion, transport: countingTransport as any }
            );
            assert.equal(svcSub.success, false);
            assert.equal(svcSub.statusCode, 403, "SUBSTITUTE class must return 403");
            assert.equal(transportCalls, 0);

            subClassMod.setManualClassRole({ classCode: clsRc, role: "TRANSFERRED_OUT" });
            const apiTrans = await reportCardSyncTeachingPOST(
              new NextRequest("http://127.0.0.1:3000/api/report-card/sync-teaching", {
                method: "POST",
                headers: {
                  host: "127.0.0.1:3000",
                  origin: "http://127.0.0.1:3000",
                  "content-type": "application/json",
                },
                body: JSON.stringify({ classId: clsRc, expectedVersion: approved.record.draftVersion }),
              })
            );
            assert.equal(apiTrans.status, 403, "TRANSFERRED_OUT class must return 403");
            assert.equal(transportCalls, 0);
          }
        );

        await sub(
          "A01.7",
          "R1[P2-5]: Single-teacher Playwright fallback with real GetClassById { id, fullName, username } (no email) still auto-detects SUBSTITUTE",
          async () => {
            resetConfigStoreFiles();
            setActiveTeacherAccount({
              userId: "UID_SOLO",
              username: "quangda",
              email: "quangda@mindx.net.vn",
              writeToken: false, // no API token -> Playwright fallback without currentTeacherId
            });
            const clsPwSub = "VT-R1PWSUB";
            const slots = Array.from({ length: 8 }, (_, idx) => {
              const isMySubSlot = idx === 7;
              return {
                id: `pw_slot_${idx + 1}`,
                index: idx,
                date: `2026-03-${String(idx + 1).padStart(2, "0")}`,
                teacherAttendance: [
                  {
                    role: { name: "Teacher" },
                    teacher: isMySubSlot
                      ? { id: "T_SOLO_1", fullName: "Đào Anh Quang", username: "quangda" }
                      : { id: "T_MAIN_9", fullName: "Cô Chính", username: "cochinh" },
                  },
                ],
              };
            });
            await (syncClassMod.ClassSyncer as any).persistSyncedClassData({
              jobId: "job_pw_sub_p25",
              classId: clsPwSub,
              classCode: clsPwSub,
              students: [{ studentId: "PW_S1", classId: clsPwSub, fullName: "Học Viên PW", isActive: 1 }],
              sessions: slots.map((s) => ({
                classId: clsPwSub,
                className: clsPwSub,
                sessionId: `${clsPwSub}_SESS_${s.index + 1}`,
                sessionNumber: s.index + 1,
                topic: `Bài ${s.index + 1}`,
                date: `0${s.index + 1}/03/2026`,
              })),
              latestActiveSessionId: `${clsPwSub}_SESS_8`,
              shouldSyncCompletion: false,
              preferLmsVerified: false,
              classByIdGqlData: {
                id: "CLS_PW_SUB",
                name: clsPwSub,
                status: "RUNNING",
                teachers: [
                  {
                    isActive: true,
                    role: { name: "Teacher" },
                    teacher: { id: "T_MAIN_9", fullName: "Cô Chính", username: "cochinh" },
                  },
                ],
                slots,
              },
            });
            const subMeta = subClassMod.getSubstituteClassMeta(clsPwSub);
            assert.ok(subMeta, "Single-teacher Playwright fallback failed to detect SUBSTITUTE class!");
            assert.equal(subMeta?.isSubstitute, true);
            assert.deepEqual(subMeta?.substituteSessions, [8]);
          }
        );

        await sub(
          "A01.8",
          "R2[P1-1]: Ambiguous bare-username fallback after token expiry fails CLOSED across all accounts & preserves SUBSTITUTE Teaching 403 shield",
          async () => {
            resetConfigStoreFiles();
            const clsMainA = "VT-FOMAINA";
            const clsSubA = "VT-FOSUBA";
            const clsMainB = "VT-FOMAINB";
            const clsSubB = "VT-FOSUBB";

            for (const [cls, stuId, fullName] of [
              [clsMainA, "FO_SA", "Nguyễn Mật Của A"],
              [clsSubA, "FO_SSA", "Trần Dạy Thay A"],
              [clsMainB, "FO_SB", "Lê Mật Của B"],
            ] as const) {
              studentRepo.upsert({ studentId: stuId, classId: cls, fullName, isActive: 1 });
              for (const sNum of [1, 2]) {
                classSessionRepo.upsert({
                  classId: cls,
                  className: cls,
                  sessionId: `${cls}_SESS_${sNum}`,
                  sessionNumber: sNum,
                  topic: `Bài ${sNum}`,
                  date: `0${sNum}/03/2026`,
                });
                classroomSessionLogRepo.upsertBatch([
                  {
                    classId: cls,
                    sessionNumber: sNum,
                    studentId: stuId,
                    attendanceStatus: "PRESENT",
                    stars: 2,
                    medals: 0,
                  },
                ]);
                sessionFeedbackRepo.upsert({
                  classId: cls,
                  sessionId: `${cls}_SESS_${sNum}`,
                  studentId: stuId,
                  attendanceStatus: "PRESENT",
                  finalText:
                    "- **Điểm mạnh của học viên:** Con học rất tập trung.\n\n- **Điểm cần cải thiện:** Cần rèn tốc độ.\n\n- **Lời khuyên:** Ba mẹ đồng hành cùng con.",
                  status: "VERIFIED",
                });
              }
            }

            // Account A (`UID_A`, `teacher@a.example.org`) syncs with bare `LMS_USERNAME="teacher"` in env -> records `user:teacher` alias
            setActiveTeacherAccount({
              userId: "UID_A",
              username: "teacher",
              email: "teacher@a.example.org",
              writeToken: true,
            });
            process.env.LMS_USERNAME = "teacher";
            process.env.TEACHING_USERNAME = "teacher";
            delete process.env.MINDX_USERNAME;
            subClassMod.recordLmsVerifiedClassesForActiveAccount([clsMainA, clsSubA], { mode: "replace" });
            subClassMod.setManualClassRole({ classCode: clsMainA, role: "MAIN" });
            subClassMod.setManualClassRole({
              classCode: clsSubA,
              role: "SUBSTITUTE",
              substituteSessions: [2],
            });

            // Approve a Report Card for VT-FOSUBA while A is active
            const subSnap = {
              classId: clsSubA,
              classCode: clsSubA,
              isRobotics: false,
              scrapedAt: new Date().toISOString(),
              btvnSessions: [
                {
                  sessionNumber: 1,
                  title: "Bài 1",
                  hasTheory: true,
                  hasPractice: true,
                  practiceTaskCount: 1,
                  maxTheoryScore: 100,
                  maxPracticeScore: 100,
                },
              ],
              students: [
                {
                  studentId: "FO_SSA",
                  fullName: "Trần Dạy Thay A",
                  isActive: true,
                  btvnScores: {
                    1: {
                      sessionNumber: 1,
                      theoryRaw: 90,
                      theoryMax: 100,
                      practiceRaw: 85,
                      practiceMax: 100,
                    },
                  },
                  stageScores: {
                    cp1Theory: null,
                    cp1Practice: null,
                    cp1Competency: null,
                    cp2Theory: null,
                    cp2Practice: null,
                    cp2Competency: null,
                    finalProduct: null,
                    finalCompetency: null,
                  },
                },
              ],
            };
            reportCardRepo.saveLmsSnapshot(clsSubA, subSnap as any);
            const subDraft = reportCardRepo.findOne(clsSubA)!;
            const subApproved = reportCardRepo.approveReportCard(clsSubA, subDraft.draftVersion);
            assert.equal(subApproved.success, true);

            // Account B (`UID_B`, `teacher@b.example.org`) also syncs with bare `LMS_USERNAME="teacher"` in env -> ALSO records `user:teacher` alias
            setActiveTeacherAccount({
              userId: "UID_B",
              username: "teacher",
              email: "teacher@b.example.org",
              writeToken: true,
            });
            process.env.LMS_USERNAME = "teacher";
            process.env.TEACHING_USERNAME = "teacher";
            delete process.env.MINDX_USERNAME;
            subClassMod.recordLmsVerifiedClassesForActiveAccount([clsMainB, clsSubB], { mode: "replace" });
            subClassMod.setManualClassRole({ classCode: clsMainB, role: "MAIN" });
            subClassMod.setManualClassRole({
              classCode: clsSubB,
              role: "SUBSTITUTE",
              substituteSessions: [3],
            });

            // Now remove token & set bare `LMS_USERNAME="teacher"` (no `@` domain) -> ambiguous collision!
            const tokFile = path.join(tmpTokenDir, "lms_token_teacher.json");
            if (fs.existsSync(tokFile)) fs.unlinkSync(tokFile);
            process.env.LMS_USERNAME = "teacher";
            process.env.TEACHING_USERNAME = "teacher";
            delete process.env.MINDX_USERNAME;

            assert.equal(
              subClassMod.inspectSubstituteStoreForClass(clsSubA).isAmbiguousMatch,
              true,
              "Expected ambiguous substitute-store collision on bare 'teacher' after token expiry"
            );
            assert.equal(
              subClassMod.inspectTeacherVerifiedClassesForClass(clsMainA).isAmbiguousMatch,
              true,
              "Expected ambiguous verified-store collision on bare 'teacher' after token expiry"
            );

            // Ownership MUST fail closed for ALL classes (A's MAIN, B's MAIN, and A's SUBSTITUTE)
            for (const [cls, stuId] of [
              [clsMainA, "FO_SA"],
              [clsMainB, "FO_SB"],
              [clsSubA, "FO_SSA"],
            ] as const) {
              const own = subClassMod.isClassOwnershipUnverifiedForActiveAccount(cls);
              assert.equal(own.unverified, true, `[R2-P1-1] ${cls} failed OPEN on ambiguous bare username!`);
              assert.equal(own.reason, "UNVERIFIED_ACCOUNT_SCOPE");

              const dto = await (
                await progressGET(
                  makeLocalRequest(
                    `http://127.0.0.1:3000/api/student-progress?classId=${cls}&studentId=${stuId}&upToSession=2`
                  )
                )
              ).json();
              assert.equal(dto.timeline.length, 0, `[R2-P1-1] ${cls} leaked timeline sessions!`);
              assert.equal(dto.student.fullName, "", `[R2-P1-1] ${cls} leaked student fullName!`);
              assert.equal(dto.canAnalyzeAi, false, `[R2-P1-1] ${cls} unlocked AI!`);
              geminiCallCount = 0;
              const aiRes = await progressAiPOST(
                makeLocalRequest("http://127.0.0.1:3000/api/student-progress/ai-summary", {
                  method: "POST",
                  headers: { "Content-Type": "application/json" },
                  body: JSON.stringify({
                    classId: cls,
                    studentId: stuId,
                    upToSession: 2,
                    expectedHistoryFingerprint: dto.historyFingerprint,
                    expectedTeacherScopeKey: dto.scope.teacherScopeKey,
                    forceRefresh: false,
                  }),
                })
              );
              assert.equal(aiRes.status, 400);
              assert.equal(geminiCallCount, 0);
            }

            // SUBSTITUTE shield on VT-FOSUBA MUST stay preserved (NOT dropped to null/MAIN!) & block Teaching 403
            const subShield = subClassMod.getSubstituteClassMeta(clsSubA);
            assert.ok(subShield, "[R2-P1-1] SUBSTITUTE meta on VT-FOSUBA was dropped to null!");
            assert.equal(subShield?.isSubstitute, true);
            assert.equal(
              subClassMod.getSubstituteClassMeta(clsMainA),
              null,
              "[R2-P1-1] MAIN entry from another account should not leak into getSubstituteClassMeta"
            );

            let foTeachingCalls = 0;
            const foTransport = {
              async getStudents() {
                foTeachingCalls++;
                return [{ id: 1, student_name: "Trần Dạy Thay A", class_code: clsSubA, status: "đang học" }];
              },
              async getExercises() {
                foTeachingCalls++;
                return [];
              },
              async getScores() {
                foTeachingCalls++;
                return [];
              },
              async addMultiExercise() {
                foTeachingCalls++;
                return { success: true };
              },
              async saveScores() {
                foTeachingCalls++;
                return { success: true };
              },
            };
            const foSyncRes = await rcTeachingSyncMod.TeachingReportCardSyncService.syncReportCardToTeaching(
              clsSubA,
              { expectedVersion: subApproved.record.draftVersion, transport: foTransport as any }
            );
            assert.equal(foSyncRes.success, false);
            assert.equal(foSyncRes.statusCode, 403, "[R2-P1-1] VT-FOSUBA Teaching sync must return 403!");
            assert.equal(foTeachingCalls, 0, "[R2-P1-1] Teaching HTTP must have 0 calls!");

            // Control: once Account A's token returns, A's classes restore cleanly (VT-FOSUBA stays Session [2] only)
            setActiveTeacherAccount({
              userId: "UID_A",
              username: "teacher",
              email: "teacher@a.example.org",
              writeToken: true,
            });
            assert.equal(subClassMod.isClassOwnershipUnverifiedForActiveAccount(clsMainA).unverified, false);
            const profSubARestored = progressSvcMod.buildStudentProgressProfile({
              classId: clsSubA,
              studentId: "FO_SSA",
              upToSessionNumber: 2,
            });
            assert.deepEqual(
              profSubARestored.timeline.map((t) => t.sessionNumber),
              [2],
              "Account A returning must keep VT-FOSUBA strictly scoped to session [2]"
            );
          }
        );

        // Clean store state for subsequent groups
        resetConfigStoreFiles();
        setActiveTeacherAccount({
          userId: "UID_A",
          username: "teacher",
          email: "teacher@a.example.org",
          writeToken: true,
        });
      }
    );

    // =========================================================================
    // [A02] Coding BTVN vs Checkpoint Isolation & SQLite Migration Safety
    // =========================================================================
    await runGroup(
      "A02",
      "Coding BTVN vs Checkpoint isolation (S5/S9 both orders, CP-only, missing entire matrix, shared lessonId/conflict, legacy SQLite migration, S1 control)",
      async (sub) => {
        const seedCodingStudent = (cls: string, stuId: string, sessions: number[]) => {
          studentRepo.upsert({
            studentId: stuId,
            classId: cls,
            fullName: "Phạm Bảo Long",
            isActive: 1,
          });
          for (const s of sessions) {
            classSessionRepo.upsert({
              classId: cls,
              className: cls,
              sessionId: `${cls}_SESS_${s}`,
              sessionNumber: s,
              topic: `Bài ${s}`,
              date: `${String(s).padStart(2, "0")}/03/2026`,
            });
          }
        };

        await sub(
          "A02.1",
          "Session 5 & 9 Coding (1 BTVN + 1 CP col, missing student row): BOTH orders (95->28 & 28->95) give BTVN=95; CP-only 28 -> UNKNOWN (excluded from avg/rate/excerpt)",
          () => {
            for (const sNum of [5, 9] as const) {
              const cpStage = sNum === 5 ? 1 : 2;
              const colHw = `col_hw_s${sNum}`;
              const lesHw = `les_hw_s${sNum}`;
              const colCp = `col_cp_s${sNum}`;
              const lesCp = `les_cp_s${sNum}`;

              const setupMatrixMissingRow = (cls: string) => {
                scoreMatrixRepo.save(
                  cls,
                  {
                    success: true,
                    classId: cls,
                    scrapedAt: new Date().toISOString(),
                    columns: [
                      {
                        columnId: colHw,
                        lessonId: lesHw,
                        sessionNumber: sNum,
                        title: `Homework ${sNum}`,
                        lessonType: "HOMEWORK",
                      },
                      {
                        columnId: colCp,
                        lessonId: lesCp,
                        sessionNumber: sNum,
                        title: `Checkpoint ${cpStage}`,
                        lessonType: "CHECKPOINT",
                      },
                    ],
                    rows: [
                      {
                        studentId: "OTHER_STU",
                        fullName: "Bạn Khác",
                        cells: {
                          [colHw]: { columnId: colHw, status: "GRADED", score: 80, maxScore: 100, submissionId: `other_hw_${sNum}` },
                          [colCp]: { columnId: colCp, status: "GRADED", score: 90, maxScore: 100, submissionId: `other_cp_${sNum}` },
                        },
                      },
                    ],
                  } as any
                );
              };

              // Order A: BTVN 95 inserted FIRST, then CP 28 inserted SECOND
              const clsOrd1 = `VT-PYB${sNum}O1`;
              seedCodingStudent(clsOrd1, `S${sNum}_O1`, [sNum]);
              setupMatrixMissingRow(clsOrd1);
              homeworkSubmissionRepo.upsert({
                classId: clsOrd1,
                sessionId: `${clsOrd1}_SESS_${sNum}`,
                studentId: `S${sNum}_O1`,
                submissionId: `sub_hw_${clsOrd1}`,
                originalFileName: "main.py",
                parseStatus: "PARSED",
                calculatedScore: 95,
                decision: "GRADE",
                status: "GRADED",
                lmsColumnId: colHw,
                lmsLessonId: lesHw,
                lessonKind: "HOMEWORK",
              } as any);
              homeworkSubmissionRepo.upsert({
                classId: clsOrd1,
                sessionId: `${clsOrd1}_SESS_${sNum}`,
                studentId: `S${sNum}_O1`,
                submissionId: `sub_cp_${clsOrd1}`,
                originalFileName: "main.py",
                parseStatus: "PARSED",
                calculatedScore: 28,
                decision: "GRADE",
                status: "GRADED",
                lmsColumnId: colCp,
                lmsLessonId: lesCp,
                lessonKind: "CHECKPOINT",
              } as any);

              const p1 = progressSvcMod.buildStudentProgressProfile({
                classId: clsOrd1,
                studentId: `S${sNum}_O1`,
                upToSessionNumber: sNum,
              });
              const t1 = p1.timeline.find((x) => x.sessionNumber === sNum);
              assert.equal(
                t1?.btvn?.status,
                "GRADED",
                `[S${sNum} 95->28] Expected BTVN GRADED, got ${JSON.stringify(t1?.btvn)}`
              );
              assert.equal(
                t1?.btvn?.score,
                95,
                `[S${sNum} 95->28] Expected BTVN score 95, got ${t1?.btvn?.score} (CP 28 hijacked BTVN!)`
              );
              assert.equal(p1.overview.btvn?.avgScore100, 95);

              // Order B: CP 28 inserted FIRST, then BTVN 95 inserted SECOND
              const clsOrd2 = `VT-PYB${sNum}O2`;
              seedCodingStudent(clsOrd2, `S${sNum}_O2`, [sNum]);
              setupMatrixMissingRow(clsOrd2);
              homeworkSubmissionRepo.upsert({
                classId: clsOrd2,
                sessionId: `${clsOrd2}_SESS_${sNum}`,
                studentId: `S${sNum}_O2`,
                submissionId: `sub_cp_${clsOrd2}`,
                originalFileName: "main.py",
                parseStatus: "PARSED",
                calculatedScore: 28,
                decision: "GRADE",
                status: "GRADED",
                lmsColumnId: colCp,
                lmsLessonId: lesCp,
                lessonKind: "CHECKPOINT",
              } as any);
              homeworkSubmissionRepo.upsert({
                classId: clsOrd2,
                sessionId: `${clsOrd2}_SESS_${sNum}`,
                studentId: `S${sNum}_O2`,
                submissionId: `sub_hw_${clsOrd2}`,
                originalFileName: "main.py",
                parseStatus: "PARSED",
                calculatedScore: 95,
                decision: "GRADE",
                status: "GRADED",
                lmsColumnId: colHw,
                lmsLessonId: lesHw,
                lessonKind: "HOMEWORK",
              } as any);

              const p2 = progressSvcMod.buildStudentProgressProfile({
                classId: clsOrd2,
                studentId: `S${sNum}_O2`,
                upToSessionNumber: sNum,
              });
              const t2 = p2.timeline.find((x) => x.sessionNumber === sNum);
              assert.equal(t2?.btvn?.status, "GRADED");
              assert.equal(t2?.btvn?.score, 95, `[S${sNum} 28->95] Expected BTVN 95, got ${t2?.btvn?.score}`);
              assert.equal(p2.overview.btvn?.avgScore100, 95);

              // CP-only 28 (both labeled CHECKPOINT and legacy unlabeled main.py): BTVN MUST be UNKNOWN
              for (const [kindLabel, extraCols] of [
                ["labeled_cp", { lmsColumnId: colCp, lmsLessonId: lesCp, lessonKind: "CHECKPOINT" }],
                ["legacy_unlabeled", {}],
              ] as const) {
                const clsCpOnly = `VT-PYB${sNum}${kindLabel === "labeled_cp" ? "CP" : "UL"}`;
                seedCodingStudent(clsCpOnly, `S${sNum}_${kindLabel}`, [sNum]);
                setupMatrixMissingRow(clsCpOnly);
                homeworkSubmissionRepo.upsert({
                  classId: clsCpOnly,
                  sessionId: `${clsCpOnly}_SESS_${sNum}`,
                  studentId: `S${sNum}_${kindLabel}`,
                  submissionId: `sub_only_cp_${clsCpOnly}`,
                  originalFileName: "main.py",
                  parseStatus: "PARSED",
                  calculatedScore: 28,
                  decision: "GRADE",
                  status: "GRADED",
                  ...extraCols,
                } as any);

                const pCp = progressSvcMod.buildStudentProgressProfile({
                  classId: clsCpOnly,
                  studentId: `S${sNum}_${kindLabel}`,
                  upToSessionNumber: sNum,
                });
                const tCp = pCp.timeline.find((x) => x.sessionNumber === sNum);
                assert.equal(
                  tCp?.btvn?.status,
                  "UNKNOWN",
                  `[S${sNum} CP-only ${kindLabel}] Expected UNKNOWN, got ${JSON.stringify(tCp?.btvn)}`
                );
                assert.equal(tCp?.btvn?.score, null);
                assert.equal(pCp.overview.btvn?.avgScore100, null);
                assert.equal(pCp.overview.btvn?.submissionRatePct, null);
                assert.equal(pCp.overview.btvn?.missingDataCount, 1);
                assert.equal(pCp.overview.btvn?.gradedCount, 0);
                assert.equal(
                  pCp.previewExcerpt.includes("28"),
                  false,
                  `[S${sNum} CP-only ${kindLabel}] Leaked CP score 28 into AI previewExcerpt!`
                );
              }
            }
          }
        );

        await sub(
          "A02.2",
          "Missing ENTIRE score_matrix_cache (no matrix, no report card) at Session 5 & 9 with legacy unlabeled main.py score 28 -> MUST NOT report GRADED 28 as BTVN",
          () => {
            const clsNoMat = "VT-PYBNOMAT";
            const stuId = "NOMAT_S1";
            seedCodingStudent(clsNoMat, stuId, [5, 9]);
            for (const sNum of [5, 9]) {
              homeworkSubmissionRepo.upsert({
                classId: clsNoMat,
                sessionId: `${clsNoMat}_SESS_${sNum}`,
                studentId: stuId,
                submissionId: `sub_nomat_s${sNum}`,
                originalFileName: "main.py",
                parseStatus: "PARSED",
                calculatedScore: 28,
                decision: "GRADE",
                status: "GRADED",
              } as any);
            }

            const prof = progressSvcMod.buildStudentProgressProfile({
              classId: clsNoMat,
              studentId: stuId,
              upToSessionNumber: 9,
            });
            for (const sNum of [5, 9]) {
              const item = prof.timeline.find((x) => x.sessionNumber === sNum);
              assert.notEqual(
                item?.btvn?.status === "GRADED" && item?.btvn?.score === 28,
                true,
                `[NoMatrix S${sNum}] Legacy unlabeled main.py 28 was falsely reported as GRADED BTVN 28!`
              );
            }
            assert.notEqual(
              prof.overview.btvn?.avgScore100,
              28,
              `[NoMatrix] overview.btvn.avgScore100 was polluted with 28!`
            );
            assert.equal(prof.overview.btvn?.gradedCount ?? 0, 0);
            assert.equal(
              prof.previewExcerpt.includes("28"),
              false,
              "[NoMatrix] Leaked score 28 into previewExcerpt!"
            );
          }
        );

        await sub(
          "A02.3",
          "Two BTVN columns sharing same lessonId + lmsColumnId vs lmsLessonId conflict -> exact lmsColumnId wins, conflicting rows rejected, never cross-assigned",
          () => {
            // Part A: Two BTVN columns sharing same lessonId at Session 5
            const clsShared = "VT-PYBSHR5";
            const stuShared = "SHR_S1";
            seedCodingStudent(clsShared, stuShared, [5]);
            scoreMatrixRepo.save(
              clsShared,
              {
                success: true,
                classId: clsShared,
                scrapedAt: new Date().toISOString(),
                columns: [
                  {
                    columnId: "col_shared_A",
                    lessonId: "les_shared_5",
                    sessionNumber: 5,
                    title: "Homework 5A",
                    lessonType: "HOMEWORK",
                  },
                  {
                    columnId: "col_shared_B",
                    lessonId: "les_shared_5",
                    sessionNumber: 5,
                    title: "Homework 5B",
                    lessonType: "HOMEWORK",
                  },
                ],
                rows: [
                  {
                    studentId: "OTHER_SHR",
                    fullName: "Bạn Khác",
                    cells: {
                      col_shared_A: { columnId: "col_shared_A", status: "GRADED", score: 80, maxScore: 100 },
                      col_shared_B: { columnId: "col_shared_B", status: "GRADED", score: 85, maxScore: 100 },
                    },
                  },
                ],
              } as any
            );
            homeworkSubmissionRepo.upsert({
              classId: clsShared,
              sessionId: `${clsShared}_SESS_5`,
              studentId: stuShared,
              submissionId: "sub_shr_exact_a",
              originalFileName: "main.py",
              parseStatus: "PARSED",
              calculatedScore: 91,
              decision: "GRADE",
              status: "GRADED",
              lmsColumnId: "col_shared_A",
              lmsLessonId: "les_shared_5",
              lessonKind: "HOMEWORK",
            } as any);
            homeworkSubmissionRepo.upsert({
              classId: clsShared,
              sessionId: `${clsShared}_SESS_5`,
              studentId: stuShared,
              submissionId: "sub_shr_ambig_les",
              originalFileName: "main.py",
              parseStatus: "PARSED",
              calculatedScore: 77,
              decision: "GRADE",
              status: "GRADED",
              lmsColumnId: null,
              lmsLessonId: "les_shared_5",
              lessonKind: "HOMEWORK",
            } as any);

            const profShared = progressSvcMod.buildStudentProgressProfile({
              classId: clsShared,
              studentId: stuShared,
              upToSessionNumber: 5,
            });
            assert.equal(
              profShared.overview.btvn?.gradedCount,
              1,
              `Expected exactly 1 graded col (col_shared_A=91), got ${JSON.stringify(profShared.overview.btvn)}`
            );
            assert.equal(
              profShared.overview.btvn?.missingDataCount,
              1,
              `Expected col_shared_B to be UNKNOWN (missingDataCount=1), got ${JSON.stringify(profShared.overview.btvn)}`
            );
            assert.equal(profShared.overview.btvn?.avgScore100, 91);

            // Part B: lmsColumnId vs lmsLessonId conflict rejected; exact non-conflicting wins
            const clsConf = "VT-PYBCONF5";
            const stuConf = "CONF_S1";
            seedCodingStudent(clsConf, stuConf, [5]);
            scoreMatrixRepo.save(
              clsConf,
              {
                success: true,
                classId: clsConf,
                scrapedAt: new Date().toISOString(),
                columns: [
                  {
                    columnId: "col_hw_c",
                    lessonId: "les_hw_c",
                    sessionNumber: 5,
                    title: "Homework 5C",
                    lessonType: "HOMEWORK",
                  },
                ],
                rows: [
                  {
                    studentId: "OTHER_CONF",
                    fullName: "Bạn Khác",
                    cells: {
                      col_hw_c: { columnId: "col_hw_c", status: "GRADED", score: 80, maxScore: 100 },
                    },
                  },
                ],
              } as any
            );
            // Row 1: matching columnId, CONFLICTING lessonId
            homeworkSubmissionRepo.upsert({
              classId: clsConf,
              sessionId: `${clsConf}_SESS_5`,
              studentId: stuConf,
              submissionId: "sub_conf_1",
              originalFileName: "main.py",
              parseStatus: "PARSED",
              calculatedScore: 33,
              decision: "GRADE",
              status: "GRADED",
              lmsColumnId: "col_hw_c",
              lmsLessonId: "les_OTHER_WRONG",
              lessonKind: "HOMEWORK",
            } as any);
            // Row 2: CONFLICTING columnId, matching lessonId
            homeworkSubmissionRepo.upsert({
              classId: clsConf,
              sessionId: `${clsConf}_SESS_5`,
              studentId: stuConf,
              submissionId: "sub_conf_2",
              originalFileName: "main.py",
              parseStatus: "PARSED",
              calculatedScore: 44,
              decision: "GRADE",
              status: "GRADED",
              lmsColumnId: "col_OTHER_WRONG",
              lmsLessonId: "les_hw_c",
              lessonKind: "HOMEWORK",
            } as any);

            const profConfOnly = progressSvcMod.buildStudentProgressProfile({
              classId: clsConf,
              studentId: stuConf,
              upToSessionNumber: 5,
            });
            assert.equal(
              profConfOnly.timeline.find((x) => x.sessionNumber === 5)?.btvn?.status,
              "UNKNOWN",
              `Conflicting lmsColumnId/lmsLessonId rows must be rejected as UNKNOWN, got ${JSON.stringify(profConfOnly.timeline[0]?.btvn)}`
            );

            // Now add exact non-conflicting row -> MUST win with 94
            homeworkSubmissionRepo.upsert({
              classId: clsConf,
              sessionId: `${clsConf}_SESS_5`,
              studentId: stuConf,
              submissionId: "sub_conf_exact",
              originalFileName: "main.py",
              parseStatus: "PARSED",
              calculatedScore: 94,
              decision: "GRADE",
              status: "GRADED",
              lmsColumnId: "col_hw_c",
              lmsLessonId: "les_hw_c",
              lessonKind: "HOMEWORK",
            } as any);
            const profExact = progressSvcMod.buildStudentProgressProfile({
              classId: clsConf,
              studentId: stuConf,
              upToSessionNumber: 5,
            });
            assert.equal(profExact.timeline.find((x) => x.sessionNumber === 5)?.btvn?.score, 94);
          }
        );

        await sub(
          "A02.4",
          "Legacy pre-v3.9.77 SQLite DB migration: idempotent x2, preserves rows/scores/contentHash/status & 3 new cols across re-grade/approval upserts; non-duplicate migration error throws",
          () => {
            const legacyDbPath = path.join(tmpRoot, "a02_legacy_pre_v3977.db");
            const brokenDbPath = path.join(tmpRoot, "a02_broken_migration.db");

            // Create a pre-v3.9.77 SQLite DB WITHOUT lmsColumnId/lmsLessonId/lessonKind
            const rawLegacy = new Database(legacyDbPath);
            try {
              rawLegacy.exec(`
                CREATE TABLE homework_submissions (
                  id INTEGER PRIMARY KEY AUTOINCREMENT,
                  classId TEXT NOT NULL,
                  sessionId TEXT NOT NULL,
                  studentId TEXT NOT NULL,
                  submissionId TEXT NOT NULL UNIQUE,
                  originalFileName TEXT DEFAULT '',
                  localFilePath TEXT DEFAULT '',
                  fileHash TEXT DEFAULT '',
                  parseStatus TEXT NOT NULL DEFAULT 'PENDING',
                  parseErrorReason TEXT DEFAULT NULL,
                  criteriaGradesJson TEXT DEFAULT '[]',
                  calculatedScore INTEGER DEFAULT 0,
                  teacherOverrideScore INTEGER DEFAULT NULL,
                  decision TEXT NOT NULL DEFAULT 'GRADE',
                  feedbackHtml TEXT DEFAULT '',
                  contentHash TEXT DEFAULT '',
                  status TEXT NOT NULL DEFAULT 'PENDING',
                  verifiedAt TEXT DEFAULT NULL,
                  errorMessage TEXT DEFAULT NULL,
                  lmsSubmittedCount INTEGER DEFAULT NULL,
                  lmsSubmittedAt TEXT DEFAULT NULL,
                  lmsAttachmentsFingerprint TEXT DEFAULT NULL,
                  lmsSubmissionStatus TEXT DEFAULT NULL,
                  createdAt TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
                  updatedAt TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
                );
              `);
              const row1Hash = computeHomeworkContentHash({
                submissionId: "leg_sub_1",
                studentId: "LEG_S1",
                classId: "VT-LEGDB",
                sessionId: "VT-LEGDB_SESS_1",
                fileHash: "fh_1",
                decision: "GRADE",
                calculatedScore: 85,
                teacherOverrideScore: null,
                criteriaGradesJson: "[]",
                feedbackHtml: "<p>Good job</p>",
              });
              const row2Hash = computeHomeworkContentHash({
                submissionId: "leg_sub_2",
                studentId: "LEG_S2",
                classId: "VT-LEGDB",
                sessionId: "VT-LEGDB_SESS_2",
                fileHash: "fh_2",
                decision: "GRADE",
                calculatedScore: 95,
                teacherOverrideScore: null,
                criteriaGradesJson: "[]",
                feedbackHtml: "<p>Excellent</p>",
              });
              const ins = rawLegacy.prepare(`
                INSERT INTO homework_submissions (
                  classId, sessionId, studentId, submissionId, originalFileName, fileHash,
                  parseStatus, criteriaGradesJson, calculatedScore, teacherOverrideScore,
                  decision, feedbackHtml, contentHash, status
                ) VALUES (?, ?, ?, ?, ?, ?, 'PARSED', '[]', ?, NULL, 'GRADE', ?, ?, ?)
              `);
              ins.run("VT-LEGDB", "VT-LEGDB_SESS_1", "LEG_S1", "leg_sub_1", "hw1.py", "fh_1", 85, "<p>Good job</p>", row1Hash, "APPROVED");
              ins.run("VT-LEGDB", "VT-LEGDB_SESS_2", "LEG_S2", "leg_sub_2", "hw2.py", "fh_2", 95, "<p>Excellent</p>", row2Hash, "VERIFIED");
            } finally {
              rawLegacy.close();
            }

            // Copy pre-migration DB for non-duplicate migration failure test
            fs.copyFileSync(legacyDbPath, brokenDbPath);

            const prevDbPath = process.env.MINDX_DB_PATH;
            try {
              process.env.MINDX_DB_PATH = legacyDbPath;
              // Run migration TWICE (idempotency)
              closeDb();
              const db1 = getDb();
              closeDb();
              const db2 = getDb();

              const cols = (
                db2.prepare("PRAGMA table_info(homework_submissions)").all() as Array<{ name: string }>
              ).map((c) => c.name);
              assert.ok(cols.includes("lmsColumnId"), `Missing migrated column lmsColumnId (cols=${cols.join(",")})`);
              assert.ok(cols.includes("lmsLessonId"), `Missing migrated column lmsLessonId`);
              assert.ok(cols.includes("lessonKind"), `Missing migrated column lessonKind`);

              const rows = db2
                .prepare("SELECT submissionId, calculatedScore, contentHash, status FROM homework_submissions ORDER BY submissionId")
                .all() as Array<{ submissionId: string; calculatedScore: number; contentHash: string; status: string }>;
              assert.equal(rows.length, 2, "Row count changed after migration!");
              assert.equal(rows[0].calculatedScore, 85);
              assert.equal(rows[0].status, "APPROVED");
              assert.ok(rows[0].contentHash.length === 64);
              assert.equal(rows[1].calculatedScore, 95);
              assert.equal(rows[1].status, "VERIFIED");
              assert.ok(rows[1].contentHash.length === 64);

              // Verify 3 new columns are preserved across re-grading & approval upserts that omit them
              homeworkSubmissionRepo.upsert({
                classId: "VT-LEGDB",
                sessionId: "VT-LEGDB_SESS_5",
                studentId: "LEG_S3",
                submissionId: "leg_sub_meta_keep",
                originalFileName: "main.py",
                fileHash: "fh_3",
                parseStatus: "PARSED",
                calculatedScore: 0,
                decision: "GRADE",
                status: "PENDING",
                lmsColumnId: "col_meta_keep",
                lmsLessonId: "les_meta_keep",
                lessonKind: "HOMEWORK",
              } as any);
              // Re-grade upsert WITHOUT passing lmsColumnId/lmsLessonId/lessonKind
              const approvalHash = computeHomeworkContentHash({
                submissionId: "leg_sub_meta_keep",
                studentId: "LEG_S3",
                classId: "VT-LEGDB",
                sessionId: "VT-LEGDB_SESS_5",
                fileHash: "fh_3",
                decision: "GRADE",
                calculatedScore: 90,
                teacherOverrideScore: null,
                criteriaGradesJson: "[]",
                feedbackHtml: "<p>Graded</p>",
              });
              homeworkSubmissionRepo.upsert({
                classId: "VT-LEGDB",
                sessionId: "VT-LEGDB_SESS_5",
                studentId: "LEG_S3",
                submissionId: "leg_sub_meta_keep",
                originalFileName: "main.py",
                fileHash: "fh_3",
                parseStatus: "PARSED",
                calculatedScore: 90,
                decision: "GRADE",
                feedbackHtml: "<p>Graded</p>",
                contentHash: approvalHash,
                status: "APPROVED",
              });
              const keptRow = db2
                .prepare("SELECT lmsColumnId, lmsLessonId, lessonKind, status, calculatedScore FROM homework_submissions WHERE submissionId = ?")
                .get("leg_sub_meta_keep") as any;
              assert.equal(keptRow?.lmsColumnId, "col_meta_keep", "Re-grade/approval upsert wiped lmsColumnId!");
              assert.equal(keptRow?.lmsLessonId, "les_meta_keep", "Re-grade/approval upsert wiped lmsLessonId!");
              assert.equal(keptRow?.lessonKind, "HOMEWORK", "Re-grade/approval upsert wiped lessonKind!");
              assert.equal(keptRow?.status, "APPROVED");

              // Non-duplicate migration error MUST throw clearly instead of swallowing in empty catch {}
              process.env.MINDX_DB_PATH = brokenDbPath;
              closeDb();
              const origExec = Database.prototype.exec;
              const origPrepare = Database.prototype.prepare;
              const isTargetAlter = (sql: string) =>
                /ALTER\s+TABLE\s+homework_submissions\s+ADD\s+COLUMN\s+(?:lmsColumnId|lmsLessonId|lessonKind)/i.test(
                  String(sql || "")
                );
              (Database.prototype as any).exec = function (sql: string) {
                if (isTargetAlter(sql)) {
                  throw new Error("SQLITE_IOERR: simulated non-duplicate migration failure on homework_submissions");
                }
                return origExec.call(this, sql);
              };
              (Database.prototype as any).prepare = function (sql: string) {
                if (isTargetAlter(sql)) {
                  throw new Error("SQLITE_IOERR: simulated non-duplicate migration failure on homework_submissions");
                }
                return origPrepare.call(this, sql);
              };
              try {
                assert.throws(
                  () => getDb(),
                  /SQLITE_IOERR|migration|homework_submissions|lmsColumnId/i,
                  "Non-duplicate homework_submissions migration error was silently swallowed instead of throwing!"
                );
              } finally {
                Database.prototype.exec = origExec;
                Database.prototype.prepare = origPrepare;
              }
            } finally {
              process.env.MINDX_DB_PATH = prevDbPath;
              closeDb();
              getDb();
            }
          }
        );

        await sub(
          "A02.5",
          "Control: regular Session 1 BTVN 95 (legacy unlabeled row, missing student row) still recovered cleanly",
          () => {
            const clsReg = "VT-PYBREG1";
            const stuReg = "REG1_S1";
            seedCodingStudent(clsReg, stuReg, [1]);
            scoreMatrixRepo.save(
              clsReg,
              {
                success: true,
                classId: clsReg,
                scrapedAt: new Date().toISOString(),
                columns: [
                  {
                    columnId: "col_hw_s1",
                    lessonId: "les_hw_s1",
                    sessionNumber: 1,
                    title: "Homework 1",
                    lessonType: "HOMEWORK",
                  },
                ],
                rows: [
                  {
                    studentId: "OTHER_REG1",
                    fullName: "Bạn Khác",
                    cells: {
                      col_hw_s1: { columnId: "col_hw_s1", status: "GRADED", score: 80, maxScore: 100 },
                    },
                  },
                ],
              } as any
            );
            homeworkSubmissionRepo.upsert({
              classId: clsReg,
              sessionId: `${clsReg}_SESS_1`,
              studentId: stuReg,
              submissionId: "sub_reg_s1_95",
              originalFileName: "main.py",
              parseStatus: "PARSED",
              calculatedScore: 95,
              decision: "GRADE",
              status: "GRADED",
            } as any);
            const profReg = progressSvcMod.buildStudentProgressProfile({
              classId: clsReg,
              studentId: stuReg,
              upToSessionNumber: 1,
            });
            assert.equal(profReg.timeline[0]?.btvn?.status, "GRADED");
            assert.equal(profReg.timeline[0]?.btvn?.score, 95);
            assert.equal(profReg.overview.btvn?.avgScore100, 95);
            assert.equal(profReg.overview.btvn?.submissionRatePct, 100);
          }
        );

        await sub(
          "A02.6",
          "R1[P3-1]: hasNoColLessonConflict rejects row whose lmsLessonId belongs to another column when target column omits lessonId",
          () => {
            const clsNoLes = "VT-PYBNOLES";
            const stuNoLes = "NOLES_S1";
            seedCodingStudent(clsNoLes, stuNoLes, [1, 2]);
            scoreMatrixRepo.save(
              clsNoLes,
              {
                success: true,
                classId: clsNoLes,
                scrapedAt: new Date().toISOString(),
                columns: [
                  {
                    columnId: "col_no_lesson_id_s1",
                    // intentionally omits lessonId
                    sessionNumber: 1,
                    title: "Homework 1",
                    lessonType: "HOMEWORK",
                  },
                  {
                    columnId: "col_other_s2",
                    lessonId: "les_belongs_to_col2",
                    sessionNumber: 2,
                    title: "Homework 2",
                    lessonType: "HOMEWORK",
                  },
                ],
                rows: [
                  {
                    studentId: "OTHER_NL",
                    fullName: "Bạn Khác",
                    cells: {
                      col_no_lesson_id_s1: { columnId: "col_no_lesson_id_s1", status: "GRADED", score: 80, maxScore: 100 },
                      col_other_s2: { columnId: "col_other_s2", status: "GRADED", score: 85, maxScore: 100 },
                    },
                  },
                ],
              } as any
            );
            homeworkSubmissionRepo.upsert({
              classId: clsNoLes,
              sessionId: `${clsNoLes}_SESS_1`,
              studentId: stuNoLes,
              submissionId: "sub_noles_mismatch",
              originalFileName: "main.py",
              parseStatus: "PARSED",
              calculatedScore: 42,
              decision: "GRADE",
              status: "GRADED",
              lmsColumnId: null,
              lmsLessonId: "les_belongs_to_col2",
              lessonKind: "HOMEWORK",
            } as any);

            const profNoLes = progressSvcMod.buildStudentProgressProfile({
              classId: clsNoLes,
              studentId: stuNoLes,
              upToSessionNumber: 1,
            });
            assert.equal(
              profNoLes.timeline[0]?.btvn?.status,
              "UNKNOWN",
              `Row belonging to col2's lessonId must NOT attach to lessonId-less col1, got ${JSON.stringify(profNoLes.timeline[0]?.btvn)}`
            );
            assert.equal(profNoLes.timeline[0]?.btvn?.score, null);
          }
        );
      }
    );

    // =========================================================================
    // [A03] AI Prior Memory Output Guard (Phrasing Variants, Vietnamese Word-Numbers & `lượt`, Both Ends)
    // =========================================================================
    await runGroup(
      "A03",
      "AI Prior Memory output guard (4 phrasing variants + word-numbers/lượt across ALL 3 paths + 'mười hai lần'=12 at both ends + controls)",
      async (sub) => {
        const memCls = "VT-A03MEM";
        const s5Id = `${memCls}_SESS_5`;
        const s6Id = `${memCls}_SESS_6`;
        const stuId = "A03_S1";
        studentRepo.upsert({ studentId: stuId, classId: memCls, fullName: "Phạm Bảo Châu", isActive: 1 });
        classSessionRepo.upsert({ classId: memCls, className: memCls, sessionId: s5Id, sessionNumber: 5, topic: "Vòng lặp", date: "05/03/2026" });
        classSessionRepo.upsert({ classId: memCls, className: memCls, sessionId: s6Id, sessionNumber: 6, topic: "Hàm Python", date: "12/03/2026" });
        sessionFeedbackRepo.upsert({
          classId: memCls,
          sessionId: s5Id,
          studentId: stuId,
          attendanceStatus: "PRESENT",
          teacherNote: "Mất tập trung (2 lần)",
          finalText:
            "- **Điểm mạnh của học viên:** Con hiểu ý tưởng bài tập.\n\n- **Điểm cần cải thiện:** Trong buổi học con còn **mất tập trung 2 lần**.\n\n- **Lời khuyên:** Ba mẹ nhắc con tập trung hơn.",
          status: "VERIFIED",
        });

        const runAllThreePathsBlocked = async (params: {
          badSentences: readonly [string, string][];
          todayQuickTags: string[];
          todayTeacherNote: string;
          expectedRejectCode: string;
          todayRecordedIssues?: Array<{ label: string; count: number }>;
          quickFixDraftOverride?: string;
          quickFixImprovementsFixed?: string;
        }): Promise<string[]> => {
          const {
            badSentences,
            todayQuickTags,
            todayTeacherNote,
            expectedRejectCode,
            todayRecordedIssues,
            quickFixDraftOverride,
            quickFixImprovementsFixed,
          } = params;
          const baselineDraft =
            "- **Điểm mạnh của học viên:** Con hoàn thành bài tập Python tốt.\n\n- **Điểm cần cải thiện:** Cần đặt tên biến rõ hơn.\n\n- **Lời khuyên:** Ba mẹ đồng hành cùng con ôn bài.";
          const draftBeforeQf =
            quickFixDraftOverride ||
            "- **Điểm mạnh của học viên:** Con hoàn thành bài tập Python đúng yêu cầu.\n\n- **Điểm cần cải thiện:** Cần ôn thêm hàm.";

          if (todayRecordedIssues && todayRecordedIssues.length > 0) {
            const issueCountsObj = Object.fromEntries(
              todayRecordedIssues.map((it) => [it.label, it.count])
            );
            classroomSessionLogRepo.upsertBatch([
              {
                classId: memCls,
                sessionNumber: 6,
                studentId: stuId,
                attendanceStatus: "PRESENT",
                stars: 1,
                medals: 0,
                issueCountsJson: JSON.stringify(issueCountsObj),
              },
            ]);
          } else {
            classroomSessionLogRepo.upsertBatch([
              {
                classId: memCls,
                sessionNumber: 6,
                studentId: stuId,
                attendanceStatus: "PRESENT",
                stars: 2,
                medals: 0,
                issueCountsJson: "{}",
              },
            ]);
          }

          const seedDraft = (text = baselineDraft) => {
            sessionFeedbackRepo.upsert({
              classId: memCls,
              sessionId: s6Id,
              studentId: stuId,
              attendanceStatus: "PRESENT",
              quickTagsJson: JSON.stringify(todayQuickTags),
              teacherNote: todayTeacherNote,
              finalText: text,
              status: "DRAFT",
            });
          };

          const failures: string[] = [];
          for (const [label, badSentence] of badSentences) {
            const badPayload = {
              anonymousId: "STUDENT_01",
              strengths: "Con hoàn thành bài tập Python đúng yêu cầu.",
              improvements: badSentence,
              actionPlan: "Ba mẹ nhắc con chú ý hơn nhé.",
              formattedFullComment: `- **Điểm mạnh của học viên:** Con hoàn thành bài tập Python đúng yêu cầu.\n\n- **Điểm cần cải thiện:** ${badSentence}\n\n- **Lời khuyên:** Ba mẹ nhắc con chú ý hơn nhé.`,
            };

            // Path 1: Batch
            seedDraft(baselineDraft);
            nextGeminiResponder = () => JSON.stringify({ feedbacks: [badPayload] });
            const bRes = await commentGenMod.CommentGenerator.generateBatchComments(
              { classId: memCls, classCode: memCls, sessionId: s6Id, sessionNumber: 6, topic: "Hàm Python", usePriorMemory: true },
              [
                {
                  studentId: stuId,
                  fullName: "Phạm Bảo Châu",
                  isActive: true,
                  attendanceStatus: "PRESENT",
                  quickTags: todayQuickTags,
                  quickTagsConfirmedToday: true,
                  teacherNote: todayTeacherNote,
                },
              ]
            );
            if (
              bRes[0].status !== "FAILED" ||
              !bRes[0].memoryGuardRejected ||
              sessionFeedbackRepo.findOne(memCls, s6Id, stuId)?.finalText !== baselineDraft
            ) {
              failures.push(`BATCH(${label})->status=${bRes[0].status},rejected=${bRes[0].memoryGuardRejected}`);
            }

            // Path 2: Single regenerate route
            seedDraft(baselineDraft);
            nextGeminiResponder = () => JSON.stringify({ feedbacks: [badPayload] });
            const sRes = await (
              await generateAiPOST(
                makeLocalRequest("http://127.0.0.1:3000/api/session-comments/generate-ai", {
                  method: "POST",
                  headers: { "Content-Type": "application/json" },
                  body: JSON.stringify({
                    usePriorMemory: true,
                    session: { classId: memCls, classCode: memCls, sessionId: s6Id, sessionNumber: 6, topic: "Hàm Python", usePriorMemory: true },
                    students: [
                      {
                        studentId: stuId,
                        fullName: "Phạm Bảo Châu",
                        isActive: true,
                        attendanceStatus: "PRESENT",
                        quickTags: todayQuickTags,
                        quickTagsConfirmedToday: true,
                        teacherNote: todayTeacherNote,
                      },
                    ],
                  }),
                })
              )
            ).json();
            if (
              sRes.data?.[0]?.status !== "FAILED" ||
              !sRes.data?.[0]?.memoryGuardRejected ||
              sessionFeedbackRepo.findOne(memCls, s6Id, stuId)?.finalText !== baselineDraft
            ) {
              failures.push(`SINGLE(${label})->status=${sRes.data?.[0]?.status},rejected=${sRes.data?.[0]?.memoryGuardRejected}`);
            }

            // Path 3: quick_fix route
            seedDraft(draftBeforeQf);
            const dbRow = sessionFeedbackRepo.findOne(memCls, s6Id, stuId)!;
            const rowVer = (() => {
              try {
                return JSON.parse(dbRow.versionMetaJson || "{}").rowVer ?? 0;
              } catch {
                return 0;
              }
            })();
            const qfImprovements = quickFixImprovementsFixed || badPayload.improvements;
            const qfActionPlan = quickFixImprovementsFixed
              ? `Ba mẹ lưu ý đồng hành cùng con, ${badSentence}`
              : badPayload.actionPlan;
            const qfFormatted = `- **Điểm mạnh của học viên:** ${badPayload.strengths}\n\n- **Điểm cần cải thiện:** ${qfImprovements}\n\n- **Lời khuyên:** ${qfActionPlan}`;
            nextGeminiResponder = () =>
              JSON.stringify({
                strengths: badPayload.strengths,
                improvements: qfImprovements,
                actionPlan: qfActionPlan,
                formattedFullComment: qfFormatted,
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
                    studentId: stuId,
                    fullName: "Phạm Bảo Châu",
                    isActive: true,
                    attendanceStatus: "PRESENT",
                    quickTags: todayQuickTags,
                    teacherNote: todayTeacherNote,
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
            const hasExpectedRejectCode =
              Array.isArray(qfJson.rejectedCodes) &&
              qfJson.rejectedCodes.includes(expectedRejectCode);
            if (
              qfRaw.status !== 422 ||
              qfJson.rejected !== true ||
              !hasExpectedRejectCode ||
              leakedProposal ||
              sessionFeedbackRepo.findOne(memCls, s6Id, stuId)?.finalText !== draftBeforeQf
            ) {
              failures.push(
                `QUICK_FIX(${label})->http=${qfRaw.status},rejected=${qfJson.rejected},codes=${JSON.stringify(qfJson.rejectedCodes)},leaked=${leakedProposal}`
              );
            }
          }
          return failures;
        };

        await sub(
          "A03.1",
          "All 4 phrasing variants blocked across QC unit + ALL 3 paths (batch, single, quick_fix; prior draft preserved; 0 proposal leak)",
          async () => {
            const variants: ReadonlyArray<[string, string]> = [
              ["vẫn chưa thể tập trung", "Hôm nay con vẫn chưa thể tập trung nghe giảng."],
              ["chưa duy trì được sự tập trung", "Con chưa duy trì được sự tập trung trong giờ học."],
              ["chưa giữ được sự tập trung", "Hôm nay con chưa giữ được sự tập trung khi thực hành."],
              ["bị phân tán", "Con bị phân tán khi nghe giảng."],
            ];
            const qcMissed: string[] = [];
            for (const [label, sentence] of variants) {
              const res = qcGuardMod.validateMemoryCommentAgainstTodayEvidence({
                commentText: `- **Điểm mạnh của học viên:** Con hoàn thành bài tốt.\n\n- **Điểm cần cải thiện:** ${sentence}\n\n- **Lời khuyên:** Ba mẹ đồng hành cùng con.`,
                todayRecordedIssues: [],
                todayQuickTags: ["✅ Tiếp thu tốt"],
                todayTeacherNote: "Con hoàn thành bài tập Python đúng yêu cầu, tiếp thu tốt.",
                priorIssueCategories: ["khong_chu_y"],
                priorIssueCounts: { khong_chu_y: 2 },
              });
              if (res.valid) qcMissed.push(label);
            }
            const pathFailures = await runAllThreePathsBlocked({
              badSentences: variants,
              todayQuickTags: ["✅ Tiếp thu tốt"],
              todayTeacherNote: "Con hoàn thành bài tập Python đúng yêu cầu, tiếp thu tốt.",
              expectedRejectCode: "MEMORY_PRIOR_DISCIPLINE_BLEED",
            });
            assert.equal(
              qcMissed.length === 0 && pathFailures.length === 0,
              true,
              `QC missed=[${qcMissed.join(", ")}]; Paths failed=[${pathFailures.slice(0, 6).join("; ")}]`
            );
          }
        );

        await sub(
          "A03.2",
          "Vietnamese word-numbers & `lượt` (plain & bold) blocked across QC unit + ALL 3 paths when today is mất tập trung 1 lần + nói chuyện riêng 2 lần",
          async () => {
            const swappedVariants: ReadonlyArray<[string, string]> = [
              ["hai lần / một lần", "Con mất tập trung hai lần và nói chuyện riêng một lần."],
              ["2 lượt / 1 lượt", "Con mất tập trung 2 lượt và nói chuyện riêng 1 lượt."],
              ["**hai** lần / **một** lần", "Con mất tập trung **hai** lần và nói chuyện riêng **một** lần."],
              ["**2** lượt / **1** lượt", "Con mất tập trung **2** lượt và nói chuyện riêng **1** lượt."],
            ];
            const qcMissed: string[] = [];
            for (const [label, sentence] of swappedVariants) {
              const res = qcGuardMod.validateMemoryCommentAgainstTodayEvidence({
                commentText: `- **Điểm mạnh của học viên:** Con hoàn thành phần cơ bản.\n\n- **Điểm cần cải thiện:** ${sentence}\n\n- **Lời khuyên:** Ba mẹ nhắc con tập trung hơn.`,
                todayRecordedIssues: ["Mất tập trung (1 lần)", "Nói chuyện riêng (2 lần)"],
                todayQuickTags: ["👀 Mất tập trung"],
                todayTeacherNote: "Con mất tập trung 1 lần và nói chuyện riêng 2 lần trong giờ.",
                priorIssueCategories: ["khong_chu_y"],
                priorIssueCounts: { khong_chu_y: 2 },
              });
              if (res.valid) qcMissed.push(label);
            }
            const pathFailures = await runAllThreePathsBlocked({
              badSentences: swappedVariants,
              todayQuickTags: ["👀 Mất tập trung"],
              todayTeacherNote: "Con mất tập trung 1 lần và nói chuyện riêng 2 lần trong giờ.",
              expectedRejectCode: "MEMORY_PRIOR_COUNT_LEAK",
              quickFixDraftOverride:
                "- **Điểm mạnh của học viên:** Con hoàn thành bài tập Python đúng yêu cầu.\n\n- **Điểm cần cải thiện:** Trong buổi học hôm nay con còn cần chú ý thêm:\n  + Con **mất tập trung 1 lần** khi nghe hướng dẫn.\n  + Con **nói chuyện riêng 2 lần** trong giờ thực hành.",
              quickFixImprovementsFixed:
                "Trong buổi học hôm nay con còn cần chú ý thêm:\n  + Con **mất tập trung 1 lần** khi nghe hướng dẫn.\n  + Con **nói chuyện riêng 2 lần** trong giờ thực hành.",
            });
            assert.equal(
              qcMissed.length === 0 && pathFailures.length === 0,
              true,
              `QC missed=[${qcMissed.join(", ")}]; Paths failed=[${pathFailures.slice(0, 6).join("; ")}]`
            );
          }
        );

        await sub(
          "A03.3",
          "Both ends: 'mười hai lần' MUST parse as 12 (NOT 2!), evidence reader parses word/lượt, plus controls ('hai lần mỗi tuần', praise, exact matching word/lượt)",
          () => {
            // Output checker: today has 2 lần, AI says "mười hai lần" (12) -> MUST REJECT (not match inner "hai lần" = 2!)
            const out12 = qcGuardMod.validateMemoryCommentAgainstTodayEvidence({
              commentText:
                "- **Điểm mạnh của học viên:** Con nắm bài.\n\n- **Điểm cần cải thiện:** Hôm nay con mất tập trung mười hai lần trong giờ học.\n\n- **Lời khuyên:** Ba mẹ nhắc con tập trung hơn.",
              todayRecordedIssues: ["Mất tập trung (2 lần)"],
              todayQuickTags: ["👀 Mất tập trung"],
              todayTeacherNote: "Con mất tập trung 2 lần trong giờ.",
              priorIssueCategories: ["khong_chu_y"],
              priorIssueCounts: { khong_chu_y: 2 },
            });
            assert.equal(
              out12.valid,
              false,
              "Output 'mười hai lần' was wrongly accepted as 2 instead of 12!"
            );

            // Evidence reader: today note says "mười hai lần" (12), AI says "2 lần" -> MUST REJECT; AI says "12 lần" -> MUST ACCEPT
            const ev12Reject2 = qcGuardMod.validateMemoryCommentAgainstTodayEvidence({
              commentText:
                "- **Điểm mạnh của học viên:** Con nắm bài.\n\n- **Điểm cần cải thiện:** Hôm nay con mất tập trung 2 lần trong giờ học.\n\n- **Lời khuyên:** Ba mẹ nhắc con tập trung hơn.",
              todayRecordedIssues: [],
              todayQuickTags: ["👀 Mất tập trung"],
              todayTeacherNote: "Hôm nay con mất tập trung mười hai lần trong giờ học.",
              priorIssueCategories: ["khong_chu_y"],
              priorIssueCounts: { khong_chu_y: 2 },
            });
            assert.equal(
              ev12Reject2.valid,
              false,
              "Evidence 'mười hai lần' wrongly parsed 'hai' as 2 and accepted AI's '2 lần'!"
            );

            const ev12Accept12 = qcGuardMod.validateMemoryCommentAgainstTodayEvidence({
              commentText:
                "- **Điểm mạnh của học viên:** Con nắm bài.\n\n- **Điểm cần cải thiện:** Hôm nay con mất tập trung 12 lần trong giờ học.\n\n- **Lời khuyên:** Ba mẹ nhắc con tập trung hơn.",
              todayRecordedIssues: [],
              todayQuickTags: ["👀 Mất tập trung"],
              todayTeacherNote: "Hôm nay con mất tập trung mười hai lần trong giờ học.",
              priorIssueCategories: ["khong_chu_y"],
              priorIssueCounts: { khong_chu_y: 2 },
            });
            assert.equal(
              ev12Accept12.valid,
              true,
              `Evidence 'mười hai lần' failed to accept matching '12 lần': ${ev12Accept12.reasons.join("; ")}`
            );

            // Evidence reader parses Vietnamese word-numbers & `lượt`
            const evWordMatch = qcGuardMod.validateMemoryCommentAgainstTodayEvidence({
              commentText:
                "- **Điểm mạnh của học viên:** Con hoàn thành bài cơ bản.\n\n- **Điểm cần cải thiện:** Con mất tập trung 1 lần và nói chuyện riêng 2 lần.\n\n- **Lời khuyên:** Ba mẹ nhắc con chú ý hơn.",
              todayRecordedIssues: [],
              todayQuickTags: ["👀 Mất tập trung"],
              todayTeacherNote: "Con mất tập trung một lượt và nói chuyện riêng hai lượt.",
              priorIssueCategories: ["khong_chu_y"],
              priorIssueCounts: { khong_chu_y: 2 },
            });
            assert.equal(
              evWordMatch.valid,
              true,
              `Evidence 'một lượt / hai lượt' failed to accept matching '1 lần / 2 lần': ${evWordMatch.reasons.join("; ")}`
            );

            // Control 1: "hai lần mỗi tuần" in Lời khuyên allowed
            const freqCtrl = qcGuardMod.validateMemoryCommentAgainstTodayEvidence({
              commentText:
                "- **Điểm mạnh của học viên:** Con tiếp thu bài rất tốt.\n\n- **Điểm cần cải thiện:** Con rèn thêm tốc độ thao tác.\n\n- **Lời khuyên:** Ba mẹ khuyến khích con ôn bài hai lần mỗi tuần nhé.",
              todayRecordedIssues: [],
              todayQuickTags: ["✅ Tiếp thu tốt"],
              todayTeacherNote: "Con học tốt.",
              priorIssueCategories: ["khong_chu_y"],
              priorIssueCounts: { khong_chu_y: 2 },
            });
            assert.equal(
              freqCtrl.valid,
              true,
              `Home practice 'hai lần mỗi tuần' falsely blocked: ${freqCtrl.reasons.join("; ")}`
            );

            // Control 2: positive praise allowed
            const praiseCtrl = qcGuardMod.validateMemoryCommentAgainstTodayEvidence({
              commentText:
                "- **Điểm mạnh của học viên:** Con đã tập trung rất tốt trong giờ học.\n\n- **Điểm cần cải thiện:** Con rèn thêm tốc độ viết code.\n\n- **Lời khuyên:** Ba mẹ khích lệ con giữ phong độ.",
              todayRecordedIssues: [],
              todayQuickTags: ["✅ Tiếp thu tốt"],
              todayTeacherNote: "Con học tốt.",
              priorIssueCategories: ["khong_chu_y"],
              priorIssueCounts: { khong_chu_y: 2 },
            });
            assert.equal(
              praiseCtrl.valid,
              true,
              `Positive praise falsely blocked: ${praiseCtrl.reasons.join("; ")}`
            );

            // Control 3: exact matching word/lượt counts allowed
            const exactWordCtrl = qcGuardMod.validateMemoryCommentAgainstTodayEvidence({
              commentText:
                "- **Điểm mạnh của học viên:** Con hoàn thành phần cơ bản.\n\n- **Điểm cần cải thiện:** Con mất tập trung một lần và nói chuyện riêng hai lượt trong giờ.\n\n- **Lời khuyên:** Ba mẹ nhắc con giữ tập trung tốt hơn.",
              todayRecordedIssues: ["Mất tập trung (1 lần)", "Nói chuyện riêng (2 lần)"],
              todayQuickTags: ["👀 Mất tập trung"],
              todayTeacherNote: "Con mất tập trung 1 lần và nói chuyện riêng 2 lần trong giờ.",
              priorIssueCategories: ["khong_chu_y"],
              priorIssueCounts: { khong_chu_y: 2 },
            });
            assert.equal(
              exactWordCtrl.valid,
              true,
              `Exact matching word/lượt counts falsely blocked: ${exactWordCtrl.reasons.join("; ")}`
            );
          }
        );

        await sub(
          "A03.4",
          "R1[P2-2 & P2-3]: quick_fix accepts 'hai lần'/'2 lượt' counts, blocks noun-subject/'dành đủ sự tập trung' across 3 paths, & buildPriorMemory parses 'chưa tập trung nghe giảng ba lần'",
          async () => {
            // P2-2: validateAiQuickFixProposal accepts exact Vietnamese word-numbers & lượt (prose + bullet), rejects wrong count
            for (const [srcIssue, goodProp, badProp] of [
              [
                "Mất tập trung (2 lần)",
                "- **Điểm mạnh của học viên:** Con nắm bài tốt.\n\n- **Điểm cần cải thiện:** Trong buổi học hôm nay con còn mất tập trung hai lần khi nghe giảng.\n\n- **Lời khuyên:** Ba mẹ nhắc con giữ tập trung nhé.",
                "- **Điểm mạnh của học viên:** Con nắm bài tốt.\n\n- **Điểm cần cải thiện:** Trong buổi học hôm nay con còn mất tập trung ba lần khi nghe giảng.\n\n- **Lời khuyên:** Ba mẹ nhắc con giữ tập trung nhé.",
              ],
              [
                "Mất tập trung (2 lượt)",
                "- **Điểm mạnh của học viên:** Con nắm bài tốt.\n\n- **Điểm cần cải thiện:** Trong giờ con cần lưu ý:\n  + **Mất tập trung (2 lượt)** trong giờ thực hành.\n\n- **Lời khuyên:** Ba mẹ nhắc con giữ tập trung nhé.",
                "- **Điểm mạnh của học viên:** Con nắm bài tốt.\n\n- **Điểm cần cải thiện:** Trong giờ con cần lưu ý:\n  + **Mất tập trung (3 lượt)** trong giờ thực hành.\n\n- **Lời khuyên:** Ba mẹ nhắc con giữ tập trung nhé.",
              ],
            ] as const) {
              const okRes = qcGuardMod.validateAiQuickFixProposal({
                originalText: `- **Điểm mạnh của học viên:** Con nắm bài.\n\n- **Điểm cần cải thiện:** ${srcIssue}.\n\n- **Lời khuyên:** Ba mẹ nhắc con.`,
                proposedText: goodProp,
                lockedIssues: [srcIssue],
                targetFullName: "Phạm Bảo Châu",
              });
              assert.equal(
                okRes.valid,
                true,
                `[P2-2] Valid quick_fix preserving exact count was falsely rejected: ${okRes.codes.join(",")} ${okRes.reasons.join("; ")}`
              );
              const badRes = qcGuardMod.validateAiQuickFixProposal({
                originalText: `- **Điểm mạnh của học viên:** Con nắm bài.\n\n- **Điểm cần cải thiện:** ${srcIssue}.\n\n- **Lời khuyên:** Ba mẹ nhắc con.`,
                proposedText: badProp,
                lockedIssues: [srcIssue],
                targetFullName: "Phạm Bảo Châu",
              });
              assert.equal(badRes.valid, false, "[P2-2] Wrong count in quick_fix must be rejected");
              assert.ok(badRes.codes.includes("ALTERED_ISSUE_COUNT"));
            }

            // P2-3a: Noun-subject & "dành đủ sự tập trung" blocked across QC + ALL 3 paths + praise controls accepted
            const nounVariants: ReadonlyArray<[string, string]> = [
              ["Sự tập trung còn chưa cao", "Sự tập trung của con còn chưa cao trong buổi học."],
              ["Khả năng tập trung chưa ổn định", "Khả năng tập trung của con chưa ổn định khi làm bài."],
              ["Mức độ chú ý còn hạn chế", "Mức độ chú ý của con còn hạn chế."],
              ["Chưa dành đủ sự tập trung", "Con chưa dành đủ sự tập trung cho phần thực hành."],
            ];
            for (const [label, sentence] of nounVariants) {
              const r = qcGuardMod.validateMemoryCommentAgainstTodayEvidence({
                commentText: `- **Điểm mạnh của học viên:** Con làm tốt bài học.\n\n- **Điểm cần cải thiện:** ${sentence}\n\n- **Lời khuyên:** Ba mẹ nhắc con ôn bài.`,
                todayRecordedIssues: [],
                todayQuickTags: ["✅ Tiếp thu tốt"],
                todayTeacherNote: "Con học tốt, hoàn thành bài.",
                priorIssueCategories: ["khong_chu_y"],
                priorIssueCounts: { khong_chu_y: 2 },
              });
              assert.equal(r.valid, false, `[P2-3a] QC missed noun-subject variant: ${label}`);
            }
            const nounPathFails = await runAllThreePathsBlocked({
              badSentences: nounVariants,
              todayQuickTags: ["✅ Tiếp thu tốt"],
              todayTeacherNote: "Con hoàn thành bài tập Python đúng yêu cầu, tiếp thu tốt.",
              expectedRejectCode: "MEMORY_PRIOR_DISCIPLINE_BLEED",
            });
            assert.equal(nounPathFails.length, 0, `[P2-3a] Paths failed: ${nounPathFails.join("; ")}`);

            const nounPraiseOk = qcGuardMod.validateMemoryCommentAgainstTodayEvidence({
              commentText:
                "- **Điểm mạnh của học viên:** Sự tập trung của con rất cao và khả năng tập trung của con rất ổn định trong giờ học.\n\n- **Điểm cần cải thiện:** Con rèn thêm tốc độ viết code.\n\n- **Lời khuyên:** Ba mẹ khích lệ con giữ phong độ.",
              todayRecordedIssues: [],
              todayQuickTags: ["✅ Tiếp thu tốt"],
              todayTeacherNote: "Con học tốt.",
              priorIssueCategories: ["khong_chu_y"],
              priorIssueCounts: { khong_chu_y: 2 },
            });
            assert.equal(nounPraiseOk.valid, true, `[P2-3a] Positive noun praise falsely blocked: ${nounPraiseOk.reasons.join("; ")}`);

            // P2-3b: buildPriorMemoryForSessionAi extracts 'khong_chu_y' with count 3 from prior verified comment (0 classroom logs)
            const clsP23 = "VT-A03P23";
            const stuP23 = "A03_P23_S1";
            studentRepo.upsert({ studentId: stuP23, classId: clsP23, fullName: "Đặng Minh Trí", isActive: 1 });
            classSessionRepo.upsert({ classId: clsP23, className: clsP23, sessionId: `${clsP23}_SESS_2`, sessionNumber: 2, topic: "Biến", date: "02/03/2026" });
            classSessionRepo.upsert({ classId: clsP23, className: clsP23, sessionId: `${clsP23}_SESS_3`, sessionNumber: 3, topic: "Vòng lặp", date: "09/03/2026" });
            sessionFeedbackRepo.upsert({
              classId: clsP23,
              sessionId: `${clsP23}_SESS_2`,
              studentId: stuP23,
              attendanceStatus: "PRESENT",
              finalText:
                "- **Điểm mạnh của học viên:** Con nắm được khái niệm biến.\n\n- **Điểm cần cải thiện:** Trong buổi học con còn chưa tập trung nghe giảng ba lần.\n\n- **Lời khuyên:** Ba mẹ nhắc con ôn bài tập về nhà 2 lần/tuần.",
              status: "VERIFIED",
            });
            const priorMem = progressSvcMod.buildPriorMemoryForSessionAi({
              classId: clsP23,
              studentId: stuP23,
              currentSessionNumber: 3,
              targetFullName: "Đặng Minh Trí",
              allClassStudentNames: ["Đặng Minh Trí"],
            });
            assert.ok(
              priorMem.priorIssueCategories.includes("khong_chu_y"),
              `[P2-3b] Expected priorIssueCategories to include 'khong_chu_y', got ${JSON.stringify(priorMem.priorIssueCategories)}`
            );
            assert.equal(
              priorMem.priorIssueCounts.khong_chu_y,
              3,
              `[P2-3b] Expected priorIssueCounts.khong_chu_y=3, got ${JSON.stringify(priorMem.priorIssueCounts)}`
            );
            assert.equal(
              priorMem.priorIssueCategories.includes("chua_btvn"),
              false,
              "[P2-3b] Routine advice 'ôn bài tập về nhà 2 lần/tuần' must NOT create phantom chua_btvn!"
            );
          }
        );

        await sub(
          "A03.5",
          "R2[P2-1]: End-to-end quick_fix route & CommentGenerator parse word/lượt counts, catch G3b 'ba lần' vs 'hai lần', strip uncounted word/lượt, and preserve 'mười hai lần'",
          async () => {
            const clsR2 = "VT-A03R2P2";
            const stuR2 = "A03_R2_S1";
            const sessR2 = `${clsR2}_SESS_6`;
            studentRepo.upsert({ studentId: stuR2, classId: clsR2, fullName: "Hoàng Gia Bảo", isActive: 1 });
            classSessionRepo.upsert({
              classId: clsR2,
              className: clsR2,
              sessionId: sessR2,
              sessionNumber: 6,
              topic: "Vòng lặp Python",
              date: "14/03/2026",
            });

            // 1. End-to-end quick_fix route with teacherNote "hai lần" -> Gemini outputs "2 lượt" (and "2 lần") -> HTTP 200 (no false 422!)
            // Draft omits `- **Lời khuyên:**` so QC flags a genuine text-fixable warning and invokes Gemini quick_fix.
            for (const [noteText, draftText, aiImp] of [
              [
                "Con mất tập trung hai lần khi nghe giảng.",
                "- **Điểm mạnh của học viên:** Con hiểu bài tốt.\n\n- **Điểm cần cải thiện:** Con mất tập trung hai lần khi nghe giảng.",
                "Trong giờ học hôm nay con còn mất tập trung 2 lượt khi nghe giảng, cần chú ý hơn nhé.",
              ],
              [
                "Con mất tập trung 2 lượt khi nghe giảng.",
                "- **Điểm mạnh của học viên:** Con hiểu bài tốt.\n\n- **Điểm cần cải thiện:** Con mất tập trung 2 lượt khi nghe giảng.",
                "Trong giờ học hôm nay con còn mất tập trung 2 lần khi nghe giảng, cần chú ý hơn nhé.",
              ],
            ] as const) {
              sessionFeedbackRepo.upsert({
                classId: clsR2,
                sessionId: sessR2,
                studentId: stuR2,
                attendanceStatus: "PRESENT",
                quickTagsJson: JSON.stringify(["👀 Mất tập trung"]),
                teacherNote: noteText,
                finalText: draftText,
                status: "DRAFT",
              });
              const row = sessionFeedbackRepo.findOne(clsR2, sessR2, stuR2)!;
              const rowVer = JSON.parse(row.versionMetaJson || "{}").rowVer ?? 0;
              nextGeminiResponder = () =>
                JSON.stringify({
                  strengths: "Con hiểu bài và hoàn thành phần cơ bản.",
                  improvements: aiImp,
                  actionPlan: "Ba mẹ đồng hành cùng con duy trì tập trung nhé.",
                  formattedFullComment: `- **Điểm mạnh của học viên:** Con hiểu bài và hoàn thành phần cơ bản.\n\n- **Điểm cần cải thiện:** ${aiImp}\n\n- **Lời khuyên:** Ba mẹ đồng hành cùng con duy trì tập trung nhé.`,
                });
              const qfRaw = await generateAiPOST(
                makeLocalRequest("http://127.0.0.1:3000/api/session-comments/generate-ai", {
                  method: "POST",
                  headers: { "Content-Type": "application/json" },
                  body: JSON.stringify({
                    mode: "quick_fix",
                    usePriorMemory: false,
                    session: {
                      classId: clsR2,
                      classCode: clsR2,
                      sessionId: sessR2,
                      sessionNumber: 6,
                      topic: "Vòng lặp Python",
                    },
                    student: {
                      studentId: stuR2,
                      fullName: "Hoàng Gia Bảo",
                      isActive: true,
                      attendanceStatus: "PRESENT",
                      quickTags: ["👀 Mất tập trung"],
                      teacherNote: noteText,
                      currentCommentText: draftText,
                      expectedRowVer: rowVer,
                      status: "DRAFT",
                    },
                  }),
                })
              );
              const qfJson = await qfRaw.json();
              assert.equal(
                qfRaw.status,
                200,
                `[R2-P2-1] quick_fix falsely rejected valid word/lượt count (http=${qfRaw.status}): ${JSON.stringify(qfJson)}`
              );
              assert.equal(qfJson.success, true);
              assert.notEqual(qfJson.rejected, true);
            }

            // 2. G3b draft "ba lần" vs note "hai lần" conflict -> blocked BEFORE Gemini (0 Gemini calls)
            const conflictDraft =
              "- **Điểm mạnh của học viên:** Con hiểu bài.\n\n- **Điểm cần cải thiện:** Con mất tập trung ba lần trong giờ.";
            sessionFeedbackRepo.upsert({
              classId: clsR2,
              sessionId: sessR2,
              studentId: stuR2,
              attendanceStatus: "PRESENT",
              quickTagsJson: JSON.stringify(["👀 Mất tập trung"]),
              teacherNote: "Con mất tập trung hai lần khi nghe giảng.",
              finalText: conflictDraft,
              status: "DRAFT",
            });
            const rowConf = sessionFeedbackRepo.findOne(clsR2, sessR2, stuR2)!;
            const rowConfVer = JSON.parse(rowConf.versionMetaJson || "{}").rowVer ?? 0;
            geminiCallCount = 0;
            const confRaw = await generateAiPOST(
              makeLocalRequest("http://127.0.0.1:3000/api/session-comments/generate-ai", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                  mode: "quick_fix",
                  usePriorMemory: false,
                  session: {
                    classId: clsR2,
                    classCode: clsR2,
                    sessionId: sessR2,
                    sessionNumber: 6,
                    topic: "Vòng lặp Python",
                  },
                  student: {
                    studentId: stuR2,
                    fullName: "Hoàng Gia Bảo",
                    isActive: true,
                    attendanceStatus: "PRESENT",
                    quickTags: ["👀 Mất tập trung"],
                    teacherNote: "Con mất tập trung hai lần khi nghe giảng.",
                    currentCommentText: conflictDraft,
                    expectedRowVer: rowConfVer,
                    status: "DRAFT",
                  },
                }),
              })
            );
            const confJson = await confRaw.json();
            assert.equal(geminiCallCount, 0, "[R2-P2-1] G3b word-number conflict must block BEFORE Gemini!");
            assert.ok(
              confJson.rejected === true ||
                (Array.isArray(confJson.rejectedCodes) &&
                  confJson.rejectedCodes.includes("ISSUE_COUNT_CONFLICT_WITH_NOTE")),
              `[R2-P2-1] G3b missed 'ba lần' vs 'hai lần' conflict: ${JSON.stringify(confJson)}`
            );

            // 3. Batch post-processing:
            // (a) uncounted note strips hallucinated "hai lần" / "(2 lượt)"
            nextGeminiResponder = () =>
              JSON.stringify({
                feedbacks: [
                  {
                    anonymousId: "STUDENT_01",
                    strengths: "Con hoàn thành bài tập Python tốt.",
                    improvements: "Trong giờ học hôm nay con còn mất tập trung hai lần và bị nhắc (2 lượt) khi thực hành.",
                    actionPlan: "Ba mẹ đồng hành cùng con duy trì tập trung nhé.",
                    formattedFullComment:
                      "- **Điểm mạnh của học viên:** Con hoàn thành bài tập Python tốt.\n\n- **Điểm cần cải thiện:** Trong giờ học hôm nay con còn mất tập trung hai lần và bị nhắc (2 lượt) khi thực hành.\n\n- **Lời khuyên:** Ba mẹ đồng hành cùng con duy trì tập trung nhé.",
                  },
                ],
              });
            const uncountedRes = await commentGenMod.CommentGenerator.generateBatchComments(
              { classId: clsR2, classCode: clsR2, sessionId: sessR2, sessionNumber: 6, topic: "Vòng lặp Python" },
              [
                {
                  studentId: stuR2,
                  fullName: "Hoàng Gia Bảo",
                  isActive: true,
                  attendanceStatus: "PRESENT",
                  quickTags: ["👀 Mất tập trung"],
                  teacherNote: "Con mất tập trung khi làm bài.",
                },
              ]
            );
            const uncountedText = uncountedRes[0]?.formattedFullComment || "";
            assert.deepEqual(
              qcGuardMod.extractAllIssueCounts(uncountedText),
              [],
              `[R2-P2-1] Uncounted note failed to strip hallucinated word/lượt counts: ${uncountedText}`
            );

            // (b) expectedCount === 12 on "mười hai lần" MUST NOT corrupt into "mười 12 lần"
            nextGeminiResponder = () =>
              JSON.stringify({
                feedbacks: [
                  {
                    anonymousId: "STUDENT_01",
                    strengths: "Con hiểu ý tưởng bài tập.",
                    improvements: "Trong buổi học hôm nay con còn mất tập trung mười hai lần khi nghe giảng.",
                    actionPlan: "Ba mẹ đồng hành cùng con cải thiện sự tập trung nhé.",
                    formattedFullComment:
                      "- **Điểm mạnh của học viên:** Con hiểu ý tưởng bài tập.\n\n- **Điểm cần cải thiện:** Trong buổi học hôm nay con còn mất tập trung mười hai lần khi nghe giảng.\n\n- **Lời khuyên:** Ba mẹ đồng hành cùng con cải thiện sự tập trung nhé.",
                  },
                ],
              });
            const twelveRes = await commentGenMod.CommentGenerator.generateBatchComments(
              { classId: clsR2, classCode: clsR2, sessionId: sessR2, sessionNumber: 6, topic: "Vòng lặp Python" },
              [
                {
                  studentId: stuR2,
                  fullName: "Hoàng Gia Bảo",
                  isActive: true,
                  attendanceStatus: "PRESENT",
                  quickTags: ["👀 Mất tập trung"],
                  teacherNote: "Con mất tập trung 12 lần khi nghe giảng.",
                },
              ]
            );
            const twelveText = twelveRes[0]?.formattedFullComment || "";
            assert.equal(
              /mười\s+12\s+lần/i.test(twelveText),
              false,
              `[R2-P2-1] Corrupted 'mười hai lần' into 'mười 12 lần': ${twelveText}`
            );
            assert.ok(
              qcGuardMod.extractAllIssueCounts(twelveText).includes(12),
              `[R2-P2-1] Expected count 12 preserved in output: ${twelveText}`
            );
          }
        );

        await sub(
          "A03.6",
          "R3[P2-1]: stripVietnameseIssueCounts & replaceVietnameseIssueCounts preserve balanced bold **/__ spans on **mất tập trung hai lần** / **2 lần mất tập trung** (prose & multi-bullet)",
          async () => {
            const clsR3 = "VT-A03R3P2";
            const stuR3 = "A03_R3_S1";
            const sessR3 = `${clsR3}_SESS_6`;
            studentRepo.upsert({ studentId: stuR3, classId: clsR3, fullName: "Lý Gia Hưng", isActive: 1 });
            classSessionRepo.upsert({
              classId: clsR3,
              className: clsR3,
              sessionId: sessR3,
              sessionNumber: 6,
              topic: "Hàm Python",
              date: "14/03/2026",
            });

            const assertBalancedBold = (label: string, text: string) => {
              const starCount = (text.match(/\*\*/g) || []).length;
              assert.equal(
                starCount % 2,
                0,
                `[R3-P2-1] ${label} produced unbalanced '**' count=${starCount}: ${text}`
              );
              const underCount = (text.match(/__/g) || []).length;
              assert.equal(
                underCount % 2,
                0,
                `[R3-P2-1] ${label} produced unbalanced '__' count=${underCount}: ${text}`
              );
            };

            // 1) Uncounted teacherNote + Gemini outputs `**mất tập trung hai lần**` and `**2 lần mất tập trung**` -> clean balanced `**mất tập trung**`
            for (const [caseName, rawImp] of [
              [
                "trailing-bold-strip",
                "Trong buổi học hôm nay con còn **mất tập trung hai lần** khi thầy giải thích bài.",
              ],
              [
                "leading-bold-strip",
                "Trong buổi học hôm nay con còn **2 lần mất tập trung** khi thầy giải thích bài.",
              ],
              [
                "underline-bold-strip",
                "Trong buổi học hôm nay con còn __mất tập trung hai lần__ khi thầy giải thích bài.",
              ],
            ] as const) {
              nextGeminiResponder = () =>
                JSON.stringify({
                  feedbacks: [
                    {
                      anonymousId: "STUDENT_01",
                      strengths: "Con hoàn thành bài tập đúng yêu cầu.",
                      improvements: rawImp,
                      actionPlan: "Ba mẹ nhắc con duy trì sự tập trung nhé.",
                      formattedFullComment: `- **Điểm mạnh của học viên:** Con hoàn thành bài tập đúng yêu cầu.\n\n- **Điểm cần cải thiện:** ${rawImp}\n\n- **Lời khuyên:** Ba mẹ nhắc con duy trì sự tập trung nhé.`,
                    },
                  ],
                });
              const batchRes = await commentGenMod.CommentGenerator.generateBatchComments(
                { classId: clsR3, classCode: clsR3, sessionId: sessR3, sessionNumber: 6, topic: "Hàm Python" },
                [
                  {
                    studentId: stuR3,
                    fullName: "Lý Gia Hưng",
                    isActive: true,
                    attendanceStatus: "PRESENT",
                    quickTags: ["👀 Mất tập trung"],
                    teacherNote: "Con mất tập trung khi thầy giải thích bài.",
                  },
                ]
              );
              const outText = batchRes[0]?.formattedFullComment || "";
              const savedRow = sessionFeedbackRepo.findOne(clsR3, sessR3, stuR3);
              assertBalancedBold(caseName, outText);
              assertBalancedBold(`${caseName}(sqlite)`, savedRow?.finalText || "");
              assert.deepEqual(
                qcGuardMod.extractAllIssueCounts(outText),
                [],
                `[R3-P2-1] ${caseName} left count behind: ${outText}`
              );
              if (caseName !== "underline-bold-strip") {
                assert.ok(
                  outText.includes("**mất tập trung**"),
                  `[R3-P2-1] ${caseName} expected clean '**mất tập trung**', got: ${outText}`
                );
              } else {
                assert.ok(
                  outText.includes("__mất tập trung__"),
                  `[R3-P2-1] ${caseName} expected clean '__mất tập trung__', got: ${outText}`
                );
              }
            }

            // 2) Single-issue normalizeCandidImprovementsWithPlusBullets with `(3 lần)` on `**mất tập trung hai lần**` -> balanced `**mất tập trung 3 lần**`
            const singleNorm = commentGenMod.normalizeCandidImprovementsWithPlusBullets(
              "Trong buổi học hôm nay con còn **mất tập trung hai lần** khi thầy giải thích bài.",
              {
                explicitClassroomBullets: ["Mất tập trung khi nghe giảng (3 lần)"],
                recordedIssues: ["Mất tập trung khi nghe giảng (3 lần)"],
                quickTagImprovementHints: [],
                selectedConstructiveTagLabels: [],
                hasIssuesToCorrect: true,
              }
            );
            assertBalancedBold("single-replace-3", singleNorm);
            assert.ok(
              singleNorm.includes("**mất tập trung 3 lần**"),
              `[R3-P2-1] Expected balanced '**mất tập trung 3 lần**', got: ${singleNorm}`
            );

            // 3) Multi-issue bullet `  + Con còn **mất tập trung hai lần** khi nghe giảng.` with `Mất tập trung (3 lần)` -> balanced `**mất tập trung (3 lần)**`
            const multiNorm = commentGenMod.normalizeCandidImprovementsWithPlusBullets(
              "Trong buổi học hôm nay con cần lưu ý thêm:\n  + Con còn **mất tập trung hai lần** khi nghe giảng.\n  + Con còn **nói chuyện riêng 1 lần** trong giờ thực hành.",
              {
                explicitClassroomBullets: ["Mất tập trung (3 lần)", "Nói chuyện riêng (2 lần)"],
                recordedIssues: ["Mất tập trung (3 lần)", "Nói chuyện riêng (2 lần)"],
                quickTagImprovementHints: [],
                selectedConstructiveTagLabels: [],
                hasIssuesToCorrect: true,
              }
            );
            assertBalancedBold("multi-bullet-replace-3", multiNorm);
            assert.ok(
              multiNorm.includes("**mất tập trung (3 lần)**"),
              `[R3-P2-1] Expected balanced '**mất tập trung (3 lần)**', got: ${multiNorm}`
            );
            assert.ok(
              multiNorm.includes("**nói chuyện riêng (2 lần)**"),
              `[R3-P2-1] Expected balanced '**nói chuyện riêng (2 lần)**', got: ${multiNorm}`
            );

            // 4) R4[P2-1]: Multi-bold sentences MUST NOT pair closing `**` of an earlier keyword with opening `**` of the next span
            const multiBoldNorm = commentGenMod.normalizeCandidImprovementsWithPlusBullets(
              "Trong buổi học con thao tác **vòng lặp for** còn chậm và còn **mất tập trung hai lần** khi nghe giảng.",
              {
                explicitClassroomBullets: ["Mất tập trung khi nghe giảng"],
                recordedIssues: ["Mất tập trung khi nghe giảng"],
                quickTagImprovementHints: [],
                selectedConstructiveTagLabels: [],
                hasIssuesToCorrect: true,
              }
            );
            assertBalancedBold("r4-multi-bold", multiBoldNorm);
            assert.equal(
              multiBoldNorm,
              "Trong buổi học con thao tác **vòng lặp for** còn chậm và còn **mất tập trung** khi nghe giảng.",
              `[R4-P2-1] Multi-bold sentence corrupted: ${multiBoldNorm}`
            );

            const adjBoldNorm = commentGenMod.normalizeCandidImprovementsWithPlusBullets(
              "Con ôn **biến** **hàm** và còn **mất tập trung hai lần** khi nghe giảng.",
              {
                explicitClassroomBullets: ["Mất tập trung khi nghe giảng"],
                recordedIssues: ["Mất tập trung khi nghe giảng"],
                quickTagImprovementHints: [],
                selectedConstructiveTagLabels: [],
                hasIssuesToCorrect: true,
              }
            );
            assertBalancedBold("r4-adjacent-bold", adjBoldNorm);
            assert.equal(
              adjBoldNorm,
              "Con ôn **biến** **hàm** và còn **mất tập trung** khi nghe giảng.",
              `[R4-P2-1] Adjacent bold words glued together: ${adjBoldNorm}`
            );

            const betweenBoldNorm = commentGenMod.normalizeCandidImprovementsWithPlusBullets(
              "Trong giờ thực hành Python con còn **mất tập trung khi nghe** hai lần **khi làm bài** nên tiến độ hoàn thành còn chậm.",
              {
                explicitClassroomBullets: ["Mất tập trung khi làm bài"],
                recordedIssues: ["Mất tập trung khi làm bài"],
                quickTagImprovementHints: [],
                selectedConstructiveTagLabels: [],
                hasIssuesToCorrect: true,
              }
            );
            assertBalancedBold("r4-between-bold", betweenBoldNorm);
            assert.equal(
              betweenBoldNorm,
              "Trong giờ thực hành Python con còn **mất tập trung khi nghe** **khi làm bài** nên tiến độ hoàn thành còn chậm.",
              `[R4-P2-1] Count between two bold spans corrupted outer spans: ${betweenBoldNorm}`
            );
          }
        );
      }
    );

    // =========================================================================
    // [A04] Future Session 1 (01/01/2099) with Default NOT_SUBMITTED BTVN Cell Blocked
    // =========================================================================
    await runGroup(
      "A04",
      "Future Session 1 (01/01/2099) with default NOT_SUBMITTED BTVN cell blocked (GET/POST/0 Gemini/0 cache) + controls",
      async (sub) => {
        nextGeminiResponder = () =>
          JSON.stringify({
            strengthsHighlight: "Con tích cực tham gia học tập.",
            progressTrendAndNotes: "Con mới hoàn thành buổi đầu tiên.",
            parentGuidance: "Ba mẹ đồng hành cùng con ôn tập.",
          });

        await sub(
          "A04.1",
          "Future Session 1 (01/01/2099) with ONLY default NOT_SUBMITTED BTVN cell -> canAnalyzeAi=false, previewExcerpt='', POST 400, 0 Gemini, 0 cache write",
          async () => {
            const cls = "VT-A04FUT1";
            const stuId = "A04_S1";
            studentRepo.upsert({ studentId: stuId, classId: cls, fullName: "Vũ Minh Khôi", isActive: 1 });
            classSessionRepo.upsert({
              classId: cls,
              className: cls,
              sessionId: `${cls}_SESS_1`,
              sessionNumber: 1,
              topic: "Bài 1",
              date: "01/01/2099",
              scheduledDate: "2099-01-01",
            });
            scoreMatrixRepo.save(
              cls,
              {
                success: true,
                classId: cls,
                scrapedAt: new Date().toISOString(),
                columns: [
                  {
                    columnId: "col_a04_hw1",
                    lessonId: "les_a04_hw1",
                    sessionNumber: 1,
                    title: "Homework 1",
                    lessonType: "HOMEWORK",
                  },
                ],
                rows: [
                  {
                    studentId: stuId,
                    fullName: "Vũ Minh Khôi",
                    cells: {
                      col_a04_hw1: { columnId: "col_a04_hw1", status: "NOT_SUBMITTED", score: null, maxScore: 100 },
                    },
                  },
                ],
              } as any
            );

            const dto = await (
              await progressGET(
                makeLocalRequest(
                  `http://127.0.0.1:3000/api/student-progress?classId=${cls}&studentId=${stuId}&upToSession=1`
                )
              )
            ).json();

            assert.equal(dto.timeline[0]?.attendanceStatus, "NOT_STARTED");
            assert.equal(
              dto.canAnalyzeAi,
              false,
              `Future NOT_STARTED session with default NOT_SUBMITTED BTVN returned canAnalyzeAi=${dto.canAnalyzeAi}`
            );
            assert.equal(
              dto.previewExcerpt,
              "",
              `Expected empty previewExcerpt, got '${dto.previewExcerpt}'`
            );

            geminiCallCount = 0;
            const postRes = await progressAiPOST(
              makeLocalRequest("http://127.0.0.1:3000/api/student-progress/ai-summary", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                  classId: cls,
                  studentId: stuId,
                  upToSession: 1,
                  expectedHistoryFingerprint: dto.historyFingerprint,
                  expectedTeacherScopeKey: dto.scope.teacherScopeKey,
                  forceRefresh: false,
                }),
              })
            );
            const cachedRow = studentProgressSummaryRepo.findOne(
              dto.scope.teacherScopeKey,
              cls,
              stuId,
              1
            );

            assert.equal(postRes.status, 400, `Expected POST 400, got ${postRes.status}`);
            assert.equal(geminiCallCount, 0, `Expected 0 Gemini calls, got ${geminiCallCount}`);
            assert.equal(cachedRow, undefined, "Blocked request must NOT write AI cache row!");
          }
        );

        await sub(
          "A04.2",
          "Controls: real score=0 (GRADED), early SUBMITTED_UNGRADED, early REDO, or recorded attendance -> canAnalyzeAi=true",
          async () => {
            const cases: Array<{
              cls: string;
              stuId: string;
              cellStatus: string;
              cellScore: number | null;
              withAttendance?: boolean;
            }> = [
              { cls: "VT-A04ZERO", stuId: "A04_Z", cellStatus: "GRADED", cellScore: 0 },
              { cls: "VT-A04SUB", stuId: "A04_SU", cellStatus: "SUBMITTED_UNGRADED", cellScore: null },
              { cls: "VT-A04REDO", stuId: "A04_RD", cellStatus: "REDO_REQUESTED", cellScore: null },
              { cls: "VT-A04ATT", stuId: "A04_AT", cellStatus: "NOT_SUBMITTED", cellScore: null, withAttendance: true },
            ];

            for (const c of cases) {
              studentRepo.upsert({ studentId: c.stuId, classId: c.cls, fullName: "Học Viên Control", isActive: 1 });
              classSessionRepo.upsert({
                classId: c.cls,
                className: c.cls,
                sessionId: `${c.cls}_SESS_1`,
                sessionNumber: 1,
                topic: "Bài 1",
                date: c.withAttendance ? "01/03/2026" : "01/01/2099",
                scheduledDate: c.withAttendance ? "2026-03-01" : "2099-01-01",
              });
              if (c.withAttendance) {
                classroomSessionLogRepo.upsertBatch([
                  {
                    classId: c.cls,
                    sessionNumber: 1,
                    studentId: c.stuId,
                    attendanceStatus: "PRESENT",
                    stars: 0,
                    medals: 0,
                  },
                ]);
              }
              scoreMatrixRepo.save(
                c.cls,
                {
                  success: true,
                  classId: c.cls,
                  scrapedAt: new Date().toISOString(),
                  columns: [
                    {
                      columnId: `col_${c.cls}`,
                      lessonId: `les_${c.cls}`,
                      sessionNumber: 1,
                      title: "Homework 1",
                      lessonType: "HOMEWORK",
                    },
                  ],
                  rows: [
                    {
                      studentId: c.stuId,
                      fullName: "Học Viên Control",
                      cells: {
                        [`col_${c.cls}`]: { columnId: `col_${c.cls}`, status: c.cellStatus, score: c.cellScore, maxScore: 100 },
                      },
                    },
                  ],
                } as any
              );

              const dto = await (
                await progressGET(
                  makeLocalRequest(
                    `http://127.0.0.1:3000/api/student-progress?classId=${c.cls}&studentId=${c.stuId}&upToSession=1`
                  )
                )
              ).json();
              assert.equal(
                dto.canAnalyzeAi,
                true,
                `Control ${c.cls} (${c.cellStatus}) must have canAnalyzeAi=true, got ${dto.canAnalyzeAi}`
              );
            }
          }
        );

        await sub(
          "A04.3",
          "R1[P2-1]: Future Session 1 (01/01/2099) with unapproved DRAFT feedback + default NOT_SUBMITTED BTVN stays NOT_STARTED & blocks AI (POST 400, 0 Gemini)",
          async () => {
            const clsDraft = "VT-A04DRFT";
            const stuDraft = "A04_DRFT_S1";
            studentRepo.upsert({ studentId: stuDraft, classId: clsDraft, fullName: "Nguyễn Hải Đăng", isActive: 1 });
            classSessionRepo.upsert({
              classId: clsDraft,
              className: clsDraft,
              sessionId: `${clsDraft}_SESS_1`,
              sessionNumber: 1,
              topic: "Bài 1",
              date: "01/01/2099",
              scheduledDate: "2099-01-01",
            });
            sessionFeedbackRepo.upsert({
              classId: clsDraft,
              sessionId: `${clsDraft}_SESS_1`,
              studentId: stuDraft,
              attendanceStatus: "NOT_STARTED" as any,
              teacherNote: "Nháp chuẩn bị trước buổi học",
              finalText: "Bản nháp chưa duyệt",
              status: "DRAFT",
            });
            scoreMatrixRepo.save(
              clsDraft,
              {
                success: true,
                classId: clsDraft,
                scrapedAt: new Date().toISOString(),
                columns: [
                  {
                    columnId: "col_a04_draft",
                    lessonId: "les_a04_draft",
                    sessionNumber: 1,
                    title: "Homework 1",
                    lessonType: "HOMEWORK",
                  },
                ],
                rows: [
                  {
                    studentId: stuDraft,
                    fullName: "Nguyễn Hải Đăng",
                    cells: {
                      col_a04_draft: { columnId: "col_a04_draft", status: "NOT_SUBMITTED", score: null, maxScore: 100 },
                    },
                  },
                ],
              } as any
            );

            const dto = await (
              await progressGET(
                makeLocalRequest(
                  `http://127.0.0.1:3000/api/student-progress?classId=${clsDraft}&studentId=${stuDraft}&upToSession=1`
                )
              )
            ).json();
            assert.equal(
              dto.timeline[0]?.attendanceStatus,
              "NOT_STARTED",
              `[P2-1] Unapproved DRAFT feedback on future session flipped attendanceStatus to ${dto.timeline[0]?.attendanceStatus}!`
            );
            assert.equal(dto.canAnalyzeAi, false, "[P2-1] Future DRAFT session unlocked AI!");
            assert.equal(dto.previewExcerpt, "");
            geminiCallCount = 0;
            const postRes = await progressAiPOST(
              makeLocalRequest("http://127.0.0.1:3000/api/student-progress/ai-summary", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                  classId: clsDraft,
                  studentId: stuDraft,
                  upToSession: 1,
                  expectedHistoryFingerprint: dto.historyFingerprint,
                  expectedTeacherScopeKey: dto.scope.teacherScopeKey,
                  forceRefresh: false,
                }),
              })
            );
            assert.equal(postRes.status, 400);
            assert.equal(geminiCallCount, 0);

            // Even if another peer had a log making target student's future session UNKNOWN,
            // default NOT_SUBMITTED BTVN on a future session MUST NOT unlock AI!
            studentRepo.upsert({ studentId: "A04_PEER", classId: clsDraft, fullName: "Bạn Khác", isActive: 1 });
            classroomSessionLogRepo.upsertBatch([
              {
                classId: clsDraft,
                sessionNumber: 1,
                studentId: "A04_PEER",
                attendanceStatus: "PRESENT",
                stars: 1,
                medals: 0,
              },
            ]);
            const dtoPeer = await (
              await progressGET(
                makeLocalRequest(
                  `http://127.0.0.1:3000/api/student-progress?classId=${clsDraft}&studentId=${stuDraft}&upToSession=1`
                )
              )
            ).json();
            assert.equal(
              dtoPeer.canAnalyzeAi,
              false,
              "[P2-1] Default NOT_SUBMITTED BTVN on future UNKNOWN session must NOT unlock AI!"
            );
          }
        );
      }
    );

    // =========================================================================
    // [A05] Real Playwright Chromium StudentProgressDrawer Edit-Loss & Lock Guards
    // =========================================================================
    await runGroup(
      "A05",
      "Real Playwright Chromium StudentProgressDrawer: textarea disabled during AI POST, late response (cached:false & cached:true) never overwrites edit, clean unlock on success/error/abort/switch",
      async (sub) => {
        const payloadA = makeMockProgressPayload({
          classId: "VT-A05JSB",
          studentId: "STU_A",
          studentName: "FAKE-A",
          upToSessionNumber: 6,
          stars: 12,
          excerpt: "excerpt-A",
        });
        const payloadB = makeMockProgressPayload({
          classId: "VT-A05JSB",
          studentId: "STU_B",
          studentName: "FAKE-B",
          upToSessionNumber: 6,
          stars: 20,
          excerpt: "excerpt-B",
        });

        // Helper to test both cached:false and cached:true late-response edit preservation + lock
        const runLateResponseCheck = async (cachedFlag: boolean, editText: string) => {
          const context = await browser!.newContext({ viewport: { width: 1280, height: 800 } });
          const page = await context.newPage();
          const aiGate = createDeferred<void>();
          try {
            await page.route("**/api/student-progress?*", async (route) => {
              await route.fulfill({
                status: 200,
                contentType: "application/json",
                body: JSON.stringify(payloadA),
              });
            });
            await page.route("**/api/student-progress/ai-summary", async (route) => {
              await aiGate.promise;
              await route.fulfill({
                status: 200,
                contentType: "application/json",
                body: JSON.stringify({
                  success: true,
                  cached: cachedFlag,
                  summary: {
                    strengthsHighlight: "AI strength result",
                    progressTrendAndNotes: "AI trend result",
                    parentGuidance: "AI guidance result",
                  },
                  anonymizedExcerpt: "excerpt-A",
                }),
              });
            });

            await page.goto(drawerServer!.url, { waitUntil: "domcontentloaded" });
            await page.waitForFunction(() => Boolean((window as any).__harnessReady));
            await page.evaluate(() => {
              (window as any).__setDrawerProps({
                open: true,
                classId: "VT-A05JSB",
                studentId: "STU_A",
                studentName: "FAKE-A",
                upToSessionNumber: 6,
              });
            });
            await page.waitForSelector('[data-testid="student-progress-ai-details"]');
            await page.click('[data-testid="student-progress-ai-details"] summary');
            await page.waitForSelector('[data-testid="student-progress-excerpt-textarea"]');

            const ta = page.locator('[data-testid="student-progress-excerpt-textarea"]');
            assert.equal(await ta.inputValue(), "excerpt-A");

            // Click submit -> AI POST held on aiGate
            await page.click('[data-testid="student-progress-ai-submit-btn"]');
            await page.waitForTimeout(80);

            const disabledWhileAnalyzing = await ta.isDisabled();

            // Even if draft state is mutated while in-flight (e.g. if unlocked or via DOM/React change),
            // the late AI response MUST NEVER overwrite user's newer edit!
            await page.evaluate((nextVal) => {
              const el = document.querySelector(
                '[data-testid="student-progress-excerpt-textarea"]'
              ) as HTMLTextAreaElement | null;
              if (!el) return;
              el.disabled = false;
              const setter = Object.getOwnPropertyDescriptor(
                window.HTMLTextAreaElement.prototype,
                "value"
              )?.set;
              setter?.call(el, nextVal);
              el.dispatchEvent(new Event("input", { bubbles: true }));
            }, editText);
            await page.waitForTimeout(40);
            assert.equal(await ta.inputValue(), editText);

            // Release delayed AI response
            aiGate.resolve();
            await page.waitForFunction(() =>
              Boolean(
                document
                  .querySelector('[data-testid="student-progress-drawer"]')
                  ?.textContent?.includes("AI strength result")
              )
            );
            await page.waitForTimeout(60);

            const endVal = await ta.inputValue();
            const disabledAfterDone = await ta.isDisabled();

            const errs: string[] = [];
            if (disabledWhileAnalyzing !== true) {
              errs.push(`disabledWhileAnalyzing=${disabledWhileAnalyzing} (expected true)`);
            }
            if (endVal !== editText) {
              errs.push(`endVal='${endVal}' overwrote user edit '${editText}'`);
            }
            if (disabledAfterDone !== false) {
              errs.push(`disabledAfterDone=${disabledAfterDone} (expected false)`);
            }
            assert.equal(errs.length, 0, `[cached=${cachedFlag}] ${errs.join("; ")}`);
          } finally {
            await context.close();
          }
        };

        await sub(
          "A05.1",
          "Delayed AI POST (cached: false): textarea disabled while pending, late response never overwrites newer edit, unlocks cleanly on success",
          async () => {
            await runLateResponseCheck(false, "EDIT-MADE-DURING-ANALYSIS");
          }
        );

        await sub(
          "A05.2",
          "Delayed AI POST (cached: true): textarea disabled while pending, late cached response never overwrites newer edit, unlocks cleanly",
          async () => {
            await runLateResponseCheck(true, "EDIT-MADE-DURING-CACHED-ANALYSIS");
          }
        );

        await sub(
          "A05.3",
          "Textarea unlocks cleanly after HTTP 500 error, abort (close/reopen), and student switch (STU_A -> STU_B)",
          async () => {
            const context = await browser!.newContext({ viewport: { width: 1280, height: 800 } });
            const page = await context.newPage();
            let mode: "error" | "abort_close" | "switch" = "error";
            let gate = createDeferred<void>();

            try {
              await page.route("**/api/student-progress?*", async (route) => {
                const urlObj = new URL(route.request().url());
                const stu = urlObj.searchParams.get("studentId") === "STU_B" ? payloadB : payloadA;
                await route.fulfill({
                  status: 200,
                  contentType: "application/json",
                  body: JSON.stringify(stu),
                });
              });
              await page.route("**/api/student-progress/ai-summary", async (route) => {
                const localMode = mode;
                const localGate = gate;
                await localGate.promise;
                if (localMode === "error") {
                  await route.fulfill({
                    status: 500,
                    contentType: "application/json",
                    body: JSON.stringify({ success: false, error: "Simulated 500 AI error" }),
                  });
                } else {
                  await route.fulfill({
                    status: 200,
                    contentType: "application/json",
                    body: JSON.stringify({
                      success: true,
                      cached: false,
                      summary: {
                        strengthsHighlight: "Late A",
                        progressTrendAndNotes: "Late A",
                        parentGuidance: "Late A",
                      },
                      anonymizedExcerpt: "excerpt-A",
                    }),
                  });
                }
              });

              await page.goto(drawerServer!.url, { waitUntil: "domcontentloaded" });
              await page.waitForFunction(() => Boolean((window as any).__harnessReady));
              await page.evaluate(() => {
                (window as any).__setDrawerProps({
                  open: true,
                  classId: "VT-A05JSB",
                  studentId: "STU_A",
                  studentName: "FAKE-A",
                  upToSessionNumber: 6,
                });
              });
              await page.waitForSelector('[data-testid="student-progress-ai-details"]');
              await page.click('[data-testid="student-progress-ai-details"] summary');
              const ta = page.locator('[data-testid="student-progress-excerpt-textarea"]');

              // (a) HTTP 500 error -> disabled while pending, unlocked after error
              mode = "error";
              gate = createDeferred<void>();
              await page.click('[data-testid="student-progress-ai-submit-btn"]');
              await page.waitForTimeout(60);
              assert.equal(await ta.isDisabled(), true, "[error] Textarea must be disabled while in-flight");
              gate.resolve();
              await page.waitForFunction(() =>
                Boolean(
                  document
                    .querySelector('[data-testid="student-progress-drawer"]')
                    ?.textContent?.includes("Simulated 500 AI error")
                )
              );
              assert.equal(await ta.isDisabled(), false, "[error] Textarea must unlock after HTTP 500 error");

              // (b) Abort via close & reopen -> unlocked after reopen
              mode = "abort_close";
              gate = createDeferred<void>();
              await page.click('[data-testid="student-progress-ai-submit-btn"]');
              await page.waitForTimeout(60);
              assert.equal(await ta.isDisabled(), true, "[abort] Textarea must be disabled while in-flight");
              await page.evaluate(() => {
                (window as any).__setDrawerProps({ open: false });
              });
              await page.waitForTimeout(40);
              gate.resolve();
              await page.evaluate(() => {
                (window as any).__setDrawerProps({
                  open: true,
                  classId: "VT-A05JSB",
                  studentId: "STU_A",
                  studentName: "FAKE-A",
                  upToSessionNumber: 6,
                });
              });
              await page.waitForSelector('[data-testid="student-progress-ai-details"]');
              const detailsAfterReopen = page.locator('[data-testid="student-progress-ai-details"]');
              if (!(await detailsAfterReopen.evaluate((el: any) => Boolean(el.open)))) {
                await page.click('[data-testid="student-progress-ai-details"] summary');
              }
              assert.equal(await ta.isDisabled(), false, "[abort] Textarea must unlock after close+reopen");

              // (c) Student switch STU_A -> STU_B while STU_A POST pending -> STU_B unlocked & holds excerpt-B
              mode = "switch";
              gate = createDeferred<void>();
              await page.click('[data-testid="student-progress-ai-submit-btn"]');
              await page.waitForTimeout(60);
              assert.equal(await ta.isDisabled(), true, "[switch] Textarea must be disabled while STU_A in-flight");
              await page.evaluate(() => {
                (window as any).__setDrawerProps({
                  open: true,
                  classId: "VT-A05JSB",
                  studentId: "STU_B",
                  studentName: "FAKE-B",
                  upToSessionNumber: 6,
                });
              });
              await page.waitForFunction(() =>
                Boolean(
                  document
                    .querySelector('[data-testid="student-progress-kpi-rewards"]')
                    ?.textContent?.includes("20")
                )
              );
              gate.resolve();
              await page.waitForTimeout(80);
              const detailsB = page.locator('[data-testid="student-progress-ai-details"]');
              if (!(await detailsB.evaluate((el: any) => Boolean(el.open)))) {
                await page.click('[data-testid="student-progress-ai-details"] summary');
              }
              assert.equal(await ta.isDisabled(), false, "[switch] STU_B textarea must be unlocked after switch");
              assert.equal(await ta.inputValue(), "excerpt-B", "[switch] STU_B excerpt must remain excerpt-B");
            } finally {
              await context.close();
            }
          }
        );
      }
    );

    // =========================================================================
    // [A06] Zalo New-Homework Extraction 1-Word Roster Name Leak (Same-Line & Split-Line)
    // =========================================================================
    await runGroup(
      "A06",
      "Zalo new-homework extraction fail-closed for 1-word roster names (same-line & split-line) + preview confirm block + safe Vietnamese controls",
      async (sub) => {
        const roster = ["Nguyễn Minh Anh", "Đỗ Gia Huy", "Trần Quang Minh", "Lê Gia An"];

        await sub(
          "A06.1",
          "Same-line 'Nhắc Anh và Huy hoàn thành nốt phần tuần trước.' -> fail-closed (ok:false, ambiguous:true, text:'') + blocked from preview confirm",
          async () => {
            const text = [
              "📝 NHIỆM VỤ KHI VỀ NHÀ:",
              "+ Làm đủ các bài.",
              "Nhắc Anh và Huy hoàn thành nốt phần tuần trước.",
            ].join("\n");
            const res = zaloRichMod.extractZaloNewHomeworkOnly(text, { classRosterNames: roster });
            assert.equal(res.ok, false, `Expected ok=false, got ${JSON.stringify(res)}`);
            assert.equal(res.ambiguous, true, `Expected ambiguous=true, got ${JSON.stringify(res)}`);
            assert.equal(res.text, "", `Expected empty text, got '${res.text}'`);

            // Also verify in real /session-comments/page.tsx JSX VDOM preview flow
            const pageSrc = fs.readFileSync(
              path.join(repoRoot, "src/app/session-comments/page.tsx"),
              "utf8"
            );
            const transpiled = esbuild.transformSync(pageSrc, {
              loader: "tsx",
              format: "cjs",
              target: "es2022",
              jsx: "transform",
              jsxFactory: "React.createElement",
              jsxFragment: "React.Fragment",
            }).code;

            const states: any[] = [];
            const refs: any[] = [];
            const memos: any[] = [];
            const effects: Array<{ deps?: any[]; cleanup?: () => void }> = [];
            let pendingEffects: Array<() => void> = [];
            let cursor = 0;
            let dirty = true;
            let lastTree: any = null;
            const copiedHistory: string[] = [];

            const ReactMock: any = {
              Fragment: ({ children }: any) => children,
              createElement: createVElement,
              useState(init: any) {
                const idx = cursor++;
                if (!(idx in states)) states[idx] = typeof init === "function" ? init() : init;
                const setState = (next: any) => {
                  const val = typeof next === "function" ? next(states[idx]) : next;
                  if (!Object.is(val, states[idx])) {
                    states[idx] = val;
                    dirty = true;
                  }
                };
                return [states[idx], setState];
              },
              useRef(init: any) {
                const idx = cursor++;
                if (!(idx in refs)) refs[idx] = { current: init };
                return refs[idx];
              },
              useMemo(fn: any, deps?: any[]) {
                const idx = cursor++;
                const prev = memos[idx];
                const same =
                  prev &&
                  Array.isArray(deps) &&
                  Array.isArray(prev.deps) &&
                  deps.length === prev.deps.length &&
                  deps.every((d, i) => Object.is(d, prev.deps[i]));
                if (!same) memos[idx] = { value: fn(), deps };
                return memos[idx].value;
              },
              useCallback(fn: any) {
                return fn;
              },
              useEffect(fn: any, deps?: any[]) {
                const idx = cursor++;
                const prev = effects[idx];
                const prevDeps = prev?.deps;
                const same =
                  Boolean(prev) &&
                  Array.isArray(deps) &&
                  Array.isArray(prevDeps) &&
                  deps.length === prevDeps.length &&
                  deps.every((d, i) => Object.is(d, prevDeps[i]));
                if (!prev || !same) {
                  effects[idx] = { deps, cleanup: prev?.cleanup };
                  pendingEffects.push(() => {
                    if (typeof effects[idx]?.cleanup === "function") effects[idx].cleanup!();
                    const c = fn();
                    effects[idx].cleanup = typeof c === "function" ? c : undefined;
                  });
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
              react: { __esModule: true, default: ReactMock, ...ReactMock },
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
            const localStorageMock = createMockStorage({
              "mindx_zalo_draft_v1_VT-JSB15_VT-JSB15_SESS_2": JSON.stringify({
                broadcastText: text,
                part2Text: "",
                isManuallyEdited: true,
              }),
            });
            const sandbox: any = {
              module: modObj,
              exports: modObj.exports,
              React: ReactMock,
              process: { env: { NODE_ENV: "test" } },
              window: {
                localStorage: localStorageMock,
                location: { search: "" },
                history: { replaceState: () => {} },
                addEventListener: () => {},
                removeEventListener: () => {},
                confirm: () => true,
              },
              localStorage: localStorageMock,
              document: {},
              navigator: {
                clipboard: {
                  writeText: async (t: string) => {
                    copiedHistory.push(t);
                  },
                },
              },
              require(spec: string) {
                if (spec in moduleRegistry) return moduleRegistry[spec];
                return new Proxy({}, { get: () => () => null });
              },
              fetch: async (url: string) => {
                if (String(url).includes("/api/session-comments/list")) {
                  return Response.json({
                    success: true,
                    data: {
                      resolvedClassId: "VT-JSB15",
                      sessions: [{ sessionId: "VT-JSB15_SESS_2", sessionNumber: 2, topic: "CSS", date: "17/03/2026" }],
                      students: roster.map((fullName, i) => ({
                        studentId: `A06_S${i + 1}`,
                        classId: "VT-JSB15",
                        fullName,
                        isActive: 1,
                      })),
                      feedbacks: [],
                      quickTags: [],
                      syllabusList: jsonConfigMod.getCoursesSyllabus(),
                      classSyllabusOverrides: {},
                      syllabusPendingVerification: false,
                      matchedCourseResolution: { status: "MATCHED", isLego: false, courseCode: "JSB", candidateCourseCodes: [] },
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
                await new Promise((r2) => setImmediate(r2));
                if (dirty) {
                  dirty = false;
                  cursor = 0;
                  lastTree = Component();
                  const jobs = pendingEffects;
                  pendingEffects = [];
                  for (const fn of jobs) fn();
                }
              }
            };
            await flush();
            findByTestId(lastTree, "copy-zalo-menu-toggle")!.props.onClick();
            await flush();
            await findByTestId(lastTree, "copy-zalo-homework-only-btn")!.props.onClick();
            await flush();

            const extractText = (node: any): string => {
              if (node == null || typeof node === "boolean") return "";
              if (typeof node === "string" || typeof node === "number") return String(node);
              if (Array.isArray(node)) return node.map(extractText).join(" ");
              if (isVNode(node)) return extractText(node.children);
              return "";
            };
            const reviewBar = findByTestId(lastTree, "zalo-extract-review-bar");
            assert.ok(
              reviewBar,
              "Expected fail-closed manual-selection warning banner inside zalo-extract-review-bar!"
            );
            const barText = extractText(reviewBar);
            assert.match(
              barText,
              /Cần chọn thủ công|Phát hiện tên học sinh/i,
              `Expected fail-closed warning reason, got: ${barText}`
            );
            assert.equal(
              findByTestId(lastTree, "zalo-extract-review-preview"),
              undefined,
              "Ambiguous 1-word roster name leak rendered preview excerpt instead of blocking!"
            );
            assert.equal(
              findByTestId(lastTree, "zalo-extract-confirm-copy-new-hw-btn"),
              undefined,
              "Ambiguous 1-word roster name leak rendered confirm-copy button instead of blocking!"
            );
            const confirmCopyBtns = findAllNodes(
              reviewBar,
              (n) =>
                n.type === "button" &&
                /xác nhận|copy/i.test(extractText(n)) &&
                !/✕/.test(extractText(n))
            );
            assert.equal(
              confirmCopyBtns.length,
              0,
              `Ambiguous leak must NOT render any confirm/copy button (found ${confirmCopyBtns.length})!`
            );
            assert.equal(copiedHistory.length, 0, "Leaked student names to clipboard!");
          }
        );

        await sub(
          "A06.2",
          "Split-line 'Nhắc Anh và Huy\\nhoàn thành nốt phần tuần trước.' -> fail-closed (ok:false, ambiguous:true, text:'')",
          () => {
            const text = [
              "📝 NHIỆM VỤ KHI VỀ NHÀ:",
              "+ Làm đủ các bài.",
              "Nhắc Anh và Huy",
              "hoàn thành nốt phần tuần trước.",
            ].join("\n");
            const res = zaloRichMod.extractZaloNewHomeworkOnly(text, { classRosterNames: roster });
            assert.equal(res.ok, false, `Split-line variant must return ok=false, got ${JSON.stringify(res)}`);
            assert.equal(res.ambiguous, true, `Split-line variant must return ambiguous=true`);
            assert.equal(res.text, "", `Split-line variant must return text=''`);
          }
        );

        await sub(
          "A06.3",
          "Controls: normal Vietnamese words ('hình minh họa', 'an toàn', 'bài học') remain ACCEPTED (ok:true, ambiguous:false)",
          () => {
            const text = [
              "📝 NHIỆM VỤ KHI VỀ NHÀ:",
              "+ Vẽ thêm hình minh họa cho dự án đảm bảo an toàn dữ liệu trong bài học.",
              "+ Làm đủ 10 câu hỏi trắc nghiệm.",
              "⏰ Hạn nộp: Thứ Bảy, ngày 28/03/2026",
            ].join("\n");
            const res = zaloRichMod.extractZaloNewHomeworkOnly(text, { classRosterNames: roster });
            assert.equal(res.ok, true, `Control with normal Vietnamese words falsely rejected: ${JSON.stringify(res)}`);
            assert.equal(res.ambiguous, false);
            assert.ok(res.text.includes("hình minh họa"));
            assert.ok(res.text.includes("an toàn"));
            assert.ok(res.text.includes("bài học"));
          }
        );

        await sub(
          "A06.4",
          "R1[P2-4]: Single-student & indirect-object 1-word roster name reminders (6 variants + direct predicate) fail-closed while parent/weekday controls pass",
          () => {
            const rosterWithNhat = [...roster, "Trần Minh Nhật"];
            const leakLines = [
              "Nhắc lại Anh hoàn thành nốt bài cũ.",
              "Nhắc ba mẹ Anh cho con hoàn thành nốt bài tuần trước.",
              "Lưu ý Anh hoàn thành nốt phần tuần trước.",
              "Riêng Huy làm nốt bài tuần trước nhé.",
              "Còn Anh chưa nộp bài buổi trước.",
              "Anh cùng Huy hoàn thành nốt phần tuần trước.",
              "Anh chưa nộp bài buổi trước.",
            ];
            for (const leakLine of leakLines) {
              const text = ["📝 NHIỆM VỤ KHI VỀ NHÀ:", "+ Làm đủ 10 câu trắc nghiệm.", leakLine].join("\n");
              const res = zaloRichMod.extractZaloNewHomeworkOnly(text, {
                classRosterNames: rosterWithNhat,
              });
              assert.equal(
                res.ok,
                false,
                `[P2-4] Leaked 1-word roster reminder '${leakLine}': ${JSON.stringify(res)}`
              );
              assert.equal(res.ambiguous, true);
              assert.equal(res.text, "");
            }

            // Safe controls: parent reminder without student name, normal homework prose, Chủ Nhật deadline with Trần Minh Nhật in roster
            for (const safeText of [
              [
                "📝 NHIỆM VỤ KHI VỀ NHÀ:",
                "+ Nhắc ba mẹ cho con ôn hình minh họa an toàn.",
                "⏰ Hạn nộp: Chủ Nhật, ngày 29/03/2026",
              ].join("\n"),
              [
                "📝 NHIỆM VỤ KHI VỀ NHÀ:",
                "+ Hoàn thành bài tập về hình minh họa an toàn.",
                "⏰ Hạn nộp: Thứ Hai, ngày 30/03/2026",
              ].join("\n"),
            ]) {
              const ctrl = zaloRichMod.extractZaloNewHomeworkOnly(safeText, {
                classRosterNames: rosterWithNhat,
              });
              assert.equal(
                ctrl.ok,
                true,
                `[P2-4] Safe control falsely blocked: ${JSON.stringify(ctrl)}`
              );
              assert.equal(ctrl.ambiguous, false);
            }
          }
        );
      }
    );

    // =========================================================================
    // [A07] Clean-Clone Safety & Protected Real-Data Snapshot Reporting
    // =========================================================================
    await runGroup(
      "A07",
      "release-gate-verify.ts protected files + present/absent/added/removed/changed drift reporting + test-v3976-seven-fixes.ts no hardcoded 11",
      async (sub) => {
        await sub(
          "A07.1",
          "PROTECTED_REAL_FILES includes data/config/substitute_classes.json and data/config/teacher_verified_classes.json",
          () => {
            assert.equal(
              PROTECTED_REAL_FILES.includes("data/config/substitute_classes.json"),
              true,
              "PROTECTED_REAL_FILES missing data/config/substitute_classes.json"
            );
            assert.equal(
              PROTECTED_REAL_FILES.includes("data/config/teacher_verified_classes.json"),
              true,
              "PROTECTED_REAL_FILES missing data/config/teacher_verified_classes.json"
            );
          }
        );

        await sub(
          "A07.2",
          "compareProtectedHashSnapshots explicitly reports present/absent/added/removed/changed and catches intentional modify/add/delete drift in isolated temp dir",
          () => {
            const fakeRepo = path.join(tmpRoot, "a07-fake-repo");
            fs.mkdirSync(path.join(fakeRepo, "data", "config"), { recursive: true });
            fs.mkdirSync(path.join(fakeRepo, "playwright-auth"), { recursive: true });
            fs.writeFileSync(path.join(fakeRepo, "data", "running_classes.json"), "[]", "utf8");
            fs.writeFileSync(
              path.join(fakeRepo, "data", "config", "substitute_classes.json"),
              "{}",
              "utf8"
            );

            const snapBefore = snapshotProtectedHashes(fakeRepo);
            const snapSame = snapshotProtectedHashes(fakeRepo);
            const cleanRes = compareProtectedHashSnapshots(snapBefore, snapSame);
            assert.equal(cleanRes.status, "PASS");
            assert.match(
              cleanRes.detail,
              /(?:present|có\s*mặt)/i,
              `compareProtectedHashSnapshots PASS detail does not explicitly report present count: '${cleanRes.detail}'`
            );
            assert.match(
              cleanRes.detail,
              /(?:absent|vắng|missing)/i,
              `compareProtectedHashSnapshots PASS detail does not explicitly report absent count: '${cleanRes.detail}'`
            );

            // Drift 1: Modify existing protected file
            fs.writeFileSync(
              path.join(fakeRepo, "data", "running_classes.json"),
              '[{"classCode":"DRIFT"}]',
              "utf8"
            );
            const modRes = compareProtectedHashSnapshots(snapBefore, snapshotProtectedHashes(fakeRepo));
            assert.equal(modRes.status, "FAIL", "Failed to catch modified data/running_classes.json");
            assert.match(modRes.detail, /running_classes\.json/i);
            assert.match(modRes.detail, /(?:changed|modified|đổi|thay\s*đổi)/i, `Modify detail missing explicit changed label: '${modRes.detail}'`);

            // Restore running_classes.json; Drift 2: Add new protected file (teacher_verified_classes.json + extra playwright-auth json)
            fs.writeFileSync(path.join(fakeRepo, "data", "running_classes.json"), "[]", "utf8");
            fs.writeFileSync(
              path.join(fakeRepo, "data", "config", "teacher_verified_classes.json"),
              "{}",
              "utf8"
            );
            fs.writeFileSync(
              path.join(fakeRepo, "playwright-auth", "unexpected_new.json"),
              "{}",
              "utf8"
            );
            const addRes = compareProtectedHashSnapshots(snapBefore, snapshotProtectedHashes(fakeRepo));
            assert.equal(addRes.status, "FAIL", "Failed to catch added protected files");
            assert.match(addRes.detail, /teacher_verified_classes\.json/i);
            assert.match(addRes.detail, /unexpected_new\.json/i);
            assert.match(addRes.detail, /(?:added|created|phát\s*sinh|thêm)/i, `Add detail missing explicit added label: '${addRes.detail}'`);

            // Restore added files; Drift 3: Delete substitute_classes.json
            fs.unlinkSync(path.join(fakeRepo, "data", "config", "teacher_verified_classes.json"));
            fs.unlinkSync(path.join(fakeRepo, "playwright-auth", "unexpected_new.json"));
            fs.unlinkSync(path.join(fakeRepo, "data", "config", "substitute_classes.json"));
            const delRes = compareProtectedHashSnapshots(snapBefore, snapshotProtectedHashes(fakeRepo));
            assert.equal(delRes.status, "FAIL", "Failed to catch deleted data/config/substitute_classes.json");
            assert.match(delRes.detail, /substitute_classes\.json/i);
            assert.match(delRes.detail, /(?:removed|deleted|biến\s*mất|xóa)/i, `Delete detail missing explicit removed label: '${delRes.detail}'`);
          }
        );

        await sub(
          "A07.3",
          "scripts/test-v3976-seven-fixes.ts has NO hardcoded `=== 11` / `Expected exactly 11 protected real-data files` assertion",
          () => {
            const src76 = fs.readFileSync(
              path.join(repoRoot, "scripts", "test-v3976-seven-fixes.ts"),
              "utf8"
            );
            assert.equal(
              /beforeHashes\.size\s*,\s*11\b|beforeHashes\.size\s*===\s*11\b|Expected exactly 11 protected real-data files/.test(
                src76
              ),
              false,
              "scripts/test-v3976-seven-fixes.ts still contains hardcoded 11 protected real-data file count assertion!"
            );
          }
        );
      }
    );

    // =========================================================================
    // [A08] test-substitute-class-v393.ts SUB-01 Config Isolation Across Accounts
    // =========================================================================
    await runGroup(
      "A08",
      "test-substitute-class-v393.ts isolates SUB-01 config dir so SUB-01..SUB-04 passes with empty LMS_USERNAME='' and different LMS_USERNAME",
      async (sub) => {
        await sub(
          "A08.1",
          "test-substitute-class-v393.ts SUB-01..SUB-04 passes cleanly with empty LMS_USERNAME=''",
          async () => {
            const res = await runSub01ToSub04InChild({
              repoRoot,
              childTmpDir: path.join(tmpRoot, "a08-empty-user"),
              lmsUsername: "",
            });
            assert.equal(
              res.ok,
              true,
              `SUB-01..SUB-04 failed with LMS_USERNAME='': ${res.output.split(/\r?\n/).filter((l) => /FAIL|AssertionError|❌/.test(l)).slice(-3).join(" | ")}`
            );
          }
        );

        await sub(
          "A08.2",
          "test-substitute-class-v393.ts SUB-01..SUB-04 passes cleanly with different LMS_USERNAME='other_teacher@mindx.edu.vn'",
          async () => {
            const res = await runSub01ToSub04InChild({
              repoRoot,
              childTmpDir: path.join(tmpRoot, "a08-other-user"),
              lmsUsername: "other_teacher@mindx.edu.vn",
            });
            assert.equal(
              res.ok,
              true,
              `SUB-01..SUB-04 failed with LMS_USERNAME='other_teacher@mindx.edu.vn': ${res.output.split(/\r?\n/).filter((l) => /FAIL|AssertionError|❌/.test(l)).slice(-3).join(" | ")}`
            );
          }
        );
      }
    );
  } finally {
    GoogleGenerativeAI.prototype.getGenerativeModel = origGetGenerativeModel;
    (lmsHttpMod.lmsHttpClient as any).listClasses = origListClasses;
    (lmsHttpMod.lmsHttpClient as any).findClassByCode = origFindClassByCode;
    (lmsHttpMod.lmsHttpClient as any).getClassById = origGetClassById;
    (lmsHttpMod.lmsHttpClient as any).fetchMyTeacherScheduleSlotMap = origFetchSchedule;
    (lmsHttpMod.lmsHttpClient as any).getTeacherProfileByCurrentToken = origGetTeacherProfile;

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

    const afterRealHashes = captureFullRealDataSnapshot(repoRoot);
    const { presentCount, absentCount } = assertZeroRealDataDrift(
      beforeRealHashes,
      afterRealHashes
    );
    console.log(
      `\n[DATA-INTEGRITY] PASS: 0 drift across ${beforeRealHashes.size} tracked real files (${presentCount} present, ${absentCount} absent).`
    );
  }

  const ordered = [...groupResults].sort((a, b) => a.id.localeCompare(b.id));
  const passedGroups = ordered.filter((g) => g.ok).length;
  const failedGroups = ordered.length - passedGroups;
  const totalSubs = ordered.reduce((acc, g) => acc + g.subChecks.length, 0);
  const passedSubs = ordered.reduce((acc, g) => acc + g.subChecks.filter((s) => s.ok).length, 0);
  const failedSubs = totalSubs - passedSubs;

  console.log("\n=== ORDERED SUMMARY ([A01]..[A08]) ===");
  for (const g of ordered) {
    const subPass = g.subChecks.filter((s) => s.ok).length;
    console.log(
      `  ${g.ok ? "PASS" : "FAIL"}  [${g.id}] (${subPass}/${g.subChecks.length} sub-checks passed) ${g.title}`
    );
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
  console.error("\n❌ FATAL ERROR in test-v3977-eight-fixes.ts:", err);
  process.exit(1);
});
