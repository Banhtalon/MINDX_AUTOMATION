/**
 * MINDX AUTOMATION BOT - ISOLATED REGRESSION SUITE FOR AUDIT v3.9.33 (DRIVE SYNC)
 * Covers Audit v3.9.32 findings:
 * - [V3933-DRV-01] F09 Drive `other-campus` & `short-ok` control (campus/track prefix isolation + preservation)
 * - [V3933-DRV-02] F09 Drive `class-ambiguous` (duplicate exact/descriptive class folders abort cleanly)
 * - [V3933-DRV-03] F09 Drive `dupe-1` / `dupe-2` + all-pass duplicate photo tie rejection
 * - [V3933-DRV-04] F10 `deactivated`, `name-added`, `stop`, multi-student cached-path guard + controls
 * - [V3933-DRV-05] F12 Drive `robotics-subset`, `s12-before-s14`, `s13-before-s14` + `no-get-control`
 *
 * 100% isolated in `os.tmpdir()`. Zero touches to real `data/` or live network.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-v3933-drive-"));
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
  throw new Error("Network not allowed in isolated test-audit-v3933-drive.ts");
}) as typeof fetch;

async function runTests(): Promise<void> {
  const { closeDb, getDb, spckSessionRepo, spckUploadRepo, studentRepo } = await import(
    "../src/lib/db/sqlite"
  );
  const {
    DEFAULT_SPCK_STUDENT_THUMBNAIL_FOLDER_ID,
    matchDriveClassSubfolder,
    matchDrivePhotosToStudents,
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
    // [V3933-DRV-01] F09 `other-campus` & `short-ok`
    // =========================================================================
    console.log("1. [V3933-DRV-01] Testing F09 campus-prefix isolation (other-campus vs short-ok)...");
    {
      // Unit checks on resolveDriveClassSubfolder & matchDriveClassSubfolder
      const otherCampusCases = [
        "HN-C4K-GI31",
        "HCM-C4K-GI31",
        "DN-C4K-GI31",
        "SG-C4K-GI31",
        "HN-GI31",
        "XY-C4K-GI31",
        "Q7-C4K-GI31",
        "Q10-C4K-GI31",
        "HN1-C4K-GI31",
        "HCM2-C4K-GI31",
        "CS2-C4K-GI31",
        "D7-C4K-GI31",
        "BT1-C4K-GI31",
        "TD2-C4K-GI31",
        "Q7-GI31",
        "HN1-GI31",
        "Lớp HN-GI31 - Demo Day",
        "Lớp XY-GI31 - Demo",
        "Lớp Q7-GI31 - Demo",
        "Lớp Q7 GI31 - Demo",
        "Lớp Q7-C4K-GI31 - Demo",
        "VT-ROB-GI31",
        "VT-C4K-GI310",
      ];
      for (const badName of otherCampusCases) {
        const res = resolveDriveClassSubfolder("VT-C4K-GI31", [
          { id: `FLD_${badName}`, name: badName, isFolder: true },
        ]);
        assert.equal(
          res.status,
          "NOT_FOUND",
          `VT-C4K-GI31 must NOT match folder '${badName}'!`
        );
        assert.equal(
          matchDriveClassSubfolder("VT-C4K-GI31", [
            { id: `FLD_${badName}`, name: badName, isFolder: true },
          ]),
          null
        );
      }

      // Reverse direction: alphanumeric campus classId must reject VT & other campuses while accepting short/same-campus
      assert.equal(
        resolveDriveClassSubfolder("Q7-C4K-GI31", [
          { id: "FLD_VT_REV", name: "VT-C4K-GI31", isFolder: true },
        ]).status,
        "NOT_FOUND"
      );
      assert.equal(
        resolveDriveClassSubfolder("HN1-C4K-GI31", [
          { id: "FLD_VT_REV2", name: "VT-C4K-GI31", isFolder: true },
        ]).status,
        "NOT_FOUND"
      );
      assert.equal(
        resolveDriveClassSubfolder("HN1-C4K-GI31", [
          { id: "FLD_HN2_REV", name: "HN2-C4K-GI31", isFolder: true },
        ]).status,
        "NOT_FOUND"
      );
      assert.equal(
        resolveDriveClassSubfolder("HN1-C4K-GI31", [
          { id: "FLD_HN1_OTHER", name: "HN1-C4K-JSB16", isFolder: true },
        ]).status,
        "NOT_FOUND"
      );
      assert.equal(
        resolveDriveClassSubfolder("HN1-C4K-GI31", [
          { id: "FLD_SHORT_HN1", name: "GI31", isFolder: true },
        ]).status,
        "MATCHED"
      );
      assert.equal(
        resolveDriveClassSubfolder("Q7-C4K-GI31", [
          { id: "FLD_Q7_SELF", name: "Lớp Q7-C4K-GI31 - Demo", isFolder: true },
        ]).status,
        "MATCHED"
      );
      // Suffix classId (`CSA04-HB`) rejects alphanumeric other-campus hyphen-attached folder
      assert.equal(
        resolveDriveClassSubfolder("VT-C4K-CSA04-HB", [
          { id: "FLD_TD2_HB", name: "Lớp TD2-CSA04-HB - Demo", isFolder: true },
        ]).status,
        "NOT_FOUND"
      );

      // Valid unprefixed short, descriptive & year-prefixed folder names MUST still match (`short-ok`)
      for (const goodName of [
        "GI30",
        "C4K-GI30",
        "VT-C4K-GI30",
        "Lớp GI30 - Demo Day",
        "Lớp C4K-GI30 - Demo Day",
        "Ảnh học viên GI30",
        "2026 - C4K-GI30",
        "01 - GI30",
      ]) {
        const res = resolveDriveClassSubfolder("VT-C4K-GI30", [
          { id: `FLD_OK_${goodName}`, name: goodName, isFolder: true },
        ]);
        assert.equal(
          res.status,
          "MATCHED",
          `VT-C4K-GI30 MUST accept valid folder '${goodName}'!`
        );
        assert.equal(res.folder?.name, goodName);
      }

      // When BOTH other-campus (incl. alphanumeric) and own-class exist, own-class wins cleanly
      const mixedRes = resolveDriveClassSubfolder("VT-C4K-GI31", [
        { id: "FLD_HN", name: "HN-C4K-GI31", isFolder: true },
        { id: "FLD_Q7", name: "Q7-C4K-GI31", isFolder: true },
        { id: "FLD_VT", name: "Lớp GI31 - Demo Day", isFolder: true },
      ]);
      assert.equal(mixedRes.status, "MATCHED");
      assert.equal(mixedRes.folder?.id, "FLD_VT");

      // Full sync for `other-campus` (both alphabetic HN-C4K-GI31 AND alphanumeric Q7-C4K-GI31)
      // preserves APPROVED S14 & old file with 0 downloads
      const cidOther = "VT-C4K-GI31";
      const stuDirOther = path.join(tempRoot, cidOther, "E");
      const ownerDirOther = path.join(stuDirOther, "_spck_owner_uploads");
      fs.mkdirSync(ownerDirOther, { recursive: true });
      const oldThumbOther = path.join(ownerDirOther, "thumb_gdrive_OLD_IMAGE_000001.png");
      fs.writeFileSync(oldThumbOther, PNG_B);
      studentRepo.upsert({ classId: cidOther, studentId: "E", fullName: "Mai Anh", isActive: 1 });
      db.prepare(
        "INSERT INTO spck_uploads(classId,studentId,localFolderPath,isConfirmedByTeacher,thumbnailPath) VALUES (?,?,?,1,?)"
      ).run(cidOther, "E", stuDirOther, oldThumbOther);
      db.prepare(
        "INSERT INTO spck_session_submissions(classId,studentId,sessionNumber,localFolderPath,isConfirmedByTeacher,thumbnailPath,draftStatus,draftVersion,projectTitle,teacherComment) VALUES (?,?,14,?,1,?,'WAITING_APPROVAL',4,'Example','Comment')"
      ).run(cidOther, "E", stuDirOther, oldThumbOther);
      const appOther = spckSessionRepo.approveSessionDraft(cidOther, "E", 14, 4);
      assert.equal(appOther.success, true);

      for (const foreignFolderName of ["HN-C4K-GI31", "Q7-C4K-GI31", "HN1-C4K-GI31"] as const) {
        let dlOther = 0;
        const syncOther = await syncClassStudentThumbnailsFromGoogleDrive({
          classId: cidOther,
          sessionNumber: 14,
          forceRedownload: true,
          _testDriveProvider: {
            listFolder: async (id) =>
              id === DEFAULT_SPCK_STUDENT_THUMBNAIL_FOLDER_ID
                ? [{ id: `FLD_${foreignFolderName}`, name: foreignFolderName, isFolder: true }]
                : [{ id: `NEW_IMG_${foreignFolderName}`, name: "Mai Anh.png", isFolder: false }],
            downloadFile: async () => {
              dlOther++;
              return PNG_A;
            },
          },
        });
        assert.equal(dlOther, 0, `${foreignFolderName} must trigger 0 downloads!`);
        assert.equal(syncOther.classSubfolderFound, false);
        assert.equal(syncOther.results[0]?.status, "SKIPPED");
        assert.ok(syncOther.warnings.some((w) => w.includes(foreignFolderName)));
        assert.equal(spckSessionRepo.findOne(cidOther, "E", 14)?.draftStatus, "APPROVED");
        assert.equal(fs.existsSync(oldThumbOther), true);
      }

      // Full sync control for `short-ok` (`GI30`) applies cleanly
      const cidShort = "VT-C4K-GI30";
      const stuDirShort = path.join(tempRoot, cidShort, "E");
      const ownerDirShort = path.join(stuDirShort, "_spck_owner_uploads");
      fs.mkdirSync(ownerDirShort, { recursive: true });
      const oldThumbShort = path.join(ownerDirShort, "thumb_gdrive_OLD_IMAGE_000001.png");
      fs.writeFileSync(oldThumbShort, PNG_B);
      studentRepo.upsert({ classId: cidShort, studentId: "E", fullName: "Mai Anh", isActive: 1 });
      db.prepare(
        "INSERT INTO spck_uploads(classId,studentId,localFolderPath,isConfirmedByTeacher,thumbnailPath) VALUES (?,?,?,1,?)"
      ).run(cidShort, "E", stuDirShort, oldThumbShort);
      db.prepare(
        "INSERT INTO spck_session_submissions(classId,studentId,sessionNumber,localFolderPath,isConfirmedByTeacher,thumbnailPath,draftStatus,draftVersion,projectTitle,teacherComment) VALUES (?,?,14,?,1,?,'WAITING_APPROVAL',4,'Example','Comment')"
      ).run(cidShort, "E", stuDirShort, oldThumbShort);
      assert.equal(spckSessionRepo.approveSessionDraft(cidShort, "E", 14, 4).success, true);

      const syncShort = await syncClassStudentThumbnailsFromGoogleDrive({
        classId: cidShort,
        sessionNumber: 14,
        forceRedownload: true,
        _testDriveProvider: {
          listFolder: async (id) =>
            id === DEFAULT_SPCK_STUDENT_THUMBNAIL_FOLDER_ID
              ? [{ id: "FLD_SHORT_GI30", name: "GI30", isFolder: true }]
              : [{ id: "NEW_GI30_IMG_001", name: "Mai Anh.png", isFolder: false }],
          downloadFile: async () => PNG_A,
        },
      });
      assert.equal(syncShort.classSubfolderFound, true);
      assert.equal(syncShort.classSubfolderName, "GI30");
      assert.equal(syncShort.results[0]?.status, "APPLIED_DRIVE");
    }
    console.log("  -> PASS V3933-DRV-01.");

    // =========================================================================
    // [V3933-DRV-02] F09 `class-ambiguous`
    // =========================================================================
    console.log("2. [V3933-DRV-02] Testing F09 ambiguous class subfolders...");
    {
      // Two exact fullCode folders + one shortCode folder MUST stay AMBIGUOUS (no fallback to shortCode!)
      const ambWithShort = resolveDriveClassSubfolder("VT-C4K-GI32", [
        { id: "FLD_A", name: "VT-C4K-GI32", isFolder: true },
        { id: "FLD_B", name: "VT-C4K-GI32", isFolder: true },
        { id: "FLD_SHORT", name: "GI32", isFolder: true },
      ]);
      assert.equal(ambWithShort.status, "AMBIGUOUS");
      assert.equal(ambWithShort.folder, null);
      assert.equal(ambWithShort.candidates.length, 2);

      // Two descriptive folders also AMBIGUOUS
      const ambDesc = resolveDriveClassSubfolder("VT-C4K-GI32", [
        { id: "FLD_D1", name: "Lớp GI32 - Nhóm 1", isFolder: true },
        { id: "FLD_D2", name: "Lớp GI32 - Nhóm 2", isFolder: true },
      ]);
      assert.equal(ambDesc.status, "AMBIGUOUS");
      assert.equal(ambDesc.candidates.length, 2);

      // Full sync on `class-ambiguous` aborts with SKIPPED, 0 downloads, APPROVED preserved, old file intact
      const cidAmb = "VT-C4K-GI32";
      const stuDirAmb = path.join(tempRoot, cidAmb, "E");
      const ownerDirAmb = path.join(stuDirAmb, "_spck_owner_uploads");
      fs.mkdirSync(ownerDirAmb, { recursive: true });
      const oldThumbAmb = path.join(ownerDirAmb, "thumb_gdrive_OLD_IMAGE_000001.png");
      fs.writeFileSync(oldThumbAmb, PNG_B);
      studentRepo.upsert({ classId: cidAmb, studentId: "E", fullName: "Mai Anh", isActive: 1 });
      db.prepare(
        "INSERT INTO spck_uploads(classId,studentId,localFolderPath,isConfirmedByTeacher,thumbnailPath) VALUES (?,?,?,1,?)"
      ).run(cidAmb, "E", stuDirAmb, oldThumbAmb);
      db.prepare(
        "INSERT INTO spck_session_submissions(classId,studentId,sessionNumber,localFolderPath,isConfirmedByTeacher,thumbnailPath,draftStatus,draftVersion,projectTitle,teacherComment) VALUES (?,?,14,?,1,?,'WAITING_APPROVAL',4,'Example','Comment')"
      ).run(cidAmb, "E", stuDirAmb, oldThumbAmb);
      assert.equal(spckSessionRepo.approveSessionDraft(cidAmb, "E", 14, 4).success, true);

      let dlAmb = 0;
      const syncAmb = await syncClassStudentThumbnailsFromGoogleDrive({
        classId: cidAmb,
        sessionNumber: 14,
        forceRedownload: true,
        _testDriveProvider: {
          listFolder: async (id) =>
            id === DEFAULT_SPCK_STUDENT_THUMBNAIL_FOLDER_ID
              ? [
                  { id: "mock_folder_001", name: cidAmb, isFolder: true },
                  { id: "mock_folder_002", name: cidAmb, isFolder: true },
                ]
              : [{ id: "NEW_IMG_AMB", name: "Mai Anh.png", isFolder: false }],
          downloadFile: async () => {
            dlAmb++;
            return PNG_A;
          },
        },
      });
      assert.equal(dlAmb, 0);
      assert.equal(syncAmb.classSubfolderFound, false);
      assert.equal(syncAmb.results[0]?.status, "SKIPPED");
      assert.ok(
        syncAmb.warnings.some(
          (w) => w.includes("mock_folder_001") && w.includes("mock_folder_002")
        ),
        "Ambiguous class folder warning must list candidate IDs!"
      );
      assert.equal(spckSessionRepo.findOne(cidAmb, "E", 14)?.draftStatus, "APPROVED");
      assert.equal(spckUploadRepo.findOne(cidAmb, "E")?.thumbnailPath, oldThumbAmb);
      assert.equal(fs.existsSync(oldThumbAmb), true);
    }
    console.log("  -> PASS V3933-DRV-02.");

    // =========================================================================
    // [V3933-DRV-03] F09 `dupe-1` / `dupe-2` + All-Pass Duplicate Photo Ties
    // =========================================================================
    console.log("3. [V3933-DRV-03] Testing F09 duplicate Drive photo rejection (dupe-1/dupe-2 & all passes)...");
    {
      const stuRoster = [{ studentId: "E", fullName: "Lan Mai", isActive: 1 }];
      const f1 = { id: "IMG_DRIVE_PROBE_001", name: "Lan Mai.png", isFolder: false };
      const f2 = { id: "IMG_DRIVE_PROBE_002", name: "Lan Mai.png", isFolder: false };

      // Same deterministic ambiguous result regardless of Drive file order
      const m1 = matchDrivePhotosToStudents([f1, f2], stuRoster, "VT-C4K-GI40");
      const m2 = matchDrivePhotosToStudents([f2, f1], stuRoster, "VT-C4K-GI40");
      assert.equal(m1.matchedByStudentId.size, 0);
      assert.equal(m2.matchedByStudentId.size, 0);
      assert.equal(m1.ambiguousReasonByStudentId.get("E"), m2.ambiguousReasonByStudentId.get("E"));
      assert.ok(m1.ambiguousWarnings[0]?.includes("IMG_DRIVE_PROBE_001"));
      assert.ok(m1.ambiguousWarnings[0]?.includes("IMG_DRIVE_PROBE_002"));

      // Different extension & copy suffix ties in Pass 1A
      const extTie = matchDrivePhotosToStudents(
        [
          { id: "ID_PNG", name: "Lan Mai.png", isFolder: false },
          { id: "ID_JPG", name: "Lan Mai.jpg", isFolder: false },
        ],
        stuRoster
      );
      assert.equal(extTie.matchedByStudentId.size, 0);
      assert.ok(extTie.ambiguousReasonByStudentId.has("E"));

      const copyTie = matchDrivePhotosToStudents(
        [
          { id: "ID_ORIG", name: "Lan Mai.png", isFolder: false },
          { id: "ID_COPY", name: "Lan Mai (1).png", isFolder: false },
        ],
        stuRoster
      );
      assert.equal(copyTie.matchedByStudentId.size, 0);
      assert.ok(copyTie.ambiguousReasonByStudentId.has("E"));

      // Pass 1B ASCII tie
      const asciiTie = matchDrivePhotosToStudents(
        [
          { id: "ID_A1", name: "Lan Mai.png", isFolder: false },
          { id: "ID_A2", name: "Lan Mai.jpg", isFolder: false },
        ],
        [{ studentId: "E", fullName: "Nguyễn Lân Mãi", isActive: 1 }]
      );
      assert.equal(asciiTie.matchedByStudentId.size, 0);
      assert.ok(asciiTie.ambiguousReasonByStudentId.has("E"));

      // Pass 1C single-token tie
      const singleTie = matchDrivePhotosToStudents(
        [
          { id: "ID_S1", name: "Khang.png", isFolder: false },
          { id: "ID_S2", name: "Khang.jpg", isFolder: false },
        ],
        [{ studentId: "E", fullName: "Nguyễn Minh Khang", isActive: 1 }]
      );
      assert.equal(singleTie.matchedByStudentId.size, 0);
      assert.ok(singleTie.ambiguousReasonByStudentId.has("E"));

      // Pass 2 unique-given tie
      const pass2Tie = matchDrivePhotosToStudents(
        [
          { id: "ID_P1", name: "Tuấn Kiệt.png", isFolder: false },
          { id: "ID_P2", name: "Hoàng Kiệt.png", isFolder: false },
        ],
        [{ studentId: "E", fullName: "Nguyễn Trần Gia Kiệt", isActive: 1 }]
      );
      assert.equal(pass2Tie.matchedByStudentId.size, 0);
      assert.ok(pass2Tie.ambiguousReasonByStudentId.has("E"));

      // End-to-end sync for dupe-1 and dupe-2: 0 downloads, version untouched, APPROVED preserved
      for (const order of ["dupe-1", "dupe-2"] as const) {
        const cid = order === "dupe-1" ? "VT-C4K-GI41" : "VT-C4K-GI42";
        const stuDir = path.join(tempRoot, cid, "E");
        const od = path.join(stuDir, "_spck_owner_uploads");
        fs.mkdirSync(od, { recursive: true });
        const priorThumb = path.join(od, "thumb_gdrive_PRIOR_KEEP.png");
        fs.writeFileSync(priorThumb, PNG_B);
        studentRepo.upsert({ classId: cid, studentId: "E", fullName: "Lan Mai", isActive: 1 });
        db.prepare(
          "INSERT INTO spck_uploads(classId,studentId,localFolderPath,thumbnailPath,isConfirmedByTeacher) VALUES (?,?,?,?,1)"
        ).run(cid, "E", stuDir, priorThumb);
        db.prepare(
          "INSERT INTO spck_session_submissions(classId,studentId,sessionNumber,localFolderPath,thumbnailPath,isConfirmedByTeacher,draftStatus,draftVersion) VALUES (?,?,14,?,?,1,'WAITING_APPROVAL',4)"
        ).run(cid, "E", stuDir, priorThumb);

        let dlDupe = 0;
        const files = order === "dupe-1" ? [f1, f2] : [f2, f1];
        const res = await syncClassStudentThumbnailsFromGoogleDrive({
          classId: cid,
          sessionNumber: 14,
          forceRedownload: true,
          _testDriveProvider: {
            listFolder: async (id) =>
              id === DEFAULT_SPCK_STUDENT_THUMBNAIL_FOLDER_ID
                ? [{ id: "FLD_DUPE", name: cid, isFolder: true }]
                : files,
            downloadFile: async () => {
              dlDupe++;
              return PNG_A;
            },
          },
        });
        assert.equal(dlDupe, 0);
        assert.equal(res.results[0]?.status, "SKIPPED");
        assert.equal(spckSessionRepo.findOne(cid, "E", 14)?.draftVersion, 4);
        assert.equal(spckSessionRepo.findOne(cid, "E", 14)?.thumbnailPath, priorThumb);
        assert.equal(fs.existsSync(priorThumb), true);
      }
    }
    console.log("  -> PASS V3933-DRV-03.");

    // =========================================================================
    // [V3933-DRV-04] F10 `deactivated`, `name-added`, `stop` + cached-path guard
    // =========================================================================
    console.log("4. [V3933-DRV-04] Testing F10 mid-download deactivated, name-added, stop & cached-path guard...");
    {
      for (const mode of [
        "active-control",
        "inactive-control",
        "deactivated",
        "name-added",
        "name-added-inactive",
        "unrelated-added",
        "stop",
      ] as const) {
        const cid = `VT-C4K-F10-${mode.toUpperCase()}`;
        const stuDir = path.join(tempRoot, cid, "E");
        const od = path.join(stuDir, "_spck_owner_uploads");
        fs.mkdirSync(od, { recursive: true });
        const stu = {
          classId: cid,
          studentId: "E",
          fullName: "Lan Mai",
          isActive: mode === "inactive-control" ? 0 : 1,
        };
        studentRepo.upsert(stu);
        db.prepare(
          "INSERT INTO spck_uploads(classId,studentId,localFolderPath,thumbnailPath,isConfirmedByTeacher) VALUES (?,?,?,?,1)"
        ).run(cid, "E", stuDir, defaultLogoPath);
        db.prepare(
          "INSERT INTO spck_session_submissions(classId,studentId,sessionNumber,localFolderPath,thumbnailPath,isConfirmedByTeacher,draftStatus,draftVersion) VALUES (?,?,14,?,?,1,'WAITING_APPROVAL',4)"
        ).run(cid, "E", stuDir, defaultLogoPath);

        let dlCalls = 0;
        let summary: Awaited<ReturnType<typeof syncClassStudentThumbnailsFromGoogleDrive>> | undefined;
        let caughtErr: string | undefined;
        try {
          summary = await syncClassStudentThumbnailsFromGoogleDrive({
            classId: cid,
            sessionNumber: 14,
            forceRedownload: true,
            _testDriveProvider: {
              listFolder: async (id) =>
                id === DEFAULT_SPCK_STUDENT_THUMBNAIL_FOLDER_ID
                  ? [{ id: "FLD_F10", name: cid, isFolder: true }]
                  : [{ id: "IMG_F10_001", name: "Lan Mai.png", isFolder: false }],
              downloadFile: async () => {
                dlCalls++;
                if (mode === "deactivated") studentRepo.upsert({ ...stu, isActive: 0 });
                if (mode === "name-added") studentRepo.upsert({ ...stu, studentId: "B", isActive: 1 });
                if (mode === "name-added-inactive")
                  studentRepo.upsert({ ...stu, studentId: "B", isActive: 0 });
                if (mode === "unrelated-added")
                  studentRepo.upsert({
                    classId: cid,
                    studentId: "U",
                    fullName: "Trần Quốc Bảo",
                    isActive: 1,
                  });
                if (mode === "stop") taskQueue.stopQueue();
                return PNG_A;
              },
            },
          });
        } catch (err) {
          caughtErr = err instanceof Error ? err.message : String(err);
        } finally {
          if (mode === "stop") taskQueue.resumeQueue();
        }

        const s14 = spckSessionRepo.findOne(cid, "E", 14)!;
        const filesInOd = fs.readdirSync(od);
        if (mode === "active-control" || mode === "unrelated-added") {
          assert.equal(summary?.results[0]?.status, "APPLIED_DRIVE", `mode=${mode}`);
          assert.equal(s14.draftVersion, 5);
          assert.ok(filesInOd.includes("thumb_gdrive_IMG_F10_001.png"));
        } else if (mode === "inactive-control") {
          assert.equal(dlCalls, 0);
          assert.equal(summary?.results.length, 0);
          assert.equal(s14.draftVersion, 4);
          assert.equal(filesInOd.length, 0);
        } else if (mode === "stop") {
          assert.ok(caughtErr && caughtErr.includes("Stop Bot"));
          assert.equal(s14.draftVersion, 4);
          assert.equal(filesInOd.length, 0);
        } else {
          assert.equal(summary?.results[0]?.status, "FAILED", `mode=${mode}`);
          assert.equal(summary?.failedCount, 1, `mode=${mode}`);
          assert.equal(s14.draftVersion, 4, `mode=${mode}`);
          assert.equal(filesInOd.length, 0, `mode=${mode}`);
        }
      }

      // Multi-student batch: S1 downloads -> deactivates S2 who has a cached Drive image -> S2 must NOT write!
      const cidBatch = "VT-C4K-F10-BATCH";
      const dir1 = path.join(tempRoot, cidBatch, "S1");
      const dir2 = path.join(tempRoot, cidBatch, "S2");
      const od1 = path.join(dir1, "_spck_owner_uploads");
      const od2 = path.join(dir2, "_spck_owner_uploads");
      fs.mkdirSync(od1, { recursive: true });
      fs.mkdirSync(od2, { recursive: true });
      const cachedS2 = path.join(od2, "thumb_gdrive_IMG_S2_CACHED.png");
      fs.writeFileSync(cachedS2, PNG_A);
      studentRepo.upsert({ classId: cidBatch, studentId: "S1", fullName: "An Nhiên", isActive: 1 });
      studentRepo.upsert({ classId: cidBatch, studentId: "S2", fullName: "Bảo Khang", isActive: 1 });
      for (const [sid, d] of [
        ["S1", dir1],
        ["S2", dir2],
      ] as const) {
        db.prepare(
          "INSERT INTO spck_uploads(classId,studentId,localFolderPath,thumbnailPath,isConfirmedByTeacher) VALUES (?,?,?,?,1)"
        ).run(cidBatch, sid, d, defaultLogoPath);
        db.prepare(
          "INSERT INTO spck_session_submissions(classId,studentId,sessionNumber,localFolderPath,thumbnailPath,isConfirmedByTeacher,draftStatus,draftVersion) VALUES (?,?,14,?,?,1,'WAITING_APPROVAL',4)"
        ).run(cidBatch, sid, d, defaultLogoPath);
      }
      const batchRes = await syncClassStudentThumbnailsFromGoogleDrive({
        classId: cidBatch,
        sessionNumber: 14,
        forceRedownload: false,
        _testDriveProvider: {
          listFolder: async (id) =>
            id === DEFAULT_SPCK_STUDENT_THUMBNAIL_FOLDER_ID
              ? [{ id: "FLD_BATCH", name: cidBatch, isFolder: true }]
              : [
                  { id: "IMG_S1_NEW001", name: "An Nhiên.png", isFolder: false },
                  { id: "IMG_S2_CACHED", name: "Bảo Khang.png", isFolder: false },
                ],
          downloadFile: async () => {
            studentRepo.upsert({
              classId: cidBatch,
              studentId: "S2",
              fullName: "Bảo Khang",
              isActive: 0,
            });
            return PNG_A;
          },
        },
      });
      assert.equal(batchRes.results.find((r) => r.studentId === "S1")?.status, "APPLIED_DRIVE");
      assert.equal(batchRes.results.find((r) => r.studentId === "S2")?.status, "FAILED");
      assert.equal(spckSessionRepo.findOne(cidBatch, "S2", 14)?.draftVersion, 4);
      assert.equal(spckSessionRepo.findOne(cidBatch, "S2", 14)?.thumbnailPath, defaultLogoPath);
    }
    console.log("  -> PASS V3933-DRV-04.");

    // =========================================================================
    // [V3933-DRV-05] F12 `robotics-subset`, `s12-before-s14`, `s13-before-s14`, `no-get-control`
    // =========================================================================
    console.log("5. [V3933-DRV-05] Testing F12 robotics-subset & s12/s13-before-s14 guards...");
    {
      // robotics-subset: requesting only ['S0'] must NOT seed or create directory for S1
      const cidRob = "VT-C4K-SEMIA12";
      studentRepo.upsert({ classId: cidRob, studentId: "S0", fullName: "Mai Anh", isActive: 1 });
      studentRepo.upsert({ classId: cidRob, studentId: "S1", fullName: "Minh Tu", isActive: 1 });
      const robSummary = await syncClassStudentThumbnailsFromGoogleDrive({
        classId: cidRob,
        studentIds: ["S0"],
        sessionNumber: 14,
        seedMissingActiveStudents: true,
        _testDriveProvider: {
          listFolder: async (id) =>
            id === DEFAULT_SPCK_STUDENT_THUMBNAIL_FOLDER_ID
              ? [{ id: "FLD_ROB", name: cidRob, isFolder: true }]
              : [
                  { id: "PHOTO_0123456789_0", name: "Mai Anh.png", isFolder: false },
                  { id: "PHOTO_0123456789_1", name: "Minh Tu.png", isFolder: false },
                ],
          downloadFile: async () => PNG_A,
        },
      });
      const robDbRows = spckUploadRepo.findByClass(cidRob);
      assert.equal(robDbRows.length, 1, "Only requested S0 must be seeded in spck_uploads!");
      assert.equal(robDbRows[0].studentId, "S0");
      assert.equal(robSummary.results.length, 1);
      assert.equal(robSummary.results[0].status, "APPLIED_DRIVE");
      const s1UnwantedDir = path.resolve(tempRoot, "data", "spck_youtube", "VT-C4K-SEMIA12", "S1");
      assert.equal(fs.existsSync(s1UnwantedDir), false, "S1 directory must NOT be created!");

      // s12-before-s14 & s13-before-s14: uninitialized earlier session when S14 already exists -> SKIPPED, 0 downloads
      for (const targetSn of [12, 13] as const) {
        const cidSeq = `VT-C4K-S${targetSn}-BEFORE-S14`;
        const stuDir = path.join(tempRoot, cidSeq, "E");
        const od = path.join(stuDir, "_spck_owner_uploads");
        fs.mkdirSync(od, { recursive: true });
        const oldImg = path.join(od, "thumb_gdrive_OLD_IMAGE_000001.png");
        fs.writeFileSync(oldImg, PNG_B);
        studentRepo.upsert({ classId: cidSeq, studentId: "E", fullName: "Mai Anh", isActive: 1 });
        db.prepare(
          "INSERT INTO spck_uploads(classId,studentId,localFolderPath,isConfirmedByTeacher,thumbnailPath) VALUES (?,?,?,1,?)"
        ).run(cidSeq, "E", stuDir, oldImg);
        db.prepare(
          "INSERT INTO spck_session_submissions(classId,studentId,sessionNumber,localFolderPath,isConfirmedByTeacher,thumbnailPath,draftStatus,draftVersion,projectTitle,teacherComment) VALUES (?,?,14,?,1,?,'WAITING_APPROVAL',4,'Example','Comment')"
        ).run(cidSeq, "E", stuDir, oldImg);
        assert.equal(spckSessionRepo.approveSessionDraft(cidSeq, "E", 14, 4).success, true);

        let dlEarlier = 0;
        const earlierRes = await syncClassStudentThumbnailsFromGoogleDrive({
          classId: cidSeq,
          sessionNumber: targetSn,
          forceRedownload: true,
          _testDriveProvider: {
            listFolder: async (id) =>
              id === DEFAULT_SPCK_STUDENT_THUMBNAIL_FOLDER_ID
                ? [{ id: "FLD_SEQ", name: cidSeq, isFolder: true }]
                : [{ id: "NEW_IMG_SEQ_001", name: "Mai Anh.png", isFolder: false }],
            downloadFile: async () => {
              dlEarlier++;
              return PNG_A;
            },
          },
        });
        assert.equal(dlEarlier, 0);
        assert.equal(earlierRes.results[0]?.status, "SKIPPED");
        assert.ok(earlierRes.warnings.length >= 1);
        assert.equal(spckSessionRepo.findOne(cidSeq, "E", 14)?.draftStatus, "APPROVED");
        assert.equal(spckUploadRepo.findOne(cidSeq, "E")?.thumbnailPath, oldImg);
        assert.equal(fs.existsSync(oldImg), true);
      }

      // Control `no-get-control`: S14 with 0 session rows still returns APPLIED_DRIVE
      const cidCtrl = "VT-C4K-NO-GET-CTRL";
      const stuDirCtrl = path.join(tempRoot, cidCtrl, "S1");
      fs.mkdirSync(stuDirCtrl, { recursive: true });
      studentRepo.upsert({ classId: cidCtrl, studentId: "S1", fullName: "Mai Hoa", isActive: 1 });
      db.prepare(
        "INSERT INTO spck_uploads(classId,studentId,localFolderPath,isConfirmedByTeacher,thumbnailPath) VALUES (?,?,?,1,?)"
      ).run(cidCtrl, "S1", stuDirCtrl, defaultLogoPath);
      const ctrlRes = await syncClassStudentThumbnailsFromGoogleDrive({
        classId: cidCtrl,
        sessionNumber: 14,
        forceRedownload: true,
        _testDriveProvider: {
          listFolder: async (id) =>
            id === DEFAULT_SPCK_STUDENT_THUMBNAIL_FOLDER_ID
              ? [{ id: "FLD_CTRL", name: cidCtrl, isFolder: true }]
              : [{ id: "IMG_CTRL_001", name: "Mai Hoa.png", isFolder: false }],
          downloadFile: async () => PNG_A,
        },
      });
      assert.equal(ctrlRes.results[0]?.status, "APPLIED_DRIVE");
    }
    console.log("  -> PASS V3933-DRV-05.");
    console.log("\n=== ALL AUDIT v3.9.33 DRIVE TESTS (V3933-DRV-01 -> V3933-DRV-05) PASSED 100% ===");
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
  console.error("❌ FAIL test-audit-v3933-drive:", err);
  process.exit(1);
});
