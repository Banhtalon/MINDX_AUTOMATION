/**
 * MINDX AUTOMATION BOT - REGRESSION SUITE:
 * 1. Oversized `.yyz`/`.zip` Auto-Trimmer (> 20 MB, including multi-frame PNG bloat & GameMaker `layers/`)
 *    + LMS API upload-time auto-rescue + HTTP 413 strict non-Playwright-fallback guard.
 * 2. Model C SPCK Title (`<Tên sản phẩm> - <Họ Tên>`, NO `— Buổi 12/13 (GĐ1)` suffix),
 *    junk filename filter (all 7 real GI34 cases), AI title upgrade, and legacy DB hash compatibility.
 *
 * 100% isolated inside `os.tmpdir()` — never mutates real `data/` or student folders!
 */

import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import AdmZip from "adm-zip";

async function run() {
  console.log("=== SPCK OVERSIZED .YYZ TRIMMER & MODEL C TITLE REGRESSION SUITE ===");

  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-spck-trim-title-"));
  const tempDb = path.join(tempRoot, "test.db");

  const prevDbPath = process.env.MINDX_DB_PATH;
  const prevAllowed = process.env.ALLOWED_LOCAL_DIRS;
  const prevApiWrite = process.env.MINDX_LMS_API_WRITE;

  process.env.MINDX_DB_PATH = tempDb;
  process.env.ALLOWED_LOCAL_DIRS = tempRoot;
  process.env.MINDX_LMS_API_WRITE = "true";

  const {
    closeDb,
    computeSpckSessionContentHash,
    formatSpckSessionTitle,
    getDb,
    getSpckStageInfo,
    spckSessionRepo,
    spckUploadRepo,
    validateSpckTitleLength,
    verifySpckSessionIntegrity,
  } = await import("../src/lib/db/sqlite");
  const {
    LMS_SAFE_ARCHIVE_UPLOAD_MAX_BYTES,
    buildAutoSuggestedSpckBaseTitle,
    buildTrimmedLmsZipForOversizedArchive,
    formatModelCSpckTitle,
    isWeakOrJunkSpckTopic,
    scanStudentSpckFolder,
    validateSpckAttachmentFile,
  } = await import("../src/lib/local-files/spck-scanner");
  const {
    LmsWriteStrictError,
    isRecoverableLmsApiWriteError,
    uploadFileToMindxResources,
    upsertClassSpckViaApi,
  } = await import("../src/lib/lms/lms-write-client");
  const {
    SpckCommentGenerator,
    resolveCleanSpckHeaderTopic,
  } = await import("../src/lib/gemini/spck-comment");
  const { formatUiSessionTitle, getStageMeta } = await import(
    "../src/lib/spck/spck-ui-helpers"
  );
  const { prepareStudentZipBundleAndStandaloneMediaForDrive } = await import(
    "../src/lib/playwright/spck-drive-uploader"
  );

  // Build a realistic 24 MB GameMaker .yyz bloated purely by PNG sprite frames + duplicate `layers/` PNGs
  // (using incompressible random bytes so compressed zip size is > 20 MB!)
  function createSyntheticSpriteBloatedYyz(targetPath: string): void {
    const zip = new AdmZip();
    zip.addFile("PlantsVsZombie.yyp", Buffer.from('{"name":"PlantsVsZombie"}', "utf8"));
    zip.addFile("PlantsVsZombie.resource_order", Buffer.from('{"ResourceOrderSettings":[]}', "utf8"));
    zip.addFile("objects/obj_pea/Step_0.gml", Buffer.from("x += 4;\n", "utf8"));
    zip.addFile("sprites/spr_zombie/spr_zombie.yy", Buffer.from('{"name":"spr_zombie"}', "utf8"));
    zip.addFile("sprites/spr_pea/spr_pea.yy", Buffer.from('{"name":"spr_pea"}', "utf8"));

    // 28 frames × 450 KB (~12.6 MB non-layer) + 28 duplicate layer PNGs (~12.6 MB) => ~25.2 MB compressed!
    for (let i = 0; i < 28; i++) {
      const fid = `frame_${String(i).padStart(2, "0")}`;
      const pngChunk = crypto.randomBytes(450 * 1024);
      const spriteName = i < 20 ? "spr_zombie" : "spr_pea";
      zip.addFile(`sprites/${spriteName}/${fid}.png`, pngChunk);
      zip.addFile(`sprites/${spriteName}/layers/${fid}/layer0.png`, pngChunk);
    }
    fs.writeFileSync(targetPath, zip.toBuffer());
  }

  let mockServer: http.Server | null = null;

  try {
    // =========================================================================
    // [T1] Oversized PNG-bloated .yyz (> 20 MB) auto-trims to <= 18 MB for LMS
    //      while preserving 100% code + 1st frame per sprite + full original for Drive
    // =========================================================================
    const stuDir = path.join(tempRoot, "GI34", "Lê Thế Khải");
    fs.mkdirSync(stuDir, { recursive: true });
    const bigYyzPath = path.join(stuDir, "plants vs zombie demo (1).yyz");
    createSyntheticSpriteBloatedYyz(bigYyzPath);

    const origSize = fs.statSync(bigYyzPath).size;
    assert.ok(
      origSize > LMS_SAFE_ARCHIVE_UPLOAD_MAX_BYTES,
      `[T1] Test fixture must exceed 20 MB (got ${(origSize / 1024 / 1024).toFixed(2)} MB)`
    );

    const scanned = scanStudentSpckFolder(stuDir, "Lê Thế Khải", {
      classId: "VT-C4K-GI34",
      skipSyncAutoRender: true,
    });

    assert.equal(scanned.attachments.length, 1, "[T1] Must attach 1 trimmed zip for LMS");
    const trimmedZipPath = scanned.attachments[0];
    assert.match(path.basename(trimmedZipPath), /^spck_lms_trim_.*\.zip$/i);
    assert.ok(trimmedZipPath.startsWith(tempRoot), "[T1] Trimmed zip must stay inside tempRoot");
    const trimmedSize = fs.statSync(trimmedZipPath).size;
    assert.ok(
      trimmedSize <= LMS_SAFE_ARCHIVE_UPLOAD_MAX_BYTES,
      `[T1] Trimmed zip must be <= 20 MB (got ${(trimmedSize / 1024 / 1024).toFixed(2)} MB)`
    );
    assert.equal(validateSpckAttachmentFile(trimmedZipPath).valid, true);

    const trimmedNames = new AdmZip(trimmedZipPath).getEntries().map((e) => e.entryName);
    assert.ok(trimmedNames.includes("PlantsVsZombie.yyp"), "[T1] Must keep .yyp");
    assert.ok(trimmedNames.includes("objects/obj_pea/Step_0.gml"), "[T1] Must keep .gml code");
    assert.ok(trimmedNames.includes("sprites/spr_zombie/spr_zombie.yy"), "[T1] Must keep .yy");
    assert.ok(trimmedNames.includes("sprites/spr_zombie/frame_00.png"), "[T1] Must keep 1st frame of spr_zombie");
    assert.ok(trimmedNames.includes("sprites/spr_pea/frame_20.png"), "[T1] Must keep 1st frame of spr_pea");
    assert.equal(
      trimmedNames.some((n) => n.includes("/layers/")),
      false,
      "[T1] Must drop 100% duplicate GameMaker layers/ PNGs"
    );

    // Original file in Google Drive bundle stays 100% intact!
    const driveBundle = prepareStudentZipBundleAndStandaloneMediaForDrive(
      stuDir,
      "STU_GI34_KHAI",
      "Lê Thế Khải",
      { sessionNumber: 12 }
    );
    try {
      const driveEntries = new AdmZip(driveBundle.zipFilePath).getEntries();
      const origInDrive = driveEntries.find(
        (e) => e.entryName === "plants vs zombie demo (1).yyz"
      );
      assert.ok(origInDrive, "[T1] Drive bundle must keep full original .yyz");
      assert.equal(
        origInDrive!.header.size,
        origSize,
        "[T1] Drive bundle original .yyz byte size must match 100%"
      );
    } finally {
      driveBundle.cleanup();
    }
    console.log(
      `  [PASS] T1: Trimmed ${(origSize / 1024 / 1024).toFixed(1)} MB sprite-bloated .yyz -> ${(trimmedSize / 1024 / 1024).toFixed(1)} MB for LMS (100% code + 1st frames kept; original untouched for Drive).`
    );

    // =========================================================================
    // [T1b] If real Lê Thế Khải 105.5 MB file exists on disk, verify on a read-only TEMP COPY!
    // =========================================================================
    const realKhaiYyz = "D:\\MINDX DATA\\MINDX_SPCK_FINAL\\GI34\\Lê Thế Khải\\plants vs zombie demo (1).yyz";
    if (fs.existsSync(realKhaiYyz)) {
      const tempRealCopy = path.join(tempRoot, "real_khai_copy.yyz");
      fs.copyFileSync(realKhaiYyz, tempRealCopy);
      const realOrigMb = fs.statSync(tempRealCopy).size / 1024 / 1024;
      const realTrim = buildTrimmedLmsZipForOversizedArchive(tempRealCopy, "Le_The_Khai_Real");
      assert.ok(realTrim, "[T1b] Real 105.5 MB .yyz copy MUST trim cleanly");
      const realTrimMb = fs.statSync(realTrim!.zipPath).size / 1024 / 1024;
      assert.ok(
        realTrimMb <= 18.5,
        `[T1b] Real trimmed zip must be <= 18.5 MB (got ${realTrimMb.toFixed(2)} MB)`
      );
      const realTrimEntries = new AdmZip(realTrim!.zipPath).getEntries().map((e) => e.entryName);
      assert.ok(
        realTrimEntries.some((n) => n.endsWith(".yyp")),
        "[T1b] Real trimmed zip must keep .yyp"
      );
      assert.ok(
        realTrimEntries.filter((n) => n.endsWith(".gml")).length === 13,
        "[T1b] Real trimmed zip must keep all 13 .gml scripts"
      );
      assert.equal(
        realTrimEntries.some((n) => n.toLowerCase().includes("/layers/")),
        false,
        "[T1b] Real trimmed zip must strip all duplicate layers/"
      );
      console.log(
        `  [PASS] T1b (Real 105MB copy in TEMP): ${realOrigMb.toFixed(2)} MB -> ${realTrimMb.toFixed(2)} MB (13/13 .gml kept, ${realTrimEntries.length} files).`
      );
    }

    // =========================================================================
    // [T2] Upload-time auto-rescue in upsertClassSpckViaApi + HTTP 413 strict guard
    // =========================================================================
    let uploadedResourceSizes: number[] = [];
    let force413 = false;
    const savedWorks: any[] = [];

    mockServer = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const bodyBuf = Buffer.concat(chunks);
        if (req.url === "/api/v1/resources" && req.method === "POST") {
          if (force413) {
            res.writeHead(413, { "Content-Type": "text/plain" });
            res.end("Payload Too Large");
            return;
          }
          uploadedResourceSizes.push(bodyBuf.byteLength);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              data: [
                {
                  url: `https://resources.mindx.edu.vn/uploads/documents/mock_${uploadedResourceSizes.length}.zip`,
                },
              ],
            })
          );
          return;
        }
        if (req.url === "/graphql" && req.method === "POST") {
          const gql = JSON.parse(bodyBuf.toString("utf8"));
          const op = gql.operationName || "";
          if (
            op === "GetClassWriteContext" ||
            op === "GetClassByIdSafe" ||
            op === "GetClassById"
          ) {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                data: {
                  classesById: {
                    _id: "LMS_CLASS_GI34",
                    id: "LMS_CLASS_GI34",
                    name: "VT-C4K-GI34",
                    students: [{ student: { id: "LMS_STU_KHAI", fullName: "Lê Thế Khải" } }],
                    slots: [
                      {
                        _id: "SLOT_12",
                        index: 11,
                        studentAttendance: [
                          { student: { id: "LMS_STU_KHAI", fullName: "Lê Thế Khải" } },
                        ],
                      },
                    ],
                  },
                },
              })
            );
            return;
          }
          if (op === "FindAllStudentWorks") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                data: {
                  findAllStudentWorks: { data: savedWorks },
                },
              })
            );
            return;
          }
          if (op === "CreateStudentWork") {
            const payload = gql.variables.payload;
            const created = {
              id: "WORK_01",
              _id: "WORK_01",
              classId: payload.classId,
              classSessionId: payload.classSessionId,
              classSessionNumber: payload.classSessionNumber,
              studentId: payload.studentId,
              displayOrder: 0,
              isDeleted: "false",
              latestData: payload.latestData,
            };
            savedWorks.push(created);
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ data: { studentWorks: { create: created } } }));
            return;
          }
        }
        res.writeHead(404);
        res.end("not found");
      });
    });

    await new Promise<void>((resolve) => mockServer!.listen(0, "127.0.0.1", () => resolve()));
    const addr = mockServer.address() as { port: number };
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    // Test HTTP 413 strict error (must NOT be recoverable -> no wasted Playwright fallback)
    force413 = true;
    const tinyPng = path.join(tempRoot, "tiny.png");
    fs.copyFileSync(
      path.resolve(process.cwd(), "data", "config", "default-spck-thumbnail.png"),
      tinyPng
    );
    let err413: unknown = null;
    try {
      await uploadFileToMindxResources(tinyPng, {
        uploadEndpoint: `${baseUrl}/api/v1/resources`,
        authTokenOverride: "TEST_TOKEN",
        bypassCache: true,
      });
    } catch (e) {
      err413 = e;
    }
    assert.ok(err413 instanceof LmsWriteStrictError, "[T2] HTTP 413 must throw LmsWriteStrictError");
    assert.equal(
      isRecoverableLmsApiWriteError(err413),
      false,
      "[T2] HTTP 413 must NOT fall back to Playwright"
    );

    // Test upload-time auto-rescue when DB record still points directly to >20MB .yyz!
    force413 = false;
    uploadedResourceSizes = [];
    const db = getDb();
    db.prepare(
      `INSERT OR REPLACE INTO students (studentId, classId, fullName, isActive) VALUES (?, ?, ?, 1)`
    ).run("STU_GI34_KHAI", "VT-C4K-GI34", "Lê Thế Khải");
    db.prepare(
      `INSERT OR REPLACE INTO classes_sessions (classId, sessionId, sessionNumber, className) VALUES (?, ?, 12, ?)`
    ).run("VT-C4K-GI34", "SESS_GI34_12", "VT-C4K-GI34");

    const titleModelC = "Plants vs Zombie - Lê Thế Khải";
    const commentText = "Lê Thế Khải — Dự án: Plants vs Zombie.\nSản phẩm đã dựng khung game.";
    const approvedRec = {
      classId: "VT-C4K-GI34",
      studentId: "STU_GI34_KHAI",
      localFolderPath: stuDir,
      isConfirmedByTeacher: 1,
      projectTitle: titleModelC,
      thumbnailPath: tinyPng,
      screenshotsJson: "[]",
      attachmentsJson: JSON.stringify([bigYyzPath]),
      youtubeUrlsJson: "[]",
      relatedLinksJson: "[]",
      teacherComment: commentText,
    };
    const approvedHash = computeSpckSessionContentHash(approvedRec, 12);
    spckUploadRepo.upsert({
      ...approvedRec,
      contentHash: approvedHash,
      approvedSessionNumber: 12,
      status: "APPROVED",
    });
    spckSessionRepo.saveSessionDraft({
      ...approvedRec,
      sessionNumber: 12,
      draftStatus: "WAITING_APPROVAL",
      updateSharedPool: false,
    });
    db.prepare(
      `UPDATE spck_session_submissions
       SET draftStatus = 'APPROVED', approvedContentHash = ?
       WHERE classId = ? AND studentId = ? AND sessionNumber = 12`
    ).run(approvedHash, "VT-C4K-GI34", "STU_GI34_KHAI");

    const uploadRes = await upsertClassSpckViaApi({
      classId: "VT-C4K-GI34",
      sessionNumber: 12,
      studentIds: ["STU_GI34_KHAI"],
      lmsClassIdOverride: "LMS_CLASS_GI34",
      graphqlEndpoint: `${baseUrl}/graphql`,
      uploadEndpoint: `${baseUrl}/api/v1/resources`,
      authTokenOverride: "TEST_TOKEN",
    });
    assert.equal(uploadRes.verifiedCount, 1, `[T2] Expected 1 verified, got: ${JSON.stringify(uploadRes)}`);
    assert.ok(
      uploadedResourceSizes.every((sz) => sz <= LMS_SAFE_ARCHIVE_UPLOAD_MAX_BYTES + 1024),
      `[T2] Every uploaded payload to CDN must be <= 20 MB (got ${uploadedResourceSizes.join(", ")})`
    );
    assert.equal(savedWorks[0]?.latestData?.title, "Plants vs Zombie - Lê Thế Khải");
    console.log("  [PASS] T2: Upload-time auto-rescue trimmed >20MB .yyz -> VERIFIED; HTTP 413 strict guard verified.");

    // =========================================================================
    // [T3] Model C Title (no Buổi 12/13 suffix), Legacy Hash Compat & GI34 Junk Filters
    // =========================================================================
    assert.equal(getSpckStageInfo(12).titleSuffix, "");
    assert.equal(getSpckStageInfo(13).titleSuffix, "");
    assert.equal(getSpckStageInfo(14).titleSuffix, "");
    assert.equal(getStageMeta(12).suffix, "");
    assert.equal(getStageMeta(13).suffix, "");
    assert.equal(getStageMeta(14).suffix, "");
    assert.equal(
      formatSpckSessionTitle("Game Plants vs Zombies - Lê Thế Khải — Buổi 12 (GĐ1)", 12),
      "Game Plants vs Zombies - Lê Thế Khải"
    );
    assert.equal(
      formatUiSessionTitle("Game Phiêu Lưu 2D - Phạm Phú Quang — Buổi 13 (GĐ1)", 13),
      "Game Phiêu Lưu 2D - Phạm Phú Quang"
    );
    assert.equal(
      validateSpckTitleLength("Game Cũ — Buổi 12 (GĐ1)", 12).valid,
      true,
      "[T3] Legacy Buổi 12 titles must remain valid for backward compatibility"
    );
    assert.equal(
      validateSpckTitleLength("Game Cũ (GĐ2)", 14).valid,
      false,
      "[T3] GĐ2 forbidden label must still be rejected"
    );

    // Legacy already-hashed Buổi 12 row with old suffix MUST still pass verifySpckSessionIntegrity!
    const legacyRow = {
      classId: "VT-C4K-GI34",
      studentId: "STU_LEGACY",
      sessionNumber: 12 as const,
      localFolderPath: stuDir,
      isConfirmedByTeacher: 1,
      projectTitle: "Game Cũ - Học Viên — Buổi 12 (GĐ1)",
      thumbnailPath: tinyPng,
      screenshotsJson: "[]",
      attachmentsJson: "[]",
      youtubeUrlsJson: "[]",
      relatedLinksJson: "[]",
      teacherComment: "Nhận xét cũ.",
      draftStatus: "VERIFIED" as const,
      approvedContentHash: "",
      draftVersion: 1,
      quickTagsJson: "[]",
      teacherNote: "",
    };
    legacyRow.approvedContentHash = computeSpckSessionContentHash(legacyRow, 12);
    assert.equal(
      verifySpckSessionIntegrity(legacyRow as any, 12),
      true,
      "[T3] Legacy hashed Buổi 12 row must keep integrity intact"
    );

    // All 7 real GI34 filename cases!
    const junkCases = [
      { raw: "tanphat - Đỗ Tấn Phát", name: "Đỗ Tấn Phát", expectJunk: true },
      { raw: "GI-34 - Võ Hải Nhật Khang", name: "Võ Hải Nhật Khang", expectJunk: true },
      { raw: "SPCK_GI-34-fix", name: "Võ Hải Nhật Khang", expectJunk: true },
      { raw: "BLANK GAME5 - Nguyễn Hoàng Nhật Vũ", name: "Nguyễn Hoàng Nhật Vũ", expectJunk: true },
      { raw: "cuối khóa thuận GML 67 - Hoàng Huy Thuận", name: "Hoàng Huy Thuận", expectJunk: true },
      { raw: "project", name: "Phạm Phú Quang", expectJunk: true },
      { raw: "hiitsme - Bùi Đăng Khoa", name: "Bùi Đăng Khoa", expectJunk: true },
      { raw: "plants vs zombie demo - Lê Thế Khải", name: "Lê Thế Khải", expectJunk: false },
      { raw: "HiepSiNganHa - Hoàng Minh Quân", name: "Hoàng Minh Quân", expectJunk: false },
      { raw: "Game Bắn Súng Không Gian - Bùi Đăng Khoa", name: "Bùi Đăng Khoa", expectJunk: false },
    ];
    for (const tc of junkCases) {
      assert.equal(
        isWeakOrJunkSpckTopic(tc.raw, tc.name, "VT-C4K-GI34"),
        tc.expectJunk,
        `[T3] isWeakOrJunkSpckTopic('${tc.raw}', '${tc.name}') expected ${tc.expectJunk}`
      );
    }

    // Check extracted title for `plants vs zombie demo (1).yyz` -> Title Case Model C (no `demo`, no `Buổi 12`)
    const khaiDir = path.join(tempRoot, "title_check_khai");
    fs.mkdirSync(khaiDir, { recursive: true });
    const zKhai = new AdmZip();
    zKhai.addFile("plants vs zombie demo.yyp", Buffer.from('{"name":"plants vs zombie demo"}', "utf8"));
    fs.writeFileSync(path.join(khaiDir, "plants vs zombie demo (1).yyz"), zKhai.toBuffer());
    assert.equal(
      buildAutoSuggestedSpckBaseTitle(khaiDir, "Lê Thế Khải", "VT-C4K-GI34"),
      "Plants vs Zombie - Lê Thế Khải"
    );

    // Check junk .yyp folder (`tanphat`, `GI-34`, `BLANK GAME5`, `hiitsme`) falls back cleanly to `SPCK <Name>`
    for (const bad of [
      { yyp: "tanphat.yyp", name: "Đỗ Tấn Phát" },
      { yyp: "GI-34.yyp", name: "Võ Hải Nhật Khang" },
      { yyp: "BLANK GAME5.yyp", name: "Nguyễn Hoàng Nhật Vũ" },
      { yyp: "cuối khóa thuận GML 67.yyp", name: "Hoàng Huy Thuận" },
      { yyp: "hiitsme.yyp", name: "Bùi Đăng Khoa" },
    ]) {
      const d = path.join(tempRoot, "junk_" + crypto.randomBytes(3).toString("hex"));
      fs.mkdirSync(d, { recursive: true });
      const z = new AdmZip();
      z.addFile(bad.yyp, Buffer.from('{"name":"x"}', "utf8"));
      fs.writeFileSync(path.join(d, bad.yyp.replace(/\.yyp$/, ".yyz")), z.toBuffer());
      assert.equal(
        buildAutoSuggestedSpckBaseTitle(d, bad.name, "VT-C4K-GI34"),
        `SPCK ${bad.name}`,
        `[T3] Junk filename '${bad.yyp}' must NOT become projectTitle`
      );
    }

    // Header topic must strip trailing `- <FullName>` (no duplicate name on line 1!) and prefer AI topic over junk
    assert.equal(
      resolveCleanSpckHeaderTopic({
        rawProjectTitle: "Plants vs Zombie - Lê Thế Khải",
        fullName: "Lê Thế Khải",
        productNoun: "Game",
        classId: "VT-C4K-GI34",
      }),
      "Plants vs Zombie"
    );
    assert.equal(
      resolveCleanSpckHeaderTopic({
        rawProjectTitle: "tanphat - Đỗ Tấn Phát — Buổi 12 (GĐ1)",
        inferredTopicTitle: "Game Phiêu Lưu Hiệp Sĩ 2D",
        fullName: "Đỗ Tấn Phát",
        productNoun: "Game",
        classId: "VT-C4K-GI34",
      }),
      "Game Phiêu Lưu Hiệp Sĩ 2D"
    );

    // formatModelCSpckTitle enforces <= 100 chars and strips duplicate name/session suffix
    const longTopic =
      "Hệ Thống Quản Lý Cửa Hàng Thú Cưng Thông Minh Kết Hợp Trí Tuệ Nhân Tạo Và Đặt Lịch Chăm Sóc Trực Tuyến";
    const formattedLong = formatModelCSpckTitle(longTopic, "Nguyễn Hoàng Nhật Vũ");
    assert.ok(formattedLong.length <= 100, `[T3] Model C title must be <= 100 chars (got ${formattedLong.length})`);
    assert.ok(formattedLong.endsWith(" - Nguyễn Hoàng Nhật Vũ"));
    console.log("  [PASS] T3: Model C title format, legacy hash compat, and 10/10 junk filename cases verified.");

    // =========================================================================
    // [T4] AI Comment Generator auto-upgrades weak/default title to Model C in SQLite
    //      while preserving real custom titles untouched!
    // =========================================================================
    const { GoogleGenerativeAI } = await import("@google/generative-ai");
    const origGetModel = GoogleGenerativeAI.prototype.getGenerativeModel;
    const prevGeminiKey = process.env.GEMINI_API_KEY;
    process.env.GEMINI_API_KEY = "AIzaDummyTestKeyModelC_NeverLive";

    const stuPhat = "STU_GI34_PHAT";
    const stuKhoa = "STU_GI34_KHOA";
    const stuDirPhat = path.join(tempRoot, "GI34", "Đỗ Tấn Phát");
    const stuDirKhoa = path.join(tempRoot, "GI34", "Bùi Đăng Khoa");
    fs.mkdirSync(stuDirPhat, { recursive: true });
    fs.mkdirSync(stuDirKhoa, { recursive: true });
    fs.writeFileSync(path.join(stuDirPhat, "Step_0.gml"), "x += 2;\n", "utf8");
    fs.writeFileSync(path.join(stuDirKhoa, "Step_0.gml"), "y += 2;\n", "utf8");
    const tinyPngPhat = path.join(stuDirPhat, "thumb.png");
    const tinyPngKhoa = path.join(stuDirKhoa, "thumb.png");
    fs.copyFileSync(tinyPng, tinyPngPhat);
    fs.copyFileSync(tinyPng, tinyPngKhoa);

    db.prepare(
      `INSERT OR REPLACE INTO students (studentId, classId, fullName, isActive) VALUES (?, ?, ?, 1)`
    ).run(stuPhat, "VT-C4K-GI34", "Đỗ Tấn Phát");
    db.prepare(
      `INSERT OR REPLACE INTO students (studentId, classId, fullName, isActive) VALUES (?, ?, ?, 1)`
    ).run(stuKhoa, "VT-C4K-GI34", "Bùi Đăng Khoa");

    spckUploadRepo.upsert({
      classId: "VT-C4K-GI34",
      studentId: stuPhat,
      localFolderPath: stuDirPhat,
      isConfirmedByTeacher: 1,
      projectTitle: "tanphat - Đỗ Tấn Phát — Buổi 12 (GĐ1)",
      thumbnailPath: tinyPngPhat,
      screenshotsJson: "[]",
      attachmentsJson: "[]",
      youtubeUrlsJson: "[]",
      relatedLinksJson: "[]",
      teacherComment: "",
      status: "DRAFT",
    });
    spckUploadRepo.upsert({
      classId: "VT-C4K-GI34",
      studentId: stuKhoa,
      localFolderPath: stuDirKhoa,
      isConfirmedByTeacher: 1,
      projectTitle: "Game Đua Xe Không Gian - Bùi Đăng Khoa",
      thumbnailPath: tinyPngKhoa,
      screenshotsJson: "[]",
      attachmentsJson: "[]",
      youtubeUrlsJson: "[]",
      relatedLinksJson: "[]",
      teacherComment: "",
      status: "DRAFT",
    });

    const initPhat = spckSessionRepo.getOrInitSessionDraft("VT-C4K-GI34", stuPhat, 12);
    assert.equal(
      initPhat.projectTitle,
      "tanphat - Đỗ Tấn Phát",
      "[T4] Init session draft must strip legacy Buổi 12 suffix automatically"
    );

    try {
      (GoogleGenerativeAI.prototype as any).getGenerativeModel = function () {
        return {
          generateContent: async () => ({
            response: {
              text: () =>
                JSON.stringify({
                  inferredTopicTitle: "Game Phiêu Lưu Hiệp Sĩ 2D",
                  attitudeSummary: "Ở đợt kiểm tra tiến độ này, sản phẩm đã xây dựng được màn chơi đầu tiên và điều khiển nhân vật.",
                  productAndDesignEvaluation: "+ Tạo được nhân vật di chuyển cơ bản và bản đồ màn 1.",
                  technicalApplicationEvaluation: "+ Bổ sung thêm kẻ địch, hệ thống điểm số và màn thắng/thua.",
                  presentationEvaluation: "",
                }),
            },
          }),
        };
      };

      const aiResults = await SpckCommentGenerator.generateBatchSpckComments(
        { classId: "VT-C4K-GI34", sessionNumber: 12, courseName: "GameMaker Intensive" },
        [
          {
            studentId: stuPhat,
            fullName: "Đỗ Tấn Phát",
            projectTitle: initPhat.projectTitle,
            localFolderPath: stuDirPhat,
            quickTags: ["[Tiến độ] Đã dựng khung game cơ bản"],
            teacherNote: "Cần bổ sung thêm quái vật và điểm số",
          },
          {
            studentId: stuKhoa,
            fullName: "Bùi Đăng Khoa",
            projectTitle: "Game Đua Xe Không Gian - Bùi Đăng Khoa",
            localFolderPath: stuDirKhoa,
            quickTags: ["[Tiến độ] Đã dựng khung game cơ bản"],
            teacherNote: "Đang làm đường đua",
          },
        ]
      );

      assert.equal(aiResults[0].status, "WAITING_APPROVAL");
      assert.equal(
        aiResults[0].upgradedProjectTitle,
        "Game Phiêu Lưu Hiệp Sĩ 2D - Đỗ Tấn Phát",
        "[T4] Weak title 'tanphat - Đỗ Tấn Phát' must be upgraded by AI to Model C"
      );
      assert.ok(
        aiResults[0].formattedTeacherComment.startsWith("Đỗ Tấn Phát — Dự án: Game Phiêu Lưu Hiệp Sĩ 2D."),
        `[T4] Line 1 header must use upgraded clean topic without duplicating name: ${aiResults[0].formattedTeacherComment}`
      );
      const savedPhatSess = spckSessionRepo.findOne("VT-C4K-GI34", stuPhat, 12)!;
      const savedPhatShared = spckUploadRepo.findOne("VT-C4K-GI34", stuPhat)!;
      assert.equal(savedPhatSess.projectTitle, "Game Phiêu Lưu Hiệp Sĩ 2D - Đỗ Tấn Phát");
      assert.equal(savedPhatShared.projectTitle, "Game Phiêu Lưu Hiệp Sĩ 2D - Đỗ Tấn Phát");

      // Custom good title MUST NOT be overwritten by AI!
      assert.equal(aiResults[1].upgradedProjectTitle, undefined);
      const savedKhoaSess = spckSessionRepo.findOne("VT-C4K-GI34", stuKhoa, 12)!;
      assert.equal(savedKhoaSess.projectTitle, "Game Đua Xe Không Gian - Bùi Đăng Khoa");
      assert.ok(
        aiResults[1].formattedTeacherComment.startsWith("Bùi Đăng Khoa — Dự án: Game Đua Xe Không Gian."),
        "[T4] Custom Model C title must strip trailing student name in line 1 header"
      );
    } finally {
      GoogleGenerativeAI.prototype.getGenerativeModel = origGetModel;
      if (prevGeminiKey === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = prevGeminiKey;
    }
    console.log("  [PASS] T4: AI auto-upgraded weak title -> Model C in SQLite & preserved real custom title.");

    // =========================================================================
    // [T5] Regressions for Neon XHigh Round 1 Findings F01..F05
    // =========================================================================
    // F01: APPROVED / VERIFIED rows are NEVER overwritten or demoted; good spck_uploads title is NEVER overwritten by session AI upgrade
    const stuAppr = "STU_F01_APPR";
    const stuVer = "STU_F01_VER";
    const stuShared = "STU_F01_SHARED";
    const stuDirAppr = path.join(tempRoot, "GI34", "F01_APPR");
    const stuDirVer = path.join(tempRoot, "GI34", "F01_VER");
    const stuDirShared = path.join(tempRoot, "GI34", "F01_SHARED");
    for (const d of [stuDirAppr, stuDirVer, stuDirShared]) {
      fs.mkdirSync(d, { recursive: true });
      fs.writeFileSync(path.join(d, "Step_0.gml"), "x += 1;\n", "utf8");
    }
    for (const [id, name] of [
      [stuAppr, "Đỗ Tấn Phát"],
      [stuVer, "Võ Hải Nhật Khang"],
      [stuShared, "Hoàng Huy Thuận"],
    ]) {
      db.prepare(
        `INSERT OR REPLACE INTO students (studentId, classId, fullName, isActive) VALUES (?, ?, ?, 1)`
      ).run(id, "VT-C4K-GI34", name);
    }

    spckUploadRepo.upsert({
      classId: "VT-C4K-GI34",
      studentId: stuAppr,
      localFolderPath: stuDirAppr,
      isConfirmedByTeacher: 1,
      projectTitle: "tanphat - Đỗ Tấn Phát",
      thumbnailPath: tinyPng,
      screenshotsJson: "[]",
      attachmentsJson: "[]",
      youtubeUrlsJson: "[]",
      relatedLinksJson: "[]",
      teacherComment: "Nhận xét đã duyệt",
      status: "APPROVED",
    });
    spckSessionRepo.saveSessionDraft({
      classId: "VT-C4K-GI34",
      studentId: stuAppr,
      sessionNumber: 12,
      projectTitle: "tanphat - Đỗ Tấn Phát",
      teacherComment: "Nhận xét đã duyệt",
      draftStatus: "WAITING_APPROVAL",
      updateSharedPool: false,
    });
    db.prepare(
      `UPDATE spck_session_submissions SET draftStatus = 'APPROVED', approvedContentHash = 'HASH_APPR'
       WHERE classId = 'VT-C4K-GI34' AND studentId = ? AND sessionNumber = 12`
    ).run(stuAppr);

    spckUploadRepo.upsert({
      classId: "VT-C4K-GI34",
      studentId: stuVer,
      localFolderPath: stuDirVer,
      isConfirmedByTeacher: 1,
      projectTitle: "GI-34 - Võ Hải Nhật Khang",
      thumbnailPath: tinyPng,
      screenshotsJson: "[]",
      attachmentsJson: "[]",
      youtubeUrlsJson: "[]",
      relatedLinksJson: "[]",
      teacherComment: "Nhận xét đã xác minh",
      status: "VERIFIED",
    });
    spckSessionRepo.saveSessionDraft({
      classId: "VT-C4K-GI34",
      studentId: stuVer,
      sessionNumber: 12,
      projectTitle: "GI-34 - Võ Hải Nhật Khang",
      teacherComment: "Nhận xét đã xác minh",
      draftStatus: "WAITING_APPROVAL",
      updateSharedPool: false,
    });
    db.prepare(
      `UPDATE spck_session_submissions SET draftStatus = 'VERIFIED', lastVerifiedAt = '2026-11-28 10:00:00'
       WHERE classId = 'VT-C4K-GI34' AND studentId = ? AND sessionNumber = 12`
    ).run(stuVer);

    spckUploadRepo.upsert({
      classId: "VT-C4K-GI34",
      studentId: stuShared,
      localFolderPath: stuDirShared,
      isConfirmedByTeacher: 1,
      projectTitle: "Game Rồng Lửa Siêu Cấp - Hoàng Huy Thuận",
      thumbnailPath: tinyPng,
      screenshotsJson: "[]",
      attachmentsJson: "[]",
      youtubeUrlsJson: "[]",
      relatedLinksJson: "[]",
      teacherComment: "",
      status: "DRAFT",
    });
    spckSessionRepo.saveSessionDraft({
      classId: "VT-C4K-GI34",
      studentId: stuShared,
      sessionNumber: 12,
      projectTitle: "cuối khóa thuận GML 67 - Hoàng Huy Thuận",
      teacherComment: "",
      draftStatus: "DRAFT",
      updateSharedPool: false,
    });

    process.env.GEMINI_API_KEY = "AIzaDummyTestKeyF01_NeverLive";
    try {
      (GoogleGenerativeAI.prototype as any).getGenerativeModel = function () {
        return {
          generateContent: async () => ({
            response: {
              text: () =>
                JSON.stringify({
                  inferredTopicTitle: "Game Chiến Binh Rồng",
                  attitudeSummary: "Sản phẩm đang phát triển khung màn chơi chính.",
                  productAndDesignEvaluation: "+ Đã tạo nhân vật và bản đồ cơ bản.",
                  technicalApplicationEvaluation: "+ Cần bổ sung thêm âm thanh và màn kết thúc.",
                  presentationEvaluation: "",
                }),
            },
          }),
        };
      };

      const f01Res = await SpckCommentGenerator.generateBatchSpckComments(
        { classId: "VT-C4K-GI34", sessionNumber: 12, courseName: "GameMaker Intensive" },
        [
          {
            studentId: stuAppr,
            fullName: "Đỗ Tấn Phát",
            projectTitle: "tanphat - Đỗ Tấn Phát",
            quickTags: ["[Tiến độ] Đã dựng khung game cơ bản"],
            teacherNote: "Kiểm tra F01 C1",
          },
          {
            studentId: stuVer,
            fullName: "Võ Hải Nhật Khang",
            projectTitle: "GI-34 - Võ Hải Nhật Khang",
            quickTags: ["[Tiến độ] Đã dựng khung game cơ bản"],
            teacherNote: "Kiểm tra F01 C2",
          },
          {
            studentId: stuShared,
            fullName: "Hoàng Huy Thuận",
            projectTitle: "cuối khóa thuận GML 67 - Hoàng Huy Thuận",
            quickTags: ["[Tiến độ] Đã dựng khung game cơ bản"],
            teacherNote: "Kiểm tra F01 C3",
          },
        ]
      );

      assert.equal(f01Res[0].staleIgnored, true, "[F01-C1] APPROVED row must be skipped");
      assert.equal(f01Res[1].staleIgnored, true, "[F01-C2] VERIFIED row must be skipped");
      const postAppr = spckSessionRepo.findOne("VT-C4K-GI34", stuAppr, 12)!;
      assert.equal(postAppr.draftStatus, "APPROVED");
      assert.equal(postAppr.projectTitle, "tanphat - Đỗ Tấn Phát");
      const postVer = spckSessionRepo.findOne("VT-C4K-GI34", stuVer, 12)!;
      assert.equal(postVer.draftStatus, "VERIFIED");
      assert.equal(postVer.projectTitle, "GI-34 - Võ Hải Nhật Khang");
      const postSharedSess = spckSessionRepo.findOne("VT-C4K-GI34", stuShared, 12)!;
      const postSharedUpload = spckUploadRepo.findOne("VT-C4K-GI34", stuShared)!;
      assert.equal(postSharedSess.projectTitle, "Game Chiến Binh Rồng - Hoàng Huy Thuận");
      assert.equal(
        postSharedUpload.projectTitle,
        "Game Rồng Lửa Siêu Cấp - Hoàng Huy Thuận",
        "[F01-C3] Good shared pool title must NOT be overwritten"
      );
    } finally {
      GoogleGenerativeAI.prototype.getGenerativeModel = origGetModel;
      if (prevGeminiKey === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = prevGeminiKey;
    }

    // F02: Zero false positives on real games/long titles & zero mid-word truncation
    const realGoodTitles = [
      "hi-tech",
      "hitman",
      "highway",
      "hillclimb",
      "hiepsi",
      "imposter",
      "hellokitty",
      "helloneighbor",
      "Game 2048",
      "Game 1945",
      "Game Bài",
      "Hệ Thống Website Quản Lý Kho Sách Thư Viện Trường Học Thông Minh Hỗ Trợ Tìm Kiếm Trực Tuyến",
      "Photocopy",
      "Semifinal",
      "Hotfix",
      "PixelFix",
      "AutoFix",
    ];
    for (const good of realGoodTitles) {
      assert.equal(
        isWeakOrJunkSpckTopic(good, "Trần Minh Anh", "VT-C4K-GI34"),
        false,
        `[F02] Real title '${good}' must NOT be marked weak/junk`
      );
    }
    const wordCheckDir = path.join(tempRoot, "f02_words");
    fs.mkdirSync(wordCheckDir, { recursive: true });
    for (const word of ["Photocopy", "Semifinal", "Hotfix", "PixelFix", "AutoFix"]) {
      const d = path.join(wordCheckDir, word);
      fs.mkdirSync(d, { recursive: true });
      const z = new AdmZip();
      z.addFile(`${word}.yyp`, Buffer.from('{"name":"ok"}', "utf8"));
      fs.writeFileSync(path.join(d, `${word}.yyz`), z.toBuffer());
      assert.equal(
        buildAutoSuggestedSpckBaseTitle(d, "Lê Minh", "VT-C4K-GI34"),
        `${word} - Lê Minh`,
        `[F02] Word '${word}' must not be truncated mid-word`
      );
    }

    // F03: Nested folder `MyGame/sprites/.../layers/...` + `.git/` bloated zip > 20 MB
    const nestedZipPath = path.join(tempRoot, "nested_gm_24mb.zip");
    const nestedZip = new AdmZip();
    nestedZip.addFile("MyGame/MyGame.yyp", Buffer.from('{"name":"MyGame"}', "utf8"));
    nestedZip.addFile("MyGame/scripts/main.gml", Buffer.from("var a = 1;\n", "utf8"));
    for (let i = 0; i < 28; i++) {
      const fid = `f_${String(i).padStart(2, "0")}`;
      const chunk = crypto.randomBytes(450 * 1024);
      nestedZip.addFile(`MyGame/sprites/spr_hero/${fid}.png`, chunk);
      nestedZip.addFile(`MyGame/sprites/spr_hero/layers/${fid}/l0.png`, chunk);
    }
    fs.writeFileSync(nestedZipPath, nestedZip.toBuffer());
    const nestedTrim = buildTrimmedLmsZipForOversizedArchive(nestedZipPath, "F03_Nested");
    assert.ok(nestedTrim, "[F03-B2] Nested GameMaker .zip must trim cleanly");
    const nestedEntries = new AdmZip(nestedTrim!.zipPath).getEntries().map((e) => e.entryName);
    assert.equal(nestedEntries.some((n) => n.includes("/layers/")), false, "[F03-B2] Nested layers/ must be dropped");
    assert.ok(nestedEntries.includes("MyGame/sprites/spr_hero/f_00.png"), "[F03-B2] 1st frame of nested sprite must be kept");

    const gitBloatZipPath = path.join(tempRoot, "git_bloat_22mb.zip");
    const gitZip = new AdmZip();
    gitZip.addFile("index.html", Buffer.from("<h1>Hello</h1>", "utf8"));
    gitZip.addFile(".git/objects/pack/huge.pack", crypto.randomBytes(22 * 1024 * 1024));
    fs.writeFileSync(gitBloatZipPath, gitZip.toBuffer());
    const gitTrim = buildTrimmedLmsZipForOversizedArchive(gitBloatZipPath, "F03_Git");
    assert.ok(gitTrim, "[F03-B3] .git-bloated >20MB .zip must trim cleanly");
    assert.ok(fs.statSync(gitTrim!.zipPath).size < 1024 * 1024, "[F03-B3] Trimmed .git zip must be tiny");

    // F04: resolveCleanSpckHeaderTopic must NEVER leak junk like BLANK GAME5 or tanphat into line 1
    assert.equal(
      resolveCleanSpckHeaderTopic({
        rawProjectTitle: "SPCK Phạm Phú Quang",
        inferredTopicTitle: "BLANK GAME5",
        fullName: "Phạm Phú Quang",
        productNoun: "Game",
        classId: "VT-C4K-GI34",
      }),
      "Game"
    );
    assert.equal(
      resolveCleanSpckHeaderTopic({
        rawProjectTitle: "tanphat - Đỗ Tấn Phát",
        inferredTopicTitle: "",
        fullName: "Đỗ Tấn Phát",
        productNoun: "Game",
        classId: "VT-C4K-GI34",
      }),
      "Game"
    );

    // F05: formatModelCSpckTitle strips standalone (GĐ2) / Giai đoạn 2 and enforces <= 100 chars
    const cleanedGd2 = formatModelCSpckTitle("Game Bắn Máy Bay (GĐ2)", "Nguyễn Bảo Long");
    assert.equal(cleanedGd2, "Game Bắn Máy Bay - Nguyễn Bảo Long");
    assert.equal(validateSpckTitleLength(cleanedGd2, 14).valid, true);
    console.log("  [PASS] T5: All Round-1 Audit Regressions (F01..F05) verified 100%.");

    console.log("=== ALL OVERSIZED .YYZ TRIMMER & MODEL C TITLE TESTS PASSED (100%) ===");
  } finally {
    if (mockServer) {
      await new Promise<void>((resolve) => mockServer!.close(() => resolve()));
    }
    closeDb();
    if (prevDbPath === undefined) delete process.env.MINDX_DB_PATH;
    else process.env.MINDX_DB_PATH = prevDbPath;
    if (prevAllowed === undefined) delete process.env.ALLOWED_LOCAL_DIRS;
    else process.env.ALLOWED_LOCAL_DIRS = prevAllowed;
    if (prevApiWrite === undefined) delete process.env.MINDX_LMS_API_WRITE;
    else process.env.MINDX_LMS_API_WRITE = prevApiWrite;
    try {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    } catch {}
  }
}

run().catch((err) => {
  console.error("SPCK Oversized .YYZ & Model C Title test FAILED:", err);
  process.exit(1);
});
