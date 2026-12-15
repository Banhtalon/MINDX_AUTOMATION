/**
 * Regression Test Suite — Audit v3.9.35 Remediation (v3.9.36):
 * - I02 (Selection scope parity for Session 14 eval & Teaching progress gating):
 *     * Exact selected active student IDs are snapshotted at click time and used consistently for
 *       button badge display, SPCK approval/upload, AND Session 14 eval approval/upload.
 *     * Unselected students without SPCK rows are NEVER sneaked into readyEvalIds or alreadyVerifiedEvalCount.
 *     * /api/teaching-projects/progress & /api/report-card are NEVER triggered by unselected VERIFIED
 *       students or when the attempted selected batch fails.
 *     * Positive controls (active-control, same-selection-control, none-selected, verified batch triggers Teaching).
 * - I03 (Session 14 class summary cross-class/same-class race & failed save 503):
 *     * Every save_class_summary / reset_class_summary request is tagged with (reqClassId, reqSessionNumber, seq).
 *     * Late responses after class switch (save-A-late, reset-A-late, A->B->A) or newer edits (same-class-late)
 *       are strictly discarded; stale rawHtml never overrides displayed summary text.
 *     * Failed save (503 / network error) keeps summary dirty and aborts BEFORE approve and upload-lms (0 calls).
 * - I16 (Inactive students isActive === 0):
 *     * Excluded from default selection, manual selection helpers, Step 3 candidate lists, and handleApproveAndUpload.
 *     * /api/spck/approve rejects isActive === 0 (HTTP 409 single/atomic with 0 DB writes; skipped/400 in isolated batch).
 * - I22 (Legacy approve payload omitting draftVersion):
 *     * Removes needsLegacySyncFromUpload loophole; requires valid integer draftVersion matching sessionDraft.
 *     * Rejects omitted/null/invalid/mismatched draftVersion with HTTP 409, 0 SQLite writes, 0 folder/status mutations
 *       (including VERIFIED S12 protection), while keeping legacy/correct HTTP 200 APPROVED.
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
const TEMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-audit-v3936-ui-approve-"));
const CFG_DIR = path.join(TEMP_DIR, "data", "config");
const SPCK_ROOT = path.join(TEMP_DIR, "data", "spck_root");
fs.mkdirSync(CFG_DIR, { recursive: true });
fs.mkdirSync(SPCK_ROOT, { recursive: true });

(process.env as Record<string, string>).NODE_ENV = "test";
process.env.MINDX_DB_PATH = path.join(TEMP_DIR, "data", "audit_v3936.db");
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
  const entryFile = path.join(outDir, "entry-v3936.tsx");
  const outFile = path.join(outDir, "bundle-v3936.js");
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
  const {
    calculateSha256,
    closeDb,
    getDb,
    session14EvalRepo,
    spckSessionRepo,
    spckUploadRepo,
    studentRepo,
  } = sqlite;
  const { buildEnrichedClassSpckRecords } = await import("../src/lib/spck/spck-list-helpers");
  const { POST: saveDraftPost } = await import("../src/app/api/spck/save-draft/route");
  const { POST: approvePost } = await import("../src/app/api/spck/approve/route");
  const s14Route = await import("../src/app/api/spck/session14-eval/route");

  const db = getDb();
  assert.equal(db.name, process.env.MINDX_DB_PATH);

  const seedStudent = (
    classId: string,
    studentId = "ST01",
    fullName?: string,
    isActive = 1
  ) => {
    studentRepo.upsert({
      classId,
      studentId,
      fullName: fullName || (studentId === "ST01" ? "Nguyễn An" : "Trần Bình"),
      isActive,
    });
    return { classId, studentId };
  };

  const makeFolder = (classId: string, name: string) => {
    const dir = path.join(SPCK_ROOT, classId, name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "thumb.png"), PNG_A);
    return dir;
  };

  const saveDraftDirect = (
    classId: string,
    sessionNumber: 12 | 13 | 14,
    studentId = "ST01",
    custom: Record<string, any> = {}
  ) => {
    const localFolderPath = custom.localFolderPath || makeFolder(classId, studentId);
    const res = spckSessionRepo.saveSessionDraft({
      ...seedStudent(classId, studentId),
      sessionNumber,
      localFolderPath,
      thumbnailPath: path.join(localFolderPath, "thumb.png"),
      projectTitle: `Stars ${studentId}`,
      isConfirmedByTeacher: 1,
      teacherComment: `Nhận xét buổi ${sessionNumber}`,
      relatedLinksJson: JSON.stringify([
        { name: "Demo", url: `https://example.org/work${sessionNumber}` },
      ]),
      ...custom,
    });
    assert.equal(res.success, true);
    return res.record;
  };

  console.log("=== [v3.9.36] AUDIT REMEDIATION SUITE: I02, I03, I16, I22 ===");

  // =========================================================================
  // PART 1: I22 — Legacy approve payload omitting / null / invalid draftVersion
  // =========================================================================
  {
    const modes = [
      "correct",
      "wrong-full",
      "wrong-null",
      "wrong-omitted",
      "wrong-other-folder",
      "wrong-omitted-files",
      "wrong-omitted-verified",
      "correct-content-omitted-version",
      "invalid-zero-version",
      "invalid-float-version",
    ] as const;

    for (const [idx, mode] of modes.entries()) {
      const c = `VT-C4K-I22-${idx + 1}`;
      saveDraftDirect(c, 12, "ST01");
      if (mode === "wrong-omitted-verified") {
        const ap = spckSessionRepo.approveSessionDraft(c, "ST01", 12);
        assert.equal(ap.success, true);
        spckUploadRepo.markVerified(
          c,
          "ST01",
          spckUploadRepo.findOne(c, "ST01")!.contentHash,
          12,
          "work12"
        );
      }
      if (mode === "wrong-other-folder") {
        const other14 = makeFolder(c, "other14");
        saveDraftDirect(c, 14, "ST01", {
          localFolderPath: other14,
          thumbnailPath: path.join(other14, "thumb.png"),
        });
      } else {
        saveDraftDirect(c, 14, "ST01");
      }

      const prior12 = spckSessionRepo.findOne(c, "ST01", 12)!;
      const src: any =
        mode === "correct" ||
        mode === "correct-content-omitted-version" ||
        mode === "invalid-zero-version" ||
        mode === "invalid-float-version"
          ? prior12
          : spckUploadRepo.findOne(c, "ST01")!;

      const item: any = {
        studentId: src.studentId,
        projectTitle: src.projectTitle,
        localFolderPath: src.localFolderPath,
        thumbnailPath: src.thumbnailPath,
        attachmentsJson: src.attachmentsJson,
        screenshotsJson: src.screenshotsJson,
        relatedLinksJson: src.relatedLinksJson,
        youtubeUrlsJson: src.youtubeUrlsJson,
        teacherComment: src.teacherComment,
        isConfirmedByTeacher: src.isConfirmedByTeacher,
        draftVersion: src.draftVersion,
        reviewedFileHashes: {
          [src.thumbnailPath]: calculateSha256(fs.readFileSync(src.thumbnailPath)),
        },
      };

      if (mode === "wrong-full") {
        item.draftVersion = prior12.draftVersion;
      } else if (mode === "wrong-null") {
        item.draftVersion = null;
      } else if (
        mode === "wrong-omitted" ||
        mode === "wrong-other-folder" ||
        mode === "wrong-omitted-files" ||
        mode === "wrong-omitted-verified" ||
        mode === "correct-content-omitted-version"
      ) {
        delete item.draftVersion;
      } else if (mode === "invalid-zero-version") {
        item.draftVersion = 0;
      } else if (mode === "invalid-float-version") {
        item.draftVersion = 1.5;
      }
      if (mode === "wrong-omitted-files") {
        delete item.reviewedFileHashes;
      }

      const chBefore = (db.prepare("SELECT total_changes() n").get() as { n: number }).n;
      const res = await approvePost(
        makeLocalReq("http://127.0.0.1:3000/api/spck/approve", {
          classId: c,
          sessionNumber: 12,
          studentIds: ["ST01"],
          reviewedItems: [item],
        })
      );
      const chAfter = (db.prepare("SELECT total_changes() n").get() as { n: number }).n;
      const after12 = spckSessionRepo.findOne(c, "ST01", 12)!;

      if (mode === "correct") {
        assert.equal(res.status, 200, `[I22-${mode}] expected 200`);
        assert.equal(after12.draftStatus, "APPROVED");
        assert.equal(after12.teacherComment, prior12.teacherComment);
      } else {
        assert.equal(res.status, 409, `[I22-${mode}] expected 409, got ${res.status}`);
        assert.equal(
          chAfter - chBefore,
          0,
          `[I22-${mode}] Rejected approve MUST perform 0 SQLite writes!`
        );
        assert.equal(after12.teacherComment, prior12.teacherComment);
        assert.equal(after12.draftStatus, prior12.draftStatus);
        assert.equal(after12.localFolderPath, prior12.localFolderPath);
        assert.equal(after12.relatedLinksJson, prior12.relatedLinksJson);
      }
    }
    console.log("  [PASS] PART 1: I22 Legacy Approve (10/10 modes, 0 SQLite writes on all rejects, VERIFIED protected)");
  }

  // =========================================================================
  // PART 2: I16 — /api/spck/approve rejects inactive students (isActive === 0)
  // =========================================================================
  {
    const c = "VT-C4K-I16-API";
    const d1 = saveDraftDirect(c, 12, "ST01");
    const d2 = saveDraftDirect(c, 12, "ST02");
    studentRepo.upsert({
      classId: c,
      studentId: "ST01",
      fullName: "Nguyễn An",
      isActive: 0,
    });

    const mkItem = (d: any) => ({
      studentId: d.studentId,
      draftVersion: d.draftVersion,
      localFolderPath: d.localFolderPath,
      isConfirmedByTeacher: 1,
      projectTitle: d.projectTitle,
      thumbnailPath: d.thumbnailPath,
      screenshotsJson: d.screenshotsJson,
      attachmentsJson: d.attachmentsJson,
      youtubeUrlsJson: d.youtubeUrlsJson,
      relatedLinksJson: d.relatedLinksJson,
      teacherComment: d.teacherComment,
      reviewedFileHashes: {
        [d.thumbnailPath]: calculateSha256(fs.readFileSync(d.thumbnailPath)),
      },
    });

    // 2a. Single inactive student (strict) -> HTTP 409 + 0 SQLite writes
    const ch0 = (db.prepare("SELECT total_changes() n").get() as { n: number }).n;
    const singleInactiveRes = await approvePost(
      makeLocalReq("http://127.0.0.1:3000/api/spck/approve", {
        classId: c,
        sessionNumber: 12,
        studentIds: ["ST01"],
        reviewedItems: [mkItem(d1)],
      })
    );
    const ch1 = (db.prepare("SELECT total_changes() n").get() as { n: number }).n;
    assert.equal(singleInactiveRes.status, 409, "[I16] Single inactive student approve must return 409!");
    assert.equal(ch1 - ch0, 0, "[I16] Rejected inactive approve must perform 0 SQLite writes!");
    assert.equal(spckSessionRepo.findOne(c, "ST01", 12)?.draftStatus, "WAITING_APPROVAL");

    // 2b. All-inactive isolated batch -> HTTP 400 + 0 SQLite writes
    const allInactiveIsoRes = await approvePost(
      makeLocalReq("http://127.0.0.1:3000/api/spck/approve", {
        classId: c,
        sessionNumber: 12,
        studentIds: ["ST01"],
        reviewedItems: [mkItem(d1)],
        isolatePerStudent: true,
      })
    );
    const ch2 = (db.prepare("SELECT total_changes() n").get() as { n: number }).n;
    assert.equal(allInactiveIsoRes.status, 400);
    assert.equal(ch2 - ch1, 0);

    // 2c. Mixed isolated batch [ST01 (inactive), ST02 (active)] -> 200, approves ONLY ST02, skips ST01!
    const mixedIsoRes = await approvePost(
      makeLocalReq("http://127.0.0.1:3000/api/spck/approve", {
        classId: c,
        sessionNumber: 12,
        studentIds: ["ST01", "ST02"],
        reviewedItems: [mkItem(d1), mkItem(d2)],
        isolatePerStudent: true,
      })
    );
    const mixedIsoJson = await mixedIsoRes.json();
    assert.equal(mixedIsoRes.status, 200);
    assert.deepEqual(mixedIsoJson.approvedStudentIds, ["ST02"]);
    assert.ok(
      (mixedIsoJson.skipped || []).some((s: any) => s.studentId === "ST01"),
      "[I16] ST01 must be listed in skipped!"
    );
    assert.equal(spckSessionRepo.findOne(c, "ST01", 12)?.draftStatus, "WAITING_APPROVAL");
    assert.equal(spckSessionRepo.findOne(c, "ST02", 12)?.draftStatus, "APPROVED");
    console.log("  [PASS] PART 2: I16 Approve API rejects isActive===0 (single 409 + isolated skip + 0 DB writes)");
  }

  // =========================================================================
  // PART 3 & PART 4: REAL Playwright Chromium E2E for I02, I16, and I03
  // =========================================================================
  const bundleCode = await buildFinalProjectBrowserBundle(TEMP_DIR);
  const htmlShell =
    '<!DOCTYPE html><html lang="vi"><head><meta charset="utf-8" /></head><body><div id="root"></div><script>window.process={env:{NODE_ENV:"production"}};</script><script src="/bundle.js"></script></body></html>';

  const server = http.createServer((req, res) => {
    const u = new URL(req.url || "/", "http://127.0.0.1");
    if (u.pathname === "/bundle.js") {
      res.writeHead(200, { "content-type": "application/javascript; charset=utf-8" });
      res.end(bundleCode);
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(htmlShell);
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  let browser: Awaited<ReturnType<typeof chromium.launch>> | null = null;
  try {
    const executablePath = resolveChromiumExecutable();
    browser = await chromium.launch({
      headless: true,
      ...(executablePath ? { executablePath } : {}),
    });

    // ----- PART 3: I02 + I16 Selection & Teaching Progress E2E -----
    const selModes = [
      "mixed",
      "same-selection-control",
      "inactive",
      "active-control",
      "none-selected",
      "mixed-inactive",
      "mixed-verified",
      "both-rows-verified",
      "selected-verified-succeeds",
    ] as const;

    for (const [idx, mode] of selModes.entries()) {
      const c = `VT-C4K-I02-${idx + 1}`;
      const b14 = [
        "mixed",
        "same-selection-control",
        "none-selected",
        "mixed-verified",
        "both-rows-verified",
        "selected-verified-succeeds",
      ].includes(mode);

      if (!b14) {
        saveDraftDirect(c, 12, "ST01");
        saveDraftDirect(c, 13, "ST01");
      }
      if (mode === "mixed-inactive") {
        saveDraftDirect(c, 12, "ST02");
        saveDraftDirect(c, 13, "ST02");
      }
      if (mode === "inactive" || mode === "mixed-inactive") {
        studentRepo.upsert({
          classId: c,
          studentId: "ST01",
          fullName: "Nguyễn An",
          isActive: 0,
        });
      }
      if (b14) {
        saveDraftDirect(c, 14, "ST01");
        if (mode === "same-selection-control" || mode === "both-rows-verified") {
          saveDraftDirect(c, 14, "ST02");
        }
        for (const sid of ["ST01", "ST02"]) {
          const v = session14EvalRepo.saveDraft({
            ...seedStudent(c, sid),
            learnedFromMindx: `Con học tốt ${sid}`,
            suggestionsFromMindx: "Tiếp tục rèn luyện",
            futureDirection: "Chuyển khóa tiếp theo",
            demoScores: {
              algorithm: 1.5,
              creativity: 0.75,
              communication: 0.5,
              problemSolving: 0.5,
              computerSkills: 1,
            },
          });
          assert.equal(v.success, true);
          const prepared = session14EvalRepo.saveDraft({
            classId: c,
            studentId: sid,
            learnedFromMindx: `Điểm Demo: ${v.record.demoTotalScore} điểm\nĐiểm Năng lực: ${v.record.competencyTotalScore} điểm\nCon học tốt ${sid}`,
          });
          assert.equal(prepared.success, true);
          if ((mode === "mixed-verified" || mode === "both-rows-verified") && sid === "ST02") {
            const ap = session14EvalRepo.approveDraft(c, sid);
            assert.equal(ap.success, true);
            assert.equal(session14EvalRepo.markVerified(c, sid, ap.record.contentHash).status, "VERIFIED");
          }
        }
      }

      const students = studentRepo.findByClass(c, false);
      const targets: string[] = [];
      const evalTargets: string[] = [];
      const teachingCalls: string[] = [];

      const page = await browser.newPage({ viewport: { width: 1520, height: 970 } });
      page.on("dialog", (d) => d.accept());
      await page.route("**/*", async (route) => {
        const req = route.request();
        const u = new URL(req.url());
        if (u.origin !== baseUrl) return route.abort();
        if (u.pathname === "/final-project" || u.pathname === "/bundle.js") {
          return route.continue();
        }
        if (u.pathname === "/api/spck/list") {
          const slot = Number(u.searchParams.get("sessionNumber") || 13) as 12 | 13 | 14;
          return route.fulfill({
            json: {
              success: true,
              selectedClassId: c,
              classes: [{ classId: c, className: c, currentSessionNumber: b14 ? 14 : 13 }],
              selectedSessionNumber: slot,
              records: buildEnrichedClassSpckRecords(c, slot),
              students,
            },
          });
        }
        if (u.pathname === "/api/spck/session14-eval") {
          const method = req.method();
          const body = method === "GET" ? undefined : req.postDataJSON();
          const handler = method === "GET" ? s14Route.GET : s14Route.POST;
          const resp = await handler(makeLocalReq(req.url(), body, method));
          return route.fulfill({ status: resp.status, json: await resp.json() });
        }
        if (u.pathname === "/api/spck/save-draft" || u.pathname === "/api/spck/approve") {
          const payload = req.postDataJSON();
          const resp = await (u.pathname.endsWith("approve") ? approvePost : saveDraftPost)(
            makeLocalReq(`http://127.0.0.1:3000${u.pathname}`, payload)
          );
          return route.fulfill({ status: resp.status, json: await resp.json() });
        }
        if (u.pathname === "/api/spck/upload-lms") {
          const payload = req.postDataJSON();
          targets.push(...(payload.studentIds || []));
          if (mode === "selected-verified-succeeds") {
            return route.fulfill({
              status: 200,
              json: {
                success: true,
                uploadResult: {
                  classId: c,
                  verifiedCount: payload.studentIds.length,
                  failedCount: 0,
                  results: payload.studentIds.map((sid: string) => ({
                    studentId: sid,
                    status: "VERIFIED",
                  })),
                },
                records: buildEnrichedClassSpckRecords(c, 14),
              },
            });
          }
          return route.fulfill({ status: 503, json: { success: false, error: "Offline stub" } });
        }
        if (u.pathname === "/api/spck/session14-eval/upload-lms") {
          const payload = req.postDataJSON();
          evalTargets.push(...(payload.studentIds || []));
          if (mode === "selected-verified-succeeds") {
            return route.fulfill({
              status: 200,
              json: {
                success: true,
                verifiedCount: payload.studentIds.length,
                verifiedStudentIds: payload.studentIds,
                failedCount: 0,
                retryStudentIds: [],
                records: [],
              },
            });
          }
          return route.fulfill({ status: 503, json: { success: false, error: "Offline stub" } });
        }
        if (u.pathname.startsWith("/api/teaching-projects/") || u.pathname.startsWith("/api/report-card")) {
          teachingCalls.push(u.pathname);
          return route.fulfill({ status: 200, json: { success: true } });
        }
        return route.fulfill({ status: 200, json: { success: false } });
      });

      await page.goto(`${baseUrl}/final-project?classId=${c}&sessionNumber=${b14 ? 14 : 13}`, {
        waitUntil: "domcontentloaded",
      });
      await page
        .waitForFunction(() => document.body.innerText.includes("Nguyễn An"), null, {
          timeout: 5000,
        })
        .catch(() => {});
      if (!b14) {
        await page.getByRole("button", { name: "Buổi 12", exact: true }).first().click({ timeout: 4000 });
        await page.waitForTimeout(350);
      } else {
        await page.waitForTimeout(350);
      }

      const boxes = page.locator('input[title^="Chọn học viên này"]');
      if (b14 && (await boxes.count())) {
        await page.getByRole("button", { name: "Bỏ chọn", exact: true }).first().click({ timeout: 3000 });
        if (mode !== "none-selected") {
          await boxes.first().check({ timeout: 3000 });
        }
      }

      const step3Btn = page.getByTestId("spck-main-step3-submit");
      const enabled = await step3Btn.isEnabled({ timeout: 3000 });
      if (enabled) {
        await step3Btn.click({ timeout: 3000 });
        for (let j = 0; j < 25 && !(b14 ? evalTargets.length : targets.length); j++) {
          await page.waitForTimeout(100);
        }
        await page.waitForTimeout(250);
      }

      const b14Approved = b14
        ? students
            .filter((x) => session14EvalRepo.findOne(c, x.studentId)?.status === "APPROVED")
            .map((x) => x.studentId)
        : [];
      const after12St01 = spckSessionRepo.findOne(c, "ST01", 12);

      if (mode === "inactive") {
        assert.equal(enabled, false, "[I16-inactive] Step 3 must be disabled when only student is inactive!");
        assert.deepEqual(targets, []);
        assert.notEqual(after12St01?.draftStatus, "APPROVED");
      } else if (mode === "mixed-inactive") {
        assert.equal(enabled, true);
        assert.deepEqual(targets, ["ST02"], "[I16-mixed-inactive] Must submit ONLY active ST02!");
        assert.notEqual(after12St01?.draftStatus, "APPROVED");
        assert.equal(spckSessionRepo.findOne(c, "ST02", 12)?.draftStatus, "APPROVED");
      } else if (mode === "active-control") {
        assert.equal(enabled, true);
        assert.deepEqual(targets, ["ST01"]);
        assert.equal(after12St01?.draftStatus, "APPROVED");
      } else if (mode === "none-selected") {
        assert.equal(enabled, false);
        assert.deepEqual(targets, []);
        assert.deepEqual(evalTargets, []);
      } else if (mode === "selected-verified-succeeds") {
        assert.deepEqual(targets, ["ST01"]);
        assert.deepEqual(evalTargets, ["ST01"]);
        assert.ok(
          teachingCalls.some((p) => p.includes("/api/teaching-projects/progress")),
          "[I02-control] Verified selected batch must still push Teaching progress!"
        );
      } else {
        assert.deepEqual(targets, ["ST01"], `[I02-${mode}] SPCK targets must be ['ST01']`);
        assert.deepEqual(evalTargets, ["ST01"], `[I02-${mode}] Eval targets must be ['ST01']`);
        assert.deepEqual(b14Approved, ["ST01"], `[I02-${mode}] B14 approved must be ['ST01']`);
        assert.deepEqual(
          teachingCalls,
          [],
          `[I02-${mode}] Failed selected batch must NEVER fire Teaching progress or report-card!`
        );
      }
      await page.close();
    }
    console.log("  [PASS] PART 3: I02 + I16 Chromium E2E (9/9 modes including mixed, mixed-verified, inactive, mixed-inactive, positive control)");

    // ----- PART 4: I03 Class Summary Race & Failed Save 503 E2E -----
    const a = "VT-C4K-JSA01";
    const b = "VT-C4K-JSA02";
    const mkStu = (id: string) => ({
      classId: id,
      studentId: id === a ? "ST01" : "ST02",
      fullName: id === a ? "An" : "Binh",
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
      learnedFromMindx: "Good",
      suggestionsFromMindx: "Keep it up",
      futureDirection: "Next course",
      status: v === 1 ? "WAITING_APPROVAL" : "APPROVED",
      draftVersion: v,
    });
    const mkSum = (id: string, s: string) => ({
      classId: id,
      bodyText: s,
      summaryHtml: `<p>${s}</p>`,
    });

    const uiModes = [
      "clean",
      "save-A-late",
      "reset-A-late",
      "same-class-late",
      "save-failed",
      "switch-A-B-A-late",
    ] as const;

    for (const mode of uiModes) {
      const p = await browser.newPage({ viewport: { width: 1520, height: 970 } });
      p.setDefaultTimeout(5000);
      p.on("dialog", (d) => d.accept());

      let release!: () => void;
      let started!: () => void;
      const wait = new Promise<void>((resolve) => {
        release = resolve;
      });
      const start = new Promise<void>((resolve) => {
        started = resolve;
      });
      const posts: Array<{
        path: string;
        classId: string;
        action?: string;
        summary?: string;
      }> = [];

      await p.route("**/*", async (route) => {
        const r = route.request();
        const u = new URL(r.url());
        const c = u.searchParams.get("classId") || a;
        if (u.origin !== baseUrl) return route.abort();
        if (u.pathname === "/final-project" || u.pathname === "/bundle.js") {
          return route.continue();
        }
        const reply = (data: Record<string, any> = {}, status = 200) =>
          route.fulfill({ json: { success: status === 200, ...data }, status });
        if (u.pathname === "/api/spck/list") {
          return reply({
            selectedClassId: c,
            classes: [a, b].map((id) => ({
              classId: id,
              className: id,
              currentSessionNumber: 14,
            })),
            selectedSessionNumber: 14,
            records: [],
            students: [mkStu(c)],
          });
        }
        if (u.pathname === "/api/spck/session14-eval" && r.method() === "GET") {
          return reply({
            classId: c,
            records: [mkRec(c)],
            classSummary: mkSum(c, `Summary ${c}`),
          });
        }
        if (r.method() === "POST") {
          const z = r.postDataJSON();
          const id = z.classId;
          posts.push({
            path: u.pathname.split("/").pop() || "",
            classId: id,
            action: z.action,
            summary: z.classSummaryHtml || z.bodyText,
          });
          if (["save_class_summary", "reset_class_summary"].includes(z.action)) {
            if (mode === "save-failed") {
              return reply({ error: "Save failed" }, 503);
            }
            if (posts.length === 1 && mode !== "clean") {
              started();
              await wait;
            }
            return reply({
              classId: id,
              classSummary: mkSum(id, z.bodyText || `Reset ${id}`),
            });
          }
          if (z.action === "approve") {
            return reply({ classId: id, records: [mkRec(id, 2)], approvedIds: z.studentIds });
          }
          if (u.pathname.endsWith("/upload-lms")) {
            return reply({ error: "Observed offline" }, 503);
          }
        }
        return reply();
      });

      try {
        await p.goto(`${baseUrl}/final-project?classId=${a}&sessionNumber=14`, {
          waitUntil: "domcontentloaded",
        });
        const area = p.getByTestId("s14-class-summary-textarea");
        await area.waitFor();

        if (mode === "reset-A-late") {
          await p.getByRole("button", { name: /Tạo lại mẫu/ }).click();
        }
        if (
          mode === "save-A-late" ||
          mode === "same-class-late" ||
          mode === "save-failed" ||
          mode === "switch-A-B-A-late"
        ) {
          await area.fill(`Edited ${a}`);
          await area.blur();
        }
        if (mode.includes("late")) {
          await Promise.race([
            start,
            new Promise((_, reject) =>
              setTimeout(() => reject(new Error(`${mode}: first save did not start`)), 5000).unref()
            ),
          ]);
        }
        if (mode === "same-class-late") {
          await area.fill(`Last ${a}`);
          await area.blur();
          await p.waitForTimeout(120);
        }
        if (mode === "clean" || mode.includes("-A-")) {
          await p.locator("select").first().selectOption(b);
          await p.waitForFunction(
            (id) =>
              (document.querySelector("[data-testid=s14-class-summary-textarea]") as HTMLTextAreaElement | null)
                ?.value === `Summary ${id}`,
            b
          );
        }
        if (mode === "switch-A-B-A-late") {
          await p.locator("select").first().selectOption(a);
          await p.waitForFunction(
            (id) =>
              (document.querySelector("[data-testid=s14-class-summary-textarea]") as HTMLTextAreaElement | null)
                ?.value === `Summary ${id}`,
            a
          );
        }

        release();
        await p.waitForTimeout(180);
        await p.getByTestId("spck-advanced-tools-toggle").click();
        await p.getByTestId("s14-manual-parts-toggle").click();
        const shown = await area.inputValue();
        await p.getByRole("button", { name: /Duyệt & Đẩy Đánh Giá Buổi 14 Lên LMS/ }).click();
        await p.waitForTimeout(250);

        const uploadPosts = posts.filter((x) => x.path === "upload-lms");
        const approvePosts = posts.filter((x) => x.action === "approve");

        if (mode === "save-failed") {
          assert.equal(approvePosts.length, 0, "[I03-save-failed] MUST NOT call approve after 503 save failure!");
          assert.equal(uploadPosts.length, 0, "[I03-save-failed] MUST NOT call upload-lms after 503 save failure!");
        } else {
          const expected =
            mode === "same-class-late"
              ? `Last ${a}`
              : mode === "switch-A-B-A-late"
              ? `Summary ${a}`
              : `Summary ${b}`;
          assert.equal(shown, expected, `[I03-${mode}] textarea shown mismatch`);
          assert.equal(uploadPosts.length, 1, `[I03-${mode}] expected 1 upload-lms post`);
          assert.ok(
            String(uploadPosts[0].summary || "").includes(expected),
            `[I03-${mode}] upload-lms sent stale summary: ${uploadPosts[0].summary}`
          );
        }
      } finally {
        release();
        await p.close();
      }
    }
    console.log("  [PASS] PART 4: I03 Class Summary Race & 503 Stop Chromium E2E (6/6 modes)");
  } finally {
    if (browser) await browser.close();
    server.close();
    closeDb();
  }

  console.log("\n✅ ALL v3.9.36 AUDIT REMEDIATION CHECKS (I02, I03, I16, I22) PASSED 100%!");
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
