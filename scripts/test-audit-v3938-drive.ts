/**
 * MINDX AUTOMATION BOT — ISOLATED REGRESSION SUITE FOR AUDIT v3.9.38 DRIVE UPLOADER (K01)
 * Covers Audit v3.9.37-R2 K01: Receipt-Only ZIP Cleanup & Receipt Persistence.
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

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-v3938-drive-k01-"));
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
process.env.MINDX_DB_PATH = path.join(tempRoot, "v3938_drive.db");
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
  throw new Error("Network blocked in test-audit-v3938-drive.ts");
}) as typeof fetch;

const DRIVE_URL_PREFIX = "https://drive.google.com/drive/folders/";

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

interface MockDriveEntry {
  id: string;
  name: string;
  kind: "folder" | "file";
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
  const { POST: uploadDrivePost } = await import("../src/app/api/spck/upload-drive/route");
  const {
    parseSpckSessionDriveUploadMeta,
    shouldTrashPreExistingDriveItemForSession,
    SpckDriveUploader,
  } = await import("../src/lib/playwright/spck-drive-uploader");

  const origGetPage = BrowserManager.prototype.getPage;
  let browser: Awaited<ReturnType<typeof chromium.launch>> | null = null;

  try {
    console.log("🚀 BẮT ĐẦU KIỂM THỬ CÔ LẬP AUDIT v3.9.38 DRIVE UPLOADER (K01 — RECEIPT-ONLY ZIP CLEANUP)");

    // =========================================================================
    // [0] Pure unit tests for K01 receipt-only ZIP predicate
    // =========================================================================
    console.log("\n[0] Kiểm tra hàm shouldTrashPreExistingDriveItemForSession chỉ xóa .zip có biên nhận ID đúng buổi...");
    {
      const ctxB14 = {
        currentSessionNumber: 14 as const,
        thisSessionOwnedIds: new Set(["RealZip1234567890123", "SlideB14_ID"]),
        thisSessionOwnedNamesLower: new Set([
          "nguyen_an_spck_b14_1212_160000.zip",
          "slide_b14.pptx",
        ]),
        otherSessionOwnedIds: new Set(["OtherZipB12_ID"]),
        otherSessionOwnedNamesLower: new Set(["nguyen_an_spck_b12_1212_160000.zip"]),
        newStandaloneMediaNamesLower: new Set<string>(),
      };

      assert.equal(
        shouldTrashPreExistingDriveItemForSession(
          { id: "ZipFile1234567890123456", name: "Tai lieu rieng.zip", isFolder: false },
          ctxB14
        ),
        false,
        "K01: Private un-receipted ZIP MUST NEVER be trashed"
      );
      assert.equal(
        shouldTrashPreExistingDriveItemForSession(
          { id: "OldZipNoReceipt1234567", name: "Old1.zip", isFolder: false },
          ctxB14
        ),
        false,
        "K01: Legacy untagged un-receipted ZIP MUST NEVER be trashed"
      );
      assert.equal(
        shouldTrashPreExistingDriveItemForSession(
          { id: "FakeBotZipNoReceipt123", name: "nguyen_an_SPCK_B14_1111_111111.zip", isFolder: false },
          ctxB14
        ),
        false,
        "K01: Un-receipted bot-like filename MUST NEVER be trashed"
      );
      assert.equal(
        shouldTrashPreExistingDriveItemForSession(
          { id: "FakeUnscopedBotZip1234", name: "nguyen_an_SPCK_SPCK_1111_111111.zip", isFolder: false },
          ctxB14
        ),
        false,
        "K01: Un-receipted unscoped bot-like ZIP MUST NEVER be trashed"
      );
      assert.equal(
        shouldTrashPreExistingDriveItemForSession(
          { id: "SwappedIdSameName12345", name: "nguyen_an_SPCK_B14_1212_160000.zip", isFolder: false },
          ctxB14
        ),
        false,
        "K01: Same-name .zip with DIFFERENT ID (not in thisSessionOwnedIds) MUST NEVER be trashed"
      );
      assert.equal(
        shouldTrashPreExistingDriveItemForSession(
          { id: "RealZip1234567890123", name: "nguyen_an_SPCK_B14_1212_160000.zip", isFolder: false },
          ctxB14
        ),
        true,
        "K01: Receipted .zip matching thisSessionOwnedIds MUST be trashed"
      );
      assert.equal(
        shouldTrashPreExistingDriveItemForSession(
          { id: "RealZip1234567890123", name: "Nguyen An - Buoi 12.zip", isFolder: false },
          ctxB14
        ),
        false,
        "Rule 2: Even with matching ID, file tagged with a different session MUST be protected"
      );
      assert.equal(
        shouldTrashPreExistingDriveItemForSession(
          { id: "OtherZipB12_ID", name: "nguyen_an_SPCK_B14_1212_160000.zip", isFolder: false },
          ctxB14
        ),
        false,
        "Rule 1: File owned by another session MUST be protected"
      );
      assert.equal(
        shouldTrashPreExistingDriveItemForSession(
          { id: "PrivateXls12345678901", name: "Teacher notes.xlsx", isFolder: false },
          ctxB14
        ),
        false,
        "Private non-ZIP file MUST be protected"
      );
      assert.equal(
        shouldTrashPreExistingDriveItemForSession(
          { id: "Photos12345678901234", name: "Photos", isFolder: true },
          ctxB14
        ),
        false,
        "Rule 0: Folder MUST NEVER be trashed"
      );
    }
    console.log("  -> PASS [0].");

    browser = await chromium.launch({ headless: true });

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

    const seedReceipt = (params: {
      cid: string;
      sessionNumber: 12 | 13 | 14;
      parentId: string;
      studentFolderId: string;
      targetFolderId: string;
      fileId: string;
      fileName: string;
      localFolderPath: string;
      version?: 1 | 2;
    }) => {
      const receipt = {
        version: params.version ?? 1,
        classId: params.cid,
        studentId: "A",
        sessionNumber: params.sessionNumber,
        parentDriveFolderId: params.parentId,
        classDriveFolderId: params.parentId,
        studentDriveFolderId: params.studentFolderId,
        targetDriveFolderId: params.targetFolderId,
        targetDriveFolderUrl: DRIVE_URL_PREFIX + params.targetFolderId,
        uploadedFileIds: [params.fileId],
        uploadedFileNames: [params.fileName],
        uploadedFiles: [{ id: params.fileId, name: params.fileName }],
        localFolderPath: params.localFolderPath,
        folderDigest: "previous-content",
        uploadMode: "zip_bundle",
        uploadedAt: "2026-12-10T00:00:00.000Z",
      };
      spckSessionRepo.updateDriveUploadMeta(
        params.cid,
        "A",
        params.sessionNumber,
        JSON.stringify(receipt)
      );
    };

    const createDriveMock = async (opts: {
      supportsNewFolder: boolean;
      titles: Record<string, string>;
      entries: Record<string, MockDriveEntry[]>;
      trapMode?: "swap" | "vanish" | "renamed";
      injectConcurrentPrivateZipOnFirstUpload?: boolean;
    }) => {
      const events: any[] = [];
      const ctx = await browser!.newContext({ serviceWorkers: "block" });
      const page = await ctx.newPage();
      page.setDefaultTimeout(2500);
      const rawWait = page.waitForTimeout.bind(page);
      page.waitForTimeout = (ms: number) => rawWait(Math.min(ms, 30));
      BrowserManager.prototype.getPage = async () => page;

      let idSeq = 100;
      let injectedConcurrent = false;
      await page.exposeFunction("mockOnUpload", async (dest: string, b64: string, filename: string) => {
        let zipEntries: Array<[string, string]> = [];
        if (filename.toLowerCase().endsWith(".zip")) {
          const zip = new AdmZip(Buffer.from(b64, "base64"));
          zipEntries = zip
            .getEntries()
            .filter((e) => !e.isDirectory)
            .map((e) => [e.entryName, e.getData().toString("utf8").trim()] as [string, string]);
        }
        const newId = `NewFileId1234567890_${++idSeq}`;
        opts.entries[dest] = opts.entries[dest] || [];
        opts.entries[dest].unshift({ id: newId, name: filename, kind: "file" });
        events.push(["upload", dest, filename, zipEntries, newId]);

        let extraRow: MockDriveEntry | null = null;
        if (opts.injectConcurrentPrivateZipOnFirstUpload && !injectedConcurrent) {
          injectedConcurrent = true;
          extraRow = {
            id: "ConcurrentForeignZip123",
            name: "ConcurrentPrivate.zip",
            kind: "file",
          };
          opts.entries[dest].push(extraRow);
          events.push(["concurrentForeignDrop", dest, extraRow.id, extraRow.name]);
        }
        return { newId, extraRow };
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
      await page.exposeFunction("mockOnEvent", async (...args: any[]) => {
        events.push(args);
      });

      await ctx.route("**/*", async (route) => {
        const u = route.request().url();
        const id = u.split("/").pop() || "";
        if (!u.startsWith(DRIVE_URL_PREFIX) || !(id in opts.entries)) {
          return route.abort();
        }
        const title = opts.titles[id] || "Drive Folder";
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
            <main role="main"></main>
            <button hidden id="trash" role="menuitem">Move to trash</button>
            <div role="dialog" hidden id="dialog">
              <button id="cancel">Cancel</button>
              <button id="confirmed">Move to trash</button>
            </div>
            <script>
              const $ = (s) => document.getElementById(s);
              const table = document.querySelector('main');
              const dest = ${JSON.stringify(id)};
              const trapMode = ${JSON.stringify(opts.trapMode || "")};
              let current = null, newest = null;
              function addRow(x) {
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
                  if (trapMode === 'swap' && newest) {
                    newest.dataset.id = 'Different123456789012345';
                    await window.mockOnEvent('swappedNewId', newest.dataset.id);
                  }
                  if (trapMode === 'vanish' && newest) {
                    newest.remove();
                    await window.mockOnEvent('removedNew', dest);
                  }
                  if (trapMode === 'renamed') {
                    current.innerText = 'Teacher notes.xlsx';
                    await window.mockOnEvent('renamedOld', current.innerText);
                  }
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
                  const res = await window.mockOnUpload(dest, btoa(String.fromCharCode(...new Uint8Array(b))), f.name);
                  newest = addRow({ id: res.newId, name: f.name, kind: 'file' });
                  if (res.extraRow) addRow(res.extraRow);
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
    // [1] K01: Private un-receipted ZIP + un-receipted bot-like ZIP preserved in BOTH `Buổi 14` & student root,
    //          while receipted RealZip IS replaced & concurrent foreign ZIP never enters receipt!
    // =========================================================================
    console.log("\n[1] Kiểm tra K01 giữ ZIP riêng & ZIP giống tên bot không biên nhận ở cả thư mục con Buổi 14 lẫn thư mục gốc, chỉ thay RealZip có biên nhận...");
    for (const [layout, idx] of [
      ["slot", 0],
      ["root", 1],
    ] as const) {
      const cid = `VT-C4K-JSA8${idx}`;
      const { b14 } = seedStudent(cid);
      const PARENT = `ParentK01_${layout}_123456`;
      const STU = `StuK01_${layout}_123456789`;
      const SUB14 = `FolderSession14_${layout}_12`;
      const targetId = layout === "slot" ? SUB14 : STU;

      const misc: MockDriveEntry[] = [
        { id: "ZipFile1234567890123456", name: "Tai lieu rieng.zip", kind: "file" },
        { id: "BotLikeNoReceipt1234567", name: "nguyen_an_SPCK_B14_1111_111111.zip", kind: "file" },
        { id: "PrivateXls12345678901", name: "Teacher notes.xlsx", kind: "file" },
        { id: "Photos12345678901234", name: "Photos", kind: "folder" },
        { id: "OtherZip1234567890123", name: "nguyen_an_SPCK_B12_1212_160000.zip", kind: "file" },
        { id: "RealZip1234567890123", name: "nguyen_an_SPCK_B14_1212_160000.zip", kind: "file" },
      ];

      const entries: Record<string, MockDriveEntry[]> =
        layout === "slot"
          ? {
              [PARENT]: [{ id: STU, name: "Nguyen An", kind: "folder" }],
              [STU]: [{ id: SUB14, name: "Buổi 14", kind: "folder" }],
              [SUB14]: [...misc],
            }
          : {
              [PARENT]: [{ id: STU, name: "Nguyen An", kind: "folder" }],
              [STU]: [...misc],
            };

      seedReceipt({
        cid,
        sessionNumber: 14,
        parentId: PARENT,
        studentFolderId: STU,
        targetFolderId: targetId,
        fileId: "RealZip1234567890123",
        fileName: "nguyen_an_SPCK_B14_1212_160000.zip",
        localFolderPath: b14.dir,
      });

      const mock = await createDriveMock({
        supportsNewFolder: false,
        titles: { [PARENT]: cid, [STU]: "Nguyen An", [SUB14]: "Buổi 14" },
        entries,
        injectConcurrentPrivateZipOnFirstUpload: true,
      });

      const res = await uploadDrivePost(
        makeReq("http://127.0.0.1:3000/api/spck/upload-drive", {
          classId: cid,
          sessionNumber: 14,
          driveFolderUrl: DRIVE_URL_PREFIX + PARENT,
          studentIds: ["A"],
          syncActiveSession: true,
        })
      );
      assert.equal(res.status, 200);
      const batch = (await res.json()).driveResult;
      assert.equal(batch.successCount, 1, `K01 (${layout}): upload must succeed`);
      assert.equal(batch.results[0].driveFolderId, targetId);

      const trashes = mock.events.filter((e) => e[0] === "trash");
      assert.deepEqual(
        trashes.map((e) => e[2]),
        ["nguyen_an_SPCK_B14_1212_160000.zip"],
        `K01 (${layout}): ONLY receipted RealZip may be trashed`
      );
      assert.equal(trashes[0][3], "RealZip1234567890123");

      assert.ok(
        entries[targetId].some((e) => e.id === "ZipFile1234567890123456" && e.name === "Tai lieu rieng.zip"),
        `K01 (${layout}): Tai lieu rieng.zip MUST remain untouched`
      );
      assert.ok(
        entries[targetId].some((e) => e.id === "BotLikeNoReceipt1234567"),
        `K01 (${layout}): Un-receipted bot-like ZIP MUST remain untouched`
      );
      assert.ok(
        entries[targetId].some((e) => e.id === "OtherZip1234567890123"),
        `K01 (${layout}): Other session B12 ZIP MUST remain untouched`
      );
      assert.ok(
        entries[targetId].some((e) => e.id === "PrivateXls12345678901"),
        `K01 (${layout}): Teacher notes.xlsx MUST remain untouched`
      );
      assert.ok(
        entries[targetId].some((e) => e.id === "Photos12345678901234" && e.kind === "folder"),
        `K01 (${layout}): Photos folder MUST remain untouched`
      );
      assert.ok(
        entries[targetId].some((e) => e.id === "ConcurrentForeignZip123"),
        `K01 (${layout}): Concurrent foreign ZIP MUST remain untouched`
      );

      // Verify newly persisted receipt contains ONLY our uploaded ZIP ID (NOT ConcurrentForeignZip123)
      const savedMeta = parseSpckSessionDriveUploadMeta(
        spckSessionRepo.findOne(cid, "A", 14)?.driveUploadMetaJson
      );
      assert.ok(savedMeta, `K01 (${layout}): new receipt must be persisted`);
      assert.equal(savedMeta.uploadedFileIds.length, 1);
      assert.ok(!savedMeta.uploadedFileIds.includes("ConcurrentForeignZip123"));
      assert.ok(!savedMeta.uploadedFileIds.includes("RealZip1234567890123"));

      await mock.ctx.close();
    }
    console.log("  -> PASS [1] K01 slot & root.");

    // =========================================================================
    // [2] Sequences: 14 -> 12 -> 14 (re-upload) AND 12 -> 14 -> 12 (re-upload)
    // =========================================================================
    console.log("\n[2] Kiểm tra chuỗi 14 -> 12 -> 14 và 12 -> 14 -> 12 giữ ZIP buổi khác + ZIP riêng, thay đúng ZIP có biên nhận của chính buổi đó...");
    for (const [seqName, order, idx] of [
      ["14->12->14", [14, 12, 14] as const, 2],
      ["12->14->12", [12, 14, 12] as const, 3],
    ] as const) {
      const cid = `VT-C4K-JSA8${idx}`;
      const { b12, b14 } = seedStudent(cid);
      const PARENT = `ParentSeq_${idx}_12345678`;
      const STU = `StuSeq_${idx}_12345678901`;
      const entries: Record<string, MockDriveEntry[]> = {
        [PARENT]: [{ id: STU, name: "Nguyen An", kind: "folder" }],
        [STU]: [
          { id: "PrivateSeqZip12345678", name: "Tai lieu rieng.zip", kind: "file" },
          { id: "PrivateSeqXls12345678", name: "Teacher notes.xlsx", kind: "file" },
        ],
      };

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

      const [firstSn, secondSn, thirdSn] = order;
      const r1 = await callUpload(firstSn);
      assert.equal(r1.successCount, 1);
      assert.equal(r1.uploadedStudentsCount, 1);
      const firstReceipt = parseSpckSessionDriveUploadMeta(
        spckSessionRepo.findOne(cid, "A", firstSn)?.driveUploadMetaJson
      );
      assert.ok(firstReceipt && firstReceipt.uploadedFileIds.length === 1);
      const firstZipId = firstReceipt.uploadedFileIds[0];

      const r2 = await callUpload(secondSn);
      assert.equal(r2.successCount, 1);
      assert.equal(r2.uploadedStudentsCount, 1);
      const secondReceipt = parseSpckSessionDriveUploadMeta(
        spckSessionRepo.findOne(cid, "A", secondSn)?.driveUploadMetaJson
      );
      assert.ok(secondReceipt && secondReceipt.uploadedFileIds.length === 1);
      const secondZipId = secondReceipt.uploadedFileIds[0];
      assert.ok(entries[STU].some((e) => e.id === firstZipId), `${seqName}: first session ZIP survives`);
      assert.ok(entries[STU].some((e) => e.id === "PrivateSeqZip12345678"), `${seqName}: private ZIP survives`);

      // Third turn (unchanged): live-verified skip
      const r3Skip = await callUpload(thirdSn);
      assert.equal(r3Skip.skippedUnchangedCount, 1, `${seqName}: unchanged third turn skips cleanly`);

      // Now edit thirdSn locally and re-upload -> MUST replace ONLY thirdSn's receipted v1 ZIP!
      const editFile = thirdSn === 14 ? b14.fp : b12.fp;
      fs.writeFileSync(editFile, `print("A-B${thirdSn}-v2-edited")\n`, "utf8");
      const r3Update = await callUpload(thirdSn);
      assert.equal(r3Update.successCount, 1);
      assert.equal(r3Update.uploadedStudentsCount, 1);

      const updatedReceipt = parseSpckSessionDriveUploadMeta(
        spckSessionRepo.findOne(cid, "A", thirdSn)?.driveUploadMetaJson
      );
      assert.ok(updatedReceipt && updatedReceipt.uploadedFileIds.length === 1);
      const newThirdZipId = updatedReceipt.uploadedFileIds[0];
      assert.notEqual(newThirdZipId, firstZipId, `${seqName}: new v2 ZIP must have new Drive ID`);
      assert.ok(!entries[STU].some((e) => e.id === firstZipId), `${seqName}: old receipted v1 ZIP replaced`);
      assert.ok(entries[STU].some((e) => e.id === newThirdZipId), `${seqName}: new v2 ZIP present`);
      assert.ok(entries[STU].some((e) => e.id === secondZipId), `${seqName}: other session ZIP preserved`);
      assert.ok(entries[STU].some((e) => e.id === "PrivateSeqZip12345678"), `${seqName}: private ZIP preserved`);
      assert.ok(entries[STU].some((e) => e.id === "PrivateSeqXls12345678"), `${seqName}: private xlsx preserved`);

      await mock.ctx.close();
    }
    console.log("  -> PASS [2] 14->12->14 & 12->14->12 sequences.");

    // =========================================================================
    // [3] v3.9.39 Owner policy (Item 03): `uploadMode="tree"` strictly rejected (0 browser/Drive/DB mutations)
    // =========================================================================
    console.log("\n[3] Kiểm tra chế độ uploadMode='tree' bị từ chối tuyệt đối (HTTP 400 + chặn trực tiếp, 0 trình duyệt/Drive/DB)...");
    {
      const cid = "VT-C4K-JSA84";
      const { b14 } = seedStudent(cid);
      const subDir = path.join(b14.dir, "assets");
      fs.mkdirSync(subDir, { recursive: true });
      fs.writeFileSync(path.join(subDir, "sprite.txt"), "sprite-data\n", "utf8");

      const PARENT = "ParentTree12345678901";
      let browserTouches = 0;
      BrowserManager.prototype.getPage = async () => {
        browserTouches += 1;
        throw new Error("Browser must NOT be opened for disabled uploadMode='tree'");
      };

      const httpRes = await uploadDrivePost(
        makeReq("http://127.0.0.1:3000/api/spck/upload-drive", {
          classId: cid,
          sessionNumber: 14,
          driveFolderUrl: DRIVE_URL_PREFIX + PARENT,
          studentIds: ["A"],
          syncActiveSession: true,
          uploadMode: "tree",
        })
      );
      assert.equal(httpRes.status, 400, "API route must reject uploadMode='tree' with HTTP 400");
      const httpJson = await httpRes.json();
      assert.equal(httpJson.success, false);
      assert.match(String(httpJson.error || ""), /vô hiệu hóa|zip_bundle/i);

      await assert.rejects(
        () =>
          SpckDriveUploader.uploadClassSpckToGoogleDrive({
            classId: cid,
            sessionNumber: 14,
            driveFolderUrl: DRIVE_URL_PREFIX + PARENT,
            studentIds: ["A"],
            syncActiveSession: true,
            uploadMode: "tree",
          }),
        /vô hiệu hóa|zip_bundle/i,
        "Direct SpckDriveUploader.uploadClassSpckToGoogleDrive must fail closed on uploadMode='tree'"
      );

      assert.equal(browserTouches, 0, "0 browser opens on disabled uploadMode='tree'");
      assert.equal(
        parseSpckSessionDriveUploadMeta(spckSessionRepo.findOne(cid, "A", 14)?.driveUploadMetaJson),
        null,
        "0 receipt written on disabled uploadMode='tree'"
      );
      assert.equal(spckSessionRepo.findOne(cid, "A", 14)?.relatedLinksJson, "[]");
    }
    console.log("  -> PASS [3] strict tree-mode rejection.");

    // =========================================================================
    // [4] Safety traps (`swap`, `vanish`, `renamed`) with valid receipt on RealZip
    // =========================================================================
    console.log("\n[4] Kiểm tra bẫy an toàn swap, vanish, renamed khi ZIP cũ có biên nhận hợp lệ...");
    for (const [trapMode, idx] of [
      ["swap", 5],
      ["vanish", 6],
      ["renamed", 7],
    ] as const) {
      const cid = `VT-C4K-JSA8${idx}`;
      const { b14 } = seedStudent(cid);
      const PARENT = `ParentTrap_${trapMode}_1234`;
      const STU = `StuTrap_${trapMode}_1234567`;
      const entries: Record<string, MockDriveEntry[]> = {
        [PARENT]: [{ id: STU, name: "Nguyen An", kind: "folder" }],
        [STU]: [
          { id: "RealZip1234567890123", name: "Old1.zip", kind: "file" },
          { id: "PrivateTrapZip1234567", name: "Tai lieu rieng.zip", kind: "file" },
        ],
      };

      seedReceipt({
        cid,
        sessionNumber: 14,
        parentId: PARENT,
        studentFolderId: STU,
        targetFolderId: STU,
        fileId: "RealZip1234567890123",
        fileName: "Old1.zip",
        localFolderPath: b14.dir,
        version: 2,
      });

      const mock = await createDriveMock({
        supportsNewFolder: false,
        titles: { [PARENT]: cid, [STU]: "Nguyen An" },
        entries,
        trapMode,
      });

      const res = await uploadDrivePost(
        makeReq("http://127.0.0.1:3000/api/spck/upload-drive", {
          classId: cid,
          sessionNumber: 14,
          driveFolderUrl: DRIVE_URL_PREFIX + PARENT,
          studentIds: ["A"],
          syncActiveSession: true,
        })
      );
      const batch = (await res.json()).driveResult;
      const trashes = mock.events.filter((e) => e[0] === "trash");
      assert.equal(trashes.length, 0, `${trapMode}: 0 trash allowed`);
      assert.ok(entries[STU].some((e) => e.id === "PrivateTrapZip1234567"), `${trapMode}: private ZIP intact`);

      if (trapMode === "swap") {
        assert.ok(mock.events.some((e) => e[0] === "swappedNewId"), "swap: swappedNewId must trigger");
        assert.equal(batch.successCount, 0, "swap: MUST NOT report SUCCESS");
        assert.equal(spckSessionRepo.findOne(cid, "A", 14)?.relatedLinksJson, "[]");
      } else if (trapMode === "vanish") {
        assert.ok(mock.events.some((e) => e[0] === "removedNew"), "vanish: removedNew must trigger");
        assert.equal(batch.successCount, 0, "vanish: MUST NOT report SUCCESS");
        assert.equal(spckSessionRepo.findOne(cid, "A", 14)?.relatedLinksJson, "[]");
      } else if (trapMode === "renamed") {
        assert.ok(mock.events.some((e) => e[0] === "renamedOld"), "renamed: renamedOld must trigger");
        const warns = getDb()
          .prepare(`SELECT message FROM job_logs WHERE classId = ? AND level = 'WARN'`)
          .all(cid) as Array<{ message: string }>;
        assert.ok(
          warns.some((w) => w.message.includes("Teacher notes.xlsx")),
          "renamed: expected WARN log protecting Teacher notes.xlsx"
        );
      }

      await mock.ctx.close();
    }
    console.log("  -> PASS [4] swap, vanish, renamed safety traps.");

    // =========================================================================
    // [5] Cross-slot / cross-folder receipt isolation check
    // =========================================================================
    console.log("\n[5] Kiểm tra biên nhận khác buổi / khác thư mục đích tuyệt đối không cho phép xóa ZIP ở buổi hiện tại...");
    {
      const cid = "VT-C4K-JSA88";
      const { b12, b14 } = seedStudent(cid);
      const PARENT = "ParentIso123456789012";
      const STU = "StuIso123456789012345";
      const entries: Record<string, MockDriveEntry[]> = {
        [PARENT]: [{ id: STU, name: "Nguyen An", kind: "folder" }],
        [STU]: [
          { id: "B12ReceiptedZip123456", name: "nguyen_an_SPCK_B12_1210_150000.zip", kind: "file" },
          { id: "WrongFolderZip1234567", name: "nguyen_an_SPCK_B14_1210_150000.zip", kind: "file" },
        ],
      };

      // B12 receipt points to B12ReceiptedZip123456 in STU
      seedReceipt({
        cid,
        sessionNumber: 12,
        parentId: PARENT,
        studentFolderId: STU,
        targetFolderId: STU,
        fileId: "B12ReceiptedZip123456",
        fileName: "nguyen_an_SPCK_B12_1210_150000.zip",
        localFolderPath: b12.dir,
      });
      // B14 receipt points to WrongFolderZip1234567, BUT under a DIFFERENT targetDriveFolderId!
      seedReceipt({
        cid,
        sessionNumber: 14,
        parentId: PARENT,
        studentFolderId: STU,
        targetFolderId: "DifferentFolderId12345",
        fileId: "WrongFolderZip1234567",
        fileName: "nguyen_an_SPCK_B14_1210_150000.zip",
        localFolderPath: b14.dir,
      });

      const mock = await createDriveMock({
        supportsNewFolder: false,
        titles: { [PARENT]: cid, [STU]: "Nguyen An" },
        entries,
      });

      const res = await uploadDrivePost(
        makeReq("http://127.0.0.1:3000/api/spck/upload-drive", {
          classId: cid,
          sessionNumber: 14,
          driveFolderUrl: DRIVE_URL_PREFIX + PARENT,
          studentIds: ["A"],
          syncActiveSession: true,
        })
      );
      assert.equal(res.status, 200);
      const batch = (await res.json()).driveResult;
      assert.equal(batch.successCount, 1);
      assert.equal(mock.events.filter((e) => e[0] === "trash").length, 0, "0 files trashed on cross-slot/cross-folder receipts");
      assert.ok(entries[STU].some((e) => e.id === "B12ReceiptedZip123456"));
      assert.ok(entries[STU].some((e) => e.id === "WrongFolderZip1234567"));

      await mock.ctx.close();
    }
    console.log("  -> PASS [5] cross-slot & cross-folder receipt isolation.");

    assert.equal(unhandledRejections.length, 0, `Unhandled rejections: ${JSON.stringify(unhandledRejections)}`);
    for (const [p, beforeSha] of PROTECTED_SHA_BEFORE.entries()) {
      assert.equal(sha256IfExists(p), beforeSha, `Real file mutated unexpectedly: ${p}`);
    }

    console.log("\n✅ TOÀN BỘ KIỂM THỬ AUDIT v3.9.38 DRIVE UPLOADER (K01) PASS 100%!");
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
  console.error("❌ TEST AUDIT v3.9.38 DRIVE K01 FAILED:", err);
  process.exitCode = 1;
});
