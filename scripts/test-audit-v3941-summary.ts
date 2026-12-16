/**
 * Regression Test Suite — Audit v3.9.41 Session 14 Class Summary (P1.2 · L06, P2.2 · L04, L05 Polish)
 *
 * Strictly isolated in os.tmpdir(), 0 external requests, 0 touches to real data/ or .next/.
 *
 * Covers:
 * - [PART 1 — P1.2 · L06 Unit Matrix]: All 8 cases from repro40/summary.ts (`control` ACCEPT;
 *   `empty`, `mismatch`, `idOnly`, `okOnly`, `slotWithoutText`, `otherSlot`, `singleWrong` ALL REJECT)
 *   plus extended class/slot/index/id mismatch & valid nested/1-based shapes.
 * - [PART 2 — P1.2 · L06 Fresh Server Readback]: Ack-only responses (`idOnly`, `okOnly`, `slotWithoutText`)
 *   NEVER trust local `.ql-editor` DOM text; require fresh LMS `GetClassById` readback verifying target class
 *   + unique Slot 14 + exact summary text (both in-page GraphQL and `lmsHttpClient` fallback paths, positive
 *   and negative: mismatched text, wrong class, duplicate Slot 14, unavailable readback).
 * - [PART 3 — L05 Polish]:
 *   * 3a: Tab B edits DB right before the Backspace clear boundary -> aborts with 0 DOM clears, 0 GraphQL
 *         mutations, `.ql-editor` retains original text, DB preserves `[2, "APPROVED", "SUMMARY_B"]`.
 *   * 3b: Tab B edits DB right after Backspace (during clear settle window) -> aborts, immediately restores
 *         original editor HTML before rethrowing so LMS autosave NEVER wipes live summary to empty, DB intact.
 * - [PART 4 — P2.2 · L04 Real 2-Tab Chromium Step 3 Combo Flow]:
 *   * 4a: Real 2-tab `handleMainStep3SubmitAll` (`verified-other`): Tab B saves newer draft mid-upload ->
 *         Tab A shows amber warning banner (0 green banner) distinguishing prior upload vs newer server draft,
 *         does NOT stamp `+ Summary ✓`, keeps Tab A version at `v1` & editor text untouched, Tab A's next save
 *         sends `expectedVersion=1` -> HTTP 409, Tab B's draft 100% intact.
 *   * 4b: Real 2-tab `handleMainStep3SubmitAll` (`skipped-other`): Tab B saves v1->v2 while Tab A uploads ->
 *         amber warning banner (no green banner, no false "Đã gửi bản trước"), Tab A keeps v1 -> HTTP 409,
 *         Tab B draft 100% intact.
 *   * 4c: Control single-tab Step 3 Combo (`verified`): green success banner + `+ Summary ✓`, advances v1->v2,
 *         next edit sends v2 -> HTTP 200.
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
const TEMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-audit-v3941-summary-"));
const CFG_DIR = path.join(TEMP_DIR, "data", "config");
const SPCK_ROOT = path.join(TEMP_DIR, "data", "spck_root");
fs.mkdirSync(CFG_DIR, { recursive: true });
fs.mkdirSync(SPCK_ROOT, { recursive: true });

(process.env as Record<string, string>).NODE_ENV = "test";
process.env.MINDX_DB_PATH = path.join(TEMP_DIR, "data", "audit_v3941_summary.db");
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
  const entryFile = path.join(outDir, "entry-v3941-summary.tsx");
  const outFile = path.join(outDir, "bundle-v3941-summary.js");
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

function buildSummaryMockHtml(
  debounceMs: number,
  payloadMode: "payload" | "flat" | "flat-with-slot-id" = "payload"
): string {
  const payloadExpr =
    payloadMode === "payload"
      ? `{ payload: { classId: "6c3941000000000000000001", slotId: "SLOT_14_LIVE", slotIndex: 13, summary: sumEditor.innerHTML } }`
      : payloadMode === "flat-with-slot-id"
      ? `{ slotId: "SLOT_14_LIVE", slotIndex: 13, summary: sumEditor.innerHTML }`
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
  console.log("=== [v3.9.41] SESSION 14 SUMMARY REGRESSION SUITE (P1.2 · L06, L05 POLISH, P2.2 · L04 2-TAB STEP 3 COMBO) ===");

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
  const uploadRoute = await import("../src/app/api/spck/session14-eval/upload-lms/route");
  const { Session14EvalUploader } = await import("../src/lib/playwright/session14-eval-uploader");
  const { BrowserManager } = await import("../src/lib/playwright/browser-manager");
  const { authService } = await import("../src/lib/playwright/auth");
  const { LmsHelpers } = await import("../src/lib/playwright/lms-helpers");
  const {
    setLmsBootstrapHandlerForTest,
    setLmsHttpTransportForTest,
  } = await import("../src/lib/lms/lms-http-client");

  const db = getDb();
  assert.equal(db.name, process.env.MINDX_DB_PATH);

  const bm = BrowserManager.getInstance();
  const origGetPage = bm.getPage.bind(bm);
  const origEnsureAuth = authService.ensureAuthenticated.bind(authService);
  const origOpenDrawer = LmsHelpers.openClassDrawer;
  const origSwitchTab = LmsHelpers.switchDrawerTab;
  const origClean = LmsHelpers.ensureCleanDialogAndToast;
  const origSlotReady = LmsHelpers.ensureCommentsSlotReady;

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

  try {
    (authService as any).ensureAuthenticated = async () => {};
    (LmsHelpers as any).openClassDrawer = async () => {};
    (LmsHelpers as any).switchDrawerTab = async () => {};
    (LmsHelpers as any).ensureCleanDialogAndToast = async () => {};
    (LmsHelpers as any).ensureCommentsSlotReady = async () => {};

    // =========================================================================
    // PART 1: P1.2 · L06 — Direct uploadAndVerifySlot14ClassSummary Matrix
    // (Exact 8 cases from repro40/summary.ts + Extended Adversarial Shapes)
    // =========================================================================
    console.log("\n[PART 1] P1.2 · L06 — Direct uploadAndVerifySlot14ClassSummary matrix (25 cases)...");
    const summaryHtml = "<p>SUMMARY_A</p>";

    type DirectCase = {
      label: string;
      vars: Record<string, unknown>;
      ack: unknown;
      expectAccept: boolean;
      expectErrorPattern?: RegExp;
    };

    const directCases: DirectCase[] = [
      // Exact 8 repro40/summary.ts cases
      {
        label: "repro40/control",
        vars: { summary: summaryHtml, slotId: "S14", slotIndex: 13 },
        ack: { summary: summaryHtml },
        expectAccept: true,
      },
      {
        label: "repro40/empty",
        vars: { summary: summaryHtml, slotId: "S14", slotIndex: 13 },
        ack: {},
        expectAccept: false,
      },
      {
        label: "repro40/mismatch",
        vars: { summary: summaryHtml, slotId: "S14", slotIndex: 13 },
        ack: { summary: "B" },
        expectAccept: false,
      },
      {
        label: "repro40/idOnly",
        vars: { summary: summaryHtml, slotId: "S14", slotIndex: 13 },
        ack: { id: "S14" },
        expectAccept: false,
        expectErrorPattern: /Read-after-Write/,
      },
      {
        label: "repro40/okOnly",
        vars: { summary: summaryHtml, slotId: "S14", slotIndex: 13 },
        ack: { ok: true },
        expectAccept: false,
        expectErrorPattern: /Read-after-Write/,
      },
      {
        label: "repro40/slotWithoutText",
        vars: { summary: summaryHtml, slotId: "S14", slotIndex: 13 },
        ack: { slots: [{ _id: "S14", sessionNumber: 14 }] },
        expectAccept: false,
        expectErrorPattern: /Read-after-Write/,
      },
      {
        label: "repro40/otherSlot",
        vars: { summary: summaryHtml, slotId: "S14", slotIndex: 13 },
        ack: { slot: { _id: "S12", sessionNumber: 12, summary: summaryHtml } },
        expectAccept: false,
        expectErrorPattern: /S12|Buổi 14/,
      },
      {
        label: "repro40/singleWrong",
        vars: { summary: summaryHtml, slotIndex: 13 },
        ack: { slots: [{ sessionNumber: 12, summary: summaryHtml }] },
        expectAccept: false,
        expectErrorPattern: /Buổi 14/,
      },
      // Extended adversarial P1.2 cases
      {
        label: "adv/otherSlot-index-11",
        vars: { summary: summaryHtml, slotIndex: 13 },
        ack: { slot: { slotIndex: 11, summary: summaryHtml } },
        expectAccept: false,
        expectErrorPattern: /chỉ số Buổi 14/,
      },
      {
        label: "adv/otherSlot-index-12",
        vars: { summary: summaryHtml, slotIndex: 13 },
        ack: { slot: { index: 12, summary: summaryHtml } },
        expectAccept: false,
        expectErrorPattern: /chỉ số Buổi 14/,
      },
      {
        label: "adv/otherSlot-wrong-class",
        vars: { summary: summaryHtml, slotId: "S14", slotIndex: 13 },
        ack: { slot: { _id: "S14", sessionNumber: 14, classId: "VT-C4K-OTHER", summary: summaryHtml } },
        expectAccept: false,
        expectErrorPattern: /VT-C4K-OTHER/,
      },
      {
        label: "adv/top-level-wrong-classId",
        vars: { summary: summaryHtml, slotId: "S14", slotIndex: 13 },
        ack: { classId: "VT-C4K-OTHER", summary: summaryHtml },
        expectAccept: false,
        expectErrorPattern: /VT-C4K-OTHER/,
      },
      {
        label: "adv/top-level-wrong-class-name",
        vars: { summary: summaryHtml, slotId: "S14", slotIndex: 13 },
        ack: { name: "VT-C4K-OTHER", slots: [{ _id: "S14", sessionNumber: 14, summary: summaryHtml }] },
        expectAccept: false,
        expectErrorPattern: /VT-C4K-OTHER/,
      },
      {
        label: "adv/top-level-wrong-slotId",
        vars: { summary: summaryHtml, slotId: "S14", slotIndex: 13 },
        ack: { id: "S12", summary: summaryHtml },
        expectAccept: false,
        expectErrorPattern: /S12/,
      },
      {
        label: "adv/single-unidentified-slot",
        vars: { summary: summaryHtml, slotIndex: 13 },
        ack: { slots: [{ summary: summaryHtml }] },
        expectAccept: false,
        expectErrorPattern: /Buổi 14/,
      },
      {
        label: "adv/slots-id-match-wrong-session",
        vars: { summary: summaryHtml, slotId: "S14", slotIndex: 13 },
        ack: { slots: [{ _id: "S14", sessionNumber: 12, summary: summaryHtml }] },
        expectAccept: false,
        expectErrorPattern: /Buổi 14/,
      },
      {
        label: "adv/valid-nested-slot14",
        vars: { summary: summaryHtml, slotId: "S14", slotIndex: 13, classId: "6c3941000000000000000001" },
        ack: {
          slot: {
            _id: "S14",
            sessionNumber: 14,
            index: 13,
            classId: "6c3941000000000000000001",
            summary: summaryHtml,
          },
        },
        expectAccept: true,
      },
      {
        label: "adv/valid-one-based-slots14",
        vars: { summary: summaryHtml, slotIndex: 13 },
        ack: {
          name: "VT-C4K-V41PW",
          slots: [{ _id: "S14", index: 14, summary: summaryHtml }],
        },
        expectAccept: true,
      },
      // [P2 #1 — Round 1 Blocker] Duplicate Slot 14 & unique-Slot-14 conflict when expectedSlotId is present
      {
        label: "RT-P1.2-DUP-SLOT14-WITH-EXPECTED-SLOT-ID",
        vars: { summary: summaryHtml, slotId: "S14_A", slotIndex: 13 },
        ack: {
          slots: [
            { _id: "S14_A", index: 13, summary: summaryHtml },
            { _id: "S14_B", index: 13, summary: "<p>OTHER</p>" },
          ],
        },
        expectAccept: false,
        expectErrorPattern: /nhiều hơn 1 bản ghi trùng Buổi 14/,
      },
      {
        label: "RT-P1.2-DUP-SLOT14-SESSIONNUM-WITH-SLOT-ID",
        vars: { summary: summaryHtml, slotId: "S14_A", slotIndex: 13 },
        ack: {
          slots: [
            { _id: "S14_A", sessionNumber: 14, summary: summaryHtml },
            { _id: "S14_B", sessionNumber: 14, summary: "<p>OTHER</p>" },
          ],
        },
        expectAccept: false,
        expectErrorPattern: /nhiều hơn 1 bản ghi trùng Buổi 14/,
      },
      {
        label: "RT-P1.2-UNLABELED-SLOT-ID-CONFLICTS-UNIQUE-SLOT14-IDX",
        vars: { summary: summaryHtml, slotId: "S14_UNLABELED", slotIndex: 13 },
        ack: {
          slots: [
            { _id: "S14_UNLABELED", summary: summaryHtml },
            { _id: "S14_REAL", index: 13, summary: "<p>OTHER</p>" },
          ],
        },
        expectAccept: false,
        expectErrorPattern: /không trùng với Buổi 14 duy nhất/,
      },
      {
        label: "RT-P1.2-UNLABELED-SLOT-ID-CONFLICTS-UNIQUE-SLOT14-SESSIONNUM",
        vars: { summary: summaryHtml, slotId: "S14_UNLABELED", slotIndex: 13 },
        ack: {
          slots: [
            { _id: "S14_UNLABELED", summary: summaryHtml },
            { _id: "S14_REAL", sessionNumber: 14, summary: "<p>OTHER</p>" },
          ],
        },
        expectAccept: false,
        expectErrorPattern: /không trùng với Buổi 14 duy nhất/,
      },
      // [Note #1 — Hardening] Opaque 24-hex container ID without expectedRequestClassId or class code/name forces readback
      {
        label: "RT-P1.2-OPAQUE-CONTAINER-ID-NO-REQ-CLASS-ID-NO-READBACK",
        vars: { summary: summaryHtml, slotId: "S14", slotIndex: 13 },
        ack: {
          id: "6c3941000000000000000099",
          slots: [{ _id: "S14", index: 13, summary: summaryHtml }],
        },
        expectAccept: false,
        expectErrorPattern: /Read-after-Write/,
      },
      {
        label: "RT-P1.2-OPAQUE-CONTAINER-ID-CONFIRMED-BY-NAME",
        vars: { summary: summaryHtml, slotId: "S14", slotIndex: 13 },
        ack: {
          id: "6c3941000000000000000099",
          name: "VT-C4K-V41PW",
          slots: [{ _id: "S14", index: 13, summary: summaryHtml }],
        },
        expectAccept: true,
      },
      {
        label: "RT-P1.2-CONTROL-LIVE-SHAPE-SYNTHETIC-CONTAINER-ID",
        vars: { summary: summaryHtml, slotId: "SLOT_14_LIVE", slotIndex: 13 },
        ack: {
          id: "CLS_LIVE_14",
          slots: [{ _id: "SLOT_14_LIVE", sessionNumber: 14, summary: summaryHtml }],
        },
        expectAccept: true,
      },
    ];

    for (const tc of directCases) {
      const response = {
        request: () => ({
          method: () => "POST",
          postData: () =>
            JSON.stringify({ operationName: "UpdateSlotComment", variables: tc.vars }),
        }),
        url: () => "https://mock.invalid/graphql",
        status: () => 200,
        json: async () => ({ data: { updateSlotComment: tc.ack } }),
      };
      const loc: any = {
        sel: "",
        first() {
          return this;
        },
        nth() {
          return this;
        },
        locator(sel: string) {
          return { ...this, sel };
        },
        count: async function () {
          return String(this.sel).includes("checkbox") ? 0 : 1;
        },
        isVisible: async () => true,
        click: async () => {},
        waitFor: async () => {},
        evaluate: async () => ({ hasQuill: true, text: "SUMMARY_A" }),
      };
      const page: any = {
        ...loc,
        waitForTimeout: async () => {},
        keyboard: { press: async () => {}, type: async () => {} },
        waitForResponse: async (fn: any) => (fn(response) ? response : null),
      };

      let accepted = false;
      let errMsg = "";
      try {
        await (Session14EvalUploader as any).uploadAndVerifySlot14ClassSummary({
          page,
          interceptor: {},
          classId: "VT-C4K-V41PW",
          summaryHtml,
          skipNavigation: false,
          isLiveLms: true,
        });
        accepted = true;
      } catch (e: any) {
        errMsg = String(e?.message || e);
      }

      assert.equal(
        accepted,
        tc.expectAccept,
        `[${tc.label}] expected ${tc.expectAccept ? "ACCEPT" : "REJECT"}, got ${
          accepted ? "ACCEPT" : `REJECT (${errMsg})`
        }`
      );
      if (!tc.expectAccept && tc.expectErrorPattern) {
        assert.match(
          errMsg,
          tc.expectErrorPattern,
          `[${tc.label}] error message mismatch: ${errMsg}`
        );
      }
      console.log(`  [PASS] ${tc.label} -> ${accepted ? "ACCEPT" : "REJECT"}`);
    }

    // =========================================================================
    // PART 2: P1.2 · L06 — Fresh Server Readback Verification (In-Page & HTTP Fallback)
    // =========================================================================
    console.log("\n[PART 2] P1.2 · L06 — Fresh LMS server readback verification (10 Chromium scenarios)...");

    type ReadbackScenario = {
      name: string;
      ack: Record<string, unknown>;
      payloadMode?: "payload" | "flat-with-slot-id";
      inPageReadback: "match" | "mismatch" | "wrong-class" | "duplicate-slot14" | "http-500";
      httpFallback?: "none" | "match" | "mismatch";
      expectVerified: boolean;
    };

    const readbackScenarios: ReadbackScenario[] = [
      { name: "idOnly+inPage-match", ack: { id: "SLOT_14_LIVE" }, inPageReadback: "match", expectVerified: true },
      { name: "okOnly+inPage-match", ack: { ok: true }, inPageReadback: "match", expectVerified: true },
      {
        name: "slotWithoutText+inPage-match",
        ack: { slots: [{ _id: "SLOT_14_LIVE", sessionNumber: 14 }] },
        inPageReadback: "match",
        expectVerified: true,
      },
      { name: "idOnly+inPage-mismatch", ack: { id: "SLOT_14_LIVE" }, inPageReadback: "mismatch", expectVerified: false },
      { name: "okOnly+inPage-wrong-class", ack: { ok: true }, inPageReadback: "wrong-class", expectVerified: false },
      {
        name: "slotWithoutText+inPage-dup-slot14",
        ack: { slots: [{ _id: "SLOT_14_LIVE", sessionNumber: 14 }] },
        inPageReadback: "duplicate-slot14",
        expectVerified: false,
      },
      {
        name: "idOnly+httpClient-fallback-match",
        ack: { id: "SLOT_14_LIVE" },
        inPageReadback: "http-500",
        httpFallback: "match",
        expectVerified: true,
      },
      {
        name: "idOnly+httpClient-fallback-mismatch",
        ack: { id: "SLOT_14_LIVE" },
        inPageReadback: "http-500",
        httpFallback: "mismatch",
        expectVerified: false,
      },
      {
        name: "opaqueContainerId+inPage-match",
        payloadMode: "flat-with-slot-id",
        ack: {
          id: "6c3941000000000000000001",
          slots: [{ _id: "SLOT_14_LIVE", index: 13, summary: "<p>SUMMARY_A</p>" }],
        },
        inPageReadback: "match",
        expectVerified: true,
      },
      {
        name: "opaqueContainerId+inPage-wrong-class",
        payloadMode: "flat-with-slot-id",
        ack: {
          id: "6c3941000000000000000001",
          slots: [{ _id: "SLOT_14_LIVE", index: 13, summary: "<p>SUMMARY_A</p>" }],
        },
        inPageReadback: "wrong-class",
        expectVerified: false,
      },
    ];

    for (const [idx, sc] of readbackScenarios.entries()) {
      const classId = `VT-C4K-V41RB${idx + 1}`;
      const orig = session14ClassSummaryRepo.saveTeacherDraft({
        classId,
        title: "",
        bodyText: "SUMMARY_A",
        summaryHtml: "<p>SUMMARY_A</p>",
        approve: true,
        expectedVersion: 0,
      });

      const slotPage = await browser.newPage();
      let readbackQueries = 0;
      let httpFallbackQueries = 0;

      if (sc.httpFallback && sc.httpFallback !== "none") {
        setLmsBootstrapHandlerForTest(async () => ({
          role: "TEACHER",
          username: "teacher_test",
          email: "teacher@mindx.test",
          userId: "u1",
          firebaseApiKey: "k1",
          idToken: "tok_test_1",
          refreshToken: "ref_test_1",
          expiresAtMs: Date.now() + 3600_000,
          updatedAt: new Date().toISOString(),
        }));
        setLmsHttpTransportForTest(async ({ body }) => {
          httpFallbackQueries++;
          const parsed = JSON.parse(String(body || "{}"));
          if (parsed.operationName?.startsWith("GetClassById")) {
            return {
              status: 200,
              headers: { "content-type": "application/json" },
              body: Buffer.from(
                JSON.stringify({
                  data: {
                    classesById: {
                      id: "6c3941000000000000000001",
                      name: classId,
                      slots: [
                        {
                          _id: "SLOT_14_LIVE",
                          index: 13,
                          summary:
                            sc.httpFallback === "match" ? "<p>SUMMARY_A</p>" : "<p>Stale LMS text</p>",
                        },
                      ],
                    },
                  },
                })
              ),
            };
          }
          return {
            status: 200,
            headers: { "content-type": "application/json" },
            body: Buffer.from(JSON.stringify({ data: {} })),
          };
        });
      }

      try {
        (bm as any).getPage = async () => slotPage;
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
            readbackQueries++;
            if (sc.inPageReadback === "http-500") {
              return route.fulfill({ status: 500, headers, json: { errors: [{ message: "readback 500" }] } });
            }
            const clsName = sc.inPageReadback === "wrong-class" ? "VT-C4K-OTHER" : classId;
            const summaryVal =
              sc.inPageReadback === "mismatch" ? "<p>Old summary</p>" : "<p>SUMMARY_A</p>";
            const slots =
              sc.inPageReadback === "duplicate-slot14"
                ? [
                    { _id: "SLOT_14_LIVE", index: 13, summary: "<p>SUMMARY_A</p>" },
                    { _id: "SLOT_14_DUP", index: 13, summary: "<p>SUMMARY_A</p>" },
                  ]
                : [{ _id: "SLOT_14_LIVE", index: 13, summary: summaryVal }];
            return route.fulfill({
              status: 200,
              headers,
              json: {
                data: {
                  classesById: {
                    id: "6c3941000000000000000001",
                    name: clsName,
                    slots,
                  },
                },
              },
            });
          }
          return route.fulfill({
            status: 200,
            headers,
            json: { data: { updateSlotComment: sc.ack } },
          });
        });

        await slotPage.goto("about:blank");
        await slotPage.setContent(buildSummaryMockHtml(180, sc.payloadMode ?? "payload"));

        const r = await uploadRoute.POST(
          makeLocalReq("http://127.0.0.1:3000/api/spck/session14-eval/upload-lms", {
            classId,
            uploadClassSummary: true,
            classSummaryHtml: orig.summaryHtml,
            skipUnapproved: true,
          })
        );
        const o = await r.json();
        const dbAfter = session14ClassSummaryRepo.findOne(classId)!;

        assert.ok(readbackQueries >= 1, `[${sc.name}] must issue fresh GetClassById readback`);
        if (sc.httpFallback && sc.httpFallback !== "none") {
          assert.ok(httpFallbackQueries >= 1, `[${sc.name}] must fall back to lmsHttpClient readback`);
        }
        if (sc.expectVerified) {
          assert.equal(o.success, true, `[${sc.name}] expected VERIFIED, got error=${o.error}`);
          assert.equal(o.uploadResult?.classSummaryStatus, "VERIFIED");
          assert.equal(dbAfter.status, "VERIFIED");
        } else {
          assert.equal(o.success, false, `[${sc.name}] MUST fail-closed, never VERIFIED`);
          assert.equal(o.uploadResult?.classSummaryStatus, "FAILED");
          assert.equal(dbAfter.status, "FAILED");
          assert.ok(
            String(o.uploadResult?.classSummaryError || o.error || "").includes("[Read-after-Write]"),
            `[${sc.name}] error must identify [Read-after-Write]`
          );
        }
        console.log(
          `  [PASS] readback/${sc.name} -> status=${o.uploadResult?.classSummaryStatus} inPageReads=${readbackQueries} httpReads=${httpFallbackQueries}`
        );
      } finally {
        setLmsHttpTransportForTest(null);
        setLmsBootstrapHandlerForTest(null);
        await slotPage.close();
      }
    }

    // =========================================================================
    // PART 3: L05 Polish — Tab B Edit at Clear Boundary & Right After Backspace
    // =========================================================================
    console.log("\n[PART 3] L05 Polish — Tab B edit before clear boundary & right after Backspace...");

    // 3a) Tab B edits while editor is being clicked/focused (right BEFORE Backspace) -> 0 clears, 0 mutations!
    {
      const classId = "VT-C4K-V41L05A";
      const orig = session14ClassSummaryRepo.saveTeacherDraft({
        classId,
        title: "",
        bodyText: "SUMMARY_A",
        summaryHtml: "<p>SUMMARY_A</p>",
        approve: true,
        expectedVersion: 0,
      });

      const slotPage = await browser.newPage();
      const events: Array<{ op: string; summary: unknown }> = [];
      let savedOnLms = "<p>Old summary</p>";
      let tabBEdited = false;

      // Trigger Tab B edit during the click/focus wait right BEFORE Backspace
      const origWaitForTimeout = slotPage.waitForTimeout.bind(slotPage);
      (slotPage as any).waitForTimeout = async (ms: number) => {
        if (ms === 200 && !tabBEdited) {
          tabBEdited = true;
          session14ClassSummaryRepo.saveTeacherDraft({
            classId,
            title: "",
            bodyText: "SUMMARY_B",
            summaryHtml: "<p>SUMMARY_B</p>",
            approve: true,
            expectedVersion: 1,
          });
        }
        return origWaitForTimeout(ms);
      };

      try {
        (bm as any).getPage = async () => slotPage;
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
          const text = obj.variables?.summary ?? obj.variables?.payload?.summary;
          events.push({ op: String(obj.operationName || ""), summary: text });
          if (typeof text === "string") savedOnLms = text;
          return route.fulfill({
            status: 200,
            headers,
            json: { data: { updateSlotComment: { id: "SLOT_14_OK", summary: savedOnLms } } },
          });
        });

        await slotPage.goto("about:blank");
        await slotPage.setContent(buildSummaryMockHtml(120, "flat"));

        const r = await uploadRoute.POST(
          makeLocalReq("http://127.0.0.1:3000/api/spck/session14-eval/upload-lms", {
            classId,
            uploadClassSummary: true,
            classSummaryHtml: orig.summaryHtml,
            skipUnapproved: true,
          })
        );
        const o = await r.json();
        await origWaitForTimeout(350);

        const editorHtmlAfter = await slotPage.locator("#summary-body .ql-editor").innerHTML();
        const dbAfter = session14ClassSummaryRepo.findOne(classId)!;

        assert.equal(tabBEdited, true, "[L05-3a] Tab B edit hook must have fired before Backspace");
        assert.equal(o.success, false, "[L05-3a] upload must fail on concurrent drift");
        assert.equal(o.uploadResult?.classSummaryStatus, "FAILED");
        assert.equal(
          events.length,
          0,
          `[L05-3a] MUST emit 0 GraphQL/autosave mutations when Tab B edits before clear: ${JSON.stringify(events)}`
        );
        assert.ok(
          editorHtmlAfter.includes("Old summary"),
          `[L05-3a] Editor MUST NOT have been cleared before pin check: "${editorHtmlAfter}"`
        );
        assert.equal(savedOnLms, "<p>Old summary</p>", "[L05-3a] LMS saved text must remain intact");
        assert.deepEqual(
          [dbAfter.draftVersion, dbAfter.status, dbAfter.bodyText],
          [2, "APPROVED", "SUMMARY_B"],
          "[L05-3a] DB must preserve Tab B v2 APPROVED SUMMARY_B"
        );
        console.log("  [PASS] L05-3a: Tab B edit before Backspace aborts with 0 clears & 0 autosave mutations.");
      } finally {
        await slotPage.close();
      }
    }

    // 3b) Tab B edits right AFTER Backspace (during the 180ms settle window) -> restores original editor HTML so LMS never saves empty!
    {
      const classId = "VT-C4K-V41L05B";
      const orig = session14ClassSummaryRepo.saveTeacherDraft({
        classId,
        title: "",
        bodyText: "SUMMARY_A",
        summaryHtml: "<p>SUMMARY_A</p>",
        approve: true,
        expectedVersion: 0,
      });

      const slotPage = await browser.newPage();
      const events: Array<{ op: string; summary: unknown }> = [];
      let savedOnLms = "<p>Old summary</p>";
      let tabBEditedAfterBackspace = false;

      const origWaitForTimeout = slotPage.waitForTimeout.bind(slotPage);
      (slotPage as any).waitForTimeout = async (ms: number) => {
        if (ms === 180 && !tabBEditedAfterBackspace) {
          tabBEditedAfterBackspace = true;
          session14ClassSummaryRepo.saveTeacherDraft({
            classId,
            title: "",
            bodyText: "SUMMARY_B",
            summaryHtml: "<p>SUMMARY_B</p>",
            approve: true,
            expectedVersion: 1,
          });
        }
        return origWaitForTimeout(ms);
      };

      try {
        (bm as any).getPage = async () => slotPage;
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
          const text = obj.variables?.summary ?? obj.variables?.payload?.summary;
          events.push({ op: String(obj.operationName || ""), summary: text });
          if (typeof text === "string") savedOnLms = text;
          return route.fulfill({
            status: 200,
            headers,
            json: { data: { updateSlotComment: { id: "SLOT_14_OK", summary: savedOnLms } } },
          });
        });

        await slotPage.goto("about:blank");
        await slotPage.setContent(buildSummaryMockHtml(320, "flat"));

        const r = await uploadRoute.POST(
          makeLocalReq("http://127.0.0.1:3000/api/spck/session14-eval/upload-lms", {
            classId,
            uploadClassSummary: true,
            classSummaryHtml: orig.summaryHtml,
            skipUnapproved: true,
          })
        );
        const o = await r.json();
        // Wait past debounce window (320ms) to prove LMS never received an empty clear autosave!
        await origWaitForTimeout(500);

        const editorHtmlAfter = await slotPage.locator("#summary-body .ql-editor").innerHTML();
        const dbAfter = session14ClassSummaryRepo.findOne(classId)!;

        assert.equal(tabBEditedAfterBackspace, true, "[L05-3b] Tab B post-Backspace edit hook must fire");
        assert.equal(o.success, false, "[L05-3b] upload must fail on concurrent drift");
        assert.equal(o.uploadResult?.classSummaryStatus, "FAILED");
        assert.equal(
          events.some((e) => String(e.summary || "").trim() === "" || String(e.summary || "").trim() === "<br>"),
          false,
          `[L05-3b] MUST NOT persist an empty summary autosave to LMS: ${JSON.stringify(events)}`
        );
        assert.ok(
          editorHtmlAfter.includes("Old summary"),
          `[L05-3b] Editor HTML must be restored to original content: "${editorHtmlAfter}"`
        );
        assert.ok(
          savedOnLms.includes("Old summary"),
          `[L05-3b] LMS live summary must remain intact (never blanked): "${savedOnLms}"`
        );
        assert.deepEqual(
          [dbAfter.draftVersion, dbAfter.status, dbAfter.bodyText],
          [2, "APPROVED", "SUMMARY_B"],
          "[L05-3b] DB must preserve Tab B v2 APPROVED SUMMARY_B"
        );
        console.log(
          `  [PASS] L05-3b: Tab B edit right after Backspace rolls back editor & preserves LMS summary ("${savedOnLms}").`
        );
      } finally {
        await slotPage.close();
      }
    }

    // =========================================================================
    // PART 4: P2.2 · L04 — Real 2-Tab Chromium Playwright E2E of Step 3 Combo
    // =========================================================================
    console.log("\n[PART 4] P2.2 · L04 — Real 2-tab Chromium Playwright E2E for Step 3 Combo flow...");
    // Use PTB class code (SPCK-exempt) so 0 unrelated SPCK-folder warnings exist:
    // Control 4c MUST be green success, proving 4a/4b turn amber STRICTLY due to classSummaryConflict!
    const uiClassId = "VT-C4K-PTB41";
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
    const resetComboSummary = (text = "Summary A v1") => {
      db.prepare("DELETE FROM spck_session14_class_summaries WHERE classId=?").run(uiClassId);
      return session14ClassSummaryRepo.saveTeacherDraft({
        classId: uiClassId,
        title: "",
        bodyText: text,
        summaryHtml: `<p>${text}</p>`,
        expectedVersion: 0,
      });
    };

    type UiCallLog = [string, string, number | string | undefined, number, number | undefined];

    const attachUiRoutes = async (
      tabLabel: string,
      page: import("playwright").Page,
      calls: UiCallLog[],
      uploadHandler?: (z: any) => Promise<{ status: number; body: Record<string, any> }>
    ) => {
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
            calls.push([tabLabel, z.action, z.expectedVersion, resp.status, data.classSummary?.draftVersion]);
            return reply(data, resp.status);
          }
          if (z?.action === "approve") {
            calls.push([tabLabel, "approve", z.studentIds?.length, 200, undefined]);
            return reply({
              classId: uiClassId,
              records: [mkRec(uiClassId, 2)],
              approvedIds: z.studentIds,
            });
          }
          if (u.pathname.endsWith("/upload-lms") && uploadHandler) {
            const res = await uploadHandler(z);
            calls.push([
              tabLabel,
              "upload",
              res.body.uploadResult?.classSummaryStatus,
              res.status,
              res.body.classSummary?.draftVersion,
            ]);
            return reply(res.body, res.status);
          }
          if (
            u.pathname.startsWith("/api/teaching-projects/") ||
            u.pathname.startsWith("/api/report-card")
          ) {
            return reply({
              success: true,
              updatedCount: 1,
              record: { draftVersion: 1 },
              matchedStudentCount: 1,
              skippedStudentCount: 0,
            });
          }
        }
        return reply();
      });
    };

    const origUploadApproved = Session14EvalUploader.uploadApprovedEvaluations;
    try {
      // 4a) Real 2-Tab Step 3 Combo (`verified-other`): Tab A starts Step 3 combo, LMS verifies A (v1->v2),
      //     real Tab B loads v2 & edits/saves "Tab B newer draft" (v2->v3) BEFORE Tab A's /upload-lms returns!
      {
        resetComboSummary("Summary A v1");
        const calls: UiCallLog[] = [];
        const tabA = await browser.newPage({ viewport: { width: 1520, height: 970 } });
        const tabB = await browser.newPage({ viewport: { width: 1520, height: 970 } });
        tabA.setDefaultTimeout(5000);
        tabB.setDefaultTimeout(5000);
        tabA.on("dialog", (d) => d.accept());
        tabB.on("dialog", (d) => d.accept());

        let resolveAfterLmsVerify!: () => void;
        let releaseTabAUpload!: () => void;
        const lmsVerifiedPromise = new Promise<void>((r) => {
          resolveAfterLmsVerify = r;
        });
        const allowTabAResponse = new Promise<void>((r) => {
          releaseTabAUpload = r;
        });

        await attachUiRoutes("TabA", tabA, calls, async (z) => {
          Session14EvalUploader.uploadApprovedEvaluations = async () => {
            session14ClassSummaryRepo.markVerified(uiClassId, z.classSummaryHtml);
            resolveAfterLmsVerify();
            await allowTabAResponse;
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
          return {
            status: response.status,
            body: { ...body, records: [{ ...mkRec(uiClassId, 3), status: "VERIFIED" }] },
          };
        });
        await attachUiRoutes("TabB", tabB, calls);

        try {
          await tabA.goto(`${baseUrl}/final-project?classId=${uiClassId}&sessionNumber=14`, {
            waitUntil: "domcontentloaded",
          });
          const areaA = tabA.getByTestId("s14-class-summary-textarea");
          await areaA.waitFor();
          assert.equal(await areaA.inputValue(), "Summary A v1");

          // Tab A clicks Step 3 Combo submit (`handleMainStep3SubmitAll`)
          const step3BtnA = tabA.getByTestId("spck-main-step3-submit");
          await step3BtnA.click();
          await lmsVerifiedPromise;

          // Real Tab B opens the class (at v2 VERIFIED) and saves a newer draft (v2 -> v3 DRAFT)
          await tabB.goto(`${baseUrl}/final-project?classId=${uiClassId}&sessionNumber=14`, {
            waitUntil: "domcontentloaded",
          });
          const areaB = tabB.getByTestId("s14-class-summary-textarea");
          await areaB.waitFor();
          await areaB.fill("Tab B newer draft");
          await areaB.blur();
          await tabB.waitForTimeout(350);

          const tabBSave = calls.find((c) => c[0] === "TabB" && c[1] === "save_class_summary");
          assert.ok(tabBSave, "[P2.2 4a] Real Tab B must have saved its draft");
          assert.equal(tabBSave[2], 2, "[P2.2 4a] Tab B must save from v2");
          assert.equal(tabBSave[3], 200, "[P2.2 4a] Tab B save must succeed HTTP 200");
          assert.equal(tabBSave[4], 3, "[P2.2 4a] DB version must now be v3");

          // Release Tab A's /upload-lms response (which reads back v3 DRAFT "Tab B newer draft")
          releaseTabAUpload();
          await tabA.waitForTimeout(550);

          // 1) Step 3 banner MUST be amber warning (NEVER green success!)
          const amberBanner = tabA.locator("div.border-amber-800", { hasText: "LMS Cột 2" });
          assert.equal(
            await amberBanner.count(),
            1,
            "[P2.2 4a] Step 3 combo MUST show amber warning banner on concurrent summary conflict"
          );
          assert.equal(
            await tabA.locator("div.border-emerald-800", { hasText: "LMS Cột 2" }).count(),
            0,
            "[P2.2 4a] Step 3 combo MUST NOT show green success banner on concurrent summary conflict"
          );
          const bannerText = await amberBanner.first().innerText();
          assert.ok(
            bannerText.includes("Đã gửi bản trước lên LMS") &&
              bannerText.includes("phiên bản mới hơn (v3)") &&
              bannerText.includes("tab/phiên khác"),
            `[P2.2 4a] Step 3 banner must clearly distinguish prior upload vs newer server draft (v3): ${bannerText}`
          );
          assert.equal(
            bannerText.includes("LMS Cột 2 (Đánh giá + Summary)"),
            false,
            `[P2.2 4a] Step 3 banner must NOT claim current viewed Summary is cleanly verified: ${bannerText}`
          );

          // 2) Combo status card must NOT stamp "+ Summary ✓" over conflicted tab
          const bodyA = await tabA.locator("body").innerText();
          assert.equal(
            bodyA.includes("+ Summary ✓"),
            false,
            "[P2.2 4a] Step 3 combo card MUST NOT stamp '+ Summary ✓' on conflicted tab"
          );

          // 3) Tab A editor text stays at "Summary A v1" & version stays at v1 -> next edit gets HTTP 409
          assert.equal(
            await areaA.inputValue(),
            "Summary A v1",
            "[P2.2 4a] Tab A editor text must remain untouched"
          );
          await areaA.fill("Tab A stale edit after combo");
          await areaA.blur();
          await tabA.waitForTimeout(350);

          const tabASaves = calls.filter((c) => c[0] === "TabA" && c[1] === "save_class_summary");
          assert.ok(tabASaves.length >= 1, "[P2.2 4a] Tab A blur must attempt save");
          assert.equal(tabASaves[0][2], 1, "[P2.2 4a] Tab A MUST keep expectedVersion=1 (never adopt v3)");
          assert.equal(tabASaves[0][3], 409, "[P2.2 4a] Tab A stale save MUST return HTTP 409");

          // 4) Tab B's draft in SQLite is 100% intact
          const finalRow = session14ClassSummaryRepo.findOne(uiClassId)!;
          assert.equal(finalRow.draftVersion, 3);
          assert.equal(finalRow.status, "DRAFT");
          assert.equal(finalRow.bodyText, "Tab B newer draft");
          console.log(
            `  [PASS] 4a [2-tab Step 3 Combo verified-other]: amber warning surfaced, 0 green banner, Tab A kept v1 -> 409, Tab B v3 intact.`
          );
        } finally {
          await tabA.close();
          await tabB.close();
        }
      }

      // 4b) Real 2-Tab Step 3 Combo (`skipped-other`): BOTH Tab A & Tab B open at v1;
      //     Tab A starts Step 3 combo (summary SKIPPED), while Tab B saves v1->v2 mid-upload!
      {
        resetComboSummary("Summary A v1");
        const calls: UiCallLog[] = [];
        const tabA = await browser.newPage({ viewport: { width: 1520, height: 970 } });
        const tabB = await browser.newPage({ viewport: { width: 1520, height: 970 } });
        tabA.setDefaultTimeout(5000);
        tabB.setDefaultTimeout(5000);
        tabA.on("dialog", (d) => d.accept());
        tabB.on("dialog", (d) => d.accept());

        let resolveUploadEntered!: () => void;
        let releaseTabAUpload!: () => void;
        const uploadEnteredPromise = new Promise<void>((r) => {
          resolveUploadEntered = r;
        });
        const allowTabAResponse = new Promise<void>((r) => {
          releaseTabAUpload = r;
        });

        await attachUiRoutes("TabA", tabA, calls, async (z) => {
          Session14EvalUploader.uploadApprovedEvaluations = async () => {
            resolveUploadEntered();
            await allowTabAResponse;
            return {
              classId: uiClassId,
              totalRequested: 1,
              classSummaryStatus: "SKIPPED",
              classSummaryVerified: false,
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
          return {
            status: response.status,
            body: { ...body, records: [{ ...mkRec(uiClassId, 3), status: "VERIFIED" }] },
          };
        });
        await attachUiRoutes("TabB", tabB, calls);

        try {
          await Promise.all([
            tabA.goto(`${baseUrl}/final-project?classId=${uiClassId}&sessionNumber=14`, {
              waitUntil: "domcontentloaded",
            }),
            tabB.goto(`${baseUrl}/final-project?classId=${uiClassId}&sessionNumber=14`, {
              waitUntil: "domcontentloaded",
            }),
          ]);
          const areaA = tabA.getByTestId("s14-class-summary-textarea");
          const areaB = tabB.getByTestId("s14-class-summary-textarea");
          await Promise.all([areaA.waitFor(), areaB.waitFor()]);

          await tabA.getByTestId("spck-main-step3-submit").click();
          await uploadEnteredPromise;

          // Tab B saves v1 -> v2 while Tab A's Step 3 combo is in flight
          await areaB.fill("Tab B concurrent v2");
          await areaB.blur();
          await tabB.waitForTimeout(350);

          const tabBSave = calls.find((c) => c[0] === "TabB" && c[1] === "save_class_summary");
          assert.ok(tabBSave && tabBSave[2] === 1 && tabBSave[3] === 200 && tabBSave[4] === 2);

          releaseTabAUpload();
          await tabA.waitForTimeout(550);

          const amberBanner = tabA.locator("div.border-amber-800", { hasText: "LMS Cột 2" });
          assert.equal(await amberBanner.count(), 1, "[P2.2 4b] Step 3 combo MUST show amber warning");
          assert.equal(
            await tabA.locator("div.border-emerald-800", { hasText: "LMS Cột 2" }).count(),
            0,
            "[P2.2 4b] Step 3 combo MUST NOT show green success banner"
          );
          const bannerText = await amberBanner.first().innerText();
          assert.ok(
            bannerText.includes("phiên bản mới hơn (v2)") &&
              !bannerText.includes("Đã gửi bản trước lên LMS"),
            `[P2.2 4b] SKIPPED conflict banner must warn of v2 without falsely claiming upload: ${bannerText}`
          );

          await areaA.fill("Tab A stale edit skipped");
          await areaA.blur();
          await tabA.waitForTimeout(350);

          const tabASaves = calls.filter((c) => c[0] === "TabA" && c[1] === "save_class_summary");
          assert.ok(tabASaves.length >= 1 && tabASaves[0][2] === 1 && tabASaves[0][3] === 409);
          const finalRow = session14ClassSummaryRepo.findOne(uiClassId)!;
          assert.deepEqual(
            [finalRow.draftVersion, finalRow.status, finalRow.bodyText],
            [2, "DRAFT", "Tab B concurrent v2"]
          );
          console.log(
            `  [PASS] 4b [2-tab Step 3 Combo skipped-other]: amber warning surfaced, Tab A kept v1 -> 409, Tab B v2 intact.`
          );
        } finally {
          await tabA.close();
          await tabB.close();
        }
      }

      // 4c) Control — Single-tab clean Step 3 Combo (`verified`): green success banner + "+ Summary ✓" + v1->v2->v3
      {
        resetComboSummary("Summary A control");
        const calls: UiCallLog[] = [];
        const tabA = await browser.newPage({ viewport: { width: 1520, height: 970 } });
        tabA.setDefaultTimeout(5000);
        tabA.on("dialog", (d) => d.accept());

        await attachUiRoutes("TabA", tabA, calls, async (z) => {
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
          return {
            status: response.status,
            body: { ...body, records: [{ ...mkRec(uiClassId, 3), status: "VERIFIED" }] },
          };
        });

        try {
          await tabA.goto(`${baseUrl}/final-project?classId=${uiClassId}&sessionNumber=14`, {
            waitUntil: "domcontentloaded",
          });
          const areaA = tabA.getByTestId("s14-class-summary-textarea");
          await areaA.waitFor();

          await tabA.getByTestId("spck-main-step3-submit").click();
          await tabA.waitForTimeout(550);

          const greenBanner = tabA.locator("div.border-emerald-800", {
            hasText: "LMS Cột 2 (Đánh giá + Summary)",
          });
          assert.equal(await greenBanner.count(), 1, "[P2.2 4c] Control Step 3 combo must show green success banner");
          const bodyA = await tabA.locator("body").innerText();
          assert.ok(bodyA.includes("+ Summary ✓"), "[P2.2 4c] Control Step 3 combo must stamp '+ Summary ✓'");

          await areaA.fill("Summary A edit after clean combo");
          await areaA.blur();
          await tabA.waitForTimeout(350);

          const tabASaves = calls.filter((c) => c[0] === "TabA" && c[1] === "save_class_summary");
          assert.ok(tabASaves.length >= 1 && tabASaves[0][2] === 2 && tabASaves[0][3] === 200);
          const finalRow = session14ClassSummaryRepo.findOne(uiClassId)!;
          assert.deepEqual(
            [finalRow.draftVersion, finalRow.status, finalRow.bodyText],
            [3, "DRAFT", "Summary A edit after clean combo"]
          );
          console.log(
            `  [PASS] 4c [Single-tab Step 3 Combo control]: green banner + '+ Summary ✓', v1->v2->v3 HTTP 200.`
          );
        } finally {
          await tabA.close();
        }
      }
    } finally {
      Session14EvalUploader.uploadApprovedEvaluations = origUploadApproved;
    }

    console.log("\n✅ ALL v3.9.41 SESSION 14 SUMMARY REGRESSION TESTS (P1.2 · L06, L05 POLISH, P2.2 · L04) PASSED 100%!");
  } finally {
    setLmsHttpTransportForTest(null);
    setLmsBootstrapHandlerForTest(null);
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
