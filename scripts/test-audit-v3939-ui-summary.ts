/**
 * Regression Test Suite — Audit v3.9.39 Session 14 Class Summary UI Fixes (Items 11a, 11b, 12):
 * - [11a-verified]: Sync `session14SummaryVersionRef` after S14 upload (`VERIFIED` bumps v1 -> v2)
 *   so teacher's next edit in the same tab sends `expectedVersion: 2` (HTTP 200, 0 self-409).
 * - [11a-mid-upload-typing]: If teacher types mid-upload while `/upload-lms` is in flight,
 *   the verified response syncs `draftVersion` without clobbering unsaved local text; blurring
 *   afterwards saves cleanly with `expectedVersion: 2` (HTTP 200).
 * - [11b-direct-reset]: Typing in summary textarea then immediately clicking `Tạo lại mẫu`
 *   serializes `onBlur` (`save_class_summary`, delayed 180ms) before `reset_class_summary`,
 *   advances confirmed version v1 -> v2 even on stale UI opSeq, and issues `reset_class_summary`
 *   with `expectedVersion: 2` -> HTTP 200 (v3), 0 self-409; subsequent edit sends v3 -> HTTP 200 (v4).
 * - [11b-external-409]: Cross-tab / external version bump (J11) STILL triggers HTTP 409 on both
 *   `save_class_summary` and `direct-reset` (`save` + `reset`), preserving unsaved local text
 *   and never adopting the external version on 409.
 * - [11b-blur-then-upload]: Typing then directly clicking S14 Upload serializes `onBlur` save
 *   and upload's `approve: true` save with 0 self-409.
 * - [12-summary-failed]: When `uploadResult.classSummaryStatus === "FAILED"`, NEVER shows
 *   `"+ Summary Buổi 14"` or green `"success"` banner; displays warning (`verCount > 0`) or error
 *   (`verCount === 0`) banner with `classSummaryError`, does not mask cross-tab version drift on
 *   FAILED, and propagates summary failure into Step 3 Combo banner (`warning`, not `success`).
 * - [12-summary-skipped]: When `classSummaryStatus === "SKIPPED"`, success banner omits `"+ Summary Buổi 14"`.
 *
 * 100% isolated in os.tmpdir(), 0 external requests, 0 touches to real data/ or .next/.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import Module from "node:module";
import os from "node:os";
import path from "node:path";
import * as esbuild from "esbuild";
import { chromium } from "playwright";

const REPO_ROOT = process.cwd();
const TEMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-audit-v3939-ui-summary-"));
const CFG_DIR = path.join(TEMP_DIR, "data", "config");
const SPCK_ROOT = path.join(TEMP_DIR, "data", "spck_root");
fs.mkdirSync(CFG_DIR, { recursive: true });
fs.mkdirSync(SPCK_ROOT, { recursive: true });

(process.env as Record<string, string>).NODE_ENV = "test";
process.env.MINDX_DB_PATH = path.join(TEMP_DIR, "data", "audit_v3939_summary.db");
process.env.MINDX_CONFIG_DIR = CFG_DIR;
process.env.ALLOWED_LOCAL_DIRS = TEMP_DIR;
process.env.MINDX_ALLOWED_EXTRA_PATHS = TEMP_DIR;
process.env.MINDX_DISABLE_PORTAL_TUNNEL = "1";
process.env.GEMINI_API_KEY = "OFFLINE_TEST_ONLY";

const PNG_A = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64"
);
fs.writeFileSync(path.join(CFG_DIR, "default-spck-thumbnail.png"), PNG_A);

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
  const entryFile = path.join(outDir, "entry-v3939-summary.tsx");
  const outFile = path.join(outDir, "bundle-v3939-summary.js");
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

async function main() {
  console.log("=== [v3.9.39] AUDIT ITEMS 11 & 12 — SESSION 14 CLASS SUMMARY UI REGRESSION SUITE ===");

  const origLoad = (Module as any)._load;
  (Module as any)._load = function (request: string, parent: any, isMain: boolean) {
    if (request === "@/lib/student-portal/student-portal-server") {
      return {
        studentPortalManager: {
          hasUnconfirmedSubmission: () => false,
          clearUnconfirmedSubmission() {},
          queueDriveUploadForConfirmedStudent() {},
        },
      };
    }
    return origLoad.apply(this, arguments);
  };

  const sqlite = await import("../src/lib/db/sqlite");
  const { closeDb, getDb, session14ClassSummaryRepo } = sqlite;
  const s14Route = await import("../src/app/api/spck/session14-eval/route");

  const db = getDb();
  assert.equal(db.name, process.env.MINDX_DB_PATH);

  const bundleJs = await buildFinalProjectBrowserBundle(TEMP_DIR);
  const server = http.createServer((req, res) => {
    const urlPath = (req.url || "/").split("?")[0];
    if (urlPath === "/bundle.js") {
      res.writeHead(200, { "content-type": "application/javascript; charset=utf-8" });
      res.end(bundleJs);
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(
      '<!doctype html><html><head><meta charset="utf-8"></head><body><script>window.process={env:{}};</script><div id="root"></div><script src="/bundle.js"></script></body></html>'
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  const executablePath = resolveChromiumExecutable();
  const browser = await chromium.launch({
    headless: true,
    ...(executablePath ? { executablePath } : {}),
  });

  const classId = "VT-C4K-V3939S";
  const mkStu = (id: string) => ({
    classId: id,
    studentId: "ST01",
    fullName: "Nguyễn An",
    isActive: 1,
  });
  const mkRec = (id: string, v = 1) => ({
    ...mkStu(id),
    demoScores: {
      algorithm: 1,
      creativity: 1,
      communication: 1,
      problemSolving: 1,
      computerSkills: 1,
    },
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
    learnedFromMindx: "Con nắm vững kiến thức",
    suggestionsFromMindx: "Tiếp tục phát huy",
    futureDirection: "Khóa tiếp theo",
    status: v === 1 ? "WAITING_APPROVAL" : "APPROVED",
    draftVersion: v,
  });
  const resetSummaryRow = (text = "Initial summary") => {
    db.prepare("DELETE FROM spck_session14_class_summaries WHERE classId=?").run(classId);
    return session14ClassSummaryRepo.saveTeacherDraft({
      classId,
      title: "",
      bodyText: text,
      summaryHtml: `<p>${text}</p>`,
      expectedVersion: 0,
    });
  };

  type CallTuple = [string, number | string | undefined, number, number | undefined];

  const openS14Page = async (opts: {
    delaySaveMs?: number;
    uploadBehavior?: (
      payload: any
    ) => Promise<{ status?: number; body: Record<string, any> }>;
  }) => {
    const calls: CallTuple[] = [];
    const page = await browser.newPage({ viewport: { width: 1520, height: 970 } });
    page.setDefaultTimeout(5000);
    page.on("dialog", (d) => d.accept());

    await page.route("**/*", async (route) => {
      const req = route.request();
      const u = new URL(req.url());
      if (u.origin !== baseUrl) return route.abort();
      if (u.pathname === "/final-project" || u.pathname === "/bundle.js") {
        return route.continue();
      }
      const reply = (data: Record<string, any> = {}, status = 200) =>
        route.fulfill({ json: { success: status === 200, ...data }, status });

      if (u.pathname === "/api/spck/list") {
        return reply({
          selectedClassId: classId,
          classes: [{ classId, className: classId, currentSessionNumber: 14 }],
          selectedSessionNumber: 14,
          records: [],
          students: [mkStu(classId)],
        });
      }
      if (u.pathname === "/api/spck/session14-eval" && req.method() === "GET") {
        return reply({
          classId,
          records: [mkRec(classId)],
          classSummary: session14ClassSummaryRepo.findOne(classId),
        });
      }
      if (req.method() === "POST") {
        const z = req.postDataJSON();
        if (["save_class_summary", "reset_class_summary"].includes(z?.action)) {
          const resp = await s14Route.POST(
            makeLocalReq("http://127.0.0.1:3000/api/spck/session14-eval", z)
          );
          const data = await resp.json();
          calls.push([
            z.action,
            z.expectedVersion,
            resp.status,
            data.classSummary?.draftVersion,
          ]);
          if (opts.delaySaveMs && z.action === "save_class_summary") {
            await new Promise((done) => setTimeout(done, opts.delaySaveMs));
          }
          return reply(data, resp.status);
        }
        if (z?.action === "approve") {
          calls.push(["approve", z.studentIds?.length, 200, undefined]);
          return reply({
            classId,
            records: [mkRec(classId, 2)],
            approvedIds: z.studentIds,
          });
        }
        if (u.pathname.endsWith("/upload-lms")) {
          if (opts.uploadBehavior) {
            const out = await opts.uploadBehavior(z);
            calls.push([
              "upload",
              out.body.uploadResult?.classSummaryStatus,
              out.status ?? 200,
              out.body.classSummary?.draftVersion,
            ]);
            return reply(out.body, out.status ?? 200);
          }
          return reply({ success: true });
        }
        if (
          u.pathname.startsWith("/api/teaching-projects/") ||
          u.pathname.startsWith("/api/report-card")
        ) {
          return reply({ success: true });
        }
      }
      return reply();
    });

    await page.goto(`${baseUrl}/final-project?classId=${classId}&sessionNumber=14`, {
      waitUntil: "domcontentloaded",
    });
    const area = page.getByTestId("s14-class-summary-textarea");
    await area.waitFor();
    return { page, area, calls };
  };

  try {
    // -----------------------------------------------------------------------
    // [1] Item 11a — verified upload bumps draftVersion 1 -> 2, next edit saves cleanly (200, 0 409)
    // -----------------------------------------------------------------------
    {
      resetSummaryRow("Initial summary");
      const { page, area, calls } = await openS14Page({
        uploadBehavior: async (z) => {
          session14ClassSummaryRepo.markVerified(classId, z.classSummaryHtml);
          const classSummary = session14ClassSummaryRepo.findOne(classId);
          return {
            body: {
              success: true,
              records: [{ ...mkRec(classId, 3), status: "VERIFIED" }],
              classSummary,
              uploadResult: {
                classSummaryStatus: "VERIFIED",
                classSummaryVerified: true,
                verifiedCount: 1,
                failedCount: 0,
                demotedCount: 0,
                results: [{ studentId: "ST01", status: "VERIFIED" }],
              },
            },
          };
        },
      });
      try {
        await page.getByTestId("spck-advanced-tools-toggle").click();
        await page.getByTestId("s14-manual-parts-toggle").click();
        await page
          .getByRole("button", { name: /Duyệt & Đẩy Đánh Giá Buổi 14 Lên LMS/ })
          .click();
        await page.waitForTimeout(350);

        const bodyAfterUpload = await page.locator("body").innerText();
        assert.ok(
          bodyAfterUpload.includes("Đã đẩy & xác minh") &&
            bodyAfterUpload.includes("+ Summary Buổi 14"),
          "[11a-verified] Success banner must confirm + Summary Buổi 14"
        );
        const emeraldBanner = page.locator("div.border-emerald-800", {
          hasText: "Đã đẩy & xác minh",
        });
        assert.equal(
          await emeraldBanner.count(),
          1,
          "[11a-verified] Banner must be green success style"
        );

        await area.fill("Teacher next edit after verified");
        await area.blur();
        await page.waitForTimeout(300);

        const saveCall = calls.find((c) => c[0] === "save_class_summary");
        assert.ok(saveCall, "[11a-verified] Must issue save_class_summary after edit");
        assert.equal(saveCall[1], 2, "[11a-verified] Must send expectedVersion=2 after verified upload");
        assert.equal(saveCall[2], 200, "[11a-verified] Must succeed with HTTP 200 (no self-409)");
        assert.equal(saveCall[3], 3, "[11a-verified] Server draftVersion must become 3");
        assert.equal(
          session14ClassSummaryRepo.findOne(classId)?.bodyText,
          "Teacher next edit after verified"
        );
      } finally {
        await page.close();
      }
      console.log("  [PASS] 1/7 [11a-verified]: Post-upload VERIFIED syncs draftVersion 1->2; next edit sends v2 -> HTTP 200.");
    }

    // -----------------------------------------------------------------------
    // [2] Item 11a — mid-upload typing is never clobbered AND still gets v2 on next blur
    // -----------------------------------------------------------------------
    {
      resetSummaryRow("Initial before mid-upload");
      let releaseUpload!: () => void;
      let uploadStarted!: () => void;
      const uploadHold = new Promise<void>((r) => {
        releaseUpload = r;
      });
      const uploadBegan = new Promise<void>((r) => {
        uploadStarted = r;
      });

      const { page, area, calls } = await openS14Page({
        uploadBehavior: async (z) => {
          uploadStarted();
          await uploadHold;
          session14ClassSummaryRepo.markVerified(classId, z.classSummaryHtml);
          const classSummary = session14ClassSummaryRepo.findOne(classId);
          return {
            body: {
              success: true,
              records: [{ ...mkRec(classId, 3), status: "VERIFIED" }],
              classSummary,
              uploadResult: {
                classSummaryStatus: "VERIFIED",
                classSummaryVerified: true,
                verifiedCount: 1,
                failedCount: 0,
                demotedCount: 0,
                results: [{ studentId: "ST01", status: "VERIFIED" }],
              },
            },
          };
        },
      });
      try {
        await page.getByTestId("spck-advanced-tools-toggle").click();
        await page.getByTestId("s14-manual-parts-toggle").click();
        await page
          .getByRole("button", { name: /Duyệt & Đẩy Đánh Giá Buổi 14 Lên LMS/ })
          .click();
        await uploadBegan;

        // Simulate a concurrent/programmatic summary edit arriving while upload-lms is in-flight
        // (textarea is normally disabled during upload, so lift disabled in-test to exercise the guard)
        await area.evaluate((el) => {
          (el as HTMLTextAreaElement).disabled = false;
        });
        await area.fill("Mid-upload local typing");
        releaseUpload();
        await page.waitForTimeout(300);

        assert.equal(
          await area.inputValue(),
          "Mid-upload local typing",
          "[11a-mid-upload] Upload response MUST NOT clobber newer mid-upload local typing!"
        );

        await area.blur();
        await page.waitForTimeout(300);

        const saveCall = calls.find((c) => c[0] === "save_class_summary");
        assert.ok(saveCall, "[11a-mid-upload] Blur after upload must save");
        assert.equal(saveCall[1], 2, "[11a-mid-upload] Must send expectedVersion=2");
        assert.equal(saveCall[2], 200, "[11a-mid-upload] Must save with HTTP 200");
        assert.equal(
          session14ClassSummaryRepo.findOne(classId)?.bodyText,
          "Mid-upload local typing"
        );
      } finally {
        releaseUpload();
        await page.close();
      }
      console.log("  [PASS] 2/7 [11a-mid-upload-typing]: Mid-upload typing preserved & saved cleanly with expectedVersion=2.");
    }

    // -----------------------------------------------------------------------
    // [3] Item 11b — direct-reset serializes slow onBlur save + reset (0 self-409)
    // -----------------------------------------------------------------------
    {
      resetSummaryRow("Initial summary");
      const { page, area, calls } = await openS14Page({ delaySaveMs: 180 });
      try {
        await area.fill("Temporary text");
        await page.getByRole("button", { name: /Tạo lại mẫu/ }).click();
        await page.waitForTimeout(550);

        assert.equal(calls.length, 2, `[11b-direct-reset] Expected 2 sequential calls, got ${JSON.stringify(calls)}`);
        assert.deepEqual(calls[0], ["save_class_summary", 1, 200, 2]);
        assert.deepEqual(calls[1], ["reset_class_summary", 2, 200, 3]);
        assert.equal(
          calls.some((c) => c[2] === 409),
          false,
          "[11b-direct-reset] Must have ZERO 409 conflicts"
        );
        const afterResetText = await area.inputValue();
        assert.notEqual(
          afterResetText,
          "Temporary text",
          "[11b-direct-reset] Editor must be replaced with reset template"
        );
        assert.equal(session14ClassSummaryRepo.findOne(classId)?.draftVersion, 3);

        // Next edit after reset must also use v3 cleanly
        await area.fill("Post-reset edit");
        await area.blur();
        await page.waitForTimeout(350);
        assert.deepEqual(calls[2], ["save_class_summary", 3, 200, 4]);
      } finally {
        await page.close();
      }
      console.log("  [PASS] 3/7 [11b-direct-reset]: Typing + immediate Reset serializes v1->v2->v3 (0 self-409) & subsequent edit v3->v4.");
    }

    // -----------------------------------------------------------------------
    // [4] Item 11b — External cross-tab 409 protection (J11) preserved on direct-reset
    // -----------------------------------------------------------------------
    {
      resetSummaryRow("Initial summary v1");
      const { page, area, calls } = await openS14Page({ delaySaveMs: 120 });
      try {
        // Simulate Tab B updating DB v1 -> v2 behind Tab A's back
        session14ClassSummaryRepo.saveTeacherDraft({
          classId,
          title: "",
          bodyText: "Tab B authoritative edit v2",
          summaryHtml: "<p>Tab B authoritative edit v2</p>",
          expectedVersion: 1,
        });
        assert.equal(session14ClassSummaryRepo.findOne(classId)?.draftVersion, 2);

        // Tab A edits and directly clicks Reset -> BOTH blur-save AND reset must get 409, text preserved!
        await area.fill("Tab A unsaved local text");
        await page.getByRole("button", { name: /Tạo lại mẫu/ }).click();
        await page.waitForTimeout(450);

        assert.equal(calls.length, 2, `[11b-external-409] Expected save+reset calls, got ${JSON.stringify(calls)}`);
        assert.equal(calls[0][0], "save_class_summary");
        assert.equal(calls[0][1], 1);
        assert.equal(calls[0][2], 409, "[11b-external-409] Stale blur-save must get HTTP 409");
        assert.equal(calls[1][0], "reset_class_summary");
        assert.equal(calls[1][1], 1, "[11b-external-409] Reset MUST NOT adopt v2 from 409 save response!");
        assert.equal(calls[1][2], 409, "[11b-external-409] Stale reset must ALSO get HTTP 409");

        assert.equal(
          await area.inputValue(),
          "Tab A unsaved local text",
          "[11b-external-409] Teacher's unsaved text MUST be preserved on 409!"
        );
        assert.equal(
          session14ClassSummaryRepo.findOne(classId)?.bodyText,
          "Tab B authoritative edit v2",
          "[11b-external-409] DB row from Tab B MUST NOT be overwritten!"
        );
        const bodyText = await page.locator("body").innerText();
        assert.ok(
          bodyText.includes("phiên bản mới hơn"),
          "[11b-external-409] Conflict error banner must be displayed"
        );
      } finally {
        await page.close();
      }
      console.log("  [PASS] 4/7 [11b-external-409]: External Tab B edit still triggers 409 on both blur-save & reset without clobbering text.");
    }

    // -----------------------------------------------------------------------
    // [5] Item 11b — Typing then directly clicking Upload serializes blur-save + approve-save
    // -----------------------------------------------------------------------
    {
      resetSummaryRow("Initial summary");
      const { page, area, calls } = await openS14Page({
        delaySaveMs: 150,
        uploadBehavior: async (z) => {
          session14ClassSummaryRepo.markVerified(classId, z.classSummaryHtml);
          return {
            body: {
              success: true,
              records: [{ ...mkRec(classId, 3), status: "VERIFIED" }],
              classSummary: session14ClassSummaryRepo.findOne(classId),
              uploadResult: {
                classSummaryStatus: "VERIFIED",
                classSummaryVerified: true,
                verifiedCount: 1,
                failedCount: 0,
                demotedCount: 0,
                results: [{ studentId: "ST01", status: "VERIFIED" }],
              },
            },
          };
        },
      });
      try {
        await page.getByTestId("spck-advanced-tools-toggle").click();
        await page.getByTestId("s14-manual-parts-toggle").click();
        await area.fill("Edited right before upload");
        // Directly click upload button without calling area.blur() first -> triggers blur + upload concurrently
        await page
          .getByRole("button", { name: /Duyệt & Đẩy Đánh Giá Buổi 14 Lên LMS/ })
          .click();
        await page.waitForTimeout(700);

        assert.equal(
          calls.some((c) => c[2] === 409),
          false,
          `[11b-blur-upload] Must have ZERO 409 conflicts: ${JSON.stringify(calls)}`
        );
        assert.ok(
          calls.some((c) => c[0] === "upload" && c[1] === "VERIFIED"),
          `[11b-blur-upload] Upload must succeed cleanly: ${JSON.stringify(calls)}`
        );
        assert.equal(
          session14ClassSummaryRepo.findOne(classId)?.bodyText,
          "Edited right before upload"
        );
      } finally {
        await page.close();
      }
      console.log("  [PASS] 5/7 [11b-blur-then-upload]: Typing + direct click Upload serializes cleanly with 0 409s.");
    }

    // -----------------------------------------------------------------------
    // [6] Item 12 — summary-failed: warning banner (verCount>0), error banner (verCount===0),
    //     no fake "+ Summary Buổi 14", no masking cross-tab version drift on FAILED
    // -----------------------------------------------------------------------
    {
      // 6a: verCount=1, classSummaryStatus=FAILED
      resetSummaryRow("Initial summary");
      const { page, area, calls } = await openS14Page({
        uploadBehavior: async () => {
          session14ClassSummaryRepo.markFailed(classId, "Simulated summary failure");
          const classSummary = session14ClassSummaryRepo.findOne(classId);
          return {
            body: {
              success: false,
              records: [{ ...mkRec(classId, 3), status: "VERIFIED" }],
              classSummary,
              uploadResult: {
                classSummaryStatus: "FAILED",
                classSummaryVerified: false,
                classSummaryError: "Simulated summary failure",
                verifiedCount: 1,
                failedCount: 0,
                demotedCount: 0,
                results: [{ studentId: "ST01", status: "VERIFIED" }],
              },
            },
          };
        },
      });
      try {
        await page.getByTestId("spck-advanced-tools-toggle").click();
        await page.getByTestId("s14-manual-parts-toggle").click();
        await page
          .getByRole("button", { name: /Duyệt & Đẩy Đánh Giá Buổi 14 Lên LMS/ })
          .click();
        await page.waitForTimeout(350);

        const bodyText = await page.locator("body").innerText();
        const bannerLine =
          bodyText.split("\n").find((line) => line.includes("Đã đẩy & xác minh")) || "";
        assert.ok(bannerLine, "[12-failed-1] Must display upload result banner");
        assert.equal(
          bannerLine.includes("Summary Buổi 14"),
          false,
          `[12-failed-1] Banner MUST NOT falsely claim 'Summary Buổi 14': ${bannerLine}`
        );
        assert.ok(
          bannerLine.includes("chưa lưu được lên LMS") &&
            bannerLine.includes("Simulated summary failure"),
          `[12-failed-1] Banner must explain summary failure & include error: ${bannerLine}`
        );
        assert.equal(
          await page.locator("div.border-emerald-800", { hasText: "Đã đẩy & xác minh" }).count(),
          0,
          "[12-failed-1] Banner MUST NOT use green success styling!"
        );
        assert.equal(
          await page.locator("div.border-amber-800", { hasText: "chưa lưu được lên LMS" }).count(),
          1,
          "[12-failed-1] Banner must use warning (amber) styling when verCount > 0"
        );

        // Next edit in same tab still saves cleanly at v1 -> v2
        await area.fill("Teacher retry edit");
        await area.blur();
        await page.waitForTimeout(300);
        const saveCall = calls.find((c) => c[0] === "save_class_summary");
        assert.deepEqual(saveCall, ["save_class_summary", 1, 200, 2]);
      } finally {
        await page.close();
      }

      // 6b: verCount=0, classSummaryStatus=FAILED -> error (rose) styling, AND external Tab B v2 not masked
      resetSummaryRow("Initial summary");
      const { page: pageZero, area: areaZero, calls: callsZero } = await openS14Page({
        uploadBehavior: async () => {
          // Simulate external Tab B having modified summary to v2 while upload failed
          session14ClassSummaryRepo.saveTeacherDraft({
            classId,
            title: "",
            bodyText: "Tab B modified during failed upload",
            summaryHtml: "<p>Tab B modified during failed upload</p>",
            expectedVersion: 1,
          });
          const classSummary = session14ClassSummaryRepo.findOne(classId);
          return {
            body: {
              success: false,
              records: [{ ...mkRec(classId, 2), status: "FAILED" }],
              classSummary,
              uploadResult: {
                classSummaryStatus: "FAILED",
                classSummaryVerified: false,
                classSummaryError: "CAS conflict on summary",
                verifiedCount: 0,
                failedCount: 0,
                demotedCount: 0,
                results: [],
              },
            },
          };
        },
      });
      try {
        await pageZero.getByTestId("spck-advanced-tools-toggle").click();
        await pageZero.getByTestId("s14-manual-parts-toggle").click();
        await pageZero
          .getByRole("button", { name: /Duyệt & Đẩy Đánh Giá Buổi 14 Lên LMS/ })
          .click();
        await pageZero.waitForTimeout(350);

        assert.equal(
          await pageZero
            .locator("div.border-rose-800", { hasText: "CAS conflict on summary" })
            .count(),
          1,
          "[12-failed-0] Banner must use error (rose) styling when verCount === 0 and summary failed"
        );

        // Next edit in Tab A must STILL send expectedVersion=1 -> HTTP 409 (must not adopt Tab B's v2!)
        await areaZero.fill("Tab A edit after failed upload");
        await areaZero.blur();
        await pageZero.waitForTimeout(300);
        const saveCall = callsZero.find((c) => c[0] === "save_class_summary");
        assert.ok(saveCall);
        assert.equal(saveCall[1], 1, "[12-failed-cas] Must NOT adopt v2 from FAILED upload response");
        assert.equal(saveCall[2], 409, "[12-failed-cas] Must detect external conflict with HTTP 409");
      } finally {
        await pageZero.close();
      }
      console.log("  [PASS] 6/7 [12-summary-failed]: Warning/Error banners accurate, no fake Summary claim, and external conflict not masked on FAILED.");
    }

    // -----------------------------------------------------------------------
    // [7] Item 12 — classSummaryStatus === "SKIPPED" omits "+ Summary Buổi 14",
    //     and Step 3 Combo surfaces warning when classSummaryStatus === "FAILED"
    // -----------------------------------------------------------------------
    {
      resetSummaryRow("Initial summary");
      const { page } = await openS14Page({
        uploadBehavior: async () => ({
          body: {
            success: true,
            records: [{ ...mkRec(classId, 3), status: "VERIFIED" }],
            classSummary: session14ClassSummaryRepo.findOne(classId),
            uploadResult: {
              classSummaryStatus: "SKIPPED",
              classSummaryVerified: false,
              verifiedCount: 1,
              failedCount: 0,
              demotedCount: 0,
              results: [{ studentId: "ST01", status: "VERIFIED" }],
            },
          },
        }),
      });
      try {
        await page.getByTestId("spck-advanced-tools-toggle").click();
        await page.getByTestId("s14-manual-parts-toggle").click();
        await page
          .getByRole("button", { name: /Duyệt & Đẩy Đánh Giá Buổi 14 Lên LMS/ })
          .click();
        await page.waitForTimeout(350);

        const bodyText = await page.locator("body").innerText();
        const bannerLine =
          bodyText.split("\n").find((line) => line.includes("Đã đẩy & xác minh")) || "";
        assert.ok(bannerLine, "[12-skipped] Must show success banner for student evals");
        assert.equal(
          bannerLine.includes("Summary Buổi 14"),
          false,
          `[12-skipped] Must NOT include '+ Summary Buổi 14' when classSummaryStatus=SKIPPED: ${bannerLine}`
        );
      } finally {
        await page.close();
      }

      // Step 3 Combo when classSummaryStatus === "FAILED" -> warning banner (amber), not green success
      resetSummaryRow("Initial summary");
      const { page: comboPage } = await openS14Page({
        uploadBehavior: async () => {
          session14ClassSummaryRepo.markFailed(classId, "Combo summary LMS error");
          return {
            body: {
              success: false,
              records: [{ ...mkRec(classId, 3), status: "VERIFIED" }],
              classSummary: session14ClassSummaryRepo.findOne(classId),
              uploadResult: {
                classSummaryStatus: "FAILED",
                classSummaryVerified: false,
                classSummaryError: "Combo summary LMS error",
                verifiedCount: 1,
                failedCount: 0,
                demotedCount: 0,
                results: [{ studentId: "ST01", status: "VERIFIED" }],
              },
            },
          };
        },
      });
      try {
        const step3Btn = comboPage.getByTestId("spck-main-step3-submit");
        await step3Btn.click();
        await comboPage.waitForTimeout(450);

        assert.equal(
          await comboPage
            .locator("div.border-amber-800", { hasText: "Tổng kết lớp chưa lưu được lên LMS" })
            .count(),
          1,
          "[12-combo] Step 3 combo must show warning (amber) banner when summary failed"
        );
        assert.equal(
          await comboPage
            .locator("div.border-emerald-800", { hasText: "LMS Cột 2" })
            .count(),
          0,
          "[12-combo] Step 3 combo MUST NOT show green success banner when summary failed"
        );
      } finally {
        await comboPage.close();
      }
      console.log("  [PASS] 7/8 [12-skipped & combo]: SKIPPED omits Summary claim; Step 3 Combo warns accurately on FAILED.");
    }

    // -----------------------------------------------------------------------
    // [8] Round 2 P2 — Step 3 Combo: SKIPPED + student eval error MUST NOT be mislabeled
    //     as Summary failure; FAILED + student eval error shows actual Summary error
    // -----------------------------------------------------------------------
    {
      // 8a: classSummaryStatus === "SKIPPED" + student eval FAILED
      resetSummaryRow("Initial summary");
      const { page: skippedErrPage } = await openS14Page({
        uploadBehavior: async () => ({
          body: {
            success: false,
            records: [{ ...mkRec(classId, 2), status: "FAILED" }],
            classSummary: session14ClassSummaryRepo.findOne(classId),
            uploadResult: {
              classSummaryStatus: "SKIPPED",
              classSummaryVerified: false,
              verifiedCount: 0,
              failedCount: 1,
              demotedCount: 0,
              results: [
                {
                  studentId: "ST01",
                  fullName: "Nguyễn An",
                  status: "FAILED",
                  errorMessage: "Student eval write rejected",
                },
              ],
            },
          },
        }),
      });
      try {
        await skippedErrPage.getByTestId("spck-main-step3-submit").click();
        await skippedErrPage.waitForTimeout(450);

        const bannerEl = skippedErrPage.locator("div.border-amber-800", {
          hasText: "LMS Cột 2",
        });
        assert.equal(
          await bannerEl.count(),
          1,
          "[12-combo-skipped-err] Step 3 combo must show amber warning banner when student eval fails"
        );
        const bannerText = await bannerEl.first().innerText();
        assert.equal(
          bannerText.includes("Tổng kết lớp chưa lưu được lên LMS"),
          false,
          `[12-combo-skipped-err] MUST NOT mislabel student error as Summary failure when SKIPPED: ${bannerText}`
        );
        assert.equal(
          bannerText.includes("Student eval write rejected"),
          false,
          `[12-combo-skipped-err] MUST NOT inject student error inside Summary failure clause: ${bannerText}`
        );
        assert.equal(
          bannerText.includes("+ Summary"),
          false,
          `[12-combo-skipped-err] MUST NOT claim '+ Summary' when SKIPPED: ${bannerText}`
        );
        assert.ok(
          bannerText.includes("LMS Cột 2 (Đánh giá): 0 HV đã xác minh (1 lỗi)"),
          `[12-combo-skipped-err] Must report accurate student eval failure count: ${bannerText}`
        );
      } finally {
        await skippedErrPage.close();
      }

      // 8b: classSummaryStatus === "FAILED" + student eval FAILED -> distinct classSummaryError shown
      resetSummaryRow("Initial summary");
      const { page: bothErrPage } = await openS14Page({
        uploadBehavior: async () => {
          session14ClassSummaryRepo.markFailed(classId, "Distinct summary LMS failure");
          return {
            body: {
              success: false,
              records: [{ ...mkRec(classId, 2), status: "FAILED" }],
              classSummary: session14ClassSummaryRepo.findOne(classId),
              uploadResult: {
                classSummaryStatus: "FAILED",
                classSummaryVerified: false,
                classSummaryError: "Distinct summary LMS failure",
                verifiedCount: 0,
                failedCount: 1,
                demotedCount: 0,
                results: [
                  {
                    studentId: "ST01",
                    fullName: "Nguyễn An",
                    status: "FAILED",
                    errorMessage: "Student eval write rejected",
                  },
                ],
              },
            },
          };
        },
      });
      try {
        await bothErrPage.getByTestId("spck-main-step3-submit").click();
        await bothErrPage.waitForTimeout(450);

        const bannerEl = bothErrPage.locator("div.border-amber-800", {
          hasText: "Tổng kết lớp chưa lưu được lên LMS",
        });
        assert.equal(
          await bannerEl.count(),
          1,
          "[12-combo-both-err] Must show amber warning with Summary failure clause"
        );
        const bannerText = await bannerEl.first().innerText();
        assert.ok(
          bannerText.includes("(1 lỗi)") &&
            bannerText.includes("Distinct summary LMS failure"),
          `[12-combo-both-err] Must display distinct summary error rather than student error: ${bannerText}`
        );
      } finally {
        await bothErrPage.close();
      }
      console.log("  [PASS] 8/8 [12-combo-skipped-err & both-err]: SKIPPED+student error never mislabeled as Summary failure; FAILED+student error shows distinct Summary error.");
    }

    console.log("\n✅ ALL v3.9.39 SESSION 14 CLASS SUMMARY UI REGRESSION CHECKS (8/8) PASSED 100%!");
  } finally {
    await browser.close();
    server.close();
    closeDb();
  }
}

main()
  .catch((err) => {
    console.error("TEST FAILED:", err);
    process.exitCode = 1;
  })
  .finally(() => {
    try {
      fs.rmSync(TEMP_DIR, { recursive: true, force: true });
    } catch {}
  });
