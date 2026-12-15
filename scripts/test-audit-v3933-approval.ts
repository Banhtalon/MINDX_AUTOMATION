/**
 * Regression Test Suite — Audit v3.9.32 Remediation (v3.9.33):
 * F01 (No silent 409 auto-retry adoption), F02 (No silent app-shot replace & live SHA-256 approve check),
 * F03 (Zero DB writes on failed approve + BEGIN IMMEDIATE atomic commit),
 * F11 (100% read-only GET /api/spck/list & buildEnrichedClassSpckRecords + safe clearAbsentStudentSessionFailure),
 * F12 (MATCHING-HASH, CLEAR-OTHER, NOOP-REAPPROVED, TRANSFER-VERIFIED, S13-LINKS).
 *
 * 100% isolated in os.tmpdir(), 0 network calls, 0 touches to real data/.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import Module from "node:module";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import esbuild from "esbuild";

const REPO_ROOT = process.cwd();
const TEMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-audit-v3933-approval-"));
const CFG_DIR = path.join(TEMP_DIR, "data", "config");
const SPCK_ROOT = path.join(TEMP_DIR, "data", "spck");
fs.mkdirSync(CFG_DIR, { recursive: true });
fs.mkdirSync(SPCK_ROOT, { recursive: true });

(process.env as Record<string, string>).NODE_ENV = "test";
process.env.MINDX_DB_PATH = path.join(TEMP_DIR, "data", "audit_v3933.db");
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
const PNG_C = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgmNYAAAGwARcOGPiJAAAAAElFTkSuQmCC",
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

async function main() {
  // Stub studentPortalManager so offline test never touches live portal state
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
    computeSpckContentHash,
    getDb,
    sessionFeedbackRepo,
    spckSessionRepo,
    spckUploadRepo,
    studentRepo,
    verifySpckContentIntegrity,
  } = sqlite;
  const { buildEnrichedClassSpckRecords } = await import("../src/lib/spck/spck-list-helpers");
  const uiHelpers = await import("../src/lib/spck/spck-ui-helpers");
  const { POST: saveDraftPost } = await import("../src/app/api/spck/save-draft/route");
  const { POST: approvePost } = await import("../src/app/api/spck/approve/route");
  const { GET: listGet } = await import("../src/app/api/spck/list/route");

  const db = getDb();
  assert.equal(db.name, process.env.MINDX_DB_PATH);

  const seedStudent = (classId: string, studentId = "ST01", fullName = "Nguyễn Văn An", isActive = 1) => {
    studentRepo.upsert({ classId, studentId, fullName, isActive });
    return { classId, studentId };
  };

  const makeFolder = (classId: string, name: string, pngBytes: Buffer = PNG_A) => {
    const dir = path.join(SPCK_ROOT, classId, name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "thumb.png"), pngBytes);
    return dir;
  };

  const saveDraftDirect = (
    classId: string,
    sessionNumber: 12 | 13 | 14,
    folderName: string,
    custom: Record<string, any> = {},
    studentId = "ST01"
  ) => {
    const localFolderPath = makeFolder(classId, folderName);
    const res = spckSessionRepo.saveSessionDraft({
      ...seedStudent(classId, studentId),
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

  const approveDirect = (classId: string, sessionNumber: 12 | 13 | 14, studentId = "ST01") => {
    const res = spckSessionRepo.approveSessionDraft(classId, studentId, sessionNumber);
    assert.equal(res.success, true, res.reason || "approveSessionDraft failed");
    return res.record;
  };

  const postSaveDraft = async (payload: Record<string, any>) => {
    const resp = await saveDraftPost(
      makeLocalReq("http://127.0.0.1:3000/api/spck/save-draft", payload)
    );
    return { status: resp.status, json: await resp.json() };
  };

  // Extract real persistRowDraft & handleApproveAndUpload from page.tsx (same delimiters as approval.cjs)
  const pageSrc = fs.readFileSync(
    path.join(REPO_ROOT, "src/app/final-project/page.tsx"),
    "utf8"
  );
  const extractFn = (name: string, nextName: string) => {
    const a = pageSrc.indexOf(`  const ${name} = async (`);
    const b = pageSrc.indexOf(`  const ${nextName} = async (`, a);
    assert.ok(a > 0 && b > a, `Missing delimiter for ${name} .. ${nextName} in page.tsx`);
    return pageSrc.slice(a, b);
  };
  const compiledUiJs = esbuild.transformSync(
    `${extractFn("persistRowDraft", "handleReloadConflictRow")}\n${extractFn(
      "handleApproveAndUpload",
      "handleImportYoutubeProducts"
    )}\nglobalThis.__persist = persistRowDraft;\nglobalThis.__submit = handleApproveAndUpload;`,
    { loader: "tsx", target: "es2022" }
  ).code;

  async function runRealUiSubmit(
    classId: string,
    initialRow: any,
    options?: {
      sessionNumber?: 12 | 13 | 14;
      beforeSaveDraft?: () => void;
      beforeApprove?: () => void;
    }
  ) {
    const sessionNumber = options?.sessionNumber ?? 14;
    const students = studentRepo.findByClass(classId, false);
    const trace: string[] = [];
    const banners: string[] = [];
    let shown = [initialRow];
    let lastApproveItem: any = null;

    const ctx = vm.createContext({
      ...uiHelpers,
      students,
      rows: shown,
      duplicateStudentIds: new Set<string>(),
      selectedClassId: classId,
      activeUiClassId: classId,
      selectedSessionNumber: sessionNumber,
      clientDraftSequence: 0,
      pageSessionId: "TAB-A",
      latestRowSaveSequence: new Map<string, number>(),
      URL,
      setBannerMessage: (m: any) => {
        if (m?.text) banners.push(m.text);
      },
      setLastSubmissionSummary() {},
      setUploading() {},
      setActiveActionLabel() {},
      setSelectedStudentIds() {},
      setRows: (change: any) => {
        shown = typeof change === "function" ? change(shown) : change;
        (ctx as any).rows = shown;
      },
      async fetch(url: string, opt: any) {
        const body = JSON.parse(opt.body);
        if (url === "/api/spck/upload-lms") {
          trace.push("upload-lms (stub)");
          return Response.json({ success: false, error: "offline stub" });
        }
        if (url === "/api/spck/save-draft") {
          if (options?.beforeSaveDraft) options.beforeSaveDraft();
          const resp = await saveDraftPost(
            makeLocalReq(`http://127.0.0.1:3000${url}`, body)
          );
          trace.push(`save-draft ${resp.status}`);
          return resp;
        }
        if (url === "/api/spck/approve") {
          lastApproveItem = body.reviewedItems?.[0] ?? null;
          if (options?.beforeApprove) options.beforeApprove();
          const resp = await approvePost(
            makeLocalReq(`http://127.0.0.1:3000${url}`, body)
          );
          trace.push(`approve ${resp.status}`);
          return resp;
        }
        throw new Error(`Unexpected fetch URL: ${url}`);
      },
    });
    vm.runInContext(compiledUiJs, ctx);
    await (ctx as any).__submit([initialRow.assignedStudentId], true, sessionNumber);
    return {
      trace,
      shown: shown[0],
      lastApproveItem,
      banners,
      persist: (ctx as any).__persist,
      submit: (ctx as any).__submit,
      getShown: () => shown[0],
    };
  }

  console.log("=== [v3.9.33] AUDIT REMEDIATION SUITE: F01, F02, F03, F11, F12 ===");

  // =========================================================================
  // 1. F01: No silent 409 auto-retry adoption across submission fields
  // =========================================================================
  {
    // F01-stable control
    const c = "V3933-F01-STABLE";
    saveDraftDirect(c, 14, "ui", {
      relatedLinksJson: JSON.stringify([{ name: "Demo", url: "https://example.com/gameA" }]),
    });
    const tabA = uiHelpers.buildRowFromDbRecord(
      buildEnrichedClassSpckRecords(c, 14)[0] as any,
      studentRepo.findOne("ST01", c),
      14
    );
    const res = await runRealUiSubmit(c, tabA);
    assert.deepEqual(res.trace, ["save-draft 200", "approve 200", "upload-lms (stub)"]);
    assert.equal(spckSessionRepo.findOne(c, "ST01", 14)?.draftStatus, "APPROVED");

    // F01-links: Tab B changes relatedLinks -> Tab A MUST stop at 409 (0 retry, 0 approve, 0 upload)
    const cLinks = "V3933-F01-LINKS";
    saveDraftDirect(cLinks, 14, "ui", {
      relatedLinksJson: JSON.stringify([{ name: "Demo", url: "https://example.com/gameA" }]),
    });
    const tabALinks = uiHelpers.buildRowFromDbRecord(
      buildEnrichedClassSpckRecords(cLinks, 14)[0] as any,
      studentRepo.findOne("ST01", cLinks),
      14
    );
    const bSaveLinks = await postSaveDraft({
      classId: cLinks,
      studentId: "ST01",
      sessionNumber: 14,
      expectedVersion: tabALinks.draftVersion,
      relatedLinks: [{ name: "Demo", url: "https://example.com/gameB" }],
    });
    assert.equal(bSaveLinks.status, 200);
    const resLinks = await runRealUiSubmit(cLinks, tabALinks);
    assert.deepEqual(resLinks.trace, ["save-draft 409"]);
    assert.equal(spckSessionRepo.findOne(cLinks, "ST01", 14)?.draftStatus, "WAITING_APPROVAL");
    assert.ok(resLinks.shown.relatedLinksText.includes("https://example.com/gameB"));

    // F01-clearThumb: Tab B clears thumbnailPath -> Tab A MUST stop at 409 and NOT resurrect thumb
    const cClear = "V3933-F01-CLEARTHUMB";
    saveDraftDirect(cClear, 14, "ui");
    const tabAClear = uiHelpers.buildRowFromDbRecord(
      buildEnrichedClassSpckRecords(cClear, 14)[0] as any,
      studentRepo.findOne("ST01", cClear),
      14
    );
    const bSaveClear = await postSaveDraft({
      classId: cClear,
      studentId: "ST01",
      sessionNumber: 14,
      expectedVersion: tabAClear.draftVersion,
      thumbnailPath: "",
    });
    assert.equal(bSaveClear.status, 200);
    const resClear = await runRealUiSubmit(cClear, tabAClear);
    assert.deepEqual(resClear.trace, ["save-draft 409"]);
    assert.equal(spckSessionRepo.findOne(cClear, "ST01", 14)?.thumbnailPath, "");
    assert.equal(resClear.shown.thumbnailPath, "");
    assert.equal(spckSessionRepo.findOne(cClear, "ST01", 14)?.draftStatus, "WAITING_APPROVAL");

    // F01-screenshots & attachments diff -> MUST stop at 409
    const cMedia = "V3933-F01-MEDIA";
    const mDir = makeFolder(cMedia, "ui");
    const shot1 = path.join(mDir, "shot1.png");
    const shot2 = path.join(mDir, "shot2.png");
    const att1 = path.join(mDir, "main.py");
    fs.writeFileSync(shot1, PNG_A);
    fs.writeFileSync(shot2, PNG_B);
    fs.writeFileSync(att1, "print('hi')\n", "utf8");
    saveDraftDirect(cMedia, 14, "ui", {
      screenshotsJson: JSON.stringify([shot1]),
      attachmentsJson: JSON.stringify([att1]),
    });
    const tabAMedia = uiHelpers.buildRowFromDbRecord(
      buildEnrichedClassSpckRecords(cMedia, 14)[0] as any,
      studentRepo.findOne("ST01", cMedia),
      14
    );
    const bSaveMedia = await postSaveDraft({
      classId: cMedia,
      studentId: "ST01",
      sessionNumber: 14,
      expectedVersion: tabAMedia.draftVersion,
      screenshots: [shot1, shot2],
    });
    assert.equal(bSaveMedia.status, 200);
    const resMedia = await runRealUiSubmit(cMedia, tabAMedia);
    assert.deepEqual(resMedia.trace, ["save-draft 409"]);
    assert.equal(spckSessionRepo.findOne(cMedia, "ST01", 14)?.draftStatus, "WAITING_APPROVAL");

    // F01-identical-version-bump: only draftVersion bumped while ALL fields + hashes match -> auto-retry succeeds
    const cIdBump = "V3933-F01-IDENTICAL-BUMP";
    saveDraftDirect(cIdBump, 14, "ui");
    const tabABump = uiHelpers.buildRowFromDbRecord(
      buildEnrichedClassSpckRecords(cIdBump, 14)[0] as any,
      studentRepo.findOne("ST01", cIdBump),
      14
    );
    db.prepare(
      `UPDATE spck_session_submissions SET draftVersion = draftVersion + 1 WHERE classId = ? AND studentId = 'ST01' AND sessionNumber = 14`
    ).run(cIdBump);
    const resBump = await runRealUiSubmit(cIdBump, tabABump);
    assert.deepEqual(resBump.trace, [
      "save-draft 409",
      "save-draft 200",
      "approve 200",
      "upload-lms (stub)",
    ]);
    assert.equal(spckSessionRepo.findOne(cIdBump, "ST01", 14)?.draftStatus, "APPROVED");
    console.log("  [PASS] F01 (stable, links, clearThumb, screenshots/attachments diff, identical-bump)");
  }

  // =========================================================================
  // 2. F02: Live file SHA-256 verification + no silent app-shot replacement
  // =========================================================================
  {
    // F02-samePath (modified right before approve)
    const cSame = "V3933-F02-SAMEPATH";
    const orig = saveDraftDirect(cSame, 14, "ui");
    const tabA = uiHelpers.buildRowFromDbRecord(
      buildEnrichedClassSpckRecords(cSame, 14)[0] as any,
      studentRepo.findOne("ST01", cSame),
      14
    );
    const res = await runRealUiSubmit(cSame, tabA, {
      beforeApprove: () => fs.writeFileSync(orig.thumbnailPath, PNG_B),
    });
    assert.deepEqual(res.trace, ["save-draft 200", "approve 409"]);
    assert.equal(spckSessionRepo.findOne(cSame, "ST01", 14)?.draftStatus, "WAITING_APPROVAL");

    // F02-samePath-before-saveDraft (modified BEFORE save-draft, after list)
    const cPreSave = "V3933-F02-PRESAVE";
    const origPre = saveDraftDirect(cPreSave, 14, "ui");
    const tabAPre = uiHelpers.buildRowFromDbRecord(
      buildEnrichedClassSpckRecords(cPreSave, 14)[0] as any,
      studentRepo.findOne("ST01", cPreSave),
      14
    );
    const resPre = await runRealUiSubmit(cPreSave, tabAPre, {
      beforeSaveDraft: () => fs.writeFileSync(origPre.thumbnailPath, PNG_C),
    });
    assert.deepEqual(resPre.trace, ["save-draft 200", "approve 409"]);
    assert.equal(spckSessionRepo.findOne(cPreSave, "ST01", 14)?.draftStatus, "WAITING_APPROVAL");

    // F02-attachment-modified in-place
    const cAtt = "V3933-F02-ATTACHMENT";
    const attDir = makeFolder(cAtt, "ui");
    const attFile = path.join(attDir, "app.py");
    fs.writeFileSync(attFile, "print('v1')\n", "utf8");
    saveDraftDirect(cAtt, 14, "ui", { attachmentsJson: JSON.stringify([attFile]) });
    const tabAAtt = uiHelpers.buildRowFromDbRecord(
      buildEnrichedClassSpckRecords(cAtt, 14)[0] as any,
      studentRepo.findOne("ST01", cAtt),
      14
    );
    const resAtt = await runRealUiSubmit(cAtt, tabAAtt, {
      beforeApprove: () => fs.writeFileSync(attFile, "print('v2_tampered')\n", "utf8"),
    });
    assert.deepEqual(resAtt.trace, ["save-draft 200", "approve 409"]);
    assert.equal(spckSessionRepo.findOne(cAtt, "ST01", 14)?.draftStatus, "WAITING_APPROVAL");

    // F02-replaceShot: delete app_01_old and create app_02_new -> reject 409, 0 DB mutation!
    const cRep = "V3933-F02-REPLACESHOT";
    const baseDir = makeFolder(cRep, "ui");
    const shotsDir = path.join(baseDir, "_spck_app_shots");
    fs.mkdirSync(shotsDir, { recursive: true });
    const oldShot = path.join(shotsDir, "app_01_old_ffffff.png");
    const newShot = path.join(shotsDir, "app_02_new_dddddd.png");
    fs.writeFileSync(oldShot, PNG_A);
    saveDraftDirect(cRep, 14, "ui", { thumbnailPath: oldShot });
    const tabARep = uiHelpers.buildRowFromDbRecord(
      buildEnrichedClassSpckRecords(cRep, 14)[0] as any,
      studentRepo.findOne("ST01", cRep),
      14
    );
    const resRep = await runRealUiSubmit(cRep, tabARep, {
      beforeApprove: () => {
        fs.unlinkSync(oldShot);
        fs.writeFileSync(newShot, PNG_B);
      },
    });
    assert.deepEqual(resRep.trace, ["save-draft 200", "approve 409"]);
    const afterRep = spckSessionRepo.findOne(cRep, "ST01", 14)!;
    assert.equal(afterRep.draftStatus, "WAITING_APPROVAL");
    assert.equal(afterRep.thumbnailPath, oldShot, "DB thumbnailPath must NOT be silently healed to app_02_new!");
    console.log("  [PASS] F02 (samePath thumb/preSave/attachment, replaceShot 409 + 0 silent heal)");
  }

  // =========================================================================
  // 3. F03: Zero DB writes on failed approve + BEGIN IMMEDIATE atomic commit
  // =========================================================================
  {
    const c = "V3933-F03-ZERO-WRITES";
    const xDir = makeFolder(c, "X");
    const shotFolder = path.join(xDir, "_spck_app_shots");
    fs.mkdirSync(shotFolder, { recursive: true });
    const oldShot = path.join(shotFolder, "app_01_old_ffffff.png");
    const newShot = path.join(shotFolder, "app_02_new_dddddd.png");
    fs.writeFileSync(newShot, PNG_B);
    const reviewed12 = saveDraftDirect(c, 12, "X", {
      thumbnailPath: oldShot,
      attachmentsJson: JSON.stringify([path.join(xDir, "missing.py")]),
    });
    const row14Before = saveDraftDirect(c, 14, "Y", {
      attachmentsJson: "[]",
      screenshotsJson: "[]",
    });
    const sharedBefore = spckUploadRepo.findOne(c, "ST01")!;
    const changesBefore = (db.prepare("SELECT total_changes() n").get() as { n: number }).n;

    const resp = await approvePost(
      makeLocalReq("http://127.0.0.1:3000/api/spck/approve", {
        classId: c,
        sessionNumber: 12,
        studentIds: ["ST01"],
        reviewedItems: [reviewed12],
      })
    );
    const changesAfter = (db.prepare("SELECT total_changes() n").get() as { n: number }).n;
    assert.equal(resp.status, 400);
    assert.equal(changesAfter - changesBefore, 0, "Failed approve MUST execute 0 SQLite writes!");
    assert.deepEqual(spckUploadRepo.findOne(c, "ST01"), sharedBefore);
    assert.deepEqual(spckSessionRepo.findOne(c, "ST01", 12), reviewed12);
    assert.deepEqual(spckSessionRepo.findOne(c, "ST01", 14), row14Before);

    // Uninitialized session row + failed approve -> still 0 SQLite writes (no INSERT into spck_session_submissions)
    const cUninit = "V3933-F03-UNINIT";
    seedStudent(cUninit, "ST01");
    const uDir = makeFolder(cUninit, "U");
    spckUploadRepo.upsert({
      classId: cUninit,
      studentId: "ST01",
      localFolderPath: uDir,
      matchScore: 1,
      isConfirmedByTeacher: 1,
      projectTitle: "Project U",
      thumbnailPath: path.join(uDir, "missing_thumb.png"),
      screenshotsJson: "[]",
      attachmentsJson: "[]",
      youtubeUrlsJson: "[]",
      relatedLinksJson: "[]",
      teacherComment: "Nhận xét U",
      contentHash: "",
      status: "WAITING_APPROVAL",
      verifiedAt: null,
      errorMessage: null,
    });
    const cBefore2 = (db.prepare("SELECT total_changes() n").get() as { n: number }).n;
    const uninitResp = await approvePost(
      makeLocalReq("http://127.0.0.1:3000/api/spck/approve", {
        classId: cUninit,
        sessionNumber: 14,
        studentIds: ["ST01"],
        reviewedItems: [
          {
            studentId: "ST01",
            draftVersion: 1,
            localFolderPath: uDir,
            isConfirmedByTeacher: 1,
            projectTitle: "Project U",
            thumbnailPath: path.join(uDir, "missing_thumb.png"),
            screenshotsJson: "[]",
            attachmentsJson: "[]",
            youtubeUrlsJson: "[]",
            relatedLinksJson: "[]",
            teacherComment: "Nhận xét U",
          },
        ],
      })
    );
    const cAfter2 = (db.prepare("SELECT total_changes() n").get() as { n: number }).n;
    assert.equal(uninitResp.status, 400);
    assert.equal(cAfter2 - cBefore2, 0);
    assert.equal(spckSessionRepo.findOne(cUninit, "ST01", 14), undefined);
    console.log("  [PASS] F03 (0 DB writes on 400 failed approve & uninitialized session)");
  }

  // =========================================================================
  // 4. F11: 100% Read-Only GET /api/spck/list & buildEnrichedClassSpckRecords
  // =========================================================================
  {
    // LIST-ABSENT: S12 FAILED, S14 APPROVED, S12 ABSENT -> 0 SQLite writes on list
    const c = "V3933-F11-ABSENT";
    saveDraftDirect(c, 12, "v1");
    const a12 = approveDirect(c, 12);
    assert.equal(spckUploadRepo.recordSessionFailure(c, "ST01", 12, a12.approvedContentHash, "err").changes, 1);
    saveDraftDirect(c, 14, "v2");
    approveDirect(c, 14);
    sessionFeedbackRepo.upsert({
      classId: c,
      studentId: "ST01",
      sessionId: `${c}_SESS_12`,
      attendanceStatus: "ABSENT",
      quickTagsJson: "[]",
      teacherNote: "",
      finalText: "",
      status: "DRAFT",
      contentHash: "",
    });
    const sharedBefore = spckUploadRepo.findOne(c, "ST01")!;
    const s12Before = spckSessionRepo.findOne(c, "ST01", 12)!;
    const chBefore = (db.prepare("SELECT total_changes() n").get() as { n: number }).n;

    const enriched = buildEnrichedClassSpckRecords(c, 14);
    assert.equal(enriched.length, 1);
    const getResp = await listGet(
      makeLocalReq(`http://127.0.0.1:3000/api/spck/list?classId=${c}&sessionNumber=14`, undefined, "GET")
    );
    assert.equal(getResp.status, 200);
    const chAfter = (db.prepare("SELECT total_changes() n").get() as { n: number }).n;
    assert.equal(chAfter - chBefore, 0, "GET /api/spck/list & buildEnrichedClassSpckRecords MUST execute 0 SQLite writes!");
    assert.deepEqual(spckUploadRepo.findOne(c, "ST01"), sharedBefore);
    assert.deepEqual(spckSessionRepo.findOne(c, "ST01", 12), s12Before);

    // Re-approved S12 after older FAILED + marked ABSENT -> direct clearAbsentStudentSessionFailure ALSO preserves S12 & S14!
    const cReapp = "V3933-F11-REAPPROVED";
    saveDraftDirect(cReapp, 12, "v1");
    const first12 = approveDirect(cReapp, 12);
    spckUploadRepo.recordSessionFailure(cReapp, "ST01", 12, first12.approvedContentHash, "old err");
    const reapp12 = approveDirect(cReapp, 12);
    saveDraftDirect(cReapp, 14, "v2");
    approveDirect(cReapp, 14);
    sessionFeedbackRepo.upsert({
      classId: cReapp,
      studentId: "ST01",
      sessionId: `${cReapp}_SESS_12`,
      attendanceStatus: "ABSENT",
      quickTagsJson: "[]",
      teacherNote: "",
      finalText: "",
      status: "DRAFT",
      contentHash: "",
    });
    spckSessionRepo.clearAbsentStudentSessionFailure(cReapp, "ST01", 12);
    const s12AfterClear = spckSessionRepo.findOne(cReapp, "ST01", 12)!;
    assert.equal(s12AfterClear.draftStatus, "APPROVED");
    assert.equal(s12AfterClear.approvedContentHash, reapp12.approvedContentHash);
    const sharedAfterClear = spckUploadRepo.findOne(cReapp, "ST01")!;
    assert.equal(sharedAfterClear.status, "APPROVED");
    assert.equal(sharedAfterClear.approvedSessionNumber, 14);
    assert.equal(verifySpckContentIntegrity(sharedAfterClear), true);

    // Missing S14 & inactive student -> 0 writes on GET /api/spck/list
    const cMiss = "V3933-F11-MISSING";
    seedStudent(cMiss, "ST01", "Học viên Nghỉ", 0);
    const mDir = makeFolder(cMiss, "M");
    spckUploadRepo.upsert({
      classId: cMiss,
      studentId: "ST01",
      localFolderPath: mDir,
      matchScore: 1,
      isConfirmedByTeacher: 1,
      projectTitle: "M",
      thumbnailPath: path.join(mDir, "thumb.png"),
      screenshotsJson: "[]",
      attachmentsJson: "[]",
      youtubeUrlsJson: "[]",
      relatedLinksJson: "[]",
      teacherComment: "",
      contentHash: "",
      status: "DRAFT",
      verifiedAt: null,
      errorMessage: null,
    });
    const chMissBefore = (db.prepare("SELECT total_changes() n").get() as { n: number }).n;
    const missResp = await listGet(
      makeLocalReq(`http://127.0.0.1:3000/api/spck/list?classId=${cMiss}&sessionNumber=14`, undefined, "GET")
    );
    assert.equal(missResp.status, 200);
    const chMissAfter = (db.prepare("SELECT total_changes() n").get() as { n: number }).n;
    assert.equal(chMissAfter - chMissBefore, 0);
    assert.equal(spckSessionRepo.findOne(cMiss, "ST01", 14), undefined);
    console.log("  [PASS] F11 (0 SQLite writes on GET list/absent/missing/inactive + safe clearAbsentStudentSessionFailure)");
  }

  // =========================================================================
  // 5. F12: MATCHING-HASH, CLEAR-OTHER, NOOP-REAPPROVED, TRANSFER-VERIFIED, S13-LINKS
  // =========================================================================
  {
    // MATCHING-HASH
    const cMatch = "V3933-F12-MATCHHASH";
    saveDraftDirect(cMatch, 12, "x");
    const a12 = approveDirect(cMatch, 12);
    saveDraftDirect(cMatch, 14, "x");
    const b14 = approveDirect(cMatch, 14);
    assert.equal(a12.approvedContentHash, b14.approvedContentHash);
    assert.equal(spckUploadRepo.markVerified(cMatch, "ST01", a12.approvedContentHash, 12, "WORK-12").changes, 1);
    const sharedMatch = spckUploadRepo.findOne(cMatch, "ST01")!;
    assert.equal(sharedMatch.status, "APPROVED");
    assert.equal(sharedMatch.approvedSessionNumber, 14);
    assert.equal(sharedMatch.verifiedAt, null);
    assert.equal(spckSessionRepo.findOne(cMatch, "ST01", 12)?.draftStatus, "VERIFIED");
    assert.equal(spckSessionRepo.findOne(cMatch, "ST01", 14)?.draftStatus, "APPROVED");

    // CLEAR-OTHER
    const cClearOther = "V3933-F12-CLEAROTHER";
    saveDraftDirect(cClearOther, 12, "x");
    const ca12 = approveDirect(cClearOther, 12);
    assert.equal(spckUploadRepo.markVerified(cClearOther, "ST01", ca12.approvedContentHash, 12, "WORK-12").changes, 1);
    saveDraftDirect(cClearOther, 14, "y");
    approveDirect(cClearOther, 14);
    spckSessionRepo.clearSessionSubmissionHistory(cClearOther, "ST01", 12, {
      clearUnverifiedReceipt: true,
    });
    const sharedCO = spckUploadRepo.findOne(cClearOther, "ST01")!;
    assert.equal(sharedCO.status, "APPROVED");
    assert.equal(sharedCO.approvedSessionNumber, 14);
    assert.ok(Boolean(sharedCO.contentHash));
    assert.equal(spckSessionRepo.findOne(cClearOther, "ST01", 12)?.draftStatus, "WAITING_APPROVAL");
    assert.equal(spckSessionRepo.findOne(cClearOther, "ST01", 14)?.draftStatus, "APPROVED");

    // NOOP-CONTROL & NOOP-REAPPROVED (+ real byte drift on APPROVED still demotes)
    const cNoop = "V3933-F12-NOOP";
    const nRow = saveDraftDirect(cNoop, 14, "x");
    const na = approveDirect(cNoop, 14);
    assert.equal(spckUploadRepo.markVerified(cNoop, "ST01", na.approvedContentHash, 14, "WORK-14").changes, 1);
    const noopCtrl = spckSessionRepo.saveSessionDraft({
      classId: cNoop,
      studentId: "ST01",
      sessionNumber: 14,
      updateSharedPool: false,
    });
    assert.equal(noopCtrl.record.draftStatus, "VERIFIED");
    spckSessionRepo.saveSessionDraft({
      classId: cNoop,
      studentId: "ST01",
      sessionNumber: 14,
      teacherComment: "Nhận xét mới B đã duyệt",
      updateSharedPool: false,
    });
    const nb = approveDirect(cNoop, 14);
    const nx1 = spckSessionRepo.saveSessionDraft({
      classId: cNoop,
      studentId: "ST01",
      sessionNumber: 14,
      expectedVersion: nb.draftVersion,
      updateSharedPool: false,
    }).record;
    const nx2 = spckSessionRepo.saveSessionDraft({
      classId: cNoop,
      studentId: "ST01",
      sessionNumber: 14,
      expectedVersion: nx1.draftVersion,
      updateSharedPool: false,
    }).record;
    assert.equal(nx1.draftStatus, "APPROVED");
    assert.equal(nx1.draftVersion, nb.draftVersion);
    assert.equal(nx2.draftStatus, "APPROVED");
    assert.equal(nx2.draftVersion, nb.draftVersion);
    assert.equal(computeSpckContentHash(nx2), nb.approvedContentHash);
    // Real disk byte drift on APPROVED B still demotes to WAITING_APPROVAL
    fs.writeFileSync(nRow.thumbnailPath, PNG_B);
    const nxDrift = spckSessionRepo.saveSessionDraft({
      classId: cNoop,
      studentId: "ST01",
      sessionNumber: 14,
      expectedVersion: nx2.draftVersion,
      updateSharedPool: false,
    }).record;
    assert.equal(nxDrift.draftStatus, "WAITING_APPROVAL");
    assert.equal(nxDrift.draftVersion, nx2.draftVersion + 1);

    // TRANSFER-VERIFIED
    const cTrans = "V3933-F12-TRANSFER";
    saveDraftDirect(cTrans, 14, "X");
    const ta = approveDirect(cTrans, 14);
    assert.equal(spckUploadRepo.markVerified(cTrans, "ST01", ta.approvedContentHash, 14, "WORK-14").changes, 1);
    const beforeT = spckSessionRepo.findOne(cTrans, "ST01", 14)!;
    seedStudent(cTrans, "ST02", "Trần Bình");
    const transRes = await postSaveDraft({
      classId: cTrans,
      studentId: "ST02",
      sessionNumber: 14,
      localFolderPath: beforeT.localFolderPath,
      isConfirmedByTeacher: true,
      reassignFolder: true,
      reassignFromStudentId: "ST01",
      reassignFromExpectedVersion: beforeT.draftVersion,
      expectedVersion: 1,
    });
    assert.equal(transRes.status, 200);
    const afterT = spckSessionRepo.findOne(cTrans, "ST01", 14)!;
    assert.equal(afterT.draftStatus, "WAITING_APPROVAL");
    assert.equal(afterT.approvedAt, null);
    assert.equal(afterT.approvedSnapshotJson, "{}");
    assert.equal(afterT.approvedContentHash, "");
    assert.equal(afterT.lastVerifiedLmsWorkId, "WORK-14");
    assert.ok(Boolean(afterT.lastVerifiedAt));
    const listAfterT = buildEnrichedClassSpckRecords(cTrans, 14).find((r) => r.studentId === "ST01")!;
    assert.equal(listAfterT.status, "WAITING_APPROVAL");

    // S13-LINKS (strip by default when switching folder from inherited S12, keep when opt-in)
    const cLinks13 = "V3933-F12-S13LINKS";
    const yt = ["https://www.youtube.com/watch?v=ABCDEFGHIJK"];
    const rel = [{ name: "Game X", url: "https://example.com/ProjectX" }];
    saveDraftDirect(cLinks13, 12, "X", {
      youtubeUrlsJson: JSON.stringify(yt),
      relatedLinksJson: JSON.stringify(rel),
    });
    saveDraftDirect(cLinks13, 14, "Y", { youtubeUrlsJson: "[]", relatedLinksJson: "[]" });
    assert.equal(spckSessionRepo.findOne(cLinks13, "ST01", 13), undefined);
    const s13Res = await postSaveDraft({
      classId: cLinks13,
      studentId: "ST01",
      sessionNumber: 13,
      localFolderPath: makeFolder(cLinks13, "Z"),
      youtubeUrls: yt,
      relatedLinks: rel,
      expectedVersion: 1,
    });
    assert.equal(s13Res.status, 200);
    const s13Row = spckSessionRepo.findOne(cLinks13, "ST01", 13)!;
    assert.equal(s13Row.youtubeUrlsJson, "[]");
    assert.equal(s13Row.relatedLinksJson, "[]");

    // Opt-in keepExistingLinksOnFolderChange: true keeps links
    const cLinks13Keep = "V3933-F12-S13LINKS-KEEP";
    saveDraftDirect(cLinks13Keep, 12, "X", {
      youtubeUrlsJson: JSON.stringify(yt),
      relatedLinksJson: JSON.stringify(rel),
    });
    saveDraftDirect(cLinks13Keep, 14, "Y", { youtubeUrlsJson: "[]", relatedLinksJson: "[]" });
    const s13KeepRes = await postSaveDraft({
      classId: cLinks13Keep,
      studentId: "ST01",
      sessionNumber: 13,
      localFolderPath: makeFolder(cLinks13Keep, "Z"),
      youtubeUrls: yt,
      relatedLinks: rel,
      keepExistingLinksOnFolderChange: true,
      expectedVersion: 1,
    });
    assert.equal(s13KeepRes.status, 200);
    const s13KeepRow = spckSessionRepo.findOne(cLinks13Keep, "ST01", 13)!;
    assert.deepEqual(JSON.parse(s13KeepRow.youtubeUrlsJson), yt);
    assert.deepEqual(JSON.parse(s13KeepRow.relatedLinksJson), rel);
    console.log("  [PASS] F12 (MATCHING-HASH, CLEAR-OTHER, NOOP-REAPPROVED, TRANSFER-VERIFIED, S13-LINKS)");
  }

  // Silence unused import check on calculateSha256
  assert.equal(calculateSha256(PNG_A).length, 64);

  closeDb();
  console.log("\n✅ ALL v3.9.33 APPROVAL / LIST / DB REGRESSION CHECKS PASSED 100%!");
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
