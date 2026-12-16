/**
 * MINDX AUTOMATION BOT — ISOLATED REGRESSION SUITE FOR AUDIT v3.9.37 DRIVE UPLOADER
 * Covers Audit v3.9.36 findings: J02, J03, J04, J05, J06.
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

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-v3937-drive-"));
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
process.env.MINDX_DB_PATH = path.join(tempRoot, "v3937_drive.db");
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
  throw new Error("Network blocked in test-audit-v3937-drive.ts");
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

const DRIVE_URL_PREFIX = "https://drive.google.com/drive/folders/";

interface MockDriveEntry {
  id: string;
  name: string;
  kind: "folder" | "file";
}

async function main(): Promise<void> {
  const unhandledRejections: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandledRejections.push(reason);
  process.on("unhandledRejection", onUnhandled);

  const { closeDb, spckSessionRepo, spckUploadRepo, studentRepo } = await import(
    "../src/lib/db/sqlite"
  );
  const { BrowserManager } = await import("../src/lib/playwright/browser-manager");
  const { taskQueue } = await import("../src/lib/queue/task-queue");
  const uploadDriveRouteModule = await import("../src/app/api/spck/upload-drive/route");
  const { POST: uploadDrivePost } = uploadDriveRouteModule;
  const {
    detectSessionNumbersInDriveName,
    isSessionSubfolderNameForSlot,
    parseSpckSessionDriveUploadMeta,
    shouldTrashPreExistingDriveItemForSession,
    SpckDriveUploader,
  } = await import("../src/lib/playwright/spck-drive-uploader");

  const origGetPage = BrowserManager.prototype.getPage;
  let browser: Awaited<ReturnType<typeof chromium.launch>> | null = null;

  try {
    console.log("🚀 BẮT ĐẦU KIỂM THỬ CÔ LẬP AUDIT v3.9.37 DRIVE UPLOADER (J02, J03, J04, J05, J06)");

    // =========================================================================
    // [0] Route export audit + pure helpers unit tests (J02/J04)
    // =========================================================================
    console.log("\n[0] Kiểm tra 0 non-route exports & helper phân tách buổi / bảo vệ tệp riêng...");
    const exportedKeys = Object.keys(uploadDriveRouteModule).filter((k) => k !== "default");
    assert.deepEqual(exportedKeys, ["POST"], `Unexpected route exports: ${JSON.stringify(exportedKeys)}`);

    assert.deepEqual(Array.from(detectSessionNumbersInDriveName("Nguyen An - Buoi 14.zip")), [14]);
    assert.deepEqual(Array.from(detectSessionNumbersInDriveName("Nguyen An - Buổi 12.zip")), [12]);
    assert.deepEqual(
      Array.from(detectSessionNumbersInDriveName("Nguyen_An_SPCK_B13_1215_170000.zip")),
      [13]
    );
    assert.deepEqual(Array.from(detectSessionNumbersInDriveName("Old1.zip")), []);
    assert.deepEqual(Array.from(detectSessionNumbersInDriveName("VT-C4K-JSB14_project.zip")), []);
    assert.deepEqual(Array.from(detectSessionNumbersInDriveName("Buoi 140.zip")), []);
    assert.deepEqual(
      Array.from(detectSessionNumbersInDriveName("Buoi 12 - Buoi 14.zip")).sort(),
      [12, 14]
    );

    assert.equal(isSessionSubfolderNameForSlot("Buổi 12", 12), true);
    assert.equal(isSessionSubfolderNameForSlot("Buoi 14", 14), true);
    assert.equal(isSessionSubfolderNameForSlot("B13", 13), true);
    assert.equal(isSessionSubfolderNameForSlot("Session 12", 12), true);
    assert.equal(isSessionSubfolderNameForSlot("Buổi 14", 12), false);
    assert.equal(isSessionSubfolderNameForSlot("Photos", 12), false);
    assert.equal(isSessionSubfolderNameForSlot("Buoi 12 + 14", 12), false);

    const sampleCtx = {
      currentSessionNumber: 12 as const,
      thisSessionOwnedIds: new Set(["B12_OWNED_ID", "B12_RECEIPTED_ZIP_ID"]),
      thisSessionOwnedNamesLower: new Set(["slide_b12.pptx", "nguyen_an_spck_b12_1212_160000.zip"]),
      otherSessionOwnedIds: new Set(["B14_OWNED_ID"]),
      otherSessionOwnedNamesLower: new Set(["demo_shared_name.mp4"]),
      newStandaloneMediaNamesLower: new Set<string>(),
    };
    assert.equal(
      shouldTrashPreExistingDriveItemForSession({ id: "F1", name: "Photos", isFolder: true }, sampleCtx),
      false,
      "J04: Never trash pre-existing folders"
    );
    assert.equal(
      shouldTrashPreExistingDriveItemForSession({ id: "F2", name: "Buổi 14", isFolder: true }, sampleCtx),
      false,
      "J02: Never trash another session subfolder"
    );
    assert.equal(
      shouldTrashPreExistingDriveItemForSession(
        { id: "P1", name: "Teacher notes.xlsx", isFolder: false },
        sampleCtx
      ),
      false,
      "J04: Never trash unrelated private files"
    );
    assert.equal(
      shouldTrashPreExistingDriveItemForSession(
        { id: "O1", name: "Nguyen An - Buoi 14.zip", isFolder: false },
        sampleCtx
      ),
      false,
      "J02: Never trash another session's ZIP"
    );
    assert.equal(
      shouldTrashPreExistingDriveItemForSession(
        { id: "O2", name: "Nguyen_An_SPCK_B14_1215_170000.zip", isFolder: false },
        sampleCtx
      ),
      false,
      "J02: Never trash another session's bot ZIP"
    );
    assert.equal(
      shouldTrashPreExistingDriveItemForSession(
        { id: "B14_OWNED_ID", name: "anything.zip", isFolder: false },
        sampleCtx
      ),
      false,
      "J02: Never trash file ID tracked by another session"
    );
    assert.equal(
      shouldTrashPreExistingDriveItemForSession(
        { id: "B12_OWNED_ID", name: "Slide_B12.pptx", isFolder: false },
        sampleCtx
      ),
      true,
      "J02: Trash file explicitly owned by THIS session"
    );
    assert.equal(
      shouldTrashPreExistingDriveItemForSession(
        { id: "OLD1", name: "Old1.zip", isFolder: false },
        sampleCtx
      ),
      false,
      "K01: NEVER trash un-receipted legacy/private .zip archive"
    );
    assert.equal(
      shouldTrashPreExistingDriveItemForSession(
        { id: "PRIVATE_ZIP", name: "Tai lieu rieng.zip", isFolder: false },
        sampleCtx
      ),
      false,
      "K01: NEVER trash private un-receipted .zip archive"
    );
    assert.equal(
      shouldTrashPreExistingDriveItemForSession(
        { id: "UNRECEIPTED_BOT_ZIP", name: "nguyen_an_SPCK_B12_1212_160000.zip", isFolder: false },
        sampleCtx
      ),
      false,
      "K01: NEVER trash .zip by filename/pattern alone without matching receipt ID"
    );
    assert.equal(
      shouldTrashPreExistingDriveItemForSession(
        { id: "B12_RECEIPTED_ZIP_ID", name: "nguyen_an_SPCK_B12_1212_160000.zip", isFolder: false },
        sampleCtx
      ),
      true,
      "K01: Trash .zip ONLY when its Drive file ID has an explicit receipt for THIS session"
    );
    console.log("  -> PASS [0].");

    // =========================================================================
    // [1] J06: Strict sessionNumber validation (15, 0, null, "", "abc", [12], 12.5)
    // =========================================================================
    console.log("\n[1] Kiểm tra J06 từ chối sessionNumber sai với HTTP 400 (0 upload, 0 trash, 0 DB write)...");
    {
      const cid = "VT-C4K-JSA90";
      const stuDir = path.join(tempRoot, cid, "A-B14");
      fs.mkdirSync(stuDir, { recursive: true });
      const pyFile = path.join(stuDir, "A-B14.py");
      fs.writeFileSync(pyFile, 'print("A-B14")\n', "utf8");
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
        throw new Error("MUST NOT touch browser on invalid sessionNumber!");
      };

      const badSessions: unknown[] = [15, 0, -1, 11, 12.5, null, "", "   ", "abc", true, [12], {}];
      for (const badSession of badSessions) {
        const res = await uploadDrivePost(
          makeReq("http://127.0.0.1:3000/api/spck/upload-drive", {
            classId: cid,
            sessionNumber: badSession,
            driveFolderUrl: `${DRIVE_URL_PREFIX}Parent123456789012345`,
            studentIds: ["A"],
          })
        );
        assert.equal(res.status, 400, `Expected HTTP 400 for sessionNumber=${JSON.stringify(badSession)}`);
        const json = await res.json();
        assert.equal(json.success, false);
      }

      await assert.rejects(
        () =>
          SpckDriveUploader.uploadClassSpckToGoogleDrive({
            classId: cid,
            sessionNumber: 15 as any,
            driveFolderUrl: `${DRIVE_URL_PREFIX}Parent123456789012345`,
            studentIds: ["A"],
          }),
        /không hợp lệ/i
      );

      assert.equal(browserTouches, 0, "J06: 0 browser touches on bad sessionNumber");
      assert.equal(spckUploadRepo.findOne(cid, "A")?.relatedLinksJson, "[]");
    }
    console.log("  -> PASS [1] J06.");

    browser = await chromium.launch({ headless: true });

    // Helper to seed a student with separate B12 & B14 local folders
    const seedStudent = (cid: string) => {
      studentRepo.upsert({ classId: cid, studentId: "A", fullName: "Nguyen An", isActive: 1 });
      const makeLocal = (sn: 12 | 13 | 14) => {
        const dir = path.join(tempRoot, cid, `A-B${sn}`);
        fs.mkdirSync(dir, { recursive: true });
        const fp = path.join(dir, `A-B${sn}.py`);
        fs.writeFileSync(fp, `print("A-B${sn}-v1")\n`, "utf8");
        return {
          dir,
          fp,
          draft: {
            classId: cid,
            studentId: "A",
            localFolderPath: dir,
            isConfirmedByTeacher: 1,
            projectTitle: `Demo A B${sn}`,
            thumbnailPath: path.join(tempConfigDir, "default-spck-thumbnail.png"),
            screenshotsJson: "[]",
            attachmentsJson: JSON.stringify([fp]),
            youtubeUrlsJson: "[]",
            relatedLinksJson: "[]",
            teacherComment: "Test",
          },
        };
      };
      const b12 = makeLocal(12);
      const b14 = makeLocal(14);
      spckSessionRepo.saveSessionDraft({ ...b12.draft, sessionNumber: 12, updateSharedPool: false });
      spckUploadRepo.upsert({
        ...b14.draft,
        matchScore: 1,
        baseProjectTitle: b14.draft.projectTitle,
        status: "WAITING_APPROVAL",
        contentHash: "",
      });
      spckSessionRepo.saveSessionDraft({ ...b14.draft, sessionNumber: 14, updateSharedPool: false });
      return { b12, b14 };
    };

    // Helper to create a configurable mock Drive context (either minimal OR full real-like with New folder!)
    const createDriveMock = async (opts: {
      supportsNewFolder: boolean;
      titles: Record<string, string>;
      entries: Record<string, MockDriveEntry[]>;
      omitMainForFolderIds?: Set<string>;
      onUploadHook?: (dest: string, filename: string, zipEntries: Array<[string, string]>) => void;
      onContextMenuHook?: (dest: string, rowName: string) => void;
    }) => {
      const events: any[] = [];
      const ctx = await browser!.newContext({ serviceWorkers: "block" });
      const page = await ctx.newPage();
      page.setDefaultTimeout(2500);
      const rawWait = page.waitForTimeout.bind(page);
      page.waitForTimeout = (ms: number) => rawWait(Math.min(ms, 30));
      BrowserManager.prototype.getPage = async () => page;

      let idSeq = 100;
      await page.exposeFunction("mockOnUpload", async (dest: string, b64: string, filename: string) => {
        const zip = new AdmZip(Buffer.from(b64, "base64"));
        const zipEntries = zip
          .getEntries()
          .filter((e) => !e.isDirectory)
          .map((e) => [e.entryName, e.getData().toString("utf8").trim()] as [string, string]);
        const newId = `NewFileId1234567890_${++idSeq}`;
        opts.entries[dest] = opts.entries[dest] || [];
        opts.entries[dest].unshift({ id: newId, name: filename, kind: "file" });
        events.push(["upload", dest, filename, zipEntries, newId]);
        opts.onUploadHook?.(dest, filename, zipEntries);
        return newId;
      });
      await page.exposeFunction("mockOnCreateFolder", async (parentId: string, name: string) => {
        const newId = `SubFolderId12345678_${++idSeq}`;
        opts.entries[parentId] = opts.entries[parentId] || [];
        opts.entries[parentId].push({ id: newId, name, kind: "folder" });
        opts.entries[newId] = [];
        opts.titles[newId] = name;
        events.push(["createFolder", parentId, name, newId]);
        return newId;
      });
      await page.exposeFunction("mockOnTrash", async (dest: string, itemId: string, itemName: string) => {
        opts.entries[dest] = (opts.entries[dest] || []).filter((x) => x.id !== itemId);
        events.push(["trash", dest, itemName, itemId]);
      });
      await page.exposeFunction("mockOnContextMenu", async (dest: string, rowName: string) => {
        events.push(["contextmenu", dest, rowName]);
        opts.onContextMenuHook?.(dest, rowName);
      });

      await ctx.route("**/*", async (route) => {
        const u = route.request().url();
        const id = u.split("/").pop() || "";
        if (!u.startsWith(DRIVE_URL_PREFIX) || !(id in opts.entries)) {
          return route.abort();
        }
        const title = opts.titles[id] || "Drive Folder";
        const omitMain = opts.omitMainForFolderIds?.has(id) === true;
        const menuHtml = opts.supportsNewFolder
          ? `
            <button guidedhelpid="new_menu_button" aria-label="Mới" id="btn-new">+ Mới</button>
            <ul id="new-menu" role="menu" style="display:none;">
              <li role="menuitem" id="mi-folder">Thư mục mới</li>
              <li role="menuitem" id="mi-upload">Tải tệp lên</li>
            </ul>
            <div id="dlg-new-folder" role="dialog" style="display:none;">
              <div>Thư mục mới</div>
              <input type="text" id="nf-input" />
              <button type="button" id="nf-create">Tạo</button>
            </div>
          `
          : `
            <button aria-label="New" id="btn-new">New</button>
            <button id="mi-upload" role="menuitem">File upload</button>
          `;

        await route.fulfill({
          contentType: "text/html; charset=utf-8",
          body: `<!doctype html><html><head><title>${title} - Google Drive</title></head><body>
            ${menuHtml}
            <input type="file" multiple hidden id="file" />
            ${omitMain ? `<div id="broken">Broken Drive View</div>` : `<main role="main"></main>`}
            <button hidden id="trash" role="menuitem">Move to trash</button>
            <div role="dialog" hidden id="dialog">
              <button id="cancel">Cancel</button>
              <button id="confirmed">Move to trash</button>
            </div>
            <script>
              const $ = (s) => document.getElementById(s);
              const table = document.querySelector('main');
              const dest = ${JSON.stringify(id)};
              let current = null;
              function addRow(x) {
                if (!table) return;
                const row = document.createElement('div');
                row.dataset.id = x.id;
                row.dataset.target = 'doc';
                row.dataset.type = x.kind;
                row.innerText = x.name;
                table.appendChild(row);
                row.oncontextmenu = async (e) => {
                  e.preventDefault();
                  current = row;
                  $('trash').hidden = false;
                  await window.mockOnContextMenu(dest, x.name);
                };
                return row;
              }
              ${JSON.stringify(opts.entries[id] || [])}.forEach(addRow);
              if (${JSON.stringify(opts.supportsNewFolder)}) {
                $('btn-new').onclick = () => { $('new-menu').style.display = 'block'; };
                $('mi-folder').onclick = () => {
                  $('new-menu').style.display = 'none';
                  $('dlg-new-folder').style.display = 'block';
                };
                $('nf-create').onclick = async () => {
                  const name = $('nf-input').value;
                  const fid = await window.mockOnCreateFolder(dest, name);
                  $('dlg-new-folder').style.display = 'none';
                  addRow({ id: fid, name, kind: 'folder' });
                };
                document.addEventListener('keydown', (e) => {
                  if (e.key === 'Escape') {
                    $('new-menu').style.display = 'none';
                    $('dlg-new-folder').style.display = 'none';
                  }
                });
              }
              $('mi-upload').onclick = () => {
                if ($('new-menu')) $('new-menu').style.display = 'none';
                $('file').click();
              };
              $('file').onchange = async () => {
                for (const f of $('file').files) {
                  const b = await f.arrayBuffer();
                  const newId = await window.mockOnUpload(dest, btoa(String.fromCharCode(...new Uint8Array(b))), f.name);
                  addRow({ id: newId, name: f.name, kind: 'file' });
                }
              };
              $('trash').onclick = () => { $('trash').hidden = true; $('dialog').hidden = false; };
              $('cancel').onclick = () => { $('dialog').hidden = true; };
              $('confirmed').onclick = async () => {
                $('dialog').hidden = true;
                if (current) {
                  await window.mockOnTrash(dest, current.dataset.id, current.innerText);
                  current.remove();
                  current = null;
                }
              };
            </script>
          </body></html>`,
        });
      });

      return { ctx, page, events };
    };

    // =========================================================================
    // [2] J02 + J04 on Minimal Mock (14->12->14, 12->14->12, private files/folders)
    // =========================================================================
    console.log("\n[2] Kiểm tra J02 & J04 trên thư mục chung (14->12->14, 12->14->12, bảo toàn Photos + Teacher notes.xlsx + buổi khác)...");
    {
      const cid = "VT-C4K-JSA91";
      const { b12, b14 } = seedStudent(cid);
      const PARENT = "ParentMin123456789012";
      const STU = "StuMin123456789012345";
      const RECEIPTED_OLD_B14_ID = "ReceiptedB14Zip123456";
      const RECEIPTED_OLD_B14_NAME = "nguyen_an_SPCK_B14_1210_150000.zip";
      const entries: Record<string, MockDriveEntry[]> = {
        [PARENT]: [{ id: STU, name: "Nguyen An", kind: "folder" }],
        [STU]: [
          { id: "OldLegacyZip123456789", name: "Old1.zip", kind: "file" },
          { id: RECEIPTED_OLD_B14_ID, name: RECEIPTED_OLD_B14_NAME, kind: "file" },
          { id: "PrivateXls12345678901", name: "Teacher notes.xlsx", kind: "file" },
          { id: "PhotosDir123456789012", name: "Photos", kind: "folder" },
        ],
      };
      spckSessionRepo.updateDriveUploadMeta(
        cid,
        "A",
        14,
        JSON.stringify({
          version: 1,
          classId: cid,
          studentId: "A",
          sessionNumber: 14,
          parentDriveFolderId: PARENT,
          classDriveFolderId: PARENT,
          studentDriveFolderId: STU,
          targetDriveFolderId: STU,
          targetDriveFolderUrl: DRIVE_URL_PREFIX + STU,
          uploadedFileIds: [RECEIPTED_OLD_B14_ID],
          uploadedFileNames: [RECEIPTED_OLD_B14_NAME],
          uploadedFiles: [{ id: RECEIPTED_OLD_B14_ID, name: RECEIPTED_OLD_B14_NAME }],
          localFolderPath: b14.dir,
          folderDigest: "previous-b14-digest",
          uploadMode: "zip_bundle",
          uploadedAt: "2026-12-10T00:00:00.000Z",
        })
      );
      const mock = await createDriveMock({
        supportsNewFolder: false,
        titles: { [PARENT]: cid, [STU]: "Nguyen An" },
        entries,
      });

      const callUpload = async (sessionNumber: 12 | 14) => {
        const res = await uploadDrivePost(
          makeReq("http://127.0.0.1:3000/api/spck/upload-drive", {
            classId: cid,
            sessionNumber,
            driveFolderUrl: DRIVE_URL_PREFIX + PARENT,
            studentIds: ["A"],
            syncActiveSession: true,
          })
        );
        assert.equal(res.status, 200);
        return (await res.json()).driveResult;
      };

      // Turn 1: Upload S14 -> trashes ONLY receipted previous B14 ZIP; preserves un-receipted Old1.zip, Teacher notes.xlsx & Photos!
      const r1 = await callUpload(14);
      assert.equal(r1.successCount, 1);
      assert.equal(r1.uploadedStudentsCount, 1);
      assert.ok(
        entries[STU].some((e) => /_SPCK_B14_/.test(e.name) && e.id !== RECEIPTED_OLD_B14_ID),
        "New B14 ZIP must exist"
      );
      assert.ok(
        !entries[STU].some((e) => e.id === RECEIPTED_OLD_B14_ID),
        "K01: Receipted previous B14 ZIP should be trashed"
      );
      assert.ok(
        entries[STU].some((e) => e.id === "OldLegacyZip123456789" && e.name === "Old1.zip"),
        "K01: Un-receipted Old1.zip MUST be preserved"
      );
      assert.ok(entries[STU].some((e) => e.name === "Teacher notes.xlsx"), "J04: Teacher notes.xlsx preserved");
      assert.ok(entries[STU].some((e) => e.name === "Photos" && e.kind === "folder"), "J04: Photos folder preserved");

      // Turn 2: Upload S12 -> MUST NOT trash B14 ZIP, Old1.zip, Teacher notes.xlsx, or Photos!
      const r2 = await callUpload(12);
      assert.equal(r2.successCount, 1);
      assert.equal(r2.uploadedStudentsCount, 1);
      assert.ok(entries[STU].some((e) => /_SPCK_B14_/.test(e.name)), "J02: B14 ZIP MUST survive B12 upload");
      assert.ok(entries[STU].some((e) => /_SPCK_B12_/.test(e.name)), "J02: B12 ZIP must exist");
      assert.ok(entries[STU].some((e) => e.name === "Old1.zip"), "K01: Un-receipted Old1.zip preserved on B12");
      assert.ok(entries[STU].some((e) => e.name === "Teacher notes.xlsx"));
      assert.ok(entries[STU].some((e) => e.name === "Photos"));

      // Turn 3: Re-run S14 unchanged -> live-verified skip-unchanged!
      const uploadsBeforeR3 = mock.events.filter((e) => e[0] === "upload").length;
      const r3 = await callUpload(14);
      assert.equal(r3.successCount, 1);
      assert.equal(r3.skippedUnchangedCount, 1, "J03: live-verified unchanged S14 skips cleanly");
      assert.equal(r3.results[0].skippedUnchanged, true);
      assert.equal(mock.events.filter((e) => e[0] === "upload").length, uploadsBeforeR3);
      assert.ok(entries[STU].some((e) => /_SPCK_B14_/.test(e.name)));
      assert.ok(entries[STU].some((e) => /_SPCK_B12_/.test(e.name)));

      // Turn 4 (Reverse 12->14->12 check + editing B12):
      // Unchanged S12 skips cleanly; then editing B12 replaces ONLY old B12, keeping B14 & Old1.zip!
      const r4Skip = await callUpload(12);
      assert.equal(r4Skip.skippedUnchangedCount, 1, "Reverse 12->14->12 unchanged S12 skips cleanly");

      const oldB12Id = entries[STU].find((e) => /_SPCK_B12_/.test(e.name))!.id;
      const b14Id = entries[STU].find((e) => /_SPCK_B14_/.test(e.name))!.id;
      fs.writeFileSync(b12.fp, 'print("A-B12-v2-updated")\n', "utf8");

      const r5 = await callUpload(12);
      assert.equal(r5.successCount, 1);
      assert.equal(r5.uploadedStudentsCount, 1);
      assert.ok(!entries[STU].some((e) => e.id === oldB12Id), "Old B12 ZIP v1 should be replaced");
      assert.ok(entries[STU].some((e) => /_SPCK_B12_/.test(e.name) && e.id !== oldB12Id), "New B12 ZIP v2 must exist");
      assert.ok(entries[STU].some((e) => e.id === b14Id), "J02: B14 ZIP MUST remain untouched when updating B12");
      assert.ok(entries[STU].some((e) => e.name === "Old1.zip"), "K01: Un-receipted Old1.zip still preserved");
      assert.ok(entries[STU].some((e) => e.name === "Teacher notes.xlsx"));
      assert.ok(entries[STU].some((e) => e.name === "Photos"));

      await mock.ctx.close();
    }
    console.log("  -> PASS [2] J02 + J04 (minimal mock).");

    // =========================================================================
    // [3] J02 + J04 on Real-Like Google Drive DOM (WITH `Buổi 12` / `Buổi 14` subfolder creation!)
    // =========================================================================
    console.log("\n[3] Kiểm tra J02 & J04 tạo thư mục con theo buổi (Buổi 14 / Buổi 12) trên DOM Drive thật...");
    {
      const cid = "VT-C4K-JSA92";
      const { b14 } = seedStudent(cid);
      const PARENT = "ParentReal12345678901";
      const STU = "StuReal12345678901234";
      const entries: Record<string, MockDriveEntry[]> = {
        [PARENT]: [{ id: STU, name: "Nguyen An", kind: "folder" }],
        [STU]: [
          { id: "PrivateXls22345678901", name: "Teacher notes.xlsx", kind: "file" },
          { id: "PhotosDir223456789012", name: "Photos", kind: "folder" },
        ],
      };
      const mock = await createDriveMock({
        supportsNewFolder: true,
        titles: { [PARENT]: cid, [STU]: "Nguyen An" },
        entries,
      });

      const callUpload = async (sessionNumber: 12 | 14) => {
        const res = await uploadDrivePost(
          makeReq("http://127.0.0.1:3000/api/spck/upload-drive", {
            classId: cid,
            sessionNumber,
            driveFolderUrl: DRIVE_URL_PREFIX + PARENT,
            studentIds: ["A"],
            syncActiveSession: true,
          })
        );
        assert.equal(res.status, 200);
        return (await res.json()).driveResult;
      };

      // Upload S14 -> creates `Buổi 14` subfolder inside STU
      const r14 = await callUpload(14);
      assert.equal(r14.successCount, 1);
      const sub14Id = r14.results[0].driveFolderId as string;
      assert.notEqual(sub14Id, STU, "Real-like Drive MUST create a dedicated `Buổi 14` subfolder");
      assert.ok(entries[STU].some((e) => e.id === sub14Id && e.name === "Buổi 14" && e.kind === "folder"));
      assert.ok(entries[sub14Id].some((e) => /_SPCK_B14_/.test(e.name)));
      const meta14 = parseSpckSessionDriveUploadMeta(
        spckSessionRepo.findOne(cid, "A", 14)?.driveUploadMetaJson
      );
      assert.ok(meta14 && meta14.studentDriveFolderId === STU && meta14.targetDriveFolderId === sub14Id);

      // Upload S12 -> creates `Buổi 12` subfolder inside STU, leaves `Buổi 14` + `Photos` + `Teacher notes.xlsx` intact!
      const r12 = await callUpload(12);
      assert.equal(r12.successCount, 1);
      const sub12Id = r12.results[0].driveFolderId as string;
      assert.notEqual(sub12Id, STU);
      assert.notEqual(sub12Id, sub14Id, "Buổi 12 and Buổi 14 MUST have distinct Drive folder IDs");
      assert.ok(entries[STU].some((e) => e.id === sub12Id && e.name === "Buổi 12" && e.kind === "folder"));
      assert.ok(entries[STU].some((e) => e.id === sub14Id && e.name === "Buổi 14"));
      assert.ok(entries[STU].some((e) => e.name === "Photos"));
      assert.ok(entries[STU].some((e) => e.name === "Teacher notes.xlsx"));
      assert.ok(entries[sub12Id].some((e) => /_SPCK_B12_/.test(e.name)));
      assert.ok(entries[sub14Id].some((e) => /_SPCK_B14_/.test(e.name)));

      // Unchanged S14 -> finds existing `Buổi 14` and live-verified skips cleanly
      const r14Skip = await callUpload(14);
      assert.equal(r14Skip.skippedUnchangedCount, 1);
      assert.equal(r14Skip.results[0].driveFolderId, sub14Id);

      // Place a private file & subfolder inside `Buổi 14`, edit B14 locally, re-upload S14:
      // ONLY old B14 ZIP is trashed; private items inside `Buổi 14` AND `Buổi 12` are 100% preserved!
      entries[sub14Id].push(
        { id: "Sub14Notes12345678901", name: "Teacher notes.xlsx", kind: "file" },
        { id: "Sub14Photos1234567890", name: "Photos", kind: "folder" }
      );
      const oldB14ZipId = entries[sub14Id].find((e) => /_SPCK_B14_/.test(e.name))!.id;
      fs.writeFileSync(b14.fp, 'print("A-B14-v2")\n', "utf8");

      const r14V2 = await callUpload(14);
      assert.equal(r14V2.successCount, 1);
      assert.equal(r14V2.uploadedStudentsCount, 1);
      assert.equal(r14V2.results[0].driveFolderId, sub14Id);
      assert.ok(!entries[sub14Id].some((e) => e.id === oldB14ZipId), "Old B14 v1 ZIP should be trashed");
      assert.ok(entries[sub14Id].some((e) => /_SPCK_B14_/.test(e.name) && e.id !== oldB14ZipId));
      assert.ok(entries[sub14Id].some((e) => e.name === "Teacher notes.xlsx"));
      assert.ok(entries[sub14Id].some((e) => e.name === "Photos"));
      assert.ok(entries[sub12Id].some((e) => /_SPCK_B12_/.test(e.name)), "Buổi 12 untouched");

      await mock.ctx.close();
    }
    console.log("  -> PASS [3] J02 + J04 (real-like Drive subfolder creation).");

    // =========================================================================
    // [4] J03: Changed parent folder (`new-parent`), deleted remote file, unreadable Drive
    // =========================================================================
    console.log("\n[4] Kiểm tra J03 (đổi thư mục cha new-parent, tệp đích bị xóa trên Drive, trang Drive không đọc được)...");
    {
      const cid = "VT-C4K-JSA93";
      seedStudent(cid);
      const PARENT_A = "ParentAAA123456789012";
      const PARENT_B = "ParentBBB123456789012";
      const STU_A = "StuAAA123456789012345";
      const STU_B = "StuBBB123456789012345";
      const entries: Record<string, MockDriveEntry[]> = {
        [PARENT_A]: [{ id: STU_A, name: "Nguyen An", kind: "folder" }],
        [STU_A]: [],
        [PARENT_B]: [{ id: STU_B, name: "Nguyen An", kind: "folder" }],
        [STU_B]: [],
      };
      const omitMainForFolderIds = new Set<string>();
      const mock = await createDriveMock({
        supportsNewFolder: false,
        titles: {
          [PARENT_A]: cid,
          [STU_A]: "Nguyen An",
          [PARENT_B]: cid,
          [STU_B]: "Nguyen An",
        },
        entries,
        omitMainForFolderIds,
      });

      const callUpload = async (parentId: string) => {
        const res = await uploadDrivePost(
          makeReq("http://127.0.0.1:3000/api/spck/upload-drive", {
            classId: cid,
            sessionNumber: 14,
            driveFolderUrl: DRIVE_URL_PREFIX + parentId,
            studentIds: ["A"],
            syncActiveSession: true,
          })
        );
        return { status: res.status, json: await res.json() };
      };

      // 4a: Upload under PARENT_A
      const rA1 = await callUpload(PARENT_A);
      assert.equal(rA1.status, 200);
      assert.equal(rA1.json.driveResult.uploadedStudentsCount, 1);
      assert.equal(rA1.json.driveResult.results[0].driveFolderId, STU_A);
      assert.equal(entries[STU_A].length, 1);

      // 4b: Delete the remote ZIP from STU_A -> next call MUST NOT skip, must re-upload!
      entries[STU_A] = [];
      const rAReupload = await callUpload(PARENT_A);
      assert.equal(rAReupload.status, 200);
      assert.equal(rAReupload.json.driveResult.skippedUnchangedCount, 0, "J03: deleted remote file MUST NOT skip");
      assert.equal(rAReupload.json.driveResult.uploadedStudentsCount, 1, "J03: must re-upload missing remote file");
      assert.equal(entries[STU_A].length, 1);

      // 4c: Corrupt Drive page (omit `[role="main"]`) -> MUST fail closed, NEVER false SUCCESS!
      omitMainForFolderIds.add(STU_A);
      const rUnreadable = await callUpload(PARENT_A);
      assert.equal(rUnreadable.json.driveResult.successCount, 0, "J03: unreadable Drive MUST NOT report SUCCESS");
      assert.equal(rUnreadable.json.driveResult.skippedUnchangedCount, 0);
      assert.equal(rUnreadable.json.driveResult.failedCount, 1);
      omitMainForFolderIds.delete(STU_A);

      // 4d: Switch parent from PARENT_A -> PARENT_B (`new-parent`) -> MUST NOT skip, must upload under STU_B!
      const rB = await callUpload(PARENT_B);
      assert.equal(rB.status, 200);
      assert.equal(rB.json.driveResult.skippedUnchangedCount, 0, "J03: new parent MUST NOT skip");
      assert.equal(rB.json.driveResult.uploadedStudentsCount, 1);
      assert.equal(rB.json.driveResult.results[0].driveFolderId, STU_B);
      assert.notEqual(rB.json.driveResult.results[0].driveFolderId, STU_A);
      assert.equal(entries[STU_B].length, 1);

      await mock.ctx.close();
    }
    console.log("  -> PASS [4] J03.");

    // =========================================================================
    // [5] J05: Local file edited during upload (at filechooser, during onFiles, before trash)
    // =========================================================================
    console.log("\n[5] Kiểm tra J05 sửa tệp nguồn trong lúc tải (filechooser, sau upload, trước trash -> 0 xóa cũ, 0 gắn link, FAILED)...");
    for (const [timing, idx] of [
      ["at-filechooser", 0],
      ["during-upload", 1],
      ["before-trash", 2],
    ] as const) {
      const cid = `VT-C4K-JSA9${4 + idx}`;
      const { b14 } = seedStudent(cid);
      const PARENT = `ParentJ05_${idx}_12345678`;
      const STU = `StuJ05_${idx}_12345678901`;
      const oldJ05Id = `OldJ05_${idx}_1234567890`;
      const entries: Record<string, MockDriveEntry[]> = {
        [PARENT]: [{ id: STU, name: "Nguyen An", kind: "folder" }],
        [STU]: [{ id: oldJ05Id, name: "Old1.zip", kind: "file" }],
      };
      // K01: Seed valid B14 receipt for Old1.zip so cleanup is eligible and `before-trash` trap genuinely triggers.
      spckSessionRepo.updateDriveUploadMeta(
        cid,
        "A",
        14,
        JSON.stringify({
          version: 1,
          classId: cid,
          studentId: "A",
          sessionNumber: 14,
          parentDriveFolderId: PARENT,
          classDriveFolderId: PARENT,
          studentDriveFolderId: STU,
          targetDriveFolderId: STU,
          targetDriveFolderUrl: DRIVE_URL_PREFIX + STU,
          uploadedFileIds: [oldJ05Id],
          uploadedFileNames: ["Old1.zip"],
          uploadedFiles: [{ id: oldJ05Id, name: "Old1.zip" }],
          localFolderPath: b14.dir,
          folderDigest: "previous-j05-digest",
          uploadMode: "zip_bundle",
          uploadedAt: "2026-12-10T00:00:00.000Z",
        })
      );

      const mock = await createDriveMock({
        supportsNewFolder: false,
        titles: { [PARENT]: cid, [STU]: "Nguyen An" },
        entries,
        onUploadHook: () => {
          if (timing === "during-upload") {
            fs.writeFileSync(b14.fp, 'print("edited during upload")\n', "utf8");
          }
        },
        onContextMenuHook: () => {
          if (timing === "before-trash") {
            fs.writeFileSync(b14.fp, 'print("edited before trash")\n', "utf8");
          }
        },
      });

      if (timing === "at-filechooser") {
        mock.page.once("filechooser", () => {
          fs.writeFileSync(b14.fp, 'print("edited at filechooser")\n', "utf8");
        });
      }

      const res = await uploadDrivePost(
        makeReq("http://127.0.0.1:3000/api/spck/upload-drive", {
          classId: cid,
          sessionNumber: 14,
          driveFolderUrl: DRIVE_URL_PREFIX + PARENT,
          studentIds: ["A"],
          syncActiveSession: true,
        })
      );
      const data = await res.json();
      const batch = data.driveResult;
      const trashes = mock.events.filter((e) => e[0] === "trash");

      if (timing === "before-trash") {
        assert.ok(
          mock.events.some((e) => e[0] === "contextmenu"),
          "J05 (before-trash): MUST actually open contextmenu on receipted Old1.zip"
        );
      }
      assert.equal(trashes.length, 0, `J05 (${timing}): MUST trash 0 old files`);
      assert.ok(entries[STU].some((e) => e.name === "Old1.zip"), `J05 (${timing}): Old1.zip MUST remain intact`);
      assert.equal(batch.successCount, 0, `J05 (${timing}): MUST NOT report SUCCESS`);
      assert.equal(batch.failedCount, 1, `J05 (${timing}): MUST report FAILED`);
      assert.match(String(batch.results[0]?.errorMessage || ""), /Local Folder Modified|thay đổi/i);
      assert.equal(spckSessionRepo.findOne(cid, "A", 14)?.relatedLinksJson, "[]", `J05 (${timing}): 0 Drive link saved to session`);
      assert.equal(spckUploadRepo.findOne(cid, "A")?.relatedLinksJson, "[]", `J05 (${timing}): 0 Drive link saved to shared`);

      await mock.ctx.close();
    }
    console.log("  -> PASS [5] J05 (3/3 timings).");

    assert.equal(unhandledRejections.length, 0, `Unhandled rejections: ${JSON.stringify(unhandledRejections)}`);
    for (const [p, beforeSha] of PROTECTED_SHA_BEFORE.entries()) {
      assert.equal(sha256IfExists(p), beforeSha, `Real file mutated unexpectedly: ${p}`);
    }

    console.log("\n✅ TOÀN BỘ KIỂM THỬ AUDIT v3.9.37 DRIVE UPLOADER (J02, J03, J04, J05, J06) PASS 100%!");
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
  console.error("❌ TEST AUDIT v3.9.37 DRIVE FAILED:", err);
  process.exitCode = 1;
});
