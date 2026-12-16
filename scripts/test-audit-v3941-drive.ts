/**
 * MINDX AUTOMATION BOT — ISOLATED REGRESSION SUITE FOR AUDIT v3.9.41 DRIVE UPLOADER (P2.1 · L03 & Section 4 L02)
 * Covers:
 *  - P2.1 · L03: 1-to-1 distinct receipt ID matching for standalone Drive media files
 *    (`.pptx`, `.ppt`, `.pdf`, `.mp4`, `.mov`, `.webm`) so a single `slide (1).pdf` can NEVER
 *    satisfy both `slide.pdf` and `slide (1).pdf` (all 4 `repro40/media.ts` cases + duplicate-name/ID
 *    adversarial cases + legitimate Google Drive duplicate-suffix fallback + Playwright E2E).
 *  - Section 4 L02 combined Playwright Drive E2E: legacy v1 receipt containing SIMULTANEOUSLY
 *    2 matching student+session bot ZIPs (one live-renamed to `StudentBackup.zip`, one untouched)
 *    + 1 foreign `ConcurrentPrivate.zip` -> verifies 0 trashed across all 3 items, clean v2 upgrade,
 *    and subsequent v2 skip/replace preservation of all 3 legacy/foreign files.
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

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-v3941-drive-"));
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
process.env.MINDX_DB_PATH = path.join(tempRoot, "v3941_drive.db");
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
  throw new Error("Network blocked in test-audit-v3941-drive.ts");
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

  const { closeDb, spckSessionRepo, spckUploadRepo, studentRepo } = await import(
    "../src/lib/db/sqlite"
  );
  const { BrowserManager } = await import("../src/lib/playwright/browser-manager");
  const { taskQueue } = await import("../src/lib/queue/task-queue");
  const { POST: uploadDrivePost } = await import("../src/app/api/spck/upload-drive/route");
  const { computeStudentFolderContentDigest } = await import(
    "../src/lib/local-files/spck-scanner"
  );
  const {
    SpckDriveUploader,
    collectSessionDriveCleanupContext,
    listLocalStandaloneDriveMediaNames,
    matchRequiredStandaloneMediaToReceipt,
    parseSpckSessionDriveUploadMeta,
    shouldTrashPreExistingDriveItemForSession,
  } = await import("../src/lib/playwright/spck-drive-uploader");

  const origGetPage = BrowserManager.prototype.getPage;
  let browser: Awaited<ReturnType<typeof chromium.launch>> | null = null;

  try {
    console.log("🚀 BẮT ĐẦU KIỂM THỬ CÔ LẬP AUDIT v3.9.41 DRIVE UPLOADER (P2.1 · L03 & L02 COMBINED)");

    // =========================================================================
    // [0] Pure unit tests for `matchRequiredStandaloneMediaToReceipt` (P2.1 · L03)
    // =========================================================================
    console.log("\n[0] Kiểm tra unit helper 1-to-1 `matchRequiredStandaloneMediaToReceipt`...");
    {
      const zipRec = { id: "ZipId_000000000001", name: "Nguyen_An_SPCK_B14_1216_083000.zip" };

      // 0a: Control — both slide.pdf & slide (1).pdf present with distinct IDs
      const mControl = matchRequiredStandaloneMediaToReceipt(
        ["slide.pdf", "slide (1).pdf"],
        [
          zipRec,
          { id: "PdfId_000000000001", name: "slide.pdf" },
          { id: "PdfId_000000000002", name: "slide (1).pdf" },
        ]
      );
      assert.equal(mControl.matched, true);
      assert.deepEqual(mControl.unmatchedRequiredLower, []);
      assert.equal(mControl.matchedByRequiredLower.get("slide.pdf")?.id, "PdfId_000000000001");
      assert.equal(mControl.matchedByRequiredLower.get("slide (1).pdf")?.id, "PdfId_000000000002");

      // 0b: Missing copy — only slide.pdf in receipt
      const mMissingCopy = matchRequiredStandaloneMediaToReceipt(
        ["slide.pdf", "slide (1).pdf"],
        [zipRec, { id: "PdfId_000000000001", name: "slide.pdf" }]
      );
      assert.equal(mMissingCopy.matched, false);
      assert.deepEqual(mMissingCopy.unmatchedRequiredLower, ["slide (1).pdf"]);

      // 0c: Missing original (P2.1 bug!) — only slide (1).pdf in receipt MUST NOT satisfy both
      const mMissingOrig = matchRequiredStandaloneMediaToReceipt(
        ["slide.pdf", "slide (1).pdf"],
        [zipRec, { id: "PdfId_000000000002", name: "slide (1).pdf" }]
      );
      assert.equal(mMissingOrig.matched, false);
      assert.deepEqual(mMissingOrig.unmatchedRequiredLower, ["slide.pdf"]);
      assert.equal(mMissingOrig.matchedReceiptIds.length, 1);

      // 0d: Two distinct IDs BOTH named `slide (1).pdf`, missing `slide.pdf` -> fail-closed
      const mTwoCopiesOfSuffix = matchRequiredStandaloneMediaToReceipt(
        ["slide.pdf", "slide (1).pdf"],
        [
          zipRec,
          { id: "PdfId_000000000002", name: "slide (1).pdf" },
          { id: "PdfId_000000000003", name: "slide (1).pdf" },
        ]
      );
      assert.equal(
        mTwoCopiesOfSuffix.matched,
        false,
        "P2.1: Second `slide (1).pdf` whose exact name belongs to another required file MUST NOT substitute for missing `slide.pdf`"
      );
      assert.deepEqual(mTwoCopiesOfSuffix.unmatchedRequiredLower, ["slide.pdf"]);

      // 0e: Malformed receipt repeating the SAME Drive file ID twice -> deduplicated by ID
      const mDupId = matchRequiredStandaloneMediaToReceipt(
        ["slide.pdf", "slide (1).pdf"],
        [
          zipRec,
          { id: "SamePdfId_00000001", name: "slide.pdf" },
          { id: "SamePdfId_00000001", name: "slide (1).pdf" },
        ]
      );
      assert.equal(mDupId.matched, false, "P2.1: Duplicate receipt ID must never satisfy 2 required files");

      // 0f: Legitimate Google Drive duplicate-suffix rename (`slide.pdf` -> `slide (1).pdf`)
      const mLegitSuffix = matchRequiredStandaloneMediaToReceipt(
        ["slide.pdf"],
        [zipRec, { id: "PdfRenamed_0000001", name: "slide (1).pdf" }]
      );
      assert.equal(mLegitSuffix.matched, true, "Legitimate single-file Drive `(1)` rename must still match");
      assert.equal(mLegitSuffix.matchedByRequiredLower.get("slide.pdf")?.id, "PdfRenamed_0000001");

      // 0g: Pass 1 exact-first priority protects `slide (1).pdf` so `slide.pdf` gets `slide (2).pdf`
      const mPass1Priority = matchRequiredStandaloneMediaToReceipt(
        ["slide.pdf", "slide (1).pdf"],
        [
          zipRec,
          { id: "PdfExactCopy_00001", name: "slide (1).pdf" },
          { id: "PdfDriveDup2_00002", name: "slide (2).pdf" },
        ]
      );
      assert.equal(mPass1Priority.matched, true);
      assert.equal(
        mPass1Priority.matchedByRequiredLower.get("slide (1).pdf")?.id,
        "PdfExactCopy_00001"
      );
      assert.equal(
        mPass1Priority.matchedByRequiredLower.get("slide.pdf")?.id,
        "PdfDriveDup2_00002"
      );

      // 0h: Nested duplicate suffix (`slide (1).pdf` -> `slide (1) (1).pdf` OK, `slide (2).pdf` NOT OK)
      const mNestedOk = matchRequiredStandaloneMediaToReceipt(
        ["slide (1).pdf"],
        [zipRec, { id: "PdfNested_00000001", name: "slide (1) (1).pdf" }]
      );
      assert.equal(mNestedOk.matched, true);

      const mWrongNum = matchRequiredStandaloneMediaToReceipt(
        ["slide (1).pdf"],
        [zipRec, { id: "PdfWrongNum_000001", name: "slide (2).pdf" }]
      );
      assert.equal(mWrongNum.matched, false);
    }
    console.log("  -> PASS [0] unit matcher.");

    // =========================================================================
    // [1] Direct `verifySessionSkipUnchangedOnLiveDrive` tests (all 4 `repro40/media.ts`
    //     cases + legitimate suffix fallback + adversarial live/duplicate-ID cases)
    // =========================================================================
    console.log("\n[1] Kiểm tra trực tiếp `verifySessionSkipUnchangedOnLiveDrive` (4 ca repro40/media.ts + mở rộng)...");
    {
      const verifySkip = (SpckDriveUploader as any).verifySessionSkipUnchangedOnLiveDrive.bind(
        SpckDriveUploader
      );

      const dirTwoPdfs = path.join(tempRoot, "repro40-two-pdfs");
      fs.mkdirSync(dirTwoPdfs, { recursive: true });
      for (const name of ["slide.pdf", "slide (1).pdf", "main.py", "demo.png"]) {
        fs.writeFileSync(path.join(dirTwoPdfs, name), `content-of-${name}`, "utf8");
      }
      const listedTwoPdfs = listLocalStandaloneDriveMediaNames(dirTwoPdfs);
      assert.ok(listedTwoPdfs);
      assert.deepEqual(
        [...listedTwoPdfs].sort(),
        ["slide (1).pdf", "slide.pdf"],
        "Scope check: only standalone media (PDF/PPTX/PPT/MP4/MOV/WEBM), NOT .png/.py"
      );
      const digestTwoPdfs = computeStudentFolderContentDigest(dirTwoPdfs);

      const slotId = "SlotUnit123456789012";
      const slotUrl = DRIVE_URL_PREFIX + slotId;
      const parentId = "ParentUnit1234567890";
      const stuId = "StuUnit1234567890123";

      const runDirectVerify = async (
        localDir: string,
        digestInfo: ReturnType<typeof computeStudentFolderContentDigest>,
        receiptFiles: Array<{ id: string; name: string }>,
        expectedUploadCount: number | null,
        liveDriveFiles?: Array<{ id: string; name: string; isFolder: boolean }>
      ) => {
        const liveList =
          liveDriveFiles ||
          receiptFiles.map((f) => ({ id: f.id, name: f.name, isFolder: false }));
        const mockPage = {
          url: () => slotUrl,
          locator: () => ({ first: () => ({ isVisible: async () => true }) }),
          evaluate: async (_fn: unknown, arg?: unknown) => (arg === slotId ? liveList : true),
        };
        const meta = {
          version: 2,
          classId: "VT-C4K-JSA100",
          studentId: "A",
          sessionNumber: 14,
          parentDriveFolderId: parentId,
          classDriveFolderId: parentId,
          studentDriveFolderId: stuId,
          targetDriveFolderId: slotId,
          targetDriveFolderUrl: slotUrl,
          localFolderPath: localDir,
          folderDigest: digestInfo.digest,
          uploadMode: "zip_bundle",
          uploadedFiles: receiptFiles,
          uploadedFileNames: receiptFiles.map((f) => f.name),
          uploadedFileIds: receiptFiles.map((f) => f.id),
          expectedUploadCount,
          uploadedAt: "2026-12-16T00:00:00.000Z",
        };
        return await verifySkip({
          page: mockPage,
          normalizedClassId: meta.classId,
          target: {
            studentId: "A",
            fullName: "Nguyen An",
            localFolderPath: localDir,
            isConfirmedByTeacher: 1,
            sessionRow: { driveUploadMetaJson: JSON.stringify(meta) },
          },
          options: { sessionNumber: 14 },
          inputFolderId: parentId,
          classDriveFolderId: parentId,
          studentDriveFolderId: stuId,
          targetDriveFolderId: slotId,
          effectiveUploadMode: "zip_bundle",
          pinnedFolderKey: localDir.replaceAll("\\", "/").toLowerCase(),
          preUploadDigestInfo: digestInfo,
          startStopEpoch: 0,
          assertLiveDbStillValid: () => {},
          onWarnLog: () => {},
        });
      };

      // Exact 4 cases from repro40/media.ts
      const reproCases: Array<[string, string[], number | null, "SKIP" | "REUPLOAD"]> = [
        ["control", ["slide.pdf", "slide (1).pdf"], null, "SKIP"],
        ["missing copy", ["slide.pdf"], null, "REUPLOAD"],
        ["missing original", ["slide (1).pdf"], null, "REUPLOAD"],
        ["has count", ["slide (1).pdf"], 3, "REUPLOAD"],
      ];
      for (const [label, mediaNames, count, expectedDecision] of reproCases) {
        const files = ["Nguyen_An_SPCK_B14_1216_083000.zip", ...mediaNames].map((name, idx) => ({
          id: `UploadFile1234567890${idx}`,
          name,
        }));
        const res = await runDirectVerify(dirTwoPdfs, digestTwoPdfs, files, count);
        const actual = res?.skippedUnchanged ? "SKIP" : "REUPLOAD";
        assert.equal(
          actual,
          expectedDecision,
          `repro40/media.ts case '${label}': expected ${expectedDecision}, got ${actual}`
        );
      }

      // Adversarial 1a: Duplicate receipt ID padded to expectedUploadCount=3 -> REUPLOAD
      const dupIdRes = await runDirectVerify(
        dirTwoPdfs,
        digestTwoPdfs,
        [
          { id: "UploadZip12345678900", name: "Nguyen_An_SPCK_B14_1216_083000.zip" },
          { id: "UploadPdfDupId123456", name: "slide (1).pdf" },
          { id: "UploadPdfDupId123456", name: "slide (1).pdf" },
        ],
        3
      );
      assert.equal(dupIdRes, null, "Duplicate receipt ID padded to expectedUploadCount=3 MUST REUPLOAD");

      // Adversarial 1b: Two distinct Drive IDs both named `slide (1).pdf`, missing `slide.pdf` -> REUPLOAD
      const twoSuffixRes = await runDirectVerify(
        dirTwoPdfs,
        digestTwoPdfs,
        [
          { id: "UploadZip12345678900", name: "Nguyen_An_SPCK_B14_1216_083000.zip" },
          { id: "UploadPdfCopy1_12345", name: "slide (1).pdf" },
          { id: "UploadPdfCopy2_12345", name: "slide (1).pdf" },
        ],
        null
      );
      assert.equal(
        twoSuffixRes,
        null,
        "Two Drive copies both named `slide (1).pdf` MUST NOT satisfy missing `slide.pdf`"
      );

      // Adversarial 1c: Receipt has both distinct PDFs, live Drive deleted `slide.pdf` -> REUPLOAD
      const liveDroppedRes = await runDirectVerify(
        dirTwoPdfs,
        digestTwoPdfs,
        [
          { id: "UploadZip12345678900", name: "Nguyen_An_SPCK_B14_1216_083000.zip" },
          { id: "UploadPdfOrig_123456", name: "slide.pdf" },
          { id: "UploadPdfCopy_123456", name: "slide (1).pdf" },
        ],
        null,
        [
          { id: "UploadZip12345678900", name: "Nguyen_An_SPCK_B14_1216_083000.zip", isFolder: false },
          { id: "UploadPdfCopy_123456", name: "slide (1).pdf", isFolder: false },
        ]
      );
      assert.equal(liveDroppedRes, null, "Live Drive missing `slide.pdf` MUST REUPLOAD");

      // Legitimate Drive duplicate-suffix case: local has ONLY `slide.pdf`, Drive renamed it to `slide (1).pdf` -> SKIP
      const dirOnePdf = path.join(tempRoot, "repro40-single-pdf");
      fs.mkdirSync(dirOnePdf, { recursive: true });
      for (const name of ["slide.pdf", "main.py", "demo.png"]) {
        fs.writeFileSync(path.join(dirOnePdf, name), `single-content-${name}`, "utf8");
      }
      const digestOnePdf = computeStudentFolderContentDigest(dirOnePdf);
      const legitRenamedSkip = await runDirectVerify(
        dirOnePdf,
        digestOnePdf,
        [
          { id: "UploadZipSingle12345", name: "Nguyen_An_SPCK_B14_1216_083000.zip" },
          { id: "UploadPdfDriveDup123", name: "slide (1).pdf" },
        ],
        null
      );
      assert.equal(
        legitRenamedSkip?.skippedUnchanged,
        true,
        "Legitimate single `slide.pdf` renamed by Drive to `slide (1).pdf` MUST SKIP"
      );
    }
    console.log("  -> PASS [1] direct skip-verify.");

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
        return { newId };
      });

      await page.exposeFunction("mockOnTrash", async (dest: string, itemId: string, itemName: string) => {
        opts.entries[dest] = (opts.entries[dest] || []).filter((x) => x.id !== itemId);
        events.push(["trash", dest, itemName, itemId]);
      });

      await page.exposeFunction(
        "mockOnRename",
        async (dest: string, itemId: string, newName: string) => {
          const hit = (opts.entries[dest] || []).find((x) => x.id === itemId);
          if (hit) hit.name = newName;
          events.push(["rename", dest, itemId, newName]);
        }
      );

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
            <button hidden id="rename" role="menuitem">Rename</button>
            <button hidden id="trash" role="menuitem">Move to trash</button>
            <div role="dialog" hidden id="dialog">
              <button id="cancel">Cancel</button>
              <button id="confirmed">Move to trash</button>
            </div>
            <div role="dialog" hidden id="rename-dialog">
              <input type="text" id="rename-input" />
              <button id="rename-cancel">Cancel</button>
              <button id="rename-ok">OK</button>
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
                  $('rename').hidden = false;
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
                }
              };
              $('rename').onclick = () => {
                $('rename').hidden = true;
                $('trash').hidden = true;
                if (current) $('rename-input').value = current.innerText;
                $('rename-dialog').hidden = false;
              };
              $('rename-cancel').onclick = () => { $('rename-dialog').hidden = true; };
              $('rename-ok').onclick = async () => {
                $('rename-dialog').hidden = true;
                if (current) {
                  const nextName = $('rename-input').value;
                  await window.mockOnRename(dest, current.dataset.id, nextName);
                  current.innerText = nextName;
                  current = null;
                }
              };
              $('trash').onclick = () => { $('rename').hidden = true; $('trash').hidden = true; $('dialog').hidden = false; };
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
    // [2] Playwright Drive E2E for P2.1 · L03 (`slide.pdf` + `slide (1).pdf` 1-to-1)
    // =========================================================================
    console.log("\n[2] Kiểm tra Playwright E2E cho P2.1 · L03 (`slide.pdf` + `slide (1).pdf` 1-to-1)...");
    {
      const cid = "VT-C4K-JSA141";
      seedStudent(cid, {
        "slide.pdf": "%PDF-1.4 original slide deck",
        "slide (1).pdf": "%PDF-1.4 revised slide deck copy",
      });
      const PARENT = "ParentP21E2E123456789";
      const STU = "StuP21E2E123456789012";
      const SLOT = "SubP21E2E14_123456789";
      const entries: Record<string, MockDriveEntry[]> = {
        [PARENT]: [{ id: STU, name: "Nguyen An", kind: "folder" }],
        [STU]: [{ id: SLOT, name: "Buổi 14", kind: "folder" }],
        [SLOT]: [],
      };
      const mock = await createDriveMock({
        titles: { [PARENT]: cid, [STU]: "Nguyen An", [SLOT]: "Buổi 14" },
        entries,
      });

      // Turn 1: Clean upload of ZIP + both standalone PDFs
      const r1 = await runDriveUpload(cid, PARENT);
      assert.equal(r1.successCount, 1);
      assert.equal(r1.skippedUnchangedCount, 0);
      const meta1 = parseSpckSessionDriveUploadMeta(
        spckSessionRepo.findOne(cid, "A", 14)?.driveUploadMetaJson
      )!;
      assert.equal(meta1.version, 2);
      assert.equal(meta1.expectedUploadCount, 3);
      assert.equal(meta1.uploadedFiles.length, 3);

      // Turn 2: Unchanged -> skips cleanly
      const r2 = await runDriveUpload(cid, PARENT);
      assert.equal(r2.successCount, 1);
      assert.equal(r2.skippedUnchangedCount, 1);

      // Turn 3: Simulate legacy v2 receipt (no expectedUploadCount / no expectedStandaloneMediaNames)
      // tracking ONLY `[zip, slide (1).pdf]` AND live Drive missing `slide.pdf` while local stays UNCHANGED!
      const zip1 = meta1.uploadedFiles.find((f) => f.name.endsWith(".zip"))!;
      const slideCopy1 = meta1.uploadedFiles.find((f) => f.name === "slide (1).pdf")!;
      assert.ok(zip1 && slideCopy1);
      entries[SLOT] = entries[SLOT].filter((e) => e.id === zip1.id || e.id === slideCopy1.id);
      spckSessionRepo.updateDriveUploadMeta(
        cid,
        "A",
        14,
        JSON.stringify({
          version: 2,
          classId: meta1.classId,
          studentId: meta1.studentId,
          sessionNumber: 14,
          parentDriveFolderId: meta1.parentDriveFolderId,
          classDriveFolderId: meta1.classDriveFolderId,
          studentDriveFolderId: meta1.studentDriveFolderId,
          targetDriveFolderId: meta1.targetDriveFolderId,
          targetDriveFolderUrl: meta1.targetDriveFolderUrl,
          uploadedFileIds: [zip1.id, slideCopy1.id],
          uploadedFileNames: [zip1.name, slideCopy1.name],
          uploadedFiles: [zip1, slideCopy1],
          localFolderPath: meta1.localFolderPath,
          folderDigest: meta1.folderDigest,
          uploadMode: "zip_bundle",
          uploadedAt: meta1.uploadedAt,
        })
      );
      await mock.page.reload();

      const r3 = await runDriveUpload(cid, PARENT);
      assert.equal(r3.successCount, 1);
      assert.equal(
        r3.skippedUnchangedCount,
        0,
        "P2.1 E2E: legacy v2 receipt with only `slide (1).pdf` MUST NOT skip when local has both `slide.pdf` & `slide (1).pdf`"
      );
      assert.equal(r3.uploadedStudentsCount, 1);
      const meta3 = parseSpckSessionDriveUploadMeta(
        spckSessionRepo.findOne(cid, "A", 14)?.driveUploadMetaJson
      )!;
      assert.equal(meta3.uploadedFiles.length, 3);
      assert.ok(meta3.uploadedFiles.some((f) => f.name === "slide.pdf"));
      assert.ok(meta3.uploadedFiles.some((f) => f.name === "slide (1).pdf"));
      assert.ok(entries[SLOT].some((e) => e.name === "slide.pdf"));
      assert.ok(entries[SLOT].some((e) => e.name === "slide (1).pdf"));

      // Turn 4: Now complete & unchanged -> skips cleanly again
      const r4 = await runDriveUpload(cid, PARENT);
      assert.equal(r4.successCount, 1);
      assert.equal(r4.skippedUnchangedCount, 1);
      await mock.ctx.close();

      // [2b] Legitimate Drive duplicate-suffix E2E: local has ONLY `slide.pdf`,
      //      Drive & receipt hold `[zip, slide (1).pdf]` -> skips cleanly!
      const cidLegit = "VT-C4K-JSA141B";
      const { dir: dirLegit } = seedStudent(cidLegit, {
        "slide.pdf": "%PDF-1.4 sole local slide",
      });
      const PARENT_L = "ParentP21Legit1234567";
      const STU_L = "StuP21Legit1234567890";
      const SLOT_L = "SubP21Legit14_1234567";
      const digestLegit = computeStudentFolderContentDigest(dirLegit).digest;
      const entriesLegit: Record<string, MockDriveEntry[]> = {
        [PARENT_L]: [{ id: STU_L, name: "Nguyen An", kind: "folder" }],
        [STU_L]: [{ id: SLOT_L, name: "Buổi 14", kind: "folder" }],
        [SLOT_L]: [
          { id: "ZipLegit123456789012", name: "Nguyen_An_SPCK_B14_1216_083000.zip", kind: "file" },
          { id: "PdfLegitDup123456789", name: "slide (1).pdf", kind: "file" },
        ],
      };
      spckSessionRepo.updateDriveUploadMeta(
        cidLegit,
        "A",
        14,
        JSON.stringify({
          version: 2,
          classId: cidLegit,
          studentId: "A",
          sessionNumber: 14,
          parentDriveFolderId: PARENT_L,
          classDriveFolderId: PARENT_L,
          studentDriveFolderId: STU_L,
          targetDriveFolderId: SLOT_L,
          targetDriveFolderUrl: DRIVE_URL_PREFIX + SLOT_L,
          uploadedFileIds: ["ZipLegit123456789012", "PdfLegitDup123456789"],
          uploadedFileNames: ["Nguyen_An_SPCK_B14_1216_083000.zip", "slide (1).pdf"],
          uploadedFiles: [
            { id: "ZipLegit123456789012", name: "Nguyen_An_SPCK_B14_1216_083000.zip" },
            { id: "PdfLegitDup123456789", name: "slide (1).pdf" },
          ],
          localFolderPath: dirLegit,
          folderDigest: digestLegit,
          uploadMode: "zip_bundle",
          uploadedAt: "2026-12-16T00:00:00.000Z",
        })
      );
      const mockLegit = await createDriveMock({
        titles: { [PARENT_L]: cidLegit, [STU_L]: "Nguyen An", [SLOT_L]: "Buổi 14" },
        entries: entriesLegit,
      });
      const rLegit = await runDriveUpload(cidLegit, PARENT_L);
      assert.equal(rLegit.successCount, 1);
      assert.equal(
        rLegit.skippedUnchangedCount,
        1,
        "P2.1 E2E [2b]: legitimate Drive `(1)` rename for sole local `slide.pdf` MUST skip cleanly"
      );
      assert.equal(mockLegit.events.filter((e) => e[0] === "upload").length, 0);
      await mockLegit.ctx.close();
    }
    console.log("  -> PASS [2] P2.1 E2E.");

    // =========================================================================
    // [3] Section 4 L02 Combined Multi-ZIP + Live-Renamed + Foreign Playwright E2E
    // =========================================================================
    console.log(
      "\n[3] Kiểm tra Section 4 L02 combined E2E (v1 receipt chứa đồng thời 2 bot ZIP [1 đổi tên StudentBackup.zip, 1 giữ nguyên] + 1 ConcurrentPrivate.zip)..."
    );
    {
      const cid = "VT-C4K-JSA142";
      const { dir, fp } = seedStudent(cid);
      const PARENT = "ParentL02Comb12345678";
      const STU = "StuL02Comb12345678901";
      const SLOT = "SubL02Comb14_12345678";

      const BOT_UNTOUCHED_ID = "BotV1Untouched1234567";
      const BOT_RENAMED_ID = "BotV1Renamed123456789";
      const FOREIGN_PRIVATE_ID = "ForeignPrivV1_1234567";

      const entries: Record<string, MockDriveEntry[]> = {
        [PARENT]: [{ id: STU, name: "Nguyen An", kind: "folder" }],
        [STU]: [{ id: SLOT, name: "Buổi 14", kind: "folder" }],
        [SLOT]: [
          {
            id: BOT_UNTOUCHED_ID,
            name: "Nguyen_An_SPCK_B14_1210_150000.zip",
            kind: "file",
          },
          {
            id: BOT_RENAMED_ID,
            name: "StudentBackup.zip", // live-renamed from Nguyen_An_SPCK_B14_1209_140000.zip!
            kind: "file",
          },
          {
            id: FOREIGN_PRIVATE_ID,
            name: "ConcurrentPrivate.zip",
            kind: "file",
          },
        ],
      };

      // Legacy v1 receipt containing SIMULTANEOUSLY all 3 items!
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
          uploadedFileIds: [BOT_UNTOUCHED_ID, BOT_RENAMED_ID, FOREIGN_PRIVATE_ID],
          uploadedFileNames: [
            "Nguyen_An_SPCK_B14_1210_150000.zip",
            "Nguyen_An_SPCK_B14_1209_140000.zip",
            "ConcurrentPrivate.zip",
          ],
          uploadedFiles: [
            { id: BOT_UNTOUCHED_ID, name: "Nguyen_An_SPCK_B14_1210_150000.zip" },
            { id: BOT_RENAMED_ID, name: "Nguyen_An_SPCK_B14_1209_140000.zip" },
            { id: FOREIGN_PRIVATE_ID, name: "ConcurrentPrivate.zip" },
          ],
          localFolderPath: dir,
          folderDigest: "old-v1-combined-digest",
          uploadMode: "zip_bundle",
          uploadedAt: "2026-12-10T00:00:00.000Z",
        })
      );

      // Verify cleanup context unit invariants BEFORE Playwright run
      const combinedCtx = collectSessionDriveCleanupContext(cid, "A", 14, SLOT, "Nguyen An");
      assert.equal(combinedCtx.thisSessionReceiptVersion, 1);
      assert.equal(combinedCtx.thisSessionOwnedIds.size, 0);
      assert.equal(combinedCtx.thisSessionAmbiguousV1Ids?.has(BOT_UNTOUCHED_ID), true);
      assert.equal(combinedCtx.thisSessionAmbiguousV1Ids?.has(BOT_RENAMED_ID), true);
      for (const liveEntry of entries[SLOT]) {
        assert.equal(
          shouldTrashPreExistingDriveItemForSession(
            { id: liveEntry.id, name: liveEntry.name, isFolder: false },
            combinedCtx
          ),
          false,
          `L02 combined unit: item '${liveEntry.name}' (${liveEntry.id}) MUST be protected`
        );
      }

      const mock = await createDriveMock({
        titles: { [PARENT]: cid, [STU]: "Nguyen An", [SLOT]: "Buổi 14" },
        entries,
      });

      // Turn 1: Re-upload against combined legacy v1 receipt
      const r1 = await runDriveUpload(cid, PARENT);
      assert.equal(r1.successCount, 1, "L02 combined E2E: upload must succeed cleanly");
      assert.equal(r1.skippedUnchangedCount, 0);

      const trashesTurn1 = mock.events.filter((e) => e[0] === "trash");
      assert.equal(
        trashesTurn1.length,
        0,
        `L02 combined E2E: MUST trash 0 items across all 3 legacy/foreign files, got ${JSON.stringify(trashesTurn1)}`
      );

      // Confirm ALL 3 original items survive untouched on Drive
      assert.ok(
        entries[SLOT].some(
          (e) => e.id === BOT_UNTOUCHED_ID && e.name === "Nguyen_An_SPCK_B14_1210_150000.zip"
        ),
        "L02 combined E2E: untouched v1 bot ZIP MUST survive"
      );
      assert.ok(
        entries[SLOT].some((e) => e.id === BOT_RENAMED_ID && e.name === "StudentBackup.zip"),
        "L02 combined E2E: live-renamed StudentBackup.zip MUST survive"
      );
      assert.ok(
        entries[SLOT].some((e) => e.id === FOREIGN_PRIVATE_ID && e.name === "ConcurrentPrivate.zip"),
        "L02 combined E2E: foreign ConcurrentPrivate.zip MUST survive"
      );

      // Confirm receipt upgraded cleanly to version 2 tracking ONLY the fresh new bot ZIP
      const upgraded = parseSpckSessionDriveUploadMeta(
        spckSessionRepo.findOne(cid, "A", 14)?.driveUploadMetaJson
      )!;
      assert.ok(upgraded, "L02 combined E2E: upgraded receipt must exist");
      assert.equal(upgraded.version, 2, "L02 combined E2E: receipt MUST upgrade to version 2");
      assert.equal(upgraded.uploadedFiles.length, 1);
      const freshV2ZipId = upgraded.uploadedFiles[0].id;
      assert.ok(![BOT_UNTOUCHED_ID, BOT_RENAMED_ID, FOREIGN_PRIVATE_ID].includes(freshV2ZipId));
      assert.ok(entries[SLOT].some((e) => e.id === freshV2ZipId));
      assert.equal(entries[SLOT].length, 4, "Drive should hold 3 preserved items + 1 fresh v2 ZIP");

      // Turn 2 (unchanged): skips cleanly with 0 trashes
      const r2 = await runDriveUpload(cid, PARENT);
      assert.equal(r2.successCount, 1);
      assert.equal(r2.skippedUnchangedCount, 1);
      assert.equal(mock.events.filter((e) => e[0] === "trash").length, 0);

      // Turn 3 (modified): replaces ONLY the fresh v2 ZIP; all 3 legacy/foreign items STILL survive!
      fs.appendFileSync(fp, "\n# turn 3 edit after v2 upgrade", "utf8");
      const r3 = await runDriveUpload(cid, PARENT);
      assert.equal(r3.successCount, 1);
      assert.equal(r3.skippedUnchangedCount, 0);
      assert.deepEqual(
        mock.events.filter((e) => e[0] === "trash").map((e) => e[3]),
        [freshV2ZipId],
        "L02 combined E2E Turn 3: ONLY the v2 bot ZIP may be replaced; all 3 legacy/foreign items stay untouched"
      );
      assert.ok(entries[SLOT].some((e) => e.id === BOT_UNTOUCHED_ID));
      assert.ok(entries[SLOT].some((e) => e.id === BOT_RENAMED_ID && e.name === "StudentBackup.zip"));
      assert.ok(entries[SLOT].some((e) => e.id === FOREIGN_PRIVATE_ID && e.name === "ConcurrentPrivate.zip"));

      await mock.ctx.close();
    }
    console.log("  -> PASS [3] Section 4 L02 combined E2E.");

    assert.equal(
      unhandledRejections.length,
      0,
      `Unhandled rejections: ${JSON.stringify(unhandledRejections)}`
    );
    for (const [p, beforeSha] of PROTECTED_SHA_BEFORE.entries()) {
      assert.equal(sha256IfExists(p), beforeSha, `Real file mutated unexpectedly: ${p}`);
    }

    console.log("\n✅ TOÀN BỘ KIỂM THỬ AUDIT v3.9.41 DRIVE UPLOADER (P2.1 · L03 & L02 COMBINED) PASS 100%!");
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
  console.error("❌ TEST AUDIT v3.9.41 DRIVE FAILED:", err);
  process.exitCode = 1;
});
