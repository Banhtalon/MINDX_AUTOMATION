/**
 * MINDX AUTOMATION BOT - ISOLATED REGRESSION SUITE FOR AUDIT v3.9.35 (DRIVE SYNC: H08, H12)
 * Covers Audit v3.9.34 findings:
 * - [V3935-DRV-01] H08: Re-listing parent `rootDriveFolderId` + re-running `resolveDriveClassSubfolder`
 *                  before commit when class subfolder was resolved from root (`H08a` renamed to
 *                  other class, `H08b` removed from root, duplicate/ambiguous folder added,
 *                  folder ID swapped, suffix/alias rename, root relist error, Stop Bot during
 *                  root relist, multi-student cached & unmatched fallback abort, plus valid root
 *                  & direct-URL controls).
 * - [V3935-DRV-02] H12: Strict post-seed snapshot & version checks for newly seeded Robotics
 *                  students (`H12a` concurrent APPROVED session, `H12b` concurrent WAITING_APPROVAL
 *                  session with `updateSharedPool: false`, unscoped & cross-session concurrent save,
 *                  direct `spck_uploads` edit preservation, `H12c` deactivated student rollback
 *                  preserving non-empty dir files + removing empty dir, Stop Bot multi-student
 *                  rollback, H08+Robotics combined rollback, partial-batch rollback, and control).
 *
 * 100% isolated in `os.tmpdir()`. Zero touches to real `data/` or live network.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-v3935-drive-"));
const tempDbPath = path.join(tempRoot, "trial.db");
const tempConfigDir = path.join(tempRoot, "data", "config");
const tempRoleDir = path.join(tempRoot, "roles");
const origCwd = process.cwd();

fs.mkdirSync(tempConfigDir, { recursive: true });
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
fs.writeFileSync(defaultLogoPath, PNG_A);
fs.writeFileSync(path.join(tempConfigDir, "lms_class_ids.json"), "{}", "utf8");
fs.writeFileSync(path.join(tempRoot, "running_classes.json"), "[]", "utf8");

process.env.MINDX_DB_PATH = tempDbPath;
process.env.MINDX_CONFIG_DIR = tempConfigDir;
process.env.MINDX_ROLE_STATE_DIR = tempRoleDir;
process.env.MINDX_RUNNING_CLASSES_PATH = path.join(tempRoot, "running_classes.json");
process.env.MINDX_LMS_CLASS_IDS_PATH = path.join(tempConfigDir, "lms_class_ids.json");
process.env.MINDX_DISABLE_PORTAL_TUNNEL = "1";
process.env.MINDX_DISABLE_BROWSER_EXPORT_FALLBACK = "1";
process.env.ALLOWED_LOCAL_DIRS = tempRoot;
process.env.MINDX_ALLOWED_EXTRA_PATHS = tempRoot;
process.env.GEMINI_API_KEY = "DUMMY_OFFLINE_ONLY";

process.chdir(tempRoot);

const origFetch = globalThis.fetch;
globalThis.fetch = (async () => {
  throw new Error("Network not allowed in isolated test-audit-v3935-drive.ts");
}) as typeof fetch;

async function runTests(): Promise<void> {
  const { closeDb, getDb, spckSessionRepo, spckUploadRepo, studentRepo } = await import(
    "../src/lib/db/sqlite"
  );
  const {
    DEFAULT_SPCK_STUDENT_THUMBNAIL_FOLDER_ID,
    syncClassStudentThumbnailsFromGoogleDrive,
    validateDownloadedDriveImageBuffer,
  } = await import("../src/lib/google-drive/spck-drive-thumbnails");
  const { taskQueue } = await import("../src/lib/queue/task-queue");

  assert.equal(validateDownloadedDriveImageBuffer(PNG_A, "a.png").valid, true);
  assert.equal(validateDownloadedDriveImageBuffer(PNG_B, "b.png").valid, true);

  const db = getDb();

  const setupExistingStudent = (
    cid: string,
    studentId: string,
    fullName: string,
    initialThumb: string = defaultLogoPath
  ) => {
    const folder = path.join(tempRoot, cid, studentId);
    const od = path.join(folder, "_spck_owner_uploads");
    fs.mkdirSync(od, { recursive: true });
    studentRepo.upsert({ classId: cid, studentId, fullName, isActive: 1 });
    db.prepare(
      "INSERT INTO spck_uploads(classId,studentId,localFolderPath,thumbnailPath,isConfirmedByTeacher) VALUES (?,?,?,?,1)"
    ).run(cid, studentId, folder, initialThumb);
    db.prepare(
      "INSERT INTO spck_session_submissions(classId,studentId,sessionNumber,localFolderPath,thumbnailPath,isConfirmedByTeacher,draftStatus,draftVersion) VALUES (?,?,14,?,?,1,'WAITING_APPROVAL',4)"
    ).run(cid, studentId, folder, initialThumb);
    return { folder, od };
  };

  try {
    // =========================================================================
    // [V3935-DRV-01] H08: Parent Root Folder Re-Verification Before Commit
    // =========================================================================
    console.log(
      "1. [V3935-DRV-01] Testing H08 parent/root folder re-verification before commit..."
    );
    {
      const h08Modes = [
        "H08a",
        "H08b",
        "H08c-ambiguous",
        "H08d-id-swapped",
        "H08e-suffix-hb",
        "H08e-alias-rename",
        "H08f-root-relist-error",
        "H08-control",
      ] as const;

      for (const [idx, mode] of h08Modes.entries()) {
        const cid = `VT-C4K-GI${937 + idx}`;
        const { od } = setupExistingStudent(cid, "E", "Lan Mai");
        let rootCount = 0;
        let listPhotos = 0;
        let dlCount = 0;

        const summary = await syncClassStudentThumbnailsFromGoogleDrive({
          classId: cid,
          sessionNumber: 14,
          forceRedownload: true,
          _testDriveProvider: {
            listFolder: async (fid) => {
              if (fid === DEFAULT_SPCK_STUDENT_THUMBNAIL_FOLDER_ID) {
                rootCount++;
                if (dlCount > 0) {
                  if (mode === "H08a") {
                    return [{ id: "FLD_LIVE_01", name: "HN-C4K-GI99", isFolder: true }];
                  }
                  if (mode === "H08b") {
                    return [];
                  }
                  if (mode === "H08c-ambiguous") {
                    return [
                      { id: "FLD_LIVE_01", name: cid, isFolder: true },
                      { id: "FLD_LIVE_02", name: cid, isFolder: true },
                    ];
                  }
                  if (mode === "H08d-id-swapped") {
                    return [{ id: "FLD_LIVE_SWAPPED", name: cid, isFolder: true }];
                  }
                  if (mode === "H08e-suffix-hb") {
                    return [{ id: "FLD_LIVE_01", name: `${cid}-HB`, isFolder: true }];
                  }
                  if (mode === "H08e-alias-rename") {
                    return [{ id: "FLD_LIVE_01", name: `GI${937 + idx}`, isFolder: true }];
                  }
                  if (mode === "H08f-root-relist-error") {
                    return null;
                  }
                }
                return [{ id: "FLD_LIVE_01", name: cid, isFolder: true }];
              }
              listPhotos++;
              return [{ id: "IMG_H08_001", name: "Lan Mai.png", isFolder: false }];
            },
            downloadFile: async () => {
              dlCount++;
              return PNG_A;
            },
          },
        });

        const s14 = spckSessionRepo.findOne(cid, "E", 14)!;
        const diskFiles = fs.readdirSync(od);
        assert.equal(rootCount, 2, `mode=${mode} must re-list root folder once after download`);
        assert.equal(dlCount, 1, `mode=${mode}`);
        if (mode === "H08-control") {
          assert.equal(summary.results[0]?.status, "APPLIED_DRIVE");
          assert.equal(listPhotos, 2);
          assert.equal(s14.draftVersion, 5);
          assert.ok(diskFiles.includes("thumb_gdrive_IMG_H08_001.png"));
        } else {
          assert.equal(summary.results[0]?.status, "FAILED", `mode=${mode} must FAIL`);
          assert.equal(summary.failedCount, 1, `mode=${mode}`);
          assert.equal(s14.draftVersion, 4, `mode=${mode} must preserve draftVersion=4`);
          assert.equal(s14.thumbnailPath, defaultLogoPath, `mode=${mode} must preserve old thumb`);
          assert.equal(diskFiles.length, 0, `mode=${mode} must write 0 files on disk`);
        }
      }

      // H08g: Stop Bot + Resume fired DURING root folder re-list MUST throw DriveThumbStoppedError!
      {
        const cid = "VT-C4K-GI950";
        const { od } = setupExistingStudent(cid, "E", "Lan Mai");
        const epochBefore = taskQueue.getStatus().stopEpoch;
        let rootCalls = 0;
        let caughtErr = "";
        try {
          await syncClassStudentThumbnailsFromGoogleDrive({
            classId: cid,
            sessionNumber: 14,
            forceRedownload: true,
            _testDriveProvider: {
              listFolder: async (fid) => {
                if (fid === DEFAULT_SPCK_STUDENT_THUMBNAIL_FOLDER_ID) {
                  rootCalls++;
                  if (rootCalls === 2) {
                    taskQueue.stopQueue();
                    await new Promise((r) => setTimeout(r, 10));
                    taskQueue.resumeQueue();
                  }
                  return [{ id: "FLD_STOP_ROOT", name: cid, isFolder: true }];
                }
                return [{ id: "IMG_STOP_ROOT_001", name: "Lan Mai.png", isFolder: false }];
              },
              downloadFile: async () => PNG_A,
            },
          });
        } catch (err) {
          caughtErr = err instanceof Error ? err.message : String(err);
        } finally {
          if (taskQueue.getStatus().isStopped) taskQueue.resumeQueue();
        }
        assert.equal(rootCalls, 2);
        assert.ok(caughtErr.includes("Stop Bot"), `Expected Stop Bot error, got '${caughtErr}'`);
        assert.ok(taskQueue.getStatus().stopEpoch > epochBefore);
        assert.equal(spckSessionRepo.findOne(cid, "E", 14)?.draftVersion, 4);
        assert.equal(fs.readdirSync(od).length, 0);
      }

      // H08h: Multi-student batch (S1 downloads while root folder renamed -> S1, S2 cached, AND S3 unmatched else-branch MUST ALL abort!)
      {
        const cid = "VT-C4K-GI951";
        const s1 = setupExistingStudent(cid, "S1", "An Nhiên");
        const s2 = setupExistingStudent(cid, "S2", "Bảo Khang");
        const s3OldThumb = path.join(tempRoot, cid, "S3", "_spck_owner_uploads", "thumb_gdrive_OLD_S3.png");
        fs.mkdirSync(path.dirname(s3OldThumb), { recursive: true });
        fs.writeFileSync(s3OldThumb, PNG_B);
        const s3 = setupExistingStudent(cid, "S3", "Gia Hân", s3OldThumb);
        fs.writeFileSync(path.join(s2.od, "thumb_gdrive_IMG_S2_CACHED.png"), PNG_A);

        let folderRenamed = false;
        const res = await syncClassStudentThumbnailsFromGoogleDrive({
          classId: cid,
          sessionNumber: 14,
          forceRedownload: false,
          _testDriveProvider: {
            listFolder: async (fid) => {
              if (fid === DEFAULT_SPCK_STUDENT_THUMBNAIL_FOLDER_ID) {
                return [
                  {
                    id: "FLD_BATCH_H08",
                    name: folderRenamed ? "HN-C4K-GI99" : cid,
                    isFolder: true,
                  },
                ];
              }
              return [
                { id: "IMG_S1_FRESH", name: "An Nhiên.png", isFolder: false },
                { id: "IMG_S2_CACHED", name: "Bảo Khang.png", isFolder: false },
              ];
            },
            downloadFile: async () => {
              folderRenamed = true;
              return PNG_A;
            },
          },
        });
        assert.equal(res.results.find((r) => r.studentId === "S1")?.status, "FAILED");
        assert.equal(res.results.find((r) => r.studentId === "S2")?.status, "FAILED");
        assert.equal(res.results.find((r) => r.studentId === "S3")?.status, "FAILED");
        assert.equal(spckSessionRepo.findOne(cid, "S1", 14)?.draftVersion, 4);
        assert.equal(spckSessionRepo.findOne(cid, "S2", 14)?.draftVersion, 4);
        assert.equal(spckSessionRepo.findOne(cid, "S3", 14)?.draftVersion, 4);
        assert.equal(spckSessionRepo.findOne(cid, "S3", 14)?.thumbnailPath, s3OldThumb);
        assert.equal(fs.existsSync(s3OldThumb), true);
        assert.equal(fs.readdirSync(s1.od).length, 0);
        void s3;
      }

      // H08 direct class subfolder URL control (`resolvedFromRootFolder === false`)
      {
        const cid = "VT-C4K-GI952";
        const { od } = setupExistingStudent(cid, "E", "Lan Mai");
        let directListCalls = 0;
        const res = await syncClassStudentThumbnailsFromGoogleDrive({
          classId: cid,
          driveFolderUrl: "https://drive.google.com/drive/folders/1DIRECT_SUBFOLDER_H08",
          sessionNumber: 14,
          forceRedownload: true,
          _testDriveProvider: {
            listFolder: async (fid) => {
              assert.equal(fid, "1DIRECT_SUBFOLDER_H08");
              directListCalls++;
              return [{ id: "IMG_DIRECT_001", name: "Lan Mai.png", isFolder: false }];
            },
            downloadFile: async () => PNG_A,
          },
        });
        assert.equal(directListCalls, 2);
        assert.equal(res.results[0]?.status, "APPLIED_DRIVE");
        assert.equal(spckSessionRepo.findOne(cid, "E", 14)?.draftVersion, 5);
        assert.ok(fs.readdirSync(od).includes("thumb_gdrive_IMG_DIRECT_001.png"));
      }
    }
    console.log("  -> PASS V3935-DRV-01.");

    // =========================================================================
    // [V3935-DRV-02] H12: Robotics Post-Seed Drift & Untouched Seed Rollback
    // =========================================================================
    console.log(
      "2. [V3935-DRV-02] Testing H12 Robotics post-seed drift protection & untouched seed rollback..."
    );
    {
      // 2a. Exact probes.py H12a, H12b, H12c scenarios
      for (const [idx, mode] of (["H12a", "H12b", "H12c"] as const).entries()) {
        const cid = `VT-C4K-SEMIA${70 + idx}`;
        studentRepo.upsert({ classId: cid, studentId: "S1", fullName: "Mai Anh", isActive: 1 });
        let lastVersion = 0;
        let prev = "";
        let prevStatus = "";

        const result = await syncClassStudentThumbnailsFromGoogleDrive({
          classId: cid,
          studentIds: ["S1"],
          sessionNumber: 14,
          seedMissingActiveStudents: true,
          _testDriveProvider: {
            listFolder: async (fid) =>
              fid === DEFAULT_SPCK_STUDENT_THUMBNAIL_FOLDER_ID
                ? [{ id: "FLD_H12_ROB", name: cid, isFolder: true }]
                : [{ id: "PHOTO_ROB_717171", name: "Mai Anh.png", isFolder: false }],
            downloadFile: async () => {
              const row = spckUploadRepo.findOne(cid, "S1")!;
              assert.ok(row, `${mode}: seeded row must exist before download`);
              const dir = row.localFolderPath!;
              prev = path.join(dir, "manual.png");
              fs.writeFileSync(prev, PNG_B);
              if (mode === "H12c") {
                studentRepo.upsert({ classId: cid, studentId: "S1", fullName: "Mai Anh", isActive: 0 });
                return PNG_A;
              }
              const save = spckSessionRepo.saveSessionDraft({
                classId: cid,
                studentId: "S1",
                sessionNumber: 14,
                localFolderPath: dir,
                isConfirmedByTeacher: 1,
                thumbnailPath: prev,
                projectTitle: "Robot",
                teacherComment: "Nhận xét",
                draftStatus: "WAITING_APPROVAL",
                updateSharedPool: false,
              });
              assert.equal(save.success, true);
              if (mode === "H12a") {
                assert.equal(spckSessionRepo.approveSessionDraft(cid, "S1", 14).success, true);
              }
              const fresh = spckSessionRepo.findOne(cid, "S1", 14)!;
              assert.equal(fresh.thumbnailPath, prev);
              prevStatus = fresh.draftStatus;
              lastVersion = fresh.draftVersion;
              return PNG_A;
            },
          },
        });

        const after = spckSessionRepo.findOne(cid, "S1", 14);
        const rowAfter = spckUploadRepo.findOne(cid, "S1");
        assert.equal(result.results[0]?.status, "FAILED", `mode=${mode} must FAIL`);
        if (mode === "H12c") {
          assert.equal(rowAfter, undefined, "H12c must roll back untouched seeded spck_uploads row");
          assert.equal(after, undefined, "H12c must have no session row");
          assert.equal(fs.existsSync(prev), true, "H12c must NOT delete manual.png inside non-empty dir");
        } else {
          assert.ok(rowAfter, `${mode} must preserve spck_uploads because teacher edited session`);
          assert.ok(after, `${mode} must preserve session 14 draft`);
          assert.equal(after.thumbnailPath, prev, `${mode} must preserve manual.png`);
          assert.equal(after.draftVersion, lastVersion, `${mode} must preserve draftVersion`);
          assert.equal(after.draftStatus, prevStatus, `${mode} must preserve draftStatus`);
        }
      }

      // 2b. H12b unscoped sync (`sessionNumber: undefined`) + cross-session save (`sessionNumber: 12` during S14 sync)
      for (const variant of ["unscoped", "cross-session"] as const) {
        const cid = variant === "unscoped" ? "VT-ROB-ARMB75" : "VT-ROB-ARMB76";
        studentRepo.upsert({ classId: cid, studentId: "S1", fullName: "Mai Anh", isActive: 1 });
        let manualPath = "";
        const editedSlot = variant === "unscoped" ? 14 : 12;
        const result = await syncClassStudentThumbnailsFromGoogleDrive({
          classId: cid,
          studentIds: ["S1"],
          sessionNumber: variant === "unscoped" ? undefined : 14,
          seedMissingActiveStudents: true,
          _testDriveProvider: {
            listFolder: async (fid) =>
              fid === DEFAULT_SPCK_STUDENT_THUMBNAIL_FOLDER_ID
                ? [{ id: `FLD_${variant}`, name: cid, isFolder: true }]
                : [{ id: "PHOTO_ROB_7575", name: "Mai Anh.png", isFolder: false }],
            downloadFile: async () => {
              const row = spckUploadRepo.findOne(cid, "S1")!;
              manualPath = path.join(row.localFolderPath!, "manual_v.png");
              fs.writeFileSync(manualPath, PNG_B);
              const save = spckSessionRepo.saveSessionDraft({
                classId: cid,
                studentId: "S1",
                sessionNumber: editedSlot,
                localFolderPath: row.localFolderPath!,
                isConfirmedByTeacher: 1,
                thumbnailPath: manualPath,
                projectTitle: "Robot Variant",
                teacherComment: "Nhận xét",
                draftStatus: "WAITING_APPROVAL",
                updateSharedPool: false,
              });
              assert.equal(save.success, true);
              return PNG_A;
            },
          },
        });
        assert.equal(result.results[0]?.status, "FAILED", `variant=${variant} must FAIL`);
        assert.ok(spckUploadRepo.findOne(cid, "S1"), `variant=${variant} must preserve spck_uploads`);
        const sess = spckSessionRepo.findOne(cid, "S1", editedSlot)!;
        assert.equal(sess.thumbnailPath, manualPath);
        assert.equal(sess.draftStatus, "WAITING_APPROVAL");
      }

      // 2c. Direct spck_uploads edit (no session row) + deactivation MUST NOT delete teacher's edited spck_uploads row!
      {
        const cid = "VT-ROB-ARMB77";
        studentRepo.upsert({ classId: cid, studentId: "S1", fullName: "Mai Anh", isActive: 1 });
        const result = await syncClassStudentThumbnailsFromGoogleDrive({
          classId: cid,
          studentIds: ["S1"],
          sessionNumber: 14,
          seedMissingActiveStudents: true,
          _testDriveProvider: {
            listFolder: async (fid) =>
              fid === DEFAULT_SPCK_STUDENT_THUMBNAIL_FOLDER_ID
                ? [{ id: "FLD_DIRECT_EDIT", name: cid, isFolder: true }]
                : [{ id: "PHOTO_ROB_7777", name: "Mai Anh.png", isFolder: false }],
            downloadFile: async () => {
              db.prepare(
                "UPDATE spck_uploads SET teacherComment = 'Teacher direct edit' WHERE classId = ? AND studentId = ?"
              ).run(cid, "S1");
              studentRepo.upsert({ classId: cid, studentId: "S1", fullName: "Mai Anh", isActive: 0 });
              return PNG_A;
            },
          },
        });
        assert.equal(result.results[0]?.status, "FAILED");
        const rowAfter = spckUploadRepo.findOne(cid, "S1");
        assert.ok(rowAfter, "Teacher-edited spck_uploads row MUST NOT be deleted on rollback");
        assert.equal(rowAfter.teacherComment, "Teacher direct edit");
      }

      // 2d. H12c with empty seeded directory MUST delete spck_uploads row AND remove empty stuDir!
      {
        const cid = "VT-ROB-ARMB78";
        studentRepo.upsert({ classId: cid, studentId: "S1", fullName: "Mai Anh", isActive: 1 });
        let seededDir = "";
        const result = await syncClassStudentThumbnailsFromGoogleDrive({
          classId: cid,
          studentIds: ["S1"],
          sessionNumber: 14,
          seedMissingActiveStudents: true,
          _testDriveProvider: {
            listFolder: async (fid) =>
              fid === DEFAULT_SPCK_STUDENT_THUMBNAIL_FOLDER_ID
                ? [{ id: "FLD_EMPTY_DIR", name: cid, isFolder: true }]
                : [{ id: "PHOTO_ROB_7878", name: "Mai Anh.png", isFolder: false }],
            downloadFile: async () => {
              seededDir = spckUploadRepo.findOne(cid, "S1")!.localFolderPath!;
              studentRepo.upsert({ classId: cid, studentId: "S1", fullName: "Mai Anh", isActive: 0 });
              return PNG_A;
            },
          },
        });
        assert.equal(result.results[0]?.status, "FAILED");
        assert.equal(spckUploadRepo.findOne(cid, "S1"), undefined);
        assert.equal(fs.existsSync(seededDir), false, "Empty seeded dir must be removed on rollback");
      }

      // 2e. Stop Bot mid-sync with TWO newly seeded Robotics students (S0 downloading, S1 not yet started)
      //     MUST roll back BOTH untouched S0 and untouched S1!
      {
        const cid = "VT-ROB-ARMB79";
        studentRepo.upsert({ classId: cid, studentId: "S0", fullName: "Mai Anh", isActive: 1 });
        studentRepo.upsert({ classId: cid, studentId: "S1", fullName: "Minh Tú", isActive: 1 });
        let dir0 = "";
        let dir1 = "";
        let caughtErr = "";
        try {
          await syncClassStudentThumbnailsFromGoogleDrive({
            classId: cid,
            sessionNumber: 14,
            seedMissingActiveStudents: true,
            _testDriveProvider: {
              listFolder: async (fid) =>
                fid === DEFAULT_SPCK_STUDENT_THUMBNAIL_FOLDER_ID
                  ? [{ id: "FLD_STOP_ROB", name: cid, isFolder: true }]
                  : [
                      { id: "PHOTO_ROB_7900", name: "Mai Anh.png", isFolder: false },
                      { id: "PHOTO_ROB_7901", name: "Minh Tú.png", isFolder: false },
                    ],
              downloadFile: async () => {
                dir0 = spckUploadRepo.findOne(cid, "S0")!.localFolderPath!;
                dir1 = spckUploadRepo.findOne(cid, "S1")!.localFolderPath!;
                taskQueue.stopQueue();
                return PNG_A;
              },
            },
          });
        } catch (err) {
          caughtErr = err instanceof Error ? err.message : String(err);
        } finally {
          if (taskQueue.getStatus().isStopped) taskQueue.resumeQueue();
        }
        assert.ok(caughtErr.includes("Stop Bot"));
        assert.equal(spckUploadRepo.findByClass(cid).length, 0, "Both S0 and S1 untouched seeded rows must be rolled back on Stop Bot");
        assert.equal(fs.existsSync(dir0), false);
        assert.equal(fs.existsSync(dir1), false);
      }

      // 2f. Combined H08 + H12c (root folder renamed during freshly seeded Robotics download)
      {
        const cid = "VT-ROB-ARMB80";
        studentRepo.upsert({ classId: cid, studentId: "S1", fullName: "Mai Anh", isActive: 1 });
        let seededDir = "";
        let renamed = false;
        const result = await syncClassStudentThumbnailsFromGoogleDrive({
          classId: cid,
          studentIds: ["S1"],
          sessionNumber: 14,
          seedMissingActiveStudents: true,
          _testDriveProvider: {
            listFolder: async (fid) =>
              fid === DEFAULT_SPCK_STUDENT_THUMBNAIL_FOLDER_ID
                ? [{ id: "FLD_H08_ROB", name: renamed ? "HN-ROB-ARMB99" : cid, isFolder: true }]
                : [{ id: "PHOTO_ROB_8080", name: "Mai Anh.png", isFolder: false }],
            downloadFile: async () => {
              seededDir = spckUploadRepo.findOne(cid, "S1")!.localFolderPath!;
              renamed = true;
              return PNG_A;
            },
          },
        });
        assert.equal(result.results[0]?.status, "FAILED");
        assert.equal(spckUploadRepo.findOne(cid, "S1"), undefined);
        assert.equal(fs.existsSync(seededDir), false);
      }

      // 2g. Partial batch: S0 deactivated mid-download (rolled back) + S1 healthy (committed!)
      {
        const cid = "VT-ROB-ARMB81";
        studentRepo.upsert({ classId: cid, studentId: "S0", fullName: "Mai Anh", isActive: 1 });
        studentRepo.upsert({ classId: cid, studentId: "S1", fullName: "Minh Tú", isActive: 1 });
        let dir0 = "";
        const result = await syncClassStudentThumbnailsFromGoogleDrive({
          classId: cid,
          sessionNumber: 14,
          seedMissingActiveStudents: true,
          _testDriveProvider: {
            listFolder: async (fid) =>
              fid === DEFAULT_SPCK_STUDENT_THUMBNAIL_FOLDER_ID
                ? [{ id: "FLD_PARTIAL_ROB", name: cid, isFolder: true }]
                : [
                    { id: "PHOTO_ROB_8100", name: "Mai Anh.png", isFolder: false },
                    { id: "PHOTO_ROB_8101", name: "Minh Tú.png", isFolder: false },
                  ],
            downloadFile: async (fileId) => {
              if (fileId === "PHOTO_ROB_8100") {
                dir0 = spckUploadRepo.findOne(cid, "S0")!.localFolderPath!;
                studentRepo.upsert({ classId: cid, studentId: "S0", fullName: "Mai Anh", isActive: 0 });
              }
              return PNG_A;
            },
          },
        });
        assert.equal(result.results.find((r) => r.studentId === "S0")?.status, "FAILED");
        assert.equal(result.results.find((r) => r.studentId === "S1")?.status, "APPLIED_DRIVE");
        assert.equal(spckUploadRepo.findOne(cid, "S0"), undefined);
        assert.equal(fs.existsSync(dir0), false);
        const s1Row = spckUploadRepo.findOne(cid, "S1")!;
        assert.ok(s1Row);
        assert.ok(path.basename(s1Row.thumbnailPath || "").startsWith("thumb_gdrive_PHOTO_ROB_8101"));
        assert.equal(fs.existsSync(s1Row.thumbnailPath!), true);
      }
    }
    console.log("  -> PASS V3935-DRV-02.");

    console.log(
      "\n=== ALL AUDIT v3.9.35 DRIVE TESTS (V3935-DRV-01 -> V3935-DRV-02) PASSED 100% ==="
    );
  } finally {
    globalThis.fetch = origFetch;
    try {
      closeDb();
    } catch {}
    try {
      process.chdir(origCwd);
    } catch {}
    try {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    } catch {}
  }
}

runTests().catch((err) => {
  console.error("TEST FAILED:", err);
  process.exitCode = 1;
});
