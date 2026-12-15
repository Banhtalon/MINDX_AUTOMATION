/**
 * MINDX AUTOMATION BOT - ISOLATED REGRESSION SUITE FOR AUDIT v3.9.34 (DRIVE SYNC: G09, G10, G14)
 * Covers Audit v3.9.33 findings:
 * - [V3934-DRV-01] G09 Part A: Full folder campus scanning (before & after class code, spaces, parens,
 *                  descriptors), cohort/track variant suffixes (`-HB`, `-ON`, `-OFF`, `-VIP`, `-PRO`),
 *                  merged multi-class folders, symmetric `-HB` classId, and `short-ok` controls.
 * - [V3934-DRV-02] G09 Part B: Live Drive folder re-listing before commit (`duplicate-during`,
 *                  `renamed-during`, `deleted-during`, `student-renamed`, cached-path re-list,
 *                  and fail-closed re-list error).
 * - [V3934-DRV-03] G10 Drive part: `stopEpoch` capture & enforcement across `stop`, `stop-resume`,
 *                  `stop-resume` during re-list, queued second sync, and fresh post-resume control.
 * - [V3934-DRV-04] G14: Incremental Robotics seeding (`control`, `partial`, `subset`, inactive/ambiguous
 *                  non-seeding, existing VERIFIED row preservation, and `listInsert` compatibility).
 *
 * 100% isolated in `os.tmpdir()`. Zero touches to real `data/` or live network.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-v3934-drive-"));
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
  throw new Error("Network not allowed in isolated test-audit-v3934-drive.ts");
}) as typeof fetch;

async function runTests(): Promise<void> {
  const { closeDb, getDb, spckSessionRepo, spckUploadRepo, studentRepo } = await import(
    "../src/lib/db/sqlite"
  );
  const {
    DEFAULT_SPCK_STUDENT_THUMBNAIL_FOLDER_ID,
    matchDriveClassSubfolder,
    resolveDriveClassSubfolder,
    syncClassStudentThumbnailsFromGoogleDrive,
    validateDownloadedDriveImageBuffer,
  } = await import("../src/lib/google-drive/spck-drive-thumbnails");
  const { taskQueue } = await import("../src/lib/queue/task-queue");

  assert.equal(validateDownloadedDriveImageBuffer(PNG_A, "a.png").valid, true);
  assert.equal(validateDownloadedDriveImageBuffer(PNG_B, "b.png").valid, true);

  const db = getDb();

  try {
    // =========================================================================
    // [V3934-DRV-01] G09 Part A: Full Folder Campus, Cohort Suffix & Multi-Class Guard
    // =========================================================================
    console.log(
      "1. [V3934-DRV-01] Testing G09 Part A folder campus, cohort suffix & multi-class isolation..."
    );
    {
      const rejectedCasesForVtGi33 = [
        // Exact scope33.cjs failure modes
        "VT-C4K-GI33-HB",
        "GI33 - Q7",
        "C4K-GI33 - HN",
        "Q7-C4K-GI33",
        "Q7 - Lớp GI33",
        "GI33 (HCM2)",
        // Additional campus positions (trailing, parenthesized, split, mixed)
        "GI33 - Q10",
        "GI33 (HN1)",
        "GI33 - CS2",
        "GI33 [D7]",
        "GI33 - BT1",
        "GI33 - TD2",
        "GI33 - DN",
        "GI33 - HCM",
        "GI33 - Q.7",
        "GI33 - Quận 7",
        "GI33 - Cơ sở 2",
        "Lớp Q7 - Lớp GI33",
        "Lớp 2026 - Q7 - GI33",
        "Lớp GI33 - Demo Day (Q7)",
        "VT-C4K-GI33 - HN",
        "HN - VT-C4K-GI33",
        // Cohort / format variant suffixes
        "GI33-HB",
        "C4K-GI33-HB",
        "GI33 (HB)",
        "GI33 - HB",
        "Lớp GI33 - Demo (HB)",
        "VIP - GI33",
        "VT-C4K-GI33-ON",
        "VT-C4K-GI33-OFF",
        "VT-C4K-GI33-VIP",
        "VT-C4K-GI33-PRO",
        "VT-C4K-GI33-1V1",
        "VT-C4K-GI33-A",
        "VT-C4K-GI33-B",
        "GI33 - ONLINE",
        "GI33 (VIP)",
        // Track conflicts & merged/multi-class folders
        "GI33 - ROB",
        "VT-C4K-GI33 & HN-C4K-GI33",
        "VT-C4K-GI33 & VT-C4K-GI34",
        "GI33 / JSB16",
      ];

      for (const badName of rejectedCasesForVtGi33) {
        const res = resolveDriveClassSubfolder("VT-C4K-GI33", [
          { id: `FLD_BAD_${badName}`, name: badName, isFolder: true },
        ]);
        assert.equal(
          res.status,
          "NOT_FOUND",
          `VT-C4K-GI33 MUST reject incompatible folder '${badName}' (got ${res.status})`
        );
        assert.equal(
          matchDriveClassSubfolder("VT-C4K-GI33", [
            { id: `FLD_BAD_${badName}`, name: badName, isFolder: true },
          ]),
          null
        );
      }

      // Symmetric check for cohort-suffixed classId (`VT-C4K-CSA04-HB`)
      for (const okHb of [
        "VT-C4K-CSA04-HB",
        "CSA04-HB",
        "Lớp CSA04-HB - Demo Day",
        "CSA04 (HB)",
      ]) {
        const res = resolveDriveClassSubfolder("VT-C4K-CSA04-HB", [
          { id: `FLD_OKHB_${okHb}`, name: okHb, isFolder: true },
        ]);
        assert.equal(res.status, "MATCHED", `VT-C4K-CSA04-HB MUST match '${okHb}'`);
      }
      for (const badHb of [
        "VT-C4K-CSA04",
        "VT-C4K-CSA04-ON",
        "CSA04-HB - Q7",
        "TD2 - Lớp CSA04-HB",
        "VT-C4K-CSA04-HB (HN)",
      ]) {
        const res = resolveDriveClassSubfolder("VT-C4K-CSA04-HB", [
          { id: `FLD_BADHB_${badHb}`, name: badHb, isFolder: true },
        ]);
        assert.equal(res.status, "NOT_FOUND", `VT-C4K-CSA04-HB MUST reject '${badHb}'`);
      }

      // Valid controls MUST still match cleanly
      for (const goodName of [
        "GI30",
        "C4K-GI30",
        "VT-C4K-GI30",
        "Lớp GI30 - Demo Day",
        "Lớp C4K-GI30 - Demo Day",
        "2026 - C4K-GI30",
        "1. GI30",
        "01 - GI30",
        "Ảnh học viên GI30",
        "GI30 (VT)",
        "VT-C4K-GI30-2026",
        "VT-C4K-GI30-Demo",
        "Lớp GI30 - Ôn tập",
      ]) {
        const res = resolveDriveClassSubfolder("VT-C4K-GI30", [
          { id: `FLD_GOOD_${goodName}`, name: goodName, isFolder: true },
        ]);
        assert.equal(
          res.status,
          "MATCHED",
          `VT-C4K-GI30 MUST accept valid folder '${goodName}'!`
        );
      }

      // End-to-end sync for ALL scope33.cjs modes
      const scopeModes: Array<{ mode: string; buildItems: (cid: string, i: number) => Array<{ id: string; name: string; isFolder: boolean }>; expectApplied: boolean }> = [
        { mode: "short-ok", buildItems: (_cid, i) => [{ id: "m1", name: `GI${i}`, isFolder: true }], expectApplied: true },
        { mode: "other-campus", buildItems: (_cid, i) => [{ id: "m1", name: `HN-C4K-GI${i}`, isFolder: true }], expectApplied: false },
        { mode: "class-ambiguous", buildItems: (cid) => [{ id: "m1", name: cid, isFolder: true }, { id: "m2", name: cid, isFolder: true }], expectApplied: false },
        { mode: "suffix-HB", buildItems: (cid) => [{ id: "m1", name: `${cid}-HB`, isFolder: true }], expectApplied: false },
        { mode: "suffix-Q7", buildItems: (_cid, i) => [{ id: "m1", name: `GI${i} - Q7`, isFolder: true }], expectApplied: false },
        { mode: "suffix-HN", buildItems: (_cid, i) => [{ id: "m1", name: `C4K-GI${i} - HN`, isFolder: true }], expectApplied: false },
        { mode: "prefix-Q7", buildItems: (_cid, i) => [{ id: "m1", name: `Q7-C4K-GI${i}`, isFolder: true }], expectApplied: false },
        { mode: "prefix-space-Q7", buildItems: (_cid, i) => [{ id: "m1", name: `Q7 - Lớp GI${i}`, isFolder: true }], expectApplied: false },
        { mode: "suffix-HCM2", buildItems: (_cid, i) => [{ id: "m1", name: `GI${i} (HCM2)`, isFolder: true }], expectApplied: false },
      ];

      let idx = 30;
      for (const sm of scopeModes) {
        const cid = `VT-C4K-GI${idx}`;
        const folder = path.join(tempRoot, cid, "E");
        const od = path.join(folder, "_spck_owner_uploads");
        fs.mkdirSync(od, { recursive: true });
        const oldThumb = path.join(od, "thumb_gdrive_OLD_IMAGE_000001.png");
        fs.writeFileSync(oldThumb, PNG_B);
        studentRepo.upsert({ classId: cid, studentId: "E", fullName: "Mai Anh", isActive: 1 });
        db.prepare(
          "INSERT INTO spck_uploads(classId,studentId,localFolderPath,isConfirmedByTeacher,thumbnailPath) VALUES (?,?,?,1,?)"
        ).run(cid, "E", folder, oldThumb);
        db.prepare(
          "INSERT INTO spck_session_submissions(classId,studentId,sessionNumber,localFolderPath,isConfirmedByTeacher,thumbnailPath,draftStatus,draftVersion,projectTitle,teacherComment) VALUES (?,?,14,?,1,?,'WAITING_APPROVAL',4,'Example','Comment')"
        ).run(cid, "E", folder, oldThumb);
        assert.equal(spckSessionRepo.approveSessionDraft(cid, "E", 14, 4).success, true);

        let dlCount = 0;
        const items = sm.buildItems(cid, idx);
        const res = await syncClassStudentThumbnailsFromGoogleDrive({
          classId: cid,
          sessionNumber: 14,
          forceRedownload: true,
          _testDriveProvider: {
            listFolder: async (id) =>
              id === DEFAULT_SPCK_STUDENT_THUMBNAIL_FOLDER_ID
                ? items
                : [{ id: "NEW_IMAGE_000002", name: "Mai Anh.png", isFolder: false }],
            downloadFile: async () => {
              dlCount++;
              return PNG_A;
            },
          },
        });
        const s14 = spckSessionRepo.findOne(cid, "E", 14)!;
        if (sm.expectApplied) {
          assert.equal(res.results[0]?.status, "APPLIED_DRIVE", `mode=${sm.mode}`);
          assert.equal(dlCount, 1);
        } else {
          assert.equal(res.results[0]?.status, "SKIPPED", `mode=${sm.mode} must SKIP`);
          assert.equal(dlCount, 0, `mode=${sm.mode} must trigger 0 downloads`);
          assert.ok(res.warnings.length >= 1, `mode=${sm.mode} must emit warning`);
          assert.equal(s14.draftStatus, "APPROVED", `mode=${sm.mode} must preserve APPROVED`);
          assert.equal(fs.existsSync(oldThumb), true, `mode=${sm.mode} must keep old thumb on disk`);
        }
        idx++;
      }
    }
    console.log("  -> PASS V3934-DRV-01.");

    // =========================================================================
    // [V3934-DRV-02] G09 Part B: Live Drive Re-Listing Before Commit
    // =========================================================================
    console.log(
      "2. [V3934-DRV-02] Testing G09 Part B live Drive re-listing before commit..."
    );
    {
      const liveModes = [
        "active-control",
        "dupe-1",
        "duplicate-during",
        "duplicate-jpg-during",
        "renamed-during",
        "renamed-still-matching-during",
        "deleted-during",
        "student-renamed",
        "relist-error",
      ] as const;

      for (const mode of liveModes) {
        const cid = `VT-C4K-LIVE-${mode.toUpperCase()}`;
        const folder = path.join(tempRoot, cid, "E");
        const od = path.join(folder, "_spck_owner_uploads");
        fs.mkdirSync(od, { recursive: true });
        const stu = { classId: cid, studentId: "E", fullName: "Lan Mai", isActive: 1 };
        studentRepo.upsert(stu);
        db.prepare(
          "INSERT INTO spck_uploads(classId,studentId,localFolderPath,thumbnailPath,isConfirmedByTeacher) VALUES (?,?,?,?,1)"
        ).run(cid, "E", folder, defaultLogoPath);
        db.prepare(
          "INSERT INTO spck_session_submissions(classId,studentId,sessionNumber,localFolderPath,thumbnailPath,isConfirmedByTeacher,draftStatus,draftVersion) VALUES (?,?,14,?,?,1,'WAITING_APPROVAL',4)"
        ).run(cid, "E", folder, defaultLogoPath);

        const baseFile = { id: "IMG_DRIVE_PROBE_001", name: "Lan Mai.png", isFolder: false };
        let files: Array<{ id: string; name: string; isFolder: boolean }> = [baseFile];
        if (mode === "dupe-1") {
          files.push({ ...baseFile, id: "IMG_DRIVE_PROBE_002" });
        }

        let listPhotos = 0;
        let dlCount = 0;
        const summary = await syncClassStudentThumbnailsFromGoogleDrive({
          classId: cid,
          sessionNumber: 14,
          forceRedownload: true,
          _testDriveProvider: {
            listFolder: async (id) => {
              if (id === DEFAULT_SPCK_STUDENT_THUMBNAIL_FOLDER_ID) {
                return [{ id: "FLD_LIVE_01", name: cid, isFolder: true }];
              }
              listPhotos++;
              if (mode === "relist-error" && listPhotos >= 2) {
                return null;
              }
              return files.map((f) => ({ ...f }));
            },
            downloadFile: async () => {
              dlCount++;
              if (mode === "duplicate-during") {
                files.push({ ...baseFile, id: "IMG_DRIVE_PROBE_002" });
              }
              if (mode === "duplicate-jpg-during") {
                files.push({ id: "IMG_DRIVE_PROBE_002", name: "Lan Mai.jpg", isFolder: false });
              }
              if (mode === "renamed-during") {
                files[0] = { ...baseFile, name: "Nguyen Minh.png" };
              }
              if (mode === "renamed-still-matching-during") {
                files[0] = { ...baseFile, name: "Lan Mai (1).png" };
              }
              if (mode === "deleted-during") {
                files = [];
              }
              if (mode === "student-renamed") {
                studentRepo.upsert({ ...stu, fullName: "Nguyen Mai" });
              }
              return PNG_A;
            },
          },
        });

        const s14 = spckSessionRepo.findOne(cid, "E", 14)!;
        const diskFiles = fs.readdirSync(od);
        if (mode === "active-control") {
          assert.equal(summary.results[0]?.status, "APPLIED_DRIVE");
          assert.equal(listPhotos, 2, "Must re-list Drive folder once before commit");
          assert.equal(s14.draftVersion, 5);
          assert.ok(diskFiles.includes("thumb_gdrive_IMG_DRIVE_PROBE_001.png"));
        } else if (mode === "dupe-1") {
          assert.equal(summary.results[0]?.status, "SKIPPED");
          assert.equal(dlCount, 0);
          assert.equal(s14.draftVersion, 4);
          assert.equal(diskFiles.length, 0);
        } else {
          assert.equal(summary.results[0]?.status, "FAILED", `mode=${mode} must FAIL`);
          assert.equal(summary.failedCount, 1, `mode=${mode}`);
          assert.equal(s14.draftVersion, 4, `mode=${mode} must preserve draftVersion=4`);
          assert.equal(s14.thumbnailPath, defaultLogoPath, `mode=${mode} must preserve old thumb`);
          assert.equal(diskFiles.length, 0, `mode=${mode} must write 0 files`);
        }
      }

      // Multi-student cached-path live re-list: S1 downloads, while S2's cached Drive file is
      // duplicated/renamed on Drive during S1's download -> S2 MUST NOT commit!
      for (const cachedMode of ["cached-dup", "cached-rename"] as const) {
        const cid = `VT-C4K-CACHED-${cachedMode.toUpperCase()}`;
        const d1 = path.join(tempRoot, cid, "S1");
        const d2 = path.join(tempRoot, cid, "S2");
        const od1 = path.join(d1, "_spck_owner_uploads");
        const od2 = path.join(d2, "_spck_owner_uploads");
        fs.mkdirSync(od1, { recursive: true });
        fs.mkdirSync(od2, { recursive: true });
        fs.writeFileSync(path.join(od2, "thumb_gdrive_IMG_S2_CACHED.png"), PNG_A);
        studentRepo.upsert({ classId: cid, studentId: "S1", fullName: "An Nhiên", isActive: 1 });
        studentRepo.upsert({ classId: cid, studentId: "S2", fullName: "Bảo Khang", isActive: 1 });
        for (const [sid, d] of [
          ["S1", d1],
          ["S2", d2],
        ] as const) {
          db.prepare(
            "INSERT INTO spck_uploads(classId,studentId,localFolderPath,thumbnailPath,isConfirmedByTeacher) VALUES (?,?,?,?,1)"
          ).run(cid, sid, d, defaultLogoPath);
          db.prepare(
            "INSERT INTO spck_session_submissions(classId,studentId,sessionNumber,localFolderPath,thumbnailPath,isConfirmedByTeacher,draftStatus,draftVersion) VALUES (?,?,14,?,?,1,'WAITING_APPROVAL',4)"
          ).run(cid, sid, d, defaultLogoPath);
        }

        const batchFiles = [
          { id: "IMG_S1_FRESH001", name: "An Nhiên.png", isFolder: false },
          { id: "IMG_S2_CACHED", name: "Bảo Khang.png", isFolder: false },
        ];
        const res = await syncClassStudentThumbnailsFromGoogleDrive({
          classId: cid,
          sessionNumber: 14,
          forceRedownload: false,
          _testDriveProvider: {
            listFolder: async (id) =>
              id === DEFAULT_SPCK_STUDENT_THUMBNAIL_FOLDER_ID
                ? [{ id: "FLD_BATCH_C", name: cid, isFolder: true }]
                : batchFiles.map((f) => ({ ...f })),
            downloadFile: async () => {
              if (cachedMode === "cached-dup") {
                batchFiles.push({
                  id: "IMG_S2_CACHED_DUP",
                  name: "Bảo Khang.png",
                  isFolder: false,
                });
              } else {
                batchFiles[1] = {
                  id: "IMG_S2_CACHED",
                  name: "Người Khác.png",
                  isFolder: false,
                };
              }
              return PNG_A;
            },
          },
        });
        assert.equal(res.results.find((r) => r.studentId === "S1")?.status, "APPLIED_DRIVE");
        assert.equal(
          res.results.find((r) => r.studentId === "S2")?.status,
          "FAILED",
          `Cached student S2 must FAIL on ${cachedMode}`
        );
        assert.equal(spckSessionRepo.findOne(cid, "S2", 14)?.draftVersion, 4);
        assert.equal(spckSessionRepo.findOne(cid, "S2", 14)?.thumbnailPath, defaultLogoPath);
      }
    }
    console.log("  -> PASS V3934-DRV-02.");

    // =========================================================================
    // [V3934-DRV-03] G10 Drive Part: stopEpoch Across Stop & Stop+Resume
    // =========================================================================
    console.log(
      "3. [V3934-DRV-03] Testing G10 Drive stopEpoch across stop, stop-resume, relist & queued sync..."
    );
    {
      const setupStopCase = (cid: string) => {
        const folder = path.join(tempRoot, cid, "E");
        const od = path.join(folder, "_spck_owner_uploads");
        fs.mkdirSync(od, { recursive: true });
        studentRepo.upsert({ classId: cid, studentId: "E", fullName: "Lan Mai", isActive: 1 });
        db.prepare(
          "INSERT INTO spck_uploads(classId,studentId,localFolderPath,thumbnailPath,isConfirmedByTeacher) VALUES (?,?,?,?,1)"
        ).run(cid, "E", folder, defaultLogoPath);
        db.prepare(
          "INSERT INTO spck_session_submissions(classId,studentId,sessionNumber,localFolderPath,thumbnailPath,isConfirmedByTeacher,draftStatus,draftVersion) VALUES (?,?,14,?,?,1,'WAITING_APPROVAL',4)"
        ).run(cid, "E", folder, defaultLogoPath);
        return { folder, od };
      };

      // Case A: stop, stop-resume during download, stop-resume during pre-commit re-list
      for (const stopMode of ["stop", "stop-resume", "stop-resume-relist"] as const) {
        const cid = `VT-C4K-G10-${stopMode.toUpperCase()}`;
        const { od } = setupStopCase(cid);
        const epochBefore = taskQueue.getStatus().stopEpoch;
        let listCalls = 0;
        let caughtErr = "";
        try {
          await syncClassStudentThumbnailsFromGoogleDrive({
            classId: cid,
            sessionNumber: 14,
            forceRedownload: true,
            _testDriveProvider: {
              listFolder: async (id) => {
                if (id === DEFAULT_SPCK_STUDENT_THUMBNAIL_FOLDER_ID) {
                  return [{ id: "FLD_G10", name: cid, isFolder: true }];
                }
                listCalls++;
                if (stopMode === "stop-resume-relist" && listCalls === 2) {
                  taskQueue.stopQueue();
                  await new Promise((r) => setTimeout(r, 15));
                  taskQueue.resumeQueue();
                }
                return [{ id: "IMG_G10_001", name: "Lan Mai.png", isFolder: false }];
              },
              downloadFile: async () => {
                if (stopMode === "stop" || stopMode === "stop-resume") {
                  taskQueue.stopQueue();
                  await new Promise((r) => setTimeout(r, 15));
                }
                if (stopMode === "stop-resume") {
                  taskQueue.resumeQueue();
                  await new Promise((r) => setTimeout(r, 15));
                }
                return PNG_A;
              },
            },
          });
        } catch (err) {
          caughtErr = err instanceof Error ? err.message : String(err);
        } finally {
          if (taskQueue.getStatus().isStopped) {
            taskQueue.resumeQueue();
          }
        }

        assert.ok(
          caughtErr.includes("Stop Bot"),
          `mode=${stopMode} must throw DriveThumbStoppedError (got '${caughtErr}')`
        );
        assert.ok(taskQueue.getStatus().stopEpoch > epochBefore);
        assert.equal(spckSessionRepo.findOne(cid, "E", 14)?.draftVersion, 4);
        assert.equal(spckSessionRepo.findOne(cid, "E", 14)?.thumbnailPath, defaultLogoPath);
        assert.equal(fs.readdirSync(od).length, 0);
      }

      // Case B: Queued second sync on same class MUST also abort when Stop+Resume fires during first sync,
      // while a brand-new sync started AFTER resume succeeds cleanly!
      {
        const cidQ = "VT-C4K-G10-QUEUED";
        const { od } = setupStopCase(cidQ);
        let releaseDownload1!: () => void;
        const download1Started = new Promise<void>((res) => {
          // resolved inside downloadFile
          void res;
        });
        let signalDl1Started!: () => void;
        const dl1StartedGate = new Promise<void>((r) => {
          signalDl1Started = r;
        });
        const dl1ReleaseGate = new Promise<void>((r) => {
          releaseDownload1 = r;
        });
        void download1Started;

        const sync1Promise = syncClassStudentThumbnailsFromGoogleDrive({
          classId: cidQ,
          sessionNumber: 14,
          forceRedownload: true,
          _testDriveProvider: {
            listFolder: async (id) =>
              id === DEFAULT_SPCK_STUDENT_THUMBNAIL_FOLDER_ID
                ? [{ id: "FLD_Q", name: cidQ, isFolder: true }]
                : [{ id: "IMG_Q_001", name: "Lan Mai.png", isFolder: false }],
            downloadFile: async () => {
              signalDl1Started();
              await dl1ReleaseGate;
              return PNG_A;
            },
          },
        });

        await dl1StartedGate;
        // Enqueue sync #2 BEFORE stop+resume
        let sync2DlCalls = 0;
        const sync2Promise = syncClassStudentThumbnailsFromGoogleDrive({
          classId: cidQ,
          sessionNumber: 14,
          forceRedownload: true,
          _testDriveProvider: {
            listFolder: async (id) =>
              id === DEFAULT_SPCK_STUDENT_THUMBNAIL_FOLDER_ID
                ? [{ id: "FLD_Q", name: cidQ, isFolder: true }]
                : [{ id: "IMG_Q_001", name: "Lan Mai.png", isFolder: false }],
            downloadFile: async () => {
              sync2DlCalls++;
              return PNG_A;
            },
          },
        });

        taskQueue.stopQueue();
        taskQueue.resumeQueue();
        releaseDownload1();

        let err1 = "";
        let err2 = "";
        try {
          await sync1Promise;
        } catch (e) {
          err1 = e instanceof Error ? e.message : String(e);
        }
        try {
          await sync2Promise;
        } catch (e) {
          err2 = e instanceof Error ? e.message : String(e);
        }

        assert.ok(err1.includes("Stop Bot"), "sync1 must abort on stop-resume");
        assert.ok(err2.includes("Stop Bot"), "queued sync2 must abort on stop-resume");
        assert.equal(sync2DlCalls, 0, "queued sync2 must trigger 0 downloads");
        assert.equal(spckSessionRepo.findOne(cidQ, "E", 14)?.draftVersion, 4);
        assert.equal(fs.readdirSync(od).length, 0);

        // Fresh sync started AFTER resume MUST capture the new stopEpoch and succeed!
        const freshRes = await syncClassStudentThumbnailsFromGoogleDrive({
          classId: cidQ,
          sessionNumber: 14,
          forceRedownload: true,
          _testDriveProvider: {
            listFolder: async (id) =>
              id === DEFAULT_SPCK_STUDENT_THUMBNAIL_FOLDER_ID
                ? [{ id: "FLD_Q", name: cidQ, isFolder: true }]
                : [{ id: "IMG_Q_001", name: "Lan Mai.png", isFolder: false }],
            downloadFile: async () => PNG_A,
          },
        });
        assert.equal(freshRes.results[0]?.status, "APPLIED_DRIVE");
        assert.equal(spckSessionRepo.findOne(cidQ, "E", 14)?.draftVersion, 5);
        assert.ok(fs.readdirSync(od).includes("thumb_gdrive_IMG_Q_001.png"));
      }
    }
    console.log("  -> PASS V3934-DRV-03.");

    // =========================================================================
    // [V3934-DRV-04] G14: Incremental Robotics Seeding
    // =========================================================================
    console.log("4. [V3934-DRV-04] Testing G14 incremental Robotics seeding...");
    {
      // 4a. Exact seed33.cjs scenarios: control, partial, subset
      for (const [idx, mode] of (["control", "partial", "subset"] as const).entries()) {
        const cid = `VT-C4K-SEMIA${20 + idx}`;
        const names = ["Mai Anh", "Minh Tu"];
        const pics = names.map((name, i) => {
          studentRepo.upsert({ classId: cid, studentId: `S${i}`, fullName: name, isActive: 1 });
          return { id: `PHOTO_G14_${idx}_${i}`, name: `${name}.png`, isFolder: false };
        });

        // Run 0
        const targets0 = mode === "subset" ? ["S0"] : undefined;
        const files0 = mode === "partial" ? pics.slice(0, 1) : pics;
        const res0 = await syncClassStudentThumbnailsFromGoogleDrive({
          classId: cid,
          studentIds: targets0,
          sessionNumber: 14,
          seedMissingActiveStudents: true,
          _testDriveProvider: {
            listFolder: async (id) =>
              id === DEFAULT_SPCK_STUDENT_THUMBNAIL_FOLDER_ID
                ? [{ id: `FLD_G14_${idx}`, name: cid, isFolder: true }]
                : files0,
            downloadFile: async () => PNG_A,
          },
        });
        if (mode === "control") {
          assert.equal(res0.matchedFromDriveCount, 2);
          assert.deepEqual(
            res0.results.map((r) => r.studentId).sort(),
            ["S0", "S1"]
          );
          assert.equal(spckUploadRepo.findByClass(cid).length, 2);
          continue;
        }

        // For partial & subset run 0: ONLY S0 must exist!
        assert.equal(res0.matchedFromDriveCount, 1);
        assert.deepEqual(
          res0.results.map((r) => r.studentId),
          ["S0"]
        );
        assert.deepEqual(
          spckUploadRepo.findByClass(cid).map((r) => r.studentId),
          ["S0"]
        );
        const s1DirBefore = path.resolve(tempRoot, "data", "spck_youtube", cid, "S1");
        assert.equal(fs.existsSync(s1DirBefore), false, `${mode} n=0 must NOT create S1 folder!`);

        // Run 1: S1 photo now available (partial) OR S1 requested (subset)
        const targets1 = mode === "subset" ? ["S1"] : undefined;
        const res1 = await syncClassStudentThumbnailsFromGoogleDrive({
          classId: cid,
          studentIds: targets1,
          sessionNumber: 14,
          seedMissingActiveStudents: true,
          _testDriveProvider: {
            listFolder: async (id) =>
              id === DEFAULT_SPCK_STUDENT_THUMBNAIL_FOLDER_ID
                ? [{ id: `FLD_G14_${idx}`, name: cid, isFolder: true }]
                : pics,
            downloadFile: async () => PNG_A,
          },
        });
        const dbAfter1 = spckUploadRepo.findByClass(cid);
        assert.deepEqual(
          dbAfter1.map((r) => r.studentId).sort(),
          ["S0", "S1"],
          `${mode} n=1 must seed S1 alongside S0!`
        );
        assert.equal(fs.existsSync(s1DirBefore), true);
        if (mode === "partial") {
          assert.equal(res1.matchedFromDriveCount, 2);
          assert.deepEqual(
            res1.results.map((r) => r.studentId).sort(),
            ["S0", "S1"]
          );
          assert.equal(res1.results.find((r) => r.studentId === "S0")?.status, "CACHED_DRIVE");
          assert.equal(res1.results.find((r) => r.studentId === "S1")?.status, "APPLIED_DRIVE");
        } else {
          assert.equal(res1.matchedFromDriveCount, 1);
          assert.deepEqual(
            res1.results.map((r) => r.studentId),
            ["S1"]
          );
          assert.equal(res1.results[0]?.status, "APPLIED_DRIVE");
        }
      }

      // 4b. Guards: inactive student never seeded, ambiguous student never seeded until deduplicated,
      //     and existing VERIFIED S0 preserved when S1 is seeded later!
      {
        const cid = "VT-ROB-ARMB30";
        studentRepo.upsert({ classId: cid, studentId: "S0", fullName: "Mai Anh", isActive: 1 });
        studentRepo.upsert({ classId: cid, studentId: "S1", fullName: "Minh Tu", isActive: 1 });
        studentRepo.upsert({ classId: cid, studentId: "S2_INACT", fullName: "Ngọc Hân", isActive: 0 });
        studentRepo.upsert({ classId: cid, studentId: "S3_AMB", fullName: "Gia Bảo", isActive: 1 });

        // Pre-existing VERIFIED S0
        const s0Dir = path.join(tempRoot, cid, "S0");
        const s0Od = path.join(s0Dir, "_spck_owner_uploads");
        fs.mkdirSync(s0Od, { recursive: true });
        const s0Thumb = path.join(s0Od, "thumb_manual_s0.png");
        fs.writeFileSync(s0Thumb, PNG_B);
        db.prepare(
          "INSERT INTO spck_uploads(classId,studentId,localFolderPath,isConfirmedByTeacher,thumbnailPath,status) VALUES (?,?,?,1,?,'VERIFIED')"
        ).run(cid, "S0", s0Dir, s0Thumb);
        db.prepare(
          "INSERT INTO spck_session_submissions(classId,studentId,sessionNumber,localFolderPath,isConfirmedByTeacher,thumbnailPath,draftStatus,draftVersion,lastVerifiedAt,projectTitle,teacherComment) VALUES (?,?,14,?,1,?,'VERIFIED',5,'2026-12-15 00:00:00','SPCK S0','OK')"
        ).run(cid, "S0", s0Dir, s0Thumb);

        const driveFiles = [
          { id: "P_S0_0001", name: "Mai Anh.png", isFolder: false },
          { id: "P_S1_0001", name: "Minh Tu.png", isFolder: false },
          { id: "P_S2_0001", name: "Ngọc Hân.png", isFolder: false },
          { id: "P_S3_0001", name: "Gia Bảo.png", isFolder: false },
          { id: "P_S3_0002", name: "Gia Bảo.png", isFolder: false },
        ];
        const res = await syncClassStudentThumbnailsFromGoogleDrive({
          classId: cid,
          sessionNumber: 14,
          seedMissingActiveStudents: true,
          _testDriveProvider: {
            listFolder: async (id) =>
              id === DEFAULT_SPCK_STUDENT_THUMBNAIL_FOLDER_ID
                ? [{ id: "FLD_ARMB30", name: cid, isFolder: true }]
                : driveFiles,
            downloadFile: async () => PNG_A,
          },
        });

        const idsInDb = spckUploadRepo
          .findByClass(cid)
          .map((r) => r.studentId)
          .sort();
        assert.deepEqual(
          idsInDb,
          ["S0", "S1"],
          "Only existing S0 + uniquely matched active S1 should be in spck_uploads (not inactive S2 or ambiguous S3)!"
        );
        assert.equal(res.results.find((r) => r.studentId === "S0")?.status, "SKIPPED");
        assert.equal(spckSessionRepo.findOne(cid, "S0", 14)?.draftStatus, "VERIFIED");
        assert.equal(spckSessionRepo.findOne(cid, "S0", 14)?.thumbnailPath, s0Thumb);
        assert.equal(res.results.find((r) => r.studentId === "S1")?.status, "APPLIED_DRIVE");

        // Now deduplicate S3's photo -> next sync seeds & applies S3 cleanly!
        driveFiles.pop();
        const res2 = await syncClassStudentThumbnailsFromGoogleDrive({
          classId: cid,
          sessionNumber: 14,
          seedMissingActiveStudents: true,
          _testDriveProvider: {
            listFolder: async (id) =>
              id === DEFAULT_SPCK_STUDENT_THUMBNAIL_FOLDER_ID
                ? [{ id: "FLD_ARMB30", name: cid, isFolder: true }]
                : driveFiles,
            downloadFile: async () => PNG_A,
          },
        });
        assert.deepEqual(
          spckUploadRepo
            .findByClass(cid)
            .map((r) => r.studentId)
            .sort(),
          ["S0", "S1", "S3_AMB"]
        );
        assert.equal(res2.results.find((r) => r.studentId === "S3_AMB")?.status, "APPLIED_DRIVE");
        assert.equal(spckSessionRepo.findOne(cid, "S0", 14)?.draftStatus, "VERIFIED");
      }
    }
    console.log("  -> PASS V3934-DRV-04.");

    console.log(
      "\n=== ALL AUDIT v3.9.34 DRIVE TESTS (V3934-DRV-01 -> V3934-DRV-04) PASSED 100% ==="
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
  console.error("❌ FAIL test-audit-v3934-drive:", err);
  process.exit(1);
});
