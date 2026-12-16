/**
 * Regression Test Suite — Audit v3.9.40 Session 14 Class Summary UI & Playwright Fallback
 * Covers L04, L05, L06, and L07 + Owner Decision N1:
 *
 * - [L04 — UI Cross-Tab Version Adoption Guard]:
 *   * ui/verified: single-tab VERIFIED advances v1 -> v2; next edit sends expectedVersion=2 -> HTTP 200.
 *   * ui/verified-other: Tab B edits v2 -> v3 DRAFT "Tab B latest" before response returns; Tab A MUST NOT
 *     adopt v3 or overwrite editor text, shows conflict warning, and Tab A's next edit sends v1 -> HTTP 409
 *     preserving "Tab B latest".
 *   * ui/skipped-other: classSummaryStatus=SKIPPED + Tab B v2 DRAFT -> Tab A keeps v1, next edit -> HTTP 409.
 *   * ui/failed-other: classSummaryStatus=FAILED + Tab B v2 DRAFT -> Tab A keeps v1, next edit -> HTTP 409.
 *   * ui/failed-server: classSummaryStatus=FAILED (no Tab B edit) -> Tab A keeps v1, next edit -> HTTP 200.
 *
 * - [L05 — Playwright Fallback CAS & Stale-Start Guards]:
 *   * summary/stale-start: DB already v2 APPROVED SUMMARY_B while request passes stale SUMMARY_A ->
 *     0 Playwright mutations/events, DB intact [2, "APPROVED", "SUMMARY_B"], status FAILED.
 *   * summary/during: DB moves to v2 APPROVED SUMMARY_B while SUMMARY_A is in-flight ->
 *     CAS rejects markVerified & markFailed preserves [2, "APPROVED", "SUMMARY_B"], status FAILED + reconciliation note.
 *
 * - [L06 — Playwright Fallback Request-Matched Ack & Strict GraphQL Validation]:
 *   * summary/control: valid flat UpdateSlotComment ack -> VERIFIED, DB [2, "VERIFIED", "SUMMARY_A"], cb13=false.
 *   * summary/control-live-shape: valid nested classes.updateSlotComment { slots } ack -> VERIFIED.
 *   * summary/rejected: HTTP 500 -> FAILED, DB [1, "FAILED", "SUMMARY_A"].
 *   * summary/first-ack: 120ms debounce clear-autosave returns HTTP 200 before SUMMARY_A returns HTTP 500 ->
 *     clear-ack ignored, real 500 caught -> FAILED, DB [1, "FAILED", "SUMMARY_A"].
 *   * summary/empty-result: updateSlotComment: null -> FAILED.
 *   * summary/empty-ack: updateSlotComment: {} -> FAILED.
 *   * summary/typename-only-ack: updateSlotComment: { __typename: "SlotComment" } -> FAILED.
 *   * summary/mismatch: updateSlotComment: { id, summary: "<p>Old summary</p>" } -> FAILED.
 *   * summary/nested-mismatch: classes.updateSlotComment.slots[14].summary mismatch -> FAILED.
 *
 * - [L07 — Summary Upload Scope Guard & Owner N1 Preservation]:
 *   * Unit truth table for resolveSession14ClassSummaryUploadScope.
 *   * summary/disabled, summary/disabled-html, summary/unknown, summary/known-no-eval -> 0 events, DB unchanged
 *     (including non-teacher-edited auto-generated rows).
 *   * Owner N1: uploadClassSummary: true without explicit classSummaryHtml still uploads & verifies a DRAFT summary.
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
const TEMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-audit-v3940-summary-"));
const CFG_DIR = path.join(TEMP_DIR, "data", "config");
const SPCK_ROOT = path.join(TEMP_DIR, "data", "spck_root");
fs.mkdirSync(CFG_DIR, { recursive: true });
fs.mkdirSync(SPCK_ROOT, { recursive: true });

(process.env as Record<string, string>).NODE_ENV = "test";
process.env.MINDX_DB_PATH = path.join(TEMP_DIR, "data", "audit_v3940_summary.db");
process.env.MINDX_CONFIG_DIR = CFG_DIR;
process.env.ALLOWED_LOCAL_DIRS = TEMP_DIR;
process.env.MINDX_ALLOWED_EXTRA_PATHS = TEMP_DIR;
process.env.MINDX_DISABLE_PORTAL_TUNNEL = "1";
process.env.GEMINI_API_KEY = "OFFLINE_TEST_ONLY";
process.env.MINDX_LMS_API_WRITE = "false";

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
  const entryFile = path.join(outDir, "entry-v3940-summary.tsx");
  const outFile = path.join(outDir, "bundle-v3940-summary.js");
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

function buildSummaryMockHtml(debounceMs: number, usePayloadVar = false): string {
  const payloadExpr = usePayloadVar
    ? `{ payload: { slotId: "SLOT_14_LIVE", slotIndex: 13, summary: sumEditor.innerHTML } }`
    : `{ slotIndex: 13, summary: sumEditor.innerHTML }`;
  return `<!doctype html><html><body>
    <div class="MuiDrawer-root MuiDrawer-paperAnchorRight" aria-labelledby="class-detail">
      <div>
        <input type="checkbox" id="13" checked />
        <button id="class-comments-slot-carousel-13" class="active">#14</button>
      </div>
      <div><div><div><div><span>Summary</span><svg data-testid="ExpandMoreIcon"></svg></div></div></div>
        <div id="summary-body" style="display:none">
          <div><div><div class="ql-editor" contenteditable="true"><p>Old summary</p></div></div></div>
        </div>
      </div>
      <table>
        <thead><tr><th>student</th><th>Comment</th></tr></thead>
        <tbody></tbody>
      </table>
    </div>
    <script>
      document.querySelector('[data-testid="ExpandMoreIcon"]').addEventListener("click", () => {
        document.getElementById("summary-body").style.display = "block";
      });
      const sumEditor = document.querySelector("#summary-body .ql-editor");
      let debTimer = null;
      sumEditor.addEventListener("input", () => {
        clearTimeout(debTimer);
        debTimer = setTimeout(() => {
          fetch("https://lms-api.mindx.edu.vn/graphql", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              operationName: "UpdateSlotComment",
              variables: ${payloadExpr},
              query: "mutation UpdateSlotComment($summary: String) { updateSlotComment(summary: $summary) { id summary } }"
            })
          });
        }, ${debounceMs});
      });
    </script>
  </body></html>`;
}

async function main() {
  console.log("=== [v3.9.40] SESSION 14 CLASS SUMMARY UI & PLAYWRIGHT FALLBACK SUITE (L04, L05, L06, L07) ===");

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

  const { resolveSession14ClassSummaryUploadScope } = await import(
    "../src/lib/spck/session14-summary-scope"
  );
  const sqlite = await import("../src/lib/db/sqlite");
  const { closeDb, getDb, session14ClassSummaryRepo, studentRepo } = sqlite;
  const s14Route = await import("../src/app/api/spck/session14-eval/route");
  const uploadRoute = await import("../src/app/api/spck/session14-eval/upload-lms/route");
  const { Session14EvalUploader } = await import("../src/lib/playwright/session14-eval-uploader");
  const { BrowserManager } = await import("../src/lib/playwright/browser-manager");
  const { authService } = await import("../src/lib/playwright/auth");
  const { LmsHelpers } = await import("../src/lib/playwright/lms-helpers");

  const db = getDb();
  assert.equal(db.name, process.env.MINDX_DB_PATH);

  // =========================================================================
  // PART 1: L07 — Pure unit truth table for resolveSession14ClassSummaryUploadScope
  // =========================================================================
  console.log("\n[PART 1] L07 — Unit checks for resolveSession14ClassSummaryUploadScope...");
  assert.equal(
    resolveSession14ClassSummaryUploadScope({
      uploadClassSummary: false,
      explicitSummaryHtml: "<p>SUMMARY_A</p>",
      hasExplicitStudentIdsParam: false,
      targetRowsCount: 0,
      isLiveLms: true,
    }),
    false,
    "[L07] uploadClassSummary=false MUST override explicit HTML (disabled-html)"
  );
  assert.equal(
    resolveSession14ClassSummaryUploadScope({
      uploadClassSummary: false,
      explicitSummaryHtml: "",
      hasExplicitStudentIdsParam: false,
      targetRowsCount: 2,
      isLiveLms: true,
    }),
    false,
    "[L07] uploadClassSummary=false MUST disable upload even with targetRowsCount>0"
  );
  assert.equal(
    resolveSession14ClassSummaryUploadScope({
      uploadClassSummary: true,
      explicitSummaryHtml: "<p>SUMMARY_A</p>",
      hasExplicitStudentIdsParam: true,
      targetRowsCount: 0,
      isLiveLms: true,
    }),
    false,
    "[L07] explicit studentIds matching 0 evals MUST disable summary upload (unknown/known-no-eval)"
  );
  assert.equal(
    resolveSession14ClassSummaryUploadScope({
      uploadClassSummary: true,
      explicitSummaryHtml: "",
      hasExplicitStudentIdsParam: false,
      targetRowsCount: 0,
      isLiveLms: true,
    }),
    true,
    "[L07/N1] explicit uploadClassSummary=true without HTML MUST remain allowed (Owner N1)"
  );
  assert.equal(
    resolveSession14ClassSummaryUploadScope({
      uploadClassSummary: undefined,
      explicitSummaryHtml: "",
      hasExplicitStudentIdsParam: true,
      targetRowsCount: 1,
      isLiveLms: false,
    }),
    false,
    "[L07] customPage without explicit uploadClassSummary or HTML defaults to false"
  );
  assert.equal(
    resolveSession14ClassSummaryUploadScope({
      uploadClassSummary: undefined,
      explicitSummaryHtml: "",
      hasExplicitStudentIdsParam: false,
      targetRowsCount: 0,
      isLiveLms: true,
    }),
    true,
    "[L07] live LMS default (uploadClassSummary omitted, no explicit studentIds) remains true"
  );
  console.log("  [PASS] Part 1: resolveSession14ClassSummaryUploadScope truth table verified.");

  const executablePath = resolveChromiumExecutable();
  const browser = await chromium.launch({
    headless: true,
    ...(executablePath ? { executablePath } : {}),
  });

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

  const bm = BrowserManager.getInstance();
  const origGetPage = bm.getPage.bind(bm);
  const origEnsureAuth = authService.ensureAuthenticated.bind(authService);
  const origOpenDrawer = LmsHelpers.openClassDrawer;
  const origSwitchTab = LmsHelpers.switchDrawerTab;
  const origClean = LmsHelpers.ensureCleanDialogAndToast;
  const origSlotReady = LmsHelpers.ensureCommentsSlotReady;

  try {
    // =========================================================================
    // PART 2: L05, L06, L07 + Owner N1 — Playwright Fallback End-to-End Suite
    // =========================================================================
    console.log("\n[PART 2] L05, L06, L07 + N1 — Playwright Fallback Chromium tests...");
    (authService as any).ensureAuthenticated = async () => {};
    (LmsHelpers as any).openClassDrawer = async () => {};
    (LmsHelpers as any).switchDrawerTab = async () => {};
    (LmsHelpers as any).ensureCleanDialogAndToast = async () => {};
    (LmsHelpers as any).ensureCommentsSlotReady = async () => {};

    type PwMode =
      | "control"
      | "control-live-shape"
      | "n1-draft-omitted-html"
      | "rejected"
      | "autogenerated-failed"
      | "empty-result"
      | "empty-ack"
      | "typename-only-ack"
      | "mismatch"
      | "nested-mismatch"
      | "idOnly"
      | "okOnly"
      | "slotWithoutText"
      | "otherSlot"
      | "singleWrong"
      | "stale-start"
      | "during"
      | "first-ack"
      | "disabled-html"
      | "disabled"
      | "disabled-autogenerated"
      | "unknown"
      | "known-no-eval";

    const pwModes: PwMode[] = [
      "control",
      "control-live-shape",
      "n1-draft-omitted-html",
      "rejected",
      "autogenerated-failed",
      "empty-result",
      "empty-ack",
      "typename-only-ack",
      "mismatch",
      "nested-mismatch",
      "idOnly",
      "okOnly",
      "slotWithoutText",
      "otherSlot",
      "singleWrong",
      "stale-start",
      "during",
      "first-ack",
      "disabled-html",
      "disabled",
      "disabled-autogenerated",
      "unknown",
      "known-no-eval",
    ];

    for (const [idx, mode] of pwModes.entries()) {
      const classId = `VT-C4K-V40PW${String(idx + 1).padStart(2, "0")}`;
      const draft = (txt: string, approve = true) =>
        session14ClassSummaryRepo.saveTeacherDraft({
          classId,
          title: "",
          bodyText: txt,
          summaryHtml: `<p>${txt}</p>`,
          approve,
          expectedVersion: session14ClassSummaryRepo.findOne(classId)?.draftVersion || 0,
        });

      if (mode === "known-no-eval") {
        studentRepo.upsert({ classId, studentId: "A", fullName: "Nguyễn An", isActive: 1 });
      }

      const orig =
        mode === "disabled-autogenerated" || mode === "autogenerated-failed"
          ? session14ClassSummaryRepo.saveAutoGenerated({
              classId,
              title: "TỔNG KẾT",
              bodyText: "Auto draft SUMMARY_A",
              summaryHtml: "<p><strong>TỔNG KẾT</strong></p><p>Auto draft SUMMARY_A</p>",
            })
          : draft("SUMMARY_A", mode !== "n1-draft-omitted-html");

      if (mode === "stale-start") {
        draft("SUMMARY_B", true);
      }

      const snap = () => {
        const x = session14ClassSummaryRepo.findOne(classId)!;
        return [x.draftVersion, x.status, x.bodyText] as [number, string, string];
      };
      const before = snap();

      const slotPage = await browser.newPage();
      let saved = "<p>Old summary</p>";
      const events: Array<{ op: string; text: unknown; status: number }> = [];
      let getPageCalled = false;

      try {
        (bm as any).getPage = async () => {
          getPageCalled = true;
          return slotPage;
        };

        await slotPage.route("**/*", (route) => route.abort());
        await slotPage.route("https://lms-api.mindx.edu.vn/graphql", async (route) => {
          const req = route.request();
          const headers = {
            "access-control-allow-origin": "*",
            "access-control-allow-methods": "POST, OPTIONS",
            "access-control-allow-headers": "content-type",
          };
          if (req.method() === "OPTIONS") return route.fulfill({ status: 204, headers });
          const obj = JSON.parse(req.postData() || "{}");
          if (obj.operationName === "GetClassById") {
            return route.fulfill({
              status: 200,
              headers,
              json: { data: {} },
            });
          }
          const text = obj.variables?.summary ?? obj.variables?.payload?.summary;
          const valid = String(text || "").includes("SUMMARY_A");
          const status =
            mode === "rejected" ||
            mode === "autogenerated-failed" ||
            (mode === "first-ack" && valid)
              ? 500
              : 200;
          if (mode === "during" && events.length === 0) {
            draft("SUMMARY_B", true);
          }
          if (
            status === 200 &&
            ![
              "empty-result",
              "empty-ack",
              "typename-only-ack",
              "mismatch",
              "nested-mismatch",
            ].includes(mode)
          ) {
            saved = String(text || "");
          }
          events.push({ op: String(obj.operationName || ""), text, status });

          if (status === 500) {
            return route.fulfill({
              status: 500,
              headers,
              json: { errors: [{ message: "simulated rejection" }] },
            });
          }
          if (mode === "control-live-shape" || mode === "nested-mismatch") {
            return route.fulfill({
              status: 200,
              headers,
              json: {
                data: {
                  classes: {
                    updateSlotComment: {
                      id: "CLS_LIVE_14",
                      slots: [
                        {
                          _id: "SLOT_14_LIVE",
                          sessionNumber: 14,
                          summary: mode === "nested-mismatch" ? "<p>Old summary</p>" : saved,
                        },
                      ],
                    },
                  },
                },
              },
            });
          }
          const responseVal =
            mode === "empty-result"
              ? null
              : mode === "empty-ack"
              ? {}
              : mode === "typename-only-ack"
              ? { __typename: "SlotComment" }
              : mode === "idOnly"
              ? { id: "SLOT_14_LIVE" }
              : mode === "okOnly"
              ? { ok: true }
              : mode === "slotWithoutText"
              ? { slots: [{ _id: "SLOT_14_LIVE", sessionNumber: 14 }] }
              : mode === "otherSlot"
              ? { slot: { _id: "SLOT_12_WRONG", sessionNumber: 12, summary: saved } }
              : mode === "singleWrong"
              ? { slots: [{ sessionNumber: 12, summary: saved }] }
              : { id: "SLOT_14_OK", summary: saved };
          return route.fulfill({
            status: 200,
            headers,
            json: { data: { updateSlotComment: responseVal } },
          });
        });

        await slotPage.goto("about:blank");
        await slotPage.setContent(
          buildSummaryMockHtml(
            mode === "first-ack" ? 120 : 260,
            [
              "control-live-shape",
              "nested-mismatch",
              "idOnly",
              "okOnly",
              "slotWithoutText",
              "otherSlot",
            ].includes(mode)
          )
        );

        const r = await uploadRoute.POST(
          makeLocalReq("http://127.0.0.1:3000/api/spck/session14-eval/upload-lms", {
            classId,
            uploadClassSummary: !mode.startsWith("disabled"),
            classSummaryHtml:
              mode === "disabled" ||
              mode === "disabled-autogenerated" ||
              mode === "n1-draft-omitted-html"
                ? undefined
                : orig.summaryHtml,
            ...(mode === "unknown" || mode === "known-no-eval" ? { studentIds: ["A"] } : {}),
            skipUnapproved: true,
          })
        );
        const o = await r.json();
        const after = snap();
        const summaryStatus = o.uploadResult?.classSummaryStatus;
        const summaryErr = String(o.error || o.uploadResult?.classSummaryError || "");

        if (mode === "control" || mode === "control-live-shape" || mode === "n1-draft-omitted-html") {
          assert.equal(r.status, 200, `[${mode}] HTTP must be 200`);
          assert.equal(o.success, true, `[${mode}] success must be true: ${summaryErr}`);
          assert.equal(summaryStatus, "VERIFIED", `[${mode}] summaryStatus must be VERIFIED`);
          assert.ok(saved.includes("SUMMARY_A"), `[${mode}] server saved summary must contain SUMMARY_A`);
          assert.deepEqual(after, [2, "VERIFIED", "SUMMARY_A"], `[${mode}] DB must advance to v2 VERIFIED`);
          assert.equal(
            await slotPage.locator('input[type="checkbox"][id="13"]').isChecked(),
            false,
            `[${mode}] checkbox id="13" must remain unchecked`
          );
        } else if (mode === "stale-start") {
          assert.equal(events.length, 0, "[L05 stale-start] MUST emit 0 GraphQL events");
          assert.equal(getPageCalled, false, "[L05 stale-start] MUST abort before touching Playwright page");
          assert.equal(o.success, false, "[L05 stale-start] success must be false");
          assert.equal(summaryStatus, "FAILED", "[L05 stale-start] summaryStatus must be FAILED");
          assert.ok(
            summaryErr.includes("Integrity Guard"),
            `[L05 stale-start] error must explain Integrity Guard: ${summaryErr}`
          );
          assert.deepEqual(
            after,
            [2, "APPROVED", "SUMMARY_B"],
            "[L05 stale-start] MUST preserve newer v2 APPROVED SUMMARY_B untouched"
          );
        } else if (mode === "during") {
          assert.ok(events.length >= 1, "[L05 during] must have dispatched SUMMARY_A mutation");
          assert.equal(o.success, false, "[L05 during] success must be false");
          assert.equal(summaryStatus, "FAILED", "[L05 during] summaryStatus must be FAILED");
          assert.ok(
            summaryErr.includes("Reconciliation Required"),
            `[L05 during] error must ask teacher to reconcile: ${summaryErr}`
          );
          assert.deepEqual(
            after,
            [2, "APPROVED", "SUMMARY_B"],
            "[L05 during] CAS must preserve v2 APPROVED SUMMARY_B (never overwrite with VERIFIED or FAILED!)"
          );
        } else if (
          ["disabled", "disabled-html", "disabled-autogenerated", "unknown", "known-no-eval"].includes(
            mode
          )
        ) {
          assert.equal(events.length, 0, `[L07 ${mode}] MUST emit 0 GraphQL events`);
          assert.equal(getPageCalled, false, `[L07 ${mode}] MUST NOT open Playwright page`);
          assert.deepEqual(after, before, `[L07 ${mode}] DB row MUST remain 100% unchanged`);
        } else {
          // L06 negative cases + P1.2 (idOnly/okOnly/slotWithoutText/otherSlot/singleWrong) + Round 1 P2 #3 autogenerated-failed
          if (mode === "first-ack") {
            assert.ok(
              events.some((e) => e.status === 200),
              `[L06 first-ack] test fixture must observe the clear-autosave HTTP 200 first: ${JSON.stringify(events)}`
            );
            assert.ok(
              events.some((e) => e.status === 500 && String(e.text || "").includes("SUMMARY_A")),
              `[L06 first-ack] must wait for and observe the SUMMARY_A HTTP 500: ${JSON.stringify(events)}`
            );
          }
          assert.equal(o.success, false, `[L06 ${mode}] success must be false`);
          assert.notEqual(summaryStatus, "VERIFIED", `[L06 ${mode}] MUST NOT mark VERIFIED`);
          assert.equal(summaryStatus, "FAILED", `[L06 ${mode}] summaryStatus must be FAILED`);
          assert.notEqual(after[1], "VERIFIED", `[L06 ${mode}] DB MUST NOT be VERIFIED`);
          assert.equal(after[1], "FAILED", `[L06 ${mode}] DB should record FAILED`);
          if (mode === "idOnly" || mode === "okOnly" || mode === "slotWithoutText") {
            assert.ok(
              summaryErr.includes("[Read-after-Write]"),
              `[P1.2 ${mode}] Ack-only response without readback proof must explain [Read-after-Write]: ${summaryErr}`
            );
          }
          if (mode === "otherSlot") {
            assert.ok(
              summaryErr.includes("SLOT_12_WRONG") || summaryErr.includes("Buổi 14"),
              `[P1.2 otherSlot] Must reject mismatched slot id/sessionNumber: ${summaryErr}`
            );
          }
          if (mode === "singleWrong") {
            assert.ok(
              summaryErr.includes("Buổi 14"),
              `[P1.2 singleWrong] Must reject single wrong-slot array without slots[0] fallback: ${summaryErr}`
            );
          }
          if (mode === "autogenerated-failed") {
            const dbAuto = session14ClassSummaryRepo.findOne(classId)!;
            assert.equal(dbAuto.isEditedByTeacher, 0, "[R1-P2] isEditedByTeacher must remain 0");
            assert.equal(dbAuto.draftVersion, 1, "[R1-P2] MUST NOT bump draftVersion 1->2 on FAILED auto-generated summary");
            assert.equal(dbAuto.status, "FAILED", "[R1-P2] MUST NOT wipe FAILED -> DRAFT via saveAutoGenerated");
            assert.ok(
              Boolean(dbAuto.errorMessage && dbAuto.errorMessage.includes("HTTP 500")),
              `[R1-P2] MUST preserve errorMessage in SQLite: ${dbAuto.errorMessage}`
            );
            assert.equal(o.classSummary?.status, "FAILED", "[R1-P2] Response classSummary must report FAILED");
            assert.equal(o.classSummary?.draftVersion, 1, "[R1-P2] Response classSummary draftVersion must stay 1");
          }
        }
        console.log(`  [PASS] summary/${mode} -> status=${summaryStatus ?? "NONE"} after=${JSON.stringify(after)}`);
      } finally {
        await slotPage.close();
      }
    }

    // =========================================================================
    // PART 3: L04 — Real Chromium UI Cross-Tab Summary Version Guard
    // =========================================================================
    console.log("\n[PART 3] L04 — Real Chromium UI cross-tab summary version guard (5/5 scenarios)...");
    const uiClassId = "VT-C4K-V40UI";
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
    const resetUiSummaryRow = (text = "Initial summary") => {
      db.prepare("DELETE FROM spck_session14_class_summaries WHERE classId=?").run(uiClassId);
      return session14ClassSummaryRepo.saveTeacherDraft({
        classId: uiClassId,
        title: "",
        bodyText: text,
        summaryHtml: `<p>${text}</p>`,
        expectedVersion: 0,
      });
    };

    const origUploadApproved = Session14EvalUploader.uploadApprovedEvaluations;
    try {
      for (const variant of [
        "verified",
        "verified-other",
        "skipped-other",
        "failed-other",
        "failed-server",
      ] as const) {
        resetUiSummaryRow("Initial summary");
        const calls: Array<[string, any, number, any]> = [];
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
              selectedClassId: uiClassId,
              classes: [{ classId: uiClassId, className: uiClassId, currentSessionNumber: 14 }],
              selectedSessionNumber: 14,
              records: [],
              students: [mkStu(uiClassId)],
            });
          }
          if (u.pathname === "/api/spck/session14-eval" && req.method() === "GET") {
            return reply({
              classId: uiClassId,
              records: [mkRec(uiClassId)],
              classSummary: session14ClassSummaryRepo.findOne(uiClassId),
            });
          }
          if (req.method() === "POST") {
            const z = req.postDataJSON();
            if (["save_class_summary", "reset_class_summary"].includes(z?.action)) {
              const resp = await s14Route.POST(
                makeLocalReq("http://127.0.0.1:3000/api/spck/session14-eval", z)
              );
              const data = await resp.json();
              calls.push([z.action, z.expectedVersion, resp.status, data.classSummary?.draftVersion]);
              return reply(data, resp.status);
            }
            if (z?.action === "approve") {
              calls.push(["approve", z.studentIds?.length, 200, undefined]);
              return reply({
                classId: uiClassId,
                records: [mkRec(uiClassId, 2)],
                approvedIds: z.studentIds,
              });
            }
            if (u.pathname.endsWith("/upload-lms")) {
              const status = variant.startsWith("verified")
                ? "VERIFIED"
                : variant.startsWith("failed")
                ? "FAILED"
                : "SKIPPED";
              Session14EvalUploader.uploadApprovedEvaluations = async () => {
                if (status === "VERIFIED") {
                  session14ClassSummaryRepo.markVerified(uiClassId, z.classSummaryHtml);
                }
                if (variant === "failed-server") {
                  session14ClassSummaryRepo.markFailed(uiClassId, "timeout");
                }
                if (variant.endsWith("-other")) {
                  const prior = session14ClassSummaryRepo.findOne(uiClassId)!;
                  session14ClassSummaryRepo.saveTeacherDraft({
                    classId: uiClassId,
                    title: "",
                    bodyText: "Tab B latest",
                    summaryHtml: "<p>Tab B latest</p>",
                    expectedVersion: prior.draftVersion,
                  });
                }
                return {
                  classId: uiClassId,
                  totalRequested: 1,
                  classSummaryStatus: status,
                  classSummaryVerified: status === "VERIFIED",
                  classSummaryError: status === "FAILED" ? "timeout" : undefined,
                  verifiedCount: 1,
                  failedCount: 0,
                  demotedCount: 0,
                  skippedCount: 0,
                  results: [{ studentId: "ST01", fullName: "Nguyễn An", status: "VERIFIED" }],
                };
              };
              const response = await uploadRoute.POST(
                makeLocalReq("http://127.0.0.1:3000/api/spck/session14-eval/upload-lms", z)
              );
              const body = await response.json();
              calls.push([
                "upload",
                body.uploadResult?.classSummaryStatus,
                response.status,
                body.classSummary?.draftVersion,
              ]);
              return reply(
                { ...body, records: [{ ...mkRec(uiClassId, 3), status: "VERIFIED" }] },
                response.status
              );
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

        try {
          await page.goto(`${baseUrl}/final-project?classId=${uiClassId}&sessionNumber=14`, {
            waitUntil: "domcontentloaded",
          });
          const area = page.getByTestId("s14-class-summary-textarea");
          await area.waitFor();
          await page.getByTestId("spck-advanced-tools-toggle").click();
          await page.getByTestId("s14-manual-parts-toggle").click();
          await page
            .getByRole("button", { name: /Duyệt & Đẩy Đánh Giá Buổi 14 Lên LMS/ })
            .click();
          await page.waitForTimeout(450);

          const shownAfterUpload = await area.inputValue();
          assert.equal(
            shownAfterUpload,
            "Initial summary",
            `[L04 ui/${variant}] Tab A editor text MUST stay 'Initial summary' after upload (never clobbered by Tab B)`
          );
          const bodyTextAfterUpload = await page.locator("body").innerText();
          if (variant.endsWith("-other")) {
            assert.ok(
              bodyTextAfterUpload.includes("phiên bản mới hơn"),
              `[L04 ui/${variant}] Must surface concurrent version conflict note in banner`
            );
          }

          await area.fill("Tab A new edit");
          await area.blur();
          await page.waitForTimeout(350);

          const saves = calls.filter((c) => c[0] === "save_class_summary");
          const finalRow = session14ClassSummaryRepo.findOne(uiClassId)!;

          if (variant.endsWith("-other")) {
            assert.ok(saves.length >= 1, `[L04 ui/${variant}] Tab A blur must attempt save`);
            assert.equal(
              saves[0][1],
              1,
              `[L04 ui/${variant}] Tab A MUST keep pre-upload expectedVersion=1 (not adopt Tab B version!)`
            );
            assert.equal(
              saves.some((c) => c[2] === 200),
              false,
              `[L04 ui/${variant}] Stale Tab A save MUST NOT return HTTP 200: ${JSON.stringify(saves)}`
            );
            assert.equal(saves[0][2], 409, `[L04 ui/${variant}] Stale Tab A save MUST return HTTP 409`);
            assert.equal(
              finalRow.bodyText,
              "Tab B latest",
              `[L04 ui/${variant}] Tab B's 'Tab B latest' MUST be preserved in SQLite!`
            );
          } else if (variant === "verified") {
            assert.ok(saves.length >= 1);
            assert.equal(saves[0][1], 2, "[L04 ui/verified] Single-tab VERIFIED must advance expectedVersion 1->2");
            assert.equal(saves[0][2], 200, "[L04 ui/verified] Next edit must save with HTTP 200");
            assert.equal(finalRow.bodyText, "Tab A new edit");
            assert.equal(finalRow.draftVersion, 3);
          } else {
            // failed-server
            assert.ok(saves.length >= 1);
            assert.equal(saves[0][1], 1, "[L04 ui/failed-server] Must keep expectedVersion=1 on failed-server");
            assert.equal(saves[0][2], 200, "[L04 ui/failed-server] Next edit must save with HTTP 200");
            assert.equal(finalRow.bodyText, "Tab A new edit");
            assert.equal(finalRow.draftVersion, 2);
          }
          console.log(
            `  [PASS] ui/${variant} -> saves=${JSON.stringify(saves)} final=[${finalRow.status},v${finalRow.draftVersion},"${finalRow.bodyText}"]`
          );
        } finally {
          await page.close();
        }
      }

      // Round 1 P1 #1: Single-tab custom summary edit -> save_class_summary (server fills generated.title)
      // -> upload-lms VERIFIED (v2 -> v3) -> 0 false conflict warning + second edit saves with HTTP 200 (v3 -> v4)
      {
        resetUiSummaryRow("Initial summary");
        const calls: Array<[string, any, number, any]> = [];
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
              selectedClassId: uiClassId,
              classes: [{ classId: uiClassId, className: uiClassId, currentSessionNumber: 14 }],
              selectedSessionNumber: 14,
              records: [],
              students: [mkStu(uiClassId)],
            });
          }
          if (u.pathname === "/api/spck/session14-eval" && req.method() === "GET") {
            return reply({
              classId: uiClassId,
              records: [mkRec(uiClassId)],
              classSummary: session14ClassSummaryRepo.findOne(uiClassId),
            });
          }
          if (req.method() === "POST") {
            const z = req.postDataJSON();
            if (["save_class_summary", "reset_class_summary"].includes(z?.action)) {
              const resp = await s14Route.POST(
                makeLocalReq("http://127.0.0.1:3000/api/spck/session14-eval", z)
              );
              const data = await resp.json();
              calls.push([z.action, z.expectedVersion, resp.status, data.classSummary?.draftVersion]);
              return reply(data, resp.status);
            }
            if (z?.action === "approve") {
              calls.push(["approve", z.studentIds?.length, 200, undefined]);
              return reply({
                classId: uiClassId,
                records: [mkRec(uiClassId, 2)],
                approvedIds: z.studentIds,
              });
            }
            if (u.pathname.endsWith("/upload-lms")) {
              Session14EvalUploader.uploadApprovedEvaluations = async () => {
                session14ClassSummaryRepo.markVerified(uiClassId, z.classSummaryHtml);
                return {
                  classId: uiClassId,
                  totalRequested: 1,
                  classSummaryStatus: "VERIFIED",
                  classSummaryVerified: true,
                  verifiedCount: 1,
                  failedCount: 0,
                  demotedCount: 0,
                  skippedCount: 0,
                  results: [{ studentId: "ST01", fullName: "Nguyễn An", status: "VERIFIED" }],
                };
              };
              const response = await uploadRoute.POST(
                makeLocalReq("http://127.0.0.1:3000/api/spck/session14-eval/upload-lms", z)
              );
              const body = await response.json();
              calls.push([
                "upload",
                body.uploadResult?.classSummaryStatus,
                response.status,
                body.classSummary?.draftVersion,
              ]);
              return reply(
                { ...body, records: [{ ...mkRec(uiClassId, 3), status: "VERIFIED" }] },
                response.status
              );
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

        try {
          await page.goto(`${baseUrl}/final-project?classId=${uiClassId}&sessionNumber=14`, {
            waitUntil: "domcontentloaded",
          });
          const area = page.getByTestId("s14-class-summary-textarea");
          await area.waitFor();

          const customText =
            "Tổng kết lớp V40UI: Các con hoàn thành xuất sắc buổi Demo Day!";
          await area.fill(customText);
          await area.blur();
          await page.waitForTimeout(350);

          const savedAfterFirstEdit = session14ClassSummaryRepo.findOne(uiClassId)!;
          assert.equal(savedAfterFirstEdit.draftVersion, 2);
          assert.ok(
            savedAfterFirstEdit.title.includes(uiClassId),
            `[R1-P1] Real save_class_summary route should populate generated.title containing ${uiClassId}, got "${savedAfterFirstEdit.title}"`
          );
          assert.equal(savedAfterFirstEdit.bodyText, customText);

          await page.getByTestId("spck-advanced-tools-toggle").click();
          await page.getByTestId("s14-manual-parts-toggle").click();
          await page
            .getByRole("button", { name: /Duyệt & Đẩy Đánh Giá Buổi 14 Lên LMS/ })
            .click();
          await page.waitForTimeout(450);

          const bodyTextAfterUpload = await page.locator("body").innerText();
          assert.equal(
            bodyTextAfterUpload.includes("phiên bản mới hơn"),
            false,
            `[R1-P1] Single-tab custom summary upload MUST NOT display false cross-tab conflict warning!`
          );
          assert.equal(
            await page.locator("div.border-emerald-800", { hasText: "Đã đẩy & xác minh" }).count(),
            1,
            "[R1-P1] Single-tab custom summary upload MUST display green success banner"
          );
          assert.equal(await area.inputValue(), customText);

          const secondText = "Tổng kết lớp V40UI: Cập nhật lần 2 sau khi đã xác minh!";
          await area.fill(secondText);
          await area.blur();
          await page.waitForTimeout(350);

          const saves = calls.filter((c) => c[0] === "save_class_summary");
          assert.equal(saves.length, 2, `[R1-P1] Expected 2 saves, got ${JSON.stringify(saves)}`);
          assert.deepEqual(saves[0], ["save_class_summary", 1, 200, 2]);
          assert.deepEqual(
            saves[1],
            ["save_class_summary", 3, 200, 4],
            `[R1-P1] Second edit in same tab MUST send expectedVersion=3 and return HTTP 200 (0 self-409): ${JSON.stringify(saves)}`
          );
          const finalRow = session14ClassSummaryRepo.findOne(uiClassId)!;
          assert.equal(finalRow.draftVersion, 4);
          assert.equal(finalRow.bodyText, secondText);
          console.log(
            `  [PASS] ui/single-tab-custom-with-server-title -> saves=${JSON.stringify(saves)} final=[${finalRow.status},v${finalRow.draftVersion}]`
          );
        } finally {
          await page.close();
        }
      }
    } finally {
      Session14EvalUploader.uploadApprovedEvaluations = origUploadApproved;
    }

    console.log("\n✅ ALL v3.9.40 SESSION 14 SUMMARY UI & PLAYWRIGHT FALLBACK TESTS (L04, L05, L06, L07) PASSED 100%!");
  } finally {
    (bm as any).getPage = origGetPage;
    (authService as any).ensureAuthenticated = origEnsureAuth;
    (LmsHelpers as any).openClassDrawer = origOpenDrawer;
    (LmsHelpers as any).switchDrawerTab = origSwitchTab;
    (LmsHelpers as any).ensureCleanDialogAndToast = origClean;
    (LmsHelpers as any).ensureCommentsSlotReady = origSlotReady;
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
