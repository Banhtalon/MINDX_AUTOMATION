/**
 * MINDX AUTOMATION BOT — ISOLATED REGRESSION SUITE FOR AUDIT v3.9.36 (I14 & I15)
 * 100% hermetically isolated in `os.tmpdir()` — zero mutation of real `data/`, `temp_submissions/`,
 * `data/config/grading_rubrics.json`, or `next-env.d.ts`, and ZERO live network calls.
 *
 * Covers:
 *  - [I14] Late Drive thumbnail & late ambiguity re-resolution before fallback MindX logo
 *          (`src/lib/google-drive/spck-drive-thumbnails.ts`):
 *          * I14-01: `photo/initial` control (unique from start -> APPLIED_DRIVE)
 *          * I14-02: `photo/late` multi-student batch (B appears during A's post-download relist -> APPLIED_DRIVE)
 *          * I14-03: `photo/late-single` single-student batch (`studentIds: ['B']`, no prior A -> APPLIED_DRIVE)
 *          * I14-04: `photo/late-no-folder` initially empty `localFolderPath` + late photo -> folder created & APPLIED_DRIVE
 *          * I14-05: `photo/ambiguousInitial` control (2 photos from start -> SKIPPED, old thumb & draftVersion intact)
 *          * I14-06: `photo/ambiguous` multi-student & single-student late duplicate -> SKIPPED, old thumb & draftVersion intact
 *          * I14-07: `photo/late-then-ambiguous-during-download` -> FAILED, old thumb & draftVersion intact
 *          * I14-08: `photo/relist-error-fail-closed` (Drive list returns null on unmatched refresh) -> FAILED, old thumb intact
 *          * I14-09: `photo/stop-during-unmatched-relist` -> throws DriveThumbStoppedError, old thumb intact
 *          * I14-10: `photo/late-new-classmate-name-collision` -> live roster re-match catches collision -> SKIPPED
 *          * I14-11: `photo/missing` control (genuinely absent even on live refresh -> FALLBACK_MINDX_LOGO)
 *          * I14-12: `photo/direct-empty-then-late` (custom direct folder initially [] then late photo -> APPLIED_DRIVE)
 *  - [I15] Demo Sheet safe trash selection & unconditional finalize folder-title verification
 *          (`src/lib/playwright/spck-demo-sheet.ts`):
 *          * I15-01: `demo/control` & `demo/deleteControl` positive controls (tossed=[oldId], 1 SUCCESS)
 *          * I15-02: `demo/failSelection` (both right-click & left-click fail -> 0 Delete, 0 tossed, 0 SUCCESS, WARN + error)
 *          * I15-03: `demo/failRightClick-staleMenu` (right-click fails with stale visible trash menu -> 0 clicks, 0 Delete, 0 tossed)
 *          * I15-04: `demo/foreignInitially`, `demo/titleDrift`, `demo/driftNoOld`, `demo/driftAfterTrash`,
 *                    `demo/driftNoOld-nonClassTitle`, `demo/driftNoOld-urlChange` -> 0 SUCCESS + [Wrong Class Drive Folder]
 *          * I15-05: Real Chromium DOM `aria-selected` verification (`dom-unselected-click`, `dom-multiselect-conflict`,
 *                    `dom-no-aria-selected`, `dom-shift-before-delete`, `dom-valid-delete-self`, `dom-valid-delete-row-ancestor`)
 */

import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import AdmZip from "adm-zip";
import { chromium, type Browser } from "playwright";

const ROOT = process.cwd();

function sha256FileIfExists(p: string): string | null {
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
  PROTECTED_REAL_FILES.map((p) => [p, sha256FileIfExists(p)])
);

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-audit-v3936-thumbs-demo-"));
const tempConfigDir = path.join(tempRoot, "config");
const tempSpckRoot = path.join(tempRoot, "spck_root");
const tempRoleDir = path.join(tempRoot, "role-state");

fs.mkdirSync(path.join(tempConfigDir, "demo-sheet-templates"), { recursive: true });
fs.mkdirSync(tempSpckRoot, { recursive: true });
fs.mkdirSync(tempRoleDir, { recursive: true });

const PNG_A = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
  "base64"
);
const PNG_B = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgmNYAAAGwARcOGPiJAAAAAElFTkSuQmCC",
  "base64"
);
const defaultLogoPath = path.join(tempConfigDir, "default-spck-thumbnail.png");
fs.copyFileSync(
  path.join(ROOT, "data", "config", "default-spck-thumbnail.png"),
  defaultLogoPath
);
fs.copyFileSync(
  path.join(ROOT, "data", "config", "demo-sheet-templates", "CSI.xlsx"),
  path.join(tempConfigDir, "demo-sheet-templates", "CSI.xlsx")
);
fs.writeFileSync(path.join(tempRoot, "running_classes.json"), "[]\n", "utf8");
fs.writeFileSync(path.join(tempConfigDir, "lms_class_ids.json"), "{}\n", "utf8");

process.env.MINDX_DB_PATH = path.join(tempRoot, "audit_v3936_thumbs_demo.db");
process.env.MINDX_CONFIG_DIR = tempConfigDir;
process.env.MINDX_RUNNING_CLASSES_PATH = path.join(tempRoot, "running_classes.json");
process.env.MINDX_LMS_CLASS_IDS_PATH = path.join(tempConfigDir, "lms_class_ids.json");
process.env.MINDX_ROLE_STATE_DIR = tempRoleDir;
process.env.ALLOWED_LOCAL_DIRS = tempRoot;
process.env.MINDX_ALLOWED_EXTRA_PATHS = tempRoot;
process.env.MINDX_DISABLE_PORTAL_TUNNEL = "1";
process.env.MINDX_DISABLE_BROWSER_EXPORT_FALLBACK = "1";
process.env.GEMINI_API_KEY = "AIzaDummyTestKeyV3936ThumbsDemo_NeverLive";

const origFetch = globalThis.fetch;
globalThis.fetch = (async () => {
  throw new Error("Network not allowed in isolated test-audit-v3936-thumbs-demo.ts");
}) as typeof fetch;

async function main() {
  const unhandledRejections: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandledRejections.push(reason);
  process.on("unhandledRejection", onUnhandled);

  const { closeDb, getDb, spckSessionRepo, spckUploadRepo, studentRepo } = await import(
    "../src/lib/db/sqlite"
  );
  const {
    DEFAULT_SPCK_STUDENT_THUMBNAIL_FOLDER_ID: ROOT_PHOTO_ID,
    syncClassStudentThumbnailsFromGoogleDrive,
  } = await import("../src/lib/google-drive/spck-drive-thumbnails");
  const {
    createAndUploadClassDemoSheetToDrive,
    getDemoSheetTitleForClass,
  } = await import("../src/lib/playwright/spck-demo-sheet");
  const { taskQueue } = await import("../src/lib/queue/task-queue");

  let browser: Browser | null = null;

  try {
    console.log("🚀 BẮT ĐẦU KIỂM THỬ CÔ LẬP AUDIT v3.9.36 (I14 PHOTO SYNC & I15 DEMO SHEET)");
    console.log("   Thư mục cô lập:", tempRoot);
    const db = getDb();

    // =========================================================================
    // PART A: [I14] Late Drive Thumbnail & Late Ambiguity Live Re-Resolution
    // =========================================================================
    console.log("\n[I14] Kiểm tra làm mới danh sách Drive sống trước khi thay bằng Logo MindX...");

    const makeFile = (id: string, name: string) => ({ id, name: `${name}.png`, isFolder: false });

    const seedPhotoClass = (cid: string, opts?: { bHasFolder?: boolean }) => {
      const bHasFolder = opts?.bHasFolder !== false;
      const prevB = path.join(tempRoot, cid, "B", "_spck_owner_uploads", "thumb_gdrive_OLD.png");
      for (const [sid, fullName] of [
        ["A", "Nguyen An"],
        ["B", "Tran Binh"],
      ] as const) {
        const dir = sid === "B" && !bHasFolder ? "" : path.join(tempRoot, cid, sid);
        if (dir) {
          fs.mkdirSync(path.join(dir, "_spck_owner_uploads"), { recursive: true });
        }
        studentRepo.upsert({ classId: cid, studentId: sid, fullName, isActive: 1 });
        const thumb = sid === "A" || !bHasFolder ? defaultLogoPath : prevB;
        if (sid === "B" && bHasFolder) {
          fs.writeFileSync(prevB, PNG_B);
        }
        db.prepare(
          "INSERT INTO spck_uploads(classId,studentId,localFolderPath,thumbnailPath,isConfirmedByTeacher) VALUES(?,?,?,?,1)"
        ).run(cid, sid, dir, thumb);
        db.prepare(
          "INSERT INTO spck_session_submissions(classId,studentId,sessionNumber,localFolderPath,thumbnailPath,isConfirmedByTeacher,draftStatus,draftVersion,isDraftInitialized) VALUES (?,?,14,?,?,1,'WAITING_APPROVAL',4,1)"
        ).run(cid, sid, dir, thumb);
      }
      return { prevB };
    };

    // I14-01, I14-02, I14-05, I14-06, I14-11: exact photo35.cjs matrix
    for (const [idx, mode] of (
      ["initial", "late", "ambiguousInitial", "ambiguous", "missing"] as const
    ).entries()) {
      const cid = `VT-C4K-GI${700 + idx}`;
      const { prevB } = seedPhotoClass(cid);
      const lists: string[][] = [];
      const downloads: string[] = [];
      const res = await syncClassStudentThumbnailsFromGoogleDrive({
        classId: cid,
        sessionNumber: 14,
        forceRedownload: true,
        _testDriveProvider: {
          listFolder: async (fid) => {
            if (fid === ROOT_PHOTO_ID) {
              return [{ id: `CLASSDIR_${idx}`, name: cid, isFolder: true }];
            }
            const images = [makeFile("A1", "Nguyen An")];
            if (mode === "initial" || (mode === "late" && lists.length > 0)) {
              images.push(makeFile("B1", "Tran Binh"));
            }
            if (mode === "ambiguousInitial" || (mode === "ambiguous" && lists.length > 0)) {
              images.push(makeFile("B1", "Tran Binh"), makeFile("B2", "Tran Binh"));
            }
            lists.push(images.map((x) => x.name));
            return images;
          },
          downloadFile: async (fid) => {
            downloads.push(fid);
            return PNG_A;
          },
        },
      });
      const bItem = res.results.find((r) => r.studentId === "B")!;
      const bSess = spckSessionRepo.findOne(cid, "B", 14)!;
      const bShared = spckUploadRepo.findOne(cid, "B")!;
      if (mode === "initial" || mode === "late") {
        assert.equal(bItem.status, "APPLIED_DRIVE", `[I14:${mode}] B must apply late/initial Drive photo`);
        assert.equal(path.basename(bSess.thumbnailPath || ""), "thumb_gdrive_B1.png");
        assert.equal(path.basename(bShared.thumbnailPath || ""), "thumb_gdrive_B1.png");
        assert.equal(bSess.draftVersion, 5);
        assert.ok(downloads.includes("B1"));
      } else if (mode === "ambiguousInitial" || mode === "ambiguous") {
        assert.equal(bItem.status, "SKIPPED", `[I14:${mode}] B must SKIP on ambiguity`);
        assert.equal(path.basename(bSess.thumbnailPath || ""), "thumb_gdrive_OLD.png");
        assert.equal(path.basename(bShared.thumbnailPath || ""), "thumb_gdrive_OLD.png");
        assert.equal(bSess.draftVersion, 4);
        assert.equal(fs.existsSync(prevB), true, `[I14:${mode}] OLD thumb file must remain on disk`);
        assert.equal(downloads.includes("B1"), false);
      } else {
        assert.equal(bItem.status, "FALLBACK_MINDX_LOGO", "[I14:missing] genuinely missing photo falls back to logo");
        assert.equal(path.basename(bSess.thumbnailPath || ""), "default-spck-thumbnail.png");
        assert.equal(bSess.draftVersion, 5);
      }
    }

    // I14-03 & I14-06 (single-student batch: studentIds=['B'], no student A ahead of B!)
    for (const singleMode of ["late-single", "ambiguous-single"] as const) {
      const cid = singleMode === "late-single" ? "VT-C4K-GI710" : "VT-C4K-GI711";
      const { prevB } = seedPhotoClass(cid);
      let classListCalls = 0;
      const res = await syncClassStudentThumbnailsFromGoogleDrive({
        classId: cid,
        studentIds: ["B"],
        sessionNumber: 14,
        forceRedownload: true,
        _testDriveProvider: {
          listFolder: async (fid) => {
            if (fid === ROOT_PHOTO_ID) {
              return [{ id: `CLASSDIR_${singleMode}`, name: cid, isFolder: true }];
            }
            classListCalls++;
            if (classListCalls === 1) return [makeFile("A1", "Nguyen An")];
            return singleMode === "late-single"
              ? [makeFile("A1", "Nguyen An"), makeFile("B1", "Tran Binh")]
              : [makeFile("A1", "Nguyen An"), makeFile("B1", "Tran Binh"), makeFile("B2", "Tran Binh")];
          },
          downloadFile: async () => PNG_A,
        },
      });
      const bItem = res.results.find((r) => r.studentId === "B")!;
      const bSess = spckSessionRepo.findOne(cid, "B", 14)!;
      if (singleMode === "late-single") {
        assert.equal(bItem.status, "APPLIED_DRIVE");
        assert.equal(path.basename(bSess.thumbnailPath || ""), "thumb_gdrive_B1.png");
        assert.equal(bSess.draftVersion, 5);
      } else {
        assert.equal(bItem.status, "SKIPPED");
        assert.equal(path.basename(bSess.thumbnailPath || ""), "thumb_gdrive_OLD.png");
        assert.equal(bSess.draftVersion, 4);
        assert.equal(fs.existsSync(prevB), true);
      }
    }

    // I14-04: Unmatched student with empty localFolderPath initially + late photo -> folder created & APPLIED_DRIVE
    {
      const cid = "VT-C4K-GI712";
      seedPhotoClass(cid, { bHasFolder: false });
      const origCwd = process.cwd();
      const fakeCwd = path.join(tempRoot, "fake-cwd-i1404");
      fs.mkdirSync(fakeCwd, { recursive: true });
      process.chdir(fakeCwd);
      try {
        let listCalls = 0;
        const res = await syncClassStudentThumbnailsFromGoogleDrive({
          classId: cid,
          studentIds: ["B"],
          sessionNumber: 14,
          forceRedownload: true,
          _testDriveProvider: {
            listFolder: async (fid) => {
              if (fid === ROOT_PHOTO_ID) return [{ id: "CLASSDIR_NOFOLDER", name: cid, isFolder: true }];
              listCalls++;
              return listCalls === 1
                ? [makeFile("A1", "Nguyen An")]
                : [makeFile("A1", "Nguyen An"), makeFile("B1", "Tran Binh")];
            },
            downloadFile: async () => PNG_A,
          },
        });
        const bItem = res.results.find((r) => r.studentId === "B")!;
        assert.equal(bItem.status, "APPLIED_DRIVE");
        assert.equal(path.basename(bItem.thumbnailPath), "thumb_gdrive_B1.png");
        assert.equal(fs.existsSync(bItem.thumbnailPath), true);
      } finally {
        process.chdir(origCwd);
      }
    }

    // I14-07: Late unique photo discovered, then duplicated DURING download -> FAILED, old thumb intact
    {
      const cid = "VT-C4K-GI713";
      const { prevB } = seedPhotoClass(cid);
      let listCalls = 0;
      let bDownloaded = false;
      const res = await syncClassStudentThumbnailsFromGoogleDrive({
        classId: cid,
        studentIds: ["B"],
        sessionNumber: 14,
        forceRedownload: true,
        _testDriveProvider: {
          listFolder: async (fid) => {
            if (fid === ROOT_PHOTO_ID) return [{ id: "CLASSDIR_LATEDUP", name: cid, isFolder: true }];
            listCalls++;
            if (listCalls === 1) return [makeFile("A1", "Nguyen An")];
            if (!bDownloaded) return [makeFile("A1", "Nguyen An"), makeFile("B1", "Tran Binh")];
            return [
              makeFile("A1", "Nguyen An"),
              makeFile("B1", "Tran Binh"),
              makeFile("B2", "Tran Binh"),
            ];
          },
          downloadFile: async () => {
            bDownloaded = true;
            return PNG_A;
          },
        },
      });
      const bItem = res.results.find((r) => r.studentId === "B")!;
      const bSess = spckSessionRepo.findOne(cid, "B", 14)!;
      assert.equal(bItem.status, "FAILED");
      assert.equal(path.basename(bSess.thumbnailPath || ""), "thumb_gdrive_OLD.png");
      assert.equal(bSess.draftVersion, 4);
      assert.equal(fs.existsSync(prevB), true);
    }

    // I14-08: Fail-closed when unmatched pre-fallback live Drive re-list returns null/errors
    {
      const cid = "VT-C4K-GI714";
      const { prevB } = seedPhotoClass(cid);
      let listCalls = 0;
      const res = await syncClassStudentThumbnailsFromGoogleDrive({
        classId: cid,
        studentIds: ["B"],
        sessionNumber: 14,
        forceRedownload: true,
        _testDriveProvider: {
          listFolder: async (fid) => {
            if (fid === ROOT_PHOTO_ID) return [{ id: "CLASSDIR_ERR", name: cid, isFolder: true }];
            listCalls++;
            if (listCalls === 1) return [makeFile("A1", "Nguyen An")];
            return null;
          },
          downloadFile: async () => PNG_A,
        },
      });
      const bItem = res.results.find((r) => r.studentId === "B")!;
      const bSess = spckSessionRepo.findOne(cid, "B", 14)!;
      assert.equal(bItem.status, "FAILED", "[I14-08] Relist error must fail closed instead of logo fallback");
      assert.equal(path.basename(bSess.thumbnailPath || ""), "thumb_gdrive_OLD.png");
      assert.equal(bSess.draftVersion, 4);
      assert.equal(fs.existsSync(prevB), true);
    }

    // I14-09: Stop Bot + Resume fired during unmatched pre-fallback live re-list throws DriveThumbStoppedError
    {
      const cid = "VT-C4K-GI715";
      const { prevB } = seedPhotoClass(cid);
      let listCalls = 0;
      let caught = "";
      try {
        await syncClassStudentThumbnailsFromGoogleDrive({
          classId: cid,
          studentIds: ["B"],
          sessionNumber: 14,
          forceRedownload: true,
          _testDriveProvider: {
            listFolder: async (fid) => {
              if (fid === ROOT_PHOTO_ID) return [{ id: "CLASSDIR_STOP", name: cid, isFolder: true }];
              listCalls++;
              if (listCalls === 2) {
                taskQueue.stopQueue();
                await new Promise((r) => setTimeout(r, 10));
                taskQueue.resumeQueue();
              }
              return [makeFile("A1", "Nguyen An")];
            },
            downloadFile: async () => PNG_A,
          },
        });
      } catch (err) {
        caught = err instanceof Error ? err.message : String(err);
      } finally {
        if (taskQueue.getStatus().isStopped) taskQueue.resumeQueue();
      }
      assert.ok(/Stop Bot/i.test(caught), `[I14-09] Expected Stop Bot error, got '${caught}'`);
      assert.equal(spckSessionRepo.findOne(cid, "B", 14)?.draftVersion, 4);
      assert.equal(fs.existsSync(prevB), true);
    }

    // I14-10: New same-name classmate added mid-batch + late photo -> live roster catches collision -> SKIPPED
    {
      const cid = "VT-C4K-GI716";
      const { prevB } = seedPhotoClass(cid);
      let listCalls = 0;
      const res = await syncClassStudentThumbnailsFromGoogleDrive({
        classId: cid,
        sessionNumber: 14,
        forceRedownload: true,
        _testDriveProvider: {
          listFolder: async (fid) => {
            if (fid === ROOT_PHOTO_ID) return [{ id: "CLASSDIR_ROSTER", name: cid, isFolder: true }];
            listCalls++;
            if (listCalls === 1) return [makeFile("A1", "Nguyen An")];
            return [makeFile("A1", "Nguyen An"), makeFile("B1", "Tran Binh")];
          },
          downloadFile: async (fid) => {
            if (fid === "A1") {
              studentRepo.upsert({
                classId: cid,
                studentId: "C",
                fullName: "Tran Binh",
                isActive: 1,
              });
            }
            return PNG_A;
          },
        },
      });
      const bItem = res.results.find((r) => r.studentId === "B")!;
      const bSess = spckSessionRepo.findOne(cid, "B", 14)!;
      assert.equal(bItem.status, "SKIPPED");
      assert.equal(path.basename(bSess.thumbnailPath || ""), "thumb_gdrive_OLD.png");
      assert.equal(bSess.draftVersion, 4);
      assert.equal(fs.existsSync(prevB), true);
    }

    // I14-12: Direct custom folder initially empty [], then late unique photo appears -> APPLIED_DRIVE
    {
      const cid = "VT-C4K-GI717";
      seedPhotoClass(cid);
      let directCalls = 0;
      const res = await syncClassStudentThumbnailsFromGoogleDrive({
        classId: cid,
        driveFolderUrl: "https://drive.google.com/drive/folders/1DIRECT_EMPTY_LATE_01",
        studentIds: ["B"],
        sessionNumber: 14,
        forceRedownload: true,
        _testDriveProvider: {
          listFolder: async (fid) => {
            assert.equal(fid, "1DIRECT_EMPTY_LATE_01");
            directCalls++;
            return directCalls === 1 ? [] : [makeFile("B1", "Tran Binh")];
          },
          downloadFile: async () => PNG_A,
        },
      });
      const bItem = res.results.find((r) => r.studentId === "B")!;
      assert.equal(bItem.status, "APPLIED_DRIVE");
      assert.equal(path.basename(bItem.thumbnailPath), "thumb_gdrive_B1.png");
    }

    console.log("  -> PASS [I14] (12/12 late photo, ambiguity, single-student, fail-closed, Stop Bot & direct-folder scenarios).");

    // =========================================================================
    // PART B: [I15] Demo Sheet Safe Selection & Finalize Folder-Title Verification
    // =========================================================================
    console.log("\n[I15] Kiểm tra chặn phím Delete mù sau chọn lỗi & kiểm tiêu đề thư mục cuối kể cả khi không có bản cũ...");

    const base = "http://127.0.0.1:1";
    const oldId = "old_sheet_39360000000001";
    const newId = "new_sheet_39360000000001";
    const noteId = "personal_grades_393600001";

    type SyntheticDemoMode =
      | "control"
      | "deleteControl"
      | "failSelection"
      | "failRightClick-staleMenu"
      | "foreignInitially"
      | "titleDrift"
      | "driftNoOld"
      | "driftAfterTrash"
      | "driftNoOld-nonClassTitle"
      | "driftNoOld-urlChange";

    const runSyntheticDemoScenario = async (mode: SyntheticDemoMode, idx: number) => {
      const classId = `VT-C4K-CSI${210 + idx}`;
      const title = getDemoSheetTitleForClass(classId);
      const rootDir = path.join(tempSpckRoot, classId);
      const folder = path.join(rootDir, "Student One");
      const file = path.join(folder, "project.py");
      fs.mkdirSync(folder, { recursive: true });
      fs.writeFileSync(file, "def run():\n    return 'V3936'\n", "utf8");

      studentRepo.upsert({ classId, studentId: "A", fullName: "Student One", isActive: 1 });
      db.prepare(
        "INSERT INTO spck_uploads(classId,studentId,localFolderPath,isConfirmedByTeacher,attachmentsJson) VALUES (?,'A',?,1,?)"
      ).run(classId, folder, JSON.stringify([file]));
      db.prepare(
        "INSERT INTO spck_session_submissions(classId,studentId,sessionNumber,localFolderPath,isConfirmedByTeacher,draftStatus,draftVersion) VALUES (?,'A',14,?,1,'WAITING_APPROVAL',4)"
      ).run(classId, folder);

      const useDeleteFallback = mode === "deleteControl" || mode === "failSelection";
      const hasOldSheet =
        mode !== "driftNoOld" &&
        mode !== "driftNoOld-nonClassTitle" &&
        mode !== "driftNoOld-urlChange";

      let url = "";
      let onPopup: ((p: any) => void) | null = null;
      let typed = "";
      let tabs: string[] = [];
      let loaded = false;
      let selected = noteId;
      const tossed: string[] = [];
      const events: string[] = [];

      const locator = (sel: string): any => ({
        first() {
          return this;
        },
        last() {
          return this;
        },
        filter() {
          return this;
        },
        locator,
        waitFor: async () => {},
        count: async () => 1,
        evaluate: async () => "",
        isVisible: async () => {
          if (useDeleteFallback && sel.startsWith('[role="menuitem"]') && sel.includes("Move to trash")) {
            return false;
          }
          if (sel.startsWith('[role="dialog"] button:has-text') && sel.includes("Move to trash")) {
            return false;
          }
          return true;
        },
        inputValue: async () => typed,
        fill: async (s: string) => {
          typed = s;
        },
        press: async () => {},
        selectOption: async () => {},
        click: async () => {
          if (sel.includes("Google Sheets") && onPopup) {
            onPopup(sheetPage);
          }
          const m = sel.match(/data-id="([^"]+)"/);
          if (sel.includes("data-target") && m) {
            if (mode === "failSelection" || mode === "failRightClick-staleMenu") {
              events.push(`click.failed,selection=${selected}`);
              throw new Error("Row click timed out on overlay");
            }
            selected = m[1];
            events.push(`select:${selected}`);
          }
          if (sel.startsWith('[role="menuitem"]') && sel.includes("Move to trash")) {
            tossed.push(selected);
            events.push(`trash:${selected}`);
          }
        },
        setInputFiles: async ([payload]: any[]) => {
          const xml = new AdmZip(payload.buffer)
            .getEntry("xl/workbook.xml")!
            .getData()
            .toString("utf8");
          tabs = Array.from(xml.matchAll(/<sheet\b[^>]*?\bname="([^"]+)"/gi)).map((m) =>
            m[1].trim()
          );
        },
      });

      const sheetPage = {
        locator,
        url: () => `${base}/spreadsheets/d/${newId}/edit`,
        frames: () => [],
        close: async () => {},
        waitForTimeout: async () => {},
        waitForLoadState: async () => {},
        evaluate: async (fn: any) =>
          String(fn).includes("hasXlsxBadge") ? { tabs, hasXlsxBadge: false } : "settled",
      };

      const drivePage = {
        goto: async (to: string) => {
          url = to;
        },
        title: async () => {
          if (mode === "driftNoOld-nonClassTitle" && loaded) {
            return "Teacher Personal Folder - Google Drive";
          }
          const wrong =
            mode === "foreignInitially" ||
            ((mode === "titleDrift" || mode === "driftNoOld") && loaded) ||
            (mode === "driftAfterTrash" && tossed.includes(oldId));
          return `${classId}${wrong ? "0" : ""} - Google Drive`;
        },
        url: () =>
          mode === "driftNoOld-urlChange" && loaded
            ? `${base}/drive/folders/OTHER_CLASS_FOLDER_999999`
            : url,
        locator,
        keyboard: {
          press: async (key: string) => {
            events.push(`key:${key}`);
            if (key === "Delete") {
              tossed.push(selected);
              events.push(`trash:${selected}`);
            }
          },
        },
        context: () => ({
          on: (_e: string, fn: any) => {
            onPopup = fn;
          },
          off: () => {},
        }),
        waitForTimeout: async () => {},
        reload: async () => {
          loaded = true;
        },
        evaluate: async (fn: any) => {
          if (typeof fn === "string") return;
          const ids = [noteId, ...(hasOldSheet ? [oldId] : []), ...(loaded ? [newId] : [])];
          return ids
            .filter((id) => !tossed.includes(id))
            .map((id) => ({
              id,
              name: id === noteId ? "Teacher notes" : title,
              isGoogleSheet: true,
              isFolder: false,
              isExcelFile: false,
            }));
        },
      };

      let err: any = null;
      try {
        await createAndUploadClassDemoSheetToDrive({
          classId,
          localClassFolderPath: rootDir,
          driveFolderUrl: "https://drive.google.com/drive/folders/MOCK_CLASS_FOLDER_393600001",
          enableAiPreScore: false,
          _testHarness: { page: drivePage as any, driveBaseUrl: base, sheetsBaseUrl: base },
        });
      } catch (e) {
        err = e;
      }

      const successes = (
        db
          .prepare(
            "SELECT COUNT(*) AS n FROM job_logs WHERE jobType='SPCK_DEMO_SHEET' AND classId=? AND level='SUCCESS'"
          )
          .get(classId) as { n: number }
      ).n;
      const warns = db
        .prepare(
          "SELECT message FROM job_logs WHERE jobType='SPCK_DEMO_SHEET' AND classId=? AND level='WARN'"
        )
        .all(classId) as Array<{ message: string }>;

      return { mode, events, tossed, successes, warns, err };
    };

    // I15-01 controls
    for (const ctrl of ["control", "deleteControl"] as const) {
      const r = await runSyntheticDemoScenario(ctrl, ctrl === "control" ? 1 : 2);
      assert.ifError(r.err);
      assert.deepEqual(r.tossed, [oldId], `[I15:${ctrl}] must trash only oldId`);
      assert.equal(r.successes, 1, `[I15:${ctrl}] must log 1 SUCCESS`);
    }

    // I15-02 & I15-03 failed selection / stale menu
    for (const [i, failMode] of (["failSelection", "failRightClick-staleMenu"] as const).entries()) {
      const r = await runSyntheticDemoScenario(failMode, 3 + i);
      assert.equal(r.events.includes("key:Delete"), false, `[I15:${failMode}] 0 Delete presses allowed!`);
      assert.deepEqual(r.tossed, [], `[I15:${failMode}] 0 files tossed (noteId must stay intact)!`);
      assert.equal(r.successes, 0, `[I15:${failMode}] 0 SUCCESS logs allowed!`);
      assert.ok(r.warns.length >= 1, `[I15:${failMode}] must log WARN`);
      assert.ok(
        r.err && /Drive Cleanup Selection Failed/i.test(String(r.err.message)),
        `[I15:${failMode}] must throw Drive Cleanup Selection Failed, got ${r.err?.message}`
      );
    }

    // I15-04 folder title / URL drift scenarios (including 0 pre-existing old sheets!)
    const driftModes: SyntheticDemoMode[] = [
      "foreignInitially",
      "titleDrift",
      "driftNoOld",
      "driftAfterTrash",
      "driftNoOld-nonClassTitle",
      "driftNoOld-urlChange",
    ];
    for (const [i, dMode] of driftModes.entries()) {
      const r = await runSyntheticDemoScenario(dMode, 10 + i);
      assert.equal(r.successes, 0, `[I15:${dMode}] 0 SUCCESS logs allowed!`);
      assert.ok(
        r.err && /Wrong Class Drive Folder/i.test(String(r.err.message)),
        `[I15:${dMode}] must throw Wrong Class Drive Folder, got ${r.err?.message}`
      );
      if (dMode !== "driftAfterTrash") {
        assert.deepEqual(r.tossed, [], `[I15:${dMode}] must trash 0 files`);
      }
    }

    // I15-05: Real Chromium DOM aria-selected verification on Delete fallback path!
    console.log("  -> Đang chạy kiểm chứng real Chromium DOM aria-selected (6 biến thể)...");
    browser = await chromium.launch({ headless: true });

    type DomSelectionMode =
      | "dom-unselected-click"
      | "dom-multiselect-conflict"
      | "dom-no-aria-selected"
      | "dom-shift-before-delete"
      | "dom-valid-delete-self"
      | "dom-valid-delete-row-ancestor";

    const runRealDomSelectionScenario = async (mode: DomSelectionMode, idx: number) => {
      const classId = `VT-C4K-CSI${250 + idx}`;
      const title = getDemoSheetTitleForClass(classId);
      const rootDir = path.join(tempSpckRoot, classId);
      const folder = path.join(rootDir, "Student One");
      const file = path.join(folder, "project.py");
      fs.mkdirSync(folder, { recursive: true });
      fs.writeFileSync(file, "def run():\n    return 'V3936-DOM'\n", "utf8");

      studentRepo.upsert({ classId, studentId: "A", fullName: "Student One", isActive: 1 });
      db.prepare(
        "INSERT INTO spck_uploads(classId,studentId,localFolderPath,isConfirmedByTeacher,attachmentsJson) VALUES (?,'A',?,1,?)"
      ).run(classId, folder, JSON.stringify([file]));
      db.prepare(
        "INSERT INTO spck_session_submissions(classId,studentId,sessionNumber,localFolderPath,isConfirmedByTeacher,draftStatus,draftVersion) VALUES (?,'A',14,?,1,'WAITING_APPROVAL',4)"
      ).run(classId, folder);

      const domPage = await browser!.newPage();
      await domPage.route("**/*", (route) => route.abort());

      const renderDom = async (showNew: boolean, trashedIds: string[]) => {
        const useRowAncestor = mode === "dom-valid-delete-row-ancestor";
        const rows = [
          { id: noteId, name: "Teacher notes", sel: true },
          ...(trashedIds.includes(oldId) ? [] : [{ id: oldId, name: title, sel: false }]),
          ...(showNew && !trashedIds.includes(newId)
            ? [{ id: newId, name: title, sel: false }]
            : []),
        ];
        const rowsHtml = rows
          .map((r) =>
            useRowAncestor
              ? `<div role="row" aria-selected="${r.sel ? "true" : "false"}"><div data-target="doc" data-id="${r.id}" data-type="file" data-mime-type="application/vnd.google-apps.spreadsheet">${r.name}</div></div>`
              : `<div data-target="doc" data-id="${r.id}" data-type="file" data-mime-type="application/vnd.google-apps.spreadsheet" aria-selected="${r.sel ? "true" : "false"}">${r.name}</div>`
          )
          .join("\n");
        await domPage.setContent(`
          <html>
            <head><title>${classId} - Google Drive</title></head>
            <body>
              <main role="main">${rowsHtml}</main>
              <script>
                window.__mode = ${JSON.stringify(mode)};
                window.__oldId = ${JSON.stringify(oldId)};
                window.__noteId = ${JSON.stringify(noteId)};
                document.querySelectorAll('[data-target="doc"]').forEach((el) => {
                  el.addEventListener('click', () => {
                    const id = el.getAttribute('data-id');
                    const m = window.__mode;
                    if (m === 'dom-unselected-click') {
                      // Click swallowed by overlay: noteId stays aria-selected="true", oldId stays false
                      return;
                    }
                    if (m === 'dom-no-aria-selected') {
                      document.querySelectorAll('[aria-selected]').forEach((n) => n.setAttribute('aria-selected', 'false'));
                      return;
                    }
                    if (m === 'dom-multiselect-conflict') {
                      // Both noteId AND oldId selected simultaneously!
                      el.setAttribute('aria-selected', 'true');
                      return;
                    }
                    if (m === 'dom-valid-delete-row-ancestor') {
                      document.querySelectorAll('[role="row"]').forEach((r) => r.setAttribute('aria-selected', 'false'));
                      const rowEl = el.closest('[role="row"]');
                      if (rowEl) rowEl.setAttribute('aria-selected', 'true');
                      return;
                    }
                    // dom-valid-delete-self & dom-shift-before-delete: select target cleanly
                    document.querySelectorAll('[data-target="doc"]').forEach((n) => n.setAttribute('aria-selected', 'false'));
                    el.setAttribute('aria-selected', 'true');
                  });
                });
              </script>
            </body>
          </html>
        `);
      };

      let url = "";
      let onPopup: ((p: any) => void) | null = null;
      let typed = "";
      let tabs: string[] = [];
      let loaded = false;
      let shiftTriggered = false;
      const tossed: string[] = [];
      const events: string[] = [];

      await renderDom(false, []);

      const stubLocator = (sel: string): any => ({
        first() {
          return this;
        },
        last() {
          return this;
        },
        filter() {
          return this;
        },
        locator: stubLocator,
        waitFor: async () => {},
        count: async () => 1,
        evaluate: async () => "",
        isVisible: async () => {
          if (sel.startsWith('[role="menuitem"]') && sel.includes("Move to trash")) return false;
          if (sel.startsWith('[role="dialog"] button:has-text') && sel.includes("Move to trash")) return false;
          return true;
        },
        inputValue: async () => typed,
        fill: async (s: string) => {
          typed = s;
        },
        press: async () => {},
        selectOption: async () => {},
        click: async () => {
          if (sel.includes("Google Sheets") && onPopup) onPopup(sheetPage);
        },
        setInputFiles: async ([payload]: any[]) => {
          const xml = new AdmZip(payload.buffer)
            .getEntry("xl/workbook.xml")!
            .getData()
            .toString("utf8");
          tabs = Array.from(xml.matchAll(/<sheet\b[^>]*?\bname="([^"]+)"/gi)).map((m) =>
            m[1].trim()
          );
        },
      });

      const sheetPage = {
        locator: stubLocator,
        url: () => `${base}/spreadsheets/d/${newId}/edit`,
        frames: () => [],
        close: async () => {},
        waitForTimeout: async () => {},
        waitForLoadState: async () => {},
        evaluate: async (fn: any) =>
          String(fn).includes("hasXlsxBadge") ? { tabs, hasXlsxBadge: false } : "settled",
      };

      const drivePage = {
        goto: async (to: string) => {
          url = to;
        },
        title: () => domPage.title(),
        url: () => url,
        locator: (sel: string) => {
          if (sel.includes('data-target="doc"')) {
            return domPage.locator(sel);
          }
          return stubLocator(sel);
        },
        keyboard: {
          press: async (key: string) => {
            events.push(`key:${key}`);
            if (key === "Delete") {
              const selectedNow = await domPage.evaluate(() => {
                const docs = Array.from(document.querySelectorAll('[role="main"] [data-target="doc"][data-id]'));
                return docs
                  .filter(
                    (el) =>
                      el.getAttribute("aria-selected") === "true" ||
                      el.closest('[role="row"]')?.getAttribute("aria-selected") === "true"
                  )
                  .map((el) => el.getAttribute("data-id") || "");
              });
              for (const sid of selectedNow) {
                tossed.push(sid);
                events.push(`trash:${sid}`);
              }
              await renderDom(loaded, tossed);
            }
          },
        },
        context: () => ({
          on: (_e: string, fn: any) => {
            onPopup = fn;
          },
          off: () => {},
        }),
        waitForTimeout: async () => {},
        reload: async () => {
          loaded = true;
          await renderDom(true, tossed);
        },
        evaluate: async (fn: any, arg?: any) => {
          if (mode === "dom-shift-before-delete" && loaded && !shiftTriggered) {
            const isOldCurrentlySelected = await domPage.evaluate(
              (oid) =>
                document
                  .querySelector(`[data-target="doc"][data-id="${oid}"]`)
                  ?.getAttribute("aria-selected") === "true",
              oldId
            );
            if (isOldCurrentlySelected) {
              shiftTriggered = true;
              await domPage.evaluate(
                ({ oid, nid }) => {
                  document
                    .querySelector(`[data-target="doc"][data-id="${oid}"]`)
                    ?.setAttribute("aria-selected", "false");
                  document
                    .querySelector(`[data-target="doc"][data-id="${nid}"]`)
                    ?.setAttribute("aria-selected", "true");
                },
                { oid: oldId, nid: noteId }
              );
              events.push("selection-shifted-during-relist");
            }
          }
          return domPage.evaluate(fn, arg);
        },
      };

      let err: any = null;
      try {
        await createAndUploadClassDemoSheetToDrive({
          classId,
          localClassFolderPath: rootDir,
          driveFolderUrl: "https://drive.google.com/drive/folders/MOCK_DOM_FOLDER_393600001",
          enableAiPreScore: false,
          _testHarness: { page: drivePage as any, driveBaseUrl: base, sheetsBaseUrl: base },
        });
      } catch (e) {
        err = e;
      } finally {
        await domPage.close();
      }

      const successes = (
        db
          .prepare(
            "SELECT COUNT(*) AS n FROM job_logs WHERE jobType='SPCK_DEMO_SHEET' AND classId=? AND level='SUCCESS'"
          )
          .get(classId) as { n: number }
      ).n;
      return { mode, events, tossed, successes, err };
    };

    for (const [i, dMode] of (
      [
        "dom-unselected-click",
        "dom-multiselect-conflict",
        "dom-no-aria-selected",
        "dom-shift-before-delete",
        "dom-valid-delete-self",
        "dom-valid-delete-row-ancestor",
      ] as const
    ).entries()) {
      const r = await runRealDomSelectionScenario(dMode, i);
      if (dMode.startsWith("dom-valid-delete")) {
        assert.ifError(r.err);
        assert.deepEqual(r.tossed, [oldId], `[I15:${dMode}] must trash only oldId`);
        assert.equal(r.tossed.includes(noteId), false, `[I15:${dMode}] noteId must stay intact`);
        assert.equal(r.successes, 1, `[I15:${dMode}] must log 1 SUCCESS`);
        assert.equal(r.events.includes("key:Delete"), true);
      } else {
        assert.equal(r.events.includes("key:Delete"), false, `[I15:${dMode}] 0 Delete presses allowed!`);
        assert.deepEqual(r.tossed, [], `[I15:${dMode}] 0 files tossed!`);
        assert.equal(r.successes, 0, `[I15:${dMode}] 0 SUCCESS logs!`);
        assert.ok(
          r.err && /Drive Cleanup Selection Failed/i.test(String(r.err.message)),
          `[I15:${dMode}] must fail loudly on unverified selection, got ${r.err?.message}`
        );
      }
    }

    console.log("  -> PASS [I15] (synthetic + 6 real Chromium DOM aria-selected + all title/URL drift scenarios).");

    assert.equal(unhandledRejections.length, 0, "Expected 0 unhandled rejections");

    for (const p of PROTECTED_REAL_FILES) {
      assert.equal(
        sha256FileIfExists(p),
        PROTECTED_SHA_BEFORE.get(p),
        `Protected real file SHA-256 changed: ${p}`
      );
    }

    console.log("\n✅ ALL AUDIT v3.9.36 I14 & I15 REGRESSION TESTS PASSED (100% isolated, 0 real-file mutations)!");
  } finally {
    process.off("unhandledRejection", onUnhandled);
    globalThis.fetch = origFetch;
    if (browser) {
      await browser.close().catch(() => {});
    }
    closeDb();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error("❌ FAIL test-audit-v3936-thumbs-demo.ts:", err);
  process.exit(1);
});
