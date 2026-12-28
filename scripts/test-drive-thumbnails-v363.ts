/**
 * MINDX AUTOMATION BOT - ISOLATED VERIFICATION SUITE FOR v3.6.3
 * "Tự động quét & gắn Ảnh bìa SPCK từ Google Drive (thiếu dùng Logo MindX dự phòng)"
 *
 * 100% hermetically isolated in `os.tmpdir()` (`MINDX_DB_PATH`, `MINDX_CONFIG_DIR`,
 * `MINDX_RUNNING_CLASSES_PATH`, `MINDX_LMS_CLASS_IDS_PATH`, `MINDX_ROLE_STATE_DIR`,
 * `ALLOWED_LOCAL_DIRS` set BEFORE any dynamic import from `../src/**`).
 *
 * Covers:
 * - [V363-01] Class subfolder matching (`GA38`, `JSB16`, non-collision `JSB15` != `JSB16`, `ARMA13` != `ARMI13`,
 *             `PTA12` != `PTI12`) + Vietnamese photo filename stem cleaning (preserves `"Anh"`, strips `"ảnh bìa"`).
 * - [V363-02] 4-pass Vietnamese student matching (`GA38` 7/8 + Logo MindX, `JSB16` 10/10 incl. `Tuấn Kiệt.png` ->
 *             `Nguyễn Trần Gia Kiệt` Pass 2 + `"Thế Anh.png"`, inactive-student guard, duplicate-given ambiguity guard).
 * - [V363-03] Embedded HTML parser, binary magic-byte validation, local cache reuse & `forceRedownload`,
 *             fallback to MindX Logo without losing `_spck_app_shots` gallery, verified snapshot protection
 *             (`.active_gdrive_thumb.json`), `preferDefaultLogoWhenNoOwnerPhoto` on `/api/spck/scan` & capture,
 *             and manual owner thumbnail override via `/api/spck/capture-screenshots`.
 * - [V363-04] API guardrails (`POST /api/spck/sync-drive-thumbnails` 403/400/200) & client-bundle secret/server isolation.
 * - [V363-05] Read-only live Tier 1 HTTP check against `1FmMyv6YkfeJ6mCgSs1_gDxZGyUI3pXvs` (`GA38` & `JSB16`).
 */

import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";

const ROOT = process.cwd();
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-v363-test-"));
const tempDbPath = path.join(tempRoot, "mindx_v363_test.db");
const tempConfigDir = path.join(tempRoot, "config");
const tempSpckRoot = path.join(tempRoot, "spck_root");
const tempRoleDir = path.join(tempRoot, "role-state");

fs.mkdirSync(path.join(tempConfigDir, "demo-sheet-templates"), { recursive: true });
fs.mkdirSync(tempSpckRoot, { recursive: true });
fs.mkdirSync(tempRoleDir, { recursive: true });

function makeSolidPngBuffer(
  width: number,
  height: number,
  r: number,
  g: number,
  b: number
): Buffer {
  const crcTable = (() => {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) {
        c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      }
      t[n] = c >>> 0;
    }
    return t;
  })();

  const crc32 = (buf: Buffer) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) {
      c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    }
    return (c ^ 0xffffffff) >>> 0;
  };

  const makeChunk = (type: string, data: Buffer) => {
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32BE(data.length, 0);
    const typeBuf = Buffer.from(type, "ascii");
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
    return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
  };

  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const rowStride = 1 + width * 3;
  const raw = Buffer.alloc(rowStride * height);
  for (let y = 0; y < height; y++) {
    const base = y * rowStride;
    raw[base] = 0; // filter none
    for (let x = 0; x < width; x++) {
      const px = base + 1 + x * 3;
      raw[px] = r;
      raw[px + 1] = g;
      raw[px + 2] = b;
    }
  }
  const idat = zlib.deflateSync(raw);

  return Buffer.concat([
    sig,
    makeChunk("IHDR", ihdr),
    makeChunk("IDAT", idat),
    makeChunk("IEND", Buffer.alloc(0)),
  ]);
}

const liveLogoPath = path.join(ROOT, "data", "config", "default-spck-thumbnail.png");
if (fs.existsSync(liveLogoPath)) {
  fs.copyFileSync(liveLogoPath, path.join(tempConfigDir, "default-spck-thumbnail.png"));
} else {
  fs.writeFileSync(
    path.join(tempConfigDir, "default-spck-thumbnail.png"),
    makeSolidPngBuffer(320, 180, 220, 38, 38)
  );
}
fs.writeFileSync(
  path.join(tempConfigDir, "lms_class_ids.json"),
  JSON.stringify({}, null, 2),
  "utf8"
);
fs.writeFileSync(
  path.join(tempRoot, "running_classes.json"),
  JSON.stringify(
    [
      { classCode: "VT-C4K-GA38", status: "Running" },
      { classCode: "VT-JSB16", status: "Running" },
      { classCode: "VT-C4K-PTB02", status: "Running" },
    ],
    null,
    2
  ),
  "utf8"
);

// Isolate ALL runtime paths BEFORE importing ../src/**
process.env.MINDX_DB_PATH = tempDbPath;
process.env.MINDX_CONFIG_DIR = tempConfigDir;
process.env.MINDX_RUNNING_CLASSES_PATH = path.join(tempRoot, "running_classes.json");
process.env.MINDX_LMS_CLASS_IDS_PATH = path.join(tempConfigDir, "lms_class_ids.json");
process.env.MINDX_ROLE_STATE_DIR = tempRoleDir;
process.env.ALLOWED_LOCAL_DIRS = tempRoot;
process.env.MINDX_ALLOWED_EXTRA_PATHS = tempRoot;
process.env.MINDX_DISABLE_PORTAL_TUNNEL = "1";
process.env.MINDX_DISABLE_BROWSER_EXPORT_FALLBACK = "1";
process.env.GEMINI_API_KEY = "AIzaDummyTestKeyV363_NeverLive";

function localJsonRequest(
  url: string,
  bodyObj?: unknown,
  method = "POST",
  hostOverride = "127.0.0.1:3000"
): Request {
  return new Request(url, {
    method,
    headers: {
      host: hostOverride,
      "content-type": "application/json",
    },
    ...(bodyObj !== undefined ? { body: JSON.stringify(bodyObj) } : {}),
  });
}

async function runTests(): Promise<void> {
  const {
    checkSpckSnapshotFileDrift,
    closeDb,
    computeSpckSessionContentHash,
    getDb,
    parseSpckSubmissionSnapshot,
    spckSessionRepo,
    spckUploadRepo,
    studentRepo,
    verifySpckContentIntegrity,
    verifySpckSessionIntegrity,
  } = await import("../src/lib/db/sqlite");
  const {
    ACTIVE_GDRIVE_THUMB_MANIFEST,
    DEFAULT_SPCK_STUDENT_THUMBNAIL_FOLDER_ID,
    cleanDrivePhotoStem,
    downloadPublicDriveImageHttp,
    listPublicDriveFolderHttp,
    matchDriveClassSubfolder,
    matchDrivePhotosToStudents,
    parseDriveEmbeddedFolderHtml,
    readActiveGdriveThumbManifest,
    syncClassStudentThumbnailsFromGoogleDrive,
    validateDownloadedDriveImageBuffer,
  } = await import("../src/lib/google-drive/spck-drive-thumbnails");
  const {
    DEFAULT_SPCK_THUMBNAIL_PATH,
    resolveDefaultSpckClassFolder,
    scanClassSpckDirectory,
  } = await import("../src/lib/local-files/spck-scanner");
  const { POST: saveDraftPost } = await import(
    "../src/app/api/spck/save-draft/route"
  );
  const {
    isOwnerUploadImageActive,
  } = await import("../src/lib/local-files/spck-app-screenshotter");
  const {
    fetchBoundedGoogleDriveBufferWithCookies,
  } = await import("../src/lib/playwright/spck-drive-uploader");
  const { POST: syncDriveThumbsPost } = await import(
    "../src/app/api/spck/sync-drive-thumbnails/route"
  );
  const { POST: scanPost } = await import("../src/app/api/spck/scan/route");
  const { POST: capturePost } = await import(
    "../src/app/api/spck/capture-screenshots/route"
  );

  try {
    // =========================================================================
    // [V363-01] Class Subfolder Matching & Vietnamese Photo Filename Cleaning
    // =========================================================================
    console.log("1. [V363-01] Checking class folder matching & filename stem cleaning...");
    const sampleSubfolders = [
      { id: "FLD_GA38_ID0001", name: "GA38", isFolder: true },
      { id: "FLD_JSB16_ID002", name: "JSB16", isFolder: true },
      { id: "FLD_ARMA13_003", name: "ARMA13", isFolder: true },
      { id: "FLD_PTI12_0004", name: "PTI12", isFolder: true },
      { id: "FILE_README_001", name: "GA38.png", isFolder: false },
    ];
    assert.equal(matchDriveClassSubfolder("VT-C4K-GA38", sampleSubfolders)?.id, "FLD_GA38_ID0001");
    assert.equal(matchDriveClassSubfolder("VT-JSB16", sampleSubfolders)?.id, "FLD_JSB16_ID002");
    assert.equal(
      matchDriveClassSubfolder("VT-C4K-GA38", [
        { id: "FLD_DESC_GA38", name: "Lớp GA38 - Demo Day", isFolder: true },
      ])?.id,
      "FLD_DESC_GA38"
    );
    // Strict non-collision across similar course codes
    assert.equal(matchDriveClassSubfolder("VT-JSB15", sampleSubfolders), null);
    assert.equal(matchDriveClassSubfolder("VT-ROB-ARMI13", sampleSubfolders), null);
    assert.equal(matchDriveClassSubfolder("VT-C4K-PTA12", sampleSubfolders), null);

    // Preserve given name "Anh" while removing Vietnamese label "ảnh bìa"
    assert.equal(cleanDrivePhotoStem("Thế Anh.png", "VT-JSB16"), "Thế Anh");
    assert.equal(cleanDrivePhotoStem("01. Ảnh bìa - Bảo Anh (1).png", "VT-C4K-GA38"), "Bảo Anh");
    assert.equal(cleanDrivePhotoStem("GA38_Hoàng_Long_final.png", "VT-C4K-GA38"), "Hoàng Long");
    assert.equal(
      cleanDrivePhotoStem("Lớp VT-C4K-GA38 : An Nhiên poster copy.png", "VT-C4K-GA38"),
      "An Nhiên"
    );
    console.log("  -> PASS V363-01.");

    // =========================================================================
    // [V363-02] 4-Pass Vietnamese Matching & Anti-Misassignment Guards
    // =========================================================================
    console.log("2. [V363-02] Checking GA38, JSB16, inactive-guard & duplicate-given-name guard...");
    const ga38Roster = [
      { studentId: "GA38_1", fullName: "Nguyễn Ngọc An Nhiên", isActive: 1 },
      { studentId: "GA38_2", fullName: "Nguyễn Bảo Anh", isActive: 1 },
      { studentId: "GA38_3", fullName: "Nguyễn Hoàng Long", isActive: 1 },
      { studentId: "GA38_4", fullName: "Lê Khánh Thi", isActive: 1 },
      { studentId: "GA38_5", fullName: "Phạm Mạnh Đức", isActive: 1 },
      { studentId: "GA38_6", fullName: "Trần Trung Tín", isActive: 1 },
      { studentId: "GA38_7", fullName: "Nguyễn Tuấn Kiệt", isActive: 1 },
      { studentId: "GA38_8", fullName: "Phạm Hà Thanh Nguyên", isActive: 1 },
      { studentId: "GA38_9_INACT", fullName: "Lê Anh Tú", isActive: 0 },
    ];
    const ga38Files = [
      { id: "G_FILE_000001", name: "An Nhiên.png", isFolder: false },
      { id: "G_FILE_000002", name: "Bảo Anh.png", isFolder: false },
      { id: "G_FILE_000003", name: "Hoàng Long.png", isFolder: false },
      { id: "G_FILE_000004", name: "Khánh Thi.png", isFolder: false },
      { id: "G_FILE_000005", name: "Mạnh Đức.png", isFolder: false },
      { id: "G_FILE_000006", name: "Trung Tín.png", isFolder: false },
      { id: "G_FILE_000007", name: "Tuấn Kiệt.png", isFolder: false },
    ];
    const ga38Match = matchDrivePhotosToStudents(ga38Files, ga38Roster, "VT-C4K-GA38");
    assert.equal(ga38Match.matchedByStudentId.size, 7);
    assert.equal(ga38Match.matchedByStudentId.has("GA38_8"), false);
    assert.equal(ga38Match.matchedByStudentId.has("GA38_9_INACT"), false);
    assert.equal(ga38Match.unmatchedFiles.length, 0);

    const jsb16Roster = [
      { studentId: "JSB16_01", fullName: "Phạm Gia Vỹ", isActive: 1 },
      { studentId: "JSB16_02", fullName: "Nguyễn Hoàng Bách", isActive: 1 },
      { studentId: "JSB16_03", fullName: "Trần Hữu Phước", isActive: 1 },
      { studentId: "JSB16_04", fullName: "Nguyễn Lê Minh", isActive: 1 },
      { studentId: "JSB16_05", fullName: "Đặng Quang Minh", isActive: 1 },
      { studentId: "JSB16_06", fullName: "Nguyễn Sỹ Tùng", isActive: 1 },
      { studentId: "JSB16_07", fullName: "Trần Thế Anh", isActive: 1 },
      { studentId: "JSB16_08", fullName: "Nguyễn Trần Gia Kiệt", isActive: 1 },
      { studentId: "JSB16_09", fullName: "Nguyễn Xuân Nguyên", isActive: 1 },
      { studentId: "JSB16_10", fullName: "Trần Đăng Khôi", isActive: 1 },
    ];
    const jsb16Files = [
      { id: "J_FILE_000001", name: "Gia Vỹ.png", isFolder: false },
      { id: "J_FILE_000002", name: "Hoàng Bách.png", isFolder: false },
      { id: "J_FILE_000003", name: "Hữu Phước.png", isFolder: false },
      { id: "J_FILE_000004", name: "Lê Minh.png", isFolder: false },
      { id: "J_FILE_000005", name: "Quang Minh.png", isFolder: false },
      { id: "J_FILE_000006", name: "Sỹ Tùng.png", isFolder: false },
      { id: "J_FILE_000007", name: "Thế Anh.png", isFolder: false },
      { id: "J_FILE_000008", name: "Tuấn Kiệt.png", isFolder: false },
      { id: "J_FILE_000009", name: "Xuân Nguyên.png", isFolder: false },
      { id: "J_FILE_000010", name: "Đăng Khôi.png", isFolder: false },
    ];
    const jsb16Match = matchDrivePhotosToStudents(jsb16Files, jsb16Roster, "VT-JSB16");
    assert.equal(jsb16Match.matchedByStudentId.size, 10);
    assert.equal(jsb16Match.matchedByStudentId.get("JSB16_04")?.file.name, "Lê Minh.png");
    assert.equal(jsb16Match.matchedByStudentId.get("JSB16_05")?.file.name, "Quang Minh.png");
    assert.equal(jsb16Match.matchedByStudentId.get("JSB16_07")?.file.name, "Thế Anh.png");
    const kietMatch = jsb16Match.matchedByStudentId.get("JSB16_08");
    assert.equal(kietMatch?.file.name, "Tuấn Kiệt.png");
    assert.equal(kietMatch?.tier, "PASS_2_UNIQUE_GIVEN");
    assert.ok(kietMatch?.matchWarning?.includes("Kiệt"));

    // Inactive student guard: photo of inactive "Nguyễn Trần Gia Kiệt" must NOT steal active "Bùi Anh Kiệt"
    const inactiveGuardMatch = matchDrivePhotosToStudents(
      [{ id: "G_INACT_00001", name: "Gia Kiệt.png", isFolder: false }],
      [
        { studentId: "J15_ACT", fullName: "Bùi Anh Kiệt", isActive: 1 },
        { studentId: "J15_INACT", fullName: "Nguyễn Trần Gia Kiệt", isActive: 0 },
      ],
      "VT-JSB15"
    );
    assert.equal(inactiveGuardMatch.matchedByStudentId.size, 0);
    assert.equal(inactiveGuardMatch.inactiveClaimedFiles.length, 1);

    // Duplicate given-name ambiguity guard: 2 students ending in "Minh", neither is "Hoàng Minh"
    const dupMinhMatch = matchDrivePhotosToStudents(
      [{ id: "G_DUP_0000001", name: "Hoàng Minh.png", isFolder: false }],
      [
        { studentId: "DUP_1", fullName: "Nguyễn Nhật Minh", isActive: 1 },
        { studentId: "DUP_2", fullName: "Trần Quang Minh", isActive: 1 },
      ],
      "VT-JSB16"
    );
    assert.equal(dupMinhMatch.matchedByStudentId.size, 0);
    console.log("  -> PASS V363-02.");

    // =========================================================================
    // [V363-03] Parser, Validation, Cache, Snapshot Protection, Scan & Manual Upload
    // =========================================================================
    console.log("3. [V363-03] Checking HTML parser, magic check, sync, snapshot & fallback...");
    const sampleFlipHtml = `<!DOCTYPE html><html><body><div class="flip-entries">
      <div class="flip-entry" id="entry-1QmzEij1JzM2QQfZVpMNmF5j-qHBgRYG7"><div class="flip-entry-title"><a href="https://drive.google.com/drive/folders/1QmzEij1JzM2QQfZVpMNmF5j-qHBgRYG7">GA38</a></div></div>
      <div class="flip-entry" id="entry-1KtTBRAefndkEXnEzNY5kk2u2naOyqQ0c"><div class="flip-entry-title"><a href="https://drive.google.com/file/d/1KtTBRAefndkEXnEzNY5kk2u2naOyqQ0c/view">An Nhi&ecirc;n.png</a></div></div>
    </div></body></html>`;
    const parsedEntries = parseDriveEmbeddedFolderHtml(sampleFlipHtml);
    assert.ok(parsedEntries && parsedEntries.length === 2);
    assert.equal(parsedEntries![0].isFolder, true);
    assert.equal(parsedEntries![1].isFolder, false);
    assert.equal(parsedEntries![1].name, "An Nhiên.png");
    assert.equal(
      parseDriveEmbeddedFolderHtml("<html><title>Sign in - Google Accounts</title></html>"),
      null
    );

    const verticalPosterPng = makeSolidPngBuffer(836, 941, 18, 92, 165);
    const updatedPosterPng = makeSolidPngBuffer(836, 941, 200, 120, 30);
    const appShotPng = makeSolidPngBuffer(1280, 720, 45, 55, 72);
    const manualUploadPng = makeSolidPngBuffer(640, 360, 20, 160, 90);

    assert.equal(validateDownloadedDriveImageBuffer(verticalPosterPng, "a.png").valid, true);
    assert.equal(
      validateDownloadedDriveImageBuffer(Buffer.from("<script>alert(1)</script>"), "bad.png").valid,
      false
    );
    assert.equal(
      validateDownloadedDriveImageBuffer(
        Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'></svg>"),
        "bad.svg"
      ).valid,
      false
    );

    const db = getDb();
    const classId = "VT-C4K-GA38";
    for (const sNum of [12, 13, 14] as const) {
      db.prepare(
        `INSERT OR REPLACE INTO classes_sessions (sessionId, classId, className, sessionNumber, date) VALUES (?, ?, ?, ?, '2026-11-19')`
      ).run(`${classId}_S_${sNum}`, classId, classId, sNum);
    }

    const gaClassLocalDir = path.join(tempSpckRoot, classId);
    const anNhienDir = path.join(gaClassLocalDir, "Nguyen Ngoc An Nhien");
    const thanhNguyenDir = path.join(gaClassLocalDir, "Pham Ha Thanh Nguyen");
    for (const dir of [anNhienDir, thanhNguyenDir]) {
      fs.mkdirSync(path.join(dir, "_spck_app_shots"), { recursive: true });
      fs.writeFileSync(path.join(dir, "main.py"), "print('demo day')\n", "utf8");
    }
    const nguyenOldShot = path.join(thanhNguyenDir, "_spck_app_shots", "shot_01.png");
    fs.writeFileSync(nguyenOldShot, appShotPng);

    studentRepo.upsert({
      studentId: "GA38_1",
      classId,
      fullName: "Nguyễn Ngọc An Nhiên",
      isActive: 1,
    });
    studentRepo.upsert({
      studentId: "GA38_8",
      classId,
      fullName: "Phạm Hà Thanh Nguyên",
      isActive: 1,
    });
    spckUploadRepo.upsert({
      classId,
      studentId: "GA38_1",
      localFolderPath: anNhienDir,
      matchScore: 1,
      isConfirmedByTeacher: 1,
      projectTitle: "Flappy Bird - Nguyễn Ngọc An Nhiên",
      baseProjectTitle: "Flappy Bird - Nguyễn Ngọc An Nhiên",
      thumbnailPath: DEFAULT_SPCK_THUMBNAIL_PATH,
      screenshotsJson: "[]",
      attachmentsJson: JSON.stringify([path.join(anNhienDir, "main.py")]),
      youtubeUrlsJson: "[]",
      relatedLinksJson: "[]",
      teacherComment: "Nhận xét tốt.",
      contentHash: "",
      status: "WAITING_APPROVAL",
    });
    // Student 8 initially has `_spck_app_shots/shot_01.png` as thumbnail — MUST switch to MindX Logo without losing shot_01.png!
    spckUploadRepo.upsert({
      classId,
      studentId: "GA38_8",
      localFolderPath: thanhNguyenDir,
      matchScore: 1,
      isConfirmedByTeacher: 1,
      projectTitle: "Space Shooter - Phạm Hà Thanh Nguyên",
      baseProjectTitle: "Space Shooter - Phạm Hà Thanh Nguyên",
      thumbnailPath: nguyenOldShot,
      screenshotsJson: JSON.stringify([nguyenOldShot]),
      attachmentsJson: JSON.stringify([path.join(thanhNguyenDir, "main.py")]),
      youtubeUrlsJson: "[]",
      relatedLinksJson: "[]",
      teacherComment: "Nhận xét ổn.",
      contentHash: "",
      status: "WAITING_APPROVAL",
    });
    spckSessionRepo.getOrInitSessionDraft(classId, "GA38_1", 12, "Nguyễn Ngọc An Nhiên");
    spckSessionRepo.getOrInitSessionDraft(classId, "GA38_8", 12, "Phạm Hà Thanh Nguyên");

    let downloadCalls = 0;
    let driveHasAnNhien = true;
    let currentPosterBytes = verticalPosterPng;

    const testProvider = {
      listFolder: async (folderId: string) => {
        if (folderId === DEFAULT_SPCK_STUDENT_THUMBNAIL_FOLDER_ID) {
          return [{ id: "GA38_SUBFOLDER_01", name: "GA38", isFolder: true }];
        }
        if (folderId === "GA38_SUBFOLDER_01") {
          return driveHasAnNhien
            ? [{ id: "GDRV_AN_NHIEN_001", name: "An Nhiên.png", isFolder: false }]
            : [];
        }
        return [];
      },
      downloadFile: async (fileId: string) => {
        downloadCalls++;
        return fileId === "GDRV_AN_NHIEN_001" ? currentPosterBytes : null;
      },
    };

    const sync1 = await syncClassStudentThumbnailsFromGoogleDrive({
      classId,
      sessionNumber: 12,
      _testDriveProvider: testProvider,
    });
    assert.equal(sync1.classSubfolderFound, true);
    assert.equal(sync1.matchedFromDriveCount, 1);
    assert.equal(sync1.downloadedCount, 1);
    assert.equal(sync1.fallbackLogoCount, 1);
    assert.equal(downloadCalls, 1);

    const anNhienAfter1 = spckUploadRepo.findOne(classId, "GA38_1")!;
    const expectedDriveThumbPath = path.join(
      anNhienDir,
      "_spck_owner_uploads",
      "thumb_gdrive_GDRV_AN_NHIEN_001.png"
    );
    assert.equal(
      path.resolve(anNhienAfter1.thumbnailPath || "").toLowerCase(),
      path.resolve(expectedDriveThumbPath).toLowerCase()
    );
    assert.equal(fs.existsSync(expectedDriveThumbPath), true);
    assert.equal(isOwnerUploadImageActive(expectedDriveThumbPath), true);
    assert.equal(
      readActiveGdriveThumbManifest(path.join(anNhienDir, "_spck_owner_uploads"))?.status,
      "ACTIVE"
    );

    // Check Phạm Hà Thanh Nguyên reset thumbnail to MindX Logo AND kept `_spck_app_shots/shot_01.png` in gallery
    const nguyenAfter1 = spckUploadRepo.findOne(classId, "GA38_8")!;
    assert.equal(
      path.resolve(nguyenAfter1.thumbnailPath || "").toLowerCase(),
      path.resolve(DEFAULT_SPCK_THUMBNAIL_PATH).toLowerCase()
    );
    const nguyenGallery1: string[] = JSON.parse(nguyenAfter1.screenshotsJson || "[]");
    assert.ok(
      nguyenGallery1.some((p) => path.resolve(p).toLowerCase() === path.resolve(nguyenOldShot).toLowerCase()),
      "Displaced _spck_app_shots/shot_01.png MUST be preserved in screenshotsJson!"
    );

    // Second run uses local cache (0 extra downloads)
    const sync2 = await syncClassStudentThumbnailsFromGoogleDrive({
      classId,
      sessionNumber: 12,
      _testDriveProvider: testProvider,
    });
    assert.equal(sync2.reusedCachedCount, 1);
    assert.equal(downloadCalls, 1);

    // `forceRedownload: true` fetches updated bytes
    currentPosterBytes = updatedPosterPng;
    const sync3 = await syncClassStudentThumbnailsFromGoogleDrive({
      classId,
      sessionNumber: 12,
      forceRedownload: true,
      _testDriveProvider: testProvider,
    });
    assert.equal(sync3.downloadedCount, 1);
    assert.equal(downloadCalls, 2);
    assert.equal(
      crypto.createHash("sha256").update(fs.readFileSync(expectedDriveThumbPath)).digest("hex"),
      crypto.createHash("sha256").update(updatedPosterPng).digest("hex")
    );

    // Mark Session 12 VERIFIED with frozen snapshots pointing to `expectedDriveThumbPath`
    const s12Draft = spckSessionRepo.getOrInitSessionDraft(classId, "GA38_1", 12, "Nguyễn Ngọc An Nhiên");
    const s12SnapObj = {
      title: s12Draft.projectTitle,
      thumbnailPath: expectedDriveThumbPath,
      screenshots: [],
      attachments: JSON.parse(s12Draft.attachmentsJson || "[]"),
      youtubeUrls: [],
      relatedLinks: [],
      teacherComment: s12Draft.teacherComment,
      quickTags: JSON.parse(s12Draft.quickTagsJson || "[]"),
    };
    const s12SnapJson = JSON.stringify(s12SnapObj);
    const s12Hash = computeSpckSessionContentHash(s12Draft, 12);
    db.prepare(
      `UPDATE spck_session_submissions
       SET draftStatus = 'VERIFIED',
           approvedContentHash = ?,
           approvedSnapshotJson = ?,
           approvedAt = datetime('now', 'localtime'),
           lastVerifiedAt = datetime('now', 'localtime'),
           lastVerifiedHash = ?,
           lastVerifiedSnapshotJson = ?
       WHERE classId = ? AND studentId = ? AND sessionNumber = 12`
    ).run(s12Hash, s12SnapJson, s12Hash, s12SnapJson, classId, "GA38_1");

    // Initialize Session 13, then delete An Nhiên's photo on Drive!
    spckSessionRepo.getOrInitSessionDraft(classId, "GA38_1", 13, "Nguyễn Ngọc An Nhiên");
    driveHasAnNhien = false;
    const syncS13 = await syncClassStudentThumbnailsFromGoogleDrive({
      classId,
      sessionNumber: 13,
      _testDriveProvider: testProvider,
    });
    assert.equal(syncS13.fallbackLogoCount, 2);

    // Verify snapshot protection: old file STILL on disk (0 drift on B12), manifest NONE, B13 uses MindX Logo!
    assert.equal(fs.existsSync(expectedDriveThumbPath), true);
    assert.equal(
      readActiveGdriveThumbManifest(path.join(anNhienDir, "_spck_owner_uploads"))?.status,
      "NONE"
    );
    assert.equal(isOwnerUploadImageActive(expectedDriveThumbPath), false);
    const s12Check = spckSessionRepo.findOne(classId, "GA38_1", 12)!;
    assert.equal(s12Check.draftStatus, "VERIFIED");
    assert.equal(
      checkSpckSnapshotFileDrift(parseSpckSubmissionSnapshot(s12Check.lastVerifiedSnapshotJson))
        .hasFileDrift,
      false
    );
    const s13Check = spckSessionRepo.findOne(classId, "GA38_1", 13)!;
    assert.equal(
      path.resolve(s13Check.thumbnailPath || "").toLowerCase(),
      path.resolve(DEFAULT_SPCK_THUMBNAIL_PATH).toLowerCase()
    );

    // Scan with `preferDefaultLogoWhenNoOwnerPhoto: true` MUST NOT resurrect inactive Drive photo or app shots
    const activeStudentsOnly = studentRepo.findByClass(classId, false);
    const directScan = scanClassSpckDirectory(
      classId,
      gaClassLocalDir,
      activeStudentsOnly,
      { preferDefaultLogoWhenNoOwnerPhoto: true }
    );
    for (const scItem of directScan.items) {
      assert.equal(
        path.resolve(scItem.packageData.thumbnailPath).toLowerCase(),
        path.resolve(DEFAULT_SPCK_THUMBNAIL_PATH).toLowerCase()
      );
    }
    const scanResp = await scanPost(
      localJsonRequest("http://127.0.0.1:3000/api/spck/scan", {
        classId,
        folderPath: gaClassLocalDir,
        sessionNumber: 13,
        syncActiveSession: true,
        preferDefaultLogoWhenNoOwnerPhoto: true,
      })
    );
    assert.equal(scanResp.status, 200);
    const scanJson = (await scanResp.json()) as {
      success: boolean;
      records: Array<{ studentId: string; thumbnailPath: string; screenshotsJson: string }>;
    };
    assert.equal(scanJson.success, true);
    const scanRecNhien = scanJson.records.find((r) => r.studentId === "GA38_1")!;
    const scanRecNguyen = scanJson.records.find((r) => r.studentId === "GA38_8")!;
    assert.equal(
      path.resolve(scanRecNhien.thumbnailPath).toLowerCase(),
      path.resolve(DEFAULT_SPCK_THUMBNAIL_PATH).toLowerCase()
    );
    assert.equal(
      path.resolve(scanRecNguyen.thumbnailPath).toLowerCase(),
      path.resolve(DEFAULT_SPCK_THUMBNAIL_PATH).toLowerCase()
    );
    assert.ok(
      JSON.parse(scanRecNguyen.screenshotsJson || "[]").some(
        (p: string) => path.resolve(p).toLowerCase() === path.resolve(nguyenOldShot).toLowerCase()
      )
    );

    // Restore Drive photo cleanly, then verify manual owner upload overrides & deactivates Drive photo
    driveHasAnNhien = true;
    await syncClassStudentThumbnailsFromGoogleDrive({
      classId,
      sessionNumber: 13,
      _testDriveProvider: testProvider,
    });
    assert.equal(
      readActiveGdriveThumbManifest(path.join(anNhienDir, "_spck_owner_uploads"))?.status,
      "ACTIVE"
    );

    const manualResp = await capturePost(
      localJsonRequest("http://127.0.0.1:3000/api/spck/capture-screenshots", {
        action: "upload_owner_image",
        classId,
        studentId: "GA38_1",
        sessionNumber: 13,
        role: "thumbnail",
        files: [
          {
            fileName: "manual_override.png",
            dataUrl: `data:image/png;base64,${manualUploadPng.toString("base64")}`,
          },
        ],
      })
    );
    assert.equal(manualResp.status, 200);
    const s13AfterManual = spckSessionRepo.findOne(classId, "GA38_1", 13)!;
    assert.match(path.basename(s13AfterManual.thumbnailPath || ""), /^thumb_\d+_0_manual_override\.png$/);
    assert.equal(isOwnerUploadImageActive(expectedDriveThumbPath), false);
    assert.equal(fs.existsSync(expectedDriveThumbPath), true, "Snapshot-protected Drive file must stay for B12!");
    console.log("  -> PASS V363-03.");

    // =========================================================================
    // [V363-04] API Security Guardrails & Client Bundle Isolation
    // =========================================================================
    console.log("4. [V363-04] Checking /api/spck/sync-drive-thumbnails security & client isolation...");
    const nonLocalRes = await syncDriveThumbsPost(
      localJsonRequest(
        "http://example.com/api/spck/sync-drive-thumbnails",
        { classId },
        "POST",
        "example.com"
      )
    );
    assert.equal(nonLocalRes.status, 403);

    const badJsonRes = await syncDriveThumbsPost(
      new Request("http://127.0.0.1:3000/api/spck/sync-drive-thumbnails", {
        method: "POST",
        headers: { host: "127.0.0.1:3000", "content-type": "application/json" },
        body: "{bad-json",
      })
    );
    assert.equal(badJsonRes.status, 400);

    const emptyClassRes = await syncDriveThumbsPost(
      localJsonRequest("http://127.0.0.1:3000/api/spck/sync-drive-thumbnails", {
        classId: "",
      })
    );
    assert.equal(emptyClassRes.status, 400);

    const exemptClassRes = await syncDriveThumbsPost(
      localJsonRequest("http://127.0.0.1:3000/api/spck/sync-drive-thumbnails", {
        classId: "VT-C4K-PTB02",
      })
    );
    assert.equal(exemptClassRes.status, 400);

    const invalidUrlRes = await syncDriveThumbsPost(
      localJsonRequest("http://127.0.0.1:3000/api/spck/sync-drive-thumbnails", {
        classId,
        driveFolderUrl: "https://example.com/not valid url!",
      })
    );
    assert.equal(invalidUrlRes.status, 400);

    // End-to-end HTTP 200 check via mocked Tier 1 Google Drive endpoints
    const origFetch = globalThis.fetch;
    try {
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const u = String(input);
        if (u.includes(`id=${DEFAULT_SPCK_STUDENT_THUMBNAIL_FOLDER_ID}`)) {
          return new Response(
            '<div class="flip-entries"><div class="flip-entry" id="entry-GA38_HTTP_00001"><div class="flip-entry-title"><a href="https://drive.google.com/drive/folders/GA38_HTTP_00001">GA38</a></div></div></div>',
            { status: 200, headers: { "content-type": "text/html; charset=utf-8" } }
          );
        }
        if (u.includes("id=GA38_HTTP_00001")) {
          return new Response(
            '<div class="flip-entries"><div class="flip-entry" id="entry-NHIEN_HTTP_0001"><div class="flip-entry-title"><a href="https://drive.google.com/file/d/NHIEN_HTTP_0001/view">An Nhiên.png</a></div></div></div>',
            { status: 200, headers: { "content-type": "text/html; charset=utf-8" } }
          );
        }
        if (u.includes("id=NHIEN_HTTP_0001")) {
          return new Response(new Uint8Array(verticalPosterPng), {
            status: 200,
            headers: { "content-type": "image/png" },
          });
        }
        return new Response("Not Found", { status: 404 });
      }) as typeof fetch;

      const validRouteRes = await syncDriveThumbsPost(
        localJsonRequest("http://127.0.0.1:3000/api/spck/sync-drive-thumbnails", {
          classId,
          sessionNumber: 13,
          forceRedownload: true,
        })
      );
      assert.equal(validRouteRes.status, 200);
      const validRouteJson = (await validRouteRes.json()) as {
        success: boolean;
        syncResult: {
          classSubfolderFound: boolean;
          matchedFromDriveCount: number;
          fallbackLogoCount: number;
          failedCount: number;
        };
        records: Array<{ studentId: string; thumbnailPath: string }>;
      };
      assert.equal(validRouteJson.success, true);
      assert.equal(validRouteJson.syncResult.classSubfolderFound, true);
      assert.equal(validRouteJson.syncResult.matchedFromDriveCount, 1);
      assert.equal(validRouteJson.syncResult.fallbackLogoCount, 1);
      assert.equal(validRouteJson.syncResult.failedCount, 0);
      const s13RouteNhien = validRouteJson.records.find((r) => r.studentId === "GA38_1");
      assert.ok(s13RouteNhien);
      assert.match(s13RouteNhien!.thumbnailPath, /thumb_gdrive_NHIEN_HTTP_0001\.png$/);
    } finally {
      globalThis.fetch = origFetch;
    }

    const clientFilesToCheck = [
      "src/app/final-project/page.tsx",
      "src/components/final-project/useSpckWorkflow.ts",
      "src/components/final-project/Step1Header.tsx",
      "src/components/final-project/ToolsDrawer.tsx",
      "src/components/final-project/StudentRow.tsx",
      "src/lib/spck/spck-ui-helpers.ts",
    ];
    for (const rel of clientFilesToCheck) {
      const src = fs.readFileSync(path.join(ROOT, rel), "utf8");
      assert.equal(
        /TEACHING_PASSWORD|LMS_PASSWORD|GEMINI_API_KEY|from\s+["'][^"']*(?:lib\/db|lib\/config|lib\/playwright|lib\/google-drive)/.test(
          src
        ),
        false,
        `Client file '${rel}' must not import server modules or reference secrets!`
      );
    }
    const pageSrc = fs
      .readFileSync(path.join(ROOT, "src/app/final-project/page.tsx"), "utf8")
      .replace(/\r\n/g, "\n");
    assert.ok(pageSrc.includes('\n  return (\n    <div className="space-y-6">'));
    const navbarSrc = fs
      .readFileSync(path.join(ROOT, "src/components/top-navbar.tsx"), "utf8")
      .replace(/\r\n/g, "\n");
    assert.ok(
      navbarSrc.includes("MindX Bot v3.6.3") ||
        navbarSrc.includes("MindX Bot {APP_VERSION_LABEL}")
    );
    console.log("  -> PASS V363-04.");

    // =========================================================================
    // [V363-05] Read-Only Live Tier 1 HTTP Smoke Check
    // =========================================================================
    console.log("5. [V363-05] Checking live read-only Tier 1 Google Drive listing...");
    const liveItems = await listPublicDriveFolderHttp(DEFAULT_SPCK_STUDENT_THUMBNAIL_FOLDER_ID);
    if (liveItems === null) {
      console.log("  -> INFO: Live Google Drive unreachable/offline; skipping live Tier 1 check.");
    } else {
      assert.equal(
        matchDriveClassSubfolder("VT-C4K-GA38", liveItems)?.name,
        "GA38",
        "Expected live Google Drive folder to contain GA38!"
      );
      assert.equal(
        matchDriveClassSubfolder("VT-JSB16", liveItems)?.name,
        "JSB16",
        "Expected live Google Drive folder to contain JSB16!"
      );
      console.log(`  -> PASS V363-05 (${liveItems.length} folders seen cleanly via Tier 1 HTTP).`);
    }

    // =========================================================================
    // [V363-06] Codex Audit Hardening: Verified Same-ID Force Refresh, Symlinks,
    //           Spoofed Owner Image Guard, Untouched VERIFIED Scan & >20MB Stream
    // =========================================================================
    console.log("6. [V363-06] Verifying Codex audit hardening invariants...");

    // 6a. Same-fileId forced refresh AFTER Session 12 is VERIFIED must version filename instead of overwriting verified snapshot bytes!
    const v363Class6 = "VT-C4K-GA38";
    const s12Before6 = spckSessionRepo.findOne(v363Class6, "GA38_1", 12)!;
    assert.equal(s12Before6.draftStatus, "VERIFIED");
    const expectedV1Bytes = updatedPosterPng;
    const expectedV1Sha = crypto.createHash("sha256").update(expectedV1Bytes).digest("hex");
    // Ensure expectedDriveThumbPath still holds exact V1 bytes
    assert.equal(
      crypto.createHash("sha256").update(fs.readFileSync(expectedDriveThumbPath)).digest("hex"),
      expectedV1Sha
    );
    const v3PosterBytes = makeSolidPngBuffer(836, 941, 240, 40, 140);
    const v3Sha8 = crypto.createHash("sha256").update(v3PosterBytes).digest("hex").slice(0, 8);
    currentPosterBytes = v3PosterBytes;
    driveHasAnNhien = true;
    const syncForce6 = await syncClassStudentThumbnailsFromGoogleDrive({
      classId: v363Class6,
      sessionNumber: 13,
      forceRedownload: true,
      _testDriveProvider: testProvider,
    });
    assert.equal(syncForce6.failedCount, 0);
    // Original verified snapshot file on disk MUST keep exact V1 SHA-256 (0 VERIFIED_FILE_DRIFT!)
    assert.equal(
      crypto.createHash("sha256").update(fs.readFileSync(expectedDriveThumbPath)).digest("hex"),
      expectedV1Sha,
      "Frozen VERIFIED snapshot file must NEVER be overwritten in-place on forced Drive refresh!"
    );
    assert.equal(
      checkSpckSnapshotFileDrift(
        parseSpckSubmissionSnapshot(spckSessionRepo.findOne(v363Class6, "GA38_1", 12)!.lastVerifiedSnapshotJson)
      ).hasFileDrift,
      false
    );
    const s13AfterForce6 = spckSessionRepo.findOne(v363Class6, "GA38_1", 13)!;
    assert.match(
      path.basename(s13AfterForce6.thumbnailPath || ""),
      new RegExp(`^thumb_gdrive_GDRV_AN_NHIEN_001_${v3Sha8}\\.png$`)
    );
    assert.equal(
      readActiveGdriveThumbManifest(path.join(anNhienDir, "_spck_owner_uploads"))?.activeFileName,
      `thumb_gdrive_GDRV_AN_NHIEN_001_${v3Sha8}.png`
    );

    // 6b. Symlink/junction `_spck_owner_uploads` inside allowed temp root must be rejected (cross-student containment)
    const crossTargetDir = path.join(gaClassLocalDir, "ProtectedVictimTarget");
    fs.mkdirSync(crossTargetDir, { recursive: true });
    fs.writeFileSync(path.join(crossTargetDir, "thumb_gdrive_SECRET.png"), appShotPng);
    const plantedStuDir = path.join(gaClassLocalDir, "Tran Hoang Long");
    fs.mkdirSync(plantedStuDir, { recursive: true });
    const plantedOwnerDir = path.join(plantedStuDir, "_spck_owner_uploads");
    fs.symlinkSync(
      crossTargetDir,
      plantedOwnerDir,
      process.platform === "win32" ? "junction" : "dir"
    );
    studentRepo.upsert({
      studentId: "GA38_3",
      classId: v363Class6,
      fullName: "Nguyễn Hoàng Long",
      isActive: 1,
    });
    spckUploadRepo.upsert({
      classId: v363Class6,
      studentId: "GA38_3",
      localFolderPath: plantedStuDir,
      matchScore: 1,
      isConfirmedByTeacher: 1,
      projectTitle: "SPCK Hoàng Long",
      baseProjectTitle: "SPCK Hoàng Long",
      thumbnailPath: DEFAULT_SPCK_THUMBNAIL_PATH,
      screenshotsJson: "[]",
      attachmentsJson: "[]",
      youtubeUrlsJson: "[]",
      relatedLinksJson: "[]",
      teacherComment: "",
      contentHash: "",
      status: "DRAFT",
    });
    const symlinkSyncRes = await syncClassStudentThumbnailsFromGoogleDrive({
      classId: v363Class6,
      studentIds: ["GA38_3"],
      sessionNumber: 13,
      _testDriveProvider: {
        listFolder: async (fid) =>
          fid === DEFAULT_SPCK_STUDENT_THUMBNAIL_FOLDER_ID
            ? [{ id: "GA38_SUBFOLDER_01", name: "GA38", isFolder: true }]
            : [{ id: "GDRV_HLONG_0001", name: "Hoàng Long.png", isFolder: false }],
        downloadFile: async () => v3PosterBytes,
      },
    });
    assert.equal(symlinkSyncRes.failedCount, 1);
    assert.equal(symlinkSyncRes.results[0].status, "FAILED");
    assert.match(symlinkSyncRes.results[0].errorMessage || "", /Security|liên kết|symlink/i);
    assert.equal(
      fs.existsSync(path.join(crossTargetDir, "thumb_gdrive_SECRET.png")),
      true,
      "Symlink rejection must stop BEFORE touching or cleaning target directory!"
    );

    // 6c. Manual upload_owner_image rejects spoofed script bytes & symlink ownerDir
    const spoofUploadRes = await capturePost(
      localJsonRequest("http://127.0.0.1:3000/api/spck/capture-screenshots", {
        action: "upload_owner_image",
        classId: v363Class6,
        studentId: "GA38_1",
        sessionNumber: 13,
        role: "thumbnail",
        files: [
          {
            fileName: "evil.png",
            dataUrl: `data:image/png;base64,${Buffer.from("<script>alert(1)</script>").toString("base64")}`,
          },
        ],
      })
    );
    assert.equal(spoofUploadRes.status, 400);

    // 6d. Untouched VERIFIED Session 12 using old `_spck_app_shots` must NOT be demoted by `preferDefaultLogoWhenNoOwnerPhoto` scan
    const legacyVerifiedDir = path.join(gaClassLocalDir, "Legacy Verified Student");
    fs.mkdirSync(path.join(legacyVerifiedDir, "_spck_app_shots"), { recursive: true });
    fs.writeFileSync(path.join(legacyVerifiedDir, "main.py"), "print('stable')\n", "utf8");
    const legacyShot = path.join(legacyVerifiedDir, "_spck_app_shots", "shot_legacy.png");
    fs.writeFileSync(legacyShot, appShotPng);
    studentRepo.upsert({
      studentId: "GA38_LEG",
      classId: v363Class6,
      fullName: "Lê Khánh Thi",
      isActive: 1,
    });
    spckUploadRepo.upsert({
      classId: v363Class6,
      studentId: "GA38_LEG",
      localFolderPath: legacyVerifiedDir,
      matchScore: 1,
      isConfirmedByTeacher: 1,
      projectTitle: "Chess - Lê Khánh Thi",
      baseProjectTitle: "Chess - Lê Khánh Thi",
      thumbnailPath: legacyShot,
      screenshotsJson: JSON.stringify([legacyShot]),
      attachmentsJson: JSON.stringify([path.join(legacyVerifiedDir, "main.py")]),
      youtubeUrlsJson: "[]",
      relatedLinksJson: "[]",
      teacherComment: "- Nhận xét đã duyệt.",
      contentHash: "",
      status: "VERIFIED",
    });
    const legDraft = spckSessionRepo.getOrInitSessionDraft(v363Class6, "GA38_LEG", 12, "Lê Khánh Thi");
    const legApp = spckSessionRepo.approveSessionDraft(v363Class6, "GA38_LEG", 12, legDraft.draftVersion);
    spckSessionRepo.markSessionVerifiedFromUpload(
      v363Class6,
      "GA38_LEG",
      12,
      {
        ...spckUploadRepo.findOne(v363Class6, "GA38_LEG")!,
        projectTitle: legApp.record.projectTitle,
        teacherComment: legApp.record.teacherComment,
        contentHash: legApp.record.approvedContentHash,
      },
      "2026-11-18T10:00:00",
      "LMS_WORK_LEG_12"
    );
    // Clean up planted junction folder so scan only checks real folders cleanly, then mark folder prepped
    fs.rmSync(plantedStuDir, { recursive: true, force: true });
    const { computeStudentFolderContentDigest } = await import("../src/lib/local-files/spck-scanner");
    spckUploadRepo.markFolderPrepped(
      v363Class6,
      "GA38_LEG",
      computeStudentFolderContentDigest(legacyVerifiedDir).digest
    );
    const legScanRes = await scanPost(
      localJsonRequest("http://127.0.0.1:3000/api/spck/scan", {
        classId: v363Class6,
        folderPath: gaClassLocalDir,
        sessionNumber: 12,
        syncActiveSession: true,
        preferDefaultLogoWhenNoOwnerPhoto: true,
      })
    );
    assert.equal(legScanRes.status, 200);
    assert.equal(
      spckSessionRepo.findOne(v363Class6, "GA38_LEG", 12)?.draftStatus,
      "VERIFIED",
      "Untouched VERIFIED Session 12 must NOT be demoted merely because preferDefaultLogoWhenNoOwnerPhoto replaced _spck_app_shots in shared pool!"
    );

    // 6e. Bounded streaming: >20MB Content-Length cancels stream without buffering giant payload
    const origFetch6 = globalThis.fetch;
    let bodyReadCancelled = false;
    try {
      globalThis.fetch = (async () =>
        ({
          ok: true,
          status: 200,
          headers: new Headers({
            "content-type": "image/png",
            "content-length": String(25 * 1024 * 1024),
          }),
          body: {
            cancel: async () => {
              bodyReadCancelled = true;
            },
            getReader: () => {
              throw new Error("Should not call getReader when Content-Length > 20MB!");
            },
          },
        } as unknown as Response)) as typeof fetch;
      const hugeRes = await downloadPublicDriveImageHttp("G_HUGE_FILE_00001");
      assert.equal(hugeRes, null);
      assert.equal(bodyReadCancelled, true);
    } finally {
      globalThis.fetch = origFetch6;
    }

    // 6f. Protected `<sha8>` hash-prefix collision must preserve BOTH protected files and pick `<sha16>`
    const v4PosterBytes = makeSolidPngBuffer(836, 941, 15, 210, 120);
    const v4FullSha = crypto.createHash("sha256").update(v4PosterBytes).digest("hex");
    const v4Sha8 = v4FullSha.slice(0, 8);
    const v4Sha16 = v4FullSha.slice(0, 16);
    const collidingSha8Name = `thumb_gdrive_GDRV_AN_NHIEN_001_${v4Sha8}.png`;
    const collidingSha8Path = path.join(anNhienDir, "_spck_owner_uploads", collidingSha8Name);
    const collidingPreBytes = makeSolidPngBuffer(836, 941, 90, 90, 90);
    const collidingPreSha = crypto.createHash("sha256").update(collidingPreBytes).digest("hex");
    fs.writeFileSync(collidingSha8Path, collidingPreBytes);
    // Lock colliding `<v4Sha8>` inside Session 12's frozen `approvedSnapshotJson` (while keeping `lastVerifiedSnapshotJson` valid too)
    const curS12 = spckSessionRepo.findOne(v363Class6, "GA38_1", 12)!;
    const prevAppSnap = JSON.parse(curS12.approvedSnapshotJson || "{}");
    prevAppSnap.screenshots = [collidingSha8Path];
    db.prepare(
      `UPDATE spck_session_submissions SET approvedSnapshotJson = ? WHERE classId = ? AND studentId = 'GA38_1' AND sessionNumber = 12`
    ).run(JSON.stringify(prevAppSnap), v363Class6);

    currentPosterBytes = v4PosterBytes;
    const syncCollision6f = await syncClassStudentThumbnailsFromGoogleDrive({
      classId: v363Class6,
      sessionNumber: 13,
      forceRedownload: true,
      _testDriveProvider: testProvider,
    });
    assert.equal(syncCollision6f.failedCount, 0);
    assert.equal(
      crypto.createHash("sha256").update(fs.readFileSync(collidingSha8Path)).digest("hex"),
      collidingPreSha,
      "Colliding protected `<sha8>` file must NEVER be overwritten!"
    );
    const s13AfterCollision6f = spckSessionRepo.findOne(v363Class6, "GA38_1", 13)!;
    assert.equal(
      path.basename(s13AfterCollision6f.thumbnailPath || ""),
      `thumb_gdrive_GDRV_AN_NHIEN_001_${v4Sha16}.png`
    );

    // 6g. Capture-route junction rejection (403) + >20MB manual upload size cap (400)
    const capJuncStuDir = path.join(gaClassLocalDir, "Capture Junction Student");
    const capJuncVictim = path.join(gaClassLocalDir, "Capture Junction Victim");
    fs.mkdirSync(capJuncStuDir, { recursive: true });
    fs.mkdirSync(capJuncVictim, { recursive: true });
    fs.symlinkSync(
      capJuncVictim,
      path.join(capJuncStuDir, "_spck_owner_uploads"),
      process.platform === "win32" ? "junction" : "dir"
    );
    studentRepo.upsert({
      studentId: "GA38_CAPJ",
      classId: v363Class6,
      fullName: "Nguyễn Junction Test",
      isActive: 1,
    });
    spckUploadRepo.upsert({
      classId: v363Class6,
      studentId: "GA38_CAPJ",
      localFolderPath: capJuncStuDir,
      matchScore: 1,
      isConfirmedByTeacher: 1,
      projectTitle: "SPCK Junction",
      baseProjectTitle: "SPCK Junction",
      thumbnailPath: DEFAULT_SPCK_THUMBNAIL_PATH,
      screenshotsJson: "[]",
      attachmentsJson: "[]",
      youtubeUrlsJson: "[]",
      relatedLinksJson: "[]",
      teacherComment: "",
      contentHash: "",
      status: "DRAFT",
    });
    const capJunctionRes = await capturePost(
      localJsonRequest("http://127.0.0.1:3000/api/spck/capture-screenshots", {
        action: "upload_owner_image",
        classId: v363Class6,
        studentId: "GA38_CAPJ",
        sessionNumber: 13,
        role: "thumbnail",
        files: [
          {
            fileName: "valid.png",
            dataUrl: `data:image/png;base64,${manualUploadPng.toString("base64")}`,
          },
        ],
      })
    );
    assert.equal(capJunctionRes.status, 403, "Capture route must reject symlinked _spck_owner_uploads with 403!");
    assert.equal(fs.readdirSync(capJuncVictim).length, 0);
    fs.rmSync(capJuncStuDir, { recursive: true, force: true });

    const oversizedDataUrl = `data:image/png;base64,${"A".repeat(29 * 1024 * 1024)}`;
    const oversizedUploadRes = await capturePost(
      localJsonRequest("http://127.0.0.1:3000/api/spck/capture-screenshots", {
        action: "upload_owner_image",
        classId: v363Class6,
        studentId: "GA38_1",
        sessionNumber: 13,
        role: "thumbnail",
        files: [{ fileName: "huge.png", dataUrl: oversizedDataUrl }],
      })
    );
    assert.equal(oversizedUploadRes.status, 400, "Manual upload >20MB must return 400!");

    // 6h. Tier 2 bounded chunked streaming (no Content-Length) + untrusted redirect rejection
    let chunksSentByMock = 0;
    const chunkedServer = http.createServer((req, res) => {
      if (req.url === "/redirect-evil") {
        res.writeHead(302, { Location: "https://evil.example.com/steal.png" });
        res.end();
        return;
      }
      // Deliberately omit Content-Length -> Transfer-Encoding: chunked
      res.writeHead(200, { "Content-Type": "image/png" });
      let sent = 0;
      const chunk = Buffer.alloc(512 * 1024, 0x41);
      const timer = setInterval(() => {
        if (res.destroyed || sent >= 25) {
          clearInterval(timer);
          if (!res.destroyed) res.end();
          return;
        }
        chunksSentByMock++;
        sent++;
        res.write(chunk);
      }, 5);
    });
    await new Promise<void>((resolve) => chunkedServer.listen(0, "127.0.0.1", resolve));
    try {
      const port = (chunkedServer.address() as { port: number }).port;
      let evilCookieLookups = 0;
      const blockedEvilRes = await fetchBoundedGoogleDriveBufferWithCookies(
        `http://127.0.0.1:${port}/redirect-evil`,
        async (u) => {
          if (u.includes("evil.example.com")) evilCookieLookups++;
          return [{ name: "SID", value: "SECRET_COOKIE" }];
        },
        { maxBytes: 2 * 1024 * 1024, _allowTestHttpLocalhost: true }
      );
      assert.equal(blockedEvilRes, null);
      assert.equal(evilCookieLookups, 0, "Must never attach cookies for untrusted redirect origin!");

      const boundedAbortRes = await fetchBoundedGoogleDriveBufferWithCookies(
        `http://127.0.0.1:${port}/chunked-stream`,
        async () => [{ name: "SID", value: "SECRET_COOKIE" }],
        { maxBytes: 2 * 1024 * 1024, _allowTestHttpLocalhost: true }
      );
      assert.equal(boundedAbortRes, null, "Chunked stream exceeding maxBytes without Content-Length must abort and return null!");
      assert.ok(chunksSentByMock < 20, `Expected early stream cancellation before 25 chunks, saw ${chunksSentByMock}`);
    } finally {
      chunkedServer.close();
    }

    console.log("  -> PASS V363-06.");

    // =========================================================================
    // [V363-07] v3.9.29 Drive-1, Drive-2, Drive-3 Race & Session-Isolation Guards
    // =========================================================================
    console.log("7. [V363-07] Verifying v3.9.29 Drive-1 (mid-download race), Drive-2 (empty expectedFolderPath), Drive-3 (thumbnail-only session sync)...");
    {
      const db7 = getDb();
      const validTinyPng = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
        "base64"
      );
      for (const mode of ["otherStudent", "sameStudent", "otherSession"] as const) {
        const cid7 =
          mode === "otherStudent"
            ? "VT-C4K-V3929-D1"
            : mode === "sameStudent"
            ? "VT-C4K-V3929-D2"
            : "VT-C4K-V3929-D3";
        const stuE = "STU_D_E";
        const stuF = "STU_D_F";
        const stuEName = "Vũ Thị Em";
        for (const sn of [12, 13, 14] as const) {
          db7
            .prepare(
              `INSERT OR REPLACE INTO classes_sessions (sessionId, classId, className, sessionNumber, date) VALUES (?, ?, ?, ?, '2026-12-14')`
            )
            .run(`${cid7}_S${sn}`, cid7, cid7, sn);
        }
        studentRepo.upsert({ classId: cid7, studentId: stuE, fullName: stuEName, isActive: 1 });
        studentRepo.upsert({ classId: cid7, studentId: stuF, fullName: "Ngô Văn Phúc", isActive: 1 });

        const save7 = async (studentId: string, sessionNumber: number, fields: Record<string, unknown>) => {
          const res = await saveDraftPost(
            localJsonRequest("http://127.0.0.1:3000/api/spck/save-draft", {
              classId: cid7,
              studentId,
              sessionNumber,
              ...fields,
            })
          );
          assert.equal(res.status, 200, await res.text());
        };

        const root7 = resolveDefaultSpckClassFolder(cid7, { createIfMissing: true });
        const folderE = path.join(root7, stuEName);
        const manualDir = path.join(root7, "TeacherSelected");
        const destOwnerDir = path.join(folderE, "_spck_owner_uploads");
        fs.mkdirSync(manualDir, { recursive: true });
        const attach14 = path.join(manualDir, "final14.py");
        fs.writeFileSync(attach14, "print(14)\n", "utf8");
        const teacherChoice = {
          localFolderPath: manualDir,
          isConfirmedByTeacher: true,
          attachments: [attach14],
          youtubeUrls: ["https://youtu.be/s14demo1234"],
          projectTitle: "Final Project 14",
        };

        if (mode === "otherSession") {
          await save7(stuE, 14, teacherChoice);
          await save7(stuE, 12, { teacherComment: "Session 12 only" });
          const pre12 = spckSessionRepo.findOne(cid7, stuE, 12)!;
          assert.equal(pre12.localFolderPath, "");
          assert.equal(pre12.attachmentsJson, "[]");
          assert.equal(pre12.isConfirmedByTeacher, 0);
        } else {
          spckUploadRepo.upsert({
            classId: cid7,
            studentId: stuE,
            localFolderPath: "",
            matchScore: 0,
            isConfirmedByTeacher: 0,
            projectTitle: "SPCK E",
            baseProjectTitle: "SPCK E",
            thumbnailPath: "",
            screenshotsJson: "[]",
            attachmentsJson: "[]",
            youtubeUrlsJson: "[]",
            relatedLinksJson: "[]",
            teacherComment: "",
            contentHash: "",
            status: "DRAFT",
          });
        }

        const priorF = path.join(destOwnerDir, "thumb_gdrive_original_F.png");
        const photoId7 = "1PHOTO_V3929_EM_ID_0001";
        let entered = 0;
        const sync7 = await syncClassStudentThumbnailsFromGoogleDrive({
          classId: cid7,
          driveFolderUrl: "https://drive.google.com/drive/folders/1ROOT_V3929_DRIVE_0001",
          studentIds: [stuE],
          sessionNumber: 14,
          _testDriveProvider: {
            listFolder: async () => [{ id: photoId7, name: "Vu Thi Em.png", isFolder: false }],
            downloadFile: async () => {
              entered++;
              if (mode === "otherStudent") {
                assert.ok(fs.existsSync(folderE));
                fs.mkdirSync(destOwnerDir, { recursive: true });
                fs.writeFileSync(priorF, validTinyPng);
                fs.writeFileSync(
                  path.join(destOwnerDir, ACTIVE_GDRIVE_THUMB_MANIFEST),
                  JSON.stringify({
                    version: 1,
                    status: "ACTIVE",
                    activeFileName: path.basename(priorF),
                    fileId: "original_F",
                  })
                );
                await save7(stuF, 14, {
                  localFolderPath: folderE,
                  thumbnailPath: priorF,
                  isConfirmedByTeacher: true,
                });
              }
              if (mode === "sameStudent") {
                await save7(stuE, 14, teacherChoice);
              }
              return validTinyPng;
            },
          },
        });
        assert.equal(entered, 1);

        if (mode === "otherStudent") {
          // [Drive-1] F's prior image & manifest MUST remain 100% intact; E's new file MUST NOT exist!
          assert.equal(sync7.failedCount, 1);
          assert.equal(sync7.results[0].status, "FAILED");
          assert.equal(fs.existsSync(priorF), true, "[Drive-1] F's active Drive image must not be deleted!");
          assert.equal(
            fs.existsSync(path.join(destOwnerDir, `thumb_gdrive_${photoId7}.png`)),
            false,
            "[Drive-1] Conflicted E image must not be written to F's folder!"
          );
          const curManifest = JSON.parse(
            fs.readFileSync(path.join(destOwnerDir, ACTIVE_GDRIVE_THUMB_MANIFEST), "utf8")
          );
          assert.equal(curManifest.fileId, "original_F", "[Drive-1] F's manifest must stay original_F!");
          assert.equal(spckUploadRepo.findOne(cid7, stuE)!.localFolderPath, "");
        }
        if (mode === "sameStudent") {
          // [Drive-2] Teacher's mid-download folder choice TeacherSelected MUST NOT be overwritten!
          assert.equal(sync7.failedCount, 1);
          assert.equal(sync7.results[0].status, "FAILED");
          assert.equal(spckUploadRepo.findOne(cid7, stuE)!.localFolderPath, manualDir);
          const s14After = spckSessionRepo.findOne(cid7, stuE, 14)!;
          assert.equal(s14After.localFolderPath, manualDir);
          assert.equal(s14After.isConfirmedByTeacher, 1);
          assert.ok(s14After.attachmentsJson.includes("final14.py"));
        }
        if (mode === "otherSession") {
          // [Drive-3] Syncing S14 Drive thumbnail MUST NOT copy S14 folder/files/links/confirmed into empty S12!
          assert.equal(sync7.failedCount, 0);
          assert.equal(sync7.results[0].status, "APPLIED_DRIVE");
          const s12After = spckSessionRepo.findOne(cid7, stuE, 12)!;
          assert.equal(s12After.localFolderPath, "", "[Drive-3] Empty S12 folder must remain empty!");
          assert.equal(s12After.attachmentsJson, "[]", "[Drive-3] Empty S12 attachments must remain []!");
          assert.equal(s12After.isConfirmedByTeacher, 0, "[Drive-3] Empty S12 confirmation must remain 0!");
          assert.equal(s12After.youtubeUrlsJson, "[]");
          assert.equal(s12After.teacherComment, "Session 12 only");
          const s14After = spckSessionRepo.findOne(cid7, stuE, 14)!;
          assert.match(path.basename(s14After.thumbnailPath || ""), new RegExp(`^thumb_gdrive_${photoId7}\\.png$`));
        }
      }

      // [P1-DRIVE1-DB-BEFORE-DISK] Disk write failure (blocked by directory at target path AND post-DB write failure)
      // MUST NOT leave SQLite pointing to a non-file/missing thumbnailPath!
      {
        const cidDisk = "VT-C4K-V3929-DISK";
        const stuDisk = "STU_DISK_FAIL";
        for (const sn of [12, 13, 14] as const) {
          db7
            .prepare(
              `INSERT OR REPLACE INTO classes_sessions (sessionId, classId, className, sessionNumber, date) VALUES (?, ?, ?, ?, '2026-12-14')`
            )
            .run(`${cidDisk}_S${sn}`, cidDisk, cidDisk, sn);
        }
        studentRepo.upsert({
          classId: cidDisk,
          studentId: stuDisk,
          fullName: "Lê Lỗi Đĩa",
          isActive: 1,
        });
        const rootDisk = resolveDefaultSpckClassFolder(cidDisk, { createIfMissing: true });
        const stuDiskDir = path.join(rootDisk, "Le Loi Dia");
        const stuDiskOwnerDir = path.join(stuDiskDir, "_spck_owner_uploads");
        fs.mkdirSync(stuDiskOwnerDir, { recursive: true });
        const origThumbDisk = path.join(stuDiskOwnerDir, "thumb_manual_keep.png");
        fs.writeFileSync(origThumbDisk, validTinyPng);

        // Save initial valid state pointing to origThumbDisk
        const saveDiskRes = await saveDraftPost(
          localJsonRequest("http://127.0.0.1:3000/api/spck/save-draft", {
            classId: cidDisk,
            studentId: stuDisk,
            sessionNumber: 14,
            localFolderPath: stuDiskDir,
            thumbnailPath: origThumbDisk,
            isConfirmedByTeacher: true,
            projectTitle: "Dự án Lỗi Đĩa",
          })
        );
        assert.equal(saveDiskRes.status, 200);

        // Case A: Directory obstructing finalDriveThumbPath -> pre-DB check rejects, DB stays origThumbDisk!
        const photoIdDiskA = "1PHOTO_DISK_BLOCK_0001";
        const blockingDirA = path.join(stuDiskOwnerDir, `thumb_gdrive_${photoIdDiskA}.png`);
        fs.mkdirSync(blockingDirA, { recursive: true });
        const diskSyncA = await syncClassStudentThumbnailsFromGoogleDrive({
          classId: cidDisk,
          driveFolderUrl: "https://drive.google.com/drive/folders/1ROOT_V3929_DISK_0001",
          studentIds: [stuDisk],
          sessionNumber: 14,
          _testDriveProvider: {
            listFolder: async () => [
              { id: photoIdDiskA, name: "Le Loi Dia.png", isFolder: false },
            ],
            downloadFile: async () => validTinyPng,
          },
        });
        assert.equal(diskSyncA.failedCount, 1);
        assert.equal(diskSyncA.results[0].status, "FAILED");
        assert.equal(
          spckUploadRepo.findOne(cidDisk, stuDisk)!.thumbnailPath,
          origThumbDisk,
          "[P1-DRIVE1-DB-BEFORE-DISK] spck_uploads.thumbnailPath must remain origThumbDisk when target is a directory!"
        );
        assert.equal(
          spckSessionRepo.findOne(cidDisk, stuDisk, 14)!.thumbnailPath,
          origThumbDisk,
          "[P1-DRIVE1-DB-BEFORE-DISK] session 14 thumbnailPath must remain origThumbDisk!"
        );
        assert.equal(fs.lstatSync(spckUploadRepo.findOne(cidDisk, stuDisk)!.thumbnailPath!).isFile(), true);

        // Case B: Post-DB fs.renameSync failure -> rollback restores BOTH spck_uploads & spck_session_submissions + cleans .tmp!
        const photoIdDiskB = "1PHOTO_DISK_RENAME_FAIL_0002";
        const targetThumbB = path.join(stuDiskOwnerDir, `thumb_gdrive_${photoIdDiskB}.png`);
        const origRenameSync = fs.renameSync;
        (fs as any).renameSync = (src: fs.PathLike, dst: fs.PathLike) => {
          if (String(dst).includes(photoIdDiskB)) {
            const e: any = new Error("EACCES: injected rename failure");
            e.code = "EACCES";
            throw e;
          }
          return origRenameSync(src, dst);
        };
        try {
          const diskSyncB = await syncClassStudentThumbnailsFromGoogleDrive({
            classId: cidDisk,
            driveFolderUrl: "https://drive.google.com/drive/folders/1ROOT_V3929_DISK_0001",
            studentIds: [stuDisk],
            sessionNumber: 14,
            _testDriveProvider: {
              listFolder: async () => [
                { id: photoIdDiskB, name: "Le Loi Dia.png", isFolder: false },
              ],
              downloadFile: async () => validTinyPng,
            },
          });
          assert.equal(diskSyncB.failedCount, 1);
          assert.equal(diskSyncB.results[0].status, "FAILED");
          assert.equal(diskSyncB.downloadedCount, 0);
        } finally {
          (fs as any).renameSync = origRenameSync;
        }
        assert.equal(
          spckUploadRepo.findOne(cidDisk, stuDisk)!.thumbnailPath,
          origThumbDisk,
          "[P1-DRIVE1-DB-BEFORE-DISK] Post-DB renameSync failure must roll back spck_uploads.thumbnailPath!"
        );
        assert.equal(
          spckSessionRepo.findOne(cidDisk, stuDisk, 14)!.thumbnailPath,
          origThumbDisk,
          "[P1-DRIVE1-DB-BEFORE-DISK] Post-DB renameSync failure must roll back session 14 thumbnailPath!"
        );
        assert.equal(fs.existsSync(targetThumbB), false);
        assert.equal(fs.existsSync(`${targetThumbB}.tmp`), false, "[P1-DRIVE1] Stale .tmp file must be cleaned up!");
      }

      // [P1-DRIVE2-SAME-FOLDER-DRIFT] Teacher changes thumbnailPath / confirmation (bumping draftSeq) on the SAME folder
      // mid-download -> Drive sync MUST reject cleanly with 0 DB/disk overwrites!
      {
        const cidDrift = "VT-C4K-V3929-DRIFT";
        const stuDrift = "STU_SAME_FOLDER_DRIFT";
        for (const sn of [12, 13, 14] as const) {
          db7
            .prepare(
              `INSERT OR REPLACE INTO classes_sessions (sessionId, classId, className, sessionNumber, date) VALUES (?, ?, ?, ?, '2026-12-14')`
            )
            .run(`${cidDrift}_S${sn}`, cidDrift, cidDrift, sn);
        }
        studentRepo.upsert({
          classId: cidDrift,
          studentId: stuDrift,
          fullName: "Phạm Cùng Thư Mục",
          isActive: 1,
        });
        const rootDrift = resolveDefaultSpckClassFolder(cidDrift, { createIfMissing: true });
        const folderA = path.join(rootDrift, "FolderA");
        const ownerDirA = path.join(folderA, "_spck_owner_uploads");
        fs.mkdirSync(ownerDirA, { recursive: true });
        const teacherManualThumb = path.join(ownerDirA, "thumb_manual_teacher_pick.png");
        fs.writeFileSync(teacherManualThumb, validTinyPng);

        const initDriftRes = await saveDraftPost(
          localJsonRequest("http://127.0.0.1:3000/api/spck/save-draft", {
            classId: cidDrift,
            studentId: stuDrift,
            sessionNumber: 14,
            localFolderPath: folderA,
            thumbnailPath: DEFAULT_SPCK_THUMBNAIL_PATH,
            isConfirmedByTeacher: true,
            projectTitle: "Dự án FolderA",
          })
        );
        assert.equal(initDriftRes.status, 200);

        const photoIdDrift = "1PHOTO_DRIFT_SAME_FOLDER_001";
        const driftSync = await syncClassStudentThumbnailsFromGoogleDrive({
          classId: cidDrift,
          driveFolderUrl: "https://drive.google.com/drive/folders/1ROOT_V3929_DRIFT_0001",
          studentIds: [stuDrift],
          sessionNumber: 14,
          _testDriveProvider: {
            listFolder: async () => [
              { id: photoIdDrift, name: "Pham Cung Thu Muc.png", isFolder: false },
            ],
            downloadFile: async () => {
              // Teacher manually updates thumbnail on the EXACT SAME FolderA mid-download!
              const midSave = await saveDraftPost(
                localJsonRequest("http://127.0.0.1:3000/api/spck/save-draft", {
                  classId: cidDrift,
                  studentId: stuDrift,
                  sessionNumber: 14,
                  localFolderPath: folderA,
                  thumbnailPath: teacherManualThumb,
                  isConfirmedByTeacher: true,
                })
              );
              assert.equal(midSave.status, 200);
              return validTinyPng;
            },
          },
        });
        assert.equal(driftSync.failedCount, 1);
        assert.equal(driftSync.results[0].status, "FAILED");
        assert.equal(driftSync.downloadedCount, 0);
        assert.equal(
          spckUploadRepo.findOne(cidDrift, stuDrift)!.thumbnailPath,
          teacherManualThumb,
          "[P1-DRIVE2-SAME-FOLDER-DRIFT] spck_uploads must preserve teacher's mid-download manual thumbnail!"
        );
        assert.equal(
          spckSessionRepo.findOne(cidDrift, stuDrift, 14)!.thumbnailPath,
          teacherManualThumb,
          "[P1-DRIVE2-SAME-FOLDER-DRIFT] Session 14 must preserve teacher's mid-download manual thumbnail!"
        );
        assert.equal(
          fs.existsSync(path.join(ownerDirA, `thumb_gdrive_${photoIdDrift}.png`)),
          false,
          "[P1-DRIVE2-SAME-FOLDER-DRIFT] Drive file must not be written after mid-download drift!"
        );
      }
    }
    console.log("  -> PASS V363-07.");

    // =========================================================================
    // [V363-08] v3.9.30 P1-5, P1-6, P1-7 (Ca 1 & Ca 2) Regression Guards
    // =========================================================================
    console.log("8. [V363-08] Verifying v3.9.30 P1-5 (other-session draft protection), P1-6 (manifest/same-file rollback), P1-7 (pre-network drift & PENDING_VERIFICATION)...");
    {
      const db8 = getDb();
      const { deactivateGdriveThumbnailForStudent } = await import(
        "../src/lib/google-drive/spck-drive-thumbnails"
      );
      const pngOld = makeSolidPngBuffer(32, 18, 20, 120, 220);
      const pngNew = makeSolidPngBuffer(32, 18, 220, 80, 30);
      const pngOldSha = crypto.createHash("sha256").update(pngOld).digest("hex");

      // 8a. [P1-5] Syncing Session 14 MUST NOT delete a thumbnail file still referenced by Session 12 DRAFT!
      {
        const cidP15 = "VT-C4K-V3930-P15";
        const stuP15 = "STU_P15";
        for (const sn of [12, 13, 14] as const) {
          db8
            .prepare(
              `INSERT OR REPLACE INTO classes_sessions (sessionId, classId, className, sessionNumber, date) VALUES (?, ?, ?, ?, '2026-12-14')`
            )
            .run(`${cidP15}_S${sn}`, cidP15, cidP15, sn);
        }
        studentRepo.upsert({
          classId: cidP15,
          studentId: stuP15,
          fullName: "Nguyễn Bảo Vệ Nháp",
          isActive: 1,
        });
        const rootP15 = resolveDefaultSpckClassFolder(cidP15, { createIfMissing: true });
        const folder14 = path.join(rootP15, "Nguyen Bao Ve Nhap");
        const ownerDir14 = path.join(folder14, "_spck_owner_uploads");
        fs.mkdirSync(ownerDir14, { recursive: true });
        const oldS12Thumb = path.join(ownerDir14, "thumb_gdrive_1OLD_S12_REF_0001.png");
        fs.writeFileSync(oldS12Thumb, pngOld);

        // Save Session 14 pointing to oldS12Thumb first, then save empty-folder Session 12 DRAFT referencing oldS12Thumb
        assert.equal(
          (
            await saveDraftPost(
              localJsonRequest("http://127.0.0.1:3000/api/spck/save-draft", {
                classId: cidP15,
                studentId: stuP15,
                sessionNumber: 14,
                localFolderPath: folder14,
                thumbnailPath: oldS12Thumb,
                isConfirmedByTeacher: true,
                projectTitle: "SPCK B14",
              })
            )
          ).status,
          200
        );
        assert.equal(
          (
            await saveDraftPost(
              localJsonRequest("http://127.0.0.1:3000/api/spck/save-draft", {
                classId: cidP15,
                studentId: stuP15,
                sessionNumber: 12,
                localFolderPath: "",
                thumbnailPath: oldS12Thumb,
                isConfirmedByTeacher: false,
                teacherComment: "Nháp B12 dùng ảnh cũ",
              })
            )
          ).status,
          200
        );
        db8
          .prepare(
            `UPDATE spck_session_submissions SET draftStatus = 'DRAFT' WHERE classId = ? AND studentId = ? AND sessionNumber = 12`
          )
          .run(cidP15, stuP15);
        assert.equal(spckSessionRepo.findOne(cidP15, stuP15, 12)!.thumbnailPath, oldS12Thumb);

        const newPhotoId = "1NEW_S14_PHOTO_ID_0002";
        const p15Sync = await syncClassStudentThumbnailsFromGoogleDrive({
          classId: cidP15,
          driveFolderUrl: "https://drive.google.com/drive/folders/1ROOT_V3930_P15_0001",
          studentIds: [stuP15],
          sessionNumber: 14,
          _testDriveProvider: {
            listFolder: async () => [
              { id: newPhotoId, name: "Nguyen Bao Ve Nhap.png", isFolder: false },
            ],
            downloadFile: async () => pngNew,
          },
        });
        assert.equal(p15Sync.failedCount, 0);
        assert.equal(p15Sync.results[0].status, "APPLIED_DRIVE");
        assert.equal(
          fs.existsSync(oldS12Thumb),
          true,
          "[P1-5] Ảnh bìa mà nháp Buổi 12 đang tham chiếu TUYỆT ĐỐI không được bị xóa khi đồng bộ Buổi 14!"
        );
        assert.equal(
          crypto.createHash("sha256").update(fs.readFileSync(oldS12Thumb)).digest("hex"),
          pngOldSha
        );
        assert.match(
          path.basename(spckSessionRepo.findOne(cidP15, stuP15, 14)!.thumbnailPath || ""),
          new RegExp(`^thumb_gdrive_${newPhotoId}\\.png$`)
        );
        // Also verify deactivateGdriveThumbnailForStudent for S14 preserves S12 DRAFT image
        deactivateGdriveThumbnailForStudent({
          classId: cidP15,
          studentId: stuP15,
          ownerDir: ownerDir14,
          expectedParentRealDir: folder14,
          forceOverwriteSessionNumber: 14,
        });
        assert.equal(
          fs.existsSync(oldS12Thumb),
          true,
          "[P1-5] deactivateGdriveThumbnailForStudent cho B14 vẫn phải giữ ảnh của nháp B12!"
        );
      }

      // 8b. [P1-6] Blocking `.active_gdrive_thumb.json.tmp` with a directory rolls back DB, draftVersion,
      //     manifest, AND newly-written OR same-filename-overwritten image bytes!
      {
        const cidP16 = "VT-C4K-V3930-P16";
        const stuP16 = "STU_P16";
        for (const sn of [12, 13, 14] as const) {
          db8
            .prepare(
              `INSERT OR REPLACE INTO classes_sessions (sessionId, classId, className, sessionNumber, date) VALUES (?, ?, ?, ?, '2026-12-14')`
            )
            .run(`${cidP16}_S${sn}`, cidP16, cidP16, sn);
        }
        studentRepo.upsert({
          classId: cidP16,
          studentId: stuP16,
          fullName: "Trần Hoàn Tác Manifest",
          isActive: 1,
        });
        const rootP16 = resolveDefaultSpckClassFolder(cidP16, { createIfMissing: true });
        const folderP16 = path.join(rootP16, "Tran Hoan Tac Manifest");
        const ownerDirP16 = path.join(folderP16, "_spck_owner_uploads");
        fs.mkdirSync(ownerDirP16, { recursive: true });

        const sameId = "1PHOTO_P16_SAME_ID_001";
        const samePath = path.join(ownerDirP16, `thumb_gdrive_${sameId}.png`);
        fs.writeFileSync(samePath, pngOld);
        const priorManifestStr = JSON.stringify({
          version: 1,
          status: "ACTIVE",
          activeFileName: path.basename(samePath),
          fileId: sameId,
          sourceFileName: "old.png",
          updatedAt: "2026-12-14T00:00:00.000Z",
        });
        const manifestFileP16 = path.join(ownerDirP16, ACTIVE_GDRIVE_THUMB_MANIFEST);
        fs.writeFileSync(manifestFileP16, priorManifestStr, "utf8");
        // Block `.active_gdrive_thumb.json.tmp` with a directory to force EISDIR during manifest write!
        fs.mkdirSync(`${manifestFileP16}.tmp`, { recursive: true });

        assert.equal(
          (
            await saveDraftPost(
              localJsonRequest("http://127.0.0.1:3000/api/spck/save-draft", {
                classId: cidP16,
                studentId: stuP16,
                sessionNumber: 14,
                localFolderPath: folderP16,
                thumbnailPath: samePath,
                isConfirmedByTeacher: true,
                projectTitle: "SPCK P16",
              })
            )
          ).status,
          200
        );
        const beforeUpload16 = spckUploadRepo.findOne(cidP16, stuP16)!;
        const beforeS14_16 = spckSessionRepo.findOne(cidP16, stuP16, 14)!;

        // Case A: Brand-new Drive photo ID -> manifest write fails -> new image deleted + DB & draftVersion rolled back!
        const newId16 = "1PHOTO_P16_NEW_ID_0002";
        const newPath16 = path.join(ownerDirP16, `thumb_gdrive_${newId16}.png`);
        const p16NewRes = await syncClassStudentThumbnailsFromGoogleDrive({
          classId: cidP16,
          driveFolderUrl: "https://drive.google.com/drive/folders/1ROOT_V3930_P16_0001",
          studentIds: [stuP16],
          sessionNumber: 14,
          _testDriveProvider: {
            listFolder: async () => [
              { id: newId16, name: "Tran Hoan Tac Manifest.png", isFolder: false },
            ],
            downloadFile: async () => pngNew,
          },
        });
        assert.equal(p16NewRes.failedCount, 1);
        assert.equal(p16NewRes.results[0].status, "FAILED");
        assert.equal(p16NewRes.downloadedCount, 0);
        assert.equal(fs.existsSync(newPath16), false, "[P1-6A] Ảnh mới tạo phải bị xóa khi manifest lỗi!");
        assert.equal(fs.existsSync(samePath), true, "[P1-6A] Ảnh cũ tuyệt đối không được bị cleanup!");
        assert.equal(fs.readFileSync(manifestFileP16, "utf8"), priorManifestStr);
        assert.equal(spckUploadRepo.findOne(cidP16, stuP16)!.thumbnailPath, beforeUpload16.thumbnailPath);
        assert.equal(spckUploadRepo.findOne(cidP16, stuP16)!.draftSeq, beforeUpload16.draftSeq);
        assert.equal(spckSessionRepo.findOne(cidP16, stuP16, 14)!.thumbnailPath, beforeS14_16.thumbnailPath);
        assert.equal(
          spckSessionRepo.findOne(cidP16, stuP16, 14)!.draftVersion,
          beforeS14_16.draftVersion,
          "[P1-6A] draftVersion Buổi 14 phải được hoàn tác về đúng bản trước commit!"
        );

        // Case B: Same-filename forced overwrite -> manifest write fails -> EXACT prior bytes restored!
        const p16SameRes = await syncClassStudentThumbnailsFromGoogleDrive({
          classId: cidP16,
          driveFolderUrl: "https://drive.google.com/drive/folders/1ROOT_V3930_P16_0001",
          studentIds: [stuP16],
          sessionNumber: 14,
          forceRedownload: true,
          _testDriveProvider: {
            listFolder: async () => [
              { id: sameId, name: "Tran Hoan Tac Manifest.png", isFolder: false },
            ],
            downloadFile: async () => pngNew,
          },
        });
        assert.equal(p16SameRes.failedCount, 1);
        assert.equal(p16SameRes.results[0].status, "FAILED");
        assert.equal(
          crypto.createHash("sha256").update(fs.readFileSync(samePath)).digest("hex"),
          pngOldSha,
          "[P1-6B] Ghi đè trùng tên thất bại ở bước manifest PHẢI khôi phục đúng nguyên vẹn byte ảnh cũ!"
        );
        assert.equal(fs.readFileSync(manifestFileP16, "utf8"), priorManifestStr);
        assert.equal(spckSessionRepo.findOne(cidP16, stuP16, 14)!.draftVersion, beforeS14_16.draftVersion);
      }

      // 8c. [P1-7 Ca 1] Pre-network snapshot: manual thumbnail saved DURING `listFolder` await MUST abort sync!
      {
        const cidP17a = "VT-C4K-V3930-P17A";
        const stuP17a = "STU_P17A";
        for (const sn of [12, 13, 14] as const) {
          db8
            .prepare(
              `INSERT OR REPLACE INTO classes_sessions (sessionId, classId, className, sessionNumber, date) VALUES (?, ?, ?, ?, '2026-12-14')`
            )
            .run(`${cidP17a}_S${sn}`, cidP17a, cidP17a, sn);
        }
        studentRepo.upsert({
          classId: cidP17a,
          studentId: stuP17a,
          fullName: "Hoàng Sửa Lúc List",
          isActive: 1,
        });
        const rootP17a = resolveDefaultSpckClassFolder(cidP17a, { createIfMissing: true });
        const folderP17a = path.join(rootP17a, "Hoang Sua Luc List");
        const ownerDirP17a = path.join(folderP17a, "_spck_owner_uploads");
        fs.mkdirSync(ownerDirP17a, { recursive: true });
        const manualThumbP17a = path.join(ownerDirP17a, "thumb_manual_during_list.png");
        fs.writeFileSync(manualThumbP17a, pngOld);

        assert.equal(
          (
            await saveDraftPost(
              localJsonRequest("http://127.0.0.1:3000/api/spck/save-draft", {
                classId: cidP17a,
                studentId: stuP17a,
                sessionNumber: 14,
                localFolderPath: folderP17a,
                thumbnailPath: DEFAULT_SPCK_THUMBNAIL_PATH,
                isConfirmedByTeacher: true,
                projectTitle: "SPCK P17A",
              })
            )
          ).status,
          200
        );

        let dlCallsP17a = 0;
        const p17aRes = await syncClassStudentThumbnailsFromGoogleDrive({
          classId: cidP17a,
          driveFolderUrl: "https://drive.google.com/drive/folders/1ROOT_V3930_P17A_001",
          studentIds: [stuP17a],
          sessionNumber: 14,
          _testDriveProvider: {
            listFolder: async () => {
              // Teacher manually selects a custom thumbnail WHILE Drive is still listing folders!
              assert.equal(
                (
                  await saveDraftPost(
                    localJsonRequest("http://127.0.0.1:3000/api/spck/save-draft", {
                      classId: cidP17a,
                      studentId: stuP17a,
                      sessionNumber: 14,
                      localFolderPath: folderP17a,
                      thumbnailPath: manualThumbP17a,
                      isConfirmedByTeacher: true,
                    })
                  )
                ).status,
                200
              );
              return [{ id: "1PHOTO_P17A_ID_0001", name: "Hoang Sua Luc List.png", isFolder: false }];
            },
            downloadFile: async () => {
              dlCallsP17a++;
              return pngNew;
            },
          },
        });
        assert.equal(p17aRes.failedCount, 1);
        assert.equal(p17aRes.results[0].status, "FAILED");
        assert.equal(dlCallsP17a, 0, "[P1-7 Ca 1] Khi phát hiện drift ngay lúc listFolder thì không được tải/ghi đè!");
        assert.equal(spckUploadRepo.findOne(cidP17a, stuP17a)!.thumbnailPath, manualThumbP17a);
        assert.equal(spckSessionRepo.findOne(cidP17a, stuP17a, 14)!.thumbnailPath, manualThumbP17a);
      }

      // 8d. [P1-7 Ca 2] PENDING_VERIFICATION session MUST remain 100% untouched even with allowDemote + forceOverwrite!
      {
        const cidP17b = "VT-C4K-V3930-P17B";
        const stuP17b = "STU_P17B";
        for (const sn of [12, 13, 14] as const) {
          db8
            .prepare(
              `INSERT OR REPLACE INTO classes_sessions (sessionId, classId, className, sessionNumber, date) VALUES (?, ?, ?, ?, '2026-12-14')`
            )
            .run(`${cidP17b}_S${sn}`, cidP17b, cidP17b, sn);
        }
        studentRepo.upsert({
          classId: cidP17b,
          studentId: stuP17b,
          fullName: "Đặng Chờ Đối Chiếu",
          isActive: 1,
        });
        const rootP17b = resolveDefaultSpckClassFolder(cidP17b, { createIfMissing: true });
        const folderP17b = path.join(rootP17b, "Dang Cho Doi Chieu");
        const ownerDirP17b = path.join(folderP17b, "_spck_owner_uploads");
        fs.mkdirSync(ownerDirP17b, { recursive: true });
        const pendingThumb = path.join(ownerDirP17b, "thumb_gdrive_1PENDING_ORIG_001.png");
        fs.writeFileSync(pendingThumb, pngOld);

        assert.equal(
          (
            await saveDraftPost(
              localJsonRequest("http://127.0.0.1:3000/api/spck/save-draft", {
                classId: cidP17b,
                studentId: stuP17b,
                sessionNumber: 14,
                localFolderPath: folderP17b,
                thumbnailPath: pendingThumb,
                isConfirmedByTeacher: true,
                projectTitle: "SPCK Chờ Đối Chiếu",
                teacherComment: "Nhận xét đã gửi LMS đang chờ đối chiếu.",
              })
            )
          ).status,
          200
        );
        const s14PrePending = spckSessionRepo.findOne(cidP17b, stuP17b, 14)!;
        const pendingHash = computeSpckSessionContentHash(s14PrePending, 14);
        db8
          .prepare(
            `UPDATE spck_session_submissions
             SET draftStatus = 'PENDING_VERIFICATION',
                 approvedContentHash = ?
             WHERE classId = ? AND studentId = ? AND sessionNumber = 14`
          )
          .run(pendingHash, cidP17b, stuP17b);
        const s14BeforeSync = spckSessionRepo.findOne(cidP17b, stuP17b, 14)!;

        const p17bRes = await syncClassStudentThumbnailsFromGoogleDrive({
          classId: cidP17b,
          driveFolderUrl: "https://drive.google.com/drive/folders/1ROOT_V3930_P17B_001",
          studentIds: [stuP17b],
          sessionNumber: 14,
          allowDemoteApprovedSession: true,
          forceOverwriteVerifiedSession: true,
          _testDriveProvider: {
            listFolder: async () => [
              { id: "1PHOTO_P17B_NEW_0002", name: "Dang Cho Doi Chieu.png", isFolder: false },
            ],
            downloadFile: async () => pngNew,
          },
        });
        assert.equal(p17bRes.failedCount, 0);
        const s14AfterSync = spckSessionRepo.findOne(cidP17b, stuP17b, 14)!;
        assert.equal(
          s14AfterSync.draftStatus,
          "PENDING_VERIFICATION",
          "[P1-7 Ca 2] Buổi PENDING_VERIFICATION không được bị hạ trạng thái!"
        );
        assert.equal(
          s14AfterSync.thumbnailPath,
          pendingThumb,
          "[P1-7 Ca 2] thumbnailPath của buổi PENDING_VERIFICATION tuyệt đối không được thay đổi!"
        );
        assert.equal(
          s14AfterSync.draftVersion,
          s14BeforeSync.draftVersion,
          "[P1-7 Ca 2] draftVersion của buổi PENDING_VERIFICATION không được tăng!"
        );
        assert.equal(
          computeSpckSessionContentHash(s14AfterSync, 14),
          pendingHash,
          "[P1-7 Ca 2] Content hash của buổi PENDING_VERIFICATION phải khớp 100%!"
        );
        assert.equal(
          fs.existsSync(pendingThumb),
          true,
          "[P1-7 Ca 2] Tệp ảnh của buổi PENDING_VERIFICATION tuyệt đối không được bị cleanup xóa!"
        );
      }
    }
    console.log("  -> PASS V363-08.");

    // =========================================================================
    // [V363-09] v3.9.31 Audit Guards: F04 (inactive roster), F05 (listInsert &
    //           mid-flight approve), F06 (otherSession & noSession), F07 (list
    //           auto-heal lock on PENDING_VERIFICATION/SAVING/VERIFIED),
    //           F09 (else readError rollback), F10 (forceVerified demotion)
    // =========================================================================
    console.log("9. [V363-09] Verifying v3.9.31 F04, F05, F06, F07, F09, F10 audit guards...");
    {
      const db9 = getDb();
      const pngA = makeSolidPngBuffer(32, 18, 25, 110, 215);
      const pngB = makeSolidPngBuffer(34, 20, 215, 70, 35);
      const pngASha = crypto.createHash("sha256").update(pngA).digest("hex");

      const initClass9 = (cid: string, stuName = "Bùi Anh Kiệt") => {
        for (const sn of [12, 13, 14] as const) {
          db9
            .prepare(
              `INSERT OR REPLACE INTO classes_sessions (sessionId, classId, className, sessionNumber, date) VALUES (?, ?, ?, ?, '2026-12-14')`
            )
            .run(`${cid}_S${sn}`, cid, cid, sn);
        }
        studentRepo.upsert({ classId: cid, studentId: "E", fullName: stuName, isActive: 1 });
        const rootDir = resolveDefaultSpckClassFolder(cid, { createIfMissing: true });
        const stuFolder = path.join(rootDir, "Bui Anh Kiet");
        const ownerDir = path.join(stuFolder, "_spck_owner_uploads");
        fs.mkdirSync(ownerDir, { recursive: true });
        const oldThumb = path.join(ownerDir, "thumb_gdrive_1OLD_V3931_0001.png");
        const manualThumb = path.join(ownerDir, "thumb_manual.png");
        const s12Shot = path.join(stuFolder, "s12.png");
        const s14Shot = path.join(stuFolder, "s14.png");
        for (const p of [oldThumb, manualThumb, s12Shot, s14Shot]) {
          fs.writeFileSync(p, pngA);
        }
        const save9 = async (sn: 12 | 13 | 14, fields: Record<string, unknown>) => {
          const res = await saveDraftPost(
            localJsonRequest("http://127.0.0.1:3000/api/spck/save-draft", {
              classId: cid,
              studentId: "E",
              sessionNumber: sn,
              ...fields,
            })
          );
          assert.equal(res.status, 200, `save9(${cid}, S${sn}) must succeed`);
        };
        return { rootDir, stuFolder, ownerDir, oldThumb, manualThumb, s12Shot, s14Shot, save9 };
      };

      // 9a. [F04] Inactive roster student MUST block photo theft by active classmate!
      {
        const cid = "VT-C4K-V3931-F04";
        const env = initClass9(cid);
        studentRepo.upsert({
          classId: cid,
          studentId: "F",
          fullName: "Nguyễn Trần Gia Kiệt",
          isActive: 0,
        });
        await env.save9(14, {
          localFolderPath: env.stuFolder,
          isConfirmedByTeacher: true,
          thumbnailPath: env.oldThumb,
          projectTitle: "SPCK F04",
          teacherComment: "Nhận xét F04",
        });
        let dl = 0;
        const res = await syncClassStudentThumbnailsFromGoogleDrive({
          classId: cid,
          driveFolderUrl: "https://drive.google.com/drive/folders/1ROOT_V3931_F04_001",
          studentIds: ["E"],
          sessionNumber: 14,
          forceRedownload: true,
          _testDriveProvider: {
            listFolder: async () => [
              { id: "1PHOTO_F04_INACT_01", name: "Gia Kiệt.png", isFolder: false },
            ],
            downloadFile: async () => {
              dl++;
              return pngB;
            },
          },
        });
        assert.equal(dl, 0, "[F04] Ảnh của học viên đã nghỉ KHÔNG được tải cho bạn đang học trùng tên!");
        assert.equal(res.results[0]?.matchedFileName, undefined);
        assert.equal(spckUploadRepo.findOne(cid, "E")!.thumbnailPath, env.manualThumb);
      }

      // 9b. [F05] listInsert + approveDuringList + approveDuringDownload + approveBefore
      {
        // listInsert: row does NOT exist before sync; teacher inserts manual thumbnail during listFolder
        const cidIns = "VT-C4K-V3931-F05-INS";
        const envIns = initClass9(cidIns);
        let dlIns = 0;
        const resIns = await syncClassStudentThumbnailsFromGoogleDrive({
          classId: cidIns,
          driveFolderUrl: "https://drive.google.com/drive/folders/1ROOT_V3931_F05I_01",
          studentIds: ["E"],
          sessionNumber: 14,
          forceRedownload: true,
          _testDriveProvider: {
            listFolder: async () => {
              await envIns.save9(14, {
                localFolderPath: envIns.stuFolder,
                isConfirmedByTeacher: true,
                thumbnailPath: envIns.manualThumb,
                projectTitle: "SPCK F05 Insert",
              });
              return [{ id: "1PHOTO_F05_INS_0001", name: "Bùi Anh Kiệt.png", isFolder: false }];
            },
            downloadFile: async () => {
              dlIns++;
              return pngB;
            },
          },
        });
        assert.equal(dlIns, 0, "[F05-listInsert] Không được tải/ghi đè bản ghi mới tạo lúc listFolder!");
        assert.equal(resIns.results[0]?.status, "FAILED");
        assert.equal(spckUploadRepo.findOne(cidIns, "E")!.thumbnailPath, envIns.manualThumb);
        assert.equal(spckSessionRepo.findOne(cidIns, "E", 14)!.thumbnailPath, envIns.manualThumb);

        // approveDuringList, approveDuringDownload, approveBefore
        for (const mode of ["approveDuringList", "approveDuringDownload", "approveBefore"] as const) {
          const cid = `VT-C4K-V3931-F05-${mode.toUpperCase()}`;
          const env = initClass9(cid);
          await env.save9(14, {
            localFolderPath: env.stuFolder,
            isConfirmedByTeacher: true,
            thumbnailPath: env.oldThumb,
            projectTitle: "SPCK F05 Approve",
            teacherComment: "Nội dung đã duyệt",
          });
          const seqBefore = spckUploadRepo.findOne(cid, "E")!.draftSeq;
          const doApprove = () => {
            const appRes = spckSessionRepo.approveSessionDraft(cid, "E", 14);
            assert.equal(appRes.success, true);
            assert.ok(
              Number(spckUploadRepo.findOne(cid, "E")!.draftSeq ?? 0) > Number(seqBefore ?? 0),
              "[F05] approveSessionDraft phải tăng spck_uploads.draftSeq!"
            );
          };
          if (mode === "approveBefore") doApprove();
          const syncRes = await syncClassStudentThumbnailsFromGoogleDrive({
            classId: cid,
            driveFolderUrl: "https://drive.google.com/drive/folders/1ROOT_V3931_F05A_01",
            studentIds: ["E"],
            sessionNumber: 14,
            forceOverwriteVerifiedSession: true,
            _testDriveProvider: {
              listFolder: async () => {
                if (mode === "approveDuringList") doApprove();
                return [{ id: "1PHOTO_F05_NEW_0002", name: "Bùi Anh Kiệt.png", isFolder: false }];
              },
              downloadFile: async () => {
                if (mode === "approveDuringDownload") doApprove();
                return pngB;
              },
            },
          });
          const s14 = spckSessionRepo.findOne(cid, "E", 14)!;
          const shared = spckUploadRepo.findOne(cid, "E")!;
          if (mode === "approveBefore") {
            assert.equal(syncRes.results[0]?.status, "APPLIED_DRIVE");
            assert.equal(s14.draftStatus, "WAITING_APPROVAL");
            assert.equal(shared.status, "WAITING_APPROVAL");
            assert.equal(shared.approvedSessionNumber, null);
          } else {
            assert.equal(syncRes.results[0]?.status, "FAILED");
            assert.equal(s14.draftStatus, "APPROVED");
            assert.equal(shared.status, "APPROVED");
            assert.equal(verifySpckSessionIntegrity(s14, 14), true);
            assert.equal(verifySpckContentIntegrity(shared), true);
          }
        }
      }

      // 9c. [F06] otherSession (preserve S12 valid thumb & screenshots) + noSession (preserve old bytes)
      {
        const cidOther = "VT-C4K-V3931-F06-OTH";
        const envOther = initClass9(cidOther);
        await envOther.save9(12, {
          localFolderPath: envOther.stuFolder,
          isConfirmedByTeacher: true,
          thumbnailPath: envOther.oldThumb,
          screenshots: [envOther.s12Shot],
          projectTitle: "SPCK B12",
          teacherComment: "Nháp B12",
        });
        await envOther.save9(14, {
          localFolderPath: envOther.stuFolder,
          isConfirmedByTeacher: true,
          thumbnailPath: envOther.oldThumb,
          screenshots: [envOther.s14Shot],
          projectTitle: "SPCK B14",
          teacherComment: "Nháp B14",
        });
        const resOther = await syncClassStudentThumbnailsFromGoogleDrive({
          classId: cidOther,
          driveFolderUrl: "https://drive.google.com/drive/folders/1ROOT_V3931_F06O_01",
          studentIds: ["E"],
          sessionNumber: 14,
          forceRedownload: true,
          _testDriveProvider: {
            listFolder: async () => [
              { id: "1PHOTO_F06_NEW_0002", name: "Bùi Anh Kiệt.png", isFolder: false },
            ],
            downloadFile: async () => pngB,
          },
        });
        assert.equal(resOther.results[0]?.status, "APPLIED_DRIVE");
        const s12After = spckSessionRepo.findOne(cidOther, "E", 12)!;
        assert.equal(s12After.thumbnailPath, envOther.oldThumb, "[F06-otherSession] B12 phải giữ nguyên ảnh bìa hợp lệ!");
        assert.ok(
          (JSON.parse(s12After.screenshotsJson || "[]") as string[]).includes(envOther.s12Shot),
          "[F06-otherSession] B12 phải giữ nguyên screenshotsJson riêng (s12.png)!"
        );
        assert.equal(fs.existsSync(envOther.oldThumb), true);

        const cidNoSess = "VT-C4K-V3931-F06-NOS";
        const envNoSess = initClass9(cidNoSess);
        await envNoSess.save9(14, {
          localFolderPath: envNoSess.stuFolder,
          isConfirmedByTeacher: true,
          thumbnailPath: envNoSess.oldThumb,
          screenshots: [envNoSess.s14Shot],
          projectTitle: "SPCK B14",
        });
        await envNoSess.save9(12, {
          localFolderPath: "",
          isConfirmedByTeacher: false,
          thumbnailPath: envNoSess.oldThumb,
          teacherComment: "B12 giữ ảnh cũ nguyên vẹn",
        });
        const resNoSess = await syncClassStudentThumbnailsFromGoogleDrive({
          classId: cidNoSess,
          driveFolderUrl: "https://drive.google.com/drive/folders/1ROOT_V3931_F06N_01",
          studentIds: ["E"],
          sessionNumber: undefined,
          forceRedownload: true,
          _testDriveProvider: {
            listFolder: async () => [
              { id: "1OLD_V3931_0001", name: "Bùi Anh Kiệt.png", isFolder: false },
            ],
            downloadFile: async () => pngB,
          },
        });
        assert.equal(resNoSess.results[0]?.status, "APPLIED_DRIVE");
        assert.equal(
          crypto.createHash("sha256").update(fs.readFileSync(envNoSess.oldThumb)).digest("hex"),
          pngASha,
          "[F06-noSession] Đồng bộ không chỉ định sessionNumber KHÔNG ĐƯỢC ghi đè tại chỗ ảnh B12 đang tham chiếu!"
        );
        // [A08] Unscoped sync writes versioned file into spck_uploads while preserving existing S14 & S12 valid thumbnails!
        assert.notEqual(
          spckUploadRepo.findOne(cidNoSess, "E")!.thumbnailPath,
          envNoSess.oldThumb
        );
        assert.equal(
          spckSessionRepo.findOne(cidNoSess, "E", 14)!.thumbnailPath,
          envNoSess.oldThumb
        );
      }

      // 9d. [F07] POST /api/spck/sync-drive-thumbnails MUST NEVER auto-heal PENDING_VERIFICATION/VERIFIED/SAVING!
      {
        const origFetch9 = globalThis.fetch;
        try {
          globalThis.fetch = (async (input: RequestInfo | URL) => {
            const u = String(input);
            if (u.includes("embeddedfolderview")) {
              return new Response(
                '<div class="flip-entries"><div class="flip-entry" id="entry-1PHOTO_F07_0001"><div class="flip-entry-title"><a href="https://drive.google.com/file/d/1PHOTO_F07_0001/view">Bùi Anh Kiệt.png</a></div></div></div>',
                { status: 200, headers: { "content-type": "text/html" } }
              );
            }
            if (u.includes("1PHOTO_F07_0001")) {
              return new Response(new Uint8Array(pngB), {
                status: 200,
                headers: { "content-type": "image/png" },
              });
            }
            throw new Error("Offline only");
          }) as typeof fetch;

          for (const mode of ["pendingPresent", "pendingMissing", "verifiedMissing", "savingMissing"] as const) {
            const cid = `VT-C4K-V3931-F07-${mode.toUpperCase()}`;
            const env = initClass9(cid);
            const appShot = path.join(env.stuFolder, "_spck_app_shots", "app_01_main_f07.png");
            fs.mkdirSync(path.dirname(appShot), { recursive: true });
            fs.writeFileSync(appShot, pngA);
            await env.save9(14, {
              localFolderPath: env.stuFolder,
              isConfirmedByTeacher: true,
              thumbnailPath: appShot,
              projectTitle: "SPCK F07",
              teacherComment: "Đã nộp",
            });
            assert.equal(spckSessionRepo.approveSessionDraft(cid, "E", 14).success, true);
            const approvedHash = spckSessionRepo.findOne(cid, "E", 14)!.approvedContentHash;
            if (mode === "verifiedMissing") {
              assert.ok(spckUploadRepo.markVerified(cid, "E", approvedHash, 14, "offline-W1").changes);
            } else if (mode === "savingMissing") {
              db9
                .prepare(
                  `UPDATE spck_session_submissions SET draftStatus = 'SAVING' WHERE classId = ? AND studentId = 'E' AND sessionNumber = 14`
                )
                .run(cid);
            } else {
              assert.ok(
                spckUploadRepo.markPendingVerification(
                  cid,
                  "E",
                  approvedHash,
                  14,
                  "offline-W1",
                  "Offline pending"
                ).changes
              );
            }
            const before = spckSessionRepo.findOne(cid, "E", 14)!;
            if (mode !== "pendingPresent") fs.unlinkSync(appShot);

            const routeRes = await syncDriveThumbsPost(
              localJsonRequest("http://127.0.0.1:3000/api/spck/sync-drive-thumbnails", {
                classId: cid,
                sessionNumber: 14,
                studentIds: ["E"],
                syncActiveSession: true,
                driveFolderUrl: "https://drive.google.com/drive/folders/1ROOT_V3931_F07_001",
              })
            );
            assert.equal(routeRes.status, 200);
            const payload = (await routeRes.json()) as {
              records: Array<{ thumbnailPath: string }>;
            };
            if (mode !== "pendingPresent") fs.writeFileSync(appShot, pngA);
            const after = spckSessionRepo.findOne(cid, "E", 14)!;
            assert.equal(after.thumbnailPath, appShot, `[F07-${mode}] Không được tự sửa thumbnailPath trong SQLite!`);
            assert.equal(payload.records[0]?.thumbnailPath, appShot);
            assert.equal(after.draftVersion, before.draftVersion);
            assert.equal(verifySpckSessionIntegrity(after, 14), true);
          }
        } finally {
          globalThis.fetch = origFetch9;
        }
      }

      // 9e. [F09] Simulated EIO during `else` (no-Drive-match) cleanup MUST roll back DB completely!
      {
        const cid = "VT-C4K-V3931-F09";
        const env = initClass9(cid);
        await env.save9(14, {
          localFolderPath: env.stuFolder,
          isConfirmedByTeacher: true,
          thumbnailPath: env.oldThumb,
          projectTitle: "SPCK F09",
        });
        const vBefore = spckSessionRepo.findOne(cid, "E", 14)!.draftVersion;
        const origReaddir = fs.readdirSync;
        try {
          (fs as unknown as { readdirSync: typeof fs.readdirSync }).readdirSync = function (
            this: unknown,
            dir: fs.PathLike,
            ...args: unknown[]
          ) {
            if (
              path.resolve(String(dir)).toLowerCase() === path.resolve(env.ownerDir).toLowerCase() &&
              spckUploadRepo.findOne(cid, "E")?.thumbnailPath !== env.oldThumb
            ) {
              throw Object.assign(new Error("Simulated EIO in else cleanup"), { code: "EIO" });
            }
            return (origReaddir as (...a: unknown[]) => unknown).call(this, dir, ...args);
          } as typeof fs.readdirSync;

          const resF09 = await syncClassStudentThumbnailsFromGoogleDrive({
            classId: cid,
            driveFolderUrl: "https://drive.google.com/drive/folders/1ROOT_V3931_F09_001",
            studentIds: ["E"],
            sessionNumber: 14,
            _testDriveProvider: {
              listFolder: async () => [],
              downloadFile: async () => pngB,
            },
          });
          assert.equal(resF09.results[0]?.status, "FAILED");
          assert.equal(spckUploadRepo.findOne(cid, "E")!.thumbnailPath, env.oldThumb);
          assert.equal(spckSessionRepo.findOne(cid, "E", 14)!.thumbnailPath, env.oldThumb);
          assert.equal(spckSessionRepo.findOne(cid, "E", 14)!.draftVersion, vBefore);
        } finally {
          (fs as unknown as { readdirSync: typeof fs.readdirSync }).readdirSync = origReaddir;
        }
      }

      // 9f. [F10] forceOverwriteVerifiedSession on VERIFIED session MUST demote status & keep old snapshot file!
      {
        const cid = "VT-C4K-V3931-F10";
        const env = initClass9(cid);
        await env.save9(14, {
          localFolderPath: env.stuFolder,
          isConfirmedByTeacher: true,
          thumbnailPath: env.oldThumb,
          projectTitle: "SPCK F10",
          teacherComment: "Đã nộp Verified",
        });
        assert.equal(spckSessionRepo.approveSessionDraft(cid, "E", 14).success, true);
        spckSessionRepo.markSessionVerifiedFromUpload(
          cid,
          "E",
          14,
          spckUploadRepo.findOne(cid, "E")!,
          "2026-12-14 12:00:00",
          "offline-f10-work"
        );
        assert.equal(verifySpckSessionIntegrity(spckSessionRepo.findOne(cid, "E", 14)!, 14), true);

        const resF10 = await syncClassStudentThumbnailsFromGoogleDrive({
          classId: cid,
          driveFolderUrl: "https://drive.google.com/drive/folders/1ROOT_V3931_F10_001",
          studentIds: ["E"],
          sessionNumber: 14,
          forceOverwriteVerifiedSession: true,
          _testDriveProvider: {
            listFolder: async () => [
              { id: "1PHOTO_F10_NEW_0002", name: "Bùi Anh Kiệt.png", isFolder: false },
            ],
            downloadFile: async () => pngB,
          },
        });
        assert.equal(resF10.results[0]?.status, "APPLIED_DRIVE");
        const s14After = spckSessionRepo.findOne(cid, "E", 14)!;
        const sharedAfter = spckUploadRepo.findOne(cid, "E")!;
        assert.equal(s14After.draftStatus, "WAITING_APPROVAL", "[F10] forceOverwriteVerifiedSession phải hạ trạng thái VERIFIED về WAITING_APPROVAL!");
        assert.equal(sharedAfter.status, "WAITING_APPROVAL");
        assert.equal(fs.existsSync(env.oldThumb), true, "[F10] Tệp ảnh của snapshot VERIFIED cũ vẫn phải còn trên đĩa!");
        assert.ok(s14After.lastVerifiedAt, "[F10] Lịch sử lastVerifiedAt cũ vẫn phải được giữ nguyên!");
      }
    }
    console.log("  -> PASS V363-09.");

    // =========================================================================
    // [V363-10] v3.9.32 Audit Guards: A07 (gallery isolation + REVERSAL),
    //           A08 (unscoped & unscoped-manual), A09 (inactive isolation),
    //           A10 (cleanupMatch warn-only + CLEANDUAL atomic rollback),
    //           A11 (diffFolder/diffFolderVerified/newFilePending skip),
    //           A12 (pure read-only buildEnrichedClassSpckRecords + LISTDURING)
    // =========================================================================
    console.log("10. [V363-10] Verifying v3.9.32 A07, A08, A09, A10, A11, A12 audit guards...");
    {
      const db10 = getDb();
      const { buildEnrichedClassSpckRecords } = await import("../src/lib/spck/spck-list-helpers");
      const pngA10 = makeSolidPngBuffer(32, 18, 25, 110, 215);
      const pngB10 = makeSolidPngBuffer(34, 20, 215, 70, 35);
      const pngA10Sha = crypto.createHash("sha256").update(pngA10).digest("hex");

      const initClass10 = (cid: string) => {
        for (const sn of [12, 13, 14] as const) {
          db10
            .prepare(
              `INSERT OR REPLACE INTO classes_sessions (sessionId, classId, className, sessionNumber, date) VALUES (?, ?, ?, ?, '2026-12-14')`
            )
            .run(`${cid}_S${sn}`, cid, cid, sn);
        }
        studentRepo.upsert({ classId: cid, studentId: "E", fullName: "Bùi Anh Kiệt", isActive: 1 });
        const rootDir = resolveDefaultSpckClassFolder(cid, { createIfMissing: true });
        const stuFolder = path.join(rootDir, "Bui Anh Kiet");
        const ownerDir = path.join(stuFolder, "_spck_owner_uploads");
        fs.mkdirSync(ownerDir, { recursive: true });
        const oldThumb = path.join(ownerDir, "thumb_gdrive_1OLD_V3932_0001.png");
        const manualThumb = path.join(ownerDir, "thumb_manual.png");
        const s12Shot = path.join(stuFolder, "s12.png");
        const s14Shot = path.join(stuFolder, "s14.png");
        for (const p of [oldThumb, manualThumb, s12Shot, s14Shot]) {
          fs.writeFileSync(p, pngA10);
        }
        const save10 = async (sn: 12 | 13 | 14, fields: Record<string, unknown>) => {
          const res = await saveDraftPost(
            localJsonRequest("http://127.0.0.1:3000/api/spck/save-draft", {
              classId: cid,
              studentId: "E",
              sessionNumber: sn,
              ...fields,
            })
          );
          assert.equal(res.status, 200, `save10(${cid}, S${sn}) must succeed`);
        };
        return { rootDir, stuFolder, ownerDir, oldThumb, manualThumb, s12Shot, s14Shot, save10 };
      };

      // 10a. [A07] target12 & target14 preserve per-session screenshotsJson + REVERSAL demotes stale APPROVED spck_uploads!
      for (const dirMode of ["target12", "target14"] as const) {
        const cid = `VT-C4K-V3932-A07-${dirMode.toUpperCase()}`;
        const env = initClass10(cid);
        if (dirMode === "target14") {
          await env.save10(14, {
            localFolderPath: env.stuFolder,
            thumbnailPath: env.oldThumb,
            screenshots: [env.s14Shot],
            isConfirmedByTeacher: true,
            projectTitle: "Test14",
            teacherComment: "V3932 14",
          });
        }
        await env.save10(12, {
          localFolderPath: env.stuFolder,
          thumbnailPath: env.oldThumb,
          screenshots: [env.s12Shot],
          isConfirmedByTeacher: true,
          projectTitle: "Test12",
          teacherComment: "V3932 12",
        });
        if (dirMode === "target12") {
          await env.save10(14, {
            localFolderPath: env.stuFolder,
            thumbnailPath: env.oldThumb,
            screenshots: [env.s14Shot],
            isConfirmedByTeacher: true,
            projectTitle: "Test14",
            teacherComment: "V3932 14",
          });
        }
        const targetSn = dirMode === "target12" ? 12 : 14;
        const r = await syncClassStudentThumbnailsFromGoogleDrive({
          classId: cid,
          driveFolderUrl: "https://drive.google.com/drive/folders/1ROOT_V3932_A07_01",
          sessionNumber: targetSn,
          forceRedownload: true,
          _testDriveProvider: {
            listFolder: async () => [{ id: "1NEW_V3932_0002", name: "Bùi Anh Kiệt.png", isFolder: false }],
            downloadFile: async () => pngB10,
          },
        });
        assert.equal(r.results[0]?.status, "APPLIED_DRIVE");
        const s12After = spckSessionRepo.findOne(cid, "E", 12)!;
        const s14After = spckSessionRepo.findOne(cid, "E", 14)!;
        assert.deepEqual(
          (JSON.parse(s12After.screenshotsJson || "[]") as string[]).map((p) => path.basename(p)),
          ["s12.png"],
          `[A07-${dirMode}] Buổi 12 phải giữ nguyên [s12.png]!`
        );
        assert.deepEqual(
          (JSON.parse(s14After.screenshotsJson || "[]") as string[]).map((p) => path.basename(p)),
          ["s14.png"],
          `[A07-${dirMode}] Buổi 14 phải giữ nguyên [s14.png]!`
        );
      }
      {
        const cidRev = "VT-C4K-V3932-A07-REV";
        const envRev = initClass10(cidRev);
        await envRev.save10(12, {
          localFolderPath: envRev.stuFolder,
          thumbnailPath: envRev.oldThumb,
          screenshots: [envRev.s12Shot],
          isConfirmedByTeacher: true,
          projectTitle: "Test12",
          teacherComment: "V3932 12",
        });
        assert.equal(spckSessionRepo.approveSessionDraft(cidRev, "E", 12).success, true);
        await envRev.save10(14, {
          localFolderPath: envRev.stuFolder,
          thumbnailPath: envRev.oldThumb,
          screenshots: [envRev.s14Shot],
          isConfirmedByTeacher: true,
          projectTitle: "Test14",
          teacherComment: "V3932 14",
        });
        assert.equal(spckSessionRepo.approveSessionDraft(cidRev, "E", 14).success, true);
        assert.ok(
          spckUploadRepo.markVerified(
            cidRev,
            "E",
            spckSessionRepo.findOne(cidRev, "E", 14)!.approvedContentHash,
            14,
            "ID14"
          ).changes
        );
        // Re-approve S12 so spck_uploads mirrors S12's APPROVED (approvedSessionNumber = 12)
        assert.equal(spckSessionRepo.approveSessionDraft(cidRev, "E", 12).success, true);
        assert.equal(spckUploadRepo.findOne(cidRev, "E")!.approvedSessionNumber, 12);

        const revRes = await syncClassStudentThumbnailsFromGoogleDrive({
          classId: cidRev,
          driveFolderUrl: "https://drive.google.com/drive/folders/1ROOT_V3932_REV_01",
          sessionNumber: 14,
          forceOverwriteVerifiedSession: true,
          forceRedownload: true,
          _testDriveProvider: {
            listFolder: async () => [{ id: "1REV_V3932_0003", name: "Bùi Anh Kiệt.png", isFolder: false }],
            downloadFile: async () => pngB10,
          },
        });
        assert.equal(revRes.results[0]?.status, "APPLIED_DRIVE");
        const s12Rev = spckSessionRepo.findOne(cidRev, "E", 12)!;
        const s14Rev = spckSessionRepo.findOne(cidRev, "E", 14)!;
        const sharedRev = spckUploadRepo.findOne(cidRev, "E")!;
        assert.equal(s12Rev.draftStatus, "APPROVED");
        assert.equal(verifySpckSessionIntegrity(s12Rev, 12), true);
        assert.deepEqual(
          (JSON.parse(s14Rev.screenshotsJson || "[]") as string[]).map((p) => path.basename(p)),
          ["s14.png"]
        );
        assert.equal(s14Rev.draftStatus, "WAITING_APPROVAL");
        assert.equal(
          sharedRev.status,
          "WAITING_APPROVAL",
          "[A07-REVERSAL] spck_uploads KHÔNG ĐƯỢC giữ nguyên status=APPROVED khi thumbnailPath đã đổi!"
        );
        assert.equal(sharedRev.approvedSessionNumber, null);
        assert.equal(sharedRev.contentHash, "");
      }

      // 10b. [A08] Unscoped sync (`sessionNumber: undefined`) preserves valid non-default session thumbs & old file!
      for (const uMode of ["unscoped", "unscoped-manual"] as const) {
        const cid = `VT-C4K-V3932-A08-${uMode.toUpperCase()}`;
        const env = initClass10(cid);
        const s12ThumbBefore = uMode === "unscoped-manual" ? env.manualThumb : env.oldThumb;
        await env.save10(12, {
          localFolderPath: env.stuFolder,
          thumbnailPath: s12ThumbBefore,
          screenshots: [env.s12Shot],
          isConfirmedByTeacher: true,
          projectTitle: "Test12",
          teacherComment: "V3932 12",
        });
        await env.save10(14, {
          localFolderPath: env.stuFolder,
          thumbnailPath: env.oldThumb,
          screenshots: [env.s14Shot],
          isConfirmedByTeacher: true,
          projectTitle: "Test14",
          teacherComment: "V3932 14",
        });
        const v12Before = spckSessionRepo.findOne(cid, "E", 12)!.draftVersion;
        const v14Before = spckSessionRepo.findOne(cid, "E", 14)!.draftVersion;
        const fid = uMode === "unscoped" ? "1OLD_V3932_0001" : "1NEW_V3932_0002";
        const uRes = await syncClassStudentThumbnailsFromGoogleDrive({
          classId: cid,
          driveFolderUrl: "https://drive.google.com/drive/folders/1ROOT_V3932_A08_01",
          sessionNumber: undefined,
          forceRedownload: true,
          forceOverwriteVerifiedSession: true,
          _testDriveProvider: {
            listFolder: async () => [{ id: fid, name: "Bùi Anh Kiệt.png", isFolder: false }],
            downloadFile: async () => pngB10,
          },
        });
        assert.equal(uRes.results[0]?.status, "APPLIED_DRIVE");
        assert.equal(spckSessionRepo.findOne(cid, "E", 12)!.thumbnailPath, s12ThumbBefore);
        assert.equal(spckSessionRepo.findOne(cid, "E", 12)!.draftVersion, v12Before);
        assert.equal(spckSessionRepo.findOne(cid, "E", 14)!.thumbnailPath, env.oldThumb);
        assert.equal(spckSessionRepo.findOne(cid, "E", 14)!.draftVersion, v14Before);
        assert.equal(fs.existsSync(env.oldThumb), true, `[A08-${uMode}] Ảnh cũ còn được buổi tham chiếu KHÔNG ĐƯỢC bị xóa!`);
        assert.equal(
          crypto.createHash("sha256").update(fs.readFileSync(env.oldThumb)).digest("hex"),
          pngA10Sha
        );
        assert.notEqual(spckUploadRepo.findOne(cid, "E")!.thumbnailPath, env.oldThumb);
      }

      // 10c. [A09] Inactive student records (WAITING_APPROVAL / APPROVED / VERIFIED) stay 100% untouched + block classmate theft!
      for (const iMode of ["inactive", "inactiveApproved", "inactiveVerified"] as const) {
        const cid = `VT-C4K-V3932-A09-${iMode.toUpperCase()}`;
        const env = initClass10(cid);
        await env.save10(14, {
          localFolderPath: env.stuFolder,
          thumbnailPath: env.oldThumb,
          screenshots: [env.s14Shot],
          isConfirmedByTeacher: true,
          projectTitle: "Test14",
          teacherComment: "V3932 14",
        });
        if (iMode !== "inactive") {
          assert.equal(spckSessionRepo.approveSessionDraft(cid, "E", 14).success, true);
        }
        if (iMode === "inactiveVerified") {
          assert.ok(
            spckUploadRepo.markVerified(
              cid,
              "E",
              spckSessionRepo.findOne(cid, "E", 14)!.approvedContentHash,
              14,
              "ID14"
            ).changes
          );
        }
        studentRepo.upsert({ classId: cid, studentId: "E", fullName: "Bùi Anh Kiệt", isActive: 0 });
        studentRepo.upsert({ classId: cid, studentId: "F", fullName: "Trần Quốc Kiệt", isActive: 1 });
        fs.unlinkSync(env.manualThumb);
        const s14Before = spckSessionRepo.findOne(cid, "E", 14)!;
        const sharedBefore = spckUploadRepo.findOne(cid, "E")!;
        let dlCalls = 0;
        const iRes = await syncClassStudentThumbnailsFromGoogleDrive({
          classId: cid,
          driveFolderUrl: "https://drive.google.com/drive/folders/1ROOT_V3932_A09_01",
          sessionNumber: 14,
          forceOverwriteVerifiedSession: true,
          _testDriveProvider: {
            listFolder: async () => [{ id: "1NEW_V3932_0002", name: "Bùi Anh Kiệt.png", isFolder: false }],
            downloadFile: async () => {
              dlCalls++;
              return pngB10;
            },
          },
        });
        assert.equal(dlCalls, 0);
        assert.equal(iRes.results.length, 0);
        const s14After = spckSessionRepo.findOne(cid, "E", 14)!;
        const sharedAfter = spckUploadRepo.findOne(cid, "E")!;
        assert.equal(s14After.thumbnailPath, s14Before.thumbnailPath);
        assert.equal(s14After.draftStatus, s14Before.draftStatus);
        assert.equal(s14After.draftVersion, s14Before.draftVersion);
        assert.equal(sharedAfter.thumbnailPath, sharedBefore.thumbnailPath);
        assert.equal(sharedAfter.status, sharedBefore.status);
        assert.equal(fs.existsSync(env.oldThumb), true);
      }

      // 10d. [A10] cleanupMatch reports APPLIED_DRIVE + warning (never false FAILED) & CLEANDUAL never deletes oldThumb before rollback!
      {
        const cidCm = "VT-C4K-V3932-A10-MATCH";
        const envCm = initClass10(cidCm);
        await envCm.save10(14, {
          localFolderPath: envCm.stuFolder,
          thumbnailPath: envCm.oldThumb,
          screenshots: [envCm.s14Shot],
          isConfirmedByTeacher: true,
          projectTitle: "Test14",
        });
        const origReaddir10 = fs.readdirSync;
        try {
          (fs as unknown as { readdirSync: typeof fs.readdirSync }).readdirSync = function (
            this: unknown,
            p: fs.PathLike,
            ...args: unknown[]
          ) {
            if (
              path.resolve(String(p)).toLowerCase() === path.resolve(envCm.ownerDir).toLowerCase() &&
              spckUploadRepo.findOne(cidCm, "E")?.thumbnailPath !== envCm.oldThumb
            ) {
              throw Object.assign(new Error("EIO readdir post-commit test"), { code: "EIO" });
            }
            return (origReaddir10 as (...a: unknown[]) => unknown).call(this, p, ...args);
          } as typeof fs.readdirSync;

          const cmRes = await syncClassStudentThumbnailsFromGoogleDrive({
            classId: cidCm,
            driveFolderUrl: "https://drive.google.com/drive/folders/1ROOT_V3932_A10M_01",
            sessionNumber: 14,
            forceRedownload: true,
            _testDriveProvider: {
              listFolder: async () => [{ id: "1NEW_V3932_0002", name: "Bùi Anh Kiệt.png", isFolder: false }],
              downloadFile: async () => pngB10,
            },
          });
          assert.equal(cmRes.failedCount, 0);
          assert.equal(cmRes.results[0]?.status, "APPLIED_DRIVE");
          assert.match(path.basename(cmRes.results[0]?.thumbnailPath || ""), /^thumb_gdrive_1NEW_V3932_0002\.png$/);
          assert.ok(cmRes.warnings.some((w) => w.includes("EIO readdir post-commit test")));
          assert.equal(readActiveGdriveThumbManifest(envCm.ownerDir)?.status, "ACTIVE");
        } finally {
          (fs as unknown as { readdirSync: typeof fs.readdirSync }).readdirSync = origReaddir10;
        }

        for (const dualMode of ["CLEANDUAL", "CLEANDUALCONTROL"] as const) {
          const cidDual = `VT-C4K-V3932-A10-${dualMode}`;
          const envDual = initClass10(cidDual);
          await envDual.save10(14, {
            localFolderPath: envDual.stuFolder,
            thumbnailPath: envDual.oldThumb,
            screenshots: [envDual.s14Shot],
            isConfirmedByTeacher: true,
            projectTitle: "Test14",
          });
          const lockedFile = path.join(envDual.ownerDir, "thumb_gdrive_ZZZ_LOCKED.png");
          fs.writeFileSync(lockedFile, pngA10);
          const origUnlink10 = fs.unlinkSync;
          const origRename10 = fs.renameSync;
          try {
            (fs as unknown as { unlinkSync: typeof fs.unlinkSync }).unlinkSync = function (
              p: fs.PathLike
            ) {
              if (path.resolve(String(p)).toLowerCase() === path.resolve(lockedFile).toLowerCase()) {
                throw Object.assign(new Error("busy"), { code: "EBUSY" });
              }
              return origUnlink10(p);
            };
            (fs as unknown as { renameSync: typeof fs.renameSync }).renameSync = function (
              src: fs.PathLike,
              dst: fs.PathLike
            ) {
              if (dualMode === "CLEANDUAL" && String(dst).endsWith(ACTIVE_GDRIVE_THUMB_MANIFEST)) {
                throw Object.assign(new Error("eio"), { code: "EIO" });
              }
              return origRename10(src, dst);
            };
            const dualRes = await syncClassStudentThumbnailsFromGoogleDrive({
              classId: cidDual,
              driveFolderUrl: "https://drive.google.com/drive/folders/1ROOT_V3932_A10D_01",
              sessionNumber: 14,
              _testDriveProvider: {
                listFolder: async () => [],
                downloadFile: async () => pngB10,
              },
            });
            if (dualMode === "CLEANDUAL") {
              assert.equal(dualRes.results[0]?.status, "FAILED");
              assert.equal(fs.existsSync(envDual.oldThumb), true, "[A10-CLEANDUAL] Tệp ảnh cũ KHÔNG ĐƯỢC bị xóa trước khi manifest ghi xong!");
              assert.equal(spckUploadRepo.findOne(cidDual, "E")!.thumbnailPath, envDual.oldThumb);
              assert.equal(spckSessionRepo.findOne(cidDual, "E", 14)!.thumbnailPath, envDual.oldThumb);
            } else {
              assert.equal(dualRes.results[0]?.status, "KEPT_MANUAL_OWNER");
              assert.equal(spckUploadRepo.findOne(cidDual, "E")!.thumbnailPath, envDual.manualThumb);
              assert.equal(readActiveGdriveThumbManifest(envDual.ownerDir)?.status, "NONE");
              assert.equal(isOwnerUploadImageActive(lockedFile), false);
            }
          } finally {
            (fs as unknown as { unlinkSync: typeof fs.unlinkSync }).unlinkSync = origUnlink10;
            (fs as unknown as { renameSync: typeof fs.renameSync }).renameSync = origRename10;
          }
        }
      }

      // 10e. [A11] diffFolder, diffFolderVerified & newFilePending MUST skip BEFORE touching disk or spck_uploads!
      for (const a11Mode of ["diffFolder", "diffFolderVerified", "newFilePending"] as const) {
        const cid = `VT-C4K-V3932-A11-${a11Mode.toUpperCase()}`;
        const env = initClass10(cid);
        let privThumb = env.oldThumb;
        if (a11Mode.startsWith("diffFolder")) {
          const b12Dir = path.join(env.rootDir, "B12");
          fs.mkdirSync(b12Dir, { recursive: true });
          privThumb = path.join(b12Dir, "private.png");
          const privShot = path.join(b12Dir, "s12.png");
          fs.writeFileSync(privThumb, pngA10);
          fs.writeFileSync(privShot, pngA10);
          await env.save10(12, {
            localFolderPath: b12Dir,
            thumbnailPath: privThumb,
            screenshots: [privShot],
            isConfirmedByTeacher: true,
            projectTitle: "Test12",
            teacherComment: "V3932 12",
          });
          if (a11Mode === "diffFolderVerified") {
            assert.equal(spckSessionRepo.approveSessionDraft(cid, "E", 12).success, true);
            assert.ok(
              spckUploadRepo.markVerified(
                cid,
                "E",
                spckSessionRepo.findOne(cid, "E", 12)!.approvedContentHash,
                12,
                "ID12"
              ).changes
            );
          }
        }
        await env.save10(14, {
          localFolderPath: env.stuFolder,
          thumbnailPath: env.oldThumb,
          screenshots: [env.s14Shot],
          isConfirmedByTeacher: true,
          projectTitle: "Test14",
          teacherComment: "V3932 14",
        });
        if (a11Mode === "newFilePending") {
          assert.equal(spckSessionRepo.approveSessionDraft(cid, "E", 14).success, true);
          assert.ok(
            spckUploadRepo.markPendingVerification(
              cid,
              "E",
              spckSessionRepo.findOne(cid, "E", 14)!.approvedContentHash,
              14,
              "ID14",
              "Pending"
            ).changes
          );
        }
        const sharedBefore = spckUploadRepo.findOne(cid, "E")!;
        const s12Before = spckSessionRepo.findOne(cid, "E", 12);
        const s14Before = spckSessionRepo.findOne(cid, "E", 14)!;
        let dlCount = 0;
        const a11Res = await syncClassStudentThumbnailsFromGoogleDrive({
          classId: cid,
          driveFolderUrl: "https://drive.google.com/drive/folders/1ROOT_V3932_A11_01",
          sessionNumber: a11Mode.startsWith("diffFolder") ? 12 : 14,
          forceRedownload: true,
          forceOverwriteVerifiedSession: true,
          _testDriveProvider: {
            listFolder: async () => [{ id: "1NEW_V3932_0002", name: "Bùi Anh Kiệt.png", isFolder: false }],
            downloadFile: async () => {
              dlCount++;
              return pngB10;
            },
          },
        });
        assert.equal(dlCount, 0, `[A11-${a11Mode}] Không được tải tệp khi buổi đích xung đột/khóa!`);
        assert.equal(a11Res.results[0]?.status, "SKIPPED");
        assert.ok(a11Res.results[0]?.errorMessage);
        assert.equal(spckUploadRepo.findOne(cid, "E")!.thumbnailPath, sharedBefore.thumbnailPath);
        assert.equal(spckUploadRepo.findOne(cid, "E")!.draftSeq, sharedBefore.draftSeq);
        assert.equal(spckSessionRepo.findOne(cid, "E", 14)!.thumbnailPath, s14Before.thumbnailPath);
        if (s12Before) {
          const s12After = spckSessionRepo.findOne(cid, "E", 12)!;
          assert.equal(s12After.thumbnailPath, privThumb);
          assert.equal(s12After.draftStatus, s12Before.draftStatus);
          assert.equal(s12After.draftVersion, s12Before.draftVersion);
        }
      }

      // 10f. [A12] buildEnrichedClassSpckRecords is 100% read-only display fallback (LIST, LIST13, LISTDURING)!
      {
        const cidList = "VT-C4K-V3932-A12-LIST";
        const envList = initClass10(cidList);
        const appShot12 = path.join(envList.stuFolder, "_spck_app_shots", "app_01_demo_a12.png");
        fs.mkdirSync(path.dirname(appShot12), { recursive: true });
        fs.writeFileSync(appShot12, pngA10);
        await envList.save10(12, {
          localFolderPath: envList.stuFolder,
          thumbnailPath: appShot12,
          screenshots: [envList.s12Shot],
          isConfirmedByTeacher: true,
          projectTitle: "Test12",
        });
        await envList.save10(14, {
          localFolderPath: envList.stuFolder,
          thumbnailPath: envList.oldThumb,
          screenshots: [envList.s14Shot],
          isConfirmedByTeacher: true,
          projectTitle: "Test14",
        });
        fs.unlinkSync(appShot12);

        const s12Pre = spckSessionRepo.findOne(cidList, "E", 12)!;
        const sharedPre = spckUploadRepo.findOne(cidList, "E")!;
        const rec12 = buildEnrichedClassSpckRecords(cidList, 12)[0];
        assert.equal(path.basename(rec12.thumbnailPath || ""), "default-spck-thumbnail.png");
        assert.equal(rec12.draftVersion, s12Pre.draftVersion);
        // SQLite rows MUST remain 100% untouched!
        assert.equal(spckUploadRepo.findOne(cidList, "E")!.thumbnailPath, sharedPre.thumbnailPath);
        assert.equal(spckUploadRepo.findOne(cidList, "E")!.screenshotsJson, sharedPre.screenshotsJson);
        assert.equal(spckSessionRepo.findOne(cidList, "E", 12)!.thumbnailPath, appShot12);

        // LISTDURING: calling buildEnrichedClassSpckRecords(cid, 12) during S14 download MUST NOT fail S14 sync!
        const listDuringRes = await syncClassStudentThumbnailsFromGoogleDrive({
          classId: cidList,
          driveFolderUrl: "https://drive.google.com/drive/folders/1ROOT_V3932_A12_01",
          sessionNumber: 14,
          forceRedownload: true,
          _testDriveProvider: {
            listFolder: async () => [{ id: "1A12_V3932_0004", name: "Bùi Anh Kiệt.png", isFolder: false }],
            downloadFile: async () => {
              buildEnrichedClassSpckRecords(cidList, 12);
              return pngB10;
            },
          },
        });
        assert.equal(
          listDuringRes.results[0]?.status,
          "APPLIED_DRIVE",
          "[A12-LISTDURING] Mở danh sách B12 lúc đang tải ảnh B14 KHÔNG ĐƯỢC làm hỏng đồng bộ B14!"
        );
      }
    }
    console.log("  -> PASS V363-10.");
    console.log("\n=== TẤT CẢ KIỂM THỬ v3.6.3 (V363-01 -> V363-10) ĐỀU PASS 100% ===");
  } finally {
    try {
      closeDb();
    } catch {}
    try {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    } catch {}
  }
}

runTests().catch((err) => {
  console.error("❌ FAIL test-drive-thumbnails-v363:", err);
  process.exit(1);
});
