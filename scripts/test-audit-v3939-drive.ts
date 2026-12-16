/**
 * MINDX AUTOMATION BOT — ISOLATED REGRESSION SUITE FOR AUDIT v3.9.39 DRIVE UPLOADER
 * Covers Audit v3.9.39 Items 01, 02, 03:
 *  - Item 01 (drive/legacy): v2 receipt bump + strict bot-ZIP naming check for legacy v1 receipts
 *  - Item 02 (drive/collision): same-second exact-filename collision refuses adopting colliding IDs
 *    and never skips unchanged when `uploadedFileIds.length === 0`
 *  - Item 03 (tree/treereceipt/nested + media): complete disablement of `uploadMode="tree"` (HTTP 400
 *    + direct fail-closed with 0 browser/Drive/DB ops; `purgeAllItemsInsideDriveFolder` unreachable),
 *    while explicitly preserving Rule 5 same-name standalone media replacement per Owner decision.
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

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-v3939-drive-"));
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
process.env.MINDX_DB_PATH = path.join(tempRoot, "v3939_drive.db");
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
  throw new Error("Network blocked in test-audit-v3939-drive.ts");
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
  const uploadDriveRouteModule = await import("../src/app/api/spck/upload-drive/route");
  const { POST: uploadDrivePost } = uploadDriveRouteModule;
  const {
    isBotSpckBundleZipFileName,
    parseSpckSessionDriveUploadMeta,
    shouldTrashPreExistingDriveItemForSession,
    SpckDriveUploader,
  } = await import("../src/lib/playwright/spck-drive-uploader");

  const origGetPage = BrowserManager.prototype.getPage;
  let browser: Awaited<ReturnType<typeof chromium.launch>> | null = null;

  try {
    console.log("🚀 BẮT ĐẦU KIỂM THỬ CÔ LẬP AUDIT v3.9.39 DRIVE UPLOADER (ITEMS 01, 02, 03)");

    // =========================================================================
    // [0] Route export audit + pure unit tests (Item 01, Item 03)
    // =========================================================================
    console.log("\n[0] Kiểm tra 0 non-route exports, isBotSpckBundleZipFileName, v1/v2 receipt & Rule 5 media...");
    {
      const exportedKeys = Object.keys(uploadDriveRouteModule).filter((k) => k !== "default");
      assert.deepEqual(exportedKeys, ["POST"], `Unexpected route exports: ${JSON.stringify(exportedKeys)}`);

      // Bot SPCK ZIP naming pattern
      assert.equal(isBotSpckBundleZipFileName("Nguyen_An_SPCK_B14_1215_170000.zip"), true);
      assert.equal(isBotSpckBundleZipFileName("nguyen_an_SPCK_B12_0102_030405_2.zip"), true);
      assert.equal(isBotSpckBundleZipFileName("Nguyen_An_SPCK_B13_1215_170000 (1).zip"), true);
      assert.equal(isBotSpckBundleZipFileName("Nguyen_An_SPCK_SPCK_1215_170000.zip"), true);
      assert.equal(isBotSpckBundleZipFileName("Nguyen_An_SPCK_1215_170000.zip"), true);

      assert.equal(isBotSpckBundleZipFileName("ConcurrentPrivate.zip"), false);
      assert.equal(isBotSpckBundleZipFileName("Tai lieu rieng.zip"), false);
      assert.equal(isBotSpckBundleZipFileName("Old1.zip"), false);
      assert.equal(isBotSpckBundleZipFileName("my_spck_notes.zip"), false);
      assert.equal(isBotSpckBundleZipFileName("_spck_b14_1215_170000.zip"), false);
      assert.equal(isBotSpckBundleZipFileName("Nguyen An - Buoi 14.zip"), false);

      // parseSpckSessionDriveUploadMeta supports v1 & v2, preserves version, rejects invalid versions
      const baseMeta = {
        classId: "VT-C4K-JSA90",
        studentId: "A",
        sessionNumber: 14,
        parentDriveFolderId: "Parent12345678901234",
        classDriveFolderId: "Parent12345678901234",
        studentDriveFolderId: "Stu12345678901234567",
        targetDriveFolderId: "Stu12345678901234567",
        targetDriveFolderUrl: DRIVE_URL_PREFIX + "Stu12345678901234567",
        uploadedFileIds: ["ZipId123456789012345"],
        uploadedFileNames: ["Nguyen_An_SPCK_B14_1215_170000.zip"],
        uploadedFiles: [{ id: "ZipId123456789012345", name: "Nguyen_An_SPCK_B14_1215_170000.zip" }],
        localFolderPath: "/tmp/a",
        folderDigest: "abc",
        uploadMode: "zip_bundle",
        uploadedAt: "2026-12-15T00:00:00.000Z",
      };
      assert.equal(parseSpckSessionDriveUploadMeta(JSON.stringify({ ...baseMeta, version: 1 }))?.version, 1);
      assert.equal(parseSpckSessionDriveUploadMeta(JSON.stringify({ ...baseMeta, version: 2 }))?.version, 2);
      assert.equal(parseSpckSessionDriveUploadMeta(JSON.stringify(baseMeta))?.version, 1);
      assert.equal(parseSpckSessionDriveUploadMeta(JSON.stringify({ ...baseMeta, version: 3 })), null);
      assert.equal(parseSpckSessionDriveUploadMeta(JSON.stringify({ ...baseMeta, version: 0 })), null);
      assert.equal(parseSpckSessionDriveUploadMeta(JSON.stringify({ ...baseMeta, version: true })), null);
      assert.equal(parseSpckSessionDriveUploadMeta(JSON.stringify({ ...baseMeta, version: false })), null);
      assert.equal(parseSpckSessionDriveUploadMeta(JSON.stringify({ ...baseMeta, version: "1" })), null);
      assert.equal(parseSpckSessionDriveUploadMeta(JSON.stringify({ ...baseMeta, version: "2" })), null);
      assert.equal(parseSpckSessionDriveUploadMeta(JSON.stringify({ ...baseMeta, version: null })), null);
      assert.equal(parseSpckSessionDriveUploadMeta(JSON.stringify({ ...baseMeta, version: 1.5 })), null);
      assert.equal(parseSpckSessionDriveUploadMeta(JSON.stringify({ ...baseMeta, version: [1] })), null);

      // Item 01 unit test: legacy v1 receipt vs v2 receipt
      const v1Ctx = {
        currentSessionNumber: 14 as const,
        thisSessionOwnedIds: new Set(["BotZipId123", "ForeignZipId456", "RenamedBotZip789"]),
        thisSessionOwnedNamesLower: new Set([
          "nguyen_an_spck_b14_1215_170000.zip",
          "concurrentprivate.zip",
        ]),
        otherSessionOwnedIds: new Set<string>(),
        otherSessionOwnedNamesLower: new Set<string>(),
        newStandaloneMediaNamesLower: new Set(["teacher.pdf"]),
        thisSessionReceiptVersion: 1 as const,
        thisSessionOwnedRecordedNamesById: new Map([
          ["BotZipId123", "Nguyen_An_SPCK_B14_1215_170000.zip"],
          ["ForeignZipId456", "ConcurrentPrivate.zip"],
          ["RenamedBotZip789", "Nguyen_An_SPCK_B14_1215_170000.zip"],
        ]),
      };
      assert.equal(
        shouldTrashPreExistingDriveItemForSession(
          { id: "BotZipId123", name: "Nguyen_An_SPCK_B14_1215_170000.zip", isFolder: false },
          v1Ctx
        ),
        true,
        "v1 receipt: genuine bot SPCK ZIP matching BOTH recorded & live name may be trashed"
      );
      assert.equal(
        shouldTrashPreExistingDriveItemForSession(
          { id: "ForeignZipId456", name: "ConcurrentPrivate.zip", isFolder: false },
          v1Ctx
        ),
        false,
        "v1 receipt: poisoned foreign ZIP MUST NOT be trashed"
      );
      assert.equal(
        shouldTrashPreExistingDriveItemForSession(
          { id: "ForeignZipId456", name: "Nguyen_An_SPCK_B14_1215_170000.zip", isFolder: false },
          v1Ctx
        ),
        false,
        "v1 receipt: entry whose recorded name is foreign MUST NOT be trashed even if live name looks bot-like"
      );
      assert.equal(
        shouldTrashPreExistingDriveItemForSession(
          { id: "RenamedBotZip789", name: "PrivateBackup.zip", isFolder: false },
          v1Ctx
        ),
        false,
        "v1 receipt: entry whose live name is non-bot MUST NOT be trashed"
      );
      // Rule 5 media kept as-is per Owner decision v3.9.39
      assert.equal(
        shouldTrashPreExistingDriveItemForSession(
          { id: "UnrelatedMedia1234567", name: "teacher.pdf", isFolder: false },
          v1Ctx
        ),
        true,
        "Rule 5 (Owner decision v3.9.39): same-name standalone media remains replaceable"
      );

      // v2 receipt trusts thisSessionOwnedIds directly
      const v2Ctx = {
        ...v1Ctx,
        thisSessionReceiptVersion: 2 as const,
      };
      assert.equal(
        shouldTrashPreExistingDriveItemForSession(
          { id: "ForeignZipId456", name: "CustomName.zip", isFolder: false },
          v2Ctx
        ),
        true,
        "v2 receipt: trusts thisSessionOwnedIds directly"
      );
    }
    console.log("  -> PASS [0].");

    const seedStudent = (cid: string) => {
      studentRepo.upsert({ classId: cid, studentId: "A", fullName: "Nguyen An", isActive: 1 });
      const dir = path.join(tempRoot, cid, "A-B14");
      fs.mkdirSync(dir, { recursive: true });
      const fp = path.join(dir, "A-B14.py");
      fs.writeFileSync(fp, 'print("A-B14-v1")\n', "utf8");
      const draft = {
        classId: cid,
        studentId: "A",
        localFolderPath: dir,
        isConfirmedByTeacher: 1,
        projectTitle: "Demo A B14",
        thumbnailPath: path.join(tempConfigDir, "default-spck-thumbnail.png"),
        screenshotsJson: "[]",
        attachmentsJson: JSON.stringify([fp]),
        youtubeUrlsJson: "[]",
        relatedLinksJson: "[]",
        teacherComment: "Test",
      };
      spckUploadRepo.upsert({
        ...draft,
        matchScore: 1,
        baseProjectTitle: draft.projectTitle,
        status: "WAITING_APPROVAL",
        contentHash: "",
      });
      spckSessionRepo.saveSessionDraft({ ...draft, sessionNumber: 14, updateSharedPool: false });
      return { dir, fp };
    };

    // =========================================================================
    // [1] Item 03: Strict `uploadMode="tree"` & invalid uploadMode rejection
    // =========================================================================
    console.log("\n[1] Kiểm tra Item 03 chặn tuyệt đối uploadMode='tree' và mọi giá trị sai (HTTP 400 + gọi trực tiếp, 0 trình duyệt/Drive/DB)...");
    {
      const cid = "VT-C4K-JSA91";
      seedStudent(cid);
      const PARENT = "ParentTreeBlock123456";
      let browserTouches = 0;
      BrowserManager.prototype.getPage = async () => {
        browserTouches += 1;
        throw new Error("Browser must NOT be opened for rejected uploadMode");
      };

      const invalidModes: unknown[] = ["tree", "TREE", "zip_bundle ", null, 123, true, ["zip_bundle"], {}];
      for (const badMode of invalidModes) {
        const res = await uploadDrivePost(
          makeReq("http://127.0.0.1:3000/api/spck/upload-drive", {
            classId: cid,
            sessionNumber: 14,
            driveFolderUrl: DRIVE_URL_PREFIX + PARENT,
            studentIds: ["A"],
            syncActiveSession: true,
            uploadMode: badMode,
          })
        );
        assert.equal(res.status, 400, `Expected HTTP 400 for uploadMode=${JSON.stringify(badMode)}`);
        const json = await res.json();
        assert.equal(json.success, false);
        assert.equal(
          json.error,
          "Chế độ tải thư mục rời (uploadMode='tree') đã bị vô hiệu hóa để bảo vệ dữ liệu học viên và tách đúng từng buổi trên Google Drive. Vui lòng sử dụng chế độ gói ZIP chuẩn (zip_bundle)."
        );
      }

      // Direct uploader rejection for `"tree"` and invalid string
      await assert.rejects(
        () =>
          SpckDriveUploader.uploadClassSpckToGoogleDrive({
            classId: cid,
            sessionNumber: 14,
            driveFolderUrl: DRIVE_URL_PREFIX + PARENT,
            studentIds: ["A"],
            uploadMode: "tree",
          }),
        /vô hiệu hóa/
      );
      await assert.rejects(
        () =>
          SpckDriveUploader.uploadClassSpckToGoogleDrive({
            classId: cid,
            sessionNumber: 14,
            driveFolderUrl: DRIVE_URL_PREFIX + PARENT,
            studentIds: ["A"],
            uploadMode: "" as any,
          }),
        /vô hiệu hóa/
      );

      assert.equal(browserTouches, 0, "0 browser opens across all rejected uploadMode attempts");
      assert.equal(spckSessionRepo.findOne(cid, "A", 14)?.relatedLinksJson, "[]");
      assert.equal(
        parseSpckSessionDriveUploadMeta(spckSessionRepo.findOne(cid, "A", 14)?.driveUploadMetaJson),
        null
      );
    }
    console.log("  -> PASS [1] Item 03 strict tree-mode rejection.");

    browser = await chromium.launch({ headless: true });

    const createDriveMock = async (opts: {
      titles: Record<string, string>;
      entries: Record<string, MockDriveEntry[]>;
      concurrentUploadFactory?: (filename: string, uploadCount: number) => MockDriveEntry | null;
    }) => {
      const events: any[] = [];
      const ctx = await browser!.newContext({ serviceWorkers: "block" });
      const page = await ctx.newPage();
      page.setDefaultTimeout(2500);
      const rawWait = page.waitForTimeout.bind(page);
      page.waitForTimeout = (ms: number) => rawWait(Math.min(ms, 30));
      BrowserManager.prototype.getPage = async () => page;

      let idSeq = 100;
      let uploadCount = 0;
      await page.exposeFunction("mockOnUpload", async (dest: string, b64: string, filename: string) => {
        uploadCount += 1;
        let zipEntries: string[] = [];
        if (filename.toLowerCase().endsWith(".zip")) {
          const zip = new AdmZip(Buffer.from(b64, "base64"));
          zipEntries = zip
            .getEntries()
            .filter((e) => !e.isDirectory)
            .map((e) => e.entryName)
            .sort();
        }
        const newId = `NewFileId1234567890_${++idSeq}`;
        opts.entries[dest] = opts.entries[dest] || [];
        opts.entries[dest].unshift({ id: newId, name: filename, kind: "file" });
        events.push(["upload", dest, filename, zipEntries, newId]);

        const extraRow = opts.concurrentUploadFactory
          ? opts.concurrentUploadFactory(filename, uploadCount)
          : null;
        if (extraRow) {
          opts.entries[dest].push(extraRow);
          events.push(["concurrentForeignDrop", dest, extraRow.id, extraRow.name]);
        }
        return { newId, extraRow };
      });
      await page.exposeFunction("mockOnTrash", async (dest: string, itemId: string, itemName: string) => {
        opts.entries[dest] = (opts.entries[dest] || []).filter((x) => x.id !== itemId);
        events.push(["trash", dest, itemName, itemId]);
      });

      await ctx.route("**/*", async (route) => {
        const u = route.request().url();
        const id = u.split("/").pop() || "";
        if (!u.startsWith(DRIVE_URL_PREFIX) || !(id in opts.entries)) {
          return route.abort();
        }
        const title = opts.titles[id] || "Drive Folder";
        await route.fulfill({
          contentType: "text/html; charset=utf-8",
          body: `<!doctype html><html><head><title>${title} - Google Drive</title></head><body>
            <button aria-label="New" id="btn-new">New</button>
            <button id="mi-upload" role="menuitem">File upload</button>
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
              let current = null;
              function addRow(x) {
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
                };
                return row;
              }
              ${JSON.stringify(opts.entries[id] || [])}.forEach(addRow);
              $('mi-upload').onclick = () => { $('file').click(); };
              $('file').onchange = async () => {
                for (const f of $('file').files) {
                  const b = await f.arrayBuffer();
                  const res = await window.mockOnUpload(dest, btoa(String.fromCharCode(...new Uint8Array(b))), f.name);
                  addRow({ id: res.newId, name: f.name, kind: 'file' });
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
    // [2] Item 01 (`drive/legacy`): Poisoned v1 receipt refuses trashing foreign ZIP,
    //     replaces ONLY genuine bot SPCK ZIP, refuses trashing live-renamed bot ZIP,
    //     and upgrades persisted receipt to version 2!
    // =========================================================================
    console.log("\n[2] Kiểm tra Item 01 (drive/legacy): biên nhận v1 nhiễm ConcurrentPrivate.zip chỉ xóa ZIP bot, giữ nguyên ZIP ngoại lai / ZIP bị đổi tên và nâng lên v2...");
    {
      // [2a] Poisoned v1 receipt: 1 genuine bot ZIP + 1 foreign `ConcurrentPrivate.zip`
      const cid = "VT-C4K-JSA92";
      const { dir } = seedStudent(cid);
      const PARENT = "ParentLegacy123456789";
      const STU = "StuLegacy123456789012";
      const SLOT = "SubLegacy14_123456789";
      const entries: Record<string, MockDriveEntry[]> = {
        [PARENT]: [{ id: STU, name: "Nguyen An", kind: "folder" }],
        [STU]: [{ id: SLOT, name: "Buổi 14", kind: "folder" }],
        [SLOT]: [
          { id: "BotZipV1_123456789012", name: "Nguyen_An_SPCK_B14_1210_150000.zip", kind: "file" },
          { id: "ConcurrentForeignZip123", name: "ConcurrentPrivate.zip", kind: "file" },
        ],
      };

      // Simulate poisoned v3.9.37 v1 receipt containing BOTH bot ZIP and ConcurrentPrivate.zip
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
          targetDriveFolderId: SLOT,
          targetDriveFolderUrl: DRIVE_URL_PREFIX + SLOT,
          uploadedFileIds: ["BotZipV1_123456789012", "ConcurrentForeignZip123"],
          uploadedFileNames: [
            "Nguyen_An_SPCK_B14_1210_150000.zip",
            "ConcurrentPrivate.zip",
          ],
          uploadedFiles: [
            { id: "BotZipV1_123456789012", name: "Nguyen_An_SPCK_B14_1210_150000.zip" },
            { id: "ConcurrentForeignZip123", name: "ConcurrentPrivate.zip" },
          ],
          localFolderPath: dir,
          folderDigest: "old-v37-digest",
          uploadMode: "zip_bundle",
          uploadedAt: "2026-12-10T00:00:00.000Z",
        })
      );

      const mock = await createDriveMock({
        titles: { [PARENT]: cid, [STU]: "Nguyen An", [SLOT]: "Buổi 14" },
        entries,
      });

      // Also verify empty string uploadMode="" is accepted by route and normalized to zip_bundle
      const res = await uploadDrivePost(
        makeReq("http://127.0.0.1:3000/api/spck/upload-drive", {
          classId: cid,
          sessionNumber: 14,
          driveFolderUrl: DRIVE_URL_PREFIX + PARENT,
          studentIds: ["A"],
          syncActiveSession: true,
          uploadMode: "",
        })
      );
      assert.equal(res.status, 200);
      const batch = (await res.json()).driveResult;
      assert.equal(batch.successCount, 1);

      const trashes = mock.events.filter((e) => e[0] === "trash");
      assert.deepEqual(
        trashes.map((e) => e[3]),
        ["BotZipV1_123456789012"],
        "Legacy v1 receipt must ONLY trash genuine bot SPCK ZIP"
      );
      assert.ok(
        entries[SLOT].some((e) => e.id === "ConcurrentForeignZip123" && e.name === "ConcurrentPrivate.zip"),
        "ConcurrentPrivate.zip MUST survive untouched"
      );

      const upgradedMeta = parseSpckSessionDriveUploadMeta(
        spckSessionRepo.findOne(cid, "A", 14)?.driveUploadMetaJson
      );
      assert.ok(upgradedMeta, "Upgraded v2 receipt must be saved");
      assert.equal(upgradedMeta.version, 2, "Newly written receipt MUST have version === 2");
      assert.equal(upgradedMeta.uploadedFileIds.length, 1);
      assert.ok(!upgradedMeta.uploadedFileIds.includes("ConcurrentForeignZip123"));

      await mock.ctx.close();

      // [2b] Single-ZIP legacy v1 receipt whose live file was renamed to `StudentBackup.zip`:
      // MUST NOT be trashed and upgrades cleanly to version 2!
      const cidRenamed = "VT-C4K-JSA92B";
      const { dir: dirRenamed } = seedStudent(cidRenamed);
      const PARENT_R = "ParentLegacyRen123456";
      const STU_R = "StuLegacyRen123456789";
      const SLOT_R = "SubLegacyRen14_123456";
      const entriesRenamed: Record<string, MockDriveEntry[]> = {
        [PARENT_R]: [{ id: STU_R, name: "Nguyen An", kind: "folder" }],
        [STU_R]: [{ id: SLOT_R, name: "Buổi 14", kind: "folder" }],
        [SLOT_R]: [
          { id: "RenamedBotV1_12345678", name: "StudentBackup.zip", kind: "file" },
        ],
      };

      spckSessionRepo.updateDriveUploadMeta(
        cidRenamed,
        "A",
        14,
        JSON.stringify({
          version: 1,
          classId: cidRenamed,
          studentId: "A",
          sessionNumber: 14,
          parentDriveFolderId: PARENT_R,
          classDriveFolderId: PARENT_R,
          studentDriveFolderId: STU_R,
          targetDriveFolderId: SLOT_R,
          targetDriveFolderUrl: DRIVE_URL_PREFIX + SLOT_R,
          uploadedFileIds: ["RenamedBotV1_12345678"],
          uploadedFileNames: ["Nguyen_An_SPCK_B14_1209_140000.zip"],
          uploadedFiles: [
            { id: "RenamedBotV1_12345678", name: "Nguyen_An_SPCK_B14_1209_140000.zip" },
          ],
          localFolderPath: dirRenamed,
          folderDigest: "old-v37-renamed-digest",
          uploadMode: "zip_bundle",
          uploadedAt: "2026-12-09T00:00:00.000Z",
        })
      );

      const mockRenamed = await createDriveMock({
        titles: { [PARENT_R]: cidRenamed, [STU_R]: "Nguyen An", [SLOT_R]: "Buổi 14" },
        entries: entriesRenamed,
      });

      const resRenamed = await uploadDrivePost(
        makeReq("http://127.0.0.1:3000/api/spck/upload-drive", {
          classId: cidRenamed,
          sessionNumber: 14,
          driveFolderUrl: DRIVE_URL_PREFIX + PARENT_R,
          studentIds: ["A"],
          syncActiveSession: true,
        })
      );
      assert.equal(resRenamed.status, 200);
      assert.equal((await resRenamed.json()).driveResult.successCount, 1);
      assert.equal(
        mockRenamed.events.filter((e) => e[0] === "trash").length,
        0,
        "Renamed non-bot ZIP from v1 receipt MUST trigger 0 trashes"
      );
      assert.ok(
        entriesRenamed[SLOT_R].some(
          (e) => e.id === "RenamedBotV1_12345678" && e.name === "StudentBackup.zip"
        ),
        "Renamed non-bot ZIP from v1 receipt MUST survive untouched"
      );
      const upgradedRenamed = parseSpckSessionDriveUploadMeta(
        spckSessionRepo.findOne(cidRenamed, "A", 14)?.driveUploadMetaJson
      );
      assert.ok(upgradedRenamed && upgradedRenamed.version === 2);
      assert.equal(upgradedRenamed.uploadedFileIds.length, 1);
      assert.ok(!upgradedRenamed.uploadedFileIds.includes("RenamedBotV1_12345678"));

      await mockRenamed.ctx.close();
    }
    console.log("  -> PASS [2] Item 01 (drive/legacy [2a] & [2b]).");

    // =========================================================================
    // [3] Item 02 (`drive/collision`): Same-second exact-filename ZIP collision
    //     omits colliding IDs from receipt, logs WARN, NEVER skips when empty,
    //     and NEVER trashes the colliding foreign file on subsequent re-uploads!
    // =========================================================================
    console.log("\n[3] Kiểm tra Item 02 (drive/collision): va chạm trùng tên cùng giây không nhận ID vào biên nhận, không skip khi rỗng, không xóa tệp ngoại lai...");
    {
      const cid = "VT-C4K-JSA93";
      const { fp } = seedStudent(cid);
      const PARENT = "ParentCollision123456";
      const STU = "StuCollision123456789";
      const SLOT = "SubCollision14_123456";
      const entries: Record<string, MockDriveEntry[]> = {
        [PARENT]: [{ id: STU, name: "Nguyen An", kind: "folder" }],
        [STU]: [{ id: SLOT, name: "Buổi 14", kind: "folder" }],
        [SLOT]: [],
      };

      const mock = await createDriveMock({
        titles: { [PARENT]: cid, [STU]: "Nguyen An", [SLOT]: "Buổi 14" },
        entries,
        concurrentUploadFactory: (filename, uploadCount) =>
          uploadCount === 1
            ? { id: "ConcurrentForeignZip123", name: filename, kind: "file" }
            : uploadCount === 4
            ? { id: "ConcurrentForeignZipTurn5", name: filename, kind: "file" }
            : null,
      });

      const callUpload = async () => {
        const res = await uploadDrivePost(
          makeReq("http://127.0.0.1:3000/api/spck/upload-drive", {
            classId: cid,
            sessionNumber: 14,
            driveFolderUrl: DRIVE_URL_PREFIX + PARENT,
            studentIds: ["A"],
            syncActiveSession: true,
            uploadMode: "zip_bundle",
          })
        );
        assert.equal(res.status, 200);
        return (await res.json()).driveResult;
      };

      // Turn 1: Same-second exact-filename collision on empty folder (no prior receipt, no cleanup)
      const r1 = await callUpload();
      assert.equal(r1.successCount, 1);
      const meta1 = parseSpckSessionDriveUploadMeta(
        spckSessionRepo.findOne(cid, "A", 14)?.driveUploadMetaJson
      );
      assert.ok(meta1, "Receipt must exist after Turn 1");
      assert.equal(meta1.version, 2);
      assert.equal(meta1.hadAmbiguousCollision, true, "L01/L03: Turn 1 collision must flag hadAmbiguousCollision");
      assert.equal(meta1.expectedUploadCount, 1, "L03: Turn 1 must persist expectedUploadCount === 1");
      assert.deepEqual(
        meta1.uploadedFileIds,
        [],
        "Item 02: Colliding IDs MUST NOT be recorded in uploadedFileIds"
      );
      assert.deepEqual(
        meta1.uploadedFiles,
        [],
        "Item 02: Colliding IDs MUST NOT be recorded in uploadedFiles"
      );

      const warns = getDb()
        .prepare(`SELECT message FROM job_logs WHERE classId = ? AND level = 'WARN'`)
        .all(cid) as Array<{ message: string }>;
      assert.ok(
        warns.some((w) => w.message.includes("trùng tên") && w.message.includes("ConcurrentForeignZip123")),
        "Item 02: Expected clear WARN log mentioning the colliding Drive IDs"
      );

      // Turn 2 (unchanged local folder): MUST NOT skip because uploadedFileIds.length === 0!
      const r2 = await callUpload();
      assert.equal(r2.skippedUnchangedCount, 0, "Item 02: Must NEVER skip unchanged when uploadedFileIds is empty");
      assert.equal(r2.uploadedStudentsCount, 1, "Item 02: Must perform clean re-upload when prior receipt had 0 IDs");
      assert.equal(mock.events.filter((e) => e[0] === "trash").length, 0, "Item 02: Must trash 0 colliding files on Turn 2");
      assert.ok(
        entries[SLOT].some((e) => e.id === "ConcurrentForeignZip123"),
        "Item 02: ConcurrentForeignZip123 MUST survive Turn 2"
      );

      const meta2 = parseSpckSessionDriveUploadMeta(
        spckSessionRepo.findOne(cid, "A", 14)?.driveUploadMetaJson
      );
      assert.ok(meta2 && meta2.version === 2 && meta2.uploadedFileIds.length === 1);
      const turn2ZipId = meta2.uploadedFileIds[0];
      assert.notEqual(turn2ZipId, "ConcurrentForeignZip123");

      // Turn 3 (still unchanged): NOW has unambiguous v2 receipt -> skips cleanly!
      const r3 = await callUpload();
      assert.equal(r3.skippedUnchangedCount, 1, "Turn 3 with unambiguous v2 receipt should skip cleanly");

      // Turn 4 (local folder edited): replaces ONLY turn2ZipId, STILL preserves ConcurrentForeignZip123!
      fs.appendFileSync(fp, 'print("edited-turn4")\n', "utf8");
      const r4 = await callUpload();
      assert.equal(r4.uploadedStudentsCount, 1);
      const trashesAfterTurn4 = mock.events.filter((e) => e[0] === "trash");
      assert.deepEqual(
        trashesAfterTurn4.map((e) => e[3]),
        [turn2ZipId],
        "Turn 4 must ONLY trash Turn 2's unambiguous ZIP ID"
      );
      assert.ok(
        entries[SLOT].some((e) => e.id === "ConcurrentForeignZip123"),
        "Item 02: ConcurrentForeignZip123 MUST survive Turn 4"
      );

      const meta4BeforeTurn5 = parseSpckSessionDriveUploadMeta(
        spckSessionRepo.findOne(cid, "A", 14)?.driveUploadMetaJson
      );
      assert.ok(meta4BeforeTurn5 && meta4BeforeTurn5.uploadedFileIds.length === 1);
      const turn4ZipId = meta4BeforeTurn5.uploadedFileIds[0];

      // Turn 5 (v3.9.40 L01 — existing receipted ZIP + same-second collision / ambiguous-vanish guard):
      // MUST fail closed BEFORE trashing turn4ZipId: 0 trashes, old ZIP & old receipt preserved, FAILED!
      fs.appendFileSync(fp, 'print("edited-turn5-collision")\n', "utf8");
      const r5 = await callUpload();
      assert.equal(r5.successCount, 0, "L01: Ambiguous collision over existing receipted ZIP MUST fail closed");
      assert.equal(r5.failedCount, 1, "L01: Expected failedCount === 1 on ambiguous re-upload collision");
      assert.equal(r5.results[0]?.status, "FAILED");
      assert.match(
        String(r5.results[0]?.errorMessage || ""),
        /\[Ambiguous Drive Upload\]/,
        "L01: Error message must clearly flag [Ambiguous Drive Upload]"
      );
      assert.equal(
        mock.events.filter((e) => e[0] === "trash").length,
        trashesAfterTurn4.length,
        "L01: Must execute 0 additional trashes when replacement ZIP ID is ambiguous"
      );
      assert.ok(
        entries[SLOT].some((e) => e.id === turn4ZipId),
        "L01: Existing receipted ZIP (turn4ZipId) MUST survive untouched on ambiguous collision"
      );
      const metaAfterTurn5 = parseSpckSessionDriveUploadMeta(
        spckSessionRepo.findOne(cid, "A", 14)?.driveUploadMetaJson
      );
      assert.deepEqual(
        metaAfterTurn5?.uploadedFileIds,
        [turn4ZipId],
        "L01: Prior SQLite receipt MUST be preserved intact (never overwritten with [] or foreign ID)"
      );

      await mock.ctx.close();
    }
    console.log("  -> PASS [3] Item 02 + L01 (drive/collision & ambiguous re-upload guard).");

    // =========================================================================
    // [4] Item 03 (`media` — Owner decision: keep Rule 5 same-name standalone PDF replacement)
    // =========================================================================
    console.log("\n[4] Kiểm tra Item 03 (media — Owner decision): giữ nguyên thay thế tệp PDF/Slide lẻ trùng tên...");
    {
      const cid = "VT-C4K-JSA94";
      const { dir } = seedStudent(cid);
      fs.writeFileSync(path.join(dir, "teacher.pdf"), "%PDF-1.4 student updated\n", "utf8");

      const PARENT = "ParentMedia1234567890";
      const STU = "StuMedia1234567890123";
      const SLOT = "SubMedia14_1234567890";
      const entries: Record<string, MockDriveEntry[]> = {
        [PARENT]: [{ id: STU, name: "Nguyen An", kind: "folder" }],
        [STU]: [{ id: SLOT, name: "Buổi 14", kind: "folder" }],
        [SLOT]: [
          { id: "OldTeacherPdf12345678", name: "teacher.pdf", kind: "file" },
          { id: "PrivateNotes123456789", name: "Teacher notes.xlsx", kind: "file" },
          { id: "PrivateZip12345678901", name: "Tai lieu rieng.zip", kind: "file" },
        ],
      };

      const mock = await createDriveMock({
        titles: { [PARENT]: cid, [STU]: "Nguyen An", [SLOT]: "Buổi 14" },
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

      const trashes = mock.events.filter((e) => e[0] === "trash");
      assert.deepEqual(
        trashes.map((e) => e[3]),
        ["OldTeacherPdf12345678"],
        "Owner decision (Rule 5): same-name standalone media is replaced while private files stay intact"
      );
      assert.ok(entries[SLOT].some((e) => e.id === "PrivateNotes123456789"));
      assert.ok(entries[SLOT].some((e) => e.id === "PrivateZip12345678901"));

      await mock.ctx.close();
    }
    console.log("  -> PASS [4] Item 03 (media kept per Owner decision).");

    assert.equal(unhandledRejections.length, 0, `Unhandled rejections: ${JSON.stringify(unhandledRejections)}`);
    for (const [p, beforeSha] of PROTECTED_SHA_BEFORE.entries()) {
      assert.equal(sha256IfExists(p), beforeSha, `Real file mutated unexpectedly: ${p}`);
    }

    console.log("\n✅ TOÀN BỘ KIỂM THỬ AUDIT v3.9.39 DRIVE UPLOADER (ITEMS 01, 02, 03) PASS 100%!");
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
  console.error("❌ TEST AUDIT v3.9.39 DRIVE FAILED:", err);
  process.exitCode = 1;
});
