/**
 * Regression Test Suite — Audit v3.9.34 Remediation (v3.9.35):
 * - H04 (`H04a`, `H04b`, cross-class, missing session, same & different versions):
 *     * `buildRowFromDbRecord` & `hydrateRowsFromDb` preserve record's own `sessionNumber`/`activeSessionNumber`
 *       as `sourceSessionNumber` instead of blindly stamping `targetSess`.
 *     * `loadClassData` strictly validates `data.selectedClassId`, `data.selectedSessionNumber`, and EVERY
 *       record's `classId` / `sessionNumber` / `activeSessionNumber` BEFORE mutating UI state/rows.
 *     * Any mismatch (even on HTTP 200) shows a clear Vietnamese error banner, keeps previous screen/rows
 *       untouched, sets `isSessionLoadLocked === true`, disables all write controls, and guarantees 0 writes.
 * - H06 (`/api/spck/approve` fail-closed `reviewedFileHashes`):
 *     * Omitted (`undefined`), `null`, `{}`, partial, or invalid `reviewedFileHashes` MUST return HTTP 409
 *       with 0 SQLite writes whenever ANY non-default student file (`thumbnailPath`, `screenshots`, `attachments`)
 *       is present (whether modified in-place or untouched).
 *     * Preserves MindX built-in default logo (`default-spck-thumbnail.png`) exemption when no other student files exist.
 *     * Preserves HTTP 400 + 0 SQLite writes when files are missing on disk and `reviewedFileHashes` is omitted
 *       (`FAILED-APPROVE-WRITES` / `F03` ordering).
 * - H07 (Complete per-row & workflow write locking when `isSessionLoadLocked === true`):
 *     * `isSessionLoadLocked` flows from `page.tsx` -> `StudentTable.tsx` -> `StudentRow.tsx`.
 *     * Disables `🔄 Dùng tài nguyên mới nhất` AND all other per-row write buttons/inputs/checkboxes/selects
 *       when locked after 503 / offline / H04 mismatch.
 *     * Early `isSessionLoadLocked` guard in `handleSyncLatestResources` and all other workflow write handlers
 *       guarantees 0 write requests until reload succeeds; clean recovery unlocks and allows writes again.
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
const TEMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-audit-v3935-ui-approve-"));
const CFG_DIR = path.join(TEMP_DIR, "data", "config");
const SPCK_ROOT = path.join(TEMP_DIR, "data", "spck_root");
fs.mkdirSync(CFG_DIR, { recursive: true });
fs.mkdirSync(SPCK_ROOT, { recursive: true });

(process.env as Record<string, string>).NODE_ENV = "test";
process.env.MINDX_DB_PATH = path.join(TEMP_DIR, "data", "audit_v3935.db");
process.env.MINDX_CONFIG_DIR = CFG_DIR;
process.env.ALLOWED_LOCAL_DIRS = TEMP_DIR;
process.env.MINDX_ALLOWED_EXTRA_PATHS = TEMP_DIR;
process.env.MINDX_DISABLE_PORTAL_TUNNEL = "1";
process.env.GEMINI_API_KEY = "OFFLINE_TEST_ONLY";

const PNG_A = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64"
);
const PNG_B = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
  "base64"
);
const DEFAULT_LOGO_PATH = path.join(CFG_DIR, "default-spck-thumbnail.png");
fs.writeFileSync(DEFAULT_LOGO_PATH, PNG_A);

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
  const entryFile = path.join(outDir, "entry-v3935.tsx");
  const outFile = path.join(outDir, "bundle-v3935.js");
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
  const anchor = '\n  return (\n    <div className="space-y-6">';
  const exposure =
    '\n  (window as any).__v3935Qa = { workflow, persistRowDraft, handleApproveAndUpload, handleReloadConflictRow, handleImportYoutubeProducts, selectedClassId, selectedSessionNumber, loadedClassId, loadedSessionNumber, classLoadError, rows };\n';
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
    plugins: [
      {
        name: "expose-v3935-qa",
        setup(b) {
          b.onLoad({ filter: /[\\/]src[\\/]app[\\/]final-project[\\/]page\.tsx$/ }, (args) => ({
            contents: fs.readFileSync(args.path, "utf8").replace(anchor, exposure + anchor),
            loader: "tsx",
          }));
        },
      },
      createTsconfigAliasPlugin(),
    ],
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
  const { calculateSha256, closeDb, getDb, spckSessionRepo, studentRepo } = sqlite;
  const { buildEnrichedClassSpckRecords } = await import("../src/lib/spck/spck-list-helpers");
  const uiHelpers = await import("../src/lib/spck/spck-ui-helpers");
  const { POST: saveDraftPost } = await import("../src/app/api/spck/save-draft/route");
  const { POST: approvePost } = await import("../src/app/api/spck/approve/route");

  const db = getDb();
  assert.equal(db.name, process.env.MINDX_DB_PATH);

  const seedStudent = (classId: string, studentId = "ST01", fullName = "Nguyễn An") => {
    studentRepo.upsert({ classId, studentId, fullName, isActive: 1 });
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
    folderName: string,
    custom: Record<string, any> = {},
    studentId = "ST01",
    fullName = "Nguyễn An"
  ) => {
    const localFolderPath = makeFolder(classId, folderName);
    const res = spckSessionRepo.saveSessionDraft({
      ...seedStudent(classId, studentId, fullName),
      sessionNumber,
      localFolderPath,
      thumbnailPath: path.join(localFolderPath, "thumb.png"),
      projectTitle: `Stars ${folderName}`,
      isConfirmedByTeacher: 1,
      teacherComment: `Nhận xét ${folderName}`,
      ...custom,
    });
    assert.equal(res.success, true);
    return res.record;
  };

  console.log("=== [v3.9.35] AUDIT REMEDIATION SUITE: H04, H06, H07 ===");

  // =========================================================================
  // PART 1: H04 Pure Helpers (buildRowFromDbRecord + validateSpckListResponseScope)
  // =========================================================================
  {
    const c = "VT-C4K-H04-PURE";
    saveDraftDirect(c, 13, "An", { teacherComment: "Nhận xét buổi 13" });
    const enriched13 = buildEnrichedClassSpckRecords(c, 13);
    assert.equal(enriched13.length, 1);
    assert.equal((enriched13[0] as any).sessionNumber, 13);

    // Passing a Session 13 record with targetSess=12 MUST preserve sourceSessionNumber=13
    const rowBuilt = uiHelpers.buildRowFromDbRecord(
      enriched13[0] as any,
      studentRepo.findOne("ST01", c),
      12
    );
    assert.equal(
      rowBuilt.sourceSessionNumber,
      13,
      "[H04] buildRowFromDbRecord must preserve rec.sessionNumber=13 instead of stamping targetSess=12!"
    );
    assert.equal(rowBuilt.sourceClassId, c);

    // Also test activeSessionNumber fallback when sessionNumber is absent
    const recWithActiveOnly: any = { ...enriched13[0], activeSessionNumber: 13 };
    delete recWithActiveOnly.sessionNumber;
    const rowBuiltActive = uiHelpers.buildRowFromDbRecord(
      recWithActiveOnly,
      studentRepo.findOne("ST01", c),
      12
    );
    assert.equal(
      rowBuiltActive.sourceSessionNumber,
      13,
      "[H04] buildRowFromDbRecord must preserve rec.activeSessionNumber=13!"
    );

    // validateSpckListResponseScope checks
    const okScope = uiHelpers.validateSpckListResponseScope({
      data: {
        selectedClassId: c,
        selectedSessionNumber: 13,
        records: enriched13,
      },
      explicitClassId: c,
      explicitSessionNumber: 13,
    });
    assert.equal(okScope.valid, true);
    assert.equal(okScope.resolvedClassId, c);
    assert.equal(okScope.resolvedSessionNumber, 13);

    // H04a: requested 12, server returns selectedSessionNumber: 13
    const h04aScope = uiHelpers.validateSpckListResponseScope({
      data: {
        selectedClassId: c,
        selectedSessionNumber: 13,
        records: enriched13,
      },
      explicitClassId: c,
      explicitSessionNumber: 12,
    });
    assert.equal(h04aScope.valid, false, "[H04a] Must reject selectedSessionNumber=13 when 12 requested!");

    // Missing selectedSessionNumber when explicit session requested
    const missingSessScope = uiHelpers.validateSpckListResponseScope({
      data: {
        selectedClassId: c,
        records: [],
      },
      explicitClassId: c,
      explicitSessionNumber: 12,
    });
    assert.equal(
      missingSessScope.valid,
      false,
      "[H04a] Must reject missing selectedSessionNumber when explicit session requested!"
    );

    // H04b: requested 12, server says selectedSessionNumber: 12, but record has sessionNumber: 13
    const h04bScope = uiHelpers.validateSpckListResponseScope({
      data: {
        selectedClassId: c,
        selectedSessionNumber: 12,
        records: enriched13,
      },
      explicitClassId: c,
      explicitSessionNumber: 12,
    });
    assert.equal(
      h04bScope.valid,
      false,
      "[H04b] Must reject records with sessionNumber=13 when selectedSessionNumber=12!"
    );

    // H04b via activeSessionNumber on record
    const h04bActiveScope = uiHelpers.validateSpckListResponseScope({
      data: {
        selectedClassId: c,
        selectedSessionNumber: 12,
        records: [recWithActiveOnly],
      },
      explicitClassId: c,
      explicitSessionNumber: 12,
    });
    assert.equal(
      h04bActiveScope.valid,
      false,
      "[H04b] Must reject records with activeSessionNumber=13 when 12 requested!"
    );

    // Wrong classId at top-level or record-level
    const wrongClassTop = uiHelpers.validateSpckListResponseScope({
      data: {
        selectedClassId: "VT-C4K-OTHER",
        selectedSessionNumber: 12,
        records: [],
      },
      explicitClassId: c,
      explicitSessionNumber: 12,
    });
    assert.equal(wrongClassTop.valid, false, "[H04] Must reject mismatched selectedClassId!");

    const wrongClassRec = uiHelpers.validateSpckListResponseScope({
      data: {
        selectedClassId: c,
        selectedSessionNumber: 13,
        records: [{ ...enriched13[0], classId: "VT-C4K-OTHER" }],
      },
      explicitClassId: c,
      explicitSessionNumber: 13,
    });
    assert.equal(wrongClassRec.valid, false, "[H04] Must reject mismatched record.classId!");

    // Brand-new empty DB initial load (no explicit class/session) -> valid
    const emptyInitScope = uiHelpers.validateSpckListResponseScope({
      data: {
        selectedClassId: "",
        classes: [],
        records: [],
      },
      fallbackSessionNumber: 13,
    });
    assert.equal(emptyInitScope.valid, true);
    console.log("  [PASS] PART 1: H04 Pure Helpers (buildRowFromDbRecord + validateSpckListResponseScope)");
  }

  // =========================================================================
  // PART 2: H06 Fail-Closed /api/spck/approve (omitted / null / {} / partial / ordering / default logo)
  // =========================================================================
  {
    const cH06 = "VT-C4K-H06-API";
    const d0 = saveDraftDirect(cH06, 14, "An");
    const mainPy = path.join(d0.localFolderPath, "main.py");
    const shot1 = path.join(d0.localFolderPath, "shot1.png");
    fs.writeFileSync(mainPy, "print(1)");
    fs.writeFileSync(shot1, PNG_A);
    spckSessionRepo.saveSessionDraft({
      classId: cH06,
      studentId: "ST01",
      sessionNumber: 14,
      screenshotsJson: JSON.stringify([shot1]),
      attachmentsJson: JSON.stringify([mainPy]),
    });
    const freshDraft = spckSessionRepo.findOne(cH06, "ST01", 14)!;
    const baseRevItem = {
      studentId: "ST01",
      draftVersion: freshDraft.draftVersion,
      localFolderPath: freshDraft.localFolderPath,
      isConfirmedByTeacher: 1,
      projectTitle: freshDraft.projectTitle,
      thumbnailPath: freshDraft.thumbnailPath,
      screenshotsJson: freshDraft.screenshotsJson,
      attachmentsJson: freshDraft.attachmentsJson,
      youtubeUrlsJson: freshDraft.youtubeUrlsJson,
      relatedLinksJson: freshDraft.relatedLinksJson,
      teacherComment: freshDraft.teacherComment,
    };

    const changes0 = (db.prepare("SELECT total_changes() n").get() as { n: number }).n;

    // 2a. Unmodified files with OMITTED reviewedFileHashes -> MUST return 409, 0 SQLite writes
    const omittedUnmodified = await approvePost(
      makeLocalReq("http://127.0.0.1:3000/api/spck/approve", {
        classId: cH06,
        sessionNumber: 14,
        studentIds: ["ST01"],
        reviewedItems: [baseRevItem],
      })
    );
    assert.equal(omittedUnmodified.status, 409, "[H06] Omitted reviewedFileHashes on valid non-default files MUST fail 409!");

    // 2b. Exact H06 probe: modify main.py from print(1) to print(2), omit reviewedFileHashes -> 409, 0 writes
    fs.writeFileSync(mainPy, "print(2)");
    const omittedTampered = await approvePost(
      makeLocalReq("http://127.0.0.1:3000/api/spck/approve", {
        classId: cH06,
        sessionNumber: 14,
        studentIds: ["ST01"],
        reviewedItems: [baseRevItem],
      })
    );
    assert.equal(omittedTampered.status, 409, "[H06] Modified main.py + omitted reviewedFileHashes MUST fail 409!");

    // 2c. Explicit undefined / null / {} / missing screenshot / missing attachment -> all 409
    for (const [label, hashes] of [
      ["null", null],
      ["empty-obj", {}],
      ["array", []],
      [
        "missing-screenshot",
        {
          [freshDraft.thumbnailPath]: calculateSha256(fs.readFileSync(freshDraft.thumbnailPath)),
          [mainPy]: calculateSha256(fs.readFileSync(mainPy)),
        },
      ],
      [
        "missing-attachment",
        {
          [freshDraft.thumbnailPath]: calculateSha256(fs.readFileSync(freshDraft.thumbnailPath)),
          [shot1]: calculateSha256(fs.readFileSync(shot1)),
        },
      ],
    ] as const) {
      const r = await approvePost(
        makeLocalReq("http://127.0.0.1:3000/api/spck/approve", {
          classId: cH06,
          sessionNumber: 14,
          studentIds: ["ST01"],
          reviewedItems: [{ ...baseRevItem, reviewedFileHashes: hashes }],
        })
      );
      assert.equal(r.status, 409, `[H06-${label}] Expected 409, got ${r.status}`);
    }

    const changesAfter409s = (db.prepare("SELECT total_changes() n").get() as { n: number }).n;
    assert.equal(
      changesAfter409s - changes0,
      0,
      "[H06] All rejected 409 approve requests MUST execute 0 SQLite writes!"
    );
    assert.equal(spckSessionRepo.findOne(cH06, "ST01", 14)?.draftStatus, "WAITING_APPROVAL");

    // 2d. Full valid live SHA-256 hashes -> HTTP 200 APPROVED
    const validResp = await approvePost(
      makeLocalReq("http://127.0.0.1:3000/api/spck/approve", {
        classId: cH06,
        sessionNumber: 14,
        studentIds: ["ST01"],
        reviewedItems: [
          {
            ...baseRevItem,
            reviewedFileHashes: {
              [freshDraft.thumbnailPath]: calculateSha256(fs.readFileSync(freshDraft.thumbnailPath)),
              [shot1]: calculateSha256(fs.readFileSync(shot1)),
              [mainPy]: calculateSha256(fs.readFileSync(mainPy)),
            },
          },
        ],
      })
    );
    assert.equal(validResp.status, 200, "[H06] Full matching reviewedFileHashes must approve 200!");
    assert.equal(spckSessionRepo.findOne(cH06, "ST01", 14)?.draftStatus, "APPROVED");

    // 2e. MindX default logo ONLY + omitted reviewedFileHashes -> HTTP 200 (exemption preserved!)
    const cDefOnly = "VT-C4K-H06-DEFLOGO";
    const dDef = saveDraftDirect(cDefOnly, 14, "LogoOnly", {
      thumbnailPath: DEFAULT_LOGO_PATH,
      screenshotsJson: "[]",
      attachmentsJson: "[]",
    });
    const defOmittedResp = await approvePost(
      makeLocalReq("http://127.0.0.1:3000/api/spck/approve", {
        classId: cDefOnly,
        sessionNumber: 14,
        studentIds: ["ST01"],
        reviewedItems: [
          {
            studentId: "ST01",
            draftVersion: dDef.draftVersion,
            localFolderPath: dDef.localFolderPath,
            isConfirmedByTeacher: 1,
            projectTitle: dDef.projectTitle,
            thumbnailPath: DEFAULT_LOGO_PATH,
            screenshotsJson: "[]",
            attachmentsJson: "[]",
            youtubeUrlsJson: "[]",
            relatedLinksJson: "[]",
            teacherComment: dDef.teacherComment,
          },
        ],
      })
    );
    assert.equal(
      defOmittedResp.status,
      200,
      "[H06] MindX default logo with 0 other student files MUST still approve 200 when reviewedFileHashes omitted!"
    );

    // 2f. MindX default logo + non-default attachment + omitted reviewedFileHashes -> HTTP 409, 0 writes
    const cDefPlusAtt = "VT-C4K-H06-DEFATT";
    const dDefAtt = saveDraftDirect(cDefPlusAtt, 14, "LogoPlusPy", {
      thumbnailPath: DEFAULT_LOGO_PATH,
      screenshotsJson: "[]",
    });
    const py2 = path.join(dDefAtt.localFolderPath, "code.py");
    fs.writeFileSync(py2, "print('ok')");
    spckSessionRepo.saveSessionDraft({
      classId: cDefPlusAtt,
      studentId: "ST01",
      sessionNumber: 14,
      attachmentsJson: JSON.stringify([py2]),
    });
    const freshDefAtt = spckSessionRepo.findOne(cDefPlusAtt, "ST01", 14)!;
    const chDefAtt0 = (db.prepare("SELECT total_changes() n").get() as { n: number }).n;
    const defAttResp = await approvePost(
      makeLocalReq("http://127.0.0.1:3000/api/spck/approve", {
        classId: cDefPlusAtt,
        sessionNumber: 14,
        studentIds: ["ST01"],
        reviewedItems: [
          {
            studentId: "ST01",
            draftVersion: freshDefAtt.draftVersion,
            localFolderPath: freshDefAtt.localFolderPath,
            isConfirmedByTeacher: 1,
            projectTitle: freshDefAtt.projectTitle,
            thumbnailPath: DEFAULT_LOGO_PATH,
            screenshotsJson: "[]",
            attachmentsJson: freshDefAtt.attachmentsJson,
            youtubeUrlsJson: "[]",
            relatedLinksJson: "[]",
            teacherComment: freshDefAtt.teacherComment,
          },
        ],
      })
    );
    const chDefAtt1 = (db.prepare("SELECT total_changes() n").get() as { n: number }).n;
    assert.equal(defAttResp.status, 409, "[H06] Default logo + student attachment without hashes MUST fail 409!");
    assert.equal(chDefAtt1 - chDefAtt0, 0);

    // 2g. Missing file + omitted reviewedFileHashes -> HTTP 400 + 0 writes (FAILED-APPROVE-WRITES ordering!)
    const cMiss = "VT-C4K-H06-MISSING";
    const dMiss = saveDraftDirect(cMiss, 12, "MissingFile");
    const missingPy = path.join(dMiss.localFolderPath, "missing.py");
    const updatedMiss = spckSessionRepo.saveSessionDraft({
      classId: cMiss,
      studentId: "ST01",
      sessionNumber: 12,
      attachmentsJson: JSON.stringify([missingPy]),
    }).record;
    const chMiss0 = (db.prepare("SELECT total_changes() n").get() as { n: number }).n;
    const missResp = await approvePost(
      makeLocalReq("http://127.0.0.1:3000/api/spck/approve", {
        classId: cMiss,
        sessionNumber: 12,
        studentIds: ["ST01"],
        reviewedItems: [updatedMiss],
      })
    );
    const chMiss1 = (db.prepare("SELECT total_changes() n").get() as { n: number }).n;
    assert.equal(missResp.status, 400, "[H06] Missing file with omitted reviewedFileHashes must preserve HTTP 400!");
    assert.equal(chMiss1 - chMiss0, 0);

    // 2h. Spoofing "MISSING" sentinel hash for missing file -> HTTP 409 + 0 writes
    const spoofResp = await approvePost(
      makeLocalReq("http://127.0.0.1:3000/api/spck/approve", {
        classId: cMiss,
        sessionNumber: 12,
        studentIds: ["ST01"],
        reviewedItems: [
          {
            ...updatedMiss,
            reviewedFileHashes: {
              [updatedMiss.thumbnailPath]: calculateSha256(fs.readFileSync(updatedMiss.thumbnailPath)),
              [missingPy]: "MISSING",
            },
          },
        ],
      })
    );
    assert.equal(spoofResp.status, 409, "[H06] Spoofing 'MISSING' hash sentinel MUST be rejected with 409!");

    console.log("  [PASS] PART 2: H06 Approve API (omitted/null/{}/partial/spoof -> 409 + 0 writes; default logo -> 200; missing file -> 400)");
  }

  // =========================================================================
  // PART 3: REAL Playwright Chromium E2E — H04a, H04b, H04-diffver, H04-wrong-class, H07-503, H07-offline, H07-recover
  // =========================================================================
  {
    const bundleCode = await buildFinalProjectBrowserBundle(TEMP_DIR);
    const htmlShell = `<!DOCTYPE html><html lang="vi"><head><meta charset="utf-8" /></head><body><div id="root"></div><script>window.process={env:{NODE_ENV:"production"}};</script><script src="/bundle.js"></script></body></html>`;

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

      const modes = [
        "H04a",
        "H04b",
        "H04a-diffver",
        "H04b-diffver",
        "H04-wrong-class",
        "H07-503",
        "H07-offline",
        "H07-503-recover",
      ] as const;

      for (const [idx, mode] of modes.entries()) {
        const c = `VT-C4K-V3935-${idx + 1}`;
        for (const n of [12, 13, 14] as const) {
          saveDraftDirect(
            c,
            n,
            "Nguyễn An",
            {
              teacherComment: `Nhận xét buổi ${n}`,
              relatedLinksJson: JSON.stringify([
                { name: "Demo", url: `https://example.org/work${n}` },
              ]),
            },
            "ST01",
            "Nguyễn An"
          );
        }
        if (mode === "H04a-diffver" || mode === "H04b-diffver") {
          spckSessionRepo.saveSessionDraft({
            classId: c,
            studentId: "ST01",
            sessionNumber: 12,
            teacherComment: "Nhận xét mới nhất buổi 12 (v+1)",
            updateSharedPool: false,
          });
        }

        const before12 = spckSessionRepo.findOne(c, "ST01", 12)!;
        const before13 = spckSessionRepo.findOne(c, "ST01", 13)!;
        const students = studentRepo.findByClass(c, false);
        const trace: string[] = [];
        let s12Calls = 0;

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
            if (slot === 12) {
              s12Calls++;
              if (
                (mode === "H07-503" || mode === "H07-offline" || mode === "H07-503-recover") &&
                s12Calls === 1
              ) {
                trace.push(`list 12 ${mode}`);
                if (mode === "H07-offline") return route.abort("failed");
                return route.fulfill({
                  status: 503,
                  json: { success: false, error: "Temporarily unavailable" },
                });
              }
              if (mode === "H04a" || mode === "H04a-diffver") {
                trace.push("list 12 200-wrong-meta-and-rows");
                return route.fulfill({
                  json: {
                    success: true,
                    selectedClassId: c,
                    classes: [{ classId: c, className: c, currentSessionNumber: 13 }],
                    selectedSessionNumber: 13,
                    records: buildEnrichedClassSpckRecords(c, 13).map((x) => ({
                      ...x,
                      hasNewerSharedResources: true,
                    })),
                    students,
                  },
                });
              }
              if (mode === "H04b" || mode === "H04b-diffver") {
                trace.push("list 12 200-wrong-rows-only");
                return route.fulfill({
                  json: {
                    success: true,
                    selectedClassId: c,
                    classes: [{ classId: c, className: c, currentSessionNumber: 13 }],
                    selectedSessionNumber: 12,
                    records: buildEnrichedClassSpckRecords(c, 13).map((x) => ({
                      ...x,
                      hasNewerSharedResources: true,
                    })),
                    students,
                  },
                });
              }
              if (mode === "H04-wrong-class") {
                trace.push("list 12 200-wrong-class");
                return route.fulfill({
                  json: {
                    success: true,
                    selectedClassId: "VT-C4K-OTHER-CLASS",
                    classes: [{ classId: c, className: c, currentSessionNumber: 13 }],
                    selectedSessionNumber: 12,
                    records: buildEnrichedClassSpckRecords(c, 12).map((x) => ({
                      ...x,
                      classId: "VT-C4K-OTHER-CLASS",
                      hasNewerSharedResources: true,
                    })),
                    students,
                  },
                });
              }
            }
            trace.push(`list ${slot} 200`);
            return route.fulfill({
              json: {
                success: true,
                selectedClassId: c,
                classes: [{ classId: c, className: c, currentSessionNumber: 13 }],
                selectedSessionNumber: slot,
                records: buildEnrichedClassSpckRecords(c, slot).map((x) => ({
                  ...x,
                  hasNewerSharedResources: true,
                })),
                students,
              },
            });
          }
          if (u.pathname === "/api/spck/save-draft" || u.pathname === "/api/spck/approve") {
            const payload = req.postDataJSON();
            const resp = await (u.pathname.endsWith("approve") ? approvePost : saveDraftPost)(
              makeLocalReq(`http://127.0.0.1:3000${u.pathname}`, payload)
            );
            const json = await resp.json();
            trace.push(`${u.pathname.split("/").pop()} ${payload.sessionNumber} ${resp.status}`);
            return route.fulfill({ status: resp.status, json });
          }
          if (u.pathname.startsWith("/api/") && req.method() !== "GET") {
            trace.push(`write-api ${req.method()} ${u.pathname}`);
            return route.fulfill({ status: 500, json: { success: false, error: "must not call" } });
          }
          return route.fulfill({ json: { success: true } });
        });

        await page.goto(`${baseUrl}/final-project`, { waitUntil: "domcontentloaded" });
        const session12Btn = page.getByRole("button", { name: /^Buổi 12/ });
        await session12Btn.waitFor({ timeout: 10000 });
        await page.waitForFunction(
          () => (window as any).__v3935Qa?.loadedSessionNumber === 13,
          null,
          { timeout: 10000 }
        );

        // Switch from Session 13 -> Session 12 (triggers H04 mismatch or H07 503/offline)
        await session12Btn.click();
        await page.waitForFunction(
          () => Boolean((window as any).__v3935Qa?.classLoadError),
          null,
          { timeout: 10000 }
        );

        const qaState = await page.evaluate(() => {
          const qa = (window as any).__v3935Qa;
          return {
            selectedSessionNumber: qa.selectedSessionNumber,
            loadedSessionNumber: qa.loadedSessionNumber,
            classLoadError: qa.classLoadError,
            isSessionLoadLocked: qa.workflow.isSessionLoadLocked,
            rowComment: qa.rows[0]?.teacherComment,
            rowSourceSession: qa.rows[0]?.sourceSessionNumber,
          };
        });
        assert.equal(qaState.isSessionLoadLocked, true, `[${mode}] isSessionLoadLocked MUST be true!`);
        assert.equal(
          qaState.selectedSessionNumber,
          13,
          `[${mode}] selectedSessionNumber MUST remain 13 (not silently switched to 12)!`
        );
        assert.equal(
          qaState.rowComment,
          "Nhận xét buổi 13",
          `[${mode}] Previous Session 13 row must remain intact on screen!`
        );

        // Verify Step 1/2/3 & substitute toggle buttons disabled (and bottom Step 3 duplicate removed)
        const headerStep1 = page.locator('[data-testid="spck-main-step1-sync"]');
        const headerStep3 = page.locator('[data-testid="spck-main-step3-submit"]');
        const subToggleBtn = page.locator('[data-testid="spck-toggle-substitute-btn"]');
        assert.equal(await headerStep1.isEnabled(), false, `[${mode}] headerStep1 MUST be disabled!`);
        assert.equal(await headerStep3.isEnabled(), false, `[${mode}] headerStep3 MUST be disabled!`);
        assert.equal(
          await page.locator('[data-testid="spck-submitbar-step3-submit"]').count(),
          0,
          `[${mode}] Duplicate bottom spck-submitbar-step3-submit must be removed!`
        );
        assert.equal(await subToggleBtn.isEnabled(), false, `[${mode}] spck-toggle-substitute-btn MUST be disabled!`);

        // Expand "Chi tiết" (read-only) and verify per-row write buttons/inputs are ALL disabled!
        const expandBtn = page.getByRole("button", { name: /^Chi tiết/ }).first();
        await expandBtn.click({ timeout: 3000 });
        const syncLatestBtn = page.getByRole("button", { name: /Dùng tài nguyên mới nhất/ }).first();
        assert.equal(
          await syncLatestBtn.isVisible(),
          true,
          `[${mode}] 'Dùng tài nguyên mới nhất' button should be visible inside Chi tiết`
        );
        assert.equal(
          await syncLatestBtn.isEnabled(),
          false,
          `[${mode}] 'Dùng tài nguyên mới nhất' MUST be disabled when isSessionLoadLocked=true!`
        );

        const refreshRowBtn = page.getByRole("button", { name: /Làm mới trọn gói/ }).first();
        if (await refreshRowBtn.isVisible()) {
          assert.equal(
            await refreshRowBtn.isEnabled(),
            false,
            `[${mode}] 'Làm mới trọn gói' MUST be disabled when locked!`
          );
        }

        // Also programmatically invoke ALL workflow & secondary write handlers while locked -> MUST trigger 0 write API calls!
        await page.evaluate(async () => {
          const qa = (window as any).__v3935Qa;
          const r0 = qa.rows[0];
          await qa.workflow.handleSyncLatestResources(r0, { skipApprovalConfirm: true });
          await qa.workflow.handleUploadToGoogleDrive(["ST01"], { skipApprovalConfirm: true });
          await qa.workflow.handleDeployWebToGithubPages(["ST01"], { skipApprovalConfirm: true });
          await qa.workflow.handleCaptureAppScreenshots(["ST01"], { skipApprovalConfirm: true });
          await qa.workflow.handleSyncDriveThumbnails(["ST01"], { skipApprovalConfirm: true });
          await qa.workflow.handleGenerateAiComments();
          await qa.workflow.handleApproveAndUpload(["ST01"], true, 12);
          await qa.workflow.handleApproveAndUpload(["ST01"], true, 13);
          await qa.workflow.handleRefreshSingleStudentAllInOne("ST01");
          await qa.workflow.handleRestorePortalBackup("ST01");
          await qa.workflow.handleMainStep1Sync();
          await qa.workflow.handleMainStep2Ai();
          await qa.workflow.handleMainStep3SubmitAll(["ST01"]);
          await qa.workflow.handleToggleSubstituteMode(true);
          await qa.workflow.handleStartStudentPortal();
          await qa.workflow.handleTogglePortalAutoDrive(false);
          await qa.workflow.handleCreateDemoScoringSheet(true);
          await qa.workflow.handleImportYoutubeProducts({ skipApprovalConfirm: true });
          await qa.workflow.handleSelectGxGamesStudio("studio-1");
          await qa.workflow.handleLogoutGxGames();
          await qa.workflow.handlePersistSession14ClassSummary("Attempted summary");
          await qa.workflow.handleResetSession14ClassSummary();
          await qa.persistRowDraft(r0, { teacherComment: "Attempted write while locked" }, 12);
          await qa.persistRowDraft(r0, { teacherComment: "Attempted write while locked" }, 13);
        });
        await page.waitForTimeout(250);

        const writeCallsWhileLocked = trace.filter(
          (t) =>
            t.startsWith("save-draft") ||
            t.startsWith("approve") ||
            t.startsWith("write-api")
        );
        assert.deepEqual(
          writeCallsWhileLocked,
          [],
          `[${mode}] Expected 0 write requests while locked, got ${JSON.stringify(trace)}`
        );

        // Verify SQLite drafts for BOTH Session 12 and Session 13 are 100% untouched!
        const after12 = spckSessionRepo.findOne(c, "ST01", 12)!;
        const after13 = spckSessionRepo.findOne(c, "ST01", 13)!;
        assert.equal(after12.teacherComment, before12.teacherComment, `[${mode}] Session 12 comment corrupted!`);
        assert.equal(after12.draftStatus, before12.draftStatus, `[${mode}] Session 12 status corrupted!`);
        assert.equal(after13.teacherComment, before13.teacherComment, `[${mode}] Session 13 comment corrupted!`);

        // Recovery test for H07-503-recover: click Buổi 12 again -> succeeds, unlocks, and syncLatestBtn works!
        if (mode === "H07-503-recover") {
          await session12Btn.click();
          await page.waitForFunction(
            () => {
              const qa = (window as any).__v3935Qa;
              return (
                qa?.selectedSessionNumber === 12 &&
                qa?.loadedSessionNumber === 12 &&
                !qa?.classLoadError &&
                qa?.workflow?.isSessionLoadLocked === false
              );
            },
            null,
            { timeout: 10000 }
          );
          assert.equal(await headerStep1.isEnabled(), true, "[H07-503-recover] headerStep1 must unlock after recovery!");
          assert.equal(await headerStep3.isEnabled(), true, "[H07-503-recover] headerStep3 must unlock after recovery!");
          assert.equal(await subToggleBtn.isEnabled(), true, "[H07-503-recover] substitute toggle must unlock after recovery!");
          assert.equal(
            await syncLatestBtn.isEnabled(),
            true,
            "[H07-503-recover] 'Dùng tài nguyên mới nhất' must unlock after recovery!"
          );
          await syncLatestBtn.click({ timeout: 3000 });
          await page.waitForTimeout(350);
          assert.ok(
            trace.includes("save-draft 12 200"),
            `[H07-503-recover] Expected 'save-draft 12 200' after recovery, got ${JSON.stringify(trace)}`
          );
        }

        await page.close();
      }
      console.log(
        "  [PASS] PART 3: CHROMIUM-E2E (H04a, H04b, H04a-diffver, H04b-diffver, H04-wrong-class, H07-503, H07-offline, H07-503-recover)"
      );

      // =========================================================================
      // PART 4: [P2-H07-SECONDARY-WRITES] SubmitBar Teaching Push, ToolsDrawer, Portal Start/AutoDrive vs Stop, Session14Panel
      // =========================================================================
      {
        const cSec = "VT-C4K-V3935-SEC";
        for (const n of [12, 13, 14] as const) {
          saveDraftDirect(
            cSec,
            n,
            "Nguyễn An",
            {
              teacherComment: `Nhận xét buổi ${n}`,
              relatedLinksJson: JSON.stringify([
                { name: "Demo", url: `https://example.org/sec${n}` },
              ]),
            },
            "ST01",
            "Nguyễn An"
          );
        }
        // Mark Session 13 VERIFIED so SubmitBar renders s6-push-teaching-progress-btn!
        const app13 = spckSessionRepo.approveSessionDraft(cSec, "ST01", 13);
        assert.equal(app13.success, true);
        sqlite.spckUploadRepo.markVerified(
          cSec,
          "ST01",
          app13.record.approvedContentHash,
          13,
          "LMS-WORK-SEC-13"
        );
        const studentsSec = studentRepo.findByClass(cSec, false);

        // 4a. Session 13 VERIFIED + 503 lock -> SubmitBar Teaching Push + ToolsDrawer + Portal Start/AutoDrive disabled, 0 POST writes;
        //     and when portal is open, Stop Portal ("Đóng Cổng Thu Bài") stays UNLOCKED and works!
        {
          const secTrace: string[] = [];
          let portalIsRunningMock = false;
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
              if (slot === 12) {
                secTrace.push("list 12 503");
                return route.fulfill({
                  status: 503,
                  json: { success: false, error: "Temporarily unavailable" },
                });
              }
              secTrace.push(`list ${slot} 200`);
              return route.fulfill({
                json: {
                  success: true,
                  selectedClassId: cSec,
                  classes: [{ classId: cSec, className: cSec, currentSessionNumber: 13 }],
                  selectedSessionNumber: slot,
                  records: buildEnrichedClassSpckRecords(cSec, slot),
                  students: studentsSec,
                },
              });
            }
            if (u.pathname === "/api/spck/student-portal" && req.method() === "GET") {
              return route.fulfill({
                json: {
                  success: true,
                  portalStatus: {
                    isRunning: portalIsRunningMock,
                    classId: cSec,
                    sessionNumber: 13,
                    stateVersion: portalIsRunningMock ? 2 : 1,
                    autoUploadDrive: true,
                    localUrl: "http://127.0.0.1:4100/p/tok",
                    submissions: [],
                  },
                },
              });
            }
            if (u.pathname === "/api/spck/student-portal" && req.method() === "POST") {
              const body = req.postDataJSON();
              secTrace.push(`POST /api/spck/student-portal:${body?.action}`);
              if (body?.action === "stop") {
                portalIsRunningMock = false;
                return route.fulfill({
                  json: {
                    success: true,
                    portalStatus: {
                      isRunning: false,
                      classId: cSec,
                      sessionNumber: 13,
                      stateVersion: 3,
                      autoUploadDrive: true,
                      submissions: [],
                    },
                  },
                });
              }
              return route.fulfill({ status: 500, json: { success: false, error: "must not call" } });
            }
            if (u.pathname.startsWith("/api/") && req.method() !== "GET") {
              secTrace.push(`POST ${u.pathname}`);
              return route.fulfill({ status: 500, json: { success: false, error: "must not call" } });
            }
            return route.fulfill({ json: { success: true } });
          });

          await page.goto(`${baseUrl}/final-project`, { waitUntil: "domcontentloaded" });
          await page.waitForFunction(
            () => (window as any).__v3935Qa?.loadedSessionNumber === 13,
            null,
            { timeout: 10000 }
          );

          // Confirm Teaching Push button is visible & enabled BEFORE 503 lock
          const teachingPushBtn = page.locator('[data-testid="s6-push-teaching-progress-btn"]');
          await teachingPushBtn.waitFor({ timeout: 5000 });
          assert.equal(await teachingPushBtn.isEnabled(), true);

          // Trigger 503 lock on switching to Session 12
          await page.getByRole("button", { name: /^Buổi 12/ }).click();
          await page.waitForFunction(
            () => Boolean((window as any).__v3935Qa?.classLoadError),
            null,
            { timeout: 10000 }
          );

          // SubmitBar Teaching Push button MUST now be disabled!
          assert.equal(
            await teachingPushBtn.isEnabled(),
            false,
            "[P2-H07] s6-push-teaching-progress-btn MUST be disabled when isSessionLoadLocked=true!"
          );

          // Open Classroom Tools Drawer (read-only toggle) and verify portal & demo controls are disabled
          await page.locator('[data-testid="spck-classroom-tools-toggle"]').click();
          assert.equal(
            await page.locator('[data-testid="spck-open-portal-btn"]').isEnabled(),
            false,
            "[P2-H07] spck-open-portal-btn MUST be disabled when locked!"
          );
          assert.equal(
            await page.locator('[data-testid="spck-portal-auto-drive-checkbox"]').isEnabled(),
            false,
            "[P2-H07] spck-portal-auto-drive-checkbox MUST be disabled when locked!"
          );
          assert.equal(
            await page.getByRole("button", { name: /Tạo Link Chấm Giám Khảo/ }).isEnabled(),
            false,
            "[P2-H07] Demo sheet creation button MUST be disabled when locked!"
          );

          // Open Advanced Tools Drawer (read-only toggle) and verify all manual write buttons are disabled
          await page.locator('[data-testid="spck-advanced-tools-toggle"]').click();
          assert.equal(
            await page.locator('[data-testid="s5b-init-student-folders-btn"]').isEnabled(),
            false,
            "[P2-H07] s5b-init-student-folders-btn MUST be disabled when locked!"
          );
          assert.equal(
            await page.getByRole("button", { name: /Quét lại thư mục lẻ/ }).isEnabled(),
            false,
            "[P2-H07] Quét lại thư mục lẻ MUST be disabled when locked!"
          );
          assert.equal(
            await page.locator('[data-testid="spck-sync-drive-thumbs-btn"]').isEnabled(),
            false,
            "[P2-H07] spck-sync-drive-thumbs-btn MUST be disabled when locked!"
          );
          assert.equal(
            await page.getByRole("button", { name: /Up Google Drive lẻ/ }).isEnabled(),
            false,
            "[P2-H07] Up Google Drive lẻ MUST be disabled when locked!"
          );

          // Verify 0 POST calls even if secondary handlers are invoked directly while locked
          await page.evaluate(async () => {
            const qa = (window as any).__v3935Qa;
            await qa.workflow.handleToggleSubstituteMode(true);
            await qa.workflow.handleStartStudentPortal();
            await qa.workflow.handleTogglePortalAutoDrive(false);
          });
          await page.waitForTimeout(200);
          assert.deepEqual(
            secTrace.filter((t) => t.startsWith("POST ")),
            [],
            `[P2-H07] Expected 0 POST writes while locked, got ${JSON.stringify(secTrace)}`
          );

          // Simulate portal already running while locked -> "Đóng cổng & Đồng bộ" disabled,
          // while "Đóng Cổng Thu Bài" (handleStopStudentPortal) MUST STAY UNLOCKED & succeed!
          portalIsRunningMock = true;
          await page.evaluate(() => {
            (window as any).__v3935Qa.workflow.applyPortalStatusState({
              isRunning: true,
              localUrl: "http://127.0.0.1:4100/p/tok",
              autoUploadDrive: true,
              submissions: [],
            });
          });
          const closeAndSyncBtn = page.locator('[data-testid="spck-close-portal-and-sync-btn"]');
          const stopPortalOnlyBtn = page.getByRole("button", { name: /^Đóng Cổng Thu Bài$/ });
          await stopPortalOnlyBtn.waitFor({ timeout: 5000 });
          assert.equal(
            await closeAndSyncBtn.isEnabled(),
            false,
            "[P2-H07] spck-close-portal-and-sync-btn MUST be disabled while locked!"
          );
          assert.equal(
            await stopPortalOnlyBtn.isEnabled(),
            true,
            "[P2-H07] 'Đóng Cổng Thu Bài' (handleStopStudentPortal) MUST remain unlocked!"
          );
          await stopPortalOnlyBtn.click();
          await page.waitForTimeout(250);
          assert.deepEqual(
            secTrace.filter((t) => t.startsWith("POST ")),
            ["POST /api/spck/student-portal:stop"],
            `[P2-H07] Only stop portal POST should fire when clicking Đóng Cổng Thu Bài: ${JSON.stringify(secTrace)}`
          );
          await page.close();
        }

        // 4b. Session 14Panel & Summary Box locking after 503 lock
        {
          const s14Trace: string[] = [];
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
              const slot = Number(u.searchParams.get("sessionNumber") || 14) as 12 | 13 | 14;
              if (slot === 12) {
                s14Trace.push("list 12 503");
                return route.fulfill({
                  status: 503,
                  json: { success: false, error: "Temporarily unavailable" },
                });
              }
              return route.fulfill({
                json: {
                  success: true,
                  selectedClassId: cSec,
                  classes: [{ classId: cSec, className: cSec, currentSessionNumber: 14 }],
                  selectedSessionNumber: slot,
                  records: buildEnrichedClassSpckRecords(cSec, slot),
                  students: studentsSec,
                },
              });
            }
            if (u.pathname === "/api/spck/session14-eval" && req.method() === "GET") {
              return route.fulfill({
                json: {
                  success: true,
                  records: [
                    {
                      classId: cSec,
                      studentId: "ST01",
                      fullName: "Nguyễn An",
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
                      futureDirection: "Học lên khóa tiếp theo",
                      status: "WAITING_APPROVAL",
                      draftVersion: 1,
                    },
                  ],
                  classSummary: {
                    bodyText: "Tổng kết vinh danh Buổi 14 lớp test",
                    summaryHtml: "<p>Tổng kết vinh danh Buổi 14 lớp test</p>",
                  },
                },
              });
            }
            if (u.pathname.startsWith("/api/") && req.method() !== "GET") {
              s14Trace.push(`POST ${u.pathname}`);
              return route.fulfill({ status: 500, json: { success: false, error: "must not call" } });
            }
            return route.fulfill({ json: { success: true } });
          });

          await page.goto(`${baseUrl}/final-project`, { waitUntil: "domcontentloaded" });
          await page.waitForFunction(
            () => (window as any).__v3935Qa?.loadedSessionNumber === 14,
            null,
            { timeout: 10000 }
          );

          // Trigger 503 lock switching 14 -> 12
          await page.getByRole("button", { name: /^Buổi 12/ }).click();
          await page.waitForFunction(
            () => Boolean((window as any).__v3935Qa?.classLoadError),
            null,
            { timeout: 10000 }
          );

          // Summary textarea & reset button disabled
          const summaryBox = page.locator('[data-testid="s14-class-summary-textarea"]');
          await summaryBox.waitFor({ timeout: 5000 });
          assert.equal(
            await summaryBox.isEnabled(),
            false,
            "[P2-H07] s14-class-summary-textarea MUST be disabled when locked!"
          );
          assert.equal(
            await page.getByRole("button", { name: /Tạo lại mẫu/ }).isEnabled(),
            false,
            "[P2-H07] Summary reset button MUST be disabled when locked!"
          );

          // Open Advanced Tools + Session14Panel manual toggles -> all S14 write buttons disabled
          await page.locator('[data-testid="spck-advanced-tools-toggle"]').click();
          assert.equal(
            await page.getByRole("button", { name: /Đọc lại điểm BGK lẻ/ }).isEnabled(),
            false,
            "[P2-H07] 'Đọc lại điểm BGK lẻ' MUST be disabled when locked!"
          );
          await page.locator('[data-testid="s14-manual-parts-toggle"]').click();
          assert.equal(
            await page.getByRole("button", { name: /AI Soạn Thư Tổng Kết 3 Phần/ }).isEnabled(),
            false,
            "[P2-H07] Session14Panel AI button MUST be disabled when locked!"
          );
          assert.equal(
            await page.getByRole("button", { name: /Duyệt & Đẩy Đánh Giá Buổi 14 Lên LMS/ }).isEnabled(),
            false,
            "[P2-H07] Session14Panel Upload button MUST be disabled when locked!"
          );
          assert.deepEqual(
            s14Trace.filter((t) => t.startsWith("POST ")),
            [],
            `[P2-H07] Expected 0 POST writes on Session 14 while locked, got ${JSON.stringify(s14Trace)}`
          );
          await page.close();
        }
        console.log(
          "  [PASS] PART 4: [P2-H07-SECONDARY-WRITES] (SubmitBar Teaching push, substitute toggle, ToolsDrawer, Portal start/auto-drive vs Stop unlocked, Session14Panel & Summary)"
        );
      }
    } finally {
      if (browser) await browser.close();
      server.close();
    }
  }

  closeDb();
  console.log("\n✅ ALL v3.9.35 H04 / H06 / H07 UI & APPROVE REGRESSION CHECKS PASSED 100%!");
}

main()
  .catch((err) => {
    console.error("❌ test-audit-v3935-ui-approve FAILED:", err);
    process.exitCode = 1;
  })
  .finally(() => {
    try {
      fs.rmSync(TEMP_DIR, { recursive: true, force: true });
    } catch {}
  });
