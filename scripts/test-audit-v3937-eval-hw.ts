/**
 * Regression Test Suite — Audit v3.9.36 Remediation (v3.9.37):
 * - J11 (Session 14 Class Summary Optimistic Concurrency Control):
 *     * POST /api/spck/session14-eval (save_class_summary & reset_class_summary) validates optional
 *       expectedVersion (HTTP 400 on negative/float/string/null) and returns HTTP 409 with 0 SQLite
 *       overwrites on stale version (eval/reversed, eval/reset-old).
 *     * Real browser UI (useSpckWorkflow.ts + FinalProjectPage in headless Chromium): tracks
 *       session14SummaryVersionRef, sends expectedVersion on save/reset, preserves unsaved local
 *       editor text on HTTP 409 (both save and reset!), shows conflict warning banner, and aborts
 *       handleApproveAndUploadSession14Eval BEFORE approve and upload-lms (0 calls).
 * - J12 (Session 14 Student Approval isolatePerStudent Version Enforcement):
 *     * Removes silent draftVersion fallback in isolatePerStudent mode: missing/null/invalid
 *       expectedVersion returns conflict error & skips student (partial-missing, partial-null -> 409,
 *       approvedIds: [], stays WAITING_APPROVAL), while still approving other students with valid
 *       matching versions in mixed partial batches. Preserves strict-missing (400), old-version (409),
 *       partial-old (409), and current-version (200).
 *     * Real useSpckWorkflow.ts !visibleItem guard: never pushes unseen student without expectedVersion.
 * - J09 Homework (Live Active Student Check Pre-Mutation & Post-Readback):
 *     * homework/inactive-second: re-reads studentRepo.findOne live right before MarkStudentSubmission
 *       -> 0 marks for deactivated STU_02, STU_01 still verified, failedCount=1.
 *     * homework/changed-while-reading: re-reads studentRepo.findOne live after Read-after-Write
 *       before markVerified -> does NOT mark VERIFIED, stores FAILED with empty contentHash + clear
 *       [Reconciliation Required] warning, and blocks silent auto-retry on subsequent runs.
 * - J14 (Homework Bidirectional Roster Uniqueness):
 *     * Rejects forward duplicate (STU_01 -> UID_02 & UID_01) AND reverse duplicate (STU_01 & STU_02 -> UID_01)
 *       on both liveSnap and preFlightSnap (0 marks, 0 verified).
 *     * Preserves missing-roster (N3) and identical duplicate rows.
 * - J16 Homework (Explicit Missing Target Submission IDs):
 *     * homework/missing-target & homework/missing-in-list return explicit FAILED item results,
 *       failedCount >= 1, success: false, and non-empty top-level error on /api/homework-grader/save-lms
 *       (plus direct HomeworkGradeWorker.saveApprovedGrades and verifyOnly), while keeping whole-session
 *       empty batch returning success: true, failedCount: 0.
 *
 * 100% isolated in os.tmpdir(), 0 external requests, 0 touches to real data/ or .next/.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import * as esbuild from "esbuild";
import { chromium } from "playwright";

const REPO_ROOT = process.cwd();
const TEMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-audit-v3937-eval-hw-"));
const CFG_DIR = path.join(TEMP_DIR, "data", "config");
fs.mkdirSync(CFG_DIR, { recursive: true });

(process.env as Record<string, string>).NODE_ENV = "test";
process.env.MINDX_DB_PATH = path.join(TEMP_DIR, "data", "audit_v3937_eval_hw.db");
process.env.MINDX_CONFIG_DIR = CFG_DIR;
process.env.ALLOWED_LOCAL_DIRS = TEMP_DIR;
process.env.MINDX_ALLOWED_EXTRA_PATHS = TEMP_DIR;
process.env.MINDX_DISABLE_PORTAL_TUNNEL = "1";
process.env.GEMINI_API_KEY = "OFFLINE_TEST_ONLY";

const PNG_1PX = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64"
);
fs.writeFileSync(path.join(CFG_DIR, "default-spck-thumbnail.png"), PNG_1PX);

function makeLocalReq(url: string, body?: unknown, method = "POST"): Request {
  const init: RequestInit = {
    method,
    headers: {
      host: "127.0.0.1:3000",
      "content-type": "application/json",
    },
  };
  if (body !== undefined && method !== "GET") {
    init.body = JSON.stringify(body);
  }
  return new Request(url, init);
}

function createTsconfigAliasPlugin(): esbuild.Plugin {
  return {
    name: "tsconfig-path-alias",
    setup(build) {
      build.onResolve({ filter: /^@\// }, (args) => {
        const subPath = args.path.slice(2);
        const targetBase = path.join(REPO_ROOT, "src", subPath);
        for (const ext of ["", ".tsx", ".ts", ".jsx", ".js", "/index.ts", "/index.tsx"]) {
          const candidate = targetBase + ext;
          if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
            return { path: candidate };
          }
        }
        return { path: targetBase };
      });
    },
  };
}

async function buildFinalProjectBrowserBundle(outDir: string): Promise<string> {
  const entryFile = path.join(outDir, "entry-v3937.tsx");
  const outFile = path.join(outDir, "bundle-v3937.js");
  const pageImportPath = path.join(REPO_ROOT, "src/app/final-project/page.tsx");
  fs.writeFileSync(
    entryFile,
    `
      import React from "react";
      import { createRoot } from "react-dom/client";
      import FinalProjectPage from ${JSON.stringify(pageImportPath)};
      createRoot(document.getElementById("root")!).render(<FinalProjectPage />);
    `,
    "utf8"
  );
  await esbuild.build({
    entryPoints: [entryFile],
    bundle: true,
    outfile: outFile,
    format: "iife",
    platform: "browser",
    target: ["es2020"],
    jsx: "automatic",
    absWorkingDir: REPO_ROOT,
    nodePaths: [path.join(REPO_ROOT, "node_modules")],
    plugins: [createTsconfigAliasPlugin()],
    define: { "process.env.NODE_ENV": '"production"' },
  });
  return fs.readFileSync(outFile, "utf8");
}

function resolveChromiumExecutable(): string | undefined {
  try {
    const defPath = chromium.executablePath();
    if (defPath && fs.existsSync(defPath)) return defPath;
  } catch {}
  const roots = [
    process.env.PLAYWRIGHT_BROWSERS_PATH,
    "/opt/ms-playwright",
    path.join(os.homedir(), ".cache", "ms-playwright"),
  ].filter((p): p is string => Boolean(p && fs.existsSync(p)));
  for (const base of roots) {
    for (const entry of fs.readdirSync(base)) {
      if (entry.startsWith("chromium-")) {
        const candidate = path.join(base, entry, "chrome-linux64", "chrome");
        if (fs.existsSync(candidate)) return candidate;
      }
      if (entry.startsWith("chromium_headless_shell-")) {
        const candidate = path.join(
          base,
          entry,
          "chrome-headless-shell-linux64",
          "chrome-headless-shell"
        );
        if (fs.existsSync(candidate)) return candidate;
      }
    }
  }
  return undefined;
}

function stripImportsAndExportsForVm(src: string): string {
  return src
    .replace(/^\s*["']use client["'];?\s*$/gm, "")
    .replace(/^\s*import\s+[\s\S]*?from\s+["'][^"']+["'];?\s*$/gm, "")
    .replace(/^\s*import\s+["'][^"']+["'];?\s*$/gm, "")
    .replace(/^\s*export\s+type\s*\{[\s\S]*?\}\s*(?:from\s+["'][^"']+["'])?;?\s*$/gm, "")
    .replace(/^\s*export\s*\{[\s\S]*?\}\s*(?:from\s+["'][^"']+["'])?;?\s*$/gm, "")
    .replace(/\bexport\s+default\s+function\s+/g, "function ")
    .replace(/\bexport\s+async\s+function\s+/g, "async function ")
    .replace(/\bexport\s+function\s+/g, "function ")
    .replace(/\bexport\s+const\s+/g, "const ")
    .replace(/\bexport\s+type\s+/g, "type ")
    .replace(/\bexport\s+interface\s+/g, "interface ");
}

function createMiniReactHooksRuntime() {
  const states: any[] = [];
  const refs: Array<{ current: any }> = [];
  let stateIdx = 0;
  let refIdx = 0;
  return {
    resetCursor() {
      stateIdx = 0;
      refIdx = 0;
    },
    useState<T>(initial: T | (() => T)) {
      const idx = stateIdx++;
      if (!(idx in states)) {
        states[idx] = typeof initial === "function" ? (initial as any)() : initial;
      }
      const setState = (next: any) => {
        states[idx] = typeof next === "function" ? next(states[idx]) : next;
      };
      return [states[idx], setState] as const;
    },
    useRef<T>(initial: T) {
      const idx = refIdx++;
      if (!(idx in refs)) {
        refs[idx] = { current: initial };
      }
      return refs[idx];
    },
    useMemo<T>(fn: () => T) {
      return fn();
    },
    useCallback<T>(fn: T) {
      return fn;
    },
    useEffect() {
      // No-op in headless VM harness
    },
  };
}

async function main() {
  const sqlite = await import("../src/lib/db/sqlite");
  const {
    closeDb,
    computeHomeworkContentHash,
    computeLmsAttachmentsFingerprint,
    computeSubmissionVersionToken,
    getDb,
    homeworkSubmissionRepo,
    scoreMatrixRepo,
    session14ClassSummaryRepo,
    session14EvalRepo,
    studentRepo,
  } = sqlite;
  const s14Route = await import("../src/app/api/spck/session14-eval/route");
  const hwSaveLmsRoute = await import("../src/app/api/homework-grader/save-lms/route");
  const { HomeworkGradeWorker } = await import("../src/lib/playwright/grade-worker");
  const { taskQueue } = await import("../src/lib/queue/task-queue");

  const db = getDb();
  assert.equal(db.name, process.env.MINDX_DB_PATH);

  console.log("=== [v3.9.37] AUDIT REMEDIATION SUITE: J11, J12, J09(HW), J14, J16(HW) ===");

  // =========================================================================
  // SECTION 1: J11 — Server API & SQLite OCC on save_class_summary & reset_class_summary
  // =========================================================================
  console.log("\n[1/6] [J11-API] Kiểm tra expectedVersion & HTTP 409 trên save_class_summary / reset_class_summary...");
  {
    const c = "VT-C4K-J11A";
    studentRepo.upsert({ classId: c, studentId: "ST01", fullName: "Nguyễn An", isActive: 1 });

    const callS14 = async (payload: Record<string, unknown>) => {
      const res = await s14Route.POST(
        makeLocalReq("http://127.0.0.1:3000/api/spck/session14-eval", {
          classId: c,
          ...payload,
        })
      );
      return { status: res.status, json: (await res.json()) as any };
    };

    // 1a. Missing row + expectedVersion >= 1 -> HTTP 409 (0 rows created)
    const missingRowConflict = await callS14({
      action: "save_class_summary",
      bodyText: "Should not insert",
      summaryHtml: "<p>Should not insert</p>",
      expectedVersion: 1,
    });
    assert.equal(missingRowConflict.status, 409);
    assert.equal(missingRowConflict.json.conflict, true);
    assert.equal(session14ClassSummaryRepo.findOne(c), undefined);

    // 1b. Missing row + expectedVersion: 0 -> HTTP 200, draftVersion === 1
    const firstSave = await callS14({
      action: "save_class_summary",
      bodyText: "Bản đầu tiên v1",
      summaryHtml: "<p>Bản đầu tiên v1</p>",
      expectedVersion: 0,
      approve: true,
    });
    assert.equal(firstSave.status, 200);
    assert.equal(firstSave.json.success, true);
    assert.equal(firstSave.json.classSummary.draftVersion, 1);

    // 1c. Invalid expectedVersion values -> HTTP 400 on BOTH save and reset, 0 writes
    for (const badVer of [-1, 1.5, "1", null, false]) {
      const rSave = await callS14({
        action: "save_class_summary",
        bodyText: "Bad version save",
        expectedVersion: badVer,
      });
      assert.equal(rSave.status, 400, `save_class_summary badVer=${JSON.stringify(badVer)} must return 400`);
      const rReset = await callS14({
        action: "reset_class_summary",
        expectedVersion: badVer,
      });
      assert.equal(rReset.status, 400, `reset_class_summary badVer=${JSON.stringify(badVer)} must return 400`);
    }
    assert.equal(session14ClassSummaryRepo.findOne(c)?.draftVersion, 1);

    // 1d. Ordered update v1 -> v2 succeeds
    const secondSave = await callS14({
      action: "save_class_summary",
      bodyText: "Bản giáo viên sửa mới v2",
      summaryHtml: "<p>Bản giáo viên sửa mới v2</p>",
      expectedVersion: 1,
    });
    assert.equal(secondSave.status, 200);
    assert.equal(secondSave.json.classSummary.draftVersion, 2);

    // 1e. Reversed / stale save with expectedVersion: 1 -> HTTP 409, 0 overwrites
    const reversedSave = await callS14({
      action: "save_class_summary",
      bodyText: "Bản đã hủy đến trễ",
      summaryHtml: "<p>Bản đã hủy đến trễ</p>",
      expectedVersion: 1,
    });
    assert.equal(reversedSave.status, 409);
    assert.equal(reversedSave.json.success, false);
    assert.equal(reversedSave.json.conflict, true);
    assert.equal(reversedSave.json.currentVersion, 2);
    assert.equal(reversedSave.json.classSummary.bodyText, "Bản giáo viên sửa mới v2");
    const afterReversed = session14ClassSummaryRepo.findOne(c)!;
    assert.equal(afterReversed.bodyText, "Bản giáo viên sửa mới v2");
    assert.equal(afterReversed.draftVersion, 2);

    // 1f. Stale reset with expectedVersion: 1 -> HTTP 409, 0 overwrites
    const staleReset = await callS14({
      action: "reset_class_summary",
      expectedVersion: 1,
    });
    assert.equal(staleReset.status, 409);
    assert.equal(staleReset.json.success, false);
    assert.equal(staleReset.json.conflict, true);
    assert.equal(staleReset.json.currentVersion, 2);
    const afterStaleReset = session14ClassSummaryRepo.findOne(c)!;
    assert.equal(afterStaleReset.bodyText, "Bản giáo viên sửa mới v2");
    assert.equal(afterStaleReset.draftVersion, 2);

    // 1g. Matching reset with expectedVersion: 2 -> HTTP 200, draftVersion === 3
    const validReset = await callS14({
      action: "reset_class_summary",
      expectedVersion: 2,
    });
    assert.equal(validReset.status, 200);
    assert.equal(validReset.json.success, true);
    assert.equal(validReset.json.classSummary.draftVersion, 3);
    console.log("  -> PASS [J11-API].");
  }

  // =========================================================================
  // SECTION 2: J11 — Real Browser UI (useSpckWorkflow.ts + FinalProjectPage)
  // =========================================================================
  console.log("\n[2/6] [J11-UI] Kiểm tra Chromium thật: gửi expectedVersion, giữ text khi 409 và chặn approve/upload...");
  {
    const bundleText = await buildFinalProjectBrowserBundle(TEMP_DIR);
    const executablePath = resolveChromiumExecutable();
    const browser = await chromium.launch({
      headless: true,
      ...(executablePath ? { executablePath } : {}),
    });
    try {
      const classA = "VT-C4K-J11UI";
      const stu = { classId: classA, studentId: "ST01", fullName: "Nguyễn An", isActive: 1 };
      const evalRec = {
        ...stu,
        demoScores: { algorithm: 1, creativity: 1, communication: 1, problemSolving: 1, computerSkills: 1 },
        demoTotalScore: 5,
        competencyScores: {
          knowledgeInClass: 5,
          knowledgeSelfStudy: 5,
          skillCommunication: 5,
          skillComputerUse: 5,
          skillProblemSolving: 5,
          skillCreativity: 5,
          skillComputational: 5,
          attitudeHomework: 5,
          attitudeInClass: 5,
        },
        competencyTotalScore: 5,
        learnedFromMindx: "Con học tốt",
        suggestionsFromMindx: "Tiếp tục phát huy",
        futureDirection: "Khóa tiếp theo",
        status: "WAITING_APPROVAL",
        draftVersion: 1,
      };

      let serverSummaryVersion = 3;
      let serverSummaryText = "Bản máy chủ v3";
      const postedLog: Array<{ path: string; body: any; status: number }> = [];

      const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
      page.setDefaultTimeout(5000);
      page.on("dialog", (d) => d.accept());

      await page.route("**/*", async (route) => {
        const req = route.request();
        const u = new URL(req.url());
        if (u.origin !== "http://127.0.0.1") return route.abort();
        if (u.pathname === "/final-project") {
          return route.fulfill({
            contentType: "text/html",
            body: '<html><meta charset="utf-8"><script>window.process={env:{}}</script><div id="root"></div><script src="/bundle.js"></script></html>',
          });
        }
        if (u.pathname === "/bundle.js") {
          return route.fulfill({ contentType: "application/javascript", body: bundleText });
        }
        if (u.pathname === "/api/spck/list") {
          return route.fulfill({
            json: {
              success: true,
              selectedClassId: classA,
              classes: [{ classId: classA, className: classA, currentSessionNumber: 14 }],
              selectedSessionNumber: 14,
              records: [],
              students: [stu],
            },
          });
        }
        if (u.pathname === "/api/spck/session14-eval" && req.method() === "GET") {
          return route.fulfill({
            json: {
              success: true,
              classId: classA,
              records: [evalRec],
              classSummary: {
                classId: classA,
                bodyText: serverSummaryText,
                summaryHtml: `<p>${serverSummaryText}</p>`,
                draftVersion: serverSummaryVersion,
                status: "DRAFT",
              },
            },
          });
        }
        if (req.method() === "POST") {
          const body = req.postDataJSON();
          if (u.pathname === "/api/spck/session14-eval" && body?.action === "save_class_summary") {
            if (body.expectedVersion !== serverSummaryVersion) {
              postedLog.push({ path: u.pathname, body, status: 409 });
              return route.fulfill({
                status: 409,
                json: {
                  success: false,
                  conflict: true,
                  expectedVersion: body.expectedVersion,
                  currentVersion: serverSummaryVersion,
                  error: `Tổng kết lớp đã có phiên bản mới hơn (v${serverSummaryVersion}).`,
                  classId: classA,
                  classSummary: {
                    classId: classA,
                    bodyText: serverSummaryText,
                    summaryHtml: `<p>${serverSummaryText}</p>`,
                    draftVersion: serverSummaryVersion,
                    status: "DRAFT",
                  },
                },
              });
            }
            serverSummaryVersion += 1;
            serverSummaryText = body.bodyText;
            postedLog.push({ path: u.pathname, body, status: 200 });
            return route.fulfill({
              status: 200,
              json: {
                success: true,
                classId: classA,
                classSummary: {
                  classId: classA,
                  bodyText: serverSummaryText,
                  summaryHtml: `<p>${serverSummaryText}</p>`,
                  draftVersion: serverSummaryVersion,
                  status: body.approve ? "APPROVED" : "DRAFT",
                },
              },
            });
          }
          if (u.pathname === "/api/spck/session14-eval" && body?.action === "reset_class_summary") {
            if (body.expectedVersion !== serverSummaryVersion) {
              postedLog.push({ path: u.pathname, body, status: 409 });
              return route.fulfill({
                status: 409,
                json: {
                  success: false,
                  conflict: true,
                  expectedVersion: body.expectedVersion,
                  currentVersion: serverSummaryVersion,
                  error: `Tổng kết lớp đã có phiên bản mới hơn (v${serverSummaryVersion}), chặn đặt lại.`,
                  classId: classA,
                  classSummary: {
                    classId: classA,
                    bodyText: serverSummaryText,
                    summaryHtml: `<p>${serverSummaryText}</p>`,
                    draftVersion: serverSummaryVersion,
                    status: "DRAFT",
                  },
                },
              });
            }
            serverSummaryVersion += 1;
            serverSummaryText = "Reset v" + serverSummaryVersion;
            postedLog.push({ path: u.pathname, body, status: 200 });
            return route.fulfill({
              status: 200,
              json: {
                success: true,
                classId: classA,
                classSummary: {
                  classId: classA,
                  bodyText: serverSummaryText,
                  summaryHtml: `<p>${serverSummaryText}</p>`,
                  draftVersion: serverSummaryVersion,
                  status: "DRAFT",
                },
              },
            });
          }
          postedLog.push({ path: u.pathname, body, status: 200 });
          return route.fulfill({ status: 200, json: { success: true, record: evalRec, records: [evalRec] } });
        }
        return route.fulfill({ status: 200, json: { success: true } });
      });

      await page.goto(`http://127.0.0.1/final-project?classId=${classA}&sessionNumber=14`);
      const area = page.getByTestId("s14-class-summary-textarea");
      await area.waitFor();
      assert.equal(await area.inputValue(), "Bản máy chủ v3");

      // Step A: Normal save sends expectedVersion: 3 -> server becomes v4
      await area.fill("Bản Tab A hợp lệ v4");
      await area.blur();
      await page.waitForTimeout(200);
      const firstSavePost = postedLog.find((p) => p.body?.action === "save_class_summary");
      assert.ok(firstSavePost, "Must send save_class_summary on blur");
      assert.equal(firstSavePost.body.expectedVersion, 3, "First save must send expectedVersion=3");
      assert.equal(firstSavePost.status, 200);

      // Step B: Simulate Tab B advancing server to v5 behind Tab A's back
      serverSummaryVersion = 5;
      serverSummaryText = "Bản Tab B đã lưu v5";

      // Tab A edits locally & blurs -> sends expectedVersion: 4 -> receives HTTP 409!
      const unsavedTabAText = "Nội dung Tab A đang soạn chưa đồng bộ";
      await area.fill(unsavedTabAText);
      await area.blur();
      await page.waitForTimeout(200);
      const conflictSavePost = postedLog.filter((p) => p.body?.action === "save_class_summary")[1];
      assert.ok(conflictSavePost);
      assert.equal(conflictSavePost.body.expectedVersion, 4, "Second save must send expectedVersion=4");
      assert.equal(conflictSavePost.status, 409);
      // MUST NOT overwrite teacher's unsaved local text on 409!
      assert.equal(
        await area.inputValue(),
        unsavedTabAText,
        "409 conflict on save_class_summary MUST preserve unsaved local editor text"
      );

      // Step C: Clicking reset_class_summary while stale (v4 vs server v5) -> sends expectedVersion: 4 -> 409 -> MUST NOT overwrite editor!
      await page.getByRole("button", { name: /Tạo lại mẫu/ }).click();
      await page.waitForTimeout(200);
      const conflictResetPost = postedLog.find((p) => p.body?.action === "reset_class_summary");
      assert.ok(conflictResetPost, "Reset button must send reset_class_summary");
      assert.equal(conflictResetPost.body.expectedVersion, 4, "Reset must send expectedVersion=4");
      assert.equal(conflictResetPost.status, 409);
      assert.equal(
        await area.inputValue(),
        unsavedTabAText,
        "409 conflict on reset_class_summary MUST preserve unsaved local editor text (no fallback overwrite!)"
      );

      // Step D: Clicking "Duyệt & Đẩy Đánh Giá Buổi 14 Lên LMS" while conflicted -> aborts BEFORE approve and upload-lms!
      await page.getByTestId("spck-advanced-tools-toggle").click();
      await page.getByTestId("s14-manual-parts-toggle").click();
      await page.getByRole("button", { name: /Duyệt & Đẩy Đánh Giá Buổi 14 Lên LMS/ }).click();
      await page.waitForTimeout(300);

      const approvePosts = postedLog.filter((p) => p.body?.action === "approve");
      const uploadPosts = postedLog.filter((p) => p.path.endsWith("/upload-lms"));
      assert.equal(approvePosts.length, 0, "409 conflict MUST abort BEFORE approve");
      assert.equal(uploadPosts.length, 0, "409 conflict MUST abort BEFORE upload-lms");
      assert.equal(
        await area.inputValue(),
        unsavedTabAText,
        "Unsaved local text MUST remain intact after aborted approve/upload"
      );
      const bodyText = await page.locator("body").innerText();
      assert.ok(
        bodyText.includes("phiên bản mới hơn"),
        "Conflict warning banner must be visible to the teacher"
      );
      await page.close();
      console.log("  -> PASS [J11-UI].");
    } finally {
      await browser.close();
    }
  }

  // =========================================================================
  // SECTION 3: J12 — Session 14 Student Approval isolatePerStudent & !visibleItem
  // =========================================================================
  console.log("\n[3/6] [J12] Kiểm tra isolatePerStudent (partial-missing/null/old/mixed) & useSpckWorkflow !visibleItem...");
  {
    const c = "VT-C4K-J12";
    studentRepo.upsert({ classId: c, studentId: "STU_1", fullName: "Nguyễn A", isActive: 1 });
    studentRepo.upsert({ classId: c, studentId: "STU_2", fullName: "Trần B", isActive: 1 });

    const seedEvalDraft = (sid: string, suffix: string) => {
      const r0 = session14EvalRepo.saveDraft({
        classId: c,
        studentId: sid,
        demoScores: {
          algorithm: 1.5,
          creativity: 0.75,
          communication: 0.5,
          problemSolving: 0.5,
          computerSkills: 1,
        },
        learnedFromMindx: `Đã học ${suffix}`,
        suggestionsFromMindx: `Gợi ý ${suffix}`,
        futureDirection: `Định hướng cũ ${suffix}`,
      });
      const r1 = session14EvalRepo.saveDraft({
        classId: c,
        studentId: sid,
        learnedFromMindx: `Điểm Demo: ${r0.record.demoTotalScore} điểm\nĐiểm Năng lực: ${r0.record.competencyTotalScore} điểm\nĐã học ${suffix}`,
      });
      const oldVer = r1.record.draftVersion;
      const r2 = session14EvalRepo.saveDraft({
        classId: c,
        studentId: sid,
        futureDirection: `Định hướng mới chưa xem ${suffix}`,
      });
      return { oldVer, newVer: r2.record.draftVersion };
    };

    const approveCall = async (payload: Record<string, unknown>) => {
      const res = await s14Route.POST(
        makeLocalReq("http://127.0.0.1:3000/api/spck/session14-eval", {
          action: "approve",
          classId: c,
          ...payload,
        })
      );
      return { status: res.status, json: (await res.json()) as any };
    };

    // 3a. partial-missing
    const v1 = seedEvalDraft("STU_1", "pm");
    const rPartialMissing = await approveCall({
      studentIds: ["STU_1"],
      isolatePerStudent: true,
      expectedVersions: {},
    });
    assert.equal(rPartialMissing.status, 409);
    assert.equal(rPartialMissing.json.success, false);
    assert.equal(rPartialMissing.json.conflict, true);
    assert.deepEqual(rPartialMissing.json.approvedIds, []);
    assert.equal(session14EvalRepo.findOne(c, "STU_1")?.status, "WAITING_APPROVAL");

    // 3b. partial-null
    const rPartialNull = await approveCall({
      studentIds: ["STU_1"],
      isolatePerStudent: true,
      expectedVersions: { STU_1: null },
    });
    assert.equal(rPartialNull.status, 409);
    assert.equal(rPartialNull.json.success, false);
    assert.equal(rPartialNull.json.conflict, true);
    assert.deepEqual(rPartialNull.json.approvedIds, []);
    assert.equal(session14EvalRepo.findOne(c, "STU_1")?.status, "WAITING_APPROVAL");

    // 3c. partial-invalid (0, -1, 1.5, string)
    for (const bad of [0, -1, 1.5, "2"]) {
      const rBad = await approveCall({
        studentIds: ["STU_1"],
        isolatePerStudent: true,
        expectedVersions: { STU_1: bad },
      });
      assert.equal(rBad.status, 409, `partial bad version=${JSON.stringify(bad)} must return 409`);
      assert.deepEqual(rBad.json.approvedIds, []);
      assert.equal(session14EvalRepo.findOne(c, "STU_1")?.status, "WAITING_APPROVAL");
    }

    // 3d. partial-old
    const rPartialOld = await approveCall({
      studentIds: ["STU_1"],
      isolatePerStudent: true,
      expectedVersions: { STU_1: v1.oldVer },
    });
    assert.equal(rPartialOld.status, 409);
    assert.deepEqual(rPartialOld.json.approvedIds, []);
    assert.equal(session14EvalRepo.findOne(c, "STU_1")?.status, "WAITING_APPROVAL");

    // 3e. strict-missing -> 400
    const rStrictMissing = await approveCall({
      studentIds: ["STU_1"],
      isolatePerStudent: false,
      expectedVersions: {},
    });
    assert.equal(rStrictMissing.status, 400);
    assert.deepEqual(rStrictMissing.json.approvedIds, []);
    assert.equal(session14EvalRepo.findOne(c, "STU_1")?.status, "WAITING_APPROVAL");

    // 3f. old-version -> 409
    const rOldVersion = await approveCall({
      studentIds: ["STU_1"],
      isolatePerStudent: false,
      expectedVersions: { STU_1: v1.oldVer },
    });
    assert.equal(rOldVersion.status, 409);
    assert.deepEqual(rOldVersion.json.approvedIds, []);
    assert.equal(session14EvalRepo.findOne(c, "STU_1")?.status, "WAITING_APPROVAL");

    // 3g. Mixed partial batch: STU_1 missing expectedVersion, STU_2 has valid matching version
    const v2 = seedEvalDraft("STU_2", "mixed");
    const rMixed = await approveCall({
      studentIds: ["STU_1", "STU_2"],
      isolatePerStudent: true,
      expectedVersions: { STU_2: v2.newVer },
    });
    assert.equal(rMixed.status, 200);
    assert.equal(rMixed.json.success, true);
    assert.equal(rMixed.json.partialFailure, true);
    assert.equal(rMixed.json.conflict, true);
    assert.deepEqual(rMixed.json.approvedIds, ["STU_2"]);
    assert.equal(rMixed.json.errors.length, 1);
    assert.equal(rMixed.json.errors[0].studentId, "STU_1");
    assert.equal(rMixed.json.errors[0].conflict, true);
    assert.equal(session14EvalRepo.findOne(c, "STU_1")?.status, "WAITING_APPROVAL");
    assert.equal(session14EvalRepo.findOne(c, "STU_2")?.status, "APPROVED");

    // 3h. current-version -> 200 APPROVED
    const rCurrent = await approveCall({
      studentIds: ["STU_1"],
      isolatePerStudent: false,
      expectedVersions: { STU_1: v1.newVer },
    });
    assert.equal(rCurrent.status, 200);
    assert.equal(rCurrent.json.success, true);
    assert.deepEqual(rCurrent.json.approvedIds, ["STU_1"]);
    assert.equal(session14EvalRepo.findOne(c, "STU_1")?.status, "APPROVED");

    // 3i. Real useSpckWorkflow.ts VM check for !visibleItem branch
    const wfSrc = fs.readFileSync(
      path.join(REPO_ROOT, "src", "components", "final-project", "useSpckWorkflow.ts"),
      "utf8"
    );
    const wfJs = esbuild.transformSync(stripImportsAndExportsForVm(wfSrc), {
      loader: "ts",
      target: "es2022",
    }).code;
    const hooks = createMiniReactHooksRuntime();
    const vmPosts: Array<{ url: string; body: any }> = [];
    const vmFetch = async (input: string, init?: any) => {
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      vmPosts.push({ url: String(input), body });
      if (String(input).includes("/api/spck/session14-eval/upload-lms")) {
        return Response.json({
          success: true,
          uploadResult: {
            verifiedCount: (body?.studentIds || []).length,
            failedCount: 0,
            results: (body?.studentIds || []).map((sid: string) => ({
              studentId: sid,
              status: "VERIFIED",
            })),
          },
        });
      }
      if (body?.action === "approve") {
        return Response.json({
          success: true,
          approvedIds: body.studentIds,
          records: [],
        });
      }
      return Response.json({
        success: true,
        record: { studentId: body?.studentId, draftVersion: 7 },
      });
    };

    const spckUiHelpers = await import("../src/lib/spck/spck-ui-helpers");
    const spckTypes = await import("../src/components/final-project/types");

    delete (globalThis as any).__s14EvalRuntime;
    delete (globalThis as any).__s14LatestRenderedClassId;
    const vmContext = vm.createContext({
      console,
      fetch: vmFetch,
      Response,
      Request,
      URL,
      URLSearchParams,
      setTimeout,
      clearTimeout,
      window: { confirm: () => true, localStorage: { getItem: () => null, setItem: () => {} } },
      React: {},
      useState: hooks.useState,
      useRef: hooks.useRef,
      useMemo: hooks.useMemo,
      useCallback: hooks.useCallback,
      useEffect: hooks.useEffect,
      ...spckTypes,
      ...spckUiHelpers,
    });
    vm.runInContext(wfJs + "\nglobalThis.__useSpckWorkflow = useSpckWorkflow;", vmContext);

    const visibleEval = {
      classId: c,
      studentId: "STU_VISIBLE",
      fullName: "Học Viên Có Dòng",
      learnedFromMindx: "A",
      suggestionsFromMindx: "B",
      futureDirection: "C",
      draftVersion: 7,
      status: "WAITING_APPROVAL",
    };
    const renderWorkflow = () => {
      hooks.resetCursor();
      return vmContext.__useSpckWorkflow({
        classes: [{ classId: c, className: c, currentSessionNumber: 14 }],
        selectedClassId: c,
        selectedSessionNumber: 14,
        students: [
          { classId: c, studentId: "STU_VISIBLE", fullName: "Học Viên Có Dòng", isActive: 1 },
          { classId: c, studentId: "STU_MISSING_ROW", fullName: "Học Viên Mất Dòng", isActive: 1 },
        ],
        rows: [],
        session14Evals: [visibleEval],
        setSession14Evals: () => {},
        setBannerMessage: () => {},
        setLoadingInit: () => {},
        setSelectedClassId: () => {},
        setSelectedStudentIds: () => {},
        setExpandedRowKeys: () => {},
        setShowOptionalTools: () => {},
        setLastSubmissionSummary: () => {},
        setStudentPortalSubmissions: () => {},
        setTogglingStudentPortal: () => {},
        setShowPortalQr: () => {},
        setDemoScoreSourceInput: () => {},
        setImportingDemoScores: () => {},
        setGeneratingS14EvalAi: () => {},
        setUploadingS14EvalLms: () => {},
        getActiveUiClassId: () => c,
        loadedClassId: c,
        loadedSessionNumber: 14,
        classLoadError: null,
        effectiveSelectedStudentIds: ["STU_VISIBLE", "STU_MISSING_ROW"],
        duplicateStudentIds: new Set(),
        loadingInit: false,
      });
    };

    const wf = renderWorkflow();
    // Single unseen student -> MUST abort with 0 approve requests
    vmPosts.length = 0;
    const singleMissingRes = await wf.handleApproveAndUploadSession14Eval(["STU_MISSING_ROW"]);
    assert.equal(singleMissingRes.verifiedCount, 0);
    assert.equal(singleMissingRes.failedCount, 1);
    assert.equal(
      vmPosts.filter((p) => p.body?.action === "approve").length,
      0,
      "Single unseen student (!visibleItem) MUST send 0 approve calls"
    );

    // Mixed partial batch [STU_VISIBLE, STU_MISSING_ROW] -> approves ONLY STU_VISIBLE with expectedVersion, marks STU_MISSING_ROW failed!
    vmPosts.length = 0;
    const partialMissingUiRes = await wf.handleApproveAndUploadSession14Eval(
      ["STU_VISIBLE", "STU_MISSING_ROW"],
      { allowPartialApproval: true }
    );
    const approveCalls = vmPosts.filter((p) => p.body?.action === "approve");
    assert.equal(approveCalls.length, 1);
    assert.deepEqual(Array.from(approveCalls[0].body.studentIds), ["STU_VISIBLE"]);
    assert.equal(approveCalls[0].body.expectedVersions.STU_VISIBLE, 7);
    assert.equal(approveCalls[0].body.expectedVersions.STU_MISSING_ROW, undefined);
    assert.equal(partialMissingUiRes.verifiedCount, 1);
    assert.equal(partialMissingUiRes.failedCount, 1);
    assert.deepEqual(Array.from(partialMissingUiRes.retryStudentIds), ["STU_MISSING_ROW"]);
    console.log("  -> PASS [J12].");
  }

  // =========================================================================
  // SECTIONS 4, 5, 6: J09 (HW), J14 (Duplicate Roster), J16 (Missing Targets)
  // =========================================================================
  const CLASS_ID = "VT-C4K-HW3937";
  const LMS_CLASS_ID = "699111111111111111113937";
  const SESS_ID = `${CLASS_ID}_SESS_01`;
  const LESSON_HW1 = "LESSON_HW1_3937";
  const MOCK_TOKEN = "MOCK_TOKEN_V3937";

  let mockStudents: Array<{ id: string; studentUid: string; fullName: string }> = [];
  let mockSubmissions: Array<Record<string, any>> = [];
  let capturedOps: Array<{ op: string; variables: any }> = [];
  let onFindHook: ((findCount: number) => void) | null = null;

  const mockServer = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (ch) => chunks.push(ch));
    req.on("end", () => {
      const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      const op = String(parsed.operationName || "");
      capturedOps.push({ op, variables: parsed.variables });

      if (op.startsWith("FindStudentSubmission")) {
        const findCount = capturedOps.filter((c) => c.op.startsWith("FindStudentSubmission")).length;
        if (onFindHook) onFindHook(findCount);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            data: {
              findStudentSubmissionByClass: {
                lessons: [{ id: LESSON_HW1, name: "Buổi 1", type: "HOMEWORK" }],
                students: mockStudents,
                submissions: mockSubmissions,
              },
            },
          })
        );
        return;
      }

      if (op === "MarkStudentSubmission") {
        const payload = parsed.variables?.payload || {};
        const target = mockSubmissions.find((s) => s.id === payload.id);
        assert.ok(target, `Mock submission ${payload.id} must exist`);
        target.status = "MARKED";
        target.score = Number(payload.score);
        target.note = payload.note;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            data: {
              studentHomework: {
                markStudentSubmission: { ...target },
              },
            },
          })
        );
        return;
      }

      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ errors: [{ message: `Unexpected op ${op}` }] }));
    });
  });

  await new Promise<void>((resolve) => mockServer.listen(0, "127.0.0.1", resolve));
  const addr = mockServer.address() as { port: number };
  const mockGraphqlUrl = `http://127.0.0.1:${addr.port}/graphql`;

  const origEnqueue = taskQueue.enqueue.bind(taskQueue);
  const origSaveApproved = HomeworkGradeWorker.saveApprovedGrades.bind(HomeworkGradeWorker);
  (taskQueue as any).enqueue = async (job: any) => job.execute();
  HomeworkGradeWorker.saveApprovedGrades = (opt: any) =>
    origSaveApproved({
      ...opt,
      preferApiWrite: true,
      graphqlEndpoint: mockGraphqlUrl,
      authTokenOverride: MOCK_TOKEN,
      markedByOverride: "699111111111111111110099",
    });

  const resetHwFixture = () => {
    capturedOps = [];
    onFindHook = null;
    studentRepo.upsert({ classId: CLASS_ID, studentId: "STU_01", fullName: "Nguyễn Minh Anh", isActive: 1 });
    studentRepo.upsert({ classId: CLASS_ID, studentId: "STU_02", fullName: "Trần Gia Huy", isActive: 1 });
    db.prepare(`DELETE FROM homework_submissions WHERE classId = ?`).run(CLASS_ID);

    mockStudents = [
      { id: "STU_01", studentUid: "UID_01", fullName: "Nguyễn Minh Anh" },
      { id: "STU_02", studentUid: "UID_02", fullName: "Trần Gia Huy" },
    ];
    mockSubmissions = [
      {
        id: "SUB_HW1_S1",
        classId: LMS_CLASS_ID,
        lessonId: LESSON_HW1,
        studentUid: "UID_01",
        status: "SUBMITTED",
        score: null,
        note: null,
        submittedCount: 1,
        submittedAt: "2026-12-10T09:00:00Z",
        content: { attachments: [{ id: "ATT1", url: "https://example.org/s1.py", name: "s1.py" }] },
      },
      {
        id: "SUB_HW1_S2",
        classId: LMS_CLASS_ID,
        lessonId: LESSON_HW1,
        studentUid: "UID_02",
        status: "SUBMITTED",
        score: null,
        note: null,
        submittedCount: 1,
        submittedAt: "2026-12-10T09:05:00Z",
        content: { attachments: [{ id: "ATT2", url: "https://example.org/s2.py", name: "s2.py" }] },
      },
    ];

    scoreMatrixRepo.save(CLASS_ID, {
      success: true,
      classId: CLASS_ID,
      classCode: CLASS_ID,
      lmsClassId: LMS_CLASS_ID,
      scrapedAt: "2026-12-10T09:00:00.000Z",
      columns: [
        {
          columnId: LESSON_HW1,
          lessonId: LESSON_HW1,
          title: "Homework 1 - Cơ bản",
          sessionNumber: 1,
          colIndex: 0,
          lessonType: "REVIEW_AND_PRACTICE",
        },
      ],
      rows: [
        {
          studentId: "STU_01",
          studentUid: "UID_01",
          fullName: "Nguyễn Minh Anh",
          isActive: true,
          cells: {
            [LESSON_HW1]: {
              columnId: LESSON_HW1,
              submissionId: "SUB_HW1_S1",
              status: "SUBMITTED_UNGRADED",
              score: null,
              maxScore: 100,
            },
          },
        },
        {
          studentId: "STU_02",
          studentUid: "UID_02",
          fullName: "Trần Gia Huy",
          isActive: true,
          cells: {
            [LESSON_HW1]: {
              columnId: LESSON_HW1,
              submissionId: "SUB_HW1_S2",
              status: "SUBMITTED_UNGRADED",
              score: null,
              maxScore: 100,
            },
          },
        },
      ],
    });

    const seedSub = (subId: string, stuId: string, score: number, note: string) => {
      const mock = mockSubmissions.find((s) => s.id === subId)!;
      const fp = computeLmsAttachmentsFingerprint(mock.content.attachments);
      const criteriaGradesJson = JSON.stringify([
        { criterionId: "C1", earnedPoints: score, maxPoints: 100, comment: "OK" },
      ]);
      const base: any = {
        submissionId: subId,
        classId: CLASS_ID,
        sessionId: SESS_ID,
        studentId: stuId,
        fileName: "main.py",
        fileHash: `fh_${subId}`,
        parseStatus: "PARSED",
        criteriaGradesJson,
        calculatedScore: score,
        teacherOverrideScore: score,
        feedbackHtml: note,
        decision: "GRADE",
        status: "APPROVED",
        verifiedAt: null,
        errorMessage: null,
        lmsSubmittedCount: mock.submittedCount,
        lmsSubmittedAt: mock.submittedAt,
        lmsAttachmentsFingerprint: fp,
        lmsSubmissionStatus: mock.status,
      };
      const contentHash = computeHomeworkContentHash(base);
      homeworkSubmissionRepo.upsert({ ...base, contentHash });
    };

    seedSub("SUB_HW1_S1", "STU_01", 90, "<p>Bài làm tốt!</p>");
    seedSub("SUB_HW1_S2", "STU_02", 85, "<p>Con làm khá tốt!</p>");
  };

  const buildTargetsForIds = (ids: string[]) =>
    ids.map((id) => {
      const rec = homeworkSubmissionRepo.findBySubmissionId(id);
      return {
        submissionId: id,
        expectedContentHash: String(rec?.contentHash || "").trim() || `expected_hash_${id}`,
        expectedDraftVersion: Number((rec as any)?._draftVersion ?? rec?.draftVersion ?? 1),
        expectedSubmissionVersionToken: rec
          ? computeSubmissionVersionToken(rec)
          : `expected_tok_${id}`,
      };
    });

  const postHwSaveLms = async (extra: Record<string, unknown> = {}) => {
    const payload: Record<string, unknown> = {
      classId: CLASS_ID,
      classCode: CLASS_ID,
      sessionId: SESS_ID,
      lessonId: LESSON_HW1,
      lessonKind: "HOMEWORK",
      refreshScores: false,
      ...extra,
    };
    const isVerifyOnlyReq = Boolean(payload.verifyOnly);
    if (!isVerifyOnlyReq && !Object.prototype.hasOwnProperty.call(extra, "expectedTargets")) {
      const explicitIds: string[] = Array.isArray(payload.submissionIds)
        ? (payload.submissionIds as string[])
        : typeof payload.submissionId === "string"
        ? [payload.submissionId]
        : [];
      if (explicitIds.length > 0) {
        payload.expectedTargets = buildTargetsForIds(explicitIds);
      }
    }
    const res = await hwSaveLmsRoute.POST(
      makeLocalReq("http://127.0.0.1:3000/api/homework-grader/save-lms", payload)
    );
    return { status: res.status, json: (await res.json()) as any };
  };

  const markIds = () =>
    capturedOps.filter((c) => c.op === "MarkStudentSubmission").map((c) => c.variables.payload.id);

  try {
    // -----------------------------------------------------------------------
    // SECTION 4: J09 Homework (inactive-second & changed-while-reading)
    // -----------------------------------------------------------------------
    console.log("\n[4/6] [J09-HW] Kiểm tra inactive-second & changed-while-reading...");
    {
      // 4a. inactive-second: STU_02 becomes inactive during 3rd FindStudentSubmission (pre-flight for STU_02)
      resetHwFixture();
      onFindHook = (count) => {
        if (count === 3) {
          studentRepo.upsert({ classId: CLASS_ID, studentId: "STU_02", fullName: "Trần Gia Huy", isActive: 0 });
        }
      };
      const rInactiveSecond = await postHwSaveLms({
        submissionIds: ["SUB_HW1_S1", "SUB_HW1_S2"],
      });
      assert.equal(rInactiveSecond.status, 200);
      assert.equal(rInactiveSecond.json.success, false);
      assert.ok(rInactiveSecond.json.error, "Must surface error message when STU_02 fails");
      assert.equal(rInactiveSecond.json.data.verifiedCount, 1);
      assert.equal(rInactiveSecond.json.data.failedCount, 1);
      assert.deepEqual(markIds(), ["SUB_HW1_S1"], "MUST NOT send MarkStudentSubmission for deactivated STU_02");
      assert.equal(mockSubmissions[1].score, null, "Mock LMS score for STU_02 must remain untouched");
      assert.equal(homeworkSubmissionRepo.findBySubmissionId("SUB_HW1_S1")?.status, "VERIFIED");
      assert.equal(homeworkSubmissionRepo.findBySubmissionId("SUB_HW1_S2")?.status, "FAILED");

      // 4b. changed-while-reading: STU_01 becomes inactive during 2nd FindStudentSubmission (Read-after-Write)
      resetHwFixture();
      const preChangedHash = homeworkSubmissionRepo.findBySubmissionId("SUB_HW1_S1")!.contentHash;
      assert.ok(preChangedHash, "Seeded SUB_HW1_S1 must have non-empty approved contentHash");
      onFindHook = (count) => {
        if (count === 2) {
          studentRepo.upsert({ classId: CLASS_ID, studentId: "STU_01", fullName: "Nguyễn Minh Anh", isActive: 0 });
        }
      };
      const rChangedReading = await postHwSaveLms({ submissionId: "SUB_HW1_S1" });
      assert.equal(rChangedReading.status, 200);
      assert.equal(rChangedReading.json.success, false);
      assert.equal(rChangedReading.json.data.verifiedCount, 0, "MUST NOT mark VERIFIED if student became inactive during readback");
      assert.equal(rChangedReading.json.data.failedCount, 1);
      assert.equal(rChangedReading.json.data.pendingVerificationCount, 1, "Must park post-write inactive row in pendingVerificationCount");
      assert.ok(
        String(rChangedReading.json.error || "").includes("[Reconciliation Required]"),
        `Expected [Reconciliation Required] warning, got: ${rChangedReading.json.error}`
      );
      const dbAfterChanged = homeworkSubmissionRepo.findBySubmissionId("SUB_HW1_S1")!;
      assert.equal(
        dbAfterChanged.status,
        "PENDING_VERIFICATION",
        "Post-write inactive row must lock in PENDING_VERIFICATION (read-only reconciliation, never FAILED)"
      );
      assert.equal(
        dbAfterChanged.contentHash,
        preChangedHash,
        "contentHash must be preserved (non-empty) so read-only reconciliation can verify without re-sending mutation"
      );
      assert.ok(
        String(dbAfterChanged.errorMessage || "").includes("[Reconciliation Required]"),
        "DB errorMessage must record [Reconciliation Required]"
      );

      // Subsequent retry MUST send 0 MarkStudentSubmission mutations and stay locked in PENDING_VERIFICATION
      capturedOps = [];
      onFindHook = null;
      const rRetryAfterInactive = await postHwSaveLms({ submissionId: "SUB_HW1_S1" });
      assert.equal(markIds().length, 0, "Follow-up call after post-write inactive failure MUST send 0 mutations");
      assert.equal(rRetryAfterInactive.json.data.verifiedCount, 0);
      assert.equal(
        homeworkSubmissionRepo.findBySubmissionId("SUB_HW1_S1")?.status,
        "PENDING_VERIFICATION",
        "Retry while still inactive must stay locked in PENDING_VERIFICATION"
      );
      console.log("  -> PASS [J09-HW].");
    }

    // -----------------------------------------------------------------------
    // SECTION 5: J14 Homework (Bidirectional Duplicate Roster)
    // -----------------------------------------------------------------------
    console.log("\n[5/6] [J14] Kiểm tra duplicate-roster 2 chiều (forward + reverse + preFlight) & N3 missing-roster...");
    {
      // 5a. Forward duplicate: STU_01 -> UID_02 AND STU_01 -> UID_01
      resetHwFixture();
      mockStudents.unshift({ id: "STU_01", studentUid: "UID_02", fullName: "Nguyễn Minh Anh" });
      const rFwdDup = await postHwSaveLms({ submissionId: "SUB_HW1_S1" });
      assert.equal(rFwdDup.json.success, false);
      assert.equal(rFwdDup.json.data.verifiedCount, 0);
      assert.equal(rFwdDup.json.data.failedCount, 1);
      assert.deepEqual(markIds(), [], "Forward duplicate roster MUST send 0 mutations");
      assert.ok(String(rFwdDup.json.error || "").includes("[Identity Guard]"));

      // 5b. Reverse duplicate: STU_01 -> UID_01 AND STU_02 -> UID_01
      resetHwFixture();
      mockStudents.push({ id: "STU_02", studentUid: "UID_01", fullName: "Trần Gia Huy" });
      const rRevDup = await postHwSaveLms({ submissionId: "SUB_HW1_S1" });
      assert.equal(rRevDup.json.success, false);
      assert.equal(rRevDup.json.data.verifiedCount, 0);
      assert.equal(rRevDup.json.data.failedCount, 1);
      assert.deepEqual(markIds(), [], "Reverse duplicate roster MUST send 0 mutations");
      assert.ok(String(rRevDup.json.error || "").includes("[Identity Guard]"));

      // 5c. Exact identical duplicate entry (STU_01 -> UID_01 twice with SAME UID) -> allowed!
      resetHwFixture();
      mockStudents.unshift({ id: "STU_01", studentUid: "UID_01", fullName: "Nguyễn Minh Anh" });
      const rSameDup = await postHwSaveLms({ submissionId: "SUB_HW1_S1" });
      assert.equal(rSameDup.json.success, true);
      assert.equal(rSameDup.json.data.verifiedCount, 1);
      assert.deepEqual(markIds(), ["SUB_HW1_S1"]);

      // 5d. N3 control: missing-roster (STU_01 absent from live roster, cached UID_01 unique) -> still works
      resetHwFixture();
      mockStudents.shift();
      const rMissingRoster = await postHwSaveLms({ submissionId: "SUB_HW1_S1" });
      assert.equal(rMissingRoster.json.success, true);
      assert.equal(rMissingRoster.json.data.verifiedCount, 1);
      assert.deepEqual(markIds(), ["SUB_HW1_S1"]);
      console.log("  -> PASS [J14].");
    }

    // -----------------------------------------------------------------------
    // SECTION 6: J16 Homework (Missing Requested Submission IDs)
    // -----------------------------------------------------------------------
    console.log("\n[6/6] [J16-HW] Kiểm tra missing-target, missing-in-list, verifyOnly missing & whole-session empty...");
    {
      // 6a. missing-target via API (v3.9.62 Finding B: 3-lock expectedTargets rejects missing target fail-closed with 409 + 0 LMS calls)
      resetHwFixture();
      const rMissingTarget = await postHwSaveLms({ submissionId: "missing" });
      assert.equal(rMissingTarget.status, 409);
      assert.equal(rMissingTarget.json.success, false);
      assert.ok(
        String(rMissingTarget.json.error || "").includes("missing"),
        `Expected top-level error mentioning 'missing', got: ${rMissingTarget.json.error}`
      );
      assert.equal(rMissingTarget.json.data.verifiedCount, 0);
      assert.equal(rMissingTarget.json.data.failedCount, 1);
      assert.equal(rMissingTarget.json.data.results.length, 1);
      assert.equal(rMissingTarget.json.data.results[0].submissionId, "missing");
      assert.equal(rMissingTarget.json.data.results[0].success, false);
      assert.equal(capturedOps.length, 0, "Missing target MUST send 0 LMS GraphQL calls");

      // 6b. missing-in-list via API (pre-batch expectedTargets stops fail-closed with 409 & 0 mutations) + direct worker check (1 verified, 1 missing)
      resetHwFixture();
      const rMissingInListApi = await postHwSaveLms({ submissionIds: ["SUB_HW1_S1", "missing"] });
      assert.equal(rMissingInListApi.status, 409);
      assert.equal(rMissingInListApi.json.success, false);
      assert.ok(String(rMissingInListApi.json.error || "").includes("missing"));
      assert.equal(rMissingInListApi.json.data.verifiedCount, 0);
      assert.deepEqual(markIds(), [], "Pre-batch missing target in expectedTargets MUST send 0 mutations");

      resetHwFixture();
      const rMissingInListWorker = await HomeworkGradeWorker.saveApprovedGrades({
        classId: CLASS_ID,
        classCode: CLASS_ID,
        sessionId: SESS_ID,
        lessonId: LESSON_HW1,
        lessonKind: "HOMEWORK",
        submissionIds: ["SUB_HW1_S1", "missing"],
      });
      assert.equal(rMissingInListWorker.verifiedCount, 1);
      assert.equal(rMissingInListWorker.failedCount, 1);
      assert.equal(rMissingInListWorker.results.length, 2);
      assert.deepEqual(markIds(), ["SUB_HW1_S1"]);
      const missingEntry = rMissingInListWorker.results.find((r: any) => r.submissionId === "missing");
      assert.ok(missingEntry && missingEntry.success === false && missingEntry.verified === false);

      // 6c. Direct HomeworkGradeWorker.saveApprovedGrades with verifyOnly + missing submissionId
      resetHwFixture();
      const rVerifyOnlyMissing = await HomeworkGradeWorker.saveApprovedGrades({
        classId: CLASS_ID,
        classCode: CLASS_ID,
        sessionId: SESS_ID,
        lessonId: LESSON_HW1,
        lessonKind: "HOMEWORK",
        submissionId: "missing_verify_only",
        verifyOnly: true,
      });
      assert.equal(rVerifyOnlyMissing.failedCount, 1);
      assert.equal(rVerifyOnlyMissing.verifiedCount, 0);
      assert.equal(rVerifyOnlyMissing.results.length, 1);
      assert.equal(rVerifyOnlyMissing.results[0].submissionId, "missing_verify_only");
      assert.equal(capturedOps.length, 0);

      // 6d. Bare write-mode without explicit IDs rejects HTTP 400 (Finding B), while verifyOnly on empty session stays 200 success
      resetHwFixture();
      db.prepare(`DELETE FROM homework_submissions WHERE classId = ?`).run(CLASS_ID);
      const rEmptyBatchWrite = await postHwSaveLms();
      assert.equal(rEmptyBatchWrite.status, 400, "Bare write-mode without explicit IDs MUST return HTTP 400");
      assert.equal(rEmptyBatchWrite.json.success, false);
      const rEmptyBatchVerify = await postHwSaveLms({ verifyOnly: true });
      assert.equal(rEmptyBatchVerify.status, 200);
      assert.equal(rEmptyBatchVerify.json.success, true);
      assert.equal(rEmptyBatchVerify.json.error, undefined);
      assert.equal(rEmptyBatchVerify.json.data.failedCount, 0);
      assert.equal(rEmptyBatchVerify.json.data.verifiedCount, 0);
      assert.deepEqual(rEmptyBatchVerify.json.data.results, []);
      console.log("  -> PASS [J16-HW].");
    }
  } finally {
    (taskQueue as any).enqueue = origEnqueue;
    HomeworkGradeWorker.saveApprovedGrades = origSaveApproved;
    await new Promise<void>((resolve) => mockServer.close(() => resolve()));
    closeDb();
    fs.rmSync(TEMP_DIR, { recursive: true, force: true });
  }

  console.log("\n✅ ALL v3.9.37 AUDIT TESTS [J11, J12, J09(HW), J14, J16(HW)] PASSED 100%!");
}

main().catch((err) => {
  console.error("❌ FAIL test-audit-v3937-eval-hw:", err);
  process.exit(1);
});
