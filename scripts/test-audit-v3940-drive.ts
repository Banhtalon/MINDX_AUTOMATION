/**
 * MINDX AUTOMATION BOT — ISOLATED REGRESSION SUITE FOR AUDIT v3.9.40 DRIVE UPLOADER (L01, L02, L03)
 * Covers ALL Audit v3.9.40 Google Drive fixes & adversarial cases:
 *  - L01 (`drive/control`, `drive/single-vanish`, `drive/ambiguous`, `drive/ambiguous-vanish`,
 *         `drive/v1-source`, repeat-collision fail-closed)
 *  - L02 (`drive/legacy-pair`, `drive/legacy-same`, `drive/legacy-doc`, `drive/legacy-good`,
 *         multi-live-same-student-ZIP v1 protection)
 *  - L03 (`drive/media-collision`, pre-v3.9.40 incomplete v2 media receipt, `drive/legacy-private`,
 *         `drive/legacy-unnamed`, legacy other-student skip guard, `drive/legacy-good` skip)
 *  - Owner decisions preserved: `uploadMode="tree"` strictly disabled, Rule 5 standalone media kept,
 *    K01 receipt-only ZIP cleanup enforced.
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
  path.join(ROOT, "tsconfig.tsbuildinfo"),
];
const PROTECTED_SHA_BEFORE = new Map<string, string | null>(
  PROTECTED_REAL_FILES.map((p) => [p, sha256IfExists(p)])
);

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-v3940-drive-"));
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
process.env.MINDX_DB_PATH = path.join(tempRoot, "v3940_drive.db");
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
  throw new Error("Network blocked in test-audit-v3940-drive.ts");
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
    buildStudentDriveZipSlug,
    collectSessionDriveCleanupContext,
    listLocalStandaloneDriveMediaNames,
    matchesBotSpckBundleZipForStudentAndSession,
    parseBotSpckBundleZipFileName,
    parseSpckSessionDriveUploadMeta,
    shouldTrashPreExistingDriveItemForSession,
  } = await import("../src/lib/playwright/spck-drive-uploader");

  const origGetPage = BrowserManager.prototype.getPage;
  let browser: Awaited<ReturnType<typeof chromium.launch>> | null = null;

  try {
    console.log("🚀 BẮT ĐẦU KIỂM THỬ CÔ LẬP AUDIT v3.9.40 DRIVE UPLOADER (L01, L02, L03)");

    // =========================================================================
    // [0] Pure unit tests for L02 & L03 helpers, parser backward-compat & cleanup context
    // =========================================================================
    console.log("\n[0] Kiểm tra unit helpers L02/L03 (slug/session match, v1/v2 parser, cleanup context, standalone media)...");
    {
      assert.equal(buildStudentDriveZipSlug("Nguyễn An", "A"), "nguyen_an");
      assert.equal(buildStudentDriveZipSlug("  ", "STU_01"), "STU_01");

      assert.deepEqual(parseBotSpckBundleZipFileName("Nguyen_An_SPCK_B14_1216_083000.zip"), {
        slugLower: "nguyen_an",
        sessionTagLower: "b14",
        sessionNumber: 14,
      });
      assert.deepEqual(parseBotSpckBundleZipFileName("Nguyen_An_SPCK_B12_1216_083000_2 (1).zip"), {
        slugLower: "nguyen_an",
        sessionTagLower: "b12",
        sessionNumber: 12,
      });
      assert.equal(parseBotSpckBundleZipFileName("ConcurrentPrivate.zip"), null);

      assert.equal(
        matchesBotSpckBundleZipForStudentAndSession("nguyen_an_SPCK_B14_1216_083000.zip", "nguyen_an", 14),
        true
      );
      assert.equal(
        matchesBotSpckBundleZipForStudentAndSession("Other_Student_SPCK_B14_1215_150000.zip", "nguyen_an", 14),
        false,
        "L02: Must reject bot ZIP belonging to another student"
      );
      assert.equal(
        matchesBotSpckBundleZipForStudentAndSession("nguyen_an_SPCK_B12_1216_083000.zip", "nguyen_an", 14),
        false,
        "L02: Must reject bot ZIP tagged with another session"
      );
      assert.equal(
        matchesBotSpckBundleZipForStudentAndSession("nguyen_an_SPCK_SPCK_1216_083000.zip", "nguyen_an", 14),
        true,
        "L02: Unscoped SPCK tag matching student slug remains valid"
      );

      // parseSpckSessionDriveUploadMeta backward compat + new optional fields
      const baseMeta = {
        version: 2,
        classId: "VT-C4K-JSA100",
        studentId: "A",
        sessionNumber: 14,
        parentDriveFolderId: "ParentUnit1234567890",
        classDriveFolderId: "ParentUnit1234567890",
        studentDriveFolderId: "StuUnit1234567890123",
        targetDriveFolderId: "SlotUnit123456789012",
        targetDriveFolderUrl: DRIVE_URL_PREFIX + "SlotUnit123456789012",
        uploadedFileIds: ["ZipUnit1234567890123"],
        uploadedFileNames: ["Nguyen_An_SPCK_B14_1216_083000.zip"],
        uploadedFiles: [{ id: "ZipUnit1234567890123", name: "Nguyen_An_SPCK_B14_1216_083000.zip" }],
        localFolderPath: "/tmp/unit",
        folderDigest: "digest-unit",
        uploadMode: "zip_bundle",
        uploadedAt: "2026-12-16T00:00:00.000Z",
      };
      const parsedOldShape = parseSpckSessionDriveUploadMeta(JSON.stringify(baseMeta));
      assert.ok(parsedOldShape);
      assert.equal(parsedOldShape.expectedUploadCount, undefined);
      assert.equal(parsedOldShape.hadAmbiguousCollision, undefined);
      assert.equal(parsedOldShape.expectedStandaloneMediaNames, undefined);

      const parsedNewShape = parseSpckSessionDriveUploadMeta(
        JSON.stringify({
          ...baseMeta,
          expectedUploadCount: 2,
          hadAmbiguousCollision: true,
          expectedStandaloneMediaNames: ["slide.pdf", "  "],
        })
      );
      assert.ok(parsedNewShape);
      assert.equal(parsedNewShape.expectedUploadCount, 2);
      assert.equal(parsedNewShape.hadAmbiguousCollision, true);
      assert.deepEqual(parsedNewShape.expectedStandaloneMediaNames, ["slide.pdf"]);

      // Unit test `collectSessionDriveCleanupContext` for v1 legacy-pair, legacy-same, legacy-doc, legacy-unnamed
      const unitCid = "VT-C4K-JSA100";
      const unitSlot = "SlotUnit123456789012";
      studentRepo.upsert({ classId: unitCid, studentId: "A", fullName: "Nguyen An", isActive: 1 });
      spckSessionRepo.saveSessionDraft({
        classId: unitCid,
        studentId: "A",
        sessionNumber: 14,
        localFolderPath: path.join(tempRoot, "unit-a"),
        isConfirmedByTeacher: 1,
        projectTitle: "Unit",
        thumbnailPath: path.join(tempConfigDir, "default-spck-thumbnail.png"),
        screenshotsJson: "[]",
        attachmentsJson: "[]",
        youtubeUrlsJson: "[]",
        relatedLinksJson: "[]",
        teacherComment: "Unit",
        updateSharedPool: false,
      });

      // (a) legacy-pair (duplicate filename, including ` (1)` Drive duplicate suffix)
      spckSessionRepo.updateDriveUploadMeta(
        unitCid,
        "A",
        14,
        JSON.stringify({
          ...baseMeta,
          version: 1,
          uploadedFileIds: ["BotPair1234567890123", "ForeignPair123456789"],
          uploadedFileNames: [
            "nguyen_an_SPCK_B14_1216_083000.zip",
            "nguyen_an_SPCK_B14_1216_083000 (1).zip",
          ],
          uploadedFiles: [
            { id: "BotPair1234567890123", name: "nguyen_an_SPCK_B14_1216_083000.zip" },
            { id: "ForeignPair123456789", name: "nguyen_an_SPCK_B14_1216_083000 (1).zip" },
          ],
        })
      );
      const pairCtx = collectSessionDriveCleanupContext(unitCid, "A", 14, unitSlot, "Nguyen An");
      assert.equal(pairCtx.thisSessionAmbiguousV1Ids?.has("BotPair1234567890123"), true);
      assert.equal(pairCtx.thisSessionAmbiguousV1Ids?.has("ForeignPair123456789"), true);
      assert.equal(
        shouldTrashPreExistingDriveItemForSession(
          { id: "BotPair1234567890123", name: "nguyen_an_SPCK_B14_1216_083000.zip", isFolder: false },
          pairCtx
        ),
        false,
        "L02: duplicate-filename v1 pair must protect bot copy"
      );
      assert.equal(
        shouldTrashPreExistingDriveItemForSession(
          { id: "ForeignPair123456789", name: "nguyen_an_SPCK_B14_1216_083000 (1).zip", isFolder: false },
          pairCtx
        ),
        false,
        "L02: duplicate-filename v1 pair must protect foreign copy"
      );

      // (b) legacy-same + legacy-doc + legacy-unnamed combined
      spckSessionRepo.updateDriveUploadMeta(
        unitCid,
        "A",
        14,
        JSON.stringify({
          ...baseMeta,
          version: 1,
          uploadedFileIds: [
            "GoodZip1234567890123",
            "OtherStuZip123456789",
            "TeacherXlsx123456789",
            "UnnamedPdf1234567890",
          ],
          uploadedFileNames: [
            "nguyen_an_SPCK_B14_1216_083000.zip",
            "Other_Student_SPCK_B14_1215_150000.zip",
            "Teacher Notes.xlsx",
            "",
          ],
          uploadedFiles: [
            { id: "GoodZip1234567890123", name: "nguyen_an_SPCK_B14_1216_083000.zip" },
            { id: "OtherStuZip123456789", name: "Other_Student_SPCK_B14_1215_150000.zip" },
            { id: "TeacherXlsx123456789", name: "Teacher Notes.xlsx" },
            { id: "UnnamedPdf1234567890", name: "" },
          ],
        })
      );
      const mixedV1Ctx = collectSessionDriveCleanupContext(unitCid, "A", 14, unitSlot, "Nguyen An");
      assert.equal(
        shouldTrashPreExistingDriveItemForSession(
          { id: "GoodZip1234567890123", name: "nguyen_an_SPCK_B14_1216_083000.zip", isFolder: false },
          mixedV1Ctx
        ),
        true,
        "L02: single genuine Nguyen An B14 bot ZIP remains cleanable"
      );
      assert.equal(
        shouldTrashPreExistingDriveItemForSession(
          { id: "OtherStuZip123456789", name: "Other_Student_SPCK_B14_1215_150000.zip", isFolder: false },
          mixedV1Ctx
        ),
        false,
        "L02: Other_Student bot ZIP in v1 receipt MUST be protected"
      );
      assert.equal(
        shouldTrashPreExistingDriveItemForSession(
          { id: "TeacherXlsx123456789", name: "Teacher Notes.xlsx", isFolder: false },
          mixedV1Ctx
        ),
        false,
        "L02: Teacher Notes.xlsx in v1 receipt MUST be protected"
      );
      assert.equal(
        shouldTrashPreExistingDriveItemForSession(
          { id: "UnnamedPdf1234567890", name: "teacher.pdf", isFolder: false },
          mixedV1Ctx
        ),
        false,
        "L02/L03: Unnamed entry in v1 receipt MUST NOT trash teacher.pdf"
      );

      // (c) #84 Finding #4: Legacy v1 receipt with >1 distinct matching student+session bot ZIP IDs
      //     of DIFFERENT timestamps MUST mark ALL matching bot ZIP IDs ambiguous even when one was
      //     already deleted on Drive (while non-matching `ConcurrentPrivate.zip` is NOT counted).
      spckSessionRepo.updateDriveUploadMeta(
        unitCid,
        "A",
        14,
        JSON.stringify({
          ...baseMeta,
          version: 1,
          uploadedFileIds: ["ZipA_111111111111111", "ZipB_222222222222222"],
          uploadedFileNames: [
            "Nguyen_An_SPCK_B14_1215_170000.zip",
            "Nguyen_An_SPCK_B14_1215_170001.zip",
          ],
          uploadedFiles: [
            { id: "ZipA_111111111111111", name: "Nguyen_An_SPCK_B14_1215_170000.zip" },
            { id: "ZipB_222222222222222", name: "Nguyen_An_SPCK_B14_1215_170001.zip" },
          ],
        })
      );
      const multiDiffTsCtx = collectSessionDriveCleanupContext(unitCid, "A", 14, unitSlot, "Nguyen An");
      assert.equal(multiDiffTsCtx.thisSessionAmbiguousV1Ids?.has("ZipA_111111111111111"), true);
      assert.equal(multiDiffTsCtx.thisSessionAmbiguousV1Ids?.has("ZipB_222222222222222"), true);
      assert.equal(multiDiffTsCtx.thisSessionOwnedIds.size, 0);
      assert.equal(
        shouldTrashPreExistingDriveItemForSession(
          { id: "ZipA_111111111111111", name: "Nguyen_An_SPCK_B14_1215_170000.zip", isFolder: false },
          multiDiffTsCtx
        ),
        false,
        "L02 #84-F4: First of 2 different-timestamp matching v1 bot ZIPs MUST be protected"
      );
      assert.equal(
        shouldTrashPreExistingDriveItemForSession(
          { id: "ZipB_222222222222222", name: "Nguyen_An_SPCK_B14_1215_170001.zip", isFolder: false },
          multiDiffTsCtx
        ),
        false,
        "L02 #84-F4: Lone surviving second matching v1 bot ZIP MUST be protected even if first was deleted"
      );

      // Verify 1 matching bot ZIP + 1 non-matching foreign ZIP (`ConcurrentPrivate.zip`) is NOT marked ambiguous
      spckSessionRepo.updateDriveUploadMeta(
        unitCid,
        "A",
        14,
        JSON.stringify({
          ...baseMeta,
          version: 1,
          uploadedFileIds: ["SingleBot11111111111", "ForeignPrivate111111"],
          uploadedFileNames: ["Nguyen_An_SPCK_B14_1215_170000.zip", "ConcurrentPrivate.zip"],
          uploadedFiles: [
            { id: "SingleBot11111111111", name: "Nguyen_An_SPCK_B14_1215_170000.zip" },
            { id: "ForeignPrivate111111", name: "ConcurrentPrivate.zip" },
          ],
        })
      );
      const singleBotPlusForeignCtx = collectSessionDriveCleanupContext(
        unitCid,
        "A",
        14,
        unitSlot,
        "Nguyen An"
      );
      assert.equal(singleBotPlusForeignCtx.thisSessionAmbiguousV1Ids?.size, 0);
      assert.equal(
        shouldTrashPreExistingDriveItemForSession(
          { id: "SingleBot11111111111", name: "Nguyen_An_SPCK_B14_1215_170000.zip", isFolder: false },
          singleBotPlusForeignCtx
        ),
        true,
        "L02 #84-F4: Non-matching ConcurrentPrivate.zip must NOT mark the single genuine bot ZIP ambiguous"
      );
      assert.equal(
        shouldTrashPreExistingDriveItemForSession(
          { id: "ForeignPrivate111111", name: "ConcurrentPrivate.zip", isFolder: false },
          singleBotPlusForeignCtx
        ),
        false
      );

      // listLocalStandaloneDriveMediaNames checks root + nested + ignores system dirs
      const mediaTestDir = path.join(tempRoot, "media-scan-unit");
      fs.mkdirSync(path.join(mediaTestDir, "docs"), { recursive: true });
      fs.mkdirSync(path.join(mediaTestDir, ".git"), { recursive: true });
      fs.writeFileSync(path.join(mediaTestDir, "main.py"), "print(1)\n", "utf8");
      fs.writeFileSync(path.join(mediaTestDir, "slide.pdf"), "%PDF-1.4\n", "utf8");
      fs.writeFileSync(path.join(mediaTestDir, "docs", "demo.mp4"), "fake-mp4", "utf8");
      fs.writeFileSync(path.join(mediaTestDir, ".git", "hidden.pdf"), "hidden", "utf8");
      const mediaList = listLocalStandaloneDriveMediaNames(mediaTestDir);
      assert.deepEqual(mediaList, ["slide.pdf", "demo.mp4"]);
    }
    console.log("  -> PASS [0].");

    const seedStudent = (cid: string, extraFiles?: Record<string, string>) => {
      studentRepo.upsert({ classId: cid, studentId: "A", fullName: "Nguyen An", isActive: 1 });
      const dir = path.join(tempRoot, cid, "A-B14");
      fs.mkdirSync(dir, { recursive: true });
      const fp = path.join(dir, "A-B14.py");
      fs.writeFileSync(fp, 'print("A-B14-v1")\n', "utf8");
      if (extraFiles) {
        for (const [rel, content] of Object.entries(extraFiles)) {
          const full = path.join(dir, rel);
          fs.mkdirSync(path.dirname(full), { recursive: true });
          fs.writeFileSync(full, content, "utf8");
        }
      }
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

    browser = await chromium.launch({ headless: true });

    const createDriveMock = async (opts: {
      titles: Record<string, string>;
      entries: Record<string, MockDriveEntry[]>;
      concurrentUploadFactory?: (filename: string, uploadCount: number) => MockDriveEntry | null;
      vanishNewIdOnTrashOldId?: { oldId: string; newIdToRemove: string } | null;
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
      const vanishConfig = { value: opts.vanishNewIdOnTrashOldId || null };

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

      await page.exposeFunction("mockRemoveNewOnContext", async (dest: string, oldRowId: string) => {
        const vc = vanishConfig.value;
        if (vc && vc.oldId === oldRowId) {
          const beforeLen = (opts.entries[dest] || []).length;
          opts.entries[dest] = (opts.entries[dest] || []).filter((x) => x.id !== vc.newIdToRemove);
          if ((opts.entries[dest] || []).length < beforeLen) {
            events.push(["lost-new", dest, vc.newIdToRemove]);
            return vc.newIdToRemove;
          }
        }
        return null;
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
                row.oncontextmenu = async (e) => {
                  e.preventDefault();
                  current = row;
                  const removedId = await window.mockRemoveNewOnContext(dest, row.dataset.id);
                  if (removedId) {
                    const gone = table.querySelector('[data-id="' + removedId + '"]');
                    if (gone) gone.remove();
                  }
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

      return {
        ctx,
        page,
        events,
        setVanishOnTrash: (cfg: { oldId: string; newIdToRemove: string } | null) => {
          vanishConfig.value = cfg;
        },
      };
    };

    const runDriveUpload = async (cid: string, parentId: string) => {
      const res = await uploadDrivePost(
        makeReq("http://127.0.0.1:3000/api/spck/upload-drive", {
          classId: cid,
          sessionNumber: 14,
          driveFolderUrl: DRIVE_URL_PREFIX + parentId,
          studentIds: ["A"],
          syncActiveSession: true,
          uploadMode: "zip_bundle",
        })
      );
      assert.equal(res.status, 200);
      return (await res.json()).driveResult;
    };

    // =========================================================================
    // [1] L01: control, single-vanish, ambiguous, ambiguous-vanish, v1-source, repeat-collision
    // =========================================================================
    console.log("\n[1] Kiểm tra L01: control, single-vanish, ambiguous, ambiguous-vanish, v1-source & repeat-collision...");
    {
      // 1a: control
      {
        const cid = "VT-C4K-JSA101";
        const { fp } = seedStudent(cid);
        const PARENT = "ParentL01Ctrl12345678";
        const STU = "StuL01Ctrl12345678901";
        const SLOT = "SubL01Ctrl14_12345678";
        const entries: Record<string, MockDriveEntry[]> = {
          [PARENT]: [{ id: STU, name: "Nguyen An", kind: "folder" }],
          [STU]: [{ id: SLOT, name: "Buổi 14", kind: "folder" }],
          [SLOT]: [],
        };
        const mock = await createDriveMock({
          titles: { [PARENT]: cid, [STU]: "Nguyen An", [SLOT]: "Buổi 14" },
          entries,
        });
        const r1 = await runDriveUpload(cid, PARENT);
        assert.equal(r1.successCount, 1);
        const oldId = parseSpckSessionDriveUploadMeta(
          spckSessionRepo.findOne(cid, "A", 14)?.driveUploadMetaJson
        )!.uploadedFiles[0].id;

        fs.appendFileSync(fp, "\n# control edit", "utf8");
        const r2 = await runDriveUpload(cid, PARENT);
        assert.equal(r2.successCount, 1);
        assert.equal(r2.skippedUnchangedCount, 0);
        const trashes = mock.events.filter((e) => e[0] === "trash").map((e) => e[3]);
        assert.deepEqual(trashes, [oldId], "L01 control: old ZIP must be trashed");
        const meta2 = parseSpckSessionDriveUploadMeta(
          spckSessionRepo.findOne(cid, "A", 14)?.driveUploadMetaJson
        )!;
        assert.equal(meta2.uploadedFiles.length, 1);
        assert.equal(meta2.hadAmbiguousCollision, false);
        assert.equal(meta2.expectedUploadCount, 1);
        assert.ok(entries[SLOT].some((e) => e.id === meta2.uploadedFiles[0].id));
        await mock.ctx.close();
      }

      // 1b: single-vanish
      {
        const cid = "VT-C4K-JSA102";
        const { fp } = seedStudent(cid);
        const PARENT = "ParentL01Single123456";
        const STU = "StuL01Single123456789";
        const SLOT = "SubL01Single14_123456";
        const entries: Record<string, MockDriveEntry[]> = {
          [PARENT]: [{ id: STU, name: "Nguyen An", kind: "folder" }],
          [STU]: [{ id: SLOT, name: "Buổi 14", kind: "folder" }],
          [SLOT]: [],
        };
        const mock = await createDriveMock({
          titles: { [PARENT]: cid, [STU]: "Nguyen An", [SLOT]: "Buổi 14" },
          entries,
        });
        const r1 = await runDriveUpload(cid, PARENT);
        assert.equal(r1.successCount, 1);
        const oldId = parseSpckSessionDriveUploadMeta(
          spckSessionRepo.findOne(cid, "A", 14)?.driveUploadMetaJson
        )!.uploadedFiles[0].id;
        mock.setVanishOnTrash({ oldId, newIdToRemove: "NewFileId1234567890_102" });

        fs.appendFileSync(fp, "\n# single-vanish edit", "utf8");
        const r2 = await runDriveUpload(cid, PARENT);
        assert.equal(r2.successCount, 0, "L01 single-vanish: must fail closed");
        assert.equal(r2.failedCount, 1);
        assert.ok(mock.events.some((e) => e[0] === "lost-new"), "L01 single-vanish: vanish hook must fire");
        assert.equal(mock.events.filter((e) => e[0] === "trash").length, 0, "L01 single-vanish: 0 trashes");
        assert.ok(entries[SLOT].some((e) => e.id === oldId), "L01 single-vanish: old ZIP preserved");
        assert.deepEqual(
          parseSpckSessionDriveUploadMeta(spckSessionRepo.findOne(cid, "A", 14)?.driveUploadMetaJson)
            ?.uploadedFileIds,
          [oldId],
          "L01 single-vanish: old receipt preserved"
        );
        await mock.ctx.close();
      }

      // 1c: ambiguous & ambiguous-vanish (both must fail closed BEFORE touching cleanupQueue!)
      for (const [label, suffix, enableVanish] of [
        ["ambiguous", "103", false],
        ["ambiguous-vanish", "104", true],
      ] as const) {
        const cid = `VT-C4K-JSA${suffix}`;
        const { fp } = seedStudent(cid);
        const PARENT = `ParentL01_${suffix}_12345678`;
        const STU = `StuL01_${suffix}_12345678901`;
        const SLOT = `SubL01_${suffix}_14_12345678`;
        const entries: Record<string, MockDriveEntry[]> = {
          [PARENT]: [{ id: STU, name: "Nguyen An", kind: "folder" }],
          [STU]: [{ id: SLOT, name: "Buổi 14", kind: "folder" }],
          [SLOT]: [],
        };
        const mock = await createDriveMock({
          titles: { [PARENT]: cid, [STU]: "Nguyen An", [SLOT]: "Buổi 14" },
          entries,
          concurrentUploadFactory: (filename, n) =>
            n === 2 ? { id: "ForeignDrop123456789", name: filename, kind: "file" } : null,
        });
        const r1 = await runDriveUpload(cid, PARENT);
        assert.equal(r1.successCount, 1);
        const oldReceipt = parseSpckSessionDriveUploadMeta(
          spckSessionRepo.findOne(cid, "A", 14)?.driveUploadMetaJson
        )!;
        const oldId = oldReceipt.uploadedFiles[0].id;
        if (enableVanish) {
          mock.setVanishOnTrash({ oldId, newIdToRemove: "NewFileId1234567890_102" });
        }

        fs.appendFileSync(fp, `\n# ${label} edit`, "utf8");
        const r2 = await runDriveUpload(cid, PARENT);
        assert.equal(r2.successCount, 0, `L01 ${label}: MUST return successCount === 0`);
        assert.equal(r2.failedCount, 1, `L01 ${label}: MUST return failedCount === 1`);
        assert.equal(r2.results[0]?.status, "FAILED");
        assert.match(String(r2.results[0]?.errorMessage || ""), /\[Ambiguous Drive Upload\]/);
        assert.equal(
          mock.events.filter((e) => e[0] === "trash").length,
          0,
          `L01 ${label}: MUST trash 0 files`
        );
        assert.ok(entries[SLOT].some((e) => e.id === oldId), `L01 ${label}: old ZIP MUST survive`);
        const afterReceipt = parseSpckSessionDriveUploadMeta(
          spckSessionRepo.findOne(cid, "A", 14)?.driveUploadMetaJson
        );
        assert.deepEqual(
          afterReceipt?.uploadedFiles,
          oldReceipt.uploadedFiles,
          `L01 ${label}: old receipt MUST stay intact (never overwritten with [])`
        );
        await mock.ctx.close();
      }

      // 1d: v1-source (Turn 1 empty-folder collision) + Turn 2 repeat-collision fails closed
      {
        const cid = "VT-C4K-JSA105";
        seedStudent(cid);
        const PARENT = "ParentL01V1Src1234567";
        const STU = "StuL01V1Src1234567890";
        const SLOT = "SubL01V1Src14_1234567";
        const entries: Record<string, MockDriveEntry[]> = {
          [PARENT]: [{ id: STU, name: "Nguyen An", kind: "folder" }],
          [STU]: [{ id: SLOT, name: "Buổi 14", kind: "folder" }],
          [SLOT]: [],
        };
        const mock = await createDriveMock({
          titles: { [PARENT]: cid, [STU]: "Nguyen An", [SLOT]: "Buổi 14" },
          entries,
          concurrentUploadFactory: (filename, n) =>
            n <= 2 ? { id: `ForeignDropTurn${n}_12345`, name: filename, kind: "file" } : null,
        });
        const r1 = await runDriveUpload(cid, PARENT);
        assert.equal(r1.successCount, 1, "L01 v1-source: Turn 1 empty-folder collision records warning receipt");
        const meta1 = parseSpckSessionDriveUploadMeta(
          spckSessionRepo.findOne(cid, "A", 14)?.driveUploadMetaJson
        )!;
        assert.equal(meta1.version, 2);
        assert.deepEqual(meta1.uploadedFiles, [], "L01 v1-source: 0 foreign adoption");
        assert.equal(meta1.hadAmbiguousCollision, true);
        assert.equal(meta1.expectedUploadCount, 1);

        // Turn 2 (now prior receipt exists!) collides AGAIN -> must fail closed!
        const r2 = await runDriveUpload(cid, PARENT);
        assert.equal(r2.skippedUnchangedCount, 0);
        assert.equal(r2.successCount, 0, "L01 repeat-collision: Turn 2 collision with existing receipt MUST fail closed");
        assert.equal(r2.failedCount, 1);
        assert.match(String(r2.results[0]?.errorMessage || ""), /\[Ambiguous Drive Upload\]/);
        await mock.ctx.close();
      }
    }
    console.log("  -> PASS [1] L01.");

    // =========================================================================
    // [2] L02: legacy-pair, legacy-same, legacy-doc, legacy-two-live-zips, legacy-good
    // =========================================================================
    console.log("\n[2] Kiểm tra L02: legacy-pair, legacy-same, legacy-doc, multi-live-v1-ZIP & legacy-good...");
    {
      for (const [mode, suffix] of [
        ["legacy-pair", "106"],
        ["legacy-same", "107"],
        ["legacy-doc", "108"],
        ["legacy-two-live", "109"],
        ["legacy-two-diff-ts-one-deleted", "109B"],
      ] as const) {
        const cid = `VT-C4K-JSA${suffix}`;
        const { fp } = seedStudent(cid);
        const PARENT = `ParentL02_${suffix}_12345678`;
        const STU = `StuL02_${suffix}_12345678901`;
        const SLOT = `SubL02_${suffix}_14_12345678`;
        const entries: Record<string, MockDriveEntry[]> = {
          [PARENT]: [{ id: STU, name: "Nguyen An", kind: "folder" }],
          [STU]: [{ id: SLOT, name: "Buổi 14", kind: "folder" }],
          [SLOT]: [],
        };
        const mock = await createDriveMock({
          titles: { [PARENT]: cid, [STU]: "Nguyen An", [SLOT]: "Buổi 14" },
          entries,
        });
        const r1 = await runDriveUpload(cid, PARENT);
        assert.equal(r1.successCount, 1);
        const receipt1 = parseSpckSessionDriveUploadMeta(
          spckSessionRepo.findOne(cid, "A", 14)?.driveUploadMetaJson
        )!;
        const bot = receipt1.uploadedFiles[0];
        const foreign: MockDriveEntry = {
          id: "ForeignDrop123456789",
          name:
            mode === "legacy-pair"
              ? bot.name
              : mode === "legacy-same"
              ? "Other_Student_SPCK_B14_1215_150000.zip"
              : mode === "legacy-doc"
              ? "Teacher Notes.xlsx"
              : mode === "legacy-two-diff-ts-one-deleted"
              ? "nguyen_an_SPCK_B14_1210_120001.zip"
              : "nguyen_an_SPCK_B14_1210_120000.zip",
          kind: "file",
        };
        const records = [bot, { id: foreign.id, name: foreign.name }];
        entries[SLOT] =
          mode === "legacy-two-diff-ts-one-deleted"
            ? [{ ...foreign }] // First bot ZIP was deleted on Drive; lone surviving ZIP MUST still be protected!
            : [
                { id: bot.id, name: bot.name, kind: "file" },
                { ...foreign },
              ];
        spckSessionRepo.updateDriveUploadMeta(
          cid,
          "A",
          14,
          JSON.stringify({
            ...receipt1,
            version: 1,
            uploadedFiles: records,
            uploadedFileIds: records.map((x) => x.id),
            uploadedFileNames: records.map((x) => x.name),
          })
        );
        await mock.page.reload();

        fs.appendFileSync(fp, `\n# ${mode} change`, "utf8");
        const r2 = await runDriveUpload(cid, PARENT);
        assert.equal(r2.successCount, 1, `L02 ${mode}: re-upload should succeed cleanly`);
        const trashed = mock.events.filter((e) => e[0] === "trash").map((e) => e[3]);
        assert.ok(!trashed.includes(foreign.id), `L02 ${mode}: foreign file MUST NOT be trashed`);
        assert.ok(
          entries[SLOT].some((e) => e.id === foreign.id),
          `L02 ${mode}: foreign file MUST remain live on Drive`
        );
        if (
          mode === "legacy-pair" ||
          mode === "legacy-two-live" ||
          mode === "legacy-two-diff-ts-one-deleted"
        ) {
          assert.deepEqual(
            trashed,
            [],
            `L02 ${mode}: ambiguous multi-ZIP v1 receipt MUST protect ALL old ZIPs (0 trashes)`
          );
          if (mode !== "legacy-two-diff-ts-one-deleted") {
            assert.ok(entries[SLOT].some((e) => e.id === bot.id));
          }
        } else {
          assert.deepEqual(trashed, [bot.id], `L02 ${mode}: only student's genuine bot ZIP should be trashed`);
        }

        const upgraded = parseSpckSessionDriveUploadMeta(
          spckSessionRepo.findOne(cid, "A", 14)?.driveUploadMetaJson
        )!;
        assert.equal(upgraded.version, 2);
        assert.equal(upgraded.uploadedFiles.length, 1);
        assert.ok(!upgraded.uploadedFileIds.includes(foreign.id));
        await mock.ctx.close();
      }

      // legacy-good: unchanged skips cleanly, then modified replaces cleanly & upgrades to v2
      {
        const cid = "VT-C4K-JSA110";
        const { fp } = seedStudent(cid);
        const PARENT = "ParentL02Good12345678";
        const STU = "StuL02Good12345678901";
        const SLOT = "SubL02Good14_12345678";
        const entries: Record<string, MockDriveEntry[]> = {
          [PARENT]: [{ id: STU, name: "Nguyen An", kind: "folder" }],
          [STU]: [{ id: SLOT, name: "Buổi 14", kind: "folder" }],
          [SLOT]: [],
        };
        const mock = await createDriveMock({
          titles: { [PARENT]: cid, [STU]: "Nguyen An", [SLOT]: "Buổi 14" },
          entries,
        });
        const r1 = await runDriveUpload(cid, PARENT);
        assert.equal(r1.successCount, 1);
        const receipt1 = parseSpckSessionDriveUploadMeta(
          spckSessionRepo.findOne(cid, "A", 14)?.driveUploadMetaJson
        )!;
        const bot = receipt1.uploadedFiles[0];
        spckSessionRepo.updateDriveUploadMeta(
          cid,
          "A",
          14,
          JSON.stringify({
            ...receipt1,
            version: 1,
            expectedUploadCount: undefined,
            hadAmbiguousCollision: undefined,
            expectedStandaloneMediaNames: undefined,
          })
        );
        await mock.page.reload();

        // Unchanged -> MUST skip cleanly!
        const rSkip = await runDriveUpload(cid, PARENT);
        assert.equal(rSkip.successCount, 1);
        assert.equal(rSkip.skippedUnchangedCount, 1, "L02/L03 legacy-good: genuine v1 receipt MUST skip unchanged");
        assert.equal(mock.events.filter((e) => e[0] === "trash").length, 0);

        // Modified -> replaces old v1 bot ZIP and upgrades to v2!
        fs.appendFileSync(fp, "\n# legacy-good edit", "utf8");
        const rReplace = await runDriveUpload(cid, PARENT);
        assert.equal(rReplace.successCount, 1);
        assert.equal(rReplace.skippedUnchangedCount, 0);
        assert.deepEqual(
          mock.events.filter((e) => e[0] === "trash").map((e) => e[3]),
          [bot.id],
          "L02 legacy-good: modified re-upload should replace genuine v1 bot ZIP"
        );
        assert.equal(
          parseSpckSessionDriveUploadMeta(spckSessionRepo.findOne(cid, "A", 14)?.driveUploadMetaJson)
            ?.version,
          2
        );
        await mock.ctx.close();
      }
    }
    console.log("  -> PASS [2] L02.");

    // =========================================================================
    // [3] L03: media-collision, pre-v3.9.40 incomplete v2 media receipt,
    //          legacy-private, legacy-unnamed, legacy-other-student-skip
    // =========================================================================
    console.log("\n[3] Kiểm tra L03: media-collision, incomplete v2 media, legacy-private, legacy-unnamed & Owner policies...");
    {
      // 3a: media-collision
      {
        const cid = "VT-C4K-JSA111";
        seedStudent(cid, { "slide.pdf": "%PDF-1.4 test slide" });
        const PARENT = "ParentL03Media1234567";
        const STU = "StuL03Media1234567890";
        const SLOT = "SubL03Media14_1234567";
        const entries: Record<string, MockDriveEntry[]> = {
          [PARENT]: [{ id: STU, name: "Nguyen An", kind: "folder" }],
          [STU]: [{ id: SLOT, name: "Buổi 14", kind: "folder" }],
          [SLOT]: [],
        };
        const mock = await createDriveMock({
          titles: { [PARENT]: cid, [STU]: "Nguyen An", [SLOT]: "Buổi 14" },
          entries,
          concurrentUploadFactory: (filename, n) =>
            filename.endsWith(".pdf") && n <= 2
              ? { id: "ForeignDrop123456789", name: filename, kind: "file" }
              : null,
        });

        // Turn 1: ZIP unambiguous, slide.pdf collides
        const r1 = await runDriveUpload(cid, PARENT);
        assert.equal(r1.successCount, 1);
        const meta1 = parseSpckSessionDriveUploadMeta(
          spckSessionRepo.findOne(cid, "A", 14)?.driveUploadMetaJson
        )!;
        assert.equal(meta1.version, 2);
        assert.equal(meta1.uploadedFiles.length, 1, "L03 media-collision: colliding slide.pdf omitted from receipt");
        assert.equal(meta1.hadAmbiguousCollision, true);
        assert.equal(meta1.expectedUploadCount, 2);
        assert.deepEqual(meta1.expectedStandaloneMediaNames, ["slide.pdf"]);
        const zip1Id = meta1.uploadedFiles[0].id;

        // Delete both PDFs on Drive; local folder stays UNCHANGED
        entries[SLOT] = entries[SLOT].filter((x) => !x.name.endsWith(".pdf"));
        await mock.page.reload();

        // Turn 2: MUST NOT skip! Must re-upload BOTH zip and slide.pdf!
        const r2 = await runDriveUpload(cid, PARENT);
        assert.equal(r2.successCount, 1);
        assert.equal(r2.skippedUnchangedCount, 0, "L03 media-collision: MUST NOT skip unchanged after media collision");
        assert.equal(r2.uploadedStudentsCount, 1);
        const trashed = mock.events.filter((e) => e[0] === "trash").map((e) => e[3]);
        assert.deepEqual(trashed, [zip1Id], "L03 media-collision: only old zip1 trashed, never foreign");
        const meta2 = parseSpckSessionDriveUploadMeta(
          spckSessionRepo.findOne(cid, "A", 14)?.driveUploadMetaJson
        )!;
        assert.equal(meta2.hadAmbiguousCollision, false);
        assert.equal(meta2.expectedUploadCount, 2);
        assert.equal(meta2.uploadedFiles.length, 2, "L03 media-collision: Turn 2 receipt now holds BOTH zip & slide.pdf");
        assert.ok(meta2.uploadedFiles.some((f) => f.name === "slide.pdf"));

        // Turn 3 (unchanged, now complete): skips cleanly!
        const r3 = await runDriveUpload(cid, PARENT);
        assert.equal(r3.skippedUnchangedCount, 1, "L03 media-collision: Turn 3 complete receipt skips cleanly");

        // Adversarial 3a-ii: Strip v3.9.40 fields to simulate pre-v3.9.40 incomplete v2 receipt missing slide.pdf
        const zip2 = meta2.uploadedFiles.find((f) => f.name.endsWith(".zip"))!;
        entries[SLOT] = entries[SLOT].filter((x) => !x.name.endsWith(".pdf"));
        spckSessionRepo.updateDriveUploadMeta(
          cid,
          "A",
          14,
          JSON.stringify({
            version: 2,
            classId: meta2.classId,
            studentId: meta2.studentId,
            sessionNumber: 14,
            parentDriveFolderId: meta2.parentDriveFolderId,
            classDriveFolderId: meta2.classDriveFolderId,
            studentDriveFolderId: meta2.studentDriveFolderId,
            targetDriveFolderId: meta2.targetDriveFolderId,
            targetDriveFolderUrl: meta2.targetDriveFolderUrl,
            uploadedFileIds: [zip2.id],
            uploadedFileNames: [zip2.name],
            uploadedFiles: [zip2],
            localFolderPath: meta2.localFolderPath,
            folderDigest: meta2.folderDigest,
            uploadMode: "zip_bundle",
            uploadedAt: meta2.uploadedAt,
          })
        );
        await mock.page.reload();

        const r4 = await runDriveUpload(cid, PARENT);
        assert.equal(
          r4.skippedUnchangedCount,
          0,
          "L03: Even pre-v3.9.40 v2 receipt missing local standalone slide.pdf MUST NOT skip"
        );
        assert.equal(r4.uploadedStudentsCount, 1);
        assert.ok(entries[SLOT].some((e) => e.name === "slide.pdf"));
        await mock.ctx.close();
      }

      // 3b: legacy-private, legacy-unnamed, legacy-other-student-skip
      for (const [mode, suffix, liveName, receiptName] of [
        ["legacy-private", "112", "ConcurrentPrivate.zip", "ConcurrentPrivate.zip"],
        ["legacy-unnamed", "113", "teacher.pdf", ""],
        [
          "legacy-other-student",
          "114",
          "Other_Student_SPCK_B14_1215_150000.zip",
          "Other_Student_SPCK_B14_1215_150000.zip",
        ],
      ] as const) {
        const cid = `VT-C4K-JSA${suffix}`;
        seedStudent(cid);
        const PARENT = `ParentL03_${suffix}_12345678`;
        const STU = `StuL03_${suffix}_12345678901`;
        const SLOT = `SubL03_${suffix}_14_12345678`;
        const entries: Record<string, MockDriveEntry[]> = {
          [PARENT]: [{ id: STU, name: "Nguyen An", kind: "folder" }],
          [STU]: [{ id: SLOT, name: "Buổi 14", kind: "folder" }],
          [SLOT]: [],
        };
        const mock = await createDriveMock({
          titles: { [PARENT]: cid, [STU]: "Nguyen An", [SLOT]: "Buổi 14" },
          entries,
        });
        const r1 = await runDriveUpload(cid, PARENT);
        assert.equal(r1.successCount, 1);
        const receipt1 = parseSpckSessionDriveUploadMeta(
          spckSessionRepo.findOne(cid, "A", 14)?.driveUploadMetaJson
        )!;
        const foreignEntry: MockDriveEntry = {
          id: "ForeignDrop123456789",
          name: liveName,
          kind: "file",
        };
        entries[SLOT] = [foreignEntry];
        spckSessionRepo.updateDriveUploadMeta(
          cid,
          "A",
          14,
          JSON.stringify({
            ...receipt1,
            version: 1,
            uploadedFiles: [{ id: foreignEntry.id, name: receiptName }],
            uploadedFileIds: [foreignEntry.id],
            uploadedFileNames: [receiptName],
            expectedUploadCount: undefined,
            hadAmbiguousCollision: undefined,
            expectedStandaloneMediaNames: undefined,
          })
        );
        await mock.page.reload();

        // Local folder UNCHANGED -> MUST NOT skip, MUST upload fresh ZIP, MUST NOT trash foreign!
        const r2 = await runDriveUpload(cid, PARENT);
        assert.equal(r2.skippedUnchangedCount, 0, `L03 ${mode}: MUST NOT skip unchanged`);
        assert.equal(r2.successCount, 1, `L03 ${mode}: MUST upload fresh ZIP cleanly`);
        assert.equal(
          mock.events.filter((e) => e[0] === "trash").length,
          0,
          `L03 ${mode}: MUST trash 0 files`
        );
        assert.ok(
          entries[SLOT].some((e) => e.id === foreignEntry.id && e.name === liveName),
          `L03 ${mode}: foreign file '${liveName}' MUST survive untouched`
        );
        assert.ok(
          entries[SLOT].some((e) => e.id !== foreignEntry.id && /_SPCK_B14_/.test(e.name)),
          `L03 ${mode}: fresh bot ZIP must be uploaded`
        );
        await mock.ctx.close();
      }

      // 3c: Verify Owner decisions remain intact (`uploadMode="tree"` rejected HTTP 400)
      {
        const resTree = await uploadDrivePost(
          makeReq("http://127.0.0.1:3000/api/spck/upload-drive", {
            classId: "VT-C4K-JSA114",
            sessionNumber: 14,
            driveFolderUrl: DRIVE_URL_PREFIX + "ParentTreeCheck123456",
            studentIds: ["A"],
            uploadMode: "tree",
          })
        );
        assert.equal(resTree.status, 400, "Owner policy: uploadMode='tree' must stay strictly disabled");
      }
    }
    console.log("  -> PASS [3] L03 + Owner policies.");

    const warnsTotal = getDb()
      .prepare(`SELECT COUNT(*) AS cnt FROM job_logs WHERE level = 'WARN'`)
      .get() as { cnt: number };
    assert.ok(warnsTotal.cnt > 0, "Expected WARN logs recorded for collisions/multi-ZIP v1 guards");

    assert.equal(
      unhandledRejections.length,
      0,
      `Unhandled rejections: ${JSON.stringify(unhandledRejections)}`
    );
    for (const [p, beforeSha] of PROTECTED_SHA_BEFORE.entries()) {
      assert.equal(sha256IfExists(p), beforeSha, `Real file mutated unexpectedly: ${p}`);
    }

    console.log("\n✅ TOÀN BỘ KIỂM THỬ AUDIT v3.9.40 DRIVE UPLOADER (L01, L02, L03) PASS 100%!");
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
  console.error("❌ TEST AUDIT v3.9.40 DRIVE FAILED:", err);
  process.exitCode = 1;
});
