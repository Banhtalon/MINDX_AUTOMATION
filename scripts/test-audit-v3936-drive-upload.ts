/**
 * MINDX AUTOMATION BOT — ISOLATED REGRESSION SUITE FOR AUDIT v3.9.36 DRIVE UPLOADER
 * Covers Audit v3.9.35 findings: I11, I12, I13 (+I15 blind Delete), I16, I17, I23.
 * 100% isolated in `os.tmpdir()`, zero live network, zero mutation of real `data/`.
 */

import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import AdmZip from "adm-zip";
import { chromium } from "playwright";

const ROOT = process.cwd();

function sha256IfExists(p: string): string | null {
  return fs.existsSync(p)
    ? crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex")
    : null;
}

const PROTECTED_REAL_FILES = [
  path.join(ROOT, "data", "mindx_bot.db"),
  path.join(ROOT, "data", "running_classes.json"),
  path.join(ROOT, "data", "config", "lms_class_ids.json"),
  path.join(ROOT, "data", "config", "grading_rubrics.json"),
  path.join(ROOT, "next-env.d.ts"),
];
const PROTECTED_SHA_BEFORE = new Map<string, string | null>(
  PROTECTED_REAL_FILES.map((p) => [p, sha256IfExists(p)])
);

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-v3936-drive-upload-"));
const tempConfigDir = path.join(tempRoot, "config");
const tempRoleDir = path.join(tempRoot, "roles");
fs.mkdirSync(tempConfigDir, { recursive: true });
fs.mkdirSync(tempRoleDir, { recursive: true });

fs.copyFileSync(
  path.join(ROOT, "data", "config", "default-spck-thumbnail.png"),
  path.join(tempConfigDir, "default-spck-thumbnail.png")
);
fs.writeFileSync(path.join(tempRoot, "running_classes.json"), "[]\n", "utf8");
fs.writeFileSync(path.join(tempConfigDir, "lms_class_ids.json"), "{}\n", "utf8");

(process.env as Record<string, string>).NODE_ENV = "test";
process.env.MINDX_DB_PATH = path.join(tempRoot, "v3936_drive.db");
process.env.MINDX_CONFIG_DIR = tempConfigDir;
process.env.MINDX_RUNNING_CLASSES_PATH = path.join(tempRoot, "running_classes.json");
process.env.MINDX_LMS_CLASS_IDS_PATH = path.join(tempConfigDir, "lms_class_ids.json");
process.env.MINDX_ROLE_STATE_DIR = tempRoleDir;
process.env.ALLOWED_LOCAL_DIRS = tempRoot;
process.env.MINDX_ALLOWED_EXTRA_PATHS = tempRoot;
process.env.MINDX_DISABLE_PORTAL_TUNNEL = "1";
process.env.GEMINI_API_KEY = "DUMMY_OFFLINE_ONLY";

const origFetch = globalThis.fetch;
globalThis.fetch = (async () => {
  throw new Error("Network blocked in test-audit-v3936-drive-upload.ts");
}) as typeof fetch;

function makeReq(url: string, body: unknown): Request {
  return new Request(url, {
    method: "POST",
    headers: {
      host: "127.0.0.1:3000",
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
}

async function main(): Promise<void> {
  const unhandledRejections: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandledRejections.push(reason);
  process.on("unhandledRejection", onUnhandled);

  const { closeDb, getDb, spckSessionRepo, spckUploadRepo, studentRepo } = await import(
    "../src/lib/db/sqlite"
  );
  const { BrowserManager } = await import("../src/lib/playwright/browser-manager");
  const { taskQueue } = await import("../src/lib/queue/task-queue");
  const uploadDriveRouteModule = await import("../src/app/api/spck/upload-drive/route");
  const { POST: uploadDrivePost } = uploadDriveRouteModule;
  const { POST: saveDraftPost } = await import("../src/app/api/spck/save-draft/route");
  const {
    detectForeignClassCodeInDriveUploadFolderTitle,
    doesDriveUploadFolderTitleMatchClassId,
    extractDriveUploadFolderNameFromPageTitle,
    moveDriveItemToTrash,
    prepareStudentZipBundleAndStandaloneMediaForDrive,
    SpckDriveUploader,
  } = await import("../src/lib/playwright/spck-drive-uploader");

  const origGetPage = BrowserManager.prototype.getPage;
  let browser: Awaited<ReturnType<typeof chromium.launch>> | null = null;

  try {
    console.log("🚀 BẮT ĐẦU KIỂM THỬ CÔ LẬP AUDIT v3.9.36 DRIVE UPLOADER (I11, I12, I13, I16, I17, I23)");

    // =========================================================================
    // 0. Route export audit: 0 non-route exports in upload-drive/route.ts
    // =========================================================================
    console.log("\n[0] Kiểm tra 0 non-route exports trong src/app/api/spck/upload-drive/route.ts...");
    const exportedKeys = Object.keys(uploadDriveRouteModule).filter((k) => k !== "default");
    assert.deepEqual(exportedKeys, ["POST"], `Unexpected route exports: ${JSON.stringify(exportedKeys)}`);
    console.log("  -> PASS [0].");

    // =========================================================================
    // 1. I12 unit tests: exact token-boundary class-code matching & foreign detection
    // =========================================================================
    console.log("\n[1] Kiểm tra I12 khớp biên token mã lớp & từ chối mã lớp ngoại lai...");
    assert.equal(
      extractDriveUploadFolderNameFromPageTitle("VT-C4K-JSA13 - Google Drive"),
      "VT-C4K-JSA13"
    );
    assert.equal(doesDriveUploadFolderTitleMatchClassId("VT-C4K-JSA13 - Google Drive", "VT-C4K-JSA13"), true);
    assert.equal(doesDriveUploadFolderTitleMatchClassId("2026 - VT-C4K-JSA13 - Google Drive", "VT-C4K-JSA13"), true);
    assert.equal(doesDriveUploadFolderTitleMatchClassId("VT-C4K-JSA130 - Google Drive", "VT-C4K-JSA13"), false);
    assert.equal(doesDriveUploadFolderTitleMatchClassId("VT-C4K-JSA13-HB - Google Drive", "VT-C4K-JSA13"), false);
    assert.equal(doesDriveUploadFolderTitleMatchClassId("HN-C4K-JSA13 / VT-C4K-JSA13 - Google Drive", "VT-C4K-JSA13"), false);
    assert.equal(detectForeignClassCodeInDriveUploadFolderTitle("VT-C4K-JSA130 - Google Drive", "VT-C4K-JSA13"), "VT-C4K-JSA130");
    assert.equal(detectForeignClassCodeInDriveUploadFolderTitle("VT-C4K-JSA13-HB - Google Drive", "VT-C4K-JSA13"), "VT-C4K-JSA13-HB");
    assert.equal(detectForeignClassCodeInDriveUploadFolderTitle("HN-C4K-JSA13 / VT-C4K-JSA13 - Google Drive", "VT-C4K-JSA13"), "HN-C4K-JSA13");
    assert.equal(detectForeignClassCodeInDriveUploadFolderTitle("JSA130 - Google Drive", "VT-C4K-JSA13"), "JSA130");
    assert.equal(detectForeignClassCodeInDriveUploadFolderTitle("2. JSA - Google Drive", "VT-C4K-JSA13"), null);
    assert.equal(doesDriveUploadFolderTitleMatchClassId("2. JSA - Google Drive", "VT-C4K-JSA13"), false);
    assert.equal(detectForeignClassCodeInDriveUploadFolderTitle("CODING - SPCK - Google Drive", "VT-C4K-JSA13"), null);
    console.log("  -> PASS [1].");

    // =========================================================================
    // 2. I17: Empty / whitespace / non-array studentIds & empty studentId
    // =========================================================================
    console.log("\n[2] Kiểm tra I17 chặn danh sách học viên rỗng / sai kiểu ở route & uploader...");
    {
      const cid = "VT-C4K-JSA80";
      const stuDir = path.join(tempRoot, cid, "A-B14");
      fs.mkdirSync(stuDir, { recursive: true });
      const pyFile = path.join(stuDir, "A-B14.py");
      fs.writeFileSync(pyFile, 'print("A")\n', "utf8");
      studentRepo.upsert({ classId: cid, studentId: "A", fullName: "Nguyen An", isActive: 1 });
      spckUploadRepo.upsert({
        classId: cid,
        studentId: "A",
        localFolderPath: stuDir,
        matchScore: 1,
        isConfirmedByTeacher: 1,
        projectTitle: "Demo A",
        baseProjectTitle: "Demo A",
        thumbnailPath: path.join(tempConfigDir, "default-spck-thumbnail.png"),
        screenshotsJson: "[]",
        attachmentsJson: JSON.stringify([pyFile]),
        youtubeUrlsJson: "[]",
        relatedLinksJson: "[]",
        teacherComment: "OK",
        status: "WAITING_APPROVAL",
        contentHash: "",
      });

      let browserTouches = 0;
      BrowserManager.prototype.getPage = async () => {
        browserTouches += 1;
        throw new Error("MUST NOT touch browser on empty/invalid studentIds!");
      };

      const invalidPayloads: Array<Record<string, unknown>> = [
        { classId: cid, sessionNumber: 14, driveFolderUrl: "https://drive.google.com/drive/folders/Parent123456789012345", studentIds: [] },
        { classId: cid, sessionNumber: 14, driveFolderUrl: "https://drive.google.com/drive/folders/Parent123456789012345", studentIds: ["", "   "] },
        { classId: cid, sessionNumber: 14, driveFolderUrl: "https://drive.google.com/drive/folders/Parent123456789012345", studentIds: "A" },
        { classId: cid, sessionNumber: 14, driveFolderUrl: "https://drive.google.com/drive/folders/Parent123456789012345", studentIds: null },
        { classId: cid, sessionNumber: 14, driveFolderUrl: "https://drive.google.com/drive/folders/Parent123456789012345", studentId: "" },
        { classId: cid, sessionNumber: 14, driveFolderUrl: "https://drive.google.com/drive/folders/Parent123456789012345", studentId: "   " },
        { classId: cid, sessionNumber: 14, driveFolderUrl: "https://drive.google.com/drive/folders/Parent123456789012345", studentId: null },
      ];
      for (const payload of invalidPayloads) {
        const res = await uploadDrivePost(
          makeReq("http://127.0.0.1:3000/api/spck/upload-drive", payload)
        );
        assert.equal(res.status, 400, `Expected HTTP 400 for ${JSON.stringify(payload)}`);
        const json = await res.json();
        assert.equal(json.success, false);
      }

      // Direct SpckDriveUploader call with explicit empty studentIds -> 0-work immediate return
      const directEmpty = await SpckDriveUploader.uploadClassSpckToGoogleDrive({
        classId: cid,
        sessionNumber: 14,
        driveFolderUrl: "https://drive.google.com/drive/folders/Parent123456789012345",
        studentIds: [],
      });
      assert.equal(directEmpty.totalRequested, 0);
      assert.equal(directEmpty.successCount, 0);
      assert.equal(directEmpty.failedCount, 0);
      assert.deepEqual(directEmpty.results, []);
      assert.equal(browserTouches, 0, "Zero browser calls allowed on empty/invalid studentIds");
      assert.equal(spckUploadRepo.findOne(cid, "A")?.relatedLinksJson, "[]");
    }
    console.log("  -> PASS [2].");

    // =========================================================================
    // 3. Chromium E2E scenarios covering I11, I12, I13, I16, I23
    // =========================================================================
    browser = await chromium.launch({ headless: true });

    const PARENT = "Parent123456789012345";
    const STU = "Student123456789012345";
    const OTHER = "Other123456789012345";
    const STU2 = "Second123456789012345";
    const DRIVE_URL_PREFIX = "https://drive.google.com/drive/folders/";

    type ScenarioMode =
      | "s12"
      | "control"
      | "noSync"
      | "foreign"
      | "ambiguous-saved"
      | "ambiguous-nosave"
      | "ambiguous-outside-save"
      | "vanish-dispatch"
      | "vanish-confirm"
      | "vanish-final"
      | "renamed-dispatch"
      | "renamed-confirm"
      | "revoke"
      | "inactive"
      | "inactive-whole-class"
      | "deactivateDuringUpload"
      | "stop";

    const runScenario = async (mode: ScenarioMode, idx: number) => {
      const cid = `VT-C4K-JSA${20 + idx}`;
      const wrongTitle = `${cid}0`;
      const events: any[] = [];
      const cb = (...args: any[]) => events.push(args);

      const entries: Record<string, Array<{ id: string; name: string; kind: "folder" | "file" }>> = {
        [PARENT]: [
          { id: STU, name: "Nguyen An", kind: "folder" },
          { id: STU2, name: "Tran Binh", kind: "folder" },
        ],
        [STU]:
          mode === "vanish-final"
            ? []
            : [{ id: "OldFile12345678901", name: "Old1.zip", kind: "file" }],
        [OTHER]: [
          { id: "OldFile12345678902", name: "Old2.zip", kind: "file" },
          { id: "OldFile12345678903", name: "Old3.zip", kind: "file" },
        ],
        [STU2]: [{ id: "OldFile12345678904", name: "Old4.zip", kind: "file" }],
      };
      if (mode === "inactive") {
        entries[PARENT].push({ id: OTHER, name: "A", kind: "folder" });
      }
      if (
        mode === "ambiguous-saved" ||
        mode === "ambiguous-nosave" ||
        mode === "ambiguous-outside-save"
      ) {
        entries[PARENT].push({ id: OTHER, name: "Nguyen An", kind: "folder" });
      }

      const makeLocal = (who: string, sn: 12 | 13 | 14) => {
        const p = path.join(tempRoot, cid, `${who}-B${sn}`);
        fs.mkdirSync(p, { recursive: true });
        const fp = path.join(p, `${who}-B${sn}.py`);
        fs.writeFileSync(fp, `print("${who}-B${sn}")\n`, "utf8");
        return {
          classId: cid,
          studentId: who,
          localFolderPath: p,
          isConfirmedByTeacher: 1,
          projectTitle: `Demo ${who}`,
          thumbnailPath: path.join(tempConfigDir, "default-spck-thumbnail.png"),
          screenshotsJson: "[]",
          attachmentsJson: JSON.stringify([fp]),
          youtubeUrlsJson: "[]",
          relatedLinksJson: "[]",
          teacherComment: "Test",
        };
      };

      for (const who of ["A", "B"] as const) {
        studentRepo.upsert({
          classId: cid,
          studentId: who,
          fullName: who === "A" ? "Nguyen An" : "Tran Binh",
          isActive: 1,
        });
        const draft14 = makeLocal(who, 14);
        if (who === "A") {
          spckSessionRepo.saveSessionDraft({
            ...makeLocal(who, 12),
            sessionNumber: 12,
            updateSharedPool: false,
          });
          spckSessionRepo.saveSessionDraft({
            ...makeLocal(who, 13),
            sessionNumber: 13,
            updateSharedPool: false,
          });
        }
        spckUploadRepo.upsert({
          ...draft14,
          matchScore: 1,
          baseProjectTitle: draft14.projectTitle,
          status: "WAITING_APPROVAL",
          contentHash: "",
        });
        spckSessionRepo.saveSessionDraft({
          ...draft14,
          sessionNumber: 14,
          updateSharedPool: false,
        });
      }

      if (mode === "ambiguous-saved") {
        const links = JSON.stringify([{ name: "Saved A", url: DRIVE_URL_PREFIX + STU }]);
        spckUploadRepo.upsert({ ...spckUploadRepo.findOne(cid, "A")!, relatedLinksJson: links });
        spckSessionRepo.saveSessionDraft({
          classId: cid,
          studentId: "A",
          sessionNumber: 14,
          relatedLinksJson: links,
          updateSharedPool: false,
        });
      } else if (mode === "ambiguous-outside-save") {
        const links = JSON.stringify([
          { name: "Outside Saved", url: DRIVE_URL_PREFIX + "OutsideFolder99999999" },
        ]);
        spckUploadRepo.upsert({ ...spckUploadRepo.findOne(cid, "A")!, relatedLinksJson: links });
        spckSessionRepo.saveSessionDraft({
          classId: cid,
          studentId: "A",
          sessionNumber: 14,
          relatedLinksJson: links,
          updateSharedPool: false,
        });
      }

      if (mode === "inactive" || mode === "inactive-whole-class") {
        studentRepo.upsert({ classId: cid, studentId: "A", fullName: "Nguyen An", isActive: 0 });
      }

      // K01: Seed an explicit session 14 receipt for OldFile12345678901 on scenarios that exercise
      // pre-trash / mid-trash safety traps so cleanup legitimately enters the trash path.
      if (
        mode === "vanish-dispatch" ||
        mode === "vanish-confirm" ||
        mode === "renamed-dispatch" ||
        mode === "renamed-confirm" ||
        mode === "revoke" ||
        mode === "deactivateDuringUpload" ||
        mode === "ambiguous-saved"
      ) {
        const s14 = spckSessionRepo.findOne(cid, "A", 14)!;
        spckSessionRepo.updateDriveUploadMeta(
          cid,
          "A",
          14,
          JSON.stringify({
            version: 2,
            classId: cid,
            studentId: "A",
            sessionNumber: 14,
            parentDriveFolderId: PARENT,
            classDriveFolderId: PARENT,
            studentDriveFolderId: STU,
            targetDriveFolderId: STU,
            targetDriveFolderUrl: DRIVE_URL_PREFIX + STU,
            uploadedFileIds: ["OldFile12345678901"],
            uploadedFileNames: ["Old1.zip"],
            uploadedFiles: [{ id: "OldFile12345678901", name: "Old1.zip" }],
            localFolderPath: s14.localFolderPath,
            folderDigest: "previous-content",
            uploadMode: "zip_bundle",
            uploadedAt: "2026-12-10T00:00:00.000Z",
          })
        );
      }

      const snap = (sn: 12 | 13 | 14) => {
        const s = spckSessionRepo.findOne(cid, "A", sn)!;
        return {
          folder: path.basename(s.localFolderPath),
          ver: s.draftVersion,
          status: s.draftStatus,
          atts: JSON.parse(s.attachmentsJson).map((p: string) => path.basename(p)),
          links: JSON.parse(s.relatedLinksJson).map((l: any) => String(l.url).split("/").pop()),
        };
      };

      const before = { s12: snap(12), s13: snap(13), s14: snap(14) };
      const sharedBefore = spckUploadRepo.findOne(cid, "A")!;

      const ctx = await browser!.newContext({ serviceWorkers: "block" });
      const page = await ctx.newPage();
      page.setDefaultTimeout(2000);
      const rawWait = page.waitForTimeout.bind(page);
      page.waitForTimeout = (ms: number) => rawWait(Math.min(ms, 30));

      let browserGetPageCalls = 0;
      BrowserManager.prototype.getPage = async () => {
        browserGetPageCalls += 1;
        return page;
      };

      await page.exposeFunction("onFiles", async (dest: string, b64: string, filename: string) => {
        const zip = new AdmZip(Buffer.from(b64, "base64"));
        cb(
          "upload",
          dest,
          filename,
          zip
            .getEntries()
            .filter((e) => !e.isDirectory)
            .map((e) => e.entryName)
            .sort()
        );
        if (mode === "deactivateDuringUpload") {
          studentRepo.upsert({ classId: cid, studentId: "A", fullName: "Nguyen An", isActive: 0 });
        }
        if (mode === "revoke") {
          const s14 = spckSessionRepo.findOne(cid, "A", 14)!;
          await saveDraftPost(
            makeReq("http://127.0.0.1:3000/api/spck/save-draft", {
              classId: cid,
              studentId: "A",
              sessionNumber: 14,
              localFolderPath: s14.localFolderPath,
              isConfirmedByTeacher: 0,
              expectedVersion: s14.draftVersion,
            })
          );
        }
      });
      await page.exposeFunction("onEvent", (...args: any[]) => cb(...args));

      if (mode === "stop") {
        page.once("filechooser", () => {
          cb("choose");
          taskQueue.stopQueue();
          taskQueue.resumeQueue();
          cb("stopResume");
        });
      }

      await ctx.route("**/*", async (route) => {
        const u = route.request().url();
        const id = u.split("/").pop() || "";
        if (!u.startsWith(DRIVE_URL_PREFIX) || !entries[id]) {
          return route.abort();
        }
        const parentTitle = mode === "foreign" ? wrongTitle : cid;
        await route.fulfill({
          contentType: "text/html; charset=utf-8",
          body: `<title>${id === PARENT ? parentTitle : "Nguyen An"} - Google Drive</title>
          <button aria-label="New">New</button>
          <button id="upload" role="menuitem">File upload</button>
          <input type="file" multiple hidden id="file">
          <main role="main"></main>
          <button hidden id="trash" role="menuitem">Move to trash</button>
          <div role="dialog" hidden id="dialog">
            <button id="cancel">Cancel</button>
            <button id="confirmed">Move to trash</button>
          </div>
          <script>
            const $ = (id) => document.getElementById(id);
            const table = document.querySelector('main');
            const dest = ${JSON.stringify(id)};
            const mode = ${JSON.stringify(mode)};
            let current, newest;
            function add(x) {
              const row = document.createElement('div');
              row.dataset.id = x.id;
              row.dataset.target = 'doc';
              row.dataset.type = x.kind;
              row.innerText = x.name;
              table.appendChild(row);
              row.oncontextmenu = (e) => {
                e.preventDefault();
                current = row;
                $('trash').hidden = false;
                if (mode === 'vanish-dispatch' && newest) { newest.remove(); window.onEvent('removedNew', dest); }
                if (mode === 'renamed-dispatch') { current.innerText = 'Teacher notes.xlsx'; window.onEvent('renamedOld', current.innerText); }
              };
              return row;
            }
            ${JSON.stringify(entries[id])}.forEach(add);
            $('trash').onclick = () => {
              $('trash').hidden = true;
              $('dialog').hidden = false;
              if (mode === 'vanish-confirm' && newest) { newest.remove(); window.onEvent('removedNewConfirm', dest); }
              if (mode === 'renamed-confirm' && current) { current.innerText = 'Teacher notes.xlsx'; window.onEvent('renamedOldConfirm', current.innerText); }
            };
            $('cancel').onclick = () => { $('dialog').hidden = true; window.onEvent('cancel', dest); };
            $('confirmed').onclick = () => { $('dialog').hidden = true; window.onEvent('trash', dest, current.innerText); current.remove(); };
            $('upload').onclick = () => { $('file').click(); };
            $('file').onchange = async () => {
              for (const f of $('file').files) {
                const b = await f.arrayBuffer();
                await window.onFiles(dest, btoa(String.fromCharCode(...new Uint8Array(b))), f.name);
                newest = add({ id: 'newId12345678901234567', kind: 'file', name: f.name });
                if (mode === 'vanish-final') {
                  // Vanish right after upload finishes polling (before final post-check)
                  setTimeout(() => { if (newest && newest.isConnected) { newest.remove(); window.onEvent('removedNewFinal', dest); } }, 60);
                }
              }
            };
          </script>`,
        });
      });

      const sessionNumber: 12 | 14 = mode === "s12" ? 12 : 14;
      const body: Record<string, unknown> = {
        classId: cid,
        sessionNumber,
        syncActiveSession: mode !== "noSync",
        driveFolderUrl: DRIVE_URL_PREFIX + PARENT,
      };
      if (mode !== "inactive-whole-class") {
        body.studentIds = ["A"];
      }

      const resp = await uploadDrivePost(
        makeReq("http://127.0.0.1:3000/api/spck/upload-drive", body)
      );
      const data = await resp.json();
      const batch = data.driveResult || {};
      const after = { s12: snap(12), s13: snap(13), s14: snap(14) };
      const sharedAfter = spckUploadRepo.findOne(cid, "A")!;
      await ctx.close();

      return {
        cid,
        http: resp.status,
        data,
        batch,
        events,
        before,
        after,
        sharedBefore,
        sharedAfter,
        browserGetPageCalls,
      };
    };

    const uploads = (evs: any[]) => evs.filter((e) => e[0] === "upload");
    const trashes = (evs: any[]) => evs.filter((e) => e[0] === "trash");

    // 3a. I11: s12, control, noSync
    console.log("\n[3a] Kiểm tra I11 (s12 ZIP đúng B12 & không ghi đè B13/B14; control & noSync giữ nguyên B12)...");
    {
      const rS12 = await runScenario("s12", 1);
      assert.equal(rS12.http, 200);
      assert.equal(rS12.batch.successCount, 1);
      assert.equal(uploads(rS12.events).length, 1);
      assert.match(uploads(rS12.events)[0][2], /_SPCK_B12_/);
      assert.deepEqual(uploads(rS12.events)[0][3], ["A-B12.py"]);
      assert.equal(rS12.after.s12.folder, "A-B12");
      assert.deepEqual(rS12.after.s12.atts, ["A-B12.py"]);
      assert.deepEqual(rS12.after.s12.links, [STU]);
      assert.deepEqual(rS12.after.s13, rS12.before.s13, "S13 must remain 100% untouched");
      assert.deepEqual(rS12.after.s14, rS12.before.s14, "S14 must remain 100% untouched");
      assert.equal(rS12.sharedAfter.localFolderPath, rS12.sharedBefore.localFolderPath, "Shared pool (B14) folder untouched");

      const rCtrl = await runScenario("control", 2);
      assert.equal(rCtrl.http, 200);
      assert.equal(rCtrl.batch.successCount, 1);
      assert.deepEqual(uploads(rCtrl.events)[0][3], ["A-B14.py"]);
      assert.deepEqual(rCtrl.after.s12, rCtrl.before.s12, "control: S12 must remain 100% untouched even with syncActiveSession=true");
      assert.deepEqual(rCtrl.after.s13, rCtrl.before.s13, "control: S13 must remain 100% untouched");
      assert.deepEqual(rCtrl.after.s14.links, [STU]);

      const rNoSync = await runScenario("noSync", 3);
      assert.equal(rNoSync.http, 200);
      assert.equal(rNoSync.batch.successCount, 1);
      assert.deepEqual(uploads(rNoSync.events)[0][3], ["A-B14.py"]);
      assert.deepEqual(rNoSync.after.s12, rNoSync.before.s12);
      assert.deepEqual(rNoSync.after.s14, rNoSync.before.s14, "noSync: S14 draft must stay untouched");

      // Direct ZIP verification check
      const zipDir = path.join(tempRoot, "zip-verify-dir");
      fs.mkdirSync(zipDir, { recursive: true });
      fs.writeFileSync(path.join(zipDir, "game.py"), "print('ok')\n");
      const prep = prepareStudentZipBundleAndStandaloneMediaForDrive(zipDir, "Z1", "Zip Test", {
        sessionNumber: 12,
      });
      try {
        assert.deepEqual(prep.expectedZipEntryNames, ["game.py"]);
        const z = new AdmZip(prep.zipFilePath);
        assert.deepEqual(
          z.getEntries().map((e) => e.entryName),
          ["game.py"]
        );
      } finally {
        prep.cleanup();
      }
    }
    console.log("  -> PASS [3a] I11.");

    // 3b. I12: foreign class folder, ambiguous with saved link, ambiguous without saved link
    console.log("\n[3b] Kiểm tra I12 (foreign class JSA240 vs JSA24, ambiguous saved link vs fail-closed)...");
    {
      const rForeign = await runScenario("foreign", 4);
      assert.equal(rForeign.http, 400);
      assert.equal(rForeign.data.success, false);
      assert.equal(uploads(rForeign.events).length, 0);
      assert.equal(trashes(rForeign.events).length, 0);

      const rAmbSaved = await runScenario("ambiguous-saved", 5);
      assert.equal(rAmbSaved.http, 200);
      assert.equal(rAmbSaved.batch.successCount, 1);
      assert.ok(uploads(rAmbSaved.events).every((e) => e[1] === STU));
      assert.ok(trashes(rAmbSaved.events).every((e) => e[1] === STU));
      assert.deepEqual(
        JSON.parse(rAmbSaved.sharedAfter.relatedLinksJson || "[]").map((l: any) =>
          String(l.url).split("/").pop()
        ),
        [STU]
      );

      const rAmbNoSave = await runScenario("ambiguous-nosave", 6);
      assert.equal(rAmbNoSave.batch.successCount, 0);
      assert.equal(rAmbNoSave.batch.failedCount, 1);
      assert.match(String(rAmbNoSave.batch.results?.[0]?.errorMessage || ""), /Ambiguous Drive Folder/);
      assert.equal(uploads(rAmbNoSave.events).length, 0);
      assert.equal(trashes(rAmbNoSave.events).length, 0);

      const rAmbOutside = await runScenario("ambiguous-outside-save", 7);
      assert.equal(rAmbOutside.batch.successCount, 0);
      assert.equal(rAmbOutside.batch.failedCount, 1);
      assert.equal(uploads(rAmbOutside.events).length, 0);
      assert.equal(trashes(rAmbOutside.events).length, 0);
    }
    console.log("  -> PASS [3b] I12.");

    // 3c. I13: vanish-dispatch, vanish-confirm, vanish-final, renamed-dispatch, renamed-confirm, revoke
    console.log("\n[3c] Kiểm tra I13 (vanish/renamed trước dispatch & confirm, final post-check, revoke giữa tải)...");
    {
      for (const [m, idx] of [
        ["vanish-dispatch", 8],
        ["vanish-confirm", 9],
        ["revoke", 10],
      ] as const) {
        const r = await runScenario(m, idx);
        if (m === "vanish-dispatch") {
          assert.ok(r.events.some((e) => e[0] === "removedNew"), `${m}: removedNew event must trigger`);
        }
        if (m === "vanish-confirm") {
          assert.ok(
            r.events.some((e) => e[0] === "removedNewConfirm"),
            `${m}: removedNewConfirm event must trigger`
          );
        }
        assert.equal(trashes(r.events).length, 0, `${m}: 0 trash allowed`);
        assert.equal(r.batch.successCount, 0, `${m}: must not report SUCCESS`);
        assert.equal(
          JSON.parse(r.sharedAfter.relatedLinksJson || "[]").length,
          0,
          `${m}: 0 Drive links saved`
        );
        assert.deepEqual(r.after.s14.links, [], `${m}: session 14 must have 0 Drive links`);
      }

      for (const [m, idx] of [
        ["renamed-dispatch", 11],
        ["renamed-confirm", 12],
      ] as const) {
        const r = await runScenario(m, idx);
        const expectedRenameEv = m === "renamed-dispatch" ? "renamedOld" : "renamedOldConfirm";
        assert.ok(
          r.events.some((e) => e[0] === expectedRenameEv),
          `${m}: ${expectedRenameEv} event must trigger`
        );
        assert.equal(trashes(r.events).length, 0, `${m}: must NOT trash renamed Teacher notes.xlsx`);
        const warns = getDb()
          .prepare(`SELECT message FROM job_logs WHERE classId = ? AND level = 'WARN'`)
          .all(r.cid) as Array<{ message: string }>;
        assert.ok(
          warns.some((w) => w.message.includes("Teacher notes.xlsx")),
          `${m}: expected WARN log for renamed file`
        );
      }

      const rVanishFinal = await runScenario("vanish-final", 13);
      assert.equal(rVanishFinal.batch.successCount, 0, "vanish-final: final post-check must catch missing new ZIP");
      assert.equal(JSON.parse(rVanishFinal.sharedAfter.relatedLinksJson || "[]").length, 0);
    }
    console.log("  -> PASS [3c] I13.");

    // 3d. I16: inactive explicit, inactive whole-class, deactivateDuringUpload
    console.log("\n[3d] Kiểm tra I16 (học viên ngừng hoạt động isActive=0 bị loại hoàn toàn & kiểm tra giữa chừng)...");
    {
      const rInactive = await runScenario("inactive", 14);
      assert.equal(rInactive.browserGetPageCalls, 0, "inactive explicit must make 0 browser calls");
      assert.equal(uploads(rInactive.events).length, 0);
      assert.equal(trashes(rInactive.events).length, 0);
      assert.equal(rInactive.batch.successCount, 0);
      assert.equal(rInactive.batch.results?.[0]?.fullName, "Nguyen An", "Never fall back to studentId as fullName");

      const rWhole = await runScenario("inactive-whole-class", 15);
      assert.equal(rWhole.batch.successCount, 1);
      assert.equal(rWhole.batch.results?.length, 1);
      assert.equal(rWhole.batch.results?.[0]?.studentId, "B");
      assert.ok(uploads(rWhole.events).every((e) => e[1] === STU2));

      const rDeactMid = await runScenario("deactivateDuringUpload", 16);
      assert.equal(trashes(rDeactMid.events).length, 0, "deactivateDuringUpload: 0 trash");
      assert.equal(rDeactMid.batch.successCount, 0, "deactivateDuringUpload: 0 SUCCESS");
      assert.equal(JSON.parse(rDeactMid.sharedAfter.relatedLinksJson || "[]").length, 0);
    }
    console.log("  -> PASS [3d] I16.");

    // 3e. I23: Stop Bot at fileChooser before setFiles
    console.log("\n[3e] Kiểm tra I23 (Stop+Resume ngay khi fileChooser mở trước setFiles -> 0 upload)...");
    {
      const rStop = await runScenario("stop", 17);
      assert.equal(uploads(rStop.events).length, 0, "I23: 0 uploads after Stop before setFiles");
      assert.equal(trashes(rStop.events).length, 0);
      assert.equal(rStop.batch.successCount, 0);
      assert.equal(JSON.parse(rStop.sharedAfter.relatedLinksJson || "[]").length, 0);
    }
    console.log("  -> PASS [3e] I23.");

    // =========================================================================
    // 4. I13/I15: moveDriveItemToTrash NEVER fires blind Delete when click fails or aria-selected != true
    // =========================================================================
    console.log("\n[4] Kiểm tra moveDriveItemToTrash không bao giờ gửi phím Delete mù khi chọn dòng lỗi hoặc chưa aria-selected='true'...");
    {
      const ctx = await browser.newContext();
      const page = await ctx.newPage();
      const rawWait = page.waitForTimeout.bind(page);
      page.waitForTimeout = (ms: number) => rawWait(Math.min(ms, 20));
      let deleteCount = 0;
      await page.exposeFunction("onKeyDelete", () => {
        deleteCount += 1;
      });

      const loadHtml = async (selectionBehavior: "blocked" | "unselected" | "multi-selected" | "clean-selected") => {
        deleteCount = 0;
        await page.setContent(`<!doctype html><html><body>
          <main role="main">
            <div id="row-other" data-target="doc" data-id="OTHER_FILE_000000001" aria-selected="${selectionBehavior === "multi-selected" ? "true" : "false"}">Other.zip</div>
            <div id="row-target" data-target="doc" data-id="TARGET_FILE_00000001" aria-selected="false">Old1.zip</div>
            ${selectionBehavior === "blocked" ? '<div id="blocker" style="position:fixed;inset:0;z-index:9999;background:rgba(0,0,0,0.1)"></div>' : ""}
          </main>
          <script>
            (() => {
              document.addEventListener('keydown', (e) => { if (e.key === 'Delete') window.onKeyDelete(); });
              const target = document.getElementById('row-target');
              target.addEventListener('click', () => {
                if (${JSON.stringify(selectionBehavior)} === 'clean-selected' || ${JSON.stringify(selectionBehavior)} === 'multi-selected') {
                  target.setAttribute('aria-selected', 'true');
                }
              });
            })();
          </script>
        </body></html>`);
      };

      // Case A: blocked by overlay -> click times out / fails -> 0 Delete!
      await loadHtml("blocked");
      page.setDefaultTimeout(200);
      const okBlocked = await moveDriveItemToTrash(page, "TARGET_FILE_00000001");
      assert.equal(okBlocked, false);
      assert.equal(deleteCount, 0, "Blocked click must emit 0 Delete key presses");

      // Case B: click succeeds but aria-selected stays "false" -> 0 Delete!
      page.setDefaultTimeout(2000);
      await loadHtml("unselected");
      const okUnselected = await moveDriveItemToTrash(page, "TARGET_FILE_00000001");
      assert.equal(okUnselected, false);
      assert.equal(deleteCount, 0, "Unselected row must emit 0 Delete key presses");

      // Case C: another doc row is also aria-selected="true" -> 0 Delete!
      await loadHtml("multi-selected");
      const okMulti = await moveDriveItemToTrash(page, "TARGET_FILE_00000001");
      assert.equal(okMulti, false);
      assert.equal(deleteCount, 0, "Multi-selected rows must emit 0 Delete key presses");

      // Case D: ONLY target row is aria-selected="true" -> Delete emitted cleanly!
      await loadHtml("clean-selected");
      const okClean = await moveDriveItemToTrash(page, "TARGET_FILE_00000001");
      assert.equal(okClean, true);
      assert.equal(deleteCount, 1, "Clean uniquely selected row must emit 1 Delete key press");

      await ctx.close();
    }
    console.log("  -> PASS [4].");

    assert.equal(unhandledRejections.length, 0, `Unhandled rejections: ${JSON.stringify(unhandledRejections)}`);
    for (const [p, beforeSha] of PROTECTED_SHA_BEFORE.entries()) {
      assert.equal(sha256IfExists(p), beforeSha, `Real file mutated unexpectedly: ${p}`);
    }

    console.log("\n✅ TOÀN BỘ KIỂM THỬ AUDIT v3.9.36 DRIVE UPLOADER (I11, I12, I13, I16, I17, I23) PASS 100%!");
  } finally {
    process.off("unhandledRejection", onUnhandled);
    BrowserManager.prototype.getPage = origGetPage;
    globalThis.fetch = origFetch;
    try {
      taskQueue.resumeQueue();
    } catch {}
    try {
      await browser?.close();
    } catch {}
    try {
      closeDb();
    } catch {}
    try {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    } catch {}
  }
}

main().catch((err) => {
  console.error("❌ TEST AUDIT v3.9.36 DRIVE UPLOAD FAILED:", err);
  process.exitCode = 1;
});
