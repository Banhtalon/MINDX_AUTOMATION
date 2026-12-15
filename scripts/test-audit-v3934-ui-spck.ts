/**
 * Regression Test Suite — Audit v3.9.33 Remediation (v3.9.34):
 * - G01: Cross-session overwrite blocked after load error (503 / offline / different-version),
 *        row provenance (sourceClassId, sourceSessionNumber) enforced across persist/approve/Step 3,
 *        Step 2 & Step 3 disabled while load failed, clean recovery on retry.
 * - G02: "0 HV" empty selection disables BOTH Step 3 buttons (Step1Header & SubmitBar) and blocks
 *        handleMainStep3SubmitAll with 0 save/approve/upload requests (select-0, select-1, select-2,
 *        Session 14 with rows, plus PTB/CSB exempt Session 14 eval-only control).
 * - G03: In-place file swap after handleScanFolder (screenshot / owner cover / same-byte-length main.py)
 *        propagates reviewedFileHashes, never backfills missing hashes from live save-draft bytes,
 *        and /api/spck/approve fails closed with HTTP 409 whenever reviewedFileHashes is explicitly
 *        provided (including empty {} or null) and any non-default file is missing or mismatched.
 *
 * 100% isolated in os.tmpdir(), 0 external requests, 0 touches to real data/ or .next/.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import Module from "node:module";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import * as esbuild from "esbuild";
import { chromium } from "playwright";

const REPO_ROOT = process.cwd();
const TEMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-audit-v3934-ui-spck-"));
const CFG_DIR = path.join(TEMP_DIR, "data", "config");
const SPCK_ROOT = path.join(TEMP_DIR, "data", "spck_root");
fs.mkdirSync(CFG_DIR, { recursive: true });
fs.mkdirSync(SPCK_ROOT, { recursive: true });

(process.env as Record<string, string>).NODE_ENV = "test";
process.env.MINDX_DB_PATH = path.join(TEMP_DIR, "data", "audit_v3934.db");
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
  const entryFile = path.join(outDir, "entry-v3934.tsx");
  const outFile = path.join(outDir, "bundle-v3934.js");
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
    '\n  (window as any).__v3934Qa = { workflow, persistRowDraft, handleApproveAndUpload, selectedSessionNumber, loadedSessionNumber, classLoadError, effectiveSelectedStudentIds };\n';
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
        name: "expose-v3934-qa",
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
  const { POST: scanPost } = await import("../src/app/api/spck/scan/route");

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

  console.log("=== [v3.9.34] AUDIT REMEDIATION SUITE: G01, G02, G03 ===");

  // =========================================================================
  // PART 1: G03 Pure Helper + Approve API Fail-Closed Checks
  // =========================================================================
  {
    const liveServerHashes = {
      "/tmp/a.png": "LIVE_TAMPERED_A",
      "/tmp/b.png": "LIVE_TAMPERED_B",
    };
    assert.equal(
      uiHelpers.mergeRowReviewedFileHashes(undefined, liveServerHashes, {
        replaceAll: false,
        updatedPaths: [],
        activePaths: ["/tmp/a.png", "/tmp/b.png"],
      }),
      undefined,
      "[G03] mergeRowReviewedFileHashes MUST NOT backfill missing prevHashes from live serverHashes!"
    );
    assert.deepEqual(
      uiHelpers.mergeRowReviewedFileHashes({}, liveServerHashes, {
        replaceAll: false,
        updatedPaths: [],
        activePaths: ["/tmp/a.png"],
      }),
      {},
      "[G03] Empty prevHashes {} MUST remain {} when no file was explicitly updated!"
    );
    assert.deepEqual(
      uiHelpers.mergeRowReviewedFileHashes(
        { "/tmp/a.png": "ORIG_A" },
        liveServerHashes,
        {
          replaceAll: false,
          updatedPaths: ["/tmp/b.png"],
          activePaths: ["/tmp/a.png", "/tmp/b.png"],
        }
      ),
      { "/tmp/a.png": "ORIG_A", "/tmp/b.png": "LIVE_TAMPERED_B" },
      "[G03] Explicit updatedPaths may refresh ONLY that path while preserving untouched hashes!"
    );
    assert.deepEqual(
      uiHelpers.mergeRowReviewedFileHashes(undefined, liveServerHashes, {
        replaceAll: true,
        updatedPaths: [],
        activePaths: ["/tmp/a.png", "/tmp/b.png"],
      }),
      liveServerHashes,
      "[G03] replaceAll (folder switch) replaces hashes cleanly!"
    );

    // Approve API fail-closed when reviewedFileHashes is explicitly provided (even {} or null)
    const cApi = "V3934-G03-API";
    const dApi = saveDraftDirect(cApi, 14, "An");
    const mainPy = path.join(dApi.localFolderPath, "main.py");
    fs.writeFileSync(mainPy, "print(1)");
    spckSessionRepo.saveSessionDraft({
      classId: cApi,
      studentId: "ST01",
      sessionNumber: 14,
      attachmentsJson: JSON.stringify([mainPy]),
    });
    const freshApiDraft = spckSessionRepo.findOne(cApi, "ST01", 14)!;
    const baseRevItem = {
      studentId: "ST01",
      draftVersion: freshApiDraft.draftVersion,
      localFolderPath: freshApiDraft.localFolderPath,
      isConfirmedByTeacher: 1,
      projectTitle: freshApiDraft.projectTitle,
      thumbnailPath: freshApiDraft.thumbnailPath,
      screenshotsJson: freshApiDraft.screenshotsJson,
      attachmentsJson: freshApiDraft.attachmentsJson,
      youtubeUrlsJson: freshApiDraft.youtubeUrlsJson,
      relatedLinksJson: freshApiDraft.relatedLinksJson,
      teacherComment: freshApiDraft.teacherComment,
    };

    const changesBefore = (db.prepare("SELECT total_changes() n").get() as { n: number }).n;
    const emptyMapResp = await approvePost(
      makeLocalReq("http://127.0.0.1:3000/api/spck/approve", {
        classId: cApi,
        sessionNumber: 14,
        studentIds: ["ST01"],
        reviewedItems: [{ ...baseRevItem, reviewedFileHashes: {} }],
      })
    );
    assert.equal(emptyMapResp.status, 409, "[G03] Empty reviewedFileHashes {} MUST fail closed with 409!");

    const nullMapResp = await approvePost(
      makeLocalReq("http://127.0.0.1:3000/api/spck/approve", {
        classId: cApi,
        sessionNumber: 14,
        studentIds: ["ST01"],
        reviewedItems: [{ ...baseRevItem, reviewedFileHashes: null }],
      })
    );
    assert.equal(nullMapResp.status, 409, "[G03] Explicit null reviewedFileHashes MUST fail closed with 409!");

    const partialMapResp = await approvePost(
      makeLocalReq("http://127.0.0.1:3000/api/spck/approve", {
        classId: cApi,
        sessionNumber: 14,
        studentIds: ["ST01"],
        reviewedItems: [
          {
            ...baseRevItem,
            reviewedFileHashes: {
              [freshApiDraft.thumbnailPath]: calculateSha256(fs.readFileSync(freshApiDraft.thumbnailPath)),
            },
          },
        ],
      })
    );
    assert.equal(
      partialMapResp.status,
      409,
      "[G03] Missing attachment hash in reviewedFileHashes MUST fail closed with 409!"
    );
    const changesAfter = (db.prepare("SELECT total_changes() n").get() as { n: number }).n;
    assert.equal(changesAfter - changesBefore, 0, "[G03] Rejected 409 approves MUST execute 0 SQLite writes!");

    // Default MindX logo only + empty reviewedFileHashes {} -> allowed (no non-default student files)
    const cDef = "V3934-G03-DEFAULT-LOGO";
    const dDef = saveDraftDirect(cDef, 14, "LogoOnly", {
      thumbnailPath: DEFAULT_LOGO_PATH,
      screenshotsJson: "[]",
      attachmentsJson: "[]",
    });
    const defResp = await approvePost(
      makeLocalReq("http://127.0.0.1:3000/api/spck/approve", {
        classId: cDef,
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
            reviewedFileHashes: {},
          },
        ],
      })
    );
    assert.equal(defResp.status, 200, "[G03] Built-in default MindX logo with no other files should approve cleanly!");
    console.log("  [PASS] G03-PURE & API (mergeRowReviewedFileHashes + fail-closed 409 on {} / null / missing entry)");
  }

  // =========================================================================
  // PART 2: G03 & G01 Real UI Function VM Tests (Scan -> Tamper -> Approve & Provenance)
  // =========================================================================
  {
    const pageSrc = fs
      .readFileSync(path.join(REPO_ROOT, "src/app/final-project/page.tsx"), "utf8")
      .replace(/\r\n/g, "\n");
    const getFn = (name: string, next: string) => {
      const a = pageSrc.indexOf(`  const ${name} = async (`);
      const b = pageSrc.indexOf(`  const ${next} = async (`, a);
      assert.ok(a > 0 && b > a, `Missing anchor for ${name} .. ${next}`);
      return pageSrc.slice(a, b);
    };
    const uiJs = esbuild.transformSync(
      [
        getFn("handleScanFolder", "persistRowDraft"),
        getFn("persistRowDraft", "handleReloadConflictRow"),
        getFn("handleApproveAndUpload", "handleImportYoutubeProducts"),
        "globalThis.scan = handleScanFolder;",
        "globalThis.persist = persistRowDraft;",
        "globalThis.submit = handleApproveAndUpload;",
      ].join("\n"),
      { loader: "tsx", target: "es2022" }
    ).code;

    // 2a. Scan -> swap screenshot / cover / same-byte main.py -> MUST block with 409!
    for (const mode of ["stable", "screenshot", "cover", "same-byte-py", "missing-scan-hashes"] as const) {
      const c = `V3934-G03-${mode.toUpperCase()}`;
      const d = saveDraftDirect(c, 14, "Nguyễn An");
      if (mode === "cover") {
        const ownerDir = path.join(d.localFolderPath, "_spck_owner_uploads");
        fs.mkdirSync(ownerDir, { recursive: true });
        fs.copyFileSync(d.thumbnailPath, path.join(ownerDir, "thumb_owner.png"));
      }
      if (mode === "same-byte-py") {
        fs.writeFileSync(path.join(d.localFolderPath, "main.py"), "print(1)");
      }

      let shownRows: any[] = [];
      const trace: string[] = [];
      const banners: string[] = [];
      const ctx = vm.createContext({
        ...uiHelpers,
        students: studentRepo.findByClass(c, false),
        rows: shownRows,
        duplicateStudentIds: new Set<string>(),
        selectedClassId: c,
        activeUiClassId: c,
        selectedSessionNumber: 14,
        clientDraftSequence: 0,
        pageSessionId: "TAB-V3934",
        latestRowSaveSequence: new Map<string, number>(),
        latestKnownDraftVersionByRow: new Map<string, number>(),
        URL,
        setScanning() {},
        setFolderPathInput() {},
        setBannerMessage: (m: any) => {
          if (m?.text) banners.push(m.text);
        },
        setLastSubmissionSummary() {},
        setUploading() {},
        setActiveActionLabel() {},
        setSelectedStudentIds() {},
        setRows: (change: any) => {
          shownRows = typeof change === "function" ? change(shownRows) : change;
          (ctx as any).rows = shownRows;
        },
        async fetch(url: string, opt: any) {
          const body = JSON.parse(opt.body);
          if (url === "/api/spck/scan") {
            const resp = await scanPost(makeLocalReq(`http://127.0.0.1:3000${url}`, body));
            if (mode === "missing-scan-hashes") {
              const j = await resp.json();
              for (const rec of j.records || []) delete rec.reviewedFileHashes;
              for (const it of j.scanResult?.items || []) {
                delete it.reviewedFileHashes;
                if (it.packageData) delete it.packageData.reviewedFileHashes;
              }
              return Response.json(j, { status: resp.status });
            }
            return resp;
          }
          if (url === "/api/spck/save-draft") {
            const resp = await saveDraftPost(makeLocalReq(`http://127.0.0.1:3000${url}`, body));
            trace.push(`save-draft ${resp.status}`);
            return resp;
          }
          if (url === "/api/spck/approve") {
            const resp = await approvePost(makeLocalReq(`http://127.0.0.1:3000${url}`, body));
            trace.push(`approve ${resp.status}`);
            return resp;
          }
          if (url === "/api/spck/upload-lms") {
            trace.push("upload-lms (stub)");
            return Response.json({ success: false, error: "offline stub" });
          }
          throw new Error(`Unexpected URL: ${url}`);
        },
      });
      vm.runInContext(uiJs, ctx);
      const scanRes = await (ctx as any).scan(path.join(SPCK_ROOT, c));
      assert.equal(scanRes?.success, true, `[G03-${mode}] scan failed: ${JSON.stringify(banners)}`);
      assert.equal(shownRows.length, 1);
      assert.equal(shownRows[0].sourceClassId, c);
      assert.equal(shownRows[0].sourceSessionNumber, 14);
      assert.ok(shownRows[0].reviewedFileHashes !== undefined, `[G03-${mode}] scanned row must carry reviewedFileHashes`);

      if (mode === "screenshot") {
        fs.writeFileSync(shownRows[0].screenshots[0], PNG_B);
      } else if (mode === "cover") {
        fs.writeFileSync(shownRows[0].thumbnailPath, PNG_B);
      } else if (mode === "same-byte-py") {
        fs.writeFileSync(shownRows[0].attachments[0], "print(2)");
      }

      await (ctx as any).submit(["ST01"], true, 14);
      if (mode === "stable") {
        assert.deepEqual(trace, ["save-draft 200", "approve 200", "upload-lms (stub)"]);
        assert.equal(spckSessionRepo.findOne(c, "ST01", 14)?.draftStatus, "APPROVED");
      } else {
        assert.deepEqual(trace, ["save-draft 200", "approve 409"], `[G03-${mode}] expected 409, got ${JSON.stringify(trace)}`);
        assert.equal(spckSessionRepo.findOne(c, "ST01", 14)?.draftStatus, "WAITING_APPROVAL");
      }
    }

    // 2a-bis. [P1-G03-UNMATCHED-SCAN-LOCKOUT]: Unmatched scanned folder ("MysteryProjectXYZ", !suggestedId)
    //   -> Teacher manually selects student via dropdown (assignedStudentId + isConfirmedByTeacher)
    //   -> Unmodified files MUST approve HTTP 200; post-scan tampered file MUST reject HTTP 409!
    for (const manualMode of ["manual-match-clean", "manual-match-tampered"] as const) {
      const c = `V3934-G03-${manualMode.toUpperCase()}`;
      seedStudent(c, "ST01", "Nguyễn An");
      const mysteryDir = path.join(SPCK_ROOT, c, "MysteryProjectXYZ");
      fs.mkdirSync(mysteryDir, { recursive: true });
      const coverPath = path.join(mysteryDir, "cover.png");
      const screen1Path = path.join(mysteryDir, "screen1.png");
      const mainPyPath = path.join(mysteryDir, "main.py");
      fs.writeFileSync(coverPath, PNG_A);
      fs.writeFileSync(screen1Path, PNG_A);
      fs.writeFileSync(mainPyPath, "print('clean')");

      let shownRows: any[] = [];
      const trace: string[] = [];
      const banners: string[] = [];
      const ctx = vm.createContext({
        ...uiHelpers,
        students: studentRepo.findByClass(c, false),
        rows: shownRows,
        duplicateStudentIds: new Set<string>(),
        selectedClassId: c,
        activeUiClassId: c,
        selectedSessionNumber: 14,
        clientDraftSequence: 0,
        pageSessionId: "TAB-MANUAL-MATCH",
        latestRowSaveSequence: new Map<string, number>(),
        latestKnownDraftVersionByRow: new Map<string, number>(),
        URL,
        setScanning() {},
        setFolderPathInput() {},
        setBannerMessage: (m: any) => {
          if (m?.text) banners.push(m.text);
        },
        setLastSubmissionSummary() {},
        setUploading() {},
        setActiveActionLabel() {},
        setSelectedStudentIds() {},
        setRows: (change: any) => {
          shownRows = typeof change === "function" ? change(shownRows) : change;
          (ctx as any).rows = shownRows;
        },
        async fetch(url: string, opt: any) {
          const body = JSON.parse(opt.body);
          if (url === "/api/spck/scan") {
            return await scanPost(makeLocalReq(`http://127.0.0.1:3000${url}`, body));
          }
          if (url === "/api/spck/save-draft") {
            const resp = await saveDraftPost(makeLocalReq(`http://127.0.0.1:3000${url}`, body));
            trace.push(`save-draft ${resp.status}`);
            return resp;
          }
          if (url === "/api/spck/approve") {
            const resp = await approvePost(makeLocalReq(`http://127.0.0.1:3000${url}`, body));
            trace.push(`approve ${resp.status}`);
            return resp;
          }
          if (url === "/api/spck/upload-lms") {
            trace.push("upload-lms (stub)");
            return Response.json({ success: false, error: "offline stub" });
          }
          throw new Error(`Unexpected URL: ${url}`);
        },
      });
      vm.runInContext(uiJs, ctx);
      const scanRes = await (ctx as any).scan(path.join(SPCK_ROOT, c));
      assert.equal(scanRes?.success, true, `[${manualMode}] scan failed: ${JSON.stringify(banners)}`);
      assert.equal(shownRows.length, 1);
      assert.equal(shownRows[0].assignedStudentId, "", `[${manualMode}] MysteryProjectXYZ should start unmatched`);
      assert.ok(
        shownRows[0].reviewedFileHashes &&
          Object.keys(shownRows[0].reviewedFileHashes).length >= 2,
        `[${manualMode}] Unmatched scanned folder MUST carry scan-time reviewedFileHashes!`
      );

      // If tampered mode, swap main.py AFTER scan & BEFORE teacher selects student + saves/approves
      if (manualMode === "manual-match-tampered") {
        fs.writeFileSync(mainPyPath, "print('EVIL!')");
      }

      // Teacher manually selects student & writes comment (exact StudentRow dropdown flow)
      const saveAssigned = await (ctx as any).persist(
        shownRows[0],
        {
          assignedStudentId: "ST01",
          isConfirmedByTeacher: true,
          teacherComment: "Nhận xét sau khi ghép thủ công thư mục chưa khớp.",
        },
        14
      );
      assert.ok(saveAssigned && saveAssigned.ok, `[${manualMode}] Manual student match save-draft should succeed`);
      trace.length = 0;

      await (ctx as any).submit(["ST01"], true, 14);
      if (manualMode === "manual-match-clean") {
        assert.deepEqual(
          trace,
          ["save-draft 200", "approve 200", "upload-lms (stub)"],
          `[${manualMode}] Unmodified manual-match-after-scan MUST approve 200, got ${JSON.stringify(trace)}`
        );
        assert.equal(spckSessionRepo.findOne(c, "ST01", 14)?.draftStatus, "APPROVED");
      } else {
        assert.deepEqual(
          trace,
          ["save-draft 200", "approve 409"],
          `[${manualMode}] Post-scan tampered manual-match MUST reject 409, got ${JSON.stringify(trace)}`
        );
        assert.equal(spckSessionRepo.findOne(c, "ST01", 14)?.draftStatus, "WAITING_APPROVAL");
      }
    }

    // 2b. G01 Defense-in-depth row provenance mismatch (row from S13 submitted to S12 -> 0 network calls!)
    {
      const cProv = "V3934-G01-PROVENANCE";
      saveDraftDirect(cProv, 12, "An", { teacherComment: "Nhận xét gốc buổi 12" });
      saveDraftDirect(cProv, 13, "An", { teacherComment: "Nhận xét buổi 13" });
      const rowFromS13 = uiHelpers.buildRowFromDbRecord(
        buildEnrichedClassSpckRecords(cProv, 13)[0] as any,
        studentRepo.findOne("ST01", cProv),
        13
      );
      assert.equal(rowFromS13.sourceClassId, cProv);
      assert.equal(rowFromS13.sourceSessionNumber, 13);

      const calls: string[] = [];
      const banners: string[] = [];
      const ctx = vm.createContext({
        ...uiHelpers,
        students: studentRepo.findByClass(cProv, false),
        rows: [rowFromS13],
        duplicateStudentIds: new Set<string>(),
        selectedClassId: cProv,
        activeUiClassId: cProv,
        selectedSessionNumber: 12,
        loadedClassId: cProv,
        loadedSessionNumber: 12,
        classLoadError: null,
        clientDraftSequence: 0,
        pageSessionId: "TAB-PROV",
        latestRowSaveSequence: new Map<string, number>(),
        URL,
        setBannerMessage: (m: any) => {
          if (m?.text) banners.push(m.text);
        },
        setLastSubmissionSummary() {},
        setUploading() {},
        setActiveActionLabel() {},
        setSelectedStudentIds() {},
        setRows() {},
        async fetch(url: string) {
          calls.push(url);
          throw new Error(`MUST NOT CALL ${url} when row provenance mismatches target session!`);
        },
      });
      vm.runInContext(uiJs, ctx);

      const persistOk = await (ctx as any).persist(rowFromS13, undefined, 12);
      assert.equal(persistOk, false, "[G01] persistRowDraft must refuse row from S13 targeting S12!");
      await (ctx as any).submit(["ST01"], true, 12);
      assert.deepEqual(calls, [], "[G01] 0 fetch calls allowed when row provenance mismatches!");
      assert.equal(spckSessionRepo.findOne(cProv, "ST01", 12)?.teacherComment, "Nhận xét gốc buổi 12");
      assert.ok(banners.length > 0);
    }
    console.log("  [PASS] G03-VM (scan-stable/screenshot/cover/same-byte-py/missing-scan-hashes) + G01-PROVENANCE");
  }

  // =========================================================================
  // PART 3: REAL Playwright Chromium E2E — Exact G01 & G02 Matrix + Recovery + S14
  // =========================================================================
  {
    const resolveChromiumExecutable = (): string | undefined => {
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
    };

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

      const cases = [
        "ok",
        "503",
        "offline",
        "different-version",
        "503-then-recover",
        "select-2",
        "select-1",
        "select-0",
        "s14-select-0",
      ] as const;

      for (const [idx, mode] of cases.entries()) {
        const c = `VT-C4K-V3934-${idx + 1}`;
        for (const n of [12, 13, 14] as const) {
          saveDraftDirect(
            c,
            n,
            "Nguyễn An",
            {
              teacherComment: `Nhận xét buổi ${n}`,
              relatedLinksJson: JSON.stringify([{ name: "Demo", url: `https://example.org/work${n}` }]),
            },
            "ST01",
            "Nguyễn An"
          );
        }
        if (mode === "different-version") {
          spckSessionRepo.saveSessionDraft({
            classId: c,
            studentId: "ST01",
            sessionNumber: 12,
            teacherComment: "Nhận xét mới nhất buổi 12",
            updateSharedPool: false,
          });
        }
        const isSelection = mode.startsWith("select-") || mode === "s14-select-0";
        if (isSelection) {
          saveDraftDirect(
            c,
            mode === "s14-select-0" ? 14 : 12,
            "Trần Bình",
            { teacherComment: "Nhận xét Bình" },
            "ST02",
            "Trần Bình"
          );
        }

        const targetSess: 12 | 14 = mode === "s14-select-0" ? 14 : 12;
        const before = spckSessionRepo.findOne(c, "ST01", targetSess)!;
        const students = studentRepo.findByClass(c, false);
        const trace: string[] = [];
        const uploadedTargets: string[] = [];
        let s12FailCount = 0;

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
            if (
              (mode === "503" || mode === "offline" || mode === "different-version" || mode === "503-then-recover") &&
              slot === 12 &&
              s12FailCount++ === 0
            ) {
              trace.push(`list 12 ${mode}`);
              if (mode === "offline") return route.abort("failed");
              return route.fulfill({
                status: 503,
                json: { success: false, error: "Temporarily unavailable" },
              });
            }
            trace.push(`list ${slot} 200`);
            return route.fulfill({
              json: {
                success: true,
                selectedClassId: c,
                classes: [{ classId: c, className: c, currentSessionNumber: 13 }],
                selectedSessionNumber: slot,
                records: buildEnrichedClassSpckRecords(c, slot),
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
          if (u.pathname === "/api/spck/upload-lms") {
            const payload = req.postDataJSON();
            uploadedTargets.push(...(payload.studentIds || []));
            trace.push(`upload blocked ${payload.sessionNumber}`);
            return route.fulfill({
              status: 503,
              json: { success: false, error: "Stub. No LMS call." },
            });
          }
          return route.fulfill({ status: 200, json: { success: false } });
        });

        await page.goto(`${baseUrl}/final-project?classId=${c}&sessionNumber=13`, {
          waitUntil: "domcontentloaded",
        });
        await page.waitForFunction(
          () => document.body.innerText.includes("Nguyễn An"),
          null,
          { timeout: 10000 }
        );

        const targetBtnLabel = targetSess === 14 ? "Buổi 14" : "Buổi 12";
        await page.getByRole("button", { name: targetBtnLabel, exact: true }).first().click({ timeout: 4000 });
        await page.waitForTimeout(350);

        const headerStep3 = page.getByTestId("spck-main-step3-submit");
        const submitBarStep3 = page.getByTestId("spck-submitbar-step3-submit");

        if (isSelection) {
          if (mode !== "select-2") {
            await page.getByRole("button", { name: "Bỏ chọn", exact: true }).first().click({ timeout: 3000 });
          }
          if (mode === "select-1") {
            await page.locator('input[title^="Chọn học viên này"]').first().check({ timeout: 3000 });
          }
          await page.waitForTimeout(100);
          const checkedCount = await page.locator('input[title^="Chọn học viên này"]:checked').count();
          const expectedCount = mode === "select-2" ? 2 : mode === "select-1" ? 1 : 0;
          assert.equal(checkedCount, expectedCount, `[G02-${mode}] checked count mismatch`);

          const headerEnabled = await headerStep3.isEnabled();
          const submitBarEnabled = await submitBarStep3.isEnabled();
          if (expectedCount === 0) {
            assert.equal(headerEnabled, false, `[G02-${mode}] Header Step 3 MUST be disabled when 0 HV selected!`);
            assert.equal(submitBarEnabled, false, `[G02-${mode}] SubmitBar Step 3 MUST be disabled when 0 HV selected!`);
            // Defense-in-depth: even bypassing disabled button via direct handler call MUST execute 0 writes & warn!
            await page.evaluate(() => (window as any).__v3934Qa.workflow.handleMainStep3SubmitAll());
            await page.waitForTimeout(150);
            const warnText = await page.locator("body").innerText();
            assert.ok(
              warnText.includes("Vui lòng chọn ít nhất 1 học viên trước khi duyệt & nộp."),
              `[G02-${mode}] Direct 0-HV submit call must show clear warning banner`
            );
            assert.equal(
              trace.some((t) => t.startsWith("save-draft") || t.startsWith("approve") || t.startsWith("upload")),
              false,
              `[G02-${mode}] Direct 0-HV call must make 0 write requests, trace=${JSON.stringify(trace)}`
            );
          } else {
            assert.equal(headerEnabled, true, `[G02-${mode}] Header Step 3 should be enabled`);
            assert.equal(submitBarEnabled, true, `[G02-${mode}] SubmitBar Step 3 should be enabled`);
            await submitBarStep3.click({ timeout: 3000 });
            for (let j = 0; j < 35 && !trace.some((t) => t.startsWith("upload")); j++) {
              await page.waitForTimeout(100);
            }
          }
          const approvedIds = students
            .filter((s) => spckSessionRepo.findOne(c, s.studentId, targetSess)?.draftStatus === "APPROVED")
            .map((s) => s.studentId);
          assert.equal(uploadedTargets.length, expectedCount, `[G02-${mode}] uploadedTargets=${JSON.stringify(uploadedTargets)}`);
          assert.equal(approvedIds.length, expectedCount, `[G02-${mode}] approvedIds=${JSON.stringify(approvedIds)}`);
        } else if (mode === "ok") {
          assert.equal(await headerStep3.isEnabled(), true, "[G01-ok] Step 3 must be enabled after successful switch");
          await headerStep3.click({ timeout: 3000 });
          for (let j = 0; j < 35 && !trace.some((t) => t.startsWith("upload")); j++) {
            await page.waitForTimeout(100);
          }
          const after = spckSessionRepo.findOne(c, "ST01", 12)!;
          assert.equal(after.teacherComment, before.teacherComment);
          assert.equal(after.relatedLinksJson, before.relatedLinksJson);
          assert.deepEqual(uploadedTargets, ["ST01"]);
        } else if (mode === "503" || mode === "offline" || mode === "different-version") {
          const bodyText = await page.locator("body").innerText();
          assert.ok(
            /Temporarily unavailable|Failed to fetch/i.test(bodyText),
            `[G01-${mode}] Error message must remain visible in banner`
          );
          assert.equal(await headerStep3.isEnabled(), false, `[G01-${mode}] Header Step 3 MUST be disabled on load error!`);
          assert.equal(await submitBarStep3.isEnabled(), false, `[G01-${mode}] SubmitBar Step 3 MUST be disabled on load error!`);
          // Defense-in-depth: programmatic calls to Step 3 / handleApproveAndUpload MUST execute 0 writes!
          await page.evaluate(async () => {
            await (window as any).__v3934Qa.workflow.handleMainStep3SubmitAll();
            await (window as any).__v3934Qa.handleApproveAndUpload(["ST01"], true, 12);
          });
          await page.waitForTimeout(150);
          const after = spckSessionRepo.findOne(c, "ST01", 12)!;
          assert.equal(after.teacherComment, before.teacherComment, `[G01-${mode}] S12 comment must NOT be overwritten!`);
          assert.equal(after.relatedLinksJson, before.relatedLinksJson, `[G01-${mode}] S12 links must NOT be overwritten!`);
          assert.equal(after.draftStatus, before.draftStatus, `[G01-${mode}] S12 status must remain unchanged!`);
          assert.deepEqual(uploadedTargets, [], `[G01-${mode}] 0 uploads allowed!`);
          assert.equal(
            trace.some((t) => t.startsWith("save-draft") || t.startsWith("approve") || t.startsWith("upload")),
            false,
            `[G01-${mode}] 0 write requests allowed, trace=${JSON.stringify(trace)}`
          );
        } else if (mode === "503-then-recover") {
          assert.equal(await headerStep3.isEnabled(), false, "[G01-recover] Step 3 must be disabled right after 503");
          await page.getByRole("button", { name: "Buổi 12", exact: true }).first().click({ timeout: 4000 });
          await page.waitForTimeout(350);
          assert.equal(await headerStep3.isEnabled(), true, "[G01-recover] Step 3 must re-enable after successful reload!");
          await headerStep3.click({ timeout: 3000 });
          for (let j = 0; j < 35 && !trace.some((t) => t.startsWith("upload")); j++) {
            await page.waitForTimeout(100);
          }
          const after = spckSessionRepo.findOne(c, "ST01", 12)!;
          assert.equal(after.teacherComment, before.teacherComment);
          assert.equal(after.relatedLinksJson, before.relatedLinksJson);
          assert.deepEqual(uploadedTargets, ["ST01"]);
        }

        await page.close();
      }

      // Also verify PTB/CSB exempt Session 14 (rows=[], session14Evals.length > 0) keeps Step 3 enabled!
      {
        const cPtb = "VT-C4K-PTB99";
        seedStudent(cPtb, "ST01", "Học viên PTB");
        const page = await browser.newPage({ viewport: { width: 1520, height: 970 } });
        await page.route("**/*", async (route) => {
          const u = new URL(route.request().url());
          if (u.origin !== baseUrl) return route.abort();
          if (u.pathname === "/final-project" || u.pathname === "/bundle.js") return route.continue();
          if (u.pathname === "/api/spck/list") {
            return route.fulfill({
              json: {
                success: true,
                selectedClassId: cPtb,
                classes: [{ classId: cPtb, className: cPtb, currentSessionNumber: 14 }],
                selectedSessionNumber: 14,
                records: [],
                students: studentRepo.findByClass(cPtb, false),
              },
            });
          }
          if (u.pathname === "/api/spck/session14-eval") {
            return route.fulfill({
              json: {
                success: true,
                records: [
                  {
                    classId: cPtb,
                    studentId: "ST01",
                    fullName: "Học viên PTB",
                    competencyScores: {
                      knowledgeInClass: 4,
                      knowledgeSelfStudy: 4,
                      skillCommunication: 4,
                      skillComputerUse: 4,
                      skillProblemSolving: 4,
                      skillCreativity: 4,
                      skillComputational: 4,
                      attitudeHomework: 4,
                      attitudeInClass: 4,
                    },
                    competencyTotalScore: 4,
                    demoScores: { algorithm: 0, creativity: 0, communication: 0, problemSolving: 0, computerSkills: 0 },
                    demoTotalScore: 0,
                    demoSourcePath: "",
                    demoJudgeNote: "",
                    learnedFromMindx: "Con học tốt",
                    suggestionsFromMindx: "Cần rèn luyện thêm",
                    futureDirection: "Tiếp tục khóa PTA",
                    quickTags: [],
                    teacherNote: "",
                    draftVersion: 1,
                    status: "WAITING_APPROVAL",
                    contentHash: "",
                  },
                ],
              },
            });
          }
          return route.fulfill({ status: 200, json: { success: false } });
        });
        await page.goto(`${baseUrl}/final-project?classId=${cPtb}&sessionNumber=14`, {
          waitUntil: "domcontentloaded",
        });
        await page.waitForFunction(
          () => document.body.innerText.includes("Học viên PTB"),
          null,
          { timeout: 10000 }
        );
        assert.equal(
          await page.getByTestId("spck-main-step3-submit").isEnabled(),
          true,
          "[G02-PTB] Exempt Session 14 eval-only class (rows=[]) must keep Step 3 enabled!"
        );
        assert.equal(
          await page.getByTestId("spck-submitbar-step3-submit").isEnabled(),
          true,
          "[G02-PTB] Exempt Session 14 eval-only class (rows=[]) must keep SubmitBar Step 3 enabled!"
        );
        await page.close();
      }
      console.log("  [PASS] CHROMIUM-E2E (ok, 503, offline, different-version, 503-then-recover, select-2, select-1, select-0, s14-select-0, ptb-exempt)");
    } finally {
      if (browser) await browser.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }

  console.log("\n✅ ALL v3.9.34 G01 / G02 / G03 UI & SPCK REGRESSION CHECKS PASSED 100%!");
  closeDb();
}

main()
  .catch((err) => {
    console.error("❌ test-audit-v3934-ui-spck FAILED:", err);
    process.exitCode = 1;
  })
  .finally(() => {
    try {
      fs.rmSync(TEMP_DIR, { recursive: true, force: true });
    } catch {}
  });
